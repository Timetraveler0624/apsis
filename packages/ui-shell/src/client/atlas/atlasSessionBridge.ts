import { useCallback, useEffect, useRef, useState } from 'react'
import {
  normalizeApsisSessionId,
  readApsisClients,
  type ApsisGroupChatClientLike,
  type ApsisGroupRoomStreamEventLike,
  type ApsisGroupTimelineMessageLike,
  type ApsisServiceLookupLike,
} from '../chat/apsis-stores.js'
import type { HostObservable } from '../shell/layout-store.js'
import { extractSessionMoonsFromEvents } from './atlasDataAdapter.js'
import type {
  AtlasLiveMessageItem,
  AtlasLiveToolCallSummary,
  AtlasMoonItem,
  AtlasSessionLiveSnapshot,
} from './atlasTypes.js'

// ---------------------------------------------------------------------------
// Defensive DSH Session Controller & Remote interfaces (zero hard coupling)
// ---------------------------------------------------------------------------

interface HostSessionFaceLike extends HostObservable<{ readonly running?: boolean; readonly loadingOlder?: boolean }> {
  readonly sessionId?: string
  prompt?(
    content: readonly { readonly type: 'text'; readonly text: string }[],
    mode: 'queue' | 'steer',
  ): Promise<{ readonly ok?: boolean; readonly error?: { readonly message?: string } }>
  cancel?(): Promise<unknown>
  loadOlder?(): Promise<void>
}

interface HostSessionEventWindowLike {
  readonly entries?: readonly unknown[]
  readonly hasMore?: boolean
  readonly revision?: number
}

interface HostSessionBindingLike {
  readonly sessionId: string
  readonly session?: HostSessionFaceLike
  readonly eventSource?: HostObservable<HostSessionEventWindowLike>
}

interface HostSessionReferenceLike {
  readonly sessionId: string
  readonly binding?: HostSessionBindingLike
  readonly ready?: Promise<HostSessionBindingLike>
  release(): void
}

interface HostSessionsControllerLike {
  retain?(
    sessionId: string,
    options: { readonly source: string; readonly signal?: AbortSignal },
  ): HostSessionReferenceLike
  binding?(sessionId: string): HostSessionBindingLike | undefined
}

interface HostRemoteSessionPageResponseLike {
  readonly ok?: boolean
  readonly value?: {
    readonly records?: readonly unknown[]
    readonly hasMore?: boolean
  }
  readonly records?: readonly unknown[]
  readonly hasMore?: boolean
}

interface HostRemoteSessionLike {
  page?(request: {
    readonly address: { readonly kind: 'session'; readonly sessionId: string }
    readonly maxMessages?: number
    readonly beforeSeq?: number
  }): Promise<HostRemoteSessionPageResponseLike>
  events?(request: {
    readonly address: { readonly kind: 'session'; readonly sessionId: string }
    readonly maxMessages?: number
    readonly beforeSeq?: number
  }): Promise<HostRemoteSessionPageResponseLike>
}

const INTERNAL_USER_SOURCE_KINDS = new Set<string>([
  'apsis:memory-recall',
  'apsis:regenerate-sentinel',
  'compact-checkpoint',
  'runtime-context',
  'tool-registry',
  'system-reminder',
])

const IMAGE_BLOCK_TYPES = new Set<string>(['image', 'image_url', 'input_image'])
const ATTACHMENT_BLOCK_TYPES = new Set<string>([
  'file',
  'audio',
  'video',
  'document',
  'attachment',
  'resource',
])

function resolveHostService<T>(ctx: ApsisServiceLookupLike | undefined, name: string): T | undefined {
  if (!ctx || typeof ctx.get !== 'function') return undefined
  try {
    return ctx.get(name) as T | undefined
  } catch {
    return undefined
  }
}

