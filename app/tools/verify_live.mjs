/**
 * 墨匣 · 线上冒烟验收
 *
 * 跟 verify_mobile.mjs 的区别：那个验的是**本机某一份文件**（dist/ 或 ../site），
 * 这个直接打开**线上真地址**——验的是「领导手机上真的下载到的东西」。
 *
 *   npm run verify:live
 *   MOXIA_LIVE_URL=https://xxx npm run verify:live      # 换地址
 *   MOXIA_EXPECT_VERSION=0.3.14 npm run verify:live     # 顺带断言版本号
 *
 * 只做冒烟：能不能打开、有没有报错、版本号对不对、关键页面在不在、浅色主题是不是真的浅。
 * 不写数据、不点生成（线上没有假网关，点了会真花领导的额度）。
 */

import fs from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = 9334
const PROFILE = '/tmp/cdp-profile-moxia-live'
const OUT = '/tmp/moxia-live-shots'
const URL_BASE =
  process.env.MOXIA_LIVE_URL || 'https://dafbeb541bf14a6b88747d0de6be71ec.sg.agentos-app.run'
/** 期望的版本号。留空就只把读到的版本号打出来，不做断言。 */
const EXPECT_VERSION = process.env.MOXIA_EXPECT_VERSION || ''

fs.rmSync(OUT, { recursive: true, force: true })
fs.mkdirSync(OUT, { recursive: true })

/* 上一轮崩了会留下占着调试端口的 Chrome，不清掉会连上旧实例读到假数据 */
spawnSync('pkill', ['-f', PROFILE], { stdio: 'ignore' })
await sleep(800)
fs.rmSync(PROFILE, { recursive: true, force: true })

const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--hide-scrollbars',
    `--user-data-dir=${PROFILE}`,
    `--remote-debugging-port=${PORT}`,
    'about:blank',
  ],
  { stdio: 'ignore' }
)

const cleanup = () => {
  try {
    chrome.kill()
  } catch {
    /* 忽略 */
  }
}
process.on('uncaughtException', (e) => {
  console.error('\n脚本出错：', e && e.message ? e.message : e)
  cleanup()
  process.exit(1)
})
process.on('unhandledRejection', (e) => {
  console.error('\n脚本出错：', e && e.message ? e.message : e)
  cleanup()
  process.exit(1)
})

let ready = false
for (let i = 0; i < 80; i++) {
  try {
    if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) {
      ready = true
      break
    }
  } catch {
    /* 还没起来 */
  }
  await sleep(250)
}
if (!ready) {
  console.error('Chrome 没起来，检查路径：' + CHROME)
  cleanup()
  process.exit(1)
}

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = targets.find((t) => t.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const pending = new Map()
let errors = []

ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m)
    pending.delete(m.id)
    return
  }
  if (m.method === 'Runtime.exceptionThrown') {
    errors.push(
      'EXCEPTION: ' +
        (m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text)
    )
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    errors.push('CONSOLE: ' + m.params.args.map((a) => a.value ?? a.description ?? '').join(' '))
  }
})
await new Promise((r) => ws.addEventListener('open', r))

const send = (method, params = {}) =>
  new Promise((res, rej) => {
    const id = ++seq
    pending.set(id, (m) => (m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result)))
    ws.send(JSON.stringify({ id, method, params }))
  })

const evalJs = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval 失败')
  return r.result.value
}

const shot = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(`${OUT}/${name}.png`, Buffer.from(r.data, 'base64'))
}

const problems = []
const ok = (cond, label, detail) => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}${detail ? '  ' + detail : ''}`)
  if (!cond) problems.push(label + (detail ? ' — ' + detail : ''))
}

/** 轮询等 body 里出现某个东西（等条件，不硬 sleep） */
const waitBody = async (test, tries = 40, gap = 300) => {
  for (let i = 0; i < tries; i += 1) {
    const text = await evalJs('document.body.innerText || ""')
    if (test(text)) return text
    await sleep(gap)
  }
  return await evalJs('document.body.innerText || ""')
}

/** ★ 等 App 启动完。注意：`#root` 一有东西就返回是**错的**——
    首帧就有「正在打开墨匣…」这个启动占位符，那时数据库还没开完。
    必须等启动占位符消失，否则后面所有断言都在跟启动屏说话。 */
const waitBooted = async () => {
  let text = ''
  for (let i = 0; i < 120; i += 1) {
    try {
      text = await evalJs('document.body.innerText || ""')
      const hasRoot = await evalJs(`Boolean(document.querySelector('#root')?.children.length)`)
      if (hasRoot && text.trim() && !/正在打开/.test(text)) return { booted: true, text }
    } catch {
      /* 页面还在导航 */
    }
    await sleep(300)
  }
  return { booted: false, text }
}

