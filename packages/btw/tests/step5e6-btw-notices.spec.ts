import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, CreateAgentOptions, PreStepDecision } from '@deepseek-ai/dsh-agent'
import {
  createAssistantMessage,
  createSystemMessage,
  createUserMessage,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import {
  checkSessionLog,
  SESSION_FORMAT_VERSION,
  SessionId,
  type SessionEvent,
  type SessionHeader,
  type SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { appendPluginRecord, pluginRecordOf, Session } from '@deepseek-ai/dsh-session-store'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { afterEach, describe, expect, it } from 'vitest'
import ApsisBtw, {
  BTW_CONTEXT_SOURCE_KIND,
  BTW_META_RECORD_TYPE,
  BTW_PROMOTED_RECORD_TYPE,
  BTW_PROMOTED_SOURCE_KIND,
  BtwError,
  buildBtwContextNoticeMessage,
  buildBtwPromotedNoticeMessage,
  extractBtwMessagesFromEvents,
} from '../src/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'apsis-btw-5e6-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function makeBtwTestHost(sandboxDir: string) {
  const ctx = new Context()
  const sessionDataSvc = new MemorySessionDataService(ctx)
  const sessions = new Map<string, Session>()
  const agents = new Map<string, Agent>()

  const createTestSession = (
    id: SessionId,
    seed: readonly SessionEvent[] | undefined,
    header: SessionHeader | undefined,
    inheritedEventCount?: SessionLogOffset,
  ): Session => {
    const log = checkSessionLog(id, header, seed, inheritedEventCount, 'snapshot')
    const data = new ArraySessionData(log, sessionDataSvc)
    return Session.fromData(data, { mode: 'create' })
  }

  const makeAgent = (session: Session): { agent: Agent; handle: AgentHandle } => {
    const followups: UserMessage[] = []
    const agent = {
      id: session.id,
      session,
      ctx: ctx.extend(),
      status: 'idle' as 'idle' | 'running',
      options: {},
      inbox: { nextStep: [], nextTurn: [], clear() {} },
      model: { current: () => ({ provider: 'deepseek', model: 'deepseek-v4.1-flash-max' }), select() {} },
      followup(msg: UserMessage) {
        followups.push(msg)
      },
      cancel() {},
      async whenIdle() {},
    } as unknown as Agent

    const handle: AgentHandle = {
      agent,
      async dispose() {
        agents.delete(String(session.id))
        sessions.delete(String(session.id))
      },
    }
    return { agent, handle }
  }

  ctx.provide('sessions', {
    get: (id: SessionId) => sessions.get(String(id)),
    list: () => [...sessions.values()],
    detach: (id: SessionId) => sessions.delete(String(id)),
  } as unknown as Context['sessions'])

  ctx.provide('agents', {
    get: (id: SessionId) => agents.get(String(id)),
    list: () => [...agents.values()],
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
      const session = createTestSession(opts.sessionId, opts.seed, header, opts.inheritedEventCount)
      sessions.set(String(session.id), session)
      const { agent, handle } = makeAgent(session)
      agents.set(String(session.id), agent)
      ctx.emit('session/created' as never, session)
      return handle
    },
  } as unknown as Context['agents'])

  ctx.plugin(ApsisBtw, { storageDir: sandboxDir })

  const createParentSession = (
    id: string,
    opts?: {
      readonly memoryMode?: 'write' | 'readonly' | 'incognito'
      readonly origin?: string
      readonly markAsGroupRecord?: boolean
    },
  ) => {
    const sid = SessionId(id)
    const session = createTestSession(sid, undefined, {
      version: SESSION_FORMAT_VERSION,
      id: sid,
      cwd: sandboxDir,
      createdAt: Date.now(),
      isSeeded: false,
      agentPreset: 'apsis-task',
      ...(opts?.origin ? { origin: opts.origin as never } : {}),
    })
    if (opts?.markAsGroupRecord) {
      appendPluginRecord(
        session,
        'plugin:apsis-group-chat/session' as never,
        { groupId: 'grp-living-room' } as never,
      )
    }
    if (opts?.memoryMode) {
      appendPluginRecord(
        session,
        'plugin:apsis-memory/session-mode' as never,
        { mode: opts.memoryMode, reason: 'user' } as never,
      )
    }
    session.append(
      'system/message',
      { turn: 1, step: 1, message: createSystemMessage('Immutable parent system prompt.') },
      { surfaceOp: 'append' },
    )
    session.append('turn/start', { turn: 1 })
    session.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'Parent Q1' }], source: { kind: 'user' } }),
      { surfaceOp: 'append' },
    )
    session.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'Parent A1' }],
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4.1-flash-max' },
        }),
        stream: [],
      },
      { surfaceOp: 'append' },
    )
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    sessions.set(String(sid), session)
    const { agent } = makeAgent(session)
    agents.set(String(sid), agent)
    return { session, agent }
  }

  const runPreStep = async (
    agent: Agent,
    incomingMessages: readonly UserMessage[],
    commitToSession = true,
  ): Promise<PreStepDecision> => {
    const decision = await ctx.waterfall(
      'agent/pre-step' as never,
      { agent, turn: 2, step: 1, messages: incomingMessages, signal: new AbortController().signal } as never,
      async (): Promise<PreStepDecision> => ({
        kind: 'enter',
        messages: [...incomingMessages],
      }),
    )
    if (commitToSession && decision.kind === 'enter') {
      for (const msg of decision.messages) {
        agent.session.append('user/message', msg, { surfaceOp: 'append' })
      }
    }
    return decision
  }

  return { ctx, sessions, agents, createParentSession, runPreStep }
}

