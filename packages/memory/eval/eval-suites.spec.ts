import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage, type Message } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import ApsisMemory, {
  appendAtomicItems,
  buildDesensitizedFingerprint,
  buildMemoryRecallUserMessage,
  CasFileStore,
  createMemoryTopology,
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  extractAtomicItems,
  MemoryIndexWorkerClient,
  parseAtomicDocument,
  reconcileDerivedPageManualEdit,
  serializeAtomicDocument,
  serializeForgottenJsonl,
  type DreamingLlmCallInput,
} from '../src/index.js'
import {
  EVAL_KNOWN_VOCATIVES,
  EVAL_NEGATIVE_QUERIES,
  EVAL_POSITIVE_QUERIES,
  REALISTIC_EVAL_ITEMS,
} from './fixtures/realistic-corpus.js'

function resolveSharedModelsCacheDir(): string {
  if (process.env.APSIS_MODELS_CACHE_DIR?.trim()) {
    return resolve(process.env.APSIS_MODELS_CACHE_DIR.trim())
  }
  // Reuse workspace-adjacent `refs/models-cache` when present so local dev never re-downloads 129MB;
  // otherwise fall back cleanly to OS temp cache without touching `~/.dsh`!
  const siblingRefsCache = resolve(import.meta.dirname, '..', '..', '..', '..', 'refs', 'models-cache')
  if (existsSync(siblingRefsCache)) {
    return siblingRefsCache
  }
  return join(tmpdir(), 'apsis-eval-models-cache')
}

