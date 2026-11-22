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
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { RunGroupTurnResult } from './orchestrator.js'
import type { JudgeRouterInvoker } from './router.js'

export interface GroupSessionAgentCallbacks {
  readonly enqueueTurn: (input: {
    readonly text: string
    readonly userMessage?: UserMessage
    readonly customJudgeInvoker?: JudgeRouterInvoker
    readonly suppressErrors: boolean
  }) => { readonly turn: number; readonly promise: Promise<RunGroupTurnResult> }
  readonly cancelRelay: (options: {
    readonly abortActiveStream: boolean
    readonly cancelPendingQueue: boolean
  }) => void
  readonly resolveFallbackModel: () => ModelSelection | undefined
  readonly onError: (where: string, err: unknown) => void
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

class GroupAgentModel implements Model {
  private selected: ModelSelection | null = null

  constructor(
    private readonly session: Session,
    private readonly resolveFallback: () => ModelSelection | undefined,
  ) {}

  current(): Readonly<ModelSelection> | undefined {
    if (this.selected) return { ...this.selected }
    const fallback = this.resolveFallback()
    return fallback ? { ...fallback } : undefined
  }

  select(selection: Readonly<ModelSelection>): void {
    const normalized: ModelSelection = {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: selection.reasoningEffort }),
    }
    this.selected = normalized
    try {
      this.session.append('model/selection', normalized)
    } catch {
      // Best-effort durable model selection record
    }
  }
}

class GroupAgentInbox implements Inbox {
  private readonly queues: Record<InboxTarget, UserMessage[]> = {
    'next-turn': [],
    'next-step': [],
  }

  constructor(private readonly dispatch: AgentEventDispatch) {}

  get nextTurn(): readonly UserMessage[] {
    return this.queues['next-turn']
  }

  get nextStep(): readonly UserMessage[] {
    return this.queues['next-step']
  }

  clear(): void {
    this.splice('next-step', 0, this.queues['next-step'].length, [])
    this.splice('next-turn', 0, this.queues['next-turn'].length, [])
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
    const list = this.queues[target]
    const normStart = Math.max(0, Math.min(list.length, Math.trunc(start)))
    const normDelete = Math.max(0, Math.min(list.length - normStart, Math.trunc(deleteCount)))
    const removed = list.splice(normStart, normDelete, ...inserted)
    for (const msg of removed) {
      this.dispatch.emit('agent/inbox/discarded', { message: msg })
    }
    for (const msg of inserted) {
      this.dispatch.emit('agent/inbox/inserted', { message: msg })
    }
    return removed
  }
}

/**
 * First-class DSH `Agent` driver for group chat sessions created through `createGroupSession()` (`P3R2-P1-01`).
 *
 * Registers synchronously in `ctx.agents` so freshly created groups emit canonical
 * `agent/assistant-stream` frames (`start`/`chunk`/`end`), honor native Stop (`agent.cancel`),
 * support native composer delivery (`agent.followup` / `agent.steer`), and never conflict
 * with `ctx.agents.resume()` over the single JSONL persistence write handle.
 */
export class GroupSessionAgent implements Agent {
  readonly id: SessionId
  readonly session: Session
  readonly ctx: Context
  readonly options: AgentOptions
  readonly model: Model
  readonly inbox: Inbox

  private readonly dispatch: AgentEventDispatch
  private inFlightTurns = 0
  private maintenanceAbort: AbortController | null = null
  private activityChain: Promise<void> = Promise.resolve()
  private disposed = false

  constructor(
    rootCtx: Context,
    session: Session,
    private readonly callbacks: GroupSessionAgentCallbacks,
  ) {
    this.id = session.id
    this.session = session
    this.ctx = rootCtx.extend()
    const fallback = callbacks.resolveFallbackModel()
    this.options = fallback ? { provider: fallback.provider, model: fallback.model } : {}
    this.dispatch = agentEvents(rootCtx, this)
    this.model = new GroupAgentModel(session, callbacks.resolveFallbackModel)
    this.inbox = new GroupAgentInbox(this.dispatch)
  }