function resolveRemoteSession(ctx: ApsisServiceLookupLike | undefined): HostRemoteSessionLike | undefined {
  const direct = resolveHostService<HostRemoteSessionLike>(ctx, 'remote.session')
  if (direct && (typeof direct.page === 'function' || typeof direct.events === 'function')) {
    return direct
  }
  const remoteSvc = resolveHostService<{ readonly session?: HostRemoteSessionLike }>(ctx, 'remote')
  if (remoteSvc) {
    try {
      const sub = remoteSvc.session
      if (sub && (typeof sub.page === 'function' || typeof sub.events === 'function')) {
        return sub
      }
    } catch {
      // Cordis proxy guard
    }
  }
  return undefined
}

function extractTextAndReasoningFromContent(
  content: unknown,
  placeholders?: { readonly image?: string; readonly attachment?: string },
): { readonly text: string; readonly reasoning: string } {
  if (typeof content === 'string') {
    return { text: content.trim(), reasoning: '' }
  }
  if (!Array.isArray(content)) return { text: '', reasoning: '' }

  const textParts: string[] = []
  const reasoningParts: string[] = []
  let hasImage = false
  let hasAttachment = false

  for (const block of content) {
    if (typeof block === 'string') {
      if (block.trim().length > 0) textParts.push(block)
      continue
    }
    if (!block || typeof block !== 'object') continue
    const rec = block as {
      readonly type?: unknown
      readonly kind?: unknown
      readonly text?: unknown
      readonly thinking?: unknown
    }
    const t = typeof rec.type === 'string' ? rec.type : typeof rec.kind === 'string' ? rec.kind : ''
    if (t === 'text' && typeof rec.text === 'string' && rec.text.length > 0) {
      textParts.push(rec.text)
    } else if (
      (t === 'reasoning' || t === 'thinking') &&
      typeof (rec.text ?? rec.thinking) === 'string'
    ) {
      const rText = String(rec.text ?? rec.thinking)
      if (rText.trim().length > 0) reasoningParts.push(rText)
    } else if (IMAGE_BLOCK_TYPES.has(t)) {
      hasImage = true
    } else if (ATTACHMENT_BLOCK_TYPES.has(t)) {
      hasAttachment = true
    }
  }

  let text = textParts.join('\n\n').trim()
  if (!text) {
    if (hasImage) text = placeholders?.image ?? '[Image]'
    else if (hasAttachment) text = placeholders?.attachment ?? '[Attachment]'
  }
  return { text, reasoning: reasoningParts.join('\n').trim() }
}

function parseReplaceRange(surfaceOp: unknown): { readonly startSeq: number; readonly endSeq: number } | null {
  if (!surfaceOp || typeof surfaceOp !== 'object') return null
  const op = surfaceOp as { readonly op?: unknown; readonly startSeq?: unknown; readonly endSeq?: unknown }
  if (
    op.op === 'replace' &&
    typeof op.startSeq === 'number' &&
    Number.isFinite(op.startSeq) &&
    typeof op.endSeq === 'number' &&
    Number.isFinite(op.endSeq)
  ) {
    return { startSeq: op.startSeq, endSeq: op.endSeq }
  }
  return null
}

/**
 * Pure parser transforming DSH `SessionEventWindow.entries` (durable events + transient
 * `assistant/live-chunk` streaming deltas) into clean chronological `AtlasLiveMessageItem[]`.
 */
