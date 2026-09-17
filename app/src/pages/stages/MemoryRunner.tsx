/**
 * 连续性记忆环节（每章一次）。
 *
 * 每章归档后，把「发生了什么 / 人物现在什么状态 / 还有哪些伏笔没收」压成一张卡，
 * 滚动往下传。下一章的主笔就是靠这张卡知道前面发生过什么——
 * 20 万字塞不进上下文，只能滚动压缩，这是长篇唯一的可行记忆方案。
 *
 * ★ 卡片必须有「未回收伏笔」这一段：`prompts.ts` 的 `foreshadowBlock()` 按这个标题
 * 把没回收的线索捞出来，喂给后面几章的主笔。标题改了，伏笔就断了。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { TopBar } from '../../components/ui'
import { IconBack, IconPlay, IconSpark, IconStop } from '../../components/icons'
import * as store from '../../lib/store'
import * as jobs from '../../lib/jobs'
import { abortJob, continueJob, runJob } from '../../lib/runner'
import { describeAiError } from '../../lib/ai'
import { isAiReady, modelForRole, useAiConfig } from '../../lib/aiConfig'
import {
  buildMemoryMessages,
  memoryMissingSections,
  parseMemoryOutput,
} from '../../lib/prompts'
import { judgeMemory } from '../../lib/scheduler'
import { navigate } from '../../lib/router'
import { countChars, errorMessage } from '../../lib/text'
import { toast } from '../../lib/toast'
import type { AiJob, Chapter } from '../../lib/types'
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

interface MemoryTarget {
  chapterNo: number
  title: string
  content: string
  memory: string
}

export function MemoryRunner({ bookId }: { bookId: string }) {
  const ai = useAiConfig()
  const { book, project, plans, ready, reload } = useStageData(bookId)
  const paint = useThrottledPaint()

  const [chapters, setChapters] = useState<Chapter[]>([])
  const [chapterNo, setChapterNo] = useState(0)
  const [phase, setPhase] = useState<Phase>('idle')
  const [live, setLive] = useState('')
  const [card, setCard] = useState('')
  const [job, setJob] = useState<AiJob | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const model = modelForRole(ai, 'memory')
  const outlineReach = reachOf(plans)

  const loadChapters = useCallback(async () => {
    if (outlineReach > 0) await store.ensureChapterAt(bookId, outlineReach)
    const list = await store.listChaptersInOrder(bookId)
    setChapters(list)
    return list
  }, [bookId, outlineReach])

  useEffect(() => {
    if (!ready) return
    void loadChapters()
  }, [ready, loadChapters])

  /* 有正文的章才有得记 */
  const targets = useMemo<MemoryTarget[]>(
    () =>
      chapters
        .map((chapter, index) => ({ chapter, chapterNo: index + 1 }))
        .filter((item) => item.chapter.content.trim().length > 0)
        .map((item) => ({
          chapterNo: item.chapterNo,
          title: item.chapter.title,
          content: item.chapter.content,
          memory: plans.find((plan) => plan.chapterNo === item.chapterNo)?.memory ?? '',
        })),
    [chapters, plans]
  )

  /* 默认停在「第一个还没记的」；都记了就停在最后一章。
     ⚠️ 必须用函数式写法拿到最新章号，别读闭包里的 `chapterNo`（原因见 DraftRunner 同款注释）。 */
  useEffect(() => {
    if (targets.length === 0) return
    setChapterNo((prev) => {
      if (targets.some((item) => item.chapterNo === prev)) return prev
      const pending = targets.find((item) => !item.memory.trim())
      return (pending ?? targets[targets.length - 1]).chapterNo
    })
  }, [targets])

  const current = targets.find((item) => item.chapterNo === chapterNo)
  const currentContent = current?.content ?? ''
  const savedMemory = current?.memory ?? ''

  /* 上次跑到一半、还没跑完的那份作业（见 shared.tsx 的 isFinished）。
     有它的时候，主按钮要写「接着写」——写「记下」的话，领导一点就把半截卡删了重来。 */
  const halfJob = Boolean(job && job.output && !isFinished(job))

  /* 不在跑也不在审的时候，框里显示的是已经收下的那张卡 */
  useEffect(() => {
    if (phase !== 'idle') return
    setCard(savedMemory)
  }, [phase, chapterNo, savedMemory])

  /* 进来先看看有没有上次跑到一半的 */
  useEffect(() => {
    if (!ready || chapterNo === 0) return
    let alive = true
    void (async () => {
      const existing = await jobs.findJob(bookId, 'memory', chapterNo)
      if (!alive || !existing) return
      /* 跑完但还没点「收下」的，回来看必须还能看见（v0.3.10 修，原因见 DetailRunner 同款注释） */
      if (existing.output && !existing.acceptedAt && isFinished(existing)) {
        setJob(existing)
        setLive(existing.output)
        setCard(parseMemoryOutput(existing.output))
        setPhase('review')
      } else if (existing.output && !existing.acceptedAt) {
        /* 没跑完的半截：恢复成「接着写」，绝不摆成成品让领导收下（v0.3.11 修） */
        setJob(existing)
      }
    })()
    return () => {
      alive = false
    }
  }, [bookId, ready, chapterNo])

  const run = async (mode: 'fresh' | 'continue' | 'restart', fb = '') => {
    if (!current || busy) return
    if (!currentContent.trim()) {
      toast('这一章还没有正文，先去「润色归档」把它归档')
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
    const built = buildMemoryMessages({ plans, chapterNo, content: currentContent, feedback: fb })
    setBusy(true)
    setError('')
    setPhase('running')
    setLive('')
    try {
      const userText = built.find((message) => message.role === 'user')?.content ?? ''
      let target = job
      if (mode === 'fresh' || !target) {
        const old = await jobs.findJob(bookId, 'memory', chapterNo)
        if (old) await jobs.deleteJob(old.id)
        target = await jobs.createJob({
          bookId,
          kind: 'memory',
          chapterNo,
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
      setCard(parseMemoryOutput(finished.output))
      setPhase('review')
      setJob(finished)
      setError(finished.status === 'error' ? finished.error : '')
      if (finished.status === 'done') toast(`第 ${chapterNo} 章的记忆卡写好了`)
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

  /** 收下记忆卡：只写 plans[].memory，**不碰细纲** */
  const accept = async () => {
    if (!current || busy) return
    if (!card.trim()) {
      toast('卡片是空的，收下也没用')
      return
    }
    setBusy(true)
    try {
      await store.saveChapterMemory(bookId, chapterNo, card.trim())
      if (job) await jobs.patchJob(job.id, { status: 'done', acceptedAt: Date.now() })
      toast(`第 ${chapterNo} 章的记忆卡已收下`)

      await loadChapters()
      await reload()

      const nextNo = chapterNo + 1
      setPhase('idle')
      setJob(null)
      setLive('')
      if (targets.some((item) => item.chapterNo === nextNo && !item.memory.trim())) {
        setChapterNo(nextNo)
      }
    } catch (caught) {
      toast('保存失败：' + errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  const selectChapter = (no: number) => {
    if (phase === 'running' || no === chapterNo) return
    setPhase('idle')
    setJob(null)
    setLive('')
    setError('')
    setChapterNo(no)
  }

  /* 全自动：轮到这一章就自己跑，跑完让安全阀看一眼 */
  useAutoPilot({
    bookId,
    stage: 'memory',
    chapterNo,
    ready,
    busy,
    phase,
    output: phase === 'review' ? live : '',
    done: Boolean(savedMemory.trim()),
    needsReview: Boolean(project?.review['memory']),
    judge: (text) => judgeMemory(text),
    start: (mode) => void run(mode),
    accept: () => accept(),
  })

  if (!ready) {
    return (
      <div className="app">
        <TopBar title="连续性记忆" />
        <div className="page">
          <div className="hint-box">正在读取…</div>
        </div>
      </div>
    )
  }

  const showing = phase === 'running' ? live : card
  const missing = phase === 'review' ? memoryMissingSections(card) : []
  const dirty = phase === 'idle' && Boolean(savedMemory) && card.trim() !== savedMemory.trim()
  const pendingCount = targets.filter((item) => !item.memory.trim()).length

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
        title={book?.title ?? '连续性记忆'}
        subtitle="连续性记忆"
      />

      <div className="page">
        <AutoBanner bookId={bookId} stage="memory" chapterNo={chapterNo} busy={phase === 'running'} />
        <StageHead stage="memory" model={model} />

        {!isAiReady(ai) ? <AiNotice /> : null}

        {targets.length === 0 ? (
          <button
            type="button"
            className="notice"
            onClick={() => navigate({ name: 'stage', bookId, stage: 'polish' })}
          >
            <span className="notice__title">还没有正文可记</span>
            <span className="notice__sub">先去「润色归档」把这一章变成正文，这里才有活干</span>
          </button>
        ) : null}

        {error ? (
          <div className="ai-error">
            <div className="ai-error__title">跑的时候出问题了</div>
            <div className="ai-error__body">{error}</div>
          </div>
        ) : null}

        {phase === 'running' ? <RunningBar count={countChars(live)} onStop={stop} /> : null}

        {missing.length > 0 ? (
          <div className="ai-error ai-error--soft">
            <div className="ai-error__title">记忆卡少写了几段</div>
            <div className="ai-error__body">
              没找到：{missing.join('、')}。可以直接在上面补上，也可以点「重跑」。
              少了「未回收伏笔」的话，后面几章的主笔就看不到还没收的线索了。
            </div>
          </div>
        ) : null}

        {phase === 'running' ? (
          <pre className="ai-stream">{live || '正在等第一个字…'}</pre>
        ) : null}

        {phase !== 'running' && current && showing.trim() ? (
          <div className="block-card">
            <div className="block-card__head">
              <span className="block-card__title">第 {chapterNo} 章 记忆卡</span>
              <span className="block-card__tag">{countChars(showing)} 字</span>
            </div>
            <AutoArea
              className="block-card__area"
              value={showing}
              minHeight={260}
              onChange={setCard}
            />
          </div>
        ) : null}

        {phase !== 'running' && current && !showing.trim() ? (
          <div className="ai-placeholder">
            <IconSpark size={28} />
            <div className="ai-placeholder__title">第 {chapterNo} 章还没记</div>
            <div className="ai-placeholder__hint">
              点下面的「记下第 {chapterNo} 章」，AI 会把这一章压成一张卡：
              发生了什么、人物现在什么状态、还有哪些伏笔没收。
              <br />
              卡片会滚给后面几章的「主笔创作」，它才接得上前面写过什么。
            </div>
          </div>
        ) : null}

        {!current ? (
          <div className="ai-placeholder">
            <IconSpark size={28} />
            <div className="ai-placeholder__title">还没有可记的章</div>
            <div className="ai-placeholder__hint">
              记忆是照定稿正文压的。先去「润色归档」把一章变成正文，这里就有活干了。
            </div>
          </div>
        ) : null}

        {current && phase !== 'running' ? (
          <details className="raw-box">
            <summary>看这一章的正文（{countChars(currentContent)} 字）</summary>
            <pre className="ai-stream">{currentContent || '（还没有正文）'}</pre>
          </details>
        ) : null}

        {phase === 'review' ? (
          <details className="raw-box">
            <summary>看 AI 的原始输出</summary>
            <pre className="ai-stream">{live}</pre>
          </details>
        ) : null}

        {phase === 'idle' && current ? (
          <div className="ai-bar">
            <span className="ai-bar__text">
              第 {chapterNo} 章
              {savedMemory.trim() ? ` · 已记 ${countChars(savedMemory)} 字` : ' · 还没记'}
              {dirty ? ' · 改动还没保存' : ''}
            </span>
          </div>
        ) : null}

        {phase === 'idle' && targets.length > 1 ? (
          <>
            <div className="section-title">有正文的章节</div>
            <div className="list">
              {targets.map((item) => (
                <button
                  key={item.chapterNo}
                  type="button"
                  className="list__item"
                  onClick={() => selectChapter(item.chapterNo)}
                >
                  <div className="list__main">
                    <div className="list__title">第 {item.chapterNo} 章</div>
                    <div className="list__sub">
                      {item.memory.trim() ? `已记 ${countChars(item.memory)} 字` : '还没记'}
                      {' · '}
                      {countChars(item.content)} 字正文
                    </div>
                  </div>
                  <span className="list__trail">
                    {item.chapterNo === chapterNo ? '当前' : '切换'}
                  </span>
                </button>
              ))}
            </div>
          </>
        ) : null}

        {phase === 'review' ? (
          <FeedbackRow disabled={busy} onSend={(fb) => void run('restart', fb)} />
        ) : null}

        <div className="hint-box">
          {phase === 'review'
            ? '记忆卡在框里，可以直接改。点「收下这张卡」才会存下来。记漏了就在下面写一句，让它照着重写。'
            : phase === 'running'
              ? '正在压卡片。这一环最便宜，跑一次很快。'
              : savedMemory.trim()
                ? '这张卡会喂给后面几章的主笔。写完新章记得再来记一次。'
                : pendingCount > 0
                  ? `还有 ${pendingCount} 章有正文没记。记完后面写新章才接得上。`
                  : targets.length > 0
                    ? '有正文的章都记过了。继续往下写时，主笔会自动带上这些卡。'
                    : '先去「润色归档」把一章变成正文，这里才有得记。'}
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
              disabled={busy || !card.trim()}
              onClick={() => void accept()}
            >
              收下这张卡
            </button>
          </>
        ) : savedMemory.trim() ? (
          <>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={busy}
              onClick={() => void run('fresh')}
            >
              重新记一次
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={busy || !dirty}
              onClick={() => void accept()}
            >
              保存修改
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn--primary btn--block"
            disabled={busy || !current}
            onClick={() => void run(halfJob ? 'continue' : 'fresh')}
          >
            <IconPlay size={18} /> {halfJob ? `接着记第 ${chapterNo} 章` : `记下第 ${chapterNo} 章`}
          </button>
        )}
      </div>
    </div>
  )
}
