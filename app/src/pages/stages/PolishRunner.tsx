/**
 * 润色归档环节（每章一次）。
 *
 * 把主笔交的初稿改成可以定稿的正文：去 AI 味、补字数、查前后矛盾。
 * **这一环才是正文的入口**——点「归档为正文」才写 `chapter.content`（前三环都不动正文）。
 *
 * ★ 字数兜底（拍板第 4 条）：这一遍字数不够就**自动重写一次**，还是不够才标红交给领导。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ConfirmModal, TopBar } from '../../components/ui'
import { IconBack, IconPlay, IconSpark, IconStop } from '../../components/icons'
import * as store from '../../lib/store'
import * as jobs from '../../lib/jobs'
import { abortJob, continueJob, restartJob, runJob } from '../../lib/runner'
import { describeAiError } from '../../lib/ai'
import { isAiReady, modelForRole, useAiConfig } from '../../lib/aiConfig'
import {
  buildPolishMessages,
  parseDraftOutput,
  shortOfTarget,
  targetWordsOf,
} from '../../lib/prompts'
import { judgePolish } from '../../lib/scheduler'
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

interface PolishTarget {
  chapterNo: number
  chapterId: string
  title: string
  draft: string
  content: string
}

export function PolishRunner({ bookId }: { bookId: string }) {
  const ai = useAiConfig()
  const { book, project, cards, plans, ready, reload } = useStageData(bookId)
  const paint = useThrottledPaint()

  const [chapters, setChapters] = useState<Chapter[]>([])
  const [chapterNo, setChapterNo] = useState(0)
  const [phase, setPhase] = useState<Phase>('idle')
  const [live, setLive] = useState('')
  const [body, setBody] = useState('')
  const [titleText, setTitleText] = useState('')
  const [job, setJob] = useState<AiJob | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [autoRetried, setAutoRetried] = useState(false)
  const [askOverwrite, setAskOverwrite] = useState(false)
  /* ★ 「我的要求」（v0.5.0）：开跑**之前**先交代一句，省掉「跑完才发现不对、再返工」那一轮。
     领导 2026-09-20 提的原话：「我想在开始之前可以提出我的要求，按我的要求来润色，
     不然我感觉不对的地方还是要提问题，这个有点麻烦。」 */
  const [request, setRequest] = useState('')
  const requestTimerRef = useRef<number | null>(null)

  const model = modelForRole(ai, 'polisher')
  const outlineReach = reachOf(plans)
  const targetWords = project ? targetWordsOf(project) : 0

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

  /* 有初稿的章才有得润色 */
  const targets = useMemo<PolishTarget[]>(
    () =>
      chapters
        .map((chapter, index) => ({ chapter, chapterNo: index + 1 }))
        .filter((item) => (item.chapter.draft ?? '').trim().length > 0)
        .map((item) => ({
          chapterNo: item.chapterNo,
          chapterId: item.chapter.id,
          title: item.chapter.title,
          draft: item.chapter.draft ?? '',
          content: item.chapter.content,
        })),
    [chapters]
  )

  /* 默认停在「第一个还没归档的」；都归档了就停在最后一章。
     ⚠️ 必须用函数式写法拿到最新章号，别读闭包里的 `chapterNo`（原因见 DraftRunner 同款注释）。 */
  useEffect(() => {
    if (targets.length === 0) return
    setChapterNo((prev) => {
      if (targets.some((item) => item.chapterNo === prev)) return prev
      const pending = targets.find((item) => !item.content.trim())
      return (pending ?? targets[targets.length - 1]).chapterNo
    })
  }, [targets])

  const current = targets.find((item) => item.chapterNo === chapterNo)
  const currentDraft = current?.draft ?? ''
  const savedContent = current?.content ?? ''
  const savedTitle = current?.title ?? ''

  /* 上次跑到一半、还没跑完的那份作业（见 shared.tsx 的 isFinished）。
     有它的时候，主按钮要写「接着写」——写「润色」的话，领导一点就把半截稿删了重来。 */
  const halfJob = Boolean(job && job.output && !isFinished(job))

  /* 不在跑也不在审的时候，框里显示的是已经归档的正文 */
  useEffect(() => {
    if (phase !== 'idle') return
    setBody(savedContent)
    setTitleText(savedTitle)
  }, [phase, chapterNo, savedContent, savedTitle])

  /* 进来先看看有没有上次跑到一半的 */
  useEffect(() => {
    if (!ready || chapterNo === 0) return
    let alive = true
    void (async () => {
      const existing = await jobs.findJob(bookId, 'polish', chapterNo)
      if (!alive || !existing) return
      /* 跑完但还没点「收下」的，回来看必须还能看见（v0.3.10 修，原因见 DetailRunner 同款注释） */
      if (existing.output && !existing.acceptedAt && isFinished(existing)) {
        const parsed = parseDraftOutput(existing.output)
        setJob(existing)
        setLive(existing.output)
        setBody(parsed.body)
        if (parsed.title) setTitleText(parsed.title)
        setPhase('review')
      } else if (existing.output && !existing.acceptedAt) {
        /* 没跑完的半截：恢复成「接着写」，绝不摆成成品让领导收下。
           这一环尤其要命——收下就直接写进正文（v0.3.11 修）。 */
        setJob(existing)
      }
    })()
    return () => {
      alive = false
    }
  }, [bookId, ready, chapterNo])

  /* ------------------------------------------------------------ 「我的要求」 */

  const requestKeyOf = (no: number) => `polish-request:${bookId}:${no}`

  /* 进这一章就把上次写的要求读回来；本章还没写过，就继承上一章的（省得每章重打一遍） */
  useEffect(() => {
    if (!ready || chapterNo === 0) return
    let alive = true
    void (async () => {
      const mine = await store.getMeta(requestKeyOf(chapterNo), '')
      if (!alive) return
      if (mine) {
        setRequest(mine)
        return
      }
      if (chapterNo > 1) {
        const prev = await store.getMeta(requestKeyOf(chapterNo - 1), '')
        if (alive && prev) setRequest(prev)
      }
    })()
    return () => {
      alive = false
    }
  }, [bookId, ready, chapterNo])

  /* 改了就存（防抖 500 毫秒）。key 在当次渲染算好，免得防抖期间切了章、存到别人头上 */
  const onRequestChange = (value: string) => {
    setRequest(value)
    const key = requestKeyOf(chapterNo)
    if (requestTimerRef.current !== null) window.clearTimeout(requestTimerRef.current)
    requestTimerRef.current = window.setTimeout(() => {
      requestTimerRef.current = null
      void store.setMeta(key, value)
    }, 500)
  }

  useEffect(
    () => () => {
      if (requestTimerRef.current !== null) window.clearTimeout(requestTimerRef.current)
    },
    []
  )

  const run = async (mode: 'fresh' | 'continue' | 'restart', fb = '') => {
    if (!project || !current || busy) return
    if (!currentDraft.trim()) {
      toast('这一章还没有初稿，先去「主笔创作」写一稿')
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
    /* 现拼提示词：领导刚写完「退回重写」的意见 / 刚改完「我的要求」，走 state 会慢一拍 */
    const built = buildPolishMessages({
      project,
      cards,
      plans,
      chapterNo,
      draft: currentDraft,
      feedback: fb,
      request,
    })
    setBusy(true)
    setError('')
    setPhase('running')
    setLive('')
    setAutoRetried(false)
    try {
      const userText = built.find((message) => message.role === 'user')?.content ?? ''
      let target = job
      if (mode === 'fresh' || !target) {
        const old = await jobs.findJob(bookId, 'polish', chapterNo)
        if (old) await jobs.deleteJob(old.id)
        target = await jobs.createJob({
          bookId,
          kind: 'polish',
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

      let finished =
        mode === 'continue' && target.output
          ? await continueJob(target, ai, built, onUpdate)
          : await runJob({ job: target, config: ai, messages: built, onUpdate })

      /* ★ 字数兜底：自动重写一次，仍不够就标红交给领导（拍板第 4 条） */
      if (
        finished.status === 'done' &&
        shortOfTarget(parseDraftOutput(finished.output).body, targetWords)
      ) {
        setAutoRetried(true)
        setLive('')
        toast('这一遍字数不够，自动重写一次')
        finished = await restartJob(finished, ai, built, onUpdate)
      }

      setLive(finished.output)
      const parsed = parseDraftOutput(finished.output)
      setBody(parsed.body)
      if (parsed.title) setTitleText(parsed.title)
      setPhase('review')
      setJob(finished)
      setError(finished.status === 'error' ? finished.error : '')
      if (finished.status === 'done') toast(`第 ${chapterNo} 章润色好了，看看行不行`)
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

  /** 归档：**这一步才写正文**。已经有正文时要问一句，别把手改的稿子冲掉 */
  const accept = async (force = false) => {
    if (!project || !current || busy) return
    if (!body.trim()) {
      toast('正文是空的，归档也没用')
      return
    }
    if (!force && savedContent.trim() && savedContent.trim() !== body.trim()) {
      setAskOverwrite(true)
      return
    }
    setBusy(true)
    try {
      if (titleText.trim() && titleText.trim() !== current.title) {
        await store.saveChapterMeta(current.chapterId, { title: titleText.trim() })
      }
      await store.saveChapterContent(current.chapterId, body.trim())
      if (job) await jobs.patchJob(job.id, { status: 'done', acceptedAt: Date.now() })
      toast(`第 ${chapterNo} 章已归档为正文`)

      const list = await loadChapters()
      await reload()

      const pending = list
        .map((chapter, index) => ({ chapter, chapterNo: index + 1 }))
        .find((item) => (item.chapter.draft ?? '').trim() && !item.chapter.content.trim())

      setPhase('idle')
      setJob(null)
      setLive('')
      setAskOverwrite(false)
      if (pending && pending.chapterNo !== chapterNo) setChapterNo(pending.chapterNo)
    } catch (caught) {
      toast('归档失败：' + errorMessage(caught))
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
    stage: 'polish',
    chapterNo,
    ready,
    busy,
    phase,
    output: phase === 'review' ? live : '',
    done: Boolean(savedContent.trim()),
    needsReview: Boolean(project?.review['polish']),
    judge: (text) => judgePolish(text, targetWords),
    start: (mode) => void run(mode),
    accept: () => accept(),
  })

  if (!ready) {
    return (
      <div className="app">
        <TopBar title="润色归档" />
        <div className="page">
          <div className="hint-box">正在读取…</div>
        </div>
      </div>
    )
  }

  const showing = phase === 'running' ? live : body
  const editable = phase !== 'running'
  const tooShort = phase === 'review' && shortOfTarget(body, targetWords)
  const dirty = phase === 'idle' && Boolean(savedContent) && body.trim() !== savedContent.trim()
  const pendingCount = targets.filter((item) => !item.content.trim()).length
  /* 「我的要求」只在「准备开跑」这一态露出来——正在跑、正在审稿时不用改它 */
  const showRequest = phase === 'idle' && Boolean(current)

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
        title={book?.title ?? '润色归档'}
        subtitle="润色归档"
      />

      <div className="page page--stack-bar">
        <AutoBanner bookId={bookId} stage="polish" chapterNo={chapterNo} busy={phase === 'running'} />
        <StageHead stage="polish" model={model} />

        {!isAiReady(ai) ? <AiNotice /> : null}

        {targets.length === 0 ? (
          <button
            type="button"
            className="notice"
            onClick={() => navigate({ name: 'stage', bookId, stage: 'draft' })}
          >
            <span className="notice__title">还没有初稿可润色</span>
            <span className="notice__sub">先去「主笔创作」把这一章写出来，这里才有活干</span>
          </button>
        ) : null}

        {error ? (
          <div className="ai-error">
            <div className="ai-error__title">跑的时候出问题了</div>
            <div className="ai-error__body">{error}</div>
          </div>
        ) : null}

        {phase === 'running' ? <RunningBar count={countChars(live)} onStop={stop} /> : null}

        {tooShort ? (
          <div className="ai-error ai-error--soft">
            <div className="ai-error__title">字数还差一点</div>
            <div className="ai-error__body">
              现在 {countChars(body)} 字，目标是约 {targetWords} 字。
              {autoRetried
                ? '已经自动重写过一次，还是不够——你可以点「接着写」让它写足，或者自己补两段，也可以先归档。'
                : '可以点「接着写」让它写足，也可以先归档。'}
            </div>
          </div>
        ) : null}

        {phase === 'running' ? (
          <pre className="ai-stream">{live || '正在等第一个字…'}</pre>
        ) : null}

        {editable && current && showing.trim() ? (
          <div className="block-card">
            <div className="block-card__head">
              <span className="block-card__title">第 {chapterNo} 章 {phase === 'review' ? '定稿' : '正文'}</span>
              <span className="block-card__tag">{countChars(showing)} 字</span>
            </div>
            <input
              className="block-card__name"
              value={titleText}
              spellCheck={false}
              placeholder={`第 ${chapterNo} 章 标题`}
              onChange={(event) => setTitleText(event.target.value)}
            />
            <AutoArea
              className="block-card__area block-card__area--prose"
              value={showing}
              readOnly={!editable}
              minHeight={420}
              onChange={setBody}
            />
          </div>
        ) : null}

        {editable && current && !showing.trim() ? (
          <div className="ai-placeholder">
            <IconSpark size={28} />
            <div className="ai-placeholder__title">第 {chapterNo} 章还没润色</div>
            <div className="ai-placeholder__hint">
              点下面的「润色第 {chapterNo} 章」，AI 会去掉 AI 味、把字数补到约 {targetWords} 字、
              再跟大纲和人物档案对一遍前后矛盾。
              <br />
              润色完点「归档为正文」，它才会进你的正式正文。
            </div>
          </div>
        ) : null}

        {!current ? (
          <div className="ai-placeholder">
            <IconSpark size={28} />
            <div className="ai-placeholder__title">还没有可润色的章</div>
            <div className="ai-placeholder__hint">
              润色是拿初稿改的。先去「主笔创作」写一稿，这里就有活干了。
            </div>
          </div>
        ) : null}

        {/* 初稿是润色的原料，摆出来方便对照 */}
        {current && phase !== 'running' ? (
          <details className="raw-box">
            <summary>看这一章的初稿（{countChars(currentDraft)} 字）</summary>
            <pre className="ai-stream">{currentDraft || '（没有初稿）'}</pre>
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
              {savedContent.trim() ? ` · 已有正文 ${countChars(savedContent)} 字` : ' · 还没归档'}
              {dirty ? ' · 改动还没保存' : ''}
            </span>
          </div>
        ) : null}

        {phase === 'idle' && targets.length > 1 ? (
          <>
            <div className="section-title">有初稿的章节</div>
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
                      {item.content.trim()
                        ? `已归档 ${countChars(item.content)} 字`
                        : `待润色 · 初稿 ${countChars(item.draft)} 字`}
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
            ? '这是润色后的定稿，可以直接改。点「归档为正文」才会写进正文——在此之前正文一个字都没动。不满意就在下面写一句，让它照着重写。'
            : phase === 'running'
              ? '正在润色。字数不够的话我会自动重写一次，还是不够就停下来告诉你。'
              : savedContent.trim()
                ? '这一章已经归档。想再改就重新润色，归档会覆盖现在的正文。'
                : pendingCount > 0
                  ? `还有 ${pendingCount} 章有初稿没归档。润色完记得点「归档为正文」。`
                  : targets.length > 0
                    ? '有初稿的章都归档了。去「连续性记忆」给这些章记一下，后面写新章才接得上。'
                    : '先去「主笔创作」写一章初稿，这里才有得润色。'}
        </div>
      </div>

      <div className={`bottom-bar${showRequest ? ' bottom-bar--stack' : ''}`}>
        {/* ★ 「我的要求」常驻在按钮上方（领导 2026-09-20 选的形态）：
            写上就按这个要求润色，不写就按默认跑。内容按「书 + 章」存着，下次进来还在。 */}
        {showRequest ? (
          <input
            className="input request-box"
            value={request}
            spellCheck={false}
            placeholder="这次润色有什么要求？（可留空）"
            onChange={(event) => onRequestChange(event.target.value)}
          />
        ) : null}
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
              disabled={busy || !body.trim()}
              onClick={() => void accept()}
            >
              {savedContent.trim() ? '覆盖归档' : '归档为正文'}
            </button>
          </>
        ) : savedContent.trim() ? (
          <>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={busy}
              onClick={() => void run('fresh')}
            >
              重新润色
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
            <IconPlay size={18} /> {halfJob ? `接着润色第 ${chapterNo} 章` : `润色第 ${chapterNo} 章`}
          </button>
        )}
      </div>

      <ConfirmModal
        open={askOverwrite}
        title={`第 ${chapterNo} 章已经有正文了`}
        desc="归档会用手上这份定稿覆盖现在的正文。如果你在写作页手改过，那些改动会没了。确定要覆盖吗？"
        confirmText="覆盖正文"
        danger
        onConfirm={() => void accept(true)}
        onClose={() => setAskOverwrite(false)}
      />
    </div>
  )
}
