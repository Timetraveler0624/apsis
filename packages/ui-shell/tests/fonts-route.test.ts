import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { WebResource, WebResourceRoute, WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { APSIS_FONTS_ROUTE_PREFIX, apply as applyUiShell, createApsisFontsResource } from '../src/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgDir = resolve(__dirname, '..')
const libFontsDir = join(pkgDir, 'lib', 'fonts')

function makeMockRequest(url: string, method = 'GET'): Request {
  // Using a plain object cast avoids WHATWG URL normalizing `..` before our handler sees raw URLs,
  // matching raw Node HTTP paths when testing traversal hardening.
  return { url, method } as unknown as Request
}

describe('createApsisFontsResource & Host /apsis-fonts route', () => {
  let tempRoot: string
  let fontsDir: string
  let outsideSecret: string

  beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'apsis-fonts-route-test-'))
    fontsDir = join(tempRoot, 'fonts')
    outsideSecret = join(tempRoot, 'secret.woff2')
    mkdirSync(join(fontsDir, 'inter'), { recursive: true })
    writeFileSync(join(fontsDir, 'inter', 'sample-400.woff2'), Buffer.from('wOF2-mock-font-bytes'))
    writeFileSync(join(fontsDir, 'inter', 'readme.txt'), 'not a font')
    writeFileSync(outsideSecret, Buffer.from('secret-outside-root'))
  })

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('serves a valid .woff2 asset via GET and HEAD with immutable headers', async () => {
    const resource = createApsisFontsResource(fontsDir)

    const getRes = await resource(new Request('http://127.0.0.1:3180/apsis-fonts/inter/sample-400.woff2'))
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get('content-type')).toBe('font/woff2')
    expect(getRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(getRes.headers.get('x-content-type-options')).toBe('nosniff')
    const body = Buffer.from(await getRes.arrayBuffer()).toString('utf8')
    expect(body).toBe('wOF2-mock-font-bytes')

    const headRes = await resource(new Request('http://127.0.0.1:3180/apsis-fonts/inter/sample-400.woff2', { method: 'HEAD' }))
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get('content-type')).toBe('font/woff2')
    expect(headRes.headers.get('content-length')).toBe(String('wOF2-mock-font-bytes'.length))
    expect(await headRes.arrayBuffer()).toHaveProperty('byteLength', 0)
  })

  it('rejects unsupported HTTP methods with 405', async () => {
    const resource = createApsisFontsResource(fontsDir)
    const res = await resource(new Request('http://127.0.0.1:3180/apsis-fonts/inter/sample-400.woff2', { method: 'POST' }))
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('GET, HEAD')
  })

  it('returns 404 for missing .woff2 files', async () => {
    const resource = createApsisFontsResource(fontsDir)
    const res = await resource(new Request('http://127.0.0.1:3180/apsis-fonts/inter/does-not-exist.woff2'))
    expect(res.status).toBe(404)
  })

  it('rejects path traversal (../, %2e%2e, backslashes, NUL) and non-.woff2 files', async () => {
    const resource = createApsisFontsResource(fontsDir)

    const traversalUrls = [
      'http://127.0.0.1:3180/apsis-fonts/../secret.woff2',
      'http://127.0.0.1:3180/apsis-fonts/inter/../../secret.woff2',
      'http://127.0.0.1:3180/apsis-fonts/%2e%2e/secret.woff2',
      'http://127.0.0.1:3180/apsis-fonts/inter/%2e%2e/%2e%2e/secret.woff2',
      'http://127.0.0.1:3180/apsis-fonts/inter%5c..%5c..%5csecret.woff2',
      'http://127.0.0.1:3180/apsis-fonts/inter/sample-400.woff2%00.woff2',
      'http://127.0.0.1:3180/apsis-fonts/inter/%ZZ.woff2',
    ]

    for (const url of traversalUrls) {
      const res = await resource(makeMockRequest(url))
      expect(res.status, `expected 403 for ${url}`).toBe(403)
    }

    const nonWoff2Urls = [
      'http://127.0.0.1:3180/apsis-fonts/inter/readme.txt',
      'http://127.0.0.1:3180/apsis-fonts/fonts.css',
      'http://127.0.0.1:3180/apsis-fonts/manifest.json',
      'http://127.0.0.1:3180/apsis-fonts/inter/sample-400.WOFF2',
    ]

    for (const url of nonWoff2Urls) {
      const res = await resource(new Request(url))
      expect(res.status, `expected 403 for ${url}`).toBe(403)
    }
  })

  it('deterministically rejects resolved targets escaping fontsRootDir or lacking .woff2 extension', async () => {
    const realRoot = realpathSync(fontsDir)
    const realReadme = realpathSync(join(fontsDir, 'inter', 'readme.txt'))
    const realOutside = realpathSync(outsideSecret)
    const resource = createApsisFontsResource(fontsDir, {
      realpath(targetPath: string) {
        if (targetPath === join(realRoot, 'inter', 'forged-readme.woff2')) return realReadme
        if (targetPath === join(realRoot, 'inter', 'escaped-secret.woff2')) return realOutside
        return realpathSync(targetPath)
      },
    })

    const forgedRes = await resource(new Request('http://127.0.0.1:3180/apsis-fonts/inter/forged-readme.woff2'))
    expect(forgedRes.status).toBe(403)

    const escapeRes = await resource(new Request('http://127.0.0.1:3180/apsis-fonts/inter/escaped-secret.woff2'))
    expect(escapeRes.status).toBe(403)
  })

  it('rejects symlinks escaping fontsRootDir or pointing to non-.woff2 targets when symlinks are permitted', async () => {
    const escapeLink = join(fontsDir, 'inter', 'escape.woff2')
    const forgedMimeLink = join(fontsDir, 'inter', 'forged-readme.woff2')
    let created = false
    try {
      symlinkSync(outsideSecret, escapeLink)
      symlinkSync(join(fontsDir, 'inter', 'readme.txt'), forgedMimeLink)
      created = true
    } catch {
      // Unprivileged Windows environments without Developer Mode may forbid file symlinks.
    }
    if (!created) return

    const resource = createApsisFontsResource(fontsDir)
    const escapeRes = await resource(new Request('http://127.0.0.1:3180/apsis-fonts/inter/escape.woff2'))
    expect(escapeRes.status).toBe(403)

    const forgedRes = await resource(new Request('http://127.0.0.1:3180/apsis-fonts/inter/forged-readme.woff2'))
    expect(forgedRes.status).toBe(403)
  })

  it('registers /apsis-fonts on webServer and unregisters cleanly on plugin dispose', async () => {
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

    const key = `prefix:${APSIS_FONTS_ROUTE_PREFIX}`
    expect(registered.has(key)).toBe(true)
    const route = registered.get(key) as WebResourceRoute
    expect(typeof (route.resource as WebResource)).toBe('function')

    await fiber.dispose()
    expect(registered.has(key)).toBe(false)
    await ctx.fiber.dispose()
  })
})

