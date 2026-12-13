import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import ApsisMemory from '../src/index.js'

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

describe('M0 Background Task Visibility & Dreaming Quietness', () => {
  const tempDirs: string[] = []
  const makeSandbox = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-m0-visibility-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('tags internal memory persistence tasks as visibility="internal", dreaming as "user", and preserves meaningful dreaming outcomes', async () => {
    const root = makeSandbox()
    const ctx = new Context()
    ctx.plugin(ApsisCoreInfra, { storageDir: join(root, 'infra'), yieldCooldownMs: 0 })
    ctx.plugin(ApsisMemory, {
      memoryRootDir: join(root, 'memory'),
      externalIndexRootDir: join(root, 'cache', 'memory-index'),
      externalModelsCacheDir: join(root, 'cache', 'models'),
      externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
      defaultAgentId: 'guzhou',
      sharePublicFacts: true,
      embedding: { mode: 'disabled' },
      autoDreamOnIdle: false,
    } as any)
    await sleep(60)

    try {
      const mem = ctx.apsisMemory
      const infra = ctx.apsisCoreInfra

      // 1. Internal CRUD/maintenance tasks must enqueue with visibility: 'internal'
      const saved = await mem.rememberItem({
        agentId: 'guzhou',
        category: 'facts_and_prefs',
        text: '测试 M0 内部写入任务静默。',
      })
      expect(saved.saved).toBe(true)
      expect(saved.itemId).toBeTruthy()
      await mem.updateMemoryItem({
        agentId: 'guzhou',
        itemId: saved.itemId!,
        text: '测试 M0 内部更新任务静默。',
      })
      await mem.forgetItem(saved.itemId!, { agentId: 'guzhou' })

      // 2. Empty Dreaming (0 sessions) must enqueue as visibility: 'user' AND NOT stamp a fake lastCompletedAt
      const emptyRes = await mem.runDreaming({
        agentId: 'guzhou',
        sessions: [],
        bypassDailyBudget: true,
      })
      expect(emptyRes.processedSessions).toBe(0)
      const snapAfterEmpty = mem.getSnapshot()
      expect(snapAfterEmpty.agents['guzhou']?.dreaming.lastCompletedAt).toBeUndefined()

      // 3. Productive Dreaming sets processedSessions=1 & updatedItemsCount=1
      const prodRes = await mem.runDreaming({
        agentId: 'guzhou',
        bypassDailyBudget: true,
        sessions: [
          {
            sessionId: 'sess-m0-prod',
            sessionDate: '2026-12-13',
            currentSeq: 4,
            turns: [
              {
                turnNumber: 1,
                userText: '我平时习惯在深夜听雨声写代码。',
                assistantText: '雨声确实很安静。',
                endEventSeq: 4,
              },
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
                  text: '用户习惯在深夜听雨声写代码。',
                  turnNumbers: [1],
                },
              ],
            }),
            totalTokens: 40,
          }
        },
      })
      expect(prodRes.processedSessions).toBe(1)
      expect(prodRes.addedCount).toBe(1)
      const snapAfterProd = mem.getSnapshot()
      const prodDreaming = snapAfterProd.agents['guzhou']?.dreaming
      expect(prodDreaming?.lastCompletedAt).toBeTypeOf('number')
      expect(prodDreaming?.processedSessions).toBe(1)
      expect(prodDreaming?.updatedItemsCount).toBe(1)

      // 4. Subsequent empty Dreaming sweep MUST preserve previous productive outcome (not overwrite with 0)
      const secondEmpty = await mem.runDreaming({
        agentId: 'guzhou',
        sessions: [],
        bypassDailyBudget: true,
      })
      expect(secondEmpty.processedSessions).toBe(0)
      const snapAfterSecondEmpty = mem.getSnapshot()
      expect(snapAfterSecondEmpty.agents['guzhou']?.dreaming).toMatchObject({
        state: 'idle',
        lastCompletedAt: prodDreaming?.lastCompletedAt,
        processedSessions: 1,
        updatedItemsCount: 1,
      })

      // 5. Productive-scan but zero-mutation Dreaming updates processedSessions=1 & updatedItemsCount=0
      const zeroUpdateRes = await mem.runDreaming({
        agentId: 'guzhou',
        bypassDailyBudget: true,
        sessions: [
          {
            sessionId: 'sess-m0-chitchat',
            sessionDate: '2026-12-13',
            currentSeq: 4,
            turns: [
              {
                turnNumber: 1,
                userText: '嗯嗯',
                assistantText: '我在呢。',
                endEventSeq: 4,
              },
            ],
          },
        ],
        async customInvokeLlm() {
          return { text: JSON.stringify({ operations: [] }), totalTokens: 20 }
        },
      })
      expect(zeroUpdateRes.processedSessions).toBe(1)
      expect(mem.getSnapshot().agents['guzhou']?.dreaming).toMatchObject({
        state: 'idle',
        processedSessions: 1,
        updatedItemsCount: 0,
      })

      // 6. Verify scheduler recorded exact visibility tags
      const recent = infra.getSnapshot().scheduler.recentFinishedTasks
      const rememberTask = recent.find(t => t.kind === 'memory:remember')
      const updateTask = recent.find(t => t.kind === 'memory:update-item')
      const forgetTask = recent.find(t => t.kind === 'memory:forget-item')
      const dreamTask = recent.find(t => t.kind === 'memory:dreaming')
      expect(rememberTask?.visibility).toBe('internal')
      expect(updateTask?.visibility).toBe('internal')
      expect(forgetTask?.visibility).toBe('internal')
      expect(dreamTask?.visibility).toBe('user')
    } finally {
      await ctx.fiber.dispose()
      await sleep(30)
    }
  })
})
