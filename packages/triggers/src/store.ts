import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomicSync } from '@apsis-ai/core-infra'
import {
  computeNextCronTime,
  computeNextHeartbeatInterval,
  computeNextIntervalTime,
  getLocalDayKey,
  validateQuietHoursConfig,
  validateTimezone,
} from './cron-schedule.js'
import {
  TriggersError,
  type CreateTriggerRuleInput,
  type TriggerAwayDeliveryItem,
  type TriggerChannelId,
  type TriggerContextMode,
  type TriggerDailyBudgetConfig,
  type TriggerDesktopNotificationRecord,
  type TriggerFileWatchConfig,
  type TriggerHeartbeatConfig,
  type TriggerKind,
  type TriggerMemoryMode,
  type TriggerPolicy,
  type TriggerPresenceReturnConfig,
  type TriggerQuietHoursConfig,
  type TriggerRuleView,
  type TriggerRunLogEntry,
  type TriggerRunOutcome,
  type TriggerScheduleConfig,
  type TriggerScriptProbeConfig,
  type TriggerSessionMode,
  type UpdateTriggerRuleInput,
} from './types.js'

export const MAX_RECENT_RUN_LOGS = 200
export const MAX_AWAY_DELIVERIES = 50
export const MAX_RECENT_DESKTOP_NOTIFICATIONS = 50
export const DEFAULT_HEARTBEAT_MIN_MS = 45 * 60 * 1000
export const DEFAULT_HEARTBEAT_MAX_MS = 90 * 60 * 1000
export const DEFAULT_PROBE_INTERVAL_MS = 5 * 60 * 1000
export const DEFAULT_PRESENCE_MIN_AWAY_MS = 4 * 60 * 60 * 1000
export const DEFAULT_PRESENCE_COOLDOWN_MS = 6 * 60 * 60 * 1000

const VALID_TRIGGER_KINDS = new Set<string>([
  'schedule',
  'heartbeat',
  'script_probe',
  'file_watch',
  'webhook',
  'presence_return',
])
const VALID_SESSION_MODES = new Set<string>(['chat', 'task', 'creator', 'custom'])
const VALID_MEMORY_MODES = new Set<string>(['write', 'readonly', 'incognito'])
const VALID_CONTEXT_MODES = new Set<string>(['continuous', 'stateless'])
const VALID_POLICY_MODES = new Set<string>(['convenient', 'strict', 'custom'])

export interface PersistedWebhookSecret {
  readonly hookId: string
  readonly token: string
}

export interface StoredTriggerRule {
  readonly id: string
  name: string
  description?: string
  enabled: boolean
  kind: TriggerKind
  agentId: string
  mode: TriggerSessionMode
  customPresetId?: string
  memoryMode: TriggerMemoryMode
  cwd?: string
  contextMode: TriggerContextMode
  statelessRecentSummaryCount?: number
  prompt: string
  channels: TriggerChannelId[]
  schedule?: TriggerScheduleConfig
  heartbeat?: TriggerHeartbeatConfig
  scriptProbe?: TriggerScriptProbeConfig
  fileWatch?: TriggerFileWatchConfig
  webhookSecret?: PersistedWebhookSecret
  presenceReturn?: TriggerPresenceReturnConfig
  quietHours?: TriggerQuietHoursConfig
  dailyBudget?: TriggerDailyBudgetConfig
  cooldownMs?: number
  policy: TriggerPolicy
  sessionId?: string
  hasUnread: boolean
  unreadCount: number
  nextRunAt?: number
  lastRunAt?: number
  lastOutcome?: TriggerRunOutcome
  lastSummary?: string
  lastError?: string
  runsToday: number
  runsTodayDayKey?: string
  recentBriefSummaries: string[]
  createdAt: number
  updatedAt: number
}

interface PersistedStateFile {
  readonly globalPaused?: boolean
  readonly maxConcurrency?: number
  readonly awayDeliveries?: TriggerAwayDeliveryItem[]
  readonly recentDesktopNotifications?: TriggerDesktopNotificationRecord[]
  readonly lastHumanChatAtByAgent?: Record<string, number>
}

export function generateWebhookToken(): string {
  return `tr_${randomBytes(24).toString('base64url')}`
}

export function maskWebhookToken(token: string): string {
  const t = token.trim()
  if (t.length <= 10) return '****'
  return `${t.slice(0, 6)}…${t.slice(-4)}`
}

export function verifyWebhookTokenConstantTime(expected: string, provided: string): boolean {
  if (!expected || !provided) return false
  const expectedBuf = Buffer.from(expected, 'utf8')
  const providedBuf = Buffer.from(provided, 'utf8')
  if (expectedBuf.length !== providedBuf.length) {
    timingSafeEqual(expectedBuf, expectedBuf)
    return false
  }
  return timingSafeEqual(expectedBuf, providedBuf)
}

function validatePolicyInput(raw?: Partial<TriggerPolicy>): void {
  if (!raw || raw.mode === undefined) return
  if (typeof raw.mode !== 'string' || !VALID_POLICY_MODES.has(raw.mode)) {
    throw new TriggersError(
      'INVALID_RULE',
      `Unsupported trigger policy mode "${String(raw.mode)}". Expected one of: convenient, strict, custom.`,
      400,
    )
  }
}

function normalizePolicy(raw?: Partial<TriggerPolicy>): TriggerPolicy {
  const mode =
    raw?.mode === 'strict' || raw?.mode === 'custom' || raw?.mode === 'convenient'
      ? raw.mode
      : 'convenient'
  const cleanList = (arr?: readonly string[]): readonly string[] | undefined => {
    if (!Array.isArray(arr)) return undefined
    const out = arr.map(s => String(s).trim()).filter(Boolean)
    return out.length > 0 ? out : undefined
  }
  const allowTools = cleanList(raw?.allowTools)
  const denyTools = cleanList(raw?.denyTools)
  const allowReadPaths = cleanList(raw?.allowReadPaths)
  const allowWritePaths = cleanList(raw?.allowWritePaths)
  const denyPaths = cleanList(raw?.denyPaths)
  const allowCommands = cleanList(raw?.allowCommands)
  const denyCommands = cleanList(raw?.denyCommands)
  const notes = typeof raw?.notes === 'string' && raw.notes.trim() ? raw.notes.trim() : undefined

  return {
    mode,
    ...(allowTools ? { allowTools } : {}),
    ...(denyTools ? { denyTools } : {}),
    ...(allowReadPaths ? { allowReadPaths } : {}),
    ...(allowWritePaths ? { allowWritePaths } : {}),
    ...(denyPaths ? { denyPaths } : {}),
    ...(allowCommands ? { allowCommands } : {}),
    ...(denyCommands ? { denyCommands } : {}),
    ...(notes ? { notes } : {}),
  }
}