describe('Generated offline fonts bundle (lib/fonts/)', () => {
  it('contains Inter, unicode-range sliced Noto Sans SC, JetBrains Mono (400/500/600/700), and LXGW WenKai Screen (400) with zero CDN URLs', async () => {
    const fontsCssPath = join(libFontsDir, 'fonts.css')
    const manifestPath = join(libFontsDir, 'manifest.json')
    expect(existsSync(fontsCssPath), 'run `pnpm --filter @apsis-ai/ui-shell run build` first').toBe(true)
    expect(existsSync(manifestPath), 'missing lib/fonts/manifest.json').toBe(true)

    const css = readFileSync(fontsCssPath, 'utf8')
    expect(css).not.toMatch(/https?:\/\//i)
    expect(css).not.toMatch(/\.woff['")]/i)

    for (const family of ['Inter', 'Noto Sans SC', 'JetBrains Mono']) {
      for (const weight of ['400', '500', '600', '700']) {
        const facePattern = new RegExp(
          `font-family:\\s*'${family}';[\\s\\S]*?font-display:\\s*swap;[\\s\\S]*?font-weight:\\s*${weight};`,
        )
        expect(css, `missing ${family} weight ${weight}`).toMatch(facePattern)
      }
    }

    // Verify LXGW WenKai Screen editorial serif/kaishu display font (weight 400, unicode-range sliced)
    const lxgwWeightPattern =
      /font-family:\s*'LXGW WenKai Screen';[\s\S]*?font-display:\s*swap;[\s\S]*?font-weight:\s*400;/
    expect(css, 'missing LXGW WenKai Screen weight 400').toMatch(lxgwWeightPattern)
    const lxgwFaces = css.match(/font-family:\s*'LXGW WenKai Screen';[\s\S]*?unicode-range:/g) ?? []
    expect(lxgwFaces.length).toBeGreaterThan(100)

    // Verify Noto Sans SC is unicode-range sliced (many distinct slices per weight)
    const notoFaces = css.match(/font-family:\s*'Noto Sans SC';[\s\S]*?unicode-range:/g) ?? []
    expect(notoFaces.length).toBeGreaterThan(100)

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      families: Record<string, { fileCount: number; faceCount: number; bytes: number }>
    }
    expect(manifest.families['lxgw-wenkai-screen']).toBeDefined()
    expect(manifest.families['lxgw-wenkai-screen']!.fileCount).toBe(lxgwFaces.length)
    expect(manifest.families['lxgw-wenkai-screen']!.faceCount).toBe(lxgwFaces.length)
    expect(manifest.families['lxgw-wenkai-screen']!.bytes).toBeGreaterThan(0)

    // Verify referenced woff2 slices exist on disk and can be served by createApsisFontsResource
    const urlMatches = [...css.matchAll(/url\((apsis-fonts\/[^)]+\.woff2)\)/g)]
    expect(urlMatches.length).toBeGreaterThan(100)
    const lxgwUrlMatches = [...css.matchAll(/url\((apsis-fonts\/lxgw-wenkai-screen\/[^)]+\.woff2)\)/g)]
    expect(lxgwUrlMatches.length).toBe(lxgwFaces.length)

    const resource = createApsisFontsResource(libFontsDir)
    for (const sampleUrl of [
      urlMatches[0]![1]!,
      urlMatches[Math.floor(urlMatches.length / 2)]![1]!,
      urlMatches[urlMatches.length - 1]![1]!,
      lxgwUrlMatches[0]![1]!,
      lxgwUrlMatches[Math.floor(lxgwUrlMatches.length / 2)]![1]!,
      lxgwUrlMatches[lxgwUrlMatches.length - 1]![1]!,
    ]) {
      const res = await resource(new Request(`http://127.0.0.1:3180/${sampleUrl}`))
      expect(res.status, `expected 200 for /${sampleUrl}`).toBe(200)
      expect(res.headers.get('content-type')).toBe('font/woff2')
      expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0)
    }
  })
})
