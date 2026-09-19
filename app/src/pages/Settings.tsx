import { useEffect, useState } from 'react'
import { ConfirmModal, Sheet, TopBar, type SheetItem } from '../components/ui'
import { IconBack, IconDownload, IconTrash, IconUpload } from '../components/icons'
import * as store from '../lib/store'
import { updateSettings, useSettings } from '../lib/settings'
import { describeError, downloadBackupFile, pickBackupFile } from '../lib/exportBook'
import { goBack } from '../lib/router'
import { toast } from '../lib/toast'
import { describeAiError, listModels, testConnection } from '../lib/ai'
import {
  baseUrlForRole,
  endpointForRole,
  hasOwnEndpoint,
  modelForRole,
  roleEndpointWarning,
  setRoleApiKey,
  setRoleBaseUrl,
  setRoleModel,
  updateAiConfig,
  useAiConfig,
} from '../lib/aiConfig'
import { AI_ROLES, type AiRole } from '../lib/types'

/* 版本号由构建时从 package.json 注入（见 vite.config.ts），别在这里手抄 */
const APP_VERSION = __APP_VERSION__

const PREVIEW_TEXT =
  '他推开那扇门的时候，外面的雨正下得没有道理。屋里没有开灯，只有炉火在墙角慢慢地烧。'

/** 选模型的弹层目标：默认模型，或者某个角色 */
type PickTarget = 'default' | AiRole

