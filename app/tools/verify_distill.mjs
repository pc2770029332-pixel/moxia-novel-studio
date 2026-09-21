/**
 * 「参照库（蒸馏）」验收：`npm run verify:distill`
 *
 * 起 vite 开发服务器，注入一个假网关，把「导入别人的书 → 抽出写法 → 审核 → 喂给主笔」
 * 这条路从头到尾跑一遍。**全程不碰真实网关，不花额度。**
 *
 * 十五节：
 *
 *   1. 入口与空态 —— 书架能进参照库，页首必须说清「不进你的书架」
 *   2. 导入 + 分块 —— 纯本地、不调 AI；章标题认得出来，按章切
 *   3. 编码兼容 —— GBK 的 txt 不能读成乱码（国内网文一大半是 GBK）
 *   4. 抽取 + 引用校验 —— ★ 模型编的条目必须被原文核对拦掉，而且要**报出来**
 *   5. 审核页 —— 候选都要点「收下」才算数；D/E 级必须写明「不进提示词」
 *   6. 注入 —— 主笔页显示「这一章会参考哪几段」，提示词里真有【写法参考】
 *   7. 红线 —— D 级（世界观）收下了也进不了提示词；没收下的也不进
 *   8. 容错 —— 单块失败不中断整批，能单独重跑；AI 整合漏编号整批作废
 *   9. 改条目（v0.7.0）—— ★ 亲手改过的条目，重新整理之后必须还在
 *  10. 手动挂靠（v0.7.0）—— ★ 自己挑的必须压过自动匹配，而且也得过红线
 *  11. 别名归并（v0.7.0）—— ★ 合并之后必须能**拆开**，原来的条目要原样回来
 *  12. 出处高亮（v0.7.0）—— ★ 引用句要能在**原文块里**高亮出来，不是只抄一遍
 *  13. 「精」档（v0.7.0）—— ★ 同一块真的抽两遍（调用次数翻倍），不是文案骗人
 *  14. 隔离 / 老备份 / 断点续跑 —— 参照库不碰自己的书；v2 老备份能导；暂停接着跑不重抽
 *  15. 暗色 —— 参照库这一套页面在暗色下也得看得清
 *
 * ⚠️ 三条写这类脚本踩过的坑（照抄本文件时注意）：
 *   · 假网关里 JS 造的 `Response(stream)`，浏览器**不会**替我们处理 abort，
 *     必须自己监听 signal 并 `controller.error()`。
 *   · 引用校验那节不能只断言「编的被丢了」——还得断言**真货留下来了**，
 *     否则把校验写成「全丢」也能过。
 *   · 分块是纯本地计算，所以第 2、3 节**不该产生任何网关调用**，这一点要断言。
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = 9338
const DEV_PORT = 5203
const PROFILE = '/tmp/cdp-profile-moxia-distill'
const OUT = '/tmp/moxia-distill-probe'
const BOOK_FILE = '/tmp/moxia-distill-book.txt'
const GBK_FILE = '/tmp/moxia-distill-gbk.txt'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const problems = []

spawnSync('pkill', ['-f', 'cdp-profile-moxia-distill'])
fs.rmSync(PROFILE, { recursive: true, force: true })
fs.rmSync(OUT, { recursive: true, force: true })
fs.mkdirSync(OUT, { recursive: true })

/* ============================================================
   造一本用来蒸馏的「别人的书」
   ------------------------------------------------------------
   4 章、每章几百字，够切成 4 块。章标题特意写成「第X章 标题」这种最普通的网文写法。
   ⚠️ 章标题里不能出现 。！？；，——`headingOf` 会把带这些标点的行当成正文（那是故意的）。
   ============================================================ */

const CHAPTERS = [
  [
    '第一章 雨夜',
    '雨水顺着屋檐往下淌，老周把伞收起来，靠在门框上。他看了一眼巷口那盏坏了半年的路灯，没说话。',
    '陈默踩着水走过来，鞋底在石板上发出很响的声音。他手里攥着一张旧照片，边角已经磨白了。',
    '「找人。」陈默把照片递过去，「十年前，在这附近拉过货的。」',
    '老周没接。他把手在裤子上蹭了蹭，才慢慢抬眼。',
    '「这地方十年里换过三拨人。」他说，「你找的人，多半不在了。」',
    '雨忽然大了。仓库的铁皮顶被砸得砰砰响，像有人在上面走。',
    '陈默把照片收回来，指尖在照片上那个人的脸上按了一下。他注意到老周的右手一直在抖。',
    '「您认识他。」陈默说。',
    '老周沉默了很久，久到陈默以为他不会再开口。然后老周转身进了仓库，把门留了一道缝。',
  ].join('\n'),
  [
    '第二章 账本',
    '仓库里堆着几十个木箱，上面盖着发黄的帆布。空气里有股潮湿的纸味。',
    '老周从最里面拖出一张桌子，桌上摊着一本硬壳账本，封皮上的字已经看不清了。',
    '「你要找的人叫赵广。」老周说，「他管过这批货，后来把账本换过一次。」',
    '陈默翻开账本。前面几十页是工整的毛笔字，翻到一半，字迹忽然变了。',
    '「换账本那天，你在场？」',
    '「我在门口。」老周说，「他让我看着门。」',
    '陈默把两页并在一起对着灯看。新的那一页底下，隐约透出旧字压出来的印子。',
    '他拿手机拍了下来。老周在旁边看着，喉结动了一下。',
    '「你别拍了。」老周说，「拍了也没用。人会死，纸会烂，就这事不会。」',
    '外面的雨小了。巷口那盏路灯忽然闪了两下，亮了。',
  ].join('\n'),
  [
    '第三章 路灯',
    '灯亮起来的时候，陈默看清了老周的脸。那张脸上有一道很浅的疤，从眉骨一直拉到耳根。',
    '「那盏灯，」陈默说，「是您修的？」',
    '「修不好。」老周说，「线断了，接上就跳闸。我就每天来按一下开关，让它闪一闪。」',
    '「为什么？」',
    '老周没答。他从怀里摸出一包烟，抽出一根，没点。',
    '「那年出事那天，也是下雨。」他说，「巷子里黑，有人跑进来，撞在我身上。我没看清脸。」',
    '「您听见什么了？」',
    '「我听见他喘气。」老周说，「喘得很急，像是跑了一路。」',
    '陈默把那根没点的烟接过来，捏在手里。他忽然明白老周每天来按开关是在等什么。',
    '「您等了十年。」',
    '老周把烟收了回去，转身去关仓库的门。门轴响得很长。',
  ].join('\n'),
  [
    '第四章 半句话',
    '第二天陈默又来了。这次他没带照片，只带了一份复印的账本。',
    '老周坐在门口的矮凳上，看见他，先开的口：「你查到了。」',
    '「赵广没死。」陈默说，「他在南边开了个铺子，用的是他老婆的名字。」',
    '老周点点头，像是早就知道。他把手在膝盖上按了按，站起来。',
    '「那天晚上撞我的人，身上有股樟脑味。」老周说，「赵广的货箱里全是樟脑。」',
    '「所以您一直知道。」',
    '「知道。」老周说，「可我说了没人信。一个看门的，说不过管货的。」',
    '陈默把复印件放在矮凳上。老周看都没看。',
    '「你要问的我都说了。」老周说，「剩下那半句，你自己去问他。」',
    '陈默走出巷子的时候回头看了一眼。老周还坐在那儿，手里捏着那根一直没点的烟。',
  ].join('\n'),
]

/* 每章已经在上面的数组里 join 成整段了，这里只是把它们串成一本书 */
const BOOK_TEXT = CHAPTERS.join('\n\n')
fs.writeFileSync(BOOK_FILE, BOOK_TEXT, 'utf8')

/* GBK 版：内容一样，只换编码。用 python 写，node 没有内置 GBK 编码器。
   ⚠️ 别用 `echo`/`printf` 造，中文会经过 shell 二次转码。 */
const gbkCode = `
import io
data = io.open(${JSON.stringify(BOOK_FILE)}, 'r', encoding='utf-8').read()
io.open(${JSON.stringify(GBK_FILE)}, 'w', encoding='gbk', newline='').write(data)
print('ok')
`
const gbk = spawnSync('python3', ['-c', gbkCode], { encoding: 'utf8' })
if (!gbk.stdout.includes('ok')) {
  console.log('造 GBK 样本失败：', gbk.stderr || gbk.stdout)
  process.exit(1)
}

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
  spawnSync('pkill', ['-f', 'cdp-profile-moxia-distill'])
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

/** 等到某个表达式为真（跑批是异步的，只能轮询） */
async function waitUntil(expression, timeoutMs = 30000, step = 300) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await evalJs(expression)) return true
    await sleep(step)
  }
  return false
}

const HELPERS = `
window.__byText = (selector, text) =>
  [...document.querySelectorAll(selector)].find((n) => (n.textContent || '').trim() === text) || null
window.__byIncludes = (selector, text) =>
  [...document.querySelectorAll(selector)].find((n) => (n.textContent || '').includes(text)) || null
window.__setValue = (el, value) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
  setter.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}
window.__pageText = () => (document.querySelector('.page') || document.body).textContent || ''
/* ⚠️ 别用 \\S+ —— textContent 会把同一行后面的说明也粘上来（「utf-8整本书都是标准的」）。
   编码名只可能是字母数字和连字符。 */
window.__encoding = () => ((/认出来的编码：([A-Za-z0-9-]+)/.exec(window.__pageText()) || [])[1] || '')
/* 底部操作条上按文字找按钮并点它（按钮文案里带数字，不能写死） */
window.__clickBar = (text) => {
  const btn = [...document.querySelectorAll('.bottom-bar .btn')].find((n) =>
    (n.textContent || '').includes(text)
  )
  if (!btn) return false
  btn.click()
  return true
}
true
`

