/**
 * 「策划」聊天页验收：`npm run verify:ideate`
 *
 * 起 vite 开发服务器，注入一个假网关，把「新建作品」这条路从头到尾跑一遍：
 *
 *   1. 没配 AI 时的退路 —— 要说清缺什么，而且给「去设置」「我自己填」两条路
 *   2. 聊天流式 —— 字要一个个冒出来，不能等半天一次性出现
 *   3. 多轮对话 —— 第二次请求必须带着第一次的历史（system/user/assistant/user）
 *   4. 提炼成任务书 —— JSON 要解析成卡片：书名候选、类型、故事、篇幅都对得上
 *   5. 改字段 → 开工 —— 建书要落库，任务书十个字段要进 project.brief
 *   6. 会话清干净 —— 建完书再进来应该是空的，不能残留上一本的想法
 *   7. 中断不丢 —— 中途点「停下」，已经收到的半截内容要留在界面上
 *   8. 提炼失败有出路 —— 要提示「再点一次」，而且聊天记录不能丢
 *
 * 全程不碰真实网关，不花额度。
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = 9337
const DEV_PORT = 5202
const PROFILE = '/tmp/cdp-profile-moxia-ideate'
const OUT = '/tmp/moxia-ideate-probe'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const problems = []

spawnSync('pkill', ['-f', 'cdp-profile-moxia-ideate'])
fs.rmSync(PROFILE, { recursive: true, force: true })
fs.rmSync(OUT, { recursive: true, force: true })
fs.mkdirSync(OUT, { recursive: true })

const dev = spawn(
  '/usr/local/bin/npm',
  ['run', 'dev', '--', '--host', '127.0.0.1', '--port', String(DEV_PORT), '--strictPort'],
  { cwd: process.cwd(), stdio: 'ignore', env: { ...process.env, NODE_OPTIONS: '' } }
)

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

let ws = null
const cleanup = () => {
  try {
    ws?.close()
  } catch {
    /* 忽略 */
  }
  try {
    chrome.kill()
  } catch {
    /* 忽略 */
  }
  try {
    dev.kill()
  } catch {
    /* 忽略 */
  }
}
const die = (error) => {
  console.log('脚本崩了：', error?.message ?? error)
  cleanup()
  spawnSync('pkill', ['-f', 'cdp-profile-moxia-ideate'])
  process.exit(1)
}
process.on('uncaughtException', die)
process.on('unhandledRejection', die)

async function waitForUrl(url, timeoutMs) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      if ((await fetch(url)).ok) return true
    } catch {
      /* 还没起来 */
    }
    await sleep(300)
  }
  return false
}

if (!(await waitForUrl(`http://127.0.0.1:${DEV_PORT}/`, 45000))) {
  console.log('开发服务器没起来')
  cleanup()
  process.exit(1)
}
console.log('开发服务器就绪')

if (!(await waitForUrl(`http://127.0.0.1:${PORT}/json/version`, 30000))) {
  console.log('Chrome 没起来，检查路径：' + CHROME)
  cleanup()
  process.exit(1)
}
await sleep(500)

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
ws = new WebSocket(targets.find((item) => item.type === 'page').webSocketDebuggerUrl)
await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }))

let msgId = 0
const pending = new Map()
const consoleErrors = []

ws.addEventListener('message', (event) => {
  const message = JSON.parse(event.data)
  if (message.id && pending.has(message.id)) {
    const { resolve, reject } = pending.get(message.id)
    pending.delete(message.id)
    if (message.error) reject(new Error(message.error.message))
    else resolve(message.result)
    return
  }
  if (message.method === 'Runtime.exceptionThrown') {
    consoleErrors.push(message.params.exceptionDetails?.exception?.description ?? '未知异常')
  }
  if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
    consoleErrors.push(
      'CONSOLE: ' + message.params.args.map((a) => a.value ?? a.description ?? '').join(' ')
    )
  }
})

const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++msgId
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })

async function evalJs(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  })
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? '页面里出错了')
  }
  return result.result.value
}

async function shot(name) {
  const result = await send('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(result.data, 'base64'))
}

async function check(label) {
  const overflow = await evalJs(
    'document.documentElement.scrollWidth - document.documentElement.clientWidth'
  )
  if (overflow > 1) problems.push(`${label}：横向溢出 ${overflow}px`)
}

async function waitFor(selector, timeoutMs = 8000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await evalJs(`!!document.querySelector(${JSON.stringify(selector)})`)) return true
    await sleep(150)
  }
  return false
}

