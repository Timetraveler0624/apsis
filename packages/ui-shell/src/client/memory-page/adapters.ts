import {
  readApsisClients,
  type ApsisAgentMemoryViewLike,
  type ApsisAgentProfileClientLike,
  type ApsisAgentProfileSnapshotLike,
  type ApsisAgentProfileSummaryLike,
  type ApsisCreateAgentProfileInputLike,
  type ApsisCreateUserPersonaInputLike,
  type ApsisCustomBundleBackupSummaryLike,
  type ApsisDeleteAgentProfileOptionsLike,
  type ApsisDeleteAgentProfileResultLike,
  type ApsisExportMemoryBundleInputLike,
  type ApsisExportMemoryBundleResultLike,
  type ApsisForgetItemResultLike,
  type ApsisGetAgentProfileResultLike,
  type ApsisGrowthProposalSummaryLike,
  type ApsisHistoricalSessionPreviewItemLike,
  type ApsisHistoricalSessionsPreviewLike,
  type ApsisImportMemoryBundleInputLike,
  type ApsisImportMemoryBundleResultLike,
  type ApsisLastErrorLike,
  type ApsisListGrowthProposalsOptionsLike,
  type ApsisListMemoryFilesResultLike,
  type ApsisListMemoryItemsOptionsLike,
  type ApsisListMemoryItemsResultLike,
  type ApsisListTombstonesOptionsLike,
  type ApsisListTombstonesResultLike,
  type ApsisManagedPersonaVersionDetailLike,
  type ApsisManagedPersonaVersionReason,
  type ApsisManagedPersonaVersionSummaryLike,
  type ApsisMemoryBrowserItemLike,
  type ApsisMemoryClientLike,
  type ApsisMemoryFileEntryLike,
  type ApsisMemoryFileReadResultLike,
  type ApsisMemorySearchHitLike,
  type ApsisMemorySearchResultLike,
  type ApsisMemorySnapshotLike,
  type ApsisMemoryTombstoneEntryLike,
  type ApsisMemoryTraceEntryLike,
  type ApsisModePresetViewLike,
  type ApsisOrphanAgentMemorySummaryLike,
  type ApsisPersonaReadResultLike,
  type ApsisPersonaStatusLike,
  type ApsisPersonaVersionBackupSummaryLike,
  type ApsisPreviewHistoricalSessionsOptionsLike,
  type ApsisPurgeOrphanAgentResultLike,
  type ApsisReadDiagnosticTracesOptionsLike,
  type ApsisRememberActionOptionsLike,
  type ApsisRememberItemResultLike,
  type ApsisRestoreOrphanAgentResultLike,
  type ApsisRollbackManagedPersonaVersionResultLike,
  type ApsisSearchMemoryItemsOptionsLike,
  type ApsisUpdateAgentProfileInputLike,
  type ApsisUpdateMemoryItemOptionsLike,
  type ApsisUpdateMemoryItemResultLike,
  type ApsisUpdateUserPersonaInputLike,
  type ApsisUploadAgentAvatarInputLike,
  type ApsisUploadAgentAvatarResultLike,
  type ApsisUploadUserPersonaAvatarInputLike,
  type ApsisUploadUserPersonaAvatarResultLike,
  type ApsisUserPersonaRecordLike,
  type HostObservable,
} from '../chat/apsis-stores.js'
import { detectDocumentLocale } from '../i18n.js'
import {
  AGENT_ACCENT_PRESETS,
  DEFAULT_AGENT_ACCENT_HEX,
  estimateBase64DecodedBytes,
  MAX_AVATAR_DECODED_BYTES,
  normalizeHexColor,
} from './avatar-utils.js'
import {
  isValidAgentSlug,
  normalizePersonaStatus,
  type ApsisMemoryPageAdapter,
  type LiveMemoryPageAdapterOptions,
  type LiveMemoryPageContextLike,
  type MemoryPageAdapterState,
  type MemoryPageDefaultModelSelection,
  type MemoryPageLocale,
  type MemoryPageLocaleSource,
  type MemoryPageModelCatalogGroup,
  type MockMemoryPageAdapterOptions,
} from './types.js'

// ---------------------------------------------------------------------------
// Internal Observable Box & Defensive Cordis Soft-Service Helpers
// ---------------------------------------------------------------------------

interface ObservableBox<T> {
  readonly observable: HostObservable<T>
  get(): T
  set(next: T): void
  update(updater: (prev: T) => T): void
  clear(): void
}

function createBox<T>(initial: T): ObservableBox<T> {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    observable: {
      getSnapshot: () => value,
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    get: () => value,
    set(next) {
      if (Object.is(value, next)) return
      value = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
    update(updater) {
      const next = updater(value)
      if (Object.is(value, next)) return
      value = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
    clear() {
      listeners.clear()
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeLocale(raw: unknown): MemoryPageLocale {
  if (typeof raw === 'string') {
    return raw.trim().toLowerCase().startsWith('en') ? 'en' : 'zh'
  }
  if (isRecord(raw) && typeof raw.active === 'string') {
    return raw.active.trim().toLowerCase().startsWith('en') ? 'en' : 'zh'
  }
  return detectDocumentLocale()
}

type RemoteResultLike<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code?: string; readonly message: string } }

interface ConfigFormSnapshotLike<T = Record<string, unknown>> {
  readonly status: 'loading' | 'ready' | 'unavailable'
  readonly value: T | undefined
  readonly revision?: number
  readonly writable: boolean
}

interface ConfigFormLike<T = Record<string, unknown>> {
  getSnapshot(): ConfigFormSnapshotLike<T>
  subscribe(listener: () => void): () => void
  set(field: string, value: unknown): Promise<boolean>
}

interface ConfigFormsLike {
  get<T = Record<string, unknown>>(entryId: string): ConfigFormLike<T>
}

interface LocaleServiceLike {
  getLocale?(): { readonly active: string }
  getSnapshot?(): { readonly active: string }
  setLocale?(id: string): void
  subscribe?(listener: () => void): () => void
}

interface RemoteSessionLike {
  modelCatalog?(): Promise<
    RemoteResultLike<{
      readonly groups: readonly MemoryPageModelCatalogGroup[]
      readonly default?: { readonly provider?: unknown; readonly model?: unknown } | null
    }>
  >
}

interface SettingsNamespaceViewLike {
  readonly ns: string
  readonly value: unknown
  readonly revision?: number
}

interface RemoteSettingsLike {
  describe?(): Promise<
    RemoteResultLike<{
      readonly writable: boolean
      readonly namespaces: readonly SettingsNamespaceViewLike[]
    }>
  >
  mutate?(
    ns: string,
    ops: readonly { readonly op: 'set' | 'unset'; readonly path: readonly string[]; readonly value?: unknown }[],
    expectedRevision?: number,
  ): Promise<RemoteResultLike<SettingsNamespaceViewLike>>
}

interface RemoteLike {
  readonly session?: RemoteSessionLike
  readonly settings?: RemoteSettingsLike
  $on?(event: string, listener: (...args: unknown[]) => void): () => void
}

const MODEL_CATALOG_REALTIME_EVENTS = Object.freeze([
  'llm/adapters-updated',
  'llm/models-updated',
  'settings/document-updated',
  'credentials/record-updated',
  'credentials/reference-updated',
] as const)

const MODEL_CATALOG_RELOAD_DEBOUNCE_MS = 120

function normalizeDefaultModelSelection(raw: unknown): MemoryPageDefaultModelSelection | null {
  if (!isRecord(raw)) return null
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  if (!provider || !model) return null
  return { provider, model }
}

function deriveDefaultModelFromCatalog(
  groups: readonly MemoryPageModelCatalogGroup[],
): MemoryPageDefaultModelSelection | null {
  for (const group of groups) {
    const firstModel = group.models[0]
    const provider = typeof group.id === 'string' ? group.id.trim() : ''
    const model = typeof firstModel?.id === 'string' ? firstModel.id.trim() : ''
    if (provider && model) {
      return { provider, model }
    }
  }
  return null
}

function readRemoteOnFn(remote: RemoteLike | undefined): RemoteLike['$on'] | undefined {
  if (!remote) return undefined
  try {
    return typeof remote.$on === 'function' ? remote.$on : undefined
  } catch {
    // Cordis 4 proxies throw on uninjected properties.
    return undefined
  }
}

function softService<T>(
  ctx: LiveMemoryPageContextLike | null | undefined,
  serviceName: string,
): T | undefined {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const viaGet = ctx.get(serviceName)
      if (viaGet !== undefined && viaGet !== null) return viaGet as T
    }
  } catch {
    // Ignore missing optional Cordis services.
  }
  try {
    const rec = ctx as unknown as Record<string, unknown>
    const direct = rec[serviceName]
    if (direct !== undefined && direct !== null) return direct as T
  } catch {
    // Cordis 4 proxies throw when accessing uninjected properties directly.
  }
  return undefined
}

function readRemoteSub<K extends keyof RemoteLike>(
  ctx: LiveMemoryPageContextLike | null | undefined,
  key: K,
): RemoteLike[K] | undefined {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const dotted = ctx.get(`remote.${String(key)}`)
      if (dotted !== undefined && dotted !== null) return dotted as RemoteLike[K]
    }
  } catch {
    // Ignore missing dotted Cordis subservice.
  }
  const remote = softService<RemoteLike>(ctx, 'remote')
  if (!remote) return undefined
  try {
    const sub = remote[key]
    return sub !== undefined && sub !== null ? sub : undefined
  } catch {
    // Cordis 4 proxies throw on uninjected nested remote subservices.
    return undefined
  }
}

function createCodedError(message: string, code: string, statusCode: number): Error {
  const err = new Error(message) as Error & { code?: string; statusCode?: number }
  err.code = code
  err.statusCode = statusCode
  return err
}

function attachLocaleMirror(
  source: MemoryPageLocaleSource,
  box: ObservableBox<MemoryPageLocale>,
  isDisposed: () => boolean,
): () => void {
  const sync = (): void => {
    if (isDisposed()) return
    box.set(normalizeLocale(source.getSnapshot()))
  }
  sync()
  return source.subscribe(sync)
}

// ---------------------------------------------------------------------------
// 1. Live Memory & Agent Profile Page Adapter
// ---------------------------------------------------------------------------

/**
 * Creates a resilient live adapter wired to `@apsis-ai/memory`, `@apsis-ai/agent-profile`,
 * `dsh-settings` (`configForms` / `remote.settings`), `remote.session.modelCatalog()`,
 * and DSH locale via `softService` + Cordis `internal/service` dynamic rebinding.
 */
