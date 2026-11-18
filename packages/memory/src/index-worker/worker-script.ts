import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { classifyMemorySourceKind } from '../parser/atomic-items.js'
import { prepareFtsSearchQuery, tokenizeForFtsIndex } from '../tokenizer.js'
import type {
  AtomicItemCategory,
  AtomicMemoryItem,
  MemoryIndexStats,
  RecalledItemSummary,
} from '../types.js'

const SCHEMA_USER_VERSION = 3

export interface WorkerInitData {
  readonly sqliteFilePath: string
  readonly agentId: string
}

export interface IndexedFilePayload {
  readonly relPath: string
  readonly sha256: string
  readonly scope: 'shared' | 'agent'
  readonly category: AtomicItemCategory
  readonly items: readonly AtomicMemoryItem[]
}

export type IndexWorkerRequest =
  | {
      readonly id: number
      readonly type: 'sync_files'
      readonly files: readonly IndexedFilePayload[]
      readonly removeMissingRelPaths?: boolean
      /** Test-only hook to simulate a heavy multi-hundred-ms SQLite write transaction (P1-1). */
      readonly simulateWriteBlockMs?: number
    }
  | {
      readonly id: number
      readonly type: 'remove_file'
      readonly relPath: string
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
      readonly type: 'search_fts'
      readonly query: string
      readonly includeShared: boolean
      readonly limit: number
      readonly minCoverage?: number
      /** Test-only hook to verify main-thread 800ms hard circuit-breaker timeout! */
      readonly simulateBlockMs?: number
    }
  | {
      readonly id: number
      readonly type: 'close'
    }

export type IndexWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly data: unknown }
  | { readonly id: number; readonly ok: false; readonly error: string }

function busyBlockMs(ms: number): void {
  const sab = new SharedArrayBuffer(4)
  const arr = new Int32Array(sab)
  Atomics.wait(arr, 0, 0, ms)
}

