import * as idb from './idb'
import { uid } from './id'
import { countChars } from './text'
import type {
  AiJob,
  AliasCandidate,
  AppSettings,
  Book,
  Card,
  CardKind,
  Chapter,
  ChapterPlan,
  DistillChunk,
  DistillJob,
  DistillRef,
  ProjectState,
  Volume,
} from './types'
import { DEFAULT_BRIEF, DEFAULT_PROJECT, DEFAULT_SETTINGS, planId } from './types'

/**
 * 生成不重复 id。实现在 `./id`，这里只是转出去 ——
 * 老的引用（`import { uid } from './store'`）继续有效。
 */
export { uid }

/* ---------------------------------------------------------------- 书 */

export async function listBooks(): Promise<Book[]> {
  const books = await idb.getAll<Book>('books')
  return books.sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function getBook(id: string): Promise<Book | undefined> {
  return idb.getOne<Book>('books', id)
}

async function patchBook(id: string, patch: Partial<Book>): Promise<void> {
  const book = await getBook(id)
  if (!book) return
  await idb.putOne('books', { ...book, ...patch, updatedAt: Date.now() })
}

export async function touchBook(id: string): Promise<void> {
  await patchBook(id, {})
}

export async function createBook(title: string, author = ''): Promise<Book> {
  const now = Date.now()
  const book: Book = {
    id: uid(),
    title: title.trim() || '未命名作品',
    author: author.trim(),
    createdAt: now,
    updatedAt: now,
    chars: 0,
    chapterCount: 1,
    volumeCount: 1,
  }
  const volume: Volume = {
    id: uid(),
    bookId: book.id,
    title: '第一卷',
    summary: '',
    order: 0,
    updatedAt: now,
  }
  const chapter: Chapter = {
    id: uid(),
    bookId: book.id,
    volumeId: volume.id,
    title: '第一章',
    content: '',
    summary: '',
    order: 0,
    updatedAt: now,
    chars: 0,
  }
  await idb.putOne('books', book)
  await idb.putOne('volumes', volume)
  await idb.putOne('chapters', chapter)
  return book
}

export async function updateBookInfo(
  id: string,
  patch: { title?: string; author?: string }
): Promise<void> {
  await patchBook(id, patch)
}

export async function deleteBook(id: string): Promise<void> {
  const [volumes, chapters, cards, jobs, plans] = await Promise.all([
    idb.getAllBy<Volume>('volumes', 'bookId', id),
    idb.getAllBy<Chapter>('chapters', 'bookId', id),
    idb.getAllBy<Card>('cards', 'bookId', id),
    idb.getAllBy<AiJob>('jobs', 'bookId', id),
    idb.getAllBy<ChapterPlan>('plans', 'bookId', id),
  ])
  await idb.delMany(
    'volumes',
    volumes.map((v) => v.id)
  )
  await idb.delMany(
    'chapters',
    chapters.map((c) => c.id)
  )
  await idb.delMany(
    'cards',
    cards.map((c) => c.id)
  )
  await idb.delMany(
    'jobs',
    jobs.map((j) => j.id)
  )
  await idb.delMany(
    'plans',
    plans.map((p) => p.id)
  )
  await idb.delOne('projects', id)
  await idb.delOne('books', id)
}

/* ---------------------------------------------------------------- 卷 */

export async function listVolumes(bookId: string): Promise<Volume[]> {
  const volumes = await idb.getAllBy<Volume>('volumes', 'bookId', bookId)
  return volumes.sort((a, b) => a.order - b.order)
}

export async function createVolume(bookId: string, title?: string): Promise<Volume> {
  const volumes = await listVolumes(bookId)
  const volume: Volume = {
    id: uid(),
    bookId,
    title: title?.trim() || '新的一卷',
    summary: '',
    order: volumes.length,
    updatedAt: Date.now(),
  }
  await idb.putOne('volumes', volume)
  await patchBook(bookId, { volumeCount: volumes.length + 1 })
  return volume
}

export async function saveVolume(
  id: string,
  patch: Partial<Pick<Volume, 'title' | 'summary'>>
): Promise<void> {
  const volume = await idb.getOne<Volume>('volumes', id)
  if (!volume) return
  await idb.putOne('volumes', { ...volume, ...patch, updatedAt: Date.now() })
}

export async function deleteVolume(volumeId: string): Promise<void> {
  const volume = await idb.getOne<Volume>('volumes', volumeId)
  if (!volume) return
  const chapters = await idb.getAllBy<Chapter>('chapters', 'bookId', volume.bookId)
  const inside = chapters.filter((c) => c.volumeId === volumeId)
  await idb.delMany(
    'chapters',
    inside.map((c) => c.id)
  )
  await idb.delOne('volumes', volumeId)

  const rest = await listVolumes(volume.bookId)
  await idb.putMany(
    'volumes',
    rest.map((v, index) => ({ ...v, order: index }))
  )
  const remainingChapters = chapters.filter((c) => c.volumeId !== volumeId)
  const totalChars = remainingChapters.reduce((sum, c) => sum + (c.chars ?? 0), 0)
  await patchBook(volume.bookId, {
    volumeCount: rest.length,
    chapterCount: remainingChapters.length,
    chars: totalChars,
  })
}

export async function moveVolume(volumeId: string, direction: 'up' | 'down'): Promise<void> {
  const volume = await idb.getOne<Volume>('volumes', volumeId)
  if (!volume) return
  const volumes = await listVolumes(volume.bookId)
  const index = volumes.findIndex((v) => v.id === volumeId)
  const target = direction === 'up' ? index - 1 : index + 1
  if (index < 0 || target < 0 || target >= volumes.length) return
  const swapped = [...volumes]
  ;[swapped[index], swapped[target]] = [swapped[target], swapped[index]]
  await idb.putMany(
    'volumes',
    swapped.map((v, i) => ({ ...v, order: i }))
  )
}

/* ---------------------------------------------------------------- 章 */

export async function listChapters(bookId: string): Promise<Chapter[]> {
  const chapters = await idb.getAllBy<Chapter>('chapters', 'bookId', bookId)
  return chapters.sort((a, b) => a.order - b.order)
}

/**
 * 按真实阅读顺序排好章节：先比卷序，再比卷内序。
 *
 * **章节号 = 这个数组的下标 + 1**，全 App 统一按这个口径算（AI 的细纲、作业、进度指针
 * 用的都是这个章号）。注意 `listChapters` 只按卷内 order 排，多卷时会串，
 * 要章号就一定用这个。
 */
export async function listChaptersInOrder(bookId: string): Promise<Chapter[]> {
  const [chapters, volumes] = await Promise.all([listChapters(bookId), listVolumes(bookId)])
  const volumeOrder = new Map(volumes.map((volume) => [volume.id, volume.order]))
  return [...chapters].sort((a, b) => {
    const va = volumeOrder.get(a.volumeId) ?? 0
    const vb = volumeOrder.get(b.volumeId) ?? 0
    return va - vb || a.order - b.order
  })
}

/**
 * 取第 N 章（N 从 1 起，按阅读顺序数）。书里不够就补出来。
 *
 * 新建的书只有一章，但 AI 主笔可能已经排到第 7 章了。没有这个函数就会出现
 * 「AI 写好了却没地方存」。补出来的章放在最后一卷，标题就写「第 N 章」。
 */
export async function ensureChapterAt(bookId: string, chapterNo: number): Promise<Chapter | undefined> {
  if (!Number.isFinite(chapterNo) || chapterNo < 1) return undefined
  const ordered = await listChaptersInOrder(bookId)
  if (ordered.length >= chapterNo) return ordered[chapterNo - 1]

  let volumes = await listVolumes(bookId)
  if (volumes.length === 0) volumes = [await createVolume(bookId, '第一卷')]
  const volume = volumes[volumes.length - 1]
  const inVolume = (await listChapters(bookId)).filter((c) => c.volumeId === volume.id)

  let last = ordered[ordered.length - 1]
  for (let no = ordered.length + 1; no <= chapterNo; no += 1) {
    const chapter: Chapter = {
      id: uid(),
      bookId,
      volumeId: volume.id,
      title: `第 ${no} 章`,
      content: '',
      summary: '',
      order: inVolume.length + (no - ordered.length - 1),
      updatedAt: Date.now(),
      chars: 0,
    }
    await idb.putOne('chapters', chapter)
    last = chapter
  }
  const total = (await listChapters(bookId)).length
  await patchBook(bookId, { chapterCount: total })
  return last
}

/** 存 AI 写好的初稿。**不进正文**——正文要等「润色归档」那一环点过头才写。 */
export async function saveChapterDraft(
  id: string,
  draft: string,
  title?: string
): Promise<void> {
  const chapter = await getChapter(id)
  if (!chapter) return
  const next = title?.trim() ? title.trim() : chapter.title
  await idb.putOne('chapters', { ...chapter, draft, title: next, updatedAt: Date.now() })
  await patchBook(chapter.bookId, {})
}

export async function getChapter(id: string): Promise<Chapter | undefined> {
  return idb.getOne<Chapter>('chapters', id)
}

export async function createChapter(bookId: string, volumeId: string): Promise<Chapter> {
  const chapters = await listChapters(bookId)
  const inVolume = chapters.filter((c) => c.volumeId === volumeId)
  const chapter: Chapter = {
    id: uid(),
    bookId,
    volumeId,
    title: '新的一章',
    content: '',
    summary: '',
    order: inVolume.length,
    updatedAt: Date.now(),
    chars: 0,
  }
  await idb.putOne('chapters', chapter)
  await patchBook(bookId, { chapterCount: chapters.length + 1 })
  return chapter
}

export async function saveChapterContent(id: string, content: string): Promise<void> {
  const chapter = await getChapter(id)
  if (!chapter) return
  if (chapter.content === content) return
  const chars = countChars(content)
  await idb.putOne('chapters', { ...chapter, content, chars, updatedAt: Date.now() })
  const book = await getBook(chapter.bookId)
  if (book) {
    const delta = chars - (chapter.chars ?? 0)
    await idb.putOne('books', {
      ...book,
      chars: Math.max(0, (book.chars ?? 0) + delta),
      updatedAt: Date.now(),
    })
  }
}

export async function saveChapterMeta(
  id: string,
  patch: Partial<Pick<Chapter, 'title' | 'summary' | 'volumeId'>>
): Promise<void> {
  const chapter = await getChapter(id)
  if (!chapter) return
  await idb.putOne('chapters', { ...chapter, ...patch, updatedAt: Date.now() })
}

export async function deleteChapter(chapterId: string): Promise<void> {
  const chapter = await getChapter(chapterId)
  if (!chapter) return
  await idb.delOne('chapters', chapterId)
  const all = await listChapters(chapter.bookId)
  const siblings = all.filter((c) => c.volumeId === chapter.volumeId)
  await idb.putMany(
    'chapters',
    siblings.map((c, index) => ({ ...c, order: index }))
  )
  const remaining = all.filter((c) => c.id !== chapterId)
  await patchBook(chapter.bookId, {
    chapterCount: remaining.length,
    chars: remaining.reduce((sum, c) => sum + (c.chars ?? 0), 0),
  })
}

export async function moveChapter(chapterId: string, direction: 'up' | 'down'): Promise<void> {
  const chapter = await getChapter(chapterId)
  if (!chapter) return
  const all = await listChapters(chapter.bookId)
  const siblings = all.filter((c) => c.volumeId === chapter.volumeId)
  const index = siblings.findIndex((c) => c.id === chapterId)
  const target = direction === 'up' ? index - 1 : index + 1
  if (index < 0 || target < 0 || target >= siblings.length) return
  const swapped = [...siblings]
  ;[swapped[index], swapped[target]] = [swapped[target], swapped[index]]
  await idb.putMany(
    'chapters',
    swapped.map((c, i) => ({ ...c, order: i }))
  )
}

/** 把一章挪到相邻的卷末尾 */
export async function moveChapterToAdjacentVolume(
  chapterId: string,
  direction: 'prev' | 'next'
): Promise<void> {
  const chapter = await getChapter(chapterId)
  if (!chapter) return
  const volumes = await listVolumes(chapter.bookId)
  const index = volumes.findIndex((v) => v.id === chapter.volumeId)
  const target = direction === 'prev' ? index - 1 : index + 1
  if (index < 0 || target < 0 || target >= volumes.length) return
  const targetVolume = volumes[target]
  const all = await listChapters(chapter.bookId)

  const oldSiblings = all.filter((c) => c.volumeId === chapter.volumeId && c.id !== chapterId)
  await idb.putMany(
    'chapters',
    oldSiblings.map((c, i) => ({ ...c, order: i }))
  )

  const newSiblings = all.filter((c) => c.volumeId === targetVolume.id)
  await idb.putOne('chapters', {
    ...chapter,
    volumeId: targetVolume.id,
    order: newSiblings.length,
    updatedAt: Date.now(),
  })
}

/* ---------------------------------------------------------------- 卡片 */

export async function listCards(bookId: string): Promise<Card[]> {
  const cards = await idb.getAllBy<Card>('cards', 'bookId', bookId)
  return cards.sort((a, b) => a.order - b.order)
}

export async function createCard(
  bookId: string,
  kind: CardKind,
  title: string,
  body = ''
): Promise<Card> {
  const cards = await listCards(bookId)
  const sameKind = cards.filter((c) => c.kind === kind)
  const card: Card = {
    id: uid(),
    bookId,
    kind,
    title: title.trim() || '未命名',
    body,
    order: sameKind.length,
    updatedAt: Date.now(),
  }
  await idb.putOne('cards', card)
  await touchBook(bookId)
  return card
}

export async function saveCard(
  id: string,
  patch: Partial<Pick<Card, 'title' | 'body'>>
): Promise<void> {
  const card = await idb.getOne<Card>('cards', id)
  if (!card) return
  await idb.putOne('cards', { ...card, ...patch, updatedAt: Date.now() })
  await touchBook(card.bookId)
}

export async function deleteCard(id: string): Promise<void> {
  const card = await idb.getOne<Card>('cards', id)
  if (!card) return
  await idb.delOne('cards', id)
  const cards = await listCards(card.bookId)
  const siblings = cards.filter((c) => c.kind === card.kind)
  await idb.putMany(
    'cards',
    siblings.map((c, index) => ({ ...c, order: index }))
  )
  await touchBook(card.bookId)
}

export async function moveCard(cardId: string, direction: 'up' | 'down'): Promise<void> {
  const card = await idb.getOne<Card>('cards', cardId)
  if (!card) return
  const cards = await listCards(card.bookId)
  const siblings = cards.filter((c) => c.kind === card.kind)
  const index = siblings.findIndex((c) => c.id === cardId)
  const target = direction === 'up' ? index - 1 : index + 1
  if (index < 0 || target < 0 || target >= siblings.length) return
  const swapped = [...siblings]
  ;[swapped[index], swapped[target]] = [swapped[target], swapped[index]]
  await idb.putMany(
    'cards',
    swapped.map((c, i) => ({ ...c, order: i }))
  )
}

/* ---------------------------------------------------------------- 设置与备份 */

interface MetaRecord<T> {
  key: string
  value: T
}

export async function getMeta<T>(key: string, fallback: T): Promise<T> {
  const record = await idb.getOne<MetaRecord<T>>('meta', key)
  return record ? record.value : fallback
}

export async function setMeta<T>(key: string, value: T): Promise<void> {
  await idb.putOne<MetaRecord<T>>('meta', { key, value })
}

/** 删掉一条 meta。用于「策划」会话这类一次性的草稿（建完书就该清掉） */
export async function deleteMeta(key: string): Promise<void> {
  await idb.delOne('meta', key)
}

export async function loadSettings(): Promise<AppSettings> {
  const saved = await getMeta<Partial<AppSettings>>('settings', {})
  return { ...DEFAULT_SETTINGS, ...saved }
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  await setMeta('settings', settings)
}

export interface BackupPayload {
  app: 'moxia'
  version: number
  exportedAt: string
  books: Book[]
  volumes: Volume[]
  chapters: Chapter[]
  cards: Card[]
  /** v2 起才有：创作项目的立项信息与进度 */
  projects?: ProjectState[]
  /** v2 起才有：每章的细纲与连续性记忆 */
  plans?: ChapterPlan[]
  /**
   * ★ v3 起才有：蒸馏参照库。
   *
   * ⚠️ **这三个字段必须是可选的**。老备份（version 2）里没有它们，
   * 如果写成必填，导入老备份时 `isBackup` 通不过、或者后面取到 `undefined` 崩掉。
   * 当初加 `projects` / `plans` 时踩过同一个坑，别再来一次。
   */
  distills?: DistillJob[]
  distillChunks?: DistillChunk[]
  distillRefs?: DistillRef[]
  aliases?: AliasCandidate[]
}

/** ★ 备份里会带上、也会被「覆盖导入」清掉的那几张表 */
const BACKUP_BASE_STORES: idb.StoreName[] = [
  'books',
  'volumes',
  'chapters',
  'cards',
  'jobs',
  'projects',
  'plans',
]
const DISTILL_STORES: idb.StoreName[] = [
  'distills',
  'distillChunks',
  'distillRefs',
  'distillAliases',
]

export async function exportBackup(): Promise<string> {
  const [books, volumes, chapters, cards, projects, plans] = await Promise.all([
    idb.getAll<Book>('books'),
    idb.getAll<Volume>('volumes'),
    idb.getAll<Chapter>('chapters'),
    idb.getAll<Card>('cards'),
    idb.getAll<ProjectState>('projects'),
    idb.getAll<ChapterPlan>('plans'),
  ])
  const [distills, distillChunks, distillRefs, aliases] = await Promise.all([
    idb.getAll<DistillJob>('distills'),
    idb.getAll<DistillChunk>('distillChunks'),
    idb.getAll<DistillRef>('distillRefs'),
    idb.getAll<AliasCandidate>('distillAliases'),
  ])
  const payload: BackupPayload = {
    app: 'moxia',
    version: 3,
    exportedAt: new Date().toISOString(),
    books,
    volumes,
    chapters,
    cards,
    projects,
    plans,
    distills,
    distillChunks,
    distillRefs,
    aliases,
  }
  return JSON.stringify(payload, null, 2)
}

function isBackup(value: unknown): value is BackupPayload {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<BackupPayload>
  return (
    candidate.app === 'moxia' &&
    Array.isArray(candidate.books) &&
    Array.isArray(candidate.volumes) &&
    Array.isArray(candidate.chapters)
  )
}

export async function importBackup(json: string, mode: 'replace' | 'merge'): Promise<number> {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    throw new Error('这个文件不是墨匣的备份（无法解析）')
  }
  if (!isBackup(parsed)) throw new Error('这个文件不是墨匣的备份（格式不对）')

  const books = parsed.books
  const volumes = parsed.volumes
  const chapters = parsed.chapters
  const cards = Array.isArray(parsed.cards) ? parsed.cards : []
  const projects = Array.isArray(parsed.projects) ? parsed.projects : []
  const plans = Array.isArray(parsed.plans) ? parsed.plans : []

  /*
   * ★ 参照库单独处理（v0.6.0 加）。
   *
   * `hasDistill` 这个判断很要紧：**老备份（version 2）里根本没有参照库**。
   * 如果不管三七二十一就把参照库清掉，用户拿一份旧备份来恢复，
   * **辛苦蒸馏出来的资料就没了**（备份里没有可以还原的数据）。
   * → 所以只有备份里**确实带**参照库数据时，才动那几张表。
   */
  const hasDistill =
    Array.isArray(parsed.distills) ||
    Array.isArray(parsed.distillRefs) ||
    Array.isArray(parsed.distillChunks)

  if (mode === 'replace') {
    await idb.wipe(hasDistill ? [...BACKUP_BASE_STORES, ...DISTILL_STORES] : BACKUP_BASE_STORES)
  } else {
    const existing = await listBooks()
    const existingIds = new Set(existing.map((b) => b.id))
    const clash = books.filter((b) => existingIds.has(b.id))
    if (clash.length > 0) {
      throw new Error('备份里的作品和现有作品重复，请改用「覆盖导入」')
    }
  }

  await idb.putMany('books', books)
  await idb.putMany('volumes', volumes)
  await idb.putMany('chapters', chapters)
  if (cards.length > 0) await idb.putMany('cards', cards)
  if (projects.length > 0) await idb.putMany('projects', projects)
  if (plans.length > 0) await idb.putMany('plans', plans)

  if (Array.isArray(parsed.distills) && parsed.distills.length > 0) {
    await idb.putMany('distills', parsed.distills)
  }
  if (Array.isArray(parsed.distillChunks) && parsed.distillChunks.length > 0) {
    await idb.putMany('distillChunks', parsed.distillChunks)
  }
  if (Array.isArray(parsed.distillRefs) && parsed.distillRefs.length > 0) {
    await idb.putMany('distillRefs', parsed.distillRefs)
  }
  if (Array.isArray(parsed.aliases) && parsed.aliases.length > 0) {
    await idb.putMany('distillAliases', parsed.aliases)
  }
  return books.length
}

