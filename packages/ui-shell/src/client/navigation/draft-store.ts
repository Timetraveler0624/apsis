import { normalizeApsisSessionId } from '../chat/apsis-stores.js'
import type { HostObservable } from '../shell/layout-store.js'

/** Persisted Apsis-owned draft bucket key (Home partner/workspace drafts + Lounge room drafts). */
export const APSIS_DRAFTS_STORAGE_KEY = 'apsis.drafts.v1'

/** Upstream DSH `dsh-client-ui-conversation` per-session persisted store prefix. */
export const DSH_CONVERSATION_STORAGE_PREFIX = 'dsh.conversation.'

const MAX_ENTRIES_PER_BUCKET = 120
const MAX_DRAFT_CHARS = 32_768
const DEFAULT_AGENT_KEY = 'default'
const DEFAULT_WORKSPACE_KEY = '__default__'

export interface DraftStorageLike {
  readonly length?: number
  key?(index: number): string | null
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface DraftWindowLike {
  addEventListener?(type: string, listener: (event: StorageEvent) => void): void
  removeEventListener?(type: string, listener: (event: StorageEvent) => void): void
}

export interface HomeDraftWorkspaceContext {
  readonly workspaceId?: string | null
  readonly cwd?: string | null
}

interface PersistedDraftEntry {
  readonly text: string
  readonly updatedAt: number
}

interface PersistedDraftPayload {
  readonly version: 1
  readonly home: Record<string, PersistedDraftEntry>
  readonly lounge: Record<string, PersistedDraftEntry>
}

export interface DshStoredDraftReading {
  readonly text: string
  readonly hasContent: boolean
}

export interface ApsisDraftStoreSnapshot {
  readonly version: number
  /** Normalized single-chat session IDs currently holding non-empty unsent drafts. */
  readonly sessionDraftIds: ReadonlySet<string>
  /** Normalized Lounge group-room session IDs currently holding non-empty unsent drafts. */
  readonly loungeDraftIds: ReadonlySet<string>
  /** Count of persisted non-empty Home (partner × workspace) drafts. */
  readonly homeDraftCount: number
}

export interface ApsisDraftStore {
  readonly state: HostObservable<ApsisDraftStoreSnapshot>
  getSnapshot(): ApsisDraftStoreSnapshot
  /** Checks whether a single-chat session currently has an unsent draft (tolerant of `^s_` prefix). */
  hasSessionDraft(sessionId: string | null | undefined): boolean
  /** Reads the current plain-text draft for a single-chat session (live cache first, then DSH storage). */
  getSessionDraftText(sessionId: string | null | undefined): string
  /**
   * Records live single-chat composer state observed from DSH `useInput` without overwriting
   * DSH's structured `DraftSnapshot` (chips / quotes / commands) in `localStorage`.
   */
  reportLiveSessionDraft(
    sessionId: string,
    text: string,
    hasAttachments?: boolean,
  ): void
  /**
   * Writes a single-chat draft edited outside DSH `InputBar` (e.g. Star Atlas floating window)
   * and mirrors it cleanly into `dsh.conversation.<sessionId>` while preserving its `view` preference.
   */
  setSessionDraft(sessionId: string, text: string): void
  /** Clears a single-chat session draft (e.g. after session deletion). */
  clearSessionDraft(sessionId: string, options?: { readonly removeStorage?: boolean }): void
  /** Reads a persisted Home blank-session draft by `(agentId, workspace)`. */
  getHomeDraft(
    agentId?: string | null,
    workspace?: HomeDraftWorkspaceContext | null,
  ): string | undefined
  /** Reads a persisted Home blank-session draft by pre-built composite key. */
  getHomeDraftByKey(homeKey: string): string | undefined
  /** Returns true when at least one Home draft entry is stored. */
  hasAnyHomeDraft(): boolean
  /** Saves (or clears when empty/whitespace) a Home blank-session draft by `(agentId, workspace)`. */
  setHomeDraft(
    agentId: string | null | undefined,
    workspace: HomeDraftWorkspaceContext | null | undefined,
    text: string,
  ): void
  /** Saves (or clears when empty/whitespace) a Home blank-session draft by pre-built composite key. */
  setHomeDraftByKey(homeKey: string, text: string): void
  /** Removes a persisted Home draft entry by composite key. */
  clearHomeDraftByKey(homeKey: string): void
  /** Checks whether a Lounge group room has a non-empty persisted draft. */
  hasLoungeDraft(roomSessionId: string | null | undefined): boolean
  /** Reads the persisted draft for a Lounge group room (empty string if none). */
  getLoungeDraft(roomSessionId: string | null | undefined): string
  /** Saves (or clears when empty/whitespace) a Lounge group room draft. */
  setLoungeDraft(roomSessionId: string, text: string): void
  /** Removes a Lounge group room draft. */
  clearLoungeDraft(roomSessionId: string): void
  /** Re-reads both Apsis and DSH draft keys from `localStorage`. */
  syncFromStorage(): void
  /** Removes listeners & detaches cross-tab storage hooks cleanly (zero residue). */
  dispose(): void
}

function getDefaultStorage(): DraftStorageLike | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined
  } catch {
    return undefined
  }
}

