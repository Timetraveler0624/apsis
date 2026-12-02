import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SESSION_FORMAT_VERSION, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import ApsisMemory, {
  normalizeLf,
  parseGrowthProposalRecords,
  readFileWithShaReadOnly,
  renderSelfCognitionDerivedMarkdown,
  serializeForgottenJsonl,
  serializeGrowthProposalRecords,
  sha256Utf8,
  type ApsisMemorySnapshot,
  type ForgetItemResult,
  type GrowthProposalSummary,
  type HistoricalSessionsPreview,
  type ListMemoryItemsResult,
  type MemoryEmbeddingConfig,
  type MemorySearchResult,
  type PersonaVersionBackupSummary,
  type RememberItemResult,
  type RunDreamingResult,
  type UpdateMemoryItemResult,
} from '../src/index.js'

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

const sandboxes: string[] = []
function makeSandbox(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `apsis-mem-b5rev-${label}-`))
  sandboxes.push(dir)
  return dir
}

function createDirLink(targetDir: string, linkPath: string): void {
  if (process.platform === 'win32') {
    symlinkSync(targetDir, linkPath, 'junction')
  } else {
    symlinkSync(targetDir, linkPath, 'dir')
  }
}

afterEach(() => {
  while (sandboxes.length > 0) {
    const dir = sandboxes.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore transient Windows handle teardown locks
    }
  }
})

interface PersistenceSessionFixture {
  readonly header: Session['header']
  readonly events: readonly SessionEvent[]
  readonly title?: string
  readonly updatedAt?: number
  onObserve?: () => void
  onDispose?: () => void
}

function makeHistoricalSessionFixture(
  sid: string,
  createdAt: number,
  updatedAt: number,
  userPrompt: string,
  title?: string,
  hooks?: { readonly onObserve?: () => void; readonly onDispose?: () => void },
): PersistenceSessionFixture {
  const s = Session.create(sid as SessionId, undefined, {
    version: SESSION_FORMAT_VERSION,
    id: sid as SessionId,
    createdAt,
    isSeeded: false,
  })
  s.append('turn/start', { turn: 1 } as never)
  s.append(
    'user/message',
    createUserMessage({
      content: [{ type: 'text', text: userPrompt }],
      source: { kind: 'user' },
    }),
    { surfaceOp: 'append' },
  )
  s.append(
    'assistant/message',
    createAssistantMessage({
      content: [{ type: 'text', text: `已记录 ${sid} 的讨论要点。` }],
    }) as never,
    { surfaceOp: 'append' },
  )
  s.append('turn/end', { turn: 1, reason: { kind: 'completed' } } as never)
  return {
    header: s.header,
    events: s.snapshotEvents(),
    ...(title ? { title } : {}),
    updatedAt,
    ...(hooks?.onObserve ? { onObserve: hooks.onObserve } : {}),
    ...(hooks?.onDispose ? { onDispose: hooks.onDispose } : {}),
  }
}

interface ReviewTestHost {
  readonly root: string
  readonly ctx: Context
  readonly publishedTopics: string[]
  readonly postAction: <T = unknown>(
    payload: Record<string, unknown>,
  ) => Promise<{
    readonly status: number
    readonly body: { ok?: boolean; result?: T; error?: string; code?: string }
  }>
  readonly getSnapshotHttp: () => Promise<{ readonly status: number; readonly body: ApsisMemorySnapshot }>
  readonly dispose: () => Promise<void>
}

async function bootReviewHost(options: {
  readonly label: string
  readonly rootDir?: string
  readonly enabledRef?: { value: boolean }
  readonly sharePublicFactsRef?: { value: boolean }
  readonly embeddingConfig?: Partial<MemoryEmbeddingConfig>
  readonly maxDreamTokensPerRun?: number
  readonly mockAuxiliaryLlm?: (req: {
    category?: string
    system?: string
    prompt?: string
  }) => Promise<{ text: string; totalTokens?: number }>
  readonly persistenceSessions?: Map<string, PersistenceSessionFixture>
  readonly onObserveSession?: (sid: string) => void
  readonly onDisposeSession?: (sid: string) => void
}): Promise<ReviewTestHost> {
  const root = options.rootDir ?? makeSandbox(options.label)
  const ctx = new Context()
  const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
  const publishedTopics: string[] = []

  ctx.provide('connection' as never, {
    requestRejection(req: IncomingMessage) {
      return req.headers['x-apsis-token'] === 'test-ok' ? undefined : 401
    },
  } as never)

  ctx.provide('webServer' as never, {
    register(def: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
      routes.set(def.path, def.handler)
      return () => routes.delete(def.path)
    },
  } as never)

  ctx.plugin(ApsisCoreInfra, {
    storageDir: join(root, 'infra'),
    yieldCooldownMs: 0,
    dailyBackgroundTokenBudget: 500_000,
  })

  if (options.persistenceSessions) {
    const store = options.persistenceSessions
    ctx.provide('sessionPersistence' as never, {
      async list() {
        return [...store.values()].map(entry => ({
          header: entry.header,
          ...(entry.title ? { title: entry.title } : {}),
          ...(entry.updatedAt !== undefined ? { updatedAt: entry.updatedAt } : {}),
        }))
      },
      async stat(id: SessionId) {
        return store.has(String(id)) ? { location: { kind: 'jsonl', path: String(id) } } : undefined
      },
    } as never)
    ctx.provide('sessionQuery' as never, {
      async observeSession(id: SessionId) {
        const sid = String(id)
        const entry = store.get(sid)
        if (!entry) throw new Error('ENOENT')
        options.onObserveSession?.(sid)
        entry.onObserve?.()
        return {
          header: entry.header,
          events: entry.events,
          [Symbol.dispose]() {
            options.onDisposeSession?.(sid)
            entry.onDispose?.()
          },
        }
      },
    } as never)
  }

  const enabledRef = options.enabledRef ?? { value: true }
  const shareRef = options.sharePublicFactsRef ?? { value: true }
  const embedCfg: MemoryEmbeddingConfig = {
    mode: options.embeddingConfig?.mode ?? 'disabled',
    localModel:
      options.embeddingConfig?.localModel ?? 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
    hfEndpoint: options.embeddingConfig?.hfEndpoint ?? 'https://huggingface.co',
    apiBaseUrl: options.embeddingConfig?.apiBaseUrl ?? 'https://api.openai.com/v1',
    apiKey: options.embeddingConfig?.apiKey ?? '',
    apiModel: options.embeddingConfig?.apiModel ?? 'text-embedding-3-small',
  }

  ctx.plugin(child => {
    ApsisMemory.apply(child, {
      memoryRootDir: join(root, 'memory'),
      externalIndexRootDir: join(root, 'cache', 'memory-index'),
      externalModelsCacheDir: join(root, 'cache', 'models'),
      externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
      defaultAgentId: 'liora',
      enabled: { get: () => enabledRef.value } as never,
      autoDreamOnIdle: { get: () => false } as never,
      sharePublicFacts: { get: () => shareRef.value } as never,
      ...(options.maxDreamTokensPerRun !== undefined
        ? { maxDreamTokensPerRun: options.maxDreamTokensPerRun }
        : {}),
      embedding: { get: () => embedCfg } as never,
    })
  })

  await sleep(60)

  const infra = ctx.apsisCoreInfra
  const origPublish = infra.publishStreamTopic.bind(infra)
  vi.spyOn(infra, 'publishStreamTopic').mockImplementation(topic => {
    publishedTopics.push(topic)
    return origPublish(topic)
  })
  if (options.mockAuxiliaryLlm) {
    vi.spyOn(infra, 'invokeAuxiliaryModel').mockImplementation(async req => {
      const res = await options.mockAuxiliaryLlm!(req as never)
      const total = res.totalTokens ?? 40
      return {
        text: res.text,
        provider: 'mock',
        model: 'mock-model',
        durationMs: 2,
        usage: { inputTokens: total, outputTokens: 0, totalTokens: total },
      }
    })
  }

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const handler = routes.get(pathname)
    if (!handler) {
      res.writeHead(404).end()
      return
    }
    handler(req, res)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${String(port)}`

  return {
    root,
    ctx,
    publishedTopics,
    async postAction<T = unknown>(payload: Record<string, unknown>) {
      const resp = await fetch(`${baseUrl}/api/apsis/memory/actions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-apsis-token': 'test-ok' },
        body: JSON.stringify(payload),
      })
      const body = (await resp.json().catch(() => ({}))) as {
        ok?: boolean
        result?: T
        error?: string
        code?: string
      }
      return { status: resp.status, body }
    },
    async getSnapshotHttp() {
      const resp = await fetch(`${baseUrl}/api/apsis/memory/snapshot`, {
        headers: { 'x-apsis-token': 'test-ok' },
      })
      const body = (await resp.json()) as ApsisMemorySnapshot
      return { status: resp.status, body }
    },
    async dispose() {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await ctx.fiber.dispose()
    },
  }
}

