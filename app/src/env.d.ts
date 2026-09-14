/**
 * 构建期注入的常量。
 *
 * `__APP_VERSION__` 由 `vite.config.ts` 的 `define` 从 `package.json` 的 version 填进来，
 * 所以设置页底部显示的版本号永远跟发布版本一致，不会像以前那样手抄到跑偏。
 */
declare const __APP_VERSION__: string
