/**
 * 蒸馏第四步：把整条流水线串起来跑。
 *
 * 流程：切块 → 逐块抽取 → 合并 → 结构提炼 → 落库。
 *
 * ★ 四条必须守住的规矩（都是从「跑几十万字然后发现白跑」这类事故里来的）：
 *
 * 1. **每跑完一块立刻落库**。手机跑批动辄几十分钟，中间息屏、切后台、
 *    被系统回收都正常。断点续跑靠的就是「块的状态存在库里」，
 *    不是靠内存里那份进度。
 *
 * 2. **单块失败不中断整批**。失败块号记进 `job.failedChunks`，跑完单独重跑。
 *    一块抽不出来就整批停掉，是让用户白等。
 *
 * 3. **合并阶段重建参照库之前，先看有没有「已收下」的条目**。
 *    收下是领导亲手做的动作（墨匣铁律：没点收下什么都不算数），
 *    重跑合并把它冲掉是**不可接受的**。有收下过就跳过重建，让他自己决定。
 *
 * 4. **合并/结构提炼这两步失败不算整批失败**。抽取的成果已经落库了，
 *    合并随时能重跑。把整批标成 error 会让他以为白跑了。
 */

import type { AiConfig, DistillChunk, DistillJob, DistillDepth } from '../types'
import * as store from '../store'
import { AiError, describeAiError } from '../ai'
import { uid } from '../id'
import { extractWithRetry } from './extract'
import { prevTail, splitBook, WINDOW_OVERLAP, WINDOW_SIZE } from './split'
import {
  aliasCandidatesOf,
  distillStructures,
  draftKey,
  mergeDeterministic,
  mergeSemantic,
  toRefs,
  type ChunkPayload,
  type RefDraft,
} from './merge'

/**
 * 同时跑几块。
 *
 * ⚠️ **别照搬电脑上的并发数**。以前那个项目在电脑上开 6 路，很顺；
 * 手机上开 6 路会同时压住内存和网络，反而更容易整批失败。
 * 2 路是实测比较稳的：比 1 路快将近一倍，又不会把手机压死。
 */
export const EXTRACT_CONCURRENCY = 2

/** 通知栏上那句话 */
export const DISTILL_TITLE = '墨匣正在整理参考书'

/* ------------------------------------------------------------------ 建任务 */

export interface CreateDistillOptions {
  /** 原书名（从文件名或正文里认出来的，可改） */
  sourceTitle: string
  /** 整本书的正文 */
  raw: string
  depth: DistillDepth
  chunkSize?: number
  overlap?: number
}

export interface CreateDistillResult {
  job: DistillJob
  chunks: DistillChunk[]
}

/**
 * 导入一本书：切块 + 建任务 + 把块落库。
 *
 * 切块是**纯本地计算**，不花钱。所以这一步做完就让领导看到「切成了 N 块、
 * 认出来的章标题长这样」，切歪了当场能发现，不用等跑完。
 */
export async function createDistillJob(
  options: CreateDistillOptions
): Promise<CreateDistillResult> {
  const split = splitBook(options.raw, {
    size: options.chunkSize ?? WINDOW_SIZE,
    overlap: options.overlap ?? WINDOW_OVERLAP,
  })

  if (split.chunks.length === 0) {
    throw new AiError('这本书里没读出正文来，换个文件试试', 'config')
  }

  const now = Date.now()
  const id = uid()
  const job: DistillJob = {
    id,
    sourceTitle: options.sourceTitle.trim() || '未命名',
    status: 'queued',
    phase: '分块',
    depth: options.depth,
    chunkSize: options.chunkSize ?? WINDOW_SIZE,
    overlap: options.overlap ?? WINDOW_OVERLAP,
    splitMode: split.mode,
    totalChunks: split.chunks.length,
    doneChunks: 0,
    failedChunks: [],
    error: '',
    createdAt: now,
    updatedAt: now,
  }

  const chunks: DistillChunk[] = split.chunks.map((chunk) => ({
    id: store.distillChunkId(id, chunk.idx),
    distillId: id,
    idx: chunk.idx,
    marker: chunk.marker,
    text: chunk.text,
    raw: '',
    parsed: null,
    status: 'pending',
    attempts: 0,
    error: '',
    updatedAt: now,
  }))

  /* 先落块再落任务 —— 反过来的话，中途出错会留下一个「没有块的任务」 */
  await store.saveDistillChunks(chunks)
  await store.saveDistill(job)

  return { job, chunks }
}

