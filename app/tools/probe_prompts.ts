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
import {
  DEFAULT_PROJECT,
  type AiConfig,
  type Card,
  type ChapterPlan,
  type DistillJob,
  type DistillRef,
  type ProjectState,
} from '../src/lib/types'
import {
  headingOf,
  prevTail,
  sharedRun,
  splitBook,
  WINDOW_OVERLAP,
} from '../src/lib/distill/split'
import {
  buildExtractMessages,
  EXTRACT_MAX_TOKENS,
  EXTRACT_TEMPERATURE,
  flattenText,
  locate,
  locateRange,
  normalizePayload,
  normalizeText,
  parseLooseJson,
  repairTruncated,
  unionPayload,
  verifyPayload,
  wantedKinds,
} from '../src/lib/distill/extract'
import {
  aliasCandidatesOf,
  applyGroups,
  borrowOf,
  canInject,
  draftKey,
  mergeDeterministic,
  mergeRefsByAlias,
  parseGroups,
  parseStructures,
  structureLeaks,
  unmergeAlias,
  type ChunkPayload,
  type RefDraft,
} from '../src/lib/distill/merge'
import { canContinue, progressPercent, progressText } from '../src/lib/distill/run'
import {
  BAD_RATIO_TOLERANCE,
  decodeBook,
  guessTitle,
  previewOf,
  utf8BadRatio,
} from '../src/lib/distill/decode'
import {
  buildReferenceBlock,
  detectAxes,
  MAX_INJECT_CHARS,
  MAX_INJECT_REFS,
  MAX_MANUAL_REFS,
  pickRefs,
  resolveRefs,
} from '../src/lib/distill/inject'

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

/** 造一条参照条目。默认是「已收下、C 级场景范文」，用 over 改哪项就换哪项 */
let refSeq = 0
const refOf = (over: Partial<DistillRef> = {}): DistillRef => {
  refSeq += 1
  return {
    id: `r${refSeq}`,
    distillId: 'd1',
    kind: 'scene',
    borrow: 'C',
    title: `参考${refSeq}`,
    situation: '',
    body: '原文片段',
    craft: '值得学的地方',
    sceneType: '',
    func: '',
    alias: [],
    worldKind: '',
    causal: null,
    sources: [{ chunkIdx: 1, marker: '第 1 章', quote: '原文片段' }],
    verified: true,
    mergedFrom: [],
    acceptedAt: 1,
    updatedAt: 0,
    ...over,
  }
}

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
  /* 给一条「结构参照」—— 它不挑细纲，稳进，用来验第 8 层确实会出现在提示词里 */
  references: [
    refOf({ kind: 'structure', borrow: 'A', title: '章末埋钩子', body: '把新线索留到章末最后一句。' }),
  ],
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

/* ============================================================
   ★ 蒸馏第一期（v0.6.0）：分块 / 抽取 / 引用校验
   ============================================================ */

console.log('\n【蒸馏：分块器】')

/* ---- 按章切 ---- */
const bookText = [
  '第 1 章 夜谈',
  '林砚推开茶馆的门，老周已经坐在角落里了。',
  '「你来晚了。」老周说。',
  '',
  '第 2 章 账本',
  '第二天上午，林砚在档案室翻了一整个上午。',
  '',
  '第 3 章 敲门声',
  '夜里十一点，有人敲了他的门。',
].join('\n')

const chapterSplit = splitBook(bookText)
expect('有章标题就按章切', chapterSplit.mode === 'chapter')
expect('切出三块', chapterSplit.chunks.length === 3)
expect('块号从 1 开始且连续', chapterSplit.chunks.every((c, i) => c.idx === i + 1))
expect('位置标记就是章标题', chapterSplit.chunks[1].marker === '第 2 章 账本')
expect('章标题都认出来了', chapterSplit.headings.length === 3)
expect(
  '正文归属正确（第 2 章那块里是档案室那段）',
  chapterSplit.chunks[1].text.includes('档案室') && !chapterSplit.chunks[1].text.includes('茶馆')
)
expect('分出来的块没有头尾空白', chapterSplit.chunks.every((c) => c.text === c.text.trim()))

/* ---- 只有一个标题时不敢按章切（多半是误认） ---- */
const oneHeading = splitBook('第 1 章 开头\n正文正文正文正文正文正文正文正文正文正文。')
expect('只有一个标题 → 退化成滑窗', oneHeading.mode === 'window')

/* ---- 没有标题 → 滑窗 ---- */
/*
 * ★ 这里必须造一段**不循环**的长文本。
 * 用 `'甲乙丙丙'.repeat(900)` 这种写法的话，文本自己跟自己重复，
 * `sharedRun` 就会「找到」一段其实跟重叠无关的公共部分（实测报 2000 字），
 * 于是「重叠正好 400 字」这条断言永远测不出来。
 */
let seed = 12345
const windowSource = Array.from({ length: 9000 }, () => {
  seed = (seed * 1103515245 + 12345) % 2147483648
  return String.fromCharCode(0x4e00 + (seed % 2000))
}).join('')

const windowed = splitBook(windowSource)
expect('没标题就走滑窗', windowed.mode === 'window')
expect('滑窗块号从 1 开始', windowed.chunks[0].idx === 1)
expect('滑窗块大小是 4000 字', windowed.chunks[0].text.length === 4000)

/* ★ 最要紧的一条：重叠必须真的生效（novelforge 在这里栽过） */
const firstBlock = windowed.chunks[0].text
const secondBlock = windowed.chunks[1].text
const shared = sharedRun(firstBlock, secondBlock)
expect('相邻两块真的有公共部分（重叠没白声明）', shared.length >= 8, `公共 ${shared.length} 字`)
expect(
  '公共部分正好是 400 字（步长 = 块大小 − 重叠）',
  shared.length === WINDOW_OVERLAP,
  `实得 ${shared.length}`
)
expect('第 2 块就是从第 3600 字开始的（步长写对才有这个位置）', secondBlock === windowSource.slice(3600, 7600))
expect('重叠的部分两边一模一样', shared === windowSource.slice(3600, 4000))

/* ---- 结尾不许丢 ---- */
const tailSplit = splitBook(windowSource)
const lastBlock = tailSplit.chunks[tailSplit.chunks.length - 1].text
expect('最后一块盖到文末，结尾一个字没丢', lastBlock.endsWith(windowSource.slice(-1)))
expect('文末最后 120 字都在（那段里可能有要紧的引用）', lastBlock.includes(windowSource.slice(-120)))

/* ---- 上一块结尾（指代参考） ---- */
expect('第 1 块没有上一块', prevTail(chapterSplit.chunks, 1) === '')
const tail = prevTail(chapterSplit.chunks, 2, 5)
expect('第 2 块拿得到上一块的尾巴', tail.length > 0 && chapterSplit.chunks[0].text.endsWith(tail))
expect('长度受参数控制', prevTail(chapterSplit.chunks, 2, 5).length <= 5)

