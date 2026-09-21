/**
 * 参照库（蒸馏）列表页。
 *
 * ★ 这里要跟「书架」划清界限，界面上也得说清楚 —— 领导第一次看到
 * 「导入一本书」多半会以为要把别人的书塞进书架。所以页首那句话必须写明：
 * **导进来的书不进书架，抽出来的是「这类场面该怎么写」的写法参考。**
 */

import { useCallback, useEffect, useState } from 'react'
import { ConfirmModal, Empty, TopBar } from '../../components/ui'
import { IconBack, IconPlus, IconTrash } from '../../components/icons'
import * as store from '../../lib/store'
import type { DistillJob } from '../../lib/types'
import { DISTILL_STATUS_LABEL } from '../../lib/types'
import { formatTime, errorMessage } from '../../lib/text'
import { goBack, navigate } from '../../lib/router'
import { toast } from '../../lib/toast'
import { progressPercent, progressText } from '../../lib/distill/run'

interface Row {
  job: DistillJob
  total: number
  accepted: number
}

export function Library() {
  const [rows, setRows] = useState<Row[]>([])
  const [ready, setReady] = useState(false)
  const [removing, setRemoving] = useState<DistillJob | null>(null)

  const refresh = useCallback(async () => {
    try {
      const jobs = await store.listDistills()
      const counted = await Promise.all(
        jobs.map(async (job) => {
          const refs = await store.listDistillRefs(job.id)
          /* ⚠️ 被别名归并吸收掉的条目不算数 —— 它们还在库里（为的是能拆开还原），
             但在审核页看不到、也不会进提示词。算进来的话，条数对不上，领导会以为丢了。 */
          const live = refs.filter((ref) => !ref.absorbedInto)
          return { job, total: live.length, accepted: live.filter((r) => r.acceptedAt).length }
        })
      )
      setRows(counted)
    } catch (error) {
      toast('读取参照库失败：' + errorMessage(error))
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

  const remove = async (job: DistillJob) => {
    try {
      await store.deleteDistill(job.id)
      toast(`已删除《${job.sourceTitle}》的参照库`)
      await refresh()
    } catch (error) {
      toast('删除失败：' + errorMessage(error))
    }
  }

  const open = (row: Row) => {
    if (row.job.status === 'done') {
      navigate({ name: 'distill-review', distillId: row.job.id })
    } else {
      navigate({ name: 'distill-run', distillId: row.job.id })
    }
  }

  return (
    <div className="app">
      <TopBar
        title="参照库"
        subtitle={rows.length > 0 ? `${rows.length} 本参考书` : '从别人的书里学写法'}
        left={
          <button
            type="button"
            className="iconbtn"
            aria-label="返回书架"
            onClick={() => goBack({ name: 'shelf' })}
          >
            <IconBack size={20} />
          </button>
        }
      />

      <div className="page">
        <div className="hint-box" style={{ paddingTop: 4 }}>
          把一本<b>同题材</b>的小说导进来，AI 会从里面挑出「这种场面该怎么写」——
          比如谈判怎么推进、反转怎么收、人物为什么这么做才说得通。
          <br />
          你开新书的时候，主笔写到相似的场面就会回头参考这些。
          <br />
          <br />
          导进来的书<b>不会进你的书架</b>，也<b>不会变成你书里的设定</b>。
          这里只存「写法」，不存「情节」—— 借怎么写是学习，借写了什么就是抄了。
        </div>

        {!ready ? (
          <div className="hint-box">正在打开参照库…</div>
        ) : rows.length === 0 ? (
          <Empty
            title="还没有参照库"
            hint={
              <>
                点下面的「导入一本书」开始。
                <br />
                建议先拿一本你最喜欢的同题材小说试，效果最明显。
              </>
            }
          />
        ) : (
          rows.map((row) => (
            <div key={row.job.id} className="carditem">
              <div className="carditem__head">
                <div className="carditem__title">{row.job.sourceTitle}</div>
                <span className="list__trail">{DISTILL_STATUS_LABEL[row.job.status]}</span>
              </div>

              <div className="carditem__body" style={{ WebkitLineClamp: 3 }}>
                {progressText(row.job)}
                {row.total > 0
                  ? `\n参照条目 ${row.total} 条` +
                    (row.accepted > 0 ? `，其中 ${row.accepted} 条你已经收下` : '，还没审核')
                  : ''}
                {`\n切了 ${row.job.totalChunks} 块（${row.job.splitMode === 'chapter' ? '按章切' : '按字数切'}）`}
              </div>

              {row.job.status === 'running' ? (
                <div className="progress" style={{ marginTop: 10 }}>
                  <div className="progress__bar" style={{ width: `${progressPercent(row.job)}%` }} />
                </div>
              ) : null}

              <div className="carditem__actions">
                <button
                  type="button"
                  className="btn btn--sm btn--primary"
                  onClick={() => open(row)}
                >
                  {row.job.status === 'done' ? '看参照条目' : '继续跑'}
                </button>
                <button
                  type="button"
                  className="btn btn--sm btn--ghost"
                  onClick={() => setRemoving(row.job)}
                >
                  <IconTrash size={16} />
                  删除
                </button>
              </div>

              <div className="row__hint" style={{ marginTop: 8 }}>
                导入于 {formatTime(row.job.createdAt)}
              </div>
            </div>
          ))
        )}
      </div>

      <div className="bottom-bar">
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => navigate({ name: 'distill-import' })}
        >
          <IconPlus size={18} />
          导入一本书
        </button>
      </div>

      <ConfirmModal
        open={removing !== null}
        title={removing ? `删除《${removing.sourceTitle}》的参照库？` : ''}
        desc="抽出来的参照条目、别名候选和原文块都会一并删掉，删了找不回来。你书架上自己的作品不受影响。"
        confirmText="确认删除"
        danger
        onConfirm={() => {
          if (removing) void remove(removing)
        }}
        onClose={() => setRemoving(null)}
      />
    </div>
  )
}