export async function clearAllData(): Promise<void> {
  await idb.wipe(['books', 'volumes', 'chapters', 'cards', 'jobs', 'projects', 'plans'])
}

export async function storageEstimate(): Promise<string> {
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const estimate = await navigator.storage.estimate()
      const used = estimate.usage ?? 0
      if (used < 1024 * 1024) return `${(used / 1024).toFixed(0)} KB`
      return `${(used / 1024 / 1024).toFixed(1)} MB`
    }
  } catch {
    /* 忽略 */
  }
  return '未知'
}

/* ---------------------------------------------------------------- 创作项目 */

export async function getProject(bookId: string): Promise<ProjectState> {
  const saved = await idb.getOne<ProjectState>('projects', bookId)
  if (!saved) {
    return { ...DEFAULT_PROJECT, bookId, brief: { ...DEFAULT_BRIEF } }
  }
  return {
    ...DEFAULT_PROJECT,
    ...saved,
    brief: { ...DEFAULT_BRIEF, ...saved.brief },
    review: { ...DEFAULT_PROJECT.review, ...saved.review },
  }
}

export async function saveProject(project: ProjectState): Promise<ProjectState> {
  const next: ProjectState = { ...project, updatedAt: Date.now() }
  await idb.putOne('projects', next)
  return next
}

