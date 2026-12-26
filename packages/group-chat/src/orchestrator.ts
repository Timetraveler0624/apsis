import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  AssistantStreamAccumulator,
  BlockAssembler,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmError,
  createAssistantMessage,
  createUserMessage,
  isContextWindowExceededError,
  type AssistantStreamRecord,
  type ContentBlock,
  type FileBlock,
  type FinishReason,
  type GenerateOptions,
  type LlmAttemptId,
  type LlmFailure,
  type LlmResolvedModelInfo,
  type LlmRuntime,
  type Message,
  type ReplayEnvelope,
  type StreamChunk,
  type TokenUsage,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import type {
  Session,
  SessionId,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { estimateProjectedRequestTokens } from './compaction.js'
import {
  projectMessagesForSpeaker,
  resolveProjectedHumanDisplayName,
  sanitizeCheckpointTextForHiddenIdentity,
  type HistoricalSpeakerAttribution,
  type ProjectedSpeakerRequest,
} from './projection.js'
import {
  selectNextGroupSpeakers,
  type JudgeRouterInvoker,
  type RecentGroupUtterance,
} from './router.js'
import type {
  GroupEffectiveHumanIdentitySnapshot,
  GroupHumanSpeakerEnvelope,
  GroupMemberInfo,
  GroupMemoryMode,
  GroupRecallSummaryBadge,
  GroupRelayLiveState,
  GroupRelayPhase,
  GroupRoomStreamEvent,
  GroupRoutingMode,
  GroupTurnSpeakerEnvelope,
} from './types.js'

/** Loose optional interface for `@apsis-ai/memory` — strictly non-binding (`required: false`). */
export interface OptionalGroupMemoryProvider {
  readonly isDisposed?: boolean
  isMemoryEnabled?(): boolean
  isSharePublicFactsEnabled?(): boolean
  getSessionMode?(sessionOrId: Session | string): 'write' | 'readonly' | 'incognito'
  setSessionMode?(sessionOrId: Session | string, mode: 'write' | 'readonly' | 'incognito'): void
  deleteSessionCascade?(
    sessionId: string,
    options?: {
      readonly agentId?: string
      readonly forbidLive?: boolean
      readonly forbidResidentRoot?: boolean
      readonly expectedGroupId?: string
      readonly activeSessionId?: string
    },
  ): Promise<unknown>
  registerSessionDisposer?(
    sessionId: string,
    dispose: () => Promise<void> | void,
  ): () => void
  buildFrozenMemoryForAgent?(
    agentId: string,
    options?: {
      readonly sessionId?: string
      readonly includeShared?: boolean
      readonly includeUsageGuide?: boolean
      readonly sessionMode?: 'write' | 'readonly'
    },
  ): string
  searchMemory?(options: {
    readonly query: string
    readonly agentId?: string
    readonly sessionId?: string
    readonly includeShared?: boolean
    readonly limit?: number
    readonly maxTokens?: number
    readonly allowDownloadWait?: boolean
    readonly timeoutMs?: number
  }): Promise<{
    readonly hits: readonly {
      readonly itemId: string
      readonly textPreview?: string
      readonly text?: string
      readonly sinceDate?: string
      readonly sourceKind?: string
      readonly category?: string
    }[]
    readonly timedOut?: boolean
  }>
  listMemoryItems?(options?: {
    readonly agentId?: string
    readonly scope?: 'agent' | 'shared'
    readonly includeInvalidated?: boolean
    readonly includeArchived?: boolean
    readonly offset?: number
    readonly limit?: number
  }): {
    readonly items: readonly {
      readonly itemId: string
      readonly text: string
      readonly scope?: 'agent' | 'shared'
      readonly invalidAt?: string
    }[]
    readonly total: number
    readonly hasMore: boolean
  }
}

export interface CommittedSpeakerMessageMeta {
  readonly seq: number
  readonly createdAt: number
  readonly message: Message
  readonly interrupted?: boolean
}

/** Dependencies injected into `GroupOrchestrator` for clean runtime & testability. */
export interface GroupOrchestratorDeps {
  readonly mediaCapabilities?: (provider: string, model: string) => import('@apsis-ai/core-infra/media').MediaCapabilities | undefined
  readonly getLlm: () => LlmRuntime
  readonly getRosterMembers: (memberAgentIds: readonly string[]) => readonly GroupMemberInfo[]
  readonly readPersonaPrompt: (agentId: string) => string
  readonly resolveModelForMember: (member: GroupMemberInfo) => {
    readonly provider: string
    readonly model: string
  } | null
  readonly getOptionalMemory: () => OptionalGroupMemoryProvider | undefined
  readonly getJudgeInvoker: () => JudgeRouterInvoker | undefined
  readonly getHumanDisplayName: () => string
  readonly getInterruptActiveStreamOnUserMessage: () => boolean
  readonly getEnablePerTurnMemoryRecall: () => boolean
  readonly getSharePublicFactsInGroup: () => boolean
  readonly resolveFileBlock?: (block: FileBlock) => string
  readonly resolveLiveAgent?: (sessionId: string) => Agent | undefined
  readonly emitAssistantStreamFrame?: (agent: Agent, frame: AssistantStreamFrame) => void
  readonly autoCompactSession?: (input: {
    readonly runCtx: GroupSessionRunContext
    readonly turn: number
    readonly keepRecentMessages?: number
    readonly signal: AbortSignal
  }) => Promise<{ readonly compacted: boolean }>
  readonly getAutoCompactionThresholdRatio?: () => number
  readonly onRelayStateChange: (sessionId: string) => void
  readonly onRoomStreamEvent?: (sessionId: string, event: GroupRoomStreamEvent) => void
  readonly onSpeakerMessageCommitted: (
    sessionId: string,
    record: GroupTurnSpeakerEnvelope,
    meta?: CommittedSpeakerMessageMeta,
  ) => void
  readonly onSpeakerRequestBuilt?: (info: {
    readonly sessionId: string
    readonly speaker: GroupMemberInfo
    readonly relayHop: number
    readonly request: ProjectedSpeakerRequest
    readonly isHistoricalRetry?: boolean
  }) => void
  readonly beginModelInfoLookup?: (route: {
    readonly provider: string
    readonly model: string
  }) => number
  readonly onModelInfoResolved?: (
    route: { readonly provider: string; readonly model: string },
    info: LlmResolvedModelInfo,
    lookupRevision?: number,
  ) => void
  readonly consumePendingHumanSpeaker?: (messageId: string) =>
    | { readonly displayName: string; readonly personaId: string | null }
    | undefined
  /** Optional external human queue depth (e.g. owned/host agent inbox) folded into `pendingUserQueueSize` (`G01`). */
  readonly getPendingUserQueueSize?: (sessionId: string) => number
  readonly onError: (where: string, err: unknown) => void
}

export interface GroupSessionRunContext {
  readonly session: Session
  readonly groupId: string
  readonly topic?: string
  readonly getLiveTopic?: () => string
  readonly memberAgentIds: readonly string[]
  readonly getLiveMemberAgentIds?: () => readonly string[]
  /** Legacy/deprecated relay-hop setting (no longer enforced during routing). */
  readonly maxRelayHops?: number
  readonly routingMode: GroupRoutingMode
  readonly getLiveRoutingMode?: () => GroupRoutingMode
  readonly memoryMode?: GroupMemoryMode
  readonly hideHumanIdentity?: boolean
  readonly getLiveHideHumanIdentity?: () => boolean
  readonly getLiveHumanDisplayName?: () => string
  readonly humanBio?: string
  readonly getLiveHumanBio?: () => string | undefined
  readonly userPersonaId?: string
  readonly getLiveUserPersonaId?: () => string | undefined
  readonly speakerByMessageId: Map<string, HistoricalSpeakerAttribution>
  readonly humanSpeakerByMessageId?: Map<string, string>
}

export interface RunGroupTurnResult {
  readonly turn: number
  readonly spokenAgentIds: readonly string[]
  readonly messageIds: readonly string[]
  readonly interrupted: boolean
  readonly relayHopsUsed: number
}

export interface ExternalTurnOwnership {
  readonly turn: number
  readonly startStep: number
  readonly agent?: Agent
  readonly signal: AbortSignal
}

interface QueuedTurnEntry {
  readonly predictedTurn: number
  canceled: boolean
}

export interface OwnedTurnClaimBatch {
  readonly userMessages: readonly UserMessage[]
  readonly triggerText: string
  readonly customJudgeInvoker?: JudgeRouterInvoker
}

interface ActiveRelayController {
  runId: number
  phase: GroupRelayPhase
  thinkingAgentId: string | null
  activeSpeakerName: string | null
  activeAttemptId: string | null
  queuedAgentIds: string[]
  pendingRetryMessageIds: string[]
  remainingRelayHops: number
  interruptedByUser: boolean
  activeTurn: number
  currentRelayHop: number
  lastSpeakerAgentId: string | null
  compactingManually: boolean
  abortController: AbortController | null
  cancelQueuedOnly: boolean
  activePromise: Promise<void> | null
  turnQueueTail: Promise<void>
  pendingQueue: Set<QueuedTurnEntry>
  attemptCounter: number
  streamRevision: number
}

/**
 * Mirrors upstream DSH `AssistantStreamAttempt` (`dsh-agent-loop/src/assistant-stream.ts`)
 * so group speakers emit canonical `agent/assistant-stream` frames and commit durable stream records.
 */
class GroupAssistantStreamAttempt {
  private readonly accumulator = new AssistantStreamAccumulator()
  private readonly assembler = new BlockAssembler()
  private index = 0
  private started = false
  private terminal = false
  readonly attemptId: LlmAttemptId

  constructor(
    sessionId: SessionId,
    attempt: number,
    private readonly nextRevision: () => number,
    readonly turn: number,
    readonly step: number,
    private readonly emit?: (frame: AssistantStreamFrame) => void,
  ) {
    this.attemptId = brandString<LlmAttemptId>(`${String(sessionId)}:grp:${String(attempt)}`)
  }

  get hasStarted(): boolean {
    return this.started
  }

  get ended(): boolean {
    return this.terminal
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.emit?.({
      type: 'start',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      turn: this.turn,
      step: this.step,
    })
  }

  push(chunk: StreamChunk): void {
    const normalized: StreamChunk =
      (chunk.type === 'text-delta' ||
        chunk.type === 'reasoning-delta' ||
        chunk.type === 'tool-call-delta' ||
        chunk.type === 'block-start' ||
        chunk.type === 'block-end') &&
      (typeof chunk.index !== 'number' || !Number.isSafeInteger(chunk.index) || chunk.index < 0)
        ? ({ ...chunk, index: 0 } as StreamChunk)
        : chunk
    const timed = this.accumulator.push({ time: Date.now(), chunk: normalized })
    this.assembler.push(timed.chunk)
    this.emit?.({
      type: 'chunk',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      index: this.index++,
      time: timed.time,
      chunk: timed.chunk,
    })
  }

  settle(
    eventType: 'assistant/message' | 'assistant/attempt',
    append: () => SessionSeq,
  ): SessionSeq {
    let seq: SessionSeq
    try {
      seq = append()
    } catch (error: unknown) {
      this.abandon()
      throw error
    }
    this.terminal = true
    if (this.started) {
      this.emit?.({
        type: 'end',
        attemptId: this.attemptId,
        revision: this.nextRevision(),
        index: this.index,
        outcome: { kind: 'committed', eventType, seq },
      })
    }
    return seq
  }

  abandon(): void {
    if (this.terminal) return
    this.terminal = true
    if (this.started) {
      this.emit?.({
        type: 'end',
        attemptId: this.attemptId,
        revision: this.nextRevision(),
        index: this.index,
        outcome: { kind: 'abandoned' },
      })
    }
  }

  get stream(): AssistantStreamRecord[] {
    return [...this.accumulator.snapshot()]
  }

  blocks(): ContentBlock[] {
    return this.assembler.blocks()
  }

  interruptedBlocks(): ContentBlock[] {
    return this.assembler.interruptedBlocks()
  }

  get usage(): TokenUsage | undefined {
    return this.assembler.usage
  }

  get finish(): FinishReason {
    return this.assembler.finish
  }

  get replayState(): ReplayEnvelope | undefined {
    return this.assembler.replayState
  }
}

function defaultRelayState(): GroupRelayLiveState {
  return {
    phase: 'idle',
    busy: false,
    pendingUserQueueSize: 0,
    thinkingAgentId: null,
    activeSpeakerName: null,
    activeAttemptId: null,
    queuedAgentIds: [],
    pendingRetryMessageIds: [],
    remainingRelayHops: 0,
    interruptedByUser: false,
    activeTurn: 0,
    currentRelayHop: 0,
    lastSpeakerAgentId: null,
  }
}

function extractPlainText(msg: Message): string {
  return msg.content
    .filter((b): b is Extract<(typeof msg.content)[number], { type: 'text' }> => b.type === 'text')
    .map(b => b.text)
    .join('\n')
    .trim()
}

const RECALL_BADGE_MAX_CHARS = 80
const RECALL_SECRET_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{10,}|Bearer\s+[A-Za-z0-9._~+/-]{16,}=*)\b/gi

