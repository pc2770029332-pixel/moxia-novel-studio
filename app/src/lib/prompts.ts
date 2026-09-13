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
import type { Card, ChapterPlan, ProjectBrief, ProjectState } from './types'
import { CARD_KIND_LABEL } from './types'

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
export function cardsBlock(cards: Card[]): string {
  if (cards.length === 0) return '【已有的人物与设定】\n（暂无，请你来定）\n'
  const order: Card['kind'][] = ['character', 'world', 'idea']
  let text = '【已有的人物与设定】（作者手填的，必须尊重，不要另起炉灶）\n'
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

export function buildOutlineMessages(project: ProjectState, cards: Card[]): ChatMessage[] {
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
5~8 条，每条一行：埋在第 X 章（是什么）→ 第 Y 章回收（怎么收）`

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
 * 大纲里缺了哪几段。
 *
 * 模型偶尔会漏写一段（最常见是「七、伏笔与回收」）。与其让领导自己肉眼比对，
 * 不如跑完就提示一句。只认「整行就是标题」的行，免得把正文里的「结局就是……」认成标题。
 */
export function outlineMissingSections(text: string): string[] {
  const found = new Set<string>()
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.length > 60) continue
    const key = outlineKey(line)
    for (const section of OUTLINE_SECTIONS) {
      if (key === outlineKey(section)) found.add(section)
    }
  }
  return OUTLINE_SECTIONS.filter((section) => !found.has(section))
}

/* ------------------------------------------------- 本卷规划 + N 章细纲（合并） */

const DETAIL_SYSTEM = `你是一位擅长写分集细纲的编剧。你写的细纲要让主笔不加思考就能直接开笔。

铁律：
1. 细到能拍。时间地点、出场人物、发生什么、说了什么、情绪怎么走，都要写出来。
2. 禁止「两人发生冲突」「气氛变得紧张」这种没有信息量的概括，要写出具体是什么冲突。
3. 人物卡里写死的设定（姓名、身份、性格、关系、习惯）一律不许改；本卷规划里定下的事件必须发生。
4. 严格按用户要求的标记输出，标题原样照抄。不要写开场白，不要解释，不要在结尾加总结。`

export function buildDetailMessages(options: {
  project: ProjectState
  cards: Card[]
  plans: ChapterPlan[]
  fromChapter: number
  count: number
  volumeNo: number
}): ChatMessage[] {
  const { project, cards, plans, fromChapter, count, volumeNo } = options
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

${chapterTitles}`

  return [
    { role: 'system', content: DETAIL_SYSTEM },
    { role: 'user', content: user },
  ]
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
