import {
  normalizeApsisSessionId,
  type ApsisGroupAttachmentInputLike,
  type ApsisGroupChatClientLike,
  type ApsisGroupChatSnapshotLike,
  type ApsisGroupCompactResultLike,
  type ApsisGroupDeleteResultLike,
  type ApsisGroupEnqueuedRetryResultLike,
  type ApsisGroupEnqueuedTurnResultLike,
  type ApsisGroupGetMessagesResultLike,
  type ApsisGroupGetSpeakersResultLike,
  type ApsisGroupMemberInfoLike,
  type ApsisGroupMemoryMode,
  type ApsisGroupRecallSummaryBadgeLike,
  type ApsisGroupRelayLiveStateLike,
  type ApsisGroupRoomStreamEventLike,
  type ApsisGroupRoutingMode,
  type ApsisGroupSessionLoadState,
  type ApsisGroupSessionViewLike,
  type ApsisGroupSpeakerAttributionLike,
  type ApsisGroupTimelineAttachmentLike,
  type ApsisGroupTimelineMessageLike,
  type ApsisLastErrorLike,
  type ApsisUserPersonaRecordLike,
  type GroupRelayPhase,
  type HostObservable,
} from '../chat/apsis-stores.js'

export type {
  ApsisGroupAttachmentInputLike,
  ApsisGroupChatClientLike,
  ApsisGroupChatSnapshotLike,
  ApsisGroupCompactResultLike,
  ApsisGroupDeleteResultLike,
  ApsisGroupEnqueuedRetryResultLike,
  ApsisGroupEnqueuedTurnResultLike,
  ApsisGroupGetMessagesResultLike,
  ApsisGroupGetSpeakersResultLike,
  ApsisGroupMemberInfoLike,
  ApsisGroupMemoryMode,
  ApsisGroupRecallSummaryBadgeLike,
  ApsisGroupRelayLiveStateLike,
  ApsisGroupRoomStreamEventLike,
  ApsisGroupRoutingMode,
  ApsisGroupSessionLoadState,
  ApsisGroupSessionViewLike,
  ApsisGroupSpeakerAttributionLike,
  ApsisGroupTimelineAttachmentLike,
  ApsisGroupTimelineMessageLike,
  ApsisLastErrorLike,
  ApsisUserPersonaRecordLike,
  GroupRelayPhase,
  HostObservable,
}

// ---------------------------------------------------------------------------
// Lounge Constants & Storage Keys
// ---------------------------------------------------------------------------

export const LOUNGE_MAX_ATTACHMENTS = 4
export const LOUNGE_MAX_IMAGE_BYTES = 4 * 1024 * 1024
export const LOUNGE_MAX_FILE_BYTES = 512 * 1024
export const LOUNGE_MIN_MEMBERS = 2
export const LOUNGE_MIN_RELAY_HOPS = 1
export const LOUNGE_MAX_RELAY_HOPS = 10

export const LOUNGE_ALLOWED_IMAGE_MIMES = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/webp',
] as const)

export type LoungeAllowedImageMime = (typeof LOUNGE_ALLOWED_IMAGE_MIMES)[number]

/** Persisted client preference to skip the first-enable confirmation modal for `hideHumanIdentity`. */
export const LOUNGE_HIDE_HUMAN_DISMISSED_STORAGE_KEY =
  'apsis.lounge.hideHumanIdentity.dontShowAgain'

// ---------------------------------------------------------------------------
// Locale & Core Domain Models
// ---------------------------------------------------------------------------

export type LoungeLocale = 'zh' | 'en'

export type LoungeLocaleSource =
  | HostObservable<LoungeLocale>
  | HostObservable<{ readonly active: string }>

export type LoungeRoutingMode = ApsisGroupRoutingMode
export type LoungeMemoryMode = ApsisGroupMemoryMode
export type LoungeRoomLoadState = ApsisGroupSessionLoadState
export type LoungeRelayPhase = GroupRelayPhase

export interface LoungeMember {
  readonly agentId: string
  readonly displayName: string
  readonly bio: string
  readonly accentColor: string
  readonly avatar?: string
  readonly primaryModel?: { readonly provider: string; readonly model: string }
  /** True when the speaker appeared in room history but is no longer in the active roster. */
  readonly removed?: boolean
}