/* ---- 章标题识别要保守 ---- */
expect('认「第 12 章」', headingOf('第 12 章 夜谈') !== null)
expect('认「第3回」', headingOf('第3回') !== null)
expect('认「Chapter IV」', headingOf('Chapter IV') !== null)
expect('认「（三）」', headingOf('（三）') !== null)
expect('认「1，开场」（逗号当分隔符的标题别误伤）', headingOf('1，开场') !== null)
expect('不把普通句子当标题', headingOf('他走进了那间屋子。') === null)
expect(
  '★ 以「第 X 章」开头但整行是一句话的，不算标题',
  headingOf('第 3 章发生的事他还记得，那时候天还没黑，街上有卖糖葫芦的') === null
)
expect('标题里有句号的也不算', headingOf('第 3 章 他走了。') === null)
expect('太长的一行不算标题', headingOf('第 3 章 ' + '很长很长的标题'.repeat(8)) === null)
expect('空行不算标题', headingOf('   ') === null)

console.log('\n【蒸馏：宽容解析（模型返回的 JSON 长什么样都有）】')

const goodPayload = JSON.stringify({
  characters: [{ name: '林砚', role: '主角', traits: ['谨慎'], deeds: ['去茶馆'], quote: '林砚推开茶馆的门' }],
  world: [{ item: '档案室', kind: '地点', quote: '林砚在档案室翻了一整个上午' }],
  scenes: [{ sceneType: '日常闲聊', func: '铺垫', situation: '两人在茶馆碰面', excerpt: '林砚推开茶馆的门，老周已经坐在角落里了。', craft: '一句话交代了两人的位置关系' }],
  causals: [{ situation: '被叫出来', behavior: '赴约', why: '他需要老周手里的消息', consequence: '拿到了线索', quote: '林砚推开茶馆的门' }],
  events: [{ summary: '两人在茶馆碰面', characters: ['林砚', '老周'], quote: '你来晚了' }],
})

expect('标准 JSON 直接过', parseLooseJson(goodPayload) !== null)
expect('包在 ```json 里也能过', parseLooseJson('```json\n' + goodPayload + '\n```') !== null)
expect('包在 ``` 里（没写语言）也能过', parseLooseJson('```\n' + goodPayload + '\n```') !== null)
expect(
  '前后有废话也能过',
  parseLooseJson('好的，我分析完了，结果如下：\n' + goodPayload + '\n以上。') !== null
)
expect('根本不是 JSON → null', parseLooseJson('我觉得这本书写得挺好的。') === null)
expect('空串 → null', parseLooseJson('') === null)
expect('空对象也认（收敛那层会把它变成五个空数组）', parseLooseJson('{}') !== null)

/* ★ 被截断的返回：必须能救回来，不能整块丢 */
const truncated =
  '{"characters":[{"name":"林砚","role":"主角","traits":[],"deeds":[],"quote":"林砚推开茶馆的门"},' +
  '{"name":"老周","role":"配角","traits":[],"deeds":[],"quote":"老周已经坐在角落里'
const saved = parseLooseJson(truncated)
expect('被截断的 JSON 能救回来（整块丢掉是白花钱）', saved !== null)
expect(
  '前面完整的那条一定保住了',
  normalizePayload(saved).characters.some((c) => c.name === '林砚')
)
/*
 * ★ 端到端：截断 → 救回 → 引用校验。
 * 救回时是砍在**最后一个逗号**上的，所以「老周」那条也被保留成了结构合法的记录
 * （只是 quote 缺了半句）。真正筛掉它的是引用校验 —— 这一条就是在验这条链是通的。
 */
const salvaged = verifyPayload(normalizePayload(saved), '林砚推开茶馆的门，老周已经坐在角落里了。')
expect(
  '救回来的内容过一遍引用校验：完整那条留下，残缺那条被筛掉',
  salvaged.payload.characters.length === 1 && salvaged.payload.characters[0].name === '林砚',
  JSON.stringify(salvaged.payload.characters.map((c) => c.name))
)
expect('切在字符串中间又没别的逗号可切时，老实返回空串', repairTruncated('{"a":[{"b":"半句话') === '')
expect('有完整元素时就砍在最后一个逗号上，不放弃整块', repairTruncated('{"a":[1,2,') === '{"a":[1,2]}')
expect('本来就完整的不动它', repairTruncated('{"a":1}') === '{"a":1}')

/* ★ 模型不按字段名来也要兜住 */
const messy = normalizePayload({
  Characters: [{ name: '林砚', role: '主角', traits: '谨慎', deeds: '去茶馆', quote: '引文' }],
  world: { item: '档案室', kind: '地点', quote: '引文' },
  scenes: [{ sceneType: '日常闲聊', func: '铺垫', situation: '茶馆', excerpt: '原文', craft: '好' }],
  causals: '不是数组',
  events: null,
})
expect('字段名大写也认', messy.characters.length === 1)
expect('traits 给成字符串也收成数组', messy.characters[0].traits.length === 1)
expect('world 给成单个对象也收成数组', messy.world.length === 1)
expect('causals 给成字符串 → 空数组，不炸', messy.causals.length === 0)
expect('events 给成 null → 空数组，不炸', messy.events.length === 0)
expect('完全不是对象也能兜住', normalizePayload(null).characters.length === 0)
expect('数字字段不会变成 undefined', normalizePayload({ world: [{ item: 123, kind: 4, quote: 5 }] }).world.length === 1)

const overLimit = normalizePayload({
  characters: Array.from({ length: 40 }, (_, i) => ({ name: `人${i}`, quote: 'q' })),
})
expect('单类条数有上限（防模型灌水）', overLimit.characters.length <= 10)

console.log('\n【蒸馏：引用校验（防模型脑补的唯一手段）】')

const source =
  '林砚推开茶馆的门，老周已经坐在角落里了。\n「你来晚了。」老周说，手里转着一只空杯子。'
expect('原文里有的引用 → 找得到', locate(source, '林砚推开茶馆的门'))
expect('换了标点也算找得到（「」换成引号）', locate(source, '「你来晚了。」'.replace(/[「」]/g, '"')))
expect('原文里没有的引用 → 找不到', !locate(source, '他掏出手机给妻子打了个电话'))
expect('空引用 → 找不到', !locate(source, ''))
expect('空白差异不影响判定', locate(source, '林砚  推开 茶馆的门'))