function cloneStoredRule(rule: StoredTriggerRule): StoredTriggerRule {
  return {
    ...rule,
    channels: [...rule.channels],
    ...(rule.schedule ? { schedule: { ...rule.schedule } } : {}),
    ...(rule.heartbeat ? { heartbeat: { ...rule.heartbeat } } : {}),
    ...(rule.scriptProbe ? { scriptProbe: { ...rule.scriptProbe } } : {}),
    ...(rule.fileWatch
      ? {
          fileWatch: {
            watchPaths: [...rule.fileWatch.watchPaths],
            ...(rule.fileWatch.ignorePatterns ? { ignorePatterns: [...rule.fileWatch.ignorePatterns] } : {}),
            ...(rule.fileWatch.debounceMs !== undefined ? { debounceMs: rule.fileWatch.debounceMs } : {}),
            ...(rule.fileWatch.outputDirExclude
              ? { outputDirExclude: [...rule.fileWatch.outputDirExclude] }
              : {}),
          },
        }
      : {}),
    ...(rule.webhookSecret ? { webhookSecret: { ...rule.webhookSecret } } : {}),
    ...(rule.presenceReturn ? { presenceReturn: { ...rule.presenceReturn } } : {}),
    ...(rule.quietHours ? { quietHours: { ...rule.quietHours } } : {}),
    ...(rule.dailyBudget ? { dailyBudget: { ...rule.dailyBudget } } : {}),
    policy: normalizePolicy(rule.policy),
    recentBriefSummaries: [...rule.recentBriefSummaries],
  }
}

function validateFullCandidateRule(candidate: StoredTriggerRule, nowMs: number): void {
  if (typeof candidate.kind !== 'string' || !VALID_TRIGGER_KINDS.has(candidate.kind)) {
    throw new TriggersError(
      'INVALID_RULE',
      `Unsupported trigger kind "${String(candidate.kind)}".`,
      400,
    )
  }
  if (typeof candidate.mode !== 'string' || !VALID_SESSION_MODES.has(candidate.mode)) {
    throw new TriggersError(
      'INVALID_RULE',
      `Unsupported trigger session mode "${String(candidate.mode)}". Expected one of: chat, task, creator, custom.`,
      400,
    )
  }
  if (typeof candidate.memoryMode !== 'string' || !VALID_MEMORY_MODES.has(candidate.memoryMode)) {
    throw new TriggersError(
      'INVALID_RULE',
      `Unsupported trigger memoryMode "${String(candidate.memoryMode)}". Expected one of: write, readonly, incognito.`,
      400,
    )
  }
  if (typeof candidate.contextMode !== 'string' || !VALID_CONTEXT_MODES.has(candidate.contextMode)) {
    throw new TriggersError(
      'INVALID_RULE',
      `Unsupported trigger contextMode "${String(candidate.contextMode)}". Expected one of: continuous, stateless.`,
      400,
    )
  }
  if (!candidate.name.trim()) {
    throw new TriggersError('INVALID_RULE', 'Rule name cannot be empty.', 400)
  }
  if (!candidate.prompt.trim()) {
    throw new TriggersError('INVALID_RULE', 'Rule prompt cannot be empty.', 400)
  }
  if (!candidate.agentId.trim()) {
    throw new TriggersError('INVALID_RULE', 'Rule agentId cannot be empty.', 400)
  }

  if (candidate.quietHours) {
    try {
      validateQuietHoursConfig(candidate.quietHours)
    } catch (err) {
      throw new TriggersError(
        'INVALID_RULE',
        err instanceof Error ? err.message : 'Invalid quietHours configuration.',
        400,
      )
    }
  }

  if (candidate.dailyBudget) {
    if (
      !Number.isFinite(candidate.dailyBudget.maxRunsPerDay) ||
      candidate.dailyBudget.maxRunsPerDay < 1
    ) {
      throw new TriggersError('INVALID_RULE', 'dailyBudget.maxRunsPerDay must be >= 1.', 400)
    }
  }

  if (candidate.cooldownMs !== undefined) {
    if (!Number.isFinite(candidate.cooldownMs) || candidate.cooldownMs < 0) {
      throw new TriggersError('INVALID_RULE', 'cooldownMs must be a non-negative number.', 400)
    }
  }

  if (candidate.kind === 'schedule') {
    const sched = candidate.schedule
    if (!sched) {
      throw new TriggersError('INVALID_RULE', 'Schedule rule requires schedule configuration.', 400)
    }
    if (sched.timezone) {
      try {
        validateTimezone(sched.timezone)
      } catch {
        throw new TriggersError('INVALID_RULE', `Invalid timezone "${sched.timezone}".`, 400)
      }
    }
    const cron = sched.cron?.trim() || undefined
    const intervalMs = sched.intervalMs
    if (!cron && (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs < 1_000)) {
      throw new TriggersError(
        'INVALID_RULE',
        'Schedule rule requires a valid cron expression or intervalMs >= 1000.',
        400,
      )
    }
    if (cron) {
      try {
        computeNextCronTime(cron, nowMs, sched.timezone)
      } catch (err) {
        throw new TriggersError(
          'INVALID_RULE',
          err instanceof Error ? err.message : `Invalid cron expression "${cron}".`,
          400,
        )
      }
    }
  } else if (candidate.kind === 'heartbeat') {
    if (!candidate.heartbeat) {
      throw new TriggersError('INVALID_RULE', 'Heartbeat rule requires heartbeat configuration.', 400)
    }
  } else if (candidate.kind === 'script_probe') {
    if (!candidate.scriptProbe) {
      throw new TriggersError('INVALID_RULE', 'Script probe rule requires scriptProbe configuration.', 400)
    }
    if (!candidate.scriptProbe.scriptPath?.trim()) {
      throw new TriggersError('INVALID_RULE', 'scriptProbe.scriptPath cannot be empty.', 400)
    }
  } else if (candidate.kind === 'file_watch') {
    if (!candidate.fileWatch) {
      throw new TriggersError('INVALID_RULE', 'File watch rule requires fileWatch configuration.', 400)
    }
  } else if (candidate.kind === 'presence_return') {
    if (!candidate.presenceReturn) {
      throw new TriggersError('INVALID_RULE', 'Presence return rule requires presenceReturn configuration.', 400)
    }
  }
}

