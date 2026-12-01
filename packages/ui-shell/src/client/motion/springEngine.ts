import { useSyncExternalStore } from 'react'
import type { StorageLike } from '../shell/layout-store.js'

export type SpringPresetName = 'snappy' | 'smooth' | 'gentle'

export type SpringDampingRegime = 'underdamped' | 'critically-damped' | 'overdamped'

export type MotionLevel = 'standard' | 'subtle' | 'off'

export interface SpringConfig {
  /** Spring stiffness constant `k` (> 0). */
  readonly stiffness: number
  /** Damping coefficient `c` (> 0). */
  readonly damping: number
  /** Mass `m` (> 0, default 1). */
  readonly mass: number
  /** Initial velocity `v0` in normalized progress units/sec (default 0). */
  readonly initialVelocity?: number
  /** Settling displacement threshold around 1 (default 0.0012). */
  readonly restDelta?: number
  /** Settling velocity threshold in progress units/sec (default 0.008). */
  readonly restSpeed?: number
  /** Hard safety ceiling on settling search duration in seconds (default 2.5). */
  readonly maxDurationSec?: number
}

export interface SpringState {
  readonly value: number
  readonly velocity: number
}

export interface SpringSample {
  /** Elapsed time in seconds. */
  readonly timeSec: number
  /** Normalized timeline progress in [0, 1]. */
  readonly progress: number
  /** Displacement from 0 toward 1 (may slightly overshoot if underdamped). */
  readonly value: number
  /** Instantaneous velocity in progress units/sec. */
  readonly velocity: number
}

export interface SolvedSpring {
  readonly config: Readonly<Required<SpringConfig>>
  readonly regime: SpringDampingRegime
  readonly omega0: number
  readonly zeta: number
  readonly durationSec: number
  readonly durationMs: number
  readonly linearEasing: string
  readonly samples: readonly SpringSample[]
  evaluate(timeSec: number): SpringState
}

