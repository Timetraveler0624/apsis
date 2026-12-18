import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import type {
  ApsisSessionMemoryMode,
  ApsisTriggerChannelId,
  ApsisTriggerContextMode,
  ApsisTriggerKind,
  ApsisTriggerPolicyLike,
  ApsisTriggerRuleDraftInput,
  ApsisTriggerRulePatchInput,
  ApsisTriggerRuleViewLike,
  ApsisTriggerRunOutcome,
} from '../../chat/apsis-stores.js'
import type { ApsisShellLocaleKey, ShellTranslate } from '../../i18n.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsDisclosure,
  SettingsEmptyState,
  SettingsInput,
  SettingsRow,
  SettingsSectionHeader,
  SettingsSelect,
  SettingsToggle,
  settingsControlsCss,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsBadgeProps,
  type SettingsSectionProps,
} from './SettingsControls.js'
import css from './TriggersSection.module.css'

export interface TriggersSectionProps extends SettingsSectionProps {
  /** Optional partner filter pre-selected when deep-linking from Partner Profile. */
  readonly initialAgentFilter?: string | null
  readonly onClearAgentFilter?: () => void
}

export type RuleFormState = {
  editingRuleId: string | null
  name: string
  description: string
  kind: ApsisTriggerKind
  agentId: string
  mode: 'chat' | 'task' | 'creator' | 'custom'
  memoryMode: ApsisSessionMemoryMode
  contextMode: ApsisTriggerContextMode
  cwd: string
  prompt: string
  channels: ApsisTriggerChannelId[]
  cron: string
  intervalMinutes: string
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

const KIND_LOCALE_KEYS: Readonly<Record<ApsisTriggerKind, ApsisShellLocaleKey>> = {
  schedule: 'triggers.kind.schedule',
  heartbeat: 'triggers.kind.heartbeat',
  script_probe: 'triggers.kind.script_probe',
  file_watch: 'triggers.kind.file_watch',
  webhook: 'triggers.kind.webhook',
  presence_return: 'triggers.kind.presence_return',
}

const OUTCOME_META: Readonly<
  Record<
    ApsisTriggerRunOutcome,
    { readonly key: ApsisShellLocaleKey; readonly tone: SettingsBadgeProps['tone'] }
  >
> = {
  running: { key: 'triggers.outcome.running', tone: 'warm' },
  completed: { key: 'triggers.outcome.completed', tone: 'success' },
  silent: { key: 'triggers.outcome.silent', tone: 'neutral' },
  failed: { key: 'triggers.outcome.failed', tone: 'danger' },
  skipped: { key: 'triggers.outcome.skipped', tone: 'warn' },
  probe_noop: { key: 'triggers.outcome.probe_noop', tone: 'neutral' },
}

const BUILTIN_CHANNELS: readonly {
  readonly id: ApsisTriggerChannelId
  readonly labelKey: ApsisShellLocaleKey
}[] = [
  { id: 'session', labelKey: 'triggers.channel.session' },
  { id: 'home-away', labelKey: 'triggers.channel.homeAway' },
  { id: 'desktop-os', labelKey: 'triggers.channel.desktopOs' },
]

function createDefaultFormState(defaultAgentId: string): RuleFormState {
  return {
    editingRuleId: null,
    name: '',
    description: '',
    kind: 'heartbeat',
    agentId: defaultAgentId,
    mode: 'chat',
    memoryMode: 'write',
    contextMode: 'continuous',
    cwd: '',
    prompt: '',
    channels: ['session', 'home-away'],
    cron: '0 9 * * *',
    intervalMinutes: '60',
    heartbeatMinMinutes: '45',
    heartbeatMaxMinutes: '120',
    avoidRecentChatMinutes: '15',
    scriptRuntime: 'node',
    scriptPath: 'probe.mjs',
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

export function formStateFromRule(rule: ApsisTriggerRuleViewLike): RuleFormState {
  const base = createDefaultFormState(rule.agentId)
  return {
    ...base,
    editingRuleId: rule.id,
    name: rule.name,
    description: rule.description ?? '',
    kind: rule.kind,
    agentId: rule.agentId,
    mode: rule.mode,
    memoryMode: rule.memoryMode,
    contextMode: rule.contextMode,
    cwd: rule.cwd ?? '',
    prompt: rule.prompt,
    channels: rule.channels.length > 0 ? [...rule.channels] : ['session'],
    cron: rule.schedule?.cron ?? '',
    intervalMinutes: rule.schedule?.intervalMs
      ? String(Math.max(1, Math.round(rule.schedule.intervalMs / 60_000)))
      : base.intervalMinutes,
    heartbeatMinMinutes: rule.heartbeat
      ? String(Math.max(1, Math.round(rule.heartbeat.minIntervalMs / 60_000)))
      : base.heartbeatMinMinutes,
    heartbeatMaxMinutes: rule.heartbeat
      ? String(Math.max(1, Math.round(rule.heartbeat.maxIntervalMs / 60_000)))
      : base.heartbeatMaxMinutes,
    avoidRecentChatMinutes: rule.heartbeat?.avoidRecentChatMs
      ? String(Math.max(0, Math.round(rule.heartbeat.avoidRecentChatMs / 60_000)))
      : '0',
    scriptRuntime: rule.scriptProbe?.runtime ?? 'node',
    scriptPath: rule.scriptProbe?.scriptPath ?? base.scriptPath,
    scriptIntervalMinutes: rule.scriptProbe?.intervalMs
      ? String(Math.max(1, Math.round(rule.scriptProbe.intervalMs / 60_000)))
      : base.scriptIntervalMinutes,
    scriptTimeoutSec: rule.scriptProbe?.timeoutMs
      ? String(Math.max(1, Math.round(rule.scriptProbe.timeoutMs / 1000)))
      : base.scriptTimeoutSec,
    watchPathsText: (rule.fileWatch?.watchPaths ?? []).join('\n'),
    outputDirExcludeText: (rule.fileWatch?.outputDirExclude ?? []).join('\n'),
    debounceMs: rule.fileWatch?.debounceMs ? String(rule.fileWatch.debounceMs) : base.debounceMs,
    presenceMinAwayMinutes: rule.presenceReturn
      ? String(Math.max(1, Math.round(rule.presenceReturn.minAwayMs / 60_000)))
      : base.presenceMinAwayMinutes,
    presenceCooldownMinutes: rule.presenceReturn
      ? String(Math.max(1, Math.round(rule.presenceReturn.cooldownMs / 60_000)))
      : base.presenceCooldownMinutes,
    quietHoursEnabled: Boolean(rule.quietHours?.enabled),
    quietStart: rule.quietHours?.start ?? base.quietStart,
    quietEnd: rule.quietHours?.end ?? base.quietEnd,
    dailyBudgetEnabled: Boolean(rule.dailyBudget?.enabled),
    maxRunsPerDay: rule.dailyBudget?.maxRunsPerDay
      ? String(rule.dailyBudget.maxRunsPerDay)
      : base.maxRunsPerDay,
    cooldownMinutes: rule.cooldownMs ? String(Math.round(rule.cooldownMs / 60_000)) : '',
    policyMode: rule.policy?.mode ?? 'convenient',
  }
}

function parseLines(raw: string): string[] {
  return raw
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(Boolean)
}

function parsePositiveInt(raw: string, fallback: number): number {
  const num = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(num) && num > 0 ? num : fallback
}

function arraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const listA = a ?? []
  const listB = b ?? []
  if (listA.length !== listB.length) return false
  for (let i = 0; i < listA.length; i += 1) {
    if (listA[i] !== listB[i]) return false
  }
  return true
}

function buildRuleDraftFromForm(form: RuleFormState): ApsisTriggerRuleDraftInput {
  const channels: ApsisTriggerChannelId[] =
    form.channels.length > 0 ? form.channels : ['session']
  const cooldownMin = Number.parseInt(form.cooldownMinutes.trim(), 10)
  const draft: ApsisTriggerRuleDraftInput = {
    name: form.name.trim(),
    ...(form.description.trim() ? { description: form.description.trim() } : {}),
    enabled: true,
    kind: form.kind,
    agentId: form.agentId.trim() || 'default',
    mode: form.mode,
    memoryMode: form.memoryMode,
    ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}),
    contextMode: form.contextMode,
    prompt: form.prompt.trim(),
    channels,
    ...(form.kind === 'schedule'
      ? {
          schedule: form.cron.trim()
            ? { cron: form.cron.trim() }
            : { intervalMs: parsePositiveInt(form.intervalMinutes, 60) * 60_000 },
        }
      : {}),
    ...(form.kind === 'heartbeat'
      ? {
          heartbeat: {
            minIntervalMs: parsePositiveInt(form.heartbeatMinMinutes, 45) * 60_000,
            maxIntervalMs:
              Math.max(
                parsePositiveInt(form.heartbeatMinMinutes, 45),
                parsePositiveInt(form.heartbeatMaxMinutes, 120),
              ) * 60_000,
            avoidRecentChatMs:
              Math.max(0, Number.parseInt(form.avoidRecentChatMinutes, 10) || 0) * 60_000,
          },
        }
      : {}),
    ...(form.kind === 'script_probe'
      ? {
          scriptProbe: {
            runtime: form.scriptRuntime,
            scriptPath: form.scriptPath.trim() || 'probe.mjs',
            intervalMs: parsePositiveInt(form.scriptIntervalMinutes, 15) * 60_000,
            timeoutMs: parsePositiveInt(form.scriptTimeoutSec, 30) * 1000,
          },
        }
      : {}),
    ...(form.kind === 'file_watch'
      ? {
          fileWatch: {
            watchPaths: parseLines(form.watchPathsText),
            outputDirExclude: parseLines(form.outputDirExcludeText),
            debounceMs: parsePositiveInt(form.debounceMs, 1500),
          },
        }
      : {}),
    ...(form.kind === 'presence_return'
      ? {
          presenceReturn: {
            minAwayMs: parsePositiveInt(form.presenceMinAwayMinutes, 30) * 60_000,
            cooldownMs: parsePositiveInt(form.presenceCooldownMinutes, 120) * 60_000,
          },
        }
      : {}),
    ...(form.quietHoursEnabled
      ? {
          quietHours: {
            enabled: true,
            start: form.quietStart.trim() || '23:00',
            end: form.quietEnd.trim() || '08:00',
          },
        }
      : {}),
    ...(form.dailyBudgetEnabled
      ? {
          dailyBudget: {
            enabled: true,
            maxRunsPerDay: parsePositiveInt(form.maxRunsPerDay, 12),
          },
        }
      : {}),
    ...(Number.isFinite(cooldownMin) && cooldownMin > 0
      ? { cooldownMs: cooldownMin * 60_000 }
      : {}),
    policy: { mode: form.policyMode },
  }
  return draft
}

