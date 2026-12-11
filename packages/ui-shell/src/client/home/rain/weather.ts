/*
 * 4D Living Weather Engine (semi-Markov macro regimes, causal window-eave & glass-humidity
 * lag reservoirs, independent drop-character axis, zero-bias micro-gust envelope, strict
 * natural slew-rate limiting, and smooth Clear drying support).
 */
import {
  clamp01,
  createXorShift,
  generateStartupSeed,
  lerp,
  quintic,
  smoothstep,
  valueNoise1D,
} from './noise.js'
import type {
  RainAtmosphereParams,
  RainWeatherKind,
  WeatherCurveAuditResult,
  WeatherCurvePoint,
  WeatherRegimeId,
  WeatherRegimeSpec,
  WeatherRegimeTransition,
  WeatherSnapshot,
} from './types.js'

// Natural 1x slew-rate limits (with headroom below 0.38/min normal & 0.56/min squall red lines)
export const MAX_SLEW_NORMAL_PER_SEC = 0.34 / 60.0
export const MAX_SLEW_SQUALL_PER_SEC = 0.5 / 60.0

export const WEATHER_REGIMES: Readonly<Record<WeatherRegimeId, WeatherRegimeSpec>> =
  Object.freeze({
    lull: Object.freeze({
      id: 'lull',
      presetId: 0,
      label: '雨歇 · 残滴',
      shortLabel: '雨歇',
      iMin: 0.02,
      iMax: 0.075,
      defaultI: 0.04,
      dwellMin: 55,
      dwellMax: 115,
      transitions: Object.freeze<readonly WeatherRegimeTransition[]>([
        { id: 'drizzle', w: 0.72 },
        { id: 'moderate', w: 0.28 },
      ]),
    }),
    drizzle: Object.freeze({
      id: 'drizzle',
      presetId: 1,
      label: '细雨',
      shortLabel: '细雨',
      iMin: 0.19,
      iMax: 0.34,
      defaultI: 0.26,
      dwellMin: 80,
      dwellMax: 170,
      transitions: Object.freeze<readonly WeatherRegimeTransition[]>([
        { id: 'moderate', w: 0.58 },
        { id: 'lull', w: 0.26 },
        { id: 'shower', w: 0.16 },
      ]),
    }),
    moderate: Object.freeze({
      id: 'moderate',
      presetId: 2,
      label: '中雨',
      shortLabel: '中雨',
      iMin: 0.44,
      iMax: 0.62,
      defaultI: 0.52,
      dwellMin: 85,
      dwellMax: 185,
      transitions: Object.freeze<readonly WeatherRegimeTransition[]>([
        { id: 'shower', w: 0.44 },
        { id: 'drizzle', w: 0.36 },
        { id: 'lull', w: 0.11 },
        { id: 'squall', w: 0.09 },
      ]),
    }),
    shower: Object.freeze({
      id: 'shower',
      presetId: 3,
      label: '阵雨',
      shortLabel: '阵雨',
      iMin: 0.7,
      iMax: 0.85,
      defaultI: 0.78,
      dwellMin: 70,
      dwellMax: 150,
      transitions: Object.freeze<readonly WeatherRegimeTransition[]>([
        { id: 'moderate', w: 0.48 },
        { id: 'squall', w: 0.3 },
        { id: 'drizzle', w: 0.22 },
      ]),
    }),
    squall: Object.freeze({
      id: 'squall',
      presetId: 4,
      label: '骤雨',
      shortLabel: '骤雨',
      iMin: 0.89,
      iMax: 0.99,
      defaultI: 0.95,
      dwellMin: 48,
      dwellMax: 98,
      transitions: Object.freeze<readonly WeatherRegimeTransition[]>([
        { id: 'shower', w: 0.68 },
        { id: 'moderate', w: 0.32 },
      ]),
    }),
  })

export const REGIME_ORDER: readonly WeatherRegimeId[] = Object.freeze([
  'lull',
  'drizzle',
  'moderate',
  'shower',
  'squall',
])

export function weatherPresetLabel(intensity: number, lang: 'zh' | 'en' = 'zh'): string {
  if (lang === 'en') {
    if (intensity < 0.13) return 'Lull · Residual drops'
    if (intensity < 0.39) return 'Drizzle'
    if (intensity < 0.66) return 'Moderate rain'
    if (intensity < 0.87) return 'Shower'
    return 'Squall'
  }
  if (intensity < 0.13) return '雨歇 · 残滴'
  if (intensity < 0.39) return '细雨'
  if (intensity < 0.66) return '中雨'
  if (intensity < 0.87) return '阵雨'
  return '骤雨'
}

