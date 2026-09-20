/**
 * 把参照库里的东西**按需**喂给主笔。
 *
 * ## 这是整个「蒸馏」功能的价值兑现点
 *
 * 前面几步（导入、抽取、合并、审核）都只是准备。真正产生价值的是这里：
 * 主笔写某一章之前，拿**这一章的细纲**去参照库里找「相似的场面别人怎么写」，
 * 挑出最相关的两三条塞进提示词。
 *
 * ## 三条不能破的规矩
 *
 * 1. **只有「已收下」的条目能用。** 墨匣铁律：没点收下之前什么都不算数。
 *    在这里再卡一道，是为了防止将来别处写代码时忘了这个前提。
 *
 * 2. **只有 A/B/C 能进提示词。** 判断走 `merge.ts` 的 `canInject()`
 *    （D 是别人的设定、E 是别人的情节，照搬就是抄）。**这一条是红线，别绕过去。**
 *
 * 3. **条数和字数都封顶**（3 条 / 2400 字）。主笔的上下文本来就有一万多字，
 *    再灌一大段别人的原文进去，它会开始照着抄 —— 而且真金白银按 token 算钱。
 *    参考是「点一下」，不是「喂饱」。
 */

import type { DistillRef } from '../types'
import { NARRATIVE_FUNCS, SCENE_TYPES } from '../types'
import { canInject } from './merge'

/** 最多注入几条 */
export const MAX_INJECT_REFS = 3
/** 注入内容的总字数上限 */
export const MAX_INJECT_CHARS = 2400

export interface AxisHit {
  /** 细纲里认出来的场面类型 */
  sceneTypes: string[]
  /** 细纲里认出来的叙事功能 */
  funcs: string[]
}

/**
 * 从细纲里认出「这一章有哪些场面、这些场面在故事里起什么作用」。
 *
 * 做法是拿 `SCENE_TYPES` / `NARRATIVE_FUNCS` 里配的触发词去细纲里找。
 * **不用 AI 判断** —— 这一步每章都要跑一次，为它多花一次调用不值得；
 * 而且触发词表是看得见、改得动的，比模型的黑盒判断更好排查。
 */
export function detectAxes(outline: string): AxisHit {
  const text = outline.trim()
  if (!text) return { sceneTypes: [], funcs: [] }

  const sceneTypes = SCENE_TYPES.filter((item) =>
    item.keys.some((key) => text.includes(key))
  ).map((item) => item.name)

  const funcs = NARRATIVE_FUNCS.filter((item) =>
    item.keys.some((key) => text.includes(key))
  ).map((item) => item.name)

  return { sceneTypes, funcs }
}

/**
 * 给一条参照打分。分越高越该给它位置。
 *
 * 分数的来历（差一档就差 1 分，方便事后调）：
 * - 场面类型对上：+4（最直接的相似）
 * - 叙事功能对上：+3（「都是用来反转的」比「都是谈判」更值得参考写法）
 * - 人物条目、且这个人在细纲里出现：+4（这一章要写他，他的性格参照最有用）
 * - 结构参照：+1（结构建议一般都用得上，但不是针对这一章的，所以只给底分）
 * - 世界观、情节节点：0（它们根本进不来，`canInject` 已经拦掉了）
 */
export function scoreRef(ref: DistillRef, axes: AxisHit, outline: string): number {
  let score = 0
  if (ref.kind === 'scene') {
    if (ref.sceneType && axes.sceneTypes.includes(ref.sceneType)) score += 4
    if (ref.func && axes.funcs.includes(ref.func)) score += 3
  }
  if (ref.kind === 'character' && ref.title && outline.includes(ref.title)) score += 4
  if (ref.kind === 'causal') score += 2
  if (ref.kind === 'structure') score += 1
  return score
}

/** 一条参照在提示词里大概要占多少字 */
function sizeOf(ref: DistillRef): number {
  return ref.body.length + ref.craft.length + ref.situation.length + 40
}

/**
 * 挑出这一章要用的参照。
 *
 * 打分从高到低取，取满条数上限或字数上限就停。
 * **分数为 0 的一律不取** —— 那是「跟这一章没关系」的意思，
 * 硬塞进去只会干扰主笔（还占字数）。
 */
