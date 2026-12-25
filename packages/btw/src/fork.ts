import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import {
  installModelSelection,
  type Agent,
  type AgentHandle,
  type AgentOptions,
  type AgentSetup,
  type ModelSelection,
} from '@deepseek-ai/dsh-agent'
import type { AgentPresetRegistry } from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type ContentBlock, type ReasoningEffortId, type UserMessage } from '@deepseek-ai/dsh-llm'
import {
  buildForkSeed,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  type Session,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import {
  BTW_CONTEXT_SOURCE_KIND,
  BTW_META_RECORD_TYPE,
  BTW_PROMOTED_SOURCE_KIND,
  BtwError,
  type BtwMemoryMode,
  type BtwMessageItem,
  type BtwMetaRecord,
  type BtwPromotedRecord,
} from './types.js'

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    'plugin:apsis-btw/meta': BtwMetaRecord
    'plugin:apsis-btw/promoted': BtwPromotedRecord
  }
}

const IGNORED_SIDE_BRANCH_USER_KINDS = new Set<string>([
  'compact-checkpoint',
  'apsis:memory-recall',
  'runtime-context',
  'tool-registry',
  'skill-catalog',
  'working-directory',
  'apsis:regenerate-sentinel',
  'apsis:trigger-wake',
  'apsis:trigger-stateless-anchor',
  BTW_CONTEXT_SOURCE_KIND,
  BTW_PROMOTED_SOURCE_KIND,
])

/**
 * Build the one-time zero-KV-cache-break `<apsis-btw-branch>` notice inserted immediately
 * before the first genuine human question in a `/btw` side-question branch (`W-15`).
 */
export function buildBtwContextNoticeMessage(options: {
  readonly parentSessionId: string
  readonly memoryMode: BtwMemoryMode
}): UserMessage {
  const memoryRule =
    options.memoryMode === 'incognito'
      ? '- In this branch, long-term memory is locked to `incognito`, so memory retrieval and `memory_remember` are disabled and must not be called.'
      : '- In this branch, long-term memory is locked to `readonly`, so `memory_remember` is unavailable and must not be called.'
  const text = [
    `<apsis-btw-branch memory_mode="${options.memoryMode}">`,
    'You are answering in a parallel `/btw` side-question branch forked from the main conversation above (which may still be running independently).',
    '- Answer the side question concisely and directly without disturbing the main thread.',
    '- Unless the user explicitly asks you to perform workspace actions in this branch, do not modify files, run mutating commands, or start background tasks.',
    memoryRule,
    '</apsis-btw-branch>',
  ].join('\n')

  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: BTW_CONTEXT_SOURCE_KIND,
      form: 'notice',
      summary: 'Side question branch (/btw)',
      parentSessionId: options.parentSessionId,
      memoryMode: options.memoryMode,
    },
  })
}

/**
 * Build the one-time `<apsis-btw-promoted>` notice inserted immediately before the first
 * genuine human message sent after a `/btw` branch is promoted to an independent session (`W-15`).
 */
export function buildBtwPromotedNoticeMessage(options: {
  readonly parentSessionId: string
  readonly memoryMode: BtwMemoryMode
}): UserMessage {
  const memoryClause =
    options.memoryMode === 'incognito'
      ? 'Long-term memory remains locked to `incognito`, so memory retrieval and `memory_remember` remain disabled and must not be called.'
      : 'Long-term memory remains locked to `readonly`, so `memory_remember` remains unavailable and must not be called.'
  const text = [
    `<apsis-btw-promoted memory_mode="${options.memoryMode}">`,
    `This \`/btw\` branch has been promoted to an independent session. You may now proceed as a normal conversation; any workspace actions remain subject to the active plan mode and approval policy. ${memoryClause}`,
    '</apsis-btw-promoted>',
  ].join('\n')

  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: BTW_PROMOTED_SOURCE_KIND,
      form: 'notice',
      summary: 'Promoted to standalone session',
      parentSessionId: options.parentSessionId,
      memoryMode: options.memoryMode,
    },
  })
}

function isSharedGroupParentSnapshot(parent: ForkParentSnapshot): boolean {
  const origin = (parent.header as { origin?: string } | undefined)?.origin
  if (origin === 'group-chat' || origin === 'group') return true
  return parent.events.some(ev => {
    const rec = pluginRecordOf(ev) as { readonly type?: string } | undefined
    return rec?.type === 'plugin:apsis-group-chat/session'
  })
}

export interface LooseMemoryServiceForBtw {
  getSessionMode?(sessionOrId: Session | string): 'write' | 'readonly' | 'incognito'
  resolveAgentIdForSession?(sessionOrId: Session | string): string
  lockForkSessionMode?(
    sessionOrId: Session | string,
    mode: BtwMemoryMode,
    parentOrOptions?:
      | string
      | {
          readonly parentSessionId?: string
          readonly agentId?: string
          readonly isBtwSession?: boolean
          readonly isSeededFork?: boolean
        },
  ): void
  markBtwSessionPromoted?(sessionOrId: Session | string): void
  registerSessionDisposer?(sessionId: string, dispose: () => Promise<void> | void): () => void
  deleteSessionCascade?(
    sessionId: string,
    options?: { readonly forbidLive?: boolean; readonly activeSessionId?: string },
  ): Promise<unknown>
}

export interface LooseAgentProfileServiceForBtw {
  resolveAgentIdForSession?(sessionOrId: Session | string): string
  hasSessionStarted?(sessionOrId: Session | string): boolean
  bindSessionToAgent?(
    sessionOrId: Session | string,
    agentId: string,
    options?: {
      readonly preservePreset?: boolean
      readonly applyProfileDefaults?: boolean
    },
  ): Promise<unknown>
}

