/**
 * 把一本书的正文切成「块」。
 *
 * 优先按章切（网文 txt 基本都是「第X章 标题」），**切不出 2 个以上标题才退化成滑窗**。
 *
 * ★ 这一块最容易写错的地方是「重叠」，见下面 `WINDOW_OVERLAP` 的注释。
 *   以前那个项目（`novelforge`）就在这里踩过：重叠声明了但从未生效，
 *   结果跨块的人物线索被从中间切断，跑完几十万字才发现。
 */

/** 滑窗的块大小（字）。4000 字约等于一个完整场景 */
export const WINDOW_SIZE = 4000

/**
 * 滑窗的重叠字数。
 *
 * ⚠️ **步长必须写成 `WINDOW_SIZE - WINDOW_OVERLAP`**。
 * 写成 `WINDOW_SIZE` 的话，重叠声明了却从未生效 —— 相邻块之间没有公共部分，
 * 一个场面正好卡在边界上就会被劈成两半，两边都抽不出完整的东西。
 * `probe_prompts.ts` 里有一条单测专门钉这件事（验相邻块有公共子串）。
 */
export const WINDOW_OVERLAP = 400

/** 给模型当指代参考的「上一块结尾」长度 */
export const PREV_TAIL = 400

/** 章标题最长多少字算标题（网文标题一般很短，太长的多半是正文） */
const MAX_HEADING = 60
/** 纯数字那种标题要更严 —— 正文里也常出现以数字开头的句子 */
const MAX_NUM_HEADING = 30

export interface BookChunk {
  /** 从 1 开始 */
  idx: number
  /** 位置标记：「第 12 章 夜谈」或「片段 3」 */
  marker: string
  text: string
}

export interface SplitResult {
  mode: 'chapter' | 'window'
  chunks: BookChunk[]
  /** 认出来的章标题（开跑前给领导看一眼，切歪了当场能发现） */
  headings: string[]
}

/* --------------------------------------------------------------- 章标题识别 */

const CN_NUM = '0-9零一二三四五六七八九十百千万两'

/** 「第X章/回/节/卷/部/篇/集」，可带前导空白与 markdown 井号 */
const RE_CHAPTER = new RegExp(`^#{0,3}\\s*第\\s*[${CN_NUM}]+\\s*[章回节卷部篇集]`)
/** Chapter 1 / CHAPTER IV */
const RE_ENGLISH = /^#{0,3}\s*chapter\s*[0-9ivxlcdm]+/i
/** 「1.」「12、」「003：」 这类 */
const RE_NUMERIC = new RegExp(`^[0-9]{1,4}\\s*[.、,，:：]\\s*\\S`)
/** 整行只有数字（有些 txt 的章标题就是这样） */
const RE_NUM_ONLY = /^[0-9]{1,4}$/
/** 「（三）」「(12)」 */
const RE_PAREN = new RegExp(`^[（(]\\s*[${CN_NUM}]+\\s*[）)]`)

/**
 * 这一行是不是一个章标题？是就返回它，不是返回 null。
 *
 * 判断偏保守：宁可漏认几个，也不要把正文里的一句话当成标题 ——
 * 漏认的后果只是分块粗一点，误认的后果是把正文切成碎片、后面全乱。
 */
export function headingOf(line: string): string | null {
  const text = line.trim()
  if (!text) return null

  /* 逐个试。拿到「匹配到哪里为止」，剩下的部分才好判断是不是正文 */
  const probes: { re: RegExp; max: number }[] = [
    { re: RE_CHAPTER, max: MAX_HEADING },
    { re: RE_ENGLISH, max: MAX_HEADING },
    { re: RE_NUMERIC, max: MAX_NUM_HEADING },
    { re: RE_PAREN, max: MAX_NUM_HEADING },
    { re: RE_NUM_ONLY, max: MAX_NUM_HEADING },
  ]

  for (const probe of probes) {
    const matched = probe.re.exec(text)
    if (!matched) continue
    if (text.length > probe.max) return null
    if (isProseTail(text.slice(matched[0].length))) return null
    return text
  }
  return null
}

