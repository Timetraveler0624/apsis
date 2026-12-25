/**
 * Zero-external-dependency Chrome DevTools Protocol (CDP) client built on Node 24
 * built-in `WebSocket` and `fetch`.
 *
 * Supports:
 * - Managed browser `ws://` endpoints and custom remote CDP endpoints (`http://` or `ws://`)
 * - Flat target multiplexing (`Target.attachToTarget({ flatten: true })`)
 * - Per-command timeout + `AbortSignal` cancellation
 * - Bounded diagnostic ring buffers (console max 200, network max 200, downloads max 50)
 * - Auto-acked `Page.screencastFrame` delivery for on-demand live preview
 * - Injectable `WebSocket` factory & `fetch` for 100% deterministic unit tests
 */

import { join } from 'node:path'
import {
  formatSafeCdpEndpoint,
  sanitizeCdpErrorMessage,
  validateCustomCdpUrl,
  type UrlValidationOptions,
} from './security.js'
import type {
  BrowserConsoleEntry,
  BrowserDownloadEntry,
  BrowserFrameEvent,
  BrowserNetworkEntry,
} from './types.js'

export interface CdpWebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (ev: unknown) => void): void
  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (ev: unknown) => void): void
}

export type CdpWebSocketFactory = (url: string) => CdpWebSocketLike
export type CdpFetchLike = typeof fetch

export interface CdpProtocolEvent {
  readonly method: string
  readonly params?: Record<string, unknown>
  readonly sessionId?: string
}

export interface CdpTargetInfo {
  readonly targetId: string
  readonly type: string
  readonly title: string
  readonly url: string
  readonly attached?: boolean
}

export interface ResolvedCdpEndpoint {
  readonly wsUrl: string
  readonly browser?: string
  readonly protocolVersion?: string
  readonly targetsCount?: number
}

export interface CdpConnectOptions {
  readonly webSocketFactory?: CdpWebSocketFactory
  readonly connectTimeoutMs?: number
  readonly defaultCommandTimeoutMs?: number
  readonly downloadsDir?: string
  /** Set true ONLY for locally owned managed browsers; NEVER mutate download dir on remote_cdp. */
  readonly enableDownloadBehavior?: boolean
  /** Optional runtime policy enforced via CDP `Fetch.enable` / `Fetch.requestPaused`. */
  readonly requestUrlPolicy?: (url: string, resourceType?: string) => { readonly ok: boolean; readonly reason?: string }
  readonly signal?: AbortSignal
  readonly onDisconnect?: (reason: string) => void
}

export class CdpError extends Error {
  readonly code: string
  readonly cdpCode?: number

  constructor(code: string, message: string, cdpCode?: number) {
    super(message)
    this.name = 'CdpError'
    this.code = code
    if (cdpCode !== undefined) this.cdpCode = cdpCode
  }
}

const MAX_CONSOLE_ENTRIES = 200
const MAX_NETWORK_ENTRIES = 200
const MAX_DOWNLOAD_ENTRIES = 50
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
const DEFAULT_COMMAND_TIMEOUT_MS = 20_000
const MAX_CDP_HTTP_BODY_BYTES = 1024 * 1024

function defaultWebSocketFactory(url: string): CdpWebSocketLike {
  const WsCtor = (globalThis as unknown as { WebSocket?: new (u: string) => CdpWebSocketLike }).WebSocket
  if (typeof WsCtor !== 'function') {
    throw new CdpError(
      'WEBSOCKET_UNAVAILABLE',
      'Global WebSocket is unavailable in this Node.js runtime (requires Node >= 22).',
    )
  }
  return new WsCtor(url)
}

function pushBounded<T>(arr: T[], item: T, maxLen: number): void {
  arr.push(item)
  if (arr.length > maxLen) {
    arr.splice(0, arr.length - maxLen)
  }
}

function formatRemoteObject(arg: unknown): string {
  if (!arg || typeof arg !== 'object') return String(arg ?? '')
  const obj = arg as {
    readonly type?: string
    readonly value?: unknown
    readonly unserializableValue?: string
    readonly description?: string
  }
  if (obj.value !== undefined) {
    return typeof obj.value === 'string' ? obj.value : JSON.stringify(obj.value)
  }
  if (typeof obj.unserializableValue === 'string') return obj.unserializableValue
  if (typeof obj.description === 'string') return obj.description
  return `[${obj.type ?? 'object'}]`
}

function rewriteWsHostIfNeeded(httpEndpoint: string, advertisedWsUrl: string): string {
  try {
    const httpParsed = new URL(httpEndpoint)
    const wsParsed = new URL(advertisedWsUrl)
    const wsIsLoopback = wsParsed.hostname === '127.0.0.1' || wsParsed.hostname === 'localhost'
    const httpIsLoopback = httpParsed.hostname === '127.0.0.1' || httpParsed.hostname === 'localhost'
    if (wsIsLoopback && !httpIsLoopback) {
      wsParsed.hostname = httpParsed.hostname
      if (httpParsed.port) wsParsed.port = httpParsed.port
      if (httpParsed.protocol === 'https:') wsParsed.protocol = 'wss:'
      return wsParsed.href
    }
  } catch {
    // Keep original URL on parse failure
  }
  return advertisedWsUrl
}

function extractEventErrorDetail(ev: unknown): string {
  if (!ev || typeof ev !== 'object') return ''
  const obj = ev as { message?: unknown; error?: unknown; reason?: unknown; code?: unknown }
  if (typeof obj.message === 'string' && obj.message.trim()) return obj.message.trim()
  if (obj.error instanceof Error && obj.error.message.trim()) return obj.error.message.trim()
  if (typeof obj.error === 'string' && obj.error.trim()) return obj.error.trim()
  if (typeof obj.reason === 'string' && obj.reason.trim()) return obj.reason.trim()
  return ''
}

function buildSafeCdpConnectionError(
  code: string,
  prefix: string,
  rawUrl: string,
  detail?: unknown,
): CdpError {
  const safeEndpoint = formatSafeCdpEndpoint(rawUrl)
  const rawDetail =
    detail === undefined || detail === null || detail === ''
      ? ''
      : sanitizeCdpErrorMessage(detail, [rawUrl])
  const suffix = rawDetail ? `: ${rawDetail}` : ''
  return new CdpError(code, `${prefix} ${safeEndpoint}${suffix}`)
}

