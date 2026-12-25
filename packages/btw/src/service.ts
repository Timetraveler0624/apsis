import { existsSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, dirname, resolve } from 'node:path'
import {
  ApsisHttpError,
  DEFAULT_APSIS_ACTION_BODY_BYTES,
  enforceApsisAuth,
  enforceApsisJsonContentType,
  enforceApsisMethod,
  readBoundedJsonBody,
  sendApsisJson,
  validateWithSchemastery,
} from '@apsis-ai/core-infra'
import type { Context } from '@deepseek-ai/cordis'
import {
  installModelSelection,
  type Agent,
  type AgentHandle,
  type AssistantStreamFrame,
  type PreStepDecision,
} from '@deepseek-ai/dsh-agent'
import type { AgentPresetRegistry } from '@deepseek-ai/dsh-agent-preset-registry'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {
  Session,
  SessionEvent,
  SessionHeader,
  SessionId,
} from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import z from '@deepseek-ai/schemastery'
import {
  buildAssistantPreview,
  buildBtwContextNoticeMessage,
  buildBtwPromotedNoticeMessage,
  buildBtwTitle,
  computeChildBtwMemoryMode,
  createBtwForkSession,
  extractAgentIdFromEvents,
  extractBtwMessagesFromEvents,
  extractBtwRecordsFromEvents,
  extractMemoryModeFromEvents,
  extractPresetFromEvents,
  normalizeBtwSessionId,
  resolveLocalBranchStartSeq,
  resolveStableHostContext,
  safeAppendPluginRecord,
  strictestMemoryMode,
  type LiveStreamOverlay,
  type LooseMemoryServiceForBtw,
} from './fork.js'
import { BtwIndexStore } from './store.js'
import {
  APSIS_SESSION_DELETED_EVENT,
  BTW_ACTIONS_PATH,
  BTW_CONTEXT_SOURCE_KIND,
  BTW_MESSAGES_PATH,
  BTW_PROMOTED_RECORD_TYPE,
  BTW_PROMOTED_SOURCE_KIND,
  BTW_SNAPSHOT_PATH,
  BtwError,
  type ApsisBtwService,
  type ApsisSessionDeletedDetail,
  type BtwBranchActionResult,
  type BtwBranchView,
  type BtwClientActionRequest,
  type BtwMessagesResult,
  type BtwPromotedRecord,
  type BtwSnapshotActionResult,
  type BtwSnapshotPayload,
  type PersistedBtwBranchRecord,
} from './types.js'

interface MutableLiveStreamBuffer {
  attemptId: string
  text: string
  reasoning: string
  toolCalls: Map<string, { callId: string; name: string; arguments: string }>
  startedAt: number
}

interface WorkspaceLike {
  readonly id?: string
  readonly cwd?: string
  readonly path?: string
  readonly sessionIds?: readonly SessionId[]
  attachSession?(sessionId: SessionId): Promise<void>
  detachSession?(sessionId: SessionId): Promise<void>
}

interface WorkspaceRegistryLike {
  list?(): readonly WorkspaceLike[]
}

interface SessionControllerLike {
  resolveAgent?(
    sessionId: SessionId,
  ): Promise<{ readonly agent: Agent } | { readonly error: unknown }>
}

interface SessionTitleLike {
  rename?(session: Session, title: string): Promise<unknown> | unknown
}

export interface BtwServiceOptions {
  readonly storageDir: string
  readonly getMaxBranchesPerParent: () => number
  readonly getStreamThrottleMs: () => number
  readonly onSnapshotChanged?: () => void
  readonly onInternalError?: (where: string, err: unknown) => void
}

function getService<T>(ctx: Context, key: string): T | undefined {
  return (ctx as unknown as { get?(name: string): T | undefined }).get?.(key)
}

function encodeDshSessionSegment(raw: string): string {
  if (raw.length === 0) return ''
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch
    } else {
      out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
    }
  }
  return out
}

function matchesDedicatedSessionDirName(parentDirName: string, rawSid: string): boolean {
  if (!parentDirName || !rawSid) return false
  const encodedSid = encodeDshSessionSegment(rawSid)
  const candidates = encodedSid && encodedSid !== rawSid ? [rawSid, encodedSid] : [rawSid]
  for (const candidate of candidates) {
    if (parentDirName === candidate) return true
    if (parentDirName === `session-${candidate}` || parentDirName === `s_${candidate}`) return true
    const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`(?:^|[-_.])${escaped}$`, 'u').test(parentDirName)) return true
  }
  return false
}

function isNotFoundPersistenceError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || /not[-_ ]?found/i.test(String(err))
}

export class BtwServiceImpl implements ApsisBtwService {
  readonly store: BtwIndexStore
  private readonly ownedHandles = new Map<string, AgentHandle>()
  private readonly disposerUnregisters = new Map<string, () => void>()
  private readonly streamRevisions = new Map<string, number>()
  private readonly liveStreams = new Map<string, MutableLiveStreamBuffer>()
  private readonly pendingUserPrompts = new Map<
    string,
    Array<{ readonly id: string; readonly text: string; readonly timestamp: number }>
  >()
  private readonly pendingCreatesByParent = new Map<string, number>()
  private readonly sessionLifecycleLocks = new Map<string, Promise<void>>()
  private readonly streamThrottleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly lastStreamEmitAt = new Map<string, number>()
  private readonly listeners = new Set<(snapshot: BtwSnapshotPayload) => void>()
  private readonly eventDisposers: Array<() => void> = []

  private reconcileInFlight: Promise<void> | undefined
  private reconcileQueued = false
  private revision = 1
  private disposed = false

