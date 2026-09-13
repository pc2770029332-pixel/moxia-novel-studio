import { useEffect, useState } from 'react'
import { TopBar } from '../components/ui'
import { IconBack } from '../components/icons'
import * as store from '../lib/store'
import { navigate } from '../lib/router'
import { toast } from '../lib/toast'
import { DEFAULT_BRIEF, type ProjectBrief } from '../lib/types'

/** 常见类型，点一下就填上，也可以自己改 */
const GENRE_PRESETS = ['都市', '悬疑', '犯罪', '玄幻', '科幻', '历史', '言情', '现实']

/**
 * 创作任务书。
 * 不传 bookId 就是新建作品；传了就是回来改立项信息。
 */
export function BriefEditor({ bookId }: { bookId?: string }) {
  const editing = Boolean(bookId)
  const [title, setTitle] = useState('')
  const [brief, setBrief] = useState<ProjectBrief>({ ...DEFAULT_BRIEF })
  const [more, setMore] = useState(false)
  const [busy, setBusy] = useState(false)
  const [ready, setReady] = useState(!editing)

  useEffect(() => {
    if (!bookId) return
    let alive = true
    void (async () => {
      const [book, project] = await Promise.all([store.getBook(bookId), store.getProject(bookId)])
      if (!alive) return
      if (book) setTitle(book.title)
      setBrief({ ...project.brief })
      /* 填过东西的，默认把「更多设置」展开，省得用户找不到 */
      setMore(Boolean(project.brief.style || project.brief.theme || project.brief.reference))
      setReady(true)
    })()
    return () => {
      alive = false
    }
  }, [bookId])

  const patch = (part: Partial<ProjectBrief>) => setBrief((prev) => ({ ...prev, ...part }))

  const submit = async () => {
    if (busy) return
    if (!title.trim()) {
      toast('先给作品起个名字')
      return
    }
    setBusy(true)
    try {
      if (bookId) {
        const book = await store.getBook(bookId)
        if (book && book.title !== title.trim()) {
          await store.updateBookInfo(bookId, { title: title.trim() })
        }
        const project = await store.getProject(bookId)
        await store.saveProject({ ...project, brief })
        toast('任务书已保存')
        navigate({ name: 'book', bookId })
        return
      }
      const book = await store.createBook(title)
      const project = await store.getProject(book.id)
      await store.saveProject({ ...project, brief })
      toast('建好了')
      navigate({ name: 'book', bookId: book.id })
    } catch (error) {
      toast('没保存成：' + (error instanceof Error ? error.message : String(error)))
    } finally {
      setBusy(false)
    }
  }

  if (!ready) {
    return (
      <div className="app">
        <TopBar title="创作任务书" />
        <div className="page">
          <div className="row__hint" style={{ padding: '20px 4px' }}>
            正在读取…
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="app">
      <TopBar
        left={
          <button
            type="button"
            className="iconbtn"
            aria-label="返回"
            onClick={() =>
              bookId ? navigate({ name: 'book', bookId }) : navigate({ name: 'shelf' })
            }
          >
            <IconBack size={22} />
          </button>
        }
        title={editing ? '创作任务书' : '新建作品'}
        subtitle="填得越清楚，AI 越懂你要什么"
      />

      <div className="page">
        <div className="list">
          <div className="row" style={{ display: 'block' }}>
            <div className="row__label" style={{ marginBottom: 6 }}>
              书名
            </div>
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
              placeholder="用一句话说清这本书讲什么。例如：心理学硕士入职一家营销公司，第三天发现自己在教话术员摧毁陌生人的判断力"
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

        <button type="button" className="more-toggle" onClick={() => setMore((value) => !value)}>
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
                placeholder="一句话立意，例如：骗局的核心不是谎言，是让你自己想相信"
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
                    onChange={(event) => patch({ wordsPerChapter: Number(event.target.value) || 0 })}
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
          {editing
            ? '改了任务书之后，后面生成的环节会用新的设定。已经写好的章节不会自动重写。'
            : '现在只填个书名也能建，其余留空 AI 会自己补。不过填得越具体，出来的东西越贴你的想法。'}
        </div>
      </div>

      <div className="bottom-bar">
        <button
          type="button"
          className="btn btn--primary"
          style={{ width: '100%' }}
          disabled={busy}
          onClick={() => void submit()}
        >
          {busy ? '正在保存…' : editing ? '保存' : '建好，进去看看'}
        </button>
      </div>
    </div>
  )
}
