/**
 * AI 环节验收：`npm run verify:stage`
 *
 * 起 vite 开发服务器，在真实浏览器里注入一个假网关，然后把「全书大纲」和
 * 「章节细纲」这两环从点按钮到落库**完整跑一遍**：
 *
 *   1. 提示词装配 —— 送出去的请求体里必须带任务书、大纲、人物卡、本卷规划、前几章细纲
 *   2. 流式接收 —— 正在写的时候界面上要能看见字一个个冒出来
 *   3. 大纲收下 —— project.outline 要真的存下来
 *   4. 细纲解析 —— 本卷规划要单独拆出来，3 章细纲要各自对上号
 *   5. 细纲收下 —— plans 里要真的多出 3 条，且下一批自动变成第 4–6 章
 *   6. 断线续跑 —— 跑到一半停下，已写的部分不能丢，接着跑要把半截内容带给模型
 *   7. 报错人话 —— 网关返回 401 时，界面上要写「密钥不对」而不是一串英文
 *   8. 缺段提示 —— 大纲漏写一段时要指出来，而且不能污染已收下的那份
 *
 * 全程不碰真实网关，不花额度。
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = 9336
const DEV_PORT = 5201
const PROFILE = '/tmp/cdp-profile-moxia-stage'
const OUT = '/tmp/moxia-stage-probe'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const problems = []

spawnSync('pkill', ['-f', 'cdp-profile-moxia-stage'])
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
  spawnSync('pkill', ['-f', 'cdp-profile-moxia-stage'])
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

/* Chrome 也可能还没把调试端口挂上，等它 */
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

const HELPERS = `
window.__byText = (selector, text) =>
  [...document.querySelectorAll(selector)].find((n) => (n.textContent || '').trim() === text) || null
/* 给 React 的受控输入框赋值：必须走原生 setter + input 事件。
   直接改 .value 不会触发 onChange，React 那边看到的还是空的。 */
window.__setValue = (el, value) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
  setter.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}
window.__overflow = () =>
  document.documentElement.scrollWidth - document.documentElement.clientWidth
window.__check = (label) => JSON.stringify({
  label,
  overflow: document.documentElement.scrollWidth > innerWidth + 1,
  scrollW: document.documentElement.scrollWidth,
  w: innerWidth,
})
true
`

/* 等某个元素出现，最多等 15 秒。不要用「睡固定毫秒」——机器慢一点就假失败。 */
async function waitFor(selector, timeout = 15000) {
  const deadline = Date.now() + timeout
  for (;;) {
    if (await evalJs(`!!document.querySelector(${JSON.stringify(selector)})`)) return true
    if (Date.now() > deadline) throw new Error('等不到元素：' + selector)
    await sleep(150)
  }
}

/* 等某个选择器下的文字包含某段内容。
   ★ 要把所有匹配到的元素拼起来看，不能只看第一个——底部操作条上常常有两个按钮。 */
async function waitForText(selector, needle, timeout = 15000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const text = await evalJs(
      `[...document.querySelectorAll(${JSON.stringify(selector)})]
        .map((n) => n.textContent || '').join(' | ')`
    )
    if (String(text).includes(needle)) return true
    if (Date.now() > deadline) throw new Error(`等不到「${needle}」出现在 ${selector}`)
    await sleep(150)
  }
}

/** 底部操作条上所有按钮的文字 */
const bottomButtons = () =>
  evalJs(`[...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim())`)

/** 按文字点底部操作条上的按钮（可能不止一个） */
const clickBottom = (needle) =>
  evalJs(`(() => {
    const node = [...document.querySelectorAll('.bottom-bar .btn')]
      .find((n) => (n.textContent || '').includes(${JSON.stringify(needle)}))
    if (!node) throw new Error('底部没有「' + ${JSON.stringify(needle)} + '」这个按钮')
    node.click()
    return true
  })()`)

/** 假网关一共收到几个请求 */
const callCount = async () => Number(await evalJs('window.__mock.calls.length'))

/**
 * 点细纲页那颗大按钮，**顺手把批次闸门过掉**。
 *
 * v0.3.14 起，细纲开新一批之前会检查「上一批三章跑完没」（见 scheduler.ts 的 batchGate）。
 * 这个验收脚本前面几节是「先把细纲全出了，正文再慢慢写」的走法，必然会被闸门拦住。
 * 这里替领导把确认框里的「我知道，跳过」点掉，好继续测别的东西。
 * **闸门本身拦不拦得住，第【13】节专门测**，别拿这个函数当证据。
 *
 * 返回 true = 确实弹了闸门（说明它生效了）。
 */
const clickDetailMain = async () => {
  await evalJs(`document.querySelector('.bottom-bar .btn--primary').click(); true`)
  await sleep(500)
  const blocked = await evalJs(`!!document.querySelector('.modal')`)
  if (blocked) {
    await evalJs(`(() => {
      const node = [...document.querySelectorAll('.modal .btn')].find((n) => (n.textContent || '').includes('跳过'))
      if (!node) throw new Error('闸门弹了确认框，但里面没有「跳过」按钮')
      node.click()
      return true
    })()`)
  }
  return blocked
}

/** 等第 count 个请求真的发出去（不要睡固定毫秒） */
async function waitForCalls(count, timeout = 25000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const now = await callCount()
    if (now >= count) return now
    if (Date.now() > deadline) throw new Error(`等不到第 ${count} 个请求（现在只有 ${now} 个）`)
    await sleep(150)
  }
}

/** 最近一次请求的 messages 全文 */
const lastRequestText = () =>
  evalJs(`(() => {
    const call = window.__mock.calls[window.__mock.calls.length - 1]
    return ((call.body && call.body.messages) || []).map((m) => m.content).join('\\n')
  })()`)

const checkOverflow = async (label) => {
  const parsed = JSON.parse(await evalJs(`window.__check(${JSON.stringify(label)})`))
  if (parsed.overflow) problems.push(`${label} 横向溢出（scrollWidth ${parsed.scrollW}）`)
  return parsed
}

/**
 * 真的把页面刷新一遍，等它重新起来。
 *
 * ⚠️ 三个坑：
 * 1. 刷新的一瞬间**执行上下文会被销毁**，这时 `Runtime.evaluate` 会报错，
 *    所以轮询要包在 try 里，别让「还在导航」被当成「页面坏了」。
 * 2. 刷新之后 `HELPERS`（`__check` / `__byText` / `__setValue`）**全没了**，
 *    必须重新注入一遍，否则后面的横向溢出检查会报「不是函数」。
 * 3. 刷新之后**假网关也重启了**（`__mock` 回到默认值、`calls` 清空），
 *    要接着跑的话得自己把配置重设一遍。
 */
async function reloadPage(readySelector, timeout = 30000) {
  await send('Page.reload', { ignoreCache: false })
  const deadline = Date.now() + timeout
  for (;;) {
    await sleep(400)
    try {
      if (await evalJs(`!!document.querySelector(${JSON.stringify(readySelector)})`)) break
    } catch {
      /* 还在导航，接着等 */
    }
    if (Date.now() > deadline) throw new Error('刷新之后等不到元素：' + readySelector)
  }
  await evalJs(HELPERS)
}

/* ============================================================
   假网关
   ------------------------------------------------------------
   用 addScriptToEvaluateOnNewDocument 装，保证每次页面加载前就位。
   只在请求打到 mock.local 时拦截，其它一律放行。
   ============================================================ */

await send('Page.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', {
  width: 390,
  height: 844,
  deviceScaleFactor: 3,
  mobile: true,
})

const MOCK = `
(() => {
  window.__mock = {
    mode: 'sse',        // sse | auth | network
    reply: '',
    delay: 100,
    chunkSize: 45,
    stallAfter: -1,     // >= 0 时，发够这么多段就吊住不结束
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
    if (window.__mock.mode === 'auth') {
      return Promise.resolve(new Response(
        JSON.stringify({ error: { message: 'Invalid token' } }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      ))
    }

    const isContinuation = ((body && body.messages) || []).some((m) => m.role === 'assistant')
    /* reply 可以是字符串，也可以传函数（按请求内容决定回什么）。
       「一路跑」那一节要一口气跑完好几个环节，得让假网关认得出每一环问的是什么。 */
    const reply =
      isContinuation && window.__mock.continuationReply
        ? window.__mock.continuationReply
        : typeof window.__mock.reply === 'function'
          ? window.__mock.reply(body || {}) || ''
          : window.__mock.reply || ''
    const size = window.__mock.chunkSize
    const chunks = reply.match(new RegExp('[\\\\s\\\\S]{1,' + size + '}', 'g')) || []
    const enc = new TextEncoder()
    let closed = false
    let controllerRef = null

    /* 真实网络里，用户点「停下」= 浏览器把连接掐了，读到的会是一个 AbortError。
       但用 JS 造出来的 Response 不属于任何连接，Chrome 不会替我们断——
       所以这里自己监听中止信号，把流打断，模拟真实行为。 */
    const abortBody = () => {
      closed = true
      try {
        if (controllerRef) controllerRef.error(new DOMException('The user aborted a request.', 'AbortError'))
      } catch {
        /* 流已经关了 */
      }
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
            /* 吊住不结束，等用户点「停下」 */
            await new Promise((r) => setTimeout(r, 120000))
            return
          }
          push('data: ' + JSON.stringify({ choices: [{ delta: { content: chunks[i] } }] }) + '\\n\\n')
          await new Promise((r) => setTimeout(r, window.__mock.delay))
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

await send('Page.navigate', { url: `http://127.0.0.1:${DEV_PORT}/` })
await sleep(3000)
await evalJs(HELPERS)

/* ---------------------------------------------------------- 准备一本书 */

console.log('\n【1】准备数据（建书 + 填任务书 + 配假网关）')

const setup = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const cfg = await import('/src/lib/aiConfig.ts')
    const book = await store.createBook('长夜行舟')
    const project = await store.getProject(book.id)
    await store.saveProject({
      ...project,
      brief: {
        ...project.brief,
        genre: '都市犯罪',
        logline: '一个送快递的年轻人，发现自己送的每一单都在改变别人的命运。',
        audience: '18–35 岁',
        style: '冷峻、快节奏',
        totalWords: 24000,
        totalChapters: 12,
        wordsPerChapter: 2000,
      },
    })
    cfg.updateAiConfig({
      baseUrl: 'https://mock.local/v1',
      apiKey: 'sk-test',
      defaultModel: 'mock-model',
      timeout: 30,
    })
    /* 手填一张人物卡：细纲环节必须把它喂给模型，否则人物容易前后矛盾 */
    await store.createCard(book.id, 'character', '林砚', '左撇子，不吃辣')
    return JSON.stringify({ bookId: book.id })
  })()`)
)
const bookId = setup.bookId
console.log('  书 id =', bookId)

/* ---------------------------------------------------------- 大纲环节 */

const OUTLINE_REPLY = `## 一、核心设定
主角林砚，26 岁，心理学硕士，毕业后在一家营销公司做配送调度。他想要证明自己不靠关系也能活得像个人，挡在他前面的是这家公司真正的生意——用话术摧毁陌生人的判断力。

## 二、主要人物
- 林砚（心理学硕士）：想要证明自己 / 最大弱点是不肯低头 / 最终命运：把证据交出去，代价是失去这份工作和这个城市。
- 老周（调度主管）：想要安稳退休 / 最大弱点是护短 / 最终命运：替林砚挡下最后一击，自己被开除。
- 苏念（话术员）：想要钱救母亲 / 最大弱点是心软 / 最终命运：成为第一个站出来的证人。

## 三、主要场景
- 茶水间（第 1 章 ~ 第 8 章）：公司里唯一没有摄像头的地方，林砚所有关键偷听都发生在这里。
- 地下停车场（第 3 章 ~ 第 12 章）：老周和林砚摊牌的固定地点，全书三次反转都在这里。

## 四、分卷结构
- 第一卷 暗流（第 1 章 ~ 第 6 章）：林砚入职，发现业务真相，开始偷偷记录。卷末他发现直属上司是当年案子的关键人物。
- 第二卷 反噬（第 7 章 ~ 第 12 章）：证据链一点点补全，公司开始反击。卷末他把材料交出去。

## 五、主线节点
- 第 1 章：林砚入职，被高薪留住。
- 第 3 章：他第一次听见话术培训。
- 第 6 章：发现上司的身份。

## 六、结局
林砚交出了证据，公司被查。他失去了工作，离开这座城市，但第一次觉得自己站直了。