  constructor(
    private readonly ctx: Context,
    private readonly options: BtwServiceOptions,
  ) {
    this.store = new BtwIndexStore(options.storageDir)
    this.attachEventListeners()
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  get indexFilePath(): string {
    return this.store.filePath
  }

  private attachEventListeners(): void {
    const on = (
      this.ctx as unknown as {
        on?: (event: string, listener: (...args: unknown[]) => void) => () => void
      }
    ).on
    if (typeof on !== 'function') return

    this.eventDisposers.push(
      on.call(this.ctx, 'agent/assistant-stream', (payload: unknown) => {
        try {
          const p = payload as { readonly agent?: Agent; readonly frame?: AssistantStreamFrame }
          if (!p?.agent || !p.frame) return
          this.handleAssistantStreamFrame(String(p.agent.id), p.frame)
        } catch (err) {
          this.options.onInternalError?.('btw:assistant-stream', err)
        }
      }),
    )

    this.eventDisposers.push(
      on.call(this.ctx, 'session/event', (sessionArg: unknown, eventArg: unknown) => {
        try {
          const session = sessionArg as Session | undefined
          const event = eventArg as SessionEvent | undefined
          if (!session || !event) return
          this.handleSessionEvent(session, event)
        } catch (err) {
          this.options.onInternalError?.('btw:session-event', err)
        }
      }),
    )

    this.eventDisposers.push(
      on.call(this.ctx, 'agent/status', (payload: unknown) => {
        try {
          const p = payload as { readonly agent?: Agent; readonly status?: string }
          if (!p?.agent) return
          const normId = normalizeBtwSessionId(String(p.agent.id))
          if (!this.store.has(normId)) return
          if (p.status === 'idle') {
            this.liveStreams.delete(normId)
            const hasInbox =
              ((p.agent.inbox?.nextStep?.length ?? 0) + (p.agent.inbox?.nextTurn?.length ?? 0)) > 0
            if (!hasInbox) {
              this.pendingUserPrompts.delete(normId)
            }
          }
          this.bumpStreamRevision(normId, true)
        } catch (err) {
          this.options.onInternalError?.('btw:agent-status', err)
        }
      }),
    )

    this.eventDisposers.push(
      on.call(this.ctx, 'agent/disposed', (payload: unknown) => {
        try {
          const p = payload as { readonly agent?: Agent }
          if (!p?.agent) return
          const normId = normalizeBtwSessionId(String(p.agent.id))
          this.clearLiveTracking(normId)
          if (this.store.has(normId)) {
            this.bumpStreamRevision(normId, true)
          }
        } catch (err) {
          this.options.onInternalError?.('btw:agent-disposed', err)
        }
      }),
    )

    // `api-session/removed` is emitted by DSH `dsh-api-session-controller` on ANY `session/disposed`
    // (including turning cold or detach prior to a failed disk purge). Only clear live runtime
    // tracking here; NEVER wipe the persisted branch index until permanent deletion commits!
    this.eventDisposers.push(
      on.call(this.ctx, 'api-session/removed', (removedSid: unknown) => {
        try {
          if (typeof removedSid !== 'string' || !removedSid.trim()) return
          const normId = normalizeBtwSessionId(removedSid)
          this.clearLiveTracking(normId)
          if (this.store.has(normId)) {
            this.bumpStreamRevision(normId, true)
          }
        } catch (err) {
          this.options.onInternalError?.('btw:session-removed', err)
        }
      }),
    )

    // Authoritative permanent deletion committed (`Y03`): prune the branch index ONLY after
    // durable disk deletion succeeds.
    this.eventDisposers.push(
      on.call(this.ctx, APSIS_SESSION_DELETED_EVENT, (deletedSid: unknown) => {
        try {
          if (typeof deletedSid !== 'string' || !deletedSid.trim()) return
          const normId = normalizeBtwSessionId(deletedSid)
          this.clearLiveTracking(normId)
          const removed = this.store.delete(normId, true)
          if (removed) {
            this.streamRevisions.delete(normId)
            this.emitChange()
          }
        } catch (err) {
          this.options.onInternalError?.('btw:session-deleted', err)
        }
      }),
    )

    // Zero-KV-cache-break `/btw` & promotion notices (`W-15`):
    // Insert strictly on `decision.kind === 'enter'` immediately before the first genuine local
    // human message (`source.kind === 'user'`), deduplicated after `localStartSeq` so nested
    // `/btw` branches forked from promoted branches still receive their own notice.
    this.eventDisposers.push(
      (
        on as unknown as (
          event: string,
          listener: (
            payload: { readonly agent?: Agent; readonly messages?: readonly import('@deepseek-ai/dsh-llm').UserMessage[] },
            next: () => Promise<PreStepDecision>,
          ) => Promise<PreStepDecision>,
        ) => () => void
      ).call(this.ctx, 'agent/pre-step', async (payload, next) => {
        const decision = await next()
        if (!decision || decision.kind !== 'enter') return decision
        try {
          return this.injectBtwNoticeIfNeeded(payload?.agent, decision)
        } catch (err) {
          this.options.onInternalError?.('btw:pre-step', err)
          return decision
        }
      }),
    )
  }

  private injectBtwNoticeIfNeeded(
    agent: Agent | undefined,
    decision: Extract<PreStepDecision, { kind: 'enter' }>,
  ): Extract<PreStepDecision, { kind: 'enter' }> {
    const session = agent?.session
    if (!session || session.header?.origin === 'subagent' || session.header?.origin === 'side') {
      return decision
    }

    // Only inject on a genuine human prompt step (never consumed by retries, regenerations,
    // tool continuations, or system trigger wakes).
    const firstHumanIdx = decision.messages.findIndex(
      m => (m?.source as { readonly kind?: string } | undefined)?.kind === 'user',
    )
    if (firstHumanIdx === -1) return decision

    const sid = String(session.id)
    const normId = normalizeBtwSessionId(sid)
    const storeRecord = this.store.get(normId)
    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
    const inheritedCount = Math.max(
      storeRecord?.inheritedEventCount ?? 0,
      Number(session.inheritedEventCount ?? 0),
    )
    const parsed = extractBtwRecordsFromEvents(events, inheritedCount)
    if (!storeRecord && !parsed.meta) return decision

    const localStartSeq = resolveLocalBranchStartSeq(events, inheritedCount)
    const parentSessionId =
      parsed.meta?.parentSessionId ??
      storeRecord?.parentSessionId ??
      (session.header?.parentSession ? String(session.header.parentSession) : '')
    if (!parentSessionId) return decision

    const memoryMode = computeChildBtwMemoryMode(
      strictestMemoryMode(
        extractMemoryModeFromEvents(events),
        parsed.meta?.memoryMode,
        storeRecord?.memoryMode,
      ),
    )

    // Reconcile durable promotion state between index store and session event log across cold resumes
    const isPromoted = parsed.promoted || Boolean(storeRecord?.promoted)
    if (storeRecord?.promoted && !parsed.promoted) {
      safeAppendPluginRecord(session, BTW_PROMOTED_RECORD_TYPE, {
        parentSessionId,
        promotedAt: storeRecord.promotedAt ?? Date.now(),
        memoryMode,
      })
    } else if (parsed.promoted && storeRecord && !storeRecord.promoted) {
      this.store.update(
        normId,
        {
          promoted: true,
          promotedAt: parsed.promotedAt ?? Date.now(),
        },
        true,
      )
    }

    let hasLocalContextNotice = decision.messages.some(
      m => (m?.source as { readonly kind?: string } | undefined)?.kind === BTW_CONTEXT_SOURCE_KIND,
    )
    let hasLocalPromotedNotice = decision.messages.some(
      m => (m?.source as { readonly kind?: string } | undefined)?.kind === BTW_PROMOTED_SOURCE_KIND,
    )

    for (const ev of events) {
      if (Number(ev.seq) < localStartSeq) continue
      if (ev.type !== 'user/message' || !ev.data || typeof ev.data !== 'object') continue
      const kind = (ev.data as { readonly source?: { readonly kind?: string } }).source?.kind
      if (kind === BTW_CONTEXT_SOURCE_KIND) hasLocalContextNotice = true
      else if (kind === BTW_PROMOTED_SOURCE_KIND) hasLocalPromotedNotice = true
    }

    const notice = !isPromoted
      ? hasLocalContextNotice
        ? null
        : buildBtwContextNoticeMessage({ parentSessionId, memoryMode })
      : hasLocalPromotedNotice
        ? null
        : buildBtwPromotedNoticeMessage({ parentSessionId, memoryMode })

    if (!notice) return decision

    const nextMessages = [
      ...decision.messages.slice(0, firstHumanIdx),
      notice,
      ...decision.messages.slice(firstHumanIdx),
    ]
    return {
      ...decision,
      messages: nextMessages,
    }
  }

  private clearLiveTracking(normId: string): void {
    this.liveStreams.delete(normId)
    this.pendingUserPrompts.delete(normId)
    const timer = this.streamThrottleTimers.get(normId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.streamThrottleTimers.delete(normId)
    }
    this.lastStreamEmitAt.delete(normId)
    this.ownedHandles.delete(normId)
    const unreg = this.disposerUnregisters.get(normId)
    if (unreg) {
      this.disposerUnregisters.delete(normId)
      try {
        unreg()
      } catch {
        // Ignore disposer registry errors
      }
    }
  }

  private handleAssistantStreamFrame(sessionId: string, frame: AssistantStreamFrame): void {
    const normId = normalizeBtwSessionId(sessionId)
    if (!this.store.has(normId)) return

    if (frame.type === 'start') {
      this.liveStreams.set(normId, {
        attemptId: String(frame.attemptId),
        text: '',
        reasoning: '',
        toolCalls: new Map(),
        startedAt: Date.now(),
      })
      this.bumpStreamRevision(normId, false)
      return
    }

    if (frame.type === 'chunk') {
      let buf = this.liveStreams.get(normId)
      if (!buf) {
        buf = {
          attemptId: String(frame.attemptId),
          text: '',
          reasoning: '',
          toolCalls: new Map(),
          startedAt: frame.time ?? Date.now(),
        }
        this.liveStreams.set(normId, buf)
      }
      const chunk = frame.chunk
      if (chunk.type === 'text-delta') {
        buf.text += chunk.text
      } else if (chunk.type === 'reasoning-delta') {
        buf.reasoning += chunk.text
      } else if (chunk.type === 'tool-call-delta') {
        const callId = String(chunk.id)
        const prev = buf.toolCalls.get(callId)
        buf.toolCalls.set(callId, {
          callId,
          name: chunk.name ?? prev?.name ?? 'tool',
          arguments: `${prev?.arguments ?? ''}${chunk.argumentsDelta ?? ''}`,
        })
      }
      this.bumpStreamRevision(normId, false)
      return
    }

    if (frame.type === 'end') {
      const hadLive = this.liveStreams.delete(normId)
      if (hadLive) {
        this.bumpStreamRevision(normId, true)
      }
    }
  }

  private handleSessionEvent(session: Session, event: SessionEvent): void {
    const normId = normalizeBtwSessionId(String(session.id))
    const record = this.store.get(normId)
    if (!record) return

    const seq = Number(event.seq)
    const localCutoff = Math.max(record.inheritedEventCount, Number(session.inheritedEventCount ?? 0))
    if (seq < localCutoff) return

    const rec = pluginRecordOf(event)
    if (rec?.type === BTW_PROMOTED_RECORD_TYPE) {
      if (!record.promoted) {
        const promotedAt =
          typeof (rec.data as { readonly promotedAt?: unknown } | undefined)?.promotedAt === 'number'
            ? (rec.data as { readonly promotedAt: number }).promotedAt
            : Date.now()
        this.store.update(normId, {
          promoted: true,
          promotedAt,
          updatedAt: Math.max(record.updatedAt, promotedAt),
        })
        this.emitChange()
      }
      return
    }

    if (
      event.type === 'user/message' ||
      event.type === 'assistant/message' ||
      event.type === 'tool/call' ||
      event.type === 'tool/result' ||
      event.type === 'turn/end'
    ) {
      if (event.type === 'user/message') {
        const msgData =
          event.data && typeof event.data === 'object'
            ? (event.data as {
                readonly id?: unknown
                readonly source?: { readonly kind?: string }
                readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: unknown }>
              })
            : undefined
        const msgKind = msgData?.source?.kind
        if (msgKind === BTW_CONTEXT_SOURCE_KIND || msgKind === BTW_PROMOTED_SOURCE_KIND) {
          return
        }
        const msgId = typeof msgData?.id === 'string' ? msgData.id : ''
        const msgText = Array.isArray(msgData?.content)
          ? msgData.content
              .filter(b => b?.type === 'text' && typeof b.text === 'string')
              .map(b => b.text as string)
              .join('\n')
              .trim()
          : ''
        const pendingList = this.pendingUserPrompts.get(normId)
        if (pendingList && pendingList.length > 0) {
          let removeIdx = msgId ? pendingList.findIndex(p => p.id === msgId) : -1
          if (removeIdx === -1 && msgText) {
            removeIdx = pendingList.findIndex(p => p.text === msgText)
          }
          if (removeIdx >= 0) {
            const remaining = pendingList.filter((_, idx) => idx !== removeIdx)
            if (remaining.length === 0) this.pendingUserPrompts.delete(normId)
            else this.pendingUserPrompts.set(normId, remaining)
          }
        }
      }
      const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
      const extracted = extractBtwMessagesFromEvents(events, localCutoff)
      const now = Date.now()
      const shouldPersist =
        event.type === 'user/message' ||
        event.type === 'assistant/message' ||
        event.type === 'turn/end'
      this.store.update(
        normId,
        {
          messageCount: extracted.messageCount,
          ...(extracted.lastAssistantPreview
            ? { lastAssistantPreview: extracted.lastAssistantPreview }
            : {}),
          updatedAt: now,
        },
        shouldPersist,
      )
      const immediate = event.type === 'assistant/message' || event.type === 'turn/end'
      if (event.type === 'assistant/message' || event.type === 'turn/end') {
        // Clear live stream overlay BEFORE bumping streamRevision so `getMessages` never renders
        // both the committed `assistant/message` and the stale live buffer simultaneously.
        this.liveStreams.delete(normId)
      }
      if (event.type === 'turn/end') {
        const pendingList = this.pendingUserPrompts.get(normId)
        if (pendingList && pendingList.length > 0) {
          const committedIds = new Set<string>()
          for (const ev of events) {
            if (Number(ev.seq) < localCutoff || ev.type !== 'user/message') continue
            const id = (ev.data as { readonly id?: unknown } | undefined)?.id
            if (typeof id === 'string' && id) committedIds.add(id)
          }
          const liveAgent = this.lookupLiveAgent(String(session.id))
          const inbox = liveAgent?.inbox
          const hasInboxField = inbox !== undefined && inbox !== null
          const queuedInbox = hasInboxField
            ? [...(inbox.nextStep ?? []), ...(inbox.nextTurn ?? [])]
            : []
          const remaining = pendingList.filter(p => !committedIds.has(p.id))
          if (remaining.length === 0) {
            this.pendingUserPrompts.delete(normId)
          } else if (
            hasInboxField &&
            queuedInbox.length === 0 &&
            liveAgent?.status === 'idle'
          ) {
            this.pendingUserPrompts.delete(normId)
          } else {
            this.pendingUserPrompts.set(normId, remaining)
          }
        }
      }
      this.bumpStreamRevision(normId, immediate)
    }
  }