export interface LoungeRelayState {
  readonly phase: LoungeRelayPhase
  readonly thinkingAgentId: string | null
  readonly activeSpeakerName: string | null
  readonly activeAttemptId: string | null
  readonly queuedAgentIds: readonly string[]
  readonly remainingRelayHops: number
  readonly interruptedByUser: boolean
  readonly activeTurn: number
  readonly currentRelayHop: number
  readonly lastSpeakerAgentId: string | null
  /** Authoritative list of queued/in-flight retry target messageIds when reported by backend (`[]` when idle). */
  readonly pendingRetryMessageIds?: readonly string[]
}

export interface LoungeContextUsage {
  readonly estimatedTokens: number
  readonly usedTokens: number
  readonly contextWindow: number | null
  readonly percent: number | null
  readonly systemTokens: number
  readonly messageTokens: number
  readonly surfaceMessageCount: number
  readonly canCompact: boolean
}

export interface LoungeRoomSummary {
  readonly sessionId: string
  readonly groupId: string
  readonly title: string
  readonly topic: string
  readonly state: LoungeRoomLoadState
  readonly memberAgentIds: readonly string[]
  readonly members: readonly LoungeMember[]
  readonly maxRelayHops: number
  readonly routingMode: LoungeRoutingMode
  readonly memoryMode: LoungeMemoryMode
  readonly memoryModeLocked: boolean
  readonly hideHumanIdentity: boolean
  readonly humanBio?: string
  readonly userPersonaId?: string
  readonly effectiveHumanDisplayName?: string
  readonly effectiveHumanBio?: string
  readonly effectiveHumanAvatar?: string
  readonly resolvedUserPersonaId?: string | null
  readonly userPersonaMissing?: boolean
  readonly relay: LoungeRelayState
  readonly speakerAttributionCount: number
  readonly contextUsage?: LoungeContextUsage
  readonly createdAt: string
  readonly updatedAt: string
}

export interface LoungeRecallBadge {
  readonly itemId: string
  readonly sinceDate?: string
  readonly sourceKind: string
  /** Optional concise human-readable recall summary from backend. */
  readonly summary?: string
}

export interface LoungeMessageSpeaker {
  readonly agentId: string
  readonly displayName: string
  readonly accentColor: string
  readonly avatar?: string
  readonly relayHop: number
  readonly turn: number
  readonly provider?: string
  readonly model?: string
  readonly recallSummary?: readonly LoungeRecallBadge[]
  readonly error?: { readonly code: string; readonly message: string }
  readonly retryOfMessageId?: string
  readonly removed?: boolean
}

export interface LoungeMessageAttachment {
  readonly id?: string
  readonly kind: 'image' | 'file'
  readonly name: string
  readonly mimeType: string
  readonly sizeBytes?: number
  readonly previewUrl?: string
  readonly textPreview?: string
}

export interface LoungeMessage {
  readonly id: string
  readonly seq: number
  readonly role: 'user' | 'assistant' | 'compaction'
  readonly text: string
  readonly reasoning?: string
  /** Persisted human display name snapshot at the time this user message was sent. */
  readonly senderDisplayName?: string
  readonly attachments?: readonly LoungeMessageAttachment[]
  readonly createdAt: number
  readonly interrupted?: boolean
  readonly speaker?: LoungeMessageSpeaker
  /** True for client-side optimistic user messages awaiting `message_committed` reconciliation. */
  readonly optimistic?: boolean
  /** Stable client nonce used to reconcile or roll back an optimistic user message. */
  readonly clientNonce?: string
}

export interface LoungeLiveDraft {
  readonly attemptId: string
  readonly sessionId: string
  readonly agentId: string
  readonly displayName: string
  readonly accentColor: string
  readonly avatar?: string
  readonly relayHop: number
  readonly text: string
  readonly reasoning: string
  readonly startedAt: number
  readonly ended?: boolean
  readonly interrupted?: boolean
}

export type LoungeAttachmentKind = 'image' | 'file'

export interface LoungeAttachmentDraft {
  readonly id: string
  readonly kind: LoungeAttachmentKind
  readonly name: string
  readonly mimeType: string
  readonly sizeBytes: number
  readonly dataBase64?: string
  /** Retained by reference in the draft until the room is live and ready to stage a receipt. */
  readonly mediaFile?: Blob
  /** Safe `data:image/<png|jpeg|webp>;base64,...` URI for images; undefined for text files. */
  readonly previewUrl?: string
  /** Short UTF-8 text preview excerpt for text file chips. */
  readonly textPreview?: string
}