## 七、伏笔与回收
- 第 2 章埋（茶水间那通电话）→ 第 6 章回收（电话那头是上司）。
- 第 4 章埋（苏念的母亲）→ 第 11 章回收（她因此站出来）。`

console.log('\n【2】全书大纲环节')

await evalJs(`window.__mock.reply = ${JSON.stringify(OUTLINE_REPLY)}; true`)
await evalJs(`location.hash = '#/stage/${bookId}/outline'; true`)
await waitFor('.stage-head')
await checkOverflow('大纲页-初始')

const outlineIdle = JSON.parse(
  await evalJs(`JSON.stringify({
    head: (document.querySelector('.stage-head__name') || {}).textContent || '',
    meta: (document.querySelector('.stage-head__meta') || {}).textContent || '',
    buttons: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()),
    placeholder: !!document.querySelector('.ai-placeholder'),
  })`)
)
console.log('  初始：', JSON.stringify(outlineIdle))
if (!outlineIdle.head.includes('全书大纲')) problems.push('大纲页标题不对')
if (!outlineIdle.buttons.some((b) => b.includes('开始生成'))) problems.push('大纲页没有「开始生成」按钮')
if (!outlineIdle.placeholder) problems.push('大纲页没有空态引导')
await shot('01-outline-idle')

await clickBottom('开始生成大纲')
await waitFor('.ai-bar--live')

/* 正在写的时候，界面上要能看见字 */
await sleep(700)
const liveState = JSON.parse(
  await evalJs(`JSON.stringify({
    bar: (document.querySelector('.ai-bar--live') || {}).textContent || '',
    len: ((document.querySelector('.ai-output') || {}).value || '').length,
  })`)
)
console.log('  写的过程中：', JSON.stringify(liveState))
if (!liveState.bar.includes('正在写')) problems.push('跑的时候没有「正在写」状态条')
if (liveState.len < 20) problems.push('跑的时候看不到流式的字')
await shot('02-outline-streaming')

await waitForText('.bottom-bar .btn', '收下这份大纲', 30000)
const outlineDone = await evalJs(`(document.querySelector('.ai-output') || {}).value || ''`)
console.log('  跑完长度 =', outlineDone.length)
if (!outlineDone.includes('林砚')) problems.push('大纲内容没到齐')
await checkOverflow('大纲页-跑完')
await shot('03-outline-done')

/* 送出去的请求里有没有带任务书 */
const outlineCall = JSON.parse(
  await evalJs(`(() => {
    const call = window.__mock.calls[window.__mock.calls.length - 1]
    const messages = (call.body && call.body.messages) || []
    const all = messages.map((m) => m.content).join('\\n')
    return JSON.stringify({
      url: call.url,
      model: call.body.model,
      stream: call.body.stream,
      hasGenre: all.includes('都市犯罪'),
      hasLogline: all.includes('送快递的年轻人'),
      hasSystem: messages.some((m) => m.role === 'system'),
      hasPersona: all.includes('策划编辑'),
    })
  })()`)
)
console.log('  请求：', JSON.stringify(outlineCall))
if (!outlineCall.url.endsWith('/chat/completions')) problems.push('请求地址不是 /chat/completions')
if (outlineCall.model !== 'mock-model') problems.push('请求没带上模型名')
if (outlineCall.stream !== true) problems.push('请求没开流式')
if (!outlineCall.hasSystem) problems.push('请求里没有 system 提示词')
if (!outlineCall.hasGenre) problems.push('提示词里没带任务书的类型')
if (!outlineCall.hasLogline) problems.push('提示词里没带任务书的一句话故事')

await clickBottom('收下这份大纲')
await waitForText('.ai-bar', '已经收下了', 10000)
const outlineSaved = await evalJs(`(async () => {
  const store = await import('/src/lib/store.ts')
  const project = await store.getProject(${JSON.stringify(bookId)})
  return project.outline.length
})()`)
console.log('  落库的大纲长度 =', outlineSaved)
if (outlineSaved < 100) problems.push('「收下」之后大纲没有真的存下来')

/* 收下之后，界面应当变成「已收下 + 可编辑 + 保存修改」 */
const afterAccept = JSON.parse(
  await evalJs(`JSON.stringify({
    bar: (document.querySelector('.ai-bar') || {}).textContent || '',
    buttons: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()),
  })`)
)
console.log('  收下后：', JSON.stringify(afterAccept))
if (!afterAccept.buttons.some((b) => b.includes('重新生成'))) problems.push('收下后没有「重新生成」')
if (!afterAccept.buttons.some((b) => b.includes('保存修改'))) problems.push('收下后没有「保存修改」')
await shot('04-outline-saved')

/* ---------------------------------------------------------- 细纲环节 */

const DETAIL_REPLY = `## 本卷规划
- 卷名：暗流
- 这一卷的核心事件（5~8 句）：林砚入职第一天就被高薪留住。第三天他无意听见茶水间里的一通电话，才知道公司真正的业务是教话术员摧毁陌生人的判断力。他开始一边上班一边偷偷记录。卷末他发现自己的直属上司老周，正是当年那桩案子里替他顶罪的人。
- 人物关系变化：林砚与老周从上下级变成互相试探。
- 节奏安排：第 1 章缓，第 2 章紧，第 3 章收。
- 卷末钩子：老周把一份名单推到他面前，说「你选吧」。

## 第 1 章 细纲
- 时间地点：周一上午，公司前台与茶水间
- 出场人物：林砚、前台小陈、老周
- 这一章发生什么（按顺序 5~8 句）：林砚第一天报到，被前台的排场震住。老周带他认工位，态度热络得反常。他路过茶水间，听见有人在打电话说「那批名单今晚要出」。他停住脚步，被老周叫走。
- 关键对话（2~4 句）：老周说「在这儿，听话比能干值钱。」
- 人物情绪走向：从新鲜到隐约不安。
- 本章结尾（钩子）：他回到工位，发现抽屉里已经放好了一份不属于他的工牌。
- 目标字数：约 2000 字

## 第 2 章 细纲
- 时间地点：第三天下午，话术培训室
- 出场人物：林砚、苏念、培训师
- 这一章发生什么（按顺序 5~8 句）：林砚被拉去旁听新人培训。培训师当场演示如何用七句话让一个陌生人放弃判断。苏念坐在他旁边，手心一直在出汗。课后他去查了培训资料，发现署名是老周。
- 关键对话（2~4 句）：培训师说「你不是在骗他，你是在帮他下决心。」
- 人物情绪走向：从旁观到反感。
- 本章结尾（钩子）：他把资料拍了下来，手机却在这时响了。
- 目标字数：约 2000 字

