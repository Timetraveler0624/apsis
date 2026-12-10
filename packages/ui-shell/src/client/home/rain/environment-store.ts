/*
 * Extensible "Game-like Quality & Environment" store for Apsis Rain Window Home.
 *
 * Features:
 * - Persisted settings (`apsis.ui-shell.windowEnvironment.v1`, injectable StorageLike)
 * - Runtime-only custom image/video media URLs with automatic URL.revokeObjectURL cleanup
 * - Independent Time & Weather resolution (§9.1) with Fisher-Yates no-consecutive-repeat
 *   shuffle bags (35-55 min dwell, countdown strictly frozen while document.hidden)
 * - RealWeatherFeedSnapshot evaluator (no city / service error / >3h stale) with concrete
 *   reason keys and non-destructive fallback to shuffle (never mutates persisted 'real' choice)
 * - React 18 useSyncExternalStore hook (`useWindowEnvironment`)
 */
import {
  createContext,
  createElement,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import type { HostObservable, StorageLike } from '../../shell/layout-store.js'
import { clamp, createXorShift } from './noise.js'
import type {
  BackdropPresetId,
  BackdropSourceKind,
  CustomMediaSetOptions,
  ForegroundDensity,
  QualityPreference,
  RainTimeOfDay,
  RainTimePhase,
  RainWeatherKind,
  RealWeatherEvaluation,
  RealWeatherFeedSnapshot,
  ShuffleAxisState,
  WindowEnvironmentCustomMedia,
  WindowEnvironmentSettings,
  WindowEnvironmentState,
  WindowEnvironmentStore,
  WindowEnvironmentStoreOptions,
  WindowTimeMode,
  WindowWeatherMode,
} from './types.js'

export const WINDOW_ENVIRONMENT_STORAGE_KEY =
  'apsis.ui-shell.windowEnvironment.v1'

export const SHUFFLE_DWELL_MIN_MS = 35 * 60 * 1000 // 35 minutes
export const SHUFFLE_DWELL_MAX_MS = 55 * 60 * 1000 // 55 minutes
export const REAL_WEATHER_STALE_MS = 3 * 60 * 60 * 1000 // 3 hours

export const DEFAULT_WINDOW_ENVIRONMENT_SETTINGS: WindowEnvironmentSettings =
  Object.freeze({
    timeMode: 'real',
    weatherMode: 'shuffle',
    rainEnabled: true,
    backdropSource: 'image',
    backdropPresetId: 'city',
    qualityTier: 'auto',
    themeTintStrength: 0.5,
    dayLuminanceCeiling: 0.85,
    glassClarity: 0.85,
    foregroundDensity: 'standard',
    hideAwayWhenEmpty: false,
  })

const EMPTY_CUSTOM_MEDIA: WindowEnvironmentCustomMedia = Object.freeze({
  customImageUrl: null,
  customImageName: null,
  customVideoUrl: null,
  customVideoName: null,
})

const TIME_MODES = new Set<WindowTimeMode>([
  'real',
  'morning',
  'noon',
  'evening',
  'night',
  'day',
  'shuffle',
])
const WEATHER_MODES = new Set<WindowWeatherMode>([
  'shuffle',
  'rain',
  'clear',
  'real',
])
const BACKDROP_SOURCES = new Set<BackdropSourceKind>([
  'image',
  'procedural',
  'video',
])
const BACKDROP_PRESETS = new Set<BackdropPresetId>(['city', 'custom'])
const QUALITY_TIERS = new Set<QualityPreference>([
  'auto',
  'high',
  'low',
  'static',
])
const DENSITIES = new Set<ForegroundDensity>(['standard', 'airy'])

const TIME_PHASE_SHUFFLE_ITEMS: readonly RainTimePhase[] = Object.freeze([
  'morning',
  'noon',
  'evening',
  'night',
])
const WEATHER_SHUFFLE_ITEMS: readonly RainWeatherKind[] = Object.freeze([
  'rain',
  'clear',
])

function timeOfDayForPhase(phase: RainTimePhase): RainTimeOfDay {
  return phase === 'morning' || phase === 'noon' ? 'day' : 'night'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function sanitizeWindowEnvironmentSettings(
  raw: unknown,
  base: WindowEnvironmentSettings = DEFAULT_WINDOW_ENVIRONMENT_SETTINGS,
): WindowEnvironmentSettings {
  if (!isRecord(raw)) return { ...base }

  const timeMode =
    typeof raw.timeMode === 'string' &&
    TIME_MODES.has(raw.timeMode as WindowTimeMode)
      ? (raw.timeMode as WindowTimeMode)
      : base.timeMode

  const weatherMode =
    typeof raw.weatherMode === 'string' &&
    WEATHER_MODES.has(raw.weatherMode as WindowWeatherMode)
      ? (raw.weatherMode as WindowWeatherMode)
      : base.weatherMode

  const rainEnabled =
    typeof raw.rainEnabled === 'boolean' ? raw.rainEnabled : base.rainEnabled

  const backdropSource =
    typeof raw.backdropSource === 'string' &&
    BACKDROP_SOURCES.has(raw.backdropSource as BackdropSourceKind)
      ? (raw.backdropSource as BackdropSourceKind)
      : base.backdropSource

  const backdropPresetId =
    typeof raw.backdropPresetId === 'string' &&
    BACKDROP_PRESETS.has(raw.backdropPresetId as BackdropPresetId)
      ? (raw.backdropPresetId as BackdropPresetId)
      : base.backdropPresetId

  const qualityTier =
    typeof raw.qualityTier === 'string' &&
    QUALITY_TIERS.has(raw.qualityTier as QualityPreference)
      ? (raw.qualityTier as QualityPreference)
      : base.qualityTier

  const themeTintStrength =
    typeof raw.themeTintStrength === 'number' &&
    Number.isFinite(raw.themeTintStrength)
      ? clamp(raw.themeTintStrength, 0, 1)
      : base.themeTintStrength

  const dayLuminanceCeiling =
    typeof raw.dayLuminanceCeiling === 'number' &&
    Number.isFinite(raw.dayLuminanceCeiling)
      ? clamp(raw.dayLuminanceCeiling, 0.35, 0.85)
      : base.dayLuminanceCeiling

  const glassClarity =
    typeof raw.glassClarity === 'number' && Number.isFinite(raw.glassClarity)
      ? clamp(raw.glassClarity, 0, 1)
      : base.glassClarity

  const foregroundDensity =
    typeof raw.foregroundDensity === 'string' &&
    DENSITIES.has(raw.foregroundDensity as ForegroundDensity)
      ? (raw.foregroundDensity as ForegroundDensity)
      : base.foregroundDensity

  const hideAwayWhenEmpty =
    typeof raw.hideAwayWhenEmpty === 'boolean'
      ? raw.hideAwayWhenEmpty
      : base.hideAwayWhenEmpty

  return {
    timeMode,
    weatherMode,
    rainEnabled,
    backdropSource,
    backdropPresetId,
    qualityTier,
    themeTintStrength,
    dayLuminanceCeiling,
    glassClarity,
    foregroundDensity,
    hideAwayWhenEmpty,
  }
}

function resolveDefaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return globalThis.localStorage ?? null
    }
  } catch {
    // Ignore SecurityError when accessing localStorage in sandboxed or restricted contexts.
  }
  return null
}

