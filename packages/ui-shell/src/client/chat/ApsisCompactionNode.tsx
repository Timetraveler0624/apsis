import { memo, type ReactNode, useId, useMemo, useState } from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import styles from './ApsisCompactionNode.module.css'

export interface CompactionSummaryNodeDataLike {
  readonly summary?: string | null
  readonly shadowedItemCount?: number | null
  readonly shadowedTokenCount?: number | null
}

export interface ManualCompactionNodeDataLike {
  readonly command?: {
    readonly name?: string
    readonly outcome?: { readonly text?: string | null; readonly isError?: boolean } | null
  } | null
  readonly compaction?: CompactionSummaryNodeDataLike | null
}

export interface ApsisCompactionNodeSlotProps {
  readonly node: {
    readonly kind: 'compaction' | 'manual-compaction'
    readonly data: CompactionSummaryNodeDataLike | ManualCompactionNodeDataLike
  }
  readonly t?: (key: string, params?: Record<string, unknown>) => string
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
  readonly fallbackSummary?: string | null
  readonly running?: boolean
  readonly t?: ShellTranslate
  readonly className?: string
}

export const ApsisCompactionRow = memo(function ApsisCompactionRow({
  manual,
  compaction,
  fallbackSummary,
  running = false,
  t: providedT,
  className,
}: ApsisCompactionRowProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const [expanded, setExpanded] = useState(false)
  const panelId = useId()

  const summaryBody =
    typeof compaction?.summary === 'string' && compaction.summary.trim().length > 0
      ? compaction.summary
      : null
  const expandable = summaryBody !== null
  const open = expandable && expanded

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
    summaryText = expandable ? t('chat.compaction.expand') : t('chat.compaction.unavailable')
  }

  const parsedBlocks = useMemo(
    () => (open && summaryBody ? parseLightweightCompactionMarkdown(summaryBody) : []),
    [open, summaryBody],
  )

  return (
    <div
      className={className ? `${styles.root} ${className}` : styles.root}
      data-apsis-compaction-row={manual ? 'manual' : 'auto'}
      data-open={open ? 'true' : 'false'}
    >
      <button
        type="button"
        className={styles.headerBtn}
        disabled={!expandable}
        aria-expanded={expandable ? open : undefined}
        aria-controls={open ? panelId : undefined}
        onClick={() => {
          if (expandable) setExpanded(v => !v)
        }}
      >
        {COMPACT_ICON}
        <span className={styles.title}>{title}</span>
        <span className={styles.sep} aria-hidden="true" />
        <span className={styles.summary}>{summaryText}</span>
        {expandable ? CHEVRON_ICON : null}
      </button>

      {open && summaryBody ? (
        <div id={panelId} className={styles.body} data-apsis-compaction-body="true">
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
): (props: ApsisCompactionNodeSlotProps) => ReactNode {
  return memo(function ApsisCompactionNodeSlot({ node, t: slotT }: ApsisCompactionNodeSlotProps) {
    const t = resolveT(slotT)
    if (node.kind === 'manual-compaction') {
      const manualData = node.data as ManualCompactionNodeDataLike
      const hasOutcome = Boolean(manualData.command?.outcome)
      return (
        <ApsisCompactionRow
          manual
          compaction={manualData.compaction ?? null}
          fallbackSummary={manualData.command?.outcome?.text ?? null}
          running={!manualData.compaction && !hasOutcome}
          t={t}
        />
      )
    }
    return (
      <ApsisCompactionRow
        manual={false}
        compaction={node.data as CompactionSummaryNodeDataLike}
        t={t}
      />
    )
  })
}
