import { memo, useMemo, useState, type ReactNode } from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import styles from './HistoryLookupToolRow.module.css'

/** Wire name registered by `@apsis-ai/core-infra/session-history-lookup`. */
export const SESSION_HISTORY_LOOKUP_TOOL_NAME = 'session_history_lookup'

export type HistoryLookupRowState = 'preparing' | 'running' | 'ok' | 'error' | 'stopped'

export interface HistoryLookupToolArgsViewLike {
  text?(key: string): string | undefined
}

export interface HistoryLookupToolContentBlockLike {
  readonly type?: string
  readonly text?: string
}

export interface HistoryLookupToolBlockLike {
  readonly kind?: string
  readonly phase?: 'preparing' | 'start'
  readonly argsRaw?: string
  readonly args?: HistoryLookupToolArgsViewLike
  readonly call?: { readonly argsRaw?: string }
  readonly content?: readonly HistoryLookupToolContentBlockLike[]
  readonly isError?: boolean
  readonly error?: { readonly name?: string; readonly code?: string }
  readonly meta?: Record<string, unknown>
}

export interface HistoryLookupToolViewProps {
  readonly phase: 'preparing' | 'start' | 'result'
  readonly callId?: string
  readonly toolName?: string
  readonly block: HistoryLookupToolBlockLike
  readonly useDisclosure?: () => { readonly expanded: boolean; readonly toggle: () => void }
  readonly inspect?: () => void
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface HistoryLookupRowModel {
  readonly variant: 'search' | 'read'
  readonly state: HistoryLookupRowState
  readonly title: string
  readonly summary: string
  readonly formattedInput: string | null
  readonly output: string | null
}

const HISTORY_LOOKUP_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.icon}
    aria-hidden="true"
  >
    <path d="M3.25 4.75V2.75M3.25 4.75h2" />
    <path d="M3.45 5A5.25 5.25 0 1 1 2.9 9.35" />
    <path d="M8 5.25V8l2 1.25" />
  </svg>
)

const CHEVRON_RIGHT_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="m6 4 4 4-4 4" />
  </svg>
)

function firstLine(text: string): string {
  const nl = text.indexOf('\n')
  return (nl === -1 ? text : text.slice(0, nl)).trim()
}

function safeParseJson(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Incomplete or non-JSON args during streaming.
  }
  return null
}

function flattenResultContent(block: HistoryLookupToolBlockLike): string | null {
  const parts: string[] = []
  if (Array.isArray(block.content)) {
    for (const item of block.content) {
      if (!item || typeof item !== 'object') continue
      if (item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text)
      } else {
        parts.push(JSON.stringify(item, null, 2))
      }
    }
  }
  if (parts.length === 0 && block.error) {
    const label = [block.error.name, block.error.code].filter(Boolean).join(': ')
    if (label) parts.push(label)
  }
  const joined = parts
    .reduce((acc, part, idx) => acc + (idx === 0 || acc.endsWith('\n') ? '' : '\n') + part, '')
    .trim()
  return joined.length > 0 ? joined : null
}

function readNonNegativeIntField(
  obj: Record<string, unknown> | null,
  key: string,
): number | undefined {
  if (!obj) return undefined
  const value = obj[key]
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  return undefined
}

function readStringField(
  obj: Record<string, unknown> | null,
  key: string,
): string | undefined {
  if (!obj) return undefined
  const value = obj[key]
  if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  return undefined
}

/**
 * Pure row model for `session_history_lookup` covering `preparing`, `start`, and `result`
 * phases against the exact tool schema (`action: 'search' | 'read'`, `query`, `limit`,
 * `seq`, `before`, `after`, `max_chars`, `char_offset`).
 */
export function buildHistoryLookupRowModel(
  phase: 'preparing' | 'start' | 'result',
  block: HistoryLookupToolBlockLike,
  t: ShellTranslate,
): HistoryLookupRowModel {
  const done = phase === 'result' || typeof block.kind === 'string'
  const argsRaw = done
    ? (block.call?.argsRaw ?? block.argsRaw ?? '')
    : phase === 'start'
      ? (block.argsRaw ?? '')
      : ''
  const parsedArgs = safeParseJson(argsRaw)
  const rawAction = readStringField(parsedArgs, 'action') ?? block.args?.text?.('action')?.trim()
  const rawQuery = readStringField(parsedArgs, 'query') ?? block.args?.text?.('query')?.trim()
  const seq = readNonNegativeIntField(parsedArgs, 'seq')
  const charOffset = readNonNegativeIntField(parsedArgs, 'char_offset')

  const isReadAction =
    rawAction === 'read' || (rawAction !== 'search' && seq !== undefined)
  const variant: 'search' | 'read' = isReadAction ? 'read' : 'search'

  const metaStopped = Boolean(
    done && block.meta && typeof block.meta === 'object' && block.meta.stopped === true,
  )
  const state: HistoryLookupRowState = !done
    ? phase === 'preparing'
      ? 'preparing'
      : 'running'
    : block.error?.code === 'interrupted'
      ? 'stopped'
      : block.isError || metaStopped
        ? 'error'
        : 'ok'

  const output = done ? flattenResultContent(block) : null
  const formattedInput = argsRaw.trim()
    ? parsedArgs
      ? JSON.stringify(parsedArgs, null, 2)
      : argsRaw.trim()
    : null

  let summary = ''
  if (state === 'error') {
    summary = output ? firstLine(output) : t('chat.tool.historyLookup.failed')
  } else if (state === 'stopped') {
    summary = t('chat.tool.historyLookup.stopped')
  } else if (isReadAction) {
    if (seq !== undefined) {
      summary =
        charOffset !== undefined && charOffset > 0
          ? t('chat.tool.historyLookup.readSingleOffset', { seq, offset: charOffset })
          : t('chat.tool.historyLookup.readSingle', { seq })
    } else {
      summary = t('chat.tool.historyLookup.readEmpty')
    }
  } else if (rawQuery) {
    summary = t('chat.tool.historyLookup.search', { query: firstLine(rawQuery) })
  } else if (rawAction === 'search') {
    summary = t('chat.tool.historyLookup.searchEmpty')
  } else if (!done) {
    summary = t('chat.tool.historyLookup.running')
  }

  return {
    variant,
    state,
    title: t('chat.tool.historyLookup.title'),
    summary,
    formattedInput,
    output,
  }
}

