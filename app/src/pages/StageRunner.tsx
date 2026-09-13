/**
 * 一个 AI 环节的执行页。
 *
 * 现在承载两环：
 * - 全书大纲（一本书跑一次）
 * - 章节细纲（一次 3 章，本卷规划并在这批里一起出，不占额外审核点）
 *
 * 这个页面的三件事：
 * 1. **跑** —— 装配提示词 → 建作业 → 走 runner（边收边存、断了能接着写）
 * 2. **看** —— 流式显示正在写什么；跑完分块展示，每一块都能改
 * 3. **收** —— 领导点头之后才写进正式数据（project.outline / plans）
 *
 * 一条重要规矩：**没点「收下」之前，什么都不落正式数据。**
 * AI 写砸了直接重跑就行，不会污染已经定稿的东西。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { TopBar } from '../components/ui'
import { IconBack, IconGear, IconPlay, IconSpark, IconStop } from '../components/icons'
import * as store from '../lib/store'
import * as jobs from '../lib/jobs'
import { abortJob, continueJob, runJob } from '../lib/runner'
import { describeAiError, type ChatMessage } from '../lib/ai'
import { isAiReady, modelForRole, useAiConfig } from '../lib/aiConfig'
import {
  buildDetailMessages,
  buildOutlineMessages,
  DETAIL_BATCH,
  outlineMissingSections,
  parseDetailOutput,
} from '../lib/prompts'
import { navigate } from '../lib/router'
import { countChars, errorMessage } from '../lib/text'
import { toast } from '../lib/toast'
import {
  planId,
  STAGES,
  type AiJob,
  type Book,
  type Card,
  type ChapterPlan,
  type ProjectState,
  type StageKey,
} from '../lib/types'

type Phase = 'idle' | 'running' | 'review'

/* ------------------------------------------------------------ 公共小件 */

function stageInfoOf(stage: StageKey) {
  return STAGES.find((item) => item.key === stage) ?? STAGES[0]
}

/** 细纲连续覆盖到第几章（第 1、2、3 章都有才算 3） */
function reachOf(plans: ChapterPlan[]): number {
  const have = new Set(plans.filter((plan) => plan.outline.trim()).map((plan) => plan.chapterNo))
  let reach = 0
  while (have.has(reach + 1)) reach += 1
  return reach
}

