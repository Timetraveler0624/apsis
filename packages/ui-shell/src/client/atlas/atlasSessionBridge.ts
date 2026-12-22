import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  captureBtwHostFocusToken,
  captureBtwSelectionToken,
  commitBtwSelectionIfCurrent,
  lookupBySessionId,
  normalizeApsisSessionId,
  readApsisClients,
  type ApsisGroupAttachmentInputLike,
  type ApsisGroupChatClientLike,
  type ApsisGroupRoomStreamEventLike,
  type ApsisGroupTimelineMessageLike,
  type ApsisServiceLookupLike,
} from '../chat/apsis-stores.js'
import { prepareLoungeAttachments } from '../lounge/adapters.js'
import type { HostObservable } from '../shell/layout-store.js'
import { extractSessionMoonsFromEvents } from './atlasDataAdapter.js'
import type {
  AtlasContextUsageInfo,
  AtlasLiveMessageItem,
  AtlasLiveToolCallSummary,
  AtlasModelOption,
  AtlasModelSelectionInfo,
  AtlasMoonItem,
  AtlasPendingAttachment,
  AtlasSessionLiveSnapshot,
} from './atlasTypes.js'

// ---------------------------------------------------------------------------
// Defensive DSH Session Controller & Remote interfaces (zero hard coupling)
// ---------------------------------------------------------------------------

type HostPromptContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'file'; readonly receiptId: string }
  | { readonly type: 'image'; readonly mediaType: string; readonly data: string }

interface HostProjectionFaceLike {
  faceOf?(key: string): HostObservable<unknown> | undefined
}

interface HostSessionFaceLike extends HostObservable<{ readonly running?: boolean; readonly loadingOlder?: boolean }> {
  readonly sessionId?: string
  readonly projections?: HostProjectionFaceLike
  prompt?(
    content: readonly HostPromptContentBlock[],
    mode: 'queue' | 'steer',
  ): Promise<{ readonly ok?: boolean; readonly error?: { readonly message?: string } }>
  cancel?(): Promise<unknown>
  loadOlder?(): Promise<void>
}

interface HostModelDirectoryLike {
  readonly store: HostObservable<{
    readonly current?: {
      readonly provider: string
      readonly model: string
      readonly reasoningEffort?: string
    } | null
    readonly groups?: readonly {
      readonly id: string
      readonly name?: string
      readonly models?: readonly {
        readonly id: string
        readonly name?: string
      }[]
    }[]
    readonly status?: 'idle' | 'loading' | 'ready' | 'selecting' | 'error'
  }>
  load?(): Promise<unknown>
  select?(selection: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  }): Promise<{ readonly ok?: boolean; readonly error?: { readonly message?: string } }>
}

interface HostModelDirectoriesServiceLike {
  directoryFor?(sessionId: string): HostModelDirectoryLike | undefined
}

interface HostFileUploadServiceLike {
  upload?(
    sessionId: string,
    file: File,
    name?: string,
    signal?: AbortSignal,
    onProgress?: (p: { readonly loaded: number; readonly total?: number }) => void,
  ): Promise<{
    readonly ok?: boolean
    readonly value?: { readonly receiptId: string }
    readonly error?: { readonly message?: string }
  }>
  uploadImage?(
    sessionId: string,
    file: File,
    mediaType: string,
    name?: string,
    signal?: AbortSignal,
    onProgress?: (p: { readonly loaded: number; readonly total?: number }) => void,
  ): Promise<{
    readonly ok?: boolean
    readonly value?: { readonly receiptId: string }
    readonly error?: { readonly message?: string }
  }>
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
  'apsis:btw-context',
  'apsis:btw-promoted',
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
  const toolMessageIndexByCallId = new Map<string, number>()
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

  const rebuildToolMessageIndex = (): void => {
    toolMessageIndexByCallId.clear()
    for (let mIdx = 0; mIdx < messages.length; mIdx += 1) {
      const m = messages[mIdx]!
      if (!m.tools) continue
      for (const tool of m.tools) {
        toolMessageIndexByCallId.set(tool.id, mIdx)
      }
    }
  }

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
        for (const tool of snapshot) {
          toolMessageIndexByCallId.set(tool.id, i)
        }
        return
      }
    }
    const nextIdx = messages.length
    messages.push({
      id: `assistant-tools-${String(nextIdx)}`,
      role: 'assistant',
      text: '',
      tools: snapshot,
    })
    for (const tool of snapshot) {
      toolMessageIndexByCallId.set(tool.id, nextIdx)
    }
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
        rebuildToolMessageIndex()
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
      const msgIdx = messages.length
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
      if (attachedTools) {
        for (const tool of attachedTools) {
          toolMessageIndexByCallId.set(tool.id, msgIdx)
        }
      }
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
          const indexedMsgIdx = toolMessageIndexByCallId.get(callId)
          if (indexedMsgIdx !== undefined && indexedMsgIdx < messages.length) {
            const m = messages[indexedMsgIdx]!
            if (m.tools) {
              const tIdx = m.tools.findIndex(t => t.id === callId)
              if (tIdx >= 0) {
                const nextTools = [...m.tools]
                nextTools[tIdx] = updated
                messages[indexedMsgIdx] = { ...m, tools: nextTools }
              }
            }
          } else {
            for (let mIdx = messages.length - 1; mIdx >= 0; mIdx -= 1) {
              const m = messages[mIdx]!
              if (!m.tools) continue
              const tIdx = m.tools.findIndex(t => t.id === callId)
              if (tIdx >= 0) {
                const nextTools = [...m.tools]
                nextTools[tIdx] = updated
                messages[mIdx] = { ...m, tools: nextTools }
                toolMessageIndexByCallId.set(callId, mIdx)
                break
              }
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

// ---------------------------------------------------------------------------
// Shared Cold / Live Revision-Aware Session Event Projection Cache
// ---------------------------------------------------------------------------

interface DurableSignature {
  readonly durableCount: number
  readonly transientCount: number
  readonly firstDurableRef: unknown
  readonly lastDurableRef: unknown
  readonly firstDurableSeq: number | undefined
  readonly lastDurableSeq: number | undefined
  readonly replaceCount: number
}

interface SessionProjectionCacheEntry {
  readonly entriesRef: readonly unknown[]
  readonly entriesLen: number
  readonly lastEntryRef: unknown
  readonly revision: number | undefined
  readonly placeholdersKey: string
  readonly durableSig: DurableSignature
  readonly settledTurnSteps: ReadonlySet<string>
  readonly durableMessages: readonly AtlasLiveMessageItem[]
  readonly messages: readonly AtlasLiveMessageItem[]
  readonly moons: readonly AtlasMoonItem[]
  readonly preview: string
}

const SESSION_PROJECTION_CACHE_LIMIT = 48
const sessionProjectionCache = new Map<string, SessionProjectionCacheEntry>()
const activeLiveSessions = new Set<string>()

/** Clears the shared cold/live session projection cache (primarily for deterministic tests). */
export function clearAtlasSessionProjectionCache(): void {
  sessionProjectionCache.clear()
}

function makePlaceholdersKey(
  placeholders?: { readonly image?: string; readonly attachment?: string },
): string {
  return `${placeholders?.image ?? ''}\u0000${placeholders?.attachment ?? ''}`
}

function readEventSeq(raw: unknown): number | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as { readonly event?: unknown; readonly seq?: unknown }
  const ev = rec.event && typeof rec.event === 'object' ? (rec.event as { readonly seq?: unknown }) : rec
  return typeof ev.seq === 'number' && Number.isFinite(ev.seq) ? ev.seq : undefined
}

function inspectDurableSignature(entries: readonly unknown[]): DurableSignature {
  let durableCount = 0
  let transientCount = 0
  let firstDurableRef: unknown = null
  let lastDurableRef: unknown = null
  let firstDurableSeq: number | undefined
  let lastDurableSeq: number | undefined
  let replaceCount = 0

  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i]
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as { readonly type?: unknown; readonly event?: unknown; readonly surfaceOp?: unknown }
    if (rec.type === 'transient') {
      transientCount += 1
      continue
    }
    const ev =
      rec.event && typeof rec.event === 'object'
        ? (rec.event as { readonly type?: unknown; readonly seq?: unknown; readonly surfaceOp?: unknown })
        : (rec as { readonly type?: unknown; readonly seq?: unknown; readonly surfaceOp?: unknown })
    if (ev.type === 'assistant/live-chunk') {
      transientCount += 1
      continue
    }
    durableCount += 1
    if (firstDurableRef === null) {
      firstDurableRef = raw
      firstDurableSeq = typeof ev.seq === 'number' && Number.isFinite(ev.seq) ? ev.seq : undefined
    }
    lastDurableRef = raw
    const seq = typeof ev.seq === 'number' && Number.isFinite(ev.seq) ? ev.seq : undefined
    if (seq !== undefined) lastDurableSeq = seq
    if (parseReplaceRange(ev.surfaceOp) !== null) {
      replaceCount += 1
    }
  }

  return {
    durableCount,
    transientCount,
    firstDurableRef,
    lastDurableRef,
    firstDurableSeq,
    lastDurableSeq,
    replaceCount,
  }
}