  get status(): AgentStatus {
    return this.inFlightTurns > 0 ? 'running' : 'idle'
  }

  private trackTurnActivity<T>(promise: Promise<T>): Promise<T> {
    const wasIdle = this.inFlightTurns === 0
    this.inFlightTurns += 1
    if (wasIdle) {
      this.dispatch.emit('agent/status', { status: 'running' })
    }
    const settled = promise.then(
      () => undefined,
      () => undefined,
    )
    const finalized = settled.finally(() => {
      this.inFlightTurns = Math.max(0, this.inFlightTurns - 1)
      if (this.inFlightTurns === 0) {
        this.dispatch.emit('agent/status', { status: 'idle' })
      }
    })
    const prev = this.activityChain
    this.activityChain = Promise.all([prev, finalized]).then(() => undefined)
    return promise
  }

  /** Enqueue a text message asynchronously (used by `enqueueGroupMessage` / HTTP `send_message`). */
  enqueueText(
    text: string,
    options?: { readonly customJudgeInvoker?: JudgeRouterInvoker },
  ): { readonly turn: number; readonly promise: Promise<RunGroupTurnResult> } {
    const started = this.callbacks.enqueueTurn({
      text,
      ...(options?.customJudgeInvoker ? { customJudgeInvoker: options.customJudgeInvoker } : {}),
      suppressErrors: true,
    })
    return {
      turn: started.turn,
      promise: this.trackTurnActivity(started.promise),
    }
  }

  /** Enqueue a text message and await its full `RunGroupTurnResult`, propagating errors (used by `sendGroupMessage`). */
  sendText(
    text: string,
    options?: { readonly customJudgeInvoker?: JudgeRouterInvoker },
  ): Promise<RunGroupTurnResult> {
    const started = this.callbacks.enqueueTurn({
      text,
      ...(options?.customJudgeInvoker ? { customJudgeInvoker: options.customJudgeInvoker } : {}),
      suppressErrors: false,
    })
    return this.trackTurnActivity(started.promise)
  }

  /** Enqueue a native DSH `UserMessage` (preserving images, files, and metadata). */
  private enqueueUserMessage(message: UserMessage): void {
    if (this.disposed) return
    const text = extractMessageTriggerText(message)
    if (!text) return
    const started = this.callbacks.enqueueTurn({
      text,
      userMessage: message,
      suppressErrors: true,
    })
    void this.trackTurnActivity(started.promise).catch(err => {
      this.callbacks.onError('group-chat:agent-turn', err)
    })
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    if (this.disposed) return
    if (!wakeup) {
      this.inbox.append(target, message)
      return
    }
    this.enqueueUserMessage(message)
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
      this.inbox.clear()
    }
    if (this.maintenanceAbort && !this.maintenanceAbort.signal.aborted) {
      this.maintenanceAbort.abort(cause)
    }
    this.callbacks.cancelRelay({
      abortActiveStream: true,
      cancelPendingQueue: !options.keepInbox,
    })
  }

  async whenIdle(): Promise<void> {
    let activity: Promise<void>
    do {
      activity = this.activityChain
      await activity
    } while (activity !== this.activityChain)
  }

  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.inFlightTurns > 0 || this.maintenanceAbort !== null) {
      throw new Error(`agent "${this.id}" already has active work`)
    }
    const abort = new AbortController()
    this.maintenanceAbort = abort
    const run = (async () => {
      try {
        return await task(abort.signal)
      } finally {
        if (this.maintenanceAbort === abort) {
          this.maintenanceAbort = null
        }
      }
    })()
    const prev = this.activityChain
    this.activityChain = Promise.all([
      prev,
      run.then(
        () => undefined,
        () => undefined,
      ),
    ]).then(() => undefined)
    return run
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancel({ kind: 'disposed' })
  }
}
