import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { upsertSessionLineageEntry } from '../src/governance.js'
import ApsisMemory, { createMemoryTopology } from '../src/index.js'

const sandboxes: string[] = []

function makeSandbox(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `apsis-mem-cold-snap-${label}-`))
  sandboxes.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of sandboxes) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore transient cleanup lock errors on Windows
    }
  }
})

async function bootMemoryOnly(root: string) {
  const ctx = new Context()
  ctx.plugin(ApsisCoreInfra, {
    storageDir: join(root, 'infra'),
    yieldCooldownMs: 0,
  })
  ctx.plugin(ApsisMemory, {
    memoryRootDir: join(root, 'memory'),
    externalIndexRootDir: join(root, 'cache', 'memory-index'),
    externalModelsCacheDir: join(root, 'cache', 'models'),
    externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
    defaultAgentId: 'main',
    embedding: { mode: 'disabled' },
    autoDreamOnIdle: false,
  } as any)
  await new Promise<void>(resolve => setTimeout(resolve, 40))
  return { ctx, mem: ctx.apsisMemory }
}

describe('buildSnapshot cold lineage session-mode backfill (#3/#4)', () => {
  it('exposes persisted cold incognito, pending-delete incognito, fork_readonly, and group sessions in getSnapshot()', async () => {
    const root = makeSandbox('cold-restart')
    const topology = createMemoryTopology({
      memoryRootDir: join(root, 'memory'),
      externalIndexRootDir: join(root, 'cache', 'memory-index'),
      externalModelsCacheDir: join(root, 'cache', 'models'),
      externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
    })
    mkdirSync(dirname(topology.sessionLineageFile), { recursive: true })

    // Seed persisted lineage BEFORE booting memory plugin (hot in-memory maps start empty)
    upsertSessionLineageEntry(topology.sessionLineageFile, 'cold-incog', {
      agentId: 'main',
      mode: 'incognito',
      modeReason: 'user',
    })
    upsertSessionLineageEntry(topology.sessionLineageFile, 'cold-del-incog', {
      agentId: 'main',
      mode: 'incognito',
      modeReason: 'user',
      pendingDelete: {
        primaryAgentId: 'main',
        affectedAgentIds: ['main'],
        cascadedSessionIds: ['cold-del-incog'],
      },
    })
    upsertSessionLineageEntry(topology.sessionLineageFile, 'cold-fork', {
      agentId: 'main',
      mode: 'readonly',
      modeReason: 'fork_readonly',
      isSeededFork: true,
    })
    upsertSessionLineageEntry(topology.sessionLineageFile, 'cold-group-incog', {
      agentId: 'main',
      mode: 'incognito',
      modeReason: 'user',
      isGroupSession: true,
    })
    upsertSessionLineageEntry(topology.sessionLineageFile, 'cold-group-default', {
      agentId: 'main',
      isGroupSession: true,
    })

    const { ctx, mem } = await bootMemoryOnly(root)
    try {
      const snap = mem.getSnapshot()

      expect(snap.sessionModes['cold-incog']).toBe('incognito')
      expect(snap.sessionModeReasons?.['cold-incog']).toBe('user')

      expect(snap.sessionModes['cold-del-incog']).toBe('incognito')
      expect(snap.sessionModeReasons?.['cold-del-incog']).toBe('user')
      expect(snap.pendingDeleteSessionIds).toContain('cold-del-incog')

      expect(snap.sessionModes['cold-fork']).toBe('readonly')
      expect(snap.sessionModeReasons?.['cold-fork']).toBe('fork_readonly')

      expect(snap.sessionModes['cold-group-incog']).toBe('incognito')
      expect(snap.sessionModes['cold-group-default']).toBe('readonly')
      expect(snap.sessionModeReasons?.['cold-group-default']).toBe('group')

      // Verify exact parity with getSessionMode()
      expect(mem.getSessionMode('cold-incog')).toBe('incognito')
      expect(mem.getSessionMode('cold-del-incog')).toBe('incognito')
      expect(mem.getSessionMode('cold-fork')).toBe('readonly')
      expect(mem.getSessionMode('cold-group-incog')).toBe('incognito')
      expect(mem.getSessionMode('cold-group-default')).toBe('readonly')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('retains cold incognito and pending-delete incognito modes in snapshot after hot-map LRU eviction', async () => {
    const root = makeSandbox('hot-eviction')
    const { ctx, mem } = await bootMemoryOnly(root)
    try {
      mem.setSessionMode('evicted-incog', 'incognito')
      mem.setSessionMode('evicted-del-incog', 'incognito')
      upsertSessionLineageEntry(mem.topology.sessionLineageFile, 'evicted-del-incog', {
        agentId: 'main',
        mode: 'incognito',
        modeReason: 'user',
        pendingDelete: {
          primaryAgentId: 'main',
          affectedAgentIds: ['main'],
          cascadedSessionIds: ['evicted-del-incog'],
        },
      })

      // Push >64 non-live sessions through setSessionMode to evict the two incognito sessions from hot LRU map
      for (let i = 0; i < 72; i += 1) {
        mem.setSessionMode(`churn-${String(i)}`, 'readonly')
      }

      const snap = mem.getSnapshot()
      expect(snap.sessionModes['evicted-incog']).toBe('incognito')
      expect(snap.sessionModeReasons?.['evicted-incog']).toBe('user')

      expect(snap.sessionModes['evicted-del-incog']).toBe('incognito')
      expect(snap.pendingDeleteSessionIds).toContain('evicted-del-incog')
      expect(mem.getSessionMode('evicted-incog')).toBe('incognito')
      expect(mem.getSessionMode('evicted-del-incog')).toBe('incognito')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
