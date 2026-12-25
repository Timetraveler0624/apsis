import type { ApsisLastError } from '@apsis-ai/core-infra'

/** Supported routing strategies for multi-agent group sessions. */
export type GroupRoutingMode = 'mention_and_judge' | 'mention_only' | 'round_robin'

/** Fine-grained live execution phase for a group chat room. */
export type GroupRelayPhase = 'idle' | 'routing' | 'recalling' | 'thinking' | 'speaking' | 'compacting'

/** Allowed memory privacy modes for multi-agent group chat rooms (never `write` in v1). */
export type GroupMemoryMode = 'readonly' | 'incognito'

/**
 * Coarse wire-protocol families validated by golden regression fixtures.
 * Used by pure-function perspective projection to apply prefix-binding and
 * reasoning replay hygiene accurately across both `dsh-llm-deepseek` and `dsh-llm-pi-ai`.
 */
export type GroupProtocolFamily =
  | 'anthropic-messages'
  | 'google-generative-ai'
  | 'openai-responses'
  | 'openai-completions'
  | 'deepseek-messages'
  | 'reasoning-compat'

/** Durable session-level marker (`ignorable: true`) aligned with `@apsis-ai/memory` & `@apsis-ai/agent-profile`. */
export interface GroupSessionEnvelope {
  readonly groupId: string
  readonly title?: string
  readonly topic?: string
  readonly memberAgentIds: readonly string[]
  /** Legacy/deprecated relay-hop setting retained only for historical JSONL compatibility (inactive). */
  readonly maxRelayHops?: number
  readonly routingMode: GroupRoutingMode
  readonly memoryMode?: GroupMemoryMode
  readonly hideHumanIdentity?: boolean
  /** Reserved for future User Persona integration. */
  readonly humanBio?: string
  /** Reserved for future User Persona integration. */
  readonly userPersonaId?: string
  readonly createdAt?: string
}

/** Durable roster/settings update event (`ignorable: true`). */
export interface GroupRosterUpdatedEnvelope {
  readonly groupId: string
  readonly title?: string
  readonly topic?: string
  readonly memberAgentIds: readonly string[]
  /** Legacy/deprecated relay-hop setting retained only for historical JSONL compatibility (inactive). */
  readonly maxRelayHops?: number
  readonly routingMode: GroupRoutingMode
  readonly hideHumanIdentity?: boolean
  readonly humanBio?: string
  readonly userPersonaId?: string
  readonly updatedAt: string
}

/**
 * Frozen effective human identity snapshot actually injected into a speaker's outbound model
 * request (including failed settlements), persisted on `turn-speaker` so retries replay the exact
 * historical identity rather than live mutable user personas or later roster changes (`R3-P1-01`).
 */
export interface GroupEffectiveHumanIdentitySnapshot {
  readonly displayName: string
  readonly bio?: string | null
  readonly personaId?: string | null
  readonly hideHumanIdentity: boolean
}

/** Durable speaker attribution event (`ignorable: true`) structurally binding each assistant message to its real author. */
export interface GroupTurnSpeakerEnvelope {
  readonly turn: number
  readonly messageId: string
  readonly agentId: string
  readonly displayName: string
  readonly relayHop: number
  readonly provider?: string
  readonly model?: string
  readonly recallSummary?: readonly GroupRecallSummaryBadge[]
  readonly error?: { readonly code: string; readonly message: string }
  /** When produced by `retry_speaker`, identifies the failed assistant message being retried. */
  readonly retryOfMessageId?: string
  /** Public user message ID that triggered this speaker step or targeted retry (`R3-P2-03`). */
  readonly triggerMessageId?: string
  /** Frozen human identity snapshot used when building this speaker's request (`R3-P1-01`). */
  readonly effectiveHumanIdentity?: GroupEffectiveHumanIdentitySnapshot
  /** Frozen room scenario setting (`topic`) injected when building this speaker's request. */
  readonly effectiveTopic?: string
}

/** Durable human speaker attribution event (`ignorable: true`) preserving historical human author identity across persona switches (`P1-14`). */
export interface GroupHumanSpeakerEnvelope {
  readonly messageId: string
  readonly displayName: string
  readonly personaId?: string | null
  readonly recordedAt: string
}

/** Whether a group session is open in live memory or discovered from durable persistence. */
export type GroupSessionLoadState = 'loaded' | 'indexed'

