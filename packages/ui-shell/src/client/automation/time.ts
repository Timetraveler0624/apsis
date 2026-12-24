const pad = (value: number) => String(value).padStart(2, '0')

export function formatAutomationTime(ts: unknown) {
  const date = typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? new Date(ts) : null
  if (!date || !Number.isFinite(date.getTime())) return { text: '—', dateTime: undefined, timestamp: 0 }
  return {
    text: `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`,
    dateTime: date.toISOString(),
    timestamp: date.getTime(),
  }
}

export const MINUTE = 60_000
export const HEARTBEAT_MIN_MS = 10_000
export const SCRIPT_MIN_MS = 5_000
export const SCHEDULE_MIN_MS = 1_000

// Round the lower bound up so the displayed minimum also passes validation.
const HUNDREDTH = MINUTE / 100
export const minimumMinutes = (ms: number) => Math.ceil(ms / HUNDREDTH) / 100

export function displayMinutes(ms: number, minimumMs = 0): number {
  return Math.max(Math.round(ms / HUNDREDTH) / 100, minimumMinutes(minimumMs))
}
