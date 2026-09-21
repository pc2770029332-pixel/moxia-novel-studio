/**
 * 蒸馏第三步：把各块抽出来的素材合并成参照库条目。
 *
 * ★ 这一块的核心是一条安全原则：
 *
 *   **确定性合并先保底，AI 只负责「说哪几条是一回事」，正文一律我们自己拼。**
 *
 * 为什么不让 AI 直接写合并结果：以前那个项目（`novelforge`）就是这么干的，
 * 结果踩了两个连环坑 —— LLM 的「合并」实际是**替换语义**，输入超了 `max_tokens`
 * 就返回半截，而半截的结果看起来完全正常（少了几个字段、少了几条而已），
 * 于是**几十章积累下来的东西被静默覆盖**。等发现的时候原文都没了。
 *
 * 所以这里改了个做法：AI 只能输出**编号**（「第 2、7、11 条是同一个人」），
 * 合并动作由我们按编号做。这样：
 * - AI 没法改写内容 → 引用不可能被篡改
 * - AI 输出被截断 → 编号凑不齐 → **整个 AI 结果丢弃**，退回确定性合并的结果
 * - 最坏情况只是「少合并几条」，绝不会「内容被改写或丢失」
 */

import { AiError, chatStream, type ChatMessage } from '../ai'
import { uid } from '../id'
import type {
  AiConfig,
  AliasCandidate,
  DistillChunkPayload,
  DistillRef,
  DistillRefKind,
  BorrowLevel,
  RawCausal,
  RawCharacter,
  RawEvent,
  RawScene,
  RawWorld,
} from '../types'
import { BORROW_LEVELS, BORROW_OF_KIND } from '../types'
import { keyOf, parseLooseJson } from './extract'

/* ------------------------------------------------------------------ 中间态 */

/** 还没落库的参照条目（少了 id 和收下时间） */
export type RefDraft = Omit<DistillRef, 'id' | 'acceptedAt' | 'updatedAt'>

/** 一个块的抽取结果 + 它的位置信息 */
export interface ChunkPayload {
  chunkIdx: number
  marker: string
  payload: DistillChunkPayload
}

/* ------------------------------------------------------------------ 定级 */

/**
 * ★ 可借用度。**只认类别，不认条目里存的 `borrow` 字段。**
 *
 * 这样写是故意的：`borrow` 是存进数据库的，万一被谁改坏了（或者将来做编辑功能时
 * 手滑把它从 D 改成 C），抄袭红线就破了。以 `BORROW_OF_KIND` 为准，红线就只有一处可改。
 */
export function borrowOf(kind: DistillRefKind): BorrowLevel {
  return BORROW_OF_KIND[kind]
}

/**
 * 这一条能不能进主笔的提示词。
 *
 * 两道关：
 * 1. **可借用度必须是 A/B/C**（`BORROW_OF_KIND` 说了算）—— D 是设定、E 是情节，都不能给。
 * 2. **场景范文必须带「好在哪」**。只丢一段别人的原文过去、不告诉主笔该学什么，
 *    主笔会照着抄情节 —— 那正是要防的事。
 */
export function canInject(ref: { kind: DistillRefKind; craft: string }): boolean {
  const info = BORROW_LEVELS.find((item) => item.level === borrowOf(ref.kind))
  if (!info?.canInject) return false
  if (ref.kind === 'scene' && !ref.craft.trim()) return false
  return true
}

/* ------------------------------------------------------- 确定性合并（保底） */

function pushUnique(target: string[], items: string[]): void {
  for (const item of items) {
    const text = item.trim()
    if (text && !target.includes(text)) target.push(text)
  }
}

function mergeSources(a: DistillRef['sources'], b: DistillRef['sources']): DistillRef['sources'] {
  const out = [...a]
  for (const item of b) {
    if (!out.some((one) => one.chunkIdx === item.chunkIdx && one.quote === item.quote)) out.push(item)
  }
  return out
}

/** 每条最多留几条出处（太多了界面上没法看） */
const MAX_SOURCES = 6

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max) + '…' : flat
}

/* ---- 各类素材 → 参照条目 ---- */

