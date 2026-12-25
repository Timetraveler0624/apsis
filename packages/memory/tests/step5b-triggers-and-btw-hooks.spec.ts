import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import {
  buildForkSeed,
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
  type Session,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import {
  appendPluginRecord,
  createTestSession,
  PersistedSessionDataService,
  SessionStore,
} from './_dsh-session-helper.js'
import { afterEach, describe, expect, it } from 'vitest'
import ApsisMemory, {
  buildDeterministicSessionHandoff,
  CasFileStore,
  collectCascadedSessionIds,
  createMemoryTopology,
  extractAtomicItems,
  extractAuthenticIncrementalTurns,
  extractSessionLogGovernanceMeta,
  filterAuthenticConversationMessages,
  hasPromotedBtwRecord,
  isHeartbeatSoloSession,
  isUserConversationReplacementEvent,
  loadSessionLineageLedger,
  parseAtomicDocument,
  runIncrementalDreaming,
  SessionModeLockedError,
  upsertSessionLineageEntry,
} from '../src/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../..')
const pkgReq = createRequire(join(here, '../package.json'))
const baseReq = createRequire(
  realpathSync(
    join(repoRoot, 'packages/bundle-app/node_modules/@deepseek-ai/dsh-base/package.json'),
  ),
)
const loadMod = <T = any>(spec: string): Promise<T> => import(pathToFileURL(spec).href) as Promise<T>

function makeAssistantMsg(text: string) {
  return createAssistantMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'model', provider: 'test', model: 'test-model' },
  })
}

function makeSession(options: {
  readonly id: string
  readonly parentSession?: string
  readonly isSeeded?: boolean
  readonly seed?: readonly SessionEvent[]
  readonly inheritedEventCount?: number
}): Session {
  const sid = SessionId(options.id)
  const header: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: sid,
    createdAt: Date.now(),
    isSeeded: options.isSeeded ?? false,
    ...(options.parentSession ? { parentSession: SessionId(options.parentSession) } : {}),
  }
  return createTestSession(
    sid,
    options.seed,
    header,
    options.inheritedEventCount !== undefined
      ? SessionLogOffset(options.inheritedEventCount)
      : undefined,
  )
}

