/**
 * 原生开关（屏幕常亮 / 前台服务）的单测。
 *
 * 为什么值得单测：这两块**在电脑上根本跑不出来**——网页版没有 `window.Capacitor`，
 * 一切都被静默跳过。等发现「手机还是息屏了」「切走就停了」的时候，
 * 领导已经在手机上白等一场了。所以这里自己造一个假的原生桥，把几条容易写错的地方钉死：
 *
 *   1. 网页版必须彻底 no-op，不能抛错（网页版和线上站共用这一份代码）。
 *   2. 有人持有 → 开；最后一个放手 → 关。
 *   3. ⚠️ **一路跑换页时不能误关**：旧页卸载 + 新页挂载是同一批渲染，
 *      两边各写一句 on/off 的话，卸载那边的「关」可能后到，把刚点亮的又关掉。
 *   4. 状态没变不重复下发（一路跑会频繁重渲染）。
 *   5. 前台服务：串行排队（「刚要开」和「马上要关」不许打架）、
 *      通知文案跟着进度更新、通知权限只问一次。
 *
 * 跑法：`npm run test:native`
 */
import {
  __resetForegroundServiceForTest,
  holdForegroundService,
  setForegroundText,
} from '../src/lib/foregroundService'
import { __resetKeepAwakeForTest, holdKeepAwake, isKeptAwake } from '../src/lib/keepAwake'
import { isNativeApp, nativePlugin } from '../src/lib/nativeBridge'

let bad = 0

function expect(name: string, ok: boolean, detail = ''): void {
  if (!ok) bad += 1
  console.log(`${ok ? '✓' : '✗'} ${name}${detail && !ok ? `\n    ${detail}` : ''}`)
}

/* ------------------------------------------------------------ 假原生桥 */

interface Call {
  method: string
}

let calls: Call[] = []
let kept = false
let serviceRunning = false
let notificationBody = ''
let permissionDisplay = 'granted'

const record = (method: string): void => {
  calls.push({ method })
}
const methods = (): string => calls.map((c) => c.method).join(',')

/** 装一个假的 `window.Capacitor`（只实现 keep-awake + 前台服务两个插件） */
function installNativeBridge(): void {
  ;(globalThis as Record<string, unknown>).Capacitor = {
    isNativePlatform: () => true,
    Plugins: {
      KeepAwake: {
        keepAwake: async () => {
          record('keepAwake')
          kept = true
        },
        allowSleep: async () => {
          record('allowSleep')
          kept = false
        },
        isSupported: async () => ({ isSupported: true }),
        isKeptAwake: async () => ({ isKeptAwake: kept }),
      },
      ForegroundService: {
        startForegroundService: async (o: { body: string }) => {
          record('startForegroundService')
          serviceRunning = true
          notificationBody = o.body
        },
        updateForegroundService: async (o: { body: string }) => {
          record('updateForegroundService')
          notificationBody = o.body
        },
        stopForegroundService: async () => {
          record('stopForegroundService')
          serviceRunning = false
        },
        checkPermissions: async () => {
          record('checkPermissions')
          return { display: permissionDisplay }
        },
        requestPermissions: async () => {
          record('requestPermissions')
          permissionDisplay = 'granted'
          return { display: 'granted' }
        },
        createNotificationChannel: async () => {
          record('createNotificationChannel')
        },
      },
    },
  }
}

function uninstallNativeBridge(): void {
  delete (globalThis as Record<string, unknown>).Capacitor
}

/** 等「延后一拍」的结算 + 前台服务那条串行队列都跑完 */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0))
}

function reset(): void {
  __resetKeepAwakeForTest()
  __resetForegroundServiceForTest()
  calls = []
  kept = false
  serviceRunning = false
  notificationBody = ''
  permissionDisplay = 'granted'
}

/* ============================================================ 网页版 */

console.log('\n【网页版：必须彻底安静】')

uninstallNativeBridge()
reset()

let threw = ''
try {
  const r1 = holdKeepAwake()
  const r2 = holdForegroundService()
  setForegroundText('随便写点什么')
  await settle()
  r1()
  r2()
  await settle()
  await isKeptAwake()
} catch (error) {
  threw = String(error)
}
expect('网页版领凭据 / 归还 / 改文案 / 查状态都不抛错', threw === '', threw)
expect('网页版一个原生调用都不发', calls.length === 0, `实际发了 ${calls.length} 次：${methods()}`)
expect('网页版 isKeptAwake 说 false', (await isKeptAwake()) === false)
expect('网页版 isNativeApp 说 false', isNativeApp() === false)
expect('网页版 nativePlugin 拿不到东西', nativePlugin('KeepAwake', 'keepAwake') === null)

/* ============================================================ 屏幕常亮 */

console.log('\n【屏幕常亮：该亮就亮，该灭就灭】')

installNativeBridge()
reset()

const r1 = holdKeepAwake()
await settle()
expect('有人持有 → 调了 keepAwake', methods() === 'keepAwake', methods())
expect('原生那边确实亮着', kept === true)
expect('isKeptAwake 说 true', (await isKeptAwake()) === true)

r1()
await settle()
expect('最后一个放手 → 调了 allowSleep', methods() === 'keepAwake,allowSleep', methods())
expect('原生那边确实灭了', kept === false)

reset()
const a = holdKeepAwake()
const b = holdKeepAwake()
await settle()
a()
await settle()
expect('两个持有者走一个 → 不关', methods() === 'keepAwake', methods())
b()
await settle()
expect('最后一个走了才关', methods() === 'keepAwake,allowSleep', methods())

/* ============================================================ 前台服务 */

console.log('\n【前台服务：切到别的应用也继续跑】')

