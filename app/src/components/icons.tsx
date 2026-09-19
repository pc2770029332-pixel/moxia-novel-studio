import type { ReactNode, SVGProps } from 'react'

interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'children'> {
  size?: number
}

function Base({ size = 20, children, ...rest }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      {children}
    </svg>
  )
}

export const IconBack = (props: IconProps) => (
  <Base {...props}>
    <path d="M15 5l-7 7 7 7" />
  </Base>
)

export const IconMore = (props: IconProps) => (
  <Base {...props}>
    <circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none" />
    <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
    <circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none" />
  </Base>
)

export const IconPlus = (props: IconProps) => (
  <Base {...props}>
    <path d="M12 5v14M5 12h14" />
  </Base>
)

export const IconGear = (props: IconProps) => (
  <Base {...props}>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.7 1.7 0 00.3 1.9l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.9-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.9.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.9 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1A1.7 1.7 0 004.6 9a1.7 1.7 0 00-.3-1.9l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.9.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.9-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.9V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z" />
  </Base>
)

export const IconList = (props: IconProps) => (
  <Base {...props}>
    <path d="M8 6h12M8 12h12M8 18h12" />
    <circle cx="4" cy="6" r="1.1" fill="currentColor" stroke="none" />
    <circle cx="4" cy="12" r="1.1" fill="currentColor" stroke="none" />
    <circle cx="4" cy="18" r="1.1" fill="currentColor" stroke="none" />
  </Base>
)

export const IconTrash = (props: IconProps) => (
  <Base {...props}>
    <path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13" />
    <path d="M10 11v6M14 11v6" />
  </Base>
)

export const IconPencil = (props: IconProps) => (
  <Base {...props}>
    <path d="M4 20h4l10-10a2.8 2.8 0 10-4-4L4 16v4z" />
    <path d="M13.5 6.5l4 4" />
  </Base>
)

export const IconDownload = (props: IconProps) => (
  <Base {...props}>
    <path d="M12 4v11M7.5 11L12 15.5 16.5 11" />
    <path d="M5 19h14" />
  </Base>
)

export const IconUpload = (props: IconProps) => (
  <Base {...props}>
    <path d="M12 16V5M7.5 9.5L12 5l4.5 4.5" />
    <path d="M5 19h14" />
  </Base>
)

export const IconChevronRight = (props: IconProps) => (
  <Base {...props}>
    <path d="M9 5l7 7-7 7" />
  </Base>
)

export const IconChevronUp = (props: IconProps) => (
  <Base {...props}>
    <path d="M5 15l7-7 7 7" />
  </Base>
)

export const IconChevronDown = (props: IconProps) => (
  <Base {...props}>
    <path d="M5 9l7 7 7-7" />
  </Base>
)

export const IconClose = (props: IconProps) => (
  <Base {...props}>
    <path d="M6 6l12 12M18 6L6 18" />
  </Base>
)

export const IconBook = (props: IconProps) => (
  <Base {...props}>
    <path d="M4 5.5A1.5 1.5 0 015.5 4H10a2 2 0 012 2v13a2 2 0 00-2-2H4z" />
    <path d="M20 5.5A1.5 1.5 0 0018.5 4H14a2 2 0 00-2 2v13a2 2 0 012-2h6z" />
  </Base>
)

export const IconCards = (props: IconProps) => (
  <Base {...props}>
    <rect x="3" y="5" width="18" height="14" rx="2.5" />
    <path d="M7 10h4M7 14h7" />
  </Base>
)

export const IconSearch = (props: IconProps) => (
  <Base {...props}>
    <circle cx="11" cy="11" r="6" />
    <path d="M15.5 15.5L20 20" />
  </Base>
)

export const IconCheck = (props: IconProps) => (
  <Base {...props}>
    <path d="M5 13l4.5 4.5L19 7" />
  </Base>
)

export const IconPlay = (props: IconProps) => (
  <Base {...props}>
    <path d="M7 5.5l11 6.5-11 6.5z" />
  </Base>
)

export const IconStop = (props: IconProps) => (
  <Base {...props}>
    <rect x="6.5" y="6.5" width="11" height="11" rx="1.6" />
  </Base>
)

/** AI 环节的小标记 */
export const IconSpark = (props: IconProps) => (
  <Base {...props}>
    <path d="M12 3.5l1.7 4.8 4.8 1.7-4.8 1.7L12 16.5l-1.7-4.8L5.5 10l4.8-1.7z" />
    <path d="M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z" />
  </Base>
)

/** 发送（聊天用） */
export const IconSend = (props: IconProps) => (
  <Base {...props}>
    <path d="M20 4L3.6 10.7l6.5 2.7 2.7 6.5z" />
    <path d="M10.1 13.4L20 4" />
  </Base>
)
