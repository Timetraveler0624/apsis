import type { HostObservable, StorageLike } from '../../shell/layout-store.js'

export type RainQualityTier = 'high' | 'low' | 'static'

export type QualityPreference = 'auto' | RainQualityTier

export type RainTimeOfDay = 'night' | 'day'

export type RainTimePhase = 'morning' | 'noon' | 'evening' | 'night'

export type RainWeatherKind = 'rain' | 'clear'

export type WindowTimeMode =
  | 'real'
  | 'morning'
  | 'noon'
  | 'evening'
  | 'night'
  | 'day'
  | 'shuffle'

export type WindowWeatherMode = 'shuffle' | 'rain' | 'clear' | 'real'

export type BackdropSourceKind = 'image' | 'procedural' | 'video'

export type BackdropPresetId = 'city' | 'custom'

export type ForegroundDensity = 'standard' | 'airy'

export type WeatherRegimeId = 'lull' | 'drizzle' | 'moderate' | 'shower' | 'squall'

export type RgbaTuple = readonly [number, number, number, number]

export interface RainPhysicsConstants {
  readonly fallSpeed: number
  readonly frictionStrength: number
  readonly coalesceTendency: number
  readonly trailLength: number
  readonly minR: number
}

export interface RainOpticsConstants {
  readonly fogRecoverySpeed: number
  readonly refractStrength: number
  readonly refractContrast: number
  readonly dropDepth: number
  readonly metaballBridge: number
  readonly bgBlur: number
  readonly bokehBrightness: number
  readonly centerSparse: number
}

export interface RainAtmosphereParams {
  readonly rainRate: number
  readonly topFeedRate: number
  readonly maxR: number
  readonly dropCharacter: number
  readonly microDensity: number
  readonly streakDensity: number
  readonly fogRecoverySpeed: number
  readonly gustLevel: number
}

export interface RainSimParams
  extends RainPhysicsConstants,
    RainOpticsConstants,
    RainAtmosphereParams {}

export interface MutableRainSimParams {
  fallSpeed: number
  frictionStrength: number
  coalesceTendency: number
  trailLength: number
  minR: number
  fogRecoverySpeed: number
  refractStrength: number
  refractContrast: number
  dropDepth: number
  metaballBridge: number
  bgBlur: number
  bokehBrightness: number
  centerSparse: number
  rainRate: number
  topFeedRate: number
  maxR: number
  dropCharacter: number
  microDensity: number
  streakDensity: number
  gustLevel: number
}

export interface RainPresetSpec extends RainSimParams {
  readonly presetId: 0 | 1 | 2 | 3 | 4
  readonly name: string
  readonly regimeId: WeatherRegimeId
  readonly intensity: number
  readonly eaveReservoir: number
  readonly paneHumidity: number
}

export interface RainRenderToggles {
  readonly weather: boolean
  readonly parallax: boolean
  readonly streaks: boolean
  readonly dispersion: boolean
  readonly boostBg: boolean
  readonly rainEnabled: boolean
}

export interface WeatherRegimeTransition {
  readonly id: WeatherRegimeId
  readonly w: number
}

export interface WeatherRegimeSpec {
  readonly id: WeatherRegimeId
  readonly presetId: 0 | 1 | 2 | 3 | 4
  readonly label: string
  readonly shortLabel: string
  readonly iMin: number
  readonly iMax: number
  readonly defaultI: number
  readonly dwellMin: number
  readonly dwellMax: number
  readonly transitions: readonly WeatherRegimeTransition[]
}

export interface WeatherSnapshot {
  readonly seed: number
  readonly elapsedSec: number
  readonly weatherKind: RainWeatherKind
  readonly clearProgress: number
  readonly regimeId: WeatherRegimeId
  readonly label: string
  readonly shortLabel: string
  readonly targetRegimeId: WeatherRegimeId
  readonly targetLabel: string
  readonly transitioning: boolean
  readonly transitionProgress: number
  readonly intensity: number
  readonly eaveReservoir: number
  readonly paneHumidity: number
  readonly dropCharacter: number
  readonly characterLabel: string
  readonly gustLevel: number
  readonly params: RainAtmosphereParams
}

export interface BokehLightSpec {
  readonly x: number
  readonly y: number
  readonly size: number
  readonly colorIdx: 1 | 2 | 3
  readonly opacity: number
  readonly blur: number
  readonly big: boolean
  readonly phase: number
}

export interface RefractLightSpec {
  readonly x: number
  readonly y: number
  readonly size: number
  readonly colorIdx: 1 | 2 | 3
  readonly opacity: number
  readonly blur: number
}

export interface SurfaceSample {
  mu: number
  wet: number
  pinSite: number
  gradX: number
  wetGradX: number
}

