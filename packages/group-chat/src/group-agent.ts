import type { Context } from '@deepseek-ai/cordis'
import {
  agentEvents,
  type Agent,
  type AgentCancelCause,
  type AgentEventDispatch,
  type AgentOptions,
  type AgentStatus,
  type CancelOptions,
  type Inbox,
  type InboxTarget,
  type Model,
  type ModelSelection,
} from '@deepseek-ai/dsh-agent'
import { createUserMessage, type MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import {
  computeNextTurnNumber,
  isAbortLikeError,
  toAbortError,
  type OwnedTurnClaimBatch,
  type RunGroupTurnResult,
} from './orchestrator.js'
import { GroupChatError } from './types.js'
import type { JudgeRouterInvoker } from './router.js'

export interface GroupSessionAgentCallbacks {
  readonly beforeTurnStart: (signal: AbortSignal) => Promise<void>
  readonly executeClaimedTurn: (input: {
    readonly signal: AbortSignal
    readonly claimBatch: (turn: number) => OwnedTurnClaimBatch
  }) => Promise<RunGroupTurnResult>
  readonly onNewHumanInputWhileRunning: () => void
  readonly cancelRelay: (options: {
    readonly abortActiveStream: boolean
    readonly cancelPendingQueue: boolean
  }) => void
  readonly onTurnSettled: () => void
  readonly resolveFallbackModel: () => ModelSelection | undefined
  readonly onError: (where: string, err: unknown) => void
  readonly onInitSucceeded?: () => void
  readonly onInitFailed?: (err: unknown) => void
}

interface PendingMessageCallback {
  readonly resolve: (result: RunGroupTurnResult) => void
  readonly reject: (err: unknown) => void
  readonly customJudgeInvoker?: JudgeRouterInvoker
  readonly suppressErrors: boolean
}

function extractMessageTriggerText(message: UserMessage): string {
  const parts: string[] = []
  let hasNonTextAttachment = false
  for (const block of message.content) {
    if (block.type === 'text' && block.text.trim().length > 0) {
      parts.push(block.text.trim())
    } else if (block.type === 'image' || block.type === 'file') {
      hasNonTextAttachment = true
    }
  }
  return parts.join('\n').trim() || (hasNonTextAttachment ? '[attachment]' : '')
}

function sameModelSelection(
  a: Readonly<ModelSelection> | null | undefined,
  b: Readonly<ModelSelection> | null | undefined,
): boolean {
  if (!a || !b) return false
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    (a.reasoningEffort ?? undefined) === (b.reasoningEffort ?? undefined)
  )
}

class GroupAgentModel implements Model {
  private selected: ModelSelection | null = null
  private userSelected = false
  private probePending = false

  constructor(
    private readonly session: Session,
    private readonly resolveFallback: () => ModelSelection | undefined,
  ) {}

  current(): Readonly<ModelSelection> | undefined {
    if (this.selected) return { ...this.selected }
    if (this.probePending) return undefined
    const fallback = this.resolveFallback()
    return fallback ? { ...fallback } : undefined
  }

  select(selection: Readonly<ModelSelection>): void {
    this.userSelected = true
    this.probePending = false
    this.applySelection(selection)
  }

  setProbePending(pending: boolean): void {
    if (this.userSelected) return
    this.probePending = pending
  }

  /**
   * Synchronize a roster-derived effective model (vision-capable member when present,
   * or downgraded text fallback after roster changes) into durable `model/selection`
   * when the user has not explicitly picked a model (`P3R3-P2-03`, `P3R4-P2-03`).
   */
  syncDefaultSelectionIfUnset(selection: Readonly<ModelSelection> | null): void {
    if (this.userSelected) return
    this.probePending = false
    if (!selection) {
      this.selected = null
      return
    }
    this.applySelection(selection)
  }

  private applySelection(selection: Readonly<ModelSelection>): void {
    const normalized: ModelSelection = {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: selection.reasoningEffort }),
    }
    if (sameModelSelection(this.selected, normalized)) return
    this.selected = normalized
    try {
      this.session.append('model/selection', normalized)
    } catch {
      // Best-effort durable model selection record
    }
  }
}

/**
 * Durable inbox implementation isomorphic to DSH `ReactLoopInbox` (`P3R3-P1-04`):
 * every mutation appends a canonical `agent/inbox/spliced` event so native
 * `SessionCommandController.hasPromptRequest()` deduplicates retries and
 * `agent.inbox.nextTurn` reflects exact queued messages before turn execution.
 */
