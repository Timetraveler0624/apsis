import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  SESSION_FORMAT_VERSION,
  type Session,
  type SessionEvent,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import { createTestSession, pluginRecordOf } from './_dsh-session-helper.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  normalizeEmbeddingConfig,
  WorkerEmbeddingEngine,
} from '../src/embedding/index.js'
import {
  loadGovernanceMeta,
  loadSessionLineageLedger,
  upsertSessionLineageEntry,
} from '../src/governance.js'
import ApsisMemory, { Config as MemoryConfigSchema } from '../src/index.js'
import { MemoryIndexWorkerClient } from '../src/index-worker/client.js'
import { LOCALE_DICTS } from '../src/client/locales.js'
import type { MemoryEmbeddingConfig, SessionMemoryMode } from '../src/types.js'

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

const tempDirs: string[] = []
function makeTempDir(prefix = 'apsis-memory-volatile-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore transient Windows handle teardown locks
    }
  }
})

describe('@apsis-ai/memory Batch 4 volatile settings, defaultSessionMemoryMode & secret redaction', () => {
  it('declares defaultSessionMemoryMode volatile metadata, secret apiKey role, and bilingual locale entries', () => {
    const dict = (MemoryConfigSchema as unknown as {
      dict: Record<string, { meta?: Record<string, unknown>; dict?: Record<string, { meta?: Record<string, unknown> }> }>
    }).dict

    const defaultModeSchema = dict.defaultSessionMemoryMode
    expect(defaultModeSchema).toBeDefined()
    expect(defaultModeSchema?.meta?.default).toBe('write')
    expect(defaultModeSchema?.meta?.volatile).toBe(true)
    expect(defaultModeSchema?.meta?.apsisUi).toEqual({
      group: 'general',
      order: 18,
      i18nKey: 'apsis.memory.fields.defaultSessionMemoryMode',
    })

    // EmbeddingConfigSchema.apiKey MUST carry `.role('secret')` so dsh-settings redacts it
    const embeddingApiKeySchema = dict.embedding?.dict?.apiKey
    expect(embeddingApiKeySchema).toBeDefined()
    expect(embeddingApiKeySchema?.meta?.role).toBe('secret')

    // Bilingual locale entries in both client locales and package locale JSON files
    expect(LOCALE_DICTS.zh['fields.defaultSessionMemoryMode']).toBeTruthy()
    expect(LOCALE_DICTS.en['fields.defaultSessionMemoryMode']).toBeTruthy()
    const zhJson = JSON.parse(
      readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8'),
    ) as { fields?: { defaultSessionMemoryMode?: { label?: string } } }
    const enJson = JSON.parse(
      readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'),
    ) as { fields?: { defaultSessionMemoryMode?: { label?: string } } }
    expect(zhJson.fields?.defaultSessionMemoryMode?.label).toBeTruthy()
    expect(enJson.fields?.defaultSessionMemoryMode?.label).toBeTruthy()
  })

  it('uses defaultSessionMemoryMode for brand-new solo sessions while keeping group sessions readonly by default', async () => {
    const root = makeTempDir('apsis-mem-default-mode-')
    const ctx = new Context()

    let defaultMode: SessionMemoryMode = 'readonly'

    try {
      ctx.plugin(child => {
        ApsisMemory.apply(child, {
          memoryRootDir: join(root, 'memory'),
          externalIndexRootDir: join(root, 'index'),
          externalModelsCacheDir: join(root, 'models'),
          externalTraceLogFile: join(root, 'trace.jsonl'),
          defaultSessionMemoryMode: { get: () => defaultMode } as never,
          embedding: {
            get: () => ({
              mode: 'disabled',
              localModel: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
              hfEndpoint: 'https://huggingface.co',
              apiBaseUrl: 'https://api.openai.com/v1',
              apiKey: '',
              apiModel: 'text-embedding-3-small',
            }),
          } as never,
        })
      })

      await sleep(50)
      const mem = ctx.apsisMemory
      expect(mem).toBeDefined()

      // Brand-new non-group session uses configured `readonly`
      expect(mem.getSessionMode('brand-new-solo-1')).toBe('readonly')
      expect(mem.getSnapshot().defaultSessionMemoryMode).toBe('readonly')

      // Switching defaultSessionMemoryMode -> `incognito` takes effect immediately for new solo sessions
      defaultMode = 'incognito'
      ;(ctx as unknown as { emit(e: string): void }).emit('loader/volatile-update')
      expect(mem.getSessionMode('brand-new-solo-2')).toBe('incognito')
      expect(mem.getSnapshot().defaultSessionMemoryMode).toBe('incognito')

      // Explicit setSessionMode takes precedence over defaultSessionMemoryMode
      mem.setSessionMode('explicit-solo', 'write')
      expect(mem.getSessionMode('explicit-solo')).toBe('write')

      // Group session MUST remain `readonly` by default even when defaultSessionMemoryMode is `incognito` or `write`
      upsertSessionLineageEntry(mem.topology.sessionLineageFile, 'group-room-1', {
        isGroupSession: true,
      })
      expect(mem.getSessionMode('group-room-1')).toBe('readonly')
      expect(mem.getSessionModeReason('group-room-1')).toBe('group')

      defaultMode = 'write'
      ;(ctx as unknown as { emit(e: string): void }).emit('loader/volatile-update')
      expect(mem.getSessionMode('group-room-1')).toBe('readonly')
      expect(mem.getSessionMode('brand-new-solo-3')).toBe('write')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reacts live to loader/volatile-update: syncs governanceMeta, reconfigures active embedding worker, and republishes SSE memory topic', async () => {
    const root = makeTempDir('apsis-mem-volatile-live-')
    const ctx = new Context()
    const publishedTopics: string[] = []

    let enabled = true
    let sharePublicFacts = true
    let journalRolloverHour = 4
    let defaultSessionMemoryMode: SessionMemoryMode = 'write'
    let embedding: MemoryEmbeddingConfig = {
      mode: 'openai_compatible',
      localModel: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
      hfEndpoint: 'https://huggingface.co',
      apiBaseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'sk-test-secret',
      apiModel: 'text-embedding-3-small',
    }

    ctx.provide('apsisCoreInfra' as never, {
      registerStreamTopic: vi.fn(() => () => {}),
      publishStreamTopic: (topic: string) => {
        publishedTopics.push(topic)
      },
      ledger: { record: vi.fn() },
    } as never)

    try {
      ctx.plugin(child => {
        ApsisMemory.apply(child, {
          memoryRootDir: join(root, 'memory'),
          externalIndexRootDir: join(root, 'index'),
          externalModelsCacheDir: join(root, 'models'),
          externalTraceLogFile: join(root, 'trace.jsonl'),
          enabled: { get: () => enabled } as never,
          sharePublicFacts: { get: () => sharePublicFacts } as never,
          journalRolloverHour: { get: () => journalRolloverHour } as never,
          defaultSessionMemoryMode: { get: () => defaultSessionMemoryMode } as never,
          embedding: { get: () => embedding } as never,
        })
      })

      await sleep(80)
      const mem = ctx.apsisMemory
      // Ensure worker is spawned for default agent
      await mem.reconcileAgentIndex('default', false, false)

      publishedTopics.length = 0
      const observedRevisions: number[] = []
      const unsub = mem.subscribe(snap => observedRevisions.push(snap.revision))

      // 1. Toggle `enabled` -> false, update `sharePublicFacts`, `journalRolloverHour`, `defaultSessionMemoryMode`, and switch embedding -> `disabled`
      enabled = false
      sharePublicFacts = false
      journalRolloverHour = 6
      defaultSessionMemoryMode = 'readonly'
      embedding = {
        ...embedding,
        mode: 'disabled',
      }
      ;(ctx as unknown as { emit(e: string): void }).emit('loader/volatile-update')

      // Snapshot updates immediately and SSE `'memory'` topic is published
      const snapAfter = mem.getSnapshot()
      expect(snapAfter.sharePublicFacts).toBe(false)
      expect(snapAfter.journalRolloverHour).toBe(6)
      expect(snapAfter.defaultSessionMemoryMode).toBe('readonly')
      expect(publishedTopics).toContain('memory')
      expect(observedRevisions.length).toBeGreaterThanOrEqual(1)

      // Governance meta on disk synced immediately (open disabled interval recorded)
      const govAfterDisable = loadGovernanceMeta(mem.topology.memoryRootDir)
      expect(govAfterDisable.disabledTimeIntervals?.some(pair => pair[1] === null)).toBe(true)

      // Wait briefly for worker `configureEmbedding({ mode: 'disabled' })` status callback
      const deadline = Date.now() + 3000
      while (
        mem.getSnapshot().agents.default?.embeddingStatus?.state !== 'disabled' &&
        Date.now() < deadline
      ) {
        await sleep(40)
      }
      expect(mem.getSnapshot().agents.default?.embeddingStatus?.state).toBe('disabled')

      // 2. Re-enable memory -> governance meta closes disabled interval immediately
      enabled = true
      ;(ctx as unknown as { emit(e: string): void }).emit('loader/volatile-update')
      const govAfterReenable = loadGovernanceMeta(mem.topology.memoryRootDir)
      expect(govAfterReenable.disabledTimeIntervals?.every(pair => pair[1] !== null)).toBe(true)

      unsub()
    } finally {
      await ctx.fiber.dispose()
    }
  }, 20_000)

  it('[P0-1] persists inherited default incognito/readonly mode to BOTH session log and lineage on first turn so close/restart/offline Dreaming/default changes preserve it', async () => {
    const root = makeTempDir('apsis-mem-p0-1-')
    const memRoot = join(root, 'memory')
    const idxRoot = join(root, 'index')
    const modelsRoot = join(root, 'models')
    const traceFile = join(root, 'trace.jsonl')

    const persistedLogs = new Map<string, SessionEvent[]>()

    const makeRealSession = (id: string): Session => createTestSession(id as SessionId)

    let defaultMode: SessionMemoryMode = 'incognito'
    const ctx1 = new Context()
    const liveSessions1 = new Map<string, Session>()
    ctx1.provide('sessions', {
      get: (id: SessionId) => liveSessions1.get(String(id)),
      list: () => [...liveSessions1.values()],
    } as unknown as Context['sessions'])

    try {
      ctx1.plugin(child => {
        ApsisMemory.apply(child, {
          memoryRootDir: memRoot,
          externalIndexRootDir: idxRoot,
          externalModelsCacheDir: modelsRoot,
          externalTraceLogFile: traceFile,
          autoDreamOnIdle: false,
          defaultSessionMemoryMode: { get: () => defaultMode } as never,
          embedding: { get: () => ({ mode: 'disabled' }) } as never,
        })
      })
      await sleep(50)

      // 1. Brand-new solo session under default='incognito'
      const incogSession = makeRealSession('solo_incog_1')
      liveSessions1.set('solo_incog_1', incogSession)
      ;(ctx1 as unknown as { emit(e: string, s: Session): void }).emit('session/created', incogSession)
      const userMsg1 = createUserMessage({
        content: [{ type: 'text', text: 'Secret note that must NEVER be dreamed' }],
        source: { kind: 'user' },
      })
      incogSession.append('user/message', userMsg1, { surfaceOp: 'append' })
      const userEv1 = incogSession.snapshotEvents().at(-1)!
      ;(ctx1 as unknown as { emit(e: string, s: Session, ev: SessionEvent): void }).emit(
        'session/event',
        incogSession,
        userEv1,
      )
      await sleep(30)

      // 2. Brand-new solo session under default='readonly'
      defaultMode = 'readonly'
      ;(ctx1 as unknown as { emit(e: string): void }).emit('loader/volatile-update')
      const roSession = makeRealSession('solo_ro_1')
      liveSessions1.set('solo_ro_1', roSession)
      ;(ctx1 as unknown as { emit(e: string, s: Session): void }).emit('session/created', roSession)
      const userMsg2 = createUserMessage({
        content: [{ type: 'text', text: 'Readonly session note that must NEVER be dreamed' }],
        source: { kind: 'user' },
      })
      roSession.append('user/message', userMsg2, { surfaceOp: 'append' })
      const userEv2 = roSession.snapshotEvents().at(-1)!
      ;(ctx1 as unknown as { emit(e: string, s: Session, ev: SessionEvent): void }).emit(
        'session/event',
        roSession,
        userEv2,
      )

      await sleep(40)

      const incogEvents = incogSession.snapshotEvents()
      const roEvents = roSession.snapshotEvents()
      persistedLogs.set('solo_incog_1', incogEvents)
      persistedLogs.set('solo_ro_1', roEvents)

      // Both session event logs MUST contain persisted `plugin:apsis-memory/session-mode` records
      const hasModeRecord = (events: readonly SessionEvent[], expected: SessionMemoryMode) =>
        events.some(ev => {
          const rec = pluginRecordOf(ev) as { type?: string; data?: { mode?: string } } | undefined
          return rec?.type === 'plugin:apsis-memory/session-mode' && rec.data?.mode === expected
        })
      expect(hasModeRecord(incogEvents, 'incognito')).toBe(true)
      expect(hasModeRecord(roEvents, 'readonly')).toBe(true)

      // Lineage file MUST also persist the locked modes
      const ledger1 = loadSessionLineageLedger(ctx1.apsisMemory.topology.sessionLineageFile)
      expect(ledger1.sessions.solo_incog_1?.mode).toBe('incognito')
      expect(ledger1.sessions.solo_ro_1?.mode).toBe('readonly')

      // Close both sessions cleanly
      liveSessions1.clear()
      ;(ctx1 as unknown as { emit(e: string, s: Session): void }).emit('session/disposed', incogSession)
      ;(ctx1 as unknown as { emit(e: string, s: Session): void }).emit('session/disposed', roSession)
    } finally {
      await ctx1.fiber.dispose()
    }

    // 3. Restart fresh host instance with global default changed back to `'write'`
    let restartDefaultMode: SessionMemoryMode = 'write'
    const ctx2 = new Context()
    const llmCalls: unknown[] = []
    ctx2.provide('sessions', {
      get: () => undefined,
      list: () => [],
    } as unknown as Context['sessions'])
    ctx2.provide('sessionPersistence', {
      async list() {
        return [...persistedLogs.keys()].map(id => ({
          header: { version: SESSION_FORMAT_VERSION, id: id as SessionId, createdAt: Date.now() },
        }))
      },
      async stat(id: SessionId) {
        return persistedLogs.has(String(id)) ? { location: { kind: 'jsonl', path: String(id) } } : undefined
      },
      async observe(id: SessionId) {
        const events = [...(persistedLogs.get(String(id)) ?? [])]
        return {
          header: { version: SESSION_FORMAT_VERSION, id, createdAt: Date.now() },
          snapshotEvents: () => events,
          [Symbol.dispose]: () => {},
        }
      },
    } as unknown as Context['sessionPersistence'])
    ctx2.provide('apsisCoreInfra' as never, {
      registerStreamTopic: vi.fn(() => () => {}),
      publishStreamTopic: vi.fn(),
      ledger: { record: vi.fn() },
      getGeneration: () => 1,
      enqueueTask: vi.fn((task: { run: (c: unknown) => Promise<unknown> }) => {
        const result = task.run({
          signal: new AbortController().signal,
          assertFresh: () => {},
          commit: <T>(fn: () => Promise<T> | T) => Promise.resolve(fn()),
        })
        return {
          id: 't1',
          scopeKey: 'global',
          expectedGeneration: 1,
          result,
          cancel: () => false,
        }
      }),
      models: {
        invokeOrganizer: vi.fn(async (req: unknown) => {
          llmCalls.push(req)
          return { text: '{"facts":[]}' }
        }),
      },
    } as never)

    try {
      ctx2.plugin(child => {
        ApsisMemory.apply(child, {
          memoryRootDir: memRoot,
          externalIndexRootDir: idxRoot,
          externalModelsCacheDir: modelsRoot,
          externalTraceLogFile: traceFile,
          autoDreamOnIdle: false,
          defaultSessionMemoryMode: { get: () => restartDefaultMode } as never,
          embedding: { get: () => ({ mode: 'disabled' }) } as never,
        })
      })
      await sleep(60)
      const mem2 = ctx2.apsisMemory

      // Offline Dreaming MUST skip both closed sessions (zero extraction & zero LLM calls)
      const dreamRes = await mem2.runDreaming({ agentId: 'default' })
      expect(dreamRes.processedSessions).toBe(0)
      expect(llmCalls).toHaveLength(0)

      // Even after changing global default back to `'write'`, old sessions stay locked to their original mode
      restartDefaultMode = 'write'
      ;(ctx2 as unknown as { emit(e: string): void }).emit('loader/volatile-update')
      expect(mem2.getSessionMode('solo_incog_1')).toBe('incognito')
      expect(mem2.getSessionMode('solo_ro_1')).toBe('readonly')
      expect(mem2.getSessionMode('brand_new_write_session')).toBe('write')
    } finally {
      await ctx2.fiber.dispose()
    }
  }, 20_000)

  it('[P1-2] skips embedding backfill while disabled, aborts multi-batch backfill on disable/reconfig, and backfills when re-enabled', async () => {
    const root = makeTempDir('apsis-mem-p1-2-')

    // Part A: unit test MemoryIndexWorkerClient.syncAllEmbeddings mid-loop cancellation via shouldContinue & configureEmbedding
    const directClient = new MemoryIndexWorkerClient('default', join(root, 'direct.sqlite'), {
      embeddingConfig: { mode: 'openai_compatible', apiBaseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k' },
    })
    let continueFlag = true
    let batchCalls = 0
    const syncSpy = vi.spyOn(directClient, 'syncEmbeddings').mockImplementation(async () => {
      batchCalls += 1
      if (batchCalls === 1) {
        continueFlag = false
      }
      return { embeddedCount: 32, totalActiveCount: 100, modelKey: 'test' }
    })
    const embeddedBeforeStop = await directClient.syncAllEmbeddings({
      batchSize: 32,
      shouldContinue: () => continueFlag,
    })
    expect(batchCalls).toBe(1)
    expect(embeddedBeforeStop).toBe(32)

    // Also verify configureEmbedding generation bump stops subsequent batches
    batchCalls = 0
    syncSpy.mockImplementation(async () => {
      batchCalls += 1
      if (batchCalls === 1) {
        await directClient.configureEmbedding({
          mode: 'openai_compatible',
          apiBaseUrl: 'http://127.0.0.1:9/v2',
          apiKey: 'k2',
        })
      }
      return { embeddedCount: 32, totalActiveCount: 100, modelKey: 'test' }
    })
    await directClient.syncAllEmbeddings({ batchSize: 32 })
    expect(batchCalls).toBe(1)
    syncSpy.mockRestore()
    await directClient.dispose()

    // Part B: live plugin volatile-update gating (disabled + remote embedding edit => zero backfill; re-enable => triggers backfill)
    const ctx = new Context()
    let enabled = true
    let embedding: MemoryEmbeddingConfig = {
      mode: 'disabled',
      localModel: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
      hfEndpoint: 'https://huggingface.co',
      apiBaseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'sk-1',
      apiModel: 'text-embedding-3-small',
    }

    const syncAllSpy = vi
      .spyOn(MemoryIndexWorkerClient.prototype, 'syncAllEmbeddings')
      .mockResolvedValue(0)
    const configureSpy = vi
      .spyOn(MemoryIndexWorkerClient.prototype, 'configureEmbedding')
      .mockResolvedValue({ modelKey: 'mock' })

    try {
      ctx.plugin(child => {
        ApsisMemory.apply(child, {
          memoryRootDir: join(root, 'memory'),
          externalIndexRootDir: join(root, 'index'),
          externalModelsCacheDir: join(root, 'models'),
          externalTraceLogFile: join(root, 'trace.jsonl'),
          enabled: { get: () => enabled } as never,
          embedding: { get: () => embedding } as never,
        })
      })
      await sleep(60)
      await ctx.apsisMemory.reconcileAgentIndex('default', false, false)

      syncAllSpy.mockClear()
      configureSpy.mockClear()

      // Disable memory AND switch to remote embedding simultaneously -> configure updates, ZERO backfill!
      enabled = false
      embedding = {
        ...embedding,
        mode: 'openai_compatible',
        apiBaseUrl: 'http://127.0.0.1:9/v1',
        apiKey: 'sk-live',
      }
      ;(ctx as unknown as { emit(e: string): void }).emit('loader/volatile-update')
      await sleep(60)

      expect(configureSpy).toHaveBeenCalledTimes(1)
      expect(syncAllSpy).toHaveBeenCalledTimes(0)

      // Flip `enabled` back to `true` -> pending backfill MUST now run!
      enabled = true
      ;(ctx as unknown as { emit(e: string): void }).emit('loader/volatile-update')
      await sleep(60)

      expect(syncAllSpy).toHaveBeenCalledTimes(1)
    } finally {
      syncAllSpy.mockRestore()
      configureSpy.mockRestore()
      await ctx.fiber.dispose()
    }
  }, 20_000)

  it('[UX-7.7a] reports remote embedding getRuntimeStatus as idle when credentials are missing on non-loopback endpoints, and ready when configured or loopback', async () => {
    const root = makeTempDir('apsis-memory-embed-status-')
    const engine = new WorkerEmbeddingEngine(join(root, 'models'))
    const savedEnv = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
    }
    delete process.env.OPENAI_API_KEY
    delete process.env.GEMINI_API_KEY
    delete process.env.GOOGLE_API_KEY
    try {
      expect(
        engine.getRuntimeStatus(
          normalizeEmbeddingConfig({ mode: 'gemini', apiModel: 'gemini-embedding-001', apiKey: '' }),
        ).state,
      ).toBe('idle')

      expect(
        engine.getRuntimeStatus(
          normalizeEmbeddingConfig({
            mode: 'openai_compatible',
            apiBaseUrl: 'https://api.openai.com/v1',
            apiModel: 'text-embedding-3-small',
            apiKey: '',
          }),
        ).state,
      ).toBe('idle')

      expect(
        engine.getRuntimeStatus(
          normalizeEmbeddingConfig({
            mode: 'openai_compatible',
            apiBaseUrl: 'http://127.0.0.1:11434/v1',
            apiModel: 'nomic-embed-text',
            apiKey: '',
          }),
        ).state,
      ).toBe('ready')

      expect(
        engine.getRuntimeStatus(
          normalizeEmbeddingConfig({
            mode: 'openai_compatible',
            apiBaseUrl: 'http://127.0.0.2:11434/v1',
            apiModel: 'nomic-embed-text',
            apiKey: '',
          }),
        ).state,
      ).toBe('ready')

      expect(
        engine.getRuntimeStatus(
          normalizeEmbeddingConfig({
            mode: 'gemini',
            apiModel: 'gemini-embedding-001',
            apiKey: 'AIza-test-key',
          }),
        ).state,
      ).toBe('ready')

      expect(
        engine.getRuntimeStatus(
          normalizeEmbeddingConfig({
            mode: 'openai_compatible',
            apiBaseUrl: 'https://api.openai.com/v1',
            apiModel: 'text-embedding-3-small',
            apiKey: 'sk-test-key',
          }),
        ).state,
      ).toBe('ready')

      // P3-03: Keyless LAN Ollama starts idle until a real embedding call succeeds, then becomes ready
      const lanCfg = normalizeEmbeddingConfig({
        mode: 'openai_compatible',
        apiBaseUrl: 'http://192.168.1.50:11434/v1',
        apiModel: 'nomic-embed-text',
        apiKey: '',
      })
      expect(engine.getRuntimeStatus(lanCfg).state).toBe('idle')
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({ data: [{ index: 0, embedding: [0.6, 0.8] }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      try {
        await engine.embedBatch(['hello'], lanCfg)
      } finally {
        fetchSpy.mockRestore()
      }
      expect(engine.getRuntimeStatus(lanCfg).state).toBe('ready')

      // R3 P2-02: Keyed Gemini success must NOT poison cache when switching back to keyless Gemini
      const keyedGem = normalizeEmbeddingConfig({
        mode: 'gemini',
        apiModel: 'gemini-embedding-001',
        apiKey: 'AIza-live-key',
      })
      const keylessGem = normalizeEmbeddingConfig({
        mode: 'gemini',
        apiModel: 'gemini-embedding-001',
        apiKey: '',
      })
      const gemFetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({ embeddings: [{ values: [0.6, 0.8] }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      try {
        await engine.embedBatch(['hello'], keyedGem)
      } finally {
        gemFetchSpy.mockRestore()
      }
      expect(engine.getRuntimeStatus(keylessGem).state).toBe('idle')
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
})
