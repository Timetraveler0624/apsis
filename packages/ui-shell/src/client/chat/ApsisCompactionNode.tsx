import { memo, type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import { sanitizeApsisDiagnosticText } from './ApsisTurnStatusNodes.js'
import styles from './ApsisCompactionNode.module.css'

export type CompactionProgressDataLike =
  | { readonly kind: 'compaction-progress'; readonly status: 'running' }
  | { readonly kind: 'compaction-progress'; readonly status: 'interrupted' }
  | { readonly kind: 'compaction-progress'; readonly status: 'ended'; readonly error?: string }

export interface CompactionSummaryNodeDataLike {
  readonly kind?: 'compaction'
  readonly seq?: number
  readonly time?: number
  /** Legacy inline summary text (kept optional for backward-compatible tests/fixtures). */
  readonly summary?: string | null
  /** DSH 0.3.0 event sequence pointing to the persisted `compaction/summary` record. */
  readonly summaryEventSeq?: number | null
  readonly shadowedItemCount?: number | null
  readonly shadowedTokenCount?: number | null
}

export interface ManualCompactionNodeDataLike {
  readonly command?: {
    readonly name?: string
    readonly outcome?: {
      readonly kind?: string
      readonly text?: string | null
      readonly isError?: boolean
    } | null
  } | null
  readonly compaction?: CompactionSummaryNodeDataLike | null
}

export interface ApsisCompactionNodeSlotProps {
  readonly sessionId?: string
  readonly node: {
    readonly kind: 'compaction' | 'manual-compaction'
    readonly data:
      | CompactionSummaryNodeDataLike
      | CompactionProgressDataLike
      | ManualCompactionNodeDataLike
  }
  readonly openCompaction?: (seq: number, signal: AbortSignal) => Promise<string | null>
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface ApsisCompactionNodeSlotDeps {
  readonly loadSummary?: (
    sessionId: string,
    summaryEventSeq: number,
    signal: AbortSignal,
  ) => Promise<string | null>
  readonly openSidebarPreview?: (
    sessionId: string,
    summaryEventSeq: number,
    summaryMarkdown: string,
  ) => void
  readonly canOpenSidebarPreview?: () => boolean
}

export function isCompactionProgressData(data: unknown): data is CompactionProgressDataLike {
  if (!data || typeof data !== 'object') return false
  const rec = data as { readonly kind?: unknown; readonly status?: unknown }
  return (
    rec.kind === 'compaction-progress' &&
    (rec.status === 'running' || rec.status === 'interrupted' || rec.status === 'ended')
  )
}

/**
 * Extracts Markdown summary text from a DSH 0.3.0 `compaction/summary` wire event returned by
 * `remote.session.events({ address, throughSeq, maxMessages: 1 })`.
 */
export function extractCompactionSummaryText(
  event: { readonly type?: unknown; readonly data?: unknown } | null | undefined,
): string | null {
  if (!event || event.type !== 'compaction/summary') return null
  const data = event.data
  if (!data || typeof data !== 'object' || !('summary' in data)) return null
  const rawSummary = (data as { readonly summary?: unknown }).summary
  if (typeof rawSummary === 'string') {
    return rawSummary.trim().length > 0 ? rawSummary : null
  }
  if (!Array.isArray(rawSummary)) return null
  const chunks: string[] = []
  for (const block of rawSummary) {
    if (!block || typeof block !== 'object' || !('type' in block)) return null
    if ((block as { readonly type?: unknown }).type !== 'text') continue
    const text = (block as { readonly text?: unknown }).text
    if (typeof text !== 'string') return null
    chunks.push(text)
  }
  const markdown = chunks.join('')
  return markdown.trim().length > 0 ? markdown : null
}

const COMPACT_ICON = (
  <svg
    viewBox="0 0 16 16"
    width="14"
    height="14"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.leadIcon}
    aria-hidden="true"
  >
    <path d="M3 4.25h10M4.75 8h6.5M6.5 11.75h3" />
  </svg>
)

const CHEVRON_ICON = (
  <svg
    viewBox="0 0 16 16"
    width="14"
    height="14"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.chevron}
    aria-hidden="true"
  >
    <path d="m6 4 4 4-4 4" />
  </svg>
)

const TOKEN_FORMATTER = new Intl.NumberFormat('en-US')

export function humanizeCompactionOutcomeText(
  raw: string | null | undefined,
  t: ShellTranslate,
): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (
    /^no compactable history yet\.?$/i.test(trimmed) ||
    /^nothing to compact/i.test(trimmed) ||
    /^already compacted/i.test(trimmed)
  ) {
    return t('chat.compaction.noHistory')
  }
  if (/^compacting/i.test(trimmed)) {
    return t('chat.compaction.running')
  }
  return trimmed
}

