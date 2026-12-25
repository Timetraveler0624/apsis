import { EventEmitter } from 'node:events'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import type { WebResourceRoute, WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  APSIS_ARTIFACT_RUNTIME_ALLOWLIST,
  APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX,
  APSIS_ARTIFACT_SAVE_ROUTE_PATH,
  apply as applyUiShell,
  createApsisArtifactRuntimesResource,
  mountArtifactSaveWebRoute,
  normalizeArtifactRelativePath,
  resolveSessionWorkspaceRoot,
  saveArtifactToWorkspace,
} from '../src/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgDir = resolve(__dirname, '..')
const libRuntimesDir = join(pkgDir, 'lib', 'artifact-runtimes')

function makeMockRequest(url: string, method = 'GET'): Request {
  return { url, method } as unknown as Request
}

interface CapturedHttpResponse {
  statusCode: number
  headers: Record<string, string>
  bodyText: string
  json: Record<string, unknown> | null
}

async function invokeNodeRouteHandler(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
  options: {
    readonly method?: string
    readonly contentType?: string
    readonly body?: string
    readonly contentLength?: string
    readonly headers?: Record<string, string>
  } = {},
): Promise<CapturedHttpResponse> {
  const req = new EventEmitter() as IncomingMessage & {
    method: string
    headers: Record<string, string>
    resume: () => void
  }
  req.method = options.method ?? 'POST'
  req.headers = {
    ...(options.contentType !== undefined ? { 'content-type': options.contentType } : {}),
    ...(options.contentLength !== undefined ? { 'content-length': options.contentLength } : {}),
    ...(options.headers ?? {}),
  }
  req.resume = () => {}

  let statusCode = 200
  let headers: Record<string, string> = {}
  const chunks: Buffer[] = []
  let endedResolve: () => void = () => {}
  const endedPromise = new Promise<void>((resolveEnd) => {
    endedResolve = resolveEnd
  })

  const res = {
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code
      headers = Object.fromEntries(
        Object.entries(hdrs ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
      )
      return res
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'))
      }
      endedResolve()
      return res
    },
  } as unknown as ServerResponse

  const handlerPromise = Promise.resolve(handler(req, res))
  queueMicrotask(() => {
    if (options.body !== undefined) {
      req.emit('data', Buffer.from(options.body, 'utf8'))
    }
    req.emit('end')
  })

  await Promise.all([handlerPromise, endedPromise])
  const bodyText = Buffer.concat(chunks).toString('utf8')
  let json: Record<string, unknown> | null = null
  try {
    json = JSON.parse(bodyText) as Record<string, unknown>
  } catch {
    json = null
  }
  return { statusCode, headers, bodyText, json }
}

