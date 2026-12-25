import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import ApsisMemory from '@apsis-ai/memory'
import { Context } from '@deepseek-ai/cordis'
import {
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  type ContentBlock,
  type GenerateOptions,
  type RequestMessage,
} from '@deepseek-ai/dsh-llm'
import {
  SessionId,
  SessionSeq,
  type Session,
  type SessionEvent,
} from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as NativeToolRegistryPlugin from '@deepseek-ai/dsh-tool-registry-native'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ApsisAgentProfile, {
  AGENT_PROFILE_ACTIONS_PATH,
  TURN_VERSIONS_PROJECTION_KEY,
  type EditUserPromptResult,
} from '../src/index.js'
import {
  collectSafeReadOnlyToolCallIds,
  computeTurnVersionsSummaryFromEvents,
  isExternalSideEffectToolEvent,
  replaceUserContentText,
  SAFE_READ_ONLY_TURN_TOOLS,
} from '../src/turn-versions.js'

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

describe('UX-3 Read-Only Tool Whitelist & Turn Versions Projection', () => {
  it('treats memory_search, memory_read_origin, and session_history_lookup as non-side-effecting while keeping memory_remember and bash blocked', () => {
    expect(SAFE_READ_ONLY_TURN_TOOLS.has('memory_search')).toBe(true)
    expect(SAFE_READ_ONLY_TURN_TOOLS.has('memory_read_origin')).toBe(true)
    expect(SAFE_READ_ONLY_TURN_TOOLS.has('session_history_lookup')).toBe(true)
    expect(SAFE_READ_ONLY_TURN_TOOLS.has('memory_remember')).toBe(false)
    expect(SAFE_READ_ONLY_TURN_TOOLS.has('bash')).toBe(false)

    // P1-03: Verify real DSH `createToolResultMessage` envelopes (carries `message.toolCallId`
    // and `message.source.callId`, with NO synthetic top-level `data.name`) across all 5 tools!
    for (const safeTool of ['memory_search', 'memory_read_origin', 'session_history_lookup'] as const) {
      const callId = `tc-real-${safeTool}`
      const realEvents = [
        {
          seq: SessionSeq(1),
          type: 'user/message',
          surfaceOp: { op: 'append' },
          data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Q1' }] },
        },
        {
          seq: SessionSeq(2),
          type: 'assistant/message',
          surfaceOp: { op: 'append' },
          data: {
            message: {
              role: 'assistant',
              content: [{ type: 'tool-call', id: callId, name: safeTool, args: {} }],
            },
          },
        },
        {
          seq: SessionSeq(3),
          type: 'tool/result',
          surfaceOp: { op: 'append' },
          data: {
            message: createToolResultMessage({
              callId,
              content: [{ type: 'text', text: 'ok' }],
              isError: false,
            }),
          },
        },
        {
          seq: SessionSeq(4),
          type: 'assistant/message',
          surfaceOp: { op: 'append' },
          data: { message: { role: 'assistant', content: [{ type: 'text', text: 'A1' }] } },
        },
      ] as unknown as SessionEvent[]

      const safeIds = collectSafeReadOnlyToolCallIds(realEvents)
      expect(safeIds.has(callId)).toBe(true)
      expect(isExternalSideEffectToolEvent(realEvents[1]!, safeIds)).toBe(false)
      expect(isExternalSideEffectToolEvent(realEvents[2]!, safeIds)).toBe(false)
      expect(computeTurnVersionsSummaryFromEvents(realEvents).lastTurnHasTools).toBe(false)
    }

    for (const unsafeTool of ['memory_remember', 'bash'] as const) {
      const callId = `tc-real-${unsafeTool}`
      const realUnsafeEvents = [
        {
          seq: SessionSeq(1),
          type: 'user/message',
          surfaceOp: { op: 'append' },
          data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Q1' }] },
        },
        {
          seq: SessionSeq(2),
          type: 'assistant/message',
          surfaceOp: { op: 'append' },
          data: {
            message: {
              role: 'assistant',
              content: [{ type: 'tool-call', id: callId, name: unsafeTool, args: {} }],
            },
          },
        },
        {
          seq: SessionSeq(3),
          type: 'tool/result',
          surfaceOp: { op: 'append' },
          data: {
            message: createToolResultMessage({
              callId,
              content: [{ type: 'text', text: 'done' }],
              isError: false,
            }),
          },
        },
      ] as unknown as SessionEvent[]
      expect(computeTurnVersionsSummaryFromEvents(realUnsafeEvents).lastTurnHasTools).toBe(true)
    }

    // P1-04: Steering user/message mid-turn after `bash` MUST NOT erase side-effect evidence!
    const steeringAfterBashEvents = [
      { seq: SessionSeq(1), type: 'turn/start', data: { turn: 1 } },
      {
        seq: SessionSeq(2),
        type: 'user/message',
        surfaceOp: { op: 'append' },
        data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Run bash' }] },
      },
      {
        seq: SessionSeq(3),
        type: 'assistant/message',
        surfaceOp: { op: 'append' },
        data: {
          message: {
            role: 'assistant',
            content: [{ type: 'tool-call', id: 'tc-b', name: 'bash', args: { cmd: 'ls' } }],
          },
        },
      },
      {
        seq: SessionSeq(4),
        type: 'tool/result',
        surfaceOp: { op: 'append' },
        data: {
          message: createToolResultMessage({
            callId: 'tc-b',
            content: [{ type: 'text', text: 'files' }],
            isError: false,
          }),
        },
      },
      {
        seq: SessionSeq(5),
        type: 'user/message',
        surfaceOp: { op: 'append' },
        data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Steering note' }] },
      },
      {
        seq: SessionSeq(6),
        type: 'assistant/message',
        surfaceOp: { op: 'append' },
        data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }] } },
      },
      { seq: SessionSeq(7), type: 'turn/end', data: { turn: 1, reason: 'stop' } },
    ] as unknown as SessionEvent[]
    expect(computeTurnVersionsSummaryFromEvents(steeringAfterBashEvents).lastTurnHasTools).toBe(true)

    // P1-09: Post-compaction retention of `editedPrompts` even after compaction replaces model surface
    const postCompactEditedEvents = [
      { seq: SessionSeq(1), type: 'turn/start', data: { turn: 1 } },
      {
        seq: SessionSeq(2),
        type: 'user/message',
        surfaceOp: { op: 'append' },
        data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Original sensitive prompt' }] },
      },
      {
        seq: SessionSeq(3),
        type: 'assistant/message',
        surfaceOp: { op: 'append' },
        data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Old answer' }] } },
      },
      { seq: SessionSeq(4), type: 'turn/end', data: { turn: 1, reason: 'stop' } },
      {
        seq: SessionSeq(5),
        type: 'user/message',
        surfaceOp: { op: 'replace', startSeq: SessionSeq(2), endSeq: SessionSeq(3) },
        data: {
          role: 'user',
          source: { kind: 'user', origin: 'apsis:edit-prompt', rootSeq: 2, editedAt: '2026-12-19T00:00:00Z' },
          content: [{ type: 'text', text: 'Sanitized edited prompt' }],
        },
      },
      {
        seq: SessionSeq(6),
        type: 'assistant/message',
        surfaceOp: { op: 'append' },
        data: { message: { role: 'assistant', content: [{ type: 'text', text: 'New answer' }] } },
      },
      // Compaction checkpoint replaces earlier surface nodes [2..6]
      {
        seq: SessionSeq(7),
        type: 'user/message',
        surfaceOp: { op: 'replace', startSeq: SessionSeq(5), endSeq: SessionSeq(6) },
        data: {
          role: 'user',
          source: { kind: 'compaction' },
          content: [{ type: 'text', text: '<compaction-summary>summary</compaction-summary>' }],
        },
      },
    ] as unknown as SessionEvent[]
    const postCompactSummary = computeTurnVersionsSummaryFromEvents(postCompactEditedEvents)
    expect(postCompactSummary.editedPrompts).toHaveLength(1)
    expect(postCompactSummary.editedPrompts[0]).toMatchObject({
      rootSeq: 2,
      currentSeq: 5,
      text: 'Sanitized edited prompt',
    })

    // Legacy logs whose turn-versions record predates `previousPromptText` still recover it from shadowed user nodes
    const legacyPromptVersionEvents = [
      { seq: SessionSeq(1), type: 'turn/start', data: { turn: 1 } },
      {
        seq: SessionSeq(2),
        type: 'user/message',
        surfaceOp: 'append',
        data: { id: 'u_legacy_1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '不知道聊什么，想随便聊聊' }] },
      },
      {
        seq: SessionSeq(3),
        type: 'assistant/message',
        surfaceOp: 'append',
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '那我们就随便扯扯~' }] } },
      },
      { seq: SessionSeq(4), type: 'turn/end', data: { turn: 1, reason: 'stop' } },
      {
        seq: SessionSeq(5),
        type: 'user/message',
        surfaceOp: { op: 'replace', startSeq: SessionSeq(2), endSeq: SessionSeq(3) },
        data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '想给你看看 apsis 的 UI~' }] },
      },
      {
        seq: SessionSeq(6),
        type: 'plugin:apsis-agent-profile/turn-versions',
        ignorable: true,
        data: {
          version: 1,
          replacedAt: '2026-12-19T10:00:00Z',
          startSeq: 2,
          endSeq: 3,
          assistantText: '那我们就随便扯扯~',
          turn: 1,
          editedPrompt: true,
          promptText: '想给你看看 apsis 的 UI~',
          rootUserSeq: 2,
        },
      },
    ] as unknown as SessionEvent[]
    const legacySummary = computeTurnVersionsSummaryFromEvents(legacyPromptVersionEvents)
    expect(legacySummary.versions).toHaveLength(1)
    expect(legacySummary.versions[0]).toMatchObject({
      version: 1,
      assistantText: '那我们就随便扯扯~',
      previousPromptText: '不知道聊什么，想随便聊聊',
      rootUserSeq: 2,
      rootUserMessageId: 'u_legacy_1',
    })

    // P2-09: Share-viewer user messages must not be treated as ordinary editable prompts
    const shareViewerEvents = [
      {
        seq: SessionSeq(1),
        type: 'user/message',
        surfaceOp: { op: 'append' },
        data: {
          role: 'user',
          source: { kind: 'user', principal: { kind: 'share-viewer', id: 'v1' } },
          content: [{ type: 'text', text: 'Viewer comment' }],
        },
      },
    ] as unknown as SessionEvent[]
    expect(computeTurnVersionsSummaryFromEvents(shareViewerEvents).editedPrompts ?? []).toHaveLength(0)
  })

  it('preserves non-text attachments while replacing user prompt text cleanly', () => {
    const original = [
      { type: 'image', attachment: { id: 'img-1', mediaType: 'image/png' } },
      { type: 'text', text: '旧问题' },
      { type: 'file', attachment: { id: 'file-1', name: 'spec.md' } },
    ] as unknown as readonly ContentBlock[]
    const updated = replaceUserContentText(original, '修改后的新问题')
    expect(updated).toEqual([
      { type: 'image', attachment: { id: 'img-1', mediaType: 'image/png' } },
      { type: 'file', attachment: { id: 'file-1', name: 'spec.md' } },
      { type: 'text', text: '修改后的新问题' },
    ])
  })
})

