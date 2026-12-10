import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { WebResource, WebResourceRoute, WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  APSIS_BACKDROPS_ROUTE_PREFIX,
  apply as applyUiShell,
  createApsisBackdropsResource,
} from '../src/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgDir = resolve(__dirname, '..')
const libBackdropsDir = join(pkgDir, 'lib', 'backdrops')

const EXPECTED_CURATED_PLATES = [
  'city-day.webp',
  'city-evening-clear.webp',
  'city-evening-rain.webp',
  'city-morning-clear.webp',
  'city-morning-rain.webp',
  'city-night-clear.webp',
  'city-night-rain.webp',
  'city-night.webp',
  'city-noon-clear.webp',
  'city-noon-rain.webp',
  'harbor-day.webp',
  'harbor-night.webp',
] as const

function makeMockRequest(url: string, method = 'GET'): Request {
  // Plain object avoids WHATWG URL normalizing `..` before our handler sees raw URLs,
  // matching raw Node HTTP paths when testing traversal hardening.
  return { url, method } as unknown as Request
}

describe('createApsisBackdropsResource & Host /apsis-backdrops route', () => {
  let tempRoot: string
  let backdropsDir: string
  let outsideSecret: string

  beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'apsis-backdrops-route-test-'))
    backdropsDir = join(tempRoot, 'backdrops')
    outsideSecret = join(tempRoot, 'secret.webp')
    mkdirSync(backdropsDir, { recursive: true })
    writeFileSync(join(backdropsDir, 'city-night.webp'), Buffer.from('RIFF0000WEBP-mock-bytes'))
    writeFileSync(join(backdropsDir, 'readme.txt'), 'not a backdrop')
    writeFileSync(join(backdropsDir, 'manifest.json'), '{"files":[]}')
    writeFileSync(outsideSecret, Buffer.from('RIFF0000WEBP-outside-secret'))
  })

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('serves a valid .webp plate via GET and HEAD with ETag revalidation headers and 304 support', async () => {
    const resource = createApsisBackdropsResource(backdropsDir)

    const getRes = await resource(new Request('http://127.0.0.1:3180/apsis-backdrops/city-night.webp'))
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get('content-type')).toBe('image/webp')
    expect(getRes.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate')
    expect(getRes.headers.get('x-content-type-options')).toBe('nosniff')
    const etag = getRes.headers.get('etag')
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/)
    const body = Buffer.from(await getRes.arrayBuffer()).toString('utf8')
    expect(body).toBe('RIFF0000WEBP-mock-bytes')

    const headRes = await resource(
      new Request('http://127.0.0.1:3180/apsis-backdrops/city-night.webp', { method: 'HEAD' }),
    )
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get('content-type')).toBe('image/webp')
    expect(headRes.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate')
    expect(headRes.headers.get('etag')).toBe(etag)
    expect(headRes.headers.get('content-length')).toBe(String('RIFF0000WEBP-mock-bytes'.length))
    expect(await headRes.arrayBuffer()).toHaveProperty('byteLength', 0)

    // Matching If-None-Match (exact and weak/multi-tag list) returns 304 Not Modified with empty body
    const res304 = await resource(
      new Request('http://127.0.0.1:3180/apsis-backdrops/city-night.webp', {
        headers: { 'if-none-match': etag! },
      }),
    )
    expect(res304.status).toBe(304)
    expect(res304.headers.get('etag')).toBe(etag)
    expect(res304.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate')
    expect(await res304.arrayBuffer()).toHaveProperty('byteLength', 0)

    const res304Weak = await resource(
      new Request('http://127.0.0.1:3180/apsis-backdrops/city-night.webp', {
        headers: { 'if-none-match': `"00000000000000000000000000000000", W/${etag!}` },
      }),
    )
    expect(res304Weak.status).toBe(304)

    // Stale ETag returns 200 with full body
    const resStale = await resource(
      new Request('http://127.0.0.1:3180/apsis-backdrops/city-night.webp', {
        headers: { 'if-none-match': '"stale-etag"' },
      }),
    )
    expect(resStale.status).toBe(200)
    expect(Buffer.from(await resStale.arrayBuffer()).toString('utf8')).toBe('RIFF0000WEBP-mock-bytes')

    // Updating the file on disk invalidates the cached ETag across upgrades
    const mutableFile = join(backdropsDir, 'mutable-plate.webp')
    writeFileSync(mutableFile, Buffer.from('RIFF0000WEBP-v1'))
    const v1 = await resource(new Request('http://127.0.0.1:3180/apsis-backdrops/mutable-plate.webp'))
    expect(v1.status).toBe(200)
    const v1Etag = v1.headers.get('etag')
    expect(v1Etag).toMatch(/^"[0-9a-f]{32}"$/)

    writeFileSync(mutableFile, Buffer.from('RIFF0000WEBP-v2-upgraded-payload'))
    const v2 = await resource(
      new Request('http://127.0.0.1:3180/apsis-backdrops/mutable-plate.webp', {
        headers: { 'if-none-match': v1Etag! },
      }),
    )
    expect(v2.status).toBe(200)
    expect(v2.headers.get('etag')).not.toBe(v1Etag)
    expect(Buffer.from(await v2.arrayBuffer()).toString('utf8')).toBe('RIFF0000WEBP-v2-upgraded-payload')
  })

  it('rejects unsupported HTTP methods with 405', async () => {
    const resource = createApsisBackdropsResource(backdropsDir)
    const res = await resource(
      new Request('http://127.0.0.1:3180/apsis-backdrops/city-night.webp', { method: 'POST' }),
    )
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('GET, HEAD')
  })

  it('returns 404 for missing .webp files and empty subpath', async () => {
    const resource = createApsisBackdropsResource(backdropsDir)

    const missing = await resource(new Request('http://127.0.0.1:3180/apsis-backdrops/does-not-exist.webp'))
    expect(missing.status).toBe(404)

    const empty = await resource(new Request('http://127.0.0.1:3180/apsis-backdrops/'))
    expect(empty.status).toBe(404)
  })

  it('rejects path traversal (../, %2e%2e, backslashes, NUL) and non-.webp files', async () => {
    const resource = createApsisBackdropsResource(backdropsDir)

    const traversalUrls = [
      'http://127.0.0.1:3180/apsis-backdrops/../secret.webp',
      'http://127.0.0.1:3180/apsis-backdrops/sub/../../secret.webp',
      'http://127.0.0.1:3180/apsis-backdrops/%2e%2e/secret.webp',
      'http://127.0.0.1:3180/apsis-backdrops/sub%5c..%5c..%5csecret.webp',
      'http://127.0.0.1:3180/apsis-backdrops/city-night.webp%00.webp',
      'http://127.0.0.1:3180/apsis-backdrops/%ZZ.webp',
    ]

    for (const url of traversalUrls) {
      const res = await resource(makeMockRequest(url))
      expect(res.status, `expected 403 for ${url}`).toBe(403)
    }

    const nonWebpUrls = [
      'http://127.0.0.1:3180/apsis-backdrops/readme.txt',
      'http://127.0.0.1:3180/apsis-backdrops/manifest.json',
      'http://127.0.0.1:3180/apsis-backdrops/city-night.jpg',
      'http://127.0.0.1:3180/apsis-backdrops/city-night.png',
      'http://127.0.0.1:3180/apsis-backdrops/city-night.WEBP',
    ]

    for (const url of nonWebpUrls) {
      const res = await resource(new Request(url))
      expect(res.status, `expected 403 for ${url}`).toBe(403)
    }
  })

  it('deterministically rejects resolved targets escaping backdropsRootDir or lacking .webp extension', async () => {
    const realRoot = realpathSync(backdropsDir)
    const realReadme = realpathSync(join(backdropsDir, 'readme.txt'))
    const realOutside = realpathSync(outsideSecret)
    const resource = createApsisBackdropsResource(backdropsDir, {
      realpath(targetPath: string) {
        if (targetPath === join(realRoot, 'forged-readme.webp')) return realReadme
        if (targetPath === join(realRoot, 'escaped-secret.webp')) return realOutside
        return realpathSync(targetPath)
      },
    })

    const forgedRes = await resource(new Request('http://127.0.0.1:3180/apsis-backdrops/forged-readme.webp'))
    expect(forgedRes.status).toBe(403)

    const escapeRes = await resource(new Request('http://127.0.0.1:3180/apsis-backdrops/escaped-secret.webp'))
    expect(escapeRes.status).toBe(403)
  })

  it('rejects symlinks escaping backdropsRootDir or pointing to non-.webp targets when symlinks are permitted', async () => {
    const escapeLink = join(backdropsDir, 'escape.webp')
    const forgedMimeLink = join(backdropsDir, 'forged-readme.webp')
    let created = false
    try {
      symlinkSync(outsideSecret, escapeLink)
      symlinkSync(join(backdropsDir, 'readme.txt'), forgedMimeLink)
      created = true
    } catch {
      // Unprivileged Windows environments without Developer Mode may forbid file symlinks.
    }
    if (!created) return

    const resource = createApsisBackdropsResource(backdropsDir)
    const escapeRes = await resource(new Request('http://127.0.0.1:3180/apsis-backdrops/escape.webp'))
    expect(escapeRes.status).toBe(403)

    const forgedRes = await resource(new Request('http://127.0.0.1:3180/apsis-backdrops/forged-readme.webp'))
    expect(forgedRes.status).toBe(403)
  })

  it('registers /apsis-backdrops on webServer and unregisters cleanly on plugin dispose', async () => {
    const registered = new Map<string, WebRoute | WebResourceRoute>()
    const mockWebServer = {
      register(route: WebRoute | WebResourceRoute) {
        const key = `${route.kind}:${route.path}`
        registered.set(key, route)
        return () => {
          registered.delete(key)
        }
      },
    }

    const ctx = new Context()
    ctx.provide('webServer', mockWebServer as never)
    const fiber = ctx.plugin({ name: 'apsis-ui-shell', apply: applyUiShell })
    await fiber.await()

    const key = `prefix:${APSIS_BACKDROPS_ROUTE_PREFIX}`
    expect(registered.has(key)).toBe(true)
    const route = registered.get(key) as WebResourceRoute
    expect(typeof (route.resource as WebResource)).toBe('function')

    await fiber.dispose()
    expect(registered.has(key)).toBe(false)
    await ctx.fiber.dispose()
  })
})