export function readPersistedWindowEnvironmentSettings(
  storage?: StorageLike | null,
): WindowEnvironmentSettings {
  const target = storage !== undefined ? storage : resolveDefaultStorage()
  if (!target) return { ...DEFAULT_WINDOW_ENVIRONMENT_SETTINGS }
  try {
    const raw = target.getItem(WINDOW_ENVIRONMENT_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_WINDOW_ENVIRONMENT_SETTINGS }
    const parsed: unknown = JSON.parse(raw)
    return sanitizeWindowEnvironmentSettings(parsed)
  } catch {
    return { ...DEFAULT_WINDOW_ENVIRONMENT_SETTINGS }
  }
}

export function writePersistedWindowEnvironmentSettings(
  settings: WindowEnvironmentSettings,
  storage?: StorageLike | null,
): void {
  const target = storage !== undefined ? storage : resolveDefaultStorage()
  if (!target) return
  try {
    target.setItem(WINDOW_ENVIRONMENT_STORAGE_KEY, JSON.stringify(settings))
  } catch {
    // Ignore storage quota or restricted-mode errors.
  }
}

/**
 * Resolves local wall-clock time-of-day (`day` for 06:00-17:59, `night` for 18:00-05:59).
 */
export function resolveRealTimeOfDay(nowMs: number = Date.now()): RainTimeOfDay {
  const d = new Date(nowMs)
  const hour = Number.isNaN(d.getTime()) ? 21 : d.getHours()
  return hour >= 6 && hour < 18 ? 'day' : 'night'
}

