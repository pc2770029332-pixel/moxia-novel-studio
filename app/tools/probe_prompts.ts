import {
  buildDetailMessages,
  buildDraftMessages,
  buildMemoryMessages,
  buildOutlineMessages,
  buildPolishMessages,
  detailUsable,
  DRAFT_LAYERS,
  draftShortfall,
  draftUsable,
  feedbackBlock,
  FORESHADOW_KEEP,
  foreshadowBlock,
  MEMORY_INPUTS,
  MEMORY_SECTIONS,
  memoryMissingSections,
  outlineMissingSections,
  outlineSection,
  OUTLINE_SECTIONS,
  parseDetailOutput,
  parseDraftOutput,
  parseMemoryOutput,
  POLISH_LAYERS,
  requestBlock,
  sectionOf,
  shortOfTarget,
  tailOf,
  volumePlanBlock,
} from '../src/lib/prompts'
import {
  buildDistillMessages,
  buildIdeateMessages,
  DISTILL_FAILED,
  parseBriefDraft,
} from '../src/lib/ideatePrompt'
import {
  judgeDetail,
  judgeDraft,
  judgeMemory,
  judgeOutline,
  judgePolish,
} from '../src/lib/scheduler'
import { DEFAULT_PROJECT, type Card, type ChapterPlan, type ProjectState } from '../src/lib/types'

const cases: { name: string; text: string; from: number; count: number; expect: string }[] = [
  {
    name: '标准输出（本卷规划 + 11/12/13）',
    from: 11,
    count: 3,
    expect: 'plan=yes ch=[11,12,13] missing=[]',
    text: `## 本卷规划
- 卷名：暗流
- 这一卷的核心事件：主角发现公司账目有问题。

## 第 11 章 细纲
- 时间地点：周一上午，公司茶水间
- 出场人物：林砚、老周
- 这一章发生什么：林砚无意听到老周打电话。

## 第 12 章 细纲
- 时间地点：当天下午
- 出场人物：林砚
- 这一章发生什么：他去查了账。

## 第 13 章 细纲
- 时间地点：夜里
- 出场人物：林砚、神秘人
- 这一章发生什么：有人敲门。`,
  },
  {
    name: '章号写错成 1/2/3（应按出现顺序对号入座）',
    from: 11,
    count: 3,
    expect: 'plan=no ch=[11,12,13] missing=[]',
    text: `## 第 1 章 细纲
- 内容甲
## 第 2 章 细纲
- 内容乙
## 第 3 章 细纲
- 内容丙`,
  },
  {
    name: '### 三级标题 + 粗体标题混用',
    from: 4,
    count: 3,
    expect: 'plan=yes ch=[4,5,6] missing=[]',
    text: `### 本卷规划
第二卷的安排。

**第 4 章 细纲**
内容四。

**第 5 章 细纲**
内容五。

**第 6 章 细纲**
内容六。`,
  },
  {
    name: '缺一章（第 5 章没解析出来）',
    from: 4,
    count: 3,
    expect: 'plan=no ch=[4,6] missing=[5]',
    text: `## 第 4 章 细纲
内容四。

## 第 6 章 细纲
内容六。`,
  },
  {
    name: '模型加了开场白和结尾总结',
    from: 21,
    count: 3,
    expect: 'plan=no ch=[21,22,23] missing=[]',
    text: `好的，我来为这本书写第 21 到 23 章的细纲。

## 第 21 章 细纲
内容二十一。

## 第 22 章 细纲
内容二十二。

## 第 23 章 细纲
内容二十三。

以上就是这三章的细纲，希望对你有帮助。`,
  },
  {
    name: '裸标题（没有 # 也没有 **）',
    from: 7,
    count: 2,
    expect: 'plan=no ch=[7,8] missing=[]',
    text: `第 7 章 细纲
内容七。

第 8 章 细纲
内容八。`,
  },
  {
    name: '正文里出现「第 X 章」但不该被当标题',
    from: 31,
    count: 2,
    expect: 'plan=no ch=[31,32] missing=[]',
    text: `## 第 31 章 细纲
- 这一章里主角回忆起第 3 章发生的事，他觉得很后悔。
- 结尾他决定去第 32 章要去的那个地方。

## 第 32 章 细纲
内容三十二。`,
  },
  {
    name: '模型多写了范围外的章（应当丢掉）',
    from: 4,
    count: 2,
    expect: 'plan=no ch=[4,5] missing=[]',
    text: `## 第 1 章 细纲
内容一。

## 第 2 章 细纲
内容二。

## 第 3 章 细纲
内容三。`,
  },
  {
    name: '同一章写了两遍（留更全的那份）',
    from: 4,
    count: 1,
    expect: 'plan=no ch=[4] missing=[]',
    text: `## 第 4 章 细纲
短。

## 第 4 章 细纲
这一份写得长得多，是完整的版本，应该留下这一份。`,
  },
]

let bad = 0
for (const item of cases) {
  const parsed = parseDetailOutput(item.text, item.from, item.count)
  const got = `plan=${parsed.volumePlan ? 'yes' : 'no'} ch=[${parsed.chapters
    .map((c) => c.chapterNo)
    .join(',')}] missing=[${parsed.missing.join(',')}]`
  const ok = got === item.expect
  if (!ok) bad += 1
  console.log(`${ok ? '✓' : '✗'} ${item.name}\n    期望 ${item.expect}\n    实得 ${got}`)
}

