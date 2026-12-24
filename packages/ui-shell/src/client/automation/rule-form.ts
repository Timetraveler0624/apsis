import type {
  ApsisTriggerChannelId,
  ApsisTriggerContextMode,
  ApsisTriggerKind,
  ApsisTriggerPolicyLike,
  ApsisTriggerRuleDraftInput,
  ApsisTriggerRulePatchInput,
  ApsisTriggerRuleViewLike,
} from '../chat/apsis-stores.js'
import type { ShellTranslate } from '../i18n.js'
import { scheduleForDisplay, scheduleIssue, serializeSchedulePreset, type SchedulePreset } from './schedule-preset.js'
import { displayMinutes, HEARTBEAT_MIN_MS, MINUTE, SCRIPT_MIN_MS } from './time.js'

export const CHANNELS = [
  ['session', 'triggers.channel.session'],
  ['home-away', 'triggers.channel.homeAway'],
  ['desktop-os', 'triggers.channel.desktopOs'],
] as const

export function orderedChannels(channels: readonly ApsisTriggerChannelId[]): ApsisTriggerChannelId[] {
  const remaining = new Set(channels)
  const builtIn: ApsisTriggerChannelId[] = []
  for (const [id] of CHANNELS) {
    if (remaining.delete(id)) builtIn.push(id)
  }
  return [...builtIn, ...remaining]
}

export type RuleFormState = {
  name: string
  description: string
  kind: ApsisTriggerKind
  agentId: string
  mode: 'chat' | 'task' | 'creator' | 'custom'
  memoryMode: 'write' | 'read_only' | 'off'
  contextMode: ApsisTriggerContextMode
  cwd: string
  prompt: string
  channels: ApsisTriggerChannelId[]
  schedule: SchedulePreset
  heartbeatMinMinutes: string
  heartbeatMaxMinutes: string
  avoidRecentChatMinutes: string
  scriptRuntime: 'node' | 'python'
  scriptPath: string
  scriptIntervalMinutes: string
  scriptTimeoutSec: string
  watchPathsText: string
  outputDirExcludeText: string
  debounceMs: string
  presenceMinAwayMinutes: string
  presenceCooldownMinutes: string
  quietHoursEnabled: boolean
  quietStart: string
  quietEnd: string
  dailyBudgetEnabled: boolean
  maxRunsPerDay: string
  cooldownMinutes: string
  policyMode: ApsisTriggerPolicyLike['mode']
}

export function createDefaultFormState(defaultAgentId: string): RuleFormState {
  return {
    name: '',
    description: '',
    kind: 'schedule',
    agentId: defaultAgentId,
    mode: 'task',
    memoryMode: 'write',
    contextMode: 'stateless',
    cwd: '',
    prompt: '',
    channels: ['session', 'home-away'],
    schedule: scheduleForDisplay(),
    heartbeatMinMinutes: '45',
    heartbeatMaxMinutes: '120',
    avoidRecentChatMinutes: '15',
    scriptRuntime: 'node',
    scriptPath: '',
    scriptIntervalMinutes: '15',
    scriptTimeoutSec: '30',
    watchPathsText: '',
    outputDirExcludeText: '',
    debounceMs: '1500',
    presenceMinAwayMinutes: '30',
    presenceCooldownMinutes: '120',
    quietHoursEnabled: false,
    quietStart: '23:00',
    quietEnd: '08:00',
    dailyBudgetEnabled: false,
    maxRunsPerDay: '12',
    cooldownMinutes: '',
    policyMode: 'convenient',
  }
}

const toMs = (value: string) => Math.round(Number(value) * MINUTE)
const validDuration = (value: string, minimumMs: number, unitMs = MINUTE) => {
  const ms = Math.round(Number(value) * unitMs)
  return value.trim() !== '' && Number.isSafeInteger(ms) && ms >= minimumMs
}