/**
 * Resolves local wall-clock 4-phase time slot for full-cycle curated city plates:
 * - `morning`: 05:00-09:59
 * - `noon`:    10:00-16:59
 * - `evening`: 17:00-20:59
 * - `night`:   21:00-04:59
 */
export function resolveRealTimePhase(nowMs: number = Date.now()): RainTimePhase {
  const d = new Date(nowMs)
  const hour = Number.isNaN(d.getTime()) ? 22 : d.getHours()
  if (hour >= 5 && hour < 10) return 'morning'
  if (hour >= 10 && hour < 17) return 'noon'
  if (hour >= 17 && hour < 21) return 'evening'
  return 'night'
}

/**
 * Evaluates whether a `RealWeatherFeedSnapshot` can drive `'real'` weather mode.
 * Returns concrete reason & i18n reasonKey when unavailable, clearing automatically upon recovery.
 */
export function evaluateRealWeatherFeed(
  feed: RealWeatherFeedSnapshot | null | undefined,
  nowMs: number = Date.now(),
): RealWeatherEvaluation {
  if (!feed || typeof feed.city !== 'string' || feed.city.trim().length === 0) {
    return {
      available: false,
      reason: 'no-city',
      reasonKey: 'home.env.realWeather.noCity',
      resolvedWeather: null,
    }
  }

  if (
    feed.status === 'error' ||
    (typeof feed.errorMessage === 'string' &&
      feed.errorMessage.trim().length > 0)
  ) {
    return {
      available: false,
      reason: 'service-error',
      reasonKey: 'home.env.realWeather.serviceError',
      resolvedWeather: null,
    }
  }

  const updatedAt = feed.updatedAtMs
  const weatherKind = feed.weatherKind
  const validWeather = weatherKind === 'rain' || weatherKind === 'clear'
  const validTimestamp =
    typeof updatedAt === 'number' && Number.isFinite(updatedAt)
  const isStale =
    !validTimestamp ||
    nowMs - updatedAt > REAL_WEATHER_STALE_MS ||
    !validWeather

  if (isStale) {
    return {
      available: false,
      reason: 'stale',
      reasonKey: 'home.env.realWeather.stale',
      resolvedWeather: null,
    }
  }

  return {
    available: true,
    reason: null,
    reasonKey: null,
    resolvedWeather: weatherKind,
  }
}

/**
 * §9.1 Fisher-Yates no-consecutive-repeat shuffle bag.
 * Guarantees that across every bag refill, the newly drawn item never equals the
 * immediately preceding emitted item (for any item list with length >= 2).
 */
export class NoRepeatShuffleBag<T extends string> {
  private readonly items: readonly T[]
  private readonly rand: () => number
  private bag: T[] = []
  private lastEmitted: T | null = null

  constructor(
    items: readonly T[],
    random: () => number = Math.random,
    initialEmitted?: T,
  ) {
    if (items.length === 0) {
      throw new Error('NoRepeatShuffleBag requires at least one item')
    }
    this.items = [...items]
    this.rand = random
    if (initialEmitted !== undefined) {
      this.lastEmitted = initialEmitted
    }
  }

  private refill(): void {
    const next = [...this.items]
    for (let i = next.length - 1; i > 0; i--) {
      const j = Math.floor(this.rand() * (i + 1))
      const tmp = next[i]!
      next[i] = next[j]!
      next[j] = tmp
    }
    if (
      this.lastEmitted !== null &&
      next.length > 1 &&
      next[0] === this.lastEmitted
    ) {
      const swapIdx = 1 + Math.floor(this.rand() * (next.length - 1))
      const tmp = next[0]!
      next[0] = next[swapIdx]!
      next[swapIdx] = tmp
    }
    this.bag = next
  }

  draw(): T {
    if (this.bag.length === 0) {
      this.refill()
    }
    const item = this.bag.shift()!
    this.lastEmitted = item
    return item
  }

  getLastEmitted(): T | null {
    return this.lastEmitted
  }
}

export function sampleShuffleDwellMs(random: () => number): number {
  const u = clamp(random(), 0, 1)
  return Math.round(
    SHUFFLE_DWELL_MIN_MS + u * (SHUFFLE_DWELL_MAX_MS - SHUFFLE_DWELL_MIN_MS),
  )
}