/** 往文件选择框里塞一个真文件（CDP 原生能力，比 DataTransfer 可靠） */
async function pickFile(filePath) {
  const found = await send('Runtime.evaluate', {
    expression: `document.querySelector('input[type=file]')`,
    returnByValue: false,
  })
  const objectId = found.result?.objectId
  if (!objectId) throw new Error('页面上找不到文件选择框')
  await send('DOM.setFileInputFiles', { files: [filePath], objectId })
}

async function goto(hash, settle = 2200) {
  await send('Page.navigate', { url: `http://127.0.0.1:${DEV_PORT}/${hash}` })
  await sleep(400)
  await send('Page.reload')
  await sleep(settle)
  await evalJs(HELPERS)
}

/* ============================================================
   假网关
   ------------------------------------------------------------
   只拦 mock.local。按 system 提示分四路：
     · 抽取（你是一个小说结构分析员。你的活儿是…）
     · AI 整合（你是一个小说资料整理员。…）
     · 结构提炼（…把情节抽象成结构）
     · 主笔（你是一位中文小说主笔。…）
   ★ 抽取那一路会**从提示词里的原文里真的抠一段出来当引用**，
     再掺三条编的。这样「引用校验」才是在验真东西，而不是验我写的假数据。
   ============================================================ */

const MOCK = `
(() => {
  window.__mock = {
    /** 带 response_format 的请求一律报 400（模拟「网关不认 JSON 模式」） */
    rejectJsonMode: true,
    /** 'dropIndex' 时故意漏掉 0 号编号（验「漏编号整批作废」的保险丝） */
    mergeMode: 'dropIndex',
    /** 这些标记的块一律返回 500（验「单块失败不中断整批」） */
    failMarkers: [],
    /** 抽取放慢（验「暂停 → 接着跑」时要留出按暂停的窗口） */
    slowExtract: false,
    calls: [],
  }

  const realFetch = window.fetch.bind(window)

  const sse = (text, signal, slow) => {
    const enc = new TextEncoder()
    const pieces = text.match(/[\\s\\S]{1,200}/g) || []
    let closed = false
    let ref = null
    const stream = new ReadableStream({
      async start(controller) {
        ref = controller
        /* 慢档：先停一下再开始吐字。验「暂停 → 接着跑」时要留出按暂停的窗口 */
        if (slow) await new Promise((r) => setTimeout(r, 900))
        const push = (line) => {
          if (closed) return false
          try { controller.enqueue(enc.encode(line)); return true } catch { closed = true; return false }
        }
        for (const piece of pieces) {
          if (closed) return
          if (!push('data: ' + JSON.stringify({ choices: [{ delta: { content: piece } }] }) + '\\n\\n')) return
          await new Promise((r) => setTimeout(r, slow ? 130 : 4))
        }
        push('data: [DONE]\\n\\n')
        try { controller.close() } catch { /* 已经关了 */ }
      },
      cancel() { closed = true },
    })
    /* ⚠️ JS 造的 Response 不属于任何连接，浏览器不会替我们断 —— 自己接 abort */
    if (signal) {
      const abortBody = () => {
        closed = true
        try { ref && ref.error(new DOMException('The user aborted a request.', 'AbortError')) } catch { /* 已关 */ }
      }
      if (signal.aborted) abortBody()
      else signal.addEventListener('abort', abortBody)
    }
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }

  /* 从抽取提示词里把原文抠出来，再从中取一段真引用 */
  const realQuotes = (user) => {
    const m = /<<<原文开始\\n([\\s\\S]*?)\\n原文结束>>>/.exec(user)
    const flat = (m ? m[1] : '').replace(/\\s+/g, '')
    const cut = (a, b) => flat.slice(a, b) || flat.slice(0, Math.min(24, flat.length)) || '雨'
    return { flat, cut }
  }

  const extractReply = (user) => {
    const { flat, cut } = realQuotes(user)
    const marker = (/位置标记：(.+?)。/.exec(user) || [])[1] || '这一块'
    return {
      /* 4 条真的 + 1 条编的（王麻子）。编的那条必须被引用校验拦掉 */
      characters: [
        { name: '老周', role: '城西仓库的看门人', traits: ['话少', '记性好'], deeds: ['雨夜里守着仓库，把门留了一道缝'], quote: cut(10, 40) },
        { name: '陈默', role: '来查十年前旧案的年轻人', traits: ['认死理'], deeds: ['冒着雨找到仓库，把账本拍了下来'], quote: cut(60, 90) },
        { name: '赵广', role: '十年前管过这批货的人', traits: ['圆滑'], deeds: ['把账本换过一次，后来在南边开了铺子'], quote: cut(120, 150) },
        { name: '孙姐', role: '巷口小卖部的老板娘', traits: ['嘴碎', '心软'], deeds: ['给陈默指了仓库的方向'], quote: cut(180, 210) },
        { name: '王麻子', role: '这一段里其实没有这个人', traits: [], deeds: [], quote: '这个名字和这句话原文里都找不到' },
      ],
      world: [
        { item: '城西仓库', kind: '地点', quote: cut(220, 250) },
        { item: '天河会', kind: '势力', quote: '这个势力是模型凭空想出来的' },
      ],
      scenes: [
        {
          sceneType: '对峙',
          func: '反转揭示',
          situation: '雨夜仓库里，老周和陈默对峙',
          excerpt: flat.slice(0, Math.min(320, flat.length)),
          craft: '前半段让老周一直占上风，最后反转只用三句话就收，读者来不及反应。',
        },
        {
          sceneType: '对峙',
          func: '埋钩子',
          situation: '模型编出来的场面',
          excerpt: '这一整段原文里都不存在，是模型自己编的，专门用来验引用校验有没有拦住它。',
          craft: '编的。',
        },
      ],
      causals: [
        {
          situation: '陈默带着旧照片找上门',
          behavior: '老周把伞收起来靠在门框上，没有请他进去',
          why: '他认出了照片上的人，想先拖一拖',
          consequence: '陈默看出他在拖，反而更确定',
          quote: cut(260, 290),
        },
      ],
      /* 每块的 summary 都不一样 —— 一样的话会被合并成一条，结构提炼就凑不够 3 条 */
      events: [
        { summary: '〔' + marker + '〕里陈默摸到了旧案的边', characters: ['陈默', '老周'], quote: cut(300, 330) },
      ],
    }
  }

  const mergeReply = (user) => {
    const total = Number((/共 (\\d+) 条/.exec(user) || [])[1] || 0)
    const groups = []
    for (let i = 0; i < total; i += 1) {
      /* ★ 故意从 1 开始，漏掉 0 号 —— 验「漏编号整批作废」 */
      if (window.__mock.mergeMode === 'dropIndex' && i === 0) continue
      groups.push({ keep: i, merge: [] })
    }
    return JSON.stringify({ groups })
  }

  const structureReply = () =>
    JSON.stringify({
      structures: [
        {
          title: '把反转压到最后三句',
          body: '先让守口如瓶的一方一直占上风，把读者的注意力压在「他到底知道什么」上；最后用三句对白把真相放出来，不做解释，直接收在动作上。',
          craft: '章末想留力气就用这个：反转不放中间，放最后，且不超过三句。',
        },
      ],
    })

  window.fetch = (url, init) => {
    const target = String(url)
    if (!target.includes('mock.local')) return realFetch(url, init)

    let body = null
    try { body = JSON.parse(String(init && init.body)) } catch { /* 忽略 */ }
    const messages = (body && body.messages) || []
    const system = (messages[0] && messages[0].content) || ''
    const user = messages.map((m) => m.content || '').join('\\n')
    const marker = (/位置标记：(.+?)。/.exec(user) || [])[1] || ''
    window.__mock.calls.push({ system, user, marker, jsonMode: Boolean(body && body.response_format) })

    /* 网关不认 response_format：带它的请求直接 400，逼客户端去掉再试 */
    if (window.__mock.rejectJsonMode && body && body.response_format) {
      return Promise.resolve(new Response(
        JSON.stringify({ error: { message: 'response_format is not supported by this gateway' } }),
        { status: 400, headers: { 'content-type': 'application/json' } }
      ))
    }

    /* 指定的块整块失败（验单块失败不中断整批） */
    if (marker && window.__mock.failMarkers.includes(marker)) {
      return Promise.resolve(new Response('upstream exploded', { status: 500 }))
    }

    let reply
    if (system.includes('小说结构分析员。你的活儿是')) reply = JSON.stringify(extractReply(user))
    else if (system.includes('小说资料整理员')) reply = mergeReply(user)
    else if (system.includes('把情节抽象成结构')) reply = structureReply()
    else if (system.includes('中文小说主笔')) {
      reply = '## 第 1 章 雨夜\\n\\n雨还在下。陈默站在仓库门口，没有进去。'
    } else reply = '好的。'

    return Promise.resolve(sse(reply, init && init.signal, window.__mock.slowExtract && system.includes('小说结构分析员。你的活儿是')))
  }
})()
true
`

await send('Page.enable')
await send('DOM.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', {
  width: 390,
  height: 844,
  deviceScaleFactor: 3,
  mobile: true,
})
await send('Emulation.setEmulatedMedia', {
  media: '',
  features: [{ name: 'prefers-color-scheme', value: 'light' }],
})
await send('Emulation.setAutoDarkModeOverride', { enabled: false })
await send('Page.addScriptToEvaluateOnNewDocument', { source: MOCK })

const BASE = `http://127.0.0.1:${DEV_PORT}/`

await send('Page.navigate', { url: BASE })
await sleep(2500)
await evalJs(HELPERS)