const HELPERS = `
window.__byText = (selector, text) =>
  [...document.querySelectorAll(selector)].find((n) => (n.textContent || '').trim() === text) || null
window.__setValue = (el, value) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
  setter.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}
true
`

/* ============================================================
   假网关
   ------------------------------------------------------------
   只拦 mock.local，其它一律放行。
   ★ 聊天和提炼走同一个网关，靠 system 提示区分要回什么——
     提炼的 system 里有「只输出一个 JSON 对象」，聊天没有。
   ============================================================ */

await send('Page.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', {
  width: 390,
  height: 844,
  deviceScaleFactor: 3,
  mobile: true,
})
/* ★ 主流程固定在浅色下跑。
   两件事都要做：`prefers-color-scheme`（主题设的是「跟随系统」，这个决定明暗）
   ＋「自动深色」开关（模拟安卓把浅色页面自己压暗）。本机系统是深色模式，
   不显式钉住的话，截图和断言全都变成深色那一套。第【9】节再单独打开暗色。 */
await send('Emulation.setEmulatedMedia', {
  media: '',
  features: [{ name: 'prefers-color-scheme', value: 'light' }],
})
await send('Emulation.setAutoDarkModeOverride', { enabled: false })

const CHAT_REPLY = '明白，十年悬案。你想从警察的角度写，还是从凶手那边写？'
const DISTILL_REPLY = JSON.stringify({
  titles: ['第十年', '旧案未冷', '他一直在写信'],
  genre: '悬疑',
  logline: '一个警察追查十年前的悬案，线索一直来自凶手本人。',
  audience: '喜欢硬核推理的读者',
  style: '冷峻、克制、快节奏',
  theme: '执念会让人变成自己追捕的东西',
  extra: '不要写感情线',
  reference: '节奏类似《长夜难明》',
  totalWords: 240000,
  totalChapters: 120,
  wordsPerChapter: 2000,
})

const MOCK = `
(() => {
  window.__mock = {
    chatReply: ${JSON.stringify(CHAT_REPLY)},
    distillReply: ${JSON.stringify(DISTILL_REPLY)},
    mode: 'sse',
    delay: 120,
    chunkSize: 6,
    stallAfter: -1,
    calls: [],
  }
  const realFetch = window.fetch.bind(window)
  window.fetch = (url, init) => {
    const target = String(url)
    if (!target.includes('mock.local')) return realFetch(url, init)

    let body = null
    try { body = JSON.parse(String(init && init.body)) } catch { /* 忽略 */ }
    window.__mock.calls.push({ url: target, body })

    if (window.__mock.mode === 'network') {
      return Promise.reject(new TypeError('Failed to fetch'))
    }

    const messages = (body && body.messages) || []
    const system = (messages[0] && messages[0].content) || ''
    const isDistill = system.includes('只输出一个 JSON 对象')
    const reply = isDistill ? window.__mock.distillReply : window.__mock.chatReply

    /* 聊天要慢慢吐（才看得出流式），提炼是一次性拿结果，别切碎 */
    const size = isDistill ? 4000 : window.__mock.chunkSize
    const step = isDistill ? 5 : window.__mock.delay
    const chunks = reply.match(new RegExp('[\\\\s\\\\S]{1,' + size + '}', 'g')) || []
    const enc = new TextEncoder()
    let closed = false
    let controllerRef = null

    /* JS 造的 Response 不属于任何连接，浏览器不会替我们断——
       所以自己监听中止信号，把流打断，模拟真实行为。 */
    const abortBody = () => {
      closed = true
      try {
        if (controllerRef) controllerRef.error(new DOMException('The user aborted a request.', 'AbortError'))
      } catch { /* 流已经关了 */ }
    }

    const stream = new ReadableStream({
      async start(controller) {
        controllerRef = controller
        const push = (text) => {
          if (closed) return
          try { controller.enqueue(enc.encode(text)) } catch { closed = true }
        }
        for (let i = 0; i < chunks.length; i += 1) {
          if (closed) return
          if (window.__mock.stallAfter >= 0 && i >= window.__mock.stallAfter) {
            await new Promise((r) => setTimeout(r, 120000))
            return
          }
          push('data: ' + JSON.stringify({ choices: [{ delta: { content: chunks[i] } }] }) + '\\n\\n')
          await new Promise((r) => setTimeout(r, step))
        }
        push('data: [DONE]\\n\\n')
        try { controller.close() } catch { /* 已经关了 */ }
      },
      cancel() { closed = true },
    })

    const signal = init && init.signal
    if (signal) {
      if (signal.aborted) abortBody()
      else signal.addEventListener('abort', abortBody)
    }

    return Promise.resolve(new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }))
  }
})()
true
`
await send('Page.addScriptToEvaluateOnNewDocument', { source: MOCK })

