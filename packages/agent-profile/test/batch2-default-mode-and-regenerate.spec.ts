import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import ApsisMemory from '@apsis-ai/memory'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage, createUserMessage, LlmAdapter, type Message } from '@deepseek-ai/dsh-llm'
import {
  checkSessionLog,
  SESSION_FORMAT_VERSION,
  SessionId,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData, type SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionStore, { pluginRecordOf, Session } from '@deepseek-ai/dsh-session-store'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as NativeToolRegistryPlugin from '@deepseek-ai/dsh-tool-registry-native'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-store', () => ({
  createSnapshotStore<T>(initial: T) {
    let value = initial
    const listeners = new Set<() => void>()
    return {
      getSnapshot: () => value,
      set(next: T) {
        value = next
        for (const l of listeners) l()
      },
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
  },
}))

import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import ApsisAgentProfileClient from '../src/client/index.js'
import ApsisAgentProfile, {
  AGENT_PROFILE_ACTIONS_PATH,
  AgentProfileError,
  TURN_VERSIONS_PROJECTION_KEY,
  type ApsisAgentProfileSnapshot,
  type TurnVersionRecord,
  type TurnVersionsListResult,
} from '../src/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../..')
const req = createRequire(join(here, '../package.json'))
const baseReq = createRequire(
  realpathSync(
    join(repoRoot, 'packages/bundle-app/node_modules/@deepseek-ai/dsh-base/package.json'),
  ),
)
const imp = <T = any>(spec: string): Promise<T> => import(pathToFileURL(spec).href) as Promise<T>

const LlmMod = await imp(req.resolve('@deepseek-ai/dsh-llm'))
const AgentRegistry = (await imp(req.resolve('@deepseek-ai/dsh-agent'))).default
const SystemPrompt = (await imp(req.resolve('@deepseek-ai/dsh-system-prompt'))).default
const ToolRuntime = (await imp(req.resolve('@deepseek-ai/dsh-tools'))).default
const AgentLoop = (await imp(baseReq.resolve('@deepseek-ai/dsh-agent-loop'))).default
const Projections = (await imp(baseReq.resolve('@deepseek-ai/dsh-session-projection'))).default

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const tempDirs: string[] = []
const sharedTestSessionData = new MemorySessionDataService(new Context())

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore Windows temp cleanup locks
    }
  }
})

function makeBlankSession(
  id: string,
  cwd: string,
  agentPreset?: string,
  dataSvc: SessionDataService = sharedTestSessionData,
): Session {
  const sid = SessionId(id)
  const log = checkSessionLog(
    sid,
    {
      version: SESSION_FORMAT_VERSION,
      id: sid,
      cwd,
      createdAt: Date.now(),
      isSeeded: false,
      ...(agentPreset === undefined ? {} : { agentPreset }),
    },
    undefined,
    undefined,
    'snapshot',
  )
  return Session.fromData(new ArraySessionData(log, dataSvc), { mode: 'create' })
}

function readLatestPresetFromSession(session: Session): string | null {
  const evs = session.snapshotEvents()
  for (let i = evs.length - 1; i >= 0; i -= 1) {
    const ev = evs[i]
    if (
      ev?.type === 'agent-preset/selected' &&
      typeof (ev.data as { agentPreset?: unknown })?.agentPreset === 'string'
    ) {
      return (ev.data as { agentPreset: string }).agentPreset
    }
  }
  return (session.header as { agentPreset?: string } | undefined)?.agentPreset ?? null
}