export function dropCharacterLabel(character: number, lang: 'zh' | 'en' = 'zh'): string {
  if (lang === 'en') {
    if (character < 0.34) return 'Fine'
    if (character < 0.67) return 'Balanced'
    return 'Heavy'
  }
  if (character < 0.34) return '细密'
  if (character < 0.67) return '匀润'
  return '豆大'
}

function pickWeighted(
  rand: () => number,
  items: readonly WeatherRegimeTransition[],
): WeatherRegimeId {
  let total = 0
  for (let i = 0; i < items.length; i++) total += items[i]!.w
  let roll = rand() * total
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    roll -= item.w
    if (roll <= 0) return item.id
  }
  return items[items.length - 1]!.id
}

/**
 * Maps the 4 living atmospheric variables onto strictly atmospheric simulation inputs
 * without ever mutating locked gravity, glass friction, surface tension, or optical constants.
 * Optional `clearProgress` in [0, 1] smoothly dries rain, eave drips, micro-condensation,
 * and rain streaks to 0 when transitioning into Clear mode.
 */
export function mapAtmosphereToParams(
  intensity: number,
  eaveReservoir: number,
  paneHumidity: number,
  dropCharacter: number,
  gustLevel: number,
  clearProgress = 0,
): RainAtmosphereParams {
  const I = clamp01(intensity)
  const eave = clamp01(eaveReservoir)
  const hum = clamp01(paneHumidity)
  const ch = clamp01(dropCharacter)
  const gust = clamp01(gustLevel)
  const clearP = clamp01(clearProgress)

  const baseRain =
    I < 0.1
      ? lerp(0.015, 0.12, I / 0.1)
      : lerp(0.12, 1.92, Math.pow((I - 0.1) / 0.9, 0.96))
  const gustPulse = lerp(0.86, 1.16, gust)
  const rawRainRate = Math.max(0.01, Math.min(2.2, baseRain * gustPulse))

  const rawTopFeedRate =
    eave < 0.04 ? 0.0 : clamp01(Math.pow((eave - 0.04) / 0.96, 1.12) * 1.05)

  const maxR = Math.max(
    15.0,
    Math.min(24.0, lerp(16.8, 22.8, Math.pow(I, 0.85)) + lerp(-1.8, 2.0, ch)),
  )

  const rawMicroDensity = Math.max(
    0.2,
    Math.min(1.85, lerp(0.22, 1.56, Math.pow(hum, 0.92)) + (1.0 - ch) * 0.12),
  )

  const streakBase =
    I < 0.09
      ? lerp(0.0, 0.06, I / 0.09)
      : lerp(0.06, 1.18, Math.pow((I - 0.09) / 0.91, 1.15))
  const rawStreakDensity = Math.max(
    0.0,
    Math.min(1.65, streakBase * lerp(0.72, 1.32, gust)),
  )

  const fogRecoverySpeed = lerp(0.76, 1.16, hum)

  if (clearP <= 1e-4) {
    return {
      rainRate: rawRainRate,
      topFeedRate: rawTopFeedRate,
      maxR,
      dropCharacter: ch,
      microDensity: rawMicroDensity,
      streakDensity: rawStreakDensity,
      fogRecoverySpeed,
      gustLevel: gust,
    }
  }

  const dryComplete = clearP >= 0.995
  const wetSupply = dryComplete ? 0 : Math.pow(1.0 - clearP, 1.65)
  const microSupply = dryComplete ? 0 : 1.0 - clearP

  return {
    rainRate: rawRainRate * wetSupply,
    topFeedRate: rawTopFeedRate * wetSupply,
    maxR,
    dropCharacter: ch,
    microDensity: rawMicroDensity * microSupply,
    streakDensity: rawStreakDensity * wetSupply,
    fogRecoverySpeed: lerp(fogRecoverySpeed, 1.35, clearP),
    gustLevel: gust * (1.0 - clearP),
  }
}

export class WeatherEngine {
  readonly seed: number
  private readonly rand: () => number
  private readonly noiseOffset: number

  elapsedSec = 0
  private weatherKind: RainWeatherKind = 'rain'
  private clearProgress = 0
  private lastRainRegimeId: WeatherRegimeId

  regimeId: WeatherRegimeId
  targetRegimeId: WeatherRegimeId
  intensity: number
  rawTargetI: number
  private transFromI: number
  private transToI: number
  private transElapsed = 0
  private transDur = 0
  private manualFast = false
  private dwellRemaining: number

