import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { WebResource } from '@deepseek-ai/dsh-host-webserver'

/** Route prefix serving offline browser runtimes for the Apsis artifact sandbox. */
export const APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX = '/apsis-artifact-runtimes' as const

/** Strict filename allowlist served under `/apsis-artifact-runtimes/*`. */
export const APSIS_ARTIFACT_RUNTIME_ALLOWLIST = Object.freeze([
  'mermaid.min.js',
  'react.production.min.js',
  'react-dom.production.min.js',
  'sucrase.min.js',
] as const)

export type ApsisArtifactRuntimeFilename = (typeof APSIS_ARTIFACT_RUNTIME_ALLOWLIST)[number]

const ALLOWLIST_SET = new Set<string>(APSIS_ARTIFACT_RUNTIME_ALLOWLIST)
const REVALIDATE_CACHE = 'public, max-age=0, must-revalidate'
const RAW_TRAVERSAL_HINT = /(?:^|[\\/])\.\.(?:[\\/]|$)|\\|%5c|%00/i
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

interface CachedManifestHashes {
  readonly mtimeMs: number
  readonly size: number
  readonly hashes: ReadonlyMap<string, string>
}

interface CachedFileEtag {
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

function formatStrongEtagFromSha256(sha256Hex: string): string {
  return `"${sha256Hex.toLowerCase().slice(0, 32)}"`
}

function computeStrongEtag(bytes: Buffer): string {
  return formatStrongEtagFromSha256(createHash('sha256').update(bytes).digest('hex'))
}

export interface ApsisArtifactRuntimesResourceOptions {
  /** Optional `realpathSync` override for deterministic symlink confinement tests. */
  readonly realpath?: (path: string) => string
}

/**
 * Create a Fetch-shaped `WebResource` serving offline artifact runtimes (`mermaid.min.js`,
 * `react.production.min.js`, `react-dom.production.min.js`, `sucrase.min.js`) strictly
 * confined inside `runtimesRootDir` via filename allowlist + realpath confinement, with
 * `Cache-Control: public, max-age=0, must-revalidate` and strong SHA-256 `ETag` (`304`).
 */
export function createApsisArtifactRuntimesResource(
  runtimesRootDir: string,
  options?: ApsisArtifactRuntimesResourceOptions,
): WebResource {
  const resolveRealPath = options?.realpath ?? realpathSync
  let cachedRealRoot: string | undefined
  let cachedManifest: CachedManifestHashes | undefined
  const fallbackEtagCache = new Map<string, CachedFileEtag>()

  const getRealRoot = (): string | undefined => {
    if (cachedRealRoot !== undefined && existsSync(cachedRealRoot)) return cachedRealRoot
    if (!existsSync(runtimesRootDir)) return undefined
    cachedRealRoot = resolveRealPath(runtimesRootDir)
    return cachedRealRoot
  }

  const readManifestHash = (realRoot: string, fileName: string): string | undefined => {
    const manifestPath = join(realRoot, 'manifest.json')
    try {
      const mStat = statSync(manifestPath)
      if (!mStat.isFile()) return undefined
      if (
        !cachedManifest ||
        cachedManifest.mtimeMs !== mStat.mtimeMs ||
        cachedManifest.size !== mStat.size
      ) {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          readonly files?: ReadonlyArray<{ readonly file?: unknown; readonly sha256?: unknown }>
        }
        const hashes = new Map<string, string>()
        if (Array.isArray(parsed?.files)) {
          for (const entry of parsed.files) {
            if (
              typeof entry?.file === 'string' &&
              typeof entry?.sha256 === 'string' &&
              SHA256_HEX_RE.test(entry.sha256)
            ) {
              hashes.set(entry.file, formatStrongEtagFromSha256(entry.sha256))
            }
          }
        }
        cachedManifest = { mtimeMs: mStat.mtimeMs, size: mStat.size, hashes }
      }
      return cachedManifest.hashes.get(fileName)
    } catch {
      return undefined
    }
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

    const prefixWithSlash = `${APSIS_ARTIFACT_RUNTIMES_ROUTE_PREFIX}/`
    if (!rawPathname.startsWith(prefixWithSlash)) {
      return new Response(null, { status: 404 })
    }

    const encodedSubpath = rawPathname.slice(prefixWithSlash.length)
    if (encodedSubpath.length === 0) {
      return new Response(null, { status: 404 })
    }

    // Reject nested segments outright — only flat allowlisted runtime files exist here.
    if (encodedSubpath.includes('/')) {
      return new Response(null, { status: 403 })
    }

    let decodedFile: string
    try {
      decodedFile = decodeURIComponent(encodedSubpath)
    } catch {
      return new Response(null, { status: 403 })
    }

    if (
      decodedFile.includes('/') ||
      decodedFile.includes('\\') ||
      decodedFile.includes('\0') ||
      !ALLOWLIST_SET.has(decodedFile)
    ) {
      return new Response(null, { status: 403 })
    }

    const realRoot = getRealRoot()
    if (realRoot === undefined) {
      return new Response(null, { status: 404 })
    }

    const candidatePath = resolve(realRoot, decodedFile)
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

    if (!isPathInsideRoot(realRoot, realFile) || !ALLOWLIST_SET.has(basename(realFile))) {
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
    let etag = readManifestHash(realRoot, decodedFile)
    if (etag === undefined) {
      const cached = fallbackEtagCache.get(realFile)
      if (cached && cached.size === fileStat.size && cached.mtimeMs === fileStat.mtimeMs) {
        etag = cached.etag
      } else {
        bytes = await readFile(realFile)
        etag = computeStrongEtag(bytes)
        fallbackEtagCache.set(realFile, { size: fileStat.size, mtimeMs: fileStat.mtimeMs, etag })
      }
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

    const headers = {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': REVALIDATE_CACHE,
      etag,
      'x-content-type-options': 'nosniff',
      'content-length': String(bytes?.byteLength ?? fileStat.size),
    }

    if (method === 'HEAD') {
      return new Response(null, { status: 200, headers })
    }

    const payload = bytes ?? (await readFile(realFile))
    return new Response(payload, {
      status: 200,
      headers: {
        ...headers,
        'content-length': String(payload.byteLength),
      },
    })
  }
}