export interface FlipRectLike {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export interface FlipDelta {
  readonly dx: number
  readonly dy: number
  readonly scaleX: number
  readonly scaleY: number
  readonly isZero: boolean
  toTransform(options?: { readonly includeScale?: boolean }): string
}

export interface SpringSlotAnimateOptions {
  readonly preset?: SpringPresetName | SpringConfig
  readonly fill?: FillMode
  readonly delay?: number
  /** Optional explicit motion level override (defaults to current effective motion level). */
  readonly motionLevel?: MotionLevel
  /** Subtle-mode duration in ms (defaults to 140). */
  readonly subtleDurationMs?: number
}

export interface FlipSlotAnimateOptions extends SpringSlotAnimateOptions {
  readonly includeScale?: boolean
}

export const MOTION_LEVEL_STORAGE_KEY = 'apsis.ui-shell.motionLevel.v1'

const DEFAULT_REST_DELTA = 0.0012
const DEFAULT_REST_SPEED = 0.008
const DEFAULT_MAX_DURATION_SEC = 2.5
const DEFAULT_SAMPLE_COUNT = 36
const CRITICAL_DAMPING_EPSILON = 1e-4
const SUBTLE_FALLBACK_DURATION_MS = 140

/**
 * Clean-room physical spring presets aligned with `tokens.css` spring durations:
 * - `snappy`: crisp controls & left-rail FLIP indicator (~320ms)
 * - `smooth`: sliding session drawer & floating wing transitions (~440ms)
 * - `gentle`: top-level posture & window-sill elevation transitions (~560ms)
 */
export const SPRING_PRESETS: Readonly<Record<SpringPresetName, Readonly<SpringConfig>>> = Object.freeze({
  snappy: Object.freeze({ stiffness: 460, damping: 34, mass: 0.92 }),
  smooth: Object.freeze({ stiffness: 300, damping: 30, mass: 1.0 }),
  gentle: Object.freeze({ stiffness: 205, damping: 26, mass: 1.08 }),
})

// ---------------------------------------------------------------------------
// 1. Analytical 2nd-order damped harmonic oscillator solver
// ---------------------------------------------------------------------------

function normalizeSpringConfig(
  presetOrConfig: SpringPresetName | SpringConfig,
): Readonly<Required<SpringConfig>> {
  const raw = typeof presetOrConfig === 'string' ? SPRING_PRESETS[presetOrConfig] : presetOrConfig
  const stiffness = Number.isFinite(raw.stiffness) && raw.stiffness > 0 ? raw.stiffness : SPRING_PRESETS.snappy.stiffness
  const damping = Number.isFinite(raw.damping) && raw.damping > 0 ? raw.damping : SPRING_PRESETS.snappy.damping
  const mass = Number.isFinite(raw.mass) && raw.mass > 0 ? raw.mass : 1
  const initialVelocity = Number.isFinite(raw.initialVelocity) ? (raw.initialVelocity as number) : 0
  const restDelta = Number.isFinite(raw.restDelta) && (raw.restDelta as number) > 0
    ? (raw.restDelta as number)
    : DEFAULT_REST_DELTA
  const restSpeed = Number.isFinite(raw.restSpeed) && (raw.restSpeed as number) > 0
    ? (raw.restSpeed as number)
    : DEFAULT_REST_SPEED
  const maxDurationSec = Number.isFinite(raw.maxDurationSec) && (raw.maxDurationSec as number) > 0
    ? (raw.maxDurationSec as number)
    : DEFAULT_MAX_DURATION_SEC

  return {
    stiffness,
    damping,
    mass,
    initialVelocity,
    restDelta,
    restSpeed,
    maxDurationSec,
  }
}

export function classifyDampingRegime(zeta: number): SpringDampingRegime {
  if (Math.abs(zeta - 1) <= CRITICAL_DAMPING_EPSILON) {
    return 'critically-damped'
  }
  return zeta < 1 ? 'underdamped' : 'overdamped'
}

/**
 * Evaluates the closed-form analytical solution of `m * x'' + c * x' + k * (x - 1) = 0`
 * with `x(0) = 0`, `x'(0) = initialVelocity` across underdamped, critically-damped,
 * and overdamped regimes.
 */
export function evaluateSpring(
  presetOrConfig: SpringPresetName | SpringConfig,
  timeSec: number,
): SpringState {
  const cfg = normalizeSpringConfig(presetOrConfig)
  const t = Number.isFinite(timeSec) ? Math.max(0, timeSec) : 0
  if (t === 0) {
    return { value: 0, velocity: cfg.initialVelocity }
  }

  const omega0 = Math.sqrt(cfg.stiffness / cfg.mass)
  const zeta = cfg.damping / (2 * Math.sqrt(cfg.stiffness * cfg.mass))
  const v0 = cfg.initialVelocity
  const regime = classifyDampingRegime(zeta)

  // Let y(t) = x(t) - 1, so y(0) = -1 and y'(0) = v0.
  if (regime === 'underdamped') {
    const decay = Math.exp(-zeta * omega0 * t)
    const omegaD = omega0 * Math.sqrt(1 - zeta * zeta)
    const a = -1
    const b = (v0 - zeta * omega0) / omegaD
    const cosTerm = Math.cos(omegaD * t)
    const sinTerm = Math.sin(omegaD * t)
    const y = decay * (a * cosTerm + b * sinTerm)
    const dy =
      decay *
      ((omegaD * b - zeta * omega0 * a) * cosTerm -
        (omegaD * a + zeta * omega0 * b) * sinTerm)
    return { value: 1 + y, velocity: dy }
  }

  if (regime === 'critically-damped') {
    const decay = Math.exp(-omega0 * t)
    const a = -1
    const b = v0 - omega0
    const y = decay * (a + b * t)
    const dy = decay * (b - omega0 * (a + b * t))
    return { value: 1 + y, velocity: dy }
  }

  // Overdamped (zeta > 1)
  const s = omega0 * Math.sqrt(zeta * zeta - 1)
  const r1 = -zeta * omega0 + s
  const r2 = -zeta * omega0 - s
  const denom = r1 - r2
  const c1 = (v0 + r2) / denom
  const c2 = -1 - c1
  const e1 = Math.exp(r1 * t)
  const e2 = Math.exp(r2 * t)
  const y = c1 * e1 + c2 * e2
  const dy = c1 * r1 * e1 + c2 * r2 * e2
  return { value: 1 + y, velocity: dy }
}

function formatEasingStop(value: number): string {
  const fixed = value.toFixed(4)
  return fixed.replace(/\.?0+$/, '') || '0'
}

const solvedSpringCache = new Map<string, SolvedSpring>()

function buildSpringCacheKey(cfg: Readonly<Required<SpringConfig>>, sampleCount: number): string {
  return [
    cfg.stiffness,
    cfg.damping,
    cfg.mass,
    cfg.initialVelocity,
    cfg.restDelta,
    cfg.restSpeed,
    cfg.maxDurationSec,
    sampleCount,
  ].join('|')
}

/**
 * Solves a spring to its analytical settling duration, samples keyframes, and generates
 * a CSS `linear(...)` easing string (cached per configuration).
 */
export function solveSpring(
  presetOrConfig: SpringPresetName | SpringConfig = 'snappy',
  sampleCount: number = DEFAULT_SAMPLE_COUNT,
): SolvedSpring {
  const cfg = normalizeSpringConfig(presetOrConfig)
  const steps = Math.max(4, Math.min(120, Math.round(sampleCount)))
  const cacheKey = buildSpringCacheKey(cfg, steps)
  const cached = solvedSpringCache.get(cacheKey)
  if (cached) return cached

  const omega0 = Math.sqrt(cfg.stiffness / cfg.mass)
  const zeta = cfg.damping / (2 * Math.sqrt(cfg.stiffness * cfg.mass))
  const regime = classifyDampingRegime(zeta)
  const evalAt = (t: number): SpringState => evaluateSpring(cfg, t)

  // Locate settling time by scanning in 1/240s increments and requiring sustained rest
  // across a short confirmation window (prevents false early settle at an overshoot crossing).
  const dt = 1 / 240
  const confirmSteps = 4
  let settledCount = 0
  let durationSec = cfg.maxDurationSec
  for (let t = dt; t <= cfg.maxDurationSec; t += dt) {
    const state = evalAt(t)
    if (
      Math.abs(1 - state.value) <= cfg.restDelta &&
      Math.abs(state.velocity) <= cfg.restSpeed
    ) {
      settledCount += 1
      if (settledCount >= confirmSteps) {
        durationSec = Math.max(0.06, t - (confirmSteps - 1) * dt)
        break
      }
    } else {
      settledCount = 0
    }
  }

  const samples: SpringSample[] = []
  const linearStops: string[] = []
  for (let i = 0; i <= steps; i += 1) {
    const progress = i / steps
    const timeSec = durationSec * progress
    const rawState = evalAt(timeSec)
    const value = i === 0 ? 0 : i === steps ? 1 : rawState.value
    const velocity = i === steps ? 0 : rawState.velocity
    samples.push({ timeSec, progress, value, velocity })
    linearStops.push(formatEasingStop(value))
  }

  const solved: SolvedSpring = {
    config: cfg,
    regime,
    omega0,
    zeta,
    durationSec,
    durationMs: Math.max(16, Math.round(durationSec * 1000)),
    linearEasing: `linear(${linearStops.join(', ')})`,
    samples,
    evaluate: evalAt,
  }

  if (solvedSpringCache.size > 128) {
    const firstKey = solvedSpringCache.keys().next().value
    if (firstKey !== undefined) {
      solvedSpringCache.delete(firstKey)
    }
  }
  solvedSpringCache.set(cacheKey, solved)
  return solved
}

/**
 * Generates CSS `linear(...)` easing string for a spring preset or custom config.
 */
export function buildSpringLinearEasing(
  presetOrConfig: SpringPresetName | SpringConfig = 'snappy',
  sampleCount: number = DEFAULT_SAMPLE_COUNT,
): string {
  return solveSpring(presetOrConfig, sampleCount).linearEasing
}

/**
 * Samples scalar interpolated keyframes along a solved spring curve.
 */
export function sampleSpringValues(
  from: number,
  to: number,
  presetOrConfig: SpringPresetName | SpringConfig = 'snappy',
  sampleCount: number = DEFAULT_SAMPLE_COUNT,
): readonly { readonly offset: number; readonly value: number }[] {
  const solved = solveSpring(presetOrConfig, sampleCount)
  const delta = to - from
  return solved.samples.map(sample => ({
    offset: sample.progress,
    value: from + delta * sample.value,
  }))
}

/**
 * Samples WAAPI-ready `Keyframe[]` by projecting each spring sample through a caller mapper.
 */
export function sampleSpringKeyframes(
  presetOrConfig: SpringPresetName | SpringConfig,
  buildFrame: (value: number, progress: number) => Keyframe,
  sampleCount: number = DEFAULT_SAMPLE_COUNT,
): Keyframe[] {
  const solved = solveSpring(presetOrConfig, sampleCount)
  return solved.samples.map(sample => ({
    offset: sample.progress,
    ...buildFrame(sample.value, sample.progress),
  }))
}

// ---------------------------------------------------------------------------
// 2. Global motion level store (`standard` / `subtle` / `off`) + reduced motion
// ---------------------------------------------------------------------------

function isValidMotionLevel(value: unknown): value is MotionLevel {
  return value === 'standard' || value === 'subtle' || value === 'off'
}

export function readPersistedMotionLevel(storage?: StorageLike | null): MotionLevel {
  const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!target) return 'standard'
  try {
    const raw = target.getItem(MOTION_LEVEL_STORAGE_KEY)
    return isValidMotionLevel(raw) ? raw : 'standard'
  } catch {
    return 'standard'
  }
}

