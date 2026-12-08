import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { WebResource } from '@deepseek-ai/dsh-host-webserver'

/** Route prefix serving bundled Apsis web brand assets (adaptive SVG favicon, ICO, touch icon). */
export const APSIS_BRAND_ROUTE_PREFIX = '/apsis-brand' as const
/** Exact root path for legacy/automatic browser favicon requests. */
export const APSIS_FAVICON_ICO_PATH = '/favicon.ico' as const

export const APSIS_BRAND_ASSET_ALLOWLIST = [
  'favicon.svg',
  'favicon.ico',
  'apple-touch-icon.png',
  'apsis-mark.png',
] as const

export type ApsisBrandAssetFilename = (typeof APSIS_BRAND_ASSET_ALLOWLIST)[number]

const BRAND_MIME_TYPES: Readonly<Record<ApsisBrandAssetFilename, string>> = {
  'favicon.svg': 'image/svg+xml; charset=utf-8',
  'favicon.ico': 'image/x-icon',
  'apple-touch-icon.png': 'image/png',
  'apsis-mark.png': 'image/png',
}

const REVALIDATE_CACHE = 'public, max-age=0, must-revalidate'
const RAW_TRAVERSAL_HINT = /(?:^|[\\/])\.\.(?:[\\/]|$)|%2e%2e|\\|%5c|%00/i

interface CachedBrandEtag {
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

function resolveAllowedBrandAsset(rawPathname: string): ApsisBrandAssetFilename | null {
  if (rawPathname === APSIS_FAVICON_ICO_PATH) {
    return 'favicon.ico'
  }
  const prefixWithSlash = `${APSIS_BRAND_ROUTE_PREFIX}/`
  if (!rawPathname.startsWith(prefixWithSlash)) {
    return null
  }
  const tail = rawPathname.slice(prefixWithSlash.length)
  if (tail.length === 0 || tail.includes('/')) {
    return null
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(tail)
  } catch {
    return null
  }
  if ((APSIS_BRAND_ASSET_ALLOWLIST as readonly string[]).includes(decoded)) {
    return decoded as ApsisBrandAssetFilename
  }
  return null
}

export interface ApsisBrandResourceOptions {
  readonly realpath?: (path: string) => string
}

/**
 * Create a Fetch-shaped `WebResource` serving allowlisted offline brand icons strictly inside
 * `brandRootDir`. Answers both `/apsis-brand/<asset>` and `/favicon.ico`.
 */
export function createApsisBrandResource(
  brandRootDir: string,
  options?: ApsisBrandResourceOptions,
): WebResource {
  const resolveRealPath = options?.realpath ?? realpathSync
  let cachedRealRoot: string | undefined
  const etagCache = new Map<string, CachedBrandEtag>()

  const getRealRoot = (): string | undefined => {
    if (cachedRealRoot !== undefined && existsSync(cachedRealRoot)) return cachedRealRoot
    if (!existsSync(brandRootDir)) return undefined
    cachedRealRoot = resolveRealPath(brandRootDir)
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

    const assetName = resolveAllowedBrandAsset(rawPathname)
    if (!assetName) {
      return new Response(null, { status: 404 })
    }

    const realRoot = getRealRoot()
    if (realRoot === undefined) {
      return new Response(null, { status: 404 })
    }

    const candidatePath = resolve(realRoot, assetName)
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

    if (!isPathInsideRoot(realRoot, realFile)) {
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

    const contentType = BRAND_MIME_TYPES[assetName]
    if (method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: {
          'content-type': contentType,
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
        'content-type': contentType,
        'cache-control': REVALIDATE_CACHE,
        etag,
        'x-content-type-options': 'nosniff',
        'content-length': String(payload.byteLength),
      },
    })
  }
}