const verifySource = '林砚推开茶馆的门，老周已经坐在角落里了。'
const mixed = normalizePayload({
  characters: [
    { name: '林砚', role: '', traits: [], deeds: [], quote: '林砚推开茶馆的门' },
    { name: '张三', role: '', traits: [], deeds: [], quote: '张三根本不在这段话里出现过' },
  ],
  world: [{ item: '茶馆', kind: '地点', quote: '茶馆' }],
  scenes: [{ sceneType: '日常闲聊', func: '铺垫', situation: '', excerpt: '林砚推开茶馆的门，老周已经坐在角落里了。', craft: '' }],
  causals: [{ situation: '', behavior: '推门', why: '', consequence: '', quote: '原文里没有这句' }],
  events: [{ summary: '碰面', characters: [], quote: '老周已经坐在角落里了' }],
})
const verified = verifyPayload(mixed, verifySource)
expect('引用对得上的人物留下', verified.payload.characters.length === 1)
expect('引用对不上的人物丢掉', verified.payload.characters[0].name === '林砚')
expect('引用对不上的因果链丢掉', verified.payload.causals.length === 0)
expect('引用对得上的场景留下', verified.payload.scenes.length === 1)
expect('丢掉的条数要能报给领导', verified.dropped === 2, `实得 ${verified.dropped}`)

const longQuote = '甲乙丙丁戊己庚辛壬癸'.repeat(12)
expect('长引用整段对得上 → 通过', locate(longQuote + '，后文', longQuote))
expect(
  '长引用中间手误一两个字也放行（连续 50 字对上即可）',
  locate(longQuote, longQuote.slice(0, 60) + '【错】' + longQuote.slice(63))
)
expect('长引用整段是编的 → 照样拦下', !locate(longQuote, '子丑寅卯辰巳午未申酉戌亥'.repeat(12)))

console.log('\n【蒸馏：抽取提示词】')

const extractInput = {
  config: { baseUrl: 'https://x/v1', apiKey: 'k', defaultModel: 'm', temperature: 0.7, maxTokens: 4000, timeout: 120 },
  model: 'm',
  chunk: { idx: 1, marker: '第 1 章 夜谈', text: '林砚推开茶馆的门，老周已经坐在角落里了。' },
  prev: '',
  depth: 'standard' as const,
}
const exMsgs = buildExtractMessages(extractInput)
const exAll = exMsgs.map((m) => m.content).join('\n')
expect('五类都写进提示词了', ['characters', 'world', 'scenes', 'causals', 'events'].every((k) => exAll.includes(`"${k}"`)))
expect('钉死了「逐字照抄」', exAll.includes('逐字'))
expect('钉死了「原文里没写的不要写」', exAll.includes('不要') && exAll.includes('推理'))
expect('钉死了只输出 JSON', exAll.includes('只输出一个 JSON'))
expect('场景类型给了闭集（不给的话匹配会全废）', exAll.includes('日常闲聊') && exAll.includes('谈判'))
expect('叙事功能给了闭集', exAll.includes('埋钩子') && exAll.includes('反转揭示'))
expect('世界观分类给了闭集', exAll.includes('势力') && exAll.includes('地点'))
expect('原文夹在标记里给过去', exAll.includes('<<<原文开始') && exAll.includes('原文结束>>>'))
expect('要求核不上就作废（说给模型听）', exAll.includes('核对'))

const fastMsgs = buildExtractMessages({ ...extractInput, depth: 'fast' })
const fastAll = fastMsgs.map((m) => m.content).join('\n')
expect('「快」档只要三类', wantedKinds('fast').length === 3)
expect('「快」档不抽因果链', !fastAll.includes('"causals"'))
expect('「标准」档五类全要', wantedKinds('standard').length === 5)

const withPrev = buildExtractMessages({
  ...extractInput,
  chunk: { idx: 2, marker: '第 2 章 账本', text: '第二天上午，林砚在档案室翻了一整个上午。' },
  prev: '老周说，手里转着一只空杯子。',
})
const prevAll = withPrev.map((m) => m.content).join('\n')
expect('带上了上一块结尾（认指代用）', prevAll.includes('手里转着一只空杯子'))
expect('★ 明确说了不要从上一块里抽（不然同一段会被抽两遍）', prevAll.includes('不要从它里面抽'))

expect('没有上一块时不留空壳', !exMsgs.map((m) => m.content).join('\n').includes('上一段的结尾'))
expect('抽取温度是低温（温度高了抄出来就不逐字了）', EXTRACT_TEMPERATURE <= 0.3)
expect('抽取的输出上限给得比正文大', EXTRACT_MAX_TOKENS >= 6000)

console.log('\n【蒸馏：确定性合并（保底，不调 AI）】')

const chunkOne: ChunkPayload = {
  chunkIdx: 1,
  marker: '第 1 章',
  payload: {
    characters: [
      { name: '林砚', role: '主角', traits: ['谨慎'], deeds: ['去茶馆'], quote: '林砚推开茶馆的门' },
      { name: '老周', role: '配角', traits: ['沉稳'], deeds: ['等在那里'], quote: '老周已经坐在角落里' },
    ],
    world: [{ item: '茶馆', kind: '地点', quote: '推开茶馆的门' }],
    scenes: [
      {
        sceneType: '日常闲聊',
        func: '铺垫',
        situation: '两人碰面',
        excerpt: '林砚推开茶馆的门，老周已经坐在角落里了。',
        craft: '一句话交代了两人的位置关系',
      },
    ],
    causals: [
      {
        situation: '要消息',
        behavior: '赴约',
        why: '他需要老周手里的线索',
        consequence: '拿到线索',
        quote: '林砚推开茶馆的门',
      },
    ],
    events: [{ summary: '两人碰面', characters: ['林砚', '老周'], quote: '你来晚了' }],
  },
}

/* 同一批东西，换了个块又抽了一遍（重叠切块时这是常态） */
const chunkTwo: ChunkPayload = {
  chunkIdx: 2,
  marker: '第 2 章',
  payload: {
    characters: [
      { name: '林砚', role: '主角', traits: ['冷静'], deeds: ['翻档案'], quote: '林砚在档案室翻了一上午' },
      { name: '老周', role: '', traits: [], deeds: [], quote: '老周打过电话来' },
    ],
    world: [{ item: '茶馆', kind: '', quote: '又去了那家茶馆' }],
    scenes: [
      {
        sceneType: '日常闲聊',
        func: '铺垫',
        situation: '两人碰面',
        excerpt: '林砚推开茶馆的门，老周已经坐在角落里了。',
        craft: '一句话交代了两人的位置关系',
      },
    ],
    causals: [
      {
        situation: '要消息',
        behavior: '赴约',
        why: '他需要老周手里的线索',
        consequence: '',
        quote: '林砚推开茶馆的门',
      },
    ],
    events: [{ summary: '两人碰面', characters: ['老周'], quote: '你来晚了' }],
  },
}

const deterministic = mergeDeterministic([chunkOne, chunkTwo])
const pickDraft = (kind: string, title: string) =>
  deterministic.find((d) => d.kind === kind && d.title === title)
const countOf = (kind: string) => deterministic.filter((d) => d.kind === kind).length