  dropCharacter: number
  private charFrom: number
  private charTo: number
  private charElapsed = 0
  private charDur = 0
  private charDwell: number

  eaveReservoir: number
  paneHumidity: number
  gustLevel: number

  constructor(seed?: number, initialRegimeId: WeatherRegimeId = 'shower') {
    this.seed =
      seed != null && Number.isFinite(seed)
        ? (seed >>> 0) || 133742
        : generateStartupSeed()
    this.rand = createXorShift(this.seed)
    this.noiseOffset = (this.seed % 9973) * 0.37 + 17.1

    const initDef = WEATHER_REGIMES[initialRegimeId] ?? WEATHER_REGIMES.shower
    this.regimeId = initDef.id
    this.targetRegimeId = initDef.id
    this.lastRainRegimeId = initDef.id
    this.intensity = initDef.defaultI
    this.rawTargetI = this.intensity
    this.transFromI = this.intensity
    this.transToI = this.intensity
    this.dwellRemaining = this.sampleDwell(initDef.id) * (0.55 + this.rand() * 0.45)

    this.dropCharacter = initDef.id === 'shower' ? 0.64 : 0.5
    this.charFrom = this.dropCharacter
    this.charTo = this.dropCharacter
    this.charDwell = 65 + this.rand() * 95

    this.eaveReservoir =
      initDef.id === 'shower' ? 0.8 : clamp01(Math.pow(this.intensity, 0.85))
    this.paneHumidity =
      initDef.id === 'shower'
        ? 0.86
        : clamp01(
            0.24 +
              0.72 * Math.pow(this.intensity, 0.78) +
              (1.0 - this.dropCharacter) * 0.12,
          )
    this.gustLevel = this.evalGust(0, this.intensity)
  }

  getWeatherKind(): RainWeatherKind {
    return this.weatherKind
  }

  private sampleRegimeIntensity(id: WeatherRegimeId): number {
    const def = WEATHER_REGIMES[id] ?? WEATHER_REGIMES.moderate
    return lerp(def.iMin, def.iMax, 0.18 + this.rand() * 0.64)
  }

  private sampleDwell(id: WeatherRegimeId): number {
    const def = WEATHER_REGIMES[id] ?? WEATHER_REGIMES.moderate
    return lerp(def.dwellMin, def.dwellMax, this.rand())
  }

  private evalGust(tSec: number, intensity: number): number {
    const s = this.noiseOffset
    const g1 = valueNoise1D(tSec / 13.5, s + 41.3)
    const g2 = valueNoise1D(tSec / 27.1, s + 219.7)
    const g3 = valueNoise1D(tSec / 53.0, s + 601.1)
    const raw = clamp01((g1 * 0.5 + g2 * 0.34 + g3 * 0.16 - 0.16) / 0.68)
    return raw * smoothstep(0.04, 0.32, intensity)
  }

  private beginTransition(
    nextId: WeatherRegimeId,
    customDur: number | null,
    isManualFast: boolean,
  ): void {
    const def = WEATHER_REGIMES[nextId] ?? WEATHER_REGIMES.moderate
    this.targetRegimeId = def.id
    this.lastRainRegimeId = def.id
    this.transFromI = this.intensity
    this.transToI = this.sampleRegimeIntensity(def.id)
    this.transElapsed = 0
    this.manualFast = isManualFast

    if (customDur !== null) {
      this.transDur = Math.max(0.5, customDur)
    } else {
      const dI = Math.abs(this.transToI - this.transFromI)
      const squallSide = this.transFromI > 0.74 && this.transToI > 0.74
      const budgetSlope = squallSide
        ? MAX_SLEW_SQUALL_PER_SEC
        : MAX_SLEW_NORMAL_PER_SEC
      const minNaturalDur = (1.875 * dI) / Math.max(1e-4, budgetSlope * 0.85)
      this.transDur = Math.max(minNaturalDur, lerp(42.0, 82.0, this.rand()))
    }
    this.dwellRemaining = this.sampleDwell(def.id)

    if (this.rand() < 0.55) {
      const bias =
        def.id === 'drizzle' ? 0.25 : def.id === 'squall' ? 0.72 : 0.5
      const nextChar = clamp01(lerp(this.rand(), bias, 0.38))
      this.charFrom = this.dropCharacter
      this.charTo = nextChar
      this.charElapsed = 0
      this.charDur = Math.max(this.transDur * 1.25, 18.0)
      this.charDwell = 70 + this.rand() * 100
    }
  }

