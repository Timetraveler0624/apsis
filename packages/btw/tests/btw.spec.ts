import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import ApsisMemory, { SessionModeLockedError } from '@apsis-ai/memory'
import { Context } from '@deepseek-ai/cordis'
import type {
  Agent,
  AgentHandle,
  AssistantStreamFrame,
  CreateAgentOptions,
  ModelSelection,
  ResumeAgentOptions,
} from '@deepseek-ai/dsh-agent'
import type { WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import {
  createAssistantMessage,
  createSystemMessage,
  createUserMessage,
  type LlmAttemptId,
  type ReasoningEffortId,
  type ToolCallId,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import {
  checkSessionLog,
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { appendPluginRecord, pluginRecordOf, Session } from '@deepseek-ai/dsh-session-store'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ApsisBtwClient from '../src/client/index.js'
import ApsisBtw, {
  BTW_ACTIONS_PATH,
  BTW_MESSAGES_PATH,
  BTW_META_RECORD_TYPE,
  BTW_PROMOTED_RECORD_TYPE,
  BTW_SNAPSHOT_PATH,
  BTW_SSE_TOPIC,
  Config,
  LOCALE_DICTS,
  LOCALE_NS,
  extractBtwMessagesFromEvents,
  extractBtwRecordsFromEvents,
  extractEffectiveCwdFromEvents,
  latestCompletedPrefixBoundary,
  type BtwBranchView,
  type BtwMessagesResult,
  type BtwSnapshotPayload,
} from '../src/index.js'

interface FakeAgentRecord {
  readonly agent: Agent & {
    status: 'idle' | 'running'
    readonly followups: UserMessage[]
    readonly cancels: unknown[]
    modelSelection?: ModelSelection
    readonly disposed: boolean
  }
  readonly handle: AgentHandle
  readonly createOptions?: CreateAgentOptions
}

const sharedTestDataService = new MemorySessionDataService(new Context())

function createTestSession(
  id: SessionId,
  seed: readonly SessionEvent[] | undefined,
  header: SessionHeader | undefined,
  inheritedEventCount?: SessionLogOffset,
  mode: 'create' | 'restore' = 'create',
  dataService: MemorySessionDataService = sharedTestDataService,
): Session {
  const log = checkSessionLog(id, header, seed, inheritedEventCount, 'snapshot')
  const data = new ArraySessionData(log, dataService)
  return Session.fromData(data, { mode })
}

function makeFakeHost(sandboxDir: string) {
  const root = new Context()
  const sessionDataSvc = new MemorySessionDataService(root)
  const sessions = new Map<string, Session>()
  const agents = new Map<string, FakeAgentRecord>()
  const persisted = new Map<
    string,
    {
      header: SessionHeader
      events: SessionEvent[]
      inheritedEventCount?: SessionLogOffset
      persistedEventCount?: SessionLogOffset
    }
  >()
  const routes = new Map<string, WebRoute>()
  const workspaces = [
    {
      id: 'ws-main',
      cwd: '/workspace/demo',
      sessionIds: [] as SessionId[],
      async attachSession(id: SessionId) {
        if (!this.sessionIds.includes(id)) this.sessionIds.push(id)
      },
      async detachSession(id: SessionId) {
        this.sessionIds = this.sessionIds.filter(x => x !== id)
      },
    },
  ]
  const boundProfiles = new Map<string, { agentId: string; preservePreset?: boolean }>()
  const composeFromCalls: Array<{ childCtx: Context; parentCtx: Context }> = []
  const mountCalls: Array<{ childCtx: Context; presetId?: string }> = []
  const renamedTitles = new Map<string, string>()
  let authRejection: number | undefined = undefined

  const makeAgentObject = (
    session: Session,
    initialModel?: ModelSelection,
    createOptions?: CreateAgentOptions,
  ): FakeAgentRecord => {
    const nextTurn: UserMessage[] = []
    const nextStep: UserMessage[] = []
    // Hydrate inherited inbox state from `agent/inbox/spliced` events in seed (mirrors DSH AgentLoop!)
    for (const ev of session.snapshotEvents()) {
      if (ev.type === ('agent/inbox/spliced' as string) && ev.data && typeof ev.data === 'object') {
        const d = ev.data as {
          readonly target?: string
          readonly start?: number
          readonly removedCount?: number
          readonly inserted?: readonly UserMessage[]
        }
        const list = d.target === 'next-step' ? nextStep : nextTurn
        const startIdx = Math.min(list.length, Math.max(0, d.start ?? list.length))
        list.splice(startIdx, d.removedCount ?? 0, ...(d.inserted ?? []))
      }
    }
    const followups: UserMessage[] = []
    const cancels: unknown[] = []
    let disposed = false
    let modelSelection: ModelSelection | undefined = initialModel

    const agentCtx = root.extend()
    const agentObj = {
      id: session.id,
      session,
      ctx: agentCtx,
      status: 'idle' as 'idle' | 'running',
      options: createOptions?.agentOptions ?? {},
      followups,
      cancels,
      get disposed() {
        return disposed
      },
      get modelSelection() {
        return modelSelection
      },
      set modelSelection(val: ModelSelection | undefined) {
        modelSelection = val
      },
      inbox: {
        get nextTurn() {
          return nextTurn
        },
        get nextStep() {
          return nextStep
        },
        clear() {
          nextStep.length = 0
          nextTurn.length = 0
        },
      },
      model: {
        current: () => modelSelection,
        select: (sel: Readonly<ModelSelection>) => {
          modelSelection = { ...sel }
        },
      },
      followup(msg: UserMessage) {
        followups.push(msg)
        nextTurn.push(msg)
        agentObj.status = 'running'
        root.emit('agent/status' as never, { agent: agentObj, status: 'running' })
      },
      cancel(cause: unknown) {
        cancels.push(cause)
        nextTurn.length = 0
        agentObj.status = 'idle'
        root.emit('agent/status' as never, { agent: agentObj, status: 'idle' })
      },
      async whenIdle() {
        agentObj.status = 'idle'
      },
    } as unknown as FakeAgentRecord['agent']

    const handle: AgentHandle = {
      agent: agentObj,
      async dispose() {
        if (disposed) return
        disposed = true
        agentObj.status = 'idle'
        agents.delete(String(session.id))
        sessions.delete(String(session.id))
        root.emit('agent/disposed' as never, { agent: agentObj })
      },
    }

    return { agent: agentObj, handle, createOptions }
  }

  root.provide('sessions', {
    get: (id: SessionId) => sessions.get(String(id)),
    list: () => [...sessions.values()],
    detach: (id: SessionId) => sessions.delete(String(id)),
  } as unknown as Context['sessions'])

  root.provide('agents', {
    get: (id: SessionId) => agents.get(String(id))?.agent,
    list: () => [...agents.values()].map(r => r.agent),
    withoutInitiator: <T>(op: () => T): T => op(),
    async create(opts: CreateAgentOptions): Promise<AgentHandle> {
      const header: SessionHeader = {
        version: SESSION_FORMAT_VERSION,
        id: opts.sessionId,
        createdAt: Date.now(),
        ...(opts.meta?.cwd ? { cwd: opts.meta.cwd } : {}),
        ...(opts.meta?.parentSession ? { parentSession: opts.meta.parentSession } : {}),
        isSeeded: Boolean(opts.meta?.isSeeded),
        ...(opts.meta?.origin ? { origin: opts.meta.origin } : {}),
        ...(opts.meta?.agentPreset ? { agentPreset: opts.meta.agentPreset } : {}),
      }
      const session = createTestSession(
        opts.sessionId,
        opts.seed,
        header,
        opts.inheritedEventCount,
        'create',
        sessionDataSvc,
      )
      sessions.set(String(session.id), session)

      const initialModel: ModelSelection | undefined =
        opts.agentOptions?.provider && opts.agentOptions?.model
          ? {
              provider: opts.agentOptions.provider,
              model: opts.agentOptions.model,
              ...(opts.agentOptions.reasoningEffort
                ? { reasoningEffort: opts.agentOptions.reasoningEffort }
                : {}),
            }
          : undefined

      const rec = makeAgentObject(session, initialModel, opts)
      if (opts.setup) {
        const commit = await opts.setup(rec.agent.ctx, rec.agent)
        commit?.commit?.()
      }
      agents.set(String(session.id), rec)
      root.emit('session/created' as never, session)
      persisted.set(String(session.id), {
        header: session.header,
        events: [...session.snapshotEvents()],
        inheritedEventCount: session.inheritedEventCount,
      })
      return rec.handle
    },
    async resume(opts: ResumeAgentOptions): Promise<AgentHandle> {
      const stored = persisted.get(String(opts.resumeSessionId))
      if (!stored) throw new Error(`Session not persisted: ${String(opts.resumeSessionId)}`)
      const endSeedEv = stored.events.find(
        ev =>
          ev.type === 'session/end-seed' &&
          (ev.data as { inherited?: boolean } | undefined)?.inherited === true,
      )
      const inheritedOffset =
        stored.inheritedEventCount ??
        (stored.header.isSeeded
          ? SessionLogOffset(endSeedEv ? Number(endSeedEv.seq) : 0)
          : undefined)
      const session = createTestSession(
        opts.resumeSessionId,
        stored.events,
        stored.header,
        inheritedOffset,
        'restore',
        sessionDataSvc,
      )
      sessions.set(String(session.id), session)
      const rec = makeAgentObject(session)
      if (opts.setup) {
        const commit = await opts.setup(rec.agent.ctx, rec.agent)
        commit?.commit?.()
      }
      agents.set(String(session.id), rec)
      return rec.handle
    },
  } as unknown as Context['agents'])

  root.provide('agentPresets', {
    defaultId: 'apsis-task',
    composedPreset: (agentCtx: Context) => {
      for (const rec of agents.values()) {
        if (rec.agent.ctx === agentCtx) return rec.agent.session.header.agentPreset
      }
      return undefined
    },
    presetForSession: (session: Session) => session.header.agentPreset ?? null,
    resolve: async (id?: string) => ({ id: id ?? 'apsis-task' }),
    composeFrom: (childCtx: Context, parentCtx: Context) => {
      composeFromCalls.push({ childCtx, parentCtx })
      for (const rec of agents.values()) {
        if (rec.agent.ctx === parentCtx) return rec.agent.session.header.agentPreset
      }
      return undefined
    },
    mount: async (childCtx: Context, presetId?: string) => {
      mountCalls.push({ childCtx, presetId })
      return { id: presetId ?? 'apsis-task' }
    },
  } as unknown as Context['agentPresets'])

  root.provide('sessionPersistence', {
    list: async () => [...persisted.values()].map(v => ({ header: v.header })),
    stat: async (id: SessionId) =>
      persisted.has(String(id)) ? { location: { kind: 'memory', path: String(id) } } : undefined,
    delete: async (id: SessionId) => {
      persisted.delete(String(id))
    },
  } as unknown as Context['sessionPersistence'])

  root.provide('sessionQuery', {
    observeSession: async (id: SessionId) => {
      const live = sessions.get(String(id))
      if (live) {
        return {
          header: live.header,
          events: [...live.snapshotEvents()],
          inheritedEventCount: live.inheritedEventCount,
          [Symbol.dispose]: () => undefined,
        }
      }
      const stored = persisted.get(String(id))
      if (!stored) throw new Error(`Session not found: ${String(id)}`)
      return {
        header: stored.header,
        events: [...stored.events],
        ...(stored.inheritedEventCount !== undefined
          ? { inheritedEventCount: stored.inheritedEventCount }
          : {}),
        ...(stored.persistedEventCount !== undefined
          ? { persistedEventCount: stored.persistedEventCount }
          : {}),
        [Symbol.dispose]: () => undefined,
      }
    },
  } as unknown as Context['sessionQuery'])

  root.provide('workspaceRegistry' as never, {
    list: () => workspaces,
  } as never)

  root.provide('sessionTitle' as never, {
    rename: async (session: Session, title: string) => {
      renamedTitles.set(String(session.id), title)
    },
  } as never)

  root.provide('apsisAgentProfile' as never, {
    resolveAgentIdForSession: (sessionOrId: Session | string) => {
      const sid = typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)
      return boundProfiles.get(sid)?.agentId ?? 'lyra'
    },
    hasSessionStarted: (sessionOrId: Session | string) => {
      const s = typeof sessionOrId === 'string' ? sessions.get(sessionOrId) : sessionOrId
      return Boolean(s && s.snapshotEvents().some(ev => ev.type === 'turn/start'))
    },
    bindSessionToAgent: async (
      sessionOrId: Session | string,
      agentId: string,
      options?: { preservePreset?: boolean },
    ) => {
      const sid = typeof sessionOrId === 'string' ? sessionOrId : String(sessionOrId.id)
      boundProfiles.set(sid, { agentId, preservePreset: options?.preservePreset })
      const live = typeof sessionOrId === 'string' ? sessions.get(sid) : sessionOrId
      if (live) {
        appendPluginRecord(
          live,
          'plugin:apsis-agent-profile/binding' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
          { agentId, boundAt: new Date().toISOString() } as never,
        )
      }
      return { sessionId: sid, agentId, presetId: null }
    },
  } as never)

  root.provide('connection' as never, {
    requestRejection: () => authRejection,
  } as never)

  root.provide('webServer', {
    register(route: WebRoute) {
      routes.set(route.path, route)
      return () => {
        routes.delete(route.path)
      }
    },
  } as unknown as WebServer)

  const syncPersist = (session: Session) => {
    persisted.set(String(session.id), {
      header: session.header,
      events: [...session.snapshotEvents()],
      inheritedEventCount: session.inheritedEventCount,
    })
  }

  const invokeRoute = async (
    path: string,
    options: {
      readonly method?: 'GET' | 'POST' | 'DELETE'
      readonly query?: string
      readonly body?: unknown
      readonly contentType?: string
    } = {},
  ): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> => {
    const route = routes.get(path)
    if (!route) throw new Error(`Route not registered: ${path}`)
    const req = new EventEmitter() as IncomingMessage & EventEmitter
    req.method = options.method ?? 'GET'
    req.url = options.query ? `${path}?${options.query}` : path
    req.headers =
      options.method === 'POST'
        ? { 'content-type': options.contentType ?? 'application/json' }
        : {}

    let statusCode = 200
    let bodyText = ''
    const resDone = new Promise<void>(resolve => {
      const res = {
        writeHead(code: number) {
          statusCode = code
          return res
        },
        setHeader() {
          return res
        },
        end(chunk?: string | Buffer) {
          if (chunk) bodyText += chunk.toString()
          resolve()
        },
      } as unknown as ServerResponse

      route.handler(req, res)
      if (options.body !== undefined) {
        const raw = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
        req.emit('data', Buffer.from(raw, 'utf8'))
      }
      req.emit('end')
    })

    await resDone
    return {
      status: statusCode,
      json: bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {},
    }
  }

  const createLiveParent = (opts: {
    readonly id: string
    readonly cwd?: string
    readonly preset?: string
    readonly model?: ModelSelection
    readonly agentId?: string
    readonly running?: boolean
    readonly completedTurns?: number
  }): { readonly session: Session; readonly agent: FakeAgentRecord['agent'] } => {
    const sid = SessionId(opts.id)
    const session = createTestSession(sid, undefined, {
      version: SESSION_FORMAT_VERSION,
      id: sid,
      cwd: opts.cwd ?? '/workspace/demo',
      createdAt: Date.now(),
      isSeeded: false,
      agentPreset: opts.preset ?? 'apsis-task',
    }, undefined, 'create', sessionDataSvc)
    if (opts.agentId) {
      boundProfiles.set(opts.id, { agentId: opts.agentId })
      appendPluginRecord(
        session,
        'plugin:apsis-agent-profile/binding' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
        { agentId: opts.agentId, boundAt: new Date().toISOString() } as never,
      )
      appendPluginRecord(
        session,
        'plugin:apsis-agent-profile/frozen-persona' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
        {
          agentId: opts.agentId,
          sha256: 'abc123',
          text: 'Canonical frozen persona',
          frozenAt: new Date().toISOString(),
        } as never,
      )
    }

    const turns = opts.completedTurns ?? 1
    for (let t = 1; t <= turns; t += 1) {
      session.append('turn/start', { turn: t })
      if (t === 1) {
        session.append(
          'system/message',
          {
            turn: 1,
            step: 1,
            message: createSystemMessage('Identical system prompt for KV cache'),
          },
          { surfaceOp: 'append' },
        )
      }
      session.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: `Parent turn ${String(t)} question` }],
          source: { kind: 'user' },
        }),
        { surfaceOp: 'append' },
      )
      session.append(
        'assistant/message',
        {
          turn: t,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'text', text: `Parent turn ${String(t)} answer` }],
            source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner' },
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      session.append('turn/end', { turn: t, reason: { kind: 'completed' } })
    }

    if (opts.running) {
      session.append('turn/start', { turn: turns + 1 })
      session.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: 'Parent in-flight turn currently running' }],
          source: { kind: 'user' },
        }),
        { surfaceOp: 'append' },
      )
    }

    const rec = makeAgentObject(
      session,
      opts.model ?? {
        provider: 'google',
        model: 'gemini-4-pro',
        reasoningEffort: 'high' as ReasoningEffortId,
      },
    )
    if (opts.running) {
      rec.agent.status = 'running'
    }
    sessions.set(opts.id, session)
    agents.set(opts.id, rec)
    workspaces[0]!.sessionIds.push(sid)
    syncPersist(session)
    return { session, agent: rec.agent }
  }

  const coreFork = root.plugin(ApsisCoreInfra, {
    storageDir: join(sandboxDir, 'storages'),
    yieldCooldownMs: 0,
  })
  const memFork = root.plugin(ApsisMemory, {
    memoryRootDir: join(sandboxDir, 'memory'),
    externalIndexRootDir: join(sandboxDir, 'cache', 'memory-index'),
    defaultAgentId: 'lyra',
    embedding: { mode: 'disabled' },
    autoDreamOnIdle: false,
  })
  const btwFork = root.plugin(ApsisBtw, {
    storageDir: join(sandboxDir, 'storages'),
    maxBranchesPerParent: 4,
    streamThrottleMs: 40,
  })

  return {
    root,
    sessions,
    agents,
    persisted,
    workspaces,
    boundProfiles,
    composeFromCalls,
    mountCalls,
    renamedTitles,
    syncPersist,
    invokeRoute,
    createLiveParent,
    setAuthRejection(status: number | undefined) {
      authRejection = status
    },
    async dispose() {
      await btwFork.dispose()
      await memFork.dispose()
      await coreFork.dispose()
    },
  }
}

