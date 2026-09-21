/**
 * 提示词装配 + AI 输出的解析。
 *
 * 这里决定了「AI 写出来的东西能不能用」，是整个流水线里最该慢慢调的一块。
 *
 * 两条设计原则：
 * 1. **任务书要说人话。** 模型不需要知道我们的数据库结构，它需要知道这本书
 *    是什么类型、给谁看、什么风格、多长。所以把 ProjectBrief 翻译成一段中文。
 * 2. **输出要有固定标记，但标记要自然。** 让模型按 `## 第 11 章 细纲` 这种
 *    它本来就熟悉的 Markdown 标题输出，比让它吐 `<<<CHUNK>>>` 这种怪标记稳得多。
 *    解析时再容错（见 parseDetailOutput）。
 */

import type { ChatMessage } from './ai'
import { countChars } from './text'
import type { Card, ChapterPlan, DistillRef, ProjectBrief, ProjectState } from './types'
import { CARD_KIND_LABEL } from './types'
/* ★ 参照库（蒸馏）的注入点。挑条目的规则全在那边，这边只负责拼进提示词 */
import { buildReferenceBlock, resolveRefs } from './distill/inject'

/** 一次细纲跑几章 */
export const DETAIL_BATCH = 3

/* ------------------------------------------------------------ 公共素材块 */

const line = (label: string, value: string) => (value.trim() ? `- ${label}：${value.trim()}\n` : '')

/** 把创作任务书翻译成一段模型看得懂的中文 */
export function briefBlock(brief: ProjectBrief): string {
  let text = '【创作任务书】\n'
  text += line('类型', brief.genre)
  text += line('一句话故事', brief.logline)
  text += line('目标读者', brief.audience)
  text += line('写作风格', brief.style)
  text += line('主题内核', brief.theme)
  text += line('参考作品', brief.reference)
  text += line('补充要求', brief.extra)

  const words = brief.totalWords > 0 ? `约 ${brief.totalWords} 字` : '未指定'
  const chapters = brief.totalChapters > 0 ? `${brief.totalChapters} 章` : '未指定'
  const per = brief.wordsPerChapter > 0 ? `每章约 ${brief.wordsPerChapter} 字` : '每章字数未指定'
  text += `- 篇幅：全书${words}，共${chapters}，${per}\n`
  return text
}

/** 人物卡 / 世界观卡，作为大纲的输入素材 */
export function cardsBlock(cards: Card[], title = '已有的人物与设定'): string {
  if (cards.length === 0) return `【${title}】\n（暂无，请你来定）\n`
  const order: Card['kind'][] = ['character', 'world', 'idea']
  let text = `【${title}】（作者手填的，必须尊重，不要另起炉灶）\n`
  for (const kind of order) {
    const group = cards.filter((card) => card.kind === kind)
    if (group.length === 0) continue
    text += `\n${CARD_KIND_LABEL[kind]}：\n`
    for (const card of group) {
      const body = card.body.trim().replace(/\n+/g, ' / ')
      text += `- ${card.title}${body ? `：${body}` : ''}\n`
    }
  }
  return text
}

/** 最近几章的细纲，作为「别写重复了」的滚动上下文 */
export function recentPlansBlock(plans: ChapterPlan[], uptoChapter: number, keep = 6): string {
  const recent = plans
    .filter((plan) => plan.outline.trim() && plan.chapterNo < uptoChapter)
    .slice(-keep)
  if (recent.length === 0) return '【前面几章的细纲】\n（还没有，这是开头）\n'
  let text = '【前面几章的细纲】（保持连贯，不要重复已经写过的事件）\n'
  for (const plan of recent) {
    text += `\n## 第 ${plan.chapterNo} 章 细纲\n${plan.outline.trim()}\n`
  }
  return text
}

/** 当前这一卷的规划，回喂给后面的批次，保证一卷之内不跑偏 */
export function volumePlanBlock(project: ProjectState, fromChapter: number): string {
  const plan = project.volumePlan.trim()
  if (!plan) {
    return `【本卷规划】
（还没有。如果第 ${fromChapter} 章开了新卷，就由你来定这一卷的规划）
`
  }
  const no = project.volumePlanFor > 0 ? `第 ${project.volumePlanFor} 卷` : '当前这一卷'
  return `【本卷规划】（${no}，之前定下的，必须遵守）
${plan}

注意：如果第 ${fromChapter} 章开了新卷，上面这份是上一卷的规划，请忽略它，改写出新一卷的「本卷规划」。
`
}

/* ------------------------------------------------------------ 全书大纲 */

/** 大纲必须有的七段，顺序固定。提示词和「缺段检查」共用这一份，改这里两边一起变。 */
export const OUTLINE_SECTIONS = [
  '一、核心设定',
  '二、主要人物',
  '三、主要场景',
  '四、分卷结构',
  '五、主线节点',
  '六、结局',
  '七、伏笔与回收',
] as const

/** 分卷提示：按任务书里填的总章数算出「大约几卷」，别写死每卷 20 章 */
function volumeHint(brief: ProjectBrief): string {
  const total = brief.totalChapters
  if (total > 0) {
    const volumes = Math.max(1, Math.round(total / 20))
    const per = Math.ceil(total / volumes)
    return `全书共 ${total} 章，按每卷约 ${per} 章的篇幅分 ${volumes} 卷。`
  }
  return '全书总章数还没定：请你先定一个合理的长篇总量（建议 80~200 章），再按每卷 15~25 章分卷。'
}

