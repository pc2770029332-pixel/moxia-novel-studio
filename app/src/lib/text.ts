import type { Book, Chapter, Volume } from './types'

const CN_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九']

/** 1 → 一，11 → 十一，21 → 二十一，105 → 一百零五 */
export function cnNumber(input: number): string {
  const n = Math.floor(input)
  if (!Number.isFinite(n) || n <= 0) return String(input)
  if (n < 10) return CN_DIGITS[n]
  if (n < 20) return n === 10 ? '十' : '十' + CN_DIGITS[n % 10]
  if (n < 100) {
    const tens = Math.floor(n / 10)
    const ones = n % 10
    return CN_DIGITS[tens] + '十' + (ones ? CN_DIGITS[ones] : '')
  }
  if (n < 1000) {
    const hundreds = Math.floor(n / 100)
    const rest = n % 100
    if (rest === 0) return CN_DIGITS[hundreds] + '百'
    if (rest < 10) return CN_DIGITS[hundreds] + '百零' + CN_DIGITS[rest]
    return CN_DIGITS[hundreds] + '百' + cnNumber(rest)
  }
  return String(n)
}

/** 字数：不把空格、换行算进去 */
export function countChars(text: string): number {
  return text.replace(/\s/g, '').length
}

/** 段落数：按空行分段 */
export function countParagraphs(text: string): number {
  return text.split(/\n+/).filter((line) => line.trim().length > 0).length
}

export function formatCount(n: number): string {
  if (n < 10000) return String(n)
  const wan = n / 10000
  return (wan >= 100 ? wan.toFixed(0) : wan.toFixed(1)).replace(/\.0$/, '') + ' 万'
}

const pad = (n: number) => String(n).padStart(2, '0')

export function formatTime(ts: number): string {
  if (!ts) return ''
  const now = Date.now()
  const diff = now - ts
  if (diff < 60_000) return '刚刚'
  if (diff < 3600_000) return Math.floor(diff / 60_000) + ' 分钟前'
  const date = new Date(ts)
  const today = new Date()
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
  if (sameDay) return `今天 ${pad(date.getHours())}:${pad(date.getMinutes())}`
  const yesterday = new Date(today.getTime() - 86_400_000)
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  if (isYesterday) return `昨天 ${pad(date.getHours())}:${pad(date.getMinutes())}`
  if (date.getFullYear() === today.getFullYear())
    return `${date.getMonth() + 1} 月 ${date.getDate()} 日`
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export interface OutlineGroup {
  volume: Volume
  chapters: Chapter[]
}

/** 按卷顺序把章节分组，卷内按 order 排 */
export function buildOutline(volumes: Volume[], chapters: Chapter[]): OutlineGroup[] {
  const sortedVolumes = [...volumes].sort((a, b) => a.order - b.order)
  const groups: OutlineGroup[] = sortedVolumes.map((volume) => ({
    volume,
    chapters: chapters
      .filter((chapter) => chapter.volumeId === volume.id)
      .sort((a, b) => a.order - b.order),
  }))
  const known = new Set(sortedVolumes.map((v) => v.id))
  const orphans = chapters.filter((c) => !known.has(c.volumeId))
  if (orphans.length > 0) {
    groups.push({
      volume: {
        id: '__orphan__',
        bookId: orphans[0].bookId,
        title: '未归卷',
        summary: '',
        order: 9999,
        updatedAt: 0,
      },
      chapters: orphans.sort((a, b) => a.order - b.order),
    })
  }
  return groups
}

/** 把分组拉平成一维阅读顺序 */
export function flattenOutline(groups: OutlineGroup[]): Chapter[] {
  return groups.flatMap((group) => group.chapters)
}

export function makeMarkdown(
  book: Book,
  groups: OutlineGroup[],
  options: { withSummary?: boolean } = {}
): string {
  const lines: string[] = []
  lines.push(`# ${book.title}`)
  if (book.author) lines.push(`作者：${book.author}`)
  lines.push('')
  for (const group of groups) {
    lines.push(`## ${group.volume.title}`)
    if (options.withSummary && group.volume.summary.trim()) {
      lines.push('')
      lines.push(`> ${group.volume.summary.trim().replace(/\n/g, '\n> ')}`)
    }
    lines.push('')
    for (const chapter of group.chapters) {
      lines.push(`### ${chapter.title}`)
      lines.push('')
      if (options.withSummary && chapter.summary.trim()) {
        lines.push(`> ${chapter.summary.trim().replace(/\n/g, '\n> ')}`)
        lines.push('')
      }
      lines.push(chapter.content.trim() || '（本章尚未落笔）')
      lines.push('')
    }
  }
  return lines.join('\n')
}

export function makePlainText(book: Book, groups: OutlineGroup[]): string {
  const lines: string[] = []
  lines.push(book.title)
  if (book.author) lines.push(`作者：${book.author}`)
  lines.push('')
  for (const group of groups) {
    lines.push(group.volume.title)
    lines.push('')
    for (const chapter of group.chapters) {
      lines.push(chapter.title)
      lines.push('')
      lines.push(chapter.content.trim() || '（本章尚未落笔）')
      lines.push('')
    }
  }
  return lines.join('\n')
}

/** 触发浏览器下载；手机上会存到「下载」目录 */
export function downloadFile(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime + ';charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string' && error) return error
  return '未知错误'
}

export function safeFilename(name: string): string {
  return (name || '未命名').replace(/[\\/:*?"<>|\n\r\t]/g, '_').slice(0, 60)
}

export function todayStamp(): string {
  const date = new Date()
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
}
