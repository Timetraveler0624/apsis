import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import {
  includesSessionId,
  lookupBySessionId,
  normalizeApsisSessionId,
  readApsisClients,
  resolveSessionAgentView,
  resolveSessionMemoryView,
  useApsisStore,
  type ApsisSessionOpeningMemoryLike,
  type ApsisSessionMemoryItemLike,
} from '../chat/apsis-stores.js'
import type { HostObservable } from '../shell/layout-store.js'
import type { RegisterRightWingOptions, RightWingContextLike, ResolveWingTranslate } from './register-right-wing.js'
import type { ListProps } from './SessionPanelRows.js'
import type { OpeningNotice } from './SessionMemory.js'
import {
  aggregateRecalledMemories,
  buildChangesSummaryUrl,
  computeMemoryRefreshKey,
  extractChangedFilesFromDeliverables,
  extractWorkspaceChangesAnnouncements,
  normalizeChangedFiles,
  normalizeSavedMemoryItems,
  parseHostChangesSummary,
  resolveHandoffAnchor,
  type WingChangedFileInput,
  type WingHostChangesSummaryLike,
  type WingSessionEventLike,
  type WingSessionRecordLike,
  type WingTimelineSnapshotLike,
} from './wing-model.js'

export interface PanelRuntime {
  readonly sessionId: string
  readonly dismissOverlay?: () => void
  readonly t?: Parameters<ResolveWingTranslate>[0]
  readonly renderFactorySlot?: ListProps['renderFactorySlot']
  readonly useChat?: <R>(selector: (snapshot: unknown) => R) => R
  readonly useSessions?: <R>(selector: (snapshot: unknown) => R) => R
  readonly useProjection?: <R>(key: string, selector: (value: unknown) => R) => R
}

const EMPTY_EVENTS: readonly WingSessionEventLike[] = Object.freeze([])
const EMPTY_SESSIONS: readonly WingSessionRecordLike[] = Object.freeze([])
const EMPTY_SKILLS: readonly (string | { readonly name: string; readonly description?: string })[] =
  Object.freeze([])
const EMPTY_CHANGED_FILES: readonly WingChangedFileInput[] = Object.freeze([])

const chatEventsCache = new WeakMap<object, readonly WingSessionEventLike[]>()
const bindingEventsCache = new WeakMap<object, readonly WingSessionEventLike[]>()
const sessionsListCache = new WeakMap<object, readonly WingSessionRecordLike[]>()
const skillsProjectionCache = new WeakMap<
  object,
  readonly (string | { readonly name: string; readonly description?: string })[]
>()

function extractChatEventsFromSnapshot(snapshot: unknown): readonly WingSessionEventLike[] {
  if (!snapshot || typeof snapshot !== 'object') return EMPTY_EVENTS
  const cached = chatEventsCache.get(snapshot)
  if (cached) return cached

  const rec = snapshot as Record<string, unknown>
  let resolved: readonly WingSessionEventLike[] = EMPTY_EVENTS

  const legacy = rec.legacy as Record<string, unknown> | undefined
  if (legacy && Array.isArray(legacy.nodes)) {
    resolved = legacy.nodes as readonly WingSessionEventLike[]
  } else {
    const nodesStore = rec.nodes as { values?: () => readonly unknown[] } | undefined
    if (Array.isArray(rec.nodes)) {
      resolved = rec.nodes as readonly WingSessionEventLike[]
    } else if (nodesStore && typeof nodesStore.values === 'function') {
      resolved = Array.from(nodesStore.values()) as readonly WingSessionEventLike[]
    } else if (Array.isArray(rec.events)) {
      resolved = rec.events as readonly WingSessionEventLike[]
    }
  }

  chatEventsCache.set(snapshot, resolved)
  return resolved
}

function extractChatTimelineFromSnapshot(snapshot: unknown): WingTimelineSnapshotLike | undefined {
  if (!snapshot || typeof snapshot !== 'object') return undefined
  const timeline = (snapshot as Record<string, unknown>).timeline
  if (!timeline || typeof timeline !== 'object') return undefined
  return timeline as WingTimelineSnapshotLike
}