export interface ApsisHistoryLookupRowProps {
  readonly model: HistoryLookupRowModel
  readonly expanded: boolean
  readonly onToggle: () => void
  readonly inspect?: () => void
  readonly t?: ShellTranslate
}

export const ApsisHistoryLookupRow = memo(function ApsisHistoryLookupRow({
  model,
  expanded,
  onToggle,
  inspect,
  t: providedT,
}: ApsisHistoryLookupRowProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  const expandable =
    model.state !== 'preparing' && (model.formattedInput !== null || model.output !== null)
  const open = expanded && expandable

  const summaryClass =
    model.state === 'error'
      ? `${styles.summary} ${styles.summaryError}`
      : model.state === 'stopped'
        ? `${styles.summary} ${styles.summaryStopped}`
        : styles.summary

  return (
    <div
      className={styles.root}
      data-tool={SESSION_HISTORY_LOOKUP_TOOL_NAME}
      data-variant={model.variant}
      data-state={model.state}
      data-expanded={open ? 'true' : undefined}
    >
      <div
        data-disclosure-row=""
        data-open={open ? '' : undefined}
        data-expandable={expandable ? '' : undefined}
      >
        <button
          type="button"
          className={styles.headerBtn}
          data-disclosure-header=""
          data-expandable={expandable ? 'true' : 'false'}
          aria-expanded={expandable ? open : undefined}
          onClick={() => {
            if (expandable) onToggle()
          }}
        >
          {HISTORY_LOOKUP_ICON}
          <span className={styles.title}>{model.title}</span>
          {model.summary ? (
            <>
              <span className={styles.sep} aria-hidden="true">
                ·
              </span>
              <span className={summaryClass} title={model.summary}>
                {model.summary}
              </span>
            </>
          ) : null}
          {expandable ? (
            <span
              className={open ? `${styles.chevron} ${styles.chevronOpen}` : styles.chevron}
              aria-hidden="true"
            >
              {CHEVRON_RIGHT_ICON}
            </span>
          ) : null}
        </button>

        {open ? (
          <div className={styles.body} data-apsis-history-lookup-body="true">
            {model.formattedInput !== null ? (
              <div className={styles.section}>
                <span className={styles.sectionLabel}>{t('chat.tool.historyLookup.input')}</span>
                <pre className={styles.codeText}>{model.formattedInput}</pre>
              </div>
            ) : null}
            {model.output !== null ? (
              <div className={styles.section}>
                <span className={styles.sectionLabel}>{t('chat.tool.historyLookup.output')}</span>
                <pre
                  className={
                    model.state === 'error'
                      ? `${styles.codeText} ${styles.codeTextError}`
                      : styles.codeText
                  }
                >
                  {model.output}
                </pre>
              </div>
            ) : null}
            {inspect ? (
              <button type="button" className={styles.inspectBtn} onClick={inspect}>
                {t('chat.tool.historyLookup.inspect')}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
})

function HistoryLookupDisclosureAdapter({
  useDisclosure,
  model,
  inspect,
  t,
}: {
  readonly useDisclosure: () => { readonly expanded: boolean; readonly toggle: () => void }
  readonly model: HistoryLookupRowModel
  readonly inspect?: () => void
  readonly t: ShellTranslate
}): ReactNode {
  const { expanded, toggle } = useDisclosure()
  return (
    <ApsisHistoryLookupRow
      model={model}
      expanded={expanded}
      onToggle={toggle}
      inspect={inspect}
      t={t}
    />
  )
}

function HistoryLookupLocalDisclosureAdapter({
  model,
  inspect,
  t,
}: {
  readonly model: HistoryLookupRowModel
  readonly inspect?: () => void
  readonly t: ShellTranslate
}): ReactNode {
  const [expanded, setExpanded] = useState(false)
  return (
    <ApsisHistoryLookupRow
      model={model}
      expanded={expanded}
      onToggle={() => setExpanded(prev => !prev)}
      inspect={inspect}
      t={t}
    />
  )
}

export function createApsisHistoryLookupToolViewSlot(
  resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate,
): (props: HistoryLookupToolViewProps) => ReactNode {
  return function ApsisHistoryLookupToolViewSlot(props: HistoryLookupToolViewProps): ReactNode {
    const t = resolveT(props.t)
    const model = useMemo(
      () => buildHistoryLookupRowModel(props.phase, props.block, t),
      [props.phase, props.block, t],
    )

    if (typeof props.useDisclosure === 'function') {
      return (
        <HistoryLookupDisclosureAdapter
          useDisclosure={props.useDisclosure}
          model={model}
          inspect={props.inspect}
          t={t}
        />
      )
    }
    return (
      <HistoryLookupLocalDisclosureAdapter model={model} inspect={props.inspect} t={t} />
    )
  }
}
