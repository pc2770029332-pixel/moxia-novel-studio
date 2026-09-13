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

const checkOverflow = async (label) => {
  const parsed = JSON.parse(await evalJs(`window.__check(${JSON.stringify(label)})`))
  if (parsed.overflow) problems.push(`${label} 横向溢出（scrollWidth ${parsed.scrollW}）`)
  return parsed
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
    const reply =
      isContinuation && window.__mock.continuationReply
        ? window.__mock.continuationReply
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
await evalJs(`document.querySelector('.bottom-bar .btn--primary').click(); true`)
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

/* 接着跑：要把半截内容带给模型，并且最后能拼成完整的一份 */
await evalJs(`window.__mock.stallAfter = -1; true`)
await clickBottom('接着写')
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
await evalJs(`document.querySelector('.bottom-bar .btn--primary').click(); true`)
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
