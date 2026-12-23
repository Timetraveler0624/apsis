import type { ReactNode } from 'react'
import {
  createApsisStoreHooks,
  readApsisClients,
  type ApsisServiceLookupLike,
} from '../chat/apsis-stores.js'
import type {
  Batch1SlotRegisterOptions,
  Batch1SlotRegistryLike,
  ResolveShellTranslate,
} from '../chat/register-chat-slots.js'
import { APSIS_SHELL_LOCALE_NS, createShellTranslator } from '../i18n.js'
import type { ApsisOnboardingController } from '../onboarding/onboarding-store.js'
import type { HostObservable } from '../shell/layout-store.js'
import { createApsisContextVialSlot } from './ApsisContextVial.js'
import {
  createApsisModelEffortSlot,
  type ModelEffortSlotFactoryDeps,
  type PrismModelDirectoryLike,
} from './ApsisModelEffortPicker.js'
import {
  createApsisPermissionShieldSlot,
  type PermissionCatalogSnapshotLike,
  type PermissionPresetOptionLike,
} from './ApsisPermissionShield.js'
import {
  clearAllTurnVersionPreviews,
  createApsisRegenerateActionSlot,
} from './ApsisRegenerateAction.js'
import type { MinimalModelEffortStorage } from './hysteresis-slider.js'
import {
  createTeamDisableModalTagger,
  type ModelSlotBridgeRegistryLike,
  type ModelSlotLocaleFaceLike,
} from './model-slot-bridge.js'

export interface PrismSessionCommandOutcomeLike {
  readonly kind?: 'success' | 'error'
  readonly text?: string
}

export interface PrismSessionFaceLike {
  command?(commandLine: string): Promise<
    | {
        readonly ok: boolean
        readonly value?: {
          readonly matched?: boolean
          readonly result?: PrismSessionCommandOutcomeLike
          readonly execution?: { readonly result?: PrismSessionCommandOutcomeLike }
        }
        readonly error?: { readonly code?: string; readonly message?: string }
      }
    | unknown
  >
}

export interface PrismSessionsServiceLike {
  binding?(sessionId: string): { readonly session?: PrismSessionFaceLike } | undefined
  subagentAddress?(sessionId: string): unknown
}

export interface PrismModelDirectoriesServiceLike {
  directoryFor(sessionId: string): PrismModelDirectoryLike
}

export interface PrismPermissionCatalogRemoteLike {
  catalog(): Promise<
    | {
        readonly ok: true
        readonly value: {
          readonly options: readonly PermissionPresetOptionLike[]
          readonly defaultOptions?: readonly PermissionPresetOptionLike[]
          readonly defaultPreset?: string
        }
      }
    | {
        readonly ok: false
        readonly error?: { readonly code?: string; readonly message?: string }
      }
  >
}

export interface PrismRemoteServiceLike {
  readonly permissionPresets?: PrismPermissionCatalogRemoteLike
  $on?(event: string, listener: () => void): () => void
}

export interface PrismConnectionHandleLike {
  readonly generation?: HostObservable<{ readonly id?: number } | null | undefined>
}

export interface Batch2PrismSlotContextLike extends ApsisServiceLookupLike {
  readonly slots: Batch1SlotRegistryLike & ModelSlotBridgeRegistryLike
  readonly locale?: ModelSlotLocaleFaceLike
  readonly sessions?: PrismSessionsServiceLike
  readonly modelDirectories?: PrismModelDirectoriesServiceLike
  readonly remote?: PrismRemoteServiceLike
  readonly connection?: PrismConnectionHandleLike
}

