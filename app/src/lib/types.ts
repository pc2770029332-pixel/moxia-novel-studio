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
  /** AI 写好的初稿，还没润色归档 */
  draft?: string
  /** 领导手动改过这一章，AI 的记忆要以这个版本为准 */
  manualEdited?: boolean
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

/**
 * 流水线上的 AI 角色，每个可以单独配一个模型。
 *
 * ⚠️ `ideator`（策划）**不在六环里**：它不进 `jobs` 表、不产生作业、也不参与调度。
 * 它只在「新建作品」时跟领导聊几句，把想法提炼成创作任务书（见 `lib/ideate.ts`）。
 * 所以 `ROLE_OF_JOB_KIND` 里**没有**它——那是六个环节的换算表，别往里加。
 */
export type AiRole =
  | 'ideator'
  | 'outline'
  | 'planner'
  | 'detailer'
  | 'writer'
  | 'polisher'
  | 'memory'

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
    key: 'ideator',
    label: '策划',
    duty: '跟你聊几句，把想法变成创作任务书',
    hint: '建议用对话自然的模型；只在新建作品时聊一轮，很省',
  },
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
  /**
   * 各角色单独用的网关地址，空串表示跟随默认。
   *
   * 为什么要能分开配：不同环节的活儿性质不一样——记忆官只做摘要，走便宜的网关就够；
   * 主笔写正文要文笔，值得走贵的。两个网关的密钥往往也不一样，所以密钥也能分开配。
   */
  roleBaseUrls: Record<AiRole, string>
  /** 各角色单独用的密钥，空串表示跟随默认 */
  roleApiKeys: Record<AiRole, string>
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
    ideator: '',
    outline: '',
    planner: '',
    detailer: '',
    writer: '',
    polisher: '',
    memory: '',
  },
  roleBaseUrls: {
    ideator: '',
    outline: '',
    planner: '',
    detailer: '',
    writer: '',
    polisher: '',
    memory: '',
  },
  roleApiKeys: {
    ideator: '',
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
  /**
   * 领导点过「收下」的时间。没这个标记 = 这份成果还没落进正式数据。
   *
   * ⚠️ 别拿 `status === 'done'` 代替它：跑完的那一刻状态就是 done 了，
   * 但那时**还没点「收下」**。两个含义不同的东西混在一起用，就会出现
   * 「跑完没点收下、离开页面再回来，成果在界面上凭空消失」的毛病（v0.3.10 修）。
   */
  acceptedAt?: number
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

/**
 * 作业的「环节」→ 配置里的「角色」。
 *
 * 两套名字有两处不一样，别想当然：
 * - 细纲作业叫 `chapter-outline`，配置里的角色叫 `detailer`（细纲师）
 * - 本卷规划作业叫 `volume-plan`，配置里的角色叫 `planner`（规划师）
 *
 * ⚠️ 这是「按环节换网关 / 换密钥 / 换模型」的**唯一依据**。
 * 以后加环节时，这里漏一项，那个环节就会悄悄用默认配置（不报错，但配的东西不生效）。
 */
export const ROLE_OF_JOB_KIND: Record<AiJobKind, AiRole> = {
  outline: 'outline',
  'volume-plan': 'planner',
  'chapter-outline': 'detailer',
  draft: 'writer',
  polish: 'polisher',
  memory: 'memory',
}

/* -------------------------------------------------------------- 创作项目 */

/** 立项时填的信息，也就是这本书的「创作任务书」 */
export interface ProjectBrief {
  genre: string
  logline: string
  audience: string
  style: string
  theme: string
  extra: string
  reference: string
  totalWords: number
  totalChapters: number
  wordsPerChapter: number
}

export const DEFAULT_BRIEF: ProjectBrief = {
  genre: '',
  logline: '',
  audience: '',
  style: '',
  theme: '',
  extra: '',
  reference: '',
  totalWords: 200000,
  totalChapters: 100,
  wordsPerChapter: 2000,
}

/** 流水线上的环节 */
export type StageKey =
  | 'outline'
  | 'volume-plan'
  | 'chapter-outline'
  | 'draft'
  | 'polish'
  | 'memory'

export interface StageInfo {
  key: StageKey
  label: string
  duty: string
  frequency: string
  role: AiRole
}

export const STAGES: StageInfo[] = [
  {
    key: 'outline',
    label: '全书大纲',
    duty: '主线 · 人物命运 · 分卷 · 结局',
    frequency: '每本书一次',
    role: 'outline',
  },
  {
    key: 'volume-plan',
    label: '本卷规划',
    duty: '这一卷的事件、场景与节奏',
    frequency: '每卷一次',
    role: 'planner',
  },
  {
    key: 'chapter-outline',
    label: '章节细纲',
    duty: '一次 3 章，细到能直接下笔',
    frequency: '反复跑',
    role: 'detailer',
  },
  {
    key: 'draft',
    label: '主笔创作',
    duty: '按细纲写正文，定风格与字数',
    frequency: '每章一次',
    role: 'writer',
  },
  {
    key: 'polish',
    label: '润色归档',
    duty: '去 AI 味 · 补字数 · 定稿入正文',
    frequency: '每章一次',
    role: 'polisher',
  },
  {
    key: 'memory',
    label: '连续性记忆',
    duty: '记人物状态与未回收伏笔',
    frequency: '每章一次',
    role: 'memory',
  },
]

/** 一个创作项目的全部状态 */
export interface ProjectState {
  bookId: string
  brief: ProjectBrief
  /** 全自动：一路跑到底，不打断 */
  auto: boolean
  /** 各环节是否停下来等人工审核 */
  review: Record<StageKey, boolean>
  /** 全书大纲正文 */
  outline: string
  /** 本卷规划正文 */
  volumePlan: string
  /** 本卷规划对应第几卷，从 1 起；0 表示还没做 */
  volumePlanFor: number
  updatedAt: number
}

export const DEFAULT_PROJECT: Omit<ProjectState, 'bookId'> = {
  brief: DEFAULT_BRIEF,
  auto: false,
  review: {
    outline: true,
    'volume-plan': false,
    'chapter-outline': true,
    draft: true,
    polish: true,
    memory: false,
  },
  outline: '',
  volumePlan: '',
  volumePlanFor: 0,
  updatedAt: 0,
}

/** 单章的细纲与连续性记忆 */
export interface ChapterPlan {
  id: string
  bookId: string
  chapterNo: number
  /** 这一章的细纲，主笔照着它写 */
  outline: string
  /** 这一章读完后压出来的记忆卡 */
  memory: string
  updatedAt: number
}

export function planId(bookId: string, chapterNo: number): string {
  return `${bookId}#${chapterNo}`
}