/* ------------------------------------------------------------------ 跑批 */

export interface RunDistillOptions {
  job: DistillJob
  config: AiConfig
  model: string
  signal?: AbortSignal
  /** 每有一点进展就叫一次（界面拿它刷新进度） */
  onProgress?: (job: DistillJob) => void
  /** 关掉 AI 语义整合（只做确定性合并）。假网关验收走这条 */
  semantic?: boolean
  /** 只跑这几块（失败块单独重跑用）。不传就按状态挑 */
  onlyChunks?: number[]
  /** 重建参照库时，要不要连带清掉已收下的（默认不清，跳过重建） */
  forceRebuild?: boolean
}

export interface RunDistillResult {
  job: DistillJob
  /** 说给领导听的话（合并了几条、为什么跳过重建…） */
  notes: string[]
}

/** 这一块该不该跑 */
function needsRun(chunk: DistillChunk, only?: number[]): boolean {
  if (only && only.length > 0) return only.includes(chunk.idx)
  return chunk.status !== 'done'
}

/**
 * 跑一遍蒸馏。
 *
 * 可以随时用 `signal` 停下 —— 停下的位置都落库了，再点「继续」接着跑。
 */
export async function runDistill(options: RunDistillOptions): Promise<RunDistillResult> {
  const notes: string[] = []
  const job = { ...options.job }
  const notify = () => options.onProgress?.(job)

  /* ---- ① 抽取 ---- */

  const all = await store.listDistillChunks(job.id)
  if (all.length === 0) {
    job.status = 'error'
    job.error = '这份参照库里没有原文块，重新导入一次吧'
    await store.saveDistill(job)
    return { job, notes }
  }

  const todo = all.filter((chunk) => needsRun(chunk, options.onlyChunks))

  /*
   * 给 `prevTail` 用的轻量块列表。
   * ⚠️ 必须**在循环外面建一次**。写在循环里的话，一本一千块的书要建一百万个小对象，
   * 手机上就是实打实的卡顿。
   */
  const blocks = all.map((item) => ({ idx: item.idx, marker: item.marker, text: item.text }))

  if (todo.length > 0) {
    job.status = 'running'
    job.phase = '抽取'
    job.error = ''
    job.failedChunks = []
    await store.saveDistill(job)
    notify()

    let done = 0
    let cursor = 0
    const failures: number[] = []

    /* ★ 「精」档 = 同一块抽两遍取并集。标准/快档都是一遍 */
    const passes = job.depth === 'deep' ? 2 : 1
    if (passes === 2) notes.push('这一本选了「精」档：每块抽两遍再并起来，花的钱和时间是标准档的两倍')

    const worker = async (): Promise<void> => {
      for (;;) {
        if (options.signal?.aborted) return
        const index = cursor
        cursor += 1
        if (index >= todo.length) return

        const chunk = todo[index]
        try {
          const outcome = await extractWithRetry(
            {
              config: options.config,
              model: options.model,
              chunk: { idx: chunk.idx, marker: chunk.marker, text: chunk.text },
              prev: prevTail(blocks, chunk.idx),
              depth: job.depth,
              signal: options.signal,
            },
            /* ★ 「精」档一块抽两遍，再把两遍的结果并起来（漏的能补回来一些）。
               代价是这一块花两次钱 —— 导入页上写明了。 */
            passes
          )

          /* ★ 抽完立刻落库。别攒着 —— 攒到最后一次写，中途被打断就全没了 */
          await store.saveDistillChunk({
            ...chunk,
            raw: outcome.raw,
            parsed: outcome.payload,
            status: 'done',
            attempts: chunk.attempts + outcome.attempts,
            error: '',
          })
          done += 1
          if (outcome.dropped > 0) {
            notes.push(`${chunk.marker}：有 ${outcome.dropped} 条引用在原文里对不上，已丢掉`)
          }
        } catch (error) {
          if (error instanceof AiError && error.kind === 'aborted') return
          failures.push(chunk.idx)
          await store.saveDistillChunk({
            ...chunk,
            status: 'error',
            attempts: chunk.attempts + 1,
            error: describeAiError(error),
          })
        }

        job.doneChunks = all.filter((item) => item.status === 'done').length + done
        job.failedChunks = [...failures]
        job.updatedAt = Date.now()
        await store.saveDistill(job)
        notify()
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(EXTRACT_CONCURRENCY, todo.length) }, () => worker())
    )

    /* 重算一次真实进度（并发下自己数容易数错） */
    const after = await store.listDistillChunks(job.id)
    job.doneChunks = after.filter((item) => item.status === 'done').length
    job.failedChunks = after.filter((item) => item.status === 'error').map((item) => item.idx)

    if (options.signal?.aborted) {
      job.status = 'paused'
      job.error = '已停下，跑好的部分都留着，点「继续」接着跑'
      await store.saveDistill(job)
      notify()
      return { job, notes }
    }

    if (job.doneChunks === 0) {
      job.status = 'error'
      job.error = '一块都没抽出来。检查一下网关和模型，或者换个便宜点的模型先试一块'
      await store.saveDistill(job)
      notify()
      return { job, notes }
    }

    if (job.failedChunks.length > 0) {
      notes.push(`有 ${job.failedChunks.length} 块没抽成（${job.failedChunks.join('、')}），可以单独重跑`)
    }
  }

  /* ---- ② 合并 ---- */

  job.phase = '合并'
  job.updatedAt = Date.now()
  await store.saveDistill(job)
  notify()

  const doneChunks = (await store.listDistillChunks(job.id)).filter((chunk) => chunk.status === 'done')
  const payloads: ChunkPayload[] = doneChunks
    .filter((chunk) => chunk.parsed !== null)
    .map((chunk) => ({ chunkIdx: chunk.idx, marker: chunk.marker, payload: chunk.parsed! }))

  let drafts: RefDraft[] = mergeDeterministic(payloads)

  if (options.semantic !== false) {
    try {
      const merged = await mergeSemantic(drafts, {
        config: options.config,
        model: options.model,
        signal: options.signal,
        enabled: true,
      })
      drafts = merged.drafts
      notes.push(...merged.notes)
    } catch (error) {
      if (error instanceof AiError && error.kind === 'aborted') {
        job.status = 'paused'
        job.error = '已停下，跑好的部分都留着，点「继续」接着跑'
        await store.saveDistill(job)
        notify()
        return { job, notes }
      }
      /* ★ 合并失败不算整批失败 —— 抽取成果已经落库了，合并随时能重跑 */
      notes.push(`AI 整合没跑成（${describeAiError(error)}），已按原始抽取结果保留`)
    }
  }

  /* ---- ③ 结构提炼（把 E 级情节变成 A 级结构） ---- */

  if (options.signal?.aborted) {
    job.status = 'paused'
    job.error = '已停下，跑好的部分都留着，点「继续」接着跑'
    await store.saveDistill(job)
    notify()
    return { job, notes }
  }

  job.phase = '结构提炼'
  job.updatedAt = Date.now()
  await store.saveDistill(job)
  notify()

  const forbidden = [
    ...drafts.filter((draft) => draft.kind === 'character').map((draft) => draft.title),
    ...drafts.filter((draft) => draft.kind === 'world').map((draft) => draft.title),
  ]

  if (options.semantic !== false) {
    const events = drafts
      .filter((draft) => draft.kind === 'event')
      .map((draft) => ({ marker: draft.sources[0]?.marker ?? '', summary: draft.body }))

    try {
      const structures = await distillStructures({
        config: options.config,
        model: options.model,
        events,
        forbidden,
        signal: options.signal,
      })
      if (structures.length > 0) {
        notes.push(`提炼出 ${structures.length} 条结构参照（这一档能进提示词）`)
      }
      for (const item of structures) {
        drafts.push({
          distillId: job.id,
          kind: 'structure',
          borrow: 'A',
          title: item.title,
          situation: '',
          body: item.body,
          craft: item.craft,
          sceneType: '',
          func: '',
          alias: [],
          worldKind: '',
          causal: null,
          sources: [],
          verified: true,
          mergedFrom: [],
        })
      }
    } catch (error) {
      if (error instanceof AiError && error.kind === 'aborted') {
        job.status = 'paused'
        job.error = '已停下，跑好的部分都留着，点「继续」接着跑'
        await store.saveDistill(job)
        notify()
        return { job, notes }
      }
      notes.push(`结构提炼没跑成（${describeAiError(error)}），不影响其他参照条目`)
    }
  }

  /* ---- ④ 落库 ---- */

  const written = await rebuildRefs(job.id, drafts, Boolean(options.forceRebuild))
  if (written.skipped) {
    notes.push('这份参照库里已经有你收下的条目了，这次没有重建。要重建的话在跑批页点「重新整理一遍」')
  } else {
    notes.push(`参照库整理好了：${written.count} 条候选，等你审核`)
    if (written.keptEdited > 0) {
      notes.push(`有 ${written.keptEdited} 条是你亲手改过的，这次重建原样保留了（你改的版本为准）`)
    }
  }

  const candidates = aliasCandidatesOf(drafts).map((candidate) => ({
    ...candidate,
    distillId: job.id,
  }))
  await store.saveAliasCandidates(candidates)
  if (candidates.length > 0) {
    notes.push(`另外猜出 ${candidates.length} 组「可能是同一个人」的名字，要你确认一下`)
  }

  job.status = 'done'
  job.phase = '完成'
  job.error = ''
  job.finishedAt = Date.now()
  job.updatedAt = Date.now()
  await store.saveDistill(job)
  notify()

  return { job, notes }
}

