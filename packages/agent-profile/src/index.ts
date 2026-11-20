import type { IncomingMessage } from 'node:http'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ApsisFieldUiMeta, ApsisLastError } from '@apsis-ai/core-infra'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import { installModelSelection, type Agent, type ModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { Message } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-plan-mode'
import {
  appendPluginRecord,
  pluginRecordOf,
  type Session,
  type SessionEvent,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-settings'
import { PERSONA_PREFIX_SECTION } from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { randomUUID } from 'node:crypto'
import {
  buildDeterministicChatSummary,
  buildTaskHandoffNoticeMessage,
  summarizeSessionForTaskHandoff,
} from './handoff-task.js'
import {
  AGENT_PROFILE_ACTIONS_PATH,
  AGENT_PROFILE_SNAPSHOT_PATH,
  mountAgentProfileWebRoutes,
  type AgentProfileWebBridgeHandle,
} from './sse-bridge.js'
import {
  AgentProfileError,
  AgentProfileStore,
  AgentSessionLockedError,
  assertSafeAgentSlug,
  DEFAULT_ACCENT_PALETTE,
  validateDefaultWorkspacePath,
  validateExternalPersonaFilePath,
} from './store.js'
import type {
  AgentProfileClientActionRequest,
  AgentProfileRecord,
  AgentProfileSummary,
  ApsisAgentProfileSnapshot,
  CreateAgentProfileInput,
  CustomBundleBackupSummary,
  ModePresetView,
  PersonaReadResult,
  SessionAgentModeView,
  SessionModeKind,
  TaskHandoffRecord,
  TaskHandoffResult,
  UpdateAgentProfileInput,
} from './types.js'

export { parseSimpleSkillMarkdown } from './chat-skills.js'
export * from './handoff-task.js'
export * from './sse-bridge.js'
export * from './store.js'
export * from './types.js'

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    'plugin:apsis-agent-profile/binding': {
      readonly agentId: string
      readonly boundAt: string
    }
    'plugin:apsis-agent-profile/task-handoff': TaskHandoffRecord
  }
}

export interface ApsisAgentProfileService {
  readonly isDisposed: boolean
  readonly store: AgentProfileStore

  getDefaultAgentId(): string
  getActiveAgentId(): string
  setActiveAgentId(agentId: string): string

  listProfiles(): readonly AgentProfileRecord[]
  listProfileSummaries(): readonly AgentProfileSummary[]
  getProfile(agentId: string): AgentProfileRecord | undefined
  createProfile(input: CreateAgentProfileInput): AgentProfileRecord
  updateProfile(agentId: string, patch: UpdateAgentProfileInput): AgentProfileRecord
  deleteProfile(agentId: string): { readonly deletedAgentId: string; readonly activeAgentId: string }

  writeManagedPersona(agentId: string, content: string): PersonaReadResult
  linkExternalPersona(agentId: string, filePath: string): PersonaReadResult
  unlinkExternalPersona(agentId: string, copyCachedToManaged?: boolean): PersonaReadResult
  readPersonaPrompt(agentId?: string): PersonaReadResult
  resolvePersonaTargetFilePath(agentId: string): string
  notifyPersonaMutated(agentId: string): void

  resolveAgentIdForSession(sessionOrId: Session | string): string
  getSessionModeKind(presetId: string | null | undefined): SessionModeKind
  resolvePresetIdForMode(modeInput: string): string

  bindSessionToAgent(
    sessionOrId: Session | string,
    agentId: string,
    options?: {
      readonly preservePreset?: boolean
      readonly applyProfileDefaults?: boolean
    },
  ): Promise<{
    readonly sessionId: string
    readonly agentId: string
    readonly presetId: string | null
  }>

  selectSessionMode(
    sessionOrId: Session | string,
    modeInput: string,
  ): Promise<{
    readonly sessionId: string
    readonly presetId: string
    readonly modeKind: SessionModeKind
  }>

  handoffToTaskSession(options: {
    readonly fromSessionId: string
    readonly summary?: string
    readonly note?: string
    readonly cwd?: string
    readonly useAuxiliaryLlm?: boolean
  }): Promise<TaskHandoffResult>

  getTaskHandoffForSession(sessionOrId: Session | string): TaskHandoffRecord | undefined

  createCustomBundleBackup(bundleId: string, note?: string): CustomBundleBackupSummary
  listCustomBundleBackups(): readonly CustomBundleBackupSummary[]
  rollbackCustomBundleBackup(backupId: string): CustomBundleBackupSummary

  getSnapshot(): ApsisAgentProfileSnapshot
  subscribe(listener: (snapshot: ApsisAgentProfileSnapshot) => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisAgentProfile: ApsisAgentProfileService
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

function isForegroundAgent(agent: Agent | undefined): agent is Agent {
  return Boolean(agent && agent.session?.header?.origin !== 'subagent')
}

function isGenericBoilerplatePersona(text: string): boolean {
  const t = text.trim()
  return (
    t.startsWith('You are a helpful AI assistant') ||
    t.startsWith('You are a coding agent') ||
    t.startsWith('You are a helpful software engineer assistant')
  )
}

const CREATOR_CAPABILITY_GUIDANCE =
  'Active session mode: Apsis Creator Mode. Runtime inspection tools (cordis_inspect_list, cordis_inspect_query) and local bundle hot-reload tools (plugin_manager) are available. Load the apsis-doc and dsh-doc skills first whenever the user asks to inspect or customize Apsis presets, plugins, or profiles.'

export const Config = z.object({
  dshHomeDir: z.string().hidden(),
  userHomeDir: z.string().hidden(),
  defaultAgentId: z
    .string()
    .default('default')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'agents',
        order: 10,
        i18nKey: 'apsis.agentProfile.fields.defaultAgentId',
      }),
    ),
  autoApplyActiveAgentOnNewSession: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'agents',
        order: 20,
        i18nKey: 'apsis.agentProfile.fields.autoApplyActiveAgentOnNewSession',
      }),
    ),
})

export interface Config {
  dshHomeDir?: string
  userHomeDir?: string
  defaultAgentId?: Volatile<string> | string
  autoApplyActiveAgentOnNewSession?: Volatile<boolean> | boolean
}

interface LooseMemoryService {
  bindSessionToAgent?(sessionOrId: Session | string, agentId: string): void
  resolveAgentIdForSession?(sessionOrId: Session | string): string
}

interface HostConnectionGate {
  requestRejection?(req: IncomingMessage): number | undefined
}

export const name = 'apsis-agent-profile'

export function classifyPresetModeKind(presetId: string | null | undefined): SessionModeKind {
  if (!presetId) return 'task'
  if (presetId === 'apsis-chat') return 'chat'
  if (presetId === 'apsis-task') return 'task'
  if (presetId === 'apsis-creator') return 'creator'
  if (
    presetId === 'apsis' ||
    presetId === 'standard' ||
    presetId === 'ptc' ||
    presetId === 'minimal' ||
    presetId === 'cordis'
  ) {
    return 'legacy'
  }
  return 'custom'
}

export function normalizeModeToPresetId(rawMode: string): string {
  const trimmed = rawMode.trim()
  if (!trimmed) {
    throw new AgentProfileError(
      'Mode or preset identifier cannot be empty.',
      'APSIS_AGENT_BAD_REQUEST',
      400,
    )
  }
  const lower = trimmed.toLowerCase()
  if (lower === 'chat' || lower === 'apsis-chat') return 'apsis-chat'
  if (lower === 'task' || lower === 'apsis-task') return 'apsis-task'
  if (lower === 'creator' || lower === 'apsis-creator') return 'apsis-creator'
  return trimmed
}