describe('Phase 4 Batch 2 · Blank new session inherits activeProfile.defaultMode', () => {
  it('applies activeProfile.defaultMode on blank sessions at global default while preserving explicit presets, started sessions, disabled auto-apply, and handoffToTaskSession', async () => {
    const root = makeTempDir('apsis-default-mode-')
    const dshHome = join(root, 'dsh')
    const userHome = join(root, 'home')

    const ctx = new Context()
    const liveSessions = new Map<string, Session>()
    const liveAgents = new Map<string, Agent>()
    const selectedCalls: { sessionId: string; presetId: string }[] = []

    const presetsState = new Map<string, string>()
    const mockPresetsSvc = {
      defaultId: 'apsis-task',
      list: async () => [
        { id: 'apsis-chat', name: 'Chat' },
        { id: 'apsis-task', name: 'Task' },
        { id: 'apsis-creator', name: 'Creator' },
      ],
      resolve: async (id?: string) => ({ id: id ?? 'apsis-task' }),
      mount: async () => ({ id: 'apsis-task' }),
      presetForSession: (session: Session) =>
        presetsState.get(String(session.id)) ??
        (session.header as { agentPreset?: string } | undefined)?.agentPreset ??
        null,
      composedPreset: () => undefined,
      select: async (agent: Agent, presetId: string) => {
        selectedCalls.push({ sessionId: String(agent.session.id), presetId })
        presetsState.set(String(agent.session.id), presetId)
        agent.session.append('agent-preset/selected', { agentPreset: presetId })
        return presetId
      },
    }

    ctx.provide('agentPresets', mockPresetsSvc as never)
    ctx.provide('sessions', {
      get: (id: string) => liveSessions.get(String(id)),
      list: () => [...liveSessions.values()],
    } as never)
    ctx.provide('agents', {
      get: (id: string) => liveAgents.get(String(id)),
      list: () => [...liveAgents.values()],
      create: async (opts: { sessionId: string; meta?: { cwd?: string; agentPreset?: string } }) => {
        const s = makeBlankSession(
          String(opts.sessionId),
          opts.meta?.cwd ?? root,
          opts.meta?.agentPreset ?? 'apsis-task',
        )
        const a = { id: s.id, session: s, ctx } as unknown as Agent
        liveSessions.set(String(s.id), s)
        liveAgents.set(String(s.id), a)
        await ctx.serial('agent/created', { agent: a, source: 'startup' })
        return { agent: a, dispose: async () => {} }
      },
    } as never)

    ctx.plugin(ApsisAgentProfile, {
      dshHomeDir: dshHome,
      userHomeDir: userHome,
      autoApplyActiveAgentOnNewSession: true,
    })
    await sleep(30)

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'liora',
        displayName: '洛洛',
        defaultMode: 'chat',
      })
      ctx.apsisAgentProfile.setActiveAgentId('liora')

      // 1. Blank new session at global default (`apsis-task`) inherits `liora.defaultMode` (`chat` -> `apsis-chat`)!
      const sDefault = makeBlankSession('sess-blank-default', root, 'apsis-task')
      const aDefault = { id: sDefault.id, session: sDefault, ctx } as unknown as Agent
      liveSessions.set('sess-blank-default', sDefault)
      liveAgents.set('sess-blank-default', aDefault)
      await ctx.serial('agent/created', { agent: aDefault, source: 'startup' })
      expect(readLatestPresetFromSession(sDefault)).toBe('apsis-chat')
      expect(
        selectedCalls.some(c => c.sessionId === 'sess-blank-default' && c.presetId === 'apsis-chat'),
      ).toBe(true)

      // 2. Blank new session with omitted header preset also inherits `apsis-chat`
      const sOmitted = makeBlankSession('sess-blank-omitted', root, undefined)
      const aOmitted = { id: sOmitted.id, session: sOmitted, ctx } as unknown as Agent
      liveSessions.set('sess-blank-omitted', sOmitted)
      liveAgents.set('sess-blank-omitted', aOmitted)
      await ctx.serial('agent/created', { agent: aOmitted, source: 'startup' })
      expect(readLatestPresetFromSession(sOmitted)).toBe('apsis-chat')

      // 3. Blank session with EXPLICIT non-default preset (`apsis-creator`) is NOT overwritten!
      const sCreator = makeBlankSession('sess-explicit-creator', root, 'apsis-creator')
      const aCreator = { id: sCreator.id, session: sCreator, ctx } as unknown as Agent
      liveSessions.set('sess-explicit-creator', sCreator)
      liveAgents.set('sess-explicit-creator', aCreator)
      await ctx.serial('agent/created', { agent: aCreator, source: 'startup' })
      expect(readLatestPresetFromSession(sCreator)).toBe('apsis-creator')
      expect(selectedCalls.some(c => c.sessionId === 'sess-explicit-creator')).toBe(false)

      // 4. Blank session with an explicit `agent-preset/selected` event already in log is NOT overwritten!
      const sPreselected = makeBlankSession('sess-preselected', root, 'apsis-task')
      sPreselected.append('agent-preset/selected', { agentPreset: 'apsis-task' })
      const aPreselected = { id: sPreselected.id, session: sPreselected, ctx } as unknown as Agent
      liveSessions.set('sess-preselected', sPreselected)
      liveAgents.set('sess-preselected', aPreselected)
      await ctx.serial('agent/created', { agent: aPreselected, source: 'startup' })
      expect(selectedCalls.some(c => c.sessionId === 'sess-preselected')).toBe(false)

      // 5. Started session is NOT modified
      const sStarted = makeBlankSession('sess-started', root, 'apsis-task')
      sStarted.append('turn/start', { turn: 1 })
      const aStarted = { id: sStarted.id, session: sStarted, ctx } as unknown as Agent
      liveSessions.set('sess-started', sStarted)
      liveAgents.set('sess-started', aStarted)
      await ctx.serial('agent/created', { agent: aStarted, source: 'resume' })
      expect(readLatestPresetFromSession(sStarted)).toBe('apsis-task')

      // 6. `handoffToTaskSession` from `liora`'s chat session stays `apsis-task` even though active agent `liora` has `defaultMode: 'chat'`!
      sDefault.append('turn/start', { turn: 1 })
      sDefault.append(
        'user/message',
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '把重构拆成任务' }] }),
        { surfaceOp: 'append' },
      )
      const handoff = await ctx.apsisAgentProfile.handoffToTaskSession({
        fromSessionId: 'sess-blank-default',
        useAuxiliaryLlm: false,
      })
      const spawnedTaskSession = liveSessions.get(handoff.taskSessionId)!
      expect(handoff.presetId).toBe('apsis-task')
      expect(readLatestPresetFromSession(spawnedTaskSession)).toBe('apsis-task')
    } finally {
      await ctx.fiber.dispose()
    }

      // 7. When `autoApplyActiveAgentOnNewSession: false`, blank session stays on global default
    const ctxOff = new Context()
    ctxOff.plugin(ApsisAgentProfile, {
      dshHomeDir: dshHome,
      userHomeDir: userHome,
      autoApplyActiveAgentOnNewSession: false,
    })
    await sleep(30)
    try {
      const sOff = makeBlankSession('sess-auto-off', root, 'apsis-task')
      const aOff = { id: sOff.id, session: sOff, ctx: ctxOff } as unknown as Agent
      await ctxOff.serial('agent/created', { agent: aOff, source: 'startup' })
      expect(readLatestPresetFromSession(sOff)).toBe('apsis-task')
    } finally {
      await ctxOff.fiber.dispose()
    }
  })

  it('M5: distinguishes omitted agentPreset from explicit apsis-task and isolates concurrent handoffToTaskSession from concurrent blank creations', async () => {
    const root = makeTempDir('apsis-m5-explicit-and-concurrent-')
    const dshHome = join(root, 'dsh')
    const userHome = join(root, 'home')

    const ctx = new Context()
    const liveSessions = new Map<string, Session>()
    const liveAgents = new Map<string, Agent>()
    let nextSeqId = 1

    const mockPresetsSvc = {
      defaultId: 'apsis-task',
      list: async () => [
        { id: 'apsis-chat', name: 'Chat' },
        { id: 'apsis-task', name: 'Task' },
        { id: 'apsis-creator', name: 'Creator' },
      ],
      resolve: async (id: string) => ({ id }),
      presetForSession: (session: Session) => readLatestPresetFromSession(session) ?? 'apsis-task',
      composedPreset: () => undefined,
      select: async (agent: Agent, presetId: string) => {
        agent.session.append('agent-preset/selected', { agentPreset: presetId })
        return presetId
      },
      mount: async () => {},
    }

    let releaseSlowHandoffCreate: (() => void) | undefined
    let markHandoffCreateStarted: (() => void) | undefined
    const handoffCreateStarted = new Promise<void>(r => {
      markHandoffCreateStarted = r
    })
    const slowHandoffGate = new Promise<void>(r => {
      releaseSlowHandoffCreate = r
    })
    let slowNextCreate = false

    const mockSessionController = {
      async create(request?: { cwd?: string; agentPreset?: string }) {
        const sid = `ctrl-sess-${String(nextSeqId++)}`
        // Mimic real DSH `SessionController.create`: always fills header.agentPreset with resolved default (`apsis-task`) even when omitted!
        const resolvedPreset = request?.agentPreset ?? mockPresetsSvc.defaultId
        const shouldDelay = slowNextCreate
        if (shouldDelay) {
          slowNextCreate = false
          markHandoffCreateStarted?.()
          await slowHandoffGate
        }
        const s = makeBlankSession(sid, request?.cwd ?? root, resolvedPreset)
        const a = { id: s.id, session: s, ctx } as unknown as Agent
        liveSessions.set(sid, s)
        liveAgents.set(sid, a)
        await ctx.serial('agent/created', { agent: a, source: 'startup' })
        return { sessionId: s.id }
      },
    }

    ctx.provide('agentPresets', mockPresetsSvc as never)
    ctx.provide('sessions', {
      get: (id: string) => liveSessions.get(String(id)),
      list: () => [...liveSessions.values()],
    } as never)
    ctx.provide('agents', {
      get: (id: string) => liveAgents.get(String(id)),
      list: () => [...liveAgents.values()],
    } as never)
    ctx.provide('sessionController', mockSessionController as never)

    ctx.plugin(ApsisAgentProfile, {
      dshHomeDir: dshHome,
      userHomeDir: userHome,
      autoApplyActiveAgentOnNewSession: true,
    })
    await sleep(30)

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'liora',
        displayName: '洛洛',
        defaultMode: 'chat',
      })
      ctx.apsisAgentProfile.setActiveAgentId('liora')

      // 1. Omitted `agentPreset` -> controller puts default `apsis-task` in header, but `agent/created` knows it was omitted and inherits `apsis-chat`!
      const omittedCreated = await (
        ctx as unknown as {
          sessionController: { create(req?: { cwd?: string; agentPreset?: string }): Promise<{ sessionId: SessionId }> }
        }
      ).sessionController.create({ cwd: root })
      expect(readLatestPresetFromSession(liveSessions.get(String(omittedCreated.sessionId))!)).toBe(
        'apsis-chat',
      )

      // 2. EXPLICIT `agentPreset: 'apsis-task'` -> MUST NOT be overwritten to `apsis-chat`!
      const explicitTaskCreated = await (
        ctx as unknown as {
          sessionController: { create(req?: { cwd?: string; agentPreset?: string }): Promise<{ sessionId: SessionId }> }
        }
      ).sessionController.create({ cwd: root, agentPreset: 'apsis-task' })
      expect(
        readLatestPresetFromSession(liveSessions.get(String(explicitTaskCreated.sessionId))!),
      ).toBe('apsis-task')

      // 3. Concurrent `handoffToTaskSession` (held mid-flight!) + concurrent blank `sessionController.create({ cwd })`:
      //    handoff stays `apsis-task` AND the concurrent blank session STILL inherits `apsis-chat`!
      const sourceChat = liveSessions.get(String(omittedCreated.sessionId))!
      sourceChat.append('turn/start', { turn: 1 })
      sourceChat.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '把这件事情转成任务会话。' }],
        }),
        { surfaceOp: 'append' },
      )

      slowNextCreate = true
      const handoffPromise = ctx.apsisAgentProfile.handoffToTaskSession({
        fromSessionId: String(omittedCreated.sessionId),
        useAuxiliaryLlm: false,
      })
      await handoffCreateStarted

      // While handoff is mid-flight, create an unrelated blank session with omitted preset!
      const concurrentBlank = await (
        ctx as unknown as {
          sessionController: { create(req?: { cwd?: string; agentPreset?: string }): Promise<{ sessionId: SessionId }> }
        }
      ).sessionController.create({ cwd: root })
      expect(
        readLatestPresetFromSession(liveSessions.get(String(concurrentBlank.sessionId))!),
      ).toBe('apsis-chat')

      releaseSlowHandoffCreate?.()
      const handoffResult = await handoffPromise
      expect(handoffResult.presetId).toBe('apsis-task')
      expect(readLatestPresetFromSession(liveSessions.get(handoffResult.taskSessionId)!)).toBe(
        'apsis-task',
      )
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('Phase 4 Batch 2 · Path-A regenerate_last_turn + list_turn_versions + memory replacement hook', () => {
  it('executes full DSH AgentLoop Path-A regeneration end-to-end with zero extra user logs, zero empty LLM messages, version snapshots, and automatic @apsis-ai/memory turn invalidation', async () => {
    const root = makeTempDir('apsis-path-a-e2e-')
    const dshHome = join(root, 'dsh')
    const userHome = join(root, 'home')

    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    const httpServer = createServer((httpReq, httpRes) => {
      const urlObj = new URL(httpReq.url ?? '/', 'http://127.0.0.1')
      const handler = routes.get(urlObj.pathname)
      if (!handler) {
        httpRes.writeHead(404).end()
        return
      }
      handler(httpReq, httpRes)
    })
    await new Promise<void>(resolveListen => httpServer.listen(0, '127.0.0.1', resolveListen))
    const port = (httpServer.address() as { port: number }).port
    const baseUrl = `http://127.0.0.1:${String(port)}`

    const llmRequests: { messages: readonly Message[] }[] = []
    const scriptedReplies = [
      '第一版回答：深灰玻璃确实很有层次感。',
      '第二版回答：雨夜炭墨色搭配柔光玻璃更克制。',
      '第三版回答：加上极细冷银描边后会更通透。',
      '第二轮回答：今天窗外下过一阵细雨。',
      '第二轮重答：傍晚刚停了一阵小雨，空气很凉。',
    ]
    let replyIdx = 0

    const ctx = new Context()
    await ctx.plugin(LlmMod.default)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(Projections)
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, personaPrefix: '' })
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistryPlugin)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, {})

    class ScriptedAdapter extends LlmAdapter {
      resolveModel(provider: string, model: string) {
        return Promise.resolve({ provider, id: model, name: model })
      }
      async *stream(request: { messages: readonly Message[] }) {
        llmRequests.push({ messages: request.messages })
        const text = scriptedReplies[replyIdx++] ?? 'fallback reply'
        yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
        yield { type: 'text-delta' as const, index: 0, text }
        yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text } }
        yield { type: 'usage' as const, usage: { inputTokens: 16, outputTokens: 12 } }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new ScriptedAdapter()))

    ctx.provide('connection', {
      requestRejection(httpReq: IncomingMessage) {
        return httpReq.headers['x-apsis-token'] === 'ok' ? undefined : 401
      },
    } as never)
    ctx.provide('webServer', {
      register(spec: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
        routes.set(spec.path, spec.handler)
        return () => {
          routes.delete(spec.path)
        }
      },
    } as never)

    ctx.plugin(ApsisCoreInfra, {
      storageDir: join(dshHome, 'infra'),
      yieldCooldownMs: 0,
    })
    ctx.plugin(ApsisMemory, {
      enabled: true,
      memoryRootDir: join(dshHome, 'memory'),
      externalIndexRootDir: join(dshHome, 'cache', 'memory-index'),
      externalModelsCacheDir: join(dshHome, 'cache', 'models'),
      externalTraceLogFile: join(dshHome, 'logs', 'memory-trace.jsonl'),
      defaultAgentId: 'liora',
      embedding: { mode: 'disabled' },
      autoDreamOnIdle: false,
    })
    ctx.plugin(ApsisAgentProfile, {
      dshHomeDir: dshHome,
      userHomeDir: userHome,
      defaultAgentId: 'liora',
    })
    await sleep(100)

    const postAction = async (body: Record<string, unknown>) => {
      const resp = await fetch(`${baseUrl}${AGENT_PROFILE_ACTIONS_PATH}`, {
        method: 'POST',
        headers: {
          'x-apsis-token': 'ok',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      return {
        status: resp.status,
        body: (await resp.json()) as Record<string, unknown>,
      }
    }

    try {
      const { agent } = await ctx.agents.create({
        sessionId: SessionId('regen-e2e-1'),
        meta: { cwd: root },
        agentOptions: { provider: 'mock', model: 'm-1' },
      })
      const sid = String(agent.session.id)

      // 0. Blank session -> 400 APSIS_AGENT_NO_REGENERABLE_TURN
      const blankHttp = await postAction({ action: 'regenerate_last_turn', sessionId: sid })
      expect(blankHttp.status).toBe(400)
      expect(blankHttp.body.code).toBe('APSIS_AGENT_NO_REGENERABLE_TURN')

      // 1. Run Turn 1
      agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '请帮我评估深灰玻璃质感的界面层次。' }],
        }),
      )
      await agent.whenIdle()
      expect(await ctx.apsisAgentProfile.listTurnVersions(sid)).toEqual({
        versions: [],
        supersededTurns: [],
        lastTurnHasTools: false,
      })

      // H5/H7: Verify DSH `sessionProjections` registered `plugin:apsis-agent-profile/turn-versions` with `summary: false`
      const projSvc = (
        ctx as unknown as {
          sessionProjections: {
            summaryKeys(): ReadonlySet<string>
            snapshot(session: Session): { values: Record<string, unknown> }
          }
        }
      ).sessionProjections
      expect(projSvc.summaryKeys().has(TURN_VERSIONS_PROJECTION_KEY)).toBe(false)
      expect(projSvc.snapshot(agent.session).values[TURN_VERSIONS_PROJECTION_KEY]).toEqual({
        versions: [],
        supersededTurns: [],
        lastTurnHasTools: false,
      })

      // Record a single-source memory item for Turn 1 so we prove Path-A replacement triggers `@apsis-ai/memory` invalidation!
      const remTurn1 = await ctx.apsisMemory.rememberItem({
        agentId: 'liora',
        sessionId: sid,
        turnNumber: 1,
        text: 'Turn1-v1 阶段临时记下的玻璃质感草案。',
      })
      expect(remTurn1.saved).toBe(true)
      expect(await ctx.apsisMemory.listSessionItems(sid, { agentId: 'liora' })).toHaveLength(1)

      // 2. Regenerate #1 via HTTP action
      const regen1Http = await postAction({ action: 'regenerate_last_turn', sessionId: `s_${sid}` })
      expect(regen1Http.status).toBe(200)
      const regen1 = regen1Http.body.result as {
        sessionId: string
        startSeq: number
        endSeq: number
        versionIndex: number
        totalVersions: number
        supersededRange: { startSeq: number; endSeq: number }
        supersededTurns: readonly number[]
        lastTurnHasTools: boolean
        previousVersions: readonly TurnVersionRecord[]
      }
      expect(regen1.sessionId).toBe(sid)
      expect(regen1.versionIndex).toBe(2)
      expect(regen1.totalVersions).toBe(2)
      expect(regen1.supersededRange).toEqual({ startSeq: regen1.startSeq, endSeq: regen1.endSeq })
      expect(regen1.supersededTurns).toEqual([1])
      expect(regen1.lastTurnHasTools).toBe(false)
      expect(regen1.previousVersions).toHaveLength(1)
      expect(regen1.previousVersions[0]).toMatchObject({
        version: 1,
        startSeq: regen1.startSeq,
        endSeq: regen1.endSeq,
        assistantText: '第一版回答：深灰玻璃确实很有层次感。',
        turn: 1,
        supersededTurns: [1],
      })

      // H4: Memory item was ALREADY rolled back synchronously inside maintenance BEFORE awaiting agent idle!
      const activeMemImmediate = await ctx.apsisMemory.listSessionItems(sid, { agentId: 'liora' })
      expect(activeMemImmediate).toHaveLength(0)

      await agent.whenIdle()
      await sleep(120)

      // Verify zero sentinel/empty user messages logged AND zero empty/duplicate messages sent to LLM!
      const eventsAfterRegen1 = agent.session.snapshotEvents()
      const userEventsAfterRegen1 = eventsAfterRegen1.filter(ev => ev.type === 'user/message')
      expect(
        userEventsAfterRegen1.some(
          ev => (ev.data.source as { kind?: string }).kind === 'apsis:regenerate-sentinel',
        ),
      ).toBe(false)
      expect(userEventsAfterRegen1.some(ev => ev.data.content.length === 0)).toBe(false)

      // Durable ignorable `plugin:apsis-agent-profile/turn-versions` record exists
      const tvEvents = eventsAfterRegen1.filter(
        ev => pluginRecordOf(ev)?.type === 'plugin:apsis-agent-profile/turn-versions',
      )
      expect(tvEvents).toHaveLength(1)
      expect((tvEvents[0] as unknown as { ignorable?: boolean }).ignorable).toBe(true)

      // LLM request #2 ends cleanly with original user prompt (no empty message, no duplicate user prompt!)
      expect(llmRequests).toHaveLength(2)
      const req2Messages = llmRequests[1]!.messages
      expect(req2Messages.some(m => m.content.length === 0)).toBe(false)
      const req2UserPrompts = req2Messages.filter(
        m => m.role === 'user' && (m.source as { kind?: string }).kind === 'user',
      )
      expect(req2UserPrompts).toHaveLength(1)
      expect((req2UserPrompts[0]!.content[0] as { text?: string }).text).toBe(
        '请帮我评估深灰玻璃质感的界面层次。',
      )
      expect(req2Messages.at(-1)?.role).toBe('user')

      // `@apsis-ai/memory` automatically invalidated Turn-1 single-source item upon ReplacementSurfaceEvent!
      const activeMemAfterRegen1 = await ctx.apsisMemory.listSessionItems(sid, { agentId: 'liora' })
      expect(activeMemAfterRegen1).toHaveLength(0)
      const allMemAfterRegen1 = await ctx.apsisMemory.listSessionItems(sid, {
        agentId: 'liora',
        includeInvalidated: true,
      })
      expect(allMemAfterRegen1).toHaveLength(1)
      expect(allMemAfterRegen1[0]?.invalidAt).toBeTruthy()

      // `list_turn_versions` HTTP read-only action & live DSH projection both return `{ versions: [v1], supersededTurns: [1], lastTurnHasTools: false }`
      const list1Http = await postAction({ action: 'list_turn_versions', sessionId: sid })
      expect(list1Http.status).toBe(200)
      const list1Res = list1Http.body.result as TurnVersionsListResult
      expect(list1Res.versions.map(v => v.assistantText)).toEqual([
        '第一版回答：深灰玻璃确实很有层次感。',
      ])
      expect(list1Res.supersededTurns).toEqual([1])
      expect(list1Res.lastTurnHasTools).toBe(false)
      expect(projSvc.snapshot(agent.session).values[TURN_VERSIONS_PROJECTION_KEY]).toEqual(list1Res)

      // 3. Regenerate #2 on the SAME turn -> versionIndex 3, totalVersions 3, previousVersions [v1, v2], supersededTurns [1, 2]
      const regen2 = await ctx.apsisAgentProfile.regenerateLastTurn(sid)
      await agent.whenIdle()
      expect(regen2.versionIndex).toBe(3)
      expect(regen2.totalVersions).toBe(3)
      expect(regen2.supersededTurns).toEqual([1, 2])
      expect(regen2.lastTurnHasTools).toBe(false)
      expect(regen2.previousVersions.map(v => ({ version: v.version, text: v.assistantText }))).toEqual([
        { version: 1, text: '第一版回答：深灰玻璃确实很有层次感。' },
        { version: 2, text: '第二版回答：雨夜炭墨色搭配柔光玻璃更克制。' },
      ])
      const list2 = await ctx.apsisAgentProfile.listTurnVersions(sid)
      expect(list2.versions).toHaveLength(2)
      expect(list2.supersededTurns).toEqual([1, 2])
      expect(projSvc.snapshot(agent.session).values[TURN_VERSIONS_PROJECTION_KEY]).toEqual(list2)

      // Derived messages show cleanly: 1 user prompt + latest assistant v3!
      const derivedAfterRegen2 = agent.session.deriveMessages().filter(m => m.role !== 'system')
      expect(derivedAfterRegen2).toHaveLength(2)
      expect(derivedAfterRegen2[0]?.role).toBe('user')
      expect((derivedAfterRegen2[1]?.content[0] as { text?: string }).text).toBe(
        '第三版回答：加上极细冷银描边后会更通透。',
      )

      // 4. Starting a brand-new Turn 2 isolates `versions` to Turn 2 while retaining cumulative `supersededTurns`!
      agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '今天下过雨吗？' }],
        }),
      )
      await agent.whenIdle()
      expect(await ctx.apsisAgentProfile.listTurnVersions(sid)).toEqual({
        versions: [],
        supersededTurns: [1, 2],
        lastTurnHasTools: false,
      })

      const regenTurn2 = await ctx.apsisAgentProfile.regenerateLastTurn(sid)
      await agent.whenIdle()
      expect(regenTurn2.versionIndex).toBe(2)
      expect(regenTurn2.totalVersions).toBe(2)
      expect(regenTurn2.previousVersions).toHaveLength(1)
      expect(regenTurn2.previousVersions[0]?.assistantText).toBe('第二轮回答：今天窗外下过一阵细雨。')
      expect(regenTurn2.supersededTurns).toEqual([1, 2, 4])
    } finally {
      await ctx.fiber.dispose()
      await new Promise<void>(resolveClose => httpServer.close(() => resolveClose()))
      await sleep(40)
    }
  })

  it('guards busy/missing/non-ordinary-only turns and ensures apsisAgentProfileClient.listTurnVersions skips refreshSnapshot()', async () => {
    const root = makeTempDir('apsis-regen-guards-')
    const dshHome = join(root, 'dsh')
    const userHome = join(root, 'home')

    const ctx = new Context()
    const liveAgents = new Map<string, Agent>()
    const liveSessions = new Map<string, Session>()

    ctx.provide('sessions', {
      get: (id: string) => liveSessions.get(String(id)),
      list: () => [...liveSessions.values()],
    } as never)
    ctx.provide('agents', {
      get: (id: string) => liveAgents.get(String(id)),
      list: () => [...liveAgents.values()],
    } as never)

    ctx.plugin(ApsisAgentProfile, { dshHomeDir: dshHome, userHomeDir: userHome })
    await sleep(30)

    try {
      // 1. Nonexistent live agent -> 404 APSIS_AGENT_NOT_FOUND
      await expect(ctx.apsisAgentProfile.regenerateLastTurn('missing-session')).rejects.toMatchObject({
        code: 'APSIS_AGENT_NOT_FOUND',
        statusCode: 404,
      })

      // 2. Running agent (`status === 'running'` and `running === true`) -> 409 APSIS_AGENT_SESSION_BUSY
      const sBusy = makeBlankSession('sess-busy', root, 'apsis-chat')
      const aBusy = {
        id: sBusy.id,
        session: sBusy,
        status: 'running',
        running: true,
        ctx,
        runMaintenance: async <T>(fn: () => Promise<T>) => fn(),
        followup: () => {},
      } as unknown as Agent
      liveSessions.set('sess-busy', sBusy)
      liveAgents.set('sess-busy', aBusy)

      await expect(ctx.apsisAgentProfile.regenerateLastTurn('sess-busy')).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof AgentProfileError &&
          err.statusCode === 409 &&
          err.code === 'APSIS_AGENT_SESSION_BUSY',
      )

      // 3. Session containing ONLY excluded synthetic `user/message` kinds (`apsis:memory-recall`, `runtime-context`, `apsis:task-handoff`, `compact-checkpoint`, `tool-registry`) -> 400 APSIS_AGENT_NO_REGENERABLE_TURN
      const sExcluded = makeBlankSession('sess-excluded-only', root, 'apsis-chat')
      for (const kind of [
        'apsis:memory-recall',
        'runtime-context',
        'apsis:task-handoff',
        'compact-checkpoint',
        'tool-registry',
      ]) {
        sExcluded.append(
          'user/message',
          createUserMessage({
            source: { kind } as never,
            content: [{ type: 'text', text: `synthetic ${kind}` }],
          }),
          { surfaceOp: 'append' },
        )
      }
      sExcluded.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { kind: 'model', provider: 'mock', model: 'm' },
            content: [{ type: 'text', text: 'orphan reply' }],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      const aExcluded = {
        id: sExcluded.id,
        session: sExcluded,
        status: 'idle',
        ctx,
        runMaintenance: async <T>(fn: () => Promise<T>) => fn(),
        followup: () => {},
      } as unknown as Agent
      liveSessions.set('sess-excluded-only', sExcluded)
      liveAgents.set('sess-excluded-only', aExcluded)

      await expect(ctx.apsisAgentProfile.regenerateLastTurn('sess-excluded-only')).rejects.toMatchObject({
        code: 'APSIS_AGENT_NO_REGENERABLE_TURN',
        statusCode: 400,
      })
    } finally {
      await ctx.fiber.dispose()
    }

    // 4. Client verification: `listTurnVersions` skips `refreshSnapshot()`, while `regenerateLastTurn` calls it and propagates 409 codes
    const fetchCalls: Record<string, unknown>[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      fetchCalls.push(body)
      if (body.action === 'list_turn_versions') {
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              versions: [
                {
                  version: 1,
                  replacedAt: '2026-12-01T00:00:00.000Z',
                  startSeq: 4,
                  endSeq: 6,
                  assistantText: '旧版本正文',
                  turn: 1,
                  supersededTurns: [1],
                },
              ],
              supersededTurns: [1],
              lastTurnHasTools: false,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (body.action === 'regenerate_last_turn' && body.sessionId === 'busy-id') {
        return new Response(
          JSON.stringify({
            ok: false,
            code: 'APSIS_AGENT_SESSION_BUSY',
            error: 'Busy',
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            sessionId: String(body.sessionId),
            startSeq: 4,
            endSeq: 6,
            versionIndex: 2,
            totalVersions: 2,
            supersededRange: { startSeq: 4, endSeq: 6 },
            supersededTurns: [1],
            lastTurnHasTools: false,
            previousVersions: [
              {
                version: 1,
                replacedAt: '2026-12-01T00:00:00.000Z',
                startSeq: 4,
                endSeq: 6,
                assistantText: '旧版本正文',
                turn: 1,
                supersededTurns: [1],
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const refreshSpy = vi.fn(async () => {})
    const upstreamStore = createSnapshotStore<ApsisAgentProfileSnapshot | null>(null)
    const clientCtx = new Context()
    clientCtx.provide('slots', {
      provideRoot: () => {},
      inject: () => {},
      register: () => () => {},
    } as never)
    clientCtx.provide('locale', {
      register: () => () => {},
      bind: () => (k: string) => k,
    } as never)
    clientCtx.provide('configForms', {
      get: () => ({
        subscribe: () => () => {},
        getSnapshot: () => ({ value: {} }),
        set: async () => {},
      }),
    } as never)
    clientCtx.provide('apsisCoreInfraClient' as never, {
      topicStore: () => upstreamStore,
      refresh: refreshSpy,
    } as never)

    clientCtx.plugin(ApsisAgentProfileClient)
    await sleep(30)

    try {
      const client = clientCtx.apsisAgentProfileClient
      const versionsRes = await client.listTurnVersions('sess-1')
      expect(versionsRes.versions).toHaveLength(1)
      expect(versionsRes.versions[0]?.assistantText).toBe('旧版本正文')
      expect(versionsRes.supersededTurns).toEqual([1])
      expect(versionsRes.lastTurnHasTools).toBe(false)
      // Strictly read-only: ZERO `refreshSnapshot()` call!
      expect(refreshSpy).toHaveBeenCalledTimes(0)

      const res = await client.regenerateLastTurn('sess-1')
      expect(res.versionIndex).toBe(2)
      expect(res.totalVersions).toBe(2)
      expect(res.supersededTurns).toEqual([1])
      expect(res.lastTurnHasTools).toBe(false)
      expect(refreshSpy).toHaveBeenCalledTimes(1)

      await expect(client.regenerateLastTurn('busy-id')).rejects.toMatchObject({
        code: 'APSIS_AGENT_SESSION_BUSY',
        statusCode: 409,
      })
      expect(fetchCalls).toEqual([
        { action: 'list_turn_versions', sessionId: 'sess-1' },
        { action: 'regenerate_last_turn', sessionId: 'sess-1' },
        { action: 'regenerate_last_turn', sessionId: 'busy-id' },
      ])
    } finally {
      await clientCtx.fiber.dispose()
    }
  })

  it('H4 / H7 / M2 / M3 / M4: enforces tool-turn 409 rejection, awaits memory rollback (with dangling retry recovery & write-order safety), skips retry control messages, and resumes cold sessions', async () => {
    const root = makeTempDir('apsis-regen-hardening-')
    const dshHome = join(root, 'dsh')
    const userHome = join(root, 'home')

    const ctx = new Context()
    const liveAgents = new Map<string, Agent>()
    const liveSessions = new Map<string, Session>()
    const coldSessions = new Map<string, Session>()
    const followupCalls: { sessionId: string; msg: unknown }[] = []

    let failMemoryRollback = false
    let rollbackAttempts = 0

    ctx.provide('sessions', {
      get: (id: string) => liveSessions.get(String(id)),
      list: () => [...liveSessions.values()],
    } as never)
    ctx.provide('agents', {
      get: (id: string) => liveAgents.get(String(id)),
      list: () => [...liveAgents.values()],
    } as never)
    ctx.provide('sessionController', {
      async resolveAgent(sid: SessionId) {
        const clean = String(sid).replace(/^s_/, '')
        const existing = liveAgents.get(clean)
        if (existing) return { agent: existing }
        const cold = coldSessions.get(clean)
        if (!cold) {
          return { error: { code: 'session/not-found', message: `Session "${clean}" not found.` } }
        }
        const resumedAgent = {
          id: cold.id,
          session: cold,
          status: 'idle',
          ctx,
          runMaintenance: async <T>(fn: () => Promise<T>) => fn(),
          followup: (msg: unknown) => {
            followupCalls.push({ sessionId: clean, msg })
          },
        } as unknown as Agent
        liveSessions.set(clean, cold)
        liveAgents.set(clean, resumedAgent)
        return { agent: resumedAgent }
      },
    } as never)
    ctx.provide('apsisMemory' as never, {
      reconcileReplacementEvent: async () => {
        rollbackAttempts += 1
        if (failMemoryRollback) {
          throw new Error('simulated memory rollback failure')
        }
        return { invalidatedItemIds: [] }
      },
    } as never)

    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(Projections)
    ctx.plugin(ApsisAgentProfile, { dshHomeDir: dshHome, userHomeDir: userHome })
    await sleep(40)
    const testSessionData = (
      ctx as unknown as { get(k: 'sessionData'): SessionDataService }
    ).get('sessionData')

    const projSvc = (
      ctx as unknown as {
        sessionProjections: {
          snapshot(session: Session): { values: Record<string, unknown> }
        }
      }
    ).sessionProjections

    const makeMockAgent = (session: Session): Agent => {
      const sid = String(session.id)
      const a = {
        id: session.id,
        session,
        status: 'idle',
        ctx,
        runMaintenance: async <T>(fn: () => Promise<T>) => fn(),
        followup: (msg: unknown) => {
          followupCalls.push({ sessionId: sid, msg })
        },
      } as unknown as Agent
      liveSessions.set(sid, session)
      liveAgents.set(sid, a)
      return a
    }

    try {
      // 1. H7: Trailing turn with tool execution -> `lastTurnHasTools === true` and 409 `APSIS_REGENERATE_TOOL_TURN_FORBIDDEN`!
      const sTool = makeBlankSession('sess-tool-turn', root, 'apsis-task', testSessionData)
      sTool.append('turn/start', { turn: 1 })
      sTool.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '帮我读取 package.json' }],
        }),
        { surfaceOp: 'append' },
      )
      sTool.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { kind: 'model', provider: 'mock', model: 'm' },
            content: [
              {
                type: 'tool-call',
                id: 'call_1',
                name: 'read_file',
                arguments: { path: 'package.json' },
              } as never,
            ],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      sTool.append(
        'tool/result',
        {
          callId: 'call_1',
          name: 'read_file',
          isError: false,
          content: [{ type: 'text', text: '{}' }],
        } as never,
        { surfaceOp: 'append' },
      )
      sTool.append(
        'assistant/message',
        {
          turn: 1,
          step: 2,
          message: createAssistantMessage({
            source: { kind: 'model', provider: 'mock', model: 'm' },
            content: [{ type: 'text', text: '读取完成。' }],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      sTool.append('turn/end', { turn: 1 })
      makeMockAgent(sTool)

      const toolSummary = await ctx.apsisAgentProfile.listTurnVersions('sess-tool-turn')
      expect(toolSummary.lastTurnHasTools).toBe(true)
      expect(projSvc.snapshot(sTool).values[TURN_VERSIONS_PROJECTION_KEY]).toEqual(toolSummary)

      await expect(ctx.apsisAgentProfile.regenerateLastTurn('sess-tool-turn')).rejects.toMatchObject({
        code: 'APSIS_REGENERATE_TOOL_TURN_FORBIDDEN',
        statusCode: 409,
      })
      expect(followupCalls.filter(c => c.sessionId === 'sess-tool-turn')).toHaveLength(0)

      // Pure thinking + text Turn 2 after a tool Turn 1 -> `lastTurnHasTools === false` and succeeds!
      sTool.append('turn/start', { turn: 2 })
      sTool.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '总结一下刚才看到的内容。' }],
        }),
        { surfaceOp: 'append' },
      )
      sTool.append(
        'assistant/message',
        {
          turn: 2,
          step: 1,
          message: createAssistantMessage({
            source: { kind: 'model', provider: 'mock', model: 'm' },
            content: [
              { type: 'thinking', text: '先组织语言……' } as never,
              { type: 'text', text: '这是一个精简的 package.json。' },
            ],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      sTool.append('turn/end', { turn: 2 })

      expect((await ctx.apsisAgentProfile.listTurnVersions('sess-tool-turn')).lastTurnHasTools).toBe(
        false,
      )
      const pureTextRegen = await ctx.apsisAgentProfile.regenerateLastTurn('sess-tool-turn')
      expect(pureTextRegen.lastTurnHasTools).toBe(false)
      expect(pureTextRegen.supersededTurns).toEqual([2])
      expect(followupCalls.filter(c => c.sessionId === 'sess-tool-turn')).toHaveLength(1)

      // 2. M2 ①: If `session.append('user/message', ...)` throws, ZERO `turn-versions` record is written!
      const sAppendFail = makeBlankSession('sess-append-fail', root, 'apsis-chat')
      sAppendFail.append('turn/start', { turn: 1 })
      sAppendFail.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '写失败测试' }],
        }),
        { surfaceOp: 'append' },
      )
      sAppendFail.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { kind: 'model', provider: 'mock', model: 'm' },
            content: [{ type: 'text', text: '原回答' }],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      sAppendFail.append('turn/end', { turn: 1 })
      makeMockAgent(sAppendFail)

      const origAppend = sAppendFail.append.bind(sAppendFail)
      vi.spyOn(sAppendFail, 'append').mockImplementation(((type: unknown, ...rest: unknown[]) => {
        if (type === 'user/message') {
          throw new Error('simulated replacement append failure')
        }
        return (origAppend as (...a: unknown[]) => unknown)(type, ...rest)
      }) as never)

      await expect(ctx.apsisAgentProfile.regenerateLastTurn('sess-append-fail')).rejects.toThrow(
        'simulated replacement append failure',
      )
      const leakedTv = sAppendFail
        .snapshotEvents()
        .filter(ev => pluginRecordOf(ev)?.type === TURN_VERSIONS_PROJECTION_KEY)
      expect(leakedTv).toHaveLength(0)
      expect((await ctx.apsisAgentProfile.listTurnVersions('sess-append-fail')).versions).toEqual([])
      expect(followupCalls.filter(c => c.sessionId === 'sess-append-fail')).toHaveLength(0)

      // 3. H4 + M2 ②: Failed memory rollback aborts BEFORE calling `followup`, leaving a dangling replacement;
      //    retrying `regenerateLastTurn` recovers cleanly without 400 and without duplicate replacement/turn-versions!
      const sRollbackRetry = makeBlankSession('sess-rollback-retry', root, 'apsis-chat')
      sRollbackRetry.append('turn/start', { turn: 1 })
      sRollbackRetry.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '回退失败重试测试' }],
        }),
        { surfaceOp: 'append' },
      )
      sRollbackRetry.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { kind: 'model', provider: 'mock', model: 'm' },
            content: [{ type: 'text', text: '待重试的 v1 回答' }],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      sRollbackRetry.append('turn/end', { turn: 1 })
      makeMockAgent(sRollbackRetry)

      failMemoryRollback = true
      const attemptsBefore = rollbackAttempts
      await expect(ctx.apsisAgentProfile.regenerateLastTurn('sess-rollback-retry')).rejects.toThrow(
        'simulated memory rollback failure',
      )
      expect(rollbackAttempts).toBe(attemptsBefore + 1)
      // H4: LLM was NOT woken on rollback failure!
      expect(followupCalls.filter(c => c.sessionId === 'sess-rollback-retry')).toHaveLength(0)

      // Retry after transient rollback error clears -> M2 dangling recovery succeeds without duplicating events!
      failMemoryRollback = false
      const recovered = await ctx.apsisAgentProfile.regenerateLastTurn('sess-rollback-retry')
      expect(rollbackAttempts).toBe(attemptsBefore + 2)
      expect(recovered.previousVersions).toHaveLength(1)
      expect(recovered.previousVersions[0]?.assistantText).toBe('待重试的 v1 回答')
      expect(recovered.supersededTurns).toEqual([1])
      expect(followupCalls.filter(c => c.sessionId === 'sess-rollback-retry')).toHaveLength(1)
      expect(
        sRollbackRetry
          .snapshotEvents()
          .filter(ev => pluginRecordOf(ev)?.type === TURN_VERSIONS_PROJECTION_KEY),
      ).toHaveLength(1)

      // 4. M3: Skip `source: { kind: 'retry' }` / empty control user/message and clone the real user prompt!
      const sRetryCtrl = makeBlankSession('sess-skip-retry', root, 'apsis-chat')
      sRetryCtrl.append('turn/start', { turn: 1 })
      sRetryCtrl.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '真正的人类提问内容' }],
        }),
        { surfaceOp: 'append' },
      )
      sRetryCtrl.append(
        'user/message',
        createUserMessage({
          source: { kind: 'retry' } as never,
          content: [],
        }),
        { surfaceOp: 'append' },
      )
      sRetryCtrl.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { kind: 'model', provider: 'mock', model: 'm' },
            content: [{ type: 'text', text: '经过 retry 后的回答' }],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      sRetryCtrl.append('turn/end', { turn: 1 })
      makeMockAgent(sRetryCtrl)

      await ctx.apsisAgentProfile.regenerateLastTurn('sess-skip-retry')
      const clonedRepEv = sRetryCtrl
        .snapshotEvents()
        .filter(ev => ev.type === 'user/message')
        .at(-1)
      expect((clonedRepEv?.data as { source?: { kind?: string } }).source?.kind).toBe('user')
      expect(
        ((clonedRepEv?.data as { content?: { text?: string }[] }).content?.[0]?.text ?? ''),
      ).toBe('真正的人类提问内容')

      // 5. M4: Cold persisted session (not in `agents.get()`) transparently resolves via `sessionController.resolveAgent`!
      const sCold = makeBlankSession('sess-cold-regen', root, 'apsis-chat')
      sCold.append('turn/start', { turn: 1 })
      sCold.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '重启前留下的冷会话提问' }],
        }),
        { surfaceOp: 'append' },
      )
      sCold.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { kind: 'model', provider: 'mock', model: 'm' },
            content: [{ type: 'text', text: '重启前的冷回答 v1' }],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      sCold.append('turn/end', { turn: 1 })
      coldSessions.set('sess-cold-regen', sCold)
      expect(liveAgents.has('sess-cold-regen')).toBe(false)

      const coldRes = await ctx.apsisAgentProfile.regenerateLastTurn('sess-cold-regen')
      expect(coldRes.previousVersions).toHaveLength(1)
      expect(coldRes.previousVersions[0]?.assistantText).toBe('重启前的冷回答 v1')
      expect(coldRes.supersededTurns).toEqual([1])
      expect(followupCalls.filter(c => c.sessionId === 'sess-cold-regen')).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
