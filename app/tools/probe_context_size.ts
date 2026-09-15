/**
 * 量一量：主笔一次到底吃进去多少字。
 *
 * 领导问的：「一张 2000 字，写到第十章时主笔一次接收了哪些东西，具体一点」。
 *
 * 做法：**不估**。用真实的提示词装配函数（`buildDraftMessages` 等）拼出提示词，
 * 再按【标记】切成层，逐层数字符。
 *
 * ⚠️ 两类数字要分清：
 *   - **实测**：固定文案（system、写作要求、框架标记）+ 硬上限（上一章结尾 1200 字、
 *     前情提要最多 10 张卡）——这些是代码写死的，数字就是真的。
 *   - **按典型体量填**：大纲 / 人物卡 / 本卷规划 / 细纲 / 记忆卡是模型生成的，
 *     这里按提示词自己要求的体量填进去量。真实值会上下浮动，脚本里标了「典型」。
 */

import {
  buildDetailMessages,
  buildDraftMessages,
  buildMemoryMessages,
  buildPolishMessages,
  MEMORY_KEEP,
  TAIL_CHARS,
} from '../src/lib/prompts'
import { DEFAULT_PROJECT, type Card, type ChapterPlan, type ProjectState } from '../src/lib/types'

/* ------------------------------------------------------------------ 造数据 */

/** 用汉字填满指定字数，方便精确控制体量 */
const fill = (chars: number) => '文'.repeat(Math.max(0, chars))

const section = (title: string, chars: number) => `## ${title}\n${fill(chars)}\n`

/** 典型体量的全书大纲：七段齐全，按提示词要求的「具体」程度填 */
const outline = [
  section('一、核心设定', 260),
  section('二、主要人物', 620),
  section('三、主要场景', 200),
  section('四、分卷结构', 300),
  section('五、主线节点', 700),
  section('六、结局', 260),
  section('七、伏笔与回收', 320),
].join('\n')

/** 典型体量的人物卡：8 张，每张 80 字 */
const cards: Card[] = Array.from({ length: 8 }, (_, i) => ({
  id: `c${i}`,
  bookId: 'b1',
  kind: i < 6 ? 'character' : 'world',
  title: `人物或设定${i + 1}`,
  body: fill(80),
  order: i,
  updatedAt: 0,
})) as Card[]

/** 典型体量的一张记忆卡：三段标题齐全，整卡 400 字（清单只占其中一部分） */
function memoryCard(chapterNo: number, total = 400, outstanding = 2): string {
  const heads = '## 本章发生了什么\n## 人物状态\n## 未回收伏笔\n'
  /* 记忆官被要求整卡不超过 400 字，所以清单放不下就只能留最近几条。
     早期漏掉的那些，靠「按章并起来去重」捞回来——这正是去重的价值。 */
  const budget = Math.floor(total * 0.4)
  const items: string[] = []
  for (let i = outstanding; i >= 1; i -= 1) {
    const line = `- 第 ${i} 章留下的线索${i}（跟某人有关，还没解释）`
    if (items.join('\n').length + line.length > budget) break
    items.unshift(line)
  }
  const itemText = items.join('\n')
  const narrative = Math.max(0, total - heads.length - itemText.length)
  return (
    `${'## 本章发生了什么\n'}${fill(Math.floor(narrative * 0.5))}\n` +
    `${'## 人物状态\n'}${fill(Math.ceil(narrative * 0.5))}\n` +
    `## 未回收伏笔\n${itemText}`
  )
}

const planOf = (chapterNo: number, outlineText: string, memory = ''): ChapterPlan => ({
  id: `b1#${chapterNo}`,
  bookId: 'b1',
  chapterNo,
  outline: outlineText,
  memory,
  updatedAt: 0,
})

/** 典型体量的一章细纲：七项齐全，约 450 字 */
const detailOf = (chapterNo: number) =>
  `## 第 ${chapterNo} 章 细纲\n` +
  `- 时间地点：${fill(20)}\n` +
  `- 出场人物：${fill(20)}\n` +
  `- 这一章发生什么（按顺序 5~8 句，要具体，不要概括）：${fill(180)}\n` +
  `- 关键对话（2~4 句，写出大意即可）：${fill(80)}\n` +
  `- 人物情绪走向：${fill(40)}\n` +
  `- 本章结尾（钩子，要让人想往下翻）：${fill(40)}\n` +
  `- 目标字数：约 2000 字`