/**
 * 一条参照的「去重键」。
 *
 * 两个地方要用，而且**必须一致**：
 *
 * 1. `mergeDeterministic` 里判断两条抽出来的素材是不是同一条；
 * 2. `rebuildRefs` 重建参照库时，判断新候选是不是跟「领导亲手改过的那条」重复。
 *    两边写法不一致的话，重建之后库里会出现两条一样的 ——
 *    一条是他改过的、一条是新抽的，他改了半天等于白改。
 *
 * ⚠️ 场景范文按**整段原文**去重（重叠切块时同一段会被抽两遍）。
 * ⚠️ 情节节点只能按标题去重（`summary` 已经被截到 24 字）。
 *    也就是说开头 24 字一样的两条会被当成一条 —— 这是有意的：
 *    两条标题一模一样的事件在界面上本来就分不出来，并掉比留着两份好。
 */
export function draftKey(draft: {
  kind: DistillRefKind
  title: string
  body: string
  causal: { behavior: string; why: string } | null
}): string {
  if (draft.kind === 'character') return 'c:' + keyOf(draft.title)
  if (draft.kind === 'world') return 'w:' + keyOf(draft.title)
  if (draft.kind === 'scene') return 's:' + keyOf(draft.body).slice(0, 120)
  if (draft.kind === 'causal') {
    return 'u:' + keyOf((draft.causal?.behavior ?? '') + (draft.causal?.why ?? ''))
  }
  return 'e:' + keyOf(draft.title)
}