const OUTLINE_SYSTEM = `你是一位资深的中文小说策划编辑，擅长把一句创意扩成结构扎实、能直接落地的长篇大纲。

铁律：
1. 具体。禁止「经历了一系列事件」「人物逐渐成长」这类空话，每一句都要能被下游直接写出来。
2. 人物必须写清结局，不许含糊，不许「开放式结局」。
3. 用户手填的人物与设定是硬约束，只能补充、不能推翻。
4. 严格按用户要求的标题分段输出，标题原样照抄，七段一段都不能少。不要写开场白（如「好的」「以下是」），不要解释你的思路，不要在结尾加总结。`

/**
 * 「退回重写」的那一句话意见。
 *
 * 领导看完 AI 的产出，写一句哪里不行，就让 AI 照这个重跑。
 * 特意强调「这是返工，不是从头再来」——不写这句，模型经常把已经对的地方也重写一遍，
 * 越改越差（这一步的验收里有一条专门查这句在不在）。
 */
export function feedbackBlock(feedback?: string): string {
  const text = (feedback ?? '').trim()
  if (!text) return ''
  return `
【上一次哪里不行，这一遍必须改】
作者看完上一版，提了这一条意见：
「${text}」

照着改。**这是返工，不是从头再来**：上一版里没被这条意见点到的地方，保持原样，别顺手重写。
`
}

/**
 * 「开始前的要求」。
 *
 * 和 `feedbackBlock` 不是一回事，别合并：
 * - `feedbackBlock` 是**跑完之后**领导发现不对，让他照着重写（返工）。
 * - 这个是**开跑之前**领导先交代一句（省掉那一轮返工）。
 *
 * ⚠️ 必须写明「不能违反铁律」。不然模型会为了满足这条要求去改剧情、加人物——
 * 那正是润色最不能碰的东西（领导要的是改写法，不是改故事）。
 */
export function requestBlock(request?: string): string {
  const text = (request ?? '').trim()
  if (!text) return ''
  return `
【作者对这一次润色的要求】
作者在开始之前特别交代了一句：
「${text}」

**在不违反上面铁律的前提下**（不改剧情、不加人物、字数要达标），优先照这条要求来。
这条要求管的是「怎么写」，不能改变细纲里定下的事件、人物和结局。
`
}

export function buildOutlineMessages(
  project: ProjectState,
  cards: Card[],
  feedback?: string
): ChatMessage[] {
  const user = `请为下面这本书写一份全书大纲。

${briefBlock(project.brief)}
${cardsBlock(cards)}
【要写的内容】
按下面的标题逐段写。标题原样照抄，不要增删段落，不要换成别的标题：

## 一、核心设定
一句话说清：主角是谁、他想要什么、被什么挡着。再补 2~3 句行业背景或世界观。

## 二、主要人物
6~8 个人。每人一段，格式：
- 姓名（身份）：想要什么 / 最大弱点 / 最终命运（写清结局）

## 三、主要场景
3~5 个贯穿全书的地点或舞台。每个一段，格式：
- 场景名（主要出现在第 X 章 ~ 第 Y 章）：是什么地方 / 在这里发生过什么关键事件 / 为什么非它不可

## 四、分卷结构
${volumeHint(project.brief)}
每卷一段，格式：
- 第 N 卷 卷名（第 X 章 ~ 第 Y 章）：这一卷的核心事件，3~5 句 → 卷末转折 / 钩子

## 五、主线节点
按时间顺序列 10~15 个关键转折，每条一行，标出大致章号：
- 第 X 章：发生了什么，导致什么变化

## 六、结局
主角最后得到了什么、失去了什么。最后一幕是什么画面。

## 七、伏笔与回收
5~8 条，每条一行：埋在第 X 章（是什么）→ 第 Y 章回收（怎么收）
${feedbackBlock(feedback)}`

  return [
    { role: 'system', content: OUTLINE_SYSTEM },
    { role: 'user', content: user },
  ]
}

/** 把一行文本规整成「段落名」：去掉 #、粗体、序号、结尾的冒号 */
function outlineKey(raw: string): string {
  return raw
    .replace(/^#{1,6}\s*/, '')
    .replace(/\*\*/g, '')
    .replace(/^[一二三四五六七八九十]+\s*[、.．]\s*/, '')
    .replace(/[:：\s]+$/, '')
    .trim()
}

/**
 * 这些段里缺了哪几段。
 *
 * 模型偶尔会漏写一段（最常见是大纲的「七、伏笔与回收」、记忆卡的「未回收伏笔」）。
 * 与其让领导自己肉眼比对，不如跑完就提示一句。
 * 只认「整行就是标题」的行，免得把正文里的「结局就是……」认成标题。
 */
export function missingSections(text: string, wanted: readonly string[]): string[] {
  const found = new Set<string>()
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.length > 60) continue
    const key = outlineKey(line)
    for (const section of wanted) {
      if (key === outlineKey(section)) found.add(section)
    }
  }
  return wanted.filter((section) => !found.has(section))
}

/** 大纲里缺了哪几段 */
export function outlineMissingSections(text: string): string[] {
  return missingSections(text, OUTLINE_SECTIONS)
}

/* ------------------------------------------------- 本卷规划 + N 章细纲（合并） */

/**
 * 细纲这一环喂进去的东西，顺序固定：
 * 创作任务书 → 人物卡 → 全书大纲 → 本卷规划 → 前面几章的细纲 → **未回收伏笔** → 要写的内容。
 *
 * ⚠️ 「未回收伏笔」是 v0.3.13 补的（方案 A）。补之前细纲只看「计划」（前面几章的细纲），
 * 看不到「实际还没收的线」，于是**伏笔回收没人排计划**——主笔手里虽有清单，
 * 但细纲没给它安排场景，只能硬塞或者干脆忘掉。长篇里伏笔失约多半出在这儿。
 */
