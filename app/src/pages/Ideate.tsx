/**
 * 新建作品 · 「策划」聊天页（`#/new`）。
 *
 * 领导 2026-09-17 提的：以前新建作品是一张十个空框的表单，不好用。
 * 改成**先说后填**——你随便说一段，AI 提炼成任务书，你在填好的表上改。
 *
 * 三个阶段：
 *   1. `chat`   聊天。消息一条条冒出来，聊够了点「整理成任务书」。
 *   2. `review` 任务书卡片。每个字段都能改，改完点「就用这个，开工」。
 *   3. 开工     建书 + 存任务书 + 清掉会话，跳书详情页接原来的六环。
 *
 * 三条不能破的底线：
 * - **不进 `jobs` 表**。聊天不是流水线环节，进了会让调度器 `nextTask()` 认错待办。
 * - **AI 挂了也得能建书**。右上角常驻「自己填」，没配 AI 时给「去设置」和「我自己填」。
 * - **半截内容不丢**。中断时已经收到的字留着当一条 AI 消息，接着聊还能接上。
 */

import { useEffect, useRef, useState } from 'react'
import { TopBar } from '../components/ui'
import { IconBack, IconSend, IconSpark, IconStop } from '../components/icons'
import * as store from '../lib/store'
import { navigate } from '../lib/router'
import { toast } from '../lib/toast'
import { describeAiError, type ChatMessage } from '../lib/ai'
import { initAiConfig } from '../lib/aiConfig'
import {
  askPlanner,
  clearSession,
  distill,
  loadSession,
  plannerMissing,
  plannerReady,
  saveSession,
} from '../lib/ideate'
import type { BriefDraft } from '../lib/ideatePrompt'
import { DEFAULT_BRIEF, type ProjectBrief } from '../lib/types'

/** 常见类型，跟任务书表单保持一致 */
const GENRE_PRESETS = ['都市', '悬疑', '犯罪', '玄幻', '科幻', '历史', '言情', '现实']

/** 不知道从哪说起时的起头句，点一下填进输入框 */
const STARTERS = [
  '一个送快递的年轻人，发现自己送的每一单都在悄悄改变别人的命运。',
  '想写个悬疑：警察查了十年的案子，凶手一直在给他寄线索。',
  '末世之后，最后一个记得互联网的人，靠给人讲故事换饭吃。',
]

