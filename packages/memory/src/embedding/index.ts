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

function tryAcquireDownloadLock(lockPath: string): AcquiredDownloadLock | null {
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
      refresh,
      stillOwnsLock,
      assertStillOwnsLock() {
        if (!stillOwnsLock()) {
          throw new Error('[apsis-memory] Local model download lock ownership lost to another worker.')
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
    try {
      const st = statSync(lockPath)
      if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
        const staleToken = readLockOwnerToken(lockPath)
        if (staleToken === null || readLockOwnerToken(lockPath) === staleToken) {
          rmSync(lockPath, { force: true })
          return tryAcquireDownloadLock(lockPath)
        }
      }
    } catch {
      // Lock vanished concurrently
    }
    return null
  }
}

function looksLikeHtmlGatewayPage(headBytes: Uint8Array, contentType: string): boolean {
  if (/text\/html|application\/xhtml\+xml/i.test(contentType)) {
    return true
  }
  const sample = Buffer.from(headBytes).toString('utf8').trimStart().slice(0, 96).toLowerCase()
  return sample.startsWith('<!doctype html') || sample.startsWith('<html') || sample.startsWith('<head')
}

async function downloadFileStreamingWithResume(
  url: string,
  destPath: string,
  options?: {
    readonly timeoutMs?: number
    readonly lock?: AcquiredDownloadLock
    readonly onFileProgress?: (fileDownloadedBytes: number, expectedFileTotal: number) => void
  },
): Promise<void> {
  if (existsSync(destPath)) return
  options?.lock?.assertStillOwnsLock()
  mkdirSync(dirname(destPath), { recursive: true })

  const partPath = `${destPath}.part`
  let resumeOffset = 0
  if (existsSync(partPath)) {
    try {
      resumeOffset = Math.max(0, statSync(partPath).size)
    } catch {
      resumeOffset = 0
    }
  }

  const timeoutMs = options?.timeoutMs ?? SINGLE_FILE_DOWNLOAD_TIMEOUT_MS
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  timer.unref?.()

  try {
    const headers: Record<string, string> = {}
    if (resumeOffset > 0) {
      headers.range = `bytes=${String(resumeOffset)}-`
    }

    const res = await fetch(url, { headers, signal: ctrl.signal })
    // HTTP 416 Range Not Satisfiable -> reset corrupt `.part` and retry cleanly from byte 0
    if (res.status === 416 && resumeOffset > 0) {
      options?.lock?.assertStillOwnsLock()
      rmSync(partPath, { force: true })
      clearTimeout(timer)
      return downloadFileStreamingWithResume(url, destPath, options)
    }
    if (!res.ok) {
      throw new Error(`HTTP ${String(res.status)} downloading ${url}`)
    }

    const contentType = res.headers.get('content-type') ?? ''
    if (/text\/html|application\/xhtml\+xml/i.test(contentType)) {
      throw new Error(`Proxy/gateway returned HTML instead of model artifact for ${url}`)
    }

    const isPartial = res.status === 206 && resumeOffset > 0
    const effectiveStart = isPartial ? resumeOffset : 0
    const rawContentLen = Number(res.headers.get('content-length') ?? '0')
    const expectedTotal =
      Number.isFinite(rawContentLen) && rawContentLen > 0 ? effectiveStart + rawContentLen : 0

    if (!res.body) {
      throw new Error(`Empty response body downloading ${url}`)
    }

    options?.lock?.assertStillOwnsLock()
    options?.lock?.refresh()
    let fileDownloaded = effectiveStart
    if (effectiveStart > 0 || expectedTotal > 0) {
      options?.onFileProgress?.(fileDownloaded, expectedTotal)
    }

    await new Promise<void>((resolveStream, rejectStream) => {
      const ws = createWriteStream(partPath, { flags: isPartial ? 'a' : 'w' })
      let settled = false
      let lastLockTouchAt = Date.now()
      let lastLockVerifyAt = 0

      const fail = (e: unknown): void => {
        if (settled) return
        settled = true
        ws.destroy()
        rejectStream(e instanceof Error ? e : new Error(String(e)))
      }

      ws.on('error', fail)

      void (async () => {
        const reader = res.body!.getReader()
        let checkedHeader = isPartial
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value || value.byteLength === 0) continue

            const nowMs = Date.now()
            if (lastLockVerifyAt === 0 || nowMs - lastLockVerifyAt >= 500) {
              lastLockVerifyAt = nowMs
              options?.lock?.assertStillOwnsLock()
            }
            if (nowMs - lastLockTouchAt >= 150) {
              lastLockTouchAt = nowMs
              options?.lock?.refresh()
            }

            if (!checkedHeader) {
              checkedHeader = true
              if (looksLikeHtmlGatewayPage(value.subarray(0, Math.min(128, value.byteLength)), contentType)) {
                rmSync(partPath, { force: true })
                throw new Error(`Gateway returned HTML body instead of binary/JSON artifact for ${url}`)
              }
            }

            fileDownloaded += value.byteLength
            options?.onFileProgress?.(fileDownloaded, expectedTotal)
            if (!ws.write(value)) {
              await new Promise<void>(r => ws.once('drain', r))
            }
          }
          ws.end(() => {
            if (!settled) {
              settled = true
              resolveStream()
            }
          })
        } catch (err) {
          try {
            await reader.cancel()
          } catch {
            // Ignore reader cancel error
          }
          fail(err)
        }
      })()
    })

    options?.lock?.assertStillOwnsLock()
    const finalSize = statSync(partPath).size
    if (finalSize === 0 || (expectedTotal > 0 && finalSize !== expectedTotal)) {
      throw new Error(
        `Incomplete download for ${url} (got ${String(finalSize)} bytes, expected ${String(expectedTotal)})`,
      )
    }

    // Integrity check before promoting `.part` -> final cache path (`CR-P2-11`)
    if (destPath.endsWith('.json')) {
      try {
        const parsed = JSON.parse(readFileSync(partPath, 'utf8')) as unknown
        if (!parsed || typeof parsed !== 'object') {
          throw new Error('Parsed JSON is not an object')
        }
      } catch (e) {
        rmSync(partPath, { force: true })
        throw new Error(`Corrupt JSON artifact downloaded from ${url}: ${String(e)}`)
      }
    } else if (destPath.endsWith('.onnx') && finalSize < 64) {
      rmSync(partPath, { force: true })
      throw new Error(`Suspiciously small ONNX binary (${String(finalSize)}B) from ${url}`)
    }

    // Re-verify lock ownership right before atomic rename (`R2-P2-01`, `D2-14`)!
    options?.lock?.assertStillOwnsLock()
    renameSyncWithRetry(partPath, destPath)
  } finally {
    clearTimeout(timer)
  }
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
}

