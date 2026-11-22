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
import {
  appendPluginRecord,
  type Session,
  type SessionId,
  type SessionSeq,
} from '@deepseek-ai/dsh-session'
import { estimateProjectedRequestTokens } from './compaction.js'
import {
  projectMessagesForSpeaker,
  type HistoricalSpeakerAttribution,
  type ProjectedSpeakerRequest,
} from './projection.js'
import {
  selectNextGroupSpeakers,
  type JudgeRouterInvoker,
  type RecentGroupUtterance,
} from './router.js'
import type {
  GroupMemberInfo,
  GroupRecallSummaryBadge,
  GroupRelayLiveState,
  GroupRoutingMode,
  GroupTurnSpeakerEnvelope,
} from './types.js'

/** Loose optional interface for `@apsis-ai/memory` — strictly non-binding (`required: false`). */
export interface OptionalGroupMemoryProvider {
  readonly isDisposed?: boolean
  isMemoryEnabled?(): boolean
  getSessionMode?(sessionOrId: Session | string): 'write' | 'readonly' | 'incognito'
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
}

/** Dependencies injected into `GroupOrchestrator` for clean runtime & testability. */
export interface GroupOrchestratorDeps {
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
    readonly keepRecentMessages?: number
    readonly signal: AbortSignal
  }) => Promise<{ readonly compacted: boolean }>
  readonly onRelayStateChange: (sessionId: string) => void
  readonly onSpeakerMessageCommitted: (sessionId: string, record: GroupTurnSpeakerEnvelope) => void
  readonly onSpeakerRequestBuilt?: (info: {
    readonly sessionId: string
    readonly speaker: GroupMemberInfo
    readonly relayHop: number
    readonly request: ProjectedSpeakerRequest
  }) => void
  readonly onError: (where: string, err: unknown) => void
}