describe('Step 5C offline artifact runtimes & /apsis-artifact-runtimes route', () => {
  let tempRoot: string
  let runtimesDir: string
  let outsideSecret: string

  beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'apsis-artifact-runtimes-test-'))
    runtimesDir = join(tempRoot, 'runtimes')
    outsideSecret = join(tempRoot, 'mermaid.min.js')
    mkdirSync(runtimesDir, { recursive: true })
    for (const file of APSIS_ARTIFACT_RUNTIME_ALLOWLIST) {
      writeFileSync(join(runtimesDir, file), `/* mock ${file} */\n`, 'utf8')
    }
    writeFileSync(join(runtimesDir, 'manifest.json'), '{"files":[]}', 'utf8')
    writeFileSync(join(runtimesDir, 'evil.js'), 'alert(1)', 'utf8')
    writeFileSync(outsideSecret, 'SECRET_OUTSIDE', 'utf8')
  })

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('prepares all 4 offline runtimes in lib/artifact-runtimes, exposes React 19 + single-instance ReactDOM + ApsisSucrase in browser VM', () => {
    expect(existsSync(join(libRuntimesDir, 'manifest.json'))).toBe(true)
    const manifest = JSON.parse(readFileSync(join(libRuntimesDir, 'manifest.json'), 'utf8')) as {
      routePrefix: string
      totalFiles: number
      files: Array<{ file: string; bytes: number }>
    }
    expect(manifest.routePrefix).toBe(APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX)
    expect(manifest.totalFiles).toBe(4)

    for (const file of APSIS_ARTIFACT_RUNTIME_ALLOWLIST) {
      const fullPath = join(libRuntimesDir, file)
      expect(existsSync(fullPath), `Missing built runtime ${file}`).toBe(true)
      expect(readFileSync(fullPath).byteLength).toBeGreaterThan(100)
    }

    const reactCode = readFileSync(join(libRuntimesDir, 'react.production.min.js'), 'utf8')
    const reactDomCode = readFileSync(join(libRuntimesDir, 'react-dom.production.min.js'), 'utf8')
    const sucraseCode = readFileSync(join(libRuntimesDir, 'sucrase.min.js'), 'utf8')

    // ReactDOM bundle MUST externalize `react` to global `React` (zero duplicate React instance!)
    const missingReactSandbox: Record<string, unknown> = {}
    missingReactSandbox.globalThis = missingReactSandbox
    missingReactSandbox.window = missingReactSandbox
    expect(() => vm.runInNewContext(reactDomCode, missingReactSandbox)).toThrow(/window\.React/)

    const browserSandbox: Record<string, unknown> = {}
    browserSandbox.globalThis = browserSandbox
    browserSandbox.window = browserSandbox
    browserSandbox.self = browserSandbox
    vm.runInNewContext(reactCode, browserSandbox)
    vm.runInNewContext(reactDomCode, browserSandbox)
    vm.runInNewContext(sucraseCode, browserSandbox)

    const ReactGlobal = browserSandbox.React as {
      version: string
      createElement: unknown
      useState: unknown
      Fragment: unknown
      Component: unknown
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { T: unknown }
    }
    const ReactDomGlobal = browserSandbox.ReactDOM as {
      version: string
      createRoot: unknown
      hydrateRoot: unknown
      createPortal: unknown
      flushSync: (fn: () => void) => void
    }
    expect(ReactGlobal.version).toMatch(/^19\./)
    expect(typeof ReactGlobal.createElement).toBe('function')
    expect(typeof ReactGlobal.useState).toBe('function')
    expect(typeof ReactGlobal.Component).toBe('function')
    expect(ReactGlobal.Fragment).toBeDefined()
    expect(ReactDomGlobal.version).toMatch(/^19\./)
    expect(typeof ReactDomGlobal.createRoot).toBe('function')
    expect(typeof ReactDomGlobal.hydrateRoot).toBe('function')
    expect(typeof ReactDomGlobal.createPortal).toBe('function')
    expect(typeof ReactDomGlobal.flushSync).toBe('function')

    // Prove ReactDOM directly operates on window.React's shared client internals (single React invariant)
    const internals = ReactGlobal.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    expect(internals).toBeDefined()
    const sentinel = { marker: 'single-react' }
    internals!.T = sentinel
    let insideFlush: unknown = 'unread'
    ReactDomGlobal.flushSync(() => {
      insideFlush = internals!.T
    })
    expect(insideFlush).toBeNull()
    expect(internals!.T).toBe(sentinel)

    const apsisSucrase = browserSandbox.ApsisSucrase as {
      transform: (code: string, opts: Record<string, unknown>) => { code: string }
    }
    expect(typeof apsisSucrase?.transform).toBe('function')
    const out = apsisSucrase.transform(
      'export default function Card({ title }: { title: string }) { return <h1>{title}</h1>; }',
      { transforms: ['typescript', 'jsx', 'imports'], jsxRuntime: 'classic' },
    )
    expect(out.code).toContain('React.createElement')
    expect(out.code).not.toContain(': { title: string }')
  })

  it('[B-P0-01] keeps mermaid.min.js ELK-free, bundles verbatim LICENSE/NOTICE texts for every inlined package, and fails closed when a package lacks license text', async () => {
    const scriptMod = (await import('../scripts/prepare-artifact-runtimes.mjs')) as {
      assertNoForbiddenElkRuntime: (filePath: string) => void
      collectPackageLicenseDocuments: (pkg: {
        name: string
        version: string
        license: string
        rootDir: string
        author?: string
        fontCopyright?: string
        bundles?: string[]
      }) => { documents: Array<{ kind: string; content: string }>; copyrightSummary: string }
    }

    const mermaidFile = join(libRuntimesDir, 'mermaid.min.js')
    expect(() => scriptMod.assertNoForbiddenElkRuntime(mermaidFile)).not.toThrow()
    const mermaidCode = readFileSync(mermaidFile, 'utf8')
    expect(mermaidCode).not.toMatch(/org\.eclipse\.elk|elk-worker|elk\.bundled/i)

    const compiledLicensesPath = join(pkgDir, 'LICENSES', 'BUNDLED_THIRD_PARTY_LICENSES.txt')
    const pkgNoticesPath = join(pkgDir, 'THIRD_PARTY_NOTICES.md')
    const repoNoticesPath = resolve(pkgDir, '..', '..', 'THIRD_PARTY_NOTICES.md')
    expect(existsSync(compiledLicensesPath)).toBe(true)
    expect(existsSync(pkgNoticesPath)).toBe(true)
    expect(existsSync(repoNoticesPath)).toBe(true)

    const compiledText = readFileSync(compiledLicensesPath, 'utf8')
    const pkgNoticesText = readFileSync(pkgNoticesPath, 'utf8')
    const repoNoticesText = readFileSync(repoNoticesPath, 'utf8')

    // Every inlined third-party dependency (Mermaid sub-deps, ReactDOM scheduler, Sucrase deps,
    // client libs, and fonts) MUST carry full verbatim license/attribution text in LICENSES/.
    const requiredMarkers: ReadonlyArray<readonly [string, string]> = [
      ['dayjs@', 'iamkun'],
      ['katex@', 'Khan Academy'],
      ['cytoscape@', 'The Cytoscape Consortium'],
      ['d3-delaunay@', 'Observable, Inc.'],
      ['dagre-d3-es@', 'Chris Pettitt'],
      ['es-toolkit@', 'Viva Republica'],
      ['scheduler@', 'Meta Platforms'],
      ['ts-interface-checker@', 'Apache License'],
      ['lines-and-columns@', 'Brian Donovan'],
      ['@jridgewell/trace-mapping@', 'Justin Ridgewell'],
      ['lucide-react@', 'Cole Bemis'],
      ['metal-fx@', 'Paper Design, Inc.'],
      ['cn-fontsource-lxgw-wen-kai-screen@', 'LXGW'],
    ]
    for (const [pkgPrefix, holder] of requiredMarkers) {
      expect(compiledText, `Missing package ${pkgPrefix} in BUNDLED_THIRD_PARTY_LICENSES.txt`).toContain(pkgPrefix)
      expect(compiledText, `Missing copyright holder "${holder}" in BUNDLED_THIRD_PARTY_LICENSES.txt`).toContain(holder)
    }

    expect(pkgNoticesText).toContain('BUNDLED_THIRD_PARTY_LICENSES.txt')
    expect(pkgNoticesText).toContain('iamkun')
    expect(pkgNoticesText).toContain('Khan Academy')
    expect(pkgNoticesText).toContain('The Cytoscape Consortium')
    expect(pkgNoticesText).toContain('scheduler')
    expect(pkgNoticesText).toContain('ts-interface-checker')
    expect(repoNoticesText).toContain('BUNDLED_THIRD_PARTY_LICENSES.txt')
    expect(repoNoticesText).toContain('ts-interface-checker')
    expect(repoNoticesText).toContain('iamkun')
    expect(repoNoticesText).toContain('Khan Academy')
    expect(repoNoticesText).toContain('The Cytoscape Consortium')

    // Fail-closed build gate: a bundled package without any LICENSE/LICENCE/COPYING file MUST throw
    const missingLicDir = mkdtempSync(join(tmpdir(), 'apsis-missing-license-pkg-'))
    try {
      writeFileSync(
        join(missingLicDir, 'package.json'),
        JSON.stringify({ name: 'unlicensed-dep', version: '1.0.0', license: 'MIT' }),
        'utf8',
      )
      expect(() =>
        scriptMod.collectPackageLicenseDocuments({
          name: 'unlicensed-dep',
          version: '1.0.0',
          license: 'MIT',
          rootDir: missingLicDir,
        }),
      ).toThrow(/Missing LICENSE\/LICENCE\/COPYING text/i)

      // Empty LICENSE file MUST also fail closed
      writeFileSync(join(missingLicDir, 'LICENSE'), '   \n', 'utf8')
      expect(() =>
        scriptMod.collectPackageLicenseDocuments({
          name: 'unlicensed-dep',
          version: '1.0.0',
          license: 'MIT',
          rootDir: missingLicDir,
        }),
      ).toThrow(/Empty license file/i)
    } finally {
      rmSync(missingLicDir, { recursive: true, force: true })
    }
  })

  it('serves all allowlisted runtimes with must-revalidate Cache-Control, SHA-256 ETag, 304, and HEAD', async () => {
    const manifestSha = 'a'.repeat(64)
    writeFileSync(
      join(runtimesDir, 'manifest.json'),
      JSON.stringify({
        files: [{ file: 'mermaid.min.js', sha256: manifestSha }],
      }),
      'utf8',
    )
    const resource = createApsisArtifactRuntimesResource(runtimesDir)

    for (const file of APSIS_ARTIFACT_RUNTIME_ALLOWLIST) {
      const getRes = await resource(
        new Request(`http://127.0.0.1:4200${APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX}/${file}`),
      )
      expect(getRes.status).toBe(200)
      expect(getRes.headers.get('content-type')).toBe('application/javascript; charset=utf-8')
      expect(getRes.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate')
      expect(getRes.headers.get('x-content-type-options')).toBe('nosniff')
      const etag = getRes.headers.get('etag')
      expect(etag).toMatch(/^"[0-9a-f]{32}"$/)
      if (file === 'mermaid.min.js') {
        expect(etag).toBe(`"${manifestSha.slice(0, 32)}"`)
      }
      expect(await getRes.text()).toContain(file)

      const res304 = await resource(
        new Request(`http://127.0.0.1:4200${APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX}/${file}`, {
          headers: { 'if-none-match': etag! },
        }),
      )
      expect(res304.status).toBe(304)
      expect(res304.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate')
      expect(res304.headers.get('etag')).toBe(etag)
      expect((await res304.arrayBuffer()).byteLength).toBe(0)

      const headRes = await resource(
        new Request(`http://127.0.0.1:4200${APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX}/${file}`, {
          method: 'HEAD',
        }),
      )
      expect(headRes.status).toBe(200)
      expect(headRes.headers.get('etag')).toBe(etag)
      expect((await headRes.arrayBuffer()).byteLength).toBe(0)
    }
  })

  it('strictly blocks non-allowlisted files, traversal, nested paths, symlink escapes, and POST', async () => {
    const resource = createApsisArtifactRuntimesResource(runtimesDir)

    for (const badUrl of [
      `http://127.0.0.1:4200${APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX}/manifest.json`,
      `http://127.0.0.1:4200${APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX}/evil.js`,
      `http://127.0.0.1:4200${APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX}/sub/mermaid.min.js`,
      `http://127.0.0.1:4200${APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX}/../mermaid.min.js`,
      `http://127.0.0.1:4200${APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX}/%2e%2e/mermaid.min.js`,
      `http://127.0.0.1:4200${APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX}/mermaid.min.js%00.js`,
      `http://127.0.0.1:4200${APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX}/..\\mermaid.min.js`,
    ]) {
      const res = await resource(makeMockRequest(badUrl))
      expect(res.status, `Expected 403 for ${badUrl}`).toBe(403)
    }

    const postRes = await resource(
      new Request(`http://127.0.0.1:4200${APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX}/mermaid.min.js`, {
        method: 'POST',
      }),
    )
    expect(postRes.status).toBe(405)
    expect(postRes.headers.get('allow')).toBe('GET, HEAD')

    // Symlink escape detection (deterministic via injected realpath)
    const escapingResource = createApsisArtifactRuntimesResource(runtimesDir, {
      realpath: (p) => (p.endsWith('mermaid.min.js') ? outsideSecret : realpathSync(p)),
    })
    const escapedRes = await escapingResource(
      new Request(`http://127.0.0.1:4200${APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX}/mermaid.min.js`),
    )
    expect(escapedRes.status).toBe(403)
  })
})

