import { randomInt, randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import manifest from '../package.json' with { type: 'json' }
import { mountMediaRoutes, type MediaServices } from './media-http.js'
export * from './media-http.js'
import { mountFeedbackSubmit } from './feedback-submit.js'
import { feedbackRedactionHints } from './feedback-shared.js'
import { localIdentity } from './feedback-identity.js'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import {
  clampAutoCompactionThresholdRatio,
  DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO,
  MAX_AUTO_COMPACTION_THRESHOLD_RATIO,
  MIN_AUTO_COMPACTION_THRESHOLD_RATIO,
} from './compaction-policy.js'
import {
  resolveConnectionRequestAdmission,
  type ConnectionRequestAdmission,
  type HostConnectionAuthLike,
} from './http-action.js'
import {
  AuxiliaryModelGateway,
  type AuxiliaryModelCallResult,
  type AuxiliaryModelPromptInput,
  type AuxiliaryModelTarget,
} from './model-slots.js'
import {
  BackgroundTaskScheduler,
  type BackgroundTaskExecutionContext,
  type BackgroundTaskHandle,
  type EnqueueBackgroundTaskInput,
} from './scheduler.js'
import {
  mountNativePathPickerRoute,
  mountOpenLocalDirectoryRoute,
  type HostDirectoryPickerLike,
} from './native-path-picker.js'
import {
  registerApsisSessionTitleProvider,
  type ApsisSessionTitlePolicy,
  type ApsisSessionTitleProviderDeps,
} from './session-title.js'
import { mountCoreInfraWebRoutes, type CoreInfraWebBridgeHandle } from './sse-bridge.js'
import type {
  ApsisCoreInfraSnapshot,
  ApsisFieldUiMeta,
  ApsisLastError,
  ApsisRuntime,
  ApsisRuntimeInfo,
  ApsisUiMode,
  ApsisUiModeStatus,
  ApsisUiModeSwitchResult,
  AuxiliaryModelSlotId,
  CompactionActivityEntry,
  CompactionErrorEntry,
  CompactionTriggerKind,
  ModelRouteConfig,
  ModelSlotView,
  ResolvedModelRoute,
  UsageRecordsPage,
} from './types.js'
import {
  createUiModeController,
  mountUiModeWebRoute,
  type HmrServiceLike,
  type LoaderServiceLike,
  type ProfileContextLike,
} from './ui-mode.js'
import {
  BackgroundUsageLedger,
  type ModelPricingRatePerMillion,
  type ModelPricingResolver,
} from './usage-ledger.js'

export * from './compaction-policy.js'
export * from './errors.js'
export * from './fs-atomic.js'
export * from './http-action.js'
export * from './model-slots.js'
export * from './native-path-picker.js'
export * from './path-guard.js'
export * from './scheduler.js'
export * from './session-title.js'
export * from './sse-bridge.js'
export * from './types.js'
export * from './ui-mode.js'
export * from './usage-ledger.js'

declare module '@deepseek-ai/schemastery' {
  namespace Schemastery {
    interface Meta<T = any> {
      apsisUi?: ApsisFieldUiMeta
    }
  }
}

function uiMeta(meta: ApsisFieldUiMeta): ApsisFieldUiMeta {
  return meta
}

function readVolatile<T>(field: Volatile<T> | T | undefined, fallback: T): T {
  if (field !== null && typeof field === 'object' && 'get' in field && typeof field.get === 'function') {
    const val = (field as { get(): unknown }).get()
    return val === undefined ? fallback : (val as T)
  }
  return field === undefined ? fallback : (field as T)
}

function isForegroundAgent(agent: Agent): boolean {
  return agent.session?.header?.origin !== 'subagent'
}

export interface ApsisCoreInfraService {
  readonly info: ApsisRuntimeInfo
  readonly isDisposed: boolean
  readonly scheduler: BackgroundTaskScheduler
  readonly ledger: BackgroundUsageLedger
  readonly models: AuxiliaryModelGateway

  getGeneration(scopeKey?: string): number
  bumpGeneration(scopeKey?: string): number
  enqueueTask<T>(input: EnqueueBackgroundTaskInput<T>): BackgroundTaskHandle<T>
  cancelTask(taskId: string, reason?: string): boolean
  cancelByScope(scopeKey: string, reason?: string): number
  resolveModelSlot(target: AuxiliaryModelTarget): ResolvedModelRoute | null
  getModelSlotView(slotId: AuxiliaryModelSlotId): ModelSlotView
  invokeAuxiliaryModel(input: AuxiliaryModelPromptInput): Promise<AuxiliaryModelCallResult>
  getDailyTokenBudget(): number
  isDailyBudgetExceeded(): boolean
  getDailyForegroundTokenBudget(): number
  isDailyForegroundBudgetExceeded(): boolean
  /** Current live automatic context-compaction trigger ratio (`0.15–0.85`, default `0.3`). */
  getAutoCompactionThresholdRatio(): number
  feedbackProactiveSuggest(): boolean
  /** Record that context compaction started for `sessionId` (published over SSE for live UI feedback). */
  reportCompactionStart(sessionId: string, trigger: CompactionTriggerKind): void
  /** Record that context compaction ended for `sessionId` (clears active state; optionally records error). */
  reportCompactionEnd(sessionId: string, errorMessage?: string, trigger?: CompactionTriggerKind): void
  /** Dismiss any recorded compaction error notice for `sessionId` (returns true if cleared). */
  clearCompactionError(sessionId: string): boolean
  registerPricingRate(rate: ModelPricingRatePerMillion): void
  registerPricingResolver(resolver: ModelPricingResolver): () => void
  getUsageRecordsPage(offset?: number, limit?: number): UsageRecordsPage

  /** Register a plugin slice onto the shared `/api/apsis/stream` multiplexed SSE bus. */
  registerStreamTopic<T>(topic: string, getSnapshot: () => T): () => void
  /** Broadcast a change notification for a registered topic over `/api/apsis/stream`. */
  publishStreamTopic(topic: string): void

  reportError(where: string, err: unknown): ApsisLastError
  clearLastError(): void

  /** Inspect live UI shell mode (`'apsis'` vs `'native'`), HMR hot-switch availability, and CLI patch override status. */
  getUiMode(): Promise<ApsisUiModeStatus>
  /** Atomically switch between `ui-layout` (native) and `apsis-ui-shell` (Apsis) and persist in `cordis.patch.yml`. */
  setUiMode(mode: ApsisUiMode): Promise<ApsisUiModeSwitchResult>

  getSnapshot(): ApsisCoreInfraSnapshot
  subscribe(listener: (snapshot: ApsisCoreInfraSnapshot) => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisRuntime: ApsisRuntime
    apsisCoreInfra: ApsisCoreInfraService
  }
}

const ModelRouteSchema = z.object({
  provider: z.string().default(''),
  model: z.string().default(''),
})

export const Config = z.object({
  version: z.string().default(manifest.version).hidden(),
  storageDir: z.string().hidden(),
  feedbackProactiveSuggest: z.boolean().default(true).volatile().extra(
    'apsisUi',
    uiMeta({ group: 'feedback', order: 60, i18nKey: 'apsis.coreInfra.fields.feedbackProactiveSuggest' }),
  ),
  auxiliaryModel: ModelRouteSchema.default({ provider: '', model: '' })
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'auxiliary_models',
        order: 5,
        i18nKey: 'apsis.coreInfra.fields.auxiliaryModel',
      }),
    ),
  organizerModel: ModelRouteSchema.default({ provider: '', model: '' })
    .volatile()
    .hidden(),
  judgeModel: ModelRouteSchema.default({ provider: '', model: '' })
    .volatile()
    .hidden(),
  yieldCooldownMs: z
    .number()
    .min(0)
    .max(60_000)
    .default(1500)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'scheduler',
        order: 30,
        advanced: true,
        i18nKey: 'apsis.coreInfra.fields.yieldCooldownMs',
      }),
    ),
  maxConcurrentTasks: z
    .number()
    .min(1)
    .max(8)
    .default(1)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'scheduler',
        order: 40,
        advanced: true,
        i18nKey: 'apsis.coreInfra.fields.maxConcurrentTasks',
      }),
    ),
  dailyBackgroundTokenBudget: z
    .number()
    .min(0)
    .max(100_000_000)
    .default(0)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'scheduler',
        order: 45,
        advanced: true,
        i18nKey: 'apsis.coreInfra.fields.dailyBackgroundTokenBudget',
      }),
    ),
  dailyForegroundTokenBudget: z
    .number()
    .min(0)
    .max(100_000_000)
    .default(0)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'scheduler',
        order: 46,
        advanced: true,
        i18nKey: 'apsis.coreInfra.fields.dailyForegroundTokenBudget',
      }),
    ),
  autoCompactionThresholdRatio: z
    .number()
    .min(MIN_AUTO_COMPACTION_THRESHOLD_RATIO)
    .max(MAX_AUTO_COMPACTION_THRESHOLD_RATIO)
    .default(DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'compaction',
        order: 50,
        i18nKey: 'apsis.coreInfra.fields.autoCompactionThresholdRatio',
      }),
    ),
})