function StageHead({ stage, model }: { stage: StageKey; model: string }) {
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

function AiNotice() {
  return (
    <button type="button" className="notice" onClick={() => navigate({ name: 'settings' })}>
      <span className="notice__title">还没配 AI</span>
      <span className="notice__sub">去设置里填上网关地址和密钥，这一环才跑得起来</span>
    </button>
  )
}

/** 正在写的时候头顶那条状态栏 */
function RunningBar({ count, onStop }: { count: number; onStop: () => void }) {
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
function AutoArea({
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

function useStageData(bookId: string) {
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
function useThrottledPaint() {
  const last = useRef(0)
  return useCallback((text: string, force = false) => {
    const now = Date.now()
    if (!force && now - last.current < 80) return
    last.current = now
    return text
  }, [])
}

/* ------------------------------------------------------------ 全书大纲 */

function OutlineRunner({ bookId }: { bookId: string }) {
  const ai = useAiConfig()
  const { book, project, cards, ready, reload, setProject } = useStageData(bookId)
  const paint = useThrottledPaint()

  const [phase, setPhase] = useState<Phase>('idle')
  const [draft, setDraft] = useState('')
  const [live, setLive] = useState('')
  const [job, setJob] = useState<AiJob | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const model = modelForRole(ai, 'outline')
  const saved = project?.outline.trim() ?? ''

  /* 进来先看看有没有上次跑到一半的 */
  useEffect(() => {
    if (!ready) return
    let alive = true
    void (async () => {
      const existing = await jobs.findJob(bookId, 'outline', 0)
      if (!alive || !existing) return
      if (existing.output && existing.status !== 'done') {
        setJob(existing)
        setDraft(existing.output)
        setLive(existing.output)
        setPhase('review')
      }
    })()
    return () => {
      alive = false
    }
  }, [bookId, ready])

  /* 不在跑也不在审的时候，框里显示的就是已经收下的那份 */
  useEffect(() => {
    if (phase === 'idle' && ready) setDraft(saved)
  }, [phase, ready, saved])

  const messages = useMemo<ChatMessage[]>(
    () => (project ? buildOutlineMessages(project, cards) : []),
    [project, cards]
  )

  const run = async (mode: 'fresh' | 'continue' | 'restart') => {
    if (!project || busy) return
    if (!isAiReady(ai)) {
      toast('先去设置里配好网关和密钥')
      return
    }
    if (!model) {
      toast('这一环还没指定模型，去设置里挑一个')
      return
    }
    setBusy(true)
    setError('')
    setPhase('running')
    setLive('')
    try {
      const userText = messages.find((message) => message.role === 'user')?.content ?? ''
      let target = job
      if (mode === 'fresh' || !target) {
        const old = await jobs.findJob(bookId, 'outline', 0)
        if (old) await jobs.deleteJob(old.id)
        target = await jobs.createJob({
          bookId,
          kind: 'outline',
          chapterNo: 0,
          span: 1,
          prompt: userText,
          model,
        })
      } else if (mode === 'restart') {
        await jobs.patchJob(target.id, { output: '', error: '' })
        target = { ...target, output: '', error: '' }
      }
      setJob(target)

      const onUpdate = (updated: AiJob) => {
        const next = paint(updated.output)
        if (next !== undefined) setLive(next)
      }
      const finished =
        mode === 'continue' && target.output
          ? await continueJob(target, ai, messages, onUpdate)
          : await runJob({ job: target, config: ai, messages, onUpdate })

      setLive(finished.output)
      setDraft(finished.output)
      setPhase('review')
      setJob(finished)
      setError(finished.status === 'error' ? finished.error : '')
      if (finished.status === 'done') toast('大纲写好了，看看行不行')
    } catch (caught) {
      setError(describeAiError(caught))
      setPhase('review')
    } finally {
      setBusy(false)
    }
  }

  const stop = () => {
    if (job) abortJob(job.id)
  }

  /** 「收下」和「保存修改」是同一件事：把框里的内容写成正式的大纲 */
  const saveOutline = async (fresh: boolean) => {
    if (!project || busy) return
    if (!draft.trim()) {
      toast('内容是空的，存下来也没用')
      return
    }
    setBusy(true)
    try {
      const next = await store.saveProject({ ...project, outline: draft.trim() })
      setProject(next)
      if (job) await jobs.patchJob(job.id, { status: 'done' })
      toast(fresh ? '大纲已收下' : '修改已保存')
      setPhase('idle')
      setJob(null)
      await reload()
    } catch (caught) {
      toast('保存失败：' + errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  if (!ready) {
    return (
      <div className="app">
        <TopBar title="全书大纲" />
        <div className="page">
          <div className="hint-box">正在读取…</div>
        </div>
      </div>
    )
  }

  const showing = phase === 'running' ? live : draft
  const editable = phase !== 'running'
  const dirty = phase === 'idle' && Boolean(saved) && draft.trim() !== saved
  /* 跑完了但模型漏段：这里提示一句，别让领导自己肉眼比对 */
  const missingSections = phase === 'review' ? outlineMissingSections(showing) : []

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
        title={book?.title ?? '全书大纲'}
        subtitle="全书大纲"
      />

      <div className="page">
        <StageHead stage="outline" model={model} />

        {!isAiReady(ai) ? <AiNotice /> : null}

        {error ? (
          <div className="ai-error">
            <div className="ai-error__title">跑的时候出问题了</div>
            <div className="ai-error__body">{error}</div>
          </div>
        ) : null}

        {phase === 'running' ? <RunningBar count={countChars(live)} onStop={stop} /> : null}

        {phase === 'idle' && saved ? (
          <div className="ai-bar">
            <span className="ai-bar__text">
              大纲已经收下了 · {countChars(saved)} 字
              {dirty ? ' · 改动还没保存' : ''}
            </span>
          </div>
        ) : null}

        {missingSections.length > 0 ? (
          <div className="ai-error ai-error--soft">
            <div className="ai-error__title">AI 少写了几段</div>
            <div className="ai-error__body">
              没找到：{missingSections.join('、')}。可以直接在上面补上，也可以点下面的按钮让 AI 接着写。
            </div>
          </div>
        ) : null}

        {showing ? (
          <AutoArea
            className="ai-output"
            value={showing}
            readOnly={!editable}
            minHeight={380}
            onChange={setDraft}
          />
        ) : (
          <div className="ai-placeholder">
            <IconSpark size={28} />
            <div className="ai-placeholder__title">还没有大纲</div>
            <div className="ai-placeholder__hint">
              点下面的「开始生成」，AI 会按你填的任务书排出全书主线、人物命运、分卷结构和结局。
              <br />
              一本书只需要跑一次。
            </div>
          </div>
        )}

        <div className="hint-box">
          {phase === 'review'
            ? 'AI 写完了。你可以直接在上面改，改完点「收下」才会正式保存。不满意就点「重跑」。'
            : phase === 'running'
              ? '正在写。手机上息屏、切后台、换网络都可能把请求掐断——断了已经写好的部分会留着，可以接着跑。'
              : saved
                ? '后面几环都会读这份大纲。想换个方向就重新生成。'
                : '填的任务书越具体，这份大纲越贴你的想法。'}
        </div>
      </div>

      <div className="bottom-bar">
        {phase === 'running' ? (
          <button type="button" className="btn btn--block" onClick={stop}>
            <IconStop size={18} /> 停下
          </button>
        ) : phase === 'review' ? (
          <>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={busy}
              onClick={() => void run(job && job.output ? 'continue' : 'restart')}
            >
              {job && job.output ? '接着写' : '重跑'}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={busy}
              onClick={() => void saveOutline(true)}
            >
              收下这份大纲
            </button>
          </>
        ) : saved ? (
          <>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={busy}
              onClick={() => void run('fresh')}
            >
              重新生成
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={busy || !dirty}
              onClick={() => void saveOutline(false)}
            >
              保存修改
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn--primary btn--block"
            disabled={busy}
            onClick={() => void run('fresh')}
          >
            <IconPlay size={18} /> 开始生成大纲
          </button>
        )}
      </div>
    </div>
  )
}

/* ------------------------------------------------- 本卷规划 + 章节细纲 */

interface ChapterDraft {
  chapterNo: number
  outline: string
}

function DetailRunner({ bookId }: { bookId: string }) {
  const ai = useAiConfig()
  const { book, project, cards, plans, ready, reload, setProject } = useStageData(bookId)
  const paint = useThrottledPaint()

  const [phase, setPhase] = useState<Phase>('idle')
  const [live, setLive] = useState('')
  const [volumeDraft, setVolumeDraft] = useState('')
  const [chapterDrafts, setChapterDrafts] = useState<ChapterDraft[]>([])
  const [missing, setMissing] = useState<number[]>([])
  const [job, setJob] = useState<AiJob | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [openPlan, setOpenPlan] = useState<number | null>(null)

  const model = modelForRole(ai, 'detailer')
  const reach = reachOf(plans)
  const fromChapter = reach + 1
  const lastChapter = fromChapter + DETAIL_BATCH - 1
  const hasOutline = Boolean(project?.outline.trim())

  const messages = useMemo<ChatMessage[]>(
    () =>
      project
        ? buildDetailMessages({
            project,
            cards,
            plans,
            fromChapter,
            count: DETAIL_BATCH,
            volumeNo: (project.volumePlanFor || 0) + 1,
          })
        : [],
    [project, cards, plans, fromChapter]
  )

  /* 上次跑到一半的，接着来 */
  useEffect(() => {
    if (!ready) return
    let alive = true
    void (async () => {
      const existing = await jobs.findJob(bookId, 'chapter-outline', fromChapter)
      if (!alive || !existing) return
      if (existing.output && existing.status !== 'done') {
        const parsed = parseDetailOutput(existing.output, fromChapter, DETAIL_BATCH)
        setJob(existing)
        setLive(existing.output)
        setVolumeDraft(parsed.volumePlan)
        setChapterDrafts(parsed.chapters)
        setMissing(parsed.missing)
        setPhase('review')
      }
    })()
    return () => {
      alive = false
    }
  }, [bookId, ready, fromChapter])

  const run = async (mode: 'fresh' | 'continue' | 'restart') => {
    if (!project || busy) return
    if (!hasOutline) {
      toast('先去把全书大纲跑了，细纲才有依据')
      return
    }
    if (!isAiReady(ai)) {
      toast('先去设置里配好网关和密钥')
      return
    }
    if (!model) {
      toast('这一环还没指定模型，去设置里挑一个')
      return
    }
    setBusy(true)
    setError('')
    setPhase('running')
    setLive('')
    setVolumeDraft('')
    setChapterDrafts([])
    setMissing([])
    try {
      const userText = messages.find((message) => message.role === 'user')?.content ?? ''
      let target = job
      if (mode === 'fresh' || !target) {
        const old = await jobs.findJob(bookId, 'chapter-outline', fromChapter)
        if (old) await jobs.deleteJob(old.id)
        target = await jobs.createJob({
          bookId,
          kind: 'chapter-outline',
          chapterNo: fromChapter,
          span: DETAIL_BATCH,
          prompt: userText,
          model,
        })
      } else if (mode === 'restart') {
        await jobs.patchJob(target.id, { output: '', error: '' })
        target = { ...target, output: '', error: '' }
      }
      setJob(target)

      const onUpdate = (updated: AiJob) => {
        const next = paint(updated.output)
        if (next !== undefined) setLive(next)
      }
      const finished =
        mode === 'continue' && target.output
          ? await continueJob(target, ai, messages, onUpdate)
          : await runJob({ job: target, config: ai, messages, onUpdate })

      setLive(finished.output)
      const parsed = parseDetailOutput(finished.output, fromChapter, DETAIL_BATCH)
      setVolumeDraft(parsed.volumePlan)
      setChapterDrafts(parsed.chapters)
      setMissing(parsed.missing)
      setPhase('review')
      setJob(finished)
      setError(finished.status === 'error' ? finished.error : '')
      if (finished.status === 'done') {
        toast(
          parsed.missing.length > 0
            ? `写完了，但有 ${parsed.missing.length} 章没认出来`
            : `第 ${fromChapter}–${lastChapter} 章细纲写好了`
        )
      }
    } catch (caught) {
      setError(describeAiError(caught))
      setPhase('review')
    } finally {
      setBusy(false)
    }
  }

  const stop = () => {
    if (job) abortJob(job.id)
  }

  const accept = async () => {
    if (!project || busy) return
    if (chapterDrafts.length === 0) {
      toast('一章细纲都没认出来，收下也没用')
      return
    }
    setBusy(true)
    try {
      const withVolume = Boolean(volumeDraft.trim())
      const nextProject = withVolume
        ? await store.saveProject({
            ...project,
            volumePlan: volumeDraft.trim(),
            volumePlanFor: (project.volumePlanFor || 0) + 1,
          })
        : project

      for (const item of chapterDrafts) {
        const existing = await store.getPlan(bookId, item.chapterNo)
        await store.savePlan({
          id: planId(bookId, item.chapterNo),
          bookId,
          chapterNo: item.chapterNo,
          outline: item.outline.trim(),
          memory: existing?.memory ?? '',
          updatedAt: Date.now(),
        })
      }

      setProject(nextProject)
      if (job) await jobs.patchJob(job.id, { status: 'done' })
      toast(
        `收下了 ${chapterDrafts.length} 章细纲${withVolume ? '，还有本卷规划' : ''}`
      )
      setPhase('idle')
      setJob(null)
      setVolumeDraft('')
      setChapterDrafts([])
      setMissing([])
      await reload()
    } catch (caught) {
      toast('保存失败：' + errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  if (!ready) {
    return (
      <div className="app">
        <TopBar title="章节细纲" />
        <div className="page">
          <div className="hint-box">正在读取…</div>
        </div>
      </div>
    )
  }

  const reviewChapters = [...chapterDrafts].sort((a, b) => a.chapterNo - b.chapterNo)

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
        title={book?.title ?? '章节细纲'}
        subtitle="章节细纲"
      />

      <div className="page">
        <StageHead stage="chapter-outline" model={model} />

        {!isAiReady(ai) ? <AiNotice /> : null}

        {!hasOutline ? (
          <button
            type="button"
            className="notice"
            onClick={() => navigate({ name: 'stage', bookId, stage: 'outline' })}
          >
            <span className="notice__title">先跑全书大纲</span>
            <span className="notice__sub">细纲要照着大纲排，先去把大纲跑出来</span>
          </button>
        ) : null}

        {error ? (
          <div className="ai-error">
            <div className="ai-error__title">跑的时候出问题了</div>
            <div className="ai-error__body">{error}</div>
          </div>
        ) : null}

        {phase === 'running' ? <RunningBar count={countChars(live)} onStop={stop} /> : null}

        {phase === 'running' ? (
          <pre className="ai-stream">{live || '正在等第一个字…'}</pre>
        ) : null}

        {phase === 'review' ? (
          <>
            {missing.length > 0 ? (
              <div className="ai-error ai-error--soft">
                <div className="ai-error__title">有 {missing.length} 章没认出来</div>
                <div className="ai-error__body">
                  缺第 {missing.join('、')} 章。AI 这次没按格式写全，你可以点「接着写」让它补，
                  或者先收下已有的几章。
                </div>
              </div>
            ) : null}

            {volumeDraft.trim() ? (
              <div className="block-card">
                <div className="block-card__head">
                  <span className="block-card__title">本卷规划</span>
                  <span className="block-card__tag">开新卷时一并生成</span>
                </div>
                <AutoArea
                  className="block-card__area"
                  value={volumeDraft}
                  onChange={setVolumeDraft}
                />
              </div>
            ) : null}

            {reviewChapters.map((item) => (
              <div className="block-card" key={item.chapterNo}>
                <div className="block-card__head">
                  <span className="block-card__title">第 {item.chapterNo} 章 细纲</span>
                  <span className="block-card__tag">{countChars(item.outline)} 字</span>
                </div>
                <AutoArea
                  className="block-card__area"
                  value={item.outline}
                  onChange={(next) =>
                    setChapterDrafts((prev) =>
                      prev.map((one) =>
                        one.chapterNo === item.chapterNo ? { ...one, outline: next } : one
                      )
                    )
                  }
                />
              </div>
            ))}

            {reviewChapters.length === 0 ? (
              <div className="ai-placeholder">
                <IconSpark size={28} />
                <div className="ai-placeholder__title">这次没认出细纲</div>
                <div className="ai-placeholder__hint">
                  下面能看到 AI 的原始输出。多半是格式没写对，点「重跑」再来一次就行。
                </div>
              </div>
            ) : null}

            <details className="raw-box">
              <summary>看 AI 的原始输出</summary>
              <pre className="ai-stream">{live}</pre>
            </details>
          </>
        ) : null}

        {phase === 'idle' ? (
          <div className="ai-bar">
            <span className="ai-bar__text">
              {reach > 0 ? `细纲已经出到第 ${reach} 章` : '还没有细纲'}
              {project?.volumePlanFor ? ` · 本卷规划到第 ${project.volumePlanFor} 卷` : ''}
            </span>
          </div>
        ) : null}

        {phase === 'idle' && plans.some((plan) => plan.outline.trim()) ? (
          <>
            <div className="section-title">已经定下的细纲</div>
            <div className="list">
              {plans
                .filter((plan) => plan.outline.trim())
                .map((plan) => (
                  <div key={plan.id}>
                    <button
                      type="button"
                      className="list__item"
                      onClick={() => setOpenPlan(openPlan === plan.chapterNo ? null : plan.chapterNo)}
                    >
                      <div className="list__main">
                        <div className="list__title">第 {plan.chapterNo} 章</div>
                        <div className="list__sub">{countChars(plan.outline)} 字细纲</div>
                      </div>
                      <span className="list__trail">{openPlan === plan.chapterNo ? '收起' : '展开'}</span>
                    </button>
                    {openPlan === plan.chapterNo ? (
                      <pre className="ai-stream ai-stream--inline">{plan.outline}</pre>
                    ) : null}
                  </div>
                ))}
            </div>
          </>
        ) : null}

        <div className="hint-box">
          {phase === 'review'
            ? '每一块都能直接改。改完点「收下」，这几章的细纲才会正式存下来，主笔创作就有依据了。'
            : phase === 'running'
              ? '正在写。一次写 3 章，比一章一章写更连贯（前后钩子能接上）。'
              : `下一批是第 ${fromChapter}–${lastChapter} 章。开新卷时，这一卷的规划会跟着一起出来，不用单独跑。`}
        </div>
      </div>

      <div className="bottom-bar">
        {phase === 'running' ? (
          <button type="button" className="btn btn--block" onClick={stop}>
            <IconStop size={18} /> 停下
          </button>
        ) : phase === 'review' ? (
          <>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={busy}
              onClick={() => void run(job && job.output ? 'continue' : 'restart')}
            >
              {job && job.output ? '接着写' : '重跑'}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={busy || chapterDrafts.length === 0}
              onClick={() => void accept()}
            >
              收下这 {chapterDrafts.length || DETAIL_BATCH} 章
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn--primary btn--block"
            disabled={busy || !hasOutline}
            onClick={() => void run('fresh')}
          >
            <IconPlay size={18} /> 生成第 {fromChapter}–{lastChapter} 章细纲
          </button>
        )}
      </div>
    </div>
  )
}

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
            这一环正在做。现在能用的是「全书大纲」和「章节细纲」。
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
  return <NotYet bookId={bookId} stage={stage} />
}