/* ============================================================
   准备：清库 + 配假网关 + 造一本「自己的书」（带大纲和一章细纲）
   ------------------------------------------------------------
   为什么要造书：第 6 节要验「主笔真的把参照喂进去了」，那得有一个能跑主笔的书。
   细纲里故意写进「对峙」「反转揭示」，好让参照库里的场景范文对得上（打分 > 0）。
   ============================================================ */

const bookId = await evalJs(`(async () => {
  const store = await import('/src/lib/store.ts')
  const aiConfig = await import('/src/lib/aiConfig.ts')
  await store.clearAllData()
  aiConfig.updateAiConfig({
    baseUrl: 'https://mock.local/v1',
    apiKey: 'sk-test',
    defaultModel: 'mock-model',
  })
  const book = await store.createBook('雨夜档案')
  const project = await store.getProject(book.id)
  project.outline = '全书大纲：陈默追查十年前城西仓库的一桩旧案，唯一的线索来自从不把话说完的老看门人老周。'
  await store.saveProject(project)
  await store.savePlan({
    id: 'plan-' + book.id + '-1',
    bookId: book.id,
    chapterNo: 1,
    outline: '第 1 章：陈默在雨夜去城西仓库找老周，两人对峙；老周一直占上风，最后反转揭示真相。',
    memory: '',
    updatedAt: Date.now(),
  })
  return book.id
})()`)
console.log('自己的书建好了：', bookId)

/* ★ 第【14】节要用：参照库跑完全程，自己的书不能多一行（1.1「不灌进新书」的硬验证） */
const baseCounts = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    return JSON.stringify({
      books: (await store.listBooks()).length,
      volumes: (await store.listVolumes(${JSON.stringify(bookId)})).length,
      cards: (await store.listCards(${JSON.stringify(bookId)})).length,
      chapters: (await store.listChaptersInOrder(${JSON.stringify(bookId)})).length,
      plans: (await store.listPlans(${JSON.stringify(bookId)})).length,
    })
  })()`)
)
console.log('参照库开跑前，自己的书：', JSON.stringify(baseCounts))

await goto('#/shelf')

/* ============================================================ 【1】入口与空态 */

console.log('\n【1】入口与空态')

const entry = await evalJs(`!!document.querySelector('[aria-label="参照库"]')`)
if (!entry) problems.push('书架顶栏没有「参照库」入口')
await evalJs(`document.querySelector('[aria-label="参照库"]').click(); true`)
await sleep(1200)
await evalJs(HELPERS)

const hash = await evalJs('location.hash')
console.log('  点「参照库」→', hash)
if (hash !== '#/library') problems.push('「参照库」入口没进参照库：' + hash)

const lib = JSON.parse(
  await evalJs(`JSON.stringify({
    text: window.__pageText(),
    empty: (document.querySelector('.empty__title') || {}).textContent || '',
    importBtn: !!window.__byIncludes('.bottom-bar .btn', '导入一本书'),
    bookCount: document.querySelectorAll('.list__item').length,
  })`)
)
console.log('  空态：', JSON.stringify({ empty: lib.empty, importBtn: lib.importBtn }))
if (!lib.text.includes('不会进你的书架')) problems.push('参照库页首没说清「导进来的书不进你的书架」')
if (!lib.text.includes('借怎么写是学习')) problems.push('参照库页首没有「借怎么写是学习，借写了什么就是抄」这句')
if (!lib.empty.includes('还没有参照库')) problems.push('空态文案不对：' + lib.empty)
if (!lib.importBtn) problems.push('空态下没有「导入一本书」按钮')
await check('参照库-空态')
await shot('01-library-empty')

/* ============================================================ 【2】导入 + 分块 */

console.log('\n【2】导入 + 分块（纯本地，不该调 AI）')

await evalJs(`window.__clickBar('导入一本书')`)
await sleep(1200)
await evalJs(HELPERS)
const importHash = await evalJs('location.hash')
if (importHash !== '#/library/import') problems.push('「导入一本书」没进导入页：' + importHash)

await pickFile(BOOK_FILE)
await sleep(1800)
await evalJs(HELPERS)

const imported = JSON.parse(
  await evalJs(`JSON.stringify({
    text: window.__pageText(),
    encoding: window.__encoding(),
    preview: (document.querySelectorAll('.row__hint')[1] || {}).textContent || '',
    title: (document.querySelector('.list .input') || {}).value || '',
    startBtn: (document.querySelector('.bottom-bar .btn') || {}).textContent || '',
    calls: window.__mock.calls.length,
  })`)
)
console.log('  导入结果：', JSON.stringify({ encoding: imported.encoding, title: imported.title, startBtn: imported.startBtn }))
if (!imported.encoding) problems.push('没显示认出来的编码')
/* 预览取的是书中间那一段，不是开头 —— 只验「有字、不是乱码」 */
if (!imported.preview.trim()) problems.push('预览是空的')
if (/锟斤拷|ï¿½|\uFFFD/.test(imported.preview)) problems.push('UTF-8 的文件读出来就是乱码')
if (!imported.title.includes('雨夜')) problems.push('书名没从文件名/正文里猜出来：' + imported.title)
if (!imported.text.includes('切了 4 块')) problems.push('没有按章切成 4 块：' + imported.text.slice(0, 200))
if (!imported.text.includes('按章切')) problems.push('没说明是按章切还是按字数切')
if (!imported.text.includes('第一章 雨夜')) problems.push('没显示认出来的章标题')
if (!imported.startBtn.includes('开始蒸馏')) problems.push('没有「开始蒸馏」按钮：' + imported.startBtn)
/* ★ 分块是纯本地计算 —— 这一步一次 AI 都不该调 */
if (imported.calls !== 0) problems.push(`导入分块阶段不该调 AI，实际调了 ${imported.calls} 次`)
await check('导入页')
await shot('02-import-split')

/* ============================================================ 【3】GBK 编码 */

console.log('\n【3】GBK 的 txt 不能读成乱码')

/*
 * ⚠️ 预览取的是**书的中间那一段**（`previewOf` 故意不取开头 ——
 * 开头常常是书名页和简介，看不出编码对不对）。所以断言不能写
 * 「预览里有开头那句」，只能拿**两种编码读出来的预览互相比**。
 */
const PREVIEW = `(document.querySelectorAll('.row__hint')[1] || {}).textContent || ''`
const MOJIBAKE = /锟斤拷|ï¿½|\uFFFD/

await pickFile(GBK_FILE)
await sleep(1800)
await evalJs(HELPERS)

const gbkRead = JSON.parse(
  await evalJs(`JSON.stringify({
    encoding: window.__encoding(),
    preview: ${PREVIEW},
    calls: window.__mock.calls.length,
  })`)
)
console.log('  认出来的编码：', gbkRead.encoding, '预览：', JSON.stringify(gbkRead.preview.slice(0, 24)))
if (gbkRead.encoding !== 'gbk') problems.push('GBK 的文件没认出来，认成了：' + gbkRead.encoding)
if (MOJIBAKE.test(gbkRead.preview)) problems.push('GBK 文件读出来是乱码')
if (!gbkRead.preview.trim()) problems.push('GBK 文件没读出正文')
/* ★ 关键断言：两种编码读出来的必须是**同一段文字**。
   只断言「认出来是 gbk」不够 —— 认出来了但解错，照样是乱码。 */
if (gbkRead.preview !== imported.preview)
  problems.push('GBK 和 UTF-8 读出来的正文不一样（解码有问题）')
if (gbkRead.calls !== 0) problems.push('换编码不该调 AI')
await shot('03-import-gbk')

/* ① 手选一个「解不开」的编码：必须**干净地退回自动判断**，不能吐一屏乱码。
   （`decodeBook` 的设计就是「手选解不开时退回自动判断，不让他卡在那儿」。）
   顺带也验了「换编码不用重新选文件」——原始字节确实留在 bufferRef 里。 */
await evalJs(`window.__byIncludes('.chip', 'UTF-8').click(); true`)
await sleep(1000)
const forcedUtf8 = JSON.parse(
  await evalJs(`JSON.stringify({ encoding: window.__encoding(), preview: ${PREVIEW} })`)
)
console.log('  手选 UTF-8 读 GBK 字节 →', forcedUtf8.encoding)
if (MOJIBAKE.test(forcedUtf8.preview))
  problems.push('手选 UTF-8 去读 GBK 字节，吐出了一屏乱码（该退回自动判断的）')
if (forcedUtf8.encoding !== 'gbk')
  problems.push('手选一个解不开的编码之后，没退回自动判断：' + forcedUtf8.encoding)
if (forcedUtf8.preview !== imported.preview)
  problems.push('手选解不开的编码之后，正文被改坏了')

/* ② 手选一个「解得开」的编码：要真的按它解，不能是摆设。
   拿 GBK 那份字节硬按 Big5 读 —— 两边的双字节范围重叠很多，
   Big5 解得开，但解出来必然不是同一段字。这一条验的是开关真的在换解码器。
   ⚠️ 万一日后样本改了、Big5 也解不开，这里会退回自动判断（不算失败）——
      那就说明这条分支没验到东西，日志里会看得出来。 */
await evalJs(`window.__byIncludes('.chip', 'Big5').click(); true`)
await sleep(1000)
const forcedBig5 = JSON.parse(
  await evalJs(`JSON.stringify({ encoding: window.__encoding(), preview: ${PREVIEW} })`)
)
console.log('  手选 Big5 读 GBK 字节 →', forcedBig5.encoding)
if (!forcedBig5.preview.trim()) problems.push('手选 Big5 之后读成空的')
if (forcedBig5.encoding === 'big5' && forcedBig5.preview === imported.preview)
  problems.push('选了 Big5 但正文一模一样 —— 编码开关是摆设')
if (forcedBig5.encoding !== 'big5')
  console.log('  （Big5 没解开，退回了自动判断 —— 这条分支这次没验到，样本需要换）')

/* ③ 切回「自动识别」要能恢复原样 —— 原始字节确实留住了（bufferRef） */
await evalJs(`window.__byIncludes('.chip', '自动识别').click(); true`)
await sleep(1000)
if ((await evalJs(PREVIEW)) !== imported.preview)
  problems.push('切回自动识别没恢复原样（换编码时原始字节没留住？）')

/* 换回真正的 UTF-8 那本书，接着往下跑 */
await pickFile(BOOK_FILE)
await sleep(1800)
await evalJs(HELPERS)
const backToUtf8 = await evalJs(`window.__encoding()`)
if (backToUtf8 !== 'utf-8') problems.push('重新选 UTF-8 文件之后编码不对：' + backToUtf8)

/* ============================================================ 【4】抽取 + 引用校验 */

console.log('\n【4】抽取 + 引用校验（模型编的必须被拦掉）')

await evalJs(`window.__clickBar('开始蒸馏')`)
await sleep(2000)
await evalJs(HELPERS)

const runHash = await evalJs('location.hash')
console.log('  开始蒸馏 →', runHash)
if (!runHash.startsWith('#/library/run/')) problems.push('「开始蒸馏」没进跑批页：' + runHash)
const distillId = runHash.split('/').pop()

await evalJs(`window.__clickBar('开始')`)
const finished = await waitUntil(
  `window.__pageText().includes('跑完了') || window.__pageText().includes('出错了')`,
  60000
)
if (!finished) problems.push('跑批没有在 60 秒内跑完')
await sleep(1200)
await evalJs(HELPERS)

const runPage = JSON.parse(
  await evalJs(`JSON.stringify({
    page: window.__pageText(),
    notice: (document.querySelector('.notice__body') || {}).textContent || '',
    calls: window.__mock.calls.length,
  })`)
)
console.log('  跑批说明：', JSON.stringify(runPage.notice))
if (runPage.page.includes('出错了')) problems.push('跑批报错了')

/* ★ 引用校验：编的条目必须被丢掉，而且**要报出来**（不能偷偷丢） */
if (!/有 \d+ 条引用在原文里对不上/.test(runPage.notice))
  problems.push('跑批说明里没有「引用对不上已丢掉」的提示：' + runPage.notice)

/* ★ JSON 模式降级：带 response_format 的请求先被 400 打回，去掉之后重试成功 */
const jsonModeCalls = await evalJs(
  `JSON.stringify(window.__mock.calls.map((c) => c.jsonMode))`
)
const sawJsonMode = JSON.parse(jsonModeCalls)
console.log('  带 response_format 的调用数：', sawJsonMode.filter(Boolean).length, '/', sawJsonMode.length)
if (sawJsonMode.filter(Boolean).length === 0)
  problems.push('没有任何请求带 response_format —— 那条降级路径没被验到')

const stored = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const refs = await store.listDistillRefs(${JSON.stringify(distillId)})
    const byKind = {}
    for (const ref of refs) byKind[ref.kind] = (byKind[ref.kind] || 0) + 1
    const flat = refs.map((r) => r.title + ' ' + r.body + ' ' + r.craft).join(' ')
    return JSON.stringify({
      total: refs.length,
      byKind,
      fabricated: flat.includes('王麻子') || flat.includes('天河会') || flat.includes('模型自己编的'),
      accepted: refs.filter((r) => r.acceptedAt).length,
      structures: refs.filter((r) => r.kind === 'structure').map((r) => r.title),
    })
  })()`)
)
console.log('  落库条目：', JSON.stringify(stored))
if (stored.total === 0) problems.push('一条参照条目都没抽出来')
/* ★ 关键断言：真货留下来了，编的被拦掉了。只验一边都不够 ——
   把校验写成「全丢」也能让「编的没了」这条通过。 */
