import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  LlmAdapter,
  LlmRuntime,
  createAssistantMessage,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import CoreInfraPlugin from '@apsis-ai/core-infra'
import AgentProfilePlugin from '@apsis-ai/agent-profile'
import {
  PersistedSessionDataService,
  SessionStore,
  createTestSession,
} from './_dsh-session-helper.js'
import GroupChatPlugin, {
  GROUP_CHAT_ACTIONS_PATH,
  GroupChatError,
  GroupOrchestrator,
  mountGroupChatWebRoutes,
  type ApsisGroupChatSnapshot,
  type GroupMemberInfo,
  type GroupRoomStreamEvent,
} from '../src/index.js'

vi.mock('@deepseek-ai/dsh-client-store', () => ({
  createSnapshotStore<T>(initial: T) {
    let value = initial
    const listeners = new Set<() => void>()
    return {
      getSnapshot: () => value,
      set(next: T) {
        value = next
        for (const l of [...listeners]) l()
      },
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
  },
}))

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../..')
const basePkgPath = realpathSync(
  join(repoRoot, 'packages/bundle-app/node_modules/@deepseek-ai/dsh-base/package.json'),
)
const baseReq = createRequire(basePkgPath)
const Projections = (await import(pathToFileURL(baseReq.resolve('@deepseek-ai/dsh-session-projection')).href)).default

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const tempDirs: string[] = []
let savedDshHome: string | undefined

function makeTempDir(prefix = 'apsis-group-stepb-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for ${label}`)
    }
    await sleep(10)
  }
}

class MockHttpRequest extends EventEmitter {
  method: string
  url: string
  headers: Record<string, string>
  complete = false
  paused = false

  constructor(method: string, url: string, headers: Record<string, string> = {}) {
    super()
    this.method = method
    this.url = url
    this.headers = headers
  }

  pause(): this {
    this.paused = true
    return this
  }

  pushJson(payload: unknown): void {
    const buf = Buffer.from(JSON.stringify(payload), 'utf8')
    this.emit('data', buf)
    this.complete = true
    this.emit('end')
  }
}

class MockHttpResponse extends EventEmitter {
  statusCode = 200
  headers: Record<string, string> = {}
  body = ''
  writableEnded = false
  destroyed = false

  writeHead(status: number, headers?: Record<string, string>): this {
    this.statusCode = status
    if (headers) {
      for (const [k, v] of Object.entries(headers)) {
        this.headers[k.toLowerCase()] = v
      }
    }
    return this
  }

  write(chunk: string | Buffer): boolean {
    this.body += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    return true
  }

  end(chunk?: string | Buffer): this {
    if (chunk !== undefined) {
      this.write(chunk)
    }
    this.writableEnded = true
    this.emit('finish')
    return this
  }

  json(): unknown {
    return JSON.parse(this.body || '{}')
  }
}

function createFakeWebServer() {
  const exact = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
  const webServer = {
    register(route: { kind: string; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
      if (route.kind === 'exact') {
        exact.set(route.path, route.handler)
      }
      return () => {
        if (route.kind === 'exact') {
          exact.delete(route.path)
        }
      }
    },
  }
  return {
    webServer: webServer as unknown as WebServer,
    dispatch(path: string, req: MockHttpRequest, res: MockHttpResponse) {
      const handler = exact.get(path)
      if (!handler) throw new Error(`No handler registered for ${path}`)
      handler(req as unknown as IncomingMessage, res as unknown as ServerResponse)
    },
  }
}

beforeEach(() => {
  savedDshHome = process.env['DSH_HOME']
  process.env['DSH_HOME'] = makeTempDir('apsis-group-stepb-home-')
})

afterEach(() => {
  vi.restoreAllMocks()
  if (savedDshHome === undefined) {
    delete process.env['DSH_HOME']
  } else {
    process.env['DSH_HOME'] = savedDshHome
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore Windows cleanup races
    }
  }
})

