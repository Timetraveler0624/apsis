import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { createAssistantMessage, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  appendPluginRecord,
  createStoreSession,
  PersistedSessionDataService,
  SessionStore,
} from './_dsh-session-helper.js'
import {
  loadSessionLineageLedger,
  upsertSessionLineageEntry,
} from '../src/governance.js'
import ApsisMemory, {
  MEMORY_ACTIONS_PATH,
  MEMORY_SNAPSHOT_PATH,
  mountMemoryWebRoutes,
  SessionMemoryPermissionError,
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

const sandboxes: string[] = []
function makeSandbox(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `apsis-p3-b1-${label}-`))
  sandboxes.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of sandboxes) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore Windows cleanup locks
    }
  }
})

async function bootHost(root: string, opts?: { readonly memoryEnabled?: boolean; readonly defaultAgentId?: string }) {
  const ctx = new Context()
  const organizerCalls: string[] = []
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
    async *stream(request: { model?: string; messages?: unknown[] }) {
      if (request?.model === 'organizer') {
        organizerCalls.push(JSON.stringify(request))
      }
      const text = request?.model === 'organizer' ? '{"operations":[]}' : 'ok'
      yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
      yield { type: 'text-delta' as const, index: 0, text }
      yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text } }
      yield { type: 'usage' as const, usage: { inputTokens: 10, outputTokens: 5 } }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    }
  }

  ctx.effect(() => ctx.llm.registerAdapter(['mock'], new MockAdapter()))
  ctx.plugin(ApsisCoreInfra, {
    storageDir: join(root, 'infra'),
    yieldCooldownMs: 0,
    organizerModel: { provider: 'mock', model: 'organizer' },
  })
  ctx.plugin(ApsisMemory, {
    enabled: opts?.memoryEnabled ?? true,
    memoryRootDir: join(root, 'memory'),
    externalIndexRootDir: join(root, 'cache', 'memory-index'),
    externalModelsCacheDir: join(root, 'cache', 'models'),
    defaultAgentId: opts?.defaultAgentId ?? 'liora',
    embedding: { mode: 'disabled' },
    autoDreamOnIdle: false,
  })
  await sleep(100)
  return { ctx, organizerCalls }
}

function appendSyntheticGroupTurn(session: any, userText: string, assistantText: string, turn = 1): void {
  session.append('turn/start', { turn })
  session.append(
    'user/message',
    createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: userText }] }),
    { surfaceOp: 'append' },
  )
  session.append('step/start', { turn, step: 1 })
  session.append(
    'assistant/message',
    {
      turn,
      step: 1,
      message: createAssistantMessage({
        source: { kind: 'model', provider: 'mock', model: 'clair-m' },
        content: [{ type: 'text', text: assistantText }],
      }),
      stream: [],
    },
    { surfaceOp: 'append' },
  )
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