if (stored.fabricated) problems.push('★ 模型编的条目进了参照库（引用校验没拦住）')
if (!stored.byKind.character) problems.push('真人物条目被误杀了（引用校验太严）')
if (!stored.byKind.scene) problems.push('场景范文一条都没抽出来')
if (stored.accepted !== 0) problems.push('还没审核就有条目是「已收下」状态')
if (stored.structures.length === 0) problems.push('没有提炼出结构参照（E→A 那一步没跑）')
await check('跑批页')
await shot('04-run-done')

/* ============================================================ 【5】审核页 */

console.log('\n【5】审核页：候选要收下才算数')

await evalJs(`window.__clickBar('去看条目')`)
await sleep(1500)
await evalJs(HELPERS)

const review = JSON.parse(
  await evalJs(`JSON.stringify({
    hash: location.hash,
    subtitle: (document.querySelector('.topbar__subtitle') || {}).textContent || '',
    page: window.__pageText(),
    tabs: [...document.querySelectorAll('.tab')].map((n) => n.textContent.trim()),
    chips: [...document.querySelectorAll('.chip')].map((n) => n.textContent.trim()),
    cards: document.querySelectorAll('.carditem').length,
  })`)
)
console.log('  标签页：', JSON.stringify(review.tabs))
console.log('  副标题：', review.subtitle)
if (!review.hash.startsWith('#/library/review/')) problems.push('「去看条目」没进审核页：' + review.hash)
if (!review.page.includes('这些都是')) problems.push('审核页没说清「候选要收下才算数」')
if (!/已收下 0 \/ 共 \d+ 条/.test(review.subtitle))
  problems.push('副标题没显示收下进度：' + review.subtitle)
if (!review.tabs.some((t) => t.includes('场景范文'))) problems.push('标签页里没有「场景范文」')
if (!review.tabs.some((t) => t.includes('世界观参照'))) problems.push('标签页里没有「世界观参照」')
if (review.cards === 0) problems.push('审核页一条条目都没显示')
/* 场景范文那一类要能按两条轴筛 */
if (!review.chips.includes('对峙')) problems.push('没有「按场面类型筛」的标签：' + JSON.stringify(review.chips))
if (!review.chips.includes('反转揭示')) problems.push('没有「按它在故事里的作用筛」的标签')
await check('审核页-场景范文')
await shot('05-review-scene')

/* 世界观（D 级）那一类必须写明「收下了也不进提示词」 */
await evalJs(`window.__byIncludes('.tab', '世界观参照').click(); true`)
await sleep(900)
const worldTab = JSON.parse(
  await evalJs(`JSON.stringify({
    page: window.__pageText(),
    hasWorld: window.__pageText().includes('城西仓库'),
  })`)
)
if (!worldTab.hasWorld) problems.push('世界观那一类里没有抽到的条目')
if (!worldTab.page.includes('收下了也不会进主笔的提示词'))
  problems.push('★ D 级（世界观）没有在界面上写明「收下了也不进提示词」')
await shot('05b-review-world')

/* 情节节点（E 级）同理 */
await evalJs(`window.__byIncludes('.tab', '情节节点').click(); true`)
await sleep(900)
const eventTab = await evalJs(`window.__pageText()`)
if (!eventTab.includes('收下了也不会进主笔的提示词'))
  problems.push('★ E 级（情节节点）没有在界面上写明「收下了也不进提示词」')
await shot('05c-review-event')

/* ============================================================ 【6】收下 → 注入 */

console.log('\n【6】收下之后，主笔真的会参考')

/* 把世界观那一类也全收下 —— 第 7 节要验它进不了提示词 */
/* ★ 顺序有讲究：先把 D 级（世界观）和 E 级（情节节点）也收下。
   它们是「收下了也不许进提示词」的那两类 —— 只有收下了，第 6 节的
   「没混进参考列表」才算真验到东西。不先收下的话，它们进不来是因为
   「根本没审核」，跟红线没关系。 */
await evalJs(`window.__byIncludes('.tab', '世界观参照').click(); true`)
await sleep(900)
await evalJs(`window.__clickBar('这一批全收下')`)
await sleep(1200)

await evalJs(`window.__byIncludes('.tab', '情节节点').click(); true`)
await sleep(900)
await evalJs(`window.__clickBar('这一批全收下')`)
await sleep(1200)

await evalJs(`window.__byIncludes('.tab', '人物参照').click(); true`)
await sleep(900)
await evalJs(`window.__clickBar('这一批全收下')`)
await sleep(1200)

await evalJs(`window.__byIncludes('.tab', '场景范文').click(); true`)
await sleep(900)
await evalJs(`window.__clickBar('这一批全收下')`)
await sleep(1500)
await evalJs(HELPERS)

const afterAccept = JSON.parse(
  await evalJs(`JSON.stringify({
    subtitle: (document.querySelector('.topbar__subtitle') || {}).textContent || '',
    accepted: document.querySelectorAll('.carditem .btn').length,
  })`)
)
console.log('  收下之后：', afterAccept.subtitle)
if (/已收下 0 /.test(afterAccept.subtitle))
  problems.push('点「这一批全收下」没生效：' + afterAccept.subtitle)

/* 去主笔页，看「这一章会参考哪几段」 */
await goto(`#/stage/${bookId}/draft`, 2600)

const draftPage = JSON.parse(
  await evalJs(`JSON.stringify({
    page: window.__pageText(),
    summary: (document.querySelector('.raw-box summary') || {}).textContent || '',
    box: (document.querySelector('.raw-box') || {}).textContent || '',
    refs: [...document.querySelectorAll('.raw-box .carditem__title')].map((n) => n.textContent.trim()),
  })`)
)
console.log('  主笔页提示：', JSON.stringify(draftPage.summary))
console.log('  挑中的参照：', JSON.stringify(draftPage.refs))
if (!draftPage.summary.includes('会参考参照库里的'))
  problems.push('★ 主笔页没有显示「这一章会参考参照库里的 N 段写法」')
