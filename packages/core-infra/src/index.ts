import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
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
import { mountCoreInfraWebRoutes, type CoreInfraSseBridgeHandle } from './sse-bridge.js'
import type {
  ApsisCoreInfraSnapshot,
  ApsisFieldUiMeta,
  ApsisRuntime,
  ApsisRuntimeInfo,
  AuxiliaryModelSlotId,
  ModelRouteConfig,
  ModelSlotView,
  ResolvedModelRoute,
} from './types.js'
import { BackgroundUsageLedger, type ModelPricingRatePerMillion } from './usage-ledger.js'

export * from './errors.js'
export * from './model-slots.js'
export * from './scheduler.js'
export * from './sse-bridge.js'
export * from './types.js'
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
  registerPricingRate(rate: ModelPricingRatePerMillion): void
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
  version: z.string().default('0.1.0').hidden(),
  storageDir: z.string().hidden(),
  organizerModel: ModelRouteSchema.default({ provider: '', model: '' })
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'auxiliary_models',
        order: 10,
        i18nKey: 'apsis.coreInfra.fields.organizerModel',
      }),
    ),
  judgeModel: ModelRouteSchema.default({ provider: '', model: '' })
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'auxiliary_models',
        order: 20,
        i18nKey: 'apsis.coreInfra.fields.judgeModel',
      }),
    ),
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
})

export interface Config {
  version?: string
  storageDir?: string
  organizerModel?: Volatile<ModelRouteConfig> | ModelRouteConfig
  judgeModel?: Volatile<ModelRouteConfig> | ModelRouteConfig
  yieldCooldownMs?: Volatile<number> | number
  maxConcurrentTasks?: Volatile<number> | number
}

export const name = 'apsis-core-infra'

interface HostConnectionGate {
  requestRejection?(req: IncomingMessage): number | undefined
}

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

  const listeners = new Set<(snapshot: ApsisCoreInfraSnapshot) => void>()
  let sseBridge: CoreInfraSseBridgeHandle | undefined
  let inboxBurstBusy = false
  let inboxBurstResetTimer: ReturnType<typeof setTimeout> | undefined

  const emitChange = (): void => {
    if (disposed) return
    sseBridge?.broadcast()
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

  const isHostForegroundBusy = (): boolean => {
    if (inboxBurstBusy) return true
    const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get('agents')
    if (!agentsSvc) return false
    return agentsSvc.list().some(agent => isForegroundAgent(agent) && agent.status === 'running')
  }

  const scheduler = new BackgroundTaskScheduler({
    generationsFilePath,
    getYieldCooldownMs: () => readVolatile(config.yieldCooldownMs, 1500),
    getMaxConcurrent: () => readVolatile(config.maxConcurrentTasks, 1),
    isExternalForegroundBusy: isHostForegroundBusy,
    onChange: emitChange,
  })

  const ledger = new BackgroundUsageLedger({
    storageFilePath: usageFilePath,
    onChange: emitChange,
  })

  const models = new AuxiliaryModelGateway({
    getConfiguredSlot: slotId => {
      const raw =
        slotId === 'organizer'
          ? readVolatile(config.organizerModel, { provider: '', model: '' })
          : readVolatile(config.judgeModel, { provider: '', model: '' })
      return raw
    },
    getDefaultModelFallback: () => {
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
    },
    getLlmRuntime: () => (ctx as unknown as { get(k: 'llm'): Context['llm'] | undefined }).get('llm'),
    ledger,
  })

  // Wire real-time foreground yielding signals from Host root context (events bubble from session scopes)
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!isForegroundAgent(agent) || message.source.kind !== 'user') return
    inboxBurstBusy = true
    if (inboxBurstResetTimer !== undefined) clearTimeout(inboxBurstResetTimer)
    inboxBurstResetTimer = setTimeout(() => {
      inboxBurstResetTimer = undefined
      inboxBurstBusy = false
      scheduler.notifyForegroundActivity()
    }, 500)
    inboxBurstResetTimer.unref?.()
    scheduler.notifyForegroundActivity()
  })

  ctx.on('agent/status', ({ agent, status }) => {
    if (!isForegroundAgent(agent)) return
    if (status === 'running') {
      if (inboxBurstResetTimer !== undefined) {
        clearTimeout(inboxBurstResetTimer)
        inboxBurstResetTimer = undefined
      }
      inboxBurstBusy = false
    }
    scheduler.notifyForegroundActivity()
  })

  ctx.on('agent/disposed', ({ agent }) => {
    if (!isForegroundAgent(agent)) return
    scheduler.notifyForegroundActivity()
  })

  // Mount authenticated SSE & JSON snapshot endpoints when `webServer` is active
  ctx.inject(['webServer'], child => {
    child.effect(() => {
      const rejectUnauthorized = (req: IncomingMessage): number | undefined => {
        const conn = (ctx as unknown as { get(k: 'connection'): HostConnectionGate | undefined }).get('connection')
        if (!conn || typeof conn.requestRejection !== 'function') {
          // Fail closed when Host authentication gate is not ready
          return 503
        }
        return conn.requestRejection(req)
      }

      sseBridge = mountCoreInfraWebRoutes(child.webServer, buildSnapshot, rejectUnauthorized)
      return () => {
        sseBridge?.dispose()
        sseBridge = undefined
      }
    })
  })

  const info: ApsisRuntimeInfo = Object.freeze({
    version: config.version ?? '0.1.0',
    profileName: profileCtx?.name ?? 'apsis',
    startedAt: Date.now(),
  })

  function buildSnapshot(): ApsisCoreInfraSnapshot {
    return {
      runtime: info,
      scheduler: scheduler.getSnapshot(),
      modelSlots: {
        organizer: models.getSlotView('organizer'),
        judge: models.getSlotView('judge'),
      },
      usage: ledger.getSnapshot(),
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
    registerPricingRate: rate => ledger.registerPricingRate(rate),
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

  ctx.effect(() => () => {
    disposed = true
    if (inboxBurstResetTimer !== undefined) {
      clearTimeout(inboxBurstResetTimer)
      inboxBurstResetTimer = undefined
    }
    sseBridge?.dispose()
    sseBridge = undefined
    listeners.clear()
    void scheduler.dispose()
  })
}

export default {
  name,
  Config,
  apply,
}

export type { BackgroundTaskExecutionContext, BackgroundTaskHandle, EnqueueBackgroundTaskInput }