/** 立项信息有没有填过（至少填了类型或一句话故事才算立过项） */
export function isBriefFilled(project: ProjectState): boolean {
  const brief = project.brief
  return Boolean(brief.genre.trim() || brief.logline.trim())
}

export async function getPlan(bookId: string, chapterNo: number): Promise<ChapterPlan | undefined> {
  return idb.getOne<ChapterPlan>('plans', planId(bookId, chapterNo))
}

export async function savePlan(plan: ChapterPlan): Promise<void> {
  await idb.putOne('plans', { ...plan, updatedAt: Date.now() })
}

export async function listPlans(bookId: string): Promise<ChapterPlan[]> {
  const plans = await idb.getAllBy<ChapterPlan>('plans', 'bookId', bookId)
  return plans.sort((a, b) => a.chapterNo - b.chapterNo)
}

/** 这本书的细纲覆盖到第几章（连续覆盖的最大章号） */
export async function outlineReach(bookId: string): Promise<number> {
  const plans = await listPlans(bookId)
  const withOutline = plans.filter((plan) => plan.outline.trim().length > 0)
  let reach = 0
  for (const plan of withOutline) {
    if (plan.chapterNo === reach + 1) reach = plan.chapterNo
    else if (plan.chapterNo > reach) break
  }
  return reach
}

