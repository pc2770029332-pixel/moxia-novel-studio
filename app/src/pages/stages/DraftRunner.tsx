/** 主笔创作环节（每章一次）。按九层上下文写初稿，**初稿不进正文**。 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Modal, TopBar } from '../../components/ui'
import { IconBack, IconPlay, IconSpark, IconStop } from '../../components/icons'
import * as store from '../../lib/store'
import * as jobs from '../../lib/jobs'
import { abortJob, continueJob, runJob } from '../../lib/runner'
import { describeAiError } from '../../lib/ai'
import { isAiReady, modelForRole, useAiConfig } from '../../lib/aiConfig'
import { buildDraftMessages, draftShortfall, parseDraftOutput, targetWordsOf } from '../../lib/prompts'
import { MAX_MANUAL_REFS, resolveRefs } from '../../lib/distill/inject'
import { canInject } from '../../lib/distill/merge'
import { pinsOf, savePins } from '../../lib/distill/pins'
import { judgeDraft } from '../../lib/scheduler'
import { navigate } from '../../lib/router'
import { countChars, errorMessage } from '../../lib/text'
import { toast } from '../../lib/toast'
import {
  DISTILL_REF_KIND_LABEL,
  type AiJob,
  type Chapter,
  type DistillRef,
  type DistillRefKind,
} from '../../lib/types'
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

/* ------------------------------------------------------------ 主笔创作 */

interface DraftTarget {
  chapterNo: number
  outline: string
  title: string
  /** 已经收下的初稿 */
  draft: string
  /** 已经定稿的正文 */
  content: string
}