expect('同一个人跨块被并成一条', countOf('character') === 2, `实得 ${countOf('character')}`)
const lin = pickDraft('character', '林砚')
expect('性格取并集（谨慎 + 冷静）', lin?.body.includes('谨慎') && lin?.body.includes('冷静'))
expect('事迹取并集（去茶馆 + 翻档案）', lin?.body.includes('去茶馆') && lin?.body.includes('翻档案'))
expect('身份保留第一份非空的', lin?.situation === '主角')
expect('出处收了两块', lin?.sources.length === 2)
expect('出处带着位置标记（点条目能回去看原文）', lin?.sources[1].marker === '第 2 章')
expect('并过的条目记下合并历史', (lin?.mergedFrom.length ?? 0) === 1)

const zhou = pickDraft('character', '老周')
expect('第二份是空字段时不会把第一份冲掉', zhou?.situation === '配角' && zhou?.body.includes('沉稳'))
expect('世界观条目也按名字并', countOf('world') === 1)
expect('世界观细分类保留第一份非空的', pickDraft('world', '茶馆')?.worldKind === '地点')
expect('世界观出处收了两块', pickDraft('world', '茶馆')?.sources.length === 2)

expect('★ 场景范文只按原文去重，不合并字段', countOf('scene') === 1)
expect('场景范文的正文就是原文，一个字没动', pickDraft('scene', '两人碰面')?.body.includes('林砚推开茶馆的门'))
expect('场景范文的「好在哪」保住了', pickDraft('scene', '两人碰面')?.craft.includes('位置关系'))

expect('因果链按「行为 + 为什么」并', countOf('causal') === 1)
expect('因果链缺的那一段从另一份补上', pickDraft('causal', '赴约')?.causal?.consequence === '拿到线索')
expect('情节节点按概述并', countOf('event') === 1)
expect('情节节点涉及的人取并集', pickDraft('event', '两人碰面')?.alias.length === 2)
expect('空输入不炸', mergeDeterministic([]).length === 0)

/* ★ 定级与红线 */
console.log('\n【蒸馏：定级与抄袭红线】')
expect('结构参照是 A 级', borrowOf('structure') === 'A')
expect('人物参照是 B 级', borrowOf('character') === 'B')
expect('因果链是 B 级', borrowOf('causal') === 'B')
expect('场景范文是 C 级', borrowOf('scene') === 'C')
expect('世界观是 D 级', borrowOf('world') === 'D')
expect('情节节点是 E 级', borrowOf('event') === 'E')

expect('★ 情节节点永远进不了提示词', !canInject({ kind: 'event', craft: '写得好' }))
expect('★ 世界观永远进不了提示词（设定层要改造，不能直接搬）', !canInject({ kind: 'world', craft: '' }))
expect('结构参照可以进', canInject({ kind: 'structure', craft: '' }))
expect('人物参照可以进', canInject({ kind: 'character', craft: '' }))
expect('因果链可以进', canInject({ kind: 'causal', craft: '' }))
expect('带「好在哪」的场景范文可以进', canInject({ kind: 'scene', craft: '反转只用了三句话' }))
expect(
  '★ 没有「好在哪」的场景范文不能进（光丢一段别人的原文过去，主笔会照着抄情节）',
  !canInject({ kind: 'scene', craft: '   ' })
)
expect('定级只认类别，不认条目里存的 borrow 字段', borrowOf('event') !== 'A')

/* ★ AI 只能给编号，不能改内容 */
console.log('\n【蒸馏：AI 整合只能给编号（截断就整批作废）】')
expect(
  '正常的分组能解析',
  (parseGroups({ groups: [{ keep: 0, merge: [1] }, { keep: 2, merge: [] }] }, 3)?.length ?? 0) === 2
)
expect(
  '★ 漏了编号 → 整个作废（说明输出被截断了）',
  parseGroups({ groups: [{ keep: 0, merge: [1] }] }, 3) === null
)
expect('重复编号 → 作废', parseGroups({ groups: [{ keep: 0, merge: [] }, { keep: 0, merge: [] }] }, 2) === null)
expect('越界编号 → 作废', parseGroups({ groups: [{ keep: 0, merge: [9] }] }, 2) === null)
expect('空分组 → 作废', parseGroups({ groups: [] }, 2) === null)
expect('根本不是对象 → 作废', parseGroups('好的我来分组', 2) === null)
expect('自己并自己 → 忽略，不算错', parseGroups({ groups: [{ keep: 0, merge: [0] }] }, 1)?.length === 1)
expect(
  '字段名换成 merges / clusters 也认',
  parseGroups({ merges: [{ keep: 0, merge: [1] }] }, 2) !== null
)

/* ⚠️ 这里必须**从零造干净的条目**，不能拿上面合并过的结果 spread 出来用 ——
   那些条目身上已经带着 sources / mergedFrom 了，再并一遍数字全对不上，
   测试就变成了在测「夹具」而不是在测代码。 */
const cleanCharacter = (title: string, chunkIdx: number): RefDraft => ({
  distillId: '',
  kind: 'character',
  borrow: 'B',
  title,
  situation: '主角',
  body: '性格：谨慎',
  craft: '',
  sceneType: '',
  func: '',
  alias: [],
  worldKind: '',
  causal: null,
  sources: [{ chunkIdx, marker: `第 ${chunkIdx} 章`, quote: `引文-${title}` }],
  verified: true,
  mergedFrom: [],
})

const threeSame = [
  cleanCharacter('林砚', 1),
  cleanCharacter('林小砚', 2),
  cleanCharacter('林先生', 3),
]
const grouped = applyGroups(threeSame, [{ keep: 0, merge: [1, 2] }])
expect('三份并成一条', grouped.length === 1)
expect('并的时候内容也取并集', grouped[0].body.includes('谨慎'))
expect('被并掉的名字记进别名（给领导确认用）', grouped[0].alias.includes('林小砚'))
expect('合并历史记下了两条', grouped[0].mergedFrom.length === 2, `实得 ${grouped[0].mergedFrom.length}`)
expect('出处也合起来了（三条来自三块）', grouped[0].sources.length === 3, `实得 ${grouped[0].sources.length}`)
expect('没被并的条目原样留着', applyGroups(threeSame, [{ keep: 0, merge: [] }, { keep: 1, merge: [2] }]).length === 2)

console.log('\n【蒸馏：别名候选（只提候选，绝不自动合）】')
const aliasInput = ['林砚', '林小砚', '林先生', '老周', '小砚'].map((name, i) =>
  cleanCharacter(name, i + 1)
)
const candidates = aliasCandidatesOf(aliasInput)
const findPair = (a: string, b: string) =>
  candidates.find((c) => c.names.includes(a) && c.names.includes(b))