export function writePersistedMotionLevel(
  level: MotionLevel,
  storage?: StorageLike | null,
): void {
  const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!target) return
  try {
    target.setItem(MOTION_LEVEL_STORAGE_KEY, level)
  } catch {
    // Ignore storage quota or restricted-mode errors.
  }
}

export function readSystemPrefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

/**
 * Pure resolution combining user preference and OS `(prefers-reduced-motion: reduce)`.
 * When reduced motion is requested by the OS, spring displacements automatically converge to `'off'`.
 */
export function resolveEffectiveMotionLevel(
  preferred: MotionLevel,
  prefersReducedMotion: boolean,
): MotionLevel {
  if (preferred === 'off' || prefersReducedMotion) {
    return 'off'
  }
  return preferred
}

let motionLevelInitialized = false
let currentPreferredMotionLevel: MotionLevel = 'standard'
const motionListeners = new Set<() => void>()
let mediaQueryCleanup: (() => void) | null = null

function ensureMotionLevelInitialized(): void {
  if (motionLevelInitialized) return
  motionLevelInitialized = true
  currentPreferredMotionLevel = readPersistedMotionLevel()
}

function emitMotionLevelChange(): void {
  for (const listener of [...motionListeners]) {
    listener()
  }
}

function attachMediaQueryIfNeeded(): void {
  if (mediaQueryCleanup !== null) return
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
  try {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = (): void => {
      emitMotionLevelChange()
    }
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange)
      mediaQueryCleanup = () => {
        mq.removeEventListener('change', onChange)
      }
    }
  } catch {
    // Ignore matchMedia errors in headless / mocked environments.
  }
}

