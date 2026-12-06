import type { TriggerQuietHoursConfig } from './types.js'

interface ParsedCron {
  readonly minutes: ReadonlySet<number>
  readonly hours: ReadonlySet<number>
  readonly doms: ReadonlySet<number>
  readonly months: ReadonlySet<number>
  readonly dows: ReadonlySet<number>
  readonly domWildcard: boolean
  readonly dowWildcard: boolean
}

const WEEKDAY_NAMES: Readonly<Record<string, number>> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  normalize?: (v: number) => number,
): { readonly values: Set<number>; readonly wildcard: boolean } {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) throw new Error(`Empty cron field`)
  const values = new Set<number>()
  const wildcard = trimmed === '*'

  const parseRawAtom = (token: string, rangeStart?: number): number => {
    if (min === 0 && max === 7 && token in WEEKDAY_NAMES) {
      const named = WEEKDAY_NAMES[token]!
      // Support `fri-sun` / `mon-sun` where `sun` at range end represents day 7
      if (token === 'sun' && rangeStart !== undefined && rangeStart > 0) {
        return 7
      }
      return named
    }
    if (!/^\d+$/.test(token)) {
      throw new Error(`Invalid cron token "${token}"`)
    }
    const num = Number.parseInt(token, 10)
    if (num < min || num > max) {
      throw new Error(`Cron value ${String(num)} out of range [${String(min)}, ${String(max)}]`)
    }
    return num
  }

  const addVal = (v: number): void => {
    values.add(normalize ? normalize(v) : v)
  }

  for (const part of trimmed.split(',')) {
    const [rangePart, stepPart] = part.split('/')
    if (!rangePart || part.split('/').length > 2) {
      throw new Error(`Invalid cron segment "${part}"`)
    }
    const step =
      stepPart === undefined
        ? 1
        : (() => {
            if (!/^\d+$/.test(stepPart)) throw new Error(`Invalid cron step "${stepPart}"`)
            const s = Number.parseInt(stepPart, 10)
            if (s < 1) throw new Error(`Cron step must be >= 1`)
            return s
          })()

    if (rangePart === '*') {
      for (let v = min; v <= max; v += step) {
        addVal(v)
      }
      continue
    }

    if (rangePart.includes('-')) {
      const bounds = rangePart.split('-')
      if (bounds.length !== 2) throw new Error(`Invalid cron range "${rangePart}"`)
      const start = parseRawAtom(bounds[0]!)
      const end = parseRawAtom(bounds[1]!, start)
      if (start > end) {
        throw new Error(`Cron range start ${String(start)} > end ${String(end)}`)
      }
      for (let v = start; v <= end; v += step) {
        addVal(v)
      }
      continue
    }

    const single = parseRawAtom(rangePart)
    if (stepPart !== undefined) {
      const upper = min === 0 && max === 7 ? 6 : max
      const effectiveStart = normalize ? normalize(single) : single
      for (let v = effectiveStart; v <= upper; v += step) {
        addVal(v)
      }
    } else {
      addVal(single)
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron field "${raw}" matched no values`)
  }
  return { values, wildcard }
}

/**
 * Parse a standard 5-field cron expression (`minute hour day-of-month month day-of-week`).
 */
export function parseCronExpression(expression: string): ParsedCron {
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) {
    throw new Error(`Cron expression must have 5 fields, got ${String(parts.length)}: "${expression}"`)
  }
  const minutes = parseCronField(parts[0]!, 0, 59)
  const hours = parseCronField(parts[1]!, 0, 23)
  const doms = parseCronField(parts[2]!, 1, 31)
  const months = parseCronField(parts[3]!, 1, 12)
  const dows = parseCronField(parts[4]!, 0, 7, v => (v === 7 ? 0 : v))
  return {
    minutes: minutes.values,
    hours: hours.values,
    doms: doms.values,
    months: months.values,
    dows: dows.values,
    domWildcard: doms.wildcard,
    dowWildcard: dows.wildcard,
  }
}

interface LocalDateParts {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly dow: number
}

const SHORT_WEEKDAY_TO_NUM: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function getTimezoneFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timezone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    })
    formatterCache.set(timezone, fmt)
  }
  return fmt
}

export function validateTimezone(timezone: string | undefined): void {
  if (!timezone || !timezone.trim()) return
  getTimezoneFormatter(timezone.trim())
}

export function getLocalDateParts(epochMs: number, timezone?: string): LocalDateParts {
  const date = new Date(epochMs)
  if (!timezone || !timezone.trim()) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      dow: date.getDay(),
    }
  }
  const parts = getTimezoneFormatter(timezone.trim()).formatToParts(date)
  let year = 0
  let month = 1
  let day = 1
  let hour = 0
  let minute = 0
  let dow = 0
  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = Number.parseInt(part.value, 10)
        break
      case 'month':
        month = Number.parseInt(part.value, 10)
        break
      case 'day':
        day = Number.parseInt(part.value, 10)
        break
      case 'hour':
        hour = Number.parseInt(part.value, 10) % 24
        break
      case 'minute':
        minute = Number.parseInt(part.value, 10)
        break
      case 'weekday':
        dow = SHORT_WEEKDAY_TO_NUM[part.value] ?? 0
        break
    }
  }
  return { year, month, day, hour, minute, dow }
}

function sameLocalDay(a: LocalDateParts, b: LocalDateParts): boolean {
  return a.year === b.year && a.month === b.month && a.day === b.day
}

function daysInCalendarMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/**
 * Advance `cursorMs` cleanly to the very first minute of the NEXT local calendar day
 * (normally `00:00`, or the first existing minute after a midnight DST spring-forward),
 * without ever overshooting `00:00`.
 */
function advanceToNextLocalDayStart(
  cursorMs: number,
  currentParts: LocalDateParts,
  timezone?: string,
): number {
  const remainingMinutes = (24 - currentParts.hour) * 60 - currentParts.minute
  // Leave a 90-minute safety buffer before midnight so a 1h DST spring-forward can never overshoot 00:00
  let next = cursorMs + Math.max(1, remainingMinutes - 90) * 60_000
  let parts = getLocalDateParts(next, timezone)

  // If the 90-min buffer still stayed on the current day, step cleanly up to the day boundary
  let guard = 0
  while (sameLocalDay(parts, currentParts) && guard < 200) {
    guard += 1
    const stepMins = parts.hour < 22 ? 60 : parts.hour === 22 && parts.minute === 0 ? 60 : Math.max(1, 60 - parts.minute)
    if (parts.hour === 23) {
      next += Math.max(1, 60 - parts.minute) * 60_000
    } else {
      next += stepMins * 60_000
    }
    parts = getLocalDateParts(next, timezone)
  }

  // If we somehow crossed past 00:00 on the next day (e.g. a DST shift > 1h), rewind back to the exact first minute of that day
  while (next - 60_000 > cursorMs) {
    const prevParts = getLocalDateParts(next - 60_000, timezone)
    if (!sameLocalDay(prevParts, parts)) break
    next -= 60_000
  }
  return next
}

/**
 * Advance `cursorMs` to the first minute of the NEXT local calendar month (`DD=01, 00:00`),
 * safely handling DST transitions and varying month lengths.
 */
function advanceToNextLocalMonthStart(
  cursorMs: number,
  currentParts: LocalDateParts,
  timezone?: string,
): number {
  const dim = daysInCalendarMonth(currentParts.year, currentParts.month)
  const daysLeft = dim - currentParts.day
  let cursor = cursorMs
  let parts = currentParts
  if (daysLeft >= 2) {
    // Jump close to the last day of the month, leaving a full day of margin before month-end
    cursor += (daysLeft - 1) * 24 * 60 * 60 * 1000
    parts = getLocalDateParts(cursor, timezone)
  }
  let guard = 0
  while (parts.year === currentParts.year && parts.month === currentParts.month && guard < 5) {
    guard += 1
    cursor = advanceToNextLocalDayStart(cursor, parts, timezone)
    parts = getLocalDateParts(cursor, timezone)
  }
  return cursor
}

function matchesCron(parsed: ParsedCron, parts: LocalDateParts): boolean {
  if (!parsed.months.has(parts.month)) return false
  if (!parsed.hours.has(parts.hour)) return false
  if (!parsed.minutes.has(parts.minute)) return false

  const domMatch = parsed.doms.has(parts.day)
  const dowMatch = parsed.dows.has(parts.dow)
  if (parsed.domWildcard && parsed.dowWildcard) return true
  if (parsed.domWildcard) return dowMatch
  if (parsed.dowWildcard) return domMatch
  // Standard Vixie cron semantics: when both dom and dow are restricted, either match suffices.
  return domMatch || dowMatch
}

/**
 * Compute the next UTC epoch ms strictly after `fromMs` matching a 5-field cron expression.
 * Searches up to 8 years ahead (handles leap-day `29 2` and sparse calendars) while resetting
 * to local `00:00` on every day/month skip so valid occurrences are never jumped past.
 */
export function computeNextCronTime(
  expression: string,
  fromMs: number,
  timezone?: string,
): number {
  const parsed = parseCronExpression(expression)
  validateTimezone(timezone)
  // Start at the next whole minute strictly after `fromMs`
  let cursor = Math.floor(fromMs / 60_000) * 60_000 + 60_000
  const maxCursor = cursor + 8 * 366 * 24 * 60 * 60 * 1000

  while (cursor <= maxCursor) {
    const parts = getLocalDateParts(cursor, timezone)
    if (!parsed.months.has(parts.month)) {
      cursor = advanceToNextLocalMonthStart(cursor, parts, timezone)
      continue
    }
    const dayMatches =
      (parsed.domWildcard && parsed.dowWildcard) ||
      (parsed.domWildcard && parsed.dows.has(parts.dow)) ||
      (parsed.dowWildcard && parsed.doms.has(parts.day)) ||
      (!parsed.domWildcard && !parsed.dowWildcard && (parsed.doms.has(parts.day) || parsed.dows.has(parts.dow)))
    if (!dayMatches) {
      cursor = advanceToNextLocalDayStart(cursor, parts, timezone)
      continue
    }
    if (!parsed.hours.has(parts.hour)) {
      const minsLeft = Math.max(1, 60 - parts.minute)
      cursor += minsLeft * 60_000
      continue
    }
    if (matchesCron(parsed, parts)) {
      return cursor
    }
    cursor += 60_000
  }

  throw new Error(`Cron expression "${expression}" has no occurrence within 8 years`)
}

export function computeNextIntervalTime(intervalMs: number, fromMs: number): number {
  const safe = Math.max(1_000, Math.floor(intervalMs))
  return fromMs + safe
}

/**
 * Sample a natural-jitter heartbeat interval uniformly within `[minIntervalMs, maxIntervalMs]`.
 */
export function computeNextHeartbeatInterval(
  minIntervalMs: number,
  maxIntervalMs: number,
  randomFn: () => number = Math.random,
): number {
  const lo = Math.max(10_000, Math.floor(Math.min(minIntervalMs, maxIntervalMs)))
  const hi = Math.max(lo, Math.floor(Math.max(minIntervalMs, maxIntervalMs)))
  if (lo === hi) return lo
  const r = Math.min(1, Math.max(0, randomFn()))
  return Math.round(lo + r * (hi - lo))
}

export function parseClockMinutes(hhmm: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim())
  if (!match) return null
  const hour = Number.parseInt(match[1]!, 10)
  const minute = Number.parseInt(match[2]!, 10)
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return hour * 60 + minute
}

export function validateQuietHoursConfig(quietHours: TriggerQuietHoursConfig | undefined): void {
  if (!quietHours) return
  if (parseClockMinutes(quietHours.start) === null) {
    throw new Error(`Invalid quietHours.start "${quietHours.start}" (expected HH:MM 00:00-23:59).`)
  }
  if (parseClockMinutes(quietHours.end) === null) {
    throw new Error(`Invalid quietHours.end "${quietHours.end}" (expected HH:MM 00:00-23:59).`)
  }
}

/**
 * Determine whether `nowMs` falls within an optional quiet-hours window (`start`..`end` HH:MM).
 * Handles both same-day windows (e.g. `12:00`–`14:00`) and overnight windows (e.g. `23:00`–`07:00`).
 */
export function isWithinQuietHours(
  nowMs: number,
  quietHours: TriggerQuietHoursConfig | undefined,
  timezone?: string,
): boolean {
  if (!quietHours || !quietHours.enabled) return false
  const startMin = parseClockMinutes(quietHours.start)
  const endMin = parseClockMinutes(quietHours.end)
  if (startMin === null || endMin === null || startMin === endMin) return false
  const parts = getLocalDateParts(nowMs, timezone)
  const currentMin = parts.hour * 60 + parts.minute
  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin
  }
  // Overnight wrap (e.g. 23:00 -> 07:00)
  return currentMin >= startMin || currentMin < endMin
}

export function getLocalDayKey(epochMs: number, timezone?: string): string {
  const p = getLocalDateParts(epochMs, timezone)
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}
