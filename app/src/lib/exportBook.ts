import { exportBackup, getBook, listChapters, listVolumes } from './store'
import {
  buildOutline,
  downloadFile,
  errorMessage,
  makeMarkdown,
  makePlainText,
  safeFilename,
  todayStamp,
} from './text'

export type ExportMode = 'md' | 'txt' | 'copy'

export async function exportBook(bookId: string, mode: ExportMode): Promise<string> {
  const book = await getBook(bookId)
  if (!book) throw new Error('找不到这部作品')
  const [volumes, chapters] = await Promise.all([listVolumes(bookId), listChapters(bookId)])
  if (chapters.length === 0) throw new Error('这部作品还没有章节')
  const groups = buildOutline(volumes, chapters)
  const base = `${safeFilename(book.title)}-${todayStamp()}`

  if (mode === 'md') {
    downloadFile(`${base}.md`, makeMarkdown(book, groups), 'text/markdown')
    return '已生成 Markdown 文件'
  }
  if (mode === 'txt') {
    downloadFile(`${base}.txt`, makePlainText(book, groups), 'text/plain')
    return '已生成纯文本文件'
  }
  await copyText(makePlainText(book, groups))
  return '全书已复制，可粘贴到别处'
}

export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      /* 降级到下面的老办法 */
    }
  }
  const area = document.createElement('textarea')
  area.value = text
  area.style.position = 'fixed'
  area.style.top = '-2000px'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  document.execCommand('copy')
  document.body.removeChild(area)
}

export async function downloadBackupFile(): Promise<string> {
  const json = await exportBackup()
  downloadFile(`墨匣备份-${todayStamp()}.json`, json, 'application/json')
  return '备份文件已生成，请妥善保存'
}

export function pickBackupFile(): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'application/json,.json,text/plain'
    input.style.display = 'none'
    document.body.appendChild(input)
    input.onchange = () => {
      const file = input.files && input.files[0]
      document.body.removeChild(input)
      if (!file) {
        reject(new Error('没有选择文件'))
        return
      }
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result ?? ''))
      reader.onerror = () => reject(new Error('读取文件失败'))
      reader.readAsText(file)
    }
    input.click()
  })
}

export function describeError(error: unknown): string {
  return errorMessage(error)
}