/**
 * Worker-resident Dual-Mode Embedding Engine:
 * - Lazily loads `onnxruntime-node` + `@huggingface/tokenizers` strictly inside `worker_thread`
 *   so Host main thread pays zero memory/CPU overhead;
 * - Never blocks foreground `800ms` recall if the local ONNX model is not yet downloaded OR not yet
 *   loaded into memory (warms up asynchronously while FTS5 serves immediately);
 * - Tracks in-flight native `onnxruntime-node` C++ calls (`InferenceSession.create` / `run` / `release`)
 *   so the parent thread never invokes `worker.terminate()` mid-N-API work (preventing Windows `0xC0000409`);
 * - Streaming `.part` + `Range` resume, cross-worker `.download.lock` single-flight, HTML proxy
 *   interception guard, and exponential retry backoff (`CR-P2-11`).
 */
export class WorkerEmbeddingEngine {
  private loadedLocal: LoadedOnnxRuntime | null = null
  private loadingPromise: Promise<LoadedOnnxRuntime | null> | null = null
  private loadingModelKey = ''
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

  /**
   * Kick off non-blocking background ONNX initialization ONLY when the local model files are
   * already cached on disk (zero network I/O when absent).
   */
  warmupIfCached(rawConfig: MemoryEmbeddingConfig): void {
    if (this.disposed) return
    const cfg = normalizeEmbeddingConfig(rawConfig)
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
    const pendingLoad = this.loadingPromise
    if (pendingLoad) {
      await pendingLoad.catch(() => null)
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

  private getBackoffEntry(key: string, localModel?: string): DownloadBackoffEntry | undefined {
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
        const entry: DownloadBackoffEntry = {
          consecutiveFailures: parsed.consecutiveFailures,
          nextRetryAt: parsed.nextRetryAt,
          lastError: parsed.lastError,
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

    if (this.loadingPromise && this.loadingModelKey === modelKey) {
      return {
        mode: 'local',
        modelKey,
        state: 'downloading',
        downloadedBytes: this.downloadedBytes,
        totalBytes: this.totalBytes,
      }
    }

    const backoff = this.getBackoffEntry(modelKey, cfg.localModel)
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

  private recordDownloadFailure(key: string, localModel: string, err: unknown): void {
    const prev = this.getBackoffEntry(key, localModel)
    const count = (prev?.consecutiveFailures ?? 0) + 1
    // 1st transient failure allows immediate retry (`0ms` for fast glitch recovery); 2nd+ backs off (`15s -> 60s -> 180s`)
    const delayMs = BACKOFF_SCHEDULE_MS[Math.min(count - 1, BACKOFF_SCHEDULE_MS.length - 1)] ?? 180_000
    const nextEntry: DownloadBackoffEntry = {
      consecutiveFailures: count,
      nextRetryAt: Date.now() + delayMs,
      lastError: err instanceof Error ? err.message : String(err),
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

  private isInBackoffWindow(key: string, localModel: string, forceWait: boolean): boolean {
    if (forceWait) return false
    const entry = this.getBackoffEntry(key, localModel)
    if (!entry) return false
    return Date.now() < entry.nextRetryAt
  }

  private async ensureLocalLoaded(
    cfg: MemoryEmbeddingConfig,
    allowDownloadWait: boolean,
  ): Promise<LoadedOnnxRuntime | null> {
    if (this.disposed) return null
    const key = computeEmbeddingModelKey(cfg)
    if (this.loadedLocal && this.loadedLocal.modelId === cfg.localModel) {
      return this.loadedLocal
    }

    const alreadyCached = areLocalModelFilesCached(this.modelsCacheRootDir, cfg.localModel)
    if (!allowDownloadWait) {
      // Never block the 800ms foreground recall hot path — neither on network downloads NOR on cold
      // ONNX tokenizer/session initialization (~600-1400ms on first load). Kick off background warmup
      // and return null immediately so FTS5 serves in <5ms while ONNX finishes warming up.
      if (!alreadyCached && this.isInBackoffWindow(key, cfg.localModel, false)) {
        return null
      }
      if (!this.loadingPromise || this.loadingModelKey !== key) {
        this.loadingModelKey = key
        this.loadingPromise = this.loadLocalInternal(cfg, false)
          .catch(() => null)
          .finally(() => {
            if (this.loadingModelKey === key) {
              this.loadingPromise = null
            }
            this.emitStatusChanged(false)
          })
        this.emitStatusChanged(false)
      }
      return null
    }

    if (this.loadingPromise && this.loadingModelKey === key) {
      return this.loadingPromise
    }

    this.loadingModelKey = key
    this.loadingPromise = this.loadLocalInternal(cfg, true).finally(() => {
      if (this.loadingModelKey === key) {
        this.loadingPromise = null
      }
      this.emitStatusChanged(false)
    })
    this.emitStatusChanged(false)
    return this.loadingPromise
  }

  private async loadLocalInternal(
    cfg: MemoryEmbeddingConfig,
    waitIfLockedByOtherWorker: boolean,
  ): Promise<LoadedOnnxRuntime | null> {
    const key = computeEmbeddingModelKey(cfg)
    const modelDir = resolveLocalModelDir(this.modelsCacheRootDir, cfg.localModel)
    const baseUrl = `${cfg.hfEndpoint}/${cfg.localModel}/resolve/main`
    const lockPath = join(modelDir, '.download.lock')

    if (!areLocalModelFilesCached(this.modelsCacheRootDir, cfg.localModel)) {
      let acquiredLock = tryAcquireDownloadLock(lockPath)
      if (!acquiredLock) {
        if (!waitIfLockedByOtherWorker) {
          // Another worker is already downloading this shared model; yield cleanly without duplicate HTTP traffic!
          return null
        }
        const deadline = Date.now() + LOCK_WAIT_DEADLINE_MS
        while (!acquiredLock && Date.now() < deadline) {
          if (areLocalModelFilesCached(this.modelsCacheRootDir, cfg.localModel)) break
          await new Promise(r => setTimeout(r, 150))
          acquiredLock = tryAcquireDownloadLock(lockPath)
        }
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
            let sumDown = 0
            let sumTot = 0
            for (const v of perFileBytes.values()) sumDown += v
            for (const v of perFileTotals.values()) sumTot += v
            this.downloadedBytes = sumDown
            this.totalBytes = sumTot
          }
          recomputeTotals()
          this.emitStatusChanged(false)

          for (const rel of REQUIRED_LOCAL_ONNX_FILES) {
            const target = join(modelDir, rel)
            if (!existsSync(target)) {
              await downloadFileStreamingWithResume(`${baseUrl}/${rel}`, target, {
                lock: acquiredLock,
                onFileProgress: (fileDown, fileExpectedTotal) => {
                  perFileBytes.set(rel, fileDown)
                  if (fileExpectedTotal > 0) {
                    perFileTotals.set(rel, fileExpectedTotal)
                  }
                  recomputeTotals()
                  this.emitStatusChanged(true)
                },
              })
            }
          }
          this.clearDownloadFailure(key, cfg.localModel)
        } catch (err) {
          this.recordDownloadFailure(key, cfg.localModel, err)
          throw err
        } finally {
          acquiredLock.release()
        }
      } else {
        acquiredLock?.release()
      }
    }

    if (this.disposed) return null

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
      if (this.disposed) return null

      const { Tokenizer } = await import('@huggingface/tokenizers')
      const tokenizerJson = JSON.parse(tokenizerRaw) as Record<string, unknown>
      const tokenizerCfg = JSON.parse(tokenizerCfgRaw) as Record<string, unknown>
      tokenizer = new Tokenizer(tokenizerJson, tokenizerCfg)
      if (this.disposed) return null

      ort = await import('onnxruntime-node')
      session = await ort.InferenceSession.create(join(modelDir, 'onnx/model_quantized.onnx'), {
        executionProviders: ['cpu'],
        intraOpNumThreads: 2,
      })
    } finally {
      this.endNativeOp()
    }

    let released = false
    const release = async (): Promise<void> => {
      if (released) return
      released = true
      this.beginNativeOp()
      try {
        await session.release?.()
      } finally {
        this.endNativeOp()
      }
    }

    if (this.disposed) {
      await release().catch(() => {})
      return null
    }

    const hasTokenTypeIds = session.inputNames.includes('token_type_ids')
    const primaryOutName = session.outputNames[0]!

    const encodeOne = async (text: string): Promise<Float32Array> => {
      if (this.disposed || released) {
        throw new Error('ONNX runtime has been released')
      }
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