function extractBindingEventsFromSnapshot(snapshot: unknown): readonly WingSessionEventLike[] {
  if (!snapshot || typeof snapshot !== 'object') return EMPTY_EVENTS
  const cached = bindingEventsCache.get(snapshot)
  if (cached) return cached

  const rec = snapshot as Record<string, unknown>
  let resolved: readonly WingSessionEventLike[] = EMPTY_EVENTS
  if (Array.isArray(rec.entries)) {
    const out: WingSessionEventLike[] = []
    for (const entry of rec.entries) {
      if (!entry || typeof entry !== 'object') continue
      const ev = (entry as { readonly event?: unknown }).event ?? entry
      if (ev && typeof ev === 'object') {
        out.push(ev as WingSessionEventLike)
      }
    }
    resolved = out.length > 0 ? out : EMPTY_EVENTS
  } else if (Array.isArray(rec.events)) {
    resolved = rec.events as readonly WingSessionEventLike[]
  }

  bindingEventsCache.set(snapshot, resolved)
  return resolved
}

export function resolveSessionEventSource(
  ctx: RightWingContextLike,
  sessionId: string,
): HostObservable<unknown> | undefined {
  if (!sessionId || typeof ctx.get !== 'function') return undefined
  try {
    const sessionsSvc = ctx.get('sessions') as
      | {
          binding?(id: string): {
            readonly eventSource?: HostObservable<unknown>
          } | undefined
        }
      | undefined
    const eventSource = sessionsSvc?.binding?.(sessionId)?.eventSource
    if (
      eventSource &&
      typeof eventSource.getSnapshot === 'function' &&
      typeof eventSource.subscribe === 'function'
    ) {
      return eventSource
    }
  } catch {
    // Session binding may not exist yet for cold/unmounted sessions.
  }
  return undefined
}

async function defaultFetchHostChangesSummary(
  sessionId: string,
  seq: number,
  signal: AbortSignal,
): Promise<WingHostChangesSummaryLike | null> {
  if (typeof fetch !== 'function') return null
  const url = buildChangesSummaryUrl(sessionId, seq)
  const response = await fetch(url, { signal })
  if (!response.ok) return null
  const json: unknown = await response.json()
  return parseHostChangesSummary(json)
}

function extractSessionsListFromSnapshot(snapshot: unknown): readonly WingSessionRecordLike[] {
  if (!snapshot || typeof snapshot !== 'object') return EMPTY_SESSIONS
  const cached = sessionsListCache.get(snapshot)
  if (cached) return cached

  const rec = snapshot as Record<string, unknown>
  let resolved: readonly WingSessionRecordLike[] = EMPTY_SESSIONS
  if (Array.isArray(snapshot)) {
    resolved = snapshot
  } else if (Array.isArray(rec.sessions)) {
    resolved = rec.sessions as readonly WingSessionRecordLike[]
  } else if (Array.isArray(rec.items)) {
    resolved = rec.items as readonly WingSessionRecordLike[]
  } else if (rec.byId && typeof rec.byId === 'object') {
    resolved = Object.values(rec.byId).filter((item): item is WingSessionRecordLike => Boolean(item))
  }

  sessionsListCache.set(snapshot, resolved)
  return resolved
}

export function extractSkillsFromProjection(
  value: unknown,
): readonly (string | { readonly name: string; readonly description?: string })[] {
  if (!Array.isArray(value) || value.length === 0) return EMPTY_SKILLS
  const cached = skillsProjectionCache.get(value)
  if (cached) return cached

  const out: Array<string | { readonly name: string; readonly description?: string }> = []
  for (const entry of value) {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      out.push(entry.trim())
    } else if (entry && typeof entry === 'object') {
      const rec = entry as Record<string, unknown>
      if (typeof rec.name === 'string' && rec.name.trim().length > 0) {
        out.push({
          name: rec.name.trim(),
          ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
        })
      }
    }
  }
  const resolved = out.length > 0 ? out : EMPTY_SKILLS
  skillsProjectionCache.set(value, resolved)
  return resolved
}

function extractChangedFilesFromProjection(value: unknown): readonly WingChangedFileInput[] {
  if (!Array.isArray(value) || value.length === 0) return EMPTY_CHANGED_FILES
  return value as readonly WingChangedFileInput[]
}

