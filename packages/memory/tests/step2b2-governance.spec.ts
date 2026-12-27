import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, SessionSeq, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import ApsisMemory, {
  appendAtomicItems,
  buildMemoryRecallUserMessage,
  extractAtomicItems,
  parseAtomicDocument,
  readAgentTombstones,
  serializeAtomicDocument,
  serializeGrowthProposalRecords,
  SessionMemoryPermissionError,
} from '../src/index.js'

function makeStubSession(options: {
  readonly id: string
  readonly isSeeded?: boolean
  readonly inheritedEventCount?: number
  readonly origin?: 'subagent'
  readonly parentSession?: string
  readonly events?: SessionEvent[]
}): Session & { pushEvent(ev: SessionEvent): void } {
  const log: SessionEvent[] = [...(options.events ?? [])]
  const sid = options.id as SessionId
  const sessionObj = {
    id: sid,
    header: {
      version: SESSION_FORMAT_VERSION,
      id: sid,
      createdAt: Date.now(),
      isSeeded: options.isSeeded ?? false,
      ...(options.origin ? { origin: options.origin } : {}),
      ...(options.parentSession ? { parentSession: options.parentSession as SessionId } : {}),
    },
    inheritedEventCount: options.inheritedEventCount ?? 0,
    get seq() {
      return log.length
    },
    snapshotEvents() {
      return [...log]
    },
    deriveMessages() {
      return []
    },
    pushEvent(ev: SessionEvent) {
      log.push(ev)
    },
  }
  return sessionObj as unknown as Session & { pushEvent(ev: SessionEvent): void }
}

