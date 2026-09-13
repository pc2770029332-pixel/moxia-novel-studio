import { useEffect, useRef, useState, type ReactNode } from 'react'

/* ------------------------------------------------------------- 顶栏 */

export function TopBar({
  left,
  title,
  subtitle,
  right,
}: {
  left?: ReactNode
  title: ReactNode
  subtitle?: ReactNode
  right?: ReactNode
}) {
  return (
    <header className="topbar">
      <div className="topbar__side">{left}</div>
      <div className="topbar__center">
        <div className="topbar__title">{title}</div>
        {subtitle ? <div className="topbar__subtitle">{subtitle}</div> : null}
      </div>
      <div className="topbar__side topbar__side--right">{right}</div>
    </header>
  )
}

/* ------------------------------------------------------------- 空状态 */

export function Empty({ title, hint }: { title: string; hint?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty__title">{title}</div>
      {hint ? <div className="empty__hint">{hint}</div> : null}
    </div>
  )
}

/* ------------------------------------------------------------- 底部操作表 */

export interface SheetItem {
  key: string
  label: string
  icon?: ReactNode
  danger?: boolean
  accent?: boolean
  onClick: () => void
}

export function Sheet({
  open,
  title,
  items,
  onClose,
}: {
  open: boolean
  title?: string
  items: SheetItem[]
  onClose: () => void
}) {
  if (!open) return null
  return (
    <div className="backdrop" onClick={onClose}>
      <div className="sheet" onClick={(event) => event.stopPropagation()}>
        {title ? <div className="sheet__title">{title}</div> : null}
        <div className="sheet__scroll">
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              className={
                'sheet__item' +
                (item.danger ? ' sheet__item--danger' : '') +
                (item.accent ? ' sheet__item--accent' : '')
              }
              onClick={() => {
                onClose()
                item.onClick()
              }}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </div>
        <button type="button" className="sheet__cancel" onClick={onClose}>
          取消
        </button>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------- 居中弹窗 */

export function Modal({
  open,
  title,
  desc,
  children,
  onClose,
}: {
  open: boolean
  title: string
  desc?: ReactNode
  children?: ReactNode
  onClose: () => void
}) {
  if (!open) return null
  return (
    <div className="backdrop backdrop--center" onClick={onClose}>
      <div className="modal" role="dialog" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="modal__title">{title}</div>
        {desc ? <div className="modal__desc">{desc}</div> : null}
        {children}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------- 输入弹窗 */

export function PromptModal({
  open,
  title,
  desc,
  label,
  defaultValue = '',
  placeholder,
  confirmText = '确定',
  onConfirm,
  onClose,
}: {
  open: boolean
  title: string
  desc?: ReactNode
  label?: string
  defaultValue?: string
  placeholder?: string
  confirmText?: string
  onConfirm: (value: string) => void
  onClose: () => void
}) {
  const [value, setValue] = useState(defaultValue)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (open) {
      setValue(defaultValue)
      const timer = setTimeout(() => inputRef.current?.focus(), 60)
      return () => clearTimeout(timer)
    }
    return undefined
  }, [open, defaultValue])

  if (!open) return null

  const submit = () => {
    onConfirm(value)
    onClose()
  }

  return (
    <Modal open={open} title={title} desc={desc} onClose={onClose}>
      <div className="field">
        {label ? <label className="field__label">{label}</label> : null}
        <input
          ref={inputRef}
          className="input"
          value={value}
          placeholder={placeholder}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') submit()
          }}
        />
      </div>
      <div className="modal__actions">
        <button type="button" className="btn btn--ghost" onClick={onClose}>
          取消
        </button>
        <button type="button" className="btn btn--primary" onClick={submit}>
          {confirmText}
        </button>
      </div>
    </Modal>
  )
}

/* ------------------------------------------------------------- 确认弹窗 */

export function ConfirmModal({
  open,
  title,
  desc,
  confirmText = '确定',
  danger,
  onConfirm,
  onClose,
}: {
  open: boolean
  title: string
  desc?: ReactNode
  confirmText?: string
  danger?: boolean
  onConfirm: () => void
  onClose: () => void
}) {
  return (
    <Modal open={open} title={title} desc={desc} onClose={onClose}>
      <div className="modal__actions">
        <button type="button" className="btn btn--ghost" onClick={onClose}>
          取消
        </button>
        <button
          type="button"
          className={'btn ' + (danger ? 'btn--danger btn--ghost' : 'btn--primary')}
          onClick={() => {
            onClose()
            onConfirm()
          }}
        >
          {confirmText}
        </button>
      </div>
    </Modal>
  )
}
