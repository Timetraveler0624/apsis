import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  clampAutoCompactionThresholdRatio,
  DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO,
  MAX_AUTO_COMPACTION_THRESHOLD_RATIO,
  MIN_AUTO_COMPACTION_THRESHOLD_RATIO,
} from '../compaction-policy.js'
import type {
  ApsisCoreInfraSnapshot,
  ApsisMultiplexSseFrame,
  CoreInfraEditableSettings,
  ModelRouteConfig,
  MultiplexTopicAvailability,
  MultiplexTopicEnvelope,
} from '../types.js'

import {
  en,
  LOCALE_DICTS,
  LOCALE_NS,
  zh,
  type CoreInfraLocaleKey,
} from './locales.js'
import {
  createUiModeClientBridge,
  registerReturnToApsisSidebarAction,
  registerUiModeClientEntries,
} from './ui-mode-client.js'
import {
  createReturnToApsisSidebarButton,
  UiModeSettingsBanner,
} from './ui-mode-views.js'

export { en as localeEn, LOCALE_DICTS, LOCALE_NS, zh as localeZh, type CoreInfraLocaleKey }
export {
  APSIS_SIDEBAR_SLOT_NAME,
  createUiModeClientBridge,
  isApsisShellActive,
  registerReturnToApsisSidebarAction,
  registerUiModeClientEntries,
  RETURN_TO_APSIS_SIDEBAR_ENTRY_ID,
  RETURN_TO_APSIS_SIDEBAR_ENTRY_ORDER,
  SIDEBAR_FOOTER_ACTION_SLOT_NAME,
  UI_MODE_ENDPOINT,
  UI_MODE_SHORTCUT_DEFAULTS,
  UI_MODE_SHORTCUT_ID,
  UI_MODE_SLASH_COMMAND_NAME,
  type UiModeClientBridge,
  type UiModeClientState,
} from './ui-mode-client.js'
export {
  ApsisOrbitalIcon,
  createReturnToApsisSidebarButton,
  UiModeSettingsBanner,
  type ReturnToApsisSidebarButtonProps,
  type UiModeSettingsBannerProps,
} from './ui-mode-views.js'

const MULTIPLEX_STREAM_ENDPOINT = '/api/apsis/stream'
const MULTIPLEX_SNAPSHOT_ENDPOINT = '/api/apsis/snapshot'
const CORE_SNAPSHOT_ENDPOINT = '/api/apsis/core-infra/snapshot'
const COMPACTION_CLEAR_ERROR_ENDPOINT = '/api/apsis/core-infra/compaction/clear-error'
const SETTINGS_FORM_ID = 'apsis-core-infra'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'apsis.coreInfra': CoreInfraLocaleKey
  }
}

export interface ApsisCoreInfraClientService {
  readonly store: SnapshotStore<ApsisCoreInfraSnapshot | null>
  /**
   * Obtain a reactive `SnapshotStore` fed by the single multiplexed `/api/apsis/stream` connection
   * (preventing HTTP/1.1 connection-pool exhaustion across multiple plugins).
   */
  topicStore<T>(topic: string, fallbackSnapshotUrl?: string): SnapshotStore<T | null>
  refresh(topic?: string): Promise<void>
  clearCompactionError(sessionId: string): Promise<void>
  /** Current host/bridge instance ID observed from `/api/apsis/stream` or `/api/apsis/snapshot` (`C05`). */
  getInstanceId?(): string | null
  /** Availability state for a topic (`loading` / `ready` / `unavailable` / `disconnected`, `C07`). */
  getTopicStatus?(topic: string): MultiplexTopicAvailability
  /** Subscribe to availability status changes for a specific topic (`C07`). */
  subscribeTopicStatus?(topic: string, listener: () => void): () => void
  /** Subscribe to host/core instance generation changes so domain clients reset inner revision watermarks (`C05`). */
  subscribeInstanceChange?(listener: (nextInstanceId: string) => void): () => void
  /** Subscribe to per-topic reset events (host restart, topic producer re-mount, or topic removal; `C05`/`C07`). */
  subscribeTopicReset?(topic: string, listener: () => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisCoreInfraClient: ApsisCoreInfraClientService
  }
}

interface CatalogProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly { readonly id: string; readonly name: string }[]
}

function encodeModelRoute(route: ModelRouteConfig | undefined): string {
  if (!route || !route.provider || !route.model) return ''
  return `${route.provider}::${route.model}`
}

function decodeModelRoute(encoded: string): ModelRouteConfig {
  if (!encoded) return { provider: '', model: '' }
  const sep = encoded.indexOf('::')
  if (sep === -1) return { provider: '', model: '' }
  return {
    provider: encoded.slice(0, sep),
    model: encoded.slice(sep + 2),
  }
}

export const name = 'apsis-core-infra-client'
export const inject = ['slots', 'locale', 'configForms', 'remote']