/** Safe, non-secret metadata describing a speaker's private recall hit for UI attribution badges. */
export interface GroupRecallSummaryBadge {
  readonly itemId: string
  readonly summary?: string
  readonly sinceDate?: string
  readonly sourceKind: string
}

/** Lightweight roster member descriptor used in projection, routing, and UI snapshots. */
export interface GroupMemberInfo {
  readonly agentId: string
  readonly displayName: string
  readonly bio: string
  readonly accentColor: string
  readonly avatar?: string
  readonly primaryModel?: { readonly provider: string; readonly model: string }
}

/** Live per-group relay state pushed over `/api/apsis/stream` (`groups` topic) and per-room stream. */
export interface GroupRelayLiveState {
  readonly phase: GroupRelayPhase
  /** Authoritative busy flag covering routing/judge selection, speaking, queued relays, compaction, and pending user turns (`G01`). */
  readonly busy?: boolean
  readonly thinkingAgentId: string | null
  readonly activeSpeakerName?: string | null
  readonly queuedAgentIds: readonly string[]
  /** Count of pending human messages waiting in queue (`G01`). */
  readonly pendingUserQueueSize?: number
  readonly remainingRelayHops: number
  readonly interruptedByUser: boolean
  readonly activeTurn: number
  readonly currentRelayHop: number
  readonly lastSpeakerAgentId: string | null
  /** Active `agent/assistant-stream` attempt ID while a speaker is streaming, or `null` when idle. */
  readonly activeAttemptId?: string | null
  /** Authoritative list of retry target `messageId`s currently queued or executing (`[]` when idle, `R3-P2-05`). */
  readonly pendingRetryMessageIds?: readonly string[]
}

/** Projected speaker attribution row exposed to clients for bubble rendering. */
export interface GroupSpeakerAttributionView {
  readonly messageId: string
  readonly turn: number
  readonly agentId: string
  readonly displayName: string
  readonly relayHop: number
  readonly provider?: string
  readonly model?: string
  readonly accentColor?: string
  readonly avatar?: string
  readonly recallSummary?: readonly GroupRecallSummaryBadge[]
  readonly error?: { readonly code: string; readonly message: string }
  readonly retryOfMessageId?: string
}

/** Wire attachment upload payload accepted by `send_message`. */
export type GroupSendAttachmentInput = { readonly kind: 'media'; readonly receiptId: string } | {
  readonly kind: 'image' | 'file'
  readonly name: string
  readonly mimeType: string
  readonly dataBase64: string
}

/** Safe attachment view exposed on chronological group timeline messages. */
export interface GroupTimelineAttachmentView {
  readonly id: string
  readonly attachmentId: string
  readonly kind: 'image' | 'file'
  readonly name: string
  readonly mimeType: string
  readonly bytes: number
  readonly sizeBytes: number
  readonly width?: number
  readonly height?: number
  readonly previewUrl?: string
}

/** Role discriminator for group chat timeline messages returned by `get_messages` and room SSE. */
export type GroupTimelineMessageRole = 'user' | 'assistant' | 'compaction'

/** One chronological timeline message in a group chat room. */
export interface GroupTimelineMessageView {
  readonly id: string
  readonly seq: number
  readonly role: GroupTimelineMessageRole
  readonly text: string
  readonly reasoning?: string
  readonly attachments?: readonly GroupTimelineAttachmentView[]
  readonly createdAt: number
  readonly interrupted?: boolean
  /** Historical human display name recorded when a `role: 'user'` message was sent (`P1-14`). */
  readonly senderDisplayName?: string
  readonly speaker?: GroupSpeakerAttributionView & {
    readonly accentColor?: string
    readonly avatar?: string
  }
}

/** Paginated chronological message history page returned by `get_messages`. */
export interface GroupMessagesPageResult {
  readonly sessionId: string
  readonly messages: readonly GroupTimelineMessageView[]
  readonly hasMore: boolean
  readonly nextBeforeSeq: number | null
}

/** Result returned by `delete_group`. */
export interface DeleteGroupSessionResult {
  readonly deleted: true
  readonly sessionId: string
}

