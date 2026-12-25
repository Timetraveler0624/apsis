import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  appendPluginRecord,
  createStoreSession,
  PersistedSessionDataService,
  SessionStore,
} from './_dsh-session-helper.js'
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
import ApsisMemoryClient from '../src/client/index.js'
import { extractAuthenticIncrementalTurns } from '../src/dreaming.js'
import { encodeDshSessionSegment, upsertSessionLineageEntry } from '../src/governance.js'
import { MemoryIndexWorkerClient } from '../src/index-worker/client.js'
import ApsisMemory, {
  ActiveSessionDeleteForbiddenError,
  MEMORY_ACTIONS_PATH,
  type ApsisMemorySnapshot,
  type SessionMemoryItemSummary,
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
const NativeToolRegistryMod = await imp(baseReq.resolve('@deepseek-ai/dsh-tool-registry-native'))
const NativeToolRegistry = NativeToolRegistryMod.default ?? NativeToolRegistryMod
const Projections = (await imp(baseReq.resolve('@deepseek-ai/dsh-session-projection'))).default
const JsonlPersistenceMod = await imp(
  baseReq.resolve('@deepseek-ai/dsh-session-persistence-jsonl'),
)
const JsonlPersistence = JsonlPersistenceMod.default ?? JsonlPersistenceMod
const SqliteQueryMod = await imp(baseReq.resolve('@deepseek-ai/dsh-session-query-sqlite'))
const SqliteQuery = SqliteQueryMod.default ?? SqliteQueryMod

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const tempDirs: string[] = []

function makeSandbox(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `apsis-mem-b2-${label}-`))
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
      // Ignore transient Windows lock cleanup
    }
  }
})

