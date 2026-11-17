import type { IncomingMessage } from 'node:http'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ApsisFieldUiMeta } from '@apsis-ai/core-infra'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { CasFileStore, MemoryFileWatcher } from './cas-fs.js'
import {
  buildDeterministicSessionHandoff,
  buildFrozenMemoryPromptSection,
  buildHandoffFromCompactionSummary,
  parseHandoffDocument,
  serializeHandoffDocument,
  upsertHandoffEntry,
} from './handoff.js'
import { MemoryIndexWorkerClient, type SearchFtsOptions, type SearchFtsOutcome } from './index-worker/client.js'
import {
  assertSafeAgentSlug,
  computeJournalDate,
  createMemoryTopology,
  toPosixRelPath,
  type MemoryStorageTopology,
} from './layout.js'
import {
  appendAtomicItems,
  generateDeterministicItemId,
  parseAtomicDocument,
  serializeAtomicDocument,
} from './parser/atomic-items.js'
import { reconcileDerivedPageManualEdit, serializeDerivedPage } from './parser/derived-page.js'
import {
  exportMemoryBundle,
  importExternalMarkdownDir,
  importIsomorphicBundle,
  rollbackImportBatch,
  type ExportMemoryBundleResult,
  type ImportExternalMarkdownResult,
  type ImportIsomorphicResult,
  type RollbackImportBatchResult,
} from './porter.js'
import {
  buildMemoryRecallUserMessage,
  buildSoloAwayMicroSummary,
  parseGrowthProposalsMarkdown,
} from './recall-builder.js'
import { mountMemoryWebRoutes, type MemorySseBridgeHandle } from './sse-bridge.js'
import type {
  ApsisMemorySnapshot,
  MemoryIndexStats,
  SelfModelSelectionRef,
  SessionMemoryMode,
  SessionRecallTurnRecord,
} from './types.js'

export * from './cas-fs.js'
export * from './handoff.js'
export * from './index-worker/client.js'
export * from './layout.js'
export * from './parser/atomic-items.js'
export * from './parser/derived-page.js'
export * from './parser/journal-doc.js'
export * from './porter.js'
export * from './recall-builder.js'
export * from './sse-bridge.js'
export * from './tokenizer.js'
export * from './types.js'

function uiMeta(meta: ApsisFieldUiMeta): ApsisFieldUiMeta {
  return meta
}

function readVolatile<T>(field: Volatile<T> | T | undefined, fallback: T): T {
  if (field !== null && typeof field === 'object' && 'get' in field && typeof field.get === 'function') {
    const val = (field as { get(): unknown }).get()
    return val === undefined ? fallback : (val as T)
  }
  return field === undefined ? fallback : (field as T)
}

function isForegroundAgent(agent: Agent): boolean {
  return agent.session?.header?.origin !== 'subagent'
}

export interface ApsisMemoryService {
  readonly topology: MemoryStorageTopology
  readonly cas: CasFileStore
  readonly isDisposed: boolean

  getDefaultAgentId(): string
  resolveAgentIdForSession(sessionId: string): string
  getSessionMode(sessionId: string): SessionMemoryMode
  setSessionMode(sessionId: string, mode: SessionMemoryMode): void

  reconcileAgentIndex(agentId?: string, forceFull?: boolean): Promise<MemoryIndexStats>
  searchMemory(options: SearchFtsOptions & { readonly agentId?: string }): Promise<SearchFtsOutcome>
  addQuickNote(text: string, agentId?: string, sessionId?: string): Promise<{ readonly itemId: string }>
  syncSessionHandoff(agent: Agent): void

  exportBundle(destinationDir: string, agentId?: string): ExportMemoryBundleResult
  importBundle(sourceBundleDir: string, agentId?: string): Promise<ImportIsomorphicResult>
  importExternalMarkdown(
    externalSourceDir: string,
    options?: { readonly agentId?: string; readonly batchId?: string },
  ): Promise<ImportExternalMarkdownResult>
  rollbackImportBatch(batchId: string, agentId?: string): Promise<RollbackImportBatchResult>

  getSnapshot(): ApsisMemorySnapshot
  subscribe(listener: (snapshot: ApsisMemorySnapshot) => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisMemory: ApsisMemoryService
  }
}

const SelfModelRefSchema = z.object({
  mode: z.union(['follow_agent_primary', 'custom']).default('follow_agent_primary'),
  provider: z.string().default(''),
  model: z.string().default(''),
})

