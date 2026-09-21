/**
 * 参照库审核页 —— 领导在这儿决定「哪些条目真的能用」。
 *
 * ★ 四条必须让他在界面上看明白的事：
 *
 * 1. **抽出来的都是候选，点「收下」才算数。** 跟正文流程一个规矩：
 *    没点收下之前，什么都不落进正式参照库，主笔也拿不到。
 *
 * 2. **A/B/C 能进提示词，D/E 不能。** 世界观（D）是别人的设定、情节节点（E）是别人的情节，
 *    照搬就是抄。它们仍然收进来，是给领导**自己看着参考**用的，不是给 AI 用的。
 *    这一条必须写在明面上，不能让他以为「收下了 AI 就会用」。
 *
 * 3. **点条目能回原文，而且引用句要**高亮**出来。** 每条都带着「从哪一块、哪句话来的」，
 *    点开就能核对 —— 这是「AI 有没有编」这件事唯一能让领导自己验证的地方。
 *    只把引用句抄出来给他看是不够的：引用本身也可能是错的，
 *    必须让他在**原文里**看见那句话在哪儿。
 *
 * 4. **他亲手改过的条目要能看出来，而且不会被重建冲掉。**
 *    AI 抽的东西总有不称心的地方（标题起得不对、场面类型标错了、
 *    「值得学什么」写得太空）。能改，他才愿意把这一套用起来。
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { ConfirmModal, Modal, TopBar } from '../../components/ui'
import { IconBack, IconCheck } from '../../components/icons'
import * as store from '../../lib/store'
import type { AliasCandidate, DistillJob, DistillRef, DistillRefKind } from '../../lib/types'
import {
  BORROW_LEVELS,
  BORROW_OF_KIND,
  DISTILL_REF_KIND_LABEL,
  NARRATIVE_FUNCS,
  SCENE_TYPES,
} from '../../lib/types'
import { goBack, navigate } from '../../lib/router'
import { toast } from '../../lib/toast'
import { canInject, mergeRefsByAlias, unmergeAlias } from '../../lib/distill/merge'
import { locateRange } from '../../lib/distill/extract'

/** 标签页顺序：把「场景范文」放第一位 —— 它是这个功能最值钱的一类 */
const KIND_ORDER: DistillRefKind[] = [
  'scene',
  'causal',
  'character',
  'structure',
  'world',
  'event',
]

/** 这一类的可借用度，用一句话说清「能不能给 AI 看」 */
function borrowNote(kind: DistillRefKind): string {
  const info = BORROW_LEVELS.find((item) => item.level === BORROW_OF_KIND[kind])
  if (!info) return ''
  return `${info.level} 级 · ${info.label} —— ${info.what}`
}

/** 高亮时前后各留多少字 */
const CONTEXT_CHARS = 180

/**
 * 把引用句在原文里高亮出来。
 *
 * ★ 三种情况必须分开说，不能都显示成「看不了」：
 *   · 原文块还在、引用定位到了 → 高亮
 *   · 原文块还在、但定位不到 → 把引用照抄出来，并说明「没对上」
 *   · 原文块被清掉了（跑批页有个「清掉原文块」的按钮）→ 明说清掉了
 * 混在一起的话，领导分不清是「AI 编的」还是「他自己把原文删了」。
 */
function QuoteView({ text, quote }: { text: string; quote: string }) {
  if (!text.trim()) {
    return (
      <div className="hint-box">
        这一块的原文已经不在了（在跑批页点过「清掉原文块」）。
        <br />
        下面这条是当时抄下来的引用，还能看，只是没法在原文里对位置了。
      </div>
    )
  }

  const range = locateRange(text, quote)
  if (!range) {
    return (
      <>
        <div className="hint-box">
          这条引用在原文块里没找到位置 —— 多半是模型抄的时候改动了字词。
          内容对不对，请您自己看一眼。
        </div>
        <div className="carditem__body">{quote}</div>
      </>
    )
  }

  const before = text.slice(Math.max(0, range.start - CONTEXT_CHARS), range.start)
  const hit = text.slice(range.start, range.end)
  const after = text.slice(range.end, range.end + CONTEXT_CHARS)

  return (
    <>
      <div className="quotebox">
        {range.start > CONTEXT_CHARS ? '…' : ''}
        {before}
        <mark className="quotebox__hit">{hit}</mark>
        {after}
        {range.end + CONTEXT_CHARS < text.length ? '…' : ''}
      </div>
      <div className="row__hint" style={{ marginTop: 6 }}>
        黄色那句就是这条参照的出处（原文块里第 {range.start + 1} 个字开始）。
      </div>
    </>
  )
}

