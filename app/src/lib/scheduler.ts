/**
 * 调度器：决定「下一步该干什么」。
 *
 * 这是第 6 步的核心。前面五步把六个环节都接通了，但每一步都得领导自己点进去、
 * 自己挑章、自己按收下。调度器负责回答一个问题：
 * **现在这本书，下一步最该做的是哪一环、哪一章？**
 *
 * 两件事：
 * 1. `nextTask()` —— 照流水线顺序找第一个「还没做完」的地方。
 * 2. `judgeXxx()` —— **安全阀**：全自动模式下，AI 交回来的东西到底算不算过关。
 *    过关就自动收下继续跑；不过关先自动重来一次，再不行就停下报告给领导。
 *
 * ⚠️ 顺序必须和五个环节自己的「默认选章」一致：
 * 大纲 → 细纲（从第一个没细纲的章起）→ 主笔 → 润色 → 记忆 → 下一章。
 * 各环节页面挑的「第一个待办」就是这里算出来的那一个，两边不能打架。
 */
import * as store from './store'
import {
  detailUsable,
  draftUsable,
  memoryMissingSections,
  outlineMissingSections,
  parseDetailOutput,
  parseDraftOutput,
  parseMemoryOutput,
  shortOfTarget,
} from './prompts'
import { countChars } from './text'
import { STAGES, type Chapter, type ChapterPlan, type StageKey } from './types'

/** 调度器算出来的「下一步」 */
export interface SchedulerTask {
  stage: StageKey
  /** 主笔 / 润色 / 记忆是每章一次，带上章号；大纲和细纲给 0 */
  chapterNo: number
  /** 给领导看的一句话，例如「第 3 章初稿」 */
  label: string
}

function task(stage: StageKey, chapterNo: number, label: string): SchedulerTask {
  return { stage, chapterNo, label }
}

/** 这一环的中文名（横幅和按钮上要用） */
export function stageName(stage: StageKey): string {
  const found = STAGES.find((item) => item.key === stage)
  return found ? found.label : stage
}

/**
 * 一章的「四件事」还缺哪几样，按流水线顺序排：细纲 → 初稿 → 定稿 → 记忆卡。
 *
 * ⚠️ **`nextTask()` 和 `batchGate()` 共用这一个定义**，两处必须一致：
 * 调度器说「下一步该跑细纲」，闸门却说「前面还没跑完」——那就自相矛盾了。
 */
export function gapsOf(chapter: Chapter | undefined, plan: ChapterPlan | undefined): string[] {
  const missing: string[] = []
  if (!plan || !plan.outline.trim()) missing.push('细纲')
  if (!(chapter?.draft ?? '').trim()) missing.push('初稿')
  if (!chapter?.content.trim()) missing.push('定稿')
  if (!plan?.memory.trim()) missing.push('记忆卡')
  return missing
}

/**
 * 下一步做什么。全书做完了就返回 null。
 *
 * 章号上限用创作任务书里的目标章数，不会自己一路写到天荒地老。
 */
export async function nextTask(bookId: string): Promise<SchedulerTask | null> {
  const project = await store.getProject(bookId)
  if (!project) return null

  if (!project.outline.trim()) return task('outline', 0, '全书大纲')

  const total = Math.max(1, Math.floor(project.brief.totalChapters) || 1)
  const plans = await store.listPlans(bookId)
  const chapters = await store.listChaptersInOrder(bookId)

  for (let chapterNo = 1; chapterNo <= total; chapterNo += 1) {
    const first = gapsOf(
      chapters[chapterNo - 1],
      plans.find((item) => item.chapterNo === chapterNo)
    )[0]
    if (!first) continue
    /* 细纲还没到这一章：从这一章起再生成一批 */
    if (first === '细纲') return task('chapter-outline', chapterNo, `第 ${chapterNo} 章起的细纲`)
    if (first === '初稿') return task('draft', chapterNo, `第 ${chapterNo} 章初稿`)
    if (first === '定稿') return task('polish', chapterNo, `第 ${chapterNo} 章定稿`)
    return task('memory', chapterNo, `第 ${chapterNo} 章记忆卡`)
  }

  return null
}

/* ------------------------------------------------------- 批次闸门（v0.3.14） */

/** 被闸门拦住了：卡在第几章、还缺什么 */
export interface BatchBlocker {
  chapterNo: number
  missing: string[]
}

