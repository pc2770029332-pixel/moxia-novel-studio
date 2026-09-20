/**
 * 「切到别的应用也继续跑」——安卓前台服务 + 常驻通知。
 *
 * ## 为什么需要它（领导 2026-09-17 问的）
 * 安卓为了省电，App 一退到后台就会被**冻结**（cached 进程被 cgroup freezer 停住），
 * 更别说被系统直接杀掉回收内存；而且息屏后设备会进**深度睡眠**，没代码在跑。
 * 光靠网页里的 JS 顶不住，**必须有一条前台服务**：
 *
 *   1. 前台服务把进程提到 `foreground-service` 状态 → **不会被冻结、不容易被回收**；
 *   2. 插件在启动时 `acquire()` 了一把 **`PARTIAL_WAKE_LOCK`** → **息屏后 CPU 照跑**；
 *   3. Capacitor 的 `Bridge.shouldKeepRunning()` 默认 `true` →
 *      `handlePause(keepRunning=true)` **不会** `setPaused(true)`，
 *      也就是**网页里的 JS 计时器不会被暂停**。
 *   三条凑齐，AI 生成才能真正在后台跑完。
 *
 * ## 和「屏幕常亮」的关系
 * **不冲突，各管一段**：屏幕常亮只在窗口可见时有效（`FLAG_KEEP_SCREEN_ON` 是窗口级的），
 * 退到后台自然失效；前台服务正好接管这段时间。所以两个都留着。
 *
 * ## 代价（跟领导说清楚过的）
 * - 通知栏会**一直挂着一条**「墨匣正在写作」（跑完/暂停自动撤掉）。
 * - Android 13+ 第一次会弹一次「允许墨匣发通知吗」。
 * - 会稍微费点电（局部唤醒锁，屏幕不亮，比屏幕常亮省得多）。
 *
 * ## 实现要点
 * - 走原生桥拿插件（`nativeBridge.ts`），**不 import 插件包**，网页版自动 no-op。
 * - 状态变更**串行排队**：不然「刚要开」和「马上要关」两个异步操作会打架，
 *   出现「已经停了但通知还在」或者「已经开了却被关掉」。
 * - 通知文案会跟着进度更新（`silent: true`，不会一遍遍响）。
 */
import { createHolder } from './nativeHolder'
import { nativePlugin } from './nativeBridge'

interface NotificationOptions {
  id: number
  title: string
  body: string
  smallIcon: string
  silent?: boolean
  notificationChannelId?: string
}

interface ForegroundServicePlugin {
  startForegroundService(options: NotificationOptions): Promise<void>
  updateForegroundService(options: NotificationOptions): Promise<void>
  stopForegroundService(): Promise<void>
  checkPermissions(): Promise<{ display: string }>
  requestPermissions(): Promise<{ display: string }>
  createNotificationChannel(options: {
    id: string
    name: string
    description?: string
    importance?: number
  }): Promise<void>
}

function plugin(): ForegroundServicePlugin | null {
  return nativePlugin<ForegroundServicePlugin>('ForegroundService', 'startForegroundService')
}

/** 状态栏小图标，放在 `android/app/src/main/res/drawable-<密度>/ic_stat_moxia.png` */
const SMALL_ICON = 'ic_stat_moxia'
const NOTIFICATION_ID = 1
const CHANNEL_ID = 'moxia-writing'
const CHANNEL_NAME = '写作进度'
const CHANNEL_DESCRIPTION = '显示墨匣正在写作的进度'
/** `Importance.Low` —— 挂着不响，只在通知栏静静地显示进度 */
const CHANNEL_IMPORTANCE_LOW = 2

/** 通知栏标题。写正文和蒸馏参照库是两件事，标题要说清是哪件 */
const TITLE_WRITING = '墨匣正在写作'

let text = '正在写作，切到别的应用也会继续。'
let title = TITLE_WRITING
let running = false
let channelReady = false
let askedPermission = false
/** 串行队列：状态变更一条一条来，免得「刚要开」和「马上要关」打架 */
let queue: Promise<void> = Promise.resolve()

