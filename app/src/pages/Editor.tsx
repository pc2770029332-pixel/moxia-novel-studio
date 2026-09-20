import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ConfirmModal, Modal, PromptModal, Sheet, TopBar, type SheetItem } from '../components/ui'
import {
  IconBack,
  IconCards,
  IconClose,
  IconDownload,
  IconList,
  IconMore,
  IconPencil,
  IconPlus,
  IconTrash,
} from '../components/icons'
import * as store from '../lib/store'
import type { Book, Chapter, Volume } from '../lib/types'
import {
  buildOutline,
  cnNumber,
  countChars,
  countParagraphs,
  errorMessage,
  flattenOutline,
  formatCount,
} from '../lib/text'
import { goBack, navigate, replaceRoute } from '../lib/router'
import { toast } from '../lib/toast'
import { describeError, exportBook } from '../lib/exportBook'

type SaveState = 'idle' | 'saving' | 'saved'

export function Editor({ bookId, chapterId }: { bookId: string; chapterId?: string }) {
  const [book, setBook] = useState<Book | null>(null)
  const [volumes, setVolumes] = useState<Volume[]>([])
  const [chapters, setChapters] = useState<Chapter[]>([])
  const [currentId, setCurrentId] = useState<string | undefined>(chapterId)
  const [draft, setDraft] = useState('')
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [ready, setReady] = useState(false)

  const [drawerOpen, setDrawerOpen] = useState(false)
  const [chapterMenuOpen, setChapterMenuOpen] = useState(false)
  const [renamingChapter, setRenamingChapter] = useState(false)
  const [summaryOpen, setSummaryOpen] = useState(false)
  const [summaryDraft, setSummaryDraft] = useState('')
  const [removingChapter, setRemovingChapter] = useState(false)
  const [volumeMenuFor, setVolumeMenuFor] = useState<Volume | null>(null)
  const [renamingVolume, setRenamingVolume] = useState<Volume | null>(null)
  const [volumeSummaryFor, setVolumeSummaryFor] = useState<Volume | null>(null)
  const [removingVolume, setRemovingVolume] = useState<Volume | null>(null)
  const [creatingVolume, setCreatingVolume] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)

  const pendingRef = useRef<{ id: string; text: string } | null>(null)
  const timerRef = useRef<number | null>(null)

  /* ------------------------------------------------------------ 读数据 */

  useEffect(() => {
    let alive = true
    setReady(false)
    void (async () => {
      try {
        const loaded = await store.getBook(bookId)
        if (!alive) return
        if (!loaded) {
          toast('找不到这部作品')
          goBack()
          return
        }
        const [vs, cs] = await Promise.all([
          store.listVolumes(bookId),
          store.listChapters(bookId),
        ])
        if (!alive) return
        setBook(loaded)
        setVolumes(vs)
        setChapters(cs)
        const chosen =
          chapterId && cs.some((c) => c.id === chapterId)
            ? chapterId
            : cs.length > 0
              ? [...cs].sort((a, b) => b.updatedAt - a.updatedAt)[0].id
              : undefined
        setCurrentId(chosen)
        setReady(true)
      } catch (error) {
        toast('打开失败：' + errorMessage(error))
      }
    })()
    return () => {
      alive = false
    }
  }, [bookId, chapterId])

  /* ------------------------------------------------------------ 保存 */

  const flush = useCallback(async () => {
    const pending = pendingRef.current
    if (!pending) return
    pendingRef.current = null
    setSaveState('saving')
    try {
      await store.saveChapterContent(pending.id, pending.text)
      setChapters((prev) =>
        prev.map((chapter) =>
          chapter.id === pending.id
            ? {
                ...chapter,
                content: pending.text,
                chars: countChars(pending.text),
                updatedAt: Date.now(),
              }
            : chapter
        )
      )
      setSaveState('saved')
    } catch (error) {
      toast('保存失败：' + errorMessage(error))
      setSaveState('idle')
    }
  }, [])

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') void flush()
    }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', onHide)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', onHide)
    }
  }, [flush])

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      void flush()
    },
    [flush]
  )

  const onDraftChange = (value: string) => {
    setDraft(value)
    if (!currentId) return
    pendingRef.current = { id: currentId, text: value }
    setSaveState('idle')
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      void flush()
    }, 800)
  }

  const stopTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }

  /* ------------------------------------------------------------ 派生数据 */

  const outline = useMemo(() => buildOutline(volumes, chapters), [volumes, chapters])
  const flat = useMemo(() => flattenOutline(outline), [outline])
  const currentChapter = chapters.find((chapter) => chapter.id === currentId)
  const currentIndex = flat.findIndex((chapter) => chapter.id === currentId)
  const prevChapter = currentIndex > 0 ? flat[currentIndex - 1] : undefined
  const nextChapter =
    currentIndex >= 0 && currentIndex < flat.length - 1 ? flat[currentIndex + 1] : undefined

  /* ------------------------------------------------------------ 章节操作 */

  const openChapter = async (id: string) => {
    setDrawerOpen(false)
    if (id === currentId) return
    stopTimer()
    await flush()
    setCurrentId(id)
    setDraft(chapters.find((chapter) => chapter.id === id)?.content ?? '')
    replaceRoute({ name: 'write', bookId, chapterId: id })
  }

  const renameChapter = async (title: string) => {
    if (!currentChapter) return
    try {
      await store.saveChapterMeta(currentChapter.id, { title: title.trim() || '无标题' })
      setChapters((prev) =>
        prev.map((chapter) =>
          chapter.id === currentChapter.id
            ? { ...chapter, title: title.trim() || '无标题' }
            : chapter
        )
      )
      toast('已改名')
    } catch (error) {
      toast('改名失败：' + errorMessage(error))
    }
  }

  const saveSummary = async () => {
    if (!currentChapter) return
    try {
      await store.saveChapterMeta(currentChapter.id, { summary: summaryDraft })
      setChapters((prev) =>
        prev.map((chapter) =>
          chapter.id === currentChapter.id ? { ...chapter, summary: summaryDraft } : chapter
        )
      )
      toast('本章梗概已保存')
    } catch (error) {
      toast('保存失败：' + errorMessage(error))
    }
  }

  const addChapter = async (volume: Volume) => {
    try {
      stopTimer()
      await flush()
      const chapter = await store.createChapter(bookId, volume.id)
      setChapters((prev) => [...prev, chapter])
      setCurrentId(chapter.id)
      setDraft('')
      setDrawerOpen(false)
      replaceRoute({ name: 'write', bookId, chapterId: chapter.id })
      toast(`已在《${volume.title}》下新建一章`)
    } catch (error) {
      toast('新建章节失败：' + errorMessage(error))
    }
  }

  const removeChapter = async () => {
    if (!currentChapter) return
    try {
      const doomedId = currentChapter.id
      const index = flat.findIndex((chapter) => chapter.id === doomedId)
      await store.deleteChapter(doomedId)
      const rest = chapters.filter((chapter) => chapter.id !== doomedId)
      setChapters(rest)
      const fallback = rest[index] ?? rest[index - 1] ?? rest[0]
      setCurrentId(fallback?.id)
      setDraft(fallback?.content ?? '')
      toast('已删除本章')
    } catch (error) {
      toast('删除失败：' + errorMessage(error))
    }
  }

  const moveChapterTo = async (direction: 'prev' | 'next') => {
    if (!currentChapter) return
    try {
      stopTimer()
      await flush()
      await store.moveChapterToAdjacentVolume(currentChapter.id, direction)
      const [vs, cs] = await Promise.all([store.listVolumes(bookId), store.listChapters(bookId)])
      setVolumes(vs)
      setChapters(cs)
      toast(direction === 'prev' ? '已移到上一卷' : '已移到下一卷')
    } catch (error) {
      toast('移动失败：' + errorMessage(error))
    }
  }

  const reorderChapter = async (direction: 'up' | 'down') => {
    if (!currentChapter) return
    try {
      await store.moveChapter(currentChapter.id, direction)
      const cs = await store.listChapters(bookId)
      setChapters(cs)
    } catch (error) {
      toast('移动失败：' + errorMessage(error))
    }
  }

  /* ------------------------------------------------------------ 卷操作 */

  const addVolume = async (title: string) => {
    try {
      const volume = await store.createVolume(bookId, title)
      setVolumes((prev) => [...prev, volume])
      toast(`已新建《${volume.title}》`)
    } catch (error) {
      toast('新建卷失败：' + errorMessage(error))
    }
  }

  const renameVolume = async (volume: Volume, title: string) => {
    try {
      await store.saveVolume(volume.id, { title: title.trim() || '未命名卷' })
      setVolumes((prev) =>
        prev.map((item) =>
          item.id === volume.id ? { ...item, title: title.trim() || '未命名卷' } : item
        )
      )
      toast('已改名')
    } catch (error) {
      toast('改名失败：' + errorMessage(error))
    }
  }

  const saveVolumeSummary = async (volume: Volume, text: string) => {
    try {
      await store.saveVolume(volume.id, { summary: text })
      setVolumes((prev) =>
        prev.map((item) => (item.id === volume.id ? { ...item, summary: text } : item))
      )
      toast('本卷梗概已保存')
    } catch (error) {
      toast('保存失败：' + errorMessage(error))
    }
  }

  const removeVolume = async (volume: Volume) => {
    try {
      stopTimer()
      await flush()
      await store.deleteVolume(volume.id)
      const [vs, cs] = await Promise.all([store.listVolumes(bookId), store.listChapters(bookId)])
      setVolumes(vs)
      setChapters(cs)
      if (!cs.some((chapter) => chapter.id === currentId)) {
        const fallback = cs[0]
        setCurrentId(fallback?.id)
        setDraft(fallback?.content ?? '')
      }
      toast('已删除该卷及其中的章节')
    } catch (error) {
      toast('删除失败：' + errorMessage(error))
    }
  }

  const moveVolumeTo = async (volume: Volume, direction: 'up' | 'down') => {
    try {
      await store.moveVolume(volume.id, direction)
      setVolumes(await store.listVolumes(bookId))
    } catch (error) {
      toast('移动失败：' + errorMessage(error))
    }
  }

  /* ------------------------------------------------------------ 渲染 */

  if (!ready) {
    return (
      <div className="app">
        <TopBar left={<BackButton />} title="正在打开…" />
        <div className="page">
          <div className="hint-box">正在读取稿子…</div>
        </div>
      </div>
    )
  }

  if (!book) {
    return (
      <div className="app">
        <TopBar left={<BackButton />} title="作品不存在" />
      </div>
    )
  }

  const volumeIndex = currentChapter
    ? volumes.findIndex((volume) => volume.id === currentChapter.volumeId)
    : -1

  const chapterMenuItems: SheetItem[] = currentChapter
    ? [
        {
          key: 'rename',
          label: '重命名本章',
          icon: <IconPencil size={18} />,
          onClick: () => setRenamingChapter(true),
        },
        {
          key: 'summary',
          label: '写本章梗概',
          icon: <IconList size={18} />,
          onClick: () => {
            setSummaryDraft(currentChapter.summary ?? '')
            setSummaryOpen(true)
          },
        },
        {
          key: 'up',
          label: '本章上移',
          icon: <IconPencil size={18} />,
          onClick: () => void reorderChapter('up'),
        },
        {
          key: 'down',
          label: '本章下移',
          icon: <IconPencil size={18} />,
          onClick: () => void reorderChapter('down'),
        },
        ...(volumeIndex > 0
          ? [
              {
                key: 'prevVol',
                label: '移到上一卷',
                icon: <IconList size={18} />,
                onClick: () => void moveChapterTo('prev'),
              } satisfies SheetItem,
            ]
          : []),
        ...(volumeIndex >= 0 && volumeIndex < volumes.length - 1
          ? [
              {
                key: 'nextVol',
                label: '移到下一卷',
                icon: <IconList size={18} />,
                onClick: () => void moveChapterTo('next'),
              } satisfies SheetItem,
            ]
          : []),
        {
          key: 'export',
          label: '导出全书',
          icon: <IconDownload size={18} />,
          onClick: () => setExportOpen(true),
        },
        {
          key: 'bible',
          label: '人物与设定',
          icon: <IconCards size={18} />,
          onClick: () => navigate({ name: 'bible', bookId }),
        },
        {
          key: 'delete',
          label: '删除本章',
          icon: <IconTrash size={18} />,
          danger: true,
          onClick: () => setRemovingChapter(true),
        },
      ]
    : []

  const exportItems: SheetItem[] = [
    {
      key: 'md',
      label: '导出 Markdown（.md）',
      icon: <IconDownload size={18} />,
      onClick: () => void runExport('md'),
    },
    {
      key: 'txt',
      label: '导出纯文本（.txt）',
      icon: <IconDownload size={18} />,
      onClick: () => void runExport('txt'),
    },
    {
      key: 'copy',
      label: '复制全书到剪贴板',
      icon: <IconCards size={18} />,
      onClick: () => void runExport('copy'),
    },
  ]

  return (
    <div className="app">
      <TopBar
        left={<BackButton />}
        title={currentChapter ? currentChapter.title : book.title}
        subtitle={
          currentChapter
            ? volumes.find((volume) => volume.id === currentChapter.volumeId)?.title
            : '这部作品还没有章节'
        }
        right={
          <>
            <button
              type="button"
              className="iconbtn"
              aria-label="目录"
              onClick={() => setDrawerOpen(true)}
            >
              <IconList size={20} />
            </button>
            <button
              type="button"
              className="iconbtn"
              aria-label="本章操作"
              disabled={!currentChapter}
              onClick={() => setChapterMenuOpen(true)}
            >
              <IconMore size={20} />
            </button>
          </>
        }
      />

      <div className="editor">
        {/* ★ 非受控（`key` + `defaultValue`），别改回 `value`（2026-09-20 修）：
            受控写法下每打一个字都要走一遍 React 渲染，中文输入法组合期间被打断，
            光标就会乱跳。现在打字完全不惊动 React，只有换章时靠 `key` 重建输入框。 */}
        <textarea
          key={currentId ?? 'no-chapter'}
          className="editor__area"
          defaultValue={draft}
          onChange={(event) => onDraftChange(event.target.value)}
          placeholder={
            currentChapter
              ? '在这里落笔。写下的每个字都会自动保存到这台手机。'
              : '还没有章节，点右上角的目录图标新建一章。'
          }
          disabled={!currentChapter}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
        <div className="editor__foot">
          <div className="editor__stat">
            <span>{formatCount(countChars(draft))} 字</span>
            <span>{countParagraphs(draft)} 段</span>
            {/* ★ 固定占位，别改回「出现/消失」（2026-09-20 修）：
                这两个字忽隐忽现会让这一行忽宽忽窄 → 窄屏上把「上一章/下一章」挤得换行
                → 底部栏变高 → 正文框变矮 → 领导正看的那一行就跑了。
                而停笔 800 毫秒就自动保存一次，等于每停一次笔跳一下。现在位置永远占着。 */}
            <span className="editor__saveflag">
              {saveState === 'saving' ? '保存中…' : saveState === 'saved' ? '已保存' : ''}
            </span>
          </div>
          <button
            type="button"
            className="editor__navbtn"
            disabled={!prevChapter}
            onClick={() => prevChapter && void openChapter(prevChapter.id)}
          >
            上一章
          </button>
          <button
            type="button"
            className="editor__navbtn"
            disabled={!nextChapter}
            onClick={() => nextChapter && void openChapter(nextChapter.id)}
          >
            下一章
          </button>
        </div>
      </div>

      {drawerOpen ? (
        <div className="drawer">
          <div className="drawer__mask" onClick={() => setDrawerOpen(false)} />
          <div className="drawer__panel">
            <div className="drawer__head">
              <div className="drawer__title">目录</div>
              <button
                type="button"
                className="iconbtn"
                aria-label="新建一卷"
                onClick={() => setCreatingVolume(true)}
              >
                <IconPlus size={20} />
              </button>
              <button
                type="button"
                className="iconbtn"
                aria-label="关闭"
                onClick={() => setDrawerOpen(false)}
              >
                <IconClose size={20} />
              </button>
            </div>
            <div className="drawer__body">
              {outline.map((group) => (
                <div key={group.volume.id}>
                  <div className="vol-header">
                    <span className="vol-header__title">{group.volume.title}</span>
                    <button
                      type="button"
                      className="mini"
                      onClick={() => void addChapter(group.volume)}
                    >
                      加一章
                    </button>
                    <button
                      type="button"
                      className="iconbtn"
                      aria-label="本卷操作"
                      onClick={() => setVolumeMenuFor(group.volume)}
                    >
                      <IconMore size={18} />
                    </button>
                  </div>
                  <div className="list">
                    {group.chapters.length === 0 ? (
                      <div className="list__item">
                        <div className="list__main">
                          <div className="list__sub">这一卷还空着</div>
                        </div>
                      </div>
                    ) : (
                      group.chapters.map((chapter) => (
                        <button
                          key={chapter.id}
                          type="button"
                          className={
                            'list__item' + (chapter.id === currentId ? ' list__item--active' : '')
                          }
                          onClick={() => void openChapter(chapter.id)}
                        >
                          <div className="list__main">
                            <div className="list__title">{chapter.title}</div>
                          </div>
                          <div className="list__trail">
                            {chapter.chars > 0 ? `${formatCount(chapter.chars)} 字` : '空白'}
                          </div>
                        </button>
                      ))
                    )}
                  </div>
                </div>
              ))}
              <div style={{ marginTop: 18 }}>
                <button
                  type="button"
                  className="btn btn--ghost btn--block"
                  onClick={() => setCreatingVolume(true)}
                >
                  <IconPlus size={18} />
                  新建一卷
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      <Sheet
        open={chapterMenuOpen}
        title={currentChapter ? currentChapter.title : ''}
        items={chapterMenuItems}
        onClose={() => setChapterMenuOpen(false)}
      />

      <Sheet
        open={volumeMenuFor !== null}
        title={volumeMenuFor ? `《${volumeMenuFor.title}》` : ''}
        items={
          volumeMenuFor
            ? [
                {
                  key: 'add',
                  label: '在这一卷加一章',
                  icon: <IconPlus size={18} />,
                  accent: true,
                  onClick: () => void addChapter(volumeMenuFor),
                },
                {
                  key: 'rename',
                  label: '卷名改名',
                  icon: <IconPencil size={18} />,
                  onClick: () => setRenamingVolume(volumeMenuFor),
                },
                {
                  key: 'summary',
                  label: '写本卷梗概',
                  icon: <IconList size={18} />,
                  onClick: () => setVolumeSummaryFor(volumeMenuFor),
                },
                {
                  key: 'up',
                  label: '这一卷上移',
                  icon: <IconPencil size={18} />,
                  onClick: () => void moveVolumeTo(volumeMenuFor, 'up'),
                },
                {
                  key: 'down',
                  label: '这一卷下移',
                  icon: <IconPencil size={18} />,
                  onClick: () => void moveVolumeTo(volumeMenuFor, 'down'),
                },
                {
                  key: 'delete',
                  label: '删除这一卷',
                  icon: <IconTrash size={18} />,
                  danger: true,
                  onClick: () => setRemovingVolume(volumeMenuFor),
                },
              ]
            : []
        }
        onClose={() => setVolumeMenuFor(null)}
      />

      <Sheet open={exportOpen} title="导出全书" items={exportItems} onClose={() => setExportOpen(false)} />

      <PromptModal
        open={renamingChapter}
        title="本章叫什么"
        label="章节名"
        defaultValue={currentChapter?.title ?? ''}
        confirmText="保存"
        onConfirm={(value) => void renameChapter(value)}
        onClose={() => setRenamingChapter(false)}
      />

      <PromptModal
        open={renamingVolume !== null}
        title="改卷名"
        label="卷名"
        defaultValue={renamingVolume?.title ?? ''}
        confirmText="保存"
        onConfirm={(value) => {
          if (renamingVolume) void renameVolume(renamingVolume, value)
        }}
        onClose={() => setRenamingVolume(null)}
      />

      <PromptModal
        open={creatingVolume}
        title="新建一卷"
        desc="卷只是分组，比如「第一卷 少年时」。"
        label="卷名"
        defaultValue={`第${cnNumber(volumes.length + 1)}卷`}
        confirmText="建好"
        onConfirm={(value) => void addVolume(value)}
        onClose={() => setCreatingVolume(false)}
      />

      <Modal
        open={summaryOpen}
        title="本章梗概"
        desc="写给自己看的一句话提要，导出时可以带上，也方便回头找线索。"
        onClose={() => setSummaryOpen(false)}
      >
        <div className="field">
          <textarea
            className="textarea"
            value={summaryDraft}
            onChange={(event) => setSummaryDraft(event.target.value)}
            placeholder="这一章发生了什么？"
          />
        </div>
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={() => setSummaryOpen(false)}>
            取消
          </button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => {
              void saveSummary()
              setSummaryOpen(false)
            }}
          >
            保存
          </button>
        </div>
      </Modal>

      <VolumeSummaryModal
        volume={volumeSummaryFor}
        onClose={() => setVolumeSummaryFor(null)}
        onSave={(volume, text) => void saveVolumeSummary(volume, text)}
      />

      <ConfirmModal
        open={removingChapter}
        title={currentChapter ? `删除《${currentChapter.title}》？` : ''}
        desc="这一章的正文会一起删掉，删了找不回来。"
        confirmText="确认删除"
        danger
        onConfirm={() => void removeChapter()}
        onClose={() => setRemovingChapter(false)}
      />

      <ConfirmModal
        open={removingVolume !== null}
        title={removingVolume ? `删除《${removingVolume.title}》？` : ''}
        desc="这一卷以及卷里的所有章节都会被删掉，删了找不回来。"
        confirmText="确认删除"
        danger
        onConfirm={() => {
          if (removingVolume) void removeVolume(removingVolume)
        }}
        onClose={() => setRemovingVolume(null)}
      />
    </div>
  )

  async function runExport(mode: 'md' | 'txt' | 'copy') {
    try {
      stopTimer()
      await flush()
      toast('正在整理全书…')
      toast(await exportBook(bookId, mode))
    } catch (error) {
      toast('导出失败：' + describeError(error))
    }
  }
}

function BackButton() {
  return (
    <button type="button" className="iconbtn" aria-label="返回" onClick={() => goBack()}>
      <IconBack size={22} />
    </button>
  )
}

function VolumeSummaryModal({
  volume,
  onClose,
  onSave,
}: {
  volume: Volume | null
  onClose: () => void
  onSave: (volume: Volume, text: string) => void
}) {
  const [text, setText] = useState('')

  useEffect(() => {
    if (volume) setText(volume.summary ?? '')
  }, [volume])

  if (!volume) return null

  return (
    <Modal
      open
      title={`《${volume.title}》梗概`}
      desc="这一卷大致要讲什么？写完回头看会很省事。"
      onClose={onClose}
    >
      <div className="field">
        <textarea
          className="textarea"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="这一卷的主线是……"
        />
      </div>
      <div className="modal__actions">
        <button type="button" className="btn btn--ghost" onClick={onClose}>
          取消
        </button>
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => {
            onSave(volume, text)
            onClose()
          }}
        >
          保存
        </button>
      </div>
    </Modal>
  )
}
