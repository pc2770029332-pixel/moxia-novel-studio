/**
 * 拿 Capacitor 原生插件的唯一入口。
 *
 * ## 为什么不 `import` 插件包
 * 这些插件包（`@capacitor-community/keep-awake`、
 * `@capawesome-team/capacitor-android-foreground-service`…）是**安卓壳（仓库根目录）的依赖**，
 * 网页版（`app/`）不该依赖它们。而且一旦 import 就会被打进 `site/` 的产物
 * （实测多出两个 chunk），网页版和线上那份也跟着变脏。
 *
 * Capacitor 的原生桥**自己会把插件挂到 `window.Capacitor.Plugins` 上**——
 * 见 `@capacitor/android` 的 `JSExport.getPluginJS()`：
 * `var p = (a.Plugins = a.Plugins || {})` 然后按插件名逐个生成方法。
 * 所以能拿到这个对象就一定能调，**一行 import 都不用**。
 *
 * ## 网页版怎么办
 * 网页里没有 `window.Capacitor` → 返回 `null` → 调用方静默 no-op。
 * 网页版、无头验收环境都走这条路，**绝不会因为「不在 App 里」而报错**。
 *
 * ⚠️ 用之前**去插件源码里核对方法名和返回字段名**，别照名字猜。
 * （踩过：`KeepAwake.isSupported()` 返回的是 `{ isSupported: true }`，
 * 按 `{ supported: true }` 写的话功能会**永远静默不生效**。）
 */

interface CapacitorGlobal {
  isNativePlatform?: () => boolean
  Plugins?: Record<string, unknown>
}

/**
 * 取一个原生插件；网页版 / 没有这个插件时返回 `null`。
 *
 * @param name   插件名（`@CapacitorPlugin(name = "...")` 里那个，也是 `Capacitor.Plugins` 的键）
 * @param probe  一个必然存在的方法名，用来确认拿到的不是半个空壳
 */
export function nativePlugin<T extends object>(name: string, probe: keyof T & string): T | null {
  const cap = (globalThis as { Capacitor?: CapacitorGlobal }).Capacitor
  if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) return null
  const plugin = cap.Plugins?.[name] as T | undefined
  if (!plugin || typeof (plugin as Record<string, unknown>)[probe] !== 'function') return null
  return plugin
}

/** 现在是不是跑在安卓 App 里（网页版返回 false） */
export function isNativeApp(): boolean {
  const cap = (globalThis as { Capacitor?: CapacitorGlobal }).Capacitor
  return Boolean(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform())
}