class GroupAgentInbox implements Inbox {
  private readonly queues: Record<InboxTarget, UserMessage[]> = {
    'next-turn': [],
    'next-step': [],
  }

  constructor(
    private readonly session: Session,
    private readonly dispatch: AgentEventDispatch,
    private readonly onDiscarded: (message: UserMessage) => void,
  ) {}

  get nextTurn(): readonly UserMessage[] {
    return this.queues['next-turn']
  }

  get nextStep(): readonly UserMessage[] {
    return this.queues['next-step']
  }

  get hasPending(): boolean {
    return this.queues['next-turn'].length > 0 || this.queues['next-step'].length > 0
  }

  clear(): void {
    this.splice('next-step', 0, this.queues['next-step'].length, [])
    this.splice('next-turn', 0, this.queues['next-turn'].length, [])
  }

  claim(target: InboxTarget, turn: number): UserMessage[] {
    const claimed = this.mutate('next-step', 0, this.queues['next-step'].length, [], false)
    if (target === 'next-turn' && this.queues['next-turn'].length > 0) {
      claimed.push(...this.mutate('next-turn', 0, 1, [], false))
    }
    for (const msg of claimed) {
      this.dispatch.emit('agent/inbox/claimed', { message: msg, turn })
    }
    return claimed
  }

  append(target: InboxTarget, message: UserMessage): void {
    this.splice(target, this.queues[target].length, 0, [message])
  }

  prepend(target: InboxTarget, message: UserMessage): void {
    this.splice(target, 0, 0, [message])
  }

  replace(messageId: MessageId, newMessage: UserMessage): boolean {
    for (const target of ['next-step', 'next-turn'] as const) {
      const idx = this.queues[target].findIndex(m => m.id === messageId)
      if (idx !== -1) {
        this.splice(target, idx, 1, [newMessage])
        return true
      }
    }
    return false
  }

  remove(messageId: MessageId): boolean {
    for (const target of ['next-step', 'next-turn'] as const) {
      const idx = this.queues[target].findIndex(m => m.id === messageId)
      if (idx !== -1) {
        this.splice(target, idx, 1, [])
        return true
      }
    }
    return false
  }

  splice(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
  ): UserMessage[] {
    return this.mutate(target, start, deleteCount, inserted, true)
  }

  private mutate(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
    discardRemoved: boolean,
  ): UserMessage[] {
    const list = this.queues[target]
    const rawStart = Number.isNaN(Math.trunc(start)) ? 0 : Math.trunc(start)
    const normStart =
      rawStart < 0 ? Math.max(list.length + rawStart, 0) : Math.min(rawStart, list.length)
    const rawDelete = Number.isNaN(Math.trunc(deleteCount)) ? 0 : Math.trunc(deleteCount)
    const normDelete = Math.min(Math.max(rawDelete, 0), list.length - normStart)
    if (normDelete === 0 && inserted.length === 0) return []

    const candidate = list.toSpliced(normStart, normDelete, ...inserted)
    const other = target === 'next-turn' ? this.queues['next-step'] : this.queues['next-turn']
    const ids = new Set<string>()
    for (const msg of [...candidate, ...other]) {
      if (ids.has(msg.id)) {
        throw new Error(`message "${msg.id}" is already pending`)
      }
      ids.add(msg.id)
    }

    const removed = list.slice(normStart, normStart + normDelete)
    const outcome = discardRemoved && normDelete > 0 ? ('canceled' as const) : undefined
    const splicePayload = {
      target,
      start: normStart,
      ...(normDelete === 0 ? {} : { removedCount: normDelete }),
      inserted,
      ...(outcome === undefined ? {} : { outcome }),
    }

    try {
      this.session.append('agent/inbox/spliced', splicePayload)
    } catch (err) {
      // Allow silent teardown cleanup if the underlying session was already disposed
      if (inserted.length > 0 || !discardRemoved) {
        throw err
      }
    }

    list.splice(normStart, normDelete, ...inserted)
    if (discardRemoved) {
      // Preserve pending callbacks for same-ID in-place edits (`updateQueue` -> `inbox.replace`, `P3R4-P2-01`)
      const insertedIds = new Set(inserted.map(m => String(m.id)))
      for (const msg of removed) {
        if (!insertedIds.has(String(msg.id))) {
          this.onDiscarded(msg)
        }
        this.dispatch.emit('agent/inbox/discarded', { message: msg })
      }
    }
    for (const msg of inserted) {
      this.dispatch.emit('agent/inbox/inserted', { message: msg })
    }
    return removed
  }
}

