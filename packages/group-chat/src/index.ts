import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { basename, dirname, resolve } from 'node:path'
import type { ApsisAgentProfileService } from '@apsis-ai/agent-profile'
import type { ApsisCoreInfraService, ApsisFieldUiMeta, ApsisLastError } from '@apsis-ai/core-infra'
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
  appendPluginRecord,
  interruptedTurnClosers,
  pluginRecordOf,
  type Session,
  type SessionEvent,
  type SessionId,
  type SessionSeedEventState,
  type SessionStore,
} from '@deepseek-ai/dsh-session'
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
  formatCompactionTimelineText,
  rewriteCompactionStreamOptionsForGroup,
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

  createGroupSession(input: CreateGroupSessionInput): GroupSessionView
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
    .extra(
      'apsisUi',
      uiMeta({
        group: 'group_chat',
        order: 20,
        i18nKey: 'apsis.groupChat.fields.defaultMaxRelayHops',
      }),
    ),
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

interface HostConnectionGate {
  requestRejection?(req: IncomingMessage): number | undefined
}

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
  open(id: SessionId, access: 'read' | 'write'): Promise<OptionalSessionHandle>
  stat?(
    id: SessionId,
  ): Promise<{ readonly location?: { readonly kind: string; readonly path: string } } | undefined>
  delete?(id: SessionId): Promise<void>
}

interface OptionalSessionQuery {
  listSessions?(): Promise<readonly { readonly id: SessionId; readonly header: Session['header'] }[]>
  observeSession?(id: SessionId): Promise<{
    readonly header: Session['header']
    readonly events: readonly SessionEvent[]
    [Symbol.dispose]?: () => void
  }>
  searchSessions?(req: { readonly query: string; readonly limit: number }): Promise<unknown>
}

interface OptionalAttachmentStore {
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
  readonly speakerByMessageId: Map<string, HistoricalSpeakerAttribution>
  readonly humanSpeakerByMessageId: Map<string, string>
}

