import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { resolve } from 'node:path'
import type { ApsisAgentProfileService } from '@apsis-ai/agent-profile'
import type { ApsisCoreInfraService, ApsisFieldUiMeta, ApsisLastError } from '@apsis-ai/core-infra'
import type { Context, Volatile } from '@deepseek-ai/cordis'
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
  type LlmRuntime,
} from '@deepseek-ai/dsh-llm'
import {
  appendPluginRecord,
  pluginRecordOf,
  type Session,
  type SessionEvent,
  type SessionId,
  type SessionStore,
} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import {
  compactGroupSession,
  rewriteCompactionStreamOptionsForGroup,
  type CompactGroupSessionResult,
} from './compaction.js'
import { GroupSessionAgent } from './group-agent.js'
import {
  GroupOrchestrator,
  computeNextTurnNumber,
  type OptionalGroupMemoryProvider,
  type RunGroupTurnResult,
} from './orchestrator.js'
import type { HistoricalSpeakerAttribution, ProjectedSpeakerRequest } from './projection.js'
import type { JudgeRouterInvoker } from './router.js'
import {
  GROUP_CHAT_ACTIONS_PATH,
  GROUP_CHAT_SNAPSHOT_PATH,
  mountGroupChatWebRoutes,
  type GroupChatWebBridgeHandle,
} from './sse-bridge.js'
import {
  GroupChatError,
  type ApsisGroupChatSnapshot,
  type EnqueuedGroupTurnResult,
  type GroupChatClientActionRequest,
  type GroupMemberInfo,
  type GroupRelayLiveState,
  type GroupRosterUpdatedEnvelope,
  type GroupRoutingMode,
  type GroupSessionEnvelope,
  type GroupSessionLoadState,
  type GroupSessionView,
  type GroupSpeakerAttributionView,
  type GroupTurnSpeakerEnvelope,
} from './types.js'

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
  }
}

export interface CreateGroupSessionInput {
  readonly title?: string
  readonly memberAgentIds: readonly string[]
  readonly maxRelayHops?: number
  readonly routingMode?: GroupRoutingMode
  readonly cwd?: string
}

export interface UpdateGroupRosterInput {
  readonly title?: string
  readonly memberAgentIds?: readonly string[]
  readonly maxRelayHops?: number
  readonly routingMode?: GroupRoutingMode
}

export interface GetGroupSpeakersOptions {
  readonly messageIds?: readonly string[]
  readonly sinceTurn?: number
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
  getRelayState(sessionOrId: Session | string): GroupRelayLiveState

  /** Re-scan persisted sessions to refresh the lightweight indexed group list (`G-P1-04`). */
  refreshPersistedGroups(): Promise<void>

  createGroupSession(input: CreateGroupSessionInput): GroupSessionView
  updateGroupRoster(sessionOrId: Session | string, patch: UpdateGroupRosterInput): GroupSessionView