/**
 * 用新整理出来的条目替换掉旧的候选条目。
 *
 * ★ **有「已收下」的就默认不重建**（`force=false`）。收下是领导亲手做的动作，
 * 冲掉它等于让他白审核一遍。真要重建，得他明确点「重新整理」。
 *
 * 保留已收下条目的做法（只换没收下的）听起来更聪明，其实会留下重复：
 * 旧条目收下了、新条目里又有同一条 → 参照库里两份一样的。
 * 宁可拦住让他决定，也不要悄悄弄出一堆重复。
 *
 * ★ **他亲手改过的条目（`editedAt`）一律保留，连 `force` 也不清。**
 * 「改完打标记，重跑时以您的版本为准」—— 他改一条要花几分钟，
 * 重建时冲掉等于让他的时间白花。新候选里跟它重复的那条会被跳过（`draftKey` 去重），
 * 免得库里出现两条一样的。
 */
export async function rebuildRefs(
  distillId: string,
  drafts: RefDraft[],
  force: boolean
): Promise<{ count: number; skipped: boolean; keptEdited: number }> {
  const existing = await store.listDistillRefs(distillId)
  if (!force && existing.some((ref) => Boolean(ref.acceptedAt))) {
    return { count: 0, skipped: true, keptEdited: 0 }
  }

  const kept = existing.filter((ref) => Boolean(ref.editedAt))
  const keptKeys = new Set(kept.map((ref) => draftKey(ref)))
  const fresh = drafts.filter((draft) => !keptKeys.has(draftKey(draft)))

  await Promise.all(
    existing.filter((ref) => !ref.editedAt).map((ref) => store.deleteDistillRef(ref.id))
  )

  const refs = toRefs(distillId, fresh)
  await store.saveDistillRefs(refs)
  return { count: refs.length + kept.length, skipped: false, keptEdited: kept.length }
}