type ParsedBlock =
  | { readonly kind: 'heading'; readonly text: string }
  | { readonly kind: 'list'; readonly items: readonly string[] }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'paragraph'; readonly text: string }

function parseLightweightCompactionMarkdown(raw: string): readonly ParsedBlock[] {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  const blocks: ParsedBlock[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (!trimmed) {
      i += 1
      continue
    }
    if (trimmed.startsWith('```')) {
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!)
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push({ kind: 'code', text: codeLines.join('\n') })
      continue
    }
    const headingMatch = /^#{1,6}\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      blocks.push({ kind: 'heading', text: headingMatch[1]!.trim() })
      i += 1
      continue
    }
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^[-*+]\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^[-*+]\s+/, ''))
        i += 1
      }
      blocks.push({ kind: 'list', items })
      continue
    }
    const paraLines: string[] = []
    while (
      i < lines.length &&
      lines[i]!.trim().length > 0 &&
      !lines[i]!.trim().startsWith('```') &&
      !/^#{1,6}\s+/.test(lines[i]!.trim()) &&
      !/^[-*+]\s+/.test(lines[i]!.trim())
    ) {
      paraLines.push(lines[i]!)
      i += 1
    }
    blocks.push({ kind: 'paragraph', text: paraLines.join('\n') })
  }
  return blocks
}

export interface ApsisCompactionRowProps {
  readonly manual: boolean
  readonly compaction?: CompactionSummaryNodeDataLike | null
  readonly progress?: CompactionProgressDataLike | null
  readonly fallbackSummary?: string | null
  readonly running?: boolean
  readonly loadSummary?: (summaryEventSeq: number, signal: AbortSignal) => Promise<string | null>
  readonly openSidebarPreview?: (summaryEventSeq: number, summaryMarkdown: string) => void
  readonly onOpenCompactionPreview?: (
    summaryEventSeq: number,
    signal: AbortSignal,
  ) => Promise<string | null>
  readonly t?: ShellTranslate
  readonly className?: string
}