export interface LiveStreamOverlay {
  readonly attemptId: string
  readonly text: string
  readonly reasoning: string
  readonly toolCalls: ReadonlyMap<
    string,
    {
      readonly callId: string
      readonly name: string
      readonly arguments: string
    }
  >
  readonly startedAt: number
}

export interface ForkParentSnapshot {
  readonly parentSessionId: string
  readonly liveAgent?: Agent
  readonly liveSession?: Session
  readonly header?: SessionHeader
  readonly events: readonly SessionEvent[]
  readonly inheritedEventCount?: number
  /**
   * Cold observations only (or read-only data views): number of parent events
   * durably stored before any in-memory interrupted-turn closers. Caps
   * `parentSource.endSeq` so SQLite prefix-sharing never rejects with
   * `SESSION_FORK_PREFIX_NOT_PERSISTED`.
   */
  readonly persistedEventCount?: number
}

export interface CreatedBtwForkResult {
  readonly handle: AgentHandle
  readonly sessionId: string
  readonly parentSessionId: string
  readonly agentId?: string
  readonly memoryMode: BtwMemoryMode
  readonly forkedAtSeq: number
  readonly inheritedEventCount: number
  readonly cwd?: string
  readonly agentPreset?: string
  readonly title: string
  readonly firstQuestion: string
  readonly createdAt: number
}

/**
 * Strip optional `s_` prefix when normalizing session keys for cross-service lookups.
 */
export function normalizeBtwSessionId(raw: string): string {
  return raw.trim().replace(/^s_/, '')
}

/**
 * Derive a clean short title from the initial `/btw` question.
 */
export function buildBtwTitle(question: string): string {
  const collapsed = question.replace(/\s+/g, ' ').trim()
  if (!collapsed) return 'Side question'
  const chars = [...collapsed]
  if (chars.length <= 48) return collapsed
  return `${chars.slice(0, 47).join('').trimEnd()}…`
}

/**
 * Truncate assistant text for compact branch list previews.
 */
export function buildAssistantPreview(text: string | undefined): string | undefined {
  if (!text) return undefined
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return undefined
  const chars = [...collapsed]
  if (chars.length <= 140) return collapsed
  return `${chars.slice(0, 139).join('').trimEnd()}…`
}

/**
 * Resolve the latest completed-turn prefix boundary in a parent session log,
 * including standalone post-turn events before the next turn or append user message.
 * Mirrors `@deepseek-ai/dsh-api-session-controller`'s `latestCompletedPrefixBoundary`.
 */
export function latestCompletedPrefixBoundary(
  events: readonly SessionEvent[],
): SessionSeq | undefined {
  let lastTurnEndIdx = -1
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'turn/end') {
      lastTurnEndIdx = i
      break
    }
  }
  if (lastTurnEndIdx === -1) return undefined

  let boundaryIdx = lastTurnEndIdx
  for (let i = lastTurnEndIdx + 1; i < events.length; i += 1) {
    const next = events[i]!
    if (
      next.type === 'turn/start' ||
      (next.type === 'user/message' && next.surfaceOp === 'append') ||
      next.type === 'agent/inbox/spliced'
    ) {
      break
    }
    boundaryIdx = i
  }

  return events[boundaryIdx]?.seq
}

/**
 * Return the strictest memory mode across candidates (`incognito > readonly > write`),
 * ensuring cold-log observation or fallback reads can never relax an `incognito` parent.
 */
export function strictestMemoryMode(
  ...modes: readonly ('write' | 'readonly' | 'incognito' | undefined)[]
): 'write' | 'readonly' | 'incognito' | undefined {
  const rank = (m: 'write' | 'readonly' | 'incognito' | undefined): number =>
    m === 'incognito' ? 3 : m === 'readonly' ? 2 : m === 'write' ? 1 : 0
  let best: 'write' | 'readonly' | 'incognito' | undefined
  let bestRank = 0
  for (const m of modes) {
    const r = rank(m)
    if (r > bestRank) {
      best = m
      bestRank = r
    }
  }
  return best
}

/**
 * Monotonic downgrade-only memory permission mapping for `/btw` branches
 * (holds identically before and after promotion to a formal session):
 * - `incognito` -> `incognito`
 * - `write` | `readonly` | unset -> `readonly`
 */
export function computeChildBtwMemoryMode(
  parentMode: 'write' | 'readonly' | 'incognito' | undefined,
): BtwMemoryMode {
  return parentMode === 'incognito' ? 'incognito' : 'readonly'
}

/**
 * Resolve the inclusive start `seq` of events locally owned by this session
 * (strictly after the last `session/end-seed { inherited: true }` marker and
 * at or after any explicitly provided `inheritedEventCount`).
 */
export function resolveLocalBranchStartSeq(
  events: readonly SessionEvent[],
  inheritedEventCount?: number,
): number {
  let start =
    typeof inheritedEventCount === 'number' && Number.isFinite(inheritedEventCount)
      ? Math.max(0, Math.floor(inheritedEventCount))
      : 0
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!
    if (
      ev.type === 'session/end-seed' &&
      ev.data &&
      typeof ev.data === 'object' &&
      (ev.data as { readonly inherited?: unknown }).inherited === true
    ) {
      const afterCut = Number(ev.seq) + 1
      if (Number.isFinite(afterCut) && afterCut > start) {
        start = afterCut
      }
      break
    }
  }
  return start
}

/**
 * Resolve the latest effective working directory from `working-directory/change` events
 * across the full event log, falling back to `header.cwd`.
 */