const DETAIL_SYSTEM = `你是一位擅长写分集细纲的编剧。你写的细纲要让主笔不加思考就能直接开笔。

铁律：
1. 细到能拍。时间地点、出场人物、发生什么、说了什么、情绪怎么走，都要写出来。
2. 禁止「两人发生冲突」「气氛变得紧张」这种没有信息量的概括，要写出具体是什么冲突。
3. 人物卡里写死的设定（姓名、身份、性格、关系、习惯）一律不许改；本卷规划里定下的事件必须发生。
4. **管住伏笔**。参考「未回收伏笔」那一段：这一批里到了该回收的时候，就把回收这件事
   安排进对应章节的事件里（写清楚在哪一章、怎么收）；还没到时候的别提前用掉，
   也别让一条线一直悬着没人管。
5. 严格按用户要求的标记输出，标题原样照抄。不要写开场白，不要解释，不要在结尾加总结。`

export function buildDetailMessages(options: {
  project: ProjectState
  cards: Card[]
  plans: ChapterPlan[]
  fromChapter: number
  count: number
  volumeNo: number
  feedback?: string
}): ChatMessage[] {
  const { project, cards, plans, fromChapter, count, volumeNo, feedback } = options
  const last = fromChapter + count - 1

  const chapterTitles = Array.from({ length: count }, (_, index) => {
    const no = fromChapter + index
    return `## 第 ${no} 章 细纲
- 时间地点：
- 出场人物：
- 这一章发生什么（按顺序 5~8 句，要具体，不要概括）：
- 关键对话（2~4 句，写出大意即可）：
- 人物情绪走向：
- 本章结尾（钩子，要让人想往下翻）：
- 目标字数：约 ${project.brief.wordsPerChapter > 0 ? project.brief.wordsPerChapter : 2000} 字`
  }).join('\n\n')

  const user = `请为下面这本书写第 ${fromChapter} 章到第 ${last} 章的细纲。

${briefBlock(project.brief)}
${cardsBlock(cards)}
【全书大纲】
${project.outline.trim() || '（还没写，请你先按任务书自行推断主线，再写细纲）'}

${volumePlanBlock(project, fromChapter)}
${recentPlansBlock(plans, fromChapter)}
${foreshadowBlock(project, plans, fromChapter)}
【要写的内容】
现在写第 ${fromChapter} 章到第 ${last} 章，一共 ${count} 章。

第一步先判断：第 ${fromChapter} 章是不是某一卷的第一章？
- 如果是（按上面的分卷结构，它开了一卷新卷），先输出这一卷的「本卷规划」。
- 如果不是新卷的开头，就**不要**输出本卷规划，直接从细纲开始写。

【输出格式】
严格按下面的标记输出，标题原样照抄。

情况一：如果第 ${fromChapter} 章开了新卷，先写这一段（当前应当是第 ${volumeNo} 卷）：

## 本卷规划
- 卷名：
- 这一卷的核心事件（5~8 句，要具体）：
- 人物关系变化：
- 节奏安排（哪几章紧、哪几章缓）：
- 卷末钩子：

情况二：然后是每一章的细纲，一章一段，格式如下：

${chapterTitles}${feedbackBlock(feedback)}`

  return [
    { role: 'system', content: DETAIL_SYSTEM },
    { role: 'user', content: user },
  ]
}

/* ------------------------------------------------------------ 主笔创作 */

/**
 * 主笔这一环必须喂齐的九层上下文，顺序固定。
 *
 * 第 1 层是系统提示词里的「角色设定」，剩下 8 层是那条 user 消息里的分块。
 * 提示词装配与验收脚本共用这一份，改这里两边一起变。
 */
export const DRAFT_LAYERS = [
  '全书大纲',
  '本卷规划',
  '人物档案',
  '前情提要',
  '上一章结尾',
  '未回收伏笔',
  '本章细纲',
  /*
   * ★ 第 8 层（v0.6.0 加）：从参照库里挑出来的写法参考。
   * 只有领导**收下过**参照条目、而且这一章细纲跟它对得上时才有这一层；
   * 没有的话这一段整个不出现（不留空壳，见 buildReferenceBlock）。
   */
  '写法参考',
  '写作要求',
] as const

/** 「上一章结尾」带多少字原文：够接上语气，又不至于把上下文撑爆 */
export const TAIL_CHARS = 1200

/** 前情提要最多带最近几章的记忆卡 */
export const MEMORY_KEEP = 10

const DRAFT_SYSTEM = `你是一位中文小说主笔。你只负责把这一章的细纲写成正文，别的事都不做。

铁律：
1. 只写这一章。不许写下一章的内容，不许把细纲抄一遍当正文。
2. 严格照细纲写：时间地点、出场人物、关键事件、结尾钩子，一个都不能少，顺序也不能乱。
3. 全书大纲里写死的人物身份与最终命运、本卷规划里定下的事件，一律不许改。
4. 人物不许前后矛盾。性格、习惯、说话方式、已经知道的信息，都要跟「前情提要」和「上一章结尾」对得上。
5. 开头直接进场景，接着上一章的语气往下写，不要重新交代背景。
6. 用具体的动作、对话、细节往前推。不要写「他心里很复杂」这类概括。
7. 直接开始写正文。不要写「好的」「以下是」这类开场白，不要解释思路，不要在结尾加总结。`

/**
 * 从一段带标题的文本里，抠出 `title` 这一段的正文。
 *
 * `known` 是「这段文本里可能出现哪些标题」，用来判断什么时候算这一段结束
 * （撞到下一个已知标题就停）。大纲用它抠「七、伏笔与回收」，
 * 记忆卡用它抠「未回收伏笔」——同一套代码，两处格式不会各写各的。
 */
