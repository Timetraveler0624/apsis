/**
 * Shared neutral contracts for `@apsis-ai/triggers` (safe for both Node Host and Browser Client).
 * Strictly aligned with Step 5B Authoritative Shared API & Event Contracts.
 */

export type TriggerKind =
  | 'schedule'
  | 'heartbeat'
  | 'script_probe'
  | 'file_watch'
  | 'webhook'
  | 'presence_return'

export type TriggerContextMode = 'continuous' | 'stateless'

export type TriggerChannelId = 'session' | 'home-away' | 'desktop-os' | (string & {})

export type TriggerRunOutcome =
  | 'running'
  | 'completed'
  | 'silent'
  | 'failed'
  | 'skipped'
  | 'probe_noop'

export type TriggerSessionMode = 'chat' | 'task' | 'creator' | 'custom'

export type TriggerMemoryMode = 'write' | 'readonly' | 'incognito'

export interface TriggerPolicy {
  readonly mode: 'convenient' | 'strict' | 'custom'
  readonly allowTools?: readonly string[]
  readonly denyTools?: readonly string[]
  readonly allowReadPaths?: readonly string[]
  readonly allowWritePaths?: readonly string[]
  readonly denyPaths?: readonly string[]
  readonly allowCommands?: readonly string[]
  readonly denyCommands?: readonly string[]
  readonly notes?: string
}

export interface TriggerScheduleConfig {
  readonly cron?: string
  readonly intervalMs?: number
  readonly timezone?: string
}

export interface TriggerHeartbeatConfig {
  readonly minIntervalMs: number
  readonly maxIntervalMs: number
  readonly currentIntervalMs: number
  readonly avoidRecentChatMs?: number
}

export interface TriggerScriptProbeConfig {
  readonly runtime: 'node' | 'python'
  readonly scriptPath: string
  readonly intervalMs: number
  readonly timeoutMs?: number
  readonly hasStateFile?: boolean
}

export interface TriggerFileWatchConfig {
  readonly watchPaths: readonly string[]
  readonly ignorePatterns?: readonly string[]
  readonly debounceMs?: number
  readonly outputDirExclude?: readonly string[]
}

export interface TriggerWebhookPublicConfig {
  readonly hookId: string
  readonly endpointPath: string
  readonly tokenPreview: string
}

export interface TriggerPresenceReturnConfig {
  readonly minAwayMs: number
  readonly cooldownMs: number
}

export interface TriggerQuietHoursConfig {
  readonly enabled: boolean
  /** Local wall-clock HH:MM (24-hour, e.g. `"23:00"`). */
  readonly start: string
  /** Local wall-clock HH:MM (24-hour, e.g. `"07:30"`). */
  readonly end: string
}

export interface TriggerDailyBudgetConfig {
  readonly enabled: boolean
  readonly maxRunsPerDay: number
}