describe('Step 5E-6: /btw Zero-KV-Cache-Break Notices, Promotion Recovery & Guards', () => {
  it('preserves exact parent prefix bytes, injects <apsis-btw-branch> once before first genuine human message, and handles readonly vs incognito', async () => {
    const dir = makeTempDir()
    const host = makeBtwTestHost(dir)
    await new Promise(resolve => setTimeout(resolve, 30))

    // 1. Readonly parent (downgraded from write)
    const parent = host.createParentSession('parent-write', { memoryMode: 'write' })
    const parentPrefixMessages = parent.session.deriveMessages()
    const created = await host.ctx.apsisBtw.createBranch('parent-write', 'Quick side question?')
    const childSession = host.sessions.get(created.branch.sessionId)!
    const childAgent = host.agents.get(created.branch.sessionId)!

    // Prefix byte-equality BEFORE first local step (zero system prompt mutation!)
    expect(childSession.deriveMessages()).toEqual(parentPrefixMessages)

    // Non-human steps (tool continuation, retry, regen sentinel, trigger wake) MUST NOT consume the notice!
    const emptyStep = await host.runPreStep(childAgent, [])
    expect(emptyStep.kind === 'enter' && emptyStep.messages).toHaveLength(0)

    const retryMsg = createUserMessage({
      content: [],
      source: { kind: 'retry' } as never,
    })
    const retryStep = await host.runPreStep(childAgent, [retryMsg])
    expect(retryStep.kind === 'enter' && retryStep.messages).toHaveLength(1)
    expect((retryStep.kind === 'enter' ? retryStep.messages[0]?.source : undefined)?.kind).toBe('retry')

    const wakeMsg = createUserMessage({
      content: [{ type: 'text', text: 'wake' }],
      source: { kind: 'apsis:trigger-wake', form: 'notice', summary: 'wake' } as never,
    })
    const wakeStep = await host.runPreStep(childAgent, [wakeMsg])
    expect(wakeStep.kind === 'enter' && wakeStep.messages).toHaveLength(1)

    // Genuine human message triggers one-time <apsis-btw-branch memory_mode="readonly"> right before it!
    const humanQ1 = createUserMessage({
      content: [{ type: 'text', text: 'Quick side question?' }],
      source: { kind: 'user' },
    })
    const step1 = await host.runPreStep(childAgent, [humanQ1])
    expect(step1.kind).toBe('enter')
    if (step1.kind === 'enter') {
      expect(step1.messages).toHaveLength(2)
      expect(step1.messages[0]?.source).toMatchObject({
        kind: BTW_CONTEXT_SOURCE_KIND,
        form: 'notice',
        summary: 'Side question branch (/btw)',
        memoryMode: 'readonly',
      })
      const noticeText = step1.messages[0]!.content[0]!.type === 'text' ? step1.messages[0]!.content[0]!.text : ''
      expect(noticeText).toContain('<apsis-btw-branch memory_mode="readonly">')
      expect(noticeText).toContain('memory_remember')
      expect(step1.messages[1]).toBe(humanQ1)
    }

    // Parent prefix inside child's derived messages remains byte-for-byte identical!
    expect(childSession.deriveMessages().slice(0, parentPrefixMessages.length)).toEqual(
      parentPrefixMessages,
    )

    // Second human message in same branch does NOT duplicate <apsis-btw-branch>
    const humanQ2 = createUserMessage({
      content: [{ type: 'text', text: 'Follow-up in /btw' }],
      source: { kind: 'user' },
    })
    const step2 = await host.runPreStep(childAgent, [humanQ2])
    expect(step2.kind === 'enter' && step2.messages).toHaveLength(1)
    expect(step2.kind === 'enter' && step2.messages[0]).toBe(humanQ2)

    // extractBtwMessagesFromEvents hides apsis:btw-context completely
    const extracted = extractBtwMessagesFromEvents(
      childSession.snapshotEvents(),
      created.branch.inheritedEventCount,
    )
    expect(extracted.items.map(i => i.text)).toEqual(['Quick side question?', 'Follow-up in /btw'])
    expect(extracted.messageCount).toBe(2)

    // 2. Incognito parent preserves incognito lock text
    host.createParentSession('parent-incog', { memoryMode: 'incognito' })
    const incogCreated = await host.ctx.apsisBtw.createBranch('parent-incog', 'Private side Q')
    const incogAgent = host.agents.get(incogCreated.branch.sessionId)!
    const incogStep = await host.runPreStep(incogAgent, [
      createUserMessage({ content: [{ type: 'text', text: 'Private side Q' }], source: { kind: 'user' } }),
    ])
    expect(incogStep.kind).toBe('enter')
    if (incogStep.kind === 'enter') {
      const txt = incogStep.messages[0]!.content[0]!.type === 'text' ? incogStep.messages[0]!.content[0]!.text : ''
      expect(txt).toContain('<apsis-btw-branch memory_mode="incognito">')
      expect(txt).toContain('memory retrieval and `memory_remember` are disabled')
    }

    await host.ctx.fiber.dispose()
  })

  it('injects <apsis-btw-promoted> once after promotion, recovers from cold index/log mismatch, and deduplicates locally on nested /btw forks', async () => {
    const dir = makeTempDir()
    const host = makeBtwTestHost(dir)
    await new Promise(resolve => setTimeout(resolve, 30))

    host.createParentSession('parent-promo', { memoryMode: 'write' })
    const created = await host.ctx.apsisBtw.createBranch('parent-promo', 'Initial side Q')
    const childAgent = host.agents.get(created.branch.sessionId)!
    const childSession = host.sessions.get(created.branch.sessionId)!

    // First turn as unpromoted /btw
    await host.runPreStep(childAgent, [
      createUserMessage({ content: [{ type: 'text', text: 'Initial side Q' }], source: { kind: 'user' } }),
    ])
    childSession.append(
      'assistant/message',
      {
        turn: 2,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'Side A1' }],
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4.1-flash-max' },
        }),
        stream: [],
      },
      { surfaceOp: 'append' },
    )
    childSession.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // Promote branch -> next human message receives <apsis-btw-promoted> once
    await host.ctx.apsisBtw.promoteBranch(created.branch.sessionId)
    const afterPromote1 = await host.runPreStep(childAgent, [
      createUserMessage({ content: [{ type: 'text', text: 'Now continue independently' }], source: { kind: 'user' } }),
    ])
    expect(afterPromote1.kind).toBe('enter')
    if (afterPromote1.kind === 'enter') {
      expect(afterPromote1.messages).toHaveLength(2)
      expect(afterPromote1.messages[0]?.source).toMatchObject({
        kind: BTW_PROMOTED_SOURCE_KIND,
        form: 'notice',
        summary: 'Promoted to standalone session',
        memoryMode: 'readonly',
      })
      const txt = afterPromote1.messages[0]!.content[0]!.type === 'text' ? afterPromote1.messages[0]!.content[0]!.text : ''
      expect(txt).toContain('<apsis-btw-promoted memory_mode="readonly">')
    }

    // Subsequent message after promotion does NOT repeat promoted notice
    childSession.append(
      'assistant/message',
      {
        turn: 3,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'Standalone A2' }],
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4.1-flash-max' },
        }),
        stream: [],
      },
      { surfaceOp: 'append' },
    )
    childSession.append('turn/end', { turn: 3, reason: { kind: 'completed' } })

    const afterPromote2 = await host.runPreStep(childAgent, [
      createUserMessage({ content: [{ type: 'text', text: 'Turn 4' }], source: { kind: 'user' } }),
    ])
    expect(afterPromote2.kind === 'enter' && afterPromote2.messages).toHaveLength(1)

    // Nested /btw (grandchild forked from the already-promoted child):
    // Inherited parent `apsis:btw-context` & `apsis:btw-promoted` BEFORE `localStartSeq`
    // MUST NOT block the grandchild from receiving its own fresh `<apsis-btw-branch>`!
    const grandchild = await host.ctx.apsisBtw.createBranch(
      created.branch.sessionId,
      'Grandchild side question',
    )
    const grandAgent = host.agents.get(grandchild.branch.sessionId)!
    const grandStep = await host.runPreStep(grandAgent, [
      createUserMessage({ content: [{ type: 'text', text: 'Grandchild side question' }], source: { kind: 'user' } }),
    ])
    expect(grandStep.kind).toBe('enter')
    if (grandStep.kind === 'enter') {
      expect(grandStep.messages).toHaveLength(2)
      expect(grandStep.messages[0]?.source?.kind).toBe(BTW_CONTEXT_SOURCE_KIND)
    }

    // Cold-resume promotion reconciliation: index says promoted=true, log lacks plugin:apsis-btw/promoted
    const coldCreated = await host.ctx.apsisBtw.createBranch('parent-promo', 'Cold promoted Q')
    const coldSession = host.sessions.get(coldCreated.branch.sessionId)!
    const coldAgent = host.agents.get(coldCreated.branch.sessionId)!
    // Simulate index-only promotion (bypassing session append)
    const impl = host.ctx.apsisBtw as unknown as {
      store: { update(id: string, patch: { promoted: boolean; promotedAt: number }, save?: boolean): void }
    }
    impl.store.update(coldCreated.branch.sessionId, { promoted: true, promotedAt: Date.now() }, true)

    const coldStep = await host.runPreStep(coldAgent, [
      createUserMessage({ content: [{ type: 'text', text: 'Hello after cold promote' }], source: { kind: 'user' } }),
    ])
    expect(coldStep.kind).toBe('enter')
    if (coldStep.kind === 'enter') {
      expect(coldStep.messages).toHaveLength(2)
      expect(coldStep.messages[0]?.source?.kind).toBe(BTW_PROMOTED_SOURCE_KIND)
    }
    const backfilledPromo = coldSession
      .snapshotEvents()
      .some((ev: SessionEvent) => pluginRecordOf(ev)?.type === BTW_PROMOTED_RECORD_TYPE)
    expect(backfilledPromo).toBe(true)

    await host.ctx.fiber.dispose()
  })

  it('rejects subagent, native side, and shared group-chat sessions as /btw parents and builds exact notice payloads', async () => {
    const dir = makeTempDir()
    const host = makeBtwTestHost(dir)
    await new Promise(resolve => setTimeout(resolve, 30))

    host.createParentSession('subagent-parent', { origin: 'subagent' })
    host.createParentSession('side-parent', { origin: 'side' })
    host.createParentSession('group-record', { markAsGroupRecord: true })

    await expect(host.ctx.apsisBtw.createBranch('subagent-parent', 'Side Q?')).rejects.toThrow(
      BtwError,
    )
    await expect(host.ctx.apsisBtw.createBranch('side-parent', 'Side Q?')).rejects.toMatchObject({
      statusCode: 400,
      code: 'APSIS_BTW_INVALID_PARENT',
    })
    await expect(host.ctx.apsisBtw.createBranch('group-record', 'Side Q?')).rejects.toMatchObject({
      statusCode: 400,
      code: 'APSIS_BTW_INVALID_PARENT',
    })

    // Sanity check direct builders + meta constant
    expect(BTW_META_RECORD_TYPE).toBe('plugin:apsis-btw/meta')
    const ctxMsg = buildBtwContextNoticeMessage({ parentSessionId: 'p1', memoryMode: 'readonly' })
    expect(ctxMsg.source).toMatchObject({ kind: BTW_CONTEXT_SOURCE_KIND, form: 'notice' })
    const promoMsg = buildBtwPromotedNoticeMessage({ parentSessionId: 'p1', memoryMode: 'incognito' })
    expect(promoMsg.source).toMatchObject({ kind: BTW_PROMOTED_SOURCE_KIND, form: 'notice' })

    await host.ctx.fiber.dispose()
  })
})