export function sectionOf(text: string, title: string, known: readonly string[]): string {
  const wanted = outlineKey(title)
  const lines = text.split('\n')

  let start = -1
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (!line || line.length > 60) continue
    if (outlineKey(line) === wanted) {
      start = index + 1
      break
    }
  }
  if (start < 0) return ''

  const body: string[] = []
  for (let index = start; index < lines.length; index += 1) {
    const trimmed = lines[index].trim()
    /* 撞到下一个已知标题就停 */
    if (trimmed && trimmed.length <= 60) {
      const key = outlineKey(trimmed)
      if (known.some((item) => outlineKey(item) === key)) break
    }
    body.push(lines[index])
  }
  return body.join('\n').trim()
}

/** 从大纲里抠出某一段的正文（比如「七、伏笔与回收」） */
export function outlineSection(text: string, section: string): string {
  return sectionOf(text, section, OUTLINE_SECTIONS)
}

/** 取一段文本的结尾，尽量从段落边界切，别把一句话切两半 */
export function tailOf(text: string, maxChars = TAIL_CHARS): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed
  const cut = trimmed.slice(-maxChars)
  const boundary = cut.indexOf('\n')
  /* 第一个换行太靠后就不切了，否则剩不下几个字 */
  if (boundary >= 0 && boundary < cut.length - 200) return cut.slice(boundary + 1).trim()
  return cut.trim()
}

/** 前情提要：最近几章压缩出来的记忆卡；还没有记忆卡就拿前几章的细纲顶上 */
export function memoryBlock(plans: ChapterPlan[], uptoChapter: number, keep = MEMORY_KEEP): string {
  const withMemory = plans
    .filter((plan) => plan.memory.trim() && plan.chapterNo < uptoChapter)
    .sort((a, b) => a.chapterNo - b.chapterNo)

  if (withMemory.length > 0) {
    let text = '【前情提要】（最近这几章发生了什么、人物现在是什么状态）\n'
    for (const plan of withMemory.slice(-keep)) {
      text += `\n## 第 ${plan.chapterNo} 章\n${plan.memory.trim()}\n`
    }
    return text
  }

  /* 记忆卡还没生成（记忆官是后面那一环）：退一步用前几章的细纲说明已经发生过什么 */
  const prior = plans
    .filter((plan) => plan.outline.trim() && plan.chapterNo < uptoChapter)
    .sort((a, b) => a.chapterNo - b.chapterNo)
  if (prior.length === 0) return '【前情提要】\n（这是全书开头，前面还没有发生过任何事）\n'

  let text = '【前情提要】（还没有记忆卡，下面是前几章已经定下的细纲，用来避免写重、写矛盾）\n'
  for (const plan of prior.slice(-3)) text += `\n## 第 ${plan.chapterNo} 章\n${plan.outline.trim()}\n`
  return text
}

/** 「这一段其实没有内容」的几种写法，别把「（暂无）」当成一条伏笔喂给模型 */
const EMPTY_ITEM = /^[（(]?\s*(暂无|无|没有|空|略|none)\s*[)）]?$/i

/**
 * 「未回收伏笔」这一层最多列几条。
 *
 * 这是个保险丝：正常的长篇到收尾也到不了 80 条，真到了说明该收的没收完，
 * 但**绝不能让它没上限**（见下面的说明）。
 */
export const FORESHADOW_KEEP = 80

/**
 * 未回收伏笔：大纲里的伏笔清单 + 各章记忆卡里仍标着「未回收伏笔」的。
 *
 * 记忆卡是记忆官按 `MEMORY_SECTIONS` 分段产出的（`## 未回收伏笔` 下面一行一条），
 * 所以这里按段抠。也容忍模型直接写成「未回收伏笔：xxx」一行（没有分段标题）。
 *
 * ★ **同一件事只列一次**（v0.3.13 修，别退回去）。
 *
 * 记忆卡是**滚动**的：每一张都把上一张的清单原样往下传，只有回收掉的才删。
 * 于是第 1 章埋的那条线，会在第 1、2、3……每一张卡里各出现一遍。
 * 早先这里是「把每张卡的清单**并起来**」——同一件事最多被列 N 遍，
 * 这一层随章号**平方级膨胀**：写到第 120 章能涨到 28 万字，请求直接被撑爆。
 * （实测见 `tools/probe_context_size.ts`。）
 *
 * 现在按「同一句话」去重，只保留**最近一次**出现的章号——那才是
 * 「到第几章为止还没收」的准确说法。
 */
export function foreshadowBlock(
  project: ProjectState,
  plans: ChapterPlan[],
  uptoChapter: number
): string {
  const list = outlineSection(project.outline, '七、伏笔与回收')

  /** 去重键 → 这件事最后一次被标记为「还没收」是在第几章 */
  const latest = new Map<string, { item: string; chapterNo: number }>()

  for (const plan of plans) {
    if (plan.chapterNo >= uptoChapter || !plan.memory.trim()) continue

    const collected: string[] = []
    const block = sectionOf(plan.memory, '未回收伏笔', MEMORY_SECTIONS)
    if (block) {
      for (const raw of block.split('\n')) {
        const item = raw.replace(/^[-*•\s]+/, '').trim()
        if (item && !EMPTY_ITEM.test(item)) collected.push(item)
      }
    } else {
      for (const raw of plan.memory.split('\n')) {
        const matched = /^[-*•\s]*未回收伏笔\s*[:：]\s*(.+)$/.exec(raw.trim())
        if (matched && !EMPTY_ITEM.test(matched[1].trim())) collected.push(matched[1].trim())
      }
    }

    for (const item of collected) {
      /* 去重键：抹掉空白再比，容忍「同一句话被抄成不同缩进」 */
      const key = item.replace(/\s+/g, '')
      const seen = latest.get(key)
      if (!seen || plan.chapterNo > seen.chapterNo) {
        latest.set(key, { item, chapterNo: plan.chapterNo })
      }
    }
  }

  const carried = [...latest.values()]
    .sort((a, b) => b.chapterNo - a.chapterNo)
    .slice(0, FORESHADOW_KEEP)
    .map((one) => `第 ${one.chapterNo} 章之后还没收：${one.item}`)

  let text = '【未回收伏笔】\n'
  text += list
    ? `大纲里定下的伏笔清单（还没到回收章的不要提前用掉）：\n${list}\n`
    : '（大纲里没有单列伏笔清单）\n'
  if (carried.length > 0) {
    text += `\n已经埋下、还没回收的：\n${carried.map((one) => `- ${one}`).join('\n')}\n`
  }
  text += '\n写这一章时：该埋的埋、该收的收；已经回收过的伏笔不要重复回收。'
  return text
}

