import { useCallback, useEffect, useState } from 'react'
import { ConfirmModal, Empty, Modal, PromptModal, Sheet, TopBar, type SheetItem } from '../components/ui'
import {
  IconBack,
  IconChevronDown,
  IconChevronUp,
  IconMore,
  IconPlus,
} from '../components/icons'
import * as store from '../lib/store'
import type { Book, Card, CardKind, Chapter, Volume } from '../lib/types'
import { buildOutline, errorMessage, formatCount } from '../lib/text'
import { goBack } from '../lib/router'
import { toast } from '../lib/toast'

type Tab = CardKind | 'outline'

const TABS: { key: Tab; label: string }[] = [
  { key: 'character', label: '人物' },
  { key: 'world', label: '世界观' },
  { key: 'idea', label: '灵感' },
  { key: 'outline', label: '梗概' },
]

const TAB_HINT: Record<Tab, string> = {
  character: '主要人物、配角、反派，随手记下他们的性格和目的。',
  world: '地理、势力、规则、历史……设定写清楚，后面不容易自相矛盾。',
  idea: '突然想到的桥段、台词、伏笔，先扔进来，别丢了。',
  outline: '每一卷、每一章大概要讲什么。写作时点右上角就能改。',
}

export function Bible({ bookId }: { bookId: string }) {
  const [book, setBook] = useState<Book | null>(null)
  const [cards, setCards] = useState<Card[]>([])
  const [volumes, setVolumes] = useState<Volume[]>([])
  const [chapters, setChapters] = useState<Chapter[]>([])
  const [tab, setTab] = useState<Tab>('character')
  const [ready, setReady] = useState(false)

  const [editorCard, setEditorCard] = useState<Card | null>(null)
  const [menuCard, setMenuCard] = useState<Card | null>(null)
  const [editorDraft, setEditorDraft] = useState<{ title: string; body: string }>({
    title: '',
    body: '',
  })
  const [creating, setCreating] = useState(false)
  const [removingCard, setRemovingCard] = useState<Card | null>(null)

  const [summaryTarget, setSummaryTarget] = useState<
    { kind: 'volume'; volume: Volume } | { kind: 'chapter'; chapter: Chapter } | null
  >(null)
  const [summaryText, setSummaryText] = useState('')

  const refresh = useCallback(async () => {
    try {
      const loaded = await store.getBook(bookId)
      if (!loaded) {
        toast('找不到这部作品')
        goBack()
        return
      }
      const [cs, vs, chs] = await Promise.all([
        store.listCards(bookId),
        store.listVolumes(bookId),
        store.listChapters(bookId),
      ])
      setBook(loaded)
      setCards(cs)
      setVolumes(vs)
      setChapters(chs)
    } catch (error) {
      toast('读取设定失败：' + errorMessage(error))
    } finally {
      setReady(true)
    }
  }, [bookId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const openCard = (card: Card) => {
    setEditorCard(card)
    setEditorDraft({ title: card.title, body: card.body })
  }

  const saveCard = async () => {
    if (!editorCard) return
    try {
      await store.saveCard(editorCard.id, {
        title: editorDraft.title.trim() || '未命名',
        body: editorDraft.body,
      })
      setCards(await store.listCards(bookId))
      toast('已保存')
    } catch (error) {
      toast('保存失败：' + errorMessage(error))
    }
  }

  const createCard = async (title: string) => {
    if (tab === 'outline') return
    try {
      await store.createCard(bookId, tab, title)
      setCards(await store.listCards(bookId))
      toast('已新增一张卡')
    } catch (error) {
      toast('新增失败：' + errorMessage(error))
    }
  }

  const removeCard = async (card: Card) => {
    try {
      await store.deleteCard(card.id)
      setCards(await store.listCards(bookId))
      toast('已删除')
    } catch (error) {
      toast('删除失败：' + errorMessage(error))
    }
  }

  const shiftCard = async (card: Card, direction: 'up' | 'down') => {
    try {
      await store.moveCard(card.id, direction)
      setCards(await store.listCards(bookId))
    } catch (error) {
      toast('移动失败：' + errorMessage(error))
    }
  }

  const openSummary = (
    target: { kind: 'volume'; volume: Volume } | { kind: 'chapter'; chapter: Chapter }
  ) => {
    setSummaryTarget(target)
    setSummaryText(
      target.kind === 'volume' ? (target.volume.summary ?? '') : (target.chapter.summary ?? '')
    )
  }

  const saveSummary = async () => {
    if (!summaryTarget) return
    try {
      if (summaryTarget.kind === 'volume') {
        await store.saveVolume(summaryTarget.volume.id, { summary: summaryText })
        setVolumes(await store.listVolumes(bookId))
      } else {
        await store.saveChapterMeta(summaryTarget.chapter.id, { summary: summaryText })
        setChapters(await store.listChapters(bookId))
      }
      toast('已保存')
    } catch (error) {
      toast('保存失败：' + errorMessage(error))
    }
  }

  if (!ready || !book) {
    return (
      <div className="app">
        <TopBar
          left={
            <button type="button" className="iconbtn" aria-label="返回" onClick={() => goBack()}>
              <IconBack size={22} />
            </button>
          }
          title="人物与设定"
        />
        <div className="page">
          <div className="hint-box">正在读取…</div>
        </div>
      </div>
    )
  }

  const visibleCards = cards.filter((card) => card.kind === tab)
  const outline = buildOutline(volumes, chapters)

  return (
    <div className="app">
      <TopBar
        left={
          <button type="button" className="iconbtn" aria-label="返回" onClick={() => goBack()}>
            <IconBack size={22} />
          </button>
        }
        title="人物与设定"
        subtitle={book.title}
        right={
          tab === 'outline' ? null : (
            <button
              type="button"
              className="iconbtn iconbtn--accent"
              aria-label="新增"
              onClick={() => setCreating(true)}
            >
              <IconPlus size={22} />
            </button>
          )
        }
      />

      <div className="page">
        <div className="tabs">
          {TABS.map((item) => (
            <button
              key={item.key}
              type="button"
              className={'tab' + (tab === item.key ? ' tab--active' : '')}
              onClick={() => setTab(item.key)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="hint-box">{TAB_HINT[tab]}</div>

        {tab === 'outline' ? (
          <>
            {outline.length === 0 ? (
              <Empty title="还没有卷和章" hint="回到写作页，在目录里新建。" />
            ) : (
              outline.map((group) => (
                <div key={group.volume.id} style={{ marginBottom: 18 }}>
                  <button
                    type="button"
                    className="carditem"
                    style={{ width: '100%', textAlign: 'left' }}
                    onClick={() => openSummary({ kind: 'volume', volume: group.volume })}
                  >
                    <div className="carditem__head">
                      <div className="carditem__title">{group.volume.title}</div>
                      <div className="list__trail">本卷梗概</div>
                    </div>
                    <div className="carditem__body">
                      {group.volume.summary.trim() || '还没写。点一下补上这一卷要讲什么。'}
                    </div>
                  </button>
                  {group.chapters.map((chapter) => (
                    <button
                      key={chapter.id}
                      type="button"
                      className="carditem"
                      style={{ width: '100%', textAlign: 'left' }}
                      onClick={() => openSummary({ kind: 'chapter', chapter })}
                    >
                      <div className="carditem__head">
                        <div className="carditem__title">{chapter.title}</div>
                        <div className="list__trail">{formatCount(chapter.chars)} 字</div>
                      </div>
                      <div className="carditem__body">
                        {chapter.summary.trim() || '还没写。点一下补上这一章的提要。'}
                      </div>
                    </button>
                  ))}
                </div>
              ))
            )}
          </>
        ) : visibleCards.length === 0 ? (
          <Empty
            title={`还没有${TABS.find((item) => item.key === tab)?.label}卡片`}
            hint="点右上角的「＋」新增一张。"
          />
        ) : (
          visibleCards.map((card) => (
            <div key={card.id} className="carditem">
              <div className="carditem__head">
                <div className="carditem__title">{card.title}</div>
                <button
                  type="button"
                  className="iconbtn"
                  aria-label="更多"
                  onClick={() => setMenuCard(card)}
                >
                  <IconMore size={18} />
                </button>
              </div>
              <div className="carditem__body">{card.body.trim() || '（还没写内容）'}</div>
              <div className="carditem__actions">
                <button type="button" className="mini" onClick={() => void shiftCard(card, 'up')}>
                  <IconChevronUp size={14} />
                </button>
                <button type="button" className="mini" onClick={() => void shiftCard(card, 'down')}>
                  <IconChevronDown size={14} />
                </button>
                <div style={{ flex: '1 1 auto' }} />
                <button type="button" className="mini" onClick={() => openCard(card)}>
                  编辑
                </button>
                <button
                  type="button"
                  className="mini"
                  style={{ color: 'var(--danger)' }}
                  onClick={() => setRemovingCard(card)}
                >
                  删除
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      <PromptModal
        open={creating}
        title="新增一张卡"
        desc={TAB_HINT[tab]}
        label="标题"
        placeholder={tab === 'character' ? '例如：林砚' : '起个标题'}
        confirmText="新增"
        onConfirm={(value) => void createCard(value)}
        onClose={() => setCreating(false)}
      />

      <Modal
        open={editorCard !== null}
        title="编辑卡片"
        onClose={() => setEditorCard(null)}
      >
        <div className="field">
          <label className="field__label">标题</label>
          <input
            className="input"
            value={editorDraft.title}
            onChange={(event) =>
              setEditorDraft((prev) => ({ ...prev, title: event.target.value }))
            }
          />
        </div>
        <div className="field">
          <label className="field__label">内容</label>
          <textarea
            className="textarea"
            style={{ minHeight: 200 }}
            value={editorDraft.body}
            onChange={(event) => setEditorDraft((prev) => ({ ...prev, body: event.target.value }))}
            placeholder="想写多细就写多细，换行随意。"
          />
        </div>
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={() => setEditorCard(null)}>
            取消
          </button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => {
              void saveCard()
              setEditorCard(null)
            }}
          >
            保存
          </button>
        </div>
      </Modal>

      <Sheet
        open={menuCard !== null}
        title={menuCard?.title}
        items={
          menuCard
            ? ([
                {
                  key: 'edit',
                  label: '编辑这张卡',
                  onClick: () => openCard(menuCard),
                },
                {
                  key: 'up',
                  label: '上移',
                  onClick: () => void shiftCard(menuCard, 'up'),
                },
                {
                  key: 'down',
                  label: '下移',
                  onClick: () => void shiftCard(menuCard, 'down'),
                },
                {
                  key: 'delete',
                  label: '删除这张卡',
                  danger: true,
                  onClick: () => setRemovingCard(menuCard),
                },
              ] satisfies SheetItem[])
            : []
        }
        onClose={() => setMenuCard(null)}
      />

      <Modal
        open={summaryTarget !== null}
        title={
          summaryTarget?.kind === 'volume'
            ? `《${summaryTarget.volume.title}》梗概`
            : summaryTarget?.kind === 'chapter'
              ? `《${summaryTarget.chapter.title}》梗概`
              : '梗概'
        }
        desc="写给自己看的提要，回头找线索会很省事。"
        onClose={() => setSummaryTarget(null)}
      >
        <div className="field">
          <textarea
            className="textarea"
            value={summaryText}
            onChange={(event) => setSummaryText(event.target.value)}
            placeholder="大概讲什么？"
          />
        </div>
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={() => setSummaryTarget(null)}>
            取消
          </button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => {
              void saveSummary()
              setSummaryTarget(null)
            }}
          >
            保存
          </button>
        </div>
      </Modal>

      <ConfirmModal
        open={removingCard !== null}
        title={removingCard ? `删除《${removingCard.title}》？` : ''}
        desc="这张卡的内容会一起删掉。"
        confirmText="确认删除"
        danger
        onConfirm={() => {
          if (removingCard) void removeCard(removingCard)
        }}
        onClose={() => setRemovingCard(null)}
      />
    </div>
  )
}
