import { useEffect, useState } from 'react'

export type Route =
  | { name: 'shelf' }
  | { name: 'write'; bookId: string; chapterId?: string }
  | { name: 'bible'; bookId: string }
  | { name: 'settings' }

export function routeToPath(route: Route): string {
  switch (route.name) {
    case 'shelf':
      return '#/shelf'
    case 'settings':
      return '#/settings'
    case 'bible':
      return `#/bible/${encodeURIComponent(route.bookId)}`
    case 'write': {
      const base = `#/write/${encodeURIComponent(route.bookId)}`
      return route.chapterId ? `${base}/${encodeURIComponent(route.chapterId)}` : base
    }
  }
}

export function parseHash(hash: string): Route {
  const raw = (hash || '').replace(/^#/, '')
  const parts = raw.split('/').filter((piece) => piece.length > 0).map(decodeURIComponent)
  if (parts.length === 0) return { name: 'shelf' }
  switch (parts[0]) {
    case 'settings':
      return { name: 'settings' }
    case 'bible':
      return parts[1] ? { name: 'bible', bookId: parts[1] } : { name: 'shelf' }
    case 'write':
      if (!parts[1]) return { name: 'shelf' }
      return parts[2]
        ? { name: 'write', bookId: parts[1], chapterId: parts[2] }
        : { name: 'write', bookId: parts[1] }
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