function characterDraft(item: RawCharacter, where: ChunkPayload): RefDraft {
  return {
    distillId: '',
    kind: 'character',
    borrow: borrowOf('character'),
    title: item.name,
    situation: item.role,
    body: [
      item.role ? `身份：${item.role}` : '',
      item.traits.length ? `性格：${item.traits.join('、')}` : '',
      item.deeds.length ? `事迹：${item.deeds.join('；')}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    craft: '',
    sceneType: '',
    func: '',
    alias: [],
    worldKind: '',
    causal: null,
    sources: [{ chunkIdx: where.chunkIdx, marker: where.marker, quote: item.quote }],
    verified: true,
    mergedFrom: [],
  }
}

function worldDraft(item: RawWorld, where: ChunkPayload): RefDraft {
  return {
    distillId: '',
    kind: 'world',
    borrow: borrowOf('world'),
    title: item.item,
    situation: item.kind,
    body: [item.kind, item.item].filter(Boolean).join('：'),
    craft: '',
    sceneType: '',
    func: '',
    alias: [],
    worldKind: item.kind,
    causal: null,
    sources: [{ chunkIdx: where.chunkIdx, marker: where.marker, quote: item.quote }],
    verified: true,
    mergedFrom: [],
  }
}

function sceneDraft(item: RawScene, where: ChunkPayload): RefDraft {
  return {
    distillId: '',
    kind: 'scene',
    borrow: borrowOf('scene'),
    title: clip(item.situation, 24) || `${item.sceneType}｜${item.func}`,
    situation: item.situation,
    body: item.excerpt,
    craft: item.craft,
    sceneType: item.sceneType,
    func: item.func,
    alias: [],
    worldKind: '',
    causal: null,
    sources: [{ chunkIdx: where.chunkIdx, marker: where.marker, quote: clip(item.excerpt, 60) }],
    verified: true,
    mergedFrom: [],
  }
}

function causalDraft(item: RawCausal, where: ChunkPayload): RefDraft {
  return {
    distillId: '',
    kind: 'causal',
    borrow: borrowOf('causal'),
    title: clip(item.behavior, 24),
    situation: item.situation,
    body: item.situation,
    craft: '',
    sceneType: '',
    func: '',
    alias: [],
    worldKind: '',
    causal: { behavior: item.behavior, why: item.why, consequence: item.consequence },
    sources: [{ chunkIdx: where.chunkIdx, marker: where.marker, quote: item.quote }],
    verified: true,
    mergedFrom: [],
  }
}

function eventDraft(item: RawEvent, where: ChunkPayload): RefDraft {
  const who = item.characters.filter(Boolean)
  return {
    distillId: '',
    kind: 'event',
    borrow: borrowOf('event'),
    title: clip(item.summary, 24),
    situation: who.join('、'),
    body: who.length ? `${item.summary}（涉及：${who.join('、')}）` : item.summary,
    craft: '',
    sceneType: '',
    func: '',
    alias: who,
    worldKind: '',
    causal: null,
    sources: [{ chunkIdx: where.chunkIdx, marker: where.marker, quote: item.quote }],
    verified: true,
    mergedFrom: [],
  }
}

/* ---- 同一类的两条怎么并 ---- */

function mergeInto(base: RefDraft, other: RefDraft): void {
  base.sources = mergeSources(base.sources, other.sources).slice(0, MAX_SOURCES)

  if (base.kind === 'character') {
    if (!base.situation) base.situation = other.situation
    const baseLines = base.body.split('\n')
    const otherLines = other.body.split('\n')
    const traits: string[] = []
    const deeds: string[] = []
    for (const lines of [baseLines, otherLines]) {
      for (const line of lines) {
        if (line.startsWith('性格：')) pushUnique(traits, line.slice(3).split('、'))
        if (line.startsWith('事迹：')) pushUnique(deeds, line.slice(3).split('；'))
      }
    }
    const role = base.situation
    base.body = [
      role ? `身份：${role}` : '',
      traits.length ? `性格：${traits.join('、')}` : '',
      deeds.length ? `事迹：${deeds.join('；')}` : '',
    ]
      .filter(Boolean)
      .join('\n')
    return
  }

  if (base.kind === 'world') {
    if (!base.worldKind) base.worldKind = other.worldKind
    if (!base.situation) base.situation = other.situation
    base.body = [base.worldKind, base.title].filter(Boolean).join('：')
    return
  }

  if (base.kind === 'causal' && base.causal && other.causal) {
    if (!base.situation) base.situation = other.situation
    if (!base.causal.why) base.causal.why = other.causal.why
    if (!base.causal.consequence) base.causal.consequence = other.causal.consequence
    base.body = base.situation
    return
  }

  if (base.kind === 'event') {
    const who = base.alias.slice()
    pushUnique(who, other.alias)
    base.alias = who
    const summary = base.title
    base.body = who.length ? `${summary}（涉及：${who.join('、')}）` : summary
    return
  }

  /* 场景范文不合并正文 —— 见下面 mergeDeterministic 的注释 */
}

/**
 * 确定性合并：**不调 AI，纯按名字/内容去重**。这是保底结果，永远可用。
 *
 * ★ 场景范文（`scene`）**只按原文片段去重，不做任何字段合并**。
 * 原因：场景范文的价值全在「这段原文怎么写的」，两条不同的范文合并之后
 * 就成了一锅粥，既不是原文也没法当范文。宁可在审核页让领导看到两条相似的，
 * 也不要自动合成一条四不像的。
 */
export function mergeDeterministic(chunks: ChunkPayload[]): RefDraft[] {
  const byKey = new Map<string, RefDraft>()
  const drafts: RefDraft[] = []

  const add = (draft: RefDraft, key: string) => {
    const existing = key ? byKey.get(key) : undefined
    if (existing) {
      mergeInto(existing, draft)
      existing.mergedFrom.push(draft.title)
      return
    }
    if (key) byKey.set(key, draft)
    drafts.push(draft)
  }

  for (const where of chunks) {
    for (const item of where.payload.characters) {
      const draft = characterDraft(item, where)
      add(draft, draftKey(draft))
    }
    for (const item of where.payload.world) {
      const draft = worldDraft(item, where)
      add(draft, draftKey(draft))
    }
    for (const item of where.payload.scenes) {
      const draft = sceneDraft(item, where)
      add(draft, draftKey(draft))
    }
    for (const item of where.payload.causals) {
      const draft = causalDraft(item, where)
      add(draft, draftKey(draft))
    }
    for (const item of where.payload.events) {
      const draft = eventDraft(item, where)
      add(draft, draftKey(draft))
    }
  }

  return drafts
}

/* --------------------------------------------------- AI 语义整合（可关） */

/** AI 只能输出「哪几条是一回事」，形如这样 */
export interface MergeGroup {
  /** 保留哪一条（编号，从 0 起） */
  keep: number
  /** 并进 keep 的其它编号 */
  merge: number[]
}

/**
 * 解析 AI 给的编号分组。
 *
 * ★ **必须覆盖全部编号，一条不漏。**
 * 漏了就说明输出被截断了（或者模型偷懒），此时**整个结果作废**，
 * 退回确定性合并的结果。这条检查是这一整套设计的保险丝：
 * 「少合并几条」没事，「悄悄丢掉几条」是事故。
 */
export function parseGroups(json: unknown, count: number): MergeGroup[] | null {
  const root = (json ?? {}) as Record<string, unknown>
  const raw = root.groups ?? root.merges ?? root.clusters
  if (!Array.isArray(raw)) return null

  const seen = new Set<number>()
  const groups: MergeGroup[] = []

  for (const entry of raw) {
    const row = (entry ?? {}) as Record<string, unknown>
    const keep = Number(row.keep ?? row.main ?? row.index)
    if (!Number.isInteger(keep) || keep < 0 || keep >= count) return null
    const others = Array.isArray(row.merge) ? row.merge : Array.isArray(row.with) ? row.with : []
    const merge: number[] = []
    for (const value of others) {
      const idx = Number(value)
      if (!Number.isInteger(idx) || idx < 0 || idx >= count) return null
      if (idx === keep) continue
      merge.push(idx)
    }
    if (seen.has(keep)) return null
    seen.add(keep)
    for (const idx of merge) {
      if (seen.has(idx)) return null
      seen.add(idx)
    }
    groups.push({ keep, merge })
  }

  /* ★ 保险丝：必须一条不漏地覆盖 0..count-1 */
  if (seen.size !== count) return null
  return groups
}

/** 按分组把条目并起来。分组必须已经过 `parseGroups` 校验 */
export function applyGroups(drafts: RefDraft[], groups: MergeGroup[]): RefDraft[] {
  const out: RefDraft[] = []
  for (const group of groups) {
    const base = { ...drafts[group.keep] }
    base.sources = [...base.sources]
    base.mergedFrom = [...base.mergedFrom]
    base.alias = [...base.alias]
    for (const idx of group.merge) {
      const other = drafts[idx]
      mergeInto(base, other)
      base.mergedFrom.push(other.title)
      /* 别名候选的原料：被并掉的那个名字 */
      if (base.kind === 'character' && other.title && other.title !== base.title) {
        pushUnique(base.alias, [other.title])
      }
    }
    out.push(base)
  }
  return out
}

/** 哪些类别做语义整合。★ 场景范文不在其中（合并会毁掉它） */
const SEMANTIC_KINDS: DistillRefKind[] = ['character', 'world']

const MERGE_SYSTEM = [
  '你是一个小说资料整理员。你的活儿是**判断哪些条目其实说的是同一个东西**。',
  '',
  '★ 你**只输出编号**，不要改写、不要总结、不要补全任何内容。',
  '  内容由程序按你给的编号合并，你说的话不会进入资料库。',
  '',
  '铁律：**每个编号都必须出现，而且只能出现一次。**',
  '不能合并的条目，就让它单独成一组（`merge` 给空数组）。',
  '漏掉任何一个编号，这次结果会被整个丢掉，等于白跑。',
  '',
  '只输出一个 JSON 对象，不要写解释，不要用 ``` 包起来。',
].join('\n')

function buildMergeMessages(kind: DistillRefKind, drafts: RefDraft[]): ChatMessage[] {
  const label = kind === 'character' ? '人物' : '世界观条目'
  const lines = drafts.map((draft, i) => {
    const detail = draft.body.replace(/\n/g, ' / ')
    return `${i}. ${draft.title}${detail ? ` —— ${clip(detail, 60)}` : ''}`
  })

  return [
    { role: 'system', content: MERGE_SYSTEM },
    {
      role: 'user',
      content: [
        `下面是从一本书里抽出来的${label}，共 ${drafts.length} 条。`,
        `请把说的是同一个${label}的分到一组。`,
        '',
        '判断依据（只按这些判，不要靠想象）：',
        kind === 'character'
          ? '· 同一个人的不同称呼（本名 / 小名 / 外号 / 姓+称谓）\n· 身份与事迹高度重合的'
          : '· 同一个东西的不同叫法\n· 明显是同一处的别名',
        '',
        '【条目】',
        ...lines,
        '',
        '【输出格式】',
        '{ "groups": [ { "keep": 0, "merge": [3, 7] }, { "keep": 1, "merge": [] } ] }',
        '',
        `⚠️ 0 到 ${drafts.length - 1} 每个编号都必须出现，且只出现一次。`,
        '拿不准就别合 —— 少合并不出错，漏编号整批作废。',
      ].join('\n'),
    },
  ]
}

export interface SemanticOptions {
  config: AiConfig
  model: string
  signal?: AbortSignal
  /** 关掉就只做确定性合并（假网关验收走这条） */
  enabled: boolean
  /** 条目少于这个数就不值得花一次调用 */
  minItems?: number
}

export interface SemanticResult {
  drafts: RefDraft[]
  /** 说给领导听的一句话（合了几条、为什么退回） */
  notes: string[]
}

/**
 * 在确定性合并的基础上，再让 AI 把「同一个人/同一个东西的不同说法」并起来。
 *
 * **任何一步出问题都退回确定性结果**，绝不半途而废 ——
 * 这一步只做锦上添花，不承担保底责任。
 */
export async function mergeSemantic(
  drafts: RefDraft[],
  options: SemanticOptions
): Promise<SemanticResult> {
  const notes: string[] = []
  const minItems = options.minItems ?? 4
  let current = drafts

  for (const kind of SEMANTIC_KINDS) {
    const subset = current.filter((draft) => draft.kind === kind)
    if (subset.length < minItems) continue
    if (!options.enabled) continue

    const messages = buildMergeMessages(kind, subset)

    let groups: MergeGroup[] | null = null
    try {
      const raw = await chatStream({
        config: options.config,
        model: options.model,
        messages,
        signal: options.signal,
        temperature: 0.1,
        maxTokens: Math.max(options.config.maxTokens, 4000),
      })
      groups = parseGroups(parseLooseJson(raw), subset.length)
      if (!groups) {
        notes.push(`${kind === 'character' ? '人物' : '世界观'}整合结果不完整，已按原始抽取结果保留`)
      }
    } catch (error) {
      if (error instanceof AiError && error.kind === 'aborted') throw error
      notes.push(`${kind === 'character' ? '人物' : '世界观'}整合没跑成，已按原始抽取结果保留`)
    }

    if (!groups) continue

    const merged = applyGroups(subset, groups)
    const savedCount = subset.length - merged.length
    if (savedCount > 0) {
      notes.push(
        `${kind === 'character' ? '人物' : '世界观'}里认出 ${savedCount} 条重复，已并到一起`
      )
    }

    /* 用合并后的结果替换掉原来那一批，顺序保持 */
    let cursor = 0
    current = current.flatMap((draft) => {
      if (draft.kind !== kind) return [draft]
      const next = merged[cursor]
      cursor += 1
      return next ? [next] : []
    })
  }

  return { drafts: current, notes }
}

/* ------------------------------------------------------------ 别名候选 */

/** 常见的称谓后缀 —— 「林先生」「周老板」多半是同一个人 */
const TITLES = ['先生', '小姐', '老板', '老师', '大人', '公子', '姑娘', '夫人', '太太', '阁下']

/** a 是不是 b 的子序列（允许中间插字：「林砚」→「林小砚」） */
function isSubsequence(a: string, b: string): boolean {
  let i = 0
  for (let j = 0; j < b.length && i < a.length; j += 1) {
    if (a[i] === b[j]) i += 1
  }
  return i === a.length
}

/**
 * 从人物条目里猜「哪些名字可能是同一个人」。
 *
 * ⚠️ **只提出候选，绝不自动合并。** 这是领导 2026-09-20 定的（方案里的决策 5）：
 * 归并错了会把两个角色揉成一个，比不归并糟得多。所以界面上要一条条让他点头。
 *
 * 判断全是**看得见的规则**，不靠 AI 猜 —— 猜错了他没法验证。
 */
export function aliasCandidatesOf(drafts: RefDraft[]): Omit<AliasCandidate, 'distillId'>[] {
  const names = drafts
    .filter((draft) => draft.kind === 'character')
    .map((draft) => draft.title.trim())
    .filter((name) => name.length >= 2)

  const unique = Array.from(new Set(names))
  const used = new Set<string>()
  const out: Omit<AliasCandidate, 'distillId'>[] = []

  const push = (pair: string[], confidence: 'high' | 'medium', reason: string) => {
    const sorted = [...pair].sort()
    const key = sorted.join('\u0000')
    if (used.has(key)) return
    used.add(key)
    out.push({
      id: uid(),
      names: sorted,
      confidence,
      reason,
      decision: 'pending',
      updatedAt: Date.now(),
    })
  }

  for (let i = 0; i < unique.length; i += 1) {
    for (let j = i + 1; j < unique.length; j += 1) {
      const a = unique[i]
      const b = unique[j]
      const ka = keyOf(a)
      const kb = keyOf(b)
      if (!ka || !kb) continue

      /* 一个名字里含另一个：「林小砚」里含「小砚」 */
      if (ka.includes(kb) || kb.includes(ka)) {
        push([a, b], 'high', '一个名字里含另一个')
        continue
      }

      /*
       * ★ 共姓 + 名字只差一个字：「林砚」和「林小砚」。
       *
       * 这一条是实测补上的 —— 一开始只写了上面的「包含」，结果**最典型的昵称写法反而漏了**：
       * 「林小砚」里并不含连续的「林砚」（中间插了个「小」），`includes` 查不出来。
       * 所以这里用**子序列**判断，允许中间插字。
       */
      const [short, long] = ka.length <= kb.length ? [ka, kb] : [kb, ka]
      if (short[0] === long[0] && long.length - short.length <= 2 && isSubsequence(short, long)) {
        push([a, b], 'medium', '同一个姓，名字只差一个字')
        continue
      }

      /* 共姓 + 称谓：「林砚」和「林先生」 */
      const sameSurname = a[0] === b[0]
      const titled = TITLES.some((title) => a.endsWith(title) || b.endsWith(title))
      if (sameSurname && titled) {
        push([a, b], 'medium', '同一个姓，其中一个带称谓')
      }
    }
  }

  return out
}

/* ------------------------------------------------------- 结构提炼（E → A） */

/**
 * ★ 把「情节节点」（E 级，不许进提示词）提炼成「结构参照」（A 级，可以进）。
 *
 * 这一步是整条抄袭红线的关键：**借「怎么写」是学习，借「写了什么」是抄袭。**
 * 事件链本身是别人的表达，照搬就是抄；但「在第 3 章末尾埋钩子」「让反派在主角
 * 刚拿到线索时登场形成反差」这种**安排方式**，是可以学的。
 *
 * ⚠️ 所以提示词里有一条硬要求：**不许出现具体人名、地名、组织名**，
 * 一律用「主角」「反派」「关键人物」「某个势力」代替。
 * 抽完我们还会自动核一遍（`structureLeaks`），提到真名的一律丢掉。
 */
const STRUCTURE_SYSTEM = [
  '你是一个小说结构分析员。你要做的是**把情节抽象成结构**。',
  '',
  '给你一串「这本书里发生了什么」。你要从中看出**安排方式**：',
  '· 钩子埋在什么位置（章末？场景切换前？）',
  '· 新人物、反派在什么时候登场，跟什么事件挨着',
  '· 一卷/一段冲突是怎么升级的、怎么收的',
  '· 信息是怎么一点点放出来的（先给什么、后给什么）',
  '',
  '★ 硬要求：**不许出现具体的人名、地名、组织名、物品名。**',
  '  一律用「主角」「反派」「关键人物」「某个势力」「某件东西」代替。',
  '  提到真名的条目会被程序自动丢掉。',
  '',
  '每条要写得能直接用：别人看了就知道「我这本书也可以这么安排」。',
  '只输出一个 JSON 对象，不要写解释，不要用 ``` 包起来。',
].join('\n')

export interface StructureDraft {
  title: string
  body: string
  craft: string
}

/** 结构参照里提到这些名字 = 没抽象干净，丢掉 */
export function structureLeaks(text: string, names: string[]): string[] {
  const hit: string[] = []
  for (const name of names) {
    const key = name.trim()
    if (key.length < 2) continue
    if (text.includes(key)) hit.push(key)
  }
  return hit
}

export function parseStructures(json: unknown): StructureDraft[] {
  const root = (json ?? {}) as Record<string, unknown>
  const raw = root.structures ?? root.structure ?? root.items
  if (!Array.isArray(raw)) return []
  const out: StructureDraft[] = []
  for (const entry of raw.slice(0, 12)) {
    const row = (entry ?? {}) as Record<string, unknown>
    const pick = (key: string) => (typeof row[key] === 'string' ? (row[key] as string).trim() : '')
    const title = pick('title') || pick('name')
    const body = pick('body') || pick('how') || pick('description')
    if (!title && !body) continue
    out.push({ title: clip(title || body, 30), body, craft: pick('craft') || pick('learn') })
  }
  return out
}

export interface StructureOptions {
  config: AiConfig
  model: string
  events: { marker: string; summary: string }[]
  /** 参照库里出现过的人名/地名，用来查「有没有抽象干净」 */
  forbidden: string[]
  signal?: AbortSignal
}

/** 把情节节点提炼成结构参照。失败就返回空数组 —— 这一步是加分项，不阻塞跑批 */
export async function distillStructures(options: StructureOptions): Promise<StructureDraft[]> {
  if (options.events.length < 3) return []

  const lines = options.events.map((event, i) => `${i + 1}. 〔${event.marker}〕${event.summary}`)

  const raw = await chatStream({
    config: options.config,
    model: options.model,
    messages: [
      { role: 'system', content: STRUCTURE_SYSTEM },
      {
        role: 'user',
        content: [
          '这本书里发生的事（按顺序）：',
          ...lines,
          '',
          '请从中提炼 3~6 条**结构上值得学**的安排方式。',
          '',
          '【输出格式】',
          '{ "structures": [ { "title": "", "body": "", "craft": "" } ] }',
          '· title：这条结构叫什么，一句话',
          '· body：这个安排是怎么做的（**不许出现真名**）',
          '· craft：学它什么、用在自己书里能解决什么问题',
        ].join('\n'),
      },
    ],
    temperature: 0.3,
    maxTokens: Math.max(options.config.maxTokens, 4000),
    signal: options.signal,
  })

  return parseStructures(parseLooseJson(raw)).filter(
    (item) => structureLeaks(`${item.title}${item.body}${item.craft}`, options.forbidden).length === 0
  )
}

/* -------------------------------------------------------------- 转成落库对象 */

/**
 * 领导确认「这几个名字是同一个人」之后，把它们对应的条目真的并成一条。
 *
 * ★ 为什么必须由他点一下才并：归并错了会把两个角色揉成一个，
 * 而参照库里少了谁、多了谁，他**很难发现**（不像正文里一眼就看出来人不对）。
 * 所以规则是「宁可多提候选，绝不自动合」。
 *
 * ★ 返回的是**被并掉的那些条目本身**，不是 id —— 因为调用方要给它们打
 * `absorbedInto` 标记**留在库里**（不是删掉），这样领导后悔了还能拆开。
 * 早先的写法是直接 `deleteDistillRef`，点错一次就找不回来了。
 *
 * ★ **并出来的那一条拿一个全新的 id，原来那几条一条都不动、全部标成「被吸收」。**
 * 早先的写法是让并出来的那条沿用第一条的 id（等于就地改写第一条），
 * 那样「拆开」就没法还原第一条了 —— 它的原内容已经被覆盖掉了。
 * 现在原样的条目一直都在，拆开就是把它们放回来。
 *
 * 返回 null 表示这几个名字在库里凑不齐两条（可能已经被并过了），界面按「没事发生」处理。
 */
export function mergeRefsByAlias(
  refs: DistillRef[],
  names: string[]
): { merged: DistillRef; absorbed: DistillRef[] } | null {
  const wanted = new Set(names.map((name) => keyOf(name)))
  const hits = refs.filter(
    (ref) => ref.kind === 'character' && !ref.absorbedInto && wanted.has(keyOf(ref.title))
  )
  if (hits.length < 2) return null

  const [first, ...rest] = hits
  const base: DistillRef = {
    ...first,
    id: uid(),
    alias: [...first.alias],
    sources: [...first.sources],
    mergedFrom: [...first.mergedFrom],
  }

  for (const other of rest) {
    mergeInto(base, other)
    base.mergedFrom.push(other.title)
    pushUnique(base.alias, [other.title])
  }
  pushUnique(base.alias, names)
  base.updatedAt = Date.now()

  return { merged: base, absorbed: hits }
}

/**
 * 把一次归并**拆回去**：并出来的那条删掉，被吸收的那几条原样还回来。
 *
 * ★ 只有「领导亲手点过合并」的那种才拆得开 —— 拆的时候把被吸收条目的
 * `absorbedInto` 清掉就还原了。**它们的内容一直没被动过**（我们从来没删、也没改），
 * 所以还原出来的就是原样，不需要另存备份。
 */
export function unmergeAlias(refs: DistillRef[], mergedRefId: string): DistillRef[] {
  const now = Date.now()
  return refs
    .filter((ref) => ref.id !== mergedRefId)
    .map((ref) => {
      if (ref.absorbedInto !== mergedRefId) return ref
      const next = { ...ref, updatedAt: now }
      delete next.absorbedInto
      return next
    })
}

export function toRefs(distillId: string, drafts: RefDraft[]): DistillRef[] {
  const now = Date.now()
  return drafts.map((draft) => ({
    ...draft,
    distillId,
    id: uid(),
    updatedAt: now,
  }))
}
