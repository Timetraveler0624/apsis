import { normalizeApsisSessionId } from '../chat/apsis-stores.js'
import type { HostObservable } from '../shell/layout-store.js'

/** Legacy monolithic Apsis draft bucket key (read-only lossless migration source). */
export const APSIS_DRAFTS_STORAGE_KEY = 'apsis.drafts.v1'

/** Per-draft storage key prefix for Home blank-session drafts (`apsis.draft.home.<encodedKey>`). */
export const APSIS_HOME_DRAFT_STORAGE_PREFIX = 'apsis.draft.home.'

/** Per-draft storage key prefix for Lounge room drafts (`apsis.draft.lounge.<encodedRoomId>`). */
export const APSIS_LOUNGE_DRAFT_STORAGE_PREFIX = 'apsis.draft.lounge.'

/** Upstream DSH `dsh-client-ui-conversation` per-session persisted store prefix. */
export const DSH_CONVERSATION_STORAGE_PREFIX = 'dsh.conversation.'

const MAX_ENTRIES_PER_BUCKET = 120
export const MAX_STORED_DRAFTS = MAX_ENTRIES_PER_BUCKET
export const MAX_DRAFT_CHARS = 32_768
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

interface PersistedDraftBuckets {
  home: Record<string, PersistedDraftEntry>
  lounge: Record<string, PersistedDraftEntry>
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

/**
 * Truncates text to at most `maxChars` UTF-16 code units without splitting a UTF-16 surrogate pair
 * (preventing broken trailing high-surrogates when clamping emoji-heavy drafts).
 */
export function clampDraftText(raw: string, maxChars: number = MAX_DRAFT_CHARS): string {
  if (raw.length <= maxChars) return raw
  if (maxChars <= 0) return ''
  let end = maxChars
  const lastCode = raw.charCodeAt(end - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1
  }
  return raw.slice(0, end)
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

export function buildHomeDraftStorageKey(homeKey: string): string {
  return `${APSIS_HOME_DRAFT_STORAGE_PREFIX}${encodeURIComponent(homeKey)}`
}

export function buildLoungeDraftStorageKey(roomSessionId: string): string {
  const norm = normalizeApsisSessionId(roomSessionId)
  return `${APSIS_LOUNGE_DRAFT_STORAGE_PREFIX}${encodeURIComponent(norm)}`
}

function decodeHomeDraftStorageKey(storageKey: string): string | null {
  if (!storageKey.startsWith(APSIS_HOME_DRAFT_STORAGE_PREFIX)) return null
  const encoded = storageKey.slice(APSIS_HOME_DRAFT_STORAGE_PREFIX.length)
  if (!encoded) return null
  try {
    const decoded = decodeURIComponent(encoded)
    return decoded.length > 0 ? decoded : null
  } catch {
    return null
  }
}

function decodeLoungeDraftStorageKey(storageKey: string): string | null {
  if (!storageKey.startsWith(APSIS_LOUNGE_DRAFT_STORAGE_PREFIX)) return null
  const encoded = storageKey.slice(APSIS_LOUNGE_DRAFT_STORAGE_PREFIX.length)
  if (!encoded) return null
  try {
    const norm = normalizeApsisSessionId(decodeURIComponent(encoded))
    return norm.length > 0 ? norm : null
  } catch {
    return null
  }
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

function parseSingleDraftEntry(raw: string | null | undefined): PersistedDraftEntry | null {
  if (typeof raw !== 'string' || raw.length === 0) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'string') {
      return hasVisibleDraftText(parsed) ? { text: clampDraftText(parsed), updatedAt: 0 } : null
    }
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as { readonly text?: unknown; readonly updatedAt?: unknown }
      if (typeof rec.text === 'string' && hasVisibleDraftText(rec.text)) {
        const ts =
          typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0
        return { text: clampDraftText(rec.text), updatedAt: ts }
      }
    }
    return null
  } catch {
    // Plain unquoted string fallback
    return hasVisibleDraftText(raw) ? { text: clampDraftText(raw), updatedAt: 0 } : null
  }
}

