import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { FolderOpen } from 'lucide-react'
import type {
  ApsisMemoryEmbeddingRuntimeStatusLike,
  ApsisSessionMemoryMode,
} from '../../chat/apsis-stores.js'
import type { ApsisShellLocaleKey } from '../../i18n.js'
import { openLocalDirectory } from '../../shared/local-path-picker.js'
import type {
  SettingsEmbeddingMode,
  SettingsMemoryEmbeddingConfig,
  SettingsMemoryFormValues,
  SettingsMemorySectionAdapter,
} from '../types.js'
import opsCss from './OpsSections.module.css'
import { MemoryMaintenancePanel } from './MemoryMaintenancePanel.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsDisclosure,
  SettingsEmptyState,
  SettingsInput,
  SettingsProgressBar,
  SettingsRow,
  SettingsSectionHeader,
  SettingsSegment,
  SettingsSelect,
  SettingsToggle,
  settingsControlsCss,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsBadgeProps,
  type SettingsSectionProps,
} from './SettingsControls.js'

type NumericMemoryFieldKey =
  | 'journalRolloverHour'
  | 'recallTimeoutMs'
  | 'maxRecalledItems'
  | 'archiveInvalidatedAfterDays'

type LocalEmbeddingFieldKey = 'localModel' | 'hfEndpoint'
type AutoSaveFieldKey = NumericMemoryFieldKey | LocalEmbeddingFieldKey
type RemoteEmbeddingProvider = 'openai_compatible' | 'gemini'
type RemoteFieldKey = 'apiBaseUrl' | 'apiModel'
type ActionErrorKey =
  | 'enabled'
  | 'defaultSessionMemoryMode'
  | 'sharePublicFacts'
  | 'enableAwaySoloSummary'
  | 'autoDreamOnIdle'
  | 'embeddingMode'
  | 'embeddingRemote'
  | 'refresh'
  | 'openDir'
type MemoryErrorKey = AutoSaveFieldKey | ActionErrorKey

const ACTION_ERROR_KEYS: readonly ActionErrorKey[] = [
  'enabled',
  'defaultSessionMemoryMode',
  'sharePublicFacts',
  'enableAwaySoloSummary',
  'autoDreamOnIdle',
  'embeddingMode',
  'embeddingRemote',
  'refresh',
  'openDir',
]

interface MemoryPendingFieldMap {
  enabled: boolean
  defaultSessionMemoryMode: ApsisSessionMemoryMode
  sharePublicFacts: boolean
  enableAwaySoloSummary: boolean
  autoDreamOnIdle: boolean
  journalRolloverHour: number
  recallTimeoutMs: number
  maxRecalledItems: number
  archiveInvalidatedAfterDays: number
  embeddingMode: SettingsEmbeddingMode
  localModel: string
  hfEndpoint: string
  apiBaseUrl: string
  apiModel: string
}

type MemoryPendingFieldKey = keyof MemoryPendingFieldMap

interface MemoryPendingEntry<K extends MemoryPendingFieldKey> {
  readonly value: MemoryPendingFieldMap[K]
  readonly seq: number
}

type MemoryPendingFields = {
  [K in MemoryPendingFieldKey]?: MemoryPendingEntry<K>
}

interface MemoryAdapterWriteQueue {
  tail: Promise<void>
  nextSeq: number
  feedbackSeq: number
  remoteApplyingCount: number
  lastRemoteOwner: RemoteEmbeddingProvider | null
  readonly pendingFields: MemoryPendingFields
  readonly errors: Partial<Record<MemoryErrorKey, string>>
  readonly listeners: Set<() => void>
  notify: () => void
}

const memoryWriteQueues = new WeakMap<SettingsMemorySectionAdapter, MemoryAdapterWriteQueue>()

function getMemoryWriteQueue(
  memoryAdapter: SettingsMemorySectionAdapter,
): MemoryAdapterWriteQueue {
  let queue = memoryWriteQueues.get(memoryAdapter)
  if (!queue) {
    const listeners = new Set<() => void>()
    queue = {
      tail: Promise.resolve(),
      nextSeq: 0,
      feedbackSeq: 0,
      remoteApplyingCount: 0,
      lastRemoteOwner: null,
      pendingFields: {},
      errors: {},
      listeners,
      notify() {
        for (const listener of listeners) {
          listener()
        }
      },
    }
    memoryWriteQueues.set(memoryAdapter, queue)
  }
  return queue
}

