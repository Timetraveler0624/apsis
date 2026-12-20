import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { ShellTranslate } from '../i18n.js'
import { exportSvgAsPngDownload, exportSvgDownload } from './export-utils.js'
import {
  preflightRenderMermaid,
  sanitizeMermaidSvgForHost,
  type MermaidApiLike,
} from './runtime-loader.js'
import { readActiveApsisThemePalette } from './sandbox-builder.js'
import { deriveArtifactFilename, deriveArtifactTitle } from './scanner.js'
import css from './MermaidInlineBlock.module.css'

export interface MermaidInlineBlockProps {
  readonly code: string
  readonly meta?: string
  readonly streaming: boolean
  readonly children: ReactNode
  readonly t: ShellTranslate
  readonly onOpenInCanvas?: () => void
  readonly onSettledRegister?: () => void
  readonly mermaidApi?: MermaidApiLike
}

type MermaidRenderState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly svg: string }
  | { readonly status: 'error'; readonly message: string }

export function MermaidInlineBlock({
  code,
  meta,
  streaming,
  children,
  t,
  onOpenInCanvas,
  onSettledRegister,
  mermaidApi,
}: MermaidInlineBlockProps): ReactNode {
  const [renderState, setRenderState] = useState<MermaidRenderState>({ status: 'idle' })
  const [showSource, setShowSource] = useState(false)
  const [exportingPng, setExportingPng] = useState(false)

  const { title } = useMemo(() => deriveArtifactTitle('mermaid', code, meta, 1), [code, meta])
  const filename = useMemo(
    () => deriveArtifactFilename('mermaid', 'mermaid', title, meta),
    [title, meta],
  )

  useEffect(() => {
    if (streaming) return
    onSettledRegister?.()
  }, [streaming, onSettledRegister])

  useEffect(() => {
    if (streaming) {
      setRenderState({ status: 'idle' })
      return
    }
    let cancelled = false
    setRenderState({ status: 'loading' })

    void preflightRenderMermaid(code, {
      theme: 'dark',
      ...(mermaidApi ? { mermaidApi } : {}),
    }).then((result) => {
      if (cancelled) return
      if (result.ok) {
        setRenderState({ status: 'ready', svg: sanitizeMermaidSvgForHost(result.svg) })
      } else {
        setRenderState({ status: 'error', message: result.error })
      }
    })

    return () => {
      cancelled = true
    }
  }, [code, streaming, mermaidApi])

  const handleExportSvg = useCallback(() => {
    if (renderState.status !== 'ready') return
    exportSvgDownload(renderState.svg, filename)
  }, [renderState, filename])

  const handleExportPng = useCallback(async () => {
    if (renderState.status !== 'ready' || exportingPng) return
    setExportingPng(true)
    try {
      const palette = readActiveApsisThemePalette()
      await exportSvgAsPngDownload(renderState.svg, filename, 2, {
        backgroundColor: palette.canvas,
      })
    } catch {
      // Quietly recover without crashing the message view.
    } finally {
      setExportingPng(false)
    }
  }, [renderState, exportingPng, filename])

  // Streaming: keep original code fence intact to avoid partial syntax flashes.
  if (streaming) {
    return children
  }

  // Error fallback: show original code fence + quiet non-jarring syntax hint (zero error SVG).
  if (renderState.status === 'error') {
    return (
      <div data-apsis-mermaid-fallback="true">
        {children}
        <div className={css.fallbackHint} role="status">
          <span>{t('artifact.mermaid.syntaxHint')}</span>
          {renderState.message ? (
            <span className={css.fallbackDetail} title={renderState.message}>
              {renderState.message}
            </span>
          ) : null}
        </div>
      </div>
    )
  }

  // Initial loading: preserve code block until preflight SVG settles to prevent layout jump.
  if (renderState.status !== 'ready') {
    return children
  }

  return (
    <div className={css.frame} data-apsis-mermaid-block="true">
      <div className={css.header}>
        <div className={css.meta}>
          <span className={css.badge}>{t('artifact.kind.mermaid')}</span>
          <span className={css.title} title={title}>
            {title}
          </span>
        </div>
        <div className={css.actions}>
          {onOpenInCanvas ? (
            <button
              type="button"
              className={css.actionBtn}
              data-apsis-mermaid-action="zoom"
              onClick={onOpenInCanvas}
            >
              {t('artifact.mermaid.zoom')}
            </button>
          ) : null}
          <button
            type="button"
            className={css.actionBtn}
            data-apsis-mermaid-action="export-svg"
            onClick={handleExportSvg}
          >
            {t('artifact.mermaid.exportSvg')}
          </button>
          <button
            type="button"
            className={css.actionBtn}
            data-apsis-mermaid-action="export-png"
            disabled={exportingPng}
            onClick={() => {
              void handleExportPng()
            }}
          >
            {t('artifact.mermaid.exportPng')}
          </button>
          <button
            type="button"
            className={css.actionBtn}
            data-apsis-mermaid-action="toggle-source"
            aria-pressed={showSource}
            onClick={() => setShowSource((prev) => !prev)}
          >
            {showSource ? t('artifact.mermaid.viewDiagram') : t('artifact.mermaid.viewSource')}
          </button>
        </div>
      </div>

      {showSource ? (
        <div className={css.sourceWrap} data-apsis-mermaid-source="true">
          {children}
        </div>
      ) : (
        <div
          className={css.svgStage}
          data-apsis-mermaid-svg="true"
          // Rendered offline via Mermaid `securityLevel: 'strict'` + `suppressErrorRendering: true`.
          dangerouslySetInnerHTML={{ __html: renderState.svg }}
        />
      )}
    </div>
  )
}