## 第 3 章 细纲
- 时间地点：当晚，公司楼下停车场
- 出场人物：林砚、老周
- 这一章发生什么（按顺序 5~8 句）：电话是老周打的，让他下楼。老周没有质问，只是递给他一支烟。两人沉默了很久。最后老周把一份名单推到他面前，说「你选吧」。林砚看清了名单上的第一个名字。
- 关键对话（2~4 句）：老周说「你以为你在记录，其实你在选边。」
- 人物情绪走向：从警惕到被逼到墙角。
- 本章结尾（钩子）：名单第一个名字，是他自己。
- 目标字数：约 2000 字`

console.log('\n【3】章节细纲环节（本卷规划合并跑）')

await evalJs(`window.__mock.reply = ${JSON.stringify(DETAIL_REPLY)}; true`)
await evalJs(`location.hash = '#/stage/${bookId}/chapter-outline'; true`)
await waitFor('.stage-head')
await checkOverflow('细纲页-初始')

const detailIdle = JSON.parse(
  await evalJs(`JSON.stringify({
    buttons: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()),
    bar: (document.querySelector('.ai-bar') || {}).textContent || '',
  })`)
)
console.log('  初始：', JSON.stringify(detailIdle))
if (!detailIdle.buttons.some((b) => b.includes('第 1–3 章'))) problems.push('细纲页起始章号不对：' + detailIdle.buttons.join('/'))
if (!detailIdle.bar.includes('还没有细纲')) problems.push('细纲页初始状态不对')
await shot('05-detail-idle')

await clickBottom('生成第')
await waitFor('.ai-bar--live')
await sleep(600)
await shot('06-detail-streaming')
await waitFor('.block-card', 40000)

/* ★ v0.3.13：细纲也要看得到「未回收伏笔」。
   排事件的人得知道哪些线还没收，不然伏笔回收没人排计划。 */
const detailSawForeshadow = await evalJs(`(() => {
  const call = window.__mock.calls[window.__mock.calls.length - 1]
  const all = ((call.body && call.body.messages) || []).map((m) => m.content).join('\\n')
  return all.includes('【未回收伏笔】')
})()`)
console.log('  细纲请求里有「未回收伏笔」层 =', detailSawForeshadow)
if (!detailSawForeshadow) problems.push('★ 细纲的请求里没有「未回收伏笔」这一段')

const blocks = JSON.parse(
  await evalJs(`JSON.stringify({
    count: document.querySelectorAll('.block-card').length,
    titles: [...document.querySelectorAll('.block-card__title')].map((n) => n.textContent.trim()),
    tags: [...document.querySelectorAll('.block-card__tag')].map((n) => n.textContent.trim()),
    missing: !!document.querySelector('.ai-error--soft'),
    accept: (document.querySelector('.bottom-bar .btn--primary') || {}).textContent || '',
  })`)
)
console.log('  分块：', JSON.stringify(blocks))
if (blocks.count !== 4) problems.push(`细纲应当拆成 4 块（本卷规划 + 3 章），实际 ${blocks.count}`)
if (!blocks.titles[0].includes('本卷规划')) problems.push('本卷规划没有单独拆出来')
if (!blocks.titles[1].includes('第 1 章')) problems.push('第 1 章细纲标题不对')
if (!blocks.titles[3].includes('第 3 章')) problems.push('第 3 章细纲标题不对')
if (blocks.missing) problems.push('不该报「有章没认出来」')
if (!blocks.accept.includes('收下这 3 章')) problems.push('「收下」按钮文案不对：' + blocks.accept)
await checkOverflow('细纲页-跑完')
await shot('07-detail-blocks')

/* 请求里应当带上全书大纲、人物卡、以及「一次 3 章」的指令 */
const detailCall = JSON.parse(
  await evalJs(`(() => {
    const call = window.__mock.calls[window.__mock.calls.length - 1]
    const all = (call.body.messages || []).map((m) => m.content).join('\\n')
    return JSON.stringify({
      hasOutline: all.includes('核心设定'),
      asksThree: all.includes('第 1 章到第 3 章'),
      hasVolumeHint: all.includes('本卷规划'),
      hasCard: all.includes('左撇子'),
      noVolumePlanYet: all.includes('就由你来定这一卷的规划'),
    })
  })()`)
)
console.log('  请求：', JSON.stringify(detailCall))
if (!detailCall.hasOutline) problems.push('细纲的提示词里没带上全书大纲')
if (!detailCall.asksThree) problems.push('细纲的提示词没说清要写哪三章')
if (!detailCall.hasCard) problems.push('细纲的提示词里没带手填的人物卡')
if (!detailCall.noVolumePlanYet) problems.push('还没定本卷规划时，提示词没有告诉模型这一批由它来定')

/* 改一块内容，验证「收下」保存的是改过的版本 */
await evalJs(`(() => {
  const area = [...document.querySelectorAll('.block-card__area')][1]
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
  setter.call(area, area.value + '\\n- 领导批注：这一章的开头改成雨天。')
  area.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await sleep(300)

await evalJs(`document.querySelector('.bottom-bar .btn--primary').click(); true`)
await waitForText('.ai-bar', '细纲已经出到第 3 章', 15000)

const saved = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const project = await store.getProject(${JSON.stringify(bookId)})
    const plans = await store.listPlans(${JSON.stringify(bookId)})
    return JSON.stringify({
      outline: project.outline.length,
      volumePlan: project.volumePlan.length,
      volumePlanFor: project.volumePlanFor,
      planCount: plans.length,
      numbers: plans.map((p) => p.chapterNo),
      firstHasNote: (plans[0] || {}).outline ? plans[0].outline.includes('领导批注') : false,
      lengths: plans.map((p) => p.outline.length),
    })
  })()`)
)
console.log('  落库：', JSON.stringify(saved))
if (saved.planCount !== 3) problems.push(`收下后应当有 3 条细纲，实际 ${saved.planCount}`)
if (saved.numbers.join(',') !== '1,2,3') problems.push('细纲章号不对：' + saved.numbers.join(','))
if (saved.volumePlan < 50) problems.push('本卷规划没有存下来')
if (saved.volumePlanFor !== 1) problems.push('本卷规划卷号不对：' + saved.volumePlanFor)
if (!saved.firstHasNote) problems.push('收下时没有保存领导改过的版本')

/* 收下之后，下一批应当自动变成第 4–6 章 */
const nextBatch = JSON.parse(
  await evalJs(`JSON.stringify({
    bar: (document.querySelector('.ai-bar') || {}).textContent || '',
    buttons: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()),
    savedList: document.querySelectorAll('.list__item').length,
  })`)
)
console.log('  下一批：', JSON.stringify(nextBatch))
if (!nextBatch.bar.includes('细纲已经出到第 3 章')) problems.push('收下后没有更新「已出到第 N 章」')
if (!nextBatch.buttons.some((b) => b.includes('第 4–6 章'))) problems.push('收下后下一批章号不对：' + nextBatch.buttons.join('/'))
if (nextBatch.savedList !== 3) problems.push('收下后没有列出已定下的 3 章细纲')
await shot('08-detail-saved')

/* ---------------------------------------------------------- 断线续跑 */

console.log('\n【4】断线续跑')

await evalJs(`(() => {
  window.__mock.reply = ${JSON.stringify(DETAIL_REPLY)}
  /* 续写时模型只接着写剩下的部分——前 270 个字已经收过了 */
  window.__mock.continuationReply = ${JSON.stringify(DETAIL_REPLY.slice(270))}
  window.__mock.stallAfter = 6
  return true
})()`)
await clickDetailMain()
await waitFor('.ai-bar--live')
await waitForText('.ai-bar--live', '已收到', 15000)
await sleep(900)

/* 第 4–6 章这一批：应当把刚收下的本卷规划回喂进去，人物卡也要在 */
const secondCall = JSON.parse(
  await evalJs(`(() => {
    const call = window.__mock.calls[window.__mock.calls.length - 1]
    const all = (call.body.messages || []).map((m) => m.content).join('\\n')
    return JSON.stringify({
      asks: all.includes('第 4 章到第 6 章'),
      hasVolumePlan: all.includes('第 1 章缓，第 2 章紧，第 3 章收'),
      hasCard: all.includes('左撇子'),
      hasRecentPlans: all.includes('第 3 章 细纲'),
    })
  })()`)
)
console.log('  第 4–6 章请求：', JSON.stringify(secondCall))
if (!secondCall.asks) problems.push('第二批细纲的提示词没说清要写第 4–6 章')
if (!secondCall.hasVolumePlan) problems.push('第二批细纲没有把已定下的本卷规划回喂进去')
if (!secondCall.hasCard) problems.push('第二批细纲的提示词里没带人物卡')
if (!secondCall.hasRecentPlans) problems.push('第二批细纲的提示词里没带前面几章的细纲')

const partial = JSON.parse(
  await evalJs(`JSON.stringify({
    text: (document.querySelector('.ai-stream') || {}).textContent || '',
    count: document.querySelectorAll('.block-card').length,
  })`)
)
console.log('  停下前收到 =', partial.text.length, '字')
if (partial.text.length < 10) problems.push('跑的过程中看不到流式内容')

const jobIdBefore = await evalJs(`(async () => {
  const jobs = await import('/src/lib/jobs.ts')
  const job = await jobs.findJob(${JSON.stringify(bookId)}, 'chapter-outline', 4)
  return job ? job.id : ''
})()`)
console.log('  作业 id =', jobIdBefore)

await evalJs(`window.__byText('.ai-bar--live .mini', '停下').click(); true`)
await sleep(900)

const stillRunning = await evalJs(`(async () => {
  const runner = await import('/src/lib/runner.ts')
  return runner.isRunning(${JSON.stringify(jobIdBefore)})
})()`)
console.log('  点完「停下」之后还在跑吗 =', stillRunning)
if (stillRunning) {
  /* 退一步：直接调一次 abortJob，看是按钮没接上还是中止没生效 */
  await evalJs(`(async () => {
    const runner = await import('/src/lib/runner.ts')
    runner.abortJob(${JSON.stringify(jobIdBefore)})
    return true
  })()`)
  await sleep(900)
  const afterDirect = await evalJs(`(async () => {
    const runner = await import('/src/lib/runner.ts')
    return runner.isRunning(${JSON.stringify(jobIdBefore)})
  })()`)
  console.log('  直接中止之后还在跑吗 =', afterDirect)
  if (!afterDirect) problems.push('界面上的「停下」按钮没有真的把请求中止掉')
  else problems.push('中止请求完全没生效')
}

try {
  await waitForText('.bottom-bar .btn', '接着写', 20000)
} catch (error) {
  const dump = await evalJs(`(async () => {
    const jobs = await import('/src/lib/jobs.ts')
    const job = await jobs.findJob(${JSON.stringify(bookId)}, 'chapter-outline', 4)
    return JSON.stringify({
      job: job ? { status: job.status, len: job.output.length, error: job.error, attempts: job.attempts } : null,
      bottom: (document.querySelector('.bottom-bar') || {}).textContent || '',
      stillLive: !!document.querySelector('.ai-bar--live'),
      streamLen: ((document.querySelector('.ai-stream') || {}).textContent || '').length,
    })
  })()`)
  console.log('  停下后诊断：', dump)
  throw error
}

const paused = JSON.parse(
  await evalJs(`(async () => {
    const jobs = await import('/src/lib/jobs.ts')
    const job = await jobs.findJob(${JSON.stringify(bookId)}, 'chapter-outline', 4)
    return JSON.stringify({
      status: job ? job.status : 'none',
      kept: job ? job.output.length : 0,
      buttons: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()),
      raw: (document.querySelector('.ai-stream') || {}).textContent || '',
    })
  })()`)
)
console.log('  停下后：', JSON.stringify(paused))
if (paused.status !== 'paused') problems.push(`停下后作业状态应当是 paused，实际 ${paused.status}`)
if (paused.kept < 10) problems.push('停下后已经收到的内容没有留着')
if (!paused.buttons.some((b) => b.includes('接着写'))) problems.push('停下后没有「接着写」按钮')
await checkOverflow('细纲页-停下后')
await shot('09-detail-paused')

/* ★ 跑到一半的时候刷新页面。
   （手机切应用 / 息屏 / 系统把页面回收 / 领导随手下拉刷新，都会走这条路。）
   要害：**半截稿不是成品，绝不能摆出「收下」按钮** ——
   一收下，半截细纲就成了正式细纲；一路跑那边更狠，安全阀只数字数，够长就自动收下了。
   正确的样子是：主按钮写「接着写」，点下去把已经写出来的那半截续完。 */
await reloadPage('.bottom-bar')
const halfAfterReload = JSON.parse(
  await evalJs(`(async () => {
    const jobs = await import('/src/lib/jobs.ts')
    const job = await jobs.findJob(${JSON.stringify(bookId)}, 'chapter-outline', 4)
    return JSON.stringify({
      status: job ? job.status : 'none',
      kept: job ? job.output.length : 0,
      buttons: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()),
      primary: (document.querySelector('.bottom-bar .btn--primary') || {}).textContent || '',
    })
  })()`)
)
console.log('  跑到一半刷新之后：', JSON.stringify(halfAfterReload))
if (halfAfterReload.status !== 'paused') {
  problems.push(`刷新不该改变作业状态（期望 paused，实际 ${halfAfterReload.status}）`)
}
if (halfAfterReload.kept < 10) problems.push('刷新之后已经写出来的那半截没了')
if (halfAfterReload.buttons.some((b) => b.includes('收下'))) {
  problems.push('★ 跑到一半刷新回来，半截细纲被摆成了「收下」——一收下就成了正式细纲')
}
if (!halfAfterReload.primary.includes('接着写')) {
  problems.push(
    '★ 跑到一半刷新回来，主按钮不是「接着写」，等于只能从头再来（现在写着「' +
      halfAfterReload.primary +
      '」）'
  )
}
await checkOverflow('细纲页-跑到一半刷新')
await shot('09b-detail-half-after-reload')

/* 接着跑：要把半截内容带给模型，并且最后能拼成完整的一份 */
await evalJs(`(() => {
  /* 刷新之后假网关也跟着重启了，要接着跑就得把配置重设一遍 */
  window.__mock.reply = ${JSON.stringify(DETAIL_REPLY)}
  window.__mock.continuationReply = ${JSON.stringify(DETAIL_REPLY.slice(270))}
  window.__mock.stallAfter = -1
  return true
})()`)
await clickBottom('接着写')
await sleep(500)
/* ★ 「接着写」是**把手上的这批做完**，不是开新的一批——闸门不该拦它。
   拦了的话，半截稿就永远晾在那儿了。 */
if (await evalJs(`!!document.querySelector('.modal')`)) {
  problems.push('★ 「接着写」半截稿也被闸门拦住了——续写不算开新批，不该拦')
  await evalJs(`(() => {
    const node = [...document.querySelectorAll('.modal .btn')].find((n) => (n.textContent || '').includes('跳过'))
    if (node) node.click()
    return true
  })()`)
}
await waitFor('.block-card', 40000)

const resumed = JSON.parse(
  await evalJs(`(() => {
    const call = window.__mock.calls[window.__mock.calls.length - 1]
    const messages = (call.body && call.body.messages) || []
    const assistant = messages.filter((m) => m.role === 'assistant')
    const lastUser = messages.filter((m) => m.role === 'user').slice(-1)[0]
    return JSON.stringify({
      assistantCount: assistant.length,
      carried: assistant.length > 0 ? assistant[0].content.length : 0,
      askContinue: lastUser ? lastUser.content.includes('接着') : false,
      blocks: document.querySelectorAll('.block-card').length,
    })
  })()`)
)
console.log('  续写请求：', JSON.stringify(resumed))
if (resumed.assistantCount !== 1) problems.push('续写请求里没有把半截内容当成 assistant 消息')
if (resumed.carried < 10) problems.push('续写请求里带的半截内容是空的')
if (!resumed.askContinue) problems.push('续写请求里没有「接着写」的指令')
if (resumed.blocks !== 4) problems.push('接着跑完没有重新拆出 4 块')
await shot('10-detail-resumed')

/* ★ 跑完但还没点「收下」的那一批，离开页面再回来必须还能看见。
   （手机上切一下应用、或者随手点回书页再进来，就会重现——
     原来只在「作业没跑完」时才还原审核界面，跑完没收下的那批一离开就变成
     「还没有细纲」，看着像白跑了一场，其实是界面不认。） */
await evalJs(`location.hash = '#/book/${bookId}'; true`)
await waitFor('.pipeline')
await evalJs(`location.hash = '#/stage/${bookId}/chapter-outline'; true`)
await waitFor('.stage-head')
await sleep(1200) /* 等异步读作业那一步落定，不能更短 */
const restored = JSON.parse(
  await evalJs(`JSON.stringify({
    blocks: document.querySelectorAll('.block-card').length,
    filled: [...document.querySelectorAll('.block-card__area')].filter((n) => n.value.trim()).length,
    idle: !!document.querySelector('.ai-bar'),
    primary: (document.querySelector('.bottom-bar .btn--primary') || {}).textContent || '',
  })`)
)
console.log('  离开再回来：', JSON.stringify(restored))
if (restored.blocks !== 4) {
  problems.push(`跑完没点「收下」就离开页面，回来细纲就不见了（只剩 ${restored.blocks} 块）`)
}
if (restored.filled !== 4) problems.push('回来以后细纲框里是空的')
if (!restored.primary.includes('收下')) problems.push('回来以后没有「收下」按钮，等于收不了')
await shot('10b-detail-restored')

/* 把这批也收下，免得后面报错 */
await evalJs(`document.querySelector('.bottom-bar .btn--primary').click(); true`)
await waitForText('.ai-bar', '细纲已经出到第 6 章', 15000)
const reach6 = await evalJs(`(async () => {
  const store = await import('/src/lib/store.ts')
  return (await store.listPlans(${JSON.stringify(bookId)})).length
})()`)
console.log('  续跑收下后细纲条数 =', reach6)
if (reach6 !== 6) problems.push(`续跑后应当有 6 条细纲，实际 ${reach6}`)

/* ---------------------------------------------------------- 报错人话 */

console.log('\n【5】网关报错要说人话')

await evalJs(`(() => { window.__mock.mode = 'auth'; window.__mock.stallAfter = -1; return true })()`)
await clickDetailMain()
await waitFor('.ai-error', 20000)
const friendly = await evalJs(`(document.querySelector('.ai-error__body') || {}).textContent || ''`)
console.log('  报错文案：', friendly)
if (!friendly.includes('密钥')) problems.push('401 的报错没有翻译成人话：' + friendly)
if (friendly.includes('Invalid token')) {
  /* 英文原文可以跟在括号里，但不能只有英文 */
  if (!friendly.includes('密钥')) problems.push('报错只有英文原文')
}
await checkOverflow('细纲页-报错')
await shot('11-detail-error')

/* 网络断了也要说人话 */
await evalJs(`(() => { window.__mock.mode = 'network'; return true })()`)
await clickBottom('重跑')
await waitForText('.ai-error__body', '连不上网关', 25000)
console.log('  断网文案：', await evalJs(`(document.querySelector('.ai-error__body') || {}).textContent || ''`))
await shot('12-detail-network-error')

/* ---------------------------------------------------------- 大纲缺段提示 */

console.log('\n【6】大纲漏写一段时要提示')

/* 故意砍掉最后一段「七、伏笔与回收」，看界面会不会点出来 */
const TRUNCATED_OUTLINE = OUTLINE_REPLY.replace(/## 七、伏笔与回收[\s\S]*$/, '').trim()

await evalJs(`(() => {
  window.__mock.mode = 'sse'
  window.__mock.stallAfter = -1
  window.__mock.reply = ${JSON.stringify(TRUNCATED_OUTLINE)}
  return true
})()`)
await evalJs(`location.hash = '#/stage/${bookId}/outline'; true`)
await waitFor('.stage-head')
await waitForText('.bottom-bar .btn', '重新生成', 10000)
await clickBottom('重新生成')
await waitForText('.bottom-bar .btn', '收下这份大纲', 30000)

const partialOutline = JSON.parse(
  await evalJs(`JSON.stringify({
    warn: (document.querySelector('.ai-error--soft') || {}).textContent || '',
    draft: (document.querySelector('.ai-output') || {}).value || '',
  })`)
)
console.log('  缺段提示：', JSON.stringify(partialOutline.warn))
if (!partialOutline.draft.includes('核心设定')) problems.push('重跑没跑出内容')
if (partialOutline.draft.includes('伏笔与回收')) problems.push('假网关没把最后一段砍掉，这条检查无效')
if (!partialOutline.warn.includes('七、伏笔与回收')) problems.push('大纲漏写一段时没有提示缺了哪段')
await checkOverflow('大纲页-缺段')
await shot('13-outline-missing-section')

/* 这次重跑没有点「收下」，已经收下的那份不能被污染 */
const stillSaved = await evalJs(`(async () => {
  const store = await import('/src/lib/store.ts')
  const project = await store.getProject(${JSON.stringify(bookId)})
  return project.outline.includes('伏笔与回收')
})()`)
console.log('  已收下的大纲没被这次重跑污染 =', stillSaved)
if (!stillSaved) problems.push('重跑把已经收下的大纲污染了')

/* ---------------------------------------------------------- 主笔创作 */

console.log('\n【7】主笔创作环节（九层上下文 + 初稿不进正文）')

/* 一章像样的初稿：目标 2000 字，这里给它 2000 出头 */
const draftPara = (n) => `这是第 ${n} 段的正文。` + '雨声打在玻璃上，他没有回头。'.repeat(13)
const DRAFT1 = `第 1 章 暗流\n\n${Array.from({ length: 11 }, (_, i) => draftPara(i + 1)).join('\n\n')}`
const DRAFT3 = `第 3 章 停车场\n\n${Array.from({ length: 11 }, (_, i) => `第三段之${i + 1}。` + '桌上的名单被灯光照得发白。'.repeat(6)).join('\n\n')}`

await evalJs(`(() => {
  window.__mock.mode = 'sse'
  window.__mock.stallAfter = -1
  window.__mock.continuationReply = ''
  window.__mock.reply = ${JSON.stringify(DRAFT1)}
  return true
})()`)
await evalJs(`location.hash = '#/stage/${bookId}/draft'; true`)
await waitFor('.stage-head')
/* 章节行是从库里异步读回来的，等按钮文字定下来再取样（不要用睡固定毫秒） */
await waitForText('.bottom-bar .btn', '让主笔写第', 15000)
await checkOverflow('主笔页-初始')

const draftIdle = JSON.parse(
  await evalJs(`JSON.stringify({
    head: (document.querySelector('.stage-head__name') || {}).textContent || '',
    meta: (document.querySelector('.stage-head__meta') || {}).textContent || '',
    buttons: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()),
    placeholder: !!document.querySelector('.ai-placeholder'),
  })`)
)
console.log('  初始：', JSON.stringify(draftIdle))
if (!draftIdle.head.includes('主笔创作')) problems.push('主笔页标题不对：' + draftIdle.head)
if (!draftIdle.buttons.some((b) => b.includes('让主笔写第 1 章'))) {
  problems.push('主笔页没有「让主笔写第 1 章」按钮：' + draftIdle.buttons.join('/'))
}
if (!draftIdle.placeholder) problems.push('主笔页没有空态引导')
await shot('14-draft-idle')

await clickBottom('让主笔写')
await waitFor('.ai-bar--live')

/* 正在写的时候，界面上要能看见字 */
await sleep(700)
const draftLive = JSON.parse(
  await evalJs(`JSON.stringify({
    bar: (document.querySelector('.ai-bar--live') || {}).textContent || '',
    len: ((document.querySelector('.ai-stream') || {}).textContent || '').length,
  })`)
)
console.log('  写的过程中：', JSON.stringify(draftLive))
if (!draftLive.bar.includes('正在写')) problems.push('主笔跑的时候没有「正在写」状态条')
if (draftLive.len < 20) problems.push('主笔跑的时候看不到流式的字')
await shot('15-draft-streaming')

await waitForText('.bottom-bar .btn', '收下这章初稿', 40000)

/* ★ 九层上下文一层都不能少 */
const draftCall = JSON.parse(
  await evalJs(`(() => {
    const call = window.__mock.calls[window.__mock.calls.length - 1]
    const messages = (call.body && call.body.messages) || []
    const all = messages.map((m) => m.content).join('\\n')
    return JSON.stringify({
      system: messages.some((m) => m.role === 'system' && m.content.includes('主笔')),
      model: call.body.model,
      outline: all.includes('【全书大纲】') && all.includes('核心设定'),
      volumePlan: all.includes('【本卷规划】') && all.includes('卷末钩子'),
      cards: all.includes('【人物档案】') && all.includes('左撇子'),
      recap: all.includes('【前情提要】'),
      tail: all.includes('【上一章结尾】') && all.includes('这是全书第一章'),
      foreshadow: all.includes('【未回收伏笔】') && all.includes('茶水间'),
      plan: all.includes('【本章细纲】') && all.includes('时间地点：周一上午'),
      rules: all.includes('【写作要求】') && all.includes('2000 字左右'),
    })
  })()`)
)
console.log('  九层上下文：', JSON.stringify(draftCall))
for (const layer of ['system', 'outline', 'volumePlan', 'cards', 'recap', 'tail', 'foreshadow', 'plan', 'rules']) {
  if (!draftCall[layer]) problems.push(`主笔的请求里少了第 ${layer} 层上下文`)
}
if (draftCall.model !== 'mock-model') problems.push('主笔的请求没带上模型名')

const draftReview = JSON.parse(
  await evalJs(`JSON.stringify({
    name: (document.querySelector('.block-card__name') || {}).value || '',
    body: (document.querySelector('.block-card__area') || {}).value || '',
    tag: (document.querySelector('.block-card__tag') || {}).textContent || '',
    warn: (document.querySelector('.ai-error--soft') || {}).textContent || '',
    buttons: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()),
  })`)
)
console.log('  跑完：', JSON.stringify({ name: draftReview.name, len: draftReview.body.length, tag: draftReview.tag, warn: draftReview.warn }))
if (draftReview.name !== '第 1 章 暗流') problems.push('没认出章节标题：' + draftReview.name)
if (draftReview.body.includes('第 1 章 暗流')) problems.push('正文里还留着标题行')
if (draftReview.body.includes('雨声打在玻璃上') === false) problems.push('正文内容没到齐')
if (draftReview.warn.includes('字数')) problems.push('字数够的时候不该报字数不足')
if (!draftReview.buttons.some((b) => b.includes('收下这章初稿'))) {
  problems.push('跑完没有「收下这章初稿」按钮')
}
await checkOverflow('主笔页-跑完')
await shot('16-draft-review')

/* 只有点「收下」才落库；而且落的是初稿，不能动正文 */
await evalJs(`(() => {
  const area = document.querySelector('.block-card__area')
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
  setter.call(area, area.value + '\\n\\n（领导批注：这一段留到下一章）')
  area.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await sleep(300)
await clickBottom('收下这章初稿')
await waitForText('.ai-bar', '第 2 章', 20000)

const afterFirst = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const chapters = await store.listChaptersInOrder(${JSON.stringify(bookId)})
    return JSON.stringify({
      count: chapters.length,
      firstTitle: chapters[0] ? chapters[0].title : '',
      firstDraft: chapters[0] ? (chapters[0].draft || '').length : 0,
      firstContent: chapters[0] ? (chapters[0].content || '').length : 0,
      keptNote: chapters[0] ? (chapters[0].draft || '').includes('领导批注') : false,
      secondDraft: chapters[1] ? (chapters[1].draft || '').length : 0,
      rows: document.querySelectorAll('.list__item').length,
      bar: (document.querySelector('.ai-bar') || {}).textContent || '',
    })
  })()`)
)
console.log('  收下后：', JSON.stringify(afterFirst))
if (afterFirst.count < 6) problems.push(`细纲有 6 章，书里就该有 6 章，实际 ${afterFirst.count}`)
if (!afterFirst.firstTitle.includes('暗流')) problems.push('收下时没把章节标题改过来：' + afterFirst.firstTitle)
if (afterFirst.firstDraft < 1000) problems.push('初稿没有落到 chapter.draft')
if (!afterFirst.keptNote) problems.push('收下时没有保存领导改过的版本')
if (afterFirst.firstContent !== 0) problems.push('★ 初稿不该进正文，正文却非空了')
if (afterFirst.secondDraft !== 0) problems.push('初稿串到别的章去了')
if (!afterFirst.bar.includes('第 2 章')) problems.push('收下后没有自动跳到下一章：' + afterFirst.bar)
if (afterFirst.rows !== 6) problems.push(`应当列出 6 章有细纲的章节，实际 ${afterFirst.rows}`)
await checkOverflow('主笔页-收下后')
await shot('17-draft-accepted')

/* 第 2 章：故意给一份太短的稿子，要提示字数不足；顺带验证上一章结尾带的是第 1 章初稿 */
const SHORT2 = '第 2 章 名单\n\n他坐下来，什么也没说。'
await evalJs(`window.__mock.reply = ${JSON.stringify(SHORT2)}; true`)
await clickBottom('让主笔写')
await waitForText('.bottom-bar .btn', '收下这章初稿', 40000)

const secondChapter = JSON.parse(
  await evalJs(`(() => {
    const call = window.__mock.calls[window.__mock.calls.length - 1]
    const all = ((call.body && call.body.messages) || []).map((m) => m.content).join('\\n')
    return JSON.stringify({
      tailFromChapter1: all.includes('雨声打在玻璃上'),
      ownPlan: all.includes('时间地点：第三天下午'),
      warn: (document.querySelector('.ai-error--soft') || {}).textContent || '',
      tag: (document.querySelector('.block-card__tag') || {}).textContent || '',
    })
  })()`)
)
console.log('  第 2 章：', JSON.stringify(secondChapter))
if (!secondChapter.tailFromChapter1) problems.push('第 2 章的「上一章结尾」没用上第 1 章的初稿')
if (!secondChapter.ownPlan) problems.push('第 2 章没有带自己那一章的细纲')
if (!secondChapter.warn.includes('字数')) problems.push('初稿字数差太多时没有提示')
await shot('18-draft-too-short')

/* 短稿也收下，好让后面几章各跑各的 */
await clickBottom('收下这章初稿')
await waitForText('.ai-bar', '第 3 章', 20000)

/* 第 3 章：断线续跑（手机端最长的一章，最可能被掐断） */
await evalJs(`(() => {
  window.__mock.reply = ${JSON.stringify(DRAFT3)}
  window.__mock.continuationReply = ${JSON.stringify(DRAFT3.slice(300))}
  window.__mock.stallAfter = 6
  return true
})()`)
await clickBottom('让主笔写')
await waitFor('.ai-bar--live')
await waitForText('.ai-bar--live', '已收到', 20000)
await sleep(900)

const draftJobId = await evalJs(`(async () => {
  const jobs = await import('/src/lib/jobs.ts')
  const job = await jobs.findJob(${JSON.stringify(bookId)}, 'draft', 3)
  return job ? job.id : ''
})()`)
console.log('  第 3 章作业 id =', draftJobId)
if (!draftJobId) problems.push('第 3 章没有建出作业')

await evalJs(`window.__byText('.ai-bar--live .mini', '停下').click(); true`)
await sleep(900)
await waitForText('.bottom-bar .btn', '接着写', 20000)

const draftPaused = JSON.parse(
  await evalJs(`(async () => {
    const jobs = await import('/src/lib/jobs.ts')
    const job = await jobs.findJob(${JSON.stringify(bookId)}, 'draft', 3)
    const runner = await import('/src/lib/runner.ts')
    return JSON.stringify({
      status: job ? job.status : 'none',
      kept: job ? job.output.length : 0,
      running: runner.isRunning(${JSON.stringify(draftJobId)}),
      buttons: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()),
    })
  })()`)
)
console.log('  停下后：', JSON.stringify(draftPaused))
if (draftPaused.running) problems.push('主笔页的「停下」没有真的把请求中止掉')
if (draftPaused.status !== 'paused') problems.push(`主笔停下后状态应当是 paused，实际 ${draftPaused.status}`)
if (draftPaused.kept < 10) problems.push('主笔停下后已经收到的内容没有留着')
if (!draftPaused.buttons.some((b) => b.includes('接着写'))) problems.push('主笔停下后没有「接着写」按钮')
await checkOverflow('主笔页-停下后')
await shot('19-draft-paused')

await evalJs(`window.__mock.stallAfter = -1; true`)
await clickBottom('接着写')
await waitForText('.bottom-bar .btn', '收下这章初稿', 40000)

const draftResumed = JSON.parse(
  await evalJs(`(() => {
    const call = window.__mock.calls[window.__mock.calls.length - 1]
    const messages = (call.body && call.body.messages) || []
    const assistant = messages.filter((m) => m.role === 'assistant')
    const body = (document.querySelector('.block-card__area') || {}).value || ''
    return JSON.stringify({
      assistantCount: assistant.length,
      carried: assistant.length > 0 ? assistant[0].content.length : 0,
      bodyLen: body.length,
      complete: body.includes('桌上的名单被灯光照得发白'),
      name: (document.querySelector('.block-card__name') || {}).value || '',
    })
  })()`)
)
console.log('  接着写完：', JSON.stringify(draftResumed))
if (draftResumed.assistantCount !== 1) problems.push('主笔续写请求里没有把半截内容当成 assistant 消息')
if (draftResumed.carried < 10) problems.push('主笔续写请求里带的半截内容是空的')
if (!draftResumed.complete) problems.push('主笔接着写完之后正文不完整')
if (!draftResumed.name.includes('停车场')) problems.push('续写后标题不对：' + draftResumed.name)
await shot('20-draft-resumed')

await clickBottom('收下这章初稿')
await waitForText('.ai-bar', '第 4 章', 20000)

/* 第 4 章：AI 写错章号时要拦一下（不然会存到别的章上） */
await evalJs(`window.__mock.reply = ${JSON.stringify('第 9 章 错的章号\n\n他坐下来，什么也没说。')}; true`)
await clickBottom('让主笔写')
await waitForText('.bottom-bar .btn', '收下这章初稿', 40000)

const wrongNo = await evalJs(`(document.querySelector('.ai-error--soft') || {}).textContent || ''`)
console.log('  章号对不上提示：', JSON.stringify(wrongNo))
if (!wrongNo.includes('章号对不上')) problems.push('AI 写错章号时没有提示')
await shot('21-draft-wrong-chapter')

/* 到这一步为止，正文一个字都不该被 AI 动过 */
const bodyUntouched = await evalJs(`(async () => {
  const store = await import('/src/lib/store.ts')
  const chapters = await store.listChaptersInOrder(${JSON.stringify(bookId)})
  return chapters.filter((c) => (c.content || '').trim().length > 0).length
})()`)
console.log('  有正文的章节数 =', bodyUntouched)
if (bodyUntouched !== 0) problems.push('★ 主笔环节不该往正文里写任何东西')

/* ---------------------------------------------------------- 深色下的主笔页 */

console.log('\n【8】深色下的主笔创作页（模拟安卓「自动深色」）')

/* 回到干净状态：第 1 章有初稿，「保存下来的初稿」那一版要看得清 */
await evalJs(`location.hash = '#/book/${bookId}'; true`)
await waitFor('.pipeline')
await evalJs(`location.hash = '#/stage/${bookId}/draft'; true`)
await waitFor('.stage-head')
const clickedChapter1 = await evalJs(`(() => {
  const item = [...document.querySelectorAll('.list__item')].find((n) => n.textContent.includes('第 1 章'))
  if (!item) return false
  item.click()
  return true
})()`)
console.log('  点到第 1 章了吗 =', clickedChapter1)
try {
  await waitFor('.block-card__name', 8000)
  /* ⚠️ 光等标题框不够。正文框里的字是在一个 effect 里填进去的（见 DraftRunner 的
     「不在跑也不在审的时候，框里显示的就是已经收下的那份」），可能比标题框慢半拍；
     这时下面那句 `bodyLen < 500` 就会报「这条检查无效」——**偶发过一次**。
     所以这里再等正文框真的填上字，再往下走。 */
  for (let i = 0; i < 40; i += 1) {
    const filled = Number(
      await evalJs(`((document.querySelector('.block-card__area') || {}).value || '').length`)
    )
    if (filled >= 500) break
    await sleep(200)
  }
} catch {
  const dump = await evalJs(`JSON.stringify({
    hash: location.hash,
    head: (document.querySelector('.stage-head__name') || {}).textContent || '',
    buttons: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()),
    placeholder: (document.querySelector('.ai-placeholder__title') || {}).textContent || '',
    listRows: [...document.querySelectorAll('.list__item .list__title')].map((n) => n.textContent.trim()),
    areaLen: (document.querySelector('.block-card__area') || {}).value ? document.querySelector('.block-card__area').value.length : -1,
  })`)
  throw new Error('第 1 章的初稿没显示出来：' + dump)
}

await send('Emulation.setAutoDarkModeOverride', { enabled: true })
await evalJs(`(async () => {
  const theme = await import('/src/lib/theme.ts')
  theme.applyThemeToDocument('dark')
  theme.rememberTheme('dark')
  return true
})()`)
await sleep(400)

const darkDraft = JSON.parse(
  await evalJs(`(() => {
    const rgb = (c) => (c.match(/\\d+/g) || []).slice(0, 3).map(Number)
    return JSON.stringify({
      name: rgb(getComputedStyle(document.querySelector('.block-card__name')).color),
      body: rgb(getComputedStyle(document.querySelector('.block-card__area')).color),
      card: rgb(getComputedStyle(document.querySelector('.block-card')).backgroundColor),
      hint: rgb(getComputedStyle(document.querySelector('.hint-box')).color),
      scheme: document.documentElement.style.colorScheme,
      bodyLen: (document.querySelector('.block-card__area') || {}).value.length,
    })
  })()`)
)
console.log('  主笔页深色：', JSON.stringify(darkDraft))
if (darkDraft.bodyLen < 500) problems.push('深色检查时没读到初稿，这条检查无效')
if (darkDraft.name[0] < 150) problems.push(`深色下初稿标题太暗（rgb(${darkDraft.name})）`)
if (darkDraft.body[0] < 150) problems.push(`深色下初稿正文太暗（rgb(${darkDraft.body})）`)
if (darkDraft.card[0] > 80) problems.push(`深色下初稿卡片不够深（rgb(${darkDraft.card})）`)
if (darkDraft.hint[0] < 80) problems.push(`深色下主笔页说明字太暗（rgb(${darkDraft.hint})）`)
/* ★ 声明了 color-scheme 才不会被安卓浏览器自己压暗（v0.2.2 那个大坑）。
   注意浏览器会把 `only dark` 规范化成 `dark only`，所以只查关键词，别比字面量。 */
if (!(darkDraft.scheme.includes('dark') && darkDraft.scheme.includes('only'))) {
  problems.push('深色下没有声明 color-scheme，安卓会自动压暗：' + JSON.stringify(darkDraft.scheme))
}
await checkOverflow('主笔页-深色')
await shot('22-draft-dark')

await send('Emulation.setAutoDarkModeOverride', { enabled: false })
await evalJs(`(async () => {
  const theme = await import('/src/lib/theme.ts')
  theme.applyThemeToDocument('light')
  theme.rememberTheme('light')
  return true
})()`)

/* ---------------------------------------------------------- 润色归档 */

console.log('\n【9】润色归档环节（★ 这一环才写正文）')

const polishPara = (n) => `这是润色后第 ${n} 段。` + '雨水顺着屋檐往下淌，他没有回头。'.repeat(13)
const POLISH1 = `第 1 章 暗流\n\n${Array.from({ length: 11 }, (_, i) => polishPara(i + 1)).join('\n\n')}`
/* 改过一个字的版本，用来测「覆盖已有正文要先问一句」 */
const POLISH1B = POLISH1.replace('这是润色后第 1 段。', '这是润色后第 1 段（又改了一版）。')

await evalJs(`(() => {
  window.__mock.mode = 'sse'
  window.__mock.stallAfter = -1
  window.__mock.continuationReply = ''
  window.__mock.reply = ${JSON.stringify(POLISH1)}
  return true
})()`)
await evalJs(`location.hash = '#/stage/${bookId}/polish'; true`)
await waitForText('.stage-head__name', '润色归档')
await checkOverflow('润色页-初始')

const polishIdle = JSON.parse(
  await evalJs(`JSON.stringify({
    head: (document.querySelector('.stage-head__name') || {}).textContent || '',
    meta: (document.querySelector('.stage-head__meta') || {}).textContent || '',
    buttons: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()),
    placeholder: !!document.querySelector('.ai-placeholder'),
  })`)
)
console.log('  初始：', JSON.stringify(polishIdle))
if (!polishIdle.head.includes('润色归档')) problems.push('润色页标题不对：' + polishIdle.head)
if (!polishIdle.buttons.some((b) => b.includes('润色第 1 章'))) {
  problems.push('润色页没有「润色第 1 章」按钮：' + polishIdle.buttons.join('/'))
}
if (!polishIdle.placeholder) problems.push('润色页没有空态引导')
await shot('23-polish-idle')

/* ★ 「我的要求」（v0.5.0）：开跑**之前**先交代一句，省掉「跑完才发现不对、再返工」那一轮 */
const REQ = '对话多一点，少写心理描写'
const hasRequestBox = await evalJs(`!!document.querySelector('.request-box')`)
if (!hasRequestBox) problems.push('润色页没有「我的要求」输入框（该常驻在按钮上方）')
await evalJs(`(() => {
  const el = document.querySelector('.request-box')
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setter.call(el, ${JSON.stringify(REQ)})
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await sleep(700)
const reqStored = await evalJs(`(async () => {
  const store = await import('/src/lib/store.ts')
  return await store.getMeta('polish-request:' + ${JSON.stringify(bookId)} + ':1', '')
})()`)
console.log('  我的要求：', JSON.stringify({ box: hasRequestBox, stored: reqStored }))
if (reqStored !== REQ) problems.push('「我的要求」没存下来（刷新后会丢）：' + reqStored)
await shot('23b-polish-request')

await clickBottom('润色第')
await waitFor('.ai-bar--live')
await sleep(700)
await shot('24-polish-streaming')
await waitForText('.bottom-bar .btn', '归档为正文', 40000)

/* ★ 七层上下文 */
const polishCall = JSON.parse(
  await evalJs(`(() => {
    const call = window.__mock.calls[window.__mock.calls.length - 1]
    const messages = (call.body && call.body.messages) || []
    const all = messages.map((m) => m.content).join('\\n')
    return JSON.stringify({
      system: messages.some((m) => m.role === 'system' && m.content.includes('润色师')),
      outline: all.includes('【全书大纲】') && all.includes('核心设定'),
      cards: all.includes('【人物档案】') && all.includes('左撇子'),
      recap: all.includes('【前情提要】'),
      plan: all.includes('【本章细纲】') && all.includes('时间地点：周一上午'),
      draft: all.includes('【本章初稿】') && all.includes('雨声打在玻璃上'),
      rules: all.includes('【写作要求】') && all.includes('不改剧情') && all.includes('2000 字左右'),
      request: all.includes('【作者对这一次润色的要求】') && all.includes(${JSON.stringify(REQ)}),
    })
  })()`)
)
console.log('  七层上下文：', JSON.stringify(polishCall))
for (const layer of ['system', 'outline', 'cards', 'recap', 'plan', 'draft', 'rules']) {
  if (!polishCall[layer]) problems.push(`润色的请求里少了「${layer}」那一层`)
}
if (!polishCall.request) problems.push('「我的要求」没有进提示词')

const polishReview = JSON.parse(
  await evalJs(`JSON.stringify({
    name: (document.querySelector('.block-card__name') || {}).value || '',
    len: ((document.querySelector('.block-card__area') || {}).value || '').length,
    preview: ((document.querySelector('.block-card__area') || {}).value || '').slice(0, 20),
    buttons: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()),
  })`)
)
console.log('  跑完：', JSON.stringify(polishReview))
if (!polishReview.name.includes('暗流')) problems.push('润色结果没认出章节标题：' + polishReview.name)
if (polishReview.len < 1000) problems.push('润色结果没显示在框里')
if (!polishReview.buttons.some((b) => b.includes('归档为正文'))) {
  problems.push('润色跑完没有「归档为正文」按钮')
}
await checkOverflow('润色页-跑完')
await shot('25-polish-review')

/* ★ 点「归档」之前，正文一个字都不能动 */
const beforeArchive = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const chapters = await store.listChaptersInOrder(${JSON.stringify(bookId)})
    return JSON.stringify({
      withContent: chapters.filter((c) => (c.content || '').trim().length > 0).length,
      firstDraft: (chapters[0].draft || '').length,
    })
  })()`)
)
console.log('  归档前：', JSON.stringify(beforeArchive))
if (beforeArchive.withContent !== 0) problems.push('★ 点「归档」之前不该有任何正文')
if (beforeArchive.firstDraft < 1000) problems.push('归档前初稿不该被弄丢')

/* 归档：这一步才写正文 */
await clickBottom('归档为正文')
await waitForText('.ai-bar', '第 2 章', 20000)

const afterArchive = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const chapters = await store.listChaptersInOrder(${JSON.stringify(bookId)})
    const book = await store.getBook(${JSON.stringify(bookId)})
    const first = chapters[0]
    return JSON.stringify({
      withContent: chapters.filter((c) => (c.content || '').trim().length > 0).length,
      firstContent: (first.content || '').length,
      firstTitle: first.title,
      fromPolish: (first.content || '').includes('雨水顺着屋檐往下淌'),
      notFromDraft: !(first.content || '').includes('雨声打在玻璃上'),
      draftKept: (first.draft || '').length,
      bookChars: book.chars,
      bar: (document.querySelector('.ai-bar') || {}).textContent || '',
    })
  })()`)
)
console.log('  归档后：', JSON.stringify(afterArchive))
if (afterArchive.withContent !== 1) problems.push(`归档后应当正好 1 章有正文，实际 ${afterArchive.withContent}`)
if (afterArchive.firstContent < 1000) problems.push('归档没有把定稿写进正文')
if (!afterArchive.fromPolish) problems.push('正文不是润色后的那一版')
if (!afterArchive.notFromDraft) problems.push('正文用的还是初稿，没经过润色')
if (afterArchive.draftKept < 1000) problems.push('归档把初稿弄丢了（初稿应当留着）')
if (!(afterArchive.bookChars > 0)) problems.push('归档后全书字数没有跟着涨')
if (!afterArchive.bar.includes('第 2 章')) problems.push('归档后没有自动跳到下一章：' + afterArchive.bar)