  private bumpStreamRevision(normId: string, immediate: boolean): void {
    if (this.disposed) return
    const throttleMs = Math.max(30, Math.min(1000, Math.floor(this.options.getStreamThrottleMs())))
    const now = Date.now()
    const last = this.lastStreamEmitAt.get(normId) ?? 0

    const commit = (): void => {
      if (this.disposed) return
      const existingTimer = this.streamThrottleTimers.get(normId)
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer)
        this.streamThrottleTimers.delete(normId)
      }
      this.lastStreamEmitAt.set(normId, Date.now())
      this.streamRevisions.set(normId, (this.streamRevisions.get(normId) ?? 0) + 1)
      this.emitChange()
    }

    if (immediate || now - last >= throttleMs) {
      commit()
      return
    }

    if (!this.streamThrottleTimers.has(normId)) {
      const waitMs = Math.max(10, throttleMs - (now - last))
      const timer = setTimeout(() => {
        this.streamThrottleTimers.delete(normId)
        commit()
      }, waitMs)
      timer.unref?.()
      this.streamThrottleTimers.set(normId, timer)
    }
  }

  private isBranchRunning(sessionId: string): boolean {
    const agentsSvc = getService<Context['agents']>(this.ctx, 'agents')
    if (!agentsSvc) return false
    const direct = agentsSvc.get(sessionId as SessionId)
    if (direct) return direct.status === 'running'
    const norm = normalizeBtwSessionId(sessionId)
    if (norm !== sessionId) {
      const alt = agentsSvc.get(norm as SessionId)
      if (alt) return alt.status === 'running'
    }
    return false
  }

  private toBranchView(rec: PersistedBtwBranchRecord): BtwBranchView {
    const normId = normalizeBtwSessionId(rec.sessionId)
    const liveBuf = this.liveStreams.get(normId)
    const livePreview = liveBuf?.text ? buildAssistantPreview(liveBuf.text) : undefined
    const lastAssistantPreview = livePreview ?? rec.lastAssistantPreview
    return {
      sessionId: rec.sessionId,
      parentSessionId: rec.parentSessionId,
      ...(rec.agentId ? { agentId: rec.agentId } : {}),
      title: rec.title,
      firstQuestion: rec.firstQuestion,
      memoryMode: rec.memoryMode,
      promoted: rec.promoted,
      ...(rec.promotedAt !== undefined ? { promotedAt: rec.promotedAt } : {}),
      forkedAtSeq: rec.forkedAtSeq,
      inheritedEventCount: rec.inheritedEventCount,
      running: this.isBranchRunning(rec.sessionId),
      messageCount: rec.messageCount,
      ...(lastAssistantPreview ? { lastAssistantPreview } : {}),
      streamRevision: this.streamRevisions.get(normId) ?? 0,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    }
  }

  private emitChange(): void {
    if (this.disposed) return
    this.revision += 1
    this.options.onSnapshotChanged?.()
    if (this.listeners.size > 0) {
      const snap = this.getSnapshot()
      for (const listener of this.listeners) {
        try {
          listener(snap)
        } catch {
          // Isolate subscriber failures
        }
      }
    }
  }

  getSnapshot(): BtwSnapshotPayload {
    const records = this.store.list()
    const branches = records
      .map(rec => this.toBranchView(rec))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId))

    const branchesByParent: Record<string, BtwBranchView[]> = {}
    const hiddenSessionIds: string[] = []

    const unpromoted = branches
      .filter(b => !b.promoted)
      .sort((a, b) => a.createdAt - b.createdAt || a.sessionId.localeCompare(b.sessionId))

    for (const branch of unpromoted) {
      hiddenSessionIds.push(branch.sessionId)
      const list = branchesByParent[branch.parentSessionId] ?? []
      list.push(branch)
      branchesByParent[branch.parentSessionId] = list
    }

    return {
      revision: this.revision,
      branches,
      branchesByParent,
      hiddenSessionIds,
    }
  }

  subscribe(listener: (snapshot: BtwSnapshotPayload) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private lookupLiveAgent(sessionId: string): Agent | undefined {
    const agentsSvc = getService<Context['agents']>(this.ctx, 'agents')
    if (!agentsSvc) return undefined
    const direct = agentsSvc.get(sessionId as SessionId)
    if (direct) return direct
    const norm = normalizeBtwSessionId(sessionId)
    return norm !== sessionId ? agentsSvc.get(norm as SessionId) : undefined
  }

  private lookupLiveSession(sessionId: string): Session | undefined {
    const agent = this.lookupLiveAgent(sessionId)
    if (agent) return agent.session
    const sessionsSvc = getService<Context['sessions']>(this.ctx, 'sessions')
    if (!sessionsSvc) return undefined
    const direct = sessionsSvc.get(sessionId as SessionId)
    if (direct) return direct
    const norm = normalizeBtwSessionId(sessionId)
    return norm !== sessionId ? sessionsSvc.get(norm as SessionId) : undefined
  }

  private async readSessionEvents(
    sessionId: string,
  ): Promise<{
    readonly header?: SessionHeader
    readonly events: readonly SessionEvent[]
    readonly inheritedEventCount?: number
  }> {
    const live = this.lookupLiveSession(sessionId)
    if (live) {
      const events = typeof live.snapshotEvents === 'function' ? live.snapshotEvents() : []
      return {
        header: live.header,
        events,
        inheritedEventCount: Number(live.inheritedEventCount ?? 0),
      }
    }

    const sessionQuerySvc = getService<{
      observeSession?(
        id: SessionId,
      ): Promise<{
        readonly header: SessionHeader
        readonly events: readonly SessionEvent[]
        readonly inheritedEventCount?: number
        [Symbol.dispose]?: () => void
      }>
    }>(this.ctx, 'sessionQuery')

    if (sessionQuerySvc?.observeSession) {
      const trimmed = sessionId.trim()
      const norm = normalizeBtwSessionId(trimmed)
      const candidates = norm && norm !== trimmed ? [trimmed, norm] : [trimmed]
      for (const candidate of candidates) {
        try {
          const obs = await sessionQuerySvc.observeSession(candidate as SessionId)
          try {
            return {
              header: obs.header,
              events: [...obs.events],
              ...(typeof obs.inheritedEventCount === 'number'
                ? { inheritedEventCount: obs.inheritedEventCount }
                : {}),
            }
          } finally {
            obs[Symbol.dispose]?.()
          }
        } catch {
          // Try next candidate
        }
      }
    }

    return { events: [] }
  }

  private registerOwnedHandle(sessionId: string, handle: AgentHandle): void {
    const normId = normalizeBtwSessionId(sessionId)
    this.ownedHandles.set(normId, handle)
    const memorySvc = getService<LooseMemoryServiceForBtw>(this.ctx, 'apsisMemory')
    if (memorySvc?.registerSessionDisposer) {
      this.disposerUnregisters.get(normId)?.()
      const unreg = memorySvc.registerSessionDisposer(sessionId, async () => {
        await this.disposeOwnedHandle(sessionId)
      })
      this.disposerUnregisters.set(normId, unreg)
    }
  }

  private async disposeOwnedHandle(sessionId: string): Promise<void> {
    const normId = normalizeBtwSessionId(sessionId)
    const handle = this.ownedHandles.get(normId)
    this.ownedHandles.delete(normId)
    const unreg = this.disposerUnregisters.get(normId)
    if (unreg) {
      this.disposerUnregisters.delete(normId)
      try {
        unreg()
      } catch {
        // Ignore
      }
    }
    if (handle) {
      await handle.dispose()
    }
  }

  private async resolveOrResumeBranchAgent(record: PersistedBtwBranchRecord): Promise<Agent> {
    const live = this.lookupLiveAgent(record.sessionId)
    if (live) return live

    const controller = getService<SessionControllerLike>(this.ctx, 'sessionController')
    if (controller?.resolveAgent) {
      const res = await controller.resolveAgent(record.sessionId as SessionId)
      if ('agent' in res && res.agent) {
        return res.agent
      }
    }

    const stableCtx = resolveStableHostContext(this.ctx)
    const agentsSvc = getService<Context['agents']>(stableCtx, 'agents')
    if (agentsSvc && typeof agentsSvc.resume === 'function') {
      const { header, events } = await this.readSessionEvents(record.sessionId)
      const presets =
        getService<AgentPresetRegistry>(stableCtx, 'agentPresets') ??
        getService<AgentPresetRegistry>(this.ctx, 'agentPresets')
      const presetId = extractPresetFromEvents(events, header?.agentPreset)
      const resumeCall = () =>
        agentsSvc.resume({
          resumeSessionId: record.sessionId as SessionId,
          setup: async agentCtx => {
            installModelSelection(agentCtx)
            if (presets && typeof presets.mount === 'function') {
              await presets.mount(agentCtx, presetId)
            }
          },
        })
      const handle =
        typeof agentsSvc.withoutInitiator === 'function'
          ? await agentsSvc.withoutInitiator(resumeCall)
          : await resumeCall()
      this.registerOwnedHandle(record.sessionId, handle)
      return handle.agent
    }

    throw new BtwError(
      503,
      'APSIS_BTW_RESUME_UNAVAILABLE',
      `Unable to activate /btw branch "${record.sessionId}".`,
    )
  }

  async reconcileWithPersistence(): Promise<void> {
    if (this.disposed) return
    if (this.reconcileInFlight) {
      this.reconcileQueued = true
      return this.reconcileInFlight
    }
    const runLoop = async (): Promise<void> => {
      do {
        this.reconcileQueued = false
        await this.reconcileWithPersistenceOnce()
      } while (this.reconcileQueued && !this.disposed)
    }
    this.reconcileInFlight = runLoop().finally(() => {
      this.reconcileInFlight = undefined
    })
    return this.reconcileInFlight
  }

  private async reconcileWithPersistenceOnce(): Promise<void> {
    if (this.disposed) return

    const persistenceSvc = getService<{
      list?(): Promise<readonly { readonly header: SessionHeader }[]>
    }>(this.ctx, 'sessionPersistence')
    const sessionQuerySvc = getService<{
      observeSession?(
        id: SessionId,
      ): Promise<{
        readonly header: SessionHeader
        readonly events: readonly SessionEvent[]
        readonly inheritedEventCount?: number
        [Symbol.dispose]?: () => void
      }>
    }>(this.ctx, 'sessionQuery')
    const sessionsSvc = getService<Context['sessions']>(this.ctx, 'sessions')

    let persistedHeaders: readonly SessionHeader[] | null = null
    if (persistenceSvc?.list) {
      try {
        const listed = await persistenceSvc.list()
        persistedHeaders = listed.map(item => item.header).filter(Boolean)
      } catch {
        persistedHeaders = null
      }
    }

    const survivingNormalizedIds = new Set<string>()
    if (sessionsSvc) {
      for (const s of sessionsSvc.list()) {
        survivingNormalizedIds.add(normalizeBtwSessionId(String(s.id)))
      }
    }
    if (persistedHeaders) {
      for (const h of persistedHeaders) {
        survivingNormalizedIds.add(normalizeBtwSessionId(String(h.id)))
      }
    }

    let mutated = false

    // 1. Prune entries whose session no longer exists on disk or in memory (only when persistence listing succeeded)
    if (persistedHeaders !== null) {
      for (const rec of this.store.list()) {
        const normId = normalizeBtwSessionId(rec.sessionId)
        if (!survivingNormalizedIds.has(normId)) {
          this.store.delete(normId, false)
          this.streamRevisions.delete(normId)
          mutated = true
        }
      }
    }

    // 2. Discover or reconcile `/btw` branches from persisted headers carrying `parentSession`
    if (persistedHeaders && sessionQuerySvc?.observeSession) {
      for (const header of persistedHeaders) {
        if (header.origin === 'subagent' || header.origin === 'side') continue
        const sid = String(header.id)
        const normId = normalizeBtwSessionId(sid)
        const existing = this.store.get(normId)
        if (!existing && !header.parentSession) continue

        try {
          const obs = await sessionQuerySvc.observeSession(header.id)
          try {
            const obsInherited = Number(obs.inheritedEventCount ?? 0)
            const parsed = extractBtwRecordsFromEvents(obs.events, obsInherited)
            if (!parsed.meta && !existing) continue

            const inheritedCount = Math.max(
              parsed.meta?.inheritedEventCount ?? existing?.inheritedEventCount ?? 0,
              obsInherited,
            )
            const msgStats = extractBtwMessagesFromEvents(obs.events, inheritedCount)
            const logMode = extractMemoryModeFromEvents(obs.events)
            const memoryMode = computeChildBtwMemoryMode(
              strictestMemoryMode(logMode, parsed.meta?.memoryMode, existing?.memoryMode),
            )
            const agentId =
              parsed.meta?.agentId ?? existing?.agentId ?? extractAgentIdFromEvents(obs.events)
            const parentSessionId =
              parsed.meta?.parentSessionId ??
              existing?.parentSessionId ??
              (header.parentSession ? String(header.parentSession) : '')
            if (!parentSessionId) continue

            const promoted = parsed.promoted || Boolean(existing?.promoted)
            const promotedAt = parsed.promotedAt ?? existing?.promotedAt
            const firstQuestion =
              parsed.meta?.firstQuestion ??
              existing?.firstQuestion ??
              msgStats.items.find(i => i.role === 'user')?.text ??
              ''
            const title =
              parsed.meta?.title ?? existing?.title ?? buildBtwTitle(firstQuestion)
            const createdAt = parsed.meta?.createdAt ?? existing?.createdAt ?? header.createdAt
            const lastEventTime = obs.events.at(-1)?.time ?? createdAt
            const updatedAt = Math.max(existing?.updatedAt ?? 0, lastEventTime, createdAt)

            const nextRecord: PersistedBtwBranchRecord = {
              sessionId: sid,
              parentSessionId,
              ...(agentId ? { agentId } : {}),
              title,
              firstQuestion,
              memoryMode,
              promoted,
              ...(promotedAt !== undefined ? { promotedAt } : {}),
              forkedAtSeq: parsed.meta?.forkedAtSeq ?? existing?.forkedAtSeq ?? Math.max(0, inheritedCount - 1),
              inheritedEventCount: inheritedCount,
              messageCount: msgStats.messageCount,
              ...(msgStats.lastAssistantPreview
                ? { lastAssistantPreview: msgStats.lastAssistantPreview }
                : existing?.lastAssistantPreview
                  ? { lastAssistantPreview: existing.lastAssistantPreview }
                  : {}),
              createdAt,
              updatedAt,
            }

            if (JSON.stringify(existing) !== JSON.stringify(nextRecord)) {
              this.store.upsert(nextRecord, false)
              mutated = true
            }
          } finally {
            obs[Symbol.dispose]?.()
          }
        } catch {
          // Ignore individual unreadable cold logs during startup scan
        }
      }
    }

    if (mutated) {
      this.store.save()
      this.emitChange()
    }
  }

  async createBranch(parentSessionId: string, question: string): Promise<BtwBranchActionResult> {
    const trimmedParent = parentSessionId.trim()
    const trimmedQuestion = question.trim()
    if (!trimmedParent) {
      throw new BtwError(400, 'APSIS_BTW_INVALID_PARENT', 'parentSessionId is required.')
    }
    if (!trimmedQuestion) {
      throw new BtwError(400, 'APSIS_BTW_EMPTY_QUESTION', 'question is required.')
    }

    const parentRecord = this.store.get(trimmedParent)
    if (parentRecord && !parentRecord.promoted) {
      throw new BtwError(
        400,
        'APSIS_BTW_INVALID_PARENT',
        'Cannot start a /btw side question from an unpromoted /btw branch. Promote it first.',
      )
    }

    const parentKey = normalizeBtwSessionId(trimmedParent)
    const maxPerParent = Math.max(1, Math.floor(this.options.getMaxBranchesPerParent()))
    const existingCount = this.store.listUnpromotedByParent(trimmedParent).length
    const inFlightCount = this.pendingCreatesByParent.get(parentKey) ?? 0
    if (existingCount + inFlightCount >= maxPerParent) {
      throw new BtwError(
        409,
        'APSIS_BTW_LIMIT_REACHED',
        `Parent session "${trimmedParent}" already reached the maximum of ${String(maxPerParent)} unpromoted /btw branches.`,
      )
    }

    // Synchronously reserve a concurrency slot BEFORE the first await so concurrent creates
    // cannot exceed `maxBranchesPerParent`.
    this.pendingCreatesByParent.set(parentKey, inFlightCount + 1)
    try {
      const created = await createBtwForkSession(this.ctx, {
        parentSessionId: trimmedParent,
        question: trimmedQuestion,
      })

      this.registerOwnedHandle(created.sessionId, created.handle)

      const record: PersistedBtwBranchRecord = {
        sessionId: created.sessionId,
        parentSessionId: created.parentSessionId,
        ...(created.agentId ? { agentId: created.agentId } : {}),
        title: created.title,
        firstQuestion: created.firstQuestion,
        memoryMode: created.memoryMode,
        promoted: false,
        forkedAtSeq: created.forkedAtSeq,
        inheritedEventCount: created.inheritedEventCount,
        messageCount: 1,
        createdAt: created.createdAt,
        updatedAt: created.createdAt,
      }

      const normId = normalizeBtwSessionId(created.sessionId)
      this.store.upsert(record, true)
      this.streamRevisions.set(normId, 1)

      // Dispatch the side question concurrently on the child agent without interrupting parent!
      const userMessage = createUserMessage({
        content: [{ type: 'text', text: created.firstQuestion }],
        source: { kind: 'user' },
      })
      const pending = this.pendingUserPrompts.get(normId) ?? []
      pending.push({
        id: String(userMessage.id),
        text: created.firstQuestion,
        timestamp: created.createdAt,
      })
      this.pendingUserPrompts.set(normId, pending)
      created.handle.agent.followup(userMessage)

      this.emitChange()
      const snapshot = this.getSnapshot()
      const branch = this.toBranchView(this.store.get(normId) ?? record)
      return {
        ok: true,
        branch,
        snapshot,
      }
    } finally {
      const remaining = (this.pendingCreatesByParent.get(parentKey) ?? 1) - 1
      if (remaining <= 0) this.pendingCreatesByParent.delete(parentKey)
      else this.pendingCreatesByParent.set(parentKey, remaining)
    }
  }

  async followupBranch(sessionId: string, text: string): Promise<BtwBranchActionResult> {
    const trimmedSid = sessionId.trim()
    const trimmedText = text.trim()
    if (!trimmedSid) {
      throw new BtwError(400, 'APSIS_BTW_INVALID_SESSION', 'sessionId is required.')
    }
    if (!trimmedText) {
      throw new BtwError(400, 'APSIS_BTW_EMPTY_TEXT', 'Follow-up text cannot be empty.')
    }

    const record = this.store.get(trimmedSid)
    if (!record) {
      throw new BtwError(404, 'APSIS_BTW_NOT_FOUND', `/btw branch "${trimmedSid}" not found.`)
    }

    const agent = await this.resolveOrResumeBranchAgent(record)

    // Only lock after cold resume if the session mode is not already locked to `record.memoryMode`
    // (avoiding redundant lock writes on every follow-up while keeping Prefix KV Cache intact).
    const memorySvc = getService<LooseMemoryServiceForBtw>(this.ctx, 'apsisMemory')
    try {
      const currentMode = memorySvc?.getSessionMode?.(agent.session)
      if (currentMode !== record.memoryMode) {
        memorySvc?.lockForkSessionMode?.(agent.session, record.memoryMode, {
          parentSessionId: record.parentSessionId,
          ...(record.agentId ? { agentId: record.agentId } : {}),
          isBtwSession: true,
        })
      }
    } catch {
      // Ignore if memory service unavailable
    }

    const now = Date.now()
    const normId = normalizeBtwSessionId(record.sessionId)
    const userMessage = createUserMessage({
      content: [{ type: 'text', text: trimmedText }],
      source: { kind: 'user' },
    })
    const pending = this.pendingUserPrompts.get(normId) ?? []
    pending.push({
      id: String(userMessage.id),
      text: trimmedText,
      timestamp: now,
    })
    this.pendingUserPrompts.set(normId, pending)
    agent.followup(userMessage)

    const updated =
      this.store.update(normId, {
        updatedAt: now,
      }) ?? record
    this.bumpStreamRevision(normId, true)

    return {
      ok: true,
      branch: this.toBranchView(updated),
      snapshot: this.getSnapshot(),
    }
  }

  async cancelBranch(sessionId: string): Promise<BtwSnapshotActionResult> {
    const trimmedSid = sessionId.trim()
    if (!trimmedSid) {
      throw new BtwError(400, 'APSIS_BTW_INVALID_SESSION', 'sessionId is required.')
    }
    const record = this.store.get(trimmedSid)
    if (!record) {
      throw new BtwError(404, 'APSIS_BTW_NOT_FOUND', `/btw branch "${trimmedSid}" not found.`)
    }

    const normId = normalizeBtwSessionId(record.sessionId)
    const liveAgent = this.lookupLiveAgent(record.sessionId)
    if (liveAgent && typeof liveAgent.cancel === 'function') {
      liveAgent.cancel({ kind: 'user' })
    }
    this.liveStreams.delete(normId)
    this.pendingUserPrompts.delete(normId)
    this.bumpStreamRevision(normId, true)

    return {
      ok: true,
      snapshot: this.getSnapshot(),
    }
  }

  private async attachPromotedSessionToParentWorkspace(
    childSessionId: string,
    parentSessionId: string,
    cwd?: string,
  ): Promise<void> {
    const registry = getService<WorkspaceRegistryLike>(this.ctx, 'workspaceRegistry')
    if (!registry?.list) return
    const workspaces = (() => {
      try {
        return registry.list?.() ?? []
      } catch {
        return []
      }
    })()
    if (workspaces.length === 0) return

    const childNorm = normalizeBtwSessionId(childSessionId)
    const parentNorm = normalizeBtwSessionId(parentSessionId)

    // Already attached to a workspace? Nothing to do.
    for (const ws of workspaces) {
      if (ws.sessionIds?.some(id => normalizeBtwSessionId(String(id)) === childNorm)) {
        return
      }
    }

    const parentWorkspace =
      workspaces.find(ws =>
        ws.sessionIds?.some(id => normalizeBtwSessionId(String(id)) === parentNorm),
      ) ??
      (cwd
        ? workspaces.find(ws => (ws.cwd ?? ws.path) === cwd)
        : undefined)

    if (parentWorkspace?.attachSession) {
      try {
        await parentWorkspace.attachSession(childSessionId as SessionId)
      } catch {
        // Best-effort workspace attachment
      }
    }
  }

  private async withSessionLifecycleLock<T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = normalizeBtwSessionId(sessionId)
    const prev = this.sessionLifecycleLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const nextGate = new Promise<void>(resolve => {
      release = resolve
    })
    const tail = prev.then(
      () => nextGate,
      () => nextGate,
    )
    this.sessionLifecycleLocks.set(key, tail)
    await prev.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (this.sessionLifecycleLocks.get(key) === tail) {
        this.sessionLifecycleLocks.delete(key)
      }
    }
  }

  async promoteBranch(sessionId: string): Promise<BtwBranchActionResult> {
    const trimmedSid = sessionId.trim()
    if (!trimmedSid) {
      throw new BtwError(400, 'APSIS_BTW_INVALID_SESSION', 'sessionId is required.')
    }
    return this.withSessionLifecycleLock(trimmedSid, async () => {
      const record = this.store.get(trimmedSid)
      if (!record) {
        throw new BtwError(404, 'APSIS_BTW_NOT_FOUND', `/btw branch "${trimmedSid}" not found.`)
      }

      if (record.promoted) {
        return {
          ok: true,
          branch: this.toBranchView(record),
          snapshot: this.getSnapshot(),
        }
      }

      const promotedAt = Date.now()
      let session = this.lookupLiveSession(record.sessionId)
      if (!session) {
        try {
          const agent = await this.resolveOrResumeBranchAgent(record)
          session = agent.session
        } catch {
          session = undefined
        }
      }

      if (session) {
        const promotedRecord: BtwPromotedRecord = {
          parentSessionId: record.parentSessionId,
          promotedAt,
          memoryMode: record.memoryMode,
        }
        safeAppendPluginRecord(session, BTW_PROMOTED_RECORD_TYPE, promotedRecord)

        // Flush durable promoted marker best-effort so cold restarts immediately recognize detachment
        const parallel = (
          this.ctx as unknown as {
            parallel?: (event: string, ...args: unknown[]) => Promise<unknown>
          }
        ).parallel
        if (typeof parallel === 'function') {
          try {
            await parallel.call(this.ctx, 'session/flush', session)
          } catch {
            // Ignore flush errors in minimal host setups
          }
        }

        // Best-effort friendly formal session title
        const titleSvc = getService<SessionTitleLike>(this.ctx, 'sessionTitle')
        if (titleSvc?.rename && record.title) {
          try {
            await titleSvc.rename(session, record.title)
          } catch {
            // Ignore title errors
          }
        }
      }

      // Notify memory service so promoted session is detached from parent cascade delete
      // while strictly preserving its locked `readonly` / `incognito` memory mode!
      const memorySvc = getService<LooseMemoryServiceForBtw>(this.ctx, 'apsisMemory')
      try {
        memorySvc?.markBtwSessionPromoted?.(session ?? record.sessionId)
      } catch {
        // Ignore if memory plugin is unmounted
      }

      // Attach to parent workspace if needed so the promoted session shows in the right workspace
      await this.attachPromotedSessionToParentWorkspace(
        record.sessionId,
        record.parentSessionId,
        session?.header?.cwd,
      )

      const normId = normalizeBtwSessionId(record.sessionId)

      // Transfer session teardown ownership away from `@apsis-ai/btw`'s ephemeral plugin disposer
      // so hot-unloading `btw` neither disposes the formal AgentLoop nor strips `apsisMemory`'s
      // ability to later delete the promoted formal session (`Y01`).
      const promotedHandle = this.ownedHandles.get(normId)
      const btwUnreg = this.disposerUnregisters.get(normId)
      if (btwUnreg) {
        this.disposerUnregisters.delete(normId)
        try {
          btwUnreg()
        } catch {
          // Ignore
        }
        if (promotedHandle && memorySvc?.registerSessionDisposer) {
          try {
            memorySvc.registerSessionDisposer(record.sessionId, () => promotedHandle.dispose())
          } catch {
            // Ignore if memory plugin is unavailable
          }
        }
      }

      const updated =
        this.store.update(normId, {
          promoted: true,
          promotedAt,
          updatedAt: promotedAt,
        }) ?? {
          ...record,
          promoted: true,
          promotedAt,
          updatedAt: promotedAt,
        }

      this.emitChange()
      return {
        ok: true,
        branch: this.toBranchView(updated),
        snapshot: this.getSnapshot(),
      }
    })
  }

  async deleteBranch(sessionId: string): Promise<BtwSnapshotActionResult> {
    const trimmedSid = sessionId.trim()
    if (!trimmedSid) {
      throw new BtwError(400, 'APSIS_BTW_INVALID_SESSION', 'sessionId is required.')
    }

    return this.withSessionLifecycleLock(trimmedSid, async () => {
      const record = this.store.get(trimmedSid)
      if (!record) {
        throw new BtwError(404, 'APSIS_BTW_NOT_FOUND', `/btw branch "${trimmedSid}" not found.`)
      }

      const normId = normalizeBtwSessionId(record.sessionId)

      // Guard #11 (`Y01`/`Y02`): Immediately reject deleting any already-promoted formal session
      // under the shared promote/delete lock (checking in-memory store, persisted index, AND
      // live/observed session event log) BEFORE cancelling, detaching, deleting, or emitting events!
      if (record.promoted) {
        throw new BtwError(
          409,
          'APSIS_BTW_ALREADY_PROMOTED',
          `Session "${record.sessionId}" has already been promoted to a formal session and cannot be deleted via /btw.`,
        )
      }
      const persistedPromoted = this.store.readPersistedPromotedFlag(record.sessionId)
      const { events: latestEvents, inheritedEventCount: latestInherited } =
        await this.readSessionEvents(record.sessionId)
      const parsedLatest = extractBtwRecordsFromEvents(
        latestEvents,
        Math.max(record.inheritedEventCount, latestInherited ?? 0),
      )
      if (persistedPromoted || parsedLatest.promoted) {
        const promotedAt = parsedLatest.promotedAt ?? Date.now()
        this.store.update(
          normId,
          {
            promoted: true,
            promotedAt,
            updatedAt: Math.max(record.updatedAt, promotedAt),
          },
          true,
        )
        this.emitChange()
        throw new BtwError(
          409,
          'APSIS_BTW_ALREADY_PROMOTED',
          `Session "${record.sessionId}" has already been promoted to a formal session and cannot be deleted via /btw.`,
        )
      }

      const rawSid = record.sessionId
      const sidCandidates = normId && normId !== rawSid ? [rawSid, normId] : [rawSid]
      const persistenceSvc = getService<{
        delete?(id: SessionId): Promise<void>
        stat?(id: SessionId): Promise<{ location?: { kind: string; path: string } } | undefined>
        flush?(): Promise<void>
      }>(this.ctx, 'sessionPersistence')
      const statStored = async (): Promise<{
        readonly matchedId: string
        readonly snap: { location?: { kind: string; path: string } }
      } | null> => {
        if (typeof persistenceSvc?.stat !== 'function') return null
        for (const cand of sidCandidates) {
          try {
            const snap = await persistenceSvc.stat(cand as SessionId)
            if (snap) return { matchedId: cand, snap }
          } catch (err) {
            if (!isNotFoundPersistenceError(err)) throw err
          }
        }
        return null
      }

      const memorySvc = getService<LooseMemoryServiceForBtw>(this.ctx, 'apsisMemory')

      // Unified authoritative persistence pre-check BEFORE cancelling a running agent, detaching,
      // or mutating memory (`Y02`/`Y03`): fail closed on SQLite or any backend lacking both
      // `delete()` and a valid materialized `location.path`!
      if (!memorySvc?.deleteSessionCascade) {
        const canDeleteAuthoritatively =
          Boolean(persistenceSvc) &&
          (typeof persistenceSvc?.delete === 'function' || typeof persistenceSvc?.stat === 'function')
        if (!canDeleteAuthoritatively || !persistenceSvc) {
          throw new BtwError(
            503,
            'APSIS_BTW_DELETE_UNAVAILABLE',
            'Authoritative session persistence is unavailable to permanently delete this /btw branch.',
          )
        }
      }
      if (persistenceSvc && typeof persistenceSvc.delete !== 'function') {
        if (typeof persistenceSvc.stat !== 'function') {
          throw new BtwError(
            503,
            'APSIS_BTW_DELETE_UNAVAILABLE',
            'Session persistence backend does not support permanent deletion for this /btw branch.',
          )
        }
        if (typeof persistenceSvc.flush === 'function') {
          try {
            await persistenceSvc.flush()
          } catch {
            // Best-effort pre-flush to materialize pending file path before stat
          }
        }
        const preStored = await statStored()
        const prePath =
          typeof preStored?.snap.location?.path === 'string'
            ? preStored.snap.location.path.trim()
            : ''
        if (preStored && (!prePath || !existsSync(prePath))) {
          throw new BtwError(
            503,
            'APSIS_BTW_DELETE_UNAVAILABLE',
            'Session persistence backend does not support permanent deletion for this /btw branch.',
          )
        }
      }

      const liveAgent = this.lookupLiveAgent(record.sessionId)
      if (liveAgent && liveAgent.status === 'running') {
        try {
          liveAgent.cancel({ kind: 'user' })
          await Promise.race([
            liveAgent.whenIdle?.() ?? Promise.resolve(),
            new Promise<void>(resolve => setTimeout(resolve, 2_000)),
          ])
        } catch {
          // Proceed with forced teardown
        }
      }

      if (memorySvc?.deleteSessionCascade) {
        // Authoritative delete FIRST: if disk/cascade deletion fails, preserve the index entry
        // and propagate the error instead of silently dropping an undeleted branch!
        await memorySvc.deleteSessionCascade(record.sessionId, { forbidLive: false })
      } else {
        if (!persistenceSvc) {
          throw new BtwError(
            503,
            'APSIS_BTW_DELETE_UNAVAILABLE',
            'Authoritative session persistence is unavailable to permanently delete this /btw branch.',
          )
        }

        await this.disposeOwnedHandle(rawSid)
        const residualAgent = this.lookupLiveAgent(rawSid) as
          | (Agent & { dispose?(): Promise<void> | void })
          | undefined
        if (residualAgent && typeof residualAgent.dispose === 'function') {
          await residualAgent.dispose()
        }
        const sessionsSvc = getService<{ detach?(id: SessionId): boolean }>(this.ctx, 'sessions')
        try {
          sessionsSvc?.detach?.(rawSid as SessionId)
        } catch {
          // Ignore
        }

        if (typeof persistenceSvc.flush === 'function') {
          try {
            await persistenceSvc.flush()
          } catch {
            // Best-effort flush to release file descriptors before deleting
          }
        }

        if (typeof persistenceSvc.delete === 'function') {
          try {
            await persistenceSvc.delete(rawSid as SessionId)
          } catch (err) {
            if (!isNotFoundPersistenceError(err)) {
              throw err
            }
          }
          const postStored = await statStored()
          if (postStored) {
            throw new BtwError(
              500,
              'APSIS_BTW_DELETE_FAILED',
              `Persisted session "${rawSid}" remained after deletion attempt.`,
            )
          }
        } else {
          const stored = await statStored()
          if (stored) {
            const locPath =
              typeof stored.snap.location?.path === 'string'
                ? stored.snap.location.path.trim()
                : ''
            if (!locPath || !existsSync(locPath)) {
              throw new BtwError(
                503,
                'APSIS_BTW_DELETE_UNAVAILABLE',
                'Session persistence backend does not support permanent deletion for this /btw branch.',
              )
            }
            const absLoc = resolve(locPath)
            const parentDir = dirname(absLoc)
            const parentName = basename(parentDir)
            const targetToRemove = matchesDedicatedSessionDirName(parentName, stored.matchedId)
              ? parentDir
              : absLoc
            try {
              rmSync(targetToRemove, {
                recursive: targetToRemove === parentDir,
                force: false,
                maxRetries: 3,
                retryDelay: 60,
              })
            } catch (err) {
              if (!isNotFoundPersistenceError(err)) {
                throw err
              }
            }
            const postStored = await statStored()
            if (postStored) {
              throw new BtwError(
                500,
                'APSIS_BTW_DELETE_FAILED',
                `Persisted session "${rawSid}" remained after deletion attempt.`,
              )
            }
          }
        }

        // Trigger best-effort sessionQuery FTS reconciliation so cold search drops the deleted row
        const sessionQuerySvc = getService<{
          searchSessions?(req: { query: string; limit: number }): Promise<unknown>
        }>(this.ctx, 'sessionQuery')
        if (typeof sessionQuerySvc?.searchSessions === 'function') {
          try {
            await sessionQuerySvc.searchSessions({
              query: 'apsis_btw_delete_reconcile_probe',
              limit: 1,
            })
          } catch {
            // Ignore search disabled or empty corpus errors
          }
        }

        const registry = getService<
          WorkspaceRegistryLike & {
            unarchiveSession?(id: SessionId): Promise<void>
            unpinSession?(id: SessionId): Promise<void>
          }
        >(this.ctx, 'workspaceRegistry')
        if (registry) {
          try {
            await registry.unarchiveSession?.(rawSid as SessionId)
          } catch {
            // Ignore
          }
          try {
            await registry.unpinSession?.(rawSid as SessionId)
          } catch {
            // Ignore
          }
          if (registry.list) {
            for (const ws of registry.list()) {
              try {
                await ws.detachSession?.(rawSid as SessionId)
              } catch {
                // Ignore
              }
            }
          }
        }

        const emit = (
          this.ctx as unknown as { emit?: (event: string, ...args: unknown[]) => void }
        ).emit
        if (typeof emit === 'function') {
          const detail: ApsisSessionDeletedDetail = {
            primarySessionId: rawSid,
            cascadedSessionIds: [rawSid],
            source: 'btw-delete',
          }
          try {
            emit.call(this.ctx, APSIS_SESSION_DELETED_EVENT, rawSid as SessionId, detail)
          } catch {
            // Ignore
          }
          try {
            emit.call(this.ctx, 'api-session/removed', rawSid as SessionId)
          } catch {
            // Ignore
          }
        }
      }

      // Commit index removal ONLY after authoritative delete succeeds
      this.clearLiveTracking(normId)
      this.store.delete(normId, true)
      this.streamRevisions.delete(normId)
      this.emitChange()

      return {
        ok: true,
        snapshot: this.getSnapshot(),
      }
    })
  }

  async getMessages(sessionId: string): Promise<BtwMessagesResult> {
    const trimmedSid = sessionId.trim()
    if (!trimmedSid) {
      throw new BtwError(400, 'APSIS_BTW_INVALID_SESSION', 'sessionId is required.')
    }
    const record = this.store.get(trimmedSid)
    if (!record) {
      throw new BtwError(404, 'APSIS_BTW_NOT_FOUND', `/btw branch "${trimmedSid}" not found.`)
    }

    const normId = normalizeBtwSessionId(record.sessionId)
    const { events, inheritedEventCount } = await this.readSessionEvents(record.sessionId)
    const cutoff = Math.max(record.inheritedEventCount, inheritedEventCount ?? 0)
    const liveBuf = this.liveStreams.get(normId)
    const overlay: LiveStreamOverlay | undefined = liveBuf
      ? {
          attemptId: liveBuf.attemptId,
          text: liveBuf.text,
          reasoning: liveBuf.reasoning,
          toolCalls: liveBuf.toolCalls,
          startedAt: liveBuf.startedAt,
        }
      : undefined

    const extracted = extractBtwMessagesFromEvents(events, cutoff, overlay)
    const items = [...extracted.items]

    // Include any queued-or-claimed-but-not-yet-committed user prompt from live inbox &
    // `pendingUserPrompts` so the right-wing card never flickers empty during `agent/pre-step`.
    const liveAgent = this.lookupLiveAgent(record.sessionId)
    const pendingInbox = [
      ...(liveAgent?.inbox?.nextStep ?? []),
      ...(liveAgent?.inbox?.nextTurn ?? []),
    ]
    const trackedPending = this.pendingUserPrompts.get(normId) ?? []
    if (pendingInbox.length > 0 || trackedPending.length > 0) {
      const seenIds = new Set(items.map(it => it.id))
      let nextSeq = (items.at(-1)?.seq ?? cutoff) + 1
      for (const pending of pendingInbox) {
        if (!pending || pending.source?.kind !== 'user') continue
        const pid = typeof pending.id === 'string' && pending.id ? pending.id : `btw-pending-${String(nextSeq)}`
        if (seenIds.has(pid)) continue
        const text = (pending.content ?? [])
          .filter(
            (b): b is { readonly type: 'text'; readonly text: string } =>
              Boolean(b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string'),
          )
          .map(b => b.text)
          .join('\n')
          .trim()
        if (!text) continue
        seenIds.add(pid)
        items.push({
          id: pid,
          seq: nextSeq,
          role: 'user',
          text,
          timestamp: Date.now(),
        })
        nextSeq += 1
      }
      for (const tracked of trackedPending) {
        if (!tracked.text || seenIds.has(tracked.id)) continue
        seenIds.add(tracked.id)
        items.push({
          id: tracked.id,
          seq: nextSeq,
          role: 'user',
          text: tracked.text,
          timestamp: tracked.timestamp,
        })
        nextSeq += 1
      }
    }

    const totalMsgCount = items.filter(it => it.role === 'user' || it.role === 'assistant').length
    if (
      totalMsgCount !== record.messageCount ||
      (extracted.lastAssistantPreview &&
        extracted.lastAssistantPreview !== record.lastAssistantPreview)
    ) {
      this.store.update(
        normId,
        {
          messageCount: totalMsgCount,
          ...(extracted.lastAssistantPreview
            ? { lastAssistantPreview: extracted.lastAssistantPreview }
            : {}),
        },
        false,
      )
    }

    return {
      ok: true,
      sessionId: record.sessionId,
      running: this.isBranchRunning(record.sessionId),
      memoryMode: record.memoryMode,
      streamRevision: this.streamRevisions.get(normId) ?? 0,
      items,
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const disposeListener of this.eventDisposers.splice(0, this.eventDisposers.length)) {
      try {
        disposeListener()
      } catch {
        // Ignore
      }
    }
    for (const timer of this.streamThrottleTimers.values()) {
      clearTimeout(timer)
    }
    this.streamThrottleTimers.clear()
    this.liveStreams.clear()
    this.pendingUserPrompts.clear()
    this.pendingCreatesByParent.clear()
    this.lastStreamEmitAt.clear()
    this.listeners.clear()

    for (const unreg of this.disposerUnregisters.values()) {
      try {
        unreg()
      } catch {
        // Ignore
      }
    }
    this.disposerUnregisters.clear()

    // Never dispose handles for already-promoted formal sessions when `@apsis-ai/btw` unloads/hot-reloads!
    const handlesToDispose: AgentHandle[] = []
    for (const [normId, handle] of this.ownedHandles.entries()) {
      const rec = this.store.get(normId)
      if (rec?.promoted) continue
      handlesToDispose.push(handle)
    }
    this.ownedHandles.clear()
    await Promise.allSettled(handlesToDispose.map(h => h.dispose()))
  }
}