export function computeRuleNextRunAt(rule: StoredTriggerRule, nowMs: number): number | undefined {
  if (!rule.enabled) return undefined
  if (rule.kind === 'schedule') {
    const sched = rule.schedule
    if (!sched) return undefined
    if (sched.cron && sched.cron.trim()) {
      return computeNextCronTime(sched.cron, nowMs, sched.timezone)
    }
    if (typeof sched.intervalMs === 'number' && Number.isFinite(sched.intervalMs) && sched.intervalMs >= 1_000) {
      return computeNextIntervalTime(sched.intervalMs, nowMs)
    }
    return undefined
  }
  if (rule.kind === 'heartbeat') {
    const hb = rule.heartbeat
    if (!hb) return undefined
    const interval =
      Number.isFinite(hb.currentIntervalMs) && hb.currentIntervalMs >= 10_000
        ? hb.currentIntervalMs
        : computeNextHeartbeatInterval(hb.minIntervalMs, hb.maxIntervalMs)
    return nowMs + interval
  }
  if (rule.kind === 'script_probe') {
    const interval = rule.scriptProbe?.intervalMs ?? DEFAULT_PROBE_INTERVAL_MS
    return computeNextIntervalTime(interval, nowMs)
  }
  return undefined
}

export class TriggerStore {
  readonly baseDir: string
  readonly probesDir: string
  private readonly rulesFile: string
  private readonly runsFile: string
  private readonly stateFile: string

  private readonly rules = new Map<string, StoredTriggerRule>()
  private recentRuns: TriggerRunLogEntry[] = []
  private awayDeliveries: TriggerAwayDeliveryItem[] = []
  private recentDesktopNotifications: TriggerDesktopNotificationRecord[] = []
  private readonly lastHumanChatAtByAgent = new Map<string, number>()
  private globalPaused: boolean
  private maxConcurrency: number

  constructor(options: {
    readonly baseDir: string
    readonly defaultGlobalPaused?: boolean
    readonly defaultMaxConcurrency?: number
  }) {
    this.baseDir = options.baseDir
    this.probesDir = join(this.baseDir, 'probes')
    this.rulesFile = join(this.baseDir, 'rules.json')
    this.runsFile = join(this.baseDir, 'runs.json')
    this.stateFile = join(this.baseDir, 'state.json')
    this.globalPaused = Boolean(options.defaultGlobalPaused)
    this.maxConcurrency = Math.min(16, Math.max(1, options.defaultMaxConcurrency ?? 3))
    mkdirSync(this.baseDir, { recursive: true })
    mkdirSync(this.probesDir, { recursive: true })
    this.loadFromDisk()
  }

  private loadFromDisk(): void {
    if (existsSync(this.stateFile)) {
      try {
        const parsed = JSON.parse(readFileSync(this.stateFile, 'utf8')) as PersistedStateFile
        if (typeof parsed.globalPaused === 'boolean') this.globalPaused = parsed.globalPaused
        if (typeof parsed.maxConcurrency === 'number' && Number.isFinite(parsed.maxConcurrency)) {
          this.maxConcurrency = Math.min(16, Math.max(1, Math.floor(parsed.maxConcurrency)))
        }
        if (Array.isArray(parsed.awayDeliveries)) {
          this.awayDeliveries = parsed.awayDeliveries.slice(0, MAX_AWAY_DELIVERIES)
        }
        if (Array.isArray(parsed.recentDesktopNotifications)) {
          this.recentDesktopNotifications = parsed.recentDesktopNotifications.slice(
            0,
            MAX_RECENT_DESKTOP_NOTIFICATIONS,
          )
        }
        if (parsed.lastHumanChatAtByAgent && typeof parsed.lastHumanChatAtByAgent === 'object') {
          for (const [agentId, ts] of Object.entries(parsed.lastHumanChatAtByAgent)) {
            if (agentId.trim() && typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
              this.lastHumanChatAtByAgent.set(agentId.trim(), ts)
            }
          }
        }
      } catch {
        // Tolerate corrupted state file on startup
      }
    }

    let repairedRules = false
    if (existsSync(this.rulesFile)) {
      try {
        const parsed = JSON.parse(readFileSync(this.rulesFile, 'utf8')) as unknown
        if (Array.isArray(parsed)) {
          for (const raw of parsed) {
            if (raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string') {
              const r = raw as StoredTriggerRule
              if (!Array.isArray(r.recentBriefSummaries)) {
                r.recentBriefSummaries = []
              }
              if (r.lastOutcome === 'running') {
                r.lastOutcome = 'skipped'
                repairedRules = true
              }
              this.rules.set(r.id, r)
            }
          }
        }
      } catch {
        // Tolerate corrupted rules file
      }
    }
    if (repairedRules) {
      try {
        this.saveRules()
      } catch {
        // Non-fatal startup recovery persist error
      }
    }

    let repairedRuns = false
    if (existsSync(this.runsFile)) {
      try {
        const parsed = JSON.parse(readFileSync(this.runsFile, 'utf8')) as unknown
        if (Array.isArray(parsed)) {
          const nowMs = Date.now()
          this.recentRuns = (parsed as TriggerRunLogEntry[]).slice(0, MAX_RECENT_RUN_LOGS).map(entry => {
            if (entry && entry.outcome === 'running') {
              repairedRuns = true
              return {
                ...entry,
                outcome: 'skipped' as const,
                finishedAt: entry.finishedAt ?? nowMs,
                summary:
                  entry.summary ??
                  'Interrupted: triggers service restarted before previous run completed.',
              }
            }
            return entry
          })
        }
      } catch {
        // Tolerate corrupted runs file
      }
    }
    if (repairedRuns) {
      try {
        this.saveRuns()
      } catch {
        // Non-fatal startup recovery persist error
      }
    }
  }

