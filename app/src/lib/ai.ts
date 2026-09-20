/**
 * AI 调用客户端。
 *
 * 三条设计要点：
 * 1. 流式接收，边收边回调 —— 上层边收边存，网断了也不白跑。
 * 2. 支持「续写」：把已经收到的半截文本当作 AI 自己写的，让它接着往下写。
 * 3. 错误信息翻译成人话，手机上看得懂。
 *
 * 只用浏览器自带的 fetch / ReadableStream，不引任何第三方库。
 */

import type { AiConfig } from './types'

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface StreamOptions {
  config: AiConfig
  model: string
  messages: ChatMessage[]
  signal?: AbortSignal
  /** 每收到一段就回调：参数是这一段的新增内容与累计全文 */
  onDelta?: (chunk: string, full: string) => void
  /** 推理模型的思考过程，单独回调，不计入正文 */
  onReasoning?: (chunk: string, full: string) => void
  /** 已经收到的半截内容，续写时传入 */
  continueFrom?: string
  /** 覆盖本次的输出上限 */
  maxTokens?: number
  /**
   * 覆盖本次的温度。
   *
   * 抽取类任务（蒸馏）要低温 —— 它干的是「从原文里挑东西」，
   * 温度高了会开始「顺手润色」，抄出来的原文就不逐字了，引用校验全过不了。
   */
  temperature?: number
  /**
   * 让网关用 JSON 模式返回（`response_format: { type: 'json_object' }`）。
   *
   * ⚠️ **不少中转网关不认这个参数，会直接报 400。** 调用方必须准备好
   * 「带它试一次 → 失败就去掉它再试一次」的降级路径（`lib/distill/extract.ts` 里就是这么做的）。
   * 以前那个项目（`novelforge`）在这一点上踩过：网关不支持时只打了一条警告就返回空对象，
   * **整块内容被静默丢弃**，几十万字跑完才发现什么都没抽到。
   */
  jsonMode?: boolean
}

export type AiErrorKind =
  | 'config'
  | 'auth'
  | 'network'
  | 'server'
  /** 请求参数被网关拒绝（400）。★ 蒸馏靠它判断「网关不认 JSON 模式」→ 去掉重试 */
  | 'param'
  | 'empty'
  | 'aborted'

export class AiError extends Error {
  kind: AiErrorKind

  constructor(message: string, kind: AiErrorKind = 'server') {
    super(message)
    this.name = 'AiError'
    this.kind = kind
  }
}

/** 把用户填的网关地址补成完整的 chat/completions 地址 */
export function endpointOf(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '')
  if (!base) return ''
  if (/\/chat\/completions$/.test(base)) return base
  return base + '/chat/completions'
}

/**
 * 续写：把已经收到的文本当成 AI 的半截回复，再补一句「接着写」。
 * 比让模型「重新生成一遍」便宜得多，也不会重复已经写过的内容。
 */
export function buildContinuation(messages: ChatMessage[], received: string): ChatMessage[] {
  if (!received.trim()) return messages
  return [
    ...messages,
    { role: 'assistant', content: received },
    {
      role: 'user',
      content:
        '上一条回复在传输过程中被中断了。请从断掉的地方**接着往下写**：不要重复已经写过的任何内容，' +
        '不要重新开头，也不要写「好的」「继续如下」这类过渡语。直接接着上一句往下写，保持同样的格式。',
    },
  ]
}

/** 把一次失败翻译成手机上看得懂的话 */
export function describeAiError(error: unknown): string {
  if (error instanceof AiError) return error.message
  if (error instanceof Error) {
    if (error.name === 'AbortError') return '已停止'
    return error.message
  }
  return String(error)
}

function timeoutSignal(seconds: number, external?: AbortSignal): {
  signal: AbortSignal
  cleanup: () => void
} {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new AiError(`等了 ${seconds} 秒还没回应，先停下了`, 'network'))
  }, Math.max(5, seconds) * 1000)

  const forward = () => controller.abort(new AiError('已停止', 'aborted'))
  if (external) {
    if (external.aborted) forward()
    else external.addEventListener('abort', forward, { once: true })
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      external?.removeEventListener('abort', forward)
    },
  }
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    const text = await response.text()
    try {
      const json = JSON.parse(text) as { error?: { message?: string }; message?: string }
      return json.error?.message ?? json.message ?? text.slice(0, 200)
    } catch {
      return text.slice(0, 200)
    }
  } catch {
    return ''
  }
}