/* ★ 换到下一章应当自动把上一章的要求带过来（省得每章重打一遍） */
const inheritedReq = await evalJs(
  `(document.querySelector('.request-box') || {}).value || '(没有输入框)'`
)
console.log('  第 2 章继承的要求：', JSON.stringify(inheritedReq))
if (inheritedReq !== REQ) problems.push('换章后没有继承上一章的要求：' + inheritedReq)
await checkOverflow('润色页-归档后')
await shot('26-polish-archived')

/* ★ 字数兜底：这一遍不够就自动重写一次，还是不够才标红 */
await evalJs(`window.__mock.reply = ${JSON.stringify('第 2 章 名单\n\n他坐下了。')}; true`)
const callsBefore = Number(await evalJs(`window.__mock.calls.length`))
await clickBottom('润色第')
await waitForText('.bottom-bar .btn', '归档为正文', 40000)
const callsAfter = Number(await evalJs(`window.__mock.calls.length`))
const fallback = JSON.parse(
  await evalJs(`JSON.stringify({
    warn: (document.querySelector('.ai-error--soft') || {}).textContent || '',
    tag: (document.querySelector('.block-card__tag') || {}).textContent || '',
  })`)
)
console.log('  字数兜底：', JSON.stringify({ requests: callsAfter - callsBefore, warn: fallback.warn }))
if (callsAfter - callsBefore !== 2) {
  problems.push(`字数不够时应当自动重写一次（一次点击 = 2 次请求），实际 ${callsAfter - callsBefore} 次`)
}
if (!fallback.warn.includes('字数')) problems.push('自动重写后字数仍不够时没有标红')
if (!fallback.warn.includes('自动重写')) problems.push('标红文案没说明「已经自动重写过一次」')
await shot('27-polish-fallback')

