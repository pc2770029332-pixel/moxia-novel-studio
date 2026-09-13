/**
 * 跑一个 AI 作业。
 *
 * 这是「断线续跑」的落地点：
 * - 内容边收边写回数据库（每 0.5 秒一次），不攒到最后才存；
 * - 出错重来时，已经收到的部分当作 AI 的半截回复，让它接着往下写；
 * - 网络抖动自动再试，认证/配置类错误直接停下不浪费额度；
 * - 随时可以停，停下之后还能接着跑。
 */

import { AiError, chatStream, describeAiError, type ChatMessage } from './ai'
import * as jobs from './jobs'
import type { AiConfig, AiJob } from './types'

export interface RunOptions {
  job: AiJob
  config: AiConfig
  messages: ChatMessage[]
  /** 内容有更新时回调，用来刷新界面 */
  onUpdate?: (job: AiJob) => void
}

/** 网络类错误最多自动再试几次 */
const MAX_AUTO_RETRY = 2

const controllers = new Map<string, AbortController>()

export function abortJob(jobId: string): void {
  controllers.get(jobId)?.abort()
}

export function isRunning(jobId: string): boolean {
  return controllers.has(jobId)
}

export function stopAllJobs(): void {
  for (const controller of controllers.values()) controller.abort()
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** 这类错误再试也是白试，直接停 */
function isFatal(kind: string): boolean {
  return kind === 'aborted' || kind === 'auth' || kind === 'config'
}

export async function runJob(options: RunOptions): Promise<AiJob> {
  const { job, config, messages, onUpdate } = options
  if (controllers.has(job.id)) return job

  const controller = new AbortController()
  controllers.set(job.id, controller)

  job.status = 'running'
  job.error = ''
  const notify = () => onUpdate?.({ ...job })

  /* 每 0.5 秒把当前进度写回数据库。写得很勤，但一条记录只有几十 KB，无感 */
  const timer = setInterval(() => {
    void jobs.saveJob({ ...job, updatedAt: Date.now() })
  }, 500)

  let lastError: unknown = null
  let finished = false

  try {
    for (let round = 0; round <= MAX_AUTO_RETRY; round += 1) {
      const base = job.output
      try {
        const text = await chatStream({
          config,
          model: job.model,
          messages,
          signal: controller.signal,
          continueFrom: base,
          onDelta: (_chunk, full) => {
            job.output = base + full
            notify()
          },
        })
        job.output = base + text
        finished = true
        lastError = null
        break
      } catch (error) {
        lastError = error
        const kind = error instanceof AiError ? error.kind : 'server'
        if (isFatal(kind)) break
        if (round < MAX_AUTO_RETRY) {
          job.error = `第 ${round + 1} 次中断，正在接着写…`
          notify()
          await sleep(1200 * (round + 1))
        }
      }
    }
  } finally {
    clearInterval(timer)
    controllers.delete(job.id)
  }

  job.updatedAt = Date.now()

  if (finished) {
    job.status = 'done'
    job.error = ''
  } else {
    const kind = lastError instanceof AiError ? lastError.kind : 'server'
    const message = lastError ? describeAiError(lastError) : '没有拿到内容'
    job.attempts += 1
    if (kind === 'aborted') {
      job.status = 'paused'
      job.error = job.output ? '已停下，已经写好的部分留着' : '已停下'
    } else {
      job.status = 'error'
      job.error = job.output ? `${message}（已写好的部分留着，可以接着写）` : message
    }
  }

  await jobs.saveJob({ ...job })
  onUpdate?.({ ...job })
  return job
}

/** 把已经收到的内容当作半截回复，接着往下写 */
export async function continueJob(
  job: AiJob,
  config: AiConfig,
  messages: ChatMessage[],
  onUpdate?: (job: AiJob) => void
): Promise<AiJob> {
  return runJob({ job, config, messages, onUpdate })
}

/** 清掉内容重新跑一遍 */
export async function restartJob(
  job: AiJob,
  config: AiConfig,
  messages: ChatMessage[],
  onUpdate?: (job: AiJob) => void
): Promise<AiJob> {
  const fresh: AiJob = { ...job, output: '', error: '', status: 'queued' }
  return runJob({ job: fresh, config, messages, onUpdate })
}
