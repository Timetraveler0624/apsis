import {
  readApsisClients,
  type ApsisAgentProfileClientLike,
  type ApsisAgentProfileSummaryLike,
  type ApsisCreateUserPersonaInputLike,
  type ApsisDeleteAgentProfileOptionsLike,
  type ApsisDeleteAgentProfileResultLike,
  type ApsisForgetItemResultLike,
  type ApsisGetAgentProfileResultLike,
  type ApsisGrowthProposalSummaryLike,
  type ApsisJournalEntryLike,
  type ApsisJournalListResultLike,
  type ApsisListMemoryFilesResultLike,
  type ApsisListMemoryItemsResultLike,
  type ApsisManagedPersonaVersionDetailLike,
  type ApsisManagedPersonaVersionSummaryLike,
  type ApsisMemoryClientLike,
  type ApsisMemoryFileReadResultLike,
  type ApsisMemorySearchResultLike,
  type ApsisOrphanAgentMemorySummaryLike,
  type ApsisPersonaReadResultLike,
  type ApsisPersonaVersionBackupSummaryLike,
  type ApsisPurgeOrphanAgentResultLike,
  type ApsisRememberItemResultLike,
  type ApsisRestoreOrphanAgentResultLike,
  type ApsisRollbackManagedPersonaVersionResultLike,
  type ApsisUpdateMemoryItemResultLike,
  type ApsisUpdateUserPersonaInputLike,
  type ApsisUploadUserPersonaAvatarInputLike,
  type ApsisUploadUserPersonaAvatarResultLike,
  type ApsisUserPersonaRecordLike,
  type HostObservable,
} from '../chat/apsis-stores.js'
import { detectDocumentLocale } from '../i18n.js'
import type {
  ApsisMemoryPageAdapter,
  LiveMemoryPageAdapterOptions,
  LiveMemoryPageContextLike,
  MemoryPageAdapterState,
  MemoryPageDefaultModelSelection,
  MemoryPageLocale,
  MemoryPageLocaleSource,
  MemoryPageModelCatalogGroup,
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
  // U07: Align non-Chinese fallback with DSH locale runtime (fallback to English).
  if (typeof raw === 'string') {
    return raw.trim().toLowerCase().startsWith('zh') ? 'zh' : 'en'
  }
  if (isRecord(raw) && typeof raw.active === 'string') {
    return raw.active.trim().toLowerCase().startsWith('zh') ? 'zh' : 'en'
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

interface RemoteModelsLike {
  catalog?(): Promise<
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
  readonly models?: RemoteModelsLike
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
 * `dsh-settings` (`configForms` / `remote.settings`), `remote.models.catalog()`,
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
      ? Boolean(memFormSnap?.status === 'ready' && memFormSnap?.writable)
      : Boolean(remoteSettings?.mutate && remoteSettingsWritableHint !== false)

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
    const remoteModels = readRemoteSub(ctx, 'models')
    if (!remoteModels || typeof remoteModels.catalog !== 'function') {
      // Do not permanently lock as `ready` with `[]` before `remote.models` is registered;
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
        const res = await remoteModels.catalog!()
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
    Record<'memory' | 'agentProfile' | 'memoryForm' | 'locale', DynamicSubEntry>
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
  let lastRemoteModelsRef = readRemoteSub(ctx, 'models')
  let lastRemoteModelsCatalogFn = lastRemoteModelsRef?.catalog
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
    const nextRemoteModelsRef = readRemoteSub(ctx, 'models')
    const nextRemoteModelsCatalogFn = nextRemoteModelsRef?.catalog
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
    const remoteModelsChanged =
      Boolean(hints?.forceRemoteReset) ||
      Boolean(nextRemoteModelsRef) !== Boolean(lastRemoteModelsRef) ||
      nextRemoteModelsCatalogFn !== lastRemoteModelsCatalogFn
    const remoteSettingsChanged =
      Boolean(hints?.forceSettingsReset) ||
      Boolean(nextRemoteSettingsRef) !== Boolean(lastRemoteSettingsRef) ||
      nextRemoteSettingsMutateFn !== lastRemoteSettingsMutateFn ||
      nextRemoteSettingsDescribeFn !== lastRemoteSettingsDescribeFn
    const configFormsChanged =
      Boolean(hints?.forceSettingsReset) || nextConfigFormsRef !== lastConfigFormsRef

    lastRemoteRef = nextRemoteRef
    lastRemoteModelsRef = nextRemoteModelsRef
    lastRemoteModelsCatalogFn = nextRemoteModelsCatalogFn
    lastRemoteSettingsRef = nextRemoteSettingsRef
    lastRemoteSettingsMutateFn = nextRemoteSettingsMutateFn
    lastRemoteSettingsDescribeFn = nextRemoteSettingsDescribeFn
    lastConfigFormsRef = nextConfigFormsRef

    if (remoteChanged || remoteModelsChanged) {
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
    if (remoteChanged || remoteModelsChanged || remoteSettingsChanged || configFormsChanged) {
      syncState()
    }
    if (
      (remoteChanged || remoteModelsChanged) &&
      catalogRequested &&
      nextRemoteModelsRef &&
      typeof nextRemoteModelsRef.catalog === 'function'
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
          forceRemoteReset: name === 'remote' || name === 'remote.models',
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
      async listJournalEntries(opts) {
        const client = requireMemoryClient()
        if (client.listJournalEntries) return client.listJournalEntries(opts)
        if (client.invokeAction) return client.invokeAction<ApsisJournalListResultLike>(
          { ...opts, action: 'list_journal_entries' }, { skipRefresh: true },
        )
        throw new Error('Memory client does not support listJournalEntries')
      },
      async updateJournalEntry(opts) {
        const client = requireMemoryClient()
        if (client.updateJournalEntry) return client.updateJournalEntry(opts)
        if (client.invokeAction) return client.invokeAction<ApsisJournalEntryLike>({
          ...opts, action: 'update_journal_entry',
        })
        throw new Error('Memory client does not support updateJournalEntry')
      },
      async deleteJournalEntry(opts) {
        const client = requireMemoryClient()
        if (client.deleteJournalEntry) return client.deleteJournalEntry(opts)
        if (client.invokeAction) return client.invokeAction<{ deleted: boolean }>({
          ...opts, action: 'delete_journal_entry',
        })
        throw new Error('Memory client does not support deleteJournalEntry')
      },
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
    },

    profiles: {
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
    },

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
