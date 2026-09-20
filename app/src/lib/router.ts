import { useEffect, useState } from 'react'
import type { StageKey } from './types'

export type Route =
  | { name: 'shelf' }
  /**
   * 新建作品。
   *
   * 默认进「策划」聊天页（`#/new`）；`manual: true` 是原来那张填空表单
   * （`#/new/manual`），留给「我就想自己填」和 AI 没配好时的退路。
   */
  | { name: 'new'; manual?: boolean }
  | { name: 'book'; bookId: string }
  | { name: 'brief'; bookId: string }
  | { name: 'stage'; bookId: string; stage: StageKey }
  | { name: 'write'; bookId: string; chapterId?: string }
  | { name: 'bible'; bookId: string }
  | { name: 'settings' }
  /**
   * ★ 「参照库」（蒸馏）—— 和「书架」是**两套完全独立的东西**。
   *
   * 书架放的是领导自己写的书；参照库放的是**别人的书里抽出来的写法**，
   * 独立存放、不属于任何一本书（`DistillJob` 连 `bookId` 都没有）。
   * 所以路由也另起一段，不挂在 `#/book/<id>` 下面。
   */
  | { name: 'library' }
  | { name: 'distill-import' }
  | { name: 'distill-run'; distillId: string }
  | { name: 'distill-review'; distillId: string }

/** 地址里出现的环节名，认不出来就当没填 */
const STAGE_KEYS: StageKey[] = [
  'outline',
  'volume-plan',
  'chapter-outline',
  'draft',
  'polish',
  'memory',
]

export function routeToPath(route: Route): string {
  switch (route.name) {
    case 'shelf':
      return '#/shelf'
    case 'new':
      return route.manual ? '#/new/manual' : '#/new'
    case 'settings':
      return '#/settings'
    case 'book':
      return `#/book/${encodeURIComponent(route.bookId)}`
    case 'brief':
      return `#/brief/${encodeURIComponent(route.bookId)}`
    case 'stage':
      return `#/stage/${encodeURIComponent(route.bookId)}/${route.stage}`
    case 'bible':
      return `#/bible/${encodeURIComponent(route.bookId)}`
    case 'write': {
      const base = `#/write/${encodeURIComponent(route.bookId)}`
      return route.chapterId ? `${base}/${encodeURIComponent(route.chapterId)}` : base
    }
    case 'library':
      return '#/library'
    case 'distill-import':
      return '#/library/import'
    case 'distill-run':
      return `#/library/run/${encodeURIComponent(route.distillId)}`
    case 'distill-review':
      return `#/library/review/${encodeURIComponent(route.distillId)}`
  }
}

export function parseHash(hash: string): Route {
  const raw = (hash || '').replace(/^#/, '')
  const parts = raw.split('/').filter((piece) => piece.length > 0).map(decodeURIComponent)
  if (parts.length === 0) return { name: 'shelf' }
  switch (parts[0]) {
    case 'settings':
      return { name: 'settings' }
    case 'new':
      return { name: 'new', manual: parts[1] === 'manual' }
    case 'book':
      return parts[1] ? { name: 'book', bookId: parts[1] } : { name: 'shelf' }
    case 'brief':
      return parts[1] ? { name: 'brief', bookId: parts[1] } : { name: 'shelf' }
    case 'stage': {
      if (!parts[1]) return { name: 'shelf' }
      const stage = STAGE_KEYS.find((key) => key === parts[2])
      return stage
        ? { name: 'stage', bookId: parts[1], stage }
        : { name: 'book', bookId: parts[1] }
    }
    case 'bible':
      return parts[1] ? { name: 'bible', bookId: parts[1] } : { name: 'shelf' }
    case 'write':
      if (!parts[1]) return { name: 'shelf' }
      return parts[2]
        ? { name: 'write', bookId: parts[1], chapterId: parts[2] }
        : { name: 'write', bookId: parts[1] }
    case 'library': {
      if (!parts[1]) return { name: 'library' }
      if (parts[1] === 'import') return { name: 'distill-import' }
      if (!parts[2]) return { name: 'library' }
      if (parts[1] === 'run') return { name: 'distill-run', distillId: parts[2] }
      if (parts[1] === 'review') return { name: 'distill-review', distillId: parts[2] }
      return { name: 'library' }
    }
    case 'shelf':
    default:
      return { name: 'shelf' }
  }
}

export function navigate(route: Route): void {
  const path = routeToPath(route)
  if (window.location.hash === path) return
  window.location.hash = path
}

export function goBack(fallback: Route = { name: 'shelf' }): void {
  if (window.history.length > 1) {
    window.history.back()
  } else {
    navigate(fallback)
  }
}

/** 只改地址栏、不新增历史记录（例如在写作页里换章） */
export function replaceRoute(route: Route): void {
  const path = routeToPath(route)
  if (window.location.hash === path) return
  window.history.replaceState(null, '', path)
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash))
  useEffect(() => {
    const onChange = () => setRoute(parseHash(window.location.hash))
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])
  return route
}