function getDefaultWindow(): DraftWindowLike | undefined {
  return typeof window !== 'undefined' ? window : undefined
}

function clampDraftText(raw: string): string {
  if (raw.length <= MAX_DRAFT_CHARS) return raw
  return raw.slice(0, MAX_DRAFT_CHARS)
}

function hasVisibleDraftText(text: string): boolean {
  return text.trim().length > 0
}

/**
 * Normalizes a Home composer workspace context (`workspaceId` preferred over normalized `cwd`).
 */
export function normalizeDraftWorkspaceKey(
  workspace?: HomeDraftWorkspaceContext | null,
): string {
  const wsId = typeof workspace?.workspaceId === 'string' ? workspace.workspaceId.trim() : ''
  if (wsId.length > 0) {
    return `ws:${wsId}`
  }
  const rawCwd = typeof workspace?.cwd === 'string' ? workspace.cwd.trim() : ''
  if (rawCwd.length > 0) {
    const cleanPath = rawCwd.replace(/\\+/g, '/').replace(/\/+$/u, '')
    if (cleanPath.length > 0) {
      const normalized = /^[A-Za-z]:\//.test(cleanPath) ? cleanPath.toLowerCase() : cleanPath
      return `cwd:${normalized}`
    }
  }
  return DEFAULT_WORKSPACE_KEY
}

/**
 * Builds a collision-free composite storage key for an unsent Home blank-session draft.
 */
export function buildHomeDraftKey(
  agentId?: string | null,
  workspace?: HomeDraftWorkspaceContext | null,
): string {
  const cleanAgent =
    typeof agentId === 'string' && agentId.trim().length > 0 ? agentId.trim() : DEFAULT_AGENT_KEY
  const wsKey = normalizeDraftWorkspaceKey(workspace)
  return `${encodeURIComponent(cleanAgent)}::${encodeURIComponent(wsKey)}`
}

function candidateDshStorageKeys(sessionId: string): readonly string[] {
  const raw = sessionId.trim()
  if (!raw) return []
  const norm = normalizeApsisSessionId(raw)
  const keys = new Set<string>([`${DSH_CONVERSATION_STORAGE_PREFIX}${raw}`])
  if (norm) {
    keys.add(`${DSH_CONVERSATION_STORAGE_PREFIX}${norm}`)
    keys.add(`${DSH_CONVERSATION_STORAGE_PREFIX}s_${norm}`)
  }
  return [...keys]
}

/**
 * Parses a raw `localStorage['dsh.conversation.<sessionId>']` JSON payload into plain text
 * and an accurate `hasContent` flag (handling both legacy plain strings and structured
 * `DraftSnapshot` objects containing text, references, quotes, or claimed commands).
 */
export function extractDshStoredDraft(rawJson: string | null | undefined): DshStoredDraftReading | null {
  if (typeof rawJson !== 'string' || rawJson.length === 0) return null
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (typeof parsed !== 'object' || parsed === null || !('draft' in parsed)) return null
    const draftVal = (parsed as { readonly draft?: unknown }).draft
    if (typeof draftVal === 'string') {
      return {
        text: draftVal,
        hasContent: hasVisibleDraftText(draftVal),
      }
    }
    if (typeof draftVal === 'object' && draftVal !== null) {
      const rec = draftVal as {
        readonly text?: unknown
        readonly references?: unknown
        readonly quotes?: unknown
        readonly command?: { readonly token?: unknown } | null
      }
      const text = typeof rec.text === 'string' ? rec.text : ''
      const hasRefs = Array.isArray(rec.references) && rec.references.length > 0
      const hasQuotes = Array.isArray(rec.quotes) && rec.quotes.length > 0
      const hasCmd =
        typeof rec.command?.token === 'string' && rec.command.token.trim().length > 0
      return {
        text,
        hasContent: hasVisibleDraftText(text) || hasRefs || hasQuotes || hasCmd,
      }
    }
    return null
  } catch {
    return null
  }
}