describe('Phase 3 Review Batch 1 (P3-P0-01): Shared Group Chat Write-Side Isolation in @apsis-ai/memory', () => {
  it('locks live group sessions to readonly (modeReason: group), blocks mode/binding mutations, and keeps HANDOFF & Dreaming clean', async () => {
    const root = makeSandbox('live-group')
    const { ctx, organizerCalls } = await bootHost(root)
    try {
      const session = await createStoreSession(ctx, 'grp-live-1' as SessionId, { cwd: root })
      // Tag session as group AFTER session/created (exact createGroupSession sequence)
      appendPluginRecord(session, 'plugin:apsis-group-chat/session' as any, {
        groupId: 'grp_1',
        title: 'Living Room',
        memberAgentIds: ['clair', 'liora'],
        maxRelayHops: 2,
        routingMode: 'mention_only',
      } as any)

      expect(ctx.apsisMemory.getSessionMode(session)).toBe('readonly')
      expect(ctx.apsisMemory.getSessionMode(String(session.id))).toBe('readonly')
      expect(ctx.apsisMemory.getSessionModeReason(session)).toBe('group')

      // Snapshot reflects readonly + group reason
      const snap = ctx.apsisMemory.getSnapshot()
      expect(snap.sessionModes[String(session.id)]).toBe('readonly')
      expect(snap.sessionModeReasons?.[String(session.id)]).toBe('group')

      // Attempting to switch group to write or bind it to a single agent must fail
      expect(() => ctx.apsisMemory.setSessionMode(session, 'write')).toThrow(SessionMemoryPermissionError)
      expect(() => ctx.apsisMemory.bindSessionToAgent(session, 'liora')).toThrow(/Group chat sessions/)

      // Simulate group conversation + compaction summary
      appendSyntheticGroupTurn(session, '@澄澄 你觉得怎样？', 'CLAIR_GROUP_UTTERANCE_9Z 我觉得很好。', 1)
      const lastSeq = Number(session.seq)
      session.append('compaction/summary', {
        compactionId: 'cmp_group_1' as any,
        summary: [{ type: 'text', text: 'GROUP_COMPACT_SECRET_8Y 群聊摘要' }],
        shadowedRange: { start: 1 as any, end: lastSeq as any },
        shadowedSeqs: [],
        shadowedTokenCount: 40,
        provider: 'mock',
        model: 'summarizer',
      })
      await sleep(40)

      // 1. Not registered as writable in `.session-lineage.json`
      const lineage = loadSessionLineageLedger(ctx.apsisMemory.topology.sessionLineageFile)
      expect(lineage.sessions[String(session.id)]).toBeUndefined()

      // 2. HANDOFF.md for default agent (`liora`) contains zero group content
      const handoffPath = ctx.apsisMemory.topology.ensureAgentScaffold('liora').handoffFile
      const handoffText = existsSync(handoffPath) ? readFileSync(handoffPath, 'utf8') : ''
      expect(handoffText).not.toContain('CLAIR_GROUP_UTTERANCE_9Z')
      expect(handoffText).not.toContain('GROUP_COMPACT_SECRET_8Y')

      // 3. Direct rememberItem & addQuickNote are blocked on group sessions
      const remRes = await ctx.apsisMemory.rememberItem({
        text: 'Group note should be blocked',
        sessionId: String(session.id),
      })
      expect(remRes.saved).toBe(false)
      expect(remRes.blockedByMode).toBe('group_readonly')
      await expect(
        ctx.apsisMemory.addQuickNote('Blocked note', 'liora', String(session.id)),
      ).rejects.toThrow(SessionMemoryPermissionError)

      // 4. Live Dreaming AND explicit sessions Dreaming both exclude the group session
      const dreamRes = await ctx.apsisMemory.runDreaming({ agentId: 'liora' })
      expect(dreamRes.processedSessions).toBe(0)
      expect(organizerCalls).toHaveLength(0)

      const explicitRes = await ctx.apsisMemory.runDreaming({
        agentId: 'liora',
        sessions: [
          {
            sessionId: String(session.id),
            currentSeq: Number(session.seq),
            events: session.snapshotEvents(),
          },
        ],
      })
      expect(explicitRes.processedSessions).toBe(0)
      expect(organizerCalls).toHaveLength(0)
    } finally {
      await ctx.fiber.dispose()
      await sleep(50)
    }
  })

  it('excludes persisted group sessions from cold Dreaming backfill, quarantined lineage rebuild, and historical import', async () => {
    const root = makeSandbox('cold-group')
    let groupSid = ''

    // Boot 1 (with memory disabled first so session is created pre-memory as an unmanaged historical candidate)
    {
      const { ctx } = await bootHost(root, { memoryEnabled: false })
      try {
        const { agent } = await ctx.agents.create({
          sessionId: 'grp-cold-1' as SessionId,
          agentOptions: { provider: 'mock', model: 'm' },
        })
        const session = agent.session
        groupSid = String(session.id)
        appendPluginRecord(session, 'plugin:apsis-group-chat/session' as any, {
          groupId: 'grp_cold',
          title: 'Cold Group',
          memberAgentIds: ['clair', 'liora'],
          maxRelayHops: 2,
          routingMode: 'mention_only',
        } as any)
        appendSyntheticGroupTurn(session, '@澄澄 冷归档测试', 'COLD_CLAIR_UTTERANCE_4X', 1)
        await sleep(60)
      } finally {
        await ctx.fiber.dispose()
        await sleep(80)
      }
    }

    // Boot 2: memory enabled -> verify historical preview/import skips group session
    {
      const { ctx, organizerCalls } = await bootHost(root, { memoryEnabled: true })
      try {
        const preview = await ctx.apsisMemory.previewHistoricalSessions('liora')
        expect(preview.sessionIds).not.toContain(groupSid)

        // Simulate a legacy/pre-fix polluted `.session-lineage.json` that mistakenly recorded the group as writable
        upsertSessionLineageEntry(ctx.apsisMemory.topology.sessionLineageFile, groupSid, {
          origin: 'foreground',
          agentId: 'liora',
          mode: 'write',
          lastKnownSeq: 10,
        })

        // Cold Dreaming must inspect, detect group record, quarantine it to readonly/group, and NEVER send it to organizer
        const dreamRes = await ctx.apsisMemory.runDreaming({ agentId: 'liora' })
        expect(dreamRes.processedSessions).toBe(0)
        expect(organizerCalls).toHaveLength(0)

        const healedLedger = loadSessionLineageLedger(ctx.apsisMemory.topology.sessionLineageFile)
        expect(healedLedger.sessions[groupSid]).toMatchObject({
          mode: 'readonly',
          modeReason: 'group',
          isGroupSession: true,
        })

        // Cold mode query after healing returns readonly + group
        expect(ctx.apsisMemory.getSessionMode(groupSid as SessionId)).toBe('readonly')
        expect(ctx.apsisMemory.getSessionModeReason(groupSid as SessionId)).toBe('group')

        // Corrupt `.session-lineage.json` to trigger full quarantined rebuild -> rebuilt entry stays readonly/group!
        writeFileSync(ctx.apsisMemory.topology.sessionLineageFile, '{corrupt json', 'utf8')
        const dreamAfterCorrupt = await ctx.apsisMemory.runDreaming({ agentId: 'liora' })
        expect(dreamAfterCorrupt.processedSessions).toBe(0)
        expect(organizerCalls).toHaveLength(0)

        const rebuiltLedger = loadSessionLineageLedger(ctx.apsisMemory.topology.sessionLineageFile)
        expect(rebuiltLedger.sessions[groupSid]?.mode).toBe('readonly')
        expect(rebuiltLedger.sessions[groupSid]?.modeReason).toBe('group')
        expect(rebuiltLedger.sessions[groupSid]?.isGroupSession).toBe(true)
      } finally {
        await ctx.fiber.dispose()
        await sleep(60)
      }
    }
  })

  it('enforces GET-only snapshot and Schemastery action validation on memory HTTP gateway', async () => {
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void> | void>()
    const fakeWebServer = {
      register(route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    } as unknown as WebServer

    const bridge = mountMemoryWebRoutes(
      fakeWebServer,
      () => ({ revision: 1 }) as any,
      req => (req.headers['x-auth'] === 'ok' ? undefined : 401),
      async payload => ({ received: payload.action }),
    )

    const invoke = async (path: string, opts: { method?: string; headers?: Record<string, string>; body?: string }) => {
      const h = routes.get(path)!
      const req = Readable.from(opts.body ? [Buffer.from(opts.body)] : []) as unknown as IncomingMessage
      Object.assign(req, { method: opts.method ?? 'POST', url: path, headers: opts.headers ?? {} })
      const res = {
        statusCode: 0,
        headers: {} as Record<string, string>,
        body: '',
        setHeader(k: string, v: string) {
          this.headers[k.toLowerCase()] = v
        },
        end(b?: string) {
          this.body = String(b ?? '')
        },
      }
      await h(req, res as unknown as ServerResponse)
      return { status: res.statusCode, body: JSON.parse(res.body) as Record<string, unknown> }
    }

    try {
      const auth = { 'x-auth': 'ok', 'content-type': 'application/json' }
      expect((await invoke(MEMORY_SNAPSHOT_PATH, { method: 'DELETE', headers: { 'x-auth': 'ok' } })).status).toBe(405)
      expect((await invoke(MEMORY_SNAPSHOT_PATH, { method: 'GET', headers: { 'x-auth': 'ok' } })).status).toBe(200)
      expect((await invoke(MEMORY_ACTIONS_PATH, { method: 'POST', headers: { 'x-auth': 'ok', 'content-type': 'text/plain' }, body: '{"action":"run_dreaming"}' })).status).toBe(415)
      // Invalid enum value -> 400 (not 500)
      expect((await invoke(MEMORY_ACTIONS_PATH, { method: 'POST', headers: auth, body: JSON.stringify({ action: 'set_session_mode', sessionId: 's1', mode: 'bogus' }) })).status).toBe(400)
      // Non-string sessionId -> 400
      expect((await invoke(MEMORY_ACTIONS_PATH, { method: 'POST', headers: auth, body: JSON.stringify({ action: 'delete_session', sessionId: 123 }) })).status).toBe(400)
      // Valid action passes cleanly
      const ok = await invoke(MEMORY_ACTIONS_PATH, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ action: 'run_dreaming', agentId: 'liora' }),
      })
      expect(ok.status).toBe(200)
      expect(ok.body).toEqual({ ok: true, result: { received: 'run_dreaming' } })
    } finally {
      bridge.dispose()
    }
  })

  it('P3R2-P2-03 & explicit Dreaming guard: negative-caches ordinary sessions to avoid O(N^2) snapshotEvents scans, flips immediately on late group tag, and filters known group sessionId even when events are omitted', async () => {
    const root = makeSandbox('solo-neg-cache')
    const { ctx, organizerCalls } = await bootHost(root, { memoryEnabled: true })
    try {
      const session = await createStoreSession(ctx, 'ordinary-solo' as SessionId, { meta: { cwd: root } })
      expect(ctx.apsisMemory.getSessionMode(session)).toBe('write')

      const origSnapshot = session.snapshotEvents.bind(session)
      let snapshots = 0
      session.snapshotEvents = ((...args: Parameters<typeof origSnapshot>) => {
        snapshots += 1
        return origSnapshot(...args)
      }) as typeof session.snapshotEvents

      for (let i = 0; i < 128; i += 1) {
        appendPluginRecord(session, 'plugin:review/progress' as any, { index: i } as any)
      }
      expect(snapshots).toBeLessThanOrEqual(1)

      snapshots = 0
      for (let i = 0; i < 25; i += 1) {
        expect(ctx.apsisMemory.getSessionMode(session)).toBe('write')
      }
      expect(snapshots).toBe(0)

      // Late group tagging on the same session still flips immediately to readonly (modeReason: group)
      appendPluginRecord(session, 'plugin:apsis-group-chat/session' as any, {
        groupId: 'grp_late',
        title: 'Late Group',
        memberAgentIds: ['clair', 'liora'],
        maxRelayHops: 2,
        routingMode: 'mention_only',
      } as any)
      expect(ctx.apsisMemory.getSessionMode(session)).toBe('readonly')
      expect(ctx.apsisMemory.getSessionModeReason(session)).toBe('group')

      // Explicit runDreaming omitting `events` still skips known group sessionId
      const explicitRes = await ctx.apsisMemory.runDreaming({
        agentId: 'liora',
        sessions: [
          {
            sessionId: String(session.id),
            currentSeq: Number(session.seq),
          },
        ],
      })
      expect(explicitRes.processedSessions).toBe(0)
      expect(organizerCalls).toHaveLength(0)
    } finally {
      await ctx.fiber.dispose()
      await sleep(50)
    }
  })
})
