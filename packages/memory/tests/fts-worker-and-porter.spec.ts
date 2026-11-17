import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  appendAtomicItems,
  CasFileStore,
  createMemoryTopology,
  exportMemoryBundle,
  importExternalMarkdownDir,
  importIsomorphicBundle,
  MemoryIndexWorkerClient,
  parseAtomicDocument,
  rollbackImportBatch,
  serializeAtomicDocument,
} from '../src/index.js'

describe('Externalized worker_thread SQLite FTS5, 800ms Circuit Breaker & Plaintext Porter', () => {
  const tempDirs: string[] = []
  const makeTempDir = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'apsis-mem-fts-'))
    tempDirs.push(d)
    return d
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('recalls 2-char Chinese proper nouns accurately, returns 0 on greetings/filler, excludes invalid_at, and rebuilds from plaintext', async () => {
    const root = makeTempDir()
    const memDir = join(root, 'memory')
    const idxDir = join(root, 'cache-index')
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      { memoryRootDir: memDir, externalIndexRootDir: idxDir },
      (p, c) => cas.write(p, c),
    )
    const paths = topology.ensureAgentScaffold('liora')

    // Populate shared facts & agent items (including an invalidated old item and a distractor)
    const factsDoc = appendAtomicItems(parseAtomicDocument('# Facts & Preferences\n'), [
      {
        id: 'm_apsis1',
        text: '正在建设专属开源 Agent Harness 项目 Apsis · 星回，采用根插槽接管方案 B。',
        src: ['s_10#t2'],
        since: '2026-11-17',
      },
      {
        id: 'm_hotkey_new',
        text: '桌面壳默认全局唤醒热键已定为 Alt+Shift+S。',
        src: ['s_15#t4'],
        since: '2026-11-18',
        supersedes: 'm_hotkey_old',
      },
      {
        id: 'm_hotkey_old',
        text: '桌面壳默认全局唤醒热键为 Ctrl+Shift+Space。',
        src: ['s_11#t1'],
        since: '2026-11-17',
        invalidAt: '2026-11-18',
      },
      {
        id: 'm_distractor',
        text: '周末晚上适合看满天星星然后早点回家休息。',
        src: ['s_02#t1'],
        since: '2026-11-14',
      },
    ])
    cas.write(paths.itemFiles.facts_and_prefs, serializeAtomicDocument(factsDoc))

    const worker = new MemoryIndexWorkerClient('liora', paths.sqliteIndexFile)
    try {
      await worker.reconcileFromPlaintext({ topology, cas, todayDate: '2026-11-18' })

      // 1. Verify NO `.sqlite` file exists anywhere inside `$DSH_HOME/memory/`
      const findSqliteInPlainDir = (dir: string): string[] => {
        const found: string[] = []
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, e.name)
          if (e.isDirectory()) found.push(...findSqliteInPlainDir(full))
          else if (e.name.includes('.sqlite')) found.push(full)
        }
        return found
      }
      expect(findSqliteInPlainDir(memDir)).toEqual([])
      expect(existsSync(paths.sqliteIndexFile)).toBe(true)

      // 2. 2-char out-of-vocabulary Chinese proper noun "星回" hits ONLY `m_apsis1` (zero distractor leak!)
      const properHit = await worker.searchFts({ query: '星回' })
      expect(properHit.hits.map(h => h.itemId)).toEqual(['m_apsis1'])

      // 3. Invalidated item `m_hotkey_old` is strictly excluded when querying "全局唤醒热键"
      const hotkeyHit = await worker.searchFts({ query: '默认全局唤醒热键是什么' })
      expect(hotkeyHit.hits.map(h => h.itemId)).toContain('m_hotkey_new')
      expect(hotkeyHit.hits.map(h => h.itemId)).not.toContain('m_hotkey_old')

      // 4. Conversational greetings & generic questions return strictly 0 recalls!
      const greetingsAndGeneric = [
        '早安~',
        '你好呀',
        '哈哈哈哈',
        '嗯嗯好的',
        '收到，辛苦了！',
        '今天吃什么',
        '帮我看看这个怎么弄',
        'ok',
        'good morning',
      ]
      for (const q of greetingsAndGeneric) {
        const res = await worker.searchFts({ query: q })
        expect(res.hits, `Expected 0 recall for "${q}"`).toHaveLength(0)
      }

      // 5.True circuit-breaker timeout when worker blocks synchronously, followed by clean self-recovery!
      const blockedRes = await worker.searchFts({
        query: '星回',
        timeoutMs: 180,
        simulateBlockMs: 1200,
      })
      expect(blockedRes.timedOut).toBe(true)
      expect(blockedRes.hits).toEqual([])
      expect(blockedRes.elapsedMs).toBeLessThan(600)

      // Next query automatically spawns a fresh worker and succeeds!
      const recoveredRes = await worker.searchFts({ query: '星回' })
      expect(recoveredRes.timedOut).toBe(false)
      expect(recoveredRes.hits.map(h => h.itemId)).toEqual(['m_apsis1'])
    } finally {
      await worker.dispose()
    }

    // 6. Delete external `index.sqlite` completely -> rebuild from `.md` + export/import bundle round-trip
    rmSync(idxDir, { recursive: true, force: true })
    expect(existsSync(paths.sqliteIndexFile)).toBe(false)

    // Add a `.forgotten.jsonl` tombstone and verify pure `.md` bundle export carries tombstones without sqlite
    writeFileSync(paths.forgottenFile, '{"anchor":"s_99#t1","hint":"test tombstone"}\n', 'utf8')
    const exportDir = join(root, 'exported-bundle')
    const exported = exportMemoryBundle(topology, 'liora', exportDir)
    expect(exported.exportedFiles).toContain('agents/liora/.forgotten.jsonl')
    expect(exported.exportedFiles.some(f => f.endsWith('.sqlite'))).toBe(false)

    // Import into a brand-new sandbox topology and verify zero-token index rebuild
    const targetMemDir = join(root, 'restored-memory')
    const targetIdxDir = join(root, 'restored-idx')
    const targetCas = new CasFileStore()
    const targetTopology = createMemoryTopology(
      { memoryRootDir: targetMemDir, externalIndexRootDir: targetIdxDir },
      (p, c) => targetCas.write(p, c),
    )
    importIsomorphicBundle(targetTopology, targetCas, exportDir, 'liora')
    const restoredPaths = targetTopology.forAgent('liora')
    expect(existsSync(restoredPaths.forgottenFile)).toBe(true)

    const restoredWorker = new MemoryIndexWorkerClient('liora', restoredPaths.sqliteIndexFile)
    try {
      await restoredWorker.reconcileFromPlaintext({
        topology: targetTopology,
        cas: targetCas,
        todayDate: '2026-11-18',
        forceFull: true,
      })
      const hitAfterRestore = await restoredWorker.searchFts({ query: '星回' })
      expect(hitAfterRestore.hits.map(h => h.itemId)).toEqual(['m_apsis1'])
    } finally {
      await restoredWorker.dispose()
    }
  })

  it('imports real read-only Liora_home Markdown into an isolated sandbox, recalls Chinese facts, and rolls back batch cleanly', async () => {
    const lioraHomePath = resolve('D:/workspace/Liora_home')
    if (!existsSync(lioraHomePath)) return

    const sandbox = makeTempDir()
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      {
        memoryRootDir: join(sandbox, 'memory'),
        externalIndexRootDir: join(sandbox, 'cache-index'),
      },
      (p, c) => cas.write(p, c),
    )

    const importRes = importExternalMarkdownDir({
      topology,
      cas,
      agentId: 'liora',
      externalSourceDir: lioraHomePath,
      batchId: 'liorahome01',
      todayDate: '2026-11-18',
    })

    expect(importRes.scannedFiles).toBeGreaterThan(0)
    expect(importRes.importedFactItems).toBeGreaterThan(5)
    expect(importRes.importedJournalParagraphs).toBeGreaterThan(0)

    const paths = topology.forAgent('liora')
    const worker = new MemoryIndexWorkerClient('liora', paths.sqliteIndexFile)
    try {
      await worker.reconcileFromPlaintext({ topology, cas, todayDate: '2026-11-18' })
      const statsBefore = await worker.getStats()
      expect(statsBefore.activeItemCount).toBe(
        importRes.importedFactItems + importRes.importedExperienceItems,
      )

      // Search real imported memories from Liora_home
      const searchApsis = await worker.searchFts({ query: '星回' })
      expect(searchApsis.hits.length).toBeGreaterThan(0)

      const searchAvatar = await worker.searchFts({ query: '黑金静奢' })
      expect(searchAvatar.hits.length).toBeGreaterThan(0)

      // 1-click deterministic batch rollback removes 100% of `import_liorahome01` items & journal paragraphs!
      const rolledBack = rollbackImportBatch(topology, cas, 'liora', 'liorahome01')
      expect(rolledBack.removedItems).toBe(statsBefore.activeItemCount)
      expect(rolledBack.removedJournalParagraphs).toBe(importRes.importedJournalParagraphs)

      await worker.reconcileFromPlaintext({
        topology,
        cas,
        todayDate: '2026-11-18',
        forceFull: true,
      })
      const statsAfter = await worker.getStats()
      expect(statsAfter.activeItemCount).toBe(0)
    } finally {
      await worker.dispose()
    }
  })
})