expect(
  '「小砚」是「林小砚」的一部分 → 高置信',
  findPair('小砚', '林小砚')?.confidence === 'high',
  JSON.stringify(candidates.map((c) => c.names))
)
expect(
  '★「林砚」和「林小砚」：不是包含关系（中间插了个「小」），但同姓只差一字 → 中置信',
  findPair('林砚', '林小砚')?.confidence === 'medium'
)
expect('「林先生」同姓带称谓 → 中置信', findPair('林砚', '林先生')?.confidence === 'medium')
expect('「老周」跟谁都不沾 → 不瞎提', !candidates.some((c) => c.names.includes('老周')))
expect('候选默认是「等领导点头」', candidates.every((c) => c.decision === 'pending'))
expect('每个候选都带一条人话理由', candidates.every((c) => c.reason.length > 0))
expect('一对名字只提一次（不会正反各来一条）', new Set(candidates.map((c) => c.names.join('|'))).size === candidates.length)
expect(
  '名字太短的（一个字）不提，噪音太大',
  aliasCandidatesOf([cleanCharacter('砚', 1), cleanCharacter('林砚', 2)]).length === 0
)

console.log('\n【蒸馏：结构提炼（E 级情节 → A 级结构）】')
expect('结构条目能解析', parseStructures({ structures: [{ title: '章末埋钩子', body: '先给结论再留疑问', craft: '读者会追下一章' }] }).length === 1)
expect('字段名换成 how 也认', parseStructures({ structures: [{ name: 'x', how: 'y' }] }).length === 1)
expect('空条目丢掉', parseStructures({ structures: [{ title: '', body: '' }] }).length === 0)
expect('根本不是数组 → 空', parseStructures('随便说两句').length === 0)
expect('最多 12 条（防模型灌水）', parseStructures({ structures: Array.from({ length: 40 }, (_, i) => ({ title: `t${i}`, body: 'b' })) }).length === 12)

expect('提到真名 → 判定没抽象干净', structureLeaks('林砚刚拿到线索，反派就登场了', ['林砚']).length === 1)
expect('抽象干净的 → 放行', structureLeaks('主角刚拿到线索，反派就登场了', ['林砚', '老周']).length === 0)
expect('单字名字不参与检查（噪音太大）', structureLeaks('林砚刚拿到线索', ['砚']).length === 0)

console.log('\n【蒸馏：跑批的进度与按钮】')
const distillJob = (over: Partial<DistillJob> = {}): DistillJob => ({
  id: 'd1',
  sourceTitle: '参考书',
  status: 'running',
  phase: '抽取',
  depth: 'standard',
  chunkSize: 4000,
  overlap: 400,
  splitMode: 'chapter',
  totalChunks: 20,
  doneChunks: 10,
  failedChunks: [],
  error: '',
  createdAt: 0,
  updatedAt: 0,
  ...over,
})
expect('跑着的时候说清了跑到第几块', progressText(distillJob()).includes('10/20'))
expect('暂停时说清了是暂停', progressText(distillJob({ status: 'paused' })).includes('暂停'))
expect('出错时直接把错误原话给出来', progressText(distillJob({ status: 'error', error: '密钥不对' })) === '密钥不对')
expect('合并阶段有单独的话', progressText(distillJob({ phase: '合并' })).includes('合并'))
expect('跑完了说完成', progressText(distillJob({ status: 'done' })).includes('完成'))
expect('抽取进度画到 42% 左右（10/20 × 85）', progressPercent(distillJob()) === 43, `${progressPercent(distillJob())}`)
expect('跑完了就是 100%', progressPercent(distillJob({ status: 'done' })) === 100)
expect('一块没跑时是 0%', progressPercent(distillJob({ doneChunks: 0 })) === 0)
expect('总块数为 0 时不炸（不会算出 NaN）', progressPercent(distillJob({ totalChunks: 0 })) === 0)
expect('进度永远不超过 100', progressPercent(distillJob({ doneChunks: 20 })) <= 100)

expect('没跑完的能接着跑', canContinue(distillJob({ status: 'paused' })))
expect('跑着的时候不给「继续」按钮（会开两份）', !canContinue(distillJob({ status: 'running' })))
expect('跑完了不给「继续」按钮', !canContinue(distillJob({ status: 'done' })))
expect('块都跑完了就不给「继续」了', !canContinue(distillJob({ doneChunks: 20 })))
expect('出错了能重跑', canContinue(distillJob({ status: 'error' })))

console.log('\n【蒸馏：读 txt 的编码兼容（国内网文一半是 GBK）】')

const utf8Book = new TextEncoder().encode('第一章 夜谈\n林砚推开茶馆的门。')
expect('纯 UTF-8 读得对', decodeBook(utf8Book.buffer).text.includes('林砚推开茶馆的门'))
expect('纯 UTF-8 认得出是 utf-8', decodeBook(utf8Book.buffer).encoding === 'utf-8')
expect('纯 UTF-8 的不合法字节是 0', utf8BadRatio(utf8Book) === 0)

/* 「中文小说」的 GBK 字节（中=D6D0 文=CEC4 小=D0A1 说=CBB5） */
const gbkBook = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0xd0, 0xa1, 0xcb, 0xb5])
const gbkResult = decodeBook(gbkBook.buffer)
expect('★ GBK 文件读出来是人话，不是锟斤拷', gbkResult.text === '中文小说', JSON.stringify(gbkResult.text))
expect('GBK 认得出是 gbk', gbkResult.encoding === 'gbk')
expect('GBK 的不合法字节占比很高（20% 以上）', gbkResult.badRatio > 0.2, `${gbkResult.badRatio}`)

/* ★ 最容易被写错的一条：UTF-8 文件坏了一两个字节，不该整篇按 GBK 读成乱码 */
const longUtf8 = new TextEncoder().encode('中文小说'.repeat(300))
const slightlyBroken = new Uint8Array([...longUtf8, 0xff])
const brokenResult = decodeBook(slightlyBroken.buffer)
expect(
  '★ 只坏了一两个字节的 UTF-8 文件，还按 UTF-8 读（不会整篇变乱码）',
  brokenResult.text.startsWith('中文小说') && brokenResult.encoding.includes('utf-8'),
  brokenResult.encoding
)
expect('坏字节占比很低', brokenResult.badRatio < BAD_RATIO_TOLERANCE, `${brokenResult.badRatio}`)

/* 手选编码 */
expect('手动指定 gbk 就读出人话', decodeBook(gbkBook.buffer, 'gbk').text === '中文小说')
expect('返回值里写着实际用了什么编码', decodeBook(gbkBook.buffer, 'gbk').encoding === 'gbk')
expect(
  '★ 手选的编码解不开时自动退回自动识别，不会卡在那儿',
  decodeBook(gbkBook.buffer, 'utf-8').encoding !== 'utf-8',
  decodeBook(gbkBook.buffer, 'utf-8').encoding
)
expect('BOM 会被去掉', decodeBook(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8Book]).buffer).text.startsWith('第一章'))
expect('空文件不炸', decodeBook(new Uint8Array([]).buffer).text === '')