/** Produce a concise, single-line, redacted summary excerpt safe for UI recall attribution badges. */
export function formatRecallBadgeSummary(rawSnippet: string): string | undefined {
  let cleaned = rawSnippet
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?[a-z][a-z0-9_-]*(?:\s+[^>]*)?>/gi, ' ')
    .replace(RECALL_SECRET_TOKEN_RE, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return undefined
  const chars = Array.from(cleaned)
  if (chars.length > RECALL_BADGE_MAX_CHARS) {
    cleaned = `${chars.slice(0, RECALL_BADGE_MAX_CHARS - 1).join('').trimEnd()}…`
  }
  return cleaned
}

const ABORT_CANCEL_KINDS = new Set(['user', 'disposed', 'parent', 'hook'])

/** Safely format unknown errors or DSH cancel-cause objects (`{ kind: 'user' | 'disposed' }`) without `[object Object]`. */
export function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message || err.name
  }
  if (typeof err === 'string') {
    return err
  }
  if (err && typeof err === 'object') {
    const rec = err as { readonly message?: unknown; readonly kind?: unknown }
    if (typeof rec.message === 'string' && rec.message.trim().length > 0) {
      return rec.message.trim()
    }
    if (typeof rec.kind === 'string' && rec.kind.trim().length > 0) {
      return `Operation cancelled (${rec.kind.trim()})`
    }
  }
  return String(err)
}

/** Whether an error or signal reason represents an intentional cancellation/abort rather than an unexpected failure. */
export function isAbortLikeError(err: unknown): boolean {
  if (err instanceof Error) {
    if (err.name === 'AbortError') return true
    const cause = (err as { readonly cause?: unknown }).cause
    if (cause !== undefined && cause !== err && isAbortLikeError(cause)) return true
    return false
  }
  if (err && typeof err === 'object') {
    const kind = (err as { readonly kind?: unknown }).kind
    return typeof kind === 'string' && ABORT_CANCEL_KINDS.has(kind)
  }
  return false
}

/** Convert an `AbortSignal.reason` (which may be a plain `{ kind }` cancel cause) into a real `AbortError`. */
export function toAbortError(reason: unknown, fallbackMessage = 'Operation aborted'): Error {
  if (reason instanceof Error) {
    return reason
  }
  const msg = reason === undefined ? fallbackMessage : formatErrorMessage(reason)
  const err = new Error(msg, reason === undefined ? undefined : { cause: reason })
  err.name = 'AbortError'
  return err
}

function buildSpeakerPrivateRecallMessage(
  agentId: string,
  hits: readonly {
    readonly itemId: string
    readonly textPreview?: string
    readonly text?: string
    readonly sinceDate?: string
    readonly sourceKind?: string
    readonly category?: string
  }[],
): { readonly message: UserMessage; readonly badges: readonly GroupRecallSummaryBadge[] } | null {
  if (hits.length === 0) return null
  const lines: string[] = []
  const badges: GroupRecallSummaryBadge[] = []
  const itemIds: string[] = []
  let includedJournal = false
  for (const h of hits) {
    const journal = h.category === 'journal'
    if (journal && includedJournal) continue
    const raw = (h.textPreview ?? h.text ?? '').trim()
    const snippet = journal
      ? Array.from(raw.replace(/<\/?apsis-memory-[^>]*>/giu, '').replace(/\s+/gu, ' ').trim()).slice(0, 240).join('')
      : raw
    if (!snippet) continue
    const datePart = h.sinceDate ? ` [${h.sinceDate}]` : ''
    if (journal) includedJournal = true
    lines.push(`- (${h.itemId}${journal ? ' · journal' : ''}${datePart}) ${snippet}`)
    itemIds.push(h.itemId)
    // A-P1-01: Persist ONLY attribution metadata (`itemId` / `sinceDate` / `sourceKind`) in
    // shared session logs & snapshots; readable `summary` excerpts are hydrated live from
    // `@apsis-ai/memory` exclusively on authenticated human UI reads (`get_messages` & SSE).
    badges.push({
      itemId: h.itemId,
      ...(h.sinceDate ? { sinceDate: h.sinceDate } : {}),
      sourceKind: h.sourceKind ?? 'memory',
    })
  }
  if (lines.length === 0) return null
  const text = `<private-memory-recall agent="${agentId}">\n${lines.join('\n')}\n</private-memory-recall>`
  const message = createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: 'apsis:memory-recall',
      visibleTo: agentId,
      itemIds,
    } as unknown as UserMessage['source'],
  })
  return { message, badges }
}

export function computeNextTurnNumber(session: Session): number {
  let maxTurn = 0
  const events = session.snapshotEvents()
  for (const ev of events) {
    if (ev.type === 'turn/start' && typeof ev.data.turn === 'number') {
      if (ev.data.turn > maxTurn) maxTurn = ev.data.turn
    }
  }
  return maxTurn + 1
}

function describeNonTextAttachmentBlocks(msg: Message): string {
  let imageCount = 0
  const fileNames: string[] = []
  let otherAttachmentCount = 0
  for (const block of msg.content) {
    if (block.type === 'image') {
      imageCount += 1
    } else if (block.type === 'file') {
      const name = (block.attachment as { readonly name?: unknown } | undefined)?.name
      if (typeof name === 'string' && name.trim().length > 0) {
        fileNames.push(name.trim())
      } else {
        otherAttachmentCount += 1
      }
    }
  }
  const parts: string[] = []
  if (imageCount === 1) {
    parts.push('[Image attachment]')
  } else if (imageCount > 1) {
    parts.push(`[${String(imageCount)} image attachments]`)
  }
  for (const name of fileNames.slice(0, 3)) {
    parts.push(`[File: ${name}]`)
  }
  if (fileNames.length > 3) {
    parts.push(`[+${String(fileNames.length - 3)} more files]`)
  }
  if (otherAttachmentCount === 1) {
    parts.push('[File attachment]')
  } else if (otherAttachmentCount > 1) {
    parts.push(`[${String(otherAttachmentCount)} file attachments]`)
  }
  return parts.join(' ')
}

function buildRecentTranscript(
  session: Session,
  speakerByMessageId: ReadonlyMap<string, HistoricalSpeakerAttribution>,
  humanDisplayName: string,
  humanSpeakerByMessageId?: ReadonlyMap<string, string>,
  options?: {
    readonly hideHumanIdentity?: boolean
    readonly roster?: readonly Pick<GroupMemberInfo, 'agentId' | 'displayName'>[]
  },
): RecentGroupUtterance[] {
  const hideHumanIdentity = options?.hideHumanIdentity === true
  const extraHumanDisplayNames: string[] = []
  if (hideHumanIdentity && humanSpeakerByMessageId) {
    const seen = new Set<string>()
    for (const raw of humanSpeakerByMessageId.values()) {
      const clean = raw.trim()
      if (!clean) continue
      const key = clean.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      extraHumanDisplayNames.push(clean)
    }
  }
  const out: RecentGroupUtterance[] = []
  for (const msg of session.deriveMessages()) {
    if (msg.role === 'user') {
      const kind = (msg.source as { kind?: string } | undefined)?.kind
      if (
        kind === 'apsis:memory-recall' ||
        kind === 'runtime-context' ||
        kind === 'tool-registry' ||
        kind === 'skill-catalog' ||
        kind === 'apsis:btw-context' ||
        kind === 'apsis:btw-promoted'
      ) {
        continue
      }
      const rawText = extractPlainText(msg) || describeNonTextAttachmentBlocks(msg)
      if (!rawText) continue
      const isCheckpoint = kind === 'compact-checkpoint'
      const text =
        isCheckpoint && hideHumanIdentity
          ? sanitizeCheckpointTextForHiddenIdentity(rawText, {
              ...(options?.roster ? { roster: options.roster } : {}),
              speakerByMessageId,
              humanDisplayName,
              ...(extraHumanDisplayNames.length > 0 ? { extraHumanDisplayNames } : {}),
            })
          : rawText
      const msgId = 'id' in msg && msg.id !== undefined ? String(msg.id) : ''
      const effectiveHumanName = resolveProjectedHumanDisplayName(
        (msgId ? humanSpeakerByMessageId?.get(msgId)?.trim() : undefined) || humanDisplayName,
        {
          hideHumanIdentity,
          ...(options?.roster ? { roster: options.roster } : {}),
        },
      )
      out.push({
        speakerLabel: isCheckpoint ? '[Summary]' : `[${effectiveHumanName}]`,
        agentId: null,
        text,
      })
    } else if (msg.role === 'assistant') {
      const author = speakerByMessageId.get(String(msg.id))
      if (author?.failed) continue
      const text = extractPlainText(msg)
      if (!text) continue
      out.push({
        speakerLabel: author
          ? hideHumanIdentity
            ? `[${author.displayName}]`
            : `[${author.displayName} (@${author.agentId})]`
          : hideHumanIdentity
            ? '[Participant]'
            : '[Assistant]',
        agentId: author?.agentId ?? null,
        text,
      })
    }
  }
  return out
}

function normalizeFailure(err: unknown): { readonly error: Error; readonly failure: LlmFailure } {
  if (err instanceof LlmError) {
    return { error: err, failure: err.failure }
  }
  const message = formatErrorMessage(err)
  const rawCode = (err as { code?: unknown } | undefined)?.code
  const code = typeof rawCode === 'string' && rawCode.trim().length > 0 ? rawCode.trim() : 'GROUP_SPEAKER_ERROR'
  const error = err instanceof Error ? err : new Error(message)
  return { error, failure: { message, code } }
}

function isOverflowFailure(failure: LlmFailure): boolean {
  return (
    failure.code === CONTEXT_WINDOW_EXCEEDED_CODE ||
    isContextWindowExceededError(failure.message)
  )
}

type SpeakerStepOutcome =
  | {
      readonly status: 'spoken'
      readonly messageId: string
      readonly replyText: string
      readonly speakerRecord: GroupTurnSpeakerEnvelope
      readonly meta: CommittedSpeakerMessageMeta
    }
  | {
      readonly status: 'aborted'
      readonly messageId?: string
      readonly speakerRecord?: GroupTurnSpeakerEnvelope
      readonly meta?: CommittedSpeakerMessageMeta
    }
  | {
      readonly status: 'failed'
      readonly error: Error
      readonly failure: LlmFailure
      readonly messageId: string
      readonly speakerRecord: GroupTurnSpeakerEnvelope
      readonly meta: CommittedSpeakerMessageMeta
    }

/**
 * Per-session group relay orchestrator enforcing:
 * - hard `maxRelayHops` ceiling,
 * - strict per-speaker isolated prompt & memory projection,
 * - synchronous outer-turn reuse + native `agent/assistant-stream` frames + Stop support,
 * - proactive & overflow-triggered neutral compaction + visible failure reporting,
 * - instant millisecond human-interruption cancellation of queued hops (and optional active stream abort).
 */
export class GroupOrchestrator {
  private readonly controllers = new Map<string, ActiveRelayController>()
  private nextRunId = 1

  constructor(private readonly deps: GroupOrchestratorDeps) {}

  private getOrCreateController(sessionId: string): ActiveRelayController {
    const cleanId = sessionId.replace(/^s_/, '')
    let ctrl = this.controllers.get(cleanId)
    if (!ctrl) {
      ctrl = {
        runId: 0,
        phase: 'idle',
        thinkingAgentId: null,
        activeSpeakerName: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        pendingRetryMessageIds: [],
        remainingRelayHops: 0,
        interruptedByUser: false,
        activeTurn: 0,
        currentRelayHop: 0,
        lastSpeakerAgentId: null,
        compactingManually: false,
        abortController: null,
        cancelQueuedOnly: false,
        activePromise: null,
        turnQueueTail: Promise.resolve(),
        pendingQueue: new Set(),
        attemptCounter: 0,
        streamRevision: 0,
      }
      this.controllers.set(cleanId, ctrl)
    }
    return ctrl
  }

  private emitRelayPhase(sessionId: string): void {
    const cleanId = sessionId.replace(/^s_/, '')
    this.deps.onRoomStreamEvent?.(cleanId, {
      type: 'relay_phase',
      sessionId: cleanId,
      relay: this.getRelayState(cleanId),
    })
    this.deps.onRelayStateChange(cleanId)
  }