export function extractEffectiveCwdFromEvents(
  events: readonly SessionEvent[],
  fallbackHeaderCwd?: string,
): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!
    if (ev.type === ('working-directory/change' as string) && ev.data && typeof ev.data === 'object') {
      const rawCwd = (ev.data as { readonly cwd?: unknown }).cwd
      if (typeof rawCwd === 'string' && rawCwd.trim().length > 0) {
        return rawCwd.trim()
      }
    }
  }
  return typeof fallbackHeaderCwd === 'string' && fallbackHeaderCwd.trim().length > 0
    ? fallbackHeaderCwd.trim()
    : undefined
}

export function extractModelSelectionFromEvents(
  events: readonly SessionEvent[],
): ModelSelection | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!
    if (ev.type === 'model/selection' && ev.data && typeof ev.data === 'object') {
      const sel = ev.data as Partial<ModelSelection>
      if (typeof sel.provider === 'string' && sel.provider && typeof sel.model === 'string' && sel.model) {
        return {
          provider: sel.provider,
          model: sel.model,
          ...(sel.reasoningEffort !== undefined ? { reasoningEffort: sel.reasoningEffort } : {}),
        }
      }
    }
    if (ev.type === 'request/header' && ev.data && typeof ev.data === 'object') {
      const cfg = (
        ev.data as {
          readonly header?: {
            readonly config?: {
              readonly provider?: unknown
              readonly model?: unknown
              readonly reasoningEffort?: unknown
            }
          }
        }
      ).header?.config
      if (
        cfg &&
        typeof cfg.provider === 'string' &&
        cfg.provider &&
        typeof cfg.model === 'string' &&
        cfg.model
      ) {
        return {
          provider: cfg.provider,
          model: cfg.model,
          ...(typeof cfg.reasoningEffort === 'string' && cfg.reasoningEffort
            ? { reasoningEffort: cfg.reasoningEffort as ReasoningEffortId }
            : {}),
        }
      }
    }
  }
  return undefined
}

export function extractPresetFromEvents(
  events: readonly SessionEvent[],
  headerPreset?: string,
): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!
    if (ev.type === ('agent-preset/selected' as string) && ev.data && typeof ev.data === 'object') {
      const preset = (ev.data as { readonly agentPreset?: unknown }).agentPreset
      if (typeof preset === 'string' && preset.trim().length > 0) {
        return preset.trim()
      }
    }
  }
  if (typeof headerPreset === 'string' && headerPreset.trim().length > 0) {
    return headerPreset.trim()
  }
  return undefined
}

export function extractAgentIdFromEvents(events: readonly SessionEvent[]): string | undefined {
  let memoryFallback: string | undefined
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const rec = pluginRecordOf(events[i]!) as
      | { readonly type?: string; readonly data?: { readonly agentId?: unknown } }
      | undefined
    if (!rec?.type || !rec.data || typeof rec.data.agentId !== 'string' || !rec.data.agentId.trim()) {
      continue
    }
    if (rec.type === 'plugin:apsis-agent-profile/binding') {
      return rec.data.agentId.trim()
    }
    if (rec.type === 'plugin:apsis-memory/agent-binding' && !memoryFallback) {
      memoryFallback = rec.data.agentId.trim()
    }
  }
  return memoryFallback
}

export function extractMemoryModeFromEvents(
  events: readonly SessionEvent[],
): 'write' | 'readonly' | 'incognito' | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const rec = pluginRecordOf(events[i]!) as
      | { readonly type?: string; readonly data?: { readonly mode?: unknown } }
      | undefined
    if (rec?.type !== 'plugin:apsis-memory/session-mode') continue
    const m = rec.data?.mode
    if (m === 'write' || m === 'readonly' || m === 'incognito') {
      return m
    }
  }
  return undefined
}

export function extractBtwRecordsFromEvents(
  events: readonly SessionEvent[],
  inheritedEventCount?: number,
): {
  readonly meta?: BtwMetaRecord
  readonly promoted: boolean
  readonly promotedAt?: number
} {
  const localStartSeq = resolveLocalBranchStartSeq(events, inheritedEventCount)
  let meta: BtwMetaRecord | undefined
  let promoted = false
  let promotedAt: number | undefined

  for (const ev of events) {
    if (Number(ev.seq) < localStartSeq) continue
    const rec = pluginRecordOf(ev) as { readonly type?: string; readonly data?: unknown } | undefined
    if (!rec?.type || !rec.data || typeof rec.data !== 'object') continue
    if (rec.type === BTW_META_RECORD_TYPE) {
      const d = rec.data as Partial<BtwMetaRecord>
      if (typeof d.parentSessionId === 'string' && d.parentSessionId.trim()) {
        meta = {
          parentSessionId: d.parentSessionId,
          promoted: Boolean(d.promoted),
          forkedAtSeq: typeof d.forkedAtSeq === 'number' && Number.isFinite(d.forkedAtSeq) ? d.forkedAtSeq : 0,
          inheritedEventCount:
            typeof d.inheritedEventCount === 'number' && Number.isFinite(d.inheritedEventCount)
              ? d.inheritedEventCount
              : 0,
          memoryMode: d.memoryMode === 'incognito' ? 'incognito' : 'readonly',
          ...(typeof d.agentId === 'string' && d.agentId.trim() ? { agentId: d.agentId.trim() } : {}),
          firstQuestion: typeof d.firstQuestion === 'string' ? d.firstQuestion : '',
          title:
            typeof d.title === 'string' && d.title.trim()
              ? d.title.trim()
              : buildBtwTitle(typeof d.firstQuestion === 'string' ? d.firstQuestion : ''),
          createdAt: typeof d.createdAt === 'number' && Number.isFinite(d.createdAt) ? d.createdAt : ev.time,
        }
        if (d.promoted === true) {
          promoted = true
        }
      }
    } else if (rec.type === 'plugin:apsis-btw/promoted') {
      promoted = true
      const pAt = (rec.data as { readonly promotedAt?: unknown }).promotedAt
      if (typeof pAt === 'number' && Number.isFinite(pAt)) {
        promotedAt = pAt
      } else {
        promotedAt = ev.time
      }
    }
  }

  return {
    ...(meta ? { meta } : {}),
    promoted,
    ...(promotedAt !== undefined ? { promotedAt } : {}),
  }
}

