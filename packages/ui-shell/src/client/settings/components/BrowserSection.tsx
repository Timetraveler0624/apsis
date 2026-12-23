import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import type { ApsisShellLocaleKey, ShellTranslate } from '../../i18n.js'
import { canPickLocalFile, pickLocalFile } from '../../shared/local-path-picker.js'
import type {
  SettingsBrowserCdpTestResult,
  SettingsBrowserFormValues,
  SettingsBrowserRunMode,
  SettingsBrowserSectionAdapter,
  SettingsBrowserStatus,
} from '../types.js'
import opsCss from './OpsSections.module.css'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsDisclosure,
  SettingsEmptyState,
  SettingsInput,
  SettingsRow,
  SettingsSectionHeader,
  SettingsToggle,
  settingsControlsCss,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsBadgeProps,
  type SettingsSectionProps,
} from './SettingsControls.js'

type BrowserFieldName = keyof SettingsBrowserFormValues
type BrowserTextFieldName =
  | 'idleTimeoutMinutes'
  | 'viewportWidth'
  | 'viewportHeight'
  | 'executablePath'
  | 'customCdpUrl'
type BrowserFieldErrorKey =
  | 'idleTimeoutMinutes'
  | 'viewportWidth'
  | 'viewportHeight'
  | 'customCdpUrl'

const IDLE_TIMEOUT_MIN = 1
const IDLE_TIMEOUT_MAX = 240
const VIEWPORT_WIDTH_MIN = 360
const VIEWPORT_WIDTH_MAX = 3840
const VIEWPORT_HEIGHT_MIN = 320
const VIEWPORT_HEIGHT_MAX = 2160

function resolveBrowserStatusMeta(status: SettingsBrowserStatus): {
  readonly tone: SettingsBadgeProps['tone']
  readonly labelKey: ApsisShellLocaleKey
} {
  switch (status) {
    case 'running':
      return { tone: 'success', labelKey: 'settings.browser.status.running' }
    case 'paused_for_human':
      return { tone: 'warm', labelKey: 'settings.browser.status.pausedForHuman' }
    case 'starting':
      return { tone: 'neutral', labelKey: 'settings.browser.status.starting' }
    case 'error':
      return { tone: 'danger', labelKey: 'settings.browser.status.error' }
    default:
      return { tone: 'neutral', labelKey: 'settings.browser.status.idle' }
  }
}

function resolveBrowserModeKey(mode: SettingsBrowserRunMode): ApsisShellLocaleKey {
  switch (mode) {
    case 'visible':
      return 'settings.browser.mode.visible'
    case 'remote_cdp':
      return 'settings.browser.mode.remoteCdp'
    default:
      return 'settings.browser.mode.headless'
  }
}

function parseIntegerInRange(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const num = Number(trimmed)
  if (!Number.isSafeInteger(num) || num < min || num > max) return null
  return num
}

function isValidOptionalCdpUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return true
  try {
    const parsed = new URL(trimmed)
    return (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'ws:' ||
      parsed.protocol === 'wss:'
    )
  } catch {
    return false
  }
}

interface BrowserPendingEntry {
  readonly seq: number
  readonly value: SettingsBrowserFormValues[BrowserFieldName]
}

interface BrowserAdapterWriteQueue {
  tail: Promise<void>
  inFlight: number
  writeSeq: number
  readonly pending: Partial<Record<BrowserFieldName, BrowserPendingEntry>>
  readonly errors: Partial<Record<BrowserFieldName, string>>
  readonly listeners: Set<() => void>
}

const browserWriteQueues = new WeakMap<SettingsBrowserSectionAdapter, BrowserAdapterWriteQueue>()

function getBrowserWriteQueue(browser: SettingsBrowserSectionAdapter): BrowserAdapterWriteQueue {
  let queue = browserWriteQueues.get(browser)
  if (!queue) {
    queue = {
      tail: Promise.resolve(),
      inFlight: 0,
      writeSeq: 0,
      pending: {},
      errors: {},
      listeners: new Set(),
    }
    browserWriteQueues.set(browser, queue)
  }
  return queue
}

function notifyBrowserWriteQueue(queue: BrowserAdapterWriteQueue): void {
  for (const listener of queue.listeners) {
    listener()
  }
}

function isBrowserTextField(field: BrowserFieldName): field is BrowserTextFieldName {
  return (
    field === 'idleTimeoutMinutes' ||
    field === 'viewportWidth' ||
    field === 'viewportHeight' ||
    field === 'executablePath' ||
    field === 'customCdpUrl'
  )
}

export function formatBrowserErrorMessage(
  rawError: string,
  t: ShellTranslate,
  context: 'cdp' | 'general' = 'cdp',
): string {
  const trimmed = rawError.trim()
  if (!trimmed) {
    return t('settings.common.errorPrefix')
  }
  // Remote CDP-specific troubleshooting hints apply strictly to remote CDP probing;
  // general host/config errors preserve their concrete server message instead of
  // mislabeling field names like "idleTimeoutMinutes" or host network faults as CDP issues (P2-03).
  if (context !== 'cdp') {
    return trimmed
  }
  if (/\b(?:err_invalid_url|invalid url)\b|failed to parse url/i.test(trimmed)) {
    return t('settings.browser.error.invalidUrl')
  }
  if (/\b(?:enotfound|eai_again|err_name_not_resolved)\b|getaddrinfo/i.test(trimmed)) {
    return t('settings.browser.error.hostNotFound')
  }
  if (
    /\b(?:etimedout|aborterror|err_connection_timed_out|timed?\s+out|timeout)\b|the operation was aborted/i.test(
      trimmed,
    )
  ) {
    return t('settings.browser.error.timeout')
  }
  if (
    /(?:^|[^\d.])(?:http\s+)?(?:401|403)(?=$|[^\d])|\bunauthorized\b|\bforbidden\b/i.test(
      trimmed,
    )
  ) {
    return t('settings.browser.error.unauthorized')
  }
  if (/(?:^|[^\d.])(?:http\s+)?404(?=$|[^\d])|\bnot found\b/i.test(trimmed)) {
    return t('settings.browser.error.notFound')
  }
  if (
    /fetch failed|\b(?:econnrefused|err_connection_refused|econnreset|ehostunreach|enetunreach)\b|connection refused/i.test(
      trimmed,
    )
  ) {
    return t('settings.browser.error.connectionRefused')
  }
  return trimmed
}

