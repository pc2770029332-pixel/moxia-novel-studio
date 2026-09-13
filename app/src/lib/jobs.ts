/**
 * AI 作业的存取。
 *
 * 「作业」是断线续跑的最小单位：每跑一个环节就建一条记录，
 * 收到的文本边收边写回数据库。手机息屏、切后台、网断了，
 * 下次打开还能从断掉的地方接着跑。
 */

import * as idb from './idb'
import { uid } from './store'
import type { AiJob, AiJobKind } from './types'

export interface NewJobInput {
  bookId: string
  kind: AiJobKind
  /** 从第几章开始，从 1 数 */
  chapterNo: number
  /** 覆盖几章，细纲是 3，其余是 1 */
  span?: number
  /** 送给模型的完整输入 */
  prompt: string
  model: string
}

export async function listJobs(bookId: string): Promise<AiJob[]> {
  const jobs = await idb.getAllBy<AiJob>('jobs', 'bookId', bookId)
  return jobs.sort((a, b) => a.chapterNo - b.chapterNo || a.createdAt - b.createdAt)
}

export async function getJob(id: string): Promise<AiJob | undefined> {
  return idb.getOne<AiJob>('jobs', id)
}

/** 找一条已经存在的作业，用来判断这一步是不是跑过了 */
export async function findJob(
  bookId: string,
  kind: AiJobKind,
  chapterNo: number
): Promise<AiJob | undefined> {
  const jobs = await listJobs(bookId)
  return jobs.find((job) => job.kind === kind && job.chapterNo === chapterNo)
}

export async function createJob(input: NewJobInput): Promise<AiJob> {
  const now = Date.now()
  const job: AiJob = {
    id: uid(),
    bookId: input.bookId,
    kind: input.kind,
    chapterNo: input.chapterNo,
    span: input.span ?? 1,
    status: 'queued',
    output: '',
    prompt: input.prompt,
    model: input.model,
    error: '',
    attempts: 0,
    createdAt: now,
    updatedAt: now,
  }
  await idb.putOne('jobs', job)
  return job
}

/** 直接覆盖整条记录。流式接收时高频调用，走这个最快 */
export async function saveJob(job: AiJob): Promise<void> {
  await idb.putOne('jobs', job)
}

export async function patchJob(id: string, patch: Partial<AiJob>): Promise<AiJob | undefined> {
  const job = await idb.getOne<AiJob>('jobs', id)
  if (!job) return undefined
  const next: AiJob = { ...job, ...patch, updatedAt: Date.now() }
  await idb.putOne('jobs', next)
  return next
}

export async function deleteJob(id: string): Promise<void> {
  await idb.delOne('jobs', id)
}

/** 删作品时一并清掉它的作业 */
export async function deleteJobsOfBook(bookId: string): Promise<void> {
  const jobs = await idb.getAllBy<AiJob>('jobs', 'bookId', bookId)
  if (jobs.length > 0) await idb.delMany('jobs', jobs.map((job) => job.id))
}

/** 这一章的所有作业，按环节顺序排 */
export async function jobsOfChapter(bookId: string, chapterNo: number): Promise<AiJob[]> {
  const jobs = await listJobs(bookId)
  return jobs.filter((job) => job.chapterNo === chapterNo)
}
