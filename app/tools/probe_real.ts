/**
 * 真实 AI 体检：拿真的网关、真的模型，跑一章完整的书，看它到底写成什么样。
 *
 * 为什么要有这个：`verify:*` 那几套全用**假网关**，只能证明「流程通」，
 * 证明不了「写出来的东西好看」。提示词要不要调，得看真模型的成品。
 *
 * 用法（**密钥只从环境变量来，绝不写进代码、不进 git、不打进日志**）：
 *
 *   cd app
 *   AI_BASE_URL=... AI_API_KEY=... AI_MODEL=... \
 *     rolldown tools/probe_real.ts -f esm -p node -o /tmp/moxia-real.mjs && node /tmp/moxia-real.mjs
 *
 * 或者直接 `npm run probe:real`（脚本会从 ~/Desktop/novelforge 的旧配置里读，
 * 读的时候不打印任何密钥内容）。
 *
 * 它会按真实顺序跑一遍：大纲 → 细纲 → 主笔 → 润色 → 记忆 → 下一章主笔，
 * 把每一步的**字数、用时、安全阀判定**打出来，成品全文落到 /tmp/moxia-real/。
 */
import { chatStream, describeAiError, type AiConfig, type ChatMessage } from '../src/lib/ai'
import {
  buildDetailMessages,
  buildDraftMessages,
  buildMemoryMessages,
  buildOutlineMessages,
  buildPolishMessages,
  DETAIL_BATCH,
  memoryMissingSections,
  outlineMissingSections,
  parseDetailOutput,
  parseDraftOutput,
  parseMemoryOutput,
  shortOfTarget,
  targetWordsOf,
} from '../src/lib/prompts'
import {
  judgeDetail,
  judgeDraft,
  judgeMemory,
  judgeOutline,
  judgePolish,
  type Verdict,
} from '../src/lib/scheduler'
import type { Card, ChapterPlan, ProjectBrief, ProjectState } from '../src/lib/types'
import { countChars } from '../src/lib/text'
import { mkdirSync, writeFileSync } from 'node:fs'

/* ---------------------------------------------------------------- 配置 */

function env(name: string, fallback = ''): string {
  return (process.env[name] ?? fallback).trim()
}

const config: AiConfig = {
  baseUrl: env('AI_BASE_URL'),
  apiKey: env('AI_API_KEY'),
  defaultModel: env('AI_MODEL'),
  roleModels: {
    outline: '',
    planner: '',
    detailer: '',
    writer: '',
    polisher: '',
    memory: '',
  },
  /* 真机跑的时候所有环节都用同一套网关和密钥；想分开配是 App 设置页里的事 */
  roleBaseUrls: {
    outline: '',
    planner: '',
    detailer: '',
    writer: '',
    polisher: '',
    memory: '',
  },
  roleApiKeys: {
    outline: '',
    planner: '',
    detailer: '',
    writer: '',
    polisher: '',
    memory: '',
  },
  /* 推理模型会先花掉一部分额度思考，给少了正文会是空的 */
  temperature: Number(env('AI_TEMPERATURE', '0.8')) || 0.8,
  maxTokens: Number(env('AI_MAX_TOKENS', '32000')) || 32000,
  timeout: Number(env('AI_TIMEOUT', '900')) || 900,
}

if (!config.baseUrl || !config.apiKey || !config.defaultModel) {
  console.error('缺配置：需要 AI_BASE_URL / AI_API_KEY / AI_MODEL 三个环境变量')
  process.exit(1)
}

/* 只打印域名，别把密钥或整条地址打到日志里 */
function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return '(地址格式不对)'
  }
}

/*
 * 这个网关前面挂着 Cloudflare，会拦掉「不像浏览器」的请求（403 error code 1010）。
 * 手机上跑的时候 UA 由浏览器自动带上，Node 里得自己补一个，不然体检根本跑不起来。
 * 真浏览器里这件事不用管，所以这里只是**体检脚本**的补丁，产品代码一个字没动。
 */
