/*
 * Imperative lifecycle controller binding WeatherEngine, RainSimulation, RainRenderer,
 * and UnifiedBackdropProvider to a dynamically created <canvas> element.
 *
 * Guarantees:
 * - Zero pause on window blur (dual-monitor rain window rule)
 * - Clean pause on document.hidden (rAF, video, and optional shuffle-clock callback)
 * - Auto-downgrade to 'static' on software WebGL, prefers-reduced-motion, motionLevel === 'off',
 *   or low battery (!charging && level <= 0.20)
 * - 2s auto-benchmark downgrade (high -> low -> static) when quality is 'auto'
 * - StrictMode-safe destroy(): detaches listeners BEFORE calling renderer.destroy() + loseContext()
 */
import type { MotionLevel } from '../../motion/springEngine.js'
import { DEFAULT_BACKDROP_BASE_URL } from './backdrop.js'
import { generateStartupSeed } from './noise.js'
import { RainRenderer } from './renderer.js'
import {
  FIXED_CONSTANTS,
  MAX_ERASE_QUEUE,
  MAX_MICRO_QUEUE,
  MAX_TRAIL_QUEUE,
  RainSimulation,
} from './simulation.js'
import { findThemeRoot, readThemeBackdropTokens } from './tokens.js'
import type {
  BackdropEnvironmentState,
  BackdropPresetId,
  BackdropSourceKind,
  MutableRainSimParams,
  QualityPreference,
  RainCleanZoneRect,
  RainPerfSnapshot,
  RainQualityTier,
  RainRenderToggles,
  RainTimeOfDay,
  RainTimePhase,
  RainWeatherKind,
} from './types.js'
import { WeatherEngine } from './weather.js'

interface BatteryManagerLike extends EventTarget {
  readonly charging: boolean
  readonly level: number
}

interface NavigatorWithBattery extends Navigator {
  getBattery?: () => Promise<BatteryManagerLike>
}

export type RainAmbientMode = 'home' | 'focus'

export interface RainEngineControllerConfig {
  readonly hostEl?: HTMLElement | null
  readonly timeOfDay?: RainTimeOfDay
  readonly timePhase?: RainTimePhase
  readonly weatherKind?: RainWeatherKind
  readonly rainEnabled?: boolean
  readonly backdropSource?: BackdropSourceKind
  readonly backdropPresetId?: BackdropPresetId
  readonly backdropBaseUrl?: string
  readonly customImageUrl?: string | null
  readonly customVideoUrl?: string | null
  readonly qualityPreference?: QualityPreference
  readonly themeTintStrength?: number
  readonly dayLuminanceCeiling?: number
  readonly glassClarity?: number
  readonly prefersReducedMotion?: boolean
  readonly motionLevel?: MotionLevel
  readonly parallaxEnabled?: boolean
  readonly streaksEnabled?: boolean
  readonly dispersionEnabled?: boolean
  readonly boostBg?: boolean
  readonly seed?: number
  readonly cleanZoneSelector?: string
  /** Spatial presentation mode: `'home'` keeps full parallax rain; `'focus'` keeps rain live at full native FPS with gentle density, centered parallax rest, and reading-column drop clearance. Defaults to `'home'`. */
  readonly ambientMode?: RainAmbientMode
  /** When false, controller hibernates at 0fps (pauses rAF, video, and observers while keeping WebGL2 shaders/FBOs warm). Defaults to true. */
  readonly active?: boolean
  readonly onPerfSample?: (perf: RainPerfSnapshot) => void
  readonly onStatusChange?: (status: RainControllerStatus) => void
  readonly onVisibilityChange?: (hidden: boolean) => void
  readonly onContextLost?: () => void
  readonly onContextRestored?: () => void
}

export interface RainControllerStatus {
  readonly quality: RainQualityTier
  readonly qualityReason: string
  readonly backdropSource: BackdropSourceKind
  readonly resolvedBackdrop: BackdropSourceKind
  readonly rainEnabled: boolean
  readonly contextLost: boolean
  readonly active: boolean
}

const WEATHER_DYNAMIC_KEYS = [
  'rainRate',
  'topFeedRate',
  'maxR',
  'dropCharacter',
  'microDensity',
  'streakDensity',
  'fogRecoverySpeed',
  'gustLevel',
] as const

const DEFAULT_CLEAN_ZONE_SELECTOR = '[data-apsis-home-greeting="true"]'
const LOW_BATTERY_THRESHOLD = 0.2
const THEME_CROSSFADE_SEC = 1.8
const ENV_CROSSFADE_SEC = 2.4
const WEATHER_IMAGE_CROSSFADE_SEC = 1.6

function computeDayMix(
  timeOfDay: RainTimeOfDay,
  timePhase: RainTimePhase | undefined,
): number {
  if (timePhase === 'night') return 0.0
  if (timePhase === 'evening') return 0.22
  if (timePhase === 'morning') return 0.72
  if (timePhase === 'noon') return 1.0
  return timeOfDay === 'day' ? 1.0 : 0.0
}

export class RainEngineController {
  private readonly canvas: HTMLCanvasElement
  private readonly hostEl: HTMLElement | null
  private readonly renderer: RainRenderer
  private readonly weatherEngine: WeatherEngine
  private readonly sim: RainSimulation
  private readonly cleanZoneSelector: string

  private readonly onPerfSample?: (perf: RainPerfSnapshot) => void
  private readonly onStatusChange?: (status: RainControllerStatus) => void
  private readonly onVisibilityChange?: (hidden: boolean) => void
  private readonly onContextLost?: () => void
  private readonly onContextRestored?: () => void

  private seed: number
  private timeOfDay: RainTimeOfDay
  private timePhase: RainTimePhase | undefined
  private weatherKind: RainWeatherKind
  private rainEnabled: boolean
  private backdropSource: BackdropSourceKind
  private backdropPresetId: BackdropPresetId
  private backdropBaseUrl: string
  private customImageUrl: string | null
  private customVideoUrl: string | null
  private qualityPreference: QualityPreference
  private themeTintStrength: number
  private dayLuminanceCeiling: number
  private glassClarity: number
  private prefersReducedMotion: boolean
  private motionLevel: MotionLevel
  private isLowBattery = false

  private quality: RainQualityTier = 'high'
  private qualityReason = 'auto-high'
  private benchDowngradedTier: RainQualityTier | null = null
  private contextLost = false
  private active = true
  private ambientMode: RainAmbientMode = 'home'
  private dirtyResizeWhileHibernated = false
  private dirtyThemeWhileHibernated = false
  private dirtyQualityWhileHibernated = false
  private dirtyRainWarmupWhileHibernated = false
  private dirtyBackdropBakeWhileHibernated = false
  private dirtyBackdropCrossFadeWhileHibernated = false

  private toggles: RainRenderToggles
  private readonly params: MutableRainSimParams
  private readonly effectiveParams: MutableRainSimParams

  private dayMix: number
  private clearMix: number
  private cloudTime = 18.0
  private clearClearedWater = false
  private pendingMicroFlush = false
  private pendingImageCrossFadeSec: number | null = null
  private hasRevealedInitialImage = false

  private readonly mouseTarget = { x: 0, y: 0 }
  private readonly mouseSmooth = { x: 0, y: 0 }

  private rafId = 0
  private layoutRefreshRafId = 0
  private pendingCleanZoneRefresh = false
  private lastTs = 0
  private lastRenderedTs = 0
  private frameAccum = 0
  private perfReportLastTs = 0
  private resizeTimer: ReturnType<typeof setTimeout> | null = null
  private destroyed = false
  private listenersAttached = false