/**
 * Single-track DSH `Agent` driver for group chat sessions created through `createGroupSession()`.
 *
 * Unifies all delivery entrypoints (`sendGroupMessage`, `enqueueGroupMessage`, and native
 * `SessionCommandController.prompt` -> `followup`/`steer`) through a single durable
 * `agent/inbox/spliced` inbox and a single serial turn pump that:
 * - gates turn execution on `agent/created` announcement and `runMaintenance` (`P3R3-P2-02`)
 * - allocates contiguous `turn` numbers strictly when a turn opens (`P3R3-P0-01`)
 * - honors Stop / cancellation even while waiting for persistence handle creation (`P3R3-P2-01`)
 * - drains cleanly on host shutdown before persistence handles close (`P3R3-P1-02`)
 */
export class GroupSessionAgent implements Agent {
  readonly id: SessionId
  readonly session: Session
  /** Isolated DSH agent scope preventing global prompt/tool registry collisions across rooms. */
  readonly scope: Scope
  readonly ctx: Context
  readonly options: AgentOptions
  readonly model: Model
  readonly inbox: Inbox

  /** Abort controller passed to `agents.announce(this, 'startup', initAbort.signal)` for orderly teardown (`A-P2-01`). */
  readonly initAbort = new AbortController()

  private readonly modelImpl: GroupAgentModel
  private readonly inboxImpl: GroupAgentInbox
  private readonly dispatch: AgentEventDispatch
  private readonly pendingCallbacks = new Map<string, PendingMessageCallback>()
  private readonly wakeupMessageIds = new Set<string>()

  private ready = true
  private readyPromise: Promise<void> | null = null
  private announceSettled: Promise<void> | null = null
  private initFailure: unknown | null = null
  private running = false
  private pumpPromise: Promise<void> | null = null
  private retryPromise: Promise<void> | null = null
  private retryExpectedTurn: number | null = null
  private activeTurnAbort: AbortController | null = null
  private maintenanceAbort: AbortController | null = null
  private maintenancePromise: Promise<void> | null = null
  private scopeDisposePromise: Promise<void> | null = null
  private shuttingDown = false
  private disposed = false

  constructor(
    rootCtx: Context,
    session: Session,
    private readonly callbacks: GroupSessionAgentCallbacks,
  ) {
    this.id = session.id
    this.session = session
    this.scope = createScope(rootCtx, this)
    this.ctx = this.scope.ctx
    const fallback = callbacks.resolveFallbackModel()
    this.options = fallback ? { provider: fallback.provider, model: fallback.model } : {}
    this.dispatch = agentEvents(rootCtx, this)
    this.modelImpl = new GroupAgentModel(session, callbacks.resolveFallbackModel)
    this.model = this.modelImpl
    this.inboxImpl = new GroupAgentInbox(session, this.dispatch, msg => {
      const msgId = String(msg.id)
      this.wakeupMessageIds.delete(msgId)
      const cb = this.pendingCallbacks.get(msgId)
      if (cb) {
        this.pendingCallbacks.delete(msgId)
        cb.resolve({
          turn: 0,
          spokenAgentIds: [],
          messageIds: [],
          interrupted: true,
          relayHopsUsed: 0,
        })
      }
    })
    this.inbox = this.inboxImpl
  }

  get status(): AgentStatus {
    return this.running ? 'running' : 'idle'
  }

  /** Whether a turn, retry, persistence wait, maintenance task, or queued message is currently active. */
  hasActiveOrPendingWork(): boolean {
    return (
      this.running ||
      this.inboxImpl.hasPending ||
      this.maintenanceAbort !== null ||
      this.retryPromise !== null
    )
  }

  /** Mark whether initial/roster model capability probing is in flight (`P3R4-P2-03`). */
  setModelProbePending(pending: boolean): void {
    if (this.disposed || this.shuttingDown) return
    this.modelImpl.setProbePending(pending)
  }

