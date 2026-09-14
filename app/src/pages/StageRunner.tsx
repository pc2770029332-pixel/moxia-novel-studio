/**
 * AI 环节执行页的入口：按 `stage` 分发到对应环节。
 *
 * 每个环节一个文件，放在 `stages/` 下；三态骨架与公共零件在 `stages/shared.tsx`。
 * 这里只做分发，不写业务。
 *
 * 一条贯穿所有环节的规矩：**没点「收下」之前，什么都不落正式数据。**
 * 收下之后落到哪儿，各环节不一样：
 * - 大纲 → `project.outline`
 * - 细纲 → `plans[].outline`（顺带 `project.volumePlan`）
 * - 主笔 → `chapter.draft`（**不动正文**）
 * - 润色 → `chapter.content`（这才是正文）
 * - 记忆 → `plans[].memory`
 */

import { TopBar } from '../components/ui'
import { IconBack, IconGear } from '../components/icons'
import { navigate } from '../lib/router'
import type { StageKey } from '../lib/types'
import { DetailRunner } from './stages/DetailRunner'
import { DraftRunner } from './stages/DraftRunner'
import { MemoryRunner } from './stages/MemoryRunner'
import { OutlineRunner } from './stages/OutlineRunner'
import { PolishRunner } from './stages/PolishRunner'
import { stageInfoOf } from './stages/shared'

/* ------------------------------------------------------------ 还没做的环节 */

function NotYet({ bookId, stage }: { bookId: string; stage: StageKey }) {
  const info = stageInfoOf(stage)
  return (
    <div className="app">
      <TopBar
        left={
          <button
            type="button"
            className="iconbtn"
            aria-label="返回"
            onClick={() => navigate({ name: 'book', bookId })}
          >
            <IconBack size={22} />
          </button>
        }
        title={info.label}
      />
      <div className="page">
        <div className="ai-placeholder">
          <IconGear size={28} />
          <div className="ai-placeholder__title">{info.label}还没接上</div>
          <div className="ai-placeholder__hint">
            这一环正在做。现在能用的是「全书大纲」「章节细纲」「主笔创作」「润色归档」和「连续性记忆」。
          </div>
        </div>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------ 出口 */

export function StageRunner({ bookId, stage }: { bookId: string; stage: StageKey }) {
  if (stage === 'outline') return <OutlineRunner bookId={bookId} />
  if (stage === 'chapter-outline') return <DetailRunner bookId={bookId} />
  if (stage === 'draft') return <DraftRunner bookId={bookId} />
  if (stage === 'polish') return <PolishRunner bookId={bookId} />
  if (stage === 'memory') return <MemoryRunner bookId={bookId} />
  return <NotYet bookId={bookId} stage={stage} />
}
