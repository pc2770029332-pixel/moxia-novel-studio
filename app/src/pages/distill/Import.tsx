/**
 * 导入一本书来做蒸馏。
 *
 * ★ 这一步只做**本地计算**（读文件、认编码、切块），**一次 AI 都不调、一分钱不花**。
 * 所以流程故意设计成「先让领导看清切成什么样，再决定开不开跑」——
 * 切歪了当场就能发现，不用等跑完几百次调用才知道。
 */

import { useMemo, useRef, useState } from 'react'
import { TopBar } from '../../components/ui'
import { IconBack } from '../../components/icons'
import type { DistillDepth } from '../../lib/types'
import { DISTILL_DEPTH_HINT, DISTILL_DEPTH_LABEL } from '../../lib/types'
import { errorMessage } from '../../lib/text'
import { goBack, navigate } from '../../lib/router'
import { toast } from '../../lib/toast'
import { isAiReady, missingAiField, modelForRole, useAiConfig } from '../../lib/aiConfig'
import {
  BOOK_ENCODINGS,
  decodeBook,
  guessTitle,
  previewOf,
  type BookEncoding,
  type DecodeResult,
} from '../../lib/distill/decode'
import { splitBook, type SplitResult } from '../../lib/distill/split'
import { createDistillJob, EXTRACT_CONCURRENCY } from '../../lib/distill/run'

const DEPTHS: DistillDepth[] = ['fast', 'standard', 'deep']
const DEPTH_SHORT: Record<DistillDepth, string> = {
  fast: '快',
  standard: '标准',
  deep: '精',
}

/** 认出来的章标题最多给领导看几个（太多了页面就成流水账了） */
const HEADING_PREVIEW = 6