const project = (over: Partial<ProjectState> = {}): ProjectState => ({
  ...DEFAULT_PROJECT,
  bookId: 'b1',
  brief: {
    ...DEFAULT_PROJECT.brief,
    genre: '都市犯罪',
    style: '冷峻、快节奏',
    audience: '18–35 岁',
    theme: '一个人怎么在体制里保住自己',
    reference: '《沉默的真相》',
    extra: '不要写超自然元素',
    totalChapters: 120,
    wordsPerChapter: 2000,
    totalWords: 240000,
  },
  outline,
  volumePlan: `- 卷名：暗流\n- 这一卷的核心事件（5~8 句，要具体）：${fill(300)}\n- 人物关系变化：${fill(60)}\n- 节奏安排：${fill(40)}\n- 卷末钩子：${fill(40)}`,
  volumePlanFor: 1,
  ...over,
})

/**
 * 「正要开写第 N 章」时的库：1..N-1 章写完了、都有记忆卡；第 N 章有细纲但还没记忆卡。
 *
 * `foreshadowModel` 决定每张卡里留几条未回收伏笔：
 *   - `'carry'`：模拟真实情况——记忆官把上一版的清单原样往下传，
 *     每章再新增 2 条、回收掉 1 条，所以**未回收清单是累积的**。
 */
const plansUpTo = (
  chapterNo: number,
  cardChars = 400,
  foreshadowModel: 'flat' | 'carry' = 'carry'
) => {
  const plans: ChapterPlan[] = []
  let outstanding = 0
  for (let no = 1; no < chapterNo; no += 1) {
    outstanding = foreshadowModel === 'flat' ? 2 : Math.max(1, outstanding + 1)
    plans.push(planOf(no, detailOf(no), memoryCard(no, cardChars, outstanding)))
  }
  plans.push(planOf(chapterNo, detailOf(chapterNo)))
  return plans
}

/* ------------------------------------------------- 把提示词按【标记】切成层 */

const MARKERS = [
  '【全书大纲】',
  '【本卷规划】',
  '【人物档案】',
  '【前情提要】',
  '【上一章结尾】',
  '【未回收伏笔】',
  '【本章细纲】',
  '【写作要求】',
] as const

function splitLayers(user: string): { name: string; chars: number }[] {
  const hits: { name: string; at: number }[] = []
  for (const marker of MARKERS) {
    const at = user.indexOf(marker)
    if (at >= 0) hits.push({ name: marker.replace(/[【】]/g, ''), at })
  }
  hits.sort((a, b) => a.at - b.at)

  const out: { name: string; chars: number }[] = []
  const head = hits.length > 0 ? hits[0].at : user.length
  out.push({ name: '开头那段引导语', chars: head })
  for (let i = 0; i < hits.length; i += 1) {
    const end = i + 1 < hits.length ? hits[i + 1].at : user.length
    out.push({ name: hits[i].name, chars: end - hits[i].at })
  }
  return out
}

const pad = (text: string, width: number) => {
  let out = String(text)
  let len = 0
  for (const ch of out) len += /[\u4e00-\u9fa5\uff00-\uffef]/.test(ch) ? 2 : 1
  while (len < width) {
    out += ' '
    len += 1
  }
  return out
}

const show = (rows: { name: string; chars: number }[], title: string) => {
  console.log(`\n${title}`)
  let total = 0
  for (const row of rows) {
    total += row.chars
    console.log(`  ${pad(row.name, 22)} ${String(row.chars).padStart(6)} 字`)
  }
  console.log(`  ${pad('合计', 22)} ${String(total).padStart(6)} 字`)
  return total
}

/* ================================================== 一、第 10 章主笔吃了什么 */

console.log('='.repeat(62))
console.log('【一】写到第 10 章时，主笔一次收到的东西（每章 2000 字）')
console.log('='.repeat(62))

const ch10Plans = plansUpTo(10)
const ch10 = buildDraftMessages({
  project: project(),
  cards,
  plans: ch10Plans,
  chapterNo: 10,
  previousText: fill(2000),
})

const systemChars = ch10[0].content.length
const userChars = ch10[1].content.length
const layers = splitLayers(ch10[1].content)

