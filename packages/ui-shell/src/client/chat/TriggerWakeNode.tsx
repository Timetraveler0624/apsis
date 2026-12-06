import { memo, useId, useMemo, useState, type ReactNode } from 'react'
import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../i18n.js'
import type { ApsisTriggerKind } from './apsis-stores.js'
import styles from './TriggerWakeNode.module.css'

export interface TriggerWakeContentBlockLike {
  readonly type?: string
  readonly text?: string
  readonly [key: string]: unknown
}

export interface TurnTriggerNodeDataLike {
  readonly kind?: string
  readonly seq?: number
  readonly time?: number
  readonly content?: readonly TriggerWakeContentBlockLike[]
  readonly source?: unknown
}

export interface ApsisTurnTriggerSlotProps {
  readonly node: {
    readonly kind?: string
    readonly data?: TurnTriggerNodeDataLike
  }
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface ParsedApsisTriggerWake {
  readonly ruleId?: string
  readonly ruleName?: string
  readonly runId?: string
  readonly wakeKind: ApsisTriggerKind | 'generic'
  readonly label?: string
  readonly firedAt?: number
  readonly summary?: string
}

const VALID_TRIGGER_KINDS = new Set<ApsisTriggerKind>([
  'schedule',
  'heartbeat',
  'script_probe',
  'file_watch',
  'webhook',
  'presence_return',
])

const WAKE_KIND_LOCALE_KEYS: Readonly<Record<ApsisTriggerKind | 'generic', ApsisShellLocaleKey>> = {
  heartbeat: 'chat.triggerWake.heartbeat',
  schedule: 'chat.triggerWake.schedule',
  script_probe: 'chat.triggerWake.script_probe',
  file_watch: 'chat.triggerWake.file_watch',
  webhook: 'chat.triggerWake.webhook',
  presence_return: 'chat.triggerWake.presence_return',
  generic: 'chat.triggerWake.generic',
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readString(rec: Record<string, unknown> | null, key: string): string | undefined {
  const val = rec?.[key]
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function readFiniteNumber(rec: Record<string, unknown> | null, key: string): number | undefined {
  const val = rec?.[key]
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined
}

/**
 * Returns `true` when the turn-trigger node represents an internal stateless-mode
 * context replacement anchor that must stay invisible in the user's timeline.
 */
export function isStatelessTriggerAnchorSource(source: unknown): boolean {
  const rec = asRecord(source)
  return readString(rec, 'kind') === 'apsis:trigger-stateless-anchor'
}

/**
 * Parses `source.kind === 'apsis:trigger-wake'` payloads into structured divider data.
 */
export function parseApsisTriggerWakeSource(source: unknown): ParsedApsisTriggerWake | null {
  const rec = asRecord(source)
  if (readString(rec, 'kind') !== 'apsis:trigger-wake') return null
  const rawWakeKind = readString(rec, 'wakeKind')
  const wakeKind: ApsisTriggerKind | 'generic' =
    rawWakeKind && VALID_TRIGGER_KINDS.has(rawWakeKind as ApsisTriggerKind)
      ? (rawWakeKind as ApsisTriggerKind)
      : 'generic'
  const ruleId = readString(rec, 'ruleId')
  const ruleName = readString(rec, 'ruleName')
  const runId = readString(rec, 'runId')
  const label = readString(rec, 'label')
  const firedAt = readFiniteNumber(rec, 'firedAt')
  const summary = readString(rec, 'summary')
  return {
    ...(ruleId ? { ruleId } : {}),
    ...(ruleName ? { ruleName } : {}),
    ...(runId ? { runId } : {}),
    wakeKind,
    ...(label ? { label } : {}),
    ...(firedAt !== undefined ? { firedAt } : {}),
    ...(summary ? { summary } : {}),
  }
}

export function formatTriggerClockTime(timestampMs: number | undefined): string | null {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return null
  }
  const date = new Date(timestampMs)
  if (Number.isNaN(date.getTime())) return null
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function extractPlainContentPreview(
  content: readonly TriggerWakeContentBlockLike[] | undefined,
): string | undefined {
  if (!Array.isArray(content) || content.length === 0) return undefined
  const parts: string[] = []
  for (const block of content) {
    if (block && typeof block.text === 'string' && block.text.trim().length > 0) {
      parts.push(block.text.trim())
    }
  }
  if (parts.length === 0) return undefined
  const joined = parts.join('\n')
  return joined.length > 600 ? `${joined.slice(0, 600)}…` : joined
}

function resolveNativeTriggerLabelKey(kind: string | undefined): ApsisShellLocaleKey {
  switch (kind) {
    case 'retry':
      return 'chat.triggerWake.retry'
    case 'schedule':
      return 'chat.triggerWake.schedule'
    case 'webhook':
      return 'chat.triggerWake.webhook'
    case 'subagent-settled':
      return 'chat.triggerWake.subagent'
    case 'goal':
      return 'chat.triggerWake.goal'
    case 'tool-jobs':
      return 'chat.triggerWake.job'
    case 'cordis-host-runner':
      return 'chat.triggerWake.plugin'
    default:
      return 'chat.triggerWake.generic'
  }
}

export interface ApsisTriggerWakeDividerProps {
  readonly wake: ParsedApsisTriggerWake
  readonly fallbackTime?: number
  readonly fallbackText?: string
  readonly defaultOpen?: boolean
  readonly t?: ShellTranslate
  readonly className?: string
}

/**
 * Ultra-light hairline timeline divider (`· 自主心跳 · 14:20` / `· 探针命中 · ...`)
 * for `@apsis-ai/triggers` system wake envelopes.
 */
export const ApsisTriggerWakeDivider = memo(function ApsisTriggerWakeDivider({
  wake,
  fallbackTime,
  fallbackText,
  defaultOpen = false,
  t: providedT,
  className,
}: ApsisTriggerWakeDividerProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const [open, setOpen] = useState(defaultOpen)
  const panelId = useId()

  const kindLabel = t(WAKE_KIND_LOCALE_KEYS[wake.wakeKind])
  const secondaryLabel =
    wake.label && wake.label !== kindLabel
      ? wake.label
      : wake.ruleName && wake.ruleName !== kindLabel
        ? wake.ruleName
        : undefined
  const clockText = formatTriggerClockTime(wake.firedAt ?? fallbackTime)
  const detailText = wake.summary ?? fallbackText
  const hasDetails = Boolean(detailText || wake.ruleName)

  const dividerTitle = secondaryLabel ? `· ${kindLabel} · ${secondaryLabel}` : `· ${kindLabel}`

  return (
    <div
      className={className ? `${styles.root} ${className}` : styles.root}
      data-apsis-trigger-wake="true"
      data-trigger-wake-kind={wake.wakeKind}
      data-trigger-rule-id={wake.ruleId}
    >
      <div className={styles.dividerRow}>
        <span className={styles.hairline} aria-hidden="true" />
        <button
          type="button"
          className={styles.pillBtn}
          disabled={!hasDetails}
          aria-expanded={hasDetails ? open : undefined}
          aria-controls={hasDetails && open ? panelId : undefined}
          aria-label={
            hasDetails
              ? `${dividerTitle}${clockText ? ` · ${clockText}` : ''} · ${open ? t('chat.triggerWake.collapse') : t('chat.triggerWake.expand')}`
              : `${dividerTitle}${clockText ? ` · ${clockText}` : ''}`
          }
          onClick={() => {
            if (hasDetails) setOpen(v => !v)
          }}
        >
          <span className={styles.dot} aria-hidden="true" />
          <span className={styles.labelText}>{dividerTitle}</span>
          {clockText ? (
            <time className={styles.timeText}>· {clockText}</time>
          ) : null}
        </button>
        <span className={styles.hairline} aria-hidden="true" />
      </div>

      {open && hasDetails && (
        <div id={panelId} className={styles.detailBox} data-apsis-trigger-wake-detail="true">
          {wake.ruleName && <span className={styles.detailMeta}>{wake.ruleName}</span>}
          {detailText && <p className={styles.detailBody}>{detailText}</p>}
        </div>
      )}
    </div>
  )
})

const NativeTurnTriggerFallback = memo(function NativeTurnTriggerFallback({
  data,
  t,
}: {
  readonly data: TurnTriggerNodeDataLike
  readonly t: ShellTranslate
}): ReactNode {
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const sourceRec = asRecord(data.source)
  const sourceKind = readString(sourceRec, 'kind')
  const sourceLabel = readString(sourceRec, 'label') ?? readString(sourceRec, 'name')
  const title = t(resolveNativeTriggerLabelKey(sourceKind))
  const displayTitle = sourceLabel && sourceLabel !== title ? `${title} · ${sourceLabel}` : title
  const clockText = formatTriggerClockTime(data.time)
  const preview = useMemo(() => extractPlainContentPreview(data.content), [data.content])
  const isCompactContinuation = sourceKind === 'retry' && !preview

  return (
    <div
      className={styles.root}
      data-apsis-native-trigger="true"
      data-trigger-source-kind={sourceKind ?? 'generic'}
    >
      <div className={styles.dividerRow}>
        <span className={styles.hairline} aria-hidden="true" />
        <button
          type="button"
          className={styles.pillBtn}
          disabled={!preview || isCompactContinuation}
          aria-expanded={preview && !isCompactContinuation ? open : undefined}
          aria-controls={preview && !isCompactContinuation && open ? panelId : undefined}
          onClick={() => {
            if (preview && !isCompactContinuation) setOpen(v => !v)
          }}
        >
          <span className={`${styles.dot} ${styles.dotNative}`} aria-hidden="true" />
          <span className={styles.labelText}>· {displayTitle}</span>
          {clockText && !isCompactContinuation ? (
            <time className={styles.timeText}>· {clockText}</time>
          ) : null}
        </button>
        <span className={styles.hairline} aria-hidden="true" />
      </div>

      {open && preview && !isCompactContinuation && (
        <div id={panelId} className={styles.detailBox}>
          <p className={styles.detailBody}>{preview}</p>
        </div>
      )}
    </div>
  )
})

/**
 * DSH `conversation.chat.node[key='turn-trigger']` slot adapter (`priority: -10`).
 * - Hides `apsis:trigger-stateless-anchor` completely (`return null`).
 * - Renders `apsis:trigger-wake` as an ultra-light hairline divider label.
 * - Preserves compact neutral rendering for native DSH turn triggers.
 */
export function createApsisTurnTriggerNodeSlot(
  resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate,
): (props: ApsisTurnTriggerSlotProps) => ReactNode {
  return memo(function ApsisTurnTriggerNodeSlot({
    node,
    t: slotT,
  }: ApsisTurnTriggerSlotProps): ReactNode {
    const t = resolveT(slotT)
    const data = node?.data
    const source = data?.source

    if (isStatelessTriggerAnchorSource(source)) {
      return null
    }

    const wake = useMemo(() => parseApsisTriggerWakeSource(source), [source])
    const fallbackText = useMemo(
      () => (wake ? extractPlainContentPreview(data?.content) : undefined),
      [wake, data?.content],
    )

    if (wake) {
      return (
        <ApsisTriggerWakeDivider
          wake={wake}
          fallbackTime={data?.time}
          fallbackText={fallbackText}
          t={t}
        />
      )
    }

    return <NativeTurnTriggerFallback data={data ?? {}} t={t} />
  })
}