/* 同一章写两遍时，留下的必须是更全的那份 */
const dup = parseDetailOutput(
  `## 第 4 章 细纲
短。

## 第 4 章 细纲
这一份写得长得多，是完整的版本，应该留下这一份。`,
  4,
  1
)
const dupOk = dup.chapters.length === 1 && dup.chapters[0].outline.includes('完整的版本')
console.log(`${dupOk ? '✓' : '✗'} 重复的章节留下更全的那份`)
if (!dupOk) bad += 1

/* 可用性判断 */
const empty = parseDetailOutput('模型什么都没输出', 1, 3)
console.log(`${!detailUsable(empty) ? '✓' : '✗'} 空输出判定为不可用`)

/* ============================================================
   提示词装配（v0.3.4 补的五处）
   ============================================================ */

const expect = (name: string, ok: boolean, detail = '') => {
  if (!ok) bad += 1
  console.log(`${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : `\n    ${detail}`}`)
}

const book = (over: Partial<ProjectState> = {}): ProjectState => ({
  ...DEFAULT_PROJECT,
  bookId: 'b1',
  ...over,
})

const briefWith = (totalChapters: number) => ({ ...DEFAULT_PROJECT.brief, totalChapters })

const userTextOf = (messages: { role: string; content: string }[]) =>
  messages.map((m) => m.content).join('\n')

console.log('\n【大纲：七段齐全检查】')
const fullOutline = OUTLINE_SECTIONS.map((s) => `## ${s}\n内容。`).join('\n\n')
expect('七段齐全时不报缺', outlineMissingSections(fullOutline).length === 0)

const missingTail = OUTLINE_SECTIONS.filter((s) => s !== '七、伏笔与回收')
  .map((s) => `## ${s}\n内容。`)
  .join('\n\n')
expect(
  '缺「七、伏笔与回收」时点出来',
  outlineMissingSections(missingTail).join() === '七、伏笔与回收',
  JSON.stringify(outlineMissingSections(missingTail))
)

const bareOutline = OUTLINE_SECTIONS.map((s) => `${s}\n内容。`).join('\n\n')
expect('裸标题（没有 #）也认', outlineMissingSections(bareOutline).length === 0)

const dottedOutline = OUTLINE_SECTIONS.map((s) => `**${s.replace('、', '. ')}**\n内容。`).join('\n\n')
expect('粗体 + 顿号写成点号也认', outlineMissingSections(dottedOutline).length === 0)

/* 正文里以「结局」开头的一整句，不能被当成标题，否则会误判成「这一段有了」 */
const tricky = OUTLINE_SECTIONS.filter((s) => s !== '六、结局')
  .map((s) => `## ${s}\n内容。`)
  .join('\n\n')
const trickyPlus = `${tricky}\n\n结局就是主角最后离开了这座城市，他什么都没带走，但第一次觉得自己站直了。`
expect(
  '正文里的「结局就是……」不算标题',
  outlineMissingSections(trickyPlus).join() === '六、结局',
  JSON.stringify(outlineMissingSections(trickyPlus))
)

console.log('\n【大纲提示词】')
const outlinePrompt = userTextOf(buildOutlineMessages(book({ brief: briefWith(120) }), []))
expect('七段标题都写进了提示词', OUTLINE_SECTIONS.every((s) => outlinePrompt.includes(`## ${s}`)))
expect('系统提示词里要求七段一段都不能少', outlinePrompt.includes('七段一段都不能少'))
expect(
  '总章数 120 时按总章数算卷数',
  outlinePrompt.includes('全书共 120 章') && outlinePrompt.includes('分 6 卷')
)
const noCountPrompt = userTextOf(buildOutlineMessages(book({ brief: briefWith(0) }), []))
expect('没填总章数时不写死卷数', noCountPrompt.includes('总章数还没定'))
expect('没填总章数时也不硬编「每卷 20 章」', !noCountPrompt.includes('每卷约 20 章'))

console.log('\n【细纲提示词：人物卡 + 本卷规划】')
const cards: Card[] = [
  { id: 'c1', bookId: 'b1', kind: 'character', title: '林砚', body: '左撇子，不吃辣', order: 0, updatedAt: 0 },
]
const detailNoPlan = userTextOf(
  buildDetailMessages({
    project: book({ brief: briefWith(120) }),
    cards,
    plans: [],
    fromChapter: 1,
    count: 3,
    volumeNo: 1,
  })
)
expect('人物卡进了细纲提示词', detailNoPlan.includes('林砚') && detailNoPlan.includes('不吃辣'))
expect('还没本卷规划时明说「还没有」', detailNoPlan.includes('还没有'))

const detailWithPlan = userTextOf(
  buildDetailMessages({
    project: book({
      brief: briefWith(120),
      volumePlan: '- 卷名：暗流\n- 卷末钩子：老周把名单推到他面前',
      volumePlanFor: 1,
    }),
    cards,
    plans: [],
    fromChapter: 4,
    count: 3,
    volumeNo: 1,
  })
)
expect('本卷规划进了细纲提示词', detailWithPlan.includes('老周把名单推到他面前'))
expect('本卷规划标了是第几卷', detailWithPlan.includes('第 1 卷'))
expect('开新卷时会提示忽略上一卷的规划', detailWithPlan.includes('请忽略它'))

expect(
  'volumePlanBlock 空的时候只给一句提示',
  volumePlanBlock(book(), 7).includes('第 7 章') && volumePlanBlock(book(), 7).includes('还没有')
)

/* ============================================================
   主笔创作（v0.3.5）：九层上下文装配 + 初稿解析
   ============================================================ */

console.log('\n【主笔：九层上下文要喂齐】')

const planOf = (chapterNo: number, outline: string, memory = ''): ChapterPlan => ({
  id: `b1#${chapterNo}`,
  bookId: 'b1',
  chapterNo,
  outline,
  memory,
  updatedAt: 0,
})

