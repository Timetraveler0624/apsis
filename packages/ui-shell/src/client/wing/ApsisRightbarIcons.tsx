import type { CSSProperties, ReactElement } from 'react'

export interface ApsisGuideIconProps {
  readonly size?: number | string
  readonly className?: string
  readonly style?: CSSProperties
}

function resolveIconSize(size?: number | string): number | string {
  return size ?? 16
}

/** Crisp linear conversation-context emblem for the "这段对话" rightbar tab & guide entry. */
export function ApsisContextIcon({ size, className, style }: ApsisGuideIconProps): ReactElement {
  const dim = resolveIconSize(size)
  return (
    <svg
      width={dim}
      height={dim}
      viewBox="0 0 20 20"
      fill="none"
      className={className}
      style={style}
      aria-hidden="true"
    >
      <rect
        x="2.75"
        y="3.25"
        width="14.5"
        height="13.5"
        rx="3"
        stroke="currentColor"
        strokeWidth="1.45"
      />
      <path
        d="M6.25 7.5H13.75M6.25 10.5H11.5M6.25 13.25H9.5"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
      />
      <circle cx="13.75" cy="12.75" r="1.25" fill="currentColor" />
    </svg>
  )
}

/** Crisp linear preview-canvas emblem for the "产物预览画布" rightbar tab & guide entry. */
export function ApsisArtifactIcon({ size, className, style }: ApsisGuideIconProps): ReactElement {
  const dim = resolveIconSize(size)
  return (
    <svg
      width={dim}
      height={dim}
      viewBox="0 0 20 20"
      fill="none"
      className={className}
      style={style}
      aria-hidden="true"
    >
      <rect
        x="2.75"
        y="3.5"
        width="14.5"
        height="13"
        rx="2.75"
        stroke="currentColor"
        strokeWidth="1.45"
      />
      <path d="M2.75 7.5H17.25" stroke="currentColor" strokeWidth="1.35" />
      <path
        d="M7.5 11.25L9.5 13.25L13.25 9.75"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** Crisp linear branch-question emblem for the "/btw 旁路追问" rightbar tab & guide entry. */
export function ApsisBtwIcon({ size, className, style }: ApsisGuideIconProps): ReactElement {
  const dim = resolveIconSize(size)
  return (
    <svg
      width={dim}
      height={dim}
      viewBox="0 0 20 20"
      fill="none"
      className={className}
      style={style}
      aria-hidden="true"
    >
      <circle cx="5.75" cy="5.5" r="2" stroke="currentColor" strokeWidth="1.45" />
      <circle cx="5.75" cy="14.5" r="2" stroke="currentColor" strokeWidth="1.45" />
      <circle cx="14.25" cy="8.5" r="2" stroke="currentColor" strokeWidth="1.45" />
      <path
        d="M5.75 7.5V12.5M5.75 11.5C5.75 9.5 8.2 8.5 12.25 8.5"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
      />
    </svg>
  )
}

/** Subtle fallback linear icon when a third-party rightbar plugin omits `guide[].icon`. */
export function ApsisToolFallbackIcon({ size, className, style }: ApsisGuideIconProps): ReactElement {
  const dim = resolveIconSize(size)
  return (
    <svg
      width={dim}
      height={dim}
      viewBox="0 0 20 20"
      fill="none"
      className={className}
      style={style}
      aria-hidden="true"
    >
      <rect x="3.5" y="3.5" width="5.5" height="5.5" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
      <rect x="11" y="3.5" width="5.5" height="5.5" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
      <rect x="3.5" y="11" width="5.5" height="5.5" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
      <rect x="11" y="11" width="5.5" height="5.5" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  )
}
