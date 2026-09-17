/** 本卷规划 + 章节细纲环节（一次 3 章，本卷规划并在这批里一起出）。 */
import { useEffect, useState } from 'react'
import { TopBar, ConfirmModal } from '../../components/ui'
import { IconBack, IconPlay, IconSpark, IconStop } from '../../components/icons'
import * as store from '../../lib/store'
import * as jobs from '../../lib/jobs'
import { abortJob, continueJob, runJob } from '../../lib/runner'
import { describeAiError } from '../../lib/ai'
import { isAiReady, modelForRole, useAiConfig } from '../../lib/aiConfig'
import { buildDetailMessages, DETAIL_BATCH, parseDetailOutput } from '../../lib/prompts'
import { judgeDetail, batchGate, blockerStage, blockerText, type BatchBlocker } from '../../lib/scheduler'
import { navigate } from '../../lib/router'
import { countChars, errorMessage } from '../../lib/text'
import { toast } from '../../lib/toast'
import { planId, type AiJob } from '../../lib/types'
import {
  AiNotice,
  AutoArea,
  AutoBanner,
  FeedbackRow,
  RunningBar,
  StageHead,
  isFinished,
  reachOf,
  resumeLabel,
  resumeMode,
  useStageData,
  useThrottledPaint,
  type Phase,
} from './shared'
import { useAutoPilot } from './useAutoPilot'

/* ------------------------------------------------- 本卷规划 + 章节细纲 */

interface ChapterDraft {
  chapterNo: number
  outline: string
}

