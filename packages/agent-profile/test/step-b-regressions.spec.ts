import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'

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

import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import ApsisAgentProfile from '../src/index.js'
import AgentProfileClientPlugin, {
  type ApsisAgentProfileClientService,
} from '../src/client/index.js'
import type { ApsisAgentProfileSnapshot } from '../src/types.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'apsis-profile-stepb-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('Step B Agent-Profile Regressions (A01, G01-linkage, C05)', () => {
  it('[A01 + G01] blocks partner deletion preflight and execution with 409 when triggers runningAgentIds/rules or Lounge routing is busy', async () => {
    const root = makeTempDir('apsis-a01-preflight-')
    const ctx = new Context()

    let triggersSnapshot: {
      readonly runningAgentIds: readonly string[]
      readonly rules: readonly {
        readonly id: string
        readonly name?: string
        readonly agentId?: string
        readonly running?: boolean
        readonly status?: string
      }[]
    } = { runningAgentIds: [], rules: [] }

    let groupChatSnapshot: {
      readonly groups: readonly {
        readonly sessionId: string
        readonly title?: string
        readonly memberAgentIds?: readonly string[]
        readonly relay?: {
          readonly phase?: string
          readonly busy?: boolean
          readonly thinkingAgentId?: string | null
          readonly queuedAgentIds?: readonly string[]
          readonly pendingUserQueueSize?: number
        }
      }[]
    } = { groups: [] }

    try {
      ctx.provide('apsisTriggers' as never, {
        getSnapshot: () => triggersSnapshot,
      })
      ctx.provide('apsisGroupChat' as never, {
        getSnapshot: () => groupChatSnapshot,
      })
      ctx.plugin(ApsisAgentProfile, {
        dshHomeDir: join(root, 'dsh'),
        userHomeDir: join(root, 'home'),
      })

      await new Promise(r => setTimeout(r, 20))
      const svc = ctx.apsisAgentProfile
      svc.createProfile({ agentId: 'partner-a', displayName: 'Partner A' })

      // 1. Trigger probe/session-creation phase: only `runningAgentIds` contains target (no legacy `.triggers` field!)
      triggersSnapshot = {
        runningAgentIds: ['partner-a'],
        rules: [{ id: 'rule-1', name: 'probe-1', agentId: 'partner-a', running: true }],
      }
      expect(() => svc.preflightDeleteProfile('partner-a')).toThrow(/background trigger/i)
      expect(() => svc.deleteProfile('partner-a')).toThrow(/background trigger/i)
      await expect(svc.deleteProfileAsync('partner-a')).rejects.toThrow(/background trigger/i)

      // 2. Trigger `rules` entry has `running: true` even if `runningAgentIds` is omitted/empty
      triggersSnapshot = {
        runningAgentIds: [],
        rules: [{ id: 'rule-2', name: 'watcher-2', agentId: 'partner-a', running: true }],
      }
      expect(() => svc.preflightDeleteProfile('partner-a')).toThrow(/watcher-2/i)
      try {
        svc.deleteProfile('partner-a')
        throw new Error('Expected sync deleteProfile to reject with 409')
      } catch (err) {
        expect(err).toMatchObject({ statusCode: 409, code: 'APSIS_AGENT_CONFLICT' })
      }

      // 3. Trigger finishes -> trigger gate clears
      triggersSnapshot = { runningAgentIds: [], rules: [] }

      // 4. G01 linkage: Lounge room is in `routing` / `busy: true` judge selection phase -> 409 conflict
      groupChatSnapshot = {
        groups: [
          {
            sessionId: 'room-1',
            title: 'Design Room',
            memberAgentIds: ['default', 'partner-a'],
            relay: {
              phase: 'routing',
              busy: true,
              thinkingAgentId: null,
              queuedAgentIds: [],
              pendingUserQueueSize: 1,
            },
          },
        ],
      }
      expect(() => svc.preflightDeleteProfile('partner-a')).toThrow(/Design Room/i)
      try {
        svc.deleteProfile('partner-a')
        throw new Error('Expected sync deleteProfile to reject with 409 during Lounge routing')
      } catch (err) {
        expect(err).toMatchObject({ statusCode: 409, code: 'APSIS_AGENT_CONFLICT' })
      }
      await expect(svc.deleteProfileAsync('partner-a')).rejects.toThrow(/Design Room/i)
      expect(svc.getProfile('partner-a')).toBeDefined()

      // 5. Active memory turn guard also blocks synchronous deleteProfile() with 409
      let memoryTurnBusy = true
      ctx.provide('apsisMemory' as never, {
        assertAgentIdleForPartnerMutation: (id: string) => {
          if (memoryTurnBusy && id === 'partner-a') {
            throw Object.assign(new Error(`Active memory turn for "${id}"`), {
              statusCode: 409,
              code: 'APSIS_AGENT_CONFLICT',
            })
          }
        },
      })
      groupChatSnapshot = { groups: [] }
      expect(() => svc.deleteProfile('partner-a')).toThrow(/Active memory turn/i)
      expect(svc.getProfile('partner-a')).toBeDefined()
      memoryTurnBusy = false

      // 6. All services idle -> preflight, async delete, and sync delete work cleanly
      groupChatSnapshot = {
        groups: [
          {
            sessionId: 'room-1',
            title: 'Design Room',
            memberAgentIds: ['default', 'partner-a'],
            relay: {
              phase: 'idle',
              busy: false,
              thinkingAgentId: null,
              queuedAgentIds: [],
              pendingUserQueueSize: 0,
            },
          },
        ],
      }
      const preflight = svc.preflightDeleteProfile('partner-a')
      expect(preflight.agentId).toBe('partner-a')
      const deleted = await svc.deleteProfileAsync('partner-a')
      expect(deleted.deletedAgentId).toBe('partner-a')

      svc.createProfile({ agentId: 'partner-sync', displayName: 'Partner Sync' })
      const syncDeleted = svc.deleteProfile('partner-sync')
      expect(syncDeleted.deletedAgentId).toBe('partner-sync')
      expect(svc.getProfile('partner-sync')).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('[C05] clears inner snapshot revision watermark when core-infra signals instance/topic reset so restarted host rev 1 is accepted', async () => {
    const makeSnap = (revision: number, activeAgentId: string): ApsisAgentProfileSnapshot => ({
      revision,
      defaultAgentId: 'default',
      activeAgentId,
      profiles: [],
      orphanAgents: [],
      activeUserPersonaId: null,
      userPersonas: [],
      availablePresets: [],
      sessions: {},
      lastError: null,
    })

    const upstream = createSnapshotStore<ApsisAgentProfileSnapshot | null>(makeSnap(10, 'old-agent'))
    const topicResetListeners = new Set<() => void>()

    const clientCtx = new Context()
    clientCtx.provide('locale' as never, {
      register: () => () => {},
      bind: () => (k: string) => k,
    })
    clientCtx.provide('slots' as never, {
      provideRoot: () => {},
      inject: () => () => {},
      register: () => () => {},
    })
    clientCtx.provide('configForms' as never, {
      get: () => ({
        subscribe: () => () => {},
        getSnapshot: () => ({ value: {} }),
        set: async () => true,
      }),
    })
    clientCtx.provide('apsisCoreInfraClient' as never, {
      topicStore: () => upstream,
      refresh: async () => {},
      subscribeTopicReset: (_topic: string, listener: () => void) => {
        topicResetListeners.add(listener)
        return () => topicResetListeners.delete(listener)
      },
    })

    const disposeClient = AgentProfileClientPlugin.apply(clientCtx)
    try {
      const client = (
        clientCtx as unknown as { get(k: string): ApsisAgentProfileClientService }
      ).get('apsisAgentProfileClient')

      expect(client.store.getSnapshot()?.revision).toBe(10)
      expect(client.store.getSnapshot()?.activeAgentId).toBe('old-agent')

      // Same generation: lower revision 5 is ignored
      upstream.set(makeSnap(5, 'stale-agent'))
      expect(client.store.getSnapshot()?.revision).toBe(10)
      expect(client.store.getSnapshot()?.activeAgentId).toBe('old-agent')

      // Host restarted -> core-infra fires topic reset before/with new revision 1
      for (const listener of [...topicResetListeners]) {
        listener()
      }
      upstream.set(makeSnap(1, 'restarted-agent'))
      expect(client.store.getSnapshot()?.revision).toBe(1)
      expect(client.store.getSnapshot()?.activeAgentId).toBe('restarted-agent')
    } finally {
      disposeClient()
      await clientCtx.fiber.dispose()
    }
  })
})