/* 短稿也归档，后面记忆那一环才有两章可用 */
await clickBottom('归档为正文')
await waitForText('.ai-bar', '第 3 章', 20000)

/* ★ 覆盖已有正文前必须问一句（别把手改的稿子冲掉） */
await evalJs(`window.__mock.reply = ${JSON.stringify(POLISH1B)}; true`)
await evalJs(`(() => {
  const item = [...document.querySelectorAll('.list__item')].find((n) => n.textContent.includes('第 1 章'))
  if (item) item.click()
  return true
})()`)
await waitForText('.bottom-bar .btn', '重新润色', 10000)
await clickBottom('重新润色')
await waitForText('.bottom-bar .btn', '覆盖归档', 40000)
await clickBottom('覆盖归档')
await waitFor('.modal')

const guard = await evalJs(`(document.querySelector('.modal__title') || {}).textContent || ''`)
console.log('  覆盖确认：', JSON.stringify(guard))
if (!guard.includes('已经有正文')) problems.push('覆盖已有正文之前没有确认')
await shot('28-polish-overwrite-guard')
/* 点取消，别真覆盖 */
await evalJs(`document.querySelector('.modal__actions .btn--ghost').click(); true`)
await sleep(300)
await checkOverflow('润色页-覆盖确认')

/* ---------------------------------------------------------- 连续性记忆 */

console.log('\n【10】连续性记忆环节（滚动压缩 + 喂给下一章主笔）')

const MEMORY1 = `## 本章发生了什么
林砚入职第一天被高薪留住，他在茶水间听见一通电话，回工位后发现抽屉里多了一份不属于他的工牌。

## 人物状态
- 林砚：在公司总部自己的工位，还不知道公司的真实业务；想要证明自己不靠关系。
- 老周：公司调度主管，对林砚态度反常地热络，像是在试探。

## 未回收伏笔
- 抽屉里那份不属于他的工牌
- 茶水间那通电话是谁打的`

const MEMORY_INCOMPLETE = `## 本章发生了什么
林砚第二天旁听了新人培训。

## 人物状态
- 林砚：在公司培训室，开始反感这门生意。`