export function apply(ctx: Context, config: Config = {}): void {
  let disposed = false
  const logger = ctx.logger('apsis-agent-profile')

  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  const dshHomeDir = config.dshHomeDir ? resolve(config.dshHomeDir) : resolveDshHome()
  const initialDefaultId = (() => {
    const raw = readVolatile(config.defaultAgentId, 'default').trim() || 'default'
    try {
      return assertSafeAgentSlug(raw)
    } catch {
      return 'default'
    }
  })()

  const store = new AgentProfileStore({
    dshHomeDir,
    ...(config.userHomeDir ? { userHomeDir: config.userHomeDir } : {}),
    defaultAgentId: initialDefaultId,
  })

  const sessionBindings = new Map<string, string>()
  const sessionHandoffs = new Map<string, TaskHandoffRecord>()
  const frozenPersonaBySession = new Map<string, string>()
  const startedSessions = new Set<string>()
  const listeners = new Set<(snapshot: ApsisAgentProfileSnapshot) => void>()

  let revision = 1
  let lastError: ApsisLastError | null = null
  let webBridge: AgentProfileWebBridgeHandle | undefined
  let unregisterStreamTopic: (() => void) | undefined

  let cachedPresets: ModePresetView[] = [
    {
      presetId: 'apsis-chat',
      modeKind: 'chat',
      name: 'Chat Mode / 对话模式',
      description: 'Lightweight conversation without coding or terminal tools.',
      isDefault: false,
    },
    {
      presetId: 'apsis-task',
      modeKind: 'task',
      name: 'Task Mode / 任务模式',
      description: 'Full coding, file, shell, subagent, and /plan workflow.',
      isDefault: true,
    },
    {
      presetId: 'apsis-creator',
      modeKind: 'creator',
      name: 'Creator Mode / 创造模式',
      description: 'AI-assisted runtime inspection and local bundle customization.',
      isDefault: false,
    },
  ]

  const getCoreInfra = (): Context['apsisCoreInfra'] | undefined =>
    (ctx as unknown as { get(k: 'apsisCoreInfra'): Context['apsisCoreInfra'] | undefined }).get(
      'apsisCoreInfra',
    )

  const getMemorySvc = (): LooseMemoryService | undefined =>
    (ctx as unknown as { get(k: 'apsisMemory'): LooseMemoryService | undefined }).get('apsisMemory')

  const getPresetsSvc = (): Context['agentPresets'] | undefined =>
    (ctx as unknown as { get(k: 'agentPresets'): Context['agentPresets'] | undefined }).get(
      'agentPresets',
    )

  const getAgentsSvc = (): Context['agents'] | undefined =>
    (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get('agents')

  const getSessionsSvc = (): Context['sessions'] | undefined =>
    (ctx as unknown as { get(k: 'sessions'): Context['sessions'] | undefined }).get('sessions')

  const emitChange = (): void => {
    if (disposed) return
    revision += 1
    getCoreInfra()?.publishStreamTopic('agents')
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

  const refreshPresetsCache = async (): Promise<void> => {
    const presetsSvc = getPresetsSvc()
    if (!presetsSvc) return
    try {
      const list = await presetsSvc.list()
      const defaultId = presetsSvc.defaultId
      const mapped: ModePresetView[] = list.map(row => ({
        presetId: row.id,
        modeKind: classifyPresetModeKind(row.id),
        ...(row.name === undefined ? {} : { name: row.name }),
        ...(row.description === undefined ? {} : { description: row.description }),
        isDefault: row.id === defaultId,
        ...(row.broken === undefined ? {} : { broken: row.broken }),
      }))
      const prevSig = JSON.stringify(cachedPresets)
      const nextSig = JSON.stringify(mapped)
      if (prevSig !== nextSig) {
        cachedPresets = mapped
        emitChange()
      }
    } catch {
      // Ignore transient preset activation races
    }
  }

  const readSessionEventsSafe = (session: Session | undefined): readonly SessionEvent[] => {
    if (!session) return []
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

  const lookupLiveSession = (sessionOrId: Session | string): Session | undefined => {
    if (typeof sessionOrId !== 'string') return sessionOrId
    const clean = sessionOrId.trim().replace(/^s_/, '')
    const fromSessions = getSessionsSvc()?.get(clean as SessionId)
    if (fromSessions) return fromSessions
    return getAgentsSvc()?.get(clean as SessionId)?.session
  }

  const lookupLiveAgent = (sessionOrId: Session | string): Agent | undefined => {
    const sid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id))
      .trim()
      .replace(/^s_/, '')
    return getAgentsSvc()?.get(sid as SessionId)
  }

  const hydrateSessionRecords = (session: Session | undefined): void => {
    if (!session) return
    const sid = String(session.id).replace(/^s_/, '')
    const events = readSessionEventsSafe(session)
    for (const ev of events) {
      if (ev.type === 'turn/start') {
        startedSessions.add(sid)
      }
      const rec = pluginRecordOf(ev)
      if (!rec) continue
      if (
        rec.type === 'plugin:apsis-agent-profile/binding' &&
        rec.data &&
        typeof (rec.data as { agentId?: unknown }).agentId === 'string'
      ) {
        try {
          sessionBindings.set(sid, assertSafeAgentSlug((rec.data as { agentId: string }).agentId))
        } catch {
          // Ignore malformed slug
        }
      } else if (
        rec.type === 'plugin:apsis-memory/agent-binding' &&
        !sessionBindings.has(sid) &&
        rec.data &&
        typeof (rec.data as { agentId?: unknown }).agentId === 'string'
      ) {
        try {
          sessionBindings.set(sid, assertSafeAgentSlug((rec.data as { agentId: string }).agentId))
        } catch {
          // Ignore
        }
      } else if (
        rec.type === 'plugin:apsis-agent-profile/task-handoff' &&
        rec.data &&
        typeof (rec.data as { fromSessionId?: unknown }).fromSessionId === 'string'
      ) {
        sessionHandoffs.set(sid, rec.data as TaskHandoffRecord)
      }
    }
  }

  const hasSessionStarted = (sessionOrId: Session | string): boolean => {
    const sid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id))
      .trim()
      .replace(/^s_/, '')
    if (startedSessions.has(sid)) return true
    const session = lookupLiveSession(sessionOrId)
    if (!session) return false
    hydrateSessionRecords(session)
    if (startedSessions.has(sid)) return true

    const agentsSvc = getAgentsSvc()
    if (agentsSvc && typeof agentsSvc.turnBoundaryOf === 'function') {
      try {
        const boundary = agentsSvc.turnBoundaryOf(session)
        if (boundary.openTurnStartSeq !== null || boundary.lastTurn > 0) {
          startedSessions.add(sid)
          return true
        }
      } catch {
        // Fallback below for lightweight test stubs
      }
    }

    const events = readSessionEventsSafe(session)
    if (events.some(ev => ev.type === 'turn/start')) {
      startedSessions.add(sid)
      return true
    }

    const maybeDerive = session as unknown as { deriveMessages?: () => readonly unknown[] }
    if (events.length === 0 && typeof maybeDerive.deriveMessages === 'function') {
      try {
        const derived = maybeDerive.deriveMessages()
        if (Array.isArray(derived) && derived.length > 0) {
          startedSessions.add(sid)
          return true
        }
      } catch {
        // Ignore
      }
    }
    return false
  }

  const isSharedGroupSession = (session: Session): boolean => {
    const origin = (session.header as { origin?: string } | undefined)?.origin
    if (origin === 'group-chat' || origin === 'group') return true
    const events = readSessionEventsSafe(session)
    return events.some(ev => {
      const rec = pluginRecordOf(ev)
      return (rec as { type?: string } | undefined)?.type === 'plugin:apsis-group-chat/session'
    })
  }

  const tryAppendPluginRecord = <K extends keyof import('@deepseek-ai/dsh-session').PluginRecordMap>(
    session: Session | undefined,
    type: K,
    data: import('@deepseek-ai/dsh-session').PluginRecordMap[K],
  ): void => {
    if (!session) return
    try {
      appendPluginRecord(session, type, data)
    } catch (err) {
      const msg = err instanceof Error ? err.message : ''
      if (msg.includes('cannot reenter') || msg.includes('before session/created completes')) {
        queueMicrotask(() => {
          if (disposed) return
          try {
            appendPluginRecord(session, type, data)
          } catch {
            // Safe skip if detached
          }
        })
      }
    }
  }

  const resolvePresetForSession = (session: Session | undefined, liveAgent?: Agent): string | null => {
    const presetsSvc = getPresetsSvc()
    if (presetsSvc && session) {
      try {
        const recorded = presetsSvc.presetForSession(session)
        if (recorded) return recorded
      } catch {
        // Fallback below
      }
    }
    if (presetsSvc && liveAgent?.ctx) {
      try {
        const composed = presetsSvc.composedPreset(liveAgent.ctx)
        if (composed) return composed
      } catch {
        // Fallback below
      }
    }
    if (session) {
      const events = readSessionEventsSafe(session)
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i]
        if (
          ev?.type === 'agent-preset/selected' &&
          typeof (ev.data as { agentPreset?: unknown })?.agentPreset === 'string'
        ) {
          return (ev.data as { agentPreset: string }).agentPreset
        }
      }
    }
    const headerPreset = (session?.header as { agentPreset?: string } | undefined)?.agentPreset
    if (typeof headerPreset === 'string' && headerPreset.trim()) {
      return headerPreset.trim()
    }
    return presetsSvc?.defaultId ?? null
  }

  const resolveAgentIdForSession = (sessionOrId: Session | string): string => {
    const visited = new Set<string>()
    let cur: Session | string | undefined = sessionOrId

    while (cur !== undefined && visited.size < 16) {
      const live = lookupLiveSession(cur)
      if (live) hydrateSessionRecords(live)
      const sid = (typeof cur === 'string' ? cur : String(cur.id)).trim().replace(/^s_/, '')
      if (!sid || visited.has(sid)) break
      visited.add(sid)

      const direct = sessionBindings.get(sid)
      if (direct) return direct

      const parentId = live?.header?.parentSession ? String(live.header.parentSession) : undefined
      cur = parentId
    }

    const memSvc = getMemorySvc()
    if (memSvc?.resolveAgentIdForSession) {
      try {
        const fromMem = memSvc.resolveAgentIdForSession(sessionOrId)
        if (fromMem && store.getProfile(fromMem)) {
          return fromMem
        }
      } catch {
        // Ignore
      }
    }

    return store.getActiveAgentId()
  }

  const getTaskHandoffForSession = (sessionOrId: Session | string): TaskHandoffRecord | undefined => {
    const live = lookupLiveSession(sessionOrId)
    if (live) hydrateSessionRecords(live)
    const sid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id))
      .trim()
      .replace(/^s_/, '')
    return sessionHandoffs.get(sid)
  }

  const applyPrimaryModelToBlankAgent = (liveAgent: Agent | undefined, profile: AgentProfileRecord): void => {
    if (!liveAgent || !profile.primaryModel) return
    const maybeModel = (
      liveAgent as unknown as {
        model?: {
          select?: (selection: ModelSelection) => void
        }
      }
    ).model
    if (typeof maybeModel?.select === 'function') {
      try {
        maybeModel.select({
          provider: profile.primaryModel.provider,
          model: profile.primaryModel.model,
        })
      } catch {
        // Test doubles or unconfigured providers skip gracefully
      }
    }
  }

  const selectSessionMode: ApsisAgentProfileService['selectSessionMode'] = async (
    sessionOrId,
    modeInput,
  ) => {
    const targetPresetId = normalizeModeToPresetId(modeInput)
    const sid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id))
      .trim()
      .replace(/^s_/, '')
    const session = lookupLiveSession(sessionOrId)
    const liveAgent = lookupLiveAgent(sessionOrId)

    if (hasSessionStarted(session ?? sid)) {
      throw new AgentSessionLockedError(
        sid,
        `Session "${sid}" has already started; mode preset cannot be changed mid-session (preserves KV Cache and thinking signatures).`,
      )
    }

    const presetsSvc = getPresetsSvc()
    if (presetsSvc && liveAgent) {
      const committed = await presetsSvc.select(liveAgent, targetPresetId)
      await refreshPresetsCache()
      emitChange()
      return {
        sessionId: sid,
        presetId: committed,
        modeKind: classifyPresetModeKind(committed),
      }
    }

    if (session && typeof (session as { append?: unknown }).append === 'function') {
      try {
        ;(session as Session).append('agent-preset/selected', { agentPreset: targetPresetId })
      } catch {
        // Stub session without full event map
      }
    }
    emitChange()
    return {
      sessionId: sid,
      presetId: targetPresetId,
      modeKind: classifyPresetModeKind(targetPresetId),
    }
  }

  const bindSessionToAgent: ApsisAgentProfileService['bindSessionToAgent'] = async (
    sessionOrId,
    rawAgentId,
    options,
  ) => {
    const profile = store.requireProfile(rawAgentId)
    const sid = (typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id))
      .trim()
      .replace(/^s_/, '')
    const session = lookupLiveSession(sessionOrId)
    const liveAgent = lookupLiveAgent(sessionOrId)

    if (hasSessionStarted(session ?? sid)) {
      throw new AgentSessionLockedError(sid)
    }

    sessionBindings.set(sid, profile.agentId)
    frozenPersonaBySession.delete(sid)
    tryAppendPluginRecord(session, 'plugin:apsis-agent-profile/binding', {
      agentId: profile.agentId,
      boundAt: new Date().toISOString(),
    })

    const memSvc = getMemorySvc()
    if (memSvc?.bindSessionToAgent) {
      try {
        memSvc.bindSessionToAgent(session ?? sid, profile.agentId)
      } catch {
        // Ignore if memory is disabled
      }
    }

    const shouldApplyDefaults = options?.applyProfileDefaults !== false
    let finalPreset: string | null = resolvePresetForSession(session, liveAgent)

    if (shouldApplyDefaults) {
      applyPrimaryModelToBlankAgent(liveAgent, profile)
      if (!options?.preservePreset) {
        const wantedPreset = profile.defaultMode === 'chat' ? 'apsis-chat' : 'apsis-task'
        const presetsSvc = getPresetsSvc()
        if (presetsSvc && liveAgent) {
          try {
            finalPreset = await presetsSvc.select(liveAgent, wantedPreset)
          } catch {
            // Keep current preset if wantedPreset is not mounted in minimal test setups
          }
        } else {
          finalPreset = wantedPreset
          if (session && typeof (session as { append?: unknown }).append === 'function') {
            try {
              ;(session as Session).append('agent-preset/selected', { agentPreset: wantedPreset })
            } catch {
              // Stub session without full event map
            }
          }
        }
      }
    }

    emitChange()
    return {
      sessionId: sid,
      agentId: profile.agentId,
      presetId: finalPreset,
    }
  }

  const extractMessagesFromSession = async (
    fromSessionId: string,
  ): Promise<{
    readonly agentId: string
    readonly cwd?: string
    readonly messages: readonly Message[]
  }> => {
    const cleanSid = fromSessionId.trim().replace(/^s_/, '')
    const liveSession = lookupLiveSession(cleanSid)
    if (liveSession) {
      hydrateSessionRecords(liveSession)
      const agentId = resolveAgentIdForSession(liveSession)
      let messages: readonly Message[] = []
      if (typeof liveSession.deriveMessages === 'function') {
        try {
          messages = liveSession.deriveMessages()
        } catch {
          messages = []
        }
      }
      return {
        agentId,
        ...(liveSession.header?.cwd ? { cwd: liveSession.header.cwd } : {}),
        messages,
      }
    }

    const sessionQuerySvc = (
      ctx as unknown as {
        get(k: 'sessionQuery'):
          | {
              observeSession?(id: SessionId): Promise<{
                header: Session['header']
                events: readonly SessionEvent[]
                [Symbol.dispose]?: () => void
              }>
            }
          | undefined
      }
    ).get('sessionQuery')

    if (sessionQuerySvc?.observeSession) {
      try {
        const obs = await sessionQuerySvc.observeSession(cleanSid as SessionId)
        try {
          let boundId: string | undefined
          const collected: Message[] = []
          for (const ev of obs.events) {
            const rec = pluginRecordOf(ev)
            if (
              rec?.type === 'plugin:apsis-agent-profile/binding' &&
              typeof (rec.data as { agentId?: unknown })?.agentId === 'string'
            ) {
              boundId = (rec.data as { agentId: string }).agentId
            }
            if ((ev.type === 'user/message' || ev.type === 'assistant/message') && ev.data) {
              collected.push(ev.data as unknown as Message)
            }
          }
          return {
            agentId: boundId && store.getProfile(boundId) ? boundId : store.getActiveAgentId(),
            ...(obs.header?.cwd ? { cwd: obs.header.cwd } : {}),
            messages: collected,
          }
        } finally {
          obs[Symbol.dispose]?.()
        }
      } catch {
        // Fall through to not found
      }
    }

    throw new AgentProfileError(
      `Source session "${cleanSid}" not found.`,
      'APSIS_AGENT_NOT_FOUND',
      404,
    )
  }

  const handoffToTaskSession: ApsisAgentProfileService['handoffToTaskSession'] = async opts => {
    const cleanFromSid = opts.fromSessionId.trim().replace(/^s_/, '')
    if (!cleanFromSid) {
      throw new AgentProfileError(
        'fromSessionId cannot be empty.',
        'APSIS_AGENT_BAD_REQUEST',
        400,
      )
    }

    const sourceData = await extractMessagesFromSession(cleanFromSid)
    const profile =
      store.getProfile(sourceData.agentId) ?? store.requireProfile(store.getDefaultAgentId())

    const resolvedCwd = opts.cwd?.trim()
      ? validateDefaultWorkspacePath(opts.cwd)
      : (profile.defaultWorkspace ?? sourceData.cwd ?? process.cwd())
    mkdirSync(resolvedCwd, { recursive: true })

    const summary = opts.summary?.trim()
      ? opts.summary.trim()
      : await summarizeSessionForTaskHandoff({
          ctx,
          agentId: profile.agentId,
          messages: sourceData.messages,
          ...(opts.note ? { note: opts.note } : {}),
          ...(opts.useAuxiliaryLlm === undefined ? {} : { useAuxiliaryLlm: opts.useAuxiliaryLlm }),
        })

    const presetsSvc = getPresetsSvc()
    let targetPresetId = 'apsis-task'
    if (presetsSvc) {
      try {
        await presetsSvc.resolve('apsis-task')
      } catch {
        targetPresetId = presetsSvc.defaultId
      }
    }

    let taskSessionId: string
    const sessionController = (
      ctx as unknown as {
        get(k: 'sessionController'): Context['sessionController'] | undefined
      }
    ).get('sessionController')

    if (sessionController && typeof sessionController.create === 'function') {
      const created = await sessionController.create({
        cwd: resolvedCwd,
        agentPreset: targetPresetId,
      })
      taskSessionId = String(created.sessionId).replace(/^s_/, '')
    } else {
      const agentsSvc = getAgentsSvc()
      if (!agentsSvc || typeof agentsSvc.create !== 'function') {
        throw new AgentProfileError(
          'Host AgentRegistry is unavailable to create a task session.',
          'APSIS_AGENT_CONFLICT',
          409,
        )
      }
      const mintedId = brandString<SessionId>(`session-${randomUUID()}`)
      const defaultModelSvc = (
        ctx as unknown as {
          get(k: 'agentDefaultModel'): Context['agentDefaultModel'] | undefined
        }
      ).get('agentDefaultModel')
      const fallbackSel = profile.primaryModel ??
        defaultModelSvc?.currentSelection() ?? { provider: 'mock', model: 'mock-model' }

      await agentsSvc.create({
        sessionId: mintedId,
        meta: {
          cwd: resolvedCwd,
          agentPreset: targetPresetId,
        },
        agentOptions: {
          provider: fallbackSel.provider,
          model: fallbackSel.model,
        },
        setup: async agentCtx => {
          installModelSelection(agentCtx)
          if (presetsSvc) {
            try {
              await presetsSvc.mount(agentCtx, targetPresetId)
            } catch {
              // Allow preset-free unit test harnesses
            }
          }
        },
      })
      taskSessionId = String(mintedId)
    }

    await bindSessionToAgent(taskSessionId, profile.agentId, { preservePreset: true })

    const createdAt = new Date().toISOString()
    const handoffRecord: TaskHandoffRecord = {
      fromSessionId: cleanFromSid,
      agentId: profile.agentId,
      summary,
      ...(opts.note?.trim() ? { note: opts.note.trim() } : {}),
      createdAt,
    }
    sessionHandoffs.set(taskSessionId, handoffRecord)
    const newSession = lookupLiveSession(taskSessionId)
    tryAppendPluginRecord(newSession, 'plugin:apsis-agent-profile/task-handoff', handoffRecord)

    emitChange()
    return {
      fromSessionId: cleanFromSid,
      taskSessionId,
      agentId: profile.agentId,
      presetId: targetPresetId,
      cwd: resolvedCwd,
      summary,
      ...(handoffRecord.note ? { note: handoffRecord.note } : {}),
      createdAt,
    }
  }

  const buildSessionView = (agent: Agent): SessionAgentModeView => {
    const sid = String(agent.session.id).replace(/^s_/, '')
    hydrateSessionRecords(agent.session)
    const agentId = resolveAgentIdForSession(agent.session)
    const presetId = resolvePresetForSession(agent.session, agent)
    const modeKind = classifyPresetModeKind(presetId)
    const locked = hasSessionStarted(agent.session)
    const handoff = sessionHandoffs.get(sid)

    let planModeActive = false
    let planModePending = false
    const presetsSvc = getPresetsSvc()
    const planSvc =
      presetsSvc?.serviceFor(agent, 'planMode') ??
      (ctx as unknown as { get(k: 'planMode'): Context['planMode'] | undefined }).get('planMode')
    if (planSvc && typeof planSvc.get === 'function') {
      try {
        const st = planSvc.get(agent)
        planModeActive = st.active
        planModePending = st.pending !== undefined && st.pending !== st.active
      } catch {
        // Ignore when planMode projection is not active for chat preset
      }
    }

    return {
      sessionId: sid,
      agentId,
      presetId,
      modeKind,
      locked,
      planModeActive,
      planModePending,
      ...(handoff
        ? {
            handoffFromSessionId: handoff.fromSessionId,
            handoffSummary: handoff.summary,
            ...(handoff.note ? { handoffNote: handoff.note } : {}),
            handoffCreatedAt: handoff.createdAt,
          }
        : {}),
    }
  }

  const buildSnapshot = (): ApsisAgentProfileSnapshot => {
    const sessionsMap: Record<string, SessionAgentModeView> = {}
    const agentsSvc = getAgentsSvc()
    if (agentsSvc && typeof agentsSvc.list === 'function') {
      for (const liveAgent of agentsSvc.list()) {
        if (!isForegroundAgent(liveAgent)) continue
        const view = buildSessionView(liveAgent)
        sessionsMap[view.sessionId] = view
      }
    }

    return {
      revision,
      defaultAgentId: store.getDefaultAgentId(),
      activeAgentId: store.getActiveAgentId(),
      profiles: store.listProfileSummaries(),
      availablePresets: cachedPresets,
      sessions: sessionsMap,
      customBundleBackups: store.listCustomBundleBackups(),
      lastError,
    }
  }

  const notifyPersonaMutated = (rawAgentId: string): void => {
    let agentId: string
    try {
      agentId = assertSafeAgentSlug(rawAgentId)
    } catch {
      return
    }
    const profile = store.getProfile(agentId)
    if (profile?.personaSource.kind === 'external') {
      store.readPersonaPrompt(agentId)
    }
    // Clear cached persona ONLY for sessions that have NOT started yet so active conversations keep 100% KV Cache!
    for (const cachedSid of [...frozenPersonaBySession.keys()]) {
      if (!startedSessions.has(cachedSid)) {
        frozenPersonaBySession.delete(cachedSid)
      }
    }
    emitChange()
  }

  const service: ApsisAgentProfileService = {
    get isDisposed() {
      return disposed
    },
    store,
    getDefaultAgentId: () => store.getDefaultAgentId(),
    getActiveAgentId: () => store.getActiveAgentId(),
    setActiveAgentId(agentId) {
      const next = store.setActiveAgentId(agentId)
      emitChange()
      return next
    },
    listProfiles: () => store.listProfiles(),
    listProfileSummaries: () => store.listProfileSummaries(),
    getProfile: agentId => store.getProfile(agentId),
    createProfile(input) {
      const created = store.createProfile(input)
      emitChange()
      return created
    },
    updateProfile(agentId, patch) {
      const updated = store.updateProfile(agentId, patch)
      notifyPersonaMutated(updated.agentId)
      return updated
    },
    deleteProfile(agentId) {
      const res = store.deleteProfile(agentId)
      emitChange()
      return res
    },
    writeManagedPersona(agentId, content) {
      const res = store.writeManagedPersona(agentId, content)
      notifyPersonaMutated(res.agentId)
      return res
    },
    linkExternalPersona(agentId, filePath) {
      const res = store.linkExternalPersona(agentId, filePath)
      notifyPersonaMutated(res.agentId)
      return res
    },
    unlinkExternalPersona(agentId, copyCachedToManaged = true) {
      const res = store.unlinkExternalPersona(agentId, copyCachedToManaged)
      notifyPersonaMutated(res.agentId)
      return res
    },
    readPersonaPrompt: agentId => store.readPersonaPrompt(agentId),
    resolvePersonaTargetFilePath: agentId => store.resolvePersonaTargetFilePath(agentId),
    notifyPersonaMutated,
    resolveAgentIdForSession,
    getSessionModeKind: classifyPresetModeKind,
    resolvePresetIdForMode: normalizeModeToPresetId,
    bindSessionToAgent,
    selectSessionMode,
    handoffToTaskSession,
    getTaskHandoffForSession,
    createCustomBundleBackup(bundleId, note) {
      const snap = store.createCustomBundleBackup(bundleId, note)
      emitChange()
      return snap
    },
    listCustomBundleBackups: () => store.listCustomBundleBackups(),
    rollbackCustomBundleBackup(backupId) {
      const restored = store.rollbackCustomBundleBackup(backupId)
      emitChange()
      return restored
    },
    getSnapshot: buildSnapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  ctx.provide('apsisAgentProfile', undefined)
  ctx.effect(() => {
    ctx.apsisAgentProfile = service
    return () => {
      disposed = true
      unregisterStreamTopic?.()
      unregisterStreamTopic = undefined
      webBridge?.dispose()
      webBridge = undefined
      listeners.clear()
      sessionBindings.clear()
      sessionHandoffs.clear()
      frozenPersonaBySession.clear()
      startedSessions.clear()
      ctx.apsisAgentProfile = undefined as unknown as ApsisAgentProfileService
    }
  })

  // Register `agents` topic on `/api/apsis/stream` multiplexed SSE hub
  ctx.inject(['apsisCoreInfra'], child => {
    child.effect(() => {
      unregisterStreamTopic = child.apsisCoreInfra.registerStreamTopic('agents', buildSnapshot)
      return () => {
        unregisterStreamTopic?.()
        unregisterStreamTopic = undefined
      }
    })
  })

  // Refresh available presets cache once `agentPresets` initializes
  ctx.inject(['agentPresets'], child => {
    void refreshPresetsCache()
    child.on('tools/change', () => {
      void refreshPresetsCache()
    })
  })

  // Mount `apsis:agent-persona` (`order: 100`, `interpolate: false`, `skipSubagents: true`, frozen per started session!)
  ctx.inject(['systemPrompt'], child => {
    child.effect(() =>
      child.systemPrompt.section({
        name: 'apsis:agent-persona',
        order: 100,
        interpolate: false,
        text({ agent }) {
          try {
            // Hard Subagent Isolation (`skipSubagents: true`): subagents NEVER inherit main companion persona!
            if (!isForegroundAgent(agent)) {
              return ''
            }
            // Shared Group Chat sessions inject speaker-specific persona per turn in Step 3C `projectMessagesForSpeaker`!
            if (isSharedGroupSession(agent.session)) {
              return ''
            }

            const sid = String(agent.session.id).replace(/^s_/, '')
            const started = hasSessionStarted(agent.session)
            if (started) {
              const frozen = frozenPersonaBySession.get(sid)
              if (frozen !== undefined) {
                return frozen
              }
            }

            const agentId = resolveAgentIdForSession(agent.session)
            const rendered = store.readPersonaPrompt(agentId).content.trim()
            if (started) {
              frozenPersonaBySession.set(sid, rendered)
            }
            return rendered
          } catch (err) {
            reportError('agent-profile:system-prompt', err)
            return ''
          }
        },
      }),
    )

    // When `apsis:agent-persona` supplies a non-empty identity, strip generic boilerplate `deployment:persona-prefix`
    // (or convert Creator Mode's prefix into a clean capability note) so the model never gets conflicting identities!
    child.on('system-prompt/assemble', async (_assembly, context, next) => {
      const presented = await next()
      try {
        const agent = (context as { agent?: Agent }).agent
        if (!isForegroundAgent(agent)) return presented
        const hasCustomPersona = presented.sections.some(
          s => s.name === 'apsis:agent-persona' && s.text.trim().length > 0,
        )
        if (!hasCustomPersona) return presented

        const presetId = resolvePresetForSession(agent.session, agent)
        const isCreator = presetId === 'apsis-creator' || presetId === 'cordis'

        const nextSections = presented.sections.flatMap(sec => {
          if (sec.name !== PERSONA_PREFIX_SECTION) return [sec]
          if (isCreator) {
            return [
              {
                name: sec.name,
                text: CREATOR_CAPABILITY_GUIDANCE,
                interpolate: false,
              },
            ]
          }
          if (isGenericBoilerplatePersona(sec.text)) {
            return []
          }
          return [sec]
        })

        return {
          ...presented,
          sections: nextSections,
        }
      } catch {
        return presented
      }
    })
  })

  // Enforce `blockedSkills` guard on `skill` tool across all modes
  ctx.inject(['tools'], child => {
    child.effect(() =>
      child.tools.guard(exec => {
        if (exec.name !== 'skill' || !isForegroundAgent(exec.agent)) return undefined
        const requestedName = (exec.arguments as { name?: unknown } | undefined)?.name
        if (typeof requestedName !== 'string') return undefined
        const agentId = resolveAgentIdForSession(exec.agent.session)
        const blocked = store.getProfile(agentId)?.skillFilter?.blockedSkills
        if (blocked?.includes(requestedName)) {
          return `Skill "${requestedName}" is blocked for agent profile "${agentId}".`
        }
        return undefined
      }),
    )
  })

  // Session lifecycle & `agent/pre-step` Turn 1 Step 1 `<apsis-task-handoff>` injection + `blockedSkills` catalog filter
  ctx.on('session/created', session => {
    try {
      if (session.header?.origin === 'subagent') return
      hydrateSessionRecords(session)
    } catch (err) {
      reportError('agent-profile:session-created', err)
    }
  })

  ctx.on('agent/created', ({ agent }) => {
    try {
      if (!isForegroundAgent(agent) || isSharedGroupSession(agent.session)) return
      hydrateSessionRecords(agent.session)
      const sid = String(agent.session.id).replace(/^s_/, '')
      if (hasSessionStarted(agent.session)) return

      if (
        !sessionBindings.has(sid) &&
        !agent.session.header?.parentSession &&
        readVolatile(config.autoApplyActiveAgentOnNewSession, true)
      ) {
        const activeId = store.getActiveAgentId()
        const activeProfile = store.getProfile(activeId)
        if (activeProfile) {
          sessionBindings.set(sid, activeId)
          applyPrimaryModelToBlankAgent(agent, activeProfile)
          // Avoid appending disk records to untouched passive `default` tabs unless activeId !== default
          if (activeId !== store.getDefaultAgentId()) {
            tryAppendPluginRecord(agent.session, 'plugin:apsis-agent-profile/binding', {
              agentId: activeId,
              boundAt: new Date().toISOString(),
            })
            getMemorySvc()?.bindSessionToAgent?.(agent.session, activeId)
          }
        }
      }
      emitChange()
    } catch (err) {
      reportError('agent-profile:agent-created', err)
    }
  })

  const cleanupSession = (sidRaw: string): void => {
    const sid = sidRaw.replace(/^s_/, '')
    sessionBindings.delete(sid)
    sessionHandoffs.delete(sid)
    frozenPersonaBySession.delete(sid)
    startedSessions.delete(sid)
  }

  ctx.on('session/disposed', session => {
    cleanupSession(String(session.id))
    emitChange()
  })

  ctx.on('agent/disposed', ({ agent }) => {
    if (agent?.session?.id) {
      cleanupSession(String(agent.session.id))
      emitChange()
    }
  })

  ctx.on('session/event', (session, event) => {
    if (session.header?.origin === 'subagent') return
    const sid = String(session.id).replace(/^s_/, '')
    if (event.type === 'turn/start') {
      startedSessions.add(sid)
      emitChange()
    } else if (
      event.type === 'agent-preset/selected' ||
      event.type === 'plan/mode'
    ) {
      emitChange()
    }
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision

    try {
      if (!isForegroundAgent(payload.agent)) return decision

      const sid = String(payload.agent.session.id).replace(/^s_/, '')
      if (!startedSessions.has(sid)) {
        startedSessions.add(sid)
        if (!frozenPersonaBySession.has(sid) && !isSharedGroupSession(payload.agent.session)) {
          const boundAgentId = resolveAgentIdForSession(payload.agent.session)
          frozenPersonaBySession.set(sid, store.readPersonaPrompt(boundAgentId).content.trim())
        }
      }

      let messages = decision.messages

      // Filter `blockedSkills` from `skill-catalog` reminders if configured on the Agent profile
      const agentId = resolveAgentIdForSession(payload.agent.session)
      const blocked = store.getProfile(agentId)?.skillFilter?.blockedSkills
      if (blocked && blocked.length > 0) {
        const blockedSet = new Set(blocked)
        messages = messages.map(msg => {
          if ((msg.source as { kind?: string } | undefined)?.kind !== 'skill-catalog') return msg
          const rawEntries = (
            msg.source as { entries?: readonly { name: string; description: string }[] }
          ).entries
          if (!Array.isArray(rawEntries)) return msg
          const filtered = rawEntries.filter(e => !blockedSet.has(e.name))
          if (filtered.length === rawEntries.length) return msg
          const filteredLines = filtered.map(e => `- \`${e.name}\`: ${e.description}`)
          const updatedText = msg.content.map(b =>
            b.type === 'text'
              ? {
                  ...b,
                  text: b.text.replace(
                    /<available_skills>[\s\S]*?<\/available_skills>/,
                    `<available_skills>\n${filteredLines.join('\n')}\n</available_skills>`,
                  ),
                }
              : b,
          )
          return {
            ...msg,
            content: updatedText,
            source: {
              ...(msg.source as unknown as Record<string, unknown>),
              entries: filtered,
            } as unknown as typeof msg.source,
          }
        })
      }

      // Inject `<apsis-task-handoff>` context on Turn 1 Step 1 for task sessions spawned via `handoffToTaskSession`
      if (payload.turn === 1 && payload.step === 1) {
        const handoff = getTaskHandoffForSession(payload.agent.session)
        const alreadyPresent = messages.some(
          m => (m.source as { kind?: string } | undefined)?.kind === 'apsis:task-handoff',
        )
        if (handoff && !alreadyPresent) {
          const noticeMsg = buildTaskHandoffNoticeMessage(handoff)
          messages = [noticeMsg, ...messages]
        }
      }

      return messages === decision.messages ? decision : { ...decision, messages }
    } catch (err) {
      reportError('agent-profile:pre-step', err)
      return decision
    }
  })

  // Bilingual helper for slash commands
  const resolveHostIsZh = (): boolean => {
    const localeSvc = (
      ctx as unknown as { get(k: 'locale'): { current?: string | (() => string) } | undefined }
    ).get('locale')
    const raw =
      typeof localeSvc?.current === 'function'
        ? localeSvc.current()
        : typeof localeSvc?.current === 'string'
          ? localeSvc.current
          : (process.env.APSIS_LOCALE ?? '')
    return /^zh/i.test(raw.trim())
  }

  const cmdText = (enText: string, zhText: string): string =>
    resolveHostIsZh() ? zhText : enText

  // Register `/agent` and `/mode` slash commands
  ctx.inject(['commands'], child => {
    child.effect(() =>
      child.commands.register({
        definitionId:
          '@apsis-ai/agent-profile:agent' as NonNullable<CommandDefinition['definitionId']>,
        name: 'agent',
        description: cmdText(
          'Manage agent profiles, external .md personas, and blank-session identity binding (/agent list|use|create|link|unlink|model)',
          '查看与管理多角色档案、外部 .md 人设关联及新会话角色绑定 (/agent list|use|create|link|unlink|model)',
        ),
        input: {
          hint: '[list | use <agentId> | create <id> <name> | link <id> <path.md> | unlink <id> | model <id> <provider>/<model>|clear]',
        },
        async handler({ agent, rawInput }) {
          const trimmed = rawInput.trim()
          const sid = String(agent.session.id).replace(/^s_/, '')
          const boundId = resolveAgentIdForSession(agent.session)
          const locked = hasSessionStarted(agent.session)
          const presetId = resolvePresetForSession(agent.session, agent)

          if (!trimmed || trimmed === 'list' || trimmed === 'status') {
            const summaries = store.listProfileSummaries()
            const activeId = store.getActiveAgentId()
            const header = cmdText(
              `[Apsis Agents · session=${boundId} (${locked ? 'locked' : 'blank'}) · preset=${presetId ?? 'default'} · defaultActive=${activeId}]`,
              `[Apsis 角色档案 · 当前会话=${boundId} (${locked ? '已锁定' : '未开聊'}) · 模式预设=${presetId ?? '默认'} · 新窗默认=${activeId}]`,
            )
            const rows = summaries.map(p => {
              const srcTag =
                p.personaSource.kind === 'external'
                  ? `external:${p.personaSource.filePath} [${p.personaStatus.state}]`
                  : `managed:SOUL.md [${p.personaStatus.state}]`
              const modelTag = p.primaryModel
                ? `${p.primaryModel.provider}/${p.primaryModel.model}`
                : 'follow-default'
              const warn = p.personaStatus.warning ? ` ⚠ ${p.personaStatus.warning}` : ''
              return `• ${p.agentId === boundId ? '★ ' : ''}${p.displayName} (@${p.agentId}) · mode=${p.defaultMode} · model=${modelTag} · ${srcTag}${warn}`
            })
            return { kind: 'success', text: [header, ...rows].join('\n') }
          }

          if (trimmed.startsWith('use ')) {
            const targetId = trimmed.slice(4).trim()
            try {
              const res = await bindSessionToAgent(agent.session, targetId)
              store.setActiveAgentId(res.agentId)
              emitChange()
              return {
                kind: 'success',
                text: cmdText(
                  `Bound session to agent "@${res.agentId}" (preset: ${res.presetId ?? 'unchanged'}).`,
                  `已将当前空白会话绑定至角色 "@${res.agentId}"（模式预设：${res.presetId ?? '保持不变'}）。`,
                ),
              }
            } catch (err) {
              if (err instanceof AgentSessionLockedError) {
                return {
                  kind: 'error',
                  text: cmdText(
                    `Session has already started (bound to "@${boundId}"). Open a new session to talk with "@${targetId}".`,
                    `当前对话已开始（绑定为 "@${boundId}"），中途不可切换单聊角色；请新开对话与 "@${targetId}" 交流。`,
                  ),
                }
              }
              return {
                kind: 'error',
                text: err instanceof Error ? err.message : String(err),
              }
            }
          }

          if (trimmed.startsWith('create ')) {
            const rest = trimmed.slice(7).trim()
            const sp = rest.indexOf(' ')
            if (sp === -1) {
              return {
                kind: 'error',
                text: 'Usage: /agent create <agentId> <displayName>',
              }
            }
            const idPart = rest.slice(0, sp).trim()
            const namePart = rest.slice(sp + 1).trim()
            try {
              const created = service.createProfile({
                agentId: idPart,
                displayName: namePart,
                defaultMode: 'chat',
                accentColor:
                  DEFAULT_ACCENT_PALETTE[store.listProfiles().length % DEFAULT_ACCENT_PALETTE.length],
              })
              return {
                kind: 'success',
                text: cmdText(
                  `Created agent profile "${created.displayName}" (@${created.agentId}) at ${store.managedSoulPathFor(created.agentId)}.`,
                  `已创建角色档案 "${created.displayName}" (@${created.agentId})，托管人设位于 ${store.managedSoulPathFor(created.agentId)}。`,
                ),
              }
            } catch (err) {
              return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
            }
          }

          if (trimmed.startsWith('link ')) {
            const rest = trimmed.slice(5).trim()
            const sp = rest.indexOf(' ')
            if (sp === -1) {
              return { kind: 'error', text: 'Usage: /agent link <agentId> <absolutePath.md>' }
            }
            const idPart = rest.slice(0, sp).trim()
            const pathPart = rest.slice(sp + 1).trim().replace(/^["']|["']$/g, '')
            try {
              const linked = service.linkExternalPersona(idPart, pathPart)
              return {
                kind: 'success',
                text: cmdText(
                  `Linked @${linked.agentId} to external Markdown "${linked.status.targetFilePath}" (${String(linked.status.charCount)} chars, status=${linked.status.state}).`,
                  `已将 @${linked.agentId} 关联至外部人设文件 "${linked.status.targetFilePath}"（共 ${String(linked.status.charCount)} 字符，状态=${linked.status.state}）。`,
                ),
              }
            } catch (err) {
              return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
            }
          }

          if (trimmed.startsWith('unlink ')) {
            const idPart = trimmed.slice(7).trim()
            try {
              const unlinked = service.unlinkExternalPersona(idPart, true)
              return {
                kind: 'success',
                text: cmdText(
                  `Switched @${unlinked.agentId} back to managed SOUL.md (${unlinked.status.targetFilePath}).`,
                  `已将 @${unlinked.agentId} 切回内部托管 SOUL.md（${unlinked.status.targetFilePath}）。`,
                ),
              }
            } catch (err) {
              return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
            }
          }

          if (trimmed.startsWith('model ')) {
            const rest = trimmed.slice(6).trim()
            const sp = rest.indexOf(' ')
            if (sp === -1) {
              return {
                kind: 'error',
                text: 'Usage: /agent model <agentId> <provider>/<model> | clear',
              }
            }
            const idPart = rest.slice(0, sp).trim()
            const spec = rest.slice(sp + 1).trim()
            try {
              if (spec === 'clear' || spec === 'auto') {
                service.updateProfile(idPart, { primaryModel: null })
                return {
                  kind: 'success',
                  text: cmdText(
                    `Cleared primaryModel for @${idPart} (follows deployment default).`,
                    `已清空 @${idPart} 的专属主模型（跟随全局默认）。`,
                  ),
                }
              }
              const slash = spec.indexOf('/')
              if (slash <= 0 || slash === spec.length - 1) {
                return {
                  kind: 'error',
                  text: 'Expected <provider>/<model> (e.g., gemini/gemini-2.5-pro) or "clear".',
                }
              }
              const provider = spec.slice(0, slash).trim()
              const model = spec.slice(slash + 1).trim()
              service.updateProfile(idPart, { primaryModel: { provider, model } })
              if (!locked && idPart === boundId) {
                const updated = store.getProfile(idPart)
                if (updated) applyPrimaryModelToBlankAgent(agent, updated)
              }
              return {
                kind: 'success',
                text: cmdText(
                  `Set primaryModel for @${idPart} -> ${provider}/${model}.`,
                  `已将 @${idPart} 的默认主模型设为 ${provider}/${model}。`,
                ),
              }
            } catch (err) {
              return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
            }
          }

          return {
            kind: 'error',
            text: `Unknown /agent subcommand (session=${sid}). Supported: list, use <id>, create <id> <name>, link <id> <path.md>, unlink <id>, model <id> <provider>/<model>|clear.`,
          }
        },
      }),
    )

    child.effect(() =>
      child.commands.register({
        definitionId:
          '@apsis-ai/agent-profile:mode' as NonNullable<CommandDefinition['definitionId']>,
        name: 'mode',
        description: cmdText(
          'Select blank-session mode (chat|task|creator), or handoff an active chat into a linked Task Mode session (/mode task [note])',
          '开聊前切换会话模式 (chat|task|creator)，或在对话窗聊出任务后一键带摘要新开任务窗 (/mode task [说明])',
        ),
        input: {
          hint: '[status | chat | task [handoff note] | creator | <customPresetId>]',
        },
        async handler({ agent, rawInput }) {
          const trimmed = rawInput.trim()
          const sid = String(agent.session.id).replace(/^s_/, '')
          const locked = hasSessionStarted(agent.session)
          const currentPreset = resolvePresetForSession(agent.session, agent)
          const currentKind = classifyPresetModeKind(currentPreset)
          const boundId = resolveAgentIdForSession(agent.session)

          if (!trimmed || trimmed === 'status') {
            const handoff = getTaskHandoffForSession(agent.session)
            const handoffSuffix = handoff
              ? cmdText(
                  ` | Handoff from chat session ${handoff.fromSessionId.slice(0, 8)}`,
                  ` | 承接自对话窗 ${handoff.fromSessionId.slice(0, 8)}`,
                )
              : ''
            return {
              kind: 'success',
              text: cmdText(
                `[Apsis Mode · agent=@${boundId} · preset=${currentPreset ?? 'default'} (${currentKind}) · ${locked ? 'locked' : 'blank'}]${handoffSuffix}`,
                `[Apsis 会话模式 · 角色=@${boundId} · 预设=${currentPreset ?? '默认'} (${currentKind}) · ${locked ? '已锁定' : '未开聊'}]${handoffSuffix}`,
              ),
            }
          }

          const sp = trimmed.indexOf(' ')
          const modeToken = sp === -1 ? trimmed : trimmed.slice(0, sp).trim()
          const extraNote = sp === -1 ? undefined : trimmed.slice(sp + 1).trim() || undefined

          if (!locked) {
            try {
              const res = await selectSessionMode(agent.session, modeToken)
              return {
                kind: 'success',
                text: cmdText(
                  `Session mode set to "${res.presetId}" (${res.modeKind}); locks automatically once the first message is sent.`,
                  `当前空白会话模式已切换为 "${res.presetId}"（${res.modeKind}），发送首条消息后自动锁定。`,
                ),
              }
            } catch (err) {
              return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
            }
          }

          // Session has already started! Provide zero-friction soft bridges:
          const targetPreset = normalizeModeToPresetId(modeToken)
          if (currentKind === 'chat' && targetPreset === 'apsis-task') {
            try {
              const handoffRes = await handoffToTaskSession({
                fromSessionId: sid,
                ...(extraNote ? { note: extraNote } : {}),
              })
              return {
                kind: 'success',
                text: cmdText(
                  `Created linked Task Mode session "${handoffRes.taskSessionId}" for @${handoffRes.agentId} (cwd: ${handoffRes.cwd}) pre-seeded with discussion summary:\n${handoffRes.summary}`,
                  `已为 @${handoffRes.agentId} 一键创建关联任务窗 "${handoffRes.taskSessionId}"（工作目录：${handoffRes.cwd}），首轮将自动附带本次讨论摘要：\n${handoffRes.summary}`,
                ),
              }
            } catch (err) {
              return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
            }
          }

          if ((currentKind === 'task' || currentPreset === 'apsis') && targetPreset === 'apsis-chat') {
            return {
              kind: 'error',
              text: cmdText(
                `This Task Mode session has already started (mutating the tool catalog mid-session breaks KV Cache and thinking signatures). Tip: run "/plan" right here to discuss read-only without breaking cache, or open a new Chat Mode session.`,
                `当前任务窗已开聊（中途增删工具表会击穿整段 KV Cache 并使思考签名失效）。小贴士：可直接输入 "/plan" 进入零破缓存的只聊不改文件状态，或新开一个纯对话窗。`,
              ),
            }
          }

          return {
            kind: 'error',
            text: cmdText(
              `Session mode "${currentPreset ?? 'default'}" is locked after the first message. Please open a new session to use "${targetPreset}".`,
              `会话首句发出后模式已锁定为 "${currentPreset ?? '默认'}"；请新开会话以使用 "${targetPreset}"。`,
            ),
          }
        },
      }),
    )
  })

  // Mount `/api/apsis/agents/snapshot` & `POST /api/apsis/agents/actions` HTTP bridge
  ctx.inject(['webServer'], child => {
    const dispatchClientAction = async (payload: AgentProfileClientActionRequest): Promise<unknown> => {
      switch (payload.action) {
        case 'list_profiles':
          return {
            activeAgentId: store.getActiveAgentId(),
            defaultAgentId: store.getDefaultAgentId(),
            profiles: store.listProfileSummaries(),
          }
        case 'get_profile': {
          const profile = store.requireProfile(payload.agentId)
          const persona = store.readPersonaPrompt(profile.agentId)
          return {
            profile: { ...profile, personaStatus: persona.status },
            ...(payload.includePersonaContent ? { personaContent: persona.content } : {}),
          }
        }
        case 'create_profile':
          return service.createProfile(payload.input)
        case 'update_profile':
          return service.updateProfile(payload.agentId, payload.patch)
        case 'delete_profile':
          return service.deleteProfile(payload.agentId)
        case 'set_active_agent':
          return { activeAgentId: service.setActiveAgentId(payload.agentId) }
        case 'write_managed_persona':
          return service.writeManagedPersona(payload.agentId, payload.content)
        case 'link_external_persona':
          return service.linkExternalPersona(payload.agentId, payload.filePath)
        case 'unlink_external_persona':
          return service.unlinkExternalPersona(
            payload.agentId,
            payload.copyCachedToManaged ?? true,
          )
        case 'refresh_external_persona': {
          const refreshed = store.readPersonaPrompt(payload.agentId)
          emitChange()
          return refreshed
        }
        case 'bind_session':
          return bindSessionToAgent(payload.sessionId, payload.agentId, {
            ...(payload.preservePreset === undefined
              ? {}
              : { preservePreset: payload.preservePreset }),
          })
        case 'select_session_mode':
          return selectSessionMode(payload.sessionId, payload.mode)
        case 'handoff_to_task':
          return handoffToTaskSession({
            fromSessionId: payload.fromSessionId,
            ...(payload.summary ? { summary: payload.summary } : {}),
            ...(payload.note ? { note: payload.note } : {}),
            ...(payload.cwd ? { cwd: payload.cwd } : {}),
          })
        case 'backup_custom_bundle':
          return service.createCustomBundleBackup(payload.bundleId, payload.note)
        case 'list_custom_bundle_backups':
          return service.listCustomBundleBackups()
        case 'rollback_custom_bundle':
          return service.rollbackCustomBundleBackup(payload.backupId)
        default: {
          const unknownAction = String((payload as { action?: unknown }).action)
          throw new AgentProfileError(
            `Unsupported agent profile action "${unknownAction}"`,
            'APSIS_AGENT_BAD_REQUEST',
            400,
          )
        }
      }
    }

    child.effect(() => {
      webBridge = mountAgentProfileWebRoutes(
        child.webServer,
        buildSnapshot,
        req => {
          const conn = (
            child as unknown as { get(k: 'connection'): HostConnectionGate | undefined }
          ).get('connection')
          if (!conn || typeof conn.requestRejection !== 'function') return 503
          return conn.requestRejection(req)
        },
        dispatchClientAction,
      )
      return () => {
        webBridge?.dispose()
        webBridge = undefined
      }
    })
  })
}

export default {
  name,
  Config,
  apply,
}
export {
  AGENT_PROFILE_ACTIONS_PATH,
  AGENT_PROFILE_SNAPSHOT_PATH,
  validateDefaultWorkspacePath,
  validateExternalPersonaFilePath,
}