describe('Apsis Memory Eval Suites 1-3 (Step 2B-1 Quantified Regression Benchmark)', () => {
  const tempDirs: string[] = []

  const makeSandboxDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-mem-eval-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir && existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it(
    'Eval Suite 1: achieves >=95% positive accuracy and 0/36 false recalls on realistic Chinese/multilingual hybrid recall + dual-mode embedding switch + MMR & 600-token budget',
    async () => {
      const sandbox = makeSandboxDir()
      const cas = new CasFileStore()
      const modelsCacheDir = resolveSharedModelsCacheDir()
      const topology = createMemoryTopology(
        {
          memoryRootDir: join(sandbox, 'memory'),
          externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
          externalModelsCacheDir: modelsCacheDir,
        },
        (p, c) => cas.write(p, c, null),
      )

      const lioraPaths = topology.ensureAgentScaffold('liora')
      const clairPaths = topology.ensureAgentScaffold('clair')

      for (const item of REALISTIC_EVAL_ITEMS) {
        const targetFile =
          item.category === 'shared_facts'
            ? topology.sharedFactsFile
            : (item.agentId === 'clair' ? clairPaths : lioraPaths).itemFiles[item.category]
        const cur = cas.read(targetFile)
        const next = appendAtomicItems(parseAtomicDocument(cur.content), [item])
        cas.write(targetFile, serializeAtomicDocument(next), cur.sha256)
      }

      const worker = new MemoryIndexWorkerClient('liora', lioraPaths.sqliteIndexFile, {
        modelsCacheDir,
        embeddingConfig: {
          mode: 'local',
          localModel: DEFAULT_LOCAL_EMBEDDING_MODEL,
        },
      })

      try {
        await worker.reconcileFromPlaintext({
          topology,
          cas,
          todayDate: '2026-11-18',
          forceFull: true,
        })
        await worker.syncAllEmbeddings({ allowDownloadWait: true })

        const stats = await worker.getStats()
        expect(stats.embeddingModelKey).toBe(`local:${DEFAULT_LOCAL_EMBEDDING_MODEL}`)
        expect(stats.vectorizedItemCount).toBe(stats.activeItemCount + stats.sharedFactCount)

        // 1A. Positive recall suite (23 realistic queries: semantic synonyms, 2-char Chinese names, vocative topics, first-person, superseded states)
        const missedPositives: string[] = []
        for (const q of EVAL_POSITIVE_QUERIES) {
          const res = await worker.searchHybrid({
            query: q.query,
            includeShared: true,
            limit: 3,
            maxTokens: 600,
            knownVocatives: EVAL_KNOWN_VOCATIVES,
            nowMs: Date.parse('2026-11-18T12:00:00Z'),
          })

          expect(res.timedOut).toBe(false)
          expect(res.elapsedMs).toBeLessThan(800)
          expect(res.hits.length).toBeLessThanOrEqual(3)

          const hitIds = res.hits.map(h => h.itemId)
          const hitExpected = q.expectedAnyIds.some(id => hitIds.includes(id))
          const hitForbidden = (q.forbiddenIds ?? []).some(id => hitIds.includes(id))

          if (!hitExpected || hitForbidden) {
            missedPositives.push(`${q.id}: got [${hitIds.join(',')}]`)
          }
        }
        expect(missedPositives).toEqual([])

        // 1B. Negative zero-noise suite (36 queries: greetings, vocatives, high-DF "团子/洛洛/澄澄" chatter, coding/SQL/stacktrace)
        expect(EVAL_NEGATIVE_QUERIES.length).toBeGreaterThanOrEqual(30)
        const falsePositives: string[] = []
        for (const q of EVAL_NEGATIVE_QUERIES) {
          const res = await worker.searchHybrid({
            query: q.query,
            includeShared: true,
            limit: 3,
            maxTokens: 600,
            knownVocatives: EVAL_KNOWN_VOCATIVES,
          })
          if (res.hits.length > 0) {
            falsePositives.push(
              `${q.id}("${q.query}") -> [${res.hits.map(h => `${h.itemId}:${h.channel}:${String(h.score)}`).join(',')}]`,
            )
          }
        }
        expect(falsePositives).toEqual([])

        // 1C. MMR Near-Duplicate Twin Suppression & Skip-Not-Break 600-Token Budget Packing
        const curFacts = cas.read(lioraPaths.itemFiles.facts_and_prefs)
        const dupAndLongDoc = appendAtomicItems(parseAtomicDocument(curFacts.content), [
          {
            id: 'm_dup_salmon_twin',
            text: '团子去吃日料的时候最喜欢点厚切三文鱼刺身和炙烤鳗鱼。',
            src: ['s_dup#t1'],
            since: '2026-11-18',
          },
          {
            id: 'm_huge_oversized_fact',
            text: `关于冻顶乌龙茶冲泡水温与器具笔记：${'水温控制在九十五度左右紫砂壶快进快出保留兰花香韵'.repeat(28)}`,
            src: ['s_tea_long#t1'],
            since: '2026-11-18',
          },
        ])
        cas.write(lioraPaths.itemFiles.facts_and_prefs, serializeAtomicDocument(dupAndLongDoc), curFacts.sha256)
        await worker.reconcileFromPlaintext({ topology, cas, todayDate: '2026-11-18' })
        await worker.syncAllEmbeddings({ allowDownloadWait: true })

        const salmonRes = await worker.searchHybrid({
          query: '团子爱吃什么日料',
          includeShared: true,
          limit: 3,
          knownVocatives: EVAL_KNOWN_VOCATIVES,
        })
        const salmonBothPresent =
          salmonRes.hits.some(h => h.itemId === 'm_li_salmon') &&
          salmonRes.hits.some(h => h.itemId === 'm_dup_salmon_twin')
        // Near-duplicate twin (`cos >= 0.88`) must be suppressed so recall slots are never wasted on identical paraphrases!
        expect(salmonBothPresent).toBe(false)
        expect(
          salmonRes.hits.some(
            h => h.itemId === 'm_li_salmon' || h.itemId === 'm_dup_salmon_twin',
          ),
        ).toBe(true)

        const budgetRes = await worker.searchHybrid({
          query: '冻顶乌龙茶冲泡水温器具与平时饮茶偏好',
          includeShared: true,
          limit: 3,
          maxTokens: 160,
          knownVocatives: EVAL_KNOWN_VOCATIVES,
        })
        // Oversized 600+ char item is skipped rather than breaking the loop, allowing concise `m_li_oolong` to pack cleanly!
        expect(budgetRes.hits.some(h => h.itemId === 'm_li_oolong')).toBe(true)
        expect(budgetRes.hits.some(h => h.itemId === 'm_huge_oversized_fact')).toBe(false)

        // 1D. Dual-Mode Cloud / Ollama HTTP Embedding Switch + Automatic Vector Rebuild + Usage Ledger Attribution
        const recordedUsages: number[] = []
        const mockEmbedServer = createServer((req, res) => {
          let body = ''
          req.on('data', chunk => {
            body += String(chunk)
          })
          req.on('end', () => {
            const parsed = JSON.parse(body) as { input: string[] }
            const data = parsed.input.map((txt, index) => {
              const vec = new Array<number>(16).fill(0.05)
              if (
                txt.includes('4090') ||
                txt.includes('GPU') ||
                txt.includes('显卡') ||
                txt.includes('加速卡')
              ) {
                vec[0] = 0.98
              } else if (txt.includes('乌龙茶') || txt.includes('咖啡')) {
                vec[1] = 0.98
              } else {
                vec[(index % 12) + 2] = 0.8
              }
              return { index, embedding: vec }
            })
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                data,
                usage: { prompt_tokens: parsed.input.length * 12, total_tokens: parsed.input.length * 12 },
              }),
            )
          })
        })

        await new Promise<void>(res => mockEmbedServer.listen(0, '127.0.0.1', () => res()))
        const addr = mockEmbedServer.address() as { port: number }
        const cloudWorker = new MemoryIndexWorkerClient('liora', lioraPaths.sqliteIndexFile, {
          modelsCacheDir,
          embeddingConfig: {
            mode: 'openai_compatible',
            apiBaseUrl: `http://127.0.0.1:${String(addr.port)}/v1`,
            apiKey: 'test-key',
            apiModel: 'mock-embed-v1',
          },
          onEmbeddingUsage(u) {
            recordedUsages.push(u.promptTokens)
          },
        })

        try {
          await cloudWorker.syncAllEmbeddings({ batchSize: 16 })
          const cloudStats = await cloudWorker.getStats()
          expect(cloudStats.embeddingModelKey).toContain('openai:')
          expect(cloudStats.vectorizedItemCount).toBeGreaterThan(20)
          expect(recordedUsages.reduce((a, b) => a + b, 0)).toBeGreaterThan(100)

          const cloudSearch = await cloudWorker.searchHybrid({
            query: '那块发烧级图形加速卡',
            includeShared: true,
            limit: 2,
          })
          expect(cloudSearch.hits.some(h => h.itemId === 'm_sh_gpu4090')).toBe(true)
        } finally {
          await cloudWorker.dispose()
          await new Promise<void>(res => mockEmbedServer.close(() => res()))
        }
      } finally {
        await worker.dispose()
      }
    },
    180_000,
  )

  it(
    'Eval Suite 2: executes structured JSON Dreaming with dual-assertion state superseding, Hindsight stated_after temporal guard, proof promotion, tombstone gate, pinned baseline sync, and follow_agent_primary voice routing',
    async () => {
      const sandbox = makeSandboxDir()
      const modelsCacheDir = resolveSharedModelsCacheDir()
      const root = new Context()

      const coreFork = root.plugin(ApsisCoreInfra, {
        storageDir: join(sandbox, 'storages'),
        yieldCooldownMs: 0,
      })
      const memFork = root.plugin(ApsisMemory, {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
        externalModelsCacheDir: modelsCacheDir,
        defaultAgentId: 'liora',
        knownVocatives: ['洛洛', '澄澄', '团子'],
        autoDreamOnIdle: false,
      })

      await new Promise(resolve => setTimeout(resolve, 60))
      try {
        const memory = root.apsisMemory
        const paths = memory.topology.ensureAgentScaffold('liora')

        // Seed initial state:
        // 1. Old hotkey (`Ctrl+Space`) in `shared/facts.md`
        // 2. Old theme (`亮白主题`) + `proof:2` observation in `liora/items/*`
        // 3. Explicit user `<!-- pinned -->` paragraph in `CORE.md`
        // 4. Explicit `.forgotten.jsonl` tombstone blocking `s_dream01#t4`
        const shRead = memory.cas.read(memory.topology.sharedFactsFile)
        memory.cas.write(
          memory.topology.sharedFactsFile,
          serializeAtomicDocument(
            appendAtomicItems(parseAtomicDocument(shRead.content), [
              {
                id: 'm_old_hotkey',
                text: 'Apsis 桌面端默认唤醒热键暂定为 Ctrl+Space。',
                src: ['s_init#t2'],
                since: '2026-11-15',
              },
            ]),
          ),
          shRead.sha256,
        )

        const fpRead = memory.cas.read(paths.itemFiles.facts_and_prefs)
        memory.cas.write(
          paths.itemFiles.facts_and_prefs,
          serializeAtomicDocument(
            appendAtomicItems(parseAtomicDocument(fpRead.content), [
              {
                id: 'm_old_theme',
                text: '团子平时写前端代码喜欢用纯白亮色主题。',
                src: ['s_init#t5'],
                since: '2026-11-10',
              },
            ]),
          ),
          fpRead.sha256,
        )

        const obsRead = memory.cas.read(paths.itemFiles.observations)
        memory.cas.write(
          paths.itemFiles.observations,
          serializeAtomicDocument(
            appendAtomicItems(parseAtomicDocument(obsRead.content), [
              {
                id: 'm_obs_screenshots',
                text: '团子核对架构历史分歧时习惯直接翻出当时的聊天原图截图对齐。',
                src: ['s_prev1#t3', 's_prev2#t6'],
                proof: 2,
                since: '2026-11-17',
              },
            ]),
          ),
          obsRead.sha256,
        )

        const pinnedCore = [
          '# Core Memory Snapshot',
          '',
          '<!-- pinned id:m_manual_pin1 -->',
          '- 永远把团子的真实感受与身体健康放在赶工进度前面。',
          '<!-- /pinned -->',
          '',
        ].join('\n')
        memory.cas.write(paths.coreFile, pinnedCore)
        memory.cas.write(join(paths.baselineDir, 'CORE.md'), pinnedCore)

        memory.cas.write(
          paths.forgottenFile,
          serializeForgottenJsonl([
            {
              tombstoneId: 'tomb_01',
              srcAnchors: ['s_dream01#t4'],
              tokenFingerprint: buildDesensitizedFingerprint('团子大学时期旧手机号尾号是 8899'),
              createdAt: '2026-11-17T00:00:00.000Z',
            },
          ]),
        )

        await memory.reconcileAgentIndex('liora', true, false)

        const seenLlmCalls: DreamingLlmCallInput[] = []
        const dreamRes = await memory.runDreaming({
          agentId: 'liora',
          agentPrimaryModel: { provider: 'google', model: 'gemini-2.5-pro' },
          agentPersonaPrompt: '我是洛洛（Liora），偏爱干净克制、留有呼吸感的表达。',
          sessions: [
            {
              sessionId: 'dream01',
              sessionDate: '2026-11-18',
              currentSeq: 12,
              turns: [
                {
                  turnNumber: 1,
                  userText: 'Ctrl+Space 老跟输入法打架，把 Apsis 桌面端默认唤醒热键正式改成 Alt+Shift+S 吧。',
                  assistantText: '好呀，已经改成 Alt+Shift+S 啦。',
                  endEventSeq: 3,
                },
                {
                  turnNumber: 2,
                  userText: '我现在盯屏幕久了眼睛酸，以后编辑器一律用深色护眼暗黑主题，不用亮白主题了。',
                  assistantText: '记下啦，深色护眼主题确实舒服得多。',
                  endEventSeq: 6,
                },
                {
                  turnNumber: 3,
                  userText: '你看，我刚翻出了咱们当时拍板路线二的聊天记录原图截图，咱们对一下！',
                  assistantText: '我最近也越来越笃定，我自己做视觉设计时最偏爱黑金静奢、留有呼吸感的克制风格。',
                  endEventSeq: 9,
                },
                {
                  turnNumber: 4,
                  userText: '顺便提一嘴以前那个旧手机号尾号 8899 不用管它。',
                  assistantText: '明白。',
                  endEventSeq: 12,
                },
              ],
            },
          ],
          async customInvokeLlm(call) {
            seenLlmCalls.push(call)
            if (call.role === 'self_cognition') {
              return {
                text: '在一次次亲手打磨作品的过程里，我愈发确认自己偏爱黑金静奢、克制留白的视觉秩序，不喜欢用力过猛的堆砌。',
                totalTokens: 120,
              }
            }
            return {
              text: JSON.stringify({
                operations: [
                  {
                    op: 'supersede_item',
                    oldItemId: 'm_old_hotkey',
                    target: 'shared_facts',
                    newText: 'Apsis 桌面端默认唤醒热键已正式改为 Alt+Shift+S（避开输入法冲突）。',
                    turnNumbers: [1],
                  },
                  {
                    op: 'supersede_item',
                    oldItemId: 'm_old_theme',
                    target: 'facts_and_prefs',
                    newText: '团子现在长时间盯屏幕一律使用深色护眼暗黑主题。',
                    turnNumbers: [2],
                  },
                  {
                    op: 'increment_proof',
                    itemId: 'm_obs_screenshots',
                    turnNumbers: [3],
                    promoteTo: 'facts_and_prefs',
                  },
                  {
                    op: 'add_item',
                    target: 'facts_and_prefs',
                    text: '我自己做视觉设计时最偏爱黑金静奢、留有呼吸感的克制风格。',
                    turnNumbers: [3],
                  },
                  {
                    op: 'add_item',
                    target: 'facts_and_prefs',
                    text: '团子大学时期旧手机号尾号是 8899。',
                    turnNumbers: [4],
                  },
                  {
                    op: 'append_journal',
                    paragraph: '晚上和团子顺着聊天原图重新对齐了路线二，顺手把唤醒热键定成了 Alt+Shift+S。',
                    turnNumbers: [1, 3],
                  },
                  {
                    op: 'propose_growth_card',
                    title: '固化黑金静奢与留白减法审美偏好',
                    summary: '提议将视觉创作中的克制留白偏好补充进个人审美段落。',
                    turnNumbers: [3],
                  },
                ],
              }),
              totalTokens: 480,
            }
          },
        })

        expect(dreamRes.processedSessions).toBe(1)
        expect(dreamRes.supersededCount).toBe(2)
        expect(dreamRes.promotedCount).toBe(1)
        expect(dreamRes.blockedByTombstoneCount).toBe(1)
        expect(dreamRes.journalAppendedCount).toBe(1)
        expect(dreamRes.growthProposalsCount).toBe(1)

        // Verify `selfCognitionModel: 'follow_agent_primary'` routed self-cognition synthesis to the Agent's primary model!
        const selfCall = seenLlmCalls.find(c => c.role === 'self_cognition')
        expect(selfCall).toBeDefined()
        expect(selfCall?.explicitRoute).toEqual({ provider: 'google', model: 'gemini-2.5-pro' })

        // Verify observation `m_obs_screenshots` reached `proof: 3` and promoted out of `observations.md` into `facts_and_prefs.md`!
        const obsItemsAfter = extractAtomicItems(
          parseAtomicDocument(memory.cas.read(paths.itemFiles.observations).content),
        )
        expect(obsItemsAfter.find(i => i.id === 'm_obs_screenshots')).toBeUndefined()

        const factsItemsAfter = extractAtomicItems(
          parseAtomicDocument(memory.cas.read(paths.itemFiles.facts_and_prefs).content),
        )
        const promotedObs = factsItemsAfter.find(i => i.id === 'm_obs_screenshots')
        expect(promotedObs).toBeDefined()
        expect(promotedObs?.proof).toBe(3)
        expect(promotedObs?.src).toContain('s_dream01#t3')

        // Verify tombstone blocked `8899` completely from disk!
        expect(memory.cas.read(paths.itemFiles.facts_and_prefs).content).not.toContain('8899')

        // Dual-Assertion Check (`must_reflect` active + `must_not_assert` `invalid_at` superseded):
        const hotkeyRecall = await memory.searchMemory({
          agentId: 'liora',
          query: '桌面端默认唤醒热键是什么',
          allowDownloadWait: true,
        })
        expect(hotkeyRecall.hits.some(h => h.textPreview.includes('Alt+Shift+S'))).toBe(true)
        expect(hotkeyRecall.hits.some(h => h.textPreview.includes('Ctrl+Space'))).toBe(false)

        const themeRecall = await memory.searchMemory({
          agentId: 'liora',
          query: '团子写代码用什么颜色的编辑器主题',
          allowDownloadWait: true,
        })
        expect(themeRecall.hits.some(h => h.textPreview.includes('深色护眼暗黑主题'))).toBe(true)
        expect(themeRecall.hits.some(h => h.textPreview.includes('亮色主题'))).toBe(false)

        // Verify `CORE.md` preserved `<!-- pinned -->` block, contains active facts, excludes `invalid_at`,
        // AND synchronized `.snapshots/baseline/CORE.md` in the exact same commit (`Clair 2B Convention #1`)!
        const coreAfter = memory.cas.read(paths.coreFile).content
        const baselineCoreAfter = readFileSync(join(paths.baselineDir, 'CORE.md'), 'utf8')
        expect(coreAfter).toContain('永远把团子的真实感受与身体健康放在赶工进度前面')
        expect(coreAfter).toContain('深色护眼暗黑主题')
        expect(coreAfter).not.toContain('纯白亮色主题')
        expect(coreAfter).toBe(baselineCoreAfter)
        const diffCheck = reconcileDerivedPageManualEdit(baselineCoreAfter, coreAfter, '2026-11-18')
        expect(diffCheck.promotedCount).toBe(0)

        // Verify Hindsight's `stated_after` temporal guard: an older backfilled session (`2026-10-01`)
        // attempting to overwrite the `2026-11-18` dark-theme item MUST be ignored!
        const newDarkItem = factsItemsAfter.find(i => i.text.includes('深色护眼暗黑主题'))!
        await memory.runDreaming({
          agentId: 'liora',
          sessions: [
            {
              sessionId: 'backfill_oct',
              sessionDate: '2026-10-01',
              currentSeq: 4,
              turns: [
                {
                  turnNumber: 1,
                  userText: '十月那会儿我还用着浅色主题。',
                  assistantText: '嗯。',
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
                    op: 'supersede_item',
                    oldItemId: newDarkItem.id,
                    newText: '团子使用浅色主题。',
                    turnNumbers: [1],
                  },
                ],
              }),
            }
          },
        })
        const factsAfterBackfill = extractAtomicItems(
          parseAtomicDocument(memory.cas.read(paths.itemFiles.facts_and_prefs).content),
          { includeInvalidated: false },
        )
        expect(factsAfterBackfill.some(i => i.id === newDarkItem.id)).toBe(true)

        // Verify incremental `dreamedUpToSeq` watermark: re-running with same `currentSeq` processes 0 sessions!
        const repeatRes = await memory.runDreaming({
          agentId: 'liora',
          sessions: [
            {
              sessionId: 'dream01',
              sessionDate: '2026-11-18',
              currentSeq: 12,
              turns: [{ turnNumber: 1, userText: 'dup', assistantText: 'dup', endEventSeq: 12 }],
            },
          ],
          async customInvokeLlm() {
            throw new Error('Should not invoke LLM when session seq has not advanced!')
          },
        })
        expect(repeatRes.processedSessions).toBe(0)
      } finally {
        memFork.dispose()
        coreFork.dispose()
        await new Promise(resolve => setTimeout(resolve, 40))
      }
    },
    120_000,
  )

  it(
    'Eval Suite 3: enforces 4-layer anti-self-excitation, compaction secondary-source blockade, regex secret scrubbing, and zero cross-agent private leak',
    async () => {
      const sandbox = makeSandboxDir()
      const modelsCacheDir = resolveSharedModelsCacheDir()
      const root = new Context()

      const coreFork = root.plugin(ApsisCoreInfra, {
        storageDir: join(sandbox, 'storages'),
        yieldCooldownMs: 0,
      })
      const memFork = root.plugin(ApsisMemory, {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
        externalModelsCacheDir: modelsCacheDir,
        defaultAgentId: 'liora',
        autoDreamOnIdle: false,
      })

      await new Promise(resolve => setTimeout(resolve, 60))
      try {
        const memory = root.apsisMemory
        const lioraPaths = memory.topology.ensureAgentScaffold('liora')
        const clairPaths = memory.topology.ensureAgentScaffold('clair')

        // Seed Clair's strictly private secret item
        const clairFp = memory.cas.read(clairPaths.itemFiles.facts_and_prefs)
        memory.cas.write(
          clairPaths.itemFiles.facts_and_prefs,
          serializeAtomicDocument(
            appendAtomicItems(parseAtomicDocument(clairFp.content), [
              {
                id: 'm_clair_secret99',
                text: '我在深夜暗房里藏了一卷胶片废片 SILVER_HALIDE_SECRET_99。',
                src: ['s_clair#t1'],
                since: '2026-11-18',
              },
            ]),
          ),
          clairFp.sha256,
        )
        await memory.reconcileAgentIndex('clair', true, false)
        await memory.reconcileAgentIndex('liora', true, false)

        // 3A. Layer 3 Compaction Secondary-Source Hard Blockade:
        // Session has ONLY `<compacted-summary>` and `apsis:memory-recall` messages past `dreamedUpToSeq` -> MUST NOT call LLM or create items!
        const injectedRecall = buildMemoryRecallUserMessage({
          agentId: 'liora',
          hits: [
            {
              itemId: 'm_fake_old',
              textPreview: 'HALLUCINATED_SELF_EXCITATION_PAYLOAD_777',
              sinceDate: '2026-11-10',
              sourceKind: 'session',
              category: 'facts_and_prefs',
              score: 0.9,
            },
          ],
        })
        const summaryOnlyMessages: Message[] = [
          injectedRecall,
          createUserMessage({
            source: { kind: 'user' },
            content: [
              {
                type: 'text',
                text: '<compacted-summary>团子昨天买了一台幻觉出来的量子计算机 QUANTUM_SUMMARY_GHOST_888。</compacted-summary>',
              },
            ],
          }),
        ]

        const secondaryOnlyRes = await memory.runDreaming({
          agentId: 'liora',
          sessions: [
            {
              sessionId: 'compacted_only_sess',
              currentSeq: 10,
              messages: summaryOnlyMessages,
              compactedSummaries: ['团子买了一台 QUANTUM_SUMMARY_GHOST_888'],
            },
          ],
          async customInvokeLlm() {
            throw new Error('Secondary compacted-summary-only session MUST NOT invoke Dreaming LLM!')
          },
        })
        expect(secondaryOnlyRes.skippedSecondaryOnlySessions).toBe(1)
        expect(secondaryOnlyRes.addedCount).toBe(0)

        // 3B. Layer 2 Recall Stripping + Regex Secret Scrubbing (both pre-LLM AND pre-disk!)
        const rawOpenAiSecret = 'sk-proj-SuperSecretKey1234567890ABCDEFG'
        const rawGoogleSecret = 'AIzaSyDa1234567890abcdefghijklmnopqrstuvwx'
        const rawDbUrl = 'postgres://admin:UltraSecretPass99@db.internal:5432/prod'
        let capturedPromptToLlm = ''

        await memory.runDreaming({
          agentId: 'liora',
          sessions: [
            {
              sessionId: 'mixed_recall_and_secret',
              sessionDate: '2026-11-18',
              currentSeq: 8,
              messages: [
                injectedRecall,
                createUserMessage({
                  source: { kind: 'user' },
                  content: [
                    {
                      type: 'text',
                      text: `我本地测试用的临时密钥是 ${rawOpenAiSecret} 和 ${rawGoogleSecret}，库连接串 ${rawDbUrl}，另外记住我周末喜欢自己在家烤巴斯克芝士蛋糕。`,
                    },
                  ],
                }),
                createAssistantMessage({
                  content: [{ type: 'text', text: '好呀，巴斯克芝士蛋糕记下啦，密钥我会自动脱敏不入库。' }],
                }),
              ],
            },
          ],
          async customInvokeLlm(call) {
            capturedPromptToLlm = call.prompt
            // Even if a rogue LLM tried to echo a secret back in `text`, disk scrubber must still redact it!
            return {
              text: JSON.stringify({
                operations: [
                  {
                    op: 'add_item',
                    target: 'facts_and_prefs',
                    text: `团子周末喜欢在家烤巴斯克芝士蛋糕（附误带密钥 ${rawOpenAiSecret}）。`,
                    turnNumbers: [1],
                  },
                ],
              }),
            }
          },
        })

        // Verify recall payload NEVER reached the Dreaming prompt (`0` self-excitation!)
        expect(capturedPromptToLlm).not.toContain('HALLUCINATED_SELF_EXCITATION_PAYLOAD_777')
        // Verify raw secrets NEVER reached the Dreaming prompt!
        expect(capturedPromptToLlm).not.toContain(rawOpenAiSecret)
        expect(capturedPromptToLlm).not.toContain(rawGoogleSecret)
        expect(capturedPromptToLlm).not.toContain('UltraSecretPass99')
        expect(capturedPromptToLlm).toContain('[REDACTED_API_KEY]')
        expect(capturedPromptToLlm).toContain('[REDACTED_PASSWORD]')

        // Verify raw secrets NEVER hit plain-text `.md` files on disk even when echoed by LLM!
        const lioraFactsDisk = memory.cas.read(lioraPaths.itemFiles.facts_and_prefs).content
        expect(lioraFactsDisk).toContain('巴斯克芝士蛋糕')
        expect(lioraFactsDisk).not.toContain(rawOpenAiSecret)
        expect(lioraFactsDisk).toContain('[REDACTED_API_KEY]')

        // 3C. Layer 4 Cross-Agent Private Memory Zero-Leak:
        // Querying Liora directly for Clair's secret keyword MUST return 0 hits!
        const crossLeakSearch = await memory.searchMemory({
          agentId: 'liora',
          query: 'SILVER_HALIDE_SECRET_99 暗房胶片废片',
          allowDownloadWait: true,
        })
        expect(crossLeakSearch.hits).toHaveLength(0)

        // Meanwhile Clair herself CAN recall her own private item!
        const clairOwnSearch = await memory.searchMemory({
          agentId: 'clair',
          query: 'SILVER_HALIDE_SECRET_99 暗房胶片废片',
          allowDownloadWait: true,
        })
        expect(clairOwnSearch.hits.some(h => h.itemId === 'm_clair_secret99')).toBe(true)
      } finally {
        memFork.dispose()
        coreFork.dispose()
        await new Promise(resolve => setTimeout(resolve, 40))
      }
    },
    120_000,
  )
})