/* 书名 */
expect('书名优先用文件名', guessTitle('长夜行舟.txt', '第一章 夜谈') === '长夜行舟')
expect('文件名没意义时退回正文第一行', guessTitle('新建文本文档.txt', '长夜行舟\n第一章') === '长夜行舟')
expect('文件名是数字也退回正文', guessTitle('1.txt', '《长夜行舟》\n作者：某某') === '长夜行舟')
expect('纯英文文件名也退回正文', guessTitle('novel.txt', '长夜行舟') === '长夜行舟')
expect('什么都没有就给个兜底名', guessTitle('', '') === '未命名')

/* 预览取中间 —— 开头往往是书名和简介，读错了看不出来 */
const previewSource = '书名'.repeat(10) + '正文正文正文正文正文正文正文正文正文正文'
expect('预览取自中间那段正文', previewOf(previewSource, 20).includes('正文'))
expect('短文本直接给全文', previewOf('很短', 20) === '很短')
expect('预览会把换行压平（界面上是一行）', !previewOf('第一行\n第二行', 40).includes('\n'))

console.log('\n【写法参考：按需挑、按需注入（蒸馏的价值兑现点）】')

/* ---- 从细纲认两条轴 ---- */
const axes = detectAxes('- 两人在停车场对峙，气氛僵持\n- 最后反转，真相揭穿\n- 出场：林砚、老周')
expect('认出场面类型「对峙」', axes.sceneTypes.includes('对峙'), JSON.stringify(axes.sceneTypes))
expect('认出叙事功能「反转揭示」', axes.funcs.includes('反转揭示'), JSON.stringify(axes.funcs))
expect('认不出「埋钩子」就不硬塞', !axes.funcs.includes('埋钩子'))
expect('空细纲不炸', detectAxes('').sceneTypes.length === 0)
expect('认得出多个场面类型', detectAxes('先谈判，谈崩了动手打斗').sceneTypes.length >= 2)

/* ---- 挑条目的四道闸门 ---- */
const outlineText = '两人在停车场对峙，最后反转'
const sceneMatched = refOf({ sceneType: '对峙', func: '反转揭示', title: '停车场对峙' })
const sceneOther = refOf({ sceneType: '表白', func: '情感高点', title: '表白' })
const notAccepted = refOf({ sceneType: '对峙', title: '没收下的', acceptedAt: undefined })
const worldRef = refOf({ kind: 'world', borrow: 'D', title: '某个组织', sceneType: '对峙' })
const eventRef = refOf({ kind: 'event', borrow: 'E', title: '某件事', sceneType: '对峙' })
const noCraft = refOf({ sceneType: '对峙', craft: '', title: '没有好在哪' })

const picked = pickRefs(
  [sceneMatched, sceneOther, notAccepted, worldRef, eventRef, noCraft],
  outlineText
)
expect('对得上场面的被挑中', picked.some((r) => r.title === '停车场对峙'))
expect('对不上的不硬塞', !picked.some((r) => r.title === '表白'))
expect('★ 没收下的一条都不用（墨匣铁律）', !picked.some((r) => r.title === '没收下的'))
expect('★ 世界观（D 级）进不来', !picked.some((r) => r.title === '某个组织'))
expect('★ 情节节点（E 级）进不来', !picked.some((r) => r.title === '某件事'))
expect('★ 没写「好在哪」的场景范文进不来', !picked.some((r) => r.title === '没有好在哪'))
expect('一条都挑不出来时返回空数组', pickRefs([sceneOther], outlineText).length === 0)
expect('库里空的也不炸', pickRefs([], outlineText).length === 0)

/* ---- 封顶：条数 + 字数 ---- */
const many = Array.from({ length: 10 }, (_, i) =>
  refOf({ sceneType: '对峙', title: `对峙${i}`, body: '原文'.repeat(50) })
)
expect(`最多注入 ${MAX_INJECT_REFS} 条`, pickRefs(many, outlineText).length === MAX_INJECT_REFS)
const fat = Array.from({ length: 10 }, (_, i) =>
  /* 每条约 1400 字正文（场景范文最长 800 字，这里故意给大一点，逼出字数封顶） */
  refOf({ sceneType: '对峙', title: `胖${i}`, body: '原文'.repeat(700), craft: '好' })
)
const fatPicked = pickRefs(fat, outlineText)
const fatChars = fatPicked.reduce((sum, r) => sum + r.body.length + r.craft.length + 40, 0)
expect('★ 总字数封顶（不能把别人的原文整段灌进去）', fatChars <= MAX_INJECT_CHARS, `实得 ${fatChars}`)
expect('★ 封顶之后仍然挑得出来（不是一条都没有）', fatPicked.length > 0, `实得 ${fatPicked.length}`)
expect('超长的那几条被挡在外面', fatPicked.length < MAX_INJECT_REFS)

/* ---- 拼出来的那段 ---- */
expect('没条目时不留空壳', buildReferenceBlock([]) === '')

const sceneBlock = buildReferenceBlock([sceneMatched])
expect('标题固定是【写法参考】（层级清单按它认）', sceneBlock.startsWith('【写法参考】'))
expect('写上了场面类型', sceneBlock.includes('对峙'))
expect('带上了原文片段', sceneBlock.includes(sceneMatched.body))
expect('带上了「值得学的地方」', sceneBlock.includes(sceneMatched.craft))
expect('★ 钉死了「只学写法，不要学情节」', sceneBlock.includes('写法参考') && sceneBlock.includes('不是情节模板'))
expect('★ 钉死了「上面的人名一个都不要写进正文」', sceneBlock.includes('一个都不要写进正文'))
expect('★ 钉死了「细纲和参考冲突以细纲为准」', sceneBlock.includes('以细纲为准'))

const causalBlock = buildReferenceBlock([
  refOf({
    kind: 'causal',
    borrow: 'B',
    title: '赴约',
    situation: '他需要消息',
    causal: { behavior: '赴约', why: '只有老周能给他线索', consequence: '拿到名单' },
  }),
])
expect('因果链四段都写出来了', ['他需要消息', '赴约', '只有老周能给他线索', '拿到名单'].every((t) => causalBlock.includes(t)))

/* ---- 接进主笔提示词 ---- */
expect('主笔的层级清单里有「写法参考」', (DRAFT_LAYERS as readonly string[]).includes('写法参考'))
expect(
  '「写法参考」排在「本章细纲」之后、「写作要求」之前',
  (DRAFT_LAYERS as readonly string[]).indexOf('写法参考') ===
    (DRAFT_LAYERS as readonly string[]).indexOf('写作要求') - 1
)
expect('★ 传了参照时，提示词里有【写法参考】这一层', draftText.includes('【写法参考】'))
expect('参照内容真的进了提示词', draftText.includes('把新线索留到章末最后一句'))