describe('Step 5C authenticated Host POST /api/apsis/ui-shell/artifacts/save route', () => {
  let tempRoot: string
  let workspaceDir: string
  let outsideDir: string

  beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'apsis-artifact-save-test-'))
    workspaceDir = join(tempRoot, 'workspace')
    outsideDir = join(tempRoot, 'outside')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    mkdirSync(join(workspaceDir, 'existing-dir'), { recursive: true })
  })

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('validates and rejects traversal, absolute, Windows drive, backslash, and reserved paths', () => {
    expect(normalizeArtifactRelativePath('artifacts/demo.html')).toBe('artifacts/demo.html')
    expect(normalizeArtifactRelativePath('流程图/architecture.mmd')).toBe('流程图/architecture.mmd')

    for (const bad of [
      '',
      '../escape.html',
      'a/../../escape.html',
      '/etc/passwd',
      'C:\\Windows\\win.ini',
      'C:/temp/a.html',
      'a\\b.html',
      'foo/bar\0.html',
      'artifacts/CON.txt',
      'artifacts/./demo.html',
      'artifacts//demo.html',
    ]) {
      expect(() => normalizeArtifactRelativePath(bad), `Should reject "${bad}"`).toThrow()
    }
  })

  it('enforces fail-closed auth (401/403/503), method/content-type/size gates, confinement, and writes atomically', async () => {
    let registeredRoute: WebRoute | undefined
    const mockWebServer = {
      register(route: WebRoute | WebResourceRoute) {
        if ('handler' in route) registeredRoute = route
        return () => {
          registeredRoute = undefined
        }
      },
    } as unknown as WebServer

    let authRejection: number | undefined = 401
    const unregister = mountArtifactSaveWebRoute({
      webServer: mockWebServer,
      rejectUnauthorized: () => authRejection,
      resolveWorkspaceRoot: (sessionId) => (sessionId === 'sess-1' ? workspaceDir : undefined),
      maxContentBytes: 128,
      maxBodyBytes: 512,
    })

    expect(registeredRoute?.path).toBe(APSIS_ARTIFACT_SAVE_ROUTE_PATH)
    const handler = registeredRoute!.handler

    // Fail-closed auth BEFORE inspecting method or body
    authRejection = 401
    expect((await invokeNodeRouteHandler(handler, { method: 'GET' })).statusCode).toBe(401)
    authRejection = 403
    expect((await invokeNodeRouteHandler(handler, { method: 'GET' })).statusCode).toBe(403)
    authRejection = 503
    expect((await invokeNodeRouteHandler(handler, { method: 'POST' })).statusCode).toBe(503)

    // Authenticated validation gates
    authRejection = undefined
    const methodRes = await invokeNodeRouteHandler(handler, { method: 'GET' })
    expect(methodRes.statusCode).toBe(405)
    expect(methodRes.headers.allow).toBe('POST')

    const ctRes = await invokeNodeRouteHandler(handler, {
      method: 'POST',
      contentType: 'text/plain',
      body: '{}',
    })
    expect(ctRes.statusCode).toBe(415)

    const badJsonRes = await invokeNodeRouteHandler(handler, {
      method: 'POST',
      contentType: 'application/json',
      body: '{invalid',
    })
    expect(badJsonRes.statusCode).toBe(400)

    const unknownSessionRes = await invokeNodeRouteHandler(handler, {
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ sessionId: 'no-such-session', relativePath: 'a.html', content: 'hi' }),
    })
    expect(unknownSessionRes.statusCode).toBe(404)
    expect(unknownSessionRes.json?.code).toBe('APSIS_ARTIFACT_WORKSPACE_NOT_FOUND')

    const traversalRes = await invokeNodeRouteHandler(handler, {
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ sessionId: 'sess-1', relativePath: '../pwn.html', content: 'hi' }),
    })
    expect(traversalRes.statusCode).toBe(403)

    const tooLargeRes = await invokeNodeRouteHandler(handler, {
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({
        sessionId: 'sess-1',
        relativePath: 'big.html',
        content: 'x'.repeat(200),
      }),
    })
    expect(tooLargeRes.statusCode).toBe(413)

    const dirConflictRes = await invokeNodeRouteHandler(handler, {
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({
        sessionId: 'sess-1',
        relativePath: 'existing-dir',
        content: 'hello',
      }),
    })
    expect(dirConflictRes.statusCode).toBe(409)

    // Valid nested write
    const okRes = await invokeNodeRouteHandler(handler, {
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({
        sessionId: 'sess-1',
        relativePath: 'artifacts/sub/card.html',
        content: '<h1>Hello Apsis</h1>',
      }),
    })
    expect(okRes.statusCode).toBe(200)
    expect(okRes.json).toEqual({
      ok: true,
      relativePath: 'artifacts/sub/card.html',
      bytes: Buffer.byteLength('<h1>Hello Apsis</h1>', 'utf8'),
    })
    expect(readFileSync(join(workspaceDir, 'artifacts', 'sub', 'card.html'), 'utf8')).toBe(
      '<h1>Hello Apsis</h1>',
    )

    unregister()
    expect(registeredRoute).toBeUndefined()
  })

  it('rejects symlink segments escaping workspace root (including pre-rename TOCTOU target swap)', async () => {
    const fakeSymlinkStat = {
      isSymbolicLink: () => true,
      isFile: () => false,
      isDirectory: () => false,
    } as ReturnType<typeof lstatSync>

    await expect(
      saveArtifactToWorkspace({
        workspaceRoot: workspaceDir,
        relativePath: 'linked/escape.html',
        content: '<p>bad</p>',
        lstat: (p) => (p.endsWith('linked') ? fakeSymlinkStat : lstatSync(p)),
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'APSIS_ARTIFACT_SYMLINK_FORBIDDEN' })

    // Simulate TOCTOU race where target appears as a symlink right before rename
    let targetInspections = 0
    await expect(
      saveArtifactToWorkspace({
        workspaceRoot: workspaceDir,
        relativePath: 'race-target.html',
        content: '<p>race</p>',
        lstat: (p) => {
          if (p.endsWith('race-target.html')) {
            targetInspections += 1
            if (targetInspections >= 2) return fakeSymlinkStat
          }
          return lstatSync(p)
        },
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'APSIS_ARTIFACT_SYMLINK_FORBIDDEN' })
    expect(existsSync(join(workspaceDir, 'race-target.html'))).toBe(false)
  })

  it('resolves workspaceRoot via Host sessions -> sessionPersistence -> sandboxPolicy and wires routes in apply()', async () => {
    const mockCtx = {
      get(key: string) {
        if (key === 'sessions') {
          return {
            get: (id: string) =>
              id === 'live-1'
                ? { header: { cwd: workspaceDir } }
                : id === 'no-cwd'
                  ? { header: {} }
                  : undefined,
          }
        }
        if (key === 'sessionPersistence') {
          return {
            stat: async (id: string) =>
              id === 'stored-1' ? { header: { cwd: workspaceDir } } : undefined,
          }
        }
        if (key === 'sandboxPolicy') {
          return { workspaceRoot: outsideDir }
        }
        return undefined
      },
    }

    expect(await resolveSessionWorkspaceRoot(mockCtx, 'live-1')).toBe(workspaceDir)
    expect(await resolveSessionWorkspaceRoot(mockCtx, 'stored-1')).toBe(workspaceDir)
    expect(await resolveSessionWorkspaceRoot(mockCtx, 'no-cwd')).toBe(outsideDir)
    expect(await resolveSessionWorkspaceRoot(mockCtx, 'missing')).toBeUndefined()

    // Full Cordis plugin apply() mounts both `/apsis-artifact-runtimes` and `/api/apsis/ui-shell/artifacts/save`
    const ctx = new Context()
    const mountedPaths = new Set<string>()
    ctx.provide('webServer', {
      register(route: { path: string }) {
        mountedPaths.add(route.path)
        return () => {
          mountedPaths.delete(route.path)
        }
      },
    } as never)

    const fiber = ctx.plugin({ name: 'apsis-ui-shell', apply: applyUiShell })
    await fiber.await()

    expect(mountedPaths.has(APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX)).toBe(true)
    expect(mountedPaths.has(APSIS_ARTIFACT_SAVE_ROUTE_PATH)).toBe(true)

    await fiber.dispose()
    expect(mountedPaths.size).toBe(0)
    await ctx.fiber.dispose()
  })
})