export interface GroupSessionRunContext {
  readonly session: Session
  readonly groupId: string
  readonly memberAgentIds: readonly string[]
  readonly maxRelayHops: number
  readonly routingMode: GroupRoutingMode
  readonly speakerByMessageId: Map<string, HistoricalSpeakerAttribution>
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
  thinkingAgentId: string | null
  activeAttemptId: string | null
  queuedAgentIds: string[]
  remainingRelayHops: number
  interruptedByUser: boolean
  activeTurn: number
  currentRelayHop: number
  lastSpeakerAgentId: string | null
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
    thinkingAgentId: null,
    activeAttemptId: null,
    queuedAgentIds: [],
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

function buildSpeakerPrivateRecallMessage(
  agentId: string,
  hits: readonly {
    readonly itemId: string
    readonly textPreview?: string
    readonly text?: string
    readonly sinceDate?: string
    readonly sourceKind?: string
  }[],
): { readonly message: UserMessage; readonly badges: readonly GroupRecallSummaryBadge[] } | null {
  if (hits.length === 0) return null
  const lines: string[] = []
  const badges: GroupRecallSummaryBadge[] = []
  const itemIds: string[] = []
  for (const h of hits) {
    const snippet = (h.textPreview ?? h.text ?? '').trim()
    if (!snippet) continue
    const datePart = h.sinceDate ? ` [${h.sinceDate}]` : ''
    lines.push(`- (${h.itemId}${datePart}) ${snippet}`)
    itemIds.push(h.itemId)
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

function buildRecentTranscript(
  session: Session,
  speakerByMessageId: ReadonlyMap<string, HistoricalSpeakerAttribution>,
  humanDisplayName: string,
): RecentGroupUtterance[] {
  const out: RecentGroupUtterance[] = []
  for (const msg of session.deriveMessages()) {
    if (msg.role === 'user') {
      const kind = (msg.source as { kind?: string } | undefined)?.kind
      if (
        kind === 'apsis:memory-recall' ||
        kind === 'runtime-context' ||
        kind === 'tool-registry' ||
        kind === 'skill-catalog'
      ) {
        continue
      }
      const text = extractPlainText(msg)
      if (!text) continue
      out.push({
        speakerLabel: kind === 'compact-checkpoint' ? '[Summary]' : `[${humanDisplayName}]`,
        agentId: null,
        text,
      })
    } else if (msg.role === 'assistant') {
      const author = speakerByMessageId.get(String(msg.id))
      if (author?.failed) continue
      const text = extractPlainText(msg)
      if (!text) continue
      out.push({
        speakerLabel: author ? `[${author.displayName} (@${author.agentId})]` : '[Assistant]',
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
  const message = err instanceof Error ? err.message : String(err)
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
    }
  | {
      readonly status: 'aborted'
      readonly messageId?: string
      readonly speakerRecord?: GroupTurnSpeakerEnvelope
    }
  | {
      readonly status: 'failed'
      readonly error: Error
      readonly failure: LlmFailure
      readonly messageId: string
      readonly speakerRecord: GroupTurnSpeakerEnvelope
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
        thinkingAgentId: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: 0,
        interruptedByUser: false,
        activeTurn: 0,
        currentRelayHop: 0,
        lastSpeakerAgentId: null,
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

  getRelayState(sessionId: string): GroupRelayLiveState {
    const ctrl = this.controllers.get(sessionId.replace(/^s_/, ''))
    if (!ctrl) return defaultRelayState()
    return {
      thinkingAgentId: ctrl.thinkingAgentId,
      activeAttemptId: ctrl.activeAttemptId,
      queuedAgentIds: [...ctrl.queuedAgentIds],
      remainingRelayHops: ctrl.remainingRelayHops,
      interruptedByUser: ctrl.interruptedByUser,
      activeTurn: ctrl.activeTurn,
      currentRelayHop: ctrl.currentRelayHop,
      lastSpeakerAgentId: ctrl.lastSpeakerAgentId,
    }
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
      this.deps.onRelayStateChange(cleanId)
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
    const maxHops = Math.max(1, Math.min(10, Math.floor(runCtx.maxRelayHops)))

    const onExternalAbort = (): void => {
      ctrl.queuedAgentIds = []
      ctrl.remainingRelayHops = 0
      ctrl.interruptedByUser = true
      ctrl.cancelQueuedOnly = true
      if (!abortController.signal.aborted) {
        abortController.abort(upstreamSignal?.reason ?? { kind: 'user' })
      }
      this.deps.onRelayStateChange(sid)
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
    ctrl.remainingRelayHops = abortController.signal.aborted ? 0 : maxHops
    ctrl.currentRelayHop = 0
    ctrl.thinkingAgentId = null
    ctrl.activeAttemptId = null

    const turn = options.assignedTurn
    ctrl.activeTurn = turn

    const liveAgent = options.liveAgent ?? externalTurn?.agent ?? this.deps.resolveLiveAgent?.(sid)
    const spokenAgentIds: string[] = []
    const messageIds: string[] = []
    let relayHopsUsed = 0
    let failedSpeakersCount = 0
    let lastSpeakerFailure: Error | null = null

    const runWork = async (): Promise<void> => {
      const roster = this.deps.getRosterMembers(runCtx.memberAgentIds)
      if (roster.length === 0) return

      const humanDisplayName = this.deps.getHumanDisplayName()
      const memberMap = new Map(roster.map(m => [m.agentId, m]))

      if (!externalTurn) {
        runCtx.session.append('turn/start', { turn })
      }

      let effectiveHumanText = humanText
      let effectiveCustomJudgeInvoker = options.customJudgeInvoker
      let turnEndedReason:
        | { kind: 'completed' }
        | { kind: 'aborted'; reason: { kind: 'user' } }
        | { kind: 'error'; error: { message: string; code: string } } = { kind: 'completed' }

      try {
        if (options.onTurnOpened) {
          const claimed = options.onTurnOpened(turn)
          effectiveHumanText = claimed.triggerText
          if (claimed.customJudgeInvoker) {
            effectiveCustomJudgeInvoker = claimed.customJudgeInvoker
          }
          if (options.appendHumanMessage !== false) {
            for (const userMsg of claimed.userMessages) {
              runCtx.session.append('user/message', userMsg, { surfaceOp: 'append' })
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
          runCtx.session.append('user/message', userMsg, { surfaceOp: 'append' })
        }

        if (ctrl.runId !== myRunId || ctrl.cancelQueuedOnly || abortController.signal.aborted) {
          turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
          return
        }

        const judgeInvoker = effectiveCustomJudgeInvoker ?? this.deps.getJudgeInvoker()
        const initialSelection = await selectNextGroupSpeakers({
          routingMode: runCtx.routingMode,
          members: roster,
          latestText: effectiveHumanText,
          isAiRelayHop: false,
          lastSpeakerAgentId: ctrl.lastSpeakerAgentId,
          roundRobinAnchorAgentId: ctrl.lastSpeakerAgentId,
          remainingHops: maxHops,
          recentTranscript: buildRecentTranscript(
            runCtx.session,
            runCtx.speakerByMessageId,
            humanDisplayName,
          ),
          ...(judgeInvoker ? { judgeInvoker } : {}),
          signal: abortController.signal,
        })

        if (ctrl.runId !== myRunId || ctrl.cancelQueuedOnly || abortController.signal.aborted) {
          turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
          return
        }

        const queue: string[] = [...initialSelection.speakers]
        ctrl.queuedAgentIds = [...queue]
        this.deps.onRelayStateChange(sid)

        let step = (externalTurn?.startStep ?? 1) - 1
        while (queue.length > 0 && relayHopsUsed < maxHops) {
          if (ctrl.runId !== myRunId || ctrl.cancelQueuedOnly || abortController.signal.aborted) {
            turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
            break
          }

          const nextAgentId = queue.shift()!
          const speaker = memberMap.get(nextAgentId)
          if (!speaker) continue

          relayHopsUsed += 1
          step += 1
          ctrl.currentRelayHop = relayHopsUsed
          ctrl.thinkingAgentId = speaker.agentId
          ctrl.activeAttemptId = null
          ctrl.queuedAgentIds = [...queue]
          ctrl.remainingRelayHops = Math.max(0, maxHops - relayHopsUsed)
          this.deps.onRelayStateChange(sid)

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
            const failedRecord = this.appendVisibleSpeakerFailure({
              runCtx,
              speaker,
              turn,
              step,
              relayHop: relayHopsUsed,
              failure: failureInfo,
            })
            failedSpeakersCount += 1
            lastSpeakerFailure = missingRouteErr
            this.deps.onSpeakerMessageCommitted(sid, failedRecord)
            ctrl.thinkingAgentId = null
            ctrl.activeAttemptId = null
            this.deps.onRelayStateChange(sid)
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
            humanDisplayName,
            signal: abortController.signal,
            ...(liveAgent ? { liveAgent } : {}),
          })

          ctrl.thinkingAgentId = null
          ctrl.activeAttemptId = null

          if (outcome.status === 'spoken') {
            spokenAgentIds.push(speaker.agentId)
            messageIds.push(outcome.messageId)
            ctrl.lastSpeakerAgentId = speaker.agentId
            this.deps.onSpeakerMessageCommitted(sid, outcome.speakerRecord)
          } else if (outcome.status === 'aborted') {
            if (outcome.speakerRecord) {
              this.deps.onSpeakerMessageCommitted(sid, outcome.speakerRecord)
            }
          } else if (outcome.status === 'failed') {
            failedSpeakersCount += 1
            lastSpeakerFailure = outcome.error
            this.deps.onSpeakerMessageCommitted(sid, outcome.speakerRecord)
          }

          this.deps.onRelayStateChange(sid)

          // Re-check brake immediately after finishing a hop
          if (ctrl.runId !== myRunId || ctrl.cancelQueuedOnly || abortController.signal.aborted) {
            turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
            break
          }

          // If queue is empty and we still have remaining relay budget, ask router whether another member should chime in
          if (
            queue.length === 0 &&
            relayHopsUsed < maxHops &&
            outcome.status === 'spoken' &&
            outcome.replyText.length > 0
          ) {
            const remaining = maxHops - relayHopsUsed
            const followUp = await selectNextGroupSpeakers({
              routingMode: runCtx.routingMode,
              members: roster,
              latestText: outcome.replyText,
              isAiRelayHop: true,
              lastSpeakerAgentId: speaker.agentId,
              roundRobinAnchorAgentId: speaker.agentId,
              remainingHops: remaining,
              recentTranscript: buildRecentTranscript(
                runCtx.session,
                runCtx.speakerByMessageId,
                humanDisplayName,
              ),
              ...(judgeInvoker ? { judgeInvoker } : {}),
              signal: abortController.signal,
            })

            if (ctrl.runId !== myRunId || ctrl.cancelQueuedOnly || abortController.signal.aborted) {
              turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
              break
            }

            if (followUp.speakers.length > 0) {
              for (const nextId of followUp.speakers) {
                if (nextId !== speaker.agentId && !queue.includes(nextId)) {
                  queue.push(nextId)
                }
              }
              ctrl.queuedAgentIds = [...queue]
              this.deps.onRelayStateChange(sid)
            }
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
        if (!externalTurn) {
          try {
            runCtx.session.append('turn/end', { turn, reason: turnEndedReason })
          } catch {
            // Best-effort durable close
          }
        }
        if (ctrl.runId === myRunId) {
          ctrl.thinkingAgentId = null
          ctrl.activeAttemptId = null
          ctrl.queuedAgentIds = []
          ctrl.remainingRelayHops = 0
          ctrl.abortController = null
          ctrl.activePromise = null
          this.deps.onRelayStateChange(sid)
        }
      }
    }

    const active = runWork()
    ctrl.activePromise = active
    await active

    return {
      turn,
      spokenAgentIds,
      messageIds,
      interrupted: ctrl.interruptedByUser || abortController.signal.aborted,
      relayHopsUsed,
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
    readonly live?: GroupAssistantStreamAttempt
  }): GroupTurnSpeakerEnvelope {
    const { runCtx, speaker, turn, step, relayHop, provider, model, failure, live } = input
    const noticeText = `[${speaker.displayName} (@${speaker.agentId}) failed to reply (${failure.code}): ${failure.message}]`
    const assistantMsg = createAssistantMessage({
      content: [{ type: 'text', text: noticeText }],
      source: {
        provider: provider ?? 'group-chat',
        model: model ?? 'unavailable',
      },
    })

    const appendMsg = (): SessionSeq =>
      runCtx.session.append(
        'assistant/message',
        {
          turn,
          step,
          message: assistantMsg,
          interrupted: true as const,
          stream: live ? live.stream : [],
          ...(live?.usage === undefined ? {} : { usage: live.usage }),
        },
        { surfaceOp: 'append' },
      ).seq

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
    }
    appendPluginRecord(runCtx.session, 'plugin:apsis-group-chat/turn-speaker', speakerRecord)
    runCtx.speakerByMessageId.set(String(assistantMsg.id), {
      agentId: speaker.agentId,
      displayName: speaker.displayName,
      failed: true,
    })
    return speakerRecord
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
    readonly humanDisplayName: string
    readonly signal: AbortSignal
    readonly liveAgent?: Agent
  }): Promise<SpeakerStepOutcome> {
    const { ctrl, runCtx, speaker, roster, route, turn, step, relayHop, signal, liveAgent } = input
    const sid = String(runCtx.session.id).replace(/^s_/, '')

    const personaPrompt = this.deps.readPersonaPrompt(speaker.agentId)
    const memorySvc = this.deps.getOptionalMemory()
    let frozenMemoryPrompt = ''
    let turnRecallMsg: UserMessage | null = null
    let recallBadges: readonly GroupRecallSummaryBadge[] = []

    if (memorySvc && !memorySvc.isDisposed && memorySvc.isMemoryEnabled?.() !== false) {
      const memMode = memorySvc.getSessionMode?.(runCtx.session) ?? 'write'
      if (memMode !== 'incognito') {
        const includeShared = this.deps.getSharePublicFactsInGroup()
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
          )
          const rawQuery = recent.at(-1)?.text ?? input.latestTriggerText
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
              if (outcome.hits.length > 0) {
                const built = buildSpeakerPrivateRecallMessage(speaker.agentId, outcome.hits)
                if (built) {
                  turnRecallMsg = built.message
                  recallBadges = built.badges
                }
              }
            } catch (err) {
              this.deps.onError('group-chat:turn-recall', err)
            }
          }
        }
      }
    }

    if (signal.aborted) return { status: 'aborted' }

    // Resolve member model capabilities (inputModalities for G-P2-02, contextWindow for G-P1-03)
    const modelInfo = await this.resolveModelInfoSafe(route.provider, route.model, signal)
    if (signal.aborted) return { status: 'aborted' }

    const buildProjected = (): ProjectedSpeakerRequest =>
      projectMessagesForSpeaker({
        speaker: {
          agentId: speaker.agentId,
          displayName: speaker.displayName,
          provider: route.provider,
          model: route.model,
          ...(modelInfo?.inputModalities !== undefined
            ? { inputModalities: modelInfo.inputModalities }
            : {}),
        },
        roster,
        speakerPersonaPrompt: personaPrompt,
        speakerFrozenMemoryPrompt: frozenMemoryPrompt,
        historyMessages: runCtx.session.deriveMessages(),
        speakerByMessageId: runCtx.speakerByMessageId,
        speakerTurnRecallMessage: turnRecallMsg,
        humanDisplayName: input.humanDisplayName,
        ...(this.deps.resolveFileBlock ? { resolveFileBlock: this.deps.resolveFileBlock } : {}),
      })

    let projected = buildProjected()

    // G-P1-03: Proactive per-speaker context pressure check -> automatic neutral third-party compaction
    const contextWindow = modelInfo?.context?.contextWindow
    if (
      typeof contextWindow === 'number' &&
      Number.isFinite(contextWindow) &&
      contextWindow > 0 &&
      this.deps.autoCompactSession
    ) {
      const reservedOutput =
        typeof modelInfo?.defaultMaxTokens === 'number' && modelInfo.defaultMaxTokens > 0
          ? Math.min(modelInfo.defaultMaxTokens, Math.floor(contextWindow * 0.35))
          : Math.min(4096, Math.floor(contextWindow * 0.2))
      const thresholdTokens = Math.max(128, Math.floor((contextWindow - reservedOutput) * 0.8))
      const estimatedTokens = estimateProjectedRequestTokens(projected.system, projected.messages)
      if (estimatedTokens >= thresholdTokens) {
        try {
          const compactRes = await this.deps.autoCompactSession({
            runCtx,
            keepRecentMessages: 4,
            signal,
          })
          if (signal.aborted) return { status: 'aborted' }
          if (compactRes.compacted) {
            projected = buildProjected()
          }
        } catch (err) {
          if (signal.aborted) return { status: 'aborted' }
          this.deps.onError('group-chat:auto-compact', err)
        }
      }
    }

    this.deps.onSpeakerRequestBuilt?.({
      sessionId: sid,
      speaker,
      relayHop,
      request: projected,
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
        ctrl.activeAttemptId = String(live.attemptId)
        this.deps.onRelayStateChange(sid)

        let abortedMidStream = false
        let thrownError: unknown = null

        try {
          const llmOptions: GenerateOptions = {
            provider: projected.provider,
            model: projected.model,
            system: projected.system,
            messages: [...projected.messages],
            sessionId: runCtx.session.id,
            signal,
          }

          const stream: AsyncIterable<StreamChunk> = this.deps.getLlm().stream(llmOptions)
          if (signal.aborted) {
            return { status: 'aborted' }
          }
          live.start()
          for await (const chunk of stream) {
            if (signal.aborted) {
              abortedMidStream = true
              break
            }
            live.push(chunk)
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
            live.settle('assistant/message', () =>
              runCtx.session.append(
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
              ).seq,
            )
            const speakerRecord: GroupTurnSpeakerEnvelope = {
              turn,
              messageId: String(assistantMsg.id),
              agentId: speaker.agentId,
              displayName: speaker.displayName,
              relayHop,
              provider: projected.provider,
              model: projected.model,
              ...(recallBadges.length > 0 ? { recallSummary: recallBadges } : {}),
            }
            appendPluginRecord(runCtx.session, 'plugin:apsis-group-chat/turn-speaker', speakerRecord)
            runCtx.speakerByMessageId.set(String(assistantMsg.id), {
              agentId: speaker.agentId,
              displayName: speaker.displayName,
            })
            return { status: 'aborted', messageId: String(assistantMsg.id), speakerRecord }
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
            if (live.hasStarted && !live.ended) {
              live.settle('assistant/attempt', () =>
                runCtx.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
              )
            }
            return { status: 'aborted' }
          }

          // Reactive context-overflow recovery: run emergency neutral compaction once and retry
          if (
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
            try {
              const compactRes = await this.deps.autoCompactSession({
                runCtx,
                keepRecentMessages: 2,
                signal,
              })
              if (signal.aborted) return { status: 'aborted' }
              if (compactRes.compacted) {
                projected = buildProjected()
                this.deps.onSpeakerRequestBuilt?.({
                  sessionId: sid,
                  speaker,
                  relayHop,
                  request: projected,
                })
                continue
              }
            } catch (compactErr) {
              this.deps.onError('group-chat:overflow-compact', compactErr)
            }
          }

          const failureError =
            thrownError !== null
              ? normalizeFailure(thrownError).error
              : LlmError.fromFailure(terminalFailure)
          this.deps.onError('group-chat:speaker-step', failureError)
          const failedRecord = this.appendVisibleSpeakerFailure({
            runCtx,
            speaker,
            turn,
            step,
            relayHop,
            provider: projected.provider,
            model: projected.model,
            failure: { code: terminalFailure.code, message: terminalFailure.message },
            live,
          })
          return {
            status: 'failed',
            error: failureError,
            failure: terminalFailure,
            messageId: failedRecord.messageId,
            speakerRecord: failedRecord,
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
          const emptyErr = new Error(
            `Model "${projected.provider}/${projected.model}" returned an empty response`,
          )
          this.deps.onError('group-chat:speaker-empty', emptyErr)
          const failedRecord = this.appendVisibleSpeakerFailure({
            runCtx,
            speaker,
            turn,
            step,
            relayHop,
            provider: projected.provider,
            model: projected.model,
            failure: { code: 'EMPTY_RESPONSE', message: emptyErr.message },
            live,
          })
          return {
            status: 'failed',
            error: emptyErr,
            failure: { code: 'EMPTY_RESPONSE', message: emptyErr.message },
            messageId: failedRecord.messageId,
            speakerRecord: failedRecord,
          }
        }

        const assistantMsg = createAssistantMessage({
          content: blocks,
          source: {
            provider: projected.provider,
            model: projected.model,
            ...(live.replayState === undefined ? {} : { replayState: live.replayState }),
          },
        })

        live.settle('assistant/message', () =>
          runCtx.session.append(
            'assistant/message',
            {
              turn,
              step,
              message: assistantMsg,
              stream: live.stream,
              ...(live.usage === undefined ? {} : { usage: live.usage }),
            },
            { surfaceOp: 'append' },
          ).seq,
        )

        const speakerRecord: GroupTurnSpeakerEnvelope = {
          turn,
          messageId: String(assistantMsg.id),
          agentId: speaker.agentId,
          displayName: speaker.displayName,
          relayHop,
          provider: projected.provider,
          model: projected.model,
          ...(recallBadges.length > 0 ? { recallSummary: recallBadges } : {}),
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
        }
      }
    } finally {
      runCtx.session.append('step/end', { turn, step })
    }
  }
}