function bootIndexWorker(init: WorkerInitData): void {
  mkdirSync(dirname(init.sqliteFilePath), { recursive: true })
  const db = new DatabaseSync(init.sqliteFilePath)

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 3000;
  `)

  // Rebuildable shadow index: migrate cleanly via PRAGMA user_version whenever schema changes
  const verRow = db.prepare(`PRAGMA user_version`).get() as { user_version?: number } | undefined
  if ((verRow?.user_version ?? 0) !== SCHEMA_USER_VERSION) {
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
      model_key TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vector_blob BLOB NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (file_rel_path, item_id)
    );

    PRAGMA user_version = ${String(SCHEMA_USER_VERSION)};
  `)

  const deleteItemsByFileStmt = db.prepare(`DELETE FROM memory_items WHERE file_rel_path = ?`)
  const deleteFtsByFileStmt = db.prepare(`DELETE FROM memory_items_fts WHERE file_rel_path = ?`)
  const deleteVecByFileStmt = db.prepare(`DELETE FROM memory_vectors WHERE file_rel_path = ?`)
  const upsertItemStmt = db.prepare(`
    INSERT INTO memory_items (
      file_rel_path, id, agent_id, scope, category, text, segmented_text,
      src_raw, proof, since, supersedes, invalid_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      updated_at = excluded.updated_at
  `)
  const insertFtsStmt = db.prepare(
    `INSERT INTO memory_items_fts (file_rel_path, id, segmented_text) VALUES (?, ?, ?)`,
  )
  const upsertWatermarkStmt = db.prepare(`
    INSERT INTO file_watermarks (rel_path, sha256, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(rel_path) DO UPDATE SET sha256 = excluded.sha256, updated_at = excluded.updated_at
  `)
  const deleteWatermarkStmt = db.prepare(`DELETE FROM file_watermarks WHERE rel_path = ?`)
  const listWatermarksStmt = db.prepare(`SELECT rel_path, sha256, updated_at FROM file_watermarks`)

  const removeSingleFile = (relPath: string): void => {
    deleteFtsByFileStmt.run(relPath)
    deleteVecByFileStmt.run(relPath)
    deleteItemsByFileStmt.run(relPath)
    deleteWatermarkStmt.run(relPath)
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
        removeSingleFile(file.relPath)
        const seenInFile = new Set<string>()

        for (const item of file.items) {
          if (seenInFile.has(item.id)) continue
          seenInFile.add(item.id)

          const segmented = tokenizeForFtsIndex(item.text)
          upsertItemStmt.run(
            file.relPath,
            item.id,
            init.agentId,
            file.scope,
            file.category,
            item.text,
            segmented,
            item.src.join(','),
            item.proof ?? 1,
            item.since,
            item.supersedes ?? null,
            item.invalidAt ?? null,
            now,
          )
          // Only active (non-invalidated) items enter the FTS5 recall table
          if (!item.invalidAt && segmented.length > 0) {
            insertFtsStmt.run(file.relPath, item.id, segmented)
          }
          indexedItemTotal += 1
        }

        upsertWatermarkStmt.run(file.relPath, file.sha256, now)
      }

      db.exec('COMMIT')
      return indexedItemTotal
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }

  const getStats = (): MemoryIndexStats => {
    const activeRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM memory_items WHERE scope = 'agent' AND invalid_at IS NULL`,
      )
      .get() as { cnt: number }
    const invalidRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM memory_items WHERE scope = 'agent' AND invalid_at IS NOT NULL`,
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

    return {
      agentId: init.agentId,
      activeItemCount: Number(activeRow?.cnt ?? 0),
      invalidatedItemCount: Number(invalidRow?.cnt ?? 0),
      sharedFactCount: Number(sharedRow?.cnt ?? 0),
      indexedFileCount: Number(fileRow?.cnt ?? 0),
      lastIndexedAt: fileRow?.latest ?? null,
    }
  }

  const countActiveFtsDocsStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM memory_items WHERE invalid_at IS NULL`,
  )
  const lookupVocabTermStmt = db.prepare(
    `SELECT doc FROM memory_items_fts_vocab WHERE term = ?`,
  )

  const searchFts = (
    rawQuery: string,
    includeShared: boolean,
    limit: number,
    minCoverage = 0.34,
  ): RecalledItemSummary[] => {
    const prepared = prepareFtsSearchQuery(rawQuery)
    if (!prepared.ftsMatchExpr || prepared.conceptUnits.length === 0) {
      return []
    }

    const totalFtsDocs = Number((countActiveFtsDocsStmt.get() as { cnt?: number } | undefined)?.cnt ?? 0)
    if (totalFtsDocs === 0) return []

    // R-P1-1: Down-weight ubiquitous background entities (e.g. user/agent names appearing in >=30% of items)
    // and forbid them from passing recall as the sole matched unit in casual chat!
    const tokenDfMap = new Map<string, number>()
    for (const term of prepared.informativeTerms) {
      const row = lookupVocabTermStmt.get(term) as { doc?: number } | undefined
      tokenDfMap.set(term, Number(row?.doc ?? 0))
    }
    const isHighDfToken = (term: string): boolean =>
      totalFtsDocs >= 4 && (tokenDfMap.get(term) ?? 0) / totalFtsDocs >= 0.3

    const sql = includeShared
      ? `
        SELECT
          m.id,
          m.text,
          m.segmented_text,
          m.since,
          m.src_raw,
          m.category,
          bm25(memory_items_fts) AS raw_bm25
        FROM memory_items_fts
        JOIN memory_items m
          ON m.file_rel_path = memory_items_fts.file_rel_path
         AND m.id = memory_items_fts.id
        WHERE memory_items_fts MATCH ?
          AND m.invalid_at IS NULL
        ORDER BY raw_bm25 ASC
        LIMIT ?
      `
      : `
        SELECT
          m.id,
          m.text,
          m.segmented_text,
          m.since,
          m.src_raw,
          m.category,
          bm25(memory_items_fts) AS raw_bm25
        FROM memory_items_fts
        JOIN memory_items m
          ON m.file_rel_path = memory_items_fts.file_rel_path
         AND m.id = memory_items_fts.id
        WHERE memory_items_fts MATCH ?
          AND m.invalid_at IS NULL
          AND m.scope = 'agent'
        ORDER BY raw_bm25 ASC
        LIMIT ?
      `

    const candidateCap = Math.max(limit * 5, 20)
    const rows = db.prepare(sql).all(prepared.ftsMatchExpr, candidateCap) as {
      id: string
      text: string
      segmented_text: string
      since: string
      src_raw: string
      category: AtomicItemCategory
      raw_bm25: number
    }[]

    if (rows.length === 0) return []

    const results: RecalledItemSummary[] = []
    const seenResultKey = new Set<string>()

    for (const row of rows) {
      const dedupeKey = `${row.id}::${row.text}`
      if (seenResultKey.has(dedupeKey)) continue

      const docTokenSet = new Set(row.segmented_text.split(' '))
      let totalQueryWeight = 0
      let matchedWeight = 0
      let matchedUnitsCount = 0
      let nonHighDfMatchedUnits = 0
      let hasNonHighDfTokenHit = false
      let lastMatchedKind = ''

      for (const unit of prepared.conceptUnits) {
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

        if (hitTokens.some(tok => !isHighDfToken(tok))) {
          hasNonHighDfTokenHit = true
          nonHighDfMatchedUnits += 1
        }
      }

      // Reject 0 hits, sole high-DF entity hits ("团子今天好累"), or lone 1-char CJK verb hits ("今天吃什么")
      if (matchedUnitsCount === 0 || !hasNonHighDfTokenHit) continue
      if (matchedUnitsCount === 1 && lastMatchedKind === 'single_cjk') continue

      const coverage = totalQueryWeight > 0 ? matchedWeight / totalQueryWeight : 0
      const multiUnitPass =
        nonHighDfMatchedUnits >= 2 || (matchedUnitsCount >= 2 && coverage >= 0.24)
      if (coverage < minCoverage && !multiUnitPass) {
        continue
      }

      // Smooth hyperbolic BM25 saturation `|bm25| / (|bm25| + 2)` preserves true IDF discrimination
      const bm25Magnitude = Math.abs(Number(row.raw_bm25) || 0)
      const bm25Norm = bm25Magnitude / (bm25Magnitude + 2.0)
      const calibratedScore = Number((coverage * 0.72 + bm25Norm * 0.28).toFixed(4))
      const srcList = row.src_raw.split(',').filter(Boolean)

      seenResultKey.add(dedupeKey)
      results.push({
        itemId: row.id,
        textPreview: row.text,
        sinceDate: row.since,
        sourceKind: classifyMemorySourceKind(srcList),
        category: row.category,
        score: calibratedScore,
      })
    }

    results.sort((a, b) => b.score - a.score)
    return results.slice(0, Math.max(1, limit))
  }

  parentPort?.on('message', (msg: IndexWorkerRequest) => {
    const reply = (res: IndexWorkerResponse): void => {
      parentPort?.postMessage(res)
    }

    try {
      switch (msg.type) {
        case 'sync_files': {
          if (msg.simulateWriteBlockMs && msg.simulateWriteBlockMs > 0) {
            busyBlockMs(msg.simulateWriteBlockMs)
          }
          const total = syncFiles(msg.files, msg.removeMissingRelPaths ?? false)
          reply({ id: msg.id, ok: true, data: { indexedItems: total } })
          return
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
          reply({ id: msg.id, ok: true, data: true })
          return
        }
        case 'get_watermarks': {
          const rows = listWatermarksStmt.all() as { rel_path: string; sha256: string }[]
          const map: Record<string, string> = {}
          for (const r of rows) {
            map[r.rel_path] = r.sha256
          }
          reply({ id: msg.id, ok: true, data: map })
          return
        }
        case 'get_stats': {
          reply({ id: msg.id, ok: true, data: getStats() })
          return
        }
        case 'search_fts': {
          if (msg.simulateBlockMs && msg.simulateBlockMs > 0) {
            busyBlockMs(msg.simulateBlockMs)
          }
          const hits = searchFts(
            msg.query,
            msg.includeShared,
            msg.limit,
            msg.minCoverage ?? 0.34,
          )
          reply({ id: msg.id, ok: true, data: hits })
          return
        }
        case 'close': {
          db.close()
          reply({ id: msg.id, ok: true, data: true })
          return
        }
      }
    } catch (err) {
      reply({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  })
}

if (parentPort && workerData) {
  bootIndexWorker(workerData as WorkerInitData)
}