export function DistillImport() {
  const ai = useAiConfig()
  const [fileName, setFileName] = useState('')
  const [encoding, setEncoding] = useState<BookEncoding>('auto')
  const [decoded, setDecoded] = useState<DecodeResult | null>(null)
  const [title, setTitle] = useState('')
  const [depth, setDepth] = useState<DistillDepth>('standard')
  const [busy, setBusy] = useState(false)
  /** 原始字节留着 —— 换编码时不用让领导再选一次文件 */
  const bufferRef = useRef<ArrayBuffer | null>(null)

  const split: SplitResult | null = useMemo(
    () => (decoded && decoded.text.trim() ? splitBook(decoded.text) : null),
    [decoded]
  )

  const model = modelForRole(ai, 'distiller')
  const ready = isAiReady(ai)
  const missing = missingAiField(ai)

  const applyBuffer = (buffer: ArrayBuffer, next: BookEncoding) => {
    const result = decodeBook(buffer, next)
    setDecoded(result)
    return result
  }

  const pick = async (file: File) => {
    try {
      setBusy(true)
      const buffer = await file.arrayBuffer()
      bufferRef.current = buffer
      const result = applyBuffer(buffer, encoding)
      setFileName(file.name)
      setTitle(guessTitle(file.name, result.text))
      if (!result.text.trim()) toast('这个文件里没有文字，换一个试试')
    } catch (error) {
      toast('读文件失败：' + errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const changeEncoding = (next: BookEncoding) => {
    setEncoding(next)
    if (!bufferRef.current) return
    const result = applyBuffer(bufferRef.current, next)
    setTitle(guessTitle(fileName, result.text))
  }

  const start = async () => {
    if (!decoded || !split) return
    if (!ready) {
      toast(`还没配好「${missing}」，去设置里填一下`)
      return
    }
    try {
      setBusy(true)
      const { job } = await createDistillJob({
        sourceTitle: title,
        raw: decoded.text,
        depth,
      })
      toast(`切了 ${job.totalChunks} 块，开始蒸馏`)
      navigate({ name: 'distill-run', distillId: job.id })
    } catch (error) {
      toast('建任务失败：' + errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const chars = decoded?.text.replace(/\s+/g, '').length ?? 0
  /** ★ 「精」档一块抽两遍，调用次数是标准档的两倍。这里要跟着变，不能写死 */
  const passes = depth === 'deep' ? 2 : 1

  return (
    <div className="app">
      <TopBar
        title="导入一本书"
        subtitle="只读文字，不上传任何东西"
        left={
          <button
            type="button"
            className="iconbtn"
            aria-label="返回"
            onClick={() => goBack({ name: 'library' })}
          >
            <IconBack size={20} />
          </button>
        }
      />

      <div className="page">
        <div className="section-title">1 · 选文件</div>
        <label className="btn btn--block" style={{ cursor: 'pointer' }}>
          {fileName ? '换一个文件' : '选一个 txt 文件'}
          <input
            type="file"
            accept=".txt,text/plain"
            style={{ display: 'none' }}
            onChange={(event) => {
              const file = event.target.files?.[0]
              /* 清掉 value，不然再选同一个文件不会触发 change */
              event.target.value = ''
              if (file) void pick(file)
            }}
          />
        </label>

        {decoded ? (
          <>
            <div className="section-title">2 · 确认没读成乱码</div>
            <div className="list">
              <div className="row" style={{ display: 'block' }}>
                <div className="row__label">认出来的编码：{decoded.encoding}</div>
                <div className="row__hint">
                  {decoded.badRatio > 0
                    ? `有 ${(decoded.badRatio * 100).toFixed(2)}% 的字节不符合 UTF-8 规则，所以按上面这个读的`
                    : '整本书都是标准的 UTF-8'}
                </div>
              </div>
              <div className="row" style={{ display: 'block' }}>
                <div className="row__label">读出来是这样（中间随便取的一段）</div>
                <div
                  className="row__hint"
                  style={{ color: 'var(--text-2)', marginTop: 6, lineHeight: 1.8 }}
                >
                  {previewOf(decoded.text) || '（空的）'}
                </div>
              </div>
              <div className="row" style={{ display: 'block' }}>
                <div className="row__label">不是人话就换一个编码</div>
                <div className="chips" style={{ marginTop: 8 }}>
                  {BOOK_ENCODINGS.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      className={'chip' + (encoding === item.key ? ' chip--active' : '')}
                      onClick={() => changeEncoding(item.key)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="section-title">3 · 切成什么样</div>
            {split ? (
              <div className="list">
                <div className="row" style={{ display: 'block' }}>
                  <div className="row__label">
                    切了 <b>{split.chunks.length}</b> 块 · 正文 <b>{chars.toLocaleString()}</b> 字
                  </div>
                  <div className="row__hint">
                    {split.mode === 'chapter'
                      ? '认出了章标题，按章切 —— 每一块就是一个完整的章节，抽出来的场面最完整。'
                      : '没认出章标题，改按字数切（每块 4000 字，相邻块重叠 400 字）。这样也行，只是场面可能被切在边界上。'}
                  </div>
                </div>
                {split.headings.length > 0 ? (
                  <div className="row" style={{ display: 'block' }}>
                    <div className="row__label">认出来的章标题（前几个）</div>
                    <div className="row__hint" style={{ marginTop: 6, lineHeight: 1.9 }}>
                      {split.headings.slice(0, HEADING_PREVIEW).join(' · ')}
                      {split.headings.length > HEADING_PREVIEW
                        ? ` …等 ${split.headings.length} 个`
                        : ''}
                    </div>
                    <div className="row__hint" style={{ marginTop: 6 }}>
                      看着不对的话，这本书的章标题可能不是「第 X 章」这种写法 —— 也能跑，
                      只是会按字数切。
                    </div>
                  </div>
                ) : null}
                <div className="row" style={{ display: 'block' }}>
                  <div className="row__label">书名</div>
                  <input
                    className="input"
                    style={{ marginTop: 8 }}
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                    placeholder="只是给你自己认的，随便改"
                  />
                </div>
              </div>
            ) : (
              <div className="hint-box">这个文件里没读出正文来，换一个试试。</div>
            )}

            <div className="section-title">4 · 抽多细</div>
            <div className="chips">
              {DEPTHS.map((key) => (
                <button
                  key={key}
                  type="button"
                  className={'chip' + (depth === key ? ' chip--active' : '')}
                  onClick={() => setDepth(key)}
                >
                  {DEPTH_SHORT[key]}
                </button>
              ))}
            </div>
            <div className="hint-box">
              <b>{DISTILL_DEPTH_LABEL[depth]}</b>
              <br />
              {DISTILL_DEPTH_HINT[depth]}
            </div>

            <div className="section-title">5 · 要花多少</div>
            <div className="list">
              <div className="row" style={{ display: 'block' }}>
                <div className="row__label">
                  大约 <b>{split ? split.chunks.length * passes : 0}</b> 次 AI 调用
                </div>
                <div className="row__hint">
                  {passes > 1
                    ? `「精」档每一块要抽两遍（${split ? split.chunks.length : 0} 块 × 2），所以是标准档的两倍。`
                    : ''}
                  一次跑 {EXTRACT_CONCURRENCY} 块，中途可以暂停、可以锁屏跑。
                  单块失败不会中断整批，跑完可以单独重跑那几块。
                </div>
              </div>
              <div className="row" style={{ display: 'block' }}>
                <div className="row__label">
                  用哪个模型：{model || '还没配'}
                </div>
                <div className="row__hint">
                  {ready
                    ? '这个模型在设置里的「蒸馏师」那一行配。想换成更便宜的，去设置里单独给它填一个。'
                    : `还没配好「${missing}」，先去设置页填一下。`}
                </div>
              </div>
            </div>

            {chars > 0 && chars < 2000 ? (
              <div className="hint-box">
                ⚠️ 这本书只有 {chars} 字，太短了，抽不出多少能参考的东西。
                建议换一本完整的长篇。
              </div>
            ) : null}
          </>
        ) : (
          <div className="hint-box">
            支持 .txt 文件。GBK 编码的也能读（国内网文一大半是 GBK），
            读完会让你确认一眼有没有乱码。
          </div>
        )}
      </div>

      {decoded && split ? (
        <div className="bottom-bar">
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy}
            onClick={() => void start()}
          >
            开始蒸馏（{split.chunks.length} 块）
          </button>
        </div>
      ) : null}
    </div>
  )
}
