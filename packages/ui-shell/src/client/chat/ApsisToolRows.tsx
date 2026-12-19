import { memo, type ReactNode, useId, useMemo, useState } from 'react'
import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../i18n.js'
import styles from './ApsisToolRows.module.css'

export interface GenericToolBlockLike {
  readonly kind?: string
  readonly phase?: 'preparing' | 'start'
  readonly argsRaw?: string
  readonly call?: { readonly argsRaw?: string }
  readonly content?: readonly { readonly type?: string; readonly text?: string }[]
  readonly isError?: boolean
  readonly error?: { readonly name?: string; readonly code?: string }
}

export interface ApsisLocalizedToolViewProps {
  readonly phase: 'preparing' | 'start' | 'result'
  readonly toolName?: string
  readonly block: GenericToolBlockLike
  readonly useDisclosure?: () => { readonly expanded: boolean; readonly toggle: () => void }
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export const LOCALIZED_TOOL_SPECS: Readonly<
  Record<
    string,
    {
      readonly titleKey: ApsisShellLocaleKey
      readonly summaryFields?: readonly string[]
      readonly iconKind: 'memory' | 'web' | 'clock' | 'terminal' | 'plug'
    }
  >
> = {
  memory_search: {
    titleKey: 'chat.tool.memorySearch',
    summaryFields: ['query', 'q'],
    iconKind: 'memory',
  },
  memory_read_origin: {
    titleKey: 'chat.tool.memoryReadOrigin',
    summaryFields: ['itemId', 'origin', 'sessionId'],
    iconKind: 'memory',
  },
  memory_remember: {
    titleKey: 'chat.tool.memoryRemember',
    summaryFields: ['summary', 'text', 'content', 'category'],
    iconKind: 'memory',
  },
  browser: {
    titleKey: 'chat.tool.browser',
    summaryFields: ['url', 'action', 'query'],
    iconKind: 'web',
  },
  trigger_list: {
    titleKey: 'chat.tool.triggerList',
    iconKind: 'clock',
  },
  trigger_create: {
    titleKey: 'chat.tool.triggerCreate',
    summaryFields: ['name', 'title', 'cron', 'schedule'],
    iconKind: 'clock',
  },
  trigger_update: {
    titleKey: 'chat.tool.triggerUpdate',
    summaryFields: ['id', 'name', 'title'],
    iconKind: 'clock',
  },
  trigger_delete: {
    titleKey: 'chat.tool.triggerDelete',
    summaryFields: ['id', 'name'],
    iconKind: 'clock',
  },
  terminal_send: {
    titleKey: 'chat.tool.terminalSend',
    summaryFields: ['input', 'command', 'text'],
    iconKind: 'terminal',
  },
  working_directory: {
    titleKey: 'chat.tool.workingDirectory',
    summaryFields: ['path', 'cwd', 'directory'],
    iconKind: 'terminal',
  },
  plugin_manager: {
    titleKey: 'chat.tool.pluginManager',
    summaryFields: ['action', 'plugin', 'name'],
    iconKind: 'plug',
  },
  plugin_market: {
    titleKey: 'chat.tool.pluginMarket',
    summaryFields: ['query', 'action', 'plugin'],
    iconKind: 'plug',
  },
  load_workspace_dependencies: {
    titleKey: 'chat.tool.loadWorkspaceDeps',
    summaryFields: ['path', 'cwd'],
    iconKind: 'plug',
  },
  list_mcp_resources: {
    titleKey: 'chat.tool.listMcpResources',
    summaryFields: ['server'],
    iconKind: 'plug',
  },
  read_mcp_resource: {
    titleKey: 'chat.tool.readMcpResource',
    summaryFields: ['uri', 'server'],
    iconKind: 'plug',
  },
  exit_plan_mode: {
    titleKey: 'chat.tool.exitPlanMode',
    iconKind: 'terminal',
  },
  create_worktree: {
    titleKey: 'chat.tool.createWorktree',
    summaryFields: ['branch', 'name', 'path'],
    iconKind: 'terminal',
  },
}

export const APSIS_LOCALIZED_TOOL_NAMES = Object.freeze(
  Object.keys(LOCALIZED_TOOL_SPECS),
) as readonly string[]

function renderToolIcon(kind: 'memory' | 'web' | 'clock' | 'terminal' | 'plug'): ReactNode {
  switch (kind) {
    case 'memory':
      return (
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" className={styles.icon} aria-hidden="true">
          <circle cx="8" cy="8" r="5.25" />
          <circle cx="8" cy="8" r="1.4" fill="currentColor" stroke="none" />
        </svg>
      )
    case 'web':
      return (
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" className={styles.icon} aria-hidden="true">
          <circle cx="8" cy="8" r="5.5" />
          <path d="M2.75 8h10.5M8 2.5c1.5 1.5 2.25 3.4 2.25 5.5S9.5 12 8 13.5C6.5 12 5.75 10.1 5.75 8S6.5 4 8 2.5Z" />
        </svg>
      )
    case 'clock':
      return (
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" className={styles.icon} aria-hidden="true">
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 5v3l2 1.25" />
        </svg>
      )
    case 'terminal':
      return (
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={styles.icon} aria-hidden="true">
          <path d="m3.5 5 3 3-3 3M8.25 11h4.25" />
        </svg>
      )
    case 'plug':
      return (
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" className={styles.icon} aria-hidden="true">
          <rect x="3" y="3.5" width="10" height="9" rx="1.75" />
          <path d="M6 7h4M6 9.5h2.5" />
        </svg>
      )
  }
}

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

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Partial JSON while streaming
  }
  return null
}