if (!draftPage.box.includes('对峙')) problems.push('挑出来的参照里没有对得上的场景范文')
/*
 * ⚠️ 这里**不**断言人物参照被挑中。四条场景范文的分都是 7（场面+功能都对上），
 * 人物参照只有 4，3 条上限被场景范文占满了 —— 它没被挑中是**正确行为**。
 * 人物那条路走的是第【7】节：取消场景范文之后，挑中的正是「老周」「陈默」。
 */
/* ★ 红线：D 级（世界观）和 E 级（情节节点）收下了也不能出现在这里 */
if (draftPage.box.includes('城西仓库') || draftPage.box.includes('世界观参照'))
  problems.push('★ D 级（世界观）条目混进了主笔的参考列表')
if (draftPage.box.includes('情节节点') || draftPage.box.includes('摸到了旧案的边'))
  problems.push('★ E 级（情节节点）条目混进了主笔的参考列表')
if (draftPage.refs.length > 3) problems.push('挑中的参照超过 3 条上限：' + draftPage.refs.length)
await check('主笔页-参考提示')
await shot('06-draft-references')

/* 真的跑一次主笔，看提示词里有没有【写法参考】 */
await evalJs(`window.__mock.calls.length = 0; true`)
await evalJs(`window.__clickBar('让主笔写第 1 章')`)
/* ⚠️ 按钮在底部操作条里，不在 `.page` 里 —— 这里要读整个 body */
const drafted = await waitUntil(
  `document.body.textContent.includes('收下这章初稿')`,
  40000
)
if (!drafted) problems.push('主笔没跑起来')
await sleep(800)

const writerPrompt = JSON.parse(
  await evalJs(`(() => {
    const call = window.__mock.calls.find((c) => c.system.includes('中文小说主笔'))
    if (!call) return JSON.stringify({ none: true })
    const has = (t) => call.user.includes(t)
    return JSON.stringify({
      none: false,
      reference: has('【写法参考】'),
      sceneType: has('场面类型：对峙'),
      craft: has('前半段让老周一直占上风'),
      ruleCraft: has('可以学它的'),
      rulePlot: has('不要把它的情节、人物、设定搬到本章里'),
      ruleNames: has('一个都不要写进正文'),
      ruleOutline: has('以细纲为准'),
      leakedWorld: has('天河会'),
      leakedEvent: has('情节节点'),
      before: call.user.indexOf('【写法参考】') > call.user.indexOf('【本章细纲】'),
      after: call.user.indexOf('【写法参考】') < call.user.indexOf('【写作要求】'),
    })
  })()`)
)
console.log('  主笔提示词：', JSON.stringify(writerPrompt))
if (writerPrompt.none) problems.push('主笔没发出请求')
else {
  if (!writerPrompt.reference) problems.push('★ 提示词里没有【写法参考】这一层')
  if (!writerPrompt.sceneType) problems.push('提示词里没写「场面类型：对峙」')
  if (!writerPrompt.craft) problems.push('提示词里没带上「值得学的地方」')
  if (!writerPrompt.ruleCraft) problems.push('提示词里没有「可以学它的节奏、用词…」')
  if (!writerPrompt.rulePlot) problems.push('★ 提示词里没有「不要把情节人物设定搬进来」这条铁律')
  if (!writerPrompt.ruleNames) problems.push('★ 提示词里没有「人名一个都不要写进正文」这条铁律')
  if (!writerPrompt.ruleOutline) problems.push('提示词里没有「以细纲为准」')
  if (writerPrompt.leakedWorld) problems.push('★ D 级世界观内容漏进了提示词')
  if (!writerPrompt.before) problems.push('【写法参考】没排在【本章细纲】之后')
  if (!writerPrompt.after) problems.push('【写法参考】没排在【写作要求】之前')
}
await shot('06b-draft-prompt')

/* ============================================================ 【7】红线：没收下的也不进 */

console.log('\n【7】取消收下某一条，它立刻就从参考列表里消失')

/*
 * ★ 这一节验的是「已收下」那道闸门**是按条生效的**，不是整库开关。
 *
 * ⚠️ 别写成「全取消掉、断言一条都不剩」：那样只有「全丢」才通得过，
 * 分不清是闸门生效了还是参照库被读空了。所以这里**只取消场景范文那一类**，
 * 然后断言：场景范文没了，人物参照还在。
 */
await goto(`#/library/review/${distillId}`, 2600)
await evalJs(`window.__byIncludes('.tab', '场景范文').click(); true`)
await sleep(900)

let cancelled = 0
for (let round = 0; round < 8; round += 1) {
  const clicked = await evalJs(`(() => {
    const btn = [...document.querySelectorAll('.carditem .btn')].find(
      (n) => n.textContent.trim() === '取消收下'
    )
    if (!btn) return false
    btn.click()
    return true
  })()`)
  if (!clicked) break
  cancelled += 1
  await sleep(900)
}
console.log('  取消了', cancelled, '条场景范文')
if (cancelled === 0) problems.push('找不到「取消收下」按钮')

const stillAccepted = await evalJs(
  `[...document.querySelectorAll('.carditem .btn')].filter((n) => n.textContent.trim() === '取消收下').length`
)
if (stillAccepted > 0) problems.push('场景范文没收干净：还剩 ' + stillAccepted)

await goto(`#/stage/${bookId}/draft`, 2600)
const afterCancel = JSON.parse(
  await evalJs(`JSON.stringify({
    summary: (document.querySelector('.raw-box summary') || {}).textContent || '',
    refs: [...document.querySelectorAll('.raw-box .carditem__title')].map((n) => n.textContent.trim()),
    page: window.__pageText(),
  })`)
)
console.log('  取消收下之后挑中的：', JSON.stringify(afterCancel.refs))
if (afterCancel.refs.some((title) => title.includes('对峙')))
  problems.push('★ 取消收下之后那条场景范文还在被参考（「已收下」闸门没生效）')
/* 人物参照还收着 —— 它必须还在，否则说明是整库被读空了，上面那条断言等于没验 */
if (!afterCancel.refs.some((title) => title.includes('老周')))
  problems.push('取消场景范文把人物参照也带没了（说明闸门是整库开关，不是按条生效）')

/* 再把场景范文收回去，别影响后面几节 */
await goto(`#/library/review/${distillId}`, 2600)
await evalJs(`window.__byIncludes('.tab', '场景范文').click(); true`)
await sleep(900)
await evalJs(`window.__clickBar('这一批全收下')`)
await sleep(1500)

/* ============================================================ 【8】容错 */

console.log('\n【8】单块失败不中断整批 + AI 整合漏编号整批作废')

await goto('#/library/import', 2400)
await pickFile(BOOK_FILE)
await sleep(1800)
await evalJs(HELPERS)

/* 让「第三章 路灯」那一块整块失败，同时把 AI 整合换成正常返回 */
await evalJs(`(window.__mock.failMarkers = ['第三章 路灯'], window.__mock.mergeMode = 'ok', true)`)
await evalJs(`window.__clickBar('开始蒸馏')`)
await sleep(2000)
await evalJs(HELPERS)
const run2 = await evalJs('location.hash')
const id2 = run2.split('/').pop()

await evalJs(`window.__clickBar('开始')`)
const done2 = await waitUntil(
  `window.__pageText().includes('有 1 块没抽成') || window.__pageText().includes('跑完了')`,
  90000
)
if (!done2) problems.push('第二次跑批没跑完')
await sleep(1200)
await evalJs(HELPERS)

const failState = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const job = await store.getDistill(${JSON.stringify(id2)})
    const page = window.__pageText()
    return JSON.stringify({
      status: job.status,
      done: job.doneChunks,
      total: job.totalChunks,
      failed: job.failedChunks,
      pageSaysFailed: page.includes('没抽成'),
      hasRetryBtn: [...document.querySelectorAll('.bottom-bar .btn')].some((n) => n.textContent.includes('只重跑没成的')),
      notice: (document.querySelector('.notice__body') || {}).textContent || '',
    })
  })()`)
)
console.log('  失败块状态：', JSON.stringify(failState))
/* ★ 单块失败不能中断整批：其余 3 块照样抽完，整批标成 done */
if (failState.status !== 'done') problems.push('有一块失败就整批不 done 了：' + failState.status)
if (failState.done !== 3) problems.push('失败之后其余块没跑完：done=' + failState.done)
if (!failState.failed.includes(3)) problems.push('失败块号没记下来：' + JSON.stringify(failState.failed))
if (!failState.hasRetryBtn) problems.push('没有「只重跑没成的」按钮')
/* ★ AI 整合这次返回完整编号，就不该有「整合结果不完整」那条说明 */
if (failState.notice.includes('整合结果不完整'))
  problems.push('AI 整合给了完整编号，却被判成不完整：' + failState.notice)
await shot('08-run-partial-fail')

/* 单独重跑那一块 */
await evalJs(`(window.__mock.failMarkers = [], true)`)
await evalJs(`window.__clickBar('只重跑没成的')`)
const retried = await waitUntil(
  `(async () => {
    const store = await import('/src/lib/store.ts')
    const job = await store.getDistill(${JSON.stringify(id2)})
    return job.failedChunks.length === 0 && job.status === 'done'
  })()`,
  60000
)
if (!retried) problems.push('「只重跑没成的」没把失败块补上')
const finalState = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const job = await store.getDistill(${JSON.stringify(id2)})
    return JSON.stringify({ done: job.doneChunks, total: job.totalChunks, failed: job.failedChunks })
  })()`)
)
console.log('  补跑之后：', JSON.stringify(finalState))
if (finalState.done !== finalState.total) problems.push('补跑之后还有块没抽成')
await shot('08b-run-retried')