const MAX_TOPIC_LENGTH = 200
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
  const trimmed = raw.trim()
  if (trimmed.length > MAX_TOPIC_LENGTH) {
    throw new GroupChatError(
      `Invalid "topic": must be at most ${String(MAX_TOPIC_LENGTH)} characters.`,
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  return trimmed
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
  // unwind BEFORE `sessionPersistence` and `agents` tear down (`P3R3-P1-02`, `A-P2-01`).
  let agentsScopeCtx: Context | undefined
  let persistenceScopeCtx: Context | undefined
  let persistenceAndAgentsScopeCtx: Context | undefined
  ctx.inject(['agents'], child => {
    agentsScopeCtx = child
    child.effect(() => () => {
      if (agentsScopeCtx === child) {
        agentsScopeCtx = undefined
      }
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
      grand.effect(() => () => {
        if (persistenceAndAgentsScopeCtx === grand) {
          persistenceAndAgentsScopeCtx = undefined
        }
      })
    })
  })
  const getRoomOwnerCtx = (): Context =>
    persistenceAndAgentsScopeCtx ?? persistenceScopeCtx ?? agentsScopeCtx ?? ctx

  const groupsBySessionId = new Map<string, InternalGroupRecord>()
  /** Negative cache for live non-group sessions so pre-step / inbox / snapshots stay O(1) (`G-P2-03`). */
  const nonGroupSessionIds = new Set<string>()
  /** Persisted revision cache to avoid re-reading unchanged cold JSONL logs. */
  const persistedScannedRevisions = new Map<string, string>()
  /** Sessions created via `createGroupSession()` whose write handles belong to this plugin. */
  const ownedPersistenceSessions = new Set<string>()
  /** Owned persistence handles for standalone `createGroupSession()` sessions without a `ReactLoopAgent`. */
  const ownedPersistenceHandles = new Map<string, OptionalSessionHandle>()
  const pendingPersistenceInit = new Map<string, Promise<void>>()
  /** Initial persistence creation error awaiting consumption by the first turn attempt (`P3R3-P1-01`). */
  const unreportedPersistenceError = new Map<string, unknown>()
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
  /** In-flight vision capability probe & monotonic revision per group session (`P3R4-P2-03`). */
  const pendingVisionProbes = new Map<string, Promise<void>>()
  const visionProbeRevision = new Map<string, number>()
  /** Sessions whose live relay was interrupted or handled in `agent/pre-step` and must wake remaining inbox items on idle (`G-P1-01`, `P3R2-P1-02`). */
  const pendingWakeOnIdle = new Set<string>()
  const groupPreStepWakeCandidates = new Set<string>()
  const resumingInboxSessions = new Set<string>()
  /** In-flight cold room activations (`open_group`) deduplicated by session ID. */
  const pendingRoomOpens = new Map<string, Promise<GroupSessionView>>()
  /** Abort controllers for in-flight cold room activations so `delete_group` / shutdown breaks waits immediately (`R2-P2-01`). */
  const pendingRoomOpenAborts = new Map<string, AbortController>()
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
  /** Per-room composite Cordis lifecycle disposers for clean single-room teardown on `delete_group`. */
  const roomLifecycleDisposers = new Map<string, () => Promise<void> | void>()
  /** Captured teardown disposers for natively created/resumed external agents (e.g., DSH `ReactLoopAgent`, `P1-01`). */
  const capturedExternalAgentDisposers = new Map<string, () => Promise<void> | void>()
  /** Captured `agents.enter` detachers for externally entered agents (`P1-01`). */
  const capturedExternalAgentDetachers = new Map<string, () => void>()
  /** Captured `sessions.enter` detachers for externally entered sessions (`P1-01`). */
  const capturedExternalSessionDetachers = new Map<string, () => void>()
  /** Optional `@apsis-ai/memory` session disposer registrations for owned rooms. */
  const memorySessionDisposers = new Map<string, () => void>()
  /** Rooms currently undergoing `delete_group` so `session/disposed` & index scans never leave stale `indexed` ghosts. */
  const deletingSessionIds = new Set<string>()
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
  const isDeletedOrDeleting = (sid: string, expectedGen: number): boolean =>
    disposed || deletingSessionIds.has(sid) || getDeleteGeneration(sid) !== expectedGen

  // Capture real `AgentHandle.dispose()` & `sessions.enter()` teardown closures for natively resumed/created
  // rooms so `delete_group` can cleanly release `agent.scope`, close JSONL write handles, and vacate BOTH
  // `agents` and `sessions` registries even when `@apsis-ai/memory` is disabled (`P1-01`).
  ctx.inject(['agents'], child => {
    child.effect(() => {
      const svc = child.agents as unknown as Record<PropertyKey, unknown>
      const raw = (svc[cordisSymbols.original] ?? svc) as {
        create?: (
          ...args: unknown[]
        ) => Promise<{ agent?: { id?: unknown }; dispose?: () => Promise<void> }>
        resume?: (
          ...args: unknown[]
        ) => Promise<{ agent?: { id?: unknown }; dispose?: () => Promise<void> }>
        register?: (agent: { id?: unknown }) => () => Promise<void> | void
        enter?: (agent: { id?: unknown }) => () => void
      }
      const origCreate = raw.create
      const origResume = raw.resume
      const origRegister = raw.register
      const origEnter = raw.enter
      let hookActive = true

      const wrappedCreate =
        typeof origCreate === 'function'
          ? async function (this: unknown, ...args: unknown[]) {
              const handle = await Reflect.apply(origCreate, this, args)
              if (hookActive && handle?.agent?.id && typeof handle.dispose === 'function') {
                const sid = String(handle.agent.id).trim().replace(/^s_/, '')
                if (sid) {
                  capturedExternalAgentDisposers.set(sid, () => handle.dispose!())
                }
              }
              return handle
            }
          : undefined
      if (wrappedCreate) raw.create = wrappedCreate

      const wrappedResume =
        typeof origResume === 'function'
          ? async function (this: unknown, ...args: unknown[]) {
              const handle = await Reflect.apply(origResume, this, args)
              if (hookActive && handle?.agent?.id && typeof handle.dispose === 'function') {
                const sid = String(handle.agent.id).trim().replace(/^s_/, '')
                if (sid) {
                  capturedExternalAgentDisposers.set(sid, () => handle.dispose!())
                }
              }
              return handle
            }
          : undefined
      if (wrappedResume) raw.resume = wrappedResume

      const wrappedRegister =
        typeof origRegister === 'function'
          ? function (this: unknown, agent: { id?: unknown }) {
              const disposer = Reflect.apply(origRegister, this, [agent]) as
                | (() => Promise<void> | void)
                | undefined
              if (hookActive && agent?.id && typeof disposer === 'function') {
                const sid = String(agent.id).trim().replace(/^s_/, '')
                if (sid && !capturedExternalAgentDisposers.has(sid)) {
                  capturedExternalAgentDisposers.set(sid, disposer)
                }
              }
              return disposer!
            }
          : undefined
      if (wrappedRegister) raw.register = wrappedRegister

      const wrappedEnter =
        typeof origEnter === 'function'
          ? function (this: unknown, agent: { id?: unknown }) {
              const detach = Reflect.apply(origEnter, this, [agent]) as () => void
              if (hookActive && agent?.id && typeof detach === 'function') {
                const sid = String(agent.id).trim().replace(/^s_/, '')
                if (sid) {
                  capturedExternalAgentDetachers.set(sid, detach)
                }
              }
              return detach
            }
          : undefined
      if (wrappedEnter) raw.enter = wrappedEnter

      return () => {
        hookActive = false
        if (wrappedCreate && raw.create === wrappedCreate) raw.create = origCreate
        if (wrappedResume && raw.resume === wrappedResume) raw.resume = origResume
        if (wrappedRegister && raw.register === wrappedRegister) raw.register = origRegister
        if (wrappedEnter && raw.enter === wrappedEnter) raw.enter = origEnter
      }
    })
  })

  ctx.inject(['sessions'], child => {
    child.effect(() => {
      const svc = child.sessions as unknown as Record<PropertyKey, unknown>
      const raw = (svc[cordisSymbols.original] ?? svc) as {
        enter?: (session: { id?: unknown }) => () => void
      }
      const origEnter = raw.enter
      let hookActive = true
      const wrappedEnter =
        typeof origEnter === 'function'
          ? function (this: unknown, session: { id?: unknown }) {
              const detach = Reflect.apply(origEnter, this, [session]) as () => void
              if (hookActive && session?.id && typeof detach === 'function') {
                const sid = String(session.id).trim().replace(/^s_/, '')
                if (sid) {
                  capturedExternalSessionDetachers.set(sid, detach)
                }
              }
              return detach
            }
          : undefined
      if (wrappedEnter) raw.enter = wrappedEnter
      return () => {
        hookActive = false
        if (wrappedEnter && raw.enter === wrappedEnter) raw.enter = origEnter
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
  let activeIndexScan: Promise<void> | null = null
  let rescanPersistedRequested = false
  let persistedIndexReady = false
  let indexedPersistenceSource: unknown = undefined

  const emitRoomEvent = (sid: string, event: GroupRoomStreamEvent): void => {
    if (disposed) return
    webBridge?.emitRoomEvent(sid, event)
  }

  const getSessionsSvc = (): SessionStore =>
    (ctx as unknown as { get(k: 'sessions'): SessionStore }).get('sessions')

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

  const getPersistedIndexSource = (): unknown => {
    const persistence = getSessionPersistenceSvc()
    if (persistence) return persistence
    const sessionQuery = getSessionQuerySvc()
    if (sessionQuery?.listSessions && sessionQuery?.observeSession) return sessionQuery
    return undefined
  }

  const lookupLiveSession = (sessionOrId: Session | string): Session | undefined => {
    if (typeof sessionOrId !== 'string') {
      const live =
        getSessionsSvc().get(sessionOrId.id) ??
        getSessionsSvc().get(normalizeSessionId(sessionOrId) as SessionId)
      // R5-A-P2-01: Verify a passed `Session` handle is still the exact live instance registered
      // in `SessionStore` (never treat detached/deleted stale `Session` objects as live).
      return live === sessionOrId ? live : undefined
    }
    const trimmed = sessionOrId.trim()
    if (!trimmed) return undefined
    const clean = trimmed.replace(/^s_/, '')
    return getSessionsSvc().get(clean as SessionId) ?? getSessionsSvc().get(trimmed as SessionId)
  }

  const lookupLiveAgent = (sessionId: string): Agent | undefined => {
    const agents = getAgentsSvc()
    if (!agents) return undefined
    const clean = sessionId.replace(/^s_/, '')
    return agents.get(clean as SessionId)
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

  const attachOwnedPersistenceHandle = (session: Session): Promise<void> => {
    const persistence = getSessionPersistenceSvc()
    if (!persistence) return Promise.resolve()
    const sid = normalizeSessionId(session)
    const currentRec = groupsBySessionId.get(sid)
    if (ownedPersistenceHandles.has(sid) && (currentRec === undefined || currentRec.persisted)) {
      return Promise.resolve()
    }
    const existingPending = pendingPersistenceInit.get(sid)
    if (existingPending) return existingPending

    unreportedPersistenceError.delete(sid)
    let initPromise!: Promise<void>
    initPromise = (async () => {
      let handle: OptionalSessionHandle | null = null
      let materialized = false
      try {
        const existingHandle = ownedPersistenceHandles.get(sid)
        if (existingHandle) {
          handle = existingHandle
          materialized = true
          await handle.flush()
        } else {
          handle = await persistence.create(session.header, {
            inheritedEventCount: session.inheritedEventCount,
          })
          // Capture the exact prefix emitted before `persistence.create` adopted live routing.
          const preAdoptEvents = readSessionEventsSafe(session)
          if (preAdoptEvents.length > 0) {
            await handle.append(preAdoptEvents)
            materialized = true
          }
          await handle.flush()
          materialized = true
          ownedPersistenceHandles.set(sid, handle)
        }
        // Only mark the room persisted AFTER initial seed history & flush commit durably (`P3R4-P1-01`).
        unreportedPersistenceError.delete(sid)
        const existingRec = groupsBySessionId.get(sid)
        if (existingRec) {
          existingRec.persisted = true
        }
      } catch (err) {
        const nameStr = err instanceof Error ? err.name : ''
        // Ignore if another owner (e.g., AgentLoop) already created/owns this session id
        if (
          nameStr === 'SessionAlreadyExistsError' ||
          nameStr === 'SessionAlreadyOwnedError'
        ) {
          unreportedPersistenceError.delete(sid)
          const existingRec = groupsBySessionId.get(sid)
          if (existingRec) existingRec.persisted = true
          return
        }
        if (handle !== null && !materialized) {
          // Release unmaterialized writer claim so subsequent retry creates cleanly from seq 0
          // instead of stranding a cursor=0 writer that fails contiguity on later events (`P3R4-P1-01`).
          await handle.close().catch(() => {})
        } else if (handle !== null && materialized && !ownedPersistenceHandles.has(sid)) {
          ownedPersistenceHandles.set(sid, handle)
        }
        unreportedPersistenceError.set(sid, err)
        reportError('group-chat:persistence-create', err)
        throw err
      } finally {
        if (pendingPersistenceInit.get(sid) === initPromise) {
          pendingPersistenceInit.delete(sid)
        }
      }
    })()

    // Prevent unhandled rejections when callers trigger persistence creation in the background
    initPromise.catch(() => {})
    pendingPersistenceInit.set(sid, initPromise)
    return initPromise
  }

  const ensurePersistenceReady = async (sid: string, signal?: AbortSignal): Promise<void> => {
    const persistence = getSessionPersistenceSvc()
    if (!persistence) return
    if (!ownedPersistenceSessions.has(sid)) return
    const rec = groupsBySessionId.get(sid)
    if (rec?.persisted) return

    const pendingInit = pendingPersistenceInit.get(sid)
    if (pendingInit) {
      try {
        await waitWithAbort(pendingInit, signal)
      } catch (err) {
        if (!signal?.aborted) {
          unreportedPersistenceError.delete(sid)
        }
        throw err
      }
      return
    }

    if (unreportedPersistenceError.has(sid)) {
      const priorErr = unreportedPersistenceError.get(sid)
      unreportedPersistenceError.delete(sid)
      throw priorErr
    }

    if (disposed) return
    if (signal?.aborted) {
      throw toAbortError(signal.reason, 'Operation aborted')
    }

    const session = lookupLiveSession(sid)
    if (!session) return

    const retryPromise = attachOwnedPersistenceHandle(session)
    try {
      await waitWithAbort(retryPromise, signal)
    } catch (err) {
      if (!signal?.aborted) {
        unreportedPersistenceError.delete(sid)
      }
      throw err
    }
  }

  const flushSessionSafe = async (session: Session): Promise<void> => {
    if (disposed) return
    const sid = normalizeSessionId(session)
    const pendingInit = pendingPersistenceInit.get(sid)
    if (pendingInit) {
      await pendingInit.catch(() => {})
    }
    if (disposed) return
    const store = (
      ctx as unknown as {
        get(k: 'sessions'): (SessionStore & { flush?(s: Session): Promise<boolean> }) | undefined
      }
    ).get('sessions')
    if (store && typeof store.flush === 'function') {
      await store.flush(session).catch(() => {})
    }
  }

  const emitChange = (): void => {
    if (disposed) return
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
      if (rec.type === 'plugin:apsis-group-chat/session' && rec.data) {
        base = rec.data as GroupSessionEnvelope
      } else if (rec.type === 'plugin:apsis-group-chat/roster-updated' && rec.data) {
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

    if (!base) return undefined

    const activeMembers = latestRoster?.memberAgentIds ?? base.memberAgentIds
    let activeTitle =
      latestRoster?.title !== undefined
        ? latestRoster.title
        : (base.title ?? `Group (${activeMembers.join(', ')})`)
    if (latestSessionTitle !== undefined && latestSessionTitleSeq > latestRosterSeq) {
      activeTitle = latestSessionTitle
    }
    const activeTopic =
      latestRoster?.topic !== undefined ? latestRoster.topic : (base.topic ?? '')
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
    const createdAt = base.createdAt ?? new Date(headerCreatedAt || Date.now()).toISOString()
    const updatedAt =
      latestRoster?.updatedAt ??
      (lastEventTs !== undefined ? new Date(lastEventTs).toISOString() : createdAt)

    return {
      sessionId: sid,
      groupId: base.groupId,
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
      speakerByMessageId: speakerMap,
      humanSpeakerByMessageId: humanSpeakerMap,
    }
  }

  const hydrateGroupFromSession = (session: Session): InternalGroupRecord | undefined => {
    if (disposed) return undefined
    const sid = normalizeSessionId(session)
    if (!sid || deletingSessionIds.has(sid)) return undefined
    // R5-A-P2-01: Refuse hydrating a stale/detached `Session` reference no longer live in `SessionStore`.
    if (lookupLiveSession(session) !== session) {
      return undefined
    }
    if (session.header.origin === 'subagent') {
      nonGroupSessionIds.add(sid)
      return undefined
    }
    const events = readSessionEventsSafe(session)
    const prev = groupsBySessionId.get(sid)
    const built = buildGroupRecordFromEvents(
      sid,
      session.header.createdAt,
      events,
      'loaded',
      Boolean(prev?.persisted || ownedPersistenceHandles.has(sid)),
    )
    if (!built) {
      nonGroupSessionIds.add(sid)
      return undefined
    }
    nonGroupSessionIds.delete(sid)
    groupsBySessionId.set(sid, built)
    return built
  }

  const ensureGroupRecord = (sessionOrId: Session | string): InternalGroupRecord | undefined => {
    if (disposed) return undefined
    const sid = normalizeSessionId(sessionOrId)
    if (!sid) return undefined
    if (typeof sessionOrId !== 'string') {
      // R5-A-P2-01: A caller passing a `Session` handle must still hold the live `SessionStore`
      // instance and not target a room currently being deleted.
      if (deletingSessionIds.has(sid) || lookupLiveSession(sessionOrId) !== sessionOrId) {
        return undefined
      }
    }
    const cached = groupsBySessionId.get(sid)
    if (cached) {
      // Upgrade indexed -> loaded if the live session is now open in memory
      if (cached.state === 'indexed') {
        const live = lookupLiveSession(sessionOrId)
        if (live) {
          return hydrateGroupFromSession(live) ?? cached
        }
      }
      return cached
    }
    if (deletingSessionIds.has(sid) || nonGroupSessionIds.has(sid)) {
      return undefined
    }
    const session = lookupLiveSession(sessionOrId)
    if (!session) return undefined
    return hydrateGroupFromSession(session)
  }

  /**
   * Scan durable persistence / sessionQuery for persisted group sessions so restarting the Host
   * immediately restores the sidebar group list with `state: 'indexed'` (`G-P1-04`), and prune
   * stale `indexed` entries whose persisted session logs have been deleted (`P3R2-P2-01`).
   */
  const refreshPersistedGroupIndex = async (): Promise<void> => {
    if (disposed) return
    if (activeIndexScan) {
      rescanPersistedRequested = true
      await activeIndexScan
      if (!disposed && rescanPersistedRequested) {
        rescanPersistedRequested = false
        await refreshPersistedGroupIndex()
      }
      return
    }

    const scan = (async () => {
      const persistence = getSessionPersistenceSvc()
      const sessionQuery = getSessionQuerySvc()
      const scanSource = getPersistedIndexSource()
      if (!scanSource) return

      let changed = false
      let listCompleted = false
      const seenPersistedIds = new Set<string>()
      try {
        if (persistence) {
          const snaps = await persistence.list()
          listCompleted = true
          for (const snap of snaps) {
            if (disposed) return
            const sid = String(snap.header.id).trim().replace(/^s_/, '')
            if (!sid || deletingSessionIds.has(sid)) continue
            seenPersistedIds.add(sid)
            if (snap.header.origin === 'subagent') continue

            const live = getSessionsSvc().get(snap.header.id)
            const existing = groupsBySessionId.get(sid)
            if (live && existing?.state === 'loaded') {
              existing.persisted = true
              continue
            }

            const revKey = snap.revision === undefined ? '' : String(snap.revision)
            if (revKey && persistedScannedRevisions.get(sid) === revKey) {
              continue
            }

            const genBefore = getDeleteGeneration(sid)
            let events: readonly SessionEvent[] = []
            let readOk = false
            let isSubagent = false
            try {
              const handle = await persistence.open(snap.header.id, 'read')
              try {
                if (handle.header.origin === 'subagent') {
                  isSubagent = true
                  nonGroupSessionIds.add(sid)
                } else {
                  const res = await handle.read(0)
                  events = res.events
                  readOk = true
                }
              } finally {
                await handle.close().catch(() => {})
              }
            } catch {
              // Fallback to sessionQuery observation if direct persistence read failed
              if (sessionQuery?.observeSession) {
                try {
                  const obs = await sessionQuery.observeSession(snap.header.id)
                  try {
                    if (obs.header.origin === 'subagent') {
                      isSubagent = true
                      nonGroupSessionIds.add(sid)
                    } else {
                      events = obs.events
                      readOk = true
                    }
                  } finally {
                    obs[Symbol.dispose]?.()
                  }
                } catch {
                  // Ignore unreadable/corrupt individual session
                }
              }
            }

            if (isSubagent || !readOk || isDeletedOrDeleting(sid, genBefore)) continue
            if (revKey) persistedScannedRevisions.set(sid, revKey)

            const built = buildGroupRecordFromEvents(
              sid,
              snap.header.createdAt,
              events,
              live ? 'loaded' : 'indexed',
              true,
            )
            if (built) {
              nonGroupSessionIds.delete(sid)
              groupsBySessionId.set(sid, built)
              changed = true
            }
          }
        } else if (sessionQuery?.listSessions && sessionQuery.observeSession) {
          const listed = await sessionQuery.listSessions()
          listCompleted = true
          for (const item of listed) {
            if (disposed) return
            const sid = String(item.id).trim().replace(/^s_/, '')
            if (!sid || deletingSessionIds.has(sid)) continue
            seenPersistedIds.add(sid)
            if (item.header.origin === 'subagent') continue
            const existing = groupsBySessionId.get(sid)
            if (existing?.state === 'loaded') continue
            const genBefore = getDeleteGeneration(sid)
            try {
              const obs = await sessionQuery.observeSession(item.id)
              try {
                if (obs.header.origin === 'subagent') {
                  nonGroupSessionIds.add(sid)
                  continue
                }
                if (isDeletedOrDeleting(sid, genBefore)) continue
                const live = getSessionsSvc().get(item.id)
                const built = buildGroupRecordFromEvents(
                  sid,
                  obs.header.createdAt,
                  obs.events,
                  live ? 'loaded' : 'indexed',
                  true,
                )
                if (built) {
                  nonGroupSessionIds.delete(sid)
                  groupsBySessionId.set(sid, built)
                  changed = true
                }
              } finally {
                obs[Symbol.dispose]?.()
              }
            } catch {
              // Ignore unreadable individual session
            }
          }
        }

        // P3R2-P2-01: Prune stale cold `indexed` groups once a full persistence list succeeds,
        // while preserving live sessions and unreadable sessions that still exist on disk.
        if (listCompleted && !disposed) {
          for (const [sid, rec] of [...groupsBySessionId.entries()]) {
            if (rec.state !== 'indexed') continue
            if (seenPersistedIds.has(sid)) continue
            if (getSessionsSvc().get(sid as SessionId)) continue
            groupsBySessionId.delete(sid)
            persistedScannedRevisions.delete(sid)
            nonGroupSessionIds.delete(sid)
            changed = true
          }
          for (const sid of [...persistedScannedRevisions.keys()]) {
            if (!seenPersistedIds.has(sid)) {
              persistedScannedRevisions.delete(sid)
            }
          }
          // R5-B-P1-01: Mark persisted index ready ONLY after a full scan completes cleanly,
          // always triggering a snapshot push on the `false -> true` transition even when 0 cold rooms exist.
          if (!persistedIndexReady || indexedPersistenceSource !== scanSource) {
            persistedIndexReady = true
            indexedPersistenceSource = scanSource
            changed = true
          }
        }
      } catch (err) {
        logger.warn(`Failed to scan persisted group sessions: ${String(err)}`)
        if (!disposed && (persistedIndexReady || indexedPersistenceSource !== undefined)) {
          persistedIndexReady = false
          indexedPersistenceSource = undefined
          changed = true
        }
      }

      if (changed && !disposed) {
        emitChange()
      }
    })().finally(() => {
      activeIndexScan = null
    })

    activeIndexScan = scan
    await scan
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

  const resolveFileBlockForGroup = (block: FileBlock): string => {
    const att = block.attachment as FileBlock['attachment'] & { id?: string }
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
    if (hostPath) {
      const inlineText = readSmallUtf8TextFileSafe(hostPath)
      if (inlineText !== null) {
        return `${handleLine}\n<file-content name=${JSON.stringify(att.name)}>\n${inlineText}\n</file-content>`
      }
    }
    return handleLine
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
    const cleanHumanName = humanDisplayName.trim() || getHumanDisplayName()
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
        out.push({
          id: attId,
          attachmentId: attId,
          kind: 'file',
          name: att.name,
          mimeType: 'text/plain',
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

  const readGroupSessionEvents = async (
    sid: string,
    options?: { readonly cacheIndexed?: boolean },
  ): Promise<{ readonly events: readonly SessionEvent[]; readonly rec: InternalGroupRecord } | null> => {
    if (disposed || deletingSessionIds.has(sid)) return null
    const live = lookupLiveSession(sid)
    if (live) {
      if (live.header.origin === 'subagent') {
        nonGroupSessionIds.add(sid)
        return null
      }
      const rec = ensureGroupRecord(live)
      if (!rec) return null
      return { events: readSessionEventsSafe(live), rec }
    }

    const genBefore = getDeleteGeneration(sid)
    const shouldCache = options?.cacheIndexed !== false

    const persistence = getSessionPersistenceSvc()
    if (persistence) {
      try {
        const handle = await persistence.open(sid as SessionId, 'read')
        try {
          // P1-04: Reject DSH subagent child logs from header BEFORE reading or caching
          if (handle.header.origin === 'subagent') {
            nonGroupSessionIds.add(sid)
            return null
          }
          const readRes = await handle.read(0)
          // P1-03: Re-check deletion/lifecycle state AFTER await before caching or returning
          if (isDeletedOrDeleting(sid, genBefore)) return null
          const built = buildGroupRecordFromEvents(
            sid,
            handle.header.createdAt,
            readRes.events,
            'indexed',
            true,
          )
          if (!built) return null
          if (shouldCache && !groupsBySessionId.has(sid) && !isDeletedOrDeleting(sid, genBefore)) {
            groupsBySessionId.set(sid, built)
          }
          return { events: readRes.events, rec: groupsBySessionId.get(sid) ?? built }
        } finally {
          await handle.close().catch(() => {})
        }
      } catch (err) {
        if (!isSessionNotFoundError(err)) {
          // Fall through to sessionQuery fallback if present
        } else {
          return null
        }
      }
    }

    const sessionQuery = getSessionQuerySvc()
    if (sessionQuery?.observeSession) {
      try {
        const obs = await sessionQuery.observeSession(sid as SessionId)
        try {
          if (obs.header.origin === 'subagent') {
            nonGroupSessionIds.add(sid)
            return null
          }
          if (isDeletedOrDeleting(sid, genBefore)) return null
          const built = buildGroupRecordFromEvents(
            sid,
            obs.header.createdAt,
            obs.events,
            'indexed',
            true,
          )
          if (!built) return null
          if (shouldCache && !groupsBySessionId.has(sid) && !isDeletedOrDeleting(sid, genBefore)) {
            groupsBySessionId.set(sid, built)
          }
          return { events: obs.events, rec: groupsBySessionId.get(sid) ?? built }
        } finally {
          obs[Symbol.dispose]?.()
        }
      } catch {
        return null
      }
    }

    return null
  }

  const getGroupMessages = async (
    sessionOrId: Session | string,
    options?: GetGroupMessagesOptions,
  ): Promise<GroupMessagesPageResult> => {
    const sid = normalizeSessionId(sessionOrId)
    const beforeSeq = assertOptionalBeforeSeq(options?.beforeSeq)
    const limit = assertMessagesLimit(options?.limit)

    const loaded = await readGroupSessionEvents(sid)
    if (!loaded) {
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
    if (!sid || deletingSessionIds.has(sid)) return null

    const genBefore = getDeleteGeneration(sid)
    const loaded = await readGroupSessionEvents(sid)
    if (!loaded || isDeletedOrDeleting(sid, genBefore)) return null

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
      if (isDeletedOrDeleting(sid, genBefore)) return null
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
      if (isDeletedOrDeleting(sid, genBefore)) return null
      if (!rawBytes) return null
      return {
        kind: 'file',
        name: matchedFile.name,
        mimeType: 'text/plain; charset=utf-8',
        bytes: rawBytes,
      }
    }

    return null
  }

  const buildUserMessageWithAttachments = async (input: {
    readonly text?: string
    readonly attachments?: readonly GroupSendAttachmentInput[]
  }): Promise<{ readonly userMessage: UserMessage; readonly triggerText: string }> => {
    const rawText = input.text === undefined ? '' : assertOptionalString(input.text, 'text') ?? ''
    const cleanText = rawText.trim()
    const validatedAttachments = validateGroupSendAttachments(input.attachments)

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
        if (att.kind === 'image') {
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
        group.speakerAttributions.set(rec.messageId, attrView)
        group.speakerByMessageId.set(rec.messageId, {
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
      for (const observer of requestObservers) {
        try {
          observer(info)
        } catch {
          // Observer isolation
        }
      }
    },
    consumePendingHumanSpeaker,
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

  const toGroupView = (
    rec: InternalGroupRecord,
    options?: { readonly includeAllSpeakers?: boolean },
  ): GroupSessionView => {
    const members = resolveRosterMembers(rec.memberAgentIds)
    const totalCount = rec.speakerAttributions.size
    const includeAll = options?.includeAllSpeakers === true
    const entries = [...rec.speakerAttributions.entries()]
    const selectedEntries =
      includeAll || entries.length <= SSE_SPEAKER_WINDOW
        ? entries
        : entries.slice(-SSE_SPEAKER_WINDOW)
    const truncated = !includeAll && entries.length > SSE_SPEAKER_WINDOW

    const speakerRecord: Record<string, GroupSpeakerAttributionView> = {}
    for (const [mid, attr] of selectedEntries) {
      speakerRecord[mid] = enrichSpeakerAttribution(attr)
    }
    const memoryMode = resolveEffectiveMemoryMode(rec)
    const effectiveHuman = resolveEffectiveHumanIdentity(rec)
    const liveSession = lookupLiveSession(rec.sessionId)
    const memoryModeLocked =
      rec.hasTurnStarted ||
      rec.speakerAttributions.size > 0 ||
      (liveSession ? readSessionEventsSafe(liveSession).some(e => e.type === 'turn/start') : false)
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
    // Only inspect live sessions that are neither known groups nor in the O(1) negative cache (`G-P2-03`)
    for (const session of getSessionsSvc().list()) {
      const sid = normalizeSessionId(session)
      if (!groupsBySessionId.has(sid) && !nonGroupSessionIds.has(sid)) {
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

    const activeIndexSource = getPersistedIndexSource()
    const indexReady =
      activeIndexSource === undefined
        ? true
        : persistedIndexReady && indexedPersistenceSource === activeIndexSource

    return {
      revision,
      defaultRoutingMode: getDefaultRoutingMode(),
      defaultMaxRelayHops: getDefaultMaxRelayHops(),
      humanDisplayName: getHumanDisplayName(),
      interruptActiveStreamOnUserMessage: getInterruptActiveStream(),
      enablePerTurnMemoryRecall: getEnablePerTurnRecall(),
      sharePublicFactsInGroup: getSharePublicFacts(),
      memoryConnected: Boolean(getMemorySvc() && !getMemorySvc()?.isDisposed),
      indexReady,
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
              ) => Promise<{ readonly inputModalities?: readonly string[] }>
            })
          | undefined
      }
    ).get('llm')

    const members = resolveRosterMembers(rec.memberAgentIds)
    const routes: Array<{ readonly provider: string; readonly model: string }> = []
    const routeKeys = new Set<string>()
    for (const m of members) {
      if (m.primaryModel?.provider && m.primaryModel?.model) {
        const key = modelCacheKey(m.primaryModel)
        if (!routeKeys.has(key)) {
          routeKeys.add(key)
          routes.push(m.primaryModel)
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
      extraCurRoute !== undefined && !modelVisionSupportCache.has(modelCacheKey(extraCurRoute))
    const allRoutesCached =
      routes.every(r => modelVisionSupportCache.has(modelCacheKey(r))) && !extraCurNeedsLookup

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

    const lookupOne = async (route: { readonly provider: string; readonly model: string }) => {
      if (signal?.aborted) {
        throw toAbortError(signal.reason, 'Vision model probe aborted')
      }
      const key = modelCacheKey(route)
      const cached = modelVisionSupportCache.get(key)
      if (cached !== undefined) {
        return { route, supportsImage: cached }
      }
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
        modelVisionSupportCache.set(key, supportsImage)
        return { route, supportsImage }
      } catch (err) {
        if (signal?.aborted || isAbortLikeError(err)) {
          throw err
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
    if (ownedGroupAgents.has(sid) || agents.get(session.id)) return undefined

    const ownerCtx = getRoomOwnerCtx()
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
        await ensurePersistenceReady(sid, signal)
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
        if (!disposed && !deletingSessionIds.has(sid) && !isAbortLikeError(err)) {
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
  ): (() => Promise<void>) => {
    const ownerCtx = getRoomOwnerCtx()
    // Single ordered LIFO teardown (`dsh-session` composite lifecycle contract / `P3R3-P1-02`, `A-P2-01`):
    // 1. Abort active init/turn & wait for `whenIdle()` + `turn/end (aborted)` while session & writer stay live
    // 2. Dispose & detach GroupSessionAgent and its scope
    // 3. Flush & close owned JSONL write handle
    // 4. Detach session from SessionStore last
    const disposeEffect = ownerCtx.effect(function* () {
      yield () => {
        const unregMem = memorySessionDisposers.get(sid)
        if (unregMem) {
          memorySessionDisposers.delete(sid)
          try {
            unregMem()
          } catch {
            // Ignore memory disposer unlink errors
          }
        }
        roomLifecycleDisposers.delete(sid)
        const detach = getDetachSession()
        clearDetachSession()
        detach?.()
      }
      yield async () => {
        const pendingInit = pendingPersistenceInit.get(sid)
        if (pendingInit) {
          await pendingInit.catch(() => {})
        }
        const handle = ownedPersistenceHandles.get(sid)
        if (handle) {
          ownedPersistenceHandles.delete(sid)
          try {
            await handle.flush()
          } catch {
            // Ignore flush errors on teardown; close() also drains buffered events
          } finally {
            await handle.close().catch(() => {})
          }
        }
      }
      yield async () => {
        const ownedEntry = ownedGroupAgents.get(sid)
        if (ownedEntry) {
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
        const activeAgent = ownedEntry?.agent ?? getFallbackOwnedAgent()
        activeAgent?.prepareShutdown()
        orchestrator.interruptRelay(sid, {
          abortActiveStream: true,
          cancelPendingQueue: true,
        })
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
            // Bounded shutdown cap (`P3R4-P2-04`, `R2-P2-02`): return promptly while leaving scope
            // disposal gated behind `announceSettled` and open turn recovery to DSH startup replay.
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

    const disposeRoom = async (): Promise<void> => {
      await disposeEffect()
    }
    roomLifecycleDisposers.set(sid, disposeRoom)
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

  const createGroupSession = (input: CreateGroupSessionInput): GroupSessionView => {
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

    const groupId = `grp_${randomUUID().slice(0, 8)}`
    const createdAt = new Date().toISOString()
    const memberNames = resolveRosterMembers(members).map(m => m.displayName)
    const title = rawTitle?.trim() || `${memberNames.join(' & ')}`

    // v1 Discipline: Group sessions strictly mark `agentPreset: 'apsis-chat'`
    // and NEVER set `header.origin = 'group-chat'` (DSH `validateSessionHeader` only admits `'subagent'`).
    const sessionsStore = getSessionsSvc() as SessionStore & {
      prepare?: SessionStore['prepare']
      enter?: SessionStore['enter']
      announce?: SessionStore['announce']
    }
    const supportsCompositeLifecycle =
      typeof sessionsStore.prepare === 'function' &&
      typeof sessionsStore.enter === 'function' &&
      typeof sessionsStore.announce === 'function'

    const sessionId = brandString<SessionId>(randomUUID())
    const sid = normalizeSessionId(sessionId)
    let session!: Session
    let detachSession: (() => void) | undefined
    let ownedAgent: GroupSessionAgent | undefined

    if (supportsCompositeLifecycle) {
      session = sessionsStore.prepare!(sessionId, {
        meta: {
          agentPreset: 'apsis-chat',
          cwd: resolvedCwd,
        },
      })
      registerOwnedRoomCompositeLifecycle(
        sid,
        () => detachSession,
        () => {
          detachSession = undefined
        },
        () => ownedAgent,
      )

      detachSession = sessionsStore.enter!(session)
      sessionsStore.announce!(session)
    } else {
      session = sessionsStore.create(sessionId, {
        meta: {
          agentPreset: 'apsis-chat',
          cwd: resolvedCwd,
        },
      })
    }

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

    const rec: InternalGroupRecord = {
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
      speakerByMessageId: new Map(),
      humanSpeakerByMessageId: new Map(),
    }
    nonGroupSessionIds.delete(sid)
    groupsBySessionId.set(sid, rec)
    ownedPersistenceSessions.add(sid)
    void attachOwnedPersistenceHandle(session)
    ownedAgent = registerOwnedGroupAgent(session, rec)
    probeGroupVisionModels(rec, ownedAgent)
    emitChange()
    return toGroupView(rec, { includeAllSpeakers: true })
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
    if (deletingSessionIds.has(sid)) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }

    const existingPending = pendingRoomOpens.get(sid)
    if (existingPending) {
      return await existingPending
    }

    // R4-A-P1-01: Refuse reopening while a retiring agent from a timed-out delete is still in DSH's registry.
    assertNoTearingDownOrStaleAgent(sid)

    const openAbort = new AbortController()
    pendingRoomOpenAborts.set(sid, openAbort)

    const activationPromise = (async (): Promise<GroupSessionView> => {
      // 1. Idempotent fast-path when already loaded in memory
      const liveExisting = lookupLiveSession(sid)
      if (liveExisting) {
        assertNoTearingDownOrStaleAgent(sid, liveExisting)
        const rec = ensureGroupRecord(liveExisting)
        if (!rec) {
          throw new GroupChatError(
            `Group chat session "${sid}" was not found.`,
            'APSIS_GROUP_NOT_FOUND',
            404,
          )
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
        await probeGroupVisionModels(
          rec,
          ownedGroupAgents.get(sid)?.agent ?? lookupLiveAgent(sid),
          openAbort.signal,
        ).catch(() => {})
        return toGroupView(rec, { includeAllSpeakers: true })
      }

      // 2. Cold room hydration from durable `sessionPersistence`
      //    P2-01: Never promote a query-only room without durable write capability.
      const persistence = getSessionPersistenceSvc()
      const sessionQuery = getSessionQuerySvc()
      const sessionsStore = getSessionsSvc() as SessionStore & {
        prepare?: SessionStore['prepare']
        enter?: SessionStore['enter']
        announce?: SessionStore['announce']
      }
      const supportsCompositeLifecycle =
        typeof sessionsStore.prepare === 'function' &&
        typeof sessionsStore.enter === 'function' &&
        typeof sessionsStore.announce === 'function'

      const genBefore = getDeleteGeneration(sid)
      const assertOpenStillValid = (): void => {
        if (disposed || !isContextFiberActive(ctx)) {
          throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
        }
        if (deletingSessionIds.has(sid) || getDeleteGeneration(sid) !== genBefore) {
          throw new GroupChatError(
            `Group chat session "${sid}" was not found.`,
            'APSIS_GROUP_NOT_FOUND',
            404,
          )
        }
      }

      let session: Session | undefined
      let detachSession: (() => void) | undefined
      let ownedAgent: GroupSessionAgent | undefined
      let disposeLifecycle: (() => Promise<void>) | undefined
      let openedHandle: OptionalSessionHandle | undefined

      try {
        if (persistence) {
          try {
            openedHandle = await persistence.open(sid as SessionId, 'write')
          } catch (err) {
            if (isSessionNotFoundError(err)) {
              groupsBySessionId.delete(sid)
              throw new GroupChatError(
                `Group chat session "${sid}" was not found.`,
                'APSIS_GROUP_NOT_FOUND',
                404,
              )
            }
            throw err
          }

          assertOpenStillValid()

          // P1-04: Reject DSH subagent child logs from header BEFORE reading or appending recovery events
          if (openedHandle.header.origin === 'subagent') {
            nonGroupSessionIds.add(sid)
            await openedHandle.close().catch(() => {})
            openedHandle = undefined
            throw new GroupChatError(
              `Group chat session "${sid}" was not found.`,
              'APSIS_GROUP_NOT_FOUND',
              404,
            )
          }

          const coldRead = await openedHandle.read(0)
          assertOpenStillValid()
          const verifiedGroup = buildGroupRecordFromEvents(
            sid,
            openedHandle.header.createdAt,
            coldRead.events,
            'loaded',
            true,
          )
          if (!verifiedGroup) {
            await openedHandle.close().catch(() => {})
            openedHandle = undefined
            throw new GroupChatError(
              `Group chat session "${sid}" was not found.`,
              'APSIS_GROUP_NOT_FOUND',
              404,
            )
          }

          const closers = interruptedTurnClosers(coldRead.events)
          if (closers.length > 0) {
            await openedHandle.append(closers)
            assertOpenStillValid()
          }
          const seedEvents = [...coldRead.events, ...closers]
          const inheritedCount = openedHandle.inheritedEventCount ?? SessionLogOffset(0)

          if (supportsCompositeLifecycle) {
            const ownerCtx = persistenceAndAgentsScopeCtx ?? persistenceScopeCtx ?? ctx
            if (!isContextFiberActive(ownerCtx)) {
              throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
            }
            session = sessionsStore.prepare!(
              openedHandle.header.id,
              coldRead.eventState !== undefined
                ? {
                    seed: seedEvents,
                    meta: structuredClone(openedHandle.header),
                    inheritedEventCount: inheritedCount,
                    eventState: coldRead.eventState,
                  }
                : {
                    seed: seedEvents,
                    meta: {
                      ...(openedHandle.header.cwd ? { cwd: openedHandle.header.cwd } : {}),
                      ...(openedHandle.header.agentPreset
                        ? { agentPreset: openedHandle.header.agentPreset }
                        : { agentPreset: 'apsis-chat' }),
                      createdAt: openedHandle.header.createdAt,
                      isSeeded: openedHandle.header.isSeeded,
                      ...(openedHandle.header.parentSession
                        ? { parentSession: openedHandle.header.parentSession }
                        : {}),
                    },
                    inheritedEventCount: inheritedCount,
                  },
            )
            // Persist any constructor-added suffix (e.g. `session/end-seed`) before live routing starts
            const unstoredSuffix = session.snapshotEvents(SessionLogOffset(seedEvents.length))
            if (unstoredSuffix.length > 0) {
              await openedHandle.append(unstoredSuffix)
              assertOpenStillValid()
            }
            await openedHandle.flush().catch(() => {})
            assertOpenStillValid()

            if (!isContextFiberActive(ownerCtx)) {
              throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
            }

            // P1-05: Register lifecycle + enter/announce session BEFORE transferring writer ownership
            // to `ownedPersistenceHandles`, so any inactive-context or registration failure closes
            // `openedHandle` immediately in `catch`.
            disposeLifecycle = registerOwnedRoomCompositeLifecycle(
              sid,
              () => detachSession,
              () => {
                detachSession = undefined
              },
              () => ownedAgent,
            )
            if (disposed || !roomLifecycleDisposers.has(sid) || !isContextFiberActive(ownerCtx)) {
              throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
            }
            detachSession = sessionsStore.enter!(session)
            sessionsStore.announce!(session)
            assertOpenStillValid()
            if (!isContextFiberActive(ownerCtx)) {
              throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
            }

            ownedPersistenceHandles.set(sid, openedHandle)
            ownedPersistenceSessions.add(sid)
            openedHandle = undefined // Ownership transferred ONLY after lifecycle & session registration succeeded
          } else {
            assertOpenStillValid()
            session = sessionsStore.create(openedHandle.header.id, {
              seed: seedEvents,
              inheritedEventCount: inheritedCount,
              meta: {
                ...(openedHandle.header.cwd ? { cwd: openedHandle.header.cwd } : {}),
                ...(openedHandle.header.agentPreset
                  ? { agentPreset: openedHandle.header.agentPreset }
                  : { agentPreset: 'apsis-chat' }),
                createdAt: openedHandle.header.createdAt,
                isSeeded: openedHandle.header.isSeeded,
              },
            })
            const unstoredSuffix = session.snapshotEvents(SessionLogOffset(seedEvents.length))
            if (unstoredSuffix.length > 0) {
              await openedHandle.append(unstoredSuffix)
              assertOpenStillValid()
            }
            ownedPersistenceHandles.set(sid, openedHandle)
            ownedPersistenceSessions.add(sid)
            openedHandle = undefined
          }
        } else if (sessionQuery?.observeSession || groupsBySessionId.has(sid)) {
          // P2-01: Query-only fallback cannot persist writes — verify whether the room actually exists
          // (so unknown/subagent IDs still return 404), then fail closed with 503!
          let existsAsGroup = groupsBySessionId.has(sid)
          if (!existsAsGroup && sessionQuery?.observeSession) {
            try {
              const obs = await sessionQuery.observeSession(sid as SessionId)
              try {
                if (obs.header.origin === 'subagent') {
                  nonGroupSessionIds.add(sid)
                  existsAsGroup = false
                } else {
                  existsAsGroup =
                    buildGroupRecordFromEvents(
                      sid,
                      obs.header.createdAt,
                      obs.events,
                      'indexed',
                      true,
                    ) !== undefined
                }
              } finally {
                obs[Symbol.dispose]?.()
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
        hydrated.state = 'loaded'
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
        if (openedHandle) {
          const toClose = openedHandle
          openedHandle = undefined
          await toClose.close().catch(() => {})
        }
        if (disposeLifecycle) {
          await disposeLifecycle().catch(() => {})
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
          const transferred = ownedPersistenceHandles.get(sid)
          if (transferred) {
            ownedPersistenceHandles.delete(sid)
            ownedPersistenceSessions.delete(sid)
            await transferred.close().catch(() => {})
          }
          if (detachSession) {
            detachSession()
            detachSession = undefined
          }
        }
        ownedPersistenceSessions.delete(sid)
        failedInitGroupErrors.delete(sid)
        const rolledBackRec = groupsBySessionId.get(sid)
        if (rolledBackRec && !lookupLiveSession(sid)) {
          rolledBackRec.state = 'indexed'
          emitChange()
        }
        throw err
      }
    })().finally(() => {
      if (pendingRoomOpens.get(sid) === activationPromise) {
        pendingRoomOpens.delete(sid)
      }
      if (pendingRoomOpenAborts.get(sid) === openAbort) {
        pendingRoomOpenAborts.delete(sid)
      }
    })

    pendingRoomOpens.set(sid, activationPromise)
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

    if (titleChanged && nextTitle.length > 0) {
      appendSessionTitleSafe(session, nextTitle)
    }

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
    if (typeof persistence.open !== 'function') return
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        const probe = await persistence.open(sid as SessionId, 'write')
        await probe.close().catch(() => {})
        return
      } catch (err) {
        if (isSessionNotFoundError(err)) {
          return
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
        // Other open errors (e.g., corrupted JSONL) should not block physical deletion
        return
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

    // P1-04: Reject live subagent child immediately as non-group (404)
    const liveBeforeDelete = lookupLiveSession(sid)
    if (liveBeforeDelete && liveBeforeDelete.header.origin === 'subagent') {
      nonGroupSessionIds.add(sid)
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }

    let rec = ensureGroupRecord(sid)
    if (!rec) {
      await refreshPersistedGroupIndex()
      rec = ensureGroupRecord(sid)
    }
    if (!rec) {
      // Last-chance direct check against persistence (rejects subagents via header check first)
      const probed = await readGroupSessionEvents(sid, { cacheIndexed: false })
      rec = probed?.rec
    }
    if (!rec) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }

    // P2-01 & R4-A-P3-01: Fail closed when durable delete capability is unavailable for a truly persisted room
    const persistence = getSessionPersistenceSvc()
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

    // P1-03: Bump deletion generation immediately so any in-flight cold read / send fails closed
    bumpDeleteGeneration(sid)
    deletingSessionIds.add(sid)
    try {
      // R2-P2-01: Proactively abort any in-flight `open_group` activation & agent init BEFORE
      // awaiting `pendingOpen`, eliminating wait cycles and releasing the persistence write handle immediately.
      const pendingOpenAbort = pendingRoomOpenAborts.get(sid)
      if (pendingOpenAbort && !pendingOpenAbort.signal.aborted) {
        pendingOpenAbort.abort(
          toAbortError({ kind: 'disposed' }, `Group chat session "${sid}" deleted during open`),
        )
      }
      ownedGroupAgents.get(sid)?.agent.prepareShutdown()
      const pendingOpen = pendingRoomOpens.get(sid)
      if (pendingOpen) {
        await pendingOpen.catch(() => {})
      }

      // 1. Stop active relay immediately
      stopGroupRelay(sid, { abortActiveStream: true })

      // 2. Tear down live GroupSessionAgent, native ReactLoopAgent (+ agent.scope & owned writer),
      //    owned persistence handle, and live Session BEFORE deleting durable files.
      const unregMem = memorySessionDisposers.get(sid)
      if (unregMem) {
        memorySessionDisposers.delete(sid)
        try {
          unregMem()
        } catch {
          // Ignore
        }
      }

      const disposeRoom = roomLifecycleDisposers.get(sid)
      if (disposeRoom) {
        roomLifecycleDisposers.delete(sid)
        await Promise.resolve(disposeRoom()).catch(() => {})
      } else {
        const ownedEntry = ownedGroupAgents.get(sid)
        if (ownedEntry) {
          await ownedEntry.dispose().catch(() => {})
        } else {
          // P1-01: First run captured native `AgentHandle.dispose()` (cancels agent, awaits idle,
          // disposes `agent.scope`, closes JSONL write handle, and detaches both agent & session).
          const capturedAgentDispose = capturedExternalAgentDisposers.get(sid)
          if (capturedAgentDispose) {
            capturedExternalAgentDisposers.delete(sid)
            await Promise.resolve(capturedAgentDispose()).catch(() => {})
          }
          const extAgent = lookupLiveAgent(sid)
          if (extAgent) {
            if (tearingDownOwnedAgents.has(extAgent) || extAgent instanceof GroupSessionAgent) {
              // R3-P2-01: An owned `GroupSessionAgent` already tearing down can remain in DSH's
              // `agents` registry while `entry.announcing === true` defers detach. Never treat it
              // as an external agent or block unboundedly in `whenIdle()` / raw `scope.dispose()`;
              // let the registry check below return retryable `409 APSIS_GROUP_BUSY`.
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
              const extAgentDetach = capturedExternalAgentDetachers.get(sid)
              if (extAgentDetach) {
                capturedExternalAgentDetachers.delete(sid)
                try {
                  extAgentDetach()
                } catch {
                  // Ignore
                }
              }
            }
          }
        }
        await waitBoundedDrain([orchestrator.waitSessionIdle(sid)], getShutdownDrainTimeoutMs())

        const pendingInit = pendingPersistenceInit.get(sid)
        if (pendingInit) {
          await pendingInit.catch(() => {})
        }
        const ownedHandle = ownedPersistenceHandles.get(sid)
        if (ownedHandle) {
          ownedPersistenceHandles.delete(sid)
          try {
            await ownedHandle.flush()
          } catch {
            // Ignore
          } finally {
            await ownedHandle.close().catch(() => {})
          }
        }

        const extSessionDetach = capturedExternalSessionDetachers.get(sid)
        if (extSessionDetach) {
          capturedExternalSessionDetachers.delete(sid)
          try {
            extSessionDetach()
          } catch {
            // Ignore
          }
        }

        const sessionsSvc = getSessionsSvc() as SessionStore & {
          detach?(id: SessionId): boolean
        }
        if (typeof sessionsSvc.detach === 'function') {
          try {
            sessionsSvc.detach(sid as SessionId)
          } catch {
            // Ignore
          }
        }
      }

      // P1-01: Verify BOTH `agents` and `sessions` registries are empty of the room BEFORE any file deletion.
      if (
        lookupLiveAgent(sid) !== undefined ||
        getSessionsSvc().get(sid as SessionId) !== undefined
      ) {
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

      // 3. Remove durable session via `apsisMemory.deleteSessionCascade` if connected.
      //    P1-02: NEVER swallow non-NotFound errors from `deleteSessionCascade` — propagate them so
      //    memory's `pendingDelete` contract remains intact and the session log stays retryable!
      const memorySvc = getMemorySvc()
      if (
        memorySvc &&
        !memorySvc.isDisposed &&
        typeof memorySvc.deleteSessionCascade === 'function'
      ) {
        await memorySvc.deleteSessionCascade(sid, { forbidLive: false })
      }

      // 4. Ensure persisted session artifact is physically purged even when `@apsis-ai/memory` is disabled
      if (persistence) {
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

      const sessionQuery = getSessionQuerySvc()
      if (sessionQuery?.searchSessions) {
        try {
          await sessionQuery.searchSessions({
            query: 'apsis_group_delete_reconcile_probe',
            limit: 1,
          })
        } catch {
          // Ignore optional search index reconciliation errors
        }
      }

      // 5. Immediately purge ALL in-memory tracking maps (ZERO stale `indexed` ghosts)
      bumpDeleteGeneration(sid)
      pendingInMemoryDeleteIds.delete(sid)
      clearPendingHumanSpeakersForSession(sid)
      orchestrator.cleanupSession(sid)
      groupsBySessionId.delete(sid)
      persistedScannedRevisions.delete(sid)
      nonGroupSessionIds.delete(sid)
      ownedPersistenceSessions.delete(sid)
      ownedPersistenceHandles.delete(sid)
      pendingPersistenceInit.delete(sid)
      unreportedPersistenceError.delete(sid)
      failedInitGroupErrors.delete(sid)
      pendingVisionProbes.delete(sid)
      visionProbeRevision.delete(sid)
      pendingWakeOnIdle.delete(sid)
      groupPreStepWakeCandidates.delete(sid)
      activeCompactions.delete(sid)
      pendingRetryAdmissions.delete(sid)
      activeRetries.delete(sid)
      lastExternalAgentErrors.delete(sid)
      capturedExternalAgentDisposers.delete(sid)
      capturedExternalAgentDetachers.delete(sid)
      capturedExternalSessionDetachers.delete(sid)

      // 6. Broadcast `room_deleted` to room SSE subscribers, close their streams, and update global `groups` SSE
      emitRoomEvent(sid, { type: 'room_deleted', sessionId: sid })
      webBridge?.closeRoomSubscribers(sid)
      emitChange()

      return { deleted: true, sessionId: sid }
    } catch (err) {
      // P1-02 & R4-A-P3-01: Preserve retryability if deletion aborted/failed while durable storage
      // still exists; for pure in-memory rooms without persistence whose retiring agent is still
      // detaching, track for immediate cleanup on `agent/disposed` without falsely marking `indexed`.
      if (!disposed) {
        const stillLive = lookupLiveSession(sid)
        if (stillLive) {
          rec.state = 'loaded'
          groupsBySessionId.set(sid, rec)
        } else if (rec.persisted || persistence !== undefined) {
          rec.state = 'indexed'
          groupsBySessionId.set(sid, rec)
        } else if (lookupLiveAgent(sid) !== undefined) {
          pendingInMemoryDeleteIds.add(sid)
        } else {
          pendingInMemoryDeleteIds.delete(sid)
          groupsBySessionId.delete(sid)
          emitRoomEvent(sid, { type: 'room_deleted', sessionId: sid })
          webBridge?.closeRoomSubscribers(sid)
        }
        emitChange()
      }
      throw err
    } finally {
      deletingSessionIds.delete(sid)
    }
  }

  const buildRunContextForRecord = (
    session: Session,
    rec: InternalGroupRecord,
  ): {
    readonly session: Session
    readonly groupId: string
    readonly memberAgentIds: readonly string[]
    readonly getLiveMemberAgentIds: () => readonly string[]
    readonly maxRelayHops: number
    readonly routingMode: GroupRoutingMode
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
      memberAgentIds: rec.memberAgentIds,
      getLiveMemberAgentIds: () => (groupsBySessionId.get(rec.sessionId) ?? rec).memberAgentIds,
      maxRelayHops: rec.maxRelayHops,
      routingMode: rec.routingMode,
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
      deletingSessionIds.has(sid) ||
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
    if (!sid || deletingSessionIds.has(sid)) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    assertNoTearingDownOrStaleAgent(sid)
    const rec = ensureGroupRecord(sessionOrId)
    if (!rec || deletingSessionIds.has(rec.sessionId)) {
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
      ? await buildUserMessageWithAttachments({ text, attachments: options.attachments })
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

    // P1-14: Capture effective human persona at the exact moment this message is sent
    capturePendingHumanSpeaker(liveRec, prepared.userMessage)

    const owned = ownedGroupAgents.get(liveRec.sessionId)
    let result: RunGroupTurnResult
    if (owned) {
      if (tearingDownOwnedAgents.has(owned.agent) || owned.agent.session !== session) {
        throw new GroupChatError(
          `Group chat session "${liveRec.sessionId}" is still finishing shutdown; retry shortly.`,
          'APSIS_GROUP_BUSY',
          409,
        )
      }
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
            beforeStart: () => ensurePersistenceReady(liveRec.sessionId),
            ...(options?.customJudgeInvoker
              ? { customJudgeInvoker: options.customJudgeInvoker }
              : {}),
          },
        )
      }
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
    if (deletingSessionIds.has(rec.sessionId) || lookupLiveSession(session) !== session) {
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

    // P1-14: Capture effective human persona at enqueue time before any queued persona switch
    capturePendingHumanSpeaker(rec, userMessage)

    const owned = ownedGroupAgents.get(rec.sessionId)
    if (owned) {
      if (tearingDownOwnedAgents.has(owned.agent) || owned.agent.session !== session) {
        throw new GroupChatError(
          `Group chat session "${rec.sessionId}" is still finishing shutdown; retry shortly.`,
          'APSIS_GROUP_BUSY',
          409,
        )
      }
      const started = owned.agent.enqueueUserMessage(userMessage, options)
      return {
        accepted: true,
        sessionId: rec.sessionId,
        turn: started.turn,
        mode: 'agent',
      }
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
        beforeStart: () => ensurePersistenceReady(rec.sessionId),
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
    if (!sid || deletingSessionIds.has(sid)) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    assertNoTearingDownOrStaleAgent(sid)
    const rec = ensureGroupRecord(sessionOrId)
    if (!rec || deletingSessionIds.has(rec.sessionId)) {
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
    if (!sid || deletingSessionIds.has(sid)) {
      throw new GroupChatError(
        `Group chat session "${sid}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    assertNoTearingDownOrStaleAgent(sid)
    const rec = ensureGroupRecord(sessionOrId)
    if (!rec || deletingSessionIds.has(rec.sessionId)) {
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
    const prepared = await buildUserMessageWithAttachments({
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

      for (const ev of events) {
        const evSeq = Number(ev.seq)
        if (evSeq >= rootFailedSeq) break
        eventBySeq.set(evSeq, ev)

        if (ev.type === 'turn/start' && typeof ev.data.turn === 'number') {
          currentTurn = ev.data.turn
        } else if (ev.type === 'turn/end') {
          currentTurn = null
        }

        const pluginRec = pluginRecordOf(ev)
        if (pluginRec && pluginRec.type === 'plugin:apsis-group-chat/session' && pluginRec.data) {
          const env = pluginRec.data as GroupSessionEnvelope
          historicalHideHumanIdentity = Boolean(env.hideHumanIdentity)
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
    const requestedMessageId =
      options?.messageId === undefined
        ? undefined
        : assertNonEmptyString(options.messageId, 'messageId')
    const requestedAgentId =
      options?.agentId === undefined ? undefined : assertNonEmptyString(options.agentId, 'agentId')

    if (deletingSessionIds.has(sid)) {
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
    assertNoTearingDownOrStaleAgent(sid)

    pendingRetryAdmissions.add(sid)
    try {
      let liveSession = lookupLiveSession(sid)
      if (!liveSession) {
        // Auto-wake cold indexed rooms so retrying from history works seamlessly without a prior open_group.
        await openGroupSession(sid)
        liveSession = lookupLiveSession(sid)
      }
      if (disposed) {
        throw new GroupChatError('Group chat service is disposed.', 'APSIS_GROUP_DISPOSED', 503)
      }
      const rec = ensureGroupRecord(sid)
      if (!rec || !liveSession || deletingSessionIds.has(sid)) {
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
        await ensurePersistenceReady(sid, signal)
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
              await ensurePersistenceReady(sid, signal)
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

  const stopGroupRelay = (
    sessionOrId: Session | string,
    options?: { readonly abortActiveStream?: boolean },
  ): boolean => {
    const sid = normalizeSessionId(sessionOrId)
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
        const pendingInit = pendingPersistenceInit.get(sid)
        if (pendingInit) {
          await pendingInit.catch(() => {})
        }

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
  for (const session of getSessionsSvc().list()) {
    hydrateGroupFromSession(session)
  }

  // Trigger durable persisted group index scan on startup and whenever persistence/query mounts (`G-P1-04`)
  void refreshPersistedGroupIndex()
  ctx.inject(['sessionPersistence' as never], child => {
    child.effect(() => {
      const currentSource = getPersistedIndexSource()
      if (currentSource !== undefined && indexedPersistenceSource !== currentSource) {
        persistedIndexReady = false
        emitChange()
      }
      void refreshPersistedGroupIndex()
      return () => {}
    })
  })
  ctx.inject(['sessionQuery' as never], child => {
    child.effect(() => {
      const currentSource = getPersistedIndexSource()
      if (currentSource !== undefined && indexedPersistenceSource !== currentSource) {
        persistedIndexReady = false
        emitChange()
      }
      void refreshPersistedGroupIndex()
      return () => {}
    })
  })

  // Refresh snapshot when volatile settings change
  ctx.on('loader/volatile-update' as never, () => {
    emitChange()
  })

  ctx.on('session/created', session => {
    const sid = normalizeSessionId(session)
    if (session.header.origin === 'subagent') {
      nonGroupSessionIds.add(sid)
      return
    }
    if (hydrateGroupFromSession(session)) {
      emitChange()
    }
  })

  // O(1) incremental listener: catches late `plugin:apsis-group-chat/*` records (including after `session/created`),
  // keeps the negative cache & live attribution index accurate without full-log rescans (`G-P2-03`),
  // and settles external `sendGroupMessage` waiters if a claimed native turn aborts before `agent/pre-step` (`P3R4-P1-04`).
  ctx.on('session/event', (session, event) => {
    if (session.header.origin === 'subagent') return
    const sid = normalizeSessionId(session)
    if (event.type === 'turn/start') {
      const existing = groupsBySessionId.get(sid)
      if (existing && !existing.hasTurnStarted) {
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
      if (existing && typeof rawT === 'string') {
        const nextTitle = rawT.trim()
        if (nextTitle.length > 0 && existing.title !== nextTitle) {
          existing.title = nextTitle
          existing.updatedAt = new Date().toISOString()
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
      if (existing && isPublicGroupUserMessage(event.data)) {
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
      }
      return
    }
    const rec = pluginRecordOf(event)
    if (!rec) return
    if (rec.type === 'plugin:apsis-group-chat/session' && rec.data) {
      nonGroupSessionIds.delete(sid)
      if (!groupsBySessionId.has(sid) && !deletingSessionIds.has(sid)) {
        const env = rec.data as GroupSessionEnvelope
        const createdAt = env.createdAt ?? new Date(session.header.createdAt).toISOString()
        const rawHops = env.maxRelayHops ?? getDefaultMaxRelayHops()
        const safeHops =
          typeof rawHops === 'number' && Number.isFinite(rawHops)
            ? Math.max(1, Math.min(10, Math.floor(rawHops)))
            : getDefaultMaxRelayHops()
        groupsBySessionId.set(sid, {
          sessionId: sid,
          groupId: env.groupId,
          state: 'loaded',
          persisted: ownedPersistenceHandles.has(sid),
          title: env.title ?? `Group (${env.memberAgentIds.join(', ')})`,
          topic: env.topic ?? '',
          memberAgentIds: [...env.memberAgentIds],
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
          speakerByMessageId: new Map(),
          humanSpeakerByMessageId: new Map(),
        })
        emitChange()
      }
    } else if (rec.type === 'plugin:apsis-group-chat/roster-updated' && rec.data) {
      const existing = groupsBySessionId.get(sid)
      if (existing) {
        const upd = rec.data as GroupRosterUpdatedEnvelope
        if (Array.isArray(upd.memberAgentIds)) existing.memberAgentIds = [...upd.memberAgentIds]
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
        if (typeof upd.updatedAt === 'string') existing.updatedAt = upd.updatedAt
        emitChange()
      }
    } else if (rec.type === 'plugin:apsis-group-chat/turn-speaker' && rec.data) {
      const existing = groupsBySessionId.get(sid)
      const sp = rec.data as GroupTurnSpeakerEnvelope
      if (existing && sp.messageId && sp.agentId) {
        existing.speakerAttributions.set(sp.messageId, toAttributionView(sp))
        existing.speakerByMessageId.set(sp.messageId, {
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
        hs.messageId &&
        typeof hs.displayName === 'string' &&
        hs.displayName.trim().length > 0
      ) {
        existing.humanSpeakerByMessageId.set(hs.messageId, hs.displayName.trim())
      }
    } else if (rec.type === 'plugin:apsis-memory/session-mode' && rec.data) {
      const existing = groupsBySessionId.get(sid)
      const mode = (rec.data as { mode?: unknown }).mode
      if (existing && (mode === 'incognito' || mode === 'readonly')) {
        existing.memoryMode = mode
        emitChange()
      }
    }
  })

  ctx.on('session/flush', async session => {
    const sid = normalizeSessionId(session)
    const pendingInit = pendingPersistenceInit.get(sid)
    if (pendingInit) {
      await pendingInit.catch(() => {})
      const ownedHandle = ownedPersistenceHandles.get(sid)
      if (ownedHandle) {
        await ownedHandle.flush().catch(() => {})
      }
    }
  })

  ctx.on('session/disposed', session => {
    const sid = normalizeSessionId(session)
    clearPendingHumanSpeakersForSession(sid)
    orchestrator.cleanupSession(sid)
    nonGroupSessionIds.delete(sid)
    pendingWakeOnIdle.delete(sid)
    groupPreStepWakeCandidates.delete(sid)
    ownedPersistenceSessions.delete(sid)
    unreportedPersistenceError.delete(sid)
    failedInitGroupErrors.delete(sid)
    pendingRetryAdmissions.delete(sid)
    activeRetries.delete(sid)
    lastExternalAgentErrors.delete(sid)
    pendingVisionProbes.delete(sid)
    visionProbeRevision.delete(sid)
    capturedExternalSessionDetachers.delete(sid)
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
    const ownedAgent = ownedGroupAgents.get(sid)
    if (ownedAgent) {
      void ownedAgent.dispose().catch(() => {})
    }
    const ownedHandle = ownedPersistenceHandles.get(sid)
    if (ownedHandle) {
      ownedPersistenceHandles.delete(sid)
      void ownedHandle.close().catch(() => {})
    }
    const existing = groupsBySessionId.get(sid)
    if (existing) {
      if (deletingSessionIds.has(sid)) {
        // Keep record intact until `deleteGroupSession` either commits Step 5 (removes it)
        // or fails in Step 3/4 (retains persisted rooms as retryable `indexed`, `P1-02`);
        // never mislabel pure in-memory rooms without persistence as `indexed` (`R4-A-P3-01`).
        if (existing.persisted || getSessionPersistenceSvc() !== undefined) {
          existing.state = 'indexed'
        }
      } else if (existing.persisted || getSessionPersistenceSvc() !== undefined) {
        // Keep persisted groups visible as `indexed` after session disposal (`G-P1-04`)
        existing.state = 'indexed'
        emitChange()
      } else {
        groupsBySessionId.delete(sid)
        emitChange()
      }
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    const sid = normalizeSessionId(agent.id)
    capturedExternalAgentDisposers.delete(sid)
    capturedExternalAgentDetachers.delete(sid)
    // R4-A-P3-01: Once a retiring agent from a timed-out in-memory delete finishes deferred detach,
    // immediately purge the never-persisted room record so no zombie ghost lingers in snapshots.
    if (
      !disposed &&
      pendingInMemoryDeleteIds.has(sid) &&
      !deletingSessionIds.has(sid) &&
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
      if (agent.session.header.origin === 'subagent') return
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
      if (agent.session.header.origin === 'subagent') return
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
        return { kind: 'enter', messages: [] }
      }

      const userMsgs = payload.messages.filter(m => m.source.kind === 'user')
      if (userMsgs.length === 0) {
        return { kind: 'enter', messages: [] }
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
      return { kind: 'enter', messages: [] }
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

  // 5. Mount authenticated HTTP endpoints (`GET /api/apsis/groups/snapshot`, `POST /api/apsis/groups/actions`)
  ctx.inject(['webServer'], child => {
    child.effect(() => {
      const rejectUnauthorized = (req: IncomingMessage): number | undefined => {
        const conn = (
          ctx as unknown as { get(k: 'connection'): HostConnectionGate | undefined }
        ).get('connection')
        // Fail-closed: never admit unauthenticated traffic when the host connection gate is absent.
        if (!conn || typeof conn.requestRejection !== 'function') {
          return 503
        }
        return conn.requestRejection(req)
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
            if (!sid || deletingSessionIds.has(sid)) return null
            const rec = ensureGroupRecord(sid)
            if (!rec) return null
            return orchestrator.getRelayState(sid)
          },
          readRoomAttachment,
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
              `- ${g.title} [${g.state}] (session: ${g.sessionId}, mode: ${g.routingMode}, maxHops: ${String(g.maxRelayHops)}, members: ${g.memberAgentIds.join(', ')})`,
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
            const created = createGroupSession({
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
    getRelayState: sessionOrId => orchestrator.getRelayState(normalizeSessionId(sessionOrId)),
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
    for (const openAbort of pendingRoomOpenAborts.values()) {
      if (!openAbort.signal.aborted) {
        openAbort.abort(toAbortError({ kind: 'disposed' }, 'Group chat service disposed'))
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

    // Phase 3: Drain in-flight cold room activations (`pendingRoomOpens`, `P1-05`) and pending
    // persistence initializations BEFORE sweeping & closing owned persistence handles so no
    // hot-disabled cold-room writer can ever be stranded.
    const inFlightRoomOpens = [...pendingRoomOpens.values()]
    if (inFlightRoomOpens.length > 0) {
      let openDrainTimer: ReturnType<typeof setTimeout> | undefined
      const openDrainTimeout = new Promise<void>(resolveTimeout => {
        openDrainTimer = setTimeout(resolveTimeout, drainBudgetMs)
        if (typeof openDrainTimer === 'object' && typeof openDrainTimer.unref === 'function') {
          openDrainTimer.unref()
        }
      })
      try {
        await Promise.race([Promise.allSettled(inFlightRoomOpens), openDrainTimeout])
      } finally {
        if (openDrainTimer !== undefined) {
          clearTimeout(openDrainTimer)
        }
      }
    }
    const pendingInits = [...pendingPersistenceInit.values()]
    if (pendingInits.length > 0) {
      await Promise.allSettled(pendingInits)
    }
    const openHandles = [...ownedPersistenceHandles.values()]
    ownedPersistenceHandles.clear()
    if (openHandles.length > 0) {
      await Promise.allSettled(
        openHandles.map(async h => {
          try {
            await h.flush()
          } finally {
            await h.close()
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
    pendingRoomOpenAborts.clear()
    lastExternalAgentErrors.clear()
    capturedExternalAgentDisposers.clear()
    capturedExternalAgentDetachers.clear()
    capturedExternalSessionDetachers.clear()
    deletingSessionIds.clear()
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
    persistedIndexReady = false
    indexedPersistenceSource = undefined
    nonGroupSessionIds.clear()
    persistedScannedRevisions.clear()
    ownedPersistenceSessions.clear()
    unreportedPersistenceError.clear()
    modelVisionSupportCache.clear()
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