export function extractLiveMessagesFromEventEntries(
  entries: readonly unknown[] | undefined,
  placeholders?: { readonly image?: string; readonly attachment?: string },
): readonly AtlasLiveMessageItem[] {
  if (!Array.isArray(entries) || entries.length === 0) return []

  let messages: AtlasLiveMessageItem[] = []
  const settledTurnSteps = new Set<string>()
  const toolByCallId = new Map<string, AtlasLiveToolCallSummary>()
  const pendingTools: AtlasLiveToolCallSummary[] = []

  interface LiveAttemptAcc {
    readonly attemptId: string
    readonly turn?: number
    readonly step?: number
    readonly seq?: number
    readonly time?: number
    text: string
    reasoning: string
    readonly tools: AtlasLiveToolCallSummary[]
  }
  const liveAttempts = new Map<string, LiveAttemptAcc>()

  const flushPendingToolsIntoLastAssistant = (): void => {
    if (pendingTools.length === 0) return
    const snapshot = [...pendingTools]
    pendingTools.length = 0
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]!.role === 'assistant') {
        const prev = messages[i]!
        messages[i] = {
          ...prev,
          tools: [...(prev.tools ?? []), ...snapshot],
        }
        return
      }
    }
    messages.push({
      id: `assistant-tools-${String(messages.length)}`,
      role: 'assistant',
      text: '',
      tools: snapshot,
    })
  }

  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i]
    if (!raw || typeof raw !== 'object') continue
    const entryRec = raw as { readonly type?: unknown; readonly event?: unknown }
    const isTransient = entryRec.type === 'transient'
    const ev = (entryRec.event && typeof entryRec.event === 'object'
      ? entryRec.event
      : raw) as {
      readonly type?: unknown
      readonly seq?: unknown
      readonly time?: unknown
      readonly data?: unknown
      readonly surfaceOp?: unknown
    }
    if (!ev || typeof ev !== 'object') continue

    const seq = typeof ev.seq === 'number' && Number.isFinite(ev.seq) ? ev.seq : undefined
    const time = typeof ev.time === 'number' && Number.isFinite(ev.time) ? ev.time : undefined
    const data = ev.data && typeof ev.data === 'object' ? (ev.data as Record<string, unknown>) : null

    if (!isTransient) {
      const replaceRange = parseReplaceRange(ev.surfaceOp)
      if (replaceRange) {
        messages = messages.filter(
          m => m.seq === undefined || m.seq < replaceRange.startSeq || m.seq > replaceRange.endSeq,
        )
      }
    }

    // Transient live streaming chunks (`assistant/live-chunk`)
    if (ev.type === 'assistant/live-chunk' && data) {
      const attemptId =
        typeof data.attemptId === 'string' && data.attemptId.trim()
          ? data.attemptId.trim()
          : `attempt-${String(data.turn ?? 0)}-${String(data.step ?? 0)}`
      const turn = typeof data.turn === 'number' ? data.turn : undefined
      const step = typeof data.step === 'number' ? data.step : undefined
      const chunk =
        data.chunk && typeof data.chunk === 'object'
          ? (data.chunk as Record<string, unknown>)
          : null
      if (!chunk) continue

      let acc = liveAttempts.get(attemptId)
      if (!acc) {
        acc = { attemptId, turn, step, seq, time, text: '', reasoning: '', tools: [] }
        liveAttempts.set(attemptId, acc)
      }

      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        acc.text += chunk.text
      } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
        acc.reasoning += chunk.text
      } else if (chunk.type === 'tool-call-delta') {
        const callId = typeof chunk.id === 'string' && chunk.id ? chunk.id : `live-${String(chunk.index ?? 0)}`
        const toolName = typeof chunk.name === 'string' && chunk.name ? chunk.name : undefined
        const existingIdx = acc.tools.findIndex(t => t.id === callId)
        if (existingIdx < 0 && toolName) {
          acc.tools.push({ id: callId, name: toolName, status: 'running' })
        } else if (existingIdx >= 0 && toolName) {
          acc.tools[existingIdx] = { ...acc.tools[existingIdx]!, name: toolName }
        }
      }
      continue
    }

    // Durable user message
    if (ev.type === 'user/message' && data) {
      flushPendingToolsIntoLastAssistant()
      const src = data.source && typeof data.source === 'object' ? (data.source as { readonly kind?: unknown }) : null
      if (typeof src?.kind === 'string' && INTERNAL_USER_SOURCE_KINDS.has(src.kind)) continue
      const { text } = extractTextAndReasoningFromContent(data.content, placeholders)
      if (!text) continue
      messages.push({
        id: seq !== undefined ? `user-${String(seq)}` : `user-idx-${String(i)}`,
        role: 'user',
        text,
        ...(time !== undefined ? { time } : {}),
        ...(seq !== undefined ? { seq } : {}),
      })
      continue
    }

    // Durable assistant message
    if (ev.type === 'assistant/message' && data) {
      const turn = typeof data.turn === 'number' ? data.turn : undefined
      const step = typeof data.step === 'number' ? data.step : undefined
      if (turn !== undefined && step !== undefined) {
        settledTurnSteps.add(`${String(turn)}:${String(step)}`)
      }
      const msgObj =
        data.message && typeof data.message === 'object'
          ? (data.message as { readonly content?: unknown })
          : null
      const { text, reasoning } = extractTextAndReasoningFromContent(
        msgObj?.content ?? data.content,
        placeholders,
      )
      const attachedTools = pendingTools.length > 0 ? [...pendingTools] : undefined
      pendingTools.length = 0
      if (!text && !reasoning && (!attachedTools || attachedTools.length === 0)) continue
      messages.push({
        id: seq !== undefined ? `assistant-${String(seq)}` : `assistant-idx-${String(i)}`,
        role: 'assistant',
        text,
        ...(reasoning ? { reasoning } : {}),
        ...(data.interrupted === true ? { interrupted: true } : {}),
        ...(attachedTools ? { tools: attachedTools } : {}),
        ...(time !== undefined ? { time } : {}),
        ...(seq !== undefined ? { seq } : {}),
      })
      continue
    }

    // Durable tool call / tool result
    if (ev.type === 'tool/call' && data) {
      const callId =
        typeof data.callId === 'string' || typeof data.callId === 'number'
          ? String(data.callId)
          : `call-${String(i)}`
      const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : 'tool'
      const summary: AtlasLiveToolCallSummary = { id: callId, name, status: 'running' }
      toolByCallId.set(callId, summary)
      pendingTools.push(summary)
      continue
    }

    if (ev.type === 'tool/result' && data) {
      const msgRec = data.message && typeof data.message === 'object' ? (data.message as Record<string, unknown>) : null
      const srcRec = msgRec?.source && typeof msgRec.source === 'object' ? (msgRec.source as Record<string, unknown>) : null
      const callId =
        typeof srcRec?.callId === 'string' || typeof srcRec?.callId === 'number'
          ? String(srcRec.callId)
          : undefined
      if (callId) {
        const nextStatus: 'done' | 'error' = msgRec?.isError === true ? 'error' : 'done'
        const prevTool = toolByCallId.get(callId)
        if (prevTool) {
          const updated: AtlasLiveToolCallSummary = { ...prevTool, status: nextStatus }
          toolByCallId.set(callId, updated)
          const pIdx = pendingTools.findIndex(t => t.id === callId)
          if (pIdx >= 0) pendingTools[pIdx] = updated
          for (let mIdx = messages.length - 1; mIdx >= 0; mIdx -= 1) {
            const m = messages[mIdx]!
            if (!m.tools) continue
            const tIdx = m.tools.findIndex(t => t.id === callId)
            if (tIdx >= 0) {
              const nextTools = [...m.tools]
              nextTools[tIdx] = updated
              messages[mIdx] = { ...m, tools: nextTools }
              break
            }
          }
        }
      }
    }
  }

  flushPendingToolsIntoLastAssistant()

  // Append active un-settled streaming attempts at the tail
  for (const acc of liveAttempts.values()) {
    if (
      acc.turn !== undefined &&
      acc.step !== undefined &&
      settledTurnSteps.has(`${String(acc.turn)}:${String(acc.step)}`)
    ) {
      continue
    }
    if (!acc.text && !acc.reasoning && acc.tools.length === 0) continue
    messages.push({
      id: `live-${acc.attemptId}`,
      role: 'assistant',
      text: acc.text,
      ...(acc.reasoning ? { reasoning: acc.reasoning } : {}),
      ...(acc.tools.length > 0 ? { tools: acc.tools } : {}),
      streaming: true,
      ...(acc.time !== undefined ? { time: acc.time } : {}),
      ...(acc.seq !== undefined ? { seq: acc.seq } : {}),
    })
  }

  return messages
}