const URL_BASE = `http://127.0.0.1:${DEV_PORT}/`

await send('Page.navigate', { url: URL_BASE })
await sleep(2500)
await evalJs(HELPERS)

/* 从干净状态开始：清库 + 确保没配 AI */
await evalJs(`(async () => {
  const store = await import('/src/lib/store.ts')
  await store.clearAllData()
  return true
})()`)
await send('Page.navigate', { url: URL_BASE + '#/new' })
await sleep(2500)
await evalJs(HELPERS)

/* ============================================================ 【1】没配 AI */

console.log('\n【1】没配 AI 时的退路')

const noAi = JSON.parse(
  await evalJs(`JSON.stringify({
    title: (document.querySelector('.notice__title') || {}).textContent || '',
    body: (document.querySelector('.notice__body') || {}).textContent || '',
    actions: [...document.querySelectorAll('.notice__actions .btn')].map((n) => n.textContent.trim()),
    compose: !!document.querySelector('.chat-compose__input'),
  })`)
)
console.log('  提示：', JSON.stringify(noAi))
if (noAi.title !== '还没配好 AI') problems.push('没配 AI 时没有提示')
if (!noAi.body.includes('网关地址')) problems.push('没配 AI 时没说清缺哪一项')
if (noAi.actions.length !== 2) problems.push('没配 AI 时没有「去设置 / 我自己填」两条出路')
if (!noAi.compose) problems.push('没配 AI 时聊天输入框不该消失（聊天记录可能还在）')
await check('没配AI-聊天页')
await shot('01-no-ai')

await evalJs(`window.__byText('.notice__actions .btn', '我自己填').click(); true`)
await sleep(800)
const manualHash = await evalJs('location.hash')
console.log('  点「我自己填」→', manualHash)
if (manualHash !== '#/new/manual') problems.push('「我自己填」没跳到任务书表单')
if (!(await waitFor('.chip'))) problems.push('「我自己填」之后表单没出来')
await shot('01b-manual-form')

/* ============================================================ 【2】聊天流式 */

console.log('\n【2】聊天流式')

/* 走真实路径配 AI：调 updateAiConfig（同时更新内存和落库），再整页重载。
   ⚠️ 不能只往 IndexedDB 里塞——initAiConfig 读一次就缓存了，页内改库它不认。 */
await evalJs(`(async () => {
  const store = await import('/src/lib/store.ts')
  const aiConfig = await import('/src/lib/aiConfig.ts')
  aiConfig.updateAiConfig({
    baseUrl: 'https://mock.local/v1',
    apiKey: 'sk-test',
    defaultModel: 'mock-model',
  })
  const saved = await store.getMeta('ai-config', null)
  return Boolean(saved && saved.baseUrl)
})()`)
await send('Page.navigate', { url: URL_BASE + '#/new' })
await sleep(400)
await send('Page.reload')
await sleep(2800)
await evalJs(HELPERS)

const configured = JSON.parse(
  await evalJs(`JSON.stringify({
    notice: !!document.querySelector('.notice'),
    starters: document.querySelectorAll('.starter').length,
  })`)
)
console.log('  配好之后：', JSON.stringify(configured))
if (configured.notice) problems.push('配好 AI 之后还在提示「还没配好」')
if (configured.starters !== 3) problems.push('空态起头示例不是 3 条')
await check('策划-空态')
await shot('02-ideate-empty')