/* ★ 漏编号整批作废：换回 dropIndex 再跑一遍，说明里必须报出来 */
await goto('#/library/import', 2400)
await pickFile(BOOK_FILE)
await sleep(1800)
await evalJs(`(window.__mock.mergeMode = 'dropIndex', true)`)
await evalJs(`window.__clickBar('开始蒸馏')`)
await sleep(2000)
await evalJs(HELPERS)
await evalJs(`window.__clickBar('开始')`)
const done3 = await waitUntil(`window.__pageText().includes('跑完了')`, 90000)
if (!done3) problems.push('第三次跑批没跑完')
await sleep(1200)
await evalJs(HELPERS)

const fuse = await evalJs(`(document.querySelector('.notice__body') || {}).textContent || ''`)
console.log('  第三次跑批说明：', JSON.stringify(fuse))
if (!fuse.includes('整合结果不完整'))
  problems.push('★ AI 整合漏了编号，却没有报「结果不完整，已按原始抽取结果保留」')
/* 作废之后要退回确定性结果 —— 条目该有还是有 */
const fuseRefs = await evalJs(`(async () => {
  const store = await import('/src/lib/store.ts')
  const refs = await store.listDistillRefs(${JSON.stringify(id2)})
  return refs.length
})()`)
if (fuseRefs === 0) problems.push('AI 整合作废之后参照库空了（该退回确定性结果的）')
await shot('08c-merge-fuse')

/* ============================================================ 【9】手动挂靠 */

console.log('\n【9】手动挂靠：自己指定「这一章参考这几条」')

/*
 * ★ 这一节验的是「领导亲手挑的，压过自动匹配」。
 *
 * ⚠️ 怎么让两条路的结果**看得出来不一样**：自动匹配最多挑 3 条（四条场景范文分数一样，
 *    挑满 3 条），手动只挑 1 条。所以摘要文案会从「会参考参照库里的 3 段写法」
 *    变成「按你指定的 1 段写法参考」—— 一眼能分辨。
 */
await goto(`#/stage/${bookId}/draft`, 2600)

/* 先把上一节留下的「待收下初稿」收掉，页面回到空闲态（这样才有「重写这一章」） */
await evalJs(`window.__clickBar('收下这章初稿')`)
await sleep(1500)
await evalJs(HELPERS)

const autoSummary = await evalJs(
  `(document.querySelector('.raw-box summary') || {}).textContent || ''`
)
console.log('  自动匹配时：', JSON.stringify(autoSummary))
if (!autoSummary.includes('会参考参照库里的'))
  problems.push('自动匹配时没显示「会参考参照库里的 N 段写法」：' + autoSummary)

await evalJs(`window.__byIncludes('.raw-box .btn', '自己挑').click(); true`)
await sleep(900)
const picker = JSON.parse(
  await evalJs(`JSON.stringify({
    open: !!document.querySelector('.modal'),
    title: (document.querySelector('.modal__title') || {}).textContent || '',
    items: document.querySelectorAll('.modal .list__item').length,
    hint: (document.querySelector('.modal .hint-box') || {}).textContent || '',
  })`)
)
console.log('  挑条目的弹窗：', JSON.stringify(picker))
if (!picker.open) problems.push('点「自己挑」没打开弹窗')
if (picker.items === 0) problems.push('挑条目的弹窗里一条能选的都没有')
if (!picker.hint.includes('D 级'))
  problems.push('挑条目的弹窗没说清「D 级、E 级不在列表里」')

/* 清空 → 只挑一条 */
await evalJs(`window.__byText('.modal .btn', '清空').click(); true`)
await sleep(400)
await evalJs(`document.querySelectorAll('.modal .list__item')[0].click(); true`)
await sleep(400)
await evalJs(`window.__byIncludes('.modal .btn', '就用这').click(); true`)
await sleep(1200)
await evalJs(HELPERS)

const manualSummary = JSON.parse(
  await evalJs(`JSON.stringify({
    summary: (document.querySelector('.raw-box summary') || {}).textContent || '',
    page: window.__pageText(),
    refs: document.querySelectorAll('.raw-box .carditem').length,
    hasClear: !!window.__byIncludes('.raw-box .btn', '改回自动匹配'),
  })`)
)
console.log('  手动挂靠之后：', JSON.stringify({ summary: manualSummary.summary, refs: manualSummary.refs }))
if (!manualSummary.summary.includes('按你指定的 1 段写法参考'))
  problems.push('★ 手动挂靠之后摘要没变：' + manualSummary.summary)
if (manualSummary.refs !== 1)
  problems.push('★ 手动挂靠只挑了 1 条，界面上却显示了 ' + manualSummary.refs + ' 条')
if (!manualSummary.hasClear) problems.push('手动挂靠之后没有「改回自动匹配」的口子')
await check('主笔页-手动挂靠')
await shot('09-pin-manual')

/* ★ 挂靠的那一条要**真的**进提示词（不是只在界面上写着） */
await evalJs(`window.__mock.calls.length = 0; true`)
await evalJs(`window.__clickBar('重写这一章')`)
const pinnedDrafted = await waitUntil(
  `document.body.textContent.includes('收下这章初稿')`,
  40000
)
if (!pinnedDrafted) problems.push('挂了靠之后主笔没跑起来')
await sleep(800)

const pinnedPrompt = JSON.parse(
  await evalJs(`(() => {
    const call = window.__mock.calls.find((c) => c.system.includes('中文小说主笔'))
    if (!call) return JSON.stringify({ none: true })
    return JSON.stringify({
      none: false,
      reference: call.user.includes('【写法参考】'),
      marks: (call.user.match(/▎参考 /g) || []).length,
    })
  })()`)
)
console.log('  挂靠后的主笔提示词：', JSON.stringify(pinnedPrompt))
if (pinnedPrompt.none) problems.push('挂了靠之后主笔没发出请求')
else {
  if (!pinnedPrompt.reference) problems.push('★ 手动挂靠的条目没进提示词')
  if (pinnedPrompt.marks !== 1)
    problems.push('★ 手动挂靠只挑了 1 条，提示词里却有 ' + pinnedPrompt.marks + ' 条参考')
}

/* 改回自动，别影响后面的节 */
await evalJs(`window.__byIncludes('.raw-box .btn', '改回自动匹配').click(); true`)
await sleep(1200)
const backToAuto = await evalJs(
  `(document.querySelector('.raw-box summary') || {}).textContent || ''`
)
console.log('  改回自动之后：', JSON.stringify(backToAuto))
if (!backToAuto.includes('会参考参照库里的'))
  problems.push('点「改回自动匹配」之后没回到自动匹配：' + backToAuto)

/* ============================================================ 【10】别名归并 */

console.log('\n【10】别名归并：合了之后必须能拆开')

/*
 * 造两条「像是同一个人」的人物条目 + 一条待确认的归并候选。
 *
 * ⚠️ 为什么不指望真跑一遍能自然冒出候选：抽出来的人物是「老周 / 陈默 / 赵广 / 孙姐」，
 *    两两之间既没有包含关系、也不共姓，`aliasCandidatesOf` 一条都不会提。
 *    这一节要验的是**界面上的合并 / 拆开动作**，所以直接造出前置状态。
 *
 * ⚠️ 名字要**独一无二**：用「老周」这种真抽出来的名字，归并会把真条目一起吸收进来，
 *    「吸收了几条」就数不准了。这里用一对只属于这一节的假名字。
 */
const MERGE_A = '测试人物甲'
const MERGE_B = '测试人物乙'

await evalJs(`(async () => {
  const store = await import('/src/lib/store.ts')
  const now = Date.now()
  const mk = (id, title, body) => ({
    id, distillId: ${JSON.stringify(distillId)}, kind: 'character', borrow: 'B',
    title, situation: '', body, craft: '', sceneType: '', func: '', alias: [],
    worldKind: '', causal: null, sources: [], verified: true, mergedFrom: [],
    acceptedAt: now, updatedAt: now,
  })
  await store.saveDistillRefs([
    mk('zz-merge-a', ${JSON.stringify(MERGE_A)}, '身份：城西仓库的看门人'),
    mk('zz-merge-b', ${JSON.stringify(MERGE_B)}, '身份：巷子口守夜的人'),
  ])
  await store.saveAliasCandidate({
    id: 'zz-cand-1', distillId: ${JSON.stringify(distillId)},
    names: [${JSON.stringify(MERGE_A)}, ${JSON.stringify(MERGE_B)}],
    confidence: 'high', reason: '同一个姓，其中一个带称谓',
    decision: 'pending', updatedAt: now,
  })
  return true
})()`)

await goto(`#/library/review/${distillId}`, 2600)
const candText = await evalJs(`window.__pageText()`)
if (!candText.includes(MERGE_B)) problems.push('造的归并候选没显示出来')
if (!candText.includes('能一键拆开'))
  problems.push('归并候选那里没说清「并错了能拆开」')

await evalJs(`window.__byText('.carditem .btn', '是同一个人').click(); true`)
await sleep(1500)
await evalJs(HELPERS)