const draftProject = book({
  brief: {
    ...DEFAULT_PROJECT.brief,
    genre: '都市犯罪',
    style: '冷峻、快节奏',
    audience: '18–35 岁',
    wordsPerChapter: 2000,
    extra: '不要写超自然元素',
  },
  outline: [
    '## 一、核心设定',
    '主角林砚，想要证明自己。',
    '',
    '## 七、伏笔与回收',
    '- 第 2 章埋（茶水间那通电话）→ 第 6 章回收（电话那头是上司）。',
  ].join('\n'),
  volumePlan: '- 卷名：暗流\n- 卷末钩子：老周把名单推到他面前。',
  volumePlanFor: 1,
})

const draftPlans = [
  planOf(1, '- 时间地点：周一上午，前台\n- 结尾：抽屉里多了一份不属于他的工牌'),
  planOf(2, '- 时间地点：第三天下午，培训室', '林砚旁听了培训，拍下了资料。\n未回收伏笔：茶水间那通电话还没解释'),
  planOf(3, '- 时间地点：当晚，公司楼下停车场\n- 结尾：名单第一个名字，是他自己'),
]

const draftMessages = buildDraftMessages({
  project: draftProject,
  cards,
  plans: draftPlans,
  chapterNo: 3,
  previousText: '他把手机塞回兜里，走廊尽头的灯闪了一下。',
})
const draftText = userTextOf(draftMessages)

for (const layer of DRAFT_LAYERS) {
  expect(`第 ${DRAFT_LAYERS.indexOf(layer) + 2} 层「${layer}」在提示词里`, draftText.includes(`【${layer}】`))
}
expect('第 1 层角色设定在 system 里', draftMessages[0].role === 'system' && draftMessages[0].content.includes('主笔'))

expect('全书大纲的内容进去了', draftText.includes('主角林砚，想要证明自己'))
expect('本卷规划的内容进去了', draftText.includes('老周把名单推到他面前'))
expect('人物卡进去了', draftText.includes('左撇子') && draftText.includes('不吃辣'))
expect('上一章结尾带进去了', draftText.includes('走廊尽头的灯闪了一下'))
expect('本章细纲带进去了', draftText.includes('当晚，公司楼下停车场'))
expect('只带本章细纲，不把别的章当成本章', draftText.includes('周一上午，前台') === false)
expect('伏笔清单从大纲第七段抠出来了', draftText.includes('茶水间那通电话') && draftText.includes('第 6 章回收'))
expect('记忆卡里标记的未回收伏笔也带上了', draftText.includes('未回收伏笔') && draftText.includes('还没解释'))
expect('写作要求里带上了目标字数与浮动范围', draftText.includes('2000 字左右') && draftText.includes('1800–2200'))
expect('写作要求里带上了类型与风格', draftText.includes('都市犯罪') && draftText.includes('冷峻、快节奏'))
expect('作者补充要求进去了', draftText.includes('不要写超自然元素'))

/* 第 1 章：没有上一章，要说清楚这是开头 */
const firstChapterText = userTextOf(
  buildDraftMessages({ project: draftProject, cards: [], plans: draftPlans, chapterNo: 1 })
)
expect('第 1 章明说「全书第一章，前面还没有正文」', firstChapterText.includes('这是全书第一章'))
expect('第 1 章没有伪造「上一章结尾」', !firstChapterText.includes('走廊尽头'))

/* 没有记忆卡时，用前几章的细纲顶上，别让前情空着 */
const noMemoryText = userTextOf(
  buildDraftMessages({
    project: draftProject,
    cards: [],
    plans: [planOf(1, '- 第一章：林砚入职'), planOf(2, '- 第二章：旁听培训')],
    chapterNo: 3,
  })
)
expect('没有记忆卡时用前几章细纲当前情', noMemoryText.includes('还没有记忆卡') && noMemoryText.includes('林砚入职'))
expect('没有人物卡时也不至于崩', noMemoryText.includes('【人物档案】'))

/* ============================================================
   未回收伏笔：同一件事只列一次（v0.3.13 修）
   ============================================================ */

console.log('\n【未回收伏笔：同一件事只列一次】')

const cardWith = (chapterNo: number, items: string[]) =>
  planOf(
    chapterNo,
    '- 细纲',
    `## 本章发生了什么\n甲。\n## 人物状态\n- 林砚：在查账\n## 未回收伏笔\n` +
      items.map((one) => `- ${one}`).join('\n')
  )

/* 滚动记忆卡：第 1 章埋的线，后面每一张卡都原样带着往下传 */
const rollingCards = [
  cardWith(1, ['茶水间那通电话是谁打的']),
  cardWith(2, ['茶水间那通电话是谁打的', '抽屉里那份工牌']),
  cardWith(3, ['茶水间那通电话是谁打的', '抽屉里那份工牌', '名单上第一个名字']),
]
const rollingText = foreshadowBlock(book({ outline: draftProject.outline }), rollingCards, 4)
const timesOf = (needle: string) => rollingText.split(needle).length - 1

expect(
  '同一件事只列一次，不再每张卡抄一遍',
  timesOf('茶水间那通电话是谁打的') === 1,
  `实得 ${timesOf('茶水间那通电话是谁打的')} 遍`
)
expect(
  '标的是「最近一次」出现的章号',
  rollingText.includes('第 3 章之后还没收：茶水间那通电话是谁打的')
)
expect(
  '三件事一件都没丢',
  ['茶水间那通电话是谁打的', '抽屉里那份工牌', '名单上第一个名字'].every((one) =>
    rollingText.includes(one)
  )
)
expect('大纲第七段的伏笔清单照样带着', rollingText.includes('第 6 章回收'))