/* 采样：每 40ms 记一次最后一条 AI 气泡的长度，看它是不是在增长 */
await evalJs(`(() => {
  window.__streamSamples = []
  window.__streamTimer = setInterval(() => {
    const list = document.querySelectorAll('.bubble--ai')
    const last = list[list.length - 1]
    if (last) window.__streamSamples.push((last.textContent || '').length)
  }, 40)
  return true
})()`)

await evalJs(
  `window.__setValue(document.querySelector('.chat-compose__input'), '我想写个悬疑，警察查了十年的案子。'); true`
)
await sleep(300)
await evalJs(`document.querySelector('.chat-compose__send').click(); true`)
await sleep(1600)

const samples = await evalJs(`(clearInterval(window.__streamTimer), window.__streamSamples)`)
const distinct = [...new Set(samples)].length
console.log('  流式采样：', JSON.stringify(samples.slice(0, 14)), '不同长度', distinct, '种')
if (samples.length === 0) problems.push('发送之后没有看到 AI 气泡')
if (distinct < 3) problems.push('聊天没有流式效果（字不是一个个冒出来的）')

const firstReply = await evalJs(
  `(() => { const l = document.querySelectorAll('.bubble--ai'); return l.length ? l[l.length - 1].textContent : '' })()`
)
console.log('  第一条回复：', JSON.stringify(firstReply))
if (!firstReply.includes('十年悬案')) problems.push('聊天回复内容不对')

const inputCleared = await evalJs(`document.querySelector('.chat-compose__input').value`)
const sendDisabled = await evalJs(`document.querySelector('.chat-compose__send').disabled`)
if (inputCleared !== '') problems.push('发完之后输入框没清空：' + JSON.stringify(inputCleared))
if (!sendDisabled) problems.push('输入框空着的时候，发送按钮该是禁用的')
await check('策划-聊过一句')
await shot('03-ideate-replied')

/* ============================================================ 【3】多轮对话 */

console.log('\n【3】多轮对话要带上历史')

await evalJs(
  `window.__setValue(document.querySelector('.chat-compose__input'), '从警察的角度写，凶手一直寄信。'); true`
)
await sleep(300)
await evalJs(`document.querySelector('.chat-compose__send').click(); true`)
await sleep(1600)

const secondCall = JSON.parse(
  await evalJs(`(() => {
    const calls = window.__mock.calls
    const last = calls[calls.length - 1]
    const messages = last ? (last.body.messages || []) : []
    return JSON.stringify({
      count: calls.length,
      roles: messages.map((m) => m.role),
      systemFirst: (messages[0] || {}).role === 'system',
    })
  })()`)
)
console.log('  第二次请求：', JSON.stringify(secondCall))
if (secondCall.count !== 2) problems.push('第二轮没有发第二次请求')
if (JSON.stringify(secondCall.roles) !== JSON.stringify(['system', 'user', 'assistant', 'user']))
  problems.push('第二轮请求没带上完整历史：' + JSON.stringify(secondCall.roles))
if (!secondCall.systemFirst) problems.push('system 提示不在第一条')

const bubbles = await evalJs(`document.querySelectorAll('.bubble').length`)
console.log('  界面上气泡数：', bubbles)
if (bubbles !== 4) problems.push('两轮对话应该有 4 个气泡，实际 ' + bubbles)
await check('策划-两轮对话')
await shot('04-ideate-two-rounds')

/* ============================================================ 【4】提炼成任务书 */

console.log('\n【4】提炼成任务书')

await evalJs(`window.__byText('.btn', '整理成任务书').click(); true`)
await sleep(2500)

const card = JSON.parse(
  await evalJs(`JSON.stringify({
    subtitle: (document.querySelector('.topbar__subtitle') || {}).textContent || '',
    titleOptions: [...document.querySelectorAll('[data-role="title-option"]')].map((n) => n.textContent.trim()),
    titleValue: (document.querySelector('.list .input') || {}).value || '',
    inputs: [...document.querySelectorAll('.list .input')].map((n) => n.value),
    story: (document.querySelector('.list .textarea') || {}).value || '',
    activeChips: [...document.querySelectorAll('.chip--active')].map((n) => n.textContent.trim()),
    problem: (document.querySelector('.chat-problem') || {}).textContent || '',
  })`)
)
console.log('  卡片：', JSON.stringify(card))
if (card.problem) problems.push('提炼时报错了：' + card.problem)
if (!card.subtitle.includes('看着改')) problems.push('提炼之后没有进任务书卡片')
if (JSON.stringify(card.titleOptions) !== JSON.stringify(['第十年', '旧案未冷', '他一直在写信']))
  problems.push('书名候选不对：' + JSON.stringify(card.titleOptions))