export interface TriggerRuleView {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly enabled: boolean
  readonly kind: TriggerKind
  readonly agentId: string
  readonly mode: TriggerSessionMode
  readonly customPresetId?: string
  readonly memoryMode: TriggerMemoryMode
  readonly cwd?: string
  readonly contextMode: TriggerContextMode
  readonly statelessRecentSummaryCount?: number
  readonly prompt: string
  readonly channels: readonly TriggerChannelId[]
  readonly schedule?: TriggerScheduleConfig
  readonly heartbeat?: TriggerHeartbeatConfig
  readonly scriptProbe?: TriggerScriptProbeConfig
  readonly fileWatch?: TriggerFileWatchConfig
  readonly webhook?: TriggerWebhookPublicConfig
  readonly presenceReturn?: TriggerPresenceReturnConfig
  readonly quietHours?: TriggerQuietHoursConfig
  readonly dailyBudget?: TriggerDailyBudgetConfig
  readonly cooldownMs?: number
  readonly policy: TriggerPolicy
  readonly sessionId?: string
  readonly hasUnread: boolean
  readonly unreadCount: number
  readonly running: boolean
  readonly nextRunAt?: number
  readonly lastRunAt?: number
  readonly lastOutcome?: TriggerRunOutcome
  readonly lastSummary?: string
  readonly lastError?: string
  readonly runsToday: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface TriggerRunLogEntry {
  readonly runId: string
  readonly ruleId: string
  readonly ruleName: string
  readonly agentId: string
  readonly sessionId?: string
  readonly kind: TriggerKind
  readonly startedAt: number
  readonly finishedAt?: number
  readonly outcome: TriggerRunOutcome
  readonly summary?: string
  readonly error?: string
  readonly probeTriggered?: boolean
  readonly silent?: boolean
}

export interface TriggerAwayDeliveryItem {
  readonly id: string
  readonly ruleId: string
  readonly ruleName: string
  readonly agentId: string
  readonly sessionId: string
  readonly kind: 'solo' | 'task'
  readonly text: string
  readonly timestamp: number
}

export interface NativeScheduleSummary {
  readonly id: string
  readonly label?: string
  readonly cron?: string
  readonly nextRunAt?: number
  readonly enabled: boolean
  readonly sessionId?: string
  readonly source: 'dsh-schedule'
}

export interface TriggerDesktopNotificationRecord {
  readonly id: string
  readonly ruleId: string
  readonly sessionId: string
  readonly agentId?: string
  readonly title: string
  readonly body: string
  readonly timestamp: number
}

export interface RegisteredTriggerChannelInfo {
  readonly id: string
  readonly label: string
  readonly available: boolean
}

export interface TriggersSnapshotPayload {
  /** Monotonic per-service-instance identifier used by clients to detect host/plugin restarts (`C05`). */
  readonly instanceId?: string
  readonly revision: number
  readonly globalPaused: boolean
  readonly maxConcurrency: number
  readonly runningCount: number
  readonly runningRuleIds: readonly string[]
  readonly runningAgentIds: readonly string[]
  readonly runningSessionIds: readonly string[]
  readonly unreadSessionIds: readonly string[]
  readonly registeredChannels: readonly RegisteredTriggerChannelInfo[]
  readonly rules: readonly TriggerRuleView[]
  readonly recentRuns: readonly TriggerRunLogEntry[]
  readonly awayDeliveries: readonly TriggerAwayDeliveryItem[]
  readonly nativeSchedules: readonly NativeScheduleSummary[]
  readonly recentDesktopNotifications: readonly TriggerDesktopNotificationRecord[]
}

export interface CreateTriggerRuleInput {
  readonly name: string
  readonly description?: string
  readonly enabled?: boolean
  readonly kind: TriggerKind
  readonly agentId?: string
  readonly mode?: TriggerSessionMode
  readonly customPresetId?: string
  readonly memoryMode?: TriggerMemoryMode
  readonly cwd?: string
  readonly contextMode?: TriggerContextMode
  readonly statelessRecentSummaryCount?: number
  readonly prompt: string
  readonly channels?: readonly TriggerChannelId[]
  readonly schedule?: TriggerScheduleConfig
  readonly heartbeat?: Partial<TriggerHeartbeatConfig>
  readonly scriptProbe?: Partial<TriggerScriptProbeConfig>
  readonly fileWatch?: Partial<TriggerFileWatchConfig>
  readonly presenceReturn?: Partial<TriggerPresenceReturnConfig>
  readonly quietHours?: TriggerQuietHoursConfig
  readonly dailyBudget?: TriggerDailyBudgetConfig
  readonly cooldownMs?: number
  readonly policy?: Partial<TriggerPolicy>
}

export interface UpdateTriggerRuleInput {
  readonly name?: string
  readonly description?: string | null
  readonly enabled?: boolean
  readonly agentId?: string
  readonly mode?: TriggerSessionMode
  readonly customPresetId?: string | null
  readonly memoryMode?: TriggerMemoryMode
  readonly cwd?: string | null
  readonly contextMode?: TriggerContextMode
  readonly statelessRecentSummaryCount?: number
  readonly prompt?: string
  readonly channels?: readonly TriggerChannelId[]
  readonly schedule?: TriggerScheduleConfig | null
  readonly heartbeat?: Partial<TriggerHeartbeatConfig> | null
  readonly scriptProbe?: Partial<TriggerScriptProbeConfig> | null
  readonly fileWatch?: Partial<TriggerFileWatchConfig> | null
  readonly presenceReturn?: Partial<TriggerPresenceReturnConfig> | null
  readonly quietHours?: TriggerQuietHoursConfig | null
  readonly dailyBudget?: TriggerDailyBudgetConfig | null
  readonly cooldownMs?: number | null
  readonly policy?: Partial<TriggerPolicy>
}

export interface TriggerDeliveryPayload {
  readonly notificationId: string
  readonly ruleId: string
  readonly ruleName: string
  readonly ruleKind: TriggerKind
  readonly agentId: string
  readonly sessionId: string
  readonly runId: string
  readonly title: string
  readonly summary: string
  readonly assistantText: string
  readonly timestamp: number
}

export interface TriggerDeliveryResult {
  readonly ok: boolean
  readonly detail?: string
}

/**
 * Pluggable delivery channel contract (`TriggerDeliveryChannel`).
 * Future cloud / mobile / IM push providers register via `ctx.apsisTriggers.registerChannel(...)`
 * with zero changes to the core trigger engine.
 */
export interface TriggerDeliveryChannel {
  readonly id: TriggerChannelId
  readonly label: string
  isAvailable(): boolean
  deliver(payload: TriggerDeliveryPayload): Promise<TriggerDeliveryResult> | TriggerDeliveryResult
}

export interface ApsisTriggerWakeMessageSource {
  readonly kind: 'apsis:trigger-wake'
  readonly ruleId: string
  readonly ruleName: string
  readonly runId: string
  readonly wakeKind: TriggerKind
  readonly label: string
  readonly firedAt: number
  readonly summary?: string
}

export interface ApsisTriggerStatelessAnchorMessageSource {
  readonly kind: 'apsis:trigger-stateless-anchor'
  readonly ruleId: string
  readonly runId: string
  readonly summaryCount: number
}

export interface TriggerWakePluginRecord {
  readonly ruleId: string
  readonly ruleName: string
  readonly runId: string
  readonly wakeKind: TriggerKind
  readonly label: string
  readonly firedAt: number
  readonly summary?: string
}

export interface TriggerRunResultPluginRecord {
  readonly ruleId: string
  readonly runId: string
  readonly outcome: TriggerRunOutcome
  readonly silent: boolean
  readonly summary?: string
  readonly finishedAt: number
}

export type TriggerClientActionRequest =
  | { readonly action: 'setGlobalPaused'; readonly paused: boolean }
  | { readonly action: 'setMaxConcurrency'; readonly maxConcurrency: number }
  | { readonly action: 'createRule'; readonly rule: CreateTriggerRuleInput }
  | { readonly action: 'updateRule'; readonly ruleId: string; readonly patch: UpdateTriggerRuleInput }
  | { readonly action: 'toggleRule'; readonly ruleId: string; readonly enabled: boolean }
  | { readonly action: 'deleteRule'; readonly ruleId: string }
  | { readonly action: 'runNow'; readonly ruleId: string; readonly payload?: unknown; readonly summary?: string }
  | { readonly action: 'rotateWebhookToken'; readonly ruleId: string }
  | { readonly action: 'revealWebhookToken'; readonly ruleId: string }
  | { readonly action: 'markSessionRead'; readonly sessionId: string }
  | { readonly action: 'reportUserPresenceReturn'; readonly awayMs: number }

export class TriggersError extends Error {
  readonly code: string
  readonly statusCode: number

  constructor(code: string, message: string, statusCode = 400) {
    super(message)
    this.name = 'TriggersError'
    this.code = code
    this.statusCode = statusCode
  }
}