function sanitizeLegacyBucket(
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

function writeSingleDraftKey(
  storageKey: string,
  entry: PersistedDraftEntry | null,
  storage: DraftStorageLike | undefined,
): boolean {
  if (!storage) return false
  try {
    if (!entry || !hasVisibleDraftText(entry.text)) {
      storage.removeItem(storageKey)
      return true
    }
    storage.setItem(storageKey, JSON.stringify({ text: entry.text, updatedAt: entry.updatedAt }))
    return true
  } catch {
    // Ignore storage quota or private-mode restrictions.
    return false
  }
}

/**
 * Reads all per-key Home & Lounge drafts from storage and losslessly migrates any legacy
 * monolithic `apsis.drafts.v1` blob into independent per-draft storage keys so concurrent
 * windows editing different drafts never clobber each other (`U01`).
 */
function readAndMigrateApsisDrafts(
  storage: DraftStorageLike | undefined,
): PersistedDraftBuckets {
  const home: Record<string, PersistedDraftEntry> = {}
  const lounge: Record<string, PersistedDraftEntry> = {}
  if (!storage) return { home, lounge }

  // 1. Scan independent per-draft storage keys first (authoritative)
  if (typeof storage.key === 'function' && typeof storage.length === 'number') {
    try {
      const keys: string[] = []
      const total = storage.length
      for (let i = 0; i < total; i += 1) {
        const k = storage.key(i)
        if (k) keys.push(k)
      }
      for (const k of keys) {
        if (k.startsWith(APSIS_HOME_DRAFT_STORAGE_PREFIX)) {
          const homeKey = decodeHomeDraftStorageKey(k)
          if (!homeKey) continue
          const parsed = parseSingleDraftEntry(storage.getItem(k))
          if (parsed) home[homeKey] = parsed
        } else if (k.startsWith(APSIS_LOUNGE_DRAFT_STORAGE_PREFIX)) {
          const roomId = decodeLoungeDraftStorageKey(k)
          if (!roomId) continue
          const parsed = parseSingleDraftEntry(storage.getItem(k))
          if (parsed) lounge[roomId] = parsed
        }
      }
    } catch {
      // Ignore storage enumeration failures.
    }
  }

  // 2. Losslessly migrate legacy monolithic `apsis.drafts.v1` into per-draft keys
  try {
    const legacyRaw = storage.getItem(APSIS_DRAFTS_STORAGE_KEY)
    if (legacyRaw) {
      let migratedAll = true
      try {
        const parsed: unknown = JSON.parse(legacyRaw)
        if (typeof parsed === 'object' && parsed !== null) {
          const rec = parsed as { readonly home?: unknown; readonly lounge?: unknown }
          const legacyHome = sanitizeLegacyBucket(rec.home)
          const legacyLounge = sanitizeLegacyBucket(rec.lounge)

          for (const [homeKey, entry] of Object.entries(legacyHome)) {
            const existing = home[homeKey]
            if (!existing || entry.updatedAt > existing.updatedAt) {
              home[homeKey] = entry
              if (!writeSingleDraftKey(buildHomeDraftStorageKey(homeKey), entry, storage)) {
                migratedAll = false
              }
            }
          }
          for (const [rawRoomId, entry] of Object.entries(legacyLounge)) {
            const roomId = normalizeApsisSessionId(rawRoomId)
            if (!roomId) continue
            const existing = lounge[roomId]
            if (!existing || entry.updatedAt > existing.updatedAt) {
              lounge[roomId] = entry
              if (!writeSingleDraftKey(buildLoungeDraftStorageKey(roomId), entry, storage)) {
                migratedAll = false
              }
            }
          }
        }
      } catch {
        // Malformed legacy blob; remove cleanly below.
      }
      if (migratedAll) {
        storage.removeItem(APSIS_DRAFTS_STORAGE_KEY)
      }
    }
  } catch {
    // Ignore storage access failures.
  }

  pruneBucketToLimit({
    bucket: home,
    prefix: APSIS_HOME_DRAFT_STORAGE_PREFIX,
    decodeKey: decodeHomeDraftStorageKey,
    toStorageKey: buildHomeDraftStorageKey,
    storage,
  })
  pruneBucketToLimit({
    bucket: lounge,
    prefix: APSIS_LOUNGE_DRAFT_STORAGE_PREFIX,
    decodeKey: decodeLoungeDraftStorageKey,
    toStorageKey: buildLoungeDraftStorageKey,
    storage,
  })
  return { home, lounge }
}

function readLiveBucketEntry(
  storage: DraftStorageLike,
  storageKey: string,
): PersistedDraftEntry | null {
  try {
    return parseSingleDraftEntry(storage.getItem(storageKey))
  } catch {
    return null
  }
}

/**
 * Reconciles `bucket` against live `storage` timestamps before enforcing `MAX_ENTRIES_PER_BUCKET`
 * so an older window holding stale in-memory `updatedAt` values never evicts a draft that another
 * window freshly updated or newly wrote (`U01`).
 */
function pruneBucketToLimit(options: {
  readonly bucket: Record<string, PersistedDraftEntry>
  readonly prefix: string
  readonly decodeKey: (storageKey: string) => string | null
  readonly toStorageKey: (key: string) => string
  readonly storage: DraftStorageLike | undefined
  readonly protectedKey?: string
}): void {
  const { bucket, prefix, decodeKey, toStorageKey, storage, protectedKey } = options
  if (Object.keys(bucket).length < MAX_ENTRIES_PER_BUCKET) return

  if (storage) {
    // 1. Refresh every key already known in memory from live storage.
    for (const key of Object.keys(bucket)) {
      if (key === protectedKey) continue
      const liveEntry = readLiveBucketEntry(storage, toStorageKey(key))
      if (!liveEntry) {
        delete bucket[key]
        continue
      }
      const prev = bucket[key]
      if (!prev || liveEntry.updatedAt >= prev.updatedAt) {
        bucket[key] = liveEntry
      }
    }

    // 2. Discover any keys newly created or updated in another window under the same prefix.
    if (typeof storage.key === 'function' && typeof storage.length === 'number') {
      try {
        const storageKeys: string[] = []
        const total = storage.length
        for (let i = 0; i < total; i += 1) {
          const k = storage.key(i)
          if (k && k.startsWith(prefix)) storageKeys.push(k)
        }
        for (const storageKey of storageKeys) {
          const logicalKey = decodeKey(storageKey)
          if (!logicalKey || logicalKey === protectedKey) continue
          const liveEntry = readLiveBucketEntry(storage, storageKey)
          if (!liveEntry) continue
          const existing = bucket[logicalKey]
          if (!existing || liveEntry.updatedAt >= existing.updatedAt) {
            bucket[logicalKey] = liveEntry
          }
        }
      } catch {
        // Ignore storage enumeration failures; direct getItem refreshes above still protect known keys.
      }
    }
  }

  const liveKeys = Object.keys(bucket)
  if (liveKeys.length <= MAX_ENTRIES_PER_BUCKET) return

  const sorted = liveKeys.sort((a, b) => {
    const diff = (bucket[b]?.updatedAt ?? 0) - (bucket[a]?.updatedAt ?? 0)
    if (diff !== 0) return diff
    if (a === protectedKey) return -1
    if (b === protectedKey) return 1
    return 0
  })

  for (const dropKey of sorted.slice(MAX_ENTRIES_PER_BUCKET)) {
    if (dropKey === protectedKey) continue
    if (storage) {
      const latest = readLiveBucketEntry(storage, toStorageKey(dropKey))
      const expectedTs = bucket[dropKey]?.updatedAt ?? 0
      if (latest && latest.updatedAt > expectedTs) {
        bucket[dropKey] = latest
        continue
      }
    }
    delete bucket[dropKey]
    writeSingleDraftKey(toStorageKey(dropKey), null, storage)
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
 * 2. Unsent Home new-session drafts isolated per `(agentId, workspace)` storage key;
 * 3. Lounge group-chat room drafts isolated per room `sessionId` storage key.
 *
 * Each Home and Lounge draft lives under its own storage key (`apsis.draft.home.<encodedKey>` /
 * `apsis.draft.lounge.<encodedRoomId>`) so concurrent windows editing different drafts never
 * overwrite each other and cross-window `storage` events apply incremental updates cleanly.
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

  let buckets: PersistedDraftBuckets = readAndMigrateApsisDrafts(resolveStorage())
  let sessionDraftIds = scanDshDraftSessionIds(resolveStorage())
  const liveSessionTextCache = new Map<string, string>()
  let version = 1
  let disposed = false

  const buildSnapshot = (): ApsisDraftStoreSnapshot => ({
    version,
    sessionDraftIds: new Set(sessionDraftIds),
    loungeDraftIds: new Set(Object.keys(buckets.lounge)),
    homeDraftCount: Object.keys(buckets.home).length,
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

  const syncFromStorage = (): void => {
    if (disposed) return
    const storage = resolveStorage()
    const nextBuckets = readAndMigrateApsisDrafts(storage)
    const nextSessionIds = scanDshDraftSessionIds(storage)

    const prevLoungeIds = new Set(Object.keys(buckets.lounge))
    const nextLoungeIds = new Set(Object.keys(nextBuckets.lounge))
    const prevHomeKeys = Object.keys(buckets.home)
    const nextHomeKeys = Object.keys(nextBuckets.home)

    const homeChanged =
      prevHomeKeys.length !== nextHomeKeys.length ||
      nextHomeKeys.some(k => buckets.home[k]?.text !== nextBuckets.home[k]?.text)
    const loungeChanged =
      !setsEqual(prevLoungeIds, nextLoungeIds) ||
      [...nextLoungeIds].some(k => buckets.lounge[k]?.text !== nextBuckets.lounge[k]?.text)
    const sessionsChanged = !setsEqual(sessionDraftIds, nextSessionIds)

    buckets = nextBuckets
    sessionDraftIds = nextSessionIds
    liveSessionTextCache.clear()

    if (homeChanged || loungeChanged || sessionsChanged) {
      emit()
    }
  }

  const syncSingleHomeKey = (storageKey: string, eventNewValue?: string | null): void => {
    const homeKey = decodeHomeDraftStorageKey(storageKey)
    if (!homeKey) return
    const storage = resolveStorage()
    const raw =
      storage !== undefined
        ? storage.getItem(storageKey)
        : (eventNewValue ?? null)
    const nextEntry = parseSingleDraftEntry(raw)
    const prevEntry = buckets.home[homeKey]
    if (!nextEntry) {
      if (!prevEntry) return
      const nextHome = { ...buckets.home }
      delete nextHome[homeKey]
      buckets = { ...buckets, home: nextHome }
      emit()
      return
    }
    if (prevEntry && prevEntry.text === nextEntry.text && prevEntry.updatedAt === nextEntry.updatedAt) {
      return
    }
    buckets = {
      ...buckets,
      home: { ...buckets.home, [homeKey]: nextEntry },
    }
    emit()
  }

  const syncSingleLoungeKey = (storageKey: string, eventNewValue?: string | null): void => {
    const roomId = decodeLoungeDraftStorageKey(storageKey)
    if (!roomId) return
    const storage = resolveStorage()
    const raw =
      storage !== undefined
        ? storage.getItem(storageKey)
        : (eventNewValue ?? null)
    const nextEntry = parseSingleDraftEntry(raw)
    const prevEntry = buckets.lounge[roomId]
    if (!nextEntry) {
      if (!prevEntry) return
      const nextLounge = { ...buckets.lounge }
      delete nextLounge[roomId]
      buckets = { ...buckets, lounge: nextLounge }
      emit()
      return
    }
    if (prevEntry && prevEntry.text === nextEntry.text && prevEntry.updatedAt === nextEntry.updatedAt) {
      return
    }
    buckets = {
      ...buckets,
      lounge: { ...buckets.lounge, [roomId]: nextEntry },
    }
    emit()
  }

  const syncSingleDshKey = (storageKey: string, eventNewValue?: string | null): void => {
    const rawSessionId = storageKey.slice(DSH_CONVERSATION_STORAGE_PREFIX.length)
    const norm = normalizeApsisSessionId(rawSessionId)
    if (!norm) return
    const storage = resolveStorage()
    const reading =
      storage !== undefined
        ? readDshConversationDraft(rawSessionId, storage)
        : (extractDshStoredDraft(eventNewValue) ?? { text: '', hasContent: false })
    const prevHas = sessionDraftIds.has(norm)
    const prevCached = liveSessionTextCache.get(norm)
    if (reading.hasContent) {
      sessionDraftIds.add(norm)
      liveSessionTextCache.set(norm, reading.text)
    } else {
      sessionDraftIds.delete(norm)
      liveSessionTextCache.delete(norm)
    }
    if (prevHas !== reading.hasContent || prevCached !== (reading.hasContent ? reading.text : undefined)) {
      emit()
    }
  }

  const onStorageEvent = (event: StorageEvent): void => {
    if (disposed) return
    const key = event.key
    if (key === null || key === APSIS_DRAFTS_STORAGE_KEY) {
      syncFromStorage()
      return
    }
    if (key.startsWith(APSIS_HOME_DRAFT_STORAGE_PREFIX)) {
      syncSingleHomeKey(key, event.newValue)
      return
    }
    if (key.startsWith(APSIS_LOUNGE_DRAFT_STORAGE_PREFIX)) {
      syncSingleLoungeKey(key, event.newValue)
      return
    }
    if (key.startsWith(DSH_CONVERSATION_STORAGE_PREFIX)) {
      syncSingleDshKey(key, event.newValue)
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
      return buckets.home[buildHomeDraftKey(agentId, workspace)]?.text
    },

    getHomeDraftByKey(homeKey: string): string | undefined {
      if (!homeKey) return undefined
      return buckets.home[homeKey]?.text
    },

    hasAnyHomeDraft(): boolean {
      return Object.keys(buckets.home).length > 0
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
      const prev = buckets.home[homeKey]
      if (prev && prev.text === clamped) return
      const entry: PersistedDraftEntry = { text: clamped, updatedAt: nowFn() }
      const nextHome: Record<string, PersistedDraftEntry> = {
        ...buckets.home,
        [homeKey]: entry,
      }
      const storage = resolveStorage()
      writeSingleDraftKey(buildHomeDraftStorageKey(homeKey), entry, storage)
      pruneBucketToLimit({
        bucket: nextHome,
        prefix: APSIS_HOME_DRAFT_STORAGE_PREFIX,
        decodeKey: decodeHomeDraftStorageKey,
        toStorageKey: buildHomeDraftStorageKey,
        storage,
        protectedKey: homeKey,
      })
      buckets = { ...buckets, home: nextHome }
      emit()
    },

    clearHomeDraftByKey(homeKey: string): void {
      if (disposed || !homeKey) return
      const storage = resolveStorage()
      const hadInMemory = homeKey in buckets.home
      writeSingleDraftKey(buildHomeDraftStorageKey(homeKey), null, storage)
      if (!hadInMemory) return
      const nextHome = { ...buckets.home }
      delete nextHome[homeKey]
      buckets = { ...buckets, home: nextHome }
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
      return buckets.lounge[norm]?.text ?? ''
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
      const prev = buckets.lounge[norm]
      if (prev && prev.text === clamped) return
      const entry: PersistedDraftEntry = { text: clamped, updatedAt: nowFn() }
      const nextLounge: Record<string, PersistedDraftEntry> = {
        ...buckets.lounge,
        [norm]: entry,
      }
      const storage = resolveStorage()
      writeSingleDraftKey(buildLoungeDraftStorageKey(norm), entry, storage)
      pruneBucketToLimit({
        bucket: nextLounge,
        prefix: APSIS_LOUNGE_DRAFT_STORAGE_PREFIX,
        decodeKey: decodeLoungeDraftStorageKey,
        toStorageKey: buildLoungeDraftStorageKey,
        storage,
        protectedKey: norm,
      })
      buckets = { ...buckets, lounge: nextLounge }
      emit()
    },

    clearLoungeDraft(roomSessionId: string): void {
      if (disposed) return
      const norm = normalizeApsisSessionId(roomSessionId)
      if (!norm) return
      const storage = resolveStorage()
      const hadInMemory = norm in buckets.lounge
      writeSingleDraftKey(buildLoungeDraftStorageKey(norm), null, storage)
      if (!hadInMemory) return
      const nextLounge = { ...buckets.lounge }
      delete nextLounge[norm]
      buckets = { ...buckets, lounge: nextLounge }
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