  /**
   * Steers the weather engine between `'rain'` and `'clear'`.
   * In Clear mode, smoothly drives intensity -> 0 and microDensity -> 0 so FS_MICRO_FADE
   * (`mDens < 0.36`) dries the glass organically; with `immediate: true`, settles on frame 0.
   */
  setWeatherKind(kind: RainWeatherKind, immediate = false): WeatherSnapshot {
    if (kind !== 'rain' && kind !== 'clear') return this.getSnapshot()
    const prevKind = this.weatherKind
    this.weatherKind = kind

    if (kind === 'clear') {
      if (this.regimeId !== 'lull') {
        this.lastRainRegimeId = this.regimeId
      }
      this.transDur = 0
      this.transElapsed = 0
      this.manualFast = false
      if (immediate) {
        this.clearProgress = 1.0
        this.intensity = 0.0
        this.rawTargetI = 0.0
        this.eaveReservoir = 0.0
        this.paneHumidity = 0.0
        this.gustLevel = 0.0
      }
      return this.getSnapshot()
    }

    // Returning to 'rain'
    const resumeId =
      this.lastRainRegimeId && this.lastRainRegimeId !== 'lull'
        ? this.lastRainRegimeId
        : 'shower'
    if (immediate) {
      this.clearProgress = 0.0
      return this.setRegime(resumeId, true)
    }

    if (prevKind === 'clear' || this.clearProgress > 0.05) {
      this.beginTransition(resumeId, 4.0, true)
    }
    return this.getSnapshot()
  }

  /**
   * Smoothly advances to a distinct next weather regime.
   */
  nextRegime(fastDur = 3.6): WeatherSnapshot {
    this.weatherKind = 'rain'
    const curId = this.transDur > 0 ? this.targetRegimeId : this.regimeId
    const curDef = WEATHER_REGIMES[curId] ?? WEATHER_REGIMES.moderate
    const picked = pickWeighted(this.rand, curDef.transitions)
    const nextId =
      picked === curId
        ? REGIME_ORDER[(REGIME_ORDER.indexOf(curId) + 1) % REGIME_ORDER.length]!
        : picked
    this.beginTransition(nextId, fastDur, true)
    return this.getSnapshot()
  }

  /**
   * Jumps or smoothly steers to a named regime.
   */
  setRegime(
    regimeId: WeatherRegimeId,
    immediate = false,
    customCharacter?: number,
  ): WeatherSnapshot {
    const def = WEATHER_REGIMES[regimeId]
    if (!def) return this.getSnapshot()
    this.weatherKind = 'rain'
    this.lastRainRegimeId = def.id

    if (immediate) {
      this.clearProgress = 0.0
      this.regimeId = def.id
      this.targetRegimeId = def.id
      this.intensity = def.defaultI
      this.rawTargetI = this.intensity
      this.transFromI = this.intensity
      this.transToI = this.intensity
      this.transElapsed = 0
      this.transDur = 0
      this.manualFast = false
      this.dwellRemaining = this.sampleDwell(def.id)
      if (customCharacter != null) {
        this.dropCharacter = clamp01(customCharacter)
        this.charFrom = this.dropCharacter
        this.charTo = this.dropCharacter
        this.charDur = 0
      }
      this.eaveReservoir = clamp01(Math.pow(this.intensity, 0.85))
      this.paneHumidity = clamp01(
        0.24 +
          0.72 * Math.pow(this.intensity, 0.78) +
          (1.0 - this.dropCharacter) * 0.12,
      )
      this.gustLevel = this.evalGust(this.elapsedSec, this.intensity)
    } else {
      this.beginTransition(def.id, 3.6, true)
      if (customCharacter != null) {
        this.charFrom = this.dropCharacter
        this.charTo = clamp01(customCharacter)
        this.charElapsed = 0
        this.charDur = 4.0
      }
    }
    return this.getSnapshot()
  }

  step(dtSec: number): WeatherSnapshot {
    const dt = Math.max(0, dtSec || 0)
    if (dt <= 0) return this.getSnapshot()

    let rem = dt
    while (rem > 1e-6) {
      const sub = Math.min(0.25, rem)
      rem -= sub
      this.stepSub(sub)
    }
    return this.getSnapshot()
  }

