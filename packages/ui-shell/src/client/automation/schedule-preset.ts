import type { ApsisTriggerRuleViewLike } from '../chat/apsis-stores.js'
import type { ShellTranslate } from '../i18n.js'
import { displayMinutes, MINUTE, SCHEDULE_MIN_MS } from './time.js'

export type Schedule = NonNullable<ApsisTriggerRuleViewLike['schedule']>
export const FREQUENCIES = ['daily', 'weekdays', 'weekly', 'interval', 'custom'] as const
export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const
export type Weekday = typeof WEEKDAYS[number]

export interface SchedulePreset {
  readonly frequency: typeof FREQUENCIES[number]
  readonly time: string
  readonly weekdays: readonly Weekday[]
  readonly interval: string
  readonly unit: 'minutes' | 'hours'
  readonly cron: string
}

const DEFAULT_PRESET: SchedulePreset = {
  frequency: 'daily',
  time: '09:00',
  weekdays: [1],
  interval: '1',
  unit: 'hours',
  cron: '0 9 * * *',
}

export function parseSchedulePreset(schedule?: Schedule): SchedulePreset {
  if (!schedule) return DEFAULT_PRESET
  const { cron, intervalMs } = schedule
  if (!cron?.trim() && intervalMs && intervalMs > 0) {
    const hours = intervalMs % 3_600_000 === 0
    return {
      ...DEFAULT_PRESET,
      frequency: 'interval',
      interval: String(intervalMs / (hours ? 3_600_000 : MINUTE)),
      unit: hours ? 'hours' : 'minutes',
    }
  }

  // Only project the exact subset the editor can reproduce. Preserve even whitespace
  // in everything else, including ranges, steps, named weekdays and calendar dates.
  const custom: SchedulePreset = { ...DEFAULT_PRESET, frequency: 'custom', cron: cron ?? '' }
  const fields = custom.cron.trim().split(/\s+/u)
  const [minute, hour, day, month, dow] = fields
  if (
    fields.length !== 5 || day !== '*' || month !== '*' || !dow ||
    !minute || !/^\d{1,2}$/.test(minute) || Number(minute) > 59 ||
    !hour || !/^\d{1,2}$/.test(hour) || Number(hour) > 23
  ) return custom

  const time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`
  if (dow === '*') return { ...custom, frequency: 'daily', time }
  if (dow === '1-5') return { ...custom, frequency: 'weekdays', time, weekdays: [1, 2, 3, 4, 5] }
  if (!/^[0-7](,[0-7])*$/.test(dow)) return custom
  const days = new Set(dow.split(',').map(value => Number(value) || 7))
  return { ...custom, frequency: 'weekly', time, weekdays: WEEKDAYS.filter(d => days.has(d)) }
}

// Keep the parser lossless. Only the form and list need short decimal values.
export function scheduleForDisplay(schedule?: Schedule, minimumMs = SCHEDULE_MIN_MS): SchedulePreset {
  const preset = parseSchedulePreset(schedule)
  if (preset.frequency !== 'interval' || preset.unit !== 'minutes' || schedule?.intervalMs === undefined) return preset
  return { ...preset, interval: String(displayMinutes(schedule.intervalMs, minimumMs)) }
}

export function serializeSchedulePreset(preset: SchedulePreset, original?: Schedule): Schedule {
  const { frequency, time, weekdays, unit, interval } = preset
  const zone = original?.timezone ? { timezone: original.timezone } : {}
  if (frequency === 'custom') return { ...zone, cron: preset.cron }
  if (frequency === 'interval') {
    return { ...zone, intervalMs: Math.round(Number(interval) * (unit === 'hours' ? 3_600_000 : MINUTE)) }
  }
  const [hour, minute] = time.split(':').map(Number)
  // Keep Monday-first order in the picker. Emit Sunday as 0 in five-field cron.
  const dow = frequency === 'daily' ? '*' : frequency === 'weekdays' ? '1-5'
    : WEEKDAYS.filter(day => weekdays.includes(day)).map(day => day % 7).join(',')
  return { ...zone, cron: `${minute} ${hour} * * ${dow}` }
}

const validTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/

export function changeScheduleFrequency(preset: SchedulePreset, frequency: SchedulePreset['frequency']): SchedulePreset {
  if (frequency !== 'custom' || preset.frequency === 'interval' || preset.frequency === 'custom') {
    return { ...preset, frequency }
  }
  // Project the current controls, including edits and normalized Sunday values.
  const cron = validTime.test(preset.time) ? serializeSchedulePreset(preset).cron : ''
  return { ...preset, frequency, cron: cron ?? preset.cron }
}

export function scheduleIssue(preset: SchedulePreset, t: ShellTranslate): string | null {
  switch (preset.frequency) {
    case 'custom':
      return preset.cron.trim().split(/\s+/u).length === 5 ? null : t('automation.schedule.cronHint')
    case 'interval': {
      const ms = serializeSchedulePreset(preset).intervalMs
      return ms && Number.isSafeInteger(ms) && ms >= SCHEDULE_MIN_MS ? null : t('automation.drawer.invalidInterval')
    }
    case 'weekly':
      if (!preset.weekdays.length) return t('automation.schedule.weekdayRequired')
  }
  return validTime.test(preset.time) ? null : t('automation.drawer.invalidTime')
}

export function summarizeSchedule(schedule: Schedule, t: ShellTranslate, minimumMs = SCHEDULE_MIN_MS): string {
  const { frequency, time, weekdays, interval, unit, cron } = scheduleForDisplay(schedule, minimumMs)
  switch (frequency) {
    case 'daily': return t('automation.schedule.summaryDaily', { time })
    case 'weekdays': return t('automation.schedule.summaryWeekdays', { time })
    case 'weekly':
      return t('automation.schedule.summaryWeekly', {
        days: weekdays.map(d => t(`automation.schedule.day.${d}`)).join(t('automation.schedule.daySeparator')),
        time,
      })
    case 'interval':
      if (Number(interval) === 1) return t(unit === 'minutes' ? 'automation.summary.minute' : 'automation.summary.hour')
      return t(unit === 'minutes' ? 'automation.schedule.summaryEveryMinutes' : 'automation.schedule.summaryEveryHours', {
        count: Number(interval),
      })
    case 'custom': return cron
  }
}