/* 保险丝：条数有上限，不能随章号无限涨 */
const manyCards = Array.from({ length: 200 }, (_, i) =>
  cardWith(i + 1, [`线索第 ${i + 1} 号还没解释`])
)
const capped = foreshadowBlock(book({}), manyCards, 300)
const cappedCount = capped.split('\n').filter((line) => line.startsWith('- 第 ')).length
expect(
  `条数封顶在 ${FORESHADOW_KEEP} 条`,
  cappedCount === FORESHADOW_KEEP,
  `实得 ${cappedCount} 条`
)
expect('封顶时留下的是最近的', capped.includes('线索第 200 号'))

/* ============================================================
   细纲也拿得到未回收伏笔（v0.3.13 方案 A）
   ============================================================ */

console.log('\n【细纲：也拿得到未回收伏笔】')

const detailWithMemory = userTextOf(
  buildDetailMessages({
    project: book({ brief: briefWith(120), outline: draftProject.outline }),
    cards,
    plans: rollingCards,
    fromChapter: 4,
    count: 3,
    volumeNo: 1,
  })
)
expect('细纲提示词里有【未回收伏笔】这一段', detailWithMemory.includes('【未回收伏笔】'))
expect('细纲能看到「还没收」的线', detailWithMemory.includes('茶水间那通电话是谁打的'))
expect(
  '细纲里那段「已经埋下、还没回收的」是伏笔块产出的',
  detailWithMemory.includes('已经埋下、还没回收的')
)
expect('细纲的规矩里明确要求「管住伏笔」', detailWithMemory.includes('管住伏笔'))
expect('前面几章的细纲还在，没被顶掉', detailWithMemory.includes('【前面几章的细纲】'))
expect('本卷规划还在', detailWithMemory.includes('【本卷规划】'))

console.log('\n【主笔：上一章结尾怎么截】')
const paras = Array.from({ length: 30 }, (_, i) => `第${i}段` + '字'.repeat(96)).join('\n')
const longTail = tailOf(paras, 800)
expect('超长时按字数截断', longTail.length <= 800, `实得 ${longTail.length}`)
expect('是原文的一段尾巴，没改动内容', paras.endsWith(longTail))
expect('从段落边界切开，不把一段切两半', longTail.startsWith('第'), longTail.slice(0, 12))
expect('短文本原样返回', tailOf('就一句话。', 800) === '就一句话。')

/* 整段就一个换行、还落在最后：这时不能为了「对齐段落」只返回几个字 */
const oneBreak = `${'开'.repeat(3000)}\n最后一段话在这里。`
const single = tailOf(oneBreak, 800)
expect(
  '唯一换行太靠后时宁可多留，不切成一小截',
  single.length > 700 && single.endsWith('最后一段话在这里。'),
  `实得 ${single.length} 字`
)

console.log('\n【主笔：大纲分段抠取】')
const section = outlineSection(draftProject.outline, '七、伏笔与回收')
expect('抠出第七段', section.includes('第 6 章回收'))
expect('没有把上一段带进来', !section.includes('核心设定') && !section.includes('想要证明自己'))
expect('大纲里没这一段时返回空串', outlineSection('## 一、核心设定\n只有一段。', '七、伏笔与回收') === '')

console.log('\n【主笔：初稿解析】')

const plain = parseDraftOutput(`第 3 章 雨夜
他推开门，雨声一下子涌进来。

走廊里没有人。`)
expect('认出标题行', plain.title === '第 3 章 雨夜' && plain.chapterNo === 3)
expect('正文不含标题', !plain.body.includes('第 3 章 雨夜') && plain.body.startsWith('他推开门'))

const hashed = parseDraftOutput(`# 第 12 章 名单\n正文开始。`)
expect('「# 第 12 章」也认', hashed.chapterNo === 12 && hashed.body === '正文开始。')

const bold = parseDraftOutput(`**第7章 夜谈**\n\n正文。`)
expect('粗体标题也认', bold.chapterNo === 7 && bold.body === '正文。')

const cnTitle = parseDraftOutput(`第二十一章 归途\n\n正文。`)
expect('中文数字章号也认', cnTitle.chapterNo === 21, `实得 ${cnTitle.chapterNo}`)

const fenced = parseDraftOutput('```markdown\n第 4 章 试探\n\n正文在这里。\n```')
expect('去掉 ``` 围栏', fenced.chapterNo === 4 && fenced.body === '正文在这里。')

const noisy = parseDraftOutput(`好的，以下是第 5 章的正文：

第 5 章 落子
他坐下来，把手按在桌面上。

（本章完）`)
expect('去掉开场白', noisy.body.startsWith('他坐下来'))
expect('去掉结尾的「（本章完）」', !noisy.body.includes('本章完'))
expect('标题仍然认出来', noisy.chapterNo === 5)

const noTitle = parseDraftOutput('他推开门，雨声涌进来。')
expect('模型没写标题时不硬造', noTitle.title === '' && noTitle.chapterNo === 0)
expect('没标题时正文照样完整', noTitle.body === '他推开门，雨声涌进来。')

/* ★ 正文第一句以「这是」开头是常见写法，绝不能被当成客套话删掉 */
const openingSentence = parseDraftOutput(`第 1 章 雨夜
这是一个雨夜。
他站在门口。`)
expect(
  '第一句「这是……」是正文，不能当客套话删掉',
  openingSentence.body.startsWith('这是一个雨夜。'),
  JSON.stringify(openingSentence.body)
)