  getRelayState(sessionId: string): GroupRelayLiveState {
    const cleanId = sessionId.replace(/^s_/, '')
    const ctrl = this.controllers.get(cleanId)
    const externalPending = Math.max(0, this.deps.getPendingUserQueueSize?.(cleanId) ?? 0)
    if (!ctrl) {
      return {
        ...defaultRelayState(),
        busy: externalPending > 0,
        pendingUserQueueSize: externalPending,
      }
    }
    const pendingUserQueueSize = ctrl.pendingQueue.size + externalPending
    const busy = this.isSessionBusy(cleanId) || pendingUserQueueSize > 0
    return {
      phase: ctrl.phase,
      busy,
      thinkingAgentId: ctrl.thinkingAgentId,
      activeSpeakerName: ctrl.activeSpeakerName,
      activeAttemptId: ctrl.activeAttemptId,
      queuedAgentIds: [...ctrl.queuedAgentIds],
      pendingUserQueueSize,
      pendingRetryMessageIds: [...ctrl.pendingRetryMessageIds],
      remainingRelayHops: ctrl.queuedAgentIds.length,
      interruptedByUser: ctrl.interruptedByUser,
      activeTurn: ctrl.activeTurn,
      currentRelayHop: ctrl.currentRelayHop,
      lastSpeakerAgentId: ctrl.lastSpeakerAgentId,
    }
  }

  /** Whether this session currently has an active/queued turn, routing judge, relay hop, or compaction in flight. */
  isSessionBusy(sessionId: string): boolean {
    const cleanId = sessionId.replace(/^s_/, '')
    const ctrl = this.controllers.get(cleanId)
    if (!ctrl) {
      return (this.deps.getPendingUserQueueSize?.(cleanId) ?? 0) > 0
    }
    return (
      ctrl.compactingManually ||
      ctrl.phase !== 'idle' ||
      ctrl.activePromise !== null ||
      ctrl.thinkingAgentId !== null ||
      ctrl.queuedAgentIds.length > 0 ||
      ctrl.pendingQueue.size > 0 ||
      (this.deps.getPendingUserQueueSize?.(cleanId) ?? 0) > 0
    )
  }

  /** Transition room relay phase to/from `'compacting'` during manual maintenance compaction. */
  setCompactingPhase(sessionId: string, compacting: boolean): void {
    const cleanId = sessionId.replace(/^s_/, '')
    const ctrl = this.getOrCreateController(cleanId)
    ctrl.compactingManually = compacting
    if (compacting) {
      ctrl.phase = 'compacting'
    } else if (ctrl.thinkingAgentId === null) {
      ctrl.phase = 'idle'
    }
    this.emitRelayPhase(cleanId)
  }

