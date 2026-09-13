import { parseDetailOutput, detailUsable } from '../src/lib/prompts'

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

console.log(bad === 0 ? '\n解析器全部通过' : `\n解析器有 ${bad} 处不对`)
process.exit(bad === 0 ? 0 : 1)