const realFetch = globalThis.fetch
globalThis.fetch = ((input: RequestInfo | URL, init: RequestInit = {}) => {
  const headers = new Headers(init.headers ?? {})
  if (!headers.has('user-agent')) {
    headers.set(
      'user-agent',
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36'
    )
  }
  return realFetch(input, { ...init, headers })
}) as typeof fetch

/* ---------------------------------------------------------------- 小工具 */

const OUT_DIR = '/tmp/moxia-real'

interface Answer {
  text: string
  seconds: number
  /** 推理模型花在「想」上的字数，正文之外的开销 */
  reasoning: number
}

async function ask(messages: ChatMessage[], label: string): Promise<Answer> {
  const started = Date.now()
  let last = 0
  let thinking = 0
  const text = await chatStream({
    messages,
    config,
    model: config.defaultModel,
    onReasoning: (_chunk, full) => {
      thinking = countChars(full)
    },
    onDelta: (_chunk, full) => {
      const now = Date.now()
      if (now - last < 3000) return
      last = now
      /* 只在真终端里刷这一行。管道/写日志时刷会留下满屏 \r 垃圾，看不清结果 */
      if (!process.stdout.isTTY) return
      process.stdout.write(
        `\r  ${label}… 已收到 ${countChars(full)} 字（${Math.round((now - started) / 1000)}s）` +
          (thinking > 0 ? `，思考中 ${thinking} 字` : '')
      )
    },
  })
  const seconds = Math.round((Date.now() - started) / 1000)
  if (process.stdout.isTTY) process.stdout.write('\r' + ' '.repeat(78) + '\r')
  return { text, seconds, reasoning: thinking }
}

function report(step: string, text: string, verdict: Verdict, answer: Answer): void {
  const mark = verdict.ok ? '✓ 过关' : '✗ 不过关'
  console.log(
    `${step.padEnd(20)} ${String(countChars(text)).padStart(6)} 字  ${String(answer.seconds).padStart(4)}s  ${mark}` +
      (verdict.ok ? '' : `  ← ${verdict.why}`)
  )
}

function save(name: string, text: string): void {
  writeFileSync(`${OUT_DIR}/${name}`, text, 'utf8')
}

/* ---------------------------------------------------------------- 创作任务书 */

/*
 * 一本两章的迷你书，但任务书按真实标准写。
 * 之所以只写两章：一章就够看出文笔，两章才能看出「记忆卡有没有把上下文接上」。
 * 光跑一章的话，第 5 步做的滚动记忆根本没被验到。
 */
const brief: ProjectBrief = {
  genre: '都市悬疑',
  logline: '一个在殡仪馆值夜班的年轻人，发现每一具无人认领的遗体，都跟他失踪的姐姐有关。',
  audience: '喜欢慢热悬疑、看重人物关系的读者',
  style: '冷静克制，短句为主，少用形容词，靠动作和对话推进；不写超自然设定',
  theme: '一个人怎么面对「亲人可能不是自己以为的那个人」',
  extra: '不要出现鬼魂或灵异；悬念靠信息差，不靠故弄玄虚',
  reference: '',
  totalWords: 20000,
  totalChapters: 2,
  wordsPerChapter: 2000,
}

const project: ProjectState = {
  bookId: 'probe-real',
  brief,
  auto: true,
  review: {
    outline: false,
    'volume-plan': false,
    'chapter-outline': false,
    draft: false,
    polish: false,
    memory: false,
  },
  outline: '',
  volumePlan: '',
  volumePlanFor: 0,
  updatedAt: Date.now(),
}

const cards: Card[] = [
  {
    id: 'c1',
    bookId: 'probe-real',
    kind: 'person',
    title: '陈默',
    body: '男，26 岁，殡仪馆夜班接运工。做事极守规矩，怕的不是死人而是活人。习惯用左手，紧张时会反复擦眼镜。姐姐陈雨三年前失踪，警方结论是自行离家。',
    order: 0,
    updatedAt: 0,
  },
  {
    id: 'c2',
    bookId: 'probe-real',
    kind: 'person',
    title: '老韩',
    body: '男，50 多岁，殡仪馆接运组组长，带陈默入行。话少，抽烟很凶，对陈默有种说不清的照顾。知道一些当年的事但不说。',
    order: 1,
    updatedAt: 0,
  },
  {
    id: 'c3',
    bookId: 'probe-real',
    kind: 'world',
    title: '市殡仪馆夜班规矩',
    body: '无人认领的遗体登记时只写编号，不写姓名；编号按接运顺序排。规矩第七条：接运途中不许打开裹尸袋第二次。',
    order: 2,
    updatedAt: 0,
  },
]