function detachMediaQueryIfUnused(): void {
  if (motionListeners.size > 0 || mediaQueryCleanup === null) return
  mediaQueryCleanup()
  mediaQueryCleanup = null
}

/** Returns the user's configured motion level (`standard` | `subtle` | `off`). */
export function getMotionLevel(): MotionLevel {
  ensureMotionLevelInitialized()
  return currentPreferredMotionLevel
}

/** Returns the effective runtime motion level after converging with `prefers-reduced-motion`. */
export function getEffectiveMotionLevel(): MotionLevel {
  return resolveEffectiveMotionLevel(getMotionLevel(), readSystemPrefersReducedMotion())
}

/** Updates and persists the global motion level, notifying all subscribers. */
export function setMotionLevel(level: MotionLevel, storage?: StorageLike | null): void {
  if (!isValidMotionLevel(level)) return
  ensureMotionLevelInitialized()
  writePersistedMotionLevel(level, storage)
  if (currentPreferredMotionLevel === level) return
  currentPreferredMotionLevel = level
  emitMotionLevelChange()
}

/** Subscribes to both user motion-level updates and OS reduced-motion media changes. */
export function subscribeMotionLevel(listener: () => void): () => void {
  ensureMotionLevelInitialized()
  motionListeners.add(listener)
  attachMediaQueryIfNeeded()
  return () => {
    motionListeners.delete(listener)
    detachMediaQueryIfUnused()
  }
}