/**
 * 「上一批跑完了没」——**细纲开新一批之前的闸门**。
 *
 * 领导定的规矩（2026-09-15）：**三章算一批；这一批的主笔、润色、记忆全跑完，
 * 才允许开下一批细纲**。批内三章之间不互相卡（可以先写三章初稿再统一润色）。
 *
 * 为什么要卡：记忆卡是喂给**后面章节**的（前情提要 + 未回收伏笔）。不跑记忆就往下写，
 * 后面的章节是**失忆**状态——人物状态对不上、伏笔没人回收。
 * 以前只有「一路跑」是按顺序走的（它走 `nextTask()`），**手动一页页点是可以跳的**：
 * 第 1、2 章记忆没跑，照样能生成第 3 章、能开下一批。领导就是这么发现的（v0.3.14 补上）。
 *
 * 判定：第 1 … `beforeChapter-1` 章里，**第一张有缺口的**就是拦路的那个。
 * 返回 `null` = 放行。
 *
 * ⚠️ 一路跑**不用**过这道闸门：`nextTask()` 本来就按顺序算，轮不到这里。
 * 所以它只管「手动点」那条路，两边不会打架。
 */
export async function batchGate(bookId: string, beforeChapter: number): Promise<BatchBlocker | null> {
  if (beforeChapter <= 1) return null
  const [chapters, plans] = await Promise.all([
    store.listChaptersInOrder(bookId),
    store.listPlans(bookId),
  ])
  for (let chapterNo = 1; chapterNo < beforeChapter; chapterNo += 1) {
    const missing = gapsOf(
      chapters[chapterNo - 1],
      plans.find((item) => item.chapterNo === chapterNo)
    )
    if (missing.length > 0) return { chapterNo, missing }
  }
  return null
}

/** 拦住时写给领导看的一句话，例如「第 3 章还差：定稿、记忆卡」 */
export function blockerText(blocker: BatchBlocker): string {
  return `第 ${blocker.chapterNo} 章还差：${blocker.missing.join('、')}`
}

/** 拦住时「去补那一章」该跳到哪个环节 */
export function blockerStage(blocker: BatchBlocker): StageKey {
  const first = blocker.missing[0]
  if (first === '细纲') return 'chapter-outline'
  if (first === '初稿') return 'draft'
  if (first === '定稿') return 'polish'
  return 'memory'
}

/* ---------------------------------------------------------------- 安全阀 */

/** 安全阀的判定结果 */
export interface Verdict {
  ok: boolean
  /** 不行的时候，一句话说清哪里不行（要能直接给领导看） */
  why: string
}

const OK: Verdict = { ok: true, why: '' }

/**
 * 字数「严重不足」的线。
 *
 * 和润色那一环的兜底线（九成）不一样：这里是**回到重写**的线，定得低一点，
 * 免得差一点点就无限重跑。差一点点交给「接着写」或者润色那一环补。
 */
const SEVERE_RATIO = 0.6

/** 大纲：不能是空的，也不能漏段（最常见是漏「七、伏笔与回收」） */
export function judgeOutline(text: string): Verdict {
  const clean = text.trim()
  if (!clean) return { ok: false, why: '这一遍什么都没返回' }
  const missing = outlineMissingSections(clean)
  if (missing.length > 0) return { ok: false, why: `大纲少写了 ${missing.join('、')}` }
  return OK
}

/** 细纲：至少得认出这一批里的一章 */
export function judgeDetail(text: string, fromChapter: number, count: number): Verdict {
  const clean = text.trim()
  if (!clean) return { ok: false, why: '这一遍什么都没返回' }
  const parsed = parseDetailOutput(clean, fromChapter, count)
  if (!detailUsable(parsed)) return { ok: false, why: '细纲一段都没认出来' }
  return OK
}

/** 主笔：初稿不能是空的；字数严重不足（不到六成）也算不过关 */
export function judgeDraft(text: string, targetWords: number): Verdict {
  const parsed = parseDraftOutput(text)
  if (!draftUsable(parsed)) return { ok: false, why: '初稿是空的' }
  if (shortOfTarget(parsed.body, targetWords, SEVERE_RATIO)) {
    return {
      ok: false,
      why: `字数差太多（${countChars(parsed.body)} 字，目标约 ${targetWords} 字）`,
    }
  }
  return OK
}

/**
 * 润色：定稿不能是空的，也不能严重不足。
 *
 * 字数「差一点」不在这里拦——润色那一环自己会先自动重写一次（拍板第 4 条），
 * 走到这里还严重不足才停下报告。
 */
export function judgePolish(text: string, targetWords: number): Verdict {
  const parsed = parseDraftOutput(text)
  if (!draftUsable(parsed)) return { ok: false, why: '定稿是空的' }
  if (shortOfTarget(parsed.body, targetWords, SEVERE_RATIO)) {
    return {
      ok: false,
      why: `定稿字数差太多（${countChars(parsed.body)} 字，目标约 ${targetWords} 字）`,
    }
  }
  return OK
}

/** 记忆：三段都要在。「未回收伏笔」缺了最要命——下一章的主笔就看不到还没收的线索 */
export function judgeMemory(text: string): Verdict {
  const card = parseMemoryOutput(text)
  if (!card) return { ok: false, why: '记忆卡是空的' }
  const missing = memoryMissingSections(card)
  if (missing.length > 0) return { ok: false, why: `记忆卡少写了 ${missing.join('、')}` }
  return OK
}