function explainStatus(status: number, detail: string): AiError {
  const tail = detail ? `（${detail}）` : ''
  if (status === 401 || status === 403) {
    if (detail.includes('1010')) {
      return new AiError('被网关前面的防护挡住了，通常是请求特征不像浏览器' + tail, 'auth')
    }
    return new AiError('密钥不对，或者这个密钥没有权限' + tail, 'auth')
  }
  if (status === 404) return new AiError('网关地址不对，检查一下「网关地址」有没有写错' + tail, 'config')
  if (status === 429) return new AiError('请求太频繁，被限流了，歇一会儿再试' + tail, 'server')
  /*
   * ★ 400 / 422 单独归一类（'param'），**别并进 'server'**。
   * 蒸馏要靠它区分「网关不认 `response_format` 这种参数」和「网关自己挂了」：
   * 前者去掉参数重试就能成，后者重试也是白搭。
   * 更早的写法是统统归 'server'，结果只能靠错误文案里有没有「400」来猜 —— 太脆。
   */
  if (status === 400 || status === 422) {
    return new AiError(`网关不接受这次请求的参数（${status}）${tail}`, 'param')
  }
  if (status >= 500) return new AiError(`网关出错了（${status}）${tail}`, 'server')
  return new AiError(`请求失败（${status}）${tail}`, 'server')
}

/**
 * 发起一次流式对话，返回模型输出的完整文本。
 * 中途断开时会把已收到的内容一并抛出在错误信息里由上层保存，不丢。
 */
