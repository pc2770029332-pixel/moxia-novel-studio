/**
 * 墨匣 · 手机视口自动验收
 *
 * 一条命令跑完：起静态服务 → 无头 Chrome（390×844 手机视口）→ 走一遍真实操作
 * → 截图 + 检查横向溢出 + 抓运行时错误 + 验证刷新后稿子还在 + 验证导出。
 *
 *   npm run verify
 *
 * 截图落在 /tmp/moxia-shots/，导出文件落在 /tmp/moxia-downloads/。
 * 不依赖 Playwright / Puppeteer，用的是本机已装的 Chrome。
 */

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = 9333
const WEB_PORT = 8123
const ORIGIN = `http://127.0.0.1:${WEB_PORT}`
const OUT = '/tmp/moxia-shots'
const DOWNLOADS = '/tmp/moxia-downloads'
const PROFILE = '/tmp/cdp-profile-moxia'
const DIST = fileURLToPath(new URL('../dist/', import.meta.url))

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

if (!fs.existsSync(path.join(DIST, 'index.html'))) {
  console.error('没有找到 dist/index.html，请先跑： npm run build')
  process.exit(1)
}

const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent((req.url || '/').split('?')[0])
  if (urlPath === '/') urlPath = '/index.html'
  const filePath = path.join(DIST, urlPath)
  if (!filePath.startsWith(DIST)) {
    res.writeHead(403).end('forbidden')
    return
  }
  fs.readFile(filePath, (error, data) => {
    if (error) {
      res.writeHead(404).end('not found')
      return
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    })
    res.end(data)
  })
})
await new Promise((resolve) => server.listen(WEB_PORT, '127.0.0.1', resolve))

fs.rmSync(PROFILE, { recursive: true, force: true })
fs.rmSync(OUT, { recursive: true, force: true })
fs.rmSync(DOWNLOADS, { recursive: true, force: true })
fs.mkdirSync(OUT, { recursive: true })
fs.mkdirSync(DOWNLOADS, { recursive: true })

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const cleanup = () => {
  try {
    chrome.kill()
  } catch {
    /* 忽略 */
  }
  try {
    server.close()
  } catch {
    /* 忽略 */
  }
}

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
const consoleErrors = []

ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m)
    pending.delete(m.id)
    return
  }
  if (m.method === 'Runtime.exceptionThrown') {
    consoleErrors.push(
      'EXCEPTION: ' +
        (m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text)
    )
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    consoleErrors.push(
      'CONSOLE: ' + m.params.args.map((a) => a.value ?? a.description ?? '').join(' ')
    )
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
  console.log('  截图 →', `${OUT}/${name}.png`)
}

const HELPERS = `
window.__setValue = (el, value) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
  setter.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}
window.__byText = (selector, text) => {
  const nodes = [...document.querySelectorAll(selector)]
  return nodes.find((n) => (n.textContent || '').trim() === text) || null
}
window.__check = (label) => JSON.stringify({
  label,
  w: innerWidth,
  scrollW: document.documentElement.scrollWidth,
  overflow: document.documentElement.scrollWidth > innerWidth + 1,
})
true
`

await send('Page.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', {
  width: 390,
  height: 844,
  deviceScaleFactor: 2,
  mobile: true,
})
await send('Page.navigate', { url: ORIGIN + '/' })
await sleep(3000)
await evalJs(HELPERS)

const problems = []
const check = async (label) => {
  const parsed = JSON.parse(await evalJs(`window.__check(${JSON.stringify(label)})`))
  console.log('  溢出检查', parsed)
  if (parsed.overflow) problems.push(`${label} 横向溢出（scrollWidth ${parsed.scrollW}）`)
  return parsed
}

