import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { APSIS_SHELL_EN, APSIS_SHELL_ZH, createShellTranslator } from '../src/client/i18n.js'
import { createMockSettingsAdapter } from '../src/client/settings/settings-adapters.js'
import {
  buildRulePatchFromForm, changeScheduleFrequency, formStateFromRule, parseSchedulePreset, scheduleIssue,
  serializeSchedulePreset, summarizeSchedule, type Schedule,
} from '../src/client/automation/index.js'
import { validateRuleForm } from '../src/client/automation/rule-form.js'
import { formatAutomationTime } from '../src/client/automation/time.js'

const t = createShellTranslator('zh')

describe('Workshop schedule presets', () => {
  it.each([
    ['5 0 * * *', 'daily', '每天 00:05'],
    ['30 22 * * 1-5', 'weekdays', '工作日 22:30'],
    ['0 9 * * 1,3,5', 'weekly', '每周一、三、五 09:00'],
    ['0 9 * * 0', 'weekly', '每周日 09:00'],
  ] as const)('round trips %s', (cron, frequency, summary) => {
    const preset = parseSchedulePreset({ cron })
    expect(preset.frequency).toBe(frequency)
    expect(serializeSchedulePreset(preset)).toEqual({ cron })
    expect(summarizeSchedule({ cron }, t)).toBe(summary)
  })

  it('normalizes both spellings of Sunday, deduplicates days, and requires a selection', () => {
    const preset = parseSchedulePreset({ cron: '00 09 * * 7,2,0,3,2' })
    expect(preset.weekdays).toEqual([2, 3, 7])
    expect(serializeSchedulePreset(preset)).toEqual({ cron: '0 9 * * 2,3,0' })
    expect(scheduleIssue({ ...preset, weekdays: [] }, t)).toBe('请至少选择一个星期')
    expect(parseSchedulePreset({ cron: '0 9 * * 7' }).weekdays).toEqual([7])
  })

  it.each([
    ['0 9 * * *', '5 14 * * *'],
    ['0 9 * * 1-5', '5 14 * * 1-5'],
    ['0 9 * * 7,1', '5 14 * * 1,0'],
  ])('carries edited time from %s into Custom', (cron, expected) => {
    const edited = { ...parseSchedulePreset({ cron }), time: '14:05' }
    expect(changeScheduleFrequency(edited, 'custom')).toMatchObject({ frequency: 'custom', cron: expected })
    expect(changeScheduleFrequency({ ...edited, time: '' }, 'custom').cron).toBe('')
  })

  it('retains custom text across an interval detour', () => {
    const cron = '  */5  * * * *  '
    const interval = changeScheduleFrequency(parseSchedulePreset({ cron }), 'interval')
    expect(changeScheduleFrequency(interval, 'custom').cron).toBe(cron)
  })

  it.each([
    [60_000, 'minutes', '1'], [1_800_000, 'minutes', '30'],
    [90_000, 'minutes', '1.5'], [7_200_000, 'hours', '2'], [61_001, 'minutes', String(61_001 / 60_000)],
  ] as const)('preserves millisecond resolution for %i', (intervalMs, unit, interval) => {
    const preset = parseSchedulePreset({ intervalMs })
    expect(preset).toMatchObject({ frequency: 'interval', interval, unit })
    expect(serializeSchedulePreset(preset)).toEqual({ intervalMs })
  })

  it.each([
    '*/15 * * * *', '0 9 1 * *', '  5   9 * * mon-fri  ', '0 9 * 1,6 *', '0 9 * * 1-4',
    '60 9 * * *', '5 24 * * *', '15 4 * * 8', '0 0 9 * * *',
  ])('keeps custom expressions verbatim, including spacing: %s', cron => {
    const preset = parseSchedulePreset({ cron })
    expect(preset.frequency).toBe('custom')
    expect(serializeSchedulePreset(preset)).toEqual({ cron })
  })

  it('does not normalize the stored schedule when only a non-timing field changes', () => {
    const adapter = createMockSettingsAdapter('default')
    try {
      const base = adapter.triggers.state.getSnapshot().snapshot!.rules[0]!
      const schedules: Schedule[] = [
        { cron: '00  09 * * 7,1,7', timezone: 'Asia/Shanghai' },
        { cron: '*/15 * * * *', timezone: 'Europe/London' },
        { cron: '0 9 1 * *', intervalMs: 90_500, timezone: 'UTC' },
        { intervalMs: 60_005, timezone: 'America/New_York' },
      ]
      for (const schedule of schedules) {
        const rule = { ...base, kind: 'schedule' as const, heartbeat: undefined, enabled: false, schedule }
        const form = formStateFromRule(rule)
        expect(buildRulePatchFromForm(rule, { ...form, name: 'New name' })).toEqual({ name: 'New name' })
        expect(buildRulePatchFromForm(rule, { ...form, schedule: parseSchedulePreset({ intervalMs: 180_000 }) }))
          .toEqual({ schedule: { timezone: schedule.timezone, intervalMs: 180_000 } })
      }
      const hb = { ...base, heartbeat: { ...base.heartbeat!, minIntervalMs: 41_234 } }
      const form = formStateFromRule(hb)
      expect(form.heartbeatMinMinutes).toBe('0.69')
      expect(buildRulePatchFromForm(hb, { ...form, avoidRecentChatMinutes: '0' })).toEqual({
        heartbeat: { avoidRecentChatMs: 0 },
      })
    } finally {
      adapter.dispose()
    }
  })

  it('compares channel membership and preserves extension channels after built-ins', () => {
    const settings = createMockSettingsAdapter('default')
    try {
      const base = settings.triggers.state.getSnapshot().snapshot!.rules[0]!
      const rule = { ...base, channels: ['ext-b', 'home-away', 'ext-a', 'session'] }
      const form = formStateFromRule(rule)
      expect(form.channels).toEqual(['session', 'home-away', 'ext-b', 'ext-a'])
      expect(buildRulePatchFromForm(rule, { ...form, channels: ['ext-a', 'session', 'ext-b', 'home-away', 'session'] }))
        .toEqual({})
      expect(buildRulePatchFromForm(rule, { ...form, channels: [...form.channels, 'desktop-os'] }))
        .toEqual({ channels: ['session', 'home-away', 'desktop-os', 'ext-b', 'ext-a'] })
    } finally {
      settings.dispose()
    }
  })

  it('allows blank cooldowns and keeps rounded durations out of unrelated writes', () => {
    const settings = createMockSettingsAdapter('default')
    try {
      const base = settings.triggers.state.getSnapshot().snapshot!.rules[0]!
      const form = formStateFromRule(base)
      expect(validateRuleForm({ ...form, cooldownMinutes: '   ' }, t)).toBeNull()
      expect(validateRuleForm({ ...form, cooldownMinutes: '-1' }, t)).toBe(t('automation.drawer.invalidInterval'))
      const rule = {
        ...base, kind: 'script_probe' as const, heartbeat: undefined, cooldownMs: 10_000,
        scriptProbe: { runtime: 'node' as const, scriptPath: 'probe.js', intervalMs: 5_000 },
      }
      const probe = formStateFromRule(rule)
      expect(probe).toMatchObject({ scriptIntervalMinutes: '0.09', cooldownMinutes: '0.17' })
      expect(summarizeSchedule({ intervalMs: rule.scriptProbe.intervalMs }, t, 5_000)).toBe('每 0.09 分钟')
      expect(validateRuleForm(probe, t)).toBeNull()
      expect(buildRulePatchFromForm(rule, { ...probe, name: 'Probe' })).toEqual({ name: 'Probe' })
      const timed = { ...base, kind: 'schedule' as const, heartbeat: undefined, schedule: { intervalMs: 61_001 } }
      const scheduleForm = formStateFromRule(timed)
      expect(scheduleForm.schedule.interval).toBe('1.02')
      expect(summarizeSchedule(timed.schedule, t)).toBe('每 1.02 分钟')
      expect(buildRulePatchFromForm(timed, { ...scheduleForm, name: 'New' })).toEqual({ name: 'New' })
    } finally {
      settings.dispose()
    }
  })
})

