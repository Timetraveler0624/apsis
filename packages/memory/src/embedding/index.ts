import { randomUUID } from 'node:crypto'
import {
  closeSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { renameSyncWithRetry } from '@apsis-ai/core-infra'
import type { MemoryEmbeddingConfig } from '../types.js'

export const DEFAULT_LOCAL_EMBEDDING_MODEL = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2'
export const DEFAULT_HF_ENDPOINT = 'https://huggingface.co'
export const DEFAULT_HF_MIRROR_ENDPOINT = 'https://hf-mirror.com'

function normalizeHttpOriginEndpoint(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    return trimmed
  } catch {
    return null
  }
}

function isChineseRuntimeLocale(
  explicitLocale?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const candidates = [
    explicitLocale,
    env.LC_ALL,
    env.LC_MESSAGES,
    env.LANG,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return /^zh(?:[-_.]|$)/i.test(candidate.trim())
    }
  }
  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale
    return /^zh(?:[-_]|$)/i.test(intlLocale)
  } catch {
    return false
  }
}

/**
 * Resolve ordered HuggingFace endpoints for local ONNX model downloads:
 * - Explicit non-default user endpoints are honored exclusively (no unexpected third-party spillover).
 * - Default `https://huggingface.co` automatically pairs with `https://hf-mirror.com` for China
 *   mainland proxy-free resilience, preferring the mirror first on Chinese system locales while
 *   keeping the opposite endpoint as automatic failover.
 * - Optional `HF_ENDPOINT` env override (when distinct from default) is prepended cleanly.
 */
export function resolveHfCandidateEndpoints(
  configuredEndpoint?: string | null,
  options?: {
    readonly locale?: string
    readonly env?: Readonly<Record<string, string | undefined>>
  },
): readonly string[] {
  const normalized = ((configuredEndpoint ?? '').trim() || DEFAULT_HF_ENDPOINT).replace(/\/+$/, '')
  if (normalized.toLowerCase() !== DEFAULT_HF_ENDPOINT) {
    return [normalized]
  }
  const env = options?.env ?? process.env
  const preferMirror = isChineseRuntimeLocale(options?.locale, env)
  const ordered: string[] = []
  const pushUnique = (value: string | null) => {
    if (!value) return
    const key = value.toLowerCase()
    if (!ordered.some(existing => existing.toLowerCase() === key)) {
      ordered.push(value)
    }
  }
  const envOverride = normalizeHttpOriginEndpoint(env.HF_ENDPOINT)
  if (envOverride && envOverride.toLowerCase() !== DEFAULT_HF_ENDPOINT) {
    pushUnique(envOverride)
  }
  if (preferMirror) {
    pushUnique(DEFAULT_HF_MIRROR_ENDPOINT)
    pushUnique(DEFAULT_HF_ENDPOINT)
  } else {
    pushUnique(DEFAULT_HF_ENDPOINT)
    pushUnique(DEFAULT_HF_MIRROR_ENDPOINT)
  }
  return ordered
}

export const DEFAULT_MEMORY_EMBEDDING_CONFIG: MemoryEmbeddingConfig = Object.freeze({
  mode: 'local',
  apiProvider: '',
  localModel: DEFAULT_LOCAL_EMBEDDING_MODEL,
  hfEndpoint: DEFAULT_HF_ENDPOINT,
  apiBaseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  apiModel: 'text-embedding-3-small',
})

export interface EmbeddingUsageMeta {
  readonly provider: string
  readonly model: string
  readonly promptTokens: number
  readonly durationMs: number
  /** Unique per-batch ID for idempotent usage-ledger deduplication (`M07`). */
  readonly batchId?: string
}

export interface EmbedBatchResult {
  readonly modelKey: string
  readonly dim: number
  readonly vectors: readonly Float32Array[]
  /** Populated only when a paid/remote HTTP API provider was called (for `core-infra` ledger). */
  readonly apiUsage?: EmbeddingUsageMeta
}

