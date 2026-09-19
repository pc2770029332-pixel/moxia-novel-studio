/**
 * 「策划」会话：聊天记录、提炼、草稿暂存。
 *
 * 和流水线六个环节最大的不同：**这一环不落 `jobs` 表**。
 * 它不产生作业、没有进度、没有「收下」这一步，只是把一段对话变成一份
 * `ProjectBrief`。走 jobs 表的话，调度器 `nextTask()` 会把它当成一个待办环节，
 * 整个流水线就乱了。
 *
 * 聊天记录存在 `meta` 表的 `ideate-session` 里：手机上聊到一半被杀掉、或者
 * 退出去接个电话，回来还能接着聊。**建完书就清掉**（见 `Ideate.tsx`）。
 */

import { AiError, chatStream, type ChatMessage } from './ai'
import { apiKeyForRole, baseUrlForRole, currentAiConfig, endpointForRole, modelForRole } from './aiConfig'
import {
  buildDistillMessages,
  buildIdeateMessages,
  DISTILL_FAILED,
  parseBriefDraft,
  type BriefDraft,
} from './ideatePrompt'
import { deleteMeta, getMeta, setMeta } from './store'

const META_KEY = 'ideate-session'

/**
 * 聊天一次最多输出多少 token。
 *
 * 聊天回复只有两三句话，不需要默认那个 32000——给大了模型会啰嗦，
 * 而且推理模型会先把额度花在思考上，等半天才出第一句。4000 够用还快。
 */
const CHAT_MAX_TOKENS = 4000

/** 提炼只吐一个 JSON，但推理模型要留思考额度 */
const DISTILL_MAX_TOKENS = 8000

export interface IdeateSession {
  messages: ChatMessage[]
  /** 提炼出来的草稿。领导改完点了「开工」之后才变成真书 */
  draft: BriefDraft | null
  updatedAt: number
}

export const EMPTY_SESSION: IdeateSession = { messages: [], draft: null, updatedAt: 0 }

/** 「策划」这一环能不能跑：网关、密钥、模型三样都要有（各自回落默认那套） */
export function plannerReady(): boolean {
  const config = currentAiConfig()
  return Boolean(
    baseUrlForRole(config, 'ideator').trim() &&
      apiKeyForRole(config, 'ideator').trim() &&
      modelForRole(config, 'ideator').trim()
  )
}

/** 领导还没配好 AI 时，缺的是哪一项 */
export function plannerMissing(): string {
  const config = currentAiConfig()
  if (!baseUrlForRole(config, 'ideator').trim()) return '网关地址'
  if (!apiKeyForRole(config, 'ideator').trim()) return '密钥'
  return '模型'
}

export async function loadSession(): Promise<IdeateSession> {
  const saved = await getMeta<Partial<IdeateSession>>(META_KEY, {})
  return {
    messages: Array.isArray(saved.messages) ? saved.messages.filter(isMessage) : [],
    draft: saved.draft ?? null,
    updatedAt: typeof saved.updatedAt === 'number' ? saved.updatedAt : 0,
  }
}

function isMessage(value: unknown): value is ChatMessage {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<ChatMessage>
  const roleOk = item.role === 'user' || item.role === 'assistant' || item.role === 'system'
  return roleOk && typeof item.content === 'string'
}

export async function saveSession(session: IdeateSession): Promise<void> {
  await setMeta(META_KEY, { ...session, updatedAt: Date.now() })
}

/** 建完书、或者领导主动重开一局时调用 */
export async function clearSession(): Promise<void> {
  await deleteMeta(META_KEY)
}

/**
 * 问一句，把模型的回复流式收回来。
 *
 * `onDelta` 每收到一段就回调（累计全文），页面拿它做「字一个个冒出来」。
 * 中途停下会抛 `AiError('已停止')`，**已经收到的半截内容在调用方手里**，
 * 由页面决定怎么处理——这里的策略是保留，接着聊还能接上。
 */
export async function askPlanner(options: {
  history: ChatMessage[]
  signal?: AbortSignal
  onDelta?: (chunk: string, full: string) => void
}): Promise<string> {
  const config = currentAiConfig()
  return chatStream({
    config: endpointForRole(config, 'ideator'),
    model: modelForRole(config, 'ideator'),
    messages: buildIdeateMessages(options.history),
    maxTokens: CHAT_MAX_TOKENS,
    signal: options.signal,
    onDelta: options.onDelta,
  })
}

/**
 * 把整段对话提炼成任务书。
 *
 * 模型不按格式回、或者回了一段空话，一律抛错——**绝不返回半份草稿**，
 * 否则领导会以为 AI 什么都没听进去。
 */
export async function distill(options: {
  history: ChatMessage[]
  signal?: AbortSignal
}): Promise<BriefDraft> {
  const config = currentAiConfig()
  const text = await chatStream({
    config: endpointForRole(config, 'ideator'),
    model: modelForRole(config, 'ideator'),
    messages: buildDistillMessages(options.history),
    maxTokens: DISTILL_MAX_TOKENS,
    signal: options.signal,
  })
  const draft = parseBriefDraft(text)
  if (!draft) throw new AiError(DISTILL_FAILED, 'empty')
  return draft
}