/**
 * Safely append a DSH `ignorable: true` plugin record to a live session (deferring once
 * via microtask if called inside a synchronous `session/created` or `session/event` frame).
 */
export function safeAppendPluginRecord<K extends keyof import('@deepseek-ai/dsh-session').PluginRecordMap>(
  session: Session | undefined,
  type: K,
  data: import('@deepseek-ai/dsh-session').PluginRecordMap[K],
): boolean {
  if (!session) return false
  try {
    appendPluginRecord(session, type, data)
    return true
  } catch (err) {
    const msg = err instanceof Error ? err.message : ''
    if (msg.includes('cannot reenter') || msg.includes('before session/created completes')) {
      queueMicrotask(() => {
        try {
          appendPluginRecord(session, type, data)
        } catch {
          // Session detached or lightweight test stub
        }
      })
      return true
    }
    return false
  }
}

function extractTextAndReasoningFromBlocks(blocks: readonly ContentBlock[] | undefined): {
  readonly text: string
  readonly reasoning?: string
} {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return { text: '' }
  }
  const textParts: string[] = []
  const reasoningParts: string[] = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text)
    } else if (block.type === 'reasoning' && typeof block.text === 'string') {
      reasoningParts.push(block.text)
    } else if (block.type === 'image') {
      textParts.push('[Image]')
    } else if (block.type === 'file') {
      const fileName = (block as { readonly attachment?: { readonly name?: string } }).attachment?.name
      textParts.push(fileName ? `[File: ${fileName}]` : '[File]')
    }
  }
  const text = textParts.join('\n').trim()
  const reasoning = reasoningParts.join('\n').trim()
  return {
    text,
    ...(reasoning ? { reasoning } : {}),
  }
}

function formatToolCallSummary(name: string, rawArgs: string): string {
  const cleanName = name.trim() || 'tool'
  const trimmedArgs = rawArgs.trim()
  if (!trimmedArgs || trimmedArgs === '{}') return cleanName
  const compact = trimmedArgs.replace(/\s+/g, ' ')
  const clipped = compact.length > 120 ? `${compact.slice(0, 119)}…` : compact
  return `${cleanName}(${clipped})`
}

/**
 * Slice ONLY side-branch turns strictly at or after `inheritedEventCount`,
 * overlaying any active in-flight streaming text/reasoning/tool progress.
 */
