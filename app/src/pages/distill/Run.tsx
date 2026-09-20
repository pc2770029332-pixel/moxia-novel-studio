/**
 * 跑批进度页。
 *
 * ★ 两条设计要点：
 *
 * 1. **页面只是「看」跑批，不拥有它。** 真正的跑批状态在 `lib/distill/run.ts`
 *    的模块级会话里 + 数据库里。所以领导中途去别的页面、甚至退到后台，
 *    跑批都不会断；重新进来还能看到进度。这一页只是每秒读一次数据库。
 *
 * 2. **不申请「屏幕常亮」。** 写正文时要盯着看，常亮是对的；蒸馏要跑几十分钟，
 *    一直亮着屏幕纯属费电。这里只申请**前台服务**（切后台/锁屏也接着跑），
 *    进度看通知栏就行。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { ConfirmModal, TopBar } from '../../components/ui'
import { IconBack, IconPlay, IconStop } from '../../components/icons'
import * as store from '../../lib/store'
import type { DistillJob } from '../../lib/types'
import { DISTILL_DEPTH_LABEL, DISTILL_STATUS_LABEL } from '../../lib/types'
import { errorMessage, formatCount } from '../../lib/text'
import { goBack, navigate } from '../../lib/router'
import { toast } from '../../lib/toast'
import { endpointForRole, isAiReady, missingAiField, modelForRole, useAiConfig } from '../../lib/aiConfig'
import { holdForegroundService, setForegroundText, setForegroundTitle } from '../../lib/foregroundService'
import {
  DISTILL_TITLE,
  canContinue,
  distillNotes,
  isDistillRunning,
  progressPercent,
  progressText,
  startDistill,
  stopDistill,
} from '../../lib/distill/run'

/** 进度是每秒从数据库读一次 —— 不靠内存里的回调，重进页面也接得上 */
const POLL_MS = 1000