console.log(`\n  ① 角色设定（system，固定文案，实测）        ${systemChars} 字`)
const bodyTotal = show(layers, '  ② 正式内容（user 消息，切成层）')
console.log(
  `\n  主笔这一次总共送出去：${systemChars + userChars} 字` +
    `（其中正式内容 ${bodyTotal} 字，框架标记与引导语 ${userChars - bodyTotal} 字）`
)
console.log(
  `  模型要吐回来：约 2000 字正文\n` +
    `  → 一次请求的量级：送出去约 ${systemChars + userChars} 字，收回来 2000 字`
)

/* ====================================== 二、写到后面会不会越堆越多 */

console.log('\n' + '='.repeat(62))
console.log('【二】越写越长吗？前情提要和未回收伏笔随章号怎么变')
console.log('='.repeat(62))
console.log(
  `  （前情提要最多带 ${MEMORY_KEEP} 张卡；每张卡按 400 字算；` +
    `记忆官每章新增 2 条伏笔、回收 1 条 → 未回收清单逐章累积）\n`
)

console.log(
  `  ${pad('写到第几章', 14)}${pad('记忆卡张数', 12)}${pad('前情提要', 10)}` +
    `${pad('未回收伏笔', 12)}${pad('主笔总共', 10)}`
)

for (const chapterNo of [1, 3, 5, 10, 11, 20, 50, 120]) {
  const plans = plansUpTo(chapterNo)
  const messages = buildDraftMessages({
    project: project(),
    cards,
    plans,
    chapterNo,
    previousText: fill(2000),
  })
  const parts = splitLayers(messages[1].content)
  const pick = (name: string) => parts.find((p) => p.name === name)?.chars ?? 0
  const cardsUsed = Math.min(MEMORY_KEEP, Math.max(0, chapterNo - 1))
  const total = messages[0].content.length + messages[1].content.length
  console.log(
    `  ${pad(String(chapterNo), 14)}${pad(String(cardsUsed), 12)}` +
      `${pad(String(pick('前情提要')), 10)}${pad(String(pick('未回收伏笔')), 12)}` +
      `${pad(String(total), 10)}`
  )
}

/* ============================== 三、同一章，四个环节各送出多少 */

console.log('\n' + '='.repeat(62))
console.log('【三】同一章（第 10 章）四个环节各送出多少字')
console.log('='.repeat(62))

const all = buildDraftMessages({
  project: project(),
  cards,
  plans: ch10Plans,
  chapterNo: 10,
  previousText: fill(2000),
})
const polish = buildPolishMessages({
  project: project(),
  cards,
  plans: ch10Plans,
  chapterNo: 10,
  draft: fill(2000),
})
const memory = buildMemoryMessages({
  plans: ch10Plans,
  chapterNo: 10,
  content: fill(2000),
})
const detail = buildDetailMessages({
  project: project(),
  cards,
  plans: ch10Plans,
  fromChapter: 10,
  count: 3,
  volumeNo: 1,
})

const sizeOf = (messages: { content: string }[]) =>
  messages.reduce((sum, m) => sum + m.content.length, 0)

console.log(`\n  ${pad('环节', 12)}${pad('送出', 10)}${pad('收回', 10)}${pad('备注', 30)}`)
console.log(
  `  ${pad('主笔', 12)}${pad(String(sizeOf(all)), 10)}${pad('2000', 10)}${pad('九层，最重', 30)}`
)
console.log(
  `  ${pad('润色', 12)}${pad(String(sizeOf(polish)), 10)}${pad('2000', 10)}${pad('七层，少本卷规划与上一章结尾', 30)}`
)
console.log(
  `  ${pad('记忆', 12)}${pad(String(sizeOf(memory)), 10)}${pad('400', 10)}${pad('只吃三样，最便宜', 30)}`
)
console.log(
  `  ${pad('细纲', 12)}${pad(String(sizeOf(detail)), 10)}${pad('3×450', 10)}${pad('一次 3 章，喂料也重', 30)}`
)

/* ============================================ 四、几个硬上限（实测） */

console.log('\n' + '='.repeat(62))
console.log('【四】写死在代码里的几个上限（实测）')
console.log('='.repeat(62))
console.log(`  上一章结尾最多带        ${TAIL_CHARS} 字`)
console.log(`  前情提要最多带          ${MEMORY_KEEP} 张记忆卡`)
console.log(`  记忆卡本身要求不超过    400 字（提示词里的铁律，不是代码强制）`)
console.log(`  大纲固定七段 / 细纲一次 3 章（DETAIL_BATCH）`)
console.log('\n量完了。\n')