function sameDurableByRef(a: DurableSignature, b: DurableSignature): boolean {
  return (
    a.durableCount === b.durableCount &&
    a.replaceCount === b.replaceCount &&
    a.firstDurableRef === b.firstDurableRef &&
    a.lastDurableRef === b.lastDurableRef &&
    a.firstDurableSeq === b.firstDurableSeq &&
    a.lastDurableSeq === b.lastDurableSeq
  )
}

function sameDurableBySeqSpan(a: DurableSignature, b: DurableSignature): boolean {
  return (
    a.durableCount > 0 &&
    a.durableCount === b.durableCount &&
    a.replaceCount === b.replaceCount &&
    a.firstDurableSeq !== undefined &&
    a.lastDurableSeq !== undefined &&
    a.firstDurableSeq === b.firstDurableSeq &&
    a.lastDurableSeq === b.lastDurableSeq
  )
}

function areToolsShallowEqual(
  a: readonly AtlasLiveToolCallSummary[] | undefined,
  b: readonly AtlasLiveToolCallSummary[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.id !== b[i]!.id || a[i]!.name !== b[i]!.name || a[i]!.status !== b[i]!.status) {
      return false
    }
  }
  return true
}

function areMessagesShallowEqual(a: AtlasLiveMessageItem, b: AtlasLiveMessageItem): boolean {
  return (
    a.id === b.id &&
    a.role === b.role &&
    a.text === b.text &&
    a.reasoning === b.reasoning &&
    a.streaming === b.streaming &&
    a.interrupted === b.interrupted &&
    a.senderName === b.senderName &&
    a.senderColor === b.senderColor &&
    a.seq === b.seq &&
    a.time === b.time &&
    areToolsShallowEqual(a.tools, b.tools)
  )
}

function stabilizeMessageReferences(
  prevMessages: readonly AtlasLiveMessageItem[] | undefined,
  nextMessages: readonly AtlasLiveMessageItem[],
): readonly AtlasLiveMessageItem[] {
  if (!prevMessages || prevMessages.length === 0) return nextMessages
  const prevById = new Map<string, AtlasLiveMessageItem>()
  for (const m of prevMessages) prevById.set(m.id, m)

  let allSame = prevMessages.length === nextMessages.length
  const stabilized = new Array<AtlasLiveMessageItem>(nextMessages.length)
  for (let i = 0; i < nextMessages.length; i += 1) {
    const nextItem = nextMessages[i]!
    const prevItem = prevById.get(nextItem.id)
    if (prevItem && areMessagesShallowEqual(prevItem, nextItem)) {
      stabilized[i] = prevItem
      if (allSame && prevMessages[i] !== prevItem) allSame = false
    } else {
      stabilized[i] = nextItem
      allSame = false
    }
  }
  return allSame ? prevMessages : stabilized
}

function collectSettledTurnSteps(entries: readonly unknown[]): ReadonlySet<string> {
  const settled = new Set<string>()
  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i]
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as { readonly type?: unknown; readonly event?: unknown }
    if (rec.type === 'transient') continue
    const ev = (rec.event && typeof rec.event === 'object' ? rec.event : raw) as {
      readonly type?: unknown
      readonly data?: unknown
    }
    if (ev.type !== 'assistant/message' || !ev.data || typeof ev.data !== 'object') continue
    const data = ev.data as { readonly turn?: unknown; readonly step?: unknown }
    if (typeof data.turn === 'number' && typeof data.step === 'number') {
      settled.add(`${String(data.turn)}:${String(data.step)}`)
    }
  }
  return settled
}