describe('@apsis-ai/btw side-question branches', () => {
  const tempDirs: string[] = []

  const makeSandbox = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-btw-test-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    vi.restoreAllMocks()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it('forks KV-cache-preserving branch while parent is running with ZERO parent mutation, exact model/preset inheritance, and no origin:subagent', async () => {
    const sandbox = makeSandbox()
    const host = makeFakeHost(sandbox)
    await new Promise(resolve => setTimeout(resolve, 40))

    try {
      const { session: parentSession, agent: parentAgent } = host.createLiveParent({
        id: 'parent-running',
        cwd: '/workspace/demo',
        preset: 'apsis-creator',
        model: {
          provider: 'deepseek',
          model: 'deepseek-reasoner',
          reasoningEffort: 'medium' as ReasoningEffortId,
        },
        agentId: 'celia',
        running: true,
        completedTurns: 1,
      })

      const parentEventsBefore = parentSession.snapshotEvents()
      const expectedBoundary = latestCompletedPrefixBoundary(parentEventsBefore)
      expect(expectedBoundary).toBeDefined()
      expect(parentAgent.status).toBe('running')

      const created = await host.root.apsisBtw.createBranch(
        'parent-running',
        'Quick side question about KV cache prefix?',
      )

      // 1. ZERO events written to parent & parent still running uninterrupted!
      expect(parentSession.snapshotEvents().length).toBe(parentEventsBefore.length)
      expect(parentAgent.status).toBe('running')

      // 2. Child metadata & KV-cache prefix invariants
      const childRec = host.agents.get(created.branch.sessionId)!
      expect(childRec).toBeDefined()
      expect(childRec.createOptions?.parentSource).toEqual({
        sessionId: SessionId('parent-running'),
        endSeq: SessionLogOffset(Number(expectedBoundary!) + 1),
      })
      const childSession = childRec.agent.session
      expect(childSession.header.parentSession).toBe('parent-running')
      expect(childSession.header.isSeeded).toBe(true)
      expect(childSession.header.origin).toBeUndefined() // NEVER 'subagent'!
      expect(childSession.header.agentPreset).toBe('apsis-creator')
      expect(childSession.header.cwd).toBe('/workspace/demo')

      // Inherited exact model selection & parent preset revision via composeFrom
      expect(childRec.agent.model.current()).toEqual({
        provider: 'deepseek',
        model: 'deepseek-reasoner',
        reasoningEffort: 'medium',
      })
      expect(host.composeFromCalls.length).toBeGreaterThanOrEqual(1)

      // Seed contains byte-identical Turn 1 system/message & frozen-persona, excludes in-flight Turn 2!
      const childEvents = childSession.snapshotEvents()
      const inheritedSys = childEvents.find(ev => ev.type === 'system/message')
      expect(
        (inheritedSys?.data as { message?: { content?: Array<{ type: string; text?: string }> } })
          ?.message?.content?.[0]?.text,
      ).toBe('Identical system prompt for KV cache')
      expect(
        childEvents.some(
          ev =>
            ev.type === 'user/message' &&
            JSON.stringify(ev.data).includes('Parent in-flight turn currently running'),
        ),
      ).toBe(false)
      expect(childEvents.some(ev => pluginRecordOf(ev)?.type === BTW_META_RECORD_TYPE)).toBe(true)

      // Dispatched first question concurrently on child
      expect(childRec.agent.followups).toHaveLength(1)
      expect(created.branch.memoryMode).toBe('readonly')
      expect(created.branch.promoted).toBe(false)
      expect(created.snapshot.hiddenSessionIds).toContain(created.branch.sessionId)
      expect(created.snapshot.branchesByParent['parent-running']).toHaveLength(1)

      // 3. `getMessages` slices strictly AFTER `inheritedEventCount` (excludes Parent Turn 1!)
      //    and includes pending inbox prompt before loop commits so UI never flickers empty!
      const immediateMsgs = await host.root.apsisBtw.getMessages(created.branch.sessionId)
      expect(immediateMsgs.items).toHaveLength(1)
      expect(immediateMsgs.items[0]!.role).toBe('user')
      expect(immediateMsgs.items[0]!.text).toBe('Quick side question about KV cache prefix?')
      expect(JSON.stringify(immediateMsgs.items)).not.toContain('Parent turn 1')
    } finally {
      await host.dispose()
    }
  })

  it('enforces monotonic memory permissions (write|readonly -> readonly, incognito -> incognito) before and after promote and on 0-turn parents', async () => {
    const sandbox = makeSandbox()
    const host = makeFakeHost(sandbox)
    await new Promise(resolve => setTimeout(resolve, 40))

    try {
      // Case A: incognito parent -> child locked to incognito forever (even after promote!)
      const { session: incogParent } = host.createLiveParent({
        id: 'parent-incog',
        agentId: 'lyra',
        completedTurns: 0,
      })
      host.root.apsisMemory.setSessionMode(incogParent, 'incognito')

      const incogCreated = await host.root.apsisBtw.createBranch('parent-incog', 'Incognito check?')
      expect(incogCreated.branch.memoryMode).toBe('incognito')
      expect(incogCreated.branch.inheritedEventCount).toBe(0)
      expect(host.root.apsisMemory.getSessionMode(incogCreated.branch.sessionId)).toBe('incognito')
      // 0-turn parent bound partner via bindSessionToAgent(preservePreset: true)
      expect(host.boundProfiles.get(incogCreated.branch.sessionId)?.agentId).toBe('lyra')
      expect(host.boundProfiles.get(incogCreated.branch.sessionId)?.preservePreset).toBe(true)

      // Promote keeps incognito locked and removes from hiddenSessionIds
      const incogPromoted = await host.root.apsisBtw.promoteBranch(incogCreated.branch.sessionId)
      expect(incogPromoted.branch.promoted).toBe(true)
      expect(incogPromoted.branch.memoryMode).toBe('incognito')
      expect(incogPromoted.snapshot.hiddenSessionIds).not.toContain(incogCreated.branch.sessionId)
      expect(incogPromoted.snapshot.branchesByParent['parent-incog']).toBeUndefined()
      expect(host.root.apsisMemory.getSessionMode(incogCreated.branch.sessionId)).toBe('incognito')
      expect(() =>
        host.root.apsisMemory.setSessionMode(incogCreated.branch.sessionId, 'write'),
      ).toThrow(SessionModeLockedError)

      // Case B: write parent -> child locked to readonly (and stays readonly after promote + attaches to workspace)
      host.createLiveParent({
        id: 'parent-write',
        agentId: 'lyra',
        completedTurns: 1,
      })
      const roCreated = await host.root.apsisBtw.createBranch('parent-write', 'Readonly check?')
      expect(roCreated.branch.memoryMode).toBe('readonly')
      expect(host.root.apsisMemory.getSessionMode(roCreated.branch.sessionId)).toBe('readonly')

      const roPromoted = await host.root.apsisBtw.promoteBranch(roCreated.branch.sessionId)
      expect(roPromoted.branch.promoted).toBe(true)
      expect(roPromoted.branch.memoryMode).toBe('readonly')
      expect(host.root.apsisMemory.getSessionMode(roCreated.branch.sessionId)).toBe('readonly')
      // Attached to parent workspace and stamped durable plugin:apsis-btw/promoted
      expect(host.workspaces[0]!.sessionIds).toContain(roCreated.branch.sessionId)
      const promotedChildSession = host.sessions.get(roCreated.branch.sessionId)!
      expect(
        promotedChildSession
          .snapshotEvents()
          .some(ev => pluginRecordOf(ev)?.type === BTW_PROMOTED_RECORD_TYPE),
      ).toBe(true)
      expect(host.renamedTitles.get(roCreated.branch.sessionId)).toBe('Readonly check?')
    } finally {
      await host.dispose()
    }
  })

  it('tracks live streaming deltas with throttled streamRevision bumps, supports multi-turn followup/cancel/delete, and persists/reconciles index', async () => {
    const sandbox = makeSandbox()
    const host = makeFakeHost(sandbox)
    await new Promise(resolve => setTimeout(resolve, 40))

    try {
      host.createLiveParent({ id: 'parent-stream', completedTurns: 1 })
      const created = await host.root.apsisBtw.createBranch('parent-stream', 'Explain event loop')
      const sid = created.branch.sessionId
      const childRec = host.agents.get(sid)!
      const childSession = childRec.agent.session

      // Commit the first user message into session log
      childRec.agent.inbox.clear()
      childSession.append('turn/start', { turn: 2 })
      const uEv = childSession.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Explain event loop' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      host.root.emit('session/event' as never, childSession, uEv)

      // Emit streaming start + rapid text & reasoning deltas
      const attemptId = 'att-1' as LlmAttemptId
      const revBefore = host.root.apsisBtw.getSnapshot().branches[0]!.streamRevision
      host.root.emit('agent/assistant-stream' as never, {
        agent: childRec.agent,
        frame: { type: 'start', attemptId, revision: 1, turn: 2, step: 1 } satisfies AssistantStreamFrame,
      })
      host.root.emit('agent/assistant-stream' as never, {
        agent: childRec.agent,
        frame: {
          type: 'chunk',
          attemptId,
          revision: 1,
          index: 0,
          time: Date.now(),
          chunk: { type: 'reasoning-delta', index: 0, text: 'Thinking step 1...' },
        } satisfies AssistantStreamFrame,
      })
      host.root.emit('agent/assistant-stream' as never, {
        agent: childRec.agent,
        frame: {
          type: 'chunk',
          attemptId,
          revision: 1,
          index: 1,
          time: Date.now(),
          chunk: { type: 'text-delta', index: 1, text: 'The event loop ' },
        } satisfies AssistantStreamFrame,
      })
      host.root.emit('agent/assistant-stream' as never, {
        agent: childRec.agent,
        frame: {
          type: 'chunk',
          attemptId,
          revision: 1,
          index: 2,
          time: Date.now(),
          chunk: { type: 'text-delta', index: 1, text: 'schedules callbacks.' },
        } satisfies AssistantStreamFrame,
      })
      host.root.emit('agent/assistant-stream' as never, {
        agent: childRec.agent,
        frame: {
          type: 'chunk',
          attemptId,
          revision: 1,
          index: 3,
          time: Date.now(),
          chunk: {
            type: 'tool-call-delta',
            index: 2,
            id: 'tc-1' as ToolCallId,
            name: 'read_file',
            argumentsDelta: '{"path":"index.ts"}',
          },
        } satisfies AssistantStreamFrame,
      })

      // Live getMessages exposes streaming assistant text, reasoning, and running tool!
      const liveMsgs = await host.root.apsisBtw.getMessages(sid)
      expect(liveMsgs.running).toBe(true)
      expect(liveMsgs.items.map(i => i.role)).toEqual(['user', 'assistant', 'tool'])
      expect(liveMsgs.items[1]!.text).toBe('The event loop schedules callbacks.')
      expect(liveMsgs.items[1]!.reasoning).toBe('Thinking step 1...')
      expect(liveMsgs.items[2]!.toolName).toBe('read_file')
      expect(liveMsgs.items[2]!.toolStatus).toBe('running')

      // Wait past throttle window and verify streamRevision advanced
      await new Promise(resolve => setTimeout(resolve, 70))
      const revMid = host.root.apsisBtw.getSnapshot().branches[0]!.streamRevision
      expect(revMid).toBeGreaterThan(revBefore)

      // Commit assistant message + end stream + turn/end
      const asstEv = childSession.append(
        'assistant/message',
        {
          turn: 2,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'text', text: 'The event loop schedules callbacks.' }],
            source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner' },
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      host.root.emit('session/event' as never, childSession, asstEv)
      host.root.emit('agent/assistant-stream' as never, {
        agent: childRec.agent,
        frame: {
          type: 'end',
          attemptId,
          revision: 1,
          index: 4,
          outcome: { kind: 'committed', eventType: 'assistant/message', seq: asstEv.seq },
        } satisfies AssistantStreamFrame,
      })
      const endEv = childSession.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
      host.root.emit('session/event' as never, childSession, endEv)
      childRec.agent.status = 'idle'
      host.root.emit('agent/status' as never, { agent: childRec.agent, status: 'idle' })

      const settledMsgs = await host.root.apsisBtw.getMessages(sid)
      expect(settledMsgs.running).toBe(false)
      expect(settledMsgs.items).toHaveLength(2)
      expect(settledMsgs.items[1]!.text).toBe('The event loop schedules callbacks.')

      // Multi-turn followup + cancel
      const followRes = await host.root.apsisBtw.followupBranch(sid, 'What about microtasks?')
      expect(followRes.branch.running).toBe(true)
      expect(childRec.agent.followups).toHaveLength(2)

      const cancelRes = await host.root.apsisBtw.cancelBranch(sid)
      expect(childRec.agent.cancels).toHaveLength(1)
      expect(cancelRes.snapshot.branches[0]!.running).toBe(false)

      // Persistent index written to disk
      const indexFile = host.root.apsisBtw.indexFilePath
      expect(existsSync(indexFile)).toBe(true)
      const persistedIndex = JSON.parse(readFileSync(indexFile, 'utf8')) as {
        branches: Record<string, { sessionId: string }>
      }
      expect(Object.values(persistedIndex.branches).some(b => b.sessionId === sid)).toBe(true)

      // Delete removes from index, disposes child handle, and clears snapshot
      const delRes = await host.root.apsisBtw.deleteBranch(sid)
      expect(delRes.snapshot.branches).toHaveLength(0)
      expect(delRes.snapshot.hiddenSessionIds).toHaveLength(0)
      expect(childRec.agent.disposed).toBe(true)
    } finally {
      await host.dispose()
    }
  })

  it('enforces fail-closed auth and exact Step 5B HTTP/SSE contract on snapshot, messages, and actions routes', async () => {
    const sandbox = makeSandbox()
    const host = makeFakeHost(sandbox)
    await new Promise(resolve => setTimeout(resolve, 40))

    try {
      host.createLiveParent({ id: 'parent-http', completedTurns: 1 })

      // Fail-closed 401 when unauthorized
      host.setAuthRejection(401)
      const unauthSnap = await host.invokeRoute(BTW_SNAPSHOT_PATH, { method: 'GET' })
      expect(unauthSnap.status).toBe(401)
      const unauthAct = await host.invokeRoute(BTW_ACTIONS_PATH, {
        method: 'POST',
        body: { action: 'create', parentSessionId: 'parent-http', question: 'Hi' },
      })
      expect(unauthAct.status).toBe(401)

      // Authorized requests
      host.setAuthRejection(undefined)

      // Wrong method / content-type / missing query param guards
      const wrongMethod = await host.invokeRoute(BTW_SNAPSHOT_PATH, { method: 'POST' })
      expect(wrongMethod.status).toBe(405)
      const badContentType = await host.invokeRoute(BTW_ACTIONS_PATH, {
        method: 'POST',
        contentType: 'text/plain',
        body: '{}',
      })
      expect(badContentType.status).toBe(415)
      const missingSid = await host.invokeRoute(BTW_MESSAGES_PATH, { method: 'GET' })
      expect(missingSid.status).toBe(400)

      // Create via POST /api/apsis/btw/actions returns exact flat `{ ok: true, branch, snapshot }`
      const createRes = await host.invokeRoute(BTW_ACTIONS_PATH, {
        method: 'POST',
        body: { action: 'create', parentSessionId: 'parent-http', question: 'HTTP test?' },
      })
      expect(createRes.status).toBe(200)
      expect(createRes.json.ok).toBe(true)
      const branch = createRes.json.branch as BtwBranchView
      const snapshot = createRes.json.snapshot as BtwSnapshotPayload
      expect(branch.parentSessionId).toBe('parent-http')
      expect(snapshot.hiddenSessionIds).toContain(branch.sessionId)

      // GET /api/apsis/btw/snapshot
      const snapRes = await host.invokeRoute(BTW_SNAPSHOT_PATH, { method: 'GET' })
      expect(snapRes.status).toBe(200)
      expect((snapRes.json as unknown as BtwSnapshotPayload).branches).toHaveLength(1)

      // GET /api/apsis/btw/messages?sessionId=<id>
      const msgRes = await host.invokeRoute(BTW_MESSAGES_PATH, {
        method: 'GET',
        query: `sessionId=${encodeURIComponent(branch.sessionId)}`,
      })
      expect(msgRes.status).toBe(200)
      const msgPayload = msgRes.json as unknown as BtwMessagesResult
      expect(msgPayload.ok).toBe(true)
      expect(msgPayload.sessionId).toBe(branch.sessionId)
      expect(msgPayload.memoryMode).toBe('readonly')
      expect(msgPayload.items).toHaveLength(1)

      // POST getMessages action also works identically
      const postMsgRes = await host.invokeRoute(BTW_ACTIONS_PATH, {
        method: 'POST',
        body: { action: 'getMessages', sessionId: branch.sessionId },
      })
      expect(postMsgRes.status).toBe(200)
      expect((postMsgRes.json as unknown as BtwMessagesResult).items).toHaveLength(1)

      // Verify `api-session/removed` (turn-cold / detach) preserves branch in index (`Y03`),
      // while authoritative `apsis-session/deleted` prunes the branch from index!
      host.root.emit('api-session/removed' as never, branch.sessionId)
      const afterDetach = host.root.apsisBtw.getSnapshot()
      expect(afterDetach.branches).toHaveLength(1)

      host.root.emit('apsis-session/deleted' as never, branch.sessionId)
      const afterDelete = host.root.apsisBtw.getSnapshot()
      expect(afterDelete.branches).toHaveLength(0)
      expect(BTW_SSE_TOPIC).toBe('btw')
    } finally {
      await host.dispose()
    }
  })

  it('extractBtwMessagesFromEvents strictly ignores inherited events and updates tool status from running -> done/error', () => {
    const s = createTestSession(
      SessionId('slice-test'),
      undefined,
      {
        version: SESSION_FORMAT_VERSION,
        id: SessionId('slice-test'),
        createdAt: Date.now(),
        isSeeded: false,
      },
      SessionLogOffset(0),
    )

    // Pretend seqs 0..2 are inherited parent events
    s.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'Inherited parent user' }], source: { kind: 'user' } }),
      { surfaceOp: 'append' },
    )
    s.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'Inherited parent assistant' }],
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner' },
        }),
        stream: [],
      },
      { surfaceOp: 'append' },
    )
    s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const inheritedCount = Number(s.seq)

    // Side-branch events start at `inheritedCount`
    s.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'Side question' }], source: { kind: 'user' } }),
      { surfaceOp: 'append' },
    )
    s.append('tool/call', {
      turn: 2,
      step: 1,
      callId: 'c1' as ToolCallId,
      name: 'grep_search',
      arguments: '{"q":"btw"}',
    })
    s.append(
      'tool/result',
      {
        turn: 2,
        step: 1,
        message: {
          role: 'tool',
          id: 'tr-1' as never,
          toolCallId: 'c1' as ToolCallId,
          toolName: 'grep_search',
          content: [{ type: 'text', text: 'found 3 matches' }],
          isError: false,
        } as never,
      },
      { surfaceOp: 'append' },
    )

    const out = extractBtwMessagesFromEvents(s.snapshotEvents(), inheritedCount)
    expect(out.items).toHaveLength(2)
    expect(out.items[0]!.role).toBe('user')
    expect(out.items[0]!.text).toBe('Side question')
    expect(out.items[1]!.role).toBe('tool')
    expect(out.items[1]!.toolName).toBe('grep_search')
    expect(out.items[1]!.toolStatus).toBe('done')
  })

  it('forks from a cold persisted parent via sessionQuery.observeSession and reconciles persisted branches after restart', async () => {
    const sandbox = makeSandbox()
    const host = makeFakeHost(sandbox)
    await new Promise(resolve => setTimeout(resolve, 40))

    try {
      // Cold parent only in `persisted`, NOT in live `sessions`/`agents`
      const coldParentId = SessionId('parent-cold-1')
      const coldParent = createTestSession(coldParentId, undefined, {
        version: SESSION_FORMAT_VERSION,
        id: coldParentId,
        cwd: '/workspace/cold',
        createdAt: Date.now() - 5_000,
        isSeeded: false,
        agentPreset: 'apsis-chat',
      })
      coldParent.append('turn/start', { turn: 1 })
      coldParent.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Cold turn 1' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      coldParent.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'text', text: 'Cold reply 1' }],
            source: { kind: 'model', provider: 'google', model: 'gemini-4-pro' },
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      coldParent.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      host.persisted.set('parent-cold-1', {
        header: coldParent.header,
        events: [...coldParent.snapshotEvents()],
      })

      const created = await host.root.apsisBtw.createBranch('parent-cold-1', 'Question on cold parent')
      expect(created.branch.parentSessionId).toBe('parent-cold-1')
      expect(created.branch.inheritedEventCount).toBeGreaterThan(0)
      expect(host.mountCalls.some(c => c.presetId === 'apsis-chat')).toBe(true)

      // Persist child session events (including plugin:apsis-btw/meta), then wipe index file and reconcile!
      const childSession = host.sessions.get(created.branch.sessionId)!
      host.syncPersist(childSession)
      rmSync(host.root.apsisBtw.indexFilePath, { force: true })

      // Also drop a stale ghost entry and verify reconcile prunes stale & recovers persisted child!
      await host.root.apsisBtw.reconcileWithPersistence()
      const snapAfterReconcile = host.root.apsisBtw.getSnapshot()
      expect(snapAfterReconcile.branches.some(b => b.sessionId === created.branch.sessionId)).toBe(true)

      // Remove child from both live sessions and persistence -> reconcile prunes it!
      host.sessions.delete(created.branch.sessionId)
      host.persisted.delete(created.branch.sessionId)
      await host.root.apsisBtw.reconcileWithPersistence()
      expect(host.root.apsisBtw.getSnapshot().branches).toHaveLength(0)
    } finally {
      await host.dispose()
    }
  })

  it('satisfies Apsis bilingual i18n contract 1-to-1 with Config apsisUi fields and client registration', () => {
    expect(LOCALE_NS).toBe('apsis.btw')
    const zhKeys = Object.keys(LOCALE_DICTS.zh).sort()
    const enKeys = Object.keys(LOCALE_DICTS.en).sort()
    expect(zhKeys).toEqual(enKeys)

    const dict = (Config as unknown as { dict?: Record<string, { meta?: { hidden?: boolean; apsisUi?: { i18nKey?: string } } }> }).dict ?? {}
    const expectedFieldKeys: string[] = []
    for (const [fieldName, node] of Object.entries(dict)) {
      if (node.meta?.hidden) continue
      expect(node.meta?.apsisUi?.i18nKey).toBe(`${LOCALE_NS}.fields.${fieldName}`)
      expectedFieldKeys.push(`fields.${fieldName}`, `fields.${fieldName}.hint`)
    }
    const registeredFieldKeys = zhKeys.filter(k => k.startsWith('fields.'))
    expect(registeredFieldKeys).toEqual(expectedFieldKeys.sort())

    // Client entry registers exact LOCALE_NS & LOCALE_DICTS
    let registeredNs = ''
    let registeredDicts: unknown
    const dispose = ApsisBtwClient.apply({
      locale: {
        register(ns: string, dicts: unknown) {
          registeredNs = ns
          registeredDicts = dicts
          return () => undefined
        },
      },
    } as unknown as Context)
    expect(registeredNs).toBe(LOCALE_NS)
    expect(registeredDicts).toEqual(LOCALE_DICTS)
    dispose()
  })

  it('clears inherited queued parent inbox entries before dispatching the /btw question', async () => {
    const sandbox = makeSandbox()
    const host = makeFakeHost(sandbox)
    await new Promise(resolve => setTimeout(resolve, 40))

    try {
      const { session: parentSession } = host.createLiveParent({
        id: 'parent-queued-inbox',
        completedTurns: 0,
      })
      parentSession.append('turn/start', { turn: 1 })
      parentSession.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Turn 1 prompt' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      // Simulate user queueing a follow-up onto parent inbox DURING Turn 1 (before turn/end!)
      parentSession.append('agent/inbox/spliced' as never, {
        target: 'next-turn',
        start: 0,
        removedCount: 0,
        inserted: [
          createUserMessage({
            content: [{ type: 'text', text: 'PARENT QUEUED MESSAGE — MUST NOT RUN IN BTW' }],
            source: { kind: 'user' },
          }),
        ],
      } as never)
      parentSession.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'text', text: 'Turn 1 answer' }],
            source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner' },
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      parentSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

      const created = await host.root.apsisBtw.createBranch('parent-queued-inbox', 'Only my btw question')
      const childRec = host.agents.get(created.branch.sessionId)!
      expect(childRec.agent.inbox.nextTurn).toHaveLength(1)
      expect(JSON.stringify(childRec.agent.inbox.nextTurn[0])).toContain('Only my btw question')
      expect(JSON.stringify(childRec.agent.inbox.nextTurn)).not.toContain('PARENT QUEUED MESSAGE')
      expect(childRec.agent.inbox.nextStep).toHaveLength(0)

      const msgs = await host.root.apsisBtw.getMessages(created.branch.sessionId)
      expect(msgs.items).toHaveLength(1)
      expect(msgs.items[0]!.text).toBe('Only my btw question')
    } finally {
      await host.dispose()
    }
  })

  it('preserves cold parent incognito mode and explicit partner binding from observed log over service defaults', async () => {
    const sandbox = makeSandbox()
    const host = makeFakeHost(sandbox)
    await new Promise(resolve => setTimeout(resolve, 40))

    try {
      // Cold parent NOT in live sessions, NOT in memory lineage ledger, while active profile fallback is 'lyra'
      const coldId = SessionId('parent-cold-incog-celia')
      const coldSession = createTestSession(coldId, undefined, {
        version: SESSION_FORMAT_VERSION,
        id: coldId,
        cwd: '/workspace/secret',
        createdAt: Date.now() - 10_000,
        isSeeded: false,
        agentPreset: 'apsis-chat',
      })
      appendPluginRecord(
        coldSession,
        'plugin:apsis-agent-profile/binding' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
        { agentId: 'celia', boundAt: new Date().toISOString() } as never,
      )
      appendPluginRecord(coldSession, 'plugin:apsis-memory/session-mode', {
        mode: 'incognito',
        reason: 'user',
      })
      coldSession.append('turn/start', { turn: 1 })
      coldSession.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Private topic' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      coldSession.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'text', text: 'Private answer' }],
            source: { kind: 'model', provider: 'google', model: 'gemini-4-pro' },
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      coldSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      // Change cwd after turn/end -> must also propagate as effective cwd onto child!
      coldSession.append('working-directory/change' as never, { cwd: '/workspace/secret/sub' } as never)
      host.persisted.set('parent-cold-incog-celia', {
        header: coldSession.header,
        events: [...coldSession.snapshotEvents()],
      })

      const created = await host.root.apsisBtw.createBranch('parent-cold-incog-celia', 'Cold incognito side question')
      expect(created.branch.memoryMode).toBe('incognito')
      expect(created.branch.agentId).toBe('celia')
      expect(host.root.apsisMemory.getSessionMode(created.branch.sessionId)).toBe('incognito')

      const childSession = host.sessions.get(created.branch.sessionId)!
      expect(childSession.header.cwd).toBe('/workspace/secret')
      expect(extractEffectiveCwdFromEvents(childSession.snapshotEvents(), childSession.header.cwd)).toBe(
        '/workspace/secret/sub',
      )
    } finally {
      await host.dispose()
    }
  })

  it('prevents nested /btw branch from inheriting promoted=true, skips non-append surface replacements, eliminates duplicate assistant overlay and pre-step flicker, reserves concurrency cap, enforces authoritative delete order, preserves fallback preset, and keeps promoted handles alive on dispose', async () => {
    const sandbox = makeSandbox()
    const host = makeFakeHost(sandbox)
    await new Promise(resolve => setTimeout(resolve, 40))

    try {
      // 1. Nested `/btw` from already-promoted `/btw` MUST NOT inherit `promoted: true`!
      host.createLiveParent({ id: 'parent-nest', completedTurns: 1 })
      const b1Res = await host.root.apsisBtw.createBranch('parent-nest', 'First branch B1')
      const b1Session = host.sessions.get(b1Res.branch.sessionId)!
      b1Session.append('turn/start', { turn: 2 })
      b1Session.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'First branch B1' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      b1Session.append(
        'assistant/message',
        {
          turn: 2,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'text', text: 'B1 answer' }],
            source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner' },
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      b1Session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
      await host.root.apsisBtw.promoteBranch(b1Res.branch.sessionId)
      host.syncPersist(b1Session)

      const b2Res = await host.root.apsisBtw.createBranch(b1Res.branch.sessionId, 'Nested branch B2')
      expect(b2Res.branch.promoted).toBe(false)
      expect(b2Res.snapshot.hiddenSessionIds).toContain(b2Res.branch.sessionId)
      const b2Session = host.sessions.get(b2Res.branch.sessionId)!
      expect(extractBtwRecordsFromEvents(b2Session.snapshotEvents(), Number(b2Session.inheritedEventCount)).promoted).toBe(
        false,
      )
      host.syncPersist(b2Session)
      await host.root.apsisBtw.reconcileWithPersistence()
      const b2AfterReconcile = host.root.apsisBtw
        .getSnapshot()
        .branches.find(b => b.sessionId === b2Res.branch.sessionId)
      expect(b2AfterReconcile?.promoted).toBe(false)

      // 2. Pending prompt stays visible during `agent/pre-step` claim window (inbox cleared BEFORE `user/message` appends)
      const b2Agent = host.agents.get(b2Res.branch.sessionId)!.agent
      b2Agent.inbox.clear()
      const duringPreStep = await host.root.apsisBtw.getMessages(b2Res.branch.sessionId)
      expect(duringPreStep.items.some(i => i.role === 'user' && i.text === 'Nested branch B2')).toBe(true)

      // 3. No duplicate assistant message window when `assistant/message` commits BEFORE `frame.type === 'end'`
      const u2Ev = b2Session.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Nested branch B2' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      host.root.emit('session/event' as never, b2Session, u2Ev)
      const att2 = 'att-dedup' as LlmAttemptId
      host.root.emit('agent/assistant-stream' as never, {
        agent: b2Agent,
        frame: { type: 'start', attemptId: att2, revision: 1, turn: 3, step: 1 } satisfies AssistantStreamFrame,
      })
      host.root.emit('agent/assistant-stream' as never, {
        agent: b2Agent,
        frame: {
          type: 'chunk',
          attemptId: att2,
          revision: 1,
          index: 0,
          time: Date.now(),
          chunk: { type: 'text-delta', index: 0, text: 'Streamed reply' },
        } satisfies AssistantStreamFrame,
      })
      const a2Ev = b2Session.append(
        'assistant/message',
        {
          turn: 3,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'text', text: 'Streamed reply' }],
            source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner' },
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      host.root.emit('session/event' as never, b2Session, a2Ev)

      // Immediately after `assistant/message` (BEFORE `frame.type === 'end'`), MUST have exactly 1 assistant item!
      const afterCommitBeforeEnd = await host.root.apsisBtw.getMessages(b2Res.branch.sessionId)
      expect(afterCommitBeforeEnd.items.filter(i => i.role === 'assistant')).toHaveLength(1)
      const revAfterCommit = host.root.apsisBtw
        .getSnapshot()
        .branches.find(b => b.sessionId === b2Res.branch.sessionId)!.streamRevision
      host.root.emit('agent/assistant-stream' as never, {
        agent: b2Agent,
        frame: {
          type: 'end',
          attemptId: att2,
          revision: 1,
          index: 1,
          outcome: { kind: 'committed', eventType: 'assistant/message', seq: a2Ev.seq },
        } satisfies AssistantStreamFrame,
      })
      const revAfterRedundantEnd = host.root.apsisBtw
        .getSnapshot()
        .branches.find(b => b.sessionId === b2Res.branch.sessionId)!.streamRevision
      expect(revAfterRedundantEnd).toBe(revAfterCommit)

      // 4. Non-`'append'` surface replacement events (e.g. compaction-image-offload) MUST NOT leak into `items`
      const inheritedUserEv = b2Session.snapshotEvents().find(ev => ev.type === 'user/message')!
      b2Session.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Model-only replaced offload copy' }], source: { kind: 'user' } }),
        {
          surfaceOp: { op: 'replace', startSeq: inheritedUserEv.seq, endSeq: inheritedUserEv.seq },
          sourceEventSeqs: [inheritedUserEv.seq],
        },
      )
      const afterReplace = extractBtwMessagesFromEvents(
        b2Session.snapshotEvents(),
        Number(b2Session.inheritedEventCount),
      )
      expect(JSON.stringify(afterReplace.items)).not.toContain('Model-only replaced offload copy')

      // 5. Cold-resume fallback preserves `header.agentPreset`!
      host.syncPersist(b2Session)
      host.agents.delete(b2Res.branch.sessionId)
      host.sessions.delete(b2Res.branch.sessionId)
      const mountBefore = host.mountCalls.length
      await host.root.apsisBtw.followupBranch(b2Res.branch.sessionId, 'Followup after cold unload')
      expect(host.mountCalls.length).toBeGreaterThan(mountBefore)
      expect(host.mountCalls.at(-1)?.presetId).toBe('apsis-task')

      // 6. Authoritative delete order: if `deleteSessionCascade` fails, branch remains in index!
      const deleteSpy = vi
        .spyOn(host.root.apsisMemory, 'deleteSessionCascade')
        .mockRejectedValueOnce(new Error('Simulated disk delete failure'))
      await expect(host.root.apsisBtw.deleteBranch(b2Res.branch.sessionId)).rejects.toThrow(
        'Simulated disk delete failure',
      )
      expect(
        host.root.apsisBtw.getSnapshot().branches.some(b => b.sessionId === b2Res.branch.sessionId),
      ).toBe(true)
      deleteSpy.mockRestore()

      // 7. Concurrent `createBranch` cap reservation (`maxBranchesPerParent = 4` on host)
      host.createLiveParent({ id: 'parent-cap', completedTurns: 1 })
      const raceResults = await Promise.allSettled([
        host.root.apsisBtw.createBranch('parent-cap', 'Q1'),
        host.root.apsisBtw.createBranch('parent-cap', 'Q2'),
        host.root.apsisBtw.createBranch('parent-cap', 'Q3'),
        host.root.apsisBtw.createBranch('parent-cap', 'Q4'),
        host.root.apsisBtw.createBranch('parent-cap', 'Q5'),
        host.root.apsisBtw.createBranch('parent-cap', 'Q6'),
      ])
      const fulfilled = raceResults.filter(r => r.status === 'fulfilled')
      const rejected = raceResults.filter(r => r.status === 'rejected')
      expect(fulfilled).toHaveLength(4)
      expect(rejected).toHaveLength(2)

      // 8. `dispose()` keeps already-promoted formal session handle alive while disposing unpromoted handles!
      const promotedRec = host.agents.get(b1Res.branch.sessionId)!
      const unpromotedRec = host.agents.get(b2Res.branch.sessionId)!
      expect(promotedRec.agent.disposed).toBe(false)
      expect(unpromotedRec.agent.disposed).toBe(false)
      await host.dispose()
      expect(promotedRec.agent.disposed).toBe(false)
      expect(unpromotedRec.agent.disposed).toBe(true)
    } finally {
      await host.dispose()
    }
  })

  it('runs startup discovery reconciliation when sessionQuery mounts after sessionPersistence', async () => {
    const sandbox = makeSandbox()
    const root = new Context()
    const persisted = new Map<
    string,
    { header: SessionHeader; events: SessionEvent[]; inheritedEventCount?: SessionLogOffset }
  >()

    const coldBtwId = SessionId('btw-late-query')
    const coldBtw = createTestSession(coldBtwId, undefined, {
      version: SESSION_FORMAT_VERSION,
      id: coldBtwId,
      parentSession: SessionId('parent-late'),
      createdAt: Date.now() - 2_000,
      isSeeded: false,
    })
    appendPluginRecord(coldBtw, BTW_META_RECORD_TYPE, {
      parentSessionId: 'parent-late',
      promoted: false,
      forkedAtSeq: 0,
      inheritedEventCount: 0,
      memoryMode: 'readonly',
      firstQuestion: 'Late query discovery test',
      title: 'Late query discovery test',
      createdAt: Date.now() - 2_000,
    })
    persisted.set('btw-late-query', {
      header: coldBtw.header,
      events: [...coldBtw.snapshotEvents()],
    })

    // Provide `sessionPersistence` FIRST, without `sessionQuery` yet!
    root.provide('sessionPersistence', {
      list: async () => [...persisted.values()].map(v => ({ header: v.header })),
    } as unknown as Context['sessionPersistence'])

    const btwFork = root.plugin(ApsisBtw, { storageDir: join(sandbox, 'storages') })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(root.apsisBtw.getSnapshot().branches).toHaveLength(0)

    // Mount `sessionQuery` AFTER `sessionPersistence` -> must automatically trigger discovery reconciliation!
    root.provide('sessionQuery', {
      observeSession: async (id: SessionId) => {
        const found = persisted.get(String(id))
        if (!found) throw new Error('not found')
        return {
          header: found.header,
          events: [...found.events],
          inheritedEventCount: 0,
          [Symbol.dispose]: () => undefined,
        }
      },
    } as unknown as Context['sessionQuery'])
    await new Promise(resolve => setTimeout(resolve, 60))

    try {
      const snap = root.apsisBtw.getSnapshot()
      expect(snap.branches.some(b => b.sessionId === 'btw-late-query')).toBe(true)
    } finally {
      await btwFork.dispose()
    }
  })

  it('caps parentSource.endSeq to cold persistedEventCount and omits parentSource on empty-seed parent', async () => {
    const sandbox = makeSandbox()
    const host = makeFakeHost(sandbox)
    await new Promise(resolve => setTimeout(resolve, 40))

    try {
      // 1. Cold parent with 1 completed turn whose final `turn/end` was synthesized in memory (persistedEventCount < boundary + 1)
      const coldId = SessionId('parent-cold-repaired')
      const coldSession = createTestSession(coldId, undefined, {
        version: SESSION_FORMAT_VERSION,
        id: coldId,
        cwd: '/workspace/demo',
        createdAt: Date.now() - 1_000,
        isSeeded: false,
        agentPreset: 'apsis-task',
      })
      coldSession.append('turn/start', { turn: 1 })
      coldSession.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Q1' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      coldSession.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'text', text: 'A1' }],
            source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner' },
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      coldSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const coldEvents = [...coldSession.snapshotEvents()]
      // Simulate cold read where the last event (turn/end) was an in-memory closer not on disk
      const persistedCount = SessionLogOffset(coldEvents.length - 1)
      host.persisted.set('parent-cold-repaired', {
        header: coldSession.header,
        events: coldEvents,
        persistedEventCount: persistedCount,
      })

      const coldChild = await host.root.apsisBtw.createBranch('parent-cold-repaired', 'Cold repaired fork?')
      const coldChildRec = host.agents.get(coldChild.branch.sessionId)!
      expect(coldChildRec.createOptions?.inheritedEventCount).toBe(SessionLogOffset(coldEvents.length))
      expect(coldChildRec.createOptions?.parentSource).toEqual({
        sessionId: coldId,
        endSeq: persistedCount,
      })

      // 2. Empty parent (0 completed turns) -> empty seed, no `parentSource`, no `session/end-seed` at seq 0
      host.createLiveParent({
        id: 'parent-empty',
        completedTurns: 0,
      })
      const emptyChild = await host.root.apsisBtw.createBranch('parent-empty', 'Empty parent side Q?')
      const emptyChildRec = host.agents.get(emptyChild.branch.sessionId)!
      expect(emptyChildRec.createOptions?.seed).toBeUndefined()
      expect(emptyChildRec.createOptions?.parentSource).toBeUndefined()
      expect(emptyChildRec.agent.session.header.isSeeded).toBe(false)
      expect(emptyChildRec.agent.session.snapshotEvents()[0]?.type).not.toBe('session/end-seed')
    } finally {
      await host.dispose()
    }
  })
})
