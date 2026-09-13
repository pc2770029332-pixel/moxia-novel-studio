import { useSyncExternalStore } from 'react'
import { loadSettings, saveSettings } from './store'
import { DEFAULT_SETTINGS, type AppSettings } from './types'

let current: AppSettings = DEFAULT_SETTINGS
let started = false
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

function snapshot(): AppSettings {
  return current
}

export async function initSettings(): Promise<void> {
  if (started) return
  started = true
  try {
    const saved = await loadSettings()
    current = saved
    emit()
  } catch {
    /* 读不到就用默认值 */
  }
}

export function updateSettings(patch: Partial<AppSettings>): void {
  current = { ...current, ...patch }
  emit()
  void saveSettings(current)
}

export function useSettings(): AppSettings {
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

/** 把主题、字号等设置写到 <html> 上，CSS 变量负责其余的事 */
export function applySettingsToDocument(settings: AppSettings): void {
  const root = document.documentElement
  const prefersDark =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  const theme = settings.theme === 'auto' ? (prefersDark ? 'dark' : 'light') : settings.theme
  root.dataset.theme = theme
  root.style.setProperty('--editor-font-size', `${settings.fontSize}px`)
  root.style.setProperty('--editor-line-height', String(settings.lineHeight))
  root.style.setProperty(
    '--editor-font-family',
    settings.fontFamily === 'serif'
      ? 'var(--font-serif)'
      : 'var(--font-sans)'
  )
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#141412' : '#f7f6f3')
}
