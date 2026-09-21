/**
 * 蒸馏第二步：从一块正文里抽出五类素材。
 *
 * ★ 这一块有三件事必须做对，每一件都是从 `novelforge` 的教训里来的：
 *
 * 1. **引用必须逐字抄，抽完立刻核**（做法学自 Google 的 LangExtract）。
 *    每条素材都要求模型附一句原文引用，抽完拿原文 `includes` 一遍，
 *    核不到的直接丢掉。这是防「模型脑补」唯一有效的手段 ——
 *    不核的话，抽出来的东西看着都像那么回事，其实一半是编的，
 *    用进提示词就把新书带沟里了。
 *
 * 2. **JSON 模式要能降级**。不少中转网关不认 `response_format`，直接报 400。
 *    `novelforge` 就栽在这里：网关不支持时只打了一条警告就返回空对象，
 *    **整块内容被静默丢弃**，几十万字跑完才发现什么都没抽到。
 *    这里改成「带它试一次 → 400 就去掉再试一次」，**绝不静默返回空**。
 *
 * 3. **宽容解析**。模型返回的 JSON 常带 ``` 围栏、前后废话，长输出还会被截断。
 *    三层兜底：去围栏整段解析 → 截大括号 → 砍掉残缺元素再补括号。
 */

import { AiError, chatStream, type ChatMessage } from '../ai'
import type {
  AiConfig,
  DistillChunkPayload,
  DistillDepth,
  RawCausal,
  RawCharacter,
  RawEvent,
  RawScene,
  RawWorld,
} from '../types'
import { NARRATIVE_FUNCS, SCENE_TYPES, WORLD_KINDS } from '../types'
import type { BookChunk } from './split'

/**
 * 抽取时给模型的输出上限。
 *
 * 比正文环节要得多：一块 4000 字的原文，五类素材加上 300~800 字的原文片段，
 * 输出三四千字很正常。给少了会被**从中间截断**，救回来也只剩一半。
 */
export const EXTRACT_MAX_TOKENS = 8000

/** 抽取要低温 —— 温度高了模型会「顺手润色」，抄出来的原文就不逐字了 */
export const EXTRACT_TEMPERATURE = 0.2

/** 单条引用的长度上限（防模型把整块原文抄回来当引用） */
const MAX_QUOTE = 400
/** 场景范文片段的长度上限 */
const MAX_EXCERPT = 1500
/** 每类每块最多收几条 —— 宁少勿滥，多了合并阶段也消化不了 */
const MAX_PER_KIND = 10

/* ------------------------------------------------------------------ 提示词 */

/**
 * 让模型从原文里挑东西，**不许改写、不许推断**。
 *
 * ⚠️ 场景类型和叙事功能**必须给闭集**。不给的话模型会自创名字
 * （「紧张的对话」「决裂时刻」…），后面按类型匹配就一条也命中不了，
 * 整个「按需参考」的机制直接失效。
 */
const EXTRACT_SYSTEM = [
  '你是一个小说结构分析员。你的活儿是**从给出的原文里挑东西**，不是评论，不是总结，不是改写。',
  '',
  '三条铁律，违反任何一条这次输出就作废：',
  '1. **凡是要引用原文的地方，必须逐字照抄**，一个字都不能改、不能补、不能省略。',
  '   标点也要照抄（原文是「，」就写「，」，不要换成「,」）。',
  '2. **原文里没写的东西，一律不要写。** 不要根据常识补全，不要推理出「他应该是这么想的」。',
  '   看不出来的，就留空。',
  '3. **只输出一个 JSON 对象**，不要写任何解释、前言、结语，不要用 ``` 包起来。',
  '',
  '宁可少抽几条，也不要凑数。抽错一条，比少抽十条更麻烦。',
].join('\n')

/** 这一档深度要抽哪几类 */
export function wantedKinds(depth: DistillDepth): string[] {
  if (depth === 'fast') return ['characters', 'world', 'scenes']
  return ['characters', 'world', 'scenes', 'causals', 'events']
}

