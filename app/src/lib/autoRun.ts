/**
 * 「一路跑」的总控状态。
 *
 * 全自动模式怎么实现的：**调度器决定下一步，页面之间接力**。
 * 每个环节页面跑完、自动收下之后，来这里算下一步，然后跳到那一环的页面；
 * 那个页面看到「现在轮到我了」，就自己开跑。领导看到的是页面在一环一环往前走。
 *
 * 为什么不另写一套「无人值守」的跑法：五个环节的页面里已经攒了一堆来之不易的东西
 * ——断线续跑、节流上屏、章号拦截、字数兜底、收下才落库。再写一套 headless 的，
 * 等于把这些全部复制一遍，两边一定会走偏。接力式复用现有页面，改一处两边都对。
 *
 * 状态存进 IndexedDB（`meta` 表的 `auto-run`），手机切后台被回收也能接着跑。
 */
import { useEffect, useState } from 'react'
import * as store from './store'
import type { StageKey } from './types'

export interface AutoRunState {
  /** 正在一路跑的这本书 */
  bookId: string
  /** 是不是在跑 */
  active: boolean
  /** 已经跑完几步 */
  steps: number
  /** 现在轮到哪一环 */
  stage: StageKey | ''
  /** 现在轮到第几章（大纲/细纲给 0） */
  chapterNo: number
  /** 停下来的那句话（领导看的）；正常跑着是空串 */
  note: string
  /**
   * 到了审核点，正等领导点头。
   *
   * 跟「停下来报告」不一样：这个还活着（`active` 仍是 true），
   * 领导在前台点一下「收下」，这一环就接着往下跑。
   */
  waiting: boolean
}

const KEY = 'auto-run'

const EMPTY: AutoRunState = {
  bookId: '',
  active: false,
  steps: 0,
  stage: '',
  chapterNo: 0,
  note: '',
  waiting: false,
}

let cache: AutoRunState = EMPTY
let loaded = false
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

/** 读一次库（应用起来调一次就够；之后都走内存缓存） */
export async function loadAutoRun(): Promise<AutoRunState> {
  if (loaded) return cache
  cache = await store.getMeta<AutoRunState>(KEY, EMPTY)
  loaded = true
  emit()
  return cache
}

export function getAutoRun(): AutoRunState {
  return cache
}

async function write(next: AutoRunState): Promise<void> {
  cache = next
  loaded = true
  emit()
  await store.setMeta(KEY, next)
}

/** 开始一路跑：第一步由书页那边算好（`nextTask()`）传进来 */
export async function startAutoRun(
  bookId: string,
  stage: StageKey,
  chapterNo: number
): Promise<void> {
  await write({ ...EMPTY, bookId, active: true, stage, chapterNo })
}

/** 暂停（领导按的）。已经跑完的步数留着，方便他看跑了多少 */
export async function pauseAutoRun(): Promise<void> {
  if (!cache.active) return
  await write({
    ...cache,
    active: false,
    waiting: false,
    note: '你按了暂停。想接着跑再点「一路跑下去」。',
  })
}

/** 安全阀触发：停下并说明白为什么 */
export async function haltAutoRun(note: string): Promise<void> {
  await write({ ...cache, active: false, note, waiting: false })
}

/**
 * 到了审核点：这一环领导设了「跑完停下来让我审」。
 *
 * 还活着，只是把手撒开等他。他点了「收下」，页面回到 idle，接力棒就接回去继续跑。
 */
export async function pauseForReview(note: string): Promise<void> {
  if (!cache.active || cache.waiting) return
  await write({ ...cache, note, waiting: true })
}

/** 跑完一步：记一笔，然后指向下一环 */
export async function advanceAutoRun(stage: StageKey, chapterNo: number): Promise<void> {
  if (!cache.active) return
  await write({ ...cache, steps: cache.steps + 1, stage, chapterNo, note: '', waiting: false })
}

/** 收工时清干净 */
export async function clearAutoRun(): Promise<void> {
  await write(EMPTY)
}

/** 订阅（横幅和按钮要跟着变） */
export function useAutoRun(): AutoRunState {
  const [state, setState] = useState<AutoRunState>(getAutoRun)
  useEffect(() => {
    const listener = () => setState(getAutoRun())
    listeners.add(listener)
    /* 组件挂上之前可能还没读库，这里补一次 */
    void loadAutoRun()
    listener()
    return () => {
      listeners.delete(listener)
    }
  }, [])
  return state
}
