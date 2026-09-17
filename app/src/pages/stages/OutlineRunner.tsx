/** 全书大纲环节（一本书跑一次）。 */
import { useEffect, useState } from 'react'
import { TopBar } from '../../components/ui'
import { IconBack, IconPlay, IconSpark, IconStop } from '../../components/icons'
import * as store from '../../lib/store'
import * as jobs from '../../lib/jobs'
import { abortJob, continueJob, runJob } from '../../lib/runner'
import { describeAiError } from '../../lib/ai'
import { isAiReady, modelForRole, useAiConfig } from '../../lib/aiConfig'
import { buildOutlineMessages, outlineMissingSections } from '../../lib/prompts'
import { judgeOutline } from '../../lib/scheduler'
import { navigate } from '../../lib/router'
import { countChars, errorMessage } from '../../lib/text'
import { toast } from '../../lib/toast'
import type { AiJob } from '../../lib/types'
import {
  AiNotice,
  AutoArea,
  AutoBanner,
  FeedbackRow,
  RunningBar,
  StageHead,
  isFinished,
  resumeLabel,
  resumeMode,
  useStageData,
  useThrottledPaint,
  type Phase,
} from './shared'
import { useAutoPilot } from './useAutoPilot'

/* ------------------------------------------------------------ 全书大纲 */

export function OutlineRunner({ bookId }: { bookId: string }) {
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

  /* 上次跑到一半、还没跑完的那份作业（见 shared.tsx 的 isFinished）。
     有它的时候，主按钮要写「接着写」——写「开始生成」的话，领导一点就把半截内容删了重来。 */
  const halfJob = Boolean(job && job.output && !isFinished(job))

  /* 进来先看看有没有上次跑到一半的 */
  useEffect(() => {
    if (!ready) return
    let alive = true
    void (async () => {
      const existing = await jobs.findJob(bookId, 'outline', 0)
      if (!alive || !existing) return
      /* 跑完但还没点「收下」的，回来看必须还能看见（v0.3.10 修，原因见 DetailRunner 同款注释） */
      if (existing.output && !existing.acceptedAt && isFinished(existing)) {
        setJob(existing)
        setDraft(existing.output)
        setLive(existing.output)
        setPhase('review')
      } else if (existing.output && !existing.acceptedAt) {
        /* 没跑完的半截：恢复成「接着写」，绝不摆成成品让领导收下（v0.3.11 修） */
        setJob(existing)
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

  /**
   * 跑一轮。`fb` 是「退回重写」的那一句话意见。
   *
   * 提示词在这里现拼，不靠 useMemo —— 领导刚写完意见就点按钮，
   * 走 state 会慢一拍，AI 收到的是没有意见的那一版（白白重跑一次）。
   */
  const run = async (mode: 'fresh' | 'continue' | 'restart', fb = '') => {
    if (!project || busy) return
    if (!isAiReady(ai)) {
      toast('先去设置里配好网关和密钥')
      return
    }
    if (!model) {
      toast('这一环还没指定模型，去设置里挑一个')
      return
    }
    const built = buildOutlineMessages(project, cards, fb)
    setBusy(true)
    setError('')
    setPhase('running')
    setLive('')
    try {
      const userText = built.find((message) => message.role === 'user')?.content ?? ''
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
      if (job) await jobs.patchJob(job.id, { status: 'done', acceptedAt: Date.now() })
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

  /* 全自动：轮到这一环就自己跑，跑完让安全阀看一眼 */
  useAutoPilot({
    bookId,
    stage: 'outline',
    chapterNo: 0,
    ready,
    busy,
    phase,
    output: phase === 'review' ? draft : '',
    done: Boolean(saved),
    needsReview: Boolean(project?.review['outline']),
    judge: judgeOutline,
    start: (mode) => void run(mode),
    accept: () => saveOutline(true),
  })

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
        <AutoBanner bookId={bookId} stage="outline" chapterNo={0} busy={phase === 'running'} />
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

        {phase === 'review' ? (
          <FeedbackRow disabled={busy} onSend={(fb) => void run('restart', fb)} />
        ) : null}

        <div className="hint-box">
          {phase === 'review'
            ? 'AI 写完了。你可以直接在上面改，改完点「收下」才会正式保存。不满意就点「重跑」，或者在上面写一句哪里要改，让它照着重写。'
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
              onClick={() => void run(resumeMode(job))}
            >
              {resumeLabel(job)}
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
            onClick={() => void run(halfJob ? 'continue' : 'fresh')}
          >
            <IconPlay size={18} /> {halfJob ? '接着写全书大纲' : '开始生成大纲'}
          </button>
        )}
      </div>
    </div>
  )
}
