/**
 * 屏幕常亮（Keep Awake）。
 *
 * 领导选的方案：**跑 AI 任务时不让手机息屏**，跑完 / 暂停 / 到审核点就恢复系统默认。
 * 不用写原生常驻服务、不用常驻通知，代价是跑任务期间不能锁屏去干别的。
 *
 * ## 怎么调到的
 * 直接走 Capacitor 的原生桥 `window.Capacitor.Plugins.KeepAwake`，**故意不 import 插件包**：
 *   1. 那个包是安卓壳（仓库根目录）的依赖，网页版（`app/`）不该依赖它；
 *   2. 不 import 就不进 site/ 的产物，网页版那份包保持干净；
 *   3. Capacitor 原生桥自己会把插件挂到 `window.Capacitor.Plugins` 上
 *      （见 `JSExport.getPluginJS()`：`a.Plugins = a.Plugins || {}`，再按插件名挂方法），
 *      所以能拿到这个对象就一定能调。
 * 网页版 / 无头验收环境里没有 `window.Capacitor` → 静默 no-op，绝不抛错。
 *
 * ## 原生端是什么
 * `KeepAwakePlugin.java` 用的是 `FLAG_KEEP_SCREEN_ON`：只作用于**当前窗口**，
 * **不需要任何权限**，也不会像 WakeLock 那样在后台偷电。App 一退到后台这个标记自然失效
 * ——正好是我们想要的语义。
 *
 * ## ⚠️ 为什么是「持有者计数」而不是简单的 on/off
 * 一路跑会在五个环节页面之间来回跳。每跳一次，旧页面卸载、新页面挂载。
 * 如果两边各写一句 `allowSleep()` / `keepAwake()`，两个都是异步的，
 * **卸载那边的 allowSleep 可能后到，把刚点亮的屏幕又放回去**。
 * 所以这里用持有者集合 + 延后一拍结算：同一批渲染里的「卸一个、挂一个」
 * 会被合并成「还有人在跑」，不会误关。
 */

interface KeepAwakePlugin {
  keepAwake(): Promise<void>
  allowSleep(): Promise<void>
  isSupported(): Promise<{ isSupported: boolean }>
  isKeptAwake(): Promise<{ isKeptAwake: boolean }>
}

interface CapacitorGlobal {
  isNativePlatform?: () => boolean
  Plugins?: Record<string, unknown>
}

/** 拿到原生插件；网页版返回 null */
function plugin(): KeepAwakePlugin | null {
  const cap = (globalThis as { Capacitor?: CapacitorGlobal }).Capacitor
  if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) return null
  const p = cap.Plugins?.KeepAwake as KeepAwakePlugin | undefined
  return p && typeof p.keepAwake === 'function' ? p : null
}

/** 现在屏幕是不是真被锁着常亮（界面上那个小提示要照实说） */
export async function isKeptAwake(): Promise<boolean> {
  const p = plugin()
  if (!p) return false
  try {
    const r = await p.isKeptAwake()
    return Boolean(r?.isKeptAwake)
  } catch {
    return false
  }
}

/* ------------------------------------------------------------ 持有者计数 */

const holders = new Set<symbol>()
/** 上一次真下发给原生端的意图；null = 还没下发过 */
let applied: boolean | null = null
let timer: ReturnType<typeof setTimeout> | null = null

async function apply(on: boolean): Promise<void> {
  const p = plugin()
  if (!p) return
  try {
    await (on ? p.keepAwake() : p.allowSleep())
  } catch {
    /* 拿不到窗口就算了——不能因为一个省电设置把任务弄挂 */
  }
}

/** 延后一拍结算：同一批渲染里的卸载 + 挂载会合并，不会误关 */
function schedule(): void {
  if (timer !== null) return
  timer = setTimeout(() => {
    timer = null
    const on = holders.size > 0
    if (applied === on) return
    applied = on
    void apply(on)
  }, 0)
}

/**
 * 领一个「跑任务期间别息屏」的凭据。返回值是归还函数，**在 effect 的清理里调**。
 *
 * 用法：`useEffect(() => (running ? holdKeepAwake() : undefined), [running])`
 */
export function holdKeepAwake(): () => void {
  const token = Symbol('keep-awake')
  holders.add(token)
  schedule()
  return () => {
    holders.delete(token)
    schedule()
  }
}

/** 测试用：把内部状态清干净，免得用例之间互相影响 */
export function __resetKeepAwakeForTest(): void {
  holders.clear()
  applied = null
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }
}
