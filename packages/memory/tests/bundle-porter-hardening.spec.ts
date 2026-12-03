import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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
import ApsisMemory, {
  AmbiguousBundleAgentError,
  CasFileStore,
  createMemoryTopology,
  exportMemoryBundle,
  ExportTargetNotEmptyError,
  importIsomorphicBundle,
  ImportTargetNotEmptyError,
  InvalidMemoryBundleError,
  MAX_BUNDLE_FILE_BYTES,
  MAX_BUNDLE_SCAN_DIRS,
  MemoryIndexWorkerClient,
  splitNativePathSegments,
  type ApsisMemorySnapshot,
  type ExportMemoryBundleResult,
  type ImportIsomorphicResult,
  type MemorySearchResult,
} from '../src/index.js'
import ApsisMemoryClient from '../src/client/index.tsx'

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

const sandboxes: string[] = []
function makeSandbox(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `apsis-mem-porter-${label}-`))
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
  vi.restoreAllMocks()
  while (sandboxes.length > 0) {
    const dir = sandboxes.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore transient Windows handle teardown locks
    }
  }
})

function expectErrorCode(fn: () => unknown, expectedCode: string, expectedStatus?: number): Error {
  let caught: unknown
  try {
    fn()
  } catch (err) {
    caught = err
  }
  expect(caught).toBeInstanceOf(Error)
  expect((caught as { code?: string }).code).toBe(expectedCode)
  if (expectedStatus !== undefined) {
    expect((caught as { statusCode?: number }).statusCode).toBe(expectedStatus)
  }
  return caught as Error
}

interface TestHttpHost {
  readonly root: string
  readonly ctx: Context
  readonly baseUrl: string
  readonly publishedTopics: string[]
  readonly postAction: <T = unknown>(
    payload: Record<string, unknown>,
    opts?: { readonly auth?: boolean },
  ) => Promise<{
    readonly status: number
    readonly body: {
      ok?: boolean
      result?: T
      error?: string
      code?: string
      availableSlugs?: readonly string[]
    }
  }>
  readonly getSnapshotHttp: () => Promise<{ readonly status: number; readonly body: ApsisMemorySnapshot }>
  readonly dispose: () => Promise<void>
}

