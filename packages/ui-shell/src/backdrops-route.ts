import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { WebResource } from '@deepseek-ai/dsh-host-webserver'

/** Route prefix serving curated offline WebP home backdrops for `@apsis-ai/ui-shell`. */
export const APSIS_BACKDROPS_ROUTE_PREFIX = '/apsis-backdrops' as const

const REVALIDATE_CACHE = 'public, max-age=0, must-revalidate'
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/
const RAW_TRAVERSAL_HINT = /(?:^|[\\/])\.\.(?:[\\/]|$)|\\|%5c|%00/i
const MAX_ETAG_CACHE_ENTRIES = 64

interface CachedBackdropEtag {
  readonly size: number
  readonly mtimeMs: number
  readonly etag: string
}

function extractRawPathname(rawUrl: string): string {
  const withoutOrigin = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, '')
  const cut = withoutOrigin.search(/[?#]/)
  return cut === -1 ? withoutOrigin : withoutOrigin.slice(0, cut)
}

function isPathInsideRoot(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function ifNoneMatchMatches(headerValue: string | null | undefined, currentEtag: string): boolean {
  if (!headerValue) return false
  const trimmed = headerValue.trim()
  if (trimmed === '*') return true
  const stripWeak = (tag: string): string => (tag.startsWith('W/') ? tag.slice(2) : tag)
  const target = stripWeak(currentEtag)
  return trimmed
    .split(',')
    .map((part) => stripWeak(part.trim()))
    .includes(target)
}

function computeStrongEtag(bytes: Buffer): string {
  return `"${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}"`
}

export interface ApsisBackdropsResourceOptions {
  /** Optional `realpathSync` override for deterministic symlink tests on unprivileged Windows. */
  readonly realpath?: (path: string) => string
}

/**
 * Create a Fetch-shaped `WebResource` serving revalidated `.webp` backdrop plates strictly confined
 * inside `backdropsRootDir`. Rejects path traversal, non-`.webp` extensions (including symlink targets),
 * symlinks escaping `backdropsRootDir`, and methods other than `GET` / `HEAD`.
 */
export function createApsisBackdropsResource(
  backdropsRootDir: string,
  options?: ApsisBackdropsResourceOptions,
): WebResource {
  const resolveRealPath = options?.realpath ?? realpathSync
  let cachedRealRoot: string | undefined
  const etagCache = new Map<string, CachedBackdropEtag>()

  const getRealRoot = (): string | undefined => {
    if (cachedRealRoot !== undefined && existsSync(cachedRealRoot)) return cachedRealRoot
    if (!existsSync(backdropsRootDir)) return undefined
    cachedRealRoot = resolveRealPath(backdropsRootDir)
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

    const prefixWithSlash = `${APSIS_BACKDROPS_ROUTE_PREFIX}/`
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
    if (!lastSegment || !lastSegment.endsWith('.webp')) {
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

    if (!isPathInsideRoot(realRoot, realFile) || !realFile.endsWith('.webp')) {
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

    let bytes: Buffer | undefined
    const cached = etagCache.get(realFile)
    let etag: string
    if (cached && cached.size === fileStat.size && cached.mtimeMs === fileStat.mtimeMs) {
      etag = cached.etag
    } else {
      bytes = await readFile(realFile)
      etag = computeStrongEtag(bytes)
      if (!etagCache.has(realFile) && etagCache.size >= MAX_ETAG_CACHE_ENTRIES) {
        const oldestKey = etagCache.keys().next().value
        if (oldestKey !== undefined) etagCache.delete(oldestKey)
      }
      etagCache.set(realFile, { size: fileStat.size, mtimeMs: fileStat.mtimeMs, etag })
    }

    const ifNoneMatch = request.headers?.get('if-none-match') ?? null
    if (ifNoneMatchMatches(ifNoneMatch, etag)) {
      return new Response(null, {
        status: 304,
        headers: {
          'cache-control': REVALIDATE_CACHE,
          etag,
          'x-content-type-options': 'nosniff',
        },
      })
    }

    if (method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: {
          'content-type': 'image/webp',
          'cache-control': REVALIDATE_CACHE,
          etag,
          'x-content-type-options': 'nosniff',
          'content-length': String(bytes?.byteLength ?? fileStat.size),
        },
      })
    }

    const payload = bytes ?? (await readFile(realFile))
    return new Response(payload, {
      status: 200,
      headers: {
        'content-type': 'image/webp',
        'cache-control': REVALIDATE_CACHE,
        etag,
        'x-content-type-options': 'nosniff',
        'content-length': String(payload.byteLength),
      },
    })
  }
}