function extractSummaryHint(
  parsedArgs: Record<string, unknown> | null,
  fields?: readonly string[],
): string | null {
  if (!parsedArgs || !fields) return null
  for (const field of fields) {
    const val = parsedArgs[field]
    if (typeof val === 'string' && val.trim().length > 0) {
      const oneLine = val.replace(/\s+/g, ' ').trim()
      return oneLine.length > 64 ? `${oneLine.slice(0, 61)}…` : oneLine
    }
  }
  return null
}

function formatBlockOutput(block: GenericToolBlockLike): string | null {
  const parts: string[] = []
  if (Array.isArray(block.content)) {
    for (const item of block.content) {
      if (item && typeof item.text === 'string' && item.text.trim()) {
        parts.push(item.text.trim())
      }
    }
  }
  if (parts.length === 0 && block.error) {
    const label = [block.error.name, block.error.code].filter(Boolean).join(': ')
    if (label) parts.push(label)
  }
  const joined = parts.join('\n').trim()
  if (!joined) return null
  return joined.length > 16_000 ? `${joined.slice(0, 16_000)}\n…` : joined
}

export function createApsisLocalizedToolViewSlot(
  toolName: string,
  resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate,
): (props: ApsisLocalizedToolViewProps) => ReactNode {
  const spec = LOCALIZED_TOOL_SPECS[toolName]

  return memo(function ApsisLocalizedToolView(props: ApsisLocalizedToolViewProps): ReactNode {
    const fallbackT = useMemo(() => createShellTranslator(), [])
    const t = resolveT(props.t) ?? fallbackT
    const [localOpen, setLocalOpen] = useState(false)
    const disclosure = props.useDisclosure?.()
    const expanded = disclosure ? disclosure.expanded : localOpen
    const toggle = disclosure ? disclosure.toggle : () => setLocalOpen(v => !v)
    const panelId = useId()

    const done = props.phase === 'result' || typeof props.block.kind === 'string'
    const isError = Boolean(props.block.isError || props.block.error)
    const state = !done ? 'running' : isError ? 'error' : 'ok'
    const rawArgs = done
      ? (props.block.call?.argsRaw ?? props.block.argsRaw ?? '')
      : (props.block.argsRaw ?? '')
    const parsedArgs = useMemo(() => parseJsonRecord(rawArgs), [rawArgs])
    const formattedInput = useMemo(() => {
      if (parsedArgs) return JSON.stringify(parsedArgs, null, 2)
      return rawArgs.trim() || null
    }, [parsedArgs, rawArgs])
    const output = useMemo(() => (done ? formatBlockOutput(props.block) : null), [done, props.block])

    const title = spec ? t(spec.titleKey) : toolName
    const hint = extractSummaryHint(parsedArgs, spec?.summaryFields)
    const summaryText = !done
      ? hint
        ? `${hint} · ${t('chat.tool.running')}`
        : t('chat.tool.running')
      : isError
        ? hint
          ? `${hint} · ${t('chat.tool.error')}`
          : t('chat.tool.error')
        : hint

    const hasBody = Boolean(formattedInput || output)

    return (
      <div
        className={styles.root}
        data-tool={toolName}
        data-apsis-localized-tool="true"
        data-state={state}
        data-open={expanded ? 'true' : 'false'}
      >
        <button
          type="button"
          className={styles.headerBtn}
          aria-expanded={hasBody ? expanded : undefined}
          aria-controls={hasBody && expanded ? panelId : undefined}
          onClick={() => {
            if (hasBody) toggle()
          }}
        >
          {renderToolIcon(spec?.iconKind ?? 'plug')}
          <span className={styles.title}>{title}</span>
          {summaryText ? <span className={styles.summary}>{summaryText}</span> : null}
          {hasBody ? CHEVRON_ICON : null}
        </button>

        {expanded && hasBody ? (
          <div id={panelId} className={styles.body} data-open="true">
            {formattedInput ? (
              <>
                <span className={styles.sectionLabel}>{t('chat.tool.input')}</span>
                <pre className={styles.pre}>{formattedInput}</pre>
              </>
            ) : null}
            {output ? (
              <>
                <span className={styles.sectionLabel}>{t('chat.tool.output')}</span>
                <pre className={styles.pre}>{output}</pre>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  })
}
