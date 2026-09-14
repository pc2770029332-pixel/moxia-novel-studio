import { useCallback, useEffect, useState } from 'react'
import { ConfirmModal, Sheet, TopBar, type SheetItem } from '../components/ui'
import { IconBack, IconDownload, IconMore, IconTrash } from '../components/icons'
import * as store from '../lib/store'
import { navigate } from '../lib/router'
import { toast } from '../lib/toast'
import { describeError, exportBook, type ExportMode } from '../lib/exportBook'
import { isAiReady, modelForRole, useAiConfig } from '../lib/aiConfig'
import { clearAutoRun, pauseAutoRun, startAutoRun, useAutoRun } from '../lib/autoRun'
import { nextTask, stageName } from '../lib/scheduler'
import {
  STAGES,
  type Book,
  type Chapter,
  type ChapterPlan,
  type ProjectState,
  type StageInfo,
  type StageKey,
} from '../lib/types'

type Tone = 'todo' | 'doing' | 'done'

/** 已经接上的环节：点进去直接进执行页，其余的先弹说明 */
const RUNNABLE_STAGES: StageKey[] = ['outline', 'chapter-outline', 'draft', 'polish', 'memory']

/**
 * 可以单独设「跑完要不要停下来让我审」的环节。
 * 「本卷规划」不单列——它并进细纲那一批一起出（拍板第 1 条）。
 */
const REVIEW_STAGES: StageKey[] = ['outline', 'chapter-outline', 'draft', 'polish', 'memory']

interface StageView {
  info: StageInfo
  text: string
  tone: Tone
}