  reconcileInFlightRunningEntries(nowMs: number, summary: string): boolean {
    let changed = false
    this.recentRuns = this.recentRuns.map(entry => {
      if (entry.outcome === 'running') {
        changed = true
        return {
          ...entry,
          outcome: 'skipped' as const,
          finishedAt: entry.finishedAt ?? nowMs,
          summary,
        }
      }
      return entry
    })
    if (changed) {
      try {
        this.saveRuns()
      } catch {
        // Ignore teardown persist errors
      }
    }
    let rulesChanged = false
    for (const rule of this.rules.values()) {
      if (rule.lastOutcome === 'running') {
        rule.lastOutcome = 'skipped'
        rulesChanged = true
      }
    }
    if (rulesChanged) {
      try {
        this.saveRules()
      } catch {
        // Ignore teardown persist errors
      }
    }
    return changed || rulesChanged
  }

  saveRules(): void {
    writeJsonAtomicSync(this.rulesFile, [...this.rules.values()])
  }

  saveRuns(): void {
    writeJsonAtomicSync(this.runsFile, this.recentRuns)
  }

  saveState(): void {
    const lastHumanChatObj: Record<string, number> = {}
    for (const [k, v] of this.lastHumanChatAtByAgent.entries()) {
      lastHumanChatObj[k] = v
    }
    writeJsonAtomicSync(this.stateFile, {
      globalPaused: this.globalPaused,
      maxConcurrency: this.maxConcurrency,
      awayDeliveries: this.awayDeliveries,
      recentDesktopNotifications: this.recentDesktopNotifications,
      lastHumanChatAtByAgent: lastHumanChatObj,
    })
  }

  getGlobalPaused(): boolean {
    return this.globalPaused
  }

  setGlobalPaused(paused: boolean): void {
    this.globalPaused = Boolean(paused)
    this.saveState()
  }

  getMaxConcurrency(): number {
    return this.maxConcurrency
  }

  setMaxConcurrency(max: number): void {
    if (!Number.isFinite(max) || max < 1 || max > 16) {
      throw new TriggersError('INVALID_CONCURRENCY', 'maxConcurrency must be an integer between 1 and 16.', 400)
    }
    this.maxConcurrency = Math.floor(max)
    this.saveState()
  }

  getLastHumanChatAt(agentId: string): number | undefined {
    return this.lastHumanChatAtByAgent.get(agentId.trim())
  }

  recordHumanChatAt(agentId: string, timestampMs: number): void {
    const clean = agentId.trim()
    if (!clean || !Number.isFinite(timestampMs)) return
    const prev = this.lastHumanChatAtByAgent.get(clean) ?? 0
    if (timestampMs <= prev) return
    this.lastHumanChatAtByAgent.set(clean, timestampMs)
    this.saveState()
  }

  getRule(ruleId: string): StoredTriggerRule | undefined {
    return this.rules.get(ruleId)
  }

  listRules(): readonly StoredTriggerRule[] {
    return [...this.rules.values()]
  }

  findByHookId(hookId: string): StoredTriggerRule | undefined {
    for (const rule of this.rules.values()) {
      if (rule.kind === 'webhook' && rule.webhookSecret?.hookId === hookId) {
        return rule
      }
    }
    return undefined
  }

  findBySessionId(sessionId: string): StoredTriggerRule | undefined {
    const clean = sessionId.trim().replace(/^s_/, '')
    if (!clean) return undefined
    for (const rule of this.rules.values()) {
      if (rule.sessionId && rule.sessionId.replace(/^s_/, '') === clean) {
        return rule
      }
    }
    return undefined
  }

  probeDirForRule(ruleId: string): string {
    return join(this.probesDir, ruleId)
  }