interface ScopedBrowserCdpResult {
  readonly testedUrl: string
  readonly result: SettingsBrowserCdpTestResult
}

export function BrowserSection({
  adapter,
  t: explicitT,
  onSaved,
  onClearSaved,
}: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const state = useSettingsObservable(adapter.browser.state)
  const { formValues, snapshot } = state
  const writeQueue = getBrowserWriteQueue(adapter.browser)

  const readEffectiveField = <K extends BrowserFieldName>(
    field: K,
    snapFormValues: SettingsBrowserFormValues = adapter.browser.state.getSnapshot().formValues,
  ): SettingsBrowserFormValues[K] => {
    const pending = writeQueue.pending[field]
    if (pending) {
      return pending.value as SettingsBrowserFormValues[K]
    }
    return snapFormValues[field]
  }

  const [queueTick, setQueueTick] = useState(0)
  const [idleMinutesDraft, setIdleMinutesDraft] = useState(() =>
    String(readEffectiveField('idleTimeoutMinutes', formValues)),
  )
  const [viewportWidthDraft, setViewportWidthDraft] = useState(() =>
    String(readEffectiveField('viewportWidth', formValues)),
  )
  const [viewportHeightDraft, setViewportHeightDraft] = useState(() =>
    String(readEffectiveField('viewportHeight', formValues)),
  )
  const [executablePathDraft, setExecutablePathDraft] = useState(() =>
    String(readEffectiveField('executablePath', formValues)),
  )
  const [pickingExecutable, setPickingExecutable] = useState(false)
  const canPickFile = canPickLocalFile()
  const [customCdpUrlDraft, setCustomCdpUrlDraft] = useState(() =>
    String(readEffectiveField('customCdpUrl', formValues)),
  )
  const draftValuesRef = useRef<Record<BrowserTextFieldName, string>>({
    idleTimeoutMinutes: idleMinutesDraft,
    viewportWidth: viewportWidthDraft,
    viewportHeight: viewportHeightDraft,
    executablePath: executablePathDraft,
    customCdpUrl: customCdpUrlDraft,
  })
  draftValuesRef.current.idleTimeoutMinutes = idleMinutesDraft
  draftValuesRef.current.viewportWidth = viewportWidthDraft
  draftValuesRef.current.viewportHeight = viewportHeightDraft
  draftValuesRef.current.executablePath = executablePathDraft
  draftValuesRef.current.customCdpUrl = customCdpUrlDraft

  const [busyTarget, setBusyTarget] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<BrowserFieldErrorKey, string>>>({})
  const [cdpResultState, setCdpResultState] = useState<ScopedBrowserCdpResult | null>(null)

  const requestedInitialLoadRef = useRef(false)
  const mountedRef = useRef(true)
  const latestFormValuesRef = useRef(formValues)
  latestFormValuesRef.current = formValues

  const dirtyFieldsRef = useRef<Set<BrowserTextFieldName>>(new Set())
  const draftVersionRef = useRef<Record<BrowserTextFieldName, number>>({
    idleTimeoutMinutes: 0,
    viewportWidth: 0,
    viewportHeight: 0,
    executablePath: 0,
    customCdpUrl: 0,
  })
  const feedbackSeqRef = useRef(0)
  const cdpTestSeqRef = useRef(0)
  const blockedTestAfterInvalidBlurRef = useRef(false)
  const cdpTestClickIntentRef = useRef<{ readonly draft: string; readonly version: number } | null>(
    null,
  )
  const skipNextBlurFieldRef = useRef<BrowserTextFieldName | null>(null)

  useEffect(() => {
    mountedRef.current = true
    const onQueueChange = (): void => {
      if (mountedRef.current) {
        setQueueTick(n => n + 1)
      }
    }
    writeQueue.listeners.add(onQueueChange)
    return () => {
      mountedRef.current = false
      writeQueue.listeners.delete(onQueueChange)
    }
  }, [writeQueue])

  useEffect(() => {
    if (!requestedInitialLoadRef.current && state.status !== 'loading' && !state.snapshot) {
      requestedInitialLoadRef.current = true
      void adapter.browser.refresh().catch(() => {
        // Reflected in adapter.browser.state
      })
    }
  }, [adapter.browser, state.status, state.snapshot])

  useEffect(() => {
    if (!writeQueue.pending.idleTimeoutMinutes && !dirtyFieldsRef.current.has('idleTimeoutMinutes')) {
      setIdleMinutesDraft(String(formValues.idleTimeoutMinutes))
    }
  }, [formValues.idleTimeoutMinutes, queueTick, writeQueue])

  useEffect(() => {
    if (!writeQueue.pending.viewportWidth && !dirtyFieldsRef.current.has('viewportWidth')) {
      setViewportWidthDraft(String(formValues.viewportWidth))
    }
  }, [formValues.viewportWidth, queueTick, writeQueue])

  useEffect(() => {
    if (!writeQueue.pending.viewportHeight && !dirtyFieldsRef.current.has('viewportHeight')) {
      setViewportHeightDraft(String(formValues.viewportHeight))
    }
  }, [formValues.viewportHeight, queueTick, writeQueue])

  useEffect(() => {
    if (!writeQueue.pending.executablePath && !dirtyFieldsRef.current.has('executablePath')) {
      setExecutablePathDraft(formValues.executablePath)
    }
  }, [formValues.executablePath, queueTick, writeQueue])

  useEffect(() => {
    if (!writeQueue.pending.customCdpUrl && !dirtyFieldsRef.current.has('customCdpUrl')) {
      setCustomCdpUrlDraft(formValues.customCdpUrl)
    }
  }, [formValues.customCdpUrl, queueTick, writeQueue])

  const effectiveEnabled = readEffectiveField('enabled', formValues)
  const effectiveDefaultHeadless = readEffectiveField('defaultHeadless', formValues)
  const readOnly = !state.writable
  const isDisabled = !effectiveEnabled

  useEffect(() => {
    if (isDisabled) {
      cdpTestSeqRef.current += 1
      setCdpResultState(null)
    }
  }, [isDisabled])

  const effectiveCustomCdpUrl = readEffectiveField('customCdpUrl', formValues)

  useEffect(() => {
    if (
      cdpResultState &&
      cdpResultState.testedUrl !== effectiveCustomCdpUrl.trim() &&
      !dirtyFieldsRef.current.has('customCdpUrl')
    ) {
      cdpTestSeqRef.current += 1
      setCdpResultState(null)
    }
  }, [cdpResultState, effectiveCustomCdpUrl, queueTick])

  const enabledId = useId()
  const headlessId = useId()
  const idleTimeoutId = useId()
  const idleTimeoutErrorId = useId()
  const viewportWidthId = useId()
  const viewportWidthErrorId = useId()
  const viewportHeightId = useId()
  const viewportHeightErrorId = useId()
  const executablePathId = useId()
  const customCdpUrlId = useId()
  const customCdpUrlErrorId = useId()

  const invalidateCdpResult = (): void => {
    cdpTestSeqRef.current += 1
    setCdpResultState(null)
  }

  const bumpFeedbackSeq = (): number => {
    feedbackSeqRef.current += 1
    return feedbackSeqRef.current
  }

  const setFieldError = (field: BrowserFieldErrorKey, message: string): void => {
    setFieldErrors(prev => (prev[field] === message ? prev : { ...prev, [field]: message }))
  }

  const clearFieldError = (field: BrowserFieldErrorKey): void => {
    setFieldErrors(prev => {
      if (!(field in prev)) return prev
      const next = { ...prev }
      delete next[field]
      return next
    })
  }

  const setWriteError = (field: BrowserFieldName, message: string): void => {
    if (writeQueue.errors[field] === message) return
    writeQueue.errors[field] = message
    notifyBrowserWriteQueue(writeQueue)
  }

  const clearWriteError = (field: BrowserFieldName): void => {
    if (!(field in writeQueue.errors)) return
    delete writeQueue.errors[field]
    notifyBrowserWriteQueue(writeQueue)
  }

  const clearAllWriteErrors = (): void => {
    const keys = Object.keys(writeQueue.errors) as BrowserFieldName[]
    if (keys.length === 0) return
    for (const k of keys) delete writeQueue.errors[k]
    notifyBrowserWriteQueue(writeQueue)
  }

  const getEffectiveValue = <K extends BrowserFieldName>(
    field: K,
  ): SettingsBrowserFormValues[K] => {
    return readEffectiveField(field, latestFormValuesRef.current)
  }

  const getLiveEffectiveEnabled = (): boolean => {
    const snap = adapter.browser.state.getSnapshot()
    return Boolean(readEffectiveField('enabled', snap.formValues))
  }

  const syncFieldDraft = (
    field: BrowserFieldName,
    value: SettingsBrowserFormValues[BrowserFieldName],
  ): void => {
    const strVal = String(value)
    switch (field) {
      case 'idleTimeoutMinutes':
        draftValuesRef.current.idleTimeoutMinutes = strVal
        setIdleMinutesDraft(strVal)
        break
      case 'viewportWidth':
        draftValuesRef.current.viewportWidth = strVal
        setViewportWidthDraft(strVal)
        break
      case 'viewportHeight':
        draftValuesRef.current.viewportHeight = strVal
        setViewportHeightDraft(strVal)
        break
      case 'executablePath':
        draftValuesRef.current.executablePath = strVal
        setExecutablePathDraft(strVal)
        break
      case 'customCdpUrl':
        draftValuesRef.current.customCdpUrl = strVal
        setCustomCdpUrlDraft(strVal)
        break
      default:
        break
    }
  }

  const markTextDraftEdited = (field: BrowserTextFieldName, nextValue: string): void => {
    draftValuesRef.current[field] = nextValue
    dirtyFieldsRef.current.add(field)
    draftVersionRef.current[field] += 1
    blockedTestAfterInvalidBlurRef.current = false
    clearWriteError(field)
    bumpFeedbackSeq()
    onClearSaved?.()
  }

  const enqueueWrite = (task: () => Promise<void>): Promise<void> => {
    const execute = async (): Promise<void> => {
      try {
        await task()
      } finally {
        writeQueue.inFlight = Math.max(0, writeQueue.inFlight - 1)
      }
    }
    writeQueue.inFlight += 1
    if (writeQueue.inFlight === 1) {
      const promise = execute()
      writeQueue.tail = promise
      return promise
    }
    const promise = writeQueue.tail.then(execute, execute)
    writeQueue.tail = promise
    return promise
  }

  const commitField = <K extends BrowserFieldName>(
    field: K,
    nextValue: SettingsBrowserFormValues[K],
    capturedDraftVersion?: number,
  ): void => {
    const liveSnap = adapter.browser.state.getSnapshot()
    if (!liveSnap.writable) return
    if (field !== 'enabled' && !getLiveEffectiveEnabled()) return
    const currentEffective = readEffectiveField(field, liveSnap.formValues)
    if (nextValue === currentEffective) return

    const seq = ++writeQueue.writeSeq
    writeQueue.pending[field] = { seq, value: nextValue }
    notifyBrowserWriteQueue(writeQueue)

    const capturedFeedbackSeq = bumpFeedbackSeq()
    if (field !== 'customCdpUrl') {
      blockedTestAfterInvalidBlurRef.current = false
    }
    clearWriteError(field)
    setActionError(null)
    onClearSaved?.()
    if (field === 'enabled' && nextValue === false) {
      dirtyFieldsRef.current.clear()
      setFieldErrors({})
      clearAllWriteErrors()
      invalidateCdpResult()
    }

    void enqueueWrite(async () => {
      // Re-check effective enabled state against already-committed authoritative state (and any
      // earlier queued disable with seq < current seq), so a LATER disable toggle in the queue
      // never retroactively drops an already-queued valid field edit (P1-01), while still
      // guarding against external disable or an earlier queued disable (P2-03).
      if (field !== 'enabled') {
        const snapNow = adapter.browser.state.getSnapshot()
        const pendingEnabled = writeQueue.pending.enabled
        const earlierPendingDisable =
          pendingEnabled !== undefined && pendingEnabled.seq < seq && pendingEnabled.value === false
        if (!snapNow.writable || !snapNow.formValues.enabled || earlierPendingDisable) {
          if (writeQueue.pending[field]?.seq === seq) {
            delete writeQueue.pending[field]
            notifyBrowserWriteQueue(writeQueue)
          }
          if (mountedRef.current && isBrowserTextField(field)) {
            const latestDraftVer = draftVersionRef.current[field]
            if (
              !writeQueue.pending[field] &&
              !dirtyFieldsRef.current.has(field) &&
              (capturedDraftVersion === undefined || latestDraftVer === capturedDraftVersion)
            ) {
              syncFieldDraft(field, snapNow.formValues[field])
            }
          }
          return
        }
      }

      try {
        await adapter.browser.updateField(field, nextValue)
        const isLatestForField = writeQueue.pending[field]?.seq === seq
        if (isLatestForField) {
          delete writeQueue.pending[field]
          delete writeQueue.errors[field]
          notifyBrowserWriteQueue(writeQueue)
        }
        if (!mountedRef.current) return
        if (isLatestForField) {
          // Resync to authoritative adapter value in case an external update arrived mid-write (P1-02).
          if (isBrowserTextField(field)) {
            const latestDraftVer = draftVersionRef.current[field]
            if (
              !dirtyFieldsRef.current.has(field) &&
              (capturedDraftVersion === undefined || latestDraftVer === capturedDraftVersion)
            ) {
              syncFieldDraft(field, adapter.browser.state.getSnapshot().formValues[field])
            }
          }
          if (feedbackSeqRef.current === capturedFeedbackSeq) {
            onSaved?.()
          }
        }
      } catch (err) {
        const isLatestForField = writeQueue.pending[field]?.seq === seq
        const errMessage = err instanceof Error ? err.message : String(err)
        if (isLatestForField) {
          delete writeQueue.pending[field]
          // Record failure on the shared adapter queue even if the originating instance unmounted
          // so a remounted BrowserSection surfaces the rollback error instead of dropping it (R3 P2-02).
          const stillUneditedInThisMount =
            !mountedRef.current ||
            !isBrowserTextField(field) ||
            (!dirtyFieldsRef.current.has(field) &&
              (capturedDraftVersion === undefined ||
                draftVersionRef.current[field] === capturedDraftVersion))
          if (stillUneditedInThisMount) {
            writeQueue.errors[field] = errMessage
          }
          notifyBrowserWriteQueue(writeQueue)
        }
        if (!mountedRef.current) return
        if (isLatestForField) {
          if (isBrowserTextField(field)) {
            const latestDraftVer = draftVersionRef.current[field]
            // Never clobber newer user edits with an older failed write rollback (P2-01).
            if (
              !dirtyFieldsRef.current.has(field) &&
              (capturedDraftVersion === undefined || latestDraftVer === capturedDraftVersion)
            ) {
              const authoritative = adapter.browser.state.getSnapshot().formValues[field]
              syncFieldDraft(field, authoritative)
              if (field === 'customCdpUrl') {
                invalidateCdpResult()
              }
            }
          }
          if (writeQueue.errors[field] === errMessage) {
            onClearSaved?.()
          }
        }
      }
    })
  }

  const runAction = async (target: string, fn: () => Promise<void>): Promise<void> => {
    const capturedFeedbackSeq = bumpFeedbackSeq()
    setActionError(null)
    onClearSaved?.()
    setBusyTarget(target)
    try {
      await fn()
    } catch (err) {
      if (mountedRef.current && feedbackSeqRef.current === capturedFeedbackSeq) {
        onClearSaved?.()
        setActionError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (mountedRef.current) {
        setBusyTarget(prev => (prev === target ? null : prev))
      }
    }
  }

  const commitIdleTimeout = (): void => {
    if (readOnly || isDisabled) return
    if (!dirtyFieldsRef.current.has('idleTimeoutMinutes')) return
    const parsed = parseIntegerInRange(
      draftValuesRef.current.idleTimeoutMinutes,
      IDLE_TIMEOUT_MIN,
      IDLE_TIMEOUT_MAX,
    )
    if (parsed === null) {
      dirtyFieldsRef.current.delete('idleTimeoutMinutes')
      syncFieldDraft('idleTimeoutMinutes', getEffectiveValue('idleTimeoutMinutes'))
      setFieldError(
        'idleTimeoutMinutes',
        t('settings.browser.invalidRange', {
          min: IDLE_TIMEOUT_MIN,
          max: IDLE_TIMEOUT_MAX,
        }),
      )
      bumpFeedbackSeq()
      onClearSaved?.()
      return
    }
    const capturedVersion = draftVersionRef.current.idleTimeoutMinutes
    dirtyFieldsRef.current.delete('idleTimeoutMinutes')
    clearFieldError('idleTimeoutMinutes')
    syncFieldDraft('idleTimeoutMinutes', parsed)
    commitField('idleTimeoutMinutes', parsed, capturedVersion)
  }

  const commitViewportWidth = (): void => {
    if (readOnly || isDisabled) return
    if (!dirtyFieldsRef.current.has('viewportWidth')) return
    const parsed = parseIntegerInRange(
      draftValuesRef.current.viewportWidth,
      VIEWPORT_WIDTH_MIN,
      VIEWPORT_WIDTH_MAX,
    )
    if (parsed === null) {
      dirtyFieldsRef.current.delete('viewportWidth')
      syncFieldDraft('viewportWidth', getEffectiveValue('viewportWidth'))
      setFieldError(
        'viewportWidth',
        t('settings.browser.invalidRange', {
          min: VIEWPORT_WIDTH_MIN,
          max: VIEWPORT_WIDTH_MAX,
        }),
      )
      bumpFeedbackSeq()
      onClearSaved?.()
      return
    }
    const capturedVersion = draftVersionRef.current.viewportWidth
    dirtyFieldsRef.current.delete('viewportWidth')
    clearFieldError('viewportWidth')
    syncFieldDraft('viewportWidth', parsed)
    commitField('viewportWidth', parsed, capturedVersion)
  }

  const commitViewportHeight = (): void => {
    if (readOnly || isDisabled) return
    if (!dirtyFieldsRef.current.has('viewportHeight')) return
    const parsed = parseIntegerInRange(
      draftValuesRef.current.viewportHeight,
      VIEWPORT_HEIGHT_MIN,
      VIEWPORT_HEIGHT_MAX,
    )
    if (parsed === null) {
      dirtyFieldsRef.current.delete('viewportHeight')
      syncFieldDraft('viewportHeight', getEffectiveValue('viewportHeight'))
      setFieldError(
        'viewportHeight',
        t('settings.browser.invalidRange', {
          min: VIEWPORT_HEIGHT_MIN,
          max: VIEWPORT_HEIGHT_MAX,
        }),
      )
      bumpFeedbackSeq()
      onClearSaved?.()
      return
    }
    const capturedVersion = draftVersionRef.current.viewportHeight
    dirtyFieldsRef.current.delete('viewportHeight')
    clearFieldError('viewportHeight')
    syncFieldDraft('viewportHeight', parsed)
    commitField('viewportHeight', parsed, capturedVersion)
  }

  const commitExecutablePath = (): void => {
    if (readOnly || isDisabled) return
    if (!dirtyFieldsRef.current.has('executablePath')) return
    const capturedVersion = draftVersionRef.current.executablePath
    dirtyFieldsRef.current.delete('executablePath')
    const trimmed = draftValuesRef.current.executablePath.trim()
    syncFieldDraft('executablePath', trimmed)
    commitField('executablePath', trimmed, capturedVersion)
  }

  const commitCustomCdpUrl = (source: 'blur' | 'enter' = 'blur'): void => {
    if (readOnly || isDisabled) return
    if (!dirtyFieldsRef.current.has('customCdpUrl')) return
    const trimmed = draftValuesRef.current.customCdpUrl.trim()
    if (!isValidOptionalCdpUrl(trimmed)) {
      dirtyFieldsRef.current.delete('customCdpUrl')
      // Only guard an immediate blur->click Test sequence; Enter rollback must not swallow a later deliberate Test click (R2 P2-02).
      blockedTestAfterInvalidBlurRef.current = source === 'blur'
      syncFieldDraft('customCdpUrl', getEffectiveValue('customCdpUrl'))
      setFieldError('customCdpUrl', t('settings.browser.invalidCdpUrl'))
      invalidateCdpResult()
      bumpFeedbackSeq()
      onClearSaved?.()
      return
    }
    const capturedVersion = draftVersionRef.current.customCdpUrl
    dirtyFieldsRef.current.delete('customCdpUrl')
    blockedTestAfterInvalidBlurRef.current = false
    clearFieldError('customCdpUrl')
    syncFieldDraft('customCdpUrl', trimmed)
    commitField('customCdpUrl', trimmed, capturedVersion)
  }

  const commitTextField = (
    field: BrowserTextFieldName,
    source: 'blur' | 'enter' = 'blur',
  ): void => {
    switch (field) {
      case 'idleTimeoutMinutes':
        commitIdleTimeout()
        break
      case 'viewportWidth':
        commitViewportWidth()
        break
      case 'viewportHeight':
        commitViewportHeight()
        break
      case 'executablePath':
        commitExecutablePath()
        break
      case 'customCdpUrl':
        commitCustomCdpUrl(source)
        break
    }
  }

  const revertTextField = (field: BrowserTextFieldName): void => {
    dirtyFieldsRef.current.delete(field)
    if (field === 'customCdpUrl') {
      blockedTestAfterInvalidBlurRef.current = false
    }
    syncFieldDraft(field, getEffectiveValue(field))
    if (field !== 'executablePath') {
      clearFieldError(field)
    }
  }

  const handleFieldFocus = (field: BrowserTextFieldName): void => {
    if (skipNextBlurFieldRef.current === field) {
      skipNextBlurFieldRef.current = null
    }
    if (field === 'customCdpUrl') {
      blockedTestAfterInvalidBlurRef.current = false
    }
  }

  const handleFieldBlur = (field: BrowserTextFieldName): void => {
    if (skipNextBlurFieldRef.current === field) {
      skipNextBlurFieldRef.current = null
      return
    }
    commitTextField(field, 'blur')
  }

  const handleFieldKeyDown = (
    field: BrowserTextFieldName,
    event: ReactKeyboardEvent<HTMLInputElement>,
  ): void => {
    const nativeEv = event.nativeEvent as
      | (KeyboardEvent & { readonly keyCode?: number })
      | undefined
    if (nativeEv?.isComposing || nativeEv?.keyCode === 229) return
    if (event.key === 'Enter') {
      event.preventDefault()
      commitTextField(field, 'enter')
      skipNextBlurFieldRef.current = field
      event.currentTarget?.blur?.()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      revertTextField(field)
      skipNextBlurFieldRef.current = field
      event.currentTarget?.blur?.()
    }
  }

  const handleTestRemoteCdpMouseDown = (): void => {
    cdpTestClickIntentRef.current = {
      draft: draftValuesRef.current.customCdpUrl.trim(),
      version: draftVersionRef.current.customCdpUrl,
    }
  }

  const handleTestRemoteCdp = (): void => {
    const clickIntent = cdpTestClickIntentRef.current
    cdpTestClickIntentRef.current = null
    if (isDisabled || !getLiveEffectiveEnabled()) return
    const targetUrl = draftValuesRef.current.customCdpUrl.trim()
    // Abort if blur validation OR a fast async save rejection rolled the field back
    // to a different URL between mousedown and click (R2 P2-02).
    if (clickIntent && clickIntent.draft !== targetUrl) {
      blockedTestAfterInvalidBlurRef.current = false
      invalidateCdpResult()
      return
    }
    if (blockedTestAfterInvalidBlurRef.current) {
      blockedTestAfterInvalidBlurRef.current = false
      invalidateCdpResult()
      return
    }
    const testSeq = ++cdpTestSeqRef.current
    setCdpResultState(null)
    void runAction('test-cdp', async () => {
      const res = await adapter.browser.testRemoteCdp(targetUrl)
      if (!mountedRef.current) return
      if (cdpTestSeqRef.current !== testSeq) return
      if (!getLiveEffectiveEnabled()) return
      if (draftValuesRef.current.customCdpUrl.trim() !== targetUrl) return
      setCdpResultState({ testedUrl: targetUrl, result: res })
    })
  }

  const statusMeta: {
    readonly tone: SettingsBadgeProps['tone']
    readonly labelKey: ApsisShellLocaleKey
  } = isDisabled
    ? { tone: 'neutral', labelKey: 'settings.browser.status.disabled' }
    : resolveBrowserStatusMeta(snapshot?.status ?? 'idle')

  const isInstanceActive =
    snapshot?.status === 'running' ||
    snapshot?.status === 'paused_for_human' ||
    snapshot?.status === 'starting'

  const visibleErrorMessages: string[] = []
  const seenErrorMessages = new Set<string>()
  const pushUniqueError = (raw: string | null | undefined): void => {
    if (!raw) return
    const formatted = formatBrowserErrorMessage(raw, t, 'general')
    if (seenErrorMessages.has(formatted)) return
    seenErrorMessages.add(formatted)
    visibleErrorMessages.push(formatted)
  }
  pushUniqueError(actionError)
  for (const msg of Object.values(writeQueue.errors)) {
    pushUniqueError(msg)
  }
  const combinedErrorBanner = visibleErrorMessages.length > 0 ? visibleErrorMessages.join('；') : null

  return (
    <div className={settingsControlsCss.sectionStack} data-apsis-settings-section="browser">
      <SettingsSectionHeader
        title={t('settings.browser.title')}
        subtitle={t('settings.browser.subtitle')}
      />

      {state.error && (
        <SettingsBanner
          tone="danger"
          data-testid="settings-browser-state-error"
          action={
            <SettingsButton
              size="sm"
              variant="default"
              disabled={(state.available && isDisabled) || busyTarget !== null}
              onClick={() => void runAction('refresh', () => adapter.browser.refresh())}
            >
              {t('settings.common.retry')}
            </SettingsButton>
          }
        >
          {formatBrowserErrorMessage(state.error, t, 'general')}
        </SettingsBanner>
      )}

      {combinedErrorBanner && (
        <SettingsBanner tone="danger" data-testid="settings-browser-action-error">
          {`${t('settings.common.errorPrefix')}: ${combinedErrorBanner}`}
        </SettingsBanner>
      )}

      {state.status === 'loading' && !snapshot && !state.available ? (
        <SettingsEmptyState message={t('settings.common.loading')} />
      ) : !state.available ? (
        <SettingsEmptyState
          message={t('settings.common.unavailable')}
          action={
            <SettingsButton
              size="sm"
              variant="default"
              disabled={busyTarget !== null}
              data-testid="settings-browser-retry-btn"
              onClick={() => void runAction('refresh', () => adapter.browser.refresh())}
            >
              {t('settings.common.retry')}
            </SettingsButton>
          }
        />
      ) : (
        <>
          {readOnly && (
            <SettingsBanner tone="info">{t('settings.common.readOnly')}</SettingsBanner>
          )}

          <SettingsCard
            title={t('settings.browser.core.title')}
            data-testid="settings-browser-core"
            actions={
              <div className={opsCss.inlineGroup}>
                <SettingsBadge
                  tone={statusMeta.tone}
                  dot
                  data-testid="settings-browser-status-badge"
                >
                  {t(statusMeta.labelKey)}
                </SettingsBadge>
                {!isDisabled && isInstanceActive && snapshot && (
                  <SettingsBadge tone="neutral">
                    {t(resolveBrowserModeKey(snapshot.mode))}
                  </SettingsBadge>
                )}
                {isInstanceActive && (
                  <SettingsButton
                    size="sm"
                    variant="default"
                    disabled={isDisabled || busyTarget !== null}
                    data-testid="settings-browser-close-btn"
                    onClick={() => void runAction('close', () => adapter.browser.closeBrowser())}
                  >
                    {t('settings.browser.closeNow')}
                  </SettingsButton>
                )}
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={isDisabled || busyTarget !== null}
                  data-testid="settings-browser-refresh-btn"
                  onClick={() => void runAction('refresh', () => adapter.browser.refresh())}
                >
                  {t('settings.common.refresh')}
                </SettingsButton>
              </div>
            }
          >
            {snapshot?.executableLabel && (
              <div className={opsCss.statusStrip}>
                <span className={opsCss.metaMuted}>
                  {t('settings.browser.detectedExecutable', { label: snapshot.executableLabel })}
                </span>
              </div>
            )}

            <SettingsRow
              label={t('settings.browser.enabled')}
              description={t('settings.browser.enabledDesc')}
              htmlFor={enabledId}
              control={
                <SettingsToggle
                  id={enabledId}
                  checked={effectiveEnabled}
                  disabled={readOnly || busyTarget !== null}
                  ariaLabel={t('settings.browser.enabled')}
                  data-testid="settings-browser-enabled"
                  onChange={next => commitField('enabled', next)}
                />
              }
            />

            <SettingsRow
              label={t('settings.browser.defaultHeadless')}
              description={t('settings.browser.defaultHeadlessDesc')}
              htmlFor={headlessId}
              muted={isDisabled}
              control={
                <SettingsToggle
                  id={headlessId}
                  checked={effectiveDefaultHeadless}
                  disabled={readOnly || isDisabled || busyTarget !== null}
                  ariaLabel={t('settings.browser.defaultHeadless')}
                  data-testid="settings-browser-headless"
                  onChange={next => commitField('defaultHeadless', next)}
                />
              }
            />

            <SettingsRow
              label={t('settings.browser.idleTimeoutMinutes')}
              description={t('settings.browser.idleTimeoutMinutesDesc')}
              htmlFor={idleTimeoutId}
              muted={isDisabled}
              control={
                <div className={opsCss.browserFieldControlStack}>
                  <SettingsInput
                    id={idleTimeoutId}
                    type="number"
                    min={IDLE_TIMEOUT_MIN}
                    max={IDLE_TIMEOUT_MAX}
                    mono
                    disabled={readOnly || isDisabled || busyTarget !== null}
                    aria-invalid={Boolean(fieldErrors.idleTimeoutMinutes)}
                    aria-describedby={
                      fieldErrors.idleTimeoutMinutes ? idleTimeoutErrorId : undefined
                    }
                    className={opsCss.compactNumberInput}
                    data-testid="settings-browser-idle-timeout"
                    value={idleMinutesDraft}
                    onFocus={() => handleFieldFocus('idleTimeoutMinutes')}
                    onChange={e => {
                      setIdleMinutesDraft(e.target.value)
                      clearFieldError('idleTimeoutMinutes')
                      markTextDraftEdited('idleTimeoutMinutes', e.target.value)
                    }}
                    onBlur={() => handleFieldBlur('idleTimeoutMinutes')}
                    onKeyDown={e => handleFieldKeyDown('idleTimeoutMinutes', e)}
                  />
                  {fieldErrors.idleTimeoutMinutes && (
                    <span
                      id={idleTimeoutErrorId}
                      role="alert"
                      className={opsCss.browserFieldError}
                      data-testid="settings-browser-idle-timeout-error"
                    >
                      {fieldErrors.idleTimeoutMinutes}
                    </span>
                  )}
                </div>
              }
            />

            <SettingsDisclosure
              label={t('settings.common.advancedToggle')}
              className={isDisabled ? opsCss.browserSectionDisabled : undefined}
              data-testid="settings-browser-advanced"
            >
              <div className={settingsControlsCss.fieldGrid}>
                <div className={settingsControlsCss.fieldCell}>
                  <label className={settingsControlsCss.fieldCellLabel} htmlFor={viewportWidthId}>
                    {t('settings.browser.viewportWidth')}
                  </label>
                  <SettingsInput
                    id={viewportWidthId}
                    type="number"
                    min={VIEWPORT_WIDTH_MIN}
                    max={VIEWPORT_WIDTH_MAX}
                    mono
                    disabled={readOnly || isDisabled || busyTarget !== null}
                    aria-invalid={Boolean(fieldErrors.viewportWidth)}
                    aria-describedby={
                      fieldErrors.viewportWidth ? viewportWidthErrorId : undefined
                    }
                    data-testid="settings-browser-viewport-width"
                    value={viewportWidthDraft}
                    onFocus={() => handleFieldFocus('viewportWidth')}
                    onChange={e => {
                      setViewportWidthDraft(e.target.value)
                      clearFieldError('viewportWidth')
                      markTextDraftEdited('viewportWidth', e.target.value)
                    }}
                    onBlur={() => handleFieldBlur('viewportWidth')}
                    onKeyDown={e => handleFieldKeyDown('viewportWidth', e)}
                  />
                  {fieldErrors.viewportWidth && (
                    <span
                      id={viewportWidthErrorId}
                      role="alert"
                      className={opsCss.browserFieldError}
                      data-testid="settings-browser-viewport-width-error"
                    >
                      {fieldErrors.viewportWidth}
                    </span>
                  )}
                </div>
                <div className={settingsControlsCss.fieldCell}>
                  <label className={settingsControlsCss.fieldCellLabel} htmlFor={viewportHeightId}>
                    {t('settings.browser.viewportHeight')}
                  </label>
                  <SettingsInput
                    id={viewportHeightId}
                    type="number"
                    min={VIEWPORT_HEIGHT_MIN}
                    max={VIEWPORT_HEIGHT_MAX}
                    mono
                    disabled={readOnly || isDisabled || busyTarget !== null}
                    aria-invalid={Boolean(fieldErrors.viewportHeight)}
                    aria-describedby={
                      fieldErrors.viewportHeight ? viewportHeightErrorId : undefined
                    }
                    data-testid="settings-browser-viewport-height"
                    value={viewportHeightDraft}
                    onFocus={() => handleFieldFocus('viewportHeight')}
                    onChange={e => {
                      setViewportHeightDraft(e.target.value)
                      clearFieldError('viewportHeight')
                      markTextDraftEdited('viewportHeight', e.target.value)
                    }}
                    onBlur={() => handleFieldBlur('viewportHeight')}
                    onKeyDown={e => handleFieldKeyDown('viewportHeight', e)}
                  />
                  {fieldErrors.viewportHeight && (
                    <span
                      id={viewportHeightErrorId}
                      role="alert"
                      className={opsCss.browserFieldError}
                      data-testid="settings-browser-viewport-height-error"
                    >
                      {fieldErrors.viewportHeight}
                    </span>
                  )}
                </div>
              </div>

              <div className={settingsControlsCss.fieldCell}>
                <label className={settingsControlsCss.fieldCellLabel} htmlFor={executablePathId}>
                  {t('settings.browser.executablePath')}
                </label>
                <div className={opsCss.inlineInputRow}>
                  <SettingsInput
                    id={executablePathId}
                    mono
                    className={opsCss.flexInput}
                    disabled={readOnly || isDisabled || busyTarget !== null}
                    placeholder={t('settings.browser.executablePathPlaceholder')}
                    data-testid="settings-browser-executable-path"
                    value={executablePathDraft}
                    onFocus={() => handleFieldFocus('executablePath')}
                    onChange={e => {
                      setExecutablePathDraft(e.target.value)
                      markTextDraftEdited('executablePath', e.target.value)
                    }}
                    onBlur={() => handleFieldBlur('executablePath')}
                    onKeyDown={e => handleFieldKeyDown('executablePath', e)}
                  />
                  {canPickFile && (
                    <SettingsButton
                      size="sm"
                      variant="default"
                      disabled={readOnly || isDisabled || busyTarget !== null || pickingExecutable}
                      data-testid="settings-browser-executable-browse"
                      onClick={() => {
                        if (pickingExecutable || readOnly || isDisabled) return
                        setPickingExecutable(true)
                        bumpFeedbackSeq()
                        onClearSaved?.()
                        void pickLocalFile({
                          title: t('settings.browser.executablePath'),
                          defaultPath: executablePathDraft.trim() || undefined,
                        })
                          .then(res => {
                            if (!mountedRef.current) return
                            const liveSnap = adapter.browser.state.getSnapshot()
                            if (!liveSnap.writable || !getLiveEffectiveEnabled()) return
                            if (res.ok && !res.canceled && res.path) {
                              const nextPath = res.path.trim()
                              dirtyFieldsRef.current.delete('executablePath')
                              const capturedVersion = ++draftVersionRef.current.executablePath
                              setExecutablePathDraft(nextPath)
                              commitField('executablePath', nextPath, capturedVersion)
                            }
                          })
                          .finally(() => {
                            if (mountedRef.current) {
                              setPickingExecutable(false)
                            }
                          })
                      }}
                    >
                      {t('agentProfile.persona.browseFileBtn')}
                    </SettingsButton>
                  )}
                </div>
              </div>

              <div className={settingsControlsCss.fieldCell}>
                <label className={settingsControlsCss.fieldCellLabel} htmlFor={customCdpUrlId}>
                  {t('settings.browser.customCdpUrl')}
                </label>
                <div className={opsCss.inlineInputRow}>
                  <SettingsInput
                    id={customCdpUrlId}
                    type="url"
                    mono
                    className={opsCss.flexInput}
                    disabled={readOnly || isDisabled || busyTarget !== null}
                    aria-invalid={Boolean(fieldErrors.customCdpUrl)}
                    aria-describedby={
                      fieldErrors.customCdpUrl ? customCdpUrlErrorId : undefined
                    }
                    placeholder={t('settings.browser.customCdpUrlPlaceholder')}
                    data-testid="settings-browser-cdp-url"
                    value={customCdpUrlDraft}
                    onFocus={() => handleFieldFocus('customCdpUrl')}
                    onChange={e => {
                      blockedTestAfterInvalidBlurRef.current = false
                      setCustomCdpUrlDraft(e.target.value)
                      clearFieldError('customCdpUrl')
                      invalidateCdpResult()
                      markTextDraftEdited('customCdpUrl', e.target.value)
                    }}
                    onBlur={() => handleFieldBlur('customCdpUrl')}
                    onKeyDown={e => handleFieldKeyDown('customCdpUrl', e)}
                  />
                  <SettingsButton
                    size="sm"
                    variant="default"
                    disabled={isDisabled || busyTarget !== null || !customCdpUrlDraft.trim()}
                    data-testid="settings-browser-test-cdp"
                    onMouseDown={handleTestRemoteCdpMouseDown}
                    onClick={handleTestRemoteCdp}
                  >
                    {busyTarget === 'test-cdp'
                      ? t('settings.browser.testingCdp')
                      : t('settings.browser.testCdp')}
                  </SettingsButton>
                </div>
                {fieldErrors.customCdpUrl && (
                  <span
                    id={customCdpUrlErrorId}
                    role="alert"
                    className={opsCss.browserFieldError}
                    data-testid="settings-browser-cdp-url-error"
                  >
                    {fieldErrors.customCdpUrl}
                  </span>
                )}
              </div>

              {!isDisabled &&
                cdpResultState &&
                cdpResultState.testedUrl === customCdpUrlDraft.trim() && (
                  <SettingsBanner
                    tone={cdpResultState.result.ok ? 'success' : 'danger'}
                    data-testid="settings-browser-cdp-result"
                  >
                    {cdpResultState.result.ok
                      ? cdpResultState.result.browser
                        ? typeof cdpResultState.result.targetsCount === 'number'
                          ? t('settings.browser.testCdpOk', {
                              browser: cdpResultState.result.browser,
                              targets: cdpResultState.result.targetsCount,
                            })
                          : t('settings.browser.testCdpOkBrowserOnly', {
                              browser: cdpResultState.result.browser,
                            })
                        : (cdpResultState.result.summary ?? t('settings.browser.testCdpOkSimple'))
                      : t('settings.browser.testCdpFailed', {
                          error: formatBrowserErrorMessage(cdpResultState.result.error ?? '', t, 'cdp'),
                        })}
                  </SettingsBanner>
                )}
            </SettingsDisclosure>
          </SettingsCard>
        </>
      )}
    </div>
  )
}
