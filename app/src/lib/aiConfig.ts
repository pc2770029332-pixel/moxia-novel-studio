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
let pending: Promise<void> | null = null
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

/**
 * 读一次配置。
 *
 * ⚠️ **可以重复调用，而且重复调用会等第一次读完再返回。**
 * 以前用 `if (started) return` 挡重复调用，结果是第二个调用方立刻拿到
 * 「还没读出来」的空配置，据此判断「领导没配 AI」，界面就会误报。
 * （「策划」页要在挂载时判断配没配，正好踩到这个。）
 */
export function initAiConfig(): Promise<void> {
  if (!pending) pending = load()
  return pending
}

async function load(): Promise<void> {
  try {
    const saved = await getMeta<Partial<AiConfig>>(META_KEY, {})
    /* ⚠️ 三个 Record 都要跟默认值合并：手机上存的旧配置里没有新增的字段，
       不合并的话 `config.roleBaseUrls[role]` 会读到 undefined，一取 .trim() 就崩。 */
    current = {
      ...DEFAULT_AI_CONFIG,
      ...saved,
      roleModels: { ...DEFAULT_AI_CONFIG.roleModels, ...(saved.roleModels ?? {}) },
      roleBaseUrls: { ...DEFAULT_AI_CONFIG.roleBaseUrls, ...(saved.roleBaseUrls ?? {}) },
      roleApiKeys: { ...DEFAULT_AI_CONFIG.roleApiKeys, ...(saved.roleApiKeys ?? {}) },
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

/** 给某一个环节单独指定网关（传空串 = 恢复成跟随默认） */
export function setRoleBaseUrl(role: AiRole, baseUrl: string): void {
  updateAiConfig({ roleBaseUrls: { ...current.roleBaseUrls, [role]: baseUrl } })
}

/** 给某一个环节单独指定密钥（传空串 = 恢复成跟随默认） */
export function setRoleApiKey(role: AiRole, apiKey: string): void {
  updateAiConfig({ roleApiKeys: { ...current.roleApiKeys, [role]: apiKey } })
}

export function useAiConfig(): AiConfig {
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

/** 当前配置（不在 React 里的时候用，比如跑作业、写验收脚本） */
export function currentAiConfig(): AiConfig {
  return current
}

/** 某个环节实际会用的模型名：角色单独配了就用它，否则用默认 */
export function modelForRole(config: AiConfig, role: AiRole): string {
  return config.roleModels[role].trim() || config.defaultModel.trim()
}

/**
 * 某个环节实际会用的网关地址：单独配了就用它，否则用默认的。
 *
 * ★ **逐项回落**，这是「保证连通性」的关键：只要没单独填，就一定拿到默认那套，
 * 跟以前完全一样。所以加这项功能不会把原来能跑的配置弄坏。
 */
export function baseUrlForRole(config: AiConfig, role: AiRole): string {
  return (config.roleBaseUrls?.[role] ?? '').trim() || config.baseUrl.trim()
}

/** 某个环节实际会用的密钥：单独配了就用它，否则用默认的 */
export function apiKeyForRole(config: AiConfig, role: AiRole): string {
  return (config.roleApiKeys?.[role] ?? '').trim() || config.apiKey.trim()
}

/**
 * 把「这一环该用哪套网关 / 密钥」盖到配置上，得到一份可以直接拿去发请求的配置。
 *
 * ★ 这是「不同环节用不同网关 / 密钥」的**唯一落点**：`runner.runJob()` 发请求前调它。
 * 所以五个环节一起生效，不用每个环节各改一遍。
 */
export function endpointForRole(config: AiConfig, role: AiRole): AiConfig {
  const baseUrl = baseUrlForRole(config, role)
  const apiKey = apiKeyForRole(config, role)
  if (baseUrl === config.baseUrl.trim() && apiKey === config.apiKey.trim()) return config
  return { ...config, baseUrl, apiKey }
}

/** 这一环单独配了网关或密钥没有 */
export function hasOwnEndpoint(config: AiConfig, role: AiRole): boolean {
  return Boolean(
    (config.roleBaseUrls?.[role] ?? '').trim() || (config.roleApiKeys?.[role] ?? '').trim()
  )
}

/**
 * 这一环的网关 / 密钥有没有「填一半」。
 *
 * 填一半不是错误（缺的那项会借默认的），但很可能不是领导的本意——
 * 比如他换了网关却忘了换密钥，请求就会拿着旧密钥打到新网关上，报「密钥不对」，
 * 他会以为是程序坏了。所以在设置页上主动说一句。
 */
export function roleEndpointWarning(config: AiConfig, role: AiRole): string {
  const url = (config.roleBaseUrls?.[role] ?? '').trim()
  const key = (config.roleApiKeys?.[role] ?? '').trim()
  if (url && !key) {
    return '只填了网关：密钥会用上面那套默认的。如果这个网关要另一个密钥，记得补上，不然会报「密钥不对」'
  }
  if (key && !url) {
    return '只填了密钥：网关会用上面那套默认的。如果这个密钥属于另一个网关，记得把网关也填上'
  }
  return ''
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

/** 导出备份时用的脱敏版本：去掉默认密钥和各环节单独配的密钥 */
export function aiConfigForBackup(config: AiConfig): Omit<AiConfig, 'apiKey' | 'roleApiKeys'> {
  const { apiKey: _apiKey, roleApiKeys: _roleApiKeys, ...rest } = config
  return rest
}