/**
 * 存这一章的连续性记忆卡。
 *
 * ★ 只动 `memory`，**不碰 `outline`**：细纲和记忆共用 `plans` 表的一条记录，
 * 整体覆盖会把细纲抹掉（记忆那一环经常在细纲之后很久才跑）。
 * 章还没有记录时就新建一条，细纲留空——细纲为空不算进「细纲覆盖到第几章」。
 */
export async function saveChapterMemory(
  bookId: string,
  chapterNo: number,
  memory: string
): Promise<void> {
  const existing = await getPlan(bookId, chapterNo)
  await savePlan({
    id: planId(bookId, chapterNo),
    bookId,
    chapterNo,
    outline: existing?.outline ?? '',
    memory,
    updatedAt: Date.now(),
  })
}

/* ------------------------------------------------------------ 蒸馏参照库 */

/*
 * ★ 参照库**不属于任何一本书** —— 所以这些函数都不带 `bookId`。
 *
 * 这是领导 2026-09-20 定下的关键设计：别人的书里的人物、设定**不能混进您新书的卡片**，
 * 混进去就成了"套皮"（抄袭）。参照库独立存放，只能被"查阅"。
 * 详见 `docs/v3-蒸馏方案.md` 的 1.1 与 §九。
 */

export async function listDistills(): Promise<DistillJob[]> {
  const jobs = await idb.getAll<DistillJob>('distills')
  return jobs.sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function getDistill(id: string): Promise<DistillJob | undefined> {
  return idb.getOne<DistillJob>('distills', id)
}

export async function saveDistill(job: DistillJob): Promise<void> {
  await idb.putOne('distills', { ...job, updatedAt: Date.now() })
}

/** 删一份参照库（连带它的块、参照条目、别名候选） */
export async function deleteDistill(id: string): Promise<void> {
  const [chunks, refs, aliases] = await Promise.all([
    idb.getAllBy<DistillChunk>('distillChunks', 'distillId', id),
    idb.getAllBy<DistillRef>('distillRefs', 'distillId', id),
    idb.getAllBy<AliasCandidate>('distillAliases', 'distillId', id),
  ])
  await idb.delMany('distillChunks', chunks.map((c) => c.id))
  await idb.delMany('distillRefs', refs.map((r) => r.id))
  await idb.delMany('distillAliases', aliases.map((a) => a.id))
  await idb.delOne('distills', id)
}

export function distillChunkId(distillId: string, idx: number): string {
  return `${distillId}#${idx}`
}

export async function listDistillChunks(distillId: string): Promise<DistillChunk[]> {
  const chunks = await idb.getAllBy<DistillChunk>('distillChunks', 'distillId', distillId)
  return chunks.sort((a, b) => a.idx - b.idx)
}

export async function getDistillChunk(
  distillId: string,
  idx: number
): Promise<DistillChunk | undefined> {
  return idb.getOne<DistillChunk>('distillChunks', distillChunkId(distillId, idx))
}

export async function saveDistillChunk(chunk: DistillChunk): Promise<void> {
  await idb.putOne('distillChunks', { ...chunk, updatedAt: Date.now() })
}

/** 一次落一批块（切完块之后用，比一块一块存快得多） */
export async function saveDistillChunks(chunks: DistillChunk[]): Promise<void> {
  if (chunks.length === 0) return
  await idb.putMany('distillChunks', chunks)
}

export async function listDistillRefs(distillId: string): Promise<DistillRef[]> {
  return idb.getAllBy<DistillRef>('distillRefs', 'distillId', distillId)
}

export async function saveDistillRef(ref: DistillRef): Promise<void> {
  await idb.putOne('distillRefs', { ...ref, updatedAt: Date.now() })
}

export async function saveDistillRefs(refs: DistillRef[]): Promise<void> {
  if (refs.length === 0) return
  await idb.putMany('distillRefs', refs)
}

export async function deleteDistillRef(id: string): Promise<void> {
  await idb.delOne('distillRefs', id)
}

/**
 * ★ 主笔要参考时取的那一份：**所有参照库里、已经被领导收下的条目**。
 *
 * 只取 `acceptedAt` 有值的 —— 没点「收下」的不算数（墨匣铁律）。
 * 至于「哪些能进提示词」，由 `lib/distill/inject.ts` 按 `borrow` 再筛一遍
 * （D/E 级永远不进）。
 *
 * ⚠️ **被别名归并吸收掉的条目（`absorbedInto`）要排掉。**
 * 它们还在库里（为的是能拆开还原），但它们的内容已经并进留下的那一条了 ——
 * 不排掉的话，同一个人会被喂两遍，白占提示词的字数上限。
 */
export async function listAcceptedRefs(): Promise<DistillRef[]> {
  const all = await idb.getAll<DistillRef>('distillRefs')
  return all.filter((ref) => Boolean(ref.acceptedAt) && !ref.absorbedInto)
}

export async function listAliasCandidates(distillId: string): Promise<AliasCandidate[]> {
  return idb.getAllBy<AliasCandidate>('distillAliases', 'distillId', distillId)
}

export async function saveAliasCandidate(candidate: AliasCandidate): Promise<void> {
  await idb.putOne('distillAliases', { ...candidate, updatedAt: Date.now() })
}

export async function saveAliasCandidates(candidates: AliasCandidate[]): Promise<void> {
  if (candidates.length === 0) return
  await idb.putMany('distillAliases', candidates)
}
