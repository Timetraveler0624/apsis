import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react'
import type { HostObservable } from '../../chat/apsis-stores.js'
import { detectDocumentLocale, type ShellTranslate } from '../../i18n.js'
import { AiCreateSplitButton } from '../../shared/AiCreateSplitButton.js'
import { FieldHelpTip } from '../../shared/FieldHelpTip.js'
import { canPickLocalDirectory, pickLocalDirectory } from '../../shared/local-path-picker.js'
import {
  applyNormalizedArgChange,
  computeMcpConfigFingerprint,
  extractMcpCredentialRefsFromDraft,
  findInvalidTemplateToken,
  formatSafeMcpTargetSummary,
  hasMcpCleanupFailure,
  isMcpConflictError,
  isMcpProbeSilentCancellation,
  isValidMcpHttpUrl,
  isValidMcpServerName,
  MCP_CREDENTIAL_REF_PATTERN,
  MCP_DEFAULT_RECONNECT,
  MCP_DEFAULT_STARTUP_TIMEOUT_MS,
  isForbiddenMcpObjectKey,
  MCP_MAX_TIMER_DELAY_MS,
  sanitizeMcpDiagnosticText,
  spliceRawArgPaste,
  type SettingsMcpCredentialStatus,
  type SettingsMcpProbeResult,
  type SettingsMcpSectionAdapter,
  type SettingsMcpServerConfig,
  type SettingsMcpServerDraft,
  type SettingsMcpServerRow,
  type SettingsMcpServerSource,
  type SettingsMcpServerStatus,
  type SettingsMcpTransport,
} from '../mcp-adapter.js'
import { createMcpTranslator, type McpTranslate } from '../mcp-i18n.js'
import type { ApsisSettingsAdapter, SettingsLocaleState } from '../types.js'
import css from './McpServersSection.module.css'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsDisclosure,
  SettingsEmptyState,
  SettingsInput,
  SettingsSectionHeader,
  SettingsSegment,
  SettingsToggle,
  settingsControlsCss,
  useSettingsObservable,
  type SettingsBadgeProps,
} from './SettingsControls.js'

const SEARCH_BAR_THRESHOLD = 6
const MAX_VISIBLE_PROBE_TOOLS = 12
const ACTION_NOTICE_DURATION_MS = 2400

const FALLBACK_LOCALE_SNAPSHOT: SettingsLocaleState = Object.freeze({
  active: 'zh',
  locales: Object.freeze([
    Object.freeze({ id: 'zh', label: '中文' }),
    Object.freeze({ id: 'en', label: 'English' }),
  ]),
})
const NOOP_UNSUB = (): void => {}
const FALLBACK_LOCALE_OBSERVABLE: HostObservable<SettingsLocaleState> = {
  getSnapshot: () => FALLBACK_LOCALE_SNAPSHOT,
  subscribe: () => NOOP_UNSUB,
}

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

function readOwn<V>(record: Readonly<Record<string, V>>, key: string): V | undefined {
  return hasOwn(record, key) ? record[key] : undefined
}

function defineOwn<V>(target: Record<string, V>, key: string, value: V): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}

export function formatCompactMaskedCredential(masked: string): string {
  return masked.replace(/[•*]{5,}/gu, '••••')
}

export interface McpServersSectionProps {
  readonly adapter:
    | (ApsisSettingsAdapter & { readonly mcp?: SettingsMcpSectionAdapter })
    | {
        readonly mcp: SettingsMcpSectionAdapter
        readonly appearance?: { readonly locale: HostObservable<SettingsLocaleState> }
      }
  readonly mcpAdapter?: SettingsMcpSectionAdapter
  readonly t?: ShellTranslate | McpTranslate
  readonly onSaved?: (label?: string) => void
  readonly onClearSaved?: () => void
  readonly onStartSessionInHome?: (options: {
    readonly prompt: string
    readonly agentPreset?: string
  }) => boolean
}

function suggestCredentialRefName(key: string, transport: SettingsMcpTransport): string {
  const trimmed = key.trim()
  if (!trimmed) return ''
  if (transport === 'streamable-http' && trimmed.toLowerCase() === 'authorization') {
    return 'MCP_API_TOKEN'
  }
  if (MCP_CREDENTIAL_REF_PATTERN.test(trimmed)) {
    return trimmed
  }
  const normalized = trimmed
    .replace(/[^A-Za-z0-9_]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .toUpperCase()
  if (!normalized) return ''
  const prefixed = /^[0-9]/u.test(normalized) ? `CRED_${normalized}` : normalized
  return MCP_CREDENTIAL_REF_PATTERN.test(prefixed) ? prefixed : ''
}

// ---------------------------------------------------------------------------
// Status & Source View Resolvers
// ---------------------------------------------------------------------------

interface ResolvedServerStatusView {
  readonly tone: SettingsBadgeProps['tone']
  readonly label: string
  readonly diagnostic: string | null
  readonly diagnosticTone: 'danger' | 'warn'
  readonly cleanupFailed: boolean
}

function resolveServerStatusView(
  status: SettingsMcpServerStatus,
  t: McpTranslate,
): ResolvedServerStatusView {
  switch (status.state) {
    case 'connected': {
      const label =
        status.toolCount <= 0
          ? t('settings.mcp.status.connectedNoTools')
          : status.toolCount === 1
            ? t('settings.mcp.status.connectedOne')
            : t('settings.mcp.status.connected', { count: status.toolCount })
      return {
        tone: 'success',
        label,
        diagnostic: null,
        diagnosticTone: 'danger',
        cleanupFailed: false,
      }
    }
    case 'connecting':
      return {
        tone: 'warm',
        label:
          status.attempt > 0
            ? t('settings.mcp.status.connectingRetry', { attempt: status.attempt + 1 })
            : t('settings.mcp.status.connecting'),
        diagnostic: null,
        diagnosticTone: 'warn',
        cleanupFailed: false,
      }
    case 'reconnecting':
      return {
        tone: 'warm',
        label: t('settings.mcp.status.reconnecting', {
          attempt: status.attempt,
          max: status.maxAttempts,
        }),
        diagnostic: status.lastError ? sanitizeMcpDiagnosticText(status.lastError) : null,
        diagnosticTone: 'warn',
        cleanupFailed: false,
      }
    case 'waiting-credentials':
      return {
        tone: 'warn',
        label: t('settings.mcp.status.waitingCredentials'),
        diagnostic: status.lastError ? sanitizeMcpDiagnosticText(status.lastError) : null,
        diagnosticTone: 'warn',
        cleanupFailed: false,
      }
    case 'disabled':
      return {
        tone: 'neutral',
        label: t('settings.mcp.status.disabled'),
        diagnostic: null,
        diagnosticTone: 'danger',
        cleanupFailed: false,
      }
    case 'closed': {
      const cleanupFailed = !status.result.closeConfirmed || status.result.cleanupError !== undefined
      const safeCleanup = status.result.cleanupError
        ? sanitizeMcpDiagnosticText(status.result.cleanupError)
        : undefined
      return {
        tone: cleanupFailed ? 'danger' : 'neutral',
        label: cleanupFailed
          ? t('settings.mcp.status.failedCleanup')
          : t('settings.mcp.status.closed'),
        diagnostic: cleanupFailed
          ? safeCleanup
            ? `${t('settings.mcp.cleanupRestartHint')} (${safeCleanup})`
            : t('settings.mcp.cleanupRestartHint')
          : null,
        diagnosticTone: 'danger',
        cleanupFailed,
      }
    }
    case 'failed': {
      if (status.reason === 'cleanup') {
        const extra = status.result.cleanupError
          ? sanitizeMcpDiagnosticText(status.result.cleanupError)
          : undefined
        return {
          tone: 'danger',
          label: t('settings.mcp.status.failedCleanup'),
          diagnostic: extra
            ? `${t('settings.mcp.cleanupRestartHint')} (${extra})`
            : t('settings.mcp.cleanupRestartHint'),
          diagnosticTone: 'danger',
          cleanupFailed: true,
        }
      }
      if (status.reason === 'unclosed-generation') {
        const safeLastError = status.lastError
          ? sanitizeMcpDiagnosticText(status.lastError)
          : undefined
        return {
          tone: 'danger',
          label: t('settings.mcp.status.failedCleanup'),
          diagnostic: safeLastError
            ? `${t('settings.mcp.cleanupRestartHint')} (${safeLastError})`
            : t('settings.mcp.cleanupRestartHint'),
          diagnosticTone: 'danger',
          cleanupFailed: true,
        }
      }
      if (status.reason === 'load') {
        return {
          tone: 'danger',
          label: t('settings.mcp.status.failedLoad'),
          diagnostic: status.lastError ? sanitizeMcpDiagnosticText(status.lastError) : null,
          diagnosticTone: 'danger',
          cleanupFailed: false,
        }
      }
      if (status.reason === 'gave-up') {
        return {
          tone: 'danger',
          label: t('settings.mcp.status.failedGaveUp'),
          diagnostic: status.lastError ? sanitizeMcpDiagnosticText(status.lastError) : null,
          diagnosticTone: 'danger',
          cleanupFailed: false,
        }
      }
      return {
        tone: 'danger',
        label: t('settings.mcp.status.failedReconnectDisabled'),
        diagnostic: status.lastError ? sanitizeMcpDiagnosticText(status.lastError) : null,
        diagnosticTone: 'danger',
        cleanupFailed: false,
      }
    }
  }
}

function resolveSourceBadgeLabel(source: SettingsMcpServerSource, t: McpTranslate): string | null {
  switch (source) {
    case 'plugin':
      return t('settings.mcp.source.plugin')
    case 'base':
      return t('settings.mcp.source.base')
    case 'override':
      return t('settings.mcp.source.override')
    case 'cleanup-orphaned':
      return t('settings.mcp.source.orphaned')
    default:
      return null
  }
}

// ---------------------------------------------------------------------------
// Key-Value Pair, Lossless Arg List (LF/CRLF + Paste) & Draft Snapshots
// ---------------------------------------------------------------------------

interface KeyValuePairDraft {
  readonly id: number
  readonly key: string
  readonly value: string
}

interface ArgItemDraft {
  readonly id: number
  /** Exact raw argument string preserving mixed `\r\n` and `\n` segments losslessly (P2-03). */
  readonly rawValue: string
  readonly multiline: boolean
}

function recordToPairs(
  record: Readonly<Record<string, string>> | undefined,
  nextIdRef: { current: number },
): KeyValuePairDraft[] {
  if (!record) return []
  return Object.keys(record).map(key => ({
    id: ++nextIdRef.current,
    key,
    value: record[key] ?? '',
  }))
}

function argsToItems(
  args: readonly string[] | undefined,
  nextIdRef: { current: number },
): ArgItemDraft[] {
  if (!args || args.length === 0) return []
  return args.map(rawValue => ({
    id: ++nextIdRef.current,
    rawValue,
    multiline: /[\r\n]/u.test(rawValue),
  }))
}

function parseOptionalPositiveInt(
  raw: string,
  max: number,
): { readonly ok: true; readonly value: number | undefined } | { readonly ok: false } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: undefined }
  if (!/^\d+$/u.test(trimmed)) return { ok: false }
  const num = Number(trimmed)
  if (!Number.isSafeInteger(num) || num < 1 || num > max) return { ok: false }
  return { ok: true, value: num }
}

// ---------------------------------------------------------------------------
// Inline Probe Result Strip
// ---------------------------------------------------------------------------

interface ProbeResultStripProps {
  readonly serverName: string
  readonly probe: SettingsMcpProbeResult
  readonly onDismiss?: () => void
  readonly t: McpTranslate
}