describe('Generated curated backdrops bundle (lib/backdrops/)', () => {
  it('contains all 4 curated WebP plates with RIFF/WEBP signatures, manifest, and HTTP 200 serving', async () => {
    const manifestPath = join(libBackdropsDir, 'manifest.json')
    expect(existsSync(manifestPath), 'run `node ./scripts/prepare-backdrops.mjs` first').toBe(true)

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      totalFiles: number
      totalBytes: number
      files: Array<{ file: string; bytes: number }>
    }
    expect(manifest.totalFiles).toBe(EXPECTED_CURATED_PLATES.length)
    expect(manifest.totalBytes).toBeGreaterThan(0)
    expect(manifest.files.map((entry) => entry.file).sort()).toEqual([...EXPECTED_CURATED_PLATES])

    const resource = createApsisBackdropsResource(libBackdropsDir)
    for (const plate of EXPECTED_CURATED_PLATES) {
      const res = await resource(new Request(`http://127.0.0.1:3180${APSIS_BACKDROPS_ROUTE_PREFIX}/${plate}`))
      expect(res.status, `expected 200 for ${plate}`).toBe(200)
      expect(res.headers.get('content-type')).toBe('image/webp')
      expect(res.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate')
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      const etag = res.headers.get('etag')
      expect(etag).toMatch(/^"[0-9a-f]{32}"$/)

      const bytes = Buffer.from(await res.arrayBuffer())
      expect(bytes.byteLength).toBeGreaterThan(16 * 1024)
      expect(bytes.subarray(0, 4).toString('ascii')).toBe('RIFF')
      expect(bytes.subarray(8, 12).toString('ascii')).toBe('WEBP')

      const revalidated = await resource(
        new Request(`http://127.0.0.1:3180${APSIS_BACKDROPS_ROUTE_PREFIX}/${plate}`, {
          headers: { 'if-none-match': etag! },
        }),
      )
      expect(revalidated.status, `expected 304 for ${plate}`).toBe(304)
      expect(revalidated.headers.get('etag')).toBe(etag)
    }
  })
})