export function useSessionEvents(ctx: RightWingContextLike, options: RegisterRightWingOptions, props: PanelRuntime) {
  const chat = props.useChat?.(extractChatEventsFromSnapshot) ?? EMPTY_EVENTS
  const source = useApsisStore(resolveSessionEventSource(ctx, props.sessionId))
  const live = extractBindingEventsFromSnapshot(source)
  return useMemo(() => {
    if (chat.length && live.length) return [...chat, ...live]
    if (chat.length) return chat
    if (live.length) return live
    return options.getSessionEvents?.(props.sessionId) ?? EMPTY_EVENTS
  }, [chat, live, props.sessionId, options])
}

export const MAX_CONCURRENT_CHANGES_SUMMARY_FETCHES = 4

export interface ChangedFilesPanelState {
  readonly files: readonly ReturnType<typeof normalizeChangedFiles>[number][]
  readonly failedCount: number
  readonly retryFailed: () => void
}

export function useSessionList(options: RegisterRightWingOptions, props: PanelRuntime) {
  const sessions = props.useSessions?.(extractSessionsListFromSnapshot)
  return sessions?.length ? sessions : options.getSessions?.() ?? EMPTY_SESSIONS
}

export function useChangedFilesState(
  ctx: RightWingContextLike,
  options: RegisterRightWingOptions,
  props: PanelRuntime,
): ChangedFilesPanelState {
  const { sessionId } = props
  const events = useSessionEvents(ctx, options, props)
  const timeline = props.useChat?.(extractChatTimelineFromSnapshot)
  const projection = props.useProjection?.('changedFiles', extractChangedFilesFromProjection)
  const sessions = useSessionList(options, props)
  const session = sessions.find(item =>
    normalizeApsisSessionId(item.id ?? item.sessionId) === normalizeApsisSessionId(sessionId))
  const workspaceCwd = session?.cwd ?? session?.workspaceRoot
  const announcements = useMemo(() =>
    extractWorkspaceChangesAnnouncements({ timeline, events }), [timeline, events])

  const [summaries, setSummaries] = useState<Readonly<Record<number, WingHostChangesSummaryLike>>>({})
  const [failedSeqs, setFailedSeqs] = useState<readonly number[]>([])
  const [retryEpoch, setRetryEpoch] = useState(0)

  // Separate settled successes from active in-flight AbortControllers and failed seqs (`U06`).
  const settledRef = useRef<Set<number>>(new Set())
  const inFlightRef = useRef<Map<number, AbortController>>(new Map())
  const failedRef = useRef<Set<number>>(new Set())
  const queuedSeqsRef = useRef<number[]>([])
  const sessionIdRef = useRef(sessionId)
  const fetchSummaryRef = useRef(options.fetchChangesSummary ?? defaultFetchHostChangesSummary)
  fetchSummaryRef.current = options.fetchChangesSummary ?? defaultFetchHostChangesSummary

  const syncFailedState = useCallback(() => {
    const next = [...failedRef.current]
    setFailedSeqs(prev =>
      prev.length === next.length && prev.every((v, i) => v === next[i]) ? prev : next,
    )
  }, [])

  const pumpQueue = useCallback((targetSessionId: string) => {
    while (
      inFlightRef.current.size < MAX_CONCURRENT_CHANGES_SUMMARY_FETCHES &&
      queuedSeqsRef.current.length > 0
    ) {
      const seq = queuedSeqsRef.current.shift()!
      if (
        sessionIdRef.current !== targetSessionId ||
        settledRef.current.has(seq) ||
        inFlightRef.current.has(seq)
      ) {
        continue
      }
      const controller = new AbortController()
      inFlightRef.current.set(seq, controller)
      // Defer 1 microtask so synchronous StrictMode unmount aborts before issuing network I/O.
      void Promise.resolve()
        .then(() =>
          controller.signal.aborted
            ? undefined
            : fetchSummaryRef.current(targetSessionId, seq, controller.signal),
        )
        .then(
          summary => {
            if (controller.signal.aborted || sessionIdRef.current !== targetSessionId) return
            if (summary) {
              settledRef.current.add(seq)
              failedRef.current.delete(seq)
              syncFailedState()
              setSummaries(prev => (prev[seq] === summary ? prev : { ...prev, [seq]: summary }))
            } else {
              // Treat null / non-2xx as retryable rather than permanently pinning in `pending`.
              failedRef.current.add(seq)
              syncFailedState()
            }
          },
          () => {
            if (controller.signal.aborted || sessionIdRef.current !== targetSessionId) return
            failedRef.current.add(seq)
            syncFailedState()
          },
        )
        .finally(() => {
          if (inFlightRef.current.get(seq) === controller) {
            inFlightRef.current.delete(seq)
          }
          if (sessionIdRef.current === targetSessionId && !controller.signal.aborted) {
            pumpQueue(targetSessionId)
          }
        })
    }
  }, [syncFailedState])

  // Abort all in-flight requests and clear per-session caches on session switch or unmount.
  useEffect(() => {
    sessionIdRef.current = sessionId
    settledRef.current.clear()
    failedRef.current.clear()
    queuedSeqsRef.current = []
    setSummaries({})
    setFailedSeqs([])
    const requests = inFlightRef.current
    return () => {
      for (const request of requests.values()) request.abort()
      requests.clear()
      queuedSeqsRef.current = []
    }
  }, [sessionId])

  useEffect(() => {
    // Prioritize newest turns first when loading long sessions under the concurrency cap.
    const nextQueue: number[] = []
    const seenInQueue = new Set<number>()
    for (let i = announcements.length - 1; i >= 0; i -= 1) {
      const seq = announcements[i]!.seq
      if (
        settledRef.current.has(seq) ||
        inFlightRef.current.has(seq) ||
        failedRef.current.has(seq) ||
        seenInQueue.has(seq)
      ) {
        continue
      }
      seenInQueue.add(seq)
      nextQueue.push(seq)
    }
    queuedSeqsRef.current = nextQueue
    pumpQueue(sessionId)
  }, [announcements, sessionId, retryEpoch, pumpQueue])

  const retryFailed = useCallback(() => {
    if (failedRef.current.size === 0) return
    failedRef.current.clear()
    syncFailedState()
    setRetryEpoch(n => n + 1)
  }, [syncFailedState])

  const files = useMemo(() => {
    const extracted = extractChangedFilesFromDeliverables({
      timeline,
      events,
      summariesBySeq: summaries,
      workspaceCwd,
    })
    const extra = options.getChangedFiles?.(sessionId) ?? projection ?? EMPTY_CHANGED_FILES
    return normalizeChangedFiles([...extracted, ...extra])
  }, [timeline, events, summaries, workspaceCwd, options, sessionId, projection])

  return {
    files,
    failedCount: failedSeqs.length,
    retryFailed,
  }
}

