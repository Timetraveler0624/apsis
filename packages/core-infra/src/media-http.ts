import { open } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { enforceApsisAdmission, sendApsisJson, type ConnectionRequestAdmission } from './http-action.js'
import {
  MEDIA_HEADER_BYTES, MEDIA_LIMIT, MEDIA_PATH,
  mediaCandidate, mediaFormat, sessionMedia, sniffMedia, validMediaRef, type MediaRef,
} from './media.js'

type Admit = (req: IncomingMessage) => ConnectionRequestAdmission
type Upload = {
  sessionId: string
  name: string
  data: AsyncIterable<Uint8Array>
  signal: AbortSignal
}
type Save = (input: Upload) => Promise<unknown>

export function safeMediaSessionId(value: string): boolean {
  return /^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,255}$/.test(value) && !value.includes('..')
}

export class MediaRejected extends Error {
  constructor(readonly reason: 'MEDIA_TOO_LARGE' | 'MEDIA_UNSUPPORTED') {
    super(reason)
  }
}

/** Bounded lookahead even for one-byte chunks. Throw before the store publishes a receipt. */
export async function* validatedFileChunks(
  name: string, data: AsyncIterable<Uint8Array>, signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const media = mediaCandidate(name)
  const head = new Uint8Array(MEDIA_HEADER_BYTES)
  let length = 0
  for await (const chunk of data) {
    signal?.throwIfAborted()
    if (length + chunk.length > MEDIA_LIMIT) throw new MediaRejected('MEDIA_TOO_LARGE')
    if (media && length < head.length) {
      head.set(chunk.subarray(0, head.length - length), length)
      if (length + chunk.length >= head.length && !sniffMedia(name, head)) throw new MediaRejected('MEDIA_UNSUPPORTED')
    }
    length += chunk.length
    yield chunk
  }
  signal?.throwIfAborted()
  if (media && length < head.length && !sniffMedia(name, head.subarray(0, length))) {
    throw new MediaRejected('MEDIA_UNSUPPORTED')
  }
}

/** Revocation, disconnect and plugin disposal terminate the same request. */
export async function withMediaOwner(
  req: IncomingMessage, res: ServerResponse, admit: Admit, lifetime: AbortSignal,
  handle: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const auth = enforceApsisAdmission(req, res, admit)
  if (!auth.ok) return
  if (auth.peer?.principal?.kind !== 'owner' || auth.peer.signal?.aborted) {
    res.writeHead(403).end()
    return
  }
  const peer = auth.peer.signal
  const cancel = new AbortController()
  const stop = () => {
    cancel.abort()
    if (!res.writableEnded) res.destroy()
  }
  if (lifetime.aborted) { res.writeHead(404).end(); return }
  lifetime.addEventListener('abort', stop, { once: true })
  peer?.addEventListener?.('abort', stop, { once: true })
  res.once('close', stop)
  try {
    await handle(cancel.signal)
  } catch {
    if (!res.headersSent && !res.destroyed) res.writeHead(404).end()
    else if (!res.writableEnded) res.destroy()
  } finally {
    lifetime.removeEventListener('abort', stop)
    peer?.removeEventListener?.('abort', stop)
    res.off('close', stop)
  }
}