async function bootMemoryHttpHost(options: {
  readonly label: string
  readonly enabledRef?: { value: boolean }
}): Promise<TestHttpHost> {
  const root = makeSandbox(options.label)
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

  const enabledRef = options.enabledRef ?? { value: true }

  ctx.plugin(child => {
    ApsisMemory.apply(child, {
      memoryRootDir: join(root, 'memory'),
      externalIndexRootDir: join(root, 'cache', 'memory-index'),
      externalModelsCacheDir: join(root, 'cache', 'models'),
      externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
      defaultAgentId: 'liora',
      enabled: { get: () => enabledRef.value } as never,
      autoDreamOnIdle: { get: () => false } as never,
      sharePublicFacts: { get: () => true } as never,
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

  const infra = ctx.apsisCoreInfra
  const origPublish = infra.publishStreamTopic.bind(infra)
  vi.spyOn(infra, 'publishStreamTopic').mockImplementation(topic => {
    publishedTopics.push(topic)
    return origPublish(topic)
  })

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
        availableSlugs?: readonly string[]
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

describe('Hardened Memory Bundle Porter (Security, Allowlist, Merge Bookkeeping, HTTP & Client)', () => {
  it('handles normal export -> import (merge & replace, includeShared false/true, multi-agent sourceAgentId) and excludes skipped merge docs from importedFiles', () => {
    const root = makeSandbox('roundtrip')
    const srcCas = new CasFileStore()
    const srcTopo = createMemoryTopology(
      { memoryRootDir: join(root, 'src-mem'), externalIndexRootDir: join(root, 'src-idx') },
      (p, c) => srcCas.write(p, c, null),
    )
    const clairPaths = srcTopo.ensureAgentScaffold('clair')
    srcCas.write(
      srcTopo.sharedFactsFile,
      '# Shared Facts\n\n- 共享知识来自导出包 <!-- id:m_sharedexp1 src:manual since:2026-11-20 -->\n',
    )
    srcCas.write(
      srcTopo.sharedForgottenFile,
      '{"tombstoneId":"tb_shared1","srcAnchors":["s_1#t1"],"tokenFingerprint":["secret"],"createdAt":"2026-11-20T00:00:00Z"}\n',
    )
    srcCas.write(
      clairPaths.coreFile,
      '# Core Memory Snapshot\n\nIncoming CORE summary from bundle.\n',
    )
    srcCas.write(
      clairPaths.handoffFile,
      '# Multi-Session Handoff\n\n## s_bundle\n- Updated: 2026-11-20T10:00:00Z\n- Summary: Incoming bundle handoff.\n',
    )
    srcCas.write(
      clairPaths.selfCognitionFile,
      '# Self Cognition\n\nIncoming self cognition content.\n',
    )
    srcCas.write(
      clairPaths.itemFiles.facts_and_prefs,
      '# Facts & Preferences\n\n- 澄澄偏爱清冽克制的排版 <!-- id:m_clairnew01 src:manual since:2026-11-20 -->\n',
    )
    srcCas.write(
      join(clairPaths.journalDir, '2026-11-20.md'),
      '# 2026-11-20\n\n导出包里的手记段落。 <!-- src:manual -->\n',
    )
    // Plant excluded artifacts in source memory (`.tmp`, `.sqlite`, cloud conflict copy)
    writeFileSync(join(clairPaths.itemsDir, 'stale.md.tmp'), 'tmp', 'utf8')
    writeFileSync(join(clairPaths.itemsDir, 'facts_and_prefs (1).md'), 'conflict', 'utf8')
    writeFileSync(join(clairPaths.agentDir, 'rogue.sqlite'), 'db', 'utf8')

    const bundleDir = join(root, 'bundle-clair')
    const exp = exportMemoryBundle(srcTopo, 'clair', bundleDir)
    expect(exp.exportedFiles).toContain('shared/facts.md')
    expect(exp.exportedFiles).toContain('shared/.forgotten.jsonl')
    expect(exp.exportedFiles).toContain('agents/clair/CORE.md')
    expect(exp.exportedFiles).toContain('agents/clair/HANDOFF.md')
    expect(exp.exportedFiles).toContain('agents/clair/items/facts_and_prefs.md')
    expect(exp.exportedFiles).toContain('agents/clair/journal/2026-11-20.md')
    expect(exp.exportedFiles.some(f => f.includes('.tmp') || f.includes('.sqlite') || f.includes('(1)'))).toBe(false)
    // Ensure atomic export left zero `.tmp` files behind
    expect(readdirSync(join(bundleDir, 'agents', 'clair')).some(f => f.endsWith('.tmp'))).toBe(false)

    // Seed destination with existing non-empty CORE.md, HANDOFF.md, empty-header self.md, and existing facts + shared
    const dstCas = new CasFileStore()
    const dstTopo = createMemoryTopology(
      { memoryRootDir: join(root, 'dst-mem'), externalIndexRootDir: join(root, 'dst-idx') },
      (p, c) => dstCas.write(p, c, null),
    )
    const dstClair = dstTopo.ensureAgentScaffold('clair')
    const origShared =
      '# Shared Facts\n\n- 本地原有共享事实 <!-- id:m_origshared src:manual since:2026-11-18 -->\n'
    const origCore = '# Core Memory Snapshot\n\nExisting non-empty CORE must survive merge.\n'
    const origHandoff = '# Multi-Session Handoff\n\n## s_local\nExisting local handoff.\n'
    dstCas.write(dstTopo.sharedFactsFile, origShared)
    dstCas.write(dstClair.coreFile, origCore)
    dstCas.write(dstClair.handoffFile, origHandoff)
    dstCas.write(
      dstClair.itemFiles.facts_and_prefs,
      '# Facts & Preferences\n\n- 本地原有记忆 <!-- id:m_localold01 src:manual since:2026-11-17 -->\n',
    )

    // 1. Merge mode with includeShared: false
    const mergeRes = importIsomorphicBundle(dstTopo, dstCas, bundleDir, 'clair', {
      mode: 'merge',
      includeShared: false,
    })
    expect(mergeRes.modeUsed).toBe('merge')
    expect(mergeRes.snapshotDir).not.toBeNull()
    expect(dstCas.read(dstTopo.sharedFactsFile).content).toBe(origShared)
    // Existing non-empty CORE.md & HANDOFF.md must NOT be overwritten AND must NOT appear in `importedFiles`!
    expect(dstCas.read(dstClair.coreFile).content).toBe(origCore)
    expect(dstCas.read(dstClair.handoffFile).content).toBe(origHandoff)
    expect(mergeRes.importedFiles).not.toContain('agents/clair/CORE.md')
    expect(mergeRes.importedFiles).not.toContain('agents/clair/HANDOFF.md')
    // Empty-header cognition/self.md WAS populated and MUST appear in `importedFiles`
    expect(dstCas.read(dstClair.selfCognitionFile).content).toContain('Incoming self cognition content.')
    expect(mergeRes.importedFiles).toContain('agents/clair/cognition/self.md')
    // Atomic facts merged both old & new
    const mergedFacts = dstCas.read(dstClair.itemFiles.facts_and_prefs).content
    expect(mergedFacts).toContain('m_localold01')
    expect(mergedFacts).toContain('m_clairnew01')
    expect(mergeRes.importedFiles).toContain('agents/clair/items/facts_and_prefs.md')

    // 2. Replace mode with includeShared: true replaces both shared and agent files
    const replaceRes = importIsomorphicBundle(dstTopo, dstCas, bundleDir, 'clair', {
      mode: 'replace',
      includeShared: true,
    })
    expect(replaceRes.modeUsed).toBe('replace')
    expect(dstCas.read(dstTopo.sharedFactsFile).content).toContain('m_sharedexp1')
    expect(dstCas.read(dstTopo.sharedFactsFile).content).not.toContain('m_origshared')
    expect(dstCas.read(dstClair.coreFile).content).toContain('Incoming CORE summary')
    expect(dstCas.read(dstClair.itemFiles.facts_and_prefs).content).not.toContain('m_localold01')
    expect(replaceRes.importedFiles).toContain('shared/facts.md')
    expect(replaceRes.importedFiles).toContain('agents/clair/CORE.md')

    // 3. Multi-agent bundle: ambiguous without sourceAgentId, explicit with sourceAgentId
    const lioraPaths = srcTopo.ensureAgentScaffold('liora')
    srcCas.write(
      lioraPaths.itemFiles.facts_and_prefs,
      '# Facts & Preferences\n\n- 洛洛喜欢雨夜音乐 <!-- id:m_liora00001 src:manual since:2026-11-20 -->\n',
    )
    exportMemoryBundle(srcTopo, 'liora', bundleDir, { overwrite: true })

    const err = expectErrorCode(
      () => importIsomorphicBundle(dstTopo, dstCas, bundleDir, 'nova', { mode: 'replace' }),
      'APSIS_MEMORY_AMBIGUOUS_BUNDLE_AGENT',
      400,
    )
    expect(err).toBeInstanceOf(AmbiguousBundleAgentError)
    expect((err as AmbiguousBundleAgentError).availableSlugs).toEqual(['clair', 'liora'])

    const explicitRes = importIsomorphicBundle(dstTopo, dstCas, bundleDir, 'nova', {
      mode: 'replace',
      sourceAgentId: 'liora',
    })
    expect(explicitRes.importedFiles).toContain('agents/nova/items/facts_and_prefs.md')
    expect(dstCas.read(dstTopo.forAgent('nova').itemFiles.facts_and_prefs).content).toContain('m_liora00001')
  })

  it('rejects relative paths, control chars, device/UNC/trailing-dot paths, ~/.dsh, self-overlap, and sourceAgentId traversal', () => {
    const root = makeSandbox('path-guards')
    const cas = new CasFileStore()
    const customDshHome = join(root, 'custom-dsh-home')
    mkdirSync(customDshHome, { recursive: true })
    const memDir = join(root, 'workspace-data', 'memory')
    const idxDir = join(root, 'workspace-data', 'cache-index')
    const baseTopo = createMemoryTopology(
      { memoryRootDir: memDir, externalIndexRootDir: idxDir },
      (p, c) => cas.write(p, c, null),
    )
    const topology = { ...baseTopo, dshHome: customDshHome }
    const lioraPaths = topology.ensureAgentScaffold('liora')
    cas.write(
      lioraPaths.itemFiles.facts_and_prefs,
      '# Facts & Preferences\n\n- 安全校验测试条目 <!-- id:m_sec0000001 src:manual since:2026-11-20 -->\n',
    )

    // Invalid paths (relative, empty, NUL/control chars)
    const invalidPaths = [
      '',
      '   ',
      './relative-bundle',
      'relative-bundle',
      `${join(root, 'bad')}\0null`,
      `${join(root, 'bad')}\nnewline`,
      ...(process.platform === 'win32' ? ['C:relative-drive'] : []),
    ]
    for (const p of invalidPaths) {
      expectErrorCode(() => exportMemoryBundle(topology, 'liora', p), 'APSIS_PATH_INVALID', 400)
      expectErrorCode(
        () => importIsomorphicBundle(topology, cas, p, 'liora', { mode: 'replace' }),
        'APSIS_PATH_INVALID',
        400,
      )
    }

    // Forbidden paths (~/.dsh, device prefixes, UNC, trailing dot/space, self-overlap equal/inside/ancestor)
    const forbiddenPaths = [
      join(homedir(), '.dsh'),
      join(homedir(), '.dsh', 'bundle-escape'),
      customDshHome,
      join(customDshHome, 'sub-bundle'),
      memDir,
      join(memDir, 'nested-export'),
      dirname(memDir), // ancestor of memoryRootDir
      idxDir,
      join(idxDir, 'nested'),
      root, // ancestor of both memoryRootDir and dshHome
      '\\\\?\\C:\\apsis-forbidden-device',
      '\\\\.\\C:\\apsis-forbidden-device',
      '\\??\\C:\\apsis-forbidden-nt',
      '\\\\localhost\\C$\\apsis-loopback',
      '\\\\fileserver\\share\\apsis-unc',
      join(root, 'traildot.', 'bundle'),
      join(root, 'trailspace ', 'bundle'),
    ]
    for (const p of forbiddenPaths) {
      expectErrorCode(() => exportMemoryBundle(topology, 'liora', p), 'APSIS_PATH_FORBIDDEN', 400)
      expectErrorCode(
        () => importIsomorphicBundle(topology, cas, p, 'liora', { mode: 'replace' }),
        'APSIS_PATH_FORBIDDEN',
        400,
      )
    }

    // sourceAgentId traversal & invalid slug rejection
    const validBundle = join(root, 'valid-bundle')
    exportMemoryBundle(topology, 'liora', validBundle)
    for (const badSlug of ['../escape', '../../shared', 'a/b', 'CON', '']) {
      expectErrorCode(
        () =>
          importIsomorphicBundle(topology, cas, validBundle, 'liora', {
            mode: 'replace',
            sourceAgentId: badSlug,
          }),
        'APSIS_MEMORY_BAD_REQUEST',
        400,
      )
    }

    // Export destination that is an existing regular file
    const existingFile = join(root, 'not-a-dir.txt')
    writeFileSync(existingFile, 'hello', 'utf8')
    expectErrorCode(
      () => exportMemoryBundle(topology, 'liora', existingFile),
      'APSIS_PATH_INVALID',
      400,
    )
  })

  it('refuses symlink/junction escapes on export destination, export source, import source root, and inside import bundles', () => {
    const root = makeSandbox('symlinks')
    const cas = new CasFileStore()
    const memDir = join(root, 'memory')
    const idxDir = join(root, 'cache-index')
    const topology = createMemoryTopology(
      { memoryRootDir: memDir, externalIndexRootDir: idxDir },
      (p, c) => cas.write(p, c, null),
    )
    const lioraPaths = topology.ensureAgentScaffold('liora')
    cas.write(
      lioraPaths.itemFiles.facts_and_prefs,
      '# Facts & Preferences\n\n- 原始条目 <!-- id:m_symorig001 src:manual since:2026-11-20 -->\n',
    )

    const outsideSecretDir = join(root, 'outside-secret')
    mkdirSync(outsideSecretDir, { recursive: true })
    writeFileSync(
      join(outsideSecretDir, 'facts_and_prefs.md'),
      '# Facts & Preferences\n\n- 外部敏感泄露内容 <!-- id:m_leaked0001 src:manual since:2026-11-20 -->\n',
      'utf8',
    )

    // 1. Export into a junction destination (direct and nested under junction ancestor)
    const destJunction = join(root, 'dest-junction')
    createDirLink(outsideSecretDir, destJunction)
    expectErrorCode(
      () => exportMemoryBundle(topology, 'liora', destJunction, { overwrite: true }),
      'APSIS_PATH_FORBIDDEN',
      400,
    )
    expectErrorCode(
      () => exportMemoryBundle(topology, 'liora', join(destJunction, 'child-export')),
      'APSIS_PATH_FORBIDDEN',
      400,
    )

    // 2. Export into real directory whose `shared` subdir is a junction (`overwrite: true`)
    const destWithInnerJunction = join(root, 'dest-inner-junction')
    mkdirSync(destWithInnerJunction, { recursive: true })
    createDirLink(outsideSecretDir, join(destWithInnerJunction, 'shared'))
    expectErrorCode(
      () => exportMemoryBundle(topology, 'liora', destWithInnerJunction, { overwrite: true }),
      'APSIS_PATH_FORBIDDEN',
      400,
    )
    expect(existsSync(join(outsideSecretDir, 'facts.md'))).toBe(false)

    // 3. Import from a junctioned sourceBundleDir (direct and nested under junction ancestor)
    const realBundle = join(root, 'real-bundle')
    exportMemoryBundle(topology, 'liora', realBundle)
    const srcJunction = join(root, 'src-junction')
    createDirLink(realBundle, srcJunction)
    expectErrorCode(
      () => importIsomorphicBundle(topology, cas, srcJunction, 'liora', { mode: 'replace' }),
      'APSIS_PATH_FORBIDDEN',
      400,
    )

    // 4. Import from a bundle containing a symlinked/junctioned `items` directory pointing outside
    const poisonedBundle = join(root, 'poisoned-bundle')
    mkdirSync(join(poisonedBundle, 'agents', 'liora'), { recursive: true })
    createDirLink(outsideSecretDir, join(poisonedBundle, 'agents', 'liora', 'items'))
    expectErrorCode(
      () => importIsomorphicBundle(topology, cas, poisonedBundle, 'liora', { mode: 'replace' }),
      'APSIS_PATH_FORBIDDEN',
      400,
    )
    // Live memory untouched!
    expect(cas.read(lioraPaths.itemFiles.facts_and_prefs).content).toContain('m_symorig001')
    expect(cas.read(lioraPaths.itemFiles.facts_and_prefs).content).not.toContain('m_leaked0001')

    // 5. Export when live memory contains a symlinked/junctioned subdirectory
    rmSync(lioraPaths.itemsDir, { recursive: true, force: true })
    createDirLink(outsideSecretDir, lioraPaths.itemsDir)
    const cleanDest = join(root, 'clean-dest-never-written')
    expectErrorCode(
      () => exportMemoryBundle(topology, 'liora', cleanDest),
      'APSIS_MEMORY_PERMISSION_DENIED',
      403,
    )
    expect(existsSync(cleanDest)).toBe(false)
  })

  it('enforces export non-empty 409 vs overwrite: true, allowlist filtering, bounds, and non-destructive 400 on invalid/empty import bundles', () => {
    const root = makeSandbox('conflicts-and-invalid')
    const cas = new CasFileStore()
    const topology = createMemoryTopology(
      { memoryRootDir: join(root, 'memory'), externalIndexRootDir: join(root, 'cache-index') },
      (p, c) => cas.write(p, c, null),
    )
    const lioraPaths = topology.ensureAgentScaffold('liora')
    const originalShared =
      '# Shared Facts\n\n- 绝不能被非法导入误删的共享事实 <!-- id:m_keep_shared src:manual since:2026-11-20 -->\n'
    const originalFacts =
      '# Facts & Preferences\n\n- 绝不能被非法导入误删的个体记忆 <!-- id:m_keep_agent src:manual since:2026-11-20 -->\n'
    cas.write(topology.sharedFactsFile, originalShared)
    cas.write(lioraPaths.itemFiles.facts_and_prefs, originalFacts)

    // 1. Export into existing EMPTY dir succeeds even with overwrite: false
    const emptyDest = join(root, 'existing-empty-dest')
    mkdirSync(emptyDest, { recursive: true })
    const firstExport = exportMemoryBundle(topology, 'liora', emptyDest)
    expect(firstExport.exportedFiles.length).toBeGreaterThan(0)

    // 2. Re-export into same non-empty dir without overwrite throws 409 ExportTargetNotEmptyError
    const conflictErr = expectErrorCode(
      () => exportMemoryBundle(topology, 'liora', emptyDest),
      'APSIS_MEMORY_EXPORT_TARGET_NOT_EMPTY',
      409,
    )
    expect(conflictErr).toBeInstanceOf(ExportTargetNotEmptyError)

    // 3. Re-export with overwrite: true succeeds
    const secondExport = exportMemoryBundle(topology, 'liora', emptyDest, { overwrite: true })
    expect(secondExport.exportedFiles).toEqual(firstExport.exportedFiles)

    // 4. Invalid/empty/missing/non-allowlisted import bundle with mode: 'replace' + includeShared: true
    //    MUST throw 400 InvalidMemoryBundleError and leave BOTH shared/ and agent files 100% untouched!
    const missingDir = join(root, 'does-not-exist')
    const emptyBundleDir = join(root, 'empty-bundle')
    mkdirSync(emptyBundleDir, { recursive: true })
    const junkBundleDir = join(root, 'junk-bundle')
    mkdirSync(join(junkBundleDir, 'agents', 'liora', 'unknown_dir'), { recursive: true })
    mkdirSync(join(junkBundleDir, 'shared'), { recursive: true })
    writeFileSync(join(junkBundleDir, 'README.md'), '# Not a memory bundle\n', 'utf8')
    writeFileSync(join(junkBundleDir, 'agents', 'liora', 'evil.md'), 'evil', 'utf8')
    writeFileSync(join(junkBundleDir, 'agents', 'liora', 'unknown_dir', 'x.md'), 'bad', 'utf8')
    writeFileSync(join(junkBundleDir, 'shared', 'other.md'), 'not allowed', 'utf8')
    const fileAsBundle = join(root, 'file-as-bundle.md')
    writeFileSync(fileAsBundle, '# file\n', 'utf8')

    for (const badSrc of [missingDir, emptyBundleDir, junkBundleDir, fileAsBundle]) {
      const err = expectErrorCode(
        () =>
          importIsomorphicBundle(topology, cas, badSrc, 'liora', {
            mode: 'replace',
            includeShared: true,
          }),
        'APSIS_MEMORY_INVALID_BUNDLE',
        400,
      )
      expect(err).toBeInstanceOf(InvalidMemoryBundleError)
    }

    // Requested sourceAgentId not present in bundle also fails BEFORE touching live files
    expectErrorCode(
      () =>
        importIsomorphicBundle(topology, cas, emptyDest, 'liora', {
          mode: 'replace',
          includeShared: true,
          sourceAgentId: 'nonexistent',
        }),
      'APSIS_MEMORY_INVALID_BUNDLE',
      400,
    )

    // Verify oversized file (> 2 MiB) rejected before touching live files
    const hugeBundle = join(root, 'huge-bundle')
    mkdirSync(join(hugeBundle, 'agents', 'liora', 'items'), { recursive: true })
    writeFileSync(
      join(hugeBundle, 'agents', 'liora', 'items', 'facts_and_prefs.md'),
      'x'.repeat(2 * 1024 * 1024 + 64),
      'utf8',
    )
    expectErrorCode(
      () =>
        importIsomorphicBundle(topology, cas, hugeBundle, 'liora', {
          mode: 'replace',
          includeShared: true,
        }),
      'APSIS_MEMORY_INVALID_BUNDLE',
      400,
    )

    // Verify excessive depth (> 6) rejected before touching live files
    const deepBundle = join(root, 'deep-bundle')
    mkdirSync(
      join(deepBundle, 'agents', 'liora', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'),
      { recursive: true },
    )
    writeFileSync(
      join(deepBundle, 'agents', 'liora', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'leaf.md'),
      'deep',
      'utf8',
    )
    expectErrorCode(
      () =>
        importIsomorphicBundle(topology, cas, deepBundle, 'liora', {
          mode: 'replace',
          includeShared: true,
        }),
      'APSIS_MEMORY_INVALID_BUNDLE',
      400,
    )

    // Confirm ZERO live files were modified or wiped and ZERO pre-import snapshots were created
    expect(cas.read(topology.sharedFactsFile).content).toBe(originalShared)
    expect(cas.read(lioraPaths.itemFiles.facts_and_prefs).content).toBe(originalFacts)
    const snapEntries = existsSync(lioraPaths.snapshotsDir)
      ? readdirSync(lioraPaths.snapshotsDir).filter(n => n.startsWith('pre-import-'))
      : []
    expect(snapEntries).toEqual([])

    // 5. Mixed bundle: allowlisted files imported, non-allowlisted files silently skipped
    const mixedBundle = join(root, 'mixed-bundle')
    mkdirSync(join(mixedBundle, 'agents', 'liora', 'items'), { recursive: true })
    mkdirSync(join(mixedBundle, 'agents', 'liora', 'cognition', 'relations'), { recursive: true })
    mkdirSync(join(mixedBundle, 'agents', 'liora', 'extra'), { recursive: true })
    mkdirSync(join(mixedBundle, 'shared'), { recursive: true })
    writeFileSync(
      join(mixedBundle, 'agents', 'liora', 'items', 'facts_and_prefs.md'),
      '# Facts & Preferences\n\n- 合法导入记忆 <!-- id:m_allowed001 src:manual since:2026-11-20 -->\n',
      'utf8',
    )
    writeFileSync(
      join(mixedBundle, 'agents', 'liora', 'cognition', 'relations', 'friend.md'),
      '# Friend\n\nAllowed relation card.\n',
      'utf8',
    )
    writeFileSync(join(mixedBundle, 'agents', 'liora', 'evil.md'), 'should be ignored', 'utf8')
    writeFileSync(join(mixedBundle, 'agents', 'liora', 'extra', 'rogue.md'), 'should be ignored', 'utf8')
    writeFileSync(join(mixedBundle, 'shared', 'other.md'), 'should be ignored', 'utf8')

    const mixedRes = importIsomorphicBundle(topology, cas, mixedBundle, 'liora', {
      mode: 'replace',
      includeShared: true,
    })
    expect(mixedRes.importedFiles).toEqual([
      'agents/liora/cognition/relations/friend.md',
      'agents/liora/items/facts_and_prefs.md',
    ])
    expect(existsSync(join(lioraPaths.agentDir, 'evil.md'))).toBe(false)
    expect(existsSync(join(lioraPaths.agentDir, 'extra', 'rogue.md'))).toBe(false)
    expect(existsSync(join(topology.sharedDir, 'other.md'))).toBe(false)
    // Because `mixedBundle/shared` had NO valid allowlisted shared files, live `shared/facts.md` was NOT cleared!
    expect(cas.read(topology.sharedFactsFile).content).toBe(originalShared)
  })

  it('exposes export_bundle and import_bundle over POST /api/apsis/memory/actions with 200/400/409 mapping, scheduler serialization, index/snapshot refresh, and client bridge', async () => {
    const enabledRef = { value: true }
    const host = await bootMemoryHttpHost({ label: 'http-e2e', enabledRef })
    const extRoot = makeSandbox('http-ext')
    try {
      const memSvc = host.ctx.apsisMemory
      const enqueueSpy = vi.spyOn(host.ctx.apsisCoreInfra, 'enqueueTask')

      // Seed initial memories via HTTP remember_item
      const r1 = await host.postAction({
        action: 'remember_item',
        text: '星回项目导出导入测试核心事实 Alpha',
        category: 'facts_and_prefs',
      })
      expect(r1.status).toBe(200)
      const r2 = await host.postAction({
        action: 'remember_item',
        text: '全局共享架构事实 Beta',
        category: 'shared_facts',
      })
      expect(r2.status).toBe(200)

      // 1. Export bundle via HTTP -> 200
      const exportDir = join(extRoot, 'bundle-http')
      const expRes = await host.postAction<ExportMemoryBundleResult>({
        action: 'export_bundle',
        destinationDir: exportDir,
      })
      expect(expRes.status).toBe(200)
      expect(expRes.body.ok).toBe(true)
      expect(expRes.body.result?.exportedFiles).toContain('agents/liora/items/facts_and_prefs.md')
      expect(expRes.body.result?.exportedFiles).toContain('shared/facts.md')

      // 2. Re-export without overwrite -> 409 APSIS_MEMORY_EXPORT_TARGET_NOT_EMPTY
      const expConflict = await host.postAction({
        action: 'export_bundle',
        destinationDir: exportDir,
      })
      expect(expConflict.status).toBe(409)
      expect(expConflict.body.code).toBe('APSIS_MEMORY_EXPORT_TARGET_NOT_EMPTY')

      // 3. Re-export with overwrite: true -> 200
      const expOverwrite = await host.postAction<ExportMemoryBundleResult>({
        action: 'export_bundle',
        destinationDir: exportDir,
        overwrite: true,
      })
      expect(expOverwrite.status).toBe(200)
      expect(expOverwrite.body.ok).toBe(true)

      // 4. Invalid / forbidden paths over HTTP -> 400 (never 500!)
      const relErr = await host.postAction({
        action: 'export_bundle',
        destinationDir: './relative-nope',
      })
      expect(relErr.status).toBe(400)
      expect(relErr.body.code).toBe('APSIS_PATH_INVALID')

      const overlapErr = await host.postAction({
        action: 'export_bundle',
        destinationDir: join(host.root, 'memory', 'sub'),
      })
      expect(overlapErr.status).toBe(400)
      expect(overlapErr.body.code).toBe('APSIS_PATH_FORBIDDEN')

      const dshErr = await host.postAction({
        action: 'import_bundle',
        sourceBundleDir: join(homedir(), '.dsh', 'bundle'),
        mode: 'replace',
      })
      expect(dshErr.status).toBe(400)
      expect(dshErr.body.code).toBe('APSIS_PATH_FORBIDDEN')

      // 5. Import into non-empty target without mode -> 409 APSIS_MEMORY_IMPORT_TARGET_NOT_EMPTY
      const impConflict = await host.postAction({
        action: 'import_bundle',
        sourceBundleDir: exportDir,
      })
      expect(impConflict.status).toBe(409)
      expect(impConflict.body.code).toBe('APSIS_MEMORY_IMPORT_TARGET_NOT_EMPTY')

      // 6. Invalid/empty bundle over HTTP -> 400 APSIS_MEMORY_INVALID_BUNDLE
      const emptyDir = join(extRoot, 'empty-dir')
      mkdirSync(emptyDir, { recursive: true })
      const impInvalid = await host.postAction({
        action: 'import_bundle',
        sourceBundleDir: emptyDir,
        mode: 'replace',
        includeShared: true,
      })
      expect(impInvalid.status).toBe(400)
      expect(impInvalid.body.code).toBe('APSIS_MEMORY_INVALID_BUNDLE')

      // 7. Ambiguous multi-agent bundle -> 400 APSIS_MEMORY_AMBIGUOUS_BUNDLE_AGENT with availableSlugs!
      const multiSharedDir = join(extRoot, 'multi-agent-bundle')
      mkdirSync(join(multiSharedDir, 'agents', 'clair', 'items'), { recursive: true })
      mkdirSync(join(multiSharedDir, 'agents', 'liora', 'items'), { recursive: true })
      mkdirSync(join(multiSharedDir, 'shared'), { recursive: true })
      writeFileSync(
        join(multiSharedDir, 'agents', 'clair', 'items', 'facts_and_prefs.md'),
        '# Facts & Preferences\n\n- 多角色包澄澄记忆 Gamma <!-- id:m_multi_clair src:manual since:2026-11-21 -->\n',
        'utf8',
      )
      writeFileSync(
        join(multiSharedDir, 'agents', 'liora', 'items', 'facts_and_prefs.md'),
        '# Facts & Preferences\n\n- 多角色包洛洛记忆 Delta <!-- id:m_multi_liora src:manual since:2026-11-21 -->\n',
        'utf8',
      )
      writeFileSync(
        join(multiSharedDir, 'shared', 'facts.md'),
        '# Shared Facts\n\n- 多角色包全新共享事实 Epsilon <!-- id:m_multi_shared src:manual since:2026-11-21 -->\n',
        'utf8',
      )

      const ambRes = await host.postAction({
        action: 'import_bundle',
        agentId: 'nova',
        sourceBundleDir: multiSharedDir,
        mode: 'replace',
      })
      expect(ambRes.status).toBe(400)
      expect(ambRes.body.code).toBe('APSIS_MEMORY_AMBIGUOUS_BUNDLE_AGENT')
      expect(ambRes.body.availableSlugs).toEqual(['clair', 'liora'])
      expect(ambRes.body.error).toContain('clair, liora')

      // 8. sourceAgentId traversal over HTTP -> 400
      const travRes = await host.postAction({
        action: 'import_bundle',
        sourceBundleDir: multiSharedDir,
        sourceAgentId: '../escape',
        mode: 'replace',
      })
      expect(travRes.status).toBe(400)
      expect(travRes.body.code).toBe('APSIS_MEMORY_BAD_REQUEST')

      // 9. Successful import_bundle with includeShared: true -> serialized in coreInfra.enqueueTask + SQLite/snapshot/SSE refreshed!
      enqueueSpy.mockClear()
      host.publishedTopics.length = 0
      const impOk = await host.postAction<ImportIsomorphicResult>({
        action: 'import_bundle',
        agentId: 'liora',
        sourceBundleDir: multiSharedDir,
        sourceAgentId: 'clair',
        mode: 'replace',
        includeShared: true,
      })
      expect(impOk.status).toBe(200)
      expect(impOk.body.ok).toBe(true)
      expect(impOk.body.result?.importedFiles).toContain('agents/liora/items/facts_and_prefs.md')
      expect(impOk.body.result?.importedFiles).toContain('shared/facts.md')

      // Verified serialized via coreInfra.enqueueTask with scopeKey: 'apsis-memory:import'
      expect(enqueueSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          priority: 'high',
          preemptible: false,
          scopeKey: 'apsis-memory:import',
        }),
      )

      // Verified SQLite search immediately reflects imported facts & shared facts, and SSE topic published
      expect(host.publishedTopics).toContain('memory')
      const searchImported = await host.postAction<MemorySearchResult>({
        action: 'search_memory',
        query: 'Gamma',
        includeShared: true,
        bypassGreetingShortCircuit: true,
      })
      expect(searchImported.status).toBe(200)
      expect(searchImported.body.result?.hits.some(h => h.itemId === 'm_multi_clair')).toBe(true)

      const searchShared = await host.postAction<MemorySearchResult>({
        action: 'search_memory',
        query: 'Epsilon',
        includeShared: true,
        bypassGreetingShortCircuit: true,
      })
      expect(searchShared.status).toBe(200)
      expect(searchShared.body.result?.hits.some(h => h.itemId === 'm_multi_shared')).toBe(true)

      const snap = (await host.getSnapshotHttp()).body
      expect(snap.agents.liora?.indexStats.activeItemCount).toBeGreaterThanOrEqual(1)
      expect(snap.agents.liora?.indexStats.sharedFactCount).toBe(1)

      // 10. Memory disabled guard: import_bundle rejected with 409, while export_bundle remains allowed
      enabledRef.value = false
      const disabledImp = await host.postAction({
        action: 'import_bundle',
        sourceBundleDir: multiSharedDir,
        sourceAgentId: 'liora',
        mode: 'replace',
      })
      expect(disabledImp.status).toBe(409)
      expect(disabledImp.body.code).toBe('APSIS_MEMORY_CONFLICT')

      const disabledExportDir = join(extRoot, 'bundle-while-disabled')
      const disabledExp = await host.postAction<ExportMemoryBundleResult>({
        action: 'export_bundle',
        destinationDir: disabledExportDir,
      })
      expect(disabledExp.status).toBe(200)
      expect(disabledExp.body.result?.exportedFiles.length).toBeGreaterThan(0)
      enabledRef.value = true

      // 11. Client bridge (`ApsisMemoryClientService`) exportBundle (read-only) & importBundle (mutating -> refreshes snapshot)
      const clientCtx = new Context()
      const refreshCalls: string[] = []
      const fakeUpstreamStore = {
        getSnapshot: () => memSvc.getSnapshot(),
        subscribe: () => () => {},
      }
      clientCtx.provide('slots' as never, {
        provideRoot: () => {},
        inject: () => () => {},
        register: () => () => {},
      } as never)
      clientCtx.provide('locale' as never, {
        register: () => () => {},
        bind: () => (k: string) => k,
      } as never)
      clientCtx.provide('configForms' as never, {
        get: () => ({
          subscribe: () => () => {},
          getSnapshot: () => ({ value: {} }),
          set: async () => {},
        }),
      } as never)
      clientCtx.provide('apsisCoreInfraClient' as never, {
        topicStore: () => fakeUpstreamStore,
        refresh: async (topic?: string) => {
          refreshCalls.push(topic ?? 'all')
        },
      } as never)

      const origFetch = globalThis.fetch
      vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        const fullUrl = url.startsWith('http') ? url : `${host.baseUrl}${url}`
        const headers = new Headers(init?.headers)
        headers.set('x-apsis-token', 'test-ok')
        return origFetch(fullUrl, { ...init, headers })
      })

      const disposeClient = ApsisMemoryClient.apply(clientCtx)
      try {
        const memClient = clientCtx.apsisMemoryClient
        const clientExportDir = join(extRoot, 'client-export')
        const cExp = await memClient.exportBundle({ destinationDir: clientExportDir })
        expect(cExp.exportedFiles.length).toBeGreaterThan(0)
        // export_bundle is READ_ONLY_ACTIONS -> must NOT call refresh()
        expect(refreshCalls).toEqual([])

        // Ambiguous import error exposes code, statusCode, and availableSlugs on thrown Error
        let ambClientErr: (Error & { code?: string; statusCode?: number; availableSlugs?: readonly string[] }) | undefined
        try {
          await memClient.importBundle({
            agentId: 'nova',
            sourceBundleDir: multiSharedDir,
            mode: 'replace',
          })
        } catch (err) {
          ambClientErr = err as Error & {
            code?: string
            statusCode?: number
            availableSlugs?: readonly string[]
          }
        }
        expect(ambClientErr?.code).toBe('APSIS_MEMORY_AMBIGUOUS_BUNDLE_AGENT')
        expect(ambClientErr?.statusCode).toBe(400)
        expect(ambClientErr?.availableSlugs).toEqual(['clair', 'liora'])

        // Successful importBundle IS mutating -> calls refresh('memory')
        const cImp = await memClient.importBundle({
          agentId: 'liora',
          sourceBundleDir: multiSharedDir,
          sourceAgentId: 'liora',
          mode: 'replace',
        })
        expect(cImp.importedFiles).toContain('agents/liora/items/facts_and_prefs.md')
        expect(refreshCalls).toEqual(['memory'])
      } finally {
        disposeClient()
      }
    } finally {
      await host.dispose()
    }
  })

  it('[P1-04 & P2-07] rejects ..foo child directories inside protected roots and splits backslashes only on win32', () => {
    const root = makeSandbox('dotdot-and-posix-split')
    const cas = new CasFileStore()
    const customDshHome = join(root, 'custom-dsh')
    const memDir = join(root, 'workspace', 'memory')
    const idxDir = join(root, 'workspace', 'index')
    mkdirSync(join(customDshHome, '..foo'), { recursive: true })
    mkdirSync(join(memDir, '..foo'), { recursive: true })

    const baseTopo = createMemoryTopology(
      { memoryRootDir: memDir, externalIndexRootDir: idxDir },
      (p, c) => cas.write(p, c, null),
    )
    const topology = { ...baseTopo, dshHome: customDshHome }
    const liora = topology.ensureAgentScaffold('liora')
    cas.write(
      liora.itemFiles.facts_and_prefs,
      '# Facts & Preferences\n\n- 校验 dotdot 子目录拦截 <!-- id:m_dotdot0001 src:manual since:2026-11-22 -->\n',
    )

    for (const trapDir of [
      join(customDshHome, '..foo'),
      join(customDshHome, '..foo', 'nested-bundle'),
      join(memDir, '..foo'),
      join(homedir(), '.dsh', '..foo'),
    ]) {
      expectErrorCode(
        () => exportMemoryBundle(topology, 'liora', trapDir),
        'APSIS_PATH_FORBIDDEN',
        400,
      )
      expectErrorCode(
        () => importIsomorphicBundle(topology, cas, trapDir, 'liora', { mode: 'replace' }),
        'APSIS_PATH_FORBIDDEN',
        400,
      )
    }

    // P2-07: POSIX keeps literal backslashes inside directory names; Windows splits both `/` and `\`
    expect(splitNativePathSegments('tmp/dir\\with\\slash/bundle', 'linux')).toEqual([
      'tmp',
      'dir\\with\\slash',
      'bundle',
    ])
    expect(splitNativePathSegments('tmp/dir\\with\\slash/bundle', 'darwin')).toEqual([
      'tmp',
      'dir\\with\\slash',
      'bundle',
    ])
    expect(splitNativePathSegments('tmp\\dir\\with/slash', 'win32')).toEqual([
      'tmp',
      'dir',
      'with',
      'slash',
    ])
  })

  it('[P1-01] detects non-empty HANDOFF, inbox, cognition, archive, and tombstones before replace and always snapshots them', () => {
    const root = makeSandbox('non-empty-coverage')
    const srcCas = new CasFileStore()
    const srcTopo = createMemoryTopology(
      { memoryRootDir: join(root, 'src-mem'), externalIndexRootDir: join(root, 'src-idx') },
      (p, c) => srcCas.write(p, c, null),
    )
    const srcLiora = srcTopo.ensureAgentScaffold('liora')
    srcCas.write(
      srcLiora.itemFiles.facts_and_prefs,
      '# Facts & Preferences\n\n- 导入源条目 <!-- id:m_p101_src01 src:manual since:2026-11-22 -->\n',
    )
    srcCas.write(
      srcTopo.sharedFactsFile,
      '# Shared Facts\n\n- 共享源条目 <!-- id:m_p101_sh01 src:manual since:2026-11-22 -->\n',
    )
    const bundleDir = join(root, 'bundle')
    exportMemoryBundle(srcTopo, 'liora', bundleDir)

    const cases: readonly {
      readonly label: string
      readonly seed: (
        topo: ReturnType<typeof createMemoryTopology>,
        cas: CasFileStore,
        agent: ReturnType<ReturnType<typeof createMemoryTopology>['forAgent']>,
      ) => string
      readonly includeShared?: boolean
    }[] = [
      {
        label: 'handoff-only',
        seed: (_t, c, a) => {
          c.write(a.handoffFile, '# Multi-Session Handoff\n\n## s_only\nExisting handoff data.\n')
          return 'agent/HANDOFF.md'
        },
      },
      {
        label: 'inbox-quick-notes-only',
        seed: (_t, c, a) => {
          c.write(a.quickNotesFile, '# Quick Inbox Notes\n\n- 待整理笔记内容\n')
          return 'agent/inbox/quick_notes.md'
        },
      },
      {
        label: 'cognition-self-only',
        seed: (_t, c, a) => {
          c.write(a.selfCognitionFile, '# Self Cognition\n\n独处时的自我沉淀。\n')
          return 'agent/cognition/self.md'
        },
      },
      {
        label: 'cognition-relations-only',
        seed: (_t, c, a) => {
          const relFile = join(a.relationsDir, 'clair.md')
          c.write(relFile, '# Clair\n\n并肩协作的伙伴。\n')
          return 'agent/cognition/relations/clair.md'
        },
      },
      {
        label: 'items-archive-only',
        seed: (_t, c, a) => {
          const archFile = join(a.archiveDir, '2025.md')
          c.write(archFile, '# Archive\n\n- 归档历史记忆 <!-- id:m_arch00001 src:manual since:2025-11-01 -->\n')
          return 'agent/items/archive/2025.md'
        },
      },
      {
        label: 'agent-tombstone-only',
        seed: (_t, c, a) => {
          c.write(
            a.forgottenFile,
            '{"tombstoneId":"tb_only","itemId":"m_deleted","srcAnchors":[],"tokenFingerprint":["secret"],"createdAt":"2026-11-22T00:00:00Z"}\n',
          )
          return 'agent/.forgotten.jsonl'
        },
      },
      {
        label: 'shared-tombstone-only',
        includeShared: true,
        seed: (t, c) => {
          c.write(
            t.sharedForgottenFile,
            '{"tombstoneId":"tb_shonly","itemId":"m_shdel","srcAnchors":[],"tokenFingerprint":["shared"],"createdAt":"2026-11-22T00:00:00Z"}\n',
          )
          return 'shared/.forgotten.jsonl'
        },
      },
    ]

    for (const tc of cases) {
      const caseRoot = join(root, tc.label)
      const dstCas = new CasFileStore()
      const dstTopo = createMemoryTopology(
        { memoryRootDir: join(caseRoot, 'mem'), externalIndexRootDir: join(caseRoot, 'idx') },
        (p, c) => dstCas.write(p, c, null),
      )
      const dstAgent = dstTopo.ensureAgentScaffold('liora')
      const expectedBackupRel = tc.seed(dstTopo, dstCas, dstAgent)

      // 1. Omitting `mode` MUST throw ImportTargetNotEmptyError (never silently replace!)
      expect(() =>
        importIsomorphicBundle(dstTopo, dstCas, bundleDir, 'liora', {
          includeShared: tc.includeShared ?? false,
        }),
      ).toThrow(ImportTargetNotEmptyError)

      // 2. Explicit `mode: 'replace'` MUST create `.snapshots/pre-import-*` preserving the seeded file!
      const replaced = importIsomorphicBundle(dstTopo, dstCas, bundleDir, 'liora', {
        mode: 'replace',
        includeShared: tc.includeShared ?? false,
      })
      expect(replaced.snapshotDir).not.toBeNull()
      expect(existsSync(join(replaced.snapshotDir!, ...expectedBackupRel.split('/')))).toBe(true)
    }
  })

  it('[P1-02] pre-flight read failure leaves live memory untouched; post-snapshot write failure attaches snapshotDir and surfaces it in HTTP/client errors', async () => {
    const root = makeSandbox('preflight-and-snapshot-recovery')
    const cas = new CasFileStore()
    const topo = createMemoryTopology(
      { memoryRootDir: join(root, 'mem'), externalIndexRootDir: join(root, 'idx') },
      (p, c) => cas.write(p, c, null),
    )
    const liora = topo.ensureAgentScaffold('liora')
    const origFacts =
      '# Facts & Preferences\n\n- 绝不能被半截清空的原始记忆 <!-- id:m_intact0001 src:manual since:2026-11-22 -->\n'
    cas.write(liora.itemFiles.facts_and_prefs, origFacts)

    // 1. Pre-flight read failure (source bundle with a readable file + a second file that throws EACCES on read):
    //    `CasFileStore.write` and `clearPlaintextTreeForReplace` must NEVER run!
    const badReadBundle = join(root, 'bad-read-bundle')
    mkdirSync(join(badReadBundle, 'agents', 'liora', 'items'), { recursive: true })
    writeFileSync(
      join(badReadBundle, 'agents', 'liora', 'CORE.md'),
      '# Core Memory Snapshot\n\nValid core.\n',
      'utf8',
    )
    const failingSrcFile = join(badReadBundle, 'agents', 'liora', 'items', 'facts_and_prefs.md')
    writeFileSync(
      failingSrcFile,
      '# Facts & Preferences\n\n- 新条目 <!-- id:m_new000001 src:manual since:2026-11-22 -->\n',
      'utf8',
    )

    // Simulate unreadable file via oversized file check? Even better: test post-snapshot write failure directly AND
    // pre-flight read failure by deleting/corrupting via a second file exceeding limit after first valid file!
    writeFileSync(
      join(badReadBundle, 'agents', 'liora', 'items', 'experiences.md'),
      'x'.repeat(MAX_BUNDLE_FILE_BYTES + 16),
      'utf8',
    )
    expectErrorCode(
      () => importIsomorphicBundle(topo, cas, badReadBundle, 'liora', { mode: 'replace' }),
      'APSIS_MEMORY_INVALID_BUNDLE',
      400,
    )
    // Live memory untouched and zero snapshots created!
    expect(cas.read(liora.itemFiles.facts_and_prefs).content).toBe(origFacts)
    expect(readdirSync(liora.snapshotsDir).filter(n => n.startsWith('pre-import-'))).toEqual([])

    // 2. Post-snapshot write failure: remove the oversized file so pre-flight passes, then fail `cas.write` mid-apply
    rmSync(join(badReadBundle, 'agents', 'liora', 'items', 'experiences.md'), { force: true })
    const origWrite = cas.write.bind(cas)
    let writeCalls = 0
    const writeSpy = vi.spyOn(cas, 'write').mockImplementation((...args) => {
      writeCalls += 1
      if (writeCalls === 2) {
        throw Object.assign(new Error('Simulated ENOSPC disk full during import'), {
          code: 'ENOSPC',
        })
      }
      return origWrite(...args)
    })

    let caughtWriteErr: (Error & { snapshotDir?: string }) | undefined
    try {
      importIsomorphicBundle(topo, cas, badReadBundle, 'liora', { mode: 'replace' })
    } catch (err) {
      caughtWriteErr = err as Error & { snapshotDir?: string }
    } finally {
      writeSpy.mockRestore()
    }
    expect(caughtWriteErr).toBeDefined()
    expect(caughtWriteErr?.message).toContain('Simulated ENOSPC')
    expect(typeof caughtWriteErr?.snapshotDir).toBe('string')
    expect(existsSync(join(caughtWriteErr!.snapshotDir!, 'agent', 'items', 'facts_and_prefs.md'))).toBe(true)

    // 3. HTTP sse-bridge.ts surfaces `snapshotDir` in JSON error payload when a write fails after snapshot!
    const host = await bootMemoryHttpHost({ label: 'p102-http-snapshot-err' })
    try {
      await host.postAction({
        action: 'remember_item',
        text: 'HTTP 快照恢复原始记忆条目',
        category: 'facts_and_prefs',
      })
      const hostCas = host.ctx.apsisMemory.cas
      const realHostWrite = hostCas.write.bind(hostCas)
      let hostWrites = 0
      const hostSpy = vi.spyOn(hostCas, 'write').mockImplementation((...args) => {
        hostWrites += 1
        if (hostWrites === 2) {
          throw new Error('Disk full mid-HTTP-import')
        }
        return realHostWrite(...args)
      })
      try {
        const resp = await host.postAction({
          action: 'import_bundle',
          sourceBundleDir: badReadBundle,
          mode: 'replace',
        })
        expect(resp.status).toBe(500)
        expect(resp.body.ok).toBe(false)
        const snapDir = (resp.body as { snapshotDir?: unknown }).snapshotDir
        expect(typeof snapDir).toBe('string')
        expect(existsSync(snapDir as string)).toBe(true)
      } finally {
        hostSpy.mockRestore()
      }
    } finally {
      await host.dispose()
    }
  })

  it('[P1-03] blocks symlinked/junctioned target subdirectories BEFORE ensureAgentScaffold writes outside memory root', () => {
    const root = makeSandbox('target-subdir-symlinks')
    const bundleDir = join(root, 'bundle')
    mkdirSync(join(bundleDir, 'agents', 'liora', 'items'), { recursive: true })
    mkdirSync(join(bundleDir, 'shared'), { recursive: true })
    writeFileSync(
      join(bundleDir, 'agents', 'liora', 'items', 'facts_and_prefs.md'),
      '# Facts & Preferences\n\n- 正常导入条目 <!-- id:m_p103_ok01 src:manual since:2026-11-22 -->\n',
      'utf8',
    )
    writeFileSync(
      join(bundleDir, 'shared', 'facts.md'),
      '# Shared Facts\n\n- 正常共享条目 <!-- id:m_p103_sh01 src:manual since:2026-11-22 -->\n',
      'utf8',
    )

    for (const subcase of ['cognition', 'items', 'inbox', '.snapshots', 'shared'] as const) {
      const caseRoot = join(root, `sub-${subcase.replace('.', 'dot')}`)
      const outsideTrap = join(caseRoot, 'outside-trap')
      const memDir = join(caseRoot, 'memory')
      const idxDir = join(caseRoot, 'index')
      mkdirSync(outsideTrap, { recursive: true })
      mkdirSync(join(memDir, 'agents', 'liora'), { recursive: true })

      const linkPath =
        subcase === 'shared'
          ? join(memDir, 'shared')
          : join(memDir, 'agents', 'liora', subcase)
      createDirLink(outsideTrap, linkPath)

      const cas = new CasFileStore()
      const topo = createMemoryTopology(
        { memoryRootDir: memDir, externalIndexRootDir: idxDir },
        (p, c) => cas.write(p, c, null),
      )

      expectErrorCode(
        () =>
          importIsomorphicBundle(topo, cas, bundleDir, 'liora', {
            mode: 'replace',
            includeShared: subcase === 'shared',
          }),
        'APSIS_MEMORY_PERMISSION_DENIED',
        403,
      )

      // Zero directories or template files were created inside `outsideTrap`!
      expect(readdirSync(outsideTrap)).toEqual([])
    }
  })

  it('[P1-05] enforces forgotten tombstones across merge import (agent + shared) and strips live-session recalls immediately', async () => {
    const root = makeSandbox('tombstone-enforcement')
    const cas = new CasFileStore()
    const topo = createMemoryTopology(
      { memoryRootDir: join(root, 'mem'), externalIndexRootDir: join(root, 'idx') },
      (p, c) => cas.write(p, c, null),
    )
    const liora = topo.ensureAgentScaffold('liora')
    // Local agent already forgot `m_local_dead`, and currently has `m_local_kill_by_bundle` + `m_local_keep`
    cas.write(
      liora.forgottenFile,
      '{"tombstoneId":"tb_local1","itemId":"m_local_dead","srcAnchors":[],"tokenFingerprint":["oldsecret"],"createdAt":"2026-11-21T00:00:00Z"}\n',
    )
    cas.write(
      liora.itemFiles.facts_and_prefs,
      [
        '# Facts & Preferences',
        '',
        '- 保留的本地记忆 <!-- id:m_local_keep src:manual since:2026-11-20 -->',
        '- 将被新导入墓碑清除的本地记忆 <!-- id:m_local_kill_by_bundle src:manual since:2026-11-20 -->',
        '',
      ].join('\n'),
    )
    // Shared already forgot `m_shared_dead`
    cas.write(
      topo.sharedForgottenFile,
      '{"tombstoneId":"tb_shdead","itemId":"m_shared_dead","srcAnchors":[],"tokenFingerprint":["shsecret"],"createdAt":"2026-11-21T00:00:00Z"}\n',
    )
    cas.write(
      topo.sharedFactsFile,
      '# Shared Facts\n\n- 保留的共享事实 <!-- id:m_shared_keep src:manual since:2026-11-20 -->\n',
    )

    // Old backup bundle attempts to re-introduce `m_local_dead` and `m_shared_dead`,
    // carries a valid new item `m_bundle_alive`, AND carries a tombstone for `m_local_kill_by_bundle`!
    const bundleDir = join(root, 'old-backup')
    mkdirSync(join(bundleDir, 'agents', 'liora', 'items'), { recursive: true })
    mkdirSync(join(bundleDir, 'shared'), { recursive: true })
    writeFileSync(
      join(bundleDir, 'agents', 'liora', 'items', 'facts_and_prefs.md'),
      [
        '# Facts & Preferences',
        '',
        '- 不该复活的已遗忘旧记忆 <!-- id:m_local_dead src:manual since:2026-11-10 -->',
        '- 合法合并进来的新记忆 <!-- id:m_bundle_alive src:manual since:2026-11-22 -->',
        '',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(
      join(bundleDir, 'agents', 'liora', '.forgotten.jsonl'),
      '{"tombstoneId":"tb_bundle1","itemId":"m_local_kill_by_bundle","srcAnchors":[],"tokenFingerprint":["killme"],"createdAt":"2026-11-22T00:00:00Z"}\n',
      'utf8',
    )
    writeFileSync(
      join(bundleDir, 'shared', 'facts.md'),
      [
        '# Shared Facts',
        '',
        '- 不该复活的共享已遗忘条目 <!-- id:m_shared_dead src:manual since:2026-11-10 -->',
        '- 合法的新共享事实 <!-- id:m_shared_alive src:manual since:2026-11-22 -->',
        '',
      ].join('\n'),
      'utf8',
    )

    const merged = importIsomorphicBundle(topo, cas, bundleDir, 'liora', {
      mode: 'merge',
      includeShared: true,
    })
    expect(merged.modeUsed).toBe('merge')
    const mergedAgentFacts = cas.read(liora.itemFiles.facts_and_prefs).content
    expect(mergedAgentFacts).toContain('m_local_keep')
    expect(mergedAgentFacts).toContain('m_bundle_alive')
    expect(mergedAgentFacts).not.toContain('m_local_dead')
    expect(mergedAgentFacts).not.toContain('m_local_kill_by_bundle')

    const mergedSharedFacts = cas.read(topo.sharedFactsFile).content
    expect(mergedSharedFacts).toContain('m_shared_keep')
    expect(mergedSharedFacts).toContain('m_shared_alive')
    expect(mergedSharedFacts).not.toContain('m_shared_dead')

    // Live host `import_bundle` refreshes `purgedItemIds` and immediately redacts live-session recalls!
    const host = await bootMemoryHttpHost({ label: 'p105-live-session-purge' })
    try {
      const appendedEvents: Array<{ type: string; data: unknown; meta: unknown }> = []
      const fakeLiveSession = {
        id: 's_live_tombstone_test',
        surface: { nodes: [5] },
        snapshotEvents: () => [
          {
            seq: 5,
            type: 'user/message',
            data: {
              id: 'msg_recall_5',
              role: 'user',
              source: {
                kind: 'apsis:memory-recall',
                form: 'recall',
                itemIds: ['m_local_kill_by_bundle'],
              },
              content: [
                {
                  type: 'text',
                  text: '<apsis-memory-recall>\n- [m_local_kill_by_bundle] 将被清除的召回内容\n</apsis-memory-recall>',
                },
              ],
            },
          },
        ],
        append: (type: string, data: unknown, meta: unknown) => {
          appendedEvents.push({ type, data, meta })
        },
      }
      host.ctx.provide('sessions' as never, {
        list: () => [fakeLiveSession],
        get: () => fakeLiveSession,
      } as never)

      const impRes = await host.postAction<ImportIsomorphicResult>({
        action: 'import_bundle',
        agentId: 'liora',
        sourceBundleDir: bundleDir,
        mode: 'merge',
        includeShared: true,
      })
      expect(impRes.status).toBe(200)
      // Open live session immediately received a replace-redaction event for the tombstoned recall node!
      expect(appendedEvents.length).toBeGreaterThanOrEqual(1)
      expect(appendedEvents[0]?.type).toBe('developer/message')
      expect(JSON.stringify(appendedEvents[0])).toContain('apsis:memory-recall-redacted')
    } finally {
      await host.dispose()
    }
  })

  it('[P1-06] preserves handwritten un-IDd Markdown bullet items during merge into both fresh and populated agents', () => {
    const root = makeSandbox('handwritten-bullets')
    const bundleDir = join(root, 'handwritten-bundle')
    mkdirSync(join(bundleDir, 'agents', 'liora', 'items'), { recursive: true })
    mkdirSync(join(bundleDir, 'shared'), { recursive: true })
    writeFileSync(
      join(bundleDir, 'agents', 'liora', 'items', 'facts_and_prefs.md'),
      [
        '# Facts & Preferences',
        '',
        '- 手写条目一：喜欢雨夜喝热美式',
        '- 手写条目二：偏爱极简留白构图',
        '- 带标签条目三：主力编辑器是 VS Code <!-- id:m_tagged0001 src:manual since:2026-11-22 -->',
        '',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(
      join(bundleDir, 'shared', 'facts.md'),
      '# Shared Facts\n\n- 共享手写事实：工作区根目录在 D 盘\n',
      'utf8',
    )

    // 1. Fresh agent (only empty scaffold headers) with `mode: 'merge'`
    const freshCas = new CasFileStore()
    const freshTopo = createMemoryTopology(
      { memoryRootDir: join(root, 'fresh-mem'), externalIndexRootDir: join(root, 'fresh-idx') },
      (p, c) => freshCas.write(p, c, null),
    )
    freshTopo.ensureAgentScaffold('liora')
    const freshRes = importIsomorphicBundle(freshTopo, freshCas, bundleDir, 'liora', {
      mode: 'merge',
      includeShared: true,
    })
    expect(freshRes.importedFiles).toContain('agents/liora/items/facts_and_prefs.md')
    expect(freshRes.importedFiles).toContain('shared/facts.md')
    const freshContent = freshCas.read(freshTopo.forAgent('liora').itemFiles.facts_and_prefs).content
    expect(freshContent).toContain('手写条目一：喜欢雨夜喝热美式')
    expect(freshContent).toContain('手写条目二：偏爱极简留白构图')
    expect(freshContent).toContain('m_tagged0001')
    expect(freshCas.read(freshTopo.sharedFactsFile).content).toContain('共享手写事实：工作区根目录在 D 盘')

    // 2. Populated agent (existing tagged + existing handwritten bullet matching item 1) with `mode: 'merge'`
    const popCas = new CasFileStore()
    const popTopo = createMemoryTopology(
      { memoryRootDir: join(root, 'pop-mem'), externalIndexRootDir: join(root, 'pop-idx') },
      (p, c) => popCas.write(p, c, null),
    )
    const popLiora = popTopo.ensureAgentScaffold('liora')
    popCas.write(
      popLiora.itemFiles.facts_and_prefs,
      [
        '# Facts & Preferences',
        '',
        '- 原有本地条目 <!-- id:m_pop_old01 src:manual since:2026-11-18 -->',
        '- 手写条目一：喜欢雨夜喝热美式',
        '',
      ].join('\n'),
    )
    importIsomorphicBundle(popTopo, popCas, bundleDir, 'liora', { mode: 'merge' })
    const popContent = popCas.read(popLiora.itemFiles.facts_and_prefs).content
    expect(popContent).toContain('m_pop_old01')
    expect(popContent).toContain('手写条目一：喜欢雨夜喝热美式')
    expect(popContent).toContain('手写条目二：偏爱极简留白构图')
    expect(popContent).toContain('m_tagged0001')
    // Re-merging identical handwritten item deduplicates cleanly (only 1 occurrence!)
    expect(popContent.match(/手写条目一：喜欢雨夜喝热美式/g)).toHaveLength(1)
  })

  it('[P1-07] overwrite: true removes stale managed files in dest/shared and dest/agents/<agentId> while preserving sibling agents', () => {
    const root = makeSandbox('overwrite-stale-cleanup')
    const cas = new CasFileStore()
    const topo = createMemoryTopology(
      { memoryRootDir: join(root, 'mem'), externalIndexRootDir: join(root, 'idx') },
      (p, c) => cas.write(p, c, null),
    )
    const liora = topo.ensureAgentScaffold('liora')
    const clair = topo.ensureAgentScaffold('clair')
    cas.write(
      topo.sharedFactsFile,
      '# Shared Facts\n\n- 共享事实 v1 <!-- id:m_shv1 src:manual since:2026-11-20 -->\n',
    )
    cas.write(
      topo.sharedForgottenFile,
      '{"tombstoneId":"tb_stale_sh","srcAnchors":[],"tokenFingerprint":["old"],"createdAt":"2026-11-20T00:00:00Z"}\n',
    )
    cas.write(
      join(liora.journalDir, '2026-11-18.md'),
      '# 2026-11-18\n\n即将删除的旧日记。 <!-- src:manual -->\n',
    )
    cas.write(
      join(liora.relationsDir, 'old_contact.md'),
      '# Old Contact\n\n即将删除的关系卡。\n',
    )
    cas.write(
      clair.itemFiles.facts_and_prefs,
      '# Facts & Preferences\n\n- 澄澄必须被完整保留的兄弟目录记忆 <!-- id:m_clair_sib1 src:manual since:2026-11-20 -->\n',
    )

    const bundleDir = join(root, 'multi-export')
    exportMemoryBundle(topo, 'liora', bundleDir)
    exportMemoryBundle(topo, 'clair', bundleDir, { overwrite: true })
    expect(existsSync(join(bundleDir, 'agents', 'liora', 'journal', '2026-11-18.md'))).toBe(true)
    expect(existsSync(join(bundleDir, 'agents', 'liora', 'cognition', 'relations', 'old_contact.md'))).toBe(true)
    expect(existsSync(join(bundleDir, 'shared', '.forgotten.jsonl'))).toBe(true)
    expect(existsSync(join(bundleDir, 'agents', 'clair', 'items', 'facts_and_prefs.md'))).toBe(true)

    // Now delete stale files from live `liora` and `shared`, then re-export `liora` with `overwrite: true`
    rmSync(join(liora.journalDir, '2026-11-18.md'), { force: true })
    rmSync(join(liora.relationsDir, 'old_contact.md'), { force: true })
    rmSync(topo.sharedForgottenFile, { force: true })

    exportMemoryBundle(topo, 'liora', bundleDir, { overwrite: true })

    // Stale managed files under `shared/` and `agents/liora/` MUST be removed
    expect(existsSync(join(bundleDir, 'agents', 'liora', 'journal', '2026-11-18.md'))).toBe(false)
    expect(existsSync(join(bundleDir, 'agents', 'liora', 'cognition', 'relations', 'old_contact.md'))).toBe(false)
    expect(existsSync(join(bundleDir, 'shared', '.forgotten.jsonl'))).toBe(false)
    // Sibling `agents/clair/` MUST be strictly preserved untouched!
    expect(
      readFileSync(join(bundleDir, 'agents', 'clair', 'items', 'facts_and_prefs.md'), 'utf8'),
    ).toContain('m_clair_sib1')
  })

  it('[P1-08 & P2-08] enforces symmetric export/import limits and fails fast on empty-directory bombs', () => {
    const root = makeSandbox('symmetric-limits-and-dir-bomb')
    const cas = new CasFileStore()
    const topo = createMemoryTopology(
      { memoryRootDir: join(root, 'mem'), externalIndexRootDir: join(root, 'idx') },
      (p, c) => cas.write(p, c, null),
    )
    const liora = topo.ensureAgentScaffold('liora')

    // 1. P1-08: Oversized source file (> MAX_BUNDLE_FILE_BYTES) rejected by exportMemoryBundle BEFORE creating dest
    writeFileSync(
      liora.itemFiles.facts_and_prefs,
      'x'.repeat(MAX_BUNDLE_FILE_BYTES + 64),
      'utf8',
    )
    const neverCreatedDest = join(root, 'export-oversized-dest')
    expectErrorCode(
      () => exportMemoryBundle(topo, 'liora', neverCreatedDest),
      'APSIS_MEMORY_INVALID_BUNDLE',
      400,
    )
    expect(existsSync(neverCreatedDest)).toBe(false)

    // Restore normal file size
    cas.write(
      liora.itemFiles.facts_and_prefs,
      '# Facts & Preferences\n\n- 正常条目 <!-- id:m_ok_norm01 src:manual since:2026-11-22 -->\n',
    )

    // 2. P2-08: Empty-directory bomb (> MAX_BUNDLE_SCAN_DIRS) fails fast on import!
    const dirBombBundle = join(root, 'dir-bomb-bundle')
    const bombAgentDir = join(dirBombBundle, 'agents', 'liora')
    mkdirSync(join(bombAgentDir, 'items'), { recursive: true })
    writeFileSync(
      join(bombAgentDir, 'items', 'facts_and_prefs.md'),
      '# Facts & Preferences\n\n- 炸弹包条目 <!-- id:m_bomb0001 src:manual since:2026-11-22 -->\n',
      'utf8',
    )
    for (let i = 0; i < MAX_BUNDLE_SCAN_DIRS + 10; i += 1) {
      mkdirSync(join(bombAgentDir, `empty_${String(i)}`), { recursive: true })
    }
    expectErrorCode(
      () => importIsomorphicBundle(topo, cas, dirBombBundle, 'liora', { mode: 'replace' }),
      'APSIS_MEMORY_INVALID_BUNDLE',
      400,
    )
    // Live memory untouched
    expect(cas.read(liora.itemFiles.facts_and_prefs).content).toContain('m_ok_norm01')

    // 3. P1-08 symmetry: excessive directory count in live source also rejected by exportMemoryBundle!
    const bombMemRoot = join(root, 'bomb-live-mem')
    const bombCas = new CasFileStore()
    const bombTopo = createMemoryTopology(
      { memoryRootDir: bombMemRoot, externalIndexRootDir: join(root, 'bomb-live-idx') },
      (p, c) => bombCas.write(p, c, null),
    )
    const bombAgent = bombTopo.ensureAgentScaffold('liora')
    for (let i = 0; i < MAX_BUNDLE_SCAN_DIRS + 5; i += 1) {
      mkdirSync(join(bombAgent.agentDir, `d_${String(i)}`), { recursive: true })
    }
    const bombExportDest = join(root, 'bomb-export-never-created')
    expectErrorCode(
      () => exportMemoryBundle(bombTopo, 'liora', bombExportDest),
      'APSIS_MEMORY_INVALID_BUNDLE',
      400,
    )
    expect(existsSync(bombExportDest)).toBe(false)
  })

  it('[P1-09] cancels queued import_bundle on memory plugin hot-unload without mutating disk or spawning workers', async () => {
    const root = makeSandbox('p109-hot-unload')
    const ctx = new Context()
    const memRoot = join(root, 'memory')
    const idxRoot = join(root, 'cache', 'memory-index')

    ctx.plugin(ApsisCoreInfra, {
      storageDir: join(root, 'infra'),
      yieldCooldownMs: 0,
      maxConcurrentTasks: 1,
    })

    const memFork = ctx.plugin(child => {
      ApsisMemory.apply(child, {
        memoryRootDir: memRoot,
        externalIndexRootDir: idxRoot,
        externalModelsCacheDir: join(root, 'cache', 'models'),
        externalTraceLogFile: join(root, 'logs', 'memory-trace.jsonl'),
        defaultAgentId: 'liora',
        enabled: true,
        autoDreamOnIdle: false,
        embedding: { mode: 'disabled' },
      })
    })

    await sleep(80)

    try {
      const memSvc = ctx.apsisMemory
      const origFacts =
        '# Facts & Preferences\n\n- 热卸载前原始记忆 <!-- id:m_p109_orig src:manual since:2026-11-22 -->\n'
      memSvc.cas.write(memSvc.topology.forAgent('liora').itemFiles.facts_and_prefs, origFacts)

      const extBundle = join(root, 'ext-bundle')
      mkdirSync(join(extBundle, 'agents', 'liora', 'items'), { recursive: true })
      writeFileSync(
        join(extBundle, 'agents', 'liora', 'items', 'facts_and_prefs.md'),
        '# Facts & Preferences\n\n- 绝不能被已卸载实例写入的记忆 <!-- id:m_p109_zombie src:manual since:2026-11-22 -->\n',
        'utf8',
      )

      // Block the single-slot scheduler queue in `coreInfra` so `importBundle` stays queued
      let releaseBlocker!: () => void
      let blockerStarted!: () => void
      const blockerStartedPromise = new Promise<void>(r => {
        blockerStarted = r
      })
      const blockerHandle = ctx.apsisCoreInfra.enqueueTask({
        kind: 'test:blocker',
        label: 'Hold queue slot',
        scopeKey: 'test:blocker',
        priority: 'high',
        preemptible: false,
        async run() {
          blockerStarted()
          await new Promise<void>(r => {
            releaseBlocker = r
          })
          return 'unblocked'
        },
      })
      await blockerStartedPromise

      const reconcileSpy = vi.spyOn(MemoryIndexWorkerClient.prototype, 'reconcileFromPlaintext')
      reconcileSpy.mockClear()

      // Queue importBundle behind blocker and attach rejection handler immediately so synchronous
      // cancellation during `memFork.dispose()` never triggers an unhandled rejection warning.
      const importOutcome = memSvc
        .importBundle(extBundle, 'liora', { mode: 'replace' })
        .then(
          value => ({ ok: true as const, value }),
          error => ({ ok: false as const, error }),
        )

      // Hot-unload ONLY the memory plugin while `coreInfra` remains alive!
      await memFork.dispose()
      expect(memSvc.isDisposed).toBe(true)

      // Release blocker so scheduler drains
      releaseBlocker()
      await blockerHandle.result

      // Queued import MUST have been cancelled/rejected, disk untouched, zero worker reconcile calls!
      const outcome = await importOutcome
      expect(outcome.ok).toBe(false)
      expect(
        readFileSync(memSvc.topology.forAgent('liora').itemFiles.facts_and_prefs, 'utf8'),
      ).toContain('m_p109_orig')
      expect(
        readFileSync(memSvc.topology.forAgent('liora').itemFiles.facts_and_prefs, 'utf8'),
      ).not.toContain('m_p109_zombie')
      expect(reconcileSpy).not.toHaveBeenCalled()

      // Subsequent direct call on disposed service also rejects immediately with zero disk mutation
      await expect(
        memSvc.importBundle(extBundle, 'liora', { mode: 'replace' }),
      ).rejects.toThrow(/disposed/i)
      expect(reconcileSpy).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('[P2-01] isolates per-agent SQLite reconcile errors so remaining agents still reconcile and committed import result is returned', async () => {
    const host = await bootMemoryHttpHost({ label: 'p201-partial-reconcile' })
    const extRoot = makeSandbox('p201-ext')
    try {
      const memSvc = host.ctx.apsisMemory
      // Seed two known agents (`clair` and `liora`)
      memSvc.topology.ensureAgentScaffold('clair')
      memSvc.topology.ensureAgentScaffold('liora')

      const bundleDir = join(extRoot, 'shared-and-liora')
      mkdirSync(join(bundleDir, 'agents', 'liora', 'items'), { recursive: true })
      mkdirSync(join(bundleDir, 'shared'), { recursive: true })
      writeFileSync(
        join(bundleDir, 'agents', 'liora', 'items', 'facts_and_prefs.md'),
        '# Facts & Preferences\n\n- 洛洛导入成功条目 P201_LIORA_OK <!-- id:m_p201_liora src:manual since:2026-11-22 -->\n',
        'utf8',
      )
      writeFileSync(
        join(bundleDir, 'shared', 'facts.md'),
        '# Shared Facts\n\n- 共享导入成功条目 P201_SHARED_OK <!-- id:m_p201_shared src:manual since:2026-11-22 -->\n',
        'utf8',
      )

      // Fail SQLite reconcile ONLY for `clair` (alphabetically first!), while allowing `liora` to succeed
      const origReconcile = MemoryIndexWorkerClient.prototype.reconcileFromPlaintext
      const spy = vi
        .spyOn(MemoryIndexWorkerClient.prototype, 'reconcileFromPlaintext')
        .mockImplementation(async function (this: MemoryIndexWorkerClient, ...args) {
          if ((this as unknown as { agentId?: string }).agentId === 'clair') {
            throw new Error('Simulated SQLITE_CORRUPT on clair index')
          }
          return origReconcile.apply(this, args)
        })

      let impRes: ImportIsomorphicResult
      try {
        impRes = await memSvc.importBundle(bundleDir, 'liora', {
          mode: 'replace',
          includeShared: true,
        })
      } finally {
        spy.mockRestore()
      }

      // Committed plaintext result MUST be returned intact along with structured `reconcileErrors`
      expect(impRes.modeUsed).toBe('replace')
      expect(impRes.importedFiles).toContain('agents/liora/items/facts_and_prefs.md')
      expect(impRes.importedFiles).toContain('shared/facts.md')
      expect(impRes.reconcileErrors).toEqual([
        {
          agentId: 'clair',
          message: 'Simulated SQLITE_CORRUPT on clair index',
        },
      ])

      // And `liora` WAS still reconciled despite `clair` failing first!
      const searchRes = await memSvc.searchMemoryItems({
        agentId: 'liora',
        query: 'P201_LIORA_OK',
        includeShared: true,
        bypassGreetingShortCircuit: true,
      })
      expect(searchRes.hits.some(h => h.itemId === 'm_p201_liora')).toBe(true)
      const sharedSearch = await memSvc.searchMemoryItems({
        agentId: 'liora',
        query: 'P201_SHARED_OK',
        includeShared: true,
        bypassGreetingShortCircuit: true,
      })
      expect(sharedSearch.hits.some(h => h.itemId === 'm_p201_shared')).toBe(true)
    } finally {
      await host.dispose()
    }
  })
})