export const Config = z.object({
  enabled: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'general',
        order: 10,
        i18nKey: 'apsis.memory.fields.enabled',
      }),
    ),
  memoryRootDir: z
    .string()
    .default('')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'storage',
        order: 20,
        i18nKey: 'apsis.memory.fields.memoryRootDir',
      }),
    ),
  externalIndexRootDir: z.string().hidden(),
  defaultAgentId: z
    .string()
    .default('default')
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'general',
        order: 15,
        i18nKey: 'apsis.memory.fields.defaultAgentId',
      }),
    ),
  sharePublicFacts: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'privacy',
        order: 30,
        i18nKey: 'apsis.memory.fields.sharePublicFacts',
      }),
    ),
  journalRolloverHour: z
    .number()
    .min(0)
    .max(12)
    .default(4)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'journal',
        order: 40,
        advanced: true,
        i18nKey: 'apsis.memory.fields.journalRolloverHour',
      }),
    ),
  recallTimeoutMs: z
    .number()
    .min(100)
    .max(5000)
    .default(800)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'retrieval',
        order: 50,
        advanced: true,
        i18nKey: 'apsis.memory.fields.recallTimeoutMs',
      }),
    ),
  maxRecalledItems: z
    .number()
    .min(1)
    .max(8)
    .default(3)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'retrieval',
        order: 55,
        advanced: true,
        i18nKey: 'apsis.memory.fields.maxRecalledItems',
      }),
    ),
  enableAwaySoloSummary: z
    .boolean()
    .default(true)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'experience',
        order: 60,
        i18nKey: 'apsis.memory.fields.enableAwaySoloSummary',
      }),
    ),
  selfCognitionModel: SelfModelRefSchema.default({
    mode: 'follow_agent_primary',
    provider: '',
    model: '',
  })
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'models',
        order: 70,
        advanced: true,
        i18nKey: 'apsis.memory.fields.selfCognitionModel',
      }),
    ),
})

export interface Config {
  enabled?: Volatile<boolean> | boolean
  memoryRootDir?: Volatile<string> | string
  externalIndexRootDir?: string
  defaultAgentId?: Volatile<string> | string
  sharePublicFacts?: Volatile<boolean> | boolean
  journalRolloverHour?: Volatile<number> | number
  recallTimeoutMs?: Volatile<number> | number
  maxRecalledItems?: Volatile<number> | number
  enableAwaySoloSummary?: Volatile<boolean> | boolean
  selfCognitionModel?: Volatile<SelfModelSelectionRef> | SelfModelSelectionRef
}

export const name = 'apsis-memory'

interface HostConnectionGate {
  requestRejection?(req: IncomingMessage): number | undefined
}