/* ---------------------------------------------------------------- 开跑 */

mkdirSync(OUT_DIR, { recursive: true })

console.log('=== 真实 AI 体检 ===')
console.log(`网关 ${hostOf(config.baseUrl)}   模型 ${config.defaultModel}`)
console.log(`目标：${brief.totalChapters} 章 × ${brief.wordsPerChapter} 字`)
console.log(`成品全文落在 ${OUT_DIR}/\n`)

const plans: ChapterPlan[] = []
let failed = 0
/** 不是硬错误、但值得领导知道的问题（比如章号写串了） */
let warned = 0

async function step<T>(label: string, work: () => Promise<T>): Promise<T | null> {
  try {
    return await work()
  } catch (error) {
    failed += 1
    console.log(`${label.padEnd(22)} ✗ 出错了：${describeAiError(error)}`)
    return null
  }
}

/* 【1】全书大纲 */
const outlineRaw = await step('【1】全书大纲', () =>
  ask(buildOutlineMessages(project, cards), '大纲')
)
if (outlineRaw) {
  project.outline = outlineRaw.text.trim()
  save('01-大纲.md', project.outline)
  report('【1】全书大纲', project.outline, judgeOutline(project.outline), outlineRaw)
  const miss = outlineMissingSections(project.outline)
  if (miss.length > 0) console.log(`      ⚠️ 安全阀会重来一次：漏了 ${miss.join('、')}`)
}

/* 【2】章节细纲（含本卷规划） */
if (project.outline) {
  const detailRaw = await step('【2】章节细纲', () =>
    ask(
      buildDetailMessages({
        project,
        cards,
        plans,
        fromChapter: 1,
        count: DETAIL_BATCH,
        volumeNo: 1,
      }),
      '细纲'
    )
  )
  if (detailRaw) {
    save('02-细纲原文.md', detailRaw.text)
    const parsed = parseDetailOutput(detailRaw.text, 1, DETAIL_BATCH)
    project.volumePlan = parsed.volumePlan
    project.volumePlanFor = 1
    for (const item of parsed.chapters) {
      plans.push({
        id: `probe-real#${item.chapterNo}`,
        bookId: 'probe-real',
        chapterNo: item.chapterNo,
        outline: item.outline,
        memory: '',
        updatedAt: Date.now(),
      })
    }
    report('【2】章节细纲', detailRaw.text, judgeDetail(detailRaw.text, 1, DETAIL_BATCH), detailRaw)
    console.log(`      认出 ${parsed.chapters.length} 章；本卷规划 ${countChars(parsed.volumePlan)} 字`)
    if (parsed.missing.length > 0) console.log(`      ⚠️ 没认出来的章：${parsed.missing.join('、')}`)
  }
}

/* 【3】【4】【5】逐章：主笔 → 润色 → 记忆 */
const wanted = Math.min(brief.totalChapters, plans.length)

/** 每一章润色后的定稿正文，章号 → 正文。下一章的主笔拿它接语气 */
const drafts = new Map<number, string>()