export interface ThemeBackdropTokens {
  readonly baseTop: RgbaTuple
  readonly baseMid: RgbaTuple
  readonly baseBot: RgbaTuple
  readonly farHaze: RgbaTuple
  readonly farCool: RgbaTuple
  readonly bokeh1: RgbaTuple
  readonly bokeh2: RgbaTuple
  readonly bokeh3: RgbaTuple
  readonly warm: RgbaTuple
  readonly grain: number
  readonly readColW: number
}

export interface BackdropSourceSpec {
  readonly kind: BackdropSourceKind
  readonly presetId: BackdropPresetId
  readonly backdropBaseUrl?: string
  readonly timePhase?: RainTimePhase
  readonly weatherKind?: RainWeatherKind
  readonly nightImageUrl?: string | null
  readonly dayImageUrl?: string | null
  readonly customImageUrl?: string | null
  readonly customVideoUrl?: string | null
  readonly videoTargetFps?: number
}

export interface BackdropEnvironmentState {
  readonly dayMix: number
  readonly timePhase?: RainTimePhase
  readonly clearMix: number
  readonly rainEnabled: boolean
  readonly cloudTime: number
  readonly themeTintStrength: number
  readonly dayLuminanceCeiling: number
  readonly glassClarity?: number
  readonly boostBg: boolean
  readonly bgBlur: number
  readonly bokehBrightness: number
  readonly refractContrast: number
  readonly reducedMotion: boolean
  readonly qualityTier: RainQualityTier
}

export interface BackdropTextures {
  readonly foggy: WebGLTexture
  readonly wiped: WebGLTexture
  readonly refract: WebGLTexture
}

export interface BackdropProvider {
  readonly kind: BackdropSourceKind
  readonly resolvedKind: BackdropSourceKind
  readonly isDynamic: boolean
  resize(
    bgW: number,
    bgH: number,
    refW: number,
    refH: number,
    cssW: number,
    cssH: number,
    wipedW?: number,
    wipedH?: number,
  ): void
  bake(scene: BackdropEnvironmentState): BackdropSourceKind
  update(nowMs: number, dtSec: number, scene: BackdropEnvironmentState): boolean
  setHidden(hidden: boolean): void
  getTextures(): BackdropTextures | null
  destroy(): void
}

export interface RainCleanZoneRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export interface RainSpeedSnapshot {
  readonly mainTotal: number
  readonly mainStill: number
  readonly mainSlow: number
  readonly mainMid: number
  readonly mainFast: number
  readonly mainCeiling: number
  readonly largeTotal: number
  readonly largeMoving: number
  readonly trailCount: number
  readonly maxVy: number
}

export interface RainRadiusQuantiles {
  readonly count: number
  readonly p50: number
  readonly p90: number
  readonly p95: number
  readonly max: number
}

export interface RainPerfSnapshot {
  readonly samples: number
  readonly fps: number
  readonly avgFrameIntervalMs: number
  readonly avgCpuSimMs: number
  readonly avgScriptRenderMs: number
  readonly avgGpuMs: number | null
  readonly activeDrops: number
  readonly largeDrops: number
  readonly quality: RainQualityTier
  readonly qualityReason: string
  readonly backdropSource: BackdropSourceKind
  readonly resolvedBackdrop: BackdropSourceKind
  readonly rainEnabled: boolean
  readonly rendererName: string
  readonly width: number
  readonly height: number
  readonly waterWidth: number
  readonly waterHeight: number
}

export interface RainPhysicsAuditResult {
  readonly preset: 0 | 1 | 2 | 3 | 4
  readonly durationSec: number
  readonly ticks: number
  readonly upwardNonMergeMoves: number
  readonly internalUpwardSteps: number
  readonly totalMerges: number
  readonly overlapSamples: number
  readonly persistentOverlapRunsOver200ms: number
  readonly burrSamples: number
  readonly maxBurrsInFrame: number
  readonly stationaryShrinkSteps: number
  readonly rapidShrink12To4In3s: number
  readonly volShedTotal: number
  readonly volTrailSpawned: number
  readonly liveTailBudget: number
  readonly trailVolConservationRatio: number
  readonly trailVolWithLiveBudgetRatio: number
  readonly trailGapCount: number
  readonly trailGapMean: number
  readonly trailSpacingCV: number
  readonly radiusQuantiles: RainRadiusQuantiles
}

export interface WeatherCurvePoint {
  readonly t: number
  readonly intensity: number
  readonly eave: number
  readonly humidity: number
  readonly regime: WeatherRegimeId
}