const BTW_ACTION_SCHEMAS: Readonly<Record<string, z<unknown>>> = {
  create: z.object({
    action: z.const('create').required(),
    parentSessionId: z.string().required(),
    question: z.string().required(),
  }),
  followup: z.object({
    action: z.const('followup').required(),
    sessionId: z.string().required(),
    text: z.string().required(),
  }),
  cancel: z.object({
    action: z.const('cancel').required(),
    sessionId: z.string().required(),
  }),
  promote: z.object({
    action: z.const('promote').required(),
    sessionId: z.string().required(),
  }),
  delete: z.object({
    action: z.const('delete').required(),
    sessionId: z.string().required(),
  }),
  getMessages: z.object({
    action: z.const('getMessages').required(),
    sessionId: z.string().required(),
  }),
}

function sendBtwRouteError(
  res: ServerResponse,
  err: unknown,
  onInternalError?: (where: string, err: unknown) => void,
): void {
  if (err instanceof ApsisHttpError) {
    sendApsisJson(res, err.statusCode, { ok: false, code: err.code, error: err.message })
    return
  }
  if (err instanceof BtwError) {
    const safeMsg = err.statusCode === 500 ? 'Internal server error' : err.message
    if (err.statusCode >= 500) {
      onInternalError?.('btw:http', err)
    }
    sendApsisJson(res, err.statusCode, { ok: false, code: err.code, error: safeMsg })
    return
  }
  const maybeDomain = err as { readonly statusCode?: unknown; readonly code?: unknown; readonly message?: unknown } | null
  if (
    err instanceof Error &&
    typeof maybeDomain?.statusCode === 'number' &&
    ((maybeDomain.statusCode >= 400 && maybeDomain.statusCode < 500) ||
      maybeDomain.statusCode === 503) &&
    typeof maybeDomain.code === 'string' &&
    maybeDomain.code.startsWith('APSIS_')
  ) {
    sendApsisJson(res, maybeDomain.statusCode, {
      ok: false,
      code: maybeDomain.code,
      error: err.message,
    })
    return
  }
  onInternalError?.('btw:http', err)
  sendApsisJson(res, 500, {
    ok: false,
    code: 'APSIS_INTERNAL_ERROR',
    error: 'Internal server error',
  })
}

