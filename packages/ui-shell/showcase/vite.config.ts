import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'

const showcaseDir = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(showcaseDir, '..')
const fontsRoot = resolve(packageRoot, 'lib', 'fonts')

function apsisOfflineFontsPlugin(): Plugin {
  return {
    name: 'apsis-showcase-offline-fonts',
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
      server.middlewares.use('/apsis-fonts', (req, res, next) => {
        const method = (req.method ?? 'GET').toUpperCase()
        if (method !== 'GET' && method !== 'HEAD') {
          res.statusCode = 405
          res.setHeader('Allow', 'GET, HEAD')
          res.end('Method Not Allowed')
          return
        }

        const rawPath = (req.url ?? '/').split('?')[0] ?? '/'
        let decoded: string
        try {
          decoded = decodeURIComponent(rawPath)
        } catch {
          res.statusCode = 400
          res.end('Bad Request')
          return
        }

        const trimmed = decoded.replace(/^\/+/, '')
        if (
          !trimmed ||
          trimmed.includes('..') ||
          trimmed.includes('\\') ||
          trimmed.includes('\0') ||
          !trimmed.endsWith('.woff2')
        ) {
          res.statusCode = 403
          res.end('Forbidden')
          return
        }

        if (!existsSync(fontsRoot)) {
          res.statusCode = 404
          res.end('Fonts not prepared; run prepare-fonts.mjs first')
          return
        }

        const candidate = resolve(fontsRoot, trimmed)
        const rel = relative(fontsRoot, candidate)
        if (rel.startsWith('..') || isAbsolute(rel)) {
          res.statusCode = 403
          res.end('Forbidden')
          return
        }

        if (!existsSync(candidate)) {
          res.statusCode = 404
          res.end('Not Found')
          return
        }

        const realRoot = realpathSync(fontsRoot)
        const realFile = realpathSync(candidate)
        const realRel = relative(realRoot, realFile)
        if (realRel.startsWith('..') || isAbsolute(realRel)) {
          res.statusCode = 403
          res.end('Forbidden')
          return
        }

        const body = readFileSync(realFile)
        res.statusCode = 200
        res.setHeader('Content-Type', 'font/woff2')
        res.setHeader('Content-Length', String(body.byteLength))
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        if (method === 'HEAD') {
          res.end()
          return
        }
        res.end(body)
      })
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
  plugins: [apsisOfflineFontsPlugin()],
})
