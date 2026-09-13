export interface Book {
  id: string
  title: string
  author: string
  createdAt: number
  updatedAt: number
  /** 全书字数（不含空白），由章节保存时增量维护 */
  chars: number
  chapterCount: number
  volumeCount: number
}

export interface Volume {
  id: string
  bookId: string
  title: string
  summary: string
  /** 卷在书中的顺序，从 0 开始 */
  order: number
  updatedAt: number
}

export interface Chapter {
  id: string
  bookId: string
  volumeId: string
  title: string
  content: string
  summary: string
  /** 章在本卷内的顺序，从 0 开始 */
  order: number
  updatedAt: number
  chars: number
}

export type CardKind = 'character' | 'world' | 'idea'

export interface Card {
  id: string
  bookId: string
  kind: CardKind
  title: string
  body: string
  /** 同类卡片内的顺序 */
  order: number
  updatedAt: number
}

export interface AppSettings {
  theme: 'auto' | 'light' | 'dark'
  fontSize: number
  lineHeight: number
  fontFamily: 'sans' | 'serif'
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'auto',
  fontSize: 17,
  lineHeight: 1.9,
  fontFamily: 'serif',
}

export const CARD_KIND_LABEL: Record<CardKind, string> = {
  character: '人物',
  world: '世界观',
  idea: '灵感',
}

/* ------------------------------------------------------------------ AI 创作 */

/** 流水线上的六个 AI 角色，每个可以单独配一个模型 */
export type AiRole = 'outline' | 'planner' | 'detailer' | 'writer' | 'polisher' | 'memory'

export interface AiRoleInfo {
  key: AiRole
  label: string
  /** 这个角色负责干什么，用大白话写在设置页里 */
  duty: string
  /** 挑模型的建议 */
  hint: string
}

export const AI_ROLES: AiRoleInfo[] = [
  {
    key: 'outline',
    label: '大纲师',
    duty: '排全书主线、人物命运、分卷与结局',
    hint: '建议用最强的推理模型，一本书只跑一次',
  },
  {
    key: 'planner',
    label: '规划师',
    duty: '把当前这一卷的事件、场景、节奏排细',
    hint: '建议用推理强的模型',
  },
  {
    key: 'detailer',
    label: '细纲师',
    duty: '一次把 3 章写到能直接开笔',
    hint: '建议用推理强的模型',
  },
  {
    key: 'writer',
    label: '主笔',
    duty: '按细纲写正文，定下全书风格与字数',
    hint: '建议用文笔最好的模型，成品质量靠它',
  },
  {
    key: 'polisher',
    label: '润色师',
    duty: '去掉 AI 味、补字数、查前后矛盾',
    hint: '建议用文笔好又便宜的模型，每章都跑',
  },
  {
    key: 'memory',
    label: '记忆官',
    duty: '每章压缩出人物状态与未回收伏笔',
    hint: '建议用最便宜的模型，只做摘要',
  },
]

export interface AiConfig {
  /** 网关地址，例如 https://example.com/v1 */
  baseUrl: string
  /** 密钥，只存在这台手机里 */
  apiKey: string
  /** 默认模型：某个角色没单独指定时用它 */
  defaultModel: string
  /** 各角色单独指定的模型名，空串表示跟随默认 */
  roleModels: Record<AiRole, string>
  temperature: number
  /** 单次输出上限。推理模型会先花掉一部分额度思考，给少了正文会是空的 */
  maxTokens: number
  /** 单次请求超时，单位秒 */
  timeout: number
}

export const DEFAULT_AI_CONFIG: AiConfig = {
  baseUrl: '',
  apiKey: '',
  defaultModel: '',
  roleModels: {
    outline: '',
    planner: '',
    detailer: '',
    writer: '',
    polisher: '',
    memory: '',
  },
  temperature: 0.8,
  maxTokens: 32000,
  timeout: 600,
}

/** 一次 AI 作业负责的环节 */
export type AiJobKind =
  | 'outline'
  | 'volume-plan'
  | 'chapter-outline'
  | 'draft'
  | 'polish'
  | 'memory'

export type AiJobStatus = 'queued' | 'running' | 'paused' | 'done' | 'error'

export interface AiJob {
  id: string
  bookId: string
  kind: AiJobKind
  /** 本作业负责的章节号，从 1 开始；细纲指这一批的起始章 */
  chapterNo: number
  /** 覆盖几章：细纲是 3，其余是 1 */
  span: number
  status: AiJobStatus
  /** 已经收到的文本。边收边存，断线续跑全靠它 */
  output: string
  /** 送给模型的完整输入，重试时不必重新装配 */
  prompt: string
  /** 实际使用的模型名 */
  model: string
  error: string
  /** 已经自动重试过几次 */
  attempts: number
  createdAt: number
  updatedAt: number
}

export const JOB_KIND_LABEL: Record<AiJobKind, string> = {
  outline: '全书大纲',
  'volume-plan': '本卷规划',
  'chapter-outline': '章节细纲',
  draft: '主笔创作',
  polish: '润色归档',
  memory: '连续性记忆',
}