  createRule(
    input: CreateTriggerRuleInput,
    options: { readonly defaultAgentId: string; readonly nowMs?: number },
  ): { readonly rule: StoredTriggerRule; readonly webhookToken?: string } {
    const now = options.nowMs ?? Date.now()
    const name = input.name.trim()
    if (!name) {
      throw new TriggersError('INVALID_RULE', 'Trigger rule name cannot be empty.', 400)
    }
    const prompt = input.prompt.trim()
    if (!prompt) {
      throw new TriggersError('INVALID_RULE', 'Trigger rule prompt cannot be empty.', 400)
    }

    validatePolicyInput(input.policy)
    const id = `trig-${randomUUID().slice(0, 12)}`
    const enabled = input.enabled ?? true
    const agentId = (input.agentId?.trim() || options.defaultAgentId).trim()
    const mode: TriggerSessionMode = input.mode ?? (input.kind === 'heartbeat' ? 'chat' : 'task')
    const memoryMode: TriggerMemoryMode =
      input.memoryMode ?? (input.kind === 'heartbeat' ? 'write' : 'readonly')
    const contextMode: TriggerContextMode = input.contextMode ?? 'continuous'
    const channels: TriggerChannelId[] =
      input.channels && input.channels.length > 0
        ? [...new Set(input.channels)]
        : ['session', 'home-away']

    let schedule: TriggerScheduleConfig | undefined
    let heartbeat: TriggerHeartbeatConfig | undefined
    let scriptProbe: TriggerScriptProbeConfig | undefined
    let fileWatch: TriggerFileWatchConfig | undefined
    let webhookSecret: PersistedWebhookSecret | undefined
    let presenceReturn: TriggerPresenceReturnConfig | undefined

    if (input.kind === 'schedule') {
      const cron = input.schedule?.cron?.trim() || undefined
      const intervalMs = input.schedule?.intervalMs
      schedule = {
        ...(cron ? { cron } : {}),
        ...(intervalMs !== undefined ? { intervalMs } : {}),
        ...(input.schedule?.timezone?.trim() ? { timezone: input.schedule.timezone.trim() } : {}),
      }
    } else if (input.kind === 'heartbeat') {
      const minIntervalMs = Math.max(10_000, Math.floor(input.heartbeat?.minIntervalMs ?? DEFAULT_HEARTBEAT_MIN_MS))
      const maxIntervalMs = Math.max(minIntervalMs, Math.floor(input.heartbeat?.maxIntervalMs ?? DEFAULT_HEARTBEAT_MAX_MS))
      const currentIntervalMs = Math.min(
        maxIntervalMs,
        Math.max(
          minIntervalMs,
          Math.floor(
            input.heartbeat?.currentIntervalMs ??
              computeNextHeartbeatInterval(minIntervalMs, maxIntervalMs),
          ),
        ),
      )
      heartbeat = {
        minIntervalMs,
        maxIntervalMs,
        currentIntervalMs,
        ...(input.heartbeat?.avoidRecentChatMs !== undefined
          ? { avoidRecentChatMs: Math.max(0, Math.floor(input.heartbeat.avoidRecentChatMs)) }
          : {}),
      }
    } else if (input.kind === 'script_probe') {
      const runtime = input.scriptProbe?.runtime === 'python' ? 'python' : 'node'
      const scriptPath =
        input.scriptProbe?.scriptPath?.trim() || (runtime === 'python' ? 'probe.py' : 'probe.mjs')
      const intervalMs = Math.max(5_000, Math.floor(input.scriptProbe?.intervalMs ?? DEFAULT_PROBE_INTERVAL_MS))
      scriptProbe = {
        runtime,
        scriptPath,
        intervalMs,
        ...(input.scriptProbe?.timeoutMs !== undefined
          ? { timeoutMs: Math.max(500, Math.floor(input.scriptProbe.timeoutMs)) }
          : {}),
        hasStateFile: true,
      }
    } else if (input.kind === 'file_watch') {
      const watchPaths = (input.fileWatch?.watchPaths ?? []).map(p => p.trim()).filter(Boolean)
      fileWatch = {
        watchPaths,
        ...(input.fileWatch?.ignorePatterns ? { ignorePatterns: [...input.fileWatch.ignorePatterns] } : {}),
        ...(input.fileWatch?.debounceMs !== undefined
          ? { debounceMs: Math.max(100, Math.floor(input.fileWatch.debounceMs)) }
          : {}),
        ...(input.fileWatch?.outputDirExclude
          ? { outputDirExclude: [...input.fileWatch.outputDirExclude] }
          : {}),
      }
    } else if (input.kind === 'webhook') {
      webhookSecret = {
        hookId: `hk_${randomBytes(8).toString('hex')}`,
        token: generateWebhookToken(),
      }
    } else if (input.kind === 'presence_return') {
      presenceReturn = {
        minAwayMs: Math.max(60_000, Math.floor(input.presenceReturn?.minAwayMs ?? DEFAULT_PRESENCE_MIN_AWAY_MS)),
        cooldownMs: Math.max(60_000, Math.floor(input.presenceReturn?.cooldownMs ?? DEFAULT_PRESENCE_COOLDOWN_MS)),
      }
    }

    const rule: StoredTriggerRule = {
      id,
      name,
      ...(input.description?.trim() ? { description: input.description.trim() } : {}),
      enabled,
      kind: input.kind,
      agentId,
      mode,
      ...(input.customPresetId?.trim() ? { customPresetId: input.customPresetId.trim() } : {}),
      memoryMode,
      ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
      contextMode,
      ...(input.statelessRecentSummaryCount !== undefined
        ? { statelessRecentSummaryCount: Math.min(3, Math.max(0, Math.floor(input.statelessRecentSummaryCount))) }
        : contextMode === 'stateless'
          ? { statelessRecentSummaryCount: 2 }
          : {}),
      prompt,
      channels,
      ...(schedule ? { schedule } : {}),
      ...(heartbeat ? { heartbeat } : {}),
      ...(scriptProbe ? { scriptProbe } : {}),
      ...(fileWatch ? { fileWatch } : {}),
      ...(webhookSecret ? { webhookSecret } : {}),
      ...(presenceReturn ? { presenceReturn } : {}),
      ...(input.quietHours ? { quietHours: { ...input.quietHours } } : {}),
      ...(input.dailyBudget
        ? {
            dailyBudget: {
              enabled: Boolean(input.dailyBudget.enabled),
              maxRunsPerDay: Math.floor(input.dailyBudget.maxRunsPerDay),
            },
          }
        : {}),
      ...(input.cooldownMs !== undefined ? { cooldownMs: Math.floor(input.cooldownMs) } : {}),
      policy: normalizePolicy(input.policy),
      hasUnread: false,
      unreadCount: 0,
      runsToday: 0,
      runsTodayDayKey: getLocalDayKey(now, schedule?.timezone),
      recentBriefSummaries: [],
      createdAt: now,
      updatedAt: now,
    }

    // Validate complete candidate BEFORE mutating store or disk
    validateFullCandidateRule(rule, now)

    const nextRunAt = computeRuleNextRunAt(rule, now)
    if (nextRunAt !== undefined) {
      rule.nextRunAt = nextRunAt
    }

    this.rules.set(rule.id, rule)
    this.saveRules()
    return {
      rule,
      ...(webhookSecret ? { webhookToken: webhookSecret.token } : {}),
    }
  }