/**
 * Lazily hydrates a session's real Artifact Moons and short preview snippet:
 * 1. If already retained in `ctx.sessions`, reads `binding.eventSource` synchronously (0 RPC).
 * 2. Otherwise performs a cold `remote.session.page` fetch (never activating archived sessions).
 */
export async function hydrateAtlasSessionMoonsCold(
  ctx: ApsisServiceLookupLike | undefined,
  sessionId: string,
): Promise<{ readonly moons: readonly AtlasMoonItem[]; readonly preview: string } | null> {
  const sessionsSvc = resolveHostService<HostSessionsControllerLike>(ctx, 'sessions')
  const existingBinding = sessionsSvc?.binding?.(sessionId)
  if (existingBinding?.eventSource) {
    const snap = existingBinding.eventSource.getSnapshot()
    const moons = extractSessionMoonsFromEvents({ sessionId, eventSourceSnapshot: snap })
    const msgs = extractLiveMessagesFromEventEntries(snap?.entries)
    const lastText = [...msgs].reverse().find(m => m.text.trim().length > 0)?.text ?? ''
    return { moons, preview: lastText.slice(0, 140) }
  }

  const remoteSession = resolveRemoteSession(ctx)
  const loader = remoteSession?.page ?? remoteSession?.events
  if (typeof loader !== 'function') return null

  try {
    const raw = await loader({
      address: { kind: 'session', sessionId },
      maxMessages: 60,
    })
    if (raw && typeof raw === 'object' && 'ok' in raw && raw.ok === false) return null
    const payload = raw && typeof raw === 'object' && 'value' in raw && raw.value ? raw.value : raw
    const records = Array.isArray(payload?.records) ? payload.records : []
    const moons = extractSessionMoonsFromEvents({
      sessionId,
      eventSourceSnapshot: { entries: records },
    })
    const msgs = extractLiveMessagesFromEventEntries(records)
    const lastText = [...msgs].reverse().find(m => m.text.trim().length > 0)?.text ?? ''
    return { moons, preview: lastText.slice(0, 140) }
  } catch {
    return null
  }
}