/** 这一章打算写多少字 */
export function targetWordsOf(project: ProjectState): number {
  return project.brief.wordsPerChapter > 0 ? project.brief.wordsPerChapter : 2000
}

/** 写作要求：字数、视角、节奏、禁忌。`extra` 用来追加这一环特有的要求 */
function writingRules(
  project: ProjectState,
  chapterNo: number,
  targetWords: number,
  extra: string[] = []
): string {
  const brief = project.brief
  const low = Math.round(targetWords * 0.9)
  const high = Math.round(targetWords * 1.1)
  const lines = [
    `- 这一章是第 ${chapterNo} 章。`,
    `- 目标字数：${targetWords} 字左右（${low}–${high} 字）。字数不够就把细节、对话、动作写足，不要注水。`,
    '- 视角：跟上一章保持一致，一章之内不换人称，不写主角不可能知道的事。',
    '- 节奏：一章一个完整的小起伏。开头三句就进场景，不要铺垫。',
    brief.genre.trim() ? `- 类型：${brief.genre.trim()}` : '',
    brief.style.trim() ? `- 风格：${brief.style.trim()}` : '',
    brief.audience.trim() ? `- 读者：${brief.audience.trim()}` : '',
    brief.extra.trim() ? `- 作者补充要求：${brief.extra.trim()}` : '',
    '- 禁忌：不要写章节标题以外的小标题；不要写提纲式的短句罗列；不要出现「作为一个 AI」这类跳出故事的表述。',
    ...extra,
  ].filter(Boolean)
  return `【写作要求】\n${lines.join('\n')}\n`
}

/**
 * 装配主笔创作的九层上下文。
 *
 * 按 `docs/v2-设计草案.md` 的配方来，不是把全书塞进去：
 * 总纲 + 本卷 + 最近记忆 + 本章细纲，配上人物档案、上一章结尾、未回收伏笔、写作要求。
 */
export function buildDraftMessages(options: {
  project: ProjectState
  cards: Card[]
  plans: ChapterPlan[]
  chapterNo: number
  /** 上一章的正文（还没定稿就用初稿），用来接语气与衔接 */
  previousText?: string
  /** 「退回重写」的一句话意见 */
  feedback?: string
  /**
   * 参照库里**已经收下**的条目（v0.6.0）。
   *
   * 传进来的是全部，具体用哪几条由 `resolveRefs` 定 ——
   * 默认按本章细纲自动挑；有 `refPins` 时**完全按他指定的那几条**。
   * 挑不出来的话这一层整个不出现。
   */
  references?: DistillRef[]
  /**
   * 领导手动挂靠的条目 id（v0.7.0）。见 `lib/distill/pins.ts`。
   *
   * ★ 有它就**不再自动匹配** —— 他亲手挑了哪几条，主笔就该只看那几条。
   *   掺进去别的，他就没法通过「我挑了什么」预测「主笔看到了什么」。
   */
  refPins?: string[]
}): ChatMessage[] {
  const { project, cards, plans, chapterNo, previousText = '', feedback } = options
  const targetWords = targetWordsOf(project)
  const plan = plans.find((item) => item.chapterNo === chapterNo)
  const tail = tailOf(previousText)
  const referenceBlock = buildReferenceBlock(
    resolveRefs(options.references ?? [], plan?.outline ?? '', options.refPins ?? []).refs
  )

  const user = `请写第 ${chapterNo} 章的正文。

【全书大纲】
${project.outline.trim() || '（还没写全书大纲，请按创作任务书自行把握主线）'}

【本卷规划】
${project.volumePlan.trim() || '（还没定本卷规划，请照全书大纲把握这一卷的走向）'}

${cardsBlock(cards, '人物档案')}
${memoryBlock(plans, chapterNo)}
【上一章结尾】
${tail || '（这是全书第一章，前面还没有正文）'}

${foreshadowBlock(project, plans, chapterNo)}
【本章细纲】
${plan?.outline.trim() || '（这一章还没有细纲，请照全书大纲和本卷规划自行安排）'}

${referenceBlock}${writingRules(project, chapterNo, targetWords)}${feedbackBlock(feedback)}
【怎么交稿】
只输出第 ${chapterNo} 章的正文：第一行写章节标题（形如「第 ${chapterNo} 章 标题」），空一行，然后直接开始写。
不要重复上面任何标记，不要分节，不要加说明或总结。`

  return [
    { role: 'system', content: DRAFT_SYSTEM },
    { role: 'user', content: user },
  ]
}

/* ------------------------------------------------------------ 润色归档 */

