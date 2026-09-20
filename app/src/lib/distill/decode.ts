/**
 * 把选中的 txt 文件读成文字。
 *
 * ★ **必须兼容 GBK。** 国内网文 txt 一大半是 GBK 编码（Windows 记事本存出来的默认就是它），
 * 按 UTF-8 硬读会读出满屏「锟斤拷」，领导会以为文件坏了、以为是程序有 bug。
 *
 * ## 怎么判断用哪种编码
 *
 * 不靠猜「有没有 BOM」，而是**数一下有多少字节不符合 UTF-8 规则**：
 *
 * | 不合法字节占比 | 判断 | 理由 |
 * |---|---|---|
 * | 0 | 就是 UTF-8 | GBK 文本整篇都符合 UTF-8 的概率低到可以忽略 |
 * | 极小（< 1%） | 是 UTF-8，只是有**个别坏字节** | 多半是下载/传输时坏了几个字节，不该整篇按 GBK 读成乱码 |
 * | 较大 | 不是 UTF-8 → 按 GBK | GBK 汉字是两字节，几乎每个都违反 UTF-8 的字节规则 |
 *
 * 中间那一行是最容易被写错的地方：只写「严格 UTF-8 解不开就按 GBK」的话，
 * **一个坏字节就会让整本书变成乱码**。所以要先数比例，再决定。
 *
 * ⚠️ 而且**不管自动认出什么，界面上都要让领导能自己换**（导入页有编码选择 + 预览）。
 * 自动判断会有错的时候，他能一眼看出来、手动改掉，比我们猜得准更重要。
 */

/** 支持手动指定的编码（界面上给领导选的就这几个） */
export const BOOK_ENCODINGS = [
  { key: 'auto', label: '自动识别（推荐）' },
  { key: 'utf-8', label: 'UTF-8' },
  { key: 'gbk', label: 'GBK / GB18030（Windows 记事本常见）' },
  { key: 'big5', label: 'Big5（中国台湾地区常见）' },
] as const

export type BookEncoding = (typeof BOOK_ENCODINGS)[number]['key']

export interface DecodeResult {
  text: string
  /** 实际用的编码，显示给领导看 */
  encoding: string
  /** 有多少字节不符合 UTF-8（0 = 完全是 UTF-8） */
  badRatio: number
}

/** UTF-8 BOM */
const BOM_UTF8 = [0xef, 0xbb, 0xbf]

/**
 * 按 UTF-8 的规则走一遍，返回「不符合规则的字节占比」。
 *
 * 这是个简化版校验器：只看字节模式对不对，不查「过长编码」「代理区」这些细节。
 * 够用了 —— 我们要的只是「这本书像不像 UTF-8」这个粗略判断。
 */
export function utf8BadRatio(bytes: Uint8Array): number {
  const n = bytes.length
  if (n === 0) return 0

  let bad = 0
  let i = 0

  while (i < n) {
    const byte = bytes[i]
    let len = 0
    if (byte < 0x80) len = 1
    else if (byte >= 0xc2 && byte <= 0xdf) len = 2
    else if (byte >= 0xe0 && byte <= 0xef) len = 3
    else if (byte >= 0xf0 && byte <= 0xf4) len = 4
    else {
      /* 0x80~0xC1、0xF5~0xFF 都不可能是 UTF-8 的首字节 */
      bad += 1
      i += 1
      continue
    }

    if (i + len > n) {
      /* 末尾被截断 */
      bad += n - i
      break
    }

    let ok = true
    for (let k = 1; k < len; k += 1) {
      if ((bytes[i + k] & 0xc0) !== 0x80) {
        ok = false
        break
      }
    }
    if (!ok) {
      bad += 1
      i += 1
      continue
    }
    i += len
  }

  return bad / n
}