const merged = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const refs = await store.listDistillRefs(${JSON.stringify(distillId)})
    const accepted = await store.listAcceptedRefs()
    return JSON.stringify({
      mergedCount: refs.filter(
        (r) => r.title === ${JSON.stringify(MERGE_A)} && r.alias.includes(${JSON.stringify(MERGE_B)})
      ).length,
      absorbed: refs.filter((r) => r.absorbedInto).length,
      absorbedStillInDb: refs.some((r) => r.id === 'zz-merge-b'),
      absorbedInjected: accepted.some((r) => r.absorbedInto),
      page: window.__pageText(),
    })
  })()`)
)
console.log('  合并之后：', JSON.stringify({ ...merged, page: undefined }))
if (merged.mergedCount !== 1) problems.push('点「是同一个人」没并成一条：' + merged.mergedCount)
if (merged.absorbed !== 2) problems.push('被吸收的条目数不对：' + merged.absorbed)
/* ★ 核心：被并掉的**不是删掉**，还在库里 —— 不然拆不回来 */
if (!merged.absorbedStillInDb)
  problems.push('★ 被并掉的条目被删了（应该留着才能拆开）')
if (merged.absorbedInjected)
  problems.push('★ 被并掉的条目还留在「可注入」的名单里')
if (!merged.page.includes('已经合并的')) problems.push('没有「已经合并的」那一区')
if (!merged.page.includes('拆开')) problems.push('「已经合并的」那一区没有「拆开」按钮')
await shot('10-alias-merged')

await evalJs(`window.__byIncludes('.carditem .btn', '拆开').click(); true`)
await sleep(700)
await evalJs(`window.__byText('.modal .modal__actions .btn', '拆开').click(); true`)
await sleep(1500)
await evalJs(HELPERS)

const unmerged = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const refs = await store.listDistillRefs(${JSON.stringify(distillId)})
    return JSON.stringify({
      a: refs.some((r) => r.id === 'zz-merge-a' && !r.absorbedInto),
      b: refs.some((r) => r.id === 'zz-merge-b' && !r.absorbedInto),
      bTitle: (refs.find((r) => r.id === 'zz-merge-b') || {}).title || '',
      anyAbsorbed: refs.filter((r) => r.absorbedInto).length,
      page: window.__pageText(),
    })
  })()`)
)
console.log('  拆开之后：', JSON.stringify({ ...unmerged, page: undefined }))
if (!unmerged.a || !unmerged.b) problems.push('★ 拆开之后原来两条没都回来')
if (unmerged.bTitle !== MERGE_B)
  problems.push('★ 拆开之后回来的那条内容不对：' + unmerged.bTitle)
if (unmerged.anyAbsorbed !== 0) problems.push('拆开之后还有残留的「被并」标记')
if (unmerged.page.includes('已经合并的')) problems.push('拆开之后「已经合并的」那一区还在')
await shot('10b-alias-unmerged')

/* ============================================================ 【11】出处高亮 */

console.log('\n【11】看原文出处：引用句要在原文里高亮出来')

await evalJs(`window.__byIncludes('.tab', '场景范文').click(); true`)
await sleep(900)
await evalJs(`window.__byIncludes('.carditem .btn', '看原文出处').click(); true`)
await sleep(1800)

const quoteView = JSON.parse(
  await evalJs(`(() => {
    const marks = [...document.querySelectorAll('.modal .quotebox__hit')]
    return JSON.stringify({
      boxes: document.querySelectorAll('.modal .quotebox').length,
      marks: marks.length,
      hit: marks.length > 0 ? marks[0].textContent : '',
      bg: marks.length > 0 ? getComputedStyle(marks[0]).backgroundColor : '',
      ink: marks.length > 0 ? getComputedStyle(marks[0]).color : '',
      page: (document.querySelector('.modal') || {}).textContent || '',
    })
  })()`)
)
console.log('  高亮：', JSON.stringify({ boxes: quoteView.boxes, marks: quoteView.marks, hit: quoteView.hit.slice(0, 24) }))
if (quoteView.marks === 0) problems.push('★ 原文出处里没有高亮（引用句没在原文里标出来）')
if (!quoteView.hit.trim()) problems.push('高亮的是空的')
/* 高亮要真的看得出来：底色和字色不能一样 */
if (quoteView.bg === quoteView.ink)
  problems.push('高亮的底色和字色一样，等于没高亮：' + quoteView.bg)
if (!quoteView.page.includes('原文出处')) problems.push('详情里没有「原文出处」这一节')
await check('审核页-出处高亮')
await shot('11-quote-highlight')

await evalJs(`window.__byText('.modal .modal__actions .btn', '关上').click(); true`)
await sleep(700)

/* ============================================================ 【12】改条目 */

console.log('\n【12】改条目：亲手改过的，重新整理之后必须还在')

const EDITED_TITLE = '我改过的标题ZZZ'
const EDITED_CRAFT = '我改过的写法ZZZ'

await evalJs(`window.__byIncludes('.tab', '场景范文').click(); true`)
await sleep(900)
await evalJs(`window.__byIncludes('.carditem .btn', '改这条').click(); true`)
await sleep(900)

const editOpen = await evalJs(`!!document.querySelector('.modal')`)
if (!editOpen) problems.push('点「改这条」没打开编辑框')

await evalJs(`(() => {
  const input = document.querySelector('.modal input.input')
  window.__setValue(input, ${JSON.stringify(EDITED_TITLE)})
  const areas = document.querySelectorAll('.modal textarea.textarea')
  /* 0 = 这条讲的是什么，1 = 原文片段，2 = 值得学什么 */
  window.__setValue(areas[2], ${JSON.stringify(EDITED_CRAFT)})
  return true
})()`)
await sleep(500)
await evalJs(`window.__byText('.modal .modal__actions .btn', '保存').click(); true`)
await sleep(1500)
await evalJs(HELPERS)

const editedState = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const refs = await store.listDistillRefs(${JSON.stringify(distillId)})
    const hit = refs.find((r) => r.title === ${JSON.stringify(EDITED_TITLE)})
    return JSON.stringify({
      saved: !!hit,
      editedAt: hit ? Boolean(hit.editedAt) : false,
      craft: hit ? hit.craft : '',
      page: window.__pageText(),
    })
  })()`)
)
console.log('  改完：', JSON.stringify({ saved: editedState.saved, editedAt: editedState.editedAt }))
if (!editedState.saved) problems.push('★ 改完的标题没存下来')
if (!editedState.editedAt) problems.push('★ 改过之后没打上「我改过」的标记')
if (editedState.craft !== EDITED_CRAFT) problems.push('★ 改完的「值得学什么」没存下来')
if (!editedState.page.includes('你改过')) problems.push('列表里没显示「你改过」')
await shot('12-edited')

/* ★ 重新整理一遍：改过的必须活下来 */
const beforeRebuild = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const job = await store.getDistill(${JSON.stringify(distillId)})
    return JSON.stringify({ finishedAt: job.finishedAt || 0 })
  })()`)
)

await goto(`#/library/run/${distillId}`, 2400)
await evalJs(`window.__clickBar('重新整理一遍')`)
await sleep(700)
await evalJs(`window.__byText('.modal .modal__actions .btn', '重新整理').click(); true`)

const rebuilt = await waitUntil(
  `(async () => {
    const store = await import('/src/lib/store.ts')
    const job = await store.getDistill(${JSON.stringify(distillId)})
    return (job.finishedAt || 0) > ${beforeRebuild.finishedAt} && job.status === 'done'
  })()`,
  90000,
  500
)
if (!rebuilt) problems.push('「重新整理一遍」没跑完')
await sleep(1200)
await evalJs(HELPERS)

const afterRebuild = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const refs = await store.listDistillRefs(${JSON.stringify(distillId)})
    const hit = refs.find((r) => r.title === ${JSON.stringify(EDITED_TITLE)})
    return JSON.stringify({
      kept: !!hit,
      craft: hit ? hit.craft : '',
      total: refs.length,
      notice: (document.querySelector('.notice__body') || {}).textContent || '',
    })
  })()`)
)
console.log('  重新整理之后：', JSON.stringify({ kept: afterRebuild.kept, total: afterRebuild.total }))
console.log('  跑批说明：', JSON.stringify(afterRebuild.notice))
if (!afterRebuild.kept) problems.push('★ 重新整理把我改过的条目冲掉了')
if (afterRebuild.craft !== EDITED_CRAFT) problems.push('★ 重新整理之后内容被改回去了')
if (afterRebuild.total < 2) problems.push('重新整理之后参照库空了（新候选没生成）')
if (!afterRebuild.notice.includes('你亲手改过'))
  problems.push('重新整理之后没说明「你改过的条目已保留」：' + afterRebuild.notice)
await shot('12b-rebuilt-kept-edited')

/* ============================================================ 【13】「精」档 */

console.log('\n【13】「精」档：同一块真的抽两遍（不是文案骗人）')

await goto('#/library/import', 2400)
await pickFile(BOOK_FILE)
await sleep(1800)
await evalJs(HELPERS)

await evalJs(`window.__byText('.chip', '精').click(); true`)
await sleep(600)
const deepHint = await evalJs(`window.__pageText()`)
console.log('  精档说明：', JSON.stringify((/大约 (\d+) 次 AI 调用/.exec(deepHint) || [])[1] || ''))
if (!deepHint.includes('两遍')) problems.push('选「精」档时没说明「每块抽两遍」')
/* ★ 调用次数必须跟着翻倍 —— 写死成块数的话，领导按这个数估钱就估错了 */
if (!deepHint.includes('大约 8 次 AI 调用'))
  problems.push('「精」档没把调用次数算成两倍（4 块应该是 8 次）')
await shot('13-deep-import')

await evalJs(`window.__clickBar('开始蒸馏')`)
await sleep(2000)
await evalJs(HELPERS)
const deepHash = await evalJs('location.hash')
const deepId = deepHash.split('/').pop()

/* ⚠️ 关掉「网关不认 response_format」那条路：它会让每次调用多一次 400 重试，
   调用次数就不干净了。这一节只数**真正成功**的抽取调用。 */
await evalJs(
  `(window.__mock.rejectJsonMode = false, window.__mock.mergeMode = 'ok', window.__mock.calls.length = 0, true)`
)
await evalJs(`window.__clickBar('开始')`)
const deepDone = await waitUntil(`window.__pageText().includes('跑完了')`, 120000)
if (!deepDone) problems.push('「精」档没跑完')
await sleep(1500)
await evalJs(HELPERS)

const deepState = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const job = await store.getDistill(${JSON.stringify(deepId)})
    const extracts = window.__mock.calls.filter((c) =>
      c.system.includes('小说结构分析员。你的活儿是')
    )
    const perMarker = {}
    for (const call of extracts) perMarker[call.marker] = (perMarker[call.marker] || 0) + 1
    return JSON.stringify({
      depth: job.depth,
      total: job.totalChunks,
      extractCalls: extracts.length,
      perMarker,
      notice: (document.querySelector('.notice__body') || {}).textContent || '',
    })
  })()`)
)
console.log('  精档跑批：', JSON.stringify({ ...deepState, perMarker: undefined }))
console.log('  每块抽了几遍：', JSON.stringify(deepState.perMarker))
if (deepState.depth !== 'deep') problems.push('导入时选的档位没存下来：' + deepState.depth)
if (deepState.extractCalls !== deepState.total * 2)
  problems.push(
    `★ 「精」档应该抽 ${deepState.total * 2} 次（${deepState.total} 块 × 2 遍），实际 ${deepState.extractCalls} 次`
  )