export interface RegisterBatch2PrismSlotsDeps {
  readonly resolveT?: ResolveShellTranslate
  /** Optional override for dispatching session slash commands (`/compact`, `/permission <preset>`). */
  readonly runCommand?: (sessionId: string, commandLine: string) => Promise<unknown>
  /** Optional override for resolving a session's model directory. */
  readonly getModelDirectory?: (sessionId: string) => PrismModelDirectoryLike | null | undefined
  /** Optional dynamic permission catalog observable override. */
  readonly permissionCatalogStore?: HostObservable<PermissionCatalogSnapshotLike>
  readonly loadPermissionCatalog?: () => void
  /** Optional override for resolving available permission preset options. */
  readonly getPermissionOptions?: () => readonly PermissionPresetOptionLike[] | undefined
  readonly projectionConfirmTimeoutMs?: number
  /** Optional storage override for per-model reasoning effort persistence. */
  readonly storage?: MinimalModelEffortStorage | null
  /** Optional zero-model onboarding controller for showing `Set up model` in the picker trigger. */
  readonly onboardingController?: ApsisOnboardingController
  /** Optional settings models store supplying provider display hints (`baseURL`, `defaultBaseURL`, `declared`, `apiKeyEnv`). */
  readonly modelsStateStore?: ModelEffortSlotFactoryDeps['modelsStateStore']
  /** Lazy loader invoked on picker open when `modelsStateStore` is still `'idle'`. */
  readonly loadModelsState?: ModelEffortSlotFactoryDeps['loadModelsState']
}

/** The 4 DSH slots registered by Phase 4 Batch 2 Prism composer & reading micro-widgets. */
export const BATCH2_PRISM_SLOT_NAMES = Object.freeze([
  'conversation.input.model',
  'conversation.input.permission',
  'conversation.composer.dock',
  'conversation.chat.assistant-actions',
] as const)

function resolveService<T>(
  ctx: Batch2PrismSlotContextLike,
  serviceName: string,
  directProp?: keyof Batch2PrismSlotContextLike,
): T | undefined {
  if (typeof ctx.get === 'function') {
    try {
      const found = ctx.get(serviceName)
      if (found !== undefined) return found as T
    } catch {
      // Fall through to direct property access.
    }
  }
  if (directProp !== undefined) {
    return (ctx as unknown as Record<string, unknown>)[directProp] as T | undefined
  }
  return undefined
}

function resolvePermissionCatalogRemote(
  ctx: Batch2PrismSlotContextLike,
): PrismPermissionCatalogRemoteLike | undefined {
  const directRemote = resolveService<PrismPermissionCatalogRemoteLike>(
    ctx,
    'remote.permissionPresets',
  )
  if (directRemote && typeof directRemote.catalog === 'function') {
    return directRemote
  }
  const remote = resolveService<PrismRemoteServiceLike>(ctx, 'remote', 'remote')
  if (remote?.permissionPresets && typeof remote.permissionPresets.catalog === 'function') {
    return remote.permissionPresets
  }
  return undefined
}

export interface HostPermissionCatalogController {
  readonly store: HostObservable<PermissionCatalogSnapshotLike>
  refresh(): void
  dispose(): void
}

/**
 * Dynamically mirrors DSH's host permission preset catalog (`remote.permissionPresets.catalog()`)
 * and invalidates cleanly on `permission-presets/catalog-changed` & connection generation changes.
 */