export function extractBtwMessagesFromEvents(
  events: readonly SessionEvent[],
  inheritedEventCount: number,
  liveStream?: LiveStreamOverlay,
): {
  readonly items: BtwMessageItem[]
  readonly messageCount: number
  readonly lastAssistantPreview?: string
} {
  const cutoff = Math.max(0, Math.floor(inheritedEventCount))
  const items: BtwMessageItem[] = []
  const toolIndexByCallId = new Map<string, number>()

  let maxSeenSeq = cutoff
  let lastAssistantText: string | undefined

  for (const ev of events) {
    const seq = Number(ev.seq)
    if (seq > maxSeenSeq) maxSeenSeq = seq
    if (seq < cutoff) continue
    if (ev.type === 'session/end-seed') continue
    if (pluginRecordOf(ev)) continue
    // Model-only surface replacement events (e.g. compaction-image-offload) are not human transcript items.
    if ('surfaceOp' in ev && ev.surfaceOp !== undefined && ev.surfaceOp !== 'append') {
      continue
    }

    if (ev.type === 'user/message' && ev.data && typeof ev.data === 'object') {
      const msg = ev.data as {
        readonly id?: unknown
        readonly source?: { readonly kind?: string }
        readonly content?: readonly ContentBlock[]
      }
      const kind = msg.source?.kind
      if (kind && IGNORED_SIDE_BRANCH_USER_KINDS.has(kind)) continue
      if (kind !== undefined && kind !== 'user' && kind !== 'retry') continue
      const { text } = extractTextAndReasoningFromBlocks(msg.content)
      if (!text) continue
      items.push({
        id: typeof msg.id === 'string' && msg.id ? msg.id : `btw-u-${String(seq)}`,
        seq,
        role: 'user',
        text,
        timestamp: ev.time,
      })
      continue
    }

    if (ev.type === 'assistant/message' && ev.data && typeof ev.data === 'object') {
      const payload = ev.data as {
        readonly message?: {
          readonly id?: unknown
          readonly content?: readonly ContentBlock[]
        }
      }
      const { text, reasoning } = extractTextAndReasoningFromBlocks(payload.message?.content)
      if (!text && !reasoning) continue
      if (text) lastAssistantText = text
      items.push({
        id:
          typeof payload.message?.id === 'string' && payload.message.id
            ? payload.message.id
            : `btw-a-${String(seq)}`,
        seq,
        role: 'assistant',
        text,
        ...(reasoning ? { reasoning } : {}),
        timestamp: ev.time,
      })
      continue
    }

    if (ev.type === 'tool/call' && ev.data && typeof ev.data === 'object') {
      const d = ev.data as {
        readonly callId?: unknown
        readonly name?: unknown
        readonly arguments?: unknown
      }
      const callId = typeof d.callId === 'string' && d.callId ? d.callId : `call-${String(seq)}`
      const toolName = typeof d.name === 'string' && d.name ? d.name : 'tool'
      const rawArgs = typeof d.arguments === 'string' ? d.arguments : ''
      const item: BtwMessageItem = {
        id: `btw-tool-${callId}`,
        seq,
        role: 'tool',
        text: formatToolCallSummary(toolName, rawArgs),
        toolName,
        toolStatus: 'running',
        timestamp: ev.time,
      }
      toolIndexByCallId.set(callId, items.length)
      items.push(item)
      continue
    }

    if (ev.type === 'tool/result' && ev.data && typeof ev.data === 'object') {
      const d = ev.data as {
        readonly message?: {
          readonly toolCallId?: unknown
          readonly toolName?: unknown
          readonly isError?: unknown
          readonly content?: readonly ContentBlock[]
        }
        readonly error?: { readonly reason?: unknown; readonly message?: unknown }
      }
      const callId =
        typeof d.message?.toolCallId === 'string' && d.message.toolCallId
          ? d.message.toolCallId
          : `res-${String(seq)}`
      const isErr = Boolean(d.message?.isError || d.error)
      const status: 'done' | 'error' = isErr ? 'error' : 'done'
      const existingIdx = toolIndexByCallId.get(callId)
      if (existingIdx !== undefined) {
        const prev = items[existingIdx]!
        items[existingIdx] = {
          ...prev,
          toolStatus: status,
        }
      } else {
        const toolName =
          typeof d.message?.toolName === 'string' && d.message.toolName
            ? d.message.toolName
            : 'tool'
        const { text } = extractTextAndReasoningFromBlocks(d.message?.content)
        items.push({
          id: `btw-tool-${callId}`,
          seq,
          role: 'tool',
          text: text ? `${toolName}: ${text.slice(0, 120)}` : toolName,
          toolName,
          toolStatus: status,
          timestamp: ev.time,
        })
      }
    }
  }

  let nextSyntheticSeq = maxSeenSeq + 1
  if (liveStream) {
    const trimmedText = liveStream.text
    const trimmedReasoning = liveStream.reasoning
    if (trimmedText.length > 0 || trimmedReasoning.length > 0) {
      if (trimmedText.trim()) lastAssistantText = trimmedText
      items.push({
        id: `btw-stream-${liveStream.attemptId}`,
        seq: nextSyntheticSeq,
        role: 'assistant',
        text: trimmedText,
        ...(trimmedReasoning ? { reasoning: trimmedReasoning } : {}),
        timestamp: liveStream.startedAt,
      })
      nextSyntheticSeq += 1
    }
    for (const tc of liveStream.toolCalls.values()) {
      if (toolIndexByCallId.has(tc.callId)) continue
      items.push({
        id: `btw-tool-${tc.callId}`,
        seq: nextSyntheticSeq,
        role: 'tool',
        text: formatToolCallSummary(tc.name, tc.arguments),
        toolName: tc.name || 'tool',
        toolStatus: 'running',
        timestamp: liveStream.startedAt,
      })
      nextSyntheticSeq += 1
    }
  }

  const messageCount = items.filter(it => it.role === 'user' || it.role === 'assistant').length
  const lastAssistantPreview = buildAssistantPreview(lastAssistantText)

  return {
    items,
    messageCount,
    ...(lastAssistantPreview ? { lastAssistantPreview } : {}),
  }
}

function getService<T>(ctx: Context, name: string): T | undefined {
  return (ctx as unknown as { get?(key: string): T | undefined }).get?.(name)
}

/**
 * Resolve the stable root Cordis context when available so promotable `/btw` sessions bind
 * their DSH `AgentLoop` lifecycle to the host root fiber instead of `@apsis-ai/btw`'s ephemeral
 * plugin fiber (preventing hot-unload of `btw` from terminating promoted formal sessions).
 */
export function resolveStableHostContext(ctx: Context): Context {
  const rootCtx = (ctx as unknown as { [Context.root]?: Context })[Context.root]
  if (rootCtx && rootCtx !== ctx && getService<Context['agents']>(rootCtx, 'agents')) {
    return rootCtx
  }
  return ctx
}

function lookupLiveSessionAndAgent(
  ctx: Context,
  rawSessionId: string,
): { readonly hostId: string; readonly session?: Session; readonly agent?: Agent } {
  const agentsSvc = getService<Context['agents']>(ctx, 'agents')
  const sessionsSvc = getService<Context['sessions']>(ctx, 'sessions')
  const trimmed = rawSessionId.trim()
  const normalized = normalizeBtwSessionId(trimmed)
  const candidates = normalized && normalized !== trimmed ? [trimmed, normalized] : [trimmed]

  for (const id of candidates) {
    const agent = agentsSvc?.get(id as SessionId)
    const session = agent?.session ?? sessionsSvc?.get(id as SessionId)
    if (agent || session) {
      return {
        hostId: String(session?.id ?? agent?.id ?? id),
        ...(session ? { session } : {}),
        ...(agent ? { agent } : {}),
      }
    }
  }
  return { hostId: trimmed }
}

/**
 * Read a parent session's immutable event snapshot non-blockingly without writing
 * any events to the parent or interrupting an in-flight parent turn.
 */
