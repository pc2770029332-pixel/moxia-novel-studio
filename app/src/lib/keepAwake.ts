/**
 * 屏幕常亮（Keep Awake）。
 *
 * 领导选的方案之一：**他看着的时候不让手机息屏**，跑完 / 暂停 / 到审核点就恢复系统默认。
 *
 * ## 它和「后台继续跑」的分工（v0.3.16 起两者并存）
 * `FLAG_KEEP_SCREEN_ON` **只作用于当前窗口**——App 一退到后台这个标记自然失效，
 * 屏幕该睡就睡。所以它天然只管「他在看着的时候」，**不会拖累后台省电**。
 * 真正让「切到别的应用也继续跑」的是 `foregroundService.ts`（前台服务 + 局部唤醒锁）。
 * 两者互不干扰，各管一段，**不用二选一**。
 *
 * ## 原生端是什么
 * `KeepAwakePlugin.java` 用的是 `FLAG_KEEP_SCREEN_ON`：**不需要任何权限**，也不会在后台偷电。
 *
 * ## 记账
 * 「有人用就亮、最后一个放手才灭」+ 换页不误关，交给 `nativeHolder.ts` 统一管。
 */
import { createHolder } from './nativeHolder'
import { nativePlugin } from './nativeBridge'

interface KeepAwakePlugin {
  keepAwake(): Promise<void>
  allowSleep(): Promise<void>
  isSupported(): Promise<{ isSupported: boolean }>
  isKeptAwake(): Promise<{ isKeptAwake: boolean }>
}

function plugin(): KeepAwakePlugin | null {
  return nativePlugin<KeepAwakePlugin>('KeepAwake', 'keepAwake')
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

const holder = createHolder((on) => {
  const p = plugin()
  if (!p) return
  /* 拿不到窗口就算了——不能因为一个省电设置把任务弄挂 */
  void (on ? p.keepAwake() : p.allowSleep()).catch(() => undefined)
})

/**
 * 领一个「别息屏」的凭据。返回值是归还函数，**在 effect 的清理里调**。
 *
 * 用法：`useEffect(() => (running ? holdKeepAwake() : undefined), [running])`
 */
export function holdKeepAwake(): () => void {
  return holder.hold()
}

/** 测试用：把内部状态清干净，免得用例之间互相影响 */
export function __resetKeepAwakeForTest(): void {
  holder.reset()
}
