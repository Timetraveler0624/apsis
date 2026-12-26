import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  areLocalModelFilesCached,
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  DEFAULT_MEMORY_EMBEDDING_CONFIG,
  resolveLocalModelDir,
  WorkerEmbeddingEngine,
} from '../src/embedding/index.js'
import {
  AmbiguousBundleAgentError,
  appendAtomicItems,
  CasFileStore,
  createMemoryTopology,
  exportMemoryBundle,
  importIsomorphicBundle,
  ImportTargetNotEmptyError,
  MemoryIndexWorkerClient,
  parseAtomicDocument,
  serializeAtomicDocument,
} from '../src/index.js'

function resolveSharedModelsCacheDir(): string {
  if (process.env.APSIS_MODELS_CACHE_DIR?.trim()) {
    return resolve(process.env.APSIS_MODELS_CACHE_DIR.trim())
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../../../refs/models-cache')
}

const SHARED_MODELS_CACHE_DIR = resolveSharedModelsCacheDir()
const HAS_CACHED_LOCAL_ONNX = areLocalModelFilesCached(
  SHARED_MODELS_CACHE_DIR,
  DEFAULT_LOCAL_EMBEDDING_MODEL,
)

describe('Externalized worker_thread SQLite FTS5, Concept-Unit Chinese Recall & Safe Porter', () => {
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

  it.runIf(HAS_CACHED_LOCAL_ONNX)('shares FTS and real ONNX vectors with journal paragraphs across rebuild, import and removal', async () => {
    const root = makeTempDir()
    const cas = new CasFileStore()
    const topology = createMemoryTopology({
      memoryRootDir: join(root, 'memory'), externalIndexRootDir: join(root, 'index'),
      externalModelsCacheDir: SHARED_MODELS_CACHE_DIR,
    }, (p, text) => cas.write(p, text, null))
    const paths = topology.ensureAgentScaffold('lyra')
    const date = '2026-12-01'
    const file = join(paths.journalDir, date + '.md')
    const query = '今天一起在海边看到了紫色的极光'
    const body = query + ' <!-- src:s_65#t3 -->'
    writeFileSync(file, ['# Notes', body, body, 'Nightfall sk-12345678901234567890 <!-- src:solo -->'].join('\n\n'))
    const worker = new MemoryIndexWorkerClient('lyra', paths.sqliteIndexFile, {
      modelsCacheDir: SHARED_MODELS_CACHE_DIR,
      embeddingConfig: { mode: 'local', localModel: DEFAULT_LOCAL_EMBEDDING_MODEL },
    })
    const reconcile = (forceFull = false) => worker.reconcileFromPlaintext({
      topology, cas, todayDate: date, forceFull,
    })
    try {
      await reconcile()
      await worker.syncAllEmbeddings({ allowDownloadWait: true })
      expect((await worker.getStats()).vectorizedItemCount).toBe(3)
      const fts = await worker.searchFts({ query, scope: 'agent' })
      expect(fts.hits[0]).toMatchObject({ category: 'journal', sinceDate: date, sourceKind: 'session' })
      const indexed = await worker.listSessionItems({ sessionId: '65' })
      expect(indexed).toHaveLength(2)
      expect(new Set(indexed.map(e => e.itemId)).size).toBe(2)
      expect(indexed[0]?.src).toEqual(['s_65#t3'])
      const hybrid = await worker.searchHybrid({ query, automaticRecall: true, allowDownloadWait: true })
      expect(hybrid.hits).toHaveLength(1)
      expect(hybrid.hits[0]).toMatchObject({ category: 'journal', channel: 'hybrid' })
      expect((await worker.searchHybrid({ query, scope: 'shared' })).hits).toHaveLength(0)
      const scrubbed = await worker.searchFts({ query: 'Nightfall' })
      expect(scrubbed.hits[0]?.textPreview).toBe('Nightfall [REDACTED_API_KEY]')
      await reconcile(true)
      expect((await worker.listSessionItems({ sessionId: '65' })).map(r => r.itemId).sort())
        .toEqual(indexed.map(r => r.itemId).sort())
      const bundle = join(root, 'bundle')
      exportMemoryBundle(topology, 'lyra', bundle)
      rmSync(file)
      await reconcile()
      expect((await worker.searchHybrid({ query })).hits).toEqual([])
      expect((await worker.getStats()).vectorizedItemCount).toBe(0)
      importIsomorphicBundle(topology, cas, bundle, 'lyra', { mode: 'replace' })
      await reconcile()
      expect((await worker.searchFts({ query })).hits[0]?.category).toBe('journal')
      expect((await worker.getStats()).vectorizedItemCount).toBe(3)
    } finally {
      await worker.dispose()
    }
  }, 30_000)

  it('recalls natural Chinese queries with proper nouns (P1-5), protects active writes from timeout kill (P1-1), and isolates cross-file IDs (P1-6, P1-8)', async () => {
    const root = makeTempDir()
    const memDir = join(root, 'memory')
    const idxDir = join(root, 'cache-index')
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      { memoryRootDir: memDir, externalIndexRootDir: idxDir },
      (p, c) => cas.write(p, c, null),
    )
    const paths = topology.ensureAgentScaffold('lyra')

    const factsDoc = appendAtomicItems(parseAtomicDocument('# Facts & Preferences\n'), [
      {
        id: 'm_apsis00001',
        text: '正在建设专属开源 Agent Harness 项目 Apsis · 星回，采用根插槽接管方案 B。',
        src: ['s_10#t2'],
        since: '2026-11-17',
      },
      {
        id: 'm_salmon0002',
        text: '阿澈喜欢吃三文鱼。',
        src: ['s_12#t1'],
        since: '2026-11-17',
      },
      {
        id: 'm_celiacolor',
        text: '栖桐偏爱黑白灰和低饱和度。',
        src: ['s_13#t3'],
        since: '2026-11-17',
      },
      {
        id: 'm_mitlicense',
        text: 'Apsis 的仓库采用 MIT 协议。',
        src: ['s_14#t2'],
        since: '2026-11-17',
      },
      {
        id: 'm_vpnslow005',
        text: '阿澈的网络走VPN下载很慢。',
        src: ['s_15#t1'],
        since: '2026-11-18',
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

    // P1-8: Write an untagged manual bullet directly to `experiences.md` and assert default reconcile does NOT rewrite disk!
    const rawManualExperience = '# Experiences\n\n- 完成了多路复用单流 SSE 压测\n'
    writeFileSync(paths.itemFiles.experiences, rawManualExperience, 'utf8')

    // P1-6: Put a duplicate explicit item ID in `shared/facts.md` and `passersby.md` to verify composite PK isolation
    cas.write(
      topology.sharedFactsFile,
      '# Shared Facts\n\n- 本机操作系统为 Windows 且 Node 为 v24.21.0。 <!-- id:m_dup0000001 src:manual since:2026-11-18 -->\n',
    )
    cas.write(
      paths.itemFiles.passersby,
      '# Passersby (Tier 2)\n\n- 本机操作系统为 Windows 且 Node 为 v24.21.0。 <!-- id:m_dup0000001 src:manual since:2026-11-18 -->\n',
    )

    const worker = new MemoryIndexWorkerClient('lyra', paths.sqliteIndexFile)
    try {
      const recRes = await worker.reconcileFromPlaintext({
        topology,
        cas,
        todayDate: '2026-11-18',
        persistNormalizedManualTags: false,
      })

      // Duplicate ID detected & reported; open editor file (`experiences.md`) was NOT rewritten on disk!
      expect(recRes.duplicateItemIds).toEqual(['m_dup0000001'])
      expect(readFileSync(paths.itemFiles.experiences, 'utf8')).toBe(rawManualExperience)
      // Yet the untagged bullet IS immediately searchable in SQLite!
      const manualHit = await worker.searchFts({ query: '多路复用单流' })
      expect(manualHit.hits).toHaveLength(1)

      // Deleting `passersby.md` does NOT erase `m_dup0000001` from `shared/facts.md` (`PRIMARY KEY (file_rel_path, id)`)!
      rmSync(paths.itemFiles.passersby, { force: true })
      await worker.reconcileFromPlaintext({ topology, cas, todayDate: '2026-11-18' })
      const sharedStillAlive = await worker.searchFts({ query: '操作系统 Windows' })
      expect(sharedStillAlive.hits.map(h => h.itemId)).toContain('m_dup0000001')

      // P1-5: Verify ALL 5 natural Chinese probe queries from Celia's review + "星回"!
      const naturalProbeCases: readonly [string, string][] = [
        ['星回', 'm_apsis00001'],
        ['阿澈爱吃什么', 'm_salmon0002'],
        ['阿澈喜欢吃什么来着', 'm_salmon0002'],
        ['栖桐喜欢什么颜色', 'm_celiacolor'],
        ['apsis用什么许可证', 'm_mitlicense'],
        ['为什么下载这么慢', 'm_vpnslow005'],
        ['默认全局唤醒热键是什么', 'm_hotkey_new'],
      ]
      for (const [q, expectedId] of naturalProbeCases) {
        const res = await worker.searchFts({ query: q })
        expect(res.hits.map(h => h.itemId), `Query "${q}" should recall ${expectedId}`).toContain(expectedId)
        expect(res.hits.map(h => h.itemId)).not.toContain('m_hotkey_old')
        expect(res.hits.map(h => h.itemId)).not.toContain('m_distractor')
      }

      // Conversational greetings & generic questions return strictly 0 recalls!
      const greetingsAndGeneric = [
        '早安~',
        '你好呀',
        '哈哈哈哈',
        '嗯嗯好的',
        '收到，辛苦了！',
        '今天吃什么',
        '帮我看看这个怎么弄',
        '你平时喜欢做什么呀',
        '周末去哪里玩好呢',
        'ok',
        'good morning',
      ]
      for (const q of greetingsAndGeneric) {
        const res = await worker.searchFts({ query: q })
        expect(res.hits, `Expected 0 recall for "${q}"`).toHaveLength(0)
      }

      // P1-1a: Recall timeout during an active heavy `sync_files` write MUST NOT kill the writer!
      const writePromise = worker.syncFiles(
        [
          {
            relPath: 'agents/lyra/items/observations.md',
            sha256: 'sha_heavy_write',
            scope: 'agent',
            category: 'observations',
            items: [
              {
                id: 'm_heavywrite1',
                text: '重型写事务期间触发读超时绝不误杀写连接验证条目。',
                src: ['s_88#t1'],
                since: '2026-11-18',
              },
            ],
          },
        ],
        false,
        240,
      )
      const midWriteRecall = await worker.searchFts({ query: '星回', timeoutMs: 60 })
      expect(midWriteRecall.timedOut).toBe(true)
      // Write transaction completes undisturbed (never rejected or killed)!
      expect(await writePromise).toBe(1)
      const afterHeavyWrite = await worker.searchFts({ query: '重型写事务' })
      expect(afterHeavyWrite.hits.map(h => h.itemId)).toContain('m_heavywrite1')

      // P1-1b: Wedged read circuit breaker resets cleanly and fails queued read RPCs without hanging 10s
      const blockedRes = await worker.searchFts({
        query: '星回',
        timeoutMs: 150,
        simulateBlockMs: 900,
      })
      expect(blockedRes.timedOut).toBe(true)
      expect(blockedRes.hits).toEqual([])

      const recoveredRes = await worker.searchFts({ query: '星回' })
      expect(recoveredRes.timedOut).toBe(false)
      expect(recoveredRes.hits.map(h => h.itemId)).toContain('m_apsis00001')
    } finally {
      await worker.dispose()
    }
  })

  it('down-weights high-DF entity names and scores CJK runs fractionally so casual chat never spams random recalls (R-P1-1)', async () => {
    const root = makeTempDir()
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      { memoryRootDir: join(root, 'memory'), externalIndexRootDir: join(root, 'cache-index') },
      (p, c) => cas.write(p, c, null),
    )
    const paths = topology.ensureAgentScaffold('lyra')

    // 10-item vault where 7 items (70% DF >= 30%) mention "阿澈" across unrelated topics
    const factsDoc = appendAtomicItems(parseAtomicDocument('# Facts & Preferences\n'), [
      { id: 'm_food000001', text: '阿澈喜欢吃三文鱼。', src: ['s_1#t1'], since: '2026-11-18' },
      { id: 'm_cat0000002', text: '阿澈的猫叫年糕是一只纯白英短。', src: ['s_1#t2'], since: '2026-11-18' },
      { id: 'm_code000003', text: '阿澈平时用 VSCode 写代码。', src: ['s_2#t1'], since: '2026-11-18' },
      { id: 'm_meet000004', text: '阿澈非常不喜欢开会和应酬。', src: ['s_2#t3'], since: '2026-11-18' },
      { id: 'm_vpn0000005', text: '阿澈的网络走VPN下载很慢。', src: ['s_3#t1'], since: '2026-11-18' },
      { id: 'm_city000006', text: '阿澈常住上海很怕热。', src: ['s_3#t2'], since: '2026-11-18' },
      { id: 'm_night00007', text: '阿澈习惯在深夜安静思考。', src: ['s_4#t1'], since: '2026-11-18' },
      { id: 'm_celia00008', text: '栖桐偏爱黑白灰和低饱和度。', src: ['s_5#t1'], since: '2026-11-18' },
      { id: 'm_mit0000009', text: 'Apsis 的仓库采用 MIT 协议。', src: ['s_6#t1'], since: '2026-11-18' },
      { id: 'm_apsis00010', text: '正在建设专属开源项目 Apsis · 星回。', src: ['s_6#t2'], since: '2026-11-18' },
    ])
    cas.write(paths.itemFiles.facts_and_prefs, serializeAtomicDocument(factsDoc))

    const worker = new MemoryIndexWorkerClient('lyra', paths.sqliteIndexFile)
    try {
      await worker.reconcileFromPlaintext({ topology, cas, todayDate: '2026-11-18' })

      // 1. Negative casual/vocative utterances with high-DF or known-vocative names MUST recall 0 items!
      const knownVocatives = ['阿澈', '沐瑶', '栖桐']
      const negativeProbes = [
        '阿澈今天好累',
        '阿澈觉得这个方案怎么样',
        '栖桐你觉得呢',
        '沐瑶早安~',
        '帮我写一段 Python 批量重命名目录下所有图片文件的脚本，按修改日期排序编号并跳过隐藏文件夹',
      ]
      for (const neg of negativeProbes) {
        const res = await worker.searchFts({ query: neg, knownVocatives })
        expect(res.hits, `Expected 0 recall for "${neg}"`).toEqual([])
      }

      // Carry-Over #1 verification: non-vocative topic prefixes before "你怎么看 / 在吗" MUST NOT be short-circuited!
      expect(
        (await worker.searchFts({ query: 'MIT许可证你怎么看', knownVocatives })).hits.map(h => h.itemId),
      ).toContain('m_mit0000009')
      expect(
        (await worker.searchFts({ query: '年糕在吗', knownVocatives })).hits.map(h => h.itemId),
      ).toContain('m_cat0000002')

      // 2. "阿澈爱吃什么" & "阿澈喜欢吃什么来着" MUST recall ONLY the food item (never the other 6 "阿澈" items!)
      for (const foodQuery of ['阿澈爱吃什么', '阿澈喜欢吃什么来着']) {
        const res = await worker.searchFts({ query: foodQuery })
        expect(res.hits.map(h => h.itemId)).toEqual(['m_food000001'])
      }

      // 3. Remaining positive natural queries remain 100% intact
      expect((await worker.searchFts({ query: '星回' })).hits.map(h => h.itemId)).toEqual(['m_apsis00010'])
      expect((await worker.searchFts({ query: '栖桐喜欢什么颜色' })).hits.map(h => h.itemId)).toEqual(['m_celia00008'])
      expect((await worker.searchFts({ query: '为什么下载这么慢' })).hits.map(h => h.itemId)).toEqual(['m_vpn0000005'])
      expect((await worker.searchFts({ query: 'apsis用什么许可证' })).hits.map(h => h.itemId)).toContain('m_mit0000009')

      // 4. Compound multi-clause sentence recalls matching topic clauses without dragging unrelated "阿澈" items
      const multiClause = await worker.searchFts({ query: '阿澈刚写完代码，下午还要开会，好烦' })
      expect(multiClause.hits.map(h => h.itemId).sort()).toEqual(['m_code000003', 'm_meet000004'])
    } finally {
      await worker.dispose()
    }
  })

  it('guards isomorphic imports with pre-import snapshots, shared opt-in, and multi-agent disambiguation (P1-9)', () => {
    const root = makeTempDir()
    const srcCas = new CasFileStore()
    const srcTopo = createMemoryTopology(
      { memoryRootDir: join(root, 'src-mem'), externalIndexRootDir: join(root, 'src-idx') },
      (p, c) => srcCas.write(p, c, null),
    )
    const srcPaths = srcTopo.ensureAgentScaffold('celia')
    srcCas.write(
      srcTopo.sharedFactsFile,
      '# Shared Facts\n\n- 来自外部导出的共享事实 <!-- id:m_extshared1 src:manual since:2026-11-18 -->\n',
    )
    srcCas.write(
      srcPaths.itemFiles.facts_and_prefs,
      '# Facts & Preferences\n\n- 栖桐偏爱清冽克制的排版 <!-- id:m_celiapref1 src:manual since:2026-11-18 -->\n',
    )

    const bundleDir = join(root, 'bundle')
    exportMemoryBundle(srcTopo, 'celia', bundleDir)

    // Destination already has Lyra's shared facts + Celia's existing item
    const dstCas = new CasFileStore()
    const dstTopo = createMemoryTopology(
      { memoryRootDir: join(root, 'dst-mem'), externalIndexRootDir: join(root, 'dst-idx') },
      (p, c) => dstCas.write(p, c, null),
    )
    dstTopo.ensureAgentScaffold('lyra')
    const dstCelia = dstTopo.ensureAgentScaffold('celia')
    const originalShared = '# Shared Facts\n\n- 沐瑶与栖桐共用的原始共享事实 <!-- id:m_origshared src:manual since:2026-11-18 -->\n'
    dstCas.write(dstTopo.sharedFactsFile, originalShared)
    dstCas.write(
      dstCelia.itemFiles.facts_and_prefs,
      '# Facts & Preferences\n\n- 栖桐原有的本地记忆条目 <!-- id:m_celiaold01 src:manual since:2026-11-17 -->\n',
    )

    // 1. Target non-empty without explicit `mode` MUST throw ImportTargetNotEmptyError
    expect(() => importIsomorphicBundle(dstTopo, dstCas, bundleDir, 'celia')).toThrow(
      ImportTargetNotEmptyError,
    )

    // 2. `mode: 'merge'` without `includeShared` backs up `.snapshots/pre-import-*`, merges Celia's items, and NEVER touches `shared/facts.md`!
    const merged = importIsomorphicBundle(dstTopo, dstCas, bundleDir, 'celia', { mode: 'merge' })
    expect(merged.snapshotDir).not.toBeNull()
    expect(existsSync(merged.snapshotDir!)).toBe(true)
    expect(dstCas.read(dstTopo.sharedFactsFile).content).toBe(originalShared)
    const mergedCeliaFacts = dstCas.read(dstCelia.itemFiles.facts_and_prefs).content
    expect(mergedCeliaFacts).toContain('m_celiaold01')
    expect(mergedCeliaFacts).toContain('m_celiapref1')

    // 3. Multi-agent bundle without matching slug throws AmbiguousBundleAgentError instead of guessing readdir[0]
    mkdirSync(join(bundleDir, 'agents', 'lyra'), { recursive: true })
    expect(() =>
      importIsomorphicBundle(dstTopo, dstCas, bundleDir, 'other_agent', { mode: 'replace' }),
    ).toThrow(AmbiguousBundleAgentError)
  })

  it('never blocks foreground allowDownloadWait=false recall on cold cached local ONNX load', async () => {
    // Portable unit guard: even when cached local ONNX files exist on disk, `allowDownloadWait: false`
    // must return null immediately instead of blocking foreground 800ms recall on tokenizer/ORT cold init.
    const synthCache = makeTempDir()
    const synthModelId = 'synthetic/cold-cached-guard'
    const synthModelDir = resolveLocalModelDir(synthCache, synthModelId)
    mkdirSync(join(synthModelDir, 'onnx'), { recursive: true })
    writeFileSync(join(synthModelDir, 'tokenizer.json'), '{}', 'utf8')
    writeFileSync(join(synthModelDir, 'tokenizer_config.json'), '{}', 'utf8')
    writeFileSync(join(synthModelDir, 'onnx', 'model_quantized.onnx'), Buffer.alloc(128))

    const engine = new WorkerEmbeddingEngine(synthCache)
    const t0 = performance.now()
    const nonBlockingRes = await engine.embedBatch(
      ['星回冷启动保护'],
      { ...DEFAULT_MEMORY_EMBEDDING_CONFIG, mode: 'local', localModel: synthModelId },
      { allowDownloadWait: false },
    )
    const elapsedNonBlocking = performance.now() - t0
    expect(nonBlockingRes).toBeNull()
    expect(elapsedNonBlocking).toBeLessThan(200)
    await engine.dispose()
  })

  it.skipIf(!HAS_CACHED_LOCAL_ONNX)(
    'survives cold cached local ONNX hybrid recall and mid-ONNX-create timeout/dispose without 0xC0000409 (M10)',
    async () => {
      const sandbox = makeTempDir()
      const sampleFiles = [
        {
          relPath: 'items/facts_and_prefs.md',
          sha256: 'sha-onnx-cold-1',
          scope: 'agent' as const,
          category: 'facts_and_prefs' as const,
          items: [
            {
              id: 'm_onnx_cold1',
              text: '阿澈正在和沐瑶一起打磨基于 DSH 的开源项目 Apsis 星回。',
              src: ['s_cold#t1'],
              since: '2026-12-08',
            },
            {
              id: 'm_onnx_cold2',
              text: '家里有一只纯白英短猫，平时喜欢晒太阳打盹。',
              src: ['s_cold#t2'],
              since: '2026-12-08',
            },
          ],
        },
      ]

      const coldClient = new MemoryIndexWorkerClient('lyra', join(sandbox, 'cold.sqlite'), {
        modelsCacheDir: SHARED_MODELS_CACHE_DIR,
        embeddingConfig: { mode: 'local', localModel: DEFAULT_LOCAL_EMBEDDING_MODEL },
      })
      try {
        await coldClient.syncFiles(sampleFiles, true)
        const coldRecall = await coldClient.searchHybrid({
          query: 'Apsis 星回项目进展',
          allowDownloadWait: false,
          timeoutMs: 800,
        })
        expect(coldRecall.timedOut).toBe(false)
        expect(coldRecall.hits.map(h => h.itemId)).toContain('m_onnx_cold1')

        // Wait briefly for background warmup + queued backfill, then confirm warm hybrid vector recall works
        await new Promise(r => setTimeout(r, 1_500))
        const warmRecall = await coldClient.searchHybrid({
          query: '家里的白色小猫咪近况',
          allowDownloadWait: false,
          timeoutMs: 800,
        })
        expect(warmRecall.timedOut).toBe(false)
        expect(warmRecall.diagnostics?.vectorReady).toBe(true)
        expect(warmRecall.hits.map(h => h.itemId)).toContain('m_onnx_cold2')
      } finally {
        await coldClient.dispose()
      }

      // Force a read timeout right inside InferenceSession.create() + recover + wipe + dispose cleanly
      const crashGuardClient = new MemoryIndexWorkerClient(
        'lyra',
        join(sandbox, 'crash-guard.sqlite'),
        {
          modelsCacheDir: SHARED_MODELS_CACHE_DIR,
          embeddingConfig: { mode: 'local', localModel: DEFAULT_LOCAL_EMBEDDING_MODEL },
        },
      )
      try {
        await crashGuardClient.syncFiles(sampleFiles, true)
        const timedOutMidCreate = await crashGuardClient.searchHybrid({
          query: '星回项目架构',
          allowDownloadWait: true,
          timeoutMs: 140,
        })
        expect(timedOutMidCreate.timedOut).toBe(true)

        const recovered = await crashGuardClient.searchHybrid({
          query: '星回项目',
          allowDownloadWait: false,
          timeoutMs: 800,
        })
        expect(recovered.timedOut).toBe(false)
        expect(recovered.hits.map(h => h.itemId)).toContain('m_onnx_cold1')

        await crashGuardClient.resetAndWipeSqliteIndex()
      } finally {
        await crashGuardClient.dispose()
      }
    },
  )
})