  /** Sync a roster-derived effective model selection if the user has not chosen one. */
  syncDefaultVisionModel(selection: Readonly<ModelSelection> | null): void {
    if (this.disposed || this.shuttingDown) return
    this.modelImpl.syncDefaultSelectionIfUnset(selection)
  }

  private hasWakeupPending(): boolean {
    return this.wakeupMessageIds.size > 0 && this.inboxImpl.hasPending
  }

  private failAllPendingOnInitError(err: unknown): void {
    const callbacks = [...this.pendingCallbacks.values()]
    this.pendingCallbacks.clear()
    this.wakeupMessageIds.clear()
    try {
      this.inboxImpl.clear()
    } catch {
      // Ignore cleanup errors if the underlying session was already disposed
    }
    for (const cb of callbacks) {
      if (cb.suppressErrors) {
        cb.resolve({
          turn: 0,
          spokenAgentIds: [],
          messageIds: [],
          interrupted: true,
          relayHopsUsed: 0,
        })
      } else {
        cb.reject(err)
      }
    }
  }

  /**
   * Hold turn execution until `agents.announce(this, 'startup')` (and all serial `agent/created`
   * listeners) settle, while still accepting and durably recording queued inputs (`P3R3-P2-02`).
   * If any creation listener rejects, retain the terminal failed state and reject queued/future
   * sends instead of executing model calls on an uninitialized room (`P3R4-P1-05`).
   */
  attachReadyGate(announcePromise: Promise<unknown>): void {
    if (this.disposed || this.shuttingDown) return
    this.ready = false
    let resolveAnnounceSettled!: () => void
    const announceBarrier = new Promise<void>(resolve => {
      resolveAnnounceSettled = resolve
    })
    this.announceSettled = announceBarrier

    let gate!: Promise<void>
    gate = announcePromise.then(
      () => {
        if (this.announceSettled === announceBarrier) {
          this.announceSettled = null
        }
        resolveAnnounceSettled()
        if (this.readyPromise === gate) {
          this.readyPromise = null
        }
        if (!this.disposed && !this.shuttingDown && this.initFailure === null) {
          this.ready = true
          this.callbacks.onInitSucceeded?.()
          this.kick()
        }
      },
      async err => {
        if (this.announceSettled === announceBarrier) {
          this.announceSettled = null
        }
        resolveAnnounceSettled()
        if (this.readyPromise === gate) {
          this.readyPromise = null
        }
        if (this.disposed || this.shuttingDown || this.initAbort.signal.aborted) {
          // Orderly shutdown/deletion cancelled initialization; drain without recording a false failure.
          this.failAllPendingOnInitError(toAbortError(err, `Group agent "${this.id}" disposed`))
          return
        }
        this.initFailure = err
        await this.disposeScope()
        this.failAllPendingOnInitError(err)
        if (!isAbortLikeError(err)) {
          this.callbacks.onError('group-chat:agent-created', err)
        }
        this.callbacks.onInitFailed?.(err)
      },
    )
    this.readyPromise = gate
  }

  private predictNextTurnNumber(): number {
    const nextFromLog = computeNextTurnNumber(this.session)
    // R2-P2-05: Reserve one turn slot while an in-flight retry has not yet appended `turn/start`
    const retryOffset =
      this.retryPromise !== null &&
      this.retryExpectedTurn !== null &&
      nextFromLog <= this.retryExpectedTurn
        ? 1
        : 0
    return nextFromLog + retryOffset + this.inboxImpl.nextTurn.length
  }

  /** Enqueue a prebuilt user message (text and/or attachments) asynchronously. */
  enqueueUserMessage(
    msg: UserMessage,
    options?: { readonly customJudgeInvoker?: JudgeRouterInvoker },
  ): { readonly turn: number; readonly promise: Promise<RunGroupTurnResult> } {
    const predictedTurn = this.predictNextTurnNumber()
    const promise = new Promise<RunGroupTurnResult>((resolve, reject) => {
      this.pendingCallbacks.set(String(msg.id), {
        resolve,
        reject,
        ...(options?.customJudgeInvoker ? { customJudgeInvoker: options.customJudgeInvoker } : {}),
        suppressErrors: true,
      })
    })
    this.admitMessage(msg, 'next-turn', true)
    return { turn: predictedTurn, promise }
  }