export type LoungeAttachmentValidationErrorCode =
  | 'media_too_large'
  | 'unsupported_media'
  | 'max_count_exceeded'
  | 'unsupported_image_type'
  | 'image_too_large'
  | 'file_too_large'
  | 'binary_file_rejected'
  | 'empty_file'
  | 'read_failed'

export interface LoungeAttachmentValidationError {
  readonly fileName: string
  readonly code: LoungeAttachmentValidationErrorCode
}

export interface LoungePrepareAttachmentsResult {
  readonly accepted: readonly LoungeAttachmentDraft[]
  readonly errors: readonly LoungeAttachmentValidationError[]
}

export interface LoungeAttachmentFileLike {
  readonly name?: string
  readonly type?: string
  readonly size?: number
  arrayBuffer?(): Promise<ArrayBuffer>
}

export interface LoungeCreateInput {
  readonly title?: string
  readonly topic?: string
  readonly memberAgentIds: readonly string[]
  readonly maxRelayHops?: number
  readonly routingMode?: LoungeRoutingMode
  readonly memoryMode?: LoungeMemoryMode
  readonly hideHumanIdentity?: boolean
  readonly userPersonaId?: string | null
  readonly cwd?: string
}

export interface LoungeRosterUpdateInput {
  readonly sessionId: string
  readonly title?: string
  readonly topic?: string
  readonly memberAgentIds?: readonly string[]
  readonly maxRelayHops?: number
  readonly routingMode?: LoungeRoutingMode
  readonly hideHumanIdentity?: boolean
  readonly userPersonaId?: string | null
}

export interface LoungeSendMessageInput {
  readonly sessionId: string
  readonly text?: string
  readonly attachments?: readonly LoungeAttachmentDraft[]
}

export interface LoungeRoomStreamErrorEvent {
  readonly seq: number
  readonly code?: string
  readonly message: string
  readonly agentId?: string
  readonly retryOfMessageId?: string
}

export interface LoungeRoomTimelineState {
  readonly sessionId: string
  readonly messages: readonly LoungeMessage[]
  readonly liveDrafts: readonly LoungeLiveDraft[]
  readonly hasMore: boolean
  readonly nextBeforeSeq: number | null
  readonly loading: boolean
  readonly loadingOlder: boolean
  readonly streamConnected: boolean
  /** True strictly when the room SSE transport has transiently dropped and is auto-reconnecting. */
  readonly streamDisconnected?: boolean
  /** True when the room SSE transport closed terminally (`APSIS_GROUP_STREAM_CLOSED`) and requires manual reconnect. */
  readonly streamClosed?: boolean
  /** Non-fatal error event delivered over an active room SSE stream. */
  readonly streamError?: string | null
  /** Monotonic sequence of the latest `streamError` event (so dismissing one error never hides a later identical-text error). */
  readonly streamErrorSeq?: number
  /** Bounded list of recent structured room SSE error events (used to unlock failed/cancelled retries). */
  readonly recentStreamErrors?: readonly LoungeRoomStreamErrorEvent[]
  /** Monotonic counter bumped whenever an authoritative SSE relay update (`relay_phase` / `message_committed.relay`) arrives. */
  readonly relaySyncSeq?: number
  /** Error from fetching history / opening / sending messages. */
  readonly error: string | null
}

export type LoungeCompactResult = ApsisGroupCompactResultLike & {
  /** True when compaction succeeded on the server but the follow-up history reload failed. */
  readonly refreshFailed?: boolean
}

export interface LoungeSnapshot {
  readonly available: boolean
  /** True when `rooms` reflects an authoritative room list snapshot (false during hot-disable, disconnected persistence, or pre-init). */
  readonly roomsAuthoritative?: boolean
  readonly memoryConnected: boolean
  readonly autoCompactionThresholdRatio?: number
  readonly defaultRoutingMode: LoungeRoutingMode
  readonly defaultMaxRelayHops: number
  readonly humanDisplayName: string
  readonly interruptActiveStreamOnUserMessage: boolean
  readonly enablePerTurnMemoryRecall: boolean
  readonly sharePublicFactsInGroup: boolean
  readonly rooms: readonly LoungeRoomSummary[]
  readonly availableProfiles: readonly LoungeMember[]
  readonly userPersonas: readonly ApsisUserPersonaRecordLike[]
  readonly defaultUserPersonaId: string | null
  readonly activeRoomId: string | null
  readonly timelines: Readonly<Record<string, LoungeRoomTimelineState>>
  readonly lastError: ApsisLastErrorLike | null
}