reset()
const s1 = holdForegroundService()
await settle()
expect('有人持有 → 起了前台服务', serviceRunning === true, methods())
expect('通知文案用的是默认那句', notificationBody.includes('切到别的应用也会继续'), notificationBody)
expect(
  '建了通知渠道（不然渠道名会叫 Default）',
  calls.some((c) => c.method === 'createNotificationChannel'),
  methods()
)

setForegroundText('正在跑第 5 章的「主笔创作」')
await settle()
expect('改文案 → 推了通知更新', calls.some((c) => c.method === 'updateForegroundService'), methods())
expect('通知上确实是新那句', notificationBody === '正在跑第 5 章的「主笔创作」', notificationBody)

s1()
await settle()
expect('放手 → 停了前台服务', serviceRunning === false, methods())
expect(
  '通知也撤了（停了服务）',
  calls.filter((c) => c.method === 'stopForegroundService').length === 1,
  methods()
)

/* 服务没在跑的时候改文案，不该白推一次更新 */
reset()
setForegroundText('服务没跑的时候改的')
await settle()
expect('服务没跑时改文案 → 一次原生都不调', calls.length === 0, methods())
const s2 = holdForegroundService()
await settle()
expect('之后起服务时用的是最新那句文案', notificationBody === '服务没跑的时候改的', notificationBody)
s2()
await settle()

/* 两个持有者（理论上会有：一路跑 + 手动跑叠在一起） */
reset()
const s3 = holdForegroundService()
const s4 = holdForegroundService()
await settle()
s3()
await settle()
expect('两个持有者走一个 → 服务不关', serviceRunning === true, methods())
s4()
await settle()
expect('最后一个走了才关', serviceRunning === false, methods())

/* 通知权限只问一次 */
reset()
permissionDisplay = 'prompt'
const s5 = holdForegroundService()
await settle()
expect(
  '权限是 prompt 时问了一次',
  calls.filter((c) => c.method === 'requestPermissions').length === 1,
  methods()
)
s5()
await settle()
const s6 = holdForegroundService()
await settle()
expect(
  '第二次不再问',
  calls.filter((c) => c.method === 'requestPermissions').length === 1,
  methods()
)
s6()
await settle()

/* ============================================================
   ★ 换页不能误关（v0.3.15 修的那条）
   ============================================================ */

console.log('\n【★ 一路跑换页：旧页卸载 + 新页挂载，不许误关】')

reset()
const oldPage = holdKeepAwake()
const oldSvc = holdForegroundService()
await settle()
expect('旧页跑着 → 亮着 + 服务在跑', kept === true && serviceRunning === true, methods())

/* 模拟同一批渲染：旧页的清理函数和新页的 effect 挨着执行，中间不 await */
oldPage()
oldSvc()
const newPage = holdKeepAwake()
const newSvc = holdForegroundService()
await settle()

expect(
  '★ 换页时一次 allowSleep 都不许调',
  !calls.some((c) => c.method === 'allowSleep'),
  `实际调用：${methods()}`
)
expect(
  '★ 换页时一次 stopForegroundService 都不许调',
  !calls.some((c) => c.method === 'stopForegroundService'),
  `实际调用：${methods()}`
)
expect('★ 换页后屏幕还亮着', kept === true)
expect('★ 换页后服务还在跑', serviceRunning === true)
expect(
  '★ 换页也不重复下发',
  calls.filter((c) => c.method === 'keepAwake').length === 1 &&
    calls.filter((c) => c.method === 'startForegroundService').length === 1,
  methods()
)

newPage()
newSvc()
await settle()
expect('真正跑完才关', kept === false && serviceRunning === false, methods())

/* 极端情况：连着换好几页（一路跑一路跳），中间还是不许关 */
reset()
const pages: (() => void)[] = []
const svcs: (() => void)[] = []
pages.push(holdKeepAwake())
svcs.push(holdForegroundService())
await settle()
for (let i = 0; i < 6; i += 1) {
  pages[pages.length - 1]()
  svcs[svcs.length - 1]()
  pages.push(holdKeepAwake())
  svcs.push(holdForegroundService())
}
await settle()
expect(
  '连跳六页一次都没关过',
  !calls.some((c) => c.method === 'allowSleep' || c.method === 'stopForegroundService'),
  `实际调用：${methods()}`
)
pages[pages.length - 1]()
svcs[svcs.length - 1]()
await settle()
expect('跳完之后收工才关', kept === false && serviceRunning === false, methods())

/* ============================================================
   ★ 「刚要开」和「马上要关」不许打架（串行队列）
   ============================================================ */

console.log('\n【★ 前台服务：快开快关不许打架】')

reset()
const quick = holdForegroundService()
quick() // 还没等到 flush 就归还了
await settle()
expect(
  '开了又马上关 → 最终是关着的（不会留一条僵尸通知）',
  serviceRunning === false,
  `serviceRunning=${serviceRunning}，调用：${methods()}`
)

reset()
const quick2 = holdForegroundService()
await settle()
quick2()
const quick3 = holdForegroundService()
quick3()
await settle()
expect(
  '开 → 关 → 又开 → 又关 → 最终关着',
  serviceRunning === false,
  `serviceRunning=${serviceRunning}，调用：${methods()}`
)

reset()
const keep = holdForegroundService()
await settle()
const tmp = holdForegroundService()
tmp()
await settle()
expect(
  '开 → 又开一个 → 放掉第二个 → 服务照旧在跑',
  serviceRunning === true,
  `serviceRunning=${serviceRunning}，调用：${methods()}`
)
keep()
await settle()
expect('最后一个放掉才关', serviceRunning === false, methods())

/* ============================================================ 收尾 */

uninstallNativeBridge()
console.log(bad === 0 ? '\n全部通过' : `\n有 ${bad} 处不对`)
process.exit(bad === 0 ? 0 : 1)