async function bootMemoryHost(root: string) {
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

  const ctx = new Context()
  await ctx.plugin(LlmMod.default)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(Projections)
  await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions-jsonl') })
  await ctx.plugin(SqliteQuery, { path: join(root, 'session-query.sqlite') })
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, {})

  class MockAdapter extends LlmAdapter {
    resolveModel(provider: string, model: string) {
      return Promise.resolve({ provider, id: model, name: model })
    }
    async *stream() {
      const text = 'ok'
      yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
      yield { type: 'text-delta' as const, index: 0, text }
      yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text } }
      yield { type: 'usage' as const, usage: { inputTokens: 8, outputTokens: 4 } }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['mock'], new MockAdapter()))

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
    storageDir: join(root, 'infra'),
    yieldCooldownMs: 0,
    organizerModel: { provider: 'mock', model: 'organizer' },
  })
  ctx.plugin(ApsisMemory, {
    enabled: true,
    memoryRootDir: join(root, 'memory'),
    externalIndexRootDir: join(root, 'cache', 'memory-index'),
    externalModelsCacheDir: join(root, 'cache', 'models'),
    externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
    defaultAgentId: 'liora',
    embedding: { mode: 'disabled' },
    autoDreamOnIdle: false,
  })
  await sleep(100)

  const postAction = async (body: Record<string, unknown>) => {
    const resp = await fetch(`${baseUrl}${MEMORY_ACTIONS_PATH}`, {
      method: 'POST',
      headers: {
        'x-apsis-token': 'ok',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    const json = (await resp.json()) as Record<string, unknown>
    return { status: resp.status, body: json }
  }

  return {
    ctx,
    baseUrl,
    postAction,
    async dispose() {
      await ctx.fiber.dispose()
      await new Promise<void>(resolveClose => httpServer.close(() => resolveClose()))
      await sleep(40)
    },
  }
}

describe('Phase 4 Batch 2 · @apsis-ai/memory list_session_items & delete_session guard', () => {
  it('lists remember, dreaming, and quick_note items for a session with ^s_ normalization, invalidation filtering, reverse-time order, and disk fallback without SQLite', async () => {
    const root = makeSandbox('list-items')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const sid = 'sess-alpha'

      // 1. Quick note with `s_` prefix
      const qn = await mem.addQuickNote('雨夜偏爱暖琥珀台灯', 'liora', `s_${sid}`)
      await sleep(15)

      // 2. Active rememberItem v1 -> superseded by v2
      const rem1 = await mem.rememberItem({
        agentId: 'liora',
        sessionId: sid,
        turnNumber: 1,
        text: '测试字体默认使用 Inter 400。',
      })
      expect(rem1.saved).toBe(true)
      await sleep(15)

      const rem2 = await mem.rememberItem({
        agentId: 'liora',
        sessionId: `s_${sid}`,
        turnNumber: 2,
        text: '测试字体正文 400 且加粗升级为 700。',
        supersedesItemId: rem1.itemId,
      })
      expect(rem2.saved).toBe(true)
      await sleep(15)

      // 3. Dreaming item for the same session
      const dreamSession = await createStoreSession(host.ctx, sid as SessionId, { cwd: root })
      dreamSession.append('turn/start', { turn: 1 })
      dreamSession.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '我最近迷上了手冲耶加雪菲咖啡。' }],
        }),
        { surfaceOp: 'append' },
      )
      dreamSession.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { kind: 'model', provider: 'mock', model: 'm' },
            content: [{ type: 'text', text: '耶加雪菲的柑橘花香很清爽。' }],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      dreamSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

      const dreamRes = await mem.runDreaming({
        agentId: 'liora',
        sessions: [
          {
            sessionId: sid,
            currentSeq: Number(dreamSession.seq),
            events: dreamSession.snapshotEvents(),
          },
        ],
        async customInvokeLlm() {
          return {
            text: JSON.stringify({
              operations: [
                {
                  op: 'add_item',
                  target: 'experiences',
                  text: '最近尝试并喜欢上了手冲耶加雪菲咖啡。',
                  turnNumbers: [1],
                },
              ],
            }),
          }
        },
      })
      expect(dreamRes.addedCount).toBe(1)

      // 4. Unrelated prefix-colliding session `sess-alpha2` must NEVER leak into `sess-alpha`
      await mem.rememberItem({
        agentId: 'liora',
        sessionId: 'sess-alpha2',
        turnNumber: 1,
        text: '这是另一个前缀相似会话的私密条目。',
      })

      // 5. Query via service (both bare and `s_`-prefixed)
      const activeViaPrefixed = await mem.listSessionItems(`s_${sid}`, { agentId: 'liora' })
      const activeViaBare = await mem.listSessionItems(sid, { agentId: 'liora' })
      expect(activeViaPrefixed).toEqual(activeViaBare)
      expect(activeViaBare).toHaveLength(3)
      expect(activeViaBare.some(i => i.text.includes('前缀相似'))).toBe(false)
      expect(activeViaBare.some(i => i.itemId === rem1.itemId)).toBe(false)

      const byId = new Map(activeViaBare.map(i => [i.itemId, i]))
      expect(byId.get(qn.itemId)?.source).toBe('quick_note')
      expect(byId.get(rem2.itemId)?.source).toBe('remember')
      expect(byId.get(rem2.itemId)?.supersedes).toBe(rem1.itemId)
      const dreamEntry = activeViaBare.find(i => i.text.includes('耶加雪菲'))
      expect(dreamEntry?.source).toBe('dreaming')
      expect(dreamEntry?.category).toBe('experiences')

      // Reverse chronological order (`updatedAt` descending): dreaming >= rem2 >= quick_note
      expect((activeViaBare[0]?.updatedAt ?? 0) >= (activeViaBare[1]?.updatedAt ?? 0)).toBe(true)
      expect((activeViaBare[1]?.updatedAt ?? 0) >= (activeViaBare[2]?.updatedAt ?? 0)).toBe(true)
      expect(activeViaBare[0]?.source).toBe('dreaming')

      // `includeInvalidated: true` includes the superseded v1 remember item with non-null `invalidAt`
      const withInvalid = await mem.listSessionItems(sid, {
        agentId: 'liora',
        includeInvalidated: true,
      })
      expect(withInvalid).toHaveLength(4)
      const invalidatedItem = withInvalid.find(i => i.itemId === rem1.itemId)
      expect(invalidatedItem).toBeDefined()
      expect(invalidatedItem?.invalidAt).toBeTruthy()
      expect(invalidatedItem?.source).toBe('remember')

      // 6. HTTP `list_session_items` action works identically
      const httpRes = await host.postAction({
        action: 'list_session_items',
        sessionId: `s_${sid}`,
        agentId: 'liora',
      })
      expect(httpRes.status).toBe(200)
      expect(httpRes.body.ok).toBe(true)
      expect((httpRes.body.result as SessionMemoryItemSummary[])).toHaveLength(3)

      // 7. Wipe SQLite index and add a bare-`cleanSid` item directly on disk -> disk fallback still returns all items WITHOUT creating SQLite!
      const paths = mem.topology.forAgent('liora')
      await mem.wipeExternalSqliteIndex('liora')
      expect(existsSync(paths.sqliteIndexFile)).toBe(false)

      const curObs = mem.cas.read(paths.itemFiles.observations)
      writeFileSync(
        paths.itemFiles.observations,
        `${curObs.content.trimEnd()}\n- 裸会话ID锚点观察条目 <!-- id:m_bare000001 src:${sid}#t5 since:2026-12-01 -->\n`,
        'utf8',
      )

      const diskFallbackItems = await mem.listSessionItems(sid, { agentId: 'liora' })
      expect(diskFallbackItems).toHaveLength(4)
      expect(diskFallbackItems.some(i => i.itemId === 'm_bare000001')).toBe(true)
      expect(diskFallbackItems.find(i => i.itemId === qn.itemId)?.source).toBe('quick_note')
      expect(diskFallbackItems.find(i => i.itemId === rem2.itemId)?.source).toBe('remember')
      expect(diskFallbackItems.find(i => i.text.includes('耶加雪菲'))?.source).toBe('dreaming')
      // Pure read-only: did NOT recreate `index.sqlite`
      expect(existsSync(paths.sqliteIndexFile)).toBe(false)

      // Pure read-only on unknown agent: returns empty array without creating agent directory on disk
      const emptyUnknown = await mem.listSessionItems(sid, { agentId: 'uninitialized-agent' })
      expect(emptyUnknown).toEqual([])
      expect(existsSync(mem.topology.forAgent('uninitialized-agent').agentDir)).toBe(false)
    } finally {
      await host.dispose()
    }
  })

  it('enforces delete_session running-only guard (409 APSIS_MEMORY_ACTIVE_SESSION_FORBIDDEN) across target & cascaded children while allowing idle/resident session deletion and broadcasting removal (W-01)', async () => {
    const root = makeSandbox('delete-guard')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const removedBroadcasts: string[] = []
      const unarchiveCalls: string[] = []
      const unpinCalls: string[] = []
      const detachCalls: string[] = []

      host.ctx.provide('workspaceRegistry' as never, {
        list() {
          return [
            {
              sessionIds: ['parent-live', 'child-live', 'cold-delete-me'],
              async detachSession(id: SessionId) {
                detachCalls.push(String(id))
              },
            },
          ]
        },
        async unarchiveSession(id: SessionId) {
          unarchiveCalls.push(String(id))
        },
        async unpinSession(id: SessionId) {
          unpinCalls.push(String(id))
        },
      } as never)
      const offRemoved = (host.ctx as unknown as {
        on(event: string, listener: (sid: SessionId) => void): () => void
      }).on('api-session/removed', sid => {
        removedBroadcasts.push(String(sid))
      })

      try {
        // Create resident parent + child session via real AgentRegistry handles
        const parentHandle = await host.ctx.agents.create({
          sessionId: 'parent-live' as SessionId,
          meta: { cwd: root },
          agentOptions: { provider: 'mock', model: 'm' },
        })
        const parentSession = parentHandle.agent.session
        const childHandle = await host.ctx.agents.create({
          sessionId: 'child-live' as SessionId,
          meta: { cwd: root, parentSession: 'parent-live' as SessionId },
          agentOptions: { provider: 'mock', model: 'm' },
        })
        const childSession = childHandle.agent.session
        upsertSessionLineageEntry(mem.topology.sessionLineageFile, 'parent-live', {
          agentId: 'liora',
          origin: 'foreground',
        })
        upsertSessionLineageEntry(mem.topology.sessionLineageFile, 'child-live', {
          agentId: 'liora',
          origin: 'foreground',
          parentSessionId: 'parent-live',
        })
        await mem.rememberItem({
          agentId: 'liora',
          sessionId: 'parent-live',
          turnNumber: 1,
          text: '父会话的关键记忆不得被误删。',
        })

        // Simulate real running status on parent and child agents via status property override
        let parentRunning = true
        let childRunning = true
        const origAgentsGet = host.ctx.agents.get.bind(host.ctx.agents)
        const agentsGetSpy = vi.spyOn(host.ctx.agents, 'get').mockImplementation(sid => {
          const agent = origAgentsGet(sid)
          if (!agent) return undefined
          const key = String(sid)
          if (key === 'parent-live' && parentRunning) {
            return new Proxy(agent, {
              get(target, prop, receiver) {
                if (prop === 'status') return 'running'
                return Reflect.get(target, prop, receiver)
              },
            })
          }
          if (key === 'child-live' && childRunning) {
            return new Proxy(agent, {
              get(target, prop, receiver) {
                if (prop === 'status') return 'running'
                return Reflect.get(target, prop, receiver)
              },
            })
          }
          return agent
        })

        // 1. Running parent reports `isLive: true` and blocks deletion with 409 + APSIS_MEMORY_ACTIVE_SESSION_FORBIDDEN
        const previewWhileRunning = await mem.previewDeleteSessionCascade('parent-live')
        expect(previewWhileRunning.isLive).toBe(true)

        await expect(
          mem.deleteSessionCascade('parent-live', { forbidLive: true }),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof ActiveSessionDeleteForbiddenError &&
            err.statusCode === 409 &&
            err.code === 'APSIS_MEMORY_ACTIVE_SESSION_FORBIDDEN',
        )
        // H1: Public HTTP `delete_session` UNCONDITIONALLY enforces running-session protection even when `forbidLive` is omitted or `false`!
        const httpLiveOmitted = await host.postAction({
          action: 'delete_session',
          sessionId: 'parent-live',
        })
        expect(httpLiveOmitted.status).toBe(409)
        expect(httpLiveOmitted.body.ok).toBe(false)
        expect(httpLiveOmitted.body.code).toBe('APSIS_MEMORY_ACTIVE_SESSION_FORBIDDEN')

        const httpLiveBypassAttempt = await host.postAction({
          action: 'delete_session',
          sessionId: 'parent-live',
          forbidLive: false,
        })
        expect(httpLiveBypassAttempt.status).toBe(409)
        expect(httpLiveBypassAttempt.body.ok).toBe(false)
        expect(httpLiveBypassAttempt.body.code).toBe('APSIS_MEMORY_ACTIVE_SESSION_FORBIDDEN')

        // Verify zero side effects: session still live & memory item still active
        expect(host.ctx.sessions.get(parentSession.id)).toBeDefined()
        expect(await mem.listSessionItems('parent-live', { agentId: 'liora' })).toHaveLength(1)

        // 2. Parent becomes idle while child is still running -> cascade MUST still block with 409!
        parentRunning = false
        expect((await mem.previewDeleteSessionCascade('parent-live')).isLive).toBe(true)
        await expect(
          mem.deleteSessionCascade('parent-live', { forbidLive: true }),
        ).rejects.toMatchObject({
          statusCode: 409,
          code: 'APSIS_MEMORY_ACTIVE_SESSION_FORBIDDEN',
        })
        const httpChildLiveBypass = await host.postAction({
          action: 'delete_session',
          sessionId: 'parent-live',
          forbidLive: false,
        })
        expect(httpChildLiveBypass.status).toBe(409)
        expect(httpChildLiveBypass.body.code).toBe('APSIS_MEMORY_ACTIVE_SESSION_FORBIDDEN')
        expect(host.ctx.sessions.get(childSession.id)).toBeDefined()

        // 3. Both parent and child become idle (still resident in memory!) -> W-01: preview.isLive === false and
        //    deletion succeeds cleanly even when `activeSessionId` points to the idle target session!
        childRunning = false
        agentsGetSpy.mockRestore()
        expect(host.ctx.agents.get(parentSession.id)?.status).toBe('idle')
        expect(host.ctx.agents.get(childSession.id)?.status).toBe('idle')
        expect((await mem.previewDeleteSessionCascade('parent-live')).isLive).toBe(false)

        const httpIdleActiveAllowed = await host.postAction({
          action: 'delete_session',
          sessionId: 's_parent-live',
          forbidLive: true,
          activeSessionId: 'parent-live',
        })
        expect(httpIdleActiveAllowed.status).toBe(200)
        expect(httpIdleActiveAllowed.body.ok).toBe(true)
        expect(host.ctx.sessions.get(parentSession.id)).toBeUndefined()
        expect(host.ctx.sessions.get(childSession.id)).toBeUndefined()
        expect(host.ctx.agents.get(parentSession.id)).toBeUndefined()
        expect(host.ctx.agents.get(childSession.id)).toBeUndefined()
        expect(await mem.listSessionItems('parent-live', { agentId: 'liora' })).toHaveLength(0)
        expect(removedBroadcasts).toContain('parent-live')
        expect(removedBroadcasts).toContain('child-live')
        expect(unarchiveCalls).toContain('parent-live')
        expect(unarchiveCalls).toContain('child-live')
        expect(unpinCalls).toContain('parent-live')
        expect(unpinCalls).toContain('child-live')
        expect(detachCalls).toContain('parent-live')
        expect(detachCalls).toContain('child-live')

        // 4. Cold session deletion also broadcasts `api-session/removed` and cleans workspace metadata
        const coldHandle = await host.ctx.agents.create({
          sessionId: 'cold-delete-me' as SessionId,
          meta: { cwd: root },
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await coldHandle.dispose()
        expect(host.ctx.sessions.get('cold-delete-me' as SessionId)).toBeUndefined()
        removedBroadcasts.length = 0

        const httpColdAllowed = await host.postAction({
          action: 'delete_session',
          sessionId: 'cold-delete-me',
          forbidLive: true,
        })
        expect(httpColdAllowed.status).toBe(200)
        expect(httpColdAllowed.body.ok).toBe(true)
        expect(removedBroadcasts).toContain('cold-delete-me')
        expect(unarchiveCalls).toContain('cold-delete-me')

        // 5. Legacy call without `forbidLive` still deletes a resident session cleanly
        const legacyLive = await createStoreSession(host.ctx, 'legacy-live-ok' as SessionId, { cwd: root })
        const legacyDel = await mem.deleteSessionCascade(String(legacyLive.id))
        expect(legacyDel.sessionId).toBe('legacy-live-ok')
        expect(host.ctx.sessions.get(legacyLive.id)).toBeUndefined()

        // 6. Peer-review P1: resident agent lacking any registered AgentHandle disposer fails
        //    pre-flight BEFORE mutating lineage / pendingDelete or touching `liveAgent.scope.dispose()`!
        const scopeDisposeSpy = vi.fn()
        const orphanAgent = {
          id: 'orphan-no-disposer' as SessionId,
          status: 'idle' as const,
          scope: { dispose: scopeDisposeSpy },
        }
        const origGetForOrphan = host.ctx.agents.get.bind(host.ctx.agents)
        const orphanSpy = vi.spyOn(host.ctx.agents, 'get').mockImplementation(sid => {
          if (String(sid) === 'orphan-no-disposer') return orphanAgent as never
          return origGetForOrphan(sid)
        })
        try {
          await expect(
            mem.deleteSessionCascade('orphan-no-disposer', { forbidLive: true }),
          ).rejects.toThrow(/no registered AgentHandle disposer/)
          expect(scopeDisposeSpy).not.toHaveBeenCalled()
        } finally {
          orphanSpy.mockRestore()
        }

        // 7. Codex #1: Active `/compact` maintenance (status still `'idle'`, `runMaintenance` active) blocks deletion with 409
        const compactHandle = await host.ctx.agents.create({
          sessionId: 'compact-maint-sess' as SessionId,
          meta: { cwd: root },
          agentOptions: { provider: 'mock', model: 'm' },
        })
        let releaseCompact!: () => void
        const compactGate = new Promise<void>(r => {
          releaseCompact = r
        })
        const maintPromise = compactHandle.agent.runMaintenance(async () => {
          await compactGate
        })
        expect(compactHandle.agent.status).toBe('idle')
        await expect(
          mem.deleteSessionCascade('compact-maint-sess', { forbidLive: true }),
        ).rejects.toMatchObject({
          statusCode: 409,
          code: 'APSIS_MEMORY_ACTIVE_SESSION_FORBIDDEN',
        })
        expect(host.ctx.agents.get('compact-maint-sess' as SessionId)).toBeDefined()
        releaseCompact()
        await maintPromise
        await compactHandle.dispose()

        // 8. Codex #2: In-flight `agents.create` async `setup` blocks deletion with 409
        let releaseSetup!: () => void
        const setupEntered = new Promise<void>(resolveEntered => {
          void host.ctx.agents.create({
            sessionId: 'setup-inflight-sess' as SessionId,
            meta: { cwd: root },
            agentOptions: { provider: 'mock', model: 'm' },
            setup: async () => {
              resolveEntered()
              await new Promise<void>(r => {
                releaseSetup = r
              })
            },
          })
        })
        await setupEntered
        expect((await mem.previewDeleteSessionCascade('setup-inflight-sess')).isLive).toBe(true)
        await expect(
          mem.deleteSessionCascade('setup-inflight-sess', { forbidLive: true }),
        ).rejects.toMatchObject({
          statusCode: 409,
          code: 'APSIS_MEMORY_ACTIVE_SESSION_FORBIDDEN',
        })
        releaseSetup()
        await sleep(30)
        await mem.deleteSessionCascade('setup-inflight-sess', { forbidLive: true })

        // 9. Codex #3: Distinct `alias-x` vs `s_alias-x` do NOT collide when deleting `alias-x`
        const plainAlias = await host.ctx.agents.create({
          sessionId: 'alias-x' as SessionId,
          meta: { cwd: root },
          agentOptions: { provider: 'mock', model: 'm' },
        })
        const prefixedAlias = await host.ctx.agents.create({
          sessionId: 's_alias-x' as SessionId,
          meta: { cwd: root },
          agentOptions: { provider: 'mock', model: 'm' },
        })
        await mem.deleteSessionCascade('alias-x', { forbidLive: true })
        expect(host.ctx.agents.get(plainAlias.agent.id)).toBeUndefined()
        expect(host.ctx.agents.get(prefixedAlias.agent.id)).toBeDefined()
        await prefixedAlias.dispose()

        // 10. Codex #4: Cross-process JSONL write lease held by another owner blocks cold deletion with 409 BEFORE memory mutation
        await mem.rememberItem({
          agentId: 'liora',
          sessionId: 'leased-cold-sess',
          turnNumber: 1,
          text: '跨进程持有租约时不得被误删的记忆。',
        })
        const persistenceAny = (host.ctx as unknown as {
          get(k: 'sessionPersistence'): { open(id: SessionId, access: 'read' | 'write'): Promise<unknown> }
        }).get('sessionPersistence')
        const openSpy = vi.spyOn(persistenceAny, 'open').mockImplementationOnce(async () => {
          const err = new Error('session "leased-cold-sess" is already owned by another writer')
          err.name = 'SessionAlreadyOwnedError'
          throw err
        })
        await expect(
          mem.deleteSessionCascade('leased-cold-sess', { forbidLive: true }),
        ).rejects.toMatchObject({
          statusCode: 409,
          code: 'APSIS_MEMORY_ACTIVE_SESSION_FORBIDDEN',
        })
        openSpy.mockRestore()
        expect(await mem.listSessionItems('leased-cold-sess', { agentId: 'liora' })).toHaveLength(1)

        // 11. Codex #6: DSH path-encoded session directory (`team:1` -> `team~003A1`) purges entire dir including legacy logs
        expect(encodeDshSessionSegment('team:1')).toBe('team~003A1')
        const encodedHandle = await host.ctx.agents.create({
          sessionId: 'team:1' as SessionId,
          meta: { cwd: root },
          agentOptions: { provider: 'mock', model: 'm' },
        })
        encodedHandle.agent.session.append('turn/start', { turn: 1 })
        await encodedHandle.dispose()
        const encodedStat = await (host.ctx as unknown as {
          get(k: 'sessionPersistence'): { stat(id: SessionId): Promise<{ location?: { path: string } } | undefined> }
        })
          .get('sessionPersistence')
          .stat('team:1' as SessionId)
        expect(encodedStat?.location?.path).toBeTruthy()
        const encodedDir = dirname(encodedStat!.location!.path)
        const legacySibling = join(encodedDir, 'events.v1.jsonl')
        writeFileSync(legacySibling, '{"legacy":true}\n', 'utf8')
        expect(existsSync(legacySibling)).toBe(true)
        await mem.deleteSessionCascade('team:1', { forbidLive: true })
        expect(existsSync(encodedDir)).toBe(false)
        expect(existsSync(legacySibling)).toBe(false)

        // 12. Codex #13: Symbol.for host-root registry survives and holds live map on ctx[Context.root]
        const symReg = (host.ctx[Context.root] as unknown as Record<symbol, unknown>)[
          Symbol.for('apsis.memory.liveSessionRegistry.v1')
        ]
        expect(symReg).toBeDefined()
      } finally {
        offRemoved()
      }
    } finally {
      await host.dispose()
    }
  })

  it('apsisMemoryClient.listSessionItems skips refreshSnapshot() and deleteSession supports both legacy string and guard options object', async () => {
    const fetchCalls: { url: string; body?: Record<string, unknown> }[] = []
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : String(input)
      const parsedBody =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
      fetchCalls.push({ url, ...(parsedBody ? { body: parsedBody } : {}) })

      if (parsedBody?.action === 'list_session_items') {
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              {
                itemId: 'm_1111111111',
                text: '只读查询测试项',
                category: 'facts_and_prefs',
                src: ['s_s1#t1'],
                sinceDate: '2026-12-01',
                invalidAt: null,
                updatedAt: 1700000000000,
                source: 'remember',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      if (
        parsedBody?.action === 'delete_session' &&
        parsedBody.activeSessionId === 's_s1'
      ) {
        return new Response(
          JSON.stringify({
            ok: false,
            code: 'APSIS_MEMORY_ACTIVE_SESSION_FORBIDDEN',
            error: 'Session is active',
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        )
      }

      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            sessionId: parsedBody?.sessionId ?? 's1',
            agentId: parsedBody?.agentId ?? 'liora',
            generationAfterBump: 2,
            cascadedSessionIds: [parsedBody?.sessionId ?? 's1'],
            removedHandoffCount: 0,
            strippedJournalParagraphs: 0,
            deletedJournalFiles: 0,
            deletedItemIds: [],
            prunedMultiSourceItemIds: [],
            refreshedDerivedPages: [],
            purgedPersistedSessionLogs: 0,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const refreshSpy = vi.fn(async () => {})
    const upstreamStore = createSnapshotStore<ApsisMemorySnapshot | null>(null)

    const ctx = new Context()
    ctx.provide('slots', {
      provideRoot: () => {},
      inject: () => {},
      register: () => () => {},
    } as never)
    ctx.provide('locale', {
      register: () => () => {},
      bind: () => (k: string) => k,
    } as never)
    ctx.provide('configForms', {
      get: () => ({
        subscribe: () => () => {},
        getSnapshot: () => ({ value: {} }),
        set: async () => {},
      }),
    } as never)
    ctx.provide('apsisCoreInfraClient' as never, {
      topicStore: () => upstreamStore,
      refresh: refreshSpy,
    } as never)

    ctx.plugin(ApsisMemoryClient)
    await sleep(30)

    try {
      const client = ctx.apsisMemoryClient

      // 1. Read-only `listSessionItems` must NOT trigger `refreshSnapshot()`!
      const items = await client.listSessionItems('s_s1', {
        agentId: 'liora',
        includeInvalidated: true,
      })
      expect(items).toHaveLength(1)
      expect(items[0]?.itemId).toBe('m_1111111111')
      expect(refreshSpy).toHaveBeenCalledTimes(0)
      expect(fetchCalls[0]?.body).toEqual({
        action: 'list_session_items',
        sessionId: 's_s1',
        agentId: 'liora',
        includeInvalidated: true,
      })

      // 2. Legacy `deleteSession(sessionId, 'liora')` string signature defaults `forbidLive: true` (H1) and refreshes snapshot
      await client.deleteSession('s1', 'liora')
      expect(fetchCalls[1]?.body).toEqual({
        action: 'delete_session',
        sessionId: 's1',
        agentId: 'liora',
        forbidLive: true,
      })
      expect(refreshSpy).toHaveBeenCalledTimes(1)

      // 3. New object options signature forwards `forbidLive` + `activeSessionId` and propagates 409 error code
      await expect(
        client.deleteSession('s1', {
          agentId: 'liora',
          forbidLive: true,
          activeSessionId: 's_s1',
        }),
      ).rejects.toMatchObject({
        code: 'APSIS_MEMORY_ACTIVE_SESSION_FORBIDDEN',
        statusCode: 409,
      })
      expect(fetchCalls[2]?.body).toEqual({
        action: 'delete_session',
        sessionId: 's1',
        agentId: 'liora',
        forbidLive: true,
        activeSessionId: 's_s1',
      })
      expect(fetchSpy).toHaveBeenCalledTimes(3)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('H3: pairs regenerated replacement user/message with its assistant-only turn into one effective Dreaming turn and aligns 2nd-regen rollback', async () => {
    const root = makeSandbox('h3-dreaming-pair')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const sid = 'sess-regen-dream-1'
      const session = await createStoreSession(host.ctx, sid as SessionId, { cwd: root })

      // Turn 1 (normal, kept!)
      session.append('turn/start', { turn: 1 })
      session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '我住在杭州西湖区。' }],
        }),
        { surfaceOp: 'append' },
      )
      session.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { kind: 'model', provider: 'mock', model: 'm' },
            content: [{ type: 'text', text: '记住了，你在杭州西湖区。' }],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      session.append('turn/end', { turn: 1 })

      // Turn 2 (initial version that will be regenerated via Path-A maintenance replacement)
      session.append('turn/start', { turn: 2 })
      const t2UserEv = session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '我平时喝手冲喜欢埃塞俄比亚花魁豆。' }],
        }),
        { surfaceOp: 'append' },
      )
      const t2AsstEv = session.append(
        'assistant/message',
        {
          turn: 2,
          step: 1,
          message: createAssistantMessage({
            source: { kind: 'model', provider: 'mock', model: 'm' },
            content: [{ type: 'text', text: '旧回答 v1：花魁偏果酸。' }],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      session.append('turn/end', { turn: 2 })

      // Maintenance-time Path-A replacement `user/message` (outside open turn) replacing [t2UserEv..t2AsstEv]
      const rep1Ev = session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '我平时喝手冲喜欢埃塞俄比亚花魁豆。' }],
        }),
        {
          surfaceOp: { op: 'replace', startSeq: t2UserEv.seq, endSeq: t2AsstEv.seq },
          sourceEventSeqs: [t2UserEv.seq, t2AsstEv.seq],
        },
      )

      // Turn 3 (assistant-only regenerated reply — sentinel intercepted into zero-content runtime-context)
      session.append('turn/start', { turn: 3 })
      const t3AsstEv = session.append(
        'assistant/message',
        {
          turn: 3,
          step: 1,
          message: createAssistantMessage({
            source: { kind: 'model', provider: 'mock', model: 'm' },
            content: [{ type: 'text', text: '新回答 v2：花魁草莓花香很适合浅烘手冲。' }],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      session.append('turn/end', { turn: 3 })

      const events = session.snapshotEvents()
      const extracted = extractAuthenticIncrementalTurns({
        events,
        dreamedUpToSeq: 0,
        currentSeq: Number(events[events.length - 1]!.seq),
      })

      // H3: Strictly 2 paired turns (#t1 and #t3) — NO split `#t2=(prompt, "")` + `#t3=("", reply)`!
      expect(extracted.primaryTurns.map(t => t.turnNumber)).toEqual([1, 3])
      expect(extracted.primaryTurns[0]?.userText).toContain('杭州西湖区')
      expect(extracted.primaryTurns[0]?.assistantText).toContain('记住了')
      expect(extracted.primaryTurns[1]?.userText).toContain('花魁豆')
      expect(extracted.primaryTurns[1]?.assistantText).toContain('新回答 v2')

      // Run Dreaming citing #t1 and #t3 -> both saved cleanly
      const dreamRes = await mem.runDreaming({
        agentId: 'liora',
        customInvokeLlm: async () => ({
          text: JSON.stringify({
            operations: [
              {
                op: 'add_item',
                target: 'facts_and_prefs',
                text: '用户居住在杭州西湖区。',
                turnNumbers: [1],
              },
              {
                op: 'add_item',
                target: 'facts_and_prefs',
                text: '用户手冲咖啡偏爱埃塞俄比亚花魁浅烘豆。',
                turnNumbers: [3],
              },
            ],
          }),
          totalTokens: 120,
        }),
      })
      expect(dreamRes.addedCount).toBe(2)

      // 2nd regeneration replacing [rep1Ev..t3AsstEv] MUST roll back ONLY #t3 item while preserving #t1!
      const rep2Ev = session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '我平时喝手冲喜欢埃塞俄比亚花魁豆。' }],
        }),
        {
          surfaceOp: { op: 'replace', startSeq: rep1Ev.seq, endSeq: t3AsstEv.seq },
          sourceEventSeqs: [rep1Ev.seq, t3AsstEv.seq],
        },
      )
      await mem.reconcileReplacementEvent(session, rep2Ev)

      const remainingActive = await mem.listSessionItems(sid, { agentId: 'liora' })
      expect(remainingActive).toHaveLength(1)
      expect(remainingActive[0]?.text).toContain('杭州西湖区')
    } finally {
      await host.dispose()
    }
  })

  it('H4: reconcileReplacementEvent rolls back persisted turn items even when session is in readonly mode', async () => {
    const root = makeSandbox('h4-readonly-rollback')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const sid = 'sess-readonly-rb'
      const session = await createStoreSession(host.ctx, sid as SessionId, { cwd: root })

      // Set session to `readonly` BEFORE starting, with a pre-existing persisted memory item citing `s_sess-readonly-rb#t1`
      // (e.g. a session that later became readonly or forked/reopened readonly with existing turn provenance).
      mem.setSessionMode(session, 'readonly')
      expect(mem.getSessionMode(session)).toBe('readonly')

      const lioraPaths = mem.topology.ensureAgentScaffold('liora')
      mem.cas.write(
        lioraPaths.itemFiles.facts_and_prefs,
        [
          '# Facts & Preferences',
          '',
          '- 仅属于 Turn 1 的只读回退验证条目。 <!-- id:m_readonlyrb src:s_sess-readonly-rb#t1 since:2026-12-01 -->',
          '',
        ].join('\n'),
      )

      session.append('turn/start', { turn: 1 })
      const u1 = session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '帮我记住这句临时偏好。' }],
        }),
        { surfaceOp: 'append' },
      )
      const a1 = session.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { kind: 'model', provider: 'mock', model: 'm' },
            content: [{ type: 'text', text: '好的，已记下。' }],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      session.append('turn/end', { turn: 1 })

      expect(await mem.listSessionItems(sid, { agentId: 'liora' })).toHaveLength(1)

      const repEv = session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '帮我记住这句临时偏好。' }],
        }),
        {
          surfaceOp: { op: 'replace', startSeq: u1.seq, endSeq: a1.seq },
          sourceEventSeqs: [u1.seq, a1.seq],
        },
      )

      const rbRes = await mem.reconcileReplacementEvent(session, repEv)
      expect(rbRes?.invalidatedItemIds).toContain('m_readonlyrb')
      expect(await mem.listSessionItems(sid, { agentId: 'liora' })).toHaveLength(0)
      const withInv = await mem.listSessionItems(sid, {
        agentId: 'liora',
        includeInvalidated: true,
      })
      expect(withInv[0]?.invalidAt).toBeTruthy()
    } finally {
      await host.dispose()
    }
  })

  it('M1: migrates SQLite schema v4 -> v5 non-destructively preserving memory_vectors & file_watermarks, and keeps listSessionItems pure read-only for unloaded agents', async () => {
    const root = makeSandbox('m1-sqlite-v4-v5')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const unloadedAgentId = 'clair-v4'
      const paths = mem.topology.ensureAgentScaffold(unloadedAgentId)
      writeFileSync(
        paths.itemFiles.facts_and_prefs,
        [
          '# Facts & Preferences',
          '',
          '- 保留旧版向量的记忆条目。 <!-- id:m_v4preserve src:s_v4sess#t1 since:2026-11-20 -->',
          '',
        ].join('\n'),
        'utf8',
      )

      // Create an authentic v4 SQLite DB (NO `origin` column on `memory_items`) with pre-existing vector + watermark rows!
      mkdirSync(dirname(paths.sqliteIndexFile), { recursive: true })
      const seedDb = new DatabaseSync(paths.sqliteIndexFile)
      try {
        seedDb.exec(`
          CREATE TABLE memory_items (
            file_rel_path TEXT NOT NULL,
            id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            scope TEXT NOT NULL,
            category TEXT NOT NULL,
            text TEXT NOT NULL,
            segmented_text TEXT NOT NULL,
            src_raw TEXT NOT NULL,
            proof INTEGER NOT NULL DEFAULT 1,
            since TEXT NOT NULL,
            supersedes TEXT,
            invalid_at TEXT,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (file_rel_path, id)
          );
          CREATE INDEX idx_memory_items_file ON memory_items(file_rel_path);
          CREATE INDEX idx_memory_items_active ON memory_items(scope, invalid_at);
          CREATE INDEX idx_memory_items_id ON memory_items(id);
          CREATE VIRTUAL TABLE memory_items_fts USING fts5(
            file_rel_path UNINDEXED,
            id UNINDEXED,
            segmented_text,
            tokenize='unicode61'
          );
          CREATE VIRTUAL TABLE memory_items_fts_vocab USING fts5vocab(
            memory_items_fts,
            'row'
          );
          CREATE TABLE file_watermarks (
            rel_path TEXT PRIMARY KEY,
            sha256 TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE memory_vectors (
            file_rel_path TEXT NOT NULL,
            item_id TEXT NOT NULL,
            text_sha TEXT NOT NULL,
            model_key TEXT NOT NULL,
            dim INTEGER NOT NULL,
            vector_blob BLOB NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (file_rel_path, item_id)
          );
          CREATE INDEX idx_memory_vectors_model ON memory_vectors(model_key);
          PRAGMA user_version = 4;
        `)
        seedDb
          .prepare('INSERT INTO file_watermarks (rel_path, sha256, updated_at) VALUES (?, ?, ?)')
          .run('items/facts_and_prefs.md', 'sha-v4-watermark', 1700000100000)
        seedDb
          .prepare(
            `INSERT INTO memory_items (
               file_rel_path, id, agent_id, scope, category, text, segmented_text, src_raw,
               proof, since, supersedes, invalid_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            'items/facts_and_prefs.md',
            'm_v4preserve',
            unloadedAgentId,
            'agent',
            'facts_and_prefs',
            '保留旧版向量的记忆条目。',
            '保留 旧版 向量 记忆 条目',
            's_v4sess#t1',
            1,
            '2026-11-20',
            null,
            null,
            1700000100000,
          )
        const vecBlob = Buffer.from(new Float32Array([0.5, 0.5, 0.5, 0.5]).buffer)
        seedDb
          .prepare(
            `INSERT INTO memory_vectors (file_rel_path, item_id, text_sha, model_key, dim, vector_blob, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            'items/facts_and_prefs.md',
            'm_v4preserve',
            '保留旧版向量的记忆条目。',
            'local:test-model',
            4,
            vecBlob,
            1700000100000,
          )
      } finally {
        seedDb.close()
      }

      // M1 ②: Calling `listSessionItems` for an unloaded agent MUST read Markdown directly without spawning a worker or mutating `user_version`!
      const readOnlyItems = await mem.listSessionItems('v4sess', { agentId: unloadedAgentId })
      expect(readOnlyItems).toHaveLength(1)
      expect(readOnlyItems[0]?.itemId).toBe('m_v4preserve')

      const checkBeforeWorker = new DatabaseSync(paths.sqliteIndexFile, { readOnly: true })
      try {
        const verRow = checkBeforeWorker.prepare('PRAGMA user_version').get() as {
          user_version: number
        }
        expect(verRow.user_version).toBe(4)
      } finally {
        checkBeforeWorker.close()
      }

      // M1 ①: Opening `MemoryIndexWorkerClient` on that v4 DB MUST perform non-destructive v4 -> v5 `ALTER TABLE` preserving vectors & watermarks!
      const worker = new MemoryIndexWorkerClient(unloadedAgentId, paths.sqliteIndexFile, {
        modelsCacheDir: join(root, 'cache', 'models'),
      })
      try {
        const stats = await worker.getStats()
        expect(stats.activeItemCount).toBe(1)
        expect(stats.indexedFileCount).toBe(1)
      } finally {
        await worker.dispose()
      }

      const checkAfterWorker = new DatabaseSync(paths.sqliteIndexFile, { readOnly: true })
      try {
        const verRow = checkAfterWorker.prepare('PRAGMA user_version').get() as {
          user_version: number
        }
        expect(verRow.user_version).toBe(5)

        const cols = checkAfterWorker.prepare('PRAGMA table_info(memory_items)').all() as Array<{
          name: string
        }>
        expect(cols.some(c => c.name === 'origin')).toBe(true)

        const wmRow = checkAfterWorker
          .prepare('SELECT sha256 FROM file_watermarks WHERE rel_path = ?')
          .get('items/facts_and_prefs.md') as { sha256: string } | undefined
        expect(wmRow?.sha256).toBe('sha-v4-watermark')

        const vecRow = checkAfterWorker
          .prepare('SELECT model_key, dim, text_sha FROM memory_vectors WHERE item_id = ?')
          .get('m_v4preserve') as
          | { model_key: string; dim: number; text_sha: string }
          | undefined
        expect(vecRow).toEqual({
          model_key: 'local:test-model',
          dim: 4,
          text_sha: '保留旧版向量的记忆条目。',
        })
      } finally {
        checkAfterWorker.close()
      }
    } finally {
      await host.dispose()
    }
  })

  it('Dreaming extracts only the reactivated v1 Q+A plus follow-up turn after dual-replace version activation (excluding swapped-out v2)', async () => {
    const root = makeSandbox('dreaming-reactivated-version')
    const host = await bootMemoryHost(root)
    try {
      const mem = host.ctx.apsisMemory
      const sid = 'sess-reactivate-v1'
      const sess = await createStoreSession(host.ctx, sid as SessionId, { meta: { cwd: root } })
      mem.bindSessionToAgent(sess, 'liora')

      // Turn 1 (v1)
      sess.append('turn/start', { turn: 1 })
      const u1 = sess.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: '我最喜欢的猫咪叫团子，它是纯白英短。' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      const a1 = sess.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'text', text: '纯白英短团子一定软乎乎的！' }],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      sess.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

      // Path-A edit to Turn 2 (v2)
      const u2 = sess.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: '其实我养的是橘猫叫胖虎。' }], source: { kind: 'user' } }),
        { surfaceOp: { op: 'replace', startSeq: u1.seq, endSeq: a1.seq }, sourceEventSeqs: [u1.seq, a1.seq] },
      )
      sess.append('turn/start', { turn: 2 })
      const a2 = sess.append(
        'assistant/message',
        {
          turn: 2,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'text', text: '橘猫胖虎听起来很霸气！' }],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      sess.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

      // Reactivate v1: replace [u2..a2] with restored v1 user message, then append sentinel turn:0 assistant reply
      sess.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: '我最喜欢的猫咪叫团子，它是纯白英短。' }], source: { kind: 'user' } }),
        { surfaceOp: { op: 'replace', startSeq: u2.seq, endSeq: a2.seq }, sourceEventSeqs: [u2.seq, a2.seq] },
      )
      sess.append(
        'assistant/message',
        {
          turn: 0,
          step: 0,
          message: createAssistantMessage({
            content: [{ type: 'text', text: '纯白英短团子一定软乎乎的！' }],
            source: { provider: 'mock', model: 'mock-model' },
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      appendPluginRecord(sess, 'plugin:apsis-agent-profile/turn-versions', {
        version: 2,
        replacedAt: new Date().toISOString(),
        startSeq: Number(u2.seq),
        endSeq: Number(a2.seq),
        turn: 2,
        supersededTurns: [2],
        activatedTurn: 1,
        activatedVersion: 1,
        assistantText: '橘猫胖虎听起来很霸气！',
      })

      // Follow-up Turn 3
      sess.append('turn/start', { turn: 3 })
      sess.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: '它已经陪伴我十年了。' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      sess.append(
        'assistant/message',
        {
          turn: 3,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'text', text: '十年相伴真的好珍贵。' }],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      sess.append('turn/end', { turn: 3, reason: { kind: 'completed' } })

      const allEvs = sess.snapshotEvents()
      const extracted = extractAuthenticIncrementalTurns({
        events: allEvs,
        dreamedUpToSeq: 0,
        currentSeq: Number(sess.seq),
      })
      expect(extracted.primaryTurns.map(t => t.turnNumber)).toEqual([1, 3])
      expect(extracted.primaryTurns[0]?.userText).toContain('我最喜欢的猫咪叫团子，它是纯白英短。')
      expect(extracted.primaryTurns[0]?.assistantText).toContain('纯白英短团子一定软乎乎的！')
      expect(extracted.primaryTurns[1]?.userText).toContain('它已经陪伴我十年了。')
      expect(JSON.stringify(extracted.primaryTurns)).not.toContain('橘猫')
      expect(JSON.stringify(extracted.primaryTurns)).not.toContain('胖虎')

      let seenPrompt = ''
      const dreamRes = await mem.runDreaming({
        agentId: 'liora',
        sessions: [
          {
            sessionId: sid,
            currentSeq: Number(sess.seq),
            events: allEvs,
          },
        ],
        async customInvokeLlm(req) {
          seenPrompt = JSON.stringify(req)
          return {
            text: JSON.stringify({
              operations: [
                {
                  op: 'add_item',
                  target: 'facts_and_prefs',
                  text: '家里有一只陪伴十年的纯白英短猫，名叫团子。',
                  turnNumbers: [1, 3],
                },
              ],
            }),
          }
        },
      })
      expect(dreamRes.addedCount).toBe(1)
      expect(seenPrompt).toContain('我最喜欢的猫咪叫团子，它是纯白英短。')
      expect(seenPrompt).toContain('纯白英短团子一定软乎乎的！')
      expect(seenPrompt).toContain('它已经陪伴我十年了。')
      expect(seenPrompt).not.toContain('橘猫')
      expect(seenPrompt).not.toContain('胖虎')
    } finally {
      await host.dispose()
    }
  })
})