export function DistillReview({ distillId }: { distillId: string }) {
  const [job, setJob] = useState<DistillJob | null>(null)
  const [refs, setRefs] = useState<DistillRef[]>([])
  const [aliases, setAliases] = useState<AliasCandidate[]>([])
  const [ready, setReady] = useState(false)
  const [missing, setMissing] = useState(false)

  const [kind, setKind] = useState<DistillRefKind>('scene')
  const [sceneType, setSceneType] = useState('')
  const [func, setFunc] = useState('')
  const [detail, setDetail] = useState<DistillRef | null>(null)
  const [busy, setBusy] = useState(false)
  /** 正在改的那一条（null = 没在改） */
  const [editing, setEditing] = useState<DistillRef | null>(null)
  const [form, setForm] = useState({ title: '', situation: '', craft: '', body: '' })
  const [editingType, setEditingType] = useState({ sceneType: '', func: '' })
  /** 要拆开的那一组 */
  const [unmerging, setUnmerging] = useState<AliasCandidate | null>(null)
  /** 条目详情里要看的原文块正文（按块号缓存） */
  const [chunkTexts, setChunkTexts] = useState<Record<number, string>>({})

  const reload = useCallback(async () => {
    try {
      const [nextJob, nextRefs, nextAliases] = await Promise.all([
        store.getDistill(distillId),
        store.listDistillRefs(distillId),
        store.listAliasCandidates(distillId),
      ])
      if (!nextJob) {
        setMissing(true)
        return
      }
      setJob(nextJob)
      setRefs(nextRefs)
      setAliases(nextAliases)
    } catch (error) {
      toast('读取参照库失败：' + (error instanceof Error ? error.message : String(error)))
    } finally {
      setReady(true)
    }
  }, [distillId])

  useEffect(() => {
    void reload()
  }, [reload])

  /**
   * 被别名归并吸收掉的条目**不进这个列表**。
   * 它们还在库里（为的是能拆开还原），但已经在「合并历史」里以另一种形式出现了，
   * 再列一遍会让人以为库里有两条一样的人物。
   */
  const live = useMemo(() => refs.filter((ref) => !ref.absorbedInto), [refs])

  const pending = useMemo(() => aliases.filter((item) => item.decision === 'pending'), [aliases])
  const merged = useMemo(
    () => aliases.filter((item) => item.decision === 'accepted' && item.mergedRefId),
    [aliases]
  )

  const countOf = useCallback(
    (target: DistillRefKind) => live.filter((ref) => ref.kind === target).length,
    [live]
  )

  /* 筛选出来的条目（当前标签页 + 两条轴） */
  const visible = useMemo(
    () =>
      live.filter((ref) => {
        if (ref.kind !== kind) return false
        if (kind !== 'scene') return true
        if (sceneType && ref.sceneType !== sceneType) return false
        if (func && ref.func !== func) return false
        return true
      }),
    [live, kind, sceneType, func]
  )

  /*
   * 两条轴的候选值。
   * ⚠️ **以库里实际出现的值为准，不能只列预设表** —— 模型有时会自创一个类型名
   * （提示词里给了闭集也拦不住偶尔的发挥）。只列预设表的话，那些条目就**筛不出来也看不见**，
   * 领导会以为它们丢了。
   */
  const sceneTypes = useMemo(() => {
    const used = new Set(live.filter((r) => r.kind === 'scene').map((r) => r.sceneType).filter(Boolean))
    const ordered = SCENE_TYPES.map((item) => item.name).filter((name) => used.has(name))
    const extra = Array.from(used).filter((name) => !ordered.includes(name))
    return [...ordered, ...extra]
  }, [live])

  const funcs = useMemo(() => {
    const used = new Set(live.filter((r) => r.kind === 'scene').map((r) => r.func).filter(Boolean))
    const ordered = NARRATIVE_FUNCS.map((item) => item.name).filter((name) => used.has(name))
    const extra = Array.from(used).filter((name) => !ordered.includes(name))
    return [...ordered, ...extra]
  }, [live])

  const acceptedCount = live.filter((ref) => ref.acceptedAt).length
  const acceptedVisible = visible.filter((ref) => ref.acceptedAt).length
  const editedCount = live.filter((ref) => ref.editedAt).length

  /* 详情打开时把那几块原文读回来（读完才知道能不能高亮） */
  useEffect(() => {
    if (!detail) {
      setChunkTexts({})
      return undefined
    }
    let alive = true
    void (async () => {
      const map: Record<number, string> = {}
      for (const source of detail.sources) {
        const chunk = await store.getDistillChunk(detail.distillId, source.chunkIdx)
        map[source.chunkIdx] = chunk?.text ?? ''
      }
      if (alive) setChunkTexts(map)
    })()
    return () => {
      alive = false
    }
  }, [detail])

  const accept = async (targets: DistillRef[]) => {
    if (targets.length === 0) return
    setBusy(true)
    try {
      const now = Date.now()
      const updated = targets.map((ref) => ({ ...ref, acceptedAt: now, updatedAt: now }))
      await store.saveDistillRefs(updated)
      toast(`收下 ${updated.length} 条`)
      await reload()
      setDetail(null)
    } finally {
      setBusy(false)
    }
  }

  const unaccept = async (targets: DistillRef[]) => {
    setBusy(true)
    try {
      const updated = targets.map((ref) => {
        const next = { ...ref, updatedAt: Date.now() }
        delete next.acceptedAt
        return next
      })
      await store.saveDistillRefs(updated)
      await reload()
      setDetail(null)
    } finally {
      setBusy(false)
    }
  }

  const decideAlias = async (candidate: AliasCandidate, accepted: boolean) => {
    setBusy(true)
    try {
      if (!accepted) {
        await store.saveAliasCandidate({
          ...candidate,
          decision: 'rejected',
          decidedAt: Date.now(),
        })
      } else {
        const mergedResult = mergeRefsByAlias(live, candidate.names)
        if (mergedResult) {
          await store.saveDistillRef(mergedResult.merged)
          /* ★ 被并掉的条目**打标记留在库里**，不是删掉 —— 后悔了还能拆开 */
          await store.saveDistillRefs(
            mergedResult.absorbed.map((ref) => ({
              ...ref,
              absorbedInto: mergedResult.merged.id,
              updatedAt: Date.now(),
            }))
          )
          toast(`已把 ${candidate.names.join('、')} 并成一条（在下面能拆开）`)
        } else {
          toast('这几条已经不在库里了，或者已经并过了')
        }
        await store.saveAliasCandidate({
          ...candidate,
          decision: 'accepted',
          mergedRefId: mergedResult?.merged.id,
          decidedAt: Date.now(),
        })
      }
      await reload()
    } catch (error) {
      toast('处理失败：' + (error instanceof Error ? error.message : String(error)))
    } finally {
      setBusy(false)
    }
  }

  const doUnmerge = async (candidate: AliasCandidate) => {
    if (!candidate.mergedRefId) return
    setBusy(true)
    try {
      const restored = unmergeAlias(refs, candidate.mergedRefId)
      await store.deleteDistillRef(candidate.mergedRefId)
      await store.saveDistillRefs(restored.filter((ref) => ref.id !== candidate.mergedRefId))
      await store.saveAliasCandidate({
        ...candidate,
        decision: 'rejected',
        mergedRefId: undefined,
        decidedAt: Date.now(),
      })
      toast('拆开了，原来的几条都还回来了')
      setUnmerging(null)
      await reload()
    } catch (error) {
      toast('拆开失败：' + (error instanceof Error ? error.message : String(error)))
    } finally {
      setBusy(false)
    }
  }

  const startEdit = (ref: DistillRef) => {
    setEditing(ref)
    setForm({
      title: ref.title,
      situation: ref.situation,
      craft: ref.craft,
      body: ref.body,
    })
    setEditingType({ sceneType: ref.sceneType, func: ref.func })
  }

  const saveEdit = async () => {
    if (!editing) return
    if (!form.title.trim()) {
      toast('标题不能是空的')
      return
    }
    setBusy(true)
    try {
      const now = Date.now()
      await store.saveDistillRef({
        ...editing,
        title: form.title.trim(),
        situation: form.situation.trim(),
        craft: form.craft.trim(),
        body: form.body,
        sceneType: editingType.sceneType,
        func: editingType.func,
        editedAt: now,
        updatedAt: now,
      })
      toast('改好了。以后「重新整理」也会保留你改的这一版')
      setEditing(null)
      await reload()
    } catch (error) {
      toast('保存失败：' + (error instanceof Error ? error.message : String(error)))
    } finally {
      setBusy(false)
    }
  }

  /** 改回 AI 抽出来的那一版（把「我改过」这个标记去掉） */
  const clearEdit = async (ref: DistillRef) => {
    setBusy(true)
    try {
      const next = { ...ref, updatedAt: Date.now() }
      delete next.editedAt
      await store.saveDistillRef(next)
      toast('标记去掉了。下次「重新整理」这条会被新抽的候选替换')
      setEditing(null)
      await reload()
    } finally {
      setBusy(false)
    }
  }

  if (missing) {
    return (
      <div className="app">
        <TopBar
          title="参照库"
          left={
            <button
              type="button"
              className="iconbtn"
              aria-label="返回"
              onClick={() => navigate({ name: 'library' })}
            >
              <IconBack size={20} />
            </button>
          }
        />
        <div className="page">
          <div className="hint-box">这个参照库已经不在了，可能被删掉了。</div>
        </div>
      </div>
    )
  }

  return (
    <div className="app">
      <TopBar
        title={job?.sourceTitle ?? '参照库'}
        subtitle={`已收下 ${acceptedCount} / 共 ${live.length} 条`}
        left={
          <button
            type="button"
            className="iconbtn"
            aria-label="返回"
            onClick={() => goBack({ name: 'library' })}
          >
            <IconBack size={20} />
          </button>
        }
      />

      <div className="page">
        {!ready ? (
          <div className="hint-box">正在打开…</div>
        ) : live.length === 0 ? (
          <div className="hint-box">
            还没整理出参照条目。回上一页把跑批跑完，条目会在这里出现。
          </div>
        ) : (
          <>
            <div className="hint-box" style={{ paddingTop: 4 }}>
              这些都是<b>候选</b>，点「收下」才算数 —— 没收下的不会给主笔看。
              <br />
              每一条都带着「从原文哪儿来的」，点开能核对，出处会在原文里高亮出来。核对过再收，最稳。
              <br />
              觉得哪条写得不称心，点「改这条」自己改 —— 改过的会打上标记，
              以后重新整理也不会被冲掉。
              {editedCount > 0 ? `（你已经改过 ${editedCount} 条）` : ''}
            </div>

            {pending.length > 0 ? (
              <>
                <div className="section-title">要你确认的名字（{pending.length} 组）</div>
                {pending.map((candidate) => (
                  <div key={candidate.id} className="carditem">
                    <div className="carditem__head">
                      <div className="carditem__title">{candidate.names.join(' ＝ ')}</div>
                      <span className="list__trail">
                        {candidate.confidence === 'high' ? '比较像' : '可能'}
                      </span>
                    </div>
                    <div className="carditem__body" style={{ WebkitLineClamp: 2 }}>
                      判断依据：{candidate.reason}
                    </div>
                    <div className="carditem__actions">
                      <button
                        type="button"
                        className="btn btn--sm btn--primary"
                        disabled={busy}
                        onClick={() => void decideAlias(candidate, true)}
                      >
                        是同一个人
                      </button>
                      <button
                        type="button"
                        className="btn btn--sm btn--ghost"
                        disabled={busy}
                        onClick={() => void decideAlias(candidate, false)}
                      >
                        不是
                      </button>
                    </div>
                    <div className="row__hint" style={{ marginTop: 8 }}>
                      点「是同一个人」会把他们的性格、事迹、出处并成一条。
                      并错了也不要紧 —— 下面「已经合并的」那里能一键拆开。
                      拿不准就别并 —— 并错了比不并糟得多。
                    </div>
                  </div>
                ))}
              </>
            ) : null}

            {merged.length > 0 ? (
              <>
                <div className="section-title">已经合并的（{merged.length} 组，可以拆开）</div>
                {merged.map((candidate) => {
                  const kept = refs.find((ref) => ref.id === candidate.mergedRefId)
                  return (
                    <div key={candidate.id} className="carditem">
                      <div className="carditem__head">
                        <div className="carditem__title">{candidate.names.join(' ＝ ')}</div>
                        <span className="list__trail">
                          {candidate.decidedAt
                            ? new Date(candidate.decidedAt).toLocaleDateString()
                            : ''}
                        </span>
                      </div>
                      <div className="carditem__body" style={{ WebkitLineClamp: 2 }}>
                        合成了这一条：{kept?.title ?? '（那条已经不在了）'}
                        {kept?.alias.length ? `\n书里还叫过：${kept.alias.join('、')}` : ''}
                      </div>
                      <div className="carditem__actions">
                        <button
                          type="button"
                          className="btn btn--sm btn--ghost"
                          disabled={busy || !kept}
                          onClick={() => setUnmerging(candidate)}
                        >
                          拆开
                        </button>
                      </div>
                    </div>
                  )
                })}
              </>
            ) : null}

            {/*
              六类标签在 390px 宽的屏幕上排不下（每个只剩 60 多像素）。
              所以改成**横向滚动**，不换行 —— 换行会把每行挤成两三个字，更难认。
            */}
            <div className="tabs" style={{ overflowX: 'auto', flexWrap: 'nowrap', marginTop: 16 }}>
              {KIND_ORDER.filter((key) => countOf(key) > 0).map((key) => (
                <button
                  key={key}
                  type="button"
                  className={'tab' + (kind === key ? ' tab--active' : '')}
                  style={{ flex: '0 0 auto', padding: '0 14px', whiteSpace: 'nowrap' }}
                  onClick={() => {
                    setKind(key)
                    setSceneType('')
                    setFunc('')
                  }}
                >
                  {DISTILL_REF_KIND_LABEL[key]} {countOf(key)}
                </button>
              ))}
            </div>

            <div className="hint-box" style={{ padding: '0 2px 10px' }}>
              {borrowNote(kind)}
              {BORROW_OF_KIND[kind] === 'D' || BORROW_OF_KIND[kind] === 'E' ? (
                <>
                  <br />
                  <b>这一类收下了也不会进主笔的提示词</b>，只是存着给你自己翻。
                </>
              ) : null}
            </div>

            {kind === 'scene' ? (
              <>
                <div className="section-title">按场面类型筛</div>
                <div className="chips">
                  <button
                    type="button"
                    className={'chip' + (sceneType === '' ? ' chip--active' : '')}
                    onClick={() => setSceneType('')}
                  >
                    全部
                  </button>
                  {sceneTypes.map((name) => (
                    <button
                      key={name}
                      type="button"
                      className={'chip' + (sceneType === name ? ' chip--active' : '')}
                      onClick={() => setSceneType(name)}
                    >
                      {name}
                    </button>
                  ))}
                </div>

                <div className="section-title">按它在故事里的作用筛</div>
                <div className="chips">
                  <button
                    type="button"
                    className={'chip' + (func === '' ? ' chip--active' : '')}
                    onClick={() => setFunc('')}
                  >
                    全部
                  </button>
                  {funcs.map((name) => (
                    <button
                      key={name}
                      type="button"
                      className={'chip' + (func === name ? ' chip--active' : '')}
                      onClick={() => setFunc(name)}
                    >
                      {name}
                    </button>
                  ))}
                </div>
              </>
            ) : null}

            <div className="section-title">
              筛出来 {visible.length} 条
              {acceptedVisible > 0 ? `（已收下 ${acceptedVisible} 条）` : ''}
            </div>

            {visible.length === 0 ? (
              <div className="hint-box">这一类里没有符合筛选条件的条目。</div>
            ) : (
              visible.map((ref) => (
                <div key={ref.id} className="carditem">
                  <div className="carditem__head">
                    <div className="carditem__title">{ref.title}</div>
                    <span
                      className="list__trail"
                      style={{ color: canInject(ref) ? 'var(--accent)' : 'var(--text-3)' }}
                    >
                      {ref.acceptedAt ? '已收下 · ' : ''}
                      {ref.editedAt ? '你改过 · ' : ''}
                      {ref.borrow} 级
                    </span>
                  </div>

                  {ref.situation ? (
                    <div className="row__hint" style={{ marginTop: 4 }}>
                      {ref.situation}
                    </div>
                  ) : null}

                  <div className="carditem__body">{ref.body}</div>

                  {ref.craft ? (
                    <div
                      className="row__hint"
                      style={{ marginTop: 8, color: 'var(--text-2)' }}
                    >
                      值得学：{ref.craft}
                    </div>
                  ) : null}

                  <div className="carditem__actions">
                    {ref.acceptedAt ? (
                      <button
                        type="button"
                        className="btn btn--sm btn--ghost"
                        disabled={busy}
                        onClick={() => void unaccept([ref])}
                      >
                        取消收下
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn--sm btn--primary"
                        disabled={busy}
                        onClick={() => void accept([ref])}
                      >
                        收下
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn--sm btn--ghost"
                      onClick={() => setDetail(ref)}
                    >
                      看原文出处
                    </button>
                    <button
                      type="button"
                      className="btn btn--sm btn--ghost"
                      onClick={() => startEdit(ref)}
                    >
                      改这条
                    </button>
                  </div>
                </div>
              ))
            )}
          </>
        )}
      </div>

      {live.length > 0 ? (
        <div className="bottom-bar">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => navigate({ name: 'distill-run', distillId })}
          >
            跑批进度
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy || visible.length === 0 || acceptedVisible === visible.length}
            onClick={() => void accept(visible.filter((ref) => !ref.acceptedAt))}
          >
            <IconCheck size={18} />
            这一批全收下（{visible.filter((ref) => !ref.acceptedAt).length}）
          </button>
        </div>
      ) : null}

      {/* ------------------------------------------------ 看原文出处（带高亮） */}
      <Modal
        open={detail !== null}
        title={detail?.title ?? ''}
        desc={
          detail
            ? `${DISTILL_REF_KIND_LABEL[detail.kind]} · ${borrowNote(detail.kind)}`
            : ''
        }
        onClose={() => setDetail(null)}
      >
        {detail ? (
          <>
            {detail.editedAt ? (
              <div className="hint-box">这一条是你亲手改过的，重新整理参照库时会保留你改的版本。</div>
            ) : null}

            {detail.situation ? (
              <div className="row__hint" style={{ marginBottom: 8 }}>
                {detail.situation}
              </div>
            ) : null}

            <div className="raw-box">
              <textarea
                className="textarea"
                readOnly
                value={detail.body}
                style={{ minHeight: 160 }}
              />
            </div>

            {detail.craft ? (
              <div className="notice">
                <div className="notice__title">值得学什么</div>
                <div className="notice__body">{detail.craft}</div>
              </div>
            ) : null}

            {detail.kind === 'scene' && !detail.craft.trim() ? (
              <div className="hint-box">
                ⚠️ 这条没写「值得学什么」，所以<b>不会</b>进主笔的提示词 ——
                光丢一段别人的原文过去，主笔会照着抄情节。
              </div>
            ) : null}

            <div className="section-title">原文出处（{detail.sources.length} 处）</div>
            {detail.sources.length === 0 ? (
              <div className="hint-box">
                这条是从整本书的情节里提炼出来的结构，没有单一句原文出处。
              </div>
            ) : (
              detail.sources.map((source, index) => (
                <div key={`${source.chunkIdx}-${index}`} className="carditem">
                  <div className="carditem__head">
                    <div className="carditem__title">第 {source.chunkIdx} 块</div>
                    <span className="list__trail">{source.marker}</span>
                  </div>
                  <QuoteView
                    text={chunkTexts[source.chunkIdx] ?? ''}
                    quote={source.quote}
                  />
                </div>
              ))
            )}

            {detail.mergedFrom.length > 0 ? (
              <div className="hint-box">
                这条是并出来的，原来有：{detail.mergedFrom.join('、')}
              </div>
            ) : null}

            {detail.alias.length > 0 ? (
              <div className="hint-box">书里还叫过：{detail.alias.join('、')}</div>
            ) : null}

            <div className="modal__actions">
              <button type="button" className="btn btn--ghost" onClick={() => setDetail(null)}>
                关上
              </button>
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => {
                  const target = detail
                  setDetail(null)
                  startEdit(target)
                }}
              >
                改这条
              </button>
              {detail.acceptedAt ? (
                <button
                  type="button"
                  className="btn btn--ghost"
                  disabled={busy}
                  onClick={() => void unaccept([detail])}
                >
                  取消收下
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={busy}
                  onClick={() => void accept([detail])}
                >
                  收下
                </button>
              )}
            </div>
          </>
        ) : null}
      </Modal>

      {/* ------------------------------------------------------------ 改条目 */}
      <Modal
        open={editing !== null}
        title="改这一条"
        desc="改完会打上「你改过」的标记，以后重新整理参照库时不会被冲掉。"
        onClose={() => setEditing(null)}
      >
        {editing ? (
          <>
            <div className="section-title">标题（列表里显示这个）</div>
            <input
              className="input"
              value={form.title}
              spellCheck={false}
              onChange={(event) => setForm((prev) => ({ ...prev, title: event.target.value }))}
            />

            <div className="section-title">这条讲的是什么</div>
            <textarea
              className="textarea"
              value={form.situation}
              style={{ minHeight: 70 }}
              onChange={(event) => setForm((prev) => ({ ...prev, situation: event.target.value }))}
            />

            {editing.kind === 'scene' ? (
              <>
                <div className="section-title">场面类型（主笔按它来找这一条）</div>
                <div className="chips">
                  <button
                    type="button"
                    className={'chip' + (editingType.sceneType === '' ? ' chip--active' : '')}
                    onClick={() => setEditingType((prev) => ({ ...prev, sceneType: '' }))}
                  >
                    不指定
                  </button>
                  {Array.from(
                    new Set([
                      ...SCENE_TYPES.map((item) => item.name),
                      ...(editingType.sceneType ? [editingType.sceneType] : []),
                    ])
                  ).map((name) => (
                    <button
                      key={name}
                      type="button"
                      className={'chip' + (editingType.sceneType === name ? ' chip--active' : '')}
                      onClick={() => setEditingType((prev) => ({ ...prev, sceneType: name }))}
                    >
                      {name}
                    </button>
                  ))}
                </div>

                <div className="section-title">在故事里的作用</div>
                <div className="chips">
                  <button
                    type="button"
                    className={'chip' + (editingType.func === '' ? ' chip--active' : '')}
                    onClick={() => setEditingType((prev) => ({ ...prev, func: '' }))}
                  >
                    不指定
                  </button>
                  {Array.from(
                    new Set([
                      ...NARRATIVE_FUNCS.map((item) => item.name),
                      ...(editingType.func ? [editingType.func] : []),
                    ])
                  ).map((name) => (
                    <button
                      key={name}
                      type="button"
                      className={'chip' + (editingType.func === name ? ' chip--active' : '')}
                      onClick={() => setEditingType((prev) => ({ ...prev, func: name }))}
                    >
                      {name}
                    </button>
                  ))}
                </div>
              </>
            ) : null}

            <div className="section-title">
              {editing.kind === 'scene' ? '原文片段' : '正文'}
            </div>
            <textarea
              className="textarea"
              value={form.body}
              style={{ minHeight: 140 }}
              onChange={(event) => setForm((prev) => ({ ...prev, body: event.target.value }))}
            />

            <div className="section-title">值得学什么</div>
            <textarea
              className="textarea"
              value={form.craft}
              style={{ minHeight: 80 }}
              onChange={(event) => setForm((prev) => ({ ...prev, craft: event.target.value }))}
            />
            {editing.kind === 'scene' && !form.craft.trim() ? (
              <div className="hint-box">
                ⚠️ 空着的话这条就<b>不会</b>进主笔的提示词 —— 场景范文必须有「值得学什么」。
              </div>
            ) : null}

            <div className="modal__actions">
              <button
                type="button"
                className="btn btn--ghost"
                disabled={busy}
                onClick={() => setEditing(null)}
              >
                不改了
              </button>
              {editing.editedAt ? (
                <button
                  type="button"
                  className="btn btn--ghost"
                  disabled={busy}
                  onClick={() => void clearEdit(editing)}
                >
                  去掉「我改过」标记
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy}
                onClick={() => void saveEdit()}
              >
                保存
              </button>
            </div>
          </>
        ) : null}
      </Modal>

      {/* ------------------------------------------------------------ 拆开 */}
      <ConfirmModal
        open={unmerging !== null}
        title={unmerging ? `把 ${unmerging.names.join('、')} 拆开？` : ''}
        desc="合起来的那一条会去掉，原来几条各自恢复成独立条目。它们的内容一直在库里，没丢。"
        confirmText="拆开"
        onConfirm={() => {
          if (unmerging) void doUnmerge(unmerging)
        }}
        onClose={() => setUnmerging(null)}
      />
    </div>
  )
}