export interface UseAtlasLiveSessionOptions {
  readonly ctx: ApsisServiceLookupLike | undefined
  readonly sessionId: string
  readonly isGroup: boolean
  readonly isArchived: boolean
  readonly enabled?: boolean
  readonly hostRunning?: boolean
  readonly placeholders?: { readonly image?: string; readonly attachment?: string }
  readonly onMoonsHydrated?: (
    sessionId: string,
    moons: readonly AtlasMoonItem[] | null,
    preview: string,
  ) => void
}

export interface AtlasLiveSessionHandle {
  readonly snapshot: AtlasSessionLiveSnapshot
  readonly sendMessage: (text: string) => Promise<boolean>
  readonly cancelRun: () => Promise<void>
  readonly loadOlder: () => Promise<void>
}

function toLiveGroupMessage(m: ApsisGroupTimelineMessageLike): AtlasLiveMessageItem {
  return {
    id: m.id,
    role: m.role === 'user' ? 'user' : 'assistant',
    text: m.text ?? '',
    ...(m.reasoning ? { reasoning: m.reasoning } : {}),
    ...(m.speaker?.displayName ? { senderName: m.speaker.displayName } : {}),
    ...(m.speaker?.accentColor ? { senderColor: m.speaker.accentColor } : {}),
    ...(m.interrupted ? { interrupted: true } : {}),
    seq: m.seq,
  }
}

function mergeGroupMessage(
  list: readonly AtlasLiveMessageItem[],
  incoming: AtlasLiveMessageItem,
): AtlasLiveMessageItem[] {
  const next = list.slice()
  const existingIdx = next.findIndex(
    item =>
      item.id === incoming.id ||
      (incoming.seq !== undefined && item.seq !== undefined && item.seq === incoming.seq),
  )
  if (existingIdx >= 0) {
    next[existingIdx] = incoming
  } else {
    next.push(incoming)
  }
  next.sort((a, b) => (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER))
  return next
}