/**
 * 单块重跑：只重抽指定的几块，然后重新合并。
 *
 * 抽完一块发现引用全对不上、或者某一档模型当时抽崩了，用它补。
 */
export async function rerunChunks(
  options: RunDistillOptions & { chunks: number[] }
): Promise<RunDistillResult> {
  return runDistill({ ...options, onlyChunks: options.chunks })
}

/* ------------------------------------------------------------ 清理与收尾 */

/**
 * 抽完就把原文块删掉，只留参照条目。
 *
 * 为什么值得做：原文块占了整份参照库 95% 以上的体积（一本书几千块、
 * 每块 4000 字）。条目里已经带了「逐字引用」和位置标记，
 * 点条目看原文**在块被删之前**是够用的；删掉之后靠引用也能看出处。
 *
 * ⚠️ 这是**可选**的，得领导自己点 —— 别在跑完时自动删。
 * 他可能想回去核对某一条是不是抄错了。
 */
export async function dropChunkText(distillId: string): Promise<number> {
  const chunks = await store.listDistillChunks(distillId)
  const trimmed = chunks.map((chunk) => ({ ...chunk, text: '', raw: '' }))
  await store.saveDistillChunks(trimmed)
  return trimmed.length
}

/* ------------------------------------------------------ 跑批的会话（跨页面） */