/** Native single-chat receipts and room receipts share the same raw byte admission policy. */
export async function receiveUpload(
  req: IncomingMessage, res: ServerResponse, signal: AbortSignal, save: Save, room = false,
): Promise<void> {
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return }
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/octet-stream') {
    res.writeHead(415).end()
    return
  }
  const params = new URL(req.url!, 'http://localhost').searchParams
  const sessionId = params.get('sessionId') ?? ''
  const name = params.get('name') ?? ''
  if (!safeMediaSessionId(sessionId) || /[\\/\x00-\x1f]/.test(name)) {
    res.writeHead(400).end()
    return
  }
  let rejected: MediaRejected | undefined
  async function* body() {
    try {
      yield* validatedFileChunks(name, req.iterator({ destroyOnReturn: false }), signal)
    } catch (error) {
      if (error instanceof MediaRejected) rejected = error
      throw error
    }
  }
  try {
    if (Number(req.headers['content-length']) > MEDIA_LIMIT) throw new MediaRejected('MEDIA_TOO_LARGE')
    if ((room || mediaCandidate(name)) && !mediaFormat(name)) throw new MediaRejected('MEDIA_UNSUPPORTED')
    const value = await save({ sessionId, name, data: body(), signal })
    signal.throwIfAborted()
    sendApsisJson(res, 200, { ok: true, value })
  } catch (err) {
    if (signal.aborted) return
    const reason = rejected?.reason ?? (err instanceof MediaRejected ? err.reason : 'MEDIA_UPLOAD_FAILED')
    const status = reason === 'MEDIA_TOO_LARGE' ? 413 : reason === 'MEDIA_UNSUPPORTED' ? 415 : 400
    // FileUploadRuntime parses host business failures inside a 200 RemoteResult.
    sendApsisJson(res, room ? status : 200, {
      ok: false, error: { code: 'session/attachment-invalid', message: reason, details: { reason } },
    })
  }
}

export function mediaRange(header: string, size: number): [number, number] | undefined {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (!match || (!match[1] && !match[2])) return
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  if (start <= end && start < size) return [start, end]
}

export interface BoundMedia {
  ref: MediaRef
  /** Resolved exclusively by AttachmentStore.fileHostPath after session ownership validation. */
  path: string
  stillBound?: () => boolean
}

export async function streamMedia(
  req: IncomingMessage, res: ServerResponse, media: BoundMedia, signal: AbortSignal,
): Promise<void> {
  const { ref, path, stillBound } = media
  if (!validMediaRef(ref) || stillBound?.() === false) { res.writeHead(404).end(); return }
  signal.throwIfAborted()
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    const head = new Uint8Array(MEDIA_HEADER_BYTES)
    const read = stat.isFile() && stat.size === ref.bytes ? await file.read(head, 0, head.length, 0) : null
    const mime = read && sniffMedia(ref.name, head.subarray(0, read.bytesRead))
    signal.throwIfAborted()
    if (!mime || stillBound?.() === false) { res.writeHead(404).end(); return }
    const headers: Record<string, string> = {
      'Content-Type': mime, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store', 'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(ref.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))}`,
    }
    const range = req.headers.range
    const bounds = range === undefined ? [0, ref.bytes - 1] as const : mediaRange(range, ref.bytes)
    if (!bounds) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${ref.bytes}` }).end()
      return
    }
    const [start, end] = bounds
    headers['Content-Length'] = String(end - start + 1)
    if (range !== undefined) headers['Content-Range'] = `bytes ${start}-${end}/${ref.bytes}`
    res.writeHead(range === undefined ? 200 : 206, headers)
    if (req.method === 'HEAD') { res.end(); return }
    await pipeline(file.createReadStream({ start, end, autoClose: false }), res, { signal })
  } finally {
    await file.close()
  }
}

interface MediaHost {
  sessions: { get(id: string): { id: string; snapshotEvents(): readonly unknown[] } | undefined }
  sessionPersistence: {
    readonly identity?: symbol
    open(id: string, mode: 'read', options?: { readonly signal?: AbortSignal }): Promise<{
      id: string
      read(offset?: number, length?: number, options?: { readonly signal?: AbortSignal }): Promise<{ events: readonly unknown[] }>
      close(): Promise<void>
    }>
  }
  attachments: { fileHostPath(ref: MediaRef): string | undefined }
  fileUploads: { uploadStream: Save }
}

export type MediaServices = <K extends keyof MediaHost>(key: K) => MediaHost[K] | undefined

function samePersistenceService(
  a: MediaHost['sessionPersistence'] | undefined,
  b: MediaHost['sessionPersistence'] | undefined,
): boolean {
  if (!a || !b) return false
  // Cordis returns a fresh Service proxy on each `ctx.get('sessionPersistence')` read,
  // whereas DSH's `SessionPersistence.identity` symbol is stable through proxies and
  // distinct across service replacement.
  if (a.identity !== undefined || b.identity !== undefined) {
    return a.identity === b.identity
  }
  return a === b
}