export async function chatStream(options: StreamOptions): Promise<string> {
  const { config, model, messages, onDelta, onReasoning, continueFrom, maxTokens } = options

  const url = endpointOf(config.baseUrl)
  if (!url) throw new AiError('还没填「网关地址」，去设置里填一下', 'config')
  if (!config.apiKey.trim()) throw new AiError('还没填密钥，去设置里填一下', 'config')
  if (!model.trim()) throw new AiError('还没给这个环节指定模型，去设置里填一下', 'config')

  const body: Record<string, unknown> = {
    model,
    messages: continueFrom ? buildContinuation(messages, continueFrom) : messages,
    temperature: options.temperature ?? config.temperature,
    max_tokens: maxTokens ?? config.maxTokens,
    stream: true,
  }
  if (options.jsonMode) body.response_format = { type: 'json_object' }

  const { signal, cleanup } = timeoutSignal(config.timeout, options.signal)

  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey.trim()}`,
      },
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    cleanup()
    if (error instanceof AiError) throw error
    if (signal.aborted) throw new AiError('已停止', 'aborted')
    throw new AiError('连不上网关，检查一下手机网络，或者网关地址是否写对', 'network')
  }

  if (!response.ok) {
    const detail = await readErrorBody(response)
    cleanup()
    throw explainStatus(response.status, detail)
  }

  const contentType = response.headers.get('content-type') ?? ''
  const isStream = contentType.includes('text/event-stream') && response.body !== null

  try {
    if (!isStream) {
      /* 有些网关忽略 stream 参数，直接返回一整块 JSON */
      const text = await response.text()
      const json = JSON.parse(text) as {
        choices?: { message?: { content?: string } }[]
      }
      const content = json.choices?.[0]?.message?.content ?? ''
      if (!content.trim()) throw new AiError(emptyHint(config.maxTokens), 'empty')
      onDelta?.(content, content)
      return content
    }

    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let full = ''
    let reasoning = ''
    let finished = false

    while (!finished) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''

      for (const raw of lines) {
        const line = raw.trim()
        if (!line || line.startsWith(':')) continue
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') {
          finished = true
          break
        }
        let chunk: {
          choices?: { delta?: { content?: string; reasoning_content?: string } }[]
        }
        try {
          chunk = JSON.parse(payload)
        } catch {
          continue
        }
        const delta = chunk.choices?.[0]?.delta
        if (!delta) continue
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          reasoning += delta.reasoning_content
          onReasoning?.(delta.reasoning_content, reasoning)
        }
        if (typeof delta.content === 'string' && delta.content) {
          full += delta.content
          onDelta?.(delta.content, full)
        }
      }
    }

    /* ★ 用户点了「停下」的时候，浏览器会把还没读完的流直接收掉：
       reader.read() 会返回 done=true，看起来跟「正常读完」一模一样。
       不在这里拦一下的话，半截内容会被当成「跑完了」，作业被标成 done。 */
    if (signal.aborted) throw new AiError('已停止', 'aborted')

    try {
      await reader.cancel()
    } catch {
      /* 已经读完，忽略 */
    }

    if (!full.trim()) {
      /* 只有思考没有正文，多半是输出上限被思考吃光了 */
      if (reasoning) throw new AiError(emptyHint(config.maxTokens), 'empty')
      throw new AiError('模型返回了空白内容，换一个模型或再试一次', 'empty')
    }

    return full
  } catch (error) {
    if (error instanceof AiError) throw error
    if (signal.aborted) throw new AiError('已停止', 'aborted')
    throw new AiError('接收过程中断线了', 'network')
  } finally {
    cleanup()
  }
}

function emptyHint(maxTokens: number): string {
  return (
    `模型只思考没写出正文——多半是「单次输出上限」给小了（现在是 ${maxTokens}）。` +
    '推理模型会先花掉一部分额度思考，去设置里把它调大再试。'
  )
}

/**
 * 测一下网关通不通。只看能不能正常对话，不校验内容质量。
 * 用很小的输出上限，省额度。
 */
export async function testConnection(
  config: AiConfig,
  model: string,
  signal?: AbortSignal
): Promise<string> {
  const target = model.trim() || config.defaultModel.trim()
  const reply = await chatStream({
    config,
    model: target,
    messages: [{ role: 'user', content: '回复两个字：收到' }],
    maxTokens: 2000,
    signal,
  })
  return reply.trim().slice(0, 40)
}

function modelsEndpoint(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '')
  if (/\/chat\/completions$/.test(base)) return base.replace(/\/chat\/completions$/, '/models')
  if (/\/models$/.test(base)) return base
  return base + '/models'
}

/**
 * 拉取网关支持的模型列表（OpenAI 兼容的 GET /models）。
 * 有了它，用户不用手打模型名，从列表里挑就行。
 */
export async function listModels(config: AiConfig, signal?: AbortSignal): Promise<string[]> {
  const url = modelsEndpoint(config.baseUrl)
  if (!url) throw new AiError('还没填「网关地址」，去设置里填一下', 'config')
  if (!config.apiKey.trim()) throw new AiError('还没填密钥，去设置里填一下', 'config')

  const { signal: timed, cleanup } = timeoutSignal(Math.min(60, config.timeout), signal)

  let response: Response
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${config.apiKey.trim()}` },
      signal: timed,
    })
  } catch (error) {
    cleanup()
    if (error instanceof AiError) throw error
    throw new AiError('拉取模型列表失败，检查一下网络和网关地址', 'network')
  }

  if (!response.ok) {
    const detail = await readErrorBody(response)
    cleanup()
    throw explainStatus(response.status, detail)
  }

  try {
    const json = (await response.json()) as { data?: { id?: string }[] }
    const ids = (json.data ?? [])
      .map((item) => (typeof item.id === 'string' ? item.id.trim() : ''))
      .filter((id) => id.length > 0)
    const unique = Array.from(new Set(ids))
    if (unique.length === 0) throw new AiError('网关没有返回任何模型', 'server')
    return unique.sort((a, b) => a.localeCompare(b))
  } catch (error) {
    if (error instanceof AiError) throw error
    throw new AiError('模型列表格式看不懂，这个网关可能不是 OpenAI 兼容接口', 'config')
  } finally {
    cleanup()
  }
}