export function Settings() {
  const settings = useSettings()
  const ai = useAiConfig()
  const [usage, setUsage] = useState('…')
  const [importSheet, setImportSheet] = useState(false)
  const [pendingReplace, setPendingReplace] = useState<string | null>(null)
  const [confirmWipe, setConfirmWipe] = useState(false)
  const [busy, setBusy] = useState(false)

  const [showKey, setShowKey] = useState(false)
  const [models, setModels] = useState<string[]>([])
  /** 这批模型是从哪个网关拉回来的。换了网关就得重拉，不然会把上一家的模型名摆给领导选 */
  const [modelsFrom, setModelsFrom] = useState('')
  const [picking, setPicking] = useState<PickTarget | null>(null)
  const [pulling, setPulling] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testMsg, setTestMsg] = useState('')

  /** 哪几个环节的「单独设置」面板是摊开的（默认全收起，页面才不至于长得没边） */
  const [expandedRoles, setExpandedRoles] = useState<Partial<Record<AiRole, boolean>>>({})
  const [testingRole, setTestingRole] = useState<AiRole | null>(null)
  const [roleTestMsg, setRoleTestMsg] = useState<Partial<Record<AiRole, string>>>({})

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

  /* ------------------------------------------------------------ AI 相关动作 */

  const openPicker = async (target: PickTarget) => {
    /* 拉哪一家的模型，取决于这一环用哪个网关——单独配过就拉那一家的 */
    const baseUrl = target === 'default' ? ai.baseUrl.trim() : baseUrlForRole(ai, target)
    if (models.length > 0 && modelsFrom === baseUrl) {
      setPicking(target)
      return
    }
    setPulling(true)
    try {
      const list = await listModels(target === 'default' ? ai : endpointForRole(ai, target))
      setModels(list)
      setModelsFrom(baseUrl)
      setPicking(target)
    } catch (error) {
      toast('拉取模型失败：' + describeAiError(error))
    } finally {
      setPulling(false)
    }
  }

  const chooseModel = (name: string) => {
    if (picking === 'default') updateAiConfig({ defaultModel: name })
    else if (picking) setRoleModel(picking, name)
    setPicking(null)
  }

  const runTest = async () => {
    setTesting(true)
    setTestMsg('')
    try {
      const reply = await testConnection(ai, ai.defaultModel)
      setTestMsg(`通了。模型回了「${reply}」`)
    } catch (error) {
      setTestMsg('没通：' + describeAiError(error))
    } finally {
      setTesting(false)
    }
  }

  /**
   * 单独测某一环：用的就是这一环真正会用的那套网关、密钥、模型
   * （没单独配的项会自动借默认的，跟真跑的时候一模一样）。
   */
  const runRoleTest = async (role: AiRole) => {
    setTestingRole(role)
    setRoleTestMsg((prev) => ({ ...prev, [role]: '' }))
    try {
      const reply = await testConnection(endpointForRole(ai, role), modelForRole(ai, role))
      setRoleTestMsg((prev) => ({ ...prev, [role]: `通了。模型回了「${reply}」` }))
    } catch (error) {
      setRoleTestMsg((prev) => ({ ...prev, [role]: '没通：' + describeAiError(error) }))
    } finally {
      setTestingRole(null)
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

  const modelItems: SheetItem[] = models.map((name) => ({
    key: name,
    label: name,
    onClick: () => chooseModel(name),
  }))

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
        <div className="section-title">AI 创作</div>
        <div className="list">
          <div className="row" style={{ display: 'block' }}>
            <div className="row__label" style={{ marginBottom: 6 }}>
              网关地址
            </div>
            <input
              className="input"
              value={ai.baseUrl}
              placeholder="https://你的网关/v1"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => updateAiConfig({ baseUrl: event.target.value })}
            />
            <div className="row__hint" style={{ marginTop: 6 }}>
              OpenAI 兼容接口。填到 /v1 就行，后面的路径墨匣自己补
            </div>
          </div>

          <div className="row" style={{ display: 'block' }}>
            <div className="row__label" style={{ marginBottom: 6 }}>
              密钥
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="input"
                type={showKey ? 'text' : 'password'}
                value={ai.apiKey}
                placeholder="sk-…"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => updateAiConfig({ apiKey: event.target.value })}
                style={{ flex: 1, minWidth: 0 }}
              />
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => setShowKey((value) => !value)}
              >
                {showKey ? '隐藏' : '显示'}
              </button>
            </div>
            <div className="row__hint" style={{ marginTop: 6 }}>
              只存在这台手机里。不上传、不写进备份文件、不进代码
            </div>
          </div>

          <div className="row" style={{ display: 'block' }}>
            <div className="row__label" style={{ marginBottom: 6 }}>
              默认模型
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="input"
                value={ai.defaultModel}
                placeholder="例如 gpt-4o"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => updateAiConfig({ defaultModel: event.target.value })}
                style={{ flex: 1, minWidth: 0 }}
              />
              <button
                type="button"
                className="btn btn--ghost"
                disabled={pulling}
                onClick={() => void openPicker('default')}
              >
                {pulling ? '拉取中' : '选择'}
              </button>
            </div>
            <div className="row__hint" style={{ marginTop: 6 }}>
              下面哪个环节没单独指定，就用它
            </div>
          </div>

          <div className="row" style={{ display: 'block' }}>
            <button
              type="button"
              className="btn btn--primary"
              style={{ width: '100%' }}
              disabled={testing}
              onClick={() => void runTest()}
            >
              {testing ? '正在测试…' : '测试连接'}
            </button>
            {testMsg ? (
              <div className="row__hint" style={{ marginTop: 8 }}>
                {testMsg}
              </div>
            ) : null}
          </div>
        </div>

        <div className="section-title">各环节单独设置（可选）</div>
        <div className="list">
          <div className="row" style={{ display: 'block' }}>
            <div className="row__hint">
              上面那套（网关 / 密钥 / 模型）所有角色共用。哪个角色想用别的，就点开它单独填；
              <b>留空的项一律用上面那套</b>，所以不点开它，连通性跟以前一模一样。
            </div>
          </div>

          {AI_ROLES.map((role) => {
            const open = Boolean(expandedRoles[role.key])
            const own = hasOwnEndpoint(ai, role.key)
            const warn = roleEndpointWarning(ai, role.key)
            const model = modelForRole(ai, role.key)
            return (
              <div className="row" key={role.key} style={{ display: 'block' }}>
                <button
                  type="button"
                  className="more-toggle"
                  data-role={role.key}
                  data-field="toggle"
                  aria-expanded={open}
                  onClick={() =>
                    setExpandedRoles((prev) => ({ ...prev, [role.key]: !prev[role.key] }))
                  }
                >
                  <span className={'more-toggle__tri' + (open ? ' more-toggle__tri--open' : '')} />
                  <span className="more-toggle__label">{role.label}</span>
                  <span className="more-toggle__hint">
                    {own ? '已单独配' : '用默认'}
                    {model ? ` · ${model}` : ''}
                  </span>
                </button>

                {open ? (
                  <div style={{ marginTop: 10 }}>
                    <div className="row__hint" style={{ marginBottom: 10 }}>
                      {role.duty} · {role.hint}
                    </div>

                    <div className="row__label" style={{ marginBottom: 4 }}>
                      这一环的模型
                    </div>
                    <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                      <input
                        className="input"
                        data-role={role.key}
                        data-field="model"
                        value={ai.roleModels[role.key]}
                        placeholder={
                          ai.defaultModel ? `留空 = ${ai.defaultModel}` : '留空 = 用默认模型'
                        }
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(event) => setRoleModel(role.key, event.target.value)}
                        style={{ flex: 1, minWidth: 0 }}
                      />
                      <button
                        type="button"
                        className="btn btn--ghost"
                        disabled={pulling}
                        onClick={() => void openPicker(role.key)}
                      >
                        选择
                      </button>
                    </div>

                    <div className="row__label" style={{ marginBottom: 4 }}>
                      这一环的网关
                    </div>
                    <input
                      className="input"
                      data-role={role.key}
                      data-field="baseUrl"
                      value={ai.roleBaseUrls[role.key]}
                      placeholder={ai.baseUrl ? `留空 = ${ai.baseUrl}` : '留空 = 用上面的默认网关'}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => setRoleBaseUrl(role.key, event.target.value)}
                      style={{ marginBottom: 10 }}
                    />

                    <div className="row__label" style={{ marginBottom: 4 }}>
                      这一环的密钥
                    </div>
                    <input
                      className="input"
                      data-role={role.key}
                      data-field="apiKey"
                      type={showKey ? 'text' : 'password'}
                      value={ai.roleApiKeys[role.key]}
                      placeholder="留空 = 用上面的默认密钥"
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => setRoleApiKey(role.key, event.target.value)}
                      style={{ marginBottom: 10 }}
                    />

                    {warn ? (
                      <div className="ai-error--soft" style={{ marginBottom: 10 }}>
                        {warn}
                      </div>
                    ) : null}

                    <button
                      type="button"
                      className="btn btn--ghost"
                      data-role={role.key}
                      data-field="test"
                      style={{ width: '100%' }}
                      disabled={testingRole === role.key}
                      onClick={() => void runRoleTest(role.key)}
                    >
                      {testingRole === role.key ? '正在测试…' : '测这一环'}
                    </button>
                    {roleTestMsg[role.key] ? (
                      <div className="row__hint" style={{ marginTop: 8 }}>
                        {roleTestMsg[role.key]}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>

        <div className="section-title">AI 高级设置</div>
        <div className="list">
          <div className="row" style={{ display: 'block' }}>
            <div className="row__label" style={{ marginBottom: 4 }}>
              想象力 <span className="row__value">{ai.temperature.toFixed(2)}</span>
            </div>
            <input
              className="slider"
              type="range"
              min={0}
              max={1.5}
              step={0.05}
              value={ai.temperature}
              onChange={(event) => updateAiConfig({ temperature: Number(event.target.value) })}
            />
            <div className="row__hint">调低了稳、调高了野。写小说一般 0.8 左右</div>
          </div>
          <div className="row" style={{ display: 'block' }}>
            <div className="row__label" style={{ marginBottom: 6 }}>
              单次输出上限
            </div>
            <input
              className="input"
              type="number"
              inputMode="numeric"
              value={ai.maxTokens}
              onChange={(event) => updateAiConfig({ maxTokens: Number(event.target.value) || 0 })}
            />
            <div className="row__hint" style={{ marginTop: 6 }}>
              推理模型会先花一部分额度「思考」，这里给小了正文会是空的。建议 32000 起
            </div>
          </div>
          <div className="row" style={{ display: 'block' }}>
            <div className="row__label" style={{ marginBottom: 6 }}>
              单次等待上限（秒）
            </div>
            <input
              className="input"
              type="number"
              inputMode="numeric"
              value={ai.timeout}
              onChange={(event) => updateAiConfig({ timeout: Number(event.target.value) || 0 })}
            />
            <div className="row__hint" style={{ marginTop: 6 }}>
              写一章可能要几分钟，别设太短
            </div>
          </div>
        </div>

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

      <Sheet
        open={picking !== null}
        title={models.length > 0 ? `选一个模型（共 ${models.length} 个）` : '正在拉取模型…'}
        items={modelItems}
        onClose={() => setPicking(null)}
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