/** React hook returning the live effective motion level (`standard` | `subtle` | `off`). */
export function useEffectiveMotionLevel(): MotionLevel {
  return useSyncExternalStore(
    subscribeMotionLevel,
    getEffectiveMotionLevel,
    () => 'standard',
  )
}

/** Resets global motion-level state for deterministic unit tests. */
export function resetMotionLevelForTest(initialLevel?: MotionLevel): void {
  if (mediaQueryCleanup !== null) {
    mediaQueryCleanup()
    mediaQueryCleanup = null
  }
  motionListeners.clear()
  if (initialLevel !== undefined) {
    motionLevelInitialized = true
    currentPreferredMotionLevel = initialLevel
  } else {
    motionLevelInitialized = false
    currentPreferredMotionLevel = 'standard'
  }
}

// ---------------------------------------------------------------------------
// 3. Interruptible WAAPI slot animations & FLIP measurement
// ---------------------------------------------------------------------------

const slotAnimationsByElement = new WeakMap<Element, Map<string, Animation>>()

function getElementSlotMap(el: Element): Map<string, Animation> {
  let map = slotAnimationsByElement.get(el)
  if (!map) {
    map = new Map<string, Animation>()
    slotAnimationsByElement.set(el, map)
  }
  return map
}

function safelyCommitAndCancel(anim: Animation): void {
  try {
    if (typeof anim.commitStyles === 'function') {
      anim.commitStyles()
    }
  } catch {
    // Detached elements or jsdom stubs may not support commitStyles; safe to ignore.
  }
  try {
    anim.cancel()
  } catch {
    // Ignore already-cancelled animations.
  }
}

/**
 * Cancels one or all tracked slot animations on `el`.
 */
export function cancelSpringSlot(el: Element | null | undefined, slotKey?: string): void {
  if (!el) return
  const map = slotAnimationsByElement.get(el)
  if (!map) return
  if (slotKey !== undefined) {
    const existing = map.get(slotKey)
    if (existing) {
      map.delete(slotKey)
      safelyCommitAndCancel(existing)
    }
    return
  }
  for (const [, anim] of [...map.entries()]) {
    safelyCommitAndCancel(anim)
  }
  map.clear()
}

/**
 * Runs an interruptible WAAPI spring animation bound to `(el, slotKey)`.
 * Calling `animateSpringSlot` again with the same `slotKey` while an animation is
 * in flight commits its current mid-flight visual state and cancels only that slot
 * before seamlessly handing over to the new spring without frame jumps.
 */