export function DetailRunner({ bookId }: { bookId: string }) {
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
  /* 上一批（三章）还没跑完的时候，拦住这一批。见 scheduler.ts 的 batchGate */
  const [blocker, setBlocker] = useState<BatchBlocker | null>(null)
  const [skipOpen, setSkipOpen] = useState(false)

  const model = modelForRole(ai, 'detailer')
  const reach = reachOf(plans)
  const fromChapter = reach + 1
  const lastChapter = fromChapter + DETAIL_BATCH - 1
  const hasOutline = Boolean(project?.outline.trim())

  /* 上次跑到一半、还没跑完的那份作业（见 shared.tsx 的 isFinished）。
     有它的时候，主按钮要写「接着写」——写「生成」的话，领导一点就把半截内容删了重来。 */
  const halfJob = Boolean(job && job.output && !isFinished(job))

  /* 上次跑到一半的，接着来 */
  useEffect(() => {
    if (!ready) return
    let alive = true
    void (async () => {
      const existing = await jobs.findJob(bookId, 'chapter-outline', fromChapter)
      if (!alive || !existing) return
      /* 跑完但还没点「收下」的，回来看必须还能看见。
         只看 status 会把「跑完没收下」当成已经处理过 —— 手机上切一下应用再回来，
         成果就在界面上消失了，大按钮还会写「生成第 N 章细纲」，
         一点就把刚写好的那份删掉重跑（v0.3.10 修）。 */
      if (existing.output && !existing.acceptedAt && isFinished(existing)) {
        const parsed = parseDetailOutput(existing.output, fromChapter, DETAIL_BATCH)
        setJob(existing)
        setLive(existing.output)
        setVolumeDraft(parsed.volumePlan)
        setChapterDrafts(parsed.chapters)
        setMissing(parsed.missing)
        setPhase('review')
      } else if (existing.output && !existing.acceptedAt) {
        /* ★ 上次跑到一半就被掐断了（刷新 / 切应用被系统回收 / 网络断在半路）。
           这半截**不是成品**，绝不能摆成审核态让领导「收下」——
           一收下，半截细纲就成了正式细纲（v0.3.11 修，原因见 shared.tsx 的 isFinished）。
           恢复成「接着写」：内容还在库里，按钮走断点续写。 */
        setJob(existing)
      }
    })()
    return () => {
      alive = false
    }
  }, [bookId, ready, fromChapter])

  /**
   * 上一批（三章）跑完了没。
   *
   * 批内三章之间不卡，卡的是「**开新一批**」：这一批的主笔 / 润色 / 记忆全跑完，
   * 才让生成下一批细纲。领导 2026-09-15 定的规矩，理由见 scheduler.ts 的 batchGate。
   */
  useEffect(() => {
    if (!ready) return
    let alive = true
    void (async () => {
      const found = await batchGate(bookId, fromChapter)
      if (alive) setBlocker(found)
    })()
    return () => {
      alive = false
    }
  }, [bookId, ready, fromChapter])

  const run = async (mode: 'fresh' | 'continue' | 'restart', fb = '') => {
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
    /* 现拼提示词：领导刚写完「退回重写」的意见，走 state 会慢一拍 */
    const built = buildDetailMessages({
      project,
      cards,
      plans,
      fromChapter,
      count: DETAIL_BATCH,
      volumeNo: (project.volumePlanFor || 0) + 1,
      feedback: fb,
    })
    setBusy(true)
    setError('')
    setPhase('running')
    setLive('')
    setVolumeDraft('')
    setChapterDrafts([])
    setMissing([])
    try {
      const userText = built.find((message) => message.role === 'user')?.content ?? ''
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
        await jobs.patchJob(target.id, { output: '', error: '', prompt: userText })
        target = { ...target, output: '', error: '', prompt: userText }
      }
      setJob(target)

      const onUpdate = (updated: AiJob) => {
        const next = paint(updated.output)
        if (next !== undefined) setLive(next)
      }
      const finished =
        mode === 'continue' && target.output
          ? await continueJob(target, ai, built, onUpdate)
          : await runJob({ job: target, config: ai, messages: built, onUpdate })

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

  /**
   * 空闲态那颗大按钮。
   *
   * 开**新**一批细纲之前先过闸门：上一批（三章）的主笔 / 润色 / 记忆没跑完就拦住，
   * 把「卡在第几章、缺什么」摆给他看。确实想跳过，得再点一次确认框里的
   * 「我知道，跳过」才放行——**两道，防手滑**（领导 2026-09-15 定的）。
   *
   * ⚠️ **「接着写」不过闸门**：那一批已经开了头，半截晾在那儿比什么都糟。
   * 闸门管的是「开新的一批」，不是「把手上这批做完」。
   */
  const startBatch = async () => {
    if (busy) return
    if (!halfJob) {
      const found = await batchGate(bookId, fromChapter)
      if (found) {
        setBlocker(found)
        setSkipOpen(true)
        return
      }
    }
    await run(halfJob ? 'continue' : 'fresh')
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
      /* 打上「收下过」的标记：下次进这个页面就不再翻出来，也不会被当成没做过 */
      if (job) await jobs.patchJob(job.id, { status: 'done', acceptedAt: Date.now() })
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

  /* 全自动：轮到这一批就自己跑，跑完让安全阀看一眼 */
  useAutoPilot({
    bookId,
    stage: 'chapter-outline',
    chapterNo: fromChapter,
    ready,
    busy,
    phase,
    output: phase === 'review' ? live : '',
    done: false,
    needsReview: Boolean(project?.review['chapter-outline']),
    judge: (text) => judgeDetail(text, fromChapter, DETAIL_BATCH),
    start: (mode) => void run(mode),
    accept: () => accept(),
  })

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
        <AutoBanner
          bookId={bookId}
          stage="chapter-outline"
          chapterNo={fromChapter}
          busy={phase === 'running'}
        />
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

        {phase === 'idle' && blocker && !halfJob ? (
          <button
            type="button"
            className="notice"
            onClick={() => navigate({ name: 'stage', bookId, stage: blockerStage(blocker) })}
          >
            <span className="notice__title">上一批还没跑完</span>
            <span className="notice__sub">
              {blockerText(blocker)}。三章算一批，这一批跑完才开第 {fromChapter}–{lastChapter} 章。点这里去补。
            </span>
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

        {phase === 'review' ? (
          <FeedbackRow disabled={busy} onSend={(fb) => void run('restart', fb)} />
        ) : null}

        <div className="hint-box">
          {phase === 'review'
            ? '每一块都能直接改。改完点「收下」，这几章的细纲才会正式存下来，主笔创作就有依据了。不满意就在下面写一句哪里要改，让它照着重写。'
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
              onClick={() => void run(resumeMode(job))}
            >
              {resumeLabel(job)}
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
            onClick={() => void startBatch()}
          >
            <IconPlay size={18} />{' '}
            {halfJob
              ? `接着写第 ${fromChapter}–${lastChapter} 章细纲`
              : `生成第 ${fromChapter}–${lastChapter} 章细纲`}
          </button>
        )}
      </div>

      {/* 硬要跳过闸门：再确认一次才放行（防手滑）。见上面 startBatch */}
      <ConfirmModal
        open={skipOpen}
        title="上一批还没跑完"
        desc={
          blocker
            ? `${blockerText(blocker)}。跳过的话，第 ${fromChapter} 章往后写的时候，主笔就拿不到这几章的「前情提要」和「未回收伏笔」，容易前后矛盾、伏笔没人收。真要跳过吗？`
            : ''
        }
        confirmText="我知道，跳过"
        danger
        onConfirm={() => void run(halfJob ? 'continue' : 'fresh')}
        onClose={() => setSkipOpen(false)}
      />
    </div>
  )
}
