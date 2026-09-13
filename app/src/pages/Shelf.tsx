import { useCallback, useEffect, useState } from 'react'
import {
  ConfirmModal,
  Empty,
  Modal,
  PromptModal,
  Sheet,
  TopBar,
  type SheetItem,
} from '../components/ui'
import {
  IconCards,
  IconDownload,
  IconGear,
  IconMore,
  IconPencil,
  IconPlus,
  IconTrash,
} from '../components/icons'
import * as store from '../lib/store'
import type { Book } from '../lib/types'
import { describeError, exportBook, type ExportMode } from '../lib/exportBook'
import { errorMessage, formatCount, formatTime } from '../lib/text'
import { navigate } from '../lib/router'
import { toast } from '../lib/toast'

function InfoModal({
  book,
  onClose,
  onSaved,
}: {
  book: Book | null
  onClose: () => void
  onSaved: () => void
}) {
  const [title, setTitle] = useState('')
  const [author, setAuthor] = useState('')

  useEffect(() => {
    if (book) {
      setTitle(book.title)
      setAuthor(book.author)
    }
  }, [book])

  if (!book) return null

  const save = async () => {
    try {
      await store.updateBookInfo(book.id, {
        title: title.trim() || '未命名作品',
        author: author.trim(),
      })
      toast('已更新作品信息')
      onSaved()
      onClose()
    } catch (error) {
      toast('保存失败：' + errorMessage(error))
    }
  }

  return (
    <Modal open title="作品信息" onClose={onClose}>
      <div className="field">
        <label className="field__label">书名</label>
        <input
          className="input"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="给这部作品起个名字"
        />
      </div>
      <div className="field">
        <label className="field__label">作者名（可以不填）</label>
        <input
          className="input"
          value={author}
          onChange={(event) => setAuthor(event.target.value)}
          placeholder="导出时会写在开头"
        />
      </div>
      <div className="modal__actions">
        <button type="button" className="btn btn--ghost" onClick={onClose}>
          取消
        </button>
        <button type="button" className="btn btn--primary" onClick={() => void save()}>
          保存
        </button>
      </div>
    </Modal>
  )
}