export interface WeatherCurveAuditResult {
  readonly seed: number
  readonly durationSec: number
  readonly startRegime: WeatherRegimeId
  readonly startIntensity: number
  readonly maxSlewNormalPerMin: number
  readonly maxSlewSquallPerMin: number
  readonly directSquallLullJumps: number
  readonly points: readonly WeatherCurvePoint[]
}

export type RealWeatherUnavailableReason = 'no-city' | 'service-error' | 'stale'

export type RealWeatherUnavailableReasonKey =
  | 'home.env.realWeather.noCity'
  | 'home.env.realWeather.serviceError'
  | 'home.env.realWeather.stale'

export interface RealWeatherFeedSnapshot {
  readonly city?: string | null
  readonly status?: 'ok' | 'error'
  readonly weatherKind?: RainWeatherKind | null
  readonly updatedAtMs?: number | null
  readonly errorMessage?: string | null
}

export interface RealWeatherEvaluation {
  readonly available: boolean
  readonly reason: RealWeatherUnavailableReason | null
  readonly reasonKey: RealWeatherUnavailableReasonKey | null
  readonly resolvedWeather: RainWeatherKind | null
}

export interface WindowEnvironmentSettings {
  readonly timeMode: WindowTimeMode
  readonly weatherMode: WindowWeatherMode
  readonly rainEnabled: boolean
  readonly backdropSource: BackdropSourceKind
  readonly backdropPresetId: BackdropPresetId
  readonly qualityTier: QualityPreference
  readonly themeTintStrength: number
  readonly dayLuminanceCeiling: number
  readonly glassClarity: number
  readonly foregroundDensity: ForegroundDensity
  readonly hideAwayWhenEmpty: boolean
}

export interface WindowEnvironmentCustomMedia {
  readonly customImageUrl: string | null
  readonly customImageName: string | null
  readonly customVideoUrl: string | null
  readonly customVideoName: string | null
}

export interface ShuffleAxisState<T extends string> {
  readonly current: T
  readonly remainingDwellMs: number
  readonly totalDwellMs: number
}

export interface WindowEnvironmentState {
  readonly settings: WindowEnvironmentSettings
  readonly media: WindowEnvironmentCustomMedia
  readonly resolvedTime: RainTimeOfDay
  readonly resolvedTimePhase: RainTimePhase
  readonly resolvedWeather: RainWeatherKind
  readonly effectiveRainActive: boolean
  readonly realWeatherFeed: RealWeatherFeedSnapshot | null
  readonly realWeatherEvaluation: RealWeatherEvaluation
  readonly realWeatherFallbackActive: boolean
  readonly hidden: boolean
  readonly timeShuffle: ShuffleAxisState<RainTimeOfDay>
  readonly timePhaseShuffle: ShuffleAxisState<RainTimePhase>
  readonly weatherShuffle: ShuffleAxisState<RainWeatherKind>
}

export interface CustomMediaSetOptions {
  readonly ownsObjectUrl?: boolean
  readonly activate?: boolean
}

export interface WindowEnvironmentStoreOptions {
  readonly storage?: StorageLike | null
  readonly now?: () => number
  readonly random?: () => number
  readonly seed?: number
  readonly initialRealWeatherFeed?: RealWeatherFeedSnapshot | null
  readonly revokeObjectURL?: (url: string) => void
}

export interface WindowEnvironmentStore {
  readonly state: HostObservable<WindowEnvironmentState>
  getState(): WindowEnvironmentState
  updateSettings(patch: Partial<WindowEnvironmentSettings>): void
  resetSettings(): void
  setTimeMode(mode: WindowTimeMode): void
  setWeatherMode(mode: WindowWeatherMode): void
  setRainEnabled(enabled: boolean): void
  setBackdropSource(source: BackdropSourceKind): void
  setBackdropPresetId(presetId: BackdropPresetId): void
  setQualityTier(tier: QualityPreference): void
  setThemeTintStrength(strength: number): void
  setDayLuminanceCeiling(ceiling: number): void
  setGlassClarity(clarity: number): void
  setForegroundDensity(density: ForegroundDensity): void
  setHideAwayWhenEmpty(hide: boolean): void
  setCustomImage(
    url: string | null,
    name?: string | null,
    options?: CustomMediaSetOptions,
  ): void
  clearCustomImage(): void
  setCustomVideo(
    url: string | null,
    name?: string | null,
    options?: CustomMediaSetOptions,
  ): void
  clearCustomVideo(): void
  setRealWeatherFeed(feed: RealWeatherFeedSnapshot | null, nowMs?: number): void
  setHidden(hidden: boolean, nowMs?: number): void
  advanceClock(dtMs: number, nowMs?: number): void
  syncClock(nowMs?: number): void
  rerollShuffle(axis?: 'time' | 'weather' | 'both', nowMs?: number): void
  dispose(): void
}