await send('Page.enable')
await send('Runtime.enable')
await send('Network.enable')
await send('Emulation.setDeviceMetricsOverride', {
  width: 390,
  height: 844,
  deviceScaleFactor: 3,
  mobile: true,
})

console.log('\n【1】打开线上地址，等应用启动完')
console.log('  ' + URL_BASE)
await send('Page.navigate', { url: URL_BASE })
const boot = await waitBooted()
ok(boot.booted, '页面启动完成（不是卡在启动屏）', boot.booted ? '' : JSON.stringify(boot.text.slice(0, 80)))

const title = await evalJs('document.title')
ok(/墨匣/.test(title), '网页标题是墨匣', `title="${title}"`)

console.log('\n【2】首屏内容（书架 / 新建）')
ok(boot.text.trim().length > 10, '首屏有文字', JSON.stringify(boot.text.slice(0, 60)))
await shot('01-home')

console.log('\n【3】横向溢出（手机最怕这个）')
const overflow = await evalJs(
  `Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)`
)
ok(overflow <= 1, '没有横向溢出', `溢出 ${overflow}px`)

console.log('\n【4】设置页能进，且显示版本号')
await evalJs(`location.hash = '#/settings'`)
const settingsText = await waitBody((t) => /\d+\.\d+\.\d+/.test(t) && t.length > 60)
ok(settingsText.includes('网关') || settingsText.includes('设置'), '设置页有内容')
/* ⚠️ 别在版本号两边加 `\b`：页面上写的是 `v0.3.14`，`v` 和 `0` 都是词字符，
   中间没有词边界 → 加了 `\b` 永远匹配不上（曾因此误报「找不到版本号」）。 */
const verMatch = settingsText.match(/(\d+\.\d+\.\d+)/)
const ver = verMatch ? verMatch[0] : '(没找到版本号)'
console.log('  版本号读到：' + ver)
if (EXPECT_VERSION) ok(ver === EXPECT_VERSION, `版本号是 ${EXPECT_VERSION}`, `实际 ${ver}`)
await shot('02-settings')

console.log('\n【5】★ 浅色主题真采样（安卓「自动深色」那个坑）')
/* 用真像素判：把主题选成浅色、系统也报浅色，背景就必须是亮的。
   光查 CSS 变量查不出这个问题——安卓是直接压暗整页。 */
await send('Emulation.setEmulatedMedia', {
  features: [{ name: 'prefers-color-scheme', value: 'light' }],
})
await evalJs(`localStorage.setItem('moxia.theme', 'light')`)
await send('Page.reload')
await waitBooted()
const light = await evalJs(`
  (() => {
    const bg = getComputedStyle(document.body).backgroundColor
    const m = bg.match(/\\d+/g).map(Number)
    return { bg, lum: (m[0] * 0.299 + m[1] * 0.587 + m[2] * 0.114), scheme: getComputedStyle(document.documentElement).colorScheme }
  })()
`)
console.log('  选浅色后 body 背景=' + light.bg + '  亮度=' + Math.round(light.lum) + '  color-scheme=' + light.scheme)
ok(light.lum > 150, '选浅色时背景真的是亮的（没被安卓压暗）', light.bg)
ok(/light/.test(light.scheme), 'color-scheme 声明里有 light', light.scheme)
await shot('03-light')

console.log('\n【6】运行时错误')
const real = errors.filter((e) => !/favicon|Failed to load resource/i.test(e))
ok(real.length === 0, '没有运行时异常/报错', real.length ? real.slice(0, 3).join(' | ') : '')

console.log('\n【7】资源加载（确认线上给的就是新版文件名）')
const assets = await evalJs(
  `[...document.querySelectorAll('script[src],link[href]')].map(n => n.getAttribute('src') || n.getAttribute('href')).filter(Boolean)`
)
const jsAsset = assets.find((a) => /index-.*\.js$/.test(a)) || '(没找到)'
console.log('  主脚本：' + jsAsset)
if (process.env.MOXIA_EXPECT_ASSET) {
  ok(
    jsAsset.endsWith(process.env.MOXIA_EXPECT_ASSET),
    `加载的是 ${process.env.MOXIA_EXPECT_ASSET}`,
    jsAsset
  )
}

console.log('\n────────────────────────────')
if (problems.length === 0) {
  console.log('线上冒烟：全部通过 ✅')
} else {
  console.log(`线上冒烟：${problems.length} 处没过 ✗`)
  for (const p of problems) console.log('  ✗ ' + p)
}
console.log('截图 → ' + OUT)
console.log('────────────────────────────\n')

cleanup()
process.exit(problems.length === 0 ? 0 : 1)