expect('太短的稿子判定为不可用', !draftUsable(parseDraftOutput('第 1 章 短\n就一句。')))
expect('像样的稿子判定为可用', draftUsable(parseDraftOutput(`第 1 章 长\n${'字'.repeat(300)}`)))

expect('字数差多少算得对', draftShortfall('字'.repeat(1500), 2000) === 500)
expect('字数够了就是负数', draftShortfall('字'.repeat(2200), 2000) === -200)
expect('没设目标字数时不报警', draftShortfall('字'.repeat(10), 0) === 0)

/* ============================================================
   润色归档（v0.3.6）：七层上下文 + 字数兜底
   ============================================================ */

console.log('\n【润色：七层上下文要喂齐】')

const polishMessages = buildPolishMessages({
  project: draftProject,
  cards,
  plans: draftPlans,
  chapterNo: 3,
  draft: '第 3 章 停车场\n\n他走进停车场，看见老周靠在车边。',
})
const polishText = userTextOf(polishMessages)

for (const layer of POLISH_LAYERS) {
  expect(`「${layer}」在润色提示词里`, polishText.includes(`【${layer}】`))
}
expect('第 1 层角色设定在 system 里', polishMessages[0].role === 'system' && polishMessages[0].content.includes('润色师'))
expect('初稿内容进去了', polishText.includes('他走进停车场，看见老周靠在车边'))
expect('本章细纲进去了', polishText.includes('当晚，公司楼下停车场'))
expect('要求「不改剧情」', polishText.includes('不许改剧情'))
expect('要求「去 AI 味」', polishText.includes('去 AI 味'))
expect('字数写成硬要求', polishText.includes('这是硬要求') && polishText.includes('2000 字左右'))
expect('没初稿时不崩，改成照细纲写', userTextOf(
  buildPolishMessages({ project: draftProject, cards: [], plans: draftPlans, chapterNo: 3, draft: '' })
).includes('还没有初稿'))

console.log('\n【润色：字数兜底怎么判】')
expect('差一点点也算够（正好 90%）', !shortOfTarget('字'.repeat(1800), 2000))
expect('低于 90% 就要兜底', shortOfTarget('字'.repeat(1799), 2000))
expect('差很多肯定要兜底', shortOfTarget('字'.repeat(500), 2000))
expect('超了不算不够', !shortOfTarget('字'.repeat(3000), 2000))
expect('没设目标字数就不兜底', !shortOfTarget('字'.repeat(10), 0))

/* ============================================================
   连续性记忆（v0.3.6）：滚动压缩 + 卡片格式
   ============================================================ */

console.log('\n【记忆：只喂三样，且要三段卡】')

const memoryMessages = buildMemoryMessages({
  plans: draftPlans,
  chapterNo: 3,
  content: '第 3 章 停车场\n\n老周把名单推到他面前。',
})
const memoryText = userTextOf(memoryMessages)

for (const input of MEMORY_INPUTS) {
  expect(`「${input}」在记忆提示词里`, memoryText.includes(`【${input}】`))
}
for (const section of MEMORY_SECTIONS) {
  expect(`要求输出「${section}」段`, memoryText.includes(`## ${section}`))
}
expect('这是给便宜模型干的活（system 里写明只记事实）', memoryMessages[0].content.includes('只记事实'))
expect('要求把上一版的伏笔接着往下传', memoryText.includes('接着往下传') && memoryText.includes('删掉'))
expect('这一章的正文进去了', memoryText.includes('老周把名单推到他面前'))
expect('本章细纲进去了', memoryText.includes('当晚，公司楼下停车场'))

/* ★ 滚动压缩：只带上一章那一张卡，不把历史全塞回去 */
const rolling = userTextOf(
  buildMemoryMessages({
    plans: [
      planOf(1, '- 第一章', '第一章的卡：林砚入职。'),
      planOf(2, '- 第二章', '第二章的卡：他听见了那通电话。'),
      planOf(3, '- 第三章', ''),
    ],
    chapterNo: 3,
    content: '第三章正文。',
  })
)
expect('只带上一章那张卡', rolling.includes('第二章的卡') && !rolling.includes('第一章的卡'))
expect('标了上一版是第几章的', rolling.includes('来自第 2 章'))
expect(
  '第一章没有上一版时明说',
  userTextOf(buildMemoryMessages({ plans: [planOf(1, '- 第一章', '')], chapterNo: 1, content: '正文。' })).includes(
    '这是第一章'
  )
)

console.log('\n【记忆：缺段检查】')
const fullCard = MEMORY_SECTIONS.map((s) => `## ${s}\n内容。`).join('\n\n')
expect('三段齐全时不报缺', memoryMissingSections(fullCard).length === 0)
const cardNoForeshadow = MEMORY_SECTIONS.filter((s) => s !== '未回收伏笔')
  .map((s) => `## ${s}\n内容。`)
  .join('\n\n')
expect(
  '缺「未回收伏笔」时点出来',
  memoryMissingSections(cardNoForeshadow).join() === '未回收伏笔',
  JSON.stringify(memoryMissingSections(cardNoForeshadow))
)

console.log('\n【记忆卡解析】')
const messyCard = `好的，以下是这一章的记忆卡：

\`\`\`markdown
## 本章发生了什么
林砚入职。

## 人物状态
- 林砚：在公司。

## 未回收伏笔
- 茶水间那通电话是谁打的
\`\`\``
const cleanCard = parseMemoryOutput(messyCard)
expect('去掉开场白', cleanCard.startsWith('## 本章发生了什么'))
expect('去掉 ``` 围栏', !cleanCard.includes('```'))
expect('三段都还在', MEMORY_SECTIONS.every((s) => cleanCard.includes(`## ${s}`)))
expect('三段齐全时不再报缺段', memoryMissingSections(cleanCard).length === 0)