/**
 * 润色这一环喂进去的七层。
 *
 * 第 1 层是系统提示词里的角色设定，剩下 6 层在这条 user 消息里。
 * 比主笔少了几层（不要本卷规划、不要上一章结尾）：初稿本身已经把语气带过来了，
 * 这一环的任务是「改写法，不改剧情」，看的是**本章自己**跟大纲/人物/前情对不对得上。
 */
export const POLISH_LAYERS = [
  '全书大纲',
  '人物档案',
  '前情提要',
  '本章细纲',
  '本章初稿',
  '写作要求',
] as const

/** 定稿字数低于目标的这个比例，就触发「字数兜底」 */
export const POLISH_MIN_RATIO = 0.9

const POLISH_SYSTEM = `你是一位中文小说的润色师。你拿到的是一章初稿，任务是把它改成可以定稿的正文。

你要做的三件事：
1. **去掉 AI 味**：删掉套话和空话（「仿佛在诉说着」「心中五味杂陈」「空气仿佛凝固了」
   这类），把概括性的心理描写换成具体的动作、对话与细节，打散机械的排比与重复句式。
2. **把字数补足**：按写作要求里的目标字数。不够就把场景、对话、动作、细节写足，
   不要靠形容词堆砌，也不要重复已经写过的内容来凑数。
3. **查前后矛盾**：人物的性格、身份、称呼、已经知道的信息、时间地点，必须跟全书大纲、
   人物档案、前情提要一致。发现矛盾就改成一致的。

铁律：
1. **不许改剧情**。细纲里定下的事件、出场人物、结尾钩子必须原样保留，顺序也不能乱。
   你只改「怎么写」，不改「写了什么」。
2. 不许增加新的关键事件，不许增加新人物。
3. 直接输出润色后的完整正文，从章节标题开始。不要输出修改说明、不要两版对照、不要加注释。`

export function buildPolishMessages(options: {
  project: ProjectState
  cards: Card[]
  plans: ChapterPlan[]
  chapterNo: number
  /** 主笔交上来的初稿 */
  draft: string
  /** 「退回重写」的一句话意见 */
  feedback?: string
  /** 开始润色**之前**领导提的要求（v0.5.0）。和 feedback 可以同时有 */
  request?: string
}): ChatMessage[] {
  const { project, cards, plans, chapterNo, draft, feedback, request } = options
  const targetWords = targetWordsOf(project)
  const plan = plans.find((item) => item.chapterNo === chapterNo)
  const low = Math.round(targetWords * 0.9)
  const high = Math.round(targetWords * 1.1)

  const user = `请把下面这一章的初稿润色成可以定稿的正文。

【全书大纲】
${project.outline.trim() || '（还没写全书大纲）'}

${cardsBlock(cards, '人物档案')}
${memoryBlock(plans, chapterNo)}
【本章细纲】
${plan?.outline.trim() || '（这一章还没有细纲）'}

【本章初稿】
${draft.trim() || '（还没有初稿，请照细纲直接写出定稿）'}

${writingRules(project, chapterNo, targetWords, [
  '- 这一遍是润色定稿：**不改剧情，只改写法**。',
  '- 去 AI 味是第一要务：删掉套话与空泛的情绪概括，换成具体的动作、对话、细节；打散机械的排比与重复句式。',
  `- 字数要补到 ${targetWords} 字左右（${low}–${high} 字），这是硬要求。`,
])}${requestBlock(request)}${feedbackBlock(feedback)}
【怎么交稿】
只输出润色后的完整正文：第一行是章节标题，空一行，然后接正文。
不要输出修改说明、不要两版对照、不要加注释。`

  return [
    { role: 'system', content: POLISH_SYSTEM },
    { role: 'user', content: user },
  ]
}

/** 字数够不够定稿：低于目标字数的 90% 就算不够，要兜底 */
export function shortOfTarget(body: string, targetWords: number, ratio = POLISH_MIN_RATIO): boolean {
  if (targetWords <= 0) return false
  return countChars(body) < targetWords * ratio
}

/* ------------------------------------------------------------ 连续性记忆 */

/**
 * 记忆卡的三段，顺序固定。提示词、缺段检查、主笔那一环取伏笔，三处共用这一份。
 *
 * ⚠️ 改这里之前先看 `foreshadowBlock()`：它按「未回收伏笔」这个标题去记忆卡里抠内容，
 * 标题改了，下一章主笔就收不到伏笔了。
 */
export const MEMORY_SECTIONS = ['本章发生了什么', '人物状态', '未回收伏笔'] as const

/** 记忆环节喂进去的三样东西（提示词与验收共用这一份） */
export const MEMORY_INPUTS = ['上一版记忆', '本章细纲', '本章正文'] as const

const MEMORY_SYSTEM = `你是一位长篇小说的场记。你唯一的任务是把一章正文压缩成一张记忆卡，
供后面几章写作时查阅。

铁律：
1. **只记事实**。不评价、不抒情、不写读后感、不写「这一章很精彩」这类话。
2. 只写这一章正文里**实际发生**的事，不写推测，不写没发生的事。
3. 严格按用户要求的三个标题输出，标题原样照抄，一段都不能少。
4. 每段都要短。整张卡控制在 400 字以内——这是给后面几章的模型看的，越精炼越有用。
5. 不要写开场白，不要解释，不要在结尾加总结。`

/**
 * 记忆卡只吃三样东西：上一版记忆、本章细纲、本章正文。
 *
 * 特意**不喂全书大纲和人物档案**——这一环是「最便宜的模型只做摘要」，
 * 正文里已经有全部事实，喂多了只是浪费额度。
 */
