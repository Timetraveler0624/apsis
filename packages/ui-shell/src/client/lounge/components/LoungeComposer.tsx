import { MediaHint } from '../../chat/MediaHint.js'
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type ClipboardEvent,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import {
  ApsisAttachMenu,
  type ApsisAttachMenuItem,
} from '../../fx/ApsisAttachMenu.js'
import { ApsisBorderBeam } from '../../fx/ApsisBorderBeam.js'
import { ApsisMetalSend } from '../../fx/ApsisMetalSend.js'
import { APSIS_ATTACH_MENU_DEFAULTS } from '../../fx/stage.js'
import { normalizeApsisSessionId } from '../../chat/apsis-stores.js'
import { FeedbackContext, parseFeedbackCommand } from '../../feedback/entries.js'
import {
  ApsisContextVial,
  resolveContextVialLevel,
  type ContextBreakdownProjectionLike,
  type ContextVialOccupancy,
} from '../../prism/ApsisContextVial.js'
import type { ShellTranslate } from '../../i18n.js'
import {
  getSharedApsisDraftStore,
  MAX_DRAFT_CHARS,
  type ApsisDraftStore,
} from '../../navigation/draft-store.js'
import { scoreFuzzyMatch } from '../../navigation/session-model.js'
import { SettingsButton } from '../../settings/components/SettingsControls.js'
import {
  isRoomRelayActive,
  LOUNGE_MAX_ATTACHMENTS,
  type LoungeAdapter,
  type LoungeAttachmentDraft,
  type LoungeAttachmentFileLike,
  type LoungeMember,
  type LoungeRoomSummary,
} from '../types.js'
import {
  bumpLoungeDraftRevision,
  cx,
  formatAttachmentValidationError,
  formatByteSize,
  getLoungeDraftGuardState,
  LoungeAvatarBadge,
  resolveActiveApsisTheme,
  resolveSafeMentionToken,
} from './LoungeShared.js'
import css from './LoungeComposer.module.css'

export interface LoungePendingMentionRequest {
  readonly seq: number
  readonly token: string
}

// ---------------------------------------------------------------------------
// Per-Room Staged Attachment & In-Flight Ingestion Store
// (Survives Focus <-> Atlas Maximize/Shrink & Room-Scoped Mid-Read Transitions)
// ---------------------------------------------------------------------------

export interface StagedLoungeAttachmentState {
  readonly attachments: readonly LoungeAttachmentDraft[]
  readonly pendingReadCount: number
  readonly attachErrors: readonly string[]
}

interface StagedAttachmentEntry {
  attachments: readonly LoungeAttachmentDraft[]
  pendingReadCount: number
  attachErrors: readonly string[]
  /** Monotonic generation bumped on explicit clear/delete so in-flight reads discard & revoke cleanly. */
  clearGen: number
  deletedGen: number
  /** Per-room serialized ingestion queue so sequential drops/picks across remounts preserve order & caps. */
  ingestQueue: Promise<void>
  snapshot: StagedLoungeAttachmentState
}

interface StagedAttachmentBucket {
  readonly byRoom: Map<string, StagedAttachmentEntry>
  readonly listeners: Set<() => void>
}

const EMPTY_STAGED_ATTACHMENTS: readonly LoungeAttachmentDraft[] = Object.freeze([])
const EMPTY_ATTACH_ERRORS: readonly string[] = Object.freeze([])
const EMPTY_STAGED_ATTACHMENT_STATE: StagedLoungeAttachmentState = Object.freeze({
  attachments: EMPTY_STAGED_ATTACHMENTS,
  pendingReadCount: 0,
  attachErrors: EMPTY_ATTACH_ERRORS,
})
const stagedAttachmentsByStore = new WeakMap<ApsisDraftStore, StagedAttachmentBucket>()

function getStagedAttachmentBucket(store: ApsisDraftStore): StagedAttachmentBucket {
  let bucket = stagedAttachmentsByStore.get(store)
  if (!bucket) {
    bucket = { byRoom: new Map(), listeners: new Set() }
    stagedAttachmentsByStore.set(store, bucket)
  }
  return bucket
}

function refreshEntrySnapshot(entry: StagedAttachmentEntry): void {
  if (
    entry.attachments.length === 0 &&
    entry.pendingReadCount === 0 &&
    entry.attachErrors.length === 0
  ) {
    entry.snapshot = EMPTY_STAGED_ATTACHMENT_STATE
    return
  }
  entry.snapshot = {
    attachments: entry.attachments,
    pendingReadCount: entry.pendingReadCount,
    attachErrors: entry.attachErrors,
  }
}

function createAttachmentEntry(deletedGen: number): StagedAttachmentEntry {
  return {
    attachments: EMPTY_STAGED_ATTACHMENTS,
    pendingReadCount: 0,
    attachErrors: EMPTY_ATTACH_ERRORS,
    clearGen: 0,
    deletedGen,
    ingestQueue: Promise.resolve(),
    snapshot: EMPTY_STAGED_ATTACHMENT_STATE,
  }
}

function revokeUnusedBlobUrls(
  prev: readonly LoungeAttachmentDraft[],
  next: readonly LoungeAttachmentDraft[],
): void {
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return
  const keptUrls = new Set<string>()
  for (const att of next) {
    if (att.previewUrl) keptUrls.add(att.previewUrl)
  }
  for (const att of prev) {
    if (att.previewUrl && att.previewUrl.startsWith('blob:') && !keptUrls.has(att.previewUrl)) {
      try {
        URL.revokeObjectURL(att.previewUrl)
      } catch {
        // Ignore blob revocation failures on detached/test URLs.
      }
    }
  }
}

function emitStagedAttachments(bucket: StagedAttachmentBucket): void {
  for (const listener of [...bucket.listeners]) {
    listener()
  }
}

function evictDeletedEntry(
  bucket: StagedAttachmentBucket,
  norm: string,
  entry: StagedAttachmentEntry,
): void {
  entry.clearGen += 1
  entry.pendingReadCount = 0
  entry.attachErrors = EMPTY_ATTACH_ERRORS
  entry.snapshot = EMPTY_STAGED_ATTACHMENT_STATE
  bucket.byRoom.delete(norm)
  revokeUnusedBlobUrls(entry.attachments, EMPTY_STAGED_ATTACHMENTS)
}

/**
 * Reads staged unsent attachments, in-flight read count, and validation errors for a room
 * (normalized across `s_` prefixes). Automatically evicts & revokes stale entries on deletion.
 */
export function getStagedLoungeAttachmentState(
  store: ApsisDraftStore,
  sessionId: string,
): StagedLoungeAttachmentState {
  const norm = normalizeApsisSessionId(sessionId) || sessionId
  if (!norm) return EMPTY_STAGED_ATTACHMENT_STATE
  const bucket = stagedAttachmentsByStore.get(store)
  if (!bucket) return EMPTY_STAGED_ATTACHMENT_STATE
  const entry = bucket.byRoom.get(norm)
  if (!entry) return EMPTY_STAGED_ATTACHMENT_STATE
  const currentDeletedGen = getLoungeDraftGuardState(store, norm).deletedGen
  if (entry.deletedGen !== currentDeletedGen) {
    evictDeletedEntry(bucket, norm, entry)
    return EMPTY_STAGED_ATTACHMENT_STATE
  }
  return entry.snapshot
}

