/**
 * 屏幕常亮（Keep Awake）的单测。
 *
 * 为什么值得单测：这段逻辑**在电脑上根本跑不出来**——网页版没有 `window.Capacitor`，
 * 一切都被静默跳过。等发现「手机还是会息屏」的时候，领导已经在手机上白等一场了。
 * 所以这里自己造一个假的原生桥，把几条容易写错的地方钉死：
 *
 *   1. 网页版必须彻底 no-op，不能抛错（网页版和线上站共用这一份代码）。
 *   2. 有人持有 → 调 keepAwake；最后一个放手 → 调 allowSleep。
 *   3. ⚠️ **一路跑换页时不能误关**：旧页卸载 + 新页挂载是同一批渲染，
 *      如果两边各写一句 on/off，卸载那边的 allowSleep 可能后到，把刚点亮的屏幕又放回去。
 *      这里就造这个场景，断言「一次 allowSleep 都不许调」。
 *   4. 不重复下发：状态没变就不该反复调原生。
 *
 * 跑法：`npm run test:keepawake`
 */
import {
  __resetKeepAwakeForTest,
  holdKeepAwake,
  isKeptAwake,
} from '../src/lib/keepAwake'

let bad = 0

function expect(name: string, ok: boolean, detail = ''): void {
  if (!ok) bad += 1
  console.log(`${ok ? '✓' : '✗'} ${name}${detail && !ok ? `\n    ${detail}` : ''}`)
}

/* ------------------------------------------------------------ 假原生桥 */

interface Call {
  method: string
  at: number
}

let calls: Call[] = []
let seq = 0
let kept = false

/** 装一个假的 `window.Capacitor`（只实现 keep-awake 插件那四个方法） */
function installNativeBridge(): void {
  ;(globalThis as Record<string, unknown>).Capacitor = {
    isNativePlatform: () => true,
    Plugins: {
      KeepAwake: {
        keepAwake: async () => {
          calls.push({ method: 'keepAwake', at: (seq += 1) })
          kept = true
        },
        allowSleep: async () => {
          calls.push({ method: 'allowSleep', at: (seq += 1) })
          kept = false
        },
        isSupported: async () => ({ isSupported: true }),
        isKeptAwake: async () => ({ isKeptAwake: kept }),
      },
    },
  }
}

function uninstallNativeBridge(): void {
  delete (globalThis as Record<string, unknown>).Capacitor
}

/** 等「延后一拍」的结算跑完（keepAwake.ts 里是 setTimeout 0，这里多等两拍保险） */
const settle = async (): Promise<void> => {
  await new Promise((r) => setTimeout(r, 0))
  await new Promise((r) => setTimeout(r, 0))
}

function reset(): void {
  __resetKeepAwakeForTest()
  calls = []
  seq = 0
  kept = false
}

/* ============================================================ 网页版 */

console.log('\n【网页版：必须彻底安静】')

uninstallNativeBridge()
reset()

let threw = ''
try {
  const release = holdKeepAwake()
  await settle()
  release()
  await settle()
  await isKeptAwake()
} catch (error) {
  threw = String(error)
}
expect('网页版领凭据 / 归还 / 查状态都不抛错', threw === '', threw)
expect('网页版一个原生调用都不发', calls.length === 0, `实际发了 ${calls.length} 次`)
expect('网页版 isKeptAwake 说 false', (await isKeptAwake()) === false)

/* ============================================================ 安卓版 */

console.log('\n【安卓版：该亮就亮，该灭就灭】')

installNativeBridge()
reset()

const r1 = holdKeepAwake()
await settle()
expect('有人持有 → 调了 keepAwake', calls.map((c) => c.method).join(',') === 'keepAwake', calls.map((c) => c.method).join(','))
expect('原生那边确实亮着', kept === true)
expect('isKeptAwake 说 true', (await isKeptAwake()) === true)

r1()
await settle()
expect('最后一个放手 → 调了 allowSleep', calls.map((c) => c.method).join(',') === 'keepAwake,allowSleep', calls.map((c) => c.method).join(','))
expect('原生那边确实灭了', kept === false)

/* 两个人同时持有：走一个不能关 */
reset()
const a = holdKeepAwake()
const b = holdKeepAwake()
await settle()
a()
await settle()
expect('两个持有者走一个 → 不关', calls.map((c) => c.method).join(',') === 'keepAwake', calls.map((c) => c.method).join(','))
b()
await settle()
expect('最后一个走了才关', calls.map((c) => c.method).join(',') === 'keepAwake,allowSleep', calls.map((c) => c.method).join(','))

/* 状态没变就不该反复调原生（一路跑会频繁重渲染） */
reset()
const c = holdKeepAwake()
await settle()
const before = calls.length
for (let i = 0; i < 5; i += 1) {
  const extra = holdKeepAwake()
  await settle()
  extra()
  // 故意留一个持有者，状态始终是「亮」
  const again = holdKeepAwake()
  await settle()
  again()
  await settle()
}
expect('状态没变就不重复下发', calls.length === before, `多发了 ${calls.length - before} 次：${calls.map((x) => x.method).join(',')}`)
c()
await settle()

/* ============================================================
   ★ 换页不能误关（v0.3.15 修的那条）
   ============================================================ */

console.log('\n【★ 一路跑换页：旧页卸载 + 新页挂载，不许误关】')

reset()
const oldPage = holdKeepAwake()
await settle()
expect('旧页跑着 → 亮', calls.map((x) => x.method).join(',') === 'keepAwake', calls.map((x) => x.method).join(','))

/* 模拟同一批渲染：旧页的清理函数和新页的 effect 挨着执行，中间不 await */
oldPage()
const newPage = holdKeepAwake()
await settle()

expect(
  '★ 换页时一次 allowSleep 都不许调',
  !calls.some((x) => x.method === 'allowSleep'),
  `实际调用：${calls.map((x) => x.method).join(',')}`
)
expect('★ 换页后屏幕还亮着', kept === true)
expect('★ 换页也不重复下发 keepAwake', calls.filter((x) => x.method === 'keepAwake').length === 1, `keepAwake 发了 ${calls.filter((x) => x.method === 'keepAwake').length} 次`)

newPage()
await settle()
expect('真正跑完才关', calls.map((x) => x.method).join(',') === 'keepAwake,allowSleep', calls.map((x) => x.method).join(','))

/* 极端情况：连着换好几页（一路跑一路跳），中间还是不许关 */
reset()
const pages: (() => void)[] = []
pages.push(holdKeepAwake())
await settle()
for (let i = 0; i < 6; i += 1) {
  pages[pages.length - 1]()
  pages.push(holdKeepAwake())
}
await settle()
expect(
  '连跳六页一次都没关过',
  !calls.some((x) => x.method === 'allowSleep'),
  `实际调用：${calls.map((x) => x.method).join(',')}`
)
pages[pages.length - 1]()
await settle()
expect('跳完之后收工才关', calls.map((x) => x.method).join(',') === 'keepAwake,allowSleep', calls.map((x) => x.method).join(','))

/* ============================================================ 收尾 */

uninstallNativeBridge()
console.log(bad === 0 ? '\n全部通过' : `\n有 ${bad} 处不对`)
process.exit(bad === 0 ? 0 : 1)
