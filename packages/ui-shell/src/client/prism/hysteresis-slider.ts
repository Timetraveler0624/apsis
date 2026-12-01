import { clampNumber } from './prism-popover.js'

/** localStorage key persisting per-model (`provider::model`) reasoning effort choices. */
export const MODEL_EFFORT_STORAGE_KEY = 'apsis.ui-shell.modelEffort.v1'

/** Forward drag crosses > 1/3 of the next step interval to advance `i -> i + 1`. */
export const HYSTERESIS_FORWARD_THRESHOLD = 1 / 3

/** Backward drag pulls past > 2/3 of the previous step interval to retreat `i -> i - 1`. */
export const HYSTERESIS_BACKWARD_THRESHOLD = 2 / 3

const MAX_PERSISTED_MODEL_ENTRIES = 128
const FUZZY_SEPARATOR_RE = /[\s\-_/.:]+/g

export interface HysteresisStepOptions {
  /** Fraction of an interval required when moving forward (`i -> i + 1`). Default: `1 / 3`. */
  readonly forwardThreshold?: number
  /** Fraction of an interval required when pulling backward (`i -> i - 1`). Default: `2 / 3`. */
  readonly backwardThreshold?: number
  /** `'drag'` applies directional hysteresis; `'click'` snaps immediately to nearest stop. */
  readonly mode?: 'drag' | 'click'
}

/**
 * Clean-room discrete magnetic hysteresis state machine.
 *
 * Maps a normalized track ratio in `[0, 1]` onto discrete stop indices `[0, count - 1]`.
 * During pointer drags, moving forward from stop `i` triggers `i + 1` once crossing
 * `i + forwardThreshold` (default `1/3`), while pulling backward requires crossing
 * `i - backwardThreshold` (default `2/3`) before retreating to `i - 1`, preventing
 * jitter oscillation near stop boundaries.
 */
export function stepHysteresisIndex(
  currentIndex: number,
  normalizedRatio: number,
  count: number,
  options: HysteresisStepOptions = {},
): number {
  if (!Number.isFinite(count) || count <= 1) return 0
  const maxIndex = Math.floor(count) - 1
  const current = clampNumber(
    Number.isFinite(currentIndex) ? Math.round(currentIndex) : 0,
    0,
    maxIndex,
  )
  const ratio = clampNumber(normalizedRatio, 0, 1)
  const pos = ratio * maxIndex

  if (options.mode === 'click') {
    return clampNumber(Math.round(pos), 0, maxIndex)
  }

  const forward = clampNumber(
    options.forwardThreshold ?? HYSTERESIS_FORWARD_THRESHOLD,
    0.05,
    0.95,
  )
  const backward = clampNumber(
    options.backwardThreshold ?? HYSTERESIS_BACKWARD_THRESHOLD,
    0.05,
    0.95,
  )

  let next = current
  if (pos > current) {
    while (next < maxIndex && pos > next + forward) {
      next += 1
    }
  } else if (pos < current) {
    while (next > 0 && pos < next - backward) {
      next -= 1
    }
  }

  return clampNumber(next, 0, maxIndex)
}

/**
 * Converts a discrete stop index `[0, count - 1]` to its normalized `[0, 1]` track ratio.
 */
export function ratioForHysteresisIndex(index: number, count: number): number {
  if (!Number.isFinite(count) || count <= 1) return 0
  const maxIndex = Math.floor(count) - 1
  return clampNumber(Math.round(index), 0, maxIndex) / maxIndex
}

/**
 * Computes a `[0, 1]` normalized track ratio from a pointer `clientX` and track rect.
 */
export function ratioFromPointerX(
  clientX: number,
  rect: { readonly left: number; readonly width: number },
): number {
  if (!Number.isFinite(clientX) || !Number.isFinite(rect.width) || rect.width <= 0) {
    return 0
  }
  return clampNumber((clientX - rect.left) / rect.width, 0, 1)
}

// ---------------------------------------------------------------------------
// Per-model reasoning effort persistence (`provider::model`)
// ---------------------------------------------------------------------------

export type MinimalModelEffortStorage = Pick<Storage, 'getItem' | 'setItem'>

function resolveStorage(
  explicit?: MinimalModelEffortStorage | null,
): MinimalModelEffortStorage | null {
  if (explicit !== undefined) return explicit
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function buildModelEffortStorageKey(provider: string, model: string): string {
  return `${provider.trim()}::${model.trim()}`
}

function readEffortMap(storage: MinimalModelEffortStorage | null): Record<string, string> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(MODEL_EFFORT_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim().length > 0) {
        out[k] = v.trim()
      }
    }
    return out
  } catch {
    return {}
  }
}

export function readRememberedModelEffort(
  provider: string,
  model: string,
  storage?: MinimalModelEffortStorage | null,
): string | undefined {
  const key = buildModelEffortStorageKey(provider, model)
  if (!key || key === '::') return undefined
  const map = readEffortMap(resolveStorage(storage))
  return map[key]
}