export function normalizeEmbeddingConfig(
  raw?: Partial<MemoryEmbeddingConfig> | null,
): MemoryEmbeddingConfig {
  const mode = raw?.mode ?? 'local'
  const normalizedMode =
    mode === 'local' || mode === 'openai_compatible' || mode === 'gemini' || mode === 'disabled'
      ? mode
      : 'local'
  const rawApiProvider = raw?.apiProvider
  const apiProvider: '' | 'openai_compatible' | 'gemini' =
    normalizedMode === 'openai_compatible' || normalizedMode === 'gemini'
      ? normalizedMode
      : rawApiProvider === 'openai_compatible' || rawApiProvider === 'gemini'
        ? rawApiProvider
        : ''
  return {
    mode: normalizedMode,
    apiProvider,
    localModel: (raw?.localModel ?? '').trim() || DEFAULT_LOCAL_EMBEDDING_MODEL,
    hfEndpoint: ((raw?.hfEndpoint ?? '').trim() || DEFAULT_HF_ENDPOINT).replace(/\/+$/, ''),
    apiBaseUrl: ((raw?.apiBaseUrl ?? '').trim() || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    apiKey: (raw?.apiKey ?? '').trim(),
    apiModel: (raw?.apiModel ?? '').trim() || 'text-embedding-3-small',
  }
}

export function computeEmbeddingModelKey(cfg: MemoryEmbeddingConfig): string {
  switch (cfg.mode) {
    case 'disabled':
      return ''
    case 'local':
      return `local:${cfg.localModel}`
    case 'openai_compatible':
      return `openai:${cfg.apiBaseUrl}:${cfg.apiModel}`
    case 'gemini':
      return `gemini:${cfg.apiModel || 'gemini-embedding-001'}`
  }
}

function normalizeHfEndpointForKey(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, '')
  try {
    const parsed = new URL(trimmed)
    const normalizedPath = parsed.pathname.replace(/\/+$/, '')
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${normalizedPath}${parsed.search}`
  } catch {
    return trimmed
  }
}

function computeLocalDownloadPlanKey(cfg: MemoryEmbeddingConfig): string {
  return `local:${cfg.localModel}@${normalizeHfEndpointForKey(cfg.hfEndpoint)}`
}

function isLoopbackEmbeddingEndpoint(apiBaseUrl: string): boolean {
  try {
    const host = new URL(apiBaseUrl).hostname.toLowerCase()
    if (
      host === 'localhost' ||
      host === '::1' ||
      host === '[::1]' ||
      host === '0.0.0.0'
    ) {
      return true
    }
    const ipv4 = host.match(/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
    if (ipv4) {
      return Number(ipv4[1]) <= 255 && Number(ipv4[2]) <= 255 && Number(ipv4[3]) <= 255
    }
    return false
  } catch {
    return false
  }
}

function isRemoteEmbeddingConfigured(cfg: MemoryEmbeddingConfig): boolean {
  if (cfg.mode === 'gemini') {
    return Boolean(cfg.apiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)
  }
  if (cfg.mode === 'openai_compatible') {
    if (cfg.apiKey || process.env.OPENAI_API_KEY) return true
    return isLoopbackEmbeddingEndpoint(cfg.apiBaseUrl)
  }
  return false
}

export function l2NormalizeInPlace(vec: Float32Array): Float32Array {
  let normSq = 0
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i]!
    normSq += v * v
  }
  if (normSq > 0) {
    const inv = 1 / Math.sqrt(normSq)
    for (let i = 0; i < vec.length; i += 1) {
      vec[i]! *= inv
    }
  }
  return vec
}

export function dotProductNormalized(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < len; i += 1) {
    sum += a[i]! * b[i]!
  }
  return sum
}

export function float32ToBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength)
}

export function blobToFloat32(blob: Uint8Array): Float32Array {
  if (blob.byteOffset % 4 === 0) {
    return new Float32Array(blob.buffer, blob.byteOffset, Math.floor(blob.byteLength / 4))
  }
  const copy = new Uint8Array(blob.byteLength)
  copy.set(blob)
  return new Float32Array(copy.buffer)
}

function sanitizeModelSlugForPath(modelId: string): string {
  return modelId.replace(/[^A-Za-z0-9._-]+/g, '--').replace(/^-+|-+$/g, '') || 'default-model'
}

const REQUIRED_LOCAL_ONNX_FILES = [
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/model_quantized.onnx',
] as const

export function resolveLocalModelDir(modelsCacheRootDir: string, modelId: string): string {
  return join(modelsCacheRootDir, sanitizeModelSlugForPath(modelId))
}

export function areLocalModelFilesCached(modelsCacheRootDir: string, modelId: string): boolean {
  const dir = resolveLocalModelDir(modelsCacheRootDir, modelId)
  return REQUIRED_LOCAL_ONNX_FILES.every(rel => existsSync(join(dir, rel)))
}

export interface EmbeddingEngineRuntimeState {
  readonly mode: MemoryEmbeddingConfig['mode']
  readonly modelKey: string
  readonly state: 'disabled' | 'idle' | 'downloading' | 'ready' | 'failed'
  readonly downloadedBytes: number
  readonly totalBytes: number
  readonly errorMessage?: string
  readonly retryAfterMs?: number
}

const FIRST_BYTE_RESPONSE_TIMEOUT_MS = 15_000
const SINGLE_FILE_DOWNLOAD_TIMEOUT_MS = 300_000
/** Lock stale threshold MUST strictly exceed `SINGLE_FILE_DOWNLOAD_TIMEOUT_MS` (`R2-P2-01`). */
const STALE_LOCK_MS = 360_000
const LOCK_HEARTBEAT_MS = 5_000
const LOCK_WAIT_DEADLINE_MS = 900_000
const BACKOFF_SCHEDULE_MS = [0, 15_000, 60_000, 180_000] as const

interface DownloadLockOwnerPayload {
  readonly pid: number
  readonly token: string
  readonly startedAt: number
}

interface AcquiredDownloadLock {
  readonly token: string
  readonly reclaimedStaleTokens: readonly string[]
  refresh(): void
  stillOwnsLock(): boolean
  assertStillOwnsLock(): void
  release(): void
}

function readLockOwnerToken(lockPath: string): string | null {
  if (!existsSync(lockPath)) return null
  try {
    const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<DownloadLockOwnerPayload>
    return typeof raw?.token === 'string' && raw.token.length > 0 ? raw.token : null
  } catch {
    return null
  }
}

class DownloadLockOwnershipLostError extends Error {
  constructor() {
    super('[apsis-memory] Local model download lock ownership lost to another worker.')
    this.name = 'DownloadLockOwnershipLostError'
  }
}

class DownloadPlanSupersededError extends Error {
  constructor() {
    super('[apsis-memory] Local model download plan was superseded by updated configuration.')
    this.name = 'DownloadPlanSupersededError'
  }
}

interface PartResumeMetadata {
  readonly url: string
  readonly etag?: string
  readonly lastModified?: string
}

function readPartResumeMeta(metaPath: string): PartResumeMetadata | null {
  if (!existsSync(metaPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<PartResumeMetadata>
    if (typeof parsed?.url !== 'string' || parsed.url.length === 0) return null
    return {
      url: parsed.url,
      ...(typeof parsed.etag === 'string' && parsed.etag.length > 0 ? { etag: parsed.etag } : {}),
      ...(typeof parsed.lastModified === 'string' && parsed.lastModified.length > 0
        ? { lastModified: parsed.lastModified }
        : {}),
    }
  } catch {
    return null
  }
}

function removeFileStrict(filePath: string): void {
  if (!existsSync(filePath)) return
  rmSync(filePath, { force: true })
  if (existsSync(filePath)) {
    throw new Error(`[apsis-memory] Failed to remove stale partial artifact "${filePath}".`)
  }
}

function tryAcquireDownloadLock(
  lockPath: string,
  reclaimedStaleTokens: readonly string[] = [],
  depth = 0,
): AcquiredDownloadLock | null {
  mkdirSync(dirname(lockPath), { recursive: true })
  const myToken = randomUUID()
  const payload: DownloadLockOwnerPayload = {
    pid: process.pid,
    token: myToken,
    startedAt: Date.now(),
  }

  try {
    const fd = openSync(lockPath, 'wx')
    try {
      writeSync(fd, JSON.stringify(payload))
    } finally {
      closeSync(fd)
    }

    const stillOwnsLock = (): boolean => readLockOwnerToken(lockPath) === myToken
    const refresh = (): void => {
      if (!stillOwnsLock()) return
      try {
        const now = new Date()
        utimesSync(lockPath, now, now)
      } catch {
        // Ignore transient utimes error
      }
    }

    const heartbeat = setInterval(() => {
      if (!stillOwnsLock()) {
        clearInterval(heartbeat)
        return
      }
      refresh()
    }, LOCK_HEARTBEAT_MS)
    heartbeat.unref?.()

    return {
      token: myToken,
      reclaimedStaleTokens: [...reclaimedStaleTokens],
      refresh,
      stillOwnsLock,
      assertStillOwnsLock() {
        if (!stillOwnsLock()) {
          throw new DownloadLockOwnershipLostError()
        }
      },
      release() {
        clearInterval(heartbeat)
        try {
          // NEVER delete a lock file if another worker replaced/acquired it (`R2-P2-01`)!
          if (stillOwnsLock()) {
            rmSync(lockPath, { force: true })
          }
        } catch {
          // Ignore cleanup race
        }
      },
    }
  } catch {
    if (depth >= 3) return null
    try {
      const st = statSync(lockPath)
      if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
        const staleToken = readLockOwnerToken(lockPath)
        if (staleToken === null || readLockOwnerToken(lockPath) === staleToken) {
          rmSync(lockPath, { force: true })
          const nextReclaimed =
            staleToken && !reclaimedStaleTokens.includes(staleToken)
              ? [...reclaimedStaleTokens, staleToken]
              : reclaimedStaleTokens
          return tryAcquireDownloadLock(lockPath, nextReclaimed, depth + 1)
        }
      }
    } catch {
      // Lock vanished concurrently
    }
    return null
  }
}

function reclaimStaleTokenStagingFiles(modelDir: string, lock: AcquiredDownloadLock): void {
  if (lock.reclaimedStaleTokens.length === 0 || !lock.stillOwnsLock()) return
  for (const rawToken of lock.reclaimedStaleTokens) {
    const safeToken = rawToken.replace(/[^a-zA-Z0-9_-]/g, '')
    if (!safeToken || !lock.stillOwnsLock()) continue
    for (const rel of REQUIRED_LOCAL_ONNX_FILES) {
      const target = join(modelDir, rel)
      for (const staleFile of [
        `${target}.${safeToken}.tmp`,
        `${target}.part.meta.json.${safeToken}.tmp`,
      ]) {
        if (!lock.stillOwnsLock()) return
        try {
          rmSync(staleFile, { force: true })
        } catch {
          // Best-effort reclamation of dead worker's private staging files
        }
      }
    }
  }
}

function looksLikeHtmlGatewayPage(headBytes: Uint8Array, contentType: string): boolean {
  if (/text\/html|application\/xhtml\+xml/i.test(contentType)) {
    return true
  }
  const sample = Buffer.from(headBytes).toString('utf8').trimStart().slice(0, 96).toLowerCase()
  return sample.startsWith('<!doctype html') || sample.startsWith('<html') || sample.startsWith('<head')
}

function extractStrongEtag(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  // RFC 9110 §8.8.3 & §13.1.5: only syntactically valid strong entity-tags (`"..."`,
  // never weak `W/"..."`) may be sent in `If-Range` or used to combine byte ranges.
  if (!/^"[^"\r\n]*"$/.test(trimmed)) return undefined
  return trimmed
}

function parseStrictContentRange(
  header: string | null,
): { readonly start: number; readonly end: number; readonly total: number } | null {
  if (!header) return null
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim())
  if (!m) return null
  const start = Number(m[1])
  const end = Number(m[2])
  const total = Number(m[3])
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    total <= 0 ||
    end >= total
  ) {
    return null
  }
  return { start, end, total }
}

function waitForWriteStreamClose(ws: ReturnType<typeof createWriteStream>): Promise<void> {
  // Never short-circuit on `ws.destroyed`: an in-flight async open/write can still complete
  // until the stream actually emits `close` (`ws.closed === true`) (`D3-R4-01`).
  if (ws.closed) return Promise.resolve()
  return new Promise<void>(resolve => {
    const done = () => {
      ws.off('close', done)
      resolve()
    }
    ws.once('close', done)
    if (!ws.destroyed) {
      ws.destroy()
    }
    if (ws.closed) {
      done()
    }
  })
}

async function downloadFileStreamingWithResume(
  url: string,
  destPath: string,
  options?: {
    readonly timeoutMs?: number
    readonly headerTimeoutMs?: number
    readonly fetchImpl?: typeof fetch
    readonly signal?: AbortSignal
    readonly lock?: AcquiredDownloadLock
    readonly onFileProgress?: (fileDownloadedBytes: number, expectedFileTotal: number) => void
  },
): Promise<void> {
  if (existsSync(destPath)) return
  const assertCanMutateFiles = (): void => {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new DownloadPlanSupersededError()
    }
    options?.lock?.assertStillOwnsLock()
  }
  const canPersistSharedPart = (): boolean => {
    if (options?.signal?.aborted) return false
    if (options?.lock && !options.lock.stillOwnsLock()) return false
    return true
  }
  assertCanMutateFiles()
  mkdirSync(dirname(destPath), { recursive: true })

  const partPath = `${destPath}.part`
  const metaPath = `${destPath}.part.meta.json`
  const stagingToken = (options?.lock?.token ?? randomUUID()).replace(/[^a-zA-Z0-9_-]/g, '')
  const tmpPath = `${destPath}.${stagingToken}.tmp`
  const metaTmpPath = `${metaPath}.${stagingToken}.tmp`
  let resumeOffset = 0
  let resumeStrongEtag: string | undefined
  if (existsSync(partPath)) {
    const existingMeta = readPartResumeMeta(metaPath)
    // RFC 9110 §13.1.5: only resume when both exact URL AND a strong ETag validator are recorded.
    // Weak ETags (`W/"..."`) and validator-less/legacy date-only sidecars are discarded and re-fetched cleanly.
    const existingStrongEtag = extractStrongEtag(existingMeta?.etag)
    if (existingMeta && existingMeta.url === url && existingStrongEtag) {
      try {
        const size = statSync(partPath).size
        if (size > 0) {
          resumeOffset = size
          resumeStrongEtag = existingStrongEtag
        } else {
          assertCanMutateFiles()
          removeFileStrict(partPath)
          removeFileStrict(metaPath)
        }
      } catch {
        assertCanMutateFiles()
        removeFileStrict(partPath)
        removeFileStrict(metaPath)
      }
    } else {
      assertCanMutateFiles()
      removeFileStrict(partPath)
      removeFileStrict(metaPath)
    }
  } else if (existsSync(metaPath)) {
    assertCanMutateFiles()
    removeFileStrict(metaPath)
  }

  const timeoutMs = options?.timeoutMs ?? SINGLE_FILE_DOWNLOAD_TIMEOUT_MS
  const headerTimeoutMs = Math.min(options?.headerTimeoutMs ?? FIRST_BYTE_RESPONSE_TIMEOUT_MS, timeoutMs)
  const fetchFn = options?.fetchImpl ?? fetch
  const ctrl = new AbortController()
  const onParentAbort = () => {
    ctrl.abort(
      options?.signal?.reason instanceof Error
        ? options.signal.reason
        : new DownloadPlanSupersededError(),
    )
  }
  if (options?.signal) {
    if (options.signal.aborted) onParentAbort()
    else options.signal.addEventListener('abort', onParentAbort, { once: true })
  }
  const timer = setTimeout(() => ctrl.abort(new Error(`Download timed out after ${String(timeoutMs)}ms`)), timeoutMs)
  timer.unref?.()
  const headerTimer = setTimeout(
    () => ctrl.abort(new Error(`Response headers timed out after ${String(headerTimeoutMs)}ms`)),
    headerTimeoutMs,
  )
  headerTimer.unref?.()

  try {
    const headers: Record<string, string> = {}
    if (resumeOffset > 0 && resumeStrongEtag) {
      headers.range = `bytes=${String(resumeOffset)}-`
      headers['if-range'] = resumeStrongEtag
    }

    let res: Response
    try {
      res = await fetchFn(url, { headers, signal: ctrl.signal })
    } finally {
      clearTimeout(headerTimer)
    }
    // Re-verify lock ownership & cancellation IMMEDIATELY after network wait before touching any file!
    assertCanMutateFiles()

    const restartFromScratch = (): Promise<void> => {
      assertCanMutateFiles()
      void res.body?.cancel().catch(() => {})
      removeFileStrict(partPath)
      removeFileStrict(metaPath)
      clearTimeout(timer)
      options?.signal?.removeEventListener('abort', onParentAbort)
      return downloadFileStreamingWithResume(url, destPath, options)
    }

    // HTTP 416 Range Not Satisfiable -> reset corrupt `.part` and retry cleanly from byte 0
    if (res.status === 416 && resumeOffset > 0) {
      return restartFromScratch()
    }
    if (!res.ok) {
      throw new Error(`HTTP ${String(res.status)} downloading ${url}`)
    }

    const contentType = res.headers.get('content-type') ?? ''
    if (/text\/html|application\/xhtml\+xml/i.test(contentType)) {
      throw new Error(`Proxy/gateway returned HTML instead of model artifact for ${url}`)
    }

    const responseStrongEtag = extractStrongEtag(res.headers.get('etag'))
    const contentLenHeader = res.headers.get('content-length')?.trim() ?? ''
    const hasContentLenHeader = contentLenHeader.length > 0
    const parsedContentLen = /^\d+$/.test(contentLenHeader) ? Number(contentLenHeader) : Number.NaN
    const validContentLen =
      hasContentLenHeader && Number.isSafeInteger(parsedContentLen) && parsedContentLen >= 0

    let isPartial = false
    let effectiveStart = 0
    let expectedResponseBytes = 0
    let expectedFullObjectSize = 0

    if (res.status === 206) {
      if (resumeOffset <= 0 || !resumeStrongEtag) {
        void res.body?.cancel().catch(() => {})
        throw new Error(`Unexpected HTTP 206 response for non-range request ${url}`)
      }
      const cr = parseStrictContentRange(res.headers.get('content-range'))
      const rangeSpan = cr ? cr.end - cr.start + 1 : 0
      const validatorMatched = responseStrongEtag === resumeStrongEtag
      // Distinguish omitted Content-Length from explicit `Content-Length: 0` or malformed length (`D3-R4-03`).
      const lengthMatched = !hasContentLenHeader || (validContentLen && parsedContentLen === rangeSpan)
      if (!cr || cr.start !== resumeOffset || !validatorMatched || !lengthMatched) {
        // Mismatched range start, inconsistent Content-Length (including 0), missing/wildcard Content-Range,
        // or stale/weak validator -> never splice; reset `.part` once and retry cleanly from byte 0 (`D3-R3-01/02`, `D3-R4-03`).
        return restartFromScratch()
      }
      isPartial = true
      effectiveStart = resumeOffset
      expectedResponseBytes = rangeSpan
      expectedFullObjectSize = cr.total
    } else {
      if (hasContentLenHeader && (!validContentLen || parsedContentLen === 0)) {
        void res.body?.cancel().catch(() => {})
        throw new Error(`Invalid or empty Content-Length (${contentLenHeader}) downloading ${url}`)
      }
      expectedResponseBytes = validContentLen ? parsedContentLen : 0
      expectedFullObjectSize = validContentLen ? parsedContentLen : 0
    }

    if (!res.body) {
      throw new Error(`Empty response body downloading ${url}`)
    }

    assertCanMutateFiles()
    options?.lock?.refresh()
    let fileDownloaded = effectiveStart
    let receivedThisResponse = 0
    if (effectiveStart > 0 || expectedFullObjectSize > 0) {
      options?.onFileProgress?.(fileDownloaded, expectedFullObjectSize)
      // Re-verify immediately after initial progress callback so synchronous cancel never creates any file (`D3-R3-03`).
      assertCanMutateFiles()
    }

    /**
     * Atomically save private `.tmp` back into shared `.part` + `.part.meta.json`.
     * CRITICAL (`D3-R4-02`): invalidate old sidecar metadata strictly BEFORE replacing `.part`
     * so a failed sidecar write can NEVER leave new `.part` paired with an old strong ETag.
     */
    const persistSharedPartial = (): void => {
      if (!canPersistSharedPart() || !existsSync(tmpPath)) {
        rmSync(tmpPath, { force: true, maxRetries: 3, retryDelay: 30 })
        return
      }
      let tmpSize = 0
      try {
        tmpSize = statSync(tmpPath).size
      } catch {
        tmpSize = 0
      }
      if (tmpSize <= 0) {
        rmSync(tmpPath, { force: true, maxRetries: 3, retryDelay: 30 })
        return
      }
      try {
        assertCanMutateFiles()
        // Step 1: Strictly invalidate any prior strong-ETag sidecar BEFORE replacing `.part`.
        removeFileStrict(metaPath)
        // Step 2: Promote private staging file to shared `.part`.
        assertCanMutateFiles()
        renameSyncWithRetry(tmpPath, partPath)
        // Step 3: Write new sidecar atomically via temp + rename; if this fails, `.part` stays sidecar-less (non-resumable).
        const nextMeta: PartResumeMetadata = {
          url,
          ...(responseStrongEtag ? { etag: responseStrongEtag } : {}),
        }
        assertCanMutateFiles()
        writeFileSync(metaTmpPath, JSON.stringify(nextMeta), 'utf8')
        assertCanMutateFiles()
        renameSyncWithRetry(metaTmpPath, metaPath)
      } catch {
        rmSync(tmpPath, { force: true, maxRetries: 3, retryDelay: 30 })
        rmSync(metaTmpPath, { force: true, maxRetries: 3, retryDelay: 30 })
        if (canPersistSharedPart()) {
          try {
            rmSync(metaPath, { force: true })
          } catch {
            // Best-effort invalidation
          }
        }
      }
    }

    // Isolate active writes inside a lock-token-scoped `.tmp` file so a worker that loses the lock
    // mid-stream can never touch another worker's shared `.part` or `.part.meta.json` (`D3-R3-03`).
    if (isPartial) {
      assertCanMutateFiles()
      renameSyncWithRetry(partPath, tmpPath)
    } else if (existsSync(tmpPath)) {
      rmSync(tmpPath, { force: true })
    }

    let htmlGatewayDetected = false
    let writeError: Error | null = null
    const ws = createWriteStream(tmpPath, {
      flags: isPartial ? 'a' : 'w',
      autoClose: true,
      emitClose: true,
    })
    ws.on('error', err => {
      writeError ??= err instanceof Error ? err : new Error(String(err))
      if (!ctrl.signal.aborted) {
        ctrl.abort(writeError)
      }
    })

    const reader = res.body.getReader()
    try {
      let checkedHeader = isPartial
      let lastLockTouchAt = Date.now()
      let lastLockVerifyAt = 0

      while (true) {
        if (writeError) throw writeError
        if (ctrl.signal.aborted) {
          throw ctrl.signal.reason instanceof Error
            ? ctrl.signal.reason
            : new Error('Download aborted')
        }
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        if (writeError) throw writeError

        const nowMs = Date.now()
        if (lastLockVerifyAt === 0 || nowMs - lastLockVerifyAt >= 500) {
          lastLockVerifyAt = nowMs
          assertCanMutateFiles()
        }
        if (nowMs - lastLockTouchAt >= 150) {
          lastLockTouchAt = nowMs
          options?.lock?.refresh()
        }

        if (!checkedHeader) {
          checkedHeader = true
          if (looksLikeHtmlGatewayPage(value.subarray(0, Math.min(128, value.byteLength)), contentType)) {
            htmlGatewayDetected = true
            throw new Error(`Gateway returned HTML body instead of binary/JSON artifact for ${url}`)
          }
        }

        fileDownloaded += value.byteLength
        receivedThisResponse += value.byteLength
        options?.onFileProgress?.(fileDownloaded, expectedFullObjectSize)
        // Re-check abort and write errors immediately after progress callback before committing bytes (`D3-R3-03`).
        if (writeError) throw writeError
        if (ctrl.signal.aborted || options?.signal?.aborted) {
          throw (options?.signal?.reason instanceof Error
            ? options.signal.reason
            : ctrl.signal.reason instanceof Error
              ? ctrl.signal.reason
              : new DownloadPlanSupersededError())
        }
        if (!ws.write(value)) {
          await new Promise<void>((resolveDrain, rejectDrain) => {
            const cleanupDrain = () => {
              ws.off('drain', onDrain)
              ws.off('error', onErr)
              ws.off('close', onClose)
              ctrl.signal.removeEventListener('abort', onAbort)
            }
            const onDrain = () => { cleanupDrain(); resolveDrain() }
            const onErr = (err: Error) => {
              writeError ??= err
              cleanupDrain()
              rejectDrain(err)
            }
            const onClose = () => {
              cleanupDrain()
              rejectDrain(writeError ?? new Error(`Write stream closed prematurely for ${url}`))
            }
            const onAbort = () => {
              cleanupDrain()
              rejectDrain(
                writeError ??
                  (ctrl.signal.reason instanceof Error ? ctrl.signal.reason : new Error('Download aborted')),
              )
            }
            if (writeError) return onErr(writeError)
            if (ws.closed || ws.destroyed) return onClose()
            if (ctrl.signal.aborted) return onAbort()
            ws.once('drain', onDrain)
            ws.once('error', onErr)
            ws.once('close', onClose)
            ctrl.signal.addEventListener('abort', onAbort, { once: true })
          })
        }
      }

      // Wait for BOTH `finish` AND `close` (`ws.closed === true`) with zero write errors (`D3-R4-01`).
      await new Promise<void>((resolveEnd, rejectEnd) => {
        if (writeError) return rejectEnd(writeError)
        let finished = ws.writableFinished
        const cleanupEnd = () => {
          ws.off('error', onErr)
          ws.off('finish', onFinish)
          ws.off('close', onClose)
        }
        const onErr = (err: Error) => {
          writeError ??= err
        }
        const onFinish = () => {
          finished = true
        }
        const onClose = () => {
          cleanupEnd()
          if (writeError) rejectEnd(writeError)
          else if (!finished) rejectEnd(new Error(`Write stream closed before finishing for ${url}`))
          else resolveEnd()
        }
        if (ws.closed) return onClose()
        ws.on('error', onErr)
        ws.once('finish', onFinish)
        ws.once('close', onClose)
        ws.end()
      })
    } catch (streamErr) {
      try {
        await reader.cancel()
      } catch {
        // Ignore reader cancel error
      }
      // Always wait for real FD closure (`ws.closed === true`) BEFORE saving/removing `.tmp` (`D3-R4-01`).
      await waitForWriteStreamClose(ws)
      const preservePart =
        !htmlGatewayDetected &&
        !writeError &&
        !ctrl.signal.aborted &&
        canPersistSharedPart()
      if (preservePart) {
        persistSharedPartial()
      } else {
        rmSync(tmpPath, { force: true, maxRetries: 3, retryDelay: 30 })
      }
      throw writeError ?? streamErr
    }

    // Re-verify BOTH lock ownership AND cancellation after stream close before validation/promotion (`D3-R2-02`)!
    assertCanMutateFiles()
    const finalSize = statSync(tmpPath).size
    // Unconditionally verify `finalSize === effectiveStart + receivedThisResponse` even when Content-Length is absent (`D3-R4-01`).
    if (
      finalSize === 0 ||
      finalSize !== effectiveStart + receivedThisResponse ||
      (expectedResponseBytes > 0 && receivedThisResponse !== expectedResponseBytes) ||
      (expectedFullObjectSize > 0 && finalSize !== expectedFullObjectSize)
    ) {
      if (finalSize > 0 && finalSize === effectiveStart + receivedThisResponse && canPersistSharedPart()) {
        persistSharedPartial()
      } else {
        rmSync(tmpPath, { force: true, maxRetries: 3, retryDelay: 30 })
      }
      throw new Error(
        `Incomplete download for ${url} (got ${String(finalSize)} bytes, expected ${String(
          expectedFullObjectSize || effectiveStart + receivedThisResponse,
        )})`,
      )
    }

    // Integrity check before promoting `.tmp` -> final cache path (`CR-P2-11`)
    if (destPath.endsWith('.json')) {
      try {
        const parsed = JSON.parse(readFileSync(tmpPath, 'utf8')) as unknown
        if (!parsed || typeof parsed !== 'object') {
          throw new Error('Parsed JSON is not an object')
        }
      } catch (e) {
        rmSync(tmpPath, { force: true, maxRetries: 3, retryDelay: 30 })
        if (canPersistSharedPart()) {
          rmSync(partPath, { force: true })
          rmSync(metaPath, { force: true })
        }
        throw new Error(`Corrupt JSON artifact downloaded from ${url}: ${String(e)}`)
      }
    } else if (destPath.endsWith('.onnx') && finalSize < 64) {
      rmSync(tmpPath, { force: true, maxRetries: 3, retryDelay: 30 })
      if (canPersistSharedPart()) {
        rmSync(partPath, { force: true })
        rmSync(metaPath, { force: true })
      }
      throw new Error(`Suspiciously small ONNX binary (${String(finalSize)}B) from ${url}`)
    }

    // Final lock + cancellation guard right before atomic rename (`R2-P2-01`, `D2-14`, `D3-R2-02`)!
    assertCanMutateFiles()
    renameSyncWithRetry(tmpPath, destPath)
    if (canPersistSharedPart()) {
      try {
        rmSync(partPath, { force: true })
        rmSync(metaPath, { force: true })
      } catch {
        // Best-effort sidecar cleanup after final file is promoted
      }
    }
  } finally {
    for (const privateTmp of [tmpPath, metaTmpPath]) {
      if (existsSync(privateTmp)) {
        try {
          rmSync(privateTmp, { force: true, maxRetries: 3, retryDelay: 30 })
        } catch {
          // Ignore best-effort private staging cleanup
        }
      }
    }
    clearTimeout(headerTimer)
    clearTimeout(timer)
    options?.signal?.removeEventListener('abort', onParentAbort)
  }
}

export async function downloadModelFileWithEndpointFailover(
  endpoints: readonly string[],
  localModel: string,
  relPath: string,
  destPath: string,
  options?: {
    readonly startIndex?: number
    readonly timeoutMs?: number
    readonly headerTimeoutMs?: number
    readonly fetchImpl?: typeof fetch
    readonly signal?: AbortSignal
    readonly lock?: AcquiredDownloadLock
    readonly onFileProgress?: (fileDownloadedBytes: number, expectedFileTotal: number) => void
  },
): Promise<number> {
  if (endpoints.length === 0) {
    throw new Error('No HuggingFace download endpoints configured')
  }
  const start = Math.max(0, Math.min(options?.startIndex ?? 0, endpoints.length - 1))
  const order: number[] = []
  for (let offset = 0; offset < endpoints.length; offset += 1) {
    order.push((start + offset) % endpoints.length)
  }

  let lastError: unknown
  for (let attempt = 0; attempt < order.length; attempt += 1) {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new DownloadPlanSupersededError()
    }
    const idx = order[attempt]!
    const endpoint = endpoints[idx]!.replace(/\/+$/, '')
    const url = `${endpoint}/${localModel}/resolve/main/${relPath}`
    if (attempt > 0) {
      // Strictly clear any `.part` + sidecar left by a failed host before switching endpoints.
      options?.lock?.assertStillOwnsLock()
      removeFileStrict(`${destPath}.part`)
      removeFileStrict(`${destPath}.part.meta.json`)
      options?.onFileProgress?.(0, 0)
    }
    try {
      await downloadFileStreamingWithResume(url, destPath, {
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options?.headerTimeoutMs !== undefined ? { headerTimeoutMs: options.headerTimeoutMs } : {}),
        ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        ...(options?.lock !== undefined ? { lock: options.lock } : {}),
        ...(options?.onFileProgress !== undefined ? { onFileProgress: options.onFileProgress } : {}),
      })
      return idx
    } catch (err) {
      // Lock ownership loss or superseded download plan is fatal; never spill to another endpoint.
      if (
        err instanceof DownloadLockOwnershipLostError ||
        err instanceof DownloadPlanSupersededError ||
        options?.signal?.aborted ||
        (options?.lock && !options.lock.stillOwnsLock())
      ) {
        throw err
      }
      lastError = err
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'Model download failed'))
}

interface LoadedOnnxRuntime {
  readonly modelId: string
  readonly encodeOne: (text: string) => Promise<Float32Array>
  readonly release: () => Promise<void>
}

interface DownloadBackoffEntry {
  consecutiveFailures: number
  nextRetryAt: number
  lastError: string
  endpoint?: string
}

/**
 * Worker-resident Dual-Mode Embedding Engine:
 * - Lazily loads `onnxruntime-node` + `@huggingface/tokenizers` strictly inside `worker_thread`
 *   so Host main thread pays zero memory/CPU overhead;
 * - Never blocks foreground `800ms` recall if the local ONNX model is not yet downloaded OR not yet
 *   loaded into memory (warms up asynchronously while FTS5 serves immediately);
 * - Tracks in-flight native `onnxruntime-node` C++ calls (`InferenceSession.create` / `run` / `release`)
 *   so the parent thread never invokes `worker.terminate()` mid-N-API work (preventing Windows `0xC0000409`);
 * - Streaming `.part` + `Range` resume with source provenance sidecar, cross-worker `.download.lock`
 *   single-flight, HTML proxy interception guard, and per-endpoint exponential retry backoff (`CR-P2-11`).
 */
export class WorkerEmbeddingEngine {
  private loadedLocal: LoadedOnnxRuntime | null = null
  private loadingPromise: Promise<LoadedOnnxRuntime | null> | null = null
  private retiringLoadPromise: Promise<void> | null = null
  private loadingDownloadKey = ''
  private loadingGeneration = 0
  private activeDownloadAbort: AbortController | null = null
  private downloadedBytes = 0
  private totalBytes = 0
  private lastStatusEmitAt = 0
  private nativeBusyCount = 0
  private disposed = false
  private readonly nativeIdleWaiters: Array<() => void> = []
  private readonly backoffByKey = new Map<string, DownloadBackoffEntry>()
  /** P2-02: Only tracks OpenAI-compatible endpoints verified to succeed WITHOUT an API key (e.g. LAN Ollama). */
  private readonly verifiedKeylessOpenAiModelKeys = new Set<string>()

  constructor(
    private readonly modelsCacheRootDir: string,
    private readonly onStatusChange?: () => void,
    private readonly onNativeBusyChange?: (busy: boolean) => void,
    private readonly onLocalReady?: () => void,
  ) {}

  get hasInFlightNativeWork(): boolean {
    return this.nativeBusyCount > 0
  }

  private beginNativeOp(): void {
    this.nativeBusyCount += 1
    if (this.nativeBusyCount === 1) {
      try {
        this.onNativeBusyChange?.(true)
      } catch {
        // Isolate callback error
      }
    }
  }

  private endNativeOp(): void {
    this.nativeBusyCount = Math.max(0, this.nativeBusyCount - 1)
    if (this.nativeBusyCount === 0) {
      try {
        this.onNativeBusyChange?.(false)
      } catch {
        // Isolate callback error
      }
      while (this.nativeIdleWaiters.length > 0) {
        const resolve = this.nativeIdleWaiters.shift()
        resolve?.()
      }
    }
  }

  private waitForNativeIdle(): Promise<void> {
    if (this.nativeBusyCount === 0) return Promise.resolve()
    return new Promise<void>(resolve => {
      this.nativeIdleWaiters.push(resolve)
    })
  }

  private trackRetiringLoad(promise: Promise<unknown> | null): void {
    if (!promise) return
    const prev = this.retiringLoadPromise
    const combined = Promise.allSettled([prev ?? Promise.resolve(), promise]).then(() => {})
    this.retiringLoadPromise = combined
    void combined.finally(() => {
      if (this.retiringLoadPromise === combined) {
        this.retiringLoadPromise = null
      }
    })
  }

  /**
   * Kick off non-blocking background ONNX initialization ONLY when the local model files are
   * already cached on disk (zero network I/O when absent). Also cancels any superseded in-flight
   * download plan while retaining its retirement promise so a subsequent load cleanly takes over
   * `.download.lock` and stale native init cannot replace a newer runtime (`D3-R2-05`, `D3-R3-04`).
   */
  warmupIfCached(rawConfig: MemoryEmbeddingConfig): void {
    if (this.disposed) return
    const cfg = normalizeEmbeddingConfig(rawConfig)
    const nextPlanKey = cfg.mode === 'local' ? computeLocalDownloadPlanKey(cfg) : ''
    if (this.loadingPromise && this.loadingDownloadKey !== nextPlanKey) {
      this.trackRetiringLoad(this.loadingPromise)
      this.loadingGeneration += 1
      this.activeDownloadAbort?.abort(new DownloadPlanSupersededError())
      this.activeDownloadAbort = null
      this.loadingDownloadKey = ''
      this.loadingPromise = null
      this.emitStatusChanged(false)
    }
    if (cfg.mode !== 'local') return
    if (this.loadedLocal && this.loadedLocal.modelId === cfg.localModel) return
    if (!areLocalModelFilesCached(this.modelsCacheRootDir, cfg.localModel)) return
    void this.ensureLocalLoaded(cfg, false).catch(() => null)
  }

  /**
   * Wait for any in-flight native ONNX `create`/`run` operation to settle and release the session
   * cleanly so the worker thread can exit with code 0 without risking Windows `0xC0000409`.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    this.loadingGeneration += 1
    this.activeDownloadAbort?.abort(new DownloadPlanSupersededError())
    this.activeDownloadAbort = null
    const pendingLoad = this.loadingPromise
    const pendingRetiring = this.retiringLoadPromise
    if (pendingLoad) {
      await pendingLoad.catch(() => null)
    }
    if (pendingRetiring) {
      await pendingRetiring.catch(() => null)
    }
    await this.waitForNativeIdle()
    const current = this.loadedLocal
    this.loadedLocal = null
    if (current) {
      await current.release().catch(() => {})
    }
  }

  private emitStatusChanged(throttled = false): void {
    if (!this.onStatusChange) return
    const now = Date.now()
    if (throttled && now - this.lastStatusEmitAt < 250) return
    this.lastStatusEmitAt = now
    try {
      this.onStatusChange()
    } catch {
      // Isolate callback error
    }
  }

  private resolveBackoffFilePath(localModel: string): string {
    return join(resolveLocalModelDir(this.modelsCacheRootDir, localModel), '.download-backoff.json')
  }

  private getBackoffEntry(
    key: string,
    localModel?: string,
    hfEndpoint?: string,
  ): DownloadBackoffEntry | undefined {
    const inMem = this.backoffByKey.get(key)
    if (inMem) return inMem
    if (!localModel) return undefined
    const file = this.resolveBackoffFilePath(localModel)
    if (!existsSync(file)) return undefined
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<DownloadBackoffEntry>
      if (
        typeof parsed?.consecutiveFailures === 'number' &&
        typeof parsed?.nextRetryAt === 'number' &&
        typeof parsed?.lastError === 'string'
      ) {
        const expectedEndpoint = hfEndpoint ? normalizeHfEndpointForKey(hfEndpoint) : undefined
        const persistedEndpoint =
          typeof parsed.endpoint === 'string' && parsed.endpoint.trim().length > 0
            ? normalizeHfEndpointForKey(parsed.endpoint)
            : undefined
        if (expectedEndpoint && persistedEndpoint && persistedEndpoint !== expectedEndpoint) {
          return undefined
        }
        const entry: DownloadBackoffEntry = {
          consecutiveFailures: parsed.consecutiveFailures,
          nextRetryAt: parsed.nextRetryAt,
          lastError: parsed.lastError,
          ...(persistedEndpoint ? { endpoint: persistedEndpoint } : {}),
        }
        this.backoffByKey.set(key, entry)
        return entry
      }
    } catch {
      // Ignore malformed backoff file
    }
    return undefined
  }

  getRuntimeStatus(rawConfig: MemoryEmbeddingConfig): EmbeddingEngineRuntimeState {
    const cfg = normalizeEmbeddingConfig(rawConfig)
    const modelKey = computeEmbeddingModelKey(cfg)
    if (cfg.mode === 'disabled' || !modelKey) {
      return {
        mode: 'disabled',
        modelKey: '',
        state: 'disabled',
        downloadedBytes: 0,
        totalBytes: 0,
      }
    }

    if (cfg.mode !== 'local') {
      const verifiedKeyless =
        cfg.mode === 'openai_compatible' && this.verifiedKeylessOpenAiModelKeys.has(modelKey)
      return {
        mode: cfg.mode,
        modelKey,
        state: isRemoteEmbeddingConfigured(cfg) || verifiedKeyless ? 'ready' : 'idle',
        downloadedBytes: 0,
        totalBytes: 0,
      }
    }

    if (
      (this.loadedLocal && this.loadedLocal.modelId === cfg.localModel) ||
      areLocalModelFilesCached(this.modelsCacheRootDir, cfg.localModel)
    ) {
      return {
        mode: 'local',
        modelKey,
        state: 'ready',
        downloadedBytes: this.downloadedBytes,
        totalBytes: this.totalBytes,
      }
    }

    const downloadKey = computeLocalDownloadPlanKey(cfg)
    if (this.loadingPromise && this.loadingDownloadKey === downloadKey) {
      return {
        mode: 'local',
        modelKey,
        state: 'downloading',
        downloadedBytes: this.downloadedBytes,
        totalBytes: this.totalBytes,
      }
    }

    const backoff = this.getBackoffEntry(downloadKey, cfg.localModel, cfg.hfEndpoint)
    if (backoff && backoff.consecutiveFailures > 0) {
      const retryAfterMs = Math.max(0, backoff.nextRetryAt - Date.now())
      return {
        mode: 'local',
        modelKey,
        state: 'failed',
        downloadedBytes: this.downloadedBytes,
        totalBytes: this.totalBytes,
        errorMessage: backoff.lastError,
        ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
      }
    }

    return {
      mode: 'local',
      modelKey,
      state: 'idle',
      downloadedBytes: 0,
      totalBytes: 0,
    }
  }

  private recordDownloadFailure(
    key: string,
    localModel: string,
    hfEndpoint: string,
    err: unknown,
  ): void {
    const prev = this.getBackoffEntry(key, localModel, hfEndpoint)
    const count = (prev?.consecutiveFailures ?? 0) + 1
    // 1st transient failure allows immediate retry (`0ms` for fast glitch recovery); 2nd+ backs off (`15s -> 60s -> 180s`)
    const delayMs = BACKOFF_SCHEDULE_MS[Math.min(count - 1, BACKOFF_SCHEDULE_MS.length - 1)] ?? 180_000
    const nextEntry: DownloadBackoffEntry = {
      consecutiveFailures: count,
      nextRetryAt: Date.now() + delayMs,
      lastError: err instanceof Error ? err.message : String(err),
      endpoint: normalizeHfEndpointForKey(hfEndpoint),
    }
    this.backoffByKey.set(key, nextEntry)
    try {
      const file = this.resolveBackoffFilePath(localModel)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify(nextEntry), 'utf8')
    } catch {
      // Best-effort persistence across worker restarts (`R2-P2-01`)
    }
    this.emitStatusChanged(false)
  }

  private clearDownloadFailure(key: string, localModel: string): void {
    this.backoffByKey.delete(key)
    try {
      rmSync(this.resolveBackoffFilePath(localModel), { force: true })
    } catch {
      // Ignore
    }
    this.emitStatusChanged(false)
  }

  private isInBackoffWindow(
    key: string,
    localModel: string,
    hfEndpoint: string,
    forceWait: boolean,
  ): boolean {
    if (forceWait) return false
    const entry = this.getBackoffEntry(key, localModel, hfEndpoint)
    if (!entry) return false
    return Date.now() < entry.nextRetryAt
  }

  private startLocalLoad(
    cfg: MemoryEmbeddingConfig,
    downloadKey: string,
    waitIfLockedByOtherWorker: boolean,
    swallowError: boolean,
  ): Promise<LoadedOnnxRuntime | null> {
    if (this.loadingPromise && this.loadingDownloadKey !== downloadKey) {
      this.trackRetiringLoad(this.loadingPromise)
      this.activeDownloadAbort?.abort(new DownloadPlanSupersededError())
    }
    const priorRetiring = this.retiringLoadPromise
    const generation = ++this.loadingGeneration
    const abortCtrl = new AbortController()
    this.loadingDownloadKey = downloadKey
    this.activeDownloadAbort = abortCtrl
    this.downloadedBytes = 0
    this.totalBytes = 0
    const rawPromise = this.loadLocalInternal(
      cfg,
      downloadKey,
      waitIfLockedByOtherWorker,
      abortCtrl.signal,
      generation,
      priorRetiring,
    )
    const handled = (swallowError ? rawPromise.catch(() => null) : rawPromise).finally(() => {
      if (this.loadingGeneration === generation) {
        this.loadingPromise = null
        if (this.activeDownloadAbort === abortCtrl) {
          this.activeDownloadAbort = null
        }
      }
      this.emitStatusChanged(false)
    })
    this.loadingPromise = handled
    this.emitStatusChanged(false)
    return handled
  }

  private async ensureLocalLoaded(
    cfg: MemoryEmbeddingConfig,
    allowDownloadWait: boolean,
  ): Promise<LoadedOnnxRuntime | null> {
    if (this.disposed) return null
    if (this.loadedLocal && this.loadedLocal.modelId === cfg.localModel) {
      return this.loadedLocal
    }

    const downloadKey = computeLocalDownloadPlanKey(cfg)
    const alreadyCached = areLocalModelFilesCached(this.modelsCacheRootDir, cfg.localModel)
    if (!allowDownloadWait) {
      // Never block the 800ms foreground recall hot path — neither on network downloads NOR on cold
      // ONNX tokenizer/session initialization (~600-1400ms on first load). Kick off background warmup
      // and return null immediately so FTS5 serves in <5ms while ONNX finishes warming up.
      if (!alreadyCached && this.isInBackoffWindow(downloadKey, cfg.localModel, cfg.hfEndpoint, false)) {
        return null
      }
      if (!this.loadingPromise || this.loadingDownloadKey !== downloadKey) {
        this.startLocalLoad(cfg, downloadKey, false, true)
      }
      return null
    }

    if (this.loadingPromise && this.loadingDownloadKey === downloadKey) {
      return this.loadingPromise
    }

    return this.startLocalLoad(cfg, downloadKey, true, false)
  }

  private async loadLocalInternal(
    cfg: MemoryEmbeddingConfig,
    downloadKey: string,
    waitIfLockedByOtherWorker: boolean,
    signal: AbortSignal,
    generation: number,
    priorRetiring: Promise<void> | null,
  ): Promise<LoadedOnnxRuntime | null> {
    const isStale = (): boolean =>
      this.disposed || signal.aborted || this.loadingGeneration !== generation

    const modelDir = resolveLocalModelDir(this.modelsCacheRootDir, cfg.localModel)
    const candidateEndpoints = resolveHfCandidateEndpoints(cfg.hfEndpoint)
    const lockPath = join(modelDir, '.download.lock')

    if (!areLocalModelFilesCached(this.modelsCacheRootDir, cfg.localModel) && priorRetiring) {
      // Wait for any cancelled in-process load (including one cancelled via `warmupIfCached`)
      // to release `.download.lock` before attempting non-blocking acquisition (`D3-R3-04`).
      await priorRetiring.catch(() => null)
      if (isStale()) return null
    }

    if (!areLocalModelFilesCached(this.modelsCacheRootDir, cfg.localModel)) {
      let acquiredLock = tryAcquireDownloadLock(lockPath)
      if (!acquiredLock) {
        if (!waitIfLockedByOtherWorker) {
          // Another worker is already downloading this shared model; yield cleanly without duplicate HTTP traffic!
          return null
        }
        const deadline = Date.now() + LOCK_WAIT_DEADLINE_MS
        while (!acquiredLock && Date.now() < deadline) {
          if (signal.aborted || this.disposed) return null
          if (areLocalModelFilesCached(this.modelsCacheRootDir, cfg.localModel)) break
          await new Promise(r => setTimeout(r, 150))
          acquiredLock = tryAcquireDownloadLock(lockPath)
        }
      }

      if (acquiredLock) {
        // Reclaim any dead worker's token-scoped staging `.tmp` files for known model assets (`D3-R4-04`).
        reclaimStaleTokenStagingFiles(modelDir, acquiredLock)
      }

      if (!areLocalModelFilesCached(this.modelsCacheRootDir, cfg.localModel)) {
        if (!acquiredLock) {
          throw new Error(
            `[apsis-memory] Timed out waiting for shared model download lock at "${lockPath}".`,
          )
        }
        try {
          const perFileBytes = new Map<string, number>()
          const perFileTotals = new Map<string, number>()
          for (const rel of REQUIRED_LOCAL_ONNX_FILES) {
            const existingPath = join(modelDir, rel)
            if (existsSync(existingPath)) {
              try {
                const sz = statSync(existingPath).size
                perFileBytes.set(rel, sz)
                perFileTotals.set(rel, sz)
              } catch {
                // Ignore
              }
            }
          }
          const recomputeTotals = (): void => {
            if (signal.aborted) return
            let sumDown = 0
            let sumTot = 0
            for (const v of perFileBytes.values()) sumDown += v
            for (const v of perFileTotals.values()) sumTot += v
            this.downloadedBytes = sumDown
            this.totalBytes = sumTot
          }
          recomputeTotals()
          this.emitStatusChanged(false)

          let preferredEndpointIdx = 0
          for (const rel of REQUIRED_LOCAL_ONNX_FILES) {
            if (signal.aborted) throw new DownloadPlanSupersededError()
            const target = join(modelDir, rel)
            if (!existsSync(target)) {
              preferredEndpointIdx = await downloadModelFileWithEndpointFailover(
                candidateEndpoints,
                cfg.localModel,
                rel,
                target,
                {
                  startIndex: preferredEndpointIdx,
                  signal,
                  lock: acquiredLock,
                  onFileProgress: (fileDown, fileExpectedTotal) => {
                    perFileBytes.set(rel, fileDown)
                    if (fileExpectedTotal > 0) {
                      perFileTotals.set(rel, fileExpectedTotal)
                    } else if (fileDown === 0) {
                      perFileTotals.delete(rel)
                    }
                    recomputeTotals()
                    this.emitStatusChanged(true)
                  },
                },
              )
            }
          }
          this.clearDownloadFailure(downloadKey, cfg.localModel)
        } catch (err) {
          const isCancelledOrLost =
            err instanceof DownloadLockOwnershipLostError ||
            err instanceof DownloadPlanSupersededError ||
            signal.aborted ||
            !acquiredLock.stillOwnsLock()
          if (!isCancelledOrLost) {
            this.recordDownloadFailure(downloadKey, cfg.localModel, cfg.hfEndpoint, err)
          }
          throw err
        } finally {
          acquiredLock.release()
        }
      } else {
        acquiredLock?.release()
      }
    }

    if (isStale()) return null

    // Mark native init busy BEFORE loading tokenizer / ONNX so parent never races worker.terminate()
    this.beginNativeOp()
    let tokenizer: InstanceType<(typeof import('@huggingface/tokenizers'))['Tokenizer']>
    let ort: typeof import('onnxruntime-node')
    let session: import('onnxruntime-node').InferenceSession
    try {
      const [tokenizerRaw, tokenizerCfgRaw] = await Promise.all([
        readFile(join(modelDir, 'tokenizer.json'), 'utf8'),
        readFile(join(modelDir, 'tokenizer_config.json'), 'utf8'),
      ])
      if (isStale()) return null

      const { Tokenizer } = await import('@huggingface/tokenizers')
      const tokenizerJson = JSON.parse(tokenizerRaw) as Record<string, unknown>
      const tokenizerCfg = JSON.parse(tokenizerCfgRaw) as Record<string, unknown>
      tokenizer = new Tokenizer(tokenizerJson, tokenizerCfg)
      if (isStale()) return null

      ort = await import('onnxruntime-node')
      session = await ort.InferenceSession.create(join(modelDir, 'onnx/model_quantized.onnx'), {
        executionProviders: ['cpu'],
        intraOpNumThreads: 2,
      })
    } finally {
      this.endNativeOp()
    }

    let activeRuns = 0
    let releaseRequested = false
    let released = false
    let releasePromise: Promise<void> | null = null
    const releaseIdleWaiters: Array<() => void> = []
    const release = (): Promise<void> => {
      releaseRequested = true
      if (releasePromise) return releasePromise
      releasePromise = (async () => {
        if (activeRuns > 0) {
          await new Promise<void>(resolve => {
            releaseIdleWaiters.push(resolve)
          })
        }
        if (released) return
        released = true
        this.beginNativeOp()
        try {
          await session.release?.()
        } finally {
          this.endNativeOp()
        }
      })()
      return releasePromise
    }

    // Re-check BOTH cancellation AND load generation after native session init so a superseded
    // slower model can never overwrite a newer runtime or release an in-use session (`D3-R3-04`).
    if (isStale()) {
      await release().catch(() => {})
      return null
    }

    const hasTokenTypeIds = session.inputNames.includes('token_type_ids')
    const primaryOutName = session.outputNames[0]!

    const encodeOne = async (text: string): Promise<Float32Array> => {
      if (this.disposed || released || releaseRequested) {
        throw new Error('ONNX runtime has been released')
      }
      activeRuns += 1
      try {
        const enc = tokenizer.encode(text, { return_token_type_ids: true })
        const seqLen = Math.max(1, Math.min(enc.ids.length, 256))
        const ids = BigInt64Array.from(enc.ids.slice(0, seqLen).map(BigInt))
        const mask = BigInt64Array.from(enc.attention_mask.slice(0, seqLen).map(BigInt))

        const feeds: Record<string, import('onnxruntime-node').Tensor> = {
          input_ids: new ort.Tensor('int64', ids, [1, seqLen]),
          attention_mask: new ort.Tensor('int64', mask, [1, seqLen]),
        }
        if (hasTokenTypeIds) {
          const typeIds = BigInt64Array.from(
            (enc.token_type_ids ?? new Array<number>(seqLen).fill(0)).slice(0, seqLen).map(BigInt),
          )
          feeds.token_type_ids = new ort.Tensor('int64', typeIds, [1, seqLen])
        }

        this.beginNativeOp()
        let output: import('onnxruntime-node').InferenceSession.OnnxValueMapType
        try {
          output = await session.run(feeds)
        } finally {
          this.endNativeOp()
        }
        const lastHidden = output[primaryOutName]
        if (!lastHidden) {
          throw new Error(`Missing ONNX output "${primaryOutName}"`)
        }

        const hiddenDim = Number(lastHidden.dims[2] ?? 384)
        const data = lastHidden.data as Float32Array
        const pooled = new Float32Array(hiddenDim)
        let maskSum = 0

        for (let t = 0; t < seqLen; t += 1) {
          const m = enc.attention_mask[t] ?? 0
          if (m === 0) continue
          maskSum += m
          const rowOffset = t * hiddenDim
          for (let d = 0; d < hiddenDim; d += 1) {
            pooled[d]! += (data[rowOffset + d] ?? 0) * m
          }
        }

        const denom = maskSum > 0 ? maskSum : 1
        for (let d = 0; d < hiddenDim; d += 1) {
          pooled[d]! /= denom
        }
        return l2NormalizeInPlace(pooled)
      } finally {
        activeRuns = Math.max(0, activeRuns - 1)
        if (activeRuns === 0 && releaseRequested) {
          while (releaseIdleWaiters.length > 0) {
            releaseIdleWaiters.shift()?.()
          }
        }
      }
    }

    if (isStale()) {
      await release().catch(() => {})
      return null
    }

    const prevLoaded = this.loadedLocal
    const loaded: LoadedOnnxRuntime = {
      modelId: cfg.localModel,
      encodeOne,
      release,
    }
    this.loadedLocal = loaded
    if (prevLoaded && prevLoaded !== loaded) {
      void prevLoaded.release().catch(() => {})
    }
    try {
      this.onLocalReady?.()
    } catch {
      // Isolate callback error
    }
    return loaded
  }

  async embedBatch(
    texts: readonly string[],
    rawConfig: MemoryEmbeddingConfig,
    options?: { readonly allowDownloadWait?: boolean; readonly timeoutMs?: number },
  ): Promise<EmbedBatchResult | null> {
    const cfg = normalizeEmbeddingConfig(rawConfig)
    const modelKey = computeEmbeddingModelKey(cfg)
    if (!modelKey || texts.length === 0) return null

    if (cfg.mode === 'local') {
      const runtime = await this.ensureLocalLoaded(cfg, options?.allowDownloadWait ?? false)
      if (!runtime) return null

      const vectors: Float32Array[] = []
      for (const t of texts) {
        vectors.push(await runtime.encodeOne(t))
      }
      return {
        modelKey,
        dim: vectors[0]?.length ?? 384,
        vectors,
      }
    }

    if (cfg.mode === 'openai_compatible') {
      return this.embedOpenAiCompatible(texts, cfg, modelKey, options?.timeoutMs ?? 8_000)
    }

    if (cfg.mode === 'gemini') {
      return this.embedGemini(texts, cfg, modelKey, options?.timeoutMs ?? 8_000)
    }

    return null
  }

  private async embedOpenAiCompatible(
    texts: readonly string[],
    cfg: MemoryEmbeddingConfig,
    modelKey: string,
    timeoutMs: number,
  ): Promise<EmbedBatchResult | null> {
    const startedAt = Date.now()
    const apiKey = cfg.apiKey || process.env.OPENAI_API_KEY || ''
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    }
    if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`
    }

    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    timer.unref?.()

    try {
      const res = await fetch(`${cfg.apiBaseUrl}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: cfg.apiModel,
          input: texts,
        }),
        signal: ctrl.signal,
      })
      if (!res.ok) return null

      const json = (await res.json()) as {
        data?: { embedding?: number[]; index?: number }[]
        usage?: { prompt_tokens?: number; total_tokens?: number }
      }
      if (!Array.isArray(json.data) || json.data.length !== texts.length) return null

      const sorted = [...json.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      const vectors = sorted.map(item => l2NormalizeInPlace(Float32Array.from(item.embedding ?? [])))
      const dim = vectors[0]?.length ?? 0
      if (dim === 0) return null

      if (!apiKey && !this.verifiedKeylessOpenAiModelKeys.has(modelKey)) {
        this.verifiedKeylessOpenAiModelKeys.add(modelKey)
        this.emitStatusChanged()
      }

      const estTokens = texts.reduce((acc, s) => acc + Math.max(1, Math.ceil(s.length / 2.5)), 0)
      const promptTokens = Number(json.usage?.total_tokens ?? json.usage?.prompt_tokens ?? estTokens)

      return {
        modelKey,
        dim,
        vectors,
        apiUsage: {
          provider: cfg.apiBaseUrl.includes('11434') ? 'ollama' : 'openai-compatible',
          model: cfg.apiModel,
          promptTokens,
          durationMs: Date.now() - startedAt,
        },
      }
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  private async embedGemini(
    texts: readonly string[],
    cfg: MemoryEmbeddingConfig,
    modelKey: string,
    timeoutMs: number,
  ): Promise<EmbedBatchResult | null> {
    const startedAt = Date.now()
    const apiKey = cfg.apiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || ''
    if (!apiKey) return null

    const modelName = (cfg.apiModel || 'gemini-embedding-001').replace(/^models\//, '')
    const endpoint =
      cfg.apiBaseUrl && !cfg.apiBaseUrl.includes('api.openai.com')
        ? cfg.apiBaseUrl
        : 'https://generativelanguage.googleapis.com/v1beta'

    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    timer.unref?.()

    try {
      const requests = texts.map(t => ({
        model: `models/${modelName}`,
        content: { parts: [{ text: t }] },
      }))

      const res = await fetch(`${endpoint}/models/${modelName}:batchEmbedContents`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({ requests }),
        signal: ctrl.signal,
      })
      if (!res.ok) return null

      const json = (await res.json()) as {
        embeddings?: { values?: number[] }[]
      }
      if (!Array.isArray(json.embeddings) || json.embeddings.length !== texts.length) return null

      const vectors = json.embeddings.map(e => l2NormalizeInPlace(Float32Array.from(e.values ?? [])))
      const dim = vectors[0]?.length ?? 0
      if (dim === 0) return null

      const estTokens = texts.reduce((acc, s) => acc + Math.max(1, Math.ceil(s.length / 2.5)), 0)
      return {
        modelKey,
        dim,
        vectors,
        apiUsage: {
          provider: 'google-gemini',
          model: modelName,
          promptTokens: estTokens,
          durationMs: Date.now() - startedAt,
        },
      }
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }
}