/** Real-time per-room SSE event payload emitted by `GET /api/apsis/groups/stream?sessionId=<id>`. */
export type GroupRoomStreamEvent =
  | {
      readonly type: 'relay_phase'
      readonly sessionId: string
      readonly relay: GroupRelayLiveState
    }
  | {
      readonly type: 'stream_start'
      readonly sessionId: string
      readonly attemptId: string
      readonly agentId: string
      readonly displayName: string
      readonly accentColor?: string
      readonly avatar?: string
      readonly relayHop: number
    }
  | {
      readonly type: 'stream_delta'
      readonly sessionId: string
      readonly attemptId: string
      readonly agentId: string
      readonly deltaText?: string
      readonly deltaReasoning?: string
    }
  | {
      readonly type: 'stream_end'
      readonly sessionId: string
      readonly attemptId: string
      readonly agentId: string
      readonly interrupted?: boolean
    }
  | {
      readonly type: 'message_committed'
      readonly sessionId: string
      readonly message: GroupTimelineMessageView
      readonly relay: GroupRelayLiveState
    }
  | {
      readonly type: 'compacted'
      readonly sessionId: string
      readonly summaryText: string
      readonly message: GroupTimelineMessageView
    }
  | {
      readonly type: 'roster_updated'
      readonly sessionId: string
      readonly group: GroupSessionView
    }
  | {
      readonly type: 'room_deleted'
      readonly sessionId: string
    }
  | {
      readonly type: 'error'
      readonly sessionId: string
      readonly code: string
      readonly message: string
      readonly agentId?: string
      readonly retryOfMessageId?: string
    }

/** Lightweight estimated context usage & window budget for a loaded group chat room. */
export interface GroupContextUsageView {
  readonly estimatedTokens: number
  readonly contextWindow: number | null
  readonly systemTokens: number
  readonly messageTokens: number
  readonly surfaceMessageCount: number
  readonly canCompact: boolean
}

/** Complete read-only view of one group chat session in the SSE snapshot. */
export interface GroupSessionView {
  readonly sessionId: string
  readonly groupId: string
  readonly title: string
  readonly topic?: string
  readonly state: GroupSessionLoadState
  readonly memberAgentIds: readonly string[]
  readonly members: readonly GroupMemberInfo[]
  /** Legacy/deprecated field retained for wire compatibility (no longer enforced during routing). */
  readonly maxRelayHops: number
  readonly routingMode: GroupRoutingMode
  readonly presetId: 'apsis-chat'
  readonly memoryMode: GroupMemoryMode
  readonly memoryModeLocked: boolean
  readonly hideHumanIdentity: boolean
  /** Optional per-room human bio override. */
  readonly humanBio?: string
  /** Optional per-room User Persona ID override (unset = inherit active global User Persona). */
  readonly userPersonaId?: string
  /** Effective human display name resolved from room override -> active global User Persona -> default config. */
  readonly effectiveHumanDisplayName: string
  /** Effective human bio resolved from room override -> active User Persona bio. */
  readonly effectiveHumanBio?: string
  /** Effective human avatar URL resolved from the bound or active User Persona. */
  readonly effectiveHumanAvatar?: string
  /** Effective User Persona ID in use for this room (`null` when using fallback default). */
  readonly resolvedUserPersonaId: string | null
  /** True when the room explicitly references a `userPersonaId` that no longer exists (gracefully fallen back). */
  readonly userPersonaMissing?: boolean
  readonly relay: GroupRelayLiveState
  /** Estimated context usage & smallest member context window for `loaded` rooms. */
  readonly contextUsage?: GroupContextUsageView
  readonly speakerByMessageId: Readonly<Record<string, GroupSpeakerAttributionView>>
  /** Total known speaker attribution rows for this session (may exceed bounded SSE snapshot map). */
  readonly speakerAttributionCount: number
  /** True when `speakerByMessageId` in this view was truncated to recent entries; fetch full map via `get_speakers`. */
  readonly speakersTruncated?: boolean
  readonly createdAt: string
  readonly updatedAt: string
}

/** Immediate acknowledgement returned by non-blocking HTTP `send_message` action. */
export interface EnqueuedGroupTurnResult {
  readonly accepted: true
  readonly sessionId: string
  readonly turn: number
  readonly mode: 'agent' | 'direct'
}

/** Immediate acknowledgement returned by non-blocking HTTP `retry_speaker` action. */
export interface EnqueuedGroupRetryResult {
  readonly accepted: true
  readonly sessionId: string
  readonly turn: number
  readonly agentId: string
  readonly retryOfMessageId?: string
  readonly mode: 'agent' | 'direct'
}

