/**
 * AI 底座验收：`npm run verify:ai`
 *
 * 起一个 vite 开发服务器，在真实浏览器里动态 import 真源码，
 * 注入假的网关，检查这几件事：
 *   1. 设置页的 AI 配置界面齐不齐、有没有横向溢出
 *   2. 流式接收能不能正确拼出文本
 *   3. 网关忽略 stream 参数时能不能兜底
 *   4. 断线续写有没有把「已写好的部分」带给模型
 *   5. 模型列表能不能拉取、去重、排序
 *   6. 报错能不能翻译成人话
 *   7. 界面上真的点一次「测试连接」走不走得通
 *
 * 全程不碰真实网关，不花额度。
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = 9334
const DEV_PORT = 5199
const PROFILE = '/tmp/cdp-profile-moxia-ai'
const OUT = '/tmp/moxia-ai-probe'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const problems = []

spawnSync('pkill', ['-f', 'cdp-profile-moxia-ai'])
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
process.on('uncaughtException', (error) => {
  console.log('脚本崩了：', error.message)
  cleanup()
  spawnSync('pkill', ['-f', 'cdp-profile-moxia-ai'])
  process.exit(1)
})
process.on('unhandledRejection', (error) => {
  console.log('脚本崩了：', error?.message ?? error)
  cleanup()
  spawnSync('pkill', ['-f', 'cdp-profile-moxia-ai'])
  process.exit(1)
})

async function waitFor(url, timeoutMs) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const response = await fetch(url)
      if (response.ok) return true
    } catch {
      /* 还没起来 */
    }
    await sleep(300)
  }
  return false
}

const devReady = await waitFor(`http://127.0.0.1:${DEV_PORT}/`, 45000)
if (!devReady) {
  console.log('开发服务器没起来')
  cleanup()
  process.exit(1)
}
console.log('开发服务器就绪')

await sleep(1500)

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const target = targets.find((item) => item.type === 'page')
ws = new WebSocket(target.webSocketDebuggerUrl)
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

await send('Page.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', {
  width: 390,
  height: 844,
  deviceScaleFactor: 3,
  mobile: true,
})
await send('Page.navigate', { url: `http://127.0.0.1:${DEV_PORT}/#/settings` })
await sleep(3000)

/* ---------------------------------------------------------- 一、界面检查 */

console.log('\n【1】设置页界面')

const ui = await evalJs(`(() => {
  const text = document.body.innerText
  const inputs = [...document.querySelectorAll('.input')]
  const password = inputs.filter((n) => n.type === 'password')
  const labels = [...document.querySelectorAll('.row__label')].map((n) => n.textContent.trim())
  return {
    hasAiSection: text.includes('AI 创作'),
    hasGateway: labels.includes('网关地址'),
    hasKey: labels.includes('密钥'),
    hasDefaultModel: labels.includes('默认模型'),
    roleCount: ['大纲师','规划师','细纲师','主笔','润色师','记忆官'].filter((r) => text.includes(r)).length,
    passwordFields: password.length,
    hasTestButton: text.includes('测试连接'),
    hasAdvanced: text.includes('AI 高级设置'),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
})()`)

console.log('  AI 区块：', ui.hasAiSection)
console.log('  网关/密钥/默认模型：', ui.hasGateway, ui.hasKey, ui.hasDefaultModel)
console.log('  六个角色齐全：', ui.roleCount, '/ 6')
console.log('  密钥框是密码型：', ui.passwordFields >= 1)
console.log('  有测试连接按钮：', ui.hasTestButton)
console.log('  有高级设置：', ui.hasAdvanced)
console.log('  横向溢出：', ui.overflow, 'px')

if (!ui.hasAiSection) problems.push('设置页没有 AI 区块')
if (!ui.hasGateway || !ui.hasKey || !ui.hasDefaultModel) problems.push('AI 三个必填项不齐')
if (ui.roleCount !== 6) problems.push('六个角色的模型配置没配齐')
if (ui.passwordFields < 1) problems.push('密钥输入框没有隐藏')
if (!ui.hasTestButton) problems.push('没有测试连接按钮')
if (ui.overflow > 0) problems.push('设置页横向溢出 ' + ui.overflow + 'px')

await shot('settings-ai-top')

/* ---------------------------------------------------------- 二、逻辑检查 */

console.log('\n【2】AI 底座逻辑（注入假网关）')

