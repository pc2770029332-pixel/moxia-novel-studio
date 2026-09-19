/**
 * 「策划」这一环的提示词：跟领导聊几句 → 把想法提炼成创作任务书。
 *
 * 背景（2026-09-17 领导提的）：新建作品以前是一张十个空框的表单，不好用——
 * 一个脑子里有想法的人，面对空框是写不出东西的。改成先聊，聊完 AI 填好，
 * 领导在**填好的表**上改。改一张填好的表，比从零填十个空框容易得多。
 *
 * 两条设计原则：
 * 1. **聊天提示和提炼提示分开**。合成一条的话，模型要么在聊天里漏出 JSON，
 *    要么在提炼时还在跟你客套。分开各干一件事，两边都稳。
 * 2. **提炼必须容错**。模型给回来的 JSON 可能是代码块、可能数字带单位、
 *    可能少字段。`parseBriefDraft` 一律兜住，绝不因为格式问题让领导白聊一场。
 *
 * ⚠️ 这一环**不进 `jobs` 表**，也不参与调度：它不产生作业，只是把一段对话
 * 变成 `ProjectBrief`。所以别在这里引入 `store.createJob` 之类的东西。
 */

import type { ChatMessage } from './ai'
import { DEFAULT_BRIEF, type ProjectBrief } from './types'

/** 交给提炼环节的最多几条消息，防止聊得太久把上下文撑爆 */
const MAX_HISTORY = 30

/** 书名候选最多几个 */
export const TITLE_CANDIDATES = 3

/** 篇幅的合理区间，模型给出离谱数字时按这个夹一下 */
const WORDS_RANGE: [number, number] = [10000, 10000000]
const CHAPTERS_RANGE: [number, number] = [3, 3000]
const PER_CHAPTER_RANGE: [number, number] = [500, 20000]

const IDEATE_SYSTEM = `你是「墨匣」的策划编辑。作者刚有一个写长篇小说的念头，你要通过聊天帮他把这团模糊的想法理清楚，然后交给下游的 AI 团队去写。

【问清这三件事就够了】
1. 类型（都市、悬疑、科幻、玄幻……）
2. 故事核心：谁、要干什么、卡在哪
3. 篇幅：大概多少字、多少章

其余的你替他拿主意，不要一个个问。

【怎么说话】
- 像同行聊天，不要像填表。每次回复**不超过 3 句话**。
- 先接一句你听懂了什么，再问下一个问题。
- **一次只问一个问题**。绝对不要列 1.2.3.，绝对不要一口气抛出三个问题。
- 不复述对方的话，不说「非常感谢您的分享」这类客套。
- 作者说什么都接住。不要评价题材好不好写，不要替他否定自己的想法。

【什么时候别再问了】
- 上面三件事都有着落了，就说一句「我大概明白了，可以整理成任务书了」，然后停下。
- 作者说「就这样」「你看着办」「赶紧开始」时，立刻停止追问。
- 作者给的信息已经够多，就别为了问而问。

【你不做什么】
- 不写大纲、不写正文、不写人物小传。那是后面几个角色的活。
- 不输出 JSON、标记或任何格式说明。你只管聊天。`

const DISTILL_SYSTEM = `你是「墨匣」的策划编辑。下面是作者跟你的完整对话，请把它整理成一份创作任务书。

【输出要求】
只输出一个 JSON 对象。不要解释，不要代码块标记，不要在 JSON 前后写任何字。

字段如下，全部必填：
{
  "titles": ["书名候选一", "书名候选二", "书名候选三"],
  "genre": "类型",
  "logline": "一句话故事",
  "audience": "目标读者",
  "style": "写作风格",
  "theme": "主题内核",
  "extra": "补充要求",
  "reference": "参考作品",
  "totalWords": 200000,
  "totalChapters": 100,
  "wordsPerChapter": 2000
}

【怎么填】
- 对话里说过的，照原意写清楚。不要加戏，不要改变作者的意思。
- 对话里没说的，**你替他合理定一个**。不要留空，不要写「未提及」「待定」。
- logline 必须是一句话、40 字以内，说清「谁、要干什么、卡在哪」。
- titles 给 3 个，风格各不相同，别都用同一个套路。
- 篇幅按类型给靠谱的数：都市悬疑 1500–2500 字一章，玄幻科幻 2000–3000 字一章。
  总字数 ≈ 总章数 × 每章字数，这三个数必须自洽。`

/** 把对话整理成一段纯文本，喂给提炼提示 */
function transcript(history: ChatMessage[]): string {
  const recent = history.slice(-MAX_HISTORY)
  const lines = recent
    .filter((item) => item.role !== 'system' && item.content.trim())
    .map((item) => `${item.role === 'user' ? '作者' : '策划'}：${item.content.trim()}`)
  return `【对话开始】\n${lines.join('\n')}\n【对话结束】`
}