describe('UX-3 editUserPrompt End-to-End (Path A Replace + Path B Auto-Fork)', () => {
  it('replaces trailing clean prompt in-place with attachment preservation, memory rollback, editedPrompts projection, repeated edit, and forks earlier turns cleanly', async () => {
    const root = makeTempDir('apsis-edit-prompt-e2e-')
    const dshHome = join(root, 'dsh')
    const userHome = join(root, 'home')

    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    const httpServer = createServer((httpReq: IncomingMessage, httpRes: ServerResponse) => {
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

    const llmRequests: { messages: readonly RequestMessage[] }[] = []
    let replySeq = 0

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
      async *stream(request: GenerateOptions) {
        llmRequests.push({ messages: request.messages })
        const text = `回复 #${String(++replySeq)}`
        yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
        yield { type: 'text-delta' as const, index: 0, text }
        yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text } }
        yield { type: 'usage' as const, usage: { inputTokens: 12, outputTokens: 8 } }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new ScriptedAdapter()))

    // Mock sessionController.fork so Path B mid-conversation fork works end-to-end
    const forkCalls: Array<{ sessionId: string; atSeq: number }> = []
    let createCount = 0
    ctx.provide('sessionController', {
      async create(opts?: { cwd?: string; agentPreset?: string }) {
        createCount += 1
        const newId = SessionId(`fork-created-${String(createCount)}`)
        await ctx.agents.create({
          sessionId: newId,
          meta: { cwd: opts?.cwd ?? root, ...(opts?.agentPreset ? { agentPreset: opts.agentPreset } : {}) },
          agentOptions: { provider: 'mock', model: 'm-1' },
        })
        return { sessionId: newId }
      },
      async fork(opts: { sessionId: SessionId; atSeq: number }) {
        forkCalls.push({ sessionId: String(opts.sessionId), atSeq: opts.atSeq })
        const newId = SessionId(`forked-${String(forkCalls.length)}`)
        const parentAgent = ctx.agents.get(opts.sessionId)
        const { agent: forkedAgent } = await ctx.agents.create({
          sessionId: newId,
          meta: { cwd: root },
          agentOptions: { provider: 'mock', model: 'm-1' },
        })
        // Simulate real DSH seeded fork metadata (inherited prefix + parentSession + inheritedEventCount)
        const sessObj = forkedAgent.session as unknown as {
          header?: Record<string, unknown>
          inheritedEventCount?: number
        }
        sessObj.header = {
          ...(sessObj.header ?? {}),
          isSeeded: true,
          parentSession: String(opts.sessionId),
        }
        if (parentAgent) {
          forkedAgent.session.append('turn/start', { turn: 1 } as never)
          forkedAgent.session.append(
            'user/message',
            createUserMessage({
              source: { kind: 'user' },
              content: [{ type: 'text', text: '继承的前缀首轮' }],
            }),
            { surfaceOp: 'append' },
          )
          forkedAgent.session.append('turn/end', { turn: 1, reason: 'stop' } as never)
          sessObj.inheritedEventCount = forkedAgent.session.snapshotEvents().length
        }
        return { sessionId: newId }
      },
    } as never)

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
      defaultAgentId: 'lyra',
      embedding: { mode: 'disabled' },
      autoDreamOnIdle: false,
    })
    ctx.plugin(ApsisAgentProfile, {
      dshHomeDir: dshHome,
      userHomeDir: userHome,
      defaultAgentId: 'lyra',
    })
    await sleep(100)

    const postAction = async (body: Record<string, unknown>) => {
      const resp = await fetch(`${baseUrl}${AGENT_PROFILE_ACTIONS_PATH}`, {
        method: 'POST',
        headers: { 'x-apsis-token': 'ok', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return {
        status: resp.status,
        body: (await resp.json()) as Record<string, unknown>,
      }
    }

    try {
      const { agent } = await ctx.agents.create({
        sessionId: SessionId('edit-e2e-1'),
        meta: { cwd: root },
        agentOptions: { provider: 'mock', model: 'm-1' },
      })
      const sid = String(agent.session.id)

      // Turn 1 with text + synthetic attachment block
      agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [
            { type: 'text', text: '第一轮原始提问' },
            { type: 'file', attachment: { id: 'f-1', name: 'design.md', bytes: 120 } } as never,
          ],
        }),
      )
      await agent.whenIdle()

      const turn1UserEvent = agent.session
        .snapshotEvents()
        .find(ev => ev.type === 'user/message')!
      const turn1Seq = Number(turn1UserEvent.seq)

      // Save a Turn 1 memory item to verify Path-A edit rolls it back synchronously
      await ctx.apsisMemory.rememberItem({
        agentId: 'lyra',
        sessionId: sid,
        turnNumber: 1,
        text: '编辑前临时记住的内容',
      })
      expect(await ctx.apsisMemory.listSessionItems(sid, { agentId: 'lyra' })).toHaveLength(1)

      // Path A Edit #1 on Turn 1 via HTTP
      const edit1Resp = await postAction({
        action: 'edit_user_prompt',
        sessionId: `s_${sid}`,
        targetSeq: turn1Seq,
        text: '第一轮改写后的提问',
      })
      expect(edit1Resp.status).toBe(200)
      const edit1 = edit1Resp.body.result as EditUserPromptResult
      expect(edit1.mode).toBe('replace')
      expect(edit1.targetSessionId).toBe(sid)
      expect(edit1.editedPrompt).toMatchObject({
        rootSeq: turn1Seq,
        text: '第一轮改写后的提问',
      })
      expect(edit1.supersededTurns).toContain(1)

      // Memory from superseded Turn 1 was rolled back synchronously
      expect(await ctx.apsisMemory.listSessionItems(sid, { agentId: 'lyra' })).toHaveLength(0)

      await agent.whenIdle()
      await sleep(80)

      // Verify projection carries editedPrompts AND attachment survived on replacement user/message
      const projSvc = (
        ctx as unknown as {
          sessionProjections: {
            snapshot(session: Session): { values: Record<string, unknown> }
          }
        }
      ).sessionProjections
      const projVal = projSvc.snapshot(agent.session).values[TURN_VERSIONS_PROJECTION_KEY] as {
        editedPrompts?: readonly { rootSeq: number; currentSeq: number; text: string }[]
      }
      expect(projVal.editedPrompts).toHaveLength(1)
      expect(projVal.editedPrompts?.[0]).toMatchObject({
        rootSeq: turn1Seq,
        text: '第一轮改写后的提问',
      })

      expect(edit1.editedPrompt).toBeDefined()
      const replacedEvent = agent.session
        .snapshotEvents()
        .find(ev => Number(ev.seq) === edit1.editedPrompt!.currentSeq) as SessionEvent<'user/message'>
      expect(replacedEvent.data.content).toEqual([
        { type: 'file', attachment: { id: 'f-1', name: 'design.md', bytes: 120 } },
        { type: 'text', text: '第一轮改写后的提问' },
      ])

      // Path A Edit #2 (repeated edit passing original rootSeq & current expectedCurrentSeq!)
      const edit2Resp = await postAction({
        action: 'edit_user_prompt',
        sessionId: sid,
        targetSeq: turn1Seq,
        expectedCurrentSeq: edit1.editedPrompt!.currentSeq,
        text: '第一轮二次改写',
      })
      expect(edit2Resp.status).toBe(200)
      const edit2 = edit2Resp.body.result as EditUserPromptResult
      expect(edit2.mode).toBe('replace')
      expect(edit2.editedPrompt).toBeDefined()
      expect(edit2.editedPrompt!.rootSeq).toBe(turn1Seq)
      expect(edit2.editedPrompt!.text).toBe('第一轮二次改写')
      await agent.whenIdle()

      // Every archived version preserves the exact prompt text that produced it for synchronized browsing
      const afterEdit2Summary = computeTurnVersionsSummaryFromEvents(agent.session.snapshotEvents())
      expect(afterEdit2Summary.versions).toHaveLength(2)
      expect(afterEdit2Summary.versions[0]?.previousPromptText).toBe('第一轮原始提问')
      expect(afterEdit2Summary.versions[1]?.previousPromptText).toBe('第一轮改写后的提问')
      expect(afterEdit2Summary.versions[0]?.rootUserSeq).toBe(turn1Seq)
      expect(afterEdit2Summary.versions[1]?.rootUserSeq).toBe(turn1Seq)

      // P2-02: Stale edit supplying superseded expectedCurrentSeq MUST be rejected with 409!
      const staleEditResp = await postAction({
        action: 'edit_user_prompt',
        sessionId: sid,
        targetSeq: turn1Seq,
        expectedCurrentSeq: edit1.editedPrompt!.currentSeq,
        text: '过时的覆盖尝试',
      })
      expect(staleEditResp.status).toBe(409)

      // Now add Turn 2 and Turn 3 so Turn 1 & Turn 2 become earlier turns
      agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '第二轮原始提问' }],
        }),
      )
      await agent.whenIdle()
      const turn2Seq = Number(
        [...agent.session.snapshotEvents()].reverse().find(ev => ev.type === 'user/message')!.seq,
      )

      agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '第三轮提问' }],
        }),
      )
      await agent.whenIdle()

      // Path B Edit on Turn 2 (earlier turn -> forks at previous turn/end!)
      const forkTurn2Resp = await postAction({
        action: 'edit_user_prompt',
        sessionId: sid,
        targetSeq: turn2Seq,
        text: '从第二轮分叉的新提问',
      })
      expect(forkTurn2Resp.status).toBe(200)
      const forkTurn2 = forkTurn2Resp.body.result as EditUserPromptResult
      expect(forkTurn2.mode).toBe('fork')
      expect(forkTurn2.targetSessionId).not.toBe(sid)
      expect(typeof forkTurn2.forkedFromSeq).toBe('number')
      expect(forkCalls).toHaveLength(1)
      // Option ②: Seeded fork from a `write` session locks child `readonly` while parent remains `write`
      const forkTurn2Child = ctx.agents.get(SessionId(forkTurn2.targetSessionId))
      expect(forkTurn2Child).toBeDefined()
      expect(ctx.apsisMemory.getSessionMode(forkTurn2Child!.session)).toBe('readonly')
      expect(ctx.apsisMemory.getSessionMode(agent.session)).toBe('write')
      await forkTurn2Child!.whenIdle()

      // Path B Edit on Turn 1 (first turn -> forkBoundary is null, creates fresh child session!)
      const forkTurn1Resp = await postAction({
        action: 'edit_user_prompt',
        sessionId: sid,
        targetSeq: turn1Seq,
        text: '从第一轮开启的全新分支',
      })
      expect(forkTurn1Resp.status).toBe(200)
      const forkTurn1 = forkTurn1Resp.body.result as EditUserPromptResult
      expect(forkTurn1.mode).toBe('fork')
      expect(forkTurn1.targetSessionId).not.toBe(sid)
      expect(forkTurn1.forkedFromSeq).toBeNull()

      // P1-01: First-turn fork from an `incognito` source session MUST preserve `incognito` on child!
      const { agent: incogAgent } = await ctx.agents.create({
        sessionId: SessionId('edit-incog-src'),
        meta: { cwd: root },
        agentOptions: { provider: 'mock', model: 'm-1' },
      })
      await ctx.apsisMemory.setSessionMode(incogAgent.session, 'incognito', {
        agentId: 'lyra',
        reason: 'explicit',
      })
      expect(ctx.apsisMemory.getSessionMode(incogAgent.session)).toBe('incognito')

      incogAgent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '隐私首轮提问' }],
        }),
      )
      await incogAgent.whenIdle()
      const incogSeq = Number(
        incogAgent.session.snapshotEvents().find(ev => ev.type === 'user/message')!.seq,
      )
      const incogForkResp = await postAction({
        action: 'edit_user_prompt',
        sessionId: String(incogAgent.session.id),
        targetSeq: incogSeq,
        text: '改写后的隐私提问',
        forceFork: true,
      })
      expect(incogForkResp.status).toBe(200)
      const incogFork = incogForkResp.body.result as EditUserPromptResult
      expect(incogFork.mode).toBe('fork')
      const incogChild = ctx.agents.get(SessionId(incogFork.targetSessionId))
      expect(incogChild).toBeDefined()
      expect(ctx.apsisMemory.getSessionMode(incogChild!.session)).toBe('incognito')
      await incogChild!.whenIdle()

      // Turn-2 seeded fork from an `incognito` source MUST stay `incognito` (never throw SessionModeLockedError or downgrade to readonly!)
      incogAgent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '隐私第二轮提问' }],
        }),
      )
      await incogAgent.whenIdle()
      const incogTurn2Seq = Number(
        [...incogAgent.session.snapshotEvents()]
          .reverse()
          .find(ev => ev.type === 'user/message')!.seq,
      )
      const incogTurn2ForkResp = await postAction({
        action: 'edit_user_prompt',
        sessionId: String(incogAgent.session.id),
        targetSeq: incogTurn2Seq,
        text: '改写后的隐私第二轮提问',
        forceFork: true,
      })
      expect(incogTurn2ForkResp.status).toBe(200)
      const incogTurn2Fork = incogTurn2ForkResp.body.result as EditUserPromptResult
      expect(incogTurn2Fork.mode).toBe('fork')
      expect(typeof incogTurn2Fork.forkedFromSeq).toBe('number')
      const incogTurn2Child = ctx.agents.get(SessionId(incogTurn2Fork.targetSessionId))
      expect(incogTurn2Child).toBeDefined()
      expect(ctx.apsisMemory.getSessionMode(incogTurn2Child!.session)).toBe('incognito')
      await incogTurn2Child!.whenIdle()

      // P1-02 + P1-05: Failed turn (no assistant reply) + reconciliation failure -> idempotent retry supersedes Turn 1!
      const { agent: failAgent } = await ctx.agents.create({
        sessionId: SessionId('edit-fail-turn'),
        meta: { cwd: root },
        agentOptions: { provider: 'mock', model: 'm-1' },
      })
      failAgent.session.append('turn/start', { turn: 1 } as never)
      const failUserEv = failAgent.session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '失败轮次原提问' }],
        }),
        { surfaceOp: 'append' },
      )
      failAgent.session.append('turn/end', { turn: 1, reason: 'error' } as never)

      let failReconcileOnce = true
      const origReconcile = ctx.apsisMemory.reconcileReplacementEvent.bind(ctx.apsisMemory)
      const reconcileSpy = vi
        .spyOn(ctx.apsisMemory, 'reconcileReplacementEvent')
        .mockImplementation(async (sessionOrId, replacementEvent) => {
          if (failReconcileOnce) {
            failReconcileOnce = false
            throw new Error('injected reconciliation failure')
          }
          return origReconcile(sessionOrId, replacementEvent)
        })

      const failAttempt1 = await postAction({
        action: 'edit_user_prompt',
        sessionId: String(failAgent.session.id),
        targetSeq: Number(failUserEv.seq),
        text: '失败轮次改写提问',
      })
      expect(failAttempt1.status).toBe(500)
      expect(reconcileSpy).toHaveBeenCalledTimes(1)

      // Retry exact same edit -> idempotent recovery finishes reconciliation for Turn 1 and wakes cleanly!
      const failAttempt2 = await postAction({
        action: 'edit_user_prompt',
        sessionId: String(failAgent.session.id),
        targetSeq: Number(failUserEv.seq),
        text: '失败轮次改写提问',
      })
      expect(failAttempt2.status).toBe(200)
      const recovered = failAttempt2.body.result as EditUserPromptResult
      expect(recovered.mode).toBe('replace')
      expect(recovered.supersededTurns).toContain(1)
      expect(reconcileSpy).toHaveBeenCalledTimes(2)
      await failAgent.whenIdle()

      // Active historical version continuation (`activate_turn_version`):
      // Turn 1 (v1) -> Path-A edit to Turn 2 (v2) + Turn 2 memory -> activate v1 ->
      // verify model context restores v1 prompt (+attachment) & v1 reply, Turn 2 memory rolls back,
      // Turn 1 unhides & Turn 2 hides in `supersededTurns`, and follow-up Turn 3 continues from v1!
      const { agent: actAgent } = await ctx.agents.create({
        sessionId: SessionId('activate-version-e2e'),
        meta: { cwd: root },
        agentOptions: { provider: 'mock', model: 'm-1' },
      })
      const actSid = String(actAgent.session.id)
      actAgent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [
            { type: 'text', text: '不知道呢~就是想随便聊聊' },
            { type: 'file', attachment: { id: 'f-keep', name: 'note.txt', bytes: 32 } } as never,
          ],
        }),
      )
      await actAgent.whenIdle()

      const actTurn1Seq = Number(
        actAgent.session.snapshotEvents().find(ev => ev.type === 'user/message')!.seq,
      )
      const editToV2Resp = await postAction({
        action: 'edit_user_prompt',
        sessionId: actSid,
        targetSeq: actTurn1Seq,
        text: '想给你看看 apsis 的 UI~',
      })
      expect(editToV2Resp.status).toBe(200)
      await actAgent.whenIdle()

      // Record a Turn 2 memory item (from v2) that MUST be rolled back when switching back to v1!
      await ctx.apsisMemory.rememberItem({
        agentId: 'lyra',
        sessionId: actSid,
        turnNumber: 2,
        text: '第二版临时记录：正在讨论 Apsis UI。',
      })
      expect(await ctx.apsisMemory.listSessionItems(actSid, { agentId: 'lyra' })).toHaveLength(1)

      // Activate archived version 1 so follow-up messages continue from v1 instead of v2!
      const activateResp = await postAction({
        action: 'activate_turn_version',
        sessionId: actSid,
        targetVersion: 1,
      })
      expect(activateResp.status).toBe(200)
      const activated = activateResp.body.result as {
        readonly activatedVersion: number
        readonly activatedTurn?: number
        readonly supersededTurns: readonly number[]
        readonly previousVersions: readonly { readonly version: number; readonly previousPromptText?: string }[]
        readonly editedPrompts?: readonly unknown[]
      }
      expect(activated.activatedVersion).toBe(1)
      expect(activated.activatedTurn).toBe(1)
      // Turn 1 is reactivated (unhidden); Turn 2 (swapped out v2) is now superseded (hidden)
      expect(activated.supersededTurns).toContain(2)
      expect(activated.supersededTurns).not.toContain(1)
      // Restored back to original prompt text -> editedPrompts clears cleanly!
      expect(activated.editedPrompts ?? []).toHaveLength(0)
      // Only the swapped-out v2 remains in archived versions (no duplicate v1!)
      expect(activated.previousVersions).toHaveLength(1)
      expect(activated.previousVersions[0]?.previousPromptText).toBe('想给你看看 apsis 的 UI~')

      // Turn 2 memory was rolled back synchronously
      expect(await ctx.apsisMemory.listSessionItems(actSid, { agentId: 'lyra' })).toHaveLength(0)

      // Model-visible derived messages now hold v1 prompt (+attachment) and v1 reply, NOT v2!
      const derivedAfterActivate = actAgent.session.deriveMessages()
      const derivedJson = JSON.stringify(derivedAfterActivate)
      expect(derivedJson).toContain('不知道呢~就是想随便聊聊')
      expect(derivedJson).toContain('note.txt')
      expect(derivedJson).not.toContain('想给你看看 apsis 的 UI~')

      // Round-trip back to v2, then back to v1 again -> zero duplicate versions and exact turn-hiding symmetry!
      const v2ArchivedVersion = activated.previousVersions[0]!.version
      const backToV2Resp = await postAction({
        action: 'activate_turn_version',
        sessionId: actSid,
        targetVersion: v2ArchivedVersion,
      })
      expect(backToV2Resp.status).toBe(200)
      const backToV2 = backToV2Resp.body.result as {
        readonly activatedTurn?: number
        readonly supersededTurns: readonly number[]
        readonly previousVersions: readonly { readonly version: number; readonly previousPromptText?: string }[]
        readonly editedPrompts?: readonly { readonly text: string }[]
      }
      expect(backToV2.activatedTurn).toBe(2)
      expect(backToV2.supersededTurns).toContain(1)
      expect(backToV2.supersededTurns).not.toContain(2)
      expect(backToV2.editedPrompts?.[0]?.text).toBe('想给你看看 apsis 的 UI~')
      expect(backToV2.previousVersions).toHaveLength(1)

      const backToV1Resp = await postAction({
        action: 'activate_turn_version',
        sessionId: actSid,
        targetVersion: backToV2.previousVersions[0]!.version,
      })
      expect(backToV1Resp.status).toBe(200)
      const backToV1 = backToV1Resp.body.result as {
        readonly activatedTurn?: number
        readonly supersededTurns: readonly number[]
        readonly previousVersions: readonly { readonly version: number }[]
        readonly editedPrompts?: readonly unknown[]
      }
      expect(backToV1.activatedTurn).toBe(1)
      expect(backToV1.supersededTurns).toContain(2)
      expect(backToV1.supersededTurns).not.toContain(1)
      expect(backToV1.editedPrompts ?? []).toHaveLength(0)
      expect(backToV1.previousVersions).toHaveLength(1)

      // Send a follow-up Turn 3 message; AgentLoop must advance cleanly with zero turn collision!
      actAgent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: '那我们聊聊扫雷吧' }],
        }),
      )
      await actAgent.whenIdle()
      const afterFollowupDerived = JSON.stringify(actAgent.session.deriveMessages())
      expect(afterFollowupDerived).toContain('不知道呢~就是想随便聊聊')
      expect(afterFollowupDerived).toContain('那我们聊聊扫雷吧')
      expect(afterFollowupDerived).not.toContain('想给你看看 apsis 的 UI~')

      // [D2-01] Regression: activate historical version (writes `turn: 0` sentinel) -> immediately
      // regenerate OR edit_user_prompt MUST supersede the reactivated turn (not stale `currentTurn`),
      // keep exact version metadata, roll back memories belonging to the reactivated turn, and emitChange()!
      const { agent: d201Agent } = await ctx.agents.create({
        sessionId: SessionId('d201-activate-then-regen-edit'),
        meta: { cwd: root },
        agentOptions: { provider: 'mock', model: 'm-1' },
      })
      const d201Sid = String(d201Agent.session.id)
      d201Agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'D2-01 prompt v1' }],
        }),
      )
      await d201Agent.whenIdle()

      // Record a Turn 1 memory item
      await ctx.apsisMemory.rememberItem({
        agentId: 'lyra',
        sessionId: d201Sid,
        turnNumber: 1,
        text: 'D2-01 Turn 1 memory that must roll back when v1 is later regenerated.',
      })
      expect(await ctx.apsisMemory.listSessionItems(d201Sid, { agentId: 'lyra' })).toHaveLength(1)

      // Regenerate once -> Turn 2 becomes live, Turn 1 archived as version 1 (supersededTurns: [1])
      const regen1 = await postAction({ action: 'regenerate_last_turn', sessionId: d201Sid })
      expect(regen1.status).toBe(200)
      await d201Agent.whenIdle()

      // Re-record a Turn 1 memory item (simulating preserved/restored Turn 1 memory) and observe emitChange on activate
      let observedProfileChanges = 0
      const unsubProfile = ctx.apsisAgentProfile.subscribe(() => {
        observedProfileChanges += 1
      })
      const revBeforeActivate = ctx.apsisAgentProfile.getSnapshot().revision
      const actV1Resp = await postAction({
        action: 'activate_turn_version',
        sessionId: d201Sid,
        targetVersion: 1,
      })
      unsubProfile()
      expect(actV1Resp.status).toBe(200)
      // D2-01: activateTurnVersion MUST call emitChange()
      expect(observedProfileChanges).toBeGreaterThanOrEqual(1)
      expect(ctx.apsisAgentProfile.getSnapshot().revision).toBeGreaterThan(revBeforeActivate)

      await ctx.apsisMemory.rememberItem({
        agentId: 'lyra',
        sessionId: d201Sid,
        turnNumber: 1,
        text: 'D2-01 reactivated Turn 1 memory.',
      })
      expect(await ctx.apsisMemory.listSessionItems(d201Sid, { agentId: 'lyra' })).toHaveLength(1)

      // Immediately regenerate AFTER activating v1 (`turn: 0` sentinel is at tail!)
      const regenAfterActivateResp = await postAction({
        action: 'regenerate_last_turn',
        sessionId: d201Sid,
      })
      expect(regenAfterActivateResp.status).toBe(200)
      const regenAfterActivate = regenAfterActivateResp.body.result as {
        readonly supersededTurns: readonly number[]
        readonly previousVersions: readonly { readonly version: number; readonly turn?: number }[]
      }
      // Both Turn 1 (reactivated and now replaced) AND Turn 2 (previously swapped out) MUST be superseded!
      expect(regenAfterActivate.supersededTurns).toContain(1)
      expect(regenAfterActivate.supersededTurns).toContain(2)
      const archivedV1AfterRegen = regenAfterActivate.previousVersions.at(-1)
      expect(archivedV1AfterRegen?.turn).toBe(1)
      // Turn 1 memory MUST have been rolled back cleanly!
      expect(await ctx.apsisMemory.listSessionItems(d201Sid, { agentId: 'lyra' })).toHaveLength(0)
      await d201Agent.whenIdle()

      // Now activate v2 (Turn 2) and immediately call `edit_user_prompt` on the `turn: 0` sentinel tail!
      const v2Entry = regenAfterActivate.previousVersions.find(v => v.turn === 2)
      expect(v2Entry).toBeDefined()
      const actV2Resp = await postAction({
        action: 'activate_turn_version',
        sessionId: d201Sid,
        targetVersion: v2Entry!.version,
      })
      expect(actV2Resp.status).toBe(200)

      await ctx.apsisMemory.rememberItem({
        agentId: 'lyra',
        sessionId: d201Sid,
        turnNumber: 2,
        text: 'D2-01 reactivated Turn 2 memory before edit.',
      })
      expect(await ctx.apsisMemory.listSessionItems(d201Sid, { agentId: 'lyra' })).toHaveLength(1)

      const editAfterActivateResp = await postAction({
        action: 'edit_user_prompt',
        sessionId: d201Sid,
        text: 'D2-01 edited prompt after activating v2',
      })
      expect(editAfterActivateResp.status).toBe(200)
      const editAfterActivate = editAfterActivateResp.body.result as EditUserPromptResult
      expect(editAfterActivate.mode).toBe('replace')
      expect(editAfterActivate.supersededTurns).toContain(1)
      expect(editAfterActivate.supersededTurns).toContain(2)
      expect(editAfterActivate.supersededTurns).toContain(3)
      // Turn 2 memory MUST be rolled back!
      expect(await ctx.apsisMemory.listSessionItems(d201Sid, { agentId: 'lyra' })).toHaveLength(0)
      await d201Agent.whenIdle()
    } finally {
      await ctx.fiber.dispose()
      await new Promise<void>(r => httpServer.close(() => r()))
    }
  })
})