/**
 * Builds a minimal, lossless diff patch when editing an existing trigger rule:
 * - Preserves `original.enabled` (never flips a paused rule back to enabled).
 * - Preserves unedited sub-fields (e.g. `schedule.timezone`, `heartbeat.currentIntervalMs`,
 *   `fileWatch.ignorePatterns`, `policy.*` lists).
 * - Sends explicit `null` when optional fields (`description`, `cwd`, `cooldownMs`,
 *   `quietHours`, `dailyBudget`) are cleared by the user.
 */
export function buildRulePatchFromForm(
  original: ApsisTriggerRuleViewLike,
  form: RuleFormState,
): ApsisTriggerRulePatchInput {
  const patch: Record<string, unknown> = {}

  const nextName = form.name.trim()
  if (nextName !== original.name) {
    patch.name = nextName
  }

  const nextDescription = form.description.trim() || null
  const origDescription = original.description?.trim() || null
  if (nextDescription !== origDescription) {
    patch.description = nextDescription
  }

  const nextAgentId = form.agentId.trim() || 'default'
  if (nextAgentId !== original.agentId) {
    patch.agentId = nextAgentId
  }

  if (form.mode !== original.mode) {
    patch.mode = form.mode
    if (form.mode !== 'custom' && original.customPresetId) {
      patch.customPresetId = null
    }
  }

  if (form.memoryMode !== original.memoryMode) {
    patch.memoryMode = form.memoryMode
  }

  if (form.contextMode !== original.contextMode) {
    patch.contextMode = form.contextMode
  }

  const nextCwd = form.cwd.trim() || null
  const origCwd = original.cwd?.trim() || null
  if (nextCwd !== origCwd) {
    patch.cwd = nextCwd
  }

  const nextPrompt = form.prompt.trim()
  if (nextPrompt !== original.prompt) {
    patch.prompt = nextPrompt
  }

  const nextChannels: ApsisTriggerChannelId[] =
    form.channels.length > 0 ? form.channels : ['session']
  if (!arraysEqual(nextChannels, original.channels)) {
    patch.channels = nextChannels
  }

  if (original.kind === 'schedule') {
    const trimmedCron = form.cron.trim()
    const nextSchedule = trimmedCron
      ? {
          cron: trimmedCron,
          ...(original.schedule?.timezone ? { timezone: original.schedule.timezone } : {}),
        }
      : {
          intervalMs: parsePositiveInt(form.intervalMinutes, 60) * 60_000,
          ...(original.schedule?.timezone ? { timezone: original.schedule.timezone } : {}),
        }
    const origCron = original.schedule?.cron?.trim() || undefined
    const origInterval = original.schedule?.intervalMs
    if (
      ('cron' in nextSchedule ? nextSchedule.cron : undefined) !== origCron ||
      ('intervalMs' in nextSchedule ? nextSchedule.intervalMs : undefined) !== origInterval
    ) {
      patch.schedule = nextSchedule
    }
  } else if (original.kind === 'heartbeat') {
    const minIntervalMs = parsePositiveInt(form.heartbeatMinMinutes, 45) * 60_000
    const maxIntervalMs =
      Math.max(
        parsePositiveInt(form.heartbeatMinMinutes, 45),
        parsePositiveInt(form.heartbeatMaxMinutes, 120),
      ) * 60_000
    const avoidRecentChatMs =
      Math.max(0, Number.parseInt(form.avoidRecentChatMinutes, 10) || 0) * 60_000
    const origHb = original.heartbeat
    if (
      !origHb ||
      origHb.minIntervalMs !== minIntervalMs ||
      origHb.maxIntervalMs !== maxIntervalMs ||
      (origHb.avoidRecentChatMs ?? 0) !== avoidRecentChatMs
    ) {
      patch.heartbeat = {
        ...(origHb ? { currentIntervalMs: origHb.currentIntervalMs } : {}),
        minIntervalMs,
        maxIntervalMs,
        avoidRecentChatMs,
      }
    }
  } else if (original.kind === 'script_probe') {
    const runtime = form.scriptRuntime
    const scriptPath = form.scriptPath.trim() || 'probe.mjs'
    const intervalMs = parsePositiveInt(form.scriptIntervalMinutes, 15) * 60_000
    const timeoutMs = parsePositiveInt(form.scriptTimeoutSec, 30) * 1000
    const origProbe = original.scriptProbe
    if (
      !origProbe ||
      origProbe.runtime !== runtime ||
      origProbe.scriptPath !== scriptPath ||
      origProbe.intervalMs !== intervalMs ||
      origProbe.timeoutMs !== timeoutMs
    ) {
      patch.scriptProbe = { runtime, scriptPath, intervalMs, timeoutMs }
    }
  } else if (original.kind === 'file_watch') {
    const watchPaths = parseLines(form.watchPathsText)
    const outputDirExclude = parseLines(form.outputDirExcludeText)
    const debounceMs = parsePositiveInt(form.debounceMs, 1500)
    const origFw = original.fileWatch
    if (
      !origFw ||
      !arraysEqual(watchPaths, origFw.watchPaths) ||
      !arraysEqual(outputDirExclude, origFw.outputDirExclude) ||
      origFw.debounceMs !== debounceMs
    ) {
      patch.fileWatch = {
        ...(origFw?.ignorePatterns ? { ignorePatterns: [...origFw.ignorePatterns] } : {}),
        watchPaths,
        outputDirExclude,
        debounceMs,
      }
    }
  } else if (original.kind === 'presence_return') {
    const minAwayMs = parsePositiveInt(form.presenceMinAwayMinutes, 30) * 60_000
    const cooldownMs = parsePositiveInt(form.presenceCooldownMinutes, 120) * 60_000
    const origPr = original.presenceReturn
    if (!origPr || origPr.minAwayMs !== minAwayMs || origPr.cooldownMs !== cooldownMs) {
      patch.presenceReturn = { minAwayMs, cooldownMs }
    }
  }

  // Optional guardrails: explicit `null` when toggled off / cleared
  if (form.quietHoursEnabled) {
    const start = form.quietStart.trim() || '23:00'
    const end = form.quietEnd.trim() || '08:00'
    if (
      !original.quietHours?.enabled ||
      original.quietHours.start !== start ||
      original.quietHours.end !== end
    ) {
      patch.quietHours = { enabled: true, start, end }
    }
  } else if (original.quietHours !== undefined) {
    patch.quietHours = null
  }

  if (form.dailyBudgetEnabled) {
    const maxRunsPerDay = parsePositiveInt(form.maxRunsPerDay, 12)
    if (
      !original.dailyBudget?.enabled ||
      original.dailyBudget.maxRunsPerDay !== maxRunsPerDay
    ) {
      patch.dailyBudget = { enabled: true, maxRunsPerDay }
    }
  } else if (original.dailyBudget !== undefined) {
    patch.dailyBudget = null
  }

  const cooldownMin = Number.parseInt(form.cooldownMinutes.trim(), 10)
  const nextCooldownMs =
    Number.isFinite(cooldownMin) && cooldownMin > 0 ? cooldownMin * 60_000 : null
  const origCooldownMs =
    typeof original.cooldownMs === 'number' && original.cooldownMs > 0
      ? original.cooldownMs
      : null
  if (nextCooldownMs !== origCooldownMs) {
    patch.cooldownMs = nextCooldownMs
  }

  const origPolicyMode = original.policy?.mode ?? 'convenient'
  if (form.policyMode !== origPolicyMode) {
    patch.policy = {
      ...original.policy,
      mode: form.policyMode,
    }
  }

  return patch as ApsisTriggerRulePatchInput
}