export async function snapshotParentForBtw(
  ctx: Context,
  parentSessionId: string,
): Promise<ForkParentSnapshot> {
  const live = lookupLiveSessionAndAgent(ctx, parentSessionId)
  if (live.session) {
    const events =
      typeof live.session.snapshotEvents === 'function' ? live.session.snapshotEvents() : []
    const livePersistedCount = (
      live.session as unknown as {
        readonlyView?(): { readonly persistedEventCount?: SessionLogOffset }
      }
    ).readonlyView?.()?.persistedEventCount
    return {
      parentSessionId: live.hostId,
      ...(live.agent ? { liveAgent: live.agent } : {}),
      liveSession: live.session,
      header: live.session.header,
      events,
      inheritedEventCount: Number(live.session.inheritedEventCount ?? 0),
      ...(livePersistedCount !== undefined
        ? { persistedEventCount: Number(livePersistedCount) }
        : {}),
    }
  }

  const sessionQuerySvc = getService<{
    observeSession?(
      id: SessionId,
    ): Promise<{
      readonly header: SessionHeader
      readonly events: readonly SessionEvent[]
      readonly inheritedEventCount?: number
      readonly persistedEventCount?: SessionLogOffset
      readonly data?: { readonly persistedEventCount?: SessionLogOffset }
      [Symbol.dispose]?: () => void
    }>
  }>(ctx, 'sessionQuery')

  if (sessionQuerySvc?.observeSession) {
    const trimmed = parentSessionId.trim()
    const normalized = normalizeBtwSessionId(trimmed)
    const candidates = normalized && normalized !== trimmed ? [trimmed, normalized] : [trimmed]

    for (const candidate of candidates) {
      try {
        const obs = await sessionQuerySvc.observeSession(candidate as SessionId)
        try {
          const persistedCount = obs.persistedEventCount ?? obs.data?.persistedEventCount
          return {
            parentSessionId: String(obs.header?.id ?? candidate),
            header: obs.header,
            events: [...obs.events],
            ...(typeof obs.inheritedEventCount === 'number'
              ? { inheritedEventCount: obs.inheritedEventCount }
              : {}),
            ...(persistedCount !== undefined
              ? { persistedEventCount: Number(persistedCount) }
              : {}),
          }
        } finally {
          obs[Symbol.dispose]?.()
        }
      } catch {
        // Try next candidate or report not found below
      }
    }
  }

  throw new BtwError(
    404,
    'APSIS_BTW_PARENT_NOT_FOUND',
    `Parent session "${parentSessionId}" was not found.`,
  )
}

function resolveModelSelectionForFork(
  ctx: Context,
  parent: ForkParentSnapshot,
): ModelSelection | undefined {
  try {
    const liveChoice = parent.liveAgent?.model?.current?.()
    if (liveChoice?.provider && liveChoice?.model) {
      return {
        provider: liveChoice.provider,
        model: liveChoice.model,
        ...(liveChoice.reasoningEffort !== undefined
          ? { reasoningEffort: liveChoice.reasoningEffort }
          : {}),
      }
    }
  } catch {
    // Fallback below
  }

  try {
    const headerCfg = parent.liveSession?.requestHeader?.()?.config
    if (headerCfg?.provider && headerCfg?.model) {
      return {
        provider: headerCfg.provider,
        model: headerCfg.model,
        ...(headerCfg.reasoningEffort !== undefined
          ? { reasoningEffort: headerCfg.reasoningEffort }
          : {}),
      }
    }
  } catch {
    // Fallback below
  }

  const fromEvents = extractModelSelectionFromEvents(parent.events)
  if (fromEvents) return fromEvents

  try {
    const defaultModelSvc = getService<{
      currentSelection?(): {
        readonly provider?: string
        readonly model?: string
        readonly reasoningEffort?: ReasoningEffortId
      }
    }>(ctx, 'agentDefaultModel')
    const def = defaultModelSvc?.currentSelection?.()
    if (def?.provider && def?.model) {
      return {
        provider: def.provider,
        model: def.model,
        ...(def.reasoningEffort !== undefined ? { reasoningEffort: def.reasoningEffort } : {}),
      }
    }
  } catch {
    // Clean profile may have no default model configured yet
  }

  return undefined
}

async function resolvePresetAndSetup(
  ctx: Context,
  parent: ForkParentSnapshot,
): Promise<{ readonly agentPreset?: string; readonly setup: AgentSetup }> {
  const stableCtx = resolveStableHostContext(ctx)
  const presets =
    getService<AgentPresetRegistry>(stableCtx, 'agentPresets') ??
    getService<AgentPresetRegistry>(ctx, 'agentPresets')
  let presetId =
    (parent.liveAgent && presets?.composedPreset?.(parent.liveAgent.ctx)) ??
    (parent.liveSession && presets?.presetForSession?.(parent.liveSession)) ??
    extractPresetFromEvents(parent.events, parent.header?.agentPreset) ??
    undefined

  if (!presets) {
    return {
      ...(presetId ? { agentPreset: presetId } : {}),
      setup: agentCtx => {
        installModelSelection(agentCtx)
      },
    }
  }

  if (!presetId) {
    try {
      presetId = (await presets.resolve(undefined)).id
    } catch {
      presetId = presets.defaultId
    }
  }

  const capturedParentAgent = parent.liveAgent
  const resolvedPresetId = presetId
  return {
    ...(resolvedPresetId ? { agentPreset: resolvedPresetId } : {}),
    setup: async agentCtx => {
      installModelSelection(agentCtx)
      if (capturedParentAgent && typeof presets.composeFrom === 'function') {
        const joined = presets.composeFrom(agentCtx, capturedParentAgent.ctx)
        if (joined) return
      }
      if (resolvedPresetId && typeof presets.mount === 'function') {
        await presets.mount(agentCtx, resolvedPresetId)
      }
    },
  }
}

/**
 * Create a KV-cache-preserving `/btw` child session forked from the parent's
 * latest completed turn without writing a single event to the parent session.
 */
