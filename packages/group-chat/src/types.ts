import type { ApsisLastError } from '@apsis-ai/core-infra'

/** Supported routing strategies for multi-agent group sessions. */
export type GroupRoutingMode = 'mention_and_judge' | 'mention_only' | 'round_robin'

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
  readonly memberAgentIds: readonly string[]
  readonly maxRelayHops: number
  readonly routingMode: GroupRoutingMode
  readonly createdAt?: string
}

/** Durable roster/settings update event (`ignorable: true`). */
export interface GroupRosterUpdatedEnvelope {
  readonly groupId: string
  readonly title?: string
  readonly memberAgentIds: readonly string[]
  readonly maxRelayHops: number
  readonly routingMode: GroupRoutingMode
  readonly updatedAt: string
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
}

/** Whether a group session is open in live memory or discovered from durable persistence. */
export type GroupSessionLoadState = 'loaded' | 'indexed'

/** Safe, non-secret metadata describing a speaker's private recall hit for UI attribution badges. */
export interface GroupRecallSummaryBadge {
  readonly itemId: string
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

/** Live per-group relay state pushed over `/api/apsis/stream` (`groups` topic). */
export interface GroupRelayLiveState {
  readonly thinkingAgentId: string | null
  readonly queuedAgentIds: readonly string[]
  readonly remainingRelayHops: number
  readonly interruptedByUser: boolean
  readonly activeTurn: number
  readonly currentRelayHop: number
  readonly lastSpeakerAgentId: string | null
  /** Active `agent/assistant-stream` attempt ID while a speaker is streaming, or `null` when idle. */
  readonly activeAttemptId?: string | null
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
  readonly recallSummary?: readonly GroupRecallSummaryBadge[]
  readonly error?: { readonly code: string; readonly message: string }
}

/** Complete read-only view of one group chat session in the SSE snapshot. */
export interface GroupSessionView {
  readonly sessionId: string
  readonly groupId: string
  readonly title: string
  readonly state: GroupSessionLoadState
  readonly memberAgentIds: readonly string[]
  readonly members: readonly GroupMemberInfo[]
  readonly maxRelayHops: number
  readonly routingMode: GroupRoutingMode
  readonly presetId: 'apsis-chat'
  readonly relay: GroupRelayLiveState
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
  readonly groups: readonly GroupSessionView[]
  readonly lastError: ApsisLastError | null
}

/** Request payload union for `POST /api/apsis/groups/actions`. */
export type GroupChatClientActionRequest =
  | {
      readonly action: 'create_group'
      readonly title?: string
      readonly memberAgentIds: readonly string[]
      readonly maxRelayHops?: number
      readonly routingMode?: GroupRoutingMode
      readonly cwd?: string
    }
  | {
      readonly action: 'update_roster'
      readonly sessionId: string
      readonly title?: string
      readonly memberAgentIds?: readonly string[]
      readonly maxRelayHops?: number
      readonly routingMode?: GroupRoutingMode
    }
  | {
      readonly action: 'send_message'
      readonly sessionId: string
      readonly text: string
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
