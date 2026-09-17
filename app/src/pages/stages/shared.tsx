/**
 * 环节执行页的公共零件。
 *
 * 五个环节（大纲 / 细纲 / 主笔 / 润色 / 记忆）共用同一套骨架：
 * 三态 `idle → running → review`，底下一条 `.bottom-bar` 操作栏。
 * 骨架零件统一放这里，各环节文件只管自己那点业务。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { pauseAutoRun, useAutoRun } from '../../lib/autoRun'
import { isKeptAwake } from '../../lib/keepAwake'
import { navigate } from '../../lib/router'
import * as store from '../../lib/store'
import { toast } from '../../lib/toast'
import {
  STAGES,
  type AiJob,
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

/* ------------------------------------------------------------ 一路跑 / 退回重写 */

/**
 * 这份作业**跑完了没有** —— 也就是「它算不算一份成品」。
 *
 * 只有 `status === 'done'` 才算。因为 `runner.ts` 是把状态和内容**一起**落库的：
 * 跑完的那一刻状态就写成 `done` 了，所以「有内容、但状态还停在 `running`」
 * 只可能是一种情况——**上次跑到一半被掐断了**（刷新 / 切应用被系统回收 /
 * 网络断在半路）。`paused` / `error` 同理，都是「没跑完」。
 *
 * ⚠️ **绝不要只看「有没有内容」（`job.output`）**：内容每 0.5 秒就写回库一次，
 * 半截稿照样有内容。把半截稿当成成品摆出来，领导一点「收下」它就成了定稿；
 * 一路跑那边更危险——安全阀只数字数，够长就直接自动收下，
 * **正文就这么被截断了**（v0.3.11 修）。
 */
export function isFinished(job: AiJob): boolean {
  return job.status === 'done'
}

/**
 * 「接着写」还是「重跑」。
 *
 * 只要**没跑完**（running / paused / error）就该说「接着写」——那才是把半截稿子续下去。
 * 跑完了还写「接着写」，领导一点就会在已经写完的正文后面又续一截，越接越乱
 * （v0.3.6 之前五个环节都是这么写的，那一步顺手改掉；v0.3.11 把 `running` 补进来）。
 */
export function resumeLabel(job: AiJob | null): string {
  if (!job || !job.output) return '重跑'
  return isFinished(job) ? '重跑' : '接着写'
}

export function resumeMode(job: AiJob | null): 'continue' | 'restart' {
  if (!job || !job.output) return 'restart'
  return isFinished(job) ? 'restart' : 'continue'
}

/**
 * 「正在写作」的说明条。
 *
 * 两件事一起说（领导 2026-09-16 / 09-17 两次问出来的）：
 * ① 他看着的时候屏幕不会灭；② 切到别的应用 / 锁屏也会继续跑（靠前台服务）。
 *
 * 为什么要显示：**让他看得见功能真生效了**——否则他只是「觉得好像没灭」，
 * 万一是手机自己设置的就白高兴一场。
 *
 * 只在安卓 App 里会出现：网页版 `isKeptAwake()` 永远返回 false。
 * ⚠️ 故意渲染成 `.auto-banner` 的**兄弟节点**，不塞进横幅里——
 * `verify_stage.mjs` 会读 `.auto-banner` 的 textContent 做断言，塞进去会污染。
 */
function WorkingHint({ active }: { active: boolean }) {
  const [awake, setAwake] = useState(false)
  useEffect(() => {
    if (!active) {
      setAwake(false)
      return
    }
    let alive = true
    const check = () => {
      void isKeptAwake().then((v) => {
        if (alive) setAwake(v)
      })
    }
    check()
    const timer = setInterval(check, 2000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [active])

  if (!awake) return null
  return (
    <p className="working-hint">
      正在写作：屏幕不会灭；<strong>切到别的应用或锁屏也会继续跑</strong>，通知栏有进度。
    </p>
  )
}

/**
 * 一路跑的横幅。挂在每个环节页面的顶上。
 *
 * 标题永远是「这一环该干什么」+「还剩几步没做」，让领导一眼知道机器在替他干什么。
 */
export function AutoBanner({
  bookId,
  stage,
  chapterNo,
  /** 这一页现在正在生成（手动点一次「生成」也算）——决定要不要显示「屏幕不会灭」 */
  busy = false,
}: {
  bookId: string
  stage: StageKey
  chapterNo: number
  busy?: boolean
}) {
  const auto = useAutoRun()
  /* ⚠️ 一定要认书：一路跑是「这一本」的事。
     只判 `auto.bookId` 非空的话，甲书在跑（或停在审核点）时，
     打开乙书的任何一个环节页都会顶一条跟它无关的横幅。 */
  const mine = Boolean(auto.bookId) && auto.bookId === bookId

  /* 手动点一次「生成」也是长活，屏幕一样不能灭——所以「屏幕不会灭」的提示
     不跟着横幅走：没横幅（没在一路跑）的时候它也得能出来。 */
  const awake = busy || (mine && auto.active && !auto.waiting)

  if (!mine) return <WorkingHint active={awake} />

  /* 停住 / 等审核的那句话最要紧，先摆出来 */
  if (auto.note) {
    return (
      <>
        <div className="auto-banner auto-banner--halt">
          <span className="auto-banner__title">
            {auto.waiting ? '到你点头了' : '一路跑停住了'}
          </span>
          <span className="auto-banner__note">{auto.note}</span>
          {auto.active ? (
            <button type="button" className="mini" onClick={() => void pauseAutoRun()}>
              暂停
            </button>
          ) : null}
        </div>
        <WorkingHint active={awake} />
      </>
    )
  }

  const here = auto.stage === stage
  return (
    <>
      <div className="auto-banner">
        <span className="pulse" />
        <span className="auto-banner__title">一路跑：第 {auto.steps + 1} 步</span>
        <span className="auto-banner__note">
          {here
            ? chapterNo > 0
              ? `正在跑第 ${chapterNo} 章的「${stageInfoOf(stage).label}」`
              : `正在跑「${stageInfoOf(stage).label}」`
            : `轮到「${auto.stage ? stageInfoOf(auto.stage).label : ''}」了，正在跳过去`}
        </span>
        <button type="button" className="mini" onClick={() => void pauseAutoRun()}>
          暂停
        </button>
      </div>
      <WorkingHint active={awake} />
    </>
  )
}

/**
 * 「退回重写（附一句话意见）」。
 *
 * 审核态下摆出来：领导写一句哪里不行，点「退回重写」，这一句会进到提示词里
 * （`feedbackBlock()`），AI 照着重写一遍。
 * 不写意见就点，会提示他先写一句——不然跟「重跑」没区别，白花额度。
 */
export function FeedbackRow({
  disabled,
  onSend,
}: {
  disabled: boolean
  onSend: (feedback: string) => void
}) {
  const [text, setText] = useState('')

  const send = () => {
    const trimmed = text.trim()
    if (!trimmed) {
      toast('先写一句哪里不行，AI 才知道往哪儿改')
      return
    }
    setText('')
    onSend(trimmed)
  }

  return (
    <div className="feedback">
      <div className="feedback__hint">不满意？写一句哪里要改，让 AI 照这个重写：</div>
      <div className="feedback__row">
        <input
          className="input feedback__input"
          value={text}
          placeholder="例如：主角太圣人，写得自私一点"
          spellCheck={false}
          disabled={disabled}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') send()
          }}
        />
        <button type="button" className="btn btn--ghost" disabled={disabled} onClick={send}>
          退回重写
        </button>
      </div>
    </div>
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