export async function createBtwForkSession(
  ctx: Context,
  input: {
    readonly parentSessionId: string
    readonly question: string
    readonly childSessionId?: string
  },
): Promise<CreatedBtwForkResult> {
  const stableCtx = resolveStableHostContext(ctx)
  const agentsSvc = getService<Context['agents']>(stableCtx, 'agents')
  if (!agentsSvc || typeof agentsSvc.create !== 'function') {
    throw new BtwError(
      503,
      'APSIS_BTW_AGENTS_UNAVAILABLE',
      'Agent runtime is unavailable to create a /btw branch.',
    )
  }

  const trimmedQuestion = input.question.trim()
  if (!trimmedQuestion) {
    throw new BtwError(400, 'APSIS_BTW_EMPTY_QUESTION', 'Question text cannot be empty.')
  }

  const parent = await snapshotParentForBtw(ctx, input.parentSessionId)
  if (parent.header?.origin === 'subagent') {
    throw new BtwError(
      400,
      'APSIS_BTW_INVALID_PARENT',
      'Cannot start a /btw side question from a subagent session.',
    )
  }
  if (parent.header?.origin === 'side') {
    throw new BtwError(
      400,
      'APSIS_BTW_INVALID_PARENT',
      'Cannot start a /btw side question from a side conversation.',
    )
  }
  if (isSharedGroupParentSnapshot(parent)) {
    throw new BtwError(
      400,
      'APSIS_BTW_INVALID_PARENT',
      'Cannot start a /btw side question from a shared group chat session.',
    )
  }
  const parentBtwRecords = extractBtwRecordsFromEvents(parent.events, parent.inheritedEventCount)
  if (parentBtwRecords.meta && !parentBtwRecords.promoted) {
    throw new BtwError(
      400,
      'APSIS_BTW_INVALID_PARENT',
      'Cannot start a /btw side question from an unpromoted /btw branch. Promote it first.',
    )
  }

  const boundary = latestCompletedPrefixBoundary(parent.events)
  let seed: SessionEvent[] = []
  let inheritedEventCount = SessionLogOffset(0)
  let forkedAtSeq = 0

  if (boundary !== undefined) {
    const boundaryNum = Number(boundary)
    if (parent.events[boundaryNum]?.seq === boundary) {
      seed = buildForkSeed(parent.events, boundary)
      inheritedEventCount = SessionLogOffset(boundaryNum + 1)
      forkedAtSeq = boundaryNum
    }
  }

  const modelSelection = resolveModelSelectionForFork(ctx, parent)
  const composition = await resolvePresetAndSetup(ctx, parent)
  const workingDirSvc = getService<{ get?(session: Session): string }>(ctx, 'workingDirectory')
  const liveEffectiveCwd = (() => {
    if (!parent.liveSession || typeof workingDirSvc?.get !== 'function') return undefined
    try {
      const value = workingDirSvc.get(parent.liveSession)
      return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
    } catch {
      return undefined
    }
  })()
  const effectiveCwd =
    liveEffectiveCwd ?? extractEffectiveCwdFromEvents(parent.events, parent.header?.cwd)
  // Keep original project `header.cwd` on `meta.cwd` so Workspace membership stays aligned on promote,
  // and mirror any newer live/post-boundary `working-directory/change` below.
  const metaCwd = parent.header?.cwd ?? effectiveCwd
  const childId = brandString<SessionId>(input.childSessionId ?? `session-${randomUUID()}`)

  const agentOptions: AgentOptions = {
    ...(modelSelection
      ? {
          provider: modelSelection.provider,
          model: modelSelection.model,
          ...(modelSelection.reasoningEffort !== undefined
            ? { reasoningEffort: modelSelection.reasoningEffort }
            : {}),
        }
      : {}),
  }

  // Resolve parent's partner identity & monotonic memory mode BEFORE creating the child.
  // Observed log records take priority over service defaults so cold parents never lose partner
  // identity or relax `incognito` to `readonly` when lineage entries are absent.
  const profileSvc = getService<LooseAgentProfileServiceForBtw>(ctx, 'apsisAgentProfile')
  const memorySvc = getService<LooseMemoryServiceForBtw>(ctx, 'apsisMemory')

  const logAgentId = extractAgentIdFromEvents(parent.events)
  let parentAgentId: string | undefined = logAgentId
  if (!parentAgentId) {
    try {
      parentAgentId =
        profileSvc?.resolveAgentIdForSession?.(parent.liveSession ?? parent.parentSessionId) ??
        memorySvc?.resolveAgentIdForSession?.(parent.liveSession ?? parent.parentSessionId)
    } catch {
      parentAgentId = undefined
    }
  }

  const logMemoryMode = extractMemoryModeFromEvents(parent.events)
  let svcMemoryMode: 'write' | 'readonly' | 'incognito' | undefined
  try {
    svcMemoryMode = memorySvc?.getSessionMode?.(parent.liveSession ?? parent.parentSessionId)
  } catch {
    svcMemoryMode = undefined
  }
  const parentMemoryMode = strictestMemoryMode(logMemoryMode, svcMemoryMode)
  const childMemoryMode = computeChildBtwMemoryMode(parentMemoryMode)

  const parentSourceEndSeq =
    seed.length > 0
      ? SessionLogOffset(
          Math.min(
            Number(inheritedEventCount),
            parent.persistedEventCount ?? Number(inheritedEventCount),
          ),
        )
      : undefined

  const createCall = () =>
    agentsSvc.create({
      sessionId: childId,
      ...(seed.length > 0
        ? {
            seed,
            inheritedEventCount,
            parentSource: {
              sessionId: SessionId(parent.parentSessionId),
              endSeq: parentSourceEndSeq!,
            },
          }
        : {}),
      // IMPORTANT: NEVER set `origin: 'subagent'` so the branch stays a first-class session
      // capable of live streaming, multi-turn followups, and zero-migration promotion!
      meta: {
        ...(metaCwd !== undefined ? { cwd: metaCwd } : {}),
        parentSession: SessionId(parent.parentSessionId),
        isSeeded: seed.length > 0,
        ...(composition.agentPreset !== undefined
          ? { agentPreset: composition.agentPreset }
          : {}),
      },
      agentOptions,
      setup: composition.setup,
    })

  const handle =
    typeof agentsSvc.withoutInitiator === 'function'
      ? await agentsSvc.withoutInitiator(createCall)
      : await createCall()

  const childSession = handle.agent.session

  // Clear any parent-queued inbox items inherited inside the fork seed so queued parent prompts
  // are NEVER duplicated/re-executed in the `/btw` child (leaves message prefix & surface intact!).
  const childInbox = handle.agent.inbox
  if (
    childInbox &&
    typeof childInbox.clear === 'function' &&
    ((childInbox.nextStep?.length ?? 0) > 0 || (childInbox.nextTurn?.length ?? 0) > 0)
  ) {
    try {
      childInbox.clear()
    } catch {
      // Ignore if test double provides a read-only inbox
    }
  }

  // Apply parent's effective working directory onto the child if it changed after the fork boundary
  // or differs from the inherited seed's latest `working-directory/change` / `meta.cwd`.
  if (effectiveCwd !== undefined) {
    const seedEffectiveCwd = extractEffectiveCwdFromEvents(seed, metaCwd)
    if (seedEffectiveCwd !== effectiveCwd) {
      try {
        ;(childSession.append as (type: string, data: { cwd: string }) => unknown)(
          'working-directory/change',
          { cwd: effectiveCwd },
        )
      } catch {
        // Ignore if session stub does not accept `working-directory/change`
      }
    }
  }

  // Ensure exact model match if parent changed model after the completed-turn boundary
  if (modelSelection && typeof handle.agent.model?.select === 'function') {
    const currentChildModel = handle.agent.model.current?.()
    if (
      !currentChildModel ||
      currentChildModel.provider !== modelSelection.provider ||
      currentChildModel.model !== modelSelection.model ||
      currentChildModel.reasoningEffort !== modelSelection.reasoningEffort
    ) {
      try {
        handle.agent.model.select(modelSelection)
      } catch {
        // Ignore if test stub does not implement model selection persistence
      }
    }
  }

  // Bind child to parent's partner profile (preserving parent's exact preset & model)
  if (parentAgentId) {
    let boundViaService = false
    if (profileSvc?.bindSessionToAgent) {
      const started = profileSvc.hasSessionStarted?.(childSession) ?? seed.length > 0
      if (!started) {
        try {
          await profileSvc.bindSessionToAgent(childSession, parentAgentId, {
            preservePreset: true,
            applyProfileDefaults: false,
          })
          boundViaService = true
        } catch {
          boundViaService = false
        }
      }
    }
    if (!boundViaService && extractAgentIdFromEvents(seed) !== parentAgentId) {
      safeAppendPluginRecord(
        childSession,
        'plugin:apsis-agent-profile/binding' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
        {
          agentId: parentAgentId,
          boundAt: new Date().toISOString(),
        } as never,
      )
    }
  }

  // Enforce strictly monotonic downgrade-only memory lock (`incognito -> incognito`, `write|readonly -> readonly`)
  if (memorySvc?.lockForkSessionMode) {
    try {
      memorySvc.lockForkSessionMode(childSession, childMemoryMode, {
        parentSessionId: parent.parentSessionId,
        ...(parentAgentId ? { agentId: parentAgentId } : {}),
        isBtwSession: true,
        isSeededFork: seed.length > 0,
      })
    } catch {
      // Fallback record append below guarantees durable protection even if memory throws
    }
  }

  const currentEventsAfterLock =
    typeof childSession.snapshotEvents === 'function' ? childSession.snapshotEvents() : []
  if (extractMemoryModeFromEvents(currentEventsAfterLock) !== childMemoryMode) {
    safeAppendPluginRecord(
      childSession,
      'plugin:apsis-memory/session-mode' as keyof import('@deepseek-ai/dsh-session').PluginRecordMap,
      {
        mode: childMemoryMode,
        reason: childMemoryMode === 'incognito' ? 'user' : 'fork_readonly',
      } as never,
    )
  }

  const createdAt = Date.now()
  const title = buildBtwTitle(trimmedQuestion)
  const metaRecord: BtwMetaRecord = {
    parentSessionId: parent.parentSessionId,
    promoted: false,
    forkedAtSeq,
    inheritedEventCount: Number(inheritedEventCount),
    memoryMode: childMemoryMode,
    ...(parentAgentId ? { agentId: parentAgentId } : {}),
    firstQuestion: trimmedQuestion,
    title,
    createdAt,
  }
  safeAppendPluginRecord(childSession, BTW_META_RECORD_TYPE, metaRecord)

  return {
    handle,
    sessionId: String(childSession.id),
    parentSessionId: parent.parentSessionId,
    ...(parentAgentId ? { agentId: parentAgentId } : {}),
    memoryMode: childMemoryMode,
    forkedAtSeq,
    inheritedEventCount: Number(inheritedEventCount),
    ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
    ...(composition.agentPreset !== undefined ? { agentPreset: composition.agentPreset } : {}),
    title,
    firstQuestion: trimmedQuestion,
    createdAt,
  }
}