export function apply(ctx: Context): () => void {
  const topicStores = new Map<string, SnapshotStore<unknown>>()
  const topicRevisions = new Map<string, number>()
  const topicProducerIds = new Map<string, string>()
  const topicGenerations = new Map<string, number>()
  const topicStatuses = new Map<string, MultiplexTopicAvailability>()
  const topicStatusListeners = new Map<string, Set<() => void>>()
  const topicResetListeners = new Map<string, Set<() => void>>()
  const instanceChangeListeners = new Set<(nextInstanceId: string) => void>()
  const inFlightTopicFetches = new Map<
    string,
    { readonly epoch: number; readonly promise: Promise<void> }
  >()
  let currentInstanceId: string | null = null
  let streamEpoch = 0
  let disposed = false
  let eventSource: EventSource | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined

  const notifyTopicStatus = (topic: string): void => {
    const set = topicStatusListeners.get(topic)
    if (!set) return
    for (const listener of [...set]) {
      try {
        listener()
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  const notifyTopicReset = (topic: string): void => {
    const set = topicResetListeners.get(topic)
    if (!set) return
    for (const listener of [...set]) {
      try {
        listener()
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  const notifyInstanceChange = (nextId: string): void => {
    for (const listener of [...instanceChangeListeners]) {
      try {
        listener(nextId)
      } catch {
        // Isolate subscriber errors
      }
    }
    const allTopics = new Set<string>([
      ...topicStores.keys(),
      ...topicResetListeners.keys(),
    ])
    for (const topic of allTopics) {
      notifyTopicReset(topic)
    }
  }

  const setTopicStatus = (topic: string, nextStatus: MultiplexTopicAvailability): void => {
    const prev = topicStatuses.get(topic)
    if (prev === nextStatus) return
    topicStatuses.set(topic, nextStatus)
    notifyTopicStatus(topic)
  }

  const getTopicStatus = (topic: string): MultiplexTopicAvailability =>
    topicStatuses.get(topic) ?? 'loading'

  /**
   * Pure store lookup/creation without triggering an HTTP fetch (`C04`).
   * Used by SSE frames and full-snapshot refresh so topics already populated by welcome frames
   * never issue redundant follow-up GET requests.
   */
  const ensureTopicStore = <T,>(topic: string): SnapshotStore<T | null> => {
    let existing = topicStores.get(topic) as SnapshotStore<T | null> | undefined
    if (!existing) {
      existing = createSnapshotStore<T | null>(null)
      topicStores.set(topic, existing as SnapshotStore<unknown>)
      if (!topicStatuses.has(topic)) {
        topicStatuses.set(topic, 'loading')
      }
    }
    return existing
  }

  const reconcileInstanceId = (
    incomingRaw: unknown,
    source: 'sse' | 'fetch',
    reqEpoch?: number,
    reqInstanceId?: string | null,
  ): boolean => {
    const incoming =
      typeof incomingRaw === 'string' && incomingRaw.trim().length > 0
        ? incomingRaw.trim()
        : null

    if (source === 'fetch' && reqEpoch !== undefined && reqEpoch !== streamEpoch) {
      // A newer host instance generation was already observed while this HTTP GET was in flight.
      // Reject stale responses from the prior instance (or untagged responses from before the switch).
      if (!incoming || incoming === reqInstanceId || (currentInstanceId !== null && incoming !== currentInstanceId)) {
        return false
      }
    }

    if (!incoming) return true

    if (currentInstanceId === null) {
      currentInstanceId = incoming
      return true
    }

    if (incoming !== currentInstanceId) {
      currentInstanceId = incoming
      streamEpoch += 1
      topicRevisions.clear()
      topicProducerIds.clear()
      topicGenerations.clear()
      inFlightTopicFetches.clear()
      notifyInstanceChange(incoming)
    }
    return true
  }

  const bumpTopicGeneration = (topic: string): number => {
    const next = (topicGenerations.get(topic) ?? 0) + 1
    topicGenerations.set(topic, next)
    return next
  }

  const applyTopicEnvelope = (
    topic: string,
    revision: number,
    data: unknown,
    producerId?: unknown,
    options?: {
      readonly source?: 'sse' | 'fetch'
      readonly reqTopicGen?: number
      readonly reqTopicRev?: number
    },
  ): void => {
    const prevRev = topicRevisions.get(topic) ?? 0
    // Within a single host instanceId, topic revisions are strictly monotonic across producer
    // re-mounts (`topicRevisionHighWater`). Compare revision BEFORE switching producers so a
    // stale HTTP GET from an older producer (e.g. rev 4) can NEVER regress a newer producer's
    // SSE frame (e.g. rev 5).
    if (revision < prevRev) return

    const curTopicGen = topicGenerations.get(topic) ?? 0
    if (options?.source === 'fetch') {
      const advancedDuringFetch =
        (options.reqTopicGen !== undefined && options.reqTopicGen !== curTopicGen) ||
        (options.reqTopicRev !== undefined && prevRev > options.reqTopicRev)
      if (advancedDuringFetch && revision <= prevRev) {
        return
      }
    }

    const cleanProducerId =
      typeof producerId === 'string' && producerId.trim().length > 0 ? producerId.trim() : null
    if (cleanProducerId) {
      const prevProducer = topicProducerIds.get(topic)
      if (prevProducer !== undefined && prevProducer !== cleanProducerId) {
        // Switching to a new producer within the same host requires a strictly newer revision
        if (revision <= prevRev) return
        topicProducerIds.set(topic, cleanProducerId)
        bumpTopicGeneration(topic)
        notifyTopicReset(topic)
      } else if (prevProducer === undefined) {
        topicProducerIds.set(topic, cleanProducerId)
      }
    }
    // Never overwrite valid snapshot data when a producer emitted `{ error }` without `data`
    if (data === undefined) return
    const target = ensureTopicStore<unknown>(topic)
    topicRevisions.set(topic, revision)
    setTopicStatus(topic, 'ready')
    target.set(data)
  }

  const applyTopicRemoved = (topic: string, revision: number): void => {
    const prevRev = topicRevisions.get(topic) ?? 0
    if (revision < prevRev) return
    topicRevisions.set(topic, revision)
    topicProducerIds.delete(topic)
    bumpTopicGeneration(topic)
    const target = topicStores.get(topic)
    target?.set(null)
    setTopicStatus(topic, 'unavailable')
    notifyTopicReset(topic)
  }

  const reconcileTopicManifest = (
    presentTopics: ReadonlySet<string>,
    shouldSkipRemoval?: (topic: string) => boolean,
  ): void => {
    const knownTopics = new Set<string>([
      ...topicStores.keys(),
      ...topicStatuses.keys(),
      ...topicRevisions.keys(),
    ])
    for (const topic of knownTopics) {
      if (presentTopics.has(topic)) continue
      if (shouldSkipRemoval?.(topic)) continue
      topicProducerIds.delete(topic)
      topicRevisions.delete(topic)
      bumpTopicGeneration(topic)
      topicStores.get(topic)?.set(null)
      setTopicStatus(topic, 'unavailable')
      notifyTopicReset(topic)
    }
  }

  const fetchTopicOnce = (topic: string, fallbackUrl?: string): Promise<void> => {
    const existing = inFlightTopicFetches.get(topic)
    if (existing && existing.epoch === streamEpoch) {
      return existing.promise
    }
    const reqEpoch = streamEpoch
    const reqInstanceId = currentInstanceId
    const reqTopicGen = topicGenerations.get(topic) ?? 0
    const reqTopicRev = topicRevisions.get(topic) ?? 0
    let inFlightPromise!: Promise<void>
    inFlightPromise = (async () => {
      try {
        const envelopeUrl = `${MULTIPLEX_SNAPSHOT_ENDPOINT}?topic=${encodeURIComponent(topic)}`
        const resp = await fetch(envelopeUrl, { credentials: 'same-origin' })
        if (disposed) return
        if (resp.ok) {
          const payload = (await resp.json()) as {
            instanceId?: unknown
            producerId?: unknown
            revision?: unknown
            data?: unknown
            error?: unknown
          }
          if (disposed || !payload || typeof payload !== 'object') return
          if (!reconcileInstanceId(payload.instanceId, 'fetch', reqEpoch, reqInstanceId)) return
          const switchedInstance = streamEpoch !== reqEpoch
          if (typeof payload.revision === 'number' && payload.data !== undefined) {
            applyTopicEnvelope(
              topic,
              payload.revision,
              payload.data,
              payload.producerId,
              switchedInstance
                ? { source: 'fetch' }
                : { source: 'fetch', reqTopicGen, reqTopicRev },
            )
          }
          return
        }

        if (resp.status === 404) {
          let errPayload: { instanceId?: unknown } | undefined
          try {
            errPayload = (await resp.json()) as { instanceId?: unknown }
          } catch {
            // Non-JSON 404 body is fine
          }
          if (disposed) return
          if (
            errPayload &&
            !reconcileInstanceId(errPayload.instanceId, 'fetch', reqEpoch, reqInstanceId)
          ) {
            return
          }
          const switchedInstance = streamEpoch !== reqEpoch
          const topicAdvancedDuringFetch =
            !switchedInstance &&
            ((topicGenerations.get(topic) ?? 0) !== reqTopicGen ||
              (topicRevisions.get(topic) ?? 0) > reqTopicRev)
          if (topicAdvancedDuringFetch) return
          const postReconcileEpoch = streamEpoch
          if (fallbackUrl && postReconcileEpoch === streamEpoch && !topicRevisions.has(topic)) {
            const fbResp = await fetch(fallbackUrl, { credentials: 'same-origin' })
            if (disposed || postReconcileEpoch !== streamEpoch || topicRevisions.has(topic)) return
            if (fbResp.ok) {
              const fbPayload = (await fbResp.json()) as unknown
              if (disposed || postReconcileEpoch !== streamEpoch || topicRevisions.has(topic)) return
              setTopicStatus(topic, 'ready')
              ensureTopicStore<unknown>(topic).set(fbPayload)
              return
            }
          }
          if (postReconcileEpoch === streamEpoch && !topicRevisions.has(topic)) {
            topicProducerIds.delete(topic)
            bumpTopicGeneration(topic)
            topicStores.get(topic)?.set(null)
            setTopicStatus(topic, 'unavailable')
            notifyTopicReset(topic)
          }
          return
        }

        // Standalone fallback URL only when multiplex topic endpoint is unavailable AND no newer SSE frame arrived
        if (
          fallbackUrl &&
          reqEpoch === streamEpoch &&
          !topicRevisions.has(topic) &&
          (topicGenerations.get(topic) ?? 0) === reqTopicGen
        ) {
          const fbResp = await fetch(fallbackUrl, { credentials: 'same-origin' })
          if (!fbResp.ok || disposed || reqEpoch !== streamEpoch || topicRevisions.has(topic)) return
          const fbPayload = (await fbResp.json()) as unknown
          if (disposed || reqEpoch !== streamEpoch || topicRevisions.has(topic)) return
          setTopicStatus(topic, 'ready')
          ensureTopicStore<unknown>(topic).set(fbPayload)
        }
      } catch {
        // Ignore transient bootstrap fetch errors; multiplexed SSE stream will sync
      } finally {
        const cur = inFlightTopicFetches.get(topic)
        if (cur && cur.promise === inFlightPromise) {
          inFlightTopicFetches.delete(topic)
        }
      }
    })()

    inFlightTopicFetches.set(topic, { epoch: reqEpoch, promise: inFlightPromise })
    return inFlightPromise
  }

  const getOrCreateTopicStore = <T,>(
    topic: string,
    fallbackSnapshotUrl?: string,
  ): SnapshotStore<T | null> => {
    const store = ensureTopicStore<T>(topic)
    const status = topicStatuses.get(topic)
    const hasData = store.getSnapshot() !== null || topicRevisions.has(topic)
    // Only cold-fetch when this topic has not yet received data and is not already known unavailable (`C04`).
    if (!hasData && status !== 'unavailable') {
      void fetchTopicOnce(topic, fallbackSnapshotUrl)
    }
    return store
  }

  const refreshAll = async (topic?: string): Promise<void> => {
    if (topic) {
      await fetchTopicOnce(topic)
      return
    }
    const reqEpoch = streamEpoch
    const reqInstanceId = currentInstanceId
    const reqTopicGens = new Map<string, number>(topicGenerations)
    const reqTopicRevs = new Map<string, number>(topicRevisions)
    try {
      const resp = await fetch(MULTIPLEX_SNAPSHOT_ENDPOINT, { credentials: 'same-origin' })
      if (!resp.ok || disposed) return
      const body = (await resp.json()) as {
        instanceId?: unknown
        topics?: Record<string, MultiplexTopicEnvelope>
      }
      if (disposed || !body || typeof body !== 'object' || !body.topics) return
      if (!reconcileInstanceId(body.instanceId, 'fetch', reqEpoch, reqInstanceId)) return
      const switchedInstance = streamEpoch !== reqEpoch
      const present = new Set<string>(Object.keys(body.topics))
      for (const [topicName, env] of Object.entries(body.topics)) {
        applyTopicEnvelope(
          topicName,
          env.revision,
          env.data,
          env.producerId,
          switchedInstance
            ? { source: 'fetch' }
            : {
                source: 'fetch',
                reqTopicGen: reqTopicGens.get(topicName) ?? 0,
                reqTopicRev: reqTopicRevs.get(topicName) ?? 0,
              },
        )
      }
      reconcileTopicManifest(
        present,
        switchedInstance
          ? undefined
          : topicName =>
              (topicGenerations.get(topicName) ?? 0) > (reqTopicGens.get(topicName) ?? 0) ||
              (topicRevisions.get(topicName) ?? 0) > (reqTopicRevs.get(topicName) ?? 0),
      )
    } catch {
      // Ignore transient errors
    }
  }

  const connectStream = (): void => {
    if (disposed || typeof EventSource === 'undefined') return
    eventSource?.close()
    const es = new EventSource(MULTIPLEX_STREAM_ENDPOINT, { withCredentials: true })
    eventSource = es

    es.onmessage = ev => {
      if (disposed || eventSource !== es) return
      try {
        const frame = JSON.parse(ev.data as string) as ApsisMultiplexSseFrame
        if (!frame || typeof frame !== 'object') return
        if (!reconcileInstanceId(frame.instanceId, 'sse')) return
        if (frame.type === 'welcome' && frame.topics) {
          const present = new Set<string>(Object.keys(frame.topics))
          for (const [topicName, env] of Object.entries(frame.topics)) {
            applyTopicEnvelope(topicName, env.revision, env.data, env.producerId)
          }
          reconcileTopicManifest(present)
        } else if (frame.type === 'topic' && typeof frame.topic === 'string') {
          applyTopicEnvelope(frame.topic, frame.revision, frame.data, frame.producerId)
        } else if (frame.type === 'topic-removed' && typeof frame.topic === 'string') {
          applyTopicRemoved(frame.topic, frame.revision)
        }
      } catch {
        // Ignore malformed frame
      }
    }

    es.onerror = () => {
      es.close()
      if (disposed || eventSource !== es) return
      for (const [topicName, status] of [...topicStatuses.entries()]) {
        if (status === 'ready') {
          setTopicStatus(topicName, 'disconnected')
        }
      }
      if (reconnectTimer !== undefined) return
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined
        connectStream()
      }, 2500)
    }
  }

  const subscribeTopicStatus = (topic: string, listener: () => void): (() => void) => {
    let set = topicStatusListeners.get(topic)
    if (!set) {
      set = new Set<() => void>()
      topicStatusListeners.set(topic, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) {
        topicStatusListeners.delete(topic)
      }
    }
  }

  const subscribeTopicReset = (topic: string, listener: () => void): (() => void) => {
    let set = topicResetListeners.get(topic)
    if (!set) {
      set = new Set<() => void>()
      topicResetListeners.set(topic, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) {
        topicResetListeners.delete(topic)
      }
    }
  }

  const subscribeInstanceChange = (listener: (nextInstanceId: string) => void): (() => void) => {
    instanceChangeListeners.add(listener)
    return () => {
      instanceChangeListeners.delete(listener)
    }
  }

  const coreStore = getOrCreateTopicStore<ApsisCoreInfraSnapshot>('core-infra', CORE_SNAPSHOT_ENDPOINT)
  connectStream()

  const clearCompactionError = async (sessionId: string): Promise<void> => {
    const trimmed = sessionId.trim()
    if (!trimmed) return
    const res = await fetch(COMPACTION_CLEAR_ERROR_ENDPOINT, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: trimmed }),
    })
    if (!res.ok) {
      throw new Error(`Failed to clear compaction error (${String(res.status)})`)
    }
    await refreshAll('core-infra')
  }

  const clientService: ApsisCoreInfraClientService = {
    store: coreStore,
    topicStore: getOrCreateTopicStore,
    refresh: refreshAll,
    clearCompactionError,
    getInstanceId: () => currentInstanceId,
    getTopicStatus,
    subscribeTopicStatus,
    subscribeInstanceChange,
    subscribeTopicReset,
  }
  ctx.provide('apsisCoreInfraClient', clientService)
  ctx.slots.provideRoot({ hooks: { apsisCoreInfra: coreStore } })

  ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'apsis-core-infra: locale')
  const t = ctx.locale.bind(LOCALE_NS)

  const uiModeBridge = createUiModeClientBridge()
  void uiModeBridge.syncMode()
  registerUiModeClientEntries({ ctx, t, bridge: uiModeBridge })

  const ReturnToApsisSidebarButton = createReturnToApsisSidebarButton({
    bridge: uiModeBridge,
    t,
  })
  const disposeSidebarAction = registerReturnToApsisSidebarAction({
    slots: ctx.slots,
    component: ReturnToApsisSidebarButton,
  })

  const form = ctx.configForms.get<CoreInfraEditableSettings>(SETTINGS_FORM_ID)
  const subscribeForm = (listener: () => void): (() => void) => form.subscribe(listener)
  const getFormSnapshot = () => form.getSnapshot()

  const CoreInfraSettingsPanel: React.FC<{ readonly close?: () => void }> = (props) => {
    const infraSnap = useSyncExternalStore(
      coreStore.subscribe,
      coreStore.getSnapshot,
      coreStore.getSnapshot,
    )
    const formSnap = useSyncExternalStore(subscribeForm, getFormSnapshot, getFormSnapshot)
    const [catalogGroups, setCatalogGroups] = useState<readonly CatalogProviderGroup[]>([])
    const [showAdvanced, setShowAdvanced] = useState(false)

    useEffect(() => {
      let active = true
      const loadCatalog = async (): Promise<void> => {
        try {
          const remoteModels = (
            ctx.remote as unknown as {
              models?: {
                catalog(): Promise<
                  | { ok: true; value: { groups: readonly CatalogProviderGroup[] } }
                  | { ok: false }
                >
              }
            }
          ).models
          if (!remoteModels) return
          const res = await remoteModels.catalog()
          if (active && res.ok && Array.isArray(res.value.groups)) {
            setCatalogGroups(res.value.groups)
          }
        } catch {
          // Ignore catalog load errors
        }
      }
      void loadCatalog()
      return () => {
        active = false
      }
    }, [])

    const normalizeNonEmptyRoute = (
      route: ModelRouteConfig | null | undefined,
    ): ModelRouteConfig | undefined => {
      if (!route) return undefined
      const provider = typeof route.provider === 'string' ? route.provider.trim() : ''
      const model = typeof route.model === 'string' ? route.model.trim() : ''
      return provider && model ? { provider, model } : undefined
    }
    const values: Partial<CoreInfraEditableSettings> = formSnap.value ?? {}
    const isFormUnavailable = formSnap.status === 'unavailable'
    const isFormReadOnly = formSnap.writable === false
    const canEditForm = !isFormUnavailable && !isFormReadOnly
    const [savingModels, setSavingModels] = useState(false)
    const [modelsError, setModelsError] = useState<string | null>(null)
    const [savingScheduler, setSavingScheduler] = useState(false)
    const [schedulerError, setSchedulerError] = useState<string | null>(null)

    const auxiliaryEncoded = encodeModelRoute(
      normalizeNonEmptyRoute(values.auxiliaryModel) ??
        normalizeNonEmptyRoute(values.organizerModel) ??
        normalizeNonEmptyRoute(values.judgeModel) ??
        normalizeNonEmptyRoute(infraSnap?.modelSlots.auxiliary?.configured) ??
        normalizeNonEmptyRoute(infraSnap?.modelSlots.organizer.configured) ??
        normalizeNonEmptyRoute(infraSnap?.modelSlots.judge.configured),
    )
    const saveUnifiedAuxiliaryModel = (next: ModelRouteConfig): void => {
      if (!canEditForm) {
        setModelsError(t('settingsReadOnlyNotice'))
        return
      }
      const ops = [
        { op: 'set' as const, path: ['auxiliaryModel'] as const, value: next },
        { op: 'unset' as const, path: ['organizerModel'] as const },
        { op: 'unset' as const, path: ['judgeModel'] as const },
      ]
      const formWithMutate = form as unknown as {
        mutate?(
          mutations: readonly {
            readonly op: 'set' | 'unset'
            readonly path: readonly string[]
            readonly value?: unknown
          }[],
        ): Promise<boolean>
      }
      setSavingModels(true)
      setModelsError(null)
      const writePromise =
        typeof formWithMutate.mutate === 'function'
          ? Promise.resolve(formWithMutate.mutate(ops))
          : Promise.resolve(form.set('auxiliaryModel', next))
      void writePromise
        .then(accepted => {
          if (accepted === false) {
            throw new Error(t('saveFailedError'))
          }
        })
        .catch(err => {
          setModelsError(err instanceof Error && err.message ? err.message : t('saveFailedError'))
        })
        .finally(() => {
          setSavingModels(false)
        })
    }

    const cooldownVal = values.yieldCooldownMs ?? infraSnap?.scheduler.yieldCooldownMs ?? 1500
    const maxConcVal = values.maxConcurrentTasks ?? infraSnap?.scheduler.maxConcurrent ?? 1
    const [cooldownDraft, setCooldownDraft] = useState<string>(String(cooldownVal))
    const [maxConcDraft, setMaxConcDraft] = useState<string>(String(maxConcVal))

    useEffect(() => {
      setCooldownDraft(String(cooldownVal))
    }, [cooldownVal])

    useEffect(() => {
      setMaxConcDraft(String(maxConcVal))
    }, [maxConcVal])

    const saveYieldCooldown = (rawValue: string): void => {
      setCooldownDraft(rawValue)
      if (!canEditForm) {
        setSchedulerError(t('settingsReadOnlyNotice'))
        return
      }
      const parsed = Number(rawValue)
      if (!rawValue.trim() || !Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0 || parsed > 60_000) {
        setSchedulerError(t('yieldCooldownRangeError'))
        return
      }
      setSavingScheduler(true)
      setSchedulerError(null)
      void Promise.resolve(form.set('yieldCooldownMs', parsed))
        .then(accepted => {
          if (accepted === false) {
            throw new Error(t('saveFailedError'))
          }
        })
        .catch(err => {
          const latest =
            form.getSnapshot().value?.yieldCooldownMs ??
            coreStore.getSnapshot()?.scheduler.yieldCooldownMs ??
            1500
          setCooldownDraft(String(latest))
          setSchedulerError(err instanceof Error && err.message ? err.message : t('saveFailedError'))
        })
        .finally(() => {
          setSavingScheduler(false)
        })
    }

    const saveMaxConcurrent = (rawValue: string): void => {
      setMaxConcDraft(rawValue)
      if (!canEditForm) {
        setSchedulerError(t('settingsReadOnlyNotice'))
        return
      }
      const parsed = Number(rawValue)
      if (!rawValue.trim() || !Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1 || parsed > 8) {
        setSchedulerError(t('maxConcurrentRangeError'))
        return
      }
      const clamped = Math.max(1, Math.min(8, parsed))
      setSavingScheduler(true)
      setSchedulerError(null)
      void Promise.resolve(form.set('maxConcurrentTasks', clamped))
        .then(accepted => {
          if (accepted === false) {
            throw new Error(t('saveFailedError'))
          }
        })
        .catch(err => {
          const latest =
            form.getSnapshot().value?.maxConcurrentTasks ??
            coreStore.getSnapshot()?.scheduler.maxConcurrent ??
            1
          setMaxConcDraft(String(latest))
          setSchedulerError(err instanceof Error && err.message ? err.message : t('saveFailedError'))
        })
        .finally(() => {
          setSavingScheduler(false)
        })
    }

    const committedThresholdRatio = clampAutoCompactionThresholdRatio(
      values.autoCompactionThresholdRatio ??
        infraSnap?.compaction?.autoThresholdRatio ??
        DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO,
    )
    const committedThresholdPct = Math.round(committedThresholdRatio * 100)
    const defaultThresholdPct = Math.round(DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO * 100)
    const [thresholdDraftPct, setThresholdDraftPct] = useState<number>(committedThresholdPct)
    const [savingThreshold, setSavingThreshold] = useState(false)
    const [thresholdError, setThresholdError] = useState<string | null>(null)
    const latestCommittedThresholdPctRef = useRef<number>(committedThresholdPct)
    latestCommittedThresholdPctRef.current = committedThresholdPct
    const lastCommittedThresholdPctRef = useRef<number>(committedThresholdPct)

    useEffect(() => {
      setThresholdDraftPct(committedThresholdPct)
      lastCommittedThresholdPctRef.current = committedThresholdPct
    }, [committedThresholdPct])

    const commitThresholdPct = (nextPct: number): void => {
      if (!canEditForm) {
        setThresholdError(t('settingsReadOnlyNotice'))
        setThresholdDraftPct(lastCommittedThresholdPctRef.current)
        return
      }
      const clampedRatio = clampAutoCompactionThresholdRatio(nextPct / 100)
      const nextRoundedPct = Math.round(clampedRatio * 100)
      setThresholdDraftPct(nextRoundedPct)
      if (nextRoundedPct === lastCommittedThresholdPctRef.current) return
      lastCommittedThresholdPctRef.current = nextRoundedPct
      setSavingThreshold(true)
      setThresholdError(null)
      void Promise.resolve(form.set('autoCompactionThresholdRatio', clampedRatio))
        .then(accepted => {
          if (accepted === false) {
            throw new Error(t('compactionSaveFailedError'))
          }
        })
        .catch(err => {
          // Restore from the latest authoritative form/snapshot value (never stale pre-request
          // closure state) so cross-tab updates arriving during a conflict are not overwritten.
          const latestFormRatio = form.getSnapshot().value?.autoCompactionThresholdRatio
          const latestSnapRatio = coreStore.getSnapshot()?.compaction?.autoThresholdRatio
          const latestPct = Math.round(
            clampAutoCompactionThresholdRatio(
              latestFormRatio ?? latestSnapRatio ?? latestCommittedThresholdPctRef.current / 100,
            ) * 100,
          )
          lastCommittedThresholdPctRef.current = latestPct
          setThresholdDraftPct(latestPct)
          setThresholdError(
            err instanceof Error && err.message ? err.message : t('compactionSaveFailedError'),
          )
        })
        .finally(() => {
          setSavingThreshold(false)
        })
    }

    const auxiliaryEffective =
      infraSnap?.modelSlots.auxiliary?.effective ??
      infraSnap?.modelSlots.organizer.effective ??
      infraSnap?.modelSlots.judge.effective

    const cardStyle: React.CSSProperties = {
      padding: '16px',
      borderRadius: '10px',
      border: '1px solid var(--dsw-alias-border-def, rgba(128,128,128,0.22))',
      marginBottom: '16px',
    }

    const selectStyle: React.CSSProperties = {
      width: '100%',
      padding: '8px 10px',
      borderRadius: '6px',
      border: '1px solid var(--dsw-alias-border-def, rgba(128,128,128,0.3))',
      background: 'var(--dsw-alias-bg-layer-1, transparent)',
      color: 'inherit',
      marginTop: '6px',
    }

    const renderModelOptions = () => (
      <>
        <option value="">{t('followDefaultOption')}</option>
        {catalogGroups.map(group => (
          <optgroup key={group.id} label={group.name}>
            {group.models.map(m => (
              <option key={`${group.id}::${m.id}`} value={`${group.id}::${m.id}`}>
                {m.name || m.id} ({group.id})
              </option>
            ))}
          </optgroup>
        ))}
      </>
    )

    const scheduler = infraSnap?.scheduler
    const usage = infraSnap?.usage.totals
    const lastError = infraSnap?.lastError
    const statusText = scheduler?.foregroundBusy
      ? t('statusYielding')
      : scheduler?.yieldCooldownActive
        ? t('statusCooldown')
        : t('statusIdle')

    return (
      <div style={{ maxWidth: '720px', padding: '8px 4px', lineHeight: 1.55 }}>
        <h2 style={{ margin: '0 0 4px', fontSize: '18px', fontWeight: 600 }}>{t('title')}</h2>
        <p style={{ margin: '0 0 18px', opacity: 0.75, fontSize: '13px' }}>{t('subtitle')}</p>

        <UiModeSettingsBanner
          bridge={uiModeBridge}
          t={t}
          cardStyle={cardStyle}
          {...(props.close ? { onClose: props.close } : {})}
        />

        {lastError && (
          <div
            style={{
              padding: '8px 12px',
              borderRadius: '8px',
              marginBottom: '14px',
              fontSize: '12px',
              border: '1px solid rgba(220, 80, 80, 0.35)',
              background: 'rgba(220, 80, 80, 0.08)',
            }}
          >
            <span style={{ display: 'inline-block', width: 7, height: 7, borderRadius: '50%', background: '#e05252', marginRight: 8 }} />
            <strong>{t('lastErrorPrefix')} ({lastError.where}):</strong> {lastError.message}
          </div>
        )}

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 12px', fontSize: '14px', fontWeight: 600 }}>{t('groupModels')}</h3>
          {!canEditForm && (
            <div style={{ fontSize: '12px', opacity: 0.78, marginBottom: '8px' }}>
              {t('settingsReadOnlyNotice')}
            </div>
          )}
          <div>
            <div style={{ fontSize: '13px', fontWeight: 500 }}>{t('auxiliaryLabel')}</div>
            <div style={{ fontSize: '12px', opacity: 0.7 }}>{t('auxiliaryHint')}</div>
            <select
              style={selectStyle}
              value={auxiliaryEncoded}
              disabled={!canEditForm || savingModels}
              onChange={e => saveUnifiedAuxiliaryModel(decodeModelRoute(e.target.value))}
            >
              {renderModelOptions()}
            </select>
            {auxiliaryEffective?.source === 'default_fallback' && (
              <div style={{ fontSize: '12px', opacity: 0.78, marginTop: '4px' }}>
                {t('fallbackEffectiveNotice')}
                <code>{auxiliaryEffective.provider}/{auxiliaryEffective.model}</code>
              </div>
            )}
            {modelsError && (
              <div role="alert" style={{ marginTop: '6px', fontSize: '12px', color: 'var(--dsw-alias-danger, #d9534f)' }}>
                {modelsError}
              </div>
            )}
          </div>

          <div style={{ marginTop: '14px' }}>
            <button
              type="button"
              onClick={() => setShowAdvanced(v => !v)}
              style={{
                background: 'none',
                border: 'none',
                padding: 0,
                color: 'inherit',
                opacity: 0.8,
                cursor: 'pointer',
                fontSize: '12px',
                textDecoration: 'underline',
              }}
            >
              {showAdvanced ? '▾ ' : '▸ '}
              {t('advancedGroup')}
            </button>
            {showAdvanced && (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginTop: '10px' }}>
                  <label style={{ fontSize: '12px' }}>
                    {t('yieldCooldownLabel')}
                    <input
                      type="number"
                      min={0}
                      max={60000}
                      step={100}
                      disabled={!canEditForm || savingScheduler}
                      style={selectStyle}
                      value={cooldownDraft}
                      onChange={e => saveYieldCooldown(e.target.value)}
                    />
                  </label>
                  <label style={{ fontSize: '12px' }}>
                    {t('maxConcurrentLabel')}
                    <input
                      type="number"
                      min={1}
                      max={8}
                      disabled={!canEditForm || savingScheduler}
                      style={selectStyle}
                      value={maxConcDraft}
                      onChange={e => saveMaxConcurrent(e.target.value)}
                    />
                  </label>
                </div>
                {schedulerError && (
                  <div role="alert" style={{ marginTop: '6px', fontSize: '12px', color: 'var(--dsw-alias-danger, #d9534f)' }}>
                    {schedulerError}
                  </div>
                )}
              </>
            )}
          </div>
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 10px', fontSize: '14px', fontWeight: 600 }}>{t('compactionGroup')}</h3>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
            <span style={{ fontSize: '13px', fontWeight: 500 }}>{t('compactionThresholdLabel')}</span>
            <strong style={{ fontSize: '13px', fontVariantNumeric: 'tabular-nums' }}>{`${String(thresholdDraftPct)}%`}</strong>
          </div>
          <div style={{ fontSize: '12px', opacity: 0.72, marginBottom: '10px' }}>{t('compactionThresholdHint')}</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <input
              type="range"
              min={Math.round(MIN_AUTO_COMPACTION_THRESHOLD_RATIO * 100)}
              max={Math.round(MAX_AUTO_COMPACTION_THRESHOLD_RATIO * 100)}
              step={1}
              value={thresholdDraftPct}
              disabled={!canEditForm || savingThreshold}
              style={{ flex: 1 }}
              aria-label={t('compactionThresholdLabel')}
              onChange={e => setThresholdDraftPct(Number(e.target.value))}
              onPointerUp={e => commitThresholdPct(Number((e.target as HTMLInputElement).value))}
              onMouseUp={e => commitThresholdPct(Number((e.target as HTMLInputElement).value))}
              onTouchEnd={e => commitThresholdPct(Number((e.target as HTMLInputElement).value))}
              onKeyUp={e => commitThresholdPct(Number((e.target as HTMLInputElement).value))}
              onBlur={e => commitThresholdPct(Number(e.target.value))}
            />
            <button
              type="button"
              disabled={
                !canEditForm ||
                savingThreshold ||
                (thresholdDraftPct === defaultThresholdPct &&
                  committedThresholdPct === defaultThresholdPct)
              }
              onClick={() => commitThresholdPct(defaultThresholdPct)}
              style={{
                padding: '4px 10px',
                borderRadius: '6px',
                border: '1px solid var(--dsw-alias-border-def, rgba(128,128,128,0.3))',
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
                fontSize: '12px',
              }}
            >
              {t('compactionResetDefault')}
            </button>
          </div>
          {thresholdError && (
            <div role="alert" style={{ marginTop: '6px', fontSize: '12px', color: 'var(--dsw-alias-danger, #d9534f)' }}>
              {thresholdError}
            </div>
          )}
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 10px', fontSize: '14px', fontWeight: 600 }}>{t('schedulerGroup')}</h3>
          <div style={{ fontSize: '13px', marginBottom: '8px' }}>{statusText}</div>
          <div style={{ display: 'flex', gap: '24px', fontSize: '13px', opacity: 0.85 }}>
            <span>
              {t('runningTasks')}: <strong>{scheduler?.runningTasks.length ?? 0}</strong>
            </span>
            <span>
              {t('queuedTasks')}: <strong>{scheduler?.queuedTasks.length ?? 0}</strong>
            </span>
          </div>
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 10px', fontSize: '14px', fontWeight: 600 }}>{t('ledgerGroup')}</h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '8px', fontSize: '13px' }}>
            <div>
              {t('totalCalls')}: <strong>{usage?.callCount ?? 0}</strong>
            </div>
            <div>
              {t('estimatedCost')}: <strong>${(usage?.estimatedCostUsd ?? 0).toFixed(4)}</strong>
            </div>
            <div>
              {t('totalInputTokens')}: <strong>{(usage?.totalInputTokens ?? 0).toLocaleString()}</strong>
            </div>
            <div>
              {t('cacheHitTokens')}: <strong>{(usage?.cacheReadTokens ?? 0).toLocaleString()}</strong>
            </div>
            <div>
              {t('totalOutputTokens')}: <strong>{(usage?.outputTokens ?? 0).toLocaleString()}</strong>
            </div>
          </div>
          <div style={{ fontSize: '11px', opacity: 0.65, marginTop: '8px' }}>{t('estimatedCostNote')}</div>
        </section>
      </div>
    )
  }

  const disposeSettingsSection = ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'apsis-core-infra',
        order: 75,
        label: () => t('title'),
        locale: LOCALE_NS,
      },
      CoreInfraSettingsPanel,
    ),
  )

  return () => {
    disposed = true
    disposeSidebarAction()
    disposeSettingsSection()
    uiModeBridge.dispose()
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
    eventSource?.close()
    eventSource = null
    inFlightTopicFetches.clear()
    topicStores.clear()
    topicRevisions.clear()
    topicProducerIds.clear()
    topicStatuses.clear()
    topicStatusListeners.clear()
    topicResetListeners.clear()
    instanceChangeListeners.clear()
  }
}

export default {
  name,
  inject,
  apply,
}