await evalJs(`(() => {
  window.__mock.mode = 'sse'
  window.__mock.stallAfter = -1
  window.__mock.reply = ${JSON.stringify(MEMORY1)}
  return true
})()`)
await evalJs(`location.hash = '#/stage/${bookId}/memory'; true`)
await waitForText('.stage-head__name', '连续性记忆')
await checkOverflow('记忆页-初始')

const memoryIdle = JSON.parse(
  await evalJs(`JSON.stringify({
    head: (document.querySelector('.stage-head__name') || {}).textContent || '',
    meta: (document.querySelector('.stage-head__meta') || {}).textContent || '',
    buttons: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()),
    placeholder: !!document.querySelector('.ai-placeholder'),
  })`)
)
console.log('  初始：', JSON.stringify(memoryIdle))
if (!memoryIdle.head.includes('连续性记忆')) problems.push('记忆页标题不对：' + memoryIdle.head)
if (!memoryIdle.buttons.some((b) => b.includes('记下第 1 章'))) {
  problems.push('记忆页没有「记下第 1 章」按钮：' + memoryIdle.buttons.join('/'))
}
await shot('29-memory-idle')

await clickBottom('记下第')
await waitFor('.ai-bar--live')
await sleep(600)
await waitForText('.bottom-bar .btn', '收下这张卡', 40000)

const memoryCall = JSON.parse(
  await evalJs(`(() => {
    const call = window.__mock.calls[window.__mock.calls.length - 1]
    const messages = (call.body && call.body.messages) || []
    const all = messages.map((m) => m.content).join('\\n')
    return JSON.stringify({
      system: messages.some((m) => m.role === 'system' && m.content.includes('场记')),
      prev: all.includes('【上一版记忆】') && all.includes('这是第一章'),
      plan: all.includes('【本章细纲】') && all.includes('时间地点：周一上午'),
      content: all.includes('【本章正文】') && all.includes('雨水顺着屋檐往下淌'),
      asksThree: all.includes('## 未回收伏笔') && all.includes('## 人物状态'),
      brief: all.includes('只记事实'),
    })
  })()`)
)
console.log('  请求：', JSON.stringify(memoryCall))
for (const key of ['system', 'prev', 'plan', 'content', 'asksThree', 'brief']) {
  if (!memoryCall[key]) problems.push(`记忆的请求里少了「${key}」那一项`)
}
await shot('30-memory-streaming')

/* 收下：只写记忆卡，**不能把这一章的细纲冲掉** */
await clickBottom('收下这张卡')
await waitForText('.ai-bar', '第 2 章', 20000)

const memorySaved = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const plans = await store.listPlans(${JSON.stringify(bookId)})
    const first = plans.find((p) => p.chapterNo === 1)
    return JSON.stringify({
      memory: first ? first.memory.length : 0,
      hasForeshadow: first ? first.memory.includes('抽屉里那份不属于他的工牌') : false,
      outlineKept: first ? first.outline.trim().length : 0,
      plans: plans.length,
    })
  })()`)
)
console.log('  收下后：', JSON.stringify(memorySaved))
if (memorySaved.memory < 50) problems.push('记忆卡没有存下来')
if (!memorySaved.hasForeshadow) problems.push('记忆卡里的伏笔没存下来')
if (memorySaved.outlineKept < 20) problems.push('★ 存记忆卡把这一章的细纲冲掉了')
if (memorySaved.plans !== 6) problems.push(`不该多出细纲记录（期望 6 条，实际 ${memorySaved.plans}）`)
await checkOverflow('记忆页-收下后')
await shot('31-memory-saved')

/* 缺「未回收伏笔」那一段要提示：缺了它，后面几章的主笔就收不到伏笔 */
await evalJs(`window.__mock.reply = ${JSON.stringify(MEMORY_INCOMPLETE)}; true`)
await clickBottom('记下第')
await waitForText('.bottom-bar .btn', '收下这张卡', 40000)
const memoryWarn = await evalJs(`(document.querySelector('.ai-error--soft') || {}).textContent || ''`)
console.log('  缺段提示：', JSON.stringify(memoryWarn))
if (!memoryWarn.includes('未回收伏笔')) problems.push('记忆卡缺「未回收伏笔」时没有提示')
await shot('32-memory-missing-section')

/* ★ 跨环节串联：第 1 章的记忆卡，要真的进到第 5 章主笔的提示词里 */
console.log('\n  串联验证：第 1 章的记忆卡 → 第 5 章主笔的伏笔层')
await evalJs(`window.__mock.reply = ${JSON.stringify('第 5 章 试探\n\n他把名单折好，塞进内兜。')}; true`)
await evalJs(`location.hash = '#/stage/${bookId}/draft'; true`)
await waitForText('.stage-head__name', '主笔创作')
const picked5 = await evalJs(`(() => {
  const item = [...document.querySelectorAll('.list__item')].find((n) => n.textContent.includes('第 5 章'))
  if (!item) return false
  item.click()
  return true
})()`)
console.log('  选到第 5 章了吗 =', picked5)
try {
  await waitForText('.bottom-bar .btn', '让主笔写第 5 章', 10000)
} catch {
  const dump = await evalJs(`JSON.stringify({
    hash: location.hash,
    buttons: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()),
    placeholder: (document.querySelector('.ai-placeholder__title') || {}).textContent || '',
    rows: [...document.querySelectorAll('.list__item .list__title')].map((n) => n.textContent.trim()),
    bar: (document.querySelector('.ai-bar') || {}).textContent || '',
  })`)
  throw new Error('第 5 章没选上：' + dump)
}
await clickBottom('让主笔写第 5 章')
await waitForText('.bottom-bar .btn', '收下这章初稿', 40000)

const chain = JSON.parse(
  await evalJs(`(() => {
    const call = window.__mock.calls[window.__mock.calls.length - 1]
    const all = ((call.body && call.body.messages) || []).map((m) => m.content).join('\\n')
    return JSON.stringify({
      foreshadow: all.includes('第 1 章之后还没收：抽屉里那份不属于他的工牌'),
      recap: all.includes('老周：公司调度主管'),
      hasPlanBlock: all.includes('【本章细纲】'),
    })
  })()`)
)
console.log('  第 5 章请求：', JSON.stringify(chain))
if (!chain.foreshadow) problems.push('★ 第 1 章记忆卡里的伏笔没有进到第 5 章主笔的提示词里')
if (!chain.recap) problems.push('第 1 章记忆卡的人物状态没有进到第 5 章的「前情提要」')
if (!chain.hasPlanBlock) problems.push('第 5 章的请求里没有细纲层')
await shot('33-chain-memory-to-draft')

/* ★ 串联验证（v0.3.13 方案 A）：记忆官写进库的那张卡，细纲这一环也要读得到。
   用**库里真实的数据**装配一次细纲提示词，证明「记忆 → 细纲」这条链是通的。 */
console.log('\n  串联验证：记忆卡 → 细纲的伏笔层')
const chainDetail = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const prompts = await import('/src/lib/prompts.ts')
    const bookId = ${JSON.stringify(bookId)}
    const messages = prompts.buildDetailMessages({
      project: await store.getProject(bookId),
      cards: await store.listCards(bookId),
      plans: await store.listPlans(bookId),
      fromChapter: 7,
      count: 3,
      volumeNo: 1,
    })
    const all = messages.map((m) => m.content).join('\\n')
    return JSON.stringify({
      hasBlock: all.includes('【未回收伏笔】'),
      carries: all.includes('第 1 章之后还没收：抽屉里那份不属于他的工牌'),
      hasRecentPlans: all.includes('【前面几章的细纲】'),
    })
  })()`)
)
console.log('  细纲提示词：', JSON.stringify(chainDetail))
if (!chainDetail.hasBlock) problems.push('★ 细纲的提示词里没有「未回收伏笔」这一段')
if (!chainDetail.carries) problems.push('★ 第 1 章记忆卡里的伏笔没有进到细纲的提示词里')
if (!chainDetail.hasRecentPlans) problems.push('细纲的提示词里没有「前面几章的细纲」')

/* ---------------------------------------------------------- 退回重写 */

console.log('\n【11】退回重写（附一句话意见）')

const FEEDBACK = '主角太圣人，第二段把他写得自私一点'

await evalJs(`(() => {
  window.__mock.mode = 'sse'
  window.__mock.stallAfter = -1
  window.__mock.reply = ${JSON.stringify(OUTLINE_REPLY)}
  return true
})()`)
await evalJs(`location.hash = '#/stage/${bookId}/outline'; true`)
await waitForText('.stage-head__name', '全书大纲')
/* 第【6】节故意留了一份「跑完但没点收下」的大纲。v0.3.10 起，这种没落库的成果
   进页面会正确地还原成审核态（按钮是「重跑」），而不是被当成没做过（按钮是「重新生成」）。
   两种都得能点着「再跑一遍」，所以按页面上实际出现的按钮来。 */
const rerunLabel = await evalJs(`(() => {
  const texts = [...document.querySelectorAll('.bottom-bar .btn')].map((n) => (n.textContent || '').trim())
  return texts.find((t) => t.includes('重新生成')) || texts.find((t) => t.includes('重跑')) || ''
})()`)
console.log('  再跑一遍用的按钮：', JSON.stringify(rerunLabel))
await clickBottom(rerunLabel || '重新生成')
await waitForText('.bottom-bar .btn', '收下这份大纲', 40000)

/* 审核态下要摆出「写一句哪里要改」 */
const feedbackUi = JSON.parse(
  await evalJs(`JSON.stringify({
    hasInput: !!document.querySelector('.feedback__input'),
    hasButton: !!document.querySelector('.feedback .btn'),
    hint: (document.querySelector('.feedback__hint') || {}).textContent || '',
  })`)
)
console.log('  意见栏：', JSON.stringify(feedbackUi))
if (!feedbackUi.hasInput || !feedbackUi.hasButton) problems.push('审核态没有「退回重写」的输入框')
await shot('34-feedback-row')

/* 空着点：只该提示一句，不能白跑一次（白跑就是白花额度） */
const before = await callCount()
await evalJs(`document.querySelector('.feedback .btn').click(); true`)
await sleep(700)
const toastText = await evalJs(`(document.querySelector('.toast') || {}).textContent || ''`)
const afterEmpty = await callCount()
console.log('  空着点：', JSON.stringify({ toast: toastText, requests: afterEmpty - before }))
if (afterEmpty !== before) problems.push('意见空着点「退回重写」不该真的重跑')
if (!toastText.includes('写一句')) problems.push('意见空着点「退回重写」没有提示：' + toastText)

/* 写了意见再点：这一句必须进到提示词里 */
await evalJs(`window.__setValue(document.querySelector('.feedback__input'), ${JSON.stringify(FEEDBACK)}); true`)
await sleep(250)
await evalJs(`document.querySelector('.feedback .btn').click(); true`)
await waitForCalls(before + 1)
await waitForText('.bottom-bar .btn', '收下这份大纲', 40000)

const sentFeedback = await lastRequestText()
const feedbackSent = JSON.parse(
  await evalJs(`JSON.stringify({
    input: document.querySelector('.feedback__input') ? document.querySelector('.feedback__input').value : 'x',
    stillReview: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()),
  })`)
)
console.log(
  '  意见进去了：',
  JSON.stringify({
    hasBlock: sentFeedback.includes('【上一次哪里不行，这一遍必须改】'),
    hasText: sentFeedback.includes(FEEDBACK),
    hasRework: sentFeedback.includes('这是返工'),
    inputCleared: feedbackSent.input === '',
    buttons: feedbackSent.stillReview,
  })
)
if (!sentFeedback.includes('【上一次哪里不行，这一遍必须改】')) {
  problems.push('★ 退回重写：提示词里没有那一句意见的段落')
}
if (!sentFeedback.includes(FEEDBACK)) problems.push('★ 退回重写：领导写的那句话没进提示词')
if (!sentFeedback.includes('这是返工')) problems.push('退回重写：没告诉 AI「这是返工，别从头重写」')
if (feedbackSent.input !== '') problems.push('退回重写之后输入框没有清空')
await shot('35-feedback-sent')

/* 重跑（不带意见）不该多出那一段——不然「重跑」和「退回重写」就没区别了 */
const beforePlain = await callCount()
await clickBottom('重跑')
await waitForCalls(beforePlain + 1)
await waitForText('.bottom-bar .btn', '收下这份大纲', 40000)
const plainText = await lastRequestText()
console.log('  光点重跑：', JSON.stringify({ hasFeedbackBlock: plainText.includes('【上一次哪里不行') }))
if (plainText.includes('【上一次哪里不行')) problems.push('光点「重跑」不该带上上一句意见')

/* ---------------------------------------------------------- 全自动一路跑 */

/* ---------------------------------------------------------- 一路跑 */
/* ---------------------------------------------------------- 一路跑 */

console.log('\n【12】一路跑（调度器 + 细开关 + 审核点 + 安全阀 + 暂停）')

