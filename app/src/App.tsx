import { useEffect, useState } from 'react'
import { Shelf } from './pages/Shelf'
import { Editor } from './pages/Editor'
import { Bible } from './pages/Bible'
import { Settings } from './pages/Settings'
import { BookHome } from './pages/BookHome'
import { BriefEditor } from './pages/BriefEditor'
import { Ideate } from './pages/Ideate'
import { StageRunner } from './pages/StageRunner'
import { Library } from './pages/distill/Library'
import { DistillImport } from './pages/distill/Import'
import { DistillRun } from './pages/distill/Run'
import { DistillReview } from './pages/distill/Review'
import { useRoute } from './lib/router'
import { applySettingsToDocument, initSettings, useSettings } from './lib/settings'
import { initAiConfig } from './lib/aiConfig'
import { registerToast } from './lib/toast'

export default function App() {
  const route = useRoute()
  const settings = useSettings()
  const [toastState, setToastState] = useState<{ id: number; text: string } | null>(null)

  useEffect(() => {
    void initSettings()
    void initAiConfig()
  }, [])

  useEffect(() => {
    applySettingsToDocument(settings)
  }, [settings])

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    const handler = () => applySettingsToDocument(settings)
    query.addEventListener('change', handler)
    return () => query.removeEventListener('change', handler)
  }, [settings])

  useEffect(() => {
    registerToast((text) => setToastState({ id: Date.now() + Math.random(), text }))
    return () => registerToast(null)
  }, [])

  useEffect(() => {
    if (!toastState) return undefined
    const timer = window.setTimeout(() => setToastState(null), 2600)
    return () => window.clearTimeout(timer)
  }, [toastState])

  useEffect(() => {
    if (!import.meta.env.PROD) return undefined
    if (!('serviceWorker' in navigator)) return undefined
    const { protocol, hostname } = window.location
    const localOk = hostname === '127.0.0.1' || hostname === 'localhost'
    if (protocol !== 'https:' && !localOk) return undefined
    const swUrl = new URL('sw.js', document.baseURI).href
    navigator.serviceWorker.register(swUrl).catch(() => undefined)
    return undefined
  }, [])

  return (
    <>
      {route.name === 'shelf' ? <Shelf /> : null}
      {/* 新建作品默认走「策划」聊天页；`#/new/manual` 是原来那张填空表单 */}
      {route.name === 'new' ? (route.manual ? <BriefEditor /> : <Ideate />) : null}
      {route.name === 'brief' ? <BriefEditor bookId={route.bookId} /> : null}
      {route.name === 'book' ? <BookHome bookId={route.bookId} /> : null}
      {route.name === 'stage' ? <StageRunner bookId={route.bookId} stage={route.stage} /> : null}
      {route.name === 'settings' ? <Settings /> : null}
      {route.name === 'bible' ? <Bible bookId={route.bookId} /> : null}
      {route.name === 'write' ? (
        <Editor bookId={route.bookId} chapterId={route.chapterId} />
      ) : null}
      {/* ★ 参照库（蒸馏）—— 和书架是两套独立的东西，见 lib/router.ts 的注释 */}
      {route.name === 'library' ? <Library /> : null}
      {route.name === 'distill-import' ? <DistillImport /> : null}
      {route.name === 'distill-run' ? <DistillRun distillId={route.distillId} /> : null}
      {route.name === 'distill-review' ? <DistillReview distillId={route.distillId} /> : null}
      {toastState ? (
        <div className="toast" key={toastState.id}>
          {toastState.text}
        </div>
      ) : null}
    </>
  )
}