/**
 * Reads a single-chat session's persisted draft from DSH's `dsh.conversation.<sessionId>` entry.
 */
export function readDshConversationDraft(
  sessionId: string,
  storage: DraftStorageLike | undefined = getDefaultStorage(),
): DshStoredDraftReading {
  if (!storage) return { text: '', hasContent: false }
  const keys = candidateDshStorageKeys(sessionId)
  for (const key of keys) {
    try {
      const raw = storage.getItem(key)
      if (raw === null) continue
      const extracted = extractDshStoredDraft(raw)
      if (extracted) return extracted
    } catch {
      // Ignore storage access errors.
    }
  }
  return { text: '', hasContent: false }
}

/**
 * Updates DSH's `dsh.conversation.<sessionId>` draft text while preserving its persisted `view`
 * and `viewRequest` fields (and cleanly deleting empty default records).
 */
export function writeDshConversationDraftText(
  sessionId: string,
  text: string,
  storage: DraftStorageLike | undefined = getDefaultStorage(),
): void {
  const rawId = sessionId.trim()
  if (!storage || !rawId) return
  const clamped = clampDraftText(text)
  const keys = candidateDshStorageKeys(rawId)
  let targetKey = `${DSH_CONVERSATION_STORAGE_PREFIX}${rawId}`
  let existingObj: Record<string, unknown> | null = null

  for (const key of keys) {
    try {
      const raw = storage.getItem(key)
      if (raw === null) continue
      targetKey = key
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        existingObj = { ...(parsed as Record<string, unknown>) }
      }
      break
    } catch {
      // Fall back to fresh object on malformed JSON.
    }
  }

  try {
    if (!hasVisibleDraftText(clamped)) {
      const hasViewPref =
        existingObj !== null &&
        ((typeof existingObj.view === 'string' && existingObj.view.length > 0) ||
          existingObj.viewRequest != null)
      if (!hasViewPref) {
        for (const key of keys) {
          storage.removeItem(key)
        }
        return
      }
      storage.setItem(targetKey, JSON.stringify({ ...existingObj, draft: '' }))
      return
    }

    const nextObj: Record<string, unknown> = existingObj
      ? { ...existingObj, draft: clamped }
      : { draft: clamped, view: null, viewRequest: null }
    storage.setItem(targetKey, JSON.stringify(nextObj))
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

/**
 * Removes all `dsh.conversation.*` storage variants for a deleted session.
 */
export function removeDshConversationDraft(
  sessionId: string,
  storage: DraftStorageLike | undefined = getDefaultStorage(),
): void {
  if (!storage) return
  for (const key of candidateDshStorageKeys(sessionId)) {
    try {
      storage.removeItem(key)
    } catch {
      // Ignore storage removal errors.
    }
  }
}

function scanDshDraftSessionIds(storage: DraftStorageLike | undefined): Set<string> {
  const found = new Set<string>()
  if (!storage || typeof storage.key !== 'function' || typeof storage.length !== 'number') {
    return found
  }
  try {
    const total = storage.length
    for (let i = 0; i < total; i += 1) {
      const key = storage.key(i)
      if (!key || !key.startsWith(DSH_CONVERSATION_STORAGE_PREFIX)) continue
      const rawSessionId = key.slice(DSH_CONVERSATION_STORAGE_PREFIX.length)
      const norm = normalizeApsisSessionId(rawSessionId)
      if (!norm) continue
      const extracted = extractDshStoredDraft(storage.getItem(key))
      if (extracted?.hasContent) {
        found.add(norm)
      }
    }
  } catch {
    // Ignore storage enumeration failures.
  }
  return found
}

function sanitizeBucket(
  rawBucket: unknown,
): Record<string, PersistedDraftEntry> {
  const result: Record<string, PersistedDraftEntry> = {}
  if (typeof rawBucket !== 'object' || rawBucket === null || Array.isArray(rawBucket)) {
    return result
  }
  const entries: Array<readonly [string, PersistedDraftEntry]> = []
  for (const [key, val] of Object.entries(rawBucket as Record<string, unknown>)) {
    if (!key) continue
    if (typeof val === 'string') {
      if (hasVisibleDraftText(val)) {
        entries.push([key, { text: clampDraftText(val), updatedAt: 0 }])
      }
      continue
    }
    if (typeof val === 'object' && val !== null) {
      const rec = val as { readonly text?: unknown; readonly updatedAt?: unknown }
      if (typeof rec.text === 'string' && hasVisibleDraftText(rec.text)) {
        const ts =
          typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0
        entries.push([key, { text: clampDraftText(rec.text), updatedAt: ts }])
      }
    }
  }
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
  for (const [k, v] of entries.slice(0, MAX_ENTRIES_PER_BUCKET)) {
    result[k] = v
  }
  return result
}

function readApsisDraftPayload(
  storage: DraftStorageLike | undefined,
): PersistedDraftPayload {
  const empty: PersistedDraftPayload = { version: 1, home: {}, lounge: {} }
  if (!storage) return empty
  try {
    const raw = storage.getItem(APSIS_DRAFTS_STORAGE_KEY)
    if (!raw) return empty
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return empty
    const rec = parsed as { readonly home?: unknown; readonly lounge?: unknown }
    return {
      version: 1,
      home: sanitizeBucket(rec.home),
      lounge: sanitizeBucket(rec.lounge),
    }
  } catch {
    return empty
  }
}

function pruneBucketInPlace(bucket: Record<string, PersistedDraftEntry>): void {
  const keys = Object.keys(bucket)
  if (keys.length <= MAX_ENTRIES_PER_BUCKET) return
  const sorted = keys.sort((a, b) => (bucket[b]?.updatedAt ?? 0) - (bucket[a]?.updatedAt ?? 0))
  for (const dropKey of sorted.slice(MAX_ENTRIES_PER_BUCKET)) {
    delete bucket[dropKey]
  }
}

function writeApsisDraftPayload(
  payload: PersistedDraftPayload,
  storage: DraftStorageLike | undefined,
): void {
  if (!storage) return
  try {
    const homeKeys = Object.keys(payload.home)
    const loungeKeys = Object.keys(payload.lounge)
    if (homeKeys.length === 0 && loungeKeys.length === 0) {
      storage.removeItem(APSIS_DRAFTS_STORAGE_KEY)
      return
    }
    storage.setItem(APSIS_DRAFTS_STORAGE_KEY, JSON.stringify(payload))
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const item of a) {
    if (!b.has(item)) return false
  }
  return true
}

/**
 * Creates a reactive, zero-polling, quota-safe persistent draft store coordinating:
 * 1. Existing single-chat session drafts (observing DSH `dsh.conversation.<sessionId>` + live updates);
 * 2. Unsent Home new-session drafts isolated per `(agentId, workspace)` context;
 * 3. Lounge group-chat room drafts isolated per room `sessionId`.
 */
export function createApsisDraftStore(options?: {
  readonly storage?: DraftStorageLike
  readonly win?: DraftWindowLike
  readonly now?: () => number
}): ApsisDraftStore {
  const resolveStorage = (): DraftStorageLike | undefined =>
    options?.storage ?? getDefaultStorage()
  const win = options?.win ?? getDefaultWindow()
  const nowFn = options?.now ?? (() => Date.now())

  let payload: PersistedDraftPayload = readApsisDraftPayload(resolveStorage())
  let sessionDraftIds = scanDshDraftSessionIds(resolveStorage())
  const liveSessionTextCache = new Map<string, string>()
  let version = 1
  let disposed = false

  const buildSnapshot = (): ApsisDraftStoreSnapshot => ({
    version,
    sessionDraftIds: new Set(sessionDraftIds),
    loungeDraftIds: new Set(Object.keys(payload.lounge)),
    homeDraftCount: Object.keys(payload.home).length,
  })

  let currentSnapshot: ApsisDraftStoreSnapshot = buildSnapshot()
  const listeners = new Set<() => void>()

  const emit = (): void => {
    version += 1
    currentSnapshot = buildSnapshot()
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  const persistPayload = (): void => {
    pruneBucketInPlace(payload.home)
    pruneBucketInPlace(payload.lounge)
    writeApsisDraftPayload(payload, resolveStorage())
  }

  const syncFromStorage = (): void => {
    if (disposed) return
    const storage = resolveStorage()
    const nextPayload = readApsisDraftPayload(storage)
    const nextSessionIds = scanDshDraftSessionIds(storage)

    const prevLoungeIds = new Set(Object.keys(payload.lounge))
    const nextLoungeIds = new Set(Object.keys(nextPayload.lounge))
    const prevHomeKeys = Object.keys(payload.home)
    const nextHomeKeys = Object.keys(nextPayload.home)

    const homeChanged =
      prevHomeKeys.length !== nextHomeKeys.length ||
      nextHomeKeys.some(k => payload.home[k]?.text !== nextPayload.home[k]?.text)
    const loungeChanged =
      !setsEqual(prevLoungeIds, nextLoungeIds) ||
      [...nextLoungeIds].some(k => payload.lounge[k]?.text !== nextPayload.lounge[k]?.text)
    const sessionsChanged = !setsEqual(sessionDraftIds, nextSessionIds)

    payload = nextPayload
    sessionDraftIds = nextSessionIds
    liveSessionTextCache.clear()

    if (homeChanged || loungeChanged || sessionsChanged) {
      emit()
    }
  }

  const onStorageEvent = (event: StorageEvent): void => {
    if (disposed) return
    const key = event.key
    if (
      key === null ||
      key === APSIS_DRAFTS_STORAGE_KEY ||
      key.startsWith(DSH_CONVERSATION_STORAGE_PREFIX)
    ) {
      syncFromStorage()
    }
  }

  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('storage', onStorageEvent)
  }

  const state: HostObservable<ApsisDraftStoreSnapshot> = {
    getSnapshot: () => currentSnapshot,
    subscribe(listener: () => void) {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  return {
    state,
    getSnapshot: () => currentSnapshot,

    hasSessionDraft(sessionId: string | null | undefined): boolean {
      if (!sessionId) return false
      const norm = normalizeApsisSessionId(sessionId)
      return norm.length > 0 && currentSnapshot.sessionDraftIds.has(norm)
    },

    getSessionDraftText(sessionId: string | null | undefined): string {
      if (!sessionId) return ''
      const norm = normalizeApsisSessionId(sessionId)
      if (!norm) return ''
      const cached = liveSessionTextCache.get(norm)
      if (cached !== undefined) return cached
      return readDshConversationDraft(sessionId, resolveStorage()).text
    },

    reportLiveSessionDraft(sessionId: string, text: string, hasAttachments = false): void {
      if (disposed) return
      const norm = normalizeApsisSessionId(sessionId)
      if (!norm) return
      const clamped = clampDraftText(text)
      const hasContent = hasVisibleDraftText(clamped) || Boolean(hasAttachments)
      const prevCached = liveSessionTextCache.get(norm)
      const prevHas = sessionDraftIds.has(norm)

      if (hasContent) {
        liveSessionTextCache.set(norm, clamped)
        sessionDraftIds.add(norm)
      } else {
        liveSessionTextCache.delete(norm)
        sessionDraftIds.delete(norm)
      }

      if (prevHas !== hasContent || prevCached !== (hasContent ? clamped : undefined)) {
        emit()
      }
    },

    setSessionDraft(sessionId: string, text: string): void {
      if (disposed) return
      const norm = normalizeApsisSessionId(sessionId)
      if (!norm) return
      const clamped = clampDraftText(text)
      const hasContent = hasVisibleDraftText(clamped)

      writeDshConversationDraftText(sessionId, clamped, resolveStorage())

      const prevCached = liveSessionTextCache.get(norm)
      const prevHas = sessionDraftIds.has(norm)
      if (hasContent) {
        liveSessionTextCache.set(norm, clamped)
        sessionDraftIds.add(norm)
      } else {
        liveSessionTextCache.delete(norm)
        sessionDraftIds.delete(norm)
      }

      if (prevHas !== hasContent || prevCached !== (hasContent ? clamped : undefined)) {
        emit()
      }
    },

    clearSessionDraft(sessionId: string, opts?: { readonly removeStorage?: boolean }): void {
      if (disposed) return
      const norm = normalizeApsisSessionId(sessionId)
      if (!norm) return
      if (opts?.removeStorage !== false) {
        removeDshConversationDraft(sessionId, resolveStorage())
      }
      const hadCache = liveSessionTextCache.delete(norm)
      const hadSet = sessionDraftIds.delete(norm)
      if (hadCache || hadSet) {
        emit()
      }
    },

    getHomeDraft(agentId?: string | null, workspace?: HomeDraftWorkspaceContext | null): string | undefined {
      return payload.home[buildHomeDraftKey(agentId, workspace)]?.text
    },

    getHomeDraftByKey(homeKey: string): string | undefined {
      if (!homeKey) return undefined
      return payload.home[homeKey]?.text
    },

    hasAnyHomeDraft(): boolean {
      return Object.keys(payload.home).length > 0
    },

    setHomeDraft(
      agentId: string | null | undefined,
      workspace: HomeDraftWorkspaceContext | null | undefined,
      text: string,
    ): void {
      this.setHomeDraftByKey(buildHomeDraftKey(agentId, workspace), text)
    },

    setHomeDraftByKey(homeKey: string, text: string): void {
      if (disposed || !homeKey) return
      const clamped = clampDraftText(text)
      if (!hasVisibleDraftText(clamped)) {
        this.clearHomeDraftByKey(homeKey)
        return
      }
      const prev = payload.home[homeKey]
      if (prev && prev.text === clamped) return
      payload = {
        ...payload,
        home: {
          ...payload.home,
          [homeKey]: { text: clamped, updatedAt: nowFn() },
        },
      }
      persistPayload()
      emit()
    },

    clearHomeDraftByKey(homeKey: string): void {
      if (disposed || !homeKey || !(homeKey in payload.home)) return
      const nextHome = { ...payload.home }
      delete nextHome[homeKey]
      payload = { ...payload, home: nextHome }
      persistPayload()
      emit()
    },

    hasLoungeDraft(roomSessionId: string | null | undefined): boolean {
      if (!roomSessionId) return false
      const norm = normalizeApsisSessionId(roomSessionId)
      return norm.length > 0 && currentSnapshot.loungeDraftIds.has(norm)
    },

    getLoungeDraft(roomSessionId: string | null | undefined): string {
      if (!roomSessionId) return ''
      const norm = normalizeApsisSessionId(roomSessionId)
      if (!norm) return ''
      return payload.lounge[norm]?.text ?? ''
    },

    setLoungeDraft(roomSessionId: string, text: string): void {
      if (disposed) return
      const norm = normalizeApsisSessionId(roomSessionId)
      if (!norm) return
      const clamped = clampDraftText(text)
      if (!hasVisibleDraftText(clamped)) {
        this.clearLoungeDraft(roomSessionId)
        return
      }
      const prev = payload.lounge[norm]
      if (prev && prev.text === clamped) return
      payload = {
        ...payload,
        lounge: {
          ...payload.lounge,
          [norm]: { text: clamped, updatedAt: nowFn() },
        },
      }
      persistPayload()
      emit()
    },

    clearLoungeDraft(roomSessionId: string): void {
      if (disposed) return
      const norm = normalizeApsisSessionId(roomSessionId)
      if (!norm || !(norm in payload.lounge)) return
      const nextLounge = { ...payload.lounge }
      delete nextLounge[norm]
      payload = { ...payload, lounge: nextLounge }
      persistPayload()
      emit()
    },

    syncFromStorage,

    dispose(): void {
      if (disposed) return
      disposed = true
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('storage', onStorageEvent)
      }
      listeners.clear()
      liveSessionTextCache.clear()
    },
  }
}

let sharedDraftStore: ApsisDraftStore | null = null

/**
 * Fallback shared singleton used by standalone/storybook mounts when no explicit `draftStore`
 * instance is injected from `apply()`.
 */
export function getSharedApsisDraftStore(): ApsisDraftStore {
  if (!sharedDraftStore) {
    sharedDraftStore = createApsisDraftStore()
  }
  return sharedDraftStore
}

/** Test-only helper to reset the shared fallback singleton cleanly between isolated suites. */
export function resetSharedApsisDraftStoreForTests(): void {
  sharedDraftStore?.dispose()
  sharedDraftStore = null
}