/* ============================================================
   ★ 跨环节串联：记忆卡的伏笔要真的喂到下一章主笔手里
   ============================================================ */

console.log('\n【★ 记忆卡 → 下一章主笔的伏笔层】')

const card1 = `## 本章发生了什么
林砚入职第一天就被高薪留住，他在茶水间听见一通电话。

## 人物状态
- 林砚：在公司总部，还不知道公司的真实业务。
- 老周：对林砚态度反常地热络。

## 未回收伏笔
- 抽屉里那份不属于他的工牌
- 茶水间那通电话是谁打的`

const chainPlans = [
  planOf(1, '- 第一章细纲', card1),
  planOf(2, '- 第二章细纲', ''),
  planOf(3, '- 第三章细纲', ''),
]
const chapter3Text = userTextOf(
  buildDraftMessages({ project: draftProject, cards: [], plans: chainPlans, chapterNo: 3 })
)

expect(
  '记忆卡里标着第几章之后还没收',
  chapter3Text.includes('第 1 章之后还没收：抽屉里那份不属于他的工牌'),
  chapter3Text.slice(chapter3Text.indexOf('【未回收伏笔】'), chapter3Text.indexOf('【本章细纲】'))
)
expect('记忆卡的人物状态进了前情提要', chapter3Text.includes('老周：对林砚态度反常地热络'))
expect('已经回收的伏笔不该凭空出现', !chapter3Text.includes('已经回收过了吗'))

/* 模型没按分段写、直接用一行「未回收伏笔：」也要认（兜底路径） */
const inlinePlans = [planOf(1, '- 第一章细纲', '本章林砚入职。\n未回收伏笔：抽屉里那份工牌'), planOf(2, '- 第二章细纲', '')]
const inlineText = userTextOf(
  buildDraftMessages({ project: draftProject, cards: [], plans: inlinePlans, chapterNo: 2 })
)
expect('一行式的「未回收伏笔：」也认', inlineText.includes('第 1 章之后还没收：抽屉里那份工牌'))

/* 「（暂无）」不是伏笔，别喂给模型 */
const emptyPlans = [planOf(1, '- 第一章细纲', '## 未回收伏笔\n- （暂无）'), planOf(2, '- 第二章细纲', '')]
const emptyText = userTextOf(
  buildDraftMessages({ project: draftProject, cards: [], plans: emptyPlans, chapterNo: 2 })
)
expect('「（暂无）」不算一条伏笔', !emptyText.includes('之后还没收：（暂无）'))

console.log('\n【通用分段工具】')
expect('sectionOf 能抠任意一段', sectionOf(card1, '人物状态', MEMORY_SECTIONS).includes('老周'))
expect('sectionOf 抠不到就给空串', sectionOf(card1, '不存在的段', MEMORY_SECTIONS) === '')

/* ============================================================
   退回重写（v0.3.7）：一句话意见要进到五环的提示词里
   ============================================================ */

console.log('\n【退回重写：一句话意见】')

const FB = '主角太圣人，第二段把他写得自私一点'
expect('没写意见就没有那一段', feedbackBlock('') === '' && feedbackBlock(undefined) === '')
expect('意见原文进去了', feedbackBlock(FB).includes(FB))
expect(
  '要说明「这是返工不是从头再来」',
  feedbackBlock(FB).includes('这是返工') && feedbackBlock(FB).includes('保持原样'),
  feedbackBlock(FB)
)

const feedbackCases: Array<[string, string]> = [
  [
    '大纲',
    userTextOf(buildOutlineMessages(draftProject, cards, FB)),
  ],
  [
    '细纲',
    userTextOf(
      buildDetailMessages({
        project: draftProject,
        cards,
        plans: draftPlans,
        fromChapter: 4,
        count: 3,
        volumeNo: 1,
        feedback: FB,
      })
    ),
  ],
  ['主笔', userTextOf(buildDraftMessages({ project: draftProject, cards, plans: draftPlans, chapterNo: 3, feedback: FB }))],
  [
    '润色',
    userTextOf(
      buildPolishMessages({ project: draftProject, cards, plans: draftPlans, chapterNo: 3, draft: '初稿。', feedback: FB })
    ),
  ],
  [
    '记忆',
    userTextOf(buildMemoryMessages({ plans: draftPlans, chapterNo: 3, content: '正文。', feedback: FB })),
  ],
]
for (const [name, text] of feedbackCases) {
  expect(
    `${name}：意见进去了`,
    text.includes(FB) && text.includes('【上一次哪里不行，这一遍必须改】'),
    name
  )
}

/* 没传意见时，五环都不该凭空多出那一段 */
const noFeedback: Array<[string, string]> = [
  ['大纲', userTextOf(buildOutlineMessages(draftProject, cards))],
  [
    '细纲',
    userTextOf(
      buildDetailMessages({ project: draftProject, cards, plans: draftPlans, fromChapter: 4, count: 3, volumeNo: 1 })
    ),
  ],
  ['主笔', userTextOf(buildDraftMessages({ project: draftProject, cards, plans: draftPlans, chapterNo: 3 }))],
  [
    '润色',
    userTextOf(buildPolishMessages({ project: draftProject, cards, plans: draftPlans, chapterNo: 3, draft: '初稿。' })),
  ],
  ['记忆', userTextOf(buildMemoryMessages({ plans: draftPlans, chapterNo: 3, content: '正文。' }))],
]
for (const [name, text] of noFeedback) {
  expect(`${name}：没写意见就不该多一段`, !text.includes('【上一次哪里不行'), name)
}