if (card.titleValue !== '第十年') problems.push('书名默认没选第一个候选：' + card.titleValue)
if (!card.inputs.includes('悬疑')) problems.push('类型没填进来')
if (!card.activeChips.includes('悬疑')) problems.push('类型标签没选中：' + JSON.stringify(card.activeChips))
if (!card.story.includes('十年前的悬案')) problems.push('一句话故事没填进来')
await check('策划-任务书卡片')
await shot('05-brief-card')

/* 更多设置里填过东西，卡片应该默认把它摊开 */
const triple = JSON.parse(
  await evalJs(`JSON.stringify({
    opened: !!document.querySelector('.triple'),
    labels: [...document.querySelectorAll('.triple__label')].map((n) => n.textContent.trim()),
    values: [...document.querySelectorAll('.triple input')].map((n) => Number(n.value)),
  })`)
)
console.log('  篇幅：', JSON.stringify(triple))
if (!triple.opened) problems.push('提炼结果里有风格/主题，更多设置却没默认展开')
if (triple.labels.length !== 3) problems.push('篇幅三项没出来')
if (JSON.stringify(triple.values) !== JSON.stringify([240000, 120, 2000]))
  problems.push('篇幅数字不对：' + JSON.stringify(triple.values))
await shot('05b-brief-more')

/* ============================================================ 【5】改字段 → 开工 */

console.log('\n【5】改字段 → 开工 → 建书落库')

await evalJs(`window.__byText('[data-role="title-option"]', '旧案未冷').click(); true`)
await sleep(400)
const pickedTitle = await evalJs(`document.querySelector('.list .input').value`)
if (pickedTitle !== '旧案未冷') problems.push('点书名候选没生效：' + pickedTitle)

await evalJs(`window.__byText('.bottom-bar .btn', '就用这个，开工').click(); true`)
await sleep(2000)

const hash = await evalJs('location.hash')
console.log('  开工之后 →', hash)
if (!hash.startsWith('#/book/')) problems.push('「开工」之后没进书详情页：' + hash)
if (!(await waitFor('.pipeline'))) problems.push('书详情页的流水线没出来')
await check('策划-开工后书详情页')
await shot('06-book-created')