export function createLiveMemoryPageAdapter(
  ctx: LiveMemoryPageContextLike | null | undefined,
  options: LiveMemoryPageAdapterOptions = {},
): ApsisMemoryPageAdapter {
  let disposed = false
  const cleanups: (() => void)[] = []

  const getClients = () => readApsisClients(ctx)

  const getMemoryForm = (): ConfigFormLike<Record<string, unknown>> | undefined => {
    const configForms = softService<ConfigFormsLike>(ctx, 'configForms')
    if (!configForms || typeof configForms.get !== 'function') return undefined
    try {
      return configForms.get<Record<string, unknown>>('apsis-memory')
    } catch {
      return undefined
    }
  }

  let catalogGroups: readonly MemoryPageModelCatalogGroup[] = []
  let catalogDefaultModel: MemoryPageDefaultModelSelection | null = null
  let catalogStatus: MemoryPageAdapterState['modelCatalogStatus'] = 'idle'
  let catalogError: string | null = null
  let catalogLoadGeneration = 0
  let catalogRequested = false
  let activeCatalogPromise: Promise<readonly MemoryPageModelCatalogGroup[]> | null = null
  let pendingCatalogReload = false
  let catalogReloadTimer: ReturnType<typeof setTimeout> | null = null
  let remoteSettingsWritableHint: boolean | null = null

  const clearCatalogReloadTimer = (): void => {
    if (catalogReloadTimer !== null) {
      clearTimeout(catalogReloadTimer)
      catalogReloadTimer = null
    }
  }

  const readState = (): MemoryPageAdapterState => {
    const clients = getClients()
    const memorySnapshot = clients.memory?.store.getSnapshot() ?? null
    const agentsSnapshot = clients.agentProfile?.store.getSnapshot() ?? null
    const memForm = getMemoryForm()
    const memFormSnap = memForm?.getSnapshot()
    const rawMem = isRecord(memFormSnap?.value) ? memFormSnap.value : undefined
    const remoteSettings = readRemoteSub(ctx, 'settings')

    const memoryFormActive = Boolean(memForm && memFormSnap && memFormSnap.status !== 'unavailable')

    const memoryEnabled =
      memoryFormActive && typeof rawMem?.enabled === 'boolean'
        ? rawMem.enabled
        : typeof memorySnapshot?.enabled === 'boolean'
          ? memorySnapshot.enabled
          : true

    const memoryEnabledWritable = memoryFormActive
      ? Boolean(memFormSnap?.writable)
      : Boolean(remoteSettings?.mutate && remoteSettingsWritableHint !== false)

    const autoDreamOnIdle =
      typeof rawMem?.autoDreamOnIdle === 'boolean'
        ? rawMem.autoDreamOnIdle
        : typeof memorySnapshot?.autoDreamOnIdle === 'boolean'
          ? memorySnapshot.autoDreamOnIdle
          : true

    const profiles = agentsSnapshot?.profiles ?? []
    const defaultAgentId =
      agentsSnapshot?.defaultAgentId ?? memorySnapshot?.defaultAgentId ?? 'default'
    const activeAgentId = agentsSnapshot?.activeAgentId ?? defaultAgentId
    const userPersonas = agentsSnapshot?.userPersonas ?? []
    const activeUserPersonaId =
      typeof agentsSnapshot?.activeUserPersonaId === 'string' &&
      agentsSnapshot.activeUserPersonaId.trim()
        ? agentsSnapshot.activeUserPersonaId.trim()
        : null

    return {
      memoryAvailable: Boolean(clients.memory),
      profilesAvailable: Boolean(clients.agentProfile),
      memorySnapshot,
      agentsSnapshot,
      memoryEnabled,
      memoryEnabledWritable,
      autoDreamOnIdle,
      modelCatalogGroups: catalogGroups,
      defaultModel: catalogDefaultModel,
      modelCatalogStatus: catalogStatus,
      modelCatalogError: catalogError,
      profiles,
      orphanAgents: agentsSnapshot?.orphanAgents ?? [],
      activeAgentId,
      defaultAgentId,
      userPersonas,
      activeUserPersonaId,
      availablePresets: agentsSnapshot?.availablePresets ?? [],
      customBundleBackups: agentsSnapshot?.customBundleBackups ?? [],
      lastMemoryError: memorySnapshot?.lastError ?? null,
      lastAgentsError: agentsSnapshot?.lastError ?? null,
      triggersAvailable: Boolean(clients.triggers),
      triggersSnapshot: clients.triggers?.store.getSnapshot() ?? null,
    }
  }

  const stateBox = createBox<MemoryPageAdapterState>(readState())
  const syncState = (): void => {
    if (!disposed) {
      stateBox.set(readState())
    }
  }

  // Locale observable: mirror explicit localeObservable if supplied, else bind DSH `locale` dynamically.
  const readHostLocale = (): MemoryPageLocale => {
    if (options.localeObservable) {
      return normalizeLocale(options.localeObservable.getSnapshot())
    }
    const localeService = softService<LocaleServiceLike>(ctx, 'locale')
    const snap = localeService?.getLocale?.() ?? localeService?.getSnapshot?.()
    return normalizeLocale(snap)
  }

  const localeBox = createBox<MemoryPageLocale>(readHostLocale())
  const syncLocale = (): void => {
    if (!disposed) {
      localeBox.set(readHostLocale())
    }
  }

  if (options.localeObservable) {
    cleanups.push(attachLocaleMirror(options.localeObservable, localeBox, () => disposed))
  }

  const loadModelCatalog = async (): Promise<readonly MemoryPageModelCatalogGroup[]> => {
    if (disposed) return catalogGroups
    catalogRequested = true
    clearCatalogReloadTimer()
    const remoteSession = readRemoteSub(ctx, 'session')
    if (!remoteSession || typeof remoteSession.modelCatalog !== 'function') {
      // Do not permanently lock as `ready` with `[]` before `remote.session` is registered;
      // keep `idle` so late Cordis registration via `internal/service` reloads cleanly.
      activeCatalogPromise = null
      pendingCatalogReload = false
      catalogGroups = []
      catalogDefaultModel = null
      catalogStatus = 'idle'
      catalogError = null
      syncState()
      return catalogGroups
    }
    if (activeCatalogPromise && catalogStatus === 'loading') {
      return activeCatalogPromise
    }

    const generation = ++catalogLoadGeneration
    catalogStatus = 'loading'
    catalogError = null
    syncState()

    const run = (async (): Promise<readonly MemoryPageModelCatalogGroup[]> => {
      try {
        const res = await remoteSession.modelCatalog!()
        if (disposed || generation !== catalogLoadGeneration) return catalogGroups
        if (!res.ok) {
          throw new Error(res.error.message)
        }
        catalogGroups = Array.isArray(res.value?.groups) ? res.value.groups : []
        catalogDefaultModel = normalizeDefaultModelSelection(res.value?.default)
        catalogStatus = 'ready'
        catalogError = null
        syncState()
        return catalogGroups
      } catch (err) {
        if (disposed || generation !== catalogLoadGeneration) return catalogGroups
        catalogStatus = 'error'
        catalogError = err instanceof Error ? err.message : String(err)
        syncState()
        return catalogGroups
      } finally {
        if (generation === catalogLoadGeneration) {
          activeCatalogPromise = null
          if (pendingCatalogReload && !disposed && catalogRequested) {
            pendingCatalogReload = false
            void loadModelCatalog().catch(() => {})
          }
        }
      }
    })()

    activeCatalogPromise = run
    return run
  }

  const scheduleCatalogReload = (): void => {
    if (disposed || !catalogRequested) return
    if (activeCatalogPromise) {
      pendingCatalogReload = true
      return
    }
    clearCatalogReloadTimer()
    catalogReloadTimer = setTimeout(() => {
      catalogReloadTimer = null
      if (disposed || !catalogRequested) return
      if (activeCatalogPromise) {
        pendingCatalogReload = true
        return
      }
      void loadModelCatalog().catch(() => {})
    }, MODEL_CATALOG_RELOAD_DEBOUNCE_MS)
  }

  // Dynamic Cordis service rebinding (handles hot-reloads & late plugin mounting cleanly).
  type DynamicSubEntry = { readonly target: unknown; readonly unsub: () => void }
  const dynamicSubs: Partial<
    Record<'memory' | 'agentProfile' | 'triggers' | 'memoryForm' | 'locale', DynamicSubEntry>
  > = {}

  let boundRemoteForEvents: RemoteLike | undefined
  let boundRemoteOnFn: RemoteLike['$on'] | undefined
  let remoteEventUnsubs: (() => void)[] = []

  const clearRemoteEventSubscriptions = (): void => {
    for (let i = remoteEventUnsubs.length - 1; i >= 0; i -= 1) {
      try {
        remoteEventUnsubs[i]!()
      } catch {
        // Ignore remote listener teardown errors.
      }
    }
    remoteEventUnsubs = []
    boundRemoteForEvents = undefined
    boundRemoteOnFn = undefined
  }

  let lastRemoteRef: unknown = softService(ctx, 'remote')
  let lastRemoteSessionRef = readRemoteSub(ctx, 'session')
  let lastRemoteSessionCatalogFn = lastRemoteSessionRef?.modelCatalog
  let lastRemoteSettingsRef = readRemoteSub(ctx, 'settings')
  let lastRemoteSettingsMutateFn = lastRemoteSettingsRef?.mutate
  let lastRemoteSettingsDescribeFn = lastRemoteSettingsRef?.describe
  let lastConfigFormsRef: unknown = softService(ctx, 'configForms')

  const bindSub = (
    key: keyof typeof dynamicSubs,
    target: unknown,
    subscribeFn: (() => () => void) | undefined,
    onRebound: () => void,
  ): void => {
    const prev = dynamicSubs[key]
    if (prev?.target === target) return
    prev?.unsub()
    delete dynamicSubs[key]
    if (target && subscribeFn && !disposed) {
      const unsub = subscribeFn()
      dynamicSubs[key] = { target, unsub }
    }
    onRebound()
  }

  const rebindServices = (
    hints?: { readonly forceRemoteReset?: boolean; readonly forceSettingsReset?: boolean },
  ): void => {
    if (disposed) return
    const clients = getClients()
    bindSub(
      'memory',
      clients.memory,
      clients.memory ? () => clients.memory!.store.subscribe(syncState) : undefined,
      syncState,
    )
    bindSub(
      'agentProfile',
      clients.agentProfile,
      clients.agentProfile ? () => clients.agentProfile!.store.subscribe(syncState) : undefined,
      syncState,
    )
    bindSub(
      'triggers',
      clients.triggers,
      clients.triggers ? () => clients.triggers!.store.subscribe(syncState) : undefined,
      syncState,
    )
    const memForm = getMemoryForm()
    bindSub(
      'memoryForm',
      memForm,
      memForm ? () => memForm.subscribe(syncState) : undefined,
      syncState,
    )
    if (!options.localeObservable) {
      const localeService = softService<LocaleServiceLike>(ctx, 'locale')
      bindSub(
        'locale',
        localeService,
        typeof localeService?.subscribe === 'function'
          ? () => localeService.subscribe!(syncLocale)
          : undefined,
        syncLocale,
      )
    }

    const nextRemoteRef = softService<RemoteLike>(ctx, 'remote')
    const nextRemoteOnFn = readRemoteOnFn(nextRemoteRef)
    const nextRemoteSessionRef = readRemoteSub(ctx, 'session')
    const nextRemoteSessionCatalogFn = nextRemoteSessionRef?.modelCatalog
    const nextRemoteSettingsRef = readRemoteSub(ctx, 'settings')
    const nextRemoteSettingsMutateFn = nextRemoteSettingsRef?.mutate
    const nextRemoteSettingsDescribeFn = nextRemoteSettingsRef?.describe
    const nextConfigFormsRef = softService(ctx, 'configForms')

    if (
      Boolean(hints?.forceRemoteReset) ||
      nextRemoteRef !== boundRemoteForEvents ||
      nextRemoteOnFn !== boundRemoteOnFn
    ) {
      clearRemoteEventSubscriptions()
      if (nextRemoteRef && nextRemoteOnFn && !disposed) {
        boundRemoteForEvents = nextRemoteRef
        boundRemoteOnFn = nextRemoteOnFn
        for (const eventName of MODEL_CATALOG_REALTIME_EVENTS) {
          try {
            const unsub = nextRemoteOnFn.call(nextRemoteRef, eventName, () => {
              scheduleCatalogReload()
            })
            if (typeof unsub === 'function') {
              remoteEventUnsubs.push(unsub)
            }
          } catch {
            // Ignore unsupported remote event subscriptions.
          }
        }
      }
    }

    const remoteChanged = Boolean(hints?.forceRemoteReset) || nextRemoteRef !== lastRemoteRef
    const remoteSessionChanged =
      Boolean(hints?.forceRemoteReset) ||
      Boolean(nextRemoteSessionRef) !== Boolean(lastRemoteSessionRef) ||
      nextRemoteSessionCatalogFn !== lastRemoteSessionCatalogFn
    const remoteSettingsChanged =
      Boolean(hints?.forceSettingsReset) ||
      Boolean(nextRemoteSettingsRef) !== Boolean(lastRemoteSettingsRef) ||
      nextRemoteSettingsMutateFn !== lastRemoteSettingsMutateFn ||
      nextRemoteSettingsDescribeFn !== lastRemoteSettingsDescribeFn
    const configFormsChanged =
      Boolean(hints?.forceSettingsReset) || nextConfigFormsRef !== lastConfigFormsRef

    lastRemoteRef = nextRemoteRef
    lastRemoteSessionRef = nextRemoteSessionRef
    lastRemoteSessionCatalogFn = nextRemoteSessionCatalogFn
    lastRemoteSettingsRef = nextRemoteSettingsRef
    lastRemoteSettingsMutateFn = nextRemoteSettingsMutateFn
    lastRemoteSettingsDescribeFn = nextRemoteSettingsDescribeFn
    lastConfigFormsRef = nextConfigFormsRef

    if (remoteChanged || remoteSessionChanged) {
      catalogLoadGeneration += 1
      activeCatalogPromise = null
      pendingCatalogReload = false
      clearCatalogReloadTimer()
      catalogGroups = []
      catalogDefaultModel = null
      catalogStatus = 'idle'
      catalogError = null
    }
    if (remoteChanged || remoteSettingsChanged || configFormsChanged) {
      remoteSettingsWritableHint = null
    }
    if (remoteChanged || remoteSessionChanged || remoteSettingsChanged || configFormsChanged) {
      syncState()
    }
    if (
      (remoteChanged || remoteSessionChanged) &&
      catalogRequested &&
      nextRemoteSessionRef &&
      typeof nextRemoteSessionRef.modelCatalog === 'function'
    ) {
      void loadModelCatalog().catch(() => {})
    }
  }

  rebindServices()
  cleanups.push(() => {
    clearCatalogReloadTimer()
    pendingCatalogReload = false
    clearRemoteEventSubscriptions()
    for (const key of Object.keys(dynamicSubs) as (keyof typeof dynamicSubs)[]) {
      dynamicSubs[key]?.unsub()
      delete dynamicSubs[key]
    }
  })

  try {
    const onFn = ctx?.on
    if (typeof onFn === 'function') {
      const disposeServiceEvent = onFn.call(ctx, 'internal/service', (serviceName?: unknown) => {
        const name = typeof serviceName === 'string' ? serviceName : ''
        rebindServices({
          forceRemoteReset: name === 'remote' || name === 'remote.session',
          forceSettingsReset: name === 'remote' || name === 'remote.settings' || name === 'configForms',
        })
      })
      if (typeof disposeServiceEvent === 'function') {
        cleanups.push(disposeServiceEvent)
      }
    }
  } catch {
    // Ignore runtimes where `ctx.on('internal/service')` is unavailable.
  }

  const requireMemoryClient = (): ApsisMemoryClientLike => {
    const client = getClients().memory
    if (!client) {
      throw new Error('Memory client service is unavailable')
    }
    return client
  }

  const requireAgentProfileClient = (): ApsisAgentProfileClientLike => {
    const client = getClients().agentProfile
    if (!client) {
      throw new Error('Agent profile client service is unavailable')
    }
    return client
  }

  const setMemoryEnabled = async (enabled: boolean): Promise<void> => {
    const memForm = getMemoryForm()
    const memFormSnap = memForm?.getSnapshot()
    if (memForm && memFormSnap && memFormSnap.status !== 'unavailable' && typeof memForm.set === 'function') {
      if (memFormSnap.writable === false) {
        throw new Error('Memory settings form is read-only')
      }
      const accepted = await memForm.set('enabled', enabled)
      if (!accepted) {
        throw new Error('Failed to update memory enabled setting')
      }
      await getClients().memory?.refresh?.()
      syncState()
      return
    }

    const remoteSettings = readRemoteSub(ctx, 'settings')
    if (remoteSettings && typeof remoteSettings.mutate === 'function') {
      let revision: number | undefined
      if (typeof remoteSettings.describe === 'function') {
        const desc = await remoteSettings.describe()
        if (!desc.ok) throw new Error(desc.error.message)
        remoteSettingsWritableHint = Boolean(desc.value.writable)
        if (!desc.value.writable) {
          syncState()
          throw new Error('Settings document is read-only')
        }
        revision = desc.value.namespaces.find(ns => ns.ns === 'apsis-memory')?.revision
      }
      const res = await remoteSettings.mutate(
        'apsis-memory',
        [{ op: 'set', path: ['enabled'], value: enabled }],
        revision,
      )
      if (!res.ok) {
        throw new Error(res.error.message)
      }
      await getClients().memory?.refresh?.()
      syncState()
      return
    }

    throw new Error('Memory settings persistence is unavailable')
  }

  const refresh = async (): Promise<void> => {
    rebindServices()
    const clients = getClients()
    await Promise.all([
      clients.memory?.refresh?.() ?? Promise.resolve(),
      clients.agentProfile?.refresh?.() ?? Promise.resolve(),
    ])
    syncState()
  }

  return {
    state: stateBox.observable,
    locale: localeBox.observable,
    setLocale(next) {
      if (disposed) return
      const localeService = softService<LocaleServiceLike>(ctx, 'locale')
      localeService?.setLocale?.(next)
      if (!options.localeObservable && typeof localeService?.subscribe !== 'function') {
        localeBox.set(next)
      }
    },
    refresh,
    loadModelCatalog,
    setMemoryEnabled,

    memory: {
      async listItems(opts) {
        const client = requireMemoryClient()
        if (typeof client.listMemoryItems === 'function') {
          return client.listMemoryItems(opts)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisListMemoryItemsResultLike>(
            { action: 'list_memory_items', ...(opts ?? {}) },
            { skipRefresh: true },
          )
        }
        throw new Error('Memory client does not support listMemoryItems')
      },
      async search(opts) {
        const client = requireMemoryClient()
        if (typeof client.searchMemory === 'function') {
          return client.searchMemory(opts)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisMemorySearchResultLike>(
            { action: 'search_memory', ...opts },
            { skipRefresh: true },
          )
        }
        throw new Error('Memory client does not support searchMemory')
      },
      async rememberItem(opts) {
        const client = requireMemoryClient()
        if (typeof client.rememberItem === 'function') {
          return client.rememberItem(opts)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisRememberItemResultLike>({
            action: 'remember_item',
            ...opts,
          })
        }
        throw new Error('Memory client does not support rememberItem')
      },
      async updateItem(opts) {
        const client = requireMemoryClient()
        if (typeof client.updateMemoryItem === 'function') {
          return client.updateMemoryItem(opts)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisUpdateMemoryItemResultLike>({
            action: 'update_memory_item',
            ...opts,
          })
        }
        throw new Error('Memory client does not support updateMemoryItem')
      },
      async forgetItem(itemId, opts) {
        const client = requireMemoryClient()
        if (typeof client.forgetItem === 'function') {
          return (await client.forgetItem(itemId, opts)) as ApsisForgetItemResultLike
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisForgetItemResultLike>({
            action: 'forget_item',
            itemId,
            ...(opts ?? {}),
          })
        }
        throw new Error('Memory client does not support forgetItem')
      },
      async listFiles(agentId) {
        const client = requireMemoryClient()
        if (typeof client.listMemoryFiles === 'function') {
          return client.listMemoryFiles(agentId)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisListMemoryFilesResultLike>(
            { action: 'list_memory_files', ...(agentId ? { agentId } : {}) },
            { skipRefresh: true },
          )
        }
        throw new Error('Memory client does not support listMemoryFiles')
      },
      async readFile(relPath, agentId) {
        const client = requireMemoryClient()
        if (typeof client.readMemoryFile === 'function') {
          return client.readMemoryFile(relPath, agentId)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisMemoryFileReadResultLike>(
            { action: 'read_memory_file', relPath, ...(agentId ? { agentId } : {}) },
            { skipRefresh: true },
          )
        }
        throw new Error('Memory client does not support readMemoryFile')
      },
      async listTombstones(opts) {
        const client = requireMemoryClient()
        if (typeof client.listTombstones === 'function') {
          return client.listTombstones(opts)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisListTombstonesResultLike>(
            { action: 'list_tombstones', ...(opts ?? {}) },
            { skipRefresh: true },
          )
        }
        throw new Error('Memory client does not support listTombstones')
      },
      async listGrowthProposals(opts) {
        const client = requireMemoryClient()
        if (typeof client.listGrowthProposals === 'function') {
          return client.listGrowthProposals(opts)
        }
        if (typeof client.invokeAction === 'function') {
          const normalized = typeof opts === 'string' ? { agentId: opts } : (opts ?? {})
          return client.invokeAction<readonly ApsisGrowthProposalSummaryLike[]>(
            { action: 'list_growth_proposals', ...normalized },
            { skipRefresh: true },
          )
        }
        throw new Error('Memory client does not support listGrowthProposals')
      },
      async reviewGrowthProposal(proposalId, opts) {
        const client = requireMemoryClient()
        if (typeof client.reviewGrowthProposal === 'function') {
          return client.reviewGrowthProposal(proposalId, opts)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<{
            readonly proposal: ApsisGrowthProposalSummaryLike
            readonly applied: boolean
          }>({
            action: 'review_growth_proposal',
            proposalId,
            ...opts,
          })
        }
        throw new Error('Memory client does not support reviewGrowthProposal')
      },
      async listGrowthPersonaVersions(agentId) {
        const client = requireMemoryClient()
        if (typeof client.listPersonaVersions === 'function') {
          return client.listPersonaVersions(agentId)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<readonly ApsisPersonaVersionBackupSummaryLike[]>(
            { action: 'list_persona_versions', ...(agentId ? { agentId } : {}) },
            { skipRefresh: true },
          )
        }
        throw new Error('Memory client does not support listPersonaVersions')
      },
      async rollbackGrowthPersonaVersion(versionId, agentId) {
        const client = requireMemoryClient()
        if (typeof client.rollbackPersonaVersion === 'function') {
          return client.rollbackPersonaVersion(versionId, agentId)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisPersonaVersionBackupSummaryLike>({
            action: 'rollback_persona_version',
            versionId,
            ...(agentId ? { agentId } : {}),
          })
        }
        throw new Error('Memory client does not support rollbackPersonaVersion')
      },
      async runDreaming(agentId) {
        const client = requireMemoryClient()
        if (typeof client.runDreaming === 'function') {
          return client.runDreaming(agentId)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction({
            action: 'run_dreaming',
            ...(agentId ? { agentId } : {}),
          })
        }
        throw new Error('Memory client does not support runDreaming')
      },
      async previewHistoricalSessions(opts) {
        const client = requireMemoryClient()
        if (typeof client.previewHistoricalSessions === 'function') {
          return client.previewHistoricalSessions(opts)
        }
        if (typeof client.invokeAction === 'function') {
          const normalized = typeof opts === 'string' ? { agentId: opts } : (opts ?? {})
          return client.invokeAction<ApsisHistoricalSessionsPreviewLike>(
            { action: 'preview_historical_sessions', ...normalized },
            { skipRefresh: true },
          )
        }
        throw new Error('Memory client does not support previewHistoricalSessions')
      },
      async consolidateHistoricalSessions(opts) {
        const client = requireMemoryClient()
        if (typeof client.consolidateHistoricalSessions === 'function') {
          return client.consolidateHistoricalSessions(opts)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction({
            action: 'consolidate_historical_sessions',
            ...(opts ?? {}),
          })
        }
        throw new Error('Memory client does not support consolidateHistoricalSessions')
      },
      async readDiagnosticTraces(opts) {
        const client = requireMemoryClient()
        if (typeof client.readDiagnosticTraces === 'function') {
          return client.readDiagnosticTraces(opts)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<readonly ApsisMemoryTraceEntryLike[]>(
            { action: 'read_diagnostic_traces', ...(opts ?? {}) },
            { skipRefresh: true },
          )
        }
        throw new Error('Memory client does not support readDiagnosticTraces')
      },
      async exportBundle(opts: ApsisExportMemoryBundleInputLike): Promise<ApsisExportMemoryBundleResultLike> {
        const client = requireMemoryClient()
        if (typeof client.exportBundle === 'function') {
          return client.exportBundle(opts)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisExportMemoryBundleResultLike>(
            {
              action: 'export_bundle',
              destinationDir: opts.destinationDir,
              ...(opts.agentId !== undefined ? { agentId: opts.agentId } : {}),
              ...(opts.overwrite !== undefined ? { overwrite: opts.overwrite } : {}),
            },
            { skipRefresh: true },
          )
        }
        throw new Error('Memory client does not support exportBundle')
      },
      async importBundle(opts: ApsisImportMemoryBundleInputLike): Promise<ApsisImportMemoryBundleResultLike> {
        const client = requireMemoryClient()
        if (typeof client.importBundle === 'function') {
          return client.importBundle(opts)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisImportMemoryBundleResultLike>({
            action: 'import_bundle',
            sourceBundleDir: opts.sourceBundleDir,
            ...(opts.agentId !== undefined ? { agentId: opts.agentId } : {}),
            ...(opts.sourceAgentId !== undefined ? { sourceAgentId: opts.sourceAgentId } : {}),
            ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
            ...(opts.includeShared !== undefined ? { includeShared: opts.includeShared } : {}),
          })
        }
        throw new Error('Memory client does not support importBundle')
      },
      async clearLastError() {
        const client = requireMemoryClient()
        if (typeof client.clearLastError === 'function') {
          return client.clearLastError()
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<{ readonly cleared: boolean }>({
            action: 'clear_last_error',
          })
        }
        throw new Error('Memory client does not support clearLastError')
      },
    },

    profiles: {
      async listProfiles() {
        const client = requireAgentProfileClient()
        let raw: unknown
        if (typeof client.listProfiles === 'function') {
          raw = await client.listProfiles()
        } else if (typeof client.invokeAction === 'function') {
          raw = await client.invokeAction<
            | readonly ApsisAgentProfileSummaryLike[]
            | { readonly profiles?: readonly ApsisAgentProfileSummaryLike[] }
          >({ action: 'list_profiles' }, { skipRefresh: true })
        } else {
          return client.store.getSnapshot()?.profiles ?? []
        }
        if (Array.isArray(raw)) {
          return raw as readonly ApsisAgentProfileSummaryLike[]
        }
        if (isRecord(raw) && Array.isArray(raw.profiles)) {
          return raw.profiles as readonly ApsisAgentProfileSummaryLike[]
        }
        return []
      },
      async getProfile(agentId, opts) {
        const client = requireAgentProfileClient()
        if (typeof client.getProfile === 'function') {
          return client.getProfile(agentId, opts)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisGetAgentProfileResultLike>(
            {
              action: 'get_profile',
              agentId,
              ...(opts?.includePersonaContent === undefined
                ? {}
                : { includePersonaContent: opts.includePersonaContent }),
            },
            { skipRefresh: true },
          )
        }
        throw new Error('Agent profile client does not support getProfile')
      },
      async createProfile(input) {
        const client = requireAgentProfileClient()
        if (typeof client.createProfile === 'function') {
          return client.createProfile(input)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisAgentProfileSummaryLike>({
            action: 'create_profile',
            input,
          })
        }
        throw new Error('Agent profile client does not support createProfile')
      },
      async updateProfile(agentId, patch) {
        const client = requireAgentProfileClient()
        if (typeof client.updateProfile === 'function') {
          return client.updateProfile(agentId, patch)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisAgentProfileSummaryLike>({
            action: 'update_profile',
            agentId,
            patch,
          })
        }
        throw new Error('Agent profile client does not support updateProfile')
      },
      async deleteProfile(agentId, options?: ApsisDeleteAgentProfileOptionsLike) {
        const client = requireAgentProfileClient()
        if (typeof client.deleteProfile === 'function') {
          return client.deleteProfile(agentId, options)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisDeleteAgentProfileResultLike>({
            action: 'delete_profile',
            agentId,
            ...(options?.purgeMemory === undefined ? {} : { purgeMemory: options.purgeMemory }),
          })
        }
        throw new Error('Agent profile client does not support deleteProfile')
      },
      async listOrphanAgents() {
        const client = requireAgentProfileClient()
        if (typeof client.listOrphanAgents === 'function') {
          return client.listOrphanAgents()
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<readonly ApsisOrphanAgentMemorySummaryLike[]>(
            { action: 'list_orphan_agents' },
            { skipRefresh: true },
          )
        }
        return []
      },
      async restoreOrphanAgent(agentId) {
        const client = requireAgentProfileClient()
        if (typeof client.restoreOrphanAgent === 'function') {
          return client.restoreOrphanAgent(agentId)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisRestoreOrphanAgentResultLike>({
            action: 'restore_orphan_agent',
            agentId,
          })
        }
        throw new Error('Agent profile client does not support restoreOrphanAgent')
      },
      async purgeOrphanAgent(agentId) {
        const client = requireAgentProfileClient()
        if (typeof client.purgeOrphanAgent === 'function') {
          return client.purgeOrphanAgent(agentId)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisPurgeOrphanAgentResultLike>({
            action: 'purge_orphan_agent',
            agentId,
          })
        }
        throw new Error('Agent profile client does not support purgeOrphanAgent')
      },
      async setActiveAgent(agentId) {
        const client = requireAgentProfileClient()
        if (typeof client.setActiveAgent === 'function') {
          const res = await client.setActiveAgent(agentId)
          if (isRecord(res) && typeof res.activeAgentId === 'string') {
            return { activeAgentId: res.activeAgentId }
          }
          return { activeAgentId: agentId }
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<{ readonly activeAgentId: string }>({
            action: 'set_active_agent',
            agentId,
          })
        }
        throw new Error('Agent profile client does not support setActiveAgent')
      },
      async uploadAvatar(input) {
        const client = requireAgentProfileClient()
        if (typeof client.uploadAvatar === 'function') {
          return client.uploadAvatar(input)
        }
        throw new Error('Agent profile client does not support uploadAvatar')
      },
      async listUserPersonas() {
        const client = requireAgentProfileClient()
        if (typeof client.listUserPersonas === 'function') {
          return client.listUserPersonas()
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<{
            readonly activeUserPersonaId: string | null
            readonly userPersonas: readonly ApsisUserPersonaRecordLike[]
          }>({ action: 'list_user_personas' }, { skipRefresh: true })
        }
        const snap = client.store.getSnapshot()
        return {
          activeUserPersonaId: snap?.activeUserPersonaId ?? null,
          userPersonas: snap?.userPersonas ?? [],
        }
      },
      async createUserPersona(input: ApsisCreateUserPersonaInputLike) {
        const client = requireAgentProfileClient()
        if (typeof client.createUserPersona === 'function') {
          return client.createUserPersona(input)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisUserPersonaRecordLike>({
            action: 'create_user_persona',
            input,
          })
        }
        throw new Error('Agent profile client does not support createUserPersona')
      },
      async updateUserPersona(personaId: string, patch: ApsisUpdateUserPersonaInputLike) {
        const client = requireAgentProfileClient()
        if (typeof client.updateUserPersona === 'function') {
          return client.updateUserPersona(personaId, patch)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisUserPersonaRecordLike>({
            action: 'update_user_persona',
            personaId,
            patch,
          })
        }
        throw new Error('Agent profile client does not support updateUserPersona')
      },
      async deleteUserPersona(personaId: string) {
        const client = requireAgentProfileClient()
        if (typeof client.deleteUserPersona === 'function') {
          return client.deleteUserPersona(personaId)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<{
            readonly deletedPersonaId: string
            readonly activeUserPersonaId: string | null
          }>({ action: 'delete_user_persona', personaId })
        }
        throw new Error('Agent profile client does not support deleteUserPersona')
      },
      async setActiveUserPersona(personaId: string | null) {
        const client = requireAgentProfileClient()
        if (typeof client.setActiveUserPersona === 'function') {
          return client.setActiveUserPersona(personaId)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<{ readonly activeUserPersonaId: string | null }>({
            action: 'set_active_user_persona',
            personaId,
          })
        }
        throw new Error('Agent profile client does not support setActiveUserPersona')
      },
      async uploadUserAvatar(input: ApsisUploadUserPersonaAvatarInputLike) {
        const client = requireAgentProfileClient()
        if (typeof client.uploadUserAvatar === 'function') {
          return client.uploadUserAvatar(input)
        }
        throw new Error('Agent profile client does not support uploadUserAvatar')
      },
      async writeManagedPersona(agentId, content, options) {
        const client = requireAgentProfileClient()
        if (typeof client.writeManagedPersona === 'function') {
          return options?.expectedBaseSha256 !== undefined
            ? client.writeManagedPersona(agentId, content, options)
            : client.writeManagedPersona(agentId, content)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisPersonaReadResultLike>({
            action: 'write_managed_persona',
            agentId,
            content,
            ...(options?.expectedBaseSha256 !== undefined
              ? { expectedBaseSha256: options.expectedBaseSha256 }
              : {}),
          })
        }
        throw new Error('Agent profile client does not support writeManagedPersona')
      },
      async linkExternalPersona(agentId, filePath) {
        const client = requireAgentProfileClient()
        if (typeof client.linkExternalPersona === 'function') {
          return client.linkExternalPersona(agentId, filePath)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisPersonaReadResultLike>({
            action: 'link_external_persona',
            agentId,
            filePath,
          })
        }
        throw new Error('Agent profile client does not support linkExternalPersona')
      },
      async unlinkExternalPersona(agentId, copyCachedToManaged) {
        const client = requireAgentProfileClient()
        if (typeof client.unlinkExternalPersona === 'function') {
          return client.unlinkExternalPersona(agentId, copyCachedToManaged)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisPersonaReadResultLike>({
            action: 'unlink_external_persona',
            agentId,
            ...(copyCachedToManaged === undefined ? {} : { copyCachedToManaged }),
          })
        }
        throw new Error('Agent profile client does not support unlinkExternalPersona')
      },
      async refreshExternalPersona(agentId) {
        const client = requireAgentProfileClient()
        if (typeof client.refreshExternalPersona === 'function') {
          return client.refreshExternalPersona(agentId)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisPersonaReadResultLike>({
            action: 'refresh_external_persona',
            agentId,
          })
        }
        throw new Error('Agent profile client does not support refreshExternalPersona')
      },
      async listPersonaVersions(agentId) {
        const client = requireAgentProfileClient()
        if (typeof client.listPersonaVersions === 'function') {
          return client.listPersonaVersions(agentId)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<readonly ApsisManagedPersonaVersionSummaryLike[]>(
            { action: 'list_persona_versions', agentId },
            { skipRefresh: true },
          )
        }
        throw new Error('Agent profile client does not support listPersonaVersions')
      },
      async getPersonaVersion(agentId, versionId) {
        const client = requireAgentProfileClient()
        if (typeof client.getPersonaVersion === 'function') {
          return client.getPersonaVersion(agentId, versionId)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisManagedPersonaVersionDetailLike>(
            { action: 'get_persona_version', agentId, versionId },
            { skipRefresh: true },
          )
        }
        throw new Error('Agent profile client does not support getPersonaVersion')
      },
      async rollbackPersonaVersion(agentId, versionId) {
        const client = requireAgentProfileClient()
        if (typeof client.rollbackPersonaVersion === 'function') {
          return client.rollbackPersonaVersion(agentId, versionId)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisRollbackManagedPersonaVersionResultLike>({
            action: 'rollback_persona_version',
            agentId,
            versionId,
          })
        }
        throw new Error('Agent profile client does not support rollbackPersonaVersion')
      },
      async listCustomBundleBackups() {
        const client = requireAgentProfileClient()
        if (typeof client.listCustomBundleBackups === 'function') {
          return client.listCustomBundleBackups()
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<readonly ApsisCustomBundleBackupSummaryLike[]>(
            { action: 'list_custom_bundle_backups' },
            { skipRefresh: true },
          )
        }
        return client.store.getSnapshot()?.customBundleBackups ?? []
      },
      async backupCustomBundle(bundleId, note) {
        const client = requireAgentProfileClient()
        if (typeof client.backupCustomBundle === 'function') {
          return client.backupCustomBundle(bundleId, note)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisCustomBundleBackupSummaryLike>({
            action: 'backup_custom_bundle',
            bundleId,
            ...(note === undefined ? {} : { note }),
          })
        }
        throw new Error('Agent profile client does not support backupCustomBundle')
      },
      async rollbackCustomBundle(backupId) {
        const client = requireAgentProfileClient()
        if (typeof client.rollbackCustomBundle === 'function') {
          return client.rollbackCustomBundle(backupId)
        }
        if (typeof client.invokeAction === 'function') {
          return client.invokeAction<ApsisCustomBundleBackupSummaryLike>({
            action: 'rollback_custom_bundle',
            backupId,
          })
        }
        throw new Error('Agent profile client does not support rollbackCustomBundle')
      },
    },

    async toggleTriggerRule(ruleId: string, enabled: boolean): Promise<void> {
      const triggersClient = getClients().triggers
      if (!triggersClient?.toggleRule) {
        throw new Error('Triggers client is unavailable')
      }
      await triggersClient.toggleRule(ruleId, enabled)
      syncState()
    },

    ...(options.openTriggersSettings ? { openTriggersSettings: options.openTriggersSettings } : {}),

    dispose() {
      if (disposed) return
      disposed = true
      catalogLoadGeneration += 1
      pendingCatalogReload = false
      clearCatalogReloadTimer()
      for (let i = cleanups.length - 1; i >= 0; i -= 1) {
        try {
          cleanups[i]!()
        } catch {
          // Ignore teardown errors.
        }
      }
      cleanups.length = 0
      stateBox.clear()
      localeBox.clear()
    },
  }
}