async function readBoundedJsonResponse(res: Response, url: string, maxBytes: number): Promise<unknown> {
  const safeEndpoint = formatSafeCdpEndpoint(url)
  const rawContentLen =
    res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : null
  if (rawContentLen) {
    const declared = Number(rawContentLen)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new CdpError(
        'CDP_RESPONSE_TOO_LARGE',
        `CDP endpoint ${safeEndpoint} response exceeded ${String(maxBytes)} byte limit.`,
      )
    }
  }

  let text: string
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined)
            throw new CdpError(
              'CDP_RESPONSE_TOO_LARGE',
              `CDP endpoint ${safeEndpoint} response exceeded ${String(maxBytes)} byte limit.`,
            )
          }
          chunks.push(value)
        }
      }
    } finally {
      reader.releaseLock?.()
    }
    text = Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8')
  } else if (typeof res.text === 'function') {
    text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new CdpError(
        'CDP_RESPONSE_TOO_LARGE',
        `CDP endpoint ${safeEndpoint} response exceeded ${String(maxBytes)} byte limit.`,
      )
    }
  } else {
    return await res.json()
  }

  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new CdpError(
      'CDP_INVALID_RESPONSE',
      `CDP endpoint ${safeEndpoint} returned invalid JSON.`,
    )
  }
}

async function fetchJsonWithTimeout(
  url: string,
  fetchFn: CdpFetchLike,
  timeoutMs: number,
  signal?: AbortSignal,
  maxBytes = MAX_CDP_HTTP_BODY_BYTES,
): Promise<unknown> {
  const safeEndpoint = formatSafeCdpEndpoint(url)
  const controller = new AbortController()
  let timedOut = false
  const onOuterAbort = (): void => controller.abort(signal?.reason)
  if (signal?.aborted) {
    throw new CdpError('ABORTED', `CDP endpoint discovery was aborted (${safeEndpoint}).`)
  }
  signal?.addEventListener('abort', onOuterAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`Timed out after ${String(timeoutMs)}ms`))
  }, timeoutMs)
  timer.unref?.()
  try {
    const res = await fetchFn(url, { signal: controller.signal, redirect: 'error' })
    if (!res.ok) {
      throw new CdpError(
        'CDP_HTTP_ERROR',
        `CDP endpoint ${safeEndpoint} responded with HTTP ${String(res.status)}.`,
      )
    }
    return await readBoundedJsonResponse(res, url, maxBytes)
  } catch (err) {
    if (err instanceof CdpError) throw err
    if (timedOut) {
      throw new CdpError(
        'CDP_TIMEOUT',
        `Timed out contacting CDP endpoint ${safeEndpoint} after ${String(timeoutMs)}ms.`,
      )
    }
    if (signal?.aborted) {
      throw new CdpError('ABORTED', `CDP endpoint discovery was aborted (${safeEndpoint}).`)
    }
    throw buildSafeCdpConnectionError('CDP_HTTP_ERROR', 'Failed to reach CDP endpoint', url, err)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onOuterAbort)
  }
}

/**
 * Resolve an HTTP(S) or WS(S) CDP debugging URL into a concrete browser WebSocket endpoint.
 */
export async function resolveCdpEndpoint(
  rawCdpUrl: string,
  options?: UrlValidationOptions & {
    readonly fetchFn?: CdpFetchLike
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
    readonly maxBodyBytes?: number
  },
): Promise<ResolvedCdpEndpoint> {
  const urlOpts: UrlValidationOptions = {
    ...(options?.blockedLocalPorts ? { blockedLocalPorts: options.blockedLocalPorts } : {}),
    ...(options?.extraBlockedHosts ? { extraBlockedHosts: options.extraBlockedHosts } : {}),
  }
  const validated = validateCustomCdpUrl(rawCdpUrl, urlOpts)
  if (!validated.ok || !validated.normalizedUrl) {
    throw new CdpError(
      'INVALID_CDP_URL',
      validated.ok ? 'CDP URL is empty.' : validated.reason,
    )
  }
  const normalized = validated.normalizedUrl
  const safeEndpoint = formatSafeCdpEndpoint(normalized)
  const parsed = new URL(normalized)
  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    return { wsUrl: normalized }
  }

  const fetchFn = options?.fetchFn ?? globalThis.fetch
  const timeoutMs = Math.max(1000, options?.timeoutMs ?? 8000)
  const maxBodyBytes = Math.max(1024, options?.maxBodyBytes ?? MAX_CDP_HTTP_BODY_BYTES)

  const versionUrl = new URL(normalized)
  versionUrl.pathname = `${versionUrl.pathname.replace(/\/+$/, '')}/json/version`
  const versionJson = (await fetchJsonWithTimeout(
    versionUrl.href,
    fetchFn,
    timeoutMs,
    options?.signal,
    maxBodyBytes,
  )) as Record<string, unknown>

  const rawWs =
    typeof versionJson?.webSocketDebuggerUrl === 'string' ? versionJson.webSocketDebuggerUrl.trim() : ''
  if (!rawWs) {
    throw new CdpError(
      'CDP_MISSING_WS_URL',
      `CDP endpoint ${safeEndpoint} did not return webSocketDebuggerUrl.`,
    )
  }

  const rewrittenWs = rewriteWsHostIfNeeded(normalized, rawWs)
  const wsCheck = validateCustomCdpUrl(rewrittenWs, urlOpts)
  if (!wsCheck.ok || !wsCheck.normalizedUrl) {
    throw new CdpError(
      'INVALID_CDP_WS_URL',
      wsCheck.ok ? 'CDP endpoint returned an empty WebSocket URL.' : wsCheck.reason,
    )
  }
  const wsProto = new URL(wsCheck.normalizedUrl).protocol.toLowerCase()
  if (wsProto !== 'ws:' && wsProto !== 'wss:') {
    throw new CdpError(
      'INVALID_CDP_WS_URL',
      `CDP endpoint ${safeEndpoint} returned a non-WebSocket debugger URL scheme "${wsProto}".`,
    )
  }

  let targetsCount: number | undefined
  try {
    const listUrl = new URL(normalized)
    listUrl.pathname = `${listUrl.pathname.replace(/\/+$/, '')}/json/list`
    const listJson = await fetchJsonWithTimeout(
      listUrl.href,
      fetchFn,
      Math.min(4000, timeoutMs),
      options?.signal,
      maxBodyBytes,
    )
    if (Array.isArray(listJson)) {
      targetsCount = listJson.filter(
        t => t && typeof t === 'object' && (t as { type?: unknown }).type === 'page',
      ).length
    }
  } catch {
    // Non-fatal; /json/list may be omitted on minimal CDP relays
  }

  return {
    wsUrl: wsCheck.normalizedUrl,
    ...(typeof versionJson.Browser === 'string' ? { browser: versionJson.Browser } : {}),
    ...(typeof versionJson['Protocol-Version'] === 'string'
      ? { protocolVersion: versionJson['Protocol-Version'] }
      : {}),
    ...(targetsCount !== undefined ? { targetsCount } : {}),
  }
}