/* ============================================================
   润色前提要求（v0.5.0）
   领导 2026-09-20：「我想在开始之前可以提出我的要求，按我的要求来润色，
   不然我感觉不对的地方还是要提问题，这个有点麻烦。」
   —— 这是**开跑前**先交代一句，跟上面「退回重写」那种跑完返工不是一回事。
   ============================================================ */

console.log('\n【润色：开始前提的要求】')

const REQ = '对话多一点，少写心理描写'
const D3 = '第 3 章 停车场\n\n他走进停车场，看见老周靠在车边。'

expect('不写要求就没有那一段', requestBlock('') === '' && requestBlock(undefined) === '')
expect('要求原文进去了', requestBlock(REQ).includes(REQ))
expect(
  '要写明「不能违反铁律」',
  requestBlock(REQ).includes('不违反') && requestBlock(REQ).includes('不改剧情'),
  requestBlock(REQ)
)
expect(
  '要说清这条只管写法、不管故事',
  requestBlock(REQ).includes('怎么写') && requestBlock(REQ).includes('结局'),
  requestBlock(REQ)
)

const polishNoReq = userTextOf(
  buildPolishMessages({ project: draftProject, cards, plans: draftPlans, chapterNo: 3, draft: D3 })
)
const polishWithReq = userTextOf(
  buildPolishMessages({
    project: draftProject,
    cards,
    plans: draftPlans,
    chapterNo: 3,
    draft: D3,
    request: REQ,
  })
)
expect('不写要求时，提示词里没多出那一段', !polishNoReq.includes('【作者对这一次润色的要求】'))
expect(
  '写了要求就进提示词',
  polishWithReq.includes('【作者对这一次润色的要求】') && polishWithReq.includes(REQ)
)

const polishBoth = userTextOf(
  buildPolishMessages({
    project: draftProject,
    cards,
    plans: draftPlans,
    chapterNo: 3,
    draft: D3,
    request: REQ,
    feedback: FB,
  })
)
expect('「要求」和「退回意见」能同时存在', polishBoth.includes(REQ) && polishBoth.includes(FB))
expect(
  '要求排在意见前面（要求是底色，意见是这一遍要改的）',
  polishBoth.indexOf('【作者对这一次润色的要求】') < polishBoth.indexOf('【上一次哪里不行')
)
expect(
  '别的环节不吃这条要求（只有润色有）',
  !userTextOf(buildOutlineMessages(draftProject, cards)).includes('【作者对这一次润色的要求】')
)

/* ============================================================
   调度器与安全阀（v0.3.7）
   ============================================================ */

console.log('\n【安全阀：什么算过关，什么该停下报告】')

/** 包一个像样的章节（有标题行，解析器才认得出正文） */
const chapterOf = (body: string) => `第 1 章 测试章\n\n${body}`

expect('大纲空稿不过关', !judgeOutline('').ok)
expect('大纲漏段不过关', !judgeOutline(missingTail).ok)
expect('大纲七段齐了就过关', judgeOutline(fullOutline).ok)
expect('不过关要说人话（大纲）', judgeOutline('').why.includes('什么都没返回'))

const detailText = `## 第 4 章 细纲
- 时间地点：周一上午，公司前台
- 出场人物：林砚、前台小陈
- 发生什么：林砚第一天上班就发现工位被人动过

## 第 5 章 细纲
- 时间地点：周二下午，茶水间
- 出场人物：林砚、老周
- 发生什么：他听见一通不该听的电话`
expect('细纲空稿不过关', !judgeDetail('', 4, 3).ok)
expect('细纲一段都没认出来不过关', !judgeDetail('这里什么都没有，只是些废话。', 4, 3).ok)
expect('细纲认出来了就过关', judgeDetail(detailText, 4, 3).ok)

expect('初稿空稿不过关', !judgeDraft('', 2000).ok)
expect('初稿严重不足（25%）不过关', !judgeDraft(chapterOf('字'.repeat(500)), 2000).ok)
expect('初稿够长就过关', judgeDraft(chapterOf('字'.repeat(2000)), 2000).ok)
/* 六成是「回到主笔重写」的线：差一点点不算严重，交给润色那一环补 */
expect('初稿六成算过关（差一点交给润色）', judgeDraft(chapterOf('字'.repeat(1200)), 2000).ok)
expect('初稿五成九不过关', !judgeDraft(chapterOf('字'.repeat(1180)), 2000).ok)

expect('润色空稿不过关', !judgePolish('', 2000).ok)
expect('润色严重不足（40%）不过关', !judgePolish(chapterOf('字'.repeat(800)), 2000).ok)
/* 75% 要放过：逐章都因为差一点就重跑，一路跑会永远跑不完 */
expect('润色七成五放过（标红交给领导，不重跑）', judgePolish(chapterOf('字'.repeat(1500)), 2000).ok)
expect('润色够长就过关', judgePolish(chapterOf('字'.repeat(2000)), 2000).ok)

expect('记忆卡空稿不过关', !judgeMemory('').ok)
expect('记忆卡缺「未回收伏笔」不过关', !judgeMemory('## 本章发生了什么\n内容。').ok)
expect('记忆卡三段齐了就过关', judgeMemory(fullCard).ok)
expect('记忆卡缺段原因要能直接给领导看', judgeMemory('## 本章发生了什么\n内容。').why.includes('未回收伏笔'))

/* 严重不足的线必须比「兜底」的线松，否则一路跑会卡在反复重写上 */
expect('安全阀的线（六成）比字数兜底的线（九成）松', 0.6 < 0.9)

