import { useEffect, useState } from 'react'
import { ConfirmModal, Sheet, TopBar, type SheetItem } from '../components/ui'
import { IconBack, IconDownload, IconTrash, IconUpload } from '../components/icons'
import * as store from '../lib/store'
import { updateSettings, useSettings } from '../lib/settings'
import { describeError, downloadBackupFile, pickBackupFile } from '../lib/exportBook'
import { goBack } from '../lib/router'
import { toast } from '../lib/toast'

const APP_VERSION = '0.2.0'

const PREVIEW_TEXT =
  '他推开那扇门的时候，外面的雨正下得没有道理。屋里没有开灯，只有炉火在墙角慢慢地烧。'

export function Settings() {
  const settings = useSettings()
  const [usage, setUsage] = useState('…')
  const [importSheet, setImportSheet] = useState(false)
  const [pendingReplace, setPendingReplace] = useState<string | null>(null)
  const [confirmWipe, setConfirmWipe] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void store.storageEstimate().then(setUsage)
  }, [])

  const runBackup = async () => {
    try {
      toast(await downloadBackupFile())
    } catch (error) {
      toast('备份失败：' + describeError(error))
    }
  }

  const startImport = async (mode: 'replace' | 'merge') => {
    if (busy) return
    setBusy(true)
    try {
      const json = await pickBackupFile()
      if (mode === 'replace') {
        setPendingReplace(json)
        return
      }
      const count = await store.importBackup(json, 'merge')
      toast(`已合并导入 ${count} 部作品`)
    } catch (error) {
      toast('导入失败：' + describeError(error))
    } finally {
      setBusy(false)
    }
  }

  const confirmReplace = async () => {
    if (!pendingReplace) return
    try {
      const count = await store.importBackup(pendingReplace, 'replace')
      toast(`已覆盖导入 ${count} 部作品`)
      setPendingReplace(null)
    } catch (error) {
      toast('导入失败：' + describeError(error))
    }
  }

  const wipe = async () => {
    try {
      await store.clearAllData()
      toast('已清空所有作品')
    } catch (error) {
      toast('清空失败：' + describeError(error))
    }
  }

  const importItems: SheetItem[] = [
    {
      key: 'merge',
      label: '合并导入（保留现有作品）',
      icon: <IconUpload size={18} />,
      accent: true,
      onClick: () => void startImport('merge'),
    },
    {
      key: 'replace',
      label: '覆盖导入（清空后导入）',
      icon: <IconUpload size={18} />,
      danger: true,
      onClick: () => void startImport('replace'),
    },
  ]

  return (
    <div className="app">
      <TopBar
        left={
          <button type="button" className="iconbtn" aria-label="返回" onClick={() => goBack()}>
            <IconBack size={22} />
          </button>
        }
        title="设置"
        subtitle="改完立刻生效"
      />

      <div className="page">
        <div className="section-title">外观</div>
        <div className="list">
          <div className="row" style={{ display: 'block' }}>
            <div className="row__label" style={{ marginBottom: 10 }}>
              主题
            </div>
            <div className="segmented">
              {(
                [
                  { key: 'auto', label: '跟随系统' },
                  { key: 'light', label: '浅色' },
                  { key: 'dark', label: '深色' },
                ] as const
              ).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={
                    'segmented__item' + (settings.theme === item.key ? ' segmented__item--active' : '')
                  }
                  onClick={() => updateSettings({ theme: item.key })}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="section-title">正文排版</div>
        <div className="list">
          <div className="row" style={{ display: 'block' }}>
            <div className="row__label" style={{ marginBottom: 4 }}>
              字号 <span className="row__value">{settings.fontSize}px</span>
            </div>
            <input
              className="slider"
              type="range"
              min={14}
              max={24}
              step={1}
              value={settings.fontSize}
              onChange={(event) => updateSettings({ fontSize: Number(event.target.value) })}
            />
          </div>
          <div className="row" style={{ display: 'block' }}>
            <div className="row__label" style={{ marginBottom: 4 }}>
              行距 <span className="row__value">{settings.lineHeight.toFixed(2)}</span>
            </div>
            <input
              className="slider"
              type="range"
              min={1.4}
              max={2.6}
              step={0.05}
              value={settings.lineHeight}
              onChange={(event) => updateSettings({ lineHeight: Number(event.target.value) })}
            />
          </div>
          <div className="row" style={{ display: 'block' }}>
            <div className="row__label" style={{ marginBottom: 10 }}>
              字体
            </div>
            <div className="segmented">
              {(
                [
                  { key: 'serif', label: '宋体（像书）' },
                  { key: 'sans', label: '黑体（像屏）' },
                ] as const
              ).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={
                    'segmented__item' +
                    (settings.fontFamily === item.key ? ' segmented__item--active' : '')
                  }
                  onClick={() => updateSettings({ fontFamily: item.key })}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="section-title">效果预览</div>
        <div
          style={{
            background: 'var(--bg-elevated)',
            border: '0.5px solid var(--border)',
            borderRadius: 14,
            padding: '16px 18px',
            fontFamily:
              settings.fontFamily === 'serif' ? 'var(--font-serif)' : 'var(--font-sans)',
            fontSize: settings.fontSize,
            lineHeight: settings.lineHeight,
            color: 'var(--text)',
          }}
        >
          {PREVIEW_TEXT}
        </div>

        <div className="section-title">数据与备份</div>
        <div className="list">
          <button type="button" className="list__item" onClick={() => void runBackup()}>
            <IconDownload size={20} />
            <div className="list__main">
              <div className="list__title">导出整库备份</div>
              <div className="list__sub">生成一个文件，存到网盘或电脑，换手机时用它恢复</div>
            </div>
          </button>
          <button type="button" className="list__item" onClick={() => setImportSheet(true)}>
            <IconUpload size={20} />
            <div className="list__main">
              <div className="list__title">导入备份</div>
              <div className="list__sub">从之前导出的备份文件恢复作品</div>
            </div>
          </button>
          <button type="button" className="list__item" onClick={() => setConfirmWipe(true)}>
            <IconTrash size={20} style={{ color: 'var(--danger)' }} />
            <div className="list__main">
              <div className="list__title" style={{ color: 'var(--danger)' }}>
                清空所有作品
              </div>
              <div className="list__sub">删掉这台手机里的全部稿子，不可恢复</div>
            </div>
          </button>
        </div>

        <div className="section-title">关于</div>
        <div className="list">
          <div className="row">
            <div>
              <div className="row__label">墨匣</div>
              <div className="row__hint">手机上的小说创作台</div>
            </div>
            <div className="row__value">v{APP_VERSION}</div>
          </div>
          <div className="row">
            <div>
              <div className="row__label">占用空间</div>
              <div className="row__hint">稿子存在这台手机里，不上传任何服务器</div>
            </div>
            <div className="row__value">{usage}</div>
          </div>
        </div>

        <div className="hint-box">
          想把墨匣放到手机主屏：用手机浏览器打开它的网址，点浏览器菜单里的「添加到主屏幕」，
          主屏上就会多一个图标，点开就是全屏，跟 App 一样。断网也能写。
        </div>
      </div>

      <Sheet
        open={importSheet}
        title="导入备份"
        items={importItems}
        onClose={() => setImportSheet(false)}
      />

      <ConfirmModal
        open={pendingReplace !== null}
        title="覆盖导入？"
        desc="这会先删掉这台手机里现有的全部作品，再导入备份里的内容。确定要继续吗？"
        confirmText="覆盖导入"
        danger
        onConfirm={() => void confirmReplace()}
        onClose={() => setPendingReplace(null)}
      />

      <ConfirmModal
        open={confirmWipe}
        title="清空所有作品？"
        desc="这台手机里的全部稿子都会被删掉，而且找不回来。强烈建议先「导出整库备份」。"
        confirmText="我确定，清空"
        danger
        onConfirm={() => void wipe()}
        onClose={() => setConfirmWipe(false)}
      />
    </div>
  )
}