const saved = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const books = await store.listBooks()
    const book = books[0]
    if (!book) return JSON.stringify({ none: true })
    const project = await store.getProject(book.id)
    const session = await store.getMeta('ideate-session', null)
    return JSON.stringify({
      title: book.title,
      genre: project.brief.genre,
      logline: project.brief.logline,
      audience: project.brief.audience,
      style: project.brief.style,
      theme: project.brief.theme,
      extra: project.brief.extra,
      reference: project.brief.reference,
      totalWords: project.brief.totalWords,
      totalChapters: project.brief.totalChapters,
      wordsPerChapter: project.brief.wordsPerChapter,
      sessionGone: session === null,
    })
  })()`)
)
console.log('  落库：', JSON.stringify(saved))
if (saved.none) problems.push('建书之后 books 表是空的')
if (saved.title !== '旧案未冷') problems.push('书名没存对：' + saved.title)
if (saved.genre !== '悬疑') problems.push('类型没存对：' + saved.genre)
if (!String(saved.logline).includes('十年前的悬案')) problems.push('一句话故事没存对')
if (saved.audience !== '喜欢硬核推理的读者') problems.push('目标读者没存对：' + saved.audience)
if (saved.style !== '冷峻、克制、快节奏') problems.push('风格没存对：' + saved.style)
if (!String(saved.theme).includes('执念')) problems.push('主题内核没存对')
if (saved.extra !== '不要写感情线') problems.push('补充要求没存对：' + saved.extra)
if (!String(saved.reference).includes('长夜难明')) problems.push('参考作品没存对')
if (saved.totalWords !== 240000 || saved.totalChapters !== 120 || saved.wordsPerChapter !== 2000)
  problems.push('篇幅没存对：' + JSON.stringify([saved.totalWords, saved.totalChapters, saved.wordsPerChapter]))
if (!saved.sessionGone) problems.push('建完书之后「策划」会话没清掉')

/* ============================================================ 【6】会话清干净 */

console.log('\n【6】下次进来是干净的')

await send('Page.navigate', { url: URL_BASE + '#/new' })
await sleep(400)
await send('Page.reload')
await sleep(2800)
await evalJs(HELPERS)
const fresh = JSON.parse(
  await evalJs(`JSON.stringify({
    bubbles: document.querySelectorAll('.bubble').length,
    empty: !!document.querySelector('.chat-empty'),
    starters: document.querySelectorAll('.starter').length,
  })`)
)
console.log('  重进聊天页：', JSON.stringify(fresh))
if (fresh.bubbles !== 0) problems.push('建完书之后聊天记录还在（应该清掉）')
if (!fresh.empty) problems.push('重进聊天页没有显示空态')
if (fresh.starters !== 3) problems.push('重进之后起头示例没回来')
await shot('07-ideate-fresh')

/* ============================================================ 【7】中断不丢 */

console.log('\n【7】中途停下，半截内容不丢')

await evalJs(`window.__mock.stallAfter = 3; true`)
await evalJs(
  `window.__setValue(document.querySelector('.chat-compose__input'), '换个说法，我想写个末世的。'); true`
)
await sleep(300)
await evalJs(`document.querySelector('.chat-compose__send').click(); true`)
await sleep(1200)

const stopButton = await evalJs(`!!window.__byText('.btn', '停下')`)
if (!stopButton) problems.push('正在跑的时候没有「停下」按钮')
await evalJs(`(window.__byText('.btn', '停下') || {}).click(); true`)
await sleep(1200)

const afterStop = JSON.parse(
  await evalJs(`JSON.stringify({
    bubbles: [...document.querySelectorAll('.bubble--ai')].map((n) => (n.textContent || '').length),
    problem: (document.querySelector('.chat-problem') || {}).textContent || '',
    stillCanType: !!document.querySelector('.chat-compose__input'),
  })`)
)
console.log('  停下之后：', JSON.stringify(afterStop))
if (afterStop.bubbles.length === 0) problems.push('停下之后半截内容丢了')
if (afterStop.bubbles[0] === 0) problems.push('停下之后留着的是个空气泡')
if (!afterStop.problem.includes('已停止')) problems.push('停下之后没有提示「已停止」：' + afterStop.problem)
if (!afterStop.stillCanType) problems.push('停下之后不能接着聊了')
await check('策划-停下之后')
await shot('08-ideate-stopped')

/* 停下之后还能接着聊（上下文连着半截内容） */
await evalJs(`window.__mock.stallAfter = -1; true`)
await evalJs(
  `window.__setValue(document.querySelector('.chat-compose__input'), '末世，最后一个人还记得互联网。'); true`
)
await sleep(300)
await evalJs(`document.querySelector('.chat-compose__send').click(); true`)
await sleep(1800)
const continued = await evalJs(`document.querySelectorAll('.bubble--ai').length`)
console.log('  接着聊之后的 AI 气泡数：', continued)
if (continued < 2) problems.push('停下之后接着聊没有成功')
await shot('08b-ideate-continued')

/* ============================================================ 【8】提炼失败有出路 */

console.log('\n【8】提炼失败要能再来一次')

await evalJs(`window.__mock.distillReply = '这个想法挺好的，你加油。'; true`)
await evalJs(`window.__byText('.btn', '整理成任务书').click(); true`)
await sleep(2500)

const failed = JSON.parse(
  await evalJs(`JSON.stringify({
    problem: (document.querySelector('.chat-problem') || {}).textContent || '',
    stillChat: !!document.querySelector('.chat-compose__input'),
    bubbles: document.querySelectorAll('.bubble').length,
    canRetry: !!window.__byText('.btn', '整理成任务书'),
  })`)
)
console.log('  失败之后：', JSON.stringify(failed))
if (!failed.problem.includes('聊天记录都还在')) problems.push('提炼失败没说清怎么办：' + failed.problem)
if (!failed.stillChat) problems.push('提炼失败之后离开了聊天页')
if (failed.bubbles === 0) problems.push('提炼失败之后聊天记录丢了')
if (!failed.canRetry) problems.push('提炼失败之后没有「再点一次」的入口')
await check('策划-提炼失败')
await shot('09-ideate-distill-failed')

/* 换回正常回复，确认还能成功 */
await evalJs(`window.__mock.distillReply = ${JSON.stringify(DISTILL_REPLY)}; true`)
await evalJs(`window.__byText('.btn', '整理成任务书').click(); true`)
await sleep(2500)
const retried = await evalJs(`!!document.querySelector('[data-role="title-option"]')`)
console.log('  再点一次成功：', retried)
if (!retried) problems.push('提炼失败之后重试没成功')
await shot('09b-ideate-distill-retry')

/* ============================================================ 收尾 */

console.log('\n【9】暗色下的聊天页')

/* 主题设的是「跟随系统」，所以把系统的暗色开关打开再整页重载就够了。
   ⚠️ 不要直接改 document.dataset.theme——那是产品代码才该干的事。
   ⚠️ 重载前先把会话清掉：上一节提炼成功了，不清的话重载后停在任务书卡片页，
      那儿没有聊天输入框。 */
await evalJs(`(async () => {
  const store = await import('/src/lib/store.ts')
  await store.deleteMeta('ideate-session')
  return true
})()`)
await send('Emulation.setEmulatedMedia', {
  media: '',
  features: [{ name: 'prefers-color-scheme', value: 'dark' }],
})
await send('Emulation.setAutoDarkModeOverride', { enabled: true })
await send('Page.reload')
await sleep(2800)
await evalJs(HELPERS)

const themeNow = await evalJs(`document.documentElement.dataset.theme || ''`)
console.log('  当前主题：', themeNow)
if (themeNow !== 'dark') problems.push('跟随系统时没有切到暗色：' + themeNow)

await evalJs(
  `window.__setValue(document.querySelector('.chat-compose__input'), '暗色下也得看得清。'); true`
)
await sleep(300)
await evalJs(`document.querySelector('.chat-compose__send').click(); true`)
await sleep(1600)

const dark = JSON.parse(
  await evalJs(`(() => {
    const rgb = (c) => (c.match(/\\d+/g) || []).slice(0, 3).map(Number)
    const ai = document.querySelector('.bubble--ai')
    const me = document.querySelector('.bubble--me')
    const input = document.querySelector('.chat-compose__input')
    return JSON.stringify({
      aiBg: rgb(getComputedStyle(ai).backgroundColor),
      aiFg: rgb(getComputedStyle(ai).color),
      meFg: rgb(getComputedStyle(me).color),
      inputBg: rgb(getComputedStyle(input).backgroundColor),
      bodyBg: rgb(getComputedStyle(document.body).backgroundColor),
    })
  })()`)
)
console.log('  暗色：', JSON.stringify(dark))
if (dark.bodyBg[0] > 80) problems.push(`暗色下页面底色不够深（rgb(${dark.bodyBg})）`)
if (dark.aiBg[0] > 90) problems.push(`暗色下 AI 气泡不够深（rgb(${dark.aiBg})）`)
if (dark.aiFg[0] < 150) problems.push(`暗色下 AI 气泡文字太暗（rgb(${dark.aiFg})）`)
if (dark.inputBg[0] > 90) problems.push(`暗色下输入框不够深（rgb(${dark.inputBg})）`)
await check('策划-暗色')
await shot('10-ideate-dark')

await send('Emulation.setEmulatedMedia', {
  media: '',
  features: [{ name: 'prefers-color-scheme', value: 'light' }],
})
await send('Emulation.setAutoDarkModeOverride', { enabled: false })

/* ============================================================ 结论 */

if (consoleErrors.length > 0) {
  console.log('\n页面里的报错：')
  for (const item of consoleErrors.slice(0, 10)) console.log('  - ' + item)
  problems.push(`页面里有 ${consoleErrors.length} 处控制台报错`)
}

console.log('')
if (problems.length === 0) {
  console.log('全部通过 ✓')
} else {
  console.log(`有 ${problems.length} 处不对：`)
  for (const item of problems) console.log('  ✗ ' + item)
}

console.log(`截图在 ${OUT}`)
cleanup()
spawnSync('pkill', ['-f', 'cdp-profile-moxia-ideate'])
process.exit(problems.length === 0 ? 0 : 1)