export function apply(ctx: Context, config: Config = {}): void {
  let disposed = false

  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  const cas = new CasFileStore()
  const configuredRoot = readVolatile(config.memoryRootDir, '').trim()
  const topology = createMemoryTopology(
    {
      ...(configuredRoot ? { memoryRootDir: configuredRoot } : {}),
      ...(config.externalIndexRootDir ? { externalIndexRootDir: config.externalIndexRootDir } : {}),
    },
    (filePath, content) => {
      cas.write(filePath, content)
    },
  )

  const getDefaultAgentId = (): string => {
    const raw = readVolatile(config.defaultAgentId, 'default').trim() || 'default'
    try {
      return assertSafeAgentSlug(raw)
    } catch {
      return 'default'
    }
  }

  const workerClients = new Map<string, MemoryIndexWorkerClient>()
  const sessionModes = new Map<string, SessionMemoryMode>()
  const sessionAgentBindings = new Map<string, string>()
  const frozenPromptCache = new Map<string, string>()
  const recentRecallsBySession = new Map<string, SessionRecallTurnRecord[]>()
  const listeners = new Set<(snapshot: ApsisMemorySnapshot) => void>()

  let latestStats: MemoryIndexStats = {
    agentId: getDefaultAgentId(),
    activeItemCount: 0,
    invalidatedItemCount: 0,
    sharedFactCount: 0,
    indexedFileCount: 0,
    lastIndexedAt: null,
  }
  let lastHandoffSyncedAt: number | null = null
  let conflictFiles: string[] = []
  let sseBridge: MemorySseBridgeHandle | undefined

  const getWorkerForAgent = (rawAgentId?: string): MemoryIndexWorkerClient => {
    const agentId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    let client = workerClients.get(agentId)
    if (!client) {
      const paths = topology.ensureAgentScaffold(agentId)
      client = new MemoryIndexWorkerClient(agentId, paths.sqliteIndexFile)
      workerClients.set(agentId, client)
    }
    return client
  }

  const emitChange = (): void => {
    if (disposed) return
    sseBridge?.broadcast()
    if (listeners.size > 0) {
      const snap = buildSnapshot()
      for (const fn of listeners) {
        try {
          fn(snap)
        } catch {
          // Isolate listener errors
        }
      }
    }
  }

  const reconcileAgentIndex = async (rawAgentId?: string, forceFull = false): Promise<MemoryIndexStats> => {
    const agentId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    const worker = getWorkerForAgent(agentId)
    const todayDate = computeJournalDate(Date.now(), readVolatile(config.journalRolloverHour, 4))
    await worker.reconcileFromPlaintext({
      topology,
      cas,
      todayDate,
      forceFull,
    })
    const stats = await worker.getStats()
    if (agentId === getDefaultAgentId()) {
      latestStats = stats
    }
    conflictFiles = topology.scanConflictFiles(agentId)
    emitChange()
    return stats
  }

  // Handle manual external file edits (including derived-page block-level diff auto-pinning!)
  const watcher = new MemoryFileWatcher({
    watchDirs: [topology.sharedDir, topology.agentsRootDir],
    cas,
    debounceMs: 1500,
    async onExternalChange(ev) {
      if (disposed) return
      if (ev.isConflictCopy) {
        conflictFiles = topology.scanConflictFiles()
        emitChange()
        return
      }

      const defaultId = getDefaultAgentId()
      const paths = topology.forAgent(defaultId)

      // Check if user edited a derived page (`CORE.md`, `cognition/self.md`, `cognition/worldview.md`)
      const derivedTargets = [paths.coreFile, paths.selfCognitionFile, paths.worldviewFile]
      if (!ev.deleted && ev.content !== undefined && derivedTargets.includes(ev.filePath)) {
        const rel = toPosixRelPath(paths.agentDir, ev.filePath)
        const baselinePath = join(paths.baselineDir, rel)
        const baselineRead = cas.read(baselinePath)
        const today = computeJournalDate(Date.now(), readVolatile(config.journalRolloverHour, 4))
        const diffRes = reconcileDerivedPageManualEdit(
          baselineRead.exists ? baselineRead.content : null,
          ev.content,
          today,
        )

        if (diffRes.promotedCount > 0) {
          const protectedText = serializeDerivedPage(diffRes.protectedDocument)
          cas.write(ev.filePath, protectedText)
          cas.write(baselinePath, protectedText)

          if (diffRes.extractedManualItems.length > 0) {
            const curFacts = cas.read(paths.itemFiles.facts_and_prefs)
            const nextFacts = appendAtomicItems(
              parseAtomicDocument(curFacts.content),
              diffRes.extractedManualItems,
            )
            cas.write(
              paths.itemFiles.facts_and_prefs,
              serializeAtomicDocument(nextFacts),
              curFacts.exists ? curFacts.sha256 : undefined,
            )
          }
        }
      }

      await reconcileAgentIndex(defaultId, false)
    },
  })

  // Initialize scaffold & kick off non-blocking initial index sync
  topology.ensureAgentScaffold(getDefaultAgentId())
  watcher.start()
  void reconcileAgentIndex(getDefaultAgentId(), false).catch(() => {})

  const resolveAgentIdForSession = (sessionId: string): string => {
    return sessionAgentBindings.get(sessionId) ?? getDefaultAgentId()
  }

  const getSessionMode = (sessionId: string): SessionMemoryMode => {
    return sessionModes.get(sessionId) ?? 'write'
  }

  const setSessionMode = (sessionId: string, mode: SessionMemoryMode): void => {
    sessionModes.set(sessionId, mode)
    if (mode === 'incognito') {
      frozenPromptCache.set(sessionId, '')
    }
    emitChange()
  }

  /**
   * Lazy startup handoff catch-up: if another live/recent foreground session advanced past its
   * recorded `lastEventSeq` in `HANDOFF.md` before the window closed, flush it deterministically first.
   */
  const catchUpStaleHandoffs = (agentId: string, excludeSessionId: string): void => {
    const agentsSvc = (ctx as unknown as { get(k: 'agents'): Context['agents'] | undefined }).get('agents')
    if (!agentsSvc) return

    const paths = topology.ensureAgentScaffold(agentId)
    const handoffRead = cas.read(paths.handoffFile)
    let handoffDoc = parseHandoffDocument(handoffRead.content)
    const knownSeqBySession = new Map(handoffDoc.entries.map(e => [e.sessionId, e.lastEventSeq]))
    let mutated = false

    for (const liveAgent of agentsSvc.list()) {
      if (!isForegroundAgent(liveAgent)) continue
      const sid = String(liveAgent.session.id)
      if (sid === excludeSessionId || getSessionMode(sid) !== 'write') continue

      const currentSeq = Number(liveAgent.session.seq ?? 0)
      const recordedSeq = knownSeqBySession.get(sid) ?? 0
      if (currentSeq <= recordedSeq) continue

      const entry = buildDeterministicSessionHandoff({
        sessionId: sid,
        messages: liveAgent.session.deriveMessages(),
        lastEventSeq: currentSeq,
      })
      if (entry) {
        handoffDoc = upsertHandoffEntry(handoffDoc, entry, 5)
        mutated = true
      }
    }

    if (mutated) {
      cas.write(paths.handoffFile, serializeHandoffDocument(handoffDoc))
      lastHandoffSyncedAt = Date.now()
    }
  }

  const syncSessionHandoff = (agent: Agent): void => {
    if (!readVolatile(config.enabled, true) || !isForegroundAgent(agent)) return
    const sid = String(agent.session.id)
    if (getSessionMode(sid) !== 'write') return

    const agentId = resolveAgentIdForSession(sid)
    const paths = topology.ensureAgentScaffold(agentId)
    const entry = buildDeterministicSessionHandoff({
      sessionId: sid,
      messages: agent.session.deriveMessages(),
      lastEventSeq: Number(agent.session.seq ?? 0),
    })
    if (!entry) return

    const cur = cas.read(paths.handoffFile)
    const nextDoc = upsertHandoffEntry(parseHandoffDocument(cur.content), entry, 5)
    cas.write(paths.handoffFile, serializeHandoffDocument(nextDoc))
    lastHandoffSyncedAt = Date.now()
    emitChange()
  }

  // 1. Mount Session-Frozen Core Memory + Handoff Snapshot onto `ctx.systemPrompt` (`interpolate: false`!)
  ctx.inject(['systemPrompt'], child => {
    child.effect(() =>
      child.systemPrompt.section({
        name: 'apsis:memory-core',
        order: 250,
        interpolate: false,
        text({ agent }) {
          if (!readVolatile(config.enabled, true) || !agent || !isForegroundAgent(agent)) {
            return ''
          }
          const sid = String(agent.session.id)
          if (getSessionMode(sid) === 'incognito') {
            return ''
          }

          const cached = frozenPromptCache.get(sid)
          if (cached !== undefined) {
            return cached
          }

          const agentId = resolveAgentIdForSession(sid)
          catchUpStaleHandoffs(agentId, sid)

          const paths = topology.ensureAgentScaffold(agentId)
          const sharedMarkdown = readVolatile(config.sharePublicFacts, true)
            ? cas.read(topology.sharedFactsFile).content
            : ''
          const coreMarkdown = cas.read(paths.coreFile).content
          const handoffDoc = parseHandoffDocument(cas.read(paths.handoffFile).content)
          const soloAwaySummary = readVolatile(config.enableAwaySoloSummary, true)
            ? buildSoloAwayMicroSummary(cas.read(paths.itemFiles.experiences).content)
            : null

          const built = buildFrozenMemoryPromptSection({
            sharedFactsMarkdown: sharedMarkdown,
            coreMarkdown,
            handoffDoc,
            currentSessionId: sid,
            soloAwaySummary,
            maxCoreLines: 200,
          })

          frozenPromptCache.set(sid, built)
          return built
        },
      }),
    )
  })

  // 2. Dynamic Non-Blocking Recall (`agent/pre-step` waterfall listener -> `apsis:memory-recall` with 800ms circuit breaker)
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    if (!readVolatile(config.enabled, true) || !isForegroundAgent(payload.agent)) {
      return decision
    }

    const sid = String(payload.agent.session.id)
    if (getSessionMode(sid) === 'incognito') {
      return decision
    }

    // Only run recall when a genuine user message is entering on this step
    const userMessages = decision.messages.filter(m => m.source.kind === 'user')
    if (userMessages.length === 0) {
      return decision
    }

    const queryText = userMessages
      .flatMap(m => m.content)
      .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
      .map(b => b.text)
      .join(' ')
      .trim()

    if (!queryText) return decision

    const agentId = resolveAgentIdForSession(sid)
    const worker = getWorkerForAgent(agentId)
    const outcome = await worker.searchFts({
      query: queryText,
      includeShared: readVolatile(config.sharePublicFacts, true),
      limit: readVolatile(config.maxRecalledItems, 3),
      timeoutMs: readVolatile(config.recallTimeoutMs, 800),
    })

    if (outcome.hits.length === 0) {
      return decision
    }

    const recallMsg = buildMemoryRecallUserMessage({
      agentId,
      hits: outcome.hits,
    })

    const turnRecord: SessionRecallTurnRecord = {
      sessionId: sid,
      turn: payload.turn,
      timestamp: Date.now(),
      items: outcome.hits,
    }
    const prevRecalls = recentRecallsBySession.get(sid) ?? []
    recentRecallsBySession.set(sid, [turnRecord, ...prevRecalls].slice(0, 20))
    emitChange()

    return {
      ...decision,
      messages: [recallMsg, ...decision.messages],
    }
  })

  // 3. Compaction Side-Channel Guard: strip `apsis:memory-recall` before LLM summarization
  ctx.on('llm/stream', (options, next) => {
    if ((options as { purpose?: string }).purpose === 'compaction' && Array.isArray(options.messages)) {
      options.messages = options.messages.filter(
        msg => !(msg.role === 'user' && (msg.source as { kind?: string } | undefined)?.kind === 'apsis:memory-recall'),
      )
    }
    return next()
  })

  // 4. Zero-Cost Compaction Summary Reuse -> update `HANDOFF.md` immediately upon `compaction/summary`
  ctx.on('session/event', (session, event) => {
    if (!readVolatile(config.enabled, true) || session.header.origin === 'subagent') return
    if (event.type !== 'compaction/summary') return

    const sid = String(session.id)
    if (getSessionMode(sid) !== 'write') return

    const data = event.data as {
      summary?: readonly ContentBlock[]
      shadowedSeqs?: readonly number[]
    }
    if (!data.summary || data.summary.length === 0) return

    const agentId = resolveAgentIdForSession(sid)
    const paths = topology.ensureAgentScaffold(agentId)
    const entry = buildHandoffFromCompactionSummary({
      sessionId: sid,
      summaryBlocks: data.summary,
      shadowedSeqs: data.shadowedSeqs ?? [],
      fallbackSeq: Number(event.seq ?? 0),
    })
    if (!entry) return

    const cur = cas.read(paths.handoffFile)
    const nextDoc = upsertHandoffEntry(parseHandoffDocument(cur.content), entry, 5)
    cas.write(paths.handoffFile, serializeHandoffDocument(nextDoc))
    lastHandoffSyncedAt = Date.now()
    emitChange()
  })

  // 5. Turn-End Handoff Refresh (via `@apsis-ai/core-infra` background scheduler when present)
  ctx.on('agent/turn-stopping', ({ agent }) => {
    if (!readVolatile(config.enabled, true) || !isForegroundAgent(agent)) return
    const sid = String(agent.session.id)
    if (getSessionMode(sid) !== 'write') return

    const coreInfra = (ctx as unknown as { get(k: 'apsisCoreInfra'): Context['apsisCoreInfra'] | undefined }).get(
      'apsisCoreInfra',
    )
    if (coreInfra) {
      const agentId = resolveAgentIdForSession(sid)
      coreInfra.enqueueTask({
        kind: 'memory:handoff',
        label: `Refresh HANDOFF.md for session ${sid.slice(0, 8)}`,
        scopeKey: `agent:${agentId}`,
        priority: 'high',
        preemptible: false,
        async run(taskCtx) {
          taskCtx.assertCommitAllowed()
          syncSessionHandoff(agent)
        },
      })
    } else {
      syncSessionHandoff(agent)
    }
  })

  const addQuickNote = async (
    text: string,
    rawAgentId?: string,
    sessionId?: string,
  ): Promise<{ readonly itemId: string }> => {
    const clean = text.trim()
    if (!clean) throw new Error('Note text cannot be empty.')
    const agentId = assertSafeAgentSlug(rawAgentId ?? getDefaultAgentId())
    const paths = topology.ensureAgentScaffold(agentId)
    const today = computeJournalDate(Date.now(), readVolatile(config.journalRolloverHour, 4))
    const srcTag = sessionId ? `s_${sessionId}` : 'manual'
    const itemId = generateDeterministicItemId(`${srcTag}:${String(Date.now())}:${clean}`)

    // Append to inbox quick_notes.md for human review & items/facts_and_prefs.md for immediate recall
    const curNotes = cas.read(paths.quickNotesFile)
    cas.write(paths.quickNotesFile, `${curNotes.content.trimEnd()}\n- [${today}] ${clean}\n`)

    const curFacts = cas.read(paths.itemFiles.facts_and_prefs)
    const nextFacts = appendAtomicItems(parseAtomicDocument(curFacts.content), [
      {
        id: itemId,
        text: clean,
        src: [srcTag],
        since: today,
      },
    ])
    cas.write(
      paths.itemFiles.facts_and_prefs,
      serializeAtomicDocument(nextFacts),
      curFacts.exists ? curFacts.sha256 : undefined,
    )

    await reconcileAgentIndex(agentId, false)
    return { itemId }
  }

  // 6. Register `/memory` Slash Command for Native UI Transition Period (`@deepseek-ai/dsh-commands`)
  ctx.inject(['commands'], child => {
    child.effect(() =>
      child.commands.register({
        definitionId: '@apsis-ai/memory:memory' as NonNullable<CommandDefinition['definitionId']>,
        name: 'memory',
        description: 'Inspect, search, note, or manage Apsis long-term memory (/memory status|search|note|handoff|mode|rebuild)',
        input: { hint: '[status | search <query> | note <text> | handoff | mode <write|readonly|incognito> | rebuild]' },
        async handler({ agent, rawInput }) {
          const trimmed = rawInput.trim()
          const sid = String(agent.session.id)
          const agentId = resolveAgentIdForSession(sid)

          if (!trimmed || trimmed === 'status') {
            const stats = await reconcileAgentIndex(agentId, false)
            const mode = getSessionMode(sid)
            const conflictHint =
              conflictFiles.length > 0 ? `\nConflicts isolated: ${conflictFiles.join(', ')}` : ''
            return {
              kind: 'success',
              text: `[Apsis Memory · agent=${agentId} · mode=${mode}] Active items: ${String(stats.activeItemCount)}, Shared facts: ${String(stats.sharedFactCount)}, Invalidated: ${String(stats.invalidatedItemCount)}, Indexed files: ${String(stats.indexedFileCount)}.${conflictHint}`,
            }
          }

          if (trimmed === 'rebuild') {
            const stats = await reconcileAgentIndex(agentId, true)
            return {
              kind: 'success',
              text: `Rebuilt external SQLite index for "${agentId}": ${String(stats.activeItemCount)} active items indexed.`,
            }
          }

          if (trimmed === 'handoff') {
            const paths = topology.forAgent(agentId)
            const doc = parseHandoffDocument(cas.read(paths.handoffFile).content)
            if (doc.entries.length === 0) {
              return { kind: 'success', text: 'HANDOFF.md currently has no recorded sessions.' }
            }
            const lines = doc.entries.map(
              e => `• [${e.sessionId.slice(0, 8)} seq:${String(e.lastEventSeq)}] ${e.title}: ${e.summary}`,
            )
            return { kind: 'success', text: lines.join('\n') }
          }

          if (trimmed.startsWith('mode ')) {
            const nextMode = trimmed.slice(5).trim() as SessionMemoryMode
            if (nextMode !== 'write' && nextMode !== 'readonly' && nextMode !== 'incognito') {
              return { kind: 'error', text: 'Usage: /memory mode <write|readonly|incognito>' }
            }
            setSessionMode(sid, nextMode)
            return { kind: 'success', text: `Session memory mode switched to "${nextMode}".` }
          }

          if (trimmed.startsWith('search ')) {
            const q = trimmed.slice(7).trim()
            const res = await getWorkerForAgent(agentId).searchFts({
              query: q,
              includeShared: readVolatile(config.sharePublicFacts, true),
              limit: 5,
            })
            if (res.hits.length === 0) {
              return { kind: 'success', text: `No memory items matched "${q}".` }
            }
            return {
              kind: 'success',
              text: res.hits
                .map(h => `[${h.itemId} · score:${String(h.score)} · ${h.sinceDate}] ${h.textPreview}`)
                .join('\n'),
            }
          }

          if (trimmed.startsWith('note ')) {
            const noteBody = trimmed.slice(5).trim()
            if (!noteBody) return { kind: 'error', text: 'Usage: /memory note <text>' }
            const { itemId } = await addQuickNote(noteBody, agentId, sid)
            return { kind: 'success', text: `Saved atomic memory item ${itemId} to facts_and_prefs.md & inbox.` }
          }

          return {
            kind: 'error',
            text: 'Unknown subcommand. Supported: status, search <q>, note <text>, handoff, mode <write|readonly|incognito>, rebuild.',
          }
        },
      }),
    )
  })

  // 7. Register On-Demand Agent Tools: `memory_search` & `memory_read_origin` (`@deepseek-ai/dsh-tools`)
  ctx.inject(['tools'], child => {
    child.effect(() =>
      child.tools.register(
        defineTool({
          name: 'memory_search',
          description:
            'Search long-term plain-text memory items (facts, preferences, experiences) using Chinese/multilingual FTS5.',
          parameters: {
            query: {
              type: 'string',
              required: true,
              description: 'Keywords or proper nouns to search in long-term memory.',
            },
            limit: {
              type: 'integer',
              description: 'Maximum items to return (1-10, default 5).',
            },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                hits: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      itemId: { type: 'string', required: true },
                      text: { type: 'string', required: true },
                      sinceDate: { type: 'string', required: true },
                      category: { type: 'string', required: true },
                      score: { type: 'number', required: true },
                    },
                  },
                  required: true,
                },
              },
            },
            render(_args, value) {
              return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
            },
          },
          isConcurrencySafe: () => true,
          async execute(args, exec) {
            const sid = exec.agent ? String(exec.agent.session.id) : ''
            const agentId = sid ? resolveAgentIdForSession(sid) : getDefaultAgentId()
            const lim = Math.max(1, Math.min(10, args.limit ?? 5))
            const outcome = await getWorkerForAgent(agentId).searchFts({
              query: args.query,
              includeShared: readVolatile(config.sharePublicFacts, true),
              limit: lim,
            })
            return {
              hits: outcome.hits.map(h => ({
                itemId: h.itemId,
                text: h.textPreview,
                sinceDate: h.sinceDate,
                category: h.category,
                score: h.score,
              })),
            }
          },
        }),
      ),
    )

    child.effect(() =>
      child.tools.register(
        defineTool({
          name: 'memory_read_origin',
          description:
            'Inspect the full atomic item metadata and origin anchors (`src`) for a specific memory item ID (`m_...`).',
          parameters: {
            itemId: {
              type: 'string',
              required: true,
              description: 'Memory item ID such as m_8f3a2c.',
            },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                found: { type: 'boolean', required: true },
                itemId: { type: 'string', required: true },
                text: { type: 'string' },
                src: { type: 'array', items: { type: 'string' } },
                since: { type: 'string' },
                fileRelPath: { type: 'string' },
              },
            },
            render(_args, value) {
              return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
            },
          },
          isConcurrencySafe: () => true,
          async execute(args, exec) {
            const sid = exec.agent ? String(exec.agent.session.id) : ''
            const agentId = sid ? resolveAgentIdForSession(sid) : getDefaultAgentId()
            const paths = topology.forAgent(agentId)
            const candidateFiles = [
              topology.sharedFactsFile,
              ...Object.values(paths.itemFiles),
            ]

            for (const f of candidateFiles) {
              if (!existsSync(f)) continue
              const doc = parseAtomicDocument(cas.read(f).content)
              for (const node of doc.nodes) {
                if (node.kind === 'atomic' && node.item.id === args.itemId) {
                  return {
                    found: true,
                    itemId: node.item.id,
                    text: node.item.text,
                    src: [...node.item.src],
                    since: node.item.since,
                    fileRelPath: toPosixRelPath(topology.memoryRootDir, f),
                  }
                }
              }
            }

            return {
              found: false,
              itemId: args.itemId,
            }
          },
        }),
      ),
    )
  })

  // 8. Mount Authenticated SSE + Snapshot Routes on Host `webServer`
  ctx.inject(['webServer'], child => {
    child.effect(() => {
      const rejectUnauthorized = (req: IncomingMessage): number | undefined => {
        const conn = (ctx as unknown as { get(k: 'connection'): HostConnectionGate | undefined }).get('connection')
        if (!conn || typeof conn.requestRejection !== 'function') {
          return 503
        }
        return conn.requestRejection(req)
      }
      sseBridge = mountMemoryWebRoutes(child.webServer, buildSnapshot, rejectUnauthorized)
      return () => {
        sseBridge?.dispose()
        sseBridge = undefined
      }
    })
  })

  function buildSnapshot(): ApsisMemorySnapshot {
    const defaultAgentId = getDefaultAgentId()
    const paths = topology.forAgent(defaultAgentId)
    const handoffDoc = parseHandoffDocument(cas.read(paths.handoffFile).content)
    const proposals = parseGrowthProposalsMarkdown(cas.read(paths.growthProposalsFile).content).filter(
      p => p.status === 'pending',
    )
    const soloSummary = readVolatile(config.enableAwaySoloSummary, true)
      ? buildSoloAwayMicroSummary(cas.read(paths.itemFiles.experiences).content)
      : null

    const modesObj: Record<string, SessionMemoryMode> = {}
    for (const [k, v] of sessionModes.entries()) {
      modesObj[k] = v
    }

    const recallsObj: Record<string, readonly SessionRecallTurnRecord[]> = {}
    for (const [k, v] of recentRecallsBySession.entries()) {
      recallsObj[k] = v
    }

    return {
      defaultAgentId,
      memoryRootDir: topology.memoryRootDir,
      externalIndexDir: topology.externalIndexRootDir,
      sharePublicFacts: readVolatile(config.sharePublicFacts, true),
      journalRolloverHour: readVolatile(config.journalRolloverHour, 4),
      sessionModes: modesObj,
      recentRecallsBySession: recallsObj,
      dreaming: { state: 'idle' },
      pendingGrowthProposals: proposals,
      lastHandoffSyncedAt,
      handoffEntryCount: handoffDoc.entries.length,
      soloAwaySummary: soloSummary,
      conflictFiles,
      indexStats: latestStats,
    }
  }

  const memoryService: ApsisMemoryService = {
    topology,
    cas,
    get isDisposed(): boolean {
      return disposed
    },
    getDefaultAgentId,
    resolveAgentIdForSession,
    getSessionMode,
    setSessionMode,
    reconcileAgentIndex,
    async searchMemory(opts) {
      const worker = getWorkerForAgent(opts.agentId)
      return worker.searchFts({
        query: opts.query,
        includeShared: opts.includeShared ?? readVolatile(config.sharePublicFacts, true),
        limit: opts.limit ?? readVolatile(config.maxRecalledItems, 3),
        timeoutMs: opts.timeoutMs ?? readVolatile(config.recallTimeoutMs, 800),
        ...(opts.minCoverage === undefined ? {} : { minCoverage: opts.minCoverage }),
        ...(opts.simulateBlockMs === undefined ? {} : { simulateBlockMs: opts.simulateBlockMs }),
      })
    },
    addQuickNote,
    syncSessionHandoff,
    exportBundle: (destDir, agentId) => exportMemoryBundle(topology, agentId ?? getDefaultAgentId(), destDir),
    async importBundle(srcDir, agentId) {
      const targetId = agentId ?? getDefaultAgentId()
      const res = importIsomorphicBundle(topology, cas, srcDir, targetId)
      await reconcileAgentIndex(targetId, true)
      return res
    },
    async importExternalMarkdown(extDir, opts) {
      const targetId = opts?.agentId ?? getDefaultAgentId()
      const res = importExternalMarkdownDir({
        topology,
        cas,
        agentId: targetId,
        externalSourceDir: extDir,
        ...(opts?.batchId ? { batchId: opts.batchId } : {}),
        todayDate: computeJournalDate(Date.now(), readVolatile(config.journalRolloverHour, 4)),
      })
      await reconcileAgentIndex(targetId, false)
      return res
    },
    async rollbackImportBatch(batchId, agentId) {
      const targetId = agentId ?? getDefaultAgentId()
      const res = rollbackImportBatch(topology, cas, targetId, batchId)
      await reconcileAgentIndex(targetId, true)
      return res
    },
    getSnapshot: buildSnapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  ctx.provide('apsisMemory', memoryService)

  ctx.effect(() => async () => {
    disposed = true
    watcher.dispose()
    sseBridge?.dispose()
    sseBridge = undefined
    listeners.clear()
    const clients = [...workerClients.values()]
    workerClients.clear()
    await Promise.allSettled(clients.map(w => w.dispose()))
  })
}

export default {
  name,
  Config,
  apply,
}