  private lastAppliedCssW = 0
  private lastAppliedCssH = 0
  private lastAppliedDpr = 0
  private lastAppliedQuality: RainQualityTier | null = null

  private readonly frameTimes = new Float32Array(90)
  private readonly simTimes = new Float32Array(90)
  private readonly submitTimes = new Float32Array(90)
  private readonly gpuTimes = new Float32Array(90)
  private statIdx = 0
  private statFilled = 0
  private gpuStatIdx = 0
  private gpuStatFilled = 0

  private readonly autoBench = {
    active: false,
    startTs: 0,
    warmupFrames: 0,
    frames: 0,
    sumInterval: 0,
    sumSubmit: 0,
    sumGpu: 0,
    gpuSamples: 0,
  }

  private resizeObserver: ResizeObserver | null = null
  private focusLayoutObserver: ResizeObserver | null = null
  private observedFocusEl: Element | null = null
  private lastObservedFocusWidth = -1
  private cachedReadColW: number | null = null
  private themeObserver: MutationObserver | null = null
  private batteryRef: BatteryManagerLike | null = null
  private batteryListener: (() => void) | null = null

  private readonly handleVisibilityChange: () => void
  private readonly handleMouseMove: (ev: MouseEvent) => void
  private readonly handleWindowResize: () => void
  private readonly handleContextLost: (ev: Event) => void
  private readonly handleContextRestored: () => void

  constructor(
    canvas: HTMLCanvasElement,
    config: RainEngineControllerConfig = {},
  ) {
    this.canvas = canvas
    this.hostEl = config.hostEl ?? canvas.parentElement
    this.cleanZoneSelector =
      config.cleanZoneSelector ?? DEFAULT_CLEAN_ZONE_SELECTOR
    this.onPerfSample = config.onPerfSample
    this.onStatusChange = config.onStatusChange
    this.onVisibilityChange = config.onVisibilityChange
    this.onContextLost = config.onContextLost
    this.onContextRestored = config.onContextRestored

    this.seed = config.seed ?? generateStartupSeed()
    this.timeOfDay = config.timeOfDay ?? 'night'
    this.timePhase = config.timePhase
    this.weatherKind = config.weatherKind ?? 'rain'
    this.rainEnabled = config.rainEnabled ?? true
    this.backdropSource = config.backdropSource ?? 'image'
    this.hasRevealedInitialImage = this.backdropSource !== 'image'
    this.backdropPresetId = config.backdropPresetId ?? 'city'
    this.backdropBaseUrl = config.backdropBaseUrl ?? DEFAULT_BACKDROP_BASE_URL
    this.customImageUrl = config.customImageUrl ?? null
    this.customVideoUrl = config.customVideoUrl ?? null
    this.qualityPreference = config.qualityPreference ?? 'auto'
    this.themeTintStrength = config.themeTintStrength ?? 0.5
    this.dayLuminanceCeiling = config.dayLuminanceCeiling ?? 0.85
    this.glassClarity = config.glassClarity ?? 0.85
    this.prefersReducedMotion = Boolean(config.prefersReducedMotion)
    this.motionLevel = config.motionLevel ?? 'standard'
    this.ambientMode = config.ambientMode ?? 'home'
    this.active = config.active ?? true

    this.toggles = {
      weather: true,
      parallax: config.parallaxEnabled ?? true,
      streaks: config.streaksEnabled ?? true,
      dispersion: config.dispersionEnabled ?? true,
      boostBg: config.boostBg ?? true,
      rainEnabled: this.rainEnabled,
    }

    this.dayMix = computeDayMix(this.timeOfDay, this.timePhase)
    this.clearMix = this.weatherKind === 'clear' || !this.rainEnabled ? 1.0 : 0.0

    const initTokens = readThemeBackdropTokens(this.hostEl ?? this.canvas)

    this.weatherEngine = new WeatherEngine(this.seed, 'shower')
    if (this.weatherKind === 'clear') {
      this.weatherEngine.setWeatherKind('clear', true)
    }
    const initSnap = this.weatherEngine.getSnapshot()

    this.params = {
      ...FIXED_CONSTANTS,
      ...initSnap.params,
    }
    this.effectiveParams = { ...this.params }

    const simSeed = ((this.seed ^ 0x9e3779b9) >>> 0) || 20261128
    const { cssW, cssH } = this.measureViewport()
    this.sim = new RainSimulation(cssW, cssH, simSeed)

    // Bind DOM event handlers
    this.handleVisibilityChange = () => {
      if (this.destroyed) return
      const docHidden = typeof document !== 'undefined' && document.hidden
      const effectivelyHidden = !this.active || docHidden
      this.renderer.backdrop.setHidden(effectivelyHidden)
      this.onVisibilityChange?.(docHidden)
      if (effectivelyHidden) {
        this.stopLoop()
      } else {
        this.lastTs = 0
        this.lastRenderedTs = 0
        if (this.isStaticMode()) {
          this.renderOnceIfStatic()
        } else {
          this.startLoop()
        }
      }
    }

    this.handleMouseMove = (ev: MouseEvent) => {
      if (
        this.destroyed ||
        !this.active ||
        this.ambientMode === 'focus' ||
        !this.toggles.parallax ||
        this.isStaticMode()
      ) {
        return
      }
      const rect = (this.hostEl ?? this.canvas).getBoundingClientRect()
      const w = Math.max(1, rect.width || window.innerWidth)
      const h = Math.max(1, rect.height || window.innerHeight)
      const relX = (ev.clientX - rect.left) / w
      const relY = (ev.clientY - rect.top) / h
      this.mouseTarget.x = Math.max(-1, Math.min(1, relX * 2.0 - 1.0))
      this.mouseTarget.y = Math.max(-1, Math.min(1, 1.0 - relY * 2.0))
    }

    this.handleWindowResize = () => {
      this.scheduleResize()
    }

    this.handleContextLost = (ev: Event) => {
      ev.preventDefault()
      if (this.destroyed) return
      this.contextLost = true
      this.stopLoop()
      this.renderer.backdrop.onContextLost()
      this.emitStatus()
      this.onContextLost?.()
    }

    this.handleContextRestored = () => {
      if (this.destroyed) return
      // All prior GL programs, VAOs, VBOs, and external textures are invalid after context loss.
      // Signal the host to perform a clean remount with fresh GL resources rather than resuming dead handles.
      this.contextLost = false
      this.stopLoop()
      this.emitStatus()
      this.onContextRestored?.()
    }

    let createdRenderer: RainRenderer | null = null
    try {
      createdRenderer = new RainRenderer(canvas, {
        tokens: initTokens,
        onAsyncBackdropReady: () => {
          if (this.destroyed || this.contextLost) return
          if (!this.active) {
            this.dirtyBackdropBakeWhileHibernated = true
            this.emitStatus()
            return
          }
          const isInitialReveal =
            !this.hasRevealedInitialImage && this.backdropSource === 'image'
          if (isInitialReveal) {
            this.hasRevealedInitialImage = true
          }
          const fadeSec = isInitialReveal
            ? 0
            : (this.pendingImageCrossFadeSec ?? 0.9)
          this.pendingImageCrossFadeSec = null
          this.renderer.backdrop.beginCrossFade(
            this.isStaticMode() ? 0 : fadeSec,
            this.buildBackdropScene(),
          )
          this.renderOnceIfStatic()
          this.emitStatus()
        },
      })
      this.renderer = createdRenderer

      // Initial quality resolution, backdrop configuration, and warmup render BEFORE registering global listeners
      this.resolveAndApplyQuality(false)
      this.renderer.backdrop.setExpectedDayMix(this.dayMix)
      this.syncBackdropSpec()
      this.rebuildForViewportAndQuality(true)

      // Only attach global window/document/observer/battery listeners once WebGL init succeeds
      this.attachListeners()
      this.initBatteryMonitor()
      this.emitStatus()

      const initiallyHidden =
        !this.active || (typeof document !== 'undefined' && document.hidden)
      if (initiallyHidden) {
        this.renderer.backdrop.setHidden(true)
      } else if (!this.isStaticMode()) {
        this.resetAutoBench(this.qualityPreference === 'auto')
        this.startLoop()
      }
    } catch (err) {
      this.destroyed = true
      this.stopLoop()
      if (this.resizeTimer !== null) {
        clearTimeout(this.resizeTimer)
        this.resizeTimer = null
      }
      this.detachAllListeners()
      if (createdRenderer) {
        createdRenderer.destroy()
        createdRenderer.releaseContext()
      }
      throw err
    }
  }

