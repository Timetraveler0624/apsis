import type { IncomingMessage, ServerResponse } from 'node:http'
import { GROUP_MEDIA_UPLOAD_PATH } from '@apsis-ai/core-infra/media'
import {
  receiveUpload,
  streamMedia,
  withMediaOwner,
  type BoundMedia,
  ApsisHttpError,
  createApsisSnapshotHandler,
  enforceApsisAuth,
  enforceApsisJsonContentType,
  enforceApsisMethod,
  sendApsisJson,
  validateWithSchemastery,
  type ApsisActionSchemaEntry,
} from '@apsis-ai/core-infra'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import {
  GroupChatError,
  type ApsisGroupChatSnapshot,
  type GroupChatClientActionRequest,
  type GroupRelayLiveState,
  type GroupRoomStreamEvent,
} from './types.js'

export const GROUP_CHAT_SNAPSHOT_PATH = '/api/apsis/groups/snapshot'
export const GROUP_CHAT_ACTIONS_PATH = '/api/apsis/groups/actions'
export const GROUP_CHAT_STREAM_PATH = '/api/apsis/groups/stream'
export const GROUP_CHAT_ATTACHMENTS_PATH = '/api/apsis/groups/attachments'

const MAX_ACTION_BODY_BYTES = 256 * 1024
/** Accommodates up to 4 × 4 MiB Base64-encoded image attachments (~21.3 MiB) plus text & JSON overhead. */
export const MAX_SEND_MESSAGE_BODY_BYTES = 24 * 1024 * 1024
export const MAX_SSE_SUBSCRIBER_BUFFERED_BYTES = 256 * 1024
export const MAX_SSE_BACKPRESSURE_WRITES = 8

function encodeRfc5987ValueChars(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

function sanitizeAsciiFallbackFilename(rawName: string): string {
  const leaf = rawName.split(/[\\/]/).pop() ?? ''
  const ascii = leaf
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\;]/g, '_')
    .trim()
  const dotIdx = ascii.lastIndexOf('.')
  const stem = dotIdx > 0 ? ascii.slice(0, dotIdx) : ascii
  const extMatch = /\.([A-Za-z0-9]{1,16})$/.exec(leaf)
  if (!ascii || !/[A-Za-z0-9]/.test(stem)) {
    return extMatch ? `attachment.${extMatch[1]}` : 'attachment'
  }
  return ascii
}

/**
 * Format an RFC 6266 + RFC 5987 `Content-Disposition` header with a strictly ASCII
 * `filename="..."` fallback plus `filename*=UTF-8''...` so Unicode/CJK filenames never
 * trigger Node's `ERR_INVALID_CHAR` header validation error (`P2-10`).
 */