function extractTransientTailMessages(
  entries: readonly unknown[],
  settledTurnSteps: ReadonlySet<string>,
): readonly AtlasLiveMessageItem[] {
  interface TailAcc {
    readonly attemptId: string
    readonly turn?: number
    readonly step?: number
    readonly seq?: number
    readonly time?: number
    text: string
    reasoning: string
    readonly tools: AtlasLiveToolCallSummary[]
  }
  const liveAttempts = new Map<string, TailAcc>()

  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i]
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as { readonly type?: unknown; readonly event?: unknown }
    const ev = (rec.event && typeof rec.event === 'object' ? rec.event : raw) as {
      readonly type?: unknown
      readonly seq?: unknown
      readonly time?: unknown
      readonly data?: unknown
    }
    if (ev.type !== 'assistant/live-chunk' || !ev.data || typeof ev.data !== 'object') continue
    const data = ev.data as Record<string, unknown>
    const chunk =
      data.chunk && typeof data.chunk === 'object'
        ? (data.chunk as Record<string, unknown>)
        : null
    if (!chunk) continue

    const attemptId =
      typeof data.attemptId === 'string' && data.attemptId.trim()
        ? data.attemptId.trim()
        : `attempt-${String(data.turn ?? 0)}-${String(data.step ?? 0)}`
    const turn = typeof data.turn === 'number' ? data.turn : undefined
    const step = typeof data.step === 'number' ? data.step : undefined
    const seq = typeof ev.seq === 'number' && Number.isFinite(ev.seq) ? ev.seq : undefined
    const time = typeof ev.time === 'number' && Number.isFinite(ev.time) ? ev.time : undefined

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
      const callId =
        typeof chunk.id === 'string' && chunk.id ? chunk.id : `live-${String(chunk.index ?? 0)}`
      const toolName = typeof chunk.name === 'string' && chunk.name ? chunk.name : undefined
      const existingIdx = acc.tools.findIndex(t => t.id === callId)
      if (existingIdx < 0 && toolName) {
        acc.tools.push({ id: callId, name: toolName, status: 'running' })
      } else if (existingIdx >= 0 && toolName) {
        acc.tools[existingIdx] = { ...acc.tools[existingIdx]!, name: toolName }
      }
    }
  }

  const out: AtlasLiveMessageItem[] = []
  for (const acc of liveAttempts.values()) {
    if (
      acc.turn !== undefined &&
      acc.step !== undefined &&
      settledTurnSteps.has(`${String(acc.turn)}:${String(acc.step)}`)
    ) {
      continue
    }
    if (!acc.text && !acc.reasoning && acc.tools.length === 0) continue
    out.push({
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
  return out
}

function extractPreviewFromMessages(messages: readonly AtlasLiveMessageItem[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const t = messages[i]!.text
    if (t && t.trim().length > 0) return t.slice(0, 140)
  }
  return ''
}

function setBoundedProjectionCache(key: string, entry: SessionProjectionCacheEntry): void {
  if (sessionProjectionCache.has(key)) {
    sessionProjectionCache.delete(key)
  } else if (sessionProjectionCache.size >= SESSION_PROJECTION_CACHE_LIMIT) {
    const oldest = sessionProjectionCache.keys().next().value
    if (oldest !== undefined) sessionProjectionCache.delete(oldest)
  }
  sessionProjectionCache.set(key, entry)
}

export interface ProjectedSessionEventWindow {
  readonly messages: readonly AtlasLiveMessageItem[]
  readonly moons: readonly AtlasMoonItem[]
  readonly preview: string
  readonly durableChanged: boolean
  readonly cacheHit: boolean
}

/**
 * Revision-aware, cold/live-shared projection of a DSH `SessionEventWindow`:
 * - Identical `entries` ref or identical `(revision, length)` returns in O(1) with 0 scans.
 * - Pure streaming (`assistant/live-chunk`) updates reuse cached `moons` and settled message refs
 *   without re-scanning 38+ historical artifacts.
 * - Cold (`remote.session.page`) and live (`retain`) snapshots covering the same durable seq span
 *   share `moons` so opening a floating window never re-scans immediately after hover/click hydration.
 */
export function projectAtlasSessionEventWindow(input: {
  readonly sessionId: string
  readonly eventSourceSnapshot: HostSessionEventWindowLike | undefined
  readonly placeholders?: { readonly image?: string; readonly attachment?: string }
  readonly prevMessages?: readonly AtlasLiveMessageItem[]
}): ProjectedSessionEventWindow {
  const { sessionId, eventSourceSnapshot, placeholders, prevMessages } = input
  const entries = Array.isArray(eventSourceSnapshot?.entries) ? eventSourceSnapshot.entries : []
  const revision =
    typeof eventSourceSnapshot?.revision === 'number' && Number.isFinite(eventSourceSnapshot.revision)
      ? eventSourceSnapshot.revision
      : undefined
  const normKey = normalizeApsisSessionId(sessionId) || sessionId
  const placeholdersKey = makePlaceholdersKey(placeholders)
  const cached = sessionProjectionCache.get(normKey)

  const lastEntryRef = entries.length > 0 ? entries[entries.length - 1] : null

  // Fast path 1: exact array reference (with length + tail guard against in-place mutation) or exact (revision, length) hit
  if (
    cached &&
    cached.placeholdersKey === placeholdersKey &&
    ((cached.entriesRef === entries &&
      cached.entriesLen === entries.length &&
      cached.lastEntryRef === lastEntryRef) ||
      (revision !== undefined &&
        cached.revision === revision &&
        cached.entriesLen === entries.length &&
        readEventSeq(lastEntryRef) === readEventSeq(cached.lastEntryRef)))
  ) {
    return {
      messages: cached.messages,
      moons: cached.moons,
      preview: cached.preview,
      durableChanged: false,
      cacheHit: true,
    }
  }

  const durableSig = inspectDurableSignature(entries)

  // Fast path 2: durable history is untouched (only trailing transient live-chunk deltas changed)
  if (
    cached &&
    cached.placeholdersKey === placeholdersKey &&
    sameDurableByRef(cached.durableSig, durableSig)
  ) {
    const tail =
      durableSig.transientCount > 0
        ? extractTransientTailMessages(entries, cached.settledTurnSteps)
        : []
    const combined =
      tail.length === 0 ? cached.durableMessages : [...cached.durableMessages, ...tail]
    const messages = stabilizeMessageReferences(prevMessages ?? cached.messages, combined)
    const nextEntry: SessionProjectionCacheEntry = {
      ...cached,
      entriesRef: entries,
      entriesLen: entries.length,
      lastEntryRef,
      revision,
      durableSig,
      messages,
    }
    setBoundedProjectionCache(normKey, nextEntry)
    return {
      messages,
      moons: cached.moons,
      preview: cached.preview,
      durableChanged: false,
      cacheHit: true,
    }
  }

  // Slow path: durable history changed (or first projection for this session).
  // Reuse cached moons when cold RPC and live binding cover the identical durable seq span.
  const reuseMoons =
    cached !== undefined &&
    (sameDurableByRef(cached.durableSig, durableSig) ||
      sameDurableBySeqSpan(cached.durableSig, durableSig))

  const moons = reuseMoons
    ? cached.moons
    : extractSessionMoonsFromEvents({ sessionId, eventSourceSnapshot: { entries } })

  const rawMessages = extractLiveMessagesFromEventEntries(entries, placeholders)
  const settledTurnSteps = collectSettledTurnSteps(entries)
  const durableOnly = rawMessages.filter(m => !m.streaming)
  const durableMessages = stabilizeMessageReferences(
    cached?.durableMessages ?? prevMessages,
    durableOnly,
  )
  const liveTail = rawMessages.filter(m => m.streaming)
  const combined = liveTail.length === 0 ? durableMessages : [...durableMessages, ...liveTail]
  const messages = stabilizeMessageReferences(prevMessages ?? cached?.messages, combined)
  const preview = extractPreviewFromMessages(durableMessages) || extractPreviewFromMessages(messages)

  setBoundedProjectionCache(normKey, {
    entriesRef: entries,
    entriesLen: entries.length,
    lastEntryRef,
    revision,
    placeholdersKey,
    durableSig,
    settledTurnSteps,
    durableMessages,
    messages,
    moons,
    preview,
  })

  return {
    messages,
    moons,
    preview,
    durableChanged: true,
    cacheHit: reuseMoons,
  }
}

/**
 * Lazily hydrates a session's real Artifact Moons and short preview snippet:
 * 1. If already retained in `ctx.sessions`, reads `binding.eventSource` synchronously (0 RPC)
 *    through the shared revision-aware projection cache.
 * 2. Otherwise performs a cold `remote.session.page` fetch (never activating archived sessions)
 *    and seeds the shared cache so immediately opening the floating window avoids a second scan.
 */
export async function hydrateAtlasSessionMoonsCold(
  ctx: ApsisServiceLookupLike | undefined,
  sessionId: string,
): Promise<{ readonly moons: readonly AtlasMoonItem[]; readonly preview: string } | null> {
  const norm = normalizeApsisSessionId(sessionId) || sessionId
  const sessionsSvc = resolveHostService<HostSessionsControllerLike>(ctx, 'sessions')
  const existingBinding = sessionsSvc?.binding?.(sessionId)
  if (existingBinding?.eventSource) {
    const snap = existingBinding.eventSource.getSnapshot()
    const projected = projectAtlasSessionEventWindow({
      sessionId,
      eventSourceSnapshot: snap,
    })
    return { moons: projected.moons, preview: projected.preview }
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
    // If a live floating window already retained this session while the cold RPC was in flight,
    // prefer the live cache so stale cold pages never overwrite live state.
    if (activeLiveSessions.has(norm)) {
      const liveCached = sessionProjectionCache.get(norm)
      if (liveCached) {
        return { moons: liveCached.moons, preview: liveCached.preview }
      }
    }
    const payload = raw && typeof raw === 'object' && 'value' in raw && raw.value ? raw.value : raw
    const records = Array.isArray(payload?.records) ? payload.records : []
    const projected = projectAtlasSessionEventWindow({
      sessionId,
      eventSourceSnapshot: { entries: records },
    })
    return { moons: projected.moons, preview: projected.preview }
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
  readonly sendMessage: (
    text: string,
    options?: {
      readonly mode?: 'queue' | 'steer'
      readonly attachments?: readonly AtlasPendingAttachment[]
    },
  ) => Promise<boolean>
  readonly uploadAttachmentFile: (
    file: File,
    options?: { readonly signal?: AbortSignal; readonly existingCount?: number },
  ) => Promise<AtlasPendingAttachment>
  readonly selectModel: (provider: string, model: string) => Promise<boolean>
  readonly cancelRun: () => Promise<void>
  readonly loadOlder: () => Promise<void>
}

const EMPTY_MODEL_INFO: AtlasModelSelectionInfo = Object.freeze({
  current: null,
  options: [],
  status: 'idle',
  canSwitch: false,
})

function extractContextUsageFromProjections(
  pressureRaw: unknown,
  breakdownRaw: unknown,
): AtlasContextUsageInfo | null {
  if (!pressureRaw || typeof pressureRaw !== 'object') return null
  const p = pressureRaw as {
    readonly projectedTokens?: unknown
    readonly pressureTokens?: unknown
    readonly contextWindow?: unknown
  }
  const used =
    typeof p.projectedTokens === 'number' && Number.isFinite(p.projectedTokens)
      ? p.projectedTokens
      : typeof p.pressureTokens === 'number' && Number.isFinite(p.pressureTokens)
        ? p.pressureTokens
        : undefined
  const win =
    typeof p.contextWindow === 'number' && Number.isFinite(p.contextWindow) && p.contextWindow > 0
      ? p.contextWindow
      : undefined
  if (used === undefined || win === undefined) return null
  const bd =
    breakdownRaw && typeof breakdownRaw === 'object'
      ? (breakdownRaw as {
          readonly systemTokens?: unknown
          readonly toolsTokens?: unknown
          readonly messageTokens?: unknown
        })
      : null
  return {
    percent: Math.min(100, Math.max(0, Math.round((used / win) * 100))),
    usedTokens: Math.max(0, Math.round(used)),
    contextWindow: Math.round(win),
    ...(typeof bd?.systemTokens === 'number' ? { systemTokens: Math.round(bd.systemTokens) } : {}),
    ...(typeof bd?.toolsTokens === 'number' ? { toolsTokens: Math.round(bd.toolsTokens) } : {}),
    ...(typeof bd?.messageTokens === 'number' ? { messageTokens: Math.round(bd.messageTokens) } : {}),
  }
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (typeof FileReader === 'undefined') {
      reject(new Error('FileReader unavailable'))
      return
    }
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'))
    reader.readAsDataURL(file)
  })
}

function resolveMemoryModeForSession(
  ctx: ApsisServiceLookupLike | undefined,
  sessionId: string,
  isGroup: boolean,
): 'write' | 'readonly' | 'incognito' | null {
  const clients = readApsisClients(ctx)
  const memSnap = clients.memory?.store?.getSnapshot?.()
  const norm = normalizeApsisSessionId(sessionId)

  if (isGroup) {
    const groupSnap = clients.groupChat?.store?.getSnapshot?.()
    const room = groupSnap?.groups?.find(
      g =>
        g.sessionId === sessionId ||
        (norm !== '' && normalizeApsisSessionId(g.sessionId) === norm),
    )
    if (room?.memoryMode === 'incognito' || room?.memoryMode === 'readonly') {
      return room.memoryMode
    }
    const memMode = lookupBySessionId(memSnap?.sessionModes, sessionId)
    if (memMode === 'incognito' || memMode === 'readonly') {
      return memMode
    }
    // Lounge group rooms default to readonly, never single-chat write mode
    return groupSnap || memSnap ? 'readonly' : null
  }

  if (!memSnap) return null
  const raw =
    lookupBySessionId(memSnap.sessionModes, sessionId) ?? memSnap.defaultSessionMemoryMode
  if (raw === 'write' || raw === 'readonly' || raw === 'incognito') return raw
  return null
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
  const [modelInfo, setModelInfo] = useState<AtlasModelSelectionInfo>(EMPTY_MODEL_INFO)
  const [contextUsage, setContextUsage] = useState<AtlasContextUsageInfo | null>(null)
  const [memoryMode, setMemoryMode] = useState<'write' | 'readonly' | 'incognito' | null>(() =>
    resolveMemoryModeForSession(ctx, sessionId, isGroup),
  )

  const sessionFaceRef = useRef<HostSessionFaceLike | null>(null)
  const groupClientRef = useRef<ApsisGroupChatClientLike | null>(null)
  const modelDirRef = useRef<HostModelDirectoryLike | null>(null)
  const onMoonsRef = useRef(onMoonsHydrated)
  onMoonsRef.current = onMoonsHydrated
  const placeholdersRef = useRef(placeholders)
  placeholdersRef.current = placeholders

  useEffect(() => {
    setRunning(prev => {
      if (!enabled || isArchived) return Boolean(hostRunning)
      return hostRunning ? true : prev
    })
  }, [hostRunning, enabled, isArchived])

  useEffect(() => {
    let disposed = false
    setMessages([])
    setMoons([])
    setError(null)
    setHasMore(false)
    setCanSend(false)
    setRunning(Boolean(hostRunning))
    setLoading(true)
    setModelInfo(EMPTY_MODEL_INFO)
    setContextUsage(null)
    setMemoryMode(resolveMemoryModeForSession(ctx, sessionId, isGroup))
    sessionFaceRef.current = null
    groupClientRef.current = null
    modelDirRef.current = null

    if (!enabled || isArchived) {
      setLoading(false)
      setCanSend(false)
      return () => {
        disposed = true
      }
    }

    // Branch A: Lounge multi-partner room via `apsisGroupChatClient`
    if (isGroup) {
      const clients = readApsisClients(ctx)
      const groupClient = clients.groupChat
      groupClientRef.current = groupClient ?? null
      setCanSend(Boolean(groupClient && typeof groupClient.sendMessage === 'function'))
      if (!groupClient) {
        setLoading(false)
        return () => {
          disposed = true
        }
      }

      const syncGroupMemoryMode = (): void => {
        if (!disposed) {
          setMemoryMode(resolveMemoryModeForSession(ctx, sessionId, true))
        }
      }
      const unsubGroupStore =
        typeof groupClient.store?.subscribe === 'function'
          ? groupClient.store.subscribe(syncGroupMemoryMode)
          : undefined
      const unsubGroupMemStore =
        typeof clients.memory?.store?.subscribe === 'function'
          ? clients.memory.store.subscribe(syncGroupMemoryMode)
          : undefined

      const liveDrafts = new Map<string, { speakerName: string; speakerColor?: string; text: string; reasoning: string }>()
      let settledMessages: AtlasLiveMessageItem[] = []
      let fetchSeq = 0
      let hasLoadedInitial = false
      let draftFlushRaf: number | null = null

      const cancelDraftFlush = (): void => {
        if (draftFlushRaf !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(draftFlushRaf)
        }
        draftFlushRaf = null
      }

      const publishMerged = (): void => {
        cancelDraftFlush()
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
        setMessages(prev =>
          stabilizeMessageReferences(prev, [...settledMessages, ...draftItems]),
        )
      }

      const scheduleDraftPublish = (): void => {
        if (disposed) return
        if (typeof requestAnimationFrame === 'function') {
          if (draftFlushRaf === null) {
            draftFlushRaf = requestAnimationFrame(() => {
              draftFlushRaf = null
              publishMerged()
            })
          }
        } else {
          publishMerged()
        }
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
            scheduleDraftPublish()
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
        cancelDraftFlush()
        unsubStream?.()
        unsubGroupStore?.()
        unsubGroupMemStore?.()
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

    const normSessionId = normalizeApsisSessionId(sessionId) || sessionId
    activeLiveSessions.add(normSessionId)

    let ref: HostSessionReferenceLike | null = null
    let unsubEvents: (() => void) | undefined
    let unsubSession: (() => void) | undefined
    let unsubPressure: (() => void) | undefined
    let unsubBreakdown: (() => void) | undefined
    let unsubModelProj: (() => void) | undefined
    let unsubModelDir: (() => void) | undefined
    let unsubMemory: (() => void) | undefined
    const abortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null

    const cleanup = (): void => {
      disposed = true
      activeLiveSessions.delete(normSessionId)
      abortCtrl?.abort()
      unsubEvents?.()
      unsubEvents = undefined
      unsubSession?.()
      unsubSession = undefined
      unsubPressure?.()
      unsubPressure = undefined
      unsubBreakdown?.()
      unsubBreakdown = undefined
      unsubModelProj?.()
      unsubModelProj = undefined
      unsubModelDir?.()
      unsubModelDir = undefined
      unsubMemory?.()
      unsubMemory = undefined
      sessionFaceRef.current = null
      modelDirRef.current = null
      if (ref) {
        const toRelease = ref
        ref = null
        try {
          toRelease.release()
        } catch {
          // Already released
        }
      }
    }

    const memStore = readApsisClients(ctx).memory?.store
    if (memStore && typeof memStore.subscribe === 'function') {
      unsubMemory = memStore.subscribe(() => {
        if (!disposed) setMemoryMode(resolveMemoryModeForSession(ctx, sessionId, false))
      })
    }

    const modelDirsSvc = resolveHostService<HostModelDirectoriesServiceLike>(ctx, 'modelDirectories')
    const syncModelDir = (dir: HostModelDirectoryLike): void => {
      if (disposed) return
      const snap = dir.store.getSnapshot()
      const options: AtlasModelOption[] = []
      for (const grp of snap.groups ?? []) {
        const providerName = grp.name?.trim() || grp.id
        for (const m of grp.models ?? []) {
          options.push({
            provider: grp.id,
            providerName,
            model: m.id,
            label: m.name?.trim() || m.id,
          })
        }
      }
      const cur = snap.current
      const curMatch = cur
        ? options.find(o => o.provider === cur.provider && o.model === cur.model)
        : undefined
      setModelInfo({
        current: cur
          ? {
              provider: cur.provider,
              model: cur.model,
              label: curMatch?.label ?? cur.model,
              ...(cur.reasoningEffort ? { reasoningEffort: cur.reasoningEffort } : {}),
            }
          : null,
        options,
        status: snap.status ?? 'ready',
        canSwitch: typeof dir.select === 'function' && options.length > 0,
      })
    }

    // Bind `modelDirectories.directoryFor(sessionId)` ONLY AFTER `sessions.retain()` resolves a binding
    // (DSH throws synchronously when `directoryFor()` is called on an unretained cold session).
    const bindModelDirectoryAfterRetain = (): void => {
      if (disposed || modelDirRef.current || !modelDirsSvc || typeof modelDirsSvc.directoryFor !== 'function') {
        return
      }
      try {
        const modelDir = modelDirsSvc.directoryFor(sessionId)
        if (modelDir && modelDir.store) {
          modelDirRef.current = modelDir
          syncModelDir(modelDir)
          unsubModelDir = modelDir.store.subscribe(() => syncModelDir(modelDir))
          if (typeof modelDir.load === 'function') {
            void Promise.resolve(modelDir.load()).catch(() => {
              // Non-fatal: catalog may already be loading or offline
            })
          }
        }
      } catch {
        // Non-fatal: session may lack model directory scope (falls back to read-only projection below)
      }
    }

    try {
      ref = sessionsSvc.retain(sessionId, {
        source: 'atlasWindow',
        ...(abortCtrl ? { signal: abortCtrl.signal } : {}),
      })
    } catch (err) {
      cleanup()
      setError(err instanceof Error ? err.message : String(err))
      setLoading(false)
      setCanSend(false)
      return cleanup
    }

    let didEmitInitialMoons = false
    let latestMessages: readonly AtlasLiveMessageItem[] = []

    const syncFromBinding = (binding: HostSessionBindingLike): void => {
      if (disposed) return
      sessionFaceRef.current = binding.session ?? null
      setCanSend(Boolean(binding.session && typeof binding.session.prompt === 'function'))

      const evSnap = binding.eventSource?.getSnapshot()
      if (evSnap) {
        const projected = projectAtlasSessionEventWindow({
          sessionId,
          eventSourceSnapshot: evSnap,
          placeholders: placeholdersRef.current,
          prevMessages: latestMessages,
        })
        latestMessages = projected.messages
        setMessages(prev => (prev === projected.messages ? prev : projected.messages))
        setMoons(prev => (prev === projected.moons ? prev : projected.moons))
        const nextHasMore = Boolean(evSnap.hasMore)
        setHasMore(prev => (prev === nextHasMore ? prev : nextHasMore))
        if (!didEmitInitialMoons || projected.durableChanged) {
          didEmitInitialMoons = true
          onMoonsRef.current?.(sessionId, projected.moons, projected.preview)
        }
      }

      const sessSnap = binding.session?.getSnapshot?.()
      if (sessSnap) {
        const nextRunning = Boolean(sessSnap.running)
        const nextLoadingOlder = Boolean(sessSnap.loadingOlder)
        setRunning(prev => (prev === nextRunning ? prev : nextRunning))
        setLoadingOlder(prev => (prev === nextLoadingOlder ? prev : nextLoadingOlder))
      }
    }

    const attachBinding = (binding: HostSessionBindingLike): void => {
      if (disposed) return
      bindModelDirectoryAfterRetain()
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

      // Context occupancy (`contextPressure` + `contextBreakdown`) & fallback read-only `modelSelection`
      const projections = binding.session?.projections
      if (projections && typeof projections.faceOf === 'function') {
        const pressureFace = projections.faceOf('contextPressure')
        const breakdownFace = projections.faceOf('contextBreakdown')
        const syncContext = (): void => {
          if (disposed) return
          const nextCtx = extractContextUsageFromProjections(
            pressureFace?.getSnapshot?.(),
            breakdownFace?.getSnapshot?.(),
          )
          setContextUsage(prev => {
            if (prev === nextCtx) return prev
            if (
              prev &&
              nextCtx &&
              prev.percent === nextCtx.percent &&
              prev.usedTokens === nextCtx.usedTokens &&
              prev.contextWindow === nextCtx.contextWindow &&
              prev.systemTokens === nextCtx.systemTokens &&
              prev.toolsTokens === nextCtx.toolsTokens &&
              prev.messageTokens === nextCtx.messageTokens
            ) {
              return prev
            }
            return nextCtx
          })
        }
        syncContext()
        if (pressureFace && typeof pressureFace.subscribe === 'function') {
          unsubPressure = pressureFace.subscribe(syncContext)
        }
        if (breakdownFace && typeof breakdownFace.subscribe === 'function') {
          unsubBreakdown = breakdownFace.subscribe(syncContext)
        }

        if (!modelDirRef.current) {
          const modelProjFace = projections.faceOf('modelSelection')
          const syncModelFallback = (): void => {
            if (disposed || modelDirRef.current) return
            const raw = modelProjFace?.getSnapshot?.() as
              | {
                  readonly next?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
                  readonly lastUsed?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
                }
              | undefined
            const sel = raw?.next ?? raw?.lastUsed
            if (!sel) return
            setModelInfo({
              current: {
                provider: sel.provider,
                model: sel.model,
                label: sel.model,
                ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
              },
              options: [],
              status: 'ready',
              canSwitch: false,
            })
          }
          syncModelFallback()
          if (modelProjFace && typeof modelProjFace.subscribe === 'function') {
            unsubModelProj = modelProjFace.subscribe(syncModelFallback)
          }
        }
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

    return cleanup
  }, [ctx, sessionId, isGroup, isArchived, enabled])

  const uploadAttachmentFile = useCallback(
    async (
      file: File,
      options?: { readonly signal?: AbortSignal; readonly existingCount?: number },
    ): Promise<AtlasPendingAttachment> => {
      const id = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const mimeType = file.type || 'application/octet-stream'
      const isImage = mimeType.toLowerCase().startsWith('image/')
      const signal = options?.signal

      // Lounge rooms reuse exact Lounge attachment validation + Base64 encoding (max 4, size & magic-byte checks)
      if (isGroup) {
        try {
          const prep = await prepareLoungeAttachments([file], options?.existingCount ?? 0)
          const accepted = prep.accepted[0]
          if (accepted) {
            return {
              id,
              kind: accepted.kind,
              name: accepted.name,
              mimeType: accepted.mimeType,
              sizeBytes: accepted.sizeBytes,
              file,
              ...(accepted.previewUrl ? { previewUrl: accepted.previewUrl } : {}),
              dataBase64: accepted.dataBase64,
              status: 'ready',
            }
          }
          const errCode = prep.errors[0]?.code ?? 'read_failed'
          const readableError =
            errCode === 'max_count_exceeded'
              ? 'Too many attachments'
              : errCode === 'image_too_large' || errCode === 'file_too_large'
                ? 'File exceeds size limit'
                : errCode === 'unsupported_image_type'
                  ? 'Unsupported image type'
                  : errCode === 'binary_file_rejected'
                    ? 'Binary file not supported'
                    : errCode === 'empty_file'
                      ? 'File is empty'
                      : 'Failed to read file'
          return {
            id,
            kind: isImage ? 'image' : 'file',
            name: file.name || 'file',
            mimeType,
            sizeBytes: file.size,
            file,
            status: 'error',
            error: readableError,
          }
        } catch (err) {
          return {
            id,
            kind: isImage ? 'image' : 'file',
            name: file.name || 'file',
            mimeType,
            sizeBytes: file.size,
            file,
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          }
        }
      }

      const previewUrl =
        isImage && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(file)
          : undefined
      const revokeIfAborted = (): void => {
        if (
          previewUrl &&
          typeof URL !== 'undefined' &&
          typeof URL.revokeObjectURL === 'function'
        ) {
          URL.revokeObjectURL(previewUrl)
        }
      }

      // Standard DSH session: upload via `ctx.fileUpload` when available, else inline image fallback
      const fileUploadSvc = resolveHostService<HostFileUploadServiceLike>(ctx, 'fileUpload')
      if (fileUploadSvc) {
        try {
          const res =
            isImage && typeof fileUploadSvc.uploadImage === 'function'
              ? await fileUploadSvc.uploadImage(sessionId, file, mimeType, file.name || undefined, signal)
              : typeof fileUploadSvc.upload === 'function'
                ? await fileUploadSvc.upload(sessionId, file, file.name || undefined, signal)
                : null
          if (signal?.aborted) {
            revokeIfAborted()
            return {
              id,
              kind: isImage ? 'image' : 'file',
              name: file.name || 'file',
              mimeType,
              sizeBytes: file.size,
              status: 'error',
              error: 'Cancelled',
            }
          }
          if (res?.ok && res.value?.receiptId) {
            return {
              id,
              kind: isImage ? 'image' : 'file',
              name: file.name || (isImage ? 'image.png' : 'file'),
              mimeType,
              sizeBytes: file.size,
              file,
              ...(previewUrl ? { previewUrl } : {}),
              receiptId: res.value.receiptId,
              status: 'ready',
            }
          }
          if (res && res.ok === false) {
            return {
              id,
              kind: isImage ? 'image' : 'file',
              name: file.name || 'file',
              mimeType,
              sizeBytes: file.size,
              file,
              ...(previewUrl ? { previewUrl } : {}),
              status: 'error',
              error: res.error?.message || 'Upload failed',
            }
          }
        } catch (err) {
          if (signal?.aborted) {
            revokeIfAborted()
          }
          return {
            id,
            kind: isImage ? 'image' : 'file',
            name: file.name || 'file',
            mimeType,
            sizeBytes: file.size,
            file,
            ...(!signal?.aborted && previewUrl ? { previewUrl } : {}),
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          }
        }
      }

      if (isImage) {
        try {
          const dataUrl = await readFileAsDataUrl(file)
          if (signal?.aborted) {
            revokeIfAborted()
            return {
              id,
              kind: 'image',
              name: file.name || 'image.png',
              mimeType,
              sizeBytes: file.size,
              status: 'error',
              error: 'Cancelled',
            }
          }
          return {
            id,
            kind: 'image',
            name: file.name || 'image.png',
            mimeType,
            sizeBytes: file.size,
            file,
            ...(previewUrl ? { previewUrl } : {}),
            dataUrl,
            status: 'ready',
          }
        } catch (err) {
          if (signal?.aborted) revokeIfAborted()
          return {
            id,
            kind: 'image',
            name: file.name || 'image.png',
            mimeType,
            sizeBytes: file.size,
            file,
            ...(!signal?.aborted && previewUrl ? { previewUrl } : {}),
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          }
        }
      }

      revokeIfAborted()
      return {
        id,
        kind: 'file',
        name: file.name || 'file',
        mimeType,
        sizeBytes: file.size,
        file,
        status: 'error',
        error: 'File upload service unavailable',
      }
    },
    [ctx, isGroup, sessionId],
  )

  const selectModel = useCallback(
    async (provider: string, model: string): Promise<boolean> => {
      const dir = modelDirRef.current
      if (!dir || typeof dir.select !== 'function') return false
      setError(null)
      try {
        const res = await dir.select({ provider, model })
        if (res && res.ok === false) {
          setError(res.error?.message || 'Model switch failed')
          return false
        }
        return true
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        return false
      }
    },
    [],
  )

  const sendMessage = useCallback(
    async (
      rawText: string,
      options?: {
        readonly mode?: 'queue' | 'steer'
        readonly attachments?: readonly AtlasPendingAttachment[]
      },
    ): Promise<boolean> => {
      const trimmed = rawText.trim()
      const readyAttachments = (options?.attachments ?? []).filter(a => a.status === 'ready')
      if ((!trimmed && readyAttachments.length === 0) || !enabled || isArchived) return false
      setError(null)

      if (isGroup) {
        const client = groupClientRef.current
        if (!client || typeof client.sendMessage !== 'function') return false
        try {
          const groupAttachments: ApsisGroupAttachmentInputLike[] = readyAttachments
            .filter(a => Boolean(a.dataBase64))
            .map(a => ({
              kind: a.kind,
              name: a.name,
              mimeType: a.mimeType,
              dataBase64: a.dataBase64!,
            }))
          if (!trimmed && groupAttachments.length === 0) return false
          await client.sendMessage({
            sessionId,
            ...(trimmed ? { text: trimmed } : {}),
            ...(groupAttachments.length > 0 ? { attachments: groupAttachments } : {}),
          })
          return true
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
          return false
        }
      }

      // Single-chat slash command interception: NEVER leak `/btw`, `/compact`, or `/model` into parent `face.prompt()`
      if (trimmed.startsWith('/')) {
        const btwMatch = /^\/btw(?:\s+([\s\S]*))?$/iu.exec(trimmed)
        if (btwMatch) {
          const question = (btwMatch[1] ?? '').trim()
          if (!question) {
            setError('Enter a question after /btw')
            return false
          }
          const btwClient = readApsisClients(ctx).btw
          if (!btwClient || typeof btwClient.create !== 'function') {
            setError('Side-question service unavailable')
            return false
          }
          const commitToken = captureBtwSelectionToken(sessionId)
          const focusToken = captureBtwHostFocusToken(sessionId)
          try {
            const created = await btwClient.create(sessionId, question)
            const branchSessionId = created?.branch?.sessionId
            commitBtwSelectionIfCurrent(sessionId, commitToken, {
              open: true,
              ...(branchSessionId ? { activeBranchSessionId: branchSessionId } : {}),
              composingNew: false,
              openHostTab: true,
              expectedFocusToken: focusToken,
            })
            return true
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
            return false
          }
        }

        if (/^\/model(?:\s|$)/iu.test(trimmed)) {
          setError('Use the model picker below to switch models')
          return false
        }

        const remoteCommands = resolveRemoteCommands(ctx)
        if (remoteCommands && typeof remoteCommands.execute === 'function') {
          try {
            const cmdAttachments = readyAttachments
              .filter(a => Boolean(a.receiptId))
              .map(a => ({ type: 'file' as const, receiptId: a.receiptId! }))
            const cmdRes = await remoteCommands.execute(sessionId, trimmed, cmdAttachments)
            if (!cmdRes || cmdRes.ok === false) {
              setError(cmdRes?.error?.message || 'Command failed')
              return false
            }
            if (cmdRes.value === undefined) {
              setError(`Unknown or malformed command: ${trimmed}`)
              return false
            }
            if (cmdRes.value.result?.kind === 'error') {
              setError(cmdRes.value.result.text || 'Command failed')
              return false
            }
            return true
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
            return false
          }
        }

        if (/^\/compact(?:\s|$)/iu.test(trimmed)) {
          setError('Command execution service unavailable')
          return false
        }
      }

      const face = sessionFaceRef.current
      if (!face || typeof face.prompt !== 'function') return false
      try {
        const blocks: HostPromptContentBlock[] = []
        for (const att of readyAttachments) {
          if (att.receiptId) {
            blocks.push({ type: 'file', receiptId: att.receiptId })
          } else if (att.kind === 'image' && att.dataUrl) {
            const commaIdx = att.dataUrl.indexOf(',')
            const base64 = commaIdx >= 0 ? att.dataUrl.slice(commaIdx + 1) : att.dataUrl
            blocks.push({ type: 'image', mediaType: att.mimeType, data: base64 })
          }
        }
        if (trimmed) {
          blocks.push({ type: 'text', text: trimmed })
        }
        if (blocks.length === 0) return false
        const res = await face.prompt(blocks, options?.mode ?? 'queue')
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
    [ctx, enabled, isArchived, isGroup, sessionId],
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

  const effectiveRunning = running || hostRunning
  const snapshot = useMemo<AtlasSessionLiveSnapshot>(
    () => ({
      sessionId,
      loading,
      loadingOlder,
      hasMore,
      running: effectiveRunning,
      messages,
      moons,
      error,
      canSend,
      modelInfo,
      contextUsage,
      memoryMode,
    }),
    [
      sessionId,
      loading,
      loadingOlder,
      hasMore,
      effectiveRunning,
      messages,
      moons,
      error,
      canSend,
      modelInfo,
      contextUsage,
      memoryMode,
    ],
  )

  return useMemo<AtlasLiveSessionHandle>(
    () => ({
      snapshot,
      sendMessage,
      uploadAttachmentFile,
      selectModel,
      cancelRun,
      loadOlder,
    }),
    [snapshot, sendMessage, uploadAttachmentFile, selectModel, cancelRun, loadOlder],
  )
}

interface HostRemoteCommandsLike {
  execute?(
    sessionId: string,
    line: string,
    attachments?: readonly { readonly type: 'file'; readonly receiptId: string }[],
  ): Promise<{
    readonly ok?: boolean
    readonly error?: { readonly message?: string }
    readonly value?: {
      readonly result?: { readonly kind?: string; readonly text?: string }
    }
  }>
}

function resolveRemoteCommands(
  ctx: ApsisServiceLookupLike | undefined,
): HostRemoteCommandsLike | undefined {
  const direct = resolveHostService<HostRemoteCommandsLike>(ctx, 'remote.commands')
  if (direct && typeof direct.execute === 'function') return direct
  const remoteSvc = resolveHostService<{ readonly commands?: HostRemoteCommandsLike }>(ctx, 'remote')
  if (remoteSvc) {
    try {
      const sub = remoteSvc.commands
      if (sub && typeof sub.execute === 'function') return sub
    } catch {
      // Cordis 4 uninjected proxy guard
    }
  }
  return undefined
}

interface HostRemoteWorkspaceFilesLike {
  read?(
    sessionId: string,
    path: string,
    range: { readonly offset?: number; readonly limit?: number },
    signal?: AbortSignal,
  ): Promise<{
    readonly ok?: boolean
    readonly value?: {
      readonly text?: string
      readonly content?: string
      readonly lines?: number | readonly string[]
      readonly eof?: boolean
      readonly truncated?: boolean
      readonly totalLines?: number
    }
  }>
  readBytes?(
    sessionId: string,
    path: string,
    options?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{
    readonly ok?: boolean
    readonly value?: {
      /** Total file byte size (number in DSH `WorkspaceFileBytes`, NOT raw bytes). */
      readonly bytes?: number
      /** Raw binary payload (`Uint8Array` or `ArrayBuffer`). */
      readonly data?: Uint8Array | ArrayBuffer
      readonly mimeType?: string
    }
  }>
}

function resolveRemoteWorkspaceFiles(
  ctx: ApsisServiceLookupLike | undefined,
): HostRemoteWorkspaceFilesLike | undefined {
  const direct = resolveHostService<HostRemoteWorkspaceFilesLike>(ctx, 'remote.workspaceFiles')
  if (direct && (typeof direct.read === 'function' || typeof direct.readBytes === 'function')) {
    return direct
  }
  const remoteSvc = resolveHostService<{ readonly workspaceFiles?: HostRemoteWorkspaceFilesLike }>(
    ctx,
    'remote',
  )
  if (remoteSvc) {
    try {
      const sub = remoteSvc.workspaceFiles
      if (sub && (typeof sub.read === 'function' || typeof sub.readBytes === 'function')) {
        return sub
      }
    } catch {
      // Cordis 4 uninjected proxy guard
    }
  }
  return undefined
}

export interface AtlasWorkspaceTextPreviewResult {
  readonly text: string
  readonly truncated: boolean
}

/**
 * Reads workspace file text for code/document moons via DSH `remote.workspaceFiles.read`
 * (honors `eof === false` truncation and preserves valid empty files cleanly).
 */
export async function readAtlasWorkspaceFileText(
  ctx: ApsisServiceLookupLike | undefined,
  sessionId: string,
  filePath: string,
  signal?: AbortSignal,
): Promise<AtlasWorkspaceTextPreviewResult | null> {
  const wf = resolveRemoteWorkspaceFiles(ctx)
  if (!wf || typeof wf.read !== 'function') return null
  try {
    const res = await wf.read(sessionId, filePath, { offset: 1, limit: 450 }, signal)
    if (!res || res.ok === false || !res.value) return null
    const val = res.value
    let text: string | null = null
    if (typeof val.text === 'string') {
      text = val.text
    } else if (typeof val.content === 'string') {
      text = val.content
    } else if (Array.isArray(val.lines)) {
      text = val.lines.join('\n')
    }
    if (text === null) return null
    return {
      text,
      truncated: val.eof === false || Boolean(val.truncated),
    }
  } catch {
    return null
  }
}

/**
 * Reads raw workspace bytes (`value.data`) for image/video moons lacking a local preview URL.
 */
export async function readAtlasWorkspaceFileBlobUrl(
  ctx: ApsisServiceLookupLike | undefined,
  sessionId: string,
  filePath: string,
  fallbackMime: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const wf = resolveRemoteWorkspaceFiles(ctx)
  if (
    !wf ||
    typeof wf.readBytes !== 'function' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return null
  }
  try {
    const res = await wf.readBytes(sessionId, filePath, {}, signal)
    if (!res || res.ok === false || !res.value) return null
    // DSH `WorkspaceFileBytes`: `value.data` is the `Uint8Array` payload; `value.bytes` is file size (number)!
    const raw = res.value.data
    if (!(raw instanceof Uint8Array) && !(raw instanceof ArrayBuffer)) return null
    const arr = raw instanceof Uint8Array ? new Uint8Array(raw) : new Uint8Array(raw)
    const blob = new Blob([arr], { type: res.value.mimeType || fallbackMime })
    return URL.createObjectURL(blob)
  } catch {
    return null
  }
}

export function normalizeAtlasSessionKey(id: string): string {
  return normalizeApsisSessionId(id) || id
}

export interface UseAtlasEmbeddedSessionObserverOptions {
  readonly ctx?: ApsisServiceLookupLike
  readonly sessionId: string
  readonly sessionRef: { readonly ready?: Promise<unknown> } | null
  readonly enabled: boolean
  readonly hostRunning: boolean
  readonly placeholders?: {
    readonly image: string
    readonly attachment: string
  }
  readonly onMoonsHydrated?: (
    sessionId: string,
    moons: readonly AtlasMoonItem[] | null,
    preview: string,
  ) => void
}

export interface AtlasEmbeddedSessionProjection {
  readonly moons: readonly AtlasMoonItem[]
  readonly running: boolean
}

const EMPTY_ATLAS_MOONS: readonly AtlasMoonItem[] = Object.freeze([])

/**
 * Lightweight observer for embedded Star Atlas single-chat windows (`useEmbeddedSingleChat === true`):
 * attaches directly to the ALREADY-RETAINED session binding (zero duplicate `sessions.retain()` calls)
 * to keep the floating window's moons strip, 3D planet moons/preview, and streaming indicator live.
 */
export function useAtlasEmbeddedSessionObserver({
  ctx,
  sessionId,
  sessionRef,
  enabled,
  hostRunning,
  placeholders,
  onMoonsHydrated,
}: UseAtlasEmbeddedSessionObserverOptions): AtlasEmbeddedSessionProjection {
  const [moons, setMoons] = useState<readonly AtlasMoonItem[]>(EMPTY_ATLAS_MOONS)
  const [running, setRunning] = useState<boolean>(Boolean(hostRunning))

  const onMoonsRef = useRef(onMoonsHydrated)
  onMoonsRef.current = onMoonsHydrated
  const placeholdersRef = useRef(placeholders)
  placeholdersRef.current = placeholders

  useEffect(() => {
    if (!enabled) {
      setRunning(Boolean(hostRunning))
    }
  }, [enabled, hostRunning])

  useEffect(() => {
    let disposed = false
    setMoons(prev => (prev.length === 0 ? prev : EMPTY_ATLAS_MOONS))
    setRunning(prev => {
      const next = Boolean(hostRunning)
      return prev === next ? prev : next
    })

    if (!enabled || !sessionId) {
      return () => {
        disposed = true
      }
    }

    let unsubEvents: (() => void) | null = null
    let unsubSession: (() => void) | null = null
    let didEmitInitialMoons = false
    let latestMessages: readonly AtlasLiveMessageItem[] = []
    let attached = false

    const syncFromBinding = (binding: HostSessionBindingLike): void => {
      if (disposed) return
      const evSnap = binding.eventSource?.getSnapshot?.()
      if (evSnap) {
        const projected = projectAtlasSessionEventWindow({
          sessionId,
          eventSourceSnapshot: evSnap,
          placeholders: placeholdersRef.current,
          prevMessages: latestMessages,
        })
        latestMessages = projected.messages
        setMoons(prev => (prev === projected.moons ? prev : projected.moons))
        if (!didEmitInitialMoons || projected.durableChanged) {
          didEmitInitialMoons = true
          onMoonsRef.current?.(sessionId, projected.moons, projected.preview)
        }
      }
      const sessSnap = binding.session?.getSnapshot?.()
      if (sessSnap) {
        const nextRunning = Boolean(sessSnap.running)
        setRunning(prev => (prev === nextRunning ? prev : nextRunning))
      }
    }

    const attachBinding = (binding: HostSessionBindingLike | undefined): void => {
      if (disposed || attached || !binding) return
      attached = true
      syncFromBinding(binding)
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
            const nextRunning = Boolean(snap.running)
            setRunning(prev => (prev === nextRunning ? prev : nextRunning))
          }
        })
      }
    }

    const resolveExistingBinding = (): HostSessionBindingLike | undefined => {
      if (!ctx || typeof ctx.get !== 'function') return undefined
      try {
        const sessionsSvc = ctx.get('sessions') as
          | {
              binding?(id: string): HostSessionBindingLike | undefined
            }
          | undefined
        if (!sessionsSvc || typeof sessionsSvc.binding !== 'function') return undefined
        const direct = sessionsSvc.binding(sessionId)
        if (direct) return direct
        if (!sessionId.startsWith('s_')) {
          return sessionsSvc.binding(`s_${sessionId}`)
        }
      } catch {
        // Binding not yet attached.
      }
      return undefined
    }

    const existing = resolveExistingBinding()
    if (existing) {
      attachBinding(existing)
    } else if (sessionRef?.ready && typeof sessionRef.ready.then === 'function') {
      void sessionRef.ready.then(
        resolved => {
          if (disposed) return
          const binding =
            resolved && typeof resolved === 'object'
              ? (resolved as HostSessionBindingLike)
              : resolveExistingBinding()
          attachBinding(binding)
        },
        () => {
          // Non-fatal: embedded conversation UI handles retain errors directly.
        },
      )
    }

    return () => {
      disposed = true
      unsubEvents?.()
      unsubSession?.()
      unsubEvents = null
      unsubSession = null
    }
  }, [ctx, sessionId, sessionRef, enabled])

  // Sync running with host summary when session binding is not yet attached.
  useEffect(() => {
    if (!enabled) return
    if (!sessionRef) {
      setRunning(Boolean(hostRunning))
    }
  }, [enabled, sessionRef, hostRunning])

  return { moons, running }
}
