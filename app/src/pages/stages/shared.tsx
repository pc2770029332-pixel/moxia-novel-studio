/**
 * 环节执行页的公共零件。
 *
 * 五个环节（大纲 / 细纲 / 主笔 / 润色 / 记忆）共用同一套骨架：
 * 三态 `idle → running → review`，底下一条 `.bottom-bar` 操作栏。
 * 骨架零件统一放这里，各环节文件只管自己那点业务。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { navigate } from '../../lib/router'
import * as store from '../../lib/store'
import {
  STAGES,
  type Book,
  type Card,
  type ChapterPlan,
  type ProjectState,
  type StageKey,
} from '../../lib/types'

export type Phase = 'idle' | 'running' | 'review'

/* ------------------------------------------------------------ 公共小件 */

export function stageInfoOf(stage: StageKey) {
  return STAGES.find((item) => item.key === stage) ?? STAGES[0]
}

/** 细纲连续覆盖到第几章（第 1、2、3 章都有才算 3） */
export function reachOf(plans: ChapterPlan[]): number {
  const have = new Set(plans.filter((plan) => plan.outline.trim()).map((plan) => plan.chapterNo))
  let reach = 0
  while (have.has(reach + 1)) reach += 1
  return reach
}

export function StageHead({ stage, model }: { stage: StageKey; model: string }) {
  const info = stageInfoOf(stage)
  return (
    <div className="stage-head">
      <div className="stage-head__name">{info.label}</div>
      <div className="stage-head__duty">{info.duty}</div>
      <div className="stage-head__meta">
        {info.frequency} · {model ? `用「${model}」` : '还没指定模型'}
      </div>
    </div>
  )
}

export function AiNotice() {
  return (
    <button type="button" className="notice" onClick={() => navigate({ name: 'settings' })}>
      <span className="notice__title">还没配 AI</span>
      <span className="notice__sub">去设置里填上网关地址和密钥，这一环才跑得起来</span>
    </button>
  )
}

/** 正在写的时候头顶那条状态栏 */
export function RunningBar({ count, onStop }: { count: number; onStop: () => void }) {
  return (
    <div className="ai-bar ai-bar--live">
      <span className="pulse" />
      <span className="ai-bar__text">正在写…已收到 {count} 字</span>
      <button type="button" className="mini" onClick={onStop}>
        停下
      </button>
    </div>
  )
}

/**
 * 会自己长高的输入框。
 *
 * 手机屏幕窄，固定高度的框要用户在框里再滚一遍，很难受。
 * 这里让框跟着内容长，整个页面滚就行。
 */
export function AutoArea({
  className,
  value,
  readOnly,
  onChange,
  minHeight = 120,
}: {
  className: string
  value: string
  readOnly?: boolean
  onChange?: (next: string) => void
  minHeight?: number
}) {
  const ref = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.max(minHeight, el.scrollHeight + 2)}px`
  }, [value, minHeight])

  return (
    <textarea
      ref={ref}
      className={className}
      style={{ minHeight }}
      value={value}
      readOnly={readOnly}
      spellCheck={false}
      onChange={(event) => onChange?.(event.target.value)}
    />
  )
}

/* ------------------------------------------------------------ 数据装载 */

export function useStageData(bookId: string) {
  const [book, setBook] = useState<Book | null>(null)
  const [project, setProject] = useState<ProjectState | null>(null)
  const [cards, setCards] = useState<Card[]>([])
  const [plans, setPlans] = useState<ChapterPlan[]>([])
  const [ready, setReady] = useState(false)

  const reload = useCallback(async () => {
    const [b, p, c, pl] = await Promise.all([
      store.getBook(bookId),
      store.getProject(bookId),
      store.listCards(bookId),
      store.listPlans(bookId),
    ])
    setBook(b ?? null)
    setProject(p)
    setCards(c)
    setPlans(pl)
    setReady(true)
  }, [bookId])

  useEffect(() => {
    void reload()
  }, [reload])

  return { book, project, cards, plans, ready, reload, setProject }
}

/** 把作业的进度节流刷到界面上（SSE 一段一段地来，不节流会把手机拖卡） */
export function useThrottledPaint() {
  const last = useRef(0)
  return useCallback((text: string, force = false) => {
    const now = Date.now()
    if (!force && now - last.current < 80) return
    last.current = now
    return text
  }, [])
}