  /**
   * Atomically build and validate the full candidate rule BEFORE mutating the Map or saving to disk.
   * Supports explicit `null` clearing on optional fields (`description`, `customPresetId`, `cwd`,
   * `quietHours`, `dailyBudget`, `cooldownMs`) while omitted (`undefined`) fields remain unchanged.
   */
  updateRule(
    ruleId: string,
    patch: UpdateTriggerRuleInput,
    nowMs = Date.now(),
  ): StoredTriggerRule {
    const existing = this.rules.get(ruleId)
    if (!existing) {
      throw new TriggersError('RULE_NOT_FOUND', `Trigger rule "${ruleId}" not found.`, 404)
    }

    // Reject mutating session-bound identity/mode/memory/cwd once a dedicated session already exists
    if (existing.sessionId) {
      const nextAgentId = patch.agentId !== undefined ? patch.agentId.trim() : existing.agentId
      const nextMode = patch.mode !== undefined ? patch.mode : existing.mode
      const nextCustomPreset =
        patch.customPresetId === null
          ? undefined
          : typeof patch.customPresetId === 'string'
            ? patch.customPresetId.trim() || undefined
            : existing.customPresetId
      const nextMemoryMode = patch.memoryMode !== undefined ? patch.memoryMode : existing.memoryMode
      const nextCwd =
        patch.cwd === null
          ? undefined
          : typeof patch.cwd === 'string'
            ? patch.cwd.trim() || undefined
            : existing.cwd

      const immutableChanges: string[] = []
      if (nextAgentId !== existing.agentId) immutableChanges.push('agentId')
      if (nextMode !== existing.mode) immutableChanges.push('mode')
      if (nextCustomPreset !== existing.customPresetId) immutableChanges.push('customPresetId')
      if (nextMemoryMode !== existing.memoryMode) immutableChanges.push('memoryMode')
      if (nextCwd !== existing.cwd) immutableChanges.push('cwd')

      if (immutableChanges.length > 0) {
        throw new TriggersError(
          'SESSION_IMMUTABLE_FIELD',
          `Cannot modify ${immutableChanges.join(', ')} on rule "${ruleId}" after its dedicated session ("${existing.sessionId}") has been created; delete the session or create a new rule.`,
          409,
        )
      }
    }

    const candidate = cloneStoredRule(existing)

    if (patch.name !== undefined) {
      const trimmed = patch.name.trim()
      if (!trimmed) throw new TriggersError('INVALID_RULE', 'Rule name cannot be empty.', 400)
      candidate.name = trimmed
    }
    if (patch.description === null) delete candidate.description
    else if (typeof patch.description === 'string') {
      const trimmed = patch.description.trim()
      if (trimmed) candidate.description = trimmed
      else delete candidate.description
    }
    if (patch.enabled !== undefined) candidate.enabled = Boolean(patch.enabled)
    if (patch.agentId !== undefined) {
      const trimmed = patch.agentId.trim()
      if (!trimmed) throw new TriggersError('INVALID_RULE', 'Rule agentId cannot be empty.', 400)
      candidate.agentId = trimmed
    }
    if (patch.mode !== undefined) candidate.mode = patch.mode
    if (patch.customPresetId === null) delete candidate.customPresetId
    else if (typeof patch.customPresetId === 'string') {
      const trimmed = patch.customPresetId.trim()
      if (trimmed) candidate.customPresetId = trimmed
      else delete candidate.customPresetId
    }
    if (patch.memoryMode !== undefined) candidate.memoryMode = patch.memoryMode
    if (patch.cwd === null) delete candidate.cwd
    else if (typeof patch.cwd === 'string') {
      const trimmed = patch.cwd.trim()
      if (trimmed) candidate.cwd = trimmed
      else delete candidate.cwd
    }
    if (patch.contextMode !== undefined) candidate.contextMode = patch.contextMode
    if (patch.statelessRecentSummaryCount !== undefined) {
      candidate.statelessRecentSummaryCount = Math.min(
        3,
        Math.max(0, Math.floor(patch.statelessRecentSummaryCount)),
      )
    }
    if (patch.prompt !== undefined) {
      const trimmed = patch.prompt.trim()
      if (!trimmed) throw new TriggersError('INVALID_RULE', 'Rule prompt cannot be empty.', 400)
      candidate.prompt = trimmed
    }
    if (patch.channels !== undefined && patch.channels.length > 0) {
      candidate.channels = [...new Set(patch.channels)]
    }

    let timingChanged = patch.enabled !== undefined
    if (patch.schedule === null) {
      delete candidate.schedule
      timingChanged = true
    } else if (patch.schedule !== undefined) {
      const cron = patch.schedule.cron?.trim() || undefined
      const timezone = patch.schedule.timezone?.trim() || undefined
      candidate.schedule = {
        ...(cron ? { cron } : {}),
        ...(patch.schedule.intervalMs !== undefined ? { intervalMs: patch.schedule.intervalMs } : {}),
        ...(timezone ? { timezone } : {}),
      }
      timingChanged = true
    }
    if (patch.heartbeat === null) {
      delete candidate.heartbeat
      timingChanged = true
    } else if (patch.heartbeat !== undefined) {
      const minIntervalMs = Math.max(
        10_000,
        Math.floor(patch.heartbeat.minIntervalMs ?? candidate.heartbeat?.minIntervalMs ?? DEFAULT_HEARTBEAT_MIN_MS),
      )
      const maxIntervalMs = Math.max(
        minIntervalMs,
        Math.floor(patch.heartbeat.maxIntervalMs ?? candidate.heartbeat?.maxIntervalMs ?? DEFAULT_HEARTBEAT_MAX_MS),
      )
      const currentIntervalMs = Math.min(
        maxIntervalMs,
        Math.max(
          minIntervalMs,
          Math.floor(
            patch.heartbeat.currentIntervalMs ??
              candidate.heartbeat?.currentIntervalMs ??
              computeNextHeartbeatInterval(minIntervalMs, maxIntervalMs),
          ),
        ),
      )
      candidate.heartbeat = {
        minIntervalMs,
        maxIntervalMs,
        currentIntervalMs,
        ...(patch.heartbeat.avoidRecentChatMs !== undefined
          ? { avoidRecentChatMs: Math.max(0, Math.floor(patch.heartbeat.avoidRecentChatMs)) }
          : candidate.heartbeat?.avoidRecentChatMs !== undefined
            ? { avoidRecentChatMs: candidate.heartbeat.avoidRecentChatMs }
            : {}),
      }
      timingChanged = true
    }
    if (patch.scriptProbe === null) {
      delete candidate.scriptProbe
      timingChanged = true
    } else if (patch.scriptProbe !== undefined) {
      candidate.scriptProbe = {
        runtime: patch.scriptProbe.runtime ?? candidate.scriptProbe?.runtime ?? 'node',
        scriptPath: patch.scriptProbe.scriptPath ?? candidate.scriptProbe?.scriptPath ?? 'probe.mjs',
        intervalMs: Math.max(
          5_000,
          Math.floor(patch.scriptProbe.intervalMs ?? candidate.scriptProbe?.intervalMs ?? DEFAULT_PROBE_INTERVAL_MS),
        ),
        ...(patch.scriptProbe.timeoutMs !== undefined
          ? { timeoutMs: Math.max(500, Math.floor(patch.scriptProbe.timeoutMs)) }
          : candidate.scriptProbe?.timeoutMs !== undefined
            ? { timeoutMs: candidate.scriptProbe.timeoutMs }
            : {}),
        hasStateFile: true,
      }
      timingChanged = true
    }
    if (patch.fileWatch === null) {
      delete candidate.fileWatch
    } else if (patch.fileWatch !== undefined) {
      candidate.fileWatch = {
        watchPaths: [...(patch.fileWatch.watchPaths ?? candidate.fileWatch?.watchPaths ?? [])],
        ...(patch.fileWatch.ignorePatterns !== undefined
          ? { ignorePatterns: [...patch.fileWatch.ignorePatterns] }
          : candidate.fileWatch?.ignorePatterns
            ? { ignorePatterns: [...candidate.fileWatch.ignorePatterns] }
            : {}),
        ...(patch.fileWatch.debounceMs !== undefined
          ? { debounceMs: Math.max(100, Math.floor(patch.fileWatch.debounceMs)) }
          : candidate.fileWatch?.debounceMs !== undefined
            ? { debounceMs: candidate.fileWatch.debounceMs }
            : {}),
        ...(patch.fileWatch.outputDirExclude !== undefined
          ? { outputDirExclude: [...patch.fileWatch.outputDirExclude] }
          : candidate.fileWatch?.outputDirExclude
            ? { outputDirExclude: [...candidate.fileWatch.outputDirExclude] }
            : {}),
      }
    }
    if (patch.presenceReturn === null) {
      delete candidate.presenceReturn
    } else if (patch.presenceReturn !== undefined) {
      candidate.presenceReturn = {
        minAwayMs: Math.max(
          60_000,
          Math.floor(patch.presenceReturn.minAwayMs ?? candidate.presenceReturn?.minAwayMs ?? DEFAULT_PRESENCE_MIN_AWAY_MS),
        ),
        cooldownMs: Math.max(
          60_000,
          Math.floor(patch.presenceReturn.cooldownMs ?? candidate.presenceReturn?.cooldownMs ?? DEFAULT_PRESENCE_COOLDOWN_MS),
        ),
      }
    }
    if (patch.quietHours === null) delete candidate.quietHours
    else if (patch.quietHours !== undefined) candidate.quietHours = { ...patch.quietHours }
    if (patch.dailyBudget === null) delete candidate.dailyBudget
    else if (patch.dailyBudget !== undefined) {
      candidate.dailyBudget = {
        enabled: Boolean(patch.dailyBudget.enabled),
        maxRunsPerDay: Math.floor(patch.dailyBudget.maxRunsPerDay),
      }
    }
    if (patch.cooldownMs === null) delete candidate.cooldownMs
    else if (patch.cooldownMs !== undefined) candidate.cooldownMs = Math.floor(patch.cooldownMs)
    if (patch.policy !== undefined) {
      validatePolicyInput(patch.policy)
      candidate.policy = normalizePolicy({ ...candidate.policy, ...patch.policy })
    }

    // Validate complete candidate BEFORE committing to Map or disk
    validateFullCandidateRule(candidate, nowMs)

    if (timingChanged) {
      const next = computeRuleNextRunAt(candidate, nowMs)
      if (next !== undefined) candidate.nextRunAt = next
      else delete candidate.nextRunAt
    }

    candidate.updatedAt = nowMs
    this.rules.set(ruleId, candidate)
    this.saveRules()
    return candidate
  }

