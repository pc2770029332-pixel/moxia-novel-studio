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