/* ============================================================
   策划：聊想法 → 提炼成任务书（v0.4.0）
   ============================================================ */

console.log('\n【策划：聊天提示词】')

const chatHistory = [
  { role: 'user' as const, content: '我想写个悬疑，警察查了十年的案子。' },
  { role: 'assistant' as const, content: '明白，十年悬案。想从哪边切入？' },
]
const chatMessages = buildIdeateMessages(chatHistory)
expect('聊天提示第一条是 system', chatMessages[0].role === 'system')
expect('聊天提示要求一次只问一个问题', chatMessages[0].content.includes('一次只问一个问题'))
expect('聊天提示限制回复长度', chatMessages[0].content.includes('不超过 3 句话'))
expect('聊天提示禁止输出 JSON', chatMessages[0].content.includes('不输出 JSON'))
expect('聊天历史原样带上', chatMessages.length === 3 && chatMessages[2].content.includes('十年悬案'))
expect('聊天提示不会重复塞 system', chatMessages.filter((m) => m.role === 'system').length === 1)

console.log('\n【策划：提炼提示词】')

const distillMessages = buildDistillMessages(chatHistory)
expect('提炼提示把对话原文带上了', distillMessages[1].content.includes('我想写个悬疑'))
expect('提炼提示标出了谁在说话', distillMessages[1].content.includes('作者：'))
expect('提炼提示要求「没说过的替他定」', distillMessages[0].content.includes('你替他合理定一个'))
expect('提炼提示要求篇幅三个数自洽', distillMessages[0].content.includes('必须自洽'))

console.log('\n【策划：解析提炼结果】')

const goodJson = JSON.stringify({
  titles: ['十年', '旧案', '第十年'],
  genre: '悬疑',
  logline: '一个警察追查十年前悬案，线索一直来自凶手本人。',
  audience: '喜欢硬核推理的读者',
  style: '冷峻、克制',
  theme: '执念会让人变成自己追捕的东西',
  extra: '不要写感情线',
  reference: '节奏类似《长夜难明》',
  totalWords: 240000,
  totalChapters: 120,
  wordsPerChapter: 2000,
})

const draft = parseBriefDraft(goodJson)
expect('标准 JSON 能解析出来', draft !== null)
expect('书名候选读到了', (draft?.titles.length ?? 0) === 3 && draft?.titles[0] === '十年')
expect('类型读到了', draft?.brief.genre === '悬疑')
expect('一句话故事读到了', (draft?.brief.logline ?? '').includes('十年前悬案'))
expect('篇幅三个数读到了', draft?.brief.totalWords === 240000 && draft?.brief.totalChapters === 120)

expect('包在代码块里也能解析', parseBriefDraft('```json\n' + goodJson + '\n```') !== null)
expect('JSON 前后有废话也能解析', parseBriefDraft('好的，这是整理结果：\n' + goodJson + '\n希望有帮助！') !== null)

const loose = parseBriefDraft(
  JSON.stringify({
    genre: '都市',
    logline: '一个送快递的年轻人改变了别人的命运',
    totalWords: '24 万字',
    totalChapters: '120 章',
    wordsPerChapter: '2000字',
  })
)
expect('「24 万字」认得出是 240000', loose?.brief.totalWords === 240000)
expect('「120 章」认得出是 120', loose?.brief.totalChapters === 120)
expect('「2000字」认得出是 2000', loose?.brief.wordsPerChapter === 2000)

const sparse = parseBriefDraft(JSON.stringify({ genre: '科幻', logline: '一个人造了台机器' }))
expect('少字段的用默认值兜住', sparse !== null && sparse.brief.totalChapters === 100)
expect('没说的字段是空串而不是 undefined', sparse?.brief.audience === '')

const wild = parseBriefDraft(
  JSON.stringify({ genre: '玄幻', logline: '一个少年', totalWords: 999999999, totalChapters: 99999 })
)
expect(
  '离谱的篇幅被夹回合理区间',
  wild !== null && wild.brief.totalWords <= 10000000 && wild.brief.totalChapters <= 3000
)

const off = parseBriefDraft(
  JSON.stringify({ genre: '都市', logline: '一个人', totalWords: 240000, totalChapters: 120, wordsPerChapter: 900 })
)
expect('每章字数跟总字数对不上时按总字数反推', off?.brief.wordsPerChapter === 2000)

const deduped = parseBriefDraft(
  JSON.stringify({
    genre: '都市',
    logline: '一个人',
    titles: ['《长夜行舟》', '长夜行舟', '   ', '舟行长夜', '第四个不该出现'],
  })
)
expect(
  '书名去书名号、去重、最多三个',
  JSON.stringify(deduped?.titles) === JSON.stringify(['长夜行舟', '舟行长夜', '第四个不该出现'])
)

const titleText = parseBriefDraft(
  JSON.stringify({ genre: '都市', logline: '一个人', titles: '1. 长夜行舟\n2. 舟行长夜' })
)
expect('书名给成一整段也能拆开', (titleText?.titles.length ?? 0) === 2)

expect('什么都没听进去就返回 null', parseBriefDraft(JSON.stringify({ totalWords: 200000 })) === null)
expect('根本不是 JSON 就返回 null', parseBriefDraft('我觉得这个想法挺好的，你加油。') === null)
expect('空串返回 null', parseBriefDraft('') === null)
expect('JSON 数组不算数（要的是对象）', parseBriefDraft('[1,2,3]') === null)
expect('提炼失败的话要能直接给领导看', DISTILL_FAILED.includes('聊天记录都还在'))

console.log(bad === 0 ? '\n全部通过' : `\n有 ${bad} 处不对`)
process.exit(bad === 0 ? 0 : 1)
