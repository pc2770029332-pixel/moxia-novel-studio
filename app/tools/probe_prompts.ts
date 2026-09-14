import {
  buildDetailMessages,
  buildDraftMessages,
  buildOutlineMessages,
  detailUsable,
  DRAFT_LAYERS,
  draftShortfall,
  draftUsable,
  outlineMissingSections,
  outlineSection,
  OUTLINE_SECTIONS,
  parseDetailOutput,
  parseDraftOutput,
  tailOf,
  volumePlanBlock,
} from '../src/lib/prompts'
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

console.log(bad === 0 ? '\n全部通过' : `\n有 ${bad} 处不对`)
process.exit(bad === 0 ? 0 : 1)