// ---------------------------------------------------------------------------
// Deep-Link & Adapter Contracts
// ---------------------------------------------------------------------------

export interface LoungeDeepLinkTarget {
  readonly sessionId?: string
  readonly mode?: 'room' | 'create'
  readonly openDrawer?: boolean
}

export interface LoungeDeepLinkEnvelope {
  readonly seq: number
  readonly target: LoungeDeepLinkTarget
}

export interface LoungeAdapter {
  readonly state: HostObservable<LoungeSnapshot>
  readonly locale: HostObservable<LoungeLocale>
  setLocale?(locale: LoungeLocale): void
  refresh(): Promise<void>
  selectRoom(
    sessionId: string | null,
    options?: { readonly forceRefresh?: boolean },
  ): Promise<void>
  /**
   * Ref-counted retention for concurrent multi-room surfaces (e.g. 3D Star Atlas floating windows).
   * Increments the room's retain count, wakes cold `indexed` rooms via `openGroup`, loads initial
   * messages if not yet loaded, and maintains one shared SSE subscription until all retainers
   * release and Focus `activeRoomId` no longer points to this room. Returns an idempotent release fn.
   */
  retainRoom(sessionId: string): () => void
  /**
   * Wakes/rebinds a single room's SSE stream and reloads latest history without mutating Focus
   * Lounge's `activeRoomId` (used for recovery inside embedded multi-room views).
   */
  reconnectRoom?(sessionId: string): Promise<void>
  openRoom(sessionId: string): Promise<LoungeRoomSummary>
  loadMessages(
    sessionId: string,
    options?: { readonly beforeSeq?: number; readonly limit?: number },
  ): Promise<void>
  loadEarlierMessages(sessionId: string): Promise<void>
  createRoom(
    input: LoungeCreateInput,
    options?: { readonly shouldActivate?: () => boolean },
  ): Promise<LoungeRoomSummary>
  clearStreamError?(sessionId: string): void
  updateRoom(input: LoungeRosterUpdateInput): Promise<LoungeRoomSummary>
  sendMessage(input: LoungeSendMessageInput): Promise<void>
  stopRelay(sessionId: string, abortActiveStream?: boolean): Promise<void>
  retrySpeaker?(
    sessionId: string,
    options?: { readonly messageId?: string; readonly agentId?: string },
  ): Promise<ApsisGroupEnqueuedRetryResultLike | void>
  compactRoom(sessionId: string, keepRecentMessages?: number): Promise<LoungeCompactResult | void>
  deleteRoom(
    sessionId: string,
    options?: { readonly archivedSessionIds?: ReadonlySet<string> },
  ): Promise<void>
  prepareAttachments(
    files: readonly LoungeAttachmentFileLike[],
    existingCount?: number,
  ): Promise<LoungePrepareAttachmentsResult>
  dispose(): void
}

export interface LiveLoungeContextLike {
  get?(name: string): unknown
  on?(event: string, listener: (...args: unknown[]) => void): () => void
}

export interface LiveLoungeAdapterOptions {
  readonly localeObservable?: LoungeLocaleSource
  readonly defaultMessageLimit?: number
}

export type LoungeMockScenario =
  | 'active-chat'
  | 'relay-streaming'
  | 'mention-picker'
  | 'room-drawer'
  | 'create-room'
  | 'empty'
  | 'unavailable'

export interface MockLoungeAdapterOptions {
  readonly scenario?: LoungeMockScenario
  readonly initialLocale?: LoungeLocale
  readonly localeObservable?: LoungeLocaleSource
  readonly nowMs?: number
}

// ---------------------------------------------------------------------------
// Pure Helpers (Error Inspection & Deep-Link Resolution)
// ---------------------------------------------------------------------------

function inspectLoungeError(
  err: unknown,
  predicate: (rec: Record<string, unknown>, message: string) => boolean,
  depth = 0,
  seen = new Set<unknown>(),
): boolean {
  if (err === null || err === undefined || depth > 3) return false
  if (typeof err === 'string') return predicate({}, err)
  if (typeof err !== 'object') return false
  if (seen.has(err)) return false
  seen.add(err)

  const rec = err as Record<string, unknown>
  const message =
    typeof rec.message === 'string'
      ? rec.message
      : typeof rec.error === 'string'
        ? rec.error
        : ''
  if (predicate(rec, message)) return true
  if ('cause' in rec && inspectLoungeError(rec.cause, predicate, depth + 1, seen)) return true
  if ('response' in rec && inspectLoungeError(rec.response, predicate, depth + 1, seen)) return true
  return false
}

