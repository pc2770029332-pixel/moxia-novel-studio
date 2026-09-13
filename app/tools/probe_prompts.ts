import {
  buildDetailMessages,
  buildOutlineMessages,
  detailUsable,
  outlineMissingSections,
  OUTLINE_SECTIONS,
  parseDetailOutput,
  volumePlanBlock,
} from '../src/lib/prompts'
import { DEFAULT_PROJECT, type Card, type ProjectState } from '../src/lib/types'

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

console.log(bad === 0 ? '\n全部通过' : `\n有 ${bad} 处不对`)
process.exit(bad === 0 ? 0 : 1)