export function animateSpringSlot(
  el: Element | null | undefined,
  slotKey: string,
  keyframes: Keyframe[] | PropertyIndexedKeyframes,
  presetOrOptions: SpringPresetName | SpringConfig | SpringSlotAnimateOptions = 'snappy',
): Animation | null {
  if (!el) return null

  const opts: SpringSlotAnimateOptions =
    typeof presetOrOptions === 'string' || 'stiffness' in presetOrOptions
      ? { preset: presetOrOptions }
      : presetOrOptions

  const effectiveLevel = opts.motionLevel ?? getEffectiveMotionLevel()
  const slotMap = getElementSlotMap(el)
  const previous = slotMap.get(slotKey)
  if (previous) {
    slotMap.delete(slotKey)
    safelyCommitAndCancel(previous)
  }

  if (effectiveLevel === 'off' || typeof el.animate !== 'function') {
    return null
  }

  let timing: KeyframeAnimationOptions
  if (effectiveLevel === 'subtle') {
    timing = {
      duration: opts.subtleDurationMs ?? SUBTLE_FALLBACK_DURATION_MS,
      easing: 'ease-out',
      fill: opts.fill ?? 'none',
      ...(opts.delay !== undefined ? { delay: opts.delay } : {}),
    }
  } else {
    const solved = solveSpring(opts.preset ?? 'snappy')
    timing = {
      duration: solved.durationMs,
      easing: solved.linearEasing,
      fill: opts.fill ?? 'none',
      ...(opts.delay !== undefined ? { delay: opts.delay } : {}),
    }
  }

  let anim: Animation
  try {
    anim = el.animate(keyframes, timing)
  } catch {
    return null
  }

  slotMap.set(slotKey, anim)
  const cleanup = (): void => {
    if (slotMap.get(slotKey) === anim) {
      slotMap.delete(slotKey)
    }
  }
  if (typeof anim.addEventListener === 'function') {
    anim.addEventListener('finish', cleanup, { once: true })
    anim.addEventListener('cancel', cleanup, { once: true })
  } else if (anim.finished && typeof anim.finished.then === 'function') {
    void anim.finished.then(cleanup, cleanup)
  }

  return anim
}

/**
 * Pure FLIP geometry measurement: computes the inverse transform delta needed to
 * place an element's new layout rect (`toRect`) visually back at `fromRect`.
 */
export function measureFlipDelta(fromRect: FlipRectLike, toRect: FlipRectLike): FlipDelta {
  const dx = fromRect.left - toRect.left
  const dy = fromRect.top - toRect.top
  const scaleX = toRect.width > 0 && fromRect.width > 0 ? fromRect.width / toRect.width : 1
  const scaleY = toRect.height > 0 && fromRect.height > 0 ? fromRect.height / toRect.height : 1

  const isZero =
    Math.abs(dx) < 0.5 &&
    Math.abs(dy) < 0.5 &&
    Math.abs(scaleX - 1) < 0.005 &&
    Math.abs(scaleY - 1) < 0.005

  return {
    dx,
    dy,
    scaleX,
    scaleY,
    isZero,
    toTransform(options?: { readonly includeScale?: boolean }): string {
      const translate = `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)`
      if (options?.includeScale && (Math.abs(scaleX - 1) >= 0.005 || Math.abs(scaleY - 1) >= 0.005)) {
        return `${translate} scale(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)})`
      }
      return translate
    },
  }
}

/**
 * Convenience FLIP spring helper: animates `el` from `fromRect` to `toRect` on `slotKey`.
 */
export function animateFlipSlot(
  el: Element | null | undefined,
  slotKey: string,
  fromRect: FlipRectLike,
  toRect: FlipRectLike,
  presetOrOptions: SpringPresetName | SpringConfig | FlipSlotAnimateOptions = 'snappy',
): Animation | null {
  const htmlEl = el as HTMLElement | null | undefined
  const clearInlineTransform = (): void => {
    if (htmlEl && htmlEl.style) {
      htmlEl.style.transform = ''
    }
  }

  const delta = measureFlipDelta(fromRect, toRect)
  if (delta.isZero) {
    cancelSpringSlot(el, slotKey)
    clearInlineTransform()
    return null
  }
  const includeScale =
    typeof presetOrOptions === 'object' &&
    !('stiffness' in presetOrOptions) &&
    Boolean(presetOrOptions.includeScale)
  const fromTransform = delta.toTransform({ includeScale })
  const anim = animateSpringSlot(
    el,
    slotKey,
    [{ transform: fromTransform }, { transform: 'translate3d(0, 0, 0)' }],
    presetOrOptions,
  )
  // Prevent any prior interrupted `commitStyles()` inline transform from sticking after FLIP settles.
  clearInlineTransform()
  if (anim) {
    if (typeof anim.addEventListener === 'function') {
      anim.addEventListener('finish', clearInlineTransform, { once: true })
      anim.addEventListener('cancel', clearInlineTransform, { once: true })
    } else if (anim.finished && typeof anim.finished.then === 'function') {
      void anim.finished.then(clearInlineTransform, clearInlineTransform)
    }
  }
  return anim
}
