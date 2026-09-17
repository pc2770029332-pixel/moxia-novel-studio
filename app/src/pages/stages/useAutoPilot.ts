/**
 * 「一路跑」的接力棒。
 *
 * 每个环节页面都挂上这个 hook。它干三件事：
 * 1. 轮到我了就自己开跑（领导什么都不用点）。
 * 2. 跑完了让安全阀看一眼（`judge`）：过关 → 自动收下 → 算下一步 → 跳到那一环的页面。
 *    不过关 → 先自动重来一次；再不行就停下，把原因写清楚给领导。
 * 3. 领导按了暂停 / 我停下报告 → 立刻撒手。
 *
 * ⚠️ 命门是「别自己转圈」：所以严格盯着 `auto.stage` 和 `auto.chapterNo`
 * 必须跟这一页正在处理的那一步**完全对上**才动手。对不上就什么都不做——
 * 宁可停在那儿让领导看见，也不能闷头跑错章。
 */
import { useEffect, useRef } from 'react'
import * as autoRun from '../../lib/autoRun'
import { useAutoRun } from '../../lib/autoRun'
import { holdForegroundService, setForegroundText } from '../../lib/foregroundService'
import { holdKeepAwake } from '../../lib/keepAwake'
import { navigate } from '../../lib/router'
import { nextTask, stageName as stageLabel, type Verdict } from '../../lib/scheduler'
import { toast } from '../../lib/toast'
import type { StageKey } from '../../lib/types'
import type { Phase } from './shared'

interface AutoPilotOptions {
  bookId: string
  stage: StageKey
  /** 这一页正在处理第几章；大纲给 0，细纲给这一批的第一章 */
  chapterNo: number
  /** 数据读完了没 */
  ready: boolean
  /** 页面自己在不在忙（收下、存库都算） */
  busy: boolean
  phase: Phase
  /** 这一遍跑出来的原文 */
  output: string
  /** 这一步是不是已经有产物了（已经有了就直接往前走） */
  done: boolean
  /** 这一环领导设了「跑完停下来让我审」吗（书页上那一排细开关） */
  needsReview: boolean
  /** 安全阀 */
  judge: (text: string) => Verdict
  /** 开跑 */
  start: (mode: 'fresh' | 'restart') => void
  /** 收下 */
  accept: () => void | Promise<void>
}