  deleteRule(ruleId: string): boolean {
    const existed = this.rules.delete(ruleId)
    if (!existed) return false
    this.saveRules()
    // Purge any in-flight `'running'` log entries for this deleted rule so aborted runs never linger as zombie running entries
    const prevRunsLen = this.recentRuns.length
    this.recentRuns = this.recentRuns.filter(r => !(r.ruleId === ruleId && r.outcome === 'running'))
    if (this.recentRuns.length !== prevRunsLen) {
      this.saveRuns()
    }
    try {
      rmSync(this.probeDirForRule(ruleId), { recursive: true, force: true })
    } catch {
      // Ignore cleanup errors
    }
    return true
  }

  rotateWebhookToken(ruleId: string, nowMs = Date.now()): string {
    const rule = this.rules.get(ruleId)
    if (!rule || rule.kind !== 'webhook' || !rule.webhookSecret) {
      throw new TriggersError('NOT_A_WEBHOOK_RULE', `Rule "${ruleId}" is not a webhook trigger.`, 400)
    }
    const nextToken = generateWebhookToken()
    rule.webhookSecret = {
      hookId: rule.webhookSecret.hookId,
      token: nextToken,
    }
    rule.updatedAt = nowMs
    this.saveRules()
    return nextToken
  }

  revealWebhookToken(ruleId: string): string {
    const rule = this.rules.get(ruleId)
    if (!rule || rule.kind !== 'webhook' || !rule.webhookSecret) {
      throw new TriggersError('NOT_A_WEBHOOK_RULE', `Rule "${ruleId}" is not a webhook trigger.`, 400)
    }
    return rule.webhookSecret.token
  }

  markSessionRead(sessionId: string): boolean {
    const rule = this.findBySessionId(sessionId)
    if (!rule || (!rule.hasUnread && rule.unreadCount === 0)) return false
    rule.hasUnread = false
    rule.unreadCount = 0
    this.saveRules()
    return true
  }

