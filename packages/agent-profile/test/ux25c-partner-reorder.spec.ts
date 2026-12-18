import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ApsisAgentProfile, { AgentProfileError, AgentProfileStore } from '../src/index.js'
import type { ApsisAgentProfileSnapshot } from '../src/types.js'

vi.mock('@deepseek-ai/dsh-client-store', () => ({
  createSnapshotStore<T>(initial: T) {
    let val = initial
    const listeners = new Set<() => void>()
    return {
      getSnapshot: () => val,
      subscribe(fn: () => void) {
        listeners.add(fn)
        return () => {
          listeners.delete(fn)
        }
      },
      set(next: T) {
        val = next
        for (const fn of [...listeners]) fn()
      },
    }
  },
}))

import { apply as applyAgentProfileClient } from '../src/client/index.js'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'

const tempDirs: string[] = []
const activeContexts: Context[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function mountProfileRuntime(dshHomeDir: string): Promise<Context> {
  const ctx = new Context()
  activeContexts.push(ctx)
  ctx.plugin(ApsisCoreInfra, {
    storageDir: join(dshHomeDir, 'storages'),
  })
  ctx.plugin(ApsisAgentProfile, {
    dshHomeDir,
    userHomeDir: dshHomeDir,
  })
  await new Promise(resolve => setTimeout(resolve, 40))
  return ctx
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (activeContexts.length > 0) {
    const c = activeContexts.pop()!
    await c.fiber.dispose().catch(() => {})
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('UX-2.5C · Partner Reordering Persistence, Concurrency & Validation', () => {
  it('1. Persists custom order (including moving default partner off slot 0) across store reloads without mutating metadata', async () => {
    const dshHome = makeTempDir('apsis-ux25c-reorder-')
    const ctx = await mountProfileRuntime(dshHome)
    const ap = ctx.apsisAgentProfile

    const guzhou = ap.createProfile({ agentId: 'guzhou', displayName: '顾舟' })
    const liora = ap.createProfile({ agentId: 'liora', displayName: '洛洛' })
    const linshu = ap.createProfile({ agentId: 'linshu', displayName: '林树' })
    const defaultBefore = ap.getProfile('default')!

    expect(ap.listProfiles().map(p => p.agentId)).toEqual(['default', 'guzhou', 'liora', 'linshu'])

    const res = ap.reorderProfiles(['liora', 'linshu', 'default', 'guzhou'])
    expect(res.agentIds).toEqual(['liora', 'linshu', 'default', 'guzhou'])
    expect(res.profiles.map(p => p.agentId)).toEqual(['liora', 'linshu', 'default', 'guzhou'])

    // Default & active identity and timestamps must remain intact.
    expect(ap.getDefaultAgentId()).toBe('default')
    expect(ap.getActiveAgentId()).toBe('default')
    expect(ap.getProfile('default')?.updatedAt).toBe(defaultBefore.updatedAt)
    expect(ap.getProfile('liora')?.updatedAt).toBe(liora.updatedAt)
    expect(ap.getProfile('guzhou')?.updatedAt).toBe(guzhou.updatedAt)
    expect(ap.getProfile('linshu')?.updatedAt).toBe(linshu.updatedAt)

    // Verify atomic disk persistence across a cold reload.
    const reloaded = new AgentProfileStore({
      dshHomeDir: dshHome,
      userHomeDir: dshHome,
    })
    expect(reloaded.listProfiles().map(p => p.agentId)).toEqual([
      'liora',
      'linshu',
      'default',
      'guzhou',
    ])
  })

  it('2. No-op reorder avoids redundant disk writes and rejects invalid / stale / duplicate / read-only requests', async () => {
    const dshHome = makeTempDir('apsis-ux25c-validate-')
    const ctx = await mountProfileRuntime(dshHome)
    const ap = ctx.apsisAgentProfile

    ap.createProfile({ agentId: 'alpha', displayName: 'Alpha' })
    ap.createProfile({ agentId: 'beta', displayName: 'Beta' })

    const profilesPath = join(dshHome, 'agents', 'profiles.json')
    const rawBefore = readFileSync(profilesPath, 'utf8')
    const noop = ap.store.reorderProfiles(['default', 'alpha', 'beta'])
    expect(noop.changed).toBe(false)
    expect(readFileSync(profilesPath, 'utf8')).toBe(rawBefore)

    // Empty / duplicate / invalid slug -> 400
    expect(() => ap.reorderProfiles([])).toThrowError(AgentProfileError)
    try {
      ap.reorderProfiles(['default', 'alpha', 'alpha'])
      expect.unreachable('should reject duplicate ids')
    } catch (err) {
      expect(err).toBeInstanceOf(AgentProfileError)
      expect((err as AgentProfileError).statusCode).toBe(400)
    }
    try {
      ap.reorderProfiles(['default', 'INVALID SLUG!', 'beta'])
      expect.unreachable('should reject invalid slug')
    } catch (err) {
      expect(err).toBeInstanceOf(AgentProfileError)
      expect((err as AgentProfileError).statusCode).toBe(400)
    }

    // Missing or unknown id (concurrent profile change) -> 409
    try {
      ap.reorderProfiles(['default', 'alpha'])
      expect.unreachable('should reject missing id')
    } catch (err) {
      expect(err).toBeInstanceOf(AgentProfileError)
      expect((err as AgentProfileError).statusCode).toBe(409)
    }
    try {
      ap.reorderProfiles(['default', 'alpha', 'ghost'])
      expect.unreachable('should reject unknown id')
    } catch (err) {
      expect(err).toBeInstanceOf(AgentProfileError)
      expect((err as AgentProfileError).statusCode).toBe(409)
    }

    // Future schema read-only store refuses reorder without touching file
    const futureHome = makeTempDir('apsis-ux25c-readonly-')
    const futureStore = new AgentProfileStore({
      dshHomeDir: futureHome,
      userHomeDir: futureHome,
    })
    futureStore.createProfile({ agentId: 'alpha', displayName: 'Alpha' })
    const futureFile = join(futureHome, 'agents', 'profiles.json')
    const parsed = JSON.parse(readFileSync(futureFile, 'utf8')) as Record<string, unknown>
    parsed.schemaVersion = 99
    writeFileSync(futureFile, JSON.stringify(parsed, null, 2), 'utf8')

    const readonlyStore = new AgentProfileStore({
      dshHomeDir: futureHome,
      userHomeDir: futureHome,
    })
    expect(() => readonlyStore.reorderProfiles(['alpha', 'default'])).toThrowError(AgentProfileError)
  })

  it('3. Enforces expectedOrder conflict detection (409), supports >256 profiles, and refuses overwriting on stale I/O cache', () => {
    const dshHome = makeTempDir('apsis-ux25c-expected-')
    const store = new AgentProfileStore({ dshHomeDir: dshHome, userHomeDir: dshHome })
    store.createProfile({ agentId: 'a', displayName: 'A' })
    store.createProfile({ agentId: 'b', displayName: 'B' })

    // Window 1 swaps first two using expectedOrder -> succeeds
    const r1 = store.reorderProfiles(['a', 'default', 'b'], {
      expectedOrder: ['default', 'a', 'b'],
    })
    expect(r1.changed).toBe(true)

    // Window 2 submits with stale expectedOrder -> 409 conflict instead of clobbering Window 1
    try {
      store.reorderProfiles(['default', 'b', 'a'], {
        expectedOrder: ['default', 'a', 'b'],
      })
      expect.unreachable('stale expectedOrder should throw 409')
    } catch (err) {
      expect(err).toBeInstanceOf(AgentProfileError)
      expect((err as AgentProfileError).statusCode).toBe(409)
    }
    expect(store.listProfiles().map(p => p.agentId)).toEqual(['a', 'default', 'b'])

    // >256 valid profiles registry can still be reordered cleanly (Codex #12)
    const bigHome = makeTempDir('apsis-ux25c-257-')
    const bigStore = new AgentProfileStore({ dshHomeDir: bigHome, userHomeDir: bigHome })
    const bigFile = join(bigHome, 'agents', 'profiles.json')
    bigStore.listProfiles()
    const now = new Date().toISOString()
    const profiles257 = [
      ...JSON.parse(readFileSync(bigFile, 'utf8')).profiles,
      ...Array.from({ length: 256 }, (_, i) => ({
        agentId: `p${String(i + 1)}`,
        displayName: `Partner ${String(i + 1)}`,
        accentColor: '#88C0D0',
        bio: '',
        personaSource: { kind: 'managed', relPath: 'SOUL.md' },
        defaultMode: 'chat',
        createdAt: now,
        updatedAt: now,
      })),
    ]
    writeFileSync(
      bigFile,
      JSON.stringify({ schemaVersion: 1, activeAgentId: 'default', profiles: profiles257 }, null, 2),
      'utf8',
    )
    const reloaded257 = new AgentProfileStore({ dshHomeDir: bigHome, userHomeDir: bigHome })
    const reversedIds = reloaded257.listProfiles().map(p => p.agentId).reverse()
    expect(reversedIds.length).toBe(257)
    const reordered257 = reloaded257.reorderProfiles(reversedIds)
    expect(reordered257.changed).toBe(true)
    expect(reordered257.agentIds[0]).toBe('p256')
    expect(reordered257.agentIds[256]).toBe('default')

    // Simulated stale cache fallback (lastBootstrappedStale = true) MUST refuse to overwrite disk (Codex #1)
    ;(store as unknown as { lastBootstrappedStale: boolean }).lastBootstrappedStale = true
    vi.spyOn(store as unknown as { ensureBootstrapped(): unknown }, 'ensureBootstrapped').mockImplementation(
      () => {
        ;(store as unknown as { lastBootstrappedStale: boolean }).lastBootstrappedStale = true
        return (store as unknown as { cachedState: unknown }).cachedState
      },
    )
    try {
      store.reorderProfiles(['default', 'a', 'b'])
      expect.unreachable('stale cache should block write')
    } catch (err) {
      expect(err).toBeInstanceOf(AgentProfileError)
      expect((err as AgentProfileError).code).toBe('APSIS_AGENT_READONLY_STORAGE')
    }
  })

  it('4. Client optimistic reorder resists stale SSE, never resurrects deleted profiles on rollback, and cancels queued POSTs on dispose', async () => {
    const makeSnap = (revision: number, ids: readonly string[]): ApsisAgentProfileSnapshot => ({
      revision,
      defaultAgentId: 'default',
      activeAgentId: 'default',
      profiles: ids.map(id => ({
        agentId: id,
        displayName: id,
        accentColor: '#88C0D0',
        bio: '',
        personaSource: { kind: 'managed', relPath: 'SOUL.md' },
        defaultMode: 'chat',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        personaStatus: { kind: 'managed', readable: true, staleCache: false, charCount: 0 },
      })),
      activeUserPersonaId: null,
      userPersonas: [],
      availablePresets: [],
      sessions: {},
      customBundleBackups: [],
      lastError: null,
    })

    const upstream = createSnapshotStore<ApsisAgentProfileSnapshot | null>(
      makeSnap(1, ['default', 'a', 'b']),
    )
    const fetchCalls: Array<{ url: string; body: unknown }> = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve
    })
    let callIdx = 0

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const parsed = init?.body ? JSON.parse(String(init.body)) : null
        fetchCalls.push({ url, body: parsed })
        callIdx += 1
        if (callIdx === 1) {
          await firstGate
          return {
            ok: false,
            status: 409,
            json: async () => ({ ok: false, error: 'conflict', code: 'APSIS_AGENT_CONFLICT' }),
          }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: { agentIds: ['b', 'default'], profiles: [] } }),
        }
      }),
    )

    let providedClient: unknown = null
    const fakeCtx = {
      get(key: string) {
        if (key === 'apsisCoreInfraClient') {
          return {
            topicStore: () => upstream,
            refresh: async () => {},
          }
        }
        return undefined
      },
      inject() {},
      provide(key: string, val: unknown) {
        if (key === 'apsisAgentProfileClient') providedClient = val
      },
      effect(fn: () => void) {
        fn()
      },
      locale: { register() {}, bind: () => (k: string) => k },
      slots: { register() {}, provideRoot() {}, inject() {} },
      configForms: {
        register() {},
        get: () => ({
          getSnapshot: () => ({}),
          subscribe: () => () => {},
          mutate: async () => {},
        }),
      },
    }

    const dispose = applyAgentProfileClient(fakeCtx as never)
    const client = providedClient as {
      store: { getSnapshot(): ApsisAgentProfileSnapshot | null }
      reorderProfiles(ids: readonly string[]): Promise<unknown>
    }

    // Start reorder #1 -> optimistic order applies immediately
    const p1 = client.reorderProfiles(['a', 'default', 'b']).catch(err => err)
    expect(client.store.getSnapshot()?.profiles.map(p => p.agentId)).toEqual(['a', 'default', 'b'])

    // While #1 is in-flight, SSE delivers deletion of `a` (revision 2: ['default', 'b'])
    upstream.set(makeSnap(2, ['default', 'b']))
    expect(client.store.getSnapshot()?.profiles.map(p => p.agentId)).toEqual(['default', 'b'])

    // When #1 fails with 409, rollback MUST NOT resurrect deleted `a` or regress revision 2 -> 1 (Codex #2)
    releaseFirst()
    const err1 = await p1
    expect(err1).toBeInstanceOf(Error)
    expect(client.store.getSnapshot()?.revision).toBe(2)
    expect(client.store.getSnapshot()?.profiles.map(p => p.agentId)).toEqual(['default', 'b'])

    // Verify queued second POST is never sent after dispose (Codex #5)
    let releaseHold!: () => void
    const holdGate = new Promise<void>(resolve => {
      releaseHold = resolve
    })
    let postCount = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        postCount += 1
        if (postCount === 1) {
          await holdGate
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: { agentIds: ['b', 'default'], profiles: [] } }),
        }
      }),
    )

    const q1 = client.reorderProfiles(['b', 'default']).catch(() => {})
    await Promise.resolve()
    await Promise.resolve()
    expect(postCount).toBe(1)
    const q2 = client.reorderProfiles(['default', 'b']).catch(err => err)
    dispose()
    releaseHold()
    await q1
    const err2 = await q2
    expect(err2).toBeInstanceOf(Error)
    expect(postCount).toBe(1)
  })
})