/*
 * ★ 为什么状态放在模块级、不放页面里：
 *
 * 蒸馏要跑几十分钟。领导中途去看一眼书架、回个微信都很正常 ——
 * 如果跑批是绑在页面组件上的，**一离开页面就被中断了**（或者更糟：
 * 中断了但界面还显示在跑）。放在模块里，页面只是「看它」，
 * 重新进来还能看到进度。
 *
 * 进度本身**不靠这份内存**，靠的是数据库里 `DistillJob` / `DistillChunk` 的状态 ——
 * 就算 App 被系统杀掉，重开也接得上。
 */

const active = new Map<string, AbortController>()
const noteMap = new Map<string, string[]>()

export function isDistillRunning(distillId: string): boolean {
  return active.has(distillId)
}

/** 上一次跑完留下的说明（「并了几条」「哪几块没抽成」） */
export function distillNotes(distillId: string): string[] {
  return noteMap.get(distillId) ?? []
}

export function clearDistillNotes(distillId: string): void {
  noteMap.delete(distillId)
}

/** 停下。已经跑好的部分都留着 */
export function stopDistill(distillId: string): void {
  active.get(distillId)?.abort()
}

export interface StartDistillOptions extends Omit<RunDistillOptions, 'signal' | 'onProgress'> {
  onProgress?: (job: DistillJob) => void
}

/**
 * 开跑（或者接着跑）。**同一个任务不会同时跑两份** —— 已经在跑就直接返回 null。
 *
 * 这个防重很要紧：连点两下「开始」会开出两条流水线，
 * 两条都在写同一批块的状态，进度会乱跳，还白花一倍的钱。
 */
export async function startDistill(
  options: StartDistillOptions
): Promise<RunDistillResult | null> {
  const id = options.job.id
  if (active.has(id)) return null

  const controller = new AbortController()
  active.set(id, controller)
  noteMap.set(id, [])

  try {
    const result = await runDistill({ ...options, signal: controller.signal })
    noteMap.set(id, result.notes)
    return result
  } finally {
    active.delete(id)
  }
}

/** 这块还能不能接着跑（给界面判断按钮显不显示） */export function canContinue(job: DistillJob): boolean {
  if (job.status === 'done' || job.status === 'running') return false
  return job.doneChunks < job.totalChunks
}

/** 给领导看的一句话进度 */
export function progressText(job: DistillJob): string {
  if (job.status === 'done') return `已完成，共 ${job.totalChunks} 块`
  if (job.status === 'error') return job.error || '出错了'
  if (job.status === 'paused') return `已暂停（${job.doneChunks}/${job.totalChunks} 块）`
  if (job.phase === '合并' || job.phase === '结构提炼') return `正在${job.phase}…`
  return `正在抽取 ${job.doneChunks}/${job.totalChunks} 块`
}

/** 进度百分比（0~100），界面画进度条用 */
export function progressPercent(job: DistillJob): number {
  if (job.status === 'done') return 100
  if (job.totalChunks <= 0) return 0
  /* 抽取占 85%，合并和结构提炼占 15% —— 后面两步很快，但总得有点反馈 */
  const extracting = (job.doneChunks / job.totalChunks) * 85
  const tail = job.phase === '合并' ? 5 : job.phase === '结构提炼' ? 12 : 0
  return Math.min(100, Math.round(extracting + tail))
}
