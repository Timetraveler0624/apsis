import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, type SessionId } from '@deepseek-ai/dsh-session'
import {
  appendPluginRecord,
  createStoreSession,
  MemorySessionDataService,
  SessionStore,
} from './_dsh-session-helper.js'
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
      expect(snap.forkSessionIds).toEqual(['cold-fork'])

      expect(snap.sessionModes['cold-group-incog']).toBe('incognito')
      expect(snap.sessionModeReasons?.['cold-group-incog']).toBe('user')
      expect(snap.sessionModes['cold-group-default']).toBe('readonly')
      expect(snap.sessionModeReasons?.['cold-group-default']).toBe('group')

      // P2-08: Durable groupSessionIds exposes BOTH incognito and readonly groups while excluding solo/fork sessions
      expect(snap.groupSessionIds).toEqual(['cold-group-default', 'cold-group-incog'])
      expect(snap.groupSessionIds).not.toContain('cold-incog')
      expect(snap.groupSessionIds).not.toContain('cold-del-incog')
      expect(snap.groupSessionIds).not.toContain('cold-fork')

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

  it('P2-08: exposes durable groupSessionIds for live and cold-restarted incognito group sessions even when group-chat plugin is absent', async () => {
    const root = makeSandbox('incog-group-durable')
    const groupSid = 'grp-incog-durable-1'
    const soloSid = 'solo-incog-1'

    // Boot 1: live group session tagged with `plugin:apsis-group-chat/session` + switched to incognito (`reason: 'user'`)
    {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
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

      try {
        const groupSession = await createStoreSession(ctx, groupSid as SessionId, { meta: { cwd: root } })
        appendPluginRecord(groupSession, 'plugin:apsis-group-chat/session' as any, {
          groupId: 'grp_incog_1',
          title: 'Secret Salon',
          memberAgentIds: ['clair', 'liora'],
          maxRelayHops: 2,
          routingMode: 'mention_only',
          memoryMode: 'incognito',
        } as any)
        ctx.apsisMemory.setSessionMode(groupSession, 'incognito')

        const soloSession = await createStoreSession(ctx, soloSid as SessionId, { meta: { cwd: root } })
        ctx.apsisMemory.setSessionMode(soloSession, 'incognito')

        const liveSnap = ctx.apsisMemory.getSnapshot()
        expect(liveSnap.sessionModes[groupSid]).toBe('incognito')
        expect(liveSnap.sessionModeReasons?.[groupSid]).toBe('user')
        expect(liveSnap.groupSessionIds).toContain(groupSid)
        expect(liveSnap.groupSessionIds).not.toContain(soloSid)
      } finally {
        await ctx.fiber.dispose()
      }
    }

    // Boot 2: fresh cold boot with ONLY `@apsis-ai/memory` (no `@apsis-ai/group-chat` snapshot available!)
    const { ctx: ctx2, mem: mem2 } = await bootMemoryOnly(root)
    try {
      const coldSnap = mem2.getSnapshot()
      expect(coldSnap.sessionModes[groupSid]).toBe('incognito')
      expect(coldSnap.sessionModeReasons?.[groupSid]).toBe('user')
      expect(coldSnap.groupSessionIds).toContain(groupSid)
      expect(coldSnap.groupSessionIds).not.toContain(soloSid)
    } finally {
      await ctx2.fiber.dispose()
    }
  })

  it('broadcasts forkSessionIds and fork_readonly immediately on session/created for drawer/message forks (including incognito sources)', async () => {
    const root = makeSandbox('live-fork-broadcast')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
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

    try {
      const receivedRevisions: number[] = []
      let latestSnap = ctx.apsisMemory.getSnapshot()
      const unsub = ctx.apsisMemory.subscribe(snap => {
        receivedRevisions.push(snap.revision)
        latestSnap = snap
      })

      try {
        const normalParent = await createStoreSession(ctx, 'normal-parent-1' as SessionId, {
          meta: { cwd: root },
        })
        appendPluginRecord(normalParent, 'plugin:apsis-memory/agent-binding' as any, {
          agentId: 'main',
        } as any)
        const normalSeed = normalParent.snapshotEvents()

        const revBeforeNormal = receivedRevisions.length
        const normalFork = await createStoreSession(ctx, 'fork-from-drawer-1' as SessionId, {
          seed: normalSeed,
          inheritedEventCount: SessionLogOffset(normalSeed.length),
          meta: { cwd: root, isSeeded: true },
        })
        expect(normalFork.header?.isSeeded).toBe(true)
        expect(receivedRevisions.length).toBeGreaterThan(revBeforeNormal)
        expect(latestSnap.sessionModes['fork-from-drawer-1']).toBe('readonly')
        expect(latestSnap.sessionModeReasons?.['fork-from-drawer-1']).toBe('fork_readonly')
        expect(latestSnap.forkSessionIds).toContain('fork-from-drawer-1')
        expect(latestSnap.forkSessionIds).not.toContain('normal-parent-1')

        // Incognito parent seeded fork: stays incognito AND still appears in forkSessionIds
        const incogParent = await createStoreSession(ctx, 'incog-parent-1' as SessionId, {
          meta: { cwd: root },
        })
        ctx.apsisMemory.setSessionMode(incogParent, 'incognito')
        const incogSeed = incogParent.snapshotEvents()

        const revBeforeIncog = receivedRevisions.length
        const incogFork = await createStoreSession(ctx, 'fork-from-incog-1' as SessionId, {
          seed: incogSeed,
          inheritedEventCount: SessionLogOffset(incogSeed.length),
          meta: {
            cwd: root,
            isSeeded: true,
            parentSession: 'incog-parent-1' as SessionId,
          },
        })
        expect(incogFork.header?.isSeeded).toBe(true)
        expect(receivedRevisions.length).toBeGreaterThan(revBeforeIncog)
        expect(latestSnap.sessionModes['fork-from-incog-1']).toBe('incognito')
        expect(latestSnap.sessionModeReasons?.['fork-from-incog-1']).toBe('user')
        expect(latestSnap.forkSessionIds).toContain('fork-from-incog-1')
        expect(latestSnap.forkSessionIds).not.toContain('incog-parent-1')
      } finally {
        unsub()
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