export const ApsisCompactionRow = memo(function ApsisCompactionRow({
  manual,
  compaction,
  progress,
  fallbackSummary,
  running = false,
  loadSummary,
  openSidebarPreview,
  onOpenCompactionPreview,
  t: providedT,
  className,
}: ApsisCompactionRowProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const [expanded, setExpanded] = useState(false)
  const [loadedSummary, setLoadedSummary] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const pendingAbortRef = useRef<AbortController | null>(null)
  const panelId = useId()

  const summaryEventSeq =
    typeof compaction?.summaryEventSeq === 'number' &&
    Number.isSafeInteger(compaction.summaryEventSeq) &&
    compaction.summaryEventSeq >= 0
      ? compaction.summaryEventSeq
      : null

  useEffect(() => {
    pendingAbortRef.current?.abort()
    pendingAbortRef.current = null
    setExpanded(false)
    setLoadedSummary(null)
    setLoading(false)
    setLoadError(null)
    return () => {
      pendingAbortRef.current?.abort()
      pendingAbortRef.current = null
    }
  }, [compaction?.seq, summaryEventSeq, loadSummary, onOpenCompactionPreview])

  const inlineSummary =
    typeof compaction?.summary === 'string' && compaction.summary.trim().length > 0
      ? compaction.summary
      : null
  const summaryBody = inlineSummary ?? loadedSummary
  const canExpandInline =
    inlineSummary !== null || (summaryEventSeq !== null && typeof loadSummary === 'function')
  const canOpenDirectPreview =
    !canExpandInline && summaryEventSeq !== null && typeof onOpenCompactionPreview === 'function'
  const interactive = canExpandInline || canOpenDirectPreview
  const open = canExpandInline && expanded

  const handleRowClick = useCallback(() => {
    if (!interactive) return
    if (canExpandInline) {
      if (expanded) {
        setExpanded(false)
        return
      }
      setExpanded(true)
      if (summaryBody !== null || summaryEventSeq === null || typeof loadSummary !== 'function') {
        return
      }
      if (pendingAbortRef.current !== null) return
      const controller = new AbortController()
      pendingAbortRef.current = controller
      setLoading(true)
      setLoadError(null)
      void (async () => {
        try {
          const text = await loadSummary(summaryEventSeq, controller.signal)
          if (controller.signal.aborted) return
          if (typeof text === 'string' && text.trim().length > 0) {
            setLoadedSummary(text)
          } else {
            setLoadError(t('chat.compaction.unavailable'))
          }
        } catch (err) {
          if (controller.signal.aborted) return
          const detail = err instanceof Error && err.message.trim()
            ? sanitizeApsisDiagnosticText(err.message.trim())
            : t('chat.compaction.loadFailed')
          setLoadError(detail)
        } finally {
          if (pendingAbortRef.current === controller) {
            pendingAbortRef.current = null
          }
          if (!controller.signal.aborted) {
            setLoading(false)
          }
        }
      })()
      return
    }

    if (canOpenDirectPreview && summaryEventSeq !== null && onOpenCompactionPreview) {
      if (pendingAbortRef.current !== null) return
      const controller = new AbortController()
      pendingAbortRef.current = controller
      setLoading(true)
      setLoadError(null)
      void (async () => {
        try {
          const errMsg = await onOpenCompactionPreview(summaryEventSeq, controller.signal)
          if (!controller.signal.aborted && typeof errMsg === 'string' && errMsg.trim().length > 0) {
            setLoadError(sanitizeApsisDiagnosticText(errMsg.trim()))
          }
        } catch (err) {
          if (!controller.signal.aborted) {
            const detail = err instanceof Error && err.message.trim()
              ? sanitizeApsisDiagnosticText(err.message.trim())
              : t('chat.compaction.loadFailed')
            setLoadError(detail)
          }
        } finally {
          if (pendingAbortRef.current === controller) {
            pendingAbortRef.current = null
          }
          if (!controller.signal.aborted) {
            setLoading(false)
          }
        }
      })()
    }
  }, [
    interactive,
    canExpandInline,
    canOpenDirectPreview,
    expanded,
    summaryBody,
    summaryEventSeq,
    loadSummary,
    onOpenCompactionPreview,
    t,
  ])

  const parsedBlocks = useMemo(
    () => (open && summaryBody ? parseLightweightCompactionMarkdown(summaryBody) : []),
    [open, summaryBody],
  )

  if (progress) {
    const progressTitle = manual ? t('chat.compaction.manualTitle') : t('chat.compaction.title')
    const isRunning = progress.status === 'running'
    const isError = progress.status === 'ended' && typeof progress.error === 'string' && progress.error.trim().length > 0
    const progressSummary = isRunning
      ? t('chat.compaction.running')
      : progress.status === 'interrupted'
        ? t('chat.compaction.interrupted')
        : isError
          ? sanitizeApsisDiagnosticText(progress.error!.trim())
          : t('chat.compaction.title')
    return (
      <div
        className={className ? `${styles.root} ${className}` : styles.root}
        data-apsis-compaction-row={manual ? 'manual' : 'auto'}
        data-apsis-compaction-progress={isError ? 'error' : progress.status}
        data-open="false"
      >
        <div
          className={styles.progressRow}
          role="status"
          aria-busy={isRunning ? 'true' : undefined}
        >
          {COMPACT_ICON}
          <span className={styles.title}>{progressTitle}</span>
          <span className={styles.sep} data-shimmer={isRunning ? 'true' : undefined} aria-hidden="true" />
          <span className={styles.summary} data-error={isError ? 'true' : undefined}>
            {progressSummary}
          </span>
        </div>
      </div>
    )
  }

  const title = manual ? t('chat.compaction.manualTitle') : t('chat.compaction.title')
  const humanizedFallback = humanizeCompactionOutcomeText(fallbackSummary, t)

  let summaryText: string
  if (
    typeof compaction?.shadowedItemCount === 'number' &&
    typeof compaction?.shadowedTokenCount === 'number'
  ) {
    summaryText = t('chat.compaction.completed', {
      items: TOKEN_FORMATTER.format(compaction.shadowedItemCount),
      tokens: TOKEN_FORMATTER.format(compaction.shadowedTokenCount),
    })
  } else if (humanizedFallback) {
    summaryText = humanizedFallback
  } else if (running) {
    summaryText = t('chat.compaction.running')
  } else {
    summaryText = interactive ? t('chat.compaction.expand') : t('chat.compaction.unavailable')
  }

  return (
    <div
      className={className ? `${styles.root} ${className}` : styles.root}
      data-apsis-compaction-row={manual ? 'manual' : 'auto'}
      data-open={open ? 'true' : 'false'}
      data-compaction-seq={typeof compaction?.seq === 'number' ? String(compaction.seq) : undefined}
    >
      <button
        type="button"
        className={styles.headerBtn}
        disabled={!interactive || (canOpenDirectPreview && loading)}
        aria-busy={loading ? 'true' : undefined}
        aria-expanded={canExpandInline ? open : undefined}
        aria-controls={open ? panelId : undefined}
        onClick={handleRowClick}
      >
        {COMPACT_ICON}
        <span className={styles.title}>{title}</span>
        <span className={styles.sep} data-shimmer={running ? 'true' : undefined} aria-hidden="true" />
        <span className={styles.summary}>{summaryText}</span>
        {interactive ? CHEVRON_ICON : null}
      </button>

      {!open && loadError ? (
        <div className={styles.body} role="alert" data-apsis-compaction-error="true">
          <p className={styles.errorNote}>{loadError}</p>
        </div>
      ) : null}

      {open ? (
        <div id={panelId} className={styles.body} data-apsis-compaction-body="true">
          {loading && !summaryBody ? (
            <p className={styles.loadingNote} role="status">
              {t('chat.compaction.loading')}
            </p>
          ) : null}
          {!loading && loadError && !summaryBody ? (
            <p className={styles.errorNote} role="alert">
              {loadError}
            </p>
          ) : null}
          {summaryBody ? (
            <>
              {summaryEventSeq !== null && typeof openSidebarPreview === 'function' ? (
                <div className={styles.bodyToolbar}>
                  <button
                    type="button"
                    className={styles.sidebarActionBtn}
                    data-apsis-compaction-sidebar-btn="true"
                    onClick={() => openSidebarPreview(summaryEventSeq, summaryBody)}
                  >
                    {t('chat.compaction.openSidebar')}
                  </button>
                </div>
              ) : null}
              {parsedBlocks.map((block, idx) => {
                if (block.kind === 'heading') {
                  return (
                    <div key={idx} className={styles.sectionHeading}>
                      {block.text}
                    </div>
                  )
                }
                if (block.kind === 'list') {
                  return (
                    <ul key={idx} className={styles.bulletList}>
                      {block.items.map((item, itemIdx) => (
                        <li key={itemIdx} className={styles.bulletItem}>
                          {item}
                        </li>
                      ))}
                    </ul>
                  )
                }
                if (block.kind === 'code') {
                  return (
                    <pre key={idx} className={styles.codeBlock}>
                      <code>{block.text}</code>
                    </pre>
                  )
                }
                return (
                  <p key={idx} className={styles.paragraph}>
                    {block.text}
                  </p>
                )
              })}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
})

/**
 * Zero-child-slot keyed `conversation.chat.node` adapter for both `'compaction'` and `'manual-compaction'`.
 */
export function createApsisCompactionNodeSlot(
  resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate,
  deps?: ApsisCompactionNodeSlotDeps,
): (props: ApsisCompactionNodeSlotProps) => ReactNode {
  return memo(function ApsisCompactionNodeSlot({
    sessionId,
    node,
    openCompaction,
    t: slotT,
  }: ApsisCompactionNodeSlotProps) {
    const t = resolveT(slotT)
    const boundLoadSummary = useMemo(
      () =>
        sessionId && typeof deps?.loadSummary === 'function'
          ? (seq: number, signal: AbortSignal) => deps.loadSummary!(sessionId, seq, signal)
          : undefined,
      [sessionId],
    )
    const canOpenSidebar = deps?.canOpenSidebarPreview ? deps.canOpenSidebarPreview() : true
    const boundOpenSidebar = useMemo(
      () =>
        sessionId && canOpenSidebar && typeof deps?.openSidebarPreview === 'function'
          ? (seq: number, markdown: string) => deps.openSidebarPreview!(sessionId, seq, markdown)
          : undefined,
      [sessionId, canOpenSidebar],
    )

    if (node.kind === 'manual-compaction') {
      const manualData = node.data as ManualCompactionNodeDataLike
      const hasOutcome = Boolean(manualData.command?.outcome)
      return (
        <ApsisCompactionRow
          manual
          compaction={manualData.compaction ?? null}
          fallbackSummary={manualData.command?.outcome?.text ?? null}
          running={!manualData.compaction && !hasOutcome}
          loadSummary={boundLoadSummary}
          openSidebarPreview={boundOpenSidebar}
          onOpenCompactionPreview={openCompaction}
          t={t}
        />
      )
    }
    if (isCompactionProgressData(node.data)) {
      return <ApsisCompactionRow manual={false} progress={node.data} t={t} />
    }
    return (
      <ApsisCompactionRow
        manual={false}
        compaction={node.data as CompactionSummaryNodeDataLike}
        loadSummary={boundLoadSummary}
        openSidebarPreview={boundOpenSidebar}
        onOpenCompactionPreview={openCompaction}
        t={t}
      />
    )
  })
}