/**
 * Reads staged unsent Lounge composer attachments for a room (normalized across `s_` prefixes).
 * Automatically evicts and revokes stale entries if the room was marked deleted.
 */
export function getStagedLoungeAttachments(
  store: ApsisDraftStore,
  sessionId: string,
): readonly LoungeAttachmentDraft[] {
  return getStagedLoungeAttachmentState(store, sessionId).attachments
}

/**
 * Updates staged unsent Lounge composer attachments for a room and notifies sibling mounted views.
 * Revokes `blob:` preview URLs only for attachments actually removed from the staged list.
 */
export function setStagedLoungeAttachments(
  store: ApsisDraftStore,
  sessionId: string,
  attachments: readonly LoungeAttachmentDraft[],
): void {
  const norm = normalizeApsisSessionId(sessionId) || sessionId
  if (!norm) return
  const bucket = getStagedAttachmentBucket(store)
  const currentDeletedGen = getLoungeDraftGuardState(store, norm).deletedGen
  const existing = bucket.byRoom.get(norm)
  if (existing && existing.deletedGen !== currentDeletedGen) {
    evictDeletedEntry(bucket, norm, existing)
  }
  const live = bucket.byRoom.get(norm)
  const prev = live?.attachments ?? EMPTY_STAGED_ATTACHMENTS
  revokeUnusedBlobUrls(prev, attachments)
  if (attachments.length === 0) {
    if (!live) return
    live.attachments = EMPTY_STAGED_ATTACHMENTS
    if (live.pendingReadCount === 0 && live.attachErrors.length === 0) {
      live.snapshot = EMPTY_STAGED_ATTACHMENT_STATE
      bucket.byRoom.delete(norm)
    } else {
      refreshEntrySnapshot(live)
    }
    emitStagedAttachments(bucket)
    return
  }
  const entry = live ?? createAttachmentEntry(currentDeletedGen)
  entry.attachments = attachments
  entry.deletedGen = currentDeletedGen
  refreshEntrySnapshot(entry)
  if (!live) {
    bucket.byRoom.set(norm, entry)
  }
  emitStagedAttachments(bucket)
}

/** Clears attachment intake validation error notices for a room without discarding staged files. */
export function clearStagedLoungeAttachErrors(
  store: ApsisDraftStore,
  sessionId: string,
): void {
  const norm = normalizeApsisSessionId(sessionId) || sessionId
  if (!norm) return
  const bucket = stagedAttachmentsByStore.get(store)
  if (!bucket) return
  const entry = bucket.byRoom.get(norm)
  if (!entry || entry.attachErrors.length === 0) return
  entry.attachErrors = EMPTY_ATTACH_ERRORS
  if (entry.attachments.length === 0 && entry.pendingReadCount === 0) {
    entry.snapshot = EMPTY_STAGED_ATTACHMENT_STATE
    bucket.byRoom.delete(norm)
  } else {
    refreshEntrySnapshot(entry)
  }
  emitStagedAttachments(bucket)
}

/**
 * Clears staged unsent Lounge composer attachments, intake errors, and in-flight read generations for a room.
 * Pass `revokeBlobUrls: false` while a send is in flight so rollback can restore them safely on error.
 */
export function clearStagedLoungeAttachments(
  store: ApsisDraftStore,
  sessionId: string,
  options?: { readonly revokeBlobUrls?: boolean },
): void {
  const norm = normalizeApsisSessionId(sessionId) || sessionId
  if (!norm) return
  const bucket = stagedAttachmentsByStore.get(store)
  if (!bucket) return
  const prev = bucket.byRoom.get(norm)
  if (!prev) return
  // R5-P2-01: Bump clearGen & reset pendingReadCount so any in-flight `prepareAttachments`
  // resolves cleanly as discarded and revokes newly created Blob URLs.
  prev.clearGen += 1
  prev.pendingReadCount = 0
  prev.attachErrors = EMPTY_ATTACH_ERRORS
  prev.snapshot = EMPTY_STAGED_ATTACHMENT_STATE
  bucket.byRoom.delete(norm)
  if (options?.revokeBlobUrls !== false) {
    revokeUnusedBlobUrls(prev.attachments, EMPTY_STAGED_ATTACHMENTS)
  }
  emitStagedAttachments(bucket)
}

/**
 * Room-level serialized attachment ingestion (R5-P2-01):
 * Runs `adapter.prepareAttachments` scoped to `(store, normSessionId)` independently of any single
 * `LoungeComposer` mount so Maximize/Shrink transitions (`Focus <-> Atlas`) mid-read preserve
 * `pendingReadCount`, commit all prepared files to the newly mounted composer, and revoke/discard
 * safely if the room is cleared or deleted mid-read.
 */