export function Shelf() {
  const [books, setBooks] = useState<Book[]>([])
  const [ready, setReady] = useState(false)
  const [menuFor, setMenuFor] = useState<Book | null>(null)
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<Book | null>(null)
  const [removing, setRemoving] = useState<Book | null>(null)
  const [exportFor, setExportFor] = useState<Book | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    try {
      setBooks(await store.listBooks())
    } catch (error) {
      toast('读取书架失败：' + errorMessage(error))
    } finally {
      setReady(true)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    const onFocus = () => void refresh()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh])

  const createBook = async (title: string) => {
    if (busy) return
    setBusy(true)
    try {
      const book = await store.createBook(title)
      await refresh()
      navigate({ name: 'write', bookId: book.id })
    } catch (error) {
      toast('新建失败：' + errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const removeBook = async (book: Book) => {
    try {
      await store.deleteBook(book.id)
      toast(`已删除《${book.title}》`)
      await refresh()
    } catch (error) {
      toast('删除失败：' + errorMessage(error))
    }
  }

  const runExport = async (book: Book, mode: ExportMode) => {
    try {
      toast('正在整理全书…')
      const message = await exportBook(book.id, mode)
      toast(message)
    } catch (error) {
      toast('导出失败：' + describeError(error))
    }
  }

  const menuItems: SheetItem[] = menuFor
    ? [
        {
          key: 'write',
          label: '继续写作',
          icon: <IconPencil size={18} />,
          accent: true,
          onClick: () => navigate({ name: 'write', bookId: menuFor.id }),
        },
        {
          key: 'bible',
          label: '人物与设定',
          icon: <IconCards size={18} />,
          onClick: () => navigate({ name: 'bible', bookId: menuFor.id }),
        },
        {
          key: 'export',
          label: '导出全书',
          icon: <IconDownload size={18} />,
          onClick: () => setExportFor(menuFor),
        },
        {
          key: 'info',
          label: '作品信息 / 改名',
          icon: <IconPencil size={18} />,
          onClick: () => setEditing(menuFor),
        },
        {
          key: 'delete',
          label: '删除作品',
          icon: <IconTrash size={18} />,
          danger: true,
          onClick: () => setRemoving(menuFor),
        },
      ]
    : []

  const exportItems: SheetItem[] = exportFor
    ? [
        {
          key: 'md',
          label: '导出 Markdown（.md）',
          icon: <IconDownload size={18} />,
          onClick: () => void runExport(exportFor, 'md'),
        },
        {
          key: 'txt',
          label: '导出纯文本（.txt）',
          icon: <IconDownload size={18} />,
          onClick: () => void runExport(exportFor, 'txt'),
        },
        {
          key: 'copy',
          label: '复制全书到剪贴板',
          icon: <IconCards size={18} />,
          onClick: () => void runExport(exportFor, 'copy'),
        },
      ]
    : []

  return (
    <div className="app">
      <TopBar
        title="墨匣"
        subtitle={books.length > 0 ? `书架上有 ${books.length} 部作品` : '你的小说创作台'}
        right={
          <button
            type="button"
            className="iconbtn"
            aria-label="设置"
            onClick={() => navigate({ name: 'settings' })}
          >
            <IconGear size={20} />
          </button>
        }
      />

      <div className="page">
        {!ready ? (
          <div className="hint-box">正在打开书架…</div>
        ) : books.length === 0 ? (
          <Empty
            title="书架还空着"
            hint={
              <>
                点右下角的「＋」新建一部作品。
                <br />
                稿子只存在这台手机里，随时可以导出备份。
              </>
            }
          />
        ) : (
          books.map((book) => (
            <div key={book.id} className="book-card">
              <div className="book-card__head">
                <button
                  type="button"
                  style={{ flex: '1 1 auto', minWidth: 0, textAlign: 'left' }}
                  onClick={() => navigate({ name: 'write', bookId: book.id })}
                >
                  <div className="book-card__title">{book.title}</div>
                  {book.author ? <div className="book-card__author">{book.author}</div> : null}
                  <div className="book-card__meta">
                    <span>
                      <b>{formatCount(book.chars)}</b> 字
                    </span>
                    <span>
                      <b>{book.chapterCount}</b> 章
                    </span>
                    <span>最后编辑 {formatTime(book.updatedAt)}</span>
                  </div>
                </button>
                <button
                  type="button"
                  className="book-card__more"
                  aria-label="更多操作"
                  onClick={() => setMenuFor(book)}
                >
                  <IconMore size={18} />
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      <button type="button" className="fab" aria-label="新建作品" onClick={() => setCreating(true)}>
        <IconPlus size={26} />
      </button>

      <Sheet
        open={menuFor !== null}
        title={menuFor ? `《${menuFor.title}》` : ''}
        items={menuItems}
        onClose={() => setMenuFor(null)}
      />

      <Sheet
        open={exportFor !== null}
        title="导出全书"
        items={exportItems}
        onClose={() => setExportFor(null)}
      />

      <PromptModal
        open={creating}
        title="新建作品"
        desc="先起个名字，之后随时能改。"
        label="书名"
        placeholder="例如：长夜行舟"
        confirmText="开始写"
        onConfirm={(value) => void createBook(value)}
        onClose={() => setCreating(false)}
      />

      <InfoModal book={editing} onClose={() => setEditing(null)} onSaved={() => void refresh()} />

      <ConfirmModal
        open={removing !== null}
        title={removing ? `删除《${removing.title}》？` : ''}
        desc="这部作品的正文、章节和设定卡都会一并删掉，删了找不回来。建议先导出全书再删。"
        confirmText="确认删除"
        danger
        onConfirm={() => {
          if (removing) void removeBook(removing)
        }}
        onClose={() => setRemoving(null)}
      />
    </div>
  )
}