/* 先切到浅色，方便同时看清浅色配色 */
await evalJs(`location.hash = '#/settings'; true`)
await sleep(900)
await evalJs(`window.__byText('.segmented__item', '浅色').click(); true`)
await sleep(500)
console.log('  主题 =', await evalJs(`document.documentElement.dataset.theme`))
await shot('00-settings-light')
await evalJs(`location.hash = '#/shelf'; true`)
await sleep(900)

console.log('【1】书架空态（浅色）')
await check('书架-空')
await shot('01-shelf-empty')

console.log('【2】新建作品')
await evalJs(`document.querySelector('.fab').click(); true`)
await sleep(600)
await check('新建弹窗')
await shot('02-new-book-dialog')
await evalJs(`window.__setValue(document.querySelector('.modal .input'), '长夜行舟'); true`)
await sleep(200)
await evalJs(`window.__byText('.modal .btn--primary', '开始写').click(); true`)
await sleep(1500)
const bookId = await evalJs(`location.hash.split('/')[2]`)
console.log('  当前路由', await evalJs('location.hash'))

console.log('【3】写作页打字 + 自动保存')
await evalJs(`window.__setValue(document.querySelector('.editor__area'),
  '他推开那扇门的时候，外面的雨正下得没有道理。\\n\\n屋里没有开灯，只有炉火在墙角慢慢地烧。\\n\\n“你来了。”一个声音从暗处传出来。'); true`)
await sleep(1600)
const footText = await evalJs(`document.querySelector('.editor__foot').textContent`)
console.log('  底栏：', footText)
if (!footText.includes('已保存')) problems.push('自动保存没有显示「已保存」')
await check('写作页')
await shot('03-editor-typed')

console.log('【4】目录抽屉 + 加一章')
await evalJs(`document.querySelector('[aria-label="目录"]').click(); true`)
await sleep(600)
await check('目录抽屉')
await shot('04-drawer')
await evalJs(`window.__byText('.mini', '加一章').click(); true`)
await sleep(1200)
console.log('  新章路由', await evalJs('location.hash'))
await shot('05-new-chapter')

console.log('【5】设定页')
await evalJs(`location.hash = '#/bible/' + ${JSON.stringify(bookId)}; true`)
await sleep(1200)
await check('设定页')
await evalJs(`document.querySelector('[aria-label="新增"]').click(); true`)
await sleep(600)
await evalJs(`window.__setValue(document.querySelector('.modal .input'), '林砚'); true`)
await sleep(200)
await evalJs(`window.__byText('.modal .btn--primary', '新增').click(); true`)
await sleep(900)
await shot('06-bible-card')

console.log('【6】梗概页')
await evalJs(`window.__byText('.tab', '梗概').click(); true`)
await sleep(700)
await check('梗概页')
await shot('07-outline')

console.log('【7】设置页深色')
await evalJs(`location.hash = '#/settings'; true`)
await sleep(900)
await evalJs(`window.__byText('.segmented__item', '深色').click(); true`)
await sleep(700)
console.log('  主题 =', await evalJs(`document.documentElement.dataset.theme`))
await shot('08-settings-dark')
await evalJs(`window.__byText('.segmented__item', '浅色').click(); true`)
await sleep(500)
await evalJs(`location.hash = '#/shelf'; true`)
await sleep(900)
await shot('09-shelf-light')

console.log('【8】刷新，验证稿子还在')
await send('Page.navigate', { url: ORIGIN + '/' })
await sleep(3000)
await evalJs(HELPERS)
const shelfInfo = JSON.parse(
  await evalJs(
    `JSON.stringify({ books: document.querySelectorAll('.book-card').length, text: (document.querySelector('.book-card')||{}).textContent || '' })`
  )
)
console.log('  刷新后书架：', shelfInfo)
if (shelfInfo.books !== 1) problems.push('刷新后作品没有持久化')
if (!shelfInfo.text.includes('长夜行舟')) problems.push('刷新后书名不对')