  /**
   * Update the authoritative list of queued/executing retry target `messageId`s for a room
   * and immediately emit a `relay_phase` + snapshot notification when changed (`R3-P2-05`).
   */
  setPendingRetryMessageIds(sessionId: string, messageIds: readonly string[]): void {
    const cleanId = sessionId.replace(/^s_/, '')
    const normalized: string[] = []
    const seen = new Set<string>()
    for (const raw of messageIds) {
      const trimmed = typeof raw === 'string' ? raw.trim() : ''
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed)
        normalized.push(trimmed)
      }
    }
    const existing = this.controllers.get(cleanId)
    if (!existing && normalized.length === 0) return
    const ctrl = existing ?? this.getOrCreateController(cleanId)
    const unchanged =
      ctrl.pendingRetryMessageIds.length === normalized.length &&
      ctrl.pendingRetryMessageIds.every((id, idx) => id === normalized[idx])
    if (unchanged) return
    ctrl.pendingRetryMessageIds = normalized
    this.emitRelayPhase(cleanId)
  }

  /**
   * Immediately prune any agents removed from the room roster out of the live relay queue
   * so removed members are never called on upcoming hops.
   */
  pruneQueuedSpeakers(sessionId: string, activeMemberAgentIds: readonly string[]): boolean {
    const cleanId = sessionId.replace(/^s_/, '')
    const ctrl = this.controllers.get(cleanId)
    if (!ctrl || ctrl.queuedAgentIds.length === 0) return false
    const allowed = new Set(activeMemberAgentIds)
    const beforeLen = ctrl.queuedAgentIds.length
    const next = ctrl.queuedAgentIds.filter(id => allowed.has(id))
    if (next.length === beforeLen) return false
    ctrl.queuedAgentIds.splice(0, ctrl.queuedAgentIds.length, ...next)
    ctrl.remainingRelayHops = ctrl.queuedAgentIds.length
    this.emitRelayPhase(cleanId)
    return true
  }

  /**
   * Millisecond-level human-interruption brake:
   * Immediately clears all unstarted queued relay hops, zeros remaining budget, marks
   * `interruptedByUser = true`, optionally aborts the in-flight speaker stream, and pushes SSE.
   */
  interruptRelay(
    sessionId: string,
    options?: {
      readonly abortActiveStream?: boolean
      /** When true (default), also cancels queued unstarted turns waiting in the FIFO turn queue. */
      readonly cancelPendingQueue?: boolean
    },
  ): boolean {
    const cleanId = sessionId.replace(/^s_/, '')
    const ctrl = this.controllers.get(cleanId)
    if (!ctrl) return false

    const cancelPendingQueue = options?.cancelPendingQueue ?? true
    const hadPendingTurns = cancelPendingQueue && ctrl.pendingQueue.size > 0
    if (cancelPendingQueue) {
      for (const entry of ctrl.pendingQueue) {
        entry.canceled = true
      }
      ctrl.pendingQueue.clear()
    }

    const wasActive =
      hadPendingTurns ||
      ctrl.thinkingAgentId !== null ||
      ctrl.queuedAgentIds.length > 0 ||
      ctrl.remainingRelayHops > 0 ||
      ctrl.abortController !== null

    ctrl.queuedAgentIds = []
    ctrl.remainingRelayHops = 0
    ctrl.interruptedByUser = true
    ctrl.cancelQueuedOnly = true

    const shouldAbortStream =
      options?.abortActiveStream ?? this.deps.getInterruptActiveStreamOnUserMessage()
    if (shouldAbortStream && ctrl.abortController && !ctrl.abortController.signal.aborted) {
      ctrl.abortController.abort({ kind: 'user' })
    }

    if (wasActive) {
      this.emitRelayPhase(cleanId)
    }
    return wasActive
  }

  /**
   * Signal all active turns and pending queues to abort for orderly host shutdown WITHOUT
   * deleting controller entries yet so in-flight turns can cleanly write `turn/end (aborted)`
   * before persistence handles are flushed and closed (`P3R3-P1-02`).
   */
  abortAllForShutdown(): void {
    for (const ctrl of this.controllers.values()) {
      for (const entry of ctrl.pendingQueue) {
        entry.canceled = true
      }
      ctrl.pendingQueue.clear()
      ctrl.queuedAgentIds = []
      ctrl.remainingRelayHops = 0
      ctrl.interruptedByUser = true
      ctrl.cancelQueuedOnly = true
      if (ctrl.abortController && !ctrl.abortController.signal.aborted) {
        ctrl.abortController.abort({ kind: 'disposed' })
      }
    }
  }

  /** Wait for one session's currently executing turn and queue tail to finish settling (`P3R3-P1-02`). */
  async waitSessionIdle(sessionId: string): Promise<void> {
    const ctrl = this.controllers.get(sessionId.replace(/^s_/, ''))
    if (!ctrl) return
    const pending: Promise<unknown>[] = [ctrl.turnQueueTail]
    if (ctrl.activePromise) pending.push(ctrl.activePromise)
    await Promise.allSettled(pending)
  }

  /** Wait for all currently executing turns and queue tails to finish settling (`P3R3-P1-02`). */
  async waitAllIdle(): Promise<void> {
    const pending: Promise<unknown>[] = []
    for (const ctrl of this.controllers.values()) {
      if (ctrl.activePromise) pending.push(ctrl.activePromise)
      pending.push(ctrl.turnQueueTail)
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending)
    }
  }

  cleanupSession(sessionId: string): void {
    const cleanId = sessionId.replace(/^s_/, '')
    const ctrl = this.controllers.get(cleanId)
    if (ctrl) {
      for (const entry of ctrl.pendingQueue) {
        entry.canceled = true
      }
      ctrl.pendingQueue.clear()
      ctrl.pendingRetryMessageIds = []
      if (ctrl.abortController && !ctrl.abortController.signal.aborted) {
        ctrl.abortController.abort({ kind: 'disposed' })
      }
    }
    this.controllers.delete(cleanId)
  }

  disposeAll(): void {
    for (const [sid] of this.controllers) {
      this.cleanupSession(sid)
    }
  }

  /**
   * Chain execution onto the per-session FIFO queue for direct (agentless) calls while
   * deferring real `turn` allocation until the turn actually opens so canceling queued
   * messages never leaves gaps in `turn/start` numbering (`P3R3-P0-01`, `P3R3-P2-01`).
   */
  private enqueueSerializedTurn(
    runCtx: GroupSessionRunContext,
    humanText: string,
    options?: {
      readonly appendHumanMessage?: boolean
      readonly prebuiltUserMessage?: UserMessage
      readonly customJudgeInvoker?: JudgeRouterInvoker
      readonly liveAgent?: Agent
      readonly beforeStart?: () => Promise<void>
      readonly onSettled?: () => void
    },
  ): { readonly turn: number; readonly promise: Promise<RunGroupTurnResult> } {
    const sid = String(runCtx.session.id).replace(/^s_/, '')
    const ctrl = this.getOrCreateController(sid)

    const predictedTurn = computeNextTurnNumber(runCtx.session) + ctrl.pendingQueue.size
    const queueEntry: QueuedTurnEntry = { predictedTurn, canceled: false }

    // Preempt any currently running relay without canceling earlier queued human turns
    if (ctrl.activePromise !== null) {
      this.interruptRelay(sid, {
        abortActiveStream: this.deps.getInterruptActiveStreamOnUserMessage(),
        cancelPendingQueue: false,
      })
    }

    ctrl.pendingQueue.add(queueEntry)
    this.emitRelayPhase(sid)

    const prevTail = ctrl.turnQueueTail
    let releaseSelf!: () => void
    const myGate = new Promise<void>(resolve => {
      releaseSelf = resolve
    })
    ctrl.turnQueueTail = myGate

    const promise = (async (): Promise<RunGroupTurnResult> => {
      try {
        await prevTail
        if (this.controllers.get(sid) !== ctrl || queueEntry.canceled) {
          return {
            turn: predictedTurn,
            spokenAgentIds: [],
            messageIds: [],
            interrupted: true,
            relayHopsUsed: 0,
          }
        }
        if (options?.beforeStart) {
          await options.beforeStart()
        }
        ctrl.pendingQueue.delete(queueEntry)
        if (this.controllers.get(sid) !== ctrl || queueEntry.canceled) {
          return {
            turn: predictedTurn,
            spokenAgentIds: [],
            messageIds: [],
            interrupted: true,
            relayHopsUsed: 0,
          }
        }
        const actualTurn = computeNextTurnNumber(runCtx.session)
        return await this.executeHumanTurnExclusive(ctrl, sid, runCtx, humanText, {
          assignedTurn: actualTurn,
          ...(options?.appendHumanMessage === undefined
            ? {}
            : { appendHumanMessage: options.appendHumanMessage }),
          ...(options?.prebuiltUserMessage
            ? { prebuiltUserMessage: options.prebuiltUserMessage }
            : {}),
          ...(options?.customJudgeInvoker
            ? { customJudgeInvoker: options.customJudgeInvoker }
            : {}),
          ...(options?.liveAgent ? { liveAgent: options.liveAgent } : {}),
        })
      } finally {
        ctrl.pendingQueue.delete(queueEntry)
        releaseSelf()
        options?.onSettled?.()
      }
    })()

    return { turn: predictedTurn, promise }
  }

  /**
   * Execute a single exclusive turn owned directly by `GroupSessionAgent`'s serial pump
   * (`P3R3-P0-01` / `P3R3-P1-04`). Allocates the contiguous `turn` right as `turn/start` opens
   * and synchronously invokes `onTurnOpened(turn)` to claim messages from the durable inbox.
   */
  async runOwnedTurnExclusive(
    runCtx: GroupSessionRunContext,
    options: {
      readonly liveAgent: Agent
      readonly signal: AbortSignal
      readonly onTurnOpened: (turn: number) => OwnedTurnClaimBatch
    },
  ): Promise<RunGroupTurnResult> {
    const sid = String(runCtx.session.id).replace(/^s_/, '')
    const ctrl = this.getOrCreateController(sid)
    const actualTurn = computeNextTurnNumber(runCtx.session)
    return await this.executeHumanTurnExclusive(ctrl, sid, runCtx, '', {
      assignedTurn: actualTurn,
      appendHumanMessage: true,
      liveAgent: options.liveAgent,
      turnSignal: options.signal,
      onTurnOpened: options.onTurnOpened,
    })
  }

  /**
   * Start a human turn asynchronously and immediately return the accepted monotonic turn number
   * so HTTP `send_message` and `enqueueGroupMessage` never block across multi-hop model calls (`G-P2-04`, `P3R2-P1-02`).
   */
  startHumanTurnAsync(
    runCtx: GroupSessionRunContext,
    humanText: string,
    options?: {
      readonly appendHumanMessage?: boolean
      readonly prebuiltUserMessage?: UserMessage
      readonly customJudgeInvoker?: JudgeRouterInvoker
      readonly liveAgent?: Agent
      readonly beforeStart?: () => Promise<void>
      readonly suppressErrors?: boolean
      readonly onSettled?: () => void
    },
  ): { readonly turn: number; readonly promise: Promise<RunGroupTurnResult> } {
    const started = this.enqueueSerializedTurn(runCtx, humanText, options)
    if (options?.suppressErrors === false) {
      return started
    }
    const safePromise = started.promise.catch(err => {
      this.deps.onError('group-chat:send-message-async', err)
      return {
        turn: started.turn,
        spokenAgentIds: [],
        messageIds: [],
        interrupted: false,
        relayHopsUsed: 0,
      }
    })
    return { turn: started.turn, promise: safePromise }
  }

  /**
   * Execute one full human-triggered group conversation relay cycle up to `maxRelayHops`.
   * When `externalTurn` is supplied (from DSH `agent/pre-step`), the orchestrator reuses the
   * outer `ReactLoopAgent`'s turn boundary & cancellation signal instead of opening a nested turn.
   */
  async runHumanTurn(
    runCtx: GroupSessionRunContext,
    humanText: string,
    options?: {
      /** When true, appends `humanText` as a new `user/message` before routing (false if caller already appended it). */
      readonly appendHumanMessage?: boolean
      readonly prebuiltUserMessage?: UserMessage
      readonly customJudgeInvoker?: JudgeRouterInvoker
      readonly liveAgent?: Agent
      readonly beforeStart?: () => Promise<void>
      /** Outer DSH `ReactLoopAgent` turn ownership (`G-P1-01` / `G-P1-02`). */
      readonly externalTurn?: ExternalTurnOwnership
    },
  ): Promise<RunGroupTurnResult> {
    const externalTurn = options?.externalTurn
    if (!externalTurn) {
      const started = this.enqueueSerializedTurn(runCtx, humanText, {
        ...(options?.appendHumanMessage === undefined
          ? {}
          : { appendHumanMessage: options.appendHumanMessage }),
        ...(options?.prebuiltUserMessage
          ? { prebuiltUserMessage: options.prebuiltUserMessage }
          : {}),
        ...(options?.customJudgeInvoker ? { customJudgeInvoker: options.customJudgeInvoker } : {}),
        ...(options?.liveAgent ? { liveAgent: options.liveAgent } : {}),
        ...(options?.beforeStart ? { beforeStart: options.beforeStart } : {}),
      })
      return await started.promise
    }

    const sid = String(runCtx.session.id).replace(/^s_/, '')
    const ctrl = this.getOrCreateController(sid)

    // Preempt any running direct relay before entering the outer-owned turn
    const prevPromise = ctrl.activePromise
    if (prevPromise) {
      this.interruptRelay(sid, {
        abortActiveStream: this.deps.getInterruptActiveStreamOnUserMessage(),
        cancelPendingQueue: false,
      })
      await prevPromise.catch(() => {})
    }

    return await this.executeHumanTurnExclusive(ctrl, sid, runCtx, humanText, {
      assignedTurn: externalTurn.turn,
      externalTurn,
      ...(options?.appendHumanMessage === undefined
        ? {}
        : { appendHumanMessage: options.appendHumanMessage }),
      ...(options?.prebuiltUserMessage ? { prebuiltUserMessage: options.prebuiltUserMessage } : {}),
      ...(options?.customJudgeInvoker ? { customJudgeInvoker: options.customJudgeInvoker } : {}),
      ...(options?.liveAgent ? { liveAgent: options.liveAgent } : {}),
    })
  }

  private async executeHumanTurnExclusive(
    ctrl: ActiveRelayController,
    sid: string,
    runCtx: GroupSessionRunContext,
    humanText: string,
    options: {
      readonly assignedTurn: number
      readonly appendHumanMessage?: boolean
      readonly prebuiltUserMessage?: UserMessage
      readonly customJudgeInvoker?: JudgeRouterInvoker
      readonly liveAgent?: Agent
      readonly externalTurn?: ExternalTurnOwnership
      readonly turnSignal?: AbortSignal
      readonly onTurnOpened?: (turn: number) => OwnedTurnClaimBatch
    },
  ): Promise<RunGroupTurnResult> {
    const externalTurn = options.externalTurn
    const upstreamSignal = externalTurn?.signal ?? options.turnSignal
    const myRunId = this.nextRunId++
    const abortController = new AbortController()

    const onExternalAbort = (): void => {
      ctrl.queuedAgentIds = []
      ctrl.remainingRelayHops = 0
      ctrl.interruptedByUser = true
      ctrl.cancelQueuedOnly = true
      if (!abortController.signal.aborted) {
        abortController.abort(upstreamSignal?.reason ?? { kind: 'user' })
      }
      this.emitRelayPhase(sid)
    }

    if (upstreamSignal) {
      if (upstreamSignal.aborted) {
        onExternalAbort()
      } else {
        upstreamSignal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }

    ctrl.runId = myRunId
    ctrl.abortController = abortController
    ctrl.cancelQueuedOnly = upstreamSignal?.aborted ?? false
    ctrl.interruptedByUser = upstreamSignal?.aborted ?? false
    ctrl.queuedAgentIds = []
    ctrl.remainingRelayHops = 0
    ctrl.currentRelayHop = 0
    ctrl.phase = 'idle'
    ctrl.thinkingAgentId = null
    ctrl.activeSpeakerName = null
    ctrl.activeAttemptId = null

    const turn = options.assignedTurn
    ctrl.activeTurn = turn

    const liveAgent = options.liveAgent ?? externalTurn?.agent ?? this.deps.resolveLiveAgent?.(sid)
    const spokenAgentIds: string[] = []
    const messageIds: string[] = []
    let relayHopsUsed = 0
    let failedSpeakersCount = 0
    let lastSpeakerFailure: Error | null = null

    const resolveCurrentRoster = (): {
      readonly roster: readonly GroupMemberInfo[]
      readonly memberMap: Map<string, GroupMemberInfo>
    } => {
      const ids = runCtx.getLiveMemberAgentIds?.() ?? runCtx.memberAgentIds
      const roster = this.deps.getRosterMembers(ids)
      return { roster, memberMap: new Map(roster.map(m => [m.agentId, m])) }
    }

    const runWork = async (): Promise<void> => {
      let turnStarted = false
      let effectiveHumanText = humanText
      let turnTriggerMessageId: string | undefined
      let effectiveCustomJudgeInvoker = options.customJudgeInvoker
      let turnEndedReason:
        | { kind: 'completed' }
        | { kind: 'aborted'; reason: { kind: 'user' } }
        | { kind: 'error'; error: { message: string; code: string } } = { kind: 'completed' }

      const resolveHumanDisplayName = (): string =>
        runCtx.getLiveHumanDisplayName?.().trim() || this.deps.getHumanDisplayName()

      const appendHumanMessageWithAttribution = (userMsg: UserMessage): void => {
        const msgId = String(userMsg.id)
        const pending = this.deps.consumePendingHumanSpeaker?.(msgId)
        const displayName =
          pending?.displayName.trim() ||
          runCtx.getLiveHumanDisplayName?.().trim() ||
          this.deps.getHumanDisplayName()
        const personaId =
          pending !== undefined
            ? pending.personaId
            : ((runCtx.getLiveUserPersonaId
                ? runCtx.getLiveUserPersonaId()
                : runCtx.userPersonaId) ?? null)
        const hadPrior = runCtx.humanSpeakerByMessageId?.has(msgId) ?? false
        runCtx.humanSpeakerByMessageId?.set(msgId, displayName)
        try {
          runCtx.session.append('user/message', userMsg, { surfaceOp: 'append' })
        } catch (err) {
          if (!hadPrior) {
            runCtx.humanSpeakerByMessageId?.delete(msgId)
          }
          throw err
        }
        const humanRecord: GroupHumanSpeakerEnvelope = {
          messageId: msgId,
          displayName,
          personaId,
          recordedAt: new Date().toISOString(),
        }
        appendPluginRecord(runCtx.session, 'plugin:apsis-group-chat/human-speaker', humanRecord)
      }

      try {
        const initialRosterSnap = resolveCurrentRoster()
        if (initialRosterSnap.roster.length === 0) return

        if (!externalTurn) {
          runCtx.session.append('turn/start', { turn })
          turnStarted = true
        }
        if (options.onTurnOpened) {
          const claimed = options.onTurnOpened(turn)
          effectiveHumanText = claimed.triggerText
          if (claimed.customJudgeInvoker) {
            effectiveCustomJudgeInvoker = claimed.customJudgeInvoker
          }
          for (const userMsg of claimed.userMessages) {
            turnTriggerMessageId = String(userMsg.id)
            if (options.appendHumanMessage !== false) {
              appendHumanMessageWithAttribution(userMsg)
            }
          }
          if (claimed.userMessages.length === 0 || effectiveHumanText.trim().length === 0) {
            return
          }
        } else if (
          options.appendHumanMessage !== false &&
          (options.prebuiltUserMessage || effectiveHumanText.trim().length > 0)
        ) {
          const userMsg =
            options.prebuiltUserMessage ??
            createUserMessage({
              content: [{ type: 'text', text: effectiveHumanText.trim() }],
              source: { kind: 'user' },
            })
          turnTriggerMessageId = String(userMsg.id)
          appendHumanMessageWithAttribution(userMsg)
        } else {
          // External native `ReactLoopAgent` already appended the triggering `user/message` before `agent/pre-step`.
          const derived = runCtx.session.deriveMessages()
          for (let i = derived.length - 1; i >= 0; i -= 1) {
            const msg = derived[i]
            if (!msg || msg.role !== 'user') continue
            const kind = (msg.source as { readonly kind?: string } | undefined)?.kind
            if (kind === 'compact' || kind === 'apsis:group-recall' || kind === 'apsis:group-retry') {
              continue
            }
            turnTriggerMessageId = String(msg.id)
            break
          }
        }

        if (ctrl.runId !== myRunId || ctrl.cancelQueuedOnly || abortController.signal.aborted) {
          turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
          return
        }

        // G01: Publish authoritative `'routing'` busy state BEFORE invoking judge speaker selection
        // so partner deletion preflight, roster checks, and UI never see a false `idle` window.
        ctrl.phase = 'routing'
        this.emitRelayPhase(sid)

        const judgeInvoker = effectiveCustomJudgeInvoker ?? this.deps.getJudgeInvoker()
        const initialRoster = resolveCurrentRoster().roster
        const liveHideHuman = Boolean(
          runCtx.getLiveHideHumanIdentity
            ? runCtx.getLiveHideHumanIdentity()
            : runCtx.hideHumanIdentity,
        )
        const liveTopic = (runCtx.getLiveTopic ? runCtx.getLiveTopic() : runCtx.topic)?.trim() || ''
        const liveRoutingMode = runCtx.getLiveRoutingMode
          ? runCtx.getLiveRoutingMode()
          : runCtx.routingMode
        const initialSelection = await selectNextGroupSpeakers({
          routingMode: liveRoutingMode,
          members: initialRoster,
          latestText: effectiveHumanText,
          ...(liveTopic ? { roomTopic: liveTopic } : {}),
          ...(liveHideHuman ? { hideHumanIdentity: true } : {}),
          isAiRelayHop: false,
          recentTranscript: buildRecentTranscript(
            runCtx.session,
            runCtx.speakerByMessageId,
            resolveHumanDisplayName(),
            runCtx.humanSpeakerByMessageId,
            { hideHumanIdentity: liveHideHuman, roster: initialRoster },
          ),
          ...(judgeInvoker ? { judgeInvoker } : {}),
          signal: abortController.signal,
        })

        if (ctrl.runId !== myRunId || ctrl.cancelQueuedOnly || abortController.signal.aborted) {
          turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
          return
        }

        // Bind live queue directly onto `ctrl.queuedAgentIds` so mid-turn `pruneQueuedSpeakers()`
        // immediately removes agents dropped by `update_roster`.
        ctrl.queuedAgentIds = [...initialSelection.speakers]
        ctrl.remainingRelayHops = ctrl.queuedAgentIds.length
        if (ctrl.queuedAgentIds.length === 0) {
          ctrl.phase = 'idle'
        }
        this.emitRelayPhase(sid)

        let step = (externalTurn?.startStep ?? 1) - 1
        while (ctrl.queuedAgentIds.length > 0) {
          if (ctrl.runId !== myRunId || ctrl.cancelQueuedOnly || abortController.signal.aborted) {
            turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
            break
          }

          const nextAgentId = ctrl.queuedAgentIds.shift()!
          const { roster, memberMap } = resolveCurrentRoster()
          const speaker = memberMap.get(nextAgentId)
          if (!speaker) {
            ctrl.remainingRelayHops = ctrl.queuedAgentIds.length
            this.emitRelayPhase(sid)
            continue
          }

          relayHopsUsed += 1
          step += 1
          ctrl.currentRelayHop = relayHopsUsed
          ctrl.thinkingAgentId = speaker.agentId
          ctrl.activeSpeakerName = speaker.displayName
          ctrl.phase = 'thinking'
          ctrl.activeAttemptId = null
          ctrl.remainingRelayHops = ctrl.queuedAgentIds.length
          this.emitRelayPhase(sid)

          const route = this.deps.resolveModelForMember(speaker)
          if (!route) {
            const missingRouteErr = new Error(
              `No provider/model available for group member "${speaker.agentId}"`,
            )
            this.deps.onError('group-chat:resolve-model', missingRouteErr)
            const failureInfo = {
              code: 'APSIS_GROUP_NO_MODEL',
              message: missingRouteErr.message,
            }
            this.deps.onRoomStreamEvent?.(sid, {
              type: 'error',
              sessionId: sid,
              code: failureInfo.code,
              message: failureInfo.message,
              agentId: speaker.agentId,
            })
            const stepTopic = (runCtx.getLiveTopic ? runCtx.getLiveTopic() : runCtx.topic)?.trim() ?? ''
            const failedResult = this.appendVisibleSpeakerFailure({
              runCtx,
              speaker,
              turn,
              step,
              relayHop: relayHopsUsed,
              failure: failureInfo,
              ...(turnTriggerMessageId ? { triggerMessageId: turnTriggerMessageId } : {}),
              effectiveHumanIdentity: this.resolveEffectiveHumanIdentitySnapshot(
                runCtx,
                resolveHumanDisplayName(),
              ),
              effectiveTopic: stepTopic,
            })
            failedSpeakersCount += 1
            lastSpeakerFailure = missingRouteErr
            ctrl.thinkingAgentId = null
            ctrl.activeSpeakerName = null
            ctrl.activeAttemptId = null
            ctrl.phase = 'idle'
            this.deps.onSpeakerMessageCommitted(sid, failedResult.speakerRecord, failedResult.meta)
            this.emitRelayPhase(sid)
            continue
          }

          const outcome = await this.executeSpeakerStep({
            ctrl,
            runCtx,
            speaker,
            roster,
            route,
            turn,
            step,
            relayHop: relayHopsUsed,
            latestTriggerText: effectiveHumanText,
            ...(turnTriggerMessageId ? { triggerMessageId: turnTriggerMessageId } : {}),
            humanDisplayName: resolveHumanDisplayName(),
            signal: abortController.signal,
            ...(liveAgent ? { liveAgent } : {}),
          })

          ctrl.thinkingAgentId = null
          ctrl.activeSpeakerName = null
          ctrl.activeAttemptId = null
          ctrl.phase = 'idle'

          if (outcome.status === 'spoken') {
            spokenAgentIds.push(speaker.agentId)
            messageIds.push(outcome.messageId)
            ctrl.lastSpeakerAgentId = speaker.agentId
            this.deps.onSpeakerMessageCommitted(sid, outcome.speakerRecord, outcome.meta)
          } else if (outcome.status === 'aborted') {
            if (outcome.speakerRecord) {
              this.deps.onSpeakerMessageCommitted(sid, outcome.speakerRecord, outcome.meta)
            }
          } else if (outcome.status === 'failed') {
            failedSpeakersCount += 1
            lastSpeakerFailure = outcome.error
            this.deps.onSpeakerMessageCommitted(sid, outcome.speakerRecord, outcome.meta)
          }

          this.emitRelayPhase(sid)

          // Re-check brake immediately after finishing a speaker; AI replies & AI `@mentions`
          // NEVER trigger follow-up routing or wake additional speakers.
          if (ctrl.runId !== myRunId || ctrl.cancelQueuedOnly || abortController.signal.aborted) {
            turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
            break
          }
        }

        // G-P1-03: If every attempted speaker in this relay round failed (zero successful replies),
        // propagate the failure so `turn/end` accurately records `error` instead of `completed`.
        if (
          failedSpeakersCount > 0 &&
          spokenAgentIds.length === 0 &&
          !abortController.signal.aborted &&
          !ctrl.cancelQueuedOnly &&
          lastSpeakerFailure
        ) {
          throw lastSpeakerFailure
        }
      } catch (err) {
        if (abortController.signal.aborted || ctrl.cancelQueuedOnly) {
          turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
        } else {
          const { failure } = normalizeFailure(err)
          this.deps.onError('group-chat:run-turn', err)
          this.deps.onRoomStreamEvent?.(sid, {
            type: 'error',
            sessionId: sid,
            code: failure.code,
            message: failure.message,
          })
          turnEndedReason = {
            kind: 'error',
            error: {
              message: failure.message,
              code: failure.code,
            },
          }
          throw err
        }
      } finally {
        if (upstreamSignal) {
          upstreamSignal.removeEventListener('abort', onExternalAbort)
        }
        if (!externalTurn && turnStarted) {
          try {
            runCtx.session.append('turn/end', { turn, reason: turnEndedReason })
          } catch {
            // Best-effort durable close
          }
        }
        if (ctrl.runId === myRunId) {
          ctrl.phase = ctrl.compactingManually ? 'compacting' : 'idle'
          ctrl.thinkingAgentId = null
          ctrl.activeSpeakerName = null
          ctrl.activeAttemptId = null
          ctrl.queuedAgentIds = []
          ctrl.remainingRelayHops = 0
          ctrl.abortController = null
          ctrl.activePromise = null
          this.emitRelayPhase(sid)
        }
      }
    }

    const active = runWork()
    ctrl.activePromise = active
    try {
      await active
    } finally {
      if (ctrl.activePromise === active) {
        ctrl.activePromise = null
      }
    }

    return {
      turn,
      spokenAgentIds,
      messageIds,
      interrupted: ctrl.interruptedByUser || abortController.signal.aborted,
      relayHopsUsed,
    }
  }

  /**
   * Retry a single target member's reply without duplicating any human user message.
   *
   * Supports all three execution modes cleanly:
   * - External `ReactLoopAgent` (`externalTurn`): reuses outer turn ownership (`A-P1-02`)
   * - Owned `GroupSessionAgent` (`serializeOnTurnQueue: false`): serialized by agent retry runner (`A-P2-03`)
   * - Direct agentless mode (`serializeOnTurnQueue: true`): shares `ctrl.turnQueueTail` FIFO queue (`A-P1-03`)
   */
  runSpeakerRetry(
    runCtx: GroupSessionRunContext,
    options: {
      readonly targetAgentId: string
      readonly triggerText: string
      readonly triggerMessageId?: string
      readonly retryOfMessageId?: string
      readonly historyMessagesOverride?: readonly Message[]
      readonly humanDisplayNameOverride?: string
      readonly humanSpeakerByMessageIdOverride?: ReadonlyMap<string, string>
      readonly hideHumanIdentityOverride?: boolean
      readonly humanBioOverride?: string | null
      readonly userPersonaIdOverride?: string | null
      readonly topicOverride?: string
      readonly validateSpeakerBeforeRun?: () => void
      readonly beforeStart?: (signal?: AbortSignal) => Promise<void>
      readonly onSettled?: () => void
      readonly onRetryMessageCommitted?: () => void
      readonly onRetryErrorEmitted?: () => void
      readonly liveAgent?: Agent
      readonly signal?: AbortSignal
      readonly externalTurn?: ExternalTurnOwnership
      readonly serializeOnTurnQueue?: boolean
    },
  ): Promise<RunGroupTurnResult> {
    const sid = String(runCtx.session.id).replace(/^s_/, '')
    const ctrl = this.getOrCreateController(sid)

    if (options.serializeOnTurnQueue && !options.externalTurn) {
      const predictedTurn = computeNextTurnNumber(runCtx.session) + ctrl.pendingQueue.size
      const queueEntry: QueuedTurnEntry = { predictedTurn, canceled: false }
      ctrl.pendingQueue.add(queueEntry)
    this.emitRelayPhase(sid)

      const prevTail = ctrl.turnQueueTail
      let releaseSelf!: () => void
      const myGate = new Promise<void>(resolve => {
        releaseSelf = resolve
      })
      ctrl.turnQueueTail = myGate

      return (async (): Promise<RunGroupTurnResult> => {
        try {
          await prevTail
          if (
            this.controllers.get(sid) !== ctrl ||
            queueEntry.canceled ||
            options.signal?.aborted
          ) {
            return {
              turn: predictedTurn,
              spokenAgentIds: [],
              messageIds: [],
              interrupted: true,
              relayHopsUsed: 0,
            }
          }
          if (options.beforeStart) {
            await options.beforeStart(options.signal)
          }
          ctrl.pendingQueue.delete(queueEntry)
          if (
            this.controllers.get(sid) !== ctrl ||
            queueEntry.canceled ||
            options.signal?.aborted
          ) {
            return {
              turn: predictedTurn,
              spokenAgentIds: [],
              messageIds: [],
              interrupted: true,
              relayHopsUsed: 0,
            }
          }
          return await this.executeSpeakerRetryExclusive(ctrl, sid, runCtx, options)
        } finally {
          ctrl.pendingQueue.delete(queueEntry)
          releaseSelf()
          options.onSettled?.()
        }
      })()
    }

    return this.executeSpeakerRetryExclusive(ctrl, sid, runCtx, options)
  }

  private async executeSpeakerRetryExclusive(
    ctrl: ActiveRelayController,
    sid: string,
    runCtx: GroupSessionRunContext,
    options: {
      readonly targetAgentId: string
      readonly triggerText: string
      readonly triggerMessageId?: string
      readonly retryOfMessageId?: string
      readonly historyMessagesOverride?: readonly Message[]
      readonly humanDisplayNameOverride?: string
      readonly humanSpeakerByMessageIdOverride?: ReadonlyMap<string, string>
      readonly hideHumanIdentityOverride?: boolean
      readonly humanBioOverride?: string | null
      readonly userPersonaIdOverride?: string | null
      readonly topicOverride?: string
      readonly validateSpeakerBeforeRun?: () => void
      readonly onRetryMessageCommitted?: () => void
      readonly onRetryErrorEmitted?: () => void
      readonly liveAgent?: Agent
      readonly signal?: AbortSignal
      readonly externalTurn?: ExternalTurnOwnership
    },
  ): Promise<RunGroupTurnResult> {
    const externalTurn = options.externalTurn
    const upstreamSignal = externalTurn?.signal ?? options.signal
    const myRunId = this.nextRunId++
    const abortController = new AbortController()

    const onExternalAbort = (): void => {
      ctrl.queuedAgentIds = []
      ctrl.remainingRelayHops = 0
      ctrl.interruptedByUser = true
      ctrl.cancelQueuedOnly = true
      if (!abortController.signal.aborted) {
        abortController.abort(upstreamSignal?.reason ?? { kind: 'user' })
      }
      this.emitRelayPhase(sid)
    }

    if (upstreamSignal) {
      if (upstreamSignal.aborted) {
        onExternalAbort()
      } else {
        upstreamSignal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }

    const turn = externalTurn ? externalTurn.turn : computeNextTurnNumber(runCtx.session)
    ctrl.runId = myRunId
    ctrl.abortController = abortController
    ctrl.cancelQueuedOnly = upstreamSignal?.aborted ?? false
    ctrl.interruptedByUser = upstreamSignal?.aborted ?? false
    ctrl.queuedAgentIds = []
    ctrl.remainingRelayHops = 0
    ctrl.currentRelayHop = 0
    ctrl.phase = 'idle'
    ctrl.thinkingAgentId = null
    ctrl.activeSpeakerName = null
    ctrl.activeAttemptId = null
    ctrl.activeTurn = turn

    const liveAgent = options.liveAgent ?? externalTurn?.agent ?? this.deps.resolveLiveAgent?.(sid)
    const spokenAgentIds: string[] = []
    const messageIds: string[] = []
    let relayHopsUsed = 0

    const runWork = async (): Promise<void> => {
      let turnStarted = false
      let turnEndedReason:
        | { kind: 'completed' }
        | { kind: 'aborted'; reason: { kind: 'user' } }
        | { kind: 'error'; error: { message: string; code: string } } = { kind: 'completed' }

      try {
        if (ctrl.runId !== myRunId || ctrl.cancelQueuedOnly || abortController.signal.aborted) {
          turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
          return
        }

        // A-P1-06 / A-P1-05: Validate real partner profile & membership inside the guarded `try/finally`
        // BEFORE opening a turn, resolving a fallback model, or touching private memory.
        options.validateSpeakerBeforeRun?.()

        const liveIds = runCtx.getLiveMemberAgentIds?.() ?? runCtx.memberAgentIds
        const roster = this.deps.getRosterMembers(liveIds)
        const speaker = roster.find(m => m.agentId === options.targetAgentId)
        if (!speaker) {
          throw new Error(`Target member "${options.targetAgentId}" is not in the group roster`)
        }

        const resolveHumanDisplayName = (): string =>
          runCtx.getLiveHumanDisplayName?.().trim() || this.deps.getHumanDisplayName()

        if (!externalTurn) {
          runCtx.session.append('turn/start', { turn })
          turnStarted = true
        }

        if (ctrl.runId !== myRunId || ctrl.cancelQueuedOnly || abortController.signal.aborted) {
          turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
          return
        }

        relayHopsUsed = 1
        const step = externalTurn?.startStep ?? 1
        ctrl.currentRelayHop = 1
        ctrl.thinkingAgentId = speaker.agentId
        ctrl.activeSpeakerName = speaker.displayName
        ctrl.phase = 'thinking'
        ctrl.activeAttemptId = null
        ctrl.remainingRelayHops = 0
        this.emitRelayPhase(sid)

        const route = this.deps.resolveModelForMember(speaker)
        if (!route) {
          const missingRouteErr = new Error(
            `No provider/model available for group member "${speaker.agentId}"`,
          )
          this.deps.onError('group-chat:resolve-model', missingRouteErr)
          const failureInfo = {
            code: 'APSIS_GROUP_NO_MODEL',
            message: missingRouteErr.message,
          }
          this.deps.onRoomStreamEvent?.(sid, {
            type: 'error',
            sessionId: sid,
            code: failureInfo.code,
            message: failureInfo.message,
            agentId: speaker.agentId,
            ...(options.retryOfMessageId ? { retryOfMessageId: options.retryOfMessageId } : {}),
          })
          options.onRetryErrorEmitted?.()
          const failedResult = this.appendVisibleSpeakerFailure({
            runCtx,
            speaker,
            turn,
            step,
            relayHop: 1,
            failure: failureInfo,
            ...(options.retryOfMessageId ? { retryOfMessageId: options.retryOfMessageId } : {}),
            ...(options.triggerMessageId ? { triggerMessageId: options.triggerMessageId } : {}),
            effectiveHumanIdentity: this.resolveEffectiveHumanIdentitySnapshot(
              runCtx,
              options.humanDisplayNameOverride ?? resolveHumanDisplayName(),
              options,
            ),
            effectiveTopic:
              options.topicOverride !== undefined
                ? options.topicOverride.trim()
                : ((runCtx.getLiveTopic ? runCtx.getLiveTopic() : runCtx.topic)?.trim() ?? ''),
          })
          ctrl.thinkingAgentId = null
          ctrl.activeSpeakerName = null
          ctrl.activeAttemptId = null
          ctrl.phase = 'idle'
          options.onRetryMessageCommitted?.()
          this.deps.onSpeakerMessageCommitted(sid, failedResult.speakerRecord, failedResult.meta)
          this.emitRelayPhase(sid)
          throw missingRouteErr
        }

        const outcome = await this.executeSpeakerStep({
          ctrl,
          runCtx,
          speaker,
          roster,
          route,
          turn,
          step,
          relayHop: 1,
          latestTriggerText: options.triggerText,
          ...(options.triggerMessageId ? { triggerMessageId: options.triggerMessageId } : {}),
          preferTriggerTextForRecall: true,
          humanDisplayName: options.humanDisplayNameOverride ?? resolveHumanDisplayName(),
          signal: abortController.signal,
          ...(options.retryOfMessageId ? { retryOfMessageId: options.retryOfMessageId } : {}),
          ...(options.historyMessagesOverride !== undefined
            ? { historyMessagesOverride: options.historyMessagesOverride }
            : {}),
          ...(options.humanDisplayNameOverride !== undefined
            ? { humanDisplayNameOverride: options.humanDisplayNameOverride }
            : {}),
          ...(options.humanSpeakerByMessageIdOverride !== undefined
            ? { humanSpeakerByMessageIdOverride: options.humanSpeakerByMessageIdOverride }
            : {}),
          ...(options.hideHumanIdentityOverride !== undefined
            ? { hideHumanIdentityOverride: options.hideHumanIdentityOverride }
            : {}),
          ...(options.humanBioOverride !== undefined
            ? { humanBioOverride: options.humanBioOverride }
            : {}),
          ...(options.userPersonaIdOverride !== undefined
            ? { userPersonaIdOverride: options.userPersonaIdOverride }
            : {}),
          ...(options.topicOverride !== undefined ? { topicOverride: options.topicOverride } : {}),
          ...(options.onRetryErrorEmitted
            ? { onErrorEventEmitted: options.onRetryErrorEmitted }
            : {}),
          ...(liveAgent ? { liveAgent } : {}),
        })

        ctrl.thinkingAgentId = null
        ctrl.activeSpeakerName = null
        ctrl.activeAttemptId = null
        ctrl.phase = 'idle'

        if (outcome.status === 'spoken') {
          spokenAgentIds.push(speaker.agentId)
          messageIds.push(outcome.messageId)
          ctrl.lastSpeakerAgentId = speaker.agentId
          options.onRetryMessageCommitted?.()
          this.deps.onSpeakerMessageCommitted(sid, outcome.speakerRecord, outcome.meta)
        } else if (outcome.status === 'aborted') {
          if (outcome.speakerRecord) {
            options.onRetryMessageCommitted?.()
            this.deps.onSpeakerMessageCommitted(sid, outcome.speakerRecord, outcome.meta)
          }
          turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
        } else if (outcome.status === 'failed') {
          options.onRetryMessageCommitted?.()
          this.deps.onSpeakerMessageCommitted(sid, outcome.speakerRecord, outcome.meta)
          throw outcome.error
        }

        this.emitRelayPhase(sid)
      } catch (err) {
        if (abortController.signal.aborted || isAbortLikeError(err)) {
          turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
        } else {
          const { failure } = normalizeFailure(err)
          this.deps.onError('group-chat:retry-speaker', err)
          turnEndedReason = {
            kind: 'error',
            error: {
              message: failure.message,
              code: failure.code,
            },
          }
          throw err
        }
      } finally {
        if (upstreamSignal) {
          upstreamSignal.removeEventListener('abort', onExternalAbort)
        }
        if (!externalTurn && turnStarted) {
          try {
            runCtx.session.append('turn/end', { turn, reason: turnEndedReason })
          } catch {
            // Best-effort durable close
          }
        }
        if (ctrl.runId === myRunId) {
          ctrl.phase = ctrl.compactingManually ? 'compacting' : 'idle'
          ctrl.thinkingAgentId = null
          ctrl.activeSpeakerName = null
          ctrl.activeAttemptId = null
          ctrl.queuedAgentIds = []
          ctrl.remainingRelayHops = 0
          ctrl.abortController = null
          ctrl.activePromise = null
          this.emitRelayPhase(sid)
        }
      }
    }

    const active = runWork()
    ctrl.activePromise = active
    try {
      await active
    } finally {
      if (ctrl.activePromise === active) {
        ctrl.activePromise = null
      }
    }

    return {
      turn,
      spokenAgentIds,
      messageIds,
      interrupted: ctrl.interruptedByUser || abortController.signal.aborted,
      relayHopsUsed,
    }
  }

  private resolveEffectiveHumanIdentitySnapshot(
    runCtx: GroupSessionRunContext,
    fallbackDisplayName: string,
    overrides?: {
      readonly humanDisplayNameOverride?: string
      readonly hideHumanIdentityOverride?: boolean
      readonly humanBioOverride?: string | null
      readonly userPersonaIdOverride?: string | null
    },
  ): GroupEffectiveHumanIdentitySnapshot {
    const hideHumanIdentity =
      overrides?.hideHumanIdentityOverride !== undefined
        ? overrides.hideHumanIdentityOverride
        : Boolean(
            runCtx.getLiveHideHumanIdentity
              ? runCtx.getLiveHideHumanIdentity()
              : runCtx.hideHumanIdentity,
          )
    const displayName =
      overrides?.humanDisplayNameOverride !== undefined
        ? overrides.humanDisplayNameOverride.trim() || 'User'
        : runCtx.getLiveHumanDisplayName?.().trim() || fallbackDisplayName.trim() || 'User'
    const rawBio =
      overrides?.humanBioOverride !== undefined
        ? overrides.humanBioOverride
        : runCtx.getLiveHumanBio
          ? runCtx.getLiveHumanBio()
          : runCtx.humanBio
    const rawPersonaId =
      overrides?.userPersonaIdOverride !== undefined
        ? overrides.userPersonaIdOverride
        : runCtx.getLiveUserPersonaId
          ? runCtx.getLiveUserPersonaId()
          : runCtx.userPersonaId
    return {
      displayName,
      bio: rawBio?.trim() || null,
      personaId: rawPersonaId?.trim() || null,
      hideHumanIdentity,
    }
  }

  private appendVisibleSpeakerFailure(input: {
    readonly runCtx: GroupSessionRunContext
    readonly speaker: GroupMemberInfo
    readonly turn: number
    readonly step: number
    readonly relayHop: number
    readonly provider?: string
    readonly model?: string
    readonly failure: { readonly code: string; readonly message: string }
    readonly retryOfMessageId?: string
    readonly triggerMessageId?: string
    readonly effectiveHumanIdentity?: GroupEffectiveHumanIdentitySnapshot
    readonly effectiveTopic?: string
    readonly live?: GroupAssistantStreamAttempt
  }): { readonly speakerRecord: GroupTurnSpeakerEnvelope; readonly meta: CommittedSpeakerMessageMeta } {
    const {
      runCtx,
      speaker,
      turn,
      step,
      relayHop,
      provider,
      model,
      failure,
      retryOfMessageId,
      triggerMessageId,
      effectiveHumanIdentity,
      effectiveTopic,
      live,
    } = input
    // Store an empty-content assistant settlement paired with structured `speaker.error` metadata
    // instead of injecting an internal English placeholder string into normal prose or falsely
    // marking execution failures as user-aborted (`interrupted: true`).
    const assistantMsg = createAssistantMessage({
      content: [],
      source: {
        provider: provider ?? 'group-chat',
        model: model ?? 'unavailable',
      },
    })

    let committedSeq = 0
    let committedTime = Date.now()
    const appendMsg = (): SessionSeq => {
      const ev = runCtx.session.append(
        'assistant/message',
        {
          turn,
          step,
          message: assistantMsg,
          stream: live ? live.stream : [],
          ...(live?.usage === undefined ? {} : { usage: live.usage }),
        },
        { surfaceOp: 'append' },
      )
      committedSeq = Number(ev.seq)
      committedTime = ev.time
      return ev.seq
    }

    if (live && live.hasStarted && !live.ended) {
      live.settle('assistant/message', appendMsg)
    } else {
      appendMsg()
    }

    const speakerRecord: GroupTurnSpeakerEnvelope = {
      turn,
      messageId: String(assistantMsg.id),
      agentId: speaker.agentId,
      displayName: speaker.displayName,
      relayHop,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      error: failure,
      ...(retryOfMessageId ? { retryOfMessageId } : {}),
      ...(triggerMessageId ? { triggerMessageId } : {}),
      ...(effectiveHumanIdentity ? { effectiveHumanIdentity } : {}),
      ...(effectiveTopic !== undefined ? { effectiveTopic } : {}),
    }
    appendPluginRecord(runCtx.session, 'plugin:apsis-group-chat/turn-speaker', speakerRecord)
    runCtx.speakerByMessageId.set(String(assistantMsg.id), {
      agentId: speaker.agentId,
      displayName: speaker.displayName,
      failed: true,
    })
    return {
      speakerRecord,
      meta: {
        seq: committedSeq,
        createdAt: committedTime,
        message: assistantMsg,
      },
    }
  }

  private async resolveModelInfoSafe(
    provider: string,
    model: string,
    signal: AbortSignal,
  ): Promise<LlmResolvedModelInfo | undefined> {
    const llm = this.deps.getLlm() as LlmRuntime & {
      resolveModelInfo?: (
        provider: string,
        model: string,
        signal?: AbortSignal,
      ) => Promise<LlmResolvedModelInfo>
    }
    if (typeof llm.resolveModelInfo !== 'function') return undefined
    try {
      return await llm.resolveModelInfo(provider, model, signal)
    } catch {
      return undefined
    }
  }

  private async executeSpeakerStep(input: {
    readonly ctrl: ActiveRelayController
    readonly runCtx: GroupSessionRunContext
    readonly speaker: GroupMemberInfo
    readonly roster: readonly GroupMemberInfo[]
    readonly route: { readonly provider: string; readonly model: string }
    readonly turn: number
    readonly step: number
    readonly relayHop: number
    readonly latestTriggerText: string
    readonly triggerMessageId?: string
    readonly preferTriggerTextForRecall?: boolean
    readonly humanDisplayName: string
    readonly signal: AbortSignal
    readonly retryOfMessageId?: string
    readonly historyMessagesOverride?: readonly Message[]
    readonly humanDisplayNameOverride?: string
    readonly humanSpeakerByMessageIdOverride?: ReadonlyMap<string, string>
    readonly hideHumanIdentityOverride?: boolean
    readonly humanBioOverride?: string | null
    readonly userPersonaIdOverride?: string | null
    readonly topicOverride?: string
    readonly onErrorEventEmitted?: () => void
    readonly liveAgent?: Agent
  }): Promise<SpeakerStepOutcome> {
    const {
      ctrl,
      runCtx,
      speaker,
      roster,
      route,
      turn,
      step,
      relayHop,
      signal,
      retryOfMessageId,
      liveAgent,
    } = input
    const sid = String(runCtx.session.id).replace(/^s_/, '')

    const personaPrompt = this.deps.readPersonaPrompt(speaker.agentId)
    const memorySvc = this.deps.getOptionalMemory()
    let frozenMemoryPrompt = ''
    let turnRecallMsg: UserMessage | null = null
    let recallBadges: readonly GroupRecallSummaryBadge[] = []
    let rawRecalledHits: readonly {
      readonly itemId: string
      readonly textPreview?: string
      readonly text?: string
      readonly sinceDate?: string
      readonly sourceKind?: string
      readonly category?: string
    }[] = []
    const isGroupSharedFactsAllowed = (): boolean =>
      this.deps.getSharePublicFactsInGroup() &&
      (memorySvc?.isSharePublicFactsEnabled ? memorySvc.isSharePublicFactsEnabled() : true)

    const applyLiveGroupMemoryPolicy = (): void => {
      if (!memorySvc) return
      const liveMemoryAllowed =
        !memorySvc.isDisposed &&
        memorySvc.isMemoryEnabled?.() !== false &&
        runCtx.memoryMode !== 'incognito' &&
        (memorySvc.getSessionMode?.(runCtx.session) ?? 'readonly') !== 'incognito'
      if (!liveMemoryAllowed) {
        frozenMemoryPrompt = ''
        turnRecallMsg = null
        recallBadges = []
        return
      }
      const liveIncludeShared = isGroupSharedFactsAllowed()
      if (!liveIncludeShared) {
        try {
          frozenMemoryPrompt =
            memorySvc.buildFrozenMemoryForAgent?.(speaker.agentId, {
              sessionId: sid,
              includeShared: false,
              includeUsageGuide: false,
              sessionMode: 'readonly',
            }) ?? ''
        } catch (err) {
          this.deps.onError('group-chat:frozen-memory', err)
          frozenMemoryPrompt = ''
        }
      }
      const eligibleHits = liveIncludeShared
        ? rawRecalledHits
        : rawRecalledHits.filter(h => h.category !== 'shared_facts')
      if (eligibleHits.length > 0) {
        const built = buildSpeakerPrivateRecallMessage(speaker.agentId, eligibleHits)
        if (built) {
          turnRecallMsg = built.message
          recallBadges = built.badges
        } else {
          turnRecallMsg = null
          recallBadges = []
        }
      } else {
        turnRecallMsg = null
        recallBadges = []
      }
    }

    if (memorySvc && !memorySvc.isDisposed && memorySvc.isMemoryEnabled?.() !== false) {
      const memMode =
        runCtx.memoryMode === 'incognito'
          ? 'incognito'
          : (memorySvc.getSessionMode?.(runCtx.session) ?? 'readonly')
      if (memMode !== 'incognito') {
        const includeShared = isGroupSharedFactsAllowed()
        try {
          frozenMemoryPrompt =
            memorySvc.buildFrozenMemoryForAgent?.(speaker.agentId, {
              sessionId: sid,
              includeShared,
              includeUsageGuide: false,
              sessionMode: 'readonly',
            }) ?? ''
        } catch (err) {
          this.deps.onError('group-chat:frozen-memory', err)
        }

        if (this.deps.getEnablePerTurnMemoryRecall() && memorySvc.searchMemory) {
          const recent = buildRecentTranscript(
            runCtx.session,
            runCtx.speakerByMessageId,
            input.humanDisplayName,
            runCtx.humanSpeakerByMessageId,
          )
          const rawQuery =
            input.preferTriggerTextForRecall && input.latestTriggerText.trim().length > 0
              ? input.latestTriggerText
              : (recent.at(-1)?.text ?? input.latestTriggerText)
          // Strip `@agentId` / `@displayName` / `@all` routing prefixes so mention tokens
          // never dilute FTS5 recall coverage inside `@apsis-ai/memory`.
          let cleanedQuery = rawQuery.replace(/@(?:all|everyone|全体成员|全体)/gi, ' ')
          for (const member of roster) {
            const escapedId = member.agentId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            cleanedQuery = cleanedQuery.replace(new RegExp(`@${escapedId}\\b`, 'gi'), ' ')
            const cleanName = member.displayName.trim()
            if (cleanName) {
              const escapedName = cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
              cleanedQuery = cleanedQuery.replace(new RegExp(`@${escapedName}`, 'gi'), ' ')
            }
          }
          const latestQuery = cleanedQuery.replace(/\s+/g, ' ').trim()
          if (latestQuery.length > 0) {
            ctrl.phase = 'recalling'
            this.emitRelayPhase(sid)
            try {
              const outcome = await memorySvc.searchMemory({
                query: latestQuery,
                agentId: speaker.agentId,
                sessionId: sid,
                includeShared,
                limit: 3,
                maxTokens: 600,
                allowDownloadWait: false,
                timeoutMs: 800,
              })
              rawRecalledHits = outcome.hits
            } catch (err) {
              this.deps.onError('group-chat:turn-recall', err)
            } finally {
              if (!signal.aborted && ctrl.thinkingAgentId === speaker.agentId) {
                ctrl.phase = 'thinking'
                this.emitRelayPhase(sid)
              }
            }
          }
        }
      }

      // Revalidate memory/sharing/incognito eligibility AFTER async recall (`P1-03`)!
      applyLiveGroupMemoryPolicy()
    }

    if (signal.aborted) return { status: 'aborted' }

    // Resolve member model capabilities (inputModalities for G-P2-02, contextWindow for G-P1-03)
    const modelLookupRevision = this.deps.beginModelInfoLookup?.(route)
    const modelInfo = await this.resolveModelInfoSafe(route.provider, route.model, signal)
    if (signal.aborted) return { status: 'aborted' }
    if (modelInfo) {
      this.deps.onModelInfoResolved?.(route, modelInfo, modelLookupRevision)
    }

    // Final eligibility revalidation right before speaker projection in case settings toggled during `resolveModelInfoSafe` (`P1-03`)!
    applyLiveGroupMemoryPolicy()

    let frozenHumanIdentity = this.resolveEffectiveHumanIdentitySnapshot(
      runCtx,
      input.humanDisplayName,
      input,
    )
    let frozenTopic =
      input.topicOverride !== undefined
        ? input.topicOverride.trim()
        : ((runCtx.getLiveTopic ? runCtx.getLiveTopic() : runCtx.topic)?.trim() ?? '')

    const buildProjected = (): ProjectedSpeakerRequest => {
      frozenHumanIdentity = this.resolveEffectiveHumanIdentitySnapshot(
        runCtx,
        input.humanDisplayName,
        input,
      )
      frozenTopic =
        input.topicOverride !== undefined
          ? input.topicOverride.trim()
          : ((runCtx.getLiveTopic ? runCtx.getLiveTopic() : runCtx.topic)?.trim() ?? '')
      const effectiveHumanSpeakers =
        input.humanSpeakerByMessageIdOverride ?? runCtx.humanSpeakerByMessageId
      return projectMessagesForSpeaker({
        speaker: {
          agentId: speaker.agentId,
          displayName: speaker.displayName,
          provider: route.provider,
          model: route.model,
          media: this.deps.mediaCapabilities?.(route.provider, route.model),
          ...(modelInfo?.inputModalities !== undefined
            ? { inputModalities: modelInfo.inputModalities }
            : {}),
        },
        roster,
        speakerPersonaPrompt: personaPrompt,
        speakerFrozenMemoryPrompt: frozenMemoryPrompt,
        historyMessages: input.historyMessagesOverride ?? runCtx.session.deriveMessages(),
        speakerByMessageId: runCtx.speakerByMessageId,
        ...(effectiveHumanSpeakers ? { humanSpeakerByMessageId: effectiveHumanSpeakers } : {}),
        speakerTurnRecallMessage: turnRecallMsg,
        humanDisplayName: frozenHumanIdentity.displayName,
        ...(frozenHumanIdentity.hideHumanIdentity ? { hideHumanIdentity: true } : {}),
        groupId: runCtx.groupId,
        ...(frozenTopic ? { roomTopic: frozenTopic } : {}),
        ...(frozenHumanIdentity.bio ? { humanBio: frozenHumanIdentity.bio } : {}),
        ...(frozenHumanIdentity.personaId ? { userPersonaId: frozenHumanIdentity.personaId } : {}),
        ...(this.deps.resolveFileBlock ? { resolveFileBlock: this.deps.resolveFileBlock } : {}),
      })
    }

    let projected = buildProjected()

    // G-P1-03 + W-09: Resolve effective output reservation shared by BOTH proactive compaction
    // budgeting and the outbound `stream()` request (never truncating a real `< contextWindow`
    // `defaultMaxTokens` below what `stream()` reserves, while clamping oversized `>= contextWindow`
    // adapter defaults identically on both sides).
    const contextWindow = modelInfo?.context?.contextWindow
    let outboundMaxTokensOverride: number | undefined
    let effectiveReservedOutput = 0
    if (
      typeof contextWindow === 'number' &&
      Number.isFinite(contextWindow) &&
      contextWindow > 0
    ) {
      const defaultMax = modelInfo?.defaultMaxTokens
      if (typeof defaultMax === 'number' && Number.isFinite(defaultMax) && defaultMax > 0) {
        if (defaultMax >= contextWindow) {
          const clampedOut = Math.max(1, Math.floor(contextWindow * 0.25))
          effectiveReservedOutput = clampedOut
          outboundMaxTokensOverride = clampedOut
        } else {
          effectiveReservedOutput = defaultMax
        }
      } else {
        effectiveReservedOutput = Math.min(4096, Math.floor(contextWindow * 0.2))
      }
    }

    if (
      input.historyMessagesOverride === undefined &&
      typeof contextWindow === 'number' &&
      Number.isFinite(contextWindow) &&
      contextWindow > 0 &&
      this.deps.autoCompactSession
    ) {
      const rawRatio = this.deps.getAutoCompactionThresholdRatio?.()
      const thresholdRatio =
        typeof rawRatio === 'number' && Number.isFinite(rawRatio)
          ? Math.max(0.15, Math.min(0.85, rawRatio))
          : 0.3
      const messageBudget = Math.max(1, contextWindow - effectiveReservedOutput)
      const thresholdTokens = Math.max(
        128,
        Math.floor(Math.min(contextWindow * thresholdRatio, messageBudget)),
      )
      const estimatedTokens = estimateProjectedRequestTokens(projected.system, projected.messages)
      if (estimatedTokens >= thresholdTokens) {
        ctrl.phase = 'compacting'
        this.emitRelayPhase(sid)
        try {
          await this.deps.autoCompactSession({
            runCtx,
            turn,
            keepRecentMessages: 4,
            signal,
          })
          if (signal.aborted) return { status: 'aborted' }
        } catch (err) {
          if (signal.aborted) return { status: 'aborted' }
          this.deps.onError('group-chat:auto-compact', err)
        } finally {
          if (!signal.aborted && ctrl.thinkingAgentId === speaker.agentId) {
            ctrl.phase = 'thinking'
            this.emitRelayPhase(sid)
          }
        }
        // Always revalidate live memory/sharing permissions and rebuild projection after any
        // proactive compaction await (even if compaction returned `false` or threw) (`R5-P1-02`).
        applyLiveGroupMemoryPolicy()
        projected = buildProjected()
      }
    }

    this.deps.onSpeakerRequestBuilt?.({
      sessionId: sid,
      speaker,
      relayHop,
      request: projected,
      ...(input.historyMessagesOverride !== undefined ? { isHistoricalRetry: true } : {}),
    })

    runCtx.session.append('step/start', { turn, step })

    const emitFrame =
      liveAgent && this.deps.emitAssistantStreamFrame
        ? (frame: AssistantStreamFrame): void => {
            this.deps.emitAssistantStreamFrame?.(liveAgent, frame)
          }
        : undefined

    let overflowRetried = false
    try {
      while (true) {
        const live = new GroupAssistantStreamAttempt(
          runCtx.session.id,
          ++ctrl.attemptCounter,
          () => ++ctrl.streamRevision,
          turn,
          step,
          emitFrame,
        )
        const attemptIdStr = String(live.attemptId)
        ctrl.activeAttemptId = attemptIdStr
        ctrl.phase = 'thinking'
        this.emitRelayPhase(sid)

        let roomStreamStarted = false
        let roomStreamEnded = false
        const emitRoomStreamStart = (): void => {
          if (roomStreamStarted) return
          roomStreamStarted = true
          this.deps.onRoomStreamEvent?.(sid, {
            type: 'stream_start',
            sessionId: sid,
            attemptId: attemptIdStr,
            agentId: speaker.agentId,
            displayName: speaker.displayName,
            ...(speaker.accentColor ? { accentColor: speaker.accentColor } : {}),
            ...(speaker.avatar ? { avatar: speaker.avatar } : {}),
            relayHop,
          })
        }
        const emitRoomStreamEnd = (interrupted?: boolean): void => {
          if (!roomStreamStarted || roomStreamEnded) return
          roomStreamEnded = true
          this.deps.onRoomStreamEvent?.(sid, {
            type: 'stream_end',
            sessionId: sid,
            attemptId: attemptIdStr,
            agentId: speaker.agentId,
            ...(interrupted ? { interrupted: true } : {}),
          })
        }

        let abortedMidStream = false
        let thrownError: unknown = null

        try {
          const llmOptions: GenerateOptions = {
            provider: projected.provider,
            model: projected.model,
            system: projected.system,
            messages: [...projected.messages],
            ...(outboundMaxTokensOverride !== undefined
              ? { maxTokens: outboundMaxTokensOverride }
              : {}),
            sessionId: runCtx.session.id,
            signal,
          }

          const stream: AsyncIterable<StreamChunk> = this.deps.getLlm().stream(llmOptions)
          if (signal.aborted) {
            return { status: 'aborted' }
          }
          live.start()
          emitRoomStreamStart()
          for await (const chunk of stream) {
            if (signal.aborted) {
              abortedMidStream = true
              break
            }
            live.push(chunk)
            if (chunk.type === 'text-delta' && chunk.text) {
              if (ctrl.phase !== 'speaking') {
                ctrl.phase = 'speaking'
                this.emitRelayPhase(sid)
              }
              this.deps.onRoomStreamEvent?.(sid, {
                type: 'stream_delta',
                sessionId: sid,
                attemptId: attemptIdStr,
                agentId: speaker.agentId,
                deltaText: chunk.text,
              })
            } else if (chunk.type === 'reasoning-delta' && chunk.text) {
              this.deps.onRoomStreamEvent?.(sid, {
                type: 'stream_delta',
                sessionId: sid,
                attemptId: attemptIdStr,
                agentId: speaker.agentId,
                deltaReasoning: chunk.text,
              })
            }
          }
        } catch (err) {
          if (signal.aborted) {
            abortedMidStream = true
          } else {
            thrownError = err
          }
        }

        // 1. Handle user/external abort cleanly (matching DSH agent-loop settlement)
        if (abortedMidStream || signal.aborted) {
          emitRoomStreamEnd(true)
          const partialBlocks = live.interruptedBlocks()
          if (partialBlocks.length > 0) {
            const assistantMsg = createAssistantMessage({
              content: partialBlocks,
              source: {
                provider: projected.provider,
                model: projected.model,
                ...(live.replayState === undefined ? {} : { replayState: live.replayState }),
              },
            })
            let committedSeq = 0
            let committedTime = Date.now()
            live.settle('assistant/message', () => {
              const ev = runCtx.session.append(
                'assistant/message',
                {
                  turn,
                  step,
                  message: assistantMsg,
                  interrupted: true as const,
                  stream: live.stream,
                  ...(live.usage === undefined ? {} : { usage: live.usage }),
                },
                { surfaceOp: 'append' },
              )
              committedSeq = Number(ev.seq)
              committedTime = ev.time
              return ev.seq
            })
            const speakerRecord: GroupTurnSpeakerEnvelope = {
              turn,
              messageId: String(assistantMsg.id),
              agentId: speaker.agentId,
              displayName: speaker.displayName,
              relayHop,
              provider: projected.provider,
              model: projected.model,
              ...(recallBadges.length > 0 ? { recallSummary: recallBadges } : {}),
              ...(retryOfMessageId ? { retryOfMessageId } : {}),
              ...(input.triggerMessageId ? { triggerMessageId: input.triggerMessageId } : {}),
              effectiveHumanIdentity: frozenHumanIdentity,
              effectiveTopic: frozenTopic,
            }
            appendPluginRecord(runCtx.session, 'plugin:apsis-group-chat/turn-speaker', speakerRecord)
            runCtx.speakerByMessageId.set(String(assistantMsg.id), {
              agentId: speaker.agentId,
              displayName: speaker.displayName,
            })
            return {
              status: 'aborted',
              messageId: String(assistantMsg.id),
              speakerRecord,
              meta: {
                seq: committedSeq,
                createdAt: committedTime,
                message: assistantMsg,
                interrupted: true,
              },
            }
          }
          if (live.hasStarted && !live.ended) {
            live.settle('assistant/attempt', () =>
              runCtx.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
            )
          }
          return { status: 'aborted' }
        }

        // 2. Inspect terminal finish / thrown error (`G-P1-03` explicit failure handling)
        const finish = live.finish
        const terminalFailure: LlmFailure | null =
          thrownError !== null
            ? normalizeFailure(thrownError).failure
            : finish.kind === 'error'
              ? finish.failure
              : finish.kind === 'aborted'
                ? finish.failure
                : null

        if (terminalFailure !== null) {
          if (finish.kind === 'aborted' && signal.aborted) {
            emitRoomStreamEnd(true)
            if (live.hasStarted && !live.ended) {
              live.settle('assistant/attempt', () =>
                runCtx.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
              )
            }
            return { status: 'aborted' }
          }
          emitRoomStreamEnd(false)

          // Reactive context-overflow recovery: run emergency neutral compaction once and retry
          // (skip mutating live room surface when retrying a frozen historical turn boundary).
          if (
            input.historyMessagesOverride === undefined &&
            !overflowRetried &&
            isOverflowFailure(terminalFailure) &&
            this.deps.autoCompactSession
          ) {
            overflowRetried = true
            if (live.hasStarted && !live.ended) {
              live.settle('assistant/attempt', () =>
                runCtx.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
              )
            }
            ctrl.phase = 'compacting'
            this.emitRelayPhase(sid)
            try {
              const compactRes = await this.deps.autoCompactSession({
                runCtx,
                turn,
                keepRecentMessages: 2,
                signal,
              })
              if (signal.aborted) return { status: 'aborted' }
              if (compactRes.compacted) {
                // Revalidate live memory/sharing permissions after overflow compaction before retry (`R5-P1-02`).
                applyLiveGroupMemoryPolicy()
                projected = buildProjected()
                this.deps.onSpeakerRequestBuilt?.({
                  sessionId: sid,
                  speaker,
                  relayHop,
                  request: projected,
                  ...(input.historyMessagesOverride !== undefined
                    ? { isHistoricalRetry: true }
                    : {}),
                })
                continue
              }
            } catch (compactErr) {
              this.deps.onError('group-chat:overflow-compact', compactErr)
            } finally {
              if (!signal.aborted && ctrl.thinkingAgentId === speaker.agentId) {
                ctrl.phase = 'thinking'
                this.emitRelayPhase(sid)
              }
            }
          }

          const failureError =
            thrownError !== null
              ? normalizeFailure(thrownError).error
              : LlmError.fromFailure(terminalFailure)
          this.deps.onError('group-chat:speaker-step', failureError)
          this.deps.onRoomStreamEvent?.(sid, {
            type: 'error',
            sessionId: sid,
            code: terminalFailure.code,
            message: terminalFailure.message,
            agentId: speaker.agentId,
            ...(retryOfMessageId ? { retryOfMessageId } : {}),
          })
          input.onErrorEventEmitted?.()
          const failedResult = this.appendVisibleSpeakerFailure({
            runCtx,
            speaker,
            turn,
            step,
            relayHop,
            provider: projected.provider,
            model: projected.model,
            failure: { code: terminalFailure.code, message: terminalFailure.message },
            ...(retryOfMessageId ? { retryOfMessageId } : {}),
            ...(input.triggerMessageId ? { triggerMessageId: input.triggerMessageId } : {}),
            effectiveHumanIdentity: frozenHumanIdentity,
            effectiveTopic: frozenTopic,
            live,
          })
          return {
            status: 'failed',
            error: failureError,
            failure: terminalFailure,
            messageId: failedResult.speakerRecord.messageId,
            speakerRecord: failedResult.speakerRecord,
            meta: failedResult.meta,
          }
        }

        // 3. Normal completion: assemble blocks & settle live stream
        const blocks = live.blocks()
        const replyText = blocks
          .filter((b): b is Extract<(typeof blocks)[number], { type: 'text' }> => b.type === 'text')
          .map(b => b.text)
          .join('\n')
          .trim()

        if (blocks.length === 0) {
          emitRoomStreamEnd(false)
          const emptyErr = new Error(
            `Model "${projected.provider}/${projected.model}" returned an empty response`,
          )
          this.deps.onError('group-chat:speaker-empty', emptyErr)
          this.deps.onRoomStreamEvent?.(sid, {
            type: 'error',
            sessionId: sid,
            code: 'EMPTY_RESPONSE',
            message: emptyErr.message,
            agentId: speaker.agentId,
            ...(retryOfMessageId ? { retryOfMessageId } : {}),
          })
          input.onErrorEventEmitted?.()
          const failedResult = this.appendVisibleSpeakerFailure({
            runCtx,
            speaker,
            turn,
            step,
            relayHop,
            provider: projected.provider,
            model: projected.model,
            failure: { code: 'EMPTY_RESPONSE', message: emptyErr.message },
            ...(retryOfMessageId ? { retryOfMessageId } : {}),
            ...(input.triggerMessageId ? { triggerMessageId: input.triggerMessageId } : {}),
            effectiveHumanIdentity: frozenHumanIdentity,
            effectiveTopic: frozenTopic,
            live,
          })
          return {
            status: 'failed',
            error: emptyErr,
            failure: { code: 'EMPTY_RESPONSE', message: emptyErr.message },
            messageId: failedResult.speakerRecord.messageId,
            speakerRecord: failedResult.speakerRecord,
            meta: failedResult.meta,
          }
        }

        emitRoomStreamEnd(false)
        const assistantMsg = createAssistantMessage({
          content: blocks,
          source: {
            provider: projected.provider,
            model: projected.model,
            ...(live.replayState === undefined ? {} : { replayState: live.replayState }),
          },
        })

        let committedSeq = 0
        let committedTime = Date.now()
        live.settle('assistant/message', () => {
          const ev = runCtx.session.append(
            'assistant/message',
            {
              turn,
              step,
              message: assistantMsg,
              stream: live.stream,
              ...(live.usage === undefined ? {} : { usage: live.usage }),
            },
            { surfaceOp: 'append' },
          )
          committedSeq = Number(ev.seq)
          committedTime = ev.time
          return ev.seq
        })

        const speakerRecord: GroupTurnSpeakerEnvelope = {
          turn,
          messageId: String(assistantMsg.id),
          agentId: speaker.agentId,
          displayName: speaker.displayName,
          relayHop,
          provider: projected.provider,
          model: projected.model,
          ...(recallBadges.length > 0 ? { recallSummary: recallBadges } : {}),
          ...(retryOfMessageId ? { retryOfMessageId } : {}),
          ...(input.triggerMessageId ? { triggerMessageId: input.triggerMessageId } : {}),
          effectiveHumanIdentity: frozenHumanIdentity,
          effectiveTopic: frozenTopic,
        }

        appendPluginRecord(runCtx.session, 'plugin:apsis-group-chat/turn-speaker', speakerRecord)
        runCtx.speakerByMessageId.set(String(assistantMsg.id), {
          agentId: speaker.agentId,
          displayName: speaker.displayName,
        })

        return {
          status: 'spoken',
          messageId: String(assistantMsg.id),
          replyText,
          speakerRecord,
          meta: {
            seq: committedSeq,
            createdAt: committedTime,
            message: assistantMsg,
          },
        }
      }
    } finally {
      try {
        runCtx.session.append('step/end', { turn, step })
      } catch {
        // Best-effort step close if session was detached/disposed mid-step (`D3-13`)
      }
    }
  }
}