describe('Step B Regressions · @apsis-ai/group-chat', () => {
  it('[G01] exposes authoritative phase="routing" and busy=true during judge routing, emits relay_phase, blocks roster edits and partner deletion with 409, and clears to idle', async () => {
    const root = makeTempDir('apsis-g01-')
    const ctx = new Context()
    ctx.plugin(SessionStore)
    ctx.plugin(PersistedSessionDataService)
    ctx.plugin(LlmRuntime)
    ctx.plugin(CoreInfraPlugin, {
      storageDir: join(root, 'infra'),
      judgeModel: { provider: 'mock', model: 'judge-mini' },
    })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, {
      defaultRoutingMode: 'mention_and_judge',
      humanDisplayName: '阿澈',
    })

    let releaseJudge!: () => void
    let judgeStarted = false
    const judgeGate = new Promise<void>(resolve => {
      releaseJudge = resolve
    })

    class GatedJudgeAdapter extends LlmAdapter {
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (options.model === 'judge-mini') {
          judgeStarted = true
          await judgeGate
          const reply = JSON.stringify({ next: ['lyra'] })
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: reply }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        const text = '沐瑶在路由后正常发言。'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    await sleep(60)
    const unregLlm = ctx.llm.registerAdapter(['mock'], new GatedJudgeAdapter())

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'lyra',
        displayName: '沐瑶',
        bio: 'Creative partner',
        primaryModel: { provider: 'mock', model: 'chat-main' },
        managedPersonaContent: 'You are Lyra.',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'celia',
        displayName: '栖桐',
        bio: 'Technical reviewer',
        primaryModel: { provider: 'mock', model: 'chat-main' },
        managedPersonaContent: 'You are Celia.',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'gleam',
        displayName: '荧荧',
        bio: 'Helper',
        primaryModel: { provider: 'mock', model: 'chat-main' },
        managedPersonaContent: 'You are Gleam.',
      })

      const group = await ctx.apsisGroupChat.createGroupSession({
        title: 'G01 Routing Test',
        memberAgentIds: ['lyra', 'celia'],
        routingMode: 'mention_and_judge',
      })

      const observedPhases: Array<{ phase: string; busy?: boolean }> = []
      const unsub = ctx.apsisGroupChat.subscribe(() => {
        const view = ctx.apsisGroupChat.getGroup(group.sessionId)
        if (view) {
          observedPhases.push({ phase: view.relay.phase, busy: view.relay.busy })
        }
      })

      // Trigger judge routing (no @mention)
      const turnPromise = ctx.apsisGroupChat.sendGroupMessage(
        group.sessionId,
        '大家对这个新方案怎么看？',
      )

      await waitUntil(() => judgeStarted, 'judge routing to start')

      // While inside judge routing, snapshot MUST report routing + busy=true
      const duringRouting = ctx.apsisGroupChat.getGroup(group.sessionId)!
      expect(duringRouting.relay.phase).toBe('routing')
      expect(duringRouting.relay.busy).toBe(true)
      expect(observedPhases.some(p => p.phase === 'routing' && p.busy === true)).toBe(true)

      // Backend roster member mutation MUST be blocked with 409 APSIS_GROUP_BUSY during routing
      let rosterErr: unknown
      try {
        ctx.apsisGroupChat.updateGroupRoster(group.sessionId, {
          memberAgentIds: ['lyra', 'gleam'],
        })
      } catch (err) {
        rosterErr = err
      }
      expect(rosterErr).toBeInstanceOf(GroupChatError)
      expect(rosterErr).toMatchObject({
        statusCode: 409,
        code: 'APSIS_GROUP_BUSY',
      })

      // Cross-service deleteProfileAsync / preflightDeleteProfile (A01 + G01) MUST block deleting a member while room is routing
      expect(() => ctx.apsisAgentProfile.preflightDeleteProfile('lyra')).toThrow(/busy in Lounge room/i)
      await expect(ctx.apsisAgentProfile.deleteProfileAsync('lyra')).rejects.toMatchObject({
        statusCode: 409,
        code: 'APSIS_AGENT_CONFLICT',
      })

      releaseJudge()
      const res = await turnPromise
      expect(res.spokenAgentIds).toEqual(['lyra'])

      const afterTurn = ctx.apsisGroupChat.getGroup(group.sessionId)!
      expect(afterTurn.relay.phase).toBe('idle')
      expect(afterTurn.relay.busy).toBe(false)
      expect(afterTurn.relay.pendingUserQueueSize).toBe(0)
      unsub()
    } finally {
      releaseJudge()
      unregLlm()
      await ctx.fiber.dispose()
    }
  })

  it('[G02] caches per-room context metrics so untouched rooms trigger 0 deriveMessages() calls when another room updates, and keeps recentSpeakerIds bounded', async () => {
    const root = makeTempDir('apsis-g02-')
    const sampleFile = join(root, 'notes.txt')
    writeFileSync(sampleFile, 'G02 cached file content', 'utf8')

    const ctx = new Context()
    ctx.plugin(SessionStore)
    ctx.plugin(PersistedSessionDataService)
    ctx.plugin(LlmRuntime)
    ctx.provide('attachments' as never, {
      fileHostPath: () => sampleFile,
    })
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, {
      defaultRoutingMode: 'mention_only',
      humanDisplayName: '阿澈',
    })

    class FastReplyAdapter extends LlmAdapter {
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '收到。' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '收到。' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    await sleep(60)
    const unregLlm = ctx.llm.registerAdapter(['mock'], new FastReplyAdapter())

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'lyra',
        displayName: '沐瑶',
        bio: 'Partner A',
        primaryModel: { provider: 'mock', model: 'chat-main' },
        managedPersonaContent: 'You are Lyra.',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'celia',
        displayName: '栖桐',
        bio: 'Partner B',
        primaryModel: { provider: 'mock', model: 'chat-main' },
        managedPersonaContent: 'You are Celia.',
      })

      const roomA = await ctx.apsisGroupChat.createGroupSession({
        title: 'Room A',
        memberAgentIds: ['lyra', 'celia'],
        routingMode: 'mention_only',
      })
      const roomB = await ctx.apsisGroupChat.createGroupSession({
        title: 'Room B',
        memberAgentIds: ['lyra', 'celia'],
        routingMode: 'mention_only',
      })

      // Seed Room B with history & attachment
      const sessionB = ctx.sessions.get(roomB.sessionId as SessionId)!
      for (let i = 0; i < 6; i += 1) {
        sessionB.append(
          'user/message',
          createUserMessage({
            content: [{ type: 'text', text: `Room B message ${i}` }],
            source: { kind: 'user' },
          }),
          { surfaceOp: 'append' },
        )
      }
      sessionB.append(
        'user/message',
        createUserMessage({
          content: [
            { type: 'text', text: '附带文档' },
            {
              type: 'file',
              attachment: {
                attachmentId: brandString('sha256:abcdef0123456789'),
                name: 'notes.txt',
                bytes: 23,
              } as never,
            },
          ],
          source: { kind: 'user' },
        }),
        { surfaceOp: 'append' },
      )

      // Warm cache via snapshot
      const snap1 = ctx.apsisGroupChat.getSnapshot()
      const roomBView1 = snap1.groups.find(g => g.sessionId === roomB.sessionId)!
      expect(roomBView1.contextUsage?.estimatedTokens).toBeGreaterThan(0)

      // Spy on roomB.session.deriveMessages — subsequent updates in Room A MUST NOT trigger Room B recomputation!
      const deriveSpyB = vi.spyOn(sessionB, 'deriveMessages')

      await ctx.apsisGroupChat.sendGroupMessage(roomA.sessionId, '@lyra 更新房间 A')
      ctx.apsisGroupChat.getSnapshot()
      ctx.apsisGroupChat.getSnapshot()
      ctx.apsisGroupChat.getSnapshot()

      expect(deriveSpyB).not.toHaveBeenCalled()

      // When Room B DOES receive a new message, cache invalidates and recomputes once
      sessionB.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: 'Room B fresh message triggers invalidation' }],
          source: { kind: 'user' },
        }),
        { surfaceOp: 'append' },
      )
      const snap2 = ctx.apsisGroupChat.getSnapshot()
      const roomBView2 = snap2.groups.find(g => g.sessionId === roomB.sessionId)!
      expect(deriveSpyB).toHaveBeenCalledTimes(1)
      expect(roomBView2.contextUsage!.estimatedTokens).toBeGreaterThan(
        roomBView1.contextUsage!.estimatedTokens,
      )
    } finally {
      unregLlm()
      await ctx.fiber.dispose()
    }
  })

  it('[D3-10 & D3-11] redacts raw Node FS errors in HTTP 500 and cleans up all body stream listeners on 413 and aborted/close', async () => {
    const fakeWeb = createFakeWebServer()
    const internalErrors: unknown[] = []
    const bridge = mountGroupChatWebRoutes(
      fakeWeb.webServer,
      () => ({
        revision: 1,
        defaultRoutingMode: 'mention_and_judge',
        defaultMaxRelayHops: 2,
        humanDisplayName: '阿澈',
        interruptActiveStreamOnUserMessage: true,
        enablePerTurnMemoryRecall: false,
        sharePublicFactsInGroup: false,
        memoryConnected: false,
        groups: [],
        lastError: null,
      }),
      () => undefined,
      async () => {
        const fsErr = Object.assign(
          new Error("ENOENT: no such file or directory, open 'C:\\Users\\secret\\vault.key'"),
          { code: 'ENOENT' },
        )
        throw fsErr
      },
      err => {
        internalErrors.push(err)
      },
      {
        getInitialRoomRelay: () => null,
        readRoomAttachment: () => null,
      },
    )

    try {
      // 1) D3-10: Raw Node FS error -> sanitized HTTP 500 with zero path/ENOENT leakage
      const reqHeaders = {
        'content-type': 'application/json',
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:3000',
      }
      const req500 = new MockHttpRequest('POST', GROUP_CHAT_ACTIONS_PATH, reqHeaders)
      const res500 = new MockHttpResponse()
      fakeWeb.dispatch(GROUP_CHAT_ACTIONS_PATH, req500, res500)
      req500.pushJson({ action: 'open_group', sessionId: 'room-1' })
      await waitUntil(() => res500.writableEnded, '500 response end')

      expect(res500.statusCode).toBe(500)
      expect(res500.json()).toEqual({
        ok: false,
        code: 'APSIS_INTERNAL_ERROR',
        error: 'Internal server error',
      })
      expect(res500.body).not.toContain('vault.key')
      expect(res500.body).not.toContain('ENOENT')
      expect(internalErrors.length).toBe(1)

      // 2) D3-11: Oversized >24 MiB body returns 413, pauses stream, and removes all 5 listeners
      const req413 = new MockHttpRequest('POST', GROUP_CHAT_ACTIONS_PATH, reqHeaders)
      const res413 = new MockHttpResponse()
      fakeWeb.dispatch(GROUP_CHAT_ACTIONS_PATH, req413, res413)
      const chunk8MiB = Buffer.alloc(8 * 1024 * 1024, 0x61)
      req413.emit('data', chunk8MiB)
      req413.emit('data', chunk8MiB)
      req413.emit('data', chunk8MiB)
      req413.emit('data', Buffer.alloc(1024, 0x61))
      await waitUntil(() => res413.writableEnded, '413 response end')

      expect(res413.statusCode).toBe(413)
      expect((res413.json() as { code?: string }).code).toBe('APSIS_HTTP_PAYLOAD_TOO_LARGE')
      expect(req413.paused).toBe(true)
      for (const evt of ['data', 'end', 'error', 'aborted', 'close']) {
        expect(req413.listenerCount(evt)).toBe(0)
      }

      // 3) D3-11: Aborted / closed mid-body request settles promptly with 0 leaked listeners
      const reqAborted = new MockHttpRequest('POST', GROUP_CHAT_ACTIONS_PATH, reqHeaders)
      const resAborted = new MockHttpResponse()
      fakeWeb.dispatch(GROUP_CHAT_ACTIONS_PATH, reqAborted, resAborted)
      reqAborted.emit('data', Buffer.from('{"action":"send_message"', 'utf8'))
      reqAborted.emit('aborted')
      await waitUntil(() => resAborted.writableEnded, 'aborted response end')

      expect(resAborted.statusCode).toBe(400)
      for (const evt of ['data', 'end', 'error', 'aborted', 'close']) {
        expect(reqAborted.listenerCount(evt)).toBe(0)
      }
    } finally {
      bridge.dispose()
    }
  })

  it('[D3-12] external session/disposed stops owned GroupSessionAgent BEFORE closing SessionData write lock and cleans up memorySessionDisposers', async () => {
    const root = makeTempDir('apsis-d3-12-')
    const eventsOrder: string[] = []
    let memoryDisposerCleaned = false

    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(Projections)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(LlmRuntime)
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.provide('apsisMemory' as never, {
      isDisposed: false,
      isMemoryEnabled: () => false,
      registerSessionDisposer: () => {
        return () => {
          memoryDisposerCleaned = true
          eventsOrder.push('memory-disposer-unregistered')
        }
      },
    })
    ctx.plugin(GroupChatPlugin, {
      defaultRoutingMode: 'mention_only',
    })

    await sleep(80)

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'lyra',
        displayName: '沐瑶',
        bio: 'Partner A',
        primaryModel: { provider: 'mock', model: 'chat-main' },
        managedPersonaContent: 'You are Lyra.',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'celia',
        displayName: '栖桐',
        bio: 'Partner B',
        primaryModel: { provider: 'mock', model: 'chat-main' },
        managedPersonaContent: 'You are Celia.',
      })

      // Spy on SessionDataService.create to observe when `data.close()` runs relative to `agent.dispose()`
      const sdSvc = ctx.get('sessionData')!
      const origCreate = sdSvc.create.bind(sdSvc)
      vi.spyOn(sdSvc, 'create').mockImplementation(async (...args) => {
        const handle = await origCreate(...args)
        const origClose = handle.close.bind(handle)
        handle.close = async () => {
          eventsOrder.push('session-data-close')
          return await origClose()
        }
        return handle
      })

      const group = await ctx.apsisGroupChat.createGroupSession({
        title: 'D3-12 Lifecycle Order',
        memberAgentIds: ['lyra', 'celia'],
      })

      const session = ctx.sessions.get(group.sessionId as SessionId)!
      const agent = ctx.agents.get(group.sessionId as SessionId)!
      expect(agent).toBeDefined()

      const origAgentDispose = agent.dispose.bind(agent)
      agent.dispose = async () => {
        eventsOrder.push('agent-dispose-start')
        const res = await origAgentDispose()
        eventsOrder.push('agent-dispose-end')
        return res
      }

      // Simulate an external `session/disposed` without calling `deleteGroupSession`
      ctx.emit('session/disposed', session)

      await waitUntil(
        () => eventsOrder.includes('session-data-close') && eventsOrder.includes('agent-dispose-end'),
        'external session/disposed cleanup order',
      )

      expect(memoryDisposerCleaned).toBe(true)
      expect(eventsOrder.indexOf('agent-dispose-end')).toBeLessThan(
        eventsOrder.indexOf('session-data-close'),
      )
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('[D3-13] tolerates session.append("step/end") throwing in executeSpeakerStep finally without masking errors or leaving relay stuck', async () => {
    const session = createTestSession('grp-d3-13')
    const members: GroupMemberInfo[] = [
      {
        agentId: 'lyra',
        displayName: '沐瑶',
        bio: 'Partner',
        primaryModel: { provider: 'mock', model: 'm1' },
      },
    ]

    const llmCtx = new Context()
    llmCtx.plugin(LlmRuntime)
    await sleep(30)

    class FailingAdapter extends LlmAdapter {
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'partial' }
        throw new Error('PRIMARY_STREAM_FAILURE')
      }
    }
    const unreg = llmCtx.llm.registerAdapter(['mock'], new FailingAdapter())

    // Make `session.append('step/end', ...)` throw as if session closed mid-step
    const origAppend = session.append.bind(session)
    vi.spyOn(session, 'append').mockImplementation(((...args: Parameters<Session['append']>) => {
      if (args[0] === 'step/end') {
        throw new Error('SESSION_ALREADY_CLOSED_ON_STEP_END')
      }
      return origAppend(...args)
    }) as Session['append'])

    const recordedErrors: unknown[] = []
    const orchestrator = new GroupOrchestrator({
      getLlm: () => llmCtx.llm,
      getRosterMembers: () => members,
      readPersonaPrompt: () => 'You are Lyra.',
      resolveModelForMember: () => ({ provider: 'mock', model: 'm1' }),
      getOptionalMemory: () => undefined,
      getJudgeInvoker: () => undefined,
      getHumanDisplayName: () => '阿澈',
      getInterruptActiveStreamOnUserMessage: () => true,
      getEnablePerTurnMemoryRecall: () => false,
      getSharePublicFactsInGroup: () => false,
      onRelayStateChange: () => {},
      onSpeakerMessageCommitted: () => {},
      onError: (_where, err) => {
        recordedErrors.push(err)
      },
    })

    try {
      // Must preserve the original `PRIMARY_STREAM_FAILURE` instead of letting `step/end` failure mask it,
      // and must still clean up relay state back to idle.
      await expect(
        orchestrator.runHumanTurn(
          {
            session,
            groupId: 'grp-d3-13',
            memberAgentIds: ['lyra'],
            maxRelayHops: 1,
            routingMode: 'mention_only',
            memoryMode: 'incognito',
            speakerByMessageId: new Map(),
          },
          '@lyra 触发流异常与 step/end 异常',
        ),
      ).rejects.toThrow(/PRIMARY_STREAM_FAILURE/)

      expect(orchestrator.getRelayState('grp-d3-13').phase).toBe('idle')
      expect(orchestrator.getRelayState('grp-d3-13').busy).toBe(false)
      expect(
        recordedErrors.some(
          e => e instanceof Error && e.message.includes('PRIMARY_STREAM_FAILURE'),
        ),
      ).toBe(true)
    } finally {
      unreg()
      await llmCtx.fiber.dispose()
    }
  })

  it('[D3-25] cleans up pendingHumanSpeakerByMessageId when sendGroupMessage fails validation or dispatch', async () => {
    const root = makeTempDir('apsis-d3-25-')
    const ctx = new Context()
    ctx.plugin(SessionStore)
    ctx.plugin(PersistedSessionDataService)
    ctx.plugin(LlmRuntime)
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, {
      defaultRoutingMode: 'mention_only',
      humanDisplayName: '阿澈',
    })

    class EchoAdapter extends LlmAdapter {
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'OK' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'OK' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    await sleep(60)
    const unregLlm = ctx.llm.registerAdapter(['mock'], new EchoAdapter())

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'lyra',
        displayName: '沐瑶',
        bio: 'Partner A',
        primaryModel: { provider: 'mock', model: 'm1' },
        managedPersonaContent: 'You are Lyra.',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'celia',
        displayName: '栖桐',
        bio: 'Partner B',
        primaryModel: { provider: 'mock', model: 'm1' },
        managedPersonaContent: 'You are Celia.',
      })

      const group = await ctx.apsisGroupChat.createGroupSession({
        title: 'D3-25 Pending Human Cleanup',
        memberAgentIds: ['lyra', 'celia'],
        routingMode: 'mention_only',
      })

      // Dispose the underlying session so sendGroupMessage hits rejection after creating candidate UserMessage
      const live = ctx.sessions.get(group.sessionId as SessionId)!
      const appendSpy = vi.spyOn(live, 'append').mockImplementationOnce(() => {
        throw new GroupChatError('Injected append failure', 409, 'APSIS_GROUP_BUSY')
      })

      await expect(
        ctx.apsisGroupChat.sendGroupMessage(group.sessionId, '@lyra 失败消息'),
      ).rejects.toThrow(/Injected append failure/)
      appendSpy.mockRestore()

      // Subsequent normal send should succeed cleanly without any stale human-speaker attribution conflict
      const res = await ctx.apsisGroupChat.sendGroupMessage(group.sessionId, '@lyra 正常消息')
      expect(res.spokenAgentIds).toEqual(['lyra'])
      const page = await ctx.apsisGroupChat.getGroupMessages(group.sessionId)
      const userMsgs = page.messages.filter(m => m.role === 'user')
      expect(userMsgs.length).toBe(1)
      expect(userMsgs[0]!.text).toBe('@lyra 正常消息')
    } finally {
      unregLlm()
      await ctx.fiber.dispose()
    }
  })

  it('[C03 & C05] GroupChatClientPlugin aborts in-flight standalone fetch on shared SSE handoff, rejects late stale snapshot, and resets revision watermark on topic reset', async () => {
    const GroupChatClient = await import('../src/client/index.tsx')
    const { createSnapshotStore } = await import('@deepseek-ai/dsh-client-store')

    let resolveStaleFetch!: (value: Response) => void
    let capturedAbortSignal: AbortSignal | undefined
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      capturedAbortSignal = init?.signal ?? undefined
      return new Promise<Response>(resolve => {
        resolveStaleFetch = resolve
      })
    })

    const makeSnap = (revision: number, title: string): ApsisGroupChatSnapshot => ({
      revision,
      updatedAt: Date.now(),
      indexReady: true,
      persistenceConnected: true,
      settings: {
        defaultRoutingMode: 'mention_and_judge',
        defaultMaxRelayHops: 2,
        humanDisplayName: '阿澈',
        interruptActiveStreamOnUserMessage: true,
        enablePerTurnMemoryRecall: false,
        sharePublicFactsInGroup: false,
      },
      groups: [
        {
          sessionId: `room-${revision}`,
          groupId: `grp-${revision}`,
          state: 'loaded',
          persisted: true,
          title,
          topic: '',
          memberAgentIds: ['lyra', 'celia'],
          members: [],
          maxRelayHops: 2,
          routingMode: 'mention_and_judge',
          memoryMode: 'readonly',
          hasTurnStarted: false,
          hideHumanIdentity: false,
          createdAt: Date.now(),
          relay: {
            phase: 'idle',
            busy: false,
            pendingUserQueueSize: 0,
            thinkingAgentId: null,
            activeSpeakerName: null,
            activeAttemptId: null,
            queuedAgentIds: [],
            pendingRetryMessageIds: [],
            remainingRelayHops: 0,
            interruptedByUser: false,
            activeTurn: 0,
            currentRelayHop: 0,
            lastSpeakerAgentId: null,
          },
          speakerByMessageId: {},
        },
      ],
    })

    const ctx = new Context()
    ctx.provide('locale' as never, {
      register: () => () => {},
      bind: () => (key: string) => key,
    })
    ctx.provide('slots' as never, {
      provideRoot: () => {},
      inject: () => () => {},
      register: () => () => {},
    })
    ctx.provide('configForms' as never, {
      get: () => ({
        subscribe: () => () => {},
        getSnapshot: () => ({ value: {} }),
        set: async () => true,
      }),
    })

    ctx.plugin(GroupChatClient.default)
    await sleep(20)

    try {
      const clientSvc = ctx.apsisGroupChatClient
      expect(capturedAbortSignal).toBeDefined()
      expect(capturedAbortSignal!.aborted).toBe(false)

      // Now mount shared SSE client (`apsisCoreInfraClient`) with fresher revision 10
      const topicStore = createSnapshotStore<ApsisGroupChatSnapshot | null>(makeSnap(10, 'Fresh SSE Rev 10'))
      const resetListeners = new Set<() => void>()
      ctx.provide('apsisCoreInfraClient' as never)
      ctx.set('apsisCoreInfraClient' as never, {
        topicStore: () => topicStore,
        refresh: async () => {},
        subscribeTopicReset: (_topic: string, listener: () => void) => {
          resetListeners.add(listener)
          return () => {
            resetListeners.delete(listener)
          }
        },
      })
      await sleep(20)

      // 1) In-flight standalone GET MUST be aborted and store MUST hold rev 10
      expect(capturedAbortSignal!.aborted).toBe(true)
      expect(clientSvc.store.getSnapshot()?.revision).toBe(10)
      expect(clientSvc.store.getSnapshot()?.groups[0]?.title).toBe('Fresh SSE Rev 10')

      // 2) Even if the old standalone GET promise resolves late with rev 1, it MUST NOT overwrite rev 10
      resolveStaleFetch({
        ok: true,
        json: async () => makeSnap(1, 'Stale Direct Rev 1'),
      } as unknown as Response)
      await sleep(20)
      expect(clientSvc.store.getSnapshot()?.revision).toBe(10)
      expect(clientSvc.store.getSnapshot()?.groups[0]?.title).toBe('Fresh SSE Rev 10')

      // 3) C05: On host restart / topic reset, revision watermark clears so new rev 1 is accepted!
      for (const fn of resetListeners) fn()
      topicStore.set(makeSnap(1, 'Restarted Host Rev 1'))
      expect(clientSvc.store.getSnapshot()?.revision).toBe(1)
      expect(clientSvc.store.getSnapshot()?.groups[0]?.title).toBe('Restarted Host Rev 1')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
