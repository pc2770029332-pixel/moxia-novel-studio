import type { AppSettings } from './types'

/** 主题在 localStorage 里的键名。首屏脚本（index.html）也要用同一个名字。 */
export const THEME_STORAGE_KEY = 'moxia.theme'

export type ResolvedTheme = 'light' | 'dark'

/** 把设置里的主题（可能是 auto）解析成实际的明 / 暗 */
export function resolveTheme(setting: AppSettings['theme']): ResolvedTheme {
  if (setting === 'light' || setting === 'dark') return setting
  const prefersDark =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  return prefersDark ? 'dark' : 'light'
}

/**
 * 把主题写到 <html> 上。
 *
 * ★ 关键在于同时设置 color-scheme。
 *
 * 安卓上的 Chrome / 国产浏览器有一套「自动深色」(Auto Dark Theme)：
 * 页面如果**没有**声明 color-scheme，浏览器就认为这是个「只有浅色」的网页，
 * 于是自己动手把它压暗。
 * 后果就是用户选了「浅色」，屏幕却是黑的，跟「深色」看起来几乎一样。
 *
 * 声明成 only light / only dark，等于告诉浏览器：
 * 「这个页面的明暗我自己会画，你别插手。」浏览器就不会再自动反色了。
 * 顺带也让输入框、滑块、滚动条这些系统控件跟着主题走。
 */
export function applyThemeToDocument(theme: ResolvedTheme): void {
  const root = document.documentElement
  root.dataset.theme = theme
  root.style.colorScheme = theme === 'dark' ? 'only dark' : 'only light'
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#141412' : '#f7f6f3')
}

/** 把主题选择记到 localStorage，供首屏脚本在画第一帧之前读取 */
export function rememberTheme(setting: AppSettings['theme']): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, setting)
  } catch {
    /* 隐私模式 / 存储被禁用时写不进去，忽略即可 */
  }
}