export function useChangedFiles(ctx: RightWingContextLike, options: RegisterRightWingOptions, props: PanelRuntime) {
  return useChangedFilesState(ctx, options, props).files
}

// Share a request for a given session/owner/revision across simultaneous Chat Views.
// Reads start in effects only. A last release expires the promise after React's synchronous
// StrictMode effect replay, without retaining closed sessions or a background timer.
function createSharedRead<T>() {
  const requests = new Map<string, { users: number; promise: Promise<T> }>()
  return function useRead(scope: string | null, revision: string, load: () => Promise<T>) {
    const [attempt, setAttempt] = useState(0)
    const key = JSON.stringify([scope, revision, attempt])
    const [result, setResult] = useState<{ scope: string; key: string; value?: T; error?: string }>()
    const start = useEffectEvent(async () => load())
    useEffect(() => {
      if (!scope) {
        setResult(undefined)
        return
      }
      const request = requests.get(key) ?? { users: 0, promise: start() }
      request.users += 1
      requests.set(key, request)
      let current = true
      void request.promise.then(
        value => { if (current) setResult({ scope, key, value }) },
        error => { if (current) setResult({ scope, key, error: String(error) || 'Error' }) },
      )
      return () => {
        current = false
        request.users -= 1
        if (!request.users) queueMicrotask(() => {
          if (!request.users) requests.delete(key)
        })
      }
    }, [key, scope])
    return {
      value: result?.scope === scope ? result?.value : undefined,
      loading: Boolean(scope && result?.key !== key),
      error: result?.key === key ? result.error : undefined,
      retry: () => setAttempt(n => n + 1),
    }
  }
}

// A committed system message replaces preview memory even when memory.revision did not
// change and the chat projection already contains non-system nodes.
function systemSignal(events: readonly WingSessionEventLike[]): string {
  const seen = new Set<number>()
  const signal: string[] = []
  for (const event of events) {
    if (event?.type !== 'system/message') continue
    if (event.seq !== undefined) {
      if (seen.has(event.seq)) continue
      seen.add(event.seq)
    }
    const content = event.data?.message?.content
    const length = Array.isArray(content) ? content.reduce((sum, block) => sum + (block?.text?.length ?? 0), 0) : 0
    signal.push(`${event.seq}:${length}`)
  }
  return signal.join(',')
}