function ProbeResultStrip({
  serverName,
  probe,
  onDismiss,
  t,
}: ProbeResultStripProps): ReactNode {
  const hasCleanupWarn = !probe.closeConfirmed || probe.cleanupError !== undefined
  const visibleTools = probe.ok ? probe.toolNames.slice(0, MAX_VISIBLE_PROBE_TOOLS) : []
  const hiddenCount = probe.ok ? Math.max(0, probe.toolNames.length - visibleTools.length) : 0

  return (
    <div
      className={cx(css.probeStrip, probe.ok ? css.probeStripOk : css.probeStripFail)}
      role={probe.ok ? 'status' : 'alert'}
      data-testid={`settings-mcp-probe-result-${serverName}`}
    >
      <div className={css.probeHead}>
        <div className={css.probeSummary}>
          {probe.ok ? (
            <>
              <span className={css.probeTitleOk}>
                {t('settings.mcp.probe.okTitle', { ms: probe.durationMs })}
              </span>
              {probe.serverInfo && (
                <span className={css.probeMonoMeta}>
                  {`${sanitizeMcpDiagnosticText(probe.serverInfo.name)} ${sanitizeMcpDiagnosticText(probe.serverInfo.version)}`.trim()}
                </span>
              )}
              <span className={css.probeMeta}>
                {probe.toolNames.length === 0
                  ? t('settings.mcp.probe.noTools')
                  : probe.truncated
                    ? t('settings.mcp.probe.toolsCountTruncated', { count: probe.toolNames.length })
                    : t('settings.mcp.probe.toolsCount', { count: probe.toolNames.length })}
              </span>
            </>
          ) : (
            <span className={css.probeTitleFail}>
              {t('settings.mcp.probe.failedTitle', {
                stage:
                  probe.stage === 'list'
                    ? t('settings.mcp.probe.stage.list')
                    : t('settings.mcp.probe.stage.connect'),
                ms: probe.durationMs,
              })}
            </span>
          )}
        </div>
        {onDismiss && (
          <SettingsButton
            size="sm"
            variant="ghost"
            data-testid={`settings-mcp-probe-dismiss-${serverName}`}
            onClick={onDismiss}
          >
            {t('settings.mcp.probe.dismiss')}
          </SettingsButton>
        )}
      </div>

      {!probe.ok && (
        <div className={css.probeErrorMsg}>{sanitizeMcpDiagnosticText(probe.message)}</div>
      )}

      {probe.ok && visibleTools.length > 0 && (
        <div className={css.probeToolChips}>
          {visibleTools.map((toolName, idx) => {
            const safeTool = sanitizeMcpDiagnosticText(toolName)
            return (
              <span key={`${String(idx)}-${safeTool}`} className={css.probeToolChip}>
                {safeTool}
              </span>
            )
          })}
          {hiddenCount > 0 && (
            <span className={css.probeToolChip}>
              {t('settings.mcp.probe.moreTools', { count: hiddenCount })}
            </span>
          )}
        </div>
      )}

      {hasCleanupWarn && (
        <div className={css.probeCleanupWarn}>
          {probe.cleanupError
            ? `${t('settings.mcp.probe.cleanupWarn')} (${sanitizeMcpDiagnosticText(probe.cleanupError)})`
            : t('settings.mcp.probe.cleanupWarn')}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Inline Credential Assistant Strip (P1-01, P1-02, #2, #3, #10)
// ---------------------------------------------------------------------------

interface CredentialAssistantStripProps {
  readonly refs: readonly string[]
  readonly credentials: Readonly<Record<string, SettingsMcpCredentialStatus>>
  readonly busyCredentialRefs?: readonly string[]
  readonly disabled: boolean
  readonly onRetryDescribe?: (ref: string) => void
  readonly onSetCredential: (ref: string, value: string) => Promise<void>
  readonly onUnsetCredential: (ref: string) => Promise<void>
  readonly suppressLocalSuccessNotice?: boolean
  readonly t: McpTranslate
}

function readLiveCredCapabilities(
  credentials: Readonly<Record<string, SettingsMcpCredentialStatus>>,
  ref: string,
) {
  const info = readOwn(credentials, ref)
  const loadStatus = info?.status ?? 'loading'
  const isReady = loadStatus === 'ready'
  const configured = isReady && Boolean(info?.configured)
  const writable = isReady && Boolean(info?.writable)
  const canClear = configured && writable && (!info?.source || info.source === 'file')
  return { info, loadStatus, isReady, configured, writable, canClear }
}

function CredentialAssistantStrip({
  refs,
  credentials,
  busyCredentialRefs = [],
  disabled,
  onRetryDescribe,
  onSetCredential,
  onUnsetCredential,
  suppressLocalSuccessNotice = false,
  t,
}: CredentialAssistantStripProps): ReactNode {
  const [draftValues, setDraftValues] = useState<ReadonlyMap<string, string>>(() => new Map())
  // Per-ref concurrent write lock combining shared adapter `busyCredentialRefs` + local sync guard (P1-02).
  const [busyRefs, setBusyRefs] = useState<ReadonlySet<string>>(() => new Set())
  const inFlightWritesRef = useRef<Set<string>>(new Set())
  const [pendingConfirm, setPendingConfirm] = useState<{
    readonly ref: string
    readonly action: 'overwrite' | 'clear'
  } | null>(null)
  const [credFeedback, setCredFeedback] = useState<{
    readonly tone: 'success' | 'danger'
    readonly text: string
  } | null>(null)
  const [credErrors, setCredErrors] = useState<Readonly<Record<string, string>>>(() =>
    Object.create(null) as Record<string, string>,
  )

  const credentialsRef = useRef(credentials)
  credentialsRef.current = credentials
  const busyCredentialRefsRef = useRef(busyCredentialRefs)
  busyCredentialRefsRef.current = busyCredentialRefs

  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)

  const clearFeedbackTimer = (): void => {
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current)
      feedbackTimerRef.current = null
    }
  }

  const clearCredError = (ref: string): void => {
    setCredErrors(prev => {
      if (!hasOwn(prev, ref)) return prev
      const next = Object.create(null) as Record<string, string>
      for (const k of Object.keys(prev)) {
        if (k !== ref) defineOwn(next, k, prev[k]!)
      }
      return next
    })
  }

  const setCredError = (ref: string, message: string): void => {
    setCredErrors(prev => {
      if (readOwn(prev, ref) === message) return prev
      const next = Object.create(null) as Record<string, string>
      for (const k of Object.keys(prev)) {
        defineOwn(next, k, prev[k]!)
      }
      defineOwn(next, ref, message)
      return next
    })
  }

  const showCredSuccessFeedback = (text: string): void => {
    clearFeedbackTimer()
    if (suppressLocalSuccessNotice) {
      setCredFeedback(prev => (prev?.tone === 'success' ? null : prev))
      return
    }
    setCredFeedback({ tone: 'success', text })
    feedbackTimerRef.current = setTimeout(() => {
      feedbackTimerRef.current = null
      if (mountedRef.current) {
        setCredFeedback(prev => (prev?.tone === 'success' ? null : prev))
      }
    }, ACTION_NOTICE_DURATION_MS)
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearFeedbackTimer()
    }
  }, [])

  // Auto-revoke any open overwrite/clear confirm if that ref's live status/capabilities/busy change (P1-01, P1-02).
  useEffect(() => {
    if (!pendingConfirm) return
    const cap = readLiveCredCapabilities(credentials, pendingConfirm.ref)
    const adapterBusy = busyCredentialRefs.includes(pendingConfirm.ref)
    if (adapterBusy) {
      setPendingConfirm(null)
    } else if (
      pendingConfirm.action === 'overwrite' &&
      !(cap.isReady && cap.configured && cap.writable)
    ) {
      setPendingConfirm(null)
    } else if (pendingConfirm.action === 'clear' && !cap.canClear) {
      setPendingConfirm(null)
    }
  }, [pendingConfirm, credentials, busyCredentialRefs])

  if (refs.length === 0) return null

  const isRefWriteLocked = (ref: string): boolean =>
    inFlightWritesRef.current.has(ref) || busyCredentialRefsRef.current.includes(ref)

  const acquireRefLock = (ref: string): boolean => {
    if (isRefWriteLocked(ref)) return false
    inFlightWritesRef.current.add(ref)
    setBusyRefs(prev => {
      const next = new Set(prev)
      next.add(ref)
      return next
    })
    return true
  }

  const releaseRefLock = (ref: string): void => {
    inFlightWritesRef.current.delete(ref)
    if (mountedRef.current) {
      setBusyRefs(prev => {
        if (!prev.has(ref)) return prev
        const next = new Set(prev)
        next.delete(ref)
        return next
      })
    }
  }

  const executeStore = async (ref: string, mode: 'create' | 'overwrite'): Promise<void> => {
    const val = draftValues.get(ref) ?? ''
    if (!val.trim()) return

    // Re-validate live credential status & capabilities right at write time (P1-01, P1-02).
    if (isRefWriteLocked(ref)) return
    const live = readLiveCredCapabilities(credentialsRef.current, ref)
    if (!live.isReady || !live.writable) {
      setPendingConfirm(prev => (prev?.ref === ref ? null : prev))
      return
    }
    if (mode === 'create' && live.configured) {
      // Became configured concurrently -> require explicit overwrite confirmation instead of writing!
      setPendingConfirm({ ref, action: 'overwrite' })
      return
    }
    if (mode === 'overwrite' && !live.configured) {
      setPendingConfirm(prev => (prev?.ref === ref ? null : prev))
      return
    }

    if (!acquireRefLock(ref)) return
    setPendingConfirm(prev => (prev?.ref === ref ? null : prev))
    clearFeedbackTimer()
    clearCredError(ref)
    setCredFeedback(prev => (prev?.tone === 'success' ? null : prev))
    try {
      await onSetCredential(ref, val)
      if (!mountedRef.current) return
      clearCredError(ref)
      setDraftValues(prev => {
        const next = new Map(prev)
        next.delete(ref)
        return next
      })
      showCredSuccessFeedback(t('settings.mcp.credentials.savedNotice', { ref }))
    } catch (err) {
      if (mountedRef.current) {
        setCredError(
          ref,
          `${t('settings.common.errorPrefix')}: ${sanitizeMcpDiagnosticText(err instanceof Error ? err.message : String(err))}`,
        )
      }
    } finally {
      releaseRefLock(ref)
    }
  }

  const executeClear = async (ref: string): Promise<void> => {
    // Re-validate live capabilities & shared write lock right inside confirm handler (P1-01, P1-02).
    if (isRefWriteLocked(ref)) return
    const live = readLiveCredCapabilities(credentialsRef.current, ref)
    if (!live.canClear) {
      setPendingConfirm(prev => (prev?.ref === ref ? null : prev))
      return
    }
    if (!acquireRefLock(ref)) return
    setPendingConfirm(prev => (prev?.ref === ref ? null : prev))
    clearFeedbackTimer()
    clearCredError(ref)
    setCredFeedback(prev => (prev?.tone === 'success' ? null : prev))
    try {
      await onUnsetCredential(ref)
      if (!mountedRef.current) return
      clearCredError(ref)
      showCredSuccessFeedback(t('settings.mcp.credentials.clearedNotice', { ref }))
    } catch (err) {
      if (mountedRef.current) {
        setCredError(
          ref,
          `${t('settings.common.errorPrefix')}: ${sanitizeMcpDiagnosticText(err instanceof Error ? err.message : String(err))}`,
        )
      }
    } finally {
      releaseRefLock(ref)
    }
  }

  return (
    <div className={css.credStrip} data-testid="settings-mcp-credentials-strip">
      <div className={css.credTitle}>{t('settings.mcp.credentials.title')}</div>
      <div className={css.credList}>
        {refs.map(ref => {
          const { info, loadStatus, isReady, configured, writable, canClear } =
            readLiveCredCapabilities(credentials, ref)
          const value = draftValues.get(ref) ?? ''
          const isBusy = busyRefs.has(ref) || busyCredentialRefs.includes(ref)
          const isConfirmingHere = pendingConfirm?.ref === ref

          return (
            <div key={ref} className={css.credRow} data-testid={`settings-mcp-cred-row-${ref}`}>
              <div className={css.credRowMain}>
                <div className={css.credMeta}>
                  <span className={css.credRef}>{ref}</span>
                  {loadStatus === 'loading' || isBusy ? (
                    <SettingsBadge tone="neutral" dot>
                      {t('settings.mcp.credentials.checking')}
                    </SettingsBadge>
                  ) : loadStatus === 'error' ? (
                    <SettingsBadge tone="danger" dot>
                      {t('settings.mcp.credentials.loadFailed')}
                    </SettingsBadge>
                  ) : configured ? (
                    <SettingsBadge tone="success" dot>
                      {info?.masked
                        ? `${t('settings.mcp.credentials.configured')} · ${formatCompactMaskedCredential(info.masked)}`
                        : t('settings.mcp.credentials.configured')}
                    </SettingsBadge>
                  ) : (
                    <SettingsBadge tone="warn" dot>
                      {t('settings.mcp.credentials.missing')}
                    </SettingsBadge>
                  )}
                </div>

                {loadStatus === 'error' ? (
                  onRetryDescribe && (
                    <SettingsButton
                      size="sm"
                      disabled={disabled || isBusy}
                      data-testid={`settings-mcp-cred-retry-${ref}`}
                      onClick={() => onRetryDescribe(ref)}
                    >
                      {t('settings.mcp.credentials.retryCheck')}
                    </SettingsButton>
                  )
                ) : !isReady ? null : writable ? (
                  <div className={css.credControls}>
                    <SettingsInput
                      type="password"
                      mono
                      className={css.credInput}
                      disabled={disabled || isBusy}
                      placeholder={t('settings.mcp.credentials.inputPlaceholder')}
                      aria-label={ref}
                      data-testid={`settings-mcp-cred-input-${ref}`}
                      value={value}
                      onChange={e => {
                        const nextVal = e.target.value
                        setDraftValues(prev => {
                          const next = new Map(prev)
                          next.set(ref, nextVal)
                          return next
                        })
                      }}
                    />
                    <SettingsButton
                      size="sm"
                      disabled={disabled || isBusy || !value.trim()}
                      data-testid={`settings-mcp-cred-save-${ref}`}
                      onClick={() => {
                        const live = readLiveCredCapabilities(credentialsRef.current, ref)
                        if (!live.isReady || !live.writable || isRefWriteLocked(ref)) {
                          return
                        }
                        if (live.configured) {
                          setPendingConfirm({ ref, action: 'overwrite' })
                        } else {
                          void executeStore(ref, 'create')
                        }
                      }}
                    >
                      {configured
                        ? t('settings.mcp.credentials.update')
                        : t('settings.mcp.credentials.set')}
                    </SettingsButton>
                    {canClear && (
                      <SettingsButton
                        size="sm"
                        variant="default"
                        disabled={disabled || isBusy}
                        data-testid={`settings-mcp-cred-clear-${ref}`}
                        onClick={() => {
                          const live = readLiveCredCapabilities(credentialsRef.current, ref)
                          if (!live.canClear || isRefWriteLocked(ref)) return
                          setPendingConfirm({ ref, action: 'clear' })
                        }}
                      >
                        {t('settings.mcp.credentials.clear')}
                      </SettingsButton>
                    )}
                  </div>
                ) : (
                  <span className={css.readonlyNote}>
                    {t('settings.mcp.credentials.readOnly')}
                  </span>
                )}
              </div>

              {loadStatus === 'error' && (
                <div
                  className={css.credErrorDetail}
                  data-testid={`settings-mcp-cred-error-${ref}`}
                >
                  {t('settings.mcp.credentials.loadErrorDetail', {
                    error: info?.error
                      ? sanitizeMcpDiagnosticText(info.error)
                      : t('settings.common.errorPrefix'),
                  })}
                </div>
              )}

              {isConfirmingHere && pendingConfirm && (
                <div
                  className={cx(
                    css.credConfirm,
                    pendingConfirm.action === 'clear' && css.credConfirmDanger,
                  )}
                  role="alert"
                  data-testid={`settings-mcp-cred-confirm-${pendingConfirm.action}-${ref}`}
                >
                  <span className={css.credConfirmText}>
                    {pendingConfirm.action === 'overwrite'
                      ? t('settings.mcp.credentials.confirmOverwrite', { ref })
                      : t('settings.mcp.credentials.confirmClear', { ref })}
                  </span>
                  <div className={css.footerGroup}>
                    <SettingsButton
                      size="sm"
                      variant={pendingConfirm.action === 'clear' ? 'danger' : 'primary'}
                      disabled={
                        disabled ||
                        isBusy ||
                        (pendingConfirm.action === 'overwrite' && !value.trim())
                      }
                      data-testid={`settings-mcp-cred-confirm-yes-${ref}`}
                      onClick={() => {
                        if (pendingConfirm.action === 'overwrite') {
                          void executeStore(ref, 'overwrite')
                        } else {
                          void executeClear(ref)
                        }
                      }}
                    >
                      {t('settings.mcp.confirmYes')}
                    </SettingsButton>
                    <SettingsButton
                      size="sm"
                      variant="ghost"
                      disabled={disabled || isBusy}
                      data-testid={`settings-mcp-cred-confirm-cancel-${ref}`}
                      onClick={() => setPendingConfirm(null)}
                    >
                      {t('settings.common.cancel')}
                    </SettingsButton>
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>
      {Object.keys(credErrors)
        .filter(errRef => refs.includes(errRef))
        .map(errRef => (
          <SettingsBanner key={errRef} tone="danger">
            {`${errRef} · ${readOwn(credErrors, errRef)}`}
          </SettingsBanner>
        ))}
      {credFeedback && credFeedback.tone === 'success' && (
        <div className={css.transientNotice} role="status" aria-live="polite">
          <span className={css.transientNoticeDot} aria-hidden="true" />
          <span>{credFeedback.text}</span>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Shared Add / Edit MCP Server Form
// ---------------------------------------------------------------------------

interface DangerConfirmSnapshot {
  readonly name: string
  readonly fingerprint: string
  readonly revision: number | undefined
  readonly mode: 'remove' | 'reset'
}

interface McpServerFormProps {
  readonly mode: 'create' | 'edit'
  readonly initialName?: string
  readonly initialTransport?: SettingsMcpTransport
  readonly initialConfig?: SettingsMcpServerConfig
  readonly onDraftVersionChange?: (version: number) => void
  readonly existingNames: readonly string[]
  readonly removable?: boolean
  readonly resettable?: boolean
  readonly readOnly: boolean
  readonly remoteChanged?: boolean
  readonly remotelyDeleted?: boolean
  readonly replacementExists?: boolean
  readonly onReloadLatest?: () => void
  readonly onDiscardDetached?: () => void
  readonly onSaveDetachedAsNew?: (name: string, draft: SettingsMcpServerDraft) => Promise<void>
  readonly onRetryRefresh?: () => Promise<boolean>
  readonly adapterReady?: boolean
  readonly refreshSuccessSeq?: number
  readonly liveEnabled?: boolean
  readonly rowBusy?: boolean
  readonly liveFingerprint?: string
  readonly startRevision?: number
  readonly latestRevision?: number
  readonly credentials: Readonly<Record<string, SettingsMcpCredentialStatus>>
  readonly busyCredentialRefs?: readonly string[]
  readonly onDescribeCredentials?: (refs: readonly string[]) => Promise<void>
  readonly onSetCredential: (ref: string, value: string) => Promise<void>
  readonly onUnsetCredential: (ref: string) => Promise<void>
  readonly suppressLocalSuccessNotice?: boolean
  readonly onSubmit: (
    name: string,
    draft: SettingsMcpServerDraft,
    expectedRevision?: number,
    submitDraftVersion?: number,
  ) => Promise<void>
  readonly onRemoveOrReset?: (expectedRevision?: number) => Promise<void>
  readonly onCancel: () => void
  readonly t: McpTranslate
}

function McpServerForm({
  mode,
  initialName = '',
  initialTransport = 'stdio',
  initialConfig,
  onDraftVersionChange,
  existingNames,
  removable = false,
  resettable = false,
  readOnly,
  remoteChanged = false,
  remotelyDeleted = false,
  replacementExists = false,
  onReloadLatest,
  onDiscardDetached,
  onSaveDetachedAsNew,
  onRetryRefresh,
  adapterReady = true,
  refreshSuccessSeq,
  liveEnabled,
  rowBusy = false,
  liveFingerprint = 'none',
  startRevision,
  latestRevision,
  credentials,
  busyCredentialRefs = [],
  onDescribeCredentials,
  onSetCredential,
  onUnsetCredential,
  suppressLocalSuccessNotice = false,
  onSubmit,
  onRemoveOrReset,
  onCancel,
  t,
}: McpServerFormProps): ReactNode {
  const pairIdRef = useRef(1000)
  const argIdRef = useRef(1000)
  const argEditHintsRef = useRef<
    Map<number, { readonly start: number; readonly end: number; readonly inputType?: string }>
  >(new Map())
  const onDraftVersionChangeRef = useRef(onDraftVersionChange)
  onDraftVersionChangeRef.current = onDraftVersionChange
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const [name, setName] = useState(initialName)
  const [transport, setTransport] = useState<SettingsMcpTransport>(
    initialConfig?.transport ?? initialTransport,
  )
  const [command, setCommand] = useState(initialConfig?.command ?? '')
  const [argItems, setArgItems] = useState<ArgItemDraft[]>(() =>
    argsToItems(initialConfig?.args, argIdRef),
  )
  const [envPairs, setEnvPairs] = useState<KeyValuePairDraft[]>(() =>
    recordToPairs(initialConfig?.env, pairIdRef),
  )
  const [cwd, setCwd] = useState(initialConfig?.cwd ?? '')
  const [url, setUrl] = useState(initialConfig?.url ?? '')
  const [headerPairs, setHeaderPairs] = useState<KeyValuePairDraft[]>(() =>
    recordToPairs(initialConfig?.headers, pairIdRef),
  )
  const [createEnabled, setCreateEnabled] = useState(initialConfig?.enabled ?? true)

  const [startupTimeoutText, setStartupTimeoutText] = useState(
    String(initialConfig?.startupTimeoutMs ?? MCP_DEFAULT_STARTUP_TIMEOUT_MS),
  )
  const [toolCallTimeoutText, setToolCallTimeoutText] = useState(
    initialConfig?.toolCallTimeoutMs !== undefined
      ? String(initialConfig.toolCallTimeoutMs)
      : '',
  )
  const [closeTimeoutText, setCloseTimeoutText] = useState(
    initialConfig?.closeTimeoutMs !== undefined ? String(initialConfig.closeTimeoutMs) : '',
  )

  const initialReconnect = initialConfig?.reconnect ?? MCP_DEFAULT_RECONNECT
  const [reconnectEnabled, setReconnectEnabled] = useState(initialReconnect.enabled)
  const [reconnectInitialText, setReconnectInitialText] = useState(
    String(initialReconnect.initialDelayMs),
  )
  const [reconnectMaxText, setReconnectMaxText] = useState(String(initialReconnect.maxDelayMs))
  const [reconnectAttemptsText, setReconnectAttemptsText] = useState(
    String(initialReconnect.maxAttempts),
  )

  const [pickingDir, setPickingDir] = useState(false)
  const [saving, setSaving] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [retryingRefresh, setRetryingRefresh] = useState(false)
  const [dangerConfirm, setDangerConfirm] = useState<DangerConfirmSnapshot | null>(null)
  const credPickerBaseId = useId()
  const credPickerInputRef = useRef<HTMLInputElement | null>(null)
  const credPickerTriggerRefs = useRef<Map<number, HTMLButtonElement | null>>(new Map())
  const [useLatestRevisionOnRetry, setUseLatestRevisionOnRetry] = useState(false)
  const [conflictRefreshFailed, setConflictRefreshFailed] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [credPickerPairId, setCredPickerPairId] = useState<number | null>(null)
  const [credPickerName, setCredPickerName] = useState('')
  const [credPickerError, setCredPickerError] = useState<string | null>(null)

  const conflictFailedMarkerRef = useRef<{
    readonly revision: number | undefined
    readonly refreshSuccessSeq: number | undefined
    sawNotReady: boolean
  } | null>(null)

  // Track monotonic draftVersion across all editable fields so late saves never discard newer edits (P2-01).
  const draftContentKey = useMemo(
    () =>
      JSON.stringify([
        name,
        transport,
        command,
        argItems.map(i => i.rawValue),
        envPairs.map(p => [p.key, p.value]),
        cwd,
        url,
        headerPairs.map(p => [p.key, p.value]),
        createEnabled,
        startupTimeoutText,
        toolCallTimeoutText,
        closeTimeoutText,
        reconnectEnabled,
        reconnectInitialText,
        reconnectMaxText,
        reconnectAttemptsText,
      ]),
    [
      name,
      transport,
      command,
      argItems,
      envPairs,
      cwd,
      url,
      headerPairs,
      createEnabled,
      startupTimeoutText,
      toolCallTimeoutText,
      closeTimeoutText,
      reconnectEnabled,
      reconnectInitialText,
      reconnectMaxText,
      reconnectAttemptsText,
    ],
  )
  const prevDraftContentKeyRef = useRef(draftContentKey)
  const draftVersionRef = useRef(0)
  if (prevDraftContentKeyRef.current !== draftContentKey) {
    prevDraftContentKeyRef.current = draftContentKey
    draftVersionRef.current += 1
    onDraftVersionChangeRef.current?.(draftVersionRef.current)
  }

  // Auto-clear `conflictRefreshFailed` whenever a fresh valid revision/refresh lands cleanly (P2-04).
  useEffect(() => {
    if (!conflictRefreshFailed) return
    const marker = conflictFailedMarkerRef.current
    if (!marker) return
    if (!adapterReady) {
      marker.sawNotReady = true
      return
    }
    const revisionMoved = latestRevision !== marker.revision
    const refreshRecovered =
      refreshSuccessSeq !== undefined && refreshSuccessSeq !== marker.refreshSuccessSeq
    if (revisionMoved || refreshRecovered || marker.sawNotReady) {
      conflictFailedMarkerRef.current = null
      setConflictRefreshFailed(false)
      setUseLatestRevisionOnRetry(true)
      setFormError(t('settings.mcp.form.conflictSaveError'))
    }
  }, [conflictRefreshFailed, adapterReady, latestRevision, refreshSuccessSeq, t])

  // Auto-revoke Delete/Reset confirmation whenever row config, revision, or capabilities change (P1-03).
  useEffect(() => {
    if (!dangerConfirm) return
    const capabilityStillValid =
      dangerConfirm.mode === 'remove' ? removable : resettable
    if (
      !capabilityStillValid ||
      dangerConfirm.fingerprint !== liveFingerprint ||
      dangerConfirm.revision !== latestRevision
    ) {
      setDangerConfirm(null)
    }
  }, [dangerConfirm, liveFingerprint, latestRevision, removable, resettable])

  const canPickDir = canPickLocalDirectory()
  const nameId = useId()
  const commandId = useId()
  const urlId = useId()
  const cwdId = useId()
  const startupId = useId()
  const toolCallId = useId()
  const closeId = useId()
  const reconnectEnabledId = useId()
  const reconnectInitialId = useId()
  const reconnectMaxId = useId()
  const reconnectAttemptsId = useId()
  const enabledCreateId = useId()

  const referencedCredentials = useMemo(() => {
    const envObj: Record<string, string> = Object.create(null) as Record<string, string>
    for (const pair of envPairs) {
      if (pair.value) defineOwn(envObj, pair.key || String(pair.id), pair.value)
    }
    const headerObj: Record<string, string> = Object.create(null) as Record<string, string>
    for (const pair of headerPairs) {
      if (pair.value) defineOwn(headerObj, pair.key || String(pair.id), pair.value)
    }
    return extractMcpCredentialRefsFromDraft({
      transport,
      command,
      args: argItems.map(item => item.rawValue),
      env: envObj,
      cwd,
      url,
      headers: headerObj,
    })
  }, [transport, command, argItems, envPairs, cwd, url, headerPairs])

  const inFlightRefsRef = useRef(new Set<string>())
  useEffect(() => {
    if (!onDescribeCredentials || referencedCredentials.length === 0) return
    const missing = referencedCredentials.filter(
      ref => !hasOwn(credentials, ref) && !inFlightRefsRef.current.has(ref),
    )
    if (missing.length === 0) return
    for (const ref of missing) inFlightRefsRef.current.add(ref)
    void onDescribeCredentials(missing)
      .catch(() => {
        // Reflected in per-ref error status on adapter state.
      })
      .finally(() => {
        for (const ref of missing) inFlightRefsRef.current.delete(ref)
      })
  }, [referencedCredentials, credentials, onDescribeCredentials])

  const handleRetryDescribeCredential = (ref: string): void => {
    if (!onDescribeCredentials || inFlightRefsRef.current.has(ref)) return
    inFlightRefsRef.current.add(ref)
    void onDescribeCredentials([ref])
      .catch(() => {
        // Reflected in per-ref error status on adapter state.
      })
      .finally(() => {
        inFlightRefsRef.current.delete(ref)
      })
  }

  const buildValidatedPairs = (
    pairs: readonly KeyValuePairDraft[],
  ):
    | { readonly ok: true; readonly record: Record<string, string> }
    | { readonly ok: false; readonly error: string } => {
    const record: Record<string, string> = {}
    const seenKeys = new Set<string>()
    for (const pair of pairs) {
      const k = pair.key.trim()
      const v = pair.value
      if (!k && !v.trim()) continue
      if (!k) {
        return { ok: false, error: t('settings.mcp.error.emptyKeyWithValue') }
      }
      if (isForbiddenMcpObjectKey(k)) {
        return { ok: false, error: t('settings.mcp.error.reservedKey', { key: k }) }
      }
      if (seenKeys.has(k)) {
        return { ok: false, error: t('settings.mcp.error.duplicateKey', { key: k }) }
      }
      const badToken = findInvalidTemplateToken(v)
      if (badToken !== null) {
        return { ok: false, error: t('settings.mcp.error.invalidTemplate', { token: badToken }) }
      }
      seenKeys.add(k)
      defineOwn(record, k, v)
    }
    return { ok: true, record }
  }

  const buildValidatedDraft = (
    checkDuplicateName: boolean,
  ):
    | { readonly ok: true; readonly targetName: string; readonly draft: SettingsMcpServerDraft }
    | { readonly ok: false; readonly error: string } => {
    const targetName = mode === 'create' ? name.trim() : initialName
    if (checkDuplicateName) {
      if (isForbiddenMcpObjectKey(targetName)) {
        return { ok: false, error: t('settings.mcp.error.reservedName', { name: targetName }) }
      }
      if (!isValidMcpServerName(targetName)) {
        return { ok: false, error: t('settings.mcp.error.invalidName') }
      }
      if (existingNames.includes(targetName)) {
        return { ok: false, error: t('settings.mcp.error.duplicateName', { name: targetName }) }
      }
    }

    const startupParsed = parseOptionalPositiveInt(startupTimeoutText, MCP_MAX_TIMER_DELAY_MS)
    if (!startupParsed.ok || startupParsed.value === undefined) {
      return { ok: false, error: t('settings.mcp.error.invalidTimeout') }
    }
    const toolCallParsed = parseOptionalPositiveInt(toolCallTimeoutText, MCP_MAX_TIMER_DELAY_MS)
    if (!toolCallParsed.ok) {
      return { ok: false, error: t('settings.mcp.error.invalidTimeout') }
    }
    const closeParsed = parseOptionalPositiveInt(closeTimeoutText, MCP_MAX_TIMER_DELAY_MS)
    if (!closeParsed.ok) {
      return { ok: false, error: t('settings.mcp.error.invalidTimeout') }
    }
    const reconInitialParsed = parseOptionalPositiveInt(
      reconnectInitialText,
      MCP_MAX_TIMER_DELAY_MS,
    )
    const reconMaxParsed = parseOptionalPositiveInt(reconnectMaxText, MCP_MAX_TIMER_DELAY_MS)
    if (
      !reconInitialParsed.ok ||
      reconInitialParsed.value === undefined ||
      !reconMaxParsed.ok ||
      reconMaxParsed.value === undefined
    ) {
      return { ok: false, error: t('settings.mcp.error.invalidTimeout') }
    }
    if (reconInitialParsed.value > reconMaxParsed.value) {
      return { ok: false, error: t('settings.mcp.error.invalidReconnectRange') }
    }
    const reconAttemptsParsed = parseOptionalPositiveInt(
      reconnectAttemptsText,
      Number.MAX_SAFE_INTEGER,
    )
    if (!reconAttemptsParsed.ok || reconAttemptsParsed.value === undefined) {
      return { ok: false, error: t('settings.mcp.error.invalidReconnectAttempts') }
    }

    // In edit mode, always preserve the server's latest confirmed `enabled` state (P1-04).
    const effectiveEnabled =
      mode === 'edit' ? (liveEnabled ?? initialConfig?.enabled ?? true) : createEnabled

    if (transport === 'stdio') {
      const trimmedCommand = command.trim()
      if (!trimmedCommand) {
        return { ok: false, error: t('settings.mcp.error.commandRequired') }
      }
      const badCmd = findInvalidTemplateToken(trimmedCommand)
      if (badCmd !== null) {
        return { ok: false, error: t('settings.mcp.error.invalidTemplate', { token: badCmd }) }
      }
      const preservedArgs = argItems.map(item => item.rawValue)
      for (const arg of preservedArgs) {
        const badArg = findInvalidTemplateToken(arg)
        if (badArg !== null) {
          return { ok: false, error: t('settings.mcp.error.invalidTemplate', { token: badArg }) }
        }
      }
      const envBuilt = buildValidatedPairs(envPairs)
      if (!envBuilt.ok) {
        return { ok: false, error: envBuilt.error }
      }
      const trimmedCwd = cwd.trim()
      const badCwd = findInvalidTemplateToken(trimmedCwd)
      if (badCwd !== null) {
        return { ok: false, error: t('settings.mcp.error.invalidTemplate', { token: badCwd }) }
      }
      return {
        ok: true,
        targetName,
        draft: {
          transport: 'stdio',
          command: trimmedCommand,
          args: preservedArgs,
          env: envBuilt.record,
          cwd: trimmedCwd,
          enabled: effectiveEnabled,
          startupTimeoutMs: startupParsed.value,
          ...(toolCallParsed.value !== undefined ? { toolCallTimeoutMs: toolCallParsed.value } : {}),
          ...(closeParsed.value !== undefined ? { closeTimeoutMs: closeParsed.value } : {}),
          reconnect: {
            enabled: reconnectEnabled,
            initialDelayMs: reconInitialParsed.value,
            maxDelayMs: reconMaxParsed.value,
            maxAttempts: reconAttemptsParsed.value,
          },
        },
      }
    }

    const trimmedUrl = url.trim()
    if (!trimmedUrl) {
      return { ok: false, error: t('settings.mcp.error.urlRequired') }
    }
    const badUrlToken = findInvalidTemplateToken(trimmedUrl)
    if (badUrlToken !== null) {
      return { ok: false, error: t('settings.mcp.error.invalidTemplate', { token: badUrlToken }) }
    }
    if (!isValidMcpHttpUrl(trimmedUrl)) {
      return { ok: false, error: t('settings.mcp.error.invalidUrl') }
    }
    const headersBuilt = buildValidatedPairs(headerPairs)
    if (!headersBuilt.ok) {
      return { ok: false, error: headersBuilt.error }
    }
    return {
      ok: true,
      targetName,
      draft: {
        transport: 'streamable-http',
        url: trimmedUrl,
        headers: headersBuilt.record,
        enabled: effectiveEnabled,
        startupTimeoutMs: startupParsed.value,
        ...(toolCallParsed.value !== undefined ? { toolCallTimeoutMs: toolCallParsed.value } : {}),
        ...(closeParsed.value !== undefined ? { closeTimeoutMs: closeParsed.value } : {}),
        reconnect: {
          enabled: reconnectEnabled,
          initialDelayMs: reconInitialParsed.value,
          maxDelayMs: reconMaxParsed.value,
          maxAttempts: reconAttemptsParsed.value,
        },
      },
    }
  }

  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault()
    if (readOnly || saving || removing || rowBusy || conflictRefreshFailed || remotelyDeleted) return
    setFormError(null)

    const built = buildValidatedDraft(mode === 'create')
    if (!built.ok) {
      setFormError(built.error)
      return
    }
    const { targetName, draft } = built

    const expectedRevision =
      mode === 'edit'
        ? useLatestRevisionOnRetry
          ? latestRevision
          : (startRevision ?? latestRevision)
        : undefined
    const submitDraftVersion = draftVersionRef.current

    setSaving(true)
    void onSubmit(targetName, draft, expectedRevision, submitDraftVersion)
      .catch(err => {
        if (!mountedRef.current) return
        if (isMcpConflictError(err)) {
          if (err.refreshSucceeded === false) {
            conflictFailedMarkerRef.current = {
              revision: latestRevision,
              refreshSuccessSeq,
              sawNotReady: !adapterReady,
            }
            setConflictRefreshFailed(true)
            setFormError(t('settings.mcp.form.conflictRefreshFailed'))
          } else {
            conflictFailedMarkerRef.current = null
            setConflictRefreshFailed(false)
            setUseLatestRevisionOnRetry(true)
            setFormError(t('settings.mcp.form.conflictSaveError'))
          }
        } else {
          setFormError(sanitizeMcpDiagnosticText(err instanceof Error ? err.message : String(err)))
        }
      })
      .finally(() => {
        if (mountedRef.current) setSaving(false)
      })
  }

  const handleSaveDetachedAsNewClick = (): void => {
    if (!onSaveDetachedAsNew || readOnly || saving || removing || replacementExists) return
    setFormError(null)
    const built = buildValidatedDraft(true)
    if (!built.ok) {
      setFormError(built.error)
      return
    }
    setSaving(true)
    void onSaveDetachedAsNew(built.targetName, built.draft)
      .catch(err => {
        if (!mountedRef.current) return
        setFormError(sanitizeMcpDiagnosticText(err instanceof Error ? err.message : String(err)))
      })
      .finally(() => {
        if (mountedRef.current) setSaving(false)
      })
  }

  const handleRetryConflictRefresh = (): void => {
    if (!onRetryRefresh || retryingRefresh) return
    setRetryingRefresh(true)
    void onRetryRefresh()
      .then(ok => {
        if (!mountedRef.current) return
        if (ok) {
          conflictFailedMarkerRef.current = null
          setConflictRefreshFailed(false)
          setUseLatestRevisionOnRetry(true)
          setFormError(t('settings.mcp.form.conflictSaveError'))
        } else {
          conflictFailedMarkerRef.current = {
            revision: latestRevision,
            refreshSuccessSeq,
            sawNotReady: !adapterReady,
          }
          setConflictRefreshFailed(true)
          setFormError(t('settings.mcp.form.conflictRefreshFailed'))
        }
      })
      .finally(() => {
        if (mountedRef.current) setRetryingRefresh(false)
      })
  }

  const handleOpenDangerConfirm = (): void => {
    setDangerConfirm({
      name: initialName,
      fingerprint: liveFingerprint,
      revision: latestRevision,
      mode: removable ? 'remove' : 'reset',
    })
  }

  const handleConfirmDanger = (): void => {
    if (!onRemoveOrReset || !dangerConfirm || removing || saving || rowBusy) return
    // Re-verify captured snapshot matches live row before executing (P1-03).
    if (
      dangerConfirm.fingerprint !== liveFingerprint ||
      dangerConfirm.revision !== latestRevision
    ) {
      setDangerConfirm(null)
      return
    }
    const capturedRevision = dangerConfirm.revision
    setFormError(null)
    setRemoving(true)
    void onRemoveOrReset(capturedRevision)
      .catch(err => {
        if (!mountedRef.current) return
        setDangerConfirm(null)
        if (isMcpConflictError(err)) {
          if (err.refreshSucceeded === false) {
            conflictFailedMarkerRef.current = {
              revision: latestRevision,
              refreshSuccessSeq,
              sawNotReady: !adapterReady,
            }
            setConflictRefreshFailed(true)
            setFormError(t('settings.mcp.form.conflictRefreshFailed'))
          } else {
            conflictFailedMarkerRef.current = null
            setConflictRefreshFailed(false)
            setFormError(t('settings.mcp.form.conflictSaveError'))
          }
        } else {
          setFormError(sanitizeMcpDiagnosticText(err instanceof Error ? err.message : String(err)))
        }
      })
      .finally(() => {
        if (mountedRef.current) setRemoving(false)
      })
  }

  const addArgItem = (): void => {
    setArgItems(prev => [
      ...prev,
      { id: ++argIdRef.current, rawValue: '', multiline: false },
    ])
  }

  const recordArgSelection = (
    id: number,
    el: HTMLTextAreaElement,
    inputType?: string,
  ): void => {
    const start = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length
    const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start
    argEditHintsRef.current.set(id, {
      start,
      end,
      ...(inputType !== undefined ? { inputType } : {}),
    })
  }

  const handleArgTextareaSelect = (
    id: number,
    event: SyntheticEvent<HTMLTextAreaElement>,
  ): void => {
    recordArgSelection(id, event.currentTarget)
  }

  const handleArgTextareaKeyDown = (
    id: number,
    event: KeyboardEvent<HTMLTextAreaElement>,
  ): void => {
    const inputType =
      event.key === 'Backspace'
        ? 'deleteContentBackward'
        : event.key === 'Delete'
          ? 'deleteContentForward'
          : undefined
    recordArgSelection(id, event.currentTarget, inputType)
  }

  const handleArgTextareaBeforeInput = (
    id: number,
    event: FormEvent<HTMLTextAreaElement>,
  ): void => {
    const native = event.nativeEvent as { readonly inputType?: unknown } | undefined
    const inputType = typeof native?.inputType === 'string' ? native.inputType : undefined
    recordArgSelection(id, event.currentTarget, inputType)
  }

  const updateArgItem = (id: number, nextDisplayVal: string, postStart?: number | null): void => {
    const preHint = argEditHintsRef.current.get(id)
    argEditHintsRef.current.delete(id)
    setArgItems(prev =>
      prev.map(item => {
        if (item.id !== id) return item
        const nextRaw = item.multiline
          ? applyNormalizedArgChange(item.rawValue, nextDisplayVal, {
              ...(preHint ? { preStart: preHint.start, preEnd: preHint.end, inputType: preHint.inputType } : {}),
              ...(typeof postStart === 'number' ? { postStart } : {}),
            })
          : nextDisplayVal
        return {
          ...item,
          rawValue: nextRaw,
          multiline: item.multiline || /[\r\n]/u.test(nextRaw),
        }
      }),
    )
  }

  const toggleArgMultiline = (id: number): void => {
    setArgItems(prev =>
      prev.map(item => {
        if (item.id !== id) return item
        // Never flatten an argument that currently contains newlines.
        if (item.multiline && /[\r\n]/u.test(item.rawValue)) return item
        return { ...item, multiline: !item.multiline }
      }),
    )
  }

  const handleArgSingleLinePaste = (
    id: number,
    event: ClipboardEvent<HTMLInputElement>,
  ): void => {
    const pasted =
      event.clipboardData?.getData('text/plain') ||
      event.clipboardData?.getData('text') ||
      ''
    if (!/[\r\n]/u.test(pasted)) return
    event.preventDefault()
    const input = event.currentTarget
    const selStart =
      typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length
    const selEnd = typeof input.selectionEnd === 'number' ? input.selectionEnd : selStart

    setArgItems(prev =>
      prev.map(item => {
        if (item.id !== id) return item
        const nextRaw = spliceRawArgPaste(item.rawValue, selStart, selEnd, pasted)
        return {
          ...item,
          rawValue: nextRaw,
          multiline: true,
        }
      }),
    )
  }

  const handleArgTextareaPaste = (
    id: number,
    event: ClipboardEvent<HTMLTextAreaElement>,
  ): void => {
    const pasted =
      event.clipboardData?.getData('text/plain') ||
      event.clipboardData?.getData('text') ||
      ''
    if (!/[\r\n]/u.test(pasted)) return
    event.preventDefault()
    const textarea = event.currentTarget
    const displayVal = textarea.value
    const selStart =
      typeof textarea.selectionStart === 'number' ? textarea.selectionStart : displayVal.length
    const selEnd = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : selStart

    setArgItems(prev =>
      prev.map(item =>
        item.id === id
          ? {
              ...item,
              rawValue: spliceRawArgPaste(item.rawValue, selStart, selEnd, pasted),
              multiline: true,
            }
          : item,
      ),
    )
  }

  const removeArgItem = (id: number): void => {
    setArgItems(prev => prev.filter(item => item.id !== id))
  }

  const moveArgItem = (index: number, delta: -1 | 1): void => {
    setArgItems(prev => {
      const target = index + delta
      if (target < 0 || target >= prev.length) return prev
      const next = [...prev]
      const current = next[index]!
      next[index] = next[target]!
      next[target] = current
      return next
    })
  }

  const updatePair = (
    setter: typeof setEnvPairs,
    id: number,
    field: 'key' | 'value',
    nextVal: string,
  ): void => {
    setter(prev => prev.map(item => (item.id === id ? { ...item, [field]: nextVal } : item)))
  }

  const addPair = (setter: typeof setEnvPairs): void => {
    setter(prev => [...prev, { id: ++pairIdRef.current, key: '', value: '' }])
  }

  const removePair = (setter: typeof setEnvPairs, id: number): void => {
    setter(prev => prev.filter(item => item.id !== id))
  }

  const activePairs = transport === 'stdio' ? envPairs : headerPairs
  const activePairSetter = transport === 'stdio' ? setEnvPairs : setHeaderPairs
  const formDisabled = readOnly || saving || removing

  const availableCredentialRefs = useMemo(() => {
    const seen = new Set<string>()
    const refs: string[] = []
    for (const ref of Object.keys(credentials)) {
      if (!MCP_CREDENTIAL_REF_PATTERN.test(ref) || seen.has(ref)) continue
      const info = readOwn(credentials, ref)
      if (!info || info.status !== 'ready' || !info.configured) continue
      seen.add(ref)
      refs.push(ref)
    }
    return refs
  }, [credentials])

  const closeCredPicker = (restoreFocus = false): void => {
    const closingPairId = credPickerPairId
    setCredPickerPairId(null)
    setCredPickerName('')
    setCredPickerError(null)
    if (restoreFocus && closingPairId !== null) {
      credPickerTriggerRefs.current.get(closingPairId)?.focus()
    }
  }

  useEffect(() => {
    if (formDisabled && credPickerPairId !== null) {
      setCredPickerPairId(null)
      setCredPickerName('')
      setCredPickerError(null)
    }
  }, [formDisabled, credPickerPairId])

  useEffect(() => {
    if (credPickerPairId !== null && !formDisabled) {
      credPickerInputRef.current?.focus()
    }
  }, [credPickerPairId, formDisabled])

  useEffect(() => {
    if (credPickerPairId === null || formDisabled) return
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    const handleWindowKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (
        event.isComposing ||
        (event as globalThis.KeyboardEvent & { readonly keyCode?: number }).keyCode === 229
      ) {
        return
      }
      // Only handle body-level Escape here so the page Escape listener does not close Settings
      // when the user clicked blank space while the credential picker is open. Yield Escape to
      // all other inputs, sidebar search, rightbar, and external overlays (R2 P2-04).
      // Focus inside the trigger button or picker panel is already handled on `.pairItem`.
      const doc = typeof document !== 'undefined' ? document : undefined
      const isBlankTarget =
        !event.target || event.target === doc?.body || event.target === doc?.documentElement
      const isBlankActive =
        !doc?.activeElement ||
        doc.activeElement === doc.body ||
        doc.activeElement === doc.documentElement
      if (!isBlankTarget || !isBlankActive) return
      event.preventDefault()
      event.stopPropagation()
      const closingId = credPickerPairId
      setCredPickerPairId(null)
      setCredPickerName('')
      setCredPickerError(null)
      credPickerTriggerRefs.current.get(closingId)?.focus()
    }
    window.addEventListener('keydown', handleWindowKeyDown, true)
    return () => {
      window.removeEventListener('keydown', handleWindowKeyDown, true)
    }
  }, [credPickerPairId, formDisabled])

  const toggleCredPicker = (pair: KeyValuePairDraft): void => {
    if (formDisabled) return
    if (credPickerPairId === pair.id) {
      closeCredPicker(false)
      return
    }
    setCredPickerPairId(pair.id)
    setCredPickerName(suggestCredentialRefName(pair.key, transport))
    setCredPickerError(null)
  }

  const insertCredentialValue = (
    pairId: number,
    rawRef: string,
    withBearer: boolean,
  ): void => {
    if (formDisabled) return
    const trimmed = rawRef.trim()
    if (!MCP_CREDENTIAL_REF_PATTERN.test(trimmed)) {
      setCredPickerError(t('settings.mcp.form.credPickerInvalidName'))
      return
    }
    const token = `\${credential:${trimmed}}`
    updatePair(activePairSetter, pairId, 'value', withBearer ? `Bearer ${token}` : token)
    closeCredPicker(true)
  }

  const isImeComposingKey = (event: KeyboardEvent<HTMLElement>): boolean => {
    const nativeEv = event.nativeEvent as
      | (globalThis.KeyboardEvent & { readonly keyCode?: number })
      | undefined
    return Boolean(nativeEv?.isComposing || nativeEv?.keyCode === 229)
  }

  return (
    <form
      className={css.formStack}
      onSubmit={handleSubmit}
      data-testid={
        mode === 'create'
          ? 'settings-mcp-create-form'
          : `settings-mcp-edit-form-${initialName}`
      }
    >
      {mode === 'edit' && remotelyDeleted ? (
        <SettingsBanner
          tone="danger"
          data-testid={`settings-mcp-remotely-deleted-${initialName}`}
          action={
            <div className={css.footerGroup}>
              {replacementExists && onReloadLatest && (
                <SettingsButton
                  size="sm"
                  data-testid={`settings-mcp-reload-latest-${initialName}`}
                  onClick={onReloadLatest}
                >
                  {t('settings.mcp.form.reloadLatest')}
                </SettingsButton>
              )}
              {!replacementExists && onSaveDetachedAsNew && !readOnly && (
                <SettingsButton
                  size="sm"
                  variant="primary"
                  disabled={saving || removing}
                  data-testid={`settings-mcp-save-as-new-${initialName}`}
                  onClick={handleSaveDetachedAsNewClick}
                >
                  {t('settings.mcp.form.saveAsNew')}
                </SettingsButton>
              )}
              {onDiscardDetached && (
                <SettingsButton
                  size="sm"
                  variant="ghost"
                  disabled={saving || removing}
                  data-testid={`settings-mcp-discard-detached-${initialName}`}
                  onClick={onDiscardDetached}
                >
                  {t('settings.mcp.form.discardDraft')}
                </SettingsButton>
              )}
            </div>
          }
        >
          {replacementExists
            ? t('settings.mcp.form.remotelyRecreatedWarning')
            : t('settings.mcp.form.remotelyDeletedWarning')}
        </SettingsBanner>
      ) : (
        mode === 'edit' &&
        remoteChanged && (
          <SettingsBanner
            tone="warn"
            data-testid={`settings-mcp-remote-changed-${initialName}`}
            action={
              onReloadLatest ? (
                <SettingsButton
                  size="sm"
                  data-testid={`settings-mcp-reload-latest-${initialName}`}
                  onClick={onReloadLatest}
                >
                  {t('settings.mcp.form.reloadLatest')}
                </SettingsButton>
              ) : undefined
            }
          >
            {t('settings.mcp.form.remoteChangedWarning')}
          </SettingsBanner>
        )
      )}

      <div className={css.formTwoCol}>
        <div className={settingsControlsCss.fieldCell}>
          <div className={css.fieldLabelRow}>
            <label
              className={settingsControlsCss.fieldCellLabel}
              htmlFor={mode === 'create' ? nameId : undefined}
            >
              {t('settings.mcp.form.name')}
            </label>
            {mode === 'create' && (
              <FieldHelpTip
                ariaLabel={t('settings.mcp.form.nameHelpAria')}
                text={t('settings.mcp.form.nameHelp')}
                data-testid="settings-mcp-name-help"
              />
            )}
          </div>
          {mode === 'create' ? (
            <SettingsInput
              id={nameId}
              mono
              disabled={formDisabled}
              placeholder={t('settings.mcp.form.namePlaceholder')}
              data-testid="settings-mcp-input-name"
              value={name}
              onChange={e => setName(e.target.value)}
            />
          ) : (
            <div className={css.readonlyNameBadge} data-testid="settings-mcp-readonly-name">
              {initialName}
            </div>
          )}
        </div>

        <div className={settingsControlsCss.fieldCell}>
          <span className={settingsControlsCss.fieldCellLabel}>
            {t('settings.mcp.form.transport')}
          </span>
          <SettingsSegment<SettingsMcpTransport>
            value={transport}
            disabled={formDisabled}
            ariaLabel={t('settings.mcp.form.transport')}
            data-testid="settings-mcp-transport-segment"
            options={[
              { value: 'stdio', label: t('settings.mcp.form.transportStdio') },
              { value: 'streamable-http', label: t('settings.mcp.form.transportHttp') },
            ]}
            onChange={nextTransport => {
              closeCredPicker()
              setTransport(nextTransport)
            }}
          />
        </div>
      </div>

      {transport === 'stdio' ? (
        <>
          <div className={settingsControlsCss.fieldCell}>
            <label className={settingsControlsCss.fieldCellLabel} htmlFor={commandId}>
              {t('settings.mcp.form.command')}
            </label>
            <SettingsInput
              id={commandId}
              mono
              disabled={formDisabled}
              placeholder={t('settings.mcp.form.commandPlaceholder')}
              data-testid="settings-mcp-input-command"
              value={command}
              onChange={e => setCommand(e.target.value)}
            />
          </div>

          {/* Lossless per-argument list editor (supports multiline toggle, raw paste & CRLF preservation) */}
          <div className={settingsControlsCss.fieldCell}>
            <div className={css.pairSectionHead}>
              <div className={css.fieldLabelRow}>
                <span className={settingsControlsCss.fieldCellLabel}>
                  {t('settings.mcp.form.args')}
                </span>
                <FieldHelpTip
                  ariaLabel={t('settings.mcp.form.argsHelpAria')}
                  text={t('settings.mcp.form.argsHelp')}
                  data-testid="settings-mcp-args-help"
                />
              </div>
              <SettingsButton
                size="sm"
                variant="default"
                disabled={formDisabled}
                data-testid="settings-mcp-add-arg"
                onClick={addArgItem}
              >
                {`+ ${t('settings.mcp.form.addArg')}`}
              </SettingsButton>
            </div>

            {argItems.length > 0 && (
              <div className={css.argList} data-testid="settings-mcp-args-list">
                {argItems.map((item, idx) => {
                  const hasNewlines = /[\r\n]/u.test(item.rawValue)
                  const displayVal = item.multiline
                    ? item.rawValue.replace(/\r\n|\r/gu, '\n')
                    : item.rawValue
                  const multilineAria = item.multiline
                    ? t('settings.mcp.form.argSingleLineAria', { index: idx + 1 })
                    : t('settings.mcp.form.argMultilineAria', { index: idx + 1 })
                  const multilineTitle =
                    item.multiline && hasNewlines
                      ? t('settings.mcp.form.argMultilineLockedTitle')
                      : multilineAria
                  const moveUpTitle = t('settings.mcp.form.moveArgUpAria', { index: idx + 1 })
                  const moveDownTitle = t('settings.mcp.form.moveArgDownAria', { index: idx + 1 })
                  const removeArgTitle = t('settings.mcp.form.removeArgAria', { index: idx + 1 })
                  return (
                    <div key={item.id} className={css.argRow}>
                      <div className={css.argInputWrap}>
                        {item.multiline ? (
                          <textarea
                            rows={2}
                            className={css.textarea}
                            disabled={formDisabled}
                            placeholder={t('settings.mcp.form.argPlaceholder', { index: idx + 1 })}
                            aria-label={t('settings.mcp.form.argPlaceholder', { index: idx + 1 })}
                            data-testid={`settings-mcp-arg-input-${String(idx)}`}
                            value={displayVal}
                            onSelect={e => handleArgTextareaSelect(item.id, e)}
                            onKeyDown={e => handleArgTextareaKeyDown(item.id, e)}
                            onBeforeInput={e => handleArgTextareaBeforeInput(item.id, e)}
                            onChange={e =>
                              updateArgItem(item.id, e.target.value, e.currentTarget.selectionStart)
                            }
                            onPaste={e => handleArgTextareaPaste(item.id, e)}
                          />
                        ) : (
                          <SettingsInput
                            mono
                            disabled={formDisabled}
                            placeholder={t('settings.mcp.form.argPlaceholder', { index: idx + 1 })}
                            aria-label={t('settings.mcp.form.argPlaceholder', { index: idx + 1 })}
                            data-testid={`settings-mcp-arg-input-${String(idx)}`}
                            value={displayVal}
                            onChange={e => updateArgItem(item.id, e.target.value)}
                            onPaste={e => handleArgSingleLinePaste(item.id, e)}
                          />
                        )}
                      </div>
                      <div className={css.argRowControls}>
                        {item.rawValue.includes('\r\n') && (
                          <span
                            className={css.crlfTag}
                            data-testid={`settings-mcp-arg-crlf-${String(idx)}`}
                          >
                            {t('settings.mcp.form.argCrlfBadge')}
                          </span>
                        )}
                        <button
                          type="button"
                          className={cx(
                            css.argModeBtn,
                            item.multiline && css.argModeBtnActive,
                          )}
                          disabled={formDisabled || (item.multiline && hasNewlines)}
                          aria-pressed={item.multiline}
                          aria-label={multilineAria}
                          title={multilineTitle}
                          data-testid={`settings-mcp-arg-multiline-${String(idx)}`}
                          onClick={() => toggleArgMultiline(item.id)}
                        >
                          {item.multiline && !hasNewlines
                            ? t('settings.mcp.form.argSingleLineLabel')
                            : t('settings.mcp.form.argMultilineLabel')}
                        </button>
                        {argItems.length > 1 && (
                          <>
                            <button
                              type="button"
                              className={css.orderIconBtn}
                              disabled={formDisabled || idx === 0}
                              aria-label={moveUpTitle}
                              title={moveUpTitle}
                              data-testid={`settings-mcp-arg-up-${String(idx)}`}
                              onClick={() => moveArgItem(idx, -1)}
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              className={css.orderIconBtn}
                              disabled={formDisabled || idx === argItems.length - 1}
                              aria-label={moveDownTitle}
                              title={moveDownTitle}
                              data-testid={`settings-mcp-arg-down-${String(idx)}`}
                              onClick={() => moveArgItem(idx, 1)}
                            >
                              ↓
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className={css.removeIconBtn}
                          disabled={formDisabled}
                          aria-label={removeArgTitle}
                          title={removeArgTitle}
                          data-testid={`settings-mcp-arg-remove-${String(idx)}`}
                          onClick={() => removeArgItem(item.id)}
                        >
                          ×
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </>
      ) : (
        <div className={settingsControlsCss.fieldCell}>
          <div className={css.fieldLabelRow}>
            <label className={settingsControlsCss.fieldCellLabel} htmlFor={urlId}>
              {t('settings.mcp.form.url')}
            </label>
            <FieldHelpTip
              ariaLabel={t('settings.mcp.form.httpUrlHelpAria')}
              text={t('settings.mcp.form.httpUrlHelp')}
              data-testid="settings-mcp-http-url-help"
            />
          </div>
          <SettingsInput
            id={urlId}
            mono
            disabled={formDisabled}
            placeholder={t('settings.mcp.form.urlPlaceholder')}
            data-testid="settings-mcp-input-url"
            value={url}
            onChange={e => setUrl(e.target.value)}
          />
        </div>
      )}

      {/* Env (stdio) or Request Headers (streamable-http) */}
      <div className={settingsControlsCss.fieldCell}>
        <div className={css.pairSectionHead}>
          <div className={css.fieldLabelRow}>
            <span className={settingsControlsCss.fieldCellLabel}>
              {transport === 'stdio' ? t('settings.mcp.form.env') : t('settings.mcp.form.headers')}
            </span>
            <FieldHelpTip
              ariaLabel={t('settings.mcp.form.templateHelpAria')}
              text={t('settings.mcp.form.templateHelp')}
              data-testid="settings-mcp-template-help"
            />
          </div>
          <SettingsButton
            size="sm"
            variant="default"
            disabled={formDisabled}
            data-testid="settings-mcp-add-pair"
            onClick={() => addPair(activePairSetter)}
          >
            {`+ ${t('settings.mcp.form.addPair')}`}
          </SettingsButton>
        </div>

        {activePairs.length > 0 && (
          <div className={css.pairList}>
            {activePairs.map((pair, idx) => {
              const isPickerOpen = credPickerPairId === pair.id && !formDisabled
              const pickerPanelId = `${credPickerBaseId}-pair-${String(pair.id)}`
              const isAuthHeader =
                transport === 'streamable-http' &&
                pair.key.trim().toLowerCase() === 'authorization'
              const hasExistingBearerPrefix = /^\s*bearer\s+/iu.test(pair.value)
              return (
                <div
                  key={pair.id}
                  className={css.pairItem}
                  onKeyDown={e => {
                    if (!isPickerOpen || isImeComposingKey(e)) return
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      e.stopPropagation()
                      closeCredPicker(true)
                    }
                  }}
                >
                  <div className={css.pairRow}>
                    <SettingsInput
                      mono
                      disabled={formDisabled}
                      placeholder={
                        transport === 'stdio'
                          ? t('settings.mcp.form.keyPlaceholder')
                          : t('settings.mcp.form.headerKeyPlaceholder')
                      }
                      data-testid={`settings-mcp-pair-key-${String(idx)}`}
                      value={pair.key}
                      onChange={e => updatePair(activePairSetter, pair.id, 'key', e.target.value)}
                    />
                    <SettingsInput
                      mono
                      disabled={formDisabled}
                      placeholder={t('settings.mcp.form.valuePlaceholder')}
                      data-testid={`settings-mcp-pair-val-${String(idx)}`}
                      value={pair.value}
                      onChange={e => updatePair(activePairSetter, pair.id, 'value', e.target.value)}
                    />
                    <div className={css.pairRowActions}>
                      <SettingsButton
                        size="sm"
                        variant="default"
                        disabled={formDisabled}
                        ariaExpanded={isPickerOpen}
                        ariaControls={isPickerOpen ? pickerPanelId : undefined}
                        buttonRef={el => {
                          if (el) {
                            credPickerTriggerRefs.current.set(pair.id, el)
                          } else {
                            credPickerTriggerRefs.current.delete(pair.id)
                          }
                        }}
                        data-testid={`settings-mcp-pair-insert-cred-${String(idx)}`}
                        onClick={() => toggleCredPicker(pair)}
                      >
                        {t('settings.mcp.form.insertCredential')}
                      </SettingsButton>
                      <button
                        type="button"
                        className={css.removeIconBtn}
                        disabled={formDisabled}
                        aria-label={t('settings.mcp.form.removePairAria')}
                        title={t('settings.mcp.form.removePairAria')}
                        data-testid={`settings-mcp-pair-remove-${String(idx)}`}
                        onClick={() => {
                          if (credPickerPairId === pair.id) closeCredPicker(false)
                          removePair(activePairSetter, pair.id)
                        }}
                      >
                        ×
                      </button>
                    </div>
                  </div>

                  {isPickerOpen && (
                    <div
                      id={pickerPanelId}
                      className={css.credPickerPanel}
                      data-testid={`settings-mcp-pair-cred-panel-${String(idx)}`}
                    >
                      {availableCredentialRefs.length > 0 && (
                        <div className={css.credPickerSection}>
                          <span className={css.credPickerLabel}>
                            {t('settings.mcp.form.credPickerExisting')}
                          </span>
                          <div className={css.credPickerChips}>
                            {availableCredentialRefs.map(ref => (
                              <button
                                key={ref}
                                type="button"
                                className={css.credChipBtn}
                                disabled={formDisabled}
                                data-testid={`settings-mcp-pair-cred-chip-${String(idx)}-${ref}`}
                                onClick={() => {
                                  if (isAuthHeader) {
                                    if (hasExistingBearerPrefix) {
                                      insertCredentialValue(pair.id, ref, true)
                                    } else {
                                      setCredPickerName(ref)
                                      if (credPickerError) setCredPickerError(null)
                                      credPickerInputRef.current?.focus()
                                    }
                                    return
                                  }
                                  insertCredentialValue(pair.id, ref, false)
                                }}
                              >
                                {ref}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      <div className={css.credPickerSection}>
                        <span className={css.credPickerLabel}>
                          {t('settings.mcp.form.credPickerNameLabel')}
                        </span>
                        <div className={css.credPickerFormRow}>
                          <SettingsInput
                            mono
                            inputRef={credPickerInputRef}
                            className={css.credPickerInput}
                            disabled={formDisabled}
                            placeholder={t('settings.mcp.form.credPickerPlaceholder')}
                            aria-label={t('settings.mcp.form.credPickerNameLabel')}
                            data-testid={`settings-mcp-pair-cred-name-${String(idx)}`}
                            value={credPickerName}
                            onChange={e => {
                              setCredPickerName(e.target.value)
                              if (credPickerError) setCredPickerError(null)
                            }}
                            onKeyDown={e => {
                              if (isImeComposingKey(e)) return
                              if (e.key === 'Enter') {
                                e.preventDefault()
                                e.stopPropagation()
                                insertCredentialValue(
                                  pair.id,
                                  credPickerName,
                                  isAuthHeader && hasExistingBearerPrefix,
                                )
                              } else if (e.key === 'Escape') {
                                e.preventDefault()
                                e.stopPropagation()
                                closeCredPicker(true)
                              }
                            }}
                          />
                          <div className={css.credPickerActions}>
                            <SettingsButton
                              size="sm"
                              variant="default"
                              disabled={formDisabled}
                              data-testid={`settings-mcp-pair-cred-confirm-${String(idx)}`}
                              onClick={() => insertCredentialValue(pair.id, credPickerName, false)}
                            >
                              {t('settings.mcp.form.credPickerInsert')}
                            </SettingsButton>
                            {isAuthHeader && (
                              <SettingsButton
                                size="sm"
                                variant="default"
                                disabled={formDisabled}
                                data-testid={`settings-mcp-pair-cred-confirm-bearer-${String(idx)}`}
                                onClick={() => insertCredentialValue(pair.id, credPickerName, true)}
                              >
                                {t('settings.mcp.form.credPickerInsertBearer')}
                              </SettingsButton>
                            )}
                            <SettingsButton
                              size="sm"
                              variant="ghost"
                              disabled={formDisabled}
                              data-testid={`settings-mcp-pair-cred-cancel-${String(idx)}`}
                              onClick={() => closeCredPicker(true)}
                            >
                              {t('settings.common.cancel')}
                            </SettingsButton>
                          </div>
                        </div>
                      </div>

                      {credPickerError && (
                        <div
                          className={css.credPickerError}
                          role="alert"
                          data-testid={`settings-mcp-pair-cred-error-${String(idx)}`}
                        >
                          {credPickerError}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Inline Credential Assistant */}
      <CredentialAssistantStrip
        refs={referencedCredentials}
        credentials={credentials}
        busyCredentialRefs={busyCredentialRefs}
        disabled={formDisabled}
        onRetryDescribe={onDescribeCredentials ? handleRetryDescribeCredential : undefined}
        onSetCredential={onSetCredential}
        onUnsetCredential={onUnsetCredential}
        suppressLocalSuccessNotice={suppressLocalSuccessNotice}
        t={t}
      />

      {mode === 'create' && (
        <div className={css.toggleRowCompact}>
          <label className={css.toggleRowLabel} htmlFor={enabledCreateId}>
            {t('settings.mcp.form.enabledOnCreate')}
          </label>
          <SettingsToggle
            id={enabledCreateId}
            checked={createEnabled}
            disabled={formDisabled}
            ariaLabel={t('settings.mcp.form.enabledOnCreate')}
            data-testid="settings-mcp-create-enabled"
            onChange={setCreateEnabled}
          />
        </div>
      )}

      {/* Single-level Advanced Connection Options (UX Ruler #1) */}
      <SettingsDisclosure
        label={t('settings.mcp.form.advancedToggle')}
        data-testid="settings-mcp-advanced-toggle"
      >
        {transport === 'stdio' && (
          <div className={settingsControlsCss.fieldCell}>
            <label className={settingsControlsCss.fieldCellLabel} htmlFor={cwdId}>
              {t('settings.mcp.form.cwd')}
            </label>
            <div className={css.inlineInputRow}>
              <SettingsInput
                id={cwdId}
                mono
                className={css.flexInput}
                disabled={formDisabled}
                placeholder={t('settings.mcp.form.cwdPlaceholder')}
                data-testid="settings-mcp-input-cwd"
                value={cwd}
                onChange={e => setCwd(e.target.value)}
              />
              {canPickDir && (
                <SettingsButton
                  size="sm"
                  disabled={formDisabled || pickingDir}
                  data-testid="settings-mcp-browse-cwd"
                  onClick={() => {
                    if (pickingDir) return
                    setPickingDir(true)
                    void pickLocalDirectory({
                      title: t('settings.mcp.form.cwd'),
                      defaultPath: cwd.trim() || undefined,
                    })
                      .then(res => {
                        if (mountedRef.current && res.ok && !res.canceled && res.path) {
                          setCwd(res.path)
                        }
                      })
                      .finally(() => {
                        if (mountedRef.current) setPickingDir(false)
                      })
                  }}
                >
                  {t('settings.mcp.form.browseDir')}
                </SettingsButton>
              )}
            </div>
          </div>
        )}

        <div className={css.budgetGrid}>
          <div className={settingsControlsCss.fieldCell}>
            <label className={settingsControlsCss.fieldCellLabel} htmlFor={startupId}>
              {t('settings.mcp.form.startupTimeoutMs')}
            </label>
            <SettingsInput
              id={startupId}
              type="number"
              min={1}
              max={MCP_MAX_TIMER_DELAY_MS}
              mono
              disabled={formDisabled}
              data-testid="settings-mcp-input-startup-timeout"
              value={startupTimeoutText}
              onChange={e => setStartupTimeoutText(e.target.value)}
            />
          </div>

          <div className={settingsControlsCss.fieldCell}>
            <label className={settingsControlsCss.fieldCellLabel} htmlFor={toolCallId}>
              {t('settings.mcp.form.toolCallTimeoutMs')}
            </label>
            <SettingsInput
              id={toolCallId}
              type="number"
              min={1}
              max={MCP_MAX_TIMER_DELAY_MS}
              mono
              disabled={formDisabled}
              placeholder={t('settings.mcp.form.optionalPlaceholder')}
              data-testid="settings-mcp-input-tool-timeout"
              value={toolCallTimeoutText}
              onChange={e => setToolCallTimeoutText(e.target.value)}
            />
          </div>

          <div className={settingsControlsCss.fieldCell}>
            <label className={settingsControlsCss.fieldCellLabel} htmlFor={closeId}>
              {t('settings.mcp.form.closeTimeoutMs')}
            </label>
            <SettingsInput
              id={closeId}
              type="number"
              min={1}
              max={MCP_MAX_TIMER_DELAY_MS}
              mono
              disabled={formDisabled}
              placeholder={t('settings.mcp.form.optionalPlaceholder')}
              data-testid="settings-mcp-input-close-timeout"
              value={closeTimeoutText}
              onChange={e => setCloseTimeoutText(e.target.value)}
            />
          </div>
        </div>

        <div className={css.toggleRowCompact}>
          <label className={css.toggleRowLabel} htmlFor={reconnectEnabledId}>
            {t('settings.mcp.form.reconnectEnabled')}
          </label>
          <SettingsToggle
            id={reconnectEnabledId}
            checked={reconnectEnabled}
            disabled={formDisabled}
            ariaLabel={t('settings.mcp.form.reconnectEnabled')}
            data-testid="settings-mcp-reconnect-enabled"
            onChange={setReconnectEnabled}
          />
        </div>

        <div className={cx(css.budgetGrid, !reconnectEnabled && css.budgetGridMuted)}>
          <div className={settingsControlsCss.fieldCell}>
            <label className={settingsControlsCss.fieldCellLabel} htmlFor={reconnectInitialId}>
              {t('settings.mcp.form.reconnectInitialDelayMs')}
            </label>
            <SettingsInput
              id={reconnectInitialId}
              type="number"
              min={1}
              max={MCP_MAX_TIMER_DELAY_MS}
              mono
              disabled={formDisabled || !reconnectEnabled}
              data-testid="settings-mcp-input-reconnect-initial"
              value={reconnectInitialText}
              onChange={e => setReconnectInitialText(e.target.value)}
            />
          </div>

          <div className={settingsControlsCss.fieldCell}>
            <label className={settingsControlsCss.fieldCellLabel} htmlFor={reconnectMaxId}>
              {t('settings.mcp.form.reconnectMaxDelayMs')}
            </label>
            <SettingsInput
              id={reconnectMaxId}
              type="number"
              min={1}
              max={MCP_MAX_TIMER_DELAY_MS}
              mono
              disabled={formDisabled || !reconnectEnabled}
              data-testid="settings-mcp-input-reconnect-max"
              value={reconnectMaxText}
              onChange={e => setReconnectMaxText(e.target.value)}
            />
          </div>

          <div className={settingsControlsCss.fieldCell}>
            <label className={settingsControlsCss.fieldCellLabel} htmlFor={reconnectAttemptsId}>
              {t('settings.mcp.form.reconnectMaxAttempts')}
            </label>
            <SettingsInput
              id={reconnectAttemptsId}
              type="number"
              min={1}
              mono
              disabled={formDisabled || !reconnectEnabled}
              data-testid="settings-mcp-input-reconnect-attempts"
              value={reconnectAttemptsText}
              onChange={e => setReconnectAttemptsText(e.target.value)}
            />
          </div>
        </div>
      </SettingsDisclosure>

      {formError && (
        <SettingsBanner
          tone="danger"
          data-testid="settings-mcp-form-error"
          action={
            conflictRefreshFailed && onRetryRefresh ? (
              <SettingsButton
                size="sm"
                disabled={retryingRefresh}
                data-testid="settings-mcp-conflict-retry-refresh"
                onClick={handleRetryConflictRefresh}
              >
                {t('settings.mcp.form.retryRefresh')}
              </SettingsButton>
            ) : undefined
          }
        >
          {formError}
        </SettingsBanner>
      )}

      {/* Single Save button + inline two-step Remove / Reset confirmation (UX Rulers #2 & #6) */}
      <div className={css.formFooter}>
        <div className={css.footerGroup}>
          {mode === 'edit' &&
            !remotelyDeleted &&
            (removable || resettable) &&
            onRemoveOrReset &&
            !readOnly && (
            dangerConfirm ? (
              <div className={css.inlineConfirm} data-testid={`settings-mcp-confirm-${initialName}`}>
                <span className={css.inlineConfirmText}>
                  {dangerConfirm.mode === 'remove'
                    ? t('settings.mcp.confirmRemove')
                    : t('settings.mcp.confirmReset')}
                </span>
                <SettingsButton
                  size="sm"
                  variant="danger"
                  disabled={removing || saving || rowBusy}
                  data-testid={`settings-mcp-confirm-yes-${initialName}`}
                  onClick={handleConfirmDanger}
                >
                  {t('settings.mcp.confirmYes')}
                </SettingsButton>
                <SettingsButton
                  size="sm"
                  variant="ghost"
                  disabled={removing || saving}
                  data-testid={`settings-mcp-confirm-cancel-${initialName}`}
                  onClick={() => setDangerConfirm(null)}
                >
                  {t('settings.common.cancel')}
                </SettingsButton>
              </div>
            ) : (
              <SettingsButton
                size="sm"
                variant={removable ? 'danger' : 'default'}
                disabled={saving || removing}
                data-testid={
                  removable
                    ? `settings-mcp-remove-${initialName}`
                    : `settings-mcp-reset-${initialName}`
                }
                onClick={handleOpenDangerConfirm}
              >
                {removable ? t('settings.mcp.action.remove') : t('settings.mcp.action.reset')}
              </SettingsButton>
            )
          )}
        </div>

        <div className={css.footerGroup}>
          <SettingsButton
            size="sm"
            variant="ghost"
            disabled={saving || removing}
            data-testid="settings-mcp-form-cancel"
            onClick={onCancel}
          >
            {t('settings.common.cancel')}
          </SettingsButton>
          <SettingsButton
            size="sm"
            variant="primary"
            type="submit"
            disabled={formDisabled || rowBusy || conflictRefreshFailed || remotelyDeleted}
            data-testid="settings-mcp-form-save"
          >
            {saving ? t('settings.common.saving') : t('settings.common.save')}
          </SettingsButton>
        </div>
      </div>
    </form>
  )
}

// ---------------------------------------------------------------------------
// Main Settings Section: McpServersSection
// ---------------------------------------------------------------------------

export function McpServersSection({
  adapter,
  mcpAdapter,
  t: explicitT,
  onSaved,
  onClearSaved,
  onStartSessionInHome,
}: McpServersSectionProps): ReactNode {
  const localeObservable = adapter.appearance?.locale ?? FALLBACK_LOCALE_OBSERVABLE
  const localeState = useSyncExternalStore(
    localeObservable.subscribe,
    localeObservable.getSnapshot,
    localeObservable.getSnapshot,
  )
  const lang: 'zh' | 'en' = adapter.appearance?.locale
    ? localeState.active.toLowerCase().startsWith('zh')
      ? 'zh'
      : 'en'
    : detectDocumentLocale()
  const t = useMemo(() => createMcpTranslator(lang, explicitT), [lang, explicitT])

  const mcp = mcpAdapter ?? adapter.mcp
  if (!mcp) {
    return (
      <div className={settingsControlsCss.sectionStack} data-apsis-settings-section="mcp">
        <SettingsSectionHeader
          title={t('settings.mcp.title')}
          subtitle={t('settings.mcp.subtitle')}
        />
        <SettingsEmptyState message={t('settings.mcp.unavailable')} />
      </div>
    )
  }

  return (
    <McpServersSectionInner
      mcp={mcp}
      t={t}
      onSaved={onSaved}
      onClearSaved={onClearSaved}
      onStartSessionInHome={onStartSessionInHome}
    />
  )
}

interface AddFormSession {
  readonly sessionId: number
  readonly initialTransport: SettingsMcpTransport
}

interface ExpandedEditSession {
  readonly name: string
  readonly sessionId: number
  readonly initialConfig?: SettingsMcpServerConfig
  readonly editable: boolean
  readonly startFingerprint: string
  readonly startRevision?: number
  readonly detached: boolean
}

interface McpServersSectionInnerProps {
  readonly mcp: SettingsMcpSectionAdapter
  readonly t: McpTranslate
  readonly onSaved?: (label?: string) => void
  readonly onClearSaved?: () => void
  readonly onStartSessionInHome?: (options: {
    readonly prompt: string
    readonly agentPreset?: string
  }) => boolean
}

function McpServersSectionInner({
  mcp,
  t,
  onSaved,
  onClearSaved,
  onStartSessionInHome,
}: McpServersSectionInnerProps): ReactNode {
  const state = useSettingsObservable(mcp.state)

  const addSessionSeqRef = useRef(0)
  const editSessionSeqRef = useRef(0)
  // Tracks latest draftVersion per edit session so late async saves never drop newer edits (P2-01).
  const editDraftVersionRef = useRef<Map<number, number>>(new Map())
  // Prevents self-initiated Delete from flashing detached-conflict banner before closeEditSession runs.
  const selfDeletingSessionIdRef = useRef<number | null>(null)

  const [addSession, setAddSession] = useState<AddFormSession | null>(null)
  const [expandedSession, setExpandedSession] = useState<ExpandedEditSession | null>(null)
  const expandedSessionRef = useRef<ExpandedEditSession | null>(null)
  expandedSessionRef.current = expandedSession
  const [searchQuery, setSearchQuery] = useState('')
  const [restartingName, setRestartingName] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [actionNotice, setActionNotice] = useState<string | null>(null)

  const requestedInitialLoadRef = useRef(false)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const actionNoticeSeqRef = useRef(0)
  const mountedRef = useRef(true)

  const clearActionNoticeTimer = (): void => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current)
      noticeTimerRef.current = null
    }
  }

  const clearActionNotice = (): void => {
    clearActionNoticeTimer()
    setActionNotice(null)
  }

  const hasParentSavedNotice = Boolean(onSaved)

  const showTransientNotice = (message: string, notifyParentSaved = true): void => {
    clearActionNoticeTimer()
    if (notifyParentSaved && onSaved) {
      setActionNotice(null)
      onSaved(message)
      return
    }
    setActionNotice(message)
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null
      if (mountedRef.current) {
        setActionNotice(null)
      }
    }, ACTION_NOTICE_DURATION_MS)
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearActionNoticeTimer()
    }
  }, [])

  useEffect(() => {
    if (!requestedInitialLoadRef.current && state.status === 'idle') {
      requestedInitialLoadRef.current = true
      void mcp.refresh().catch(() => {
        // Reflected in state.error.
      })
    }
  }, [mcp, state.status])

  // Determine edit-session attachment strictly from editable rows (`row.editable === true`) so a
  // retained same-name `plugin` or `cleanup-orphaned` runtime row can never unmount an active edit form (R4-6).
  const liveEditableRowForExpanded = expandedSession
    ? (state.servers.find(row => row.name === expandedSession.name && row.editable) ?? null)
    : null
  const isExpandedDetached = Boolean(
    expandedSession &&
      expandedSession.editable &&
      expandedSession.initialConfig &&
      (expandedSession.detached ||
        (selfDeletingSessionIdRef.current !== expandedSession.sessionId &&
          state.status !== 'loading' &&
          liveEditableRowForExpanded === null)),
  )
  const replacementRowForDetached =
    isExpandedDetached && liveEditableRowForExpanded ? liveEditableRowForExpanded : null

  // Permanently detach an active edit session as soon as no editable row remains (Round 4/5 P2 #6).
  useEffect(() => {
    if (!expandedSession) return
    if (selfDeletingSessionIdRef.current === expandedSession.sessionId) return
    if (state.status === 'loading') return
    if (expandedSession.editable && expandedSession.initialConfig) {
      const stillEditable = state.servers.some(
        row => row.name === expandedSession.name && row.editable,
      )
      if (!stillEditable && !expandedSession.detached) {
        setExpandedSession(prev =>
          prev && prev.sessionId === expandedSession.sessionId && !prev.detached
            ? { ...prev, detached: true }
            : prev,
        )
      }
    } else {
      const stillPresent = state.servers.some(row => row.name === expandedSession.name)
      if (!stillPresent) {
        // Non-editable read-only details panel simply closes when server vanishes.
        setExpandedSession(prev =>
          prev && prev.sessionId === expandedSession.sessionId ? null : prev,
        )
      }
    }
  }, [expandedSession, state.servers, state.status])

  const readOnly = !state.writable
  const isAdding = addSession !== null
  const isAnyFormOpen = isAdding || expandedSession !== null
  const adapterReady = state.status === 'ready' && state.error === null

  const existingNames = useMemo(() => state.servers.map(row => row.name), [state.servers])

  const showSearch = state.servers.length > SEARCH_BAR_THRESHOLD
  const normalizedQuery = searchQuery.trim().toLowerCase()
  const visibleServers = useMemo(() => {
    if (!showSearch || !normalizedQuery) return state.servers
    return state.servers.filter(row => {
      if (row.name.toLowerCase().includes(normalizedQuery)) return true
      if (row.transport?.toLowerCase().includes(normalizedQuery)) return true
      // Search strictly against the sanitized summary (never raw args or URL userinfo/query).
      const safeTarget = formatSafeMcpTargetSummary(row.config)
      if (safeTarget && safeTarget.toLowerCase().includes(normalizedQuery)) return true
      return false
    })
  }, [state.servers, showSearch, normalizedQuery])

  const visibleServerNames = useMemo(
    () => new Set(visibleServers.map(row => row.name)),
    [visibleServers],
  )

  type RenderedListEntry =
    | {
        readonly kind: 'server'
        readonly key: string
        readonly row: SettingsMcpServerRow
        readonly activeEdit: ExpandedEditSession | null
        readonly isVisible: boolean
      }
    | {
        readonly kind: 'detached-edit'
        readonly key: string
        readonly session: ExpandedEditSession
        readonly replacementRow: SettingsMcpServerRow | null
      }

  const renderedEntries = useMemo<readonly RenderedListEntry[]>(() => {
    const entries: RenderedListEntry[] = []
    if (expandedSession && isExpandedDetached) {
      entries.push({
        kind: 'detached-edit',
        key: `edit-session:${String(expandedSession.sessionId)}`,
        session: expandedSession,
        replacementRow: replacementRowForDetached,
      })
    }
    for (const row of state.servers) {
      const isAttachedEdit = Boolean(
        expandedSession && !isExpandedDetached && expandedSession.name === row.name,
      )
      const isVisible = !showSearch || !normalizedQuery || visibleServerNames.has(row.name)
      if (!isVisible && !isAttachedEdit) continue
      entries.push({
        kind: 'server',
        key: isAttachedEdit
          ? `edit-session:${String(expandedSession!.sessionId)}`
          : `row:${row.name}`,
        row,
        activeEdit: isAttachedEdit ? expandedSession : null,
        isVisible,
      })
    }
    return entries
  }, [
    state.servers,
    showSearch,
    normalizedQuery,
    visibleServerNames,
    expandedSession,
    isExpandedDetached,
    replacementRowForDetached,
  ])

  const closeEditSession = (sessionId?: number): void => {
    setExpandedSession(prev => {
      if (!prev) return null
      if (sessionId !== undefined && prev.sessionId !== sessionId) return prev
      editDraftVersionRef.current.delete(prev.sessionId)
      return null
    })
  }

  const openAddForm = (initialTransport: SettingsMcpTransport): void => {
    setActionError(null)
    clearActionNotice()
    onClearSaved?.()
    closeEditSession()
    const nextId = ++addSessionSeqRef.current
    setAddSession({ sessionId: nextId, initialTransport })
  }

  const openEditSession = (row: SettingsMcpServerRow): void => {
    setAddSession(null)
    if (expandedSession) {
      editDraftVersionRef.current.delete(expandedSession.sessionId)
    }
    const nextId = ++editSessionSeqRef.current
    editDraftVersionRef.current.set(nextId, 0)
    setExpandedSession({
      name: row.name,
      sessionId: nextId,
      initialConfig: row.config,
      editable: row.editable,
      startFingerprint: computeMcpConfigFingerprint(row.config),
      startRevision: row.revision ?? state.revision,
      detached: false,
    })
  }

  const toggleExpandRow = (row: SettingsMcpServerRow): void => {
    setAddSession(null)
    if (expandedSession && !isExpandedDetached && expandedSession.name === row.name) {
      closeEditSession(expandedSession.sessionId)
    } else {
      openEditSession(row)
    }
  }

  const handleRefresh = (): void => {
    if (refreshing) return
    setActionError(null)
    clearActionNotice()
    setRefreshing(true)
    void mcp
      .refresh()
      .catch(err => {
        if (mountedRef.current) {
          clearActionNotice()
          onClearSaved?.()
          setActionError(sanitizeMcpDiagnosticText(err instanceof Error ? err.message : String(err)))
        }
      })
      .finally(() => {
        if (mountedRef.current) setRefreshing(false)
      })
  }

  const handleRetryRefreshForConflict = async (): Promise<boolean> => {
    try {
      await mcp.refresh()
      const snap = mcp.state.getSnapshot()
      return snap.status === 'ready' && snap.error === null
    } catch {
      return false
    }
  }

  const handleSetCredential = async (ref: string, value: string): Promise<void> => {
    const seq = ++actionNoticeSeqRef.current
    onClearSaved?.()
    try {
      await mcp.setCredential(ref, value)
      if (mountedRef.current && actionNoticeSeqRef.current === seq) {
        onSaved?.(t('settings.mcp.credentials.savedNotice', { ref }))
      }
    } catch (err) {
      actionNoticeSeqRef.current += 1
      if (mountedRef.current) onClearSaved?.()
      throw err
    }
  }

  const handleUnsetCredential = async (ref: string): Promise<void> => {
    const seq = ++actionNoticeSeqRef.current
    onClearSaved?.()
    try {
      await mcp.unsetCredential(ref)
      if (mountedRef.current && actionNoticeSeqRef.current === seq) {
        onSaved?.(t('settings.mcp.credentials.clearedNotice', { ref }))
      }
    } catch (err) {
      actionNoticeSeqRef.current += 1
      if (mountedRef.current) onClearSaved?.()
      throw err
    }
  }

  const handleToggleServer = (row: SettingsMcpServerRow, nextEnabled: boolean): void => {
    const seq = ++actionNoticeSeqRef.current
    setActionError(null)
    clearActionNotice()
    onClearSaved?.()
    void mcp
      .toggleServer(row.name, nextEnabled)
      .then(() => {
        if (mountedRef.current && actionNoticeSeqRef.current === seq) {
          showTransientNotice(t('settings.common.saved'), true)
        }
      })
      .catch(err => {
        actionNoticeSeqRef.current += 1
        if (mountedRef.current) {
          clearActionNotice()
          onClearSaved?.()
          setActionError(sanitizeMcpDiagnosticText(err instanceof Error ? err.message : String(err)))
        }
      })
  }

  const handleProbeServer = (row: SettingsMcpServerRow): void => {
    setActionError(null)
    clearActionNotice()
    void mcp.probeServer(row.name).catch(err => {
      // Silently ignore our own active cancellations (superseded / config-changed / disposed) (P2-06).
      if (isMcpProbeSilentCancellation(err)) return
      if (mountedRef.current) {
        clearActionNotice()
        onClearSaved?.()
        setActionError(sanitizeMcpDiagnosticText(err instanceof Error ? err.message : String(err)))
      }
    })
  }

  const handleRestartServer = (row: SettingsMcpServerRow): void => {
    const seq = ++actionNoticeSeqRef.current
    setActionError(null)
    clearActionNotice()
    onClearSaved?.()
    setRestartingName(row.name)
    void mcp
      .restartServer(row.name)
      .then(() => {
        if (mountedRef.current && actionNoticeSeqRef.current === seq) {
          showTransientNotice(t('settings.mcp.restartedNotice', { name: row.name }), true)
        }
      })
      .catch(err => {
        actionNoticeSeqRef.current += 1
        if (mountedRef.current) {
          clearActionNotice()
          onClearSaved?.()
          setActionError(sanitizeMcpDiagnosticText(err instanceof Error ? err.message : String(err)))
        }
      })
      .finally(() => {
        if (mountedRef.current) {
          setRestartingName(prev => (prev === row.name ? null : prev))
        }
      })
  }

  const handleCreateSubmit = async (
    session: AddFormSession,
    serverName: string,
    draft: SettingsMcpServerDraft,
  ): Promise<void> => {
    const seq = ++actionNoticeSeqRef.current
    onClearSaved?.()
    try {
      await mcp.saveServer(serverName, draft, { isNew: true })
    } catch (err) {
      actionNoticeSeqRef.current += 1
      if (mountedRef.current) onClearSaved?.()
      throw err
    }
    if (mountedRef.current) {
      // Only close Add panel if this exact add session is still active (P2-01).
      setAddSession(prev => (prev?.sessionId === session.sessionId ? null : prev))
      if (actionNoticeSeqRef.current === seq) {
        setActionError(null)
        showTransientNotice(t('settings.common.saved'), true)
      }
    }
  }

  const handleEditSubmit = async (
    session: ExpandedEditSession,
    draft: SettingsMcpServerDraft,
    expectedRevision?: number,
    submitDraftVersion?: number,
  ): Promise<void> => {
    const seq = ++actionNoticeSeqRef.current
    onClearSaved?.()
    try {
      await mcp.saveServer(session.name, draft, {
        isNew: false,
        expectedRevision: expectedRevision ?? session.startRevision ?? state.revision,
      })
    } catch (err) {
      actionNoticeSeqRef.current += 1
      if (mountedRef.current) onClearSaved?.()
      throw err
    }
    if (mountedRef.current) {
      // Only close Edit session if sessionId matches AND no newer draft edit occurred after submit (P2-01).
      const latestVersion = editDraftVersionRef.current.get(session.sessionId) ?? 0
      if (
        expandedSessionRef.current?.sessionId === session.sessionId &&
        (submitDraftVersion === undefined || latestVersion === submitDraftVersion)
      ) {
        closeEditSession(session.sessionId)
      }
      if (actionNoticeSeqRef.current === seq) {
        setActionError(null)
        showTransientNotice(t('settings.common.saved'), true)
      }
    }
  }

  const handleSaveDetachedAsNew = async (
    session: ExpandedEditSession,
    serverName: string,
    draft: SettingsMcpServerDraft,
  ): Promise<void> => {
    const seq = ++actionNoticeSeqRef.current
    onClearSaved?.()
    try {
      await mcp.saveServer(serverName, draft, { isNew: true })
    } catch (err) {
      actionNoticeSeqRef.current += 1
      if (mountedRef.current) onClearSaved?.()
      throw err
    }
    if (mountedRef.current) {
      closeEditSession(session.sessionId)
      if (actionNoticeSeqRef.current === seq) {
        setActionError(null)
        showTransientNotice(t('settings.common.saved'), true)
      }
    }
  }

  const handleRemoveOrReset = async (
    row: SettingsMcpServerRow,
    session: ExpandedEditSession,
    expectedRevision?: number,
  ): Promise<void> => {
    const seq = ++actionNoticeSeqRef.current
    onClearSaved?.()
    selfDeletingSessionIdRef.current = session.sessionId
    try {
      await mcp.removeOrResetServer(row.name, expectedRevision)
      if (mountedRef.current) {
        closeEditSession(session.sessionId)
        if (actionNoticeSeqRef.current === seq) {
          setActionError(null)
          showTransientNotice(
            row.removable
              ? t('settings.mcp.removedNotice', { name: row.name })
              : t('settings.mcp.resetNotice', { name: row.name }),
            true,
          )
        }
      }
    } catch (err) {
      actionNoticeSeqRef.current += 1
      if (mountedRef.current) onClearSaved?.()
      throw err
    } finally {
      if (selfDeletingSessionIdRef.current === session.sessionId) {
        selfDeletingSessionIdRef.current = null
      }
    }
  }

  const handleCreateInSession = (): void => {
    setActionError(null)
    clearActionNotice()
    onClearSaved?.()
    const started = onStartSessionInHome?.({
      prompt: t('settings.mcp.createInSessionPrompt'),
      agentPreset: 'apsis-task',
    })
    if (!started) {
      openAddForm('stdio')
    }
  }

  const showStreamBanner =
    state.streamStatus === 'reconnecting' || state.streamStatus === 'ended'

  return (
    <div className={settingsControlsCss.sectionStack} data-apsis-settings-section="mcp">
      <SettingsSectionHeader
        title={t('settings.mcp.title')}
        subtitle={t('settings.mcp.subtitle')}
        actions={
          state.available && !readOnly ? (
            onStartSessionInHome ? (
              <AiCreateSplitButton
                label={t('settings.mcp.addServer')}
                variant={isAnyFormOpen ? 'default' : 'primary'}
                menuAriaLabel={t('settings.mcp.addMethodAria')}
                primaryTestId="settings-mcp-add-btn"
                menuButtonTestId="settings-mcp-add-menu-btn"
                menuTestId="settings-mcp-add-menu"
                onPrimaryClick={handleCreateInSession}
                items={[
                  {
                    id: 'in-session',
                    label: t('settings.mcp.addInSession'),
                    icon: 'chat',
                    testId: 'settings-mcp-add-in-session',
                    onSelect: handleCreateInSession,
                  },
                  {
                    id: 'manual',
                    label: t('settings.mcp.addManual'),
                    icon: 'manual',
                    disabled: isAdding,
                    testId: 'settings-mcp-add-manual',
                    onSelect: () => openAddForm('stdio'),
                  },
                ]}
              />
            ) : (
              <SettingsButton
                size="sm"
                variant={isAnyFormOpen ? 'default' : 'primary'}
                disabled={isAdding}
                data-testid="settings-mcp-add-btn"
                onClick={() => openAddForm('stdio')}
              >
                {t('settings.mcp.addServer')}
              </SettingsButton>
            )
          ) : undefined
        }
      />

      {showStreamBanner && (
        <SettingsBanner
          tone="warn"
          data-testid="settings-mcp-stream-banner"
          action={
            <SettingsButton
              size="sm"
              disabled={refreshing}
              data-testid="settings-mcp-stream-reconnect"
              onClick={handleRefresh}
            >
              {t('settings.mcp.streamReconnect')}
            </SettingsButton>
          }
        >
          {state.streamStatus === 'reconnecting'
            ? t('settings.mcp.streamDisconnected')
            : t('settings.mcp.streamEnded')}
        </SettingsBanner>
      )}

      {state.error && (
        <SettingsBanner
          tone="danger"
          data-testid="settings-mcp-error-banner"
          action={
            <SettingsButton
              size="sm"
              data-testid="settings-mcp-error-retry"
              onClick={handleRefresh}
            >
              {t('settings.common.retry')}
            </SettingsButton>
          }
        >
          {sanitizeMcpDiagnosticText(state.error)}
        </SettingsBanner>
      )}

      {actionError && (
        <SettingsBanner tone="danger" data-testid="settings-mcp-action-error">
          {`${t('settings.common.errorPrefix')}: ${sanitizeMcpDiagnosticText(actionError)}`}
        </SettingsBanner>
      )}

      {actionNotice && !actionError && (
        <div
          className={css.transientNotice}
          role="status"
          aria-live="polite"
          data-testid="settings-mcp-action-notice"
        >
          <span className={css.transientNoticeDot} aria-hidden="true" />
          <span>{actionNotice}</span>
        </div>
      )}

      {state.status === 'loading' && !state.available && state.servers.length === 0 ? (
        <SettingsEmptyState message={t('settings.common.loading')} />
      ) : !state.available ? (
        <SettingsEmptyState
          message={t('settings.mcp.unavailable')}
          action={
            <SettingsButton
              size="sm"
              disabled={refreshing}
              data-testid="settings-mcp-retry-btn"
              onClick={handleRefresh}
            >
              {t('settings.common.retry')}
            </SettingsButton>
          }
        />
      ) : (
        <>
          {readOnly && (
            <SettingsBanner tone="info" data-testid="settings-mcp-readonly-banner">
              {t('settings.common.readOnly')}
            </SettingsBanner>
          )}

          {/* Inline Add Server Panel */}
          {addSession !== null && (
            <section className={css.formPanel} data-testid="settings-mcp-add-panel">
              <div className={css.formHeader}>
                <h3 className={css.formTitle}>{t('settings.mcp.form.addTitle')}</h3>
              </div>
              <McpServerForm
                key={`add-${String(addSession.sessionId)}`}
                mode="create"
                initialTransport={addSession.initialTransport}
                existingNames={existingNames}
                readOnly={readOnly}
                onRetryRefresh={handleRetryRefreshForConflict}
                adapterReady={adapterReady}
                refreshSuccessSeq={state.refreshSuccessSeq}
                latestRevision={state.revision}
                credentials={state.credentials}
                busyCredentialRefs={state.busyCredentialRefs}
                onDescribeCredentials={mcp.describeCredentials}
                onSetCredential={handleSetCredential}
                onUnsetCredential={handleUnsetCredential}
                suppressLocalSuccessNotice={hasParentSavedNotice}
                onSubmit={(serverName, draft) =>
                  handleCreateSubmit(addSession, serverName, draft)
                }
                onCancel={() =>
                  setAddSession(prev =>
                    prev?.sessionId === addSession.sessionId ? null : prev,
                  )
                }
                t={t}
              />
            </section>
          )}

          {/* Search Bar (only shown when > 6 servers, UX Ruler #7) */}
          {showSearch && (
            <div className={css.searchToolbar}>
              <div className={css.searchInputWrap}>
                <SettingsInput
                  type="search"
                  placeholder={t('settings.mcp.searchPlaceholder')}
                  aria-label={t('settings.mcp.searchPlaceholder')}
                  data-testid="settings-mcp-search"
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                />
              </div>
            </div>
          )}

          {/* Empty State + Stable Server / Detached-Edit List */}
          {state.servers.length === 0 && !isAdding && !isExpandedDetached && (
            <SettingsEmptyState
              message={t('settings.mcp.emptyTitle')}
              action={
                !readOnly ? (
                  <div className={css.emptyActions}>
                    {onStartSessionInHome && (
                      <SettingsButton
                        size="sm"
                        variant="default"
                        data-testid="settings-mcp-empty-add-chat"
                        onClick={handleCreateInSession}
                      >
                        {t('settings.mcp.emptyAddInSession')}
                      </SettingsButton>
                    )}
                    <SettingsButton
                      size="sm"
                      variant="default"
                      data-testid="settings-mcp-empty-add-stdio"
                      onClick={() => openAddForm('stdio')}
                    >
                      {t('settings.mcp.emptyAddStdio')}
                    </SettingsButton>
                    <SettingsButton
                      size="sm"
                      variant="default"
                      data-testid="settings-mcp-empty-add-http"
                      onClick={() => openAddForm('streamable-http')}
                    >
                      {t('settings.mcp.emptyAddHttp')}
                    </SettingsButton>
                  </div>
                ) : undefined
              }
            />
          )}

          {state.servers.length > 0 && visibleServers.length === 0 && showSearch && (
            <SettingsEmptyState message={t('settings.mcp.searchEmpty')} />
          )}

          {renderedEntries.length > 0 && (
            <div className={css.serverList} data-testid="settings-mcp-list">
              {renderedEntries.map(entry => {
                if (entry.kind === 'detached-edit') {
                  const { session, replacementRow } = entry
                  return (
                    <article
                      key={entry.key}
                      className={cx(css.serverItem, css.serverItemExpanded)}
                      data-testid={`settings-mcp-detached-editor-${session.name}`}
                    >
                      <div className={css.serverHead}>
                        <div className={css.serverMain}>
                          <div className={css.serverTitleLine}>
                            <span className={css.serverName}>{session.name}</span>
                            <SettingsBadge tone="danger" dot>
                              {t('settings.mcp.form.detachedBadge')}
                            </SettingsBadge>
                          </div>
                        </div>
                      </div>

                      {null}

                      <div
                        className={css.serverBody}
                        data-testid={`settings-mcp-body-${session.name}`}
                      >
                        <McpServerForm
                          key={`edit-${session.name}-${String(session.sessionId)}`}
                          mode="edit"
                          initialName={session.name}
                          initialConfig={session.initialConfig}
                          onDraftVersionChange={ver => {
                            editDraftVersionRef.current.set(session.sessionId, ver)
                          }}
                          existingNames={existingNames}
                          removable={false}
                          resettable={false}
                          readOnly={readOnly}
                          remoteChanged={false}
                          remotelyDeleted
                          replacementExists={replacementRow !== null}
                          onReloadLatest={
                            replacementRow ? () => openEditSession(replacementRow) : undefined
                          }
                          onDiscardDetached={() => closeEditSession(session.sessionId)}
                          onSaveDetachedAsNew={
                            !existingNames.includes(session.name)
                              ? (srvName, draft) => handleSaveDetachedAsNew(session, srvName, draft)
                              : undefined
                          }
                          onRetryRefresh={handleRetryRefreshForConflict}
                          adapterReady={adapterReady}
                          refreshSuccessSeq={state.refreshSuccessSeq}
                          liveEnabled={session.initialConfig?.enabled ?? true}
                          rowBusy={false}
                          liveFingerprint="none"
                          startRevision={session.startRevision}
                          latestRevision={state.revision}
                          credentials={state.credentials}
                          busyCredentialRefs={state.busyCredentialRefs}
                          onDescribeCredentials={mcp.describeCredentials}
                          onSetCredential={handleSetCredential}
                          onUnsetCredential={handleUnsetCredential}
                          suppressLocalSuccessNotice={hasParentSavedNotice}
                          onSubmit={async () => {}}
                          onCancel={() => closeEditSession(session.sessionId)}
                          t={t}
                        />
                      </div>
                    </article>
                  )
                }

                const { row, activeEdit, isVisible } = entry
                const statusView = resolveServerStatusView(row.status, t)
                const sourceLabel = resolveSourceBadgeLabel(row.source, t)
                const targetSummary = formatSafeMcpTargetSummary(row.config)
                const isExpanded = activeEdit !== null
                const liveFingerprint = computeMcpConfigFingerprint(row.config)
                const remoteChanged = Boolean(
                  activeEdit &&
                    row.config &&
                    liveFingerprint !== activeEdit.startFingerprint,
                )
                const cleanupFailed = statusView.cleanupFailed || hasMcpCleanupFailure(row.status)
                const isOrphaned = row.source === 'cleanup-orphaned'
                const canProbe = !isOrphaned && !cleanupFailed
                const canRestart = !isOrphaned && !cleanupFailed && row.enabled
                const isRestarting = restartingName === row.name

                return (
                  <article
                    key={entry.key}
                    hidden={!isVisible}
                    className={cx(
                      css.serverItem,
                      isExpanded && css.serverItemExpanded,
                      !isVisible && css.serverItemHidden,
                    )}
                    data-testid={`settings-mcp-row-${row.name}`}
                  >
                    <div className={css.serverHead}>
                      <div className={css.serverMain}>
                        <div className={css.serverTitleLine}>
                          <span className={css.serverName}>{row.name}</span>
                          {row.transport && (
                            <span className={css.transportTag}>
                              {row.transport === 'streamable-http'
                                ? t('settings.mcp.transport.http')
                                : t('settings.mcp.transport.stdio')}
                            </span>
                          )}
                          {sourceLabel && (
                            <SettingsBadge
                              tone={row.source === 'cleanup-orphaned' ? 'danger' : 'neutral'}
                            >
                              {sourceLabel}
                            </SettingsBadge>
                          )}
                          <SettingsBadge tone={statusView.tone} dot>
                            {statusView.label}
                          </SettingsBadge>
                        </div>

                        {targetSummary && (
                          <span
                            className={css.serverSub}
                            title={targetSummary}
                            data-testid={`settings-mcp-summary-${row.name}`}
                          >
                            {targetSummary}
                          </span>
                        )}

                        {statusView.diagnostic && (
                          <span
                            className={
                              statusView.diagnosticTone === 'warn'
                                ? css.serverDiagnosticWarn
                                : css.serverDiagnostic
                            }
                            data-testid={`settings-mcp-diagnostic-${row.name}`}
                          >
                            {statusView.diagnostic}
                          </span>
                        )}
                      </div>

                      <div className={css.serverActions}>
                        {!isOrphaned && (
                          <SettingsButton
                            size="sm"
                            variant="default"
                            disabled={!canProbe || row.probing || row.busy}
                            data-testid={`settings-mcp-test-${row.name}`}
                            onClick={() => handleProbeServer(row)}
                          >
                            {row.probing
                              ? t('settings.mcp.action.testing')
                              : t('settings.mcp.action.test')}
                          </SettingsButton>
                        )}

                        {!isOrphaned && (
                          <SettingsButton
                            size="sm"
                            variant="default"
                            disabled={!canRestart || row.busy || isRestarting}
                            data-testid={`settings-mcp-restart-${row.name}`}
                            onClick={() => handleRestartServer(row)}
                          >
                            {isRestarting
                              ? t('settings.mcp.action.restarting')
                              : t('settings.mcp.action.restart')}
                          </SettingsButton>
                        )}

                        <SettingsButton
                          size="sm"
                          variant="default"
                          data-testid={`settings-mcp-expand-${row.name}`}
                          onClick={() => toggleExpandRow(row)}
                        >
                          {isExpanded
                            ? t('settings.mcp.action.collapse')
                            : row.editable
                              ? t('settings.mcp.action.edit')
                              : t('settings.mcp.action.details')}
                        </SettingsButton>

                        {row.editable && (
                          <SettingsToggle
                            checked={row.enabled}
                            disabled={readOnly || row.busy || cleanupFailed}
                            ariaLabel={t('settings.mcp.toggleAria', { name: row.name })}
                            data-testid={`settings-mcp-toggle-${row.name}`}
                            onChange={next => handleToggleServer(row, next)}
                          />
                        )}
                      </div>
                    </div>

                    {row.latestProbe ? (
                      <ProbeResultStrip
                        serverName={row.name}
                        probe={row.latestProbe}
                        onDismiss={
                          mcp.clearProbeResult
                            ? () => mcp.clearProbeResult?.(row.name)
                            : undefined
                        }
                        t={t}
                      />
                    ) : null}

                    {isExpanded && activeEdit && (
                      <div className={css.serverBody} data-testid={`settings-mcp-body-${row.name}`}>
                        {row.editable && activeEdit.initialConfig ? (
                          <McpServerForm
                            key={`edit-${row.name}-${String(activeEdit.sessionId)}`}
                            mode="edit"
                            initialName={row.name}
                            initialConfig={activeEdit.initialConfig}
                            onDraftVersionChange={ver => {
                              editDraftVersionRef.current.set(activeEdit.sessionId, ver)
                            }}
                            existingNames={existingNames}
                            removable={row.removable}
                            resettable={row.resettable}
                            readOnly={readOnly}
                            remoteChanged={remoteChanged}
                            onReloadLatest={() => openEditSession(row)}
                            onRetryRefresh={handleRetryRefreshForConflict}
                            adapterReady={adapterReady}
                            refreshSuccessSeq={state.refreshSuccessSeq}
                            liveEnabled={row.enabled}
                            rowBusy={row.busy}
                            liveFingerprint={liveFingerprint}
                            startRevision={activeEdit.startRevision}
                            latestRevision={row.revision ?? state.revision}
                            credentials={state.credentials}
                            busyCredentialRefs={state.busyCredentialRefs}
                            onDescribeCredentials={mcp.describeCredentials}
                            onSetCredential={handleSetCredential}
                            onUnsetCredential={handleUnsetCredential}
                            suppressLocalSuccessNotice={hasParentSavedNotice}
                            onSubmit={(_, draft, expectedRev, submitDraftVer) =>
                              handleEditSubmit(activeEdit, draft, expectedRev, submitDraftVer)
                            }
                            onRemoveOrReset={expectedRev =>
                              handleRemoveOrReset(row, activeEdit, expectedRev)
                            }
                            onCancel={() => closeEditSession(activeEdit.sessionId)}
                            t={t}
                          />
                        ) : (
                          <p className={css.readonlyNote}>
                            {isOrphaned
                              ? t('settings.mcp.form.orphanedNote')
                              : t('settings.mcp.form.pluginReadonlyNote')}
                          </p>
                        )}
                      </div>
                    )}
                  </article>
                )
              })}
            </div>
          )}
        </>
      )}
    </div>
  )
}
