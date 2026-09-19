/**
 * 「把文件交给用户」的唯一落点。
 *
 * **为什么要有这个模块**（v0.4.1，领导 2026-09-19 报的）：
 * 以前导出走 `downloadFile()`——`<a download>` + `blob:` URL。
 * 但 **Capacitor 的 WebView 不处理 `blob:`**，所以在 App 里点「导出整库备份」
 * 一点反应都没有，也不报错。**静默失败，最难查的那种。**
 *
 * 现在的做法：App 里把内容写进应用缓存目录，再弹**系统分享面板**——
 * 领导可以选「保存到文件」、直接发给微信、或者发邮件。
 * 网页版保持原样（浏览器下载）。
 *
 * ⚠️ 跟 `keepAwake` / `foregroundService` 一样：**不 import 插件包**，
 * 走 `window.Capacitor.Plugins`。不 import 就不进 `site/` 产物，网页版自动 no-op。
 * （`Filesystem` / `Share` 两个插件装的是 Capacitor 8 系，`cap sync` 时自动注册。）
 */

import { downloadFile } from './text'
import { nativePlugin } from './nativeBridge'

interface FilesystemPlugin {
  writeFile(options: {
    path: string
    data: string
    directory: string
    encoding: string
    recursive?: boolean
  }): Promise<{ uri: string }>
}

interface SharePlugin {
  share(options: {
    title?: string
    text?: string
    url?: string
    files?: string[]
    dialogTitle?: string
  }): Promise<unknown>
}

/** 测试用：把原生插件和下载函数换掉，好在 node 里跑断言 */
export interface SaveRuntime {
  filesystem: FilesystemPlugin | null
  share: SharePlugin | null
  download: (filename: string, content: string, mime: string) => void
}

/** 应用缓存目录：不需要任何存储权限，卸载时自动清掉 */
const CACHE_DIR = 'CACHE'
const UTF8 = 'utf8'

let runtime: SaveRuntime | null = null

function currentRuntime(): SaveRuntime {
  if (!runtime) {
    runtime = {
      filesystem: nativePlugin<FilesystemPlugin>('Filesystem', 'writeFile'),
      share: nativePlugin<SharePlugin>('Share', 'share'),
      download: downloadFile,
    }
  }
  return runtime
}

export function __setSaveRuntimeForTest(next: SaveRuntime | null): void {
  runtime = next
}

export interface SaveRequest {
  /** 文件名（含扩展名）。会直接写进缓存目录 */
  filename: string
  content: string
  /** 网页版下载时用；App 版走分享面板，用不到 */
  mime: string
  /** 分享面板顶上那句话，例如「导出 Markdown」 */
  dialogTitle: string
}

/**
 * 把一份内容交到用户手里。
 *
 * 返回 `'share'` = App 版，已经弹出系统分享面板；
 * 返回 `'download'` = 网页版，浏览器已经开始下载。
 *
 * ⚠️ `share.share()` 在安卓上是「面板弹出来了」就 resolve，**不代表用户选完了**。
 * 用户点返回键也不会报错——所以这里没有「已取消」这个分支，别去猜。
 */
export async function saveToUser(request: SaveRequest): Promise<'share' | 'download'> {
  const { filesystem, share, download } = currentRuntime()

  if (filesystem && share) {
    const { uri } = await filesystem.writeFile({
      path: request.filename,
      data: request.content,
      directory: CACHE_DIR,
      encoding: UTF8,
      recursive: true,
    })
    await share.share({
      title: request.filename,
      files: [uri],
      dialogTitle: request.dialogTitle,
    })
    return 'share'
  }

  download(request.filename, request.content, request.mime)
  return 'download'
}

/** 两种路子给用户看的话，调用方拼自己的前缀就行 */
export const SAVE_HINT: Record<'share' | 'download', string> = {
  share: '已弹出分享面板：选「保存到文件」就能存到手机上',
  download: '已开始下载，去浏览器的下载目录找',
}