function enqueue(task: () => Promise<void>): void {
  queue = queue.then(task, task)
}

/** 建一次通知渠道（Android 8+）。不建的话插件会建一个名字叫「Default」的。 */
async function ensureChannel(p: ForegroundServicePlugin): Promise<void> {
  if (channelReady) return
  channelReady = true
  try {
    await p.createNotificationChannel({
      id: CHANNEL_ID,
      name: CHANNEL_NAME,
      description: CHANNEL_DESCRIPTION,
      importance: CHANNEL_IMPORTANCE_LOW,
    })
  } catch {
    /* 建不了就用插件默认的，不影响能不能跑 */
  }
}

/**
 * Android 13+ 要单独要一次「显示通知」的权限。
 * 用户拒绝了也不影响服务运行（只是通知栏里看不见），所以**绝不因为它失败就不开服务**。
 */
async function ensurePermission(p: ForegroundServicePlugin): Promise<void> {
  if (askedPermission) return
  askedPermission = true
  try {
    const status = await p.checkPermissions()
    if (status?.display === 'prompt' || status?.display === 'prompt-with-rationale') {
      await p.requestPermissions()
    }
  } catch {
    /* ignore */
  }
}

function options(silent: boolean): NotificationOptions {
  return {
    id: NOTIFICATION_ID,
    title,
    body: text,
    smallIcon: SMALL_ICON,
    silent,
    notificationChannelId: CHANNEL_ID,
  }
}

const holder = createHolder((_on) => {
  enqueue(async () => {
    /* ⚠️ 故意**不**用回调参数 `_on`，而是执行时重新读一次「最新意图」：
     * 任务是排队的，排队期间领导可能又改了主意（刚开就暂停）。
     * 用入队那一刻的快照会做出过期决定。 */
    const target = holder.isOn()
    if (target === running) return
    const p = plugin()
    if (!p) {
      running = target
      return
    }
    if (target) {
      await ensureChannel(p)
      await ensurePermission(p)
      try {
        await p.startForegroundService(options(false))
        running = true
      } catch {
        /* 开不起来就算了，别把写作流程弄挂 */
      }
    } else {
      running = false
      try {
        await p.stopForegroundService()
      } catch {
        /* ignore */
      }
    }
  })
})

/**
 * 领一个「后台继续跑」的凭据。返回值是归还函数，**在 effect 的清理里调**。
 *
 * 用法：`useEffect(() => (running ? holdForegroundService() : undefined), [running])`
 */
export function holdForegroundService(): () => void {
  return holder.hold()
}

/**
 * 更新通知栏上那行字（比如「正在跑第 5 章的主笔创作」）。
 *
 * 服务没在跑的时候只记下来，等真开起来时用最新的那句——
 * 免得在没服务的时候 `updateForegroundService()` 白跑一趟。
 */
export function setForegroundText(next: string): void {
  if (next === text) return
  text = next
  if (!running) return
  const p = plugin()
  if (!p) return
  void p.updateForegroundService(options(true)).catch(() => undefined)
}

/**
 * 换通知栏标题（比如蒸馏时说「墨匣正在整理参考书」）。
 *
 * 服务没在跑的时候只记下来，等真开起来时用最新的那个 —— 跟 `setForegroundText` 一个路子。
 */
export function setForegroundTitle(next: string): void {
  if (!next || next === title) return
  title = next
  if (!running) return
  const p = plugin()
  if (!p) return
  void p.updateForegroundService(options(true)).catch(() => undefined)
}

/** 测试用：把内部状态清干净，免得用例之间互相影响 */
export function __resetForegroundServiceForTest(): void {
  holder.reset()
  text = '正在写作，切到别的应用也会继续。'
  title = TITLE_WRITING
  running = false
  channelReady = false
  askedPermission = false
  queue = Promise.resolve()
}