export interface BtwWebBridgeHandle {
  dispose(): void
}

/**
 * Mount authenticated HTTP endpoints for `@apsis-ai/btw`:
 * - `GET /api/apsis/btw/snapshot`
 * - `GET /api/apsis/btw/messages?sessionId=<id>`
 * - `POST /api/apsis/btw/actions`
 */
export function mountBtwWebRoutes(
  webServer: WebServer,
  service: ApsisBtwService,
  rejectUnauthorized: (req: IncomingMessage) => number | undefined,
  onInternalError?: (where: string, err: unknown) => void,
): BtwWebBridgeHandle {
  const snapshotHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!enforceApsisAuth(req, res, rejectUnauthorized)) return
    if (!enforceApsisMethod(req, res, 'GET')) return
    try {
      sendApsisJson(res, 200, service.getSnapshot())
    } catch (err) {
      sendBtwRouteError(res, err, onInternalError)
    }
  }

  const messagesHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!enforceApsisAuth(req, res, rejectUnauthorized)) return
    if (!enforceApsisMethod(req, res, 'GET')) return
    try {
      const parsedUrl = new URL(req.url ?? BTW_MESSAGES_PATH, 'http://127.0.0.1')
      const sessionId = parsedUrl.searchParams.get('sessionId')?.trim() ?? ''
      if (!sessionId) {
        sendApsisJson(res, 400, {
          ok: false,
          code: 'APSIS_BTW_INVALID_SESSION',
          error: 'Missing required query parameter "sessionId"',
        })
        return
      }
      const result = await service.getMessages(sessionId)
      sendApsisJson(res, 200, result)
    } catch (err) {
      sendBtwRouteError(res, err, onInternalError)
    }
  }

  const actionsHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!enforceApsisAuth(req, res, rejectUnauthorized)) return
    if (!enforceApsisMethod(req, res, 'POST')) return
    if (!enforceApsisJsonContentType(req, res)) return

    try {
      const parsed = await readBoundedJsonBody(req, DEFAULT_APSIS_ACTION_BODY_BYTES)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendApsisJson(res, 400, {
          ok: false,
          code: 'APSIS_HTTP_BAD_REQUEST',
          error: 'Expected JSON object payload',
        })
        return
      }
      const rawAction = (parsed as { readonly action?: unknown }).action
      if (typeof rawAction !== 'string' || !rawAction.trim()) {
        sendApsisJson(res, 400, {
          ok: false,
          code: 'APSIS_HTTP_BAD_REQUEST',
          error: 'Missing string "action" field',
        })
        return
      }
      const schema = Object.prototype.hasOwnProperty.call(BTW_ACTION_SCHEMAS, rawAction)
        ? BTW_ACTION_SCHEMAS[rawAction]
        : undefined
      if (!schema) {
        sendApsisJson(res, 400, {
          ok: false,
          code: 'APSIS_HTTP_UNKNOWN_ACTION',
          error: `Unknown action "${rawAction}"`,
        })
        return
      }

      const validated = validateWithSchemastery(schema, parsed) as BtwClientActionRequest
      switch (validated.action) {
        case 'create': {
          const out = await service.createBranch(validated.parentSessionId, validated.question)
          sendApsisJson(res, 200, out)
          return
        }
        case 'followup': {
          const out = await service.followupBranch(validated.sessionId, validated.text)
          sendApsisJson(res, 200, out)
          return
        }
        case 'cancel': {
          const out = await service.cancelBranch(validated.sessionId)
          sendApsisJson(res, 200, out)
          return
        }
        case 'promote': {
          const out = await service.promoteBranch(validated.sessionId)
          sendApsisJson(res, 200, out)
          return
        }
        case 'delete': {
          const out = await service.deleteBranch(validated.sessionId)
          sendApsisJson(res, 200, out)
          return
        }
        case 'getMessages': {
          const out = await service.getMessages(validated.sessionId)
          sendApsisJson(res, 200, out)
          return
        }
      }
    } catch (err) {
      sendBtwRouteError(res, err, onInternalError)
    }
  }

  const unregisterSnapshot = webServer.register({
    kind: 'exact',
    path: BTW_SNAPSHOT_PATH,
    handler(req, res) {
      void snapshotHandler(req, res)
    },
  })

  const unregisterMessages = webServer.register({
    kind: 'exact',
    path: BTW_MESSAGES_PATH,
    handler(req, res) {
      void messagesHandler(req, res)
    },
  })

  const unregisterActions = webServer.register({
    kind: 'exact',
    path: BTW_ACTIONS_PATH,
    handler(req, res) {
      void actionsHandler(req, res)
    },
  })

  return {
    dispose(): void {
      unregisterSnapshot()
      unregisterMessages()
      unregisterActions()
    },
  }
}