const KIND_DESC: Record<string, string> = {
  characters: [
    '「characters」人物：这一段里**露过脸、有名字或明确称呼**的人物。',
    '  · name：称呼（原文里怎么叫就怎么写，别改成全名）',
    '  · role：他在这一段里的身份或作用，一句话',
    '  · traits：性格特征，只写原文能看出来的',
    '  · deeds：他这一段做了什么',
    '  · quote：能证明这个人性格的**一句原文**，10~30 字，逐字抄',
  ].join('\n'),
  world: [
    '「world」世界观：这一段提到的**组织、地点、规则、专有名词、重要物品**。',
    '  · item：条目名',
    '  · kind：只能是这六个之一 —— ' + WORLD_KINDS.join(' / '),
    '  · quote：提到它的那句原文，10~30 字，逐字抄',
  ].join('\n'),
  scenes: [
    '「scenes」场景范文：**这一段里写得最值得学的一个完整场面**。这是最重要的一类。',
    '  · sceneType：从下面【场景类型】里**原样选一个**，不要自己造词',
    '  · func：从下面【叙事功能】里**原样选一个**，不要自己造词',
    '  · situation：这是什么场面、谁跟谁、为什么事，一两句',
    '  · excerpt：把那个场面的原文**整段逐字抄下来**，300~800 字。',
    '    ⚠️ 这一项最要紧：**一个字都不许改**。不要为了通顺调整语序，不要省略号省略中间。',
    '    如果场面很长，就抄最精彩的 800 字以内，也要是连续的一段，不许跳着抄。',
    '  · craft：**这段好在哪、值得学什么**，一两句。',
    '    要具体到手法：是「前半段一直让主角占上风，反转只用三句话」，',
    '    而不是「写得很好，很精彩」这种废话。**没有这一句，主笔看了也学不会。**',
  ].join('\n'),
  causals: [
    '「causals」因果链：这一段里**一个人的行为，以及这个行为为什么说得通**。',
    '  ★ 这一类专门治「AI 写的人物做事不合常理」。要的是「处境 → 行为 → 动机」。',
    '  · situation：他当时处在什么处境',
    '  · behavior：他做了什么',
    '  · why：他为什么这么做 —— **动机必须能从原文看出来**，看不出来就别写这条',
    '  · consequence：这个行为导致了什么',
    '  · quote：支撑「动机」的那句原文，10~30 字，逐字抄',
  ].join('\n'),
  events: [
    '「events」情节节点：这一段发生的事，一条一句话。',
    '  · summary：发生了什么',
    '  · characters：涉及谁',
    '  · quote：代表这件事的原文，10~30 字，逐字抄',
  ].join('\n'),
}

export interface ExtractInput {
  config: AiConfig
  model: string
  chunk: BookChunk
  /** 上一块的结尾。**只用来帮模型认指代**（「他」是谁），不要抽它的内容 */
  prev: string
  depth: DistillDepth
  signal?: AbortSignal
}

function sceneTypeList(): string {
  const byGroup = new Map<string, string[]>()
  for (const item of SCENE_TYPES) {
    const list = byGroup.get(item.group) ?? []
    list.push(item.name)
    byGroup.set(item.group, list)
  }
  return Array.from(byGroup.entries())
    .map(([group, names]) => `${group}：${names.join('、')}`)
    .join('\n')
}

