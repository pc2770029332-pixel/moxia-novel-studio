/**
 * AI 配置的读写与订阅。
 *
 * 密钥只存在这台手机的本地数据库里（IndexedDB），
 * 不进代码、不进 git、也不写进导出的备份文件。
 */

import { useSyncExternalStore } from 'react'
import { getMeta, setMeta } from './store'
import { DEFAULT_AI_CONFIG, type AiConfig, type AiRole } from './types'

const META_KEY = 'ai-config'

let current: AiConfig = DEFAULT_AI_CONFIG
let started = false
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function snapshot(): AiConfig {
  return current
}

export async function initAiConfig(): Promise<void> {
  if (started) return
  started = true
  try {
    const saved = await getMeta<Partial<AiConfig>>(META_KEY, {})
    current = {
      ...DEFAULT_AI_CONFIG,
      ...saved,
      roleModels: { ...DEFAULT_AI_CONFIG.roleModels, ...(saved.roleModels ?? {}) },
    }
    emit()
  } catch {
    /* 读不到就用默认值 */
  }
}

export function updateAiConfig(patch: Partial<AiConfig>): void {
  current = { ...current, ...patch }
  emit()
  void setMeta(META_KEY, current)
}

export function setRoleModel(role: AiRole, model: string): void {
  updateAiConfig({ roleModels: { ...current.roleModels, [role]: model } })
}

export function useAiConfig(): AiConfig {
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

/** 某个环节实际会用的模型名：角色单独配了就用它，否则用默认 */
export function modelForRole(config: AiConfig, role: AiRole): string {
  return config.roleModels[role].trim() || config.defaultModel.trim()
}

/** 该填的都填了没有 */
export function isAiReady(config: AiConfig): boolean {
  return Boolean(config.baseUrl.trim() && config.apiKey.trim() && config.defaultModel.trim())
}

/** 还没配好时，告诉用户缺哪一项 */
export function missingAiField(config: AiConfig): string {
  if (!config.baseUrl.trim()) return '网关地址'
  if (!config.apiKey.trim()) return '密钥'
  if (!config.defaultModel.trim()) return '默认模型'
  return ''
}

/** 导出备份时用的脱敏版本：去掉密钥 */
export function aiConfigForBackup(config: AiConfig): Omit<AiConfig, 'apiKey'> {
  const { apiKey: _apiKey, ...rest } = config
  return rest
}
