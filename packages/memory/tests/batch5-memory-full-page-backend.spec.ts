import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-store', () => ({
  createSnapshotStore<T>(initial: T) {
    let val = initial
    const subs = new Set<() => void>()
    return {
      getSnapshot: () => val,
      set: (next: T) => {
        val = next
        for (const fn of subs) fn()
      },
      subscribe: (fn: () => void) => {
        subs.add(fn)
        return () => subs.delete(fn)
      },
    }
  },
}))
import ApsisCoreInfra from '@apsis-ai/core-infra'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import { createTestSession } from './_dsh-session-helper.js'
import ApsisMemory, {
  archiveExpiredInvalidatedItemsSync,
  CasConflictError,
  createMemoryTopology,
  mountMemoryWebRoutes,
  serializeGrowthProposalRecords,
  upsertSessionLineageEntry,
  type ApsisMemorySnapshot,
  type GrowthProposalSummary,
  type HistoricalSessionsPreview,
  type ListMemoryFilesResult,
  type ListMemoryItemsResult,
  type ListTombstonesResult,
  type MemoryClientActionRequest,
  type MemoryFileReadResult,
  type MemorySearchResult,
  type MemoryTraceEntry,
  type PersonaVersionBackupSummary,
  type RememberItemResult,
  type UpdateMemoryItemResult,
} from '../src/index.js'
import ApsisMemoryClient from '../src/client/index.tsx'

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

const sandboxes: string[] = []
function makeSandbox(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `apsis-mem-b5-${label}-`))
  sandboxes.push(dir)
  return dir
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

interface TestHttpHost {
  readonly ctx: Context
  readonly baseUrl: string
  readonly publishedTopics: string[]
  readonly postAction: <T = unknown>(
    payload: Record<string, unknown>,
    opts?: { readonly auth?: boolean },
  ) => Promise<{
    readonly status: number
    readonly body: { ok?: boolean; result?: T; error?: string; code?: string }
  }>
  readonly getSnapshotHttp: () => Promise<{ readonly status: number; readonly body: ApsisMemorySnapshot }>
  readonly dispose: () => Promise<void>
}

