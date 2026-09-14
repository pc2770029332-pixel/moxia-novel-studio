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
import { STAGES, type StageKey } from './types'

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
    const plan = plans.find((item) => item.chapterNo === chapterNo)
    /* 细纲还没到这一章：从这一章起再生成一批 */
    if (!plan || !plan.outline.trim()) return task('chapter-outline', chapterNo, `第 ${chapterNo} 章起的细纲`)

    const chapter = chapters[chapterNo - 1]
    if (!chapter || !(chapter.draft ?? '').trim()) return task('draft', chapterNo, `第 ${chapterNo} 章初稿`)
    if (!chapter.content.trim()) return task('polish', chapterNo, `第 ${chapterNo} 章定稿`)
    if (!plan.memory.trim()) return task('memory', chapterNo, `第 ${chapterNo} 章记忆卡`)
  }

  return null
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