export function useAutoPilot(options: AutoPilotOptions): void {
  const auto = useAutoRun()
  /* 回调每次都变，用 ref 拿最新的，免得 effect 反复重挂 */
  const latest = useRef(options)
  latest.current = options

  const fired = useRef({ started: false, retried: false })
  const stepping = useRef(false)

  /* 换到新的一步就重置 */
  const key = `${options.stage}#${options.chapterNo}`
  const lastKey = useRef('')
  useEffect(() => {
    if (lastKey.current === key) return
    lastKey.current = key
    fired.current = { started: false, retried: false }
    stepping.current = false
  }, [key])

  /** 收下这一步，然后算下一步并跳过去 */
  const step = async (): Promise<void> => {
    if (stepping.current) return
    stepping.current = true
    const cur = latest.current
    try {
      await cur.accept()

      const next = await nextTask(cur.bookId)
      if (!next) {
        await autoRun.haltAutoRun(
          `这本书按目标章数写完了（写到第 ${cur.chapterNo} 章）。恭喜，可以发到手机上看全书了。`
        )
        navigate({ name: 'book', bookId: cur.bookId })
        return
      }

      /* 收下了却还停在原地，说明这一步根本没存进去——停下报给领导，别闷头转圈 */
      if (next.stage === cur.stage && next.chapterNo === cur.chapterNo) {
        await autoRun.haltAutoRun(
          `收下「${stageLabel(cur.stage)}」之后状态没有变化，像是没存进去。你去这一环看一眼。`
        )
        return
      }

      await autoRun.advanceAutoRun(next.stage, next.chapterNo)
      if (next.stage !== cur.stage) navigate({ name: 'stage', bookId: cur.bookId, stage: next.stage })
    } finally {
      stepping.current = false
    }
  }

  /* ★ 有活儿在干的时候，两件事一起办（领导 2026-09-16 / 09-17 两次选的方案）：
   *
   * ① **屏幕常亮**（`holdKeepAwake`）——他坐在那儿看着的时候别息屏。
   *    `FLAG_KEEP_SCREEN_ON` 是窗口级的，App 一退后台自然失效，不拖累省电。
   * ② **前台服务**（`holdForegroundService`）——**切到别的应用 / 锁屏也继续跑**。
   *    靠常驻通知把进程提到前台、拿局部唤醒锁让 CPU 别睡。
   *
   * 触发条件两种情况都要：
   *   · 这一页正在生成（`phase === 'running'`）——**手动点一次「生成」也算**。
   *     领导自己点一下跑一章，照样是几分钟的长活，息屏一样会掐断它。
   *   · 一路跑整体活着（`auto.active && !auto.waiting`）——补上「这一环刚收下、
   *     下一页还没跑起来」的空档，别在那几百毫秒里把服务停掉。
   * 审核点等待 / 暂停 / 停住 → 立刻归还（通知自动撤掉），别挂一条没用的通知。
   *
   * ⚠️ 两个都用「持有者」而不是直接 on/off：一路跑会在环节页之间跳，
   * 旧页卸载和新页挂载是同一批渲染，直接 on/off 会互相盖掉（详见 `nativeHolder.ts`）。
   * 网页版都是 no-op。 */
  const working = options.phase === 'running' || (auto.active && !auto.waiting)
  useEffect(() => (working ? holdKeepAwake() : undefined), [working])
  useEffect(() => (working ? holdForegroundService() : undefined), [working])

  /* 通知栏上那行字跟着进度走，领导在别的应用里瞄一眼就知道跑到哪了 */
  useEffect(() => {
    if (!working) return
    const label = stageLabel(options.stage)
    const where = options.chapterNo > 0 ? `第 ${options.chapterNo} 章的「${label}」` : `「${label}」`
    setForegroundText(`正在跑${where}${auto.steps > 0 ? ` · 已完成 ${auto.steps} 步` : ''}`)
  }, [working, options.stage, options.chapterNo, auto.steps])


  useEffect(() => {
    const cur = latest.current
    if (!auto.active || auto.bookId !== cur.bookId) return
    if (!cur.ready || cur.busy) return
    /* 轮到我了吗 */
    if (auto.stage !== cur.stage) return
    if (auto.chapterNo > 0 && auto.chapterNo !== cur.chapterNo) return
    if (stepping.current) return

    /* 正在审核点等领导点头：他把这一环收了（回到 idle），接力棒就接回去 */
    if (auto.waiting) {
      if (cur.phase === 'idle' && cur.done) void step()
      return
    }

    if (cur.phase === 'idle') {
      /* 这一步已经做过了（比如从书页按的继续跑），直接往前走 */
      if (cur.done) {
        void step()
        return
      }
      if (!fired.current.started) {
        fired.current.started = true
        cur.start('fresh')
      }
      return
    }

    if (cur.phase === 'review') {
      /* 领导给这一环设了「停下来让我审」：交给他，别自作主张收下 */
      if (cur.needsReview) {
        void autoRun.pauseForReview(
          `「${stageLabel(cur.stage)}」${cur.chapterNo > 0 ? `第 ${cur.chapterNo} 章` : ''}跑完了。` +
            '你看完点「收下」，我接着往下跑；不满意就用「退回重写」写一句，我照着重来。'
        )
        return
      }
      const verdict = cur.judge(cur.output)
      if (verdict.ok) {
        void step()
        return
      }
      if (!fired.current.retried) {
        fired.current.retried = true
        toast('这一遍不行，自动重来一次：' + verdict.why)
        cur.start('restart')
        return
      }
      void autoRun.haltAutoRun(
        `「${stageLabel(cur.stage)}」连着两遍都不行：${verdict.why}。停下等你——你去看一眼，改好了再点「一路跑下去」。`
      )
      return
    }
    /* phase === 'running' 就安静等着 */
  }, [auto, options.ready, options.busy, options.phase, options.output, options.done, options.needsReview, key])
}