async function bootMemoryHttpHost(options: {
  readonly label: string
  readonly rootDir?: string
  readonly enabledRef?: { value: boolean }
  readonly autoDreamRef?: { value: boolean }
  readonly sharePublicFactsRef?: { value: boolean }
  readonly mockOrganizerReply?: (req: { system?: string; prompt?: string }) => Promise<{ text: string }>
  readonly persistenceSessions?: Map<
    string,
    {
      readonly header: Session['header']
      readonly events: readonly SessionEvent[]
      readonly title?: string
      readonly updatedAt?: number
      onDispose?: () => void
    }
  >
}): Promise<TestHttpHost> {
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
        const entry = store.get(String(id))
        if (!entry) throw new Error('ENOENT')
        return {
          header: entry.header,
          events: entry.events,
          [Symbol.dispose]() {
            entry.onDispose?.()
          },
        }
      },
    } as never)
  }

  const enabledRef = options.enabledRef ?? { value: true }
  const autoDreamRef = options.autoDreamRef ?? { value: false }
  const shareRef = options.sharePublicFactsRef ?? { value: true }

  ctx.plugin(child => {
    ApsisMemory.apply(child, {
      memoryRootDir: join(root, 'memory'),
      externalIndexRootDir: join(root, 'cache', 'memory-index'),
      externalModelsCacheDir: join(root, 'cache', 'models'),
      externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
      defaultAgentId: 'liora',
      enabled: { get: () => enabledRef.value } as never,
      autoDreamOnIdle: { get: () => autoDreamRef.value } as never,
      sharePublicFacts: { get: () => shareRef.value } as never,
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

  await sleep(60)

  // Spy on SSE publish & optionally stub invokeAuxiliaryModel for growth evaluation
  const infra = ctx.apsisCoreInfra
  const origPublish = infra.publishStreamTopic.bind(infra)
  vi.spyOn(infra, 'publishStreamTopic').mockImplementation(topic => {
    publishedTopics.push(topic)
    return origPublish(topic)
  })
  if (options.mockOrganizerReply) {
    vi.spyOn(infra, 'invokeAuxiliaryModel').mockImplementation(async req => {
      const res = await options.mockOrganizerReply!(req)
      return {
        text: res.text,
        provider: 'mock',
        model: 'mock-model',
        durationMs: 5,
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
    ctx,
    baseUrl,
    publishedTopics,
    async postAction<T = unknown>(
      payload: Record<string, unknown>,
      opts?: { readonly auth?: boolean },
    ) {
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (opts?.auth !== false) headers['x-apsis-token'] = 'test-ok'
      const resp = await fetch(`${baseUrl}/api/apsis/memory/actions`, {
        method: 'POST',
        headers,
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

describe('Phase 4 Batch 5 `@apsis-ai/memory` backend contracts', () => {
  it('1. exposes enabled, autoDreamOnIdle, firstEnabledAt, and cold lineage sessionAgents in snapshot + maps CasConflictError to 409', async () => {
    const root = makeSandbox('snap-and-cas')
    const topology = createMemoryTopology({
      memoryRootDir: join(root, 'memory'),
      externalIndexRootDir: join(root, 'cache', 'memory-index'),
      externalModelsCacheDir: join(root, 'cache', 'models'),
      externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
    })
    mkdirSync(join(root, 'memory'), { recursive: true })
    upsertSessionLineageEntry(topology.sessionLineageFile, 'cold-sess-clair', {
      agentId: 'clair',
      mode: 'readonly',
      modeReason: 'user',
    })

    const enabledRef = { value: false }
    const autoDreamRef = { value: false }
    const host = await bootMemoryHttpHost({
      label: 'snap-cas',
      rootDir: root,
      enabledRef,
      autoDreamRef,
    })

    try {
      // Disabled on initial boot: enabled=false, autoDreamOnIdle=false, firstEnabledAt=null, cold sessionAgents merged!
      const snap1 = (await host.getSnapshotHttp()).body
      expect(snap1.enabled).toBe(false)
      expect(snap1.autoDreamOnIdle).toBe(false)
      expect(snap1.firstEnabledAt).toBeNull()
      expect(snap1.sessionAgents['cold-sess-clair']).toBe('clair')
      expect(snap1.sessionModes['cold-sess-clair']).toBe('readonly')

      // Disabled governance: add_quick_note, remember_item -> 409; removed reverse-approval actions -> 400 unknown action
      const qnDisabled = await host.postAction({ action: 'add_quick_note', text: 'should block' })
      expect(qnDisabled.status).toBe(409)
      expect(qnDisabled.body.code).toBe('APSIS_MEMORY_CONFLICT')

      const removedDraft = await host.postAction({
        action: 'propose_growth_draft',
        title: 'Removed reverse draft',
        proposedContent: '- removed',
      })
      expect(removedDraft.status).toBe(400)
      expect(removedDraft.body.code).toBe('APSIS_HTTP_UNKNOWN_ACTION')

      const removedEval = await host.postAction({
        action: 'evaluate_growth_proposal',
        proposalId: 'gp_removed',
      })
      expect(removedEval.status).toBe(400)
      expect(removedEval.body.code).toBe('APSIS_HTTP_UNKNOWN_ACTION')

      const remDisabled = await host.postAction({ action: 'remember_item', text: 'blocked item' })
      expect(remDisabled.status).toBe(409)
      expect(remDisabled.body.code).toBe('APSIS_MEMORY_CONFLICT')

      // Flip enabled & autoDreamOnIdle live via volatile update -> snapshot reflects immediately with firstEnabledAt timestamp
      enabledRef.value = true
      autoDreamRef.value = true
      ;(host.ctx as unknown as { emit(e: string): void }).emit('loader/volatile-update')

      const snap2 = (await host.getSnapshotHttp()).body
      expect(snap2.enabled).toBe(true)
      expect(snap2.autoDreamOnIdle).toBe(true)
      expect(typeof snap2.firstEnabledAt).toBe('number')
      expect((snap2.firstEnabledAt ?? 0) > 0).toBe(true)

      // Hardened export_bundle / import_bundle actions validate required path payloads (400), while unknown actions still reject cleanly
      const expRes = await host.postAction({ action: 'export_bundle' })
      expect(expRes.status).toBe(400)
      expect(expRes.body.code).toBe('APSIS_HTTP_VALIDATION_ERROR')

      const impRes = await host.postAction({ action: 'import_bundle' })
      expect(impRes.status).toBe(400)
      expect(impRes.body.code).toBe('APSIS_HTTP_VALIDATION_ERROR')

      const unknownRes = await host.postAction({ action: 'nonexistent_memory_action' })
      expect(unknownRes.status).toBe(400)
      expect(unknownRes.body.code).toBe('APSIS_HTTP_UNKNOWN_ACTION')

      // Verify CasConflictError maps directly to HTTP 409 APSIS_MEMORY_CAS_CONFLICT in sse-bridge
      const directRoutes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
      const directBridge = mountMemoryWebRoutes(
        {
          register(def: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
            directRoutes.set(def.path, def.handler)
            return () => directRoutes.delete(def.path)
          },
        } as never,
        () => host.ctx.apsisMemory.getSnapshot(),
        () => undefined,
        async () => {
          throw new CasConflictError('agents/liora/items/facts_and_prefs.md', 'sha-a', 'sha-b')
        },
      )
      const srv = createServer((req, res) => {
        const h = directRoutes.get(new URL(req.url ?? '/', 'http://127.0.0.1').pathname)
        if (!h) {
          res.writeHead(404).end()
          return
        }
        h(req, res)
      })
      await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
      try {
        const p = (srv.address() as { port: number }).port
        const casResp = await fetch(`http://127.0.0.1:${String(p)}/api/apsis/memory/actions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'clear_last_error' }),
        })
        expect(casResp.status).toBe(409)
        const casJson = (await casResp.json()) as { code?: string }
        expect(casJson.code).toBe('APSIS_MEMORY_CAS_CONFLICT')
      } finally {
        await new Promise<void>(r => srv.close(() => r()))
        directBridge.dispose()
      }
    } finally {
      await host.dispose()
    }
  })

  it('2. supports remember_item (agent + shared_facts + pinned), list_memory_items (pagination/invalidated/archived), search_memory (bypassGreetingShortCircuit + invalidated), and update_memory_item (CAS 409 + secret scrub + disabled 409 + tombstone 409)', async () => {
    const enabledRef = { value: true }
    const host = await bootMemoryHttpHost({
      label: 'crud-search',
      enabledRef,
    })

    try {
      // A. remember_item for agent category with pinned: true and secret scrubbing
      const rem1 = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        category: 'facts_and_prefs',
        text: '每天早晨说早安并冲一杯焙火乌龙茶，顺便清理旧密钥 sk-proj-1234567890abcdefghij',
        pinned: true,
      })
      expect(rem1.status).toBe(200)
      expect(rem1.body.result?.saved).toBe(true)
      expect(rem1.body.result?.redactedSecrets).toBe(1)
      expect(rem1.body.result?.fileRelPath).toBe('agents/liora/items/facts_and_prefs.md')
      const item1Id = rem1.body.result!.itemId!

      // Remember a second item and supersede it to create an invalidated item
      const remOld = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        category: 'experiences',
        text: '旧主机使用的是 RTX 3080 显卡进行本地推理',
      })
      expect(remOld.status).toBe(200)
      const oldId = remOld.body.result!.itemId!

      const remNew = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        category: 'experiences',
        text: '当前主力机已升级为 RTX 4090 显卡进行本地推理',
        supersedesItemId: oldId,
      })
      expect(remNew.status).toBe(200)
      expect(remNew.body.result?.supersededItemId).toBe(oldId)

      // Remember a shared fact (`shared_facts`)
      const remShared = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        category: 'shared_facts',
        text: 'Apsis 仓库采用 MIT 协议与 pnpm monorepo 管理',
        pinned: true,
      })
      expect(remShared.status).toBe(200)
      expect(remShared.body.result?.saved).toBe(true)
      expect(remShared.body.result?.category).toBe('shared_facts')
      expect(remShared.body.result?.fileRelPath).toBe('shared/facts.md')
      const sharedId = remShared.body.result!.itemId!

      // B. list_memory_items: pagination, filtering, pinned metadata, shared scope, invalidated, archived
      const listAgentPage1 = await host.postAction<ListMemoryItemsResult>({
        action: 'list_memory_items',
        agentId: 'liora',
        scope: 'agent',
        limit: 1,
        offset: 0,
      })
      expect(listAgentPage1.status).toBe(200)
      expect(listAgentPage1.body.result?.total).toBe(2)
      expect(listAgentPage1.body.result?.hasMore).toBe(true)
      expect(listAgentPage1.body.result?.items).toHaveLength(1)
      // Pinned item sorts first and carries scrubbed text & exact metadata
      const firstItem = listAgentPage1.body.result!.items[0]!
      expect(firstItem.itemId).toBe(item1Id)
      expect(firstItem.pinned).toBe(true)
      expect(firstItem.text).toContain('[REDACTED_API_KEY]')
      expect(firstItem.text).not.toContain('sk-proj-')
      expect(firstItem.fileMtimeMs).toBeGreaterThan(0)

      const listWithInvalid = await host.postAction<ListMemoryItemsResult>({
        action: 'list_memory_items',
        agentId: 'liora',
        includeInvalidated: true,
      })
      expect(listWithInvalid.body.result?.total).toBe(3)
      const oldEntry = listWithInvalid.body.result?.items.find(i => i.itemId === oldId)
      expect(oldEntry?.invalidAt).toBeTruthy()
      expect(oldEntry?.invalidReason).toBe('superseded')

      const listShared = await host.postAction<ListMemoryItemsResult>({
        action: 'list_memory_items',
        agentId: 'liora',
        scope: 'shared',
      })
      expect(listShared.body.result?.total).toBe(1)
      expect(listShared.body.result?.items[0]?.itemId).toBe(sharedId)
      expect(listShared.body.result?.items[0]?.pinned).toBe(true)

      // Schemastery strict validation rejects null & negative offset/limit
      const nullLimit = await host.postAction({
        action: 'list_memory_items',
        limit: null,
      })
      expect(nullLimit.status).toBe(400)
      const negOffset = await host.postAction({
        action: 'list_memory_items',
        offset: -1,
      })
      expect(negOffset.status).toBe(400)

      // Archive expired invalidated item & verify includeArchived
      const futureDate = '2099-01-01'
      const archRes = archiveExpiredInvalidatedItemsSync({
        agentId: 'liora',
        topology: host.ctx.apsisMemory.topology,
        cas: host.ctx.apsisMemory.cas,
        todayDate: futureDate,
        archiveAfterDays: 1,
      })
      expect(archRes.archivedCount).toBe(1)

      const listArchived = await host.postAction<ListMemoryItemsResult>({
        action: 'list_memory_items',
        agentId: 'liora',
        includeArchived: true,
      })
      const archivedHit = listArchived.body.result?.items.find(i => i.itemId === oldId)
      expect(archivedHit?.archived).toBe(true)
      expect(archivedHit?.fileRelPath).toBe('agents/liora/items/archive/experiences.md')

      // C. search_memory: greeting short-circuit vs bypassGreetingShortCircuit: true + includeInvalidated
      const greetingBlocked = await host.postAction<MemorySearchResult>({
        action: 'search_memory',
        agentId: 'liora',
        query: '早安',
        bypassGreetingShortCircuit: false,
      })
      expect(greetingBlocked.status).toBe(200)
      expect(greetingBlocked.body.result?.shortCircuitedGreeting).toBe(true)
      expect(greetingBlocked.body.result?.hits).toHaveLength(0)

      // Normal recall path stays strictly short-circuited
      const normalRecall = await host.ctx.apsisMemory.searchMemory({
        agentId: 'liora',
        query: '早安',
      })
      expect(normalRecall.shortCircuitedGreeting).toBe(true)
      expect(normalRecall.hits).toHaveLength(0)

      // Interactive search with bypassGreetingShortCircuit: true finds "早安" AND single term "茶" AND shared facts
      const greetingInteractive = await host.postAction<MemorySearchResult>({
        action: 'search_memory',
        agentId: 'liora',
        query: '早安',
        bypassGreetingShortCircuit: true,
      })
      expect(greetingInteractive.status).toBe(200)
      expect(greetingInteractive.body.result?.shortCircuitedGreeting).toBe(false)
      const hit1 = greetingInteractive.body.result?.hits.find(h => h.itemId === item1Id)
      expect(hit1).toBeDefined()
      expect(hit1?.fileRelPath).toBe('agents/liora/items/facts_and_prefs.md')
      expect(hit1?.pinned).toBe(true)
      expect(hit1?.scope).toBe('agent')

      const singleCharSearch = await host.postAction<MemorySearchResult>({
        action: 'search_memory',
        agentId: 'liora',
        query: '茶',
        bypassGreetingShortCircuit: true,
      })
      expect(singleCharSearch.body.result?.hits.some(h => h.itemId === item1Id)).toBe(true)

      // Create another superseded item (kept unarchived) to test includeInvalidated search
      const remV1 = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        category: 'facts_and_prefs',
        text: '以前习惯使用 Sublimetext 编辑器写脚本',
      })
      const remV2 = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        category: 'facts_and_prefs',
        text: '现在主力使用 Antigravity 编辑器写脚本',
        supersedesItemId: remV1.body.result!.itemId!,
      })
      expect(remV2.body.result?.saved).toBe(true)

      const searchActiveOnly = await host.postAction<MemorySearchResult>({
        action: 'search_memory',
        agentId: 'liora',
        query: 'Sublimetext',
        bypassGreetingShortCircuit: true,
        includeInvalidated: false,
      })
      expect(searchActiveOnly.body.result?.hits).toHaveLength(0)

      const searchWithInvalidated = await host.postAction<MemorySearchResult>({
        action: 'search_memory',
        agentId: 'liora',
        query: 'Sublimetext',
        bypassGreetingShortCircuit: true,
        includeInvalidated: true,
      })
      expect(searchWithInvalidated.body.result?.hits).toHaveLength(1)
      expect(searchWithInvalidated.body.result?.hits[0]?.itemId).toBe(remV1.body.result!.itemId)
      expect(searchWithInvalidated.body.result?.hits[0]?.invalidAt).toBeTruthy()

      // D. update_memory_item: happy path, pinned toggle, secret scrubbing, CAS 409, empty/too-long 400, tombstone 409, disabled 409
      const beforeEditList = await host.postAction<ListMemoryItemsResult>({
        action: 'list_memory_items',
        agentId: 'liora',
        category: 'facts_and_prefs',
      })
      const targetBefore = beforeEditList.body.result!.items.find(i => i.itemId === item1Id)!
      host.publishedTopics.length = 0

      const editOk = await host.postAction<UpdateMemoryItemResult>({
        action: 'update_memory_item',
        agentId: 'liora',
        scope: 'agent',
        itemId: item1Id,
        text: '每天早晨喝手冲乌龙茶并避开泄露 ghp_1234567890abcdefghij123456',
        expectedFileMtimeMs: targetBefore.fileMtimeMs,
        pinned: false,
      })
      expect(editOk.status).toBe(200)
      expect(editOk.body.result?.item.itemId).toBe(item1Id)
      expect(editOk.body.result?.item.since).toBe(targetBefore.since)
      expect(editOk.body.result?.item.src).toEqual(targetBefore.src)
      expect(editOk.body.result?.item.pinned).toBe(false)
      expect(editOk.body.result?.item.text).toContain('[REDACTED_TOKEN]')
      expect(editOk.body.result?.item.text).not.toContain('ghp_')
      expect(editOk.body.result?.redactedSecrets).toBe(1)
      expect(host.publishedTopics).toContain('memory')

      // Verify CORE.md was refreshed cleanly
      const coreContent = host.ctx.apsisMemory.cas.read(
        host.ctx.apsisMemory.topology.forAgent('liora').coreFile,
      ).content
      expect(coreContent).toContain('每天早晨喝手冲乌龙茶')

      // CAS conflict on stale expectedFileMtimeMs -> 409 APSIS_MEMORY_CAS_CONFLICT
      const factsAbs = host.ctx.apsisMemory.topology.forAgent('liora').itemFiles.facts_and_prefs
      const bumpedTime = new Date(Date.now() + 10_000)
      utimesSync(factsAbs, bumpedTime, bumpedTime)

      const editCasFail = await host.postAction({
        action: 'update_memory_item',
        agentId: 'liora',
        itemId: item1Id,
        text: '会被 CAS 拒绝的过期编辑',
        expectedFileMtimeMs: editOk.body.result!.item.fileMtimeMs,
      })
      expect(editCasFail.status).toBe(409)
      expect(editCasFail.body.code).toBe('APSIS_MEMORY_CAS_CONFLICT')

      // Empty & too-long text -> 400
      const editEmpty = await host.postAction({
        action: 'update_memory_item',
        agentId: 'liora',
        itemId: item1Id,
        text: '   ',
      })
      expect(editEmpty.status).toBe(400)

      const editTooLong = await host.postAction({
        action: 'update_memory_item',
        agentId: 'liora',
        itemId: item1Id,
        text: '字'.repeat(501),
      })
      expect(editTooLong.status).toBe(400)

      // Update shared_facts item in place
      const editShared = await host.postAction<UpdateMemoryItemResult>({
        action: 'update_memory_item',
        agentId: 'liora',
        scope: 'shared',
        itemId: sharedId,
        text: 'Apsis 仓库采用 MIT 协议与 pnpm workspace 管理',
        pinned: false,
      })
      expect(editShared.status).toBe(200)
      expect(editShared.body.result?.item.scope).toBe('shared')
      expect(editShared.body.result?.item.pinned).toBe(false)

      // Forget an item to create a tombstone, then verify editing into tombstoned text is blocked with 409
      const remForget = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        text: '极其私密的遗忘测试暗语青柠薄荷苏打水',
      })
      const forgetRes = await host.postAction({
        action: 'forget_item',
        agentId: 'liora',
        itemId: remForget.body.result!.itemId!,
        reason: '测试遗忘墓碑',
      })
      expect(forgetRes.status).toBe(200)

      const editTombstone = await host.postAction({
        action: 'update_memory_item',
        agentId: 'liora',
        itemId: item1Id,
        text: '极其私密的遗忘测试暗语青柠薄荷苏打水',
      })
      expect(editTombstone.status).toBe(409)
      expect(editTombstone.body.code).toBe('APSIS_MEMORY_CONFLICT')

      // Disabled memory blocks update_memory_item with 409
      enabledRef.value = false
      const editDisabled = await host.postAction({
        action: 'update_memory_item',
        agentId: 'liora',
        itemId: item1Id,
        text: '关闭态不可编辑',
      })
      expect(editDisabled.status).toBe(409)
      expect(editDisabled.body.code).toBe('APSIS_MEMORY_CONFLICT')
    } finally {
      await host.dispose()
    }
  })

  it('3. lists & reads allowlisted memory files safely (blocking traversal, Windows drive prefixes, .snapshots, cross-agent, symlinks) and bounds reads at 128 KiB', async () => {
    const root = makeSandbox('files-security')
    const host = await bootMemoryHttpHost({
      label: 'files',
      rootDir: root,
    })

    try {
      const mem = host.ctx.apsisMemory
      const lioraPaths = mem.topology.ensureAgentScaffold('liora')
      const clairPaths = mem.topology.ensureAgentScaffold('clair')

      writeFileSync(join(lioraPaths.journalDir, '2026-12-01.md'), '# 2026-12-01\n\n雨夜手记。\n', 'utf8')
      writeFileSync(join(lioraPaths.agentDir, 'CORE (1).md'), '# Conflict Copy\n', 'utf8')
      writeFileSync(join(clairPaths.coreFile), '# Clair Secret Core\n', 'utf8')
      writeFileSync(join(root, 'outside-secret.md'), 'TOP_SECRET_OUTSIDE', 'utf8')

      // Create oversized (>128 KiB) Chinese UTF-8 journal file to verify safe UTF-8 truncation
      const hugeLine = '这是一段用于测试一百二十八字节上限安全截断的中文日志文本。\n'
      const hugeBody = hugeLine.repeat(2600)
      writeFileSync(join(lioraPaths.journalDir, '2026-12-02.md'), hugeBody, 'utf8')

      const listRes = await host.postAction<ListMemoryFilesResult>({
        action: 'list_memory_files',
        agentId: 'liora',
      })
      expect(listRes.status).toBe(200)
      const relPaths = listRes.body.result!.files.map(f => f.relPath)
      expect(relPaths).toContain('agents/liora/CORE.md')
      expect(relPaths).toContain('agents/liora/HANDOFF.md')
      expect(relPaths).toContain('agents/liora/cognition/self.md')
      expect(relPaths).toContain('agents/liora/journal/2026-12-01.md')
      expect(relPaths).toContain('agents/liora/.forgotten.jsonl')
      expect(relPaths).toContain('shared/facts.md')
      expect(relPaths).toContain('shared/.forgotten.jsonl')
      expect(relPaths).toContain('agents/liora/CORE (1).md')
      // Never leak host absolute paths or `.snapshots`
      expect(relPaths.every(p => !p.includes(root) && !p.includes('.snapshots'))).toBe(true)

      // Read allowlisted files (both canonical root-relative and shorthand)
      const readJournal = await host.postAction<MemoryFileReadResult>({
        action: 'read_memory_file',
        agentId: 'liora',
        relPath: 'agents/liora/journal/2026-12-01.md',
      })
      expect(readJournal.status).toBe(200)
      expect(readJournal.body.result?.content).toContain('雨夜手记')
      expect(readJournal.body.result?.truncated).toBe(false)

      const readShorthand = await host.postAction<MemoryFileReadResult>({
        action: 'read_memory_file',
        agentId: 'liora',
        relPath: 'CORE.md',
      })
      expect(readShorthand.status).toBe(200)
      expect(readShorthand.body.result?.relPath).toBe('agents/liora/CORE.md')

      const readConflict = await host.postAction<MemoryFileReadResult>({
        action: 'read_memory_file',
        agentId: 'liora',
        relPath: 'agents/liora/CORE (1).md',
      })
      expect(readConflict.status).toBe(200)
      expect(readConflict.body.result?.content).toContain('Conflict Copy')

      // Bounded 128 KiB UTF-8 safe truncation (no broken trailing UTF-8 U+FFFD!)
      const readHuge = await host.postAction<MemoryFileReadResult>({
        action: 'read_memory_file',
        agentId: 'liora',
        relPath: 'agents/liora/journal/2026-12-02.md',
      })
      expect(readHuge.status).toBe(200)
      expect(readHuge.body.result?.truncated).toBe(true)
      expect(readHuge.body.result!.sizeBytes).toBeGreaterThan(128 * 1024)
      expect(Buffer.byteLength(readHuge.body.result!.content, 'utf8')).toBeLessThanOrEqual(128 * 1024)
      expect(readHuge.body.result!.content).not.toContain('\uFFFD')

      // Reject path traversal, absolute paths, Windows drive prefixes, `.snapshots`, governance internals, and cross-agent paths
      const badPaths = [
        '../outside-secret.md',
        'agents/liora/../../outside-secret.md',
        '..\\outside-secret.md',
        '/etc/passwd',
        'C:\\Windows\\win.ini',
        'C:CORE.md',
        'agents/liora/.snapshots/dreaming_state.json',
        '.snapshots/baseline/CORE.md',
        '.governance-meta.json',
        '.session-lineage.json',
        'agents/clair/CORE.md',
      ]
      for (const badPath of badPaths) {
        const res = await host.postAction({
          action: 'read_memory_file',
          agentId: 'liora',
          relPath: badPath,
        })
        expect(res.status, `expected 403/400 for "${badPath}"`).toBeGreaterThanOrEqual(400)
        expect(res.status, `expected 403/400 for "${badPath}"`).toBeLessThan(404)
      }

      // Symlink escape guard (skip gracefully only if OS blocks symlink creation without privileges)
      const symlinkPath = join(lioraPaths.journalDir, 'escape-link.md')
      let symlinkCreated = false
      try {
        symlinkSync(join(root, 'outside-secret.md'), symlinkPath)
        symlinkCreated = true
      } catch {
        symlinkCreated = false
      }
      if (symlinkCreated) {
        const symRes = await host.postAction({
          action: 'read_memory_file',
          agentId: 'liora',
          relPath: 'agents/liora/journal/escape-link.md',
        })
        expect(symRes.status).toBe(403)
        expect(symRes.body.code).toBe('APSIS_MEMORY_PERMISSION_DENIED')
      }
    } finally {
      await host.dispose()
    }
  })

  it('4. supports list_tombstones, list_growth_proposals, evaluate_growth_proposal, list_persona_versions, read_diagnostic_traces, and clear_last_error', async () => {
    const host = await bootMemoryHttpHost({
      label: 'governance-actions',
      mockOrganizerReply: async () => ({
        text: JSON.stringify({
          decision: 'approve',
          feedback: '这条表达很贴合我的脾气，同意加上。',
        }),
      }),
    })

    try {
      // A. Tombstones (agent + shared, newest first)
      const a1 = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        text: '测试墓碑记录第一条柠檬茶',
      })
      const a2 = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        text: '测试墓碑记录第二条桂花拿铁',
      })
      const s1 = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        category: 'shared_facts',
        text: '测试共享墓碑记录旧服务器端口 8080',
      })

      await host.postAction({ action: 'forget_item', agentId: 'liora', itemId: a1.body.result!.itemId!, reason: 'r1' })
      await sleep(15)
      await host.postAction({ action: 'forget_item', agentId: 'liora', itemId: a2.body.result!.itemId!, reason: 'r2' })
      await host.postAction({ action: 'forget_item', agentId: 'liora', itemId: s1.body.result!.itemId!, reason: 'rs1' })

      const agentTombs = await host.postAction<ListTombstonesResult>({
        action: 'list_tombstones',
        agentId: 'liora',
        scope: 'agent',
        limit: 1,
      })
      expect(agentTombs.status).toBe(200)
      expect(agentTombs.body.result?.total).toBe(2)
      expect(agentTombs.body.result?.entries).toHaveLength(1)
      expect(agentTombs.body.result?.entries[0]?.itemId).toBe(a2.body.result!.itemId)
      expect(agentTombs.body.result?.entries[0]?.scope).toBe('agent')

      const sharedTombs = await host.postAction<ListTombstonesResult>({
        action: 'list_tombstones',
        agentId: 'liora',
        scope: 'shared',
      })
      expect(sharedTombs.status).toBe(200)
      expect(sharedTombs.body.result?.total).toBe(1)
      expect(sharedTombs.body.result?.entries[0]?.itemId).toBe(s1.body.result!.itemId)
      expect(sharedTombs.body.result?.entries[0]?.scope).toBe('shared')

      // B. Growth proposals (`agent_to_user`): list (all/pending) -> review accept -> list_persona_versions
      const lioraPaths = host.ctx.apsisMemory.topology.ensureAgentScaffold('liora')
      const proposalId = 'gp_agent01'
      const nowIso = new Date().toISOString()
      host.ctx.apsisMemory.cas.write(
        lioraPaths.growthProposalsFile,
        serializeGrowthProposalRecords([
          {
            id: proposalId,
            direction: 'agent_to_user',
            status: 'pending',
            createdAt: nowIso,
            updatedAt: nowIso,
            title: '代码审阅保持干净克制',
            summary: '审阅架构时优先直击关键盲点，避免冗长客套。',
            proposedContent: '- 审阅架构时优先直击关键盲点，避免冗长客套。',
            evidenceSrc: ['s_demo:t1'],
            targetRelPath: 'cognition/self.md',
            userApproved: false,
            agentApproved: true,
          },
        ]),
      )

      const pendingList = await host.postAction<GrowthProposalSummary[]>({
        action: 'list_growth_proposals',
        agentId: 'liora',
        status: 'pending',
      })
      expect(pendingList.status).toBe(200)
      expect(pendingList.body.result).toHaveLength(1)
      expect(pendingList.body.result?.[0]?.id).toBe(proposalId)

      const acceptRes = await host.postAction<{ proposal: GrowthProposalSummary; applied: boolean }>({
        action: 'review_growth_proposal',
        agentId: 'liora',
        proposalId,
        decision: 'accept',
      })
      expect(acceptRes.status).toBe(200)
      expect(acceptRes.body.result?.applied).toBe(true)

      const acceptedList = await host.postAction<GrowthProposalSummary[]>({
        action: 'list_growth_proposals',
        agentId: 'liora',
        status: 'accepted',
      })
      expect(acceptedList.body.result).toHaveLength(1)
      const rejectedList = await host.postAction<GrowthProposalSummary[]>({
        action: 'list_growth_proposals',
        agentId: 'liora',
        status: 'rejected',
      })
      expect(rejectedList.body.result).toHaveLength(0)

      // Also verify `forget_item` forwards `expectedText` through sse-bridge and rejects mismatches with 409
      const guardItem = await host.postAction<RememberItemResult>({
        action: 'remember_item',
        agentId: 'liora',
        text: '当前最新版偏好：热美式不加糖',
      })
      const mismatchForget = await host.postAction({
        action: 'forget_item',
        agentId: 'liora',
        itemId: guardItem.body.result!.itemId!,
        expectedText: '过时旧文本：冰拿铁',
      })
      expect(mismatchForget.status).toBe(409)
      expect(mismatchForget.body.code).toBe('APSIS_MEMORY_FORGET_TEXT_MISMATCH')

      const versionsRes = await host.postAction<PersonaVersionBackupSummary[]>({
        action: 'list_persona_versions',
        agentId: 'liora',
      })
      expect(versionsRes.status).toBe(200)
      expect(versionsRes.body.result).toHaveLength(1)
      expect(versionsRes.body.result?.[0]?.proposalId).toBe(proposalId)

      // C. Diagnostic traces & clear_last_error
      host.ctx.apsisMemory.reportError('memory:test-diag', new Error('Simulated transient issue'))
      expect((await host.getSnapshotHttp()).body.lastError?.where).toBe('memory:test-diag')

      const tracesRes = await host.postAction<MemoryTraceEntry[]>({
        action: 'read_diagnostic_traces',
        kind: 'error',
        limit: 10,
      })
      expect(tracesRes.status).toBe(200)
      expect(tracesRes.body.result?.some(t => t.action === 'memory:test-diag')).toBe(true)

      host.publishedTopics.length = 0
      const clearRes = await host.postAction<{ cleared: boolean }>({
        action: 'clear_last_error',
      })
      expect(clearRes.status).toBe(200)
      expect(clearRes.body.result?.cleared).toBe(true)
      expect((await host.getSnapshotHttp()).body.lastError).toBeNull()
      expect(host.publishedTopics).toContain('memory')
    } finally {
      await host.dispose()
    }
  })

  it('5. [R3-P3-03] paginates preview_historical_sessions with cursor/limit and disposes/releases events without retaining them', async () => {
    const persistenceSessions = new Map<
      string,
      {
        readonly header: Session['header']
        readonly events: readonly SessionEvent[]
        readonly title?: string
        readonly updatedAt?: number
        onDispose?: () => void
      }
    >()
    const disposedIds: string[] = []
    const baseCreatedAt = Date.now() - 86_400_000

    for (let i = 1; i <= 5; i += 1) {
      const sid = `hist-sess-${String(i)}`
      const s = createTestSession(sid as SessionId, undefined, {
        version: SESSION_FORMAT_VERSION,
        id: sid as SessionId,
        createdAt: baseCreatedAt + i * 1000,
        isSeeded: false,
      })
      s.append('turn/start', { turn: 1 } as never)
      s.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: `历史话题 ${String(i)}：讨论本地工作流细节` }],
          source: { kind: 'user' },
        }),
        { surfaceOp: 'append' },
      )
      s.append(
        'assistant/message',
        createAssistantMessage({
          content: [{ type: 'text', text: `好的，我们记录一下第 ${String(i)} 条历史讨论。` }],
        }) as never,
        { surfaceOp: 'append' },
      )
      s.append('turn/end', { turn: 1, reason: { kind: 'completed' } } as never)

      persistenceSessions.set(sid, {
        header: s.header,
        events: s.snapshotEvents(),
        title: `历史会话 #${String(i)}`,
        updatedAt: baseCreatedAt + i * 10_000,
        onDispose: () => disposedIds.push(sid),
      })
    }

    const host = await bootMemoryHttpHost({
      label: 'hist-pagination',
      persistenceSessions,
    })

    try {
      // Page 1 (limit=2)
      const p1 = await host.postAction<HistoricalSessionsPreview>({
        action: 'preview_historical_sessions',
        agentId: 'liora',
        limit: 2,
      })
      expect(p1.status).toBe(200)
      const r1 = p1.body.result!
      expect(r1.sessionCount).toBe(5)
      expect(r1.totalTurns).toBe(5)
      expect(r1.sessionIds).toHaveLength(5)
      expect(r1.estimatedInputTokens).toBeGreaterThan(4500)
      expect(r1.items).toHaveLength(2)
      expect(r1.hasMore).toBe(true)
      expect(typeof r1.nextCursor).toBe('string')
      expect(r1.nextCursor).not.toBe('2')
      // Newest first by updatedAt
      expect(r1.items[0]?.sessionId).toBe('hist-sess-5')
      expect(r1.items[0]?.title).toBe('历史会话 #5')
      expect(r1.items[0]?.turnCount).toBe(1)
      expect(r1.items[0]?.estimatedInputTokens).toBeGreaterThan(900)
      // Verify no events array leaked on preview items
      expect('events' in (r1.items[0] as object)).toBe(false)
      // Every observed session was immediately disposed during preview scan
      expect(disposedIds).toHaveLength(5)

      // Page 2 (keyset cursor from Page 1, limit=2)
      const p2 = await host.postAction<HistoricalSessionsPreview>({
        action: 'preview_historical_sessions',
        agentId: 'liora',
        cursor: r1.nextCursor!,
        limit: 2,
      })
      expect(p2.status).toBe(200)
      expect(p2.body.result?.items.map(i => i.sessionId)).toEqual(['hist-sess-3', 'hist-sess-2'])
      expect(p2.body.result?.hasMore).toBe(true)
      expect(typeof p2.body.result?.nextCursor).toBe('string')
      expect(p2.body.result?.nextCursor).not.toBe('4')

      // Page 3 (keyset cursor from Page 2, limit=2)
      const p3 = await host.postAction<HistoricalSessionsPreview>({
        action: 'preview_historical_sessions',
        agentId: 'liora',
        cursor: p2.body.result!.nextCursor!,
        limit: 2,
      })
      expect(p3.status).toBe(200)
      expect(p3.body.result?.items.map(i => i.sessionId)).toEqual(['hist-sess-1'])
      expect(p3.body.result?.hasMore).toBe(false)
      expect(p3.body.result?.nextCursor).toBeNull()

      // Invalid cursor (including legacy numeric offset) -> 400
      const badCursor = await host.postAction({
        action: 'preview_historical_sessions',
        agentId: 'liora',
        cursor: 'not-a-valid-cursor',
      })
      expect(badCursor.status).toBe(400)
      const legacyNumericCursor = await host.postAction({
        action: 'preview_historical_sessions',
        agentId: 'liora',
        cursor: '2',
      })
      expect(legacyNumericCursor.status).toBe(400)
    } finally {
      await host.dispose()
    }
  })

  it('6. exports typed convenience methods on apsisMemoryClient delegating to invokeAction with smart read-only refresh skipping', async () => {
    const fetchCalls: { url: string; body?: MemoryClientActionRequest }[] = []
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const parsedBody =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as MemoryClientActionRequest) : undefined
      fetchCalls.push({ url, ...(parsedBody ? { body: parsedBody } : {}) })
      if (url.endsWith('/snapshot')) {
        return new Response(
          JSON.stringify({
            revision: 1,
            enabled: true,
            autoDreamOnIdle: true,
            firstEnabledAt: 1700000000000,
            defaultAgentId: 'liora',
            memoryRootDir: '/mem',
            externalIndexDir: '/idx',
            sharePublicFacts: true,
            journalRolloverHour: 4,
            watcherActive: true,
            sessionModes: {},
            sessionAgents: {},
            agents: {},
            conflictFiles: [],
            lastError: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true, result: { stub: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const ctx = new Context()
    ctx.provide('slots' as never, {
      provideRoot: vi.fn(),
      inject: vi.fn(),
      register: vi.fn(() => () => {}),
    } as never)
    ctx.provide('locale' as never, {
      register: vi.fn(() => () => {}),
      bind: vi.fn(() => (k: string) => k),
    } as never)
    ctx.provide('configForms' as never, {
      get: vi.fn(() => ({
        subscribe: vi.fn(() => () => {}),
        getSnapshot: vi.fn(() => ({ value: {} })),
        set: vi.fn(),
      })),
    } as never)

    try {
      ctx.plugin(ApsisMemoryClient)
      await sleep(30)
      fetchCalls.length = 0

      const client = ctx.apsisMemoryClient
      // Read-only convenience methods must NOT trigger redundant `/snapshot` refresh
      await client.listMemoryItems({ agentId: 'liora', limit: 20, offset: 0 })
      await client.searchMemory({ query: '乌龙茶', bypassGreetingShortCircuit: true })
      await client.listMemoryFiles('liora')
      await client.readMemoryFile('agents/liora/CORE.md', 'liora')
      await client.listTombstones({ agentId: 'liora', scope: 'agent', limit: 50 })
      await client.listGrowthProposals({ agentId: 'liora', status: 'pending' })
      await client.listPersonaVersions('liora')
      await client.readDiagnosticTraces({ agentId: 'liora', kind: 'recall', limit: 30 })
      await client.previewHistoricalSessions({ agentId: 'liora', cursor: '0', limit: 10 })

      expect(fetchCalls.filter(c => c.url.endsWith('/snapshot'))).toHaveLength(0)
      expect(fetchCalls.map(c => c.body?.action)).toEqual([
        'list_memory_items',
        'search_memory',
        'list_memory_files',
        'read_memory_file',
        'list_tombstones',
        'list_growth_proposals',
        'list_persona_versions',
        'read_diagnostic_traces',
        'preview_historical_sessions',
      ])

      // Mutating convenience methods DO refresh snapshot after succeeding
      fetchCalls.length = 0
      await client.rememberItem({ text: 'test', category: 'shared_facts', pinned: true })
      await client.updateMemoryItem({
        itemId: 'm_1',
        text: 'updated',
        pinned: false,
        expectedFileMtimeMs: 123,
        expectedFileSha256: 'abc123',
      })
      await client.forgetItem('m_2', { agentId: 'liora', scope: 'shared', reason: 'cleanup' })
      await client.clearLastError()

      const actionCalls = fetchCalls.filter(c => c.url.endsWith('/actions'))
      expect(actionCalls.map(c => c.body?.action)).toEqual([
        'remember_item',
        'update_memory_item',
        'forget_item',
        'clear_last_error',
      ])
      expect(actionCalls[1]?.body).toMatchObject({
        action: 'update_memory_item',
        expectedFileSha256: 'abc123',
      })
      expect(actionCalls[2]?.body).toMatchObject({
        action: 'forget_item',
        scope: 'shared',
      })
      expect(fetchCalls.filter(c => c.url.endsWith('/snapshot'))).toHaveLength(4)
    } finally {
      await ctx.fiber.dispose()
      globalThis.fetch = origFetch
    }
  })
})