// ---------------------------------------------------------------------------
// 2. Interactive Mock Memory & Agent Profile Page Adapter (Showcase & Tests)
// ---------------------------------------------------------------------------

interface MockManagedPersonaVersionRecord {
  readonly summary: ApsisManagedPersonaVersionSummaryLike
  readonly content: string
}

interface MockAgentState {
  profile: ApsisAgentProfileSummaryLike
  personaContent: string
  managedVersions: MockManagedPersonaVersionRecord[]
  items: ApsisMemoryBrowserItemLike[]
  tombstones: ApsisMemoryTombstoneEntryLike[]
  proposals: ApsisGrowthProposalSummaryLike[]
  growthBackups: Array<ApsisPersonaVersionBackupSummaryLike & { readonly content: string }>
  dreaming: {
    state: 'idle' | 'queued' | 'running'
    progress?: { readonly done: number; readonly total: number; readonly phase: string }
    lastCompletedAt?: number
    processedSessions?: number
  }
  historicalSessions: ApsisHistoricalSessionPreviewItemLike[]
  handoffSummary: string
  cognitionNote: string
  journalEntry: string
  duplicateItemIds: string[]
}

const MOCK_MODEL_CATALOG: readonly MemoryPageModelCatalogGroup[] = Object.freeze([
  Object.freeze({
    id: 'deepseek-official',
    name: 'DeepSeek',
    models: Object.freeze([
      Object.freeze({ id: 'deepseek-chat', name: 'DeepSeek Chat' }),
      Object.freeze({ id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }),
    ]),
  }),
  Object.freeze({
    id: 'anthropic',
    name: 'Anthropic',
    models: Object.freeze([
      Object.freeze({ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }),
      Object.freeze({ id: 'claude-opus-4-1', name: 'Claude Opus 4.1' }),
    ]),
  }),
  Object.freeze({
    id: 'openai',
    name: 'OpenAI',
    models: Object.freeze([
      Object.freeze({ id: 'gpt-4.1', name: 'GPT-4.1' }),
      Object.freeze({ id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini' }),
    ]),
  }),
  Object.freeze({
    id: 'google',
    name: 'Google',
    models: Object.freeze([
      Object.freeze({ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }),
      Object.freeze({ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' }),
    ]),
  }),
])

const MOCK_AVAILABLE_PRESETS: readonly ApsisModePresetViewLike[] = Object.freeze([
  Object.freeze({
    presetId: 'apsis-chat',
    modeKind: 'chat',
    name: 'Chat',
    description: 'Focused conversational dialogue without engineering tool noise.',
    isDefault: false,
  }),
  Object.freeze({
    presetId: 'apsis-task',
    modeKind: 'task',
    name: 'Task',
    description: 'Full workspace engineering tools, diffs, and command execution.',
    isDefault: true,
  }),
  Object.freeze({
    presetId: 'apsis-creator',
    modeKind: 'creator',
    name: 'Creator',
    description: 'Draft skills, presets, and structured workspace automations.',
    isDefault: false,
  }),
  Object.freeze({
    presetId: 'code-reviewer',
    modeKind: 'custom',
    name: 'Code Reviewer',
    description: 'Structured pull-request review with risk checklist and minimal noise.',
    isDefault: false,
  }),
  Object.freeze({
    presetId: 'spec-writer',
    modeKind: 'custom',
    name: 'Spec Writer',
    description: 'Author concise technical RFCs, contracts, and test matrices.',
    isDefault: false,
  }),
])

const SECRET_SCRUB_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g

function scrubMockSecrets(text: string): { readonly text: string; readonly redacted: number } {
  let redacted = 0
  const cleaned = text.replace(SECRET_SCRUB_RE, () => {
    redacted += 1
    return '[REDACTED]'
  })
  return { text: cleaned, redacted }
}

function tokenizeForMockFingerprint(text: string): readonly string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/u)
    .map(tok => tok.trim())
    .filter(tok => tok.length >= 2)
    .slice(0, 8)
}

function buildAgentsMdOverlapWarning(
  filePath: string,
  defaultWorkspace: string | undefined,
): string | undefined {
  const normFile = filePath.replace(/\\/g, '/').trim()
  if (!/\/AGENTS\.md$/i.test(normFile) && normFile.toLowerCase() !== 'agents.md') {
    return undefined
  }
  const normWs = defaultWorkspace?.replace(/\\/g, '/').replace(/\/+$/u, '').trim()
  if (normWs && normFile.toLowerCase() === `${normWs}/agents.md`.toLowerCase()) {
    return `External persona "${filePath}" overlaps workspace AGENTS.md ("${normWs}/AGENTS.md"); in Task/Creator mode agent-instructions may inject it a second time.`
  }
  return undefined
}

function previewText(content: string): string {
  return content.replace(/\s+/g, ' ').trim().slice(0, 140)
}

function formatIsoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function createMockCoreMarkdown(agent: MockAgentState, sharedItems: readonly ApsisMemoryBrowserItemLike[]): string {
  const pinned = agent.items.filter(item => !item.invalidAt && !item.archived && item.pinned)
  const active = agent.items.filter(item => !item.invalidAt && !item.archived && !item.pinned)
  const lines = [
    `# CORE Memory — ${agent.profile.displayName} (@${agent.profile.agentId})`,
    '',
    '## Pinned Priorities',
    ...(pinned.length > 0 ? pinned.map(i => `- [${i.itemId}] ${i.text}`) : ['- (none)']),
    '',
    '## Active Facts & Preferences',
    ...(active.length > 0 ? active.map(i => `- [${i.itemId}] (${i.category}) ${i.text}`) : ['- (none)']),
    '',
    '## Shared Facts',
    ...(sharedItems.filter(i => !i.invalidAt).map(i => `- [${i.itemId}] ${i.text}`)),
  ]
  return lines.join('\n')
}

function createMockItemsMarkdown(title: string, items: readonly ApsisMemoryBrowserItemLike[]): string {
  const lines = [`# ${title}`, '']
  for (const item of items) {
    const prefix = item.invalidAt ? '[INVALIDATED] ' : ''
    const pinTag = item.pinned ? ' pinned:true' : ''
    lines.push(`- ${prefix}${item.text} <!-- id:${item.itemId} since:${item.since} src:${item.src.join(',')}${pinTag} -->`)
  }
  return lines.join('\n')
}

function createMockTombstonesJsonl(entries: readonly ApsisMemoryTombstoneEntryLike[]): string {
  return entries.map(entry => JSON.stringify(entry)).join('\n')
}

/**
 * Creates a fully interactive in-memory adapter for Showcase, visual verification,
 * and unit testing. All demo data uses strictly neutral open-source profiles (`default`, `nova`, `atlas`).
 */
export function createMockMemoryPageAdapter(
  options: MockMemoryPageAdapterOptions = {},
): ApsisMemoryPageAdapter {
  const scenario = options.scenario ?? 'default'
  const nowMs = options.nowMs ?? Date.UTC(2026, 11, 2, 14, 0, 0)
  const isEmpty = scenario === 'empty'
  const isDisabledInit = scenario === 'disabled'
  const isDreamingInit = scenario === 'dreaming'
  const isErrorInit = scenario === 'error'
  let disposed = false
  let revision = 1
  let idSeq = 100
  const cleanups: (() => void)[] = []

  const nordIceHex = DEFAULT_AGENT_ACCENT_HEX
  const sageHex = AGENT_ACCENT_PRESETS[2]!.hex
  const violetMistHex = AGENT_ACCENT_PRESETS[5]!.hex

  let memoryEnabled = !isDisabledInit
  const autoDreamOnIdle = true
  let activeAgentId = 'default'
  const defaultAgentId = 'default'
  const mockDefaultModel: MemoryPageDefaultModelSelection | null =
    options.defaultModel !== undefined
      ? normalizeDefaultModelSelection(options.defaultModel)
      : deriveDefaultModelFromCatalog(MOCK_MODEL_CATALOG)
  let lastMemoryError: ApsisLastErrorLike | null = isErrorInit
    ? {
        at: nowMs - 4 * 60_000,
        where: 'memory:embedding-worker',
        message: 'Local embedding model warm-up timed out; falling back to keyword FTS5 search.',
      }
    : null
  const lastAgentsError: ApsisLastErrorLike | null = null

  const defaultSoulV3 = [
    '# Default Assistant — SOUL.md',
    '',
    '## Working Style',
    '- Favor concise, direct explanations grounded in repository files and verification output.',
    '- Keep configuration edits minimal and non-destructive.',
    '- Summarize trade-offs cleanly when multiple valid architectural choices exist.',
  ].join('\n')

  const defaultSoulV2 = [
    '# Default Assistant — SOUL.md',
    '',
    '## Working Style',
    '- Favor concise explanations grounded in repository files.',
    '- Verify typecheck and unit tests before completing tasks.',
  ].join('\n')

  const defaultSoulV1 = [
    '# Default Assistant — SOUL.md',
    '',
    '- General-purpose engineering assistant for local workspaces.',
  ].join('\n')

  const novaSoul = [
    '# Nova — SOUL.md',
    '',
    '## Focus',
    '- Synthesize technical papers, benchmarks, and design alternatives into structured memos.',
    '- Lead with concrete worked examples before abstract classifications.',
  ].join('\n')

  const atlasExternalPath = '/workspace/demo-repo/AGENTS.md'
  const atlasExternalContent = [
    '# Workspace Engineering Rules (AGENTS.md)',
    '',
    '- Run `pnpm typecheck` and token-hygiene checks on UI changes.',
    '- Keep public exports documented and backwards-compatible.',
  ].join('\n')

  const agents = new Map<string, MockAgentState>()

  // 1. Default Agent
  agents.set('default', {
    profile: {
      agentId: 'default',
      displayName: 'Default Assistant',
      accentColor: nordIceHex,
      bio: 'General-purpose engineering and daily workflow assistant.',
      homeGreeting: 'Quiet workspace ready — pick up where you left off.',
      defaultMode: 'task',
      defaultWorkspace: '/workspace/apsis',
      personaSource: { kind: 'managed', relPath: 'agents/default/SOUL.md' },
      personaStatus: {
        state: 'ready',
        targetFilePath: 'agents/default/SOUL.md',
        charCount: defaultSoulV3.length,
        lastSyncedAt: new Date(nowMs - 3_600_000).toISOString(),
      },
      primaryModel: { provider: 'deepseek-official', model: 'deepseek-chat' },
      createdAt: '2026-10-01T08:00:00.000Z',
      updatedAt: new Date(nowMs - 3_600_000).toISOString(),
    },
    personaContent: defaultSoulV3,
    managedVersions: isEmpty
      ? []
      : [
          {
            summary: {
              versionId: 'v-1764600000-e5f6',
              agentId: 'default',
              createdAt: nowMs - 3_600_000,
              reason: 'manual_edit',
              charCount: defaultSoulV2.length,
              preview: previewText(defaultSoulV2),
            },
            content: defaultSoulV2,
          },
          {
            summary: {
              versionId: 'v-1764500000-c3d4',
              agentId: 'default',
              createdAt: nowMs - 86_400_000 * 3,
              reason: 'unlink_copy',
              charCount: defaultSoulV1.length,
              preview: previewText(defaultSoulV1),
            },
            content: defaultSoulV1,
          },
          {
            summary: {
              versionId: 'v-1764400000-a1b2',
              agentId: 'default',
              createdAt: nowMs - 86_400_000 * 7,
              reason: 'rollback_before',
              charCount: defaultSoulV1.length,
              preview: previewText(defaultSoulV1),
            },
            content: defaultSoulV1,
          },
        ],
    items: isEmpty
      ? []
      : [
          {
            itemId: 'm_def0010a1b',
            text: 'Prefers TypeScript strict mode with explicit .js import extensions and concise diffs.',
            category: 'facts_and_prefs',
            scope: 'agent',
            agentId: 'default',
            fileRelPath: 'agents/default/items/facts_and_prefs.md',
            since: '2026-11-04',
            updatedAt: nowMs - 86_400_000 * 2,
            archived: false,
            pinned: true,
            src: ['s_sess101#t1-4', 'manual'],
            proofCount: 3,
            sourceKind: 'manual',
            fileMtimeMs: nowMs - 86_400_000 * 2,
          },
          {
            itemId: 'm_def0020c2d',
            text: 'Uses pnpm workspace filters and Vitest for fast targeted test runs.',
            category: 'facts_and_prefs',
            scope: 'agent',
            agentId: 'default',
            fileRelPath: 'agents/default/items/facts_and_prefs.md',
            since: '2026-11-12',
            updatedAt: nowMs - 86_400_000,
            archived: false,
            pinned: false,
            src: ['s_sess108#t2-5'],
            proofCount: 2,
            sourceKind: 'session',
            fileMtimeMs: nowMs - 86_400_000 * 2,
          },
          {
            itemId: 'm_def0030e3f',
            text: 'Refactored Cordis service listeners to rebind dynamically and clean up cleanly on dispose.',
            category: 'experiences',
            scope: 'agent',
            agentId: 'default',
            fileRelPath: 'agents/default/items/experiences.md',
            since: '2026-11-26',
            updatedAt: nowMs - 43_200_000,
            archived: false,
            pinned: false,
            src: ['s_sess119#t6-14'],
            proofCount: 1,
            sourceKind: 'session',
            fileMtimeMs: nowMs - 43_200_000,
          },
          {
            itemId: 'm_def0040g4h',
            text: 'Appreciates calm low-saturation dark palettes and minimal UI chrome during long sessions.',
            category: 'observations',
            scope: 'agent',
            agentId: 'default',
            fileRelPath: 'agents/default/items/observations.md',
            since: '2026-11-29',
            updatedAt: nowMs - 21_600_000,
            archived: false,
            pinned: false,
            src: ['solo'],
            proofCount: 2,
            sourceKind: 'solo',
            fileMtimeMs: nowMs - 21_600_000,
          },
          {
            itemId: 'm_def0050i5j',
            text: 'Jordan coordinates CI release checks and cross-platform packaging verification.',
            category: 'passersby',
            scope: 'agent',
            agentId: 'default',
            fileRelPath: 'agents/default/items/passersby.md',
            since: '2026-11-18',
            updatedAt: nowMs - 86_400_000 * 4,
            archived: false,
            pinned: false,
            src: ['s_sess112#t3-4'],
            proofCount: 1,
            sourceKind: 'session',
            fileMtimeMs: nowMs - 86_400_000 * 4,
          },
          {
            itemId: 'm_def0060k6l',
            text: 'Previously used Jest before migrating workspace test suites to Vitest.',
            category: 'facts_and_prefs',
            scope: 'agent',
            agentId: 'default',
            fileRelPath: 'agents/default/items/facts_and_prefs.md',
            since: '2026-10-14',
            invalidAt: '2026-11-12',
            invalidReason: 'superseded',
            supersedes: undefined,
            archived: false,
            pinned: false,
            src: ['import_202610'],
            proofCount: 1,
            sourceKind: 'import',
            fileMtimeMs: nowMs - 86_400_000 * 2,
          },
          {
            itemId: 'm_def0070m7n',
            text: 'Evaluated legacy bundler prototype before standardizing on tsdown.',
            category: 'experiences',
            scope: 'agent',
            agentId: 'default',
            fileRelPath: 'agents/default/items/archive/2026-10.md',
            since: '2026-10-05',
            invalidAt: '2026-10-28',
            invalidReason: 'archived',
            archived: true,
            pinned: false,
            src: ['s_sess042#t1-6'],
            proofCount: 1,
            sourceKind: 'session',
            fileMtimeMs: nowMs - 86_400_000 * 25,
          },
        ],
    tombstones: isEmpty
      ? []
      : [
          {
            tombstoneId: 'tmb_20261124_01',
            itemId: 'm_old9911aa',
            srcAnchors: ['s_sess094#t5-7'],
            tokenFingerprint: ['legacy', 'staging', 'endpoint', 'deprecated'],
            createdAt: '2026-11-24T09:15:00.000Z',
            reason: 'Staging host decommissioned',
            scope: 'agent',
          },
          {
            tombstoneId: 'tmb_20261115_02',
            itemId: 'm_old8822bb',
            srcAnchors: ['s_sess081#t2-3'],
            tokenFingerprint: ['temporary', 'proxy', 'port'],
            createdAt: '2026-11-15T16:40:00.000Z',
            reason: 'No longer applicable',
            scope: 'agent',
          },
        ],
    proposals: isEmpty
      ? []
      : [
          {
            id: 'gp_20261201_01',
            direction: 'agent_to_user',
            status: 'pending',
            createdAt: '2026-12-01T19:30:00.000Z',
            title: 'Keep code review summaries concise by default',
            summary: 'Recent sessions consistently asked for bullet-point risk summaries before detailed walkthroughs.',
            evidenceSrc: ['s_sess119#t4-6', 's_sess122#t2-3'],
            userApproved: false,
            agentApproved: true,
            proposedContent: '- Lead code review responses with a compact risk checklist before line-by-line notes.',
            targetRelPath: 'SOUL.md',
            resolvedTargetFilePath: 'agents/default/SOUL.md',
          },
          {
            id: 'gp_20261128_03',
            direction: 'agent_to_user',
            status: 'accepted',
            createdAt: '2026-11-28T11:20:00.000Z',
            updatedAt: '2026-11-28T12:05:00.000Z',
            title: 'Prefer non-destructive config updates',
            summary: 'Preserves unrelated user settings keys when mutating JSON or YAML config files.',
            evidenceSrc: ['s_sess115#t8-11'],
            userApproved: true,
            agentApproved: true,
            proposedContent: '- Keep configuration edits minimal and non-destructive.',
            targetRelPath: 'SOUL.md',
            resolvedTargetFilePath: 'agents/default/SOUL.md',
            backupVersionId: 'gv-20261128-01',
          },
          {
            id: 'gp_20261120_04',
            direction: 'agent_to_user',
            status: 'rejected',
            createdAt: '2026-11-20T14:00:00.000Z',
            updatedAt: '2026-11-20T15:12:00.000Z',
            title: 'Always collapse unified diffs by default',
            summary: 'Suggested hiding unified diffs behind collapsible details blocks.',
            evidenceSrc: ['s_sess104#t3-5'],
            userApproved: false,
            agentApproved: true,
            agentFeedback: 'Declined by user: full inline diffs are preferred during task mode reviews.',
            proposedContent: '- Collapse diffs longer than 20 lines by default.',
            targetRelPath: 'SOUL.md',
          },
        ],
    growthBackups: isEmpty
      ? []
      : [
          {
            versionId: 'gv-20261128-01',
            proposalId: 'gp_20261128_03',
            targetRelPath: 'SOUL.md',
            createdAt: '2026-11-28T12:05:00.000Z',
            backupFilePath: 'agents/default/.persona-backups/gv-20261128-01.md',
            content: defaultSoulV2,
          },
          {
            versionId: 'gv-20261119-02',
            proposalId: 'gp_20261119_00',
            targetRelPath: 'SOUL.md',
            createdAt: '2026-11-19T09:40:00.000Z',
            backupFilePath: 'agents/default/.persona-backups/gv-20261119-02.md',
            content: defaultSoulV1,
          },
        ],
    dreaming: isDreamingInit
      ? {
          state: 'running',
          progress: { done: 3, total: 5, phase: 'extract' },
          lastCompletedAt: nowMs - 86_400_000,
          processedSessions: 4,
        }
      : {
          state: 'idle',
          ...(isEmpty
            ? {}
            : {
                lastCompletedAt: nowMs - 2 * 3_600_000,
                processedSessions: 4,
              }),
        },
    historicalSessions: isEmpty
      ? []
      : [
          {
            sessionId: 'sess_hist_01',
            title: 'Design token audit & CSS layering',
            updatedAt: nowMs - 86_400_000 * 2,
            turnCount: 12,
            estimatedInputTokens: 4820,
          },
          {
            sessionId: 'sess_hist_02',
            title: 'Memory CAS optimistic lock testing',
            updatedAt: nowMs - 86_400_000 * 3,
            turnCount: 9,
            estimatedInputTokens: 3410,
          },
          {
            sessionId: 'sess_hist_03',
            title: 'Desktop global hotkey registration',
            updatedAt: nowMs - 86_400_000 * 4,
            turnCount: 7,
            estimatedInputTokens: 2650,
          },
          {
            sessionId: 'sess_hist_04',
            title: 'Reference weather provider fallback',
            updatedAt: nowMs - 86_400_000 * 5,
            turnCount: 14,
            estimatedInputTokens: 5900,
          },
          {
            sessionId: 'sess_hist_05',
            title: 'Local font enumeration & sanitization',
            updatedAt: nowMs - 86_400_000 * 6,
            turnCount: 6,
            estimatedInputTokens: 2140,
          },
          {
            sessionId: 'sess_hist_06',
            title: 'Session drawer keyboard navigation',
            updatedAt: nowMs - 86_400_000 * 7,
            turnCount: 10,
            estimatedInputTokens: 3890,
          },
          {
            sessionId: 'sess_hist_07',
            title: 'Vitest workspace filter diagnostics',
            updatedAt: nowMs - 86_400_000 * 8,
            turnCount: 5,
            estimatedInputTokens: 1750,
          },
        ],
    handoffSummary: [
      '# Session Handoff — default',
      '',
      '## sess_122 · UI Shell Batch 5 Planning',
      '- Updated: 2026-12-02',
      '- Summary: Aligned memory & profile page contracts with Wave 1 actions.',
    ].join('\n'),
    cognitionNote: [
      '# Self Cognition Notes',
      '',
      '- Maintain strict separation between memory partition files and host workspace config.',
    ].join('\n'),
    journalEntry: [
      '# 2026-12-01 Journal',
      '',
      '- Consolidated 4 sessions covering token hygiene, settings forms, and avatar validation.',
    ].join('\n'),
    duplicateItemIds: [],
  })

  if (!isEmpty) {
    // 2. Nova Agent
    agents.set('nova', {
      profile: {
        agentId: 'nova',
        displayName: 'Nova',
        accentColor: violetMistHex,
        bio: 'Research synthesis, architecture brainstorming, and technical writing partner.',
        homeGreeting: 'Ready to untangle a new idea together.',
        defaultMode: 'chat',
        personaSource: { kind: 'managed', relPath: 'agents/nova/SOUL.md' },
        personaStatus: {
          state: 'ready',
          targetFilePath: 'agents/nova/SOUL.md',
          charCount: novaSoul.length,
          lastSyncedAt: new Date(nowMs - 7_200_000).toISOString(),
        },
        primaryModel: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
        createdAt: '2026-10-15T10:30:00.000Z',
        updatedAt: new Date(nowMs - 7_200_000).toISOString(),
      },
      personaContent: novaSoul,
      managedVersions: [
        {
          summary: {
            versionId: 'v-1764550000-n1a2',
            agentId: 'nova',
            createdAt: nowMs - 86_400_000 * 2,
            reason: 'manual_edit',
            charCount: 92,
            preview: '# Nova — SOUL.md Focus: research synthesis and structured architecture comparisons.',
          },
          content: '# Nova — SOUL.md\n\nFocus: research synthesis and structured architecture comparisons.',
        },
      ],
      items: [
        {
          itemId: 'm_nov0010a1b',
          text: 'Structures architecture memos with Goals, Non-Goals, and Trade-offs sections.',
          category: 'facts_and_prefs',
          scope: 'agent',
          agentId: 'nova',
          fileRelPath: 'agents/nova/items/facts_and_prefs.md',
          since: '2026-11-08',
          updatedAt: nowMs - 86_400_000 * 3,
          archived: false,
          pinned: true,
          src: ['s_sess201#t1-3'],
          proofCount: 2,
          sourceKind: 'session',
          fileMtimeMs: nowMs - 86_400_000 * 3,
        },
        {
          itemId: 'm_nov0020c2d',
          text: 'Benchmarked quantized multilingual MiniLM ONNX latency across local CPU threads.',
          category: 'experiences',
          scope: 'agent',
          agentId: 'nova',
          fileRelPath: 'agents/nova/items/experiences.md',
          since: '2026-11-22',
          updatedAt: nowMs - 86_400_000,
          archived: false,
          pinned: false,
          src: ['s_sess214#t5-9'],
          proofCount: 1,
          sourceKind: 'session',
          fileMtimeMs: nowMs - 86_400_000,
        },
        {
          itemId: 'm_nov0030e3f',
          text: 'Prefers worked concrete examples over abstract taxonomy tables.',
          category: 'observations',
          scope: 'agent',
          agentId: 'nova',
          fileRelPath: 'agents/nova/items/observations.md',
          since: '2026-11-30',
          updatedAt: nowMs - 14_400_000,
          archived: false,
          pinned: false,
          src: ['solo'],
          proofCount: 1,
          sourceKind: 'solo',
          fileMtimeMs: nowMs - 14_400_000,
        },
      ],
      tombstones: [],
      proposals: [
        {
          id: 'gp_nova_20261201_01',
          direction: 'agent_to_user',
          status: 'pending',
          createdAt: '2026-12-01T17:45:00.000Z',
          title: 'Add a 3-line executive takeaway at the top of long memos',
          summary: 'Helps scan research comparisons quickly before diving into full benchmarks.',
          evidenceSrc: ['s_sess214#t10-12'],
          userApproved: false,
          agentApproved: true,
          proposedContent: '- Begin research memos longer than 400 words with a 3-bullet executive takeaway.',
          targetRelPath: 'SOUL.md',
          resolvedTargetFilePath: 'agents/nova/SOUL.md',
        },
      ],
      growthBackups: [],
      dreaming: {
        state: 'idle',
        lastCompletedAt: nowMs - 6 * 3_600_000,
        processedSessions: 2,
      },
      historicalSessions: [
        {
          sessionId: 'sess_nova_hist_01',
          title: 'Vector vs FTS5 hybrid recall evaluation',
          updatedAt: nowMs - 86_400_000 * 3,
          turnCount: 11,
          estimatedInputTokens: 4200,
        },
      ],
      handoffSummary: '# Session Handoff — nova\n\n- Comparing embedding quantization strategies.',
      cognitionNote: '# Nova Notes\n\n- Keep citations explicit and reproducible.',
      journalEntry: '# 2026-12-01 Journal — nova\n\n- Drafted comparison memo on recall timeouts.',
      duplicateItemIds: [],
    })

    // 3. Atlas Agent (external persona with cached_fallback + AGENTS.md overlap warning)
    agents.set('atlas', {
      profile: {
        agentId: 'atlas',
        displayName: 'Atlas',
        accentColor: sageHex,
        bio: 'Repository auditor and refactoring specialist linked to workspace docs.',
        defaultMode: 'task',
        defaultWorkspace: '/workspace/demo-repo',
        personaSource: { kind: 'external', filePath: atlasExternalPath },
        personaStatus: {
          state: 'cached_fallback',
          targetFilePath: atlasExternalPath,
          charCount: atlasExternalContent.length,
          lastSyncedAt: '2026-12-01T18:20:00.000Z',
          warning: buildAgentsMdOverlapWarning(atlasExternalPath, '/workspace/demo-repo'),
        },
        primaryModel: { provider: 'openai', model: 'gpt-4.1' },
        createdAt: '2026-10-20T15:00:00.000Z',
        updatedAt: new Date(nowMs - 10_800_000).toISOString(),
      },
      personaContent: atlasExternalContent,
      managedVersions: [],
      items: [
        {
          itemId: 'm_atl0010a1b',
          text: 'Always verifies typecheck and token-hygiene scripts before signing off UI changes.',
          category: 'facts_and_prefs',
          scope: 'agent',
          agentId: 'atlas',
          fileRelPath: 'agents/atlas/items/facts_and_prefs.md',
          since: '2026-11-10',
          updatedAt: nowMs - 86_400_000 * 2,
          archived: false,
          pinned: true,
          src: ['manual'],
          proofCount: 4,
          sourceKind: 'manual',
          fileMtimeMs: nowMs - 86_400_000 * 2,
        },
        {
          itemId: 'm_atl0020c2d',
          text: 'Watches for overlapping AGENTS.md instructions when switching between Chat and Task modes.',
          category: 'observations',
          scope: 'agent',
          agentId: 'atlas',
          fileRelPath: 'agents/atlas/items/observations.md',
          since: '2026-11-28',
          updatedAt: nowMs - 28_800_000,
          archived: false,
          pinned: false,
          src: ['s_sess305#t2-4'],
          proofCount: 1,
          sourceKind: 'session',
          fileMtimeMs: nowMs - 28_800_000,
        },
      ],
      tombstones: [],
      proposals: [],
      growthBackups: [],
      dreaming: {
        state: 'idle',
        lastCompletedAt: nowMs - 12 * 3_600_000,
        processedSessions: 1,
      },
      historicalSessions: [],
      handoffSummary: '# Session Handoff — atlas\n\n- Completed Batch 4 token lint verification.',
      cognitionNote: '# Atlas Notes\n\n- Flag duplicate instruction sources early.',
      journalEntry: '# 2026-12-01 Journal — atlas\n\n- Audited repository config boundaries.',
      duplicateItemIds: [],
    })
  }

  const sharedItems: ApsisMemoryBrowserItemLike[] = isEmpty
    ? []
    : [
        {
          itemId: 'm_shr0010a1b',
          text: 'Primary workspace toolchain uses Node 22, pnpm workspaces, TypeScript strict mode, and Vitest.',
          category: 'shared_facts',
          scope: 'shared',
          agentId: 'shared',
          fileRelPath: 'shared/facts.md',
          since: '2026-10-10',
          updatedAt: nowMs - 86_400_000 * 5,
          archived: false,
          pinned: true,
          src: ['manual'],
          proofCount: 5,
          sourceKind: 'manual',
          fileMtimeMs: nowMs - 86_400_000 * 5,
        },
        {
          itemId: 'm_shr0020c2d',
          text: 'Default development documentation maintains matched Chinese and English UI strings.',
          category: 'shared_facts',
          scope: 'shared',
          agentId: 'shared',
          fileRelPath: 'shared/facts.md',
          since: '2026-11-02',
          updatedAt: nowMs - 86_400_000 * 3,
          archived: false,
          pinned: false,
          src: ['s_sess101#t8-9'],
          proofCount: 2,
          sourceKind: 'session',
          fileMtimeMs: nowMs - 86_400_000 * 5,
        },
        {
          itemId: 'm_shr0030e3f',
          text: 'Store provider API credentials in host credential storage rather than plain workspace files.',
          category: 'shared_facts',
          scope: 'shared',
          agentId: 'shared',
          fileRelPath: 'shared/facts.md',
          since: '2026-11-16',
          updatedAt: nowMs - 86_400_000 * 2,
          archived: false,
          pinned: false,
          src: ['manual'],
          proofCount: 3,
          sourceKind: 'manual',
          fileMtimeMs: nowMs - 86_400_000 * 5,
        },
      ]

  const sharedTombstones: ApsisMemoryTombstoneEntryLike[] = isEmpty
    ? []
    : [
        {
          tombstoneId: 'tmb_shared_20261118_01',
          itemId: 'm_shr_old01',
          srcAnchors: ['import_202610'],
          tokenFingerprint: ['deprecated', 'sandbox', 'mirror'],
          createdAt: '2026-11-18T11:00:00.000Z',
          reason: 'Old mirror removed',
          scope: 'shared',
        },
      ]

  const conflictFiles: string[] = isEmpty
    ? []
    : ['agents/default/items/facts_and_prefs.sync-conflict-20261129.md']

  const conflictContents = new Map<string, string>([
    [
      'agents/default/items/facts_and_prefs.sync-conflict-20261129.md',
      [
        '# Sync Conflict Snapshot (Isolated)',
        '',
        '- Uses pnpm workspace filters and Vitest for fast targeted test runs. <!-- id:m_def0020c2d -->',
      ].join('\n'),
    ],
  ])

  const diagnosticTraces: ApsisMemoryTraceEntryLike[] = isEmpty
    ? []
    : [
        {
          ts: new Date(nowMs - 8 * 60_000).toISOString(),
          kind: 'recall',
          agentId: 'default',
          sessionId: 'sess_122',
          action: 'recall_context',
          outcome: 'hit:3',
          queryPreview: 'TypeScript strict config and Vitest filters',
          elapsedMs: 42,
        },
        {
          ts: new Date(nowMs - 2 * 3_600_000).toISOString(),
          kind: 'dreaming',
          agentId: 'default',
          action: 'run_dreaming',
          outcome: 'completed:4_sessions',
          elapsedMs: 1840,
        },
        {
          ts: new Date(nowMs - 3 * 3_600_000).toISOString(),
          kind: 'governance',
          agentId: 'default',
          action: 'review_growth_proposal',
          outcome: 'accepted:gp_20261128_03',
          elapsedMs: 14,
        },
        {
          ts: new Date(nowMs - 5 * 3_600_000).toISOString(),
          kind: 'recall',
          agentId: 'nova',
          sessionId: 'sess_218',
          action: 'recall_context',
          outcome: 'hit:2',
          queryPreview: 'ONNX embedding latency benchmark',
          elapsedMs: 58,
        },
        {
          ts: new Date(nowMs - 8 * 3_600_000).toISOString(),
          kind: 'error',
          agentId: 'default',
          action: 'embedding_warmup',
          outcome: 'fallback_fts5',
          elapsedMs: 4010,
          details: { reason: 'timeout' },
        },
      ]

  const customBundleBackups: ApsisCustomBundleBackupSummaryLike[] = isEmpty
    ? []
    : [
        {
          backupId: 'cbk-20261130-01',
          bundleId: 'code-reviewer',
          bundleDir: 'profiles/apsis/bundles/code-reviewer',
          existedBefore: true,
          createdAt: '2026-11-30T10:15:00.000Z',
          note: 'Before tightening PR checklist prompt',
        },
        {
          backupId: 'cbk-20261125-02',
          bundleId: 'spec-writer',
          bundleDir: 'profiles/apsis/bundles/spec-writer',
          existedBefore: true,
          createdAt: '2026-11-25T16:40:00.000Z',
          note: 'Initial RFC template baseline',
        },
      ]

  const userPersonas: ApsisUserPersonaRecordLike[] = isEmpty
    ? []
    : [
        {
          personaId: 'architect',
          displayName: 'Architect',
          bio: 'Prefers concise design trade-offs, explicit contracts, and verifiable test matrices.',
          createdAt: '2026-10-12T09:00:00.000Z',
          updatedAt: new Date(nowMs - 86_400_000 * 2).toISOString(),
        },
        {
          personaId: 'night-reader',
          displayName: 'Night Reader',
          bio: 'Enjoys exploratory technical reading and calm late-night brainstorming.',
          createdAt: '2026-11-01T21:30:00.000Z',
          updatedAt: new Date(nowMs - 86_400_000).toISOString(),
        },
      ]
  let activeUserPersonaId: string | null = isEmpty ? null : 'architect'
  let mockTriggersSnapshot: import('../chat/apsis-stores.js').ApsisTriggersSnapshotLike = {
    revision: 1,
    globalPaused: false,
    maxConcurrency: 3,
    runningCount: 0,
    runningRuleIds: [],
    runningAgentIds: [],
    runningSessionIds: [],
    unreadSessionIds: [],
    registeredChannels: [
      { id: 'session', label: 'Session', available: true },
      { id: 'home-away', label: 'Home Away', available: true },
    ],
    rules: isEmpty
      ? []
      : [
          {
            id: 'trig_profile_hb_1',
            name: 'Autonomous workspace heartbeat',
            enabled: true,
            kind: 'heartbeat',
            agentId: 'default',
            mode: 'chat',
            memoryMode: 'write',
            contextMode: 'continuous',
            prompt: 'Periodic autonomous workspace check-in.',
            channels: ['session', 'home-away'],
            heartbeat: {
              minIntervalMs: 45 * 60_000,
              maxIntervalMs: 120 * 60_000,
              currentIntervalMs: 60 * 60_000,
            },
            policy: { mode: 'convenient' },
            hasUnread: false,
            unreadCount: 0,
            running: false,
            nextRunAt: nowMs + 35 * 60_000,
            lastRunAt: nowMs - 25 * 60_000,
            lastOutcome: 'completed',
            runsToday: 1,
            createdAt: nowMs - 86_400_000,
            updatedAt: nowMs - 25 * 60_000,
          },
        ],
    recentRuns: [],
    awayDeliveries: [],
    nativeSchedules: [],
    recentDesktopNotifications: [],
  }

  const exportedBundles = new Map<
    string,
    { readonly agentSlugs: string[]; readonly files: string[]; readonly hasShared: boolean }
  >()

  const normalizeMockBundleKey = (rawDir: string): string =>
    rawDir.trim().replace(/\\/g, '/').replace(/\/+$/u, '').toLowerCase()

  const generateUniquePersonaSlug = (displayName: string): string => {
    const ascii = displayName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .replace(/^[^a-z0-9]+/, '')
      .slice(0, 40)
    const base = isValidAgentSlug(ascii) ? ascii : 'user-persona'
    const taken = new Set(userPersonas.map(p => p.personaId))
    if (!taken.has(base)) return base
    let suffix = 2
    while (taken.has(`${base}-${String(suffix)}`)) {
      suffix += 1
    }
    return `${base}-${String(suffix)}`
  }

  const buildSnapshots = (): {
    readonly memorySnapshot: ApsisMemorySnapshotLike
    readonly agentsSnapshot: ApsisAgentProfileSnapshotLike
  } => {
    const agentViews: Record<string, ApsisAgentMemoryViewLike> = {}
    const profilesList: ApsisAgentProfileSummaryLike[] = []
    const sharedActiveCount = sharedItems.filter(item => !item.invalidAt && !item.archived).length

    for (const [agentId, entry] of agents.entries()) {
      profilesList.push(entry.profile)
      const activeCount = entry.items.filter(item => !item.invalidAt && !item.archived).length
      const invalidatedCount = entry.items.filter(item => Boolean(item.invalidAt)).length
      const pendingProposals = entry.proposals.filter(
        p => p.status === 'pending' && p.direction !== 'user_to_agent',
      )
      agentViews[agentId] = {
        revision,
        agentId,
        indexStats: {
          agentId,
          activeItemCount: activeCount,
          invalidatedItemCount: invalidatedCount,
          sharedFactCount: sharedActiveCount,
          indexedFileCount: 6,
          vectorizedItemCount: activeCount,
          embeddingModelKey: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
          lastIndexedAt: nowMs - 600_000,
        },
        embeddingStatus: {
          mode: 'local',
          modelKey: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
          state: 'ready',
          vectorizedCount: activeCount,
          activeCount,
          coverageRatio: activeCount > 0 ? 1 : 0,
        },
        handoffEntryCount: isEmpty ? 0 : 2,
        lastHandoffSyncedAt: isEmpty ? null : nowMs - 1_800_000,
        pendingGrowthProposals: pendingProposals,
        soloAwaySummary:
          !isEmpty && agentId === 'default'
            ? 'Consolidated 4 recent sessions and drafted 1 profile growth suggestion.'
            : null,
        dreaming: {
          state: entry.dreaming.state,
          ...(entry.dreaming.progress ? { progress: entry.dreaming.progress } : {}),
          ...(entry.dreaming.lastCompletedAt !== undefined
            ? { lastCompletedAt: entry.dreaming.lastCompletedAt }
            : {}),
          ...(entry.dreaming.processedSessions !== undefined
            ? { processedSessions: entry.dreaming.processedSessions }
            : {}),
        },
        duplicateItemIds: [...entry.duplicateItemIds],
      }
    }

    const memorySnapshot: ApsisMemorySnapshotLike = {
      revision,
      enabled: memoryEnabled,
      autoDreamOnIdle,
      firstEnabledAt: nowMs - 86_400_000 * 30,
      defaultAgentId,
      defaultSessionMemoryMode: 'write',
      memoryRootDir: '~/.apsis/memory',
      externalIndexDir: '~/.apsis/cache/memory-index',
      sharePublicFacts: true,
      journalRolloverHour: 4,
      watcherActive: true,
      sessionModes: {},
      sessionModeReasons: {},
      sessionAgents: { sess_122: 'default', sess_218: 'nova', sess_305: 'atlas' },
      pendingDeleteSessionIds: [],
      agents: agentViews,
      conflictFiles: [...conflictFiles],
      lastError: lastMemoryError,
    }

    const agentsSnapshot: ApsisAgentProfileSnapshotLike = {
      revision,
      defaultAgentId,
      activeAgentId,
      profiles: profilesList,
      activeUserPersonaId,
      userPersonas: [...userPersonas],
      availablePresets: MOCK_AVAILABLE_PRESETS,
      sessions: {},
      customBundleBackups: [...customBundleBackups],
      lastError: lastAgentsError,
    }

    return { memorySnapshot, agentsSnapshot }
  }

  const orphanAgentsMap = new Map<
    string,
    {
      readonly summary: ApsisOrphanAgentMemorySummaryLike
      readonly savedRecord: ReturnType<typeof agents.get>
    }
  >()

  const listMockOrphans = (): readonly ApsisOrphanAgentMemorySummaryLike[] =>
    [...orphanAgentsMap.values()].map(entry => entry.summary)

  const buildAdapterState = (): MemoryPageAdapterState => {
    const { memorySnapshot, agentsSnapshot } = buildSnapshots()
    const orphans = listMockOrphans()
    const agentsWithOrphans: ApsisAgentProfileSnapshotLike = {
      ...agentsSnapshot,
      orphanAgents: orphans,
    }
    return {
      memoryAvailable: true,
      profilesAvailable: true,
      memorySnapshot,
      agentsSnapshot: agentsWithOrphans,
      memoryEnabled,
      memoryEnabledWritable: true,
      autoDreamOnIdle,
      modelCatalogGroups: MOCK_MODEL_CATALOG,
      defaultModel: mockDefaultModel,
      modelCatalogStatus: 'ready',
      modelCatalogError: null,
      profiles: agentsWithOrphans.profiles ?? [],
      orphanAgents: orphans,
      activeAgentId,
      defaultAgentId,
      userPersonas: agentsSnapshot.userPersonas ?? [],
      activeUserPersonaId: agentsSnapshot.activeUserPersonaId ?? null,
      availablePresets: agentsSnapshot.availablePresets ?? [],
      customBundleBackups: agentsSnapshot.customBundleBackups ?? [],
      lastMemoryError,
      lastAgentsError,
      triggersAvailable: true,
      triggersSnapshot: mockTriggersSnapshot,
    }
  }

  const stateBox = createBox<MemoryPageAdapterState>(buildAdapterState())
  const emitState = (): void => {
    if (disposed) return
    revision += 1
    stateBox.set(buildAdapterState())
  }

  const initialLocale: MemoryPageLocale = options.localeObservable
    ? normalizeLocale(options.localeObservable.getSnapshot())
    : (options.initialLocale ?? 'zh')
  const localeBox = createBox<MemoryPageLocale>(initialLocale)
  if (options.localeObservable) {
    cleanups.push(attachLocaleMirror(options.localeObservable, localeBox, () => disposed))
  }

  const ensureAgent = (agentId?: string): MockAgentState => {
    const key = agentId?.trim() || defaultAgentId
    const found = agents.get(key)
    if (!found) {
      throw createCodedError(`Agent profile "${key}" not found.`, 'APSIS_AGENT_NOT_FOUND', 404)
    }
    return found
  }

  const assertMemoryWriteAllowed = (): void => {
    if (!memoryEnabled) {
      throw createCodedError(
        'Long-term memory is currently disabled; enable memory before modifying items or running consolidation.',
        'APSIS_MEMORY_CONFLICT',
        409,
      )
    }
  }

  const buildAgentFileMap = (agent: MockAgentState): Map<string, { kind: ApsisMemoryFileEntryLike['kind']; content: string }> => {
    const id = agent.profile.agentId
    const map = new Map<string, { kind: ApsisMemoryFileEntryLike['kind']; content: string }>()
    map.set(`agents/${id}/CORE.md`, { kind: 'core', content: createMockCoreMarkdown(agent, sharedItems) })
    map.set(`agents/${id}/HANDOFF.md`, { kind: 'handoff', content: agent.handoffSummary })
    map.set(`agents/${id}/cognition/self.md`, { kind: 'cognition', content: agent.cognitionNote })
    map.set(`agents/${id}/journal/2026-12-01.md`, { kind: 'journal', content: agent.journalEntry })
    const facts = agent.items.filter(i => i.category === 'facts_and_prefs' && !i.archived)
    const exps = agent.items.filter(i => i.category === 'experiences' && !i.archived)
    const obs = agent.items.filter(i => i.category === 'observations' && !i.archived)
    const archived = agent.items.filter(i => i.archived)
    map.set(`agents/${id}/items/facts_and_prefs.md`, {
      kind: 'items',
      content: createMockItemsMarkdown('Facts & Preferences', facts),
    })
    map.set(`agents/${id}/items/experiences.md`, {
      kind: 'items',
      content: createMockItemsMarkdown('Experiences', exps),
    })
    map.set(`agents/${id}/items/observations.md`, {
      kind: 'items',
      content: createMockItemsMarkdown('Observations', obs),
    })
    if (archived.length > 0) {
      map.set(`agents/${id}/items/archive/2026-10.md`, {
        kind: 'archive',
        content: createMockItemsMarkdown('Archive 2026-10', archived),
      })
    }
    map.set(`agents/${id}/.forgotten.jsonl`, {
      kind: 'tombstone',
      content: createMockTombstonesJsonl(agent.tombstones),
    })
    map.set('shared/facts.md', {
      kind: 'shared',
      content: createMockItemsMarkdown('Shared Facts', sharedItems),
    })
    map.set('shared/.forgotten.jsonl', {
      kind: 'tombstone',
      content: createMockTombstonesJsonl(sharedTombstones),
    })
    for (const conflictPath of conflictFiles) {
      if (conflictPath.startsWith(`agents/${id}/`) || conflictPath.startsWith('shared/')) {
        map.set(conflictPath, {
          kind: 'conflict',
          content: conflictContents.get(conflictPath) ?? '# Conflict snapshot',
        })
      }
    }
    return map
  }

  const computeMockFileSha256 = (
    fileRelPath: string,
    pool: readonly ApsisMemoryBrowserItemLike[],
  ): string => {
    const fileItems = pool.filter(item => item.fileRelPath === fileRelPath)
    const payload = [
      fileRelPath,
      ...fileItems.map(
        item =>
          `${item.itemId}|${item.text}|${item.pinned ? '1' : '0'}|${item.archived ? '1' : '0'}|${item.invalidAt ?? ''}|${String(item.fileMtimeMs)}`,
      ),
    ].join('\n')
    const lanes = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ])
    for (let i = 0; i < payload.length; i += 1) {
      const code = payload.charCodeAt(i)
      for (let lane = 0; lane < lanes.length; lane += 1) {
        let h = lanes[lane]! ^ (code + (i + 1) * (lane + 31))
        h = Math.imul(h, 0x01000193 + lane * 0x101)
        h ^= h >>> 16
        lanes[lane] = h >>> 0
      }
    }
    let hex = ''
    for (let lane = 0; lane < lanes.length; lane += 1) {
      hex += lanes[lane]!.toString(16).padStart(8, '0')
    }
    return hex
  }

  const stampMockFileSha256 = (
    item: ApsisMemoryBrowserItemLike,
    pool: readonly ApsisMemoryBrowserItemLike[],
  ): ApsisMemoryBrowserItemLike => ({
    ...item,
    fileSha256: computeMockFileSha256(item.fileRelPath, pool),
  })

  return {
    state: stateBox.observable,
    locale: localeBox.observable,
    setLocale(next) {
      if (!disposed) localeBox.set(next)
    },
    async refresh() {
      emitState()
    },
    async loadModelCatalog() {
      return MOCK_MODEL_CATALOG
    },
    async setMemoryEnabled(enabled) {
      memoryEnabled = Boolean(enabled)
      emitState()
    },

    memory: {
      async listItems(opts: ApsisListMemoryItemsOptionsLike = {}): Promise<ApsisListMemoryItemsResultLike> {
        const scope = opts.scope === 'shared' ? 'shared' : 'agent'
        const agentId = opts.agentId?.trim() || defaultAgentId
        const pool = scope === 'shared' ? sharedItems : ensureAgent(agentId).items
        const filtered = pool.filter(item => {
          if (opts.category && item.category !== opts.category) return false
          if (!opts.includeInvalidated && item.invalidAt) return false
          if (!opts.includeArchived && item.archived) return false
          return true
        })
        const sorted = [...filtered].sort((a, b) => {
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
          return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
        })
        const offset = Math.max(0, opts.offset ?? 0)
        const limit = Math.max(1, Math.min(200, opts.limit ?? 50))
        const slice = sorted.slice(offset, offset + limit).map(item => stampMockFileSha256(item, pool))
        return {
          agentId: scope === 'shared' ? 'shared' : agentId,
          scope,
          items: slice,
          total: sorted.length,
          hasMore: offset + slice.length < sorted.length,
        }
      },

      async search(opts: ApsisSearchMemoryItemsOptionsLike): Promise<ApsisMemorySearchResultLike> {
        const agentId = opts.agentId?.trim() || defaultAgentId
        const agent = ensureAgent(agentId)
        const query = opts.query.trim()
        const limit = Math.max(1, Math.min(100, opts.limit ?? 30))
        if (!query) {
          return {
            agentId,
            query,
            hits: [],
            total: 0,
            timedOut: false,
            shortCircuitedGreeting: false,
            elapsedMs: 1,
          }
        }
        const isGreeting = /^(?:hi|hello|hey|你好|嗨)[!.?。！]*$/i.test(query)
        if (isGreeting && !opts.bypassGreetingShortCircuit) {
          return {
            agentId,
            query,
            hits: [],
            total: 0,
            timedOut: false,
            shortCircuitedGreeting: true,
            elapsedMs: 1,
          }
        }

        const queryLower = query.toLowerCase()
        const tokens = queryLower.split(/\s+/).filter(Boolean)
        const scopeFilter = opts.scope ?? 'all'
        const pool: ApsisMemoryBrowserItemLike[] =
          scopeFilter === 'shared'
            ? [...sharedItems]
            : scopeFilter === 'agent'
              ? [...agent.items]
              : [...agent.items, ...(opts.includeShared !== false ? sharedItems : [])]

        const hits: ApsisMemorySearchHitLike[] = []
        for (const item of pool) {
          if (!opts.includeInvalidated && item.invalidAt) continue
          const haystack = `${item.text} ${item.category} ${item.itemId}`.toLowerCase()
          const exactMatch = haystack.includes(queryLower)
          const matchedTokens = tokens.filter(tok => haystack.includes(tok))
          if (!exactMatch && matchedTokens.length === 0) continue
          const score = Math.min(
            1,
            (exactMatch ? 0.88 : 0.45 + 0.4 * (matchedTokens.length / Math.max(1, tokens.length))) +
              (item.pinned ? 0.08 : 0),
          )
          const owningPool = item.scope === 'shared' ? sharedItems : agent.items
          hits.push({
            ...stampMockFileSha256(item, owningPool),
            textPreview: item.text.slice(0, 160),
            score: Number(score.toFixed(2)),
            channel: exactMatch ? 'hybrid' : 'fts',
          })
        }

        hits.sort((a, b) => b.score - a.score)
        const sliced = hits.slice(0, limit)
        return {
          agentId,
          query,
          hits: sliced,
          total: hits.length,
          timedOut: false,
          shortCircuitedGreeting: false,
          elapsedMs: 18,
        }
      },

      async rememberItem(opts: ApsisRememberActionOptionsLike): Promise<ApsisRememberItemResultLike> {
        assertMemoryWriteAllowed()
        const rawText = opts.text.trim()
        if (!rawText) {
          return { saved: false, rejectedReason: 'empty', hint: 'Memory text cannot be empty.' }
        }
        const { text: cleanText, redacted } = scrubMockSecrets(rawText)
        if (!cleanText.replace(/\[REDACTED\]/g, '').trim()) {
          return {
            saved: false,
            redactedSecrets: redacted,
            rejectedReason: 'secret_only',
            hint: 'Memory cannot consist solely of redacted secrets.',
          }
        }

        const category = opts.category ?? 'facts_and_prefs'
        const isShared = category === 'shared_facts'
        const targetAgent = isShared ? null : ensureAgent(opts.agentId)
        const targetList = isShared ? sharedItems : targetAgent!.items
        const tombstones = isShared ? sharedTombstones : targetAgent!.tombstones

        // Check tombstone fingerprint overlap
        const inputTokens = new Set(tokenizeForMockFingerprint(cleanText))
        for (const tmb of tombstones) {
          if (
            tmb.tokenFingerprint.length > 0 &&
            tmb.tokenFingerprint.every(tok => inputTokens.has(tok))
          ) {
            return {
              saved: false,
              rejectedReason: 'blocked_by_tombstone',
              hint: `Matched forgotten tombstone ${tmb.tombstoneId}.`,
            }
          }
        }

        // Deduplicate exact active text
        const existing = targetList.find(
          item => !item.invalidAt && item.text.trim().toLowerCase() === cleanText.toLowerCase(),
        )
        if (existing) {
          return {
            saved: true,
            itemId: existing.itemId,
            category,
            fileRelPath: existing.fileRelPath,
            deduplicated: true,
            ...(redacted > 0 ? { redactedSecrets: redacted } : {}),
          }
        }

        idSeq += 1
        const itemId = `m_${String(idSeq).padStart(10, '0')}`
        const mtimeMs = nowMs + idSeq * 1000
        const fileRelPath = isShared
          ? 'shared/facts.md'
          : `agents/${targetAgent!.profile.agentId}/items/${category}.md`

        const nextItem: ApsisMemoryBrowserItemLike = {
          itemId,
          text: cleanText,
          category,
          scope: isShared ? 'shared' : 'agent',
          agentId: isShared ? 'shared' : targetAgent!.profile.agentId,
          fileRelPath,
          since: formatIsoDate(mtimeMs),
          updatedAt: mtimeMs,
          ...(opts.supersedesItemId ? { supersedes: opts.supersedesItemId } : {}),
          archived: false,
          pinned: Boolean(opts.pinned),
          src: ['manual'],
          proofCount: 1,
          sourceKind: 'manual',
          fileMtimeMs: mtimeMs,
        }
        targetList.unshift(nextItem)
        diagnosticTraces.unshift({
          ts: new Date(mtimeMs).toISOString(),
          kind: 'governance',
          agentId: nextItem.agentId,
          action: 'remember_item',
          outcome: `saved:${itemId}`,
          elapsedMs: 9,
        })
        emitState()
        return {
          saved: true,
          itemId,
          category,
          src: 'manual',
          fileRelPath,
          ...(opts.supersedesItemId ? { supersededItemId: opts.supersedesItemId } : {}),
          ...(redacted > 0 ? { redactedSecrets: redacted } : {}),
        }
      },

      async updateItem(opts: ApsisUpdateMemoryItemOptionsLike): Promise<ApsisUpdateMemoryItemResultLike> {
        assertMemoryWriteAllowed()
        const isShared = opts.scope === 'shared'
        const targetAgent = isShared ? null : ensureAgent(opts.agentId)
        const list = isShared ? sharedItems : targetAgent!.items
        const idx = list.findIndex(item => item.itemId === opts.itemId)
        if (idx < 0) {
          throw createCodedError(`Memory item "${opts.itemId}" not found.`, 'APSIS_MEMORY_NOT_FOUND', 404)
        }
        const current = list[idx]!
        const currentFileSha256 = computeMockFileSha256(current.fileRelPath, list)
        if (
          opts.expectedFileSha256 !== undefined &&
          opts.expectedFileSha256 !== currentFileSha256
        ) {
          throw createCodedError(
            `CAS conflict updating "${opts.itemId}": file content hash changed externally.`,
            'APSIS_MEMORY_CAS_CONFLICT',
            409,
          )
        }
        if (
          opts.expectedFileMtimeMs !== undefined &&
          Math.abs(opts.expectedFileMtimeMs - current.fileMtimeMs) > 0
        ) {
          throw createCodedError(
            `CAS conflict updating "${opts.itemId}": file mtime changed externally.`,
            'APSIS_MEMORY_CAS_CONFLICT',
            409,
          )
        }

        const trimmed = opts.text.trim()
        if (!trimmed) {
          throw createCodedError('Memory text cannot be empty.', 'APSIS_MEMORY_BAD_REQUEST', 400)
        }
        const { text: cleanText, redacted } = scrubMockSecrets(trimmed)
        if (!cleanText.replace(/\[REDACTED\]/g, '').trim()) {
          throw createCodedError('Memory text cannot contain only secrets.', 'APSIS_MEMORY_BAD_REQUEST', 400)
        }

        idSeq += 1
        const nextMtime = nowMs + idSeq * 1000
        const updated: ApsisMemoryBrowserItemLike = {
          ...current,
          text: cleanText,
          updatedAt: nextMtime,
          fileMtimeMs: nextMtime,
          pinned: opts.pinned !== undefined ? opts.pinned : current.pinned,
        }
        list[idx] = updated
        const stamped = stampMockFileSha256(updated, list)
        list[idx] = stamped
        emitState()
        return {
          item: stamped,
          ...(redacted > 0 ? { redactedSecrets: redacted } : {}),
        }
      },

      async forgetItem(itemId, opts): Promise<ApsisForgetItemResultLike> {
        const targetAgentId = opts?.agentId?.trim()
        const explicitScope = opts?.scope
        let removed: ApsisMemoryBrowserItemLike | undefined
        let targetScope: 'agent' | 'shared' = explicitScope === 'shared' ? 'shared' : 'agent'
        let owningAgentId =
          explicitScope === 'shared' ? 'shared' : targetAgentId || defaultAgentId

        if (explicitScope === 'shared') {
          const sharedIdx = sharedItems.findIndex(i => i.itemId === itemId)
          if (sharedIdx >= 0) {
            removed = sharedItems.splice(sharedIdx, 1)[0]
            targetScope = 'shared'
            owningAgentId = 'shared'
          }
        } else if (explicitScope === 'agent') {
          if (targetAgentId && targetAgentId !== 'shared' && agents.has(targetAgentId)) {
            const ag = agents.get(targetAgentId)!
            const idx = ag.items.findIndex(i => i.itemId === itemId)
            if (idx >= 0) {
              removed = ag.items.splice(idx, 1)[0]
              owningAgentId = ag.profile.agentId
            }
          } else if (!targetAgentId) {
            for (const ag of agents.values()) {
              const idx = ag.items.findIndex(i => i.itemId === itemId)
              if (idx >= 0) {
                removed = ag.items.splice(idx, 1)[0]
                owningAgentId = ag.profile.agentId
                break
              }
            }
          }
        } else {
          if (targetAgentId && targetAgentId !== 'shared' && agents.has(targetAgentId)) {
            const ag = agents.get(targetAgentId)!
            const idx = ag.items.findIndex(i => i.itemId === itemId)
            if (idx >= 0) {
              removed = ag.items.splice(idx, 1)[0]
              owningAgentId = ag.profile.agentId
            }
          }

          if (!removed) {
            const sharedIdx = sharedItems.findIndex(i => i.itemId === itemId)
            if (sharedIdx >= 0) {
              removed = sharedItems.splice(sharedIdx, 1)[0]
              targetScope = 'shared'
              owningAgentId = 'shared'
            }
          }

          if (!removed) {
            for (const ag of agents.values()) {
              const idx = ag.items.findIndex(i => i.itemId === itemId)
              if (idx >= 0) {
                removed = ag.items.splice(idx, 1)[0]
                owningAgentId = ag.profile.agentId
                break
              }
            }
          }
        }

        if (!removed) {
          return {
            found: false,
            itemId,
            agentId: owningAgentId,
            refreshedDerivedPages: [],
          }
        }

        idSeq += 1
        const tombstoneId = `tmb_${String(idSeq)}`
        const tombstone: ApsisMemoryTombstoneEntryLike = {
          tombstoneId,
          itemId: removed.itemId,
          srcAnchors: [...removed.src],
          tokenFingerprint: tokenizeForMockFingerprint(removed.text),
          createdAt: new Date(nowMs + idSeq * 1000).toISOString(),
          ...(opts?.reason?.trim() ? { reason: opts.reason.trim() } : {}),
          scope: targetScope,
        }
        if (targetScope === 'shared') {
          sharedTombstones.unshift(tombstone)
        } else {
          agents.get(owningAgentId)?.tombstones.unshift(tombstone)
        }
        diagnosticTraces.unshift({
          ts: tombstone.createdAt,
          kind: 'governance',
          agentId: owningAgentId,
          action: 'forget_item',
          outcome: `tombstone:${tombstoneId}`,
          elapsedMs: 11,
        })
        emitState()
        return {
          found: true,
          itemId,
          agentId: owningAgentId,
          tombstoneId,
          removedFromRelPath: removed.fileRelPath,
          refreshedDerivedPages:
            targetScope === 'shared' ? ['shared/facts.md'] : [`agents/${owningAgentId}/CORE.md`],
        }
      },

      async listFiles(agentId): Promise<ApsisListMemoryFilesResultLike> {
        const agent = ensureAgent(agentId)
        const fileMap = buildAgentFileMap(agent)
        const files: ApsisMemoryFileEntryLike[] = []
        for (const [relPath, info] of fileMap.entries()) {
          files.push({
            relPath,
            kind: info.kind,
            exists: true,
            sizeBytes: info.content.length,
            mtimeMs: nowMs - 600_000,
          })
        }
        return {
          agentId: agent.profile.agentId,
          files,
        }
      },

      async readFile(relPath, agentId): Promise<ApsisMemoryFileReadResultLike> {
        const agent = ensureAgent(agentId)
        const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/u, '')
        const fileMap = buildAgentFileMap(agent)
        const entry = fileMap.get(normalized)
        if (!entry) {
          throw createCodedError(`Memory file "${relPath}" not found.`, 'APSIS_MEMORY_NOT_FOUND', 404)
        }
        return {
          relPath: normalized,
          content: entry.content,
          sizeBytes: entry.content.length,
          mtimeMs: nowMs - 600_000,
          truncated: false,
        }
      },

      async listTombstones(opts: ApsisListTombstonesOptionsLike = {}): Promise<ApsisListTombstonesResultLike> {
        const scope = opts.scope === 'shared' ? 'shared' : 'agent'
        const agentId = opts.agentId?.trim() || defaultAgentId
        const source = scope === 'shared' ? sharedTombstones : ensureAgent(agentId).tombstones
        const limit = Math.max(1, Math.min(500, opts.limit ?? 100))
        const entries = source.slice(0, limit)
        return {
          agentId: scope === 'shared' ? 'shared' : agentId,
          scope,
          entries,
          total: source.length,
        }
      },

      async listGrowthProposals(
        opts?: string | ApsisListGrowthProposalsOptionsLike,
      ): Promise<readonly ApsisGrowthProposalSummaryLike[]> {
        const normalized = typeof opts === 'string' ? { agentId: opts } : (opts ?? {})
        const agent = ensureAgent(normalized.agentId)
        const status = normalized.status ?? 'all'
        return agent.proposals.filter(
          p =>
            !(p.direction === 'user_to_agent' && p.status === 'pending') &&
            (status === 'all' || p.status === status),
        )
      },

      async reviewGrowthProposal(proposalId, opts) {
        assertMemoryWriteAllowed()
        const agent = ensureAgent(opts.agentId)
        const idx = agent.proposals.findIndex(p => p.id === proposalId)
        if (idx < 0) {
          throw createCodedError(`Growth proposal "${proposalId}" not found.`, 'APSIS_MEMORY_NOT_FOUND', 404)
        }
        const current = agent.proposals[idx]!
        if (current.direction === 'user_to_agent') {
          throw createCodedError(
            `Legacy user_to_agent growth proposal "${proposalId}" is read-only.`,
            'APSIS_MEMORY_BAD_REQUEST',
            400,
          )
        }
        idSeq += 1
        const ts = new Date(nowMs + idSeq * 1000).toISOString()

        if (opts.decision === 'reject') {
          const updated: ApsisGrowthProposalSummaryLike = {
            ...current,
            status: 'rejected',
            updatedAt: ts,
            userApproved: false,
            ...(opts.feedback?.trim() ? { agentFeedback: opts.feedback.trim() } : {}),
          }
          agent.proposals[idx] = updated
          emitState()
          return { proposal: updated, applied: false }
        }

        const backupVersionId = `gv-${String(idSeq)}`
        agent.growthBackups.unshift({
          versionId: backupVersionId,
          proposalId,
          targetRelPath: opts.targetRelPath?.trim() || current.targetRelPath || 'SOUL.md',
          createdAt: ts,
          backupFilePath: `agents/${agent.profile.agentId}/.persona-backups/${backupVersionId}.md`,
          content: agent.personaContent,
        })
        if (current.proposedContent) {
          agent.personaContent = `${agent.personaContent.trimEnd()}\n${current.proposedContent}\n`
          const prevStatus = normalizePersonaStatus(agent.profile.personaStatus, agent.profile.personaSource)
          agent.profile = {
            ...agent.profile,
            personaStatus: {
              ...prevStatus,
              charCount: agent.personaContent.length,
              lastSyncedAt: ts,
            },
            updatedAt: ts,
          }
        }
        const updated: ApsisGrowthProposalSummaryLike = {
          ...current,
          status: 'accepted',
          updatedAt: ts,
          userApproved: true,
          agentApproved: current.agentApproved ?? true,
          backupVersionId,
          ...(opts.feedback?.trim() ? { agentFeedback: opts.feedback.trim() } : {}),
        }
        agent.proposals[idx] = updated
        emitState()
        return { proposal: updated, applied: true }
      },

      async listGrowthPersonaVersions(agentId): Promise<readonly ApsisPersonaVersionBackupSummaryLike[]> {
        const agent = ensureAgent(agentId)
        return agent.growthBackups.map(({ content: _c, ...summary }) => summary)
      },

      async rollbackGrowthPersonaVersion(versionId, agentId): Promise<ApsisPersonaVersionBackupSummaryLike> {
        const agent = ensureAgent(agentId)
        const found = agent.growthBackups.find(b => b.versionId === versionId)
        if (!found) {
          throw createCodedError(`Growth backup "${versionId}" not found.`, 'APSIS_MEMORY_NOT_FOUND', 404)
        }
        agent.personaContent = found.content
        const prevStatus = normalizePersonaStatus(agent.profile.personaStatus, agent.profile.personaSource)
        agent.profile = {
          ...agent.profile,
          personaStatus: {
            ...prevStatus,
            charCount: agent.personaContent.length,
            lastSyncedAt: new Date(nowMs + (++idSeq) * 1000).toISOString(),
          },
        }
        emitState()
        const { content: _c, ...summary } = found
        return summary
      },

      async runDreaming(agentId): Promise<unknown> {
        assertMemoryWriteAllowed()
        const agent = ensureAgent(agentId)
        agent.dreaming = {
          ...agent.dreaming,
          state: 'running',
          progress: { done: 1, total: 3, phase: 'extract' },
        }
        emitState()

        const delayMs = options.dreamingStepDelayMs ?? 0
        if (delayMs > 0) {
          await new Promise<void>(resolve => {
            setTimeout(resolve, delayMs)
          })
        }
        if (disposed) return { completed: false }

        idSeq += 1
        const finishedAt = nowMs + idSeq * 1000
        const nextProcessed = (agent.dreaming.processedSessions ?? 0) + 1
        agent.dreaming = {
          state: 'idle',
          lastCompletedAt: finishedAt,
          processedSessions: nextProcessed,
        }
        diagnosticTraces.unshift({
          ts: new Date(finishedAt).toISOString(),
          kind: 'dreaming',
          agentId: agent.profile.agentId,
          action: 'run_dreaming',
          outcome: `completed:${String(nextProcessed)}_sessions`,
          elapsedMs: 640,
        })
        emitState()
        return { agentId: agent.profile.agentId, processedSessions: nextProcessed }
      },

      async previewHistoricalSessions(
        opts?: string | ApsisPreviewHistoricalSessionsOptionsLike,
      ): Promise<ApsisHistoricalSessionsPreviewLike> {
        const normalized = typeof opts === 'string' ? { agentId: opts } : (opts ?? {})
        const agent = ensureAgent(normalized.agentId)
        const limit = Math.max(1, Math.min(100, normalized.limit ?? 30))
        let offset = 0
        if (normalized.cursor !== undefined && normalized.cursor !== '') {
          const parsed = Number.parseInt(normalized.cursor, 10)
          if (!Number.isFinite(parsed) || parsed < 0 || String(parsed) !== normalized.cursor.trim()) {
            throw createCodedError('Invalid historical session cursor.', 'APSIS_MEMORY_BAD_REQUEST', 400)
          }
          offset = parsed
        }
        const all = agent.historicalSessions
        const items = all.slice(offset, offset + limit)
        const nextOffset = offset + items.length
        const hasMore = nextOffset < all.length
        return {
          agentId: agent.profile.agentId,
          sessionIds: items.map(item => item.sessionId),
          sessionCount: all.length,
          totalTurns: all.reduce((sum, item) => sum + item.turnCount, 0),
          estimatedInputTokens: all.reduce((sum, item) => sum + item.estimatedInputTokens, 0),
          items,
          nextCursor: hasMore ? String(nextOffset) : null,
          hasMore,
        }
      },

      async consolidateHistoricalSessions(opts): Promise<unknown> {
        assertMemoryWriteAllowed()
        const agent = ensureAgent(opts?.agentId)
        const selectedSet = new Set(opts?.sessionIds ?? [])
        const targets =
          selectedSet.size > 0
            ? agent.historicalSessions.filter(s => selectedSet.has(s.sessionId))
            : agent.historicalSessions.slice(0, opts?.maxSessions ?? 5)

        const targetIds = new Set(targets.map(s => s.sessionId))
        agent.historicalSessions = agent.historicalSessions.filter(s => !targetIds.has(s.sessionId))

        idSeq += 1
        const ts = nowMs + idSeq * 1000
        if (targets.length > 0) {
          agent.dreaming = {
            state: 'idle',
            lastCompletedAt: ts,
            processedSessions: (agent.dreaming.processedSessions ?? 0) + targets.length,
          }
          diagnosticTraces.unshift({
            ts: new Date(ts).toISOString(),
            kind: 'dreaming',
            agentId: agent.profile.agentId,
            action: 'consolidate_historical_sessions',
            outcome: `consolidated:${String(targets.length)}`,
            elapsedMs: 920,
          })
          emitState()
        }
        return {
          agentId: agent.profile.agentId,
          consolidatedSessionIds: targets.map(s => s.sessionId),
          consolidatedCount: targets.length,
        }
      },

      async readDiagnosticTraces(
        opts: ApsisReadDiagnosticTracesOptionsLike = {},
      ): Promise<readonly ApsisMemoryTraceEntryLike[]> {
        const limit = Math.max(1, Math.min(200, opts.limit ?? 60))
        return diagnosticTraces
          .filter(entry => {
            if (opts.agentId && entry.agentId !== opts.agentId) return false
            if (opts.sessionId && entry.sessionId !== opts.sessionId) return false
            if (opts.kind && entry.kind !== opts.kind) return false
            return true
          })
          .slice(0, limit)
      },

      async exportBundle(
        opts: ApsisExportMemoryBundleInputLike,
      ): Promise<ApsisExportMemoryBundleResultLike> {
        const dir = typeof opts.destinationDir === 'string' ? opts.destinationDir.trim() : ''
        if (!dir) {
          throw createCodedError(
            'Export destination directory is required.',
            'APSIS_PATH_INVALID',
            400,
          )
        }
        const agent = ensureAgent(opts.agentId)
        const key = normalizeMockBundleKey(dir)
        const existing = exportedBundles.get(key)
        if (existing && opts.overwrite !== true) {
          throw createCodedError(
            `Export destination "${dir}" is not empty. Pass overwrite: true to overwrite.`,
            'APSIS_MEMORY_EXPORT_TARGET_NOT_EMPTY',
            409,
          )
        }
        const fileMap = buildAgentFileMap(agent)
        const exportedFiles = [...fileMap.entries()]
          .filter(([, info]) => info.kind !== 'conflict')
          .map(([relPath]) => relPath)
          .sort()
        const mergedSlugs = existing
          ? [...new Set([...existing.agentSlugs, agent.profile.agentId])]
          : [agent.profile.agentId]
        exportedBundles.set(key, {
          agentSlugs: mergedSlugs,
          files: exportedFiles,
          hasShared: exportedFiles.some(f => f.startsWith('shared/')),
        })
        return {
          exportedFiles,
          destinationDir: dir,
        }
      },

      async importBundle(
        opts: ApsisImportMemoryBundleInputLike,
      ): Promise<ApsisImportMemoryBundleResultLike> {
        assertMemoryWriteAllowed()
        const dir = typeof opts.sourceBundleDir === 'string' ? opts.sourceBundleDir.trim() : ''
        if (!dir) {
          throw createCodedError(
            'Source bundle directory is required.',
            'APSIS_PATH_INVALID',
            400,
          )
        }
        const target = ensureAgent(opts.agentId)
        const sourceAgentId = opts.sourceAgentId?.trim() || ''
        const key = normalizeMockBundleKey(dir)
        const saved = exportedBundles.get(key)

        if (!sourceAgentId) {
          if (key.includes('ambiguous')) {
            const availableSlugs =
              target.profile.agentId === 'default' ? ['nova', 'atlas'] : ['default', 'nova']
            const err = createCodedError(
              `Bundle does not contain "agents/${target.profile.agentId}" and holds multiple agents (${availableSlugs.join(', ')}). Specify sourceAgentId explicitly.`,
              'APSIS_MEMORY_AMBIGUOUS_BUNDLE_AGENT',
              400,
            ) as Error & { availableSlugs?: readonly string[] }
            err.availableSlugs = availableSlugs
            throw err
          }
          if (
            saved &&
            saved.agentSlugs.length > 1 &&
            !saved.agentSlugs.includes(target.profile.agentId)
          ) {
            const err = createCodedError(
              `Bundle does not contain "agents/${target.profile.agentId}" and holds multiple agents (${saved.agentSlugs.join(', ')}). Specify sourceAgentId explicitly.`,
              'APSIS_MEMORY_AMBIGUOUS_BUNDLE_AGENT',
              400,
            ) as Error & { availableSlugs?: readonly string[] }
            err.availableSlugs = [...saved.agentSlugs]
            throw err
          }
        }

        const modeUsed: 'merge' | 'replace' = opts.mode === 'replace' ? 'replace' : 'merge'
        idSeq += 1
        const ts = nowMs + idSeq * 1000
        const snapshotDir =
          modeUsed === 'replace'
            ? `~/.apsis/memory/.snapshots/pre-import-${target.profile.agentId}-${String(idSeq)}`
            : null
        const importedFiles = [
          `agents/${target.profile.agentId}/CORE.md`,
          `agents/${target.profile.agentId}/items/facts_and_prefs.md`,
          ...(opts.includeShared ? ['shared/facts.md'] : []),
        ]
        diagnosticTraces.unshift({
          ts: new Date(ts).toISOString(),
          kind: 'governance',
          agentId: target.profile.agentId,
          action: 'import_bundle',
          outcome: `${modeUsed}:${String(importedFiles.length)}_files`,
          elapsedMs: 36,
        })
        emitState()
        return {
          importedFiles,
          snapshotDir,
          modeUsed,
        }
      },

      async clearLastError(): Promise<{ readonly cleared: boolean }> {
        const hadError = lastMemoryError !== null
        lastMemoryError = null
        emitState()
        return { cleared: hadError }
      },
    },

    profiles: {
      async listProfiles(): Promise<readonly ApsisAgentProfileSummaryLike[]> {
        return [...agents.values()].map(entry => entry.profile)
      },

      async getProfile(agentId, opts): Promise<ApsisGetAgentProfileResultLike> {
        const agent = ensureAgent(agentId)
        return {
          profile: agent.profile,
          ...(opts?.includePersonaContent ? { personaContent: agent.personaContent } : {}),
        }
      },

      async createProfile(input: ApsisCreateAgentProfileInputLike): Promise<ApsisAgentProfileSummaryLike> {
        const displayName = input.displayName.trim()
        if (!displayName) {
          throw createCodedError('displayName is required.', 'APSIS_AGENT_BAD_REQUEST', 400)
        }
        const rawSlug = typeof input.agentId === 'string' ? input.agentId.trim() : ''
        let slug = rawSlug
        if (!slug) {
          const stem = displayName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 32)
          if (stem && isValidAgentSlug(stem) && stem !== 'default' && stem !== 'shared' && !agents.has(stem)) {
            slug = stem
          } else {
            const prefix = stem && isValidAgentSlug(stem) && stem !== 'default' && stem !== 'shared' ? stem : 'agent'
            let n = idSeq + 1
            while (agents.has(`${prefix}-${String(n)}`)) n += 1
            slug = `${prefix}-${String(n)}`
          }
        }
        if (!isValidAgentSlug(slug)) {
          throw createCodedError(`Invalid agentId "${String(input.agentId)}".`, 'APSIS_AGENT_BAD_REQUEST', 400)
        }
        if (agents.has(slug)) {
          throw createCodedError(`Agent "${slug}" already exists.`, 'APSIS_AGENT_CONFLICT', 409)
        }

        idSeq += 1
        const ts = new Date(nowMs + idSeq * 1000).toISOString()
        const accentColor =
          (input.accentColor ? normalizeHexColor(input.accentColor) : null) ??
          DEFAULT_AGENT_ACCENT_HEX
        const homeGreeting =
          typeof input.homeGreeting === 'string' && input.homeGreeting.trim()
            ? input.homeGreeting.replace(/\s*[\r\n]+\s*/g, ' ').trim().slice(0, 160)
            : undefined
        const defaultWorkspace =
          typeof input.defaultWorkspace === 'string' && input.defaultWorkspace.trim()
            ? input.defaultWorkspace.trim()
            : undefined
        const personaSource =
          input.personaSource ?? { kind: 'managed' as const, relPath: `agents/${slug}/SOUL.md` }
        const content =
          personaSource.kind === 'external'
            ? `# External Persona (${personaSource.filePath})\n`
            : (input.initialPersonaContent ?? '')
        const warning =
          personaSource.kind === 'external'
            ? buildAgentsMdOverlapWarning(personaSource.filePath, defaultWorkspace)
            : undefined

        const personaStatus: ApsisPersonaStatusLike = {
          state: content.trim().length > 0 ? 'ready' : 'empty',
          targetFilePath:
            personaSource.kind === 'external' ? personaSource.filePath : personaSource.relPath,
          charCount: content.length,
          lastSyncedAt: ts,
          ...(warning ? { warning } : {}),
        }

        const profile: ApsisAgentProfileSummaryLike = {
          agentId: slug,
          displayName,
          ...(input.avatar?.trim() ? { avatar: input.avatar.trim() } : {}),
          accentColor,
          bio: input.bio?.trim() ?? '',
          ...(homeGreeting ? { homeGreeting } : {}),
          defaultMode: input.defaultMode ?? 'task',
          ...(defaultWorkspace ? { defaultWorkspace } : {}),
          personaSource,
          personaStatus,
          ...(input.primaryModel ? { primaryModel: input.primaryModel } : {}),
          ...(input.skillFilter ? { skillFilter: input.skillFilter } : {}),
          createdAt: ts,
          updatedAt: ts,
        }

        agents.set(slug, {
          profile,
          personaContent: content,
          managedVersions: [],
          items: [],
          tombstones: [],
          proposals: [],
          growthBackups: [],
          dreaming: { state: 'idle' },
          historicalSessions: [],
          handoffSummary: `# Session Handoff — ${slug}\n`,
          cognitionNote: `# Cognition Notes — ${slug}\n`,
          journalEntry: `# Journal — ${slug}\n`,
          duplicateItemIds: [],
        })
        emitState()
        return profile
      },

      async updateProfile(
        agentId: string,
        patch: ApsisUpdateAgentProfileInputLike,
      ): Promise<ApsisAgentProfileSummaryLike> {
        const agent = ensureAgent(agentId)
        idSeq += 1
        const ts = new Date(nowMs + idSeq * 1000).toISOString()
        const cur = agent.profile

        const nextDisplayName =
          patch.displayName !== undefined ? patch.displayName.trim() || cur.displayName : cur.displayName
        const nextAccent =
          patch.accentColor !== undefined
            ? (normalizeHexColor(patch.accentColor) ?? cur.accentColor)
            : cur.accentColor
        const nextAvatar =
          patch.avatar === null
            ? undefined
            : patch.avatar !== undefined
              ? patch.avatar.trim() || undefined
              : cur.avatar
        const nextHomeGreeting =
          patch.homeGreeting === null
            ? undefined
            : patch.homeGreeting !== undefined
              ? patch.homeGreeting.replace(/\s*[\r\n]+\s*/g, ' ').trim().slice(0, 160) || undefined
              : cur.homeGreeting
        const nextWorkspace =
          patch.defaultWorkspace === null
            ? undefined
            : patch.defaultWorkspace !== undefined
              ? patch.defaultWorkspace.trim() || undefined
              : cur.defaultWorkspace
        const nextPrimaryModel =
          patch.primaryModel === null
            ? undefined
            : patch.primaryModel !== undefined
              ? patch.primaryModel
              : cur.primaryModel
        const nextSkillFilter =
          patch.skillFilter === null
            ? undefined
            : patch.skillFilter !== undefined
              ? patch.skillFilter
              : cur.skillFilter
        const nextSource = patch.personaSource ?? cur.personaSource

        const prevStatus = normalizePersonaStatus(cur.personaStatus, nextSource)
        const nextWarning =
          nextSource?.kind === 'external' && nextSource.filePath
            ? buildAgentsMdOverlapWarning(nextSource.filePath, nextWorkspace)
            : undefined
        const nextPersonaStatus: ApsisPersonaStatusLike = {
          state: prevStatus.state,
          targetFilePath: prevStatus.targetFilePath,
          charCount: prevStatus.charCount,
          ...(prevStatus.lastSyncedAt ? { lastSyncedAt: prevStatus.lastSyncedAt } : {}),
          ...(nextWarning ? { warning: nextWarning } : {}),
        }

        const updated: ApsisAgentProfileSummaryLike = {
          ...cur,
          displayName: nextDisplayName,
          ...(nextAccent ? { accentColor: nextAccent } : {}),
          bio: patch.bio !== undefined ? patch.bio : cur.bio,
          defaultMode: patch.defaultMode ?? cur.defaultMode,
          ...(nextSource ? { personaSource: nextSource } : {}),
          personaStatus: nextPersonaStatus,
          updatedAt: ts,
        }
        // Apply explicit clearable optional fields cleanly without leftover keys.
        const mutable: Record<string, unknown> = { ...updated }
        if (nextAvatar !== undefined) mutable.avatar = nextAvatar
        else delete mutable.avatar
        if (nextHomeGreeting !== undefined) mutable.homeGreeting = nextHomeGreeting
        else delete mutable.homeGreeting
        if (nextWorkspace !== undefined) mutable.defaultWorkspace = nextWorkspace
        else delete mutable.defaultWorkspace
        if (nextPrimaryModel !== undefined) mutable.primaryModel = nextPrimaryModel
        else delete mutable.primaryModel
        if (nextSkillFilter !== undefined) mutable.skillFilter = nextSkillFilter
        else delete mutable.skillFilter

        agent.profile = mutable as unknown as ApsisAgentProfileSummaryLike
        emitState()
        return agent.profile
      },

      async deleteProfile(agentId: string, options?: ApsisDeleteAgentProfileOptionsLike) {
        const key = agentId.trim()
        if (key === defaultAgentId) {
          throw createCodedError('The default agent profile cannot be deleted.', 'APSIS_AGENT_CONFLICT', 409)
        }
        const existing = agents.get(key)
        if (!existing) {
          throw createCodedError(`Agent profile "${key}" not found.`, 'APSIS_AGENT_NOT_FOUND', 404)
        }
        const purgeMemory = options?.purgeMemory === true
        agents.delete(key)
        if (purgeMemory) {
          orphanAgentsMap.delete(key)
        } else {
          const activeCount = existing.items.filter(item => !item.invalidAt).length
          const invalidatedCount = existing.items.length - activeCount
          orphanAgentsMap.set(key, {
            savedRecord: existing,
            summary: {
              agentId: key,
              displayName: existing.profile.displayName,
              ...(existing.profile.accentColor ? { accentColor: existing.profile.accentColor } : {}),
              ...(existing.profile.bio ? { bio: existing.profile.bio } : {}),
              hasArchivedProfile: true,
              hasManagedSoul: existing.personaContent.trim().length > 0,
              archivedAt: new Date(nowMs + (++idSeq) * 1000).toISOString(),
              hasMemoryDir: true,
              hasSqliteIndex: true,
              activeItemCount: activeCount,
              invalidatedItemCount: invalidatedCount,
              journalCount: 0,
              fileCount: Math.max(1, existing.items.length),
              totalBytes: existing.personaContent.length + existing.items.length * 128,
              lastUpdatedAt: nowMs + idSeq * 1000,
            },
          })
        }
        if (activeAgentId === key) {
          activeAgentId = defaultAgentId
        }
        emitState()
        return {
          deletedAgentId: key,
          activeAgentId,
          memoryPurged: purgeMemory,
          agentDirRemoved: purgeMemory,
        }
      },

      async listOrphanAgents() {
        return listMockOrphans()
      },

      async restoreOrphanAgent(agentId: string) {
        const key = agentId.trim()
        if (agents.has(key)) {
          throw createCodedError(`Agent profile "${key}" already exists.`, 'APSIS_AGENT_CONFLICT', 409)
        }
        const orphan = orphanAgentsMap.get(key)
        if (!orphan || !orphan.savedRecord) {
          throw createCodedError(`No idle memory found for "${key}".`, 'APSIS_AGENT_NOT_FOUND', 404)
        }
        orphanAgentsMap.delete(key)
        agents.set(key, orphan.savedRecord)
        emitState()
        return {
          profile: orphan.savedRecord.profile,
          restoredFromSnapshot: orphan.summary.hasArchivedProfile,
          preservedSoul: orphan.summary.hasManagedSoul,
        }
      },

      async purgeOrphanAgent(agentId: string) {
        const key = agentId.trim()
        if (key === defaultAgentId || agents.has(key)) {
          throw createCodedError(`Agent "${key}" cannot be purged as an orphan.`, 'APSIS_AGENT_CONFLICT', 409)
        }
        const existed = orphanAgentsMap.delete(key)
        emitState()
        return {
          agentId: key,
          memoryDirRemoved: existed,
          sqliteIndexRemoved: existed,
          agentDirRemoved: existed,
        }
      },

      async setActiveAgent(agentId: string) {
        ensureAgent(agentId)
        activeAgentId = agentId.trim()
        emitState()
        return { activeAgentId }
      },

      async uploadAvatar(input: ApsisUploadAgentAvatarInputLike): Promise<ApsisUploadAgentAvatarResultLike> {
        const agent = ensureAgent(input.agentId)
        if (
          input.mimeType !== 'image/png' &&
          input.mimeType !== 'image/jpeg' &&
          input.mimeType !== 'image/webp'
        ) {
          throw createCodedError('Unsupported avatar MIME type.', 'APSIS_AGENT_BAD_REQUEST', 400)
        }
        const bytes = estimateBase64DecodedBytes(input.dataBase64)
        if (bytes <= 0 || bytes > MAX_AVATAR_DECODED_BYTES) {
          throw createCodedError('Avatar payload exceeds 300 KiB limit.', 'APSIS_AGENT_PAYLOAD_TOO_LARGE', 413)
        }
        const avatar = `data:${input.mimeType};base64,${input.dataBase64.replace(/\s+/g, '')}`
        agent.profile = {
          ...agent.profile,
          avatar,
          updatedAt: new Date(nowMs + (++idSeq) * 1000).toISOString(),
        }
        emitState()
        return { avatar, profile: agent.profile }
      },

      async listUserPersonas() {
        return {
          activeUserPersonaId,
          userPersonas: [...userPersonas],
        }
      },

      async createUserPersona(
        input: ApsisCreateUserPersonaInputLike,
      ): Promise<ApsisUserPersonaRecordLike> {
        const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : ''
        if (!displayName || displayName.length > 80) {
          throw createCodedError(
            'User persona displayName must be 1–80 characters.',
            'APSIS_AGENT_BAD_REQUEST',
            400,
          )
        }
        const bio = typeof input.bio === 'string' ? input.bio.trim() : ''
        if (bio.length > 1000) {
          throw createCodedError(
            'User persona bio cannot exceed 1000 characters.',
            'APSIS_AGENT_BAD_REQUEST',
            400,
          )
        }
        let personaId: string
        if (typeof input.personaId === 'string' && input.personaId.trim()) {
          personaId = input.personaId.trim()
          if (!isValidAgentSlug(personaId)) {
            throw createCodedError(
              `Invalid user persona slug "${input.personaId}".`,
              'APSIS_AGENT_BAD_REQUEST',
              400,
            )
          }
          if (userPersonas.some(p => p.personaId === personaId)) {
            throw createCodedError(
              `User persona "${personaId}" already exists.`,
              'APSIS_AGENT_CONFLICT',
              409,
            )
          }
        } else {
          personaId = generateUniquePersonaSlug(displayName)
        }

        idSeq += 1
        const ts = new Date(nowMs + idSeq * 1000).toISOString()
        const trimmedAvatar =
          typeof input.avatar === 'string' && input.avatar.trim() ? input.avatar.trim() : undefined
        const created: ApsisUserPersonaRecordLike = {
          personaId,
          displayName,
          bio,
          ...(trimmedAvatar ? { avatar: trimmedAvatar } : {}),
          createdAt: ts,
          updatedAt: ts,
        }
        userPersonas.push(created)
        emitState()
        return created
      },

      async updateUserPersona(
        personaId: string,
        patch: ApsisUpdateUserPersonaInputLike,
      ): Promise<ApsisUserPersonaRecordLike> {
        const key = personaId.trim()
        const idx = userPersonas.findIndex(p => p.personaId === key)
        if (idx < 0) {
          throw createCodedError(`User persona "${key}" not found.`, 'APSIS_AGENT_NOT_FOUND', 404)
        }
        const cur = userPersonas[idx]!
        let nextName = cur.displayName
        if (patch.displayName !== undefined) {
          const trimmed = patch.displayName.trim()
          if (!trimmed || trimmed.length > 80) {
            throw createCodedError(
              'User persona displayName must be 1–80 characters.',
              'APSIS_AGENT_BAD_REQUEST',
              400,
            )
          }
          nextName = trimmed
        }
        let nextBio = cur.bio
        if (patch.bio !== undefined) {
          const trimmed = patch.bio.trim()
          if (trimmed.length > 1000) {
            throw createCodedError(
              'User persona bio cannot exceed 1000 characters.',
              'APSIS_AGENT_BAD_REQUEST',
              400,
            )
          }
          nextBio = trimmed
        }
        const nextAvatar =
          patch.avatar === null
            ? undefined
            : patch.avatar !== undefined
              ? patch.avatar.trim() || undefined
              : cur.avatar

        idSeq += 1
        const ts = new Date(nowMs + idSeq * 1000).toISOString()
        const updated: ApsisUserPersonaRecordLike = {
          personaId: cur.personaId,
          displayName: nextName,
          bio: nextBio,
          ...(nextAvatar ? { avatar: nextAvatar } : {}),
          ...(cur.createdAt ? { createdAt: cur.createdAt } : {}),
          updatedAt: ts,
        }
        userPersonas[idx] = updated
        emitState()
        return updated
      },

      async deleteUserPersona(personaId: string) {
        const key = personaId.trim()
        const idx = userPersonas.findIndex(p => p.personaId === key)
        if (idx < 0) {
          throw createCodedError(`User persona "${key}" not found.`, 'APSIS_AGENT_NOT_FOUND', 404)
        }
        userPersonas.splice(idx, 1)
        if (activeUserPersonaId === key) {
          activeUserPersonaId = null
        }
        emitState()
        return { deletedPersonaId: key, activeUserPersonaId }
      },

      async setActiveUserPersona(personaId: string | null) {
        if (personaId === null || personaId.trim() === '') {
          activeUserPersonaId = null
          emitState()
          return { activeUserPersonaId: null }
        }
        const key = personaId.trim()
        if (!userPersonas.some(p => p.personaId === key)) {
          throw createCodedError(`User persona "${key}" not found.`, 'APSIS_AGENT_NOT_FOUND', 404)
        }
        activeUserPersonaId = key
        emitState()
        return { activeUserPersonaId }
      },

      async uploadUserAvatar(
        input: ApsisUploadUserPersonaAvatarInputLike,
      ): Promise<ApsisUploadUserPersonaAvatarResultLike> {
        const key = input.personaId.trim()
        const idx = userPersonas.findIndex(p => p.personaId === key)
        if (idx < 0) {
          throw createCodedError(`User persona "${key}" not found.`, 'APSIS_AGENT_NOT_FOUND', 404)
        }
        if (
          input.mimeType !== 'image/png' &&
          input.mimeType !== 'image/jpeg' &&
          input.mimeType !== 'image/webp'
        ) {
          throw createCodedError('Unsupported avatar MIME type.', 'APSIS_AGENT_BAD_REQUEST', 400)
        }
        const bytes = estimateBase64DecodedBytes(input.dataBase64)
        if (bytes <= 0 || bytes > MAX_AVATAR_DECODED_BYTES) {
          throw createCodedError(
            'Avatar payload exceeds 300 KiB limit.',
            'APSIS_AGENT_PAYLOAD_TOO_LARGE',
            413,
          )
        }
        const avatar = `data:${input.mimeType};base64,${input.dataBase64.replace(/\s+/g, '')}`
        const updated: ApsisUserPersonaRecordLike = {
          ...userPersonas[idx]!,
          avatar,
          updatedAt: new Date(nowMs + (++idSeq) * 1000).toISOString(),
        }
        userPersonas[idx] = updated
        emitState()
        return { avatar, persona: updated }
      },

      async writeManagedPersona(agentId: string, content: string): Promise<ApsisPersonaReadResultLike> {
        const agent = ensureAgent(agentId)
        idSeq += 1
        const tsMs = nowMs + idSeq * 1000
        const tsIso = new Date(tsMs).toISOString()
        const relPath = `agents/${agent.profile.agentId}/SOUL.md`

        if (agent.personaContent !== content) {
          const snap: MockManagedPersonaVersionRecord = {
            summary: {
              versionId: `v-${String(Math.floor(tsMs / 1000))}-${String(idSeq)}`,
              agentId: agent.profile.agentId,
              createdAt: tsMs,
              reason: 'manual_edit',
              charCount: agent.personaContent.length,
              preview: previewText(agent.personaContent),
            },
            content: agent.personaContent,
          }
          agent.managedVersions.unshift(snap)
        }

        agent.personaContent = content
        const source = { kind: 'managed' as const, relPath }
        const status: ApsisPersonaStatusLike = {
          state: content.trim().length > 0 ? 'ready' : 'empty',
          targetFilePath: relPath,
          charCount: content.length,
          lastSyncedAt: tsIso,
        }
        agent.profile = {
          ...agent.profile,
          personaSource: source,
          personaStatus: status,
          updatedAt: tsIso,
        }
        emitState()
        return { agentId: agent.profile.agentId, content, source, status }
      },

      async linkExternalPersona(agentId: string, filePath: string): Promise<ApsisPersonaReadResultLike> {
        const agent = ensureAgent(agentId)
        const trimmed = filePath.trim()
        if (!trimmed || !/\.md$/i.test(trimmed)) {
          throw createCodedError(
            'External persona file path must point to a .md file.',
            'APSIS_AGENT_BAD_REQUEST',
            400,
          )
        }
        idSeq += 1
        const tsIso = new Date(nowMs + idSeq * 1000).toISOString()
        const source = { kind: 'external' as const, filePath: trimmed }
        const content =
          trimmed === atlasExternalPath
            ? atlasExternalContent
            : `# Linked External Persona\n\nLoaded from \`${trimmed}\`.\n`
        const warning = buildAgentsMdOverlapWarning(trimmed, agent.profile.defaultWorkspace)
        const status: ApsisPersonaStatusLike = {
          state: 'ready',
          targetFilePath: trimmed,
          charCount: content.length,
          lastSyncedAt: tsIso,
          ...(warning ? { warning } : {}),
        }
        agent.personaContent = content
        agent.profile = {
          ...agent.profile,
          personaSource: source,
          personaStatus: status,
          updatedAt: tsIso,
        }
        emitState()
        return { agentId: agent.profile.agentId, content, source, status }
      },

      async unlinkExternalPersona(
        agentId: string,
        copyCachedToManaged = false,
      ): Promise<ApsisPersonaReadResultLike> {
        const agent = ensureAgent(agentId)
        idSeq += 1
        const tsMs = nowMs + idSeq * 1000
        const tsIso = new Date(tsMs).toISOString()
        const relPath = `agents/${agent.profile.agentId}/SOUL.md`

        if (copyCachedToManaged) {
          agent.managedVersions.unshift({
            summary: {
              versionId: `v-${String(Math.floor(tsMs / 1000))}-u${String(idSeq)}`,
              agentId: agent.profile.agentId,
              createdAt: tsMs,
              reason: 'unlink_copy',
              charCount: agent.personaContent.length,
              preview: previewText(agent.personaContent),
            },
            content: agent.personaContent,
          })
        } else {
          agent.personaContent = ''
        }

        const source = { kind: 'managed' as const, relPath }
        const status: ApsisPersonaStatusLike = {
          state: agent.personaContent.trim().length > 0 ? 'ready' : 'empty',
          targetFilePath: relPath,
          charCount: agent.personaContent.length,
          lastSyncedAt: tsIso,
        }
        agent.profile = {
          ...agent.profile,
          personaSource: source,
          personaStatus: status,
          updatedAt: tsIso,
        }
        emitState()
        return { agentId: agent.profile.agentId, content: agent.personaContent, source, status }
      },

      async refreshExternalPersona(agentId: string): Promise<ApsisPersonaReadResultLike> {
        const agent = ensureAgent(agentId)
        const src = agent.profile.personaSource
        if (!src || src.kind !== 'external' || !src.filePath) {
          throw createCodedError('Profile is not linked to an external persona file.', 'APSIS_AGENT_BAD_REQUEST', 400)
        }
        idSeq += 1
        const tsIso = new Date(nowMs + idSeq * 1000).toISOString()
        const warning = buildAgentsMdOverlapWarning(src.filePath, agent.profile.defaultWorkspace)
        const status: ApsisPersonaStatusLike = {
          state: agent.personaContent.trim().length > 0 ? 'ready' : 'empty',
          targetFilePath: src.filePath,
          charCount: agent.personaContent.length,
          lastSyncedAt: tsIso,
          ...(warning ? { warning } : {}),
        }
        agent.profile = {
          ...agent.profile,
          personaStatus: status,
          updatedAt: tsIso,
        }
        emitState()
        return {
          agentId: agent.profile.agentId,
          content: agent.personaContent,
          source: src,
          status,
        }
      },

      async listPersonaVersions(agentId: string): Promise<readonly ApsisManagedPersonaVersionSummaryLike[]> {
        const agent = ensureAgent(agentId)
        return agent.managedVersions.map(v => v.summary)
      },

      async getPersonaVersion(
        agentId: string,
        versionId: string,
      ): Promise<ApsisManagedPersonaVersionDetailLike> {
        const agent = ensureAgent(agentId)
        const found = agent.managedVersions.find(v => v.summary.versionId === versionId)
        if (!found) {
          throw createCodedError(`Persona version "${versionId}" not found.`, 'APSIS_AGENT_NOT_FOUND', 404)
        }
        return { version: found.summary, content: found.content }
      },

      async rollbackPersonaVersion(
        agentId: string,
        versionId: string,
      ): Promise<ApsisRollbackManagedPersonaVersionResultLike> {
        const agent = ensureAgent(agentId)
        const found = agent.managedVersions.find(v => v.summary.versionId === versionId)
        if (!found) {
          throw createCodedError(`Persona version "${versionId}" not found.`, 'APSIS_AGENT_NOT_FOUND', 404)
        }
        idSeq += 1
        const tsMs = nowMs + idSeq * 1000
        const tsIso = new Date(tsMs).toISOString()
        const reason: ApsisManagedPersonaVersionReason = 'rollback_before'
        agent.managedVersions.unshift({
          summary: {
            versionId: `v-${String(Math.floor(tsMs / 1000))}-rb${String(idSeq)}`,
            agentId: agent.profile.agentId,
            createdAt: tsMs,
            reason,
            charCount: agent.personaContent.length,
            preview: previewText(agent.personaContent),
          },
          content: agent.personaContent,
        })

        agent.personaContent = found.content
        const relPath = `agents/${agent.profile.agentId}/SOUL.md`
        const source = { kind: 'managed' as const, relPath }
        const status: ApsisPersonaStatusLike = {
          state: found.content.trim().length > 0 ? 'ready' : 'empty',
          targetFilePath: relPath,
          charCount: found.content.length,
          lastSyncedAt: tsIso,
        }
        agent.profile = {
          ...agent.profile,
          personaSource: source,
          personaStatus: status,
          updatedAt: tsIso,
        }
        emitState()
        return {
          version: found.summary,
          persona: {
            agentId: agent.profile.agentId,
            content: found.content,
            source,
            status,
          },
        }
      },

      async listCustomBundleBackups(): Promise<readonly ApsisCustomBundleBackupSummaryLike[]> {
        return [...customBundleBackups]
      },

      async backupCustomBundle(
        bundleId: string,
        note?: string,
      ): Promise<ApsisCustomBundleBackupSummaryLike> {
        const trimmed = bundleId.trim()
        if (!trimmed) {
          throw createCodedError('bundleId is required.', 'APSIS_AGENT_BAD_REQUEST', 400)
        }
        idSeq += 1
        const backup: ApsisCustomBundleBackupSummaryLike = {
          backupId: `cbk-${String(idSeq)}`,
          bundleId: trimmed,
          bundleDir: `profiles/apsis/bundles/${trimmed}`,
          existedBefore: true,
          createdAt: new Date(nowMs + idSeq * 1000).toISOString(),
          ...(note?.trim() ? { note: note.trim() } : {}),
        }
        customBundleBackups.unshift(backup)
        emitState()
        return backup
      },

      async rollbackCustomBundle(backupId: string): Promise<ApsisCustomBundleBackupSummaryLike> {
        const found = customBundleBackups.find(b => b.backupId === backupId)
        if (!found) {
          throw createCodedError(`Custom bundle backup "${backupId}" not found.`, 'APSIS_AGENT_NOT_FOUND', 404)
        }
        emitState()
        return found
      },
    },

    async toggleTriggerRule(ruleId: string, enabled: boolean): Promise<void> {
      mockTriggersSnapshot = {
        ...mockTriggersSnapshot,
        revision: mockTriggersSnapshot.revision + 1,
        rules: mockTriggersSnapshot.rules.map(rule =>
          rule.id === ruleId ? { ...rule, enabled } : rule,
        ),
      }
      emitState()
    },

    ...(options.openTriggersSettings ? { openTriggersSettings: options.openTriggersSettings } : {}),

    dispose() {
      if (disposed) return
      disposed = true
      for (let i = cleanups.length - 1; i >= 0; i -= 1) {
        try {
          cleanups[i]!()
        } catch {
          // Ignore cleanup errors.
        }
      }
      cleanups.length = 0
      stateBox.clear()
      localeBox.clear()
    },
  }
}