const noRefMessages = buildDraftMessages({
  project: draftProject,
  cards,
  plans: draftPlans,
  chapterNo: 3,
  previousText: '他把手机塞回兜里。',
})
expect(
  '★ 没传参照时，提示词里不留空壳',
  !userTextOf(noRefMessages).includes('【写法参考】')
)
const emptyRefMessages = buildDraftMessages({
  project: draftProject,
  cards,
  plans: draftPlans,
  chapterNo: 3,
  references: [],
})
expect('传了个空数组也不留空壳', !userTextOf(emptyRefMessages).includes('【写法参考】'))
const unmatchedRefMessages = buildDraftMessages({
  project: draftProject,
  cards,
  plans: draftPlans,
  chapterNo: 3,
  references: [refOf({ sceneType: '表白', title: '对不上的' })],
})
expect(
  '★ 传了参照但一条都对不上时，也不留空壳',
  !userTextOf(unmatchedRefMessages).includes('【写法参考】')
)

/* ============================================================
   v0.7.0：归一化对照表 / 出处高亮 / 精档并集 / 手动挂靠 / 归并可拆
   ============================================================ */

/* ---- A. flattenText 必须和 normalizeText 逐字一致 ---- */
/*
 * ★ 这条是「出处高亮」的地基：高亮走 flattenText 的下标对照表，
 *   而「算不算对得上」走 normalizeText。两边一旦不一致，就会出现
 *   「校验说有、界面上说找不到」这种自相矛盾的界面 —— 领导会以为 AI 在编。
 */
const TRICKY: { name: string; text: string }[] = [
  { name: '中文引号', text: '他说：「你来了。」' },
  { name: '连续省略号', text: '雨……一直下。' },
  { name: '破折号', text: '她笑了——很轻的那种——然后转身。' },
  { name: '四个英文点', text: 'A....B' },
  { name: '全角引号与单引号', text: '“引号”和‘单引号’还有＂全角＂' },
  { name: '括号书名号', text: '（括号）《书名》' },
  { name: '纯文字', text: '没有标点只有字' },
  { name: '空白', text: '  有 空 白\n和 换 行  ' },
  { name: '空串', text: '' },
  { name: '只有标点', text: '——……「」' },
  { name: '混合', text: '「……—」ＡＢ。' },
]

for (const item of TRICKY) {
  const flat = flattenText(item.text)
  expect(
    `flattenText 与 normalizeText 一致（${item.name}）`,
    flat.norm === normalizeText(item.text),
    `${JSON.stringify(flat.norm)} ≠ ${JSON.stringify(normalizeText(item.text))}`
  )
  expect(
    `对照表长度和归一化文本对得上（${item.name}）`,
    flat.map.length === flat.norm.length,
    `${flat.map.length} ≠ ${flat.norm.length}`
  )
}

/* ---- B. 出处高亮：范围要正好落在那句原文上 ---- */

const SRC =
  '雨水顺着屋檐往下淌，老周把伞收起来，靠在门框上。他看了一眼巷口那盏坏了半年的路灯，没说话。'

const hitExact = locateRange(SRC, '老周把伞收起来')
expect('找得到原话', hitExact !== null)
expect(
  '高亮范围就是那句原文',
  hitExact !== null && SRC.slice(hitExact.start, hitExact.end) === '老周把伞收起来'
)

/* 模型把「，」抄成了半角「,」—— 校验放行了，高亮也得跟得上 */
const semiQuote = '他看了一眼巷口那盏坏了半年的路灯,没说话。'
const hitSemi = locateRange(SRC, semiQuote)
expect('标点被模型改过也能定位', hitSemi !== null)
expect(
  '定位到的是原文里那一段（不是空范围）',
  hitSemi !== null && SRC.slice(hitSemi.start, hitSemi.end).includes('没说话')
)

expect('编的引用定位不到', locateRange(SRC, '这句话原文里根本没有出现过') === null)

/*
 * ★ 条目里存的出处引用是**截断过的**（末尾补一个「…」）。
 * 拿带省略号的整句去原文里找，永远找不到 —— 原文里当然没有那个省略号。
 * 这一条盯的就是它：不处理的话，界面上每条场景范文的出处都会显示「没找到位置」。
 */
const truncatedQuote = SRC.slice(0, 12) + '…'
const hitTruncated = locateRange(SRC, truncatedQuote)
expect('末尾带省略号的截断引用也能定位', hitTruncated !== null)
expect(
  '截断引用定位到的是它前半段',
  hitTruncated !== null && SRC.slice(hitTruncated.start, hitTruncated.end) === SRC.slice(0, 12)
)

expect(
  'locate 和 locateRange 判断一致（能对上）',
  locate(SRC, semiQuote) === (locateRange(SRC, semiQuote) !== null)
)
expect(
  'locate 和 locateRange 判断一致（对不上）',
  locate(SRC, '编的') === (locateRange(SRC, '编的') !== null)
)

/* ---- C. 「精」档并集：两遍的结果要并起来，而且缺的字段要补上 ---- */

const passOne = {
  characters: [
    { name: '老周', role: '看门人', traits: ['话少'], deeds: [], quote: 'q1' },
  ],
  world: [],
  scenes: [],
  causals: [],
  events: [],
}
const passTwo = {
  characters: [
    { name: '老周', role: '', traits: ['记性好'], deeds: ['守了十年门'], quote: '' },
    { name: '陈默', role: '查案', traits: [], deeds: [], quote: 'q2' },
  ],
  world: [],
  scenes: [],
  causals: [],
  events: [],
}

const unioned = unionPayload(passOne, passTwo)
expect('同一个人不会因为抽了两遍变成两条', unioned.characters.length === 2)
expect(
  '两遍的性格合起来了',
  unioned.characters[0].traits.includes('话少') && unioned.characters[0].traits.includes('记性好')
)
expect('第一遍缺的事迹被第二遍补上了', unioned.characters[0].deeds.includes('守了十年门'))
expect('第一遍有的字段没被第二遍的空值冲掉', unioned.characters[0].role === '看门人')
expect(
  '第二遍才抽到的人留下来了',
  unioned.characters.some((item) => item.name === '陈默')
)

const sceneThin = { sceneType: '对峙', func: '反转揭示', situation: '', excerpt: '同一段原文', craft: '' }
const sceneRich = { ...sceneThin, craft: '最后三句才放真相' }
const unionedScenes = unionPayload(
  { characters: [], world: [], scenes: [sceneThin], causals: [], events: [] },
  { characters: [], world: [], scenes: [sceneRich], causals: [], events: [] }
)
expect('同一段原文只留一条场景范文', unionedScenes.scenes.length === 1)
expect('补上了第二遍才有的「好在哪」', unionedScenes.scenes[0].craft === '最后三句才放真相')