export function buildMemoryMessages(options: {
  plans: ChapterPlan[]
  chapterNo: number
  /** 这一章的定稿正文 */
  content: string
  /** 「退回重写」的一句话意见 */
  feedback?: string
}): ChatMessage[] {
  const { plans, chapterNo, content, feedback } = options
  const plan = plans.find((item) => item.chapterNo === chapterNo)

  /* 滚动压缩：只带上**上一章**那一张卡，让记忆官在上面增删，不把历史全塞回去 */
  const previous = plans
    .filter((item) => item.memory.trim() && item.chapterNo < chapterNo)
    .sort((a, b) => a.chapterNo - b.chapterNo)
    .slice(-1)[0]

  const user = `请把下面这一章压缩成记忆卡。

【上一版记忆】
${
  previous
    ? `（来自第 ${previous.chapterNo} 章）\n${previous.memory.trim()}`
    : '（这是第一章，之前还没有记忆卡）'
}

【本章细纲】
${plan?.outline.trim() || '（这一章还没有细纲）'}

【本章正文】
${content.trim() || '（这一章还没有正文）'}
${feedbackBlock(feedback)}
【输出格式】
严格按下面的三个标题输出，标题原样照抄，一段都不能少：

## 本章发生了什么
3~5 句，只写事实：谁做了什么、结果是什么。

## 人物状态
每个出场人物一行，格式：
- 姓名：现在在哪 / 知道了什么 / 想要什么 / 身上有什么变化

## 未回收伏笔
一行一条，写清「是什么、跟谁有关」：
- 茶水间那通电话是谁打的
- 抽屉里那份不属于他的工牌

把【上一版记忆】里的未回收伏笔接着往下传：**已经在这一章回收掉的，删掉**。
一条都没有就写：- （暂无）`

  return [
    { role: 'system', content: MEMORY_SYSTEM },
    { role: 'user', content: user },
  ]
}

/** 记忆卡缺了哪几段 */
export function memoryMissingSections(text: string): string[] {
  return missingSections(text, MEMORY_SECTIONS)
}

/* ------------------------------------------------------------ 输出解析 */

export interface ParsedDetail {
  /** 本卷规划正文，没写就是空串 */
  volumePlan: string
  chapters: { chapterNo: number; outline: string }[]
  /** 这一批里没解析出细纲的章号 */
  missing: number[]
}

/** 把一行文本当成标题看：`## 第 11 章 细纲` / `**第11章**` / `第 11 章 细纲` 都认 */
function headingOf(raw: string): string | null {
  const text = raw.trim()
  if (!text || text.length > 60) return null
  const hash = /^#{1,6}\s*(.+?)\s*$/.exec(text)
  if (hash) return hash[1].replace(/[:：]\s*$/, '').trim()
  const bold = /^\*\*(.+?)\*\*\s*$/.exec(text)
  if (bold) return bold[1].replace(/[:：]\s*$/, '').trim()
  /* 没有 # 也没有 ** 的裸标题：只认「第 N 章」和「本卷规划」这两种，避免把正文认成标题 */
  if (/^第\s*[0-9一二三四五六七八九十百]+\s*章/.test(text)) return text
  if (/^本卷规划/.test(text)) return text
  return null
}

/**
 * 从 AI 的合并输出里，按标题切出「本卷规划」和每一章的细纲。
 *
 * 故意写得很宽容，因为模型不会每次都守规矩：
 * - 标题可能是 `###`、`**粗体**`、或者干脆没有 `#`
 * - 章号可能写成第 1、2、3 章（而不是 11、12、13），这时按出现顺序对号入座
 * - 中间可能夹着模型自己加的说明段落，会被归到「上一个标题」里，不影响切分
 */
export function parseDetailOutput(
  text: string,
  fromChapter: number,
  count: number
): ParsedDetail {
  const expected = Array.from({ length: count }, (_, index) => fromChapter + index)
  const sections: { title: string; body: string }[] = []

  let current: { title: string; lines: string[] } | null = null
  for (const raw of text.split('\n')) {
    const title = headingOf(raw)
    if (title) {
      if (current) sections.push({ title: current.title, body: current.lines.join('\n').trim() })
      current = { title, lines: [] }
      continue
    }
    if (current) current.lines.push(raw)
  }
  if (current) sections.push({ title: current.title, body: current.lines.join('\n').trim() })

  /* 本卷规划：标题里带「本卷规划」或「卷规划」就算 */
  const planSection = sections.find((section) => /本卷规划|卷规划/.test(section.title))
  const volumePlan = planSection ? planSection.body : ''

  /* 章节细纲：标题是「第 N 章」的 */
  const chapterSections = sections.filter((section) =>
    /^第\s*[0-9一二三四五六七八九十百]+\s*章/.test(section.title)
  )

  const chapters: { chapterNo: number; outline: string }[] = []
  chapterSections.forEach((section, index) => {
    if (!section.body) return
    const matched = /^第\s*([0-9]+)\s*章/.exec(section.title)
    const numbered = matched ? Number(matched[1]) : NaN
    /* 模型按 1、2、3 编号（而不是 11、12、13）时，按出现顺序对号入座。
       注意：只能落在这一批要求的章号范围内，多出来的（模型自己加的、或者
       续写时重复了一遍的）一律丢掉，免得污染后面的章节。 */
    const chapterNo = expected.includes(numbered) ? numbered : expected[index]
    if (!Number.isFinite(chapterNo) || !expected.includes(chapterNo)) return
    const existing = chapters.find((item) => item.chapterNo === chapterNo)
    if (existing) {
      /* 同一章写了两遍（续写时常见），留更全的那份 */
      if (section.body.length > existing.outline.length) existing.outline = section.body
      return
    }
    chapters.push({ chapterNo, outline: section.body })
  })

  chapters.sort((a, b) => a.chapterNo - b.chapterNo)
  const got = new Set(chapters.map((item) => item.chapterNo))
  const missing = expected.filter((no) => !got.has(no))

  return { volumePlan, chapters, missing }
}

