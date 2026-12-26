import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import {
  blobToFloat32,
  computeEmbeddingModelKey,
  DEFAULT_MEMORY_EMBEDDING_CONFIG,
  dotProductNormalized,
  float32ToBlob,
  normalizeEmbeddingConfig,
  WorkerEmbeddingEngine,
  type EmbeddingUsageMeta,
} from '../embedding/index.js'
import { classifyMemorySourceKind } from '../parser/atomic-items.js'
import {
  extractCjkBigrams,
  prepareFtsSearchQuery,
  tokenizeForFtsIndex,
  type QueryConceptUnit,
} from '../tokenizer.js'
import type {
  IndexedMemoryCategory,
  AtomicMemoryItem,
  MemoryEmbeddingConfig,
  MemoryEmbeddingRuntimeStatus,
  MemoryIndexStats,
  RecallMatchChannel,
  RecalledItemSummary,
} from '../types.js'

const SCHEMA_USER_VERSION = 5
const RRF_K = 60
const BM25_MAX_QUERY_UNITS = 16
const RECENCY_HALFLIFE_DAYS = 90.0
const RECENCY_ALPHA = 0.2
const PROOF_ALPHA = 0.1
const MMR_LAMBDA = 0.78
const NEAR_DUPLICATE_SIM_THRESHOLD = 0.88
const DEFAULT_MIN_VECTOR_SIMILARITY = 0.62
/**
 * Only plain lowercase ASCII `[a-z0-9]` and standard BMP CJK Unified Ideographs (`\u4e00-\u9fff`)
 * are guaranteed 1:1 exact tokens in SQLite `unicode61` `fts5vocab`. Anything else (punctuation,
 * underscores, diacritics, fullwidth chars, Kangxi radicals like `⼿`/`⽇`, CJK compat/extensions)
 * MUST still verify via exact phrase lookup (`P2-06`).
 */
const NEEDS_EXACT_FTS_VERIFY_RE = /[^a-z0-9\u4e00-\u9fff]/

export interface WorkerInitData {
  readonly sqliteFilePath: string
  readonly agentId: string
  readonly modelsCacheDir: string
  readonly initialEmbeddingConfig?: MemoryEmbeddingConfig
}

export interface IndexedFilePayload {
  readonly relPath: string
  readonly sha256: string
  readonly scope: 'shared' | 'agent'
  readonly category: IndexedMemoryCategory
  readonly items: readonly AtomicMemoryItem[]
}

export interface SyncEmbeddingsResponseData {
  readonly embeddedCount: number
  readonly totalActiveCount: number
  readonly modelKey: string
  readonly apiUsage?: EmbeddingUsageMeta
}

export interface HybridSearchDiagnostics {
  readonly ftsCandidates: number
  readonly vecCandidates: number
  readonly vectorReady: boolean
  readonly crossCheckDropped: number
  /** Total distinct (non-twin) qualifying candidates before `limit` / `maxTokens` packing. */
  readonly distinctCandidates?: number
  /** Qualifying candidates skipped because the exact same item text was already recalled in this session. */
  readonly excludedAlreadyInSessionCount?: number
  readonly topNearMissVec?: {
    readonly itemId: string
    readonly similarity: number
  }
}

export interface HybridSearchResponseData {
  readonly hits: readonly RecalledItemSummary[]
  readonly apiUsage?: EmbeddingUsageMeta
  readonly diagnostics?: HybridSearchDiagnostics
}

export interface SqliteSessionItemRow {
  readonly itemId: string
  readonly text: string
  readonly category: IndexedMemoryCategory
  readonly src: readonly string[]
  readonly sinceDate?: string
  readonly supersedes?: string
  readonly invalidAt?: string | null
  readonly updatedAt: number
  readonly origin?: string | null
}

export type IndexWorkerRequest =
  | {
      readonly id: number
      readonly type: 'sync_files'
      readonly files: readonly IndexedFilePayload[]
      readonly removeMissingRelPaths?: boolean
      readonly simulateWriteBlockMs?: number
    }
  | {
      readonly id: number
      readonly type: 'remove_file'
      readonly relPath: string
    }
  | {
      readonly id: number
      readonly type: 'configure_embedding'
      readonly config: MemoryEmbeddingConfig
    }
  | {
      readonly id: number
      readonly type: 'sync_embeddings'
      readonly batchSize?: number
      readonly allowDownloadWait?: boolean
    }
  | {
      readonly id: number
      readonly type: 'get_watermarks'
    }
  | {
      readonly id: number
      readonly type: 'get_stats'
    }
  | {
      readonly id: number
      readonly type: 'get_embedding_status'
    }
  | {
      readonly id: number
      readonly type: 'search_fts'
      readonly query: string
      readonly includeShared: boolean
      readonly scope?: 'all' | 'agent' | 'shared'
      readonly limit: number
      readonly minCoverage?: number
      readonly knownVocatives?: readonly string[]
      readonly excludeItemTexts?: Readonly<Record<string, string | null>>
      readonly simulateBlockMs?: number
    }
  | {
      readonly id: number
      readonly type: 'search_hybrid'
      readonly automaticRecall?: boolean
      readonly query: string
      readonly includeShared: boolean
      readonly scope?: 'all' | 'agent' | 'shared'
      readonly limit: number
      readonly maxTokens?: number
      readonly minFtsCoverage?: number
      readonly minVectorSimilarity?: number
      readonly knownVocatives?: readonly string[]
      readonly excludeItemTexts?: Readonly<Record<string, string | null>>
      readonly bypassGreetingShortCircuit?: boolean
      readonly allowDownloadWait?: boolean
      readonly disableVectorSearch?: boolean
      readonly nowMs?: number
      readonly simulateBlockMs?: number
    }
  | {
      readonly id: number
      readonly type: 'list_session_items'
      readonly sessionId: string
      readonly includeInvalidated: boolean
      readonly includeShared: boolean
    }
  | {
      readonly id: number
      readonly type: 'close'
    }
  | {
      readonly id: number
      readonly type: 'retire'
    }

export type IndexWorkerPushEvent =
  | {
      readonly event: 'embedding_status'
      readonly status: MemoryEmbeddingRuntimeStatus
    }
  | {
      readonly event: 'embedding_usage'
      readonly usage: EmbeddingUsageMeta
    }
  | {
      readonly event: 'native_busy'
      readonly busy: boolean
    }

export type IndexWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly data: unknown }
  | { readonly id: number; readonly ok: false; readonly error: string }
  | IndexWorkerPushEvent

function busyBlockMs(ms: number): void {
  const sab = new SharedArrayBuffer(4)
  const arr = new Int32Array(sab)
  Atomics.wait(arr, 0, 0, ms)
}

function estimateItemTokens(text: string): number {
  let cjkCount = 0
  let nonCjkChars = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= 0x2e80 && code <= 0x9fff) {
      cjkCount += 1
    } else {
      nonCjkChars += 1
    }
  }
  return Math.max(8, Math.ceil(cjkCount * 0.75 + nonCjkChars * 0.3 + 12))
}

function parseSinceDateMs(since: string, fallbackMs: number): number {
  const ts = Date.parse(since)
  return Number.isNaN(ts) ? fallbackMs : ts
}

function computeRecencyAndProofMultiplier(
  since: string,
  proof: number,
  nowMs: number,
): number {
  const itemMs = parseSinceDateMs(since, nowMs)
  const daysAgo = Math.max(0, (nowMs - itemMs) / 86_400_000)
  const recency = daysAgo <= 0 ? 1.0 : Math.pow(0.5, daysAgo / RECENCY_HALFLIFE_DAYS)
  const proofNorm = Math.min(1.0, Math.max(0.0, 0.5 + Math.log(Math.max(1, proof)) / 10.0))
  return (1.0 + RECENCY_ALPHA * (recency - 0.5)) * (1.0 + PROOF_ALPHA * (proofNorm - 0.5))
}

function tokenSetJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const t of a) {
    if (b.has(t)) inter += 1
  }
  const union = a.size + b.size - inter
  return union > 0 ? inter / union : 0
}

interface CandidateRow {
  readonly file_rel_path: string
  readonly id: string
  readonly text: string
  readonly segmented_text: string
  readonly since: string
  readonly src_raw: string
  readonly proof: number
  readonly category: IndexedMemoryCategory
}

interface FtsScoredCandidate {
  readonly row: CandidateRow
  readonly ftsScore: number
  readonly coverage: number
  readonly nonHighDfMatchedUnits: number
  readonly unmatchedMultiCharUnits: number
  readonly minMatchedDf: number
  readonly totalDocs: number
  readonly requiresVectorCorroboration?: 'passersby_subject'
}

interface VectorScoredCandidate {
  readonly row: CandidateRow
  readonly similarity: number
  readonly vec: Float32Array
}