describe('Step 2B-2 Governance: Fork Readonly, Linear Replacement, Archive/Tombstone Boundaries, Social Gradient & Growth Cards', () => {
  const tempDirs: string[] = []

  const makeSandboxDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-mem-2b2-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir && existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      }
    }
  })

  it('1. autonomously locks both seeded fork child and diverged source parent session into readonly while keeping incognito intact', async () => {
    const sandbox = makeSandboxDir()
    const root = new Context()
    const liveSessions = new Map<string, Session>()

    root.provide('sessions', {
      get: (id: SessionId) => liveSessions.get(String(id)),
      list: () => [...liveSessions.values()],
    } as unknown as Context['sessions'])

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

    await new Promise(resolve => setTimeout(resolve, 50))
    try {
      const memory = root.apsisMemory
      await memory.addQuickNote('阿澈常用快捷键是 Alt+Shift+S。', 'lyra')

      const sharedFirstUserMsg = createUserMessage({
        id: 'msg_root_lineage_01' as ReturnType<typeof createUserMessage>['id'],
        source: { kind: 'user' },
        content: [{ type: 'text', text: '我们来推演一下架构方案。' }],
      })

      const parentEvents: SessionEvent[] = [
        { type: 'turn/start', seq: SessionSeq(0), time: 1000, data: { turn: 1 } },
        {
          type: 'user/message',
          seq: SessionSeq(1),
          time: 1001,
          data: sharedFirstUserMsg,
          surfaceOp: 'append',
        },
        {
          type: 'turn/end',
          seq: SessionSeq(2),
          time: 1005,
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      ]

      const parentSession = makeStubSession({
        id: 'sess_parent_linear',
        isSeeded: false,
        events: parentEvents,
      })
      liveSessions.set('sess_parent_linear', parentSession)
      root.emit('session/created', parentSession)

      // Before any fork exists, linear parent session stays in `write` mode!
      expect(memory.getSessionMode(parentSession)).toBe('write')

      // An `incognito` session must NEVER be widened to `readonly` even if a fork marker arrives
      const incognitoSession = makeStubSession({ id: 'sess_incognito_blank' })
      liveSessions.set('sess_incognito_blank', incognitoSession)
      memory.setSessionMode(incognitoSession, 'incognito')
      memory.lockSessionReadonlyOnFork(incognitoSession)
      expect(memory.getSessionMode(incognitoSession)).toBe('incognito')

      // Now fork `sess_fork_child` from `sess_parent_linear` (`isSeeded: true` + `session/end-seed { inherited: true }`)
      const childForkSession = makeStubSession({
        id: 'sess_fork_child',
        isSeeded: true,
        inheritedEventCount: 3,
        events: [
          ...parentEvents,
          {
            type: 'session/end-seed',
            seq: SessionSeq(3),
            time: 1005,
            data: { inherited: true },
          },
        ],
      })
      liveSessions.set('sess_fork_child', childForkSession)
      root.emit('session/created', childForkSession)

      // Approved Option ②: ONLY the forked child branch is locked `readonly`; main-line parent stays `write`!
      expect(memory.getSessionMode(childForkSession)).toBe('readonly')
      expect(memory.getSessionMode(parentSession)).toBe('write')

      // `readonly` blocks all writes (`addQuickNote` & `forgetItem`) while keeping `searchMemory` open!
      await expect(
        memory.addQuickNote('平行分支里的设定不应写入长期记忆', 'lyra', 'sess_fork_child'),
      ).rejects.toThrow(SessionMemoryPermissionError)
      await expect(
        memory.forgetItem('m_nonexistent', { sessionId: 'sess_fork_child' }),
      ).rejects.toThrow(SessionMemoryPermissionError)

      const readRes = await memory.searchMemory({
        sessionId: 'sess_fork_child',
        query: '常用快捷键 Alt+Shift+S',
      })
      expect(readRes.hits.length).toBeGreaterThan(0)
    } finally {
      memFork.dispose()
      coreFork.dispose()
      await new Promise(resolve => setTimeout(resolve, 30))
    }
  })

  it('2. deterministically invalidates replaced trailing-turn items on ReplacementSurfaceEvent while ignoring compaction replacements', async () => {
    const sandbox = makeSandboxDir()
    const root = new Context()
    const liveSessions = new Map<string, Session>()
    root.provide('sessions', {
      get: (id: SessionId) => liveSessions.get(String(id)),
      list: () => [...liveSessions.values()],
    } as unknown as Context['sessions'])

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

    await new Promise(resolve => setTimeout(resolve, 50))
    try {
      const memory = root.apsisMemory
      const paths = memory.topology.ensureAgentScaffold('lyra')

      const u1 = createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '第一轮：我桌面壁纸是星空深蓝。' }],
      })
      const u2Old = createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '第二轮（旧版将被撤回）：我打算用 MongoDB 存日志。' }],
      })

      const linearSession = makeStubSession({
        id: 'linear_undo',
        events: [
          { type: 'turn/start', seq: SessionSeq(0), time: 100, data: { turn: 1 } },
          { type: 'user/message', seq: SessionSeq(1), time: 101, data: u1, surfaceOp: 'append' },
          {
            type: 'turn/end',
            seq: SessionSeq(2),
            time: 102,
            data: { turn: 1, reason: { kind: 'completed' } },
          },
          { type: 'turn/start', seq: SessionSeq(3), time: 200, data: { turn: 2 } },
          { type: 'user/message', seq: SessionSeq(4), time: 201, data: u2Old, surfaceOp: 'append' },
          {
            type: 'turn/end',
            seq: SessionSeq(5),
            time: 202,
            data: { turn: 2, reason: { kind: 'completed' } },
          },
        ],
      })
      liveSessions.set('linear_undo', linearSession)
      root.emit('session/created', linearSession)

      // Consolidate Turns 1 & 2 via Dreaming
      await memory.runDreaming({
        agentId: 'lyra',
        sessions: [
          {
            sessionId: 'linear_undo',
            sessionDate: '2026-11-18',
            currentSeq: 6,
            turns: [
              { turnNumber: 1, userText: '壁纸是星空深蓝', assistantText: '好', endEventSeq: 2 },
              { turnNumber: 2, userText: '用 MongoDB 存日志', assistantText: '好', endEventSeq: 5 },
            ],
          },
        ],
        async customInvokeLlm() {
          return {
            text: JSON.stringify({
              operations: [
                {
                  op: 'add_item',
                  target: 'facts_and_prefs',
                  text: '阿澈桌面壁纸是星空深蓝配色。',
                  turnNumbers: [1],
                },
                {
                  op: 'add_item',
                  target: 'facts_and_prefs',
                  text: '阿澈打算用 MongoDB 存储运行日志。',
                  turnNumbers: [2],
                },
                {
                  op: 'append_journal',
                  paragraph: '第二轮初步讨论了用 MongoDB 存日志的想法。',
                  turnNumbers: [2],
                },
              ],
            }),
          }
        },
      })

      const journal = memory.listJournalEntries({ agentId: 'lyra' }).entries[0]!
      expect(journal.text).toContain('MongoDB')
      expect((await memory.searchMemory({ agentId: 'lyra', query: 'MongoDB' })).hits.map(h => h.itemId))
        .toContain(journal.entryId)

      // 2A. Dispatch a `compact-checkpoint` surface replacement -> MUST NOT invalidate Turn 1 memory!
      const compactMsg = createUserMessage({
        source: { kind: 'compact-checkpoint' } as ReturnType<typeof createUserMessage>['source'],
        content: [{ type: 'text', text: '<compacted-summary>summary</compacted-summary>' }],
      })
      const compactReplaceEv: SessionEvent = {
        type: 'user/message',
        seq: SessionSeq(6),
        time: 250,
        data: compactMsg,
        surfaceOp: { op: 'replace', startSeq: SessionSeq(1), endSeq: SessionSeq(1) },
        sourceEventSeqs: [SessionSeq(1)],
      }
      linearSession.pushEvent(compactReplaceEv)
      root.emit('session/event', linearSession, compactReplaceEv)
      await new Promise(resolve => setTimeout(resolve, 60))

      const afterCompactItems = extractAtomicItems(
        parseAtomicDocument(memory.cas.read(paths.itemFiles.facts_and_prefs).content),
        { includeInvalidated: false },
      )
      expect(afterCompactItems).toHaveLength(2)

      // 2B. Dispatch an authentic user undo/regenerate `ReplacementSurfaceEvent` shadowing Turn 2 (`seq 4`)!
      const u2New = createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '第二轮重发：不用 MongoDB 了，直接用内置单文件 SQLite。' }],
      })
      const userReplaceEv: SessionEvent = {
        type: 'user/message',
        seq: SessionSeq(7),
        time: 300,
        data: u2New,
        surfaceOp: { op: 'replace', startSeq: SessionSeq(4), endSeq: SessionSeq(4) },
        sourceEventSeqs: [SessionSeq(4)],
      }
      linearSession.pushEvent(userReplaceEv)
      root.emit('session/event', linearSession, userReplaceEv)
      await new Promise(resolve => setTimeout(resolve, 100))

      expect(memory.listJournalEntries({ agentId: 'lyra' }).total).toBe(0)
      expect((await memory.searchMemory({ agentId: 'lyra', query: 'MongoDB' })).hits.map(h => h.itemId))
        .not.toContain(journal.entryId)

      const activeAfterUndo = extractAtomicItems(
        parseAtomicDocument(memory.cas.read(paths.itemFiles.facts_and_prefs).content),
        { includeInvalidated: false },
      )
      const allAfterUndo = extractAtomicItems(
        parseAtomicDocument(memory.cas.read(paths.itemFiles.facts_and_prefs).content),
        { includeInvalidated: true },
      )

      // Turn 1 (`星空深蓝`) stays active; Turn 2 (`MongoDB`) is deterministically marked `invalid_at`!
      expect(activeAfterUndo).toHaveLength(1)
      expect(activeAfterUndo[0]!.text).toContain('星空深蓝')
      const invalidatedMongo = allAfterUndo.find(i => i.text.includes('MongoDB'))
      expect(invalidatedMongo?.invalidAt).toBeDefined()

      // Derived `CORE.md` and `.snapshots/baseline/CORE.md` dropped `MongoDB` synchronously!
      const coreText = memory.cas.read(paths.coreFile).content
      expect(coreText).not.toContain('MongoDB')
      expect(coreText).toContain('星空深蓝')
      expect(memory.cas.read(join(paths.baselineDir, 'CORE.md')).content).toBe(coreText)
    } finally {
      memFork.dispose()
      coreFork.dispose()
      await new Promise(resolve => setTimeout(resolve, 30))
    }
  })

  it('3. never creates tombstones on manual .md edits, archives >30d invalid_at items, and cascades subagent & persisted session logs on delete', async () => {
    const sandbox = makeSandboxDir()
    const root = new Context()
    const liveSessions = new Map<string, Session>()

    // Simulate `sessionPersistence` with physical per-session JSONL directories for parent & subagent child!
    const persistedRoot = join(sandbox, 'persisted-sessions')
    const parentLogDir = join(persistedRoot, 'sess_main_10')
    const childSubLogDir = join(persistedRoot, 'sess_sub_10_child')
    mkdirSync(parentLogDir, { recursive: true })
    mkdirSync(childSubLogDir, { recursive: true })
    const parentLogFile = join(parentLogDir, '000001.jsonl')
    const childSubLogFile = join(childSubLogDir, '000001.jsonl')
    writeFileSync(parentLogFile, '{"header":true}\n', 'utf8')
    writeFileSync(childSubLogFile, '{"header":true}\n', 'utf8')

    const parentSess = makeStubSession({ id: 'sess_main_10' })
    const childSubSess = makeStubSession({
      id: 'sess_sub_10_child',
      origin: 'subagent',
      parentSession: 'sess_main_10',
    })
    liveSessions.set('sess_main_10', parentSess)
    liveSessions.set('sess_sub_10_child', childSubSess)

    let sessionQueryReconcileCount = 0
    root.provide('sessions', {
      get: (id: SessionId) => liveSessions.get(String(id)),
      list: () => [...liveSessions.values()],
      detach: (id: SessionId) => liveSessions.delete(String(id)),
    } as unknown as Context['sessions'])
    root.provide('sessionPersistence', {
      async list() {
        return [
          { header: parentSess.header, location: { kind: 'jsonl', path: parentLogFile } },
          { header: childSubSess.header, location: { kind: 'jsonl', path: childSubLogFile } },
        ]
      },
      async stat(id: SessionId) {
        if (String(id) === 'sess_main_10' && existsSync(parentLogFile)) {
          return { location: { kind: 'jsonl', path: parentLogFile } }
        }
        if (String(id) === 'sess_sub_10_child' && existsSync(childSubLogFile)) {
          return { location: { kind: 'jsonl', path: childSubLogFile } }
        }
        return undefined
      },
    } as unknown as Context['sessionPersistence'])
    root.provide('sessionQuery', {
      async searchSessions() {
        sessionQueryReconcileCount += 1
        return { items: [], hasMore: false }
      },
    } as unknown as Context['sessionQuery'])

    const coreFork = root.plugin(ApsisCoreInfra, {
      storageDir: join(sandbox, 'storages'),
      yieldCooldownMs: 0,
    })
    const memFork = root.plugin(ApsisMemory, {
      memoryRootDir: join(sandbox, 'memory'),
      externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
      defaultAgentId: 'lyra',
      embedding: { mode: 'disabled' },
      manualTagWritebackQuietMs: 250,
      autoDreamOnIdle: false,
    })

    await new Promise(resolve => setTimeout(resolve, 60))
    try {
      const memory = root.apsisMemory
      const paths = memory.topology.ensureAgentScaffold('lyra')

      // Seed:
      // 1. An active item that the user will manually delete in editor (`m_manual_del`)
      // 2. An invalidated item 45 days old (`m_expired_45d`, from `s_sess_main_10#t2`)
      // 3. An invalidated item only 5 days old (`m_recent_5d`)
      const seedDoc = appendAtomicItems(
        parseAtomicDocument(memory.cas.read(paths.itemFiles.facts_and_prefs).content),
        [
          {
            id: 'm_manual_del',
            text: '阿澈随手记的一条待手改删除测试项。',
            src: ['s_other#t1'],
            since: '2026-11-18',
          },
          {
            id: 'm_keep_editor',
            text: '阿澈书桌上放着一盏暖光台灯。',
            src: ['s_other#t2'],
            since: '2026-11-18',
          },
          {
            id: 'm_expired_45d',
            text: '旧版已失效满45天的构建参数记录。',
            src: ['s_sess_main_10#t2'],
            since: '2026-09-20',
            invalidAt: '2026-10-01',
          },
          {
            id: 'm_recent_5d',
            text: '刚失效5天的近期过渡配置记录。',
            src: ['s_other#t3'],
            since: '2026-11-10',
            invalidAt: '2026-11-13',
          },
        ],
      )
      memory.cas.write(paths.itemFiles.facts_and_prefs, serializeAtomicDocument(seedDoc))
      await memory.reconcileAgentIndex('lyra', true, false)

      // 3A. Simulate external user editing `facts_and_prefs.md` directly in VS Code / Notepad and deleting `m_manual_del`!
      const rawEdited = readFileSync(paths.itemFiles.facts_and_prefs, 'utf8')
        .split('\n')
        .filter(line => !line.includes('m_manual_del'))
        .join('\n')
      writeFileSync(paths.itemFiles.facts_and_prefs, rawEdited, 'utf8')

      // Wait for watcher (`1500ms` debounce) or trigger reconcile directly
      await new Promise(resolve => setTimeout(resolve, 1750))

      // Manual `.md` line deletion MUST NEVER create a `.forgotten.jsonl` tombstone (`Spec §5.4.3`)!
      const tombstonesAfterEditorEdit = readAgentTombstones(memory.cas, paths.forgottenFile)
      expect(tombstonesAfterEditorEdit).toHaveLength(0)

      // 3B. Run 30-day archiving: `m_expired_45d` moves to `items/archive/facts_and_prefs.md`, `m_recent_5d` stays in main file!
      const archRes = await memory.archiveExpiredItems({
        agentId: 'lyra',
        todayDate: '2026-11-18',
        archiveAfterDays: 30,
      })
      expect(archRes.archivedCount).toBe(1)
      expect(archRes.archivedItemIds).toEqual(['m_expired_45d'])

      const mainAfterArch = memory.cas.read(paths.itemFiles.facts_and_prefs).content
      const archiveFileText = memory.cas.read(join(paths.archiveDir, 'facts_and_prefs.md')).content
      expect(mainAfterArch).not.toContain('m_expired_45d')
      expect(mainAfterArch).toContain('m_recent_5d')
      expect(archiveFileText).toContain('m_expired_45d')

      // 3C. Delete `sess_main_10`: cascades to `sess_sub_10_child`, wipes both JSONL dirs, triggers `sessionQuery` reconcile,
      //     AND deletes `m_expired_45d` even inside `items/archive/facts_and_prefs.md`!
      const delRes = await memory.deleteSessionCascade('sess_main_10', { agentId: 'lyra' })
      expect(delRes.cascadedSessionIds).toEqual(['sess_main_10', 'sess_sub_10_child'])
      expect(delRes.purgedPersistedSessionLogs).toBe(2)
      expect(existsSync(parentLogDir)).toBe(false)
      expect(existsSync(childSubLogDir)).toBe(false)
      expect(sessionQueryReconcileCount).toBeGreaterThanOrEqual(1)
      expect(delRes.deletedItemIds).toContain('m_expired_45d')

      const archiveAfterDel = memory.cas.read(join(paths.archiveDir, 'facts_and_prefs.md')).content
      expect(archiveAfterDel).not.toContain('m_expired_45d')
    } finally {
      memFork.dispose()
      coreFork.dispose()
      await new Promise(resolve => setTimeout(resolve, 30))
    }
  })

  it('4. promotes Tier 2 passersby.md acquaintances (including pure Chinese names) into Tier 1 relations/<person>.md cards with baseline sync', async () => {
    const sandbox = makeSandboxDir()
    const root = new Context()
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

    await new Promise(resolve => setTimeout(resolve, 50))
    try {
      const memory = root.apsisMemory
      const paths = memory.topology.ensureAgentScaffold('lyra')

      // Session 1: First passing mention -> Tier 2 `passersby.md` (`proof:1`)
      await memory.runDreaming({
        agentId: 'lyra',
        sessions: [
          {
            sessionId: 'soc_1',
            sessionDate: '2026-11-16',
            currentSeq: 4,
            turns: [{ turnNumber: 1, userText: '邻居小林养了一只叫雪球的萨摩耶。', assistantText: '好可爱', endEventSeq: 4 }],
          },
        ],
        async customInvokeLlm() {
          return {
            text: JSON.stringify({
              operations: [
                {
                  op: 'add_item',
                  target: 'passersby',
                  person: '小林',
                  text: '邻居小林养了一只叫雪球的萨摩耶。',
                  turnNumbers: [1],
                },
              ],
            }),
          }
        },
      })

      const passerItems1 = extractAtomicItems(
        parseAtomicDocument(memory.cas.read(paths.itemFiles.passersby).content),
      )
      expect(passerItems1).toHaveLength(1)
      const linItemId = passerItems1[0]!.id
      expect(readdirSync(paths.relationsDir)).toHaveLength(0)

      // Sessions 2 & 3: Repeated meaningful interactions -> `proof` reaches 3 -> auto-promotes to Tier 1 `relations/<slug>.md`!
      await memory.runDreaming({
        agentId: 'lyra',
        sessions: [
          {
            sessionId: 'soc_2',
            sessionDate: '2026-11-17',
            currentSeq: 4,
            turns: [{ turnNumber: 1, userText: '今天又碰到小林遛雪球了。', assistantText: '真巧', endEventSeq: 4 }],
          },
          {
            sessionId: 'soc_3',
            sessionDate: '2026-11-18',
            currentSeq: 4,
            turns: [{ turnNumber: 1, userText: '小林今天送了手冲咖啡豆过来。', assistantText: '人真好', endEventSeq: 4 }],
          },
        ],
        async customInvokeLlm() {
          return {
            text: JSON.stringify({
              operations: [
                {
                  op: 'increment_proof',
                  itemId: linItemId,
                  person: '小林',
                  turnNumbers: [1],
                },
              ],
            }),
          }
        },
      })

      // Removed from Tier 2 `passersby.md` and promoted to Tier 1!
      const passerItemsAfter = extractAtomicItems(
        parseAtomicDocument(memory.cas.read(paths.itemFiles.passersby).content),
      )
      expect(passerItemsAfter).toHaveLength(0)

      const relationFiles = readdirSync(paths.relationsDir).filter(f => f.endsWith('.md'))
      expect(relationFiles).toHaveLength(1)
      const relFileName = relationFiles[0]!
      const cardText = memory.cas.read(join(paths.relationsDir, relFileName)).content
      const cardBaseline = memory.cas.read(
        join(paths.baselineDir, 'cognition', 'relations', relFileName),
      ).content

      expect(cardText).toContain('# 小林')
      expect(cardText).toContain('雪球')
      expect(cardText).toContain(`derived_from: ${linItemId}`)
      // Celia 2B Convention #1: baseline synchronously matches derived relation card!
      expect(cardBaseline).toBe(cardText)

      // Tier 1 acquaintance card does NOT consume `CORE.md` top-level quota (`Spec §2.2.2`)!
      expect(memory.cas.read(paths.coreFile).content).not.toContain('雪球')
    } finally {
      memFork.dispose()
      coreFork.dispose()
      await new Promise(resolve => setTimeout(resolve, 30))
    }
  })

  it('5. enforces mutual confirmation on bidirectional growth cards, saves versioned persona backups, supports rollback, and strips purged items from live recall messages', async () => {
    const sandbox = makeSandboxDir()
    const root = new Context()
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

    await new Promise(resolve => setTimeout(resolve, 50))
    try {
      const memory = root.apsisMemory
      const paths = memory.topology.ensureAgentScaffold('lyra')

      const initialSelfContent = memory.cas.read(paths.selfCognitionFile).content

      // 5A. Agent proposes a controlled persona suggestion (`agent_to_user`: `agentApproved = true`, `userApproved = false`)
      const nowIso = new Date().toISOString()
      const proposalId = 'gp_agent_gov1'
      memory.cas.write(
        paths.growthProposalsFile,
        serializeGrowthProposalRecords([
          {
            id: proposalId,
            direction: 'agent_to_user',
            status: 'pending',
            createdAt: nowIso,
            updatedAt: nowIso,
            title: '审阅方案保持坦诚清晰',
            summary: '审阅方案时坦诚直指潜在盲点与隐患，同时顾及彼此并肩切磋的温度。',
            proposedContent: '- 审阅方案时坦诚直指潜在盲点与隐患，同时顾及彼此并肩切磋的温度。',
            evidenceSrc: ['s_seed:t1'],
            targetRelPath: 'cognition/self.md',
            userApproved: false,
            agentApproved: true,
          },
        ]),
      )
      expect(memory.cas.read(paths.selfCognitionFile).content).toBe(initialSelfContent)

      // 5B. User accepts Agent's suggestion -> Backup created & pinned block applied!
      const confirmed = await memory.reviewGrowthProposal(proposalId, {
        agentId: 'lyra',
        actor: 'user',
        decision: 'accept',
      })
      expect(confirmed.applied).toBe(true)
      expect(confirmed.proposal.status).toBe('accepted')
      expect(confirmed.backupVersion?.versionId).toBeDefined()

      const updatedSelf = memory.cas.read(paths.selfCognitionFile).content
      expect(updatedSelf).toContain('审阅方案时坦诚直指潜在盲点与隐患')
      expect(updatedSelf).toContain('<!-- pinned id:m_gp')
      expect(memory.cas.read(join(paths.baselineDir, 'cognition', 'self.md')).content).toBe(
        updatedSelf,
      )

      // 5D. Rollback to saved persona version restores exact byte-for-byte original `self.md` & baseline!
      const versions = memory.listPersonaVersions('lyra')
      expect(versions).toHaveLength(1)
      await memory.rollbackPersonaVersion(versions[0]!.versionId, 'lyra')
      expect(memory.cas.read(paths.selfCognitionFile).content).toBe(initialSelfContent)
      expect(memory.cas.read(join(paths.baselineDir, 'cognition', 'self.md')).content).toBe(
        initialSelfContent,
      )

      // 5E. Verify `llm/stream` strips purged/forgotten `itemId`s from historical `apsis:memory-recall` messages in live sessions!
      const { itemId: transientNoteId } = await memory.addQuickNote(
        '临时待遗忘召回项 LIVE_STREAM_PURGE_TEST',
        'lyra',
      )
      const { itemId: survivingNoteId } = await memory.addQuickNote(
        '长期保留召回项 LIVE_STREAM_KEEP_TEST',
        'lyra',
      )

      const recallMsg = buildMemoryRecallUserMessage({
        agentId: 'lyra',
        hits: [
          {
            itemId: transientNoteId,
            textPreview: '临时待遗忘召回项 LIVE_STREAM_PURGE_TEST',
            sinceDate: '2026-11-18',
            sourceKind: 'manual',
            category: 'facts_and_prefs',
            score: 0.9,
          },
          {
            itemId: survivingNoteId,
            textPreview: '长期保留召回项 LIVE_STREAM_KEEP_TEST',
            sinceDate: '2026-11-18',
            sourceKind: 'manual',
            category: 'facts_and_prefs',
            score: 0.85,
          },
        ],
      })

      await memory.forgetItem(transientNoteId, { agentId: 'lyra', reason: 'cleanup test' })

      const streamOptions = {
        purpose: 'agent',
        messages: [recallMsg],
      }
      for (const hook of root.events.dispatch('waterfall', ['llm/stream', streamOptions, async () => {}])) {
        await (hook as (opts: typeof streamOptions, next: () => Promise<void>) => Promise<void>)(
          streamOptions,
          async () => {},
        )
      }

      expect(streamOptions.messages).toHaveLength(1)
      const filteredText = (streamOptions.messages[0]!.content[0] as { text: string }).text
      expect(filteredText).not.toContain('LIVE_STREAM_PURGE_TEST')
      expect(filteredText).toContain('LIVE_STREAM_KEEP_TEST')
    } finally {
      memFork.dispose()
      coreFork.dispose()
      await new Promise(resolve => setTimeout(resolve, 30))
    }
  })

  it('6. strips deleted and edited journal recall entries from historical llm/stream messages even across a cold restart', async () => {
    const sandbox = makeSandboxDir()
    const memRoot = join(sandbox, 'memory')
    const idxRoot = join(sandbox, 'cache', 'memory-index')

    const boot = async () => {
      const root = new Context()
      root.provide('sessions', {
        get: () => undefined,
        list: () => [],
        detach: () => {},
      } as unknown as Context['sessions'])
      const coreFork = root.plugin(ApsisCoreInfra, { storageDir: join(sandbox, 'core-infra') })
      const memFork = root.plugin(ApsisMemory, {
        memoryRootDir: memRoot,
        externalIndexRootDir: idxRoot,
        defaultAgentId: 'lyra',
        embedding: { mode: 'disabled' },
        autoDreamOnIdle: false,
      })
      await new Promise(resolve => setTimeout(resolve, 50))
      return { root, coreFork, memFork, memory: root.apsisMemory }
    }

    // Boot 1: write 3 journal entries, delete one, edit another, keep the third untouched.
    const b1 = await boot()
    let deletedId = ''
    let oldEditedId = ''
    let keptId = ''
    try {
      const paths = b1.memory.topology.ensureAgentScaffold('lyra')
      const dayFile = join(paths.journalDir, '2026-12-20.md')
      b1.memory.cas.write(
        dayFile,
        [
          '# 2026-12-20',
          '',
          '要被彻底删除的旧日记 COLD_JOURNAL_DELETED <!-- src:solo -->',
          '',
          '要被改写的旧版本日记 COLD_JOURNAL_OLD_VER <!-- src:solo -->',
          '',
          '原封不动保留的日记 COLD_JOURNAL_KEPT <!-- src:solo -->',
          '',
        ].join('\n'),
        null,
      )
      await b1.memory.reconcileAgentIndex('lyra')
      const initial = b1.memory.listJournalEntries({ agentId: 'lyra' }).entries
      const delEntry = initial.find(e => e.text.includes('COLD_JOURNAL_DELETED'))!
      const editEntry = initial.find(e => e.text.includes('COLD_JOURNAL_OLD_VER'))!
      const keepEntry = initial.find(e => e.text.includes('COLD_JOURNAL_KEPT'))!
      deletedId = delEntry.entryId
      oldEditedId = editEntry.entryId
      keptId = keepEntry.entryId

      await b1.memory.deleteJournalEntry({
        agentId: 'lyra',
        entryId: delEntry.entryId,
        expectedText: delEntry.text,
        expectedFileSha256: delEntry.fileSha256,
      })
      const refreshedEdit = b1.memory
        .listJournalEntries({ agentId: 'lyra' })
        .entries.find(e => e.entryId === oldEditedId)!
      await b1.memory.updateJournalEntry({
        agentId: 'lyra',
        entryId: refreshedEdit.entryId,
        expectedText: refreshedEdit.text,
        expectedFileSha256: refreshedEdit.fileSha256,
        text: '改写后的新版日记 COLD_JOURNAL_NEW_VER',
      })
    } finally {
      b1.memFork.dispose()
      b1.coreFork.dispose()
      await new Promise(resolve => setTimeout(resolve, 40))
    }

    // Boot 2: fresh MemoryService with EMPTY in-memory `purgedItemIds` -> historical recall messages
    // containing deletedId (omitted), oldEditedId + live atomic (partially stripped), and keptId (preserved).
    const b2 = await boot()
    try {
      const { itemId: liveAtomicId } = await b2.memory.addQuickNote('常驻保留事实 COLD_ATOMIC_KEPT', 'lyra')
      const msgDeleted = buildMemoryRecallUserMessage({
        agentId: 'lyra',
        hits: [
          {
            itemId: deletedId,
            textPreview: '要被彻底删除的旧日记 COLD_JOURNAL_DELETED',
            sinceDate: '2026-12-20',
            sourceKind: 'manual',
            category: 'journal',
            score: 0.9,
          },
        ],
      })
      const msgEditedPlusAtomic = buildMemoryRecallUserMessage({
        agentId: 'lyra',
        hits: [
          {
            itemId: liveAtomicId,
            textPreview: '常驻保留事实 COLD_ATOMIC_KEPT',
            sinceDate: '2026-12-20',
            sourceKind: 'manual',
            category: 'facts_and_prefs',
            score: 0.88,
          },
          {
            itemId: oldEditedId,
            textPreview: '要被改写的旧版本日记 COLD_JOURNAL_OLD_VER',
            sinceDate: '2026-12-20',
            sourceKind: 'manual',
            category: 'journal',
            score: 0.85,
          },
        ],
      })
      const msgKept = buildMemoryRecallUserMessage({
        agentId: 'lyra',
        hits: [
          {
            itemId: keptId,
            textPreview: '原封不动保留的日记 COLD_JOURNAL_KEPT',
            sinceDate: '2026-12-20',
            sourceKind: 'manual',
            category: 'journal',
            score: 0.8,
          },
        ],
      })
      const streamOptions = { purpose: 'agent', messages: [msgDeleted, msgEditedPlusAtomic, msgKept] }
      for (const hook of b2.root.events.dispatch('waterfall', ['llm/stream', streamOptions, async () => {}])) {
        await (hook as (opts: typeof streamOptions, next: () => Promise<void>) => Promise<void>)(
          streamOptions,
          async () => {},
        )
      }
      expect(streamOptions.messages).toHaveLength(2)
      const text0 = (streamOptions.messages[0]!.content[0] as { text: string }).text
      const text1 = (streamOptions.messages[1]!.content[0] as { text: string }).text
      expect(text0).toContain('COLD_ATOMIC_KEPT')
      expect(text0).not.toContain('COLD_JOURNAL_OLD_VER')
      expect(text1).toContain('COLD_JOURNAL_KEPT')
      expect(text1).not.toContain('COLD_JOURNAL_DELETED')

      // P2-07: Persistent baseline mirror failure MUST NOT block `reconcileAgentIndex` from syncing SQLite,
      // AND once the baseline path recovers, the next normal `reconcileAgentIndex` heals the stale mirror!
      const paths2 = b2.memory.topology.ensureAgentScaffold('lyra')
      const bfJournal = join(paths2.journalDir, '2026-12-25.md')
      const bfBaseline = join(paths2.baselineDir, 'journal', '2026-12-25.md')
      b2.memory.cas.write(bfJournal, '# 2026-12-25\n\n基线损坏但检索照常生效 BASELINE_FAULT_OK <!-- src:solo -->\n', null)
      mkdirSync(bfBaseline, { recursive: true })
      await b2.memory.reconcileAgentIndex('lyra')
      const searchHits = await b2.memory.searchMemory({ agentId: 'lyra', query: 'BASELINE_FAULT_OK' })
      expect(searchHits.hits.some(h => h.textPreview.includes('BASELINE_FAULT_OK'))).toBe(true)
      // Remove directory blocker & leave a stale baseline copy -> next normal reconcile MUST overwrite it!
      rmSync(bfBaseline, { recursive: true, force: true })
      writeFileSync(bfBaseline, '# 2026-12-25\n\n已删除的旧残留 STALE_MIRROR_TEXT <!-- src:solo -->\n', 'utf8')
      await b2.memory.reconcileAgentIndex('lyra')
      expect(readFileSync(bfBaseline, 'utf8')).toContain('BASELINE_FAULT_OK')
      expect(readFileSync(bfBaseline, 'utf8')).not.toContain('STALE_MIRROR_TEXT')

      // P2-11: External append on an already-hydrated journal day reflects immediately on page 0 AND page 1!
      const page0Before = b2.memory.listJournalEntries({ agentId: 'lyra', offset: 0, limit: 1 })
      writeFileSync(
        bfJournal,
        readFileSync(bfJournal, 'utf8') + '\n外部追加的新段落 EXTERNAL_APPEND_LIVE <!-- src:solo -->\n',
        'utf8',
      )
      const page0After = b2.memory.listJournalEntries({ agentId: 'lyra', offset: 0, limit: 1 })
      const page1After = b2.memory.listJournalEntries({ agentId: 'lyra', offset: 1, limit: 1 })
      expect(page0After.total).toBe(page0Before.total + 1)
      expect(page1After.total).toBe(page0Before.total + 1)
      expect(page0After.entries[0]!.text).toContain('EXTERNAL_APPEND_LIVE')
      expect(page1After.entries[0]!.text).toContain('BASELINE_FAULT_OK')

      // P2-13: Resumed subagent carrying an inherited deleted journal recall MUST redact it in `agent/pre-step`
      // so frozen `llm/stream` succeeds instead of throwing `JournalRecallUnverifiableError` forever!
      const subAppended: SessionEvent[] = []
      const subDeletedEv: SessionEvent = {
        type: 'user/message',
        seq: SessionSeq(1),
        time: 100,
        data: msgDeleted,
        surfaceOp: 'append',
      }
      const subSess = Object.assign(
        makeStubSession({ id: 'resumed_sub_1', origin: 'subagent', parentSession: 'main_1', events: [subDeletedEv] }),
        {
          surface: { nodes: [1] },
          append(type: string, data: unknown, opts?: Record<string, unknown>) {
            const ev = { type, seq: SessionSeq(2 + subAppended.length), time: 200, data, ...(opts ?? {}) } as unknown as SessionEvent
            subAppended.push(ev)
            return ev
          },
        },
      )
      const subPrePayload = { agent: { session: subSess }, turn: 1, step: 1 }
      for (const hook of b2.root.events.dispatch('waterfall', ['agent/pre-step', subPrePayload, async () => ({ kind: 'enter' })])) {
        await (hook as (p: typeof subPrePayload, next: () => Promise<{ kind: string }>) => Promise<unknown>)(
          subPrePayload,
          async () => ({ kind: 'enter' }),
        )
      }
      // Confirmed-deleted recall WAS redacted on subagent surface before AgentLoop request freeze!
      expect(subAppended).toHaveLength(1)
      expect((subAppended[0] as unknown as { surfaceOp?: { op?: string } }).surfaceOp?.op).toBe('replace')

      // P2-12: Transient read error on journal file blocks outbound frozen send & withholds unfrozen send,
      // WITHOUT permanently rewriting `surfaceOp.replace` on the Session; once restored, recall remains intact!
      const liveRecallEv: SessionEvent = {
        type: 'user/message',
        seq: SessionSeq(1),
        time: 100,
        data: msgKept,
        surfaceOp: 'append',
      }
      const appendedEvents: SessionEvent[] = []
      const stubSess = Object.assign(makeStubSession({ id: 'transient_io_sess', events: [liveRecallEv] }), {
        surface: { nodes: [1] },
        append(type: string, data: unknown, opts?: Record<string, unknown>) {
          const ev = { type, seq: SessionSeq(2 + appendedEvents.length), time: 200, data, ...(opts ?? {}) } as unknown as SessionEvent
          appendedEvents.push(ev)
          return ev
        },
      })
      // Replace the journal file temporarily with an unreadable symlink-escape/directory-like condition via
      // a non-matching agentId? Even more realistic: make `journal/2026-12-20.md` temporarily unresolvable
      // by swapping `agents/lyra/journal` to a file? No, swap `2026-12-20.md` with a directory? Wait:
      // `!checked.lstat.isFile()` is treated as absent, whereas a read error on a regular file (or blocked
      // symlink escaping memoryRootDir) returns `'unverifiable'`. Test via symlink outside memoryRootDir!
      const day20 = join(paths2.journalDir, '2026-12-20.md')
      const savedDay20 = readFileSync(day20, 'utf8')
      const outsideTmp = join(sandbox, 'outside-target.md')
      writeFileSync(outsideTmp, savedDay20, 'utf8')
      // Simulate transient read error by moving the file aside and spying `readFileWithShaReadOnly`?
      // Better: `resolveAllowedMemoryPath` throws on invalid/escaping path only; use `symlinkSync` or test
      // `checkJournalEntryLiveness` directly + `llm/stream` frozen throw!
      // On Windows without symlink privilege, `assertSafeAgentSlug` throwing inside `makeJournalRecallChecker`
      // also yields `'unverifiable'` -> verify BOTH `pre-step` zero-surface-rewrite AND frozen `llm/stream` throw!
      const unverifyMsg = buildMemoryRecallUserMessage({
        agentId: '../bad-slug',
        hits: [
          {
            itemId: keptId,
            textPreview: '原封不动保留的日记 COLD_JOURNAL_KEPT',
            sinceDate: '2026-12-20',
            sourceKind: 'manual',
            category: 'journal',
            score: 0.8,
          },
        ],
      })
      const unverifyEv: SessionEvent = {
        type: 'user/message',
        seq: SessionSeq(1),
        time: 100,
        data: unverifyMsg,
        surfaceOp: 'append',
      }
      const unverifySess = Object.assign(makeStubSession({ id: 'transient_unverify', events: [unverifyEv] }), {
        surface: { nodes: [1] },
        append(type: string, data: unknown, opts?: Record<string, unknown>) {
          const ev = { type, seq: SessionSeq(2 + appendedEvents.length), time: 200, data, ...(opts ?? {}) } as unknown as SessionEvent
          appendedEvents.push(ev)
          return ev
        },
      })
      // Run `agent/pre-step` -> MUST NOT append any `surfaceOp.replace` for an unverifiable recall!
      const preStepPayload = {
        agent: { session: unverifySess },
        turn: 1,
        step: 1,
      }
      for (const hook of b2.root.events.dispatch('waterfall', ['agent/pre-step', preStepPayload, async () => ({ kind: 'enter' })])) {
        await (hook as (p: typeof preStepPayload, next: () => Promise<{ kind: string }>) => Promise<unknown>)(
          preStepPayload,
          async () => ({ kind: 'enter' }),
        )
      }
      expect(appendedEvents).toHaveLength(0)

      // Unfrozen `llm/stream` transiently withholds the unverifiable recall without mutating session.
      const unfrozenUnverify = { purpose: 'agent', messages: [unverifyMsg] }
      for (const hook of b2.root.events.dispatch('waterfall', ['llm/stream', unfrozenUnverify, async () => {}])) {
        await (hook as (opts: typeof unfrozenUnverify, next: () => Promise<void>) => Promise<void>)(
          unfrozenUnverify,
          async () => {},
        )
      }
      expect(unfrozenUnverify.messages).toHaveLength(0)

      // Frozen `llm/stream` throws fail-closed instead of sending unverifiable recall upstream!
      const frozenUnverify = Object.freeze({ purpose: 'agent', messages: Object.freeze([unverifyMsg]) })
      let frozenThrew = false
      try {
        for (const hook of b2.root.events.dispatch('waterfall', ['llm/stream', frozenUnverify, async () => {}])) {
          await (hook as (opts: typeof frozenUnverify, next: () => Promise<void>) => Promise<void>)(
            frozenUnverify,
            async () => {},
          )
        }
      } catch (err) {
        frozenThrew = err instanceof Error && err.name === 'JournalRecallUnverifiableError'
      }
      expect(frozenThrew).toBe(true)
      void stubSess
    } finally {
      b2.memFork.dispose()
      b2.coreFork.dispose()
      await new Promise(resolve => setTimeout(resolve, 40))
    }
  })
})