/** Editable plugin configuration mirrored by Settings Form UI. */
export interface GroupChatEditableSettings {
  readonly defaultRoutingMode: GroupRoutingMode
  readonly defaultMaxRelayHops: number
  readonly humanDisplayName: string
  readonly interruptActiveStreamOnUserMessage: boolean
  readonly enablePerTurnMemoryRecall: boolean
  readonly sharePublicFactsInGroup: boolean
}

/** Top-level snapshot served by `GET /api/apsis/groups/snapshot` and SSE topic `groups`. */
export interface ApsisGroupChatSnapshot {
  readonly revision: number
  readonly defaultRoutingMode: GroupRoutingMode
  readonly defaultMaxRelayHops: number
  readonly humanDisplayName: string
  readonly interruptActiveStreamOnUserMessage: boolean
  readonly enablePerTurnMemoryRecall: boolean
  readonly sharePublicFactsInGroup: boolean
  readonly memoryConnected: boolean
  /** Auto-compaction threshold ratio configured on core-infra (used by composer context gauge). */
  readonly autoCompactionThresholdRatio?: number
  /**
   * True when persisted cold-room indexing has completed cleanly with zero unreadable sessions (or
   * no persistence/query backend is mounted). False while a scan is running, failed, or encountered
   * unreadable persisted sessions (`R5-B-P1-01`, `R3-P1-01`).
   */
  readonly indexReady?: boolean
  /**
   * True strictly when a durable `sessionPersistence` service is currently mounted (`R2-P1-04`, `R3-P1-01`).
   * A read-only `sessionQuery` fallback alone does NOT set this to `true`. Clients performing
   * destructive local-state pruning (such as clearing unsent room drafts for vanished rooms) MUST
   * require BOTH `indexReady === true` AND `persistenceConnected === true` so transient persistence
   * unmount/remount gaps (even while `sessionQuery` remains mounted) never wipe user drafts.
   */
  readonly persistenceConnected?: boolean
  readonly groups: readonly GroupSessionView[]
  readonly lastError: ApsisLastError | null
}

/** Request payload union for `POST /api/apsis/groups/actions`. */
export type GroupChatClientActionRequest =
  | {
      readonly action: 'create_group'
      readonly title?: string
      readonly topic?: string
      readonly memberAgentIds: readonly string[]
      readonly maxRelayHops?: number
      readonly routingMode?: GroupRoutingMode
      readonly memoryMode?: GroupMemoryMode
      readonly hideHumanIdentity?: boolean
      readonly humanBio?: string | null
      readonly userPersonaId?: string | null
      readonly cwd?: string
    }
  | {
      readonly action: 'open_group'
      readonly sessionId: string
    }
  | {
      readonly action: 'get_messages'
      readonly sessionId: string
      readonly beforeSeq?: number
      readonly limit?: number
    }
  | {
      readonly action: 'update_roster'
      readonly sessionId: string
      readonly title?: string
      readonly topic?: string
      readonly memberAgentIds?: readonly string[]
      readonly maxRelayHops?: number
      readonly routingMode?: GroupRoutingMode
      readonly hideHumanIdentity?: boolean
      readonly humanBio?: string | null
      readonly userPersonaId?: string | null
    }
  | {
      readonly action: 'send_message'
      readonly sessionId: string
      readonly text?: string
      readonly attachments?: readonly GroupSendAttachmentInput[]
    }
  | {
      readonly action: 'retry_speaker'
      readonly sessionId: string
      readonly messageId?: string
      readonly agentId?: string
    }
  | {
      readonly action: 'stop_relay'
      readonly sessionId: string
      readonly abortActiveStream?: boolean
    }
  | {
      readonly action: 'compact_group'
      readonly sessionId: string
      readonly keepRecentMessages?: number
    }
  | {
      readonly action: 'delete_group'
      readonly sessionId: string
    }
  | {
      readonly action: 'get_speakers'
      readonly sessionId: string
      readonly messageIds?: readonly string[]
      readonly sinceTurn?: number
    }

/** Typed service error carrying stable error codes and HTTP status codes. */
export class GroupChatError extends Error {
  readonly code: string
  readonly statusCode: number

  constructor(message: string, code = 'APSIS_GROUP_ERROR', statusCode = 400) {
    super(message)
    this.name = 'GroupChatError'
    this.code = code
    this.statusCode = statusCode
  }
}
