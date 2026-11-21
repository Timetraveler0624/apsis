import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { ApsisAgentProfileService } from '@apsis-ai/agent-profile'
import type { ApsisCoreInfraService, ApsisFieldUiMeta, ApsisLastError } from '@apsis-ai/core-infra'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { ContentBlock, LlmRuntime } from '@deepseek-ai/dsh-llm'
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
import {
  GroupOrchestrator,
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
  type GroupChatClientActionRequest,
  type GroupMemberInfo,
  type GroupRelayLiveState,
  type GroupRosterUpdatedEnvelope,
  type GroupRoutingMode,
  type GroupSessionEnvelope,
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

export interface ApsisGroupChatService {
  readonly isDisposed: boolean

  isGroupSession(sessionOrId: Session | string): boolean
  listGroups(): readonly GroupSessionView[]
  getGroup(sessionOrId: Session | string): GroupSessionView | undefined
  getRelayState(sessionOrId: Session | string): GroupRelayLiveState

  createGroupSession(input: CreateGroupSessionInput): GroupSessionView
  updateGroupRoster(sessionOrId: Session | string, patch: UpdateGroupRosterInput): GroupSessionView

  sendGroupMessage(
    sessionOrId: Session | string,
    text: string,
    options?: {
      readonly customJudgeInvoker?: JudgeRouterInvoker
    },
  ): Promise<RunGroupTurnResult>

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
 * gates activation (`Fiber._refresh`), so optional `@apsis-ai/memory` and `@apsis-ai/core-infra`
 * are consumed purely via runtime `ctx.get(...)` / child `ctx.inject(...)` scopes to guarantee
 * zero-crash degradation when either optional plugin is absent or disabled.
 */
export const inject = ['sessions', 'llm', 'apsisAgentProfile'] as const

interface HostConnectionGate {
  requestRejection?(req: IncomingMessage): number | undefined
}

interface InternalGroupRecord {
  readonly sessionId: string
  readonly groupId: string
  title: string
  memberAgentIds: string[]
  maxRelayHops: number
  routingMode: GroupRoutingMode
  readonly createdAt: string
  updatedAt: string
  readonly speakerAttributions: Map<string, GroupSpeakerAttributionView>
  readonly speakerByMessageId: Map<string, HistoricalSpeakerAttribution>
}

export function apply(ctx: Context, config: Config = {}): void {
  let disposed = false
  const logger = ctx.logger('apsis-group-chat')

  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  const groupsBySessionId = new Map<string, InternalGroupRecord>()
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
    const raw = readVolatile(config.humanDisplayName, 'User').trim()
    return raw || 'User'
  }

  const getInterruptActiveStream = (): boolean =>
    Boolean(readVolatile(config.interruptActiveStreamOnUserMessage, true))

  const getEnablePerTurnRecall = (): boolean =>
    Boolean(readVolatile(config.enablePerTurnMemoryRecall, true))

  const getSharePublicFacts = (): boolean =>
    Boolean(readVolatile(config.sharePublicFactsInGroup, true))

  const normalizeSessionId = (sessionOrId: Session | string): string =>
    (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id))
      .trim()
      .replace(/^s_/, '')

  const lookupLiveSession = (sessionOrId: Session | string): Session | undefined => {
    if (typeof sessionOrId !== 'string') return sessionOrId
    const clean = normalizeSessionId(sessionOrId)
    return getSessionsSvc().get(clean as SessionId)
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

  const hydrateGroupFromSession = (session: Session): InternalGroupRecord | undefined => {
    const sid = normalizeSessionId(session)
    const events = readSessionEventsSafe(session)
    let base: GroupSessionEnvelope | undefined
    let latestRoster: GroupRosterUpdatedEnvelope | undefined
    const attributions = new Map<string, GroupSpeakerAttributionView>()
    const speakerMap = new Map<string, HistoricalSpeakerAttribution>()

    for (const ev of events) {
      const rec = pluginRecordOf(ev)
      if (!rec) continue
      if (rec.type === 'plugin:apsis-group-chat/session' && rec.data) {
        base = rec.data as GroupSessionEnvelope
      } else if (rec.type === 'plugin:apsis-group-chat/roster-updated' && rec.data) {
        latestRoster = rec.data as GroupRosterUpdatedEnvelope
      } else if (rec.type === 'plugin:apsis-group-chat/turn-speaker' && rec.data) {
        const sp = rec.data as GroupTurnSpeakerEnvelope
        if (sp.messageId && sp.agentId) {
          attributions.set(sp.messageId, {
            messageId: sp.messageId,
            turn: sp.turn,
            agentId: sp.agentId,
            displayName: sp.displayName || sp.agentId,
            relayHop: sp.relayHop,
            ...(sp.provider ? { provider: sp.provider } : {}),
            ...(sp.model ? { model: sp.model } : {}),
          })
          speakerMap.set(sp.messageId, {
            agentId: sp.agentId,
            displayName: sp.displayName || sp.agentId,
          })
        }
      }
    }

    if (!base) return undefined

    const activeMembers = latestRoster?.memberAgentIds ?? base.memberAgentIds
    const activeTitle =
      latestRoster?.title ?? base.title ?? `Group (${activeMembers.join(', ')})`
    const activeMaxHops = latestRoster?.maxRelayHops ?? base.maxRelayHops ?? getDefaultMaxRelayHops()
    const activeMode = latestRoster?.routingMode ?? base.routingMode ?? getDefaultRoutingMode()
    const createdAt = base.createdAt ?? new Date(session.header.createdAt).toISOString()
    const updatedAt = latestRoster?.updatedAt ?? createdAt

    const record: InternalGroupRecord = {
      sessionId: sid,
      groupId: base.groupId,
      title: activeTitle,
      memberAgentIds: [...activeMembers],
      maxRelayHops: Math.max(1, Math.min(10, Math.floor(activeMaxHops))),
      routingMode: VALID_ROUTING_MODES.has(activeMode) ? activeMode : 'mention_and_judge',
      createdAt,
      updatedAt,
      speakerAttributions: attributions,
      speakerByMessageId: speakerMap,
    }
    groupsBySessionId.set(sid, record)
    return record
  }

  const ensureGroupRecord = (sessionOrId: Session | string): InternalGroupRecord | undefined => {
    const sid = normalizeSessionId(sessionOrId)
    const cached = groupsBySessionId.get(sid)
    if (cached) return cached
    const session = lookupLiveSession(sessionOrId)
    if (!session) return undefined
    return hydrateGroupFromSession(session)
  }

  const validateMemberAgentIds = (rawIds: readonly string[]): string[] => {
    const profiles = getProfileSvc()
    const unique: string[] = []
    const seen = new Set<string>()
    for (const raw of rawIds) {
      const id = String(raw).trim()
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
        system: input.system,
        prompt: input.prompt,
        maxTokens: 256,
        temperature: 0.1,
        ...(input.signal ? { signal: input.signal } : {}),
      })
      return result.text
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
    onRelayStateChange: () => {
      emitChange()
    },
    onSpeakerMessageCommitted: (sid, rec) => {
      const group = groupsBySessionId.get(sid)
      if (group) {
        group.speakerAttributions.set(rec.messageId, {
          messageId: rec.messageId,
          turn: rec.turn,
          agentId: rec.agentId,
          displayName: rec.displayName,
          relayHop: rec.relayHop,
          ...(rec.provider ? { provider: rec.provider } : {}),
          ...(rec.model ? { model: rec.model } : {}),
        })
        group.speakerByMessageId.set(rec.messageId, {
          agentId: rec.agentId,
          displayName: rec.displayName,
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

  const toGroupView = (rec: InternalGroupRecord): GroupSessionView => {
    const members = resolveRosterMembers(rec.memberAgentIds)
    const speakerRecord: Record<string, GroupSpeakerAttributionView> = {}
    for (const [mid, attr] of rec.speakerAttributions) {
      speakerRecord[mid] = attr
    }
    return {
      sessionId: rec.sessionId,
      groupId: rec.groupId,
      title: rec.title,
      memberAgentIds: [...rec.memberAgentIds],
      members,
      maxRelayHops: rec.maxRelayHops,
      routingMode: rec.routingMode,
      presetId: 'apsis-chat',
      relay: orchestrator.getRelayState(rec.sessionId),
      speakerByMessageId: speakerRecord,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    }
  }

  const buildSnapshot = (): ApsisGroupChatSnapshot => {
    // Ensure any already-open live sessions carrying group records are hydrated
    for (const session of getSessionsSvc().list()) {
      const sid = normalizeSessionId(session)
      if (!groupsBySessionId.has(sid)) {
        hydrateGroupFromSession(session)
      }
    }
    const groups = [...groupsBySessionId.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(toGroupView)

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

  const createGroupSession = (input: CreateGroupSessionInput): GroupSessionView => {
    const members = validateMemberAgentIds(input.memberAgentIds)
    const routingMode = input.routingMode ?? getDefaultRoutingMode()
    if (!VALID_ROUTING_MODES.has(routingMode)) {
      throw new GroupChatError(
        `Invalid routingMode "${String(routingMode)}". Expected mention_and_judge | mention_only | round_robin.`,
        'APSIS_GROUP_BAD_REQUEST',
        400,
      )
    }
    const maxRelayHops = Math.max(
      1,
      Math.min(10, Math.floor(input.maxRelayHops ?? getDefaultMaxRelayHops())),
    )
    const groupId = `grp_${randomUUID().slice(0, 8)}`
    const createdAt = new Date().toISOString()
    const memberNames = resolveRosterMembers(members).map(m => m.displayName)
    const title = input.title?.trim() || `${memberNames.join(' & ')}`

    // v1 Discipline: Group sessions strictly lock to `apsis-chat` (pure conversation, zero coding/shell tools)
    // and NEVER set `header.origin = 'group-chat'` (DSH `validateSessionHeader` only admits `'subagent'`).
    const session = getSessionsSvc().create(brandString<SessionId>(randomUUID()), {
      meta: {
        agentPreset: 'apsis-chat',
        ...(input.cwd ? { cwd: input.cwd } : {}),
      },
    })

    const envelope: GroupSessionEnvelope = {
      groupId,
      title,
      memberAgentIds: members,
      maxRelayHops,
      routingMode,
      createdAt,
    }
    appendPluginRecord(session, 'plugin:apsis-group-chat/session', envelope)

    const sid = normalizeSessionId(session)
    const rec: InternalGroupRecord = {
      sessionId: sid,
      groupId,
      title,
      memberAgentIds: [...members],
      maxRelayHops,
      routingMode,
      createdAt,
      updatedAt: createdAt,
      speakerAttributions: new Map(),
      speakerByMessageId: new Map(),
    }
    groupsBySessionId.set(sid, rec)
    emitChange()
    return toGroupView(rec)
  }

  const updateGroupRoster = (
    sessionOrId: Session | string,
    patch: UpdateGroupRosterInput,
  ): GroupSessionView => {
    const session = lookupLiveSession(sessionOrId)
    const rec = ensureGroupRecord(sessionOrId)
    if (!session || !rec) {
      throw new GroupChatError(
        `Group chat session "${normalizeSessionId(sessionOrId)}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }

    const nextMembers =
      patch.memberAgentIds !== undefined
        ? validateMemberAgentIds(patch.memberAgentIds)
        : rec.memberAgentIds
    const nextMode = patch.routingMode ?? rec.routingMode
    if (!VALID_ROUTING_MODES.has(nextMode)) {
      throw new GroupChatError(
        `Invalid routingMode "${String(nextMode)}".`,
        'APSIS_GROUP_BAD_REQUEST',
        400,
      )
    }
    const nextMaxHops =
      patch.maxRelayHops !== undefined
        ? Math.max(1, Math.min(10, Math.floor(patch.maxRelayHops)))
        : rec.maxRelayHops
    const nextTitle = patch.title !== undefined ? patch.title.trim() || rec.title : rec.title
    const updatedAt = new Date().toISOString()

    rec.memberAgentIds = [...nextMembers]
    rec.routingMode = nextMode
    rec.maxRelayHops = nextMaxHops
    rec.title = nextTitle
    rec.updatedAt = updatedAt

    appendPluginRecord(session, 'plugin:apsis-group-chat/roster-updated', {
      groupId: rec.groupId,
      title: nextTitle,
      memberAgentIds: nextMembers,
      maxRelayHops: nextMaxHops,
      routingMode: nextMode,
      updatedAt,
    })

    emitChange()
    return toGroupView(rec)
  }

  const sendGroupMessage = async (
    sessionOrId: Session | string,
    text: string,
    options?: {
      readonly customJudgeInvoker?: JudgeRouterInvoker
    },
  ): Promise<RunGroupTurnResult> => {
    const cleanText = text.trim()
    if (!cleanText) {
      throw new GroupChatError('Message text cannot be empty.', 'APSIS_GROUP_BAD_REQUEST', 400)
    }
    const session = lookupLiveSession(sessionOrId)
    const rec = ensureGroupRecord(sessionOrId)
    if (!session || !rec) {
      throw new GroupChatError(
        `Group chat session "${normalizeSessionId(sessionOrId)}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    return orchestrator.runHumanTurn(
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
        ...(options?.customJudgeInvoker ? { customJudgeInvoker: options.customJudgeInvoker } : {}),
      },
    )
  }

  const stopGroupRelay = (
    sessionOrId: Session | string,
    options?: { readonly abortActiveStream?: boolean },
  ): boolean => {
    return orchestrator.interruptRelay(normalizeSessionId(sessionOrId), options)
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
    const session = lookupLiveSession(sessionOrId)
    const rec = ensureGroupRecord(sessionOrId)
    if (!session || !rec) {
      throw new GroupChatError(
        `Group chat session "${normalizeSessionId(sessionOrId)}" was not found.`,
        'APSIS_GROUP_NOT_FOUND',
        404,
      )
    }
    const members = resolveRosterMembers(rec.memberAgentIds)
    const participantLabels = [
      getHumanDisplayName(),
      ...members.map(m => `${m.displayName} (@${m.agentId})`),
    ]

    const coreInfra = getCoreInfra()
    const summarizeWithModel =
      options?.customSummarize ??
      (coreInfra && !coreInfra.isDisposed && coreInfra.resolveModelSlot('organizer')
        ? async (input: { readonly system: string; readonly prompt: string; readonly signal?: AbortSignal }) => {
            const res = await coreInfra.invokeAuxiliaryModel({
              slot: 'organizer',
              category: 'group:compaction',
              system: input.system,
              prompt: input.prompt,
              maxTokens: 1200,
              temperature: 0.2,
              ...(input.signal ? { signal: input.signal } : {}),
            })
            return res.text
          }
        : undefined)

    const result = await compactGroupSession({
      session,
      speakerByMessageId: rec.speakerByMessageId,
      participantLabels,
      humanDisplayName: getHumanDisplayName(),
      ...(options?.keepRecentMessages === undefined
        ? {}
        : { keepRecentMessages: options.keepRecentMessages }),
      ...(summarizeWithModel ? { summarizeWithModel } : {}),
    })
    emitChange()
    return result
  }

  // Hydrate existing group sessions on startup
  for (const session of getSessionsSvc().list()) {
    hydrateGroupFromSession(session)
  }

  ctx.on('session/created', session => {
    if (session.header.origin === 'subagent') return
    if (hydrateGroupFromSession(session)) {
      emitChange()
    }
  })

  ctx.on('session/disposed', session => {
    const sid = normalizeSessionId(session)
    orchestrator.cleanupSession(sid)
    if (groupsBySessionId.delete(sid)) {
      emitChange()
    }
  })

  // 1. Millisecond human-interruption brake when a user submits a new message into a live group agent inbox
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    try {
      if (agent.session.header.origin === 'subagent') return
      if (message.source.kind !== 'user') return
      const rec = ensureGroupRecord(agent.session)
      if (!rec) return
      orchestrator.interruptRelay(rec.sessionId, {
        abortActiveStream: getInterruptActiveStream(),
      })
    } catch (err) {
      reportError('group-chat:inbox-brake', err)
    }
  })

  // 2. Intercept default single-agent ReactLoopAgent step on group sessions (`prepend: true`)
  //    and hand off cleanly to `GroupOrchestrator` without triggering single-agent recall or LLM calls.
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
      const combinedText = userMsgs
        .flatMap(m => m.content)
        .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
        .map(b => b.text)
        .join('\n')
        .trim()

      // Persist human message immediately, then trigger multi-agent orchestrator asynchronously
      // so the single-agent loop closes cleanly with zero model call (`step === 0 && messages.length === 0`).
      for (const msg of userMsgs) {
        payload.agent.session.append('user/message', msg, { surfaceOp: 'append' })
      }
      if (combinedText.length > 0) {
        void orchestrator
          .runHumanTurn(
            {
              session: payload.agent.session,
              groupId: rec.groupId,
              memberAgentIds: rec.memberAgentIds,
              maxRelayHops: rec.maxRelayHops,
              routingMode: rec.routingMode,
              speakerByMessageId: rec.speakerByMessageId,
            },
            combinedText,
            { appendHumanMessage: false },
          )
          .catch(err => {
            reportError('group-chat:pre-step-relay', err)
          })
      }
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
        () => buildSnapshot(),
        rejectUnauthorized,
        async (payload: GroupChatClientActionRequest) => {
          switch (payload.action) {
            case 'create_group':
              return createGroupSession({
                ...(payload.title === undefined ? {} : { title: payload.title }),
                memberAgentIds: payload.memberAgentIds,
                ...(payload.maxRelayHops === undefined ? {} : { maxRelayHops: payload.maxRelayHops }),
                ...(payload.routingMode === undefined ? {} : { routingMode: payload.routingMode }),
                ...(payload.cwd === undefined ? {} : { cwd: payload.cwd }),
              })
            case 'update_roster':
              return updateGroupRoster(payload.sessionId, {
                ...(payload.title === undefined ? {} : { title: payload.title }),
                ...(payload.memberAgentIds === undefined
                  ? {}
                  : { memberAgentIds: payload.memberAgentIds }),
                ...(payload.maxRelayHops === undefined ? {} : { maxRelayHops: payload.maxRelayHops }),
                ...(payload.routingMode === undefined ? {} : { routingMode: payload.routingMode }),
              })
            case 'send_message':
              return sendGroupMessage(payload.sessionId, payload.text)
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
            default:
              throw new GroupChatError(
                `Unsupported group-chat action "${String((payload as { action?: unknown }).action)}"`,
                'APSIS_GROUP_BAD_REQUEST',
                400,
              )
          }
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
              `- ${g.title} (session: ${g.sessionId}, mode: ${g.routingMode}, maxHops: ${String(g.maxRelayHops)}, members: ${g.memberAgentIds.join(', ')})`,
          )
          return { kind: 'success', text: `Active Group Chats:\n${lines.join('\n')}` }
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
      return rec ? toGroupView(rec) : undefined
    },
    getRelayState: sessionOrId => orchestrator.getRelayState(normalizeSessionId(sessionOrId)),
    createGroupSession,
    updateGroupRoster,
    sendGroupMessage,
    stopGroupRelay,
    compactGroupSession: runCompactGroupSession,
    onSpeakerRequest(listener) {
      requestObservers.add(listener)
      return () => {
        requestObservers.delete(listener)
      }
    },
    getSnapshot: buildSnapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  ctx.provide('apsisGroupChat', service)

  ctx.effect(() => () => {
    disposed = true
    orchestrator.disposeAll()
    unregisterStreamTopic?.()
    unregisterStreamTopic = undefined
    webBridge?.dispose()
    webBridge = undefined
    groupsBySessionId.clear()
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