for (let chapterNo = 1; chapterNo <= wanted; chapterNo += 1) {
  console.log('')
  const targetWords = targetWordsOf(project)
  /* 上一章润色后的定稿（还没有就用空串），主笔靠它接语气 */
  const previousText = drafts.get(chapterNo - 1) ?? ''

  /* 主笔 */
  const draftRaw = await step(`【3】主笔 第${chapterNo}章`, () =>
    ask(
      buildDraftMessages({ project, cards, plans, chapterNo, previousText }),
      `第 ${chapterNo} 章初稿`
    )
  )
  if (!draftRaw) continue
  save(`03-第${chapterNo}章-初稿.md`, draftRaw.text)
  const draft = parseDraftOutput(draftRaw.text)
  const draftVerdict = judgeDraft(draftRaw.text, targetWords)
  report(`【3】主笔 第${chapterNo}章`, draft.body, draftVerdict, draftRaw)
  console.log(
    `      标题「${draft.title || '(没认出来)'}」目标 ${targetWords} 字，` +
      `达成 ${Math.round((countChars(draft.body) / targetWords) * 100)}%`
  )
  if (!draftVerdict.ok) console.log(`      ⚠️ 安全阀会重来一次：${draftVerdict.why}`)
  /* ★ 真实模型最常见的错就是章号写串（写成上一章或第 9 章）。
     产品里有一条「章号对不上」的软提示专门拦它，体检也必须看这一条，
     不然拿到一篇文笔很好但章号是别的章的稿子，还以为万事大吉。 */
  if (draft.chapterNo > 0 && draft.chapterNo !== chapterNo) {
    warned += 1
    console.log(`      ⚠️ 章号对不上：要的是第 ${chapterNo} 章，它写的是第 ${draft.chapterNo} 章`) 
  }

  /* 润色 */
  const polishRaw = await step(`【4】润色 第${chapterNo}章`, () =>
    ask(
      buildPolishMessages({ project, cards, plans, chapterNo, draft: draft.body }),
      `第 ${chapterNo} 章定稿`
    )
  )
  if (!polishRaw) continue
  save(`04-第${chapterNo}章-定稿.md`, polishRaw.text)
  const polished = parseDraftOutput(polishRaw.text)
  const polishVerdict = judgePolish(polishRaw.text, targetWords)
  report(`【4】润色 第${chapterNo}章`, polished.body, polishVerdict, polishRaw)
  drafts.set(chapterNo, polished.body)
  const ratio = countChars(polished.body) / targetWords
  console.log(
    `      目标 ${targetWords} 字，达成 ${Math.round(ratio * 100)}%` +
      (shortOfTarget(polished.body, targetWords) ? '（不到九成，页面上会标红）' : '')
  )

  /* 记忆 */
  const memoryRaw = await step(`【5】记忆 第${chapterNo}章`, () =>
    ask(
      buildMemoryMessages({ plans, chapterNo, content: polished.body }),
      `第 ${chapterNo} 章记忆卡`
    )
  )
  if (!memoryRaw) continue
  save(`05-第${chapterNo}章-记忆卡.md`, memoryRaw.text)
  const card = parseMemoryOutput(memoryRaw.text)
  const memoryVerdict = judgeMemory(memoryRaw.text)
  report(`【5】记忆 第${chapterNo}章`, card, memoryVerdict, memoryRaw)
  const plan = plans.find((item) => item.chapterNo === chapterNo)
  if (plan) plan.memory = card
  const missing = memoryMissingSections(card)
  if (missing.length > 0) console.log(`      ⚠️ 安全阀会重来一次：少写了 ${missing.join('、')}`)
}

/* 【6】验证记忆真的接上了：第 2 章的主笔请求里应当带上第 1 章的卡 */
console.log('')
if (plans.length >= 2 && plans[0].memory.trim()) {
  const chainText = buildDraftMessages({
    project,
    cards,
    plans,
    chapterNo: 2,
    previousText: drafts.get(1) ?? '',
  })
    .map((message) => message.content)
    .join('\n')
  const carried = chainText.includes('第 1 章之后还没收')
  console.log(`【6】记忆接没接上        ${carried ? '✓ 第 1 章的伏笔进到第 2 章的提示词了' : '✗ 没接上'}`)
  if (!carried) failed += 1
}

console.log('\n=== 结论 ===')
if (failed > 0) {
  console.log(`有 ${failed} 处不对`)
} else if (warned > 0) {
  console.log(`流程全部跑通，但有 ${warned} 处值得注意（见上面的 ⚠️）。成品全文在 ${OUT_DIR}/`)
} else {
  console.log('全部跑通，没有发现问题。成品全文在 ' + OUT_DIR + '/')
}
process.exit(failed === 0 ? 0 : 1)
