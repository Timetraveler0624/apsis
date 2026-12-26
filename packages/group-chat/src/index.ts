import { createHash, randomUUID } from 'node:crypto'
import { mediaLabel, mediaMime, validMediaRef } from '@apsis-ai/core-infra/media'
import { closeSync, existsSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { basename, dirname, resolve } from 'node:path'
import type { ApsisAgentProfileService } from '@apsis-ai/agent-profile'
import {
  resolveConnectionRequestRejection,
  type ApsisCoreInfraService,
  type ApsisFieldUiMeta,
  type ApsisLastError,
  type HostConnectionAuthLike,
} from '@apsis-ai/core-infra'
import { symbols as cordisSymbols, type Context, type Volatile } from '@deepseek-ai/cordis'
import {
  emitAgentEvent,
  type Agent,
  type AgentRegistry,
  type AssistantStreamFrame,
} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-host-webserver'
import {
  createUserMessage,
  fileHandleText,
  type ContentBlock,
  type FileBlock,
  type ImageBlock,
  type LlmRuntime,
  type Message,
  type MessageId,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import {
  SessionLogOffset,
  checkSessionLog,
  interruptedTurnClosers,
  type CheckSessionLogResult,
  type Session,
  type SessionEvent,
  type SessionId,
  type SessionSeedEventState,
  type SessionSeedMode,
  type SessionStore,
} from '@deepseek-ai/dsh-session'
import {
  ReadonlyArraySessionData,
  SESSION_DATA_SERVICE_UNAVAILABLE,
  buildForkCreation,
  type SessionData,
  type SessionDataService,
  type SessionForkOptions,
} from '@deepseek-ai/dsh-session-data'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import {
  MAX_FILE_ATTACHMENT_BYTES,
  detectAllowedImageMagicBytes,
  validateGroupSendAttachments,
} from './attachments.js'
import {
  buildRewrittenCompactionStreamFieldsForGroup,
  compactGroupSession,
  estimateTextTokens,
  formatCompactionTimelineText,
  type CompactGroupSessionResult,
} from './compaction.js'
import { GroupSessionAgent } from './group-agent.js'
import {
  GroupOrchestrator,
  computeNextTurnNumber,
  formatErrorMessage,
  formatRecallBadgeSummary,
  isAbortLikeError,
  toAbortError,
  type CommittedSpeakerMessageMeta,
  type ExternalTurnOwnership,
  type OptionalGroupMemoryProvider,
  type RunGroupTurnResult,
} from './orchestrator.js'
import {
  deterministicShuffleBySeed,
  resolveProjectedHumanDisplayName,
  type HistoricalSpeakerAttribution,
  type ProjectedSpeakerRequest,
} from './projection.js'
import type { JudgeRouterInvoker } from './router.js'
import {
  GROUP_CHAT_ACTIONS_PATH,
  GROUP_CHAT_ATTACHMENTS_PATH,
  GROUP_CHAT_SNAPSHOT_PATH,
  GROUP_CHAT_STREAM_PATH,
  mountGroupChatWebRoutes,
  type GroupChatAuthAdmission,
  type GroupChatPeerLike,
  type GroupChatWebBridgeHandle,
  type RoomAttachmentReadResult,
} from './sse-bridge.js'
import {
  GroupChatError,
  type ApsisGroupChatSnapshot,
  type DeleteGroupSessionResult,
  type EnqueuedGroupRetryResult,
  type EnqueuedGroupTurnResult,
  type GroupChatClientActionRequest,
  type GroupContextUsageView,
  type GroupHumanSpeakerEnvelope,
  type GroupMemberInfo,
  type GroupMemoryMode,
  type GroupMessagesPageResult,
  type GroupRecallSummaryBadge,
  type GroupRelayLiveState,
  type GroupRoomStreamEvent,
  type GroupRosterUpdatedEnvelope,
  type GroupRoutingMode,
  type GroupSendAttachmentInput,
  type GroupSessionEnvelope,
  type GroupSessionLoadState,
  type GroupSessionView,
  type GroupSpeakerAttributionView,
  type GroupTimelineAttachmentView,
  type GroupTimelineMessageView,
  type GroupTurnSpeakerEnvelope,
} from './types.js'

export * from './attachments.js'
export * from './compaction.js'
export * from './orchestrator.js'
export * from './projection.js'
export * from './router.js'
export * from './sse-bridge.js'
export * from './types.js'

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    'plugin:apsis-group-chat/session': GroupSessionEnvelope
    'plugin:apsis-group-chat/roster-updated': GroupRosterUpdatedEnvelope
    'plugin:apsis-group-chat/turn-speaker': GroupTurnSpeakerEnvelope
    'plugin:apsis-group-chat/human-speaker': GroupHumanSpeakerEnvelope
  }
}

export interface CreateGroupSessionInput {
  readonly title?: string
  readonly topic?: string
  readonly memberAgentIds: readonly string[]
  readonly maxRelayHops?: number
  readonly routingMode?: GroupRoutingMode
  readonly memoryMode?: GroupMemoryMode
  readonly hideHumanIdentity?: boolean
  readonly humanBio?: string | null
  readonly userPersonaId?: string | null
  readonly cwd?: string
}

export interface UpdateGroupRosterInput {
  readonly title?: string
  readonly topic?: string
  readonly memberAgentIds?: readonly string[]
  readonly maxRelayHops?: number
  readonly routingMode?: GroupRoutingMode
  readonly hideHumanIdentity?: boolean
  readonly humanBio?: string | null
  readonly userPersonaId?: string | null
}

export interface GetGroupSpeakersOptions {
  readonly messageIds?: readonly string[]
  readonly sinceTurn?: number
}

export interface GetGroupMessagesOptions {
  readonly beforeSeq?: number
  readonly limit?: number
}

export interface ApsisGroupChatService {
  readonly isDisposed: boolean

  isGroupSession(sessionOrId: Session | string): boolean
  listGroups(): readonly GroupSessionView[]
  getGroup(sessionOrId: Session | string): GroupSessionView | undefined
  getGroupSpeakers(
    sessionOrId: Session | string,
    options?: GetGroupSpeakersOptions,
  ): Readonly<Record<string, GroupSpeakerAttributionView>>
  getGroupMessages(
    sessionOrId: Session | string,
    options?: GetGroupMessagesOptions,
  ): Promise<GroupMessagesPageResult>
  getRelayState(sessionOrId: Session | string): GroupRelayLiveState

  /** Re-scan persisted sessions to refresh the lightweight indexed group list (`G-P1-04`). */
  refreshPersistedGroups(): Promise<void>

  createGroupSession(input: CreateGroupSessionInput): Promise<GroupSessionView>
  /** Activate/load a cold `indexed` room into live memory (idempotent if already `loaded`). */
  openGroupSession(sessionOrId: Session | string): Promise<GroupSessionView>
  updateGroupRoster(sessionOrId: Session | string, patch: UpdateGroupRosterInput): GroupSessionView
  deleteGroupSession(sessionOrId: Session | string): Promise<DeleteGroupSessionResult>

  sendGroupMessage(
    sessionOrId: Session | string,
    text: string,
    options?: {
      readonly customJudgeInvoker?: JudgeRouterInvoker
      readonly attachments?: readonly GroupSendAttachmentInput[]
    },
  ): Promise<RunGroupTurnResult>

  /** Enqueue a human message and return immediately with accepted turn metadata (`G-P2-04`). */
  enqueueGroupMessage(
    sessionOrId: Session | string,
    text: string,
    options?: {
      readonly customJudgeInvoker?: JudgeRouterInvoker
    },
  ): EnqueuedGroupTurnResult

  /** Async enqueue supporting optional validated image/text attachments via `ctx.attachments`. */
  enqueueGroupMessageAsync(
    sessionOrId: Session | string,
    input: {
      readonly text?: string
      readonly attachments?: readonly GroupSendAttachmentInput[]
      readonly customJudgeInvoker?: JudgeRouterInvoker
    },
  ): Promise<EnqueuedGroupTurnResult>

  /** Retry a failed speaker reply (or targeted member) and await full completion; auto-wakes cold rooms. */
  retryGroupSpeaker(
    sessionOrId: Session | string,
    options?: {
      readonly messageId?: string
      readonly agentId?: string
    },
  ): Promise<RunGroupTurnResult>

  /** Enqueue a single-speaker retry non-blockingly for HTTP `retry_speaker`; auto-wakes cold rooms. */
  enqueueRetryGroupSpeaker(
    sessionOrId: Session | string,
    options?: {
      readonly messageId?: string
      readonly agentId?: string
    },
  ): Promise<EnqueuedGroupRetryResult>

  stopGroupRelay(
    sessionOrId: Session | string,
    options?: { readonly abortActiveStream?: boolean },
  ): boolean

  compactGroupSession(
    sessionOrId: Session | string,
    options?: {
      readonly keepRecentMessages?: number
      readonly customSummarize?: (input: {
        readonly system: string
        readonly prompt: string
        readonly signal?: AbortSignal
      }) => Promise<string>
    },
  ): Promise<CompactGroupSessionResult>

  /** Observe every constructed per-speaker `ProjectedSpeakerRequest` (used by diagnostics & zero-leak evals). */
  onSpeakerRequest(
    listener: (info: {
      readonly sessionId: string
      readonly speaker: GroupMemberInfo
      readonly relayHop: number
      readonly request: ProjectedSpeakerRequest
    }) => void,
  ): () => void

  getSnapshot(): ApsisGroupChatSnapshot
  subscribe(listener: (snapshot: ApsisGroupChatSnapshot) => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisGroupChat: ApsisGroupChatService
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

const VALID_ROUTING_MODES = new Set<GroupRoutingMode>([
  'mention_and_judge',
  'mention_only',
  'round_robin',
])

const SSE_SPEAKER_WINDOW = 16
const MAX_INLINE_TEXT_FILE_BYTES = 16 * 1024

export const Config = z.object({
  defaultRoutingMode: z
    .union(['mention_and_judge', 'mention_only', 'round_robin'])
    .default('mention_and_judge')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'group_chat',
        order: 10,
        i18nKey: 'apsis.groupChat.fields.defaultRoutingMode',
      }),
    ),
  defaultMaxRelayHops: z
    .number()
    .min(1)
    .max(10)
    .default(3)
    .volatile()
    .hidden(),
  humanDisplayName: z
    .string()
    .default('User')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'group_chat',
        order: 30,
        i18nKey: 'apsis.groupChat.fields.humanDisplayName',
      }),
    ),
  interruptActiveStreamOnUserMessage: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'group_chat',
        order: 40,
        i18nKey: 'apsis.groupChat.fields.interruptActiveStreamOnUserMessage',
      }),
    ),
  enablePerTurnMemoryRecall: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'group_chat',
        order: 50,
        advanced: true,
        i18nKey: 'apsis.groupChat.fields.enablePerTurnMemoryRecall',
      }),
    ),
  sharePublicFactsInGroup: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'group_chat',
        order: 60,
        advanced: true,
        i18nKey: 'apsis.groupChat.fields.sharePublicFactsInGroup',
      }),
    ),
})

export interface Config {
  defaultRoutingMode?: Volatile<GroupRoutingMode> | GroupRoutingMode
  defaultMaxRelayHops?: Volatile<number> | number
  humanDisplayName?: Volatile<string> | string
  interruptActiveStreamOnUserMessage?: Volatile<boolean> | boolean
  enablePerTurnMemoryRecall?: Volatile<boolean> | boolean
  sharePublicFactsInGroup?: Volatile<boolean> | boolean
}

export const name = 'apsis-group-chat'

/**
 * Cordis 4.1 dependency contract (`18_phase3_design_and_execution_plan.md` §2.3.1):
 * Only hard dependencies live in top-level `inject`. In Cordis 4.1 every key in `inject`
 * gates activation (`Fiber._refresh`), so optional `@apsis-ai/memory`, `@apsis-ai/core-infra`,
 * `sessionPersistence`, `sessionQuery`, `agents`, and `attachments` are consumed purely via
 * runtime `ctx.get(...)` / child `ctx.inject(...)` scopes to guarantee zero-crash degradation.
 */
export const inject = ['sessions', 'llm', 'apsisAgentProfile'] as const

interface OptionalSessionHandle {
  readonly id: SessionId
  readonly header: Session['header']
  readonly inheritedEventCount?: Session['inheritedEventCount']
  read(
    offset?: number,
    length?: number,
  ): Promise<{
    readonly events: readonly SessionEvent[]
    readonly eventState?: SessionSeedEventState
  }>
  append(events: readonly SessionEvent[]): Promise<void>
  flush(): Promise<void>
  close(): Promise<void>
}

interface OptionalSessionPersistence {
  list(): Promise<readonly { readonly header: Session['header']; readonly revision?: unknown }[]>
  create(
    header: Session['header'],
    options?: { readonly inheritedEventCount?: number },
  ): Promise<OptionalSessionHandle>
  open(
    id: SessionId,
    access: 'read' | 'write',
    options?: { readonly signal?: AbortSignal },
  ): Promise<OptionalSessionHandle>
  stat?(
    id: SessionId,
  ): Promise<{ readonly location?: { readonly kind: string; readonly path: string } } | undefined>
  delete?(id: SessionId): Promise<void>
}

/**
 * Writable `SessionData` backed directly by an exclusively owned `SessionHandle` obtained from
 * `sessionPersistence.open(id, 'write')`, mirroring `PersistedSessionData` so cold group opens
 * can verify `(origin, groupId)` under the write lock BEFORE any `interruptedTurnClosers` append
 * reaches disk (`P1-03`), while still binding the live `SessionDataService` for state reads & forks.
 */
class HandleBackedSessionData extends ReadonlyArraySessionData implements SessionData {
  private readonly handle: OptionalSessionHandle
  private storedCount: number
  private queue: Promise<void> = Promise.resolve()
  private closing: Promise<void> | undefined

  constructor(
    log: CheckSessionLogResult,
    service: SessionDataService,
    handle: OptionalSessionHandle,
    storedCount: number,
  ) {
    super(log, service)
    this.handle = handle
    this.storedCount = storedCount
  }

  protected override get writable(): boolean {
    return true
  }

  override flush(): Promise<void> {
    return this.serial(async () => {
      const suffix = this.snapshotEvents(SessionLogOffset(this.storedCount))
      if (suffix.length > 0) await this.handle.append(suffix)
      this.storedCount += suffix.length
    })
  }

  override close(): Promise<void> {
    return (this.closing ??= this.serial(() => this.handle.close()))
  }

  override async fork(childId: SessionId, options: SessionForkOptions): Promise<SessionData> {
    const { header, options: creation } = buildForkCreation(this, childId, options)
    return await this.service.create(header, creation)
  }

  private serial(operation: () => Promise<void>): Promise<void> {
    const run = this.queue.then(operation)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}

/** DSH child origins that are never independent group chats (`subagent` delegations & native `side` forks, `P2-03`). */
function isExcludedNonGroupOrigin(origin: unknown): boolean {
  return origin === 'subagent' || origin === 'side'
}

interface OptionalSessionQuery {
  listSessions?(): Promise<
    readonly { readonly id?: SessionId; readonly header: Session['header'] }[]
  >
  observeSession?(id: SessionId): Promise<{
    readonly header: Session['header']
    readonly events: readonly SessionEvent[]
    [Symbol.dispose]?: () => void
  }>
  searchSessions?(req: { readonly query: string; readonly limit: number }): Promise<unknown>
}

interface OptionalAttachmentStore {
  saveFileStream?(input: {
    data: AsyncIterable<Uint8Array>; name: string; signal: AbortSignal
  }): Promise<FileBlock['attachment']>
  saveImage?(input: {
    readonly data: Uint8Array
    readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp'
    readonly name?: string
  }): Promise<ImageBlock['attachment']>
  readImage?(ref: ImageBlock['attachment']): Promise<{
    readonly ref: ImageBlock['attachment']
    readonly data: Uint8Array
  }>
  imageHostPath?(ref: ImageBlock['attachment']): string | undefined
  saveFile?(input: {
    readonly data: Uint8Array
    readonly name?: string
  }): Promise<FileBlock['attachment']>
  readFileStream?(ref: FileBlock['attachment']): AsyncIterable<Uint8Array>
  fileHostPath?(ref: FileBlock['attachment']): string | undefined
}

interface OptionalFsMapper {
  processPathFromHostPath?(hostPath: string): string | undefined
}

interface InternalGroupRecord {
  readonly sessionId: string
  readonly groupId: string
  state: GroupSessionLoadState
  persisted: boolean
  /** Monotonic persistence source generation that produced this cold `indexed` record. */
  indexedSourceGeneration?: number
  /**
   * Monotonic persistence source generation at which the primary `sessionPersistence` service
   * directly verified this session as a group chat (never set from `list()` alone or `sessionQuery` fallback).
   */
  persistedVerifiedAtGeneration?: number
  /**
   * True when this cold/live record originated from durable primary `sessionPersistence` (or local creation),
   * distinct from `persistedVerifiedAtGeneration` so revoking verification on a revision bump never
   * misclassifies a primary room as a query-only fallback (`R5-P1-02`).
   */
  indexedFromPrimary?: boolean
  /**
   * True when primary persistence explicitly proved (`not_group`) that disk no longer owns this `groupId`
   * (e.g., same-source log replaced with a different group), preventing `session/disposed` from reviving
   * a stale `indexed` ghost (`R5-P1-02`).
   */
  diskOwnershipRevoked?: boolean
  title: string
  topic: string
  memberAgentIds: string[]
  maxRelayHops: number
  routingMode: GroupRoutingMode
  memoryMode: GroupMemoryMode
  hasTurnStarted: boolean
  hideHumanIdentity: boolean
  humanBio?: string
  userPersonaId?: string
  readonly createdAt: string
  updatedAt: string
  readonly speakerAttributions: Map<string, GroupSpeakerAttributionView>
  /** Incrementally maintained tail window (max `SSE_SPEAKER_WINDOW`) of recent speaker messageIds (`G02`). */
  readonly recentSpeakerIds: string[]
  readonly speakerByMessageId: Map<string, HistoricalSpeakerAttribution>
  /** Count of failed speaker records in `speakerByMessageId` for O(1) context-cache invalidation (`G02`). */
  failedSpeakerCount: number
  readonly humanSpeakerByMessageId: Map<string, string>
}

function recordSpeakerAttributionEntry(
  rec: InternalGroupRecord,
  messageId: string,
  attrView: GroupSpeakerAttributionView,
  attribution: HistoricalSpeakerAttribution,
): void {
  const prev = rec.speakerByMessageId.get(messageId)
  if (prev?.failed) rec.failedSpeakerCount = Math.max(0, rec.failedSpeakerCount - 1)
  if (attribution.failed) rec.failedSpeakerCount += 1
  rec.speakerAttributions.set(messageId, attrView)
  rec.speakerByMessageId.set(messageId, attribution)
  const existingIdx = rec.recentSpeakerIds.indexOf(messageId)
  if (existingIdx !== -1) {
    rec.recentSpeakerIds.splice(existingIdx, 1)
  }
  rec.recentSpeakerIds.push(messageId)
  if (rec.recentSpeakerIds.length > SSE_SPEAKER_WINDOW) {
    rec.recentSpeakerIds.splice(0, rec.recentSpeakerIds.length - SSE_SPEAKER_WINDOW)
  }
}

const DEFAULT_MESSAGES_LIMIT = 50
const MAX_MESSAGES_LIMIT = 200
const VALID_MEMORY_MODES = new Set<GroupMemoryMode>(['readonly', 'incognito'])

function assertValidTopic(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new GroupChatError(
      'Invalid "topic": expected a string.',
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  return raw.trim()
}

function assertOptionalBoolean(raw: unknown, fieldName: string): boolean | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'boolean') {
    throw new GroupChatError(
      `Invalid "${fieldName}": expected a boolean.`,
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  return raw
}

function assertOptionalNullableString(
  raw: unknown,
  fieldName: string,
): string | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw !== 'string') {
    throw new GroupChatError(
      `Invalid "${fieldName}": expected a string or null.`,
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  return raw
}

function assertOptionalMemoryMode(raw: unknown): GroupMemoryMode | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !VALID_MEMORY_MODES.has(raw as GroupMemoryMode)) {
    throw new GroupChatError(
      `Invalid "memoryMode" "${String(raw)}": expected "readonly" or "incognito".`,
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  return raw as GroupMemoryMode
}

function assertOptionalBeforeSeq(raw: unknown): number | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    throw new GroupChatError(
      'Invalid "beforeSeq": expected a finite integer.',
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  return raw
}

function assertMessagesLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_MESSAGES_LIMIT
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new GroupChatError(
      'Invalid "limit": expected a finite number.',
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  return Math.max(1, Math.min(MAX_MESSAGES_LIMIT, Math.floor(raw)))
}

function matchesDedicatedSessionDirName(dirName: string, sessionId: string): boolean {
  const clean = sessionId.replace(/^s_/, '')
  return dirName === sessionId || dirName === clean || dirName === `s_${clean}`
}

function appendSessionTitleSafe(session: Session, rawTitle: string): void {
  const title = rawTitle.trim()
  if (!title) return
  try {
    ;(
      session as unknown as {
        append(type: string, data: unknown): SessionEvent
      }
    ).append('session/title', {
      title,
      messageSeqs: [],
      source: { kind: 'user' },
    })
  } catch {
    // Best-effort sync with DSH `session/title` event stream
  }
}

/**
 * Shared allowlist predicate for public human-authored group timeline messages (`P2-09`):
 * admits ONLY genuine human `user` messages (`source?.kind === 'user'` or legacy source-less user messages)
 * and excludes all plugin/system-injected user sources (`agent-instructions`, `session-reference`,
 * `runtime-context`, `tool-registry`, `skill-catalog`, `apsis:memory-recall`, `compact-checkpoint`, etc.).
 */
export function isPublicGroupUserMessage(
  msg: Pick<Message, 'role'> & { readonly source?: unknown },
): boolean {
  if (msg.role !== 'user') return false
  const source = msg.source
  if (source === undefined || source === null) return true
  if (typeof source !== 'object') return false
  const kind = (source as { kind?: unknown }).kind
  return kind === 'user'
}

function isCompactCheckpointSource(source: unknown): boolean {
  return (
    typeof source === 'object' &&
    source !== null &&
    (source as { kind?: unknown }).kind === 'compact-checkpoint'
  )
}

function isSessionNotFoundError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : ''
  const code = (err as { code?: unknown } | undefined)?.code
  return (
    name === 'SessionPersistenceNotFoundError' ||
    code === 'ENOENT' ||
    /not[-_ ]?found/i.test(err instanceof Error ? err.message : String(err))
  )
}

function isSessionAlreadyOwnedError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : ''
  const code = (err as { code?: unknown } | undefined)?.code
  return (
    name === 'SessionAlreadyOwnedError' ||
    code === 'EBUSY' ||
    /already[-_ ]?owned/i.test(err instanceof Error ? err.message : String(err))
  )
}

function isSessionDataServiceUnavailableError(err: unknown): boolean {
  const code = (err as { code?: unknown } | undefined)?.code
  return code === SESSION_DATA_SERVICE_UNAVAILABLE
}

function isAttachmentNotFoundError(err: unknown): boolean {
  const code = (err as { code?: unknown } | undefined)?.code
  return code === 'ATTACHMENT_NOT_FOUND' || code === 'ENOENT'
}

function verifyHostPathAttachmentIntegrity(
  attachmentId: string,
  bytes: Buffer,
  expectedBytes?: number,
): boolean {
  if (typeof expectedBytes === 'number' && Number.isFinite(expectedBytes) && bytes.byteLength !== expectedBytes) {
    return false
  }
  const match = /^sha256:([a-f0-9]{64})$/i.exec(attachmentId)
  if (!match?.[1]) return true
  const actual = createHash('sha256').update(bytes).digest('hex')
  return actual === match[1].toLowerCase()
}

const INACTIVE_FIBER_STATES = new Set([3, 4, 5])

function isContextFiberActive(targetCtx: Context | undefined): boolean {
  if (!targetCtx) return false
  const state = (targetCtx.fiber as unknown as { state?: unknown } | undefined)?.state
  if (typeof state === 'number' && INACTIVE_FIBER_STATES.has(state)) {
    return false
  }
  return true
}

function assertValidMaxRelayHops(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    throw new GroupChatError(
      'Invalid maxRelayHops: expected a finite integer between 1 and 10.',
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  if (raw < 1 || raw > 10) {
    throw new GroupChatError(
      `Invalid maxRelayHops "${String(raw)}": must be between 1 and 10.`,
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  return raw
}

function assertOptionalString(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') {
    throw new GroupChatError(
      `Invalid "${fieldName}": expected a string.`,
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  return raw
}

function assertNonEmptyString(raw: unknown, fieldName: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new GroupChatError(
      `Invalid "${fieldName}": expected a non-empty string.`,
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  return raw.trim()
}

function assertOptionalKeepRecent(raw: unknown): number | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) {
    throw new GroupChatError(
      'Invalid keepRecentMessages: expected a non-negative integer.',
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  return raw
}

function readSmallUtf8TextFileSafe(hostPath: string): string | null {
  let fd: number | undefined
  try {
    const st = statSync(hostPath)
    if (!st.isFile() || st.size === 0 || st.size > MAX_INLINE_TEXT_FILE_BYTES) {
      return null
    }
    fd = openSync(hostPath, 'r')
    const buf = Buffer.allocUnsafe(st.size)
    const bytesRead = readSync(fd, buf, 0, st.size, 0)
    const slice = buf.subarray(0, bytesRead)
    // Reject binary files containing NUL bytes
    if (slice.includes(0)) return null
    return slice.toString('utf8')
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close error
      }
    }
  }
}

export function apply(ctx: Context, config: Config = {}): void {
  let disposed = false
  const logger = ctx.logger('apsis-group-chat')

  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  // Track the tightest optional Cordis scope so per-room composite lifecycle effects
  // unwind BEFORE `sessionData`, `sessionPersistence`, and `agents` tear down (`P3R3-P1-02`, `A-P2-01`).
  // Also mirror DSH 0.3.0 `AgentLoop.inject` (`tools`, `systemPrompt`, `sessionProjections`) on
  // `agents`-bearing leaves so plugins listening to `agent/created` (e.g. `@deepseek-ai/dsh-cua`
  // calling `createScope(agent.ctx, agent)` -> `scope.ctx.tools` / `scope.ctx.systemPrompt`) satisfy
  // Cordis 4.2.1 strict inject checks while minimal unit tests without those services still pass.
  const AGENT_OPTIONAL_CORE_DEPS = ['tools', 'systemPrompt', 'sessionProjections'] as const
  const attachAgentCoreDepTracker = (baseCtx: Context): (() => Context) => {
    let bestCtx: Context = baseCtx
    let bestRank = 0
    const activeScopes = new Map<Context, number>()
    activeScopes.set(baseCtx, 0)
    const recomputeBest = (): void => {
      let nextCtx = baseCtx
      let nextRank = 0
      for (const [candidate, rank] of activeScopes) {
        if (rank >= nextRank && isContextFiberActive(candidate)) {
          nextCtx = candidate
          nextRank = rank
        }
      }
      bestCtx = nextCtx
      bestRank = nextRank
    }
    const registerSubset = (parentCtx: Context, startIdx: number, depth: number): void => {
      for (let i = startIdx; i < AGENT_OPTIONAL_CORE_DEPS.length; i += 1) {
        const dep = AGENT_OPTIONAL_CORE_DEPS[i]!
        const nextRank = depth + 1
        parentCtx.inject([dep], child => {
          activeScopes.set(child, nextRank)
          if (nextRank >= bestRank) {
            bestCtx = child
            bestRank = nextRank
          }
          child.effect(() => () => {
            activeScopes.delete(child)
            recomputeBest()
          })
          registerSubset(child, i + 1, nextRank)
        })
      }
    }
    registerSubset(baseCtx, 0, 0)
    return () => (isContextFiberActive(bestCtx) ? bestCtx : baseCtx)
  }

  let agentsScopeCtx: Context | undefined
  let sessionDataScopeCtx: Context | undefined
  let persistenceScopeCtx: Context | undefined
  let dataAndPersistenceScopeCtx: Context | undefined
  let dataAndAgentsScopeCtx: Context | undefined
  let persistenceAndAgentsScopeCtx: Context | undefined
  let allDepsScopeCtx: Context | undefined
  let agentsOwnerResolver: (() => Context) | undefined
  let dataAndAgentsOwnerResolver: (() => Context) | undefined
  let persistenceAndAgentsOwnerResolver: (() => Context) | undefined
  let allDepsOwnerResolver: (() => Context) | undefined
  ctx.inject(['agents'], child => {
    agentsScopeCtx = child
    const resolver = attachAgentCoreDepTracker(child)
    agentsOwnerResolver = resolver
    child.effect(() => () => {
      if (agentsScopeCtx === child) {
        agentsScopeCtx = undefined
      }
      if (agentsOwnerResolver === resolver) {
        agentsOwnerResolver = undefined
      }
    })
  })
  ctx.inject(['sessionData'], child => {
    sessionDataScopeCtx = child
    child.effect(() => () => {
      if (sessionDataScopeCtx === child) {
        sessionDataScopeCtx = undefined
      }
    })
    child.inject(['agents'], grand => {
      dataAndAgentsScopeCtx = grand
      const resolver = attachAgentCoreDepTracker(grand)
      dataAndAgentsOwnerResolver = resolver
      grand.effect(() => () => {
        if (dataAndAgentsScopeCtx === grand) {
          dataAndAgentsScopeCtx = undefined
        }
        if (dataAndAgentsOwnerResolver === resolver) {
          dataAndAgentsOwnerResolver = undefined
        }
      })
    })
    child.inject(['sessionPersistence'], grand => {
      dataAndPersistenceScopeCtx = grand
      grand.effect(() => () => {
        if (dataAndPersistenceScopeCtx === grand) {
          dataAndPersistenceScopeCtx = undefined
        }
      })
      grand.inject(['agents'], great => {
        allDepsScopeCtx = great
        const resolver = attachAgentCoreDepTracker(great)
        allDepsOwnerResolver = resolver
        great.effect(() => () => {
          if (allDepsScopeCtx === great) {
            allDepsScopeCtx = undefined
          }
          if (allDepsOwnerResolver === resolver) {
            allDepsOwnerResolver = undefined
          }
        })
      })
    })
  })
  ctx.inject(['sessionPersistence'], child => {
    persistenceScopeCtx = child
    child.effect(() => () => {
      if (persistenceScopeCtx === child) {
        persistenceScopeCtx = undefined
      }
    })
    child.inject(['agents'], grand => {
      persistenceAndAgentsScopeCtx = grand
      const resolver = attachAgentCoreDepTracker(grand)
      persistenceAndAgentsOwnerResolver = resolver
      grand.effect(() => () => {
        if (persistenceAndAgentsScopeCtx === grand) {
          persistenceAndAgentsScopeCtx = undefined
        }
        if (persistenceAndAgentsOwnerResolver === resolver) {
          persistenceAndAgentsOwnerResolver = undefined
        }
      })
    })
  })
  const getRoomOwnerCtx = (): Context =>
    allDepsScopeCtx ??
    dataAndPersistenceScopeCtx ??
    persistenceAndAgentsScopeCtx ??
    dataAndAgentsScopeCtx ??
    persistenceScopeCtx ??
    sessionDataScopeCtx ??
    agentsScopeCtx ??
    ctx
  const getAgentOwnerCtx = (): Context =>
    allDepsOwnerResolver?.() ??
    persistenceAndAgentsOwnerResolver?.() ??
    dataAndAgentsOwnerResolver?.() ??
    agentsOwnerResolver?.() ??
    getRoomOwnerCtx()

  const groupsBySessionId = new Map<string, InternalGroupRecord>()
  /** Negative cache for live non-group sessions so pre-step / inbox / snapshots stay O(1) (`G-P2-03`). */
  const nonGroupSessionIds = new Set<string>()
  /** Persisted revision cache to avoid re-reading unchanged cold JSONL logs. */
  const persistedScannedRevisions = new Map<string, string>()
  /** Revisions explicitly confirmed by primary `sessionPersistence` to be non-group sessions (`R5-P1-05`). */
  const primaryVerifiedNonGroupRevisions = new Map<string, string>()
  interface OwnedSessionDataEntry {
    readonly data: SessionData
    readonly sourceGen: number
    readonly session?: Session
  }
  interface RoomLifecycleDisposerEntry {
    readonly dispose: (options?: { readonly skipFlush?: boolean }) => Promise<void> | void
    readonly sourceGen: number
    readonly session?: Session
  }
  /** SIDs currently inside `createGroupSession` before publication completes (`P1-04`). */
  const creatingSessionIds = new Set<string>()
  /** Owned writable `SessionData` instances bound to sourceGen & exact `Session` (replaces manual persistence handles). */
  const ownedSessionData = new Map<string, OwnedSessionDataEntry>()
  /** Late-settling aborted `sessionData.open` close promises tracked so hot-disable drains them cleanly (`P1-05`). */
  const pendingLateDataCloses = new Set<Promise<void>>()
  /** First-class DSH `Agent` instances registered for `createGroupSession()` rooms (`P3R2-P1-01`). */
  const ownedGroupAgents = new Map<
    string,
    {
      readonly agent: GroupSessionAgent
      readonly detach: () => void
      readonly dispose: (options?: { readonly skipDrain?: boolean }) => Promise<void>
    }
  >()
  /** Owned `GroupSessionAgent` instances currently tearing down (prevents DSH deferred announce-detach from misclassifying them as external agents, `R3-P2-01`). */
  const tearingDownOwnedAgents = new WeakSet<Agent>()
  /** Pure in-memory rooms (never persisted, no `sessionPersistence`) awaiting final record cleanup once their retiring agent finishes deferred detach (`R4-A-P3-01`). */
  const pendingInMemoryDeleteIds = new Set<string>()
  /** Waiters & custom judge hooks attached to messages routed through an external `ReactLoopAgent` (`P3R3-P0-01`, `P3R4-P1-04`). */
  const pendingExternalTurnResults = new Map<
    string,
    {
      readonly sessionId: string
      readonly resolve: (result: RunGroupTurnResult) => void
      readonly reject: (err: unknown) => void
      readonly customJudgeInvoker?: JudgeRouterInvoker
      claimedTurn?: number
    }
  >()
  /** Pending single-speaker retries routed through an external native `ReactLoopAgent` (`A-P1-02`). */
  const pendingExternalRetries = new Map<
    string,
    {
      readonly sessionId: string
      readonly run: (externalTurn: ExternalTurnOwnership) => Promise<RunGroupTurnResult>
      readonly resolve: (result: RunGroupTurnResult) => void
      readonly reject: (err: unknown) => void
      claimedTurn?: number
    }
  >()
  /** Effective human speaker snapshot captured at send/enqueue time before the turn opens (`P1-14`). */
  const pendingHumanSpeakerByMessageId = new Map<
    string,
    {
      readonly sessionId: string
      readonly displayName: string
      readonly personaId: string | null
    }
  >()
  /** Terminal `agent/created` initialization failure per owned group session (`P3R4-P1-05`). */
  const failedInitGroupErrors = new Map<string, unknown>()
  /** Cached image-modality support per `provider\0model` for mixed-roster admission (`P3R3-P2-03`). */
  const modelVisionSupportCache = new Map<string, boolean>()
  /** Cached model context window (tokens, or `null` if model metadata omitted it) per `provider\0model`. */
  const modelContextWindowCache = new Map<string, number | null>()
  /** Per-route monotonic revision preventing slow/stale `resolveModelInfo` probes from overwriting fresher cache entries. */
  const modelInfoCacheRevision = new Map<string, number>()
  /** Routes whose `resolveModelInfo` recently threw, preventing infinite lazy re-probe loops until config/profile updates. */
  const failedModelProbeRoutes = new Set<string>()
  /** Cached token estimate of each member's `SOUL.md` / persona prompt (invalidated on profile updates). */
  const personaTokensCacheByAgentId = new Map<string, number>()
  /** Bounded cache of expanded `FileBlock` token estimates so snapshots avoid repeated filesystem reads. */
  const fileBlockTokenCache = new Map<string, number>()
  /** Last observed per-room, per-member projected system prompt token count (used for composer context gauge). */
  const lastObservedSystemTokensBySessionId = new Map<
    string,
    Map<string, { readonly tokens: number; readonly topicSnapshot: string }>
  >()
  /** In-flight vision capability probe & monotonic revision per group session (`P3R4-P2-03`). */
  const pendingVisionProbes = new Map<string, Promise<void>>()
  const visionProbeRevision = new Map<string, number>()
  /** Sessions whose live relay was interrupted or handled in `agent/pre-step` and must wake remaining inbox items on idle (`G-P1-01`, `P3R2-P1-02`). */
  const pendingWakeOnIdle = new Set<string>()
  const groupPreStepWakeCandidates = new Set<string>()
  const resumingInboxSessions = new Set<string>()
  interface PendingRoomOpenEntry {
    readonly source: unknown
    readonly generation: number
    readonly promise: Promise<GroupSessionView>
    readonly abortController: AbortController
  }
  /** Latest in-flight cold room activation (`open_group`) per session ID, source- & generation-scoped (`R2-P0-01`). */
  const pendingRoomOpens = new Map<string, PendingRoomOpenEntry>()
  /** All currently in-flight cold room activations per session ID (including superseded stale-source attempts). */
  const activeRoomOpensBySession = new Map<string, Set<PendingRoomOpenEntry>>()
  /** Last observed `agent/error` on external `ReactLoopAgent` rooms so pre-claim retry failures propagate real errors (`R2-P2-04`). */
  const lastExternalAgentErrors = new Map<string, unknown>()
  const getShutdownDrainTimeoutMs = (): number => {
    const raw = (config as { readonly shutdownDrainTimeoutMs?: unknown }).shutdownDrainTimeoutMs
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 20 ? Math.floor(raw) : 4000
  }

  /** Race drain promises against the configured bounded timeout, always clearing the timer. */
  const waitBoundedDrain = async (
    promises: readonly Promise<unknown>[],
    timeoutMs: number,
  ): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const drain = Promise.allSettled(promises).then(() => undefined)
    const timeout = new Promise<void>(resolveTimeout => {
      timer = setTimeout(() => {
        timedOut = true
        resolveTimeout()
      }, timeoutMs)
      if (typeof timer === 'object' && typeof timer.unref === 'function') {
        timer.unref()
      }
    })
    try {
      await Promise.race([drain, timeout])
      return timedOut
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    }
  }

  /**
   * Unlink `scope.rawDispose` from `ownerCtx.fiber._disposables` so `ownerCtx.effect` can gate
   * scope disposal behind `agent.waitAnnounceSettled()` even on plugin/root Context unmount (`R3-P2-02`).
   */
  const detachRawScopeDisposer = (
    ownerCtx: Context,
    rawDispose: (() => Promise<void> | void) | undefined,
  ): boolean => {
    if (!rawDispose) return false
    const fiber = (
      ownerCtx as unknown as {
        readonly fiber?: { readonly _disposables?: { delete?: (fn: unknown) => boolean } }
      }
    ).fiber
    if (typeof fiber?._disposables?.delete !== 'function') return false
    try {
      return fiber._disposables.delete(rawDispose)
    } catch {
      return false
    }
  }
  /** Per-room composite Cordis lifecycle disposers bound to sourceGen & exact `Session` (`R5-P0-01`). */
  const roomLifecycleDisposers = new Map<string, RoomLifecycleDisposerEntry>()
  /** Captured teardown disposers bound to exact external agent objects (`P1-01`, `R4-P0-02`). */
  const capturedExternalAgentDisposers = new Map<
    string,
    { readonly agent: object; readonly dispose: () => Promise<void> | void }
  >()
  /** Captured `agents.enter` detachers bound to exact external agent objects (`P1-01`, `R4-P0-02`). */
  const capturedExternalAgentDetachers = new Map<
    string,
    { readonly agent: object; readonly detach: () => void }
  >()
  /** Captured `sessions.enter` detachers bound to exact external session objects (`P1-01`, `R4-P0-02`). */
  const capturedExternalSessionDetachers = new Map<
    string,
    { readonly session: object; readonly detach: () => void }
  >()
  /**
   * Ref-counted per-SID lifecycle observers (`R5-P0-04`, `R5-P1-01`, `R5-P2-03`):
   * Tracks `sessionCreatedSeq` and `recordVersion` ONLY while at least one async read, scan,
   * attachment fetch, or delete is actively observing `sid`, guaranteeing zero unbounded growth
   * when ordinary/subagent sessions come and go!
   */
  interface SessionLifecycleWatchEntry {
    refs: number
    sessionCreatedSeq: number
    recordVersion: number
  }
  const watchedSessionLifecycles = new Map<string, SessionLifecycleWatchEntry>()
  const watchSessionLifecycle = (
    sid: string,
  ): {
    readonly getSessionCreatedSeq: () => number
    readonly getRecordVersion: () => number
    readonly release: () => void
  } => {
    let entry = watchedSessionLifecycles.get(sid)
    if (!entry) {
      entry = { refs: 0, sessionCreatedSeq: 0, recordVersion: 0 }
      watchedSessionLifecycles.set(sid, entry)
    }
    entry.refs += 1
    let released = false
    const captured = entry
    return {
      getSessionCreatedSeq: () => captured.sessionCreatedSeq,
      getRecordVersion: () => captured.recordVersion,
      release: () => {
        if (released) return
        released = true
        captured.refs -= 1
        if (captured.refs <= 0 && watchedSessionLifecycles.get(sid) === captured) {
          watchedSessionLifecycles.delete(sid)
        }
      },
    }
  }
  const bumpSessionCreatedSeq = (sid: string): void => {
    const entry = watchedSessionLifecycles.get(sid)
    if (entry) {
      entry.sessionCreatedSeq += 1
    }
  }
  const bumpRoomRecordVersion = (sid: string): void => {
    const entry = watchedSessionLifecycles.get(sid)
    if (entry) {
      entry.recordVersion += 1
    }
  }
  /** Optional `@apsis-ai/memory` session disposer registrations for owned rooms. */
  const memorySessionDisposers = new Map<string, () => void>()
  /** Exact live `Session` object instances verified to contain a `plugin:apsis-group-chat/session` envelope -> `groupId` (`R3-P0-01`). */
  const verifiedGroupSessionObjects = new WeakMap<Session, string>()
  /** Exact live `Session` object instances already verified to lack a group envelope (O(1) negative cache, `G-P2-03` + `R3-P0-01`). */
  const verifiedNonGroupSessionObjects = new WeakSet<Session>()
  /** Maps `sid -> persistenceSourceGeneration` currently executing `delete_group` so cross-source switches never block new-source scans (`R3-P1-01`). */
  const deletingSessionSourceGen = new Map<string, number>()
  interface PendingRoomDeleteEntry {
    readonly sourceIdentity: unknown
    readonly sourceGen: number
    readonly targetSession?: Session
    readonly promise: Promise<DeleteGroupSessionResult>
  }
  /** Per-SID mutual exclusion / same-source coalescing for concurrent `deleteGroupSession` calls (`R3-P1-04`). */
  const pendingRoomDeletes = new Map<string, PendingRoomDeleteEntry>()
  /** Monotonic per-session deletion generation guard so outstanding async cold reads/sends never resurrect or target deleted rooms (`P1-03`). */
  const sessionDeleteGeneration = new Map<string, number>()
  /** Rooms currently running manual `compact_group` (mutual exclusion with concurrent compactions & turns). */
  const activeCompactions = new Set<string>()
  /** Rooms currently admitting or running a `retry_speaker` turn (re-entrancy guard across cold-room wake). */
  const pendingRetryAdmissions = new Set<string>()
  const activeRetries = new Set<string>()
  /** Last observed `provider\0model` per agent profile to trigger vision re-probing on profile edits. */
  const profileModelSigByAgentId = new Map<string, string>()

  const getDeleteGeneration = (sid: string): number => sessionDeleteGeneration.get(sid) ?? 0
  const bumpDeleteGeneration = (sid: string): number => {
    const next = getDeleteGeneration(sid) + 1
    sessionDeleteGeneration.set(sid, next)
    return next
  }
  const isDeletingInActiveSource = (
    sid: string,
    sourceGen: number = persistenceSourceGeneration,
  ): boolean => deletingSessionSourceGen.get(sid) === sourceGen
  const isDeletedOrDeleting = (
    sid: string,
    expectedGen: number,
    expectedSourceGen: number = persistenceSourceGeneration,
  ): boolean =>
    disposed ||
    isDeletingInActiveSource(sid, expectedSourceGen) ||
    getDeleteGeneration(sid) !== expectedGen

  // Capture real `AgentHandle.dispose()` & `sessions.enter()` teardown closures for natively resumed/created
  // rooms so `delete_group` can cleanly release `agent.scope`, close JSONL write handles, and vacate BOTH
  // `agents` and `sessions` registries even when `@apsis-ai/memory` is disabled (`P1-01`).
  // Uses the shared Symbol-keyed method hook chain on the underlying target service so `@apsis-ai/memory`
  // and `@apsis-ai/group-chat` can load/unload in ANY order without clobbering each other's hooks (`P1-06`).
  const APSIS_LIFECYCLE_METHOD_HOOK_CHAIN_SYM = Symbol.for('apsis.lifecycle.methodHookChain.v1')
  interface SharedLifecycleMethodHookEntry {
    readonly before?: (args: readonly unknown[]) => (() => void) | void
    readonly after?: (result: unknown, args: readonly unknown[]) => void
  }
  interface SharedLifecycleMethodHookSlot {
    readonly original: (...args: unknown[]) => unknown
    readonly hadOwnProperty: boolean
    readonly wrapper: (...args: unknown[]) => unknown
    readonly isAsync: boolean
    readonly hooks: Set<SharedLifecycleMethodHookEntry>
  }
  const attachSharedLifecycleMethodHook = (
    raw: Record<PropertyKey, unknown>,
    methodName: string,
    isAsync: boolean,
    hook: SharedLifecycleMethodHookEntry,
  ): (() => void) => {
    let registry = raw[APSIS_LIFECYCLE_METHOD_HOOK_CHAIN_SYM] as
      | Map<string, SharedLifecycleMethodHookSlot>
      | undefined
    if (!registry) {
      registry = new Map<string, SharedLifecycleMethodHookSlot>()
      Object.defineProperty(raw, APSIS_LIFECYCLE_METHOD_HOOK_CHAIN_SYM, {
        value: registry,
        configurable: true,
        writable: true,
      })
    }
    let slot = registry.get(methodName)
    if (!slot) {
      const original = raw[methodName]
      if (typeof original !== 'function') {
        return () => {}
      }
      const hadOwnProperty = Object.prototype.hasOwnProperty.call(raw, methodName)
      const origFn = original as (...args: unknown[]) => unknown
      const hooks = new Set<SharedLifecycleMethodHookEntry>()
      const wrapper = isAsync
        ? async function (this: unknown, ...args: unknown[]) {
            const invokedHooks = [...hooks]
            const cleanups: Array<() => void> = []
            for (const h of invokedHooks) {
              try {
                const cleanup = h.before?.(args)
                if (typeof cleanup === 'function') cleanups.push(cleanup)
              } catch {
                // Observer isolation
              }
            }
            try {
              const result = await Reflect.apply(origFn, this, args)
              for (const h of invokedHooks) {
                try {
                  h.after?.(result, args)
                } catch {
                  // Observer isolation
                }
              }
              return result
            } finally {
              for (const fn of cleanups) {
                try {
                  fn()
                } catch {
                  // Cleanup isolation
                }
              }
            }
          }
        : function (this: unknown, ...args: unknown[]) {
            const invokedHooks = [...hooks]
            const cleanups: Array<() => void> = []
            for (const h of invokedHooks) {
              try {
                const cleanup = h.before?.(args)
                if (typeof cleanup === 'function') cleanups.push(cleanup)
              } catch {
                // Observer isolation
              }
            }
            try {
              const result = Reflect.apply(origFn, this, args)
              for (const h of invokedHooks) {
                try {
                  h.after?.(result, args)
                } catch {
                  // Observer isolation
                }
              }
              return result
            } finally {
              for (const fn of cleanups) {
                try {
                  fn()
                } catch {
                  // Cleanup isolation
                }
              }
            }
          }
      slot = { original: origFn, hadOwnProperty, wrapper, isAsync, hooks }
      registry.set(methodName, slot)
      raw[methodName] = wrapper
    }
    slot.hooks.add(hook)
    const activeSlot = slot
    const activeRegistry = registry
    let removed = false
    return () => {
      if (removed) return
      removed = true
      activeSlot.hooks.delete(hook)
      if (activeSlot.hooks.size === 0) {
        if (activeRegistry.get(methodName) === activeSlot) {
          activeRegistry.delete(methodName)
        }
        if (raw[methodName] === activeSlot.wrapper) {
          if (activeSlot.hadOwnProperty) {
            raw[methodName] = activeSlot.original
          } else {
            delete raw[methodName]
          }
        }
        if (activeRegistry.size === 0) {
          delete raw[APSIS_LIFECYCLE_METHOD_HOOK_CHAIN_SYM]
        }
      }
    }
  }

  ctx.inject(['agents'], child => {
    child.effect(() => {
      const svc = child.agents as unknown as Record<PropertyKey, unknown>
      const raw = (svc[cordisSymbols.original] ?? svc) as Record<PropertyKey, unknown>
      let hookActive = true
      const detachFns: Array<() => void> = []

      const captureHandleDispose = (result: unknown): void => {
        if (!hookActive) return
        const handle = result as
          | { agent?: { id?: unknown }; dispose?: () => Promise<void> }
          | undefined
        if (handle?.agent?.id && typeof handle.dispose === 'function') {
          const sid = String(handle.agent.id).trim().replace(/^s_/, '')
          if (sid) {
            capturedExternalAgentDisposers.set(sid, {
              agent: handle.agent,
              dispose: () => handle.dispose!(),
            })
          }
        }
      }

      detachFns.push(
        attachSharedLifecycleMethodHook(raw, 'create', true, { after: captureHandleDispose }),
        attachSharedLifecycleMethodHook(raw, 'resume', true, { after: captureHandleDispose }),
        attachSharedLifecycleMethodHook(raw, 'createFromData', true, {
          after: captureHandleDispose,
        }),
        attachSharedLifecycleMethodHook(raw, 'register', false, {
          after(result, args) {
            if (!hookActive) return
            const agent = args[0] as { id?: unknown } | undefined
            const disposer = result as (() => Promise<void> | void) | undefined
            if (agent?.id && typeof disposer === 'function') {
              const sid = String(agent.id).trim().replace(/^s_/, '')
              const existing = sid ? capturedExternalAgentDisposers.get(sid) : undefined
              if (sid && (!existing || existing.agent !== agent)) {
                capturedExternalAgentDisposers.set(sid, { agent, dispose: disposer })
              }
            }
          },
        }),
        attachSharedLifecycleMethodHook(raw, 'enter', false, {
          after(result, args) {
            if (!hookActive) return
            const agent = args[0] as { id?: unknown } | undefined
            const detach = result as (() => void) | undefined
            if (agent?.id && typeof detach === 'function') {
              const sid = String(agent.id).trim().replace(/^s_/, '')
              if (sid) {
                capturedExternalAgentDetachers.set(sid, { agent, detach })
              }
            }
          },
        }),
      )

      return () => {
        hookActive = false
        for (const detach of detachFns) {
          detach()
        }
      }
    })
  })

  ctx.inject(['sessions'], child => {
    child.effect(() => {
      const svc = child.sessions as unknown as Record<PropertyKey, unknown>
      const raw = (svc[cordisSymbols.original] ?? svc) as Record<PropertyKey, unknown>
      let hookActive = true
      const detachEnter = attachSharedLifecycleMethodHook(raw, 'enter', false, {
        after(result, args) {
          if (!hookActive) return
          const session = args[0] as { id?: unknown } | undefined
          const detach = result as (() => void) | undefined
          if (session?.id && typeof detach === 'function') {
            const sid = String(session.id).trim().replace(/^s_/, '')
            if (sid) {
              bumpSessionCreatedSeq(sid)
              capturedExternalSessionDetachers.set(sid, { session, detach })
            }
          }
        },
      })
      return () => {
        hookActive = false
        detachEnter()
      }
    })
  })

  const listeners = new Set<(snapshot: ApsisGroupChatSnapshot) => void>()
  const requestObservers = new Set<
    (info: {
      readonly sessionId: string
      readonly speaker: GroupMemberInfo
      readonly relayHop: number
      readonly request: ProjectedSpeakerRequest
    }) => void
  >()

  let revision = 1
  let lastError: ApsisLastError | null = null
  let webBridge: GroupChatWebBridgeHandle | undefined
  let unregisterStreamTopic: (() => void) | undefined
  let unsubscribeProfiles: (() => void) | undefined
  interface ActivePersistedIndexScan {
    readonly scanId: number
    readonly generation: number
    readonly source: unknown
    readonly queryGeneration: number
    usedQueryFallback: boolean
    readonly promise: Promise<void>
  }
  let activeIndexScan: ActivePersistedIndexScan | null = null
  let nextScanId = 1
  let rescanRequestedGeneration = -1
  let activePersistenceSourceIdentity: unknown = undefined
  let persistenceSourceGeneration = 0
  let activeSessionQueryIdentity: unknown = undefined
  let sessionQueryGeneration = 0
  let persistedIndexReady = false
  let indexedPersistenceSource: unknown = undefined
  let indexedPersistenceGeneration = -1
  let lastEmittedIndexReady: boolean | undefined = undefined
  let lastEmittedPersistenceConnected: boolean | undefined = undefined
  const sourceChangedWaiters = new Set<() => void>()

  // R4-P1-02: Never clear `sourceChangedWaiters` wholesale before checking each waiter's
  // `isSuperseded()` predicate; each settled waiter removes itself inside `done()`.
  const notifySourceChanged = (): void => {
    if (sourceChangedWaiters.size === 0) return
    const waiters = [...sourceChangedWaiters]
    for (const wake of waiters) {
      wake()
    }
  }

  const waitScanOrSourceChange = (
    scan: ActivePersistedIndexScan,
    expectedGen: number,
  ): Promise<void> => {
    const isSuperseded = (): boolean =>
      disposed ||
      persistenceSourceGeneration !== expectedGen ||
      (scan.usedQueryFallback && sessionQueryGeneration !== scan.queryGeneration)
    if (isSuperseded()) {
      return Promise.resolve()
    }
    return new Promise<void>(resolveWait => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        sourceChangedWaiters.delete(onSourceWake)
        resolveWait()
      }
      const onSourceWake = (): void => {
        if (isSuperseded()) {
          done()
        }
      }
      sourceChangedWaiters.add(onSourceWake)
      void scan.promise.then(done, done)
    })
  }

  const emitRoomEvent = (sid: string, event: GroupRoomStreamEvent): void => {
    if (disposed) return
    webBridge?.emitRoomEvent(sid, event)
  }

  const getSessionsSvc = (): SessionStore | undefined =>
    (ctx as unknown as { get(k: 'sessions'): SessionStore | undefined }).get('sessions')

  const getLlmSvc = (): LlmRuntime =>
    (ctx as unknown as { get(k: 'llm'): LlmRuntime }).get('llm')

  const getProfileSvc = (): ApsisAgentProfileService =>
    (ctx as unknown as { get(k: 'apsisAgentProfile'): ApsisAgentProfileService }).get(
      'apsisAgentProfile',
    )

  const getCoreInfra = (): ApsisCoreInfraService | undefined =>
    (ctx as unknown as { get(k: 'apsisCoreInfra'): ApsisCoreInfraService | undefined }).get(
      'apsisCoreInfra',
    )

  const getMemorySvc = (): OptionalGroupMemoryProvider | undefined =>
    (ctx as unknown as { get(k: 'apsisMemory'): OptionalGroupMemoryProvider | undefined }).get(
      'apsisMemory',
    )

  const getDefaultModelSvc = (): Context['agentDefaultModel'] | undefined =>
    (
      ctx as unknown as { get(k: 'agentDefaultModel'): Context['agentDefaultModel'] | undefined }
    ).get('agentDefaultModel')

  const getAgentsSvc = (): AgentRegistry | undefined =>
    (ctx as unknown as { get(k: 'agents'): AgentRegistry | undefined }).get('agents')

  const getSessionDataSvc = (): SessionDataService | undefined =>
    (ctx as unknown as { get(k: 'sessionData'): SessionDataService | undefined }).get('sessionData')

  const getSessionPersistenceSvc = (): OptionalSessionPersistence | undefined =>
    (
      ctx as unknown as { get(k: 'sessionPersistence'): OptionalSessionPersistence | undefined }
    ).get('sessionPersistence')

  const getSessionQuerySvc = (): OptionalSessionQuery | undefined =>
    (ctx as unknown as { get(k: 'sessionQuery'): OptionalSessionQuery | undefined }).get(
      'sessionQuery',
    )

  const getAttachmentsSvc = (): OptionalAttachmentStore | undefined =>
    (ctx as unknown as { get(k: 'attachments'): OptionalAttachmentStore | undefined }).get(
      'attachments',
    )

  const getFsMapperSvc = (): OptionalFsMapper | undefined =>
    (ctx as unknown as { get(k: 'fs'): OptionalFsMapper | undefined }).get('fs')

  const getDefaultRoutingMode = (): GroupRoutingMode => {
    const raw = readVolatile(config.defaultRoutingMode, 'mention_and_judge')
    return VALID_ROUTING_MODES.has(raw) ? raw : 'mention_and_judge'
  }

  const getDefaultMaxRelayHops = (): number => {
    const raw = Number(readVolatile(config.defaultMaxRelayHops, 3))
    if (!Number.isFinite(raw)) return 3
    return Math.max(1, Math.min(10, Math.floor(raw)))
  }

  const getHumanDisplayName = (): string => {
    const raw = String(readVolatile(config.humanDisplayName, 'User')).trim()
    return raw || 'User'
  }

  interface ResolvedEffectiveHumanIdentity {
    readonly displayName: string
    readonly bio?: string
    readonly avatar?: string
    readonly resolvedUserPersonaId: string | null
    readonly userPersonaMissing: boolean
  }

  const resolveEffectiveHumanIdentity = (
    rec: Pick<InternalGroupRecord, 'userPersonaId' | 'humanBio'>,
  ): ResolvedEffectiveHumanIdentity => {
    const fallbackName = getHumanDisplayName()
    const roomBio = rec.humanBio?.trim() || undefined
    const profileSvc = getProfileSvc()
    const explicitPersonaId = rec.userPersonaId?.trim() || undefined

    if (explicitPersonaId) {
      let persona: ReturnType<ApsisAgentProfileService['getUserPersona']>
      try {
        persona =
          typeof profileSvc?.getUserPersona === 'function'
            ? profileSvc.getUserPersona(explicitPersonaId)
            : undefined
      } catch {
        persona = undefined
      }
      if (persona) {
        const bio = roomBio || persona.bio.trim() || undefined
        return {
          displayName: persona.displayName.trim() || fallbackName,
          ...(bio ? { bio } : {}),
          ...(persona.avatar ? { avatar: persona.avatar } : {}),
          resolvedUserPersonaId: persona.personaId,
          userPersonaMissing: false,
        }
      }
      return {
        displayName: fallbackName,
        ...(roomBio ? { bio: roomBio } : {}),
        resolvedUserPersonaId: null,
        userPersonaMissing: true,
      }
    }

    let activePersona: ReturnType<ApsisAgentProfileService['getActiveUserPersona']>
    try {
      activePersona =
        typeof profileSvc?.getActiveUserPersona === 'function'
          ? profileSvc.getActiveUserPersona()
          : undefined
    } catch {
      activePersona = undefined
    }
    if (activePersona) {
      const bio = roomBio || activePersona.bio.trim() || undefined
      return {
        displayName: activePersona.displayName.trim() || fallbackName,
        ...(bio ? { bio } : {}),
        ...(activePersona.avatar ? { avatar: activePersona.avatar } : {}),
        resolvedUserPersonaId: activePersona.personaId,
        userPersonaMissing: false,
      }
    }

    return {
      displayName: fallbackName,
      ...(roomBio ? { bio: roomBio } : {}),
      resolvedUserPersonaId: null,
      userPersonaMissing: false,
    }
  }

  const getInterruptActiveStream = (): boolean =>
    Boolean(readVolatile(config.interruptActiveStreamOnUserMessage, true))

  const getEnablePerTurnRecall = (): boolean =>
    Boolean(readVolatile(config.enablePerTurnMemoryRecall, true))

  const getSharePublicFacts = (): boolean =>
    Boolean(readVolatile(config.sharePublicFactsInGroup, true))

  const normalizeSessionId = (sessionOrId: Session | string): string => {
    if (typeof sessionOrId === 'string') {
      return sessionOrId.trim().replace(/^s_/, '')
    }
    return String(sessionOrId.id).trim().replace(/^s_/, '')
  }

  /**
   * Unwrap Cordis 4 `Service` bound proxies to their stable underlying service instance identity.
   * Cordis returns a fresh Proxy wrapper on every `ctx.get(...)` call for `Service` subclasses, so
   * raw `===` on returned proxies is always `false` and would pin `indexReady` to `false` forever.
   */
  const unwrapServiceIdentity = (svc: unknown): unknown => {
    if (svc !== null && (typeof svc === 'object' || typeof svc === 'function')) {
      return (svc as Record<PropertyKey, unknown>)[cordisSymbols.original] ?? svc
    }
    return svc
  }

  /**
   * Verify that the exact `SessionDataService` instance frozen before an async create/open
   * is STILL the active mounted `ctx.sessionData` instance (preventing binding to an expired
   * service across a `sessionData` hot-reload, `P2-01`).
   */
  const isSessionDataInstanceLive = (expectedIdentity: unknown): boolean => {
    if (expectedIdentity === undefined) return false
    const current = getSessionDataSvc()
    if (!current) return false
    const currentIdentity = unwrapServiceIdentity(current)
    if (currentIdentity !== expectedIdentity) return false
    const svcCtx = (currentIdentity as { readonly ctx?: Context } | undefined)?.ctx
    if (svcCtx && !isContextFiberActive(svcCtx)) return false
    return true
  }

  const getPersistedIndexSource = (): unknown => {
    const persistence = getSessionPersistenceSvc()
    if (persistence) return unwrapServiceIdentity(persistence)
    const sessionQuery = getSessionQuerySvc()
    if (sessionQuery?.listSessions && sessionQuery?.observeSession) {
      return unwrapServiceIdentity(sessionQuery)
    }
    return undefined
  }

  const computeVisibleIndexReady = (source: unknown): boolean =>
    source === undefined
      ? true
      : persistedIndexReady &&
        indexedPersistenceSource === source &&
        indexedPersistenceGeneration === persistenceSourceGeneration

  /**
   * Synchronize active persistence source identity and monotonic generation.
   * Whenever the underlying persistence/query source mounts, swaps, or unmounts:
   * - Bumps `persistenceSourceGeneration` and wakes any in-flight scan waiters immediately.
   * - Clears source-scoped revision caches and purges stale cold `indexed` records (keeping live sessions).
   * - Flags `changed` whenever either the source switched OR externally visible `indexReady` diverged
   *   from `lastEmittedIndexReady` (so unmounting a failed source still pushes `indexReady: true`).
   */
  const syncPersistenceSourceState = (): {
    readonly source: unknown
    readonly generation: number
    readonly queryIdentity: unknown
    readonly queryGeneration: number
    readonly changed: boolean
    readonly visibleIndexReady: boolean
    readonly persistenceConnected: boolean
  } => {
    const currentSource = getPersistedIndexSource()
    const hasDurablePersistence = getSessionPersistenceSvc() !== undefined
    const rawQuery = getSessionQuerySvc()
    const currentQueryIdentity = rawQuery ? unwrapServiceIdentity(rawQuery) : undefined
    let changed = false
    let shouldWakeWaiters = false
    if (currentQueryIdentity !== activeSessionQueryIdentity) {
      activeSessionQueryIdentity = currentQueryIdentity
      sessionQueryGeneration += 1
      shouldWakeWaiters = true
      // R3-P1-02 & R5-P1-02: Evict ONLY cold `indexed` records that came purely from `sessionQuery`
      // fallback (`indexedFromPrimary !== true`), NEVER primary-owned rooms whose verification was
      // temporarily cleared on a revision bump! If any record is evicted, also clear `persistedIndexReady`
      // so the next scan rebuilds an authoritative catalog instead of publishing a partial dual-true list.
      let evictedAnyQueryFallback = false
      for (const [sid, rec] of [...groupsBySessionId.entries()]) {
        if (rec.state !== 'indexed') continue
        if (rec.indexedFromPrimary === true || rec.persistedVerifiedAtGeneration !== undefined) {
          continue
        }
        if (getSessionsSvc()?.get(sid as SessionId)) continue
        groupsBySessionId.delete(sid)
        persistedScannedRevisions.delete(sid)
        nonGroupSessionIds.delete(sid)
        bumpRoomRecordVersion(sid)
        evictedAnyQueryFallback = true
        changed = true
      }
      if (evictedAnyQueryFallback || (hasDurablePersistence && activeIndexScan?.usedQueryFallback)) {
        persistedIndexReady = false
        indexedPersistenceSource = undefined
        indexedPersistenceGeneration = -1
        changed = true
      }
    }
    if (currentSource !== activePersistenceSourceIdentity) {
      activePersistenceSourceIdentity = currentSource
      persistenceSourceGeneration += 1
      persistedIndexReady = false
      indexedPersistenceSource = undefined
      indexedPersistenceGeneration = -1
      persistedScannedRevisions.clear()
      primaryVerifiedNonGroupRevisions.clear()
      for (const [sid, rec] of [...groupsBySessionId.entries()]) {
        if (rec.state !== 'indexed') continue
        if (getSessionsSvc()?.get(sid as SessionId)) continue
        groupsBySessionId.delete(sid)
        nonGroupSessionIds.delete(sid)
        bumpRoomRecordVersion(sid)
      }
      for (const sid of [...nonGroupSessionIds]) {
        if (!getSessionsSvc()?.get(sid as SessionId)) {
          nonGroupSessionIds.delete(sid)
        }
      }
      // R2-P0-01: Abort superseded in-flight cold room opens from previous persistence sources immediately
      for (const entries of activeRoomOpensBySession.values()) {
        for (const entry of entries) {
          if (entry.generation !== persistenceSourceGeneration && !entry.abortController.signal.aborted) {
            entry.abortController.abort(
              toAbortError({ kind: 'disposed' }, 'Session persistence source changed during open'),
            )
          }
        }
      }
      changed = true
      shouldWakeWaiters = true
    }
    if (shouldWakeWaiters) {
      notifySourceChanged()
    }
    const visibleIndexReady = computeVisibleIndexReady(currentSource)
    // R3-P1-01: `persistenceConnected` reflects durable `sessionPersistence` ONLY (never query-only fallback).
    const persistenceConnected = hasDurablePersistence
    if (lastEmittedIndexReady !== undefined && lastEmittedIndexReady !== visibleIndexReady) {
      changed = true
    }
    if (
      lastEmittedPersistenceConnected !== undefined &&
      lastEmittedPersistenceConnected !== persistenceConnected
    ) {
      changed = true
    }
    return {
      source: currentSource,
      generation: persistenceSourceGeneration,
      queryIdentity: activeSessionQueryIdentity,
      queryGeneration: sessionQueryGeneration,
      changed,
      visibleIndexReady,
      persistenceConnected,
    }
  }

  const lookupLiveSession = (sessionOrId: Session | string): Session | undefined => {
    const sessions = getSessionsSvc()
    if (!sessions || typeof sessions.get !== 'function') return undefined
    if (typeof sessionOrId !== 'string') {
      const live =
        sessions.get(sessionOrId.id) ??
        sessions.get(normalizeSessionId(sessionOrId) as SessionId)
      // R5-A-P2-01: Verify a passed `Session` handle is still the exact live instance registered
      // in `SessionStore` (never treat detached/deleted stale `Session` objects as live).
      return live === sessionOrId ? live : undefined
    }
    const trimmed = sessionOrId.trim()
    if (!trimmed) return undefined
    const clean = trimmed.replace(/^s_/, '')
    return sessions.get(clean as SessionId) ?? sessions.get(trimmed as SessionId)
  }

  const lookupLiveAgent = (sessionId: string): Agent | undefined => {
    const agents = getAgentsSvc()
    if (!agents) return undefined
    const clean = sessionId.replace(/^s_/, '')
    return agents.get(clean as SessionId)
  }

  /**
   * R4-P0-01: Any public API accepting `Session | string` must preserve exact `Session` object
   * identity before normalizing to a string SID so a stale/detached `Session` from an unmounted
   * source can never read, open, retry, stop, or delete a different room sharing the same SID.
   */
  const assertLiveSessionHandleMatches = (
    sessionOrId: Session | string,
    sid: string,
  ): { readonly session: Session; readonly rec: InternalGroupRecord } | undefined => {
    if (typeof sessionOrId === 'string') return undefined
    const live = lookupLiveSession(sessionOrId)
    if (live !== sessionOrId) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    const rec = ensureGroupRecord(sessionOrId)
    if (!rec) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    return { session: sessionOrId, rec }
  }

  /**
   * Fail closed with retryable `409 APSIS_GROUP_BUSY` whenever a room still has a tearing-down
   * `GroupSessionAgent` awaiting DSH deferred announce-detach or an agent bound to a stale session
   * instance, preventing `open_group` / `send_message` / `retry_speaker` from succeeding with 200
   * and routing into a retiring agent that drops messages (`R4-A-P1-01`).
   */
  const assertNoTearingDownOrStaleAgent = (sid: string, currentSession?: Session): void => {
    const existingAgent = lookupLiveAgent(sid)
    if (!existingAgent) return
    if (tearingDownOwnedAgents.has(existingAgent)) {
      throw new GroupChatError(
        `Group chat session "${sid}" is still finishing shutdown; retry shortly.`,
        'APSIS_GROUP_BUSY',
        409,
      )
    }
    if (
      existingAgent instanceof GroupSessionAgent &&
      ownedGroupAgents.get(sid)?.agent !== existingAgent
    ) {
      throw new GroupChatError(
        `Group chat session "${sid}" has a retiring agent still detaching; retry shortly.`,
        'APSIS_GROUP_BUSY',
        409,
      )
    }
    if (currentSession !== undefined && existingAgent.session !== currentSession) {
      throw new GroupChatError(
        `Group chat session "${sid}" has a mismatched agent still detaching; retry shortly.`,
        'APSIS_GROUP_BUSY',
        409,
      )
    }
  }

  const readSessionEventsSafe = (session: Session): readonly SessionEvent[] => {
    const maybe = session as unknown as { snapshotEvents?: () => readonly SessionEvent[] }
    if (typeof maybe.snapshotEvents === 'function') {
      try {
        return maybe.snapshotEvents()
      } catch {
        return []
      }
    }
    return []
  }

  const waitWithAbort = async <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (!signal) return await promise
    if (signal.aborted) {
      throw toAbortError(signal.reason, 'Operation aborted')
    }
    return await new Promise<T>((resolvePromise, rejectPromise) => {
      const onAbort = (): void => {
        rejectPromise(toAbortError(signal.reason, 'Operation aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        val => {
          signal.removeEventListener('abort', onAbort)
          resolvePromise(val)
        },
        err => {
          signal.removeEventListener('abort', onAbort)
          rejectPromise(err)
        },
      )
    })
  }

  const flushSessionSafe = async (session: Session): Promise<void> => {
    if (disposed) return
    const store = (
      ctx as unknown as {
        get(k: 'sessions'): (SessionStore & { flush?(s: Session): Promise<boolean> }) | undefined
      }
    ).get('sessions')
    if (store && typeof store.flush === 'function') {
      await store.flush(session).catch(() => {})
      // Second barrier after microtask settlement: defeats DSH 0.3.0 `JsonlSessionHandle.drainLive()`
      // reusing a stale already-resolved empty `this.draining` promise before its `.finally()` runs.
      if (!disposed && lookupLiveSession(session) === session) {
        await store.flush(session).catch(() => {})
      }
    }
  }

  const emitChange = (): void => {
    if (disposed) return
    syncPersistenceSourceState()
    lastEmittedIndexReady = computeVisibleIndexReady(activePersistenceSourceIdentity)
    lastEmittedPersistenceConnected = getSessionPersistenceSvc() !== undefined
    revision += 1
    getCoreInfra()?.publishStreamTopic('groups')
    if (listeners.size > 0) {
      const snap = buildSnapshot()
      for (const fn of listeners) {
        try {
          fn(snap)
        } catch {
          // Subscriber isolation
        }
      }
    }
  }

  const reportError = (where: string, err: unknown): ApsisLastError => {
    const message = formatErrorMessage(err)
    logger.warn(`[${where}] ${message}`)
    const entry: ApsisLastError = {
      at: Date.now(),
      where,
      message,
    }
    lastError = entry
    emitChange()
    return entry
  }

  const resolveRosterMembers = (memberAgentIds: readonly string[]): GroupMemberInfo[] => {
    const profiles = getProfileSvc()
    const members: GroupMemberInfo[] = []
    for (const id of memberAgentIds) {
      const p = profiles.getProfile(id)
      if (p) {
        members.push({
          agentId: p.agentId,
          displayName: p.displayName,
          bio: p.bio,
          accentColor: p.accentColor,
          ...(p.avatar ? { avatar: p.avatar } : {}),
          ...(p.primaryModel ? { primaryModel: p.primaryModel } : {}),
        })
      } else {
        members.push({
          agentId: id,
          displayName: id,
          bio: '',
          accentColor: '#6B8CAE',
        })
      }
    }
    return members
  }

  const enrichSpeakerAttribution = (
    attr: GroupSpeakerAttributionView,
  ): GroupSpeakerAttributionView & { readonly accentColor?: string; readonly avatar?: string } => {
    const profile = getProfileSvc().getProfile(attr.agentId)
    const accentColor = profile?.accentColor ?? attr.accentColor
    const avatar = profile?.avatar ?? attr.avatar
    return {
      ...attr,
      ...(accentColor ? { accentColor } : {}),
      ...(avatar ? { avatar } : {}),
    }
  }

  /** Strip any persisted `summary` text from recall badges so logs/snapshots hold ONLY attribution metadata (`A-P1-01`). */
  const stripRecallBadgeSummaries = (
    badges: readonly GroupRecallSummaryBadge[] | undefined,
  ): readonly GroupRecallSummaryBadge[] | undefined => {
    if (!badges || badges.length === 0) return undefined
    return badges.map(b => ({
      itemId: b.itemId,
      ...(b.sinceDate ? { sinceDate: b.sinceDate } : {}),
      sourceKind: b.sourceKind,
    }))
  }

  /**
   * Build a targeted per-request live hydrator that enriches ONLY the requested `(agentId, itemId)`
   * recall badges with redacted `summary` excerpts strictly from `@apsis-ai/memory`, terminating
   * pagination as soon as every target `itemId` is found (`A-P1-01`, `R2-P2-06`).
   */
  const createTargetedRecallSummaryHydrator = (
    rec: InternalGroupRecord | undefined,
    targetsByAgent: ReadonlyMap<string, ReadonlySet<string>>,
  ): ((agentId: string, badges: readonly GroupRecallSummaryBadge[]) => readonly GroupRecallSummaryBadge[]) => {
    if (targetsByAgent.size === 0) {
      return (_agentId, badges) => stripRecallBadgeSummaries(badges) ?? badges
    }
    const memorySvc = getMemorySvc()
    const effectiveMode = rec ? resolveEffectiveMemoryMode(rec) : 'readonly'
    if (
      !memorySvc ||
      memorySvc.isDisposed ||
      memorySvc.isMemoryEnabled?.() === false ||
      effectiveMode === 'incognito' ||
      typeof memorySvc.listMemoryItems !== 'function'
    ) {
      return (_agentId, badges) => stripRecallBadgeSummaries(badges) ?? badges
    }

    const allowShared =
      getSharePublicFacts() &&
      (memorySvc.isSharePublicFactsEnabled ? memorySvc.isSharePublicFactsEnabled() : true)
    const pageSize = 200
    const maxPages = 10

    const agentSummaries = new Map<string, Map<string, string>>()
    const sharedSummaries = new Map<string, string>()
    let sharedNextPage = 0
    let sharedExhausted = !allowShared

    const scanSharedForRemaining = (remaining: Set<string>): void => {
      if (remaining.size === 0) return
      for (const id of [...remaining]) {
        if (sharedSummaries.has(id)) {
          remaining.delete(id)
        }
      }
      if (remaining.size === 0 || sharedExhausted) return
      try {
        while (sharedNextPage < maxPages && !sharedExhausted && remaining.size > 0) {
          const res = memorySvc.listMemoryItems!({
            scope: 'shared',
            includeInvalidated: false,
            includeArchived: false,
            offset: sharedNextPage * pageSize,
            limit: pageSize,
          })
          sharedNextPage += 1
          for (const item of res.items) {
            if (!item.itemId || item.invalidAt) continue
            const formatted = formatRecallBadgeSummary(item.text)
            if (formatted) {
              sharedSummaries.set(item.itemId, formatted)
              remaining.delete(item.itemId)
            }
          }
          if (!res.hasMore || res.items.length === 0) {
            sharedExhausted = true
            break
          }
        }
      } catch {
        sharedExhausted = true
      }
    }

    for (const [agentId, targetIds] of targetsByAgent) {
      if (targetIds.size === 0) continue
      const remaining = new Set<string>(targetIds)
      const found = new Map<string, string>()
      // Journal entries carry private solo narrative; preserve privacy in group rooms and skip
      // fruitless atomic pagination scans by resolving a concise date label directly from the ID.
      for (const id of [...remaining]) {
        const journalMatch = /^j_(\d{4})(\d{2})(\d{2})_[a-f0-9]{20}$/u.exec(id)
        if (journalMatch) {
          found.set(id, `日记 · ${journalMatch[1]}-${journalMatch[2]}-${journalMatch[3]}`)
          remaining.delete(id)
        }
      }
      if (remaining.size > 0) {
        try {
          for (let page = 0; page < maxPages && remaining.size > 0; page += 1) {
            const res = memorySvc.listMemoryItems({
              agentId,
              scope: 'agent',
              includeInvalidated: false,
              includeArchived: false,
              offset: page * pageSize,
              limit: pageSize,
            })
            for (const item of res.items) {
              if (!item.itemId || item.invalidAt || !remaining.has(item.itemId)) continue
              const formatted = formatRecallBadgeSummary(item.text)
              if (formatted) {
                found.set(item.itemId, formatted)
              }
              remaining.delete(item.itemId)
              if (remaining.size === 0) break
            }
            if (!res.hasMore || res.items.length === 0) break
          }
        } catch {
          // Memory unavailable or unauthorized: degrade silently to itemId fallback
        }
      }
      agentSummaries.set(agentId, found)
      if (remaining.size > 0 && allowShared) {
        scanSharedForRemaining(remaining)
      }
    }

    return (agentId, badges) => {
      const agentMap = agentSummaries.get(agentId)
      return badges.map(b => {
        let summary = agentMap?.get(b.itemId)
        if (!summary && allowShared) {
          summary = sharedSummaries.get(b.itemId)
        }
        return {
          itemId: b.itemId,
          ...(summary ? { summary } : {}),
          ...(b.sinceDate ? { sinceDate: b.sinceDate } : {}),
          sourceKind: b.sourceKind,
        }
      })
    }
  }

  const toAttributionView = (sp: GroupTurnSpeakerEnvelope): GroupSpeakerAttributionView => {
    const profile = getProfileSvc().getProfile(sp.agentId)
    const strippedRecall = stripRecallBadgeSummaries(sp.recallSummary)
    return {
      messageId: sp.messageId,
      turn: sp.turn,
      agentId: sp.agentId,
      displayName: sp.displayName || profile?.displayName || sp.agentId,
      relayHop: sp.relayHop,
      ...(sp.provider ? { provider: sp.provider } : {}),
      ...(sp.model ? { model: sp.model } : {}),
      ...(profile?.accentColor ? { accentColor: profile.accentColor } : {}),
      ...(profile?.avatar ? { avatar: profile.avatar } : {}),
      ...(strippedRecall && strippedRecall.length > 0 ? { recallSummary: strippedRecall } : {}),
      ...(sp.error ? { error: sp.error } : {}),
      ...(sp.retryOfMessageId ? { retryOfMessageId: sp.retryOfMessageId } : {}),
    }
  }

  const normalizePersistedMemberAgentIds = (raw: unknown): string[] | undefined => {
    if (!Array.isArray(raw)) return undefined
    const cleaned: string[] = []
    const seen = new Set<string>()
    for (const item of raw) {
      if (typeof item !== 'string') return undefined
      const id = item.trim()
      if (!id) return undefined
      if (!seen.has(id)) {
        seen.add(id)
        cleaned.push(id)
      }
    }
    return cleaned.length > 0 ? cleaned : undefined
  }

  const buildGroupRecordFromEvents = (
    sid: string,
    headerCreatedAt: number,
    events: readonly SessionEvent[],
    state: GroupSessionLoadState,
    persisted: boolean,
  ): InternalGroupRecord | undefined => {
    let base: GroupSessionEnvelope | undefined
    let latestRoster: GroupRosterUpdatedEnvelope | undefined
    let latestRosterSeq = -1
    let latestRosterHumanBio: string | undefined
    let hasRosterHumanBio = false
    let latestRosterUserPersonaId: string | undefined
    let hasRosterUserPersonaId = false
    let latestSessionTitle: string | undefined
    let latestSessionTitleSeq = -1
    let recordedMemoryMode: GroupMemoryMode | undefined
    let hasTurnStarted = false
    const attributions = new Map<string, GroupSpeakerAttributionView>()
    const speakerMap = new Map<string, HistoricalSpeakerAttribution>()
    const humanSpeakerMap = new Map<string, string>()
    let lastEventTs: number | undefined

    for (const ev of events) {
      const evTime =
        (ev as { time?: number; timestamp?: number }).time ??
        (ev as { timestamp?: number }).timestamp
      if (typeof evTime === 'number' && Number.isFinite(evTime)) {
        lastEventTs = evTime
      }
      if (ev.type === 'turn/start') {
        hasTurnStarted = true
      }
      if ((ev.type as string) === 'session/title') {
        const rawT = (ev.data as { title?: unknown } | undefined)?.title
        if (typeof rawT === 'string' && rawT.trim().length > 0) {
          latestSessionTitle = rawT.trim()
          latestSessionTitleSeq = Number(ev.seq)
        }
      }
      const rec = pluginRecordOf(ev)
      if (!rec) continue
      if (
        rec.type === 'plugin:apsis-group-chat/session' &&
        rec.data &&
        typeof rec.data === 'object' &&
        !Array.isArray(rec.data)
      ) {
        base = rec.data as GroupSessionEnvelope
      } else if (
        rec.type === 'plugin:apsis-group-chat/roster-updated' &&
        rec.data &&
        typeof rec.data === 'object' &&
        !Array.isArray(rec.data)
      ) {
        const upd = rec.data as GroupRosterUpdatedEnvelope
        latestRoster = upd
        latestRosterSeq = Number(ev.seq)
        if ('humanBio' in upd && upd.humanBio !== undefined) {
          hasRosterHumanBio = true
          latestRosterHumanBio =
            typeof upd.humanBio === 'string' && upd.humanBio.trim().length > 0
              ? upd.humanBio.trim()
              : undefined
        }
        if ('userPersonaId' in upd && upd.userPersonaId !== undefined) {
          hasRosterUserPersonaId = true
          latestRosterUserPersonaId =
            typeof upd.userPersonaId === 'string' && upd.userPersonaId.trim().length > 0
              ? upd.userPersonaId.trim()
              : undefined
        }
      } else if (rec.type === 'plugin:apsis-group-chat/turn-speaker' && rec.data) {
        const sp = rec.data as GroupTurnSpeakerEnvelope
        if (sp.messageId && sp.agentId) {
          attributions.set(sp.messageId, toAttributionView(sp))
          speakerMap.set(sp.messageId, {
            agentId: sp.agentId,
            displayName: sp.displayName || sp.agentId,
            ...(sp.error ? { failed: true } : {}),
          })
        }
      } else if (rec.type === 'plugin:apsis-group-chat/human-speaker' && rec.data) {
        const hs = rec.data as GroupHumanSpeakerEnvelope
        if (hs.messageId && typeof hs.displayName === 'string' && hs.displayName.trim().length > 0) {
          humanSpeakerMap.set(hs.messageId, hs.displayName.trim())
        }
      } else if (rec.type === 'plugin:apsis-memory/session-mode' && rec.data) {
        const mode = (rec.data as { mode?: unknown }).mode
        if (mode === 'incognito' || mode === 'readonly') {
          recordedMemoryMode = mode
        }
      }
    }

    // R2-P1-05: Require a non-empty `groupId` string and a valid non-empty member list so
    // malformed or incomplete plugin envelopes are never treated as valid group records.
    if (!base) return undefined
    const groupId = typeof base.groupId === 'string' ? base.groupId.trim() : ''
    if (!groupId) return undefined
    const baseMembers = normalizePersistedMemberAgentIds(base.memberAgentIds)
    if (!baseMembers) return undefined
    const rosterMembers =
      latestRoster?.memberAgentIds !== undefined
        ? normalizePersistedMemberAgentIds(latestRoster.memberAgentIds)
        : undefined
    const activeMembers = rosterMembers ?? baseMembers

    let activeTitle =
      typeof latestRoster?.title === 'string'
        ? latestRoster.title
        : typeof base.title === 'string'
          ? base.title
          : `Group (${activeMembers.join(', ')})`
    if (latestSessionTitle !== undefined && latestSessionTitleSeq > latestRosterSeq) {
      activeTitle = latestSessionTitle
    }
    const activeTopic =
      typeof latestRoster?.topic === 'string'
        ? latestRoster.topic
        : typeof base.topic === 'string'
          ? base.topic
          : ''
    const rawHops = latestRoster?.maxRelayHops ?? base.maxRelayHops ?? getDefaultMaxRelayHops()
    const safeHops =
      typeof rawHops === 'number' && Number.isFinite(rawHops)
        ? Math.max(1, Math.min(10, Math.floor(rawHops)))
        : getDefaultMaxRelayHops()
    const activeMode = latestRoster?.routingMode ?? base.routingMode ?? getDefaultRoutingMode()
    const activeMemoryMode: GroupMemoryMode =
      recordedMemoryMode ?? (base.memoryMode === 'incognito' ? 'incognito' : 'readonly')
    const activeHideHumanIdentity =
      latestRoster?.hideHumanIdentity !== undefined
        ? Boolean(latestRoster.hideHumanIdentity)
        : Boolean(base.hideHumanIdentity)
    const baseHumanBio =
      typeof base.humanBio === 'string' && base.humanBio.trim().length > 0
        ? base.humanBio.trim()
        : undefined
    const activeHumanBio = hasRosterHumanBio ? latestRosterHumanBio : baseHumanBio
    const baseUserPersonaId =
      typeof base.userPersonaId === 'string' && base.userPersonaId.trim().length > 0
        ? base.userPersonaId.trim()
        : undefined
    const activeUserPersonaId = hasRosterUserPersonaId
      ? latestRosterUserPersonaId
      : baseUserPersonaId
    const createdAt =
      typeof base.createdAt === 'string' && base.createdAt.trim().length > 0
        ? base.createdAt
        : new Date(headerCreatedAt || Date.now()).toISOString()
    const updatedAt =
      typeof latestRoster?.updatedAt === 'string' && latestRoster.updatedAt.trim().length > 0
        ? latestRoster.updatedAt
        : lastEventTs !== undefined
          ? new Date(lastEventTs).toISOString()
          : createdAt

    const initialRecentSpeakerIds: string[] = []
    for (const mid of attributions.keys()) {
      initialRecentSpeakerIds.push(mid)
      if (initialRecentSpeakerIds.length > SSE_SPEAKER_WINDOW) {
        initialRecentSpeakerIds.shift()
      }
    }
    let initialFailedCount = 0
    for (const sp of speakerMap.values()) {
      if (sp.failed) initialFailedCount += 1
    }
    return {
      sessionId: sid,
      groupId,
      state,
      persisted,
      title: activeTitle,
      topic: activeTopic,
      memberAgentIds: [...activeMembers],
      maxRelayHops: safeHops,
      routingMode: VALID_ROUTING_MODES.has(activeMode) ? activeMode : 'mention_and_judge',
      memoryMode: activeMemoryMode,
      hasTurnStarted: hasTurnStarted || attributions.size > 0,
      hideHumanIdentity: activeHideHumanIdentity,
      ...(activeHumanBio !== undefined ? { humanBio: activeHumanBio } : {}),
      ...(activeUserPersonaId !== undefined ? { userPersonaId: activeUserPersonaId } : {}),
      createdAt,
      updatedAt,
      speakerAttributions: attributions,
      recentSpeakerIds: initialRecentSpeakerIds,
      speakerByMessageId: speakerMap,
      failedSpeakerCount: initialFailedCount,
      humanSpeakerByMessageId: humanSpeakerMap,
    }
  }

  const hydrateGroupFromSession = (session: Session): InternalGroupRecord | undefined => {
    if (disposed) return undefined
    const sid = normalizeSessionId(session)
    if (!sid || isDeletingInActiveSource(sid) || creatingSessionIds.has(sid)) return undefined
    // R5-A-P2-01: Refuse hydrating a stale/detached `Session` reference no longer live in `SessionStore`.
    if (lookupLiveSession(session) !== session) {
      return undefined
    }
    if (isExcludedNonGroupOrigin(session.header.origin)) {
      nonGroupSessionIds.add(sid)
      verifiedGroupSessionObjects.delete(session)
      verifiedNonGroupSessionObjects.add(session)
      groupsBySessionId.delete(sid)
      persistedScannedRevisions.delete(sid)
      bumpRoomRecordVersion(sid)
      return undefined
    }
    const events = readSessionEventsSafe(session)
    const prev = groupsBySessionId.get(sid)
    const built = buildGroupRecordFromEvents(
      sid,
      session.header.createdAt,
      events,
      'loaded',
      Boolean(
        prev?.persisted ||
          (ownedSessionData.get(sid)?.session === session && getSessionPersistenceSvc() !== undefined),
      ),
    )
    if (!built) {
      // R3-P0-01 & R4-P2-01: A live non-group `Session` MUST immediately evict any stale cold/cached
      // group record sharing the same SID AND unconditionally invalidate its cached scan revision so
      // once the ordinary session exits, a persisted cold group sharing that SID re-indexes cleanly!
      nonGroupSessionIds.add(sid)
      verifiedGroupSessionObjects.delete(session)
      verifiedNonGroupSessionObjects.add(session)
      groupsBySessionId.delete(sid)
      persistedScannedRevisions.delete(sid)
      bumpRoomRecordVersion(sid)
      return undefined
    }
    if (prev && prev.groupId === built.groupId) {
      if (prev.indexedSourceGeneration !== undefined) {
        built.indexedSourceGeneration = prev.indexedSourceGeneration
      } else if (built.persisted) {
        built.indexedSourceGeneration = syncPersistenceSourceState().generation
      }
      if (prev.persistedVerifiedAtGeneration !== undefined) {
        built.persistedVerifiedAtGeneration = prev.persistedVerifiedAtGeneration
      }
      if (prev.indexedFromPrimary === true) {
        built.indexedFromPrimary = true
      }
      if (prev.diskOwnershipRevoked === true) {
        built.diskOwnershipRevoked = true
      }
    } else if (built.persisted) {
      built.indexedSourceGeneration = syncPersistenceSourceState().generation
      built.indexedFromPrimary = true
    }
    verifiedNonGroupSessionObjects.delete(session)
    verifiedGroupSessionObjects.set(session, built.groupId)
    nonGroupSessionIds.delete(sid)
    primaryVerifiedNonGroupRevisions.delete(sid)
    groupsBySessionId.set(sid, built)
    bumpRoomRecordVersion(sid)
    return built
  }

  const ensureGroupRecord = (sessionOrId: Session | string): InternalGroupRecord | undefined => {
    if (disposed) return undefined
    const sid = normalizeSessionId(sessionOrId)
    if (!sid) return undefined
    if (typeof sessionOrId !== 'string') {
      // R5-A-P2-01: A caller passing a `Session` handle must still hold the live `SessionStore`
      // instance and not target a room currently being deleted.
      if (
        isDeletingInActiveSource(sid) ||
        creatingSessionIds.has(sid) ||
        isExcludedNonGroupOrigin(sessionOrId.header.origin) ||
        lookupLiveSession(sessionOrId) !== sessionOrId
      ) {
        return undefined
      }
    }
    if (creatingSessionIds.has(sid)) return undefined
    // R3-P0-01: Whenever a live `Session` exists in `SessionStore`, it is authoritative over any
    // stale cold `indexed` cache! Never fall back to `?? cached` if the live session lacks a group envelope.
    const live = lookupLiveSession(sessionOrId)
    if (live) {
      if (isExcludedNonGroupOrigin(live.header.origin)) {
        return hydrateGroupFromSession(live)
      }
      const cached = groupsBySessionId.get(sid)
      if (!cached && verifiedNonGroupSessionObjects.has(live)) {
        return undefined
      }
      const verifiedGroupId = verifiedGroupSessionObjects.get(live)
      if (
        cached &&
        cached.state === 'loaded' &&
        verifiedGroupId !== undefined &&
        verifiedGroupId === cached.groupId
      ) {
        return cached
      }
      return hydrateGroupFromSession(live)
    }
    const cached = groupsBySessionId.get(sid)
    if (cached) {
      return cached
    }
    if (isDeletingInActiveSource(sid) || nonGroupSessionIds.has(sid)) {
      return undefined
    }
    return undefined
  }

  /**
   * Scan durable persistence / sessionQuery for persisted group sessions so restarting the Host
   * immediately restores the sidebar group list with `state: 'indexed'` (`G-P1-04`), and prune
   * stale `indexed` entries whose persisted session logs have been deleted (`P3R2-P2-01`).
   * Strictly generation-isolated per persistence source so stale/swapped sources can never
   * write, cache, or prune across a source switch.
   */
  const startPersistedIndexScan = (
    scanGen: number,
    scanSource: unknown,
  ): ActivePersistedIndexScan => {
    const scanId = nextScanId++
    const scanQueryGen = syncPersistenceSourceState().queryGeneration
    let scanEntry!: ActivePersistedIndexScan
    const isStaleScan = (): boolean =>
      disposed ||
      persistenceSourceGeneration !== scanGen ||
      getPersistedIndexSource() !== scanSource ||
      (scanEntry?.usedQueryFallback === true && sessionQueryGeneration !== scanQueryGen)

    const promise = (async () => {
      const persistence = getSessionPersistenceSvc()
      const sessionQuery = getSessionQuerySvc()
      if (isStaleScan()) return

      let changed = false
      let listCompleted = false
      let hadAnyUnverifiedReadFailure = false
      let needsFollowupRescan = false
      const seenPersistedIds = new Set<string>()
      // R4-P1-05 & R5-P1-01: Stage cold indexed updates with per-SID `(deleteGen, liveEpoch, recordVer)`
      // snapshots captured BEFORE each async read so committing a finished scan NEVER resurrects a
      // deleted room, overwrites a live title edit, or writes back a revision invalidated by a live shadow!
      interface StagedScanProof {
        readonly genBefore: number
        readonly liveEpochBefore: number
        readonly recordVerBefore: number
      }
      const scanWatchers = new Map<string, ReturnType<typeof watchSessionLifecycle>>()
      const ensureScanWatcher = (sid: string): ReturnType<typeof watchSessionLifecycle> => {
        let w = scanWatchers.get(sid)
        if (!w) {
          w = watchSessionLifecycle(sid)
          scanWatchers.set(sid, w)
        }
        return w
      }
      const isProofUnchanged = (sid: string, proof: StagedScanProof): boolean => {
        const w = scanWatchers.get(sid)
        if (!w) return false
        return (
          getDeleteGeneration(sid) === proof.genBefore &&
          w.getSessionCreatedSeq() === proof.liveEpochBefore &&
          w.getRecordVersion() === proof.recordVerBefore
        )
      }
      const stagedIndexedUpserts = new Map<
        string,
        { readonly rec: InternalGroupRecord; readonly proof: StagedScanProof }
      >()
      const stagedIndexedDeletes = new Map<string, StagedScanProof>()
      const stagedRevisionSets = new Map<
        string,
        { readonly rev: string; readonly proof: StagedScanProof }
      >()
      const stagedRevisionDeletes = new Set<string>()
      const stagedPrimaryNonGroupRevs = new Map<
        string,
        { readonly rev: string; readonly proof: StagedScanProof }
      >()
      const stagedPrimaryNonGroupClears = new Set<string>()
      const markUnverifiedReadFailure = (): void => {
        hadAnyUnverifiedReadFailure = true
        if (
          !isStaleScan() &&
          (persistedIndexReady ||
            indexedPersistenceSource !== undefined ||
            indexedPersistenceGeneration !== -1)
        ) {
          persistedIndexReady = false
          indexedPersistenceSource = undefined
          indexedPersistenceGeneration = -1
          changed = true
          if (!disposed) {
            emitChange()
          }
        }
      }
      try {
        if (persistence && unwrapServiceIdentity(persistence) === scanSource) {
          const snaps = await persistence.list()
          if (isStaleScan()) return
          listCompleted = true
          for (const snap of snaps) {
            if (isStaleScan()) return
            const sid = String(snap.header.id).trim().replace(/^s_/, '')
            if (!sid) continue
            // R4-P1-06: Never treat an uncommitted in-flight delete as already purged during a concurrent scan;
            // keep it in `seenPersistedIds` so snapshots stay consistent until delete actually commits.
            if (isDeletingInActiveSource(sid, scanGen)) {
              seenPersistedIds.add(sid)
              continue
            }
            // R2-P2-01: Never index uncommitted rooms currently inside `createGroupSession`.
            if (creatingSessionIds.has(sid)) {
              continue
            }
            seenPersistedIds.add(sid)
            if (isExcludedNonGroupOrigin(snap.header.origin)) {
              const w = ensureScanWatcher(sid)
              const proof: StagedScanProof = {
                genBefore: getDeleteGeneration(sid),
                liveEpochBefore: w.getSessionCreatedSeq(),
                recordVerBefore: w.getRecordVersion(),
              }
              stagedPrimaryNonGroupRevs.set(sid, {
                rev: snap.revision === undefined ? '' : String(snap.revision),
                proof,
              })
              stagedPrimaryNonGroupClears.delete(sid)
              const existingSub = groupsBySessionId.get(sid)
              if (existingSub?.state === 'indexed' && !getSessionsSvc()?.get(snap.header.id)) {
                stagedIndexedDeletes.set(sid, proof)
                stagedIndexedUpserts.delete(sid)
                stagedRevisionDeletes.add(sid)
                stagedRevisionSets.delete(sid)
              }
              continue
            }

            const revKey = snap.revision === undefined ? '' : String(snap.revision)
            const live = getSessionsSvc()?.get(snap.header.id)
            if (live) {
              // R3-P0-01 & R5-P1-02: Live session is authoritative! If it's a non-group single chat, evict any
              // stale cold group record immediately; if it's a live group, invalidate its previous
              // persisted verification whenever the disk revision changed (WITHOUT clearing `indexedFromPrimary`!).
              const hadCached = groupsBySessionId.has(sid)
              const liveRec = ensureGroupRecord(live)
              if (!liveRec) {
                if (hadCached) changed = true
                continue
              }
              if (revKey && persistedScannedRevisions.get(sid) === revKey) {
                if (liveRec.persistedVerifiedAtGeneration === scanGen) {
                  liveRec.persisted = true
                  liveRec.indexedFromPrimary = true
                }
              } else {
                liveRec.persistedVerifiedAtGeneration = undefined
                persistedScannedRevisions.delete(sid)
              }
              continue
            }

            if (revKey && persistedScannedRevisions.get(sid) === revKey) {
              continue
            }

            const w = ensureScanWatcher(sid)
            const genBefore = getDeleteGeneration(sid)
            const proof: StagedScanProof = {
              genBefore,
              liveEpochBefore: w.getSessionCreatedSeq(),
              recordVerBefore: w.getRecordVersion(),
            }
            let events: readonly SessionEvent[] = []
            let readSource: 'persistence' | 'query_fallback' | 'none' = 'none'
            let isSubagent = false
            let primaryReadFailed = false
            try {
              const handle = await persistence.open(snap.header.id, 'read')
              try {
                if (isStaleScan()) return
                if (isExcludedNonGroupOrigin(handle.header.origin)) {
                  isSubagent = true
                } else {
                  const res = await handle.read(0)
                  if (isStaleScan()) return
                  events = res.events
                  readSource = 'persistence'
                }
              } finally {
                await handle.close().catch(() => {})
              }
            } catch {
              if (isStaleScan()) return
              // R4-P1-05: Record primary read failure BEFORE consulting any query fallback so a
              // fallback `subagent` classification or subsequent hanging read can NEVER preserve a
              // stale `indexReady: true` or emit an authoritative empty/partial catalog!
              primaryReadFailed = true
              if (!isDeletedOrDeleting(sid, genBefore, scanGen)) {
                markUnverifiedReadFailure()
              }
              // R5-P1-05: If primary persistence already confirmed this SID as non-group, NEVER let
              // unverified `sessionQuery` fallback resurrect an old group!
              const primaryAlreadyNonGroup =
                primaryVerifiedNonGroupRevisions.has(sid) || nonGroupSessionIds.has(sid)
              const fallbackQuery = getSessionQuerySvc()
              const fallbackQueryId = fallbackQuery
                ? unwrapServiceIdentity(fallbackQuery)
                : undefined
              const fallbackQueryGen = syncPersistenceSourceState().queryGeneration
              if (
                !primaryAlreadyNonGroup &&
                fallbackQuery?.observeSession &&
                fallbackQueryId !== undefined &&
                fallbackQueryGen === scanQueryGen
              ) {
                if (scanEntry) scanEntry.usedQueryFallback = true
                try {
                  const obs = await fallbackQuery.observeSession(snap.header.id)
                  let obsSubagent = false
                  let obsEvents: readonly SessionEvent[] | null = null
                  try {
                    if (
                      !isStaleScan() &&
                      sessionQueryGeneration === fallbackQueryGen &&
                      unwrapServiceIdentity(getSessionQuerySvc()) === fallbackQueryId
                    ) {
                      if (isExcludedNonGroupOrigin(obs.header.origin)) {
                        obsSubagent = true
                      } else {
                        obsEvents = obs.events
                      }
                    }
                  } finally {
                    obs[Symbol.dispose]?.()
                  }
                  if (
                    !isStaleScan() &&
                    sessionQueryGeneration === fallbackQueryGen &&
                    unwrapServiceIdentity(getSessionQuerySvc()) === fallbackQueryId
                  ) {
                    if (obsSubagent) {
                      readSource = 'none'
                    } else if (obsEvents !== null) {
                      events = obsEvents
                      readSource = 'query_fallback'
                    }
                  }
                } catch {
                  // Ignore unreadable/corrupt individual session
                }
              }
            }

            if (isStaleScan()) return
            if (isSubagent && !primaryReadFailed) {
              nonGroupSessionIds.add(sid)
              stagedPrimaryNonGroupRevs.set(sid, { rev: revKey, proof })
              stagedPrimaryNonGroupClears.delete(sid)
              stagedRevisionDeletes.add(sid)
              stagedRevisionSets.delete(sid)
              const curRec = groupsBySessionId.get(sid)
              if (curRec?.state === 'indexed' && !getSessionsSvc()?.get(snap.header.id)) {
                stagedIndexedDeletes.set(sid, proof)
                stagedIndexedUpserts.delete(sid)
              }
              continue
            }
            if (readSource === 'none' || isDeletedOrDeleting(sid, genBefore, scanGen) || creatingSessionIds.has(sid)) {
              if (
                readSource === 'none' &&
                !isDeletedOrDeleting(sid, genBefore, scanGen) &&
                !creatingSessionIds.has(sid)
              ) {
                stagedRevisionDeletes.add(sid)
                stagedRevisionSets.delete(sid)
                const curRec = groupsBySessionId.get(sid)
                if (curRec) {
                  curRec.persistedVerifiedAtGeneration = undefined
                }
                markUnverifiedReadFailure()
              }
              continue
            }
            if (revKey && readSource === 'persistence') {
              stagedRevisionSets.set(sid, { rev: revKey, proof })
              stagedRevisionDeletes.delete(sid)
            } else {
              stagedRevisionDeletes.add(sid)
              stagedRevisionSets.delete(sid)
              if (readSource !== 'persistence') {
                markUnverifiedReadFailure()
              }
            }

            // R2-P1-01 & R3-P0-01: Re-check live session AFTER async open/read/close completes!
            const liveAfter = getSessionsSvc()?.get(snap.header.id)
            if (liveAfter) {
              const hadCached = groupsBySessionId.has(sid)
              const liveRec = ensureGroupRecord(liveAfter)
              if (!liveRec) {
                stagedRevisionSets.delete(sid)
                stagedRevisionDeletes.add(sid)
                if (hadCached) changed = true
                continue
              }
              const diskBuilt =
                readSource === 'persistence'
                  ? buildGroupRecordFromEvents(sid, snap.header.createdAt, events, 'indexed', true)
                  : undefined
              if (diskBuilt && diskBuilt.groupId === liveRec.groupId) {
                liveRec.persisted = true
                liveRec.indexedFromPrimary = true
                liveRec.indexedSourceGeneration = scanGen
                liveRec.persistedVerifiedAtGeneration = scanGen
              } else if (readSource === 'persistence') {
                liveRec.persistedVerifiedAtGeneration = undefined
                stagedRevisionDeletes.add(sid)
                stagedRevisionSets.delete(sid)
              }
              nonGroupSessionIds.delete(sid)
              continue
            }

            const built = buildGroupRecordFromEvents(
              sid,
              snap.header.createdAt,
              events,
              'indexed',
              true,
            )
            if (built) {
              const existingIndexed = groupsBySessionId.get(sid)
              if (
                readSource === 'query_fallback' &&
                existingIndexed &&
                existingIndexed.indexedSourceGeneration === scanGen &&
                existingIndexed.groupId !== built.groupId
              ) {
                continue
              }
              built.indexedSourceGeneration = scanGen
              built.indexedFromPrimary = readSource === 'persistence'
              built.persistedVerifiedAtGeneration =
                readSource === 'persistence' ? scanGen : undefined
              stagedIndexedUpserts.set(sid, { rec: built, proof })
              stagedIndexedDeletes.delete(sid)
              if (readSource === 'persistence') {
                stagedPrimaryNonGroupClears.add(sid)
                stagedPrimaryNonGroupRevs.delete(sid)
              }
            } else if (readSource === 'persistence') {
              stagedPrimaryNonGroupRevs.set(sid, { rev: revKey, proof })
              stagedPrimaryNonGroupClears.delete(sid)
              const curRec = groupsBySessionId.get(sid)
              if (curRec?.state === 'indexed') {
                stagedIndexedDeletes.set(sid, proof)
                stagedIndexedUpserts.delete(sid)
              }
            }
          }
        } else if (
          sessionQuery?.listSessions &&
          sessionQuery.observeSession &&
          unwrapServiceIdentity(sessionQuery) === scanSource
        ) {
          const listed = await sessionQuery.listSessions()
          if (isStaleScan()) return
          listCompleted = true
          for (const item of listed) {
            if (isStaleScan()) return
            const rawSessionId = item.id ?? item.header?.id
            if (!rawSessionId) continue
            const sid = String(rawSessionId).trim().replace(/^s_/, '')
            if (!sid) continue
            if (isDeletingInActiveSource(sid, scanGen)) {
              seenPersistedIds.add(sid)
              continue
            }
            if (creatingSessionIds.has(sid)) {
              continue
            }
            seenPersistedIds.add(sid)
            if (isExcludedNonGroupOrigin(item.header.origin)) {
              const w = ensureScanWatcher(sid)
              const proof: StagedScanProof = {
                genBefore: getDeleteGeneration(sid),
                liveEpochBefore: w.getSessionCreatedSeq(),
                recordVerBefore: w.getRecordVersion(),
              }
              const existingSub = groupsBySessionId.get(sid)
              if (existingSub?.state === 'indexed' && !getSessionsSvc()?.get(rawSessionId)) {
                stagedIndexedDeletes.set(sid, proof)
                stagedIndexedUpserts.delete(sid)
              }
              continue
            }
            const liveBefore = getSessionsSvc()?.get(rawSessionId)
            if (liveBefore) {
              const hadCached = groupsBySessionId.has(sid)
              const liveRec = ensureGroupRecord(liveBefore)
              if (!liveRec && hadCached) changed = true
              continue
            }
            const w = ensureScanWatcher(sid)
            const genBefore = getDeleteGeneration(sid)
            const proof: StagedScanProof = {
              genBefore,
              liveEpochBefore: w.getSessionCreatedSeq(),
              recordVerBefore: w.getRecordVersion(),
            }
            let obsEvents: readonly SessionEvent[] | null = null
            let obsCreatedAt = 0
            let obsSubagent = false
            try {
              const obs = await sessionQuery.observeSession(rawSessionId)
              try {
                if (isStaleScan()) return
                if (isExcludedNonGroupOrigin(obs.header.origin)) {
                  obsSubagent = true
                } else {
                  obsEvents = obs.events
                  obsCreatedAt = obs.header.createdAt
                }
              } finally {
                obs[Symbol.dispose]?.()
              }
            } catch {
              // Ignore unreadable individual session
            }
            if (isStaleScan()) return
            if (obsSubagent) {
              nonGroupSessionIds.add(sid)
              const curRec = groupsBySessionId.get(sid)
              if (curRec?.state === 'indexed' && !getSessionsSvc()?.get(rawSessionId)) {
                stagedIndexedDeletes.set(sid, proof)
                stagedIndexedUpserts.delete(sid)
              }
              continue
            }
            if (obsEvents === null || isDeletedOrDeleting(sid, genBefore, scanGen) || creatingSessionIds.has(sid)) {
              if (
                obsEvents === null &&
                !isDeletedOrDeleting(sid, genBefore, scanGen) &&
                !creatingSessionIds.has(sid)
              ) {
                markUnverifiedReadFailure()
              }
              continue
            }
            const live = getSessionsSvc()?.get(rawSessionId)
            if (live) {
              const hadCached = groupsBySessionId.has(sid)
              const liveRec = ensureGroupRecord(live)
              if (!liveRec && hadCached) changed = true
              continue
            }
            const built = buildGroupRecordFromEvents(sid, obsCreatedAt, obsEvents, 'indexed', true)
            if (built) {
              built.indexedSourceGeneration = scanGen
              built.indexedFromPrimary = false
              stagedIndexedUpserts.set(sid, { rec: built, proof })
              stagedIndexedDeletes.delete(sid)
            } else {
              const curRec = groupsBySessionId.get(sid)
              if (curRec?.state === 'indexed') {
                stagedIndexedDeletes.set(sid, proof)
                stagedIndexedUpserts.delete(sid)
              }
            }
          }
        }

        // P3R2-P2-01, R4-P1-05, R4-P1-06 & R5-P1-01: Commit staged cold updates ONLY when each SID's
        // `(deleteGen, liveEpoch, recordVer)` proof is STILL unchanged, keeping record + revision atomic!
        if (listCompleted && !isStaleScan()) {
          for (const sid of stagedRevisionDeletes) {
            persistedScannedRevisions.delete(sid)
          }
          for (const [sid, item] of stagedPrimaryNonGroupRevs) {
            if (
              !isDeletingInActiveSource(sid, scanGen) &&
              !creatingSessionIds.has(sid) &&
              isProofUnchanged(sid, item.proof)
            ) {
              primaryVerifiedNonGroupRevisions.set(sid, item.rev)
            }
          }
          for (const sid of stagedPrimaryNonGroupClears) {
            primaryVerifiedNonGroupRevisions.delete(sid)
          }
          for (const [sid, item] of stagedIndexedUpserts) {
            if (isDeletingInActiveSource(sid, scanGen) || creatingSessionIds.has(sid)) continue
            if (getSessionsSvc()?.get(sid as SessionId)) {
              persistedScannedRevisions.delete(sid)
              continue
            }
            if (!isProofUnchanged(sid, item.proof)) {
              persistedScannedRevisions.delete(sid)
              needsFollowupRescan = true
              continue
            }
            nonGroupSessionIds.delete(sid)
            const stagedRev = stagedRevisionSets.get(sid)
            const revStillMatches = Boolean(stagedRev && isProofUnchanged(sid, stagedRev.proof))
            groupsBySessionId.set(sid, item.rec)
            bumpRoomRecordVersion(sid)
            if (revStillMatches && stagedRev) {
              persistedScannedRevisions.set(sid, stagedRev.rev)
            }
            changed = true
          }
          for (const [sid, item] of stagedRevisionSets) {
            if (stagedIndexedUpserts.has(sid)) continue
            if (isDeletingInActiveSource(sid, scanGen) || creatingSessionIds.has(sid)) continue
            if (getSessionsSvc()?.get(sid as SessionId)) {
              persistedScannedRevisions.delete(sid)
              continue
            }
            if (!isProofUnchanged(sid, item.proof)) {
              persistedScannedRevisions.delete(sid)
              needsFollowupRescan = true
              continue
            }
            persistedScannedRevisions.set(sid, item.rev)
          }
          for (const [sid, proof] of stagedIndexedDeletes) {
            if (isDeletingInActiveSource(sid, scanGen) || creatingSessionIds.has(sid)) continue
            if (getSessionsSvc()?.get(sid as SessionId)) continue
            if (!isProofUnchanged(sid, proof)) {
              persistedScannedRevisions.delete(sid)
              needsFollowupRescan = true
              continue
            }
            const cur = groupsBySessionId.get(sid)
            if (cur?.state === 'indexed') {
              groupsBySessionId.delete(sid)
              persistedScannedRevisions.delete(sid)
              bumpRoomRecordVersion(sid)
              changed = true
            }
          }
          for (const [sid, rec] of [...groupsBySessionId.entries()]) {
            if (rec.state !== 'indexed') continue
            if (isDeletingInActiveSource(sid, scanGen) || creatingSessionIds.has(sid)) continue
            if (seenPersistedIds.has(sid) && rec.indexedSourceGeneration === scanGen) continue
            if (getSessionsSvc()?.get(sid as SessionId)) continue
            groupsBySessionId.delete(sid)
            persistedScannedRevisions.delete(sid)
            nonGroupSessionIds.delete(sid)
            bumpRoomRecordVersion(sid)
            changed = true
          }
          for (const sid of [...persistedScannedRevisions.keys()]) {
            if (!seenPersistedIds.has(sid)) {
              persistedScannedRevisions.delete(sid)
            }
          }
          for (const sid of [...primaryVerifiedNonGroupRevisions.keys()]) {
            if (!seenPersistedIds.has(sid)) {
              primaryVerifiedNonGroupRevisions.delete(sid)
            }
          }
          if (hadAnyUnverifiedReadFailure || needsFollowupRescan) {
            if (
              persistedIndexReady ||
              indexedPersistenceSource !== undefined ||
              indexedPersistenceGeneration !== -1
            ) {
              persistedIndexReady = false
              indexedPersistenceSource = undefined
              indexedPersistenceGeneration = -1
              changed = true
            }
            if (needsFollowupRescan && !hadAnyUnverifiedReadFailure) {
              rescanRequestedGeneration = scanGen
            }
          } else if (
            !persistedIndexReady ||
            indexedPersistenceSource !== scanSource ||
            indexedPersistenceGeneration !== scanGen
          ) {
            persistedIndexReady = true
            indexedPersistenceSource = scanSource
            indexedPersistenceGeneration = scanGen
            changed = true
          }
        }
      } catch (err) {
        logger.warn(`Failed to scan persisted group sessions: ${String(err)}`)
        if (
          !isStaleScan() &&
          (persistedIndexReady ||
            indexedPersistenceSource !== undefined ||
            indexedPersistenceGeneration !== -1)
        ) {
          persistedIndexReady = false
          indexedPersistenceSource = undefined
          indexedPersistenceGeneration = -1
          changed = true
        }
      } finally {
        for (const w of scanWatchers.values()) {
          w.release()
        }
        scanWatchers.clear()
      }

      if (changed && !disposed) {
        emitChange()
      }
    })().finally(() => {
      if (activeIndexScan?.scanId === scanId) {
        activeIndexScan = null
      }
    })

    scanEntry = {
      scanId,
      generation: scanGen,
      source: scanSource,
      queryGeneration: scanQueryGen,
      usedQueryFallback: false,
      promise,
    }
    activeIndexScan = scanEntry
    return scanEntry
  }

  const refreshPersistedGroupIndex = async (): Promise<void> => {
    if (disposed) return
    let requiredByGen: { gen: number; queryGen: number; minScanId: number } | null = null
    const isScanActiveForGen = (
      scan: ActivePersistedIndexScan | null,
      targetGen: number,
    ): scan is ActivePersistedIndexScan =>
      Boolean(
        scan &&
          scan.generation === targetGen &&
          (!scan.usedQueryFallback || scan.queryGeneration === sessionQueryGeneration),
      )

    while (!disposed) {
      const sync = syncPersistenceSourceState()
      if (sync.changed && !disposed) {
        emitChange()
      }
      const targetGen = sync.generation
      const targetSource = sync.source
      const targetQueryGen = sync.queryGeneration
      if (targetSource === undefined) return

      if (
        !requiredByGen ||
        requiredByGen.gen !== targetGen ||
        (activeIndexScan?.usedQueryFallback && requiredByGen.queryGen !== targetQueryGen)
      ) {
        const currentActive: ActivePersistedIndexScan | null = activeIndexScan
        const runningSameGen: ActivePersistedIndexScan | null = isScanActiveForGen(
          currentActive,
          targetGen,
        )
          ? currentActive
          : null
        requiredByGen = {
          gen: targetGen,
          queryGen: targetQueryGen,
          minScanId: runningSameGen ? runningSameGen.scanId + 1 : nextScanId,
        }
      }

      const running: ActivePersistedIndexScan | null = activeIndexScan
      if (isScanActiveForGen(running, targetGen)) {
        if (running.scanId < requiredByGen.minScanId) {
          rescanRequestedGeneration = targetGen
        }
        await waitScanOrSourceChange(running, targetGen)
        if (disposed) return
        if (
          persistenceSourceGeneration === targetGen &&
          getPersistedIndexSource() === targetSource &&
          (!running.usedQueryFallback || running.queryGeneration === sessionQueryGeneration) &&
          running.scanId >= requiredByGen.minScanId &&
          rescanRequestedGeneration !== targetGen
        ) {
          return
        }
        continue
      }

      if (rescanRequestedGeneration === targetGen) {
        rescanRequestedGeneration = -1
      }
      const started = startPersistedIndexScan(targetGen, targetSource)
      await waitScanOrSourceChange(started, targetGen)
      if (disposed) return
      if (
        persistenceSourceGeneration === targetGen &&
        getPersistedIndexSource() === targetSource &&
        (!started.usedQueryFallback || started.queryGeneration === sessionQueryGeneration) &&
        started.scanId >= requiredByGen.minScanId &&
        rescanRequestedGeneration !== targetGen
      ) {
        return
      }
    }
  }

  const validateMemberAgentIds = (rawIds: unknown): string[] => {
    if (!Array.isArray(rawIds)) {
      throw new GroupChatError(
        'Invalid "memberAgentIds": expected an array of agent ID strings.',
        'APSIS_GROUP_BAD_REQUEST',
        400,
      )
    }
    const profiles = getProfileSvc()
    const unique: string[] = []
    const seen = new Set<string>()
    for (const raw of rawIds) {
      if (typeof raw !== 'string') {
        throw new GroupChatError(
          'Invalid "memberAgentIds": every element must be a string.',
          'APSIS_GROUP_BAD_REQUEST',
          400,
        )
      }
      const id = raw.trim()
      if (!id || seen.has(id)) continue
      if (!profiles.getProfile(id)) {
        throw new GroupChatError(
          `Unknown agent profile "${id}". Create the profile first before adding it to a group.`,
          'APSIS_GROUP_BAD_REQUEST',
          400,
        )
      }
      seen.add(id)
      unique.push(id)
    }
    if (unique.length < 2) {
      throw new GroupChatError(
        'A group chat requires at least 2 distinct agent profiles.',
        'APSIS_GROUP_BAD_REQUEST',
        400,
      )
    }
    return unique
  }

  const createJudgeInvoker = (): JudgeRouterInvoker | undefined => {
    const coreInfra = getCoreInfra()
    if (!coreInfra || coreInfra.isDisposed) return undefined
    const resolved = coreInfra.resolveModelSlot('judge')
    if (!resolved) return undefined
    return async input => {
      const result = await coreInfra.invokeAuxiliaryModel({
        slot: 'judge',
        category: 'group:router',
        budgetClass: 'foreground',
        system: input.system,
        prompt: input.prompt,
        maxTokens: 256,
        temperature: 0.1,
        ...(input.signal ? { signal: input.signal } : {}),
      })
      return result.text
    }
  }

  const cacheFileBlockTokens = (cacheKey: string | undefined, text: string): number => {
    const tokens = estimateTextTokens(text)
    if (cacheKey) {
      if (fileBlockTokenCache.size >= 512 && !fileBlockTokenCache.has(cacheKey)) {
        const oldestKey = fileBlockTokenCache.keys().next().value
        if (oldestKey !== undefined) {
          fileBlockTokenCache.delete(oldestKey)
        }
      }
      fileBlockTokenCache.set(cacheKey, tokens)
    }
    return tokens
  }

  const getFileBlockCacheKey = (block: FileBlock): string | undefined => {
    const att = block.attachment as FileBlock['attachment'] & { id?: string }
    const id = typeof att?.attachmentId === 'string' && att.attachmentId.length > 0
      ? att.attachmentId
      : typeof att?.id === 'string' && att.id.length > 0
        ? att.id
        : undefined
    if (!id) return undefined
    const bytes = typeof att?.bytes === 'number' ? String(att.bytes) : ''
    const name = typeof att?.name === 'string' ? att.name : ''
    return `${id}\0${bytes}\0${name}`
  }

  const resolveFileBlockForGroup = (block: FileBlock): string => {
    const att = block.attachment as FileBlock['attachment'] & { id?: string }
    const mediaType = mediaMime(att.name)
    if (mediaType) {
      const rendered =
        typeof att?.attachmentId === 'string' &&
        att.attachmentId.length > 0 &&
        typeof att.bytes === 'number'
          ? `${fileHandleText(att, undefined)} (${mediaType})`
          : mediaLabel(att)
      cacheFileBlockTokens(getFileBlockCacheKey(block), rendered)
      return rendered
    }
    let hostPath: string | undefined
    try {
      hostPath = getAttachmentsSvc()?.fileHostPath?.(att)
    } catch {
      hostPath = undefined
    }
    const mappedPath =
      hostPath !== undefined
        ? (getFsMapperSvc()?.processPathFromHostPath?.(hostPath) ?? hostPath)
        : undefined

    const handleLine =
      typeof att?.attachmentId === 'string' &&
      att.attachmentId.length > 0 &&
      typeof att.bytes === 'number'
        ? fileHandleText(att, mappedPath)
        : `[File ${JSON.stringify(att?.name ?? att?.id ?? 'file')}${typeof att?.bytes === 'number' ? ` (${String(att.bytes)} bytes)` : ''}${mappedPath ? `: saved at ${JSON.stringify(mappedPath)}` : ''}]`

    // Group speakers run without file tools in v1 (`G-P3-03`), so safely inline small UTF-8 text files
    // alongside DSH's canonical handle so members can actually read uploaded text attachments (`G-P2-02`).
    let rendered = handleLine
    if (hostPath) {
      const inlineText = readSmallUtf8TextFileSafe(hostPath)
      if (inlineText !== null) {
        rendered = `${handleLine}\n<file-content name=${JSON.stringify(att.name)}>\n${inlineText}\n</file-content>`
      }
    }
    cacheFileBlockTokens(getFileBlockCacheKey(block), rendered)
    return rendered
  }

  const estimateFileBlockTokensForGroup = (block: FileBlock): number => {
    const cacheKey = getFileBlockCacheKey(block)
    if (cacheKey) {
      const cached = fileBlockTokenCache.get(cacheKey)
      if (cached !== undefined) return cached
    }
    return estimateTextTokens(resolveFileBlockForGroup(block))
  }

  const createCompactionModelSummarizer = (
    fallbackOnError: boolean,
  ):
    | ((input: {
        readonly system: string
        readonly prompt: string
        readonly signal?: AbortSignal
      }) => Promise<string>)
    | undefined => {
    const coreInfra = getCoreInfra()
    if (!coreInfra || coreInfra.isDisposed || !coreInfra.resolveModelSlot('organizer')) {
      return undefined
    }
    return async input => {
      try {
        const res = await coreInfra.invokeAuxiliaryModel({
          slot: 'organizer',
          category: 'group:compaction',
          budgetClass: 'foreground',
          system: input.system,
          prompt: input.prompt,
          maxTokens: 1200,
          temperature: 0.2,
          ...(input.signal ? { signal: input.signal } : {}),
        })
        return res.text
      } catch (err) {
        if (!fallbackOnError) throw err
        reportError('group-chat:auto-compact-model', err)
        // Return empty so caller falls back cleanly if needed; compactGroupSession will rethrow if called directly,
        // so for auto-compaction we handle fallback at the caller.
        throw err
      }
    }
  }

  const buildCompactionParticipants = (
    memberAgentIds: readonly string[],
    hideHumanIdentity: boolean,
    groupId: string,
    humanDisplayName = getHumanDisplayName(),
  ): {
    readonly participantLabels: readonly string[]
    readonly memberDisplayNames: readonly string[]
    readonly roster: readonly GroupMemberInfo[]
  } => {
    const members = resolveRosterMembers(memberAgentIds)
    const memberDisplayNames = members.map(m => m.displayName.trim()).filter(Boolean)
    const cleanHumanName = resolveProjectedHumanDisplayName(
      humanDisplayName.trim() || getHumanDisplayName(),
      { hideHumanIdentity, roster: members },
    )
    if (hideHumanIdentity) {
      const names = deterministicShuffleBySeed(
        [cleanHumanName, ...members.map(m => m.displayName)],
        groupId,
      )
      return { participantLabels: names, memberDisplayNames, roster: members }
    }
    return {
      participantLabels: [
        cleanHumanName,
        ...members.map(m => `${m.displayName} (@${m.agentId})`),
      ],
      memberDisplayNames,
      roster: members,
    }
  }

  const buildTimelineAttachments = (
    sid: string,
    blocks: readonly ContentBlock[],
  ): GroupTimelineAttachmentView[] => {
    const out: GroupTimelineAttachmentView[] = []
    for (const block of blocks) {
      if (block.type === 'image') {
        const att = block.attachment
        const attId = String(att.attachmentId)
        out.push({
          id: attId,
          attachmentId: attId,
          kind: 'image',
          name: att.name ?? 'image',
          mimeType: att.mediaType,
          bytes: att.bytes,
          sizeBytes: att.bytes,
          width: att.width,
          height: att.height,
          previewUrl: `${GROUP_CHAT_ATTACHMENTS_PATH}/${encodeURIComponent(sid)}/${encodeURIComponent(attId)}`,
        })
      } else if (block.type === 'file') {
        const att = block.attachment
        const attId = String(att.attachmentId)
        const mime = mediaMime(att.name)
        out.push({
          id: attId,
          attachmentId: attId,
          kind: 'file',
          name: att.name,
          mimeType: mime ?? 'text/plain',
          ...(mime ? { previewUrl: `${GROUP_CHAT_ATTACHMENTS_PATH}/${encodeURIComponent(sid)}/${encodeURIComponent(attId)}` } : {}),
          bytes: att.bytes,
          sizeBytes: att.bytes,
        })
      }
    }
    return out
  }

  const LEGACY_FAILED_SPEAKER_PLACEHOLDER_RE =
    /^\[[^\]\r\n]+ failed to reply \([^)\r\n]+\): [\s\S]*\]$/

  const buildTimelineMessageFromMessage = (input: {
    readonly sid: string
    readonly seq: number
    readonly createdAt: number
    readonly message: Message
    readonly interrupted?: boolean
    readonly senderDisplayName?: string
    readonly speaker?: GroupSpeakerAttributionView
    readonly hydrateRecallSummary?: (
      agentId: string,
      badges: readonly GroupRecallSummaryBadge[],
    ) => readonly GroupRecallSummaryBadge[]
  }): GroupTimelineMessageView | null => {
    const {
      sid,
      seq,
      createdAt,
      message,
      interrupted,
      senderDisplayName,
      speaker,
      hydrateRecallSummary,
    } = input
    if (message.role === 'user') {
      const isCompaction = isCompactCheckpointSource(message.source)
      if (!isCompaction && !isPublicGroupUserMessage(message)) {
        return null
      }
      const role = isCompaction ? 'compaction' : 'user'
      const rawText = message.content
        .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
        .map(b => b.text)
        .join('\n')
      const text = isCompaction ? formatCompactionTimelineText(rawText) : rawText
      const attachments = buildTimelineAttachments(sid, message.content)
      return {
        id: String(message.id),
        seq,
        role,
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
        createdAt,
        ...(role === 'user' && senderDisplayName ? { senderDisplayName } : {}),
      }
    }
    if (message.role === 'assistant') {
      const rawText = message.content
        .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
        .map(b => b.text)
        .join('\n')
      const hasSpeakerError = Boolean(speaker?.error)
      const text =
        hasSpeakerError && LEGACY_FAILED_SPEAKER_PLACEHOLDER_RE.test(rawText.trim()) ? '' : rawText
      const reasoning = message.content
        .filter((b): b is Extract<ContentBlock, { type: 'reasoning' }> => b.type === 'reasoning')
        .map(b => b.text)
        .join('\n')
      const attachments = buildTimelineAttachments(sid, message.content)
      let enrichedSpeaker = speaker ? enrichSpeakerAttribution(speaker) : undefined
      if (
        enrichedSpeaker &&
        hydrateRecallSummary &&
        enrichedSpeaker.recallSummary &&
        enrichedSpeaker.recallSummary.length > 0
      ) {
        enrichedSpeaker = {
          ...enrichedSpeaker,
          recallSummary: hydrateRecallSummary(enrichedSpeaker.agentId, enrichedSpeaker.recallSummary),
        }
      }
      return {
        id: String(message.id),
        seq,
        role: 'assistant',
        text,
        ...(reasoning.length > 0 ? { reasoning } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        createdAt,
        ...(!hasSpeakerError && interrupted ? { interrupted: true } : {}),
        ...(enrichedSpeaker ? { speaker: enrichedSpeaker } : {}),
      }
    }
    return null
  }

  const extractTimelineMessagesFromEvents = (
    sid: string,
    events: readonly SessionEvent[],
    extraSpeakers?: ReadonlyMap<string, GroupSpeakerAttributionView>,
    extraHumanSpeakers?: ReadonlyMap<string, string>,
    hydrateRecallSummary?: (
      agentId: string,
      badges: readonly GroupRecallSummaryBadge[],
    ) => readonly GroupRecallSummaryBadge[],
  ): GroupTimelineMessageView[] => {
    const speakerByMsgId = new Map<string, GroupSpeakerAttributionView>()
    if (extraSpeakers) {
      for (const [mid, attr] of extraSpeakers) {
        speakerByMsgId.set(mid, attr)
      }
    }
    const humanSpeakerByMsgId = new Map<string, string>()
    if (extraHumanSpeakers) {
      for (const [mid, displayName] of extraHumanSpeakers) {
        humanSpeakerByMsgId.set(mid, displayName)
      }
    }
    for (const ev of events) {
      const rec = pluginRecordOf(ev)
      if (rec && rec.type === 'plugin:apsis-group-chat/turn-speaker' && rec.data) {
        const sp = rec.data as GroupTurnSpeakerEnvelope
        if (sp.messageId && sp.agentId) {
          speakerByMsgId.set(sp.messageId, toAttributionView(sp))
        }
      } else if (rec && rec.type === 'plugin:apsis-group-chat/human-speaker' && rec.data) {
        const hs = rec.data as GroupHumanSpeakerEnvelope
        if (hs.messageId && typeof hs.displayName === 'string' && hs.displayName.trim().length > 0) {
          humanSpeakerByMsgId.set(hs.messageId, hs.displayName.trim())
        }
      }
    }

    const out: GroupTimelineMessageView[] = []
    for (const ev of events) {
      if (ev.type === 'user/message') {
        const senderDisplayName = humanSpeakerByMsgId.get(String(ev.data.id))
        const view = buildTimelineMessageFromMessage({
          sid,
          seq: Number(ev.seq),
          createdAt: ev.time,
          message: ev.data,
          ...(senderDisplayName ? { senderDisplayName } : {}),
        })
        if (view) out.push(view)
      } else if (ev.type === 'assistant/message') {
        const speaker = speakerByMsgId.get(String(ev.data.message.id))
        const view = buildTimelineMessageFromMessage({
          sid,
          seq: Number(ev.seq),
          createdAt: ev.time,
          message: ev.data.message,
          ...(ev.data.interrupted ? { interrupted: true } : {}),
          ...(speaker ? { speaker } : {}),
          ...(hydrateRecallSummary ? { hydrateRecallSummary } : {}),
        })
        if (view) out.push(view)
      }
    }
    out.sort((a, b) => a.seq - b.seq)
    return out
  }

  const readPersistedRevisionSafe = async (
    targetPersistence: OptionalSessionPersistence,
    sid: string,
  ): Promise<string | undefined> => {
    try {
      if (typeof targetPersistence.stat === 'function') {
        const st = (await targetPersistence.stat(sid as SessionId)) as
          | { readonly revision?: unknown }
          | undefined
        if (st && st.revision !== undefined && st.revision !== null) {
          return String(st.revision)
        }
      }
    } catch {
      // Ignore stat errors and fall back to list() revision lookup
    }
    try {
      if (typeof targetPersistence.list === 'function') {
        const list = await targetPersistence.list()
        for (const item of list) {
          const norm = String(item.header.id).trim().replace(/^s_/, '')
          if (norm === sid) {
            return item.revision === undefined ? undefined : String(item.revision)
          }
        }
      }
    } catch {
      // Ignore optional revision probe errors
    }
    return undefined
  }

  const readGroupSessionEvents = async (
    sid: string,
    options?: { readonly cacheIndexed?: boolean },
  ): Promise<{
    readonly events: readonly SessionEvent[]
    readonly rec: InternalGroupRecord
    readonly usedQueryFallback?: boolean
    readonly queryIdentity?: unknown
    readonly queryGeneration?: number
  } | null> => {
    if (disposed || isDeletingInActiveSource(sid) || creatingSessionIds.has(sid)) return null
    const live = lookupLiveSession(sid)
    if (live) {
      if (isExcludedNonGroupOrigin(live.header.origin)) {
        nonGroupSessionIds.add(sid)
        verifiedGroupSessionObjects.delete(live)
        groupsBySessionId.delete(sid)
        persistedScannedRevisions.delete(sid)
        bumpRoomRecordVersion(sid)
        return null
      }
      const rec = ensureGroupRecord(live)
      if (!rec) return null
      return { events: readSessionEventsSafe(live), rec, usedQueryFallback: false }
    }

    const watch = watchSessionLifecycle(sid)
    try {
      const genBefore = getDeleteGeneration(sid)
      const recordVerBefore = watch.getRecordVersion()
      const liveEpochBefore = watch.getSessionCreatedSeq()
      const shouldCache = options?.cacheIndexed !== false
      const sourceSync = syncPersistenceSourceState()
      const sourceBefore = sourceSync.source
      const sourceGenBefore = sourceSync.generation
      const isSourceUnchanged = (): boolean =>
        !disposed &&
        persistenceSourceGeneration === sourceGenBefore &&
        getPersistedIndexSource() === sourceBefore

      const persistence = getSessionPersistenceSvc()
      if (persistence && unwrapServiceIdentity(persistence) === sourceBefore) {
        let readEvents: readonly SessionEvent[] | null = null
        let readCreatedAt = 0
        let isSubagent = false
        let notFound = false
        const revBefore = await readPersistedRevisionSafe(persistence, sid)
        if (!isSourceUnchanged() || isDeletedOrDeleting(sid, genBefore, sourceGenBefore)) return null
        try {
          const handle = await persistence.open(sid as SessionId, 'read')
          try {
            if (isSourceUnchanged()) {
              // P1-04 & P2-03: Reject DSH subagent/side child logs from header BEFORE reading or caching
              if (isExcludedNonGroupOrigin(handle.header.origin)) {
                isSubagent = true
              } else {
                const readRes = await handle.read(0)
                if (isSourceUnchanged() && !isDeletedOrDeleting(sid, genBefore, sourceGenBefore)) {
                  readEvents = readRes.events
                  readCreatedAt = handle.header.createdAt
                }
              }
            }
          } finally {
            await handle.close().catch(() => {})
          }
        } catch (err) {
          if (!isSourceUnchanged()) return null
          if (isSessionNotFoundError(err)) {
            notFound = true
          }
          // Otherwise fall through to sessionQuery fallback if present
        }

        // R2-P1-02 & R5-P0-04: Re-verify source, delete generation, recordVersion, AND revision AFTER `handle.close()`!
        if (!isSourceUnchanged() || isDeletedOrDeleting(sid, genBefore, sourceGenBefore)) return null
        if (isSubagent) {
          nonGroupSessionIds.add(sid)
          primaryVerifiedNonGroupRevisions.set(sid, revBefore ?? '')
          if (!lookupLiveSession(sid)) {
            const existingRec = groupsBySessionId.get(sid)
            if (
              existingRec &&
              existingRec.state === 'indexed' &&
              (existingRec.indexedSourceGeneration === undefined ||
                existingRec.indexedSourceGeneration === sourceGenBefore)
            ) {
              groupsBySessionId.delete(sid)
              persistedScannedRevisions.delete(sid)
              bumpRoomRecordVersion(sid)
              emitChange()
            }
          }
          return null
        }
        if (notFound) return null
        if (readEvents !== null) {
          const revAfter =
            revBefore !== undefined ? await readPersistedRevisionSafe(persistence, sid) : undefined
          if (!isSourceUnchanged() || isDeletedOrDeleting(sid, genBefore, sourceGenBefore)) return null
          const liveAfterRead = lookupLiveSession(sid)
          if (liveAfterRead) {
            const liveRec = ensureGroupRecord(liveAfterRead)
            if (!liveRec) return null
            return { events: readSessionEventsSafe(liveAfterRead), rec: liveRec, usedQueryFallback: false }
          }
          const built = buildGroupRecordFromEvents(sid, readCreatedAt, readEvents, 'indexed', true)
          if (!built) {
            if (watch.getRecordVersion() === recordVerBefore && watch.getSessionCreatedSeq() === liveEpochBefore) {
              primaryVerifiedNonGroupRevisions.set(sid, revAfter ?? revBefore ?? '')
            }
            return null
          }
          built.indexedSourceGeneration = sourceGenBefore
          built.indexedFromPrimary = true
          built.persistedVerifiedAtGeneration = sourceGenBefore

          // R5-P0-04: Reject stale reads whenever a newer authoritative update happened while this read was in flight!
          const revisionChangedDuringRead = revBefore !== undefined && revAfter !== revBefore
          const recordDriftedDuringRead =
            watch.getRecordVersion() !== recordVerBefore ||
            watch.getSessionCreatedSeq() !== liveEpochBefore
          const existingRec = groupsBySessionId.get(sid)
          if (revisionChangedDuringRead || recordDriftedDuringRead) {
            if (existingRec && existingRec.groupId !== built.groupId) {
              return null
            }
            if (revisionChangedDuringRead) {
              return null
            }
            return {
              events: readEvents,
              rec: existingRec && existingRec.groupId === built.groupId ? existingRec : built,
              usedQueryFallback: false,
            }
          }

          if (
            shouldCache &&
            !getSessionsSvc()?.get(sid as SessionId) &&
            isSourceUnchanged() &&
            !isDeletedOrDeleting(sid, genBefore, sourceGenBefore)
          ) {
            if (!existingRec || existingRec.groupId !== built.groupId) {
              groupsBySessionId.set(sid, built)
              primaryVerifiedNonGroupRevisions.delete(sid)
              bumpRoomRecordVersion(sid)
              if (existingRec && existingRec.groupId !== built.groupId) {
                persistedScannedRevisions.delete(sid)
                emitChange()
              }
            }
          }
          const matchedRec = groupsBySessionId.get(sid)
          return {
            events: readEvents,
            rec: matchedRec && matchedRec.groupId === built.groupId ? matchedRec : built,
            usedQueryFallback: false,
          }
        }
      }

      // R5-P1-05: If primary persistence is mounted and already verified this SID as a non-group
      // (ordinary single chat or subagent), NEVER accept an unverified `sessionQuery` fallback!
      if (persistence && (primaryVerifiedNonGroupRevisions.has(sid) || nonGroupSessionIds.has(sid))) {
        return null
      }

      const sessionQuery = getSessionQuerySvc()
      const queryIdBefore = sessionQuery ? unwrapServiceIdentity(sessionQuery) : undefined
      const queryGenBefore = syncPersistenceSourceState().queryGeneration
      const isQuerySourceUnchanged = (): boolean =>
        isSourceUnchanged() &&
        queryIdBefore !== undefined &&
        sessionQueryGeneration === queryGenBefore &&
        unwrapServiceIdentity(getSessionQuerySvc()) === queryIdBefore

      if (sessionQuery?.observeSession && isQuerySourceUnchanged()) {
        let obsEvents: readonly SessionEvent[] | null = null
        let obsCreatedAt = 0
        let isSubagent = false
        try {
          const obs = await sessionQuery.observeSession(sid as SessionId)
          try {
            if (isQuerySourceUnchanged()) {
              if (isExcludedNonGroupOrigin(obs.header.origin)) {
                isSubagent = true
              } else if (!isDeletedOrDeleting(sid, genBefore, sourceGenBefore)) {
                obsEvents = obs.events
                obsCreatedAt = obs.header.createdAt
              }
            }
          } finally {
            obs[Symbol.dispose]?.()
          }
        } catch {
          return null
        }

        // R2-P1-02 & R2-P0-02: Re-verify BOTH persistence & sessionQuery generations AFTER dispose!
        if (!isQuerySourceUnchanged() || isDeletedOrDeleting(sid, genBefore, sourceGenBefore)) {
          return null
        }
        if (persistence && (primaryVerifiedNonGroupRevisions.has(sid) || nonGroupSessionIds.has(sid))) {
          return null
        }
        if (isSubagent) {
          if (!persistence) {
            nonGroupSessionIds.add(sid)
            if (!lookupLiveSession(sid)) {
              const existingRec = groupsBySessionId.get(sid)
              if (
                existingRec &&
                existingRec.state === 'indexed' &&
                (existingRec.indexedSourceGeneration === undefined ||
                  existingRec.indexedSourceGeneration === sourceGenBefore)
              ) {
                groupsBySessionId.delete(sid)
                persistedScannedRevisions.delete(sid)
                bumpRoomRecordVersion(sid)
                emitChange()
              }
            }
          }
          return null
        }
        if (obsEvents !== null) {
          const liveAfterObs = lookupLiveSession(sid)
          if (liveAfterObs) {
            const liveRec = ensureGroupRecord(liveAfterObs)
            if (!liveRec) return null
            return { events: readSessionEventsSafe(liveAfterObs), rec: liveRec, usedQueryFallback: false }
          }
          const built = buildGroupRecordFromEvents(sid, obsCreatedAt, obsEvents, 'indexed', true)
          if (!built) return null
          built.indexedSourceGeneration = sourceGenBefore
          built.indexedFromPrimary = false
          // R4-P0-03 & R5-P1-05: Never mix events from `sessionQuery` fallback with a cached record of a
          // DIFFERENT `groupId`, and when durable `persistence` is mounted, never pollute `groupsBySessionId`
          // with an unverified query-fallback entry!
          const existingRec = groupsBySessionId.get(sid)
          if (
            existingRec &&
            existingRec.indexedSourceGeneration === sourceGenBefore &&
            existingRec.groupId !== built.groupId
          ) {
            return null
          }
          if (
            !persistence &&
            shouldCache &&
            !existingRec &&
            !getSessionsSvc()?.get(sid as SessionId) &&
            isQuerySourceUnchanged() &&
            !isDeletedOrDeleting(sid, genBefore, sourceGenBefore)
          ) {
            groupsBySessionId.set(sid, built)
            bumpRoomRecordVersion(sid)
          }
          const matchedRec = groupsBySessionId.get(sid)
          const resolvedRec = matchedRec && matchedRec.groupId === built.groupId ? matchedRec : built
          return {
            events: obsEvents,
            rec: resolvedRec,
            usedQueryFallback: true,
            queryIdentity: queryIdBefore,
            queryGeneration: queryGenBefore,
          }
        }
      }

      return null
    } finally {
      watch.release()
    }
  }

  const getGroupMessages = async (
    sessionOrId: Session | string,
    options?: GetGroupMessagesOptions,
  ): Promise<GroupMessagesPageResult> => {
    const sid = normalizeSessionId(sessionOrId)
    // R4-P0-01: Preserve exact `Session` object identity before normalizing to string SID.
    const requiredHandle = assertLiveSessionHandleMatches(sessionOrId, sid)
    const beforeSeq = assertOptionalBeforeSeq(options?.beforeSeq)
    const limit = assertMessagesLimit(options?.limit)

    const loaded = await readGroupSessionEvents(sid)
    if (
      !loaded ||
      (requiredHandle &&
        (lookupLiveSession(requiredHandle.session) !== requiredHandle.session ||
          loaded.rec.groupId !== requiredHandle.rec.groupId))
    ) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }

    // R2-P2-06: Slice the requested page FIRST, then hydrate recall summaries strictly for
    // the `(agentId, itemId)` targets actually visible on this page (0 disk scans if none).
    const allMessages = extractTimelineMessagesFromEvents(
      sid,
      loaded.events,
      loaded.rec.speakerAttributions,
      loaded.rec.humanSpeakerByMessageId,
    )
    const eligible =
      beforeSeq !== undefined ? allMessages.filter(m => m.seq < beforeSeq) : allMessages
    const hasMore = eligible.length > limit
    const rawPage = hasMore ? eligible.slice(eligible.length - limit) : eligible
    const nextBeforeSeq = hasMore && rawPage.length > 0 ? rawPage[0]!.seq : null

    const targetsByAgent = new Map<string, Set<string>>()
    for (const msg of rawPage) {
      const sp = msg.speaker
      if (!sp?.recallSummary || sp.recallSummary.length === 0) continue
      let set = targetsByAgent.get(sp.agentId)
      if (!set) {
        set = new Set<string>()
        targetsByAgent.set(sp.agentId, set)
      }
      for (const badge of sp.recallSummary) {
        if (badge.itemId) set.add(badge.itemId)
      }
    }

    const page =
      targetsByAgent.size > 0
        ? (() => {
            const hydrateRecallSummary = createTargetedRecallSummaryHydrator(
              loaded.rec,
              targetsByAgent,
            )
            return rawPage.map(msg => {
              const sp = msg.speaker
              if (!sp?.recallSummary || sp.recallSummary.length === 0) return msg
              return {
                ...msg,
                speaker: {
                  ...sp,
                  recallSummary: hydrateRecallSummary(sp.agentId, sp.recallSummary),
                },
              }
            })
          })()
        : rawPage

    return {
      sessionId: sid,
      messages: page,
      hasMore,
      nextBeforeSeq,
    }
  }

  const readRoomAttachment = async (
    rawSessionId: string,
    attachmentId: string,
  ): Promise<RoomAttachmentReadResult | null> => {
    if (disposed) return null
    const sid = normalizeSessionId(rawSessionId)
    if (!sid || isDeletingInActiveSource(sid)) return null

    const watch = watchSessionLifecycle(sid)
    try {
      const genBefore = getDeleteGeneration(sid)
      const sourceBeforeSync = syncPersistenceSourceState()
      const loaded = await readGroupSessionEvents(sid)
      const loadedGroupId = loaded?.rec.groupId
      const loadedRecordVer = watch.getRecordVersion()
      const loadedLiveEpoch = watch.getSessionCreatedSeq()
      const isAttachmentSourceUnchanged = (): boolean => {
        if (
          disposed ||
          persistenceSourceGeneration !== sourceBeforeSync.generation ||
          getPersistedIndexSource() !== sourceBeforeSync.source
        ) {
          return false
        }
        // R5-P0-04: Re-verify current room identity on BOTH primary direct AND fallback attachment paths
        // before delivering bytes so a same-source A -> C swap mid-read always returns 404!
        if (
          watch.getRecordVersion() !== loadedRecordVer ||
          watch.getSessionCreatedSeq() !== loadedLiveEpoch
        ) {
          return false
        }
        const currentRec = groupsBySessionId.get(sid)
        if (loadedGroupId !== undefined && currentRec && currentRec.groupId !== loadedGroupId) {
          return false
        }
        const currentLive = lookupLiveSession(sid)
        if (
          loadedGroupId !== undefined &&
          currentLive &&
          verifiedGroupSessionObjects.get(currentLive) !== loadedGroupId
        ) {
          return false
        }
        if (loaded?.usedQueryFallback) {
          if (
            loaded.queryIdentity === undefined ||
            sessionQueryGeneration !== loaded.queryGeneration ||
            unwrapServiceIdentity(getSessionQuerySvc()) !== loaded.queryIdentity
          ) {
            return false
          }
          if (getSessionPersistenceSvc() !== undefined) {
            const primaryRec = groupsBySessionId.get(sid)
            if (
              !primaryRec ||
              primaryRec.persistedVerifiedAtGeneration !== sourceBeforeSync.generation ||
              primaryRec.groupId !== loaded.rec.groupId
            ) {
              return false
            }
          }
        }
        return true
      }
      if (
        !loaded ||
        !isAttachmentSourceUnchanged() ||
        isDeletedOrDeleting(sid, genBefore, sourceBeforeSync.generation)
      ) {
        return null
      }

      let matchedImage: ImageBlock['attachment'] | undefined
      let matchedFile: FileBlock['attachment'] | undefined

      for (const ev of loaded.events) {
        const blocks =
          ev.type === 'user/message'
            ? isPublicGroupUserMessage(ev.data)
              ? ev.data.content
              : null
            : ev.type === 'assistant/message'
              ? ev.data.message.content
              : null
        if (!blocks) continue
        for (const block of blocks) {
          if (block.type === 'image' && String(block.attachment.attachmentId) === attachmentId) {
            matchedImage = block.attachment
            break
          }
          if (block.type === 'file' && String(block.attachment.attachmentId) === attachmentId) {
            if (mediaMime(block.attachment.name) &&
              (ev.type !== 'user/message' || ev.data.source?.kind !== 'user')) continue
            matchedFile = block.attachment
            break
          }
        }
        if (matchedImage || matchedFile) break
      }

      if (!matchedImage && !matchedFile) {
        return null
      }

      const attachmentsSvc = getAttachmentsSvc()
      if (!attachmentsSvc) return null

      if (matchedImage) {
        let rawBytes: Buffer | null = null
        // P1-08: When the attachment store exposes verified `readImage`, NEVER catch & fall back to
        // unverified raw host-path reading on integrity/digest verification failure.
        if (typeof attachmentsSvc.readImage === 'function') {
          try {
            const res = await attachmentsSvc.readImage(matchedImage)
            rawBytes = Buffer.from(res.data)
          } catch (err) {
            if (isAttachmentNotFoundError(err)) {
              return null
            }
            throw new GroupChatError(
              'Attachment failed integrity verification.',
              'APSIS_GROUP_ATTACHMENT_INTEGRITY_ERROR',
              500,
            )
          }
        } else if (typeof attachmentsSvc.imageHostPath === 'function') {
          try {
            const hostPath = attachmentsSvc.imageHostPath(matchedImage)
            if (hostPath && existsSync(hostPath)) {
              const candidate = readFileSync(hostPath)
              if (
                !verifyHostPathAttachmentIntegrity(
                  String(matchedImage.attachmentId),
                  candidate,
                  matchedImage.bytes,
                )
              ) {
                throw new GroupChatError(
                  'Attachment failed integrity verification.',
                  'APSIS_GROUP_ATTACHMENT_INTEGRITY_ERROR',
                  500,
                )
              }
              rawBytes = candidate
            }
          } catch (err) {
            if (err instanceof GroupChatError) throw err
            rawBytes = null
          }
        }
        if (!isAttachmentSourceUnchanged() || isDeletedOrDeleting(sid, genBefore, sourceBeforeSync.generation)) return null
        if (!rawBytes || rawBytes.byteLength === 0) return null
        const verifiedMime = detectAllowedImageMagicBytes(rawBytes)
        if (!verifiedMime) return null
        return {
          kind: 'image',
          name: matchedImage.name ?? 'image',
          mimeType: verifiedMime,
          bytes: rawBytes,
        }
      }

      if (matchedFile) {
        if (mediaMime(matchedFile.name)) {
          if (!validMediaRef(matchedFile)) return null
          const path = attachmentsSvc.fileHostPath?.(matchedFile)
          const stillBound = () => isAttachmentSourceUnchanged() &&
            !isDeletedOrDeleting(sid, genBefore, sourceBeforeSync.generation)
          if (!path || !stillBound()) return null
          // Keep the lifecycle counters live across the async file open in the HTTP handler.
          return { kind: 'media', media: { ref: matchedFile, path, stillBound }, release: watchSessionLifecycle(sid).release }
        }
        let rawBytes: Buffer | null = null
        // P1-08: When the attachment store exposes verified `readFileStream`, NEVER fall back to
        // unverified raw host-path reading on integrity/digest failure.
        if (typeof attachmentsSvc.readFileStream === 'function') {
          try {
            const chunks: Buffer[] = []
            let total = 0
            for await (const chunk of attachmentsSvc.readFileStream(matchedFile)) {
              const buf = Buffer.from(chunk)
              total += buf.byteLength
              if (total > MAX_FILE_ATTACHMENT_BYTES) return null
              chunks.push(buf)
            }
            rawBytes = Buffer.concat(chunks)
          } catch (err) {
            if (isAttachmentNotFoundError(err)) {
              return null
            }
            throw new GroupChatError(
              'Attachment failed integrity verification.',
              'APSIS_GROUP_ATTACHMENT_INTEGRITY_ERROR',
              500,
            )
          }
        } else if (typeof attachmentsSvc.fileHostPath === 'function') {
          try {
            const hostPath = attachmentsSvc.fileHostPath(matchedFile)
            if (hostPath && existsSync(hostPath)) {
              const st = statSync(hostPath)
              if (st.isFile() && st.size <= MAX_FILE_ATTACHMENT_BYTES) {
                const candidate = readFileSync(hostPath)
                if (
                  !verifyHostPathAttachmentIntegrity(
                    String(matchedFile.attachmentId),
                    candidate,
                    matchedFile.bytes,
                  )
                ) {
                  throw new GroupChatError(
                    'Attachment failed integrity verification.',
                    'APSIS_GROUP_ATTACHMENT_INTEGRITY_ERROR',
                    500,
                  )
                }
                rawBytes = candidate
              }
            }
          } catch (err) {
            if (err instanceof GroupChatError) throw err
            rawBytes = null
          }
        }
        if (!isAttachmentSourceUnchanged() || isDeletedOrDeleting(sid, genBefore, sourceBeforeSync.generation)) return null
        if (!rawBytes) return null
        return {
          kind: 'file',
          name: matchedFile.name,
          mimeType: 'text/plain; charset=utf-8',
          bytes: rawBytes,
        }
      }

      return null
    } finally {
      watch.release()
    }
  }

  // A digest is not a receipt. Bind staged uploads to the exact live room, even across same-id replacement.
  const stagedMedia = new WeakMap<Session, Map<string, { ref: FileBlock['attachment']; expires: number }>>()
  const buildUserMessageWithAttachments = async (session: Session, input: {
    readonly text?: string
    readonly attachments?: readonly GroupSendAttachmentInput[]
  }): Promise<{ readonly userMessage: UserMessage; readonly triggerText: string }> => {
    const rawText = input.text === undefined ? '' : assertOptionalString(input.text, 'text') ?? ''
    const cleanText = rawText.trim()
    const receipts = stagedMedia.get(session)
    const used = new Set<string>()
    const validatedAttachments = validateGroupSendAttachments(input.attachments, id => {
      const item = receipts?.get(id)
      if (!item || item.expires <= Date.now() || used.has(id)) return
      used.add(id)
      return item.ref
    })
    for (const id of used) receipts?.delete(id)

    if (cleanText.length === 0 && validatedAttachments.length === 0) {
      throw new GroupChatError(
        'Message must include non-empty "text" or at least one attachment.',
        'APSIS_GROUP_BAD_REQUEST',
        400,
      )
    }

    const blocks: ContentBlock[] = []
    if (cleanText.length > 0) {
      blocks.push({ type: 'text', text: cleanText })
    }

    if (validatedAttachments.length > 0) {
      const attachmentsSvc = getAttachmentsSvc()
      if (!attachmentsSvc) {
        throw new GroupChatError(
          'Attachment storage service is unavailable.',
          'APSIS_GROUP_ATTACHMENTS_UNAVAILABLE',
          503,
        )
      }
      for (const att of validatedAttachments) {
        if (att.kind === 'media') {
          blocks.push({ type: 'file', attachment: att.ref })
        } else if (att.kind === 'image') {
          if (typeof attachmentsSvc.saveImage !== 'function') {
            throw new GroupChatError(
              'Image attachment storage is unavailable.',
              'APSIS_GROUP_ATTACHMENTS_UNAVAILABLE',
              503,
            )
          }
          const ref = await attachmentsSvc.saveImage({
            data: new Uint8Array(att.bytes),
            mediaType: att.mimeType,
            name: att.name,
          })
          blocks.push({ type: 'image', attachment: ref })
        } else {
          if (typeof attachmentsSvc.saveFile !== 'function') {
            throw new GroupChatError(
              'File attachment storage is unavailable.',
              'APSIS_GROUP_ATTACHMENTS_UNAVAILABLE',
              503,
            )
          }
          const ref = await attachmentsSvc.saveFile({
            data: new Uint8Array(att.bytes),
            name: att.name,
          })
          blocks.push({ type: 'file', attachment: ref })
        }
      }
    }

    const userMessage = createUserMessage({
      content: blocks,
      source: { kind: 'user' },
    })
    const triggerText = cleanText || '[attachment]'
    return { userMessage, triggerText }
  }

  const capturePendingHumanSpeaker = (rec: InternalGroupRecord, msg: UserMessage): void => {
    const eff = resolveEffectiveHumanIdentity(rec)
    pendingHumanSpeakerByMessageId.set(String(msg.id), {
      sessionId: rec.sessionId,
      displayName: eff.displayName,
      personaId: eff.resolvedUserPersonaId,
    })
  }

  const consumePendingHumanSpeaker = (
    messageId: string,
  ): { readonly displayName: string; readonly personaId: string | null } | undefined => {
    const entry = pendingHumanSpeakerByMessageId.get(messageId)
    if (!entry) return undefined
    pendingHumanSpeakerByMessageId.delete(messageId)
    return { displayName: entry.displayName, personaId: entry.personaId }
  }

  const clearPendingHumanSpeakersForSession = (sid: string): void => {
    for (const [msgId, entry] of [...pendingHumanSpeakerByMessageId.entries()]) {
      if (entry.sessionId === sid) {
        pendingHumanSpeakerByMessageId.delete(msgId)
      }
    }
  }

  const appendHumanMessageWithAttribution = (
    session: Session,
    rec: InternalGroupRecord,
    userMsg: UserMessage,
  ): void => {
    const msgId = String(userMsg.id)
    const pending = consumePendingHumanSpeaker(msgId)
    const eff = pending ? undefined : resolveEffectiveHumanIdentity(rec)
    const displayName = pending?.displayName.trim() || eff?.displayName || getHumanDisplayName()
    const personaId = pending !== undefined ? pending.personaId : (eff?.resolvedUserPersonaId ?? null)
    const hadPrior = rec.humanSpeakerByMessageId.has(msgId)
    rec.humanSpeakerByMessageId.set(msgId, displayName)
    try {
      session.append('user/message', userMsg, { surfaceOp: 'append' })
    } catch (err) {
      if (!hadPrior) {
        rec.humanSpeakerByMessageId.delete(msgId)
      }
      throw err
    }
    appendPluginRecord(session, 'plugin:apsis-group-chat/human-speaker', {
      messageId: msgId,
      displayName,
      personaId,
      recordedAt: new Date().toISOString(),
    })
  }

  const orchestrator = new GroupOrchestrator({
    getLlm: getLlmSvc,
    getRosterMembers: resolveRosterMembers,
    readPersonaPrompt: agentId => {
      const profileSvc = getProfileSvc()
      if (typeof profileSvc.readPersonaPromptExact === 'function') {
        return profileSvc.readPersonaPromptExact(agentId)?.content ?? ''
      }
      try {
        return profileSvc.readPersonaPrompt(agentId).content
      } catch {
        return ''
      }
    },
    resolveModelForMember: member => {
      if (member.primaryModel?.provider && member.primaryModel?.model) {
        return member.primaryModel
      }
      const defSvc = getDefaultModelSvc()
      if (defSvc) {
        try {
          const sel = defSvc.currentSelection()
          if (sel.provider && sel.model) {
            return { provider: sel.provider, model: sel.model }
          }
        } catch {
          // Ignore unset default model
        }
      }
      const coreRoute = getCoreInfra()?.resolveModelSlot('organizer')
      if (coreRoute) {
        return { provider: coreRoute.provider, model: coreRoute.model }
      }
      return null
    },
    getOptionalMemory: getMemorySvc,
    getJudgeInvoker: createJudgeInvoker,
    getHumanDisplayName,
    getInterruptActiveStreamOnUserMessage: getInterruptActiveStream,
    getEnablePerTurnMemoryRecall: getEnablePerTurnRecall,
    getSharePublicFactsInGroup: getSharePublicFacts,
    getAutoCompactionThresholdRatio: () =>
      getCoreInfra()?.getAutoCompactionThresholdRatio?.() ?? 0.3,
    resolveFileBlock: resolveFileBlockForGroup,
    resolveLiveAgent: lookupLiveAgent,
    emitAssistantStreamFrame: (agent: Agent, frame: AssistantStreamFrame) => {
      try {
        emitAgentEvent(ctx, agent, 'agent/assistant-stream', { frame })
      } catch (err) {
        logger.warn(`Failed to emit agent/assistant-stream frame: ${String(err)}`)
      }
    },
    autoCompactSession: async ({ runCtx, turn, keepRecentMessages, signal }) => {
      const sid = normalizeSessionId(runCtx.session)
      const liveIds = runCtx.getLiveMemberAgentIds?.() ?? runCtx.memberAgentIds
      const liveHideHuman = Boolean(
        runCtx.getLiveHideHumanIdentity
          ? runCtx.getLiveHideHumanIdentity()
          : runCtx.hideHumanIdentity,
      )
      const liveRec = groupsBySessionId.get(sid)
      const effectiveHumanName =
        runCtx.getLiveHumanDisplayName?.().trim() ||
        (liveRec ? resolveEffectiveHumanIdentity(liveRec).displayName : getHumanDisplayName())
      const { participantLabels, memberDisplayNames, roster } = buildCompactionParticipants(
        liveIds,
        liveHideHuman,
        runCtx.groupId,
        effectiveHumanName,
      )
      const modelSummarizer = createCompactionModelSummarizer(true)
      const emitCompactedIfNeeded = (res: CompactGroupSessionResult): void => {
        if (!res.compacted) return
        if (res.checkpointMessageId && res.checkpointSeq !== undefined) {
          emitRoomEvent(sid, {
            type: 'compacted',
            sessionId: sid,
            summaryText: res.summaryText,
            message: {
              id: res.checkpointMessageId,
              seq: res.checkpointSeq,
              role: 'compaction',
              text: formatCompactionTimelineText(res.summaryText),
              createdAt: res.checkpointCreatedAt ?? Date.now(),
            },
          })
        }
        emitChange()
      }
      try {
        const res = await compactGroupSession({
          session: runCtx.session,
          speakerByMessageId: runCtx.speakerByMessageId,
          ...(runCtx.humanSpeakerByMessageId
            ? { humanSpeakerByMessageId: runCtx.humanSpeakerByMessageId }
            : {}),
          participantLabels,
          memberDisplayNames,
          roster,
          groupId: runCtx.groupId,
          humanDisplayName: effectiveHumanName,
          turn,
          ...(liveHideHuman ? { hideHumanIdentity: true } : {}),
          ...(keepRecentMessages === undefined ? {} : { keepRecentMessages }),
          ...(modelSummarizer ? { summarizeWithModel: modelSummarizer } : {}),
          signal,
        })
        emitCompactedIfNeeded(res)
        return { compacted: res.compacted }
      } catch (err) {
        if (signal.aborted) throw err
        // Fallback to deterministic neutral compaction so long group chats never go silent (`G-P1-03`)
        const res = await compactGroupSession({
          session: runCtx.session,
          speakerByMessageId: runCtx.speakerByMessageId,
          ...(runCtx.humanSpeakerByMessageId
            ? { humanSpeakerByMessageId: runCtx.humanSpeakerByMessageId }
            : {}),
          participantLabels,
          memberDisplayNames,
          roster,
          groupId: runCtx.groupId,
          humanDisplayName: effectiveHumanName,
          turn,
          ...(liveHideHuman ? { hideHumanIdentity: true } : {}),
          ...(keepRecentMessages === undefined ? {} : { keepRecentMessages }),
          signal,
        })
        emitCompactedIfNeeded(res)
        return { compacted: res.compacted }
      }
    },
    onRelayStateChange: () => {
      emitChange()
    },
    onRoomStreamEvent: (sid, event) => {
      emitRoomEvent(sid, event)
    },
    onSpeakerMessageCommitted: (sid, rec, meta?: CommittedSpeakerMessageMeta) => {
      const attrView = toAttributionView(rec)
      const group = groupsBySessionId.get(sid)
      if (group) {
        recordSpeakerAttributionEntry(group, rec.messageId, attrView, {
          agentId: rec.agentId,
          displayName: rec.displayName,
          ...(rec.error ? { failed: true } : {}),
        })
        group.hasTurnStarted = true
        group.updatedAt = new Date().toISOString()
      }
      // R2-P2-06: Hydrate & push SSE `message_committed` ONLY when this room has active subscribers
      if (meta && webBridge?.hasRoomSubscribers(sid)) {
        const targetsByAgent = new Map<string, Set<string>>()
        if (attrView.recallSummary && attrView.recallSummary.length > 0) {
          targetsByAgent.set(
            attrView.agentId,
            new Set(attrView.recallSummary.map(b => b.itemId).filter(Boolean)),
          )
        }
        const hydrateRecallSummary =
          targetsByAgent.size > 0
            ? createTargetedRecallSummaryHydrator(group, targetsByAgent)
            : undefined
        const timelineMsg = buildTimelineMessageFromMessage({
          sid,
          seq: meta.seq,
          createdAt: meta.createdAt,
          message: meta.message,
          ...(meta.interrupted ? { interrupted: true } : {}),
          speaker: attrView,
          ...(hydrateRecallSummary ? { hydrateRecallSummary } : {}),
        })
        if (timelineMsg) {
          emitRoomEvent(sid, {
            type: 'message_committed',
            sessionId: sid,
            message: timelineMsg,
            relay: orchestrator.getRelayState(sid),
          })
        }
      }
      emitChange()
    },
    onSpeakerRequestBuilt: info => {
      const rec = groupsBySessionId.get(info.sessionId)
      if (rec && !info.isHistoricalRetry) {
        let perMember = lastObservedSystemTokensBySessionId.get(info.sessionId)
        if (!perMember) {
          perMember = new Map()
          lastObservedSystemTokensBySessionId.set(info.sessionId, perMember)
        }
        perMember.set(info.speaker.agentId, {
          tokens: estimateTextTokens(info.request.system) + 16,
          topicSnapshot: rec.topic,
        })
      }
      for (const observer of requestObservers) {
        try {
          observer(info)
        } catch {
          // Observer isolation
        }
      }
    },
    beginModelInfoLookup: route => {
      const key = modelCacheKey(route)
      const nextRev = (modelInfoCacheRevision.get(key) ?? 0) + 1
      modelInfoCacheRevision.set(key, nextRev)
      return nextRev
    },
    onModelInfoResolved: (route, info, lookupRevision) => {
      const key = modelCacheKey(route)
      if (lookupRevision !== undefined) {
        if (modelInfoCacheRevision.get(key) !== lookupRevision) {
          return
        }
      } else {
        modelInfoCacheRevision.set(key, (modelInfoCacheRevision.get(key) ?? 0) + 1)
      }
      failedModelProbeRoutes.delete(key)
      if (info.inputModalities !== undefined) {
        modelVisionSupportCache.set(key, info.inputModalities.includes('image'))
      }
      const rawCw = info.context?.contextWindow
      const nextCw =
        typeof rawCw === 'number' && Number.isFinite(rawCw) && rawCw > 0 ? Math.floor(rawCw) : null
      const prevCw = modelContextWindowCache.get(key)
      modelContextWindowCache.set(key, nextCw)
      if (nextCw !== null && prevCw !== nextCw) {
        emitChange()
      }
    },
    consumePendingHumanSpeaker,
    getPendingUserQueueSize: sid => {
      const owned = ownedGroupAgents.get(sid)
      if (owned) {
        return owned.agent.inbox.nextTurn.length
      }
      const live = lookupLiveAgent(sid)
      return live?.inbox?.nextTurn?.length ?? 0
    },
    onError: (where, err) => {
      reportError(where, err)
    },
  })

  const resolveEffectiveMemoryMode = (rec: InternalGroupRecord): GroupMemoryMode => {
    const memorySvc = getMemorySvc()
    if (memorySvc && !memorySvc.isDisposed && typeof memorySvc.getSessionMode === 'function') {
      try {
        const mode = memorySvc.getSessionMode(lookupLiveSession(rec.sessionId) ?? rec.sessionId)
        if (mode === 'incognito') return 'incognito'
      } catch {
        // Fallback to locally recorded mode
      }
    }
    return rec.memoryMode === 'incognito' ? 'incognito' : 'readonly'
  }

  const resolveGlobalFallbackModelRoute = ():
    | { readonly provider: string; readonly model: string }
    | undefined => {
    const defSvc = getDefaultModelSvc()
    if (defSvc) {
      try {
        const sel = defSvc.currentSelection()
        if (sel.provider && sel.model) {
          return { provider: sel.provider, model: sel.model }
        }
      } catch {
        // Ignore unset default model
      }
    }
    const coreRoute = getCoreInfra()?.resolveModelSlot('organizer')
    if (coreRoute) {
      return { provider: coreRoute.provider, model: coreRoute.model }
    }
    return undefined
  }

  const estimateMemberPersonaTokens = (agentId: string): number => {
    const cached = personaTokensCacheByAgentId.get(agentId)
    if (cached !== undefined) return cached
    let content = ''
    try {
      const profileSvc = getProfileSvc()
      if (typeof profileSvc.readPersonaPromptExact === 'function') {
        content = profileSvc.readPersonaPromptExact(agentId)?.content ?? ''
      } else {
        content = profileSvc.readPersonaPrompt(agentId).content ?? ''
      }
    } catch {
      content = ''
    }
    const tokens = estimateTextTokens(content)
    personaTokensCacheByAgentId.set(agentId, tokens)
    return tokens
  }

  // G02: Per-session cached message-token & surface summary keyed by session log/surface/speaker version
  // so relay-phase changes in room A never re-derive messages or re-read attachments for untouched rooms B..N.
  interface CachedRoomMessageMetrics {
    readonly nextSeq: number
    readonly surfaceLen: number
    readonly firstSurfaceSeq: number
    readonly lastSurfaceSeq: number
    readonly speakerCount: number
    readonly failedSpeakerCount: number
    readonly messageTokens: number
    readonly surfaceMessageCount: number
    readonly canCompact: boolean
    readonly hasTurnStartedInLog: boolean
  }
  const roomMessageMetricsCache = new WeakMap<Session, CachedRoomMessageMetrics>()

  const getCachedRoomMessageMetrics = (
    rec: InternalGroupRecord,
    liveSession: Session,
  ): CachedRoomMessageMetrics => {
    const surfaceNodes = liveSession.surface.nodes
    const surfaceLen = surfaceNodes.length
    const firstSurfaceSeq = surfaceLen > 0 ? Number(surfaceNodes[0]!) : -1
    const lastSurfaceSeq = surfaceLen > 0 ? Number(surfaceNodes[surfaceLen - 1]!) : -1
    const nextSeq = Number(liveSession.seq)
    const speakerCount = rec.speakerByMessageId.size
    const failedSpeakerCount = rec.failedSpeakerCount

    const cached = roomMessageMetricsCache.get(liveSession)
    if (
      cached &&
      cached.nextSeq === nextSeq &&
      cached.surfaceLen === surfaceLen &&
      cached.firstSurfaceSeq === firstSurfaceSeq &&
      cached.lastSurfaceSeq === lastSurfaceSeq &&
      cached.speakerCount === speakerCount &&
      cached.failedSpeakerCount === failedSpeakerCount
    ) {
      return cached
    }

    let messageTokens = 0
    for (const msg of liveSession.deriveMessages()) {
      if (msg.role === 'system' || msg.role === 'developer' || msg.role === 'tool') {
        continue
      }
      if (msg.role === 'user') {
        const kind = (msg.source as { kind?: string } | undefined)?.kind
        if (
          kind === 'apsis:memory-recall' ||
          kind === 'runtime-context' ||
          kind === 'tool-registry' ||
          kind === 'skill-catalog' ||
          kind === 'apsis:btw-context' ||
          kind === 'apsis:btw-promoted'
        ) {
          continue
        }
      } else if (msg.role === 'assistant') {
        const author = rec.speakerByMessageId.get(String(msg.id))
        if (author?.failed) continue
      }
      messageTokens += 6
      for (const block of msg.content) {
        if (block.type === 'text') {
          messageTokens += estimateTextTokens(block.text)
        } else if (block.type === 'image' && block.offloaded !== true) {
          messageTokens += 1000
        } else if (block.type === 'file') {
          messageTokens += estimateFileBlockTokensForGroup(block)
        }
      }
    }

    const keepRecentDefault = 4
    const hasLeadingSystem =
      surfaceLen > 0 && liveSession.eventAt(surfaceNodes[0]!)?.type === 'system/message'
    const surfaceMessageCount = hasLeadingSystem
      ? Math.max(0, surfaceLen - 1)
      : surfaceLen
    const startIdx = hasLeadingSystem ? 1 : 0
    const endIdx = surfaceLen - keepRecentDefault - 1
    const canCompact = surfaceLen > keepRecentDefault + 1 && endIdx >= startIdx
    const hasTurnStartedInLog =
      rec.hasTurnStarted ||
      cached?.hasTurnStartedInLog === true ||
      readSessionEventsSafe(liveSession).some(e => e.type === 'turn/start')
    if (hasTurnStartedInLog && !rec.hasTurnStarted) {
      rec.hasTurnStarted = true
    }

    const computed: CachedRoomMessageMetrics = {
      nextSeq,
      surfaceLen,
      firstSurfaceSeq,
      lastSurfaceSeq,
      speakerCount,
      failedSpeakerCount,
      messageTokens,
      surfaceMessageCount,
      canCompact,
      hasTurnStartedInLog,
    }
    roomMessageMetricsCache.set(liveSession, computed)
    return computed
  }

  const computeRoomContextUsage = (
    rec: InternalGroupRecord,
    members: readonly GroupMemberInfo[],
    liveSession: Session,
    precomputedMetrics?: CachedRoomMessageMetrics,
  ): GroupContextUsageView => {
    const metrics = precomputedMetrics ?? getCachedRoomMessageMetrics(rec, liveSession)
    const { messageTokens, surfaceMessageCount, canCompact } = metrics

    const perMemberCached = lastObservedSystemTokensBySessionId.get(rec.sessionId)
    const topicTokens = estimateTextTokens(rec.topic)
    let systemTokens = 0
    for (const m of members) {
      const observed = perMemberCached?.get(m.agentId)
      const memberSysTokens = observed
        ? observed.topicSnapshot === rec.topic
          ? observed.tokens
          : Math.max(
              64,
              observed.tokens - estimateTextTokens(observed.topicSnapshot) + topicTokens,
            )
        : topicTokens + 280 + estimateTextTokens(m.bio) + estimateMemberPersonaTokens(m.agentId)
      if (memberSysTokens > systemTokens) {
        systemTokens = memberSysTokens
      }
    }
    if (systemTokens === 0) {
      systemTokens = topicTokens + 280
    }

    const fallbackRoute = resolveGlobalFallbackModelRoute()
    let minWindow: number | null = null
    let needsContextWindowProbe = false
    for (const m of members) {
      const route =
        m.primaryModel?.provider && m.primaryModel?.model ? m.primaryModel : fallbackRoute
      if (!route) continue
      const rKey = modelCacheKey(route)
      if (!modelContextWindowCache.has(rKey)) {
        if (!failedModelProbeRoutes.has(rKey)) {
          needsContextWindowProbe = true
        }
        continue
      }
      const cw = modelContextWindowCache.get(rKey)
      if (typeof cw === 'number' && Number.isFinite(cw) && cw > 0) {
        minWindow = minWindow === null ? cw : Math.min(minWindow, cw)
      }
    }
    if (needsContextWindowProbe && !disposed && !pendingVisionProbes.has(rec.sessionId)) {
      queueMicrotask(() => {
        if (disposed || pendingVisionProbes.has(rec.sessionId)) return
        const currentRec = groupsBySessionId.get(rec.sessionId)
        if (!currentRec || currentRec.state !== 'loaded') return
        void probeGroupVisionModels(
          currentRec,
          ownedGroupAgents.get(currentRec.sessionId)?.agent ??
            lookupLiveAgent(currentRec.sessionId),
        ).catch(() => {})
      })
    }

    return {
      estimatedTokens: systemTokens + messageTokens,
      contextWindow: minWindow,
      systemTokens,
      messageTokens,
      surfaceMessageCount,
      canCompact,
    }
  }

  const toGroupView = (
    rec: InternalGroupRecord,
    options?: { readonly includeAllSpeakers?: boolean },
  ): GroupSessionView => {
    const members = resolveRosterMembers(rec.memberAgentIds)
    const totalCount = rec.speakerAttributions.size
    const includeAll = options?.includeAllSpeakers === true
    const truncated = !includeAll && totalCount > SSE_SPEAKER_WINDOW

    // G02: Read only the incrementally maintained recent window (<= 16 entries) during regular snapshots
    // instead of materializing the entire `speakerAttributions` Map into an array on every refresh.
    const speakerRecord: Record<string, GroupSpeakerAttributionView> = {}
    if (includeAll || totalCount <= SSE_SPEAKER_WINDOW) {
      for (const [mid, attr] of rec.speakerAttributions.entries()) {
        speakerRecord[mid] = enrichSpeakerAttribution(attr)
      }
    } else {
      for (const mid of rec.recentSpeakerIds) {
        const attr = rec.speakerAttributions.get(mid)
        if (attr) {
          speakerRecord[mid] = enrichSpeakerAttribution(attr)
        }
      }
    }
    const memoryMode = resolveEffectiveMemoryMode(rec)
    const effectiveHuman = resolveEffectiveHumanIdentity(rec)
    const rawLiveSession = lookupLiveSession(rec.sessionId)
    // R5-P1-03: Only attach live session metrics (`contextUsage`, `memoryModeLocked`) when the live
    // `Session` in `SessionStore` is verified to belong to THIS exact `rec.groupId` (never an ordinary chat!).
    const liveSession =
      rawLiveSession && verifiedGroupSessionObjects.get(rawLiveSession) === rec.groupId
        ? rawLiveSession
        : undefined
    const cachedMetrics = liveSession ? getCachedRoomMessageMetrics(rec, liveSession) : undefined
    const memoryModeLocked =
      rec.hasTurnStarted ||
      rec.speakerAttributions.size > 0 ||
      Boolean(cachedMetrics?.hasTurnStartedInLog)
    const contextUsage = liveSession
      ? computeRoomContextUsage(rec, members, liveSession, cachedMetrics)
      : undefined
    return {
      sessionId: rec.sessionId,
      groupId: rec.groupId,
      title: rec.title,
      ...(rec.topic ? { topic: rec.topic } : {}),
      state: rec.state,
      memberAgentIds: [...rec.memberAgentIds],
      members,
      maxRelayHops: rec.maxRelayHops,
      routingMode: rec.routingMode,
      presetId: 'apsis-chat',
      memoryMode,
      memoryModeLocked,
      hideHumanIdentity: rec.hideHumanIdentity,
      ...(rec.humanBio !== undefined ? { humanBio: rec.humanBio } : {}),
      ...(rec.userPersonaId !== undefined ? { userPersonaId: rec.userPersonaId } : {}),
      effectiveHumanDisplayName: effectiveHuman.displayName,
      ...(effectiveHuman.bio !== undefined ? { effectiveHumanBio: effectiveHuman.bio } : {}),
      ...(effectiveHuman.avatar !== undefined
        ? { effectiveHumanAvatar: effectiveHuman.avatar }
        : {}),
      resolvedUserPersonaId: effectiveHuman.resolvedUserPersonaId,
      userPersonaMissing: effectiveHuman.userPersonaMissing,
      relay: orchestrator.getRelayState(rec.sessionId),
      ...(contextUsage ? { contextUsage } : {}),
      speakerByMessageId: speakerRecord,
      speakerAttributionCount: totalCount,
      ...(truncated ? { speakersTruncated: true } : {}),
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    }
  }

  const buildSnapshot = (options?: {
    readonly fullSpeakersForSessionId?: string
  }): ApsisGroupChatSnapshot => {
    const sourceSync = syncPersistenceSourceState()
    // Only inspect live sessions that are neither known groups nor in the O(1) negative cache (`G-P2-03`),
    // AND validate any live session shadowing an unverified cached group entry (`R3-P0-01`).
    for (const session of getSessionsSvc()?.list() ?? []) {
      const sid = normalizeSessionId(session)
      if (creatingSessionIds.has(sid)) continue
      if (groupsBySessionId.has(sid)) {
        const cached = groupsBySessionId.get(sid)
        const verifiedId = verifiedGroupSessionObjects.get(session)
        if (!cached || verifiedId === undefined || verifiedId !== cached.groupId) {
          hydrateGroupFromSession(session)
        }
      } else if (!nonGroupSessionIds.has(sid)) {
        hydrateGroupFromSession(session)
      }
    }
    const targetFullSid = options?.fullSpeakersForSessionId?.trim().replace(/^s_/, '')
    const groups = [...groupsBySessionId.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(rec =>
        toGroupView(rec, {
          includeAllSpeakers: targetFullSid !== undefined && rec.sessionId === targetFullSid,
        }),
      )

    const indexReady = sourceSync.visibleIndexReady
    const persistenceConnected = sourceSync.persistenceConnected

    return {
      revision,
      defaultRoutingMode: getDefaultRoutingMode(),
      defaultMaxRelayHops: getDefaultMaxRelayHops(),
      humanDisplayName: getHumanDisplayName(),
      interruptActiveStreamOnUserMessage: getInterruptActiveStream(),
      enablePerTurnMemoryRecall: getEnablePerTurnRecall(),
      sharePublicFactsInGroup: getSharePublicFacts(),
      memoryConnected: Boolean(getMemorySvc() && !getMemorySvc()?.isDisposed),
      autoCompactionThresholdRatio: getCoreInfra()?.getAutoCompactionThresholdRatio?.() ?? 0.3,
      indexReady,
      persistenceConnected,
      groups,
      lastError,
    }
  }

  const getGroupSpeakers = (
    sessionOrId: Session | string,
    options?: GetGroupSpeakersOptions,
  ): Readonly<Record<string, GroupSpeakerAttributionView>> => {
    const rec = ensureGroupRecord(sessionOrId)
    if (!rec) {
      throw new GroupChatError(
        `Group chat session "${normalizeSessionId(sessionOrId)}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    const messageIdSet =
      options?.messageIds !== undefined ? new Set(options.messageIds.map(String)) : null
    const sinceTurn =
      options?.sinceTurn !== undefined && Number.isFinite(options.sinceTurn)
        ? options.sinceTurn
        : null

    const out: Record<string, GroupSpeakerAttributionView> = {}
    for (const [mid, attr] of rec.speakerAttributions) {
      if (messageIdSet && !messageIdSet.has(mid)) continue
      if (sinceTurn !== null && attr.turn < sinceTurn) continue
      out[mid] = enrichSpeakerAttribution(attr)
    }
    return out
  }

  const modelCacheKey = (route: { readonly provider: string; readonly model: string }): string =>
    `${route.provider}\0${route.model}`

  const resolveFallbackModelForGroup = (
    memberAgentIds: readonly string[],
  ): { readonly provider: string; readonly model: string } | undefined => {
    const members = resolveRosterMembers(memberAgentIds)
    let firstRoute: { readonly provider: string; readonly model: string } | undefined
    for (const member of members) {
      if (member.primaryModel?.provider && member.primaryModel?.model) {
        if (!firstRoute) {
          firstRoute = member.primaryModel
        }
        if (modelVisionSupportCache.get(modelCacheKey(member.primaryModel)) === true) {
          return member.primaryModel
        }
      }
    }
    if (firstRoute) {
      return firstRoute
    }
    const defSvc = getDefaultModelSvc()
    if (defSvc) {
      try {
        const sel = defSvc.currentSelection()
        if (sel.provider && sel.model) {
          return { provider: sel.provider, model: sel.model }
        }
      } catch {
        // Ignore unset default model
      }
    }
    const coreRoute = getCoreInfra()?.resolveModelSlot('organizer')
    if (coreRoute) {
      return { provider: coreRoute.provider, model: coreRoute.model }
    }
    return undefined
  }

  const waitForVisionProbe = async (sid: string, signal?: AbortSignal): Promise<void> => {
    const pending = pendingVisionProbes.get(sid)
    if (!pending) return
    try {
      await waitWithAbort(pending, signal)
    } catch (err) {
      if (signal?.aborted) throw err
    }
  }

  /**
   * Probe member models for image input modality so mixed-roster groups admit image prompts
   * consistently across creation, roster edits, cold restart, and in-flight capability queries
   * while each individual speaker still projects inputs through its own modality limits
   * (`P3R3-P2-03`, `P3R4-P2-03`).
   */
  const probeGroupVisionModels = (
    rec: InternalGroupRecord,
    liveAgent?: Agent,
    signal?: AbortSignal,
  ): Promise<void> => {
    const sid = rec.sessionId
    if (signal?.aborted) {
      return Promise.resolve()
    }
    const nextRev = (visionProbeRevision.get(sid) ?? 0) + 1
    visionProbeRevision.set(sid, nextRev)

    const llm = (
      ctx as unknown as {
        get(k: 'llm'):
          | (LlmRuntime & {
              resolveModelInfo?: (
                provider: string,
                model: string,
                signal?: AbortSignal,
              ) => Promise<{
                readonly inputModalities?: readonly string[]
                readonly context?: { readonly contextWindow?: number }
              }>
            })
          | undefined
      }
    ).get('llm')

    const members = resolveRosterMembers(rec.memberAgentIds)
    const routes: Array<{ readonly provider: string; readonly model: string }> = []
    const routeKeys = new Set<string>()
    let hasMemberWithoutPrimaryModel = false
    for (const m of members) {
      if (m.primaryModel?.provider && m.primaryModel?.model) {
        const key = modelCacheKey(m.primaryModel)
        if (!routeKeys.has(key)) {
          routeKeys.add(key)
          routes.push(m.primaryModel)
        }
      } else {
        hasMemberWithoutPrimaryModel = true
      }
    }
    if (hasMemberWithoutPrimaryModel) {
      const globalFallback = resolveGlobalFallbackModelRoute()
      if (globalFallback) {
        const key = modelCacheKey(globalFallback)
        if (!routeKeys.has(key)) {
          routeKeys.add(key)
          routes.push(globalFallback)
        }
      }
    }

    const owned = ownedGroupAgents.get(sid)
    const externalAgent = owned ? undefined : (liveAgent ?? lookupLiveAgent(sid))

    if (!llm || typeof llm.resolveModelInfo !== 'function' || routes.length === 0) {
      const fallback = resolveFallbackModelForGroup(rec.memberAgentIds) ?? null
      if (owned) {
        owned.agent.syncDefaultVisionModel(fallback)
      }
      pendingVisionProbes.delete(sid)
      return Promise.resolve()
    }

    const applyResults = (
      results: readonly {
        readonly route: { readonly provider: string; readonly model: string }
        readonly supportsImage: boolean
      }[],
    ): void => {
      if (disposed || signal?.aborted) return
      if (visionProbeRevision.get(sid) !== nextRev) return
      const vision = results.find(r => r.supportsImage)
      const effectiveRoute =
        vision?.route ?? results[0]?.route ?? resolveFallbackModelForGroup(rec.memberAgentIds) ?? null

      const currentOwned = ownedGroupAgents.get(sid)
      if (currentOwned) {
        currentOwned.agent.syncDefaultVisionModel(effectiveRoute)
        return
      }
      const targetAgent = liveAgent ?? lookupLiveAgent(sid)
      if (!targetAgent) return
      const cur = targetAgent.model.current()
      const curKey = cur ? modelCacheKey(cur) : null
      const curSupportsImage = curKey !== null ? modelVisionSupportCache.get(curKey) : undefined
      if (vision) {
        if (!cur || curSupportsImage !== true) {
          try {
            targetAgent.model.select(vision.route)
          } catch {
            // Best-effort durable sync
          }
        }
      } else if (effectiveRoute) {
        if (!cur || (curSupportsImage === true && !routeKeys.has(curKey!))) {
          try {
            targetAgent.model.select(effectiveRoute)
          } catch {
            // Best-effort downgrade after removing the last vision member
          }
        }
      }
    }

    const extraCurRoute = externalAgent?.model.current()
    const extraCurNeedsLookup =
      extraCurRoute !== undefined &&
      (!modelVisionSupportCache.has(modelCacheKey(extraCurRoute)) ||
        !modelContextWindowCache.has(modelCacheKey(extraCurRoute)))
    const allRoutesCached =
      routes.every(
        r =>
          modelVisionSupportCache.has(modelCacheKey(r)) &&
          modelContextWindowCache.has(modelCacheKey(r)),
      ) && !extraCurNeedsLookup

    if (allRoutesCached) {
      const cachedResults = routes.map(route => ({
        route,
        supportsImage: modelVisionSupportCache.get(modelCacheKey(route)) === true,
      }))
      applyResults(cachedResults)
      pendingVisionProbes.delete(sid)
      return Promise.resolve()
    }

    // Hold fallback model exposure during async resolution so the first image prompt does not
    // get prematurely rejected by an unconfirmed text-only first member (`P3R4-P2-03`).
    if (owned) {
      const curOwnedModel = owned.agent.model.current()
      if (curOwnedModel && !routeKeys.has(modelCacheKey(curOwnedModel))) {
        owned.agent.syncDefaultVisionModel(null)
      }
      owned.agent.setModelProbePending(true)
    }

    let discoveredContextWindow = false
    const lookupOne = async (route: { readonly provider: string; readonly model: string }) => {
      if (signal?.aborted) {
        throw toAbortError(signal.reason, 'Vision model probe aborted')
      }
      const key = modelCacheKey(route)
      const cached = modelVisionSupportCache.get(key)
      if (cached !== undefined && modelContextWindowCache.has(key)) {
        return { route, supportsImage: cached }
      }
      const routeRev = (modelInfoCacheRevision.get(key) ?? 0) + 1
      modelInfoCacheRevision.set(key, routeRev)
      try {
        const info = await waitWithAbort(
          llm.resolveModelInfo!(route.provider, route.model, signal),
          signal,
        )
        if (signal?.aborted) {
          throw toAbortError(signal.reason, 'Vision model probe aborted')
        }
        const supportsImage =
          info.inputModalities !== undefined && info.inputModalities.includes('image')
        // Guard cache writes against both superseded room probes and fresher per-route updates
        if (
          !disposed &&
          visionProbeRevision.get(sid) === nextRev &&
          modelInfoCacheRevision.get(key) === routeRev
        ) {
          failedModelProbeRoutes.delete(key)
          modelVisionSupportCache.set(key, supportsImage)
          const rawCw = info.context?.contextWindow
          const nextCw =
            typeof rawCw === 'number' && Number.isFinite(rawCw) && rawCw > 0
              ? Math.floor(rawCw)
              : null
          const prevCw = modelContextWindowCache.get(key)
          modelContextWindowCache.set(key, nextCw)
          if (nextCw !== null && prevCw !== nextCw) {
            discoveredContextWindow = true
          }
        }
        return { route, supportsImage }
      } catch (err) {
        if (signal?.aborted || isAbortLikeError(err)) {
          throw err
        }
        if (
          !disposed &&
          visionProbeRevision.get(sid) === nextRev &&
          modelInfoCacheRevision.get(key) === routeRev
        ) {
          failedModelProbeRoutes.add(key)
        }
        return { route, supportsImage: false }
      }
    }

    let probePromise!: Promise<void>
    probePromise = (async () => {
      try {
        const [results] = await waitWithAbort(
          Promise.all([
            Promise.all(routes.map(lookupOne)),
            extraCurNeedsLookup && extraCurRoute ? lookupOne(extraCurRoute) : Promise.resolve(null),
          ]),
          signal,
        )
        if (!signal?.aborted) {
          applyResults(results)
          if (discoveredContextWindow && !disposed && visionProbeRevision.get(sid) === nextRev) {
            emitChange()
          }
        }
      } catch {
        // Best-effort or aborted probe; fallback still applies on next resolution
      } finally {
        if (pendingVisionProbes.get(sid) === probePromise) {
          pendingVisionProbes.delete(sid)
        }
        if (visionProbeRevision.get(sid) === nextRev) {
          ownedGroupAgents.get(sid)?.agent.setModelProbePending(false)
        }
      }
    })()

    pendingVisionProbes.set(sid, probePromise)
    return probePromise
  }

  const registerOwnedGroupAgent = (
    session: Session,
    rec: InternalGroupRecord,
  ): GroupSessionAgent | undefined => {
    const agents = getAgentsSvc()
    if (!agents) return undefined
    const sid = rec.sessionId
    // P1-04: Never register an owned `GroupSessionAgent` for a detached/dead `Session`.
    if (lookupLiveSession(session) !== session) return undefined
    if (ownedGroupAgents.has(sid) || agents.get(session.id)) return undefined

    const ownerCtx = getAgentOwnerCtx()
    let groupAgent!: GroupSessionAgent
    let detachAgent: (() => void) | undefined
    let unfollowScope: (() => Promise<void> | void) | undefined
    let teardownPromise: Promise<void> | null = null

    const teardownOwnedAgent = (options?: { readonly skipDrain?: boolean }): Promise<void> => {
      if (teardownPromise) return teardownPromise
      teardownPromise = (async () => {
        tearingDownOwnedAgents.add(groupAgent)
        groupAgent.prepareShutdown()
        orchestrator.interruptRelay(sid, {
          abortActiveStream: true,
          cancelPendingQueue: true,
        })
        if (!options?.skipDrain) {
          await waitBoundedDrain(
            [groupAgent.whenIdle(), orchestrator.waitSessionIdle(sid)],
            getShutdownDrainTimeoutMs(),
          )
        }
        groupAgent.dispose()
        // R2-P2-02: Never bypass `announceSettled` on drain timeout; defer actual scope disposal
        // until the in-flight `agent/created` listener finishes cleanly.
        await groupAgent.disposeScopeSafe()
        const entry = ownedGroupAgents.get(sid)
        if (entry && entry.agent === groupAgent) {
          ownedGroupAgents.delete(sid)
        }
        const detachFn = detachAgent
        detachAgent = undefined
        detachFn?.()
      })()
      return teardownPromise
    }

    const disposeScopeGuarded = async (): Promise<void> => {
      if (groupAgent.isAnnouncementInFlight()) {
        // R3-P2-02: Preserve bounded teardown on BOTH `delete_group` and plugin/root Context
        // unmount while deferring actual scope disposal strictly until `announceSettled` resolves.
        void groupAgent.waitAnnounceSettled().finally(async () => {
          await groupAgent.disposeScope()
        })
        return
      }
      await groupAgent.disposeScope()
    }

    const disposeOwnedAgent = async (options?: { readonly skipDrain?: boolean }): Promise<void> => {
      try {
        await teardownOwnedAgent(options)
      } finally {
        const unfollow = unfollowScope
        unfollowScope = undefined
        if (groupAgent.isAnnouncementInFlight()) {
          // R2-P2-02: Preserve bounded teardown return while deferring `scope.rawDispose`
          // strictly until `announceSettled` resolves so slow listeners never hit inactive context.
          void groupAgent.waitAnnounceSettled().finally(async () => {
            await groupAgent.disposeScope()
            await Promise.resolve(unfollow?.()).catch(() => {})
          })
        } else {
          await Promise.resolve(unfollow?.()).catch(() => {})
        }
      }
    }

    groupAgent = new GroupSessionAgent(ownerCtx, session, {
      beforeTurnStart: async signal => {
        await waitForVisionProbe(sid, signal)
      },
      executeClaimedTurn: async ({ signal, claimBatch }) => {
        const currentRec = groupsBySessionId.get(sid) ?? rec
        return await orchestrator.runOwnedTurnExclusive(
          buildRunContextForRecord(session, currentRec),
          {
            liveAgent: groupAgent,
            signal,
            onTurnOpened: claimBatch,
          },
        )
      },
      onNewHumanInputWhileRunning: () => {
        orchestrator.interruptRelay(sid, {
          abortActiveStream: getInterruptActiveStream(),
          cancelPendingQueue: false,
        })
      },
      cancelRelay: options => {
        orchestrator.interruptRelay(sid, options)
      },
      onTurnSettled: () => {
        if (!disposed) {
          void flushSessionSafe(session)
        }
      },
      resolveFallbackModel: () => {
        const currentRec = groupsBySessionId.get(sid) ?? rec
        return resolveFallbackModelForGroup(currentRec.memberAgentIds)
      },
      onError: (where, err) => {
        reportError(where, err)
      },
      onInitSucceeded: () => {
        failedInitGroupErrors.delete(sid)
      },
      onInitFailed: err => {
        if (!disposed && !isDeletingInActiveSource(sid) && !isAbortLikeError(err)) {
          failedInitGroupErrors.set(sid, err)
          logger.warn(`Failed to announce group agent "${sid}": ${formatErrorMessage(err)}`)
        }
        tearingDownOwnedAgents.add(groupAgent)
        groupAgent.dispose()
        const entry = ownedGroupAgents.get(sid)
        if (entry && entry.agent === groupAgent) {
          ownedGroupAgents.delete(sid)
        }
        const detachFn = detachAgent
        detachAgent = undefined
        detachFn?.()
        void disposeOwnedAgent().catch(() => {})
      },
    })

    // A-P2-01 & R3-P2-02: Unlink `scope.rawDispose` from `ownerCtx.fiber._disposables` and
    // replace it with an `announceSettled`-guarded LIFO composite effect so BOTH `delete_group`
    // AND plugin/root Context unmount drain active turns before unwinding the scope fiber AND
    // never dispose the scope under a still-running `agent/created` listener on timeout.
    const detachedRawScope = detachRawScopeDisposer(ownerCtx, groupAgent.scope.rawDispose)
    if (isContextFiberActive(ownerCtx)) {
      unfollowScope = ownerCtx.effect(function* () {
        if (detachedRawScope) {
          yield () => disposeScopeGuarded()
        } else {
          yield groupAgent.scope.rawDispose
        }
        yield () => teardownOwnedAgent()
      }, `apsisGroupChat.agentScope(${sid})`)
    }

    detachAgent = agents.enter(groupAgent)
    ownedGroupAgents.set(sid, {
      agent: groupAgent,
      detach: () => {
        const fn = detachAgent
        detachAgent = undefined
        fn?.()
      },
      dispose: disposeOwnedAgent,
    })
    const announcePromise = agents.announce(groupAgent, 'startup', groupAgent.initAbort.signal)
    groupAgent.attachReadyGate(announcePromise)
    return groupAgent
  }

  const registerOwnedRoomCompositeLifecycle = (
    sid: string,
    getDetachSession: () => (() => void) | undefined,
    clearDetachSession: () => void,
    getFallbackOwnedAgent: () => GroupSessionAgent | undefined,
    lifecycleMeta?: { readonly sourceGen: number; readonly session?: Session },
  ): ((options?: { readonly skipFlush?: boolean }) => Promise<void>) => {
    const ownerCtx = getRoomOwnerCtx()
    const lifecycleSourceGen = lifecycleMeta?.sourceGen ?? syncPersistenceSourceState().generation
    const lifecycleSession = lifecycleMeta?.session
    let skipTeardownFlush = false
    const matchesLifecycleOwnership = (entry: {
      readonly sourceGen: number
      readonly session?: Session
    }): boolean => {
      if (entry.sourceGen !== lifecycleSourceGen) return false
      if (lifecycleSession !== undefined && entry.session !== undefined) {
        return entry.session === lifecycleSession
      }
      return true
    }
    let lifecycleEntry!: RoomLifecycleDisposerEntry
    // Single ordered LIFO teardown (`dsh-session` composite lifecycle contract / `P3R3-P1-02`, `A-P2-01`, `R5-P0-01`):
    // 1. Abort active init/turn & wait for `whenIdle()` + `turn/end (aborted)` while session & writer stay live
    // 2. Dispose & detach GroupSessionAgent and its scope
    // 3. Flush live buffered events via `sessions.flush(session)` (unless rolling back a failed create/open, `P1-05`)
    //    and close owned `SessionData` write lock
    // 4. Detach session from SessionStore last (after write lock is cleanly drained & released)
    const disposeEffect = ownerCtx.effect(function* () {
      yield () => {
        if (roomLifecycleDisposers.get(sid) === lifecycleEntry) {
          roomLifecycleDisposers.delete(sid)
          const unregMem = memorySessionDisposers.get(sid)
          if (unregMem) {
            memorySessionDisposers.delete(sid)
            try {
              unregMem()
            } catch {
              // Ignore memory disposer unlink errors
            }
          }
        }
        const detach = getDetachSession()
        clearDetachSession()
        detach?.()
      }
      yield async () => {
        const dataEntry = ownedSessionData.get(sid)
        if (dataEntry && matchesLifecycleOwnership(dataEntry)) {
          ownedSessionData.delete(sid)
          try {
            if (
              !skipTeardownFlush &&
              lifecycleSession &&
              lookupLiveSession(lifecycleSession) === lifecycleSession
            ) {
              await flushSessionSafe(lifecycleSession)
            }
          } catch {
            // Ignore live flush errors on teardown; `data.close()` also drains buffered events
          } finally {
            await dataEntry.data.close().catch(() => {})
          }
        }
      }
      yield async () => {
        const ownedEntry = ownedGroupAgents.get(sid)
        if (
          ownedEntry &&
          (lifecycleSession === undefined || ownedEntry.agent.session === lifecycleSession)
        ) {
          await ownedEntry.dispose({ skipDrain: true }).catch(() => {})
        } else {
          const fallbackAgent = getFallbackOwnedAgent()
          if (fallbackAgent) {
            tearingDownOwnedAgents.add(fallbackAgent)
            fallbackAgent.prepareShutdown()
            fallbackAgent.dispose()
            await fallbackAgent.disposeScopeSafe()
          }
        }
      }
      yield async () => {
        const ownedEntry = ownedGroupAgents.get(sid)
        const activeAgent =
          (ownedEntry &&
          (lifecycleSession === undefined || ownedEntry.agent.session === lifecycleSession)
            ? ownedEntry.agent
            : undefined) ?? getFallbackOwnedAgent()
        activeAgent?.prepareShutdown()
        if (
          lifecycleSession === undefined ||
          lookupLiveSession(sid) === undefined ||
          lookupLiveSession(sid) === lifecycleSession
        ) {
          orchestrator.interruptRelay(sid, {
            abortActiveStream: true,
            cancelPendingQueue: true,
          })
        }
        const drainTimeoutMs = getShutdownDrainTimeoutMs()
        let timer: ReturnType<typeof setTimeout> | undefined
        let timedOut = false
        const drain = Promise.allSettled([
          activeAgent ? activeAgent.whenIdle() : Promise.resolve(),
          orchestrator.waitSessionIdle(sid),
        ]).then(() => undefined)
        const timeout = new Promise<void>(resolveTimeout => {
          timer = setTimeout(() => {
            timedOut = true
            resolveTimeout()
          }, drainTimeoutMs)
          if (typeof timer === 'object' && typeof timer.unref === 'function') {
            timer.unref()
          }
        })
        try {
          await Promise.race([drain, timeout])
          if (timedOut) {
            logger.warn(
              `Group chat room "${sid}" exceeded ${String(drainTimeoutMs)}ms shutdown drain budget; open turn will be finalized by DSH recovery on next open.`,
            )
          }
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer)
          }
        }
      }
    }, `apsisGroupChat.room(${sid})`)

    const disposeRoom = async (options?: { readonly skipFlush?: boolean }): Promise<void> => {
      if (options?.skipFlush) {
        skipTeardownFlush = true
      }
      await disposeEffect()
    }
    lifecycleEntry = {
      dispose: disposeRoom,
      sourceGen: lifecycleSourceGen,
      ...(lifecycleSession ? { session: lifecycleSession } : {}),
    }
    roomLifecycleDisposers.set(sid, lifecycleEntry)
    const memorySvc = getMemorySvc()
    if (memorySvc && !memorySvc.isDisposed && typeof memorySvc.registerSessionDisposer === 'function') {
      try {
        const unreg = memorySvc.registerSessionDisposer(sid, () => disposeRoom())
        memorySessionDisposers.set(sid, unreg)
      } catch {
        // Optional memory disposer registration
      }
    }
    return disposeRoom
  }

  const createGroupSession = async (
    input: CreateGroupSessionInput,
  ): Promise<GroupSessionView> => {
    if (disposed || !isContextFiberActive(ctx)) {
      throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
    }
    if (!input || typeof input !== 'object') {
      throw new GroupChatError(
        'Invalid createGroupSession input: expected an object.',
        'APSIS_GROUP_BAD_REQUEST',
        400,
      )
    }
    const members = validateMemberAgentIds(input.memberAgentIds)
    const routingMode = input.routingMode ?? getDefaultRoutingMode()
    if (typeof routingMode !== 'string' || !VALID_ROUTING_MODES.has(routingMode)) {
      throw new GroupChatError(
        `Invalid routingMode "${String(routingMode)}". Expected mention_and_judge | mention_only | round_robin.`,
        'APSIS_GROUP_BAD_REQUEST',
        400,
      )
    }
    const maxRelayHops =
      input.maxRelayHops === undefined
        ? getDefaultMaxRelayHops()
        : assertValidMaxRelayHops(input.maxRelayHops)
    const rawTitle = assertOptionalString(input.title, 'title')
    const topic = input.topic === undefined ? '' : assertValidTopic(input.topic)
    const memoryMode = assertOptionalMemoryMode(input.memoryMode) ?? 'readonly'
    const hideHumanIdentity =
      assertOptionalBoolean(input.hideHumanIdentity, 'hideHumanIdentity') ?? false
    const rawHumanBio = assertOptionalNullableString(input.humanBio, 'humanBio')
    const humanBio = typeof rawHumanBio === 'string' ? rawHumanBio.trim() || undefined : undefined
    const rawUserPersonaId = assertOptionalNullableString(input.userPersonaId, 'userPersonaId')
    const userPersonaId =
      typeof rawUserPersonaId === 'string' ? rawUserPersonaId.trim() || undefined : undefined
    const rawCwd = assertOptionalString(input.cwd, 'cwd')
    // P3R2-P1-01: Always populate an absolute `cwd` in `session.header` so native
    // `sessionController.resumeObserved` and persistence backends never reject default rooms.
    const resolvedCwd = resolve(rawCwd?.trim() || process.cwd())

    const sessionData = getSessionDataSvc()
    if (!sessionData) {
      throw new GroupChatError(
        'Cannot create group chat session: session data service is unavailable.',
        'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
        503,
      )
    }
    const createSessionDataIdentity = unwrapServiceIdentity(sessionData)
    if (!isSessionDataInstanceLive(createSessionDataIdentity)) {
      throw new GroupChatError(
        'Cannot create group chat session: session data service is unavailable.',
        'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
        503,
      )
    }
    const createSourceSync = syncPersistenceSourceState()
    if (createSourceSync.changed) {
      emitChange()
    }
    const createSource = createSourceSync.source
    const createSourceGen = createSourceSync.generation
    const createPersistence = getSessionPersistenceSvc()
    const hasDurablePersistence = createPersistence !== undefined

    const groupId = `grp_${randomUUID().slice(0, 8)}`
    const createdAt = new Date().toISOString()
    const memberNames = resolveRosterMembers(members).map(m => m.displayName)
    const title = rawTitle?.trim() || `${memberNames.join(' & ')}`

    // v1 Discipline: Group sessions strictly mark `agentPreset: 'apsis-chat'`
    // and NEVER set `header.origin = 'group-chat'` (DSH `validateSessionHeader` only admits `'subagent'`).
    const sessionsStore = getSessionsSvc() as
      | (SessionStore & {
          prepare: SessionStore['prepare']
          enter: SessionStore['enter']
          announce: SessionStore['announce']
          flush?: (s: Session) => Promise<boolean>
        })
      | undefined
    if (!sessionsStore) {
      throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
    }

    const sessionId = brandString<SessionId>(randomUUID())
    const sid = normalizeSessionId(sessionId)
    const createDeleteGen = getDeleteGeneration(sid)
    let acquiredData: SessionData | undefined
    let createdPersistentData = false
    let creationCommitted = false
    let session: Session | undefined
    let detachSession: (() => void) | undefined
    let disposeLifecycle: ((options?: { readonly skipFlush?: boolean }) => Promise<void>) | undefined
    let ownedAgent: GroupSessionAgent | undefined
    let rec: InternalGroupRecord | undefined

    // P1-04: Shield the newly minted SID from concurrent external deletion or premature
    // `session/event` publication until durability flush & ownership checks pass.
    creatingSessionIds.add(sid)

    const assertCreateStateStable = (phase: 'pre-enter' | 'post-enter'): void => {
      const currentOwnerCtx = getRoomOwnerCtx()
      if (disposed || !isContextFiberActive(ctx) || !isContextFiberActive(currentOwnerCtx)) {
        throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
      }
      if (
        persistenceSourceGeneration !== createSourceGen ||
        getPersistedIndexSource() !== createSource
      ) {
        throw new GroupChatError(
          `Cannot create group chat session "${sid}": session persistence source changed during creation.`,
          'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
          503,
        )
      }
      if (!isSessionDataInstanceLive(createSessionDataIdentity)) {
        throw new GroupChatError(
          `Cannot create group chat session "${sid}": session data service reloaded during creation.`,
          'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
          503,
        )
      }
      if (
        isDeletingInActiveSource(sid, createSourceGen) ||
        getDeleteGeneration(sid) !== createDeleteGen
      ) {
        throw new GroupChatError(
          `Cannot create group chat session "${sid}": session was deleted during creation.`,
          'APSIS_GROUP_NOT_FOUND',
          404,
        )
      }
      if (phase === 'post-enter') {
        const ownedDataEntry = ownedSessionData.get(sid)
        const lifecycleEntry = roomLifecycleDisposers.get(sid)
        if (
          !session ||
          lookupLiveSession(session) !== session ||
          !ownedDataEntry ||
          ownedDataEntry.session !== session ||
          ownedDataEntry.sourceGen !== createSourceGen ||
          !lifecycleEntry ||
          lifecycleEntry.session !== session ||
          lifecycleEntry.sourceGen !== createSourceGen ||
          lookupLiveAgent(sid) !== undefined ||
          ownedGroupAgents.has(sid)
        ) {
          throw new GroupChatError(
            `Cannot create group chat session "${sid}": session lifecycle was detached or superseded during creation.`,
            'APSIS_GROUP_NOT_FOUND',
            404,
          )
        }
      }
    }

    const cleanupUncommittedPersistedArtifact = async (): Promise<void> => {
      if (!createdPersistentData || !createPersistence) return
      const liveSessions = getSessionsSvc()
      if ((liveSessions !== undefined && lookupLiveSession(sid) !== undefined) || ownedSessionData.has(sid)) {
        return
      }
      try {
        if (typeof createPersistence.delete === 'function') {
          await createPersistence.delete(sessionId).catch(() => {})
        } else if (typeof createPersistence.stat === 'function') {
          const snap = await createPersistence.stat(sessionId).catch(() => undefined)
          const locPath = snap?.location?.path
          if (locPath && existsSync(locPath)) {
            const absLoc = resolve(locPath)
            const parentDir = dirname(absLoc)
            const parentName = basename(parentDir)
            const targetToRemove = matchesDedicatedSessionDirName(parentName, sid)
              ? parentDir
              : absLoc
            rmSync(targetToRemove, {
              recursive: targetToRemove === parentDir,
              force: true,
              maxRetries: 3,
              retryDelay: 60,
            })
          }
        }
      } catch {
        // Best-effort cleanup of uncommitted creation artifact
      }
      persistedScannedRevisions.delete(sid)
      primaryVerifiedNonGroupRevisions.delete(sid)
    }

    try {
      try {
        acquiredData = await sessionData.create(sessionId, {
          agentPreset: 'apsis-chat',
          cwd: resolvedCwd,
        })
        createdPersistentData = hasDurablePersistence
      } catch (createErr) {
        reportError('group-chat:persistence-create', createErr)
        if (isSessionDataServiceUnavailableError(createErr)) {
          throw new GroupChatError(
            'Cannot create group chat session: session data service is unavailable.',
            'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
            503,
          )
        }
        throw createErr
      }

      assertCreateStateStable('pre-enter')

      session = sessionsStore.prepare(acquiredData, { mode: 'create' })
      // Flush any constructor-buffered prefix BEFORE entering the store so live `session/event`
      // routing takes over cleanly at the exact post-prefix cursor.
      await acquiredData.flush()

      assertCreateStateStable('pre-enter')

      ownedSessionData.set(sid, {
        data: acquiredData,
        sourceGen: createSourceGen,
        session,
      })
      disposeLifecycle = registerOwnedRoomCompositeLifecycle(
        sid,
        () => detachSession,
        () => {
          detachSession = undefined
        },
        () => ownedAgent,
        { sourceGen: createSourceGen, session },
      )
      if (
        disposed ||
        !roomLifecycleDisposers.has(sid) ||
        !isContextFiberActive(getRoomOwnerCtx())
      ) {
        throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
      }

      detachSession = sessionsStore.enter(session)
      sessionsStore.announce(session)
      acquiredData = undefined // Ownership transferred to `ownedSessionData` + composite lifecycle

      const envelope: GroupSessionEnvelope = {
        groupId,
        title,
        ...(topic ? { topic } : {}),
        memberAgentIds: members,
        maxRelayHops,
        routingMode,
        memoryMode,
        ...(hideHumanIdentity ? { hideHumanIdentity: true } : {}),
        ...(humanBio ? { humanBio } : {}),
        ...(userPersonaId ? { userPersonaId } : {}),
        createdAt,
      }
      appendPluginRecord(session, 'plugin:apsis-group-chat/session', envelope)
      appendSessionTitleSafe(session, title)

      const memorySvc = getMemorySvc()
      if (memorySvc && !memorySvc.isDisposed && typeof memorySvc.setSessionMode === 'function') {
        try {
          memorySvc.setSessionMode(session, memoryMode)
        } catch (err) {
          reportError('group-chat:set-memory-mode', err)
        }
      }

      rec = {
        sessionId: sid,
        groupId,
        state: 'loaded',
        persisted: false,
        title,
        topic,
        memberAgentIds: [...members],
        maxRelayHops,
        routingMode,
        memoryMode,
        hasTurnStarted: false,
        hideHumanIdentity,
        ...(humanBio ? { humanBio } : {}),
        ...(userPersonaId ? { userPersonaId } : {}),
        createdAt,
        updatedAt: createdAt,
        speakerAttributions: new Map(),
        recentSpeakerIds: [],
        speakerByMessageId: new Map(),
        failedSpeakerCount: 0,
        humanSpeakerByMessageId: new Map(),
      }

      // Durably flush the initial group envelope, title, and memory mode records when persistence
      // is mounted so every resolved `createGroupSession()` room is immediately durable on disk.
      // Note: DSH 0.3.0 `SessionProjectionCache` triggers an empty synchronous `sessions.flush()`
      // inside `sessionsStore.announce(session)`, leaving `JsonlSessionHandle.draining` set to an
      // already-resolved empty promise until its `.finally()` microtask clears it. Running a second
      // `sessionsStore.flush(session)` across the `await` boundary guarantees that any records
      // appended in the same turn are drained to durable storage before `createGroupSession` resolves.
      if (hasDurablePersistence && typeof sessionsStore.flush === 'function') {
        try {
          await sessionsStore.flush(session)
          assertCreateStateStable('post-enter')
          await sessionsStore.flush(session)
        } catch (flushErr) {
          if (flushErr instanceof GroupChatError) throw flushErr
          assertCreateStateStable('post-enter')
          reportError('group-chat:persistence-create', flushErr)
          throw flushErr
        }
        assertCreateStateStable('post-enter')
        rec.persisted = true
        rec.indexedFromPrimary = true
        rec.indexedSourceGeneration = createSourceGen
        rec.persistedVerifiedAtGeneration = createSourceGen
      } else {
        assertCreateStateStable('post-enter')
      }

      nonGroupSessionIds.delete(sid)
      verifiedNonGroupSessionObjects.delete(session)
      verifiedGroupSessionObjects.set(session, groupId)
      groupsBySessionId.set(sid, rec)
      bumpRoomRecordVersion(sid)

      ownedAgent = registerOwnedGroupAgent(session, rec)
      creationCommitted = true
      creatingSessionIds.delete(sid)
      probeGroupVisionModels(rec, ownedAgent)
      emitChange()
      return toGroupView(rec, { includeAllSpeakers: true })
    } catch (err) {
      if (acquiredData) {
        const toClose = acquiredData
        acquiredData = undefined
        await toClose.close().catch(() => {})
      }
      if (disposeLifecycle) {
        // P1-05: Creation rollback MUST NEVER invoke `flushSessionSafe()` (avoiding a second flush
        // that resurrects an uncommitted ghost room on disk).
        await disposeLifecycle({ skipFlush: true }).catch(() => {})
      } else {
        const ownedDataEntry = ownedSessionData.get(sid)
        if (ownedDataEntry && (session === undefined || ownedDataEntry.session === session)) {
          ownedSessionData.delete(sid)
          await ownedDataEntry.data.close().catch(() => {})
        }
        if (detachSession) {
          detachSession()
          detachSession = undefined
        }
      }
      if (rec && groupsBySessionId.get(sid) === rec) {
        groupsBySessionId.delete(sid)
      }
      if (session) {
        verifiedGroupSessionObjects.delete(session)
      }
      await cleanupUncommittedPersistedArtifact()
      throw err
    } finally {
      // R2-P2-01: Bump per-session generation & record version on rollback BEFORE releasing
      // `creatingSessionIds` so no concurrent cold index scan can resurrect a rolled-back room.
      if (!creationCommitted) {
        bumpDeleteGeneration(sid)
        bumpRoomRecordVersion(sid)
      }
      creatingSessionIds.delete(sid)
    }
  }

  const openGroupSession = async (sessionOrId: Session | string): Promise<GroupSessionView> => {
    if (disposed) {
      throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
    }
    const sid = normalizeSessionId(sessionOrId)
    if (!sid) {
      throw new GroupChatError(
        'Invalid "sessionId": expected a non-empty string.',
        'APSIS_GROUP_BAD_REQUEST',
        400,
      )
    }
    // R4-P0-01: Preserve exact `Session` object identity before normalizing to string SID.
    const requiredHandle = assertLiveSessionHandleMatches(sessionOrId, sid)
    const openSourceSync = syncPersistenceSourceState()
    if (openSourceSync.changed) {
      emitChange()
    }
    const openSource = openSourceSync.source
    const openSourceGen = openSourceSync.generation
    if (isDeletingInActiveSource(sid, openSourceGen)) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    const isOpenSourceStillActive = (): boolean =>
      !disposed &&
      persistenceSourceGeneration === openSourceGen &&
      getPersistedIndexSource() === openSource

    const existingPending = pendingRoomOpens.get(sid)
    if (existingPending && !requiredHandle) {
      if (existingPending.generation === openSourceGen && existingPending.source === openSource) {
        return await existingPending.promise
      }
      // R2-P0-01: Never coalesce a new-source open onto a superseded stale-source open attempt.
      if (!existingPending.abortController.signal.aborted) {
        existingPending.abortController.abort(
          toAbortError(
            { kind: 'disposed' },
            `Group chat session "${sid}" open superseded by persistence source change`,
          ),
        )
      }
    }

    // R4-A-P1-01: Refuse reopening while a retiring agent from a timed-out delete is still in DSH's registry.
    assertNoTearingDownOrStaleAgent(sid, requiredHandle?.session)

    const openAbort = new AbortController()
    let pendingEntry!: PendingRoomOpenEntry

    const activationPromise = (async (): Promise<GroupSessionView> => {
      // 1. Idempotent fast-path when already loaded in memory
      const liveExisting = requiredHandle
        ? lookupLiveSession(requiredHandle.session)
        : lookupLiveSession(sid)
      if (requiredHandle && liveExisting !== requiredHandle.session) {
        throw new GroupChatError(
          `Group chat session "${sid}" was not found.`,
          'APSIS_GROUP_NOT_FOUND',
          404,
        )
      }
      if (liveExisting) {
        assertNoTearingDownOrStaleAgent(sid, liveExisting)
        const rec = ensureGroupRecord(liveExisting)
        if (!rec || (requiredHandle && rec.groupId !== requiredHandle.rec.groupId)) {
          throw new GroupChatError(
            `Group chat session "${sid}" was not found.`,
            'APSIS_GROUP_NOT_FOUND',
            404,
          )
        }
        const liveGroupId = rec.groupId
        const fastGenBefore = getDeleteGeneration(sid)
        const assertFastOpenStillValid = (): InternalGroupRecord => {
          if (disposed || !isContextFiberActive(ctx)) {
            throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
          }
          if (
            isDeletingInActiveSource(sid, openSourceGen) ||
            getDeleteGeneration(sid) !== fastGenBefore
          ) {
            throw new GroupChatError(
              `Group chat session "${sid}" was not found.`,
              'APSIS_GROUP_NOT_FOUND',
              404,
            )
          }
          if (!isOpenSourceStillActive()) {
            throw new GroupChatError(
              `Cannot open group chat session "${sid}": session persistence source changed during open.`,
              'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
              503,
            )
          }
          const liveNow = lookupLiveSession(liveExisting)
          if (liveNow !== liveExisting) {
            throw new GroupChatError(
              `Group chat session "${sid}" was not found.`,
              'APSIS_GROUP_NOT_FOUND',
              404,
            )
          }
          const recNow = ensureGroupRecord(liveNow)
          if (!recNow || recNow.groupId !== liveGroupId) {
            throw new GroupChatError(
              `Group chat session "${sid}" was not found.`,
              'APSIS_GROUP_NOT_FOUND',
              404,
            )
          }
          return recNow
        }

        rec.state = 'loaded'
        if (!ownedGroupAgents.has(sid) && !lookupLiveAgent(sid)) {
          const registered = registerOwnedGroupAgent(liveExisting, rec)
          if (registered) {
            const onFastAbort = (): void => {
              registered.prepareShutdown()
            }
            if (openAbort.signal.aborted) {
              onFastAbort()
            } else {
              openAbort.signal.addEventListener('abort', onFastAbort, { once: true })
            }
            try {
              await registered.waitReady(openAbort.signal)
            } finally {
              openAbort.signal.removeEventListener('abort', onFastAbort)
            }
          }
        }
        // R4-P1-04: Re-verify exact live Session identity, delete gen, and source after every async step!
        const recAfterReady = assertFastOpenStillValid()
        await probeGroupVisionModels(
          recAfterReady,
          ownedGroupAgents.get(sid)?.agent ?? lookupLiveAgent(sid),
          openAbort.signal,
        ).catch(() => {})
        const recAfterProbe = assertFastOpenStillValid()
        return toGroupView(recAfterProbe, { includeAllSpeakers: true })
      }

      // 2. Cold room hydration via durable `sessionPersistence` + `ctx.sessionData`
      //    P2-01: Never promote a query-only room without durable write capability, and freeze
      //    `sessionData` instance identity so a hot-reload mid-open closes handles and returns 503.
      const persistence = getSessionPersistenceSvc()
      const sessionData = getSessionDataSvc()
      const sessionQuery = getSessionQuerySvc()
      const queryIdentityAtStart = sessionQuery ? unwrapServiceIdentity(sessionQuery) : undefined
      const queryGenAtStart = openSourceSync.queryGeneration
      const sessionsStore = getSessionsSvc() as
        | (SessionStore & {
            prepare: SessionStore['prepare']
            enter: SessionStore['enter']
            announce: SessionStore['announce']
          })
        | undefined
      if (!sessionsStore) {
        throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
      }
      let openSessionDataIdentity: unknown = undefined

      const genBefore = getDeleteGeneration(sid)
      const assertOpenStillValid = (): void => {
        if (disposed || !isContextFiberActive(ctx)) {
          throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
        }
        if (isDeletingInActiveSource(sid, openSourceGen) || getDeleteGeneration(sid) !== genBefore) {
          throw new GroupChatError(
            `Group chat session "${sid}" was not found.`,
            'APSIS_GROUP_NOT_FOUND',
            404,
          )
        }
        if (!isOpenSourceStillActive()) {
          throw new GroupChatError(
            `Cannot open group chat session "${sid}": session persistence source changed during open.`,
            'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
            503,
          )
        }
        if (
          openSessionDataIdentity !== undefined &&
          !isSessionDataInstanceLive(openSessionDataIdentity)
        ) {
          throw new GroupChatError(
            `Cannot open group chat session "${sid}": session data service reloaded during open.`,
            'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
            503,
          )
        }
      }

      let session: Session | undefined
      let detachSession: (() => void) | undefined
      let ownedAgent: GroupSessionAgent | undefined
      let disposeLifecycle:
        | ((options?: { readonly skipFlush?: boolean }) => Promise<void>)
        | undefined
      let openedData: SessionData | undefined
      let transferredData: SessionData | undefined

      const handleNotFoundOnOpen = (): never => {
        // R2-P0-01: Never let a delayed A `NotFound` delete B's newly indexed room!
        if (isOpenSourceStillActive() && !lookupLiveSession(sid)) {
          const existingRec = groupsBySessionId.get(sid)
          if (existingRec && existingRec.indexedSourceGeneration === openSourceGen) {
            groupsBySessionId.delete(sid)
            persistedScannedRevisions.delete(sid)
          }
        }
        throw new GroupChatError(
          `Group chat session "${sid}" was not found.`,
          'APSIS_GROUP_NOT_FOUND',
          404,
        )
      }

      const evictStaleIndexedOnGroupMismatch = (mismatchExpectedGroupId: string | undefined): void => {
        if (mismatchExpectedGroupId === undefined) return
        if (!isOpenSourceStillActive() || lookupLiveSession(sid)) return
        const existingRec = groupsBySessionId.get(sid)
        if (
          existingRec &&
          existingRec.state === 'indexed' &&
          existingRec.indexedSourceGeneration === openSourceGen &&
          existingRec.groupId === mismatchExpectedGroupId
        ) {
          groupsBySessionId.delete(sid)
          persistedScannedRevisions.delete(sid)
          bumpRoomRecordVersion(sid)
        }
      }

      // R2-P2-04: When an open path discovers the persisted SID is actually a `side` or `subagent`
      // child session, populate negative cache AND evict any stale cold room index + notify UI.
      const markExcludedNonGroupOnOpen = (): void => {
        if (!isOpenSourceStillActive()) return
        nonGroupSessionIds.add(sid)
        if (lookupLiveSession(sid)) return
        const existingRec = groupsBySessionId.get(sid)
        if (
          existingRec &&
          existingRec.state === 'indexed' &&
          (existingRec.indexedSourceGeneration === undefined ||
            existingRec.indexedSourceGeneration === openSourceGen)
        ) {
          groupsBySessionId.delete(sid)
          persistedScannedRevisions.delete(sid)
          bumpRoomRecordVersion(sid)
          emitChange()
        }
      }

      try {
        if (persistence && unwrapServiceIdentity(persistence) === openSource) {
          if (!sessionData) {
            throw new GroupChatError(
              `Cannot open group chat session "${sid}": session data service is unavailable.`,
              'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
              503,
            )
          }
          openSessionDataIdentity = unwrapServiceIdentity(sessionData)
          if (!isSessionDataInstanceLive(openSessionDataIdentity)) {
            throw new GroupChatError(
              `Cannot open group chat session "${sid}": session data service is unavailable.`,
              'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
              503,
            )
          }

          const cachedIndexedAtStart = groupsBySessionId.get(sid)
          let expectedGroupId: string | undefined =
            cachedIndexedAtStart &&
            cachedIndexedAtStart.state === 'indexed' &&
            cachedIndexedAtStart.indexedSourceGeneration === openSourceGen
              ? cachedIndexedAtStart.groupId
              : undefined

          // P1-04 & P1-03: Read-only preflight BEFORE taking any write lock so ordinary single chats,
          // subagents, and `side` forks reject cleanly without write-lock contention, AND lock in
          // `expectedGroupId` so a TOCTOU swap to another group B is rejected before any write!
          if (typeof persistence.open === 'function') {
            let preHandle: OptionalSessionHandle | undefined
            try {
              const rawPreOpen = persistence.open(sid as SessionId, 'read', {
                signal: openAbort.signal,
              })
              rawPreOpen.catch(() => {})
              let preAdopted = false
              try {
                preHandle = await waitWithAbort(rawPreOpen, openAbort.signal)
                preAdopted = true
              } catch (preErr) {
                if (!preAdopted) {
                  const lateClose = rawPreOpen.then(
                    lateHandle => lateHandle.close().catch(() => {}),
                    () => {},
                  )
                  pendingLateDataCloses.add(lateClose)
                  void lateClose.finally(() => {
                    pendingLateDataCloses.delete(lateClose)
                  })
                }
                if (openAbort.signal.aborted) {
                  assertOpenStillValid()
                }
                throw preErr
              }
            } catch (err) {
              if (isSessionNotFoundError(err)) {
                handleNotFoundOnOpen()
              }
              if (isSessionDataServiceUnavailableError(err)) {
                throw new GroupChatError(
                  `Cannot open group chat session "${sid}": session data service is unavailable.`,
                  'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
                  503,
                )
              }
              throw err
            }
            try {
              assertOpenStillValid()
              if (isExcludedNonGroupOrigin(preHandle.header.origin)) {
                markExcludedNonGroupOnOpen()
                throw new GroupChatError(
                  `Group chat session "${sid}" was not found.`,
                  'APSIS_GROUP_NOT_FOUND',
                  404,
                )
              }
              let preRead: Awaited<ReturnType<OptionalSessionHandle['read']>>
              try {
                preRead = await waitWithAbort(preHandle.read(0), openAbort.signal)
              } catch (readErr) {
                if (openAbort.signal.aborted) {
                  assertOpenStillValid()
                }
                throw readErr
              }
              assertOpenStillValid()
              const preVerified = buildGroupRecordFromEvents(
                sid,
                preHandle.header.createdAt,
                preRead.events,
                'loaded',
                true,
              )
              if (
                !preVerified ||
                (expectedGroupId !== undefined && preVerified.groupId !== expectedGroupId)
              ) {
                evictStaleIndexedOnGroupMismatch(expectedGroupId)
                throw new GroupChatError(
                  `Group chat session "${sid}" was not found.`,
                  'APSIS_GROUP_NOT_FOUND',
                  404,
                )
              }
              expectedGroupId = preVerified.groupId
            } finally {
              await preHandle.close().catch(() => {})
            }
          } else {
            try {
              const readData = await waitWithAbort(
                sessionData.open(sid as SessionId, { mode: 'read', signal: openAbort.signal }),
                openAbort.signal,
              )
              assertOpenStillValid()
              if (isExcludedNonGroupOrigin(readData.header.origin)) {
                markExcludedNonGroupOnOpen()
                throw new GroupChatError(
                  `Group chat session "${sid}" was not found.`,
                  'APSIS_GROUP_NOT_FOUND',
                  404,
                )
              }
              const preVerified = buildGroupRecordFromEvents(
                sid,
                readData.header.createdAt,
                readData.snapshotEvents(),
                'loaded',
                true,
              )
              if (
                !preVerified ||
                (expectedGroupId !== undefined && preVerified.groupId !== expectedGroupId)
              ) {
                evictStaleIndexedOnGroupMismatch(expectedGroupId)
                throw new GroupChatError(
                  `Group chat session "${sid}" was not found.`,
                  'APSIS_GROUP_NOT_FOUND',
                  404,
                )
              }
              expectedGroupId = preVerified.groupId
            } catch (err) {
              if (openAbort.signal.aborted) {
                assertOpenStillValid()
              }
              if (isSessionNotFoundError(err)) {
                handleNotFoundOnOpen()
              }
              if (isSessionDataServiceUnavailableError(err)) {
                throw new GroupChatError(
                  `Cannot open group chat session "${sid}": session data service is unavailable.`,
                  'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
                  503,
                )
              }
              throw err
            }
          }

          assertOpenStillValid()

          // P1-03: Acquire exclusive write ownership via `persistence.open(sid, 'write')` directly
          // when available so we verify `(origin, groupId === expectedGroupId)` UNDER the exclusive
          // write lock BEFORE any `interruptedTurnClosers` append ever touches disk!
          if (typeof persistence.open === 'function') {
            let writeHandle: OptionalSessionHandle | undefined
            try {
              const rawWriteOpen = persistence.open(sid as SessionId, 'write', {
                signal: openAbort.signal,
              })
              rawWriteOpen.catch(() => {})
              let writeAdopted = false
              try {
                writeHandle = await waitWithAbort(rawWriteOpen, openAbort.signal)
                writeAdopted = true
              } catch (openWaitErr) {
                if (!writeAdopted) {
                  const lateClose = rawWriteOpen.then(
                    lateHandle => lateHandle.close().catch(() => {}),
                    () => {},
                  )
                  pendingLateDataCloses.add(lateClose)
                  void lateClose.finally(() => {
                    pendingLateDataCloses.delete(lateClose)
                  })
                }
                if (openAbort.signal.aborted) {
                  assertOpenStillValid()
                }
                throw openWaitErr
              }
            } catch (err) {
              if (isSessionNotFoundError(err)) {
                handleNotFoundOnOpen()
              }
              if (isSessionDataServiceUnavailableError(err)) {
                throw new GroupChatError(
                  `Cannot open group chat session "${sid}": session data service is unavailable.`,
                  'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
                  503,
                )
              }
              throw err
            }

            try {
              assertOpenStillValid()
              if (isExcludedNonGroupOrigin(writeHandle.header.origin)) {
                markExcludedNonGroupOnOpen()
                throw new GroupChatError(
                  `Group chat session "${sid}" was not found.`,
                  'APSIS_GROUP_NOT_FOUND',
                  404,
                )
              }
              let writeRead: Awaited<ReturnType<OptionalSessionHandle['read']>>
              try {
                writeRead = await waitWithAbort(writeHandle.read(0), openAbort.signal)
              } catch (readErr) {
                if (openAbort.signal.aborted) {
                  assertOpenStillValid()
                }
                if (isSessionNotFoundError(readErr)) {
                  handleNotFoundOnOpen()
                }
                if (isSessionDataServiceUnavailableError(readErr)) {
                  throw new GroupChatError(
                    `Cannot open group chat session "${sid}": session data service is unavailable.`,
                    'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
                    503,
                  )
                }
                throw readErr
              }
              assertOpenStillValid()
              const verifiedGroup = buildGroupRecordFromEvents(
                sid,
                writeHandle.header.createdAt,
                writeRead.events,
                'loaded',
                true,
              )
              if (
                !verifiedGroup ||
                (expectedGroupId !== undefined && verifiedGroup.groupId !== expectedGroupId)
              ) {
                evictStaleIndexedOnGroupMismatch(expectedGroupId)
                throw new GroupChatError(
                  `Group chat session "${sid}" was not found.`,
                  'APSIS_GROUP_NOT_FOUND',
                  404,
                )
              }

              // Verified group + exact `expectedGroupId` under exclusive write lock: now prepare
              // crash-recovery closers in memory; `openedData.flush()` persists `[closers, ...markers]`
              // only AFTER `sessionsStore.prepare()` validates the complete log!
              const closers = interruptedTurnClosers(writeRead.events)
              const hasHeaderVersion =
                typeof (writeHandle.header as { readonly version?: unknown }).version === 'number'
              const seedMode: SessionSeedMode =
                writeRead.eventState ?? (hasHeaderVersion ? 'detached' : 'snapshot')
              const log = checkSessionLog(
                sid as SessionId,
                structuredClone(writeHandle.header),
                [...writeRead.events, ...closers],
                writeHandle.inheritedEventCount ?? SessionLogOffset(0),
                seedMode,
              )
              openedData = new HandleBackedSessionData(
                log,
                openSessionDataIdentity as SessionDataService,
                writeHandle,
                writeRead.events.length,
              )
              writeHandle = undefined // Ownership transferred to `openedData`
            } finally {
              if (writeHandle) {
                const toClose = writeHandle
                writeHandle = undefined
                await toClose.close().catch(() => {})
              }
            }
          } else {
            // Fallback for custom `SessionDataService` without a direct `persistence.open()` handle API.
            // R3-P2-03 & R4-P2-02: Attach late-settlement `.close()` directly so aborted opens ALWAYS
            // release their write lock with 0 handle leaks on any microtask.
            try {
              const rawOpenPromise = sessionData.open(sid as SessionId, {
                mode: 'write',
                signal: openAbort.signal,
              })
              rawOpenPromise.catch(() => {})
              let dataAdopted = false
              try {
                openedData = await waitWithAbort(rawOpenPromise, openAbort.signal)
                dataAdopted = true
              } catch (openWaitErr) {
                if (!dataAdopted) {
                  const lateClose = rawOpenPromise.then(
                    lateData => lateData.close().catch(() => {}),
                    () => {},
                  )
                  pendingLateDataCloses.add(lateClose)
                  void lateClose.finally(() => {
                    pendingLateDataCloses.delete(lateClose)
                  })
                }
                if (openAbort.signal.aborted) {
                  assertOpenStillValid()
                }
                throw openWaitErr
              }
            } catch (err) {
              if (isSessionNotFoundError(err)) {
                handleNotFoundOnOpen()
              }
              if (isSessionDataServiceUnavailableError(err)) {
                throw new GroupChatError(
                  `Cannot open group chat session "${sid}": session data service is unavailable.`,
                  'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
                  503,
                )
              }
              throw err
            }

            assertOpenStillValid()

            // Re-verify on the write-locked `SessionData` to eliminate TOCTOU; on ANY mismatch,
            // immediately `await openedData.close()` to release the write lock!
            if (isExcludedNonGroupOrigin(openedData.header.origin)) {
              markExcludedNonGroupOnOpen()
              await openedData.close().catch(() => {})
              openedData = undefined
              throw new GroupChatError(
                `Group chat session "${sid}" was not found.`,
                'APSIS_GROUP_NOT_FOUND',
                404,
              )
            }

            const verifiedGroup = buildGroupRecordFromEvents(
              sid,
              openedData.header.createdAt,
              openedData.snapshotEvents(),
              'loaded',
              true,
            )
            if (
              !verifiedGroup ||
              (expectedGroupId !== undefined && verifiedGroup.groupId !== expectedGroupId)
            ) {
              evictStaleIndexedOnGroupMismatch(expectedGroupId)
              await openedData.close().catch(() => {})
              openedData = undefined
              throw new GroupChatError(
                `Group chat session "${sid}" was not found.`,
                'APSIS_GROUP_NOT_FOUND',
                404,
              )
            }

            // Defensively append closers onto `openedData` BEFORE `prepare` for custom `SessionDataService`.
            const defensiveClosers = interruptedTurnClosers(openedData.snapshotEvents())
            if (defensiveClosers.length > 0) {
              openedData.append(defensiveClosers)
            }
          }

          const ownerCtx = getRoomOwnerCtx()
          if (!isContextFiberActive(ownerCtx)) {
            throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
          }

          session = sessionsStore.prepare(openedData, { mode: 'restore' })
          // Persist interrupted-turn closers & constructor-appended resume marker (`session/end-seed`)
          // BEFORE entering the store so live `session/event` routing continues from the exact cursor.
          await openedData.flush()
          assertOpenStillValid()
          if (!isContextFiberActive(ownerCtx)) {
            throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
          }

          // P1-05 & R5-P0-01: Register composite lifecycle bound to `(openSourceGen, session)`
          // BEFORE `enter`/`announce`, transferring `SessionData` ownership cleanly.
          ownedSessionData.set(sid, {
            data: openedData,
            sourceGen: openSourceGen,
            session,
          })
          disposeLifecycle = registerOwnedRoomCompositeLifecycle(
            sid,
            () => detachSession,
            () => {
              detachSession = undefined
            },
            () => ownedAgent,
            { sourceGen: openSourceGen, session },
          )
          if (disposed || !roomLifecycleDisposers.has(sid) || !isContextFiberActive(ownerCtx)) {
            throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
          }
          assertOpenStillValid()
          detachSession = sessionsStore.enter(session)
          sessionsStore.announce(session)
          assertOpenStillValid()
          if (!isContextFiberActive(ownerCtx)) {
            throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
          }

          transferredData = openedData
          openedData = undefined // Ownership transferred ONLY after lifecycle & session registration succeeded
        } else if (sessionQuery?.observeSession || groupsBySessionId.has(sid)) {
          // P2-01: Query-only fallback cannot persist writes — verify whether the room actually exists
          // (so unknown/subagent/side IDs still return 404), then fail closed with 503!
          const cachedRec = groupsBySessionId.get(sid)
          let existsAsGroup = Boolean(
            cachedRec && cachedRec.indexedSourceGeneration === openSourceGen,
          )
          if (!existsAsGroup && sessionQuery?.observeSession) {
            try {
              const obs = await sessionQuery.observeSession(sid as SessionId)
              let obsSubagent = false
              let obsIsGroup = false
              try {
                if (
                  isOpenSourceStillActive() &&
                  queryIdentityAtStart !== undefined &&
                  sessionQueryGeneration === queryGenAtStart &&
                  unwrapServiceIdentity(getSessionQuerySvc()) === queryIdentityAtStart
                ) {
                  if (isExcludedNonGroupOrigin(obs.header.origin)) {
                    obsSubagent = true
                  } else {
                    obsIsGroup =
                      buildGroupRecordFromEvents(
                        sid,
                        obs.header.createdAt,
                        obs.events,
                        'indexed',
                        true,
                      ) !== undefined
                  }
                }
              } finally {
                obs[Symbol.dispose]?.()
              }
              if (
                isOpenSourceStillActive() &&
                queryIdentityAtStart !== undefined &&
                sessionQueryGeneration === queryGenAtStart &&
                unwrapServiceIdentity(getSessionQuerySvc()) === queryIdentityAtStart
              ) {
                if (obsSubagent) {
                  markExcludedNonGroupOnOpen()
                  existsAsGroup = false
                } else {
                  existsAsGroup = obsIsGroup
                }
              }
            } catch {
              existsAsGroup = false
            }
          }
          assertOpenStillValid()
          if (!existsAsGroup) {
            throw new GroupChatError(
              `Group chat session "${sid}" was not found.`,
              'APSIS_GROUP_NOT_FOUND',
              404,
            )
          }
          throw new GroupChatError(
            `Cannot open persisted group chat session "${sid}": durable session persistence write service is unavailable.`,
            'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
            503,
          )
        } else {
          throw new GroupChatError(
            `Group chat session "${sid}" was not found.`,
            'APSIS_GROUP_NOT_FOUND',
            404,
          )
        }

        assertOpenStillValid()
        if (!session) {
          throw new GroupChatError(
            `Group chat session "${sid}" could not be loaded.`,
            'APSIS_GROUP_NOT_FOUND',
            404,
          )
        }

        const hydrated = hydrateGroupFromSession(session)
        if (!hydrated) {
          throw new GroupChatError(
            `Group chat session "${sid}" was not found.`,
            'APSIS_GROUP_NOT_FOUND',
            404,
          )
        }
        hydrated.persisted = true
        hydrated.indexedFromPrimary = true
        hydrated.diskOwnershipRevoked = false
        hydrated.indexedSourceGeneration = openSourceGen
        hydrated.persistedVerifiedAtGeneration = openSourceGen
        hydrated.state = 'loaded'
        assertOpenStillValid()
        assertNoTearingDownOrStaleAgent(sid, session)
        ownedAgent = registerOwnedGroupAgent(session, hydrated)
        if (ownedAgent) {
          // A-P2-02 & R2-P2-01: Await `agent/created` completion BEFORE returning `loaded` while
          // forwarding `openAbort.signal` into `prepareShutdown()` so concurrent `delete_group`
          // cancels initialization immediately instead of forming a wait cycle.
          const currentOwnedAgent = ownedAgent
          const onColdOpenAbort = (): void => {
            currentOwnedAgent.prepareShutdown()
          }
          if (openAbort.signal.aborted) {
            onColdOpenAbort()
          } else {
            openAbort.signal.addEventListener('abort', onColdOpenAbort, { once: true })
          }
          try {
            await currentOwnedAgent.waitReady(openAbort.signal)
          } finally {
            openAbort.signal.removeEventListener('abort', onColdOpenAbort)
          }
        }
        await probeGroupVisionModels(hydrated, ownedAgent, openAbort.signal).catch(() => {})
        assertOpenStillValid()
        emitChange()
        return toGroupView(hydrated, { includeAllSpeakers: true })
      } catch (err) {
        if (openedData) {
          const toClose = openedData
          openedData = undefined
          await toClose.close().catch(() => {})
        }
        if (disposeLifecycle) {
          await disposeLifecycle({ skipFlush: true }).catch(() => {})
        } else {
          if (ownedAgent) {
            const entry = ownedGroupAgents.get(sid)
            if (entry && entry.agent === ownedAgent) {
              await entry.dispose().catch(() => {})
            } else {
              tearingDownOwnedAgents.add(ownedAgent)
              ownedAgent.prepareShutdown()
              await waitBoundedDrain([ownedAgent.whenIdle()], getShutdownDrainTimeoutMs())
              ownedAgent.dispose()
              await ownedAgent.disposeScopeSafe()
            }
          }
          if (transferredData) {
            const toClose = transferredData
            transferredData = undefined
            if (ownedSessionData.get(sid)?.data === toClose) {
              ownedSessionData.delete(sid)
            }
            await toClose.close().catch(() => {})
          }
          if (detachSession) {
            detachSession()
            detachSession = undefined
          }
        }
        if (isOpenSourceStillActive()) {
          failedInitGroupErrors.delete(sid)
          const rolledBackRec = groupsBySessionId.get(sid)
          if (
            rolledBackRec &&
            !lookupLiveSession(sid) &&
            rolledBackRec.indexedSourceGeneration === openSourceGen
          ) {
            rolledBackRec.state = 'indexed'
            emitChange()
          }
        }
        if (openAbort.signal.aborted) {
          assertOpenStillValid()
        }
        throw err
      }
    })().finally(() => {
      if (pendingRoomOpens.get(sid) === pendingEntry) {
        pendingRoomOpens.delete(sid)
      }
      const activeSet = activeRoomOpensBySession.get(sid)
      if (activeSet) {
        activeSet.delete(pendingEntry)
        if (activeSet.size === 0) {
          activeRoomOpensBySession.delete(sid)
        }
      }
    })

    pendingEntry = {
      source: openSource,
      generation: openSourceGen,
      promise: activationPromise,
      abortController: openAbort,
    }
    pendingRoomOpens.set(sid, pendingEntry)
    let activeSet = activeRoomOpensBySession.get(sid)
    if (!activeSet) {
      activeSet = new Set()
      activeRoomOpensBySession.set(sid, activeSet)
    }
    activeSet.add(pendingEntry)
    return await activationPromise
  }

  const updateGroupRoster = (
    sessionOrId: Session | string,
    patch: UpdateGroupRosterInput,
  ): GroupSessionView => {
    if (!patch || typeof patch !== 'object') {
      throw new GroupChatError(
        'Invalid updateGroupRoster patch: expected an object.',
        'APSIS_GROUP_BAD_REQUEST',
        400,
      )
    }
    const rec = ensureGroupRecord(sessionOrId)
    if (!rec) {
      throw new GroupChatError(
        `Group chat session "${normalizeSessionId(sessionOrId)}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    const session = lookupLiveSession(sessionOrId)
    if (!session) {
      throw new GroupChatError(
        `Group chat session "${rec.sessionId}" is indexed on disk but not loaded in memory; open/resume it before editing.`,
        'APSIS_GROUP_NOT_LOADED',
        409,
      )
    }

    const nextMembers =
      patch.memberAgentIds !== undefined
        ? validateMemberAgentIds(patch.memberAgentIds)
        : rec.memberAgentIds
    // G01: Server-side member mutation guard — reject membership edits while judge routing is in flight
    // or when attempting to remove the actively speaking member.
    if (patch.memberAgentIds !== undefined) {
      const membersChanged =
        rec.memberAgentIds.length !== nextMembers.length ||
        rec.memberAgentIds.some((id, idx) => id !== nextMembers[idx])
      if (membersChanged) {
        const liveRelay = orchestrator.getRelayState(rec.sessionId)
        if (liveRelay.phase === 'routing') {
          throw new GroupChatError(
            `Group chat session "${rec.sessionId}" is currently selecting speakers; wait until routing finishes before modifying members.`,
            'APSIS_GROUP_BUSY',
            409,
          )
        }
        if (
          liveRelay.thinkingAgentId !== null &&
          !nextMembers.includes(liveRelay.thinkingAgentId)
        ) {
          throw new GroupChatError(
            `Member "${liveRelay.thinkingAgentId}" is currently speaking in group "${rec.sessionId}"; wait until it finishes before removing them.`,
            'APSIS_GROUP_BUSY',
            409,
          )
        }
      }
    }
    const nextMode = patch.routingMode ?? rec.routingMode
    if (typeof nextMode !== 'string' || !VALID_ROUTING_MODES.has(nextMode)) {
      throw new GroupChatError(
        `Invalid routingMode "${String(nextMode)}".`,
        'APSIS_GROUP_BAD_REQUEST',
        400,
      )
    }
    const nextMaxHops =
      patch.maxRelayHops !== undefined
        ? assertValidMaxRelayHops(patch.maxRelayHops)
        : rec.maxRelayHops
    const rawTitle = assertOptionalString(patch.title, 'title')
    // Allow clearing `title` with empty string `""`
    const nextTitle = rawTitle !== undefined ? rawTitle.trim() : rec.title
    const nextTopic = patch.topic !== undefined ? assertValidTopic(patch.topic) : rec.topic
    const nextHideHumanIdentity =
      patch.hideHumanIdentity !== undefined
        ? (assertOptionalBoolean(patch.hideHumanIdentity, 'hideHumanIdentity') ?? false)
        : rec.hideHumanIdentity
    const rawHumanBio = assertOptionalNullableString(patch.humanBio, 'humanBio')
    const nextHumanBio =
      rawHumanBio === undefined
        ? rec.humanBio
        : rawHumanBio === null
          ? ''
          : rawHumanBio.trim()
    const rawUserPersonaId = assertOptionalNullableString(patch.userPersonaId, 'userPersonaId')
    const nextUserPersonaId =
      rawUserPersonaId === undefined
        ? rec.userPersonaId
        : rawUserPersonaId === null
          ? ''
          : rawUserPersonaId.trim()
    const titleChanged = nextTitle !== rec.title
    const normalizedNextHumanBio =
      nextHumanBio && nextHumanBio.length > 0 ? nextHumanBio : undefined
    const normalizedNextUserPersonaId =
      nextUserPersonaId && nextUserPersonaId.length > 0 ? nextUserPersonaId : undefined
    // R2-P2-02: Compute change diff BEFORE `appendPluginRecord` synchronously mutates `rec` via `session/event`!
    const rosterOrIdentityChanged =
      rec.hideHumanIdentity !== nextHideHumanIdentity ||
      rec.humanBio !== normalizedNextHumanBio ||
      rec.userPersonaId !== normalizedNextUserPersonaId ||
      rec.memberAgentIds.length !== nextMembers.length ||
      rec.memberAgentIds.some((id, idx) => id !== nextMembers[idx])
    const updatedAt = new Date().toISOString()

    // G-P2-01: Strictly persist durable event BEFORE mutating in-memory state so a failed write
    // can never leave corrupted/NaN fields in live memory.
    appendPluginRecord(session, 'plugin:apsis-group-chat/roster-updated', {
      groupId: rec.groupId,
      title: nextTitle,
      topic: nextTopic,
      memberAgentIds: nextMembers,
      maxRelayHops: nextMaxHops,
      routingMode: nextMode,
      hideHumanIdentity: nextHideHumanIdentity,
      humanBio: nextHumanBio ?? '',
      userPersonaId: nextUserPersonaId ?? '',
      updatedAt,
    })

    rec.memberAgentIds = [...nextMembers]
    rec.routingMode = nextMode
    rec.maxRelayHops = nextMaxHops
    rec.title = nextTitle
    rec.topic = nextTopic
    rec.hideHumanIdentity = nextHideHumanIdentity
    if (nextHumanBio !== undefined) {
      if (nextHumanBio.length > 0) rec.humanBio = nextHumanBio
      else delete rec.humanBio
    }
    if (nextUserPersonaId !== undefined) {
      if (nextUserPersonaId.length > 0) rec.userPersonaId = nextUserPersonaId
      else delete rec.userPersonaId
    }
    rec.updatedAt = updatedAt

    if (rosterOrIdentityChanged) {
      lastObservedSystemTokensBySessionId.delete(rec.sessionId)
    }

    if (titleChanged && nextTitle.length > 0) {
      appendSessionTitleSafe(session, nextTitle)
    }

    bumpRoomRecordVersion(rec.sessionId)
    // Immediately prune any removed agents from active queued relay hops
    orchestrator.pruneQueuedSpeakers(rec.sessionId, rec.memberAgentIds)
    probeGroupVisionModels(rec, lookupLiveAgent(rec.sessionId))

    const view = toGroupView(rec, { includeAllSpeakers: true })
    emitRoomEvent(rec.sessionId, {
      type: 'roster_updated',
      sessionId: rec.sessionId,
      group: view,
    })
    emitChange()
    return view
  }

  const ensureNoActivePersistenceWriter = async (
    persistence: OptionalSessionPersistence,
    sid: string,
  ): Promise<void> => {
    // P1-02: Never bypass write-lock verification when `ctx.sessionData` is absent!
    // Prefer direct exclusive write probe on the bound `persistence` instance (zero recovery writes),
    // and fail closed with 503 whenever neither `persistence.open` nor `ctx.sessionData` is available.
    const tryOpenWrite = async (): Promise<{ close(): Promise<void> }> => {
      if (typeof persistence.open === 'function') {
        return await persistence.open(sid as SessionId, 'write')
      }
      const sessionData = getSessionDataSvc()
      if (!sessionData) {
        throw new GroupChatError(
          `Cannot delete group chat session "${sid}": session data service is unavailable to verify active persistence writers.`,
          'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
          503,
        )
      }
      return await sessionData.open(sid as SessionId, { mode: 'write' })
    }
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        const probe = await tryOpenWrite()
        await probe.close().catch(() => {})
        return
      } catch (err) {
        if (err instanceof GroupChatError) {
          throw err
        }
        if (isSessionNotFoundError(err)) {
          return
        }
        if (isSessionDataServiceUnavailableError(err)) {
          throw new GroupChatError(
            `Cannot delete group chat session "${sid}": session data service is unavailable.`,
            'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
            503,
          )
        }
        if (isSessionAlreadyOwnedError(err)) {
          if (attempt < 5) {
            await new Promise<void>(resolveDelay => setTimeout(resolveDelay, 25))
            continue
          }
          throw new GroupChatError(
            `Cannot delete group chat session "${sid}": an active persistence writer still owns this session.`,
            'APSIS_GROUP_BUSY',
            409,
          )
        }
        // R2-P1-01: Fail closed on any unknown write-probe error (e.g., EIO, EACCES) instead of
        // assuming no active writer owns the session and proceeding with physical deletion.
        throw new GroupChatError(
          `Cannot delete group chat session "${sid}": unable to verify active persistence writers.`,
          'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
          503,
        )
      }
    }
  }

  const deleteGroupSession = async (
    sessionOrId: Session | string,
  ): Promise<DeleteGroupSessionResult> => {
    if (disposed) {
      throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
    }
    const sid = normalizeSessionId(sessionOrId)
    if (!sid) {
      throw new GroupChatError(
        'Invalid "sessionId": expected a non-empty string.',
        'APSIS_GROUP_BAD_REQUEST',
        400,
      )
    }

    // R3-P0-03: Freeze source identity, persistence identity, and monotonic generation AT ENTRY
    // (including `undefined` pure in-memory mode!) BEFORE any async lookup/index wait or teardown.
    const startSync = syncPersistenceSourceState()
    if (startSync.changed) {
      emitChange()
    }
    const deleteSourceIdentity = startSync.source
    const deleteSourceGen = startSync.generation
    const persistence = getSessionPersistenceSvc()
    const deletePersistenceIdentity = persistence ? unwrapServiceIdentity(persistence) : undefined

    const existingDelete = pendingRoomDeletes.get(sid)
    // R4-P0-01 & R5-P2-02: Preserve exact `Session` handle identity AND unify `pendingRoomDeletes`
    // coalescing into a single deterministic gate so a valid handle for a new same-source room C
    // NEVER coalesces onto an older delete attempt for A!
    let requiredLiveSession: Session | undefined
    let requiredHandleRec: InternalGroupRecord | undefined
    if (typeof sessionOrId !== 'string') {
      if (existingDelete) {
        if (
          existingDelete.sourceGen === deleteSourceGen &&
          existingDelete.sourceIdentity === deleteSourceIdentity &&
          existingDelete.targetSession === sessionOrId
        ) {
          return await existingDelete.promise
        }
        // Check if caller passed a stale/detached handle (404) vs a valid different live room (409 BUSY)
        assertLiveSessionHandleMatches(sessionOrId, sid)
        throw new GroupChatError(
          `Cannot delete group chat session "${sid}": a previous deletion for this session is still finishing.`,
          'APSIS_GROUP_BUSY',
          409,
        )
      }
      const handleMatch = assertLiveSessionHandleMatches(sessionOrId, sid)
      requiredLiveSession = handleMatch?.session
      requiredHandleRec = handleMatch?.rec
    } else if (existingDelete) {
      if (
        existingDelete.sourceGen === deleteSourceGen &&
        existingDelete.sourceIdentity === deleteSourceIdentity &&
        existingDelete.targetSession === undefined
      ) {
        return await existingDelete.promise
      }
      throw new GroupChatError(
        `Cannot delete group chat session "${sid}": a previous deletion for this session is still finishing.`,
        'APSIS_GROUP_BUSY',
        409,
      )
    }

    // P1-04: Protect an in-flight `createGroupSession(sid)` from being torn down before publication.
    if (creatingSessionIds.has(sid)) {
      throw new GroupChatError(
        `Cannot delete group chat session "${sid}": group creation is still in progress.`,
        'APSIS_GROUP_BUSY',
        409,
      )
    }

    // P1-04 & P2-03: Reject live subagent/side child immediately as non-group (404)
    const liveBeforeDelete = requiredLiveSession ?? lookupLiveSession(sid)
    if (liveBeforeDelete && isExcludedNonGroupOrigin(liveBeforeDelete.header.origin)) {
      nonGroupSessionIds.add(sid)
      verifiedGroupSessionObjects.delete(liveBeforeDelete)
      if (groupsBySessionId.delete(sid)) {
        persistedScannedRevisions.delete(sid)
        bumpRoomRecordVersion(sid)
      }
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }

    const assertDeletePersistenceSourceUnchanged = (): void => {
      if (disposed) {
        throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
      }
      const currentPersistence = getSessionPersistenceSvc()
      const currentPersistenceId = currentPersistence
        ? unwrapServiceIdentity(currentPersistence)
        : undefined
      if (
        persistenceSourceGeneration !== deleteSourceGen ||
        getPersistedIndexSource() !== deleteSourceIdentity ||
        currentPersistenceId !== deletePersistenceIdentity
      ) {
        throw new GroupChatError(
          `Cannot delete group chat session "${sid}": session persistence source changed during deletion.`,
          'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
          503,
        )
      }
    }

    let shouldReconcileSearchAfterMutex = false
    let deleteEntry!: PendingRoomDeleteEntry
    const deletePromise = (async (): Promise<DeleteGroupSessionResult> => {
      const deleteWatch = watchSessionLifecycle(sid)
      try {
        let rec = requiredHandleRec ?? ensureGroupRecord(sessionOrId)
        if (!requiredLiveSession) {
          if (
            rec &&
            rec.state === 'indexed' &&
            !lookupLiveSession(sid) &&
            rec.indexedSourceGeneration !== deleteSourceGen
          ) {
            groupsBySessionId.delete(sid)
            bumpRoomRecordVersion(sid)
            rec = undefined
          }
          if (!rec && !lookupLiveSession(sid)) {
            await refreshPersistedGroupIndex()
            assertDeletePersistenceSourceUnchanged()
            rec = ensureGroupRecord(sid)
          }
          if (
            rec &&
            rec.state === 'indexed' &&
            !lookupLiveSession(sid) &&
            rec.indexedSourceGeneration !== deleteSourceGen
          ) {
            groupsBySessionId.delete(sid)
            bumpRoomRecordVersion(sid)
            rec = undefined
          }
          if (!rec && !lookupLiveSession(sid)) {
            // Last-chance direct check against persistence (rejects subagents via header check first)
            const probed = await readGroupSessionEvents(sid, { cacheIndexed: false })
            assertDeletePersistenceSourceUnchanged()
            rec = probed?.rec
          }
        }
        if (!rec) {
          throw new GroupChatError(
            `Group chat session "${sid}" was not found.`,
            'APSIS_GROUP_NOT_FOUND',
            404,
          )
        }

        assertDeletePersistenceSourceUnchanged()
        if (
          rec.state === 'indexed' &&
          !lookupLiveSession(sid) &&
          rec.indexedSourceGeneration !== deleteSourceGen
        ) {
          groupsBySessionId.delete(sid)
          bumpRoomRecordVersion(sid)
          throw new GroupChatError(
            `Group chat session "${sid}" was not found in the active persistence source.`,
            'APSIS_GROUP_NOT_FOUND',
            404,
          )
        }

        // R3-P0-02: Freeze the exact target `groupId` so verification proves the persisted session is
        // THIS exact group chat, never a different group chat that happens to reuse the same SID!
        const targetGroupId = rec.groupId

        // P2-01 & R4-A-P3-01: Fail closed when durable delete capability is unavailable for a truly persisted room
        const canDeleteDurably = Boolean(
          persistence &&
            (typeof persistence.delete === 'function' || typeof persistence.stat === 'function'),
        )
        const needsDurableDelete =
          rec.persisted || (rec.state === 'indexed' && !pendingInMemoryDeleteIds.has(sid))
        if (needsDurableDelete && !canDeleteDurably) {
          throw new GroupChatError(
            `Cannot delete persisted group chat session "${sid}": durable session persistence delete capability is unavailable.`,
            'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
            503,
          )
        }

        type PersistedGroupVerificationResult =
          | 'verified_group'
          | 'not_found'
          | 'not_group'
          | 'live_conflict'
          | 'source_changed'
          | 'unreadable'
          | 'unsupported'

        // R5-P0-03: Compare persisted revision BEFORE open AND AFTER `handle.close()` so a cold
        // log replacement during `handle.close()` is immediately detected and re-verified!
        const verifyPersistedSessionIsGroup = async (
          targetPersistence: OptionalSessionPersistence,
          expectedGroupId: string,
          verifyOpts?: { readonly forbidLive?: boolean },
        ): Promise<PersistedGroupVerificationResult> => {
          const isStillExpectedSource = (): boolean =>
            !disposed &&
            persistenceSourceGeneration === deleteSourceGen &&
            getPersistedIndexSource() === deleteSourceIdentity &&
            unwrapServiceIdentity(getSessionPersistenceSvc()) ===
              unwrapServiceIdentity(targetPersistence)
          const hasForbiddenLive = (): boolean =>
            Boolean(
              verifyOpts?.forbidLive &&
                (lookupLiveSession(sid) !== undefined || lookupLiveAgent(sid) !== undefined),
            )

          if (!isStillExpectedSource()) return 'source_changed'
          if (hasForbiddenLive()) return 'live_conflict'
          if (typeof targetPersistence.open !== 'function') return 'unsupported'

          for (let attempt = 0; attempt < 2; attempt += 1) {
            const revBefore = await readPersistedRevisionSafe(targetPersistence, sid)
            if (!isStillExpectedSource()) return 'source_changed'
            if (hasForbiddenLive()) return 'live_conflict'

            let result: PersistedGroupVerificationResult = 'unreadable'
            try {
              const handle = await targetPersistence.open(sid as SessionId, 'read')
              try {
                if (!isStillExpectedSource()) {
                  result = 'source_changed'
                } else if (hasForbiddenLive()) {
                  result = 'live_conflict'
                } else if (isExcludedNonGroupOrigin(handle.header.origin)) {
                  result = 'not_group'
                } else {
                  const readRes = await handle.read(0)
                  if (!isStillExpectedSource()) {
                    result = 'source_changed'
                  } else if (hasForbiddenLive()) {
                    result = 'live_conflict'
                  } else {
                    const built = buildGroupRecordFromEvents(
                      sid,
                      handle.header.createdAt,
                      readRes.events,
                      'indexed',
                      true,
                    )
                    result =
                      built && built.groupId === expectedGroupId ? 'verified_group' : 'not_group'
                  }
                }
              } finally {
                await handle.close().catch(() => {})
              }
            } catch (err) {
              if (!isStillExpectedSource()) return 'source_changed'
              if (hasForbiddenLive()) return 'live_conflict'
              if (isSessionNotFoundError(err)) return 'not_found'
              return 'unreadable'
            }

            if (!isStillExpectedSource()) return 'source_changed'
            if (hasForbiddenLive()) return 'live_conflict'
            if (result !== 'verified_group') return result

            if (revBefore !== undefined) {
              const revAfter = await readPersistedRevisionSafe(targetPersistence, sid)
              if (!isStillExpectedSource()) return 'source_changed'
              if (hasForbiddenLive()) return 'live_conflict'
              if (revAfter !== revBefore) {
                if (attempt === 0) continue
                return 'unreadable'
              }
            }
            return result
          }
          return 'unreadable'
        }

        const resolveLiveSessionGroupIdForDelete = (liveSession: Session): string | undefined => {
          if (lookupLiveSession(liveSession) !== liveSession) return undefined
          if (isExcludedNonGroupOrigin(liveSession.header.origin)) return undefined
          const verifiedId = verifiedGroupSessionObjects.get(liveSession)
          if (verifiedId !== undefined) return verifiedId
          if (verifiedNonGroupSessionObjects.has(liveSession)) return undefined
          const inspected = buildGroupRecordFromEvents(
            sid,
            liveSession.header.createdAt,
            readSessionEventsSafe(liveSession),
            'loaded',
            false,
          )
          return inspected?.groupId
        }

        const throwOnForeignOrChangedLive = (intrudingLive: Session | undefined): never => {
          if (intrudingLive) {
            const intrudingGroupId = resolveLiveSessionGroupIdForDelete(intrudingLive)
            if (
              !intrudingGroupId ||
              intrudingGroupId !== targetGroupId ||
              (requiredLiveSession !== undefined && intrudingLive !== requiredLiveSession)
            ) {
              throw new GroupChatError(
                `Group chat session "${sid}" was not found.`,
                'APSIS_GROUP_NOT_FOUND',
                404,
              )
            }
          }
          throw new GroupChatError(
            `Cannot delete group chat session "${sid}": a new live session became active during deletion.`,
            'APSIS_GROUP_BUSY',
            409,
          )
        }

        let sawExplicitNotGroup = false
        const liveEpochAtPreVerifyStart = deleteWatch.getSessionCreatedSeq()

        // R2-P0-02, R3-P0-02 & R4-P1-03: Authoritative pre-delete ownership verification (SID + `groupId` + source)
        // BEFORE tearing down live state or touching `deleteSessionCascade` / `persistence.delete`.
        if (persistence) {
          const liveAtStart = lookupLiveSession(sid)
          if (requiredLiveSession !== undefined && liveAtStart !== requiredLiveSession) {
            throw new GroupChatError(
              `Group chat session "${sid}" was not found.`,
              'APSIS_GROUP_NOT_FOUND',
              404,
            )
          }
          if (liveAtStart) {
            const verifiedLiveRec = ensureGroupRecord(liveAtStart)
            if (!verifiedLiveRec || verifiedLiveRec.groupId !== targetGroupId) {
              throw new GroupChatError(
                `Group chat session "${sid}" was not found.`,
                'APSIS_GROUP_NOT_FOUND',
                404,
              )
            }
          }
          const preVerify = await verifyPersistedSessionIsGroup(persistence, targetGroupId)
          if (preVerify === 'source_changed' || preVerify === 'unreadable') {
            throw new GroupChatError(
              `Cannot delete group chat session "${sid}": unable to verify session ownership in the active persistence source.`,
              'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
              503,
            )
          }
          if (preVerify === 'not_group') {
            sawExplicitNotGroup = true
            rec.persistedVerifiedAtGeneration = undefined
            rec.diskOwnershipRevoked = true
            persistedScannedRevisions.delete(sid)
            if (!lookupLiveSession(sid) && persistenceSourceGeneration === deleteSourceGen) {
              const cur = groupsBySessionId.get(sid)
              if (cur && cur.groupId === targetGroupId) {
                groupsBySessionId.delete(sid)
                bumpRoomRecordVersion(sid)
                emitChange()
              }
            }
            throw new GroupChatError(
              `Group chat session "${sid}" was not found in the active persistence source.`,
              'APSIS_GROUP_NOT_FOUND',
              404,
            )
          }
          if (preVerify === 'not_found') {
            if (!lookupLiveSession(sid) && persistenceSourceGeneration === deleteSourceGen) {
              const cur = groupsBySessionId.get(sid)
              if (cur && cur.groupId === targetGroupId) {
                groupsBySessionId.delete(sid)
                persistedScannedRevisions.delete(sid)
                bumpRoomRecordVersion(sid)
                emitChange()
              }
              throw new GroupChatError(
                `Group chat session "${sid}" was not found in the active persistence source.`,
                'APSIS_GROUP_NOT_FOUND',
                404,
              )
            }
            if (
              rec.persisted &&
              rec.indexedSourceGeneration !== undefined &&
              rec.indexedSourceGeneration !== deleteSourceGen
            ) {
              throw new GroupChatError(
                `Cannot delete group chat session "${sid}": owning persistence source is no longer mounted.`,
                'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
                503,
              )
            }
          } else if (preVerify === 'verified_group') {
            rec.persisted = true
            rec.indexedFromPrimary = true
            rec.diskOwnershipRevoked = false
            rec.indexedSourceGeneration = deleteSourceGen
            rec.persistedVerifiedAtGeneration = deleteSourceGen
          } else if (
            preVerify === 'unsupported' &&
            rec.indexedSourceGeneration !== undefined &&
            rec.indexedSourceGeneration !== deleteSourceGen
          ) {
            throw new GroupChatError(
              `Cannot delete group chat session "${sid}": owning persistence source is no longer mounted.`,
              'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
              503,
            )
          }
        }

        assertDeletePersistenceSourceUnchanged()
        // R4-P0-02: Re-verify live Session/Agent identity AFTER `preVerify` (and its `handle.close()`)
        // BEFORE entering teardown so a newly restored ordinary single chat is NEVER cancelled or closed!
        const assertLiveIdentityBeforeTeardown = (): {
          readonly targetSession: Session | undefined
          readonly targetAgent: Agent | undefined
        } => {
          const curLive = lookupLiveSession(sid)
          if (requiredLiveSession !== undefined && curLive !== requiredLiveSession) {
            throw new GroupChatError(
              `Group chat session "${sid}" was not found.`,
              'APSIS_GROUP_NOT_FOUND',
              404,
            )
          }
          if (curLive) {
            const curLiveGroupId = resolveLiveSessionGroupIdForDelete(curLive)
            if (!curLiveGroupId || curLiveGroupId !== targetGroupId) {
              throw new GroupChatError(
                `Group chat session "${sid}" was not found.`,
                'APSIS_GROUP_NOT_FOUND',
                404,
              )
            }
          } else if (deleteWatch.getSessionCreatedSeq() !== liveEpochAtPreVerifyStart) {
            throwOnForeignOrChangedLive(undefined)
          }
          const curAgent = lookupLiveAgent(sid)
          if (!curLive && curAgent) {
            const isOwnedOrGroupAgent =
              ownedGroupAgents.get(sid)?.agent === curAgent ||
              tearingDownOwnedAgents.has(curAgent) ||
              curAgent instanceof GroupSessionAgent
            if (!isOwnedOrGroupAgent) {
              throwOnForeignOrChangedLive(undefined)
            }
          }
          return { targetSession: curLive, targetAgent: curAgent }
        }
        assertLiveIdentityBeforeTeardown()

        // P1-03 & R3-P1-01/P1-04: Bump deletion generation and record generation-scoped delete lock
        // so same-source cold reads/sends fail closed while cross-source scans are never blocked.
        const myDeleteGen = bumpDeleteGeneration(sid)
        deletingSessionSourceGen.set(sid, deleteSourceGen)
        const releaseDeleteLock = (): void => {
          if (deletingSessionSourceGen.get(sid) === deleteSourceGen) {
            deletingSessionSourceGen.delete(sid)
          }
        }
        try {
          // R2-P2-01 & R2-P0-01: Proactively abort ALL in-flight `open_group` activations for `sid`,
          // and await those bound to the active persistence generation so writers release cleanly
          // without ever blocking on a dead previous source's hung read.
          const activeOpens = activeRoomOpensBySession.get(sid)
          const sameSourceOpens: Promise<unknown>[] = []
          if (activeOpens) {
            for (const entry of activeOpens) {
              if (!entry.abortController.signal.aborted) {
                entry.abortController.abort(
                  toAbortError({ kind: 'disposed' }, `Group chat session "${sid}" deleted during open`),
                )
              }
              if (entry.generation === deleteSourceGen && entry.source === deleteSourceIdentity) {
                sameSourceOpens.push(entry.promise)
              }
            }
          }
          const preShutdownOwned = ownedGroupAgents.get(sid)
          if (
            preShutdownOwned &&
            (requiredLiveSession === undefined ||
              preShutdownOwned.agent.session === requiredLiveSession)
          ) {
            preShutdownOwned.agent.prepareShutdown()
          }
          if (sameSourceOpens.length > 0) {
            await Promise.allSettled(sameSourceOpens)
          }
          assertDeletePersistenceSourceUnchanged()
          const { targetSession: teardownTargetSession, targetAgent: teardownTargetAgent } =
            assertLiveIdentityBeforeTeardown()

          // R5-P0-01: Freeze ALL teardown-owned resources (lifecycle, ownedAgent, pendingInit,
          // writeHandle, memoryDisposer) synchronously BEFORE any teardown `await`! Never re-claim
          // a newer source's writer or handle by bare SID after an async teardown step completes!
          const matchesFrozenOwnership = (entry: {
            readonly sourceGen: number
            readonly session?: Session
          }): boolean => {
            if (entry.sourceGen !== deleteSourceGen) return false
            if (teardownTargetSession !== undefined && entry.session !== undefined) {
              return entry.session === teardownTargetSession
            }
            return true
          }
          const rawLifecycleEntry = roomLifecycleDisposers.get(sid)
          const frozenLifecycleEntry =
            rawLifecycleEntry && matchesFrozenOwnership(rawLifecycleEntry)
              ? rawLifecycleEntry
              : undefined
          const rawOwnedEntry = ownedGroupAgents.get(sid)
          const frozenOwnedEntry =
            rawOwnedEntry &&
            (teardownTargetSession === undefined ||
              rawOwnedEntry.agent.session === teardownTargetSession)
              ? rawOwnedEntry
              : undefined
          const rawOwnedDataEntry = ownedSessionData.get(sid)
          const frozenOwnedDataEntry =
            rawOwnedDataEntry && matchesFrozenOwnership(rawOwnedDataEntry)
              ? rawOwnedDataEntry
              : undefined
          const frozenUnregMem =
            frozenLifecycleEntry !== undefined || teardownTargetSession !== undefined
              ? memorySessionDisposers.get(sid)
              : undefined

          // 1. Stop active relay immediately (using verified internal helper, `R5-P1-04`)
          stopGroupRelayInternal(sid, { abortActiveStream: true })

          // 2. Tear down ONLY frozen, ownership-verified live resources BEFORE deleting durable files!
          if (frozenUnregMem && memorySessionDisposers.get(sid) === frozenUnregMem) {
            memorySessionDisposers.delete(sid)
            try {
              frozenUnregMem()
            } catch {
              // Ignore
            }
          }

          if (frozenLifecycleEntry) {
            if (roomLifecycleDisposers.get(sid) === frozenLifecycleEntry) {
              roomLifecycleDisposers.delete(sid)
            }
            await Promise.resolve(frozenLifecycleEntry.dispose()).catch(() => {})
          } else {
            if (frozenOwnedEntry) {
              await frozenOwnedEntry.dispose().catch(() => {})
            } else if (teardownTargetAgent) {
              // P1-01 & R4-P0-02: Only dispose the verified `teardownTargetAgent` object!
              const capturedEntry = capturedExternalAgentDisposers.get(sid)
              if (capturedEntry && capturedEntry.agent === teardownTargetAgent) {
                capturedExternalAgentDisposers.delete(sid)
                await Promise.resolve(capturedEntry.dispose()).catch(() => {})
              }
              const extAgent = lookupLiveAgent(sid)
              if (extAgent && extAgent === teardownTargetAgent) {
                if (tearingDownOwnedAgents.has(extAgent) || extAgent instanceof GroupSessionAgent) {
                  if (extAgent instanceof GroupSessionAgent) {
                    const alreadyTearingDown = tearingDownOwnedAgents.has(extAgent)
                    tearingDownOwnedAgents.add(extAgent)
                    extAgent.prepareShutdown()
                    if (!alreadyTearingDown || !extAgent.isAnnouncementInFlight()) {
                      await waitBoundedDrain([extAgent.whenIdle()], getShutdownDrainTimeoutMs())
                    }
                    extAgent.dispose()
                    await extAgent.disposeScopeSafe()
                  }
                } else {
                  try {
                    extAgent.cancel({ kind: 'disposed' })
                  } catch {
                    // Ignore
                  }
                  await extAgent.whenIdle().catch(() => {})
                  const maybeDispose = extAgent as unknown as {
                    dispose?: () => Promise<void> | void
                    scope?: { dispose?: () => Promise<void> | void }
                  }
                  if (typeof maybeDispose.dispose === 'function') {
                    await Promise.resolve(maybeDispose.dispose()).catch(() => {})
                  }
                  if (typeof maybeDispose.scope?.dispose === 'function') {
                    await Promise.resolve(maybeDispose.scope.dispose()).catch(() => {})
                  }
                  const extAgentDetachEntry = capturedExternalAgentDetachers.get(sid)
                  if (extAgentDetachEntry && extAgentDetachEntry.agent === teardownTargetAgent) {
                    capturedExternalAgentDetachers.delete(sid)
                    try {
                      extAgentDetachEntry.detach()
                    } catch {
                      // Ignore
                    }
                  }
                }
              }
            }
            await waitBoundedDrain([orchestrator.waitSessionIdle(sid)], getShutdownDrainTimeoutMs())

            // R5-P0-01: ONLY close the frozen/matching-sourceGen `ownedSessionData` —
            // NEVER close a newly opened room's `SessionData` after a mid-teardown source swap!
            const currentDataEntry = ownedSessionData.get(sid)
            const dataEntryToClose =
              frozenOwnedDataEntry ??
              (currentDataEntry && matchesFrozenOwnership(currentDataEntry)
                ? currentDataEntry
                : undefined)
            if (dataEntryToClose && ownedSessionData.get(sid) === dataEntryToClose) {
              ownedSessionData.delete(sid)
              try {
                if (
                  teardownTargetSession &&
                  lookupLiveSession(teardownTargetSession) === teardownTargetSession
                ) {
                  await flushSessionSafe(teardownTargetSession)
                }
              } catch {
                // Ignore live flush errors on teardown; `close()` drains buffered events
              } finally {
                await dataEntryToClose.data.close().catch(() => {})
              }
            }

            if (teardownTargetSession) {
              const extSessionDetachEntry = capturedExternalSessionDetachers.get(sid)
              if (extSessionDetachEntry && extSessionDetachEntry.session === teardownTargetSession) {
                capturedExternalSessionDetachers.delete(sid)
                try {
                  extSessionDetachEntry.detach()
                } catch {
                  // Ignore
                }
              }
              const sessionsSvc = getSessionsSvc() as
                | (SessionStore & {
                    detach?(id: SessionId): boolean
                  })
                | undefined
              if (
                sessionsSvc &&
                typeof sessionsSvc.detach === 'function' &&
                lookupLiveSession(sid) === teardownTargetSession
              ) {
                try {
                  sessionsSvc.detach(sid as SessionId)
                } catch {
                  // Ignore
                }
              }
            }
          }

          // Re-verify source unchanged right after teardown BEFORE inspecting registries or disk!
          assertDeletePersistenceSourceUnchanged()

          // P1-01 & R4-P0-02: Verify BOTH `agents` and `sessions` registries are empty of the room BEFORE any file deletion.
          if (
            lookupLiveAgent(sid) !== undefined ||
            getSessionsSvc()?.get(sid as SessionId) !== undefined
          ) {
            const remainingLive = lookupLiveSession(sid)
            if (remainingLive && remainingLive !== teardownTargetSession) {
              throwOnForeignOrChangedLive(remainingLive)
            }
            throw new GroupChatError(
              `Cannot delete group chat session "${sid}": live agent or session remains registered after teardown.`,
              'APSIS_GROUP_BUSY',
              409,
            )
          }

          // P1-01: Never unlink JSONL from a bare `stat` while an active persistence writer still owns it.
          if (persistence && typeof persistence.delete !== 'function') {
            await ensureNoActivePersistenceWriter(persistence, sid)
          }

          // 3. Authoritative post-teardown verification BEFORE `deleteSessionCascade` or `persistence.delete`
          //    (`R2-P0-02`, `R3-P0-02`, `R3-P0-03`, `R4-P0-02`, `R5-P0-03`)
          assertDeletePersistenceSourceUnchanged()
          const liveEpochBeforePostVerify = deleteWatch.getSessionCreatedSeq()
          const assertNoLiveEnteredAfterTeardown = (): void => {
            const intrudingLive = lookupLiveSession(sid)
            if (
              intrudingLive !== undefined ||
              lookupLiveAgent(sid) !== undefined ||
              deleteWatch.getSessionCreatedSeq() !== liveEpochBeforePostVerify
            ) {
              throwOnForeignOrChangedLive(intrudingLive)
            }
          }
          assertNoLiveEnteredAfterTeardown()

          let allowDurablePersistenceDelete = Boolean(persistence)
          let allowMemoryCascadeDelete = true
          if (persistence) {
            const postVerify = await verifyPersistedSessionIsGroup(persistence, targetGroupId, {
              forbidLive: true,
            })
            if (postVerify === 'source_changed' || postVerify === 'unreadable') {
              throw new GroupChatError(
                `Cannot delete group chat session "${sid}": unable to verify session ownership in the active persistence source.`,
                'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
                503,
              )
            }
            if (postVerify === 'live_conflict') {
              throwOnForeignOrChangedLive(lookupLiveSession(sid))
            }
            if (postVerify === 'not_group') {
              sawExplicitNotGroup = true
              rec.persistedVerifiedAtGeneration = undefined
              rec.diskOwnershipRevoked = true
              persistedScannedRevisions.delete(sid)
              throw new GroupChatError(
                `Group chat session "${sid}" was not found in the active persistence source.`,
                'APSIS_GROUP_NOT_FOUND',
                404,
              )
            }
            if (postVerify === 'not_found') {
              allowDurablePersistenceDelete = false
              if (rec.persisted && rec.persistedVerifiedAtGeneration !== deleteSourceGen) {
                allowMemoryCascadeDelete = false
                throw new GroupChatError(
                  `Cannot delete group chat session "${sid}": owning persistence source is no longer mounted.`,
                  'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
                  503,
                )
              }
            } else if (postVerify === 'verified_group') {
              rec.persisted = true
              rec.indexedFromPrimary = true
              rec.diskOwnershipRevoked = false
              rec.indexedSourceGeneration = deleteSourceGen
              rec.persistedVerifiedAtGeneration = deleteSourceGen
            }
          }

          // 3b. Remove durable session via `apsisMemory.deleteSessionCascade` if connected.
          //     R5-P0-02: Pass `forbidResidentRoot: true` + `expectedGroupId: targetGroupId` so memory
          //     refuses even `status === 'idle'` newly restored ordinary single chats and verifies
          //     groupId under its held cold write lease before touching teardown or disk!
          assertDeletePersistenceSourceUnchanged()
          assertNoLiveEnteredAfterTeardown()
          const memorySvc = getMemorySvc()
          let ranMemoryCascade = false
          if (
            allowMemoryCascadeDelete &&
            memorySvc &&
            !memorySvc.isDisposed &&
            typeof memorySvc.deleteSessionCascade === 'function'
          ) {
            ranMemoryCascade = true
            await memorySvc.deleteSessionCascade(sid, {
              forbidLive: true,
              forbidResidentRoot: true,
              expectedGroupId: targetGroupId,
            })
          }

          // 4. Ensure persisted session artifact is physically purged even when `@apsis-ai/memory` is disabled
          //    R5-P0-03: If `memory.deleteSessionCascade` ran, re-verify disk ownership BEFORE calling
          //    fallback `persistence.delete` (skips cleanly on `not_found`, aborts 404 if log was replaced!).
          if (persistence && allowDurablePersistenceDelete) {
            assertDeletePersistenceSourceUnchanged()
            assertNoLiveEnteredAfterTeardown()
            if (ranMemoryCascade) {
              const postCascadeVerify = await verifyPersistedSessionIsGroup(
                persistence,
                targetGroupId,
                { forbidLive: true },
              )
              if (postCascadeVerify === 'not_found') {
                allowDurablePersistenceDelete = false
              } else if (postCascadeVerify === 'not_group') {
                sawExplicitNotGroup = true
                rec.persistedVerifiedAtGeneration = undefined
                rec.diskOwnershipRevoked = true
                persistedScannedRevisions.delete(sid)
                throw new GroupChatError(
                  `Group chat session "${sid}" was not found in the active persistence source.`,
                  'APSIS_GROUP_NOT_FOUND',
                  404,
                )
              } else if (postCascadeVerify === 'live_conflict') {
                throwOnForeignOrChangedLive(lookupLiveSession(sid))
              } else if (
                postCascadeVerify === 'source_changed' ||
                postCascadeVerify === 'unreadable'
              ) {
                throw new GroupChatError(
                  `Cannot delete group chat session "${sid}": unable to verify session ownership in the active persistence source.`,
                  'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
                  503,
                )
              }
            }
          }
          if (persistence && allowDurablePersistenceDelete) {
            assertDeletePersistenceSourceUnchanged()
            assertNoLiveEnteredAfterTeardown()
            if (typeof persistence.delete === 'function') {
              try {
                await persistence.delete(sid as SessionId)
              } catch (err) {
                if (!isSessionNotFoundError(err)) {
                  throw err
                }
              }
            } else if (typeof persistence.stat === 'function') {
              await ensureNoActivePersistenceWriter(persistence, sid)
              let snap:
                | { readonly location?: { readonly kind: string; readonly path: string } }
                | undefined
              try {
                snap = await persistence.stat(sid as SessionId)
              } catch (err) {
                if (!isSessionNotFoundError(err)) {
                  throw err
                }
              }
              const locPath = snap?.location?.path
              assertDeletePersistenceSourceUnchanged()
              assertNoLiveEnteredAfterTeardown()
              if (locPath && existsSync(locPath)) {
                const absLoc = resolve(locPath)
                const parentDir = dirname(absLoc)
                const parentName = basename(parentDir)
                const targetToRemove = matchesDedicatedSessionDirName(parentName, sid)
                  ? parentDir
                  : absLoc
                rmSync(targetToRemove, {
                  recursive: targetToRemove === parentDir,
                  force: true,
                  maxRetries: 3,
                  retryDelay: 60,
                })
              }
            }
          }

          // 5 & 6. R4-P1-01 & R5-P0-01: Execute ALL shared SID-keyed cleanup strictly when the persistence
          //        source generation & identity are STILL unchanged!
          const currentPersistenceAfter = getSessionPersistenceSvc()
          const currentPersistenceIdAfter = currentPersistenceAfter
            ? unwrapServiceIdentity(currentPersistenceAfter)
            : undefined
          const sameSourceAfterDelete =
            !disposed &&
            persistenceSourceGeneration === deleteSourceGen &&
            getPersistedIndexSource() === deleteSourceIdentity &&
            currentPersistenceIdAfter === deletePersistenceIdentity

          if (sameSourceAfterDelete) {
            bumpDeleteGeneration(sid)
            bumpRoomRecordVersion(sid)
            pendingInMemoryDeleteIds.delete(sid)
            clearPendingHumanSpeakersForSession(sid)
            orchestrator.cleanupSession(sid)
            groupsBySessionId.delete(sid)
            persistedScannedRevisions.delete(sid)
            nonGroupSessionIds.delete(sid)
            if (ownedSessionData.get(sid)?.sourceGen === deleteSourceGen) {
              ownedSessionData.delete(sid)
            }
            failedInitGroupErrors.delete(sid)
            pendingVisionProbes.delete(sid)
            visionProbeRevision.delete(sid)
            lastObservedSystemTokensBySessionId.delete(sid)
            pendingWakeOnIdle.delete(sid)
            groupPreStepWakeCandidates.delete(sid)
            activeCompactions.delete(sid)
            pendingRetryAdmissions.delete(sid)
            activeRetries.delete(sid)
            lastExternalAgentErrors.delete(sid)
            if (
              teardownTargetAgent &&
              capturedExternalAgentDisposers.get(sid)?.agent === teardownTargetAgent
            ) {
              capturedExternalAgentDisposers.delete(sid)
            }
            if (
              teardownTargetAgent &&
              capturedExternalAgentDetachers.get(sid)?.agent === teardownTargetAgent
            ) {
              capturedExternalAgentDetachers.delete(sid)
            }
            if (
              teardownTargetSession &&
              capturedExternalSessionDetachers.get(sid)?.session === teardownTargetSession
            ) {
              capturedExternalSessionDetachers.delete(sid)
            }
            emitRoomEvent(sid, { type: 'room_deleted', sessionId: sid })
            webBridge?.closeRoomSubscribers(sid)
            emitChange()
            shouldReconcileSearchAfterMutex = true
          }

          return { deleted: true, sessionId: sid }
        } catch (err) {
          // R5-P1-03: Release our delete lock FIRST so re-verifying/hydrating a newly restored live
          // session (e.g. an ordinary single chat) evicts stale group cache BEFORE `emitChange()` runs!
          releaseDeleteLock()
          if (
            !disposed &&
            getDeleteGeneration(sid) === myDeleteGen &&
            persistenceSourceGeneration === deleteSourceGen
          ) {
            const stillLive = lookupLiveSession(sid)
            if (stillLive) {
              const verifiedLive = ensureGroupRecord(stillLive)
              if (verifiedLive && verifiedLive.groupId === targetGroupId) {
                verifiedLive.state = 'loaded'
                groupsBySessionId.set(sid, verifiedLive)
              }
            } else if (
              !sawExplicitNotGroup &&
              (rec.persisted || persistence !== undefined) &&
              rec.persistedVerifiedAtGeneration === deleteSourceGen &&
              rec.groupId === targetGroupId
            ) {
              rec.state = 'indexed'
              rec.indexedSourceGeneration = deleteSourceGen
              groupsBySessionId.set(sid, rec)
            } else if (lookupLiveAgent(sid) !== undefined) {
              if (
                ownedGroupAgents.get(sid)?.agent === lookupLiveAgent(sid) ||
                tearingDownOwnedAgents.has(lookupLiveAgent(sid)!) ||
                lookupLiveAgent(sid) instanceof GroupSessionAgent
              ) {
                pendingInMemoryDeleteIds.add(sid)
              }
            } else {
              pendingInMemoryDeleteIds.delete(sid)
              const cur = groupsBySessionId.get(sid)
              if (!cur || cur.groupId === targetGroupId) {
                groupsBySessionId.delete(sid)
                bumpRoomRecordVersion(sid)
                emitRoomEvent(sid, { type: 'room_deleted', sessionId: sid })
                webBridge?.closeRoomSubscribers(sid)
              }
            }
            emitChange()
          }
          throw err
        } finally {
          releaseDeleteLock()
        }
      } finally {
        deleteWatch.release()
      }
    })().finally(() => {
      if (pendingRoomDeletes.get(sid) === deleteEntry) {
        pendingRoomDeletes.delete(sid)
      }
    })

    deleteEntry = {
      sourceIdentity: deleteSourceIdentity,
      sourceGen: deleteSourceGen,
      ...(requiredLiveSession ? { targetSession: requiredLiveSession } : {}),
      promise: deletePromise,
    }
    pendingRoomDeletes.set(sid, deleteEntry)
    const result = await deletePromise

    // R5-P2-01: Run optional search index reconciliation OUTSIDE `pendingRoomDeletes` mutex with a
    // bounded timeout so a hung `sessionQuery.searchSessions` can NEVER block subsequent deletes on a new source!
    if (
      shouldReconcileSearchAfterMutex &&
      !disposed &&
      persistenceSourceGeneration === deleteSourceGen
    ) {
      const sessionQuery = getSessionQuerySvc()
      if (sessionQuery?.searchSessions) {
        let reconcileTimer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            sessionQuery
              .searchSessions({
                query: 'apsis_group_delete_reconcile_probe',
                limit: 1,
              })
              .catch(() => undefined),
            new Promise<void>(resolveTimeout => {
              reconcileTimer = setTimeout(resolveTimeout, 200)
              if (typeof reconcileTimer === 'object' && typeof reconcileTimer.unref === 'function') {
                reconcileTimer.unref()
              }
            }),
          ])
        } finally {
          if (reconcileTimer !== undefined) {
            clearTimeout(reconcileTimer)
          }
        }
      }
    }

    return result
  }

  const buildRunContextForRecord = (
    session: Session,
    rec: InternalGroupRecord,
  ): {
    readonly session: Session
    readonly groupId: string
    readonly topic: string
    readonly getLiveTopic: () => string
    readonly memberAgentIds: readonly string[]
    readonly getLiveMemberAgentIds: () => readonly string[]
    readonly maxRelayHops: number
    readonly routingMode: GroupRoutingMode
    readonly getLiveRoutingMode: () => GroupRoutingMode
    readonly memoryMode: GroupMemoryMode
    readonly hideHumanIdentity: boolean
    readonly getLiveHideHumanIdentity: () => boolean
    readonly getLiveHumanDisplayName: () => string
    readonly humanBio?: string
    readonly getLiveHumanBio: () => string | undefined
    readonly userPersonaId?: string
    readonly getLiveUserPersonaId: () => string | undefined
    readonly speakerByMessageId: Map<string, HistoricalSpeakerAttribution>
    readonly humanSpeakerByMessageId: Map<string, string>
  } => {
    const initialHuman = resolveEffectiveHumanIdentity(rec)
    return {
      session,
      groupId: rec.groupId,
      topic: rec.topic,
      getLiveTopic: () => (groupsBySessionId.get(rec.sessionId) ?? rec).topic,
      memberAgentIds: rec.memberAgentIds,
      getLiveMemberAgentIds: () => (groupsBySessionId.get(rec.sessionId) ?? rec).memberAgentIds,
      maxRelayHops: rec.maxRelayHops,
      routingMode: rec.routingMode,
      getLiveRoutingMode: () => (groupsBySessionId.get(rec.sessionId) ?? rec).routingMode,
      memoryMode: resolveEffectiveMemoryMode(rec),
      hideHumanIdentity: rec.hideHumanIdentity,
      getLiveHideHumanIdentity: () =>
        (groupsBySessionId.get(rec.sessionId) ?? rec).hideHumanIdentity,
      getLiveHumanDisplayName: () =>
        resolveEffectiveHumanIdentity(groupsBySessionId.get(rec.sessionId) ?? rec).displayName,
      ...(initialHuman.bio !== undefined ? { humanBio: initialHuman.bio } : {}),
      getLiveHumanBio: () =>
        resolveEffectiveHumanIdentity(groupsBySessionId.get(rec.sessionId) ?? rec).bio,
      ...(initialHuman.resolvedUserPersonaId !== null
        ? { userPersonaId: initialHuman.resolvedUserPersonaId }
        : {}),
      getLiveUserPersonaId: () =>
        resolveEffectiveHumanIdentity(groupsBySessionId.get(rec.sessionId) ?? rec)
          .resolvedUserPersonaId ?? undefined,
      speakerByMessageId: rec.speakerByMessageId,
      humanSpeakerByMessageId: rec.humanSpeakerByMessageId,
    }
  }

  const assertRoomAliveForSend = (
    sid: string,
    expectedSession: Session,
    expectedGen: number,
  ): InternalGroupRecord => {
    if (disposed) {
      throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
    }
    const currentRec = groupsBySessionId.get(sid)
    const currentSession = lookupLiveSession(sid)
    if (
      isDeletingInActiveSource(sid) ||
      getDeleteGeneration(sid) !== expectedGen ||
      !currentRec ||
      !currentSession ||
      currentSession !== expectedSession
    ) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    return currentRec
  }

  const sendGroupMessage = async (
    sessionOrId: Session | string,
    text: string,
    options?: {
      readonly customJudgeInvoker?: JudgeRouterInvoker
      readonly attachments?: readonly GroupSendAttachmentInput[]
    },
  ): Promise<RunGroupTurnResult> => {
    if (disposed) {
      throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
    }
    const sid = normalizeSessionId(sessionOrId)
    if (!sid || isDeletingInActiveSource(sid)) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    assertNoTearingDownOrStaleAgent(sid)
    const rec = ensureGroupRecord(sessionOrId)
    if (!rec || isDeletingInActiveSource(rec.sessionId)) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    const session = lookupLiveSession(sessionOrId)
    assertNoTearingDownOrStaleAgent(rec.sessionId, session)
    if (!session) {
      throw new GroupChatError(
        `Group chat session "${rec.sessionId}" is indexed on disk but not loaded in memory; open/resume it first.`,
        'APSIS_GROUP_NOT_LOADED',
        409,
      )
    }
    if (failedInitGroupErrors.has(rec.sessionId)) {
      throw failedInitGroupErrors.get(rec.sessionId)
    }

    const genBefore = getDeleteGeneration(rec.sessionId)
    const hasAttachments = options?.attachments !== undefined && options.attachments.length > 0
    const prepared = hasAttachments
      ? await buildUserMessageWithAttachments(session, { text, attachments: options.attachments })
      : (() => {
          const cleanText = assertNonEmptyString(text, 'text')
          return {
            userMessage: createUserMessage({
              content: [{ type: 'text', text: cleanText }],
              source: { kind: 'user' },
            }),
            triggerText: cleanText,
          }
        })()

    // P1-03: Re-verify the room is still alive and un-deleted/un-replaced after awaiting attachment storage
    const liveRec = assertRoomAliveForSend(rec.sessionId, session, genBefore)
    if (failedInitGroupErrors.has(liveRec.sessionId)) {
      throw failedInitGroupErrors.get(liveRec.sessionId)
    }
    assertNoTearingDownOrStaleAgent(liveRec.sessionId, session)

    const owned = ownedGroupAgents.get(liveRec.sessionId)
    if (owned && (tearingDownOwnedAgents.has(owned.agent) || owned.agent.session !== session)) {
      throw new GroupChatError(
        `Group chat session "${liveRec.sessionId}" is still finishing shutdown; retry shortly.`,
        'APSIS_GROUP_BUSY',
        409,
      )
    }

    // P1-14 + D3-25: Capture effective human persona ONLY after all synchronous pre-checks succeed,
    // and clean it up on failure if never consumed.
    const preparedMsgId = String(prepared.userMessage.id)
    capturePendingHumanSpeaker(liveRec, prepared.userMessage)

    let result: RunGroupTurnResult
    try {
      if (owned) {
        result = await owned.agent.sendUserMessage(prepared.userMessage, options)
      } else {
        const liveAgent = lookupLiveAgent(liveRec.sessionId)
        if (liveAgent) {
          // P3R3-P0-01: Never bypass a live `ReactLoopAgent` by writing `turn/start` directly;
          // route through `liveAgent.followup()` so turn ownership stays strictly singular.
          const msg = prepared.userMessage
          const turnResultPromise = new Promise<RunGroupTurnResult>((resolveResult, rejectResult) => {
            pendingExternalTurnResults.set(String(msg.id), {
              sessionId: liveRec.sessionId,
              resolve: resolveResult,
              reject: rejectResult,
              ...(options?.customJudgeInvoker
                ? { customJudgeInvoker: options.customJudgeInvoker }
                : {}),
            })
          })
          liveAgent.followup(msg)
          result = await turnResultPromise
          // Wait for the outer `ReactLoopAgent` to commit `turn/end` and settle before returning
          // so immediate subsequent `enqueueGroupMessage` / flush calls see the closed boundary.
          await liveAgent.whenIdle()
        } else {
          result = await orchestrator.runHumanTurn(
            buildRunContextForRecord(session, liveRec),
            prepared.triggerText,
            {
              appendHumanMessage: true,
              prebuiltUserMessage: prepared.userMessage,
              ...(options?.customJudgeInvoker
                ? { customJudgeInvoker: options.customJudgeInvoker }
                : {}),
            },
          )
        }
      }
    } catch (err) {
      pendingHumanSpeakerByMessageId.delete(preparedMsgId)
      throw err
    }
    await flushSessionSafe(session)
    return result
  }

  const enqueuePreparedUserMessage = (
    rec: InternalGroupRecord,
    session: Session,
    userMessage: UserMessage,
    triggerText: string,
    options?: {
      readonly customJudgeInvoker?: JudgeRouterInvoker
    },
  ): EnqueuedGroupTurnResult => {
    if (disposed) {
      throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
    }
    if (isDeletingInActiveSource(rec.sessionId) || lookupLiveSession(session) !== session) {
      throw new GroupChatError(
        `Group chat session "${rec.sessionId}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    if (failedInitGroupErrors.has(rec.sessionId)) {
      throw failedInitGroupErrors.get(rec.sessionId)
    }
    assertNoTearingDownOrStaleAgent(rec.sessionId, session)

    const owned = ownedGroupAgents.get(rec.sessionId)
    if (owned && (tearingDownOwnedAgents.has(owned.agent) || owned.agent.session !== session)) {
      throw new GroupChatError(
        `Group chat session "${rec.sessionId}" is still finishing shutdown; retry shortly.`,
        'APSIS_GROUP_BUSY',
        409,
      )
    }

    // P1-14 + D3-25: Capture effective human persona ONLY after synchronous validation passes,
    // and roll back the pending entry if enqueueing throws synchronously.
    const msgId = String(userMessage.id)
    capturePendingHumanSpeaker(rec, userMessage)

    try {
      if (owned) {
        const started = owned.agent.enqueueUserMessage(userMessage, options)
        return {
          accepted: true,
          sessionId: rec.sessionId,
          turn: started.turn,
          mode: 'agent',
        }
      }
    } catch (err) {
      pendingHumanSpeakerByMessageId.delete(msgId)
      throw err
    }

    const liveAgent = lookupLiveAgent(rec.sessionId)
    if (liveAgent) {
      const predictedTurn = computeNextTurnNumber(session) + liveAgent.inbox.nextTurn.length
      if (options?.customJudgeInvoker) {
        pendingExternalTurnResults.set(String(userMessage.id), {
          sessionId: rec.sessionId,
          resolve: () => {},
          reject: err => {
            reportError('group-chat:send-message-async', err)
          },
          customJudgeInvoker: options.customJudgeInvoker,
        })
      }
      liveAgent.followup(userMessage)
      return {
        accepted: true,
        sessionId: rec.sessionId,
        turn: predictedTurn,
        mode: 'agent',
      }
    }

    const started = orchestrator.startHumanTurnAsync(
      buildRunContextForRecord(session, rec),
      triggerText,
      {
        appendHumanMessage: true,
        prebuiltUserMessage: userMessage,
        ...(options?.customJudgeInvoker ? { customJudgeInvoker: options.customJudgeInvoker } : {}),
        onSettled: () => {
          void flushSessionSafe(session)
        },
      },
    )
    return {
      accepted: true,
      sessionId: rec.sessionId,
      turn: started.turn,
      mode: 'direct',
    }
  }

  const enqueueGroupMessage = (
    sessionOrId: Session | string,
    text: string,
    options?: {
      readonly customJudgeInvoker?: JudgeRouterInvoker
    },
  ): EnqueuedGroupTurnResult => {
    if (disposed) {
      throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
    }
    const cleanText = assertNonEmptyString(text, 'text')
    const sid = normalizeSessionId(sessionOrId)
    if (!sid || isDeletingInActiveSource(sid)) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    assertNoTearingDownOrStaleAgent(sid)
    const rec = ensureGroupRecord(sessionOrId)
    if (!rec || isDeletingInActiveSource(rec.sessionId)) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    const session = lookupLiveSession(sessionOrId)
    assertNoTearingDownOrStaleAgent(rec.sessionId, session)
    if (!session) {
      throw new GroupChatError(
        `Group chat session "${rec.sessionId}" is indexed on disk but not loaded in memory; open/resume it first.`,
        'APSIS_GROUP_NOT_LOADED',
        409,
      )
    }
    const userMessage = createUserMessage({
      content: [{ type: 'text', text: cleanText }],
      source: { kind: 'user' },
    })
    return enqueuePreparedUserMessage(rec, session, userMessage, cleanText, options)
  }

  const enqueueGroupMessageAsync = async (
    sessionOrId: Session | string,
    input: {
      readonly text?: string
      readonly attachments?: readonly GroupSendAttachmentInput[]
      readonly customJudgeInvoker?: JudgeRouterInvoker
    },
  ): Promise<EnqueuedGroupTurnResult> => {
    if (disposed) {
      throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
    }
    const sid = normalizeSessionId(sessionOrId)
    if (!sid || isDeletingInActiveSource(sid)) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    assertNoTearingDownOrStaleAgent(sid)
    const rec = ensureGroupRecord(sessionOrId)
    if (!rec || isDeletingInActiveSource(rec.sessionId)) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    const session = lookupLiveSession(sessionOrId)
    assertNoTearingDownOrStaleAgent(rec.sessionId, session)
    if (!session) {
      throw new GroupChatError(
        `Group chat session "${rec.sessionId}" is indexed on disk but not loaded in memory; open/resume it first.`,
        'APSIS_GROUP_NOT_LOADED',
        409,
      )
    }
    if (failedInitGroupErrors.has(rec.sessionId)) {
      throw failedInitGroupErrors.get(rec.sessionId)
    }
    const genBefore = getDeleteGeneration(rec.sessionId)
    const prepared = await buildUserMessageWithAttachments(session, {
      ...(input.text === undefined ? {} : { text: input.text }),
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
    })
    // P1-03: Re-verify room liveness & deletion generation after awaiting attachment storage
    const liveRec = assertRoomAliveForSend(rec.sessionId, session, genBefore)
    return enqueuePreparedUserMessage(
      liveRec,
      session,
      prepared.userMessage,
      prepared.triggerText,
      input.customJudgeInvoker ? { customJudgeInvoker: input.customJudgeInvoker } : undefined,
    )
  }

  interface ReconstructedRetryContext {
    readonly triggerText: string
    readonly triggerMessageId?: string
    readonly historyMessages?: readonly Message[]
    readonly humanDisplayName?: string
    readonly humanSpeakerByMessageId?: ReadonlyMap<string, string>
    readonly hideHumanIdentity?: boolean
    readonly humanBio?: string | null
    readonly userPersonaId?: string | null
    readonly topic?: string
  }

  const extractUserMessagePlainTrigger = (msg: UserMessage): string => {
    const parts: string[] = []
    let hasNonText = false
    for (const block of msg.content) {
      if (block.type === 'text' && block.text.trim().length > 0) {
        parts.push(block.text.trim())
      } else if (block.type === 'image' || block.type === 'file') {
        hasNonText = true
      }
    }
    return parts.join('\n').trim() || (hasNonText ? '[attachment]' : '')
  }

  /**
   * Reconstruct the exact historical model context boundary for `retry_speaker` (`A-P1-04`, `R2-P1-01`, `R2-P2-03`):
   * - Walks `retryOfMessageId` chains strictly back to the initial failed reply, failing closed
   *   with `409 APSIS_GROUP_RETRY_UNAVAILABLE` on any missing parent or cycle.
   * - Replays DSH surface `append` / `replace` transitions strictly over `seq < rootFailedSeq`,
   *   preserving the original prompt, attachments, and historical human identity (`displayName`,
   *   `humanBio`, `userPersonaId`, `hideHumanIdentity`) without mixing in later-switched identities.
   * - Fails closed with `409 APSIS_GROUP_RETRY_UNAVAILABLE` if the original message or turn
   *   prompt was truncated/compacted out and can no longer be faithfully reconstructed.
   */
  const reconstructRetryContext = (
    session: Session,
    rec: InternalGroupRecord,
    retryOfMessageId: string | undefined,
  ): ReconstructedRetryContext => {
    const events = readSessionEventsSafe(session)

    if (retryOfMessageId !== undefined) {
      // R2-P2-03: Walk `retryOfMessageId` strictly; reject cycles or missing parent links with 409!
      let rootFailedMessageId = retryOfMessageId
      const visited = new Set<string>()
      while (true) {
        if (visited.has(rootFailedMessageId)) {
          throw new GroupChatError(
            `Retry attribution chain for message "${retryOfMessageId}" contains a cycle and cannot be reconstructed.`,
            'APSIS_GROUP_RETRY_UNAVAILABLE',
            409,
          )
        }
        visited.add(rootFailedMessageId)
        const attr = rec.speakerAttributions.get(rootFailedMessageId)
        if (!attr) {
          throw new GroupChatError(
            `Original failed message "${rootFailedMessageId}" is missing from attribution history and cannot be retried.`,
            'APSIS_GROUP_RETRY_UNAVAILABLE',
            409,
          )
        }
        const parentId = attr.retryOfMessageId?.trim()
        if (!parentId) {
          break
        }
        if (!rec.speakerAttributions.has(parentId)) {
          throw new GroupChatError(
            `Original failed message "${parentId}" referenced by "${rootFailedMessageId}" is missing and cannot be retried.`,
            'APSIS_GROUP_RETRY_UNAVAILABLE',
            409,
          )
        }
        rootFailedMessageId = parentId
      }

      const rootFailedEvent = events.find(
        ev => ev.type === 'assistant/message' && String(ev.data.message.id) === rootFailedMessageId,
      )
      if (!rootFailedEvent || rootFailedEvent.type !== 'assistant/message') {
        throw new GroupChatError(
          `Original failed message "${rootFailedMessageId}" is no longer available in session history and cannot be retried.`,
          'APSIS_GROUP_RETRY_UNAVAILABLE',
          409,
        )
      }

      const rootFailedSeq = Number(rootFailedEvent.seq)
      const rootFailedTurn =
        typeof rootFailedEvent.data.turn === 'number' ? rootFailedEvent.data.turn : undefined
      const rootFailedStep =
        typeof (rootFailedEvent.data as { readonly step?: unknown }).step === 'number'
          ? (rootFailedEvent.data as { readonly step?: number }).step
          : undefined

      // Locate the persisted `turn-speaker` envelope for `rootFailedMessageId` (written right after
      // `assistant/message` at `seq > rootFailedSeq`) to read its frozen `effectiveHumanIdentity`
      // (`R3-P1-01`) and targeted `triggerMessageId` (`R3-P2-03`).
      let rootSpeakerEnvelope: GroupTurnSpeakerEnvelope | undefined
      for (const ev of events) {
        const pluginRec = pluginRecordOf(ev)
        if (pluginRec && pluginRec.type === 'plugin:apsis-group-chat/turn-speaker' && pluginRec.data) {
          const sp = pluginRec.data as GroupTurnSpeakerEnvelope
          if (sp.messageId === rootFailedMessageId) {
            rootSpeakerEnvelope = sp
          }
        }
      }
      const recordedTriggerMessageId =
        typeof rootSpeakerEnvelope?.triggerMessageId === 'string' &&
        rootSpeakerEnvelope.triggerMessageId.trim().length > 0
          ? rootSpeakerEnvelope.triggerMessageId.trim()
          : undefined

      // Replay DSH surface ops strictly up to `< rootFailedSeq` so later turns and later compactions
      // are completely excluded while any earlier compactions before `rootFailedSeq` still apply.
      const surfaceSeqs: number[] = []
      const eventBySeq = new Map<number, SessionEvent>()
      const prefixHumanSpeakerByMessageId = new Map<string, string>()
      const prefixHumanSpeakerMeta = new Map<
        string,
        { readonly displayName: string; readonly personaId: string | null }
      >()
      const roomConfigAtUserSeq = new Map<
        number,
        {
          readonly hideHumanIdentity: boolean
          readonly roomHumanBio?: string
          readonly roomUserPersonaId?: string
        }
      >()
      let currentTurn: number | null = null
      let exactTurnUserSeq: number | undefined
      let recordedTriggerSeq: number | undefined
      let historicalHideHumanIdentity = false
      let historicalRoomHumanBio: string | undefined
      let historicalRoomUserPersonaId: string | undefined
      let historicalRoomTopic = ''
      let topicAtFailedStepStart: string | undefined

      for (const ev of events) {
        const evSeq = Number(ev.seq)
        if (evSeq >= rootFailedSeq) break
        eventBySeq.set(evSeq, ev)

        if (ev.type === 'turn/start' && typeof ev.data.turn === 'number') {
          currentTurn = ev.data.turn
        } else if (ev.type === 'turn/end') {
          currentTurn = null
        } else if (ev.type === 'step/start') {
          const stepTurn = (ev.data as { readonly turn?: unknown }).turn
          const stepNum = (ev.data as { readonly step?: unknown }).step
          if (
            (rootFailedTurn === undefined || stepTurn === rootFailedTurn) &&
            (rootFailedStep === undefined || stepNum === rootFailedStep)
          ) {
            topicAtFailedStepStart = historicalRoomTopic
          }
        }

        const pluginRec = pluginRecordOf(ev)
        if (pluginRec && pluginRec.type === 'plugin:apsis-group-chat/session' && pluginRec.data) {
          const env = pluginRec.data as GroupSessionEnvelope
          historicalHideHumanIdentity = Boolean(env.hideHumanIdentity)
          historicalRoomTopic = typeof env.topic === 'string' ? env.topic.trim() : ''
          historicalRoomHumanBio =
            typeof env.humanBio === 'string' && env.humanBio.trim()
              ? env.humanBio.trim()
              : undefined
          historicalRoomUserPersonaId =
            typeof env.userPersonaId === 'string' && env.userPersonaId.trim()
              ? env.userPersonaId.trim()
              : undefined
        } else if (
          pluginRec &&
          pluginRec.type === 'plugin:apsis-group-chat/roster-updated' &&
          pluginRec.data
        ) {
          const upd = pluginRec.data as GroupRosterUpdatedEnvelope
          if (typeof upd.hideHumanIdentity === 'boolean') {
            historicalHideHumanIdentity = upd.hideHumanIdentity
          }
          if (typeof upd.topic === 'string') {
            historicalRoomTopic = upd.topic.trim()
          }
          if (typeof upd.humanBio === 'string') {
            historicalRoomHumanBio = upd.humanBio.trim() || undefined
          }
          if (typeof upd.userPersonaId === 'string') {
            historicalRoomUserPersonaId = upd.userPersonaId.trim() || undefined
          }
        } else if (
          pluginRec &&
          pluginRec.type === 'plugin:apsis-group-chat/human-speaker' &&
          pluginRec.data
        ) {
          const hs = pluginRec.data as GroupHumanSpeakerEnvelope
          if (hs.messageId && typeof hs.displayName === 'string' && hs.displayName.trim().length > 0) {
            const cleanName = hs.displayName.trim()
            prefixHumanSpeakerByMessageId.set(hs.messageId, cleanName)
            prefixHumanSpeakerMeta.set(hs.messageId, {
              displayName: cleanName,
              personaId:
                typeof hs.personaId === 'string' && hs.personaId.trim().length > 0
                  ? hs.personaId.trim()
                  : null,
            })
          }
        }

        const surfaceOp = (
          ev as {
            readonly surfaceOp?:
              | 'append'
              | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }
          }
        ).surfaceOp
        if (surfaceOp === 'append') {
          surfaceSeqs.push(evSeq)
        } else if (surfaceOp && typeof surfaceOp === 'object' && surfaceOp.op === 'replace') {
          const startIdx = surfaceSeqs.indexOf(Number(surfaceOp.startSeq))
          const endIdx = surfaceSeqs.indexOf(Number(surfaceOp.endSeq))
          if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
            surfaceSeqs.splice(startIdx, endIdx - startIdx + 1, evSeq)
          } else {
            surfaceSeqs.push(evSeq)
          }
        }

        if (ev.type === 'user/message' && isPublicGroupUserMessage(ev.data)) {
          roomConfigAtUserSeq.set(evSeq, {
            hideHumanIdentity: historicalHideHumanIdentity,
            ...(historicalRoomHumanBio !== undefined
              ? { roomHumanBio: historicalRoomHumanBio }
              : {}),
            ...(historicalRoomUserPersonaId !== undefined
              ? { roomUserPersonaId: historicalRoomUserPersonaId }
              : {}),
          })
          if (rootFailedTurn !== undefined && currentTurn === rootFailedTurn) {
            exactTurnUserSeq = evSeq
          }
          if (recordedTriggerMessageId !== undefined && String(ev.data.id) === recordedTriggerMessageId) {
            recordedTriggerSeq = evSeq
          }
        }
      }

      // R3-P2-03: Require EITHER the exact same-turn user prompt OR an explicitly recorded
      // `triggerMessageId` from a legitimate targeted retry, strictly surviving in `surfaceSeqs`.
      // Corrupted histories (missing `turn/start` and missing `triggerMessageId`) or compacted
      // original prompts MUST fail closed with `409 APSIS_GROUP_RETRY_UNAVAILABLE`.
      const surfaceSeqSet = new Set(surfaceSeqs)
      const resolvedTriggerSeq =
        exactTurnUserSeq !== undefined ? exactTurnUserSeq : recordedTriggerSeq
      if (resolvedTriggerSeq === undefined || !surfaceSeqSet.has(resolvedTriggerSeq)) {
        throw new GroupChatError(
          'Original turn prompt was compacted away or is missing from session history and cannot be reconstructed.',
          'APSIS_GROUP_RETRY_UNAVAILABLE',
          409,
        )
      }

      const historyMessages: Message[] = []
      let resolvedTriggerText = ''
      let resolvedTriggerMsgId: string | undefined
      let publicUserCount = 0

      for (const seq of surfaceSeqs) {
        const ev = eventBySeq.get(seq)
        if (!ev) continue
        if (ev.type === 'user/message') {
          historyMessages.push(ev.data)
          if (isPublicGroupUserMessage(ev.data)) {
            publicUserCount += 1
            if (seq === resolvedTriggerSeq) {
              const extracted = extractUserMessagePlainTrigger(ev.data)
              if (extracted) {
                resolvedTriggerText = extracted
                resolvedTriggerMsgId = String(ev.data.id)
              }
            }
          }
        } else if (ev.type === 'assistant/message') {
          historyMessages.push(ev.data.message)
        } else if (ev.type === 'tool/result') {
          historyMessages.push(ev.data.message)
        }
      }

      if (publicUserCount === 0 || !resolvedTriggerText || !resolvedTriggerMsgId) {
        throw new GroupChatError(
          'Original turn context is no longer available after compaction and cannot be retried.',
          'APSIS_GROUP_RETRY_UNAVAILABLE',
          409,
        )
      }

      const resolvedHistoricalTopic =
        typeof rootSpeakerEnvelope?.effectiveTopic === 'string'
          ? rootSpeakerEnvelope.effectiveTopic.trim()
          : (topicAtFailedStepStart ?? historicalRoomTopic)

      // R3-P1-01: Prefer the frozen `effectiveHumanIdentity` snapshot persisted when the original
      // speaker request was actually built (never querying mutable live `getUserPersona(...)` or
      // post-request `roster-updated` events).
      const frozenIdentity = rootSpeakerEnvelope?.effectiveHumanIdentity
      if (
        frozenIdentity &&
        typeof frozenIdentity.displayName === 'string' &&
        typeof frozenIdentity.hideHumanIdentity === 'boolean'
      ) {
        return {
          triggerText: resolvedTriggerText,
          triggerMessageId: resolvedTriggerMsgId,
          historyMessages,
          humanDisplayName: frozenIdentity.displayName.trim() || getHumanDisplayName(),
          humanSpeakerByMessageId: prefixHumanSpeakerByMessageId,
          hideHumanIdentity: frozenIdentity.hideHumanIdentity,
          humanBio:
            typeof frozenIdentity.bio === 'string' && frozenIdentity.bio.trim().length > 0
              ? frozenIdentity.bio.trim()
              : null,
          userPersonaId:
            typeof frozenIdentity.personaId === 'string' && frozenIdentity.personaId.trim().length > 0
              ? frozenIdentity.personaId.trim()
              : null,
          topic: resolvedHistoricalTopic,
        }
      }

      // Legacy fallback (pre-R3 records without `effectiveHumanIdentity`): reconstruct strictly
      // from `<= resolvedTriggerSeq` room settings & immutable `human-speaker` metadata; never
      // read live mutable `getUserPersona(...)` so untrusted/missing `bio` is explicitly `null`.
      const cfgAtTrigger = roomConfigAtUserSeq.get(resolvedTriggerSeq)
      const triggerHumanMeta = prefixHumanSpeakerMeta.get(resolvedTriggerMsgId)
      const historicalUserPersonaId =
        triggerHumanMeta !== undefined
          ? triggerHumanMeta.personaId
          : (cfgAtTrigger?.roomUserPersonaId ?? null)
      const historicalHumanDisplayName =
        triggerHumanMeta?.displayName ||
        prefixHumanSpeakerByMessageId.get(resolvedTriggerMsgId) ||
        getHumanDisplayName()
      const historicalHumanBio: string | null = cfgAtTrigger?.roomHumanBio ?? null
      const historicalHideHumanIdentityAtTrigger = cfgAtTrigger?.hideHumanIdentity ?? false

      return {
        triggerText: resolvedTriggerText,
        triggerMessageId: resolvedTriggerMsgId,
        historyMessages,
        humanDisplayName: historicalHumanDisplayName,
        humanSpeakerByMessageId: prefixHumanSpeakerByMessageId,
        hideHumanIdentity: historicalHideHumanIdentityAtTrigger,
        humanBio: historicalHumanBio,
        userPersonaId: historicalUserPersonaId,
        topic: resolvedHistoricalTopic,
      }
    }

    // Targeted retry without a specific failed message: retry against latest live surface
    let latestText = ''
    let latestTriggerMessageId: string | undefined
    for (const msg of session.deriveMessages()) {
      if (msg.role === 'user' && isPublicGroupUserMessage(msg)) {
        const extracted = extractUserMessagePlainTrigger(msg)
        if (extracted) {
          latestText = extracted
          latestTriggerMessageId = String(msg.id)
        }
      }
    }
    if (!latestText || !latestTriggerMessageId) {
      throw new GroupChatError(
        'No public user message is available to retry against in this group session.',
        'APSIS_GROUP_BAD_REQUEST',
        400,
      )
    }
    return { triggerText: latestText, triggerMessageId: latestTriggerMessageId }
  }

  const startRetryGroupSpeaker = async (
    sessionOrId: Session | string,
    options?: {
      readonly messageId?: string
      readonly agentId?: string
    },
  ): Promise<{
    readonly receipt: EnqueuedGroupRetryResult
    readonly promise: Promise<RunGroupTurnResult>
  }> => {
    if (disposed) {
      throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
    }
    const sid = normalizeSessionId(sessionOrId)
    if (!sid) {
      throw new GroupChatError(
        'Invalid "sessionId": expected a non-empty string.',
        'APSIS_GROUP_BAD_REQUEST',
        400,
      )
    }
    // R4-P0-01: Preserve exact `Session` handle identity before string lookup or cold auto-wake.
    const requiredHandle = assertLiveSessionHandleMatches(sessionOrId, sid)
    const requestedMessageId =
      options?.messageId === undefined
        ? undefined
        : assertNonEmptyString(options.messageId, 'messageId')
    const requestedAgentId =
      options?.agentId === undefined ? undefined : assertNonEmptyString(options.agentId, 'agentId')

    if (isDeletingInActiveSource(sid)) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    if (pendingRetryAdmissions.has(sid) || activeRetries.has(sid)) {
      throw new GroupChatError(
        `Group chat session "${sid}" is currently busy; wait for the active turn to finish or stop the relay before retrying.`,
        'APSIS_GROUP_BUSY',
        409,
      )
    }
    assertNoTearingDownOrStaleAgent(sid, requiredHandle?.session)

    pendingRetryAdmissions.add(sid)
    try {
      let liveSession = requiredHandle
        ? lookupLiveSession(requiredHandle.session)
        : lookupLiveSession(sid)
      if (!liveSession) {
        if (requiredHandle) {
          throw new GroupChatError(
            `Group chat session "${sid}" was not found.`,
            'APSIS_GROUP_NOT_FOUND',
            404,
          )
        }
        // Auto-wake cold indexed rooms so retrying from history works seamlessly without a prior open_group.
        await openGroupSession(sid)
        liveSession = lookupLiveSession(sid)
      }
      if (disposed) {
        throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
      }
      const rec = requiredHandle ? ensureGroupRecord(requiredHandle.session) : ensureGroupRecord(sid)
      if (
        !rec ||
        !liveSession ||
        isDeletingInActiveSource(sid) ||
        (requiredHandle &&
          (liveSession !== requiredHandle.session || rec.groupId !== requiredHandle.rec.groupId))
      ) {
        throw new GroupChatError(
          `Group chat session "${sid}" was not found.`,
          'APSIS_GROUP_NOT_FOUND',
          404,
        )
      }
      if (failedInitGroupErrors.has(sid)) {
        throw failedInitGroupErrors.get(sid)
      }
      assertNoTearingDownOrStaleAgent(sid, liveSession)

      const relayState = orchestrator.getRelayState(sid)
      const owned = ownedGroupAgents.get(sid)
      const liveAgent = owned ? undefined : lookupLiveAgent(sid)
      if (
        activeCompactions.has(sid) ||
        activeRetries.has(sid) ||
        relayState.thinkingAgentId !== null ||
        relayState.queuedAgentIds.length > 0 ||
        relayState.phase !== 'idle' ||
        orchestrator.isSessionBusy(sid) ||
        owned?.agent.hasActiveOrPendingWork() ||
        liveAgent?.status === 'running' ||
        (liveAgent !== undefined &&
          (liveAgent.inbox.nextTurn.length > 0 || liveAgent.inbox.nextStep.length > 0))
      ) {
        throw new GroupChatError(
          `Group chat session "${sid}" is currently busy; wait for the active turn to finish or stop the relay before retrying.`,
          'APSIS_GROUP_BUSY',
          409,
        )
      }

      let targetAgentId: string
      let retryOfMessageId: string | undefined

      if (requestedMessageId !== undefined) {
        const attr = rec.speakerAttributions.get(requestedMessageId)
        if (!attr) {
          throw new GroupChatError(
            `Message "${requestedMessageId}" was not found in group session "${sid}".`,
            'APSIS_GROUP_BAD_REQUEST',
            400,
          )
        }
        if (!attr.error) {
          throw new GroupChatError(
            `Message "${requestedMessageId}" did not fail and cannot be retried as a failed reply.`,
            'APSIS_GROUP_BAD_REQUEST',
            400,
          )
        }
        if (requestedAgentId !== undefined && requestedAgentId !== attr.agentId) {
          throw new GroupChatError(
            `Provided agentId "${requestedAgentId}" does not match failed message speaker "${attr.agentId}".`,
            'APSIS_GROUP_BAD_REQUEST',
            400,
          )
        }
        targetAgentId = attr.agentId
        retryOfMessageId = attr.messageId
      } else if (requestedAgentId !== undefined) {
        targetAgentId = requestedAgentId
        const failedForAgent = [...rec.speakerAttributions.values()]
          .reverse()
          .find(a => a.agentId === requestedAgentId && a.error)
        if (failedForAgent) {
          retryOfMessageId = failedForAgent.messageId
        }
      } else {
        const latestFailed = [...rec.speakerAttributions.values()].reverse().find(a => a.error)
        if (!latestFailed) {
          throw new GroupChatError(
            'No failed speaker reply found to retry in this group session.',
            'APSIS_GROUP_BAD_REQUEST',
            400,
          )
        }
        targetAgentId = latestFailed.agentId
        retryOfMessageId = latestFailed.messageId
      }

      // A-P1-06: Verify both roster membership AND real partner profile existence at admission
      // AND again right before execution (never fall back to placeholder member / default model).
      const assertTargetSpeakerEligible = (): void => {
        const liveRec = groupsBySessionId.get(sid) ?? rec
        if (!liveRec.memberAgentIds.includes(targetAgentId)) {
          throw new GroupChatError(
            `Agent "${targetAgentId}" is no longer a member of group session "${sid}".`,
            'APSIS_GROUP_BAD_REQUEST',
            400,
          )
        }
        if (!getProfileSvc().getProfile(targetAgentId)) {
          throw new GroupChatError(
            `Agent profile "${targetAgentId}" no longer exists and cannot be retried.`,
            'APSIS_GROUP_BAD_REQUEST',
            400,
          )
        }
      }
      assertTargetSpeakerEligible()

      // A-P1-04: Reconstruct exact original-turn model context boundary up front
      const retryContext = reconstructRetryContext(liveSession, rec, retryOfMessageId)
      const predictedTurn = computeNextTurnNumber(liveSession)

      activeRetries.add(sid)
      const setRetryPending = (): void => {
        if (retryOfMessageId) {
          orchestrator.setPendingRetryMessageIds(sid, [retryOfMessageId])
        }
      }
      const clearRetryPending = (): void => {
        if (retryOfMessageId) {
          orchestrator.setPendingRetryMessageIds(sid, [])
        }
      }
      // R3-P2-05: Record authoritative `pendingRetryMessageIds` upon admission BEFORE returning `{ accepted: true }`.
      setRetryPending()
      let retryMessageCommitted = false
      let retryErrorEmitted = false
      let terminalSignalSent = false

      const notifyPreCommitRetryTermination = (err?: unknown): void => {
        if (terminalSignalSent || retryMessageCommitted || retryErrorEmitted || disposed) return
        terminalSignalSent = true
        const cancelled = err === undefined || isAbortLikeError(err)
        const rawCode =
          err instanceof GroupChatError
            ? err.code
            : (err as { readonly code?: unknown } | undefined)?.code
        const code = cancelled
          ? 'APSIS_GROUP_RETRY_CANCELLED'
          : typeof rawCode === 'string' && rawCode.trim().length > 0
            ? rawCode.trim()
            : 'GROUP_RETRY_ERROR'
        const message = cancelled
          ? err === undefined
            ? 'Retry was cancelled before a reply was produced.'
            : formatErrorMessage(err)
          : formatErrorMessage(err)
        emitRoomEvent(sid, {
          type: 'error',
          sessionId: sid,
          code,
          message,
          agentId: targetAgentId,
          ...(retryOfMessageId ? { retryOfMessageId } : {}),
        })
      }

      const buildRetryOrchestratorOptions = () => ({
        targetAgentId,
        triggerText: retryContext.triggerText,
        ...(retryContext.triggerMessageId ? { triggerMessageId: retryContext.triggerMessageId } : {}),
        ...(retryOfMessageId ? { retryOfMessageId } : {}),
        ...(retryContext.historyMessages !== undefined
          ? { historyMessagesOverride: retryContext.historyMessages }
          : {}),
        ...(retryContext.humanDisplayName !== undefined
          ? { humanDisplayNameOverride: retryContext.humanDisplayName }
          : {}),
        ...(retryContext.humanSpeakerByMessageId !== undefined
          ? { humanSpeakerByMessageIdOverride: retryContext.humanSpeakerByMessageId }
          : {}),
        ...(retryContext.hideHumanIdentity !== undefined
          ? { hideHumanIdentityOverride: retryContext.hideHumanIdentity }
          : {}),
        ...(retryContext.humanBio !== undefined
          ? { humanBioOverride: retryContext.humanBio }
          : {}),
        ...(retryContext.userPersonaId !== undefined
          ? { userPersonaIdOverride: retryContext.userPersonaId }
          : {}),
        ...(retryContext.topic !== undefined ? { topicOverride: retryContext.topic } : {}),
        validateSpeakerBeforeRun: assertTargetSpeakerEligible,
        onRetryMessageCommitted: () => {
          retryMessageCommitted = true
        },
        onRetryErrorEmitted: () => {
          retryErrorEmitted = true
        },
      })

      const executeOrchestratorRetry = async (
        signal?: AbortSignal,
        externalTurn?: ExternalTurnOwnership,
      ): Promise<RunGroupTurnResult> => {
        if (owned) {
          await owned.agent.waitReady(signal)
        }
        await waitForVisionProbe(sid, signal)
        assertTargetSpeakerEligible()
        const currentRec = groupsBySessionId.get(sid) ?? rec
        return await orchestrator.runSpeakerRetry(buildRunContextForRecord(liveSession, currentRec), {
          ...buildRetryOrchestratorOptions(),
          ...(owned?.agent ?? liveAgent ? { liveAgent: owned?.agent ?? liveAgent } : {}),
          ...(signal ? { signal } : {}),
          ...(externalTurn ? { externalTurn } : {}),
        })
      }

      let runPromise: Promise<RunGroupTurnResult>
      let executionMode: 'agent' | 'direct'

      if (owned) {
        // A-P2-03: Run retry through `GroupSessionAgent.runRetryTurn()` so `status === 'running'`
        // and incoming human messages honor `interruptActiveStreamOnUserMessage`.
        executionMode = 'agent'
        try {
          runPromise = owned.agent.runRetryTurn(async signal => {
            const res = await executeOrchestratorRetry(signal)
            await flushSessionSafe(liveSession)
            return res
          })
        } catch (err) {
          activeRetries.delete(sid)
          clearRetryPending()
          if (err instanceof Error && /already has active work/i.test(err.message)) {
            throw new GroupChatError(
              `Group chat session "${sid}" is currently busy; wait for the active turn to finish or stop the relay before retrying.`,
              'APSIS_GROUP_BUSY',
              409,
            )
          }
          throw err
        }
      } else if (liveAgent) {
        // A-P1-02: Route retries on a native `ReactLoopAgent` through `liveAgent.followup(...)` +
        // `agent/pre-step` so the live agent retains sole ownership of `turn/start`, `turn/end`,
        // and its internal `phase.lastTurn` counter (strictly monotonic turns, zero collisions).
        executionMode = 'agent'
        if (!liveAgent.model.current()) {
          const fallbackModel = resolveFallbackModelForGroup(rec.memberAgentIds)
          if (fallbackModel) {
            try {
              liveAgent.model.select(fallbackModel)
            } catch {
              // Best-effort model selection sync for pre-step admission
            }
          }
        }
        const retryMarkerMsg = createUserMessage({
          content: [{ type: 'text', text: `[retry:${targetAgentId}]` }],
          source: {
            kind: 'apsis:group-retry',
            agentId: targetAgentId,
            ...(retryOfMessageId ? { retryOfMessageId } : {}),
          } as unknown as UserMessage['source'],
        })
        const retryMsgId = String(retryMarkerMsg.id)
        lastExternalAgentErrors.delete(sid)
        const innerPromise = new Promise<RunGroupTurnResult>((resolveRetry, rejectRetry) => {
          pendingExternalRetries.set(retryMsgId, {
            sessionId: sid,
            run: externalTurn => executeOrchestratorRetry(externalTurn.signal, externalTurn),
            resolve: resolveRetry,
            reject: rejectRetry,
          })
        })
        try {
          liveAgent.followup(retryMarkerMsg)
        } catch (err) {
          pendingExternalRetries.delete(retryMsgId)
          activeRetries.delete(sid)
          clearRetryPending()
          throw err
        }
        // R2-P2-04: If `liveAgent` did not enter `'running'` (e.g. lifetime already aborted),
        // synchronously reclaim the unclaimed marker & busy lock instead of stranding forever.
        if (liveAgent.status === 'idle' && pendingExternalRetries.has(retryMsgId)) {
          pendingExternalRetries.delete(retryMsgId)
          resumingInboxSessions.add(sid)
          try {
            liveAgent.inbox.remove(retryMarkerMsg.id)
          } catch {
            // Best-effort inbox cleanup
          } finally {
            resumingInboxSessions.delete(sid)
          }
          activeRetries.delete(sid)
          clearRetryPending()
          const agentErr = lastExternalAgentErrors.get(sid)
          lastExternalAgentErrors.delete(sid)
          throw (
            agentErr ??
            new GroupChatError(
              `Group chat agent "${sid}" could not start retry turn.`,
              'APSIS_GROUP_DISPOSED',
              503,
            )
          )
        }
        runPromise = (async () => {
          try {
            const res = await innerPromise
            await liveAgent.whenIdle().catch(() => {})
            await flushSessionSafe(liveSession)
            return res
          } catch (err) {
            await liveAgent.whenIdle().catch(() => {})
            await flushSessionSafe(liveSession)
            throw err
          } finally {
            pendingExternalRetries.delete(retryMsgId)
            lastExternalAgentErrors.delete(sid)
          }
        })()
      } else {
        // A-P1-03: Direct agentless mode shares `orchestrator`'s `turnQueueTail` FIFO serialization
        // queue with normal sends so concurrent retry + send_message can never interleave turns.
        executionMode = 'direct'
        try {
          const currentRec = groupsBySessionId.get(sid) ?? rec
          runPromise = orchestrator.runSpeakerRetry(buildRunContextForRecord(liveSession, currentRec), {
            ...buildRetryOrchestratorOptions(),
            beforeStart: async signal => {
              await waitForVisionProbe(sid, signal)
            },
            onSettled: () => {
              void flushSessionSafe(liveSession)
            },
            serializeOnTurnQueue: true,
          })
        } catch (err) {
          activeRetries.delete(sid)
          clearRetryPending()
          throw err
        }
      }

      // R2-B-P2-05 & R3-P2-05: Release retry admission lock, emit correlated SSE `error` on
      // pre-commit failure/cancel, and clear `pendingRetryMessageIds` with an authoritative
      // `relay_phase` + snapshot push once the retry reaches any terminal state.
      const observedRunPromise = runPromise.then(
        res => {
          activeRetries.delete(sid)
          if (!retryMessageCommitted && !retryErrorEmitted) {
            notifyPreCommitRetryTermination(undefined)
          }
          clearRetryPending()
          return res
        },
        err => {
          activeRetries.delete(sid)
          notifyPreCommitRetryTermination(err)
          clearRetryPending()
          throw err
        },
      )

      const receipt: EnqueuedGroupRetryResult = {
        accepted: true,
        sessionId: sid,
        turn: predictedTurn,
        agentId: targetAgentId,
        ...(retryOfMessageId ? { retryOfMessageId } : {}),
        mode: executionMode,
      }
      return { receipt, promise: observedRunPromise }
    } finally {
      pendingRetryAdmissions.delete(sid)
    }
  }

  const enqueueRetryGroupSpeaker = async (
    sessionOrId: Session | string,
    options?: {
      readonly messageId?: string
      readonly agentId?: string
    },
  ): Promise<EnqueuedGroupRetryResult> => {
    const started = await startRetryGroupSpeaker(sessionOrId, options)
    // Suppress unhandled rejection for non-blocking HTTP callers; report unexpected failures
    // without overwriting `lastError` with cancel-cause objects (`A-P2-02`).
    started.promise.catch(err => {
      if (!disposed && !isAbortLikeError(err)) {
        const msg = formatErrorMessage(err)
        if (lastError?.message !== msg) {
          reportError('group-chat:retry-speaker', err)
        }
      }
    })
    return started.receipt
  }

  const retryGroupSpeaker = async (
    sessionOrId: Session | string,
    options?: {
      readonly messageId?: string
      readonly agentId?: string
    },
  ): Promise<RunGroupTurnResult> => {
    const started = await startRetryGroupSpeaker(sessionOrId, options)
    return await started.promise
  }

  const stopGroupRelayInternal = (
    sid: string,
    options?: { readonly abortActiveStream?: boolean },
  ): boolean => {
    const shouldAbort = options?.abortActiveStream ?? getInterruptActiveStream()

    const owned = ownedGroupAgents.get(sid)
    if (owned) {
      const relayState = orchestrator.getRelayState(sid)
      const wasActive =
        owned.agent.hasActiveOrPendingWork() ||
        relayState.thinkingAgentId !== null ||
        relayState.queuedAgentIds.length > 0 ||
        relayState.remainingRelayHops > 0
      if (shouldAbort) {
        owned.agent.cancel({ kind: 'user' })
      } else {
        owned.agent.cancelQueuedOnly()
      }
      return wasActive
    }

    const stoppedOrchestrator = orchestrator.interruptRelay(sid, {
      ...(options?.abortActiveStream === undefined
        ? {}
        : { abortActiveStream: options.abortActiveStream }),
      cancelPendingQueue: true,
    })
    const liveAgent = lookupLiveAgent(sid)
    if (liveAgent) {
      const hasAgentWork =
        liveAgent.status === 'running' ||
        liveAgent.inbox.nextTurn.length > 0 ||
        liveAgent.inbox.nextStep.length > 0
      if (shouldAbort && hasAgentWork) {
        liveAgent.cancel({ kind: 'user' })
        return true
      }
      if (!shouldAbort && (liveAgent.inbox.nextTurn.length > 0 || liveAgent.inbox.nextStep.length > 0)) {
        liveAgent.inbox.clear()
        return true
      }
    }
    return stoppedOrchestrator
  }

  // R5-P1-04: Public `stopGroupRelay` (and HTTP `stop_relay`) MUST verify group ownership for BOTH
  // `Session` handles and string SIDs so an ordinary single chat's `ReactLoopAgent` inbox can never
  // be cleared or cancelled by passing its SID to `stop_relay`!
  const stopGroupRelay = (
    sessionOrId: Session | string,
    options?: { readonly abortActiveStream?: boolean },
  ): boolean => {
    const sid = normalizeSessionId(sessionOrId)
    if (!sid) return false
    if (ensureGroupRecord(sessionOrId) === undefined) {
      return false
    }
    return stopGroupRelayInternal(sid, options)
  }

  const runCompactGroupSession = async (
    sessionOrId: Session | string,
    options?: {
      readonly keepRecentMessages?: number
      readonly customSummarize?: (input: {
        readonly system: string
        readonly prompt: string
        readonly signal?: AbortSignal
      }) => Promise<string>
    },
  ): Promise<CompactGroupSessionResult> => {
    const keepRecentMessages = assertOptionalKeepRecent(options?.keepRecentMessages)
    const rec = ensureGroupRecord(sessionOrId)
    if (!rec) {
      throw new GroupChatError(
        `Group chat session "${normalizeSessionId(sessionOrId)}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    const session = lookupLiveSession(sessionOrId)
    if (!session) {
      throw new GroupChatError(
        `Group chat session "${rec.sessionId}" is indexed on disk but not loaded in memory; open/resume it first.`,
        'APSIS_GROUP_NOT_LOADED',
        409,
      )
    }

    const sid = rec.sessionId
    const relayState = orchestrator.getRelayState(sid)
    const owned = ownedGroupAgents.get(sid)
    const liveAgent = owned ? undefined : lookupLiveAgent(sid)
    if (
      activeCompactions.has(sid) ||
      activeRetries.has(sid) ||
      pendingRetryAdmissions.has(sid) ||
      relayState.thinkingAgentId !== null ||
      relayState.queuedAgentIds.length > 0 ||
      relayState.phase === 'compacting' ||
      orchestrator.isSessionBusy(sid) ||
      owned?.agent.hasActiveOrPendingWork() ||
      liveAgent?.status === 'running'
    ) {
      throw new GroupChatError(
        `Group chat session "${sid}" is currently busy; wait for the active turn to finish or stop the relay before compacting.`,
        'APSIS_GROUP_BUSY',
        409,
      )
    }

    const executeCompaction = async (signal?: AbortSignal): Promise<CompactGroupSessionResult> => {
      activeCompactions.add(sid)
      orchestrator.setCompactingPhase(sid, true)
      try {
        const effectiveHumanName = resolveEffectiveHumanIdentity(rec).displayName
        const { participantLabels, memberDisplayNames, roster } = buildCompactionParticipants(
          rec.memberAgentIds,
          rec.hideHumanIdentity,
          rec.groupId,
          effectiveHumanName,
        )
        const summarizeWithModel =
          options?.customSummarize ?? createCompactionModelSummarizer(false)

        const result = await compactGroupSession({
          session,
          speakerByMessageId: rec.speakerByMessageId,
          humanSpeakerByMessageId: rec.humanSpeakerByMessageId,
          participantLabels,
          memberDisplayNames,
          roster,
          groupId: rec.groupId,
          humanDisplayName: effectiveHumanName,
          ...(rec.hideHumanIdentity ? { hideHumanIdentity: true } : {}),
          ...(keepRecentMessages === undefined ? {} : { keepRecentMessages }),
          ...(summarizeWithModel ? { summarizeWithModel } : {}),
          ...(signal ? { signal } : {}),
        })
        await flushSessionSafe(session)
        if (result.compacted && result.checkpointMessageId && result.checkpointSeq !== undefined) {
          emitRoomEvent(sid, {
            type: 'compacted',
            sessionId: sid,
            summaryText: result.summaryText,
            message: {
              id: result.checkpointMessageId,
              seq: result.checkpointSeq,
              role: 'compaction',
              text: formatCompactionTimelineText(result.summaryText),
              createdAt: result.checkpointCreatedAt ?? Date.now(),
            },
          })
        }
        if (result.compacted) {
          emitChange()
        }
        return result
      } finally {
        activeCompactions.delete(sid)
        orchestrator.setCompactingPhase(sid, false)
      }
    }

    // P1-11: Execute manual compaction inside the maintenance lock of BOTH owned `GroupSessionAgent`
    // AND natively resumed `ReactLoopAgent` (any agent exposing `runMaintenance`) so turns and
    // compactions can never interleave on the session surface.
    const maintenanceOwner =
      owned?.agent ??
      (liveAgent &&
      typeof (liveAgent as unknown as { runMaintenance?: unknown }).runMaintenance === 'function'
        ? (liveAgent as unknown as {
            runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
          })
        : undefined)

    if (maintenanceOwner) {
      try {
        return await maintenanceOwner.runMaintenance(signal => executeCompaction(signal))
      } catch (err) {
        if (err instanceof GroupChatError) throw err
        if (err instanceof Error && /already has active work/i.test(err.message)) {
          throw new GroupChatError(
            `Group chat session "${sid}" is currently busy; wait for the active turn to finish or stop the relay before compacting.`,
            'APSIS_GROUP_BUSY',
            409,
          )
        }
        throw err
      }
    }

    return await executeCompaction()
  }

  // Subscribe to `apsisAgentProfile` updates so edits to displayName, bio, accentColor, avatar,
  // or primaryModel propagate immediately across loaded & indexed rooms and re-probe vision fallback models.
  const snapshotProfileModels = (): void => {
    try {
      for (const p of getProfileSvc().listProfiles()) {
        const sig = p.primaryModel ? `${p.primaryModel.provider}\0${p.primaryModel.model}` : ''
        profileModelSigByAgentId.set(p.agentId, sig)
      }
    } catch {
      // Ignore initial read error
    }
  }
  snapshotProfileModels()

  const handleAgentProfilesChanged = (): void => {
    if (disposed) return
    const changedModelAgents = new Set<string>()
    const currentProfiles = new Map<string, string>()
    try {
      for (const p of getProfileSvc().listProfiles()) {
        const sig = p.primaryModel ? `${p.primaryModel.provider}\0${p.primaryModel.model}` : ''
        currentProfiles.set(p.agentId, sig)
        if (profileModelSigByAgentId.get(p.agentId) !== sig) {
          changedModelAgents.add(p.agentId)
        }
      }
    } catch {
      return
    }
    for (const prevId of profileModelSigByAgentId.keys()) {
      if (!currentProfiles.has(prevId)) {
        changedModelAgents.add(prevId)
      }
    }
    profileModelSigByAgentId.clear()
    for (const [id, sig] of currentProfiles) {
      profileModelSigByAgentId.set(id, sig)
    }
    failedModelProbeRoutes.clear()
    personaTokensCacheByAgentId.clear()
    lastObservedSystemTokensBySessionId.clear()

    if (groupsBySessionId.size === 0) return

    for (const rec of groupsBySessionId.values()) {
      if (rec.state === 'loaded' && rec.memberAgentIds.some(id => changedModelAgents.has(id))) {
        void probeGroupVisionModels(
          rec,
          ownedGroupAgents.get(rec.sessionId)?.agent ?? lookupLiveAgent(rec.sessionId),
        ).catch(() => {})
      }
      emitRoomEvent(rec.sessionId, {
        type: 'roster_updated',
        sessionId: rec.sessionId,
        group: toGroupView(rec, { includeAllSpeakers: true }),
      })
    }
    emitChange()
  }

  if (typeof getProfileSvc().subscribe === 'function') {
    unsubscribeProfiles = getProfileSvc().subscribe(() => {
      handleAgentProfilesChanged()
    })
  }

  // Hydrate existing live sessions on startup (seeding both positive map and O(1) negative cache)
  for (const session of getSessionsSvc()?.list() ?? []) {
    hydrateGroupFromSession(session)
  }

  // Trigger durable persisted group index scan on startup and whenever persistence/query mounts or unmounts (`G-P1-04`)
  const reprobeRoomsUsingGlobalFallbackModel = (): void => {
    if (disposed || groupsBySessionId.size === 0) return
    for (const rec of groupsBySessionId.values()) {
      if (rec.state !== 'loaded') continue
      const members = resolveRosterMembers(rec.memberAgentIds)
      if (!members.some(m => !m.primaryModel?.provider || !m.primaryModel?.model)) continue
      void probeGroupVisionModels(
        rec,
        ownedGroupAgents.get(rec.sessionId)?.agent ?? lookupLiveAgent(rec.sessionId),
      ).catch(() => {})
    }
  }

  const reconcilePersistedIndexAfterUnmount = (): void => {
    queueMicrotask(() => {
      if (disposed) return
      const sync = syncPersistenceSourceState()
      if (sync.changed) {
        emitChange()
      }
      if (sync.source !== undefined && !sync.visibleIndexReady) {
        void refreshPersistedGroupIndex()
      }
    })
  }
  void refreshPersistedGroupIndex()
  ctx.inject(['sessionPersistence' as never], child => {
    child.effect(() => {
      const sync = syncPersistenceSourceState()
      if (sync.changed) {
        emitChange()
      }
      void refreshPersistedGroupIndex()
      return reconcilePersistedIndexAfterUnmount
    })
  })
  ctx.inject(['sessionQuery' as never], child => {
    child.effect(() => {
      const sync = syncPersistenceSourceState()
      if (sync.changed) {
        emitChange()
      }
      void refreshPersistedGroupIndex()
      return reconcilePersistedIndexAfterUnmount
    })
  })
  const readDefaultModelSignature = (): string => {
    const svc = getDefaultModelSvc()
    if (!svc) return ''
    try {
      const sel = svc.currentSelection()
      return `${sel.provider ?? ''}::${sel.model ?? ''}::${sel.reasoningEffort ?? ''}`
    } catch {
      return ''
    }
  }
  let lastDefaultModelSig = readDefaultModelSignature()

  ctx.inject(['agentDefaultModel' as never], child => {
    child.effect(() => {
      lastDefaultModelSig = readDefaultModelSignature()
      failedModelProbeRoutes.clear()
      reprobeRoomsUsingGlobalFallbackModel()
      emitChange()
      return () => {
        queueMicrotask(() => {
          if (disposed) return
          lastDefaultModelSig = readDefaultModelSignature()
          failedModelProbeRoutes.clear()
          reprobeRoomsUsingGlobalFallbackModel()
          emitChange()
        })
      }
    })
  })

  // Refresh snapshot & re-probe rooms inheriting global default model when volatile settings change
  ctx.on('loader/volatile-update' as never, () => {
    lastDefaultModelSig = readDefaultModelSignature()
    failedModelProbeRoutes.clear()
    reprobeRoomsUsingGlobalFallbackModel()
    emitChange()
  })

  // Cross-fiber live sync for `agent-default-model`: `loader/volatile-update` only fires on the
  // owning fiber, whereas root `app-boot/config-reload` fires after any config mutation settles.
  ctx.on(
    'app-boot/config-reload' as never,
    () => {
      if (disposed) return
      const nextSig = readDefaultModelSignature()
      if (nextSig === lastDefaultModelSig) return
      lastDefaultModelSig = nextSig
      failedModelProbeRoutes.clear()
      reprobeRoomsUsingGlobalFallbackModel()
      emitChange()
    },
    { global: true },
  )

  ctx.on('session/created', session => {
    const sid = normalizeSessionId(session)
    bumpSessionCreatedSeq(sid)
    if (creatingSessionIds.has(sid)) return
    const hadCached = groupsBySessionId.has(sid)
    if (isExcludedNonGroupOrigin(session.header.origin)) {
      nonGroupSessionIds.add(sid)
      verifiedGroupSessionObjects.delete(session)
      verifiedNonGroupSessionObjects.add(session)
      if (hadCached) {
        groupsBySessionId.delete(sid)
        persistedScannedRevisions.delete(sid)
        emitChange()
      }
      return
    }
    if (hydrateGroupFromSession(session) || hadCached !== groupsBySessionId.has(sid)) {
      emitChange()
    }
  })

  // O(1) incremental listener: catches late `plugin:apsis-group-chat/*` records (including after `session/created`),
  // keeps the negative cache & live attribution index accurate without full-log rescans (`G-P2-03`),
  // and settles external `sendGroupMessage` waiters if a claimed native turn aborts before `agent/pre-step` (`P3R4-P1-04`).
  ctx.on('session/event', (session, event) => {
    if (isExcludedNonGroupOrigin(session.header.origin)) return
    const sid = normalizeSessionId(session)
    if (creatingSessionIds.has(sid)) return
    if (event.type === 'turn/start') {
      const existing = groupsBySessionId.get(sid)
      if (
        existing &&
        verifiedGroupSessionObjects.get(session) === existing.groupId &&
        !existing.hasTurnStarted
      ) {
        existing.hasTurnStarted = true
        emitChange()
      }
      return
    }
    if (event.type === 'turn/end') {
      const endedTurn = (event.data as { readonly turn?: number } | undefined)?.turn
      if (typeof endedTurn === 'number') {
        for (const [msgId, waiter] of [...pendingExternalTurnResults.entries()]) {
          if (waiter.sessionId === sid && waiter.claimedTurn === endedTurn) {
            pendingExternalTurnResults.delete(msgId)
            waiter.resolve({
              turn: endedTurn,
              spokenAgentIds: [],
              messageIds: [],
              interrupted: true,
              relayHopsUsed: 0,
            })
          }
        }
        const endReason = (
          event.data as
            | {
                readonly reason?: {
                  readonly kind?: string
                  readonly error?: { readonly message?: string }
                }
              }
            | undefined
        )?.reason
        for (const [msgId, retryWaiter] of [...pendingExternalRetries.entries()]) {
          if (retryWaiter.sessionId === sid && retryWaiter.claimedTurn === endedTurn) {
            pendingExternalRetries.delete(msgId)
            if (endReason?.kind === 'error') {
              retryWaiter.reject(
                new Error(endReason.error?.message || 'Retry turn failed before step execution'),
              )
            } else {
              retryWaiter.resolve({
                turn: endedTurn,
                spokenAgentIds: [],
                messageIds: [],
                interrupted: true,
                relayHopsUsed: 0,
              })
            }
          }
        }
      }
      return
    }
    if ((event.type as string) === 'session/title') {
      const existing = groupsBySessionId.get(sid)
      const rawT = (event.data as { title?: unknown } | undefined)?.title
      if (
        existing &&
        verifiedGroupSessionObjects.get(session) === existing.groupId &&
        typeof rawT === 'string'
      ) {
        const nextTitle = rawT.trim()
        if (nextTitle.length > 0 && existing.title !== nextTitle) {
          existing.title = nextTitle
          existing.updatedAt = new Date().toISOString()
          bumpRoomRecordVersion(sid)
          emitRoomEvent(sid, {
            type: 'roster_updated',
            sessionId: sid,
            group: toGroupView(existing, { includeAllSpeakers: true }),
          })
          emitChange()
        }
      }
      return
    }
    if (event.type === 'user/message') {
      const existing = groupsBySessionId.get(sid)
      if (
        existing &&
        verifiedGroupSessionObjects.get(session) === existing.groupId &&
        isPublicGroupUserMessage(event.data)
      ) {
        existing.updatedAt = new Date().toISOString()
        const senderDisplayName = existing.humanSpeakerByMessageId.get(String(event.data.id))
        const timelineMsg = buildTimelineMessageFromMessage({
          sid,
          seq: Number(event.seq),
          createdAt: event.time,
          message: event.data,
          ...(senderDisplayName ? { senderDisplayName } : {}),
        })
        if (timelineMsg) {
          emitRoomEvent(sid, {
            type: 'message_committed',
            sessionId: sid,
            message: timelineMsg,
            relay: orchestrator.getRelayState(sid),
          })
        }
        emitChange()
      }
      return
    }
    const rec = pluginRecordOf(event)
    if (!rec) return
    if (
      rec.type === 'plugin:apsis-group-chat/session' &&
      rec.data &&
      typeof rec.data === 'object' &&
      !Array.isArray(rec.data)
    ) {
      if (creatingSessionIds.has(sid)) return
      const env = rec.data as GroupSessionEnvelope
      const envGroupId = typeof env.groupId === 'string' ? env.groupId.trim() : ''
      const envMembers = normalizePersistedMemberAgentIds(env.memberAgentIds)
      if (!envGroupId || !envMembers) return
      nonGroupSessionIds.delete(sid)
      verifiedNonGroupSessionObjects.delete(session)
      verifiedGroupSessionObjects.set(session, envGroupId)
      if (!groupsBySessionId.has(sid) && !isDeletingInActiveSource(sid)) {
        const createdAt =
          typeof env.createdAt === 'string' && env.createdAt.trim().length > 0
            ? env.createdAt
            : new Date(session.header.createdAt).toISOString()
        const rawHops = env.maxRelayHops ?? getDefaultMaxRelayHops()
        const safeHops =
          typeof rawHops === 'number' && Number.isFinite(rawHops)
            ? Math.max(1, Math.min(10, Math.floor(rawHops)))
            : getDefaultMaxRelayHops()
        groupsBySessionId.set(sid, {
          sessionId: sid,
          groupId: envGroupId,
          state: 'loaded',
          persisted:
            ownedSessionData.get(sid)?.session === session &&
            getSessionPersistenceSvc() !== undefined,
          indexedFromPrimary:
            ownedSessionData.get(sid)?.session === session &&
            getSessionPersistenceSvc() !== undefined,
          title: typeof env.title === 'string' ? env.title : `Group (${envMembers.join(', ')})`,
          topic: typeof env.topic === 'string' ? env.topic : '',
          memberAgentIds: [...envMembers],
          maxRelayHops: safeHops,
          routingMode: VALID_ROUTING_MODES.has(env.routingMode)
            ? env.routingMode
            : getDefaultRoutingMode(),
          memoryMode: env.memoryMode === 'incognito' ? 'incognito' : 'readonly',
          hasTurnStarted: false,
          hideHumanIdentity: Boolean(env.hideHumanIdentity),
          ...(typeof env.humanBio === 'string' && env.humanBio.trim()
            ? { humanBio: env.humanBio.trim() }
            : {}),
          ...(typeof env.userPersonaId === 'string' && env.userPersonaId.trim()
            ? { userPersonaId: env.userPersonaId.trim() }
            : {}),
          createdAt,
          updatedAt: createdAt,
          speakerAttributions: new Map(),
          recentSpeakerIds: [],
          speakerByMessageId: new Map(),
          failedSpeakerCount: 0,
          humanSpeakerByMessageId: new Map(),
        })
        bumpRoomRecordVersion(sid)
        emitChange()
      }
    } else if (
      rec.type === 'plugin:apsis-group-chat/roster-updated' &&
      rec.data &&
      typeof rec.data === 'object' &&
      !Array.isArray(rec.data)
    ) {
      const existing = groupsBySessionId.get(sid)
      if (existing && verifiedGroupSessionObjects.get(session) === existing.groupId) {
        const upd = rec.data as GroupRosterUpdatedEnvelope
        const prevHide = existing.hideHumanIdentity
        const prevBio = existing.humanBio
        const prevPersona = existing.userPersonaId
        const prevMembers = existing.memberAgentIds
        const updMembers =
          upd.memberAgentIds !== undefined
            ? normalizePersistedMemberAgentIds(upd.memberAgentIds)
            : undefined
        if (updMembers) existing.memberAgentIds = [...updMembers]
        if (typeof upd.title === 'string') existing.title = upd.title.trim()
        if (typeof upd.topic === 'string') existing.topic = upd.topic.trim()
        if (typeof upd.maxRelayHops === 'number' && Number.isFinite(upd.maxRelayHops)) {
          existing.maxRelayHops = Math.max(1, Math.min(10, Math.floor(upd.maxRelayHops)))
        }
        if (VALID_ROUTING_MODES.has(upd.routingMode)) existing.routingMode = upd.routingMode
        if (typeof upd.hideHumanIdentity === 'boolean') {
          existing.hideHumanIdentity = upd.hideHumanIdentity
        }
        if (typeof upd.humanBio === 'string') {
          const cleanBio = upd.humanBio.trim()
          if (cleanBio) existing.humanBio = cleanBio
          else delete existing.humanBio
        }
        if (typeof upd.userPersonaId === 'string') {
          const cleanPersona = upd.userPersonaId.trim()
          if (cleanPersona) existing.userPersonaId = cleanPersona
          else delete existing.userPersonaId
        }
        if (
          prevHide !== existing.hideHumanIdentity ||
          prevBio !== existing.humanBio ||
          prevPersona !== existing.userPersonaId ||
          prevMembers.length !== existing.memberAgentIds.length ||
          prevMembers.some((id, idx) => id !== existing.memberAgentIds[idx])
        ) {
          lastObservedSystemTokensBySessionId.delete(sid)
        }
        if (typeof upd.updatedAt === 'string') existing.updatedAt = upd.updatedAt
        bumpRoomRecordVersion(sid)
        emitChange()
      }
    } else if (rec.type === 'plugin:apsis-group-chat/turn-speaker' && rec.data) {
      const existing = groupsBySessionId.get(sid)
      const sp = rec.data as GroupTurnSpeakerEnvelope
      if (
        existing &&
        verifiedGroupSessionObjects.get(session) === existing.groupId &&
        sp.messageId &&
        sp.agentId
      ) {
        recordSpeakerAttributionEntry(existing, sp.messageId, toAttributionView(sp), {
          agentId: sp.agentId,
          displayName: sp.displayName || sp.agentId,
          ...(sp.error ? { failed: true } : {}),
        })
      }
    } else if (rec.type === 'plugin:apsis-group-chat/human-speaker' && rec.data) {
      const existing = groupsBySessionId.get(sid)
      const hs = rec.data as GroupHumanSpeakerEnvelope
      if (
        existing &&
        verifiedGroupSessionObjects.get(session) === existing.groupId &&
        hs.messageId &&
        typeof hs.displayName === 'string' &&
        hs.displayName.trim().length > 0
      ) {
        existing.humanSpeakerByMessageId.set(hs.messageId, hs.displayName.trim())
      }
    } else if (rec.type === 'plugin:apsis-memory/session-mode' && rec.data) {
      const existing = groupsBySessionId.get(sid)
      const mode = (rec.data as { mode?: unknown }).mode
      if (
        existing &&
        verifiedGroupSessionObjects.get(session) === existing.groupId &&
        (mode === 'incognito' || mode === 'readonly')
      ) {
        existing.memoryMode = mode
        bumpRoomRecordVersion(sid)
        emitChange()
      }
    }
  })

  ctx.on('session/disposed', session => {
    const sid = normalizeSessionId(session)
    const disposedGroupId = verifiedGroupSessionObjects.get(session)
    verifiedGroupSessionObjects.delete(session)
    verifiedNonGroupSessionObjects.delete(session)
    if (capturedExternalSessionDetachers.get(sid)?.session === session) {
      capturedExternalSessionDetachers.delete(sid)
    }
    const ownedDataEntry = ownedSessionData.get(sid)
    const matchedDataEntry = ownedDataEntry && ownedDataEntry.session === session ? ownedDataEntry : undefined
    const ownedAgent = ownedGroupAgents.get(sid)
    const matchedAgent = ownedAgent && ownedAgent.agent.session === session ? ownedAgent : undefined

    // D3-12: Stop & drain the owned Agent BEFORE closing the `SessionData` write lock, and always
    // clean up `roomLifecycleDisposers` + `memorySessionDisposers` for the disposed session!
    const lifecycleEntry = roomLifecycleDisposers.get(sid)
    const matchesLifecycle =
      lifecycleEntry !== undefined &&
      (lifecycleEntry.session === undefined || lifecycleEntry.session === session)
    if (matchesLifecycle) {
      roomLifecycleDisposers.delete(sid)
      const unregMem = memorySessionDisposers.get(sid)
      if (unregMem) {
        memorySessionDisposers.delete(sid)
        try {
          unregMem()
        } catch {
          // Best-effort memory session disposer cleanup
        }
      }
      void Promise.resolve(lifecycleEntry.dispose({ skipFlush: true })).catch(() => {})
    } else {
      if (matchedDataEntry) {
        ownedSessionData.delete(sid)
      }
      if (matchedAgent || matchedDataEntry) {
        void (async () => {
          if (matchedAgent) {
            try {
              await matchedAgent.dispose()
            } catch {
              // Ignore best-effort agent dispose errors on external session/disposed
            }
          }
          if (matchedDataEntry) {
            try {
              await matchedDataEntry.data.close()
            } catch {
              // Ignore best-effort session data close errors
            }
          }
        })()
      }
    }
    // R5-P0-01: If a newer live `Session` already replaced `session` under the same SID, NEVER wipe
    // shared per-SID state or clobber the newer room!
    const liveCurrent = lookupLiveSession(sid)
    if (liveCurrent && liveCurrent !== session) {
      return
    }
    if (!matchesLifecycle) {
      const unregMem = memorySessionDisposers.get(sid)
      if (unregMem) {
        memorySessionDisposers.delete(sid)
        try {
          unregMem()
        } catch {
          // Best-effort memory session disposer cleanup
        }
      }
    }
    clearPendingHumanSpeakersForSession(sid)
    orchestrator.cleanupSession(sid)
    nonGroupSessionIds.delete(sid)
    pendingWakeOnIdle.delete(sid)
    groupPreStepWakeCandidates.delete(sid)
    failedInitGroupErrors.delete(sid)
    pendingRetryAdmissions.delete(sid)
    activeRetries.delete(sid)
    lastExternalAgentErrors.delete(sid)
    pendingVisionProbes.delete(sid)
    visionProbeRevision.delete(sid)
    lastObservedSystemTokensBySessionId.delete(sid)
    for (const [msgId, waiter] of [...pendingExternalTurnResults.entries()]) {
      if (waiter.sessionId === sid) {
        pendingExternalTurnResults.delete(msgId)
        waiter.resolve({
          turn: 0,
          spokenAgentIds: [],
          messageIds: [],
          interrupted: true,
          relayHopsUsed: 0,
        })
      }
    }
    for (const [msgId, retryWaiter] of [...pendingExternalRetries.entries()]) {
      if (retryWaiter.sessionId === sid) {
        pendingExternalRetries.delete(msgId)
        retryWaiter.resolve({
          turn: 0,
          spokenAgentIds: [],
          messageIds: [],
          interrupted: true,
          relayHopsUsed: 0,
        })
      }
    }
    const existing = groupsBySessionId.get(sid)
    if (existing && (disposedGroupId === undefined || existing.groupId === disposedGroupId)) {
      const disposeSync = syncPersistenceSourceState()
      if (isDeletingInActiveSource(sid, disposeSync.generation)) {
        // Keep record intact until `deleteGroupSession` either commits Step 5 (removes it)
        // or fails in Step 3/4 (retains persisted rooms as retryable `indexed`, `P1-02`);
        // never mislabel pure in-memory rooms without persistence as `indexed` (`R4-A-P3-01`).
        if (
          !existing.diskOwnershipRevoked &&
          (existing.persisted || getSessionPersistenceSvc() !== undefined)
        ) {
          existing.state = 'indexed'
        }
      } else if (existing.persisted || getSessionPersistenceSvc() !== undefined) {
        // R5-P1-02: If primary persistence already proved (`not_group`) that disk no longer owns
        // this `groupId`, do NOT restore a stale `indexed` ghost — purge it and refresh!
        const belongsToActiveSource =
          !existing.diskOwnershipRevoked &&
          disposeSync.source !== undefined &&
          existing.persisted &&
          existing.indexedSourceGeneration === disposeSync.generation
        if (belongsToActiveSource) {
          // Keep persisted groups visible as `indexed` after session disposal (`G-P1-04`)
          existing.state = 'indexed'
          existing.indexedSourceGeneration = disposeSync.generation
          bumpRoomRecordVersion(sid)
          emitChange()
        } else {
          groupsBySessionId.delete(sid)
          persistedScannedRevisions.delete(sid)
          bumpRoomRecordVersion(sid)
          emitChange()
          if (disposeSync.source !== undefined) {
            void refreshPersistedGroupIndex()
          }
        }
      } else {
        groupsBySessionId.delete(sid)
        bumpRoomRecordVersion(sid)
        emitChange()
      }
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    const sid = normalizeSessionId(agent.id)
    if (capturedExternalAgentDisposers.get(sid)?.agent === agent) {
      capturedExternalAgentDisposers.delete(sid)
    }
    if (capturedExternalAgentDetachers.get(sid)?.agent === agent) {
      capturedExternalAgentDetachers.delete(sid)
    }
    // R4-A-P3-01: Once a retiring agent from a timed-out in-memory delete finishes deferred detach,
    // immediately purge the never-persisted room record so no zombie ghost lingers in snapshots.
    if (
      !disposed &&
      pendingInMemoryDeleteIds.has(sid) &&
      !isDeletingInActiveSource(sid) &&
      lookupLiveSession(sid) === undefined &&
      lookupLiveAgent(sid) === undefined
    ) {
      const existing = groupsBySessionId.get(sid)
      const persistence = getSessionPersistenceSvc()
      if (!existing || (!existing.persisted && persistence === undefined)) {
        pendingInMemoryDeleteIds.delete(sid)
        if (existing) {
          bumpDeleteGeneration(sid)
          clearPendingHumanSpeakersForSession(sid)
          orchestrator.cleanupSession(sid)
          groupsBySessionId.delete(sid)
          nonGroupSessionIds.delete(sid)
          failedInitGroupErrors.delete(sid)
          pendingVisionProbes.delete(sid)
          visionProbeRevision.delete(sid)
          emitRoomEvent(sid, { type: 'room_deleted', sessionId: sid })
          webBridge?.closeRoomSubscribers(sid)
          emitChange()
        }
      }
    }
  })

  // 0. Keep mixed-roster vision admission synced before cold-resumed ReactLoopAgent publication completes (`P3R4-P2-03`)
  ctx.on('agent/created', async ({ agent }) => {
    try {
      if (isExcludedNonGroupOrigin(agent.session.header.origin)) return
      const sid = normalizeSessionId(agent.session)
      if (ownedGroupAgents.get(sid)?.agent === agent) return
      const rec = ensureGroupRecord(agent.session)
      if (!rec) return
      await probeGroupVisionModels(rec, agent)
    } catch {
      // Best-effort vision probe on resume
    }
  })

  // 1. Millisecond human-interruption brake when a user submits a new message into a live ReactLoopAgent group inbox
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    try {
      if (isExcludedNonGroupOrigin(agent.session.header.origin)) return
      if (message.source.kind !== 'user') return
      const sid = normalizeSessionId(agent.session)
      if (ownedGroupAgents.get(sid)?.agent === agent) return
      if (resumingInboxSessions.has(sid)) return
      const rec = ensureGroupRecord(agent.session)
      if (!rec) return
      const interrupted = orchestrator.interruptRelay(rec.sessionId, {
        abortActiveStream: getInterruptActiveStream(),
        cancelPendingQueue: false,
      })
      // R2-P1-02: Always schedule idle wakeup whenever the native agent is currently running or
      // has an active retry so queued human messages never strand if the current turn errors out.
      if (interrupted || agent.status === 'running' || activeRetries.has(sid)) {
        pendingWakeOnIdle.add(sid)
      }
    } catch (err) {
      reportError('group-chat:inbox-brake', err)
    }
  })

  // R2-P2-04: Capture native `ReactLoopAgent` driver errors (e.g. `turn/start` failure before inbox claim)
  ctx.on('agent/error', ({ agent, error }) => {
    const sid = normalizeSessionId(agent.session)
    if (ownedGroupAgents.get(sid)?.agent === agent) return
    for (const entry of pendingExternalRetries.values()) {
      if (entry.sessionId === sid) {
        lastExternalAgentErrors.set(sid, error)
        break
      }
    }
  })

  // 1a-0. Bind claimed message IDs to their native turn number so aborts before `agent/pre-step`
  // settle `sendGroupMessage` waiters immediately on `turn/end` (`P3R4-P1-04`).
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    const sid = normalizeSessionId(agent.session)
    if (ownedGroupAgents.get(sid)?.agent === agent) return
    const msgId = String(message.id)
    const waiter = pendingExternalTurnResults.get(msgId)
    if (waiter && waiter.sessionId === sid) {
      waiter.claimedTurn = turn
    }
    const retryWaiter = pendingExternalRetries.get(msgId)
    if (retryWaiter && retryWaiter.sessionId === sid) {
      retryWaiter.claimedTurn = turn
    }
  })

  // 1a. Resolve pending external `sendGroupMessage` / `retryGroupSpeaker` waiters if their queued
  //     message is genuinely removed/canceled (ignoring same-ID in-place edits via `updateQueue`, `P3R4-P2-01`).
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    const sid = normalizeSessionId(agent.session)
    if (resumingInboxSessions.has(sid)) return
    const msgId = String(message.id)
    const stillPending =
      agent.inbox.nextTurn.some(m => String(m.id) === msgId) ||
      agent.inbox.nextStep.some(m => String(m.id) === msgId)
    if (stillPending) return
    pendingHumanSpeakerByMessageId.delete(msgId)
    const waiter = pendingExternalTurnResults.get(msgId)
    if (waiter) {
      pendingExternalTurnResults.delete(msgId)
      waiter.resolve({
        turn: 0,
        spokenAgentIds: [],
        messageIds: [],
        interrupted: true,
        relayHopsUsed: 0,
      })
    }
    const retryWaiter = pendingExternalRetries.get(msgId)
    if (retryWaiter) {
      pendingExternalRetries.delete(msgId)
      retryWaiter.resolve({
        turn: 0,
        spokenAgentIds: [],
        messageIds: [],
        interrupted: true,
        relayHopsUsed: 0,
      })
    }
  })

  // 1b. Reclaim unclaimed native retry markers on pre-claim failure (`R2-P2-04`) and resume queued
  //     human messages immediately when a ReactLoopAgent group turn settles to `idle` (`G-P1-01`, `P3R2-P1-02`, `R2-P1-02`).
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle') return
    const sid = normalizeSessionId(agent.session)
    if (ownedGroupAgents.get(sid)?.agent === agent) return

    // R2-P2-04: If the native agent returned to `idle` while a retry marker is still in
    // `pendingExternalRetries` (e.g. `turn/start` threw before `inbox.claim()`), remove the
    // dead marker from inbox and settle the retry promise so `activeRetries` never leaks!
    const strandedRetries: Array<
      readonly [
        string,
        {
          readonly sessionId: string
          readonly run: (externalTurn: ExternalTurnOwnership) => Promise<RunGroupTurnResult>
          readonly resolve: (result: RunGroupTurnResult) => void
          readonly reject: (err: unknown) => void
          claimedTurn?: number
        },
      ]
    > = []
    for (const [msgId, retryEntry] of pendingExternalRetries.entries()) {
      if (retryEntry.sessionId === sid) {
        strandedRetries.push([msgId, retryEntry] as const)
      }
    }
    if (strandedRetries.length > 0) {
      const agentErr = lastExternalAgentErrors.get(sid)
      lastExternalAgentErrors.delete(sid)
      resumingInboxSessions.add(sid)
      try {
        for (const [msgId] of strandedRetries) {
          pendingExternalRetries.delete(msgId)
          try {
            agent.inbox.remove(msgId as MessageId)
          } catch {
            // Ignore if already claimed or removed
          }
        }
      } finally {
        resumingInboxSessions.delete(sid)
      }
      const failure =
        agentErr ??
        new Error(`Native agent "${sid}" returned to idle before claiming retry turn`)
      for (const [, retryEntry] of strandedRetries) {
        retryEntry.reject(failure)
      }
    }

    const shouldWake = pendingWakeOnIdle.delete(sid) || groupPreStepWakeCandidates.delete(sid)
    if (!shouldWake) return
    if (disposed || resumingInboxSessions.has(sid)) return
    if (getAgentsSvc()?.get(agent.id) !== agent) return
    if (agent.inbox.nextStep.length === 0 && agent.inbox.nextTurn.length === 0) return

    resumingInboxSessions.add(sid)
    try {
      const nextSteps = agent.inbox.splice('next-step', 0, Infinity, [])
      const nextTurns = agent.inbox.splice('next-turn', 0, Infinity, [])
      for (const msg of nextSteps) {
        agent.steer(msg)
      }
      for (const msg of nextTurns) {
        agent.followup(msg)
      }
    } catch (err) {
      reportError('group-chat:resume-inbox', err)
    } finally {
      resumingInboxSessions.delete(sid)
    }
  })

  // 2. Intercept default single-agent ReactLoopAgent step on group sessions (`prepend: true`)
  //    Synchronously await `GroupOrchestrator` inside `agent/pre-step`, reusing the outer loop's
  //    `turn`, `step`, cancellation `signal`, and emitting canonical `agent/assistant-stream` frames (`G-P1-01`/`G-P1-02`).
  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      if (isExcludedNonGroupOrigin(payload.agent.session.header.origin)) {
        return next()
      }
      const rec = ensureGroupRecord(payload.agent.session)
      if (!rec) {
        return next()
      }

      // A-P1-02: Intercept single-speaker retries routed through a live `ReactLoopAgent` so the
      // outer agent owns `turn/start`, `turn/end`, and `phase.lastTurn` monotonically.
      const retryMarker = payload.messages.find(m => pendingExternalRetries.has(String(m.id)))
      if (retryMarker) {
        const retryEntry = pendingExternalRetries.get(String(retryMarker.id))!
        pendingExternalRetries.delete(String(retryMarker.id))
        const concurrentUserMsgs = payload.messages.filter(m => m.source.kind === 'user')
        if (concurrentUserMsgs.length > 0) {
          resumingInboxSessions.add(rec.sessionId)
          try {
            for (const extraUserMsg of concurrentUserMsgs) {
              payload.agent.inbox.append('next-turn', extraUserMsg)
            }
          } finally {
            resumingInboxSessions.delete(rec.sessionId)
          }
        }
        try {
          const retryResult = await retryEntry.run({
            turn: payload.turn,
            startStep: payload.step,
            agent: payload.agent,
            signal: payload.signal,
          })
          retryEntry.resolve(retryResult)
        } catch (err) {
          retryEntry.reject(err)
          throw err
        } finally {
          // R2-P1-02: Always schedule idle wakeup even when retry throws so queued human messages never strand
          groupPreStepWakeCandidates.add(rec.sessionId)
        }
        // Return `reject` (NOT `{ kind: 'enter', messages: [] }`) so outer DSH `agent/pre-step`
        // middleware (notably `dsh-time-context` / `dsh-tmux-context` / `dsh-tool-skill` / `chat-skills`)
        // short-circuits immediately instead of appending context messages and triggering a native
        // single-chat `ReactLoopAgent` step that injects a mid-log `system/message` (violating DSH V4).
        return { kind: 'reject' }
      }

      const userMsgs = payload.messages.filter(m => m.source.kind === 'user')
      if (userMsgs.length === 0) {
        return { kind: 'reject' }
      }

      const waiters: Array<{
        readonly resolve: (result: RunGroupTurnResult) => void
        readonly reject: (err: unknown) => void
      }> = []
      let customJudgeInvoker: JudgeRouterInvoker | undefined
      const textParts: string[] = []
      let hasNonTextAttachment = false
      for (const msg of userMsgs) {
        const waiter = pendingExternalTurnResults.get(String(msg.id))
        if (waiter) {
          pendingExternalTurnResults.delete(String(msg.id))
          waiters.push(waiter)
          if (waiter.customJudgeInvoker && !customJudgeInvoker) {
            customJudgeInvoker = waiter.customJudgeInvoker
          }
        }
        appendHumanMessageWithAttribution(payload.agent.session, rec, msg)
        for (const block of msg.content) {
          if (block.type === 'text' && block.text.trim().length > 0) {
            textParts.push(block.text.trim())
          } else if (block.type === 'image' || block.type === 'file') {
            hasNonTextAttachment = true
          }
        }
      }

      const combinedText = textParts.join('\n').trim() || (hasNonTextAttachment ? '[attachment]' : '')
      if (combinedText.length > 0) {
        try {
          const turnResult = await orchestrator.runHumanTurn(
            buildRunContextForRecord(payload.agent.session, rec),
            combinedText,
            {
              appendHumanMessage: false,
              ...(customJudgeInvoker ? { customJudgeInvoker } : {}),
              externalTurn: {
                turn: payload.turn,
                startStep: payload.step,
                agent: payload.agent,
                signal: payload.signal,
              },
            },
          )
          for (const w of waiters) {
            w.resolve(turnResult)
          }
        } catch (err) {
          for (const w of waiters) {
            w.reject(err)
          }
          throw err
        } finally {
          groupPreStepWakeCandidates.add(rec.sessionId)
        }
      } else {
        for (const w of waiters) {
          w.resolve({
            turn: payload.turn,
            spokenAgentIds: [],
            messageIds: [],
            interrupted: false,
            relayHopsUsed: 0,
          })
        }
        groupPreStepWakeCandidates.add(rec.sessionId)
      }
      return { kind: 'reject' }
    },
    { prepend: true },
  )

  // 3. Neutral Compaction Side-Channel Guard for host `purpose: 'compaction'` calls targeting a group session
  // Fail-closed: supports frozen `GenerateOptions` by cloning & re-dispatching, and never forwards
  // un-neutralized group history containing private recalls on rewrite failure (`W-15`).
  const rewrittenGroupCompactionRequests = new WeakSet<object>()
  ctx.on('llm/stream', (options, next) => {
    if (rewrittenGroupCompactionRequests.has(options)) {
      return next()
    }
    if ((options as { purpose?: string }).purpose !== 'compaction' || !options.sessionId) {
      return next()
    }
    const rec = ensureGroupRecord(String(options.sessionId))
    if (!rec) {
      return next()
    }
    try {
      const effectiveHumanName = resolveEffectiveHumanIdentity(rec).displayName
      const { participantLabels, memberDisplayNames, roster } = buildCompactionParticipants(
        rec.memberAgentIds,
        rec.hideHumanIdentity,
        rec.groupId,
        effectiveHumanName,
      )
      const rewriteOpts = {
        ...(rec.hideHumanIdentity ? { hideHumanIdentity: true } : {}),
        groupId: rec.groupId,
        memberDisplayNames,
        roster,
        humanSpeakerByMessageId: rec.humanSpeakerByMessageId,
      }
      const rewritten = buildRewrittenCompactionStreamFieldsForGroup(
        options,
        rec.speakerByMessageId,
        participantLabels,
        effectiveHumanName,
        rewriteOpts,
      )
      if (!rewritten) {
        throw new Error('group-chat compaction guard rejected non-array message payload')
      }
      const canAssignProp = (obj: object, prop: string): boolean => {
        const desc = Object.getOwnPropertyDescriptor(obj, prop)
        if (desc) {
          return Boolean(desc.writable || typeof desc.set === 'function')
        }
        return Object.isExtensible(obj)
      }
      if (canAssignProp(options, 'system') && canAssignProp(options, 'messages')) {
        options.system = rewritten.system
        options.messages = rewritten.messages
        return next()
      }
      const llmSvc = (
        ctx as unknown as {
          get(k: 'llm'): { stream?: (opts: typeof options) => ReturnType<typeof next> } | undefined
        }
      ).get('llm')
      if (!llmSvc || typeof llmSvc.stream !== 'function') {
        throw new Error('group-chat compaction guard cannot forward non-writable options without llm service')
      }
      const cloned = {
        ...options,
        system: rewritten.system,
        messages: rewritten.messages,
      }
      rewrittenGroupCompactionRequests.add(cloned)
      return llmSvc.stream(cloned)
    } catch (err) {
      reportError('group-chat:compaction-guard', err)
      throw err instanceof Error
        ? err
        : new Error(`group-chat compaction guard failed closed: ${String(err)}`)
    }
  })

  // 4. Register unified SSE `groups` topic on `apsisCoreInfra`
  ctx.inject(['apsisCoreInfra'], child => {
    child.effect(() => {
      const infra = child.apsisCoreInfra
      unregisterStreamTopic?.()
      unregisterStreamTopic = infra.registerStreamTopic('groups', () => buildSnapshot())
      return () => {
        unregisterStreamTopic?.()
        unregisterStreamTopic = undefined
      }
    })
  })

  // 5. Mount authenticated HTTP endpoints (`GET /api/apsis/groups/snapshot`, `POST /api/apsis/groups/actions`, `GET /api/apsis/groups/stream`)
  ctx.inject(['webServer'], child => {
    child.effect(() => {
      const admitRequest = (req: IncomingMessage): GroupChatAuthAdmission => {
        const conn = (
          ctx as unknown as { get(k: 'connection'): HostConnectionAuthLike | undefined }
        ).get('connection')
        // Fail-closed: never admit unauthenticated traffic when the host connection gate is absent.
        if (!conn) return { ok: false, status: 503 }
        const target =
          (conn as unknown as Record<PropertyKey, HostConnectionAuthLike | undefined>)[
            cordisSymbols.original
          ] ?? conn
        if (typeof target.admit === 'function') {
          const admission = target.admit(req)
          if (!admission || typeof admission !== 'object') {
            return { ok: false, status: 403 }
          }
          if (typeof admission.rejection === 'number') {
            return { ok: false, status: admission.rejection }
          }
          const peer = admission.peer as GroupChatPeerLike | undefined
          if (!peer || peer.signal?.aborted) {
            return { ok: false, status: 401 }
          }
          const kind = peer.principal?.kind
          if (kind !== undefined && kind !== 'owner') {
            return { ok: false, status: 403 }
          }
          return { ok: true, peer }
        }
        if (typeof target.requestRejection === 'function') {
          const rejection = target.requestRejection(req)
          if (rejection !== undefined) {
            return { ok: false, status: rejection }
          }
          return { ok: true }
        }
        return { ok: false, status: 503 }
      }

      const rejectUnauthorized = (req: IncomingMessage): number | undefined => {
        const conn = (
          ctx as unknown as { get(k: 'connection'): HostConnectionAuthLike | undefined }
        ).get('connection')
        // Fail-closed: never admit unauthenticated traffic when the host connection gate is absent.
        return resolveConnectionRequestRejection(conn, req, 503)
      }

      webBridge?.dispose()
      webBridge = mountGroupChatWebRoutes(
        child.webServer,
        req => {
          let fullSessionId: string | undefined
          try {
            const parsedUrl = new URL(req.url ?? GROUP_CHAT_SNAPSHOT_PATH, 'http://localhost')
            const sidParam = parsedUrl.searchParams.get('sessionId')?.trim()
            if (sidParam) fullSessionId = sidParam
          } catch {
            // Ignore malformed URL query
          }
          return buildSnapshot(
            fullSessionId ? { fullSpeakersForSessionId: fullSessionId } : undefined,
          )
        },
        rejectUnauthorized,
        async (payload: GroupChatClientActionRequest) => {
          switch (payload.action) {
            case 'create_group':
              return createGroupSession({
                ...(payload.title === undefined ? {} : { title: payload.title }),
                ...(payload.topic === undefined ? {} : { topic: payload.topic }),
                memberAgentIds: payload.memberAgentIds,
                ...(payload.maxRelayHops === undefined
                  ? {}
                  : { maxRelayHops: payload.maxRelayHops }),
                ...(payload.routingMode === undefined ? {} : { routingMode: payload.routingMode }),
                ...(payload.memoryMode === undefined ? {} : { memoryMode: payload.memoryMode }),
                ...(payload.hideHumanIdentity === undefined
                  ? {}
                  : { hideHumanIdentity: payload.hideHumanIdentity }),
                ...(payload.humanBio === undefined ? {} : { humanBio: payload.humanBio }),
                ...(payload.userPersonaId === undefined
                  ? {}
                  : { userPersonaId: payload.userPersonaId }),
                ...(payload.cwd === undefined ? {} : { cwd: payload.cwd }),
              })
            case 'open_group':
              return openGroupSession(payload.sessionId)
            case 'get_messages':
              return getGroupMessages(payload.sessionId, {
                ...(payload.beforeSeq === undefined ? {} : { beforeSeq: payload.beforeSeq }),
                ...(payload.limit === undefined ? {} : { limit: payload.limit }),
              })
            case 'update_roster':
              return updateGroupRoster(payload.sessionId, {
                ...(payload.title === undefined ? {} : { title: payload.title }),
                ...(payload.topic === undefined ? {} : { topic: payload.topic }),
                ...(payload.memberAgentIds === undefined
                  ? {}
                  : { memberAgentIds: payload.memberAgentIds }),
                ...(payload.maxRelayHops === undefined
                  ? {}
                  : { maxRelayHops: payload.maxRelayHops }),
                ...(payload.routingMode === undefined ? {} : { routingMode: payload.routingMode }),
                ...(payload.hideHumanIdentity === undefined
                  ? {}
                  : { hideHumanIdentity: payload.hideHumanIdentity }),
                ...(payload.humanBio === undefined ? {} : { humanBio: payload.humanBio }),
                ...(payload.userPersonaId === undefined
                  ? {}
                  : { userPersonaId: payload.userPersonaId }),
              })
            case 'send_message':
              // G-P2-04: Return immediately with accepted turn metadata; relay progress streams via room SSE + agent/assistant-stream.
              return enqueueGroupMessageAsync(payload.sessionId, {
                ...(payload.text === undefined ? {} : { text: payload.text }),
                ...(payload.attachments === undefined ? {} : { attachments: payload.attachments }),
              })
            case 'retry_speaker':
              return enqueueRetryGroupSpeaker(payload.sessionId, {
                ...(payload.messageId === undefined ? {} : { messageId: payload.messageId }),
                ...(payload.agentId === undefined ? {} : { agentId: payload.agentId }),
              })
            case 'stop_relay':
              return {
                stopped: stopGroupRelay(payload.sessionId, {
                  ...(payload.abortActiveStream === undefined
                    ? {}
                    : { abortActiveStream: payload.abortActiveStream }),
                }),
              }
            case 'compact_group':
              return runCompactGroupSession(payload.sessionId, {
                ...(payload.keepRecentMessages === undefined
                  ? {}
                  : { keepRecentMessages: payload.keepRecentMessages }),
              })
            case 'delete_group':
              return deleteGroupSession(payload.sessionId)
            case 'get_speakers':
              return {
                sessionId: normalizeSessionId(payload.sessionId),
                speakerByMessageId: getGroupSpeakers(payload.sessionId, {
                  ...(payload.messageIds === undefined ? {} : { messageIds: payload.messageIds }),
                  ...(payload.sinceTurn === undefined ? {} : { sinceTurn: payload.sinceTurn }),
                }),
              }
            default:
              throw new GroupChatError(
                `Unsupported group-chat action "${String((payload as { action?: unknown }).action)}"`,
                'APSIS_GROUP_BAD_REQUEST',
                400,
              )
          }
        },
        err => {
          reportError('group-chat:http-bridge', err)
        },
        {
          getInitialRoomRelay(rawSid) {
            const sid = normalizeSessionId(rawSid)
            if (!sid || isDeletingInActiveSource(sid)) return null
            const rec = ensureGroupRecord(sid)
            if (!rec) return null
            return orchestrator.getRelayState(sid)
          },
          readRoomAttachment,
          async uploadMedia({ sessionId, name, data, signal }) {
            const session = lookupLiveSession(sessionId)
            const rec = ensureGroupRecord(sessionId)
            const store = getAttachmentsSvc()
            if (!session || !rec || !store?.saveFileStream || isDeletingInActiveSource(sessionId)) {
              throw new Error('Room unavailable')
            }
            const generation = getDeleteGeneration(sessionId)
            const ref = await store.saveFileStream({ name, data, signal })
            signal.throwIfAborted()
            if (disposed || !validMediaRef(ref) || assertRoomAliveForSend(sessionId, session, generation).groupId !== rec.groupId) {
              throw new Error('Room changed during upload')
            }
            const receipts = stagedMedia.get(session) ?? new Map()
            stagedMedia.set(session, receipts)
            for (const [id, entry] of receipts) if (entry.expires <= Date.now()) receipts.delete(id)
            if (receipts.size >= 64) receipts.delete(receipts.keys().next().value!)
            const receiptId = randomUUID()
            receipts.set(receiptId, { ref, expires: Date.now() + 30 * 60_000 })
            return { receiptId }
          },
          admitRequest,
        },
      )

      return () => {
        webBridge?.dispose()
        webBridge = undefined
      }
    })
  })

  // 6. Register `/group` slash command for zero-friction native CLI/Web usage
  ctx.inject(['commands'], child => {
    const groupCommand: CommandDefinition = {
      definitionId:
        '@apsis-ai/group-chat:group' as NonNullable<CommandDefinition['definitionId']>,
      name: 'group',
      description: 'Manage multi-agent living-room group chats (create, list, roster, mode, stop, compact)',
      input: {
        hint: '[list | create <id1> <id2> [title] | mode <mode> | roster <id1> <id2...> | stop | compact]',
      },
      async handler({ agent, rawInput }) {
        const parts = rawInput.trim().split(/\s+/).filter(Boolean)
        const sub = (parts[0] ?? 'list').toLowerCase()

        if (sub === 'list') {
          const all = buildSnapshot().groups
          if (all.length === 0) {
            return {
              kind: 'success',
              text: 'No active group chat sessions. Create one with `/group create <agentId1> <agentId2> [title]`.',
            }
          }
          const lines = all.map(
            g =>
              `- ${g.title} [${g.state}] (session: ${g.sessionId}, mode: ${g.routingMode}, members: ${g.memberAgentIds.join(', ')})`,
          )
          return { kind: 'success', text: `Group Chats:\n${lines.join('\n')}` }
        }

        if (sub === 'create') {
          const rest = parts.slice(1)
          const knownIds = new Set(getProfileSvc().listProfiles().map(p => p.agentId))
          const pickedIds: string[] = []
          const titleTokens: string[] = []
          for (const token of rest) {
            if (titleTokens.length === 0 && knownIds.has(token)) {
              pickedIds.push(token)
            } else {
              titleTokens.push(token)
            }
          }
          try {
            const created = await createGroupSession({
              memberAgentIds: pickedIds,
              ...(titleTokens.length > 0 ? { title: titleTokens.join(' ') } : {}),
            })
            return {
              kind: 'success',
              text: `Created group "${created.title}" (session: ${created.sessionId}) with members: ${created.memberAgentIds.join(', ')}.`,
            }
          } catch (err) {
            return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
          }
        }

        const currentSession = agent?.session
        if (!currentSession) {
          return { kind: 'error', text: 'No active session attached for `/group` command.' }
        }

        if (sub === 'stop') {
          const stopped = stopGroupRelay(currentSession, { abortActiveStream: true })
          return {
            kind: 'success',
            text: stopped
              ? 'Stopped active group relay immediately.'
              : 'No active relay was running in this group.',
          }
        }

        if (sub === 'mode') {
          const nextMode = parts[1] as GroupRoutingMode | undefined
          if (!nextMode || !VALID_ROUTING_MODES.has(nextMode)) {
            return {
              kind: 'error',
              text: 'Usage: `/group mode <mention_and_judge | mention_only | round_robin>`',
            }
          }
          try {
            const updated = updateGroupRoster(currentSession, { routingMode: nextMode })
            return {
              kind: 'success',
              text: `Updated group "${updated.title}" routing mode to ${updated.routingMode}.`,
            }
          } catch (err) {
            return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
          }
        }

        if (sub === 'roster') {
          const nextIds = parts.slice(1)
          if (nextIds.length < 2) {
            return {
              kind: 'error',
              text: 'Usage: `/group roster <agentId1> <agentId2> [...]`',
            }
          }
          try {
            const updated = updateGroupRoster(currentSession, { memberAgentIds: nextIds })
            return {
              kind: 'success',
              text: `Updated group "${updated.title}" roster to: ${updated.memberAgentIds.join(', ')}.`,
            }
          } catch (err) {
            return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
          }
        }

        if (sub === 'compact') {
          try {
            const res = await runCompactGroupSession(currentSession)
            return {
              kind: 'success',
              text: res.compacted
                ? `Compacted ${String(res.shadowedSeqs.length)} group messages into a neutral third-party meeting summary.`
                : 'Not enough group history yet to compact.',
            }
          } catch (err) {
            return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
          }
        }

        return {
          kind: 'error',
          text: 'Usage: `/group <list | create <id1> <id2> [title] | mode <mode> | roster <id1> <id2...> | stop | compact>`',
        }
      },
    }
    child.effect(() => child.commands.register(groupCommand))
  })

  const service: ApsisGroupChatService = {
    get isDisposed(): boolean {
      return disposed
    },
    isGroupSession: sessionOrId => ensureGroupRecord(sessionOrId) !== undefined,
    listGroups: () => buildSnapshot().groups,
    getGroup: sessionOrId => {
      const rec = ensureGroupRecord(sessionOrId)
      return rec ? toGroupView(rec, { includeAllSpeakers: true }) : undefined
    },
    getGroupSpeakers,
    getGroupMessages,
    getRelayState: sessionOrId => {
      if (typeof sessionOrId !== 'string') {
        if (
          lookupLiveSession(sessionOrId) !== sessionOrId ||
          ensureGroupRecord(sessionOrId) === undefined
        ) {
          return {
            phase: 'idle',
            thinkingAgentId: null,
            activeSpeakerName: null,
            queuedAgentIds: [],
            remainingRelayHops: 0,
            interruptedByUser: false,
            activeTurn: 0,
            currentRelayHop: 0,
            lastSpeakerAgentId: null,
            activeAttemptId: null,
            pendingRetryMessageIds: [],
          }
        }
      }
      return orchestrator.getRelayState(normalizeSessionId(sessionOrId))
    },
    refreshPersistedGroups: refreshPersistedGroupIndex,
    createGroupSession,
    openGroupSession,
    updateGroupRoster,
    deleteGroupSession,
    sendGroupMessage,
    enqueueGroupMessage,
    enqueueGroupMessageAsync,
    retryGroupSpeaker,
    enqueueRetryGroupSpeaker,
    stopGroupRelay,
    compactGroupSession: runCompactGroupSession,
    onSpeakerRequest(listener) {
      requestObservers.add(listener)
      return () => {
        requestObservers.delete(listener)
      }
    },
    getSnapshot: () => buildSnapshot(),
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  ctx.provide('apsisGroupChat', service)

  ctx.effect(() => async () => {
    disposed = true
    unsubscribeProfiles?.()
    unsubscribeProfiles = undefined

    // Phase 1 (`P3R3-P1-02`, `R2-P2-01`): Signal all active group agents, cold opens, and turns
    // to abort without tearing down persistence handles or controllers yet, so in-flight turns can
    // emit their paired `turn/end (aborted)` events cleanly.
    for (const entries of activeRoomOpensBySession.values()) {
      for (const entry of entries) {
        if (!entry.abortController.signal.aborted) {
          entry.abortController.abort(
            toAbortError({ kind: 'disposed' }, 'Group chat service disposed'),
          )
        }
      }
    }
    const activeEntries = [...ownedGroupAgents.values()]
    for (const entry of activeEntries) {
      entry.agent.prepareShutdown()
    }
    orchestrator.abortAllForShutdown()

    // Phase 2: Wait for in-flight turns to finish writing terminal events (bounded safety cap)
    const drainBudgetMs = getShutdownDrainTimeoutMs()
    let drainTimer: ReturnType<typeof setTimeout> | undefined
    const drainWork = Promise.allSettled([
      ...activeEntries.map(entry => entry.agent.whenIdle()),
      orchestrator.waitAllIdle(),
    ])
    const drainTimeout = new Promise<void>(resolveTimeout => {
      drainTimer = setTimeout(resolveTimeout, drainBudgetMs)
      if (typeof drainTimer === 'object' && typeof drainTimer.unref === 'function') {
        drainTimer.unref()
      }
    })
    try {
      await Promise.race([drainWork, drainTimeout])
    } finally {
      if (drainTimer !== undefined) {
        clearTimeout(drainTimer)
      }
    }

    // Phase 3: Drain in-flight cold room activations (`pendingRoomOpens`, `P1-05`) and any
    // late-settling aborted `SessionData.close()` promises BEFORE sweeping & closing remaining
    // owned `SessionData` write locks so no hot-disabled cold-room writer can ever be stranded.
    const inFlightRoomOpens: Promise<unknown>[] = []
    for (const entries of activeRoomOpensBySession.values()) {
      for (const entry of entries) {
        inFlightRoomOpens.push(entry.promise)
      }
    }
    const drainOpenAndClose = async (): Promise<void> => {
      if (inFlightRoomOpens.length > 0) {
        await Promise.allSettled(inFlightRoomOpens)
      }
      if (pendingLateDataCloses.size > 0) {
        await Promise.allSettled([...pendingLateDataCloses])
      }
    }
    if (inFlightRoomOpens.length > 0 || pendingLateDataCloses.size > 0) {
      let openDrainTimer: ReturnType<typeof setTimeout> | undefined
      const openDrainTimeout = new Promise<void>(resolveTimeout => {
        openDrainTimer = setTimeout(resolveTimeout, drainBudgetMs)
        if (typeof openDrainTimer === 'object' && typeof openDrainTimer.unref === 'function') {
          openDrainTimer.unref()
        }
      })
      try {
        await Promise.race([drainOpenAndClose(), openDrainTimeout])
      } finally {
        if (openDrainTimer !== undefined) {
          clearTimeout(openDrainTimer)
        }
      }
    }
    const openDataEntries = [...ownedSessionData.values()]
    ownedSessionData.clear()
    if (openDataEntries.length > 0) {
      await Promise.allSettled(
        openDataEntries.map(async entry => {
          try {
            if (entry.session && lookupLiveSession(entry.session) === entry.session) {
              await flushSessionSafe(entry.session)
            }
          } catch {
            // Ignore live flush errors on shutdown; `close()` drains buffered events
          } finally {
            await entry.data.close()
          }
        }),
      )
    }

    // Phase 4: Detach agents, dispose scopes & orchestrator, and clear remaining state
    const agentsToDetach = [...ownedGroupAgents.values()]
    await Promise.allSettled(
      agentsToDetach.map(async entry => {
        await entry.dispose()
      }),
    )
    ownedGroupAgents.clear()
    orchestrator.disposeAll()

    for (const waiter of pendingExternalTurnResults.values()) {
      waiter.resolve({
        turn: 0,
        spokenAgentIds: [],
        messageIds: [],
        interrupted: true,
        relayHopsUsed: 0,
      })
    }
    pendingExternalTurnResults.clear()
    for (const retryWaiter of pendingExternalRetries.values()) {
      retryWaiter.resolve({
        turn: 0,
        spokenAgentIds: [],
        messageIds: [],
        interrupted: true,
        relayHopsUsed: 0,
      })
    }
    pendingExternalRetries.clear()
    pendingHumanSpeakerByMessageId.clear()

    for (const unreg of memorySessionDisposers.values()) {
      try {
        unreg()
      } catch {
        // Ignore
      }
    }
    memorySessionDisposers.clear()
    roomLifecycleDisposers.clear()
    pendingRoomOpens.clear()
    activeRoomOpensBySession.clear()
    lastExternalAgentErrors.clear()
    capturedExternalAgentDisposers.clear()
    capturedExternalAgentDetachers.clear()
    capturedExternalSessionDetachers.clear()
    watchedSessionLifecycles.clear()
    primaryVerifiedNonGroupRevisions.clear()
    deletingSessionSourceGen.clear()
    pendingRoomDeletes.clear()
    pendingInMemoryDeleteIds.clear()
    sessionDeleteGeneration.clear()
    activeCompactions.clear()
    pendingRetryAdmissions.clear()
    activeRetries.clear()
    failedInitGroupErrors.clear()
    profileModelSigByAgentId.clear()

    unregisterStreamTopic?.()
    unregisterStreamTopic = undefined
    webBridge?.dispose()
    webBridge = undefined
    groupsBySessionId.clear()
    activePersistenceSourceIdentity = undefined
    persistenceSourceGeneration += 1
    activeSessionQueryIdentity = undefined
    sessionQueryGeneration += 1
    persistedIndexReady = false
    indexedPersistenceSource = undefined
    indexedPersistenceGeneration = -1
    lastEmittedIndexReady = undefined
    lastEmittedPersistenceConnected = undefined
    notifySourceChanged()
    nonGroupSessionIds.clear()
    persistedScannedRevisions.clear()
    pendingLateDataCloses.clear()
    modelVisionSupportCache.clear()
    modelContextWindowCache.clear()
    modelInfoCacheRevision.clear()
    failedModelProbeRoutes.clear()
    personaTokensCacheByAgentId.clear()
    fileBlockTokenCache.clear()
    lastObservedSystemTokensBySessionId.clear()
    pendingWakeOnIdle.clear()
    groupPreStepWakeCandidates.clear()
    resumingInboxSessions.clear()
    listeners.clear()
    requestObservers.clear()
  })
}

export {
  GROUP_CHAT_ACTIONS_PATH,
  GROUP_CHAT_ATTACHMENTS_PATH,
  GROUP_CHAT_SNAPSHOT_PATH,
  GROUP_CHAT_STREAM_PATH,
}

export default {
  name,
  inject,
  Config,
  apply,
}