export function pickRefs(
  refs: DistillRef[],
  outline: string,
  options: { maxRefs?: number; maxChars?: number } = {}
): DistillRef[] {
  const maxRefs = options.maxRefs ?? MAX_INJECT_REFS
  const maxChars = options.maxChars ?? MAX_INJECT_CHARS
  const axes = detectAxes(outline)

  const ranked = refs
    /* ★ 两道闸门：必须已收下、必须允许注入（A/B/C，且场景范文要带「好在哪」） */
    .filter((ref) => Boolean(ref.acceptedAt) && canInject(ref))
    .map((ref) => ({ ref, score: scoreRef(ref, axes, outline) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)

  const picked: DistillRef[] = []
  let used = 0
  for (const item of ranked) {
    if (picked.length >= maxRefs) break
    const size = sizeOf(item.ref)
    if (used + size > maxChars) continue
    picked.push(item.ref)
    used += size
  }
  return picked
}

/* ------------------------------------------------------------------ 拼提示词 */

const KIND_HEAD: Record<string, string> = {
  scene: '同类场面的写法参考',
  causal: '同类处境下人物怎么想、怎么做',
  character: '人物功能位的参考',
  structure: '结构安排的参考',
}

const KIND_NOTE: Record<string, string> = {
  scene: '下面是从同题材作品里摘出来的片段。',
  causal: '下面是从同题材作品里抽出来的「处境 → 做法 → 为什么说得通」。',
  character: '下面是从同题材作品里抽出来的人物，看**功能位**（他在这类故事里起什么作用）。',
  structure: '下面是从同题材作品里提炼出来的结构安排。',
}

/**
 * 拼成提示词里的一段。
 *
 * ★ 标题固定是 `【写法参考】`，具体是哪一类写在它后面 ——
 * 因为 `prompts.ts` 的 `DRAFT_LAYERS`（主笔的层级清单）和单测都按
 * `【标题】` 这种固定格式去认，标题跟着类别变的话就认不出来了。
 *
 * ★ 提示词里的**铁律那几句是这一整套设计的最后一道闸门**，别删、别软化：
 * 主笔看到一大段写得好的原文，天生就想照着写；不明确告诉它「只学写法」，
 * 它就会把人家的人物和情节一起搬过来 —— 那就成了抄袭。
 */
export function buildReferenceBlock(refs: DistillRef[]): string {
  if (refs.length === 0) return ''

  const kinds = Array.from(new Set(refs.map((ref) => ref.kind)))
  const head = kinds.length === 1 ? (KIND_HEAD[kinds[0]] ?? '写法参考') : '写法参考'
  const note = kinds.map((kind) => KIND_NOTE[kind]).filter(Boolean).join('\n')

  const parts: string[] = [`【写法参考】${head}`, note, '']

  refs.forEach((ref, index) => {
    const tags: string[] = []
    if (ref.sceneType) tags.push(`场面类型：${ref.sceneType}`)
    if (ref.func) tags.push(`在故事里的作用：${ref.func}`)
    const tagLine = tags.length > 0 ? ` ｜ ${tags.join(' ｜ ')}` : ''
    parts.push(`▎参考 ${index + 1}${tagLine}`)

    if (ref.kind === 'scene') {
      parts.push('  原文片段：', indent(ref.body), `  值得学的地方：${ref.craft}`)
    } else if (ref.kind === 'causal' && ref.causal) {
      parts.push(
        `  处境：${ref.situation || '（原文没细说）'}`,
        `  做法：${ref.causal.behavior}`,
        `  为什么说得通：${ref.causal.why}`,
        ref.causal.consequence ? `  结果：${ref.causal.consequence}` : ''
      )
    } else if (ref.kind === 'character') {
      parts.push(`  这个人物：${ref.title}`, indent(ref.body))
    } else {
      parts.push(indent(ref.body))
      if (ref.craft) parts.push(`  值得学的地方：${ref.craft}`)
    }
    parts.push('')
  })

  parts.push(
    '⚠️ 铁律（违反的话这一章就白写了）：',
    '- 上面这些是**写法参考**，不是情节模板。',
    '- 可以学它的**节奏、用词、信息释放顺序、对话与心理描写的密度**。',
    '- **不要把它的情节、人物、设定搬到本章里。** 本章的情节只按上面的细纲写。',
    '- 上面出现的人名、地名、组织名**一个都不要写进正文**。',
    '- 细纲和参考冲突时，**以细纲为准**。'
  )

  return parts.filter((line) => line !== '').join('\n')
}

function indent(text: string): string {
  return text
    .split('\n')
    .map((line) => '    ' + line)
    .join('\n')
}