await evalJs(`document.querySelector('.book-card button').click(); true`)
await sleep(1400)
await evalJs(`document.querySelector('[aria-label="目录"]').click(); true`)
await sleep(700)
await evalJs(
  `[...document.querySelectorAll('.drawer .list__title')].find(n => n.textContent.includes('第一章')).closest('.list__item').click(); true`
)
await sleep(1000)
const content = await evalJs(`document.querySelector('.editor__area').value`)
console.log('  正文长度', content.length)
if (!content.includes('雨正下得没有道理')) problems.push('刷新后正文丢失')
await check('写作页-刷新后')
await shot('10-editor-after-reload')

console.log('【9】导出全书')
try {
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
} catch {
  /* 老版本 Chrome 没这条命令 */
}
try {
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWNLOADS })
} catch (error) {
  console.log('  下载目录设置失败：', error.message)
}

/* 拦截剪贴板写入，确认「复制全书」真的产出了全文 */
await evalJs(`
  window.__captured = null
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    get: () => ({ writeText: (text) => { window.__captured = text; return Promise.resolve() } }),
  })
  true
`)

const openExport = async () => {
  await evalJs(`document.querySelector('[aria-label="本章操作"]').click(); true`)
  await sleep(600)
  await evalJs(
    `window.__byText('.sheet__item span', '导出全书').closest('.sheet__item').click(); true`
  )
  await sleep(600)
}

await openExport()
await shot('11-export-sheet')
await evalJs(
  `window.__byText('.sheet__item span', '复制全书到剪贴板').closest('.sheet__item').click(); true`
)
await sleep(1200)
const copied = String(await evalJs(`window.__captured || ''`))
console.log('  复制内容前 100 字：', JSON.stringify(copied.slice(0, 100)))
if (!copied.includes('长夜行舟')) problems.push('导出的全文里没有书名')
if (!copied.includes('雨正下得没有道理')) problems.push('导出的全文里没有正文')

await openExport()
await evalJs(
  `window.__byText('.sheet__item span', '导出 Markdown（.md）').closest('.sheet__item').click(); true`
)
await sleep(2500)
const downloaded = fs.readdirSync(DOWNLOADS).filter((f) => !f.endsWith('.crdownload'))
console.log('  下载目录：', downloaded)
if (downloaded.length === 0) {
  problems.push('Markdown 文件没有下载成功')
} else {
  const text = fs.readFileSync(path.join(DOWNLOADS, downloaded[0]), 'utf8')
  console.log('  文件内容前 80 字：', JSON.stringify(text.slice(0, 80)))
  if (!text.startsWith('# 长夜行舟')) problems.push('Markdown 开头不是书名')
  if (!text.includes('## 第一卷')) problems.push('Markdown 缺少卷标题')
  if (!text.includes('### 第一章')) problems.push('Markdown 缺少章标题')
}

console.log('【10】离线能力与主屏安装')
const offline = JSON.parse(
  await evalJs(`(async () => {
    const manifest = await fetch('./manifest.webmanifest').then(r => r.ok ? r.json() : null).catch(() => null)
    const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null
    return JSON.stringify({
      manifestName: manifest && manifest.name,
      manifestIcons: manifest ? manifest.icons.length : 0,
      swScope: reg ? reg.scope : null,
      swActive: reg ? !!(reg.active || reg.installing || reg.waiting) : false,
    })
  })()`)
)
console.log('  ', offline)
if (!offline.manifestName) problems.push('manifest 读取失败')
if (!offline.swActive) problems.push('Service Worker 没有注册成功')

console.log('\n===== 运行时错误 =====')
if (consoleErrors.length === 0) console.log('  无')
else consoleErrors.forEach((e) => console.log('  ' + e))

console.log('\n===== 结论 =====')
if (problems.length === 0 && consoleErrors.length === 0) console.log('  全部通过 ✅')
else problems.forEach((p) => console.log('  ✗ ' + p))

ws.close()
cleanup()
process.exit(problems.length > 0 || consoleErrors.length > 0 ? 1 : 0)