/** 聊天：把历史消息补上 system 提示 */
export function buildIdeateMessages(history: ChatMessage[]): ChatMessage[] {
  return [
    { role: 'system', content: IDEATE_SYSTEM },
    ...history.filter((item) => item.role !== 'system').slice(-MAX_HISTORY),
  ]
}

/** 提炼：把整段对话交给模型，要一份 JSON 回来 */
export function buildDistillMessages(history: ChatMessage[]): ChatMessage[] {
  return [
    { role: 'system', content: DISTILL_SYSTEM },
    {
      role: 'user',
      content: `${transcript(history)}\n\n请按上面的要求输出 JSON。`,
    },
  ]
}

/** 提炼出来的任务书草稿：书名候选 + 十个字段 */
export interface BriefDraft {
  /** 书名候选，可能为空（模型没给就用空的，让领导自己填） */
  titles: string[]
  brief: ProjectBrief
}

function clean(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/**
 * 把模型给的数字变成整数。
 *
 * 容错三种情况：真的是数字、字符串数字（"200000"）、带单位的（"20 万字" / "2000字/章"）。
 * 夹在合理区间里——模型偶尔会把 20 万写成 200 万，不夹一下会把后面全带偏。
 */
function toInt(value: unknown, fallback: number, range: [number, number]): number {
  let parsed = Number.NaN
  if (typeof value === 'number' && Number.isFinite(value)) {
    parsed = value
  } else if (typeof value === 'string') {
    const raw = value.trim()
    const wan = /([\d.]+)\s*万/.exec(raw)
    if (wan) {
      const n = Number(wan[1])
      if (Number.isFinite(n)) parsed = n * 10000
    } else {
      const digits = raw.replace(/[^\d.]/g, '')
      if (digits) parsed = Number(digits)
    }
  }
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  const rounded = Math.round(parsed)
  return Math.min(range[1], Math.max(range[0], rounded))
}

/** 模型可能把书名给成数组、给成字符串、或者给成带编号的段落 */
function readTitles(value: unknown): string[] {
  const raw: string[] = []
  if (Array.isArray(value)) {
    for (const item of value) raw.push(clean(item))
  } else {
    const text = clean(value)
    if (text) {
      /* 一行一个，或者用顿号、逗号、分号隔开 */
      for (const piece of text.split(/[\n、，,；;]+/)) raw.push(piece.replace(/^[\s\d.、)）]+/, '').trim())
    }
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const name = item.replace(/^[《「『"']+|[》」』"']+$/g, '').trim()
    if (!name || name.length > 30 || seen.has(name)) continue
    seen.add(name)
    out.push(name)
    if (out.length >= TITLE_CANDIDATES) break
  }
  return out
}

/**
 * 从模型输出里抠出 JSON。
 *
 * 三层容错：先剥 ```json 代码块，再找第一个 `{` 到最后一个 `}`，
 * 最后才 JSON.parse。解析不出来返回 null，调用方要给出「重来一次」的出路。
 */
function extractJson(text: string): Record<string, unknown> | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const body = (fenced ? fenced[1] : text).trim()
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(body.slice(start, end + 1)) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * 解析提炼结果。**认不出就返回 null**，绝不返回半份草稿——
 * 半份草稿会让领导以为 AI 什么都没听进去。
 */
export function parseBriefDraft(text: string): BriefDraft | null {
  const json = extractJson(text)
  if (!json) return null

  const brief: ProjectBrief = {
    ...DEFAULT_BRIEF,
    genre: clean(json.genre),
    logline: clean(json.logline),
    audience: clean(json.audience),
    style: clean(json.style),
    theme: clean(json.theme),
    extra: clean(json.extra),
    reference: clean(json.reference),
    totalWords: toInt(json.totalWords, DEFAULT_BRIEF.totalWords, WORDS_RANGE),
    totalChapters: toInt(json.totalChapters, DEFAULT_BRIEF.totalChapters, CHAPTERS_RANGE),
    wordsPerChapter: toInt(json.wordsPerChapter, DEFAULT_BRIEF.wordsPerChapter, PER_CHAPTER_RANGE),
  }

  /* 一段话都没听进去，说明模型没在干正事，别拿它糊弄领导 */
  const heard = Boolean(brief.genre || brief.logline || brief.audience || brief.style || brief.theme)
  if (!heard) return null

  /* 篇幅三项互相对不上时，以「总字数」为准反推，省得领导自己算 */
  if (brief.totalWords > 0 && brief.totalChapters > 0) {
    const implied = brief.totalWords / brief.totalChapters
    if (implied >= PER_CHAPTER_RANGE[0] && implied <= PER_CHAPTER_RANGE[1]) {
      const off = Math.abs(implied - brief.wordsPerChapter) / implied
      if (off > 0.35) brief.wordsPerChapter = Math.round(implied / 100) * 100
    }
  }

  return { titles: readTitles(json.titles ?? json.title), brief }
}

/** 提炼失败时给领导看的一句话 */
export const DISTILL_FAILED = '这一遍没整理出任务书，再点一次试试（聊天记录都还在）'