export function writeRememberedModelEffort(
  provider: string,
  model: string,
  effort: string,
  storage?: MinimalModelEffortStorage | null,
): void {
  const targetStorage = resolveStorage(storage)
  if (!targetStorage) return
  const key = buildModelEffortStorageKey(provider, model)
  const cleanEffort = effort.trim()
  if (!key || key === '::' || !cleanEffort) return

  const map = readEffortMap(targetStorage)
  delete map[key]
  map[key] = cleanEffort

  const keys = Object.keys(map)
  if (keys.length > MAX_PERSISTED_MODEL_ENTRIES) {
    const excess = keys.length - MAX_PERSISTED_MODEL_ENTRIES
    for (let i = 0; i < excess; i += 1) {
      const oldest = keys[i]
      if (oldest !== undefined) delete map[oldest]
    }
  }

  try {
    targetStorage.setItem(MODEL_EFFORT_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // Ignore quota or storage restriction failures cleanly.
  }
}

export interface ResolveEffectiveModelEffortInput {
  readonly provider: string
  readonly model: string
  readonly efforts: readonly { readonly id: string }[]
  readonly currentEffort?: string
  readonly defaultEffort?: string
  readonly preferRemembered?: boolean
  readonly storage?: MinimalModelEffortStorage | null
}

/**
 * Resolves the effective effort id for a model using live selection, remembered
 * per-model localStorage preference, and catalog default in priority order.
 */
export function resolveEffectiveModelEffort(
  input: ResolveEffectiveModelEffortInput,
): string | undefined {
  const validIds = new Set(input.efforts.map(e => e.id))
  if (validIds.size === 0) return undefined

  const remembered = readRememberedModelEffort(input.provider, input.model, input.storage)

  if (input.preferRemembered) {
    if (remembered && validIds.has(remembered)) return remembered
    if (input.currentEffort && validIds.has(input.currentEffort)) return input.currentEffort
  } else {
    if (input.currentEffort && validIds.has(input.currentEffort)) return input.currentEffort
    if (remembered && validIds.has(remembered)) return remembered
  }

  if (input.defaultEffort && validIds.has(input.defaultEffort)) return input.defaultEffort
  return input.efforts[0]?.id
}

// ---------------------------------------------------------------------------
// [H24] Fuzzy model search (tolerant of case, spaces, hyphens, underscores)
// ---------------------------------------------------------------------------

function normalizeFuzzyText(value: string): string {
  return value.toLowerCase().replace(FUZZY_SEPARATOR_RE, '')
}

function subsequenceScore(haystack: string, needle: string): number {
  if (!needle) return 0
  let hi = 0
  let firstMatch = -1
  let gaps = 0
  let prevMatch = -1
  for (let ni = 0; ni < needle.length; ni += 1) {
    const ch = needle[ni]
    let found = -1
    while (hi < haystack.length) {
      if (haystack[hi] === ch) {
        found = hi
        hi += 1
        break
      }
      hi += 1
    }
    if (found === -1) return -1
    if (firstMatch === -1) firstMatch = found
    if (prevMatch !== -1 && found > prevMatch + 1) {
      gaps += found - prevMatch - 1
    }
    prevMatch = found
  }
  return 100 + firstMatch + gaps * 2
}

export interface FuzzyModelMatchResult {
  readonly matched: boolean
  /** Lower score ranks higher; `Infinity` when unmatched. */
  readonly score: number
}

/**
 * Fuzzy-matches model metadata (name, id, provider) against a user query.
 * Tolerates case differences, spaces, hyphens, underscores, and ordered subsequences.
 */
export function fuzzyMatchModelQuery(
  fields: readonly (string | undefined | null)[],
  query: string,
): FuzzyModelMatchResult {
  const trimmed = query.trim()
  if (!trimmed) return { matched: true, score: 0 }

  const normQuery = normalizeFuzzyText(trimmed)
  if (!normQuery) return { matched: true, score: 0 }

  const rawTokens = trimmed
    .toLowerCase()
    .split(FUZZY_SEPARATOR_RE)
    .filter(token => token.length > 0)

  const normFields = fields
    .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
    .map(normalizeFuzzyText)

  if (normFields.length === 0) return { matched: false, score: Number.POSITIVE_INFINITY }

  let bestScore = Number.POSITIVE_INFINITY

  for (let idx = 0; idx < normFields.length; idx += 1) {
    const field = normFields[idx] ?? ''
    if (field === normQuery) {
      bestScore = Math.min(bestScore, idx)
      continue
    }
    if (field.startsWith(normQuery)) {
      bestScore = Math.min(bestScore, 10 + idx)
      continue
    }
    const subIdx = field.indexOf(normQuery)
    if (subIdx !== -1) {
      bestScore = Math.min(bestScore, 30 + subIdx + idx)
      continue
    }
    const seq = subsequenceScore(field, normQuery)
    if (seq !== -1) {
      bestScore = Math.min(bestScore, seq + idx)
    }
  }

  // Multi-token AND match across combined fields (e.g. "anthropic opus 5")
  if (rawTokens.length > 1) {
    const joined = normFields.join('')
    if (rawTokens.every(token => joined.includes(token))) {
      bestScore = Math.min(bestScore, 45)
    }
  }

  return Number.isFinite(bestScore)
    ? { matched: true, score: bestScore }
    : { matched: false, score: Number.POSITIVE_INFINITY }
}