export function BookHome({ bookId }: { bookId: string }) {
  const ai = useAiConfig()
  const [book, setBook] = useState<Book | null>(null)
  const [project, setProject] = useState<ProjectState | null>(null)
  const [chapters, setChapters] = useState<Chapter[]>([])
  const [plans, setPlans] = useState<ChapterPlan[]>([])
  const [loading, setLoading] = useState(true)
  const [stageSheet, setStageSheet] = useState<StageInfo | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const auto = useAutoRun()

  const load = useCallback(async () => {
    const [b, p, c, pl] = await Promise.all([
      store.getBook(bookId),
      store.getProject(bookId),
      store.listChaptersInOrder(bookId),
      store.listPlans(bookId),
    ])
    setBook(b ?? null)
    setProject(p)
    setChapters(c)
    setPlans(pl)
    setLoading(false)
  }, [bookId])

  useEffect(() => {
    void load()
  }, [load])

  /* 已经是真实阅读顺序了（卷序 → 卷内序），章节号 = 下标 + 1 */
  const ordered = chapters

  const doneCount = ordered.filter((chapter) => chapter.content.trim().length > 0).length
  const target = project?.brief.totalChapters ?? 0
  const percent = target > 0 ? Math.min(100, Math.round((doneCount / target) * 100)) : 0

  const nextChapter = ordered.find((chapter) => chapter.content.trim().length === 0) ?? ordered[ordered.length - 1]
  const nextNo = nextChapter ? ordered.indexOf(nextChapter) + 1 : 0

  const stages: StageView[] = STAGES.map((info) => {
    if (!project) return { info, text: '未开始', tone: 'todo' as Tone }
    switch (info.key) {
      case 'outline':
        return project.outline.trim()
          ? { info, text: '已定稿', tone: 'done' as Tone }
          : { info, text: '未开始', tone: 'todo' as Tone }
      case 'volume-plan':
        /* 它不单独跑，是并进「章节细纲」那一批一起出的（拍板第 1 条）。
           原来写「未开始」，看着像漏了一步、在等它跑，其实是在等细纲那一批收下。 */
        return project.volumePlan.trim()
          ? { info, text: `第 ${project.volumePlanFor} 卷`, tone: 'done' as Tone }
          : { info, text: '并进细纲', tone: 'todo' as Tone }
      case 'chapter-outline': {
        const count = plans.filter((plan) => plan.outline.trim().length > 0).length
        return count > 0
          ? { info, text: `已出 ${count} 章`, tone: 'doing' as Tone }
          : { info, text: '未开始', tone: 'todo' as Tone }
      }
      case 'draft': {
        const count = ordered.filter((chapter) => (chapter.draft ?? '').trim().length > 0).length
        return count > 0
          ? { info, text: `初稿 ${count} 章`, tone: 'doing' as Tone }
          : { info, text: '未开始', tone: 'todo' as Tone }
      }
      case 'polish':
        return doneCount > 0
          ? { info, text: `定稿 ${doneCount} 章`, tone: 'doing' as Tone }
          : { info, text: '未开始', tone: 'todo' as Tone }
      case 'memory': {
        const count = plans.filter((plan) => plan.memory.trim().length > 0).length
        return count > 0
          ? { info, text: `已记 ${count} 章`, tone: 'doing' as Tone }
          : { info, text: '未开始', tone: 'todo' as Tone }
      }
      default:
        return { info, text: '未开始', tone: 'todo' as Tone }
    }
  })

  /**
   * 「全自动」总开关。
   *
   * 它其实是下面那一排细开关的**总闸**：打开就把五个环节全部设成「不打断」，
   * 关掉就恢复成推荐的默认（大纲 / 细纲 / 主笔 / 润色停下来审，记忆不停）。
   * 这样两个开关各管各的、不会打架：细开关管「哪一环停」，总闸一键全开或全关。
   */
  const toggleAuto = async () => {
    if (!project) return
    const on = !project.auto
    const next = await store.saveProject({
      ...project,
      auto: on,
      review: on
        ? { ...project.review, outline: false, 'chapter-outline': false, draft: false, polish: false, memory: false }
        : { ...project.review, outline: true, 'chapter-outline': true, draft: true, polish: true, memory: false },
    })
    setProject(next)
    toast(on ? '已开全自动：五个环节都不打断，一路跑到底' : '已关全自动：恢复成跑完停下来等你点头')
  }

  /** 单独一个环节要不要停下来审 */
  const toggleReview = async (key: StageKey) => {
    if (!project) return
    const next = await store.saveProject({
      ...project,
      review: { ...project.review, [key]: !project.review[key] },
    })
    setProject(next)
    toast(
      next.review[key]
        ? `「${stageName(key)}」跑完会停下来等你点头`
        : `「${stageName(key)}」跑完自动收下，不打断你`
    )
  }

  /**
   * 一路跑下去。
   *
   * 把「下一步该干什么」交给调度器算，然后把接力棒递给那一环的页面——
   * 它自己会开跑、自己判断过不过关、自己收下，然后回来接着算下一步。
   */
  const startRun = async () => {
    if (!project) {
      toast('先去把创作任务书填了')
      return
    }
    if (!isAiReady(ai)) {
      toast('先去设置里配好网关和密钥')
      return
    }
    /* 先算有没有活干，再动状态：一上来就 clear 的话，
       「按目标章数写完了」那句报告会在领导按下按钮的一瞬间消失，
       然后才告诉他「没什么可跑的」——先清后说，等于白说。 */
    const next = await nextTask(bookId)
    if (!next) {
      toast('按目标章数已经全部做完了，没什么可跑的')
      return
    }
    /* startAutoRun 自己会把状态整个重置成全新的一次，不用先 clear */
    await startAutoRun(bookId, next.stage, next.chapterNo)
    toast(`一路跑：先去「${stageName(next.stage)}」做${next.label}`)
    navigate({ name: 'stage', bookId, stage: next.stage })
  }

  const runExport = async (mode: ExportMode) => {
    try {
      toast(await exportBook(bookId, mode))
    } catch (error) {
      toast('导出失败：' + describeError(error))
    }
  }

  const removeBook = async () => {
    try {
      await store.deleteBook(bookId)
      toast('已删除')
      navigate({ name: 'shelf' })
    } catch (error) {
      toast('删除失败：' + describeError(error))
    }
  }

  const menuItems: SheetItem[] = [
    {
      key: 'export',
      label: '导出全书',
      icon: <IconDownload size={18} />,
      accent: true,
      onClick: () => setExportOpen(true),
    },
    {
      key: 'delete',
      label: '删除这部作品',
      icon: <IconTrash size={18} />,
      danger: true,
      onClick: () => setConfirmDelete(true),
    },
  ]

  const exportItems: SheetItem[] = [
    { key: 'md', label: '导出成 Markdown（.md）', onClick: () => void runExport('md') },
    { key: 'txt', label: '导出成纯文本（.txt）', onClick: () => void runExport('txt') },
    { key: 'copy', label: '复制全书到剪贴板', onClick: () => void runExport('copy') },
  ]

  const stageModel = stageSheet ? modelForRole(ai, stageSheet.role) : ''
  const stageItems: SheetItem[] = stageSheet
    ? [
        {
          key: 'model',
          label: stageModel ? `这一环用「${stageModel}」` : '还没指定模型，去设置里挑',
          onClick: () => navigate({ name: 'settings' }),
        },
        {
          key: 'brief',
          label: '去改创作任务书',
          onClick: () => navigate({ name: 'brief', bookId }),
        },
      ]
    : []

  /** 已经能跑的环节直接进执行页；还没接上的先弹个说明 */
  const openStage = (stage: StageInfo) => {
    if (RUNNABLE_STAGES.includes(stage.key)) {
      navigate({ name: 'stage', bookId, stage: stage.key })
      return
    }
    setStageSheet(stage)
  }

  if (loading) {
    return (
      <div className="app">
        <TopBar title="加载中…" />
        <div className="page">
          <div className="row__hint" style={{ padding: '20px 4px' }}>
            正在读取…
          </div>
        </div>
      </div>
    )
  }

  if (!book) {
    return (
      <div className="app">
        <TopBar
          left={
            <button type="button" className="iconbtn" aria-label="返回" onClick={() => navigate({ name: 'shelf' })}>
              <IconBack size={22} />
            </button>
          }
          title="找不到这部作品"
        />
        <div className="page">
          <div className="row__hint" style={{ padding: '20px 4px' }}>
            它可能已经被删掉了。
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="app">
      <TopBar
        left={
          <button type="button" className="iconbtn" aria-label="返回" onClick={() => navigate({ name: 'shelf' })}>
            <IconBack size={22} />
          </button>
        }
        title={book.title}
        subtitle={project?.brief.genre ? project.brief.genre : '还没填类型'}
        right={
          <button type="button" className="iconbtn" aria-label="更多" onClick={() => setMenuOpen(true)}>
            <IconMore size={22} />
          </button>
        }
      />

      <div className="page">
        {!isAiReady(ai) ? (
          <button type="button" className="notice" onClick={() => navigate({ name: 'settings' })}>
            <span className="notice__title">还没配 AI</span>
            <span className="notice__sub">去设置里填上网关地址和密钥，流水线才能跑起来</span>
          </button>
        ) : null}

        <div className="progress-card">
          <div className="progress-card__top">
            <span>已定稿 {doneCount} 章</span>
            <span>目标 {target > 0 ? target : '未定'} 章</span>
          </div>
          <div className="progress">
            <div className="progress__bar" style={{ width: `${percent}%` }} />
          </div>
        </div>

        <div className="section-title">
          创作流水线
          <button type="button" className={'switch' + (project?.auto ? ' switch--on' : '')} onClick={() => void toggleAuto()}>
            <span className="switch__knob" />
          </button>
        </div>

        {auto.bookId === bookId && auto.active ? (
          <div className="auto-banner">
            <span className="pulse" />
            <span className="auto-banner__title">一路跑：第 {auto.steps + 1} 步</span>
            <span className="auto-banner__note">
              正在跑「{auto.stage ? stageName(auto.stage) : ''}」
              {auto.chapterNo > 0 ? ` 第 ${auto.chapterNo} 章` : ''}
            </span>
            <button type="button" className="mini" onClick={() => void pauseAutoRun()}>
              暂停
            </button>
          </div>
        ) : null}

        {auto.bookId === bookId && auto.note ? (
          <div className="auto-banner auto-banner--halt">
            <span className="auto-banner__title">
              {auto.waiting ? '到你点头了' : '一路跑停住了'}
            </span>
            <span className="auto-banner__note">{auto.note}</span>
            {auto.active ? (
              <button type="button" className="mini" onClick={() => void pauseAutoRun()}>
                暂停
              </button>
            ) : (
              <button type="button" className="mini" onClick={() => void clearAutoRun()}>
                知道了
              </button>
            )}
          </div>
        ) : null}

        <div className="pipeline">
          {stages.map((stage) => (
            <button
              key={stage.info.key}
              type="button"
              className="stage"
              onClick={() => openStage(stage.info)}
            >
              <span className={'stage__dot stage__dot--' + stage.tone} />
              <span className="stage__main">
                <span className="stage__name">{stage.info.label}</span>
                <span className="stage__duty">{stage.info.duty}</span>
              </span>
              <span className={'stage__badge stage__badge--' + stage.tone}>{stage.text}</span>
            </button>
          ))}
        </div>

        <div className="auto-hint">
          {project?.auto
            ? '全自动：跑起来之后一路到底，不打断你。出问题会自动停下报告。'
            : '逐步审核：每个环节跑完会停下来，你点头了才继续。'}
        </div>

        <div className="section-title">哪些环节停下来让我审</div>
        <div className="list">
          {REVIEW_STAGES.map((key) => (
            <button key={key} type="button" className="list__item" onClick={() => void toggleReview(key)}>
              <div className="list__main">
                <div className="list__title">{stageName(key)}</div>
                <div className="list__sub">
                  {project?.review[key]
                    ? '跑完停下来，你点头了才继续'
                    : '跑完自动收下，不打断你'}
                </div>
              </div>
              <span className={'rev-switch' + (project?.review[key] ? ' rev-switch--on' : '')}>
                <span className="switch__knob" />
              </span>
            </button>
          ))}
        </div>
        <div className="hint-box">
          上面这一排只管「一路跑」的时候停不停。跑的时候我还会盯着质量：
          返回是空的、格式不对、字数差太多，会自动重来一次；再不行就停下来告诉你为什么，
          绝不会把明显不合格的东西当成品收下。
        </div>

        <div className="section-title">快捷入口</div>
        <div className="list">
          <button type="button" className="list__item" onClick={() => navigate({ name: 'brief', bookId })}>
            <div className="list__main">
              <div className="list__title">创作任务书</div>
              <div className="list__sub">类型、一句话故事、目标读者、风格、篇幅</div>
            </div>
          </button>
          <button type="button" className="list__item" onClick={() => navigate({ name: 'bible', bookId })}>
            <div className="list__main">
              <div className="list__title">人物与设定</div>
              <div className="list__sub">人物卡、世界观、灵感，以及逐章梗概</div>
            </div>
          </button>
          <button type="button" className="list__item" onClick={() => setExportOpen(true)}>
            <div className="list__main">
              <div className="list__title">导出全书</div>
              <div className="list__sub">导出成 Markdown 或纯文本</div>
            </div>
          </button>
        </div>

        <div className="hint-box">
          {project?.outline.trim()
            ? '点上面任意一环进去跑。六环现在都能用了：大纲 → 细纲 → 主笔 → 润色 → 记忆。'
            : '点「全书大纲」开始。先有大纲，细纲才有依据。'}
        </div>
      </div>

      <div className="bottom-bar">
        <button
          type="button"
          className="btn btn--primary"
          style={{ flex: '1 1 0' }}
          disabled={!nextChapter}
          onClick={() =>
            nextChapter && navigate({ name: 'write', bookId, chapterId: nextChapter.id })
          }
        >
          {nextChapter ? `继续写第 ${nextNo} 章` : '还没有章节'}
        </button>
        <button
          type="button"
          className="btn btn--ghost"
          style={{ flex: '1 1 0' }}
          /* 只有「这一本自己在跑」才禁用。别的书在跑不该连累这一本点不动 */
          disabled={auto.bookId === bookId && auto.active}
          onClick={() => void startRun()}
        >
          {auto.bookId === bookId && auto.note && !auto.active ? '再跑一次' : '一路跑下去'}
        </button>
      </div>

      <Sheet
        open={menuOpen}
        title={book.title}
        items={menuItems}
        onClose={() => setMenuOpen(false)}
      />

      <Sheet
        open={exportOpen}
        title="导出全书"
        items={exportItems}
        onClose={() => setExportOpen(false)}
      />

      <Sheet
        open={stageSheet !== null}
        title={stageSheet?.label}
        items={stageItems}
        onClose={() => setStageSheet(null)}
      />

      <ConfirmModal
        open={confirmDelete}
        title={`删除《${book.title}》？`}
        desc="这部作品的正文、设定、AI 进度都会被删掉，找不回来。建议先导出备份。"
        confirmText="我确定，删除"
        danger
        onConfirm={() => void removeBook()}
        onClose={() => setConfirmDelete(false)}
      />
    </div>
  )
}