export interface Config {
  version?: string
  storageDir?: string
  feedbackProactiveSuggest?: Volatile<boolean> | boolean
  auxiliaryModel?: Volatile<ModelRouteConfig> | ModelRouteConfig
  organizerModel?: Volatile<ModelRouteConfig> | ModelRouteConfig
  judgeModel?: Volatile<ModelRouteConfig> | ModelRouteConfig
  yieldCooldownMs?: Volatile<number> | number
  maxConcurrentTasks?: Volatile<number> | number
  dailyBackgroundTokenBudget?: Volatile<number> | number
  dailyForegroundTokenBudget?: Volatile<number> | number
  autoCompactionThresholdRatio?: Volatile<number> | number
}

export const name = 'apsis-core-infra'

export function apply(ctx: Context, config: Config = {}): void {
  const profileCtx = (ctx as unknown as { get(key: string): { name?: string } | undefined }).get('profileContext')
  let disposed = false

  // Opt out of raw auto-form generation because our client entry mounts a dedicated i18n settings view
  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  const baseStorageDir = config.storageDir ?? dshHomePath('storages')
  const usageFilePath = join(baseStorageDir, 'apsis-background-usage.json')
  const generationsFilePath = join(baseStorageDir, 'apsis-generations.json')
  const coreInstanceId = `ci_${randomUUID()}`

  interface ExternalTopicRegistration {
    readonly getSnapshot: () => unknown
    disposeBridge?: () => void
  }

  const listeners = new Set<(snapshot: ApsisCoreInfraSnapshot) => void>()
  const externalTopics = new Map<string, ExternalTopicRegistration>()
  const topicRevisionHighWater = new Map<string, number>()

  let sseBridge: CoreInfraWebBridgeHandle | undefined
  let inboxBurstBusy = false
  let inboxBurstResetTimer: ReturnType<typeof setTimeout> | undefined
  let snapshotRevision = 1
  let modelSlotsRevision = 1
  let lastError: ApsisLastError | null = null
  const activeCompactions = new Map<string, CompactionActivityEntry>()
  const engineOwnedCompactions = new Set<string>()
  const compactionLastErrors = new Map<string, CompactionErrorEntry>()
  const MAX_COMPACTION_ERROR_ENTRIES = 64
  const MAX_COMPACTION_ERROR_MESSAGE_LEN = 240

  const sanitizeCompactionErrorMessage = (raw: string): string => {
    const cleaned = raw
      .replace(/\s+/g, ' ')
      .replace(/\bdsh\s+web\b/gi, 'Apsis')
      .replace(/\bDSH\b/g, 'Apsis')
      .trim()
    if (cleaned.length <= MAX_COMPACTION_ERROR_MESSAGE_LEN) return cleaned
    return `${cleaned.slice(0, MAX_COMPACTION_ERROR_MESSAGE_LEN - 1)}…`
  }

  const normalizeCompactionSessionId = (raw: string): string => raw.trim().replace(/^s_/, '')

  let markModelSlotsBroadcasted: (() => void) | undefined

  const emitChange = (): void => {
    if (disposed) return
    markModelSlotsBroadcasted?.()
    snapshotRevision += 1
    sseBridge?.publishTopic('core-infra')
    if (listeners.size > 0) {
      const snap = buildSnapshot()
      for (const listener of listeners) {
        try {
          listener(snap)
        } catch {
          // Subscriber error isolation
        }
      }
    }
  }

  const reportError = (where: string, err: unknown): ApsisLastError => {
    const entry: ApsisLastError = {
      at: Date.now(),
      where,
      message: err instanceof Error ? err.message : String(err),
    }
    lastError = entry
    emitChange()
    return entry
  }

  const clearLastError = (): void => {
    if (lastError === null) return
    lastError = null
    emitChange()
  }

  const reportCompactionStart = (sessionId: string, trigger: CompactionTriggerKind): void => {
    const cleanSid = normalizeCompactionSessionId(sessionId)
    if (!cleanSid || disposed) return
    if (trigger !== 'manual') {
      engineOwnedCompactions.add(cleanSid)
    }
    const existing = activeCompactions.get(cleanSid)
    if (existing && existing.trigger === trigger) return
    activeCompactions.set(cleanSid, {
      sessionId: cleanSid,
      trigger,
      startedAt: Date.now(),
    })
    emitChange()
  }

  const reportCompactionEnd = (
    sessionId: string,
    errorMessage?: string,
    trigger?: CompactionTriggerKind,
  ): void => {
    const cleanSid = normalizeCompactionSessionId(sessionId)
    if (!cleanSid || disposed) return
    const active = activeCompactions.get(cleanSid)
    engineOwnedCompactions.delete(cleanSid)
    let changed = activeCompactions.delete(cleanSid)
    const trimmedErr =
      typeof errorMessage === 'string' ? sanitizeCompactionErrorMessage(errorMessage) : ''
    if (trimmedErr.length > 0) {
      const effectiveTrigger = trigger ?? active?.trigger ?? 'pressure'
      compactionLastErrors.delete(cleanSid)
      compactionLastErrors.set(cleanSid, {
        sessionId: cleanSid,
        trigger: effectiveTrigger,
        at: Date.now(),
        message: trimmedErr,
      })
      while (compactionLastErrors.size > MAX_COMPACTION_ERROR_ENTRIES) {
        const oldest = compactionLastErrors.keys().next().value
        if (oldest === undefined) break
        compactionLastErrors.delete(oldest)
      }
      changed = true
    } else if (compactionLastErrors.delete(cleanSid)) {
      changed = true
    }
    if (changed) emitChange()
  }

  const clearCompactionError = (sessionId: string): boolean => {
    const cleanSid = normalizeCompactionSessionId(sessionId)
    if (!cleanSid || disposed) return false
    if (compactionLastErrors.delete(cleanSid)) {
      emitChange()
      return true
    }
    return false
  }

  const isHostForegroundBusy = (): boolean => {
    if (inboxBurstBusy) return true
    const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get('agents')
    if (!agentsSvc) return false
    try {
      return agentsSvc.list().some(agent => isForegroundAgent(agent) && agent.status === 'running')
    } catch {
      return false
    }
  }

  const scheduler = new BackgroundTaskScheduler({
    generationsFilePath,
    getYieldCooldownMs: () => readVolatile(config.yieldCooldownMs, 1500),
    getMaxConcurrent: () => readVolatile(config.maxConcurrentTasks, 1),
    isExternalForegroundBusy: isHostForegroundBusy,
    onChange: emitChange,
  })

  const getDailyTokenBudget = (): number =>
    Math.max(0, Math.floor(readVolatile(config.dailyBackgroundTokenBudget, 0)))

  const getDailyForegroundTokenBudget = (): number =>
    Math.max(0, Math.floor(readVolatile(config.dailyForegroundTokenBudget, 0)))

  const getAutoCompactionThresholdRatio = (): number =>
    clampAutoCompactionThresholdRatio(
      readVolatile(config.autoCompactionThresholdRatio, DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO),
    )

  let ledgerInitialized = false
  const ledger = new BackgroundUsageLedger({
    storageFilePath: usageFilePath,
    getDailyTokenBudget,
    getDailyForegroundTokenBudget,
    onChange: emitChange,
    onStorageError: (health, err) => {
      if (!ledgerInitialized) return
      reportError(`core-infra:usage-ledger:${health}`, err)
    },
  })
  ledgerInitialized = true
  if (ledger.getStorageHealth() !== 'ok') {
    reportError(
      `core-infra:usage-ledger:${ledger.getStorageHealth()}`,
      ledger.getStorageError() ?? `Usage ledger is ${ledger.getStorageHealth()}`,
    )
  }

  const normalizeConfiguredRoute = (raw: ModelRouteConfig | null | undefined): ModelRouteConfig | null => {
    if (!raw) return null
    const provider = raw.provider.trim()
    const model = raw.model.trim()
    if (!provider || !model) return null
    return { provider, model }
  }

  const readConfiguredSlot = (slotId: AuxiliaryModelSlotId): ModelRouteConfig | null => {
    const unified = normalizeConfiguredRoute(
      readVolatile(config.auxiliaryModel, { provider: '', model: '' }),
    )
    if (unified) return unified
    const legacyOrganizer = normalizeConfiguredRoute(
      readVolatile(config.organizerModel, { provider: '', model: '' }),
    )
    const legacyJudge = normalizeConfiguredRoute(
      readVolatile(config.judgeModel, { provider: '', model: '' }),
    )
    if (slotId === 'judge') {
      return legacyJudge ?? legacyOrganizer
    }
    return legacyOrganizer ?? legacyJudge
  }

  const readDefaultModelFallback = (): ModelRouteConfig | null => {
    const defaultModelSvc = (
      ctx as unknown as { get(k: 'agentDefaultModel'): Context['agentDefaultModel'] | undefined }
    ).get('agentDefaultModel')
    if (!defaultModelSvc) return null
    try {
      const sel = defaultModelSvc.currentSelection()
      if (sel.provider && sel.model) {
        return { provider: sel.provider, model: sel.model }
      }
    } catch {
      // Default model may not be initialized yet in clean profile
    }
    return null
  }

  const models = new AuxiliaryModelGateway({
    getConfiguredSlot: readConfiguredSlot,
    getDefaultModelFallback: readDefaultModelFallback,
    getLlmRuntime: () => (ctx as unknown as { get(k: 'llm'): Context['llm'] | undefined }).get('llm'),
    getDailyTokenBudget,
    getDailyForegroundTokenBudget,
    ledger,
  })

  // Wire real-time foreground yielding signals from Host root context (guarded against installFailLoud)
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    try {
      if (!isForegroundAgent(agent) || message.source.kind !== 'user') return
      inboxBurstBusy = true
      if (inboxBurstResetTimer !== undefined) clearTimeout(inboxBurstResetTimer)
      inboxBurstResetTimer = setTimeout(() => {
        try {
          inboxBurstResetTimer = undefined
          inboxBurstBusy = false
          scheduler.notifyForegroundActivity()
        } catch (err) {
          reportError('core-infra:inbox-burst-timer', err)
        }
      }, 500)
      inboxBurstResetTimer.unref?.()
      scheduler.notifyForegroundActivity()
    } catch (err) {
      reportError('core-infra:inbox-inserted', err)
    }
  })

  ctx.on('agent/status', ({ agent, status }) => {
    try {
      if (!isForegroundAgent(agent)) return
      if (status === 'running') {
        if (inboxBurstResetTimer !== undefined) {
          clearTimeout(inboxBurstResetTimer)
          inboxBurstResetTimer = undefined
        }
        inboxBurstBusy = false
      }
      scheduler.notifyForegroundActivity()
    } catch (err) {
      reportError('core-infra:agent-status', err)
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    try {
      const cleanSid = normalizeCompactionSessionId(String(agent.session?.id ?? agent.id ?? ''))
      if (cleanSid) {
        engineOwnedCompactions.delete(cleanSid)
        if (activeCompactions.delete(cleanSid)) {
          emitChange()
        }
      }
      if (!isForegroundAgent(agent)) return
      scheduler.notifyForegroundActivity()
    } catch (err) {
      reportError('core-infra:agent-disposed', err)
    }
  })

  ctx.on('session/event' as never, (session: { readonly id?: unknown }, event: { readonly type?: unknown; readonly data?: unknown }) => {
    try {
      if (!event || typeof event !== 'object') return
      const sid = normalizeCompactionSessionId(String(session?.id ?? ''))
      if (!sid) return
      // P2-04: Single telemetry owner per logical compaction — ignore inner-region host events
      // while `ApsisCompactionEngine` owns an outer pressure / overflow / model-switch operation.
      if (engineOwnedCompactions.has(sid)) return
      if (event.type === 'compaction/start') {
        const data = event.data as
          | { readonly trigger?: unknown; readonly sourceCommandId?: unknown }
          | undefined
        const rawTrigger = data?.trigger
        const trigger: CompactionTriggerKind =
          rawTrigger === 'manual' ||
          rawTrigger === 'context-overflow' ||
          rawTrigger === 'model-switch' ||
          rawTrigger === 'pressure'
            ? rawTrigger
            : 'manual'
        reportCompactionStart(sid, trigger)
      } else if (event.type === 'compaction/end') {
        const data = event.data as { readonly error?: unknown; readonly outcome?: unknown } | undefined
        const errMsg =
          typeof data?.error === 'string'
            ? data.error
            : data?.error && typeof data.error === 'object' && typeof (data.error as { message?: unknown }).message === 'string'
              ? String((data.error as { message: string }).message)
              : undefined
        reportCompactionEnd(sid, errMsg)
      }
    } catch {
      // Never propagate telemetry hook errors into session event pipeline
    }
  })

  let lastModelSlotsSig = ''
  let lastBroadcastModelSlotsSig = ''

  const computeModelSlotsViews = () => {
    const auxiliary = models.getSlotView('auxiliary')
    const organizer = models.getSlotView('organizer')
    const judge = models.getSlotView('judge')
    const sig = JSON.stringify({ auxiliary, organizer, judge })
    return { auxiliary, organizer, judge, sig }
  }

  markModelSlotsBroadcasted = () => {
    lastBroadcastModelSlotsSig = computeModelSlotsViews().sig
  }
  // Seed both snapshot & broadcast signatures at initial boot so ordinary getSnapshot() reads
  // never swallow subsequent cross-fiber `app-boot/config-reload` broadcasts (P2-03).
  const initialModelSlotsSig = computeModelSlotsViews().sig
  lastModelSlotsSig = initialModelSlotsSig
  lastBroadcastModelSlotsSig = initialModelSlotsSig

  const syncModelSlotsOnExternalReload = (): void => {
    if (disposed) return
    const { sig } = computeModelSlotsViews()
    if (sig !== lastBroadcastModelSlotsSig) {
      emitChange()
    }
  }

  ctx.on('loader/volatile-update' as never, () => {
    try {
      scheduler.notifyConfigUpdated()
      emitChange()
    } catch (err) {
      reportError('core-infra:volatile-update', err)
    }
  })

  // Cross-fiber live sync for `agent-default-model`: Cordis `loader/volatile-update` only fires on
  // the owning plugin fiber, while `app-boot/config-reload` broadcasts on root after any config reload.
  ctx.on(
    'app-boot/config-reload' as never,
    () => {
      try {
        syncModelSlotsOnExternalReload()
      } catch (err) {
        reportError('core-infra:config-reload', err)
      }
    },
    { global: true },
  )

  ctx.inject(['agentDefaultModel' as never], child => {
    child.effect(() => {
      syncModelSlotsOnExternalReload()
      return () => {
        queueMicrotask(() => {
          if (!disposed) syncModelSlotsOnExternalReload()
        })
      }
    }, 'apsis-core-infra: agent-default-model-sync')
  })

  // Dynamic auto-title provider routed through the unified auxiliary model slot (`session:title`).
  ctx.inject(['sessionTitle', 'llm'], child => {
    child.effect(() => {
      try {
        const dispose = registerApsisSessionTitleProvider(child, {
          getConfiguredAuxiliaryRoute: () => readConfiguredSlot('auxiliary'),
          getDefaultModelFallback: readDefaultModelFallback,
          ledger,
        })
        return () => dispose()
      } catch (err) {
        reportError('core-infra:session-title', err)
        return () => {}
      }
    }, 'apsis-core-infra: session-title')
  })

  const registerStreamTopic = <T>(topic: string, getSnapshot: () => T): (() => void) => {
    const prev = externalTopics.get(topic)
    const entry: ExternalTopicRegistration = { getSnapshot }
    externalTopics.set(topic, entry)
    if (sseBridge) {
      // Register new producer first so `sse-bridge` swaps ownership cleanly without emitting a spurious removal,
      // then dispose previous registration safely (mirrors sse-bridge.ts:345 identity check).
      entry.disposeBridge = sseBridge.registerTopic(topic, getSnapshot)
      if (prev) {
        const prevDispose = prev.disposeBridge
        prev.disposeBridge = undefined
        prevDispose?.()
      }
    }
    let disposedEntry = false
    return () => {
      if (disposedEntry) return
      disposedEntry = true
      if (externalTopics.get(topic) !== entry) return
      externalTopics.delete(topic)
      const unreg = entry.disposeBridge
      entry.disposeBridge = undefined
      unreg?.()
    }
  }

  const publishStreamTopic = (topic: string): void => {
    sseBridge?.publishTopic(topic)
  }

  const uiModeController = createUiModeController({
    getProfileContext: () =>
      (ctx as unknown as { get(k: 'profileContext'): ProfileContextLike | undefined }).get('profileContext'),
    getHmr: () => (ctx as unknown as { get(k: 'hmr'): HmrServiceLike | undefined }).get('hmr'),
    getLoader: () => (ctx as unknown as { get(k: 'loader'): LoaderServiceLike | undefined }).get('loader'),
    onInternalError: err => reportError('core-infra:ui-mode', err),
  })

  // Mount authenticated multiplexed SSE, JSON snapshot, and atomic UI-mode endpoints when `webServer` is active
  ctx.inject(['webServer'], child => {
    child.effect(() => {
      const admitRequest = (req: IncomingMessage): ConnectionRequestAdmission => {
        const conn = (ctx as unknown as { get(k: 'connection'): HostConnectionAuthLike | undefined }).get('connection')
        return resolveConnectionRequestAdmission(conn, req, 503)
      }
      const rejectUnauthorized = (req: IncomingMessage): number | undefined => {
        const decision = admitRequest(req)
        return decision.ok ? undefined : decision.status
      }

      sseBridge = mountCoreInfraWebRoutes({
        webServer: child.webServer,
        getCoreSnapshot: buildSnapshot,
        getUsageRecordsPage: (offset, limit) => ledger.getRecordsPage(offset, limit),
        clearCompactionError,
        getLspAutoSnapshot: () => {
          const svc = (
            ctx as unknown as { get(k: string): { getSnapshot?(): unknown } | undefined }
          ).get('apsisLspAuto')
          return typeof svc?.getSnapshot === 'function' ? svc.getSnapshot() : null
        },
        admitRequest,
        rejectUnauthorized,
        topicRevisions: topicRevisionHighWater,
        instanceId: coreInstanceId,
      })

      const disposeFeedback = mountFeedbackSubmit(child.webServer, admitRequest)
      const media = mountMediaRoutes(child.webServer, admitRequest, key => (child as unknown as { get: MediaServices }).get(key))
      const stopUpload = child.on('connection/request' as never, media.upload)
      const disposeUiModeRoute = mountUiModeWebRoute({
        webServer: child.webServer,
        controller: uiModeController,
        rejectUnauthorized,
        onInternalError: err => reportError('core-infra:ui-mode', err),
      })

      const disposeNativePickerRoute = mountNativePathPickerRoute({
        webServer: child.webServer,
        rejectUnauthorized,
        getDirectoryPicker: () =>
          (ctx as unknown as { get(k: 'directoryPicker'): HostDirectoryPickerLike | undefined }).get(
            'directoryPicker',
          ),
        onInternalError: err => reportError('core-infra:pick-path', err),
      })

      const disposeOpenDirectoryRoute = mountOpenLocalDirectoryRoute({
        webServer: child.webServer,
        rejectUnauthorized,
        onInternalError: err => reportError('core-infra:open-directory', err),
      })

      for (const [topic, entry] of externalTopics.entries()) {
        entry.disposeBridge = sseBridge.registerTopic(topic, entry.getSnapshot)
      }

      return () => {
        disposeOpenDirectoryRoute()
        disposeFeedback()
        stopUpload()
        media.dispose()
        disposeNativePickerRoute()
        disposeUiModeRoute()
        for (const entry of externalTopics.values()) {
          entry.disposeBridge = undefined
        }
        sseBridge?.dispose()
        sseBridge = undefined
      }
    })
  })

  const info: ApsisRuntimeInfo = Object.freeze({
    version: config.version ?? manifest.version,
    profileName: profileCtx?.name ?? 'apsis',
    startedAt: Date.now(),
  })

  const feedbackRedaction = feedbackRedactionHints(localIdentity(), randomInt(2 ** 32))
  function buildSnapshot(): ApsisCoreInfraSnapshot {
    const { auxiliary, organizer, judge, sig } = computeModelSlotsViews()
    if (sig !== lastModelSlotsSig) {
      lastModelSlotsSig = sig
      modelSlotsRevision += 1
    }

    return {
      revision: snapshotRevision,
      runtime: info,
      feedbackRedaction,
      feedbackEnvironment: {
        appVersion: info.version,
        platform: process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux',
        arch: process.arch,
      },
      scheduler: scheduler.getSnapshot(),
      modelSlots: {
        revision: modelSlotsRevision,
        auxiliary,
        organizer,
        judge,
      },
      usage: ledger.getSnapshot(),
      compaction: {
        autoThresholdRatio: getAutoCompactionThresholdRatio(),
        defaultThresholdRatio: DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO,
        minThresholdRatio: MIN_AUTO_COMPACTION_THRESHOLD_RATIO,
        maxThresholdRatio: MAX_AUTO_COMPACTION_THRESHOLD_RATIO,
        ...(activeCompactions.size > 0
          ? { activeSessions: Object.fromEntries(activeCompactions.entries()) }
          : {}),
        ...(compactionLastErrors.size > 0
          ? { lastErrors: Object.fromEntries(compactionLastErrors.entries()) }
          : {}),
      },
      lastError,
    }
  }

  const runtimeService: ApsisRuntime = {
    info,
    get isDisposed(): boolean {
      return disposed
    },
  }

  const coreInfraService: ApsisCoreInfraService = {
    info,
    get isDisposed(): boolean {
      return disposed
    },
    scheduler,
    ledger,
    models,
    getGeneration: scopeKey => scheduler.getGeneration(scopeKey),
    bumpGeneration: scopeKey => scheduler.bumpGeneration(scopeKey),
    enqueueTask: input => scheduler.enqueue(input),
    cancelTask: (taskId, reason) => scheduler.cancelTask(taskId, reason),
    cancelByScope: (scopeKey, reason) => scheduler.cancelByScope(scopeKey, reason),
    resolveModelSlot: target => models.resolveSlot(target),
    getModelSlotView: slotId => models.getSlotView(slotId),
    invokeAuxiliaryModel: input => models.invoke(input),
    getDailyTokenBudget,
    isDailyBudgetExceeded: () => ledger.isDailyBudgetExceeded(getDailyTokenBudget()),
    getDailyForegroundTokenBudget,
    isDailyForegroundBudgetExceeded: () =>
      ledger.isDailyForegroundBudgetExceeded(getDailyForegroundTokenBudget()),
    getAutoCompactionThresholdRatio,
    feedbackProactiveSuggest: () => readVolatile(config.feedbackProactiveSuggest, true),
    reportCompactionStart,
    reportCompactionEnd,
    clearCompactionError,
    registerPricingRate: rate => ledger.registerPricingRate(rate),
    registerPricingResolver: resolver => ledger.registerPricingResolver(resolver),
    getUsageRecordsPage: (offset, limit) => ledger.getRecordsPage(offset, limit),
    registerStreamTopic,
    publishStreamTopic,
    reportError,
    clearLastError,
    getUiMode: () => uiModeController.getStatus(),
    setUiMode: mode => uiModeController.setUiMode(mode),
    getSnapshot: buildSnapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  ctx.provide('apsisRuntime', runtimeService)
  ctx.provide('apsisCoreInfra', coreInfraService)

  ctx.effect(() => async () => {
    disposed = true
    if (inboxBurstResetTimer !== undefined) {
      clearTimeout(inboxBurstResetTimer)
      inboxBurstResetTimer = undefined
    }
    for (const entry of externalTopics.values()) {
      entry.disposeBridge = undefined
    }
    externalTopics.clear()
    activeCompactions.clear()
    compactionLastErrors.clear()
    sseBridge?.dispose()
    sseBridge = undefined
    listeners.clear()
    await scheduler.dispose()
    await models.dispose()
    ledger.dispose()
  })
}

export default {
  name,
  Config,
  apply,
}

export type {
  ApsisSessionTitlePolicy,
  ApsisSessionTitleProviderDeps,
  BackgroundTaskExecutionContext,
  BackgroundTaskHandle,
  EnqueueBackgroundTaskInput,
}