  private stepSub(dt: number): void {
    this.elapsedSec += dt

    if (this.weatherKind === 'clear') {
      // Smooth Clear drying: intensity, eave runoff, and pane humidity converge to 0
      this.rawTargetI = 0
      const iAlpha = 1.0 - Math.exp(-dt / 3.0)
      this.intensity += (0 - this.intensity) * iAlpha
      if (this.intensity < 1e-4) this.intensity = 0

      const clearAlpha = 1.0 - Math.exp(-dt / 3.4)
      this.clearProgress += (1.0 - this.clearProgress) * clearAlpha
      if (this.clearProgress > 0.997) this.clearProgress = 1.0

      const eaveAlpha = 1.0 - Math.exp(-dt / 4.2)
      this.eaveReservoir += (0 - this.eaveReservoir) * eaveAlpha
      if (this.eaveReservoir < 1e-4) this.eaveReservoir = 0

      const humAlpha = 1.0 - Math.exp(-dt / 4.8)
      this.paneHumidity += (0 - this.paneHumidity) * humAlpha
      if (this.paneHumidity < 1e-4) this.paneHumidity = 0

      this.gustLevel = this.evalGust(this.elapsedSec, this.intensity) * (1.0 - this.clearProgress)
      return
    }

    // Smooth recovery from Clear back to Rain
    if (this.clearProgress > 0) {
      const wakeAlpha = 1.0 - Math.exp(-dt / 1.8)
      this.clearProgress += (0 - this.clearProgress) * wakeAlpha
      if (this.clearProgress < 0.002) this.clearProgress = 0
    }

    // 1. Macro Semi-Markov Regime Progression with Smooth Low-Pass + Hard Natural Slew-Rate Limiter
    let desiredI = this.intensity
    if (this.transDur > 0) {
      this.transElapsed += dt
      const u = clamp01(this.transElapsed / this.transDur)
      const s = quintic(u)
      desiredI = lerp(this.transFromI, this.transToI, s)
      if (u >= 0.5) this.regimeId = this.targetRegimeId
      if (u >= 1.0) {
        this.regimeId = this.targetRegimeId
        desiredI = this.transToI
        this.transDur = 0
        this.transElapsed = 0
        this.manualFast = false
      }
    } else {
      this.dwellRemaining -= dt
      const def = WEATHER_REGIMES[this.regimeId] ?? WEATHER_REGIMES.moderate
      const breath =
        (valueNoise1D(this.elapsedSec / 34.0, this.noiseOffset + 911.3) - 0.5) *
        0.056
      const center = clamp01(this.transToI + breath)
      desiredI = Math.max(def.iMin, Math.min(def.iMax, center))

      if (this.dwellRemaining <= 0) {
        const nextId = pickWeighted(this.rand, def.transitions)
        this.beginTransition(nextId, null, false)
      }
    }

    this.rawTargetI = desiredI
    if (this.manualFast) {
      this.intensity = desiredI
    } else {
      const lpAlpha = 1.0 - Math.exp(-dt / 4.2)
      const proposed = this.intensity + (desiredI - this.intensity) * lpAlpha
      const inSquall =
        this.intensity > 0.74 &&
        (desiredI > 0.74 ||
          this.regimeId === 'squall' ||
          this.targetRegimeId === 'squall')
      const maxDelta =
        (inSquall ? MAX_SLEW_SQUALL_PER_SEC : MAX_SLEW_NORMAL_PER_SEC) * dt
      const delta = proposed - this.intensity
      if (delta > maxDelta) this.intensity += maxDelta
      else if (delta < -maxDelta) this.intensity -= maxDelta
      else this.intensity = proposed
      this.intensity = clamp01(this.intensity)
    }

    // 2. Independent Drop-Character Drift (2-4 min slow evolution)
    if (this.charDur > 0) {
      this.charElapsed += dt
      const cu = clamp01(this.charElapsed / this.charDur)
      this.dropCharacter = lerp(this.charFrom, this.charTo, quintic(cu))
      if (cu >= 1.0) {
        this.dropCharacter = this.charTo
        this.charDur = 0
        this.charElapsed = 0
      }
    } else {
      this.charDwell -= dt
      if (this.charDwell <= 0) {
        this.charFrom = this.dropCharacter
        this.charTo = 0.08 + this.rand() * 0.84
        this.charElapsed = 0
        this.charDur = lerp(26.0, 52.0, this.rand())
        this.charDwell = lerp(65.0, 145.0, this.rand())
      }
    }

    // 3. Causal Physical Lag Reservoirs
    const targetEave = clamp01(Math.pow(this.intensity, 0.84) * 1.04)
    const tauEave = targetEave > this.eaveReservoir ? 16.0 : 18.5
    this.eaveReservoir +=
      (targetEave - this.eaveReservoir) * (1.0 - Math.exp(-dt / tauEave))

    const targetHum = clamp01(
      0.2 +
        0.76 * Math.pow(this.intensity, 0.78) +
        (1.0 - this.dropCharacter) * 0.14,
    )
    const tauHum = targetHum > this.paneHumidity ? 34.0 : 52.0
    this.paneHumidity +=
      (targetHum - this.paneHumidity) * (1.0 - Math.exp(-dt / tauHum))

    // 4. Zero-bias Micro-Gust Envelope
    this.gustLevel = this.evalGust(this.elapsedSec, this.intensity)
  }

