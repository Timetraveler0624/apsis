import {
  BlockAssembler,
  createAssistantMessage,
  createUserMessage,
  type GenerateOptions,
  type LlmRuntime,
  type Message,
  type StreamChunk,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import { appendPluginRecord, type Session } from '@deepseek-ai/dsh-session'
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

interface ActiveRelayController {
  runId: number
  thinkingAgentId: string | null
  queuedAgentIds: string[]
  remainingRelayHops: number
  interruptedByUser: boolean
  activeTurn: number
  currentRelayHop: number
  lastSpeakerAgentId: string | null
  abortController: AbortController | null
  cancelQueuedOnly: boolean
  activePromise: Promise<void> | null
}

function defaultRelayState(): GroupRelayLiveState {
  return {
    thinkingAgentId: null,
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

function computeNextTurnNumber(session: Session): number {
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
      const text = extractPlainText(msg)
      if (!text) continue
      const author = speakerByMessageId.get(String(msg.id))
      out.push({
        speakerLabel: author ? `[${author.displayName} (@${author.agentId})]` : '[Assistant]',
        agentId: author?.agentId ?? null,
        text,
      })
    }
  }
  return out
}

/**
 * Per-session group relay orchestrator enforcing:
 * - hard `maxRelayHops` ceiling,
 * - strict per-speaker isolated prompt & memory projection,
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
        queuedAgentIds: [],
        remainingRelayHops: 0,
        interruptedByUser: false,
        activeTurn: 0,
        currentRelayHop: 0,
        lastSpeakerAgentId: null,
        abortController: null,
        cancelQueuedOnly: false,
        activePromise: null,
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
    options?: { readonly abortActiveStream?: boolean },
  ): boolean {
    const cleanId = sessionId.replace(/^s_/, '')
    const ctrl = this.controllers.get(cleanId)
    if (!ctrl) return false

    const wasActive =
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

  cleanupSession(sessionId: string): void {
    const cleanId = sessionId.replace(/^s_/, '')
    const ctrl = this.controllers.get(cleanId)
    if (ctrl?.abortController && !ctrl.abortController.signal.aborted) {
      ctrl.abortController.abort({ kind: 'disposed' })
    }
    this.controllers.delete(cleanId)
  }

  disposeAll(): void {
    for (const [sid] of this.controllers) {
      this.cleanupSession(sid)
    }
  }

  /**
   * Execute one full human-triggered group conversation relay cycle up to `maxRelayHops`.
   * If a prior relay is running on this session, it is interrupted first so the new human
   * message immediately takes precedence.
   */
  async runHumanTurn(
    runCtx: GroupSessionRunContext,
    humanText: string,
    options?: {
      /** When true, appends `humanText` as a new `user/message` before routing (false if caller already appended it). */
      readonly appendHumanMessage?: boolean
      readonly customJudgeInvoker?: JudgeRouterInvoker
    },
  ): Promise<RunGroupTurnResult> {
    const sid = String(runCtx.session.id).replace(/^s_/, '')
    const ctrl = this.getOrCreateController(sid)

    // Preempt any running or queued relay from an earlier human message
    const prevPromise = ctrl.activePromise
    if (prevPromise) {
      this.interruptRelay(sid, {
        abortActiveStream: this.deps.getInterruptActiveStreamOnUserMessage(),
      })
      await prevPromise.catch(() => {})
    }

    const myRunId = this.nextRunId++
    const abortController = new AbortController()
    const maxHops = Math.max(1, Math.min(10, Math.floor(runCtx.maxRelayHops)))

    ctrl.runId = myRunId
    ctrl.abortController = abortController
    ctrl.cancelQueuedOnly = false
    ctrl.interruptedByUser = false
    ctrl.queuedAgentIds = []
    ctrl.remainingRelayHops = maxHops
    ctrl.currentRelayHop = 0
    ctrl.thinkingAgentId = null

    const turn = computeNextTurnNumber(runCtx.session)
    ctrl.activeTurn = turn

    const spokenAgentIds: string[] = []
    const messageIds: string[] = []
    let relayHopsUsed = 0

    const runWork = async (): Promise<void> => {
      const roster = this.deps.getRosterMembers(runCtx.memberAgentIds)
      if (roster.length === 0) return

      const humanDisplayName = this.deps.getHumanDisplayName()
      const memberMap = new Map(roster.map(m => [m.agentId, m]))

      runCtx.session.append('turn/start', { turn })
      let turnEndedReason: { kind: 'completed' } | { kind: 'aborted'; reason: { kind: 'user' } } | { kind: 'error'; error: { message: string; code: string } } = { kind: 'completed' }

      try {
        if (options?.appendHumanMessage !== false && humanText.trim().length > 0) {
          const userMsg = createUserMessage({
            content: [{ type: 'text', text: humanText.trim() }],
            source: { kind: 'user' },
          })
          runCtx.session.append('user/message', userMsg, { surfaceOp: 'append' })
        }

        const judgeInvoker = options?.customJudgeInvoker ?? this.deps.getJudgeInvoker()
        const initialSelection = await selectNextGroupSpeakers({
          routingMode: runCtx.routingMode,
          members: roster,
          latestText: humanText,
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

        let step = 0
        while (queue.length > 0 && relayHopsUsed < maxHops) {
          if (ctrl.runId !== myRunId || ctrl.cancelQueuedOnly || abortController.signal.aborted) {
            turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
            break
          }

          const nextAgentId = queue.shift()!
          const speaker = memberMap.get(nextAgentId)
          if (!speaker) continue

          const route = this.deps.resolveModelForMember(speaker)
          if (!route) {
            this.deps.onError(
              'group-chat:resolve-model',
              new Error(`No provider/model available for group member "${speaker.agentId}"`),
            )
            continue
          }

          relayHopsUsed += 1
          step += 1
          ctrl.currentRelayHop = relayHopsUsed
          ctrl.thinkingAgentId = speaker.agentId
          ctrl.queuedAgentIds = [...queue]
          ctrl.remainingRelayHops = Math.max(0, maxHops - relayHopsUsed)
          this.deps.onRelayStateChange(sid)

          const committed = await this.executeSpeakerStep({
            runCtx,
            speaker,
            roster,
            route,
            turn,
            step,
            relayHop: relayHopsUsed,
            latestTriggerText: humanText,
            humanDisplayName,
            signal: abortController.signal,
          })

          ctrl.thinkingAgentId = null

          if (committed) {
            spokenAgentIds.push(speaker.agentId)
            messageIds.push(committed.messageId)
            ctrl.lastSpeakerAgentId = speaker.agentId
            this.deps.onSpeakerMessageCommitted(sid, committed.speakerRecord)
          }

          this.deps.onRelayStateChange(sid)

          // Re-check brake immediately after finishing a hop
          if (ctrl.runId !== myRunId || ctrl.cancelQueuedOnly || abortController.signal.aborted) {
            turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
            break
          }

          // If queue is empty and we still have remaining relay budget, ask router whether another member should chime in
          if (queue.length === 0 && relayHopsUsed < maxHops && committed && committed.replyText.length > 0) {
            const remaining = maxHops - relayHopsUsed
            const followUp = await selectNextGroupSpeakers({
              routingMode: runCtx.routingMode,
              members: roster,
              latestText: committed.replyText,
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
      } catch (err) {
        if (abortController.signal.aborted || ctrl.cancelQueuedOnly) {
          turnEndedReason = { kind: 'aborted', reason: { kind: 'user' } }
        } else {
          this.deps.onError('group-chat:run-turn', err)
          turnEndedReason = {
            kind: 'error',
            error: {
              message: err instanceof Error ? err.message : String(err),
              code: 'GROUP_CHAT_ERROR',
            },
          }
          throw err
        }
      } finally {
        try {
          runCtx.session.append('turn/end', { turn, reason: turnEndedReason })
        } catch {
          // Best-effort durable close
        }
        if (ctrl.runId === myRunId) {
          ctrl.thinkingAgentId = null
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

  private async executeSpeakerStep(input: {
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
  }): Promise<{
    readonly messageId: string
    readonly replyText: string
    readonly speakerRecord: GroupTurnSpeakerEnvelope
  } | null> {
    const { runCtx, speaker, roster, route, turn, step, relayHop, signal } = input
    const sid = String(runCtx.session.id).replace(/^s_/, '')

    const personaPrompt = this.deps.readPersonaPrompt(speaker.agentId)
    const memorySvc = this.deps.getOptionalMemory()
    let frozenMemoryPrompt = ''
    let turnRecallMsg: UserMessage | null = null
    let recallBadges: readonly GroupRecallSummaryBadge[] = []

    if (memorySvc && !memorySvc.isDisposed) {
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

    if (signal.aborted) return null

    const projected = projectMessagesForSpeaker({
      speaker: {
        agentId: speaker.agentId,
        displayName: speaker.displayName,
        provider: route.provider,
        model: route.model,
      },
      roster,
      speakerPersonaPrompt: personaPrompt,
      speakerFrozenMemoryPrompt: frozenMemoryPrompt,
      historyMessages: runCtx.session.deriveMessages(),
      speakerByMessageId: runCtx.speakerByMessageId,
      speakerTurnRecallMessage: turnRecallMsg,
      humanDisplayName: input.humanDisplayName,
    })

    this.deps.onSpeakerRequestBuilt?.({
      sessionId: sid,
      speaker,
      relayHop,
      request: projected,
    })

    runCtx.session.append('step/start', { turn, step })
    const assembler = new BlockAssembler()
    let abortedMidStream = false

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
      for await (const chunk of stream) {
        if (signal.aborted) {
          abortedMidStream = true
          break
        }
        assembler.push(chunk)
      }
    } catch (err) {
      if (signal.aborted) {
        abortedMidStream = true
      } else {
        runCtx.session.append('step/end', { turn, step })
        throw err
      }
    }

    const blocks = assembler.blocks()
    const replyText = blocks
      .filter((b): b is Extract<(typeof blocks)[number], { type: 'text' }> => b.type === 'text')
      .map(b => b.text)
      .join('\n')
      .trim()

    if (blocks.length === 0) {
      runCtx.session.append('step/end', { turn, step })
      return null
    }

    const assistantMsg = createAssistantMessage({
      content: blocks,
      source: {
        provider: projected.provider,
        model: projected.model,
        ...(assembler.replayState === undefined ? {} : { replayState: assembler.replayState }),
      },
    })

    runCtx.session.append(
      'assistant/message',
      {
        turn,
        step,
        message: assistantMsg,
        stream: [],
        ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
        ...(abortedMidStream ? { interrupted: true as const } : {}),
      },
      { surfaceOp: 'append' },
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

    runCtx.session.append('step/end', { turn, step })

    return {
      messageId: String(assistantMsg.id),
      replyText,
      speakerRecord,
    }
  }
}