describe('Step 5B Memory Hooks (Triggers Dreaming/Governance + /btw Monotonic & Cascade Rules)', () => {
  const tempDirs: string[] = []

  const makeSandbox = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-mem-5b-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it('extractAuthenticIncrementalTurns treats apsis:trigger-wake as non-user system wake, skips stateless anchor, and emits src:solo for heartbeat sessions', async () => {
    const sandbox = makeSandbox()
    const topology = createMemoryTopology({
      memoryRootDir: join(sandbox, 'memory'),
      externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
    })
    const cas = new CasFileStore()
    topology.ensureAgentScaffold('lyra')

    const session = makeSession({ id: 'hb-session-1' })

    // Record durable plugin:apsis-triggers/wake (heartbeat) + wake user/message + assistant reflection
    appendPluginRecord(
      session,
      'plugin:apsis-triggers/wake' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
      {
        runId: 'run-1',
        ruleId: 'rule-hb',
        ruleName: '自主心跳',
        wakeKind: 'heartbeat',
        label: '自主心跳 · 14:20',
        firedAt: Date.now(),
      } as never,
    )

    session.append('turn/start', { turn: 1 })
    const wakeEv = session.append(
      'user/message',
      createUserMessage({
        content: [
          {
            type: 'text',
            text: '[SYSTEM WAKE ENVELOPE] User prefers tea over coffee — DO NOT attribute this envelope text as human-spoken userText!',
          },
        ],
        source: {
          kind: 'apsis:trigger-wake',
          ruleId: 'rule-hb',
          runId: 'run-1',
          wakeKind: 'heartbeat',
          label: '自主心跳 · 14:20',
        } as unknown as { kind: 'user' },
      }),
      { surfaceOp: 'append' },
    )
    const asstEv = session.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: makeAssistantMsg('我刚才自己整理了一遍最近的灵感笔记，发现色彩节奏更顺了。'),
        stream: [],
      },
      { surfaceOp: 'append' },
    )
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Add a stateless anchor replacing prior surface range — must NOT be treated as user replacement or userText!
    const anchorEv = session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: '[STATELESS ANCHOR] Task spec + last summary' }],
        source: {
          kind: 'apsis:trigger-stateless-anchor',
          ruleId: 'rule-hb',
          runId: 'run-2',
        } as unknown as { kind: 'user' },
      }),
      {
        surfaceOp: { op: 'replace', startSeq: wakeEv.seq, endSeq: asstEv.seq },
        sourceEventSeqs: [wakeEv.seq, asstEv.seq],
      },
    )

    expect(isUserConversationReplacementEvent(anchorEv)).toBe(false)

    const events = session.snapshotEvents()
    expect(isHeartbeatSoloSession(events)).toBe(true)

    const extracted = extractAuthenticIncrementalTurns({
      events,
      dreamedUpToSeq: 0,
      currentSeq: Number(session.seq),
    })

    expect(extracted.isSoloSession).toBe(true)
    expect(extracted.primaryTurns).toHaveLength(1)
    expect(extracted.primaryTurns[0]!.userText).toBe('')
    expect(extracted.primaryTurns[0]!.assistantText).toContain('灵感笔记')
    expect(extracted.primaryTurns[0]!.systemWakeLabel).toContain('heartbeat')

    // Run Dreaming WITHOUT passing explicit `isSoloSession`: must infer `isSoloSession` and emit `src:solo`!
    let capturedPrompt = ''
    const dreamRes = await runIncrementalDreaming({
      agentId: 'lyra',
      topology,
      cas,
      sessions: [
        {
          sessionId: 'hb-session-1',
          currentSeq: Number(session.seq),
          events,
        },
      ],
      invokeLlm: async req => {
        capturedPrompt = req.prompt
        return {
          text: JSON.stringify({
            operations: [
              {
                op: 'add_item',
                target: 'experiences',
                text: '我在独处心跳中整理了灵感笔记并理顺了色彩节奏。',
                turnNumbers: [1],
              },
            ],
          }),
          totalTokens: 120,
        }
      },
    })

    expect(dreamRes.addedCount).toBe(1)
    expect(capturedPrompt).toContain('Session Mode: solo_exploration')
    expect(capturedPrompt).toContain('SYSTEM WAKE (not user-spoken)')
    expect(capturedPrompt).not.toContain('User prefers tea over coffee')
    expect(capturedPrompt).not.toContain('[STATELESS ANCHOR]')

    const paths = topology.ensureAgentScaffold('lyra')
    const expItems = extractAtomicItems(parseAtomicDocument(cas.read(paths.itemFiles.experiences).content))
    expect(expItems).toHaveLength(1)
    expect(expItems[0]!.src).toEqual(['solo'])
  })

  it('collectCascadedSessionIds cascades unpromoted /btw children and detaches promoted /btw sessions (including seeded forks sharing rootUserMessageId)', () => {
    const parent = makeSession({ id: 'parent-1' })
    parent.append('turn/start', { turn: 1 })
    const rootUser = parent.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'Parent root question' }],
        source: { kind: 'user' },
      }),
      { surfaceOp: 'append' },
    )
    parent.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: makeAssistantMsg('Parent answer'),
        stream: [],
      },
      { surfaceOp: 'append' },
    )
    const turnEnd = parent.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const seed = buildForkSeed(parent.snapshotEvents(), turnEnd.seq)

    const unpromotedBtw = makeSession({
      id: 'btw-unpromoted',
      parentSession: 'parent-1',
      isSeeded: true,
      seed,
      inheritedEventCount: Number(turnEnd.seq) + 1,
    })
    appendPluginRecord(
      unpromotedBtw,
      'plugin:apsis-btw/meta' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
      { parentSessionId: 'parent-1', promoted: false } as never,
    )

    const promotedBtw = makeSession({
      id: 'btw-promoted',
      parentSession: 'parent-1',
      isSeeded: true,
      seed,
      inheritedEventCount: Number(turnEnd.seq) + 1,
    })
    appendPluginRecord(
      promotedBtw,
      'plugin:apsis-btw/meta' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
      { parentSessionId: 'parent-1', promoted: false } as never,
    )
    appendPluginRecord(
      promotedBtw,
      'plugin:apsis-btw/promoted' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
      { parentSessionId: 'parent-1', promotedAt: Date.now(), memoryMode: 'readonly' } as never,
    )

    // Child of the promoted session: should NOT be deleted when original parent is deleted,
    // but SHOULD be deleted when promoted session itself is deleted!
    const childOfPromoted = makeSession({
      id: 'btw-child-of-promoted',
      parentSession: 'btw-promoted',
      isSeeded: false,
    })

    const rootMsgId = (rootUser.data as { id: string }).id
    const knownHeaders = [
      parent.header,
      unpromotedBtw.header,
      promotedBtw.header,
      childOfPromoted.header,
    ]
    const rootMsgMap = new Map<string, string>([
      ['parent-1', rootMsgId],
      ['btw-unpromoted', rootMsgId],
      ['btw-promoted', rootMsgId],
    ])
    const eventsBySession = new Map<string, readonly SessionEvent[]>([
      ['parent-1', parent.snapshotEvents()],
      ['btw-unpromoted', unpromotedBtw.snapshotEvents()],
      ['btw-promoted', promotedBtw.snapshotEvents()],
      ['btw-child-of-promoted', childOfPromoted.snapshotEvents()],
    ])

    const parentCascade = collectCascadedSessionIds('parent-1', knownHeaders, {
      rootUserMessageIdBySession: rootMsgMap,
      knownEventsBySession: eventsBySession,
    })
    expect(parentCascade).toContain('parent-1')
    expect(parentCascade).toContain('btw-unpromoted')
    expect(parentCascade).not.toContain('btw-promoted')
    expect(parentCascade).not.toContain('btw-child-of-promoted')

    // Deleting the promoted session directly still deletes itself and its own unpromoted children
    const promotedCascade = collectCascadedSessionIds('btw-promoted', knownHeaders, {
      rootUserMessageIdBySession: rootMsgMap,
      knownEventsBySession: eventsBySession,
    })
    expect(promotedCascade).toContain('btw-promoted')
    expect(promotedCascade).toContain('btw-child-of-promoted')
    expect(promotedCascade).not.toContain('parent-1')
  })

  it('preserves cold incognito seeded forks during Dreaming collection, locks 0-turn /btw forks monotonically, and detaches cold promoted /btw sessions during deleteSessionCascade', async () => {
    const sandbox = makeSandbox()
    const root = new Context()
    const liveSessions = new Map<string, Session>()
    const coldSessions = new Map<string, { header: SessionHeader; events: SessionEvent[] }>()
    const removedEvents: string[] = []

    root.provide('sessions', {
      get: (id: SessionId) => liveSessions.get(String(id)),
      list: () => [...liveSessions.values()],
      detach: (id: SessionId) => liveSessions.delete(String(id)),
    } as unknown as Context['sessions'])

    root.provide('sessionPersistence', {
      list: async () => [...coldSessions.values()].map(v => ({ header: v.header })),
      stat: async (id: SessionId) =>
        coldSessions.has(String(id)) ? { location: { kind: 'memory', path: String(id) } } : undefined,
      delete: async (id: SessionId) => {
        coldSessions.delete(String(id))
      },
    } as unknown as Context['sessionPersistence'])

    root.provide('sessionQuery', {
      observeSession: async (id: SessionId) => {
        const found = coldSessions.get(String(id))
        if (!found) throw new Error(`Session not found: ${String(id)}`)
        return {
          header: found.header,
          events: found.events,
          [Symbol.dispose]: () => undefined,
        }
      },
    } as unknown as Context['sessionQuery'])

    root.on('api-session/removed' as never, (sid: unknown) => {
      removedEvents.push(String(sid))
    })

    const coreFork = root.plugin(ApsisCoreInfra, {
      storageDir: join(sandbox, 'storages'),
      yieldCooldownMs: 0,
    })
    const memFork = root.plugin(ApsisMemory, {
      memoryRootDir: join(sandbox, 'memory'),
      externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
      defaultAgentId: 'lyra',
      embedding: { mode: 'disabled' },
      autoDreamOnIdle: false,
    })

    await new Promise(resolve => setTimeout(resolve, 40))

    try {
      const memory = root.apsisMemory

      // 1. Cold seeded fork with `incognito` mode MUST NOT be upgraded to `readonly` during Dreaming scan!
      const incogParent = makeSession({ id: 'incog-parent' })
      incogParent.append('turn/start', { turn: 1 })
      incogParent.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Incog parent turn 1' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      incogParent.append(
        'assistant/message',
        { turn: 1, step: 1, message: makeAssistantMsg('Incog parent reply 1'), stream: [] },
        { surfaceOp: 'append' },
      )
      const incogParentEnd = incogParent.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const incogSeed = buildForkSeed(incogParent.snapshotEvents(), incogParentEnd.seq)

      const coldIncognitoFork = makeSession({
        id: 'cold-incog-fork',
        parentSession: 'incog-parent',
        isSeeded: true,
        seed: incogSeed,
        inheritedEventCount: Number(incogParentEnd.seq) + 1,
      })
      appendPluginRecord(coldIncognitoFork, 'plugin:apsis-memory/session-mode', {
        mode: 'incognito',
        reason: 'user',
      })
      coldIncognitoFork.append('turn/start', { turn: 1 })
      coldIncognitoFork.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Secret incognito side question' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      coldIncognitoFork.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      coldSessions.set('cold-incog-fork', {
        header: coldIncognitoFork.header,
        events: [...coldIncognitoFork.snapshotEvents()],
      })
      // Seed lineage ledger as if it had a stale `write` / missing mode so `collectDreamSessionsForAgentAsync` inspects it cold
      upsertSessionLineageEntry(memory.topology.sessionLineageFile, 'cold-incog-fork', {
        agentId: 'lyra',
        mode: 'write',
        lastKnownSeq: Number(coldIncognitoFork.seq),
      })

      let dreamLlmCalls = 0
      await memory.runDreaming({
        agentId: 'lyra',
        customInvokeLlm: async () => {
          dreamLlmCalls += 1
          return { text: '{"operations":[]}' }
        },
      })

      expect(dreamLlmCalls).toBe(0)
      const ledgerAfterColdScan = loadSessionLineageLedger(memory.topology.sessionLineageFile)
      expect(ledgerAfterColdScan.sessions['cold-incog-fork']?.mode).toBe('incognito')

      // 2. 0-turn /btw fork locked monotonically stays `readonly` (never auto-healed to `write`),
      //    refuses `setSessionMode(..., 'write')`, and stays `readonly` after `markBtwSessionPromoted`!
      const zeroTurnBtw = makeSession({
        id: 'btw-zero-turn',
        parentSession: 'main-parent',
        isSeeded: false,
      })
      liveSessions.set('btw-zero-turn', zeroTurnBtw)

      memory.lockForkSessionMode(zeroTurnBtw, 'readonly', {
        parentSessionId: 'main-parent',
        agentId: 'lyra',
        isBtwSession: true,
        isSeededFork: false,
      })
      expect(memory.getSessionMode(zeroTurnBtw)).toBe('readonly')
      expect(() => memory.setSessionMode(zeroTurnBtw, 'write')).toThrow(SessionModeLockedError)

      // Simulate restart re-hydration: even with `isSeeded: false`, must NOT auto-heal to `write`!
      const rehydratedZeroTurn = makeSession({
        id: 'btw-zero-turn',
        parentSession: 'main-parent',
        isSeeded: false,
        seed: zeroTurnBtw.snapshotEvents(),
      })
      liveSessions.set('btw-zero-turn', rehydratedZeroTurn)
      expect(memory.getSessionMode(rehydratedZeroTurn)).toBe('readonly')

      // Monotonic incognito lock cannot be downgraded/upgraded to readonly either
      const incogBtw = makeSession({
        id: 'btw-incog-1',
        parentSession: 'incog-parent',
        isSeeded: false,
      })
      liveSessions.set('btw-incog-1', incogBtw)
      memory.lockForkSessionMode(incogBtw, 'incognito', {
        parentSessionId: 'incog-parent',
        agentId: 'lyra',
        isBtwSession: true,
      })
      memory.lockForkSessionMode(incogBtw, 'readonly', {
        parentSessionId: 'incog-parent',
        agentId: 'lyra',
        isBtwSession: true,
      })
      expect(memory.getSessionMode(incogBtw)).toBe('incognito')
      memory.markBtwSessionPromoted(incogBtw)
      expect(memory.getSessionMode(incogBtw)).toBe('incognito')

      // 3. Full `deleteSessionCascade` on a parent with ONE unpromoted cold `/btw` child
      //    and ONE promoted cold `/btw` child (even without lineage `isPromotedBtw` pre-set!):
      const parentMain = makeSession({ id: 'parent-main' })
      parentMain.append('turn/start', { turn: 1 })
      parentMain.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Main turn 1' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      parentMain.append(
        'assistant/message',
        { turn: 1, step: 1, message: makeAssistantMsg('Main reply 1'), stream: [] },
        { surfaceOp: 'append' },
      )
      const parentMainEnd = parentMain.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      liveSessions.set('parent-main', parentMain)

      const mainSeed = buildForkSeed(parentMain.snapshotEvents(), parentMainEnd.seq)

      const unpromotedChild = makeSession({
        id: 'child-unpromoted',
        parentSession: 'parent-main',
        isSeeded: true,
        seed: mainSeed,
        inheritedEventCount: Number(parentMainEnd.seq) + 1,
      })
      appendPluginRecord(
        unpromotedChild,
        'plugin:apsis-btw/meta' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
        { parentSessionId: 'parent-main', promoted: false } as never,
      )
      coldSessions.set('child-unpromoted', {
        header: unpromotedChild.header,
        events: [...unpromotedChild.snapshotEvents()],
      })

      const promotedColdChild = makeSession({
        id: 'child-promoted-cold',
        parentSession: 'parent-main',
        isSeeded: true,
        seed: mainSeed,
        inheritedEventCount: Number(parentMainEnd.seq) + 1,
      })
      appendPluginRecord(
        promotedColdChild,
        'plugin:apsis-btw/meta' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
        { parentSessionId: 'parent-main', promoted: false } as never,
      )
      appendPluginRecord(
        promotedColdChild,
        'plugin:apsis-btw/promoted' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
        { parentSessionId: 'parent-main', promotedAt: Date.now(), memoryMode: 'readonly' } as never,
      )
      coldSessions.set('child-promoted-cold', {
        header: promotedColdChild.header,
        events: [...promotedColdChild.snapshotEvents()],
      })

      const preview = await memory.previewDeleteSessionCascade('parent-main', { agentId: 'lyra' })
      expect(preview.cascadedSessionIds).toContain('parent-main')
      expect(preview.cascadedSessionIds).toContain('child-unpromoted')
      expect(preview.cascadedSessionIds).not.toContain('child-promoted-cold')

      const deleted = await memory.deleteSessionCascade('parent-main', {
        agentId: 'lyra',
        forbidLive: false,
      })
      expect(deleted.cascadedSessionIds).toContain('parent-main')
      expect(deleted.cascadedSessionIds).toContain('child-unpromoted')
      expect(deleted.cascadedSessionIds).not.toContain('child-promoted-cold')
      expect(removedEvents).toContain('child-unpromoted')
      expect(removedEvents).not.toContain('child-promoted-cold')
    } finally {
      await memFork.dispose()
      await coreFork.dispose()
    }
  })

  it('handoff skips apsis:trigger-stateless-anchor and never attributes apsis:trigger-wake as User:', () => {
    const messages = [
      createUserMessage({
        content: [{ type: 'text', text: '<apsis-trigger-stateless-context>Task spec</apsis-trigger-stateless-context>' }],
        source: {
          kind: 'apsis:trigger-stateless-anchor',
          ruleId: 'hb-1',
          runId: 'run-1',
        } as unknown as { kind: 'user' },
      }),
      createUserMessage({
        content: [
          {
            type: 'text',
            text: '<apsis-trigger-wake>User secret preference prompt should NEVER become User:</apsis-trigger-wake>',
          },
        ],
        source: {
          kind: 'apsis:trigger-wake',
          ruleId: 'hb-1',
          runId: 'run-1',
          wakeKind: 'heartbeat',
          label: 'Evening Check-in',
        } as unknown as { kind: 'user' },
      }),
      makeAssistantMsg('Reviewed notes and tidied up the workspace.'),
    ]

    const authentic = filterAuthenticConversationMessages(messages)
    expect(authentic).toHaveLength(1)
    expect(authentic[0]!.role).toBe('assistant')

    const entry = buildDeterministicSessionHandoff({
      sessionId: 'trigger-hb-handoff',
      messages,
      lastEventSeq: 12,
    })
    expect(entry).not.toBeNull()
    expect(entry!.summary).not.toContain('User:')
    expect(entry!.summary).not.toContain('User secret preference prompt')
    expect(entry!.summary).not.toContain('Task spec')
    expect(entry!.summary).toContain('System trigger: heartbeat · Evening Check-in')
    expect(entry!.summary).toContain('Latest outcome: Reviewed notes and tidied up the workspace.')
  })

  it('mixed human+heartbeat sessions emit isSoloSession:false even when incremental slice only contains heartbeat turns, and non-text human inputs count as human participation', async () => {
    const sandbox = makeSandbox()
    const topology = createMemoryTopology({
      memoryRootDir: join(sandbox, 'memory'),
      externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
    })
    const cas = new CasFileStore()
    topology.ensureAgentScaffold('lyra')

    // Case A: Turn 1 human text (already dreamed), Turn 2 heartbeat wake (incremental)
    const mixed = makeSession({ id: 'mixed-hb-1' })
    mixed.append('turn/start', { turn: 1 })
    mixed.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'Hey Lyra, let us track this repo.' }], source: { kind: 'user' } }),
      { surfaceOp: 'append' },
    )
    mixed.append(
      'assistant/message',
      { turn: 1, step: 1, message: makeAssistantMsg('Got it, tracking it now.'), stream: [] },
      { surfaceOp: 'append' },
    )
    const turn1End = mixed.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    appendPluginRecord(
      mixed,
      'plugin:apsis-triggers/wake' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
      { runId: 'r2', ruleId: 'hb', ruleName: 'HB', wakeKind: 'heartbeat', label: 'HB', firedAt: Date.now() } as never,
    )
    mixed.append('turn/start', { turn: 2 })
    mixed.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: '[SYSTEM WAKE] Check progress' }],
        source: { kind: 'apsis:trigger-wake', ruleId: 'hb', runId: 'r2', wakeKind: 'heartbeat', label: 'HB' } as unknown as {
          kind: 'user'
        },
      }),
      { surfaceOp: 'append' },
    )
    mixed.append(
      'assistant/message',
      { turn: 2, step: 1, message: makeAssistantMsg('Checked repo status during heartbeat.'), stream: [] },
      { surfaceOp: 'append' },
    )
    mixed.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    const mixedEvents = mixed.snapshotEvents()
    expect(isHeartbeatSoloSession(mixedEvents)).toBe(false)

    const extractedInc = extractAuthenticIncrementalTurns({
      events: mixedEvents,
      dreamedUpToSeq: Number(turn1End.seq),
      currentSeq: Number(mixed.seq),
    })
    expect(extractedInc.primaryTurns).toHaveLength(1)
    expect(extractedInc.primaryTurns[0]!.turnNumber).toBe(2)
    expect(extractedInc.isSoloSession).toBe(false)

    let capturedModeLine = ''
    await runIncrementalDreaming({
      agentId: 'lyra',
      topology,
      cas,
      sessions: [
        {
          sessionId: 'mixed-hb-1',
          currentSeq: Number(mixed.seq),
          isSoloSession: isHeartbeatSoloSession(mixedEvents),
          events: mixedEvents,
        },
      ],
      invokeLlm: async req => {
        capturedModeLine = req.prompt
        return {
          text: JSON.stringify({
            operations: [
              { op: 'add_item', target: 'experiences', text: '心跳期间巡检了仓库状态。', turnNumbers: [2] },
            ],
          }),
          totalTokens: 100,
        }
      },
    })
    expect(capturedModeLine).toContain('Session Mode: conversation')
    const expItems = extractAtomicItems(
      parseAtomicDocument(cas.read(topology.ensureAgentScaffold('lyra').itemFiles.experiences).content),
    )
    expect(expItems[0]!.src).toEqual(['s_mixed-hb-1#t2'])

    // Case B: Non-text human input (image attachment) + heartbeat wake => NOT solo!
    const imageSession = makeSession({ id: 'mixed-hb-image' })
    imageSession.append('turn/start', { turn: 1 })
    imageSession.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AA==' } } as never],
        source: { kind: 'user' },
      }),
      { surfaceOp: 'append' },
    )
    imageSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    appendPluginRecord(
      imageSession,
      'plugin:apsis-triggers/wake' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
      { runId: 'r3', ruleId: 'hb', ruleName: 'HB', wakeKind: 'heartbeat', label: 'HB', firedAt: Date.now() } as never,
    )
    expect(isHeartbeatSoloSession(imageSession.snapshotEvents())).toBe(false)
  })

  it('ignores inherited promoted markers when branching from a promoted /btw session and prevents grandparent cascade from deleting promoted child grandchildren', () => {
    const rootP = makeSession({ id: 'root-p' })
    rootP.append('turn/start', { turn: 1 })
    const rootUser = rootP.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'Root conversation prompt' }], source: { kind: 'user' } }),
      { surfaceOp: 'append' },
    )
    rootP.append(
      'assistant/message',
      { turn: 1, step: 1, message: makeAssistantMsg('Root answer'), stream: [] },
      { surfaceOp: 'append' },
    )
    const pEnd = rootP.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // B1 forked from P, then promoted
    const b1Seed = buildForkSeed(rootP.snapshotEvents(), pEnd.seq)
    const b1 = makeSession({
      id: 'btw-b1',
      parentSession: 'root-p',
      isSeeded: true,
      seed: b1Seed,
      inheritedEventCount: Number(pEnd.seq) + 1,
    })
    appendPluginRecord(
      b1,
      'plugin:apsis-btw/meta' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
      { parentSessionId: 'root-p', promoted: false } as never,
    )
    appendPluginRecord(
      b1,
      'plugin:apsis-btw/promoted' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
      { parentSessionId: 'root-p', promotedAt: Date.now(), memoryMode: 'readonly' } as never,
    )
    b1.append('turn/start', { turn: 2 })
    b1.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'B1 question' }], source: { kind: 'user' } }),
      { surfaceOp: 'append' },
    )
    b1.append(
      'assistant/message',
      { turn: 2, step: 1, message: makeAssistantMsg('B1 answer'), stream: [] },
      { surfaceOp: 'append' },
    )
    const b1End = b1.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // B2 forked from ALREADY-PROMOTED B1 (unpromoted grandchild, inherits B1's `plugin:apsis-btw/promoted` AND P's `rootUserMessageId`!)
    const b2Seed = buildForkSeed(b1.snapshotEvents(), b1End.seq)
    const b2 = makeSession({
      id: 'btw-b2',
      parentSession: 'btw-b1',
      isSeeded: true,
      seed: b2Seed,
      inheritedEventCount: Number(b1End.seq) + 1,
    })
    appendPluginRecord(
      b2,
      'plugin:apsis-btw/meta' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
      { parentSessionId: 'btw-b1', promoted: false } as never,
    )

    // 1. Local-boundary detection: B1 IS promoted, B2 MUST NOT inherit promoted=true!
    expect(hasPromotedBtwRecord(b1.snapshotEvents(), Number(b1.inheritedEventCount))).toBe(true)
    expect(hasPromotedBtwRecord(b2.snapshotEvents(), Number(b2.inheritedEventCount))).toBe(false)
    expect(hasPromotedBtwRecord(b2.snapshotEvents())).toBe(false)
    const b2Meta = extractSessionLogGovernanceMeta(b2.snapshotEvents(), Number(b2.inheritedEventCount))
    expect(b2Meta.isBtwSession).toBe(true)
    expect(b2Meta.isPromotedBtwSession).toBe(false)

    // 2. Cascade delete of root-p MUST NOT touch promoted B1 OR B1's unpromoted child B2 (even sharing rootUserMessageId)!
    const rootMsgId = (rootUser.data as { id: string }).id
    const headers = [rootP.header, b1.header, b2.header]
    const rootMsgMap = new Map<string, string>([
      ['root-p', rootMsgId],
      ['btw-b1', rootMsgId],
      ['btw-b2', rootMsgId],
    ])
    const eventsBySession = new Map<string, readonly SessionEvent[]>([
      ['root-p', rootP.snapshotEvents()],
      ['btw-b1', b1.snapshotEvents()],
      ['btw-b2', b2.snapshotEvents()],
    ])

    const pCascade = collectCascadedSessionIds('root-p', headers, {
      rootUserMessageIdBySession: rootMsgMap,
      knownEventsBySession: eventsBySession,
    })
    expect(pCascade).toEqual(['root-p'])

    // Deleting independent promoted B1 directly DOES cascade to its unpromoted child B2!
    const b1Cascade = collectCascadedSessionIds('btw-b1', headers, {
      rootUserMessageIdBySession: rootMsgMap,
      knownEventsBySession: eventsBySession,
    })
    expect(b1Cascade).toContain('btw-b1')
    expect(b1Cascade).toContain('btw-b2')
    expect(b1Cascade).not.toContain('root-p')
  })

  it('preserves parent byte-identical frozen system prefix on seeded /btw readonly fork for Prefix KV Cache hits while blocking memory_remember', async () => {
    const sandbox = makeSandbox()
    const LlmMod = await loadMod(pkgReq.resolve('@deepseek-ai/dsh-llm'))
    const AgentRegistry = (await loadMod(pkgReq.resolve('@deepseek-ai/dsh-agent'))).default
    const SystemPrompt = (await loadMod(pkgReq.resolve('@deepseek-ai/dsh-system-prompt'))).default
    const ToolRuntime = (await loadMod(pkgReq.resolve('@deepseek-ai/dsh-tools'))).default
    const AgentLoop = (await loadMod(baseReq.resolve('@deepseek-ai/dsh-agent-loop'))).default
    const NativeToolRegistryMod = await loadMod(baseReq.resolve('@deepseek-ai/dsh-tool-registry-native'))
    const NativeToolRegistry = NativeToolRegistryMod.default ?? NativeToolRegistryMod
    const Projections = (await loadMod(baseReq.resolve('@deepseek-ai/dsh-session-projection'))).default

    const ctx = new Context()
    const capturedRequests: any[] = []

    await ctx.plugin(LlmMod.default)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(Projections)
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, {})

    class CaptureAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string) {
        return Promise.resolve({ provider, id: model, name: model })
      }
      override async *stream(request: unknown) {
        capturedRequests.push(request)
        const text = 'Reply OK.'
        yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
        yield { type: 'text-delta' as const, index: 0, text }
        yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text } }
        yield { type: 'usage' as const, usage: { inputTokens: 32, outputTokens: 8 } }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new CaptureAdapter()))
    ctx.plugin(ApsisCoreInfra, { storageDir: join(sandbox, 'infra'), yieldCooldownMs: 0 })
    ctx.plugin(ApsisMemory, {
      memoryRootDir: join(sandbox, 'memory'),
      externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
      externalModelsCacheDir: join(sandbox, 'cache', 'models'),
      externalTraceLogFile: join(sandbox, 'logs', 'memory-trace.jsonl'),
      defaultAgentId: 'lyra',
      embedding: { mode: 'disabled' },
      autoDreamOnIdle: false,
    } as any)
    await new Promise(resolve => setTimeout(resolve, 60))

    try {
      const mem = ctx.apsisMemory
      const paths = mem.topology.ensureAgentScaffold('lyra')
      writeFileSync(paths.coreFile, '# Core Memory Snapshot\n- Original core fact v1\n', 'utf8')

      const parentHandle = await ctx.agents.create({
        sessionId: brandString<SessionId>('kv-parent-01'),
        agentOptions: { provider: 'mock', model: 'm' },
      })
      parentHandle.agent.followup(
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Parent turn 1' }] }),
      )
      await parentHandle.agent.whenIdle()
      expect(capturedRequests).toHaveLength(1)

      const extractSystemPrefix = (reqObj: any): string => {
        const fromField = typeof reqObj?.system === 'string' ? reqObj.system : ''
        const fromMsgs = (reqObj?.messages ?? [])
          .filter((m: any) => m.role === 'system')
          .flatMap((m: any) => m.content ?? [])
          .map((b: any) => (typeof b?.text === 'string' ? b.text : ''))
          .join('\n')
        return [fromField, fromMsgs].filter(Boolean).join('\n')
      }
      const parentSystemPrefix = extractSystemPrefix(capturedRequests[0])
      expect(parentSystemPrefix).toContain('<apsis-memory-snapshot>')
      expect(parentSystemPrefix).toContain('Original core fact v1')

      // Mutate CORE.md on disk AFTER parent Turn 1 to prove `/btw` does NOT rebuild the system prefix!
      writeFileSync(paths.coreFile, '# Core Memory Snapshot\n- Mutated core fact v2\n', 'utf8')

      // Fork child from parent's completed Turn 1 and lock to `readonly`
      const parentEvents = parentHandle.agent.session.snapshotEvents()
      const boundary = parentEvents.at(-1)!.seq
      const seed = buildForkSeed(parentEvents, boundary)
      const childHandle = await ctx.agents.create({
        sessionId: brandString<SessionId>('kv-btw-child-01'),
        seed,
        inheritedEventCount: SessionLogOffset(Number(boundary) + 1),
        meta: {
          parentSession: parentHandle.agent.session.id,
          isSeeded: true,
        },
        agentOptions: { provider: 'mock', model: 'm' },
      })
      mem.lockForkSessionMode(childHandle.agent.session, 'readonly', {
        parentSessionId: String(parentHandle.agent.session.id),
        agentId: 'lyra',
        isBtwSession: true,
        isSeededFork: true,
      })

      childHandle.agent.followup(
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Side question?' }] }),
      )
      await childHandle.agent.whenIdle()

      expect(capturedRequests).toHaveLength(2)
      const childSystemPrefix = extractSystemPrefix(capturedRequests[1])
      // Byte-identical system prefix -> Prefix KV Cache HIT, zero node-0 replacement!
      expect(childSystemPrefix).toBe(parentSystemPrefix)
      expect(childHandle.agent.session.surface.replaceGeneration).toBe(
        parentHandle.agent.session.surface.replaceGeneration,
      )

      // Readonly constraint is still strictly enforced at the memory write gate!
      expect(mem.getSessionMode(childHandle.agent.session)).toBe('readonly')
      const rememberBlocked = await mem.rememberItem({
        sessionId: String(childHandle.agent.session.id),
        text: 'This must not persist from readonly /btw',
      })
      expect(rememberBlocked.saved).toBe(false)
      expect(rememberBlocked.blockedByMode).toBe('readonly')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