export function formStateFromRule(rule: ApsisTriggerRuleViewLike): RuleFormState {
  const base = createDefaultFormState(rule.agentId)
  const { heartbeat, scriptProbe, fileWatch, presenceReturn, quietHours, dailyBudget } = rule
  return {
    ...base,
    name: rule.name,
    description: rule.description ?? '',
    kind: rule.kind,
    mode: rule.mode,
    memoryMode: rule.memoryMode === 'incognito' ? 'off' : rule.memoryMode === 'readonly' ? 'read_only' : 'write',
    contextMode: rule.contextMode,
    cwd: rule.cwd ?? '',
    prompt: rule.prompt,
    channels: orderedChannels(rule.channels),
    schedule: scheduleForDisplay(rule.schedule),
    ...(heartbeat && {
      heartbeatMinMinutes: String(displayMinutes(heartbeat.minIntervalMs, HEARTBEAT_MIN_MS)),
      heartbeatMaxMinutes: String(displayMinutes(heartbeat.maxIntervalMs, HEARTBEAT_MIN_MS)),
      avoidRecentChatMinutes: String(displayMinutes(heartbeat.avoidRecentChatMs ?? 0)),
    }),
    ...(scriptProbe && {
      scriptRuntime: scriptProbe.runtime,
      scriptPath: scriptProbe.scriptPath,
      scriptIntervalMinutes: String(displayMinutes(scriptProbe.intervalMs, SCRIPT_MIN_MS)),
      scriptTimeoutSec: String((scriptProbe.timeoutMs ?? 30_000) / 1000),
    }),
    watchPathsText: fileWatch?.watchPaths.join('\n') ?? '',
    outputDirExcludeText: fileWatch?.outputDirExclude?.join('\n') ?? '',
    debounceMs: String(fileWatch?.debounceMs ?? base.debounceMs),
    ...(presenceReturn && {
      presenceMinAwayMinutes: String(displayMinutes(presenceReturn.minAwayMs)),
      presenceCooldownMinutes: String(displayMinutes(presenceReturn.cooldownMs)),
    }),
    quietHoursEnabled: quietHours?.enabled ?? false,
    quietStart: quietHours?.start ?? base.quietStart,
    quietEnd: quietHours?.end ?? base.quietEnd,
    dailyBudgetEnabled: dailyBudget?.enabled ?? false,
    maxRunsPerDay: String(dailyBudget?.maxRunsPerDay ?? base.maxRunsPerDay),
    cooldownMinutes: rule.cooldownMs ? String(displayMinutes(rule.cooldownMs)) : '',
    policyMode: rule.policy.mode,
  }
}

export function parsePaths(text: string): string[] {
  return [...new Set(text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean))]
}

export function validateRuleForm(form: RuleFormState, t: ShellTranslate): string | null {
  if (!form.name.trim() || !form.prompt.trim()) return t('triggers.form.validationRequired')
  if (form.quietHoursEnabled && (!form.quietStart || !form.quietEnd)) return t('automation.drawer.invalidTime')
  const invalid = t('automation.drawer.invalidInterval')
  if (form.dailyBudgetEnabled && (!Number.isSafeInteger(+form.maxRunsPerDay) || +form.maxRunsPerDay < 1)) {
    return t('automation.drawer.invalidLimit')
  }
  if (form.cooldownMinutes.trim() && !validDuration(form.cooldownMinutes, 0)) return invalid
  switch (form.kind) {
    case 'schedule': return scheduleIssue(form.schedule, t)
    case 'heartbeat':
      if (!validDuration(form.heartbeatMinMinutes, HEARTBEAT_MIN_MS) || !validDuration(form.heartbeatMaxMinutes, HEARTBEAT_MIN_MS)
        || !validDuration(form.avoidRecentChatMinutes, 0)) return invalid
      if (+form.heartbeatMaxMinutes < +form.heartbeatMinMinutes) return t('automation.drawer.invalidHeartbeat')
      break
    case 'script_probe':
      if (!form.scriptPath.trim()) return t('automation.drawer.requiredPath')
      if (!validDuration(form.scriptIntervalMinutes, SCRIPT_MIN_MS) || !validDuration(form.scriptTimeoutSec, 500, 1000)) return invalid
      break
    case 'file_watch':
      if (!parsePaths(form.watchPathsText).length) return t('automation.drawer.requiredPath')
      if (!Number.isSafeInteger(+form.debounceMs) || +form.debounceMs < 100) return t('automation.drawer.invalidDebounce')
      break
    case 'presence_return':
      if (!validDuration(form.presenceMinAwayMinutes, MINUTE) || !validDuration(form.presenceCooldownMinutes, MINUTE)) return invalid
  }
  return null
}

