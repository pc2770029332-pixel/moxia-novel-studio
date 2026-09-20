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
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = 9333
const WEB_PORT = 8123
const ORIGIN = `http://127.0.0.1:${WEB_PORT}`
const OUT = '/tmp/moxia-shots'
const DOWNLOADS = '/tmp/moxia-downloads'
const PROFILE = '/tmp/cdp-profile-moxia'
/* 默认验收构建产物 dist/。想验收「真正发布出去的那一份」就传：
     MOXIA_WEB_ROOT=../site npm run verify
   ——发布完拿它跑一遍，验的才是领导手机上真正会下载到的东西。 */
const DIST = process.env.MOXIA_WEB_ROOT
  ? path.resolve(process.env.MOXIA_WEB_ROOT)
  : fileURLToPath(new URL('../dist/', import.meta.url))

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
  console.error(`没有找到 ${path.join(DIST, 'index.html')}，请先跑： npm run build`)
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

/* ★ 上一轮如果中途崩了，可能留下吃内存的 Chrome 占着 profile 和调试端口。
   不清掉的话这一轮会连上旧实例、读到上一轮的数据，结论全是假的。 */
spawnSync('pkill', ['-f', PROFILE], { stdio: 'ignore' })
await sleep(800)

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

/* 出错也要收尾，否则 Chrome 会留在后台 */
process.on('uncaughtException', (error) => {
  console.error('\n脚本出错：', error && error.message ? error.message : error)
  cleanup()
  process.exit(1)
})
process.on('unhandledRejection', (error) => {
  console.error('\n脚本出错：', error && error.message ? error.message : error)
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

/* ★ 页面切来切去的时候，「睡固定毫秒」是会骗人的：
   机器慢一点就还没渲染完，元素找不到，报的却是「功能坏了」。
   统一改成等元素真的出现（最多等 8 秒），等不到才判定为问题。 */
const waitFor = async (selector, timeout = 8000) => {
  const deadline = Date.now() + timeout
  for (;;) {
    const found = await evalJs(`!!document.querySelector(${JSON.stringify(selector)})`)
    if (found) return true
    if (Date.now() > deadline) throw new Error('等不到元素出现：' + selector)
    await sleep(150)
  }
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

console.log('【2】新建作品：默认进「策划」聊天页')
await evalJs(`document.querySelector('.fab').click(); true`)
await sleep(1000)
console.log('  当前路由', await evalJs('location.hash'))
const ideateUi = JSON.parse(
  await evalJs(`JSON.stringify({
    hash: location.hash,
    compose: !!document.querySelector('.chat-compose__input'),
    starters: document.querySelectorAll('.starter').length,
    manual: (document.querySelector('.textbtn') || {}).textContent || '',
  })`)
)
console.log('  聊天页：', JSON.stringify(ideateUi))
if (ideateUi.hash !== '#/new') problems.push('点「新建作品」没有进聊天页')
if (!ideateUi.compose) problems.push('聊天页没有输入框')
if (ideateUi.starters !== 3) problems.push('聊天页起头示例不是 3 条')
if (ideateUi.manual !== '自己填') problems.push('聊天页缺少「自己填」的退路')
await check('策划聊天页')
await shot('02-new-ideate')

console.log('【2】新建作品（自己填：创作任务书）')
await evalJs(`location.hash = '#/new/manual'; true`)
await sleep(900)
await check('立项表单')
await shot('02-new-book-form')

await evalJs(`window.__setValue(document.querySelector('.list .input'), '长夜行舟'); true`)
await sleep(250)
await evalJs(`window.__byText('.chip', '都市').click(); true`)
await sleep(350)
const chipOn = await evalJs(`!!document.querySelector('.chip--active')`)
if (!chipOn) problems.push('类型快捷标签点了没反应')
await evalJs(
  `window.__setValue(document.querySelector('.list .textarea'), '一个送快递的年轻人，发现自己送的每一单都在改变别人的命运。'); true`
)
await sleep(350)
await check('立项表单-已填')
await shot('02b-new-book-filled')

/* 「更多设置」折叠区要能展开，里面的三列篇幅也要能填 */
await evalJs(`document.querySelector('.more-toggle').click(); true`)
await sleep(500)
const moreUi = JSON.parse(
  await evalJs(`JSON.stringify({
    open: !!document.querySelector('.triple'),
    fields: [...document.querySelectorAll('.triple__label')].map((n) => n.textContent),
  })`)
)
console.log('  更多设置：', JSON.stringify(moreUi))
if (!moreUi.open) problems.push('「更多设置」展不开')
if (moreUi.fields.length !== 3) problems.push('篇幅三列没出来')
await check('立项表单-更多设置')
await shot('02c-new-book-more')

await evalJs(`window.__byText('.bottom-bar .btn', '建好，进去看看').click(); true`)
await waitFor('.pipeline')
const bookId = await evalJs(`location.hash.split('/')[2]`)
console.log('  当前路由', await evalJs('location.hash'))

console.log('【2.5】书详情页 · 创作流水线')
await check('书详情页')
const pipeline = JSON.parse(
  await evalJs(`JSON.stringify({
    stages: [...document.querySelectorAll('.stage__name')].map((n) => n.textContent),
    badges: document.querySelectorAll('.stage__badge').length,
    notice: !!document.querySelector('.notice'),
    autoOn: !!document.querySelector('.switch--on'),
    progress: !!document.querySelector('.progress__bar'),
    title: (document.querySelector('.topbar__title') || {}).textContent || '',
    subtitle: (document.querySelector('.topbar__subtitle') || {}).textContent || '',
  })`)
)
console.log('  流水线：', JSON.stringify(pipeline))
if (pipeline.stages.length !== 6) problems.push(`流水线不是 6 个环节（实测 ${pipeline.stages.length}）`)
if (pipeline.badges !== 6) problems.push('流水线环节没有状态标记')
if (!pipeline.progress) problems.push('书详情页缺少进度条')
if (!pipeline.title.includes('长夜行舟')) problems.push('书详情页标题不对')
if (!pipeline.subtitle.includes('都市')) problems.push('书详情页没显示任务书里的类型')
if (pipeline.autoOn) problems.push('「全自动」开关默认不该是开着的')
await shot('02d-book-home')

/* 点「全书大纲」应当直接进环节执行页 */
await evalJs(`document.querySelector('.stage').click(); true`)
await waitFor('.stage-head')
const stageRoute = await evalJs('location.hash')
console.log('  环节执行页路由', stageRoute)
if (!String(stageRoute).includes('/stage/')) problems.push('点环节没有进执行页')
const stagePage = JSON.parse(
  await evalJs(`JSON.stringify({
    head: (document.querySelector('.stage-head__name') || {}).textContent || '',
    notice: !!document.querySelector('.notice'),
    buttons: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()),
  })`)
)
console.log('  大纲执行页：', JSON.stringify(stagePage))
if (!stagePage.head.includes('全书大纲')) problems.push('大纲执行页没打开')
if (!stagePage.notice) problems.push('没配 AI 时执行页没有提示条')
if (!stagePage.buttons.some((b) => b.includes('开始生成大纲'))) problems.push('大纲执行页没有开始按钮')
await check('大纲执行页')
await shot('02e-stage-outline')

/* 还没接上的环节（只剩「本卷规划」），点了应当弹说明层 */
await evalJs(`document.querySelector('.topbar .iconbtn').click(); true`)
await waitFor('.pipeline')
const openedSheet = await evalJs(`(() => {
  const stage = [...document.querySelectorAll('.stage')].find((n) => n.textContent.includes('本卷规划'))
  if (!stage) return false
  stage.click()
  return true
})()`)
if (!openedSheet) problems.push('书页上没有「本卷规划」这一环')
await sleep(600)
const stageSheet = await evalJs(
  `[...document.querySelectorAll('.sheet__item span')].map((n) => n.textContent).join(' | ')`
)
console.log('  环节抽屉：', stageSheet)
if (!stageSheet.includes('去改创作任务书')) problems.push('环节抽屉里没有跳转入口')
if (stageSheet.includes('「」')) problems.push('环节抽屉里的模型名是空的')
await shot('02f-stage-sheet')

/* 关掉说明层，不然它盖在书页上，下面的点击都点不到 */
await evalJs(`window.__byText('.sheet__cancel', '取消').click(); true`)
await sleep(600)

/* 已经接上的环节，从书页点进去应当直接进执行页（六环现在都能跑） */
const clickStage = (label) =>
  evalJs(`(() => {
    const stage = [...document.querySelectorAll('.stage')].find((n) => n.textContent.includes(${JSON.stringify(label)}))
    if (!stage) return false
    stage.click()
    return true
  })()`)

for (const [label, head] of [
  ['润色归档', '润色归档'],
  ['连续性记忆', '连续性记忆'],
]) {
  const clicked = await clickStage(label)
  if (!clicked) {
    problems.push(`书页上没有「${label}」这一环`)
    continue
  }
  let actual = ''
  try {
    await waitFor('.stage-head__name', 10000)
    actual = String(
      await evalJs(`(document.querySelector('.stage-head__name') || {}).textContent || ''`)
    )
  } catch {
    /* 下面统一报问题，这里不重复 */
  }
  const hash = await evalJs('location.hash')
  console.log(`  点「${label}」→ ${hash} · ${actual}`)
  if (!String(hash).includes('/stage/')) problems.push(`点「${label}」没有进执行页`)
  if (!actual.includes(head)) problems.push(`点「${label}」打开的是「${actual}」`)
  await evalJs(`document.querySelector('.topbar .iconbtn').click(); true`)
  await waitFor('.pipeline')
}
await shot('02g-six-stages')

/* 全自动开关要能拨动并落库 */
await evalJs(`document.querySelector('.switch').click(); true`)
await sleep(700)
const autoOn = await evalJs(`!!document.querySelector('.switch--on')`)
if (!autoOn) problems.push('「全自动」开关拨不动')
await evalJs(`document.querySelector('.switch').click(); true`)
await sleep(700)

/* 快捷入口 → 回来改任务书，之前填的应当带出来 */
await evalJs(`window.__byText('.list__title', '创作任务书').closest('.list__item').click(); true`)
await waitFor('.chip')
const backBrief = JSON.parse(
  await evalJs(`JSON.stringify({
    route: location.hash,
    title: (document.querySelector('.list .input') || {}).value || '',
    chip: (document.querySelector('.chip--active') || {}).textContent || '',
    logline: (document.querySelector('.list .textarea') || {}).value || '',
  })`)
)
console.log('  回来改任务书：', JSON.stringify(backBrief))
if (!backBrief.route.startsWith('#/brief/')) problems.push('「创作任务书」入口没进任务书页')
if (backBrief.title !== '长夜行舟') problems.push('回来改任务书时没带出书名')
if (backBrief.chip !== '都市') problems.push('回来改任务书时没带出类型')
if (!backBrief.logline.includes('送快递')) problems.push('回来改任务书时没带出一句话故事')
await check('任务书-回改')
await shot('02g-brief-edit')
await evalJs(`document.querySelector('.topbar .iconbtn').click(); true`)
await waitFor('.pipeline')

console.log('【3】写作页打字 + 自动保存')
await evalJs(`document.querySelector('.bottom-bar .btn').click(); true`)
await waitFor('.editor__area')
console.log('  写作页路由', await evalJs('location.hash'))

/* ★ 键盘不许挡住输入框（v0.5.0）：安卓 15+ 少了这句声明，软键盘弹出来只缩
   「视觉视口」、布局视口不变，编辑区底下那段就被压在键盘下面了。 */
const viewportMeta = String(
  await evalJs(`(document.querySelector('meta[name="viewport"]') || {}).content || ''`)
)
if (!viewportMeta.includes('interactive-widget=resizes-content')) {
  problems.push('viewport 少了 interactive-widget=resizes-content（键盘会挡住输入框）')
}

/* ★ 打字之前先量一遍布局（v0.5.0）：自动保存不许让任何东西挪位置。
   以前底部「保存中…/已保存」是忽隐忽现的，一出现就把「上一章/下一章」挤得换行，
   底部栏变高 → 正文框变矮 → 领导正看的那一行就跑了（停一次笔跳一下）。 */
const layoutOf = `(() => {
  const r = document.querySelector('.editor__area').getBoundingClientRect()
  const f = document.querySelector('.editor__foot').getBoundingClientRect()
  return JSON.stringify({
    area: Math.round(r.height),
    areaTop: Math.round(r.top),
    foot: Math.round(f.height),
  })
})()`
const layoutBefore = JSON.parse(await evalJs(layoutOf))

await evalJs(`window.__setValue(document.querySelector('.editor__area'),
  '他推开那扇门的时候，外面的雨正下得没有道理。\\n\\n屋里没有开灯，只有炉火在墙角慢慢地烧。\\n\\n“你来了。”一个声音从暗处传出来。'); true`)
await sleep(1600)
const footText = await evalJs(`document.querySelector('.editor__foot').textContent`)
console.log('  底栏：', footText)
if (!footText.includes('已保存')) problems.push('自动保存没有显示「已保存」')

/* ★ 存完之后再量一遍，三个数必须一模一样（v0.5.0） */
const layoutAfter = JSON.parse(await evalJs(layoutOf))
console.log('  布局（存前 / 存后）：', JSON.stringify({ before: layoutBefore, after: layoutAfter }))
if (layoutAfter.foot !== layoutBefore.foot) {
  problems.push(
    `自动保存时底部栏高度变了（${layoutBefore.foot} → ${layoutAfter.foot}），正文框会跟着跳`
  )
}
if (layoutAfter.area !== layoutBefore.area) {
  problems.push(`自动保存时正文框高度变了（${layoutBefore.area} → ${layoutAfter.area}）`)
}
if (layoutAfter.areaTop !== layoutBefore.areaTop) {
  problems.push(`自动保存时正文框位置变了（${layoutBefore.areaTop} → ${layoutAfter.areaTop}）`)
}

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

/* 点书卡进的是书详情页，再从详情页进写作页 */
await waitFor('.book-card')
await evalJs(`document.querySelector('.book-card button').click(); true`)
await waitFor('.pipeline')
await evalJs(`document.querySelector('.bottom-bar .btn').click(); true`)
await waitFor('.editor__area')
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

console.log('【11】数据操作回归（跨卷移动 / 排序 / 删除）')

const openDrawer = async () => {
  await evalJs(`document.querySelector('[aria-label="目录"]').click(); true`)
  await sleep(700)
}
const openChapterMenu = async () => {
  await evalJs(`document.querySelector('[aria-label="本章操作"]').click(); true`)
  await sleep(600)
}
const clickSheetItem = async (label) => {
  await evalJs(
    `window.__byText('.sheet__item span', ${JSON.stringify(label)}).closest('.sheet__item').click(); true`
  )
  await sleep(800)
}
const clickConfirm = async (label) => {
  await evalJs(
    `window.__byText('.modal .btn--danger', ${JSON.stringify(label)}).closest('button').click(); true`
  )
  await sleep(1100)
}
const readGroups = async () =>
  JSON.parse(
    await evalJs(`JSON.stringify([...document.querySelectorAll('.drawer .vol-header')].map((h) => ({
      vol: h.querySelector('.vol-header__title').textContent,
      chapters: [...(h.nextElementSibling ? h.nextElementSibling.querySelectorAll('.list__title') : [])].map((n) => n.textContent),
    })))`)
  )
const volumeHeaderJs = (name) =>
  `[...document.querySelectorAll('.drawer .vol-header')].find((x) => x.textContent.includes(${JSON.stringify(name)}))`

/* 11.1 新建一卷 */
await openDrawer()
await evalJs(`document.querySelector('[aria-label="新建一卷"]').click(); true`)
await sleep(600)
await evalJs(`window.__setValue(document.querySelector('.modal .input'), '第二卷'); true`)
await sleep(200)
await evalJs(`window.__byText('.modal .btn--primary', '建好').click(); true`)
await sleep(1100)
await openDrawer()
let groups = await readGroups()
console.log('  卷：', groups.map((g) => g.vol))
if (!groups.some((g) => g.vol === '第二卷')) problems.push('新建卷失败')

/* 11.2 在第二卷里加一章，并改成独一无二的名字，免得和别的章重名看不出对错 */
const vol1Before = (groups.find((g) => g.vol === '第一卷') || { chapters: [] }).chapters.length
await evalJs(`(() => { const h = ${volumeHeaderJs('第二卷')}; h.querySelector('.mini').click(); return true })()`)
await sleep(1300)
await openChapterMenu()
await clickSheetItem('重命名本章')
await sleep(500)
await evalJs(`window.__setValue(document.querySelector('.modal .input'), '第二卷的一章'); true`)
await sleep(200)
await evalJs(`window.__byText('.modal .btn--primary', '保存').click(); true`)
await sleep(1000)
await openDrawer()
groups = await readGroups()
console.log('  加章后：', JSON.stringify(groups))
const vol2 = groups.find((g) => g.vol === '第二卷')
if (!vol2 || vol2.chapters.length !== 1 || vol2.chapters[0] !== '第二卷的一章') {
  problems.push('在指定卷里加章 / 改名失败')
}

/* 11.3 把这一章移到上一卷 */
await openChapterMenu()
await clickSheetItem('移到上一卷')
await openDrawer()
groups = await readGroups()
console.log('  跨卷移动后：', JSON.stringify(groups))
const vol1AfterMove = (groups.find((g) => g.vol === '第一卷') || { chapters: [] }).chapters
const vol2AfterMove = (groups.find((g) => g.vol === '第二卷') || { chapters: [] }).chapters
if (vol1AfterMove.length !== vol1Before + 1) problems.push('跨卷移动：目标卷没收到这一章')
if (!vol1AfterMove.includes('第二卷的一章')) problems.push('跨卷移动：章没落到目标卷')
if (vol2AfterMove.length !== 0) problems.push('跨卷移动：原卷没清空')

/* 11.4 章上移 */
const indexBeforeMoveUp = vol1AfterMove.indexOf('第二卷的一章')
await evalJs(
  `[...document.querySelectorAll('.drawer .list__title')].find((n) => n.textContent === '第二卷的一章').closest('.list__item').click(); true`
)
await sleep(1000)
await openChapterMenu()
await clickSheetItem('本章上移')
await openDrawer()
groups = await readGroups()
const vol1Order = (groups.find((g) => g.vol === '第一卷') || { chapters: [] }).chapters
const indexAfterMoveUp = vol1Order.indexOf('第二卷的一章')
console.log('  上移：第', indexBeforeMoveUp, '位 → 第', indexAfterMoveUp, '位', JSON.stringify(vol1Order))
if (indexAfterMoveUp !== indexBeforeMoveUp - 1) problems.push('章上移没有生效')

/* 11.5 删章 */
await evalJs(
  `[...document.querySelectorAll('.drawer .list__title')].find((n) => n.textContent === '第二卷的一章').closest('.list__item').click(); true`
)
await sleep(1000)
await openChapterMenu()
await clickSheetItem('删除本章')
await clickConfirm('确认删除')
await openDrawer()
groups = await readGroups()
const vol1AfterDelete = (groups.find((g) => g.vol === '第一卷') || { chapters: [] }).chapters
console.log('  删章后第一卷：', JSON.stringify(vol1AfterDelete))
if (vol1AfterDelete.includes('第二卷的一章')) problems.push('删章没有生效')
if (vol1AfterDelete.length !== vol1Before) problems.push('删章后章节数没有回到原来的数')

/* 11.6 删卷 */
await evalJs(`(() => { const h = ${volumeHeaderJs('第二卷')}; h.querySelector('[aria-label="本卷操作"]').click(); return true })()`)
await sleep(600)
await clickSheetItem('删除这一卷')
await clickConfirm('确认删除')
await openDrawer()
groups = await readGroups()
console.log('  删卷后：', groups.map((g) => g.vol))
if (groups.some((g) => g.vol === '第二卷')) problems.push('删卷没有生效')
await evalJs(`document.querySelector('[aria-label="关闭"]').click(); true`)
await sleep(500)

/* 11.7 设置持久化 */
await evalJs(`location.hash = '#/settings'; true`)
await sleep(1000)
/* 按标签文字找「字号」那个滑块，不要用「第几个」——页面结构一变就指错 */
await evalJs(`(() => {
  const row = [...document.querySelectorAll('.row')].find((node) => {
    const label = node.querySelector('.row__label')
    return label && label.textContent.includes('字号')
  })
  if (!row) throw new Error('找不到「字号」这一行')
  const el = row.querySelector('.slider')
  if (!el) throw new Error('「字号」那一行里没有滑块')
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setter.call(el, '22')
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return true
})()`)
await sleep(800)
await send('Page.navigate', { url: ORIGIN + '/' })
await sleep(2600)
await evalJs(HELPERS)
const fontSize = await evalJs(
  `getComputedStyle(document.documentElement).getPropertyValue('--editor-font-size').trim()`
)
console.log('  刷新后字号 =', fontSize)
if (fontSize !== '22px') problems.push('设置没有持久化（字号）')

/* 11.8 AI 配置界面在不在 */
await evalJs(`location.hash = '#/settings'; true`)
await sleep(1000)
const aiUi = await evalJs(`(() => {
  const text = document.body.innerText
  const labels = [...document.querySelectorAll('.row__label')].map((n) => n.textContent.trim())
  const passwords = [...document.querySelectorAll('.input')].filter((n) => n.type === 'password')
  return {
    gateway: labels.includes('网关地址'),
    key: labels.includes('密钥') && passwords.length >= 1,
    model: labels.includes('默认模型'),
    roles: ['策划', '大纲师', '规划师', '细纲师', '主笔', '润色师', '记忆官'].filter((r) => text.includes(r)).length,
    test: text.includes('测试连接'),
    advanced: text.includes('AI 高级设置'),
  }
})()`)
console.log('  AI 配置界面：', JSON.stringify(aiUi))
if (!aiUi.gateway || !aiUi.key || !aiUi.model) problems.push('设置页缺少 AI 配置项')
if (aiUi.roles !== 7) problems.push('七个角色（含策划）的模型配置不齐')
if (!aiUi.test) problems.push('缺少「测试连接」按钮')
if (!aiUi.advanced) problems.push('缺少 AI 高级设置')

console.log('【12】整库备份 → 清空 → 覆盖导入')

/* 12.1 导出整库备份 */
await evalJs(`location.hash = '#/settings'; true`)
await sleep(1000)
await evalJs(
  `window.__byText('.list__title', '导出整库备份').closest('.list__item').click(); true`
)
await sleep(2600)
const jsonFiles = fs.readdirSync(DOWNLOADS).filter((f) => f.endsWith('.json'))
console.log('  备份文件：', jsonFiles)
if (jsonFiles.length === 0) problems.push('整库备份没有下载成功')

/* 12.2 清空所有作品 */
await evalJs(
  `window.__byText('.list__title', '清空所有作品').closest('.list__item').click(); true`
)
await sleep(700)
await clickConfirm('我确定，清空')
await evalJs(`location.hash = '#/shelf'; true`)
await sleep(1200)
const afterWipe = await evalJs(`document.querySelectorAll('.book-card').length`)
console.log('  清空后书架作品数 =', afterWipe)
if (afterWipe !== 0) problems.push('清空数据没有生效')

/* 12.3 覆盖导入备份
   无头 Chrome 弹不出原生文件选择框，所以只在测试侧把 input[type=file] 的 click 换掉，
   直接塞一个 File 并派发 change —— App 自己的读取/解析/落库逻辑照常跑。 */
if (jsonFiles.length > 0) {
  const backupText = fs.readFileSync(path.join(DOWNLOADS, jsonFiles[0]), 'utf8')
  await evalJs(`
    window.__backupText = ${JSON.stringify(backupText)}
    window.__stubError = null
    if (!window.__origCreateElement) {
      window.__origCreateElement = document.createElement.bind(document)
      document.createElement = (tag) => {
        const el = window.__origCreateElement(tag)
        if (String(tag).toLowerCase() === 'input') {
          const originalClick = el.click.bind(el)
          el.click = () => {
            if (el.type !== 'file') return originalClick()
            try {
              const file = new File([window.__backupText], 'backup.json', { type: 'application/json' })
              const transfer = new DataTransfer()
              transfer.items.add(file)
              Object.defineProperty(el, 'files', { value: transfer.files, configurable: true })
              setTimeout(() => el.dispatchEvent(new Event('change', { bubbles: true })), 30)
            } catch (error) {
              window.__stubError = String(error)
            }
            return undefined
          }
        }
        return el
      }
    }
    true
  `)

  await evalJs(`location.hash = '#/settings'; true`)
  await sleep(1000)
  await evalJs(`window.__byText('.list__title', '导入备份').closest('.list__item').click(); true`)
  await sleep(700)
  await clickSheetItem('覆盖导入（清空后导入）')
  await sleep(1400)
  const stubError = await evalJs(`window.__stubError`)
  if (stubError) console.log('  测试桩报错：', stubError)
  await clickConfirm('覆盖导入')
  await sleep(1600)

  await evalJs(`location.hash = '#/shelf'; true`)
  await sleep(1400)
  const restored = JSON.parse(
    await evalJs(
      `JSON.stringify({ books: document.querySelectorAll('.book-card').length, text: (document.querySelector('.book-card')||{}).textContent || '' })`
    )
  )
  console.log('  导入后书架：', restored)
  if (restored.books !== 1) problems.push('覆盖导入后作品没有恢复')
  if (!restored.text.includes('长夜行舟')) problems.push('覆盖导入后书名不对')

  /* 12.4 恢复后正文也要在 */
  await waitFor('.book-card')
  await evalJs(`document.querySelector('.book-card button').click(); true`)
  await waitFor('.pipeline')
  await evalJs(`document.querySelector('.bottom-bar .btn').click(); true`)
  await waitFor('.editor__area')
  await openDrawer()
  await evalJs(
    `[...document.querySelectorAll('.drawer .list__title')].find(n => n.textContent.includes('第一章')).closest('.list__item').click(); true`
  )
  await sleep(1000)
  const restoredText = await evalJs(`document.querySelector('.editor__area').value`)
  console.log('  恢复后正文长度', restoredText.length)
  if (!restoredText.includes('雨正下得没有道理')) problems.push('覆盖导入后正文丢失')
  await check('写作页-恢复后')
  await shot('12-after-restore')
}

/* ============================================================
   【13】主题：浅色必须真是浅色，深色必须真是深色
   ------------------------------------------------------------
   安卓浏览器有「自动深色」(Auto Dark Theme) 机制：页面不声明 color-scheme 时，
   浏览器会把浅色页面自己压暗 —— 用户选「浅色」却看到黑的，跟「深色」几乎一样。
   这里用 CDP 把「自动深色」强制打开，然后**直接采样渲染出来的像素**来断言，
   光看 CSS 变量是看不出来的（变量一直是对的，被压暗的是最终画面）。
   ============================================================ */
console.log('【13】主题配色（在「自动深色」强制开启下验证）')

try {
  await send('Emulation.setAutoDarkModeOverride', { enabled: true })
  console.log('  已强制开启浏览器的「自动深色」（模拟安卓手机）')
} catch (error) {
  console.log('  无法开启自动深色模拟：', error.message)
}

/** 采样页面上某一点的**真实渲染颜色**（不是 CSS 值，是最终像素） */
const samplePixel = async (x, y) => {
  const shotData = await send('Page.captureScreenshot', {
    format: 'png',
    clip: { x, y, width: 4, height: 4, scale: 1 },
  })
  const value = await evalJs(`(async () => {
    const img = new Image()
    await new Promise((res, rej) => {
      img.onload = res
      img.onerror = () => rej(new Error('截图解码失败'))
      img.src = 'data:image/png;base64,${shotData.data}'
    })
    const canvas = document.createElement('canvas')
    canvas.width = img.width
    canvas.height = img.height
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const d = ctx.getImageData(1, 1, 1, 1).data
    return d[0] + ',' + d[1] + ',' + d[2]
  })()`)
  return value.split(',').map(Number)
}

const switchTheme = async (label) => {
  await evalJs(`location.hash = '#/settings'; true`)
  await sleep(1000)
  await evalJs(`window.__byText('.segmented__item', ${JSON.stringify(label)}).click(); true`)
  await sleep(800)
  // 回到书架，采样点落在卡片下方的空白背景上，读到的就是 --bg
  await evalJs(`location.hash = '#/shelf'; true`)
  await sleep(900)
}

/* 采样点：书架页卡片下方的空白处，读到的是页面底色 */
const SAMPLE_X = 195
const SAMPLE_Y = 600

await switchTheme('浅色')
const lightPixel = await samplePixel(SAMPLE_X, SAMPLE_Y)
const lightScheme = await evalJs(`getComputedStyle(document.documentElement).colorScheme`)
console.log(`  浅色：像素 rgb(${lightPixel})  color-scheme = ${lightScheme}`)
await shot('13-theme-light-autodark')
if (lightPixel[0] < 200 || lightPixel[1] < 200) {
  problems.push(`「浅色」被浏览器压暗了（实测 rgb(${lightPixel})，应当是接近白色）`)
}
if (!lightScheme.includes('light') || lightScheme.includes('dark')) {
  problems.push(`浅色的 color-scheme 不对：${lightScheme}`)
}

await switchTheme('深色')
const darkPixel = await samplePixel(SAMPLE_X, SAMPLE_Y)
const darkScheme = await evalJs(`getComputedStyle(document.documentElement).colorScheme`)
console.log(`  深色：像素 rgb(${darkPixel})  color-scheme = ${darkScheme}`)
await shot('13-theme-dark-autodark')
if (darkPixel[0] > 60 || darkPixel[1] > 60) {
  problems.push(`「深色」不够深（实测 rgb(${darkPixel})，应当是接近黑色）`)
}
if (!darkScheme.includes('dark') || darkScheme.includes('light')) {
  problems.push(`深色的 color-scheme 不对：${darkScheme}`)
}

const contrast = lightPixel[0] - darkPixel[0]
console.log(`  两套主题的亮度差：${contrast}（越大差别越明显）`)
if (contrast < 120) problems.push(`浅色和深色差别太小（亮度只差 ${contrast}）`)

/* ============================================================
   【14】新页面（书详情 / 任务书）在深色下也得看得清
   ============================================================ */
console.log('【14】深色下的新页面')

await switchTheme('深色')
await waitFor('.book-card')
await evalJs(`document.querySelector('.book-card button').click(); true`)
await waitFor('.pipeline')
const darkHome = JSON.parse(
  await evalJs(`(() => {
    const rgb = (c) => (c.match(/\\d+/g) || []).slice(0, 3).map(Number)
    return JSON.stringify({
      name: rgb(getComputedStyle(document.querySelector('.stage__name')).color),
      duty: rgb(getComputedStyle(document.querySelector('.stage__duty')).color),
      card: rgb(getComputedStyle(document.querySelector('.pipeline')).backgroundColor),
    })
  })()`)
)
console.log('  书详情页深色：', JSON.stringify(darkHome))
if (darkHome.name[0] < 150) problems.push(`深色下环节标题太暗（rgb(${darkHome.name})）`)
if (darkHome.duty[0] < 80) problems.push(`深色下环节说明太暗（rgb(${darkHome.duty})）`)
if (darkHome.card[0] > 80) problems.push(`深色下流水线卡片不够深（rgb(${darkHome.card})）`)
await check('书详情-深色')
await shot('14-book-home-dark')

await evalJs(`location.hash = '#/new/manual'; true`)
await waitFor('.chip')
const darkBrief = JSON.parse(
  await evalJs(`(() => {
    const rgb = (c) => (c.match(/\\d+/g) || []).slice(0, 3).map(Number)
    return JSON.stringify({
      chip: rgb(getComputedStyle(document.querySelector('.chip')).color),
      input: rgb(getComputedStyle(document.querySelector('.input')).backgroundColor),
    })
  })()`)
)
console.log('  任务书深色：', JSON.stringify(darkBrief))
if (darkBrief.chip[0] < 100) problems.push(`深色下类型标签太暗（rgb(${darkBrief.chip})）`)
if (darkBrief.input[0] > 90) problems.push(`深色下输入框不够深（rgb(${darkBrief.input})）`)
await check('任务书-深色')
await shot('14b-brief-dark')

/* 主笔创作页的深色渲染放在 verify_stage 里查：那边有真数据（细纲 + 初稿）才显示得出
   初稿卡片，而且跑在 vite 开发服务器上，能直接 import 源码。
   这里发的是打包产物（静态服务器），源码 import 不进来。 */

await send('Emulation.setAutoDarkModeOverride', { enabled: false })
await switchTheme('跟随系统')

console.log('\n===== 运行时错误 =====')
if (consoleErrors.length === 0) console.log('  无')
else consoleErrors.forEach((e) => console.log('  ' + e))

console.log('\n===== 结论 =====')
if (problems.length === 0 && consoleErrors.length === 0) console.log('  全部通过 ✅')
else problems.forEach((p) => console.log('  ✗ ' + p))

ws.close()
cleanup()
process.exit(problems.length > 0 || consoleErrors.length > 0 ? 1 : 0)