function formatTriggerTimestamp(ts: number | undefined): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '—'
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const min = String(date.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${min}`
}

type TemplateId = 'heartbeat' | 'schedule' | 'probe' | 'fileWatch' | 'webhook'

function buildTemplateForm(
  templateId: TemplateId,
  agentId: string,
  t: ShellTranslate,
): RuleFormState {
  const base = createDefaultFormState(agentId)
  switch (templateId) {
    case 'heartbeat':
      return {
        ...base,
        name: t('triggers.template.heartbeat.title'),
        description: t('triggers.template.heartbeat.desc'),
        kind: 'heartbeat',
        mode: 'chat',
        contextMode: 'continuous',
        prompt: t('triggers.template.heartbeat.prompt'),
        channels: ['session', 'home-away'],
      }
    case 'schedule':
      return {
        ...base,
        name: t('triggers.template.schedule.title'),
        description: t('triggers.template.schedule.desc'),
        kind: 'schedule',
        mode: 'task',
        contextMode: 'stateless',
        prompt: t('triggers.template.schedule.prompt'),
        channels: ['session', 'home-away', 'desktop-os'],
      }
    case 'probe':
      return {
        ...base,
        name: t('triggers.template.probe.title'),
        description: t('triggers.template.probe.desc'),
        kind: 'script_probe',
        mode: 'task',
        contextMode: 'continuous',
        prompt: t('triggers.template.probe.prompt'),
        channels: ['session', 'desktop-os'],
      }
    case 'fileWatch':
      return {
        ...base,
        name: t('triggers.template.fileWatch.title'),
        description: t('triggers.template.fileWatch.desc'),
        kind: 'file_watch',
        mode: 'task',
        contextMode: 'continuous',
        prompt: t('triggers.template.fileWatch.prompt'),
        channels: ['session', 'home-away'],
      }
    case 'webhook':
      return {
        ...base,
        name: t('triggers.template.webhook.title'),
        description: t('triggers.template.webhook.desc'),
        kind: 'webhook',
        mode: 'task',
        contextMode: 'continuous',
        prompt: t('triggers.template.webhook.prompt'),
        channels: ['session', 'desktop-os'],
      }
  }
}

export function TriggersSection({
  adapter,
  t: explicitT,
  initialAgentFilter = null,
  onClearAgentFilter,
}: TriggersSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const state = useSettingsObservable(adapter.triggers.state)
  const concurrencyInputId = useId()

  const defaultAgentId =
    (state.defaultAgentId && state.agents.some(a => a.agentId === state.defaultAgentId)
      ? state.defaultAgentId
      : undefined) ??
    (state.agents.some(a => a.agentId === 'default') ? 'default' : undefined) ??
    state.agents[0]?.agentId ??
    'default'
  const [agentFilter, setAgentFilter] = useState<string | null>(initialAgentFilter)
  const [formOpen, setFormOpen] = useState(false)
  const [editingOriginalRule, setEditingOriginalRule] = useState<ApsisTriggerRuleViewLike | null>(
    null,
  )
  const [form, setForm] = useState<RuleFormState>(() =>
    createDefaultFormState(initialAgentFilter ?? defaultAgentId),
  )
  const [formError, setFormError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [savingForm, setSavingForm] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [runningRuleId, setRunningRuleId] = useState<string | null>(null)
  const [revealedTokens, setRevealedTokens] = useState<Readonly<Record<string, string>>>({})
  const [copiedRuleId, setCopiedRuleId] = useState<string | null>(null)

  useEffect(() => {
    setAgentFilter(initialAgentFilter ?? null)
  }, [initialAgentFilter])

  useEffect(() => {
    if (state.status === 'idle') {
      void adapter.triggers.refresh()
    }
  }, [adapter.triggers, state.status])

  const agentNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const agent of state.agents) {
      map.set(agent.agentId, agent.displayName || agent.agentId)
    }
    return map
  }, [state.agents])

  const snapshot = state.snapshot
  const allRules = snapshot?.rules ?? []
  const visibleRules = useMemo(
    () => (agentFilter ? allRules.filter(rule => rule.agentId === agentFilter) : allRules),
    [allRules, agentFilter],
  )
  const recentRuns = snapshot?.recentRuns ?? []
  const nativeSchedules = snapshot?.nativeSchedules ?? []

  const openTemplate = useCallback(
    (templateId: TemplateId) => {
      setEditingOriginalRule(null)
      setForm(buildTemplateForm(templateId, agentFilter ?? defaultAgentId, t))
      setFormError(null)
      setFormOpen(true)
    },
    [agentFilter, defaultAgentId, t],
  )

  const openCreateBlank = useCallback(() => {
    setEditingOriginalRule(null)
    setForm(createDefaultFormState(agentFilter ?? defaultAgentId))
    setFormError(null)
    setFormOpen(true)
  }, [agentFilter, defaultAgentId])

  const openEditRule = useCallback((rule: ApsisTriggerRuleViewLike) => {
    setEditingOriginalRule(rule)
    setForm(formStateFromRule(rule))
    setFormError(null)
    setFormOpen(true)
  }, [])

  const toggleFormChannel = useCallback((channelId: ApsisTriggerChannelId) => {
    setForm(prev => {
      const exists = prev.channels.includes(channelId)
      const next = exists
        ? prev.channels.filter(c => c !== channelId)
        : [...prev.channels, channelId]
      return { ...prev, channels: next.length > 0 ? next : ['session'] }
    })
  }, [])

  const handleSaveForm = useCallback(async () => {
    if (!form.name.trim() || !form.prompt.trim()) {
      setFormError(t('triggers.form.validationRequired'))
      return
    }
    setSavingForm(true)
    setFormError(null)
    setActionError(null)
    try {
      if (form.editingRuleId) {
        const baseline =
          allRules.find(rule => rule.id === form.editingRuleId) ?? editingOriginalRule
        if (baseline) {
          const patch = buildRulePatchFromForm(baseline, form)
          if (Object.keys(patch).length > 0) {
            await adapter.triggers.updateRule(form.editingRuleId, patch)
          }
        } else {
          const { enabled: _ignoredEnabled, kind: _ignoredKind, ...fallbackPatch } =
            buildRuleDraftFromForm(form)
          await adapter.triggers.updateRule(form.editingRuleId, fallbackPatch)
        }
      } else {
        const draft = buildRuleDraftFromForm(form)
        await adapter.triggers.createRule(draft)
      }
      setEditingOriginalRule(null)
      setFormOpen(false)
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingForm(false)
    }
  }, [adapter.triggers, allRules, editingOriginalRule, form, t])

  const handleToggleGlobalPaused = useCallback(
    async (paused: boolean) => {
      setActionError(null)
      try {
        await adapter.triggers.setGlobalPaused(paused)
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
      }
    },
    [adapter.triggers],
  )

  const handleMaxConcurrencyChange = useCallback(
    async (raw: string) => {
      const parsed = Number.parseInt(raw, 10)
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 16) return
      setActionError(null)
      try {
        await adapter.triggers.setMaxConcurrency(parsed)
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
      }
    },
    [adapter.triggers],
  )

  const handleToggleRule = useCallback(
    async (ruleId: string, enabled: boolean) => {
      setActionError(null)
      try {
        await adapter.triggers.toggleRule(ruleId, enabled)
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
      }
    },
    [adapter.triggers],
  )

  const handleRunNow = useCallback(
    async (ruleId: string) => {
      setRunningRuleId(ruleId)
      setActionError(null)
      try {
        await adapter.triggers.runNow(ruleId)
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
      } finally {
        setRunningRuleId(null)
      }
    },
    [adapter.triggers],
  )

  const handleDeleteRule = useCallback(
    async (ruleId: string) => {
      setActionError(null)
      try {
        await adapter.triggers.deleteRule(ruleId)
        setConfirmDeleteId(null)
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
      }
    },
    [adapter.triggers],
  )

  const handleRevealWebhook = useCallback(
    async (ruleId: string) => {
      setActionError(null)
      try {
        const token = await adapter.triggers.revealWebhookToken(ruleId)
        setRevealedTokens(prev => ({ ...prev, [ruleId]: token }))
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
      }
    },
    [adapter.triggers],
  )

  const handleRotateWebhook = useCallback(
    async (ruleId: string) => {
      setActionError(null)
      try {
        const token = await adapter.triggers.rotateWebhookToken(ruleId)
        setRevealedTokens(prev => ({ ...prev, [ruleId]: token }))
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
      }
    },
    [adapter.triggers],
  )

  const handleCopyWebhook = useCallback(
    async (rule: ApsisTriggerRuleViewLike) => {
      if (!rule.webhook) return
      setActionError(null)
      try {
        let token = revealedTokens[rule.id]
        if (!token) {
          token = await adapter.triggers.revealWebhookToken(rule.id)
          setRevealedTokens(prev => ({ ...prev, [rule.id]: token! }))
        }
        const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1'
        const snippet = `curl -X POST "${origin}${rule.webhook.endpointPath}" -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" -d "{}"`
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(snippet)
        }
        setCopiedRuleId(rule.id)
        setTimeout(() => {
          setCopiedRuleId(cur => (cur === rule.id ? null : cur))
        }, 2000)
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
      }
    },
    [adapter.triggers, revealedTokens],
  )

  const templates: readonly {
    readonly id: TemplateId
    readonly titleKey: ApsisShellLocaleKey
    readonly descKey: ApsisShellLocaleKey
  }[] = [
    {
      id: 'heartbeat',
      titleKey: 'triggers.template.heartbeat.title',
      descKey: 'triggers.template.heartbeat.desc',
    },
    {
      id: 'schedule',
      titleKey: 'triggers.template.schedule.title',
      descKey: 'triggers.template.schedule.desc',
    },
    {
      id: 'probe',
      titleKey: 'triggers.template.probe.title',
      descKey: 'triggers.template.probe.desc',
    },
    {
      id: 'fileWatch',
      titleKey: 'triggers.template.fileWatch.title',
      descKey: 'triggers.template.fileWatch.desc',
    },
    {
      id: 'webhook',
      titleKey: 'triggers.template.webhook.title',
      descKey: 'triggers.template.webhook.desc',
    },
  ]

  return (
    <div
      className={settingsControlsCss.sectionStack}
      data-apsis-settings-section="triggers"
      data-testid="settings-section-triggers"
    >
      <SettingsSectionHeader
        title={t('triggers.title')}
        subtitle={t('triggers.subtitle')}
        actions={
          state.available && (
            <SettingsButton
              variant="primary"
              size="sm"
              data-testid="triggers-new-rule-btn"
              onClick={openCreateBlank}
            >
              {t('triggers.rules.createBtn')}
            </SettingsButton>
          )
        }
      />

      {(state.error || actionError) && (
        <SettingsBanner tone="danger">{actionError ?? state.error}</SettingsBanner>
      )}

      {!state.available ? (
        <SettingsCard title={t('triggers.unavailable.title')}>
          <SettingsEmptyState message={t('triggers.unavailable.desc')} />
        </SettingsCard>
      ) : (
        <>
          {agentFilter && (
            <div className={css.filterBanner} data-testid="triggers-agent-filter-banner">
              <span>
                {t('triggers.master.filterActive', {
                  name: agentNameById.get(agentFilter) ?? agentFilter,
                })}
              </span>
              <SettingsButton
                size="sm"
                data-testid="triggers-clear-filter-btn"
                onClick={() => {
                  setAgentFilter(null)
                  onClearAgentFilter?.()
                }}
              >
                {t('triggers.master.clearFilter')}
              </SettingsButton>
            </div>
          )}

          {/* 1. Master Execution Controls */}
          <SettingsCard
            title={t('triggers.master.title')}
            description={t('triggers.master.desc')}
            actions={
              <div className={css.ruleActions}>
                <SettingsBadge tone={snapshot?.globalPaused ? 'warn' : 'success'}>
                  {snapshot?.globalPaused
                    ? t('triggers.master.pausedBadge')
                    : t('triggers.master.activeBadge')}
                </SettingsBadge>
                {(snapshot?.runningCount ?? 0) > 0 && (
                  <SettingsBadge tone="warm" dot>
                    {t('triggers.master.runningBadge', { count: snapshot?.runningCount ?? 0 })}
                  </SettingsBadge>
                )}
              </div>
            }
          >
            <SettingsRow
              label={t('triggers.master.globalPaused')}
              description={t('triggers.master.globalPausedDesc')}
              control={
                <SettingsToggle
                  checked={Boolean(snapshot?.globalPaused)}
                  disabled={state.busy}
                  ariaLabel={t('triggers.master.globalPaused')}
                  data-testid="triggers-global-pause-toggle"
                  onChange={next => void handleToggleGlobalPaused(next)}
                />
              }
            />
            <SettingsRow
              label={t('triggers.master.maxConcurrency')}
              description={t('triggers.master.maxConcurrencyDesc')}
              htmlFor={concurrencyInputId}
              control={
                <SettingsInput
                  id={concurrencyInputId}
                  type="number"
                  min={1}
                  max={16}
                  value={String(snapshot?.maxConcurrency ?? 3)}
                  disabled={state.busy}
                  data-testid="triggers-max-concurrency-input"
                  onChange={event => void handleMaxConcurrencyChange(event.target.value)}
                />
              }
            />
          </SettingsCard>

          {/* 2. Create / Edit Rule Form */}
          {formOpen && (
            <SettingsCard
              title={
                form.editingRuleId ? t('triggers.form.editTitle') : t('triggers.form.createTitle')
              }
              data-testid="triggers-rule-form-card"
            >
              {formError && <SettingsBanner tone="danger">{formError}</SettingsBanner>}

              <div className={css.formGrid}>
                <div className={css.formField}>
                  <label className={css.fieldLabel}>{t('triggers.form.name')}</label>
                  <SettingsInput
                    value={form.name}
                    placeholder={t('triggers.form.namePlaceholder')}
                    data-testid="triggers-form-name"
                    onChange={event => setForm(prev => ({ ...prev, name: event.target.value }))}
                  />
                </div>

                <div className={css.formField}>
                  <label className={css.fieldLabel}>{t('triggers.form.kind')}</label>
                  <SettingsSelect
                    value={form.kind}
                    data-testid="triggers-form-kind"
                    onChange={event =>
                      setForm(prev => ({
                        ...prev,
                        kind: event.target.value as ApsisTriggerKind,
                      }))
                    }
                  >
                    {(Object.keys(KIND_LOCALE_KEYS) as ApsisTriggerKind[]).map(kind => (
                      <option key={kind} value={kind}>
                        {t(KIND_LOCALE_KEYS[kind])}
                      </option>
                    ))}
                  </SettingsSelect>
                </div>

                <div className={css.formField}>
                  <label className={css.fieldLabel}>{t('triggers.form.agent')}</label>
                  <SettingsSelect
                    value={form.agentId}
                    data-testid="triggers-form-agent"
                    onChange={event => setForm(prev => ({ ...prev, agentId: event.target.value }))}
                  >
                    {(state.agents.length > 0
                      ? state.agents
                      : [{ agentId: 'default', displayName: t('chat.agent.fallbackName') }]
                    ).map(agent => (
                      <option key={agent.agentId} value={agent.agentId}>
                        {agent.displayName || agent.agentId}
                      </option>
                    ))}
                  </SettingsSelect>
                </div>

                <div className={css.formField}>
                  <label className={css.fieldLabel}>{t('triggers.form.mode')}</label>
                  <SettingsSelect
                    value={form.mode}
                    onChange={event =>
                      setForm(prev => ({
                        ...prev,
                        mode: event.target.value as RuleFormState['mode'],
                      }))
                    }
                  >
                    <option value="chat">{t('chat.mode.chat')}</option>
                    <option value="task">{t('chat.mode.task')}</option>
                    <option value="creator">{t('chat.mode.creator')}</option>
                    <option value="custom">{t('chat.mode.custom')}</option>
                  </SettingsSelect>
                </div>

                <div className={css.formField}>
                  <label className={css.fieldLabel}>{t('triggers.form.memoryMode')}</label>
                  <SettingsSelect
                    value={form.memoryMode}
                    onChange={event =>
                      setForm(prev => ({
                        ...prev,
                        memoryMode: event.target.value as ApsisSessionMemoryMode,
                      }))
                    }
                  >
                    <option value="write">{t('chat.memory.mode.write')}</option>
                    <option value="readonly">{t('chat.memory.mode.readonly')}</option>
                    <option value="incognito">{t('chat.memory.mode.incognito')}</option>
                  </SettingsSelect>
                </div>

                <div className={css.formField}>
                  <label className={css.fieldLabel}>{t('triggers.form.contextMode')}</label>
                  <SettingsSelect
                    value={form.contextMode}
                    onChange={event =>
                      setForm(prev => ({
                        ...prev,
                        contextMode: event.target.value as ApsisTriggerContextMode,
                      }))
                    }
                  >
                    <option value="continuous">{t('triggers.contextMode.continuous')}</option>
                    <option value="stateless">{t('triggers.contextMode.stateless')}</option>
                  </SettingsSelect>
                </div>
              </div>

              {/* Kind-specific parameters */}
              {form.kind === 'schedule' && (
                <div className={css.formGrid}>
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.cron')}</label>
                    <SettingsInput
                      value={form.cron}
                      placeholder={t('triggers.form.cronPlaceholder')}
                      onChange={event => setForm(prev => ({ ...prev, cron: event.target.value }))}
                    />
                  </div>
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.intervalMinutes')}</label>
                    <SettingsInput
                      type="number"
                      min={1}
                      value={form.intervalMinutes}
                      onChange={event =>
                        setForm(prev => ({ ...prev, intervalMinutes: event.target.value }))
                      }
                    />
                  </div>
                </div>
              )}

              {form.kind === 'heartbeat' && (
                <div className={css.formGrid}>
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.heartbeatMin')}</label>
                    <SettingsInput
                      type="number"
                      min={1}
                      value={form.heartbeatMinMinutes}
                      onChange={event =>
                        setForm(prev => ({ ...prev, heartbeatMinMinutes: event.target.value }))
                      }
                    />
                  </div>
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.heartbeatMax')}</label>
                    <SettingsInput
                      type="number"
                      min={1}
                      value={form.heartbeatMaxMinutes}
                      onChange={event =>
                        setForm(prev => ({ ...prev, heartbeatMaxMinutes: event.target.value }))
                      }
                    />
                  </div>
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.avoidRecentChat')}</label>
                    <SettingsInput
                      type="number"
                      min={0}
                      value={form.avoidRecentChatMinutes}
                      onChange={event =>
                        setForm(prev => ({ ...prev, avoidRecentChatMinutes: event.target.value }))
                      }
                    />
                  </div>
                </div>
              )}

              {form.kind === 'script_probe' && (
                <div className={css.formGrid}>
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.scriptRuntime')}</label>
                    <SettingsSelect
                      value={form.scriptRuntime}
                      onChange={event =>
                        setForm(prev => ({
                          ...prev,
                          scriptRuntime: event.target.value as 'node' | 'python',
                        }))
                      }
                    >
                      <option value="node">Node.js</option>
                      <option value="python">Python</option>
                    </SettingsSelect>
                  </div>
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.scriptPath')}</label>
                    <SettingsInput
                      value={form.scriptPath}
                      placeholder={t('triggers.form.scriptPathPlaceholder')}
                      onChange={event =>
                        setForm(prev => ({ ...prev, scriptPath: event.target.value }))
                      }
                    />
                  </div>
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.intervalMinutes')}</label>
                    <SettingsInput
                      type="number"
                      min={1}
                      value={form.scriptIntervalMinutes}
                      onChange={event =>
                        setForm(prev => ({ ...prev, scriptIntervalMinutes: event.target.value }))
                      }
                    />
                  </div>
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.scriptTimeoutSec')}</label>
                    <SettingsInput
                      type="number"
                      min={1}
                      value={form.scriptTimeoutSec}
                      onChange={event =>
                        setForm(prev => ({ ...prev, scriptTimeoutSec: event.target.value }))
                      }
                    />
                  </div>
                </div>
              )}

              {form.kind === 'file_watch' && (
                <div className={css.formGrid}>
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.watchPaths')}</label>
                    <textarea
                      className={css.textarea}
                      value={form.watchPathsText}
                      placeholder={t('triggers.form.watchPathsPlaceholder')}
                      onChange={event =>
                        setForm(prev => ({ ...prev, watchPathsText: event.target.value }))
                      }
                    />
                  </div>
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.outputDirExclude')}</label>
                    <textarea
                      className={css.textarea}
                      value={form.outputDirExcludeText}
                      onChange={event =>
                        setForm(prev => ({ ...prev, outputDirExcludeText: event.target.value }))
                      }
                    />
                  </div>
                </div>
              )}

              {form.kind === 'presence_return' && (
                <div className={css.formGrid}>
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.presenceMinAway')}</label>
                    <SettingsInput
                      type="number"
                      min={1}
                      value={form.presenceMinAwayMinutes}
                      onChange={event =>
                        setForm(prev => ({ ...prev, presenceMinAwayMinutes: event.target.value }))
                      }
                    />
                  </div>
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.presenceCooldown')}</label>
                    <SettingsInput
                      type="number"
                      min={1}
                      value={form.presenceCooldownMinutes}
                      onChange={event =>
                        setForm(prev => ({ ...prev, presenceCooldownMinutes: event.target.value }))
                      }
                    />
                  </div>
                </div>
              )}

              <div className={css.formField}>
                <label className={css.fieldLabel}>{t('triggers.form.prompt')}</label>
                <textarea
                  className={css.textarea}
                  value={form.prompt}
                  placeholder={t('triggers.form.promptPlaceholder')}
                  data-testid="triggers-form-prompt"
                  onChange={event => setForm(prev => ({ ...prev, prompt: event.target.value }))}
                />
              </div>

              <div className={css.formField}>
                <span className={css.fieldLabel}>{t('triggers.form.channels')}</span>
                <div className={css.channelRow}>
                  {BUILTIN_CHANNELS.map(ch => (
                    <label key={ch.id} className={css.channelCheck}>
                      <input
                        type="checkbox"
                        checked={form.channels.includes(ch.id)}
                        onChange={() => toggleFormChannel(ch.id)}
                      />
                      <span>{t(ch.labelKey)}</span>
                    </label>
                  ))}
                </div>
              </div>

              <SettingsDisclosure label={t('triggers.form.advancedGuardrails')}>
                <div className={css.formGrid}>
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.cwd')}</label>
                    <SettingsInput
                      value={form.cwd}
                      placeholder={t('triggers.form.cwdPlaceholder')}
                      onChange={event => setForm(prev => ({ ...prev, cwd: event.target.value }))}
                    />
                  </div>
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.policyMode')}</label>
                    <SettingsSelect
                      value={form.policyMode}
                      onChange={event =>
                        setForm(prev => ({
                          ...prev,
                          policyMode: event.target.value as ApsisTriggerPolicyLike['mode'],
                        }))
                      }
                    >
                      <option value="convenient">{t('triggers.policyMode.convenient')}</option>
                      <option value="strict">{t('triggers.policyMode.strict')}</option>
                      <option value="custom">{t('triggers.policyMode.custom')}</option>
                    </SettingsSelect>
                  </div>
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.cooldownMinutes')}</label>
                    <SettingsInput
                      type="number"
                      min={0}
                      value={form.cooldownMinutes}
                      onChange={event =>
                        setForm(prev => ({ ...prev, cooldownMinutes: event.target.value }))
                      }
                    />
                  </div>
                </div>

                <SettingsRow
                  label={t('triggers.form.quietHours')}
                  control={
                    <SettingsToggle
                      checked={form.quietHoursEnabled}
                      ariaLabel={t('triggers.form.quietHours')}
                      onChange={next => setForm(prev => ({ ...prev, quietHoursEnabled: next }))}
                    />
                  }
                />
                {form.quietHoursEnabled && (
                  <div className={css.formGrid}>
                    <div className={css.formField}>
                      <label className={css.fieldLabel}>{t('triggers.form.quietStart')}</label>
                      <SettingsInput
                        value={form.quietStart}
                        onChange={event =>
                          setForm(prev => ({ ...prev, quietStart: event.target.value }))
                        }
                      />
                    </div>
                    <div className={css.formField}>
                      <label className={css.fieldLabel}>{t('triggers.form.quietEnd')}</label>
                      <SettingsInput
                        value={form.quietEnd}
                        onChange={event =>
                          setForm(prev => ({ ...prev, quietEnd: event.target.value }))
                        }
                      />
                    </div>
                  </div>
                )}

                <SettingsRow
                  label={t('triggers.form.dailyBudget')}
                  control={
                    <SettingsToggle
                      checked={form.dailyBudgetEnabled}
                      ariaLabel={t('triggers.form.dailyBudget')}
                      onChange={next => setForm(prev => ({ ...prev, dailyBudgetEnabled: next }))}
                    />
                  }
                />
                {form.dailyBudgetEnabled && (
                  <div className={css.formField}>
                    <label className={css.fieldLabel}>{t('triggers.form.maxRunsPerDay')}</label>
                    <SettingsInput
                      type="number"
                      min={1}
                      value={form.maxRunsPerDay}
                      onChange={event =>
                        setForm(prev => ({ ...prev, maxRunsPerDay: event.target.value }))
                      }
                    />
                  </div>
                )}
              </SettingsDisclosure>

              <div className={css.formFooter}>
                <SettingsButton
                  size="sm"
                  disabled={savingForm}
                  onClick={() => setFormOpen(false)}
                >
                  {t('triggers.rules.cancel')}
                </SettingsButton>
                <SettingsButton
                  variant="primary"
                  size="sm"
                  disabled={savingForm}
                  data-testid="triggers-form-submit"
                  onClick={() => void handleSaveForm()}
                >
                  {savingForm
                    ? t('triggers.form.saving')
                    : form.editingRuleId
                      ? t('triggers.form.saveUpdate')
                      : t('triggers.form.saveCreate')}
                </SettingsButton>
              </div>
            </SettingsCard>
          )}

          {/* 4. Rules List */}
          <SettingsCard
            title={t('triggers.rules.title')}
            actions={
              <SettingsBadge>
                {t('triggers.rules.count', { count: visibleRules.length })}
              </SettingsBadge>
            }
          >
            {visibleRules.length === 0 ? (
              <SettingsEmptyState
                message={
                  agentFilter ? t('triggers.rules.emptyFiltered') : t('triggers.rules.empty')
                }
              />
            ) : (
              <div className={css.ruleList} data-testid="triggers-rules-list">
                {visibleRules.map(rule => {
                  const outcomeMeta = rule.lastOutcome ? OUTCOME_META[rule.lastOutcome] : null
                  const partnerLabel = agentNameById.get(rule.agentId) ?? rule.agentId
                  const isRunning = rule.running || runningRuleId === rule.id
                  const revealedToken = revealedTokens[rule.id]

                  return (
                    <div
                      key={rule.id}
                      className={css.ruleItem}
                      data-testid={`trigger-rule-${rule.id}`}
                    >
                      <div className={css.ruleHeader}>
                        <div className={css.ruleMeta}>
                          <div className={css.ruleTitleRow}>
                            <span className={css.ruleName}>{rule.name}</span>
                            <SettingsBadge>{t(KIND_LOCALE_KEYS[rule.kind])}</SettingsBadge>
                            <SettingsBadge>{partnerLabel}</SettingsBadge>
                            {isRunning ? (
                              <SettingsBadge tone="warm" dot>
                                {t('triggers.outcome.running')}
                              </SettingsBadge>
                            ) : outcomeMeta ? (
                              <SettingsBadge tone={outcomeMeta.tone}>
                                {t(outcomeMeta.key)}
                              </SettingsBadge>
                            ) : null}
                            {rule.hasUnread && (
                              <SettingsBadge tone="warm">
                                {t('triggers.rules.unreadBadge', {
                                  count: Math.max(1, rule.unreadCount),
                                })}
                              </SettingsBadge>
                            )}
                          </div>
                          {rule.description && (
                            <span className={css.ruleDesc}>{rule.description}</span>
                          )}
                          <div className={css.ruleSubMeta}>
                            <span>
                              {t('triggers.rules.nextRun', {
                                time: formatTriggerTimestamp(rule.nextRunAt),
                              })}
                            </span>
                            <span>
                              {t('triggers.rules.lastRun', {
                                time: formatTriggerTimestamp(rule.lastRunAt),
                              })}
                            </span>
                            <span>{t('triggers.rules.runsToday', { count: rule.runsToday })}</span>
                          </div>
                          {rule.lastSummary && (
                            <p className={css.ruleSummary}>{rule.lastSummary}</p>
                          )}
                          {rule.lastError && <p className={css.ruleError}>{rule.lastError}</p>}
                        </div>

                        <div className={css.ruleActions}>
                          <SettingsToggle
                            checked={rule.enabled}
                            disabled={state.busy}
                            ariaLabel={rule.name}
                            data-testid={`trigger-toggle-${rule.id}`}
                            onChange={next => void handleToggleRule(rule.id, next)}
                          />
                          <SettingsButton
                            size="sm"
                            disabled={isRunning}
                            data-testid={`trigger-run-${rule.id}`}
                            onClick={() => void handleRunNow(rule.id)}
                          >
                            {isRunning ? t('triggers.rules.runningNow') : t('triggers.rules.runNow')}
                          </SettingsButton>
                          {rule.sessionId && adapter.openSession && (
                            <SettingsButton
                              size="sm"
                              data-testid={`trigger-open-session-${rule.id}`}
                              onClick={() => adapter.openSession?.(rule.sessionId!)}
                            >
                              {t('triggers.rules.openSession')}
                            </SettingsButton>
                          )}
                          <SettingsButton
                            size="sm"
                            data-testid={`trigger-edit-${rule.id}`}
                            onClick={() => openEditRule(rule)}
                          >
                            {t('triggers.rules.edit')}
                          </SettingsButton>
                          {confirmDeleteId === rule.id ? (
                            <>
                              <SettingsButton
                                size="sm"
                                variant="danger"
                                data-testid={`trigger-confirm-delete-${rule.id}`}
                                onClick={() => void handleDeleteRule(rule.id)}
                              >
                                {t('triggers.rules.deleteConfirm')}
                              </SettingsButton>
                              <SettingsButton
                                size="sm"
                                onClick={() => setConfirmDeleteId(null)}
                              >
                                {t('triggers.rules.cancel')}
                              </SettingsButton>
                            </>
                          ) : (
                            <SettingsButton
                              size="sm"
                              variant="danger"
                              data-testid={`trigger-delete-${rule.id}`}
                              onClick={() => setConfirmDeleteId(rule.id)}
                            >
                              {t('triggers.rules.delete')}
                            </SettingsButton>
                          )}
                        </div>
                      </div>

                      {rule.webhook && (
                        <div className={css.webhookBox} data-testid={`trigger-webhook-${rule.id}`}>
                          <span className={css.webhookCode}>
                            {t('triggers.rules.webhookEndpoint')}: {rule.webhook.endpointPath}
                          </span>
                          <span className={css.webhookCode}>
                            {revealedToken
                              ? t('triggers.rules.tokenRevealed', { token: revealedToken })
                              : t('triggers.rules.webhookToken', {
                                  preview: rule.webhook.tokenPreview,
                                })}
                          </span>
                          <div className={css.ruleActions}>
                            <SettingsButton
                              size="sm"
                              data-testid={`trigger-copy-webhook-${rule.id}`}
                              onClick={() => void handleCopyWebhook(rule)}
                            >
                              {copiedRuleId === rule.id
                                ? t('triggers.rules.tokenCopied')
                                : t('triggers.rules.copyWebhook')}
                            </SettingsButton>
                            <SettingsButton
                              size="sm"
                              data-testid={`trigger-reveal-token-${rule.id}`}
                              onClick={() => void handleRevealWebhook(rule.id)}
                            >
                              {t('triggers.rules.revealToken')}
                            </SettingsButton>
                            <SettingsButton
                              size="sm"
                              data-testid={`trigger-rotate-token-${rule.id}`}
                              onClick={() => void handleRotateWebhook(rule.id)}
                            >
                              {t('triggers.rules.rotateToken')}
                            </SettingsButton>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </SettingsCard>

          {/* 4. Quick-Start Rule Templates (expanded when 0 rules; collapsed once rules exist) */}
          {allRules.length === 0 ? (
            <SettingsCard
              title={t('triggers.templates.title')}
              description={t('triggers.templates.desc')}
            >
              <div className={css.templateGrid} data-testid="triggers-templates-grid">
                {templates.map(tpl => (
                  <button
                    key={tpl.id}
                    type="button"
                    className={css.templateCard}
                    data-testid={`triggers-template-${tpl.id}`}
                    onClick={() => openTemplate(tpl.id)}
                  >
                    <span className={css.templateTitle}>{t(tpl.titleKey)}</span>
                    <span className={css.templateDesc}>{t(tpl.descKey)}</span>
                  </button>
                ))}
              </div>
            </SettingsCard>
          ) : (
            <SettingsCard>
              <SettingsDisclosure
                label={t('triggers.templates.disclosure')}
                data-testid="triggers-templates-disclosure"
              >
                <div className={css.templateGrid} data-testid="triggers-templates-grid">
                  {templates.map(tpl => (
                    <button
                      key={tpl.id}
                      type="button"
                      className={css.templateCard}
                      data-testid={`triggers-template-${tpl.id}`}
                      onClick={() => openTemplate(tpl.id)}
                    >
                      <span className={css.templateTitle}>{t(tpl.titleKey)}</span>
                      <span className={css.templateDesc}>{t(tpl.descKey)}</span>
                    </button>
                  ))}
                </div>
              </SettingsDisclosure>
            </SettingsCard>
          )}

          {/* 5. Collapsible Recent Run Logs */}
          <SettingsCard>
            <SettingsDisclosure
              label={`${t('triggers.logs.title')} (${recentRuns.length})`}
              data-testid="triggers-logs-disclosure"
            >
              {recentRuns.length === 0 ? (
                <SettingsEmptyState message={t('triggers.logs.empty')} />
              ) : (
                <div className={css.logList}>
                  {recentRuns.slice(0, 20).map(entry => {
                    const meta = OUTCOME_META[entry.outcome] ?? OUTCOME_META.completed
                    return (
                      <div key={entry.runId} className={css.logRow}>
                        <div className={css.logLead}>
                          <SettingsBadge tone={meta.tone}>{t(meta.key)}</SettingsBadge>
                          <span>{entry.ruleName}</span>
                          {entry.summary && (
                            <span className={css.ruleDesc}>{entry.summary}</span>
                          )}
                          {entry.error && <span className={css.ruleError}>{entry.error}</span>}
                        </div>
                        <span className={css.logTime}>
                          {formatTriggerTimestamp(entry.startedAt)}
                        </span>
                      </div>
                    )
                  })}
                </div>
              )}
            </SettingsDisclosure>
          </SettingsCard>

          {/* 6. Read-Only Native DSH Schedules (hidden when empty to reduce visual clutter) */}
          {nativeSchedules.length > 0 && (
            <SettingsCard
              title={t('triggers.native.title')}
              description={t('triggers.native.desc')}
              data-testid="triggers-native-schedules-card"
            >
              <div className={css.logList}>
                {nativeSchedules.map(item => (
                  <div key={item.id} className={css.logRow}>
                    <div className={css.logLead}>
                      <SettingsBadge tone={item.enabled ? 'success' : 'neutral'}>
                        {item.enabled ? t('triggers.native.enabled') : t('triggers.native.disabled')}
                      </SettingsBadge>
                      <span>{item.label || item.id}</span>
                      {item.cron && <code className={css.webhookCode}>{item.cron}</code>}
                    </div>
                    <div className={css.ruleActions}>
                      <span className={css.logTime}>
                        {formatTriggerTimestamp(item.nextRunAt)}
                      </span>
                      {item.sessionId && adapter.openSession && (
                        <SettingsButton
                          size="sm"
                          onClick={() => adapter.openSession?.(item.sessionId!)}
                        >
                          {t('triggers.rules.openSession')}
                        </SettingsButton>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </SettingsCard>
          )}
        </>
      )}
    </div>
  )
}