const probe = `
(async () => {
  const results = []
  const mod = await import('/src/lib/ai.ts')

  const config = {
    baseUrl: 'https://mock.local/v1',
    apiKey: 'sk-test',
    defaultModel: 'mock-model',
    roleModels: { outline:'', planner:'', detailer:'', writer:'', polisher:'', memory:'' },
    temperature: 0.8,
    maxTokens: 1000,
    timeout: 20,
  }

  window.__mock = { mode: 'sse', lastBody: null, lastUrl: '' }
  const realFetch = window.fetch
  window.fetch = async (url, init) => {
    window.__mock.lastUrl = String(url)
    if (init && init.body) { try { window.__mock.lastBody = JSON.parse(init.body) } catch (e) {} }
    const mode = window.__mock.mode
    if (mode === 'error401') {
      return new Response(JSON.stringify({ error: { message: 'Invalid token' } }),
        { status: 401, headers: { 'content-type': 'application/json' } })
    }
    if (mode === 'models') {
      return new Response(JSON.stringify({ data: [{ id: 'gpt-4o' }, { id: 'deepseek-v4' }, { id: 'gpt-4o' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (mode === 'json') {
      return new Response(JSON.stringify({ choices: [{ message: { content: '整块返回的内容' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const pieces = ['雨', '下得', '没有', '道理', '。']
    const body = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder()
        for (const piece of pieces) {
          controller.enqueue(enc.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: piece } }] }) + '\\n\\n'))
        }
        controller.enqueue(enc.encode('data: [DONE]\\n\\n'))
        controller.close()
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }

  try {
    let rounds = 0
    const text = await mod.chatStream({
      config, model: 'mock-model',
      messages: [{ role: 'user', content: '写一句' }],
      onDelta: () => { rounds += 1 },
    })
    results.push({ name: '流式解析', ok: text === '雨下得没有道理。', detail: '分 ' + rounds + ' 段收到，拼出「' + text + '」' })
  } catch (e) { results.push({ name: '流式解析', ok: false, detail: String(e && e.message || e) }) }

  try {
    window.__mock.mode = 'json'
    const text = await mod.chatStream({ config, model: 'mock-model', messages: [{ role: 'user', content: '写一句' }] })
    results.push({ name: '非流式兜底', ok: text === '整块返回的内容', detail: '收到「' + text + '」' })
  } catch (e) { results.push({ name: '非流式兜底', ok: false, detail: String(e && e.message || e) }) }

  window.__mock.mode = 'sse'
  try {
    await mod.chatStream({
      config, model: 'mock-model',
      messages: [{ role: 'user', content: '写一句' }],
      continueFrom: '他推开门，',
    })
    const sent = window.__mock.lastBody.messages
    const hasAssistant = sent.some((m) => m.role === 'assistant' && m.content === '他推开门，')
    const hasNudge = sent.some((m) => m.role === 'user' && String(m.content).includes('接着往下写'))
    results.push({
      name: '断线续写',
      ok: hasAssistant && hasNudge,
      detail: '共 ' + sent.length + ' 条对话；带半截回复 ' + hasAssistant + '；带「接着写」指令 ' + hasNudge,
    })
  } catch (e) { results.push({ name: '断线续写', ok: false, detail: String(e && e.message || e) }) }

  try {
    window.__mock.mode = 'models'
    const list = await mod.listModels(config)
    results.push({ name: '拉取模型列表', ok: list.length === 2 && list[0] === 'deepseek-v4', detail: JSON.stringify(list) })
  } catch (e) { results.push({ name: '拉取模型列表', ok: false, detail: String(e && e.message || e) }) }

  try {
    window.__mock.mode = 'error401'
    await mod.chatStream({ config, model: 'mock-model', messages: [{ role: 'user', content: 'hi' }] })
    results.push({ name: '错误翻译', ok: false, detail: '本该报错却成功了' })
  } catch (e) {
    const message = mod.describeAiError(e)
    results.push({ name: '错误翻译', ok: message.includes('密钥'), detail: message })
  }

  const endpoint = mod.endpointOf('https://x.test/v1')
  results.push({ name: '地址补全', ok: endpoint === 'https://x.test/v1/chat/completions', detail: endpoint })

  window.fetch = realFetch
  return results
})()
`

const results = await evalJs(probe)
for (const item of results) {
  console.log(`  ${item.ok ? '✓' : '✗'} ${item.name}：${item.detail}`)
  if (!item.ok) problems.push('逻辑检查失败：' + item.name)
}

/* ---------------------------------------------------------- 三、跑一次真界面 */

console.log('\n【3】界面上真的点一次「测试连接」')

await evalJs(`(() => {
  const inputs = [...document.querySelectorAll('.input')]
  const setValue = (node, value) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(node, value)
    node.dispatchEvent(new Event('input', { bubbles: true }))
  }
  setValue(inputs[0], 'https://mock.local/v1')
  setValue(inputs[1], 'sk-test-key')
  setValue(inputs[2], 'mock-model')
  return true
})()`)
await sleep(400)

/* 把假网关重新装回去，让界面上的按钮也走假网关 */
await evalJs(`(() => {
  window.__mock = { mode: 'sse' }
  window.fetch = async () => {
    const body = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder()
        controller.enqueue(enc.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: '收到' } }] }) + '\\n\\n'))
        controller.enqueue(enc.encode('data: [DONE]\\n\\n'))
        controller.close()
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  return true
})()`)

await evalJs(`window.__byText = (selector, text) => [...document.querySelectorAll(selector)].find((n) => n.textContent.trim() === text)`)
await evalJs(`window.__byText('button', '测试连接').click(); true`)
await sleep(2000)

const testOutcome = await evalJs(`document.body.innerText.includes('通了')`)
const testText = await evalJs(`(() => {
  const nodes = [...document.querySelectorAll('.row__hint')].map((n) => n.textContent.trim())
  return nodes.find((t) => t.includes('通了') || t.includes('没通')) || '(没有结果)'
})()`)
console.log('  点完按钮显示：', testText)
if (!testOutcome) problems.push('界面上点「测试连接」没有成功')

await shot('settings-ai-tested')

/* ---------------------------------------------------------- 收尾 */

const overflowAfter = await evalJs(
  `document.documentElement.scrollWidth - document.documentElement.clientWidth`
)
console.log('\n  横向溢出（操作后）：', overflowAfter, 'px')
if (overflowAfter > 0) problems.push('操作后横向溢出 ' + overflowAfter + 'px')

console.log('\n【4】运行时错误')
if (consoleErrors.length === 0) console.log('  无')
else consoleErrors.forEach((item) => console.log('  ' + item))

console.log('\n===== 结论 =====')
if (problems.length === 0 && consoleErrors.length === 0) {
  console.log('  全部通过')
} else {
  problems.forEach((item) => console.log('  ✗ ' + item))
}

cleanup()
spawnSync('pkill', ['-f', 'cdp-profile-moxia-ai'])
console.log('\n截图在', OUT)
process.exit(problems.length > 0 || consoleErrors.length > 0 ? 1 : 0)