  sendGroupMessage(
    sessionOrId: Session | string,
    text: string,
    options?: {
      readonly customJudgeInvoker?: JudgeRouterInvoker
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
  read(offset?: number, length?: number): Promise<{ readonly events: readonly SessionEvent[] }>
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
}

interface OptionalSessionQuery {
  listSessions?(): Promise<readonly { readonly id: SessionId; readonly header: Session['header'] }[]>
  observeSession?(id: SessionId): Promise<{
    readonly header: Session['header']
    readonly events: readonly SessionEvent[]
    [Symbol.dispose]?: () => void
  }>
}

interface OptionalAttachmentStore {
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
  memberAgentIds: string[]
  maxRelayHops: number
  routingMode: GroupRoutingMode
  readonly createdAt: string
  updatedAt: string
  readonly speakerAttributions: Map<string, GroupSpeakerAttributionView>
  readonly speakerByMessageId: Map<string, HistoricalSpeakerAttribution>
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
  // unwind BEFORE `sessionPersistence` and `agents` tear down (`P3R3-P1-02`).
  let persistenceScopeCtx: Context | undefined
  let persistenceAndAgentsScopeCtx: Context | undefined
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
    { readonly agent: GroupSessionAgent; readonly detach: () => void }
  >()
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
  let activeIndexScan: Promise<void> | null = null
  let rescanPersistedRequested = false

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

  const lookupLiveSession = (sessionOrId: Session | string): Session | undefined => {
    if (typeof sessionOrId !== 'string') return sessionOrId
    const clean = normalizeSessionId(sessionOrId)
    return getSessionsSvc().get(clean as SessionId)
  }

  const lookupLiveAgent = (sessionId: string): Agent | undefined => {
    const agents = getAgentsSvc()
    if (!agents) return undefined
    const clean = sessionId.replace(/^s_/, '')
    return agents.get(clean as SessionId)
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
      throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    }
    return await new Promise<T>((resolvePromise, rejectPromise) => {
      const onAbort = (): void => {
        rejectPromise(signal.reason ?? new DOMException('Aborted', 'AbortError'))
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
      throw signal.reason ?? new DOMException('Aborted', 'AbortError')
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
    const message = err instanceof Error ? err.message : String(err)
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

  const toAttributionView = (sp: GroupTurnSpeakerEnvelope): GroupSpeakerAttributionView => ({
    messageId: sp.messageId,
    turn: sp.turn,
    agentId: sp.agentId,
    displayName: sp.displayName || sp.agentId,
    relayHop: sp.relayHop,
    ...(sp.provider ? { provider: sp.provider } : {}),
    ...(sp.model ? { model: sp.model } : {}),
    ...(sp.recallSummary && sp.recallSummary.length > 0
      ? { recallSummary: sp.recallSummary }
      : {}),
    ...(sp.error ? { error: sp.error } : {}),
  })

  const buildGroupRecordFromEvents = (
    sid: string,
    headerCreatedAt: number,
    events: readonly SessionEvent[],
    state: GroupSessionLoadState,
    persisted: boolean,
  ): InternalGroupRecord | undefined => {
    let base: GroupSessionEnvelope | undefined
    let latestRoster: GroupRosterUpdatedEnvelope | undefined
    const attributions = new Map<string, GroupSpeakerAttributionView>()
    const speakerMap = new Map<string, HistoricalSpeakerAttribution>()
    let lastEventTs: number | undefined

    for (const ev of events) {
      const evTime = (ev as { time?: number; timestamp?: number }).time ?? (ev as { timestamp?: number }).timestamp
      if (typeof evTime === 'number' && Number.isFinite(evTime)) {
        lastEventTs = evTime
      }
      const rec = pluginRecordOf(ev)
      if (!rec) continue
      if (rec.type === 'plugin:apsis-group-chat/session' && rec.data) {
        base = rec.data as GroupSessionEnvelope
      } else if (rec.type === 'plugin:apsis-group-chat/roster-updated' && rec.data) {
        latestRoster = rec.data as GroupRosterUpdatedEnvelope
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
      }
    }

    if (!base) return undefined

    const activeMembers = latestRoster?.memberAgentIds ?? base.memberAgentIds
    const activeTitle =
      latestRoster?.title ?? base.title ?? `Group (${activeMembers.join(', ')})`
    const rawHops = latestRoster?.maxRelayHops ?? base.maxRelayHops ?? getDefaultMaxRelayHops()
    const safeHops =
      typeof rawHops === 'number' && Number.isFinite(rawHops)
        ? Math.max(1, Math.min(10, Math.floor(rawHops)))
        : getDefaultMaxRelayHops()
    const activeMode = latestRoster?.routingMode ?? base.routingMode ?? getDefaultRoutingMode()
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
      memberAgentIds: [...activeMembers],
      maxRelayHops: safeHops,
      routingMode: VALID_ROUTING_MODES.has(activeMode) ? activeMode : 'mention_and_judge',
      createdAt,
      updatedAt,
      speakerAttributions: attributions,
      speakerByMessageId: speakerMap,
    }
  }

  const hydrateGroupFromSession = (session: Session): InternalGroupRecord | undefined => {
    const sid = normalizeSessionId(session)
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
    const sid = normalizeSessionId(sessionOrId)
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
    if (nonGroupSessionIds.has(sid)) {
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
      if (!persistence && !sessionQuery?.listSessions) return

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
            if (!sid) continue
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

            let events: readonly SessionEvent[] = []
            let readOk = false
            try {
              const handle = await persistence.open(snap.header.id, 'read')
              try {
                const res = await handle.read(0)
                events = res.events
                readOk = true
              } finally {
                await handle.close().catch(() => {})
              }
            } catch {
              // Fallback to sessionQuery observation if direct persistence read failed
              if (sessionQuery?.observeSession) {
                try {
                  const obs = await sessionQuery.observeSession(snap.header.id)
                  try {
                    events = obs.events
                    readOk = true
                  } finally {
                    obs[Symbol.dispose]?.()
                  }
                } catch {
                  // Ignore unreadable/corrupt individual session
                }
              }
            }

            if (!readOk) continue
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
            if (!sid) continue
            seenPersistedIds.add(sid)
            if (item.header.origin === 'subagent') continue
            const existing = groupsBySessionId.get(sid)
            if (existing?.state === 'loaded') continue
            try {
              const obs = await sessionQuery.observeSession(item.id)
              try {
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
        }
      } catch (err) {
        logger.warn(`Failed to scan persisted group sessions: ${String(err)}`)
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
    resolveFileBlock: resolveFileBlockForGroup,
    resolveLiveAgent: lookupLiveAgent,
    emitAssistantStreamFrame: (agent: Agent, frame: AssistantStreamFrame) => {
      try {
        emitAgentEvent(ctx, agent, 'agent/assistant-stream', { frame })
      } catch (err) {
        logger.warn(`Failed to emit agent/assistant-stream frame: ${String(err)}`)
      }
    },
    autoCompactSession: async ({ runCtx, keepRecentMessages, signal }) => {
      const members = resolveRosterMembers(runCtx.memberAgentIds)
      const participantLabels = [
        getHumanDisplayName(),
        ...members.map(m => `${m.displayName} (@${m.agentId})`),
      ]
      const modelSummarizer = createCompactionModelSummarizer(true)
      try {
        const res = await compactGroupSession({
          session: runCtx.session,
          speakerByMessageId: runCtx.speakerByMessageId,
          participantLabels,
          humanDisplayName: getHumanDisplayName(),
          ...(keepRecentMessages === undefined ? {} : { keepRecentMessages }),
          ...(modelSummarizer ? { summarizeWithModel: modelSummarizer } : {}),
          signal,
        })
        if (res.compacted) emitChange()
        return { compacted: res.compacted }
      } catch (err) {
        if (signal.aborted) throw err
        // Fallback to deterministic neutral compaction so long group chats never go silent (`G-P1-03`)
        const res = await compactGroupSession({
          session: runCtx.session,
          speakerByMessageId: runCtx.speakerByMessageId,
          participantLabels,
          humanDisplayName: getHumanDisplayName(),
          ...(keepRecentMessages === undefined ? {} : { keepRecentMessages }),
          signal,
        })
        if (res.compacted) emitChange()
        return { compacted: res.compacted }
      }
    },
    onRelayStateChange: () => {
      emitChange()
    },
    onSpeakerMessageCommitted: (sid, rec) => {
      const group = groupsBySessionId.get(sid)
      if (group) {
        group.speakerAttributions.set(rec.messageId, toAttributionView(rec))
        group.speakerByMessageId.set(rec.messageId, {
          agentId: rec.agentId,
          displayName: rec.displayName,
          ...(rec.error ? { failed: true } : {}),
        })
        group.updatedAt = new Date().toISOString()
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
    onError: (where, err) => {
      reportError(where, err)
    },
  })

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
      speakerRecord[mid] = attr
    }
    return {
      sessionId: rec.sessionId,
      groupId: rec.groupId,
      title: rec.title,
      state: rec.state,
      memberAgentIds: [...rec.memberAgentIds],
      members,
      maxRelayHops: rec.maxRelayHops,
      routingMode: rec.routingMode,
      presetId: 'apsis-chat',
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

    return {
      revision,
      defaultRoutingMode: getDefaultRoutingMode(),
      defaultMaxRelayHops: getDefaultMaxRelayHops(),
      humanDisplayName: getHumanDisplayName(),
      interruptActiveStreamOnUserMessage: getInterruptActiveStream(),
      enablePerTurnMemoryRecall: getEnablePerTurnRecall(),
      sharePublicFactsInGroup: getSharePublicFacts(),
      memoryConnected: Boolean(getMemorySvc() && !getMemorySvc()?.isDisposed),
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
      out[mid] = attr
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
  const probeGroupVisionModels = (rec: InternalGroupRecord, liveAgent?: Agent): Promise<void> => {
    const sid = rec.sessionId
    const nextRev = (visionProbeRevision.get(sid) ?? 0) + 1
    visionProbeRevision.set(sid, nextRev)

    const llm = (
      ctx as unknown as {
        get(k: 'llm'):
          | (LlmRuntime & {
              resolveModelInfo?: (
                provider: string,
                model: string,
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
      if (disposed) return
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
      const key = modelCacheKey(route)
      const cached = modelVisionSupportCache.get(key)
      if (cached !== undefined) {
        return { route, supportsImage: cached }
      }
      try {
        const info = await llm.resolveModelInfo!(route.provider, route.model)
        const supportsImage =
          info.inputModalities !== undefined && info.inputModalities.includes('image')
        modelVisionSupportCache.set(key, supportsImage)
        return { route, supportsImage }
      } catch {
        return { route, supportsImage: false }
      }
    }

    let probePromise!: Promise<void>
    probePromise = (async () => {
      try {
        const [results] = await Promise.all([
          Promise.all(routes.map(lookupOne)),
          extraCurNeedsLookup && extraCurRoute ? lookupOne(extraCurRoute) : Promise.resolve(null),
        ])
        applyResults(results)
      } catch {
        // Best-effort probe; fallback still applies on next resolution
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

    let groupAgent!: GroupSessionAgent
    groupAgent = new GroupSessionAgent(ctx, session, {
      beforeTurnStart: async signal => {
        await waitForVisionProbe(sid, signal)
        await ensurePersistenceReady(sid, signal)
      },
      executeClaimedTurn: async ({ signal, claimBatch }) => {
        const currentRec = groupsBySessionId.get(sid) ?? rec
        return await orchestrator.runOwnedTurnExclusive(
          {
            session,
            groupId: currentRec.groupId,
            memberAgentIds: currentRec.memberAgentIds,
            maxRelayHops: currentRec.maxRelayHops,
            routingMode: currentRec.routingMode,
            speakerByMessageId: currentRec.speakerByMessageId,
          },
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
      onInitFailed: err => {
        failedInitGroupErrors.set(sid, err)
        if (!disposed) {
          logger.warn(`Failed to announce group agent "${sid}": ${String(err)}`)
        }
        const entry = ownedGroupAgents.get(sid)
        if (entry && entry.agent === groupAgent) {
          ownedGroupAgents.delete(sid)
          entry.detach()
        }
      },
    })

    const detach = agents.enter(groupAgent)
    ownedGroupAgents.set(sid, { agent: groupAgent, detach })
    const announcePromise = agents.announce(groupAgent, 'startup')
    groupAgent.attachReadyGate(announcePromise)
    return groupAgent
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
      const ownerCtx = persistenceAndAgentsScopeCtx ?? persistenceScopeCtx ?? ctx
      // Single ordered LIFO teardown (`dsh-session` composite lifecycle contract / `P3R3-P1-02`):
      // 1. Abort active turn & wait for `turn/end (aborted)` to emit while session & writer stay live
      // 2. Dispose & detach GroupSessionAgent
      // 3. Flush & close owned JSONL write handle
      // 4. Detach session from SessionStore last
      ownerCtx.effect(function* () {
        yield () => {
          detachSession?.()
          detachSession = undefined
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
        yield () => {
          const ownedEntry = ownedGroupAgents.get(sid)
          if (ownedEntry) {
            ownedGroupAgents.delete(sid)
            ownedEntry.agent.dispose()
            ownedEntry.detach()
          } else {
            ownedAgent?.dispose()
          }
        }
        yield async () => {
          const ownedEntry = ownedGroupAgents.get(sid)
          const activeAgent = ownedEntry?.agent ?? ownedAgent
          activeAgent?.prepareShutdown()
          orchestrator.interruptRelay(sid, {
            abortActiveStream: true,
            cancelPendingQueue: true,
          })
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
            }, 4000)
            if (typeof timer === 'object' && typeof timer.unref === 'function') {
              timer.unref()
            }
          })
          try {
            await Promise.race([drain, timeout])
            if (timedOut) {
              // Bounded 4s shutdown cap (`P3R4-P2-04`): leave open turn recovery to DSH startup replay
              // rather than blocking host exit indefinitely or forging a concurrent `turn/end`.
              logger.warn(
                `Group chat room "${sid}" exceeded 4000ms shutdown drain budget; open turn will be finalized by DSH recovery on next open.`,
              )
            }
          } finally {
            if (timer !== undefined) {
              clearTimeout(timer)
            }
          }
        }
      }, `apsisGroupChat.room(${sid})`)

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
      memberAgentIds: members,
      maxRelayHops,
      routingMode,
      createdAt,
    }
    appendPluginRecord(session, 'plugin:apsis-group-chat/session', envelope)

    const rec: InternalGroupRecord = {
      sessionId: sid,
      groupId,
      state: 'loaded',
      persisted: false,
      title,
      memberAgentIds: [...members],
      maxRelayHops,
      routingMode,
      createdAt,
      updatedAt: createdAt,
      speakerAttributions: new Map(),
      speakerByMessageId: new Map(),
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
    const nextTitle = rawTitle !== undefined ? rawTitle.trim() || rec.title : rec.title
    const updatedAt = new Date().toISOString()

    // G-P2-01: Strictly persist durable event BEFORE mutating in-memory state so a failed write
    // can never leave corrupted/NaN fields in live memory.
    appendPluginRecord(session, 'plugin:apsis-group-chat/roster-updated', {
      groupId: rec.groupId,
      title: nextTitle,
      memberAgentIds: nextMembers,
      maxRelayHops: nextMaxHops,
      routingMode: nextMode,
      updatedAt,
    })

    rec.memberAgentIds = [...nextMembers]
    rec.routingMode = nextMode
    rec.maxRelayHops = nextMaxHops
    rec.title = nextTitle
    rec.updatedAt = updatedAt

    probeGroupVisionModels(rec, lookupLiveAgent(rec.sessionId))
    emitChange()
    return toGroupView(rec, { includeAllSpeakers: true })
  }

  const sendGroupMessage = async (
    sessionOrId: Session | string,
    text: string,
    options?: {
      readonly customJudgeInvoker?: JudgeRouterInvoker
    },
  ): Promise<RunGroupTurnResult> => {
    const cleanText = assertNonEmptyString(text, 'text')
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
    if (failedInitGroupErrors.has(rec.sessionId)) {
      throw failedInitGroupErrors.get(rec.sessionId)
    }

    const owned = ownedGroupAgents.get(rec.sessionId)
    let result: RunGroupTurnResult
    if (owned) {
      result = await owned.agent.sendText(cleanText, options)
    } else {
      const liveAgent = lookupLiveAgent(rec.sessionId)
      if (liveAgent) {
        // P3R3-P0-01: Never bypass a live `ReactLoopAgent` by writing `turn/start` directly;
        // route through `liveAgent.followup()` so turn ownership stays strictly singular.
        const msg = createUserMessage({
          content: [{ type: 'text', text: cleanText }],
          source: { kind: 'user' },
        })
        const turnResultPromise = new Promise<RunGroupTurnResult>((resolveResult, rejectResult) => {
          pendingExternalTurnResults.set(String(msg.id), {
            sessionId: rec.sessionId,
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
          {
            session,
            groupId: rec.groupId,
            memberAgentIds: rec.memberAgentIds,
            maxRelayHops: rec.maxRelayHops,
            routingMode: rec.routingMode,
            speakerByMessageId: rec.speakerByMessageId,
          },
          cleanText,
          {
            appendHumanMessage: true,
            beforeStart: () => ensurePersistenceReady(rec.sessionId),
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

  const enqueueGroupMessage = (
    sessionOrId: Session | string,
    text: string,
    options?: {
      readonly customJudgeInvoker?: JudgeRouterInvoker
    },
  ): EnqueuedGroupTurnResult => {
    const cleanText = assertNonEmptyString(text, 'text')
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
    if (failedInitGroupErrors.has(rec.sessionId)) {
      throw failedInitGroupErrors.get(rec.sessionId)
    }

    const owned = ownedGroupAgents.get(rec.sessionId)
    if (owned) {
      const started = owned.agent.enqueueText(cleanText, options)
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
      const msg = createUserMessage({
        content: [{ type: 'text', text: cleanText }],
        source: { kind: 'user' },
      })
      if (options?.customJudgeInvoker) {
        pendingExternalTurnResults.set(String(msg.id), {
          sessionId: rec.sessionId,
          resolve: () => {},
          reject: err => {
            reportError('group-chat:send-message-async', err)
          },
          customJudgeInvoker: options.customJudgeInvoker,
        })
      }
      liveAgent.followup(msg)
      return {
        accepted: true,
        sessionId: rec.sessionId,
        turn: predictedTurn,
        mode: 'agent',
      }
    }

    const started = orchestrator.startHumanTurnAsync(
      {
        session,
        groupId: rec.groupId,
        memberAgentIds: rec.memberAgentIds,
        maxRelayHops: rec.maxRelayHops,
        routingMode: rec.routingMode,
        speakerByMessageId: rec.speakerByMessageId,
      },
      cleanText,
      {
        appendHumanMessage: true,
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

    const pendingInit = pendingPersistenceInit.get(rec.sessionId)
    if (pendingInit) {
      await pendingInit.catch(() => {})
    }

    const members = resolveRosterMembers(rec.memberAgentIds)
    const participantLabels = [
      getHumanDisplayName(),
      ...members.map(m => `${m.displayName} (@${m.agentId})`),
    ]

    const summarizeWithModel =
      options?.customSummarize ?? createCompactionModelSummarizer(false)

    const result = await compactGroupSession({
      session,
      speakerByMessageId: rec.speakerByMessageId,
      participantLabels,
      humanDisplayName: getHumanDisplayName(),
      ...(keepRecentMessages === undefined ? {} : { keepRecentMessages }),
      ...(summarizeWithModel ? { summarizeWithModel } : {}),
    })
    await flushSessionSafe(session)
    emitChange()
    return result
  }

  // Hydrate existing live sessions on startup (seeding both positive map and O(1) negative cache)
  for (const session of getSessionsSvc().list()) {
    hydrateGroupFromSession(session)
  }

  // Trigger durable persisted group index scan on startup and whenever persistence/query mounts (`G-P1-04`)
  void refreshPersistedGroupIndex()
  ctx.inject(['sessionPersistence' as never], child => {
    child.effect(() => {
      void refreshPersistedGroupIndex()
      return () => {}
    })
  })
  ctx.inject(['sessionQuery' as never], child => {
    child.effect(() => {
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
    if (event.type === 'turn/end') {
      const sid = normalizeSessionId(session)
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
      }
      return
    }
    const rec = pluginRecordOf(event)
    if (!rec) return
    if (rec.type === 'plugin:apsis-group-chat/session' && rec.data) {
      const sid = normalizeSessionId(session)
      nonGroupSessionIds.delete(sid)
      if (!groupsBySessionId.has(sid)) {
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
          memberAgentIds: [...env.memberAgentIds],
          maxRelayHops: safeHops,
          routingMode: VALID_ROUTING_MODES.has(env.routingMode)
            ? env.routingMode
            : getDefaultRoutingMode(),
          createdAt,
          updatedAt: createdAt,
          speakerAttributions: new Map(),
          speakerByMessageId: new Map(),
        })
        emitChange()
      }
    } else if (rec.type === 'plugin:apsis-group-chat/roster-updated' && rec.data) {
      const sid = normalizeSessionId(session)
      const existing = groupsBySessionId.get(sid)
      if (existing) {
        const upd = rec.data as GroupRosterUpdatedEnvelope
        if (Array.isArray(upd.memberAgentIds)) existing.memberAgentIds = [...upd.memberAgentIds]
        if (typeof upd.title === 'string' && upd.title.trim()) existing.title = upd.title.trim()
        if (typeof upd.maxRelayHops === 'number' && Number.isFinite(upd.maxRelayHops)) {
          existing.maxRelayHops = Math.max(1, Math.min(10, Math.floor(upd.maxRelayHops)))
        }
        if (VALID_ROUTING_MODES.has(upd.routingMode)) existing.routingMode = upd.routingMode
        if (typeof upd.updatedAt === 'string') existing.updatedAt = upd.updatedAt
        emitChange()
      }
    } else if (rec.type === 'plugin:apsis-group-chat/turn-speaker' && rec.data) {
      const sid = normalizeSessionId(session)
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
    orchestrator.cleanupSession(sid)
    nonGroupSessionIds.delete(sid)
    pendingWakeOnIdle.delete(sid)
    groupPreStepWakeCandidates.delete(sid)
    ownedPersistenceSessions.delete(sid)
    unreportedPersistenceError.delete(sid)
    failedInitGroupErrors.delete(sid)
    pendingVisionProbes.delete(sid)
    visionProbeRevision.delete(sid)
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
    const ownedAgent = ownedGroupAgents.get(sid)
    if (ownedAgent) {
      ownedGroupAgents.delete(sid)
      ownedAgent.agent.dispose()
      ownedAgent.detach()
    }
    const ownedHandle = ownedPersistenceHandles.get(sid)
    if (ownedHandle) {
      ownedPersistenceHandles.delete(sid)
      void ownedHandle.close().catch(() => {})
    }
    const existing = groupsBySessionId.get(sid)
    if (existing) {
      // Keep persisted groups visible as `indexed` after session disposal (`G-P1-04`)
      if (existing.persisted || getSessionPersistenceSvc() !== undefined) {
        existing.state = 'indexed'
        emitChange()
      } else {
        groupsBySessionId.delete(sid)
        emitChange()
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
      if (interrupted) {
        // ReactLoopAgent exits `kick()` without re-checking inbox when `pre-step` returns `messages: []`
        // at `step === 0` (`agent.ts:362`), so schedule an exact wake once this turn returns to `idle`.
        pendingWakeOnIdle.add(sid)
      }
    } catch (err) {
      reportError('group-chat:inbox-brake', err)
    }
  })

  // 1a-0. Bind claimed message IDs to their native turn number so aborts before `agent/pre-step`
  // settle `sendGroupMessage` waiters immediately on `turn/end` (`P3R4-P1-04`).
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    const sid = normalizeSessionId(agent.session)
    if (ownedGroupAgents.get(sid)?.agent === agent) return
    const waiter = pendingExternalTurnResults.get(String(message.id))
    if (waiter && waiter.sessionId === sid) {
      waiter.claimedTurn = turn
    }
  })

  // 1a. Resolve pending external `sendGroupMessage` waiters if their queued message is genuinely removed/canceled
  //     (ignoring same-ID in-place edits via `updateQueue`, `P3R4-P2-01`).
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    const sid = normalizeSessionId(agent.session)
    if (resumingInboxSessions.has(sid)) return
    const msgId = String(message.id)
    const stillPending =
      agent.inbox.nextTurn.some(m => String(m.id) === msgId) ||
      agent.inbox.nextStep.some(m => String(m.id) === msgId)
    if (stillPending) return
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
  })

  // 1b. Resume queued human messages immediately when a ReactLoopAgent group turn settles to `idle` (`G-P1-01`, `P3R2-P1-02`)
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle') return
    const sid = normalizeSessionId(agent.session)
    if (ownedGroupAgents.get(sid)?.agent === agent) return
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
        payload.agent.session.append('user/message', msg, { surfaceOp: 'append' })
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
            {
              session: payload.agent.session,
              groupId: rec.groupId,
              memberAgentIds: rec.memberAgentIds,
              maxRelayHops: rec.maxRelayHops,
              routingMode: rec.routingMode,
              speakerByMessageId: rec.speakerByMessageId,
            },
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
      }
      groupPreStepWakeCandidates.add(rec.sessionId)
      return { kind: 'enter', messages: [] }
    },
    { prepend: true },
  )

  // 3. Neutral Compaction Side-Channel Guard for host `purpose: 'compaction'` calls targeting a group session
  ctx.on('llm/stream', (options, next) => {
    try {
      if ((options as { purpose?: string }).purpose === 'compaction' && options.sessionId) {
        const rec = ensureGroupRecord(String(options.sessionId))
        if (rec) {
          const members = resolveRosterMembers(rec.memberAgentIds)
          const labels = [
            getHumanDisplayName(),
            ...members.map(m => `${m.displayName} (@${m.agentId})`),
          ]
          rewriteCompactionStreamOptionsForGroup(
            options,
            rec.speakerByMessageId,
            labels,
            getHumanDisplayName(),
          )
        }
      }
    } catch (err) {
      reportError('group-chat:compaction-guard', err)
    }
    return next()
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
                memberAgentIds: payload.memberAgentIds,
                ...(payload.maxRelayHops === undefined
                  ? {}
                  : { maxRelayHops: payload.maxRelayHops }),
                ...(payload.routingMode === undefined ? {} : { routingMode: payload.routingMode }),
                ...(payload.cwd === undefined ? {} : { cwd: payload.cwd }),
              })
            case 'update_roster':
              return updateGroupRoster(payload.sessionId, {
                ...(payload.title === undefined ? {} : { title: payload.title }),
                ...(payload.memberAgentIds === undefined
                  ? {}
                  : { memberAgentIds: payload.memberAgentIds }),
                ...(payload.maxRelayHops === undefined
                  ? {}
                  : { maxRelayHops: payload.maxRelayHops }),
                ...(payload.routingMode === undefined ? {} : { routingMode: payload.routingMode }),
              })
            case 'send_message':
              // G-P2-04: Return immediately with accepted turn metadata; relay progress streams via SSE + agent/assistant-stream.
              return enqueueGroupMessage(payload.sessionId, payload.text)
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
    getRelayState: sessionOrId => orchestrator.getRelayState(normalizeSessionId(sessionOrId)),
    refreshPersistedGroups: refreshPersistedGroupIndex,
    createGroupSession,
    updateGroupRoster,
    sendGroupMessage,
    enqueueGroupMessage,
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

    // Phase 1 (`P3R3-P1-02`): Signal all active group agents and turns to abort without
    // tearing down persistence handles or controllers yet, so in-flight turns can emit
    // their paired `turn/end (aborted)` events cleanly.
    const activeEntries = [...ownedGroupAgents.values()]
    for (const entry of activeEntries) {
      entry.agent.prepareShutdown()
    }
    orchestrator.abortAllForShutdown()

    // Phase 2: Wait for in-flight turns to finish writing terminal events (bounded safety cap)
    let drainTimer: ReturnType<typeof setTimeout> | undefined
    const drainWork = Promise.allSettled([
      ...activeEntries.map(entry => entry.agent.whenIdle()),
      orchestrator.waitAllIdle(),
    ])
    const drainTimeout = new Promise<void>(resolveTimeout => {
      drainTimer = setTimeout(resolveTimeout, 4000)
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

    // Phase 3: Flush and close owned persistence handles AFTER terminal turn events landed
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

    // Phase 4: Detach agents, dispose orchestrator, and clear remaining state
    const agentsToDetach = [...ownedGroupAgents.values()]
    ownedGroupAgents.clear()
    for (const entry of agentsToDetach) {
      entry.agent.dispose()
      entry.detach()
    }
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

    unregisterStreamTopic?.()
    unregisterStreamTopic = undefined
    webBridge?.dispose()
    webBridge = undefined
    groupsBySessionId.clear()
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

export { GROUP_CHAT_ACTIONS_PATH, GROUP_CHAT_SNAPSHOT_PATH }

export default {
  name,
  inject,
  Config,
  apply,
}