/**
 * Multi-session live hook powering each open 3D Star Atlas floating window concurrently:
 * - Regular DSH sessions: `sessions.retain(sessionId, { source: 'atlasWindow' })` + live
 *   `binding.eventSource` / `binding.session` subscriptions + guaranteed `release()` on close/unmount.
 * - Lounge group rooms: `apsisGroupChatClient` (`getMessages`, `subscribeRoomStream`, `sendMessage`, `stopRelay`).
 */
export function useAtlasLiveSession({
  ctx,
  sessionId,
  isGroup,
  isArchived,
  enabled = true,
  hostRunning = false,
  placeholders,
  onMoonsHydrated,
}: UseAtlasLiveSessionOptions): AtlasLiveSessionHandle {
  const [messages, setMessages] = useState<readonly AtlasLiveMessageItem[]>([])
  const [moons, setMoons] = useState<readonly AtlasMoonItem[]>([])
  const [loading, setLoading] = useState<boolean>(true)
  const [loadingOlder, setLoadingOlder] = useState<boolean>(false)
  const [hasMore, setHasMore] = useState<boolean>(false)
  const [running, setRunning] = useState<boolean>(hostRunning)
  const [error, setError] = useState<string | null>(null)
  const [canSend, setCanSend] = useState<boolean>(false)

  const sessionFaceRef = useRef<HostSessionFaceLike | null>(null)
  const groupClientRef = useRef<ApsisGroupChatClientLike | null>(null)
  const onMoonsRef = useRef(onMoonsHydrated)
  onMoonsRef.current = onMoonsHydrated
  const placeholdersRef = useRef(placeholders)
  placeholdersRef.current = placeholders

  useEffect(() => {
    setRunning(prev => (hostRunning ? true : prev))
  }, [hostRunning])

  useEffect(() => {
    let disposed = false
    setMessages([])
    setMoons([])
    setError(null)
    setHasMore(false)
    setCanSend(false)
    setLoading(true)
    sessionFaceRef.current = null
    groupClientRef.current = null

    if (!enabled || isArchived) {
      setLoading(false)
      setCanSend(false)
      return () => {
        disposed = true
      }
    }

    // Branch A: Lounge multi-partner room via `apsisGroupChatClient`
    if (isGroup) {
      const groupClient = readApsisClients(ctx).groupChat
      groupClientRef.current = groupClient ?? null
      setCanSend(Boolean(groupClient && typeof groupClient.sendMessage === 'function'))
      if (!groupClient) {
        setLoading(false)
        return () => {
          disposed = true
        }
      }

      const liveDrafts = new Map<string, { speakerName: string; speakerColor?: string; text: string; reasoning: string }>()
      let settledMessages: AtlasLiveMessageItem[] = []
      let fetchSeq = 0
      let hasLoadedInitial = false

      const publishMerged = (): void => {
        if (disposed) return
        const draftItems: AtlasLiveMessageItem[] = [...liveDrafts.entries()].map(([id, d]) => ({
          id: `lounge-draft-${id}`,
          role: 'assistant',
          text: d.text,
          ...(d.reasoning ? { reasoning: d.reasoning } : {}),
          senderName: d.speakerName,
          ...(d.speakerColor ? { senderColor: d.speakerColor } : {}),
          streaming: true,
        }))
        setMessages([...settledMessages, ...draftItems])
      }

      const emitGroupPreview = (): void => {
        const lastText =
          [...settledMessages].reverse().find(m => m.text.trim().length > 0)?.text ?? ''
        // Pass `null` for moons so Lounge preview updates never clobber hydrated moons with `[]`
        onMoonsRef.current?.(sessionId, null, lastText.slice(0, 140))
      }

      const refreshGroupMessages = async (): Promise<void> => {
        if (typeof groupClient.getMessages !== 'function') {
          if (!disposed) setLoading(false)
          return
        }
        const mySeq = ++fetchSeq
        try {
          const page = await groupClient.getMessages(sessionId, { limit: 60 })
          if (disposed || mySeq !== fetchSeq) return
          settledMessages = (page.messages ?? []).map(toLiveGroupMessage)
          hasLoadedInitial = true
          setHasMore(Boolean(page.hasMore))
          publishMerged()
          emitGroupPreview()
        } catch (err) {
          if (!disposed && mySeq === fetchSeq) {
            setError(err instanceof Error ? err.message : String(err))
          }
        } finally {
          if (!disposed && mySeq === fetchSeq) setLoading(false)
        }
      }

      void refreshGroupMessages()

      let unsubStream: (() => void) | undefined
      if (typeof groupClient.subscribeRoomStream === 'function') {
        unsubStream = groupClient.subscribeRoomStream(sessionId, (event: ApsisGroupRoomStreamEventLike) => {
          if (disposed) return
          if (event.type === 'stream_start') {
            const key = event.attemptId || event.agentId || 'speaker'
            liveDrafts.set(key, {
              speakerName: event.displayName || event.agentId || 'Assistant',
              ...(event.accentColor ? { speakerColor: event.accentColor } : {}),
              text: '',
              reasoning: '',
            })
            setRunning(true)
            publishMerged()
          } else if (event.type === 'stream_delta') {
            const key = event.attemptId || event.agentId || 'speaker'
            const prev = liveDrafts.get(key) ?? {
              speakerName: event.agentId || 'Assistant',
              text: '',
              reasoning: '',
            }
            if (event.deltaReasoning) prev.reasoning += event.deltaReasoning
            if (event.deltaText) prev.text += event.deltaText
            liveDrafts.set(key, prev)
            setRunning(true)
            publishMerged()
          } else if (event.type === 'stream_end') {
            const key = event.attemptId || event.agentId
            if (key) liveDrafts.delete(key)
            else liveDrafts.clear()
            publishMerged()
            void refreshGroupMessages()
          } else if (event.type === 'message_committed') {
            liveDrafts.clear()
            if (event.relay) {
              setRunning(event.relay.phase !== 'idle')
            }
            if (event.message) {
              settledMessages = mergeGroupMessage(settledMessages, toLiveGroupMessage(event.message))
              publishMerged()
              emitGroupPreview()
            }
            if (!hasLoadedInitial) {
              // Invalidate older in-flight initial page and re-fetch full history including this commit
              void refreshGroupMessages()
            } else {
              // Bump sequence so any stale earlier fetch cannot overwrite this live commit
              fetchSeq += 1
              setLoading(false)
            }
          } else if (event.type === 'compacted') {
            liveDrafts.clear()
            if (event.relay) {
              setRunning(event.relay.phase !== 'idle')
            }
            void refreshGroupMessages()
          } else if (event.type === 'room_deleted') {
            liveDrafts.clear()
            setCanSend(false)
            setRunning(false)
          } else if (event.type === 'relay_phase') {
            setRunning(event.relay.phase !== 'idle')
          } else if (event.type === 'error') {
            setError(event.message)
          }
        })
      }

      return () => {
        disposed = true
        unsubStream?.()
        groupClientRef.current = null
      }
    }

    // Branch B: Standard DSH session via `sessions.retain(sessionId, { source: 'atlasWindow' })`
    const sessionsSvc = resolveHostService<HostSessionsControllerLike>(ctx, 'sessions')
    if (!sessionsSvc || typeof sessionsSvc.retain !== 'function') {
      setCanSend(false)
      void hydrateAtlasSessionMoonsCold(ctx, sessionId).then(res => {
        if (disposed) return
        if (res) {
          setMoons(res.moons)
          onMoonsRef.current?.(sessionId, res.moons, res.preview)
        }
        setLoading(false)
      })
      return () => {
        disposed = true
      }
    }

    let ref: HostSessionReferenceLike | null = null
    let unsubEvents: (() => void) | undefined
    let unsubSession: (() => void) | undefined
    const abortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null

    try {
      ref = sessionsSvc.retain(sessionId, {
        source: 'atlasWindow',
        ...(abortCtrl ? { signal: abortCtrl.signal } : {}),
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setLoading(false)
      setCanSend(false)
      return () => {
        disposed = true
      }
    }

    const syncFromBinding = (binding: HostSessionBindingLike): void => {
      if (disposed) return
      sessionFaceRef.current = binding.session ?? null
      setCanSend(Boolean(binding.session && typeof binding.session.prompt === 'function'))

      const evSnap = binding.eventSource?.getSnapshot()
      if (evSnap) {
        const nextMsgs = extractLiveMessagesFromEventEntries(evSnap.entries, placeholdersRef.current)
        const nextMoons = extractSessionMoonsFromEvents({ sessionId, eventSourceSnapshot: evSnap })
        setMessages(nextMsgs)
        setMoons(nextMoons)
        setHasMore(Boolean(evSnap.hasMore))
        const lastText = [...nextMsgs].reverse().find(m => m.text.trim().length > 0)?.text ?? ''
        onMoonsRef.current?.(sessionId, nextMoons, lastText.slice(0, 140))
      }

      const sessSnap = binding.session?.getSnapshot?.()
      if (sessSnap) {
        setRunning(Boolean(sessSnap.running))
        setLoadingOlder(Boolean(sessSnap.loadingOlder))
      }
    }

    const attachBinding = (binding: HostSessionBindingLike): void => {
      if (disposed) return
      syncFromBinding(binding)
      setLoading(false)
      if (binding.eventSource && typeof binding.eventSource.subscribe === 'function') {
        unsubEvents = binding.eventSource.subscribe(() => {
          syncFromBinding(binding)
        })
      }
      if (binding.session && typeof binding.session.subscribe === 'function') {
        unsubSession = binding.session.subscribe(() => {
          if (disposed) return
          const snap = binding.session?.getSnapshot?.()
          if (snap) {
            setRunning(Boolean(snap.running))
            setLoadingOlder(Boolean(snap.loadingOlder))
          }
        })
      }
    }

    if (ref.ready && typeof ref.ready.then === 'function') {
      void ref.ready.then(
        binding => attachBinding(binding),
        err => {
          if (disposed) return
          setError(err instanceof Error ? err.message : String(err))
          setLoading(false)
        },
      )
    } else if (ref.binding) {
      attachBinding(ref.binding)
    } else {
      setLoading(false)
    }

    return () => {
      disposed = true
      abortCtrl?.abort()
      unsubEvents?.()
      unsubSession?.()
      sessionFaceRef.current = null
      try {
        ref?.release()
      } catch {
        // Already released
      }
    }
  }, [ctx, sessionId, isGroup, isArchived, enabled])

  const sendMessage = useCallback(
    async (rawText: string): Promise<boolean> => {
      const trimmed = rawText.trim()
      if (!trimmed || !enabled || isArchived) return false
      setError(null)
      if (isGroup) {
        const client = groupClientRef.current
        if (!client || typeof client.sendMessage !== 'function') return false
        try {
          await client.sendMessage({ sessionId, text: trimmed })
          return true
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
          return false
        }
      }
      const face = sessionFaceRef.current
      if (!face || typeof face.prompt !== 'function') return false
      try {
        const res = await face.prompt([{ type: 'text', text: trimmed }], 'queue')
        if (res && res.ok === false) {
          setError(res.error?.message || 'Send failed')
          return false
        }
        return true
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        return false
      }
    },
    [enabled, isArchived, isGroup, sessionId],
  )

  const cancelRun = useCallback(async () => {
    setError(null)
    if (isGroup) {
      await groupClientRef.current?.stopRelay?.(sessionId, true)
      return
    }
    await sessionFaceRef.current?.cancel?.()
  }, [isGroup, sessionId])

  const loadOlder = useCallback(async () => {
    if (isGroup || loadingOlder) return
    setLoadingOlder(true)
    try {
      await sessionFaceRef.current?.loadOlder?.()
    } finally {
      setLoadingOlder(false)
    }
  }, [isGroup, loadingOlder])

  return {
    snapshot: {
      sessionId,
      loading,
      loadingOlder,
      hasMore,
      running: running || hostRunning,
      messages,
      moons,
      error,
      canSend,
    },
    sendMessage,
    cancelRun,
    loadOlder,
  }
}

export function normalizeAtlasSessionKey(id: string): string {
  return normalizeApsisSessionId(id) || id
}