export function Ideate() {
  const [ready, setReady] = useState(false)
  const [aiOk, setAiOk] = useState(true)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [draft, setDraft] = useState<BriefDraft | null>(null)
  const [phase, setPhase] = useState<'chat' | 'review'>('chat')

  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [streaming, setStreaming] = useState('')
  const [problem, setProblem] = useState('')

  /* 任务书卡片上的可编辑副本 */
  const [title, setTitle] = useState('')
  const [brief, setBrief] = useState<ProjectBrief>({ ...DEFAULT_BRIEF })
  const [more, setMore] = useState(false)
  const [saving, setSaving] = useState(false)

  const streamRef = useRef('')
  const abortRef = useRef<AbortController | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  /** 读盘完成前不要往回写，否则会把还没读出来的空会话盖掉真会话 */
  const loadedRef = useRef(false)

  useEffect(() => {
    let alive = true
    void (async () => {
      /* ★ 等配置读完再判断「配没配」。initAiConfig 重复调用会等第一次读完，
         直接读 currentAiConfig() 有拿到空配置的风险。 */
      await initAiConfig()
      const saved = await loadSession()
      if (!alive) return
      setAiOk(plannerReady())
      setMessages(saved.messages)
      if (saved.draft) {
        setDraft(saved.draft)
        setTitle(saved.draft.titles[0] ?? '')
        setPhase('review')
      }
      loadedRef.current = true
      setReady(true)
    })()
    return () => {
      alive = false
    }
  }, [])

  /* 消息和草稿变化就落盘：手机上聊到一半被杀掉，回来还能接着聊 */
  useEffect(() => {
    if (!loadedRef.current) return
    void saveSession({ messages, draft, updatedAt: Date.now() })
  }, [messages, draft])

  /* ★ 草稿一到就把十个字段铺到卡片上。
     只在 draft 变化时跑，所以领导在卡片上改完不会被自己覆盖回去。
     ⚠️ 漏掉这一句的后果：卡片上除了书名全是空的（踩过）。 */
  useEffect(() => {
    if (draft) setBrief(draft.brief)
  }, [draft])

  /* 新消息进来就滚到底 */
  useEffect(() => {
    const node = listRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [messages, streaming, problem])

  const patch = (part: Partial<ProjectBrief>) => setBrief((prev) => ({ ...prev, ...part }))

  const send = async () => {
    const text = input.trim()
    if (!text || busy) return
    const history: ChatMessage[] = [...messages, { role: 'user', content: text }]
    setInput('')
    setProblem('')
    setMessages(history)
    setBusy(true)
    streamRef.current = ''
    setStreaming('')
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const reply = await askPlanner({
        history,
        signal: controller.signal,
        onDelta: (_chunk, full) => {
          streamRef.current = full
          setStreaming(full)
        },
      })
      setMessages([...history, { role: 'assistant', content: reply }])
    } catch (error) {
      setProblem(describeAiError(error))
      /* 半截内容不丢：留着当一条 AI 消息，接着聊上下文是连着的 */
      if (streamRef.current.trim()) {
        setMessages([...history, { role: 'assistant', content: streamRef.current }])
      }
    } finally {
      streamRef.current = ''
      setStreaming('')
      setBusy(false)
      abortRef.current = null
    }
  }

  const stop = () => abortRef.current?.abort()

  const runDistill = async () => {
    if (busy || messages.length === 0) return
    setBusy(true)
    setProblem('')
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const result = await distill({ history: messages, signal: controller.signal })
      setDraft(result)
      setTitle(result.titles[0] ?? '')
      setMore(Boolean(result.brief.style || result.brief.theme || result.brief.reference))
      setPhase('review')
    } catch (error) {
      setProblem(describeAiError(error))
    } finally {
      setBusy(false)
      abortRef.current = null
    }
  }

  const start = async () => {
    if (saving) return
    const name = title.trim()
    if (!name) {
      toast('先给作品起个名字')
      return
    }
    setSaving(true)
    try {
      const book = await store.createBook(name)
      const project = await store.getProject(book.id)
      await store.saveProject({ ...project, brief })
      /* 先关掉回写，再清会话：顺序反了会把刚清掉的又写回去 */
      loadedRef.current = false
      await clearSession()
      toast('建好了')
      navigate({ name: 'book', bookId: book.id })
    } catch (error) {
      toast('没建成：' + (error instanceof Error ? error.message : String(error)))
    } finally {
      setSaving(false)
    }
  }

  /* ------------------------------------------------------------ 任务书卡片 */

  if (ready && phase === 'review' && draft) {
    return (
      <div className="app">
        <TopBar
          left={
            <button
              type="button"
              className="iconbtn"
              aria-label="回去再聊聊"
              onClick={() => setPhase('chat')}
            >
              <IconBack size={22} />
            </button>
          }
          title="创作任务书"
          subtitle="AI 从你的话里整理的，看着改"
        />

        <div className="page">
          <div className="list">
            <div className="row" style={{ display: 'block' }}>
              <div className="row__label" style={{ marginBottom: 10 }}>
                书名
              </div>
              {draft.titles.length > 0 ? (
                <div className="chips" style={{ marginBottom: 10 }}>
                  {draft.titles.map((item) => (
                    <button
                      key={item}
                      type="button"
                      className={'chip' + (title === item ? ' chip--active' : '')}
                      data-role="title-option"
                      onClick={() => setTitle(item)}
                    >
                      {item}
                    </button>
                  ))}
                </div>
              ) : null}
              <input
                className="input"
                value={title}
                placeholder="给这本书起个名字"
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>

            <div className="row" style={{ display: 'block' }}>
              <div className="row__label" style={{ marginBottom: 10 }}>
                类型
              </div>
              <div className="chips">
                {GENRE_PRESETS.map((item) => (
                  <button
                    key={item}
                    type="button"
                    className={'chip' + (brief.genre === item ? ' chip--active' : '')}
                    onClick={() => patch({ genre: brief.genre === item ? '' : item })}
                  >
                    {item}
                  </button>
                ))}
              </div>
              <input
                className="input"
                style={{ marginTop: 10 }}
                value={brief.genre}
                placeholder="也可以自己写，例如「都市犯罪」"
                onChange={(event) => patch({ genre: event.target.value })}
              />
            </div>

            <div className="row" style={{ display: 'block' }}>
              <div className="row__label" style={{ marginBottom: 6 }}>
                一句话故事
              </div>
              <textarea
                className="textarea"
                rows={3}
                value={brief.logline}
                placeholder="用一句话说清这本书讲什么"
                onChange={(event) => patch({ logline: event.target.value })}
              />
            </div>

            <div className="row" style={{ display: 'block' }}>
              <div className="row__label" style={{ marginBottom: 6 }}>
                目标读者
              </div>
              <input
                className="input"
                value={brief.audience}
                placeholder="例如：18–35 岁，喜欢强节奏的都市犯罪"
                onChange={(event) => patch({ audience: event.target.value })}
              />
            </div>
          </div>

          <button
            type="button"
            className="more-toggle"
            onClick={() => setMore((value) => !value)}
          >
            <span className={'more-toggle__tri' + (more ? ' more-toggle__tri--open' : '')} />
            <span className="more-toggle__label">更多设置</span>
            <span className="more-toggle__hint">风格 · 主题 · 篇幅 · 参考作品</span>
          </button>

          {more ? (
            <div className="list">
              <div className="row" style={{ display: 'block' }}>
                <div className="row__label" style={{ marginBottom: 6 }}>
                  风格
                </div>
                <input
                  className="input"
                  value={brief.style}
                  placeholder="例如：冷峻、快节奏、第一人称"
                  onChange={(event) => patch({ style: event.target.value })}
                />
              </div>

              <div className="row" style={{ display: 'block' }}>
                <div className="row__label" style={{ marginBottom: 6 }}>
                  主题内核
                </div>
                <input
                  className="input"
                  value={brief.theme}
                  placeholder="一句话立意"
                  onChange={(event) => patch({ theme: event.target.value })}
                />
              </div>

              <div className="row" style={{ display: 'block' }}>
                <div className="row__label" style={{ marginBottom: 6 }}>
                  补充要求
                </div>
                <textarea
                  className="textarea"
                  rows={3}
                  value={brief.extra}
                  placeholder="任何想让 AI 知道的，都可以写在这儿"
                  onChange={(event) => patch({ extra: event.target.value })}
                />
              </div>

              <div className="row" style={{ display: 'block' }}>
                <div className="row__label" style={{ marginBottom: 10 }}>
                  篇幅
                </div>
                <div className="triple">
                  <label className="triple__item">
                    <span className="triple__label">总字数</span>
                    <input
                      className="input"
                      type="number"
                      inputMode="numeric"
                      value={brief.totalWords}
                      onChange={(event) => patch({ totalWords: Number(event.target.value) || 0 })}
                    />
                  </label>
                  <label className="triple__item">
                    <span className="triple__label">章节数</span>
                    <input
                      className="input"
                      type="number"
                      inputMode="numeric"
                      value={brief.totalChapters}
                      onChange={(event) => patch({ totalChapters: Number(event.target.value) || 0 })}
                    />
                  </label>
                  <label className="triple__item">
                    <span className="triple__label">每章字数</span>
                    <input
                      className="input"
                      type="number"
                      inputMode="numeric"
                      value={brief.wordsPerChapter}
                      onChange={(event) =>
                        patch({ wordsPerChapter: Number(event.target.value) || 0 })
                      }
                    />
                  </label>
                </div>
              </div>

              <div className="row" style={{ display: 'block' }}>
                <div className="row__label" style={{ marginBottom: 6 }}>
                  参考作品
                </div>
                <input
                  className="input"
                  value={brief.reference}
                  placeholder="例如：节奏类似《XX》"
                  onChange={(event) => patch({ reference: event.target.value })}
                />
              </div>
            </div>
          ) : null}

          <div className="hint-box">
            这些是 AI 从你说的话里整理的，随便改。想补充什么就直接在「补充要求」里写。
          </div>
        </div>

        <div className="bottom-bar">
          <button type="button" className="btn" onClick={() => setPhase('chat')}>
            再聊聊
          </button>
          <button
            type="button"
            className="btn btn--primary"
            style={{ flex: 1 }}
            disabled={saving}
            onClick={() => void start()}
          >
            {saving ? '正在建…' : '就用这个，开工'}
          </button>
        </div>
      </div>
    )
  }

  /* -------------------------------------------------------------- 聊天 */

  const canDistill = ready && !busy && messages.length > 0

  return (
    <div className="app">
      <TopBar
        left={
          <button
            type="button"
            className="iconbtn"
            aria-label="返回"
            onClick={() => navigate({ name: 'shelf' })}
          >
            <IconBack size={22} />
          </button>
        }
        title="新建作品"
        subtitle="跟我说说你想写什么"
        right={
          <button
            type="button"
            className="textbtn"
            onClick={() => navigate({ name: 'new', manual: true })}
          >
            自己填
          </button>
        }
      />

      <div className="page page--chat" ref={listRef}>
        {ready && !aiOk ? (
          <div className="notice">
            <div className="notice__title">还没配好 AI</div>
            <div className="notice__body">
              差「{plannerMissing()}」。去设置里填一下就能聊了。不想聊也行，直接自己填。
            </div>
            <div className="notice__actions">
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => navigate({ name: 'settings' })}
              >
                去设置
              </button>
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => navigate({ name: 'new', manual: true })}
              >
                我自己填
              </button>
            </div>
          </div>
        ) : null}

        {messages.length === 0 ? (
          <div className="chat-empty">
            <p className="chat-empty__lead">
              不用先想好。随便说一段就行——想写个什么故事、脑子里那个画面，
              哪怕只有「我想写个悬疑」也能开始。
            </p>
            <div className="chat-empty__starters">
              {STARTERS.map((item) => (
                <button
                  key={item}
                  type="button"
                  className="starter"
                  onClick={() => setInput(item)}
                >
                  {item}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {messages.map((item, index) => (
          <div
            key={index}
            className={'bubble' + (item.role === 'user' ? ' bubble--me' : ' bubble--ai')}
          >
            {item.content}
          </div>
        ))}

        {streaming ? <div className="bubble bubble--ai">{streaming}</div> : null}
        {busy && !streaming ? <div className="bubble bubble--ai bubble--wait">…</div> : null}
        {problem ? <div className="chat-problem">{problem}</div> : null}
      </div>

      <div className="bottom-bar bottom-bar--chat">
        {canDistill ? (
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => void runDistill()}>
            <IconSpark size={15} />
            整理成任务书
          </button>
        ) : null}
        {busy ? (
          <button type="button" className="btn btn--ghost btn--sm" onClick={stop}>
            <IconStop size={15} />
            停下
          </button>
        ) : null}

        <div className="chat-compose">
          <textarea
            className="textarea chat-compose__input"
            rows={1}
            value={input}
            placeholder="想到什么说什么…"
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                void send()
              }
            }}
          />
          <button
            type="button"
            className="iconbtn iconbtn--accent chat-compose__send"
            aria-label="发送"
            disabled={busy || !input.trim()}
            onClick={() => void send()}
          >
            <IconSend size={20} />
          </button>
        </div>
      </div>
    </div>
  )
}