if (Object.values(deepState.perMarker).some((n) => n < 2))
  problems.push('★ 有块只抽了一遍 —— 「精」档没真跑两遍：' + JSON.stringify(deepState.perMarker))
if (!deepState.notice.includes('抽两遍'))
  problems.push('跑批说明里没写「每块抽两遍」：' + deepState.notice)
await shot('13b-deep-done')

/* ============================================================ 【14】隔离 / 老备份 / 续跑 */

console.log('\n【14】参照库独立 / 老备份能导 / 暂停接着跑不重抽')

/* ---- (a) 参照库不能碰自己的书 ---- */
const nowCounts = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    return JSON.stringify({
      books: (await store.listBooks()).length,
      volumes: (await store.listVolumes(${JSON.stringify(bookId)})).length,
      cards: (await store.listCards(${JSON.stringify(bookId)})).length,
      chapters: (await store.listChaptersInOrder(${JSON.stringify(bookId)})).length,
      plans: (await store.listPlans(${JSON.stringify(bookId)})).length,
    })
  })()`)
)
console.log('  参照库跑完之后，自己的书：', JSON.stringify(nowCounts))
for (const key of Object.keys(baseCounts)) {
  if (nowCounts[key] !== baseCounts[key])
    problems.push(`★ 蒸馏跑完，自己的书里「${key}」多了 ${nowCounts[key] - baseCounts[key]} 行`)
}

/* ---- (b) 老备份（version 2，没有参照库字段）要能导，而且不能把参照库清掉 ---- */
const oldBackup = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const raw = JSON.parse(await store.exportBackup())
    const v2 = {
      app: 'moxia', version: 2, exportedAt: raw.exportedAt,
      books: raw.books, volumes: raw.volumes, chapters: raw.chapters,
      cards: raw.cards, projects: raw.projects, plans: raw.plans,
    }
    const before = (await store.listDistillRefs(${JSON.stringify(distillId)})).length
    const n = await store.importBackup(JSON.stringify(v2), 'replace')
    const after = (await store.listDistillRefs(${JSON.stringify(distillId)})).length
    return JSON.stringify({ n, before, after, error: '' })
  })()`)
)
console.log('  导入 version 2 的老备份：', JSON.stringify(oldBackup))
if (oldBackup.error) problems.push('★ 导入老备份报错：' + oldBackup.error)
if (oldBackup.before === 0) problems.push('（前置）导入前参照库里就没有条目，这一条没验到东西')
if (oldBackup.after !== oldBackup.before)
  problems.push('★ 导入老备份把参照库清掉了（老备份里没有参照库数据，不该动它）')

/* ---- (c) 暂停 → 接着跑，已完成的块不能重抽 ---- */
await goto('#/library/import', 2400)
await pickFile(BOOK_FILE)
await sleep(1800)
await evalJs(HELPERS)
await evalJs(`window.__clickBar('开始蒸馏')`)
await sleep(2000)
await evalJs(HELPERS)
const resumeHash = await evalJs('location.hash')
const resumeId = resumeHash.split('/').pop()

/* 放慢抽取，留出按「暂停」的窗口 */
await evalJs(
  `(window.__mock.rejectJsonMode = false, window.__mock.mergeMode = 'ok', window.__mock.slowExtract = true, window.__mock.calls.length = 0, true)`
)
await evalJs(`window.__clickBar('开始')`)

const oneDone = await waitUntil(
  `(async () => {
    const store = await import('/src/lib/store.ts')
    const job = await store.getDistill(${JSON.stringify(resumeId)})
    return job.doneChunks >= 1
  })()`,
  60000,
  100
)
if (!oneDone) problems.push('（前置）第一块一直没抽完，这一节没验到东西')
await evalJs(`window.__clickBar('暂停')`)
await sleep(1800)
await evalJs(HELPERS)

const pausedState = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const job = await store.getDistill(${JSON.stringify(resumeId)})
    const done = await store.listDistillChunks(${JSON.stringify(resumeId)})
    return JSON.stringify({
      status: job.status,
      doneChunks: job.doneChunks,
      total: job.totalChunks,
      doneMarkers: done.filter((c) => c.status === 'done').map((c) => c.marker),
      page: window.__pageText(),
    })
  })()`)
)
console.log('  暂停时：', JSON.stringify({ ...pausedState, doneMarkers: undefined, page: undefined }))
if (pausedState.status !== 'paused') problems.push('点了「暂停」没停下：' + pausedState.status)
if (pausedState.doneChunks < 1 || pausedState.doneChunks >= pausedState.total)
  problems.push('暂停时已完成的块数不合适，这一条没验到东西：' + pausedState.doneChunks)

await evalJs(`(window.__mock.slowExtract = false, true)`)
await evalJs(`window.__clickBar('接着跑')`)
const resumed = await waitUntil(`window.__pageText().includes('跑完了')`, 90000)
if (!resumed) problems.push('「接着跑」没跑完')
await sleep(1200)
await evalJs(HELPERS)

const resumeState = JSON.parse(
  await evalJs(`(async () => {
    const store = await import('/src/lib/store.ts')
    const job = await store.getDistill(${JSON.stringify(resumeId)})
    const extracts = window.__mock.calls.filter((c) =>
      c.system.includes('小说结构分析员。你的活儿是')
    )
    const perMarker = {}
    for (const call of extracts) perMarker[call.marker] = (perMarker[call.marker] || 0) + 1
    return JSON.stringify({
      status: job.status,
      done: job.doneChunks,
      total: job.totalChunks,
      extractCalls: extracts.length,
      perMarker,
    })
  })()`)
)
console.log('  接着跑完：', JSON.stringify({ ...resumeState, perMarker: undefined }))
console.log('  每块抽了几遍：', JSON.stringify(resumeState.perMarker))
console.log('  暂停时已经抽好的块：', JSON.stringify(pausedState.doneMarkers))

/*
 * ★ 核心断言：**暂停之前已经抽好的块，接着跑时不能重抽**。
 *
 * ⚠️ 别写成「总调用次数 === 块数」。暂停时那两块**正在跑**的块是被打断的
 *   （流被 abort 掉，结果没落库，状态还是 pending），接着跑时它们**应该**重抽一遍 ——
 *   那是正确行为，不是白花钱。所以只能盯「暂停时状态已经是 done 的那几块」。
 */
const redone = pausedState.doneMarkers.filter((marker) => (resumeState.perMarker[marker] || 0) > 1)
if (redone.length > 0)
  problems.push(`★ 暂停前已经抽好的块被重抽了（${redone.join('、')}）—— 白花钱`)
if (resumeState.extractCalls < resumeState.total)
  problems.push('抽取次数比块数还少，有块根本没抽过：' + resumeState.extractCalls)
if (resumeState.done !== resumeState.total) problems.push('接着跑之后还有块没抽成')
await shot('14-resume')

/* ============================================================ 【15】暗色 */

console.log('\n【15】暗色下的参照库')

await send('Emulation.setEmulatedMedia', {
  media: '',
  features: [{ name: 'prefers-color-scheme', value: 'dark' }],
})
await send('Emulation.setAutoDarkModeOverride', { enabled: true })
await goto('#/library', 2600)

const themeNow = await evalJs(`document.documentElement.dataset.theme || ''`)
if (themeNow !== 'dark') problems.push('跟随系统时没有切到暗色：' + themeNow)

const dark = JSON.parse(
  await evalJs(`(() => {
    const rgb = (c) => (c.match(/\\d+/g) || []).slice(0, 3).map(Number)
    const card = document.querySelector('.carditem') || document.querySelector('.hint-box')
    return JSON.stringify({
      bodyBg: rgb(getComputedStyle(document.body).backgroundColor),
      cardBg: rgb(getComputedStyle(card).backgroundColor),
      cardFg: rgb(getComputedStyle(card).color),
    })
  })()`)
)
console.log('  暗色：', JSON.stringify(dark))
if (dark.bodyBg[0] > 80) problems.push(`暗色下页面底色不够深（rgb(${dark.bodyBg})）`)
if (dark.cardBg[0] > 90) problems.push(`暗色下卡片不够深（rgb(${dark.cardBg})）`)
if (dark.cardFg[0] < 150) problems.push(`暗色下卡片文字太暗（rgb(${dark.cardFg})）`)
await check('参照库-暗色')
await shot('09-library-dark')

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
spawnSync('pkill', ['-f', 'cdp-profile-moxia-distill'])
process.exit(problems.length === 0 ? 0 : 1)