/** 拼抽取用的对话消息。导出是为了单测能直接查提示词里有没有写全约束 */
export function buildExtractMessages(input: ExtractInput): ChatMessage[] {
  const kinds = wantedKinds(input.depth)
  const skeleton = kinds
    .map((key) => {
      if (key === 'characters') {
        return '  "characters": [{"name":"","role":"","traits":[],"deeds":[],"quote":""}]'
      }
      if (key === 'world') return '  "world": [{"item":"","kind":"","quote":""}]'
      if (key === 'scenes') {
        return '  "scenes": [{"sceneType":"","func":"","situation":"","excerpt":"","craft":""}]'
      }
      if (key === 'causals') {
        return '  "causals": [{"situation":"","behavior":"","why":"","consequence":"","quote":""}]'
      }
      return '  "events": [{"summary":"","characters":[],"quote":""}]'
    })
    .join(',\n')

  const parts: string[] = []

  parts.push(
    `下面是一本小说的正文片段，位置标记：${input.chunk.marker}。`,
    '请把它里面值得别的书写同类场面时参考的东西挑出来。',
    ''
  )

  if (input.prev.trim()) {
    parts.push(
      '【上一段的结尾（仅供辨认指代，不要从这里抽任何东西）】',
      input.prev.trim(),
      '',
      '⚠️ 上面这一段是给你认「他」「那老头」指的是谁用的。',
      '**不要从它里面抽任何素材**，也不要把它算进下面的原文里。',
      ''
    )
  }

  parts.push('【要抽的几类】', '')
  for (const key of kinds) parts.push(KIND_DESC[key], '')

  parts.push(
    '【场景类型（sceneType 只能从这里选）】',
    sceneTypeList(),
    '',
    '【叙事功能（func 只能从这里选）】',
    NARRATIVE_FUNCS.map((f) => f.name).join('、'),
    '',
    `【每类最多 ${MAX_PER_KIND} 条】挑不出来就返回空数组，**不要凑数**。`,
    '',
    '【原文】',
    '<<<原文开始',
    input.chunk.text,
    '原文结束>>>',
    '',
    '【输出格式】只输出一个 JSON 对象，结构如下（没让你抽的那几类不要出现）：',
    '{',
    skeleton,
    '}',
    '',
    '再提醒一遍：所有 quote / excerpt 都必须是上面【原文】里**逐字存在**的连续文字。',
    '抄不准就别写这一条 —— 我们会拿原文核对，对不上的一律作废。'
  )

  return [
    { role: 'system', content: EXTRACT_SYSTEM },
    { role: 'user', content: parts.join('\n') },
  ]
}

/* -------------------------------------------------------------- 宽容解析 */