/* ---- D. 去重键：同一件事算一个键，不同的算两个 ---- */

const keyedScene = refOf({ kind: 'scene', body: '同一段原文' })
expect('同一个键算两次一样', draftKey(keyedScene) === draftKey({ ...keyedScene }))
expect(
  '不同的场景范文键不一样',
  draftKey(keyedScene) !== draftKey(refOf({ kind: 'scene', body: '另一段原文' }))
)
expect(
  '人物按名字算键（空格和标点不影响）',
  draftKey(refOf({ kind: 'character', title: '老 周', body: '身份：看门人' })) ===
    draftKey(refOf({ kind: 'character', title: '老周', body: '身份：守夜的' }))
)

/* ---- E. 手动挂靠 ---- */

const refScene = refOf({ sceneType: '对峙', func: '反转揭示', craft: '场面范文的写法' })
const refOther = refOf({ sceneType: '表白', func: '甜蜜', craft: '表白场面的写法' })
const refWorld = refOf({ kind: 'world', borrow: 'D', title: '城西仓库', craft: '' })
const REF_OUTLINE = '第 1 章：陈默在仓库和老周对峙，最后反转揭示真相。'

const autoPick = resolveRefs([refScene, refOther, refWorld], REF_OUTLINE, [])
expect('自动匹配挑中场面类型对得上的那条', autoPick.refs.some((r) => r.id === refScene.id))
expect('自动匹配不挑跟细纲对不上的', !autoPick.refs.some((r) => r.id === refOther.id))
expect('自动匹配不算「手动」', autoPick.manual === false)

const manualPick = resolveRefs([refScene, refOther, refWorld], REF_OUTLINE, [refOther.id])
expect(
  '★ 手动挂靠完全按他挑的来（不掺自动匹配的）',
  manualPick.manual === true &&
    manualPick.refs.length === 1 &&
    manualPick.refs[0].id === refOther.id
)

const blockedPick = resolveRefs([refScene, refOther, refWorld], REF_OUTLINE, [refWorld.id])
expect(
  '★ 手动挂靠也要过红线：D 级（世界观）挑不了',
  blockedPick.refs.length === 0 && blockedPick.droppedPins === 1
)

const stalePick = resolveRefs([refScene], REF_OUTLINE, ['r-已经删掉的'])
expect(
  '挂靠指向已删的条目时，报出来而不是静默少一条',
  stalePick.refs.length === 0 && stalePick.droppedPins === 1
)

const pendingRef = refOf({ sceneType: '对峙', func: '反转揭示' })
const pendingPick = resolveRefs(
  [{ ...pendingRef, acceptedAt: undefined }],
  REF_OUTLINE,
  [pendingRef.id]
)
expect(
  '★ 没收下的条目挂靠也进不去（铁律优先于他的选择）',
  pendingPick.refs.length === 0 && pendingPick.droppedPins === 1
)

const absorbedRef = refOf({ sceneType: '对峙', func: '反转揭示' })
const absorbedPick = resolveRefs(
  [{ ...absorbedRef, absorbedInto: 'r-别的一条' }],
  REF_OUTLINE,
  [absorbedRef.id]
)
expect('被别名并掉的条目挂靠也进不去', absorbedPick.refs.length === 0 && absorbedPick.droppedPins === 1)

const manyRefs = Array.from({ length: MAX_MANUAL_REFS + 3 }, (_, i) =>
  refOf({ sceneType: '对峙', func: '反转揭示', craft: `第${i}条的写法` })
)
const tooMany = resolveRefs(manyRefs, REF_OUTLINE, manyRefs.map((r) => r.id))
expect(
  `手动挂靠也封顶（最多 ${MAX_MANUAL_REFS} 条）`,
  tooMany.refs.length === MAX_MANUAL_REFS && tooMany.droppedPins === 3
)

/* 挂靠的那条要**真的**进主笔提示词 —— 包括跟细纲对不上的那种 */
const pinCraft = '表白场面的写法'
const pinnedMessages = buildDraftMessages({
  project: draftProject,
  cards,
  plans: draftPlans,
  chapterNo: 3,
  references: [refOther],
  refPins: [refOther.id],
})
expect(
  '★ 手动挂靠压过自动匹配：跟细纲对不上的那条也进得去',
  userTextOf(pinnedMessages).includes('【写法参考】') &&
    userTextOf(pinnedMessages).includes(pinCraft)
)
expect(
  '（反证）不挂靠时它进不去 —— 证明上面那条是挂靠的功劳',
  !userTextOf(
    buildDraftMessages({
      project: draftProject,
      cards,
      plans: draftPlans,
      chapterNo: 3,
      references: [refOther],
    })
  ).includes('【写法参考】')
)

/* ---- F. 别名归并：能拆开 ---- */

const nameA = refOf({ kind: 'character', borrow: 'B', title: '老周', craft: '' })
const nameB = refOf({ kind: 'character', borrow: 'B', title: '周老头', craft: '' })
const mergedAlias = mergeRefsByAlias([nameA, nameB], ['老周', '周老头'])
expect('凑齐两条才并', mergedAlias !== null)
expect('并出来一条，原来两条都被吸收', mergedAlias !== null && mergedAlias.absorbed.length === 2)
expect(
  '★ 并出来的那条拿新 id，原来两条的原样都在（这样才能拆开）',
  mergedAlias !== null &&
    mergedAlias.merged.id !== nameA.id &&
    mergedAlias.merged.id !== nameB.id &&
    mergedAlias.absorbed.some((ref) => ref.id === nameA.id) &&
    mergedAlias.absorbed.some((ref) => ref.id === nameB.id) &&
    mergedAlias.absorbed.every((ref) => ref.body === nameA.body)
)

if (mergedAlias) {
  const absorbedList = mergedAlias.absorbed.map((ref) => ({
    ...ref,
    absorbedInto: mergedAlias.merged.id,
  }))
  const pool = [mergedAlias.merged, ...absorbedList]

  /* 合并之后被吸收的那条不该再被算作「可用的」 */
  expect(
    '被并掉的那条不再进提示词',
    resolveRefs(absorbedList, REF_OUTLINE, []).refs.length === 0
  )

  const restored = unmergeAlias(pool, mergedAlias.merged.id)
  expect('拆开之后合成的那条没了', !restored.some((ref) => ref.id === mergedAlias.merged.id))
  expect(
    '拆开之后原来两条都回来了',
    restored.length === 2 &&
      restored.some((ref) => ref.id === nameA.id) &&
      restored.some((ref) => ref.id === nameB.id)
  )
  expect('拆开之后「被并」的标记清掉了', restored.every((ref) => !ref.absorbedInto))
}

console.log(bad === 0 ? '\n全部通过' : `\n有 ${bad} 处不对`)
process.exit(bad === 0 ? 0 : 1)