/**
 * 标题后面跟着的这点字，像不像正文？
 *
 * ★ 为什么要看这个：网文里最常见的误认是
 * 「第 3 章发生的事他还记得，那时候天还没黑，街上有卖糖葫芦的」这种句子 ——
 * 它以「第 X 章」开头，但整行是一句话。标题里不会出现逗号句号。
 *
 * ⚠️ 只检查**标记之后**的部分。像「1，开场」这种以逗号当分隔符的标题，
 * 逗号已经被标记本身吃掉了，不会被误伤。
 */
function isProseTail(tail: string): boolean {
  return /[。！？；，]/.test(tail)
}

/* ------------------------------------------------------------------- 切块 */

export interface SplitOptions {
  size?: number
  overlap?: number
}

export function splitBook(raw: string, options: SplitOptions = {}): SplitResult {
  const size = Math.max(200, options.size ?? WINDOW_SIZE)
  const overlap = Math.min(Math.max(0, options.overlap ?? WINDOW_OVERLAP), Math.floor(size / 2))

  /* 统一换行符 —— Windows 的 txt 是 \r\n，不统一的话行尾会多一个 \r */
  const text = raw.replace(/\r\n?/g, '\n')

  const lines = text.split('\n')
  const marks: { line: number; heading: string }[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const heading = headingOf(lines[i])
    if (heading) marks.push({ line: i, heading })
  }

  /* 至少两个标题才敢按章切 —— 只有一个的话多半是误认 */
  if (marks.length >= 2) {
    const chunks: BookChunk[] = []
    for (let i = 0; i < marks.length; i += 1) {
      const start = lineOffset(lines, marks[i].line)
      const end = i + 1 < marks.length ? lineOffset(lines, marks[i + 1].line) : text.length
      const body = text.slice(start, end).trim()
      if (!body) continue
      chunks.push({ idx: chunks.length + 1, marker: marks[i].heading, text: body })
    }
    if (chunks.length >= 2) {
      return { mode: 'chapter', chunks, headings: marks.map((m) => m.heading) }
    }
  }

  return { mode: 'window', chunks: windowSplit(text, size, overlap), headings: [] }
}

/** 第 n 行在整段文本里的字符偏移 */
function lineOffset(lines: string[], line: number): number {
  let offset = 0
  for (let i = 0; i < line; i += 1) offset += lines[i].length + 1
  return offset
}

function windowSplit(text: string, size: number, overlap: number): BookChunk[] {
  /* ★ 步长 = 块大小 − 重叠。写成 size 的话重叠就白声明了 */
  const step = size - overlap
  const chunks: BookChunk[] = []
  for (let start = 0; start < text.length; start += step) {
    const seg = text.slice(start, start + size)
    if (!seg.trim()) break
    chunks.push({ idx: chunks.length + 1, marker: `片段 ${chunks.length + 1}`, text: seg })
    /*
     * 这一块已经盖到文末了就收工 —— 再切只会切出一小截重复的尾巴。
     * ⚠️ 别在这里加「剩下太少就跳过」的优化：那会**静默丢掉结尾的一小段正文**，
     * 而这一段里可能正好有一句关键的引用。
     */
    if (start + size >= text.length) break
  }
  return chunks
}

/**
 * 取上一块的结尾，当**指代参考**给模型看。
 *
 * 为什么需要：中文小说里「他」「那老头」「对方」指代谁，光看这一块看不出来。
 * 把上一块尾巴带上，模型才能把人和事对上。
 * （这个做法是从 Google 的 LangExtract 学的，它的参数叫 `context_window_chars`。）
 *
 * ⚠️ 提示词里必须写明「**不要抽这一段的内容**」，否则同一段会被抽两遍。
 */
export function prevTail(chunks: BookChunk[], idx: number, len = PREV_TAIL): string {
  const i = chunks.findIndex((c) => c.idx === idx)
  if (i <= 0) return ''
  const prev = chunks[i - 1].text
  return prev.slice(-len)
}

/** 相邻两块有没有公共部分（验收用：证明重叠真的生效了） */
export function sharedRun(a: string, b: string): string {
  const max = Math.min(a.length, b.length, 2000)
  for (let n = max; n >= 8; n -= 1) {
    const tail = a.slice(-n)
    if (b.startsWith(tail)) return tail
  }
  return ''
}