  getSnapshot(): WeatherSnapshot {
    const def = WEATHER_REGIMES[this.regimeId] ?? WEATHER_REGIMES.moderate
    const targetDef = WEATHER_REGIMES[this.targetRegimeId] ?? def
    const transitioning = this.transDur > 0
    const params = mapAtmosphereToParams(
      this.intensity,
      this.eaveReservoir,
      this.paneHumidity,
      this.dropCharacter,
      this.gustLevel,
      this.clearProgress,
    )
    return {
      seed: this.seed,
      elapsedSec: this.elapsedSec,
      weatherKind: this.weatherKind,
      clearProgress: this.clearProgress,
      regimeId: def.id,
      label: this.weatherKind === 'clear' ? '晴' : def.label,
      shortLabel: this.weatherKind === 'clear' ? '晴' : def.shortLabel,
      targetRegimeId: targetDef.id,
      targetLabel: targetDef.shortLabel,
      transitioning,
      transitionProgress: transitioning
        ? clamp01(this.transElapsed / this.transDur)
        : 1.0,
      intensity: this.intensity,
      eaveReservoir: this.eaveReservoir,
      paneHumidity: this.paneHumidity,
      dropCharacter: this.dropCharacter,
      characterLabel: dropCharacterLabel(this.dropCharacter),
      gustLevel: this.gustLevel,
      params,
    }
  }
}

/**
 * Deterministic headless weather curve auditor for CI regression tests.
 */
export function sampleWeatherCurve(
  durationSec = 1800,
  stepSec = 1,
  seed = 20261128,
  initialRegimeId: WeatherRegimeId = 'shower',
): WeatherCurveAuditResult {
  const dur = Math.max(1, durationSec)
  const dt = Math.max(0.1, stepSec)
  const eng = new WeatherEngine(seed, initialRegimeId)
  const points: WeatherCurvePoint[] = []
  let maxSlewNormalPerMin = 0
  let maxSlewSquallPerMin = 0
  let directSquallLullJumps = 0
  let prevSnap = eng.getSnapshot()

  points.push({
    t: 0,
    intensity: Number(prevSnap.intensity.toFixed(4)),
    eave: Number(prevSnap.eaveReservoir.toFixed(4)),
    humidity: Number(prevSnap.paneHumidity.toFixed(4)),
    regime: prevSnap.regimeId,
  })

  for (let t = dt; t <= dur + 1e-6; t += dt) {
    const snap = eng.step(dt)
    const ratePerMin = Math.abs(snap.intensity - prevSnap.intensity) * (60.0 / dt)
    const inSquall = prevSnap.intensity > 0.74 && snap.intensity > 0.74
    if (inSquall) {
      if (ratePerMin > maxSlewSquallPerMin) maxSlewSquallPerMin = ratePerMin
    } else {
      if (ratePerMin > maxSlewNormalPerMin) maxSlewNormalPerMin = ratePerMin
    }
    if (
      (prevSnap.regimeId === 'squall' && snap.regimeId === 'lull') ||
      (prevSnap.regimeId === 'lull' && snap.regimeId === 'squall')
    ) {
      directSquallLullJumps++
    }
    points.push({
      t: Math.round(t),
      intensity: Number(snap.intensity.toFixed(4)),
      eave: Number(snap.eaveReservoir.toFixed(4)),
      humidity: Number(snap.paneHumidity.toFixed(4)),
      regime: snap.regimeId,
    })
    prevSnap = snap
  }

  return {
    seed: eng.seed,
    durationSec: dur,
    startRegime: points[0]!.regime,
    startIntensity: points[0]!.intensity,
    maxSlewNormalPerMin: Number(maxSlewNormalPerMin.toFixed(4)),
    maxSlewSquallPerMin: Number(maxSlewSquallPerMin.toFixed(4)),
    directSquallLullJumps,
    points,
  }
}
