import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import ApsisMemory from '@apsis-ai/memory'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import LlmRuntime, {
  LlmAdapter,
  createAssistantMessage,
  createUserMessage,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import ApsisBtw, {
  APSIS_SESSION_DELETED_EVENT,
  BTW_ACTIONS_PATH,
  BtwError,
  createBtwForkSession,
} from '../src/index.js'

const baseReq = createRequire(
  realpathSync(
    join(
      dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
      '../../bundle-app/node_modules/@deepseek-ai/dsh-base/package.json',
    ),
  ),
)

async function importDshBaseModule<T = any>(pkgName: string): Promise<T> {
  return (await import(pathToFileURL(baseReq.resolve(pkgName)).href)) as T
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

const tempDirs: string[] = []
function makeSandbox(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), `apsis-btw-stepb-${prefix}-`))
  tempDirs.push(d)
  return d
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Ignore transient Windows handle lag
    }
  }
})

async function bootRealBtwHost(sandbox: string, options?: { readonly withMemory?: boolean }) {
  const { default: AgentLoop } = await importDshBaseModule('@deepseek-ai/dsh-agent-loop')
  const { default: SessionProjectionRegistry } = await importDshBaseModule(
    '@deepseek-ai/dsh-session-projection',
  )
  const { default: SystemPrompt } = await importDshBaseModule('@deepseek-ai/dsh-system-prompt')
  const { default: ToolRuntime } = await importDshBaseModule('@deepseek-ai/dsh-tools')
  const NativeToolRegistry = await importDshBaseModule('@deepseek-ai/dsh-tool-registry-native')
  const root = new Context()
  const requests: GenerateOptions[] = []
  let replyCounter = 0

  await root.plugin(LlmRuntime)
  await root.plugin(SessionStore)
  await root.plugin(MemorySessionDataService)
  await root.plugin(SessionProjectionRegistry)
  await root.plugin(SystemPrompt, {})
  await root.plugin(ToolRuntime)
  await root.plugin(NativeToolRegistry)
  await root.plugin(AgentRegistry)
  await root.plugin(AgentLoop, {})

  class MockAdapter extends LlmAdapter {
    override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
      return Promise.resolve({ provider, id: model, name: model })
    }
    async *stream(req: GenerateOptions): AsyncIterable<StreamChunk> {
      requests.push(req)
      replyCounter += 1
      const text = `回复 #${String(replyCounter)}`
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 16, outputTokens: 6 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.effect(() => root.llm.registerAdapter(['mock'], new MockAdapter()))

  root.plugin(ApsisCoreInfra, {
    storageDir: join(sandbox, 'storages'),
    yieldCooldownMs: 0,
  })

  if (options?.withMemory) {
    root.plugin(ApsisMemory, {
      memoryRootDir: join(sandbox, 'memory'),
      externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
      externalModelsCacheDir: join(sandbox, 'cache', 'models'),
      defaultAgentId: 'agent_alpha',
      embedding: { mode: 'disabled' },
      autoDreamOnIdle: false,
    })
  }

  const btwFork = root.plugin(ApsisBtw, {
    storageDir: join(sandbox, 'storages'),
  })

  await sleep(60)
  return { root, btwFork, requests }
}

describe('Step B Audit Regressions (@apsis-ai/btw)', () => {
  it('Y01: promoted formal session survives hot-unload of @apsis-ai/btw and continues running turns on real AgentLoop', async () => {
    const sandbox = makeSandbox('y01')
    const { root, btwFork, requests } = await bootRealBtwHost(sandbox)

    try {
      // Create parent session with 1 completed turn
      const parentHandle = await root.agents.create({
        sessionId: brandString<SessionId>('y01-parent'),
        meta: { cwd: sandbox },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      parentHandle.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '主会话第一轮' }],
        }),
      )
      await parentHandle.agent.whenIdle()

      // Create TWO /btw branches: branchPromoted will be promoted; branchTemp stays unpromoted
      const promotedCreated = await root.apsisBtw.createBranch('y01-parent', '需要转正的支线问题')
      const promotedSid = brandString<SessionId>(promotedCreated.branch.sessionId)
      await root.agents.get(promotedSid)!.whenIdle()

      const tempCreated = await root.apsisBtw.createBranch('y01-parent', '临时未转正支线')
      const tempSid = brandString<SessionId>(tempCreated.branch.sessionId)
      await root.agents.get(tempSid)!.whenIdle()

      // Promote the first branch
      const promotedRes = await root.apsisBtw.promoteBranch(promotedSid)
      expect(promotedRes.branch.promoted).toBe(true)

      // Hot-unload `@apsis-ai/btw` plugin!
      await btwFork.dispose()
      await sleep(50)

      // 1. Unpromoted branch MUST be disposed cleanly on plugin unload
      expect(root.agents.get(tempSid)).toBeUndefined()
      expect(root.sessions.get(tempSid)).toBeUndefined()

      // 2. Promoted formal session AND parent session MUST stay 100% alive in real AgentLoop!
      const livePromoted = root.agents.get(promotedSid)
      expect(livePromoted).toBeDefined()
      expect(root.sessions.get(promotedSid)).toBeDefined()
      expect(root.agents.get(parentHandle.agent.id)).toBeDefined()

      // 3. Promoted formal session MUST still complete a brand-new conversation turn after btw unload!
      const reqCountBefore = requests.length
      livePromoted!.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '插件卸载后在已转正会话里继续对话' }],
        }),
      )
      await livePromoted!.whenIdle()
      expect(requests.length).toBe(reqCountBefore + 1)
    } finally {
      await root.fiber.dispose()
    }
  })

  it('Y02: without apsisMemory, deleteBranch purges authoritative disk persistence (no resurrection) and fails explicitly preserving index when persistence is unavailable or non-deletable', async () => {
    const sandbox = makeSandbox('y02')
    const { root } = await bootRealBtwHost(sandbox, { withMemory: false })

    try {
      const parentHandle = await root.agents.create({
        sessionId: brandString<SessionId>('y02-parent'),
        meta: { cwd: sandbox },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      parentHandle.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '主会话上下文' }],
        }),
      )
      await parentHandle.agent.whenIdle()

      const created = await root.apsisBtw.createBranch('y02-parent', '无记忆插件时的删除验证')
      const sid = created.branch.sessionId
      await root.agents.get(brandString<SessionId>(sid))!.whenIdle()

      // Case A: NO sessionPersistence mounted -> deleteBranch MUST reject 503 AND preserve index!
      await expect(root.apsisBtw.deleteBranch(sid)).rejects.toMatchObject({
        statusCode: 503,
        code: 'APSIS_BTW_DELETE_UNAVAILABLE',
      })
      expect(root.apsisBtw.getSnapshot().branches.some(b => b.sessionId === sid)).toBe(true)

      // Case B: Non-deletable persistence (returns snapshot WITHOUT location.path and NO delete()) -> MUST reject 503 & preserve index!
      const childSession = root.sessions.get(brandString<SessionId>(sid))!
      const nonDeletableFork = await root.plugin(child => {
        child.provide('sessionPersistence', {
          list: async () => [{ header: childSession.header }],
          stat: async (id: SessionId) =>
            String(id) === sid ? { header: childSession.header, revision: 'r1' } : undefined,
          flush: async () => {},
        } as unknown as Context['sessionPersistence'])
      })
      await expect(root.apsisBtw.deleteBranch(sid)).rejects.toMatchObject({
        statusCode: 503,
        code: 'APSIS_BTW_DELETE_UNAVAILABLE',
      })
      expect(root.apsisBtw.getSnapshot().branches.some(b => b.sessionId === sid)).toBe(true)
      await nonDeletableFork.dispose()

      // Case C: Real file-backed persistence -> deleteBranch deletes disk directory, emits `apsis-session/deleted`, and reconcile does NOT resurrect!
      const persistedDir = join(sandbox, 'persisted-sessions', sid)
      const persistedLogFile = join(persistedDir, 'events.jsonl')
      mkdirSync(persistedDir, { recursive: true })
      writeFileSync(persistedLogFile, '{"type":"header"}\n', 'utf8')
      const savedEvents = [...childSession.snapshotEvents()]

      const fileBackedFork = await root.plugin(child => {
        child.provide('sessionPersistence', {
          list: async () => (existsSync(persistedLogFile) ? [{ header: childSession.header }] : []),
          stat: async (id: SessionId) =>
            String(id) === sid && existsSync(persistedLogFile)
              ? {
                  header: childSession.header,
                  revision: 'r1',
                  location: { kind: 'file', path: persistedLogFile },
                }
              : undefined,
          flush: async () => {},
        } as unknown as Context['sessionPersistence'])
        child.provide('sessionQuery', {
          observeSession: async (id: SessionId) => {
            if (String(id) !== sid || !existsSync(persistedLogFile)) throw new Error('not found')
            return {
              header: childSession.header,
              events: savedEvents,
              inheritedEventCount: Number(childSession.inheritedEventCount),
              [Symbol.dispose]: () => {},
            }
          },
        } as unknown as Context['sessionQuery'])
      })

      const deletedEvents: string[] = []
      ;(root as unknown as { on(e: string, cb: (id: string) => void): () => void }).on(
        APSIS_SESSION_DELETED_EVENT,
        id => deletedEvents.push(String(id)),
      )

      const delRes = await root.apsisBtw.deleteBranch(sid)
      expect(delRes.ok).toBe(true)
      expect(existsSync(persistedLogFile)).toBe(false)
      expect(existsSync(persistedDir)).toBe(false)
      expect(deletedEvents).toContain(sid)
      expect(root.apsisBtw.getSnapshot().branches.some(b => b.sessionId === sid)).toBe(false)

      // Rescanning persistence MUST NOT resurrect the deleted branch!
      await root.apsisBtw.reconcileWithPersistence()
      expect(root.apsisBtw.getSnapshot().branches.some(b => b.sessionId === sid)).toBe(false)

      await fileBackedFork.dispose()
    } finally {
      await root.fiber.dispose()
    }
  })

  it('Y03: failed disk deletion after live detach (session/disposed -> api-session/removed) preserves btw branch index until permanent deletion commits', async () => {
    const sandbox = makeSandbox('y03')
    const { root } = await bootRealBtwHost(sandbox, { withMemory: true })

    // Mirror DSH `dsh-api-session-controller`'s real `session/disposed -> api-session/removed` forwarding!
    let apiRemovedCount = 0
    let apsisDeletedCount = 0
    root.on('session/disposed', session => {
      ;(root as unknown as { emit(e: string, sid: SessionId): void }).emit(
        'api-session/removed',
        session.id,
      )
    })
    ;(root as unknown as { on(e: string, cb: (sid: string) => void): () => void }).on(
      'api-session/removed',
      () => {
        apiRemovedCount += 1
      },
    )
    ;(root as unknown as { on(e: string, cb: (sid: string) => void): () => void }).on(
      APSIS_SESSION_DELETED_EVENT,
      () => {
        apsisDeletedCount += 1
      },
    )

    try {
      const parentHandle = await root.agents.create({
        sessionId: brandString<SessionId>('y03-parent'),
        meta: { cwd: sandbox },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      parentHandle.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '父会话轮次' }],
        }),
      )
      await parentHandle.agent.whenIdle()

      const created = await root.apsisBtw.createBranch('y03-parent', '测试落盘失败保护索引')
      const sid = created.branch.sessionId
      await root.agents.get(brandString<SessionId>(sid))!.whenIdle()

      const branchSession = root.sessions.get(brandString<SessionId>(sid))!
      const persistedDir = join(sandbox, 'y03-persisted', sid)
      const persistedFile = join(persistedDir, 'events.jsonl')
      mkdirSync(persistedDir, { recursive: true })
      writeFileSync(persistedFile, '{"type":"header"}\n', 'utf8')

      let failDiskDelete = true
      root.provide('sessionPersistence', {
        list: async () => (existsSync(persistedFile) ? [{ header: branchSession.header }] : []),
        stat: async (id: SessionId) => {
          if (String(id) !== sid) return undefined
          // Inject disk failure AFTER teardownLiveHostSessionsAsync has ALREADY detached the live session!
          if (failDiskDelete && !root.sessions.get(brandString<SessionId>(sid))) {
            throw Object.assign(new Error('Simulated EBUSY during disk purge'), { code: 'EBUSY' })
          }
          return existsSync(persistedFile)
            ? {
                header: branchSession.header,
                revision: 'r1',
                location: { kind: 'file', path: persistedFile },
              }
            : undefined
        },
        flush: async () => {},
      } as unknown as Context['sessionPersistence'])

      apiRemovedCount = 0
      apsisDeletedCount = 0

      // 1. Delete fails at Step 4 AFTER live detach has fired `session/disposed` -> `api-session/removed`!
      await expect(root.apsisBtw.deleteBranch(sid)).rejects.toThrow('Simulated EBUSY')
      expect(apiRemovedCount).toBeGreaterThanOrEqual(1)
      expect(apsisDeletedCount).toBe(0)
      // Branch MUST STILL remain intact in `apsisBtw` index!
      expect(root.apsisBtw.getSnapshot().branches.some(b => b.sessionId === sid)).toBe(true)

      // 2. Retry once disk error clears -> permanent deletion commits, `apsis-session/deleted` fires, index clears!
      failDiskDelete = false
      const retryRes = await root.apsisBtw.deleteBranch(sid)
      expect(retryRes.ok).toBe(true)
      expect(apsisDeletedCount).toBeGreaterThanOrEqual(1)
      expect(existsSync(persistedFile)).toBe(false)
      expect(root.apsisBtw.getSnapshot().branches.some(b => b.sessionId === sid)).toBe(false)
    } finally {
      await root.fiber.dispose()
    }
  })

  it('D3-09 + D3-18 + D3-10: blocks nested /btw on unpromoted branches, preserves queued followups across turn/end, and sanitizes HTTP 500 errors', async () => {
    const sandbox = makeSandbox('d3-09-10-18')
    const { root } = await bootRealBtwHost(sandbox)

    // Mount mock WebServer + permissive auth to test HTTP 500 sanitization
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    root.provide('connection' as never, {
      requestRejection: () => undefined,
    } as never)
    root.provide('webServer', {
      register(entry: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
        routes.set(entry.path, entry.handler)
        return () => {
          routes.delete(entry.path)
        }
      },
    } as unknown as WebServer)
    await sleep(40)

    try {
      const parentHandle = await root.agents.create({
        sessionId: brandString<SessionId>('d3-parent'),
        meta: { cwd: sandbox },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      parentHandle.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '主会话问题' }],
        }),
      )
      await parentHandle.agent.whenIdle()

      const b1 = await root.apsisBtw.createBranch('d3-parent', '第一层隐藏支线')
      const b1Sid = b1.branch.sessionId
      await root.agents.get(brandString<SessionId>(b1Sid))!.whenIdle()

      // 1. D3-09: Creating nested /btw on UNPROMOTED branch MUST reject with 400 APSIS_BTW_INVALID_PARENT!
      await expect(root.apsisBtw.createBranch(b1Sid, '非法嵌套问题')).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof BtwError &&
          err.statusCode === 400 &&
          err.code === 'APSIS_BTW_INVALID_PARENT',
      )
      await expect(
        createBtwForkSession(root, { parentSessionId: b1Sid, question: '直接调用也拒绝' }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof BtwError &&
          err.statusCode === 400 &&
          err.code === 'APSIS_BTW_INVALID_PARENT',
      )

      // Promoting b1 makes it a formal session -> nested /btw IS now allowed!
      await root.apsisBtw.promoteBranch(b1Sid)
      const nestedOk = await root.apsisBtw.createBranch(b1Sid, '转正后的合法支线')
      expect(nestedOk.ok).toBe(true)
      expect(nestedOk.branch.parentSessionId).toBe(b1Sid)
      await root.agents.get(brandString<SessionId>(nestedOk.branch.sessionId))!.whenIdle()

      // 2. D3-18: Queued follow-up prompt is NOT dropped when prior turn's `turn/end` fires!
      // Simulate real race: Turn 1 is actively running while user queues Turn 2 into `agent.inbox.nextTurn`,
      // then Turn 1 emits `turn/end` before Turn 2 has committed its `user/message`.
      const b1Session = root.sessions.get(brandString<SessionId>(b1Sid))!
      const queuedText = 'D318_QUEUED_FOLLOWUP_PROMPT_552'
      const b1Agent = root.agents.get(brandString<SessionId>(b1Sid))!
      const origFollowup = b1Agent.followup.bind(b1Agent)
      const statusDescriptor = Object.getOwnPropertyDescriptor(b1Agent, 'status')
      Object.defineProperty(b1Agent, 'status', {
        configurable: true,
        get: () => 'running',
      })
      b1Agent.followup = (() => {}) as typeof b1Agent.followup
      await root.apsisBtw.followupBranch(b1Sid, queuedText)
      b1Session.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { provider: 'mock', model: 'm' },
            content: [{ type: 'text', text: '上一轮结束回复' }],
          }),
          stream: [],
        } as never,
        { surfaceOp: 'append' },
      )
      b1Session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const msgsAfterPriorTurnEnd = await root.apsisBtw.getMessages(b1Sid)
      expect(msgsAfterPriorTurnEnd.items.some(it => it.role === 'user' && it.text === queuedText)).toBe(
        true,
      )
      if (statusDescriptor) Object.defineProperty(b1Agent, 'status', statusDescriptor)
      else delete (b1Agent as unknown as Record<string, unknown>).status
      b1Agent.followup = origFollowup

      // 3. D3-10: HTTP 500 error MUST NOT leak raw Node FS error message containing host path!
      const handler = routes.get(BTW_ACTIONS_PATH)
      expect(handler).toBeDefined()
      const origGetMessages = root.apsisBtw.getMessages.bind(root.apsisBtw)
      ;(root.apsisBtw as { getMessages: typeof origGetMessages }).getMessages = async () => {
        throw Object.assign(
          new Error("ENOENT: no such file or directory, open 'C:\\Users\\SecretHost\\private.jsonl'"),
          { code: 'ENOENT' },
        )
      }

      const req = new EventEmitter() as IncomingMessage
      req.method = 'POST'
      req.url = BTW_ACTIONS_PATH
      req.headers = { 'content-type': 'application/json' }
      let statusCode = 0
      let rawBody = ''
      const res = {
        writeHead(code: number) {
          statusCode = code
          return res
        },
        end(chunk?: string | Buffer) {
          if (chunk) rawBody += String(chunk)
        },
        setHeader() {},
      } as unknown as ServerResponse

      handler!(req, res)
      req.emit('data', Buffer.from(JSON.stringify({ action: 'getMessages', sessionId: b1Sid })))
      req.emit('end')
      await sleep(30)

      expect(statusCode).toBe(500)
      const parsed500 = JSON.parse(rawBody) as { ok: boolean; code: string; error: string }
      expect(parsed500).toEqual({
        ok: false,
        code: 'APSIS_INTERNAL_ERROR',
        error: 'Internal server error',
      })
      expect(rawBody).not.toContain('SecretHost')
      expect(rawBody).not.toContain('ENOENT')
      ;(root.apsisBtw as { getMessages: typeof origGetMessages }).getMessages = origGetMessages
    } finally {
      await root.fiber.dispose()
    }
  })

  it('#11 (Y01/Y02): rejects btw.deleteBranch on promoted formal sessions with 409 APSIS_BTW_ALREADY_PROMOTED (sequential + concurrent promote/delete race) while keeping session intact', async () => {
    const sandbox = makeSandbox('y01-promoted-delete-guard')
    const { root, requests } = await bootRealBtwHost(sandbox, { withMemory: true })

    // Mount HTTP route to verify 409 status code over wire as well
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    root.provide('connection' as never, {
      requestRejection: () => undefined,
    } as never)
    root.provide('webServer', {
      register(entry: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
        routes.set(entry.path, entry.handler)
        return () => {
          routes.delete(entry.path)
        }
      },
    } as unknown as WebServer)
    await sleep(40)

    try {
      const parentHandle = await root.agents.create({
        sessionId: brandString<SessionId>('y01-guard-parent'),
        meta: { cwd: sandbox },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      parentHandle.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '父会话上下文' }],
        }),
      )
      await parentHandle.agent.whenIdle()

      // Case A: Sequential promote -> deleteBranch MUST reject 409 APSIS_BTW_ALREADY_PROMOTED!
      const b1 = await root.apsisBtw.createBranch('y01-guard-parent', '转正后不可被 btw 删除的会话')
      const sid1 = b1.branch.sessionId
      await root.agents.get(brandString<SessionId>(sid1))!.whenIdle()
      await root.apsisBtw.promoteBranch(sid1)

      const deletedEvents: string[] = []
      const removedEvents: string[] = []
      ;(root as unknown as { on(e: string, cb: (id: string) => void): () => void }).on(
        APSIS_SESSION_DELETED_EVENT,
        id => deletedEvents.push(String(id)),
      )
      ;(root as unknown as { on(e: string, cb: (id: string) => void): () => void }).on(
        'api-session/removed',
        id => removedEvents.push(String(id)),
      )

      await expect(root.apsisBtw.deleteBranch(sid1)).rejects.toMatchObject({
        statusCode: 409,
        code: 'APSIS_BTW_ALREADY_PROMOTED',
      })

      // Also check HTTP POST /api/apsis/btw/actions returns 409 APSIS_BTW_ALREADY_PROMOTED
      const handler = routes.get(BTW_ACTIONS_PATH)!
      const req = new EventEmitter() as IncomingMessage
      req.method = 'POST'
      req.url = BTW_ACTIONS_PATH
      req.headers = { 'content-type': 'application/json' }
      let httpStatus = 0
      let httpBody = ''
      const res = {
        writeHead(code: number) {
          httpStatus = code
          return res
        },
        end(chunk?: string | Buffer) {
          if (chunk) httpBody += String(chunk)
        },
        setHeader() {},
      } as unknown as ServerResponse
      handler(req, res)
      req.emit('data', Buffer.from(JSON.stringify({ action: 'delete', sessionId: sid1 })))
      req.emit('end')
      await sleep(30)
      expect(httpStatus).toBe(409)
      expect(JSON.parse(httpBody)).toMatchObject({
        ok: false,
        code: 'APSIS_BTW_ALREADY_PROMOTED',
      })

      // Session remains 100% alive, zero delete/remove events emitted, and can still execute turns!
      expect(deletedEvents).toHaveLength(0)
      expect(removedEvents).toHaveLength(0)
      const livePromoted = root.agents.get(brandString<SessionId>(sid1))
      expect(livePromoted).toBeDefined()
      expect(root.sessions.get(brandString<SessionId>(sid1))).toBeDefined()
      const reqCountBefore = requests.length
      livePromoted!.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '被拒绝删除后继续正常对话' }],
        }),
      )
      await livePromoted!.whenIdle()
      expect(requests.length).toBe(reqCountBefore + 1)

      // Case B: Concurrent race — promoteBranch in flight (blocked on workspace attach) + deleteBranch
      const b2 = await root.apsisBtw.createBranch('y01-guard-parent', '并发转正与删除竞态保护')
      const sid2 = b2.branch.sessionId
      await root.agents.get(brandString<SessionId>(sid2))!.whenIdle()

      let releaseAttach!: () => void
      let attachEntered!: () => void
      const attachEnteredP = new Promise<void>(r => {
        attachEntered = r
      })
      const wsFork = await root.plugin(child => {
        child.provide('workspaceRegistry' as never, {
          list: () => [
            {
              id: 'ws-race',
              sessionIds: [brandString<SessionId>('y01-guard-parent')],
              async attachSession() {
                attachEntered()
                await new Promise<void>(r => {
                  releaseAttach = r
                })
              },
            },
          ],
        } as never)
      })

      const promoteP = root.apsisBtw.promoteBranch(sid2)
      await attachEnteredP
      // Fire deleteBranch while promoteBranch holds the per-session lock!
      const deleteRaceP = root.apsisBtw.deleteBranch(sid2)
      await sleep(20)
      releaseAttach()

      const promoteOut = await promoteP
      expect(promoteOut.branch.promoted).toBe(true)
      await expect(deleteRaceP).rejects.toMatchObject({
        statusCode: 409,
        code: 'APSIS_BTW_ALREADY_PROMOTED',
      })
      expect(deletedEvents).toHaveLength(0)
      expect(root.agents.get(brandString<SessionId>(sid2))).toBeDefined()
      expect(root.sessions.get(brandString<SessionId>(sid2))).toBeDefined()

      await wsFork.dispose()
    } finally {
      await root.fiber.dispose()
    }
  })

  it('#12 (Y02/Y03): with apsisMemory mounted, btw.deleteBranch fails closed on SQLite-like persistence lacking location.path/delete() without emitting apsis-session/deleted', async () => {
    const sandbox = makeSandbox('y02-with-memory-sqlite')
    const { root } = await bootRealBtwHost(sandbox, { withMemory: true })

    try {
      const parentHandle = await root.agents.create({
        sessionId: brandString<SessionId>('y02-mem-parent'),
        meta: { cwd: sandbox },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      parentHandle.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '主会话上下文' }],
        }),
      )
      await parentHandle.agent.whenIdle()

      const created = await root.apsisBtw.createBranch('y02-mem-parent', '装有记忆服务时的 SQLite 删除校验')
      const sid = created.branch.sessionId
      await root.agents.get(brandString<SessionId>(sid))!.whenIdle()

      const childSession = root.sessions.get(brandString<SessionId>(sid))!
      const sqliteFork = await root.plugin(child => {
        child.provide('sessionPersistence', {
          list: async () => [{ header: childSession.header }],
          stat: async (id: SessionId) =>
            String(id) === sid ? { header: childSession.header, revision: 'r1' } : undefined,
          flush: async () => {},
        } as unknown as Context['sessionPersistence'])
      })

      const deletedEvents: string[] = []
      const removedEvents: string[] = []
      ;(root as unknown as { on(e: string, cb: (id: string) => void): () => void }).on(
        APSIS_SESSION_DELETED_EVENT,
        id => deletedEvents.push(String(id)),
      )
      ;(root as unknown as { on(e: string, cb: (id: string) => void): () => void }).on(
        'api-session/removed',
        id => removedEvents.push(String(id)),
      )

      await expect(root.apsisBtw.deleteBranch(sid)).rejects.toMatchObject({
        statusCode: 503,
      })

      expect(deletedEvents).toHaveLength(0)
      expect(removedEvents).toHaveLength(0)
      expect(root.apsisBtw.getSnapshot().branches.some(b => b.sessionId === sid)).toBe(true)
      expect(root.sessions.get(brandString<SessionId>(sid))).toBeDefined()
      expect(root.agents.get(brandString<SessionId>(sid))).toBeDefined()

      await sqliteFork.dispose()
    } finally {
      await root.fiber.dispose()
    }
  })
})