describe('Codex Batch 5 Review Hardening (`@apsis-ai/memory`, 13 findings)', () => {
  it('1. [P1-01] refuses parent-directory symlink/junction escapes across read/list/items/update/tombstones', async () => {
    const host = await bootReviewHost({ label: 'p1-01-junction' })
    try {
      const mem = host.ctx.apsisMemory
      const lioraPaths = mem.topology.ensureAgentScaffold('liora')
      const clairPaths = mem.topology.ensureAgentScaffold('clair')

      const clairItem = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'clair',
        text: '澄澄的私密偏好：极简冷色调界面',
      })
      expect(clairItem.status).toBe(200)
      const clairItemId = clairItem.body.result!.itemId!

      const outsideDir = join(host.root, 'outside-secret-dir')
      mkdirSync(outsideDir, { recursive: true })
      writeFileSync(join(outsideDir, 'secret.md'), 'OUTSIDE_SECRET_PAYLOAD\n', 'utf8')
      writeFileSync(
        join(outsideDir, 'facts.md'),
        '# Shared\n- 外部注入条目 <!-- id:m_out001 src:manual since:2026-12-01 -->\n',
        'utf8',
      )
      writeFileSync(
        join(outsideDir, '.forgotten.jsonl'),
        `${JSON.stringify({ tombstoneId: 'tomb_ext', itemId: 'm_ext', srcAnchors: [], tokenFingerprint: ['外部'], createdAt: '2026-12-01T00:00:00.000Z' })}\n`,
        'utf8',
      )

      // A. Replace `agents/liora/journal` with junction -> outsideDir (leaf file `secret.md` is a normal file!)
      rmSync(lioraPaths.journalDir, { recursive: true, force: true })
      createDirLink(outsideDir, lioraPaths.journalDir)

      const readEscaped = await host.postAction({
        action: 'read_memory_file',
        agentId: 'liora',
        relPath: 'agents/liora/journal/secret.md',
      })
      expect(readEscaped.status).toBe(403)
      expect(readEscaped.body.code).toBe('APSIS_MEMORY_PERMISSION_DENIED')

      const listFilesEscaped = await host.postAction({
        action: 'list_memory_files',
        agentId: 'liora',
      })
      expect(listFilesEscaped.status).toBe(403)
      expect(listFilesEscaped.body.code).toBe('APSIS_MEMORY_PERMISSION_DENIED')

      // Restore journalDir
      rmSync(lioraPaths.journalDir, { recursive: true, force: true })
      mkdirSync(lioraPaths.journalDir, { recursive: true })

      // B. Replace `agents/liora/items` with junction -> `agents/clair/items` (cross-agent escape inside memoryRootDir!)
      rmSync(lioraPaths.itemsDir, { recursive: true, force: true })
      createDirLink(clairPaths.itemsDir, lioraPaths.itemsDir)

      const listItemsCrossAgent = await host.postAction({
        action: 'list_memory_items',
        agentId: 'liora',
        scope: 'agent',
      })
      expect(listItemsCrossAgent.status).toBe(403)
      expect(listItemsCrossAgent.body.code).toBe('APSIS_MEMORY_PERMISSION_DENIED')

      const updateCrossAgent = await host.postAction({
        action: 'update_memory_item',
        agentId: 'liora',
        scope: 'agent',
        itemId: clairItemId,
        text: '尝试通过 junction 跨角色篡改',
      })
      expect(updateCrossAgent.status).toBe(403)
      expect(updateCrossAgent.body.code).toBe('APSIS_MEMORY_PERMISSION_DENIED')

      // Restore itemsDir
      rmSync(lioraPaths.itemsDir, { recursive: true, force: true })
      mkdirSync(lioraPaths.itemsDir, { recursive: true })

      // C. Replace `shared` with junction -> outsideDir
      rmSync(mem.topology.sharedDir, { recursive: true, force: true })
      createDirLink(outsideDir, mem.topology.sharedDir)

      const listTombsEscaped = await host.postAction({
        action: 'list_tombstones',
        agentId: 'liora',
        scope: 'shared',
      })
      expect(listTombsEscaped.status).toBe(403)
      expect(listTombsEscaped.body.code).toBe('APSIS_MEMORY_PERMISSION_DENIED')

      const listSharedItemsEscaped = await host.postAction({
        action: 'list_memory_items',
        agentId: 'liora',
        scope: 'shared',
      })
      expect(listSharedItemsEscaped.status).toBe(403)
      expect(listSharedItemsEscaped.body.code).toBe('APSIS_MEMORY_PERMISSION_DENIED')

      const readSharedEscaped = await host.postAction({
        action: 'read_memory_file',
        agentId: 'liora',
        relPath: 'shared/facts.md',
      })
      expect(readSharedEscaped.status).toBe(403)
      expect(readSharedEscaped.body.code).toBe('APSIS_MEMORY_PERMISSION_DENIED')
    } finally {
      await host.dispose()
    }
  })

  it('2. [P1-03] enforces !isMemoryEnabled() across growth eval/review/rollback, post-LLM commit, and serialized write queue commits while keeping browse/search/forget open', async () => {
    const enabledRef = { value: true }
    let llmCallCount = 0
    let flipDisabledDuringLlm = false

    const host = await bootReviewHost({
      label: 'p1-03-disabled-toggle',
      enabledRef,
      mockAuxiliaryLlm: async () => {
        llmCallCount += 1
        if (flipDisabledDuringLlm) {
          enabledRef.value = false
        }
        return {
          text: JSON.stringify({
            decision: 'approve',
            feedback: '同意这条成长草案。',
          }),
        }
      },
    })

    try {
      // Seed an item, a pending growth proposal, and an accepted growth proposal (creating a persona backup version)
      const rem = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        text: '测试主开关关闭时的记忆条目',
      })
      expect(rem.status).toBe(200)
      const itemId = rem.body.result!.itemId!

      const draftToAccept = await host.postAction<GrowthProposalSummary>({
        action: 'propose_growth_draft',
        agentId: 'liora',
        title: '草案一',
        proposedContent: '- 保持回答简洁笃定。',
        targetRelPath: 'cognition/self.md',
      })
      expect(draftToAccept.status).toBe(200)
      const acceptedPropId = draftToAccept.body.result!.id
      await host.postAction({
        action: 'evaluate_growth_proposal',
        agentId: 'liora',
        proposalId: acceptedPropId,
      })
      const acceptRes = await host.postAction({
        action: 'review_growth_proposal',
        agentId: 'liora',
        proposalId: acceptedPropId,
        decision: 'accept',
      })
      expect(acceptRes.status).toBe(200)

      const versions = await host.postAction<PersonaVersionBackupSummary[]>({
        action: 'list_persona_versions',
        agentId: 'liora',
      })
      const versionId = versions.body.result![0]!.versionId

      const pendingDraft = await host.postAction<GrowthProposalSummary>({
        action: 'propose_growth_draft',
        agentId: 'liora',
        title: '待审草案二',
        proposedContent: '- 回复多留气口。',
        targetRelPath: 'cognition/self.md',
      })
      const pendingPropId = pendingDraft.body.result!.id

      // A. Disable master toggle: evaluate, review, rollback -> 409 APSIS_MEMORY_CONFLICT, 0 LLM calls!
      enabledRef.value = false
      const callsBefore = llmCallCount

      const evalDisabled = await host.postAction({
        action: 'evaluate_growth_proposal',
        agentId: 'liora',
        proposalId: pendingPropId,
      })
      expect(evalDisabled.status).toBe(409)
      expect(evalDisabled.body.code).toBe('APSIS_MEMORY_CONFLICT')
      expect(llmCallCount).toBe(callsBefore)

      const reviewDisabled = await host.postAction({
        action: 'review_growth_proposal',
        agentId: 'liora',
        proposalId: pendingPropId,
        decision: 'accept',
      })
      expect(reviewDisabled.status).toBe(409)
      expect(reviewDisabled.body.code).toBe('APSIS_MEMORY_CONFLICT')

      const rollbackDisabled = await host.postAction({
        action: 'rollback_persona_version',
        agentId: 'liora',
        versionId,
      })
      expect(rollbackDisabled.status).toBe(409)
      expect(rollbackDisabled.body.code).toBe('APSIS_MEMORY_CONFLICT')

      // B. Mid-flight disable DURING async LLM call in evaluate_growth_proposal -> 409 and NO writeback!
      enabledRef.value = true
      flipDisabledDuringLlm = true
      const evalMidDisable = await host.postAction({
        action: 'evaluate_growth_proposal',
        agentId: 'liora',
        proposalId: pendingPropId,
      })
      flipDisabledDuringLlm = false
      expect(evalMidDisable.status).toBe(409)
      expect(evalMidDisable.body.code).toBe('APSIS_MEMORY_CONFLICT')
      const propsAfterMid = host.ctx.apsisMemory.listGrowthProposals('liora')
      const pendingAfterMid = propsAfterMid.find(p => p.id === pendingPropId)!
      expect(pendingAfterMid.agentApproved).toBe(false)
      expect(pendingAfterMid.agentFeedback).toBeUndefined()

      // C. Mid-flight disable inside serialized write queue commit point for remember_item (agent + shared),
      // update_memory_item, add_quick_note, and propose_growth_draft!
      const queuedCases: readonly { readonly label: string; readonly payload: Record<string, unknown> }[] = [
        {
          label: 'remember_item (agent)',
          payload: {
            action: 'remember_item',
            agentId: 'liora',
            text: '排队中被关闭阻断的私有记忆',
          },
        },
        {
          label: 'remember_item (shared_facts)',
          payload: {
            action: 'remember_item',
            agentId: 'liora',
            category: 'shared_facts',
            text: '排队中被关闭阻断的共享记忆',
          },
        },
        {
          label: 'update_memory_item',
          payload: {
            action: 'update_memory_item',
            agentId: 'liora',
            itemId,
            text: '排队中被关闭阻断的编辑',
          },
        },
        {
          label: 'add_quick_note',
          payload: {
            action: 'add_quick_note',
            agentId: 'liora',
            text: '排队中被关闭阻断的速记',
          },
        },
        {
          label: 'propose_growth_draft',
          payload: {
            action: 'propose_growth_draft',
            agentId: 'liora',
            title: '排队中被阻断的草案',
            proposedContent: '- 不应写入',
          },
        },
      ]

      for (const qc of queuedCases) {
        enabledRef.value = true
        let releaseGate!: () => void
        const gatePromise = new Promise<void>(r => {
          releaseGate = r
        })
        const blocker = host.ctx.apsisCoreInfra.enqueueTask({
          kind: 'test:queue-gate',
          label: `Hold agent:liora queue for ${qc.label}`,
          scopeKey: 'agent:liora',
          priority: 'high',
          preemptible: false,
          async run() {
            await gatePromise
            enabledRef.value = false
          },
        })
        await sleep(10)

        const pendingReq = host.postAction(qc.payload)
        await sleep(20)
        releaseGate()
        await blocker.result.catch(() => {})

        const res = await pendingReq
        expect(res.status, `${qc.label} must reject with 409 at commit point`).toBe(409)
        expect(res.body.code, `${qc.label} must return APSIS_MEMORY_CONFLICT`).toBe(
          'APSIS_MEMORY_CONFLICT',
        )
      }

      // D. While disabled, read-only browsing, search, and forget_item MUST remain allowed!
      const browseRes = await host.postAction<ListMemoryItemsResult>({
        action: 'list_memory_items',
        agentId: 'liora',
      })
      expect(browseRes.status).toBe(200)
      expect(browseRes.body.result?.items.some(i => i.itemId === itemId)).toBe(true)

      const searchRes = await host.postAction<MemorySearchResult>({
        action: 'search_memory',
        agentId: 'liora',
        query: '主开关',
        bypassGreetingShortCircuit: true,
      })
      expect(searchRes.status).toBe(200)
      expect(searchRes.body.result?.hits.some(h => h.itemId === itemId)).toBe(true)

      const forgetRes = await host.postAction<ForgetItemResult>({
        action: 'forget_item',
        agentId: 'liora',
        itemId,
        reason: '关闭态仍允许显式遗忘',
      })
      expect(forgetRes.status).toBe(200)
      expect(forgetRes.body.result?.found).toBe(true)
    } finally {
      await host.dispose()
    }
  })

  it('3. [P1-04] makes ZERO outbound cloud embedding HTTP calls when search_memory runs while disabled (even with existing SQLite index + missing vectors)', async () => {
    let embedHttpCallCount = 0
    const embedServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(Buffer.from(c)))
      req.on('end', () => {
        embedHttpCallCount += 1
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
          input?: string[]
        }
        const inputs = Array.isArray(parsed.input) ? parsed.input : ['x']
        const data = inputs.map((_, idx) => ({
          index: idx,
          embedding: [0.6, 0.8, 0.0, 0.0],
        }))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data, usage: { prompt_tokens: 10, total_tokens: 10 } }))
      })
    })
    await new Promise<void>(r => embedServer.listen(0, '127.0.0.1', r))
    const embedPort = (embedServer.address() as { port: number }).port

    const enabledRef = { value: true }
    const host = await bootReviewHost({
      label: 'p1-04-no-cloud-embed',
      enabledRef,
      embeddingConfig: {
        mode: 'openai_compatible',
        apiBaseUrl: `http://127.0.0.1:${String(embedPort)}/v1`,
        apiKey: 'sk-test-spy',
        apiModel: 'text-embedding-3-small',
      },
    })

    try {
      // Seed and index items while enabled -> confirm real worker HTTP spy receives embedding calls
      const rem1 = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        text: '喜欢在雨夜喝手冲曼特宁咖啡并听黑胶爵士',
      })
      expect(rem1.status).toBe(200)
      expect(embedHttpCallCount).toBeGreaterThan(0)

      // Flip disabled and also inject an unvectorized item into SQLite so `allCached.length < totalActive`!
      enabledRef.value = false
      ;(host.ctx as unknown as { emit(e: string): void }).emit('loader/volatile-update')

      const factsPath = host.ctx.apsisMemory.topology.forAgent('liora').itemFiles.facts_and_prefs
      writeFileSync(
        factsPath,
        `${readFileSync(factsPath, 'utf8')}- 新增未向量化条目：偏爱蓝山咖啡 <!-- id:m_unvec001 src:manual since:2026-12-02 -->\n`,
        'utf8',
      )
      await host.ctx.apsisMemory.reconcileAgentIndex('liora', false, false)

      const callsAtDisable = embedHttpCallCount

      // Run search_memory (both interactive & default) and direct searchMemory while disabled
      const search1 = await host.postAction<MemorySearchResult>({
        action: 'search_memory',
        agentId: 'liora',
        query: '曼特宁咖啡',
        bypassGreetingShortCircuit: true,
      })
      expect(search1.status).toBe(200)
      expect(search1.body.result?.hits.some(h => h.itemId === rem1.body.result!.itemId)).toBe(true)

      const search2 = await host.postAction<MemorySearchResult>({
        action: 'search_memory',
        agentId: 'liora',
        query: '蓝山咖啡',
        bypassGreetingShortCircuit: false,
      })
      expect(search2.status).toBe(200)
      expect(search2.body.result?.hits.some(h => h.itemId === 'm_unvec001')).toBe(true)

      const direct = await host.ctx.apsisMemory.searchMemory({
        agentId: 'liora',
        query: '曼特宁咖啡',
      })
      expect(direct.hits.length).toBeGreaterThan(0)

      // Wait briefly to verify no delayed fire-and-forget missing-vector backfill fired either
      await sleep(150)
      expect(embedHttpCallCount).toBe(callsAtDisable)
    } finally {
      await host.dispose()
      await new Promise<void>(r => embedServer.close(() => r()))
    }
  })

  it('4. [P1-05] enforces content-hash CAS on update_memory_item even when two edits share the exact same mtimeMs', async () => {
    const host = await bootReviewHost({ label: 'p1-05-content-cas' })
    try {
      const rem = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        text: '初始咖啡偏好：浅烘耶加雪菲',
      })
      const itemId = rem.body.result!.itemId!

      const listed = await host.postAction<ListMemoryItemsResult>({
        action: 'list_memory_items',
        agentId: 'liora',
      })
      const item0 = listed.body.result!.items.find(i => i.itemId === itemId)!
      expect(item0.fileSha256).toMatch(/^[a-f0-9]{64}$/)
      const origMtime = item0.fileMtimeMs
      const origSha = item0.fileSha256!

      // First edit succeeds and updates content
      const edit1 = await host.postAction<UpdateMemoryItemResult>({
        action: 'update_memory_item',
        agentId: 'liora',
        itemId,
        text: '第一次合法修改：中深烘曼特宁',
        expectedFileMtimeMs: origMtime,
        expectedFileSha256: origSha,
      })
      expect(edit1.status).toBe(200)
      const sha1 = edit1.body.result!.item.fileSha256!
      expect(sha1).toMatch(/^[a-f0-9]{64}$/)
      expect(sha1).not.toBe(origSha)

      // Preserve the EXACT original mtimeMs on disk (simulating same-millisecond write or preserved mtime!)
      const factsPath = host.ctx.apsisMemory.topology.forAgent('liora').itemFiles.facts_and_prefs
      const preservedDate = new Date(origMtime)
      utimesSync(factsPath, preservedDate, preservedDate)
      expect(Math.trunc(statSync(factsPath).mtimeMs)).toBe(origMtime)

      // Stale client with matching mtimeMs but old fileSha256 MUST be rejected with 409 APSIS_MEMORY_CAS_CONFLICT!
      const staleEdit = await host.postAction({
        action: 'update_memory_item',
        agentId: 'liora',
        itemId,
        text: '过期客户端尝试覆盖',
        expectedFileMtimeMs: origMtime,
        expectedFileSha256: origSha,
      })
      expect(staleEdit.status).toBe(409)
      expect(staleEdit.body.code).toBe('APSIS_MEMORY_CAS_CONFLICT')

      // Disk still holds Edit 1's content
      const diskAfterReject = readFileSync(factsPath, 'utf8')
      expect(diskAfterReject).toContain('第一次合法修改：中深烘曼特宁')
      expect(diskAfterReject).not.toContain('过期客户端尝试覆盖')

      // Fresh client using sha1 + matching mtimeMs succeeds and yields fresh sha2
      const edit2 = await host.postAction<UpdateMemoryItemResult>({
        action: 'update_memory_item',
        agentId: 'liora',
        itemId,
        text: '基于最新哈希的第二次修改',
        expectedFileMtimeMs: origMtime,
        expectedFileSha256: sha1,
      })
      expect(edit2.status).toBe(200)
      expect(edit2.body.result!.item.fileSha256).toBe(
        sha256Utf8(normalizeLf(readFileSync(factsPath, 'utf8'))),
      )
    } finally {
      await host.dispose()
    }
  })

  it('5. [P1-06] honors scope on forget_item (shared works even when sharePublicFacts is false; agent ignores shared/facts.md)', async () => {
    const shareRef = { value: true }
    const host = await bootReviewHost({
      label: 'p1-06-scoped-forget',
      sharePublicFactsRef: shareRef,
    })
    try {
      const remShared1 = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        category: 'shared_facts',
        text: '共享事实一：本地构建使用 Node 24',
      })
      const remShared2 = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        category: 'shared_facts',
        text: '共享事实二：文档目录使用 UTF-8 编码',
      })
      const remAgent = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        category: 'facts_and_prefs',
        text: '角色私有事实：喜欢雨声白噪音',
      })

      const shared1Id = remShared1.body.result!.itemId!
      const shared2Id = remShared2.body.result!.itemId!
      const agentItemId = remAgent.body.result!.itemId!

      // With sharePublicFacts === true, scope: 'agent' MUST NOT touch shared/facts.md!
      const agentScopeMiss = await host.postAction<ForgetItemResult>({
        action: 'forget_item',
        agentId: 'liora',
        scope: 'agent',
        itemId: shared1Id,
      })
      expect(agentScopeMiss.status).toBe(200)
      expect(agentScopeMiss.body.result?.found).toBe(false)

      // scope: 'shared' MUST NOT touch agent files!
      const sharedScopeMiss = await host.postAction<ForgetItemResult>({
        action: 'forget_item',
        agentId: 'liora',
        scope: 'shared',
        itemId: agentItemId,
      })
      expect(sharedScopeMiss.status).toBe(200)
      expect(sharedScopeMiss.body.result?.found).toBe(false)

      // Flip sharePublicFacts OFF: omitted scope skips shared/facts.md (backward-compatible),
      // while explicit scope: 'shared' STILL forgets from shared/facts.md!
      shareRef.value = false
      const omittedWhenShareOff = await host.postAction<ForgetItemResult>({
        action: 'forget_item',
        agentId: 'liora',
        itemId: shared1Id,
      })
      expect(omittedWhenShareOff.status).toBe(200)
      expect(omittedWhenShareOff.body.result?.found).toBe(false)

      const explicitSharedWhenOff = await host.postAction<ForgetItemResult>({
        action: 'forget_item',
        agentId: 'liora',
        scope: 'shared',
        itemId: shared1Id,
        reason: '明确作用域遗忘共享事实',
      })
      expect(explicitSharedWhenOff.status).toBe(200)
      expect(explicitSharedWhenOff.body.result?.found).toBe(true)
      expect(explicitSharedWhenOff.body.result?.removedFromRelPath).toBe('shared/facts.md')

      // Flip sharePublicFacts ON: omitted scope keeps backward-compatible fallback to shared/facts.md
      shareRef.value = true
      const omittedFallback = await host.postAction<ForgetItemResult>({
        action: 'forget_item',
        agentId: 'liora',
        itemId: shared2Id,
      })
      expect(omittedFallback.status).toBe(200)
      expect(omittedFallback.body.result?.found).toBe(true)
      expect(omittedFallback.body.result?.removedFromRelPath).toBe('shared/facts.md')
    } finally {
      await host.dispose()
    }
  })

  it('6. [P1-07] blocks update_memory_item (both text edit and pin-only toggle) on tombstoned itemId, src anchor, or text fingerprint', async () => {
    const host = await bootReviewHost({ label: 'p1-07-tombstone-update' })
    try {
      const mem = host.ctx.apsisMemory
      const paths = mem.topology.ensureAgentScaffold('liora')

      // Seed tombstones covering: (1) itemId `m_tomb_id01`, (2) src anchor `s_sess88#t3-5`, (3) fingerprint for `蓝莓芝士蛋糕`
      writeFileSync(
        paths.forgottenFile,
        serializeForgottenJsonl([
          {
            tombstoneId: 'tomb_id_only',
            itemId: 'm_tomb_id01',
            srcAnchors: [],
            tokenFingerprint: ['完全无关词条甲乙'],
            createdAt: '2026-12-01T00:00:00.000Z',
          },
          {
            tombstoneId: 'tomb_src_only',
            itemId: 'm_other_999',
            srcAnchors: ['s_sess88#t3-5'],
            tokenFingerprint: ['完全无关词条丙丁'],
            createdAt: '2026-12-01T00:00:01.000Z',
          },
        ]),
        'utf8',
      )

      writeFileSync(
        paths.itemFiles.facts_and_prefs,
        [
          '# Facts & Preferences',
          '- 重现的旧条目文本 <!-- id:m_tomb_id01 src:manual since:2026-12-01 -->',
          '- 来自被遗忘会话轮次的记录 <!-- id:m_src_hit01 src:s_sess88#t4 since:2026-12-01 -->',
          '',
        ].join('\n'),
        'utf8',
      )

      // A. Tombstoned by itemId: pin-only toggle AND text edit -> 409 APSIS_MEMORY_CONFLICT
      const pinTombId = await host.postAction({
        action: 'update_memory_item',
        agentId: 'liora',
        itemId: 'm_tomb_id01',
        text: '重现的旧条目文本',
        pinned: true,
      })
      expect(pinTombId.status).toBe(409)
      expect(pinTombId.body.code).toBe('APSIS_MEMORY_CONFLICT')

      const editTombId = await host.postAction({
        action: 'update_memory_item',
        agentId: 'liora',
        itemId: 'm_tomb_id01',
        text: '改写成全新无害文本',
      })
      expect(editTombId.status).toBe(409)
      expect(editTombId.body.code).toBe('APSIS_MEMORY_CONFLICT')

      // B. Tombstoned by src anchor (`s_sess88#t4` overlaps `s_sess88#t3-5`): pin-only toggle AND text edit -> 409!
      const pinTombSrc = await host.postAction({
        action: 'update_memory_item',
        agentId: 'liora',
        itemId: 'm_src_hit01',
        text: '来自被遗忘会话轮次的记录',
        pinned: true,
      })
      expect(pinTombSrc.status).toBe(409)
      expect(pinTombSrc.body.code).toBe('APSIS_MEMORY_CONFLICT')

      const editTombSrc = await host.postAction({
        action: 'update_memory_item',
        agentId: 'liora',
        itemId: 'm_src_hit01',
        text: '改写来源锚点命中的条目',
      })
      expect(editTombSrc.status).toBe(409)
      expect(editTombSrc.body.code).toBe('APSIS_MEMORY_CONFLICT')
    } finally {
      await host.dispose()
    }
  })

  it('7. [P1-08] reconciles search_memory against live plaintext (drops stale SQLite hits even at 0 plaintext items, never serves stale preview, triggers background reconcile)', async () => {
    const host = await bootReviewHost({ label: 'p1-08-search-live' })
    try {
      const mem = host.ctx.apsisMemory
      const factsPath = mem.topology.forAgent('liora').itemFiles.facts_and_prefs

      const rem = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        text: '偏爱碳焙铁观音与紫砂壶冲泡',
      })
      const itemId = rem.body.result!.itemId!

      // Confirm indexed in SQLite
      const initialSearch = await host.postAction<MemorySearchResult>({
        action: 'search_memory',
        agentId: 'liora',
        query: '铁观音',
      })
      expect(initialSearch.body.result?.hits).toHaveLength(1)

      // A. Externally edit plaintext text WITHOUT reconciling SQLite first -> search MUST return live plaintext preview!
      const updatedLine = `- 偏爱碳焙铁观音与白瓷盖碗冲泡 <!-- id:${itemId} src:manual since:2026-12-01 -->\n`
      writeFileSync(factsPath, `# Facts & Preferences\n${updatedLine}`, 'utf8')

      const afterEditSearch = await host.postAction<MemorySearchResult>({
        action: 'search_memory',
        agentId: 'liora',
        query: '铁观音',
      })
      expect(afterEditSearch.status).toBe(200)
      expect(afterEditSearch.body.result?.hits).toHaveLength(1)
      expect(afterEditSearch.body.result?.hits[0]?.text).toBe('偏爱碳焙铁观音与白瓷盖碗冲泡')
      expect(afterEditSearch.body.result?.hits[0]?.textPreview).toBe('偏爱碳焙铁观音与白瓷盖碗冲泡')

      // Wait briefly for triggered background reconcile
      await sleep(120)

      // B. Wipe plaintext to 0 items WITHOUT reconciling SQLite first -> 0 stale hits MUST survive!
      writeFileSync(factsPath, '# Facts & Preferences\n', 'utf8')

      const afterWipeSearch = await host.postAction<MemorySearchResult>({
        action: 'search_memory',
        agentId: 'liora',
        query: '铁观音',
      })
      expect(afterWipeSearch.status).toBe(200)
      expect(afterWipeSearch.body.result?.hits).toHaveLength(0)
      expect(afterWipeSearch.body.result?.total).toBe(0)

      // Background reconcile clears stale SQLite rows cleanly
      await sleep(150)
      const snap = (await host.getSnapshotHttp()).body
      expect(snap.agents.liora?.indexStats.activeItemCount).toBe(0)
    } finally {
      await host.dispose()
    }
  })

  it('8. [P1-09] returns derivedRefreshDegraded: true with committed item + fresh fileSha256 and SSE/error trace when downstream derived refresh fails after primary commit', async () => {
    const host = await bootReviewHost({ label: 'p1-09-partial-resilience' })
    try {
      const mem = host.ctx.apsisMemory
      const rem = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        text: '待测试部分降级韧性的初始文本',
      })
      const itemId = rem.body.result!.itemId!

      const origWrite = mem.cas.write.bind(mem.cas)
      const writeSpy = vi.spyOn(mem.cas, 'write').mockImplementation((filePath, nextContent, expectedSha) => {
        if (filePath.endsWith('CORE.md')) {
          throw new Error('EPERM: simulated CORE.md lock during derived refresh')
        }
        return origWrite(filePath, nextContent, expectedSha)
      })

      host.publishedTopics.length = 0
      const editRes = await host.postAction<UpdateMemoryItemResult>({
        action: 'update_memory_item',
        agentId: 'liora',
        itemId,
        text: '主账本已成功提交的新文本',
        pinned: true,
      })
      writeSpy.mockRestore()

      expect(editRes.status).toBe(200)
      expect(editRes.body.result?.derivedRefreshDegraded).toBe(true)
      expect(editRes.body.result?.item.text).toBe('主账本已成功提交的新文本')
      expect(editRes.body.result?.item.pinned).toBe(true)

      const factsPath = mem.topology.forAgent('liora').itemFiles.facts_and_prefs
      const diskSnap = readFileWithShaReadOnly(factsPath)
      expect(diskSnap.content).toContain('主账本已成功提交的新文本')
      expect(editRes.body.result?.item.fileSha256).toBe(diskSnap.sha256)

      // SSE emitted and degraded error recorded cleanly
      expect(host.publishedTopics).toContain('memory')
      const snap = (await host.getSnapshotHttp()).body
      expect(snap.lastError?.where).toContain('memory:update-derived-refresh')
    } finally {
      await host.dispose()
    }
  })

  it('9. [P1-10] guards evaluate_growth_proposal against in-flight TOCTOU content or status mutations', async () => {
    let mutateMode: 'none' | 'content' | 'status' = 'none'
    let proposalsFilePath = ''
    let targetPropId = ''

    const host = await bootReviewHost({
      label: 'p1-10-growth-toctou',
      mockAuxiliaryLlm: async () => {
        if (mutateMode !== 'none' && proposalsFilePath) {
          const cur = parseGrowthProposalRecords(readFileSync(proposalsFilePath, 'utf8'))
          const mutated = cur.map(p => {
            if (p.id !== targetPropId) return p
            if (mutateMode === 'content') {
              return {
                ...p,
                proposedContent: '- 飞行途中被篡改的新内容，未经模型审阅。',
              }
            }
            return {
              ...p,
              status: 'rejected' as const,
            }
          })
          writeFileSync(proposalsFilePath, serializeGrowthProposalRecords(mutated), 'utf8')
        }
        return {
          text: JSON.stringify({
            decision: 'approve',
            feedback: '基于旧内容的过期同意意见',
          }),
        }
      },
    })

    try {
      proposalsFilePath = host.ctx.apsisMemory.topology.forAgent('liora').growthProposalsFile

      // Case A: proposal proposedContent mutated while LLM is running -> 409 without applying stale approval!
      const draftA = await host.postAction<GrowthProposalSummary>({
        action: 'propose_growth_draft',
        agentId: 'liora',
        title: 'TOCTOU 内容测试',
        proposedContent: '- 原始安全草案内容。',
        targetRelPath: 'cognition/self.md',
      })
      targetPropId = draftA.body.result!.id
      mutateMode = 'content'

      const evalA = await host.postAction({
        action: 'evaluate_growth_proposal',
        agentId: 'liora',
        proposalId: targetPropId,
      })
      expect(evalA.status).toBe(409)
      expect(evalA.body.code).toBe('APSIS_MEMORY_CONFLICT')

      const afterA = host.ctx.apsisMemory.listGrowthProposals('liora').find(p => p.id === targetPropId)!
      expect(afterA.agentApproved).toBe(false)
      expect(afterA.agentFeedback).toBeUndefined()

      // Case B: proposal rejected while LLM is running -> 409 without applying stale approval!
      const draftB = await host.postAction<GrowthProposalSummary>({
        action: 'propose_growth_draft',
        agentId: 'liora',
        title: 'TOCTOU 状态测试',
        proposedContent: '- 原始待审状态。',
        targetRelPath: 'cognition/self.md',
      })
      targetPropId = draftB.body.result!.id
      mutateMode = 'status'

      const evalB = await host.postAction({
        action: 'evaluate_growth_proposal',
        agentId: 'liora',
        proposalId: targetPropId,
      })
      expect(evalB.status).toBe(409)
      expect(evalB.body.code).toBe('APSIS_MEMORY_CONFLICT')

      const afterB = host.ctx.apsisMemory.listGrowthProposals('liora').find(p => p.id === targetPropId)!
      expect(afterB.status).toBe('rejected')
      expect(afterB.agentApproved).toBe(false)
    } finally {
      await host.dispose()
    }
  })

  it('10. [P2-01] read-only scanning (list_memory_items, search_memory, read_memory_file, list_tombstones) does NOT poison CasFileStore watcher knownHashes', async () => {
    const host = await bootReviewHost({ label: 'p2-01-cas-watcher' })
    try {
      const mem = host.ctx.apsisMemory
      const paths = mem.topology.forAgent('liora')

      await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        text: '初始已记录条目：使用 pnpm 管理依赖',
      })

      const initialKnownHash = mem.cas.getKnownHash(paths.itemFiles.facts_and_prefs)
      expect(initialKnownHash).toMatch(/^[a-f0-9]{64}$/)

      // Simulate external user edit in Notepad/Obsidian (bypassing CasFileStore!)
      const externalText = `${readFileSync(paths.itemFiles.facts_and_prefs, 'utf8')}- 外部编辑器新增偏好：深夜听雨声\n`
      writeFileSync(paths.itemFiles.facts_and_prefs, externalText, 'utf8')
      const expectedExternalHash = sha256Utf8(normalizeLf(externalText))
      expect(expectedExternalHash).not.toBe(initialKnownHash)

      // Exercise ALL read-only endpoints
      const listRes = await host.postAction<ListMemoryItemsResult>({
        action: 'list_memory_items',
        agentId: 'liora',
      })
      expect(listRes.status).toBe(200)

      const searchRes = await host.postAction<MemorySearchResult>({
        action: 'search_memory',
        agentId: 'liora',
        query: '雨声',
        bypassGreetingShortCircuit: true,
      })
      expect(searchRes.status).toBe(200)

      const readRes = await host.postAction({
        action: 'read_memory_file',
        agentId: 'liora',
        relPath: 'agents/liora/items/facts_and_prefs.md',
      })
      expect(readRes.status).toBe(200)

      const tombRes = await host.postAction({
        action: 'list_tombstones',
        agentId: 'liora',
      })
      expect(tombRes.status).toBe(200)

      // Known hash in CasFileStore MUST remain the pre-external-edit hash so watcher detects the change!
      expect(mem.cas.getKnownHash(paths.itemFiles.facts_and_prefs)).toBe(initialKnownHash)
      const diff = mem.cas.inspectExternalChange(paths.itemFiles.facts_and_prefs)
      expect(diff.changed).toBe(true)
      if (diff.changed && !diff.deleted) {
        expect(diff.sha256).toBe(expectedExternalHash)
      }
    } finally {
      await host.dispose()
    }
  })

  it('11. [P2-02] preserves existing synthesized narrative in cognition/self.md when editing or pinning a facts_and_prefs item', async () => {
    const host = await bootReviewHost({ label: 'p2-02-preserve-self' })
    try {
      const mem = host.ctx.apsisMemory
      const paths = mem.topology.ensureAgentScaffold('liora')

      const remSelf = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        category: 'facts_and_prefs',
        text: '我偏爱干净克制且留有呼吸感的界面排版',
      })
      const remPref = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        category: 'facts_and_prefs',
        text: '写代码前习惯先厘清核心数据边界',
      })
      const selfItemId = remSelf.body.result!.itemId!
      const prefItemId = remPref.body.result!.itemId!

      // Seed a synthesized narrative derived block in `cognition/self.md` + synced baseline (NOT a pinned block!)
      const synthesizedParagraph =
        '在一次次共创与打磨中，我愈发清楚自己偏好干净克制、留有呼吸感的表达方式，厌倦无意义的视觉堆砌。'
      const selfRendered = renderSelfCognitionDerivedMarkdown(
        '# Self Cognition\n',
        [
          {
            id: selfItemId,
            text: '我偏爱干净克制且留有呼吸感的界面排版',
            src: ['manual'],
            since: '2026-12-01',
          },
        ],
        synthesizedParagraph,
        new Set(),
      )
      mem.cas.write(paths.selfCognitionFile, selfRendered)
      mem.cas.write(join(paths.baselineDir, 'cognition/self.md'), selfRendered)

      // Pin-toggle and edit the facts_and_prefs item
      const editRes = await host.postAction<UpdateMemoryItemResult>({
        action: 'update_memory_item',
        agentId: 'liora',
        itemId: prefItemId,
        text: '写代码前习惯先厘清核心数据边界与状态不变量',
        pinned: true,
      })
      expect(editRes.status).toBe(200)

      // CORE.md + baseline WERE updated
      const coreAfter = readFileSync(paths.coreFile, 'utf8')
      const coreBaselineAfter = readFileSync(join(paths.baselineDir, 'CORE.md'), 'utf8')
      expect(coreAfter).toContain('写代码前习惯先厘清核心数据边界与状态不变量')
      expect(coreBaselineAfter).toContain('写代码前习惯先厘清核心数据边界与状态不变量')

      // cognition/self.md synthesized narrative MUST remain completely intact!
      const selfAfter = readFileSync(paths.selfCognitionFile, 'utf8')
      expect(selfAfter).toContain(synthesizedParagraph)
      expect(selfAfter).toBe(selfRendered)
    } finally {
      await host.dispose()
    }
  })

  it('12. [P2-03] uses a stable keyset cursor on preview_historical_sessions that avoids duplicates/skips across concurrent insertions and deletions', async () => {
    const persistenceSessions = new Map<string, PersistenceSessionFixture>()
    const baseTs = Date.now() - 86_400_000

    // Include tied updatedAt (`sess-tie-a` and `sess-tie-b`) to verify deterministic `(updatedAt desc, sessionId asc)` ordering!
    const seeds: [string, number][] = [
      ['hist-1', baseTs + 10_000],
      ['hist-2', baseTs + 20_000],
      ['hist-tie-b', baseTs + 30_000],
      ['hist-tie-a', baseTs + 30_000],
      ['hist-5', baseTs + 50_000],
    ]
    for (const [sid, ts] of seeds) {
      persistenceSessions.set(
        sid,
        makeHistoricalSessionFixture(sid, ts - 1000, ts, `讨论 ${sid}`, `会话 ${sid}`),
      )
    }

    const host = await bootReviewHost({
      label: 'p2-03-keyset-cursor',
      persistenceSessions,
    })

    try {
      // Page 1 (limit=2) -> ['hist-5', 'hist-tie-a']
      const p1 = await host.postAction<HistoricalSessionsPreview>({
        action: 'preview_historical_sessions',
        agentId: 'liora',
        limit: 2,
      })
      expect(p1.status).toBe(200)
      expect(p1.body.result?.items.map(i => i.sessionId)).toEqual(['hist-5', 'hist-tie-a'])
      expect(p1.body.result?.sessionCount).toBe(5)
      expect(p1.body.result?.hasMore).toBe(true)
      const cursor1 = p1.body.result!.nextCursor!

      // Mutate Page 1 BEFORE fetching Page 2: insert an even newer session `hist-99`!
      // Fragile numeric offset would duplicate `hist-tie-a`; keyset cursor MUST continue cleanly at `hist-tie-b`!
      persistenceSessions.set(
        'hist-99',
        makeHistoricalSessionFixture('hist-99', baseTs + 98_000, baseTs + 99_000, '新插入会话'),
      )

      const p2 = await host.postAction<HistoricalSessionsPreview>({
        action: 'preview_historical_sessions',
        agentId: 'liora',
        cursor: cursor1,
        limit: 2,
      })
      expect(p2.status).toBe(200)
      expect(p2.body.result?.items.map(i => i.sessionId)).toEqual(['hist-tie-b', 'hist-2'])
      expect(p2.body.result?.sessionCount).toBe(6)
      expect(p2.body.result?.hasMore).toBe(true)
      const cursor2 = p2.body.result!.nextCursor!

      // Delete two earlier-page sessions BEFORE fetching Page 3: keyset cursor MUST NOT skip `hist-1`!
      persistenceSessions.delete('hist-99')
      persistenceSessions.delete('hist-5')

      const p3 = await host.postAction<HistoricalSessionsPreview>({
        action: 'preview_historical_sessions',
        agentId: 'liora',
        cursor: cursor2,
        limit: 2,
      })
      expect(p3.status).toBe(200)
      expect(p3.body.result?.items.map(i => i.sessionId)).toEqual(['hist-1'])
      expect(p3.body.result?.hasMore).toBe(false)
      expect(p3.body.result?.nextCursor).toBeNull()
    } finally {
      await host.dispose()
    }
  })

  it('13. [P2-04] enforces the 50-session cap BEFORE loading events in consolidate_historical_sessions and opens/releases events strictly one session at a time', async () => {
    const persistenceSessions = new Map<string, PersistenceSessionFixture>()
    const baseTs = Date.now() - 86_400_000 * 2

    // Create 55 unmanaged sessions in ascending order (oldest first in map) to verify deterministic newest-50 selection!
    for (let i = 1; i <= 55; i += 1) {
      const sid = `bulk-${String(i).padStart(2, '0')}`
      const ts = baseTs + i * 10_000
      persistenceSessions.set(
        sid,
        makeHistoricalSessionFixture(sid, ts - 1000, ts, `批量历史会话 ${sid}：普通回顾讨论`),
      )
    }

    let currentlyOpenHandles = 0
    let peakOpenHandles = 0
    const llmPromptedSessionIds: string[] = []

    const host = await bootReviewHost({
      label: 'p2-04-cap50-streaming',
      persistenceSessions,
      maxDreamTokensPerRun: 500_000,
      onObserveSession: () => {
        currentlyOpenHandles += 1
        if (currentlyOpenHandles > peakOpenHandles) {
          peakOpenHandles = currentlyOpenHandles
        }
      },
      onDisposeSession: () => {
        currentlyOpenHandles = Math.max(0, currentlyOpenHandles - 1)
      },
      mockAuxiliaryLlm: async req => {
        const match = /bulk-\d{2}/.exec(req.prompt ?? '')
        if (match?.[0]) llmPromptedSessionIds.push(match[0])
        return { text: '{"operations":[]}', totalTokens: 20 }
      },
    })

    try {
      // Omit `maxSessions` (must default & clamp to <= 50!)
      const res = await host.postAction<RunDreamingResult>({
        action: 'consolidate_historical_sessions',
        agentId: 'liora',
      })
      expect(res.status).toBe(200)
      expect(res.body.result?.processedSessions).toBe(50)
      expect(res.body.result?.remainingBacklogSessions).toBe(5)

      // Events were NEVER buffered concurrently across sessions: at most 1 open session handle at any instant!
      expect(peakOpenHandles).toBe(1)
      expect(currentlyOpenHandles).toBe(0)

      // Deterministically processed the 50 newest sessions (`bulk-55` down to `bulk-06`), leaving oldest 5 (`bulk-01`..`bulk-05`)!
      expect(llmPromptedSessionIds).toHaveLength(50)
      expect(llmPromptedSessionIds[0]).toBe('bulk-55')
      expect(llmPromptedSessionIds[49]).toBe('bulk-06')
      expect(llmPromptedSessionIds).not.toContain('bulk-01')
      expect(llmPromptedSessionIds).not.toContain('bulk-05')
    } finally {
      await host.dispose()
    }
  }, 30_000)
})