export function createHostPermissionCatalogController(
  ctx: Batch2PrismSlotContextLike,
): HostPermissionCatalogController | null {
  const remoteCatalog = resolvePermissionCatalogRemote(ctx)
  if (!remoteCatalog) return null

  let state: PermissionCatalogSnapshotLike = {
    status: 'idle',
    options: [],
    error: null,
  }
  const listeners = new Set<() => void>()
  let epoch = 0
  let disposed = false

  const emit = (): void => {
    for (const fn of [...listeners]) fn()
  }

  const setState = (next: PermissionCatalogSnapshotLike): void => {
    state = next
    emit()
  }

  const refresh = (): void => {
    if (disposed) return
    const currentEpoch = ++epoch
    setState({
      status: 'loading',
      options: state.options,
      error: null,
    })
    void Promise.resolve(remoteCatalog.catalog())
      .then(response => {
        if (disposed || currentEpoch !== epoch) return
        if (!response || response.ok !== true || !response.value || !Array.isArray(response.value.options)) {
          const errObj =
            response && response.ok === false ? response.error : undefined
          const msg = errObj?.message
            ? errObj.code
              ? `${errObj.code}: ${errObj.message}`
              : errObj.message
            : 'Failed to load host permission catalog'
          setState({ status: 'error', options: [], error: msg })
          return
        }
        setState({
          status: 'ready',
          options: response.value.options.map(opt => ({
            value: opt.value,
            ...(opt.name !== undefined ? { name: opt.name } : {}),
            ...(opt.description !== undefined ? { description: opt.description } : {}),
          })),
          error: null,
        })
      })
      .catch(err => {
        if (disposed || currentEpoch !== epoch) return
        setState({
          status: 'error',
          options: [],
          error: err instanceof Error ? err.message : String(err),
        })
      })
  }

  const remote = resolveService<PrismRemoteServiceLike>(ctx, 'remote', 'remote')
  const stopCatalogEvent =
    typeof remote?.$on === 'function'
      ? remote.$on('permission-presets/catalog-changed', () => {
          refresh()
        })
      : undefined

  const connection = resolveService<PrismConnectionHandleLike>(ctx, 'connection', 'connection')
  let lastGenId = connection?.generation?.getSnapshot?.()?.id
  const stopConnection =
    connection?.generation && typeof connection.generation.subscribe === 'function'
      ? connection.generation.subscribe(() => {
          const nextGenId = connection.generation?.getSnapshot?.()?.id
          if (nextGenId === lastGenId) return
          lastGenId = nextGenId
          if (nextGenId === undefined) {
            epoch += 1
            setState({ status: 'idle', options: [], error: null })
          } else {
            refresh()
          }
        })
      : undefined

  return {
    store: {
      getSnapshot: () => state,
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    refresh,
    dispose() {
      if (disposed) return
      disposed = true
      epoch += 1
      stopConnection?.()
      stopCatalogEvent?.()
      listeners.clear()
    },
  }
}

export async function runHostSessionCommand(
  ctx: Batch2PrismSlotContextLike,
  sessionId: string,
  commandLine: string,
): Promise<unknown> {
  const sessions = resolveService<PrismSessionsServiceLike>(ctx, 'sessions', 'sessions')
  const liveSession = sessions?.binding?.(sessionId)?.session
  if (!liveSession || typeof liveSession.command !== 'function') {
    throw new Error(`Session "${sessionId}" is not ready to accept "${commandLine}"`)
  }
  const result = await liveSession.command(commandLine)
  if (result && typeof result === 'object') {
    const rec = result as Record<string, unknown>
    if (rec.ok === false) {
      const err = rec.error as { readonly code?: string; readonly message?: string } | undefined
      throw new Error(
        err?.message ? `${err.code ?? 'error'}: ${err.message}` : `Command "${commandLine}" failed`,
      )
    }
    const value = rec.value as Record<string, unknown> | undefined
    if (value && typeof value === 'object') {
      if (value.matched === false) {
        throw new Error(`Host does not offer command "${commandLine}"`)
      }
      const cmdOutcome = (value.result ??
        (value.execution as Record<string, unknown> | undefined)?.result) as
        | PrismSessionCommandOutcomeLike
        | undefined
      if (cmdOutcome?.kind === 'error') {
        throw new Error(
          cmdOutcome.text?.trim() || `Command "${commandLine}" was rejected by the host`,
        )
      }
    }
  }
  return result
}

/**
 * Registers all Phase 4 Batch 2 Prism slots cleanly (zero declared child slots, 100% SlotCore safe):
 *   1. `conversation.input.model` (`priority: -10`) — Model + Hysteresis Effort Picker
 *   2. `conversation.input.permission` (`priority: -10`) — Mode-conditional Permission Shield (dynamic host catalog)
 *   3. `conversation.composer.dock` (`id: 'apsis-context-vial'`) — Crystal-glass Context Vial
 *   4. `conversation.chat.assistant-actions` (`id: 'apsis-regenerate'`) — Last-turn Regenerate & `< 1/2 >` pager
 *
 * Uses `ctx.slots.inject` when available so registration waits cleanly for owning parents and
 * re-binds across reloads.
 *
 * @returns A single idempotent `dispose()` unregistering all 4 entries and listeners in reverse order.
 */
export function registerBatch2PrismSlots(
  ctx: Batch2PrismSlotContextLike,
  deps: RegisterBatch2PrismSlotsDeps = {},
): () => void {
  const fallbackT = createShellTranslator()
  const resolveT: ResolveShellTranslate =
    deps.resolveT ??
    (slotT =>
      slotT
        ? (key, params) => slotT(key, params as Record<string, unknown> | undefined)
        : fallbackT)

  const getClients = () => readApsisClients(ctx)
  const hooks = createApsisStoreHooks(getClients)

  const runCommand =
    deps.runCommand ??
    ((sessionId: string, commandLine: string) => runHostSessionCommand(ctx, sessionId, commandLine))

  const getModelDirectory =
    deps.getModelDirectory ??
    ((sessionId: string) => {
      const directories = resolveService<PrismModelDirectoriesServiceLike>(
        ctx,
        'modelDirectories',
        'modelDirectories',
      )
      return directories?.directoryFor(sessionId)
    })

  const isModelSeatAvailable = (sessionId: string): boolean => {
    const sessions = resolveService<PrismSessionsServiceLike>(ctx, 'sessions', 'sessions')
    if (!sessions || typeof sessions.subagentAddress !== 'function') return true
    return sessions.subagentAddress(sessionId) === undefined
  }

  const hostPermissionCatalog =
    deps.permissionCatalogStore === undefined && deps.getPermissionOptions === undefined
      ? createHostPermissionCatalogController(ctx)
      : null

  const getLocale = (): ModelSlotLocaleFaceLike | undefined =>
    resolveService<ModelSlotLocaleFaceLike>(ctx, 'locale', 'locale')

  const getSessionBinding = (sessionId: string): unknown => {
    const sessions = resolveService<PrismSessionsServiceLike>(ctx, 'sessions', 'sessions')
    return sessions?.binding?.(sessionId)
  }

  const teamDisableModalTagger = createTeamDisableModalTagger()

  const ApsisModelEffortSlot = createApsisModelEffortSlot({
    resolveT,
    getModelDirectory,
    isAvailable: isModelSeatAvailable,
    slots: ctx.slots,
    getLocale,
    getSessionBinding,
    hooks,
    teamDisableModalTagger,
    storage: deps.storage,
    onboardingController: deps.onboardingController,
    modelsStateStore: deps.modelsStateStore,
    loadModelsState: deps.loadModelsState,
  })

  const ApsisPermissionShieldSlot = createApsisPermissionShieldSlot({
    hooks,
    resolveT,
    runCommand,
    permissionCatalogStore: deps.permissionCatalogStore ?? hostPermissionCatalog?.store,
    loadPermissionCatalog:
      deps.loadPermissionCatalog ??
      (hostPermissionCatalog ? () => hostPermissionCatalog.refresh() : undefined),
    getPermissionOptions: deps.getPermissionOptions,
    projectionConfirmTimeoutMs: deps.projectionConfirmTimeoutMs,
  })

  const ApsisContextVialSlot = createApsisContextVialSlot({
    resolveT,
    runCommand,
    hooks,
    getClients,
  })

  const ApsisRegenerateActionSlot = createApsisRegenerateActionSlot({
    getClients,
    resolveT,
  })

  const registerLeaf = (
    options: Batch1SlotRegisterOptions,
    component: (props: never) => ReactNode,
  ): (() => void) => {
    const doRegister = (): (() => void) => ctx.slots.register(options, component)
    if (typeof ctx.slots.inject === 'function') {
      return ctx.slots.inject(options.name, doRegister)
    }
    return doRegister()
  }

  const disposers: Array<() => void> = [
    // 1. Two-in-one Model + Hysteresis Effort Picker (`priority: -10` over native ModelSelect)
    registerLeaf(
      {
        name: 'conversation.input.model',
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisModelEffortSlot as (props: never) => ReactNode,
    ),
    // 2. Mode-conditional Permission Shield (`priority: -10` over native PermissionSelect)
    registerLeaf(
      {
        name: 'conversation.input.permission',
        priority: -10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisPermissionShieldSlot as (props: never) => ReactNode,
    ),
    // 3. Mini crystal-glass Context Vial + breakdown popover + /compact
    registerLeaf(
      {
        name: 'conversation.composer.dock',
        id: 'apsis-context-vial',
        order: 10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisContextVialSlot as (props: never) => ReactNode,
    ),
    // 4. Last-turn-only Regenerate action + < 1/2 > archived version preview pager
    registerLeaf(
      {
        name: 'conversation.chat.assistant-actions',
        id: 'apsis-regenerate',
        order: 10,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisRegenerateActionSlot as (props: never) => ReactNode,
    ),
  ]

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      disposers[i]?.()
    }
    disposers.length = 0
    clearAllTurnVersionPreviews()
    teamDisableModalTagger.dispose()
    hostPermissionCatalog?.dispose()
  }
}