  private attachListeners(): void {
    if (this.listenersAttached) return
    this.listenersAttached = true
    this.canvas.addEventListener('webglcontextlost', this.handleContextLost)
    this.canvas.addEventListener(
      'webglcontextrestored',
      this.handleContextRestored,
    )

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange)
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('mousemove', this.handleMouseMove, {
        passive: true,
      })
      window.addEventListener('resize', this.handleWindowResize)
    }

    if (typeof ResizeObserver !== 'undefined' && this.hostEl) {
      this.resizeObserver = new ResizeObserver(() => {
        this.scheduleResize()
      })
      this.resizeObserver.observe(this.hostEl)
    }
    this.syncFocusLayoutObserver()

    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      const themeRoot = findThemeRoot(this.hostEl ?? this.canvas)
      this.themeObserver = new MutationObserver(() => {
        this.handleThemeMutation()
      })
      const observeOpts: MutationObserverInit = {
        attributes: true,
        attributeFilter: ['data-apsis-theme'],
      }
      if (document.documentElement) {
        this.themeObserver.observe(document.documentElement, observeOpts)
      }
      if (document.body) {
        this.themeObserver.observe(document.body, observeOpts)
      }
      if (
        themeRoot &&
        themeRoot !== document.documentElement &&
        themeRoot !== document.body
      ) {
        this.themeObserver.observe(themeRoot, observeOpts)
      }
    }
  }

  private initBatteryMonitor(): void {
    if (typeof navigator === 'undefined') return
    const nav = navigator as NavigatorWithBattery
    if (typeof nav.getBattery !== 'function') return
    nav
      .getBattery()
      .then((battery) => {
        if (this.destroyed) return
        this.batteryRef = battery
        const evaluate = (): void => {
          if (this.destroyed) return
          const low =
            !battery.charging &&
            Number.isFinite(battery.level) &&
            battery.level <= LOW_BATTERY_THRESHOLD
          if (low !== this.isLowBattery) {
            this.isLowBattery = low
            this.resolveAndApplyQuality(true)
          }
        }
        this.batteryListener = evaluate
        battery.addEventListener('chargingchange', evaluate)
        battery.addEventListener('levelchange', evaluate)
        evaluate()
      })
      .catch(() => {
        // Battery API unavailable or blocked by browser privacy policy.
      })
  }

  private handleThemeMutation(): void {
    if (this.destroyed || this.contextLost) return
    if (!this.active) {
      this.dirtyThemeWhileHibernated = true
      return
    }
    const tokens = readThemeBackdropTokens(this.hostEl ?? this.canvas)
    this.cachedReadColW = tokens.readColW
    this.renderer.setTokens(tokens, this.toggles.boostBg)
    this.sim.setLayoutMetrics(
      tokens.readColW,
      this.densityScaleForTier(),
      this.measureCleanZone(tokens.readColW),
    )
    this.renderer.backdrop.beginCrossFade(
      this.isStaticMode() ? 0 : THEME_CROSSFADE_SEC,
      this.buildBackdropScene(),
    )
    this.renderOnceIfStatic()
  }

  private scheduleResize(): void {
    if (this.destroyed) return
    if (!this.active) {
      this.dirtyResizeWhileHibernated = true
      return
    }
    if (this.resizeTimer !== null) {
      clearTimeout(this.resizeTimer)
    }
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null
      if (this.destroyed || this.contextLost) return
      if (!this.active) {
        this.dirtyResizeWhileHibernated = true
        return
      }
      try {
        this.rebuildForViewportAndQuality(false)
        this.emitStatus()
      } catch {
        // Keep previous valid FBOs intact if an extreme resize fails FBO validation.
      }
    }, 90)
  }

  private measureViewport(): { cssW: number; cssH: number } {
    const el = this.hostEl ?? this.canvas
    const rect = el.getBoundingClientRect()
    const fallbackW = typeof window !== 'undefined' ? window.innerWidth : 1360
    const fallbackH = typeof window !== 'undefined' ? window.innerHeight : 860
    return {
      cssW: Math.max(2, Math.round(rect.width > 2 ? rect.width : fallbackW)),
      cssH: Math.max(2, Math.round(rect.height > 2 ? rect.height : fallbackH)),
    }
  }

  private refreshCleanZoneLayout(refreshTokens = false): void {
    if (this.destroyed || this.contextLost) return
    let readColW = this.cachedReadColW
    if (refreshTokens || readColW === null) {
      const tokens = readThemeBackdropTokens(this.hostEl ?? this.canvas)
      readColW = tokens.readColW
      this.cachedReadColW = readColW
    }
    this.sim.setLayoutMetrics(
      readColW,
      this.densityScaleForTier(),
      this.measureCleanZone(readColW),
    )
  }

  private syncFocusLayoutObserver(): void {
    if (
      this.destroyed ||
      !this.active ||
      this.ambientMode !== 'focus' ||
      typeof ResizeObserver === 'undefined' ||
      typeof document === 'undefined'
    ) {
      if (this.focusLayoutObserver) {
        this.focusLayoutObserver.disconnect()
        this.focusLayoutObserver = null
      }
      this.observedFocusEl = null
      this.lastObservedFocusWidth = -1
      return
    }

    // Observe the outer `[data-apsis-slot='main']` container (width changes only on window resize or
    // rightbar dock toggle) rather than `[data-chat-flow]` whose vertical height changes on every
    // step expand/collapse and would otherwise trigger forced synchronous layout inside rain ticks.
    const target =
      document.querySelector("[data-apsis-slot='main']") ??
      document.querySelector('[data-chat-flow]')
    if (!target) return
    if (this.observedFocusEl === target && this.focusLayoutObserver) return

    this.lastObservedFocusWidth = -1
    if (!this.focusLayoutObserver) {
      this.focusLayoutObserver = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect?.width
        if (
          typeof width === 'number' &&
          this.lastObservedFocusWidth >= 0 &&
          Math.abs(width - this.lastObservedFocusWidth) < 1
        ) {
          return
        }
        if (typeof width === 'number') {
          this.lastObservedFocusWidth = width
        }
        this.scheduleCleanZoneRefresh()
      })
    } else {
      this.focusLayoutObserver.disconnect()
    }
    this.focusLayoutObserver.observe(target)
    this.observedFocusEl = target
  }

  private scheduleCleanZoneRefresh(): void {
    if (this.destroyed || !this.active) return
    // When the main render loop is already scheduled, coalesce onto the next tick frame
    // instead of spawning a duplicate parallel rAF (keeps single-rAF invariant intact).
    if (this.rafId !== 0) {
      this.pendingCleanZoneRefresh = true
      return
    }
    if (this.layoutRefreshRafId) return
    if (typeof requestAnimationFrame !== 'function') {
      this.syncFocusLayoutObserver()
      this.refreshCleanZoneLayout()
      return
    }
    this.layoutRefreshRafId = requestAnimationFrame(() => {
      this.layoutRefreshRafId = 0
      if (this.destroyed || !this.active) return
      this.syncFocusLayoutObserver()
      this.refreshCleanZoneLayout()
    })
  }

  private measureCleanZone(readColWFallback?: number): RainCleanZoneRect | null {
    if (typeof document === 'undefined') return null
    const cRect = (this.hostEl ?? this.canvas).getBoundingClientRect()
    if (this.ambientMode === 'focus') {
      const flowEl = document.querySelector('[data-chat-flow]')
      if (flowEl) {
        const fRect = flowEl.getBoundingClientRect()
        if (fRect.width >= 320 && fRect.height >= 120) {
          return {
            left: fRect.left - cRect.left,
            top: Math.max(0, cRect.height * 0.06),
            width: fRect.width,
            height: Math.max(120, cRect.height * 0.88),
          }
        }
      }
      const viewW = cRect.width > 2 ? cRect.width : (typeof window !== 'undefined' ? window.innerWidth : 1360)
      const viewH = cRect.height > 2 ? cRect.height : (typeof window !== 'undefined' ? window.innerHeight : 860)
      const colW = Math.min(viewW * 0.72, readColWFallback ?? 704)
      return {
        left: (viewW - colW) * 0.5,
        top: viewH * 0.06,
        width: colW,
        height: viewH * 0.88,
      }
    }
    const greetingEl = document.querySelector(this.cleanZoneSelector)
    if (!greetingEl) return null
    const gRect = greetingEl.getBoundingClientRect()
    if (gRect.width <= 40 || gRect.height <= 16) return null
    return {
      left: gRect.left - cRect.left,
      top: gRect.top - cRect.top,
      width: gRect.width,
      height: gRect.height,
    }
  }

  private isStaticMode(): boolean {
    return (
      this.quality === 'static' ||
      this.prefersReducedMotion ||
      this.motionLevel === 'off'
    )
  }

  private targetFrameMs(): number {
    // High tier tracks native display VSync (60/120/144/165/240Hz+) uncapped;
    // low tier (integrated GPU / subtle motion / battery-friendly) holds a gentle 30fps ceiling.
    return this.quality === 'low' ? 1000 / 30.0 : 0
  }

  private densityScaleForTier(): number {
    return this.quality === 'low' ? 0.55 : 1.0
  }

  private computeTargetQuality(): {
    tier: RainQualityTier
    reason: string
  } {
    if (this.renderer.isSoftware) {
      return { tier: 'static', reason: 'software-webgl' }
    }
    if (this.prefersReducedMotion) {
      return { tier: 'static', reason: 'prefers-reduced-motion' }
    }
    if (this.motionLevel === 'off') {
      return { tier: 'static', reason: 'motion-level-off' }
    }
    if (this.isLowBattery) {
      return { tier: 'static', reason: 'low-battery' }
    }
    if (this.qualityPreference !== 'auto') {
      return {
        tier: this.qualityPreference,
        reason: `manual-${this.qualityPreference}`,
      }
    }
    if (this.benchDowngradedTier !== null) {
      return {
        tier: this.benchDowngradedTier,
        reason: `auto-bench-${this.benchDowngradedTier}`,
      }
    }
    if (this.renderer.isIntegrated) {
      return { tier: 'low', reason: 'integrated-gpu' }
    }
    if (this.motionLevel === 'subtle') {
      return { tier: 'low', reason: 'motion-level-subtle' }
    }
    return { tier: 'high', reason: 'discrete-gpu' }
  }

  private resolveAndApplyQuality(rebuildIfChanged: boolean): void {
    const next = this.computeTargetQuality()
    const changed = next.tier !== this.quality
    this.quality = next.tier
    this.qualityReason = next.reason

    if (!changed || !rebuildIfChanged) return

    if (!this.active) {
      this.dirtyQualityWhileHibernated = true
      this.emitStatus()
      return
    }

    this.stopLoop()
    this.rebuildForViewportAndQuality()
    this.emitStatus()
    if (
      !this.isStaticMode() &&
      !(typeof document !== 'undefined' && document.hidden)
    ) {
      this.resetAutoBench(
        this.qualityPreference === 'auto' && this.benchDowngradedTier === null,
      )
      this.startLoop()
    }
  }

  private resetAutoBench(enable: boolean): void {
    this.autoBench.active =
      enable &&
      this.qualityPreference === 'auto' &&
      !this.isStaticMode() &&
      !this.contextLost
    this.autoBench.startTs = 0
    this.autoBench.warmupFrames = 0
    this.autoBench.frames = 0
    this.autoBench.sumInterval = 0
    this.autoBench.sumSubmit = 0
    this.autoBench.sumGpu = 0
    this.autoBench.gpuSamples = 0
  }

  private resetPerfStats(): void {
    this.statIdx = 0
    this.statFilled = 0
    this.gpuStatIdx = 0
    this.gpuStatFilled = 0
  }

  private syncBackdropSpec(): void {
    this.renderer.backdrop.setSourceSpec({
      kind: this.backdropSource,
      presetId: this.backdropPresetId,
      backdropBaseUrl: this.backdropBaseUrl,
      timePhase: this.timePhase,
      weatherKind: this.weatherKind,
      customImageUrl: this.customImageUrl,
      customVideoUrl: this.customVideoUrl,
    })
  }

  private buildBackdropScene(): BackdropEnvironmentState {
    return {
      dayMix: this.dayMix,
      timePhase: this.timePhase,
      clearMix: this.clearMix,
      rainEnabled: this.rainEnabled,
      cloudTime: this.cloudTime,
      themeTintStrength: this.themeTintStrength,
      dayLuminanceCeiling: this.dayLuminanceCeiling,
      glassClarity: this.glassClarity,
      boostBg: this.toggles.boostBg,
      bgBlur: this.params.bgBlur,
      bokehBrightness: this.params.bokehBrightness,
      refractContrast: this.params.refractContrast,
      reducedMotion: this.prefersReducedMotion || this.motionLevel === 'off',
      qualityTier: this.quality,
    }
  }

  private computeEffectiveParams(): MutableRainSimParams {
    Object.assign(this.effectiveParams, this.params)
    if (!this.rainEnabled) {
      this.effectiveParams.rainRate = 0
      this.effectiveParams.topFeedRate = 0
      this.effectiveParams.microDensity = 0
      this.effectiveParams.streakDensity = 0
      return this.effectiveParams
    }
    if (this.clearMix > 0.001) {
      const wetSupply = Math.pow(Math.max(0, 1.0 - this.clearMix), 1.9)
      this.effectiveParams.rainRate = this.params.rainRate * wetSupply
      this.effectiveParams.topFeedRate = this.params.topFeedRate * wetSupply
      this.effectiveParams.microDensity = this.params.microDensity * wetSupply
      this.effectiveParams.streakDensity = this.params.streakDensity * wetSupply
    }
    if (this.ambientMode === 'focus') {
      this.effectiveParams.rainRate *= 0.72
      this.effectiveParams.topFeedRate *= 0.72
      this.effectiveParams.streakDensity *= 0.65
    }
    return this.effectiveParams
  }

  private applyWeatherTick(dtSec: number, immediate: boolean): void {
    if (!this.toggles.weather) return
    const snap =
      dtSec > 0 && !immediate
        ? this.weatherEngine.step(dtSec)
        : this.weatherEngine.getSnapshot()
    const alpha = immediate ? 1.0 : 1.0 - Math.exp(-dtSec / 0.55)
    for (let i = 0; i < WEATHER_DYNAMIC_KEYS.length; i++) {
      const key = WEATHER_DYNAMIC_KEYS[i]!
      const target = snap.params[key]
      const cur = this.params[key]
      this.params[key] = cur + (target - cur) * alpha
    }
  }

  private warmupAndRenderOnce(): void {
    if (this.destroyed || this.contextLost) return
    this.applyWeatherTick(0, true)
    const tokens = readThemeBackdropTokens(this.hostEl ?? this.canvas)
    this.cachedReadColW = tokens.readColW
    this.sim.setLayoutMetrics(
      tokens.readColW,
      this.densityScaleForTier(),
      this.measureCleanZone(tokens.readColW),
    )
    this.sim.reset(this.sim.seed)
    this.renderer.clearPersistentLayers()

    const scene = this.buildBackdropScene()
    this.renderer.backdrop.bake(scene)

    if (!this.rainEnabled || this.clearMix >= 0.99) {
      this.clearClearedWater = true
      this.renderer.renderFrame(
        this.sim,
        this.computeEffectiveParams(),
        this.toggles,
        0,
        this.mouseSmooth,
        false,
        scene,
      )
      return
    }

    this.clearClearedWater = false
    const isSlowGpu = this.renderer.isSoftware || this.quality === 'static'
    const microMul = Math.max(0.32, Math.min(1.55, this.params.microDensity))
    const totalMicro = Math.max(
      800,
      Math.round(6600 * this.sim.areaFactor() * microMul),
    )
    let remaining = totalMicro
    while (remaining > 0) {
      const batch = Math.min(MAX_MICRO_QUEUE, remaining)
      this.sim.clearQueues()
      this.sim.generateInitialMicroField(this.params, batch)
      this.renderer.updatePersistentLayers(
        this.sim,
        this.params,
        0,
        scene,
        this.toggles.rainEnabled,
      )
      remaining -= batch
    }
    this.sim.clearQueues()

    const stepDt = 0.032
    const totalSteps = this.quality === 'low' ? 280 : 400
    // Keep all 400 CPU physics steps for steady-state drop/trail realism while
    // skipping redundant Pass 3/4 composites during warmup (only ~16 lightweight
    // persistent FBO flushes on SwiftShader / static, plus 1 final composite).
    const flushInterval = isSlowGpu ? 25 : 8
    const microFlushThreshold = MAX_MICRO_QUEUE - 160
    const eraseFlushThreshold = MAX_ERASE_QUEUE - 320
    const trailFlushThreshold = MAX_TRAIL_QUEUE - 320
    let stepsSinceFlush = 0
    for (let step = 0; step < totalSteps; step++) {
      this.sim.step(stepDt, this.params, true, true)
      stepsSinceFlush++
      const queueNearFull =
        this.sim.microQueueCount >= microFlushThreshold ||
        this.sim.eraseQueueCount >= eraseFlushThreshold ||
        this.sim.trailQueueCount >= trailFlushThreshold
      if (
        stepsSinceFlush >= flushInterval ||
        queueNearFull ||
        step === totalSteps - 1
      ) {
        this.renderer.updatePersistentLayers(
          this.sim,
          this.params,
          stepDt * stepsSinceFlush,
          scene,
          this.toggles.rainEnabled,
        )
        this.sim.clearQueues()
        stepsSinceFlush = 0
      }
    }
    this.renderer.renderFrame(
      this.sim,
      this.computeEffectiveParams(),
      this.toggles,
      0,
      this.mouseSmooth,
      false,
      scene,
    )
  }

  private rebuildForViewportAndQuality(force = false): void {
    if (this.destroyed || this.contextLost) return
    const { cssW, cssH } = this.measureViewport()
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
    if (
      !force &&
      cssW === this.lastAppliedCssW &&
      cssH === this.lastAppliedCssH &&
      dpr === this.lastAppliedDpr &&
      this.quality === this.lastAppliedQuality
    ) {
      return
    }
    const tokens = readThemeBackdropTokens(this.hostEl ?? this.canvas)
    this.cachedReadColW = tokens.readColW
    this.renderer.setTokens(tokens, this.toggles.boostBg)
    this.sim.setLayoutMetrics(
      tokens.readColW,
      this.densityScaleForTier(),
      this.measureCleanZone(tokens.readColW),
    )
    this.sim.resize(cssW, cssH)
    this.renderer.resize(cssW, cssH, dpr, this.quality)
    this.lastAppliedCssW = cssW
    this.lastAppliedCssH = cssH
    this.lastAppliedDpr = dpr
    this.lastAppliedQuality = this.quality
    this.resetPerfStats()
    this.warmupAndRenderOnce()
  }

  private renderOnceIfStatic(): void {
    if (this.destroyed || this.contextLost) return
    if (this.isStaticMode()) {
      this.renderer.renderFrame(
        this.sim,
        this.computeEffectiveParams(),
        this.toggles,
        0,
        this.mouseSmooth,
        false,
        this.buildBackdropScene(),
      )
    }
  }

  /**
   * Switches between live rendering (`true`) and 0fps hibernation (`false`).
   * Hibernation keeps the WebGL2 context, compiled shader programs, FBOs, and warmed droplets
   * alive so returning to Home resumes on frame 0 without cold-boot warmup stalls, while halting
   * rAF, video decoding, mouse parallax, resize timers, and background baking.
   */
  setActive(nextActive: boolean): void {
    if (this.destroyed || nextActive === this.active) return

    if (!nextActive) {
      this.active = false
      this.stopLoop()
      this.pendingCleanZoneRefresh = false
      if (this.layoutRefreshRafId) {
        cancelAnimationFrame(this.layoutRefreshRafId)
        this.layoutRefreshRafId = 0
      }
      this.syncFocusLayoutObserver()
      if (this.resizeTimer !== null) {
        clearTimeout(this.resizeTimer)
        this.resizeTimer = null
      }
      this.renderer.backdrop.setHidden(true)
      this.emitStatus()
      return
    }

    this.active = true
    const docHidden = typeof document !== 'undefined' && document.hidden
    this.renderer.backdrop.setHidden(docHidden)

    if (this.contextLost) {
      this.emitStatus()
      return
    }

    const needQuality = this.dirtyQualityWhileHibernated
    const needResize = this.dirtyResizeWhileHibernated
    const needTheme = this.dirtyThemeWhileHibernated
    const needWarmup = this.dirtyRainWarmupWhileHibernated
    let needBake = this.dirtyBackdropBakeWhileHibernated
    const needCrossFade = this.dirtyBackdropCrossFadeWhileHibernated

    this.dirtyQualityWhileHibernated = false
    this.dirtyResizeWhileHibernated = false
    this.dirtyThemeWhileHibernated = false
    this.dirtyRainWarmupWhileHibernated = false
    this.dirtyBackdropBakeWhileHibernated = false
    this.dirtyBackdropCrossFadeWhileHibernated = false

    let didRebuildOrWarmup = false

    if (needQuality) {
      const target = this.computeTargetQuality()
      this.quality = target.tier
      this.qualityReason = target.reason
      if (this.quality !== this.lastAppliedQuality) {
        try {
          this.rebuildForViewportAndQuality(true)
          didRebuildOrWarmup = true
        } catch {
          // Keep existing valid FBOs intact if rebuild fails transiently.
        }
      }
    }

    if (!didRebuildOrWarmup && needResize) {
      const { cssW, cssH } = this.measureViewport()
      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
      if (
        cssW !== this.lastAppliedCssW ||
        cssH !== this.lastAppliedCssH ||
        dpr !== this.lastAppliedDpr ||
        this.quality !== this.lastAppliedQuality
      ) {
        try {
          this.rebuildForViewportAndQuality(false)
          didRebuildOrWarmup = true
        } catch {
          // Keep previous valid FBOs intact if an extreme resize fails FBO validation.
        }
      }
    }

    if (!didRebuildOrWarmup && needWarmup) {
      this.warmupAndRenderOnce()
      didRebuildOrWarmup = true
    }

    if (!didRebuildOrWarmup) {
      if (needTheme) {
        const tokens = readThemeBackdropTokens(this.hostEl ?? this.canvas)
        this.renderer.setTokens(tokens, this.toggles.boostBg)
        this.sim.setLayoutMetrics(
          tokens.readColW,
          this.densityScaleForTier(),
          this.measureCleanZone(),
        )
        needBake = true
      }

      if (needCrossFade) {
        this.pendingImageCrossFadeSec = null
        this.renderer.backdrop.beginCrossFade(0, this.buildBackdropScene())
      } else if (needBake) {
        this.pendingImageCrossFadeSec = null
        this.renderer.backdrop.bake(this.buildBackdropScene())
      }

      if (needTheme || needBake || needCrossFade) {
        this.renderer.renderFrame(
          this.sim,
          this.computeEffectiveParams(),
          this.toggles,
          0,
          this.mouseSmooth,
          false,
          this.buildBackdropScene(),
        )
      }
    }

    if (!docHidden && !this.isStaticMode()) {
      this.lastTs = 0
      this.lastRenderedTs = 0
      this.frameAccum = 0
      this.startLoop()
    }
    // Always refresh cleanZone metrics on wake-up (e.g. returning from display:none page/atlas)
    // without rebuilding WebGL resources or resetting droplets.
    this.syncFocusLayoutObserver()
    this.refreshCleanZoneLayout(true)
    this.scheduleCleanZoneRefresh()
    this.emitStatus()
  }

  updateConfig(patch: Partial<RainEngineControllerConfig>): void {
    if (this.destroyed) return

    if (patch.active === false && this.active) {
      this.setActive(false)
    }

    let backdropChanged = false
    let gradingChanged = false
    let timeChanged = false
    let weatherChanged = false
    let rainToggleChanged = false
    let qualityInputsChanged = false

    if (patch.timeOfDay !== undefined && patch.timeOfDay !== this.timeOfDay) {
      this.timeOfDay = patch.timeOfDay
      timeChanged = true
    }
    if (patch.timePhase !== undefined && patch.timePhase !== this.timePhase) {
      this.timePhase = patch.timePhase
      timeChanged = true
      backdropChanged = true
    }
    if (
      patch.weatherKind !== undefined &&
      patch.weatherKind !== this.weatherKind
    ) {
      this.weatherKind = patch.weatherKind
      weatherChanged = true
    }
    if (
      patch.rainEnabled !== undefined &&
      patch.rainEnabled !== this.rainEnabled
    ) {
      this.rainEnabled = patch.rainEnabled
      this.toggles = { ...this.toggles, rainEnabled: this.rainEnabled }
      rainToggleChanged = true
    }
    if (
      patch.backdropSource !== undefined &&
      patch.backdropSource !== this.backdropSource
    ) {
      this.backdropSource = patch.backdropSource
      backdropChanged = true
    }
    if (
      patch.backdropPresetId !== undefined &&
      patch.backdropPresetId !== this.backdropPresetId
    ) {
      this.backdropPresetId = patch.backdropPresetId
      backdropChanged = true
    }
    if (
      patch.backdropBaseUrl !== undefined &&
      patch.backdropBaseUrl !== this.backdropBaseUrl
    ) {
      this.backdropBaseUrl = patch.backdropBaseUrl
      backdropChanged = true
    }
    if (
      patch.customImageUrl !== undefined &&
      patch.customImageUrl !== this.customImageUrl
    ) {
      this.customImageUrl = patch.customImageUrl
      backdropChanged = true
    }
    if (
      patch.customVideoUrl !== undefined &&
      patch.customVideoUrl !== this.customVideoUrl
    ) {
      this.customVideoUrl = patch.customVideoUrl
      backdropChanged = true
    }
    if (
      patch.themeTintStrength !== undefined &&
      patch.themeTintStrength !== this.themeTintStrength
    ) {
      this.themeTintStrength = patch.themeTintStrength
      gradingChanged = true
    }
    if (
      patch.dayLuminanceCeiling !== undefined &&
      patch.dayLuminanceCeiling !== this.dayLuminanceCeiling
    ) {
      this.dayLuminanceCeiling = patch.dayLuminanceCeiling
      gradingChanged = true
    }
    if (
      patch.glassClarity !== undefined &&
      patch.glassClarity !== this.glassClarity
    ) {
      this.glassClarity = patch.glassClarity
      gradingChanged = true
    }
    if (
      patch.qualityPreference !== undefined &&
      patch.qualityPreference !== this.qualityPreference
    ) {
      this.qualityPreference = patch.qualityPreference
      if (this.qualityPreference !== 'auto') {
        this.benchDowngradedTier = null
      }
      qualityInputsChanged = true
    }
    if (
      patch.prefersReducedMotion !== undefined &&
      patch.prefersReducedMotion !== this.prefersReducedMotion
    ) {
      this.prefersReducedMotion = patch.prefersReducedMotion
      qualityInputsChanged = true
    }
    if (
      patch.motionLevel !== undefined &&
      patch.motionLevel !== this.motionLevel
    ) {
      this.motionLevel = patch.motionLevel
      qualityInputsChanged = true
    }
    if (
      patch.ambientMode !== undefined &&
      patch.ambientMode !== this.ambientMode
    ) {
      this.ambientMode = patch.ambientMode
      if (this.ambientMode === 'focus') {
        // Ease parallax smoothly back to center without snapping the backdrop.
        this.mouseTarget.x = 0
        this.mouseTarget.y = 0
      }
      // Reset any in-progress auto-benchmark window so posture transition work never skews downgrade math.
      if (this.autoBench.active) {
        this.resetAutoBench(true)
      }
      this.syncFocusLayoutObserver()
      this.refreshCleanZoneLayout()
      this.scheduleCleanZoneRefresh()
    }

    if (
      patch.parallaxEnabled !== undefined ||
      patch.streaksEnabled !== undefined ||
      patch.dispersionEnabled !== undefined ||
      patch.boostBg !== undefined
    ) {
      const prevBoost = this.toggles.boostBg
      this.toggles = {
        ...this.toggles,
        parallax: patch.parallaxEnabled ?? this.toggles.parallax,
        streaks: patch.streaksEnabled ?? this.toggles.streaks,
        dispersion: patch.dispersionEnabled ?? this.toggles.dispersion,
        boostBg: patch.boostBg ?? this.toggles.boostBg,
      }
      if (prevBoost !== this.toggles.boostBg) {
        gradingChanged = true
      }
    }

    if (
      weatherChanged &&
      this.backdropSource === 'image' &&
      this.timePhase !== undefined &&
      this.backdropPresetId === 'city'
    ) {
      backdropChanged = true
    }

    if (timeChanged) {
      this.dayMix = computeDayMix(this.timeOfDay, this.timePhase)
      this.renderer.backdrop.setExpectedDayMix(this.dayMix)
    }

    if (qualityInputsChanged) {
      this.resolveAndApplyQuality(true)
    }

    if (backdropChanged) {
      this.syncBackdropSpec()
    }

    if (weatherChanged) {
      const immediate = this.isStaticMode()
      this.weatherEngine.setWeatherKind(this.weatherKind, immediate)
      if (immediate) {
        this.clearMix =
          this.weatherKind === 'clear' || !this.rainEnabled ? 1.0 : 0.0
        if (this.active) {
          this.warmupAndRenderOnce()
        } else {
          this.dirtyRainWarmupWhileHibernated = true
        }
      } else if (
        this.weatherKind === 'rain' &&
        this.rainEnabled &&
        this.clearClearedWater
      ) {
        this.clearClearedWater = false
        this.sim.clearQueues()
        this.sim.generateInitialMicroField(
          this.params,
          Math.round(1400 * this.sim.areaFactor()),
        )
        this.pendingMicroFlush = true
      }
    }

    if (rainToggleChanged) {
      if (!this.rainEnabled) {
        this.clearMix = 1.0
        this.pendingMicroFlush = false
        this.sim.reset(this.sim.seed)
        this.renderer.clearPersistentLayers()
        this.clearClearedWater = true
        if (this.active) {
          this.renderer.backdrop.beginCrossFade(
            this.isStaticMode() ? 0 : 0.85,
            this.buildBackdropScene(),
          )
        } else {
          this.dirtyBackdropCrossFadeWhileHibernated = true
        }
      } else {
        this.clearMix = this.weatherKind === 'clear' ? 1.0 : 0.0
        this.clearClearedWater = this.weatherKind === 'clear'
        if (this.weatherKind === 'rain') {
          this.weatherEngine.setWeatherKind('rain', this.isStaticMode())
          if (this.active) {
            this.warmupAndRenderOnce()
          } else {
            this.dirtyRainWarmupWhileHibernated = true
          }
        } else if (this.active) {
          this.renderer.backdrop.beginCrossFade(
            this.isStaticMode() ? 0 : 0.85,
            this.buildBackdropScene(),
          )
        } else {
          this.dirtyBackdropCrossFadeWhileHibernated = true
        }
      }
    }

    if (timeChanged || backdropChanged) {
      const desiredFadeSec =
        !timeChanged && weatherChanged && this.backdropSource === 'image'
          ? WEATHER_IMAGE_CROSSFADE_SEC
          : ENV_CROSSFADE_SEC
      if (this.active) {
        if (
          !this.isStaticMode() &&
          this.renderer.backdrop.isSelectedImagePending()
        ) {
          this.pendingImageCrossFadeSec = desiredFadeSec
        } else {
          this.pendingImageCrossFadeSec = null
          this.renderer.backdrop.beginCrossFade(
            this.isStaticMode() ? 0 : desiredFadeSec,
            this.buildBackdropScene(),
          )
        }
      } else {
        this.pendingImageCrossFadeSec = null
        this.dirtyBackdropCrossFadeWhileHibernated = true
      }
    } else if (gradingChanged) {
      if (this.active) {
        this.renderer.backdrop.bake(this.buildBackdropScene())
      } else {
        this.dirtyBackdropBakeWhileHibernated = true
      }
    }

    if (patch.active === true && !this.active) {
      this.setActive(true)
      return
    }

    if (this.active) {
      this.renderOnceIfStatic()
    }
    this.emitStatus()
  }

  private stopLoop(): void {
    if (this.rafId !== 0) {
      cancelAnimationFrame(this.rafId)
      this.rafId = 0
    }
    this.lastTs = 0
    this.lastRenderedTs = 0
  }

  private startLoop(): void {
    if (
      this.destroyed ||
      this.contextLost ||
      !this.active ||
      this.rafId !== 0 ||
      this.isStaticMode() ||
      (typeof document !== 'undefined' && document.hidden)
    ) {
      return
    }
    this.lastTs = 0
    this.lastRenderedTs = 0
    this.frameAccum = 0
    this.rafId = requestAnimationFrame(this.tick)
  }

  private readonly tick = (now: number): void => {
    this.rafId = 0
    if (
      this.destroyed ||
      this.contextLost ||
      !this.active ||
      this.isStaticMode() ||
      (typeof document !== 'undefined' && document.hidden)
    ) {
      return
    }

    if (this.pendingCleanZoneRefresh) {
      this.pendingCleanZoneRefresh = false
      this.syncFocusLayoutObserver()
      this.refreshCleanZoneLayout()
    }

    if (!this.lastTs) {
      this.lastTs = now
      this.lastRenderedTs = now
      this.rafId = requestAnimationFrame(this.tick)
      return
    }

    const rawDeltaMs = now - this.lastTs
    this.lastTs = now

    const targetMs = this.targetFrameMs()
    if (targetMs > 0) {
      this.frameAccum += Math.min(rawDeltaMs, 100)
      if (this.frameAccum < targetMs - 1.2) {
        this.rafId = requestAnimationFrame(this.tick)
        return
      }
      this.frameAccum = Math.min(this.frameAccum - targetMs, targetMs)
      if (this.frameAccum < 0) this.frameAccum = 0
    } else {
      this.frameAccum = 0
    }

    const actualFrameMs = this.lastRenderedTs
      ? now - this.lastRenderedTs
      : targetMs > 0
        ? targetMs
        : 1000 / 60.0
    this.lastRenderedTs = now
    const dtSec = Math.min(Math.max(actualFrameMs / 1000, 0.0005), 0.06)

    const t0 = performance.now()

    // Smooth Clear drying progression when rain layer is active
    const targetClear =
      !this.rainEnabled || this.weatherKind === 'clear' ? 1.0 : 0.0
    if (Math.abs(targetClear - this.clearMix) > 0.001) {
      const tauClear = targetClear > this.clearMix ? 0.72 : 0.52
      const aClear = 1.0 - Math.exp(-dtSec / tauClear)
      this.clearMix += (targetClear - this.clearMix) * aClear
      if (Math.abs(targetClear - this.clearMix) <= 0.002) {
        this.clearMix = targetClear
      }
    }

    if (this.clearMix >= 0.992 && !this.clearClearedWater) {
      this.sim.reset(this.sim.seed)
      this.renderer.clearPersistentLayers()
      this.clearClearedWater = true
    } else if (this.clearMix < 0.95 && this.clearClearedWater) {
      this.clearClearedWater = false
    }

    this.cloudTime += dtSec
    const scene = this.buildBackdropScene()
    this.renderer.backdrop.update(now, dtSec, scene)

    if (this.rainEnabled) {
      this.applyWeatherTick(dtSec, false)
    }

    if (this.toggles.parallax) {
      const alpha = 1.0 - Math.exp(-dtSec / 0.42)
      this.mouseSmooth.x += (this.mouseTarget.x - this.mouseSmooth.x) * alpha
      this.mouseSmooth.y += (this.mouseTarget.y - this.mouseSmooth.y) * alpha
    } else {
      this.mouseSmooth.x = 0
      this.mouseSmooth.y = 0
    }

    const effParams = this.computeEffectiveParams()
    if (this.rainEnabled && this.clearMix < 0.992) {
      this.sim.step(
        dtSec,
        effParams,
        this.pendingMicroFlush,
        this.toggles.weather,
      )
      this.pendingMicroFlush = false
    } else {
      this.sim.time += dtSec
    }

    const tSimEnd = performance.now()
    this.renderer.renderFrame(
      this.sim,
      effParams,
      this.toggles,
      dtSec,
      this.mouseSmooth,
      true,
      scene,
    )
    const tEnd = performance.now()

    const submitMs = tEnd - t0
    this.frameTimes[this.statIdx] = Math.min(actualFrameMs, 100.0)
    this.simTimes[this.statIdx] = tSimEnd - t0
    this.submitTimes[this.statIdx] = submitMs
    this.statIdx = (this.statIdx + 1) % this.frameTimes.length
    if (this.statFilled < this.frameTimes.length) this.statFilled++

    const resolvedGpuMs = this.renderer.consumeLatestGpuMs()
    if (resolvedGpuMs !== null && resolvedGpuMs > 0) {
      this.gpuTimes[this.gpuStatIdx] = resolvedGpuMs
      this.gpuStatIdx = (this.gpuStatIdx + 1) % this.gpuTimes.length
      if (this.gpuStatFilled < this.gpuTimes.length) this.gpuStatFilled++
    }

    // 2s Auto-Benchmark downgrade when quality is 'auto'
    if (this.autoBench.active) {
      if (this.autoBench.warmupFrames < 4) {
        this.autoBench.warmupFrames++
      } else {
        if (!this.autoBench.startTs) this.autoBench.startTs = now
        this.autoBench.frames++
        this.autoBench.sumInterval += actualFrameMs
        this.autoBench.sumSubmit += submitMs
        if (resolvedGpuMs !== null && resolvedGpuMs > 0) {
          this.autoBench.sumGpu += resolvedGpuMs
          this.autoBench.gpuSamples++
        }
        if (
          now - this.autoBench.startTs >= 2000 &&
          this.autoBench.frames >= 16
        ) {
          const avgInt = this.autoBench.sumInterval / this.autoBench.frames
          const avgSub = this.autoBench.sumSubmit / this.autoBench.frames
          const avgGpu =
            this.autoBench.gpuSamples > 0
              ? this.autoBench.sumGpu / this.autoBench.gpuSamples
              : 0
          const benchTargetMs = this.targetFrameMs()
          // High tier runs uncapped at native monitor refresh (60/120/144/240Hz+):
          // only downgrade when real frame cadence drops below ~41fps (24.5ms) or
          // GPU/CPU frame budget genuinely saturates, never on harmless high-Hz fluctuations.
          const highIntervalCeiling = Math.max(24.5, benchTargetMs * 1.45)
          const lowIntervalCeiling = Math.max(46.0, benchTargetMs * 1.45)
          this.autoBench.active = false
          if (
            this.quality === 'high' &&
            (avgInt > highIntervalCeiling || avgGpu > 12.0 || avgSub > 10.0)
          ) {
            this.benchDowngradedTier = 'low'
            this.resolveAndApplyQuality(true)
            this.resetAutoBench(true)
            return
          }
          if (
            this.quality === 'low' &&
            (avgInt > lowIntervalCeiling || avgGpu > 26.0 || avgSub > 18.0)
          ) {
            this.benchDowngradedTier = 'static'
            this.resolveAndApplyQuality(true)
            return
          }
        }
      }
    }

    if (this.onPerfSample && now - this.perfReportLastTs >= 500) {
      this.perfReportLastTs = now
      this.onPerfSample(this.getPerfSnapshot())
    }

    this.rafId = requestAnimationFrame(this.tick)
  }

  getPerfSnapshot(): RainPerfSnapshot {
    const n = Math.max(1, this.statFilled)
    let sumFrame = 0
    let sumSim = 0
    let sumSubmit = 0
    for (let i = 0; i < n; i++) {
      sumFrame += this.frameTimes[i]!
      sumSim += this.simTimes[i]!
      sumSubmit += this.submitTimes[i]!
    }
    let avgGpuMs: number | null = null
    if (this.gpuStatFilled > 0) {
      let sumGpu = 0
      for (let i = 0; i < this.gpuStatFilled; i++) {
        sumGpu += this.gpuTimes[i]!
      }
      avgGpuMs = sumGpu / this.gpuStatFilled
    }
    const avgFrameMs = sumFrame / n
    return {
      samples: this.statFilled,
      fps: avgFrameMs > 0 ? 1000 / avgFrameMs : 0,
      avgFrameIntervalMs: avgFrameMs,
      avgCpuSimMs: sumSim / n,
      avgScriptRenderMs: sumSubmit / n,
      avgGpuMs,
      activeDrops: this.sim.activeCount,
      largeDrops: this.sim.largeDropCount,
      quality: this.quality,
      qualityReason: this.qualityReason,
      backdropSource: this.backdropSource,
      resolvedBackdrop: this.renderer.backdrop.resolvedKind,
      rainEnabled: this.rainEnabled,
      rendererName: this.renderer.rendererName,
      width: this.renderer.width,
      height: this.renderer.height,
      waterWidth: this.renderer.waterWidth,
      waterHeight: this.renderer.waterHeight,
    }
  }

  getStatus(): RainControllerStatus {
    return {
      quality: this.quality,
      qualityReason: this.qualityReason,
      backdropSource: this.backdropSource,
      resolvedBackdrop: this.renderer.backdrop.resolvedKind,
      rainEnabled: this.rainEnabled,
      contextLost: this.contextLost,
      active: this.active,
    }
  }

  private emitStatus(): void {
    this.onStatusChange?.(this.getStatus())
  }

  private detachAllListeners(): void {
    if (this.resizeObserver) {
      this.resizeObserver.disconnect()
      this.resizeObserver = null
    }
    if (this.focusLayoutObserver) {
      this.focusLayoutObserver.disconnect()
      this.focusLayoutObserver = null
    }
    this.observedFocusEl = null
    if (this.themeObserver) {
      this.themeObserver.disconnect()
      this.themeObserver = null
    }
    if (this.batteryRef && this.batteryListener) {
      this.batteryRef.removeEventListener('chargingchange', this.batteryListener)
      this.batteryRef.removeEventListener('levelchange', this.batteryListener)
      this.batteryRef = null
      this.batteryListener = null
    }

    if (!this.listenersAttached) return
    this.listenersAttached = false

    if (typeof document !== 'undefined') {
      document.removeEventListener(
        'visibilitychange',
        this.handleVisibilityChange,
      )
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('mousemove', this.handleMouseMove)
      window.removeEventListener('resize', this.handleWindowResize)
    }

    // Detach context listeners BEFORE calling loseContext() so unmount never triggers false onContextLost
    this.canvas.removeEventListener('webglcontextlost', this.handleContextLost)
    this.canvas.removeEventListener(
      'webglcontextrestored',
      this.handleContextRestored,
    )
  }

  /**
   * StrictMode-safe zero-leak teardown:
   * 1. Cancels rAF, debounce timer, and observers
   * 2. Removes all listeners (including webglcontextlost) BEFORE calling loseContext()
   * 3. Destroys WebGL resources & releases context
   */
  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true

    this.stopLoop()
    if (this.layoutRefreshRafId) {
      cancelAnimationFrame(this.layoutRefreshRafId)
      this.layoutRefreshRafId = 0
    }
    if (this.resizeTimer !== null) {
      clearTimeout(this.resizeTimer)
      this.resizeTimer = null
    }

    this.detachAllListeners()

    this.renderer.destroy()
    if (!this.contextLost) {
      this.renderer.releaseContext()
    }
  }
}