function ingestStagedLoungeAttachments(params: {
  readonly store: ApsisDraftStore
  readonly sessionId: string
  readonly adapter: LoungeAdapter
  readonly files: readonly LoungeAttachmentFileLike[]
  readonly t: ShellTranslate
}): Promise<void> {
  const { store, sessionId, adapter, files, t } = params
  if (files.length === 0) return Promise.resolve()
  const norm = normalizeApsisSessionId(sessionId) || sessionId
  if (!norm) return Promise.resolve()

  const bucket = getStagedAttachmentBucket(store)
  const currentDeletedGen = getLoungeDraftGuardState(store, norm).deletedGen
  const existing = bucket.byRoom.get(norm)
  if (existing && existing.deletedGen !== currentDeletedGen) {
    evictDeletedEntry(bucket, norm, existing)
  }
  const entry = bucket.byRoom.get(norm) ?? createAttachmentEntry(currentDeletedGen)
  if (!bucket.byRoom.has(norm)) {
    bucket.byRoom.set(norm, entry)
  }

  const startClearGen = entry.clearGen
  const startDeletedGen = entry.deletedGen
  const batchCount = files.length

  // R4-B-P2-01: Bump shared draft revision immediately on file intake (before async encoding settles)
  // so an earlier in-flight send failure across remounts cannot roll back stale text/attachments onto it.
  bumpLoungeDraftRevision(store, sessionId)
  entry.pendingReadCount += batchCount
  refreshEntrySnapshot(entry)
  emitStagedAttachments(bucket)

  const isStillValid = (): boolean =>
    bucket.byRoom.get(norm) === entry &&
    entry.clearGen === startClearGen &&
    getLoungeDraftGuardState(store, norm).deletedGen === startDeletedGen

  const evictIfRoomDeleted = (): void => {
    if (
      bucket.byRoom.get(norm) === entry &&
      getLoungeDraftGuardState(store, norm).deletedGen !== startDeletedGen
    ) {
      evictDeletedEntry(bucket, norm, entry)
      emitStagedAttachments(bucket)
    }
  }

  const run = entry.ingestQueue
    .catch(() => {})
    .then(async () => {
      if (!isStillValid()) {
        evictIfRoomDeleted()
        return
      }
      const existingCount = entry.attachments.length
      let prepared: Awaited<ReturnType<LoungeAdapter['prepareAttachments']>>
      try {
        prepared = await adapter.prepareAttachments(files, existingCount)
      } catch {
        return
      }
      if (!isStillValid()) {
        revokeUnusedBlobUrls(prepared.accepted, EMPTY_STAGED_ATTACHMENTS)
        evictIfRoomDeleted()
        return
      }
      // B-P2-06: Validate against the live latest count and explicitly report any excess files (never silently slice).
      const remainingSlots = Math.max(0, LOUNGE_MAX_ATTACHMENTS - entry.attachments.length)
      const acceptedNow = prepared.accepted.slice(0, remainingSlots)
      const overflowFiles = prepared.accepted.slice(remainingSlots)
      if (overflowFiles.length > 0) {
        revokeUnusedBlobUrls(overflowFiles, EMPTY_STAGED_ATTACHMENTS)
      }
      let mutated = false
      if (acceptedNow.length > 0) {
        bumpLoungeDraftRevision(store, sessionId)
        entry.attachments = [...entry.attachments, ...acceptedNow]
        mutated = true
      }
      const allErrors = [
        ...prepared.errors,
        ...overflowFiles.map(file => ({
          fileName: file.name,
          code: 'max_count_exceeded' as const,
        })),
      ]
      if (allErrors.length > 0) {
        const messages = allErrors.map(err => formatAttachmentValidationError(err, t))
        entry.attachErrors = [...new Set([...entry.attachErrors, ...messages])]
        mutated = true
      }
      if (mutated) {
        refreshEntrySnapshot(entry)
        emitStagedAttachments(bucket)
      }
    })
    .finally(() => {
      if (isStillValid()) {
        entry.pendingReadCount = Math.max(0, entry.pendingReadCount - batchCount)
        if (
          entry.attachments.length === 0 &&
          entry.pendingReadCount === 0 &&
          entry.attachErrors.length === 0
        ) {
          entry.snapshot = EMPTY_STAGED_ATTACHMENT_STATE
          bucket.byRoom.delete(norm)
        } else {
          refreshEntrySnapshot(entry)
        }
        emitStagedAttachments(bucket)
      }
    })

  entry.ingestQueue = run
  return run
}

/** Subscribes to per-room staged attachment & in-flight read updates scoped to `store`. */
export function subscribeStagedLoungeAttachments(
  store: ApsisDraftStore,
  listener: () => void,
): () => void {
  const bucket = getStagedAttachmentBucket(store)
  bucket.listeners.add(listener)
  return () => {
    bucket.listeners.delete(listener)
  }
}

export interface LoungeComposerProps {
  readonly room: LoungeRoomSummary
  readonly adapter: LoungeAdapter
  readonly disabled?: boolean
  readonly interruptActiveStreamOnUserMessage?: boolean
  readonly initialMentionOpen?: boolean
  readonly draftStore?: ApsisDraftStore
  readonly autoCompactionThresholdRatio?: number
  readonly compacting?: boolean
  readonly pendingMention?: LoungePendingMentionRequest | null
  readonly memberStrip?: ReactNode
  readonly variant?: 'focus' | 'embedded'
  /** Set false inside keep-alive hidden floating tabs so portaled `@mention` popovers & Escape hooks dismiss cleanly. */
  readonly active?: boolean
  readonly onRequestCompact?: () => void
  readonly onSend: (text: string, attachments: readonly LoungeAttachmentDraft[]) => Promise<void>
  readonly onStopRelay: () => Promise<void>
  readonly t: ShellTranslate
}

interface ActiveMentionSpan {
  readonly start: number
  readonly end: number
  readonly query: string
}

type MentionOption =
  | {
      readonly kind: 'all'
      readonly key: 'all'
      readonly label: string
      readonly description: string
      readonly insertToken: string
    }
  | {
      readonly kind: 'member'
      readonly key: string
      readonly member: LoungeMember
      readonly insertToken: string
    }

const EMAIL_PREFIX_RE = /[a-zA-Z0-9._%+-]/

const LOUNGE_FILE_ICON = (
  <svg
    viewBox="0 0 24 24"
    width="15"
    height="15"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <polyline points="14 2 14 8 20 8" />
    <line x1="12" y1="18" x2="12" y2="12" />
    <line x1="9" y1="15" x2="15" y2="15" />
  </svg>
)

const LOUNGE_IMAGE_ICON = (
  <svg
    viewBox="0 0 24 24"
    width="15"
    height="15"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
    <circle cx="8.5" cy="8.5" r="1.5" />
    <polyline points="21 15 16 10 5 21" />
  </svg>
)