export function formatAttachmentContentDisposition(rawName: string): string {
  const leaf = (rawName.split(/[\\/]/).pop() ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
  const safeName = leaf || 'attachment'
  const asciiFallback = sanitizeAsciiFallbackFilename(safeName)
  const encodedUtf8 = encodeRfc5987ValueChars(safeName)
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`
}

export type RoomAttachmentReadResult = { kind: 'media'; media: BoundMedia; release(): void } | {
  readonly kind: 'image' | 'file'
  readonly name: string
  readonly mimeType: string
  readonly bytes: Buffer
}

export interface GroupChatPeerSignalLike {
  readonly aborted: boolean
  addEventListener?(
    type: 'abort',
    listener: () => void,
    options?: { readonly once?: boolean },
  ): void
  removeEventListener?(type: 'abort', listener: () => void): void
}

export interface GroupChatPeerLike {
  readonly principal?: { readonly kind?: string }
  readonly signal?: GroupChatPeerSignalLike
}

export type GroupChatAuthAdmission =
  | { readonly ok: true; readonly peer?: GroupChatPeerLike }
  | { readonly ok: false; readonly status: number }

export interface GroupChatWebExtraHandlers {
  uploadMedia?: Parameters<typeof receiveUpload>[3]
  /** Return initial relay state for a known room (`loaded` or `indexed`), or `null` if unknown. */
  getInitialRoomRelay(sessionId: string): GroupRelayLiveState | null
  /** Read an attachment strictly verified to belong to a message in `sessionId`, or `null` if unknown/unowned. */
  readRoomAttachment(
    sessionId: string,
    attachmentId: string,
  ): Promise<RoomAttachmentReadResult | null> | RoomAttachmentReadResult | null
  /**
   * Optional peer-retaining request admission (`connection.admit(req)` in DSH 0.3.0+) so long-lived
   * SSE streams immediately unsubscribe and call `res.end()` when `peer.signal` aborts on logout/revocation.
   */
  admitRequest?(req: IncomingMessage): GroupChatAuthAdmission
}

export interface GroupChatWebBridgeHandle {
  emitRoomEvent(sessionId: string, event: GroupRoomStreamEvent): void
  hasRoomSubscribers(sessionId: string): boolean
  closeRoomSubscribers(sessionId: string): void
  dispose(): void
}

const routingModeOptionalSchema = z.union([
  z.const('mention_and_judge'),
  z.const('mention_only'),
  z.const('round_robin'),
  z.const(undefined),
])

const memoryModeOptionalSchema = z.union([
  z.const('readonly'),
  z.const('incognito'),
  z.const(undefined),
])

const attachmentInputSchema = z.union([z.object({
  kind: z.const('media').required(),
  receiptId: z.string().required(),
}), z.object({
  kind: z.union([z.const('image'), z.const('file')]).required(),
  name: z.string().required(),
  mimeType: z.string().required(),
  dataBase64: z.string().required(),
})])

const GROUP_CHAT_ACTION_SCHEMAS: Readonly<Record<string, ApsisActionSchemaEntry>> = {
  create_group: {
    schema: z.object({
      action: z.const('create_group').required(),
      title: z.string(),
      topic: z.string(),
      memberAgentIds: z.array(z.string()).required(),
      maxRelayHops: z.number(),
      routingMode: routingModeOptionalSchema,
      memoryMode: memoryModeOptionalSchema,
      hideHumanIdentity: z.boolean(),
      humanBio: z.union([z.string(), z.const(null), z.const(undefined)]),
      userPersonaId: z.union([z.string(), z.const(null), z.const(undefined)]),
      cwd: z.string(),
    }),
    allowNullPaths: ['userPersonaId', 'humanBio'],
  },
  open_group: {
    schema: z.object({
      action: z.const('open_group').required(),
      sessionId: z.string().required(),
    }),
  },
  get_messages: {
    schema: z.object({
      action: z.const('get_messages').required(),
      sessionId: z.string().required(),
      beforeSeq: z.number(),
      limit: z.number(),
    }),
  },
  update_roster: {
    schema: z.object({
      action: z.const('update_roster').required(),
      sessionId: z.string().required(),
      title: z.string(),
      topic: z.string(),
      memberAgentIds: z.union([z.const(undefined), z.array(z.string())]),
      maxRelayHops: z.number(),
      routingMode: routingModeOptionalSchema,
      hideHumanIdentity: z.boolean(),
      humanBio: z.union([z.string(), z.const(null), z.const(undefined)]),
      userPersonaId: z.union([z.string(), z.const(null), z.const(undefined)]),
    }),
    allowNullPaths: ['userPersonaId', 'humanBio'],
  },
  send_message: {
    schema: z.object({
      action: z.const('send_message').required(),
      sessionId: z.string().required(),
      text: z.string(),
      attachments: z.array(attachmentInputSchema),
    }),
  },
  retry_speaker: {
    schema: z.object({
      action: z.const('retry_speaker').required(),
      sessionId: z.string().required(),
      messageId: z.string(),
      agentId: z.string(),
    }),
  },
  stop_relay: {
    schema: z.object({
      action: z.const('stop_relay').required(),
      sessionId: z.string().required(),
      abortActiveStream: z.boolean(),
    }),
  },
  compact_group: {
    schema: z.object({
      action: z.const('compact_group').required(),
      sessionId: z.string().required(),
      keepRecentMessages: z.number(),
    }),
  },
  delete_group: {
    schema: z.object({
      action: z.const('delete_group').required(),
      sessionId: z.string().required(),
    }),
  },
  get_speakers: {
    schema: z.object({
      action: z.const('get_speakers').required(),
      sessionId: z.string().required(),
      messageIds: z.array(z.string()),
      sinceTurn: z.number(),
    }),
  },
}

function isUnsafeInternalJsError(err: unknown): boolean {
  return (
    err instanceof TypeError ||
    err instanceof ReferenceError ||
    err instanceof RangeError ||
    err instanceof SyntaxError
  )
}

function sendBinaryResponse(
  res: ServerResponse,
  status: number,
  headers: Readonly<Record<string, string>>,
  body?: Buffer,
): void {
  if (typeof res.writeHead === 'function') {
    res.writeHead(status, headers)
  } else {
    res.statusCode = status
    if (typeof res.setHeader === 'function') {
      for (const [k, v] of Object.entries(headers)) {
        res.setHeader(k, v)
      }
    }
  }
  if (body !== undefined) {
    res.end(body)
  } else {
    res.end()
  }
}

async function readBoundedActionBodyWithSize(
  req: IncomingMessage,
  hardMaxBytes: number,
): Promise<{ readonly parsed: unknown; readonly totalBytes: number }> {
  const declaredLen = Number(req.headers['content-length'])
  if (Number.isFinite(declaredLen) && declaredLen > hardMaxBytes) {
    throw new ApsisHttpError(413, 'Request payload too large', 'APSIS_HTTP_PAYLOAD_TOO_LARGE')
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    const cleanup = (): void => {
      req.removeListener?.('data', onData)
      req.removeListener?.('end', onEnd)
      req.removeListener?.('error', onError)
      req.removeListener?.('aborted', onAborted)
      req.removeListener?.('close', onClose)
    }

    const fail = (err: Error): void => {
      if (done) return
      done = true
      cleanup()
      chunks.length = 0
      reject(err)
    }

    const onData = (chunk: Buffer | string): void => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.byteLength
      if (total > hardMaxBytes) {
        req.pause?.()
        fail(
          new ApsisHttpError(413, 'Request payload too large', 'APSIS_HTTP_PAYLOAD_TOO_LARGE'),
        )
        return
      }
      chunks.push(buf)
    }

    const onEnd = (): void => {
      if (done) return
      done = true
      cleanup()
      try {
        const rawText = Buffer.concat(chunks).toString('utf8').trim()
        chunks.length = 0
        if (!rawText) {
          reject(new ApsisHttpError(400, 'Empty JSON request body', 'APSIS_HTTP_BAD_JSON'))
          return
        }
        resolve({ parsed: JSON.parse(rawText) as unknown, totalBytes: total })
      } catch {
        chunks.length = 0
        reject(new ApsisHttpError(400, 'Malformed JSON request body', 'APSIS_HTTP_BAD_JSON'))
      }
    }

    const onError = (err: Error): void => {
      fail(err)
    }

    const onAborted = (): void => {
      fail(new ApsisHttpError(400, 'Request body aborted', 'APSIS_HTTP_ABORTED'))
    }

    const onClose = (): void => {
      if (!done && !req.complete) {
        fail(new ApsisHttpError(400, 'Request stream closed before body completed', 'APSIS_HTTP_ABORTED'))
      }
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.on('close', onClose)
  })
}

function mapGroupActionError(
  err: unknown,
): { readonly status: number; readonly code?: string; readonly message?: string } | undefined {
  if (err instanceof ApsisHttpError) {
    return { status: err.statusCode, code: err.code, message: err.message }
  }
  if (err instanceof GroupChatError) {
    return { status: err.statusCode, code: err.code, message: err.message }
  }
  const rawCode = (err as { code?: unknown } | undefined)?.code
  const code = typeof rawCode === 'string' ? rawCode : undefined
  if (code === 'APSIS_GROUP_NOT_FOUND' || code === 'APSIS_GROUP_ATTACHMENT_NOT_FOUND') {
    return { status: 404, code, message: err instanceof Error ? err.message : String(err) }
  }
  if (code === 'APSIS_GROUP_NOT_LOADED' || code === 'APSIS_GROUP_BUSY') {
    return { status: 409, code, message: err instanceof Error ? err.message : String(err) }
  }
  if (
    code === 'APSIS_GROUP_BAD_REQUEST' ||
    code === 'INVALID_IMAGE' ||
    code === 'UNSUPPORTED_MEDIA_TYPE' ||
    code === 'TOO_MANY_IMAGES' ||
    code === 'IMAGE_DIMENSIONS_EXCEEDED' ||
    code === 'IMAGE_PIXELS_EXCEEDED'
  ) {
    return { status: 400, code, message: err instanceof Error ? err.message : String(err) }
  }
  if (
    code === 'APSIS_GROUP_ATTACHMENT_TOO_LARGE' ||
    code === 'IMAGE_TOO_LARGE' ||
    code === 'FILE_TOO_LARGE'
  ) {
    return { status: 413, code, message: err instanceof Error ? err.message : String(err) }
  }
  if (
    code === 'APSIS_GROUP_ATTACHMENTS_UNAVAILABLE' ||
    code === 'APSIS_GROUP_DISPOSED' ||
    code === 'APSIS_GROUP_PERSISTENCE_UNAVAILABLE'
  ) {
    return { status: 503, code, message: err instanceof Error ? err.message : String(err) }
  }
  return undefined
}

function hasUnsafePathSegment(seg: string): boolean {
  return (
    seg.length === 0 ||
    seg === '.' ||
    seg === '..' ||
    seg.includes('/') ||
    seg.includes('\\') ||
    seg.includes('\0')
  )
}

export function mountGroupChatWebRoutes(
  webServer: WebServer,
  getSnapshot: (req: IncomingMessage) => ApsisGroupChatSnapshot,
  rejectUnauthorized: (req: IncomingMessage) => number | undefined,
  dispatchAction: (payload: GroupChatClientActionRequest) => Promise<unknown>,
  onInternalError?: (err: unknown) => void,
  extras?: GroupChatWebExtraHandlers,
): GroupChatWebBridgeHandle {
  let disposed = false
  const roomSubscribers = new Map<string, Set<ServerResponse>>()
  const subscriberStates = new WeakMap<
    ServerResponse,
    {
      backpressureWrites: number
      onDrain?: () => void
      req?: IncomingMessage
      onClose?: () => void
      peerSignal?: GroupChatPeerSignalLike
      onPeerAbort?: () => void
    }
  >()

  const enforceStreamAuth = (
    req: IncomingMessage,
    res: ServerResponse,
  ): GroupChatAuthAdmission => {
    if (typeof extras?.admitRequest === 'function') {
      let admission: GroupChatAuthAdmission
      try {
        admission = extras.admitRequest(req)
      } catch {
        admission = { ok: false, status: 403 }
      }
      if (!admission.ok) {
        const message =
          admission.status === 401
            ? 'Authentication required'
            : admission.status === 503
              ? 'Service unavailable'
              : 'Forbidden'
        sendApsisJson(res, admission.status, { ok: false, error: message })
      }
      return admission
    }
    if (!enforceApsisAuth(req, res, rejectUnauthorized)) {
      return { ok: false, status: 403 }
    }
    return { ok: true }
  }

  const snapshotHandler = createApsisSnapshotHandler({
    rejectUnauthorized,
    getSnapshot,
    ...(onInternalError ? { onInternalError } : {}),
  })

  const actionHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!enforceApsisAuth(req, res, rejectUnauthorized)) return
    if (!enforceApsisMethod(req, res, 'POST')) return
    if (!enforceApsisJsonContentType(req, res)) return
    if (disposed) {
      sendApsisJson(res, 503, {
        ok: false,
        code: 'APSIS_GROUP_DISPOSED',
        error: 'Group chat service is unavailable',
      })
      return
    }

    try {
      const { parsed, totalBytes } = await readBoundedActionBodyWithSize(
        req,
        MAX_SEND_MESSAGE_BODY_BYTES,
      )
      if (disposed) {
        sendApsisJson(res, 503, {
          ok: false,
          code: 'APSIS_GROUP_DISPOSED',
          error: 'Group chat service is unavailable',
        })
        return
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendApsisJson(res, 400, {
          ok: false,
          code: 'APSIS_HTTP_BAD_REQUEST',
          error: 'Expected JSON object payload',
        })
        return
      }

      const rawAction = (parsed as { action?: unknown }).action
      if (typeof rawAction !== 'string' || rawAction.trim().length === 0) {
        sendApsisJson(res, 400, {
          ok: false,
          code: 'APSIS_HTTP_BAD_REQUEST',
          error: 'Missing string "action" field',
        })
        return
      }

      // Keep strict 256 KiB ceiling for every action except `send_message` (24 MiB for 4×4 MiB Base64 attachments).
      if (rawAction !== 'send_message' && totalBytes > MAX_ACTION_BODY_BYTES) {
        sendApsisJson(res, 413, {
          ok: false,
          code: 'APSIS_HTTP_PAYLOAD_TOO_LARGE',
          error: 'Request payload too large',
        })
        return
      }

      const entry = Object.prototype.hasOwnProperty.call(GROUP_CHAT_ACTION_SCHEMAS, rawAction)
        ? GROUP_CHAT_ACTION_SCHEMAS[rawAction]
        : undefined
      if (!entry) {
        sendApsisJson(res, 400, {
          ok: false,
          code: 'APSIS_HTTP_UNKNOWN_ACTION',
          error: `Unknown action "${rawAction}"`,
        })
        return
      }

      const validated = validateWithSchemastery(entry.schema, parsed, {
        ...(entry.allowNullPaths ? { allowNullPaths: entry.allowNullPaths } : {}),
      }) as GroupChatClientActionRequest

      if (disposed) {
        sendApsisJson(res, 503, {
          ok: false,
          code: 'APSIS_GROUP_DISPOSED',
          error: 'Group chat service is unavailable',
        })
        return
      }

      const result = await dispatchAction(validated)
      sendApsisJson(res, 200, { ok: true, result })
    } catch (err) {
      const mapped = mapGroupActionError(err)
      if (mapped) {
        const safeMsg =
          mapped.status >= 500 && isUnsafeInternalJsError(err)
            ? 'Internal server error'
            : (mapped.message ?? (err instanceof Error ? err.message : String(err)))
        if (mapped.status >= 500) {
          onInternalError?.(err)
        }
        sendApsisJson(res, mapped.status, {
          ok: false,
          ...(mapped.code ? { code: mapped.code } : {}),
          error: safeMsg,
        })
        return
      }

      const rawStatus = (err as { statusCode?: unknown } | undefined)?.statusCode
      const explicitStatus =
        typeof rawStatus === 'number' &&
        Number.isInteger(rawStatus) &&
        rawStatus >= 400 &&
        rawStatus <= 599
          ? rawStatus
          : undefined
      const code =
        typeof (err as { code?: unknown } | undefined)?.code === 'string'
          ? (err as { code: string }).code
          : undefined

      if (explicitStatus !== undefined && explicitStatus < 500) {
        sendApsisJson(res, explicitStatus, {
          ok: false,
          ...(code ? { code } : {}),
          error: err instanceof Error ? err.message : String(err),
        })
        return
      }

      onInternalError?.(err)
      // D3-10: Never leak raw Node.js system errors (ENOENT/EACCES/host paths) in HTTP 500 responses.
      sendApsisJson(res, explicitStatus ?? 500, {
        ok: false,
        code: 'APSIS_INTERNAL_ERROR',
        error: 'Internal server error',
      })
    }
  }

  const removeRoomSubscriber = (
    sid: string,
    res: ServerResponse,
    disconnect: boolean,
  ): void => {
    const set = roomSubscribers.get(sid)
    if (set) {
      set.delete(res)
      if (set.size === 0) roomSubscribers.delete(sid)
    }
    const st = subscriberStates.get(res)
    if (st) {
      if (st.onDrain) {
        res.off?.('drain', st.onDrain)
        res.removeListener?.('drain', st.onDrain)
        st.onDrain = undefined
      }
      if (st.onClose) {
        st.req?.off?.('close', st.onClose)
        st.req?.removeListener?.('close', st.onClose)
        res.off?.('close', st.onClose)
        res.removeListener?.('close', st.onClose)
        st.onClose = undefined
        st.req = undefined
      }
      if (st.peerSignal && st.onPeerAbort) {
        st.peerSignal.removeEventListener?.('abort', st.onPeerAbort)
        st.onPeerAbort = undefined
        st.peerSignal = undefined
      }
    }
    if (disconnect && !res.writableEnded && !res.destroyed) {
      try {
        res.end()
      } catch {
        try {
          res.destroy?.()
        } catch {
          // Ignore already-closed sockets
        }
      }
    }
  }

  const writeSseRaw = (sid: string, res: ServerResponse, payload: string): void => {
    if (res.writableEnded || res.destroyed) {
      removeRoomSubscriber(sid, res, false)
      return
    }
    const bufferedBefore = typeof res.writableLength === 'number' ? res.writableLength : 0
    if (bufferedBefore > MAX_SSE_SUBSCRIBER_BUFFERED_BYTES) {
      removeRoomSubscriber(sid, res, true)
      return
    }
    let state = subscriberStates.get(res)
    if (!state) {
      state = { backpressureWrites: 0 }
      subscriberStates.set(res, state)
    }
    let ok = true
    try {
      ok = res.write(payload)
    } catch {
      removeRoomSubscriber(sid, res, true)
      return
    }
    const bufferedAfter = typeof res.writableLength === 'number' ? res.writableLength : 0
    if (bufferedAfter > MAX_SSE_SUBSCRIBER_BUFFERED_BYTES) {
      removeRoomSubscriber(sid, res, true)
      return
    }
    if (ok === false) {
      state.backpressureWrites += 1
      if (state.backpressureWrites >= MAX_SSE_BACKPRESSURE_WRITES) {
        removeRoomSubscriber(sid, res, true)
      }
    } else {
      state.backpressureWrites = 0
    }
  }

  const writeSseEvent = (
    sid: string,
    res: ServerResponse,
    event: GroupRoomStreamEvent,
  ): void => {
    writeSseRaw(sid, res, `data: ${JSON.stringify(event)}\n\n`)
  }

  const emitRoomEvent = (sessionId: string, event: GroupRoomStreamEvent): void => {
    if (disposed) return
    const sid = sessionId.trim().replace(/^s_/, '')
    const set = roomSubscribers.get(sid)
    if (!set || set.size === 0) return
    for (const res of [...set]) {
      writeSseEvent(sid, res, event)
    }
  }

  const closeRoomSubscribers = (sessionId: string): void => {
    const sid = sessionId.trim().replace(/^s_/, '')
    const set = roomSubscribers.get(sid)
    if (!set) return
    for (const res of [...set]) {
      removeRoomSubscriber(sid, res, true)
    }
    roomSubscribers.delete(sid)
  }

  const heartbeatInterval = setInterval(() => {
    if (disposed) return
    for (const [sid, set] of [...roomSubscribers.entries()]) {
      for (const res of [...set]) {
        writeSseRaw(sid, res, ': keepalive\n\n')
      }
    }
  }, 20_000)
  heartbeatInterval.unref?.()

  const streamHandler = (req: IncomingMessage, res: ServerResponse): void => {
    const auth = enforceStreamAuth(req, res)
    if (!auth.ok) return
    if (!enforceApsisMethod(req, res, 'GET')) return
    if (disposed || !extras) {
      sendApsisJson(res, 503, {
        ok: false,
        code: 'APSIS_GROUP_DISPOSED',
        error: 'Group chat stream unavailable',
      })
      return
    }

    let rawSid = ''
    try {
      const parsed = new URL(req.url ?? GROUP_CHAT_STREAM_PATH, 'http://127.0.0.1')
      rawSid = parsed.searchParams.get('sessionId')?.trim() ?? ''
    } catch {
      rawSid = ''
    }
    if (!rawSid) {
      sendApsisJson(res, 400, {
        ok: false,
        code: 'APSIS_GROUP_BAD_REQUEST',
        error: 'Missing required "sessionId" query parameter.',
      })
      return
    }
    const sid = rawSid.replace(/^s_/, '')
    const initialRelay = extras.getInitialRoomRelay(sid)
    if (!initialRelay) {
      sendApsisJson(res, 404, {
        ok: false,
        code: 'APSIS_GROUP_NOT_FOUND',
        error: `Group chat session "${sid}" was not found.`,
      })
      return
    }

    const peerSignal = auth.peer?.signal
    if (peerSignal?.aborted) {
      sendApsisJson(res, 401, { ok: false, error: 'Authentication required' })
      return
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()

    let set = roomSubscribers.get(sid)
    if (!set) {
      set = new Set()
      roomSubscribers.set(sid, set)
    }
    set.add(res)

    const cleanup = (): void => {
      removeRoomSubscriber(sid, res, false)
    }
    const onPeerAbort = (): void => {
      removeRoomSubscriber(sid, res, true)
    }
    const subState: {
      backpressureWrites: number
      onDrain?: () => void
      req?: IncomingMessage
      onClose?: () => void
      peerSignal?: GroupChatPeerSignalLike
      onPeerAbort?: () => void
    } = {
      backpressureWrites: 0,
      req,
      onClose: cleanup,
    }
    const onDrain = (): void => {
      subState.backpressureWrites = 0
    }
    subState.onDrain = onDrain
    subscriberStates.set(res, subState)
    res.on?.('drain', onDrain)
    req.once?.('close', cleanup)
    res.once?.('close', cleanup)

    if (peerSignal) {
      if (peerSignal.aborted) {
        onPeerAbort()
        return
      }
      subState.peerSignal = peerSignal
      subState.onPeerAbort = onPeerAbort
      peerSignal.addEventListener?.('abort', onPeerAbort, { once: true })
    }

    writeSseEvent(sid, res, {
      type: 'relay_phase',
      sessionId: sid,
      relay: initialRelay,
    })
  }

  const mediaLifetime = new AbortController()
  const attachmentHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!enforceApsisAuth(req, res, rejectUnauthorized)) return

    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      sendApsisJson(
        res,
        405,
        { ok: false, error: 'Method Not Allowed (expected GET, HEAD)' },
        { allow: 'GET, HEAD' },
      )
      return
    }

    if (disposed || !extras) {
      sendApsisJson(res, 404, {
        ok: false,
        code: 'APSIS_GROUP_ATTACHMENT_NOT_FOUND',
        error: 'Attachment not found',
      })
      return
    }

    const rawUrl = req.url ?? '/'
    const qIdx = rawUrl.indexOf('?')
    const rawPathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
    if (!rawPathname.startsWith(`${GROUP_CHAT_ATTACHMENTS_PATH}/`)) {
      sendApsisJson(res, 404, {
        ok: false,
        code: 'APSIS_GROUP_ATTACHMENT_NOT_FOUND',
        error: 'Attachment not found',
      })
      return
    }

    const suffix = rawPathname.slice(GROUP_CHAT_ATTACHMENTS_PATH.length + 1)
    const rawSegments = suffix.split('/')
    if (rawSegments.length !== 2 || !rawSegments[0] || !rawSegments[1]) {
      sendApsisJson(res, 400, {
        ok: false,
        code: 'APSIS_GROUP_BAD_REQUEST',
        error: 'Invalid attachment path (expected /api/apsis/groups/attachments/:sessionId/:attachmentId)',
      })
      return
    }

    let sessionId: string
    let attachmentId: string
    try {
      sessionId = decodeURIComponent(rawSegments[0]).trim()
      attachmentId = decodeURIComponent(rawSegments[1]).trim()
    } catch {
      sendApsisJson(res, 400, {
        ok: false,
        code: 'APSIS_GROUP_BAD_REQUEST',
        error: 'Malformed URL encoding in attachment path.',
      })
      return
    }

    if (hasUnsafePathSegment(sessionId) || hasUnsafePathSegment(attachmentId)) {
      sendApsisJson(res, 400, {
        ok: false,
        code: 'APSIS_GROUP_BAD_REQUEST',
        error: 'Invalid attachment path segment.',
      })
      return
    }

    try {
      const attachment = await extras.readRoomAttachment(sessionId, attachmentId)
      if (attachment?.kind === 'media') {
        try {
          if (disposed) { res.writeHead(404).end(); return }
          if (!extras.admitRequest) { res.writeHead(403).end(); return }
          await withMediaOwner(req, res, extras.admitRequest, mediaLifetime.signal,
            signal => streamMedia(req, res, attachment.media, signal))
        } finally {
          attachment.release()
        }
        return
      }
      if (!attachment || disposed) {
        sendApsisJson(res, 404, {
          ok: false,
          code: 'APSIS_GROUP_ATTACHMENT_NOT_FOUND',
          error: 'Attachment not found',
        })
        return
      }
      const headers: Record<string, string> = {
        'content-type': attachment.mimeType,
        'content-length': String(attachment.bytes.byteLength),
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'",
        'cache-control': 'private, max-age=300',
        ...(attachment.kind === 'file'
          ? {
              'content-disposition': formatAttachmentContentDisposition(attachment.name),
            }
          : {}),
      }
      sendBinaryResponse(res, 200, headers, method === 'HEAD' ? undefined : attachment.bytes)
    } catch (err) {
      const mapped = mapGroupActionError(err)
      if (mapped) {
        const safeMsg =
          mapped.status >= 500 && isUnsafeInternalJsError(err)
            ? 'Internal server error'
            : (mapped.message ?? 'Attachment request failed')
        if (mapped.status >= 500) {
          onInternalError?.(err)
        }
        sendApsisJson(res, mapped.status, {
          ok: false,
          ...(mapped.code ? { code: mapped.code } : {}),
          error: safeMsg,
        })
        return
      }
      onInternalError?.(err)
      sendApsisJson(res, 500, {
        ok: false,
        code: 'APSIS_INTERNAL_ERROR',
        error: 'Internal server error',
      })
    }
  }

  const unregisterUpload = extras?.uploadMedia && extras.admitRequest && webServer.register({
    kind: 'exact', path: GROUP_MEDIA_UPLOAD_PATH,
    handler: (req, res) => withMediaOwner(req, res, extras.admitRequest!, mediaLifetime.signal,
      signal => receiveUpload(req, res, signal, extras.uploadMedia!, true)),
  })
  const unregisterSnapshot = webServer.register({
    kind: 'exact',
    path: GROUP_CHAT_SNAPSHOT_PATH,
    handler(req, res) {
      if (disposed) {
        sendApsisJson(res, 503, {
          ok: false,
          code: 'APSIS_GROUP_DISPOSED',
          error: 'Group chat service is unavailable',
        })
        return
      }
      void snapshotHandler(req, res)
    },
  })

  const unregisterActions = webServer.register({
    kind: 'exact',
    path: GROUP_CHAT_ACTIONS_PATH,
    handler(req, res) {
      void actionHandler(req, res)
    },
  })

  const unregisterStream = webServer.register({
    kind: 'exact',
    path: GROUP_CHAT_STREAM_PATH,
    handler(req, res) {
      streamHandler(req, res)
    },
  })

  const unregisterAttachments = webServer.register({
    kind: 'prefix',
    path: GROUP_CHAT_ATTACHMENTS_PATH,
    handler(req, res) {
      void attachmentHandler(req, res)
    },
  })

  const hasRoomSubscribers = (sessionId: string): boolean => {
    const clean = sessionId.replace(/^s_/, '')
    const set = roomSubscribers.get(clean)
    return Boolean(set && set.size > 0)
  }

  return {
    emitRoomEvent,
    hasRoomSubscribers,
    closeRoomSubscribers,
    dispose(): void {
      if (disposed) return
      disposed = true
      clearInterval(heartbeatInterval)
      for (const [sid, set] of [...roomSubscribers.entries()]) {
        for (const res of [...set]) {
          removeRoomSubscriber(sid, res, true)
        }
      }
      roomSubscribers.clear()
      unregisterSnapshot()
      mediaLifetime.abort()
      unregisterUpload?.()
      unregisterActions()
      unregisterStream()
      unregisterAttachments()
    },
  }
}