function enqueueMemoryTask(
  queue: MemoryAdapterWriteQueue,
  task: () => Promise<void>,
): Promise<void> {
  const run = queue.tail.then(task, task)
  queue.tail = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

function shouldSkipNonEnabledWrite(
  memoryAdapter: SettingsMemorySectionAdapter,
  queue: MemoryAdapterWriteQueue,
  seq: number,
): boolean {
  const snap = memoryAdapter.state.getSnapshot()
  if (!snap.writable) return true
  const pendingEn = queue.pendingFields.enabled
  if (pendingEn && pendingEn.seq < seq) {
    return pendingEn.value === false
  }
  return !snap.formValues.enabled
}

const NUMERIC_FIELD_BOUNDS: Record<
  NumericMemoryFieldKey,
  { readonly min: number; readonly max: number }
> = {
  journalRolloverHour: { min: 0, max: 12 },
  recallTimeoutMs: { min: 100, max: 5000 },
  maxRecalledItems: { min: 1, max: 8 },
  archiveInvalidatedAfterDays: { min: 1, max: 3650 },
}

const DEFAULT_LOCAL_EMBEDDING_MODEL = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2'
const DEFAULT_OPENAI_EMBEDDING_BASE_URL = 'https://api.openai.com/v1'
const DEFAULT_OPENAI_EMBEDDING_MODEL = 'text-embedding-3-small'
const DEFAULT_GEMINI_EMBEDDING_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
const DEFAULT_GEMINI_EMBEDDING_MODEL = 'gemini-embedding-001'

interface OpenAiRemoteDraft {
  readonly apiBaseUrl: string
  readonly apiModel: string
  readonly apiKey: string
}

interface GeminiRemoteDraft {
  readonly apiModel: string
  readonly apiKey: string
}

function isValidHttpUrl(raw: string): boolean {
  if (!raw) return false
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function getNormalizedUrlOrigin(raw: string): string {
  try {
    return new URL(raw.trim()).origin.toLowerCase()
  } catch {
    return ''
  }
}

function resolveExplicitRemoteOwner(
  cfg: SettingsMemoryEmbeddingConfig,
): RemoteEmbeddingProvider | null {
  if (cfg.mode === 'openai_compatible' || cfg.mode === 'gemini') {
    return cfg.mode
  }
  if (cfg.apiProvider === 'openai_compatible' || cfg.apiProvider === 'gemini') {
    return cfg.apiProvider
  }
  return null
}

function isImeComposingEvent(e: KeyboardEvent<HTMLInputElement>): boolean {
  return e.nativeEvent.isComposing || e.keyCode === 229
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb.toFixed(1)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(1)} MB`
  return `${(mb / 1024).toFixed(2)} GB`
}

function computeExpectedModelKey(
  mode: SettingsEmbeddingMode,
  cfg: SettingsMemoryEmbeddingConfig,
): string {
  switch (mode) {
    case 'disabled':
      return ''
    case 'local':
      return `local:${cfg.localModel.trim() || DEFAULT_LOCAL_EMBEDDING_MODEL}`
    case 'openai_compatible': {
      const baseUrl = (cfg.apiBaseUrl.trim() || DEFAULT_OPENAI_EMBEDDING_BASE_URL).replace(
        /\/+$/,
        '',
      )
      const model = cfg.apiModel.trim() || DEFAULT_OPENAI_EMBEDDING_MODEL
      return `openai:${baseUrl}:${model}`
    }
    case 'gemini':
      return `gemini:${cfg.apiModel.trim() || DEFAULT_GEMINI_EMBEDDING_MODEL}`
  }
}

function doesEmbeddingStatusMatch(
  status: ApsisMemoryEmbeddingRuntimeStatusLike | null | undefined,
  mode: SettingsEmbeddingMode,
  cfg: SettingsMemoryEmbeddingConfig,
): boolean {
  if (!status || status.mode !== mode) return false
  if (mode === 'disabled') return true
  const statusKey = status.modelKey?.trim() ?? ''
  if (!statusKey) return true
  const expected = computeExpectedModelKey(mode, cfg)
  if (statusKey === expected) return true
  if (mode === 'local') {
    const legacyLocalModel = cfg.localModel.trim() || DEFAULT_LOCAL_EMBEDDING_MODEL
    if (statusKey === legacyLocalModel) return true
  }
  return false
}

function resolveEmbeddingBadgeMeta(
  status: ApsisMemoryEmbeddingRuntimeStatusLike,
  selectedMode: SettingsEmbeddingMode,
): {
  readonly tone: SettingsBadgeProps['tone']
  readonly labelKey: ApsisShellLocaleKey
  readonly percent?: number
} {
  switch (status.state) {
    case 'ready':
      return { tone: 'success', labelKey: 'settings.memory.embedding.status.ready' }
    case 'downloading': {
      const ratio =
        status.totalBytes && status.totalBytes > 0 && status.downloadedBytes !== undefined
          ? Math.max(0, Math.min(1, status.downloadedBytes / status.totalBytes))
          : 0
      return {
        tone: 'neutral',
        labelKey: 'settings.memory.embedding.status.downloading',
        percent: Math.round(ratio * 100),
      }
    }
    case 'failed':
      return {
        tone: selectedMode === 'local' ? 'warn' : 'danger',
        labelKey: 'settings.memory.embedding.status.failed',
      }
    case 'disabled':
      return { tone: 'neutral', labelKey: 'settings.memory.embedding.status.disabled' }
    default:
      return { tone: 'neutral', labelKey: 'settings.memory.embedding.status.idle' }
  }
}

export function MemoryDefaultsSection({
  adapter,
  t: explicitT,
  onSaved,
  onClearSaved,
}: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const state = useSettingsObservable(adapter.memory.state)
  const { formValues, embeddingStatus } = state

  const queue = getMemoryWriteQueue(adapter.memory)
  const [, setQueueTick] = useState(0)

  useEffect(() => {
    const listener = () => setQueueTick(tick => tick + 1)
    queue.listeners.add(listener)
    return () => {
      queue.listeners.delete(listener)
    }
  }, [queue])

  // Compute effective values (pending FIFO queue overrides committed snapshot)
  const effectiveEnabled = queue.pendingFields.enabled?.value ?? formValues.enabled
  const effectiveDefaultSessionMode =
    queue.pendingFields.defaultSessionMemoryMode?.value ?? formValues.defaultSessionMemoryMode
  const effectiveSharePublicFacts =
    queue.pendingFields.sharePublicFacts?.value ?? formValues.sharePublicFacts
  const effectiveAwaySoloSummary =
    queue.pendingFields.enableAwaySoloSummary?.value ?? formValues.enableAwaySoloSummary
  const effectiveAutoDreamOnIdle =
    queue.pendingFields.autoDreamOnIdle?.value ?? formValues.autoDreamOnIdle

  const effectiveRolloverHour =
    queue.pendingFields.journalRolloverHour?.value ?? formValues.journalRolloverHour
  const effectiveRecallTimeoutMs =
    queue.pendingFields.recallTimeoutMs?.value ?? formValues.recallTimeoutMs
  const effectiveMaxRecalledItems =
    queue.pendingFields.maxRecalledItems?.value ?? formValues.maxRecalledItems
  const effectiveArchiveDays =
    queue.pendingFields.archiveInvalidatedAfterDays?.value ?? formValues.archiveInvalidatedAfterDays

  const effectiveEmbeddingMode: SettingsEmbeddingMode =
    queue.pendingFields.embeddingMode?.value ?? formValues.embedding.mode
  const effectiveLocalModel =
    queue.pendingFields.localModel?.value ?? formValues.embedding.localModel
  const effectiveHfEndpoint =
    queue.pendingFields.hfEndpoint?.value ?? formValues.embedding.hfEndpoint
  const effectiveApiBaseUrl =
    queue.pendingFields.apiBaseUrl?.value ?? formValues.embedding.apiBaseUrl
  const effectiveApiModel = queue.pendingFields.apiModel?.value ?? formValues.embedding.apiModel

  const effectiveEmbedding: SettingsMemoryEmbeddingConfig = {
    ...formValues.embedding,
    mode: effectiveEmbeddingMode,
    localModel: effectiveLocalModel,
    hfEndpoint: effectiveHfEndpoint,
    apiBaseUrl: effectiveApiBaseUrl,
    apiModel: effectiveApiModel,
  }

  // Track explicit persisted remote owner (never guessed from model name; survives pauses & restarts).
  const committedRemoteOwner = resolveExplicitRemoteOwner(formValues.embedding)
  if (committedRemoteOwner) {
    queue.lastRemoteOwner = committedRemoteOwner
  }
  const persistedRemoteOwner: RemoteEmbeddingProvider | null =
    effectiveEmbeddingMode === 'openai_compatible' || effectiveEmbeddingMode === 'gemini'
      ? effectiveEmbeddingMode
      : (committedRemoteOwner ?? queue.lastRemoteOwner)

  // Staged remote mode (only committed when user clicks Apply)
  const [stagedRemoteMode, setStagedRemoteMode] = useState<RemoteEmbeddingProvider | null>(null)

  // Local embedding auto-save drafts
  const [localModelDraft, setLocalModelDraft] = useState(effectiveLocalModel)
  const [hfEndpointDraft, setHfEndpointDraft] = useState(effectiveHfEndpoint)

  // Per-provider isolated remote embedding drafts (seeded strictly from committed snapshot & explicit owner)
  const [openaiDraft, setOpenaiDraft] = useState<OpenAiRemoteDraft>(() => ({
    apiBaseUrl:
      committedRemoteOwner === 'openai_compatible' && formValues.embedding.apiBaseUrl.trim()
        ? formValues.embedding.apiBaseUrl
        : DEFAULT_OPENAI_EMBEDDING_BASE_URL,
    apiModel:
      committedRemoteOwner === 'openai_compatible' && formValues.embedding.apiModel.trim()
        ? formValues.embedding.apiModel
        : DEFAULT_OPENAI_EMBEDDING_MODEL,
    apiKey: '',
  }))
  const [geminiDraft, setGeminiDraft] = useState<GeminiRemoteDraft>(() => ({
    apiModel:
      committedRemoteOwner === 'gemini' && formValues.embedding.apiModel.trim()
        ? formValues.embedding.apiModel
        : DEFAULT_GEMINI_EMBEDDING_MODEL,
    apiKey: '',
  }))

  // Memory advanced numeric drafts
  const [rolloverHourDraft, setRolloverHourDraft] = useState(String(effectiveRolloverHour))
  const [recallTimeoutDraft, setRecallTimeoutDraft] = useState(String(effectiveRecallTimeoutMs))
  const [maxRecalledDraft, setMaxRecalledDraft] = useState(String(effectiveMaxRecalledItems))
  const [archiveDaysDraft, setArchiveDaysDraft] = useState(String(effectiveArchiveDays))

  // Per-field validation errors (write errors live in queue.errors to survive remount)
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<AutoSaveFieldKey, string>>>({})
  const [remoteErrors, setRemoteErrors] = useState<Partial<Record<RemoteFieldKey, string>>>({})

  // Per-field draft version & dirty tracking refs
  const dirtyFieldsRef = useRef<Set<AutoSaveFieldKey>>(new Set())
  const draftVersionRef = useRef<Record<AutoSaveFieldKey, number>>({
    journalRolloverHour: 0,
    recallTimeoutMs: 0,
    maxRecalledItems: 0,
    archiveInvalidatedAfterDays: 0,
    localModel: 0,
    hfEndpoint: 0,
  })
  const remoteDraftVersionRef = useRef<Record<RemoteEmbeddingProvider, number>>({
    openai_compatible: 0,
    gemini: 0,
  })
  const remoteKeyVersionRef = useRef<Record<RemoteEmbeddingProvider, number>>({
    openai_compatible: 0,
    gemini: 0,
  })
  const modeSelectionVersionRef = useRef(0)
  const dirtyRemoteRef = useRef<Record<RemoteEmbeddingProvider, boolean>>({
    openai_compatible: false,
    gemini: false,
  })
  const latestFormValuesRef = useRef<SettingsMemoryFormValues>(formValues)
  latestFormValuesRef.current = formValues

  // Copy feedback for read-only storage paths
  const [copiedPath, setCopiedPath] = useState<'root' | 'index' | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const isMountedRef = useRef(true)

  // Sync effective values into non-dirty auto-save drafts
  useEffect(() => {
    if (!dirtyFieldsRef.current.has('localModel')) {
      setLocalModelDraft(effectiveLocalModel)
    }
  }, [effectiveLocalModel])

  useEffect(() => {
    if (!dirtyFieldsRef.current.has('hfEndpoint')) {
      setHfEndpointDraft(effectiveHfEndpoint)
    }
  }, [effectiveHfEndpoint])

  // P2-03: Sync non-dirty remote drafts strictly from committed snapshot & committed owner
  // so in-flight cross-provider Apply + immediate Disable never leaks parameters into the other provider.
  useEffect(() => {
    if (committedRemoteOwner !== 'openai_compatible') return
    if (dirtyRemoteRef.current.openai_compatible) return
    setOpenaiDraft(prev => ({
      apiBaseUrl: formValues.embedding.apiBaseUrl.trim() || DEFAULT_OPENAI_EMBEDDING_BASE_URL,
      apiModel: formValues.embedding.apiModel.trim() || DEFAULT_OPENAI_EMBEDDING_MODEL,
      apiKey: prev.apiKey,
    }))
  }, [committedRemoteOwner, formValues.embedding.apiBaseUrl, formValues.embedding.apiModel])

  useEffect(() => {
    if (committedRemoteOwner !== 'gemini') return
    if (dirtyRemoteRef.current.gemini) return
    setGeminiDraft(prev => ({
      apiModel: formValues.embedding.apiModel.trim() || DEFAULT_GEMINI_EMBEDDING_MODEL,
      apiKey: prev.apiKey,
    }))
  }, [committedRemoteOwner, formValues.embedding.apiModel])

  useEffect(() => {
    if (!dirtyFieldsRef.current.has('journalRolloverHour')) {
      setRolloverHourDraft(String(effectiveRolloverHour))
    }
  }, [effectiveRolloverHour])

  useEffect(() => {
    if (!dirtyFieldsRef.current.has('recallTimeoutMs')) {
      setRecallTimeoutDraft(String(effectiveRecallTimeoutMs))
    }
  }, [effectiveRecallTimeoutMs])

  useEffect(() => {
    if (!dirtyFieldsRef.current.has('maxRecalledItems')) {
      setMaxRecalledDraft(String(effectiveMaxRecalledItems))
    }
  }, [effectiveMaxRecalledItems])

  useEffect(() => {
    if (!dirtyFieldsRef.current.has('archiveInvalidatedAfterDays')) {
      setArchiveDaysDraft(String(effectiveArchiveDays))
    }
  }, [effectiveArchiveDays])

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  const enabledId = useId()
  const sharePublicId = useId()
  const awaySummaryId = useId()
  const autoDreamId = useId()
  const embModeId = useId()
  const embLocalModelId = useId()
  const embHfEndpointId = useId()
  const embApiBaseUrlId = useId()
  const embApiModelId = useId()
  const embApiKeyId = useId()
  const rolloverHourId = useId()
  const recallTimeoutId = useId()
  const maxRecalledId = useId()
  const archiveDaysId = useId()

  const memoryReadOnly = !state.writable
  const memoryControlsDisabled = memoryReadOnly || !effectiveEnabled

  const setAutoSaveDraft = (field: AutoSaveFieldKey, value: string): void => {
    switch (field) {
      case 'journalRolloverHour':
        setRolloverHourDraft(value)
        break
      case 'recallTimeoutMs':
        setRecallTimeoutDraft(value)
        break
      case 'maxRecalledItems':
        setMaxRecalledDraft(value)
        break
      case 'archiveInvalidatedAfterDays':
        setArchiveDaysDraft(value)
        break
      case 'localModel':
        setLocalModelDraft(value)
        break
      case 'hfEndpoint':
        setHfEndpointDraft(value)
        break
    }
  }

  const getEffectiveNumericValue = (field: NumericMemoryFieldKey): number => {
    const pending = queue.pendingFields[field]
    return pending !== undefined ? pending.value : latestFormValuesRef.current[field]
  }

  const getEffectiveLocalEmbeddingValue = (field: LocalEmbeddingFieldKey): string => {
    const pending = queue.pendingFields[field]
    return pending !== undefined ? pending.value : latestFormValuesRef.current.embedding[field]
  }

  const getEffectiveFieldString = (field: AutoSaveFieldKey): string => {
    if (field === 'localModel' || field === 'hfEndpoint') {
      return getEffectiveLocalEmbeddingValue(field)
    }
    return String(getEffectiveNumericValue(field))
  }

  const clearFieldError = (field: AutoSaveFieldKey): void => {
    setFieldErrors(prev => {
      if (!(field in prev)) return prev
      const next = { ...prev }
      delete next[field]
      return next
    })
  }

  const clearQueueError = (key: MemoryErrorKey): void => {
    if (key in queue.errors) {
      delete queue.errors[key]
      queue.notify()
    }
  }

  const runUnqueuedRefresh = async (): Promise<void> => {
    clearQueueError('refresh')
    try {
      await adapter.memory.refresh()
    } catch (err) {
      queue.errors.refresh = err instanceof Error ? err.message : String(err)
      queue.notify()
      if (isMountedRef.current) {
        onClearSaved?.()
      }
    }
  }

  const handleOpenStorageDir = async (targetPath: string): Promise<void> => {
    clearQueueError('openDir')
    const res = await openLocalDirectory(targetPath)
    if (!res.ok) {
      queue.errors.openDir = res.error || t('settings.memory.paths.openInExplorer')
      queue.notify()
    }
  }

  const enqueueMemoryToggleOrSelect = <
    K extends
      | 'enabled'
      | 'defaultSessionMemoryMode'
      | 'sharePublicFacts'
      | 'enableAwaySoloSummary'
      | 'autoDreamOnIdle',
  >(
    field: K,
    nextValue: SettingsMemoryFormValues[K],
  ): void => {
    if (field === 'enabled' ? memoryReadOnly : memoryControlsDisabled) return
    const seq = ++queue.nextSeq
    const opFeedbackSeq = ++queue.feedbackSeq
    ;(queue.pendingFields as Record<string, { value: unknown; seq: number }>)[field] = {
      value: nextValue,
      seq,
    }
    delete queue.errors[field]
    queue.notify()

    void enqueueMemoryTask(queue, async () => {
      try {
        if (field === 'enabled') {
          if (!adapter.memory.state.getSnapshot().writable) return
        } else if (shouldSkipNonEnabledWrite(adapter.memory, queue, seq)) {
          return
        }
        await adapter.memory.updateMemoryField(field, nextValue)
        if (field in queue.errors) {
          delete queue.errors[field]
        }
        if (isMountedRef.current && queue.feedbackSeq === opFeedbackSeq) {
          onSaved?.()
        }
      } catch (err) {
        queue.errors[field] = err instanceof Error ? err.message : String(err)
        queue.feedbackSeq += 1
        if (isMountedRef.current) {
          onClearSaved?.()
        }
      } finally {
        if (queue.pendingFields[field]?.seq === seq) {
          delete queue.pendingFields[field]
        }
        queue.notify()
      }
    })
  }

  const handleAutoSaveDraftChange = (field: AutoSaveFieldKey, value: string): void => {
    dirtyFieldsRef.current.add(field)
    draftVersionRef.current[field] += 1
    clearFieldError(field)
    clearQueueError(field)
    setAutoSaveDraft(field, value)
  }

  const revertAutoSaveField = (field: AutoSaveFieldKey): void => {
    dirtyFieldsRef.current.delete(field)
    draftVersionRef.current[field] += 1
    clearFieldError(field)
    clearQueueError(field)
    setAutoSaveDraft(field, getEffectiveFieldString(field))
  }

  const commitNumericField = (field: NumericMemoryFieldKey, rawValue: string): void => {
    if (memoryControlsDisabled) return
    const trimmed = rawValue.trim()
    const { min, max } = NUMERIC_FIELD_BOUNDS[field]
    const effective = getEffectiveNumericValue(field)

    if (!/^\d+$/.test(trimmed)) {
      dirtyFieldsRef.current.delete(field)
      draftVersionRef.current[field] += 1
      setAutoSaveDraft(field, String(effective))
      setFieldErrors(prev => ({
        ...prev,
        [field]: t('settings.memory.validation.integerRange', { min, max }),
      }))
      queue.feedbackSeq += 1
      onClearSaved?.()
      return
    }

    const parsed = Number(trimmed)
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
      dirtyFieldsRef.current.delete(field)
      draftVersionRef.current[field] += 1
      setAutoSaveDraft(field, String(effective))
      setFieldErrors(prev => ({
        ...prev,
        [field]: t('settings.memory.validation.integerRange', { min, max }),
      }))
      queue.feedbackSeq += 1
      onClearSaved?.()
      return
    }

    clearFieldError(field)
    clearQueueError(field)
    setAutoSaveDraft(field, String(parsed))

    if (parsed === effective) {
      dirtyFieldsRef.current.delete(field)
      return
    }

    const version = ++draftVersionRef.current[field]
    dirtyFieldsRef.current.add(field)
    const seq = ++queue.nextSeq
    const opFeedbackSeq = ++queue.feedbackSeq
    queue.pendingFields[field] = { value: parsed, seq }
    queue.notify()

    void enqueueMemoryTask(queue, async () => {
      try {
        if (shouldSkipNonEnabledWrite(adapter.memory, queue, seq)) {
          if (isMountedRef.current && draftVersionRef.current[field] === version) {
            dirtyFieldsRef.current.delete(field)
            setAutoSaveDraft(field, String(adapter.memory.state.getSnapshot().formValues[field]))
          }
          return
        }
        await adapter.memory.updateMemoryField(field, parsed)
        if (field in queue.errors) {
          delete queue.errors[field]
        }
        if (isMountedRef.current && draftVersionRef.current[field] === version) {
          dirtyFieldsRef.current.delete(field)
        }
        if (isMountedRef.current && queue.feedbackSeq === opFeedbackSeq) {
          onSaved?.()
        }
      } catch (err) {
        queue.errors[field] = err instanceof Error ? err.message : String(err)
        queue.feedbackSeq += 1
        if (isMountedRef.current) {
          if (draftVersionRef.current[field] === version) {
            dirtyFieldsRef.current.delete(field)
            setAutoSaveDraft(field, String(adapter.memory.state.getSnapshot().formValues[field]))
          }
          onClearSaved?.()
        }
      } finally {
        if (queue.pendingFields[field]?.seq === seq) {
          delete queue.pendingFields[field]
        }
        queue.notify()
      }
    })
  }

  const commitLocalEmbeddingField = (field: LocalEmbeddingFieldKey, rawValue: string): void => {
    if (memoryControlsDisabled) return
    const trimmed = rawValue.trim()
    const effective = getEffectiveLocalEmbeddingValue(field)

    const isInvalid = field === 'localModel' ? trimmed.length === 0 : !isValidHttpUrl(trimmed)
    if (isInvalid) {
      dirtyFieldsRef.current.delete(field)
      draftVersionRef.current[field] += 1
      setAutoSaveDraft(field, effective)
      setFieldErrors(prev => ({
        ...prev,
        [field]:
          field === 'localModel'
            ? t('settings.memory.validation.modelRequired')
            : t('settings.memory.validation.httpUrlRequired'),
      }))
      queue.feedbackSeq += 1
      onClearSaved?.()
      return
    }

    clearFieldError(field)
    clearQueueError(field)
    setAutoSaveDraft(field, trimmed)

    if (trimmed === effective) {
      dirtyFieldsRef.current.delete(field)
      return
    }

    const version = ++draftVersionRef.current[field]
    dirtyFieldsRef.current.add(field)
    const seq = ++queue.nextSeq
    const opFeedbackSeq = ++queue.feedbackSeq
    queue.pendingFields[field] = { value: trimmed, seq }
    queue.notify()

    void enqueueMemoryTask(queue, async () => {
      try {
        if (shouldSkipNonEnabledWrite(adapter.memory, queue, seq)) {
          if (isMountedRef.current && draftVersionRef.current[field] === version) {
            dirtyFieldsRef.current.delete(field)
            setAutoSaveDraft(field, adapter.memory.state.getSnapshot().formValues.embedding[field])
          }
          return
        }
        await adapter.memory.updateEmbeddingConfig({ [field]: trimmed })
        if (field in queue.errors) {
          delete queue.errors[field]
        }
        if (isMountedRef.current && draftVersionRef.current[field] === version) {
          dirtyFieldsRef.current.delete(field)
        }
        if (isMountedRef.current && queue.feedbackSeq === opFeedbackSeq) {
          onSaved?.()
        }
      } catch (err) {
        queue.errors[field] = err instanceof Error ? err.message : String(err)
        queue.feedbackSeq += 1
        if (isMountedRef.current) {
          if (draftVersionRef.current[field] === version) {
            dirtyFieldsRef.current.delete(field)
            setAutoSaveDraft(field, adapter.memory.state.getSnapshot().formValues.embedding[field])
          }
          onClearSaved?.()
        }
      } finally {
        if (queue.pendingFields[field]?.seq === seq) {
          delete queue.pendingFields[field]
        }
        queue.notify()
      }
    })
  }

  const handleNumericKeyDown = (
    field: NumericMemoryFieldKey,
    draft: string,
    e: KeyboardEvent<HTMLInputElement>,
  ): void => {
    if (isImeComposingEvent(e)) return
    if (e.key === 'Enter') {
      e.preventDefault()
      commitNumericField(field, draft)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      revertAutoSaveField(field)
    }
  }

  const handleLocalEmbeddingKeyDown = (
    field: LocalEmbeddingFieldKey,
    draft: string,
    e: KeyboardEvent<HTMLInputElement>,
  ): void => {
    if (isImeComposingEvent(e)) return
    if (e.key === 'Enter') {
      e.preventDefault()
      commitLocalEmbeddingField(field, draft)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      revertAutoSaveField(field)
    }
  }

  const handleCopyPath = async (which: 'root' | 'index', text: string): Promise<void> => {
    if (!text) return
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
    if (typeof clipboard?.writeText !== 'function') {
      if (isMountedRef.current) setCopiedPath(null)
      return
    }
    try {
      await clipboard.writeText(text)
    } catch {
      if (isMountedRef.current) setCopiedPath(null)
      return
    }
    if (!isMountedRef.current) return
    setCopiedPath(which)
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => {
      if (isMountedRef.current) setCopiedPath(null)
    }, 1500)
  }

  const selectedMode: SettingsEmbeddingMode = stagedRemoteMode ?? effectiveEmbeddingMode
  const isRemoteSelected = selectedMode === 'openai_compatible' || selectedMode === 'gemini'
  const isRemoteModeUnapplied = isRemoteSelected && selectedMode !== effectiveEmbeddingMode
  const isRemoteParamsDirty =
    isRemoteSelected &&
    !isRemoteModeUnapplied &&
    (selectedMode === 'openai_compatible'
      ? openaiDraft.apiModel.trim() !== effectiveApiModel.trim() ||
        openaiDraft.apiBaseUrl.trim().replace(/\/+$/, '') !==
          effectiveApiBaseUrl.trim().replace(/\/+$/, '') ||
        openaiDraft.apiKey.trim().length > 0
      : geminiDraft.apiModel.trim() !== effectiveApiModel.trim() ||
        geminiDraft.apiKey.trim().length > 0)

  const handleEmbeddingModeChange = (nextMode: SettingsEmbeddingMode): void => {
    if (memoryControlsDisabled) return
    modeSelectionVersionRef.current += 1
    setRemoteErrors({})
    if (nextMode === 'disabled' || nextMode === 'local') {
      setStagedRemoteMode(null)
      if (nextMode !== effectiveEmbeddingMode) {
        const seq = ++queue.nextSeq
        const opFeedbackSeq = ++queue.feedbackSeq
        queue.pendingFields.embeddingMode = { value: nextMode, seq }
        delete queue.errors.embeddingMode
        queue.notify()

        void enqueueMemoryTask(queue, async () => {
          try {
            if (shouldSkipNonEnabledWrite(adapter.memory, queue, seq)) return
            // Read the live committed snapshot at execution time so legacy active remote configs
            // still get tagged with their explicit apiProvider even if an earlier cross-provider Apply failed.
            const liveEmb = adapter.memory.state.getSnapshot().formValues.embedding
            const legacyActiveOwner =
              (liveEmb.mode === 'openai_compatible' || liveEmb.mode === 'gemini') &&
              !liveEmb.apiProvider
                ? liveEmb.mode
                : null
            const modePatch: Partial<SettingsMemoryEmbeddingConfig> = legacyActiveOwner
              ? { mode: nextMode, apiProvider: legacyActiveOwner }
              : { mode: nextMode }
            await adapter.memory.updateEmbeddingConfig(modePatch)
            if ('embeddingMode' in queue.errors) {
              delete queue.errors.embeddingMode
            }
            if (isMountedRef.current && queue.feedbackSeq === opFeedbackSeq) {
              onSaved?.()
            }
          } catch (err) {
            queue.errors.embeddingMode = err instanceof Error ? err.message : String(err)
            queue.feedbackSeq += 1
            if (isMountedRef.current) {
              onClearSaved?.()
            }
          } finally {
            if (queue.pendingFields.embeddingMode?.seq === seq) {
              delete queue.pendingFields.embeddingMode
            }
            queue.notify()
          }
        })
      }
      return
    }

    // Remote mode ('openai_compatible' | 'gemini'): stage locally without calling adapter
    // and without leaking drafts between providers.
    setStagedRemoteMode(nextMode === effectiveEmbeddingMode ? null : nextMode)
  }

  const handleSaveRemoteEmbedding = (): void => {
    if (memoryControlsDisabled || !isRemoteSelected) return
    const provider: RemoteEmbeddingProvider = selectedMode
    const isSameRemoteOwner = provider === persistedRemoteOwner
    const trimmedBaseUrl =
      provider === 'openai_compatible'
        ? openaiDraft.apiBaseUrl.trim()
        : DEFAULT_GEMINI_EMBEDDING_BASE_URL
    const trimmedModel =
      provider === 'openai_compatible' ? openaiDraft.apiModel.trim() : geminiDraft.apiModel.trim()
    const trimmedKey =
      provider === 'openai_compatible' ? openaiDraft.apiKey.trim() : geminiDraft.apiKey.trim()

    const nextErrors: Partial<Record<RemoteFieldKey, string>> = {}
    if (provider === 'openai_compatible' && !isValidHttpUrl(trimmedBaseUrl)) {
      nextErrors.apiBaseUrl = t('settings.memory.validation.httpUrlRequired')
    }
    if (!trimmedModel) {
      nextErrors.apiModel = t('settings.memory.validation.modelRequired')
    }

    if (Object.keys(nextErrors).length > 0) {
      setRemoteErrors(nextErrors)
      queue.feedbackSeq += 1
      onClearSaved?.()
      return
    }

    setRemoteErrors({})
    const submittedDraftVersion = remoteDraftVersionRef.current[provider]
    const submittedKeyVersion = remoteKeyVersionRef.current[provider]
    const submittedModeSelVersion = modeSelectionVersionRef.current

    // P1-01 & P2-01:
    // - Same Gemini owner (active or resumed after disabled): preserve any custom Gemini apiBaseUrl.
    // - Cross-provider switch into Gemini: explicitly reset apiBaseUrl to Google's default endpoint.
    // - Preserve redacted apiKey ONLY when owner matches AND (for OpenAI-compatible) URL origin matches;
    //   cross-provider or cross-origin switches explicitly clear stale apiKey when left blank.
    const sameOpenAiOrigin =
      provider === 'openai_compatible' &&
      isSameRemoteOwner &&
      getNormalizedUrlOrigin(trimmedBaseUrl) ===
        getNormalizedUrlOrigin(effectiveApiBaseUrl || DEFAULT_OPENAI_EMBEDDING_BASE_URL)
    const shouldPreserveExistingKey =
      provider === 'gemini' ? isSameRemoteOwner : sameOpenAiOrigin
    const includeBaseUrlInPatch = provider === 'openai_compatible' || !isSameRemoteOwner

    const patch: Partial<SettingsMemoryEmbeddingConfig> = {
      mode: provider,
      apiProvider: provider,
      ...(includeBaseUrlInPatch ? { apiBaseUrl: trimmedBaseUrl } : {}),
      apiModel: trimmedModel,
      ...(trimmedKey.length > 0
        ? { apiKey: trimmedKey }
        : shouldPreserveExistingKey
          ? {}
          : { apiKey: '' }),
    }

    const seq = ++queue.nextSeq
    const opFeedbackSeq = ++queue.feedbackSeq
    queue.pendingFields.embeddingMode = { value: provider, seq }
    if (includeBaseUrlInPatch) {
      queue.pendingFields.apiBaseUrl = { value: trimmedBaseUrl, seq }
    }
    queue.pendingFields.apiModel = { value: trimmedModel, seq }
    queue.remoteApplyingCount += 1
    delete queue.errors.embeddingRemote
    queue.notify()

    void enqueueMemoryTask(queue, async () => {
      try {
        if (shouldSkipNonEnabledWrite(adapter.memory, queue, seq)) return
        await adapter.memory.updateEmbeddingConfig(patch)
        queue.lastRemoteOwner = provider
        if ('embeddingRemote' in queue.errors) {
          delete queue.errors.embeddingRemote
        }
        if (isMountedRef.current) {
          if (remoteKeyVersionRef.current[provider] === submittedKeyVersion) {
            if (provider === 'openai_compatible') {
              setOpenaiDraft(prev => ({ ...prev, apiKey: '' }))
            } else {
              setGeminiDraft(prev => ({ ...prev, apiKey: '' }))
            }
          }
          if (remoteDraftVersionRef.current[provider] === submittedDraftVersion) {
            dirtyRemoteRef.current[provider] = false
          }
          if (modeSelectionVersionRef.current === submittedModeSelVersion) {
            setStagedRemoteMode(prev => (prev === provider ? null : prev))
          }
        }
        if (isMountedRef.current && queue.feedbackSeq === opFeedbackSeq) {
          onSaved?.()
        }
      } catch (err) {
        queue.errors.embeddingRemote = err instanceof Error ? err.message : String(err)
        queue.feedbackSeq += 1
        if (isMountedRef.current) {
          onClearSaved?.()
        }
      } finally {
        queue.remoteApplyingCount = Math.max(0, queue.remoteApplyingCount - 1)
        if (queue.pendingFields.embeddingMode?.seq === seq) {
          delete queue.pendingFields.embeddingMode
        }
        if (includeBaseUrlInPatch && queue.pendingFields.apiBaseUrl?.seq === seq) {
          delete queue.pendingFields.apiBaseUrl
        }
        if (queue.pendingFields.apiModel?.seq === seq) {
          delete queue.pendingFields.apiModel
        }
        queue.notify()
      }
    })
  }

  const isRemotePending = isRemoteModeUnapplied || isRemoteParamsDirty
  const isMixedModels = Boolean(embeddingStatus?.mixedModelKeys)
  const statusMatches =
    !isMixedModels && doesEmbeddingStatusMatch(embeddingStatus, selectedMode, effectiveEmbedding)

  const resolveStatusStripBadge = (): {
    readonly tone: SettingsBadgeProps['tone']
    readonly labelKey: ApsisShellLocaleKey
    readonly percent?: number
  } => {
    if (!effectiveEnabled) {
      return { tone: 'neutral', labelKey: 'settings.memory.embedding.status.paused' }
    }
    if (selectedMode === 'disabled') {
      return { tone: 'neutral', labelKey: 'settings.memory.embedding.status.disabled' }
    }
    if (isRemotePending) {
      return { tone: 'neutral', labelKey: 'settings.memory.embedding.status.pendingApply' }
    }
    if (!embeddingStatus || !statusMatches) {
      return { tone: 'neutral', labelKey: 'settings.memory.embedding.status.idle' }
    }
    return resolveEmbeddingBadgeMeta(embeddingStatus, selectedMode)
  }

  const showStatusStrip =
    Boolean(embeddingStatus) ||
    !effectiveEnabled ||
    selectedMode === 'disabled' ||
    isRemotePending
  const showCoverage =
    Boolean(embeddingStatus) &&
    !isMixedModels &&
    selectedMode !== 'disabled' &&
    !isRemotePending &&
    statusMatches
  const showDownloadProgress =
    effectiveEnabled &&
    selectedMode === 'local' &&
    !isRemotePending &&
    statusMatches &&
    embeddingStatus?.state === 'downloading'
  const showFailedBanner =
    effectiveEnabled &&
    selectedMode !== 'disabled' &&
    !isRemotePending &&
    statusMatches &&
    embeddingStatus?.state === 'failed'

  const downloadRatio =
    showDownloadProgress &&
    embeddingStatus?.totalBytes &&
    embeddingStatus.totalBytes > 0 &&
    embeddingStatus.downloadedBytes !== undefined
      ? Math.max(0, Math.min(1, embeddingStatus.downloadedBytes / embeddingStatus.totalBytes))
      : 0
  const downloadPercent = Math.round(downloadRatio * 100)
  const coveragePercent =
    embeddingStatus && embeddingStatus.activeCount > 0
      ? Math.round((embeddingStatus.vectorizedCount / embeddingStatus.activeCount) * 100)
      : 0

  const pausedBadge = !effectiveEnabled ? (
    <SettingsBadge tone="neutral">{t('settings.memory.status.paused')}</SettingsBadge>
  ) : undefined

  const getAutoSaveError = (field: AutoSaveFieldKey): string | undefined =>
    fieldErrors[field] ?? queue.errors[field]

  const actionErrors = ACTION_ERROR_KEYS.map(key => queue.errors[key]).filter(
    (msg): msg is string => Boolean(msg),
  )
  const actionError = actionErrors.length > 0 ? actionErrors.join('；') : undefined
  const isRemoteApplying = queue.remoteApplyingCount > 0

  const activeRemoteModelDraft =
    selectedMode === 'openai_compatible' ? openaiDraft.apiModel : geminiDraft.apiModel
  const activeRemoteKeyDraft =
    selectedMode === 'openai_compatible' ? openaiDraft.apiKey : geminiDraft.apiKey

  return (
    <div className={settingsControlsCss.sectionStack} data-apsis-settings-section="memory">
      <SettingsSectionHeader
        title={t('settings.memory.title')}
        subtitle={t('settings.memory.subtitle')}
      />

      {state.error && (
        <SettingsBanner
          tone="danger"
          action={
            <SettingsButton size="sm" onClick={() => void runUnqueuedRefresh()}>
              {t('settings.common.retry')}
            </SettingsButton>
          }
        >
          {state.error}
        </SettingsBanner>
      )}

      {actionError && (
        <SettingsBanner tone="danger">
          {`${t('settings.common.errorPrefix')}: ${actionError}`}
        </SettingsBanner>
      )}

      {state.status === 'loading' && !state.snapshot ? (
        <SettingsEmptyState message={t('settings.common.loading')} />
      ) : !state.available ? (
        <SettingsEmptyState message={t('settings.common.unavailable')} />
      ) : (
        <>
          {memoryReadOnly && (
            <SettingsBanner tone="info">{t('settings.common.readOnly')}</SettingsBanner>
          )}

          {/* 1. Global Long-Term Memory Rules + Advanced Tuning & Read-Only Storage Paths */}
          <SettingsCard title={t('settings.memory.core.title')} data-testid="settings-memory-core">
            <SettingsRow
              label={t('settings.memory.core.enabled')}
              description={t('settings.memory.core.enabledDesc')}
              htmlFor={enabledId}
              control={
                <SettingsToggle
                  id={enabledId}
                  checked={effectiveEnabled}
                  disabled={memoryReadOnly}
                  ariaLabel={t('settings.memory.core.enabled')}
                  data-testid="settings-memory-enabled"
                  onChange={next => enqueueMemoryToggleOrSelect('enabled', next)}
                />
              }
            />

            <SettingsRow
              label={t('settings.memory.core.defaultSessionMode')}
              description={t('settings.memory.core.defaultSessionModeDesc')}
              muted={!effectiveEnabled}
              control={
                <SettingsSegment<ApsisSessionMemoryMode>
                  value={effectiveDefaultSessionMode}
                  disabled={memoryControlsDisabled}
                  ariaLabel={t('settings.memory.core.defaultSessionMode')}
                  options={[
                    { value: 'write', label: t('chat.memory.mode.write') },
                    { value: 'readonly', label: t('chat.memory.mode.readonly') },
                    { value: 'incognito', label: t('chat.memory.mode.incognito') },
                  ]}
                  onChange={next => enqueueMemoryToggleOrSelect('defaultSessionMemoryMode', next)}
                />
              }
            />

            <SettingsRow
              label={t('settings.memory.core.sharePublicFacts')}
              description={t('settings.memory.core.sharePublicFactsDesc')}
              htmlFor={sharePublicId}
              muted={!effectiveEnabled}
              control={
                <SettingsToggle
                  id={sharePublicId}
                  checked={effectiveSharePublicFacts}
                  disabled={memoryControlsDisabled}
                  ariaLabel={t('settings.memory.core.sharePublicFacts')}
                  onChange={next => enqueueMemoryToggleOrSelect('sharePublicFacts', next)}
                />
              }
            />

            <SettingsRow
              label={t('settings.memory.core.awaySoloSummary')}
              description={t('settings.memory.core.awaySoloSummaryDesc')}
              htmlFor={awaySummaryId}
              muted={!effectiveEnabled}
              control={
                <SettingsToggle
                  id={awaySummaryId}
                  checked={effectiveAwaySoloSummary}
                  disabled={memoryControlsDisabled}
                  ariaLabel={t('settings.memory.core.awaySoloSummary')}
                  onChange={next => enqueueMemoryToggleOrSelect('enableAwaySoloSummary', next)}
                />
              }
            />

            <SettingsRow
              label={t('settings.memory.core.autoDreamOnIdle')}
              description={t('settings.memory.core.autoDreamOnIdleDesc')}
              htmlFor={autoDreamId}
              muted={!effectiveEnabled}
              control={
                <SettingsToggle
                  id={autoDreamId}
                  checked={effectiveAutoDreamOnIdle}
                  disabled={memoryControlsDisabled}
                  ariaLabel={t('settings.memory.core.autoDreamOnIdle')}
                  onChange={next => enqueueMemoryToggleOrSelect('autoDreamOnIdle', next)}
                />
              }
            />

            <SettingsDisclosure
              label={t('settings.common.advancedToggle')}
              muted={!effectiveEnabled}
              badge={pausedBadge}
              data-testid="settings-memory-advanced-disclosure"
            >
              <div className={settingsControlsCss.fieldGrid}>
                <div className={settingsControlsCss.fieldCell}>
                  <label className={settingsControlsCss.fieldCellLabel} htmlFor={rolloverHourId}>
                    {t('settings.memory.advanced.rolloverHour')}
                  </label>
                  <SettingsInput
                    id={rolloverHourId}
                    type="number"
                    min={0}
                    max={12}
                    mono
                    disabled={memoryControlsDisabled}
                    data-testid="settings-memory-rollover-hour"
                    value={rolloverHourDraft}
                    onChange={e => handleAutoSaveDraftChange('journalRolloverHour', e.target.value)}
                    onBlur={() => commitNumericField('journalRolloverHour', rolloverHourDraft)}
                    onKeyDown={e =>
                      handleNumericKeyDown('journalRolloverHour', rolloverHourDraft, e)
                    }
                  />
                  {getAutoSaveError('journalRolloverHour') && (
                    <span className={opsCss.fieldError} role="alert">
                      {getAutoSaveError('journalRolloverHour')}
                    </span>
                  )}
                </div>
                <div className={settingsControlsCss.fieldCell}>
                  <label className={settingsControlsCss.fieldCellLabel} htmlFor={recallTimeoutId}>
                    {t('settings.memory.advanced.recallTimeoutMs')}
                  </label>
                  <SettingsInput
                    id={recallTimeoutId}
                    type="number"
                    min={100}
                    max={5000}
                    step={50}
                    mono
                    disabled={memoryControlsDisabled}
                    data-testid="settings-memory-recall-timeout"
                    value={recallTimeoutDraft}
                    onChange={e => handleAutoSaveDraftChange('recallTimeoutMs', e.target.value)}
                    onBlur={() => commitNumericField('recallTimeoutMs', recallTimeoutDraft)}
                    onKeyDown={e => handleNumericKeyDown('recallTimeoutMs', recallTimeoutDraft, e)}
                  />
                  {getAutoSaveError('recallTimeoutMs') && (
                    <span className={opsCss.fieldError} role="alert">
                      {getAutoSaveError('recallTimeoutMs')}
                    </span>
                  )}
                </div>
                <div className={settingsControlsCss.fieldCell}>
                  <label className={settingsControlsCss.fieldCellLabel} htmlFor={maxRecalledId}>
                    {t('settings.memory.advanced.maxRecalledItems')}
                  </label>
                  <SettingsInput
                    id={maxRecalledId}
                    type="number"
                    min={1}
                    max={8}
                    mono
                    disabled={memoryControlsDisabled}
                    data-testid="settings-memory-max-recalled"
                    value={maxRecalledDraft}
                    onChange={e => handleAutoSaveDraftChange('maxRecalledItems', e.target.value)}
                    onBlur={() => commitNumericField('maxRecalledItems', maxRecalledDraft)}
                    onKeyDown={e => handleNumericKeyDown('maxRecalledItems', maxRecalledDraft, e)}
                  />
                  {getAutoSaveError('maxRecalledItems') && (
                    <span className={opsCss.fieldError} role="alert">
                      {getAutoSaveError('maxRecalledItems')}
                    </span>
                  )}
                </div>
                <div className={settingsControlsCss.fieldCell}>
                  <label className={settingsControlsCss.fieldCellLabel} htmlFor={archiveDaysId}>
                    {t('settings.memory.advanced.archiveDays')}
                  </label>
                  <SettingsInput
                    id={archiveDaysId}
                    type="number"
                    min={1}
                    max={3650}
                    mono
                    disabled={memoryControlsDisabled}
                    data-testid="settings-memory-archive-days"
                    value={archiveDaysDraft}
                    onChange={e =>
                      handleAutoSaveDraftChange('archiveInvalidatedAfterDays', e.target.value)
                    }
                    onBlur={() =>
                      commitNumericField('archiveInvalidatedAfterDays', archiveDaysDraft)
                    }
                    onKeyDown={e =>
                      handleNumericKeyDown('archiveInvalidatedAfterDays', archiveDaysDraft, e)
                    }
                  />
                  {getAutoSaveError('archiveInvalidatedAfterDays') && (
                    <span className={opsCss.fieldError} role="alert">
                      {getAutoSaveError('archiveInvalidatedAfterDays')}
                    </span>
                  )}
                </div>
              </div>

              {(state.memoryRootDir || state.externalIndexDir) && (
                <div data-testid="settings-memory-paths">
                  {state.memoryRootDir && (
                    <SettingsRow
                      stacked
                      label={t('settings.memory.paths.rootDir')}
                      control={
                        <div className={opsCss.pathRow}>
                          <button
                            type="button"
                            className={opsCss.pathLinkBtn}
                            title={t('settings.memory.paths.openInExplorer')}
                            data-testid="settings-memory-root-dir"
                            onClick={() => {
                              void handleOpenStorageDir(state.memoryRootDir)
                            }}
                          >
                            <FolderOpen
                              size={14}
                              strokeWidth={1.75}
                              className={opsCss.pathLinkIcon}
                              aria-hidden="true"
                            />
                            <span className={opsCss.pathLinkText}>{state.memoryRootDir}</span>
                          </button>
                          <SettingsButton
                            size="sm"
                            variant="default"
                            data-testid="settings-memory-copy-root"
                            onClick={() => {
                              void handleCopyPath('root', state.memoryRootDir)
                            }}
                          >
                            {copiedPath === 'root'
                              ? t('chat.message.copied')
                              : t('settings.memory.paths.copyPath')}
                          </SettingsButton>
                        </div>
                      }
                    />
                  )}
                  {state.externalIndexDir && (
                    <SettingsRow
                      stacked
                      label={t('settings.memory.paths.indexDir')}
                      control={
                        <div className={opsCss.pathRow}>
                          <button
                            type="button"
                            className={opsCss.pathLinkBtn}
                            title={t('settings.memory.paths.openInExplorer')}
                            data-testid="settings-memory-index-dir"
                            onClick={() => {
                              void handleOpenStorageDir(state.externalIndexDir)
                            }}
                          >
                            <FolderOpen
                              size={14}
                              strokeWidth={1.75}
                              className={opsCss.pathLinkIcon}
                              aria-hidden="true"
                            />
                            <span className={opsCss.pathLinkText}>{state.externalIndexDir}</span>
                          </button>
                          <SettingsButton
                            size="sm"
                            variant="default"
                            data-testid="settings-memory-copy-index"
                            onClick={() => {
                              void handleCopyPath('index', state.externalIndexDir)
                            }}
                          >
                            {copiedPath === 'index'
                              ? t('chat.message.copied')
                              : t('settings.memory.paths.copyPath')}
                          </SettingsButton>
                        </div>
                      }
                    />
                  )}
                </div>
              )}
            </SettingsDisclosure>
          </SettingsCard>

          {/* 2. Vector Semantic Retrieval Engine */}
          <SettingsCard
            title={t('settings.memory.embedding.title')}
            data-testid="settings-memory-embedding"
          >
            <SettingsRow
              label={t('settings.memory.embedding.mode')}
              htmlFor={embModeId}
              muted={!effectiveEnabled}
              control={
                <SettingsSelect
                  id={embModeId}
                  value={selectedMode}
                  disabled={memoryControlsDisabled}
                  aria-label={t('settings.memory.embedding.mode')}
                  data-testid="settings-embedding-mode"
                  onChange={e =>
                    handleEmbeddingModeChange(e.target.value as SettingsEmbeddingMode)
                  }
                >
                  <option value="local">{t('settings.memory.embedding.mode.local')}</option>
                  <option value="openai_compatible">
                    {t('settings.memory.embedding.mode.openai')}
                  </option>
                  <option value="gemini">{t('settings.memory.embedding.mode.gemini')}</option>
                  <option value="disabled">{t('settings.memory.embedding.mode.disabled')}</option>
                </SettingsSelect>
              }
            />

            {showStatusStrip && (
              <div
                className={
                  effectiveEnabled
                    ? opsCss.statusStrip
                    : `${opsCss.statusStrip} ${opsCss.statusStripMuted}`
                }
                data-testid="settings-embedding-status"
              >
                {(() => {
                  const badge = resolveStatusStripBadge()
                  return (
                    <SettingsBadge tone={badge.tone} dot>
                      {t(
                        badge.labelKey,
                        badge.percent !== undefined ? { percent: badge.percent } : undefined,
                      )}
                    </SettingsBadge>
                  )
                })()}
                {showCoverage && embeddingStatus && (
                  <span className={opsCss.metaMuted}>
                    {t('settings.memory.embedding.coverage', {
                      vectorized: embeddingStatus.vectorizedCount,
                      active: embeddingStatus.activeCount,
                      percent: coveragePercent,
                    })}
                  </span>
                )}
              </div>
            )}

            {showDownloadProgress && embeddingStatus && (
              <div data-testid="settings-embedding-download-progress">
                <SettingsProgressBar
                  ratio={downloadRatio}
                  tone="normal"
                  label={t('settings.memory.embedding.status.downloading', {
                    percent: downloadPercent,
                  })}
                  detail={
                    embeddingStatus.downloadedBytes !== undefined &&
                    embeddingStatus.totalBytes !== undefined
                      ? `${formatByteSize(embeddingStatus.downloadedBytes)} / ${formatByteSize(embeddingStatus.totalBytes)}`
                      : `${downloadPercent}%`
                  }
                />
              </div>
            )}

            {showFailedBanner && embeddingStatus && (
              <SettingsBanner
                tone={selectedMode === 'local' ? 'warn' : 'danger'}
                action={
                  <SettingsButton size="sm" onClick={() => void runUnqueuedRefresh()}>
                    {t('settings.common.refresh')}
                  </SettingsButton>
                }
              >
                {selectedMode === 'local'
                  ? t('settings.memory.embedding.status.localFallbackHint')
                  : embeddingStatus.errorMessage || t('settings.memory.embedding.status.failed')}
              </SettingsBanner>
            )}

            {selectedMode === 'local' && (
              <SettingsDisclosure
                label={t('settings.common.advancedToggle')}
                muted={!effectiveEnabled}
                data-testid="settings-embedding-local-advanced-disclosure"
              >
                <div className={settingsControlsCss.fieldGrid}>
                  <div className={settingsControlsCss.fieldCell}>
                    <label
                      className={settingsControlsCss.fieldCellLabel}
                      htmlFor={embLocalModelId}
                    >
                      {t('settings.memory.embedding.localModel')}
                    </label>
                    <SettingsInput
                      id={embLocalModelId}
                      mono
                      disabled={memoryControlsDisabled}
                      data-testid="settings-embedding-local-model"
                      value={localModelDraft}
                      onChange={e => handleAutoSaveDraftChange('localModel', e.target.value)}
                      onBlur={() => commitLocalEmbeddingField('localModel', localModelDraft)}
                      onKeyDown={e => handleLocalEmbeddingKeyDown('localModel', localModelDraft, e)}
                    />
                    {getAutoSaveError('localModel') && (
                      <span className={opsCss.fieldError} role="alert">
                        {getAutoSaveError('localModel')}
                      </span>
                    )}
                  </div>
                  <div className={settingsControlsCss.fieldCell}>
                    <label
                      className={settingsControlsCss.fieldCellLabel}
                      htmlFor={embHfEndpointId}
                    >
                      {t('settings.memory.embedding.hfEndpoint')}
                    </label>
                    <SettingsInput
                      id={embHfEndpointId}
                      mono
                      disabled={memoryControlsDisabled}
                      data-testid="settings-embedding-hf-endpoint"
                      value={hfEndpointDraft}
                      onChange={e => handleAutoSaveDraftChange('hfEndpoint', e.target.value)}
                      onBlur={() => commitLocalEmbeddingField('hfEndpoint', hfEndpointDraft)}
                      onKeyDown={e => handleLocalEmbeddingKeyDown('hfEndpoint', hfEndpointDraft, e)}
                    />
                    {getAutoSaveError('hfEndpoint') && (
                      <span className={opsCss.fieldError} role="alert">
                        {getAutoSaveError('hfEndpoint')}
                      </span>
                    )}
                  </div>
                </div>
              </SettingsDisclosure>
            )}

            {isRemoteSelected && (
              <>
                <div className={opsCss.remoteEmbeddingGrid}>
                  {selectedMode === 'openai_compatible' && (
                    <div className={settingsControlsCss.fieldCell}>
                      <label
                        className={settingsControlsCss.fieldCellLabel}
                        htmlFor={embApiBaseUrlId}
                      >
                        {t('settings.memory.embedding.apiBaseUrl')}
                      </label>
                      <SettingsInput
                        id={embApiBaseUrlId}
                        mono
                        disabled={memoryControlsDisabled}
                        data-testid="settings-embedding-api-base-url"
                        value={openaiDraft.apiBaseUrl}
                        onChange={e => {
                          const nextVal = e.target.value
                          remoteDraftVersionRef.current.openai_compatible += 1
                          dirtyRemoteRef.current.openai_compatible = true
                          setOpenaiDraft(prev => ({ ...prev, apiBaseUrl: nextVal }))
                          if (remoteErrors.apiBaseUrl) {
                            setRemoteErrors(prev => {
                              const next = { ...prev }
                              delete next.apiBaseUrl
                              return next
                            })
                          }
                        }}
                      />
                      {remoteErrors.apiBaseUrl && (
                        <span className={opsCss.fieldError} role="alert">
                          {remoteErrors.apiBaseUrl}
                        </span>
                      )}
                    </div>
                  )}
                  <div className={settingsControlsCss.fieldCell}>
                    <label className={settingsControlsCss.fieldCellLabel} htmlFor={embApiModelId}>
                      {t('settings.memory.embedding.apiModel')}
                    </label>
                    <SettingsInput
                      id={embApiModelId}
                      mono
                      disabled={memoryControlsDisabled}
                      data-testid="settings-embedding-api-model"
                      value={activeRemoteModelDraft}
                      onChange={e => {
                        const nextVal = e.target.value
                        if (selectedMode === 'openai_compatible') {
                          remoteDraftVersionRef.current.openai_compatible += 1
                          dirtyRemoteRef.current.openai_compatible = true
                          setOpenaiDraft(prev => ({ ...prev, apiModel: nextVal }))
                        } else {
                          remoteDraftVersionRef.current.gemini += 1
                          dirtyRemoteRef.current.gemini = true
                          setGeminiDraft(prev => ({ ...prev, apiModel: nextVal }))
                        }
                        if (remoteErrors.apiModel) {
                          setRemoteErrors(prev => {
                            const next = { ...prev }
                            delete next.apiModel
                            return next
                          })
                        }
                      }}
                    />
                    {remoteErrors.apiModel && (
                      <span className={opsCss.fieldError} role="alert">
                        {remoteErrors.apiModel}
                      </span>
                    )}
                  </div>
                  <div
                    className={
                      selectedMode === 'openai_compatible'
                        ? `${settingsControlsCss.fieldCell} ${opsCss.remoteApiKeyCell}`
                        : settingsControlsCss.fieldCell
                    }
                  >
                    <label className={settingsControlsCss.fieldCellLabel} htmlFor={embApiKeyId}>
                      {t('settings.memory.embedding.apiKey')}
                    </label>
                    <SettingsInput
                      id={embApiKeyId}
                      type="password"
                      autoComplete="off"
                      mono
                      disabled={memoryControlsDisabled}
                      value={activeRemoteKeyDraft}
                      placeholder={t('settings.memory.embedding.apiKeyPlaceholder')}
                      data-testid="settings-embedding-apikey"
                      onChange={e => {
                        const nextVal = e.target.value
                        if (selectedMode === 'openai_compatible') {
                          remoteDraftVersionRef.current.openai_compatible += 1
                          remoteKeyVersionRef.current.openai_compatible += 1
                          dirtyRemoteRef.current.openai_compatible = true
                          setOpenaiDraft(prev => ({ ...prev, apiKey: nextVal }))
                        } else {
                          remoteDraftVersionRef.current.gemini += 1
                          remoteKeyVersionRef.current.gemini += 1
                          dirtyRemoteRef.current.gemini = true
                          setGeminiDraft(prev => ({ ...prev, apiKey: nextVal }))
                        }
                      }}
                    />
                  </div>
                </div>
                <div className={opsCss.inlineGroup}>
                  <SettingsButton
                    size="sm"
                    variant={isRemotePending ? 'primary' : 'default'}
                    disabled={memoryControlsDisabled || isRemoteApplying}
                    data-testid="settings-embedding-remote-save"
                    onClick={handleSaveRemoteEmbedding}
                  >
                    {isRemoteApplying
                      ? t('settings.common.applying')
                      : t('settings.common.apply')}
                  </SettingsButton>
                </div>
              </>
            )}
          </SettingsCard>

          {/* 3. Advanced Maintenance (Collapsed by Default) */}
          <SettingsDisclosure
            label={t('settings.memory.maintenance.disclosure')}
            muted={!effectiveEnabled}
            badge={pausedBadge}
            data-testid="settings-memory-maintenance-disclosure"
          >
            <MemoryMaintenancePanel
              memoryAdapter={adapter.memory}
              state={state}
              effectiveEnabled={effectiveEnabled}
              t={t}
            />
          </SettingsDisclosure>
        </>
      )}

      <div className={opsCss.statusStrip}>
        <p className={opsCss.subtleNote}>{t('settings.memory.pageLinkNote')}</p>
        {adapter.openMemoryPage && (
          <SettingsButton
            size="sm"
            variant="default"
            data-testid="apsis-settings-open-memory-page"
            onClick={() => adapter.openMemoryPage?.()}
          >
            {t('settings.memory.openMemoryPage')}
          </SettingsButton>
        )}
      </div>
    </div>
  )
}