/* 先看调度器算出来的下一步对不对 */
const planned = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const mod = await import('/src/lib/scheduler.ts')
    const project = await store.getProject(${JSON.stringify(bookId)})
    const task = await mod.nextTask(${JSON.stringify(bookId)})
    return JSON.stringify({ task, total: project.brief.totalChapters, review: project.review, auto: project.auto })
  })()`)
)
console.log('  调度器算的下一步：', JSON.stringify(planned.task))
if (!planned.task) problems.push('调度器没算出下一步（这本书应当还没写完）')

/* 书页上要有「一路跑下去」，而且「继续写」还得是第一个按钮（写作页入口不能被挤掉） */
await evalJs(`location.hash = '#/book/${bookId}'; true`)
await waitFor('.pipeline')
const bookBar = await evalJs(
  `[...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim())`
)
const switches = JSON.parse(
  await evalJs(`JSON.stringify({
    rows: [...document.querySelectorAll('.rev-switch')].length,
    on: [...document.querySelectorAll('.rev-switch--on')].length,
    autoFirst: !!document.querySelector('.switch'),
  })`)
)
console.log('  书页底栏：', JSON.stringify(bookBar))
console.log('  细开关：', JSON.stringify(switches))
if (!bookBar[0].includes('继续写')) problems.push('书页第一个按钮必须还是「继续写」，别把写作入口挤掉')
if (!bookBar.some((b) => b.includes('一路跑'))) problems.push('书页上没有「一路跑下去」')
if (switches.rows !== 5) problems.push(`细分审核开关应当有 5 个，实际 ${switches.rows}`)
if (!switches.autoFirst) problems.push('「全自动」那个总开关不见了')
await checkOverflow('书页-一路跑')
await shot('36-book-auto')

/* 拨一个细开关，看它真落库 */
const flipReview = (label) =>
  evalJs(`(() => {
    const row = [...document.querySelectorAll('.list__item')]
      .find((n) => (n.textContent || '').includes(${JSON.stringify(label)}))
    if (!row) throw new Error('书页上没有「' + ${JSON.stringify(label)} + '」这一行')
    row.click()
    return true
  })()`)
await flipReview('连续性记忆')
await sleep(800)
const flipped = await evalJs(`(async () => {
  const store = await import('/src/lib/store.ts')
  const project = await store.getProject(${JSON.stringify(bookId)})
  return String(project.review.memory)
})()`)
console.log('  拨了「连续性记忆」之后 memory =', flipped)
if (flipped !== 'true') problems.push('细分审核开关拨了没落库')
await flipReview('连续性记忆')
await sleep(700)

/** 书页上说「一路跑下去」的那个按钮（停过一次之后就变成「再跑一次」） */
const clickBookRun = () =>
  evalJs(`(() => {
    const node = [...document.querySelectorAll('.bottom-bar .btn')]
      .find((n) => /一路跑|再跑一次/.test(n.textContent || ''))
    if (!node) throw new Error('书页底部没有「一路跑下去」这个按钮')
    node.click()
    return true
  })()`)

const autoState = () =>
  evalJs(`(async () => {
    const autoRun = await import('/src/lib/autoRun.ts')
    return JSON.stringify(autoRun.getAutoRun())
  })()`).then((t) => JSON.parse(t))

/**
 * 等一路跑进入某个状态。
 * ⚠️ 不要用「睡固定毫秒」估——假网关快慢一变，断言就会在错误的时刻取样，
 * 报出来的却是「功能坏了」（这一节第一版就是这么假失败过）。
 */
async function waitForAuto(pred, label, timeout = 120000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const state = await autoState()
    if (pred(state)) return state
    if (Date.now() > deadline) {
      throw new Error(`等不到一路跑「${label}」（现在 ${JSON.stringify(state)}）`)
    }
    await sleep(400)
  }
}

/**
 * 等一路跑给出一个**新的**收尾说明。
 *
 * ⚠️ 两个坑都踩过：
 * 1. 不能只等「不 active」——`startRun()` 里先 `clearAutoRun()` 再算下一步，
 *    中间那一下状态是空的，会当场命中。
 * 2. 也没法等「先 active 再停」——假网关很快时，它在你第一次取样之前
 *    就已经跑完并停下了，中间那一瞬间根本抓不到。
 * 所以：等「有一条跟刚才不一样的非空说明」，这才是真的收尾。
 */
async function waitForStop(label, timeout = 300000) {
  const before = (await autoState()).note
  const state = await waitForAuto(
    (st) => !st.active && st.note !== before && st.note !== '',
    label,
    timeout
  )
  return state
}

const chapterStats = () =>
  evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const chapters = await store.listChaptersInOrder(${JSON.stringify(bookId)})
    const plans = await store.listPlans(${JSON.stringify(bookId)})
    return JSON.stringify({
      drafts: chapters.filter((c) => (c.draft || '').trim()).length,
      contents: chapters.filter((c) => (c.content || '').trim()).length,
      memories: plans.filter((p) => p.memory.trim()).length,
      chapters: chapters.length,
    })
  })()`).then((t) => JSON.parse(t))

const statsBefore = await chapterStats()
console.log('  起跑前：', JSON.stringify(statsBefore))

/* ★ 第一步：假网关慢一点，好让我们看真切它是怎么自己往前跑的 */
const firstStage = planned.task ? planned.task.stage : 'memory'
const firstNo = planned.task ? planned.task.chapterNo : 0

/* 记忆卡故意写长一点：这一环的回复越短，跑得越快，就来不及看见中间那一瞬间 */
const longCard = `## 本章发生了什么
林砚拿到了那份名单，发现最后一行是自己的名字。

## 人物状态
- 林砚：在公司总部，手里有名单，开始怀疑老周。

## 未回收伏笔
${Array.from({ length: 40 }, (_, i) => `- 第 ${i + 1} 章埋的那条线索还没回收，等着后面收`).join('\n')}`

const longChapter = (no) =>
  `第 ${no} 章 一路跑\n\n${'他把车钥匙攥在手里，指节发白。'.repeat(140)}`

await evalJs(`(() => {
  window.__mock.mode = 'sse'
  window.__mock.stallAfter = -1
  window.__mock.continuationReply = ''
  window.__mock.delay = 100
  window.__mock.reply = ${JSON.stringify(longCard)}
  return true
})()`)
console.log(`  假网关先按「${firstStage}」这一环来回答（放慢到 100ms/段，好看清过程）`)

const beforeAuto = await callCount()
await clickBookRun()
await sleep(1200)

const started = JSON.parse(
  await evalJs(`JSON.stringify({
    hash: location.hash,
    banner: (document.querySelector('.auto-banner') || {}).textContent || '',
    title: (document.querySelector('.auto-banner__title') || {}).textContent || '',
    paused: !!document.querySelector('.auto-banner .mini'),
  })`)
)
console.log('  起跑：', JSON.stringify(started))
if (!started.banner) problems.push('点了「一路跑下去」之后没有出现一路跑横幅')
if (!started.paused) problems.push('一路跑横幅上没有暂停按钮')
if (firstStage && !String(started.hash).includes('/' + firstStage)) {
  problems.push(`一路跑没跳到调度器算出来的那一环（期望 ${firstStage}，实际 ${started.hash}）`)
}
if (!started.title.includes('一路跑')) problems.push('一路跑横幅没说明这是第几步：' + started.title)
await shot('37-auto-running')

/* 它会自己跑完、自己收下、自己算下一步 */
await waitForCalls(beforeAuto + 1, 60000)
/* 等它收下第一步、走到下一环并停在审核点（或者整个停下） */
const settledState = await waitForAuto(
  (st) => st.steps >= 1 && (st.waiting || !st.active || st.note.includes('两遍都不行')),
  '收下第一步并往前走'
)
await sleep(600)
const stepped = JSON.parse(
  await evalJs(`(async () => {
    const autoRun = await import('/src/lib/autoRun.ts')
    const mod = await import('/src/lib/scheduler.ts')
    const store = await import('/src/lib/store.ts')
    const plans = await store.listPlans(${JSON.stringify(bookId)})
    const chapters = await store.listChaptersInOrder(${JSON.stringify(bookId)})
    return JSON.stringify({
      state: autoRun.getAutoRun(),
      hash: location.hash,
      head: (document.querySelector('.stage-head__name') || {}).textContent || '',
      title: (document.querySelector('.auto-banner__title') || {}).textContent || '',
      next: await mod.nextTask(${JSON.stringify(bookId)}),
      memory2: plans.find((p) => p.chapterNo === 2) ? plans.find((p) => p.chapterNo === 2).memory.length : 0,
      drafts: chapters.filter((c) => (c.draft || '').trim()).length,
      contents: chapters.filter((c) => (c.content || '').trim()).length,
    })
  })()`)
)
console.log('  跑完第一步：', JSON.stringify({ state: settledState, head: stepped.head, memory2: stepped.memory2 }))
if (settledState.steps < 1) problems.push('★ 一路跑没有自己收下并往前推进（steps 还是 0）')
if (!stepped.memory2) problems.push('一路跑没有把第 2 章的记忆卡存下来')
if (stepped.contents !== statsBefore.contents) {
  problems.push(`★ 一路跑里没点过「归档」就不该自己多出正文（起跑前 ${statsBefore.contents} 章，现在 ${stepped.contents} 章）`)
}
await shot('38-auto-stepped')

/* ★ 细开关拦人：下一环（润色）默认是「停下来让我审」，必须停在这儿等，不能自作主张收下 */
console.log('  停下等审核：', JSON.stringify({ state: settledState, title: stepped.title, head: stepped.head }))
if (!settledState.active) problems.push('一路跑不该整个停掉（应当只是停下来等审核）')
if (!settledState.waiting) problems.push('★ 细开关设了要审，却没有停下来等')
if (!stepped.title.includes('点头')) problems.push('停下等审核时横幅标题没说明白：' + stepped.title)
if (!settledState.note.includes('收下')) problems.push('停下等审核时没告诉领导该怎么继续：' + settledState.note)
await shot('39-auto-waiting-review')

/* ★ 停在审核点的时候刷新页面。
   （手机切应用 / 息屏 / 系统回收页面，都会走这条路。）
   刷新之后必须**接着等**：横幅还在、还是「到你点头了」、步数不倒退、
   收下按钮和刚跑好的内容都在。否则领导一刷新就白跑一场。 */
const beforeReloadAuto = await autoState()
const beforeReloadHash = await evalJs('location.hash')
await reloadPage('.auto-banner')
const afterReload = JSON.parse(
  await evalJs(`JSON.stringify({
    hash: location.hash,
    title: (document.querySelector('.auto-banner__title') || {}).textContent || '',
    banner: (document.querySelector('.auto-banner') || {}).textContent || '',
    paused: !!document.querySelector('.auto-banner .mini'),
    primary: (document.querySelector('.bottom-bar .btn--primary') || {}).textContent || '',
    body: (document.querySelector('.block-card__area') || {}).value || '',
    stream: [...document.querySelectorAll('.ai-stream')].map((n) => n.textContent || '').join(''),
  })`)
)
const afterReloadAuto = await autoState()
console.log(
  '  审核点刷新之后：',
  JSON.stringify({ auto: afterReloadAuto, hash: afterReload.hash, primary: afterReload.primary })
)
if (!afterReloadAuto.active || !afterReloadAuto.waiting) {
  problems.push('★ 停在审核点时刷新页面，一路跑就丢了：' + JSON.stringify(afterReloadAuto))
}
if (afterReloadAuto.steps !== beforeReloadAuto.steps) {
  problems.push(`刷新之后步数倒退了（刷新前 ${beforeReloadAuto.steps}，刷新后 ${afterReloadAuto.steps}）`)
}
if (
  afterReloadAuto.stage !== beforeReloadAuto.stage ||
  afterReloadAuto.chapterNo !== beforeReloadAuto.chapterNo
) {
  problems.push('刷新之后一路跑不知道自己停在哪儿了：' + JSON.stringify(afterReloadAuto))
}
if (afterReload.hash !== beforeReloadHash) {
  problems.push(`刷新之后跳到别处去了（${beforeReloadHash} → ${afterReload.hash}）`)
}
if (!afterReload.title.includes('点头')) problems.push('刷新之后横幅不再说「等你点头」了：' + afterReload.title)
if (!afterReload.paused) problems.push('刷新之后横幅上的暂停按钮没了')
if (!/收下|归档/.test(afterReload.primary)) {
  problems.push('★ 刷新之后「收下」按钮没了，刚跑好的东西收不了，等于白跑（现在写着「' + afterReload.primary + '」）')
}
if (!(afterReload.body.trim() || afterReload.stream.trim())) {
  problems.push('★ 刷新之后刚跑好的内容不见了')
}
await checkOverflow('环节页-审核点刷新')
await shot('39b-auto-after-reload')

/* ★ 暂停：按了就得马上停 */
await evalJs(`(() => {
  const node = document.querySelector('.auto-banner .mini')
  if (node) node.click()
  return true
})()`)
await sleep(700)
const autoPaused = await autoState()
console.log('  暂停后：', JSON.stringify(autoPaused))
if (autoPaused.active) problems.push('★ 按了暂停没有真的停下来')
if (!autoPaused.note.includes('暂停')) problems.push('暂停之后没有说明白')

/* ★ 安全阀：连着两遍不合格，必须停下报告，而不是把垃圾当成品收下 */
console.log('\n  安全阀：让 AI 交两遍空稿')

/* 先把「润色」那一环的细开关关掉——它开着的话会先停在审核点，根本轮不到安全阀 */
await evalJs(`location.hash = '#/book/${bookId}'; true`)
await waitFor('.pipeline')
await flipReview('润色归档')
await sleep(800)
const polishReviewOff = await evalJs(`(async () => {
  const store = await import('/src/lib/store.ts')
  const project = await store.getProject(${JSON.stringify(bookId)})
  return String(project.review.polish)
})()`)
console.log('  润色那一环还审不审 =', polishReviewOff)
if (polishReviewOff !== 'false') problems.push('书页上关掉「润色归档」的细开关没生效')

await evalJs(`(() => {
  window.__mock.delay = 0
  window.__mock.reply = '没用。'
  return true
})()`)
const beforeValve = await callCount()
await clickBookRun()
const valvedState = await waitForStop('安全阀停下')
await sleep(500)