/** 解析结果够不够用：至少要有一章的细纲 */
export function detailUsable(parsed: ParsedDetail): boolean {
  return parsed.chapters.length > 0
}

/* ------------------------------------------------- 初稿（主笔输出）解析 */

export interface ParsedDraft {
  /** 模型自己写的章节标题，没写就是空串 */
  title: string
  /** 正文（不含标题行） */
  body: string
  /** 标题里带的章号，认不出来是 0 */
  chapterNo: number
}

/** 去掉模型习惯包上的 ``` 围栏 */
function stripFences(text: string): string {
  return text
    .split('\n')
    .filter((line) => !/^\s*```[a-zA-Z]*\s*$/.test(line))
    .join('\n')
}

const CN_NUM: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
}

/** 认个简单的中文数字（一 ~ 九十九），认不出来返回 0 */
function chineseNumber(text: string): number {
  if (!/^[一二三四五六七八九十]+$/.test(text)) return 0
  if (text === '十') return 10
  const tenAt = text.indexOf('十')
  if (tenAt < 0) return text.length === 1 ? CN_NUM[text] ?? 0 : 0
  const head = tenAt === 0 ? 1 : CN_NUM[text.slice(0, tenAt)] ?? 0
  if (!head) return 0
  const rest = text.slice(tenAt + 1)
  if (!rest) return head * 10
  const tail = CN_NUM[rest] ?? 0
  return tail ? head * 10 + tail : 0
}

/** 这一行是不是章节标题；是的话把章号和标题认出来 */
function draftTitleOf(raw: string): { chapterNo: number; title: string } | null {
  const text = raw
    .trim()
    .replace(/^#{1,6}\s*/, '')
    .replace(/^\*\*(.+?)\*\*$/, '$1')
    .replace(/^[【[]\s*/, '')
    .replace(/\s*[】\]]$/, '')
    .replace(/[:：]\s*$/, '')
    .trim()
  if (!text || text.length > 40) return null

  const matched = /^第\s*([0-9０-９]+|[一二三四五六七八九十]+)\s*章\s*(.*)$/.exec(text)
  if (!matched) return null
  const rawNo = matched[1].replace(/[０-９]/g, (ch) => String(ch.charCodeAt(0) - 0xff10))
  const chapterNo = /^[0-9]+$/.test(rawNo) ? Number(rawNo) : chineseNumber(rawNo)
  return { chapterNo, title: text }
}

/**
 * 开头这几句是模型的客套话，不是正文。
 *
 * 判得很紧：除了要有客套话的开头，还得明显是在交代自己在干什么
 * （以冒号收尾，或者提到「正文 / 如下 / 往下写」）。
 * 否则「这是一个雨夜。」这种正常的第一句会被当成客套话删掉——那是要命的。
 */
function isOpeningNoise(line: string): boolean {
  const text = line.trim()
  if (!text || text.length > 30) return false
  if (!/[：:]$/.test(text) && !/正文|如下|往下写/.test(text)) return false
  return /^(好的|好[，,。]|以下是|下面是|这是|明白|收到|没问题|当然)/.test(text)
}

/**
 * 把模型交上来的这一章理干净：拆出标题和正文。
 *
 * 模型不会每次都守规矩，所以容错是必要的：
 * - 外面可能包一层 ``` 围栏
 * - 标题可能写成 `# 第 3 章 雨夜`、`**第3章**`、或者干脆没写
 * - 标题前面可能多一句「好的，以下是第三章的正文」
 * - 结尾可能自己加一句「（本章完）」
 */
export function parseDraftOutput(text: string): ParsedDraft {
  const lines = stripFences(text).split('\n')

  let title = ''
  let chapterNo = 0
  let start = 0

  /* 先跳过开头的空行和客套话，再看第一行是不是标题 */
  let probe = 0
  let noise = 0
  while (probe < lines.length && noise < 3) {
    const line = lines[probe]
    if (!line.trim()) {
      probe += 1
      continue
    }
    const found = draftTitleOf(line)
    if (found) {
      title = found.title
      chapterNo = found.chapterNo
      start = probe + 1
      break
    }
    if (isOpeningNoise(line)) {
      noise += 1
      probe += 1
      continue
    }
    break
  }

  let body = lines.slice(start).join('\n').trim()
  /* 结尾常见的尾巴，去掉 */
  body = body
    .replace(/\n+\s*[（(]?\s*(本章完|全文完|字数[:：][^)）]*)\s*[)）]?\s*$/, '')
    .trim()

  return { title, body, chapterNo }
}

/** 这一章交的稿够不够用：至少得有像样的正文 */
export function draftUsable(parsed: ParsedDraft): boolean {
  return countChars(parsed.body) >= 200
}

/** 正文比目标字数差多少；负数表示已经够了 */
export function draftShortfall(body: string, targetWords: number): number {
  if (targetWords <= 0) return 0
  return targetWords - countChars(body)
}

/**
 * 把记忆官交上来的卡理干净。
 *
 * 记忆卡没有标题行要拆（三个 `##` 段本身就是格式），所以只做两件事：
 * 去掉 ``` 围栏、去掉开头那句客套话。
 */
export function parseMemoryOutput(text: string): string {
  const lines = stripFences(text).split('\n')

  let start = 0
  while (start < lines.length && !lines[start].trim()) start += 1
  let noise = 0
  while (start < lines.length && noise < 2 && isOpeningNoise(lines[start])) {
    noise += 1
    start += 1
  }

  return lines.slice(start).join('\n').trim()
}