export function buildRuleDraftFromForm(form: RuleFormState): ApsisTriggerRuleDraftInput {
  const { kind } = form
  return {
    name: form.name.trim(),
    ...(form.description.trim() && { description: form.description.trim() }),
    enabled: true,
    kind,
    agentId: form.agentId,
    mode: form.mode,
    memoryMode: form.memoryMode === 'off' ? 'incognito' : form.memoryMode === 'read_only' ? 'readonly' : 'write',
    contextMode: form.contextMode,
    ...(form.cwd.trim() && { cwd: form.cwd.trim() }),
    prompt: form.prompt.trim(),
    channels: orderedChannels(form.channels),
    ...(kind === 'schedule' && { schedule: serializeSchedulePreset(form.schedule) }),
    ...(kind === 'heartbeat' && {
      heartbeat: {
        minIntervalMs: toMs(form.heartbeatMinMinutes),
        maxIntervalMs: toMs(form.heartbeatMaxMinutes),
        avoidRecentChatMs: toMs(form.avoidRecentChatMinutes),
      },
    }),
    ...(kind === 'script_probe' && {
      scriptProbe: {
        runtime: form.scriptRuntime,
        scriptPath: form.scriptPath.trim(),
        intervalMs: toMs(form.scriptIntervalMinutes),
        timeoutMs: Math.round(Number(form.scriptTimeoutSec) * 1000),
      },
    }),
    ...(kind === 'file_watch' && {
      fileWatch: {
        watchPaths: parsePaths(form.watchPathsText),
        outputDirExclude: parsePaths(form.outputDirExcludeText),
        debounceMs: Number(form.debounceMs),
      },
    }),
    ...(kind === 'presence_return' && {
      presenceReturn: {
        minAwayMs: toMs(form.presenceMinAwayMinutes),
        cooldownMs: toMs(form.presenceCooldownMinutes),
      },
    }),
    ...(form.quietHoursEnabled && {
      quietHours: { enabled: true, start: form.quietStart, end: form.quietEnd },
    }),
    ...(form.dailyBudgetEnabled && {
      dailyBudget: { enabled: true, maxRunsPerDay: Number(form.maxRunsPerDay) },
    }),
    ...(Number(form.cooldownMinutes) > 0 && { cooldownMs: toMs(form.cooldownMinutes) }),
    policy: { mode: form.policyMode },
  }
}

// The store merges partial condition objects, but replaces schedule as a whole.
// Compare only editable projections so defaults, running state and hidden fields never
// become writes, even when the live snapshot changes while a draft is open.
function changedFields<T extends object>(before: T | undefined, after: T | undefined): Partial<T> | undefined {
  if (!after) return undefined
  const changes: Partial<T> = {}
  for (const key of Object.keys(after) as (keyof T)[]) {
    if (JSON.stringify(before?.[key]) !== JSON.stringify(after[key])) changes[key] = after[key]
  }
  return Object.keys(changes).length ? changes : undefined
}

export function buildRulePatchFromForm(
  original: ApsisTriggerRuleViewLike,
  form: RuleFormState,
): ApsisTriggerRulePatchInput {
  const before = buildRuleDraftFromForm(formStateFromRule(original))
  const after = buildRuleDraftFromForm({ ...form, kind: original.kind })
  const channelsChanged = before.channels.length !== after.channels.length
    || before.channels.some(id => !after.channels.includes(id))
  const changed = (key: keyof ApsisTriggerRuleDraftInput) =>
    JSON.stringify(before[key]) !== JSON.stringify(after[key])
  const heartbeat = changedFields(before.heartbeat, after.heartbeat)
  const scriptProbe = changedFields(before.scriptProbe, after.scriptProbe)
  const fileWatch = changedFields(before.fileWatch, after.fileWatch)
  const presenceReturn = changedFields(before.presenceReturn, after.presenceReturn)
  return {
    ...(changed('name') && { name: after.name }),
    ...(changed('description') && { description: after.description ?? null }),
    ...(changed('agentId') && { agentId: after.agentId }),
    ...(changed('mode') && { mode: after.mode }),
    ...(changed('mode') && after.mode !== 'custom' && original.customPresetId && { customPresetId: null }),
    ...(changed('memoryMode') && { memoryMode: after.memoryMode }),
    ...(changed('contextMode') && { contextMode: after.contextMode }),
    ...(changed('cwd') && { cwd: after.cwd ?? null }),
    ...(changed('prompt') && { prompt: after.prompt }),
    ...(channelsChanged && { channels: after.channels }),
    ...(changed('schedule') && { schedule: serializeSchedulePreset(form.schedule, original.schedule) }),
    ...(heartbeat && { heartbeat }),
    ...(scriptProbe && { scriptProbe }),
    ...(fileWatch && { fileWatch }),
    ...(presenceReturn && { presenceReturn }),
    ...(changed('quietHours') && { quietHours: after.quietHours ?? null }),
    ...(changed('dailyBudget') && { dailyBudget: after.dailyBudget ?? null }),
    ...(changed('cooldownMs') && { cooldownMs: after.cooldownMs ?? null }),
    ...(changed('policy') && { policy: { ...original.policy, mode: form.policyMode } }),
  }
}