const valved = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const chapters = await store.listChaptersInOrder(${JSON.stringify(bookId)})
    return JSON.stringify({
      banner: (document.querySelector('.auto-banner') || {}).textContent || '',
      contents: chapters.filter((c) => (c.content || '').trim()).length,
    })
  })()`)
)
const valveCalls = (await callCount()) - beforeValve
console.log('  安全阀结果：', JSON.stringify({ state: valvedState, calls: valveCalls, contents: valved.contents }))
console.log('  书页上写的：', JSON.stringify(valved.banner))
if (valvedState.active) problems.push('★ 安全阀没有把一路跑停下来')
if (!valvedState.note.includes('两遍都不行')) {
  problems.push('★ 安全阀没讲清「自动重来一次还是不行」：' + valvedState.note)
}
/*
  ⚠️ 请求数只断言「至少 2 次」（重来过）。不写死 2：
  润色那一环自己还有一层字数兜底（拍板第 4 条），所以它一遍就是 2 次请求，
  两层叠起来最多会看到 4 次。真要卡死次数得在下游拦，那是另一件事。
*/
if (valveCalls < 2) problems.push(`安全阀应当先自动重来一次，实际只发了 ${valveCalls} 次请求`)
if (valved.contents !== statsBefore.contents) {
  problems.push(`★ 安全阀停下时不该把空稿当成品收下（正文应当仍是 ${statsBefore.contents} 章，实际 ${valved.contents}）`)
}
if (!valved.banner.includes('停住了')) problems.push('书页上没有把停下原因写给领导看')
await checkOverflow('书页-安全阀停下')
await shot('40-auto-safety-valve')

/* ★★ 一路跑到底：把细开关全关掉，让它自己从第 2 章一路写到第 6 章 */
console.log('\n  ★ 一路跑到底（把审核点全关掉，看它能不能自己写完这一本）')
await evalJs(`location.hash = '#/book/${bookId}'; true`)
await waitFor('.pipeline')
await evalJs(`(() => {
  const node = document.querySelector('.switch')
  if (!node) throw new Error('书页上没有「全自动」总开关')
  node.click()
  return true
})()`)
await sleep(900)
const autoOn = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const project = await store.getProject(${JSON.stringify(bookId)})
    return JSON.stringify({ auto: project.auto, review: project.review })
  })()`)
)
console.log('  开了「全自动」之后：', JSON.stringify(autoOn))
if (!autoOn.auto) problems.push('「全自动」总开关拨不动')
if (autoOn.review.polish || autoOn.review.draft || autoOn.review.outline) {
  problems.push('★ 开「全自动」应当把五个细开关一起关掉，实际 ' + JSON.stringify(autoOn.review))
}

/* 假网关这回认得每一环问的是什么，按环节给对应的东西 */
await evalJs(`(() => {
  window.__mock.mode = 'sse'
  window.__mock.stallAfter = -1
  window.__mock.delay = 0
  window.__mock.reply = (body) => {
    const all = ((body && body.messages) || []).map((m) => m.content).join('\\n')
    if (all.includes('压缩成记忆卡')) return ${JSON.stringify(longCard)}
    if (all.includes('润色成可以定稿的正文')) return ${JSON.stringify(longChapter(3))}
    if (all.includes('请为下面这本书写一份全书大纲')) return ${JSON.stringify(OUTLINE_REPLY)}
    if (all.includes('## 本卷规划')) return ${JSON.stringify(DETAIL_REPLY)}
    return ${JSON.stringify(longChapter(3))}
  }
  return true
})()`)

await clickBookRun()

/* 等它自己收工（一本 6 章，慢慢等）。边等边报进度——卡住了要能看出卡在哪一环 */
const noteBeforeRun = (await autoState()).note
let finalState = null
let lastLog = 0
const runDeadline = Date.now() + 420000
for (;;) {
  await sleep(2000)
  const st = await autoState()
  if (!st.active && st.note !== noteBeforeRun && st.note !== '') {
    finalState = st
    break
  }
  if (Date.now() - lastLog > 15000) {
    lastLog = Date.now()
    console.log('    …跑着：', JSON.stringify({ state: st, stats: await chapterStats() }))
  }
  if (Date.now() > runDeadline) {
    finalState = st
    problems.push('★ 一路跑到底卡住了（等了 7 分钟还没收工）：' + JSON.stringify(st))
    break
  }
}
await sleep(800)
const done = await chapterStats()
console.log('  收工：', JSON.stringify(finalState))
console.log('  这一本：', JSON.stringify(done))
console.log('  书页横幅：', await evalJs(`(document.querySelector('.auto-banner') || {}).textContent || ''`))
if (finalState.active) {
  problems.push('★ 一路跑到底没有自己收工（还在跑）')
} else {
  if (!finalState.note.includes('写完')) problems.push('一路跑到底收工时没说明白：' + finalState.note)
  if (finalState.steps < 10) problems.push(`一路跑到底只推进了 ${finalState.steps} 步，太少了`)
  /* 目标章数看任务书，别写死——这一节第一版就写死了 6，而任务书里其实是 12 */
  const want = planned.total
  if (done.chapters !== want) problems.push(`目标 ${want} 章，实际只有 ${done.chapters} 章`)
  if (done.drafts !== want) problems.push(`★ 一路跑到底没有把 ${want} 章初稿都写出来（实际 ${done.drafts}）`)
  if (done.contents !== want) problems.push(`★ 一路跑到底没有把 ${want} 章正文都归档（实际 ${done.contents}）`)
  if (done.memories !== want) problems.push(`★ 一路跑到底没有把 ${want} 章记忆卡都记下（实际 ${done.memories}）`)
}
await checkOverflow('书页-跑完一本')
await shot('41-auto-finished')

/* ★ 一路跑是「这一本」的事：打开别的书，不该顶一条跟它无关的横幅 */
console.log('\n  ★ 换一本书：横幅不该跟过去')
const otherBookId = String(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const book = await store.createBook('隔壁那本')
    return book.id
  })()`)
)
await evalJs(`location.hash = '#/book/' + ${JSON.stringify(otherBookId)}; true`)
await waitFor('.pipeline')
await sleep(700)

const otherBook = JSON.parse(
  await evalJs(`(() => {
    const runBtn = [...document.querySelectorAll('.bottom-bar .btn')]
      .find((n) => /一路跑|再跑一次/.test(n.textContent || ''))
    return JSON.stringify({
      banner: (document.querySelector('.auto-banner') || {}).textContent || '',
      hasBanner: !!document.querySelector('.auto-banner'),
      runEnabled: runBtn ? !runBtn.disabled : null,
    })
  })()`)
)
console.log('  隔壁这本书的书页：', JSON.stringify(otherBook))
if (otherBook.hasBanner) problems.push('★ 别的书上顶了一条跟它无关的一路跑横幅：' + otherBook.banner)
if (otherBook.runEnabled === false) problems.push('★ 别的书在跑不该连累这本书的「一路跑下去」点不动')
await shot('42-auto-other-book')

/* 环节页同理 */
await evalJs(`location.hash = '#/stage/' + ${JSON.stringify(otherBookId)} + '/outline'; true`)
await waitFor('.stage-head')
await sleep(600)
const otherStage = JSON.parse(
  await evalJs(`JSON.stringify({
    head: (document.querySelector('.stage-head__name') || {}).textContent || '',
    hasBanner: !!document.querySelector('.auto-banner'),
  })`)
)
console.log('  隔壁这本书的大纲页：', JSON.stringify(otherStage))
if (!otherStage.head.includes('全书大纲')) problems.push('没打开隔壁那本的大纲页')
if (otherStage.hasBanner) problems.push('★ 别的书的环节页上顶了无关的一路跑横幅')
await shot('43-auto-other-book-stage')

/* 清掉这本临时书，别留在库里 */
await evalJs(`(async () => {
  const store = await import('/src/lib/store.ts')
  await store.deleteBook(${JSON.stringify(otherBookId)})
  return true
})()`)
await evalJs(`location.hash = '#/shelf'; true`)
await sleep(500)

/* ============================================================
   【13】批次闸门：上一批三章没跑完，不许开下一批细纲
   ------------------------------------------------------------
   领导 2026-09-15 反馈：第 1、2 章的记忆没跑，照样能生成第 3 章，
   他问「那我设置这样一个流程有啥用」。这一节盯的就是新加的这道闸门：
   拦得住、说清卡在哪一章缺什么、硬要跳要点两次、**拦住时一个请求都不许发**。
   ============================================================ */

console.log('\n【13】批次闸门（上一批三章没跑完，不许开下一批细纲）')

/* 单独造一本，别动上面那本已经跑完的书 */
const gateBookId = String(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const types = await import('/src/lib/types.ts')
    const book = await store.createBook('闸门试验')
    const project = await store.getProject(book.id)
    await store.saveProject({
      ...project,
      brief: { ...project.brief, totalChapters: 12 },
      outline: '## 一、核心设定\\n闸门试验用的大纲。\\n## 七、伏笔与回收\\n- 抽屉里那份不属于他的工牌',
    })
    /* 第 1–3 章的细纲都在；第 1 章的初稿和定稿也有，**就是没有记忆卡** */
    for (const no of [1, 2, 3]) {
      await store.savePlan({
        id: types.planId(book.id, no),
        bookId: book.id,
        chapterNo: no,
        outline: '第 ' + no + ' 章细纲：时间地点：周一上午。',
        memory: '',
        updatedAt: Date.now(),
      })
    }
    const first = await store.ensureChapterAt(book.id, 1)
    if (first) {
      await store.saveChapterDraft(first.id, '第 1 章初稿。' + '雨声打在玻璃上，他没有回头。'.repeat(20), '第 1 章')
      await store.saveChapterContent(first.id, '第 1 章正文。' + '雨声打在玻璃上，他没有回头。'.repeat(20))
    }
    return book.id
  })()`)
)

await evalJs(`location.hash = '#/stage/' + ${JSON.stringify(gateBookId)} + '/chapter-outline'; true`)
await waitFor('.stage-head')
await sleep(700)

const gated = JSON.parse(
  await evalJs(`JSON.stringify({
    notices: [...document.querySelectorAll('.notice')].map((n) => n.textContent).join(' | '),
    main: [...document.querySelectorAll('.bottom-bar .btn')].map((n) => n.textContent.trim()).join(' | '),
  })`)
)
console.log('  细纲页（上一批没跑完）：', JSON.stringify(gated))
if (!gated.notices.includes('上一批还没跑完')) problems.push('★ 上一批没跑完时，细纲页没有提示')
if (!gated.notices.includes('第 1 章还差')) problems.push('★ 提示没讲清卡在哪一章缺什么：' + gated.notices)
if (!gated.notices.includes('记忆卡')) problems.push('★ 提示没点出缺的是记忆卡：' + gated.notices)
if (!gated.main.includes('生成第 4')) problems.push('★ 细纲页下一批应当从第 4 章起：' + gated.main)
await checkOverflow('细纲页-被闸门拦住')
await shot('44-batch-gate-blocked')

/* 点大按钮 → 必须弹确认框，而且**一个请求都不许发** */
const beforeGate = await callCount()
await clickBottom('生成第')
await sleep(600)
const gateModal = JSON.parse(
  await evalJs(`JSON.stringify({
    title: (document.querySelector('.modal__title') || {}).textContent || '',
    text: (document.querySelector('.modal') || {}).textContent || '',
  })`)
)
console.log('  点「生成下一批」之后：', JSON.stringify(gateModal))
if (!gateModal.title.includes('上一批还没跑完')) problems.push('★ 被闸门拦住时没有弹确认框')
if (!gateModal.text.includes('跳过')) problems.push('★ 确认框里没给「硬要跳过」的出口')
if (!gateModal.text.includes('第 1 章还差')) problems.push('★ 确认框没把卡在哪讲清楚：' + gateModal.text)
if ((await callCount()) !== beforeGate) problems.push('★ 被闸门拦住时不该发请求')
await shot('45-batch-gate-confirm')

/* 点「取消」→ 还是不发请求，确认框要关掉 */
const cancelled = await evalJs(`(() => {
  const node = [...document.querySelectorAll('.modal .btn')].find((n) => (n.textContent || '').includes('取消'))
  if (!node) return false
  node.click()
  return true
})()`)
if (!cancelled) problems.push('★ 被闸门拦住时，确认框上没有「取消」')
await sleep(500)
if ((await callCount()) !== beforeGate) problems.push('★ 在确认框上点「取消」之后不该发请求')
if (await evalJs(`!!document.querySelector('.modal')`)) problems.push('点「取消」之后确认框没关掉')

/* 再来一次，这回点「我知道，跳过」→ 放行，请求真的发出去 */
await evalJs(`(() => {
  window.__mock.mode = 'sse'
  window.__mock.stallAfter = -1
  window.__mock.delay = 0
  window.__mock.reply = () => ${JSON.stringify(DETAIL_REPLY)}
  return true
})()`)
try {
  await clickBottom('生成第')
} catch (error) {
  problems.push('★ 被拦住之后底部按钮不对了：' + error.message)
}
await sleep(500)
const skipped = await evalJs(`(() => {
  const node = [...document.querySelectorAll('.modal .btn')].find((n) => (n.textContent || '').includes('跳过'))
  if (!node) return false
  node.click()
  return true
})()`)
if (!skipped) problems.push('★ 被闸门拦住时，确认框上没有「跳过」（硬要跳的出口）')
try {
  await waitForCalls(beforeGate + 1)
  console.log('  硬要跳过之后：请求数', beforeGate, '→', await callCount())
} catch (error) {
  problems.push('★ 点了「跳过」之后请求没发出去：' + error.message)
}
await sleep(600)
await shot('46-batch-gate-skipped')

/* 收尾：停下，把这本临时书删掉，别留在库里 */
await evalJs(`(() => {
  const node = [...document.querySelectorAll('.bottom-bar .btn')].find((n) => (n.textContent || '').includes('停下'))
  if (node) node.click()
  return true
})()`)
await sleep(500)
await evalJs(`location.hash = '#/shelf'; true`)
await sleep(500)
await evalJs(`(async () => {
  const store = await import('/src/lib/store.ts')
  await store.deleteBook(${JSON.stringify(gateBookId)})
  return true
})()`)

/* ---------------------------------------------------------- 收尾 */

console.log('\n===== 运行时错误 =====')
if (consoleErrors.length === 0) console.log('  无')
else consoleErrors.forEach((e) => console.log('  ' + e))

console.log('\n===== 结论 =====')
if (problems.length === 0 && consoleErrors.length === 0) console.log('  全部通过')
else problems.forEach((p) => console.log('  ✗ ' + p))

console.log('\n截图在', OUT)
cleanup()
spawnSync('pkill', ['-f', 'cdp-profile-moxia-stage'])
process.exit(problems.length > 0 || consoleErrors.length > 0 ? 1 : 0)