/** 去掉 ```json ... ``` 围栏（模型很爱加） */
function stripFence(text: string): string {
  const trimmed = text.trim()
  const fenced = /^```[a-zA-Z]*\s*\n([\s\S]*?)\n?\s*```$/.exec(trimmed)
  if (fenced) return fenced[1].trim()
  /* 只有开头有围栏、结尾被截断的情况 */
  const openOnly = /^```[a-zA-Z]*\s*\n([\s\S]*)$/.exec(trimmed)
  if (openOnly) return openOnly[1].trim()
  return trimmed
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/**
 * 把「被截断的 JSON」救回来：砍掉最后一个不完整的元素，再把没闭合的括号补上。
 *
 * 为什么值得救：模型输出长的时候**经常从中间被切断**，
 * 如果整段丢掉，前面抽好的东西也一起没了 —— 那是白花的钱。
 *
 * 救不回来就返回空串：**宁可不要，也不要瞎猜**。
 */
export function repairTruncated(text: string): string {
  const stack: string[] = []
  let inString = false
  let escaped = false
  /** 最后一个安全的切点（后面跟的是完整元素），以及切的时候栈有多深 */
  let cut = -1
  let cutDepth = 0

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{' || ch === '[') stack.push(ch)
    else if (ch === '}' || ch === ']') stack.pop()
    else if (ch === ',' && stack.length > 0) {
      cut = i
      cutDepth = stack.length
    }
  }

  /*
   * ⚠️ 判断顺序很要紧：**先看有没有安全切点，再看有没有切在字符串中间**。
   *
   * 写反了会怎样：模型输出被截断时，最后一条几乎总是切在某个字符串中间
   * （「…"quote":"老周已经坐在角落里」），于是永远走「切在字符串中间 → 放弃」这一支，
   * 前面明明抽好的几条也一起丢掉。那是白花的钱。
   * 切点本身一定在字符串外面（见下面只在不 inString 时才记 cut），
   * 所以从切点砍掉，那条残缺的记录就整体不要了，前面的都能保住。
   */
  if (stack.length === 0) return text
  if (cut < 0) return ''

  const closers = stack
    .slice(0, cutDepth)
    .reverse()
    .map((open) => (open === '{' ? '}' : ']'))
    .join('')
  return text.slice(0, cut) + closers
}

/**
 * 从模型返回里挖出那个 JSON 对象。挖不出来返回 null。
 *
 * 三层，从最严格到最宽容：
 * 1. 去掉围栏，整段解析
 * 2. 从第一个 `{` 截到最后一个 `}` 再解析
 * 3. 从第一个 `{` 截到末尾，砍掉残缺元素、补上括号再解析
 */
export function parseLooseJson(raw: string): unknown {
  if (!raw || !raw.trim()) return null

  const stripped = stripFence(raw)

  const direct = tryParse(stripped)
  if (direct !== undefined) return direct

  const first = stripped.indexOf('{')
  if (first < 0) return null

  const last = stripped.lastIndexOf('}')
  if (last > first) {
    const sliced = tryParse(stripped.slice(first, last + 1))
    if (sliced !== undefined) return sliced
  }

  const tail = stripped.slice(first)
  const repaired = repairTruncated(tail)
  if (repaired) {
    const parsed = tryParse(repaired)
    if (parsed !== undefined) return parsed
  }

  return null
}

/* ------------------------------------------------------------ 取值 + 收敛 */

function str(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function strList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    const one = str(value)
    return one ? [one] : []
  }
  return value.map(str).filter((item) => item.length > 0)
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (value && typeof value === 'object') return [value]
  return []
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text
}

function pick(raw: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (raw[key] !== undefined && raw[key] !== null) return raw[key]
  }
  return undefined
}

/**
 * 把模型返回的对象收成规整的 `DistillChunkPayload`。
 *
 * 模型经常：字段名大小写不一样、数组给成单个对象、数字给成字符串。
 * 这里全部兜住 —— **能救就救，救不了就丢这一条**，绝不让一个畸形字段把整块炸掉。
 */
export function normalizePayload(json: unknown): DistillChunkPayload {
  const root = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>

  const characters: RawCharacter[] = []
  for (const item of asArray(pick(root, 'characters', 'Characters', 'people')).slice(
    0,
    MAX_PER_KIND
  )) {
    const row = (item ?? {}) as Record<string, unknown>
    const name = str(pick(row, 'name', '姓名', '称呼'))
    if (!name) continue
    characters.push({
      name,
      role: str(pick(row, 'role', '身份', '作用')),
      traits: strList(pick(row, 'traits', '性格', '特征')),
      deeds: strList(pick(row, 'deeds', '行为', '做了什么')),
      quote: clip(str(pick(row, 'quote', '引用', '原文')), MAX_QUOTE),
    })
  }

  const world: RawWorld[] = []
  for (const item of asArray(pick(root, 'world', 'World', 'worldbuilding', '世界观')).slice(
    0,
    MAX_PER_KIND
  )) {
    const row = (item ?? {}) as Record<string, unknown>
    const name = str(pick(row, 'item', 'name', '条目', '名称'))
    if (!name) continue
    world.push({
      item: name,
      kind: str(pick(row, 'kind', '类型', '分类')),
      quote: clip(str(pick(row, 'quote', '引用', '原文')), MAX_QUOTE),
    })
  }

  const scenes: RawScene[] = []
  for (const item of asArray(pick(root, 'scenes', 'Scenes', '场景', '场景范文')).slice(
    0,
    MAX_PER_KIND
  )) {
    const row = (item ?? {}) as Record<string, unknown>
    const excerpt = clip(str(pick(row, 'excerpt', '原文', '片段', 'text')), MAX_EXCERPT)
    if (!excerpt) continue
    scenes.push({
      sceneType: str(pick(row, 'sceneType', 'type', '场景类型')),
      func: str(pick(row, 'func', 'function', '叙事功能', '作用')),
      situation: str(pick(row, 'situation', '场面', '情境')),
      excerpt,
      craft: str(pick(row, 'craft', '好在哪', '值得学', '点评')),
    })
  }

  const causals: RawCausal[] = []
  for (const item of asArray(pick(root, 'causals', 'causal', 'Causals', '因果链', '因果')).slice(
    0,
    MAX_PER_KIND
  )) {
    const row = (item ?? {}) as Record<string, unknown>
    const behavior = str(pick(row, 'behavior', '行为', '做了什么'))
    const why = str(pick(row, 'why', '原因', '动机', '为什么'))
    if (!behavior && !why) continue
    causals.push({
      situation: str(pick(row, 'situation', '处境', '情境')),
      behavior,
      why,
      consequence: str(pick(row, 'consequence', '结果', '后果')),
      quote: clip(str(pick(row, 'quote', '引用', '原文')), MAX_QUOTE),
    })
  }

  const events: RawEvent[] = []
  for (const item of asArray(pick(root, 'events', 'event', 'Events', '情节', '情节节点')).slice(
    0,
    MAX_PER_KIND
  )) {
    const row = (item ?? {}) as Record<string, unknown>
    const summary = str(pick(row, 'summary', '事件', '发生了什么'))
    if (!summary) continue
    events.push({
      summary,
      characters: strList(pick(row, 'characters', '人物', '涉及')),
      quote: clip(str(pick(row, 'quote', '引用', '原文')), MAX_QUOTE),
    })
  }

  return { characters, world, scenes, causals, events }
}

/* ------------------------------------------------- 归一化、去重键、引用校验 */

/** 比对用的归一化键：去掉空白和标点，只留字。这样「林 砚」和「林砚」算同一条 */
export function keyOf(text: string): string {
  return normalizeText(text).replace(/[^\p{Script=Han}\p{L}\p{N}]/gu, '').toLowerCase()
}

/**
 * 比对前先把两边「压平」：去掉空白，把各种引号/破折号/省略号统一成同一个字符。
 *
 * 为什么要做这一步：模型抄原文时**极爱顺手把标点换成「规范」写法**
 * （「」→ ""，—— → —，…… → ...）。不统一的话，明明是逐字抄的也会被判成编的，
 * 那校验就变成了误杀机器。
 *
 * ⚠️ 但**不能把所有标点都删掉** —— 那样匹配会松到「编的也能蒙混过关」。
 * 只统一写法，不取消标点。
 *
 * ⚠️ 这里是**逐字符**实现（原来是一串 `.replace`）。改成逐字符是为了
 * `flattenText` 能顺带记下「归一化后的第 i 个字，来自原文的第几个字」——
 * 界面上要把引用句在原文里高亮出来，没有这个对照表就只能靠猜。
 * 两边的输出必须**逐字一致**，单测里有一条专门盯着这件事（`normalizeText` vs `flattenText`）。
 */
const NORM_MAP: Record<string, string> = (() => {
  const map: Record<string, string> = {}
  const put = (chars: string, to: string) => {
    for (const ch of chars) map[ch] = to
  }
  put('“”„‟「」『』＂', '"')
  put('‘’‚‛＇', "'")
  put('—–―─━', '-')
  put('。．', '.')
  put('，､', ',')
  put('：', ':')
  put('；', ';')
  put('！', '!')
  put('？', '?')
  put('（', '(')
  put('）', ')')
  put('《', '<')
  put('》', '>')
  return map
})()

const ELLIPSIS = '…'

/** 单字符归一化。空串表示这个字符在归一化文本里不占位置 */
function normChar(ch: string): string {
  if (/\s/.test(ch)) return ''
  if (ch === ELLIPSIS) return '...'
  return NORM_MAP[ch] ?? ch
}

export function normalizeText(text: string): string {
  let out = ''
  let lastWasEllipsis = false
  for (const ch of text) {
    if (ch === ELLIPSIS) {
      /* 连续的一串「……」只算一个省略号 —— 跟原来 `/…+/g` 的行为一致 */
      if (!lastWasEllipsis) out += '...'
      lastWasEllipsis = true
      continue
    }
    lastWasEllipsis = false
    out += normChar(ch)
  }
  return out
}

/** 归一化后的文本 + 「第 i 个字来自原文的第几个字」的对照表 */
export interface FlatText {
  norm: string
  /** `map[i]` = 归一化文本第 i 个字符在原文里的起始下标 */
  map: number[]
}

/**
 * 把原文压平，同时记下每个字原来的位置。
 *
 * 用途只有一个：**在原文里把引用句高亮出来**（审核页点条目能看见出处）。
 * 直接用 `indexOf` 找不到（模型抄的时候标点常被换过），必须走归一化；
 * 而归一化会挪动位置，所以要这张对照表才能换算回原文的下标。
 */
export function flattenText(source: string): FlatText {
  let norm = ''
  const map: number[] = []
  let at = 0
  let lastWasEllipsis = false

  for (const ch of source) {
    const start = at
    at += ch.length
    if (ch === ELLIPSIS) {
      if (!lastWasEllipsis) {
        norm += '...'
        map.push(start, start, start)
      }
      lastWasEllipsis = true
      continue
    }
    lastWasEllipsis = false
    const piece = normChar(ch)
    if (!piece) continue
    norm += piece
    for (let i = 0; i < piece.length; i += 1) map.push(start)
  }

  return { norm, map }
}

/** 长引用放宽时，用来验证的连续片段长度 */
const PROBE_LEN = 50
/** 长引用放宽时，片段的取样步长 */
const PROBE_STEP = 20

/** 引用在原文里的位置（原文下标，左闭右开） */
export interface QuoteRange {
  start: number
  end: number
}

/**
 * 拿来匹配的几个版本。
 *
 * ★ 为什么要处理末尾的省略号：条目里存的出处引用是**截断过的**
 *   （`merge.ts` 的 `clip(…, 60)`，末尾补一个「…」表示「后面还有」）。
 *   拿带省略号的整句去原文里找，**永远找不到** —— 原文里当然没有那个省略号。
 *   表现就是：界面上每一条场景范文的出处都显示「没在原文里找到位置」，
 *   而它其实是老老实实从原文抄下来的。所以要把省略号去掉再试一次。
 */
function needlesOf(normalized: string): string[] {
  const list = [normalized]
  if (normalized.endsWith('...')) list.push(normalized.slice(0, -3))
  return list.filter((item) => item.length > 0)
}

/**
 * 这句引用在原文的**哪一段**。
 *
 * 短引用（10~30 字）要求整句逐字对上；长引用（≥80 字，主要是场景范文的 excerpt）
 * 放宽成「里面有连续 50 字能对上就算」，允许模型在长片段里手误一两个字 ——
 * 但绝不允许整段是编的。
 *
 * 返回 null 表示找不到。`locate()` 就是它的一层壳，
 * 这样「算不算对得上」和「在哪儿」永远是同一个判断。
 */
export function locateRange(source: string, quote: string): QuoteRange | null {
  if (!source || !quote) return null

  /* 先试最省事的：原文里就有这句原话 */
  const exact = source.indexOf(quote)
  if (exact >= 0) return { start: exact, end: exact + quote.length }

  const q = normalizeText(quote)
  if (!q) return null
  const flat = flattenText(source)
  if (!flat.norm) return null

  const needles = needlesOf(q)

  for (const needle of needles) {
    const hit = flat.norm.indexOf(needle)
    if (hit >= 0) return { start: flat.map[hit], end: flat.map[hit + needle.length - 1] + 1 }
  }

  /* 长引用放宽：只要里面有连续 50 字能对上就算（用最长的那版去找） */
  const longest = needles.reduce((a, b) => (b.length > a.length ? b : a))
  if (longest.length >= PROBE_LEN * 1.6) {
    for (let i = 0; i + PROBE_LEN <= longest.length; i += PROBE_STEP) {
      const at = flat.norm.indexOf(longest.slice(i, i + PROBE_LEN))
      if (at >= 0) return { start: flat.map[at], end: flat.map[at + PROBE_LEN - 1] + 1 }
    }
  }

  return null
}

/**
 * 这句引用在原文里找得到吗。
 *
 * ★ 直接走 `locateRange` —— **别在这里另写一套匹配**。
 * 两边写法一旦不一致，就会出现「校验说有、高亮说找不到」这种自相矛盾的界面。
 */
export function locate(source: string, quote: string): boolean {
  return locateRange(source, quote) !== null
}

export interface VerifyResult {
  payload: DistillChunkPayload
  /** 引用对不上原文、已经丢掉的条数（说给领导听，别偷偷丢） */
  dropped: number
}

/**
 * 拿原文核一遍，把「引用对不上」的条目全部丢掉。
 *
 * ⚠️ **这一步不能省，也不能改成「先留着」**。模型的幻觉看起来和真货一模一样，
 * 唯一的区别就是原文里有没有这句话。放它进参照库，等于往新书里掺假料。
 *
 * 丢掉的条目**不是消失了**：模型原始返回还在 `DistillChunk.raw` 里，
 * 领导点开某一块能看到，排查问题够用。
 */
export function verifyPayload(payload: DistillChunkPayload, source: string): VerifyResult {
  let dropped = 0
  const miss = () => {
    dropped += 1
  }

  const characters = payload.characters.filter((item) => {
    if (locate(source, item.quote)) return true
    miss()
    return false
  })

  const world = payload.world.filter((item) => {
    if (locate(source, item.quote)) return true
    miss()
    return false
  })

  const scenes = payload.scenes.filter((item) => {
    if (locate(source, item.excerpt)) return true
    miss()
    return false
  })

  const causals = payload.causals.filter((item) => {
    if (locate(source, item.quote)) return true
    miss()
    return false
  })

  const events = payload.events.filter((item) => {
    if (locate(source, item.quote)) return true
    miss()
    return false
  })

  return { payload: { characters, world, scenes, causals, events }, dropped }
}

/* -------------------------------------------------------------- 抽取主流程 */

/* ------------------------------------------------------------ 两遍取并集 */

/**
 * 把两条同类素材并起来：**字段缺的补上，列表合并去重**。
 *
 * 场景：同一块抽了两遍，第一遍抽到「老周 话少」，第二遍抽到「老周 记性好、守了十年门」。
 * 两条说的是同一个人，直接丢掉一条就白抽了第二遍 —— 要把两边的信息合起来。
 */
function fillMissing<T extends object>(base: T, other: T): T {
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  for (const [field, value] of Object.entries(other as Record<string, unknown>)) {
    const current = out[field]
    if (Array.isArray(current) && Array.isArray(value)) {
      const list = [...current]
      for (const one of value) {
        if (typeof one === 'string' && one.trim() && !list.includes(one)) list.push(one)
      }
      out[field] = list
      continue
    }
    if (typeof value === 'string' && value.trim() && !(typeof current === 'string' && current.trim())) {
      out[field] = value
    }
  }
  return out as T
}

function unionBy<T extends object>(
  a: T[],
  b: T[],
  keyOfItem: (item: T) => string
): T[] {
  const out: T[] = []
  const seen = new Map<string, number>()

  const put = (item: T) => {
    const key = keyOfItem(item)
    if (!key) {
      out.push(item)
      return
    }
    const found = seen.get(key)
    if (found === undefined) {
      seen.set(key, out.length)
      out.push(item)
      return
    }
    out[found] = fillMissing(out[found], item)
  }

  for (const item of a) put(item)
  for (const item of b) put(item)
  return out
}

/**
 * ★ 「精」档用：把两遍抽取的结果并起来。
 *
 * 为什么要这么干：模型抽东西是**有遗漏的**（同一块换个时候问它，它会漏掉另一条），
 * 而漏掉的往往就是「这段好在哪」这种最值钱的东西。跑两遍取并集，
 * 是最省事的补漏办法 —— 代价就是这一块花两次钱。
 *
 * ⚠️ 去重只按「是不是同一条」判断，**不做语义判断**（那是 AI 合并那一步的事）。
 * 这里宁可贵一点、也不要为了省几条把不同的东西合掉。
 */
export function unionPayload(
  a: DistillChunkPayload,
  b: DistillChunkPayload
): DistillChunkPayload {
  return {
    characters: unionBy(a.characters, b.characters, (item) => keyOf(item.name)),
    world: unionBy(a.world, b.world, (item) => keyOf(item.item)),
    scenes: unionBy(a.scenes, b.scenes, (item) => keyOf(item.excerpt).slice(0, 120)),
    causals: unionBy(a.causals, b.causals, (item) => keyOf(item.behavior + item.why)),
    events: unionBy(a.events, b.events, (item) => keyOf(item.summary)),
  }
}

export interface ExtractOutcome {
  payload: DistillChunkPayload
  /** 模型原始返回，出问题时能翻出来看 */
  raw: string
  /** 引用对不上原文、已丢掉的条数 */
  dropped: number
}

/**
 * 问模型要 JSON。
 *
 * ★ 带 `response_format` 试一次，网关报 400 就去掉再试一次。
 * **不能因为网关不认这个参数就整块放弃** —— 那是静默丢数据，最难查。
 */
async function askJson(input: ExtractInput, messages: ChatMessage[]): Promise<string> {
  const base = {
    config: input.config,
    model: input.model,
    messages,
    signal: input.signal,
    temperature: EXTRACT_TEMPERATURE,
    maxTokens: Math.max(input.config.maxTokens, EXTRACT_MAX_TOKENS),
  }

  try {
    return await chatStream({ ...base, jsonMode: true })
  } catch (error) {
    if (!(error instanceof AiError)) throw error
    if (error.kind !== 'param') throw error
    /* 网关不认 response_format → 去掉它重来一次。解析那层本来就容得下带围栏的输出 */
    return await chatStream({ ...base, jsonMode: false })
  }
}

/** 抽一块。失败就抛，重试交给 `extractWithRetry` */
export async function extractChunk(input: ExtractInput): Promise<ExtractOutcome> {
  const messages = buildExtractMessages(input)
  const raw = await askJson(input, messages)

  const json = parseLooseJson(raw)
  if (json === null) {
    /*
     * ⚠️ 这里必须抛错，**不能返回空结果**。
     * `novelforge` 就是在这里返回了空对象，于是「跑成功但什么都没抽到」，
     * 几十万字跑完才发现 —— 那是最难查的一类问题。
     */
    throw new AiError('这块的返回不是能看懂的 JSON，换个模型或再试一次', 'server')
  }

  const payload = normalizePayload(json)
  const verified = verifyPayload(payload, input.chunk.text)
  return { payload: verified.payload, raw, dropped: verified.dropped }
}

/** 一块最多试几次 */
export const EXTRACT_ATTEMPTS = 3

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 带重试地抽一块。**失败不中断整批** —— 由调用方记下块号，跑完能单独重跑。
 *
 * 不重试的情况：用户点了停止（`aborted`）、密钥不对（`auth`）、配置不全（`config`）。
 * 这三种重试多少次都一样，只会白烧额度。
 */
async function extractOnce(input: ExtractInput): Promise<ExtractOutcome & { attempts: number }> {
  let last: unknown = null

  for (let round = 0; round < EXTRACT_ATTEMPTS; round += 1) {
    try {
      const outcome = await extractChunk(input)
      return { ...outcome, attempts: round + 1 }
    } catch (error) {
      last = error
      if (error instanceof AiError && (error.kind === 'aborted' || error.kind === 'auth')) {
        throw error
      }
      if (error instanceof AiError && error.kind === 'config') throw error
      if (round < EXTRACT_ATTEMPTS - 1) await sleep(1500 * (round + 1))
    }
  }

  throw last instanceof Error ? last : new AiError('这块没能抽出来', 'server')
}

/**
 * 抽一块，可以抽两遍。
 *
 * ★ `passes = 2` 是「精」档：**同一块问两次，再把两次的结果并起来**。
 * 模型抽东西天生有遗漏，同一段问两遍它会漏掉不同的东西，并集能补回来一些。
 *
 * ⚠️ 三条必须守住的：
 *
 * 1. **第二遍失败不算这一块失败。** 第二遍是「补漏」，是加分项 ——
 *    因为第二遍网关抽风就把第一遍的成果也一起丢掉，是纯亏。
 * 2. **停止/密钥错/配置错要立刻抛**，不能吞。吞掉的话领导按了「暂停」，
 *    第二遍还在后台悄悄跑，等于暂停没生效。
 * 3. **两遍的原始返回都留着**（拼在一起）。出了怪事要能翻回去看是哪一遍抽歪了。
 */
export async function extractWithRetry(
  input: ExtractInput,
  passes = 1
): Promise<ExtractOutcome & { attempts: number }> {
  const first = await extractOnce(input)
  if (passes < 2) return first

  let second: (ExtractOutcome & { attempts: number }) | null = null
  try {
    second = await extractOnce(input)
  } catch (error) {
    if (
      error instanceof AiError &&
      (error.kind === 'aborted' || error.kind === 'auth' || error.kind === 'config')
    ) {
      throw error
    }
    second = null
  }

  if (!second) return first

  return {
    payload: unionPayload(first.payload, second.payload),
    raw: `${first.raw}\n\n===== 第二遍 =====\n\n${second.raw}`,
    dropped: first.dropped + second.dropped,
    attempts: first.attempts + second.attempts,
  }
}
