import { existsSync, realpathSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { WebResource } from '@deepseek-ai/dsh-host-webserver'

/** Route prefix serving bundled offline WOFF2 fonts for `@apsis-ai/ui-shell`. */
export const APSIS_FONTS_ROUTE_PREFIX = '/apsis-fonts' as const

const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable'
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/
const RAW_TRAVERSAL_HINT = /(?:^|[\\/])\.\.(?:[\\/]|$)|\\|%5c|%00/i

function extractRawPathname(rawUrl: string): string {
  const withoutOrigin = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, '')
  const cut = withoutOrigin.search(/[?#]/)
  return cut === -1 ? withoutOrigin : withoutOrigin.slice(0, cut)
}

function isPathInsideRoot(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

export interface ApsisFontsResourceOptions {
  /** Optional `realpathSync` override for deterministic symlink tests on unprivileged Windows. */
  readonly realpath?: (path: string) => string
}

/**
 * Create a Fetch-shaped `WebResource` serving immutable `.woff2` files strictly confined
 * inside `fontsRootDir`. Rejects path traversal, non-`.woff2` extensions (including symlink targets),
 * symlinks escaping `fontsRootDir`, and methods other than `GET` / `HEAD`.
 */
export function createApsisFontsResource(
  fontsRootDir: string,
  options?: ApsisFontsResourceOptions,
): WebResource {
  const resolveRealPath = options?.realpath ?? realpathSync
  let cachedRealRoot: string | undefined

  const getRealRoot = (): string | undefined => {
    if (cachedRealRoot !== undefined && existsSync(cachedRealRoot)) return cachedRealRoot
    if (!existsSync(fontsRootDir)) return undefined
    cachedRealRoot = resolveRealPath(fontsRootDir)
    return cachedRealRoot
  }

  return async (request: Request): Promise<Response> => {
    const method = request.method.toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response(null, {
        status: 405,
        headers: { allow: 'GET, HEAD' },
      })
    }

    const rawPathname = extractRawPathname(request.url)
    if (RAW_TRAVERSAL_HINT.test(rawPathname)) {
      return new Response(null, { status: 403 })
    }

    const prefixWithSlash = `${APSIS_FONTS_ROUTE_PREFIX}/`
    if (!rawPathname.startsWith(prefixWithSlash)) {
      return new Response(null, { status: 404 })
    }

    const encodedSubpath = rawPathname.slice(prefixWithSlash.length)
    if (encodedSubpath.length === 0) {
      return new Response(null, { status: 404 })
    }

    const rawSegments = encodedSubpath.split('/')
    const decodedSegments: string[] = []
    for (const rawSeg of rawSegments) {
      if (rawSeg.length === 0) {
        return new Response(null, { status: 403 })
      }
      let decoded: string
      try {
        decoded = decodeURIComponent(rawSeg)
      } catch {
        return new Response(null, { status: 403 })
      }
      if (
        decoded === '.' ||
        decoded === '..' ||
        decoded.includes('/') ||
        decoded.includes('\\') ||
        decoded.includes('\0') ||
        !SAFE_SEGMENT.test(decoded)
      ) {
        return new Response(null, { status: 403 })
      }
      decodedSegments.push(decoded)
    }

    const lastSegment = decodedSegments[decodedSegments.length - 1]
    if (!lastSegment || !lastSegment.endsWith('.woff2')) {
      return new Response(null, { status: 403 })
    }

    const realRoot = getRealRoot()
    if (realRoot === undefined) {
      return new Response(null, { status: 404 })
    }

    const candidatePath = resolve(realRoot, ...decodedSegments)
    if (!isPathInsideRoot(realRoot, candidatePath)) {
      return new Response(null, { status: 403 })
    }

    let realFile: string
    try {
      realFile = resolveRealPath(candidatePath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return new Response(null, { status: 404 })
      }
      return new Response(null, { status: 403 })
    }

    if (!isPathInsideRoot(realRoot, realFile) || !realFile.endsWith('.woff2')) {
      return new Response(null, { status: 403 })
    }

    let fileStat
    try {
      fileStat = await stat(realFile)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return new Response(null, { status: 404 })
      }
      throw err
    }

    if (!fileStat.isFile()) {
      return new Response(null, { status: 404 })
    }

    const headers: Record<string, string> = {
      'content-type': 'font/woff2',
      'cache-control': IMMUTABLE_CACHE,
      'x-content-type-options': 'nosniff',
      'content-length': String(fileStat.size),
    }

    if (method === 'HEAD') {
      return new Response(null, { status: 200, headers })
    }

    const bytes = await readFile(realFile)
    return new Response(bytes, { status: 200, headers })
  }
}