export function DraftRunner({ bookId }: { bookId: string }) {
  const ai = useAiConfig()
  const { book, project, cards, plans, ready, reload } = useStageData(bookId)
  const paint = useThrottledPaint()

  const [chapters, setChapters] = useState<Chapter[]>([])
  /** 章节行读回来了没（见下面那个默认选章的坑） */
  const [chaptersLoaded, setChaptersLoaded] = useState(false)
  const [chapterNo, setChapterNo] = useState(0)
  const [phase, setPhase] = useState<Phase>('idle')
  const [live, setLive] = useState('')
  const [body, setBody] = useState('')
  const [titleText, setTitleText] = useState('')
  const [writtenNo, setWrittenNo] = useState(0)
  const [job, setJob] = useState<AiJob | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  /** 参照库里「已收下」的写法参考（见下面那个 effect 的说明） */
  const [references, setReferences] = useState<DistillRef[]>([])
  /** 这一章手动挂靠了哪几条（参照条目 id）。空 = 自动匹配 */
  const [pins, setPins] = useState<string[]>([])
  /** 「自己挑」那个弹窗开着没 */
  const [pickOpen, setPickOpen] = useState(false)
  /** 弹窗里勾中的（没点保存之前不动库里那份） */
  const [pickSel, setPickSel] = useState<string[]>([])

  const model = modelForRole(ai, 'writer')
  const hasOutline = Boolean(project?.outline.trim())
  const outlineReach = reachOf(plans)

  /* 细纲定到第 N 章了，书里就该有这 N 章；没有的补出来，否则初稿没地方存 */
  const loadChapters = useCallback(async () => {
    if (outlineReach > 0) await store.ensureChapterAt(bookId, outlineReach)
    const list = await store.listChaptersInOrder(bookId)
    setChapters(list)
    setChaptersLoaded(true)
    return list
  }, [bookId, outlineReach])

  useEffect(() => {
    if (!ready) return
    void loadChapters()
  }, [ready, loadChapters])

  /**
   * 把参照库（「蒸馏」出来的写法参考）读进来。
   *
   * ★ 取的是 `listAcceptedRefs()`，**只有领导点过「收下」的条目**。
   *   墨匣的铁律是「没点收下之前什么都不算数」，蒸馏出来的东西也一样 ——
   *   没审过的条目要是偷偷进了提示词，主笔就会照着一段领导根本没见过、
   *   可能还是 AI 编的原文去写。
   *
   * ★ 这一页**不写**参照库，只读。改条目在参照库的审核页里改，
   *   所以这里读一次就够，不用订阅变化。
   */
  useEffect(() => {
    if (!ready) return
    let alive = true
    void store.listAcceptedRefs().then((list) => {
      if (alive) setReferences(list)
    })
    return () => {
      alive = false
    }
  }, [ready])

  /**
   * 把这一章的手动挂靠读回来。
   *
   * ★ 换章要重新读 —— 挂靠是**按章**存的（第 3 章挂了两条，第 4 章不该跟着变）。
   */
  useEffect(() => {
    if (!ready || chapterNo === 0) return
    let alive = true
    void pinsOf(bookId, chapterNo).then((list) => {
      if (alive) setPins(list)
    })
    return () => {
      alive = false
    }
  }, [bookId, ready, chapterNo])

  const targets = useMemo<DraftTarget[]>(
    () =>
      plans
        .filter((plan) => plan.outline.trim())
        .sort((a, b) => a.chapterNo - b.chapterNo)
        .map((plan) => {
          const chapter = chapters[plan.chapterNo - 1]
          return {
            chapterNo: plan.chapterNo,
            outline: plan.outline,
            title: chapter?.title ?? `第 ${plan.chapterNo} 章`,
            draft: chapter?.draft ?? '',
            content: chapter?.content ?? '',
          }
        }),
    [plans, chapters]
  )

  /**
   * 默认停在「第一个还没写的章」；没有就停在最后一章。
   *
   * ⚠️ 两条踩过的坑，都跟「章节行是异步读回来的」有关：
   *
   * 1. **一定要等 `chapters` 真的读回来再算。** `targets` 是从 `plans`（细纲）铺出来的，
   *    而「写没写过」看的是 `chapters` 里的 draft / content。章节还没到手时，
   *    每一章看起来都是「没写过」，第一个待办就被算成第 1 章。
   *    （第 6 步的调度器验收抓到的就是这个：一路跑卡在「主笔创作 第 1 章」不动。）
   *
   * 2. **一律用函数式写法 `setChapterNo(prev => …)`，不要在这里读闭包里的 `chapterNo`。**
   *    React 的**被动 effect 有可能推迟到下一次事件之后才冲刷**。真实发生的顺序是：
   *    ① 章节读回来了，这一轮渲染提交（此时 `chapterNo` 还是 0）；
   *    ② 领导的手指（或验收脚本）正好在这一瞬间点了第 3 章，`setChapterNo(3)` 先入队；
   *    ③ React 这才去冲刷上面那个 effect —— 它闭包里读到的是**旧值 0**，
   *       判定「选中的章不在列表里」，于是又入队一个「第一个还没写的章」；
   *    ④ 两条更新按顺序生效，后入队的那个赢 → **领导刚点的章被覆盖掉**。
   *    表现就是「点哪一章都跳到同一章去」，而且时有时无（取决于点击有没有压在这个缝里）。
   *
   *    ⚠️ 用 `useRef` 存一份「最新的章号」**修不了这个**：ref 是在渲染期间赋值的，
   *    ②里那次渲染还没发生，ref 里仍是旧值。只有函数式写法按更新队列取 `prev`，
   *    拿到的才是「已经排在前面的那次点击」的值。
   *    （v0.3.8 修。反向验证过：退回老写法跑两遍，第二遍就复现了
   *      「点了第 1 章，按钮却写着『让主笔写第 4 章』」。）
   */
  useEffect(() => {
    if (!chaptersLoaded || targets.length === 0) return
    setChapterNo((prev) => {
      if (targets.some((item) => item.chapterNo === prev)) return prev
      const pending = targets.find((item) => !item.draft.trim() && !item.content.trim())
      return (pending ?? targets[targets.length - 1]).chapterNo
    })
  }, [chaptersLoaded, targets])

  const current = targets.find((item) => item.chapterNo === chapterNo)
  const savedDraft = current?.draft ?? ''
  const currentTitle = current?.title ?? ''

  /* 上次跑到一半、还没跑完的那份作业（见 shared.tsx 的 isFinished）。
     有它的时候，主按钮要写「接着写」——写「让主笔写」的话，领导一点就把半截初稿删了重来。 */
  const halfJob = Boolean(job && job.output && !isFinished(job))

  /* 上一章的正文优先用定稿；还没定稿就用初稿，保证语气接得上 */
  const previousText = useMemo(() => {
    if (chapterNo <= 1) return ''
    const previous = chapters[chapterNo - 2]
    if (!previous) return ''
    return previous.content.trim() || previous.draft || ''
  }, [chapters, chapterNo])

  /**
   * 这一章实际会用到哪几条写法参考。
   *
   * ★ 算出来给领导看，**不是另算一份**：`run()` 里拼提示词走的是同一个
   *   `resolveRefs(…, current.outline, pins)`，两边输入一样、它又是纯函数，
   *   所以这里显示的就是真喂进去的那几条。别在这儿自己加筛选条件，
   *   不然显示的和实际用的就对不上了。
   *
   * ⚠️ 细纲在这一页是只读的（改细纲在「章节细纲」那一环），所以这一页停留期间
   *    `outline` 不会变，算一次就够，不用担心「显示过时了」。
   */
  const resolved = useMemo(
    () => resolveRefs(references, current?.outline ?? '', pins),
    [references, current?.outline, pins]
  )
  const usedRefs = resolved.refs

  /** 「自己挑」弹窗里能选的条目：已收下 + 允许进提示词（D/E 级不给选） */
  const pickable = useMemo(() => references.filter((ref) => canInject(ref)), [references])

  const openPick = () => {
    setPickSel(pins.length > 0 ? [...pins] : usedRefs.map((ref) => ref.id))
    setPickOpen(true)
  }

  const savePick = async () => {
    try {
      await savePins(bookId, chapterNo, pickSel)
      setPins([...pickSel])
      setPickOpen(false)
      toast(
        pickSel.length > 0
          ? `第 ${chapterNo} 章改成按你挑的 ${pickSel.length} 条参考`
          : `第 ${chapterNo} 章改回自动匹配`
      )
    } catch (error) {
      toast('保存失败：' + errorMessage(error))
    }
  }

  const togglePick = (id: string) => {
    setPickSel((prev) => {
      if (prev.includes(id)) return prev.filter((one) => one !== id)
      if (prev.length >= MAX_MANUAL_REFS) {
        toast(`最多挑 ${MAX_MANUAL_REFS} 条，再多主笔会被带跑`)
        return prev
      }
      return [...prev, id]
    })
  }

  /** 改回自动匹配 */
  const clearPins = async () => {
    try {
      await savePins(bookId, chapterNo, [])
      setPins([])
      toast(`第 ${chapterNo} 章改回自动匹配`)
    } catch (error) {
      toast('保存失败：' + errorMessage(error))
    }
  }

  /* 不在跑也不在审的时候，框里显示的就是已经收下的那份 */
  useEffect(() => {
    if (phase !== 'idle') return
    setBody(savedDraft)
    setTitleText(currentTitle)
    setWrittenNo(0)
  }, [phase, chapterNo, savedDraft, currentTitle])

  /* 进来先看看有没有上次跑到一半的 */
  useEffect(() => {
    if (!ready || chapterNo === 0) return
    let alive = true
    void (async () => {
      const existing = await jobs.findJob(bookId, 'draft', chapterNo)
      if (!alive || !existing) return
      /* 跑完但还没点「收下」的，回来看必须还能看见（v0.3.10 修，原因见 DetailRunner 同款注释） */
      if (existing.output && !existing.acceptedAt && isFinished(existing)) {
        const parsed = parseDraftOutput(existing.output)
        setJob(existing)
        setLive(existing.output)
        setBody(parsed.body)
        setWrittenNo(parsed.chapterNo)
        if (parsed.title) setTitleText(parsed.title)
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
    if (!project || !current || busy) return
    if (!hasOutline) {
      toast('先把全书大纲跑了，主笔才知道整本要写什么')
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
    const built = buildDraftMessages({
      project,
      cards,
      plans,
      chapterNo,
      previousText,
      feedback: fb,
      /* 参照库里挑出来的写法参考。挑不出来也没关系，`buildDraftMessages`
         收到空数组时那一段整个不出现，提示词跟以前一模一样。 */
      references,
      /* 手动挂靠的那几条。空数组 = 走自动匹配 */
      refPins: pins,
    })
    setBusy(true)
    setError('')
    setPhase('running')
    setLive('')
    try {
      const userText = built.find((message) => message.role === 'user')?.content ?? ''
      let target = job
      if (mode === 'fresh' || !target) {
        const old = await jobs.findJob(bookId, 'draft', chapterNo)
        if (old) await jobs.deleteJob(old.id)
        target = await jobs.createJob({
          bookId,
          kind: 'draft',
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
      const parsed = parseDraftOutput(finished.output)
      setBody(parsed.body)
      setWrittenNo(parsed.chapterNo)
      if (parsed.title) setTitleText(parsed.title)
      setPhase('review')
      setJob(finished)
      setError(finished.status === 'error' ? finished.error : '')
      if (finished.status === 'done') {
        setWrittenNo(parsed.chapterNo)
        toast(`第 ${chapterNo} 章初稿写好了，看看行不行`)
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

  /** 收下初稿：写进 chapter.draft，**不进正文**——正文要等「润色归档」点过头 */
  const accept = async () => {
    if (!project || !current || busy) return
    if (!body.trim()) {
      toast('正文是空的，收下也没用')
      return
    }
    setBusy(true)
    try {
      const chapter = await store.ensureChapterAt(bookId, chapterNo)
      if (!chapter) {
        toast('找不到这一章')
        return
      }
      await store.saveChapterDraft(chapter.id, body.trim(), titleText.trim())
      if (job) await jobs.patchJob(job.id, { status: 'done', acceptedAt: Date.now() })
      toast(`第 ${chapterNo} 章初稿已收下（还没进正文，要等润色归档）`)

      const list = await loadChapters()
      await reload()

      /* 收下之后自动跳到下一章还没写的 */
      const pending = plans
        .filter((plan) => plan.outline.trim())
        .sort((a, b) => a.chapterNo - b.chapterNo)
        .find((plan) => {
          const one = list[plan.chapterNo - 1]
          return !(one?.draft ?? '').trim() && !(one?.content ?? '').trim()
        })
      setPhase('idle')
      setJob(null)
      setLive('')
      if (pending && pending.chapterNo !== chapterNo) setChapterNo(pending.chapterNo)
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

  /* ⚠️ hook 必须在 `if (!ready)` 之前调用：早返回会让两轮的 hook 数量不一样，
     React 会直接报「Rendered more hooks than during the previous render」把页面整片打白。
     所以 targetWords 也一起提到前面来。 */
  const targetWords = project ? targetWordsOf(project) : 0

  /* 全自动：轮到这一章就自己跑，跑完让安全阀看一眼 */
  useAutoPilot({
    bookId,
    stage: 'draft',
    chapterNo,
    ready,
    busy,
    phase,
    output: phase === 'review' ? live : '',
    done: Boolean(savedDraft.trim()),
    needsReview: Boolean(project?.review['draft']),
    judge: (text) => judgeDraft(text, targetWords),
    start: (mode) => void run(mode),
    accept: () => accept(),
  })

  if (!ready) {
    return (
      <div className="app">
        <TopBar title="主笔创作" />
        <div className="page">
          <div className="hint-box">正在读取…</div>
        </div>
      </div>
    )
  }

  const showing = phase === 'running' ? live : body
  const editable = phase !== 'running'
  const draftChars = countChars(phase === 'review' ? body : showing)
  const shortfall = phase === 'review' ? draftShortfall(body, targetWords) : 0
  const tooShort = shortfall > targetWords * 0.1
  const wrongChapter = phase === 'review' && writtenNo > 0 && writtenNo !== chapterNo
  const dirty = phase === 'idle' && Boolean(savedDraft) && body.trim() !== savedDraft.trim()
  const pendingCount = targets.filter((item) => !item.draft.trim() && !item.content.trim()).length
  /** 有细纲但章节行还没读回来（这一刻的「待办」是不可信的，别急着显示） */
  const chaptersPending = targets.length > 0 && !chaptersLoaded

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
        title={book?.title ?? '主笔创作'}
        subtitle="主笔创作"
      />

      <div className="page">
        <AutoBanner bookId={bookId} stage="draft" chapterNo={chapterNo} busy={phase === 'running'} />
        <StageHead stage="draft" model={model} />

        {!isAiReady(ai) ? <AiNotice /> : null}

        {!hasOutline ? (
          <button
            type="button"
            className="notice"
            onClick={() => navigate({ name: 'stage', bookId, stage: 'outline' })}
          >
            <span className="notice__title">先跑全书大纲</span>
            <span className="notice__sub">主笔要照着大纲写，先去把大纲跑出来</span>
          </button>
        ) : null}

        {outlineReach === 0 ? (
          <button
            type="button"
            className="notice"
            onClick={() => navigate({ name: 'stage', bookId, stage: 'chapter-outline' })}
          >
            <span className="notice__title">先出章节细纲</span>
            <span className="notice__sub">主笔是照细纲写正文的，先去把这一批细纲跑出来</span>
          </button>
        ) : null}

        {error ? (
          <div className="ai-error">
            <div className="ai-error__title">跑的时候出问题了</div>
            <div className="ai-error__body">{error}</div>
          </div>
        ) : null}

        {/* ★ 「这一章会参考哪几段」——参照库真正兑现价值的地方，得让领导看得见。
            跑的时候不显示：那一刻屏幕上该只有正在写的字。 */}
        {current && phase !== 'running' && references.length > 0 ? (
          <>
            <details className="raw-box" open={resolved.manual}>
              <summary>
                {resolved.manual
                  ? `这一章按你指定的 ${usedRefs.length} 段写法参考`
                  : usedRefs.length > 0
                    ? `这一章会参考参照库里的 ${usedRefs.length} 段写法`
                    : '这一章不参考参照库'}
              </summary>
              {usedRefs.length > 0 ? (
                <div className="list">
                  {usedRefs.map((ref) => (
                    <div key={ref.id} className="carditem">
                      <div className="carditem__head">
                        <div className="carditem__title">{ref.title || '（没有标题）'}</div>
                        <span className="list__trail">{DISTILL_REF_KIND_LABEL[ref.kind]}</span>
                      </div>
                      {ref.craft ? <div className="carditem__body">{ref.craft}</div> : null}
                      {ref.sceneType || ref.func ? (
                        <div className="row__hint" style={{ marginTop: 6 }}>
                          {[ref.sceneType, ref.func].filter(Boolean).join(' ｜ ')}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="hint-box" style={{ padding: '4px 2px' }}>
                  {resolved.manual
                    ? '你挑的这几条现在用不上了（可能被删了、取消了收下，或者是 D 级设定 / E 级情节这类永远不进提示词的）。下面点「自己挑」重新选。'
                    : `参照库里有 ${references.length} 条写法参考，但跟这一章的细纲都对不上，这一章不参考。`}
                </div>
              )}

              {resolved.droppedPins > 0 && usedRefs.length > 0 ? (
                <div className="hint-box" style={{ padding: '4px 2px' }}>
                  你挑的里面有 {resolved.droppedPins} 条这次没用上（被删了、取消了收下、
                  或者超出了字数上限）。
                </div>
              ) : null}

              <div className="hint-box" style={{ padding: '4px 2px' }}>
                主笔只学它们的写法（节奏、用词、信息释放顺序），
                不会把里面的人物、情节、设定搬进这一章。
              </div>

              <div className="carditem__actions">
                <button
                  type="button"
                  className="btn btn--sm btn--ghost"
                  disabled={busy}
                  onClick={openPick}
                >
                  自己挑这一章参考哪几条
                </button>
                {resolved.manual ? (
                  <button
                    type="button"
                    className="btn btn--sm btn--ghost"
                    disabled={busy}
                    onClick={() => void clearPins()}
                  >
                    改回自动匹配
                  </button>
                ) : null}
              </div>
            </details>

            {/* 自动匹配挑不出来时，折叠块是空的 —— 但「自己挑」得能点到，
                所以这种情况把按钮单独摆出来 */}
            {usedRefs.length === 0 && !resolved.manual ? (
              <div className="carditem__actions" style={{ padding: '0 2px 8px' }}>
                <button
                  type="button"
                  className="btn btn--sm btn--ghost"
                  disabled={busy}
                  onClick={openPick}
                >
                  自己挑这一章参考哪几条
                </button>
              </div>
            ) : null}
          </>
        ) : null}

        {phase === 'running' ? <RunningBar count={countChars(live)} onStop={stop} /> : null}

        {wrongChapter ? (
          <div className="ai-error ai-error--soft">
            <div className="ai-error__title">章号对不上</div>
            <div className="ai-error__body">
              AI 写的是第 {writtenNo} 章，你要的是第 {chapterNo} 章。收下的话会存到第 {chapterNo} 章，
              不合适就点「重跑」。
            </div>
          </div>
        ) : null}

        {tooShort ? (
          <div className="ai-error ai-error--soft">
            <div className="ai-error__title">字数还差一点</div>
            <div className="ai-error__body">
              现在 {countChars(body)} 字，目标是约 {targetWords} 字，少了 {shortfall} 字。
              可以点「接着写」让它写足，也可以先收下，到润色那一环再补。
            </div>
          </div>
        ) : null}

        {phase === 'running' ? (
          <pre className="ai-stream">{live || '正在等第一个字…'}</pre>
        ) : null}

        {editable && current && (showing.trim() || savedDraft.trim()) ? (
          <div className="block-card">
            <div className="block-card__head">
              <span className="block-card__title">第 {chapterNo} 章 初稿</span>
              <span className="block-card__tag">{draftChars} 字</span>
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

        {editable && current && !showing.trim() && !savedDraft.trim() ? (
          phase === 'review' ? (
            <div className="ai-placeholder">
              <IconSpark size={28} />
              <div className="ai-placeholder__title">这次没认出正文</div>
              <div className="ai-placeholder__hint">
                下面能看到 AI 的原始输出。多半是格式没写对，点「重跑」再来一次就行。
              </div>
            </div>
          ) : (
            <div className="ai-placeholder">
              <IconSpark size={28} />
              <div className="ai-placeholder__title">第 {chapterNo} 章还没写</div>
              <div className="ai-placeholder__hint">
                点下面的「让主笔写第 {chapterNo} 章」，AI 会带上全书大纲、本卷规划、人物档案、
                前情提要、上一章结尾和这一章的细纲，把这一章写出来。
                {usedRefs.length > 0
                  ? `另外还会带上参照库里挑出来的 ${usedRefs.length} 段写法参考。`
                  : ''}
                <br />
                写好的只是初稿，要等「润色归档」点过头才会进正文。
              </div>
            </div>
          )
        ) : null}

        {!current ? (
          <div className="ai-placeholder">
            <IconSpark size={28} />
            <div className="ai-placeholder__title">还没有可写的章</div>
            <div className="ai-placeholder__hint">
              主笔照着细纲写。先去「章节细纲」那一环出一批细纲，这里就有活干了。
            </div>
          </div>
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
              {current.content.trim()
                ? ' · 已经定稿'
                : savedDraft.trim()
                  ? ` · 已有初稿 ${countChars(savedDraft)} 字`
                  : ' · 还没写'}
              {dirty ? ' · 改动还没保存' : ''}
            </span>
          </div>
        ) : null}

        {phase === 'idle' && targets.length > 1 ? (
          <>
            <div className="section-title">有细纲的章节</div>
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
                        ? '已定稿'
                        : item.draft.trim()
                          ? `有初稿 ${countChars(item.draft)} 字`
                          : '还没写'}
                      {' · '}
                      {countChars(item.outline)} 字细纲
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
            ? '初稿在框里，可以直接改。点「收下这章初稿」才会存下来——存的是初稿，不会动正文。不满意就在下面写一句哪里要改，让它照着重写。'
            : phase === 'running'
              ? '正在写。一章一次跑，断了已经写好的部分会留着，可以接着写。'
              : pendingCount > 0
                ? `还有 ${pendingCount} 章有细纲但没写。每章跑一次，写完记得收下。`
                : targets.length > 0
                  ? '有细纲的章都写过了。想要下一批，去「章节细纲」再出一批。'
                  : '先去「章节细纲」出一批细纲，主笔才有依据。'}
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
              disabled={busy || !body.trim()}
              onClick={() => void accept()}
            >
              收下这章初稿
            </button>
          </>
        ) : savedDraft.trim() ? (
          <>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={busy}
              onClick={() => void run('fresh')}
            >
              重写这一章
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
            disabled={busy || !current || !hasOutline}
            onClick={() => void run(halfJob ? 'continue' : 'fresh')}
          >
            {/* 章节还没读回来时 chapterNo 是 0，别让按钮写「第 0 章」。
                区分「还没读完」和「真没得写」，不然没有细纲时会一直说正在读取。 */}
            <IconPlay size={18} />{' '}
            {chaptersPending
              ? '正在读取…'
              : current
                ? halfJob
                  ? `接着写第 ${chapterNo} 章`
                  : `让主笔写第 ${chapterNo} 章`
                : '还没有可写的章'}
          </button>
        )}
      </div>

      {/* -------------------------------------------- 手动挂靠：自己挑参考 */}
      <Modal
        open={pickOpen}
        title={`第 ${chapterNo} 章参考哪几条`}
        desc={`挑好了这一章就只看这几条（最多 ${MAX_MANUAL_REFS} 条），不再自动匹配。一条都不挑就是改回自动。`}
        onClose={() => setPickOpen(false)}
      >
        <div className="hint-box">
          这里只列<b>能进提示词</b>的条目 —— D 级（世界观设定）和 E 级（情节节点）
          是别人的设定和情节，收下了也不会给主笔看，所以不在列表里。
          <br />
          挑不出来也没关系：不挑就是自动匹配，让程序按这一章的细纲找。
        </div>

        {pickable.length === 0 ? (
          <div className="hint-box">
            参照库里还没有能用的写法参考。先去「参照库」里把条目收下几条。
          </div>
        ) : (
          (
            ['scene', 'causal', 'character', 'structure'] as DistillRefKind[]
          ).map((group) => {
            const items = pickable.filter((ref) => ref.kind === group)
            if (items.length === 0) return null
            return (
              <div key={group}>
                <div className="section-title">
                  {DISTILL_REF_KIND_LABEL[group]}（{items.length}）
                </div>
                <div className="list">
                  {items.map((ref) => {
                    const on = pickSel.includes(ref.id)
                    return (
                      <button
                        key={ref.id}
                        type="button"
                        className="list__item"
                        onClick={() => togglePick(ref.id)}
                      >
                        <div className="list__main">
                          <div className="list__title">{ref.title || '（没有标题）'}</div>
                          <div className="list__sub">
                            {ref.craft || ref.body.slice(0, 40)}
                          </div>
                        </div>
                        <span className="list__trail">{on ? '✓ 选了' : '选'}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )
          })
        )}

        <div className="modal__actions">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => setPickOpen(false)}
          >
            不改了
          </button>
          <button
            type="button"
            className="btn btn--ghost"
            disabled={pickSel.length === 0}
            onClick={() => setPickSel([])}
          >
            清空
          </button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => void savePick()}
          >
            就用这 {pickSel.length} 条
          </button>
        </div>
      </Modal>
    </div>
  )
}