function detectActiveMention(value: string, cursor: number): ActiveMentionSpan | null {
  const safeCursor = Math.max(0, Math.min(cursor, value.length))
  let i = safeCursor - 1
  while (i >= 0) {
    const ch = value[i]!
    if (ch === '@') {
      if (i > 0 && EMAIL_PREFIX_RE.test(value[i - 1]!)) {
        return null
      }
      return {
        start: i,
        end: safeCursor,
        query: value.slice(i + 1, safeCursor),
      }
    }
    if (/\s/.test(ch)) {
      return null
    }
    i -= 1
  }
  return null
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect
const TEXTAREA_MAX_HEIGHT_PX = 180
const MENTION_POPOVER_GAP_PX = 8
const MENTION_SAFE_MARGIN_PX = 12
const MENTION_ESTIMATED_W_PX = 320

interface MentionPopoverCoords {
  readonly left: number
  readonly bottom: number
  readonly maxWidth: number
}

export function LoungeComposer({
  room,
  adapter,
  disabled = false,
  interruptActiveStreamOnUserMessage = true,
  initialMentionOpen = false,
  draftStore: providedDraftStore,
  autoCompactionThresholdRatio,
  compacting = false,
  pendingMention = null,
  memberStrip = null,
  variant = 'focus',
  active = true,
  onRequestCompact,
  onSend,
  onStopRelay,
  t,
}: LoungeComposerProps): ReactNode {
  const openFeedback = useContext(FeedbackContext)
  const draftStore = useMemo(
    () => providedDraftStore ?? getSharedApsisDraftStore(),
    [providedDraftStore],
  )
  const [text, setText] = useState(() =>
    initialMentionOpen ? '@' : draftStore.getLoungeDraft(room.sessionId),
  )
  // R5-P2-01: Subscribe to room-level staged attachments, in-flight read count, and intake errors
  // so Focus <-> Atlas view switches mid-read seamlessly preserve reading state & receive results.
  const subscribeAttachmentState = useCallback(
    (listener: () => void) => subscribeStagedLoungeAttachments(draftStore, listener),
    [draftStore],
  )
  const getAttachmentState = useCallback(
    () => getStagedLoungeAttachmentState(draftStore, room.sessionId),
    [draftStore, room.sessionId],
  )
  const stagedAttachmentState = useSyncExternalStore(
    subscribeAttachmentState,
    getAttachmentState,
    getAttachmentState,
  )
  const attachments = stagedAttachmentState.attachments
  const pendingAttachmentCount = stagedAttachmentState.pendingReadCount
  const attachErrors = stagedAttachmentState.attachErrors
  const [submitting, setSubmitting] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [mentionSpan, setMentionSpan] = useState<ActiveMentionSpan | null>(() =>
    initialMentionOpen ? { start: 0, end: 1, query: '' } : null,
  )
  const [mentionDismissed, setMentionDismissed] = useState(false)
  const [activeMentionIdx, setActiveMentionIdx] = useState(0)
  const [mentionCoords, setMentionCoords] = useState<MentionPopoverCoords | null>(null)
  const [portalTheme, setPortalTheme] = useState<string>(() => resolveActiveApsisTheme(null))

  const composerWrapRef = useRef<HTMLDivElement | null>(null)
  const composerCardRef = useRef<HTMLDivElement | null>(null)
  const mentionPopoverRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const imageInputRef = useRef<HTMLInputElement | null>(null)
  const textRef = useRef(text)
  textRef.current = text
  const attachmentsRef = useRef<readonly LoungeAttachmentDraft[]>(attachments)
  attachmentsRef.current = attachments
  const dragDepthRef = useRef(0)
  const composingRef = useRef(false)
  const mountedRef = useRef(true)
  // U02: Distinguish local draft writes from external storage mutations so >32K local input
  // is never overwritten by draft-store's persistence clamp (or unrelated room draft updates).
  const writingLocalDraftRef = useRef(false)
  const lastObservedStoreDraftRef = useRef<string>(draftStore.getLoungeDraft(room.sessionId))

  const persistLocalDraft = useCallback(
    (sessionId: string, nextValue: string) => {
      writingLocalDraftRef.current = true
      try {
        draftStore.setLoungeDraft(sessionId, nextValue)
        if (currentRoomIdRef.current === sessionId) {
          lastObservedStoreDraftRef.current = draftStore.getLoungeDraft(sessionId)
        }
      } finally {
        writingLocalDraftRef.current = false
      }
    },
    [draftStore],
  )

  const clearPersistedLocalDraft = useCallback(
    (sessionId: string) => {
      writingLocalDraftRef.current = true
      try {
        draftStore.clearLoungeDraft(sessionId)
        if (currentRoomIdRef.current === sessionId) {
          lastObservedStoreDraftRef.current = ''
        }
      } finally {
        writingLocalDraftRef.current = false
      }
    },
    [draftStore],
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Track active room + monotonic room-switch generation so failed-send rollback can never leak across rooms.
  const currentRoomIdRef = useRef(room.sessionId)
  const roomGenRef = useRef(0)
  if (currentRoomIdRef.current !== room.sessionId) {
    currentRoomIdRef.current = room.sessionId
    roomGenRef.current += 1
  }

  // Restore persisted room draft on room switch while keeping showcase initialMentionOpen intact on initial mount.
  const prevRoomIdRef = useRef(room.sessionId)
  useEffect(() => {
    if (prevRoomIdRef.current !== room.sessionId) {
      prevRoomIdRef.current = room.sessionId
      const restored = draftStore.getLoungeDraft(room.sessionId)
      lastObservedStoreDraftRef.current = restored
      textRef.current = restored
      setText(restored)
      setSubmitting(false)
      setMentionSpan(null)
      setMentionDismissed(false)
      setActiveMentionIdx(0)
    }
  }, [room.sessionId, draftStore])

  // Stay in sync when another surface (e.g. Star Atlas floating window or Focus Lounge) updates this room's text draft.
  useEffect(() => {
    return draftStore.state.subscribe(() => {
      if (
        !mountedRef.current ||
        composingRef.current ||
        initialMentionOpen ||
        writingLocalDraftRef.current
      ) {
        return
      }
      const activeId = currentRoomIdRef.current
      const external = draftStore.getLoungeDraft(activeId)
      if (external === lastObservedStoreDraftRef.current) return
      lastObservedStoreDraftRef.current = external
      if (external !== textRef.current) {
        bumpLoungeDraftRevision(draftStore, activeId)
        textRef.current = external
        setText(external)
      }
    })
  }, [draftStore, initialMentionOpen])

  // Dismiss portaled `@mention` popover whenever a keep-alive floating tab becomes inactive.
  useEffect(() => {
    if (!active) {
      setMentionDismissed(true)
    }
  }, [active])

  // Insert `@DisplayName ` into the composer when triggered from LoungeMemberStrip or LoungeRoomDrawer.
  const lastMentionReqSeqRef = useRef<number>(pendingMention?.seq ?? 0)
  useEffect(() => {
    if (!pendingMention || pendingMention.seq <= lastMentionReqSeqRef.current) return
    lastMentionReqSeqRef.current = pendingMention.seq
    const rawToken = pendingMention.token.trim()
    if (!rawToken) return
    const current = textRef.current
    const needsLeadingSpace = current.length > 0 && !/\s$/.test(current)
    const nextText = `${current}${needsLeadingSpace ? ' ' : ''}${rawToken} `
    const nextCaret = nextText.length
    bumpLoungeDraftRevision(draftStore, room.sessionId)
    textRef.current = nextText
    setText(nextText)
    persistLocalDraft(room.sessionId, nextText)
    setMentionSpan(null)
    setMentionDismissed(false)
    setActiveMentionIdx(0)

    const focusCaret = () => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      if (typeof el.setSelectionRange === 'function') {
        el.setSelectionRange(nextCaret, nextCaret)
      }
    }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(focusCaret)
    } else {
      focusCaret()
    }
  }, [pendingMention, draftStore, persistLocalDraft, room.sessionId])

  const relayActive = isRoomRelayActive(room.relay)
  // Strict §3/§5 single-protagonist mutex: BorderBeam lights up ONLY during `speaking`.
  const beamActive = room.relay.phase === 'speaking'
  // B-P2-06: Block submit while async attachment reads are still in flight.
  const canSend =
    (text.trim().length > 0 || attachments.length > 0) &&
    !disabled &&
    !submitting &&
    pendingAttachmentCount === 0

  const mentionOptions = useMemo<readonly MentionOption[]>(() => {
    if (!mentionSpan || mentionDismissed) return []
    const query = mentionSpan.query.trim()
    const allLabel = t('lounge.composer.mentionAllLabel')
    const allOption: MentionOption = {
      kind: 'all',
      key: 'all',
      label: allLabel,
      description: t('lounge.composer.mentionAllDesc'),
      insertToken: allLabel,
    }

    const scored: Array<{ readonly option: MentionOption; readonly score: number; readonly order: number }> = []
    if (!query) {
      scored.push({ option: allOption, score: 1000, order: 0 })
    } else {
      const allTargets = ['all', 'everyone', '全体', '全体成员', allLabel.replace(/^@/, '')]
      const bestAll = allTargets.reduce((best, target) => Math.max(best, scoreFuzzyMatch(query, target)), -1)
      if (bestAll >= 0) {
        scored.push({ option: allOption, score: bestAll + 50, order: 0 })
      }
    }

    room.members.forEach((member, idx) => {
      const option: MentionOption = {
        kind: 'member',
        key: member.agentId,
        member,
        insertToken: resolveSafeMentionToken(member, room.members),
      }
      if (!query) {
        scored.push({ option, score: 500 - idx, order: idx + 1 })
        return
      }
      const nameScore = scoreFuzzyMatch(query, member.displayName)
      const idScore = scoreFuzzyMatch(query, member.agentId)
      const best = Math.max(nameScore, idScore)
      if (best >= 0) {
        scored.push({ option, score: best, order: idx + 1 })
      }
    })

    scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.order - b.order))
    return scored.map(entry => entry.option)
  }, [mentionSpan, mentionDismissed, room.members, t])

  const mentionOpen = active && mentionSpan !== null && !mentionDismissed

  useEffect(() => {
    if (activeMentionIdx >= mentionOptions.length) {
      setActiveMentionIdx(0)
    }
  }, [activeMentionIdx, mentionOptions.length])

  const computeMentionCoords = useCallback((): MentionPopoverCoords => {
    const anchor = composerCardRef.current ?? composerWrapRef.current
    const vw =
      (typeof document !== 'undefined' ? document.documentElement?.clientWidth : 0) ||
      (typeof window !== 'undefined' ? window.innerWidth : 0) ||
      1280
    const vh =
      (typeof document !== 'undefined' ? document.documentElement?.clientHeight : 0) ||
      (typeof window !== 'undefined' ? window.innerHeight : 0) ||
      860
    if (!anchor || typeof anchor.getBoundingClientRect !== 'function') {
      return { left: MENTION_SAFE_MARGIN_PX * 2, bottom: 120, maxWidth: MENTION_ESTIMATED_W_PX }
    }
    const rect = anchor.getBoundingClientRect()
    if (rect.width <= 0 && rect.height <= 0) {
      return { left: MENTION_SAFE_MARGIN_PX * 2, bottom: 120, maxWidth: MENTION_ESTIMATED_W_PX }
    }
    const maxWidth = Math.max(200, Math.min(rect.width, vw - MENTION_SAFE_MARGIN_PX * 2))
    const estimatedW = Math.min(MENTION_ESTIMATED_W_PX, maxWidth)
    const left = Math.max(
      MENTION_SAFE_MARGIN_PX,
      Math.min(vw - MENTION_SAFE_MARGIN_PX - estimatedW, rect.left),
    )
    const bottom = Math.max(MENTION_SAFE_MARGIN_PX, vh - rect.top + MENTION_POPOVER_GAP_PX)
    return { left, bottom, maxWidth }
  }, [])

  // Keep portaled `@mention` popover anchored directly above the composer card across resize, scroll, and auto-grow.
  useIsomorphicLayoutEffect(() => {
    if (!mentionOpen) return
    const syncPosition = (): void => {
      setPortalTheme(resolveActiveApsisTheme(composerWrapRef.current))
      setMentionCoords(computeMentionCoords())
    }
    syncPosition()
    window.addEventListener('resize', syncPosition)
    window.addEventListener('scroll', syncPosition, true)
    let ro: ResizeObserver | null = null
    const anchor = composerCardRef.current ?? composerWrapRef.current
    if (anchor && typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(syncPosition)
      ro.observe(anchor)
    }
    return () => {
      window.removeEventListener('resize', syncPosition)
      window.removeEventListener('scroll', syncPosition, true)
      ro?.disconnect()
    }
  }, [mentionOpen, text, attachments.length, computeMentionCoords])

  // Dismiss `@mention` popover cleanly on outside pointerdown or global Escape so it never locks `usePageEscapeToClose`.
  useEffect(() => {
    if (!mentionOpen) return
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (
        target &&
        (composerWrapRef.current?.contains(target) || mentionPopoverRef.current?.contains(target))
      ) {
        return
      }
      setMentionDismissed(true)
    }
    const handleWindowKeyDown = (event: KeyboardEvent): void => {
      // B-P2-10: Respect CJK IME composition state before dismissing `@mention` on Escape.
      const kev = event as KeyboardEvent & { readonly keyCode?: number }
      if (composingRef.current || kev.isComposing || kev.keyCode === 229) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setMentionDismissed(true)
      }
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    window.addEventListener('keydown', handleWindowKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
      window.removeEventListener('keydown', handleWindowKeyDown)
    }
  }, [mentionOpen])

  // Auto-grow textarea height smoothly on wrapped lines using real `scrollHeight`.
  useIsomorphicLayoutEffect(() => {
    const el = textareaRef.current
    if (!el || typeof el.scrollHeight !== 'number') return
    el.style.height = 'auto'
    const sh = el.scrollHeight
    if (sh > 0) {
      // apsis-token-allow: dynamic auto-grow textarea height derived from scrollHeight
      el.style.height = `${String(Math.min(sh, TEXTAREA_MAX_HEIGHT_PX))}px`
    } else {
      el.style.height = ''
    }
  }, [text, room.sessionId])

  const contextVialState = useMemo<{
    readonly occupancy: ContextVialOccupancy | null
    readonly breakdown: ContextBreakdownProjectionLike | null
    readonly canCompact: boolean
  }>(() => {
    const usage = room.contextUsage
    if (usage) {
      const usedTokens = Math.max(0, usage.usedTokens ?? usage.estimatedTokens ?? 0)
      const hasKnownWindow =
        typeof usage.contextWindow === 'number' &&
        Number.isFinite(usage.contextWindow) &&
        usage.contextWindow > 0
      const contextWindow = hasKnownWindow ? usage.contextWindow! : 0
      const percent = hasKnownWindow
        ? typeof usage.percent === 'number' && Number.isFinite(usage.percent)
          ? Math.max(0, Math.min(100, Math.round(usage.percent)))
          : Math.max(0, Math.min(100, Math.round((usedTokens / contextWindow) * 100)))
        : 0
      const systemTokens =
        typeof usage.systemTokens === 'number' && Number.isFinite(usage.systemTokens)
          ? Math.max(0, usage.systemTokens)
          : 0
      const messageTokens =
        typeof usage.messageTokens === 'number' && Number.isFinite(usage.messageTokens)
          ? Math.max(0, usage.messageTokens)
          : Math.max(0, usedTokens - systemTokens)
      return {
        occupancy: {
          percent,
          usedTokens,
          contextWindow,
          level: hasKnownWindow ? resolveContextVialLevel(percent) : 'normal',
          unknownWindow: !hasKnownWindow,
        },
        breakdown: {
          systemTokens,
          toolsTokens: 0,
          messageTokens,
        },
        canCompact: room.state === 'loaded' && usage.canCompact !== false,
      }
    }
    if (!onRequestCompact) {
      return { occupancy: null, breakdown: null, canCompact: false }
    }
    return {
      occupancy: {
        percent: 0,
        usedTokens: 0,
        contextWindow: 0,
        level: 'normal',
        unknownWindow: true,
      },
      breakdown: null,
      canCompact: room.state === 'loaded',
    }
  }, [room.contextUsage, room.state, onRequestCompact])

  const attachDisabled = disabled || attachments.length >= LOUNGE_MAX_ATTACHMENTS
  const attachItems = useMemo<readonly ApsisAttachMenuItem[]>(
    () => [
      {
        id: 'upload-file',
        label: t('chat.composer.attach.uploadFile'),
        icon: LOUNGE_FILE_ICON,
        disabled: attachDisabled,
        onSelect: () => fileInputRef.current?.click(),
      },
      {
        id: 'upload-image',
        label: t('chat.composer.attach.uploadImage'),
        icon: LOUNGE_IMAGE_ICON,
        disabled: attachDisabled,
        onSelect: () => imageInputRef.current?.click(),
      },
    ],
    [t, attachDisabled],
  )

  const mentionSpanRef = useRef<ActiveMentionSpan | null>(mentionSpan)
  mentionSpanRef.current = mentionSpan

  const syncMentionAtCaret = useCallback(
    (nextText: string, caret: number | null | undefined, preserveDismissedIfSameSpan = false) => {
      const pos = typeof caret === 'number' ? caret : nextText.length
      const span = detectActiveMention(nextText, pos)
      const prev = mentionSpanRef.current
      const sameSpan =
        prev !== null &&
        span !== null &&
        prev.start === span.start &&
        prev.end === span.end &&
        prev.query === span.query
      if (sameSpan && preserveDismissedIfSameSpan) {
        return
      }
      mentionSpanRef.current = span
      setMentionSpan(span)
      setMentionDismissed(false)
      if (span) {
        setActiveMentionIdx(0)
      }
    },
    [],
  )

  const applyMentionOption = useCallback(
    (option: MentionOption) => {
      if (!mentionSpan) return
      const prefix = text.slice(0, mentionSpan.start)
      const suffix = text.slice(mentionSpan.end)
      const inserted = `${option.insertToken} `
      const nextText = `${prefix}${inserted}${suffix}`
      const nextCaret = prefix.length + inserted.length
      bumpLoungeDraftRevision(draftStore, room.sessionId)
      textRef.current = nextText
      setText(nextText)
      persistLocalDraft(room.sessionId, nextText)
      setMentionSpan(null)
      setMentionDismissed(false)
      setActiveMentionIdx(0)

      const focusCaret = () => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        if (typeof el.setSelectionRange === 'function') {
          el.setSelectionRange(nextCaret, nextCaret)
        }
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(focusCaret)
      } else {
        focusCaret()
      }
    },
    [mentionSpan, text, draftStore, persistLocalDraft, room.sessionId],
  )

  const ingestFiles = useCallback(
    async (files: readonly LoungeAttachmentFileLike[]) => {
      await ingestStagedLoungeAttachments({
        store: draftStore,
        sessionId: room.sessionId,
        adapter,
        files,
        t,
      })
    },
    [draftStore, room.sessionId, adapter, t],
  )

  const handleFileInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const list = event.target.files ? Array.from(event.target.files) : []
      event.target.value = ''
      if (list.length > 0) {
        void ingestFiles(list)
      }
    },
    [ingestFiles],
  )

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const clipboardFiles: File[] = []
      const items = event.clipboardData?.items
      if (items && items.length > 0) {
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i]
          if (item && item.kind === 'file') {
            const file = item.getAsFile()
            if (file) clipboardFiles.push(file)
          }
        }
      } else if (event.clipboardData?.files && event.clipboardData.files.length > 0) {
        clipboardFiles.push(...Array.from(event.clipboardData.files))
      }
      if (clipboardFiles.length > 0) {
        event.preventDefault()
        void ingestFiles(clipboardFiles)
      }
    },
    [ingestFiles],
  )

  const handleDragEnter = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (disabled) return
      if (!event.dataTransfer?.types?.includes('Files')) return
      event.preventDefault()
      event.stopPropagation()
      dragDepthRef.current += 1
      setDragOver(true)
    },
    [disabled],
  )

  const handleDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (disabled) return
      if (!event.dataTransfer?.types?.includes('Files')) return
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = 'copy'
      if (!dragOver) setDragOver(true)
    },
    [disabled, dragOver],
  )

  const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) {
      setDragOver(false)
    }
  }, [])

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault()
      event.stopPropagation()
      dragDepthRef.current = 0
      setDragOver(false)
      if (disabled) return
      const dropped = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : []
      if (dropped.length > 0) {
        void ingestFiles(dropped)
      }
    },
    [disabled, ingestFiles],
  )

  const handleRemoveAttachment = useCallback(
    (id: string) => {
      const activeRoomId = currentRoomIdRef.current
      bumpLoungeDraftRevision(draftStore, activeRoomId)
      const next = attachmentsRef.current.filter(att => att.id !== id)
      setStagedLoungeAttachments(draftStore, activeRoomId, next)
      clearStagedLoungeAttachErrors(draftStore, activeRoomId)
    },
    [draftStore],
  )

  const handleSubmit = useCallback(async () => {
    const trimmed = text.trim()
    if ((!trimmed && attachments.length === 0) || disabled || submitting || pendingAttachmentCount > 0) {
      return
    }
    const targetRoomId = room.sessionId
    const feedback = parseFeedbackCommand(trimmed)
    if (feedback !== undefined) {
      openFeedback({ source: 'slash', sessionId: targetRoomId, description: feedback })
      textRef.current = ''
      setText('')
      clearPersistedLocalDraft(targetRoomId)
      bumpLoungeDraftRevision(draftStore, targetRoomId)
      setMentionSpan(null)
      return
    }
    const targetGen = roomGenRef.current
    const snapshotText = trimmed
    const snapshotAttachments = attachments
    setSubmitting(true)
    textRef.current = ''
    setText('')
    clearPersistedLocalDraft(targetRoomId)
    clearStagedLoungeAttachments(draftStore, targetRoomId, { revokeBlobUrls: false })
    bumpLoungeDraftRevision(draftStore, targetRoomId)
    const sendGuard = getLoungeDraftGuardState(draftStore, targetRoomId)
    setMentionSpan(null)
    setMentionDismissed(false)

    try {
      await onSend(snapshotText, snapshotAttachments)
      revokeUnusedBlobUrls(snapshotAttachments, EMPTY_STAGED_ATTACHMENTS)
    } catch {
      // R2-P2-07 & R3-B-P2-01: Verify the target room still exists and has NOT been deleted or edited
      // across remounts before atomically rolling back failed text/attachments.
      const targetNorm = normalizeApsisSessionId(targetRoomId)
      const latestSnap = adapter.state.getSnapshot()
      const roomConfirmedDeleted =
        latestSnap.available &&
        latestSnap.roomsAuthoritative !== false &&
        !latestSnap.rooms.some(r => normalizeApsisSessionId(r.sessionId) === targetNorm)
      const liveGuard = getLoungeDraftGuardState(draftStore, targetRoomId)
      const draftUnmodifiedSinceSend =
        !roomConfirmedDeleted &&
        liveGuard.deletedGen === sendGuard.deletedGen &&
        liveGuard.revision === sendGuard.revision

      if (!draftUnmodifiedSinceSend) {
        revokeUnusedBlobUrls(snapshotAttachments, EMPTY_STAGED_ATTACHMENTS)
        return
      }

      let restoredAttachments = false
      const liveAttachmentState = getStagedLoungeAttachmentState(draftStore, targetRoomId)
      const stillOnTargetRoom =
        mountedRef.current &&
        currentRoomIdRef.current === targetRoomId &&
        roomGenRef.current === targetGen
      if (stillOnTargetRoom) {
        const composerUntouched =
          textRef.current.length === 0 &&
          liveAttachmentState.attachments.length === 0 &&
          liveAttachmentState.pendingReadCount === 0 &&
          draftStore.getLoungeDraft(targetRoomId).length === 0
        if (composerUntouched) {
          if (snapshotText.length > 0) {
            textRef.current = snapshotText
            setText(snapshotText)
            persistLocalDraft(targetRoomId, snapshotText)
          }
          if (snapshotAttachments.length > 0) {
            setStagedLoungeAttachments(draftStore, targetRoomId, snapshotAttachments)
            restoredAttachments = true
          }
        }
      } else {
        // User switched away or transitioned Focus <-> Atlas without touching this room's draft: restore to owning room caches.
        if (snapshotText.length > 0 && draftStore.getLoungeDraft(targetRoomId).length === 0) {
          persistLocalDraft(targetRoomId, snapshotText)
        }
        if (
          snapshotAttachments.length > 0 &&
          liveAttachmentState.attachments.length === 0 &&
          liveAttachmentState.pendingReadCount === 0
        ) {
          setStagedLoungeAttachments(draftStore, targetRoomId, snapshotAttachments)
          restoredAttachments = true
        }
      }
      if (!restoredAttachments) {
        revokeUnusedBlobUrls(snapshotAttachments, EMPTY_STAGED_ATTACHMENTS)
      }
    } finally {
      if (
        mountedRef.current &&
        currentRoomIdRef.current === targetRoomId &&
        roomGenRef.current === targetGen
      ) {
        setSubmitting(false)
      }
    }
  }, [
    text,
    attachments,
    disabled,
    submitting,
    pendingAttachmentCount,
    room.sessionId,
    onSend,
    openFeedback,
    draftStore,
    adapter,
    clearPersistedLocalDraft,
    persistLocalDraft,
  ])

  const handleStop = useCallback(() => {
    void onStopRelay()
  }, [onStopRelay])

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      // Strict CJK IME guard: never hijack Enter/Arrow/Tab/Escape during composition.
      const nativeEvent = event.nativeEvent as KeyboardEvent & { readonly keyCode?: number }
      if (composingRef.current || nativeEvent.isComposing || nativeEvent.keyCode === 229) {
        return
      }

      if (mentionOpen) {
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          if (mentionOptions.length > 0) {
            setActiveMentionIdx(prev => (prev + 1) % mentionOptions.length)
          }
          return
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          if (mentionOptions.length > 0) {
            setActiveMentionIdx(prev => (prev - 1 + mentionOptions.length) % mentionOptions.length)
          }
          return
        }
        if ((event.key === 'Enter' || event.key === 'Tab') && mentionOptions.length > 0) {
          event.preventDefault()
          const chosen = mentionOptions[activeMentionIdx] ?? mentionOptions[0]
          if (chosen) applyMentionOption(chosen)
          return
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          setMentionDismissed(true)
          return
        }
      }

      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault()
        if (canSend) {
          void handleSubmit()
        }
      }
    },
    [mentionOpen, mentionOptions, activeMentionIdx, applyMentionOption, canSend, handleSubmit],
  )

  const interruptHint = interruptActiveStreamOnUserMessage
    ? t('lounge.composer.interruptTooltip')
    : t('lounge.composer.interruptQueueOnlyTooltip')

  const resolvedPortalTheme = mentionOpen
    ? resolveActiveApsisTheme(composerWrapRef.current) || portalTheme
    : portalTheme
  const canPortal = typeof document !== 'undefined' && Boolean(document.body)

  const mentionPopoverStyle = useMemo<CSSProperties | undefined>(() => {
    if (!mentionCoords) return undefined
    // apsis-token-allow: dynamic viewport anchor coordinates computed from composer card getBoundingClientRect()
    return {
      left: `${String(Math.round(mentionCoords.left))}px`,
      bottom: `${String(Math.round(mentionCoords.bottom))}px`,
      maxWidth: `${String(Math.round(mentionCoords.maxWidth))}px`,
    }
  }, [mentionCoords])

  const mentionPopoverNode = mentionOpen ? (
    <div
      ref={mentionPopoverRef}
      className={css.mentionPopover}
      style={mentionPopoverStyle}
      role="listbox"
      aria-label={t('lounge.composer.mentionMenuAria')}
      data-apsis-theme={resolvedPortalTheme}
      data-apsis-lounge-portal={canPortal ? 'true' : undefined}
      data-testid="lounge-mention-popover"
    >
      {mentionOptions.length === 0 ? (
        <div className={css.mentionEmpty}>{t('lounge.composer.mentionEmpty')}</div>
      ) : (
        <div className={css.mentionList}>
          {mentionOptions.map((option, idx) => {
            const active = idx === activeMentionIdx
            return (
              <button
                key={option.key}
                type="button"
                role="option"
                aria-selected={active}
                data-mention-key={option.key}
                data-testid={`lounge-mention-option-${option.key}`}
                className={cx(css.mentionOption, active && css.mentionOptionActive)}
                onMouseDown={event => {
                  event.preventDefault()
                  applyMentionOption(option)
                }}
                onMouseEnter={() => setActiveMentionIdx(idx)}
              >
                {option.kind === 'all' ? (
                  <>
                    <span className={css.mentionAllIcon} aria-hidden="true">
                      @
                    </span>
                    <span className={css.mentionTextCol}>
                      <span className={css.mentionName}>{option.label}</span>
                      <span className={css.mentionSub}>{option.description}</span>
                    </span>
                  </>
                ) : (
                  <>
                    <LoungeAvatarBadge
                      displayName={option.member.displayName}
                      avatar={option.member.avatar}
                      accentColor={option.member.accentColor}
                    />
                    <span className={css.mentionTextCol}>
                      <span className={css.mentionName}>{option.member.displayName}</span>
                      <span className={css.mentionSlug}>@{option.member.agentId}</span>
                    </span>
                  </>
                )}
              </button>
            )
          })}
        </div>
      )}
    </div>
  ) : null

  const exceedsDraftLimit = text.length > MAX_DRAFT_CHARS
  const isEnUi =
    t('lounge.composer.send') === 'Send' ||
    (t('lounge.composer.send') === 'lounge.composer.send' &&
      adapter.locale.getSnapshot() === 'en')
  const draftLimitNoticeText = exceedsDraftLimit
    ? isEnUi
      ? `Text is ${text.length.toLocaleString()} chars (above the ${MAX_DRAFT_CHARS.toLocaleString()}-char draft persistence limit). Full input stays intact here; only the first ${MAX_DRAFT_CHARS.toLocaleString()} chars persist across reload.`
      : `当前文本共 ${text.length.toLocaleString()} 字（超过 ${MAX_DRAFT_CHARS.toLocaleString()} 字草稿持久化上限）。完整内容已保留在输入框中不会截断；刷新页面后仅恢复前 ${MAX_DRAFT_CHARS.toLocaleString()} 字。`
    : null

  return (
    <div
      className={cx(css.composerDock, variant === 'embedded' && css.composerDockEmbedded)}
      data-apsis-lounge-composer="true"
      data-lounge-variant={variant}
      data-beam-active={beamActive ? 'true' : 'false'}
      data-pending-attachments={String(pendingAttachmentCount)}
    >
      <div ref={composerWrapRef} className={css.composerWrap}>
        {memberStrip}
        {draftLimitNoticeText && (
          <div
            className={css.draftLimitHint}
            role="status"
            data-testid="lounge-composer-draft-limit-hint"
          >
            {draftLimitNoticeText}
          </div>
        )}
        {attachErrors.length > 0 && (
          <div className={css.attachErrorBar} role="alert" data-testid="lounge-attach-error">
            <span>{attachErrors.join(' · ')}</span>
            <button
              type="button"
              className={css.attachErrorDismiss}
              aria-label={t('lounge.common.dismiss')}
              onClick={() => clearStagedLoungeAttachErrors(draftStore, room.sessionId)}
            >
              ×
            </button>
          </div>
        )}

        {mentionPopoverNode && (canPortal ? createPortal(mentionPopoverNode, document.body) : mentionPopoverNode)}

        <ApsisBorderBeam active={beamActive}>
          <div
            ref={composerCardRef}
            className={cx(css.composerCard, dragOver && css.composerCardDragOver)}
            data-drag-over={dragOver ? 'true' : 'false'}
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            <div className={css.cardContent}>
              {attachments.length > 0 && (
                <div className={css.pendingAttachments} data-testid="lounge-pending-attachments">
                  {attachments.map(att => (
                    <div key={att.id} className={css.pendingItem}>
                      {att.kind === 'image' && att.previewUrl ? (
                        <img
                          className={css.pendingThumb}
                          src={att.previewUrl}
                          alt={t('lounge.stream.attachmentImageAlt', { name: att.name })}
                        />
                      ) : (
                        <div className={css.pendingFile}>
                          <span className={css.pendingFileName}>{att.name}</span>
                          <span className={css.pendingFileSize}>{formatByteSize(att.sizeBytes)}</span>
                        </div>
                      )}
                      <button
                        type="button"
                        className={css.pendingRemoveBtn}
                        aria-label={t('lounge.composer.removeAttachment', { name: att.name })}
                        title={t('lounge.composer.removeAttachment', { name: att.name })}
                        onClick={() => handleRemoveAttachment(att.id)}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {attachments.length > 0 && <MediaHint files={attachments} members={room.members} t={t} />}
              <textarea
                ref={textareaRef}
                rows={1}
                className={css.textarea}
                value={text}
                disabled={disabled}
                placeholder={
                  disabled
                    ? t('lounge.composer.placeholderDisabled')
                    : t('lounge.composer.placeholder')
                }
                aria-label={t('lounge.composer.placeholder')}
                data-testid="lounge-composer-input"
                onCompositionStart={() => {
                  composingRef.current = true
                }}
                onCompositionEnd={event => {
                  composingRef.current = false
                  syncMentionAtCaret(event.currentTarget.value, event.currentTarget.selectionStart)
                }}
                onChange={event => {
                  const next = event.target.value
                  bumpLoungeDraftRevision(draftStore, room.sessionId)
                  textRef.current = next
                  setText(next)
                  persistLocalDraft(room.sessionId, next)
                  if (!composingRef.current) {
                    syncMentionAtCaret(next, event.target.selectionStart)
                  }
                }}
                onSelect={event => {
                  if (!composingRef.current) {
                    syncMentionAtCaret(
                      event.currentTarget.value,
                      event.currentTarget.selectionStart,
                      true,
                    )
                  }
                }}
                onBlur={event => {
                  const related = event.relatedTarget as Node | null
                  if (
                    related &&
                    (composerWrapRef.current?.contains(related) ||
                      mentionPopoverRef.current?.contains(related))
                  ) {
                    return
                  }
                  setMentionDismissed(true)
                }}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
              />

              <div className={css.actionBar}>
                <div className={css.leftActions}>
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    className={css.hiddenFileInput}
                    aria-hidden="true"
                    tabIndex={-1}
                    data-testid="lounge-composer-file-input"
                    onChange={handleFileInputChange}
                  />
                  <input
                    ref={imageInputRef}
                    type="file"
                    multiple
                    accept="image/png,image/jpeg,image/webp"
                    className={css.hiddenFileInput}
                    aria-hidden="true"
                    tabIndex={-1}
                    data-testid="lounge-composer-image-input"
                    onChange={handleFileInputChange}
                  />
                  <ApsisAttachMenu
                    direction="up"
                    mode={APSIS_ATTACH_MENU_DEFAULTS.mode}
                    gooeyBlurPx={APSIS_ATTACH_MENU_DEFAULTS.gooeyBlurPx}
                    items={attachItems}
                    disabled={attachDisabled}
                    triggerLabel={t('lounge.composer.attachButton')}
                    onOpenChange={nextOpen => {
                      if (nextOpen) setMentionDismissed(true)
                    }}
                  />

                  {contextVialState.occupancy && (
                    <ApsisContextVial
                      occupancy={contextVialState.occupancy}
                      breakdown={contextVialState.breakdown}
                      streaming={relayActive}
                      compacting={compacting}
                      compactDisabled={
                        disabled || relayActive || compacting || !contextVialState.canCompact
                      }
                      autoThresholdRatio={autoCompactionThresholdRatio}
                      onCompact={onRequestCompact}
                      onOpenChange={nextOpen => {
                        if (nextOpen) setMentionDismissed(true)
                      }}
                      closeOnCompact
                      t={t}
                    />
                  )}
                </div>

                <div className={css.rightActions}>
                  {relayActive && canSend && (
                    <SettingsButton
                      size="sm"
                      variant="ghost"
                      disabled={submitting}
                      title={interruptHint}
                      ariaLabel={interruptHint}
                      data-testid="lounge-composer-interrupt-btn"
                      onClick={() => void handleSubmit()}
                    >
                      {t('lounge.composer.interrupt')}
                    </SettingsButton>
                  )}

                  <ApsisMetalSend
                    canSend={canSend}
                    running={relayActive}
                    mode={relayActive ? 'stop' : 'send'}
                    disabled={disabled || submitting}
                    ariaBusy={submitting}
                    sendLabel={t('lounge.composer.send')}
                    stopLabel={t('lounge.composer.stop')}
                    onMouseDown={event => event.preventDefault()}
                    onSend={() => void handleSubmit()}
                    onStop={handleStop}
                  />
                </div>
              </div>
            </div>
          </div>
        </ApsisBorderBeam>
      </div>
    </div>
  )
}
