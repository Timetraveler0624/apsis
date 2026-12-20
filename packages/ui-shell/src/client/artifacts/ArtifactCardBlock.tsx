import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { ApsisShellLocaleKey, ShellTranslate } from '../i18n.js'
import { classifyArtifactFence, countLines, deriveArtifactTitle } from './scanner.js'
import type { ArtifactKind } from './types.js'
import css from './ArtifactCardBlock.module.css'

export interface ArtifactCardBlockProps {
  readonly lang: string
  readonly code: string
  readonly meta?: string
  readonly version?: number
  readonly streaming: boolean
  readonly children: ReactNode
  readonly t: ShellTranslate
  readonly onOpenInCanvas: () => void
  readonly onSettledRegister?: (kind: ArtifactKind) => void
}

const KIND_LOCALE_KEY: Record<ArtifactKind, ApsisShellLocaleKey> = {
  mermaid: 'artifact.kind.mermaid',
  html: 'artifact.kind.html',
  svg: 'artifact.kind.svg',
  react: 'artifact.kind.react',
  markdown: 'artifact.kind.markdown',
}

/**
 * Restrained in-chat artifact card for HTML / SVG / React / substantial Markdown blocks.
 * Strictly user-initiated: NEVER auto-opens the right-side canvas on mount or stream completion.
 */
export function ArtifactCardBlock({
  lang,
  code,
  meta,
  version,
  streaming,
  children,
  t,
  onOpenInCanvas,
  onSettledRegister,
}: ArtifactCardBlockProps): ReactNode {
  const [showSource, setShowSource] = useState(false)

  const kind = useMemo(() => classifyArtifactFence(lang, code, meta), [lang, code, meta])
  const { title } = useMemo(
    () => (kind ? deriveArtifactTitle(kind, code, meta, 1) : { title: '' }),
    [kind, code, meta],
  )
  const lineCount = useMemo(() => countLines(code), [code])

  useEffect(() => {
    if (streaming || !kind) return
    onSettledRegister?.(kind)
  }, [streaming, kind, onSettledRegister])

  // Non-artifact fences (e.g., short illustrative Markdown snippets) and streaming blocks stay untouched.
  if (!kind || streaming) {
    return children
  }

  return (
    <div className={css.wrapper} data-apsis-artifact-card={kind}>
      <div
        className={css.card}
        role="button"
        tabIndex={0}
        onClick={(e) => {
          const target = e.target as HTMLElement | null
          if (target?.closest?.('button, a, input, select, textarea')) return
          onOpenInCanvas()
        }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onOpenInCanvas()
          }
        }}
      >
        <div className={css.info}>
          <span className={css.badge}>{t(KIND_LOCALE_KEY[kind])}</span>
          <div className={css.titleGroup}>
            <span className={css.title} title={title}>
              {title}
            </span>
            <span className={css.submeta}>
              <span>{lang.toUpperCase()}</span>
              {typeof version === 'number' && version > 0 ? (
                <span data-apsis-artifact-card-version={version}>
                  {t('artifact.card.versionBadge', { version })}
                </span>
              ) : null}
              <span>{t('artifact.card.lines', { count: lineCount })}</span>
            </span>
          </div>
        </div>
        <div className={css.actions}>
          <button
            type="button"
            className={css.previewBtn}
            data-apsis-artifact-action="preview"
            onClick={(e) => {
              e.stopPropagation()
              onOpenInCanvas()
            }}
          >
            {t('artifact.card.preview')}
          </button>
          <button
            type="button"
            className={css.sourceBtn}
            data-apsis-artifact-action="toggle-source"
            aria-pressed={showSource}
            onClick={(e) => {
              e.stopPropagation()
              setShowSource((prev) => !prev)
            }}
          >
            {showSource ? t('artifact.card.hideSource') : t('artifact.card.viewSource')}
          </button>
        </div>
      </div>

      {showSource ? (
        <div className={css.sourceBody} data-apsis-artifact-source="true">
          {children}
        </div>
      ) : null}
    </div>
  )
}