function bootIndexWorker(init: WorkerInitData): void {
  mkdirSync(dirname(init.sqliteFilePath), { recursive: true })
  mkdirSync(init.modelsCacheDir, { recursive: true })
  const db = new DatabaseSync(init.sqliteFilePath)
  let dbClosed = false
  let retired = false
  let retireQueued = false
  let warmupTimer: ReturnType<typeof setTimeout> | null = null
  let pushStatusFn: (() => void) | undefined
  let onLocalReadyFn: (() => void) | undefined
  const postNativeBusy = (busy: boolean): void => {
    try {
      parentPort?.postMessage({
        event: 'native_busy',
        busy,
      } satisfies IndexWorkerPushEvent)
    } catch {
      // Ignore postMessage failure during shutdown
    }
  }
  const embedEngine = new WorkerEmbeddingEngine(
    init.modelsCacheDir,
    () => {
      pushStatusFn?.()
    },
    busy => {
      postNativeBusy(busy)
    },
    () => {
      onLocalReadyFn?.()
    },
  )
  let embeddingConfig = normalizeEmbeddingConfig(
    init.initialEmbeddingConfig ?? DEFAULT_MEMORY_EMBEDDING_CONFIG,
  )

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 3000;
  `)

  const verRow = db.prepare(`PRAGMA user_version`).get() as { user_version?: number } | undefined
  const currentVersion = Number(verRow?.user_version ?? 0)
  if (currentVersion === 4) {
    // M1: Non-destructive incremental migration v4 -> v5 preserving `memory_vectors` & `file_watermarks`!
    const cols = db.prepare(`PRAGMA table_info(memory_items)`).all() as { name?: string }[]
    if (!cols.some(c => c.name === 'origin')) {
      db.exec(`ALTER TABLE memory_items ADD COLUMN origin TEXT;`)
    }
    db.exec(`PRAGMA user_version = ${String(SCHEMA_USER_VERSION)};`)
  } else if (currentVersion !== SCHEMA_USER_VERSION) {
    db.exec(`
      DROP TABLE IF EXISTS memory_items_fts_vocab;
      DROP TABLE IF EXISTS memory_items_fts;
      DROP TABLE IF EXISTS memory_vectors;
      DROP TABLE IF EXISTS file_watermarks;
      DROP TABLE IF EXISTS memory_items;
    `)
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_items (
      file_rel_path TEXT NOT NULL,
      id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      category TEXT NOT NULL,
      text TEXT NOT NULL,
      segmented_text TEXT NOT NULL,
      src_raw TEXT NOT NULL,
      proof INTEGER NOT NULL DEFAULT 1,
      since TEXT NOT NULL,
      supersedes TEXT,
      invalid_at TEXT,
      origin TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (file_rel_path, id)
    );

    CREATE INDEX IF NOT EXISTS idx_memory_items_file ON memory_items(file_rel_path);
    CREATE INDEX IF NOT EXISTS idx_memory_items_active ON memory_items(scope, invalid_at);
    CREATE INDEX IF NOT EXISTS idx_memory_items_id ON memory_items(id);

    CREATE VIRTUAL TABLE IF NOT EXISTS memory_items_fts USING fts5(
      file_rel_path UNINDEXED,
      id UNINDEXED,
      segmented_text,
      tokenize='unicode61'
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS memory_items_fts_vocab USING fts5vocab(
      memory_items_fts,
      'row'
    );

    CREATE TABLE IF NOT EXISTS file_watermarks (
      rel_path TEXT PRIMARY KEY,
      sha256 TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memory_vectors (
      file_rel_path TEXT NOT NULL,
      item_id TEXT NOT NULL,
      text_sha TEXT NOT NULL,
      model_key TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vector_blob BLOB NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (file_rel_path, item_id)
    );

    CREATE INDEX IF NOT EXISTS idx_memory_vectors_model ON memory_vectors(model_key);

    PRAGMA user_version = ${String(SCHEMA_USER_VERSION)};
  `)

  const deleteItemsByFileStmt = db.prepare(`DELETE FROM memory_items WHERE file_rel_path = ?`)
  const deleteFtsByFileStmt = db.prepare(`DELETE FROM memory_items_fts WHERE file_rel_path = ?`)
  const deleteVecByFileStmt = db.prepare(`DELETE FROM memory_vectors WHERE file_rel_path = ?`)
  const pruneStaleModelVectorsStmt = db.prepare(`DELETE FROM memory_vectors WHERE model_key != ?`)
  const pruneOrphanVectorsStmt = db.prepare(`
    DELETE FROM memory_vectors
    WHERE NOT EXISTS (
      SELECT 1 FROM memory_items m
      WHERE m.file_rel_path = memory_vectors.file_rel_path
        AND m.id = memory_vectors.item_id
        AND m.invalid_at IS NULL
        AND m.text = memory_vectors.text_sha
    )
  `)

  const listExistingItemsByFileStmt = db.prepare(`
    SELECT id, text, src_raw, supersedes, invalid_at, origin, updated_at
    FROM memory_items
    WHERE file_rel_path = ?
  `)

  const upsertItemStmt = db.prepare(`
    INSERT INTO memory_items (
      file_rel_path, id, agent_id, scope, category, text, segmented_text,
      src_raw, proof, since, supersedes, invalid_at, origin, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_rel_path, id) DO UPDATE SET
      agent_id = excluded.agent_id,
      scope = excluded.scope,
      category = excluded.category,
      text = excluded.text,
      segmented_text = excluded.segmented_text,
      src_raw = excluded.src_raw,
      proof = excluded.proof,
      since = excluded.since,
      supersedes = excluded.supersedes,
      invalid_at = excluded.invalid_at,
      origin = excluded.origin,
      updated_at = excluded.updated_at
  `)

  const insertFtsStmt = db.prepare(
    `INSERT INTO memory_items_fts (file_rel_path, id, segmented_text) VALUES (?, ?, ?)`,
  )

  const upsertVectorStmt = db.prepare(`
    INSERT INTO memory_vectors (
      file_rel_path, item_id, text_sha, model_key, dim, vector_blob, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_rel_path, item_id) DO UPDATE SET
      text_sha = excluded.text_sha,
      model_key = excluded.model_key,
      dim = excluded.dim,
      vector_blob = excluded.vector_blob,
      updated_at = excluded.updated_at
  `)

  const upsertWatermarkStmt = db.prepare(`
    INSERT INTO file_watermarks (rel_path, sha256, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(rel_path) DO UPDATE SET sha256 = excluded.sha256, updated_at = excluded.updated_at
  `)
  const deleteWatermarkStmt = db.prepare(`DELETE FROM file_watermarks WHERE rel_path = ?`)
  const listWatermarksStmt = db.prepare(`SELECT rel_path, sha256, updated_at FROM file_watermarks`)
  const countActiveFtsDocsStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM memory_items WHERE invalid_at IS NULL`,
  )
  const lookupVocabTermStmt = db.prepare(
    `SELECT doc FROM memory_items_fts_vocab WHERE term = ?`,
  )
  const lookupExactPhraseDocsStmt = db.prepare(`
    SELECT m.segmented_text
    FROM memory_items_fts
    JOIN memory_items m
      ON m.file_rel_path = memory_items_fts.file_rel_path
     AND m.id = memory_items_fts.id
    WHERE memory_items_fts MATCH ?
      AND m.invalid_at IS NULL
  `)
  const countExactTokenDocsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM memory_items_fts
    JOIN memory_items m
      ON m.file_rel_path = memory_items_fts.file_rel_path
     AND m.id = memory_items_fts.id
    WHERE memory_items_fts MATCH ?
      AND m.invalid_at IS NULL
      AND instr(' ' || m.segmented_text || ' ', ?) > 0
  `)

  interface CachedVectorEntry {
    readonly scope: 'shared' | 'agent'
    readonly row: CandidateRow
    readonly vec: Float32Array
  }

  let cachedVectorModelKey = ''
  let vectorCacheDirty = true
  let cachedVectorEntries: CachedVectorEntry[] = []

  const markVectorCacheDirty = (): void => {
    vectorCacheDirty = true
  }

  const removeSingleFile = (relPath: string): void => {
    deleteFtsByFileStmt.run(relPath)
    deleteVecByFileStmt.run(relPath)
    deleteItemsByFileStmt.run(relPath)
    deleteWatermarkStmt.run(relPath)
    markVectorCacheDirty()
  }

  const syncFiles = (files: readonly IndexedFilePayload[], removeMissing = false): number => {
    const now = Date.now()
    db.exec('BEGIN IMMEDIATE')
    try {
      if (removeMissing) {
        const keepSet = new Set(files.map(f => f.relPath))
        const knownRows = listWatermarksStmt.all() as { rel_path: string }[]
        for (const row of knownRows) {
          if (!keepSet.has(row.rel_path)) {
            removeSingleFile(row.rel_path)
          }
        }
      }

      let indexedItemTotal = 0
      for (const file of files) {
        const previousRows = listExistingItemsByFileStmt.all(file.relPath) as {
          id: string
          text: string
          src_raw: string
          supersedes: string | null
          invalid_at: string | null
          origin: string | null
          updated_at: number
        }[]
        const prevById = new Map(previousRows.map(r => [r.id, r]))

        // Keep matching unchanged vectors on incremental file edits by only deleting items/fts first,
        // then pruning orphan/changed vectors after upserting items!
        deleteFtsByFileStmt.run(file.relPath)
        deleteItemsByFileStmt.run(file.relPath)
        const seenInFile = new Set<string>()

        for (const item of file.items) {
          if (seenInFile.has(item.id)) continue
          seenInFile.add(item.id)

          const segmented = tokenizeForFtsIndex(item.text)
          const srcRaw = item.src.join(',')
          const supersedesVal = item.supersedes ?? null
          const invalidAtVal = item.invalidAt ?? null
          const originVal = item.extraMeta?.origin ?? null
          const prev = prevById.get(item.id)
          const itemUpdatedAt =
            prev &&
            prev.text === item.text &&
            prev.src_raw === srcRaw &&
            prev.supersedes === supersedesVal &&
            prev.invalid_at === invalidAtVal &&
            prev.origin === originVal
              ? prev.updated_at
              : now

          upsertItemStmt.run(
            file.relPath,
            item.id,
            init.agentId,
            file.scope,
            file.category,
            item.text,
            segmented,
            srcRaw,
            item.proof ?? 1,
            item.since,
            supersedesVal,
            invalidAtVal,
            originVal,
            itemUpdatedAt,
          )
          if (!item.invalidAt && segmented.length > 0) {
            insertFtsStmt.run(file.relPath, item.id, segmented)
          }
          indexedItemTotal += 1
        }

        upsertWatermarkStmt.run(file.relPath, file.sha256, now)
      }

      pruneOrphanVectorsStmt.run()
      db.exec('COMMIT')
      markVectorCacheDirty()
      return indexedItemTotal
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }

  let nextUsageBatchSeq = 0
  const attachUsageBatchId = (
    usage: EmbeddingUsageMeta | undefined,
  ): EmbeddingUsageMeta | undefined => {
    if (!usage) return undefined
    if (usage.batchId) return usage
    nextUsageBatchSeq += 1
    return {
      ...usage,
      batchId: `emb_${init.agentId}_${String(Date.now())}_${String(nextUsageBatchSeq)}`,
    }
  }

  const pushUsageEvent = (usage: EmbeddingUsageMeta | undefined): void => {
    if (!usage) return
    parentPort?.postMessage({
      event: 'embedding_usage',
      usage,
    } satisfies IndexWorkerPushEvent)
  }

  const syncEmbeddings = async (
    batchSize = 24,
    allowDownloadWait = true,
    emitUsageEvent = false,
  ): Promise<SyncEmbeddingsResponseData> => {
    const modelKey = computeEmbeddingModelKey(embeddingConfig)
    const totalRow = countActiveFtsDocsStmt.get() as { cnt?: number } | undefined
    const totalActiveCount = Number(totalRow?.cnt ?? 0)

    if (!modelKey) {
      return { embeddedCount: 0, totalActiveCount, modelKey: '' }
    }

    // Purge stale vectors from any previously configured embedding model synchronously
    db.exec('BEGIN IMMEDIATE')
    try {
      const staleRes = pruneStaleModelVectorsStmt.run(modelKey)
      const orphanRes = pruneOrphanVectorsStmt.run()
      db.exec('COMMIT')
      if (Number(staleRes.changes ?? 0) > 0 || Number(orphanRes.changes ?? 0) > 0) {
        markVectorCacheDirty()
      }
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }

    const missingRows = db
      .prepare(
        `
        SELECT m.file_rel_path, m.id, m.text
        FROM memory_items m
        LEFT JOIN memory_vectors v
          ON v.file_rel_path = m.file_rel_path
         AND v.item_id = m.id
         AND v.model_key = ?
         AND v.text_sha = m.text
        WHERE m.invalid_at IS NULL
          AND v.item_id IS NULL
        ORDER BY m.updated_at DESC
        LIMIT ?
      `,
      )
      .all(modelKey, Math.max(1, Math.min(256, batchSize))) as {
      file_rel_path: string
      id: string
      text: string
    }[]

    if (missingRows.length === 0) {
      return { embeddedCount: 0, totalActiveCount, modelKey }
    }

    // Compute vectors asynchronously OUTSIDE any SQLite transaction!
    const embedRes = await embedEngine.embedBatch(
      missingRows.map(r => r.text),
      embeddingConfig,
      { allowDownloadWait },
    )
    if (!embedRes || embedRes.vectors.length !== missingRows.length) {
      return { embeddedCount: 0, totalActiveCount, modelKey }
    }

    const now = Date.now()
    db.exec('BEGIN IMMEDIATE')
    try {
      for (let i = 0; i < missingRows.length; i += 1) {
        const row = missingRows[i]!
        const vec = embedRes.vectors[i]!
        upsertVectorStmt.run(
          row.file_rel_path,
          row.id,
          row.text,
          embedRes.modelKey,
          embedRes.dim,
          float32ToBlob(vec),
          now,
        )
      }
      db.exec('COMMIT')
      markVectorCacheDirty()
      pushStatusFn?.()
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }

    const taggedUsage = attachUsageBatchId(embedRes.apiUsage)
    if (emitUsageEvent && taggedUsage) {
      pushUsageEvent(taggedUsage)
    }

    return {
      embeddedCount: missingRows.length,
      totalActiveCount,
      modelKey: embedRes.modelKey,
      ...(taggedUsage ? { apiUsage: taggedUsage } : {}),
    }
  }

  const getStats = (): MemoryIndexStats => {
    const activeRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM memory_items WHERE scope = 'agent' AND category != 'journal' AND invalid_at IS NULL`,
      )
      .get() as { cnt: number }
    const invalidRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM memory_items WHERE scope = 'agent' AND category != 'journal' AND invalid_at IS NOT NULL`,
      )
      .get() as { cnt: number }
    const sharedRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM memory_items WHERE scope = 'shared' AND invalid_at IS NULL`,
      )
      .get() as { cnt: number }
    const fileRow = db
      .prepare(`SELECT COUNT(*) AS cnt, MAX(updated_at) AS latest FROM file_watermarks`)
      .get() as { cnt: number; latest: number | null }
    const modelKey = computeEmbeddingModelKey(embeddingConfig)
    const vecRow = modelKey
      ? (db
          .prepare(`SELECT COUNT(*) AS cnt FROM memory_vectors WHERE model_key = ?`)
          .get(modelKey) as { cnt: number } | undefined)
      : undefined

    return {
      agentId: init.agentId,
      activeItemCount: Number(activeRow?.cnt ?? 0),
      invalidatedItemCount: Number(invalidRow?.cnt ?? 0),
      sharedFactCount: Number(sharedRow?.cnt ?? 0),
      indexedFileCount: Number(fileRow?.cnt ?? 0),
      vectorizedItemCount: Number(vecRow?.cnt ?? 0),
      embeddingModelKey: modelKey,
      lastIndexedAt: fileRow?.latest ?? null,
    }
  }

  /**
   * Split leading 2-char high-DF background entities (`[阿澈] + [显卡]`, `[小明] + [显卡]`) dynamically
   * via `fts5vocab` without truncating out-of-corpus query units from coverage denominators.
   */
  const splitHighDfCjkUnits = (
    rawUnits: readonly QueryConceptUnit[],
    isHighDfToken: (term: string) => boolean,
  ): QueryConceptUnit[] => {
    const splitUnits: QueryConceptUnit[] = []

    for (const unit of rawUnits) {
      if (unit.kind === 'cjk_run' && unit.rawChars && unit.rawChars.length >= 3) {
        const headBigram = `${unit.rawChars[0]!}${unit.rawChars[1]!}`
        if (isHighDfToken(headBigram)) {
          splitUnits.push({
            kind: 'cjk_run',
            tokens: [headBigram],
            rawChars: unit.rawChars.slice(0, 2),
          })
          const restChars = unit.rawChars.slice(2)
          if (restChars.length >= 2) {
            const restBgs = extractCjkBigrams(restChars)
            if (restBgs.length > 0) {
              splitUnits.push({
                kind: 'cjk_run',
                tokens: [...new Set(restBgs)],
                rawChars: restChars,
              })
            }
          } else if (restChars.length === 1) {
            splitUnits.push({
              kind: 'single_cjk',
              tokens: [restChars[0]!],
            })
          }
          continue
        }
      }
      splitUnits.push(unit)
    }

    return splitUnits
  }

  /**
   * Hindsight `bm25_term_selection.py` (`bm25_max_query_terms = 16`):
   * Select ONLY units that have at least one in-corpus token (`df > 0`), ranked by lowest positive DF
   * (highest IDF) ascending, so out-of-corpus (`df === 0`) words in long multi-topic messages NEVER
   * evict real matching keywords from the SQLite FTS5 `MATCH` expression!
   */
  const selectActiveMatchUnits = (
    splitUnits: readonly QueryConceptUnit[],
    getTokenDf: (term: string) => number,
  ): QueryConceptUnit[] => {
    const positiveIndexed: { u: QueryConceptUnit; idx: number; minPosDf: number }[] = []
    for (let idx = 0; idx < splitUnits.length; idx += 1) {
      const u = splitUnits[idx]!
      let minPosDf = Infinity
      for (const t of u.tokens) {
        const df = getTokenDf(t)
        if (df > 0 && df < minPosDf) {
          minPosDf = df
        }
      }
      if (minPosDf < Infinity) {
        positiveIndexed.push({ u, idx, minPosDf })
      }
    }
    if (positiveIndexed.length <= BM25_MAX_QUERY_UNITS) {
      return positiveIndexed.map(x => x.u)
    }
    positiveIndexed.sort((a, b) => a.minPosDf - b.minPosDf || a.idx - b.idx)
    const keptIndices = new Set(positiveIndexed.slice(0, BM25_MAX_QUERY_UNITS).map(x => x.idx))
    return splitUnits.filter((_, idx) => keptIndices.has(idx))
  }

  const isRowExcludedBySessionMap = (
    row: CandidateRow,
    excludeMap?: Readonly<Record<string, string | null>>,
  ): boolean => {
    if (!excludeMap || !Object.prototype.hasOwnProperty.call(excludeMap, row.id)) {
      return false
    }
    const shownText = excludeMap[row.id]
    // Only exclude when the exact text version is already visible in this session;
    // in-place edits (`shownText !== row.text`) MUST resurface the updated memory!
    // Journal IDs already identify the exact content, even if only a short excerpt was shown.
    return row.category === 'journal' || shownText === null || shownText === row.text
  }

  // A long series of similar diary notes must not crowd facts out before MMR.
  const capCandidates = <T extends { row: CandidateRow }>(rows: T[], cap: number): T[] => {
    if (rows.length <= cap) return rows
    let facts = 0
    let journals = 0
    return rows.filter(c => c.row.category === 'journal' ? ++journals <= cap : ++facts <= cap)
  }

  const runGatedFtsArm = (
    rawQuery: string,
    includeShared: boolean,
    candidateCap: number,
    minCoverage = 0.34,
    knownVocatives?: readonly string[],
    bypassGreetingShortCircuit = false,
    excludeItemTexts?: Readonly<Record<string, string | null>>,
    excludedDocKeys?: Set<string>,
    collectVectorCorroboration = false,
    deferSessionExclusion = false,
    scopeFilter?: 'all' | 'agent' | 'shared',
  ): FtsScoredCandidate[] => {
    const prepared = prepareFtsSearchQuery(rawQuery, knownVocatives, {
      bypassGreetingShortCircuit,
    })
    if (!prepared.ftsMatchExpr || prepared.conceptUnits.length === 0) {
      return []
    }

    const totalFtsDocs = Number(
      (countActiveFtsDocsStmt.get() as { cnt?: number } | undefined)?.cnt ?? 0,
    )
    if (totalFtsDocs === 0) return []

    const tokenDfCache = new Map<string, number>()
    const lookupExactVocabDf = (vocabTerm: string): number => {
      const row = lookupVocabTermStmt.get(vocabTerm) as { doc?: number } | undefined
      return Number(row?.doc ?? 0)
    }
    const getTokenDf = (term: string): number => {
      const hit = tokenDfCache.get(term)
      if (hit !== undefined) return hit
      let df = lookupExactVocabDf(term)
      if (df === 0 && NEEDS_EXACT_FTS_VERIFY_RE.test(term)) {
        // FTS5 `unicode61` folds diacritics and splits compound/fullwidth tokens (e.g. `DSH_HOME`,
        // `Node.js`, `v4.1`, `Việt_Nam`, `ＡＰＳＩＳ_HOME`, `v４.１`) via SQLite's own C tokenizer rules
        // rather than JS NFKD. Only tokens matching `NEEDS_EXACT_FTS_VERIFY_RE` can miss `fts5vocab`
        // while still matching a document verbatim; plain `[a-z0-9\p{Script=Han}]` OOV terms return 0 in O(1).
        try {
          const phraseRows = lookupExactPhraseDocsStmt.all(
            `"${term.replace(/"/g, '""')}"`,
          ) as { segmented_text: string }[]
          let exactDocs = 0
          for (const pr of phraseRows) {
            if (pr.segmented_text.split(' ').includes(term)) {
              exactDocs += 1
            }
          }
          df = exactDocs
        } catch {
          df = 0
        }
      } else if (
        df >= 3 &&
        totalFtsDocs >= 4 &&
        df / totalFtsDocs >= 0.3 &&
        !/^[\u4e00-\u9fff]+$/.test(term)
      ) {
        // Document-side FTS5 `unicode61` folding/splitting (e.g. 260 `Node.js` docs inflating
        // `fts5vocab` DF of standalone `node`, or `café` inflating `cafe`) can falsely push a rare
        // non-Han token above the 30% high-DF cutoff. Pure `[\u4e00-\u9fff]+` tokens cannot be split
        // or diacritic-folded by `unicode61`, so skip the SQL recount for them (avoiding scanning
        // 1000+ rows on high-DF Chinese terms like "项目").
        try {
          const row = countExactTokenDocsStmt.get(
            `"${term.replace(/"/g, '""')}"`,
            ` ${term} `,
          ) as { cnt?: number } | undefined
          df = Number(row?.cnt ?? 0)
        } catch {
          // Keep `fts5vocab` DF if phrase syntax fails
        }
      }
      tokenDfCache.set(term, df)
      return df
    }
    const isHighDfToken = (term: string): boolean => {
      const df = getTokenDf(term)
      return df >= 3 && totalFtsDocs >= 4 && df / totalFtsDocs >= 0.3
    }

    const rawSplitUnits = splitHighDfCjkUnits(prepared.conceptUnits, isHighDfToken)
    const conceptUnits: QueryConceptUnit[] = []
    const seenSplitSigs = new Set<string>()
    for (const unit of rawSplitUnits) {
      const sig = `${unit.kind}:${[...unit.tokens].sort().join('\u0000')}`
      if (seenSplitSigs.has(sig)) continue
      seenSplitSigs.add(sig)
      conceptUnits.push(unit)
    }
    if (conceptUnits.length === 0) return []

    const matchUnits = selectActiveMatchUnits(conceptUnits, getTokenDf)
    if (matchUnits.length === 0) return []

    const activeTerms = new Set<string>()
    for (const u of matchUnits) {
      for (const t of u.tokens) {
        if (getTokenDf(t) > 0 && (bypassGreetingShortCircuit || !isHighDfToken(t))) {
          activeTerms.add(t)
        }
      }
    }
    const activeTermsList = [...activeTerms]
    const matchExpr = activeTermsList.map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ')
    if (!matchExpr) return []

    // Always filter exact segmented tokens inside SQLite BEFORE `LIMIT` (`<= 100` terms) so document-side
    // `unicode61` folding/splitting (e.g. 260 short `Node.js` or `café` docs crowding out a sole `node`/`cafe`
    // hit) never starves true matches across pagination (`P2-05`). The OOV fast-path above already removes the
    // hot-path cost for absent query words, keeping 2000-item p99 well under 30ms.
    const exactTokenSqlClause =
      activeTermsList.length > 0 && activeTermsList.length <= 100
        ? `AND (${activeTermsList.map(() => `instr(' ' || m.segmented_text || ' ', ?) > 0`).join(' OR ')})`
        : ''
    const exactTokenParams =
      activeTermsList.length > 0 && activeTermsList.length <= 100
        ? activeTermsList.map(t => ` ${t} `)
        : []

    const scopeSqlClause =
      scopeFilter === 'shared'
        ? `AND m.scope = 'shared'`
        : scopeFilter === 'agent' || !includeShared
          ? `AND m.scope = 'agent'`
          : ''

    const sql = `
        SELECT
          m.file_rel_path,
          m.id,
          m.text,
          m.segmented_text,
          m.since,
          m.src_raw,
          m.proof,
          m.category,
          bm25(memory_items_fts) AS raw_bm25
        FROM memory_items_fts
        JOIN memory_items m
          ON m.file_rel_path = memory_items_fts.file_rel_path
         AND m.id = memory_items_fts.id
        WHERE memory_items_fts MATCH ?
          AND m.invalid_at IS NULL
          ${scopeSqlClause}
          ${exactTokenSqlClause}
        ORDER BY raw_bm25 ASC
        LIMIT ? OFFSET ?
      `

    const excludedCount = excludeItemTexts ? Object.keys(excludeItemTexts).length : 0
    const pageLimit = Math.max(candidateCap * 2, 64) + excludedCount * 2
    const maxPages = 16
    const preparedQueryStmt = db.prepare(sql)

    const isGenuineMultiCharUnit = (u: QueryConceptUnit): boolean =>
      u.kind !== 'single_cjk' && u.tokens.some(t => t.length >= 2)
    const multiCharContentUnits = conceptUnits.filter(
      u => isGenuineMultiCharUnit(u) && !u.tokens.every(isHighDfToken),
    ).length
    const out: FtsScoredCandidate[] = []
    const corroborationOut: FtsScoredCandidate[] = []
    const seen = new Set<string>()
    const ftsLoopStartMs = performance.now()

    for (let page = 0; page < maxPages; page += 1) {
      if (page > 0 && performance.now() - ftsLoopStartMs > 120) break
      const offset = page * pageLimit
      const rows = preparedQueryStmt.all(
        matchExpr,
        ...exactTokenParams,
        pageLimit,
        offset,
      ) as unknown as (CandidateRow & {
        raw_bm25: number
      })[]
      if (rows.length === 0) break

      for (const row of rows) {
        const key = `${row.id}::${row.text}`
        if (seen.has(key)) continue

        const docTokenSet = new Set(row.segmented_text.split(' '))
        let totalQueryWeight = 0
        let matchedWeight = 0
        let matchedUnitsCount = 0
        let nonHighDfMatchedUnits = 0
        let matchedMultiCharUnits = 0
        let matchedHighDfMultiCharUnits = 0
        let hasNonHighDfTokenHit = false
        let lastMatchedKind = ''
        let minMatchedDf = Infinity
        const matchedRareMultiCharTokens: string[] = []

        for (const unit of conceptUnits) {
          const unitAllHighDf = unit.tokens.every(isHighDfToken)
          const unitWeight = unitAllHighDf ? 0.25 : unit.kind === 'single_cjk' ? 0.85 : 1.0
          totalQueryWeight += unitWeight

          const hitTokens = unit.tokens.filter(tok => docTokenSet.has(tok))
          if (hitTokens.length === 0) continue

          let unitFraction = 1.0
          if (unit.kind === 'cjk_run') {
            unitFraction = hitTokens.length / unit.tokens.length
            if (unitFraction < 0.5) continue
          }

          matchedUnitsCount += 1
          lastMatchedKind = unit.kind
          matchedWeight += unitWeight * unitFraction

          const genuineMultiChar = isGenuineMultiCharUnit(unit)
          const nonHighDfHits = hitTokens.filter(tok => !isHighDfToken(tok))
          if (nonHighDfHits.length > 0) {
            hasNonHighDfTokenHit = true
            nonHighDfMatchedUnits += 1
            if (genuineMultiChar) {
              matchedMultiCharUnits += 1
            }
            for (const tok of nonHighDfHits) {
              const tokDf = getTokenDf(tok)
              if (tokDf > 0 && tokDf < minMatchedDf) {
                minMatchedDf = tokDf
              }
              if (genuineMultiChar && tokDf > 0 && tokDf <= 2 && tok.length >= 2) {
                matchedRareMultiCharTokens.push(tok)
              }
            }
          } else if (genuineMultiChar) {
            matchedHighDfMultiCharUnits += 1
          }
        }

        if (matchedUnitsCount === 0 || (!bypassGreetingShortCircuit && !hasNonHighDfTokenHit)) continue
        if (!bypassGreetingShortCircuit && matchedUnitsCount === 1 && lastMatchedKind === 'single_cjk') continue

        const coverage = totalQueryWeight > 0 ? matchedWeight / totalQueryWeight : 0
        // Only genuine multi-char content units (length >= 2, never isolated `single_cjk` or single-digit
        // tokens like `1`/`2`/`3`) satisfy the multi-unit pass, with disjoint branches (`P2-11`):
        // - `>= 3` distinct non-high-DF multi-char units pass even in very long multi-topic messages;
        // - `>= 2` non-high-DF multi-char units + `>= 1` high-DF entity (e.g. "Apsis" + "项目" + "node");
        // - `2` non-high-DF multi-char units require `coverage >= 0.25`;
        // - `1` non-high-DF multi-char unit + `>= 1` high-DF entity (e.g. "阿澈" + "代码") requires `coverage >= 0.24`.
        const multiUnitPass =
          matchedMultiCharUnits >= 3 ||
          (matchedMultiCharUnits >= 2 && matchedHighDfMultiCharUnits >= 1) ||
          (matchedMultiCharUnits >= 2 && coverage >= 0.25) ||
          (matchedMultiCharUnits === 1 && matchedHighDfMultiCharUnits >= 1 && coverage >= 0.24)
        const resolvedMinDf = Number.isFinite(minMatchedDf) ? minMatchedDf : totalFtsDocs
        let requiresVectorCorroboration: 'passersby_subject' | undefined
        if (coverage < minCoverage && !multiUnitPass) {
          if (!collectVectorCorroboration || matchedMultiCharUnits < 1) {
            continue
          }
          // Named person/pet `passersby` cards (`P2-08`): only match a unique/rare subject name (`df <= 2`)
          // positioned right at offset 0 of the card (e.g. "阿澈是...", "年糕是...", "林青..."), never
          // mid-sentence place/org nouns (e.g. "小林在深圳..." must NOT match "深圳天气").
          const trimmedLowerText = row.text.trim().toLowerCase()
          const isPassersbySubject =
            row.category === 'passersby' &&
            matchedRareMultiCharTokens.some(tok => trimmedLowerText.startsWith(tok))
          if (isPassersbySubject) {
            requiresVectorCorroboration = 'passersby_subject'
          } else {
            continue
          }
        }

        const bm25Magnitude = Math.abs(Number(row.raw_bm25) || 0)
        const bm25Norm = bm25Magnitude / (bm25Magnitude + 2.0)
        const ftsScore = coverage * 0.72 + bm25Norm * 0.28

        seen.add(key)
        if (
          !deferSessionExclusion &&
          !requiresVectorCorroboration &&
          isRowExcludedBySessionMap(row, excludeItemTexts)
        ) {
          excludedDocKeys?.add(`${row.file_rel_path}::${row.id}`)
          continue
        }
        const cand: FtsScoredCandidate = {
          row,
          ftsScore,
          coverage,
          nonHighDfMatchedUnits,
          unmatchedMultiCharUnits: Math.max(0, multiCharContentUnits - matchedMultiCharUnits),
          minMatchedDf: resolvedMinDf,
          totalDocs: totalFtsDocs,
          ...(requiresVectorCorroboration ? { requiresVectorCorroboration } : {}),
        }
        if (requiresVectorCorroboration) {
          corroborationOut.push(cand)
        } else {
          out.push(cand)
        }
      }

      if (rows.length < pageLimit || out.filter(c => c.row.category !== 'journal').length >= candidateCap) {
        break
      }
    }

    out.sort((a, b) => b.ftsScore - a.ftsScore)
    corroborationOut.sort((a, b) => b.ftsScore - a.ftsScore)
    const primarySlice = capCandidates(out, candidateCap)
    if (!collectVectorCorroboration || corroborationOut.length === 0) {
      return primarySlice
    }
    return [...primarySlice, ...corroborationOut.slice(0, candidateCap)]
  }

  const getEmbeddingStatus = (): MemoryEmbeddingRuntimeStatus => {
    const engineSt = embedEngine.getRuntimeStatus(embeddingConfig)
    const totalActive = Number(
      (countActiveFtsDocsStmt.get() as { cnt?: number } | undefined)?.cnt ?? 0,
    )
    const vecBreakdown = engineSt.modelKey
      ? (db
          .prepare(
            `
            SELECT
              COUNT(*) AS total_cnt,
              COALESCE(SUM(CASE WHEN m.scope = 'shared' THEN 1 ELSE 0 END), 0) AS shared_cnt,
              COALESCE(SUM(CASE WHEN m.scope != 'shared' THEN 1 ELSE 0 END), 0) AS private_cnt
            FROM memory_vectors v
            JOIN memory_items m
              ON m.file_rel_path = v.file_rel_path
             AND m.id = v.item_id
            WHERE v.model_key = ?
              AND m.invalid_at IS NULL
          `,
          )
          .get(engineSt.modelKey) as
          | { total_cnt?: number; shared_cnt?: number; private_cnt?: number }
          | undefined)
      : undefined
    const vecCount = Number(vecBreakdown?.total_cnt ?? 0)
    const sharedVecCount = Number(vecBreakdown?.shared_cnt ?? 0)
    const privateVecCount = Number(vecBreakdown?.private_cnt ?? 0)
    const coverageRatio =
      totalActive > 0 ? Number(Math.min(1, vecCount / totalActive).toFixed(4)) : 1

    return {
      mode: engineSt.mode,
      modelKey: engineSt.modelKey,
      state: engineSt.state,
      ...(engineSt.downloadedBytes > 0 ? { downloadedBytes: engineSt.downloadedBytes } : {}),
      ...(engineSt.totalBytes > 0 ? { totalBytes: engineSt.totalBytes } : {}),
      ...(engineSt.errorMessage ? { errorMessage: engineSt.errorMessage } : {}),
      ...(engineSt.retryAfterMs !== undefined ? { retryAfterMs: engineSt.retryAfterMs } : {}),
      vectorizedCount: vecCount,
      sharedVectorizedCount: sharedVecCount,
      privateVectorizedCount: privateVecCount,
      activeCount: totalActive,
      coverageRatio,
    }
  }

  pushStatusFn = () => {
    if (dbClosed) return
    try {
      parentPort?.postMessage({
        event: 'embedding_status',
        status: getEmbeddingStatus(),
      } satisfies IndexWorkerPushEvent)
    } catch {
      // Ignore postMessage failure during shutdown
    }
  }

  const ensureInMemoryVectorCache = (modelKey: string): readonly CachedVectorEntry[] => {
    if (!vectorCacheDirty && cachedVectorModelKey === modelKey) {
      return cachedVectorEntries
    }
    const rows = db
      .prepare(
        `
        SELECT
          m.scope,
          m.file_rel_path,
          m.id,
          m.text,
          m.segmented_text,
          m.since,
          m.src_raw,
          m.proof,
          m.category,
          v.vector_blob
        FROM memory_vectors v
        JOIN memory_items m
          ON m.file_rel_path = v.file_rel_path
         AND m.id = v.item_id
        WHERE v.model_key = ?
          AND m.invalid_at IS NULL
      `,
      )
      .all(modelKey) as unknown as (CandidateRow & {
      scope: 'shared' | 'agent'
      vector_blob: Uint8Array
    })[]

    cachedVectorEntries = rows.map(r => {
      // Copy into aligned standalone Float32Array once so subsequent queries pay zero decode cost (`CR-P2-12`)
      const decoded = blobToFloat32(r.vector_blob)
      const owned = new Float32Array(decoded.length)
      owned.set(decoded)
      return {
        scope: r.scope,
        row: {
          file_rel_path: r.file_rel_path,
          id: r.id,
          text: r.text,
          segmented_text: r.segmented_text,
          since: r.since,
          src_raw: r.src_raw,
          proof: r.proof,
          category: r.category,
        },
        vec: owned,
      }
    })
    cachedVectorModelKey = modelKey
    vectorCacheDirty = false
    return cachedVectorEntries
  }

  const runGatedVectorArm = async (
    rawQuery: string,
    includeShared: boolean,
    candidateCap: number,
    minSimilarity = DEFAULT_MIN_VECTOR_SIMILARITY,
    allowDownloadWait = false,
    excludeItemTexts?: Readonly<Record<string, string | null>>,
    excludedDocKeys?: Set<string>,
    scopeFilter?: 'all' | 'agent' | 'shared',
  ): Promise<{
    candidates: VectorScoredCandidate[]
    docVectorsByKey: ReadonlyMap<string, Float32Array>
    queryVec: Float32Array | null
    topBelowThreshold?: { readonly itemId: string; readonly similarity: number }
    apiUsage?: EmbeddingUsageMeta
  }> => {
    const emptyMap = new Map<string, Float32Array>()
    const modelKey = computeEmbeddingModelKey(embeddingConfig)
    if (!modelKey) return { candidates: [], docVectorsByKey: emptyMap, queryVec: null }

    const filterScope = (all: readonly CachedVectorEntry[]): readonly CachedVectorEntry[] =>
      scopeFilter === 'shared'
        ? all.filter(e => e.scope === 'shared')
        : scopeFilter === 'agent' || !includeShared
          ? all.filter(e => e.scope === 'agent')
          : all

    let allCached = ensureInMemoryVectorCache(modelKey)
    const totalActive = Number(
      (countActiveFtsDocsStmt.get() as { cnt?: number } | undefined)?.cnt ?? 0,
    )

    if (allCached.length < totalActive) {
      if (allowDownloadWait) {
        // Emit backfill `apiUsage` with a unique batch ID so search-triggered remote embedding
        // backfill is accounted in the usage ledger without losing usage (`M07`).
        await syncEmbeddings(64, true, true).catch(() => undefined)
        allCached = ensureInMemoryVectorCache(modelKey)
      } else {
        // Non-blocking retry/backfill serialized on rpcQueue so SQLite transactions never overlap
        scheduleQueuedEmbeddingBackfill()
      }
    }

    const vecRows = filterScope(allCached)
    if (vecRows.length === 0) {
      return { candidates: [], docVectorsByKey: emptyMap, queryVec: null }
    }

    const embedRes = await embedEngine.embedBatch([rawQuery], embeddingConfig, {
      allowDownloadWait,
      timeoutMs: 650,
    })
    const queryVec = embedRes?.vectors[0]
    if (!queryVec) {
      return { candidates: [], docVectorsByKey: emptyMap, queryVec: null }
    }

    const hits: VectorScoredCandidate[] = []
    const docVectorsByKey = new Map<string, Float32Array>()
    const seen = new Set<string>()
    let topBelowSim = -1
    let topBelowId = ''

    for (const entry of vecRows) {
      const { row, vec: docVec } = entry
      docVectorsByKey.set(`${row.file_rel_path}::${row.id}`, docVec)

      const key = `${row.id}::${row.text}`
      if (seen.has(key)) continue
      const sim = dotProductNormalized(queryVec, docVec)
      if (sim < minSimilarity) {
        if (sim > topBelowSim) {
          topBelowSim = sim
          topBelowId = row.id
        }
        continue
      }
      seen.add(key)
      if (isRowExcludedBySessionMap(row, excludeItemTexts)) {
        excludedDocKeys?.add(`${row.file_rel_path}::${row.id}`)
        continue
      }
      hits.push({ row, similarity: sim, vec: docVec })
    }

    hits.sort((a, b) => b.similarity - a.similarity)
    return {
      candidates: capCandidates(hits, candidateCap),
      docVectorsByKey,
      queryVec,
      ...(topBelowId
        ? { topBelowThreshold: { itemId: topBelowId, similarity: Number(topBelowSim.toFixed(4)) } }
        : {}),
      ...(embedRes.apiUsage ? { apiUsage: embedRes.apiUsage } : {}),
    }
  }

  const searchHybrid = async (opts: {
    readonly automaticRecall: boolean
    readonly query: string
    readonly includeShared: boolean
    readonly scope?: 'all' | 'agent' | 'shared'
    readonly limit: number
    readonly maxTokens: number
    readonly minFtsCoverage: number
    readonly minVectorSimilarity: number
    readonly knownVocatives?: readonly string[]
    readonly excludeItemTexts?: Readonly<Record<string, string | null>>
    readonly bypassGreetingShortCircuit?: boolean
    readonly allowDownloadWait: boolean
    readonly disableVectorSearch?: boolean
    readonly nowMs: number
  }): Promise<HybridSearchResponseData> => {
    const effectiveLimit = Math.max(1, Math.floor(opts.limit))
    const candidateCap = Math.min(Math.max(80, effectiveLimit * 2), Math.max(effectiveLimit * 4, 24))
    const excludedCount = opts.excludeItemTexts ? Object.keys(opts.excludeItemTexts).length : 0
    // Over-fetch before vector cross-check & session exclusion (`P2-09`, `P2-10`) so disqualified or
    // already-shown candidates never starve valid matches ranked just behind `candidateCap`.
    const ftsPrefetchCap = opts.disableVectorSearch
      ? candidateCap
      : Math.max(candidateCap * 4, 128) + excludedCount
    const excludedDocKeys = new Set<string>()
    const rawFtsCandidates = runGatedFtsArm(
      opts.query,
      opts.includeShared,
      ftsPrefetchCap,
      opts.minFtsCoverage,
      opts.knownVocatives,
      Boolean(opts.bypassGreetingShortCircuit),
      opts.excludeItemTexts,
      excludedDocKeys,
      !opts.disableVectorSearch,
      !opts.disableVectorSearch,
      opts.scope,
    )
    const vecOutcome = opts.disableVectorSearch
      ? {
          candidates: [] as VectorScoredCandidate[],
          docVectorsByKey: new Map<string, Float32Array>() as ReadonlyMap<string, Float32Array>,
          queryVec: null as Float32Array | null,
        }
      : await runGatedVectorArm(
          opts.query,
          opts.includeShared,
          candidateCap,
          opts.minVectorSimilarity,
          opts.allowDownloadWait,
          opts.excludeItemTexts,
          excludedDocKeys,
          opts.scope,
        )
    const vecCandidates = vecOutcome.candidates

    // Cross-verify weak partial FTS hits against semantic similarity FIRST, then apply session exclusion
    // and final `candidateCap` truncation (`P2-09`, `P2-10`):
    // - Named `passersby_subject` cards in long messages require `>= 0.28` and embeddings ready;
    // - Standard single non-high-DF unit hit with other unmatched multi-char query units:
    //   - Rare entity/proper-noun hits (`df <= 3` or `df/N <= 1%`) keep the `0.33` sanity floor;
    //   - Common mid-frequency single-word collisions at low coverage (`< 0.50`) require `>= 0.45`;
    // - Low-coverage (`< 0.40`) multi-word collisions on long unrelated queries require `>= 0.35`.
    const qualifiedFtsCandidates: FtsScoredCandidate[] = []
    let crossCheckDropped = 0
    for (const c of rawFtsCandidates) {
      if (c.requiresVectorCorroboration === 'passersby_subject') {
        if (vecOutcome.queryVec === null) continue
        const docVec = vecOutcome.docVectorsByKey.get(`${c.row.file_rel_path}::${c.row.id}`)
        if (!docVec) continue
        if (dotProductNormalized(vecOutcome.queryVec, docVec) < 0.28) continue
        if (isRowExcludedBySessionMap(c.row, opts.excludeItemTexts)) {
          excludedDocKeys.add(`${c.row.file_rel_path}::${c.row.id}`)
          continue
        }
        qualifiedFtsCandidates.push(c)
        continue
      }

      if (vecOutcome.queryVec !== null) {
        const docVec = vecOutcome.docVectorsByKey.get(`${c.row.file_rel_path}::${c.row.id}`)
        if (docVec) {
          const sim = dotProductNormalized(vecOutcome.queryVec, docVec)
          if (c.nonHighDfMatchedUnits === 1 && c.unmatchedMultiCharUnits >= 1) {
            const isRareAnchor =
              c.minMatchedDf <= 3 || c.minMatchedDf / Math.max(1, c.totalDocs) <= 0.01
            const floor = !isRareAnchor && c.coverage < 0.5 ? 0.45 : 0.33
            if (sim < floor) {
              crossCheckDropped += 1
              continue
            }
          } else if (
            c.nonHighDfMatchedUnits >= 2 &&
            c.coverage < 0.4 &&
            c.unmatchedMultiCharUnits >= 2
          ) {
            if (sim < 0.35) {
              crossCheckDropped += 1
              continue
            }
          }
        }
      }

      if (!opts.disableVectorSearch && isRowExcludedBySessionMap(c.row, opts.excludeItemTexts)) {
        excludedDocKeys.add(`${c.row.file_rel_path}::${c.row.id}`)
        continue
      }
      qualifiedFtsCandidates.push(c)
    }
    const ftsCandidates = capCandidates(qualifiedFtsCandidates, candidateCap)

    const excludedAlreadyInSessionCount = excludedDocKeys.size
    const diagnostics: HybridSearchDiagnostics = {
      ftsCandidates: ftsCandidates.length,
      vecCandidates: vecCandidates.length,
      vectorReady: vecOutcome.queryVec !== null,
      crossCheckDropped,
      ...(excludedAlreadyInSessionCount > 0 ? { excludedAlreadyInSessionCount } : {}),
      ...(vecOutcome.topBelowThreshold ? { topNearMissVec: vecOutcome.topBelowThreshold } : {}),
    }

    // Pre-RRF Zero-Recall Hard Gate (`Spec §0 & §4.1`): if neither channel cleared its hard floor -> 0 recall!
    if (ftsCandidates.length === 0 && vecCandidates.length === 0) {
      return {
        hits: [],
        diagnostics: {
          ...diagnostics,
          distinctCandidates: 0,
        },
        ...(vecOutcome.apiUsage ? { apiUsage: vecOutcome.apiUsage } : {}),
      }
    }

    interface MergedEntry {
      readonly row: CandidateRow
      ftsRank?: number
      ftsScore?: number
      vecRank?: number
      vecSim?: number
      vec?: Float32Array
      tokenSet?: ReadonlySet<string>
      finalScore: number
    }

    const mergedMap = new Map<string, MergedEntry>()

    ftsCandidates.forEach((c, idx) => {
      const docKey = `${c.row.file_rel_path}::${c.row.id}`
      const knownVec = vecOutcome.docVectorsByKey.get(docKey)
      mergedMap.set(docKey, {
        row: c.row,
        ftsRank: idx + 1,
        ftsScore: c.ftsScore,
        ...(knownVec ? { vec: knownVec } : {}),
        finalScore: 0,
      })
    })

    vecCandidates.forEach((c, idx) => {
      const docKey = `${c.row.file_rel_path}::${c.row.id}`
      const existing = mergedMap.get(docKey)
      if (existing) {
        existing.vecRank = idx + 1
        existing.vecSim = c.similarity
        existing.vec = c.vec
      } else {
        mergedMap.set(docKey, {
          row: c.row,
          vecRank: idx + 1,
          vecSim: c.similarity,
          vec: c.vec,
          finalScore: 0,
        })
      }
    })

    // Hindsight RRF (`k = 60`, 1-based rank) + calibrated arm signal + bounded multiplicative recency & proof modulation
    const maxTwoArmRrf = 2.0 / (RRF_K + 1)
    const vecSpan = Math.max(0.05, 1.0 - opts.minVectorSimilarity)

    for (const entry of mergedMap.values()) {
      const rrf =
        (entry.ftsRank !== undefined ? 1.0 / (RRF_K + entry.ftsRank) : 0) +
        (entry.vecRank !== undefined ? 1.0 / (RRF_K + entry.vecRank) : 0)
      const rrfNorm = rrf / maxTwoArmRrf

      const vecCalibrated =
        entry.vecSim !== undefined
          ? Math.min(1.0, 0.45 + ((entry.vecSim - opts.minVectorSimilarity) / vecSpan) * 0.55)
          : 0
      const bestArmScore = Math.max(entry.ftsScore ?? 0, vecCalibrated)
      const baseRelevance = 0.45 * rrfNorm + 0.55 * bestArmScore

      const mult = computeRecencyAndProofMultiplier(entry.row.since, entry.row.proof, opts.nowMs)
      entry.finalScore = baseRelevance * mult
      entry.tokenSet = new Set(entry.row.segmented_text.split(' ').filter(Boolean))
    }

    const pool = [...mergedMap.values()].sort((a, b) => b.finalScore - a.finalScore)

    if (pool.length === 0) {
      return {
        hits: [],
        diagnostics: {
          ...diagnostics,
          distinctCandidates: 0,
        },
        ...(vecOutcome.apiUsage ? { apiUsage: vecOutcome.apiUsage } : {}),
      }
    }

    // MMR Diversity + Near-Duplicate Twin Suppression (`>= 0.88`) + Hindsight Skip-Not-Break Token Packing (`<= 600` tokens)
    const selected: MergedEntry[] = []
    const journals = opts.automaticRecall ? pool.filter(c => c.row.category === 'journal') : []
    const remaining = journals.length ? pool.filter(c => c.row.category !== 'journal') : [...pool]
    const targetLimit = Math.max(1, opts.limit)
    const maxTokens = Math.max(80, opts.maxTokens)
    let usedTokens = 0
    let skippedByBudget: MergedEntry | null = null
    const budgetSkippedEntries: MergedEntry[] = []

    const pairSimilarity = (a: MergedEntry, b: MergedEntry): number => {
      if (a.vec && b.vec && a.vec.length === b.vec.length) {
        return Math.max(0, dotProductNormalized(a.vec, b.vec))
      }
      return tokenSetJaccard(a.tokenSet ?? new Set(), b.tokenSet ?? new Set())
    }

    while (selected.length < targetLimit && remaining.length > 0) {
      let bestIdx = -1
      let bestMmr = -Infinity

      for (let i = 0; i < remaining.length; i += 1) {
        const cand = remaining[i]!
        let maxSimToSelected = 0
        for (const sel of selected) {
          const sim = pairSimilarity(cand, sel)
          if (sim > maxSimToSelected) maxSimToSelected = sim
        }
        if (maxSimToSelected >= NEAR_DUPLICATE_SIM_THRESHOLD) {
          continue
        }

        const mmrScore =
          selected.length === 0
            ? cand.finalScore
            : MMR_LAMBDA * cand.finalScore - (1.0 - MMR_LAMBDA) * maxSimToSelected
        if (mmrScore > bestMmr) {
          bestMmr = mmrScore
          bestIdx = i
        }
      }

      if (bestIdx === -1) break
      const [picked] = remaining.splice(bestIdx, 1)
      if (!picked) break

      const itemTokens = estimateItemTokens(picked.row.text)
      if (usedTokens + itemTokens > maxTokens) {
        if (!skippedByBudget) skippedByBudget = picked
        budgetSkippedEntries.push(picked)
        // Skip-not-break (`refs/hindsight/engine/fact_budget.py`): let shorter items behind it still pack!
        continue
      }

      selected.push(picked)
      usedTokens += itemTokens
    }

    // Floor guarantee: if every qualifying candidate individually exceeded `maxTokens`, return #1 rather than empty
    if (selected.length === 0 && skippedByBudget) {
      selected.push(skippedByBudget)
    }

    if (journals.length) {
      const note = journals.find(c => selected.every(s => pairSimilarity(c, s) < NEAR_DUPLICATE_SIM_THRESHOLD))
      if (note) selected.push(note)
      remaining.push(...journals)
    }

    // Count distinct non-twin qualifying candidates so `<apsis-memory-recall omitted="N">` reports true omitted items
    const distinctPool: MergedEntry[] = [...selected]
    for (const cand of [...budgetSkippedEntries, ...remaining]) {
      if (distinctPool.includes(cand)) continue
      let isTwin = false
      for (const existing of distinctPool) {
        if (pairSimilarity(cand, existing) >= NEAR_DUPLICATE_SIM_THRESHOLD) {
          isTwin = true
          break
        }
      }
      if (!isTwin) {
        distinctPool.push(cand)
      }
    }

    const hits: RecalledItemSummary[] = selected.map(entry => {
      const srcList = entry.row.src_raw.split(',').filter(Boolean)
      const channel: RecallMatchChannel =
        entry.ftsRank !== undefined && entry.vecRank !== undefined
          ? 'hybrid'
          : entry.vecRank !== undefined
            ? 'vector'
            : 'fts'

      return {
        itemId: entry.row.id,
        textPreview: entry.row.text,
        sinceDate: entry.row.since,
        sourceKind: classifyMemorySourceKind(srcList),
        category: entry.row.category,
        score: Number(entry.finalScore.toFixed(4)),
        channel,
      }
    })

    return {
      hits,
      diagnostics: {
        ...diagnostics,
        distinctCandidates: distinctPool.length,
      },
      ...(vecOutcome.apiUsage ? { apiUsage: attachUsageBatchId(vecOutcome.apiUsage) } : {}),
    }
  }

  let rpcQueue: Promise<void> = Promise.resolve()
  let backfillQueued = false

  const closeWorkerResources = async (): Promise<void> => {
    if (warmupTimer !== null) {
      clearTimeout(warmupTimer)
      warmupTimer = null
    }
    retired = true
    if (!dbClosed) {
      dbClosed = true
      try {
        db.close()
      } catch {
        // Ignore already-closed SQLite handle
      }
    }
    await embedEngine.dispose().catch(() => {})
  }

  const scheduleQueuedEmbeddingBackfill = (): void => {
    if (backfillQueued || dbClosed || retired) return
    backfillQueued = true
    rpcQueue = rpcQueue
      .then(async () => {
        backfillQueued = false
        if (dbClosed || retired) return
        await syncEmbeddings(24, false, true).catch(() => undefined)
      })
      .catch(() => {
        backfillQueued = false
      })
  }

  onLocalReadyFn = () => {
    scheduleQueuedEmbeddingBackfill()
  }

  // Silently pre-warm cached local ONNX runtime shortly after worker boot (zero network when absent)
  warmupTimer = setTimeout(() => {
    warmupTimer = null
    if (dbClosed || retired) return
    embedEngine.warmupIfCached(embeddingConfig)
  }, 150)
  warmupTimer.unref?.()

  const handleSingleMessage = async (msg: IndexWorkerRequest): Promise<unknown> => {
    if (dbClosed && msg.type !== 'close' && msg.type !== 'retire') {
      throw new Error('Memory index worker is closing')
    }
    switch (msg.type) {
      case 'sync_files': {
        if (msg.simulateWriteBlockMs && msg.simulateWriteBlockMs > 0) {
          busyBlockMs(msg.simulateWriteBlockMs)
        }
        const total = syncFiles(msg.files, msg.removeMissingRelPaths ?? false)
        return { indexedItems: total }
      }
      case 'remove_file': {
        db.exec('BEGIN IMMEDIATE')
        try {
          removeSingleFile(msg.relPath)
          db.exec('COMMIT')
        } catch (e) {
          db.exec('ROLLBACK')
          throw e
        }
        return true
      }
      case 'configure_embedding': {
        embeddingConfig = normalizeEmbeddingConfig(msg.config)
        markVectorCacheDirty()
        pushStatusFn?.()
        embedEngine.warmupIfCached(embeddingConfig)
        return { modelKey: computeEmbeddingModelKey(embeddingConfig) }
      }
      case 'sync_embeddings': {
        return syncEmbeddings(msg.batchSize ?? 32, msg.allowDownloadWait ?? true)
      }
      case 'get_watermarks': {
        const rows = listWatermarksStmt.all() as { rel_path: string; sha256: string }[]
        const map: Record<string, string> = {}
        for (const r of rows) {
          map[r.rel_path] = r.sha256
        }
        return map
      }
      case 'get_stats': {
        return getStats()
      }
      case 'get_embedding_status': {
        return getEmbeddingStatus()
      }
      case 'search_fts': {
        if (msg.simulateBlockMs && msg.simulateBlockMs > 0) {
          busyBlockMs(msg.simulateBlockMs)
        }
        const scored = runGatedFtsArm(
          msg.query,
          msg.includeShared,
          Math.max(msg.limit * 3, 10),
          msg.minCoverage ?? 0.34,
          msg.knownVocatives,
          false,
          msg.excludeItemTexts,
          undefined,
          false,
          false,
          msg.scope,
        )
        return scored.slice(0, Math.max(1, msg.limit)).map(c => {
          const srcList = c.row.src_raw.split(',').filter(Boolean)
          return {
            itemId: c.row.id,
            textPreview: c.row.text,
            sinceDate: c.row.since,
            sourceKind: classifyMemorySourceKind(srcList),
            category: c.row.category,
            score: Number(c.ftsScore.toFixed(4)),
            channel: 'fts' as const,
          }
        })
      }
      case 'search_hybrid': {
        if (msg.simulateBlockMs && msg.simulateBlockMs > 0) {
          busyBlockMs(msg.simulateBlockMs)
        }
        return searchHybrid({
          automaticRecall: msg.automaticRecall === true,
          query: msg.query,
          includeShared: msg.includeShared,
          ...(msg.scope ? { scope: msg.scope } : {}),
          limit: msg.limit,
          maxTokens: msg.maxTokens ?? 600,
          minFtsCoverage: msg.minFtsCoverage ?? 0.34,
          minVectorSimilarity: msg.minVectorSimilarity ?? DEFAULT_MIN_VECTOR_SIMILARITY,
          ...(msg.knownVocatives ? { knownVocatives: msg.knownVocatives } : {}),
          ...(msg.excludeItemTexts ? { excludeItemTexts: msg.excludeItemTexts } : {}),
          ...(msg.bypassGreetingShortCircuit
            ? { bypassGreetingShortCircuit: msg.bypassGreetingShortCircuit }
            : {}),
          allowDownloadWait: msg.allowDownloadWait ?? false,
          ...(msg.disableVectorSearch ? { disableVectorSearch: true } : {}),
          nowMs: msg.nowMs ?? Date.now(),
        })
      }
      case 'list_session_items': {
        const cleanSid = msg.sessionId.trim().replace(/^s_/, '')
        if (!cleanSid) return []
        const prefixed = `s_${cleanSid}`
        const prefixedHash = `${prefixed}#`
        const bareHash = `${cleanSid}#`
        const rows = db
          .prepare(
            `
            SELECT id, text, category, src_raw, since, supersedes, invalid_at, updated_at, origin
            FROM memory_items
            WHERE (? = 1 OR scope = 'agent')
              AND (? = 1 OR invalid_at IS NULL)
              AND instr(src_raw, ?) > 0
            ORDER BY updated_at DESC, rowid DESC
          `,
          )
          .all(msg.includeShared ? 1 : 0, msg.includeInvalidated ? 1 : 0, cleanSid) as {
          id: string
          text: string
          category: IndexedMemoryCategory
          src_raw: string
          since: string
          supersedes: string | null
          invalid_at: string | null
          updated_at: number
          origin: string | null
        }[]
        const out: SqliteSessionItemRow[] = []
        const seen = new Set<string>()
        for (const row of rows) {
          if (seen.has(row.id)) continue
          const srcList = row.src_raw
            .split(',')
            .map(s => s.trim())
            .filter(Boolean)
          const matches = srcList.some(
            a =>
              a === prefixed ||
              a === cleanSid ||
              a.startsWith(prefixedHash) ||
              a.startsWith(bareHash),
          )
          if (!matches) continue
          seen.add(row.id)
          out.push({
            itemId: row.id,
            text: row.text,
            category: row.category,
            src: srcList,
            ...(row.since ? { sinceDate: row.since } : {}),
            ...(row.supersedes ? { supersedes: row.supersedes } : {}),
            invalidAt: row.invalid_at ?? null,
            updatedAt: Number(row.updated_at) || 0,
            ...(row.origin ? { origin: row.origin } : {}),
          })
        }
        return out
      }
      case 'close':
      case 'retire': {
        await closeWorkerResources()
        return true
      }
    }
  }

  parentPort?.on('message', (msg: IndexWorkerRequest) => {
    if (msg.type === 'retire') {
      retired = true
      if (warmupTimer !== null) {
        clearTimeout(warmupTimer)
        warmupTimer = null
      }
      if (!retireQueued) {
        retireQueued = true
        rpcQueue = rpcQueue
          .then(async () => {
            await closeWorkerResources()
            parentPort?.close()
          })
          .catch(() => {
            parentPort?.close()
          })
      }
      return
    }

    rpcQueue = rpcQueue
      .then(async () => {
        try {
          const data = await handleSingleMessage(msg)
          parentPort?.postMessage({ id: msg.id, ok: true, data } satisfies IndexWorkerResponse)
        } catch (err) {
          parentPort?.postMessage({
            id: msg.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          } satisfies IndexWorkerResponse)
        } finally {
          if (msg.type === 'close') {
            parentPort?.close()
          }
        }
      })
      .catch(() => {})
  })
}

if (parentPort && workerData) {
  bootIndexWorker(workerData as WorkerInitData)
}