describe('Workshop automation presentation', () => {
  it('formats local clock time consistently and never produces ISO strings for invalid dates', () => {
    const date = new Date(2026, 0, 2, 3, 4)
    expect(formatAutomationTime(date.getTime())).toMatchObject({ text: '01-02 03:04', dateTime: date.toISOString() })
    for (const ts of [undefined, '1234', null, -1, 0, NaN, Infinity, Number.MAX_VALUE]) {
      const time = formatAutomationTime(ts)
      expect(time.text).toBe('—')
      expect(time.dateTime).toBeUndefined()
    }
  })

  it('aligns the assignment controls, inherits the time picker theme and keeps the saved notice faded', () => {
    const css = readFileSync(new URL('../src/client/automation/ApsisAutomationPage.module.css', import.meta.url), 'utf8')
    expect(css).toMatch(/\.assignment select,\s*\.readonlyKind\s*\{\s*min-height:\s*calc\(var\(--apsis-space-8\) \+ var\(--apsis-space-1\)\)/u)
    expect(css).toMatch(/\.readonlyKind\s*\{[^}]*align-items:\s*center/u)
    expect(css).not.toMatch(/color-scheme:\s*dark/u)
    expect(css).toMatch(/\.notice\s*\{[^}]*animation:\s*saved [^;]* forwards;/u)
  })

  it('keeps the full automation dictionary and interpolation variables aligned', () => {
    const keys = (dict: object) => Object.keys(dict).filter(k => /^(automation|triggers)\./u.test(k)).sort()
    expect(Object.keys(APSIS_SHELL_EN).sort()).toEqual(Object.keys(APSIS_SHELL_ZH).sort())
    expect(keys(APSIS_SHELL_ZH)).not.toContain('automation.empty.manualAction')
    expect(t('automation.empty.allDesc')).toBe('可以让伙伴在会话里帮你创建，也可以手动添加任务。')
    expect(t('automation.drawer.noRuns')).toBe('这条任务还没有运行记录')
    expect(t('triggers.rules.emptyFiltered')).toBe('该伙伴尚未配置自动化任务')
    expect(t('triggers.form.descriptionPlaceholder')).toBe('简短备注该任务的用途')
    expect(APSIS_SHELL_EN['automation.drawer.sessionLocked'])
      .toBe('The linked session locks the partner, working directory, execution mode, and memory mode.')
    for (const key of keys(APSIS_SHELL_ZH) as (keyof typeof APSIS_SHELL_ZH)[]) {
      const slots = (s: string) => (s.match(/\{\w+\}/gu) ?? []).sort()
      expect(APSIS_SHELL_EN[key].trim()).not.toBe('')
      expect(APSIS_SHELL_EN[key]).not.toMatch(/[\u4e00-\u9fff]/u)
      expect(slots(APSIS_SHELL_EN[key])).toEqual(slots(APSIS_SHELL_ZH[key]))
    }
  })
})