/**
 * 个别坏字节的容忍线：低于它就当 UTF-8 读（宽松模式，坏字节变成替换符）。
 *
 * ★ 这个数不能拍脑袋定，要看**两边实际差多远**：
 * - 真正的 GBK 文本，不符合 UTF-8 的字节通常占 **20%~50%**
 *   （GBK 汉字两字节，几乎每个都违反 UTF-8 的字节规则）；
 * - 一个正常的 UTF-8 文件被传输弄坏，坏的也就几个到几百个字节，占比在 **1% 以下**。
 *
 * 1% 正好落在两者中间，中间那一大片空白怎么取都行 —— 取 1% 是因为它对
 * 「一本 50 万字的书坏了几百字节」这种情况够宽容，离 GBK 又还远得很。
 */
export const BAD_RATIO_TOLERANCE = 0.01

function hasBom(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && BOM_UTF8.every((byte, i) => bytes[i] === byte)
}

/** 用指定编码解。解不开返回 null，不抛 */
export function decodeWith(buffer: ArrayBuffer, encoding: string): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(buffer)
  } catch {
    return null
  }
}

/**
 * 读一本书的正文。
 *
 * `preferred` 传 'auto' 就自动判断；传具体编码就按那个解（领导在界面上手选的）。
 * 手选解不开时**退回自动判断**，不让他卡在那儿 —— 但返回值里会说清实际用了什么。
 */
export function decodeBook(buffer: ArrayBuffer, preferred: BookEncoding = 'auto'): DecodeResult {
  const bytes = new Uint8Array(buffer)
  const badRatio = utf8BadRatio(bytes)

  if (preferred !== 'auto') {
    const text = decodeWith(buffer, preferred)
    if (text !== null) {
      return { text: stripBom(text), encoding: preferred, badRatio }
    }
  }

  if (hasBom(bytes) || badRatio === 0) {
    const text = new TextDecoder('utf-8').decode(buffer)
    return { text: stripBom(text), encoding: 'utf-8', badRatio }
  }

  if (badRatio < BAD_RATIO_TOLERANCE) {
    /* 是 UTF-8，只是坏了几个字节 —— 宽松读，坏字节变替换符，其余照常 */
    const text = new TextDecoder('utf-8').decode(buffer)
    return { text: stripBom(text), encoding: 'utf-8（个别坏字节已忽略）', badRatio }
  }

  for (const encoding of ['gbk', 'big5']) {
    const text = decodeWith(buffer, encoding)
    if (text !== null) return { text: stripBom(text), encoding, badRatio }
  }

  /* 兜底：宽松 UTF-8。总比什么都不给强，界面上会显示「可能读错了」 */
  const text = new TextDecoder('utf-8').decode(buffer)
  return { text: stripBom(text), encoding: 'utf-8（可能读错了）', badRatio }
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * 从正文里猜书名。
 *
 * 优先用文件名（页面那边把 `file.name` 去掉扩展名传进来），
 * 文件名叫「未命名」「1」「新建文本文档」这类没意义的，就退回正文第一行 ——
 * 网文 txt 的第一行几乎都是书名或「《书名》 作者：某某」。
 */
export function guessTitle(fileName: string, text: string): string {
  const fromName = fileName.replace(/\.[^.]+$/, '').trim()
  const meaningful = /[\u4e00-\u9fff]/.test(fromName) && fromName.length >= 2
  if (meaningful && !/^(新建|未命名|无标题|untitled|document|text)/i.test(fromName)) {
    return fromName
  }

  const firstLine = text
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (firstLine) return firstLine.replace(/^《|》$/g, '').slice(0, 40)

  return fromName || '未命名'
}

/**
 * 预览：取中间一段，给领导看「有没有读成乱码」。
 *
 * ⚠️ 为什么取**中间**不取开头：txt 开头常常是书名、作者、简介，
 * 那部分经常是纯 ASCII 或短行，读错了也看不出来。中间才是正经正文。
 */
export function previewOf(text: string, length = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= length) return flat
  const start = Math.max(0, Math.floor(flat.length / 2) - Math.floor(length / 2))
  return flat.slice(start, start + length)
}
