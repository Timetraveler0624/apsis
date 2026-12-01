import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Connect, type Plugin } from 'vite'

const showcaseDir = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(showcaseDir, '..')
const fontsRoot = resolve(packageRoot, 'lib', 'fonts')
const backdropsRoot = resolve(packageRoot, 'lib', 'backdrops')

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/

function createOfflineAssetMiddleware(options: {
  readonly rootDir: string
  readonly extension: '.woff2' | '.webp'
  readonly contentType: 'font/woff2' | 'image/webp'
  readonly missingHint: string
}): Connect.NextHandleFunction {
  const { rootDir, extension, contentType, missingHint } = options

  return (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      res.statusCode = 405
      res.setHeader('Allow', 'GET, HEAD')
      res.end('Method Not Allowed')
      return
    }

    const rawPath = (req.url ?? '/').split('?')[0] ?? '/'
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)|\\|%5c|%00/i.test(rawPath)) {
      res.statusCode = 403
      res.end('Forbidden')
      return
    }

    const trimmed = rawPath.replace(/^\/+/, '')
    if (!trimmed) {
      res.statusCode = 404
      res.end('Not Found')
      return
    }

    const rawSegments = trimmed.split('/')
    const decodedSegments: string[] = []
    for (const rawSeg of rawSegments) {
      if (!rawSeg) {
        res.statusCode = 403
        res.end('Forbidden')
        return
      }
      let decoded: string
      try {
        decoded = decodeURIComponent(rawSeg)
      } catch {
        res.statusCode = 400
        res.end('Bad Request')
        return
      }
      if (
        decoded === '.' ||
        decoded === '..' ||
        decoded.includes('/') ||
        decoded.includes('\\') ||
        decoded.includes('\0') ||
        !SAFE_SEGMENT.test(decoded)
      ) {
        res.statusCode = 403
        res.end('Forbidden')
        return
      }
      decodedSegments.push(decoded)
    }

    const lastSegment = decodedSegments[decodedSegments.length - 1]
    if (!lastSegment || !lastSegment.endsWith(extension)) {
      res.statusCode = 403
      res.end('Forbidden')
      return
    }

    if (!existsSync(rootDir)) {
      res.statusCode = 404
      res.end(missingHint)
      return
    }

    const candidate = resolve(rootDir, ...decodedSegments)
    const rel = relative(rootDir, candidate)
    if (!rel || rel === '..' || rel.startsWith('..') || isAbsolute(rel)) {
      res.statusCode = 403
      res.end('Forbidden')
      return
    }

    if (!existsSync(candidate)) {
      res.statusCode = 404
      res.end('Not Found')
      return
    }

    const realRoot = realpathSync(rootDir)
    const realFile = realpathSync(candidate)
    const realRel = relative(realRoot, realFile)
    if (!realRel || realRel === '..' || realRel.startsWith('..') || isAbsolute(realRel)) {
      res.statusCode = 403
      res.end('Forbidden')
      return
    }

    if (!statSync(realFile).isFile()) {
      res.statusCode = 404
      res.end('Not Found')
      return
    }

    const body = readFileSync(realFile)
    res.statusCode = 200
    res.setHeader('Content-Type', contentType)
    res.setHeader('Content-Length', String(body.byteLength))
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (method === 'HEAD') {
      res.end()
      return
    }
    res.end(body)
  }
}

function attachOfflineAssetMiddlewares(middlewares: Connect.Server): void {
  middlewares.use(
    '/apsis-fonts',
    createOfflineAssetMiddleware({
      rootDir: fontsRoot,
      extension: '.woff2',
      contentType: 'font/woff2',
      missingHint: 'Fonts not prepared; run prepare-fonts.mjs first',
    }),
  )
  middlewares.use(
    '/apsis-backdrops',
    createOfflineAssetMiddleware({
      rootDir: backdropsRoot,
      extension: '.webp',
      contentType: 'image/webp',
      missingHint: 'Backdrops not prepared; run prepare-backdrops.mjs first',
    }),
  )
}

function apsisOfflineAssetsPlugin(): Plugin {
  return {
    name: 'apsis-showcase-offline-assets',
    enforce: 'pre',
    transform(code, id) {
      const normalized = id.replace(/\\/g, '/').split('?')[0] ?? ''
      if (normalized.endsWith('/lib/fonts/fonts.css')) {
        return {
          code: code.replaceAll('url(apsis-fonts/', 'url(/apsis-fonts/'),
          map: null,
        }
      }
      return null
    },
    configureServer(server) {
      attachOfflineAssetMiddlewares(server.middlewares)
    },
    configurePreviewServer(server) {
      attachOfflineAssetMiddlewares(server.middlewares)
    },
  }
}

export default defineConfig({
  root: showcaseDir,
  publicDir: false,
  server: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: false,
    fs: {
      allow: [packageRoot],
    },
  },
  plugins: [apsisOfflineAssetsPlugin()],
})
