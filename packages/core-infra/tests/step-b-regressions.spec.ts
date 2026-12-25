import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-store', () => ({
  createSnapshotStore<T>(initial: T) {
    let current = initial
    const listeners = new Set<() => void>()
    return {
      getSnapshot: () => current,
      set(next: T) {
        current = next
        for (const fn of [...listeners]) fn()
      },
      subscribe(fn: () => void) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    }
  },
}))

import CoreInfraPlugin, {
  APSIS_MULTIPLEX_SNAPSHOT_PATH,
  APSIS_MULTIPLEX_STREAM_PATH,
  AuxiliaryModelGateway,
  BackgroundUsageLedger,
  DailyBackgroundBudgetExceededError,
  mountCoreInfraWebRoutes,
} from '../src/index.js'
import CoreInfraClientPlugin, {
  type ApsisCoreInfraClientService,
  localeEn,
  localeZh,
} from '../src/client/index.js'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describe('Step B Core-Infra Regressions (C02, C06, C01, C04, C05, C07, C08, D2-12)', () => {
  it('[C02] preserves truncated/corrupt ledger untouched with backup + budgetUnknown, and recovers cleanly after transient read lock', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-c02-ledger-'))
    try {
      // 1. Corrupt / truncated JSON file MUST NOT be overwritten on subsequent writes
      const corruptPath = join(dir, 'corrupt-usage.json')
      const truncatedRaw = '{"totals":{"callCount":9,"totalInputTokens":999'
      writeFileSync(corruptPath, truncatedRaw, 'utf8')

      const corruptErrors: string[] = []
      const corruptLedger = new BackgroundUsageLedger({
        storageFilePath: corruptPath,
        getDailyTokenBudget: () => 200,
        onStorageError: health => corruptErrors.push(health),
      })

      expect(corruptLedger.getStorageHealth()).toBe('corrupt')
      expect(corruptLedger.isBudgetUnknown()).toBe(true)
      expect(corruptErrors).toEqual(['corrupt'])
      const snap1 = corruptLedger.getSnapshot()
      expect(snap1.storageHealth).toBe('corrupt')
      expect(snap1.budgetUnknown).toBe(true)
      expect(snap1.corruptBackupPath).toBeTruthy()
      expect(existsSync(snap1.corruptBackupPath!)).toBe(true)
      expect(readFileSync(snap1.corruptBackupPath!, 'utf8')).toBe(truncatedRaw)

      // Recording a new call while corrupt MUST keep the original truncated file intact
      corruptLedger.record({
        category: 'memory:dreaming',
        slot: 'organizer',
        provider: 'openai',
        model: 'gpt-4o-mini',
        durationMs: 12,
        status: 'ok',
        usage: { inputTokens: 10, outputTokens: 5 },
      })
      expect(readFileSync(corruptPath, 'utf8')).toBe(truncatedRaw)
      corruptLedger.dispose()

      // 2. Transient read lock (EBUSY) preserves original file and merges + restores budget once unlocked
      const lockedPath = join(dir, 'locked-usage.json')
      const seedLedger = new BackgroundUsageLedger({ storageFilePath: lockedPath })
      seedLedger.record({
        category: 'memory:dreaming',
        slot: 'organizer',
        provider: 'openai',
        model: 'gpt-4o-mini',
        durationMs: 20,
        status: 'ok',
        usage: { inputTokens: 150, outputTokens: 70 }, // 220 tokens (> 200 budget)
      })
      seedLedger.dispose()
      const seedRawBeforeLock = readFileSync(lockedPath, 'utf8')

      let locked = true
      const lockedLedger = new BackgroundUsageLedger({
        storageFilePath: lockedPath,
        getDailyTokenBudget: () => 200,
        readFileImpl: (p, enc) => {
          if (locked) {
            const err = new Error('resource busy') as NodeJS.ErrnoException
            err.code = 'EBUSY'
            throw err
          }
          return readFileSync(p, enc)
        },
      })

      expect(lockedLedger.getStorageHealth()).toBe('unreadable')
      expect(lockedLedger.isBudgetUnknown()).toBe(true)

      // Record while unreadable: must NOT overwrite original file
      lockedLedger.record({
        category: 'memory:dreaming',
        slot: 'organizer',
        provider: 'openai',
        model: 'gpt-4o-mini',
        durationMs: 10,
        status: 'ok',
        usage: { inputTokens: 30, outputTokens: 10 }, // 40 tokens
      })
      expect(readFileSync(lockedPath, 'utf8')).toBe(seedRawBeforeLock)

      // Release lock and recover -> merged total is 220 + 40 = 260, exceeding 200 budget!
      locked = false
      expect(lockedLedger.reloadFromDisk()).toBe(true)
      expect(lockedLedger.getStorageHealth()).toBe('ok')
      expect(lockedLedger.isBudgetUnknown()).toBe(false)
      expect(lockedLedger.getTodayBackgroundTokens()).toBe(260)
      expect(lockedLedger.isDailyBudgetExceeded(200)).toBe(true)
      lockedLedger.dispose()

      // Fresh instance from disk sees full merged 260 tokens
      const verified = new BackgroundUsageLedger({
        storageFilePath: lockedPath,
        getDailyTokenBudget: () => 200,
      })
      expect(verified.getTodayBackgroundTokens()).toBe(260)
      expect(verified.isDailyBudgetExceeded(200)).toBe(true)
      verified.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('[C06] prevents disposed instance in-flight model call from overwriting reloaded ledger and merges totals idempotently (220 + 120 = 340)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-c06-reload-'))

    let releaseCallA!: () => void
    const callAGate = new Promise<void>(resolve => {
      releaseCallA = resolve
    })

    const createMockLlm = (tokensToReport: number, gate?: Promise<void>) => ({
      prepareCall: async (cfg: { provider: string; model: string }) => ({
        config: cfg,
        stream: async function* () {
          if (gate) await gate
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: 'ok' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
          yield {
            type: 'usage',
            usage: { inputTokens: tokensToReport, outputTokens: 0 },
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }),
    })

    const ctxA = new Context()
    const ctxB = new Context()
    const ctxC = new Context()

    try {
      ctxA.provide('llm' as never, createMockLlm(120, callAGate) as never)
      ctxA.plugin(child => {
        CoreInfraPlugin.apply(child, {
          storageDir: dir,
          auxiliaryModel: { provider: 'openai', model: 'gpt-4o-mini' },
          dailyBackgroundTokenBudget: 200,
        })
      })
      await sleep(20)
      const coreA = ctxA.apsisCoreInfra

      // Start an independent in-flight model call on instance A (not through scheduler)
      const inFlightA = coreA.invokeAuxiliaryModel({
        category: 'memory:dreaming',
        slot: 'auxiliary',
        prompt: 'in-flight-before-reload',
      })
      await sleep(15)

      // Hot-reload: dispose instance A while call A is still in flight
      await ctxA.fiber.dispose()

      // Disposed instance A must reject any brand new model invocation
      await expect(
        coreA.invokeAuxiliaryModel({
          category: 'memory:dreaming',
          slot: 'auxiliary',
          prompt: 'must-reject-after-dispose',
        }),
      ).rejects.toThrow(/disposed/i)

      // Mount instance B on the same storageDir and record 220 tokens (exceeding budget 200)
      ctxB.provide('llm' as never, createMockLlm(220) as never)
      ctxB.plugin(child => {
        CoreInfraPlugin.apply(child, {
          storageDir: dir,
          auxiliaryModel: { provider: 'openai', model: 'gpt-4o-mini' },
          dailyBackgroundTokenBudget: 200,
        })
      })
      await sleep(20)
      const coreB = ctxB.apsisCoreInfra

      await coreB.invokeAuxiliaryModel({
        category: 'memory:dreaming',
        slot: 'auxiliary',
        prompt: 'call-on-instance-b',
      })
      expect(coreB.ledger.getTodayBackgroundTokens()).toBe(220)
      expect(coreB.isDailyBudgetExceeded()).toBe(true)

      // Now old in-flight call A finally finishes and settles 120 tokens!
      releaseCallA()
      await inFlightA

      // Both instance B's live memory and on-disk ledger MUST reflect 220 + 120 = 340
      expect(coreB.ledger.getTodayBackgroundTokens()).toBe(340)
      expect(coreB.isDailyBudgetExceeded()).toBe(true)

      await ctxB.fiber.dispose()

      // Remount instance C from disk: total must still be 340 and budget still exceeded
      ctxC.plugin(child => {
        CoreInfraPlugin.apply(child, {
          storageDir: dir,
          dailyBackgroundTokenBudget: 200,
        })
      })
      await sleep(20)
      expect(ctxC.apsisCoreInfra.ledger.getTodayBackgroundTokens()).toBe(340)
      expect(ctxC.apsisCoreInfra.isDailyBudgetExceeded()).toBe(true)
    } finally {
      releaseCallA()
      await ctxA.fiber.dispose().catch(() => {})
      await ctxB.fiber.dispose().catch(() => {})
      await ctxC.fiber.dispose().catch(() => {})
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('[C01] serializes each SSE frame once, honors backpressure + drain with latest-per-topic coalescing, and disconnects stalled subscribers', async () => {
    const handlers = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    const webServer = {
      register: (route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
        handlers.set(route.path, route.handler)
        return () => handlers.delete(route.path)
      },
    } as never

    const bridge = mountCoreInfraWebRoutes({
      webServer,
      getCoreSnapshot: () => ({ ok: true }) as never,
      getUsageRecordsPage: () => ({ offset: 0, limit: 20, total: 0, records: [] }),
      rejectUnauthorized: () => undefined,
      throttleMs: 20,
      drainTimeoutMs: 260,
      maxPendingBytes: 128 * 1024,
    })

    const createSseClient = (mode: 'fast' | 'slow' | 'stalled') => {
      const ee = new EventEmitter()
      const chunks: string[] = []
      let writeCalls = 0
      let backpressured = mode !== 'fast'
      const req = Readable.from([]) as unknown as IncomingMessage
      req.method = 'GET'
      req.url = APSIS_MULTIPLEX_STREAM_PATH
      req.headers = {}
      const res = Object.assign(ee, {
        writableEnded: false,
        destroyed: false,
        writeHead: () => res,
        flushHeaders: () => {},
        write(chunk: string) {
          writeCalls += 1
          chunks.push(String(chunk))
          return !backpressured
        },
        end() {
          res.writableEnded = true
        },
      }) as unknown as ServerResponse & EventEmitter
      handlers.get(APSIS_MULTIPLEX_STREAM_PATH)?.(req, res)
      return {
        res,
        chunks,
        getWriteCalls: () => writeCalls,
        releaseDrain() {
          backpressured = false
          ee.emit('drain')
        },
      }
    }

    try {
      let seq = 0
      const unreg = bridge.registerTopic('bp-topic', () => ({ seq, pad: 'x'.repeat(256) }))

      const fast = createSseClient('fast')
      const slow = createSseClient('slow')
      const stalled = createSseClient('stalled')

      // Slow and stalled both returned `false` on welcome frame -> drain listener attached
      expect(slow.res.listenerCount('drain')).toBe(1)
      expect(stalled.res.listenerCount('drain')).toBe(1)

      const stringifySpy = vi.spyOn(JSON, 'stringify')
      try {
        // Push 4 rapid updates across flush windows while slow/stalled are backpressured
        for (let i = 1; i <= 4; i += 1) {
          seq = i
          bridge.publishTopic('bp-topic')
          await sleep(30)
        }
        // Each flush serializes ONCE across all 3 subscribers (4 flushes -> 4 stringify calls, NOT 12)
        expect(stringifySpy.mock.calls.length).toBe(4)
      } finally {
        stringifySpy.mockRestore()
      }

      // Fast received all 4 topic frames; slow did NOT receive uncontrolled writes while backpressured
      expect(fast.chunks.filter(c => c.includes('"topic":"bp-topic"')).length).toBe(4)
      expect(slow.getWriteCalls()).toBe(1) // Only welcome frame written while draining

      // Release drain on slow client: receives ONLY the latest coalesced snapshot (seq: 4)
      slow.releaseDrain()
      const slowTopicChunks = slow.chunks.filter(c => c.includes('"topic":"bp-topic"'))
      expect(slowTopicChunks).toHaveLength(1)
      expect(slowTopicChunks[0]).toContain('"seq":4')
      expect(slow.res.listenerCount('drain')).toBe(0)

      // Stalled client times out after drainTimeoutMs, gets ended cleanly with all listeners removed
      await sleep(220)
      expect(stalled.res.writableEnded).toBe(true)
      expect(stalled.res.listenerCount('drain')).toBe(0)
      expect(fast.res.writableEnded).toBe(false)

      // C07 server-side: unregistering topic emits a versioned `topic-removed` frame with instanceId & producerId
      unreg()
      await sleep(40)
      const removedChunk = fast.chunks.find(c => c.includes('"type":"topic-removed"'))
      expect(removedChunk).toBeDefined()
      const removedFrame = JSON.parse(removedChunk!.replace(/^data:\s*/, '').trim()) as {
        type: string
        topic: string
        revision: number
        instanceId?: string
        producerId?: string
      }
      expect(removedFrame.type).toBe('topic-removed')
      expect(removedFrame.topic).toBe('bp-topic')
      expect(removedFrame.revision).toBeGreaterThan(4)
      expect(removedFrame.instanceId).toBe(bridge.instanceId)
      expect(typeof removedFrame.producerId).toBe('string')
    } finally {
      bridge.dispose()
    }
  })

  it('[C04/C05/C07] skips redundant GETs after welcome, resets watermarks on instanceId change, rejects stale fetches, and tracks topic removal/unavailability', async () => {
    const origEventSource = (globalThis as { EventSource?: unknown }).EventSource
    const origFetch = globalThis.fetch

    class FakeEventSource {
      static instances: FakeEventSource[] = []
      onmessage: ((ev: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      closed = false
      constructor(public readonly url: string) {
        FakeEventSource.instances.push(this)
      }
      emitMessage(frame: unknown): void {
        this.onmessage?.({ data: JSON.stringify(frame) })
      }
      emitError(): void {
        this.onerror?.()
      }
      close(): void {
        this.closed = true
      }
    }

    const fetchedUrls: string[] = []
    let releaseStaleFetch!: (resp: Response) => void
    let holdTopicFetch = false

    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      fetchedUrls.push(url)
      if (holdTopicFetch && url.includes('topic=stale-topic')) {
        return await new Promise<Response>(resolve => {
          releaseStaleFetch = resolve
        })
      }
      if (url.includes('topic=missing-404')) {
        return new Response(JSON.stringify({ instanceId: 'host-v1', error: 'Unknown' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('topic=lazy-missing')) {
        return new Response(
          JSON.stringify({
            instanceId: 'host-v1',
            producerId: 'p-lazy-1',
            revision: 3,
            data: { loaded: true },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ instanceId: 'host-v1', topics: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    ;(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource
    globalThis.fetch = fakeFetch as unknown as typeof fetch

    const ctx = new Context()
    let disposeClient: (() => void) | undefined
    try {
      ctx.provide('slots' as never, {
        provideRoot: () => {},
        inject: () => () => {},
        register: () => () => {},
      } as never)
      ctx.provide('locale' as never, {
        register: () => () => {},
        bind: () => (k: string) => k,
      } as never)
      ctx.provide('configForms' as never, {
        get: () => ({
          subscribe: () => () => {},
          getSnapshot: () => ({ status: 'ready', writable: true, value: {} }),
          set: async () => true,
        }),
      } as never)
      ctx.provide('remote' as never, {} as never)

      disposeClient = CoreInfraClientPlugin.apply(ctx)
      const client = (ctx as unknown as { get(k: string): ApsisCoreInfraClientService }).get(
        'apsisCoreInfraClient',
      )

      // Before welcome frame: only 1 bootstrap GET for `core-infra`
      const fetchesBeforeWelcome = fetchedUrls.filter(u => u.startsWith('/api/apsis/snapshot')).length
      expect(fetchesBeforeWelcome).toBe(1)

      const es = FakeEventSource.instances[0]!
      // C04: Welcome carries 9 topics -> MUST NOT trigger any extra GETs!
      const nineTopics: Record<string, { revision: number; producerId: string; data: unknown }> = {}
      for (let i = 1; i <= 9; i += 1) {
        nineTopics[`topic-${i}`] = { revision: 10, producerId: `p-${i}`, data: { v: 10, idx: i } }
      }
      es.emitMessage({ type: 'welcome', instanceId: 'host-v1', topics: nineTopics })

      const afterWelcomeCount = fetchedUrls.filter(u => u.startsWith('/api/apsis/snapshot')).length
      expect(afterWelcomeCount).toBe(fetchesBeforeWelcome)

      // Subscribing to all 9 already-populated topics MUST NOT issue additional GETs
      for (let i = 1; i <= 9; i += 1) {
        const s = client.topicStore<{ v: number }>(`topic-${i}`)
        expect(s.getSnapshot()?.v).toBe(10)
        expect(client.getTopicStatus?.(`topic-${i}`)).toBe('ready')
      }
      expect(fetchedUrls.filter(u => u.startsWith('/api/apsis/snapshot')).length).toBe(
        fetchesBeforeWelcome,
      )

      // C04: Subscribing to an absent topic cold-fetches once and coalesces concurrent calls
      const lazyStore1 = client.topicStore<{ loaded: boolean }>('lazy-missing')
      const lazyStore2 = client.topicStore<{ loaded: boolean }>('lazy-missing')
      expect(lazyStore1).toBe(lazyStore2)
      await sleep(15)
      expect(fetchedUrls.filter(u => u.includes('topic=lazy-missing'))).toHaveLength(1)
      expect(lazyStore1.getSnapshot()?.loaded).toBe(true)

      // C07: 404 topic transitions to `'unavailable'` (distinct from `'loading'` and `'disconnected'`)
      client.topicStore('missing-404')
      await sleep(15)
      expect(client.getTopicStatus?.('missing-404')).toBe('unavailable')

      // C07: `topic-removed` frame clears stale snapshot and marks `'unavailable'`
      const t1Store = client.topicStore<{ v: number }>('topic-1')
      expect(t1Store.getSnapshot()?.v).toBe(10)
      es.emitMessage({
        type: 'topic-removed',
        instanceId: 'host-v1',
        producerId: 'p-1',
        topic: 'topic-1',
        revision: 11,
      })
      expect(t1Store.getSnapshot()).toBeNull()
      expect(client.getTopicStatus?.('topic-1')).toBe('unavailable')

      // C05: Same instanceId keeps monotonic revision watermark (older rev 5 ignored)
      const t2Store = client.topicStore<{ v: number }>('topic-2')
      es.emitMessage({
        type: 'topic',
        instanceId: 'host-v1',
        producerId: 'p-2',
        topic: 'topic-2',
        revision: 5,
        data: { v: 5 },
      })
      expect(t2Store.getSnapshot()?.v).toBe(10)

      // C05: Stale HTTP GET started during host-v1 must be rejected after host-v2 arrives
      holdTopicFetch = true
      const staleStore = client.topicStore<{ v: number }>('stale-topic')
      await sleep(10)

      const observedInstanceChanges: string[] = []
      client.subscribeInstanceChange?.(id => observedInstanceChanges.push(id))

      // C07: Temporary disconnect marks ready topics `'disconnected'` while keeping cached data
      es.emitError()
      expect(client.getTopicStatus?.('topic-2')).toBe('disconnected')
      expect(t2Store.getSnapshot()?.v).toBe(10)

      // C05: New host instance (`host-v2`) restarts revisions at 1 -> accepted, old watermark cleared!
      // Also `topic-3` is absent from host-v2 welcome manifest -> cleared to `'unavailable'`.
      const t3Store = client.topicStore<{ v: number }>('topic-3')
      expect(t3Store.getSnapshot()?.v).toBe(10)

      es.onmessage = null // simulate reconnect creating new EventSource below
      // Trigger reconnect timer manually or directly deliver on current ES before close
      const es2 = new FakeEventSource('/api/apsis/stream')
      void es2
      // Re-open stream via new connection by advancing timer is slow (2500ms); test host-v2 via refreshAll
      fakeFetch.mockImplementationOnce(async () =>
        new Response(
          JSON.stringify({
            instanceId: 'host-v2',
            topics: {
              'topic-2': { revision: 1, producerId: 'p-2-new', data: { v: 1 } },
              'stale-topic': { revision: 1, producerId: 'p-stale-new', data: { v: 99 } },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      await client.refresh()

      expect(observedInstanceChanges).toEqual(['host-v2'])
      expect(client.getInstanceId?.()).toBe('host-v2')
      expect(t2Store.getSnapshot()?.v).toBe(1)
      expect(client.getTopicStatus?.('topic-2')).toBe('ready')
      expect(t3Store.getSnapshot()).toBeNull()
      expect(client.getTopicStatus?.('topic-3')).toBe('unavailable')
      expect(staleStore.getSnapshot()?.v).toBe(99)

      // Release stale host-v1 HTTP GET with higher revision 50 -> MUST be discarded!
      releaseStaleFetch(
        new Response(
          JSON.stringify({
            instanceId: 'host-v1',
            revision: 50,
            data: { v: 50 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      await sleep(15)
      expect(staleStore.getSnapshot()?.v).toBe(99)
    } finally {
      disposeClient?.()
      await ctx.fiber.dispose().catch(() => {})
      ;(globalThis as { EventSource?: unknown }).EventSource = origEventSource
      globalThis.fetch = origFetch
    }
  })

  it('[C08/D2-12] removes dead UX-7 locale keys, keeps zh/en symmetric, and disables controls when native settings form is read-only/unavailable', async () => {
    // D2-12: verify dead keys are gone and zh/en keys remain 100% symmetric
    const zhKeys = Object.keys(localeZh).sort()
    const enKeys = Object.keys(localeEn).sort()
    expect(zhKeys).toEqual(enKeys)
    for (const deadKey of ['organizerLabel', 'organizerHint', 'judgeLabel', 'judgeHint']) {
      expect(zhKeys).not.toContain(deadKey)
    }

    // C08: verify CoreInfraSettingsPanel renders disabled controls + read-only notice when form is unavailable/not writable
    const origEventSource = (globalThis as { EventSource?: unknown }).EventSource
    const origFetch = globalThis.fetch
    ;(globalThis as { EventSource?: unknown }).EventSource = undefined
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch

    let registeredPanel: React.FC<{ readonly close?: () => void }> | undefined
    const ctx = new Context()
    let disposeClient: (() => void) | undefined
    try {
      ctx.provide('slots' as never, {
        provideRoot: () => {},
        inject: (_slotName: string, cb: () => () => void) => cb(),
        register: (meta: { id?: string }, component: React.FC) => {
          if (meta?.id === 'apsis-core-infra') {
            registeredPanel = component
          }
          return () => {}
        },
      } as never)
      ctx.provide('locale' as never, {
        register: () => () => {},
        bind: () => (k: keyof typeof localeZh) => localeZh[k] ?? String(k),
      } as never)
      ctx.provide('configForms' as never, {
        get: () => ({
          subscribe: () => () => {},
          getSnapshot: () => ({ status: 'unavailable', writable: false, value: {} }),
          set: async () => false,
          mutate: async () => false,
        }),
      } as never)
      ctx.provide('remote' as never, {} as never)

      disposeClient = CoreInfraClientPlugin.apply(ctx)
      expect(registeredPanel).toBeDefined()
      const html = renderToStaticMarkup(React.createElement(registeredPanel!))
      expect(html).toContain(localeZh.settingsReadOnlyNotice)
      expect(html).toContain('disabled=""')
    } finally {
      disposeClient?.()
      await ctx.fiber.dispose().catch(() => {})
      ;(globalThis as { EventSource?: unknown }).EventSource = origEventSource
      globalThis.fetch = origFetch
    }
  })

  it('[#14 C02/C06] never drops >200 pending records under read lock and flushes pending sidecar on dispose with idempotent recovery + cleanup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-c02-pending-sidecar-'))
    try {
      // Part A: 201 new records recorded while main ledger is read-locked MUST ALL survive recovery
      // while UI `recentRecords` remains capped at 200!
      const lock201Path = join(dir, 'usage-201.json')
      const seed201 = new BackgroundUsageLedger({ storageFilePath: lock201Path })
      seed201.record({
        category: 'memory:dreaming',
        slot: 'organizer',
        provider: 'openai',
        model: 'gpt-4o-mini',
        durationMs: 10,
        status: 'ok',
        usage: { inputTokens: 150, outputTokens: 70 }, // 220 tokens
      })
      seed201.dispose()
      const seed201Raw = readFileSync(lock201Path, 'utf8')

      let locked201 = true
      const ledger201 = new BackgroundUsageLedger({
        storageFilePath: lock201Path,
        readFileImpl: (p, enc) => {
          if (locked201) {
            const err = new Error('EBUSY simulated read lock') as NodeJS.ErrnoException
            err.code = 'EBUSY'
            throw err
          }
          return readFileSync(p, enc)
        },
      })
      expect(ledger201.getStorageHealth()).toBe('unreadable')

      for (let i = 0; i < 201; i += 1) {
        ledger201.record({
          category: 'memory:dreaming',
          slot: 'organizer',
          provider: 'openai',
          model: 'gpt-4o-mini',
          durationMs: 5,
          status: 'ok',
          usage: { inputTokens: 7, outputTokens: 3 }, // 10 tokens each -> 2010 total
        })
      }
      // Main file untouched while locked; UI page stays bounded at 200
      expect(readFileSync(lock201Path, 'utf8')).toBe(seed201Raw)
      expect(ledger201.getRecordsPage(0, 200).total).toBe(200)

      locked201 = false
      expect(ledger201.reloadFromDisk()).toBe(true)
      expect(ledger201.getStorageHealth()).toBe('ok')
      expect(ledger201.getSnapshot().totals.callCount).toBe(202)
      expect(ledger201.getTodayBackgroundTokens()).toBe(220 + 2010)
      expect(ledger201.getRecordsPage(0, 200).total).toBe(200)
      ledger201.dispose()

      const reopened201 = new BackgroundUsageLedger({ storageFilePath: lock201Path })
      expect(reopened201.getSnapshot().totals.callCount).toBe(202)
      expect(reopened201.getTodayBackgroundTokens()).toBe(220 + 2010)
      reopened201.dispose()

      // Part B: Unload (`dispose()`) while main ledger is STILL locked writes a pending sidecar
      // and preserves all 40 tokens + >200-record batches cleanly on next normal boot!
      const disposeLockPath = join(dir, 'usage-dispose-lock.json')
      const seedDispose = new BackgroundUsageLedger({ storageFilePath: disposeLockPath })
      seedDispose.record({
        category: 'memory:dreaming',
        slot: 'organizer',
        provider: 'openai',
        model: 'gpt-4o-mini',
        durationMs: 10,
        status: 'ok',
        usage: { inputTokens: 150, outputTokens: 70 }, // 220 tokens
      })
      seedDispose.dispose()
      const seedDisposeRaw = readFileSync(disposeLockPath, 'utf8')

      const lockedOnDispose = new BackgroundUsageLedger({
        storageFilePath: disposeLockPath,
        readFileImpl: () => {
          const err = new Error('EBUSY locked until unload') as NodeJS.ErrnoException
          err.code = 'EBUSY'
          throw err
        },
      })
      expect(lockedOnDispose.getStorageHealth()).toBe('unreadable')
      lockedOnDispose.record({
        category: 'memory:dreaming',
        slot: 'organizer',
        provider: 'openai',
        model: 'gpt-4o-mini',
        durationMs: 10,
        status: 'ok',
        usage: { inputTokens: 30, outputTokens: 10 }, // 40 tokens
      })
      // Dispose while main ledger is STILL unreadable -> must spill to pending sidecar without modifying main file
      lockedOnDispose.dispose()
      expect(readFileSync(disposeLockPath, 'utf8')).toBe(seedDisposeRaw)
      const sidecarsAfterDispose = readdirSync(dir).filter(f =>
        f.startsWith('usage-dispose-lock.json.pending.'),
      )
      expect(sidecarsAfterDispose).toHaveLength(1)

      // Next normal startup auto-merges sidecar idempotently (220 + 40 = 260) and cleans up sidecar
      const recovered = new BackgroundUsageLedger({ storageFilePath: disposeLockPath })
      expect(recovered.getStorageHealth()).toBe('ok')
      expect(recovered.getSnapshot().totals.callCount).toBe(2)
      expect(recovered.getTodayBackgroundTokens()).toBe(260)
      expect(
        readdirSync(dir).filter(f => f.startsWith('usage-dispose-lock.json.pending.')),
      ).toHaveLength(0)
      recovered.dispose()

      // Third boot confirms exact 260 tokens (zero double-counting)
      const third = new BackgroundUsageLedger({ storageFilePath: disposeLockPath })
      expect(third.getSnapshot().totals.callCount).toBe(2)
      expect(third.getTodayBackgroundTokens()).toBe(260)
      third.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('[#15 C02] transitions nested corrupt JSON (e.g. {"recentRecords":[null]}) into corrupt protection and blocks budgeted calls when budgetUnknown is true', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-c02-nested-corrupt-'))
    try {
      const malformedCases = [
        { name: 'null-record', body: '{"recentRecords":[null]}' },
        { name: 'bad-totals', body: '{"totals":{"callCount":"nan"}}' },
        { name: 'bad-daily-usage', body: '{"dailyUsage":{"date":123,"totalTokens":50}}' },
        { name: 'null-category', body: '{"byCategory":{"memory:dreaming":null}}' },
        { name: 'array-model', body: '{"byModel":{"openai/gpt-4o":[]}}' },
        { name: 'bad-bydate-nested', body: '{"byDate":{"2026-12-26":{"byModel":null}}}' },
      ]

      const fakeLlm = {
        prepareCall: async (cfg: { provider: string; model: string }) => ({
          config: cfg,
          stream: async function* () {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
            yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      }

      for (const tc of malformedCases) {
        const filePath = join(dir, `${tc.name}.json`)
        writeFileSync(filePath, tc.body, 'utf8')

        const ledger = new BackgroundUsageLedger({
          storageFilePath: filePath,
          getDailyTokenBudget: () => 500,
          getDailyForegroundTokenBudget: () => 500,
        })
        expect(ledger.getStorageHealth(), tc.name).toBe('corrupt')
        expect(ledger.isBudgetUnknown(), tc.name).toBe(true)
        expect(ledger.getSnapshot().budgetUnknown, tc.name).toBe(true)
        expect(ledger.getCorruptBackupPath(), tc.name).toBeTruthy()
        expect(existsSync(ledger.getCorruptBackupPath()!), tc.name).toBe(true)
        expect(readFileSync(filePath, 'utf8'), tc.name).toBe(tc.body)

        // Budget enabled (> 0) -> conservatively blocked! Budget disabled (0) -> allowed!
        expect(ledger.isDailyBackgroundBudgetExceeded(500), tc.name).toBe(true)
        expect(ledger.isDailyForegroundBudgetExceeded(500), tc.name).toBe(true)
        expect(ledger.isDailyBackgroundBudgetExceeded(0), tc.name).toBe(false)
        expect(ledger.isDailyForegroundBudgetExceeded(0), tc.name).toBe(false)

        if (tc.name === 'null-record') {
          const gw = new AuxiliaryModelGateway({
            getConfiguredSlot: () => ({ provider: 'openai', model: 'gpt-4o-mini' }),
            getDefaultModelFallback: () => null,
            getLlmRuntime: () => fakeLlm as never,
            getDailyTokenBudget: () => 500,
            getDailyForegroundTokenBudget: () => 500,
            ledger,
          })
          await expect(
            gw.invoke({ category: 'memory:dreaming', slot: 'organizer', prompt: 'unattended bg' }),
          ).rejects.toMatchObject({
            name: DailyBackgroundBudgetExceededError.name,
            budgetClass: 'background',
            budgetUnknown: true,
          })
          await expect(
            gw.invoke({ category: 'web:grounding', slot: 'organizer', prompt: 'capped fg' }),
          ).rejects.toMatchObject({
            name: DailyBackgroundBudgetExceededError.name,
            budgetClass: 'foreground',
            budgetUnknown: true,
          })
          // Explicit user-confirmed bypass still succeeds
          const bypassed = await gw.invoke({
            category: 'memory:self-cognition',
            slot: 'organizer',
            prompt: 'manual bypass',
            bypassDailyBudget: true,
          })
          expect(bypassed.text).toBe('ok')
          await gw.dispose()
        }
        ledger.dispose()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('[P2 C05/C07] discards stale same-host old-producer GET (rev 4) after new-producer SSE (rev 5) and protects registerStreamTopic from stale disposer', async () => {
    // Part 1: Client same-host old-producer GET (rev 4) must NOT overwrite newer producer SSE (rev 5)
    const origEventSource = (globalThis as { EventSource?: unknown }).EventSource
    const origFetch = globalThis.fetch

    class FakeEventSource {
      static instances: FakeEventSource[] = []
      onmessage: ((ev: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      constructor(public readonly url: string) {
        FakeEventSource.instances.push(this)
      }
      emitMessage(frame: unknown): void {
        this.onmessage?.({ data: JSON.stringify(frame) })
      }
      close(): void {}
    }

    let releaseSingleTopicGet!: (resp: Response) => void
    let releaseFullSnapshotGet!: (resp: Response) => void
    let holdNextFullSnapshot = false
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('topic=race-topic')) {
        return await new Promise<Response>(resolve => {
          releaseSingleTopicGet = resolve
        })
      }
      if (holdNextFullSnapshot && url === '/api/apsis/snapshot') {
        holdNextFullSnapshot = false
        return await new Promise<Response>(resolve => {
          releaseFullSnapshotGet = resolve
        })
      }
      return new Response(JSON.stringify({ instanceId: 'host-same', topics: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    ;(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource
    globalThis.fetch = fakeFetch as unknown as typeof fetch

    const clientCtx = new Context()
    let disposeClient: (() => void) | undefined
    try {
      clientCtx.provide('slots' as never, {
        provideRoot: () => {},
        inject: () => () => {},
        register: () => () => {},
      } as never)
      clientCtx.provide('locale' as never, {
        register: () => () => {},
        bind: () => (k: string) => k,
      } as never)
      clientCtx.provide('configForms' as never, {
        get: () => ({
          subscribe: () => () => {},
          getSnapshot: () => ({ status: 'ready', writable: true, value: {} }),
          set: async () => true,
        }),
      } as never)
      clientCtx.provide('remote' as never, {} as never)

      disposeClient = CoreInfraClientPlugin.apply(clientCtx)
      const client = (clientCtx as unknown as { get(k: string): ApsisCoreInfraClientService }).get(
        'apsisCoreInfraClient',
      )
      const es = FakeEventSource.instances[0]!

      // Initial welcome on host-same with producer-old at rev 4
      es.emitMessage({
        type: 'welcome',
        instanceId: 'host-same',
        topics: {
          'race-topic': { revision: 4, producerId: 'prod-old', data: { ver: 'old-4' } },
        },
      })
      const raceStore = client.topicStore<{ ver: string }>('race-topic')
      expect(raceStore.getSnapshot()?.ver).toBe('old-4')

      let resetCount = 0
      client.subscribeTopicReset?.('race-topic', () => {
        resetCount += 1
      })

      // Start an explicit topic GET and a full snapshot GET while host-same is still on prod-old rev 4
      const pendingSingleRefresh = client.refresh('race-topic')
      holdNextFullSnapshot = true
      const pendingFullRefresh = client.refresh()
      await sleep(10)

      // Before either GET returns, topic remounts on SAME host with prod-new rev 5 via SSE
      // AND a brand new topic `fresh-sse-topic` arrives via SSE!
      es.emitMessage({
        type: 'topic',
        instanceId: 'host-same',
        producerId: 'prod-new',
        topic: 'race-topic',
        revision: 5,
        data: { ver: 'new-5' },
      })
      es.emitMessage({
        type: 'topic',
        instanceId: 'host-same',
        producerId: 'prod-fresh',
        topic: 'fresh-sse-topic',
        revision: 1,
        data: { alive: true },
      })
      expect(raceStore.getSnapshot()?.ver).toBe('new-5')
      expect(resetCount).toBe(1) // Legitimate prod-old -> prod-new switch incremented reset once

      // Release stale single-topic GET from prod-old rev 4 -> MUST be discarded!
      releaseSingleTopicGet(
        new Response(
          JSON.stringify({
            instanceId: 'host-same',
            producerId: 'prod-old',
            revision: 4,
            data: { ver: 'old-4-late-single' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      await pendingSingleRefresh
      expect(raceStore.getSnapshot()?.ver).toBe('new-5')
      expect(resetCount).toBe(1)

      // Release stale full-snapshot GET from prod-old rev 4 (without fresh-sse-topic) -> MUST NOT regress or wipe fresh topic!
      releaseFullSnapshotGet(
        new Response(
          JSON.stringify({
            instanceId: 'host-same',
            topics: {
              'race-topic': {
                revision: 4,
                producerId: 'prod-old',
                data: { ver: 'old-4-late-full' },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      await pendingFullRefresh
      expect(raceStore.getSnapshot()?.ver).toBe('new-5')
      expect(resetCount).toBe(1)
      expect(client.topicStore<{ alive: boolean }>('fresh-sse-topic').getSnapshot()?.alive).toBe(
        true,
      )
      expect(client.getTopicStatus?.('fresh-sse-topic')).toBe('ready')
    } finally {
      disposeClient?.()
      await clientCtx.fiber.dispose().catch(() => {})
      ;(globalThis as { EventSource?: unknown }).EventSource = origEventSource
      globalThis.fetch = origFetch
    }

    // Part 2: Host `registerStreamTopic` stale disposer MUST NOT unregister a newly mounted producer
    const dir = mkdtempSync(join(tmpdir(), 'apsis-c07-register-topic-'))
    const hostCtx = new Context()
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    try {
      hostCtx.provide('connection' as never, { requestRejection: () => undefined } as never)
      hostCtx.provide('webServer' as never, {
        register: (route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
          routes.set(route.path, route.handler)
          return () => routes.delete(route.path)
        },
      } as never)
      hostCtx.plugin(child => {
        CoreInfraPlugin.apply(child, { storageDir: dir })
      })
      await sleep(25)

      const core = hostCtx.apsisCoreInfra
      const readTopicSnapshot = (topic: string) => {
        const handler = routes.get(APSIS_MULTIPLEX_SNAPSHOT_PATH)!
        let status = 0
        let body = ''
        const req = {
          method: 'GET',
          url: `${APSIS_MULTIPLEX_SNAPSHOT_PATH}?topic=${encodeURIComponent(topic)}`,
          headers: {},
        } as IncomingMessage
        const res = {
          writeHead(code: number) {
            status = code
            return res
          },
          end(chunk?: string) {
            if (chunk) body += chunk
          },
        } as unknown as ServerResponse
        handler(req, res)
        return { status, body: body ? (JSON.parse(body) as Record<string, unknown>) : null }
      }

      // Mount producer 1, remount producer 2 BEFORE producer 1 disposes, then run stale dispose1()
      const dispose1 = core.registerStreamTopic('rebind-topic', () => ({ owner: 'v1' }))
      const dispose2 = core.registerStreamTopic('rebind-topic', () => ({ owner: 'v2' }))
      dispose1()

      const snapAfterStaleDispose = readTopicSnapshot('rebind-topic')
      expect(snapAfterStaleDispose.status).toBe(200)
      expect(snapAfterStaleDispose.body?.data).toEqual({ owner: 'v2' })

      // Calling current owner's dispose2() actually removes the topic
      dispose2()
      const snapAfterOwnerDispose = readTopicSnapshot('rebind-topic')
      expect(snapAfterOwnerDispose.status).toBe(404)
    } finally {
      await hostCtx.fiber.dispose().catch(() => {})
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