/**
 * Probe a custom remote CDP URL (used by Settings / UI "Test Custom CDP" button) without persisting state.
 */
export async function probeRemoteCdp(
  rawCdpUrl: string,
  options?: UrlValidationOptions & {
    readonly fetchFn?: CdpFetchLike
    readonly webSocketFactory?: CdpWebSocketFactory
    readonly timeoutMs?: number
    readonly maxBodyBytes?: number
  },
): Promise<{
  readonly ok: boolean
  readonly browser?: string
  readonly protocolVersion?: string
  readonly targetsCount?: number
  readonly error?: string
}> {
  const urlOpts: UrlValidationOptions = {
    ...(options?.blockedLocalPorts ? { blockedLocalPorts: options.blockedLocalPorts } : {}),
    ...(options?.extraBlockedHosts ? { extraBlockedHosts: options.extraBlockedHosts } : {}),
  }
  const validated = validateCustomCdpUrl(rawCdpUrl, urlOpts)
  if (!validated.ok || !validated.normalizedUrl) {
    return {
      ok: false,
      error: validated.ok ? 'No custom CDP URL configured.' : validated.reason,
    }
  }

  const timeoutMs = Math.max(1000, options?.timeoutMs ?? 6000)
  let resolvedWsUrl: string | undefined
  try {
    const resolved = await resolveCdpEndpoint(validated.normalizedUrl, {
      ...urlOpts,
      ...(options?.fetchFn ? { fetchFn: options.fetchFn } : {}),
      ...(options?.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
      timeoutMs,
    })
    resolvedWsUrl = resolved.wsUrl
    if (resolved.browser) {
      return {
        ok: true,
        browser: resolved.browser,
        ...(resolved.protocolVersion ? { protocolVersion: resolved.protocolVersion } : {}),
        ...(resolved.targetsCount !== undefined ? { targetsCount: resolved.targetsCount } : {}),
      }
    }

    // Direct ws:// URL: connect briefly and query Browser.getVersion + Target.getTargets
    const client = await CdpClient.connect(resolved.wsUrl, {
      ...(options?.webSocketFactory ? { webSocketFactory: options.webSocketFactory } : {}),
      connectTimeoutMs: timeoutMs,
      defaultCommandTimeoutMs: timeoutMs,
    })
    try {
      const ver = await client.send<{ product?: string; protocolVersion?: string }>('Browser.getVersion')
      let targetsCount: number | undefined
      try {
        const targets = await client.listPageTargets()
        targetsCount = targets.length
      } catch {
        // Optional
      }
      return {
        ok: true,
        ...(ver.product ? { browser: ver.product } : {}),
        ...(ver.protocolVersion ? { protocolVersion: ver.protocolVersion } : {}),
        ...(targetsCount !== undefined ? { targetsCount } : {}),
      }
    } finally {
      await client.close({ closeBrowser: false })
    }
  } catch (err) {
    return {
      ok: false,
      error: sanitizeCdpErrorMessage(err, [rawCdpUrl, validated.normalizedUrl, resolvedWsUrl]),
    }
  }
}

interface PendingCommand {
  readonly method: string
  readonly sessionId?: string
  readonly resolve: (value: Record<string, unknown>) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly cleanupAbort?: () => void
}

export class CdpClient {
  private readonly ws: CdpWebSocketLike
  private readonly safeEndpoint: string
  private readonly rawWsUrl: string
  private readonly defaultCommandTimeoutMs: number
  private readonly downloadsDir: string | undefined
  private readonly requestUrlPolicy:
    | ((url: string, resourceType?: string) => { readonly ok: boolean; readonly reason?: string })
    | undefined
  private readonly onDisconnect: ((reason: string) => void) | undefined

  private nextId = 1
  private closed = false
  private readyForDisconnectCallback = false
  private frameSeq = 0
  private readonly pending = new Map<number, PendingCommand>()
  private readonly eventListeners = new Set<(ev: CdpProtocolEvent) => void>()
  private readonly frameListeners = new Set<(frame: BrowserFrameEvent) => void>()
  private readonly targetToSession = new Map<string, string>()
  private readonly sessionToTarget = new Map<string, string>()
  private readonly frameToTarget = new Map<string, string>()

  private readonly consoleLogsByTarget = new Map<string, BrowserConsoleEntry[]>()
  private readonly unattributedConsoleLogs: BrowserConsoleEntry[] = []
  private readonly networkLogsByTarget = new Map<string, BrowserNetworkEntry[]>()
  private readonly unattributedNetworkLogs: BrowserNetworkEntry[] = []
  private readonly pendingNetworkById = new Map<
    string,
    { targetId: string | null; url: string; method: string; resourceType?: string; ts: number }
  >()
  private readonly downloadsByTarget = new Map<string, BrowserDownloadEntry[]>()
  private readonly unattributedDownloads: BrowserDownloadEntry[] = []
  private readonly downloadTargetByGuid = new Map<string, string | null>()

  private readonly handleMessage: (ev: unknown) => void
  private readonly handleClose: (ev: unknown) => void
  private readonly handleError: (ev: unknown) => void

  private constructor(ws: CdpWebSocketLike, wsUrl: string, options: CdpConnectOptions) {
    this.ws = ws
    this.rawWsUrl = wsUrl
    this.safeEndpoint = formatSafeCdpEndpoint(wsUrl)
    this.defaultCommandTimeoutMs = Math.max(1000, options.defaultCommandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS)
    this.downloadsDir = options.downloadsDir
    this.requestUrlPolicy = options.requestUrlPolicy
    this.onDisconnect = options.onDisconnect

    this.handleMessage = (ev: unknown) => this.onSocketMessage(ev)
    this.handleClose = (ev: unknown) => {
      const code = (ev as { code?: unknown } | undefined)?.code
      const rawReason = (ev as { reason?: unknown } | undefined)?.reason
      const safeReason =
        typeof rawReason === 'string' && rawReason.trim()
          ? sanitizeCdpErrorMessage(rawReason, [this.rawWsUrl])
          : ''
      this.handleTransportClosed(
        `CDP WebSocket closed (${this.safeEndpoint}, code=${String(code ?? 'unknown')}${safeReason ? `, reason=${safeReason}` : ''})`,
      )
    }
    this.handleError = (ev: unknown) => {
      const detail = extractEventErrorDetail(ev)
      const safeDetail = detail ? sanitizeCdpErrorMessage(detail, [this.rawWsUrl]) : ''
      this.handleTransportClosed(
        `CDP WebSocket error (${this.safeEndpoint})${safeDetail ? `: ${safeDetail}` : ''}`,
      )
    }

    this.ws.addEventListener('message', this.handleMessage)
    this.ws.addEventListener('close', this.handleClose)
    this.ws.addEventListener('error', this.handleError)
  }

  static async connect(wsUrl: string, options: CdpConnectOptions = {}): Promise<CdpClient> {
    const factory = options.webSocketFactory ?? defaultWebSocketFactory
    const timeoutMs = Math.max(500, options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS)
    const safeEndpoint = formatSafeCdpEndpoint(wsUrl)

    if (options.signal?.aborted) {
      throw new CdpError('ABORTED', `CDP connection was aborted (${safeEndpoint}).`)
    }

    let ws: CdpWebSocketLike
    try {
      ws = factory(wsUrl)
    } catch (err) {
      if (err instanceof CdpError) throw err
      throw buildSafeCdpConnectionError('CONNECT_FAILED', 'Failed to connect to CDP WebSocket', wsUrl, err)
    }
    await new Promise<void>((resolveOpen, rejectOpen) => {
      if (ws.readyState === 1) {
        resolveOpen()
        return
      }
      let settled = false
      const cleanup = (): void => {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        ws.removeEventListener('open', onOpen)
        ws.removeEventListener('error', onErr)
        ws.removeEventListener('close', onClose)
      }
      const onOpen = (): void => {
        if (settled) return
        settled = true
        cleanup()
        resolveOpen()
      }
      const onErr = (ev: unknown): void => {
        if (settled) return
        settled = true
        cleanup()
        const detail = extractEventErrorDetail(ev)
        rejectOpen(
          buildSafeCdpConnectionError(
            'CONNECT_FAILED',
            'Failed to connect to CDP WebSocket',
            wsUrl,
            detail || undefined,
          ),
        )
      }
      const onClose = (ev: unknown): void => {
        if (settled) return
        settled = true
        cleanup()
        const code = (ev as { code?: unknown } | undefined)?.code
        const codeText = typeof code === 'number' ? `, code=${String(code)}` : ''
        rejectOpen(
          new CdpError(
            'CONNECT_CLOSED',
            `CDP WebSocket closed during handshake (${safeEndpoint}${codeText}).`,
          ),
        )
      }
      const onAbort = (): void => {
        if (settled) return
        settled = true
        cleanup()
        try {
          ws.close()
        } catch {
          // Ignore close errors
        }
        rejectOpen(new CdpError('ABORTED', `CDP WebSocket connection aborted (${safeEndpoint}).`))
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        try {
          ws.close()
        } catch {
          // Ignore close errors
        }
        rejectOpen(
          new CdpError(
            'CONNECT_TIMEOUT',
            `Timed out connecting to CDP WebSocket ${safeEndpoint} after ${String(timeoutMs)}ms.`,
          ),
        )
      }, timeoutMs)
      timer.unref?.()

      options.signal?.addEventListener('abort', onAbort, { once: true })
      ws.addEventListener('open', onOpen)
      ws.addEventListener('error', onErr)
      ws.addEventListener('close', onClose)
    })

    const client = new CdpClient(ws, wsUrl, options)
    // Best-effort enable browser download tracking (ONLY on locally managed browsers!) & target discovery
    try {
      await client.send('Target.setDiscoverTargets', { discover: true })
    } catch {
      // Some minimal proxies omit setDiscoverTargets
    }
    if (options.enableDownloadBehavior && options.downloadsDir && !client.isClosed) {
      try {
        await client.send('Browser.setDownloadBehavior', {
          behavior: 'allowAndName',
          downloadPath: options.downloadsDir,
          eventsEnabled: true,
        })
      } catch {
        // Older Chromium or page-level-only endpoints may not support Browser.setDownloadBehavior
      }
    }
    if (client.isClosed) {
      throw new CdpError(
        'CONNECT_CLOSED',
        `CDP WebSocket closed before initialization completed (${safeEndpoint}).`,
      )
    }
    client.readyForDisconnectCallback = true
    return client
  }

  get isClosed(): boolean {
    return this.closed
  }

  onEvent(listener: (ev: CdpProtocolEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  onScreencastFrame(listener: (frame: BrowserFrameEvent) => void): () => void {
    this.frameListeners.add(listener)
    return () => {
      this.frameListeners.delete(listener)
    }
  }

  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    options?: {
      readonly sessionId?: string
      readonly timeoutMs?: number
      readonly signal?: AbortSignal
    },
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new CdpError('CDP_CLOSED', `Cannot send "${method}": CDP connection is closed.`))
    }
    if (options?.signal?.aborted) {
      return Promise.reject(new CdpError('ABORTED', `CDP command "${method}" was aborted.`))
    }

    const id = this.nextId++
    const timeoutMs = Math.max(250, options?.timeoutMs ?? this.defaultCommandTimeoutMs)

    return new Promise<T>((resolveCmd, rejectCmd) => {
      const cleanupAndDelete = (): PendingCommand | undefined => {
        const entry = this.pending.get(id)
        if (!entry) return undefined
        this.pending.delete(id)
        clearTimeout(entry.timer)
        entry.cleanupAbort?.()
        return entry
      }

      const timer = setTimeout(() => {
        if (!cleanupAndDelete()) return
        rejectCmd(new CdpError('CDP_TIMEOUT', `CDP command "${method}" timed out after ${String(timeoutMs)}ms.`))
      }, timeoutMs)
      timer.unref?.()

      let cleanupAbort: (() => void) | undefined
      if (options?.signal) {
        const sig = options.signal
        const onAbort = (): void => {
          if (!cleanupAndDelete()) return
          rejectCmd(new CdpError('ABORTED', `CDP command "${method}" was aborted.`))
        }
        sig.addEventListener('abort', onAbort, { once: true })
        cleanupAbort = () => sig.removeEventListener('abort', onAbort)
      }

      this.pending.set(id, {
        method,
        ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
        resolve: val => resolveCmd(val as T),
        reject: rejectCmd,
        timer,
        ...(cleanupAbort ? { cleanupAbort } : {}),
      })

      const frame: Record<string, unknown> = { id, method }
      if (params !== undefined) frame.params = params
      if (options?.sessionId) frame.sessionId = options.sessionId

      try {
        this.ws.send(JSON.stringify(frame))
      } catch (err) {
        cleanupAndDelete()
        rejectCmd(
          new CdpError(
            'CDP_SEND_FAILED',
            `Failed to send CDP command "${method}": ${err instanceof Error ? err.message : String(err)}`,
          ),
        )
      }
    })
  }

  async listPageTargets(): Promise<readonly CdpTargetInfo[]> {
    const res = await this.send<{ targetInfos?: CdpTargetInfo[] }>('Target.getTargets')
    const infos = Array.isArray(res.targetInfos) ? res.targetInfos : []
    return infos.filter(t => t && t.type === 'page')
  }

  getAttachedSessionId(targetId: string): string | undefined {
    return this.targetToSession.get(targetId)
  }

  async attachTarget(targetId: string): Promise<string> {
    const existing = this.targetToSession.get(targetId)
    if (existing) return existing

    const attached = await this.send<{ sessionId?: string }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    })
    const sessionId = typeof attached.sessionId === 'string' ? attached.sessionId : ''
    if (!sessionId) {
      throw new CdpError('CDP_ATTACH_FAILED', `Target.attachToTarget returned no sessionId for ${targetId}.`)
    }
    this.targetToSession.set(targetId, sessionId)
    this.sessionToTarget.set(sessionId, targetId)

    // Enable core page observation domains + runtime Fetch URL interception (tolerate partial failures on constrained endpoints)
    const domainEnables: Promise<unknown>[] = [
      this.send('Page.enable', {}, { sessionId }),
      this.send('Runtime.enable', {}, { sessionId }),
      this.send('DOM.enable', {}, { sessionId }),
      this.send('Network.enable', {}, { sessionId }),
      this.send('Log.enable', {}, { sessionId }),
    ]
    if (this.requestUrlPolicy) {
      domainEnables.push(
        this.send(
          'Fetch.enable',
          { patterns: [{ urlPattern: '*', requestStage: 'Request' }] },
          { sessionId },
        ),
      )
    }
    await Promise.allSettled(domainEnables)

    return sessionId
  }

  async createTarget(url = 'about:blank'): Promise<{ readonly targetId: string; readonly sessionId: string }> {
    const created = await this.send<{ targetId?: string }>('Target.createTarget', { url })
    const targetId = typeof created.targetId === 'string' ? created.targetId : ''
    if (!targetId) {
      throw new CdpError('CDP_CREATE_TARGET_FAILED', 'Target.createTarget did not return targetId.')
    }
    const sessionId = await this.attachTarget(targetId)
    return { targetId, sessionId }
  }

  async closeTarget(targetId: string): Promise<void> {
    const sid = this.targetToSession.get(targetId)
    this.targetToSession.delete(targetId)
    if (sid) this.sessionToTarget.delete(sid)
    await this.send('Target.closeTarget', { targetId })
  }

  async activateTarget(targetId: string): Promise<void> {
    await this.send('Target.activateTarget', { targetId })
  }

  async startScreencast(
    sessionId: string,
    options?: {
      readonly maxWidth?: number
      readonly maxHeight?: number
      readonly quality?: number
      readonly everyNthFrame?: number
    },
  ): Promise<void> {
    await this.send(
      'Page.startScreencast',
      {
        format: 'jpeg',
        quality: options?.quality ?? 65,
        maxWidth: options?.maxWidth ?? 1280,
        maxHeight: options?.maxHeight ?? 800,
        everyNthFrame: options?.everyNthFrame ?? 2,
      },
      { sessionId },
    )
  }

  async stopScreencast(sessionId: string): Promise<void> {
    await this.send('Page.stopScreencast', {}, { sessionId }).catch(() => undefined)
  }

  getConsoleLogs(
    limit = 50,
    options?: { readonly targetId?: string },
  ): readonly BrowserConsoleEntry[] {
    const n = Math.max(1, Math.min(MAX_CONSOLE_ENTRIES, Math.floor(limit)))
    if (options?.targetId !== undefined) {
      return (this.consoleLogsByTarget.get(options.targetId) ?? []).slice(-n)
    }
    const merged: BrowserConsoleEntry[] = [...this.unattributedConsoleLogs]
    for (const bucket of this.consoleLogsByTarget.values()) {
      merged.push(...bucket)
    }
    merged.sort((a, b) => a.ts - b.ts)
    return merged.slice(-n)
  }

  getNetworkLogs(
    limit = 50,
    options?: { readonly targetId?: string },
  ): readonly BrowserNetworkEntry[] {
    const n = Math.max(1, Math.min(MAX_NETWORK_ENTRIES, Math.floor(limit)))
    if (options?.targetId !== undefined) {
      return (this.networkLogsByTarget.get(options.targetId) ?? []).slice(-n)
    }
    const merged: BrowserNetworkEntry[] = [...this.unattributedNetworkLogs]
    for (const bucket of this.networkLogsByTarget.values()) {
      merged.push(...bucket)
    }
    merged.sort((a, b) => a.ts - b.ts)
    return merged.slice(-n)
  }

  getDownloads(
    limit = 50,
    options?: { readonly targetId?: string },
  ): readonly BrowserDownloadEntry[] {
    const n = Math.max(1, Math.min(MAX_DOWNLOAD_ENTRIES, Math.floor(limit)))
    if (options?.targetId !== undefined) {
      return (this.downloadsByTarget.get(options.targetId) ?? []).slice(-n)
    }
    const merged: BrowserDownloadEntry[] = [...this.unattributedDownloads]
    for (const bucket of this.downloadsByTarget.values()) {
      merged.push(...bucket)
    }
    merged.sort((a, b) => a.ts - b.ts)
    return merged.slice(-n)
  }

  clearDiagnosticLogs(): void {
    this.consoleLogsByTarget.clear()
    this.unattributedConsoleLogs.length = 0
    this.networkLogsByTarget.clear()
    this.unattributedNetworkLogs.length = 0
    this.pendingNetworkById.clear()
    this.downloadsByTarget.clear()
    this.unattributedDownloads.length = 0
    this.downloadTargetByGuid.clear()
  }

  async close(options?: { readonly closeBrowser?: boolean }): Promise<void> {
    if (this.closed) return
    if (options?.closeBrowser) {
      try {
        await this.send('Browser.close', {}, { timeoutMs: 1500 })
      } catch {
        // Ignore if socket closes immediately upon Browser.close
      }
    }
    this.handleTransportClosed('CDP client closed cleanly', false)
    try {
      this.ws.close(1000, 'normal closure')
    } catch {
      // Ignore socket teardown errors
    }
  }

  private handleTransportClosed(reason: string, notifyDisconnect = true): void {
    if (this.closed) return
    this.closed = true
    this.ws.removeEventListener('message', this.handleMessage)
    this.ws.removeEventListener('close', this.handleClose)
    this.ws.removeEventListener('error', this.handleError)

    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.cleanupAbort?.()
      entry.reject(new CdpError('CDP_DISCONNECTED', `${entry.method} aborted: ${reason}`))
    }
    this.targetToSession.clear()
    this.sessionToTarget.clear()
    this.frameToTarget.clear()
    if (notifyDisconnect && this.readyForDisconnectCallback) {
      this.onDisconnect?.(reason)
    }
  }

  private onSocketMessage(ev: unknown): void {
    const raw = (ev as { data?: unknown } | undefined)?.data
    let text: string
    if (typeof raw === 'string') {
      text = raw
    } else if (raw instanceof ArrayBuffer) {
      text = Buffer.from(raw).toString('utf8')
    } else if (ArrayBuffer.isView(raw)) {
      text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')
    } else {
      return
    }

    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(text) as Record<string, unknown>
    } catch {
      return
    }

    if (typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      clearTimeout(entry.timer)
      entry.cleanupAbort?.()
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { code?: number; message?: string; data?: string }
        entry.reject(
          new CdpError(
            'CDP_PROTOCOL_ERROR',
            `${entry.method} failed: ${errObj.message ?? 'Unknown CDP error'}${errObj.data ? ` (${errObj.data})` : ''}`,
            typeof errObj.code === 'number' ? errObj.code : undefined,
          ),
        )
      } else {
        const resultObj = (msg.result as Record<string, unknown>) ?? {}
        this.recordFramesFromCommandResult(entry.method, entry.sessionId, resultObj)
        entry.resolve(resultObj)
      }
      return
    }

    if (typeof msg.method === 'string') {
      const protocolEv: CdpProtocolEvent = {
        method: msg.method,
        ...(msg.params && typeof msg.params === 'object'
          ? { params: msg.params as Record<string, unknown> }
          : {}),
        ...(typeof msg.sessionId === 'string' ? { sessionId: msg.sessionId } : {}),
      }
      this.routeBuiltinEvent(protocolEv)
      for (const listener of this.eventListeners) {
        try {
          listener(protocolEv)
        } catch {
          // Never let a listener crash CDP message dispatch
        }
      }
    }
  }

  private pushTargetConsole(targetId: string | undefined, entry: BrowserConsoleEntry): void {
    if (targetId) {
      let bucket = this.consoleLogsByTarget.get(targetId)
      if (!bucket) {
        bucket = []
        this.consoleLogsByTarget.set(targetId, bucket)
      }
      pushBounded(bucket, entry, MAX_CONSOLE_ENTRIES)
    } else {
      pushBounded(this.unattributedConsoleLogs, entry, MAX_CONSOLE_ENTRIES)
    }
  }

  private pushTargetNetwork(targetId: string | undefined, entry: BrowserNetworkEntry): void {
    if (targetId) {
      let bucket = this.networkLogsByTarget.get(targetId)
      if (!bucket) {
        bucket = []
        this.networkLogsByTarget.set(targetId, bucket)
      }
      pushBounded(bucket, entry, MAX_NETWORK_ENTRIES)
    } else {
      pushBounded(this.unattributedNetworkLogs, entry, MAX_NETWORK_ENTRIES)
    }
  }

  private pushTargetDownload(targetId: string | undefined, entry: BrowserDownloadEntry): void {
    if (targetId) {
      let bucket = this.downloadsByTarget.get(targetId)
      if (!bucket) {
        bucket = []
        this.downloadsByTarget.set(targetId, bucket)
      }
      pushBounded(bucket, entry, MAX_DOWNLOAD_ENTRIES)
      this.downloadTargetByGuid.set(entry.guid, targetId)
    } else {
      pushBounded(this.unattributedDownloads, entry, MAX_DOWNLOAD_ENTRIES)
      this.downloadTargetByGuid.set(entry.guid, null)
    }
    this.pruneDownloadGuidMap()
  }

  private pruneDownloadGuidMap(): void {
    if (this.downloadTargetByGuid.size <= MAX_DOWNLOAD_ENTRIES * 4) return
    const liveGuids = new Set<string>()
    for (const d of this.unattributedDownloads) liveGuids.add(d.guid)
    for (const bucket of this.downloadsByTarget.values()) {
      for (const d of bucket) liveGuids.add(d.guid)
    }
    for (const guid of this.downloadTargetByGuid.keys()) {
      if (!liveGuids.has(guid)) this.downloadTargetByGuid.delete(guid)
    }
  }

  private recordFrameTree(tree: unknown, targetId: string): void {
    if (!tree || typeof tree !== 'object') return
    const node = tree as { frame?: { id?: unknown }; childFrames?: unknown[] }
    if (typeof node.frame?.id === 'string' && node.frame.id) {
      this.frameToTarget.set(node.frame.id, targetId)
    }
    if (Array.isArray(node.childFrames)) {
      for (const child of node.childFrames) {
        this.recordFrameTree(child, targetId)
      }
    }
  }

  private recordFramesFromCommandResult(
    method: string,
    sessionId: string | undefined,
    result: Record<string, unknown>,
  ): void {
    if (!sessionId) return
    const targetId = this.sessionToTarget.get(sessionId)
    if (!targetId) return
    if (method === 'Page.navigate' && typeof result.frameId === 'string' && result.frameId) {
      this.frameToTarget.set(result.frameId, targetId)
    } else if (method === 'Page.getFrameTree' && result.frameTree) {
      this.recordFrameTree(result.frameTree, targetId)
    }
  }

  private routeBuiltinEvent(ev: CdpProtocolEvent): void {
    const params = ev.params ?? {}
    const eventTargetId = ev.sessionId ? this.sessionToTarget.get(ev.sessionId) : undefined
    switch (ev.method) {
      case 'Target.detachedFromTarget': {
        const sid = typeof params.sessionId === 'string' ? params.sessionId : ''
        const tid = typeof params.targetId === 'string' ? params.targetId : this.sessionToTarget.get(sid)
        if (sid) this.sessionToTarget.delete(sid)
        if (tid && this.targetToSession.get(tid) === sid) this.targetToSession.delete(tid)
        break
      }

      case 'Target.targetDestroyed': {
        const tid = typeof params.targetId === 'string' ? params.targetId : ''
        if (tid) {
          const sid = this.targetToSession.get(tid)
          this.targetToSession.delete(tid)
          if (sid) this.sessionToTarget.delete(sid)
          this.consoleLogsByTarget.delete(tid)
          this.networkLogsByTarget.delete(tid)
          this.downloadsByTarget.delete(tid)
          for (const [frameId, ownerTid] of this.frameToTarget.entries()) {
            if (ownerTid === tid) this.frameToTarget.delete(frameId)
          }
          for (const [guid, ownerTid] of this.downloadTargetByGuid.entries()) {
            if (ownerTid === tid) this.downloadTargetByGuid.delete(guid)
          }
        }
        break
      }

      case 'Page.frameNavigated': {
        const frame = params.frame as { id?: unknown } | undefined
        if (eventTargetId && typeof frame?.id === 'string' && frame.id) {
          this.frameToTarget.set(frame.id, eventTargetId)
        }
        break
      }

      case 'Page.frameAttached':
      case 'Page.navigatedWithinDocument': {
        if (eventTargetId && typeof params.frameId === 'string' && params.frameId) {
          this.frameToTarget.set(params.frameId, eventTargetId)
        }
        break
      }

      case 'Runtime.consoleAPICalled': {
        const level = typeof params.type === 'string' ? params.type : 'log'
        const args = Array.isArray(params.args) ? params.args : []
        const text = args.map(formatRemoteObject).join(' ').slice(0, 2000)
        this.pushTargetConsole(eventTargetId, { level, text, ts: Date.now() })
        break
      }

      case 'Log.entryAdded': {
        const entry = params.entry as { level?: string; text?: string; source?: string } | undefined
        if (entry) {
          const level = typeof entry.level === 'string' ? entry.level : 'info'
          const prefix = entry.source ? `[${entry.source}] ` : ''
          const text = `${prefix}${String(entry.text ?? '')}`.slice(0, 2000)
          this.pushTargetConsole(eventTargetId, { level, text, ts: Date.now() })
        }
        break
      }

      case 'Network.requestWillBeSent': {
        const reqId = typeof params.requestId === 'string' ? params.requestId : ''
        const req = params.request as { url?: string; method?: string } | undefined
        if (eventTargetId && typeof params.frameId === 'string' && params.frameId) {
          this.frameToTarget.set(params.frameId, eventTargetId)
        }
        if (reqId && req?.url) {
          const resourceType = typeof params.type === 'string' ? params.type : undefined
          if (this.pendingNetworkById.size > MAX_NETWORK_ENTRIES * 2) {
            const oldestKey = this.pendingNetworkById.keys().next().value
            if (oldestKey !== undefined) this.pendingNetworkById.delete(oldestKey)
          }
          const pendingKey = `${eventTargetId ?? '__unattributed__'}::${reqId}`
          this.pendingNetworkById.set(pendingKey, {
            targetId: eventTargetId ?? null,
            url: req.url.slice(0, 1000),
            method: typeof req.method === 'string' ? req.method : 'GET',
            ...(resourceType ? { resourceType } : {}),
            ts: Date.now(),
          })
        }
        break
      }

      case 'Network.responseReceived': {
        const reqId = typeof params.requestId === 'string' ? params.requestId : ''
        const resp = params.response as { url?: string; status?: number } | undefined
        const pendingKey = reqId ? `${eventTargetId ?? '__unattributed__'}::${reqId}` : ''
        const pendingReq = pendingKey ? this.pendingNetworkById.get(pendingKey) : undefined
        if (pendingKey) this.pendingNetworkById.delete(pendingKey)
        const targetId = eventTargetId ?? pendingReq?.targetId ?? undefined
        const url = pendingReq?.url ?? (typeof resp?.url === 'string' ? resp.url.slice(0, 1000) : '')
        if (url) {
          const resourceType =
            pendingReq?.resourceType ?? (typeof params.type === 'string' ? params.type : undefined)
          this.pushTargetNetwork(targetId, {
            url,
            method: pendingReq?.method ?? 'GET',
            ...(typeof resp?.status === 'number' ? { status: resp.status } : {}),
            ...(resourceType ? { resourceType } : {}),
            failed: typeof resp?.status === 'number' ? resp.status >= 400 : false,
            ts: Date.now(),
          })
        }
        break
      }

      case 'Network.loadingFailed': {
        const reqId = typeof params.requestId === 'string' ? params.requestId : ''
        const pendingKey = reqId ? `${eventTargetId ?? '__unattributed__'}::${reqId}` : ''
        const pendingReq = pendingKey ? this.pendingNetworkById.get(pendingKey) : undefined
        if (pendingKey) this.pendingNetworkById.delete(pendingKey)
        const targetId = eventTargetId ?? pendingReq?.targetId ?? undefined
        if (pendingReq) {
          this.pushTargetNetwork(targetId, {
            url: pendingReq.url,
            method: pendingReq.method,
            ...(pendingReq.resourceType ? { resourceType: pendingReq.resourceType } : {}),
            failed: true,
            errorText: typeof params.errorText === 'string' ? params.errorText : 'Loading failed',
            ts: Date.now(),
          })
        }
        break
      }

      case 'Fetch.requestPaused': {
        const requestId = typeof params.requestId === 'string' ? params.requestId : ''
        if (!requestId || !ev.sessionId || this.closed) break
        const reqObj = params.request as { url?: string; method?: string } | undefined
        const reqUrl = typeof reqObj?.url === 'string' ? reqObj.url : ''
        const resourceType = typeof params.resourceType === 'string' ? params.resourceType : undefined
        const verdict = this.requestUrlPolicy
          ? this.requestUrlPolicy(reqUrl, resourceType)
          : { ok: true }
        if (!verdict.ok) {
          this.pushTargetNetwork(eventTargetId, {
            url: reqUrl.slice(0, 1000),
            method: typeof reqObj?.method === 'string' ? reqObj.method : 'GET',
            ...(resourceType ? { resourceType } : {}),
            failed: true,
            errorText: verdict.reason ?? 'Blocked by Apsis URL security policy',
            ts: Date.now(),
          })
          void this.send(
            'Fetch.failRequest',
            { requestId, errorReason: 'BlockedByClient' },
            { sessionId: ev.sessionId, timeoutMs: 3000 },
          ).catch(() => undefined)
        } else {
          void this.send(
            'Fetch.continueRequest',
            { requestId },
            { sessionId: ev.sessionId, timeoutMs: 3000 },
          ).catch(() => undefined)
        }
        break
      }

      case 'Browser.downloadWillBegin': {
        const guid = typeof params.guid === 'string' ? params.guid : ''
        if (guid) {
          const suggestedFilename =
            typeof params.suggestedFilename === 'string' && params.suggestedFilename
              ? params.suggestedFilename
              : guid
          const explicitTargetId =
            typeof params.targetId === 'string' && params.targetId ? params.targetId : undefined
          const frameId =
            typeof params.frameId === 'string' && params.frameId ? params.frameId : undefined
          const resolvedTargetId =
            eventTargetId ??
            explicitTargetId ??
            (frameId ? this.frameToTarget.get(frameId) : undefined) ??
            (frameId && this.targetToSession.has(frameId) ? frameId : undefined)
          // Under CDP `allowAndName`, Chromium saves downloads using `guid` as filename inside downloadPath.
          const entry: BrowserDownloadEntry = {
            guid,
            suggestedFilename,
            path: this.downloadsDir ? join(this.downloadsDir, guid) : suggestedFilename,
            state: 'inProgress',
            url: typeof params.url === 'string' ? params.url : '',
            ts: Date.now(),
          }
          this.pushTargetDownload(resolvedTargetId, entry)
        }
        break
      }

      case 'Browser.downloadProgress': {
        const guid = typeof params.guid === 'string' ? params.guid : ''
        if (!guid || !this.downloadTargetByGuid.has(guid)) break
        const ownerTargetId = this.downloadTargetByGuid.get(guid) ?? null
        const bucket =
          ownerTargetId !== null
            ? this.downloadsByTarget.get(ownerTargetId)
            : this.unattributedDownloads
        if (!bucket) break
        const idx = bucket.findIndex(d => d.guid === guid)
        if (idx >= 0 && bucket[idx]) {
          const rawState = params.state
          const state: BrowserDownloadEntry['state'] =
            rawState === 'completed' || rawState === 'canceled' ? rawState : 'inProgress'
          const filePath =
            typeof params.filePath === 'string' && params.filePath
              ? params.filePath
              : bucket[idx]!.path
          bucket[idx] = {
            ...bucket[idx]!,
            state,
            path: filePath,
            ts: Date.now(),
          }
        }
        break
      }

      case 'Page.screencastFrame': {
        const frameSessionId = typeof params.sessionId === 'number' ? params.sessionId : undefined
        if (frameSessionId !== undefined && ev.sessionId && !this.closed) {
          void this.send(
            'Page.screencastFrameAck',
            { sessionId: frameSessionId },
            { sessionId: ev.sessionId, timeoutMs: 3000 },
          ).catch(() => undefined)
        }
        const data = typeof params.data === 'string' ? params.data : ''
        if (!data || this.frameListeners.size === 0) break
        const meta = params.metadata as { deviceWidth?: number; deviceHeight?: number } | undefined
        const frame: BrowserFrameEvent = {
          seq: ++this.frameSeq,
          mime: 'image/jpeg',
          data,
          width: typeof meta?.deviceWidth === 'number' && meta.deviceWidth > 0 ? meta.deviceWidth : 1280,
          height: typeof meta?.deviceHeight === 'number' && meta.deviceHeight > 0 ? meta.deviceHeight : 800,
          ts: Date.now(),
        }
        for (const listener of this.frameListeners) {
          try {
            listener(frame)
          } catch {
            // Never break frame loop
          }
        }
        break
      }
    }
  }
}