function isGroupSessionEvents(events: readonly unknown[]): boolean {
  return events.some(e => {
    const ev = e as { type?: string; data?: { type?: string } }
    return [ev.type, ev.data?.type].includes('plugin:apsis-group-chat/session')
  })
}

async function resolveSingle(
  get: MediaServices, id: string, digest: string, signal: AbortSignal,
): Promise<BoundMedia | undefined> {
  if (!safeMediaSessionId(id) || !/^sha256:[a-f0-9]{64}$/.test(digest)) return
  signal.throwIfAborted()
  const live = get('sessions')?.get(id)
  let boundLive = live
  const persistence = live ? undefined : get('sessionPersistence')
  const owns = (events: readonly unknown[]): MediaRef | undefined =>
    isGroupSessionEvents(events) ? undefined : sessionMedia(events).find(item => item.attachmentId === digest)
  const current = () => {
    const now = get('sessions')?.get(id)
    if (boundLive) return now === boundLive
    if (now === undefined) return samePersistenceService(get('sessionPersistence'), persistence)
    return now.id === id && Boolean(owns(now.snapshotEvents()))
  }
  let events: readonly unknown[]
  if (live) {
    if (live.id !== id) return
    events = live.snapshotEvents()
  } else {
    const handle = await persistence?.open(id, 'read', { signal })
    if (!handle) return
    let closed = false
    const closeOnce = async () => {
      if (closed) return
      closed = true
      await handle.close()
    }
    try {
      signal.throwIfAborted()
      if (handle.id !== id) return
      events = (await handle.read(0, undefined, { signal })).events
      signal.throwIfAborted()
    } finally {
      await closeOnce()
    }
    // Re-check against any live session mounted under the same ID while the cold log was read.
    const activated = get('sessions')?.get(id)
    if (activated !== undefined) {
      if (activated.id !== id) return
      boundLive = activated
      events = activated.snapshotEvents()
    } else if (!samePersistenceService(get('sessionPersistence'), persistence)) {
      return
    }
  }
  // Rooms must use the room route, including its public-message and lifecycle fences.
  const ref = owns(events)
  const path = ref && current() && get('attachments')?.fileHostPath(ref)
  if (ref && path) return { ref, path, stillBound: current }
}

export function mountMediaRoutes(server: WebServer, admit: Admit, get: MediaServices) {
  const lifetime = new AbortController()
  const unregister = server.register({
    kind: 'exact', path: MEDIA_PATH,
    handler: (req, res) => withMediaOwner(req, res, admit, lifetime.signal, async signal => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return }
      const query = new URL(req.url!, 'http://localhost').searchParams
      const media = await resolveSingle(get, query.get('sessionId') ?? '', query.get('attachmentId') ?? '', signal)
      if (!media) { res.writeHead(404).end(); return }
      await streamMedia(req, res, media, signal)
    }),
  })
  return {
    // The Connection waterfall runs after DSH authentication, before the raw fetch dispatcher.
    upload(req: IncomingMessage, res: ServerResponse, next: () => Promise<void>) {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname !== '/api/session/uploadFileBinary' || req.method !== 'POST' || url.searchParams.has('mediaType')) return next()
      // Let DSH handle ordinary, length-delimited files exactly as before.
      if (!mediaCandidate(url.searchParams.get('name') ?? '') &&
        Number(req.headers['content-length']) <= MEDIA_LIMIT) return next()
      return withMediaOwner(req, res, admit, lifetime.signal, async signal => {
        const uploads = get('fileUploads')
        if (!uploads) { res.writeHead(503).end(); return }
        await receiveUpload(req, res, signal, input => uploads.uploadStream(input))
      })
    },
    dispose() {
      lifetime.abort()
      unregister()
    },
  }
}
