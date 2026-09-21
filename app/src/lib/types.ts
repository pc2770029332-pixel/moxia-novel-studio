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
 * ⚠️ `ideator`（策划）和 `distiller`（蒸馏师）**都不在六环里**：
 * 它们不进 `jobs` 表、不产生作业、也不参与调度。
 * - `ideator` 只在「新建作品」时跟领导聊几句，把想法提炼成创作任务书（见 `lib/ideate.ts`）。
 * - `distiller` 只在「导入参考书」时干活，把别人的书写法整理成参照库（见 `lib/distill/`）。
 * 所以 `ROLE_OF_JOB_KIND` 里**没有**它们——那是六个环节的换算表，别往里加。
 *
 * ★ 为什么蒸馏要单独一个角色、不蹭「记忆官」：蒸馏是**几百次批量调用**，
 * 跟每章一次的摘要完全不是一个量级。蹭用的话，领导把记忆官指向便宜模型后，
 * 蒸馏会拿同一个便宜模型跑一整本书，结果可能一塌糊涂，而他根本想不到是这里。
 */
export type AiRole =
  | 'ideator'
  | 'distiller'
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
    key: 'distiller',
    label: '蒸馏师',
    duty: '把参考书里的写法整理成参照库（导入别人的书时用）',
    hint: '要跑几百次，建议用便宜的模型；但它得**肯老实照抄原文**，太爱发挥的不行',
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
    distiller: '',
    outline: '',
    planner: '',
    detailer: '',
    writer: '',
    polisher: '',
    memory: '',
  },
  roleBaseUrls: {
    ideator: '',
    distiller: '',
    outline: '',
    planner: '',
    detailer: '',
    writer: '',
    polisher: '',
    memory: '',
  },
  roleApiKeys: {
    ideator: '',
    distiller: '',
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

/* ------------------------------------------------------------ 蒸馏参照库 */

/**
 * 「蒸馏」—— 喂一本同题材的小说进去，抽出一套**写法参照库**。
 *
 * ★ 三条设计决定（领导 2026-09-20 定的，改之前先读 `docs/v3-蒸馏方案.md`）：
 *
 * 1. **不是续写**。参照库**独立存放、不属于任何一本书**（所以 `DistillJob` 没有 `bookId`）。
 *    目的只有一个：您开新书时，AI 写到相似场面能回头参考原书是怎么处理的。
 * 2. **产物是「写法参照」不是「设定库」**。核心两类是 `scene`（场景范文 + 好在哪）
 *    和 `causal`（处境 → 行为 → 为什么说得通），它们直指「情节不成立、对话不像人话」。
 * 3. **必须分类**。按「场景类型 × 叙事功能」两条轴索引，写正文时才能按需挑出对的几条。
 */

export type DistillDepth = 'fast' | 'standard' | 'deep'

export const DISTILL_DEPTH_LABEL: Record<DistillDepth, string> = {
  fast: '快（只抽人物 + 世界观 + 场景范文）',
  standard: '标准（再加因果链和情节节点）',
  deep: '精（同一块抽两遍取并集 + 逐条溯源校验）',
}

export const DISTILL_DEPTH_HINT: Record<DistillDepth, string> = {
  fast: '先看看这本书的料够不够。不建议拿它当正式参考。',
  standard: '真的要用它开新书就选这个。多抽「因果链」和「情节节点」，还会提炼「结构参照」。',
  deep: '这本书是您的主参照，愿意多花钱。同一块抽两遍再把两次的结果并起来，漏的能补回来一些。花的钱和时间是标准档的两倍。',
}

export type DistillStatus = 'queued' | 'running' | 'paused' | 'done' | 'error'

export const DISTILL_STATUS_LABEL: Record<DistillStatus, string> = {
  queued: '排队中',
  running: '正在蒸馏',
  paused: '已暂停',
  done: '蒸馏完成',
  error: '出错了',
}

/** 蒸馏跑批的进度阶段 */
export type DistillPhase = '分块' | '抽取' | '合并' | '结构提炼' | '完成'

export interface DistillJob {
  id: string
  /** 原书名（从文件名或正文里认出来的，可改） */
  sourceTitle: string
  status: DistillStatus
  phase: DistillPhase
  depth: DistillDepth
  /** 用的块大小（字），切不出章节时的滑窗参数 */
  chunkSize: number
  /** 重叠多少字 —— 步长 = chunkSize - overlap，别写错（见 split.ts） */
  overlap: number
  /** 切章方式：按章切还是滑窗 */
  splitMode: 'chapter' | 'window'
  totalChunks: number
  doneChunks: number
  /** 抽取失败、跑完仍没抽成的块号（可以单独重跑） */
  failedChunks: number[]
  error: string
  createdAt: number
  updatedAt: number
  finishedAt?: number
}

/** 一块原文 + 它的抽取结果（断点续跑和溯源都靠它） */
export interface DistillChunk {
  /** `<distillId>#<序号>` */
  id: string
  distillId: string
  /** 从 1 开始 */
  idx: number
  /** 位置标记，如「第 12 章」或「片段 3」 */
  marker: string
  /** 原文 */
  text: string
  /** 模型原始返回，出问题时能翻出来看 */
  raw: string
  /** 解析后的结构化结果（宽容解析的产物） */
  parsed: DistillChunkPayload | null
  status: 'pending' | 'done' | 'error'
  attempts: number
  error: string
  updatedAt: number
}

/** 一块抽出来的原始素材（还没合并、还没定级） */
export interface DistillChunkPayload {
  characters: RawCharacter[]
  world: RawWorld[]
  scenes: RawScene[]
  causals: RawCausal[]
  events: RawEvent[]
}

export interface RawCharacter {
  name: string
  role: string
  traits: string[]
  deeds: string[]
  quote: string
}

export interface RawWorld {
  item: string
  kind: string
  quote: string
}

export interface RawScene {
  sceneType: string
  func: string
  situation: string
  /** 逐字抄的原文片段，300~800 字 */
  excerpt: string
  /** ★ 这段好在哪、值得学什么 —— 没有这一句，主笔看了也学不会 */
  craft: string
}

export interface RawCausal {
  situation: string
  behavior: string
  why: string
  consequence: string
  quote: string
}

export interface RawEvent {
  summary: string
  characters: string[]
  quote: string
}

/** 参照条目的类别 */
export type DistillRefKind = 'character' | 'world' | 'scene' | 'causal' | 'structure' | 'event'

export const DISTILL_REF_KIND_LABEL: Record<DistillRefKind, string> = {
  character: '人物参照',
  world: '世界观参照',
  scene: '场景范文',
  causal: '因果链',
  structure: '结构参照',
  event: '情节节点',
}

/**
 * ★ 可借用度（领导 2026-09-20 定的抄袭红线）。
 *
 * **借「怎么写」是学习；借「写了什么」是抄袭。**
 * A/B/C 是绿的，可以进提示词；D/E 只存进参照库给您自己看，**永远不进提示词**。
 */
export type BorrowLevel = 'A' | 'B' | 'C' | 'D' | 'E'

export interface BorrowInfo {
  level: BorrowLevel
  label: string
  /** 借的是什么 */
  what: string
  /** 能不能进主笔的提示词 */
  canInject: boolean
}

export const BORROW_LEVELS: BorrowInfo[] = [
  {
    level: 'A',
    label: '结构层',
    what: '三幕节奏、钩子位置、卷末怎么收线',
    canInject: true,
  },
  {
    level: 'B',
    label: '母题层',
    what: '冲突模式、人物功能位、处境到行为的因果',
    canInject: true,
  },
  {
    level: 'C',
    label: '写法层',
    what: '这种场面怎么下笔：对话节奏、心理描写密度',
    canInject: true,
  },
  {
    level: 'D',
    label: '设定层',
    what: '具体的组织名、能力体系、世界观元素',
    canInject: false,
  },
  {
    level: 'E',
    label: '情节层',
    what: '具体的事件链：因为 A 所以 B 导致 C',
    canInject: false,
  },
]

/**
 * 类别 → 可借用度。**这张表就是抄袭红线的落地**。
 *
 * ⚠️ 别把 `event` 改成能注入 —— 情节链是「表达」，照搬就是抄袭（见 `docs/v3-蒸馏方案.md` §九）。
 * `event` 的价值在于**被二次提炼成 `structure`**（钩子位置、反派出场点、卷末收线方式），
 * 提炼完就从 E 级变成 A 级了。这是「抄情节」变「学结构」的关键一步。
 */
export const BORROW_OF_KIND: Record<DistillRefKind, BorrowLevel> = {
  structure: 'A',
  character: 'B',
  causal: 'B',
  scene: 'C',
  world: 'D',
  event: 'E',
}

/** 一条参照条目 */
export interface DistillRef {
  id: string
  distillId: string
  kind: DistillRefKind
  /** 可借用度。★ 只有 A/B/C 能进主笔的提示词 */
  borrow: BorrowLevel
  /** 一句话标题（列表里显示这个） */
  title: string
  /** 这条讲的是什么处境 / 这个人物是谁 */
  situation: string
  /** 正文：场景范文是原文片段；因果链是「行为 + 为什么」；人物是性格与言行 */
  body: string
  /** ★ 可借鉴的写法。只有 scene 有，但它是最值钱的一句 */
  craft: string
  /** 场景类型（两条轴之一，只有 scene 用） */
  sceneType: string
  /** 叙事功能（两条轴之一，只有 scene 用） */
  func: string
  /** 人物别名 */
  alias: string[]
  /** 世界观条目的细分类：势力 / 地点 / 规则 / 名词 */
  worldKind: string
  /** 因果链的四段 */
  causal: { behavior: string; why: string; consequence: string } | null
  /** ★ 溯源：这条是从哪段原文来的。点条目能回去看 */
  sources: RefSource[]
  /** 引用在原文里找得到吗。找不到 = 模型编的，默认不收 */
  verified: boolean
  /** 合并历史（将来想拆开还能拆） */
  mergedFrom: string[]
  /** 领导点过「收下」的时间。没有 = 还没落进正式参照库 */
  acceptedAt?: number
  /**
   * ★ 领导**亲手改过**这条的时间。
   *
   * 有它就表示「这条的内容以领导的版本为准」—— 重新整理参照库时
   * **不会被新抽出来的候选冲掉**（见 `run.ts` 的 `rebuildRefs`）。
   * 没有它，领导花时间改的东西会在下一次重建时悄无声息地消失。
   */
  editedAt?: number
  /**
   * ★ 被并进哪一条了（别名归并）。**不是删除。**
   *
   * 有值的条目不再出现在审核列表里、也不进提示词，但它**还在库里** ——
   * 领导点「拆开」就能原样还原。原来的做法是直接删掉，他点错一次就找不回来了。
   */
  absorbedInto?: string
  updatedAt: number
}

export interface RefSource {
  /** 第几块（1 起） */
  chunkIdx: number
  /** 位置标记，如「第 12 章」 */
  marker: string
  /** 逐字引用 */
  quote: string
}

/** AI 提出、等领导点头的别名归并候选 */
export interface AliasCandidate {
  id: string
  distillId: string
  names: string[]
  confidence: 'high' | 'medium'
  reason: string
  /** 'pending' 等领导点；'accepted' 合了；'rejected' 不合 */
  decision: 'pending' | 'accepted' | 'rejected'
  /** 合了之后留下的是哪一条（点「拆开」时要用它） */
  mergedRefId?: string
  /** 什么时候合的（合并历史里按时间倒序显示） */
  decidedAt?: number
  updatedAt: number
}

/* -------------------------------------------------- 蒸馏：两条轴的分类表 */

export interface SceneTypeInfo {
  /** 场景类型的名字，也是存进 `DistillRef.sceneType` 的值 */
  name: string
  /** 归在哪一大类下（只在界面上分组用） */
  group: string
  /**
   * ★ 匹配用的触发词。
   *
   * 主笔写某一章之前，拿本章细纲去这里找 —— 命中哪个场景类型，
   * 就从参照库里挑那个类型的范文注入。**这是「按需参考」的入口**。
   */
  keys: string[]
}

export const SCENE_TYPES: SceneTypeInfo[] = [
  { name: '谈判', group: '对话', keys: ['谈判', '条件', '让步', '交换', '筹码', '交易'] },
  { name: '审讯', group: '对话', keys: ['审讯', '审问', '盘问', '质问', '套话', '逼问'] },
  { name: '试探', group: '对话', keys: ['试探', '探口风', '摸底', '打探', '旁敲侧击'] },
  { name: '争吵', group: '对话', keys: ['争吵', '吵架', '翻脸', '争执', '吵起来'] },
  { name: '表白', group: '对话', keys: ['表白', '告白', '示爱', '袒露心意'] },
  { name: '日常闲聊', group: '对话', keys: ['闲聊', '闲谈', '日常', '吃饭', '喝茶', '聊天'] },
  { name: '电话', group: '对话', keys: ['电话', '打电话', '通话', '来电'] },
  { name: '肢体冲突', group: '冲突', keys: ['打斗', '动手', '交手', '搏斗', '厮打', '拳脚'] },
  { name: '追逐', group: '冲突', keys: ['追逐', '逃跑', '追捕', '狂奔', '甩掉'] },
  { name: '对峙', group: '冲突', keys: ['对峙', '僵持', '剑拔弩张', '针锋相对'] },
  { name: '威胁', group: '冲突', keys: ['威胁', '恐吓', '警告', '要挟'] },
  { name: '反击', group: '冲突', keys: ['反击', '反杀', '翻盘', '反将一军'] },
  { name: '内心挣扎', group: '心理', keys: ['内心', '挣扎', '犹豫', '纠结', '动摇'] },
  { name: '回忆闪回', group: '心理', keys: ['回忆', '闪回', '想起', '往事', '记忆'] },
  { name: '做决定', group: '心理', keys: ['决定', '下定决心', '选择', '取舍'] },
  { name: '崩溃', group: '心理', keys: ['崩溃', '失控', '绝望', '塌了'] },
  { name: '群戏', group: '群戏', keys: ['会议', '宴会', '众人', '现场', '满座', '围观'] },
  { name: '环境描写', group: '氛围', keys: ['环境', '景色', '天气', '街景', '房间'] },
  { name: '转场', group: '氛围', keys: ['转场', '几天后', '与此同时', '另一边'] },
]

/** 叙事功能（两条轴里的横轴） */
export const NARRATIVE_FUNCS: { name: string; keys: string[] }[] = [
  { name: '埋钩子', keys: ['悬念', '钩子', '伏笔', '留个念想'] },
  { name: '升级冲突', keys: ['升级', '加码', '激化', '恶化'] },
  { name: '反转揭示', keys: ['反转', '真相', '揭穿', '原来', '揭露'] },
  { name: '情感高点', keys: ['高潮', '爆发', '动情', '落泪'] },
  { name: '收线', keys: ['收线', '了结', '了断', '兑现'] },
  { name: '铺垫', keys: ['铺垫', '交代', '埋下'] },
  { name: '过渡', keys: ['过渡', '承接', '衔接'] },
]

/** 世界观条目的细分类（AI 抽的时候就归类，这里只做显示与校正） */
export const WORLD_KINDS = ['势力', '地点', '规则', '名词', '物品', '其他'] as const