  /** Enqueue a text message asynchronously (used by `enqueueGroupMessage` / HTTP `send_message`). */
  enqueueText(
    text: string,
    options?: { readonly customJudgeInvoker?: JudgeRouterInvoker },
  ): { readonly turn: number; readonly promise: Promise<RunGroupTurnResult> } {
    const msg = createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })
    return this.enqueueUserMessage(msg, options)
  }

  /** Enqueue a prebuilt user message and await its full `RunGroupTurnResult`, propagating errors. */
  sendUserMessage(
    msg: UserMessage,
    options?: { readonly customJudgeInvoker?: JudgeRouterInvoker },
  ): Promise<RunGroupTurnResult> {
    const promise = new Promise<RunGroupTurnResult>((resolve, reject) => {
      this.pendingCallbacks.set(String(msg.id), {
        resolve,
        reject,
        ...(options?.customJudgeInvoker ? { customJudgeInvoker: options.customJudgeInvoker } : {}),
        suppressErrors: false,
      })
    })
    this.admitMessage(msg, 'next-turn', true)
    return promise
  }

  /** Enqueue a text message and await its full `RunGroupTurnResult`, propagating errors (used by `sendGroupMessage`). */
  sendText(
    text: string,
    options?: { readonly customJudgeInvoker?: JudgeRouterInvoker },
  ): Promise<RunGroupTurnResult> {
    const msg = createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })
    return this.sendUserMessage(msg, options)
  }

  private admitMessage(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    const msgId = String(message.id)
    if (this.initFailure !== null) {
      const cb = this.pendingCallbacks.get(msgId)
      if (cb) {
        this.pendingCallbacks.delete(msgId)
        if (cb.suppressErrors) {
          cb.resolve({
            turn: 0,
            spokenAgentIds: [],
            messageIds: [],
            interrupted: true,
            relayHopsUsed: 0,
          })
        } else {
          cb.reject(this.initFailure)
        }
        return
      }
      throw this.initFailure
    }
    if (this.disposed || this.shuttingDown) {
      const busyErr = new GroupChatError(
        `Group chat session "${String(this.id).replace(/^s_/, '')}" is shutting down; retry shortly.`,
        'APSIS_GROUP_BUSY',
        409,
      )
      const cb = this.pendingCallbacks.get(msgId)
      if (cb) {
        this.pendingCallbacks.delete(msgId)
        if (cb.suppressErrors) {
          cb.resolve({
            turn: 0,
            spokenAgentIds: [],
            messageIds: [],
            interrupted: true,
            relayHopsUsed: 0,
          })
          throw busyErr
        }
        cb.reject(busyErr)
        return
      }
      throw busyErr
    }
    if (wakeup) {
      this.wakeupMessageIds.add(msgId)
    }
    try {
      this.inboxImpl.append(target, message)
    } catch (err) {
      if (wakeup) {
        this.wakeupMessageIds.delete(msgId)
      }
      throw err
    }
    if (wakeup) {
      if (this.running) {
        this.callbacks.onNewHumanInputWhileRunning()
      }
      this.kick()
    }
  }

  private kick(): void {
    if (
      this.disposed ||
      this.shuttingDown ||
      this.initFailure !== null ||
      !this.ready ||
      this.maintenanceAbort !== null ||
      this.retryPromise !== null ||
      this.pumpPromise !== null ||
      !this.hasWakeupPending()
    ) {
      return
    }
    this.running = true
    this.dispatch.emit('agent/status', { status: 'running' })
    this.pumpPromise = this.runPumpLoop()
  }

  private failHeadPendingBatchOnPreStartError(err: unknown): void {
    const callbacksToFail: PendingMessageCallback[] = []
    const stepCount = this.inboxImpl.nextStep.length
    const hasTurnHead = this.inboxImpl.nextTurn.length > 0

    for (const msg of this.inboxImpl.nextStep) {
      const cb = this.pendingCallbacks.get(String(msg.id))
      if (cb) {
        this.pendingCallbacks.delete(String(msg.id))
        callbacksToFail.push(cb)
      }
    }
    if (hasTurnHead) {
      const head = this.inboxImpl.nextTurn[0]!
      const cb = this.pendingCallbacks.get(String(head.id))
      if (cb) {
        this.pendingCallbacks.delete(String(head.id))
        callbacksToFail.push(cb)
      }
    }

    if (stepCount > 0) {
      this.inboxImpl.splice('next-step', 0, stepCount, [])
    }
    if (hasTurnHead) {
      this.inboxImpl.splice('next-turn', 0, 1, [])
    }

    let reported = false
    for (const cb of callbacksToFail) {
      if (cb.suppressErrors) {
        if (!reported) {
          reported = true
          this.callbacks.onError('group-chat:persistence-ready', err)
        }
        cb.resolve({
          turn: 0,
          spokenAgentIds: [],
          messageIds: [],
          interrupted: false,
          relayHopsUsed: 0,
        })
      } else {
        cb.reject(err)
      }
    }
    if (callbacksToFail.length === 0) {
      this.callbacks.onError('group-chat:persistence-ready', err)
    }
  }

  private async runPumpLoop(): Promise<void> {
    try {
      while (
        !this.disposed &&
        !this.shuttingDown &&
        this.initFailure === null &&
        this.ready &&
        this.maintenanceAbort === null &&
        this.hasWakeupPending()
      ) {
        const turnAbort = new AbortController()
        this.activeTurnAbort = turnAbort

        try {
          await this.callbacks.beforeTurnStart(turnAbort.signal)
        } catch (err) {
          if (this.activeTurnAbort === turnAbort) {
            this.activeTurnAbort = null
          }
          if (turnAbort.signal.aborted || this.disposed || this.shuttingDown) {
            break
          }
          this.failHeadPendingBatchOnPreStartError(err)
          break
        }

        if (
          turnAbort.signal.aborted ||
          this.disposed ||
          this.shuttingDown ||
          this.initFailure !== null ||
          !this.ready ||
          this.maintenanceAbort !== null ||
          !this.hasWakeupPending()
        ) {
          if (this.activeTurnAbort === turnAbort) {
            this.activeTurnAbort = null
          }
          break
        }

        let claimedCallbacks: PendingMessageCallback[] = []
        try {
          const result = await this.callbacks.executeClaimedTurn({
            signal: turnAbort.signal,
            claimBatch: (turn: number): OwnedTurnClaimBatch => {
              const claimed = this.inboxImpl.claim('next-turn', turn)
              const callbacks: PendingMessageCallback[] = []
              let customJudgeInvoker: JudgeRouterInvoker | undefined
              const textParts: string[] = []
              let hasNonTextAttachment = false
              for (const msg of claimed) {
                const msgId = String(msg.id)
                this.wakeupMessageIds.delete(msgId)
                const cb = this.pendingCallbacks.get(msgId)
                if (cb) {
                  this.pendingCallbacks.delete(msgId)
                  callbacks.push(cb)
                  if (cb.customJudgeInvoker && !customJudgeInvoker) {
                    customJudgeInvoker = cb.customJudgeInvoker
                  }
                }
                const extracted = extractMessageTriggerText(msg)
                if (extracted) {
                  textParts.push(extracted)
                }
                for (const block of msg.content) {
                  if (block.type === 'image' || block.type === 'file') {
                    hasNonTextAttachment = true
                  }
                }
              }
              claimedCallbacks = callbacks
              const triggerText =
                textParts.join('\n').trim() || (hasNonTextAttachment ? '[attachment]' : '')
              return {
                userMessages: claimed,
                triggerText,
                ...(customJudgeInvoker ? { customJudgeInvoker } : {}),
              }
            },
          })

          for (const cb of claimedCallbacks) {
            cb.resolve(result)
          }
        } catch (err) {
          let reported = false
          for (const cb of claimedCallbacks) {
            if (cb.suppressErrors) {
              if (!reported) {
                reported = true
                this.callbacks.onError('group-chat:agent-turn', err)
              }
              cb.resolve({
                turn: 0,
                spokenAgentIds: [],
                messageIds: [],
                interrupted: turnAbort.signal.aborted,
                relayHopsUsed: 0,
              })
            } else {
              cb.reject(err)
            }
          }
          if (claimedCallbacks.length === 0 && !turnAbort.signal.aborted) {
            this.callbacks.onError('group-chat:agent-turn', err)
          }
        } finally {
          if (this.activeTurnAbort === turnAbort) {
            this.activeTurnAbort = null
          }
          if (!this.disposed && !this.shuttingDown) {
            this.callbacks.onTurnSettled()
          }
        }
      }
    } finally {
      this.pumpPromise = null
      if (this.running) {
        this.running = false
        this.dispatch.emit('agent/status', { status: 'idle' })
      }
      if (
        !this.disposed &&
        !this.shuttingDown &&
        this.initFailure === null &&
        this.ready &&
        this.maintenanceAbort === null &&
        this.hasWakeupPending()
      ) {
        this.kick()
      }
    }
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    this.admitMessage(message, target, wakeup)
  }

  followup(message: UserMessage): void {
    this.send(message, 'next-turn', true)
  }

  steer(message: UserMessage): void {
    this.send(message, 'next-step', true)
  }

  inject(message: UserMessage): void {
    this.send(message, 'next-step', false)
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    if (!options.keepInbox) {
      this.inboxImpl.clear()
    }
    if (this.maintenanceAbort && !this.maintenanceAbort.signal.aborted) {
      this.maintenanceAbort.abort(cause)
    }
    if (this.activeTurnAbort && !this.activeTurnAbort.signal.aborted) {
      this.activeTurnAbort.abort(cause)
    }
    this.callbacks.cancelRelay({
      abortActiveStream: true,
      cancelPendingQueue: !options.keepInbox,
    })
  }

  /** Clear queued inputs and unstarted relay hops while allowing the active stream to finish. */
  cancelQueuedOnly(): void {
    this.inboxImpl.clear()
    if (this.activeTurnAbort && !this.activeTurnAbort.signal.aborted) {
      // Only abort if we haven't even opened a turn yet (e.g., waiting for writer);
      // if orchestrator is already streaming, `cancelRelay({ abortActiveStream: false })` preserves stream.
    }
    this.callbacks.cancelRelay({
      abortActiveStream: false,
      cancelPendingQueue: true,
    })
  }

  /**
   * Begin orderly shutdown: reject new work and abort any in-flight initialization or turn so
   * callers can `await agent.whenIdle()` before disposing the agent's scope and closing handles (`P3R3-P1-02`, `A-P2-01`).
   */
  prepareShutdown(): void {
    if (this.shuttingDown || this.disposed) return
    this.shuttingDown = true
    if (!this.initAbort.signal.aborted) {
      this.initAbort.abort(toAbortError({ kind: 'disposed' }, `Group agent "${this.id}" disposed`))
    }
    this.cancel({ kind: 'disposed' })
  }

  async whenIdle(): Promise<void> {
    while (true) {
      // A-P2-01: Always await active `agent/created` initialization barrier even during shutdown
      // so listeners never resume onto a prematurely disposed scope.
      if (this.announceSettled) {
        await this.announceSettled
        continue
      }
      if (!this.ready && this.readyPromise && !this.disposed && !this.shuttingDown) {
        await this.readyPromise
        continue
      }
      if (this.retryPromise) {
        await this.retryPromise
        continue
      }
      if (this.maintenancePromise) {
        await this.maintenancePromise
        continue
      }
      if (this.pumpPromise) {
        await this.pumpPromise
        continue
      }
      break
    }
  }

  /**
   * Execute an exclusive single-speaker retry turn while marking the agent `'running'` so new human
   * inputs immediately trigger `onNewHumanInputWhileRunning()` and honor `interruptActiveStreamOnUserMessage` (`A-P2-03`).
   */
  runRetryTurn<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.initFailure !== null) {
      return Promise.reject(this.initFailure)
    }
    if (this.disposed || this.shuttingDown) {
      return Promise.reject(toAbortError({ kind: 'disposed' }, `Group agent "${this.id}" disposed`))
    }
    if (
      this.running ||
      this.pumpPromise !== null ||
      this.retryPromise !== null ||
      this.maintenanceAbort !== null ||
      this.inboxImpl.hasPending
    ) {
      throw new Error(`agent "${this.id}" already has active work`)
    }
    const abort = new AbortController()
    this.activeTurnAbort = abort
    this.running = true
    this.retryExpectedTurn = computeNextTurnNumber(this.session)
    this.dispatch.emit('agent/status', { status: 'running' })

    let resolveSettled!: () => void
    const settledPromise = new Promise<void>(resolve => {
      resolveSettled = resolve
    })
    this.retryPromise = settledPromise

    return (async () => {
      try {
        return await task(abort.signal)
      } finally {
        if (this.activeTurnAbort === abort) {
          this.activeTurnAbort = null
        }
        if (this.retryPromise === settledPromise) {
          this.retryPromise = null
          this.retryExpectedTurn = null
        }
        if (this.running) {
          this.running = false
          this.dispatch.emit('agent/status', { status: 'idle' })
        }
        resolveSettled()
        if (!this.disposed && !this.shuttingDown) {
          this.callbacks.onTurnSettled()
          this.kick()
        }
      }
    })()
  }

  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.initFailure !== null) {
      return Promise.reject(this.initFailure)
    }
    if (
      this.running ||
      this.pumpPromise !== null ||
      this.retryPromise !== null ||
      this.maintenanceAbort !== null
    ) {
      throw new Error(`agent "${this.id}" already has active work`)
    }
    const abort = new AbortController()
    this.maintenanceAbort = abort
    // Register the settlement barrier BEFORE invoking `task` so a synchronous throw
    // clears `maintenancePromise` cleanly instead of stranding a settled slot (`P3R4-P1-03`).
    let resolveSettled!: () => void
    const settledPromise = new Promise<void>(resolve => {
      resolveSettled = resolve
    })
    this.maintenancePromise = settledPromise
    return (async () => {
      try {
        return await task(abort.signal)
      } finally {
        if (this.maintenanceAbort === abort) {
          this.maintenanceAbort = null
        }
        if (this.maintenancePromise === settledPromise) {
          this.maintenancePromise = null
        }
        resolveSettled()
        this.kick()
      }
    })()
  }

  /** Wait until `agent/created` announcement completes (or propagate terminal init failure). */
  async waitReady(signal?: AbortSignal): Promise<void> {
    if (this.initFailure !== null) {
      throw this.initFailure
    }
    if (this.ready || !this.readyPromise) return
    if (!signal) {
      await this.readyPromise
    } else if (signal.aborted) {
      throw toAbortError(signal.reason, 'Wait for agent initialization aborted')
    } else {
      await new Promise<void>((resolveWait, rejectWait) => {
        const onAbort = (): void => {
          rejectWait(toAbortError(signal.reason, 'Wait for agent initialization aborted'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        this.readyPromise!.then(
          () => {
            signal.removeEventListener('abort', onAbort)
            resolveWait()
          },
          err => {
            signal.removeEventListener('abort', onAbort)
            rejectWait(err)
          },
        )
      })
    }
    if (this.initFailure !== null) {
      throw this.initFailure
    }
  }

  /** Whether `agent/created` announcement is still executing on this agent's scope (`R2-P2-02`). */
  isAnnouncementInFlight(): boolean {
    return this.announceSettled !== null
  }

  /** Resolves once the current `agent/created` announcement settles (or immediately if already settled). */
  waitAnnounceSettled(): Promise<void> {
    return this.announceSettled ?? Promise.resolve()
  }

  /** Idempotently dispose this agent's DSH scope fiber and all scoped registrations. */
  disposeScope(): Promise<void> {
    if (!this.scopeDisposePromise) {
      this.scopeDisposePromise = Promise.resolve()
        .then(() => this.scope.dispose())
        .catch(() => {})
    }
    return this.scopeDisposePromise
  }

  /**
   * Dispose scope immediately when `agent/created` has settled, or defer actual disposal
   * strictly until `announceSettled` resolves so timeout paths never kill a live scope under
   * an in-flight listener (`R2-P2-02`).
   */
  disposeScopeSafe(): Promise<void> {
    const barrier = this.announceSettled
    if (barrier) {
      void barrier.finally(() => {
        void this.disposeScope()
      })
      return Promise.resolve()
    }
    return this.disposeScope()
  }

  dispose(): void {
    if (this.disposed) {
      if (this.announceSettled) {
        void this.announceSettled.finally(() => {
          void this.disposeScope()
        })
      } else {
        void this.disposeScope()
      }
      return
    }
    this.shuttingDown = true
    this.disposed = true
    if (!this.initAbort.signal.aborted) {
      this.initAbort.abort(toAbortError({ kind: 'disposed' }, `Group agent "${this.id}" disposed`))
    }
    this.cancel({ kind: 'disposed' })
    for (const cb of this.pendingCallbacks.values()) {
      cb.resolve({
        turn: 0,
        spokenAgentIds: [],
        messageIds: [],
        interrupted: true,
        relayHopsUsed: 0,
      })
    }
    this.pendingCallbacks.clear()
    this.wakeupMessageIds.clear()
    if (this.announceSettled) {
      void this.announceSettled.finally(() => {
        void this.disposeScope()
      })
    } else {
      void this.disposeScope()
    }
  }
}