export function DistillRun({ distillId }: { distillId: string }) {
  const ai = useAiConfig()
  const [job, setJob] = useState<DistillJob | null>(null)
  const [missing, setMissing] = useState(false)
  const [running, setRunning] = useState(false)
  const [notes, setNotes] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [confirmRebuild, setConfirmRebuild] = useState(false)
  const alive = useRef(true)

  const model = modelForRole(ai, 'distiller')
  const ready = isAiReady(ai)

  const tick = useCallback(async () => {
    try {
      const next = await store.getDistill(distillId)
      if (!alive.current) return
      if (!next) {
        setMissing(true)
        return
      }
      setJob(next)
      setRunning(isDistillRunning(distillId))
      setNotes(distillNotes(distillId))
    } catch {
      /* 读一下失败不用报错，下一秒还会再读 */
    }
  }, [distillId])

  useEffect(() => {
    alive.current = true
    void tick()
    const timer = window.setInterval(() => void tick(), POLL_MS)
    return () => {
      alive.current = false
      window.clearInterval(timer)
    }
  }, [tick])

  /* 跑着的时候挂一条常驻通知：切到别的应用 / 锁屏也接着跑 */
  useEffect(() => {
    if (!running) return undefined
    setForegroundTitle(DISTILL_TITLE)
    setForegroundText(job ? progressText(job) : DISTILL_TITLE)
    return holdForegroundService()
  }, [running, job])

  const start = async (onlyChunks?: number[], forceRebuild = false) => {
    if (!job) return
    if (!ready) {
      toast(`还没配好「${missingAiField(ai)}」，去设置里填一下`)
      return
    }
    setBusy(true)
    try {
      const config = endpointForRole(ai, 'distiller')
      await startDistill({
        job,
        config,
        model,
        onlyChunks,
        forceRebuild,
        onProgress: () => {
          /* 真正的进度由数据库承担，这里什么都不用做 —— 轮询会读到 */
        },
      })
      await tick()
      toast(onlyChunks ? '这几块重跑完了' : '蒸馏跑完了')
    } catch (error) {
      toast('跑批出错：' + errorMessage(error))
      await tick()
    } finally {
      setBusy(false)
    }
  }

  const stop = () => {
    stopDistill(distillId)
    toast('已停下，跑好的部分都留着')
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

  if (!job) {
    return (
      <div className="app">
        <TopBar title="正在打开…" />
        <div className="page">
          <div className="hint-box">正在打开…</div>
        </div>
      </div>
    )
  }

  const percent = progressPercent(job)
  const failed = job.failedChunks.length
  const canResume = canContinue(job) || failed > 0

  return (
    <div className="app">
      <TopBar
        title={job.sourceTitle}
        subtitle="蒸馏中"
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
        <div className="progress-card">
          <div className="progress-card__top">
            <span>{progressText(job)}</span>
            <span>{percent}%</span>
          </div>
          <div className="progress">
            <div className="progress__bar" style={{ width: `${percent}%` }} />
          </div>
          <div className="row__hint" style={{ marginTop: 10 }}>
            {DISTILL_STATUS_LABEL[job.status]} · 共 {job.totalChunks} 块
            {job.splitMode === 'chapter' ? '（按章切）' : '（按字数切）'}
            {failed > 0 ? ` · ${failed} 块没抽成` : ''}
          </div>
        </div>

        {running ? (
          <div className="hint-box">
            正在跑。<b>可以关掉屏幕、切到别的应用</b>，它会接着跑 ——
            通知栏里有一条「{DISTILL_TITLE}」，进度看那儿就行。
            <br />
            想停下来点下面的「暂停」，已经跑好的部分都留着，随时能接着跑。
          </div>
        ) : job.status === 'done' ? (
          <div className="hint-box">
            跑完了。抽出来的都是<b>候选</b>，要你一条条看过、点「收下」才算数 ——
            没收下的不会进主笔的提示词。
          </div>
        ) : (
          <div className="hint-box">
            点下面的「开始」就开跑。一次跑 2 块，跑完一块立刻存一块，
            中途被打断也不会白跑。
          </div>
        )}

        {notes.length > 0 ? (
          <div className="notice">
            <div className="notice__title">跑批说明</div>
            <div className="notice__body">
              {notes.map((line) => (
                <div key={line}>· {line}</div>
              ))}
            </div>
          </div>
        ) : null}

        <div className="section-title">这一本的设置</div>
        <div className="list">
          <div className="row">
            <div>
              <div className="row__label">抽多细</div>
              <div className="row__hint">{DISTILL_DEPTH_LABEL[job.depth]}</div>
            </div>
          </div>
          <div className="row">
            <div>
              <div className="row__label">用哪个模型</div>
              <div className="row__hint">
                {model || '还没配'}（在设置页的「蒸馏师」那一行配）
              </div>
            </div>
          </div>
          <div className="row">
            <div>
              <div className="row__label">块大小</div>
              <div className="row__hint">
                每块 {formatCount(job.chunkSize)} 字，相邻块重叠 {formatCount(job.overlap)} 字
              </div>
            </div>
          </div>
        </div>

        {failed > 0 && !running ? (
          <div className="hint-box">
            有 {failed} 块没抽成（{job.failedChunks.slice(0, 12).join('、')}
            {job.failedChunks.length > 12 ? ' 等' : ''}）。多半是网关当时抽风或者限流了，
            可以单独重跑这几块 —— 已经抽好的不会重跑，不会重复花钱。
          </div>
        ) : null}
      </div>

      <div className="bottom-bar">
        {running ? (
          <button type="button" className="btn btn--danger" onClick={stop}>
            <IconStop size={18} />
            暂停
          </button>
        ) : job.status === 'done' ? (
          /*
           * ⚠️ 「跑完了但有块没抽成」这种情况必须留重跑的口子。
           * 整批标 done 是因为**抽到的部分是真的、能用的**（不该让他以为白跑了），
           * 但下面那段提示写着「可以单独重跑这几块」—— 按钮不在的话，
           * 他就只能看着一句话找不到地方点，或者被迫「重新整理一遍」白花一遍钱。
           * 所以有失败块时，把「重新整理」让位给「只重跑没成的」。
           * （假网关验收抓到的：`verify:distill` 第【8】节。）
           */
          failed > 0 ? (
            <>
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => navigate({ name: 'distill-review', distillId })}
              >
                先看已抽到的
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy}
                onClick={() => void start(job.failedChunks)}
              >
                只重跑没成的 {failed} 块
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => navigate({ name: 'distill-review', distillId })}
              >
                去看条目
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy}
                onClick={() => setConfirmRebuild(true)}
              >
                重新整理一遍
              </button>
            </>
          )
        ) : (
          <>
            {failed > 0 ? (
              <button
                type="button"
                className="btn btn--ghost"
                disabled={busy}
                onClick={() => void start(job.failedChunks)}
              >
                只重跑没成的 {failed} 块
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn--primary"
              disabled={busy || !canResume}
              onClick={() => void start()}
            >
              <IconPlay size={18} />
              {job.doneChunks > 0 ? '接着跑' : '开始'}
            </button>
          </>
        )}
      </div>

      {/*
        ★ 重建参照库会**清掉已经收下的条目**，所以必须让领导明确点一下。
        收下是他亲手做的动作（墨匣铁律），悄悄冲掉等于让他白审核一遍。
      */}
      <ConfirmModal
        open={confirmRebuild}
        title="重新整理参照库？"
        desc="会把这一本的参照条目全部重新生成一遍。你之前点过「收下」的条目会被清掉，要重新审一次。原文块还在，不用重新导入。"
        confirmText="重新整理"
        danger
        onConfirm={() => void start(undefined, true)}
        onClose={() => setConfirmRebuild(false)}
      />
    </div>
  )
}