/** Detects `409 APSIS_GROUP_BUSY` (e.g. compaction attempted while a relay turn is running). */
export function isGroupBusyError(err: unknown): boolean {
  return inspectLoungeError(err, (rec, message) => {
    const code = typeof rec.code === 'string' ? rec.code.trim() : ''
    if (code === 'APSIS_GROUP_BUSY') return true
    return message.includes('APSIS_GROUP_BUSY')
  })
}

/** Detects `404 APSIS_GROUP_NOT_FOUND` (e.g. room deleted elsewhere). */
export function isGroupNotFoundError(err: unknown): boolean {
  return inspectLoungeError(err, (rec, message) => {
    const code = typeof rec.code === 'string' ? rec.code.trim() : ''
    if (code === 'APSIS_GROUP_NOT_FOUND') return true
    return message.includes('APSIS_GROUP_NOT_FOUND')
  })
}

/** Detects `409 APSIS_GROUP_NOT_LOADED` (cold indexed room accessed before wake). */
export function isGroupNotLoadedError(err: unknown): boolean {
  return inspectLoungeError(err, (rec, message) => {
    const code = typeof rec.code === 'string' ? rec.code.trim() : ''
    if (code === 'APSIS_GROUP_NOT_LOADED') return true
    return message.includes('APSIS_GROUP_NOT_LOADED')
  })
}

/** Detects `413 APSIS_HTTP_PAYLOAD_TOO_LARGE` (request body exceeds server limit). */
export function isPayloadTooLargeError(err: unknown): boolean {
  return inspectLoungeError(err, (rec, message) => {
    const code = typeof rec.code === 'string' ? rec.code.trim() : ''
    if (code === 'APSIS_HTTP_PAYLOAD_TOO_LARGE') return true
    if (rec.status === 413 || rec.statusCode === 413) return true
    return (
      message.includes('APSIS_HTTP_PAYLOAD_TOO_LARGE') ||
      /\bpayload\s+too\s+large\b/i.test(message)
    )
  })
}

/** Detects terminal SSE closure (`APSIS_GROUP_STREAM_CLOSED`, e.g. EventSource CLOSED). */
export function isGroupStreamClosedError(err: unknown): boolean {
  return inspectLoungeError(err, (rec, message) => {
    const code = typeof rec.code === 'string' ? rec.code.trim() : ''
    if (code === 'APSIS_GROUP_STREAM_CLOSED') return true
    return message.includes('APSIS_GROUP_STREAM_CLOSED')
  })
}

/** Detects `409 APSIS_GROUP_RETRY_UNAVAILABLE` (original turn context was compacted out and cannot be retried). */
export function isGroupRetryUnavailableError(err: unknown): boolean {
  return inspectLoungeError(err, (rec, message) => {
    const code = typeof rec.code === 'string' ? rec.code.trim() : ''
    if (code === 'APSIS_GROUP_RETRY_UNAVAILABLE') return true
    return message.includes('APSIS_GROUP_RETRY_UNAVAILABLE')
  })
}

/** Resolves whether a room currently has an active relay phase or queued speakers. */
export function isRoomRelayActive(relay: LoungeRelayState | null | undefined): boolean {
  if (!relay) return false
  if (relay.phase !== 'idle') return true
  if (relay.thinkingAgentId !== null) return true
  return relay.queuedAgentIds.length > 0
}

/** Resolves a deep-link target against the current room list (defending against `^s_` prefix variance). */
export function resolveLoungeDeepLink(
  target: LoungeDeepLinkTarget | null | undefined,
  rooms: readonly LoungeRoomSummary[],
): {
  readonly mode: 'room' | 'create'
  readonly sessionId: string | null
  readonly openDrawer: boolean
} {
  if (target?.mode === 'create') {
    return { mode: 'create', sessionId: null, openDrawer: false }
  }
  const wantedNorm = normalizeApsisSessionId(target?.sessionId)
  if (wantedNorm) {
    const matched = rooms.find(room => normalizeApsisSessionId(room.sessionId) === wantedNorm)
    if (matched) {
      return {
        mode: 'room',
        sessionId: matched.sessionId,
        openDrawer: Boolean(target?.openDrawer),
      }
    }
  }
  return {
    mode: 'room',
    sessionId: rooms[0]?.sessionId ?? null,
    openDrawer: Boolean(target?.openDrawer),
  }
}