function defaultRevokeObjectURL(url: string): void {
  try {
    if (
      typeof URL !== 'undefined' &&
      typeof URL.revokeObjectURL === 'function'
    ) {
      URL.revokeObjectURL(url)
    }
  } catch {
    // Ignore revoke errors in non-browser runtimes.
  }
}

function areSettingsEqual(
  a: WindowEnvironmentSettings,
  b: WindowEnvironmentSettings,
): boolean {
  return (
    a.timeMode === b.timeMode &&
    a.weatherMode === b.weatherMode &&
    a.rainEnabled === b.rainEnabled &&
    a.backdropSource === b.backdropSource &&
    a.backdropPresetId === b.backdropPresetId &&
    a.qualityTier === b.qualityTier &&
    a.themeTintStrength === b.themeTintStrength &&
    a.dayLuminanceCeiling === b.dayLuminanceCeiling &&
    a.glassClarity === b.glassClarity &&
    a.foregroundDensity === b.foregroundDensity &&
    a.hideAwayWhenEmpty === b.hideAwayWhenEmpty
  )
}

export function createWindowEnvironmentStore(
  options: WindowEnvironmentStoreOptions = {},
): WindowEnvironmentStore {
  const storage = options.storage
  const nowFn = options.now ?? (() => Date.now())
  const randFn =
    options.random ??
    (options.seed !== undefined
      ? createXorShift(options.seed)
      : () => Math.random())
  const revokeUrl = options.revokeObjectURL ?? defaultRevokeObjectURL

  let settings = readPersistedWindowEnvironmentSettings(storage)
  // Runtime custom image URLs do not survive reloads; normalize stale 'custom' preset back to 'city'.
  // The standalone rain-layer toggle has been unified into the Rain/Clear weather axis, so normalize
  // legacy persisted `rainEnabled: false` back to `true` on hydration.
  if (settings.backdropPresetId === 'custom' || !settings.rainEnabled) {
    settings = {
      ...settings,
      backdropPresetId:
        settings.backdropPresetId === 'custom'
          ? 'city'
          : settings.backdropPresetId,
      rainEnabled: true,
    }
  }
  let lastCuratedPresetId: 'city' = 'city'
  let media: WindowEnvironmentCustomMedia = { ...EMPTY_CUSTOM_MEDIA }
  let ownsCustomImageUrl = false
  let ownsCustomVideoUrl = false

  let realWeatherFeed: RealWeatherFeedSnapshot | null =
    options.initialRealWeatherFeed ?? null
  let hidden = typeof document !== 'undefined' ? Boolean(document.hidden) : false
  let disposed = false
  let lastClockMs = nowFn()

  // Initial time shuffle starts aligned with wall clock; initial weather shuffle ALWAYS starts on 'rain'
  const initWallPhase = resolveRealTimePhase(lastClockMs)
  const timePhaseBag = new NoRepeatShuffleBag<RainTimePhase>(
    TIME_PHASE_SHUFFLE_ITEMS,
    randFn,
    initWallPhase,
  )
  const weatherBag = new NoRepeatShuffleBag<RainWeatherKind>(
    WEATHER_SHUFFLE_ITEMS,
    randFn,
    'rain',
  )

  const initTimeDwell = sampleShuffleDwellMs(randFn)
  let timePhaseShuffle: ShuffleAxisState<RainTimePhase> = {
    current: initWallPhase,
    remainingDwellMs: initTimeDwell,
    totalDwellMs: initTimeDwell,
  }
  let timeShuffle: ShuffleAxisState<RainTimeOfDay> = {
    current: timeOfDayForPhase(initWallPhase),
    remainingDwellMs: initTimeDwell,
    totalDwellMs: initTimeDwell,
  }

  const initWeatherDwell = sampleShuffleDwellMs(randFn)
  let weatherShuffle: ShuffleAxisState<RainWeatherKind> = {
    current: 'rain',
    remainingDwellMs: initWeatherDwell,
    totalDwellMs: initWeatherDwell,
  }

  const listeners = new Set<() => void>()

  const buildState = (nowMs: number): WindowEnvironmentState => {
    const realEval = evaluateRealWeatherFeed(realWeatherFeed, nowMs)

    let resolvedTimePhase: RainTimePhase
    let resolvedTime: RainTimeOfDay
    if (
      settings.timeMode === 'morning' ||
      settings.timeMode === 'noon' ||
      settings.timeMode === 'evening' ||
      settings.timeMode === 'night'
    ) {
      resolvedTimePhase = settings.timeMode
      resolvedTime = timeOfDayForPhase(resolvedTimePhase)
    } else if (settings.timeMode === 'day') {
      resolvedTimePhase = 'noon'
      resolvedTime = 'day'
    } else if (settings.timeMode === 'shuffle') {
      resolvedTimePhase = timePhaseShuffle.current
      resolvedTime = timeOfDayForPhase(resolvedTimePhase)
    } else {
      resolvedTimePhase = resolveRealTimePhase(nowMs)
      resolvedTime = resolveRealTimeOfDay(nowMs)
    }

    let resolvedWeather: RainWeatherKind
    let realWeatherFallbackActive = false
    if (settings.weatherMode === 'rain' || settings.weatherMode === 'clear') {
      resolvedWeather = settings.weatherMode
    } else if (settings.weatherMode === 'real') {
      if (realEval.available && realEval.resolvedWeather) {
        resolvedWeather = realEval.resolvedWeather
      } else {
        resolvedWeather = weatherShuffle.current
        realWeatherFallbackActive = true
      }
    } else {
      resolvedWeather = weatherShuffle.current
    }

    const effectiveRainActive =
      settings.rainEnabled && resolvedWeather === 'rain'

    return Object.freeze({
      settings: Object.freeze({ ...settings }),
      media: Object.freeze({ ...media }),
      resolvedTime,
      resolvedTimePhase,
      resolvedWeather,
      effectiveRainActive,
      realWeatherFeed,
      realWeatherEvaluation: Object.freeze(realEval),
      realWeatherFallbackActive,
      hidden,
      timeShuffle: Object.freeze({ ...timeShuffle }),
      timePhaseShuffle: Object.freeze({ ...timePhaseShuffle }),
      weatherShuffle: Object.freeze({ ...weatherShuffle }),
    })
  }

  let currentState = buildState(lastClockMs)

  const emit = (nowMs: number): void => {
    currentState = buildState(nowMs)
    for (const listener of [...listeners]) {
      listener()
    }
  }

  const advanceAxis = <T extends string>(
    axis: ShuffleAxisState<T>,
    bag: NoRepeatShuffleBag<T>,
    dtMs: number,
  ): ShuffleAxisState<T> => {
    let cur = axis.current
    let remaining = axis.remainingDwellMs - dtMs
    let total = axis.totalDwellMs
    while (remaining <= 0) {
      cur = bag.draw()
      total = sampleShuffleDwellMs(randFn)
      remaining += total
    }
    return {
      current: cur,
      remainingDwellMs: remaining,
      totalDwellMs: total,
    }
  }

  const advanceVisibleDwells = (dtMs: number, nowMs: number): boolean => {
    if (hidden || !Number.isFinite(dtMs) || dtMs <= 0) return false
    const realEval = evaluateRealWeatherFeed(realWeatherFeed, nowMs)
    const timeShuffleActive = settings.timeMode === 'shuffle'
    const weatherShuffleActive =
      settings.weatherMode === 'shuffle' ||
      (settings.weatherMode === 'real' && !realEval.available)

    let changed = false
    if (timeShuffleActive) {
      timePhaseShuffle = advanceAxis(timePhaseShuffle, timePhaseBag, dtMs)
      timeShuffle = {
        current: timeOfDayForPhase(timePhaseShuffle.current),
        remainingDwellMs: timePhaseShuffle.remainingDwellMs,
        totalDwellMs: timePhaseShuffle.totalDwellMs,
      }
      changed = true
    }
    if (weatherShuffleActive) {
      weatherShuffle = advanceAxis(weatherShuffle, weatherBag, dtMs)
      changed = true
    }
    return changed
  }

  const commitSettings = (rawNext: WindowEnvironmentSettings): void => {
    let next = rawNext
    if (next.backdropPresetId === 'city') {
      lastCuratedPresetId = 'city'
    } else if (
      next.backdropPresetId === 'custom' &&
      media.customImageUrl === null
    ) {
      next = { ...next, backdropPresetId: lastCuratedPresetId }
    }
    if (areSettingsEqual(settings, next)) return
    settings = next
    writePersistedWindowEnvironmentSettings(settings, storage)
    emit(nowFn())
  }

  const stateObservable: HostObservable<WindowEnvironmentState> = {
    getSnapshot: () => currentState,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  const setCustomImageInternal = (
    url: string | null,
    name: string | null = null,
    opts?: CustomMediaSetOptions,
  ): void => {
    const normalizedUrl =
      typeof url === 'string' && url.trim().length > 0 ? url.trim() : null
    const normalizedName =
      normalizedUrl !== null && typeof name === 'string' && name.trim().length > 0
        ? name.trim()
        : null

    if (
      media.customImageUrl &&
      ownsCustomImageUrl &&
      media.customImageUrl !== normalizedUrl
    ) {
      revokeUrl(media.customImageUrl)
    }

    ownsCustomImageUrl =
      normalizedUrl !== null &&
      (opts?.ownsObjectUrl !== undefined
        ? opts.ownsObjectUrl
        : normalizedUrl.startsWith('blob:'))

    media = {
      ...media,
      customImageUrl: normalizedUrl,
      customImageName: normalizedName,
    }

    if (normalizedUrl !== null && opts?.activate) {
      const next = sanitizeWindowEnvironmentSettings(
        {
          ...settings,
          backdropSource: 'image',
          backdropPresetId: 'custom',
        },
        settings,
      )
      settings = next
      writePersistedWindowEnvironmentSettings(settings, storage)
    } else if (
      normalizedUrl === null &&
      settings.backdropPresetId === 'custom'
    ) {
      settings = {
        ...settings,
        backdropPresetId: lastCuratedPresetId,
      }
      writePersistedWindowEnvironmentSettings(settings, storage)
    }

    emit(nowFn())
  }

  const setCustomVideoInternal = (
    url: string | null,
    name: string | null = null,
    opts?: CustomMediaSetOptions,
  ): void => {
    const normalizedUrl =
      typeof url === 'string' && url.trim().length > 0 ? url.trim() : null
    const normalizedName =
      normalizedUrl !== null && typeof name === 'string' && name.trim().length > 0
        ? name.trim()
        : null

    if (
      media.customVideoUrl &&
      ownsCustomVideoUrl &&
      media.customVideoUrl !== normalizedUrl
    ) {
      revokeUrl(media.customVideoUrl)
    }

    ownsCustomVideoUrl =
      normalizedUrl !== null &&
      (opts?.ownsObjectUrl !== undefined
        ? opts.ownsObjectUrl
        : normalizedUrl.startsWith('blob:'))

    media = {
      ...media,
      customVideoUrl: normalizedUrl,
      customVideoName: normalizedName,
    }

    if (normalizedUrl !== null && opts?.activate) {
      const next = sanitizeWindowEnvironmentSettings(
        {
          ...settings,
          backdropSource: 'video',
        },
        settings,
      )
      settings = next
      writePersistedWindowEnvironmentSettings(settings, storage)
    }

    emit(nowFn())
  }

  const setHiddenInternal = (nextHidden: boolean, nowMs?: number): void => {
    const flag = Boolean(nextHidden)
    const ts = nowMs ?? nowFn()
    if (flag === hidden) {
      if (!hidden) {
        const dt = Math.max(0, ts - lastClockMs)
        lastClockMs = ts
        if (advanceVisibleDwells(dt, ts)) emit(ts)
      }
      return
    }
    if (flag) {
      // Freeze countdown at the exact moment document transitions to hidden
      const dt = Math.max(0, ts - lastClockMs)
      advanceVisibleDwells(dt, ts)
      hidden = true
      lastClockMs = ts
    } else {
      // Discard all elapsed time spent hidden; resume cleanly from frozen remainingDwellMs
      hidden = false
      lastClockMs = ts
    }
    emit(ts)
  }

  const handleDocumentVisibilityChange = (): void => {
    if (disposed || typeof document === 'undefined') return
    setHiddenInternal(Boolean(document.hidden))
  }

  const boundDocument =
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function' &&
    typeof document.removeEventListener === 'function'
      ? document
      : null
  if (boundDocument) {
    boundDocument.addEventListener(
      'visibilitychange',
      handleDocumentVisibilityChange,
    )
  }

  return {
    state: stateObservable,
    getState: () => currentState,

    updateSettings(patch) {
      const next = sanitizeWindowEnvironmentSettings(
        { ...settings, ...patch },
        settings,
      )
      commitSettings(next)
    },

    resetSettings() {
      commitSettings({ ...DEFAULT_WINDOW_ENVIRONMENT_SETTINGS })
    },

    setTimeMode(mode) {
      const next = sanitizeWindowEnvironmentSettings(
        { ...settings, timeMode: mode },
        settings,
      )
      commitSettings(next)
    },

    setWeatherMode(mode) {
      const next = sanitizeWindowEnvironmentSettings(
        { ...settings, weatherMode: mode },
        settings,
      )
      commitSettings(next)
    },

    setRainEnabled(enabled) {
      const next = sanitizeWindowEnvironmentSettings(
        { ...settings, rainEnabled: Boolean(enabled) },
        settings,
      )
      commitSettings(next)
    },

    setBackdropSource(source) {
      const next = sanitizeWindowEnvironmentSettings(
        { ...settings, backdropSource: source },
        settings,
      )
      commitSettings(next)
    },

    setBackdropPresetId(presetId) {
      const next = sanitizeWindowEnvironmentSettings(
        { ...settings, backdropPresetId: presetId },
        settings,
      )
      commitSettings(next)
    },

    setQualityTier(tier) {
      const next = sanitizeWindowEnvironmentSettings(
        { ...settings, qualityTier: tier },
        settings,
      )
      commitSettings(next)
    },

    setThemeTintStrength(strength) {
      const next = sanitizeWindowEnvironmentSettings(
        { ...settings, themeTintStrength: strength },
        settings,
      )
      commitSettings(next)
    },

    setDayLuminanceCeiling(ceiling) {
      const next = sanitizeWindowEnvironmentSettings(
        { ...settings, dayLuminanceCeiling: ceiling },
        settings,
      )
      commitSettings(next)
    },

    setGlassClarity(clarity) {
      const next = sanitizeWindowEnvironmentSettings(
        { ...settings, glassClarity: clarity },
        settings,
      )
      commitSettings(next)
    },

    setForegroundDensity(density) {
      const next = sanitizeWindowEnvironmentSettings(
        { ...settings, foregroundDensity: density },
        settings,
      )
      commitSettings(next)
    },

    setHideAwayWhenEmpty(hide) {
      const next = sanitizeWindowEnvironmentSettings(
        { ...settings, hideAwayWhenEmpty: Boolean(hide) },
        settings,
      )
      commitSettings(next)
    },

    setCustomImage(url, name, opts) {
      setCustomImageInternal(url, name ?? null, opts)
    },

    clearCustomImage() {
      setCustomImageInternal(null, null)
    },

    setCustomVideo(url, name, opts) {
      setCustomVideoInternal(url, name ?? null, opts)
    },

    clearCustomVideo() {
      setCustomVideoInternal(null, null)
    },

    setRealWeatherFeed(feed, nowMs) {
      realWeatherFeed = feed ? { ...feed } : null
      const ts = nowMs ?? nowFn()
      lastClockMs = ts
      emit(ts)
    },

    setHidden(nextHidden, nowMs) {
      setHiddenInternal(nextHidden, nowMs)
    },

    advanceClock(dtMs, nowMs) {
      const safeDt = Number.isFinite(dtMs) && dtMs > 0 ? dtMs : 0
      const ts = nowMs ?? lastClockMs + safeDt
      lastClockMs = ts
      const dwellChanged = advanceVisibleDwells(safeDt, ts)
      const next = buildState(ts)
      const resolvedChanged =
        next.resolvedTime !== currentState.resolvedTime ||
        next.resolvedTimePhase !== currentState.resolvedTimePhase ||
        next.resolvedWeather !== currentState.resolvedWeather ||
        next.realWeatherEvaluation.available !==
          currentState.realWeatherEvaluation.available ||
        next.realWeatherEvaluation.reason !==
          currentState.realWeatherEvaluation.reason ||
        next.realWeatherFallbackActive !==
          currentState.realWeatherFallbackActive
      if (dwellChanged || resolvedChanged) {
        currentState = next
        for (const listener of [...listeners]) {
          listener()
        }
      }
    },

    syncClock(nowMs) {
      const ts = nowMs ?? nowFn()
      const dt = Math.max(0, ts - lastClockMs)
      lastClockMs = ts
      const dwellChanged = advanceVisibleDwells(dt, ts)
      const next = buildState(ts)
      const resolvedChanged =
        next.resolvedTime !== currentState.resolvedTime ||
        next.resolvedTimePhase !== currentState.resolvedTimePhase ||
        next.resolvedWeather !== currentState.resolvedWeather ||
        next.realWeatherEvaluation.available !==
          currentState.realWeatherEvaluation.available ||
        next.realWeatherEvaluation.reason !==
          currentState.realWeatherEvaluation.reason ||
        next.realWeatherFallbackActive !==
          currentState.realWeatherFallbackActive
      if (dwellChanged || resolvedChanged) {
        currentState = next
        for (const listener of [...listeners]) {
          listener()
        }
      }
    },

    rerollShuffle(axis = 'both', nowMs) {
      const ts = nowMs ?? nowFn()
      lastClockMs = ts
      if (axis === 'time' || axis === 'both') {
        const nextDwell = sampleShuffleDwellMs(randFn)
        const nextPhase = timePhaseBag.draw()
        timePhaseShuffle = {
          current: nextPhase,
          remainingDwellMs: nextDwell,
          totalDwellMs: nextDwell,
        }
        timeShuffle = {
          current: timeOfDayForPhase(nextPhase),
          remainingDwellMs: nextDwell,
          totalDwellMs: nextDwell,
        }
      }
      if (axis === 'weather' || axis === 'both') {
        const nextDwell = sampleShuffleDwellMs(randFn)
        weatherShuffle = {
          current: weatherBag.draw(),
          remainingDwellMs: nextDwell,
          totalDwellMs: nextDwell,
        }
      }
      emit(ts)
    },

    dispose() {
      if (disposed) return
      disposed = true
      if (boundDocument) {
        boundDocument.removeEventListener(
          'visibilitychange',
          handleDocumentVisibilityChange,
        )
      }
      if (media.customImageUrl && ownsCustomImageUrl) {
        revokeUrl(media.customImageUrl)
      }
      if (media.customVideoUrl && ownsCustomVideoUrl) {
        revokeUrl(media.customVideoUrl)
      }
      ownsCustomImageUrl = false
      ownsCustomVideoUrl = false
      media = { ...EMPTY_CUSTOM_MEDIA }
      listeners.clear()
    },
  }
}

let defaultWindowEnvironmentStore: WindowEnvironmentStore | null = null

export function getDefaultWindowEnvironmentStore(): WindowEnvironmentStore {
  if (defaultWindowEnvironmentStore === null) {
    defaultWindowEnvironmentStore = createWindowEnvironmentStore()
  }
  return defaultWindowEnvironmentStore
}

export function resetDefaultWindowEnvironmentStoreForTest(): void {
  if (defaultWindowEnvironmentStore !== null) {
    defaultWindowEnvironmentStore.dispose()
    defaultWindowEnvironmentStore = null
  }
}

const WindowEnvironmentContext = createContext<WindowEnvironmentStore | null>(
  null,
)

export interface WindowEnvironmentProviderProps {
  readonly store: WindowEnvironmentStore
  readonly children?: ReactNode
}

/**
 * Provides a plugin-scoped or view-scoped `WindowEnvironmentStore` to all descendant
 * Home Rain Window components (`ApsisRainGlassCanvas`, `ApsisWindowEnvironmentPopover`,
 * `useWindowEnvironment`) so plugin teardown can cleanly dispose object URLs & listeners.
 */
export function WindowEnvironmentProvider({
  store,
  children,
}: WindowEnvironmentProviderProps): ReactNode {
  return createElement(
    WindowEnvironmentContext.Provider,
    { value: store },
    children,
  )
}

/**
 * Resolves the active `WindowEnvironmentStore` in priority order:
 * explicit store prop -> nearest `WindowEnvironmentProvider` -> package singleton store.
 */
export function useWindowEnvironmentStore(
  explicitStore?: WindowEnvironmentStore,
): WindowEnvironmentStore {
  const contextStore = useContext(WindowEnvironmentContext)
  return explicitStore ?? contextStore ?? getDefaultWindowEnvironmentStore()
}

/**
 * React 18 hook subscribing to a `WindowEnvironmentStore`
 * (explicit store -> `WindowEnvironmentProvider` context -> shared singleton store).
 */
export function useWindowEnvironment(
  store?: WindowEnvironmentStore,
): WindowEnvironmentState {
  const target = useWindowEnvironmentStore(store)
  return useSyncExternalStore(
    target.state.subscribe,
    target.state.getSnapshot,
    target.state.getSnapshot,
  )
}