export function createSessionMemoryHook(ctx: RightWingContextLike, options: RegisterRightWingOptions) {
  const useOpening = createSharedRead<ApsisSessionOpeningMemoryLike>()
  const useSaved = createSharedRead<readonly ApsisSessionMemoryItemLike[]>()
  return function useSessionMemory(props: PanelRuntime) {
    const { sessionId } = props
    const clients = readApsisClients(ctx)
    const client = clients.memory
    const memorySnapshot = useApsisStore(client?.store)
    const agentsSnapshot = useApsisStore(clients.agentProfile?.store)
    const events = useSessionEvents(ctx, options, props)
    const sessions = useSessionList(options, props)
    const { agentId, profileFound } = resolveSessionAgentView({ sessionId, agentsSnapshot, memorySnapshot })
    const mode = resolveSessionMemoryView({ sessionId, memorySnapshot })
    const bound = lookupBySessionId(agentsSnapshot?.sessions, sessionId)?.agentId?.trim() ||
      lookupBySessionId(memorySnapshot?.sessionAgents, sessionId)?.trim()
    const hint = bound ? null : agentId
    const group = includesSessionId(memorySnapshot?.groupSessionIds, sessionId) ||
      lookupBySessionId(memorySnapshot?.sessionModeReasons, sessionId) === 'group'
    const notice: OpeningNotice | undefined = memorySnapshot?.enabled === false ? 'disabled'
      : mode.mode === 'incognito' ? 'incognito' : group ? 'group_ephemeral' : undefined
    const waitingForPolicy = Boolean(client && !memorySnapshot)
    const revision = computeMemoryRefreshKey(memorySnapshot, agentId, sessionId)
    const signal = useMemo(() => systemSignal(events), [events])
    // Include visibility in the identity checked during render, not just the effect.
    // A late result for a previous partner or privacy mode can never be shown.
    const scope = JSON.stringify([sessionId, agentId, hint, mode.mode, mode.reason, memorySnapshot?.sharePublicFacts])
    const opening = useOpening(
      !waitingForPolicy && !notice && client?.getSessionOpeningMemory ? scope : null,
      revision + '|' + signal,
      () => client!.getSessionOpeningMemory!(sessionId, hint ? { agentId: hint } : {}),
    )
    const saved = useSaved(
      !waitingForPolicy && client?.listSessionItems ? JSON.stringify([sessionId, agentId]) : null,
      revision,
      () => client!.listSessionItems!(sessionId, agentId ? { agentId } : {}),
    )
    const snapshot = opening.value
    const matches = snapshot && normalizeApsisSessionId(snapshot.sessionId) === normalizeApsisSessionId(sessionId) &&
      !(bound && agentId && snapshot.agentId && agentId !== snapshot.agentId)
    const recalled = useMemo(() => aggregateRecalledMemories(events), [events])
    const items = useMemo(() => normalizeSavedMemoryItems(saved.value, agentId), [saved.value, agentId])
    const handoff = useMemo(() => resolveHandoffAnchor({ sessionId, agentsSnapshot, events }),
      [sessionId, agentsSnapshot, events])
    const writable = mode.availability === 'ready' && mode.mode === 'write' &&
      !mode.isPendingDelete && !mode.isForkReadonly && !notice
    return {
      data: { opening: !notice && matches ? snapshot : null, recalled, saved: items },
      sessions, notice, handoff,
      openingLoading: opening.loading || (waitingForPolicy && Boolean(client?.getSessionOpeningMemory)),
      openingError: opening.error,
      onRetryOpeningMemory: opening.retry,
      memoryLoading: saved.loading || (waitingForPolicy && Boolean(client?.listSessionItems)),
      memoryError: saved.error,
      onRetryLoadMemory: saved.retry,
      onForgetMemory: writable && client?.forgetItem
        ? (id: string, target: { agentId?: string; scope: 'agent' | 'shared'; expectedText: string }) =>
          client.forgetItem!(id, { ...target, sessionId })
        : undefined,
      partner: profileFound ? agentId : null,
    }
  }
}