  /**
   * Unlink a deleted session from any rule AND purge its stale references from
   * `awayDeliveries` and `recentDesktopNotifications`.
   */
  unlinkDeletedSession(sessionId: string): boolean {
    const clean = sessionId.trim().replace(/^s_/, '')
    if (!clean) return false

    let rulesChanged = false
    const rule = this.findBySessionId(clean)
    if (rule) {
      delete rule.sessionId
      rule.hasUnread = false
      rule.unreadCount = 0
      rulesChanged = true
    }

    const prevAwayLen = this.awayDeliveries.length
    this.awayDeliveries = this.awayDeliveries.filter(
      item => item.sessionId.trim().replace(/^s_/, '') !== clean,
    )
    const prevDesktopLen = this.recentDesktopNotifications.length
    this.recentDesktopNotifications = this.recentDesktopNotifications.filter(
      item => item.sessionId.trim().replace(/^s_/, '') !== clean,
    )
    const stateChanged =
      this.awayDeliveries.length !== prevAwayLen ||
      this.recentDesktopNotifications.length !== prevDesktopLen

    if (rulesChanged) this.saveRules()
    if (stateChanged) this.saveState()
    return rulesChanged || stateChanged
  }

  syncRunsToday(rule: StoredTriggerRule, nowMs: number): number {
    const dayKey = getLocalDayKey(nowMs, rule.schedule?.timezone)
    if (rule.runsTodayDayKey !== dayKey) {
      rule.runsTodayDayKey = dayKey
      rule.runsToday = 0
    }
    return rule.runsToday
  }

  appendRunLog(entry: TriggerRunLogEntry): void {
    const idx = this.recentRuns.findIndex(r => r.runId === entry.runId)
    if (idx >= 0) {
      this.recentRuns[idx] = entry
    } else {
      this.recentRuns.unshift(entry)
      if (this.recentRuns.length > MAX_RECENT_RUN_LOGS) {
        this.recentRuns.length = MAX_RECENT_RUN_LOGS
      }
    }
    this.saveRuns()
  }

  listRuns(ruleId?: string, limit = 50): readonly TriggerRunLogEntry[] {
    const safeLimit = Math.min(MAX_RECENT_RUN_LOGS, Math.max(1, Math.floor(limit)))
    const filtered = ruleId ? this.recentRuns.filter(r => r.ruleId === ruleId) : this.recentRuns
    return filtered.slice(0, safeLimit)
  }

  pushAwayDelivery(item: TriggerAwayDeliveryItem): void {
    this.awayDeliveries.unshift(item)
    if (this.awayDeliveries.length > MAX_AWAY_DELIVERIES) {
      this.awayDeliveries.length = MAX_AWAY_DELIVERIES
    }
    this.saveState()
  }

  listAwayDeliveries(): readonly TriggerAwayDeliveryItem[] {
    return this.awayDeliveries
  }

  pushDesktopNotification(record: TriggerDesktopNotificationRecord): void {
    this.recentDesktopNotifications.unshift(record)
    if (this.recentDesktopNotifications.length > MAX_RECENT_DESKTOP_NOTIFICATIONS) {
      this.recentDesktopNotifications.length = MAX_RECENT_DESKTOP_NOTIFICATIONS
    }
    this.saveState()
  }

  listRecentDesktopNotifications(): readonly TriggerDesktopNotificationRecord[] {
    return this.recentDesktopNotifications
  }

  toPublicRuleView(rule: StoredTriggerRule, isRunning: boolean, nowMs = Date.now()): TriggerRuleView {
    const runsToday = this.syncRunsToday(rule, nowMs)
    return {
      id: rule.id,
      name: rule.name,
      ...(rule.description ? { description: rule.description } : {}),
      enabled: rule.enabled,
      kind: rule.kind,
      agentId: rule.agentId,
      mode: rule.mode,
      ...(rule.customPresetId ? { customPresetId: rule.customPresetId } : {}),
      memoryMode: rule.memoryMode,
      ...(rule.cwd ? { cwd: rule.cwd } : {}),
      contextMode: rule.contextMode,
      ...(rule.statelessRecentSummaryCount !== undefined
        ? { statelessRecentSummaryCount: rule.statelessRecentSummaryCount }
        : {}),
      prompt: rule.prompt,
      channels: [...rule.channels],
      ...(rule.schedule ? { schedule: { ...rule.schedule } } : {}),
      ...(rule.heartbeat ? { heartbeat: { ...rule.heartbeat } } : {}),
      ...(rule.scriptProbe ? { scriptProbe: { ...rule.scriptProbe } } : {}),
      ...(rule.fileWatch ? { fileWatch: { ...rule.fileWatch } } : {}),
      ...(rule.webhookSecret
        ? {
            webhook: {
              hookId: rule.webhookSecret.hookId,
              endpointPath: `/api/apsis/triggers/hooks/${rule.webhookSecret.hookId}`,
              tokenPreview: maskWebhookToken(rule.webhookSecret.token),
            },
          }
        : {}),
      ...(rule.presenceReturn ? { presenceReturn: { ...rule.presenceReturn } } : {}),
      ...(rule.quietHours ? { quietHours: { ...rule.quietHours } } : {}),
      ...(rule.dailyBudget ? { dailyBudget: { ...rule.dailyBudget } } : {}),
      ...(rule.cooldownMs !== undefined ? { cooldownMs: rule.cooldownMs } : {}),
      policy: { ...rule.policy },
      ...(rule.sessionId ? { sessionId: rule.sessionId } : {}),
      hasUnread: rule.hasUnread,
      unreadCount: rule.unreadCount,
      running: isRunning,
      ...(rule.nextRunAt !== undefined ? { nextRunAt: rule.nextRunAt } : {}),
      ...(rule.lastRunAt !== undefined ? { lastRunAt: rule.lastRunAt } : {}),
      ...(rule.lastOutcome ? { lastOutcome: rule.lastOutcome } : {}),
      ...(rule.lastSummary ? { lastSummary: rule.lastSummary } : {}),
      ...(rule.lastError ? { lastError: rule.lastError } : {}),
      runsToday,
      createdAt: rule.createdAt,
      updatedAt: rule.updatedAt,
    }
  }
}
