/*
 * Physically grounded rain-on-glass CPU fluid-contact simulation (v7 port).
 *
 * Preserves all 11 §6 physical invariants verbatim:
 *  1. Furmidge / Bond-number stick-slip mechanics & wide R_crit spatial bandwidth
 *  2. Authentic droplet provenance (airborne impacts + causal top-eave overhang drips)
 *  3. High-resolution wet rivulet channeling (192x108 SurfaceField)
 *  4. Plateau-Rayleigh irregular defect-pinned residual beads with conserved volume
 *  5. 2-zone 4-pass momentum-conserving 3D spherical-cap coalescence & hard vy >= 0
 */
import {
  clamp,
  createXorShift,
  lerp,
  smoothstep,
  squallEnvelope,
  SurfaceField,
  windTilt,
} from './noise.js'
import { mapAtmosphereToParams } from './weather.js'
import type {
  RainCleanZoneRect,
  RainOpticsConstants,
  RainPhysicsAuditResult,
  RainPhysicsConstants,
  RainPresetSpec,
  RainRadiusQuantiles,
  RainSimParams,
  RainSpeedSnapshot,
  SurfaceSample,
  WeatherRegimeId,
} from './types.js'

export const MAX_DROPS = 1800
export const MAX_MICRO_QUEUE = 1280
export const MAX_ERASE_QUEUE = 2400
export const MAX_TRAIL_QUEUE = 2400
export const REF_AREA_MP = (2560 * 1440) / 1e6 // 3.6864 MP

// Layer 1 — Locked Physical & Optical Constants (never drift with weather)
export const FIXED_PHYSICS: RainPhysicsConstants = Object.freeze({
  fallSpeed: 0.94,
  frictionStrength: 0.98,
  coalesceTendency: 1.22,
  trailLength: 1.02,
  minR: 3.0,
})

export const FIXED_OPTICS: RainOpticsConstants = Object.freeze({
  fogRecoverySpeed: 1.0,
  refractStrength: 1.15,
  refractContrast: 1.85,
  dropDepth: 1.0,
  metaballBridge: 1.0,
  bgBlur: 1.18,
  bokehBrightness: 1.36,
  centerSparse: 0.62,
})

export const FIXED_CONSTANTS: RainPhysicsConstants & RainOpticsConstants = Object.freeze({
  ...FIXED_PHYSICS,
  ...FIXED_OPTICS,
})

function makeRegimePreset(
  presetId: 0 | 1 | 2 | 3 | 4,
  name: string,
  regimeId: WeatherRegimeId,
  intensity: number,
  eave: number,
  humidity: number,
  dropChar: number,
  gust: number,
): RainPresetSpec {
  const atmo = mapAtmosphereToParams(intensity, eave, humidity, dropChar, gust)
  return Object.freeze({
    presetId,
    name,
    regimeId,
    intensity,
    eaveReservoir: eave,
    paneHumidity: humidity,
    ...FIXED_CONSTANTS,
    ...atmo,
  })
}

export const PRESETS: Readonly<Record<0 | 1 | 2 | 3 | 4, RainPresetSpec>> = Object.freeze({
  0: makeRegimePreset(0, '雨歇', 'lull', 0.04, 0.16, 0.34, 0.42, 0.05),
  1: makeRegimePreset(1, '细雨', 'drizzle', 0.26, 0.28, 0.54, 0.32, 0.24),
  2: makeRegimePreset(2, '中雨', 'moderate', 0.52, 0.54, 0.72, 0.5, 0.48),
  3: makeRegimePreset(3, '阵雨', 'shower', 0.78, 0.8, 0.86, 0.64, 0.66),
  4: makeRegimePreset(4, '骤雨', 'squall', 0.95, 0.96, 0.95, 0.78, 0.84),
})

export const PRESET_BY_REGIME: Readonly<Record<WeatherRegimeId, RainPresetSpec>> =
  Object.freeze({
    lull: PRESETS[0],
    drizzle: PRESETS[1],
    moderate: PRESETS[2],
    shower: PRESETS[3],
    squall: PRESETS[4],
  })

export interface RainSimStats {
  upwardMoves: number
  merges: number
  volShedTotal: number
  volTrailSpawned: number
  readonly trailGaps: number[]
}

export interface HeroRegionResult {
  readonly x: number
  readonly y: number
  readonly dropX?: number
  readonly dropY?: number
  readonly dropR: number
  readonly dropVy: number
}

export class RainSimulation {
  width: number
  height: number
  readColW = 704
  densityScale = 1.0
  readonly cleanZone: { cx: number; cy: number; rx: number; ry: number }

  seed: number
  private rand: () => number
  readonly surface: SurfaceField

  time = 0
  squallValue = 0.5
  squallMod = 1.0
  windAngle = 0.0

  private spawnTimer = 0.03
  private topFeedTimer = 0.25
  private gustTimer = 7.0
  private gustActive = 0
  private gustCenterX = 0.5
  private gustCenterY = 0.22
  private gustEmitTimer = 0
  private microAccum = 0

  // Structure-of-Arrays fixed pool
  readonly alive = new Uint8Array(MAX_DROPS)
  readonly isTrail = new Uint8Array(MAX_DROPS)
  readonly mergedThisStep = new Uint8Array(MAX_DROPS)
  readonly x = new Float32Array(MAX_DROPS)
  readonly y = new Float32Array(MAX_DROPS)
  readonly prevX = new Float32Array(MAX_DROPS)
  readonly prevY = new Float32Array(MAX_DROPS)
  readonly r = new Float32Array(MAX_DROPS)
  readonly vx = new Float32Array(MAX_DROPS)
  readonly vy = new Float32Array(MAX_DROPS)
  readonly slideState = new Float32Array(MAX_DROPS)
  readonly tiltAngle = new Float32Array(MAX_DROPS)
  readonly tailLen = new Float32Array(MAX_DROPS)
  readonly spreadX = new Float32Array(MAX_DROPS)
  readonly spreadY = new Float32Array(MAX_DROPS)
  readonly oscAmp = new Float32Array(MAX_DROPS)
  readonly oscPhase = new Float32Array(MAX_DROPS)
  readonly trailDist = new Float32Array(MAX_DROPS)
  readonly nextTrail = new Float32Array(MAX_DROPS)
  readonly shedVolBudget = new Float32Array(MAX_DROPS)
  readonly lastEraseR = new Float32Array(MAX_DROPS)
  readonly age = new Float32Array(MAX_DROPS)
  readonly parentIdx = new Int32Array(MAX_DROPS)
  readonly parentGrace = new Float32Array(MAX_DROPS)
  readonly shapeSeed = new Float32Array(MAX_DROPS)
  readonly pinNoise = new Float32Array(MAX_DROPS)
  readonly mergeMeanderTimer = new Float32Array(MAX_DROPS)
  readonly dropId = new Int32Array(MAX_DROPS)
  private nextDropId = 1

  private readonly freeStack = new Int32Array(MAX_DROPS)
  private freeTop = 0
  activeCount = 0
  trailCount = 0
  movingHeroCount = 0
  largeDropCount = 0

  // 2D spatial hash grid (cellSize = 84 CSS pixels >= 3.5 * maxMergedR=24)
  readonly cellSize = 84
  private gridCols = 1
  private gridRows = 1
  private cellHead = new Int32Array(1)
  private readonly dropNext = new Int32Array(MAX_DROPS)

  // Packed instance buffers: 12 floats (3 x vec4) per drop / micro-bead
  readonly dropInstanceData = new Float32Array(MAX_DROPS * 12)
  dropInstanceCount = 0
  readonly microQueueData = new Float32Array(MAX_MICRO_QUEUE * 12)
  microQueueCount = 0
  readonly eraseQueueData = new Float32Array(MAX_ERASE_QUEUE * 4)
  eraseQueueCount = 0
  readonly trailQueueData = new Float32Array(MAX_TRAIL_QUEUE * 4)
  trailQueueCount = 0

  readonly stats: RainSimStats = {
    upwardMoves: 0,
    merges: 0,
    volShedTotal: 0,
    volTrailSpawned: 0,
    trailGaps: [],
  }

  private readonly surfOut: SurfaceSample = {
    mu: 0.65,
    wet: 0,
    pinSite: 0,
    gradX: 0,
    wetGradX: 0,
  }

  constructor(width: number, height: number, seed = 20261128) {
    this.width = Math.max(1, width | 0)
    this.height = Math.max(1, height | 0)
    this.cleanZone = {
      cx: this.width * 0.5,
      cy: this.height * 0.48,
      rx: 290,
      ry: 112,
    }

    this.seed = seed || 20261128
    this.rand = createXorShift(this.seed)
    this.surface = new SurfaceField(192, 108, 409)

    this.allocGrid()
    this.reset(this.seed)
  }

  private allocGrid(): void {
    this.gridCols = Math.max(1, Math.ceil(this.width / this.cellSize))
    this.gridRows = Math.max(1, Math.ceil(this.height / this.cellSize))
    const n = this.gridCols * this.gridRows
    if (this.cellHead.length < n) {
      this.cellHead = new Int32Array(n)
    }
  }

  setLayoutMetrics(
    readColW: number,
    densityScale: number,
    greetingRect?: RainCleanZoneRect | null,
  ): void {
    if (readColW > 100) this.readColW = readColW
    if (densityScale > 0) this.densityScale = densityScale
    if (greetingRect && greetingRect.width > 40 && greetingRect.height > 16) {
      this.cleanZone.cx = greetingRect.left + greetingRect.width * 0.5
      this.cleanZone.cy = greetingRect.top + greetingRect.height * 0.5
      this.cleanZone.rx = greetingRect.width * 1.55 * 0.5
      this.cleanZone.ry = greetingRect.height * 2.85 * 0.5
    } else {
      this.cleanZone.cx = this.width * 0.5
      this.cleanZone.cy = this.height * 0.48
      this.cleanZone.rx = 285
      this.cleanZone.ry = 108
    }
  }

  resize(width: number, height: number): void {
    const nw = Math.max(1, width | 0)
    const nh = Math.max(1, height | 0)
    if (nw === this.width && nh === this.height) return
    const sx = nw / this.width
    const sy = nh / this.height
    this.width = nw
    this.height = nh
    this.allocGrid()
    for (let i = 0; i < MAX_DROPS; i++) {
      if (this.alive[i]) {
        this.x[i] = this.x[i]! * sx
        this.y[i] = this.y[i]! * sy
        this.prevX[i] = this.x[i]!
        this.prevY[i] = this.y[i]!
      }
    }
  }

  reset(seed?: number): void {
    if (seed != null) this.seed = seed
    this.rand = createXorShift(this.seed)
    this.surface.clearWet()
    this.time = 0
    this.spawnTimer = 0.015
    this.topFeedTimer = 0.12
    this.gustTimer = 5 + this.rand() * 9
    this.gustActive = 0
    this.microAccum = 0
    this.activeCount = 0
    this.trailCount = 0
    this.movingHeroCount = 0
    this.largeDropCount = 0
    this.dropInstanceCount = 0
    this.alive.fill(0)
    this.isTrail.fill(0)
    this.mergedThisStep.fill(0)
    this.mergeMeanderTimer.fill(0)
    this.shedVolBudget.fill(0)
    this.lastEraseR.fill(0)
    this.oscAmp.fill(0)
    this.oscPhase.fill(0)
    this.tiltAngle.fill(0)
    this.tailLen.fill(0)
    this.dropId.fill(0)
    this.nextDropId = 1
    this.stats.upwardMoves = 0
    this.stats.merges = 0
    this.stats.volShedTotal = 0
    this.stats.volTrailSpawned = 0
    this.stats.trailGaps.length = 0
    this.freeTop = MAX_DROPS
    for (let i = 0; i < MAX_DROPS; i++) {
      this.freeStack[i] = MAX_DROPS - 1 - i
    }
    this.clearQueues()
  }

  clearQueues(): void {
    this.microQueueCount = 0
    this.eraseQueueCount = 0
    this.trailQueueCount = 0
  }

  areaFactor(): number {
    const areaMP = (this.width * this.height) / 1e6
    return (areaMP / REF_AREA_MP) * this.densityScale
  }

  private allocDrop(): number {
    if (this.freeTop <= 0) return -1
    const idx = this.freeStack[--this.freeTop]!
    this.alive[idx] = 1
    this.dropId[idx] = this.nextDropId++
    this.activeCount++
    return idx
  }

  private freeDrop(idx: number): void {
    if (!this.alive[idx]) return
    if (this.isTrail[idx]) this.trailCount--
    this.alive[idx] = 0
    this.isTrail[idx] = 0
    this.shedVolBudget[idx] = 0
    this.dropId[idx] = 0
    this.activeCount--
    this.freeStack[this.freeTop++] = idx
  }

  private recycleOldestTrailBead(): boolean {
    let bestIdx = -1
    let bestAge = 6.0
    for (let i = 0; i < MAX_DROPS; i++) {
      if (
        this.alive[i] &&
        this.isTrail[i] &&
        this.vy[i]! < 1.5 &&
        this.age[i]! > bestAge
      ) {
        bestAge = this.age[i]!
        bestIdx = i
      }
    }
    if (bestIdx >= 0) {
      this.freeDrop(bestIdx)
      return true
    }
    return false
  }

  private cleanZoneDist(px: number, py: number): number {
    const cz = this.cleanZone
    const dx = (px - cz.cx) / Math.max(80, cz.rx)
    const dy = (py - cz.cy) / Math.max(48, cz.ry)
    return Math.sqrt(dx * dx + dy * dy)
  }

  private centerKeepProb(
    nx: number,
    ny: number,
    centerSparse: number,
    isMicro: boolean,
  ): number {
    if (centerSparse <= 0.001) return 1.0
    const px = nx * this.width
    const py = ny * this.height
    const dClean = this.cleanZoneDist(px, py)

    if (isMicro) {
      const cleanMicro = 0.24 + 0.76 * smoothstep(0.65, 1.48, dClean)
      return 1.0 - centerSparse * 0.72 * (1.0 - cleanMicro)
    }

    if (dClean < 1.0) {
      return Math.max(0.03, 1.0 - centerSparse * 1.4)
    }
    const cleanMask = smoothstep(0.95, 1.48, dClean)
    const rxCol = Math.max(240, this.readColW * 0.56)
    const ryCol = 240
    const dx = (px - this.width * 0.5) / rxCol
    const dy = (py - this.height * 0.48) / ryCol
    const dCol = Math.sqrt(dx * dx + dy * dy)
    const colMask = 0.52 + 0.48 * smoothstep(0.35, 1.45, dCol)

    return 1.0 - centerSparse * (1.0 - Math.min(cleanMask, colMask))
  }

  private maxTrailBudget(): number {
    return Math.min(
      Math.floor(MAX_DROPS * 0.42),
      Math.max(140, Math.round(480 * this.areaFactor())),
    )
  }

  /**
   * Local Furmidge critical pinning radius r_crit(x, y).
   */
  private computeCritRadius(
    localMu: number,
    fricParam: number,
    pinNoise: number,
  ): number {
    const baseCrit = 12.9
    return baseCrit * Math.sqrt(Math.max(0.16, localMu * fricParam)) * pinNoise
  }

  private spawnAirborneDrop(
    params: RainSimParams,
    xOverride?: number,
    yOverride?: number,
  ): number {
    const idx = this.allocDrop()
    if (idx < 0) return -1

    const minR = params.minR
    const ch = clamp(params.dropCharacter ?? 0.5, 0.0, 1.0)
    const maxImpactR = Math.min(
      params.maxR * lerp(0.54, 0.64, ch),
      lerp(11.6, 14.8, ch),
    )
    const rSpan = Math.max(2.6, maxImpactR - minR)

    let nx = xOverride != null ? xOverride : this.rand()
    let ny = yOverride != null ? yOverride : 0.01 + this.rand() * 0.95
    if (xOverride == null) {
      for (let tries = 0; tries < 5; tries++) {
        if (this.rand() <= this.centerKeepProb(nx, ny, params.centerSparse, false))
          break
        nx = this.rand()
        ny = 0.01 + this.rand() * 0.95
      }
    }

    const u = this.rand()
    const specExp = lerp(2.65, 1.75, ch)
    const radius = minR + Math.pow(u, specExp) * rSpan
    const normImpact = (radius - minR) / rSpan

    const px = nx * this.width
    const py = ny * this.height
    this.x[idx] = px
    this.y[idx] = py
    this.prevX[idx] = px
    this.prevY[idx] = py
    this.r[idx] = radius
    this.isTrail[idx] = 0
    this.mergedThisStep[idx] = 0
    this.parentIdx[idx] = -1
    this.parentGrace[idx] = 0
    this.mergeMeanderTimer[idx] = 0

    const initVy =
      normImpact > 0.52
        ? (14 + normImpact * 36 * this.rand()) * params.fallSpeed
        : 0
    this.vx[idx] = 0
    this.vy[idx] = initVy
    this.slideState[idx] = 0
    this.tiltAngle[idx] = 0
    this.tailLen[idx] = 0

    const splatMul = lerp(0.76, 1.18, ch)
    this.spreadX[idx] = (0.75 + 0.68 * normImpact) * splatMul
    this.spreadY[idx] = (0.68 + 0.62 * normImpact) * splatMul
    this.oscAmp[idx] = (0.14 + 0.18 * normImpact) * splatMul
    this.oscPhase[idx] = 0

    this.trailDist[idx] = 0
    this.nextTrail[idx] = 36 + this.rand() * 98
    this.shedVolBudget[idx] = 0
    this.lastEraseR[idx] = radius
    this.age[idx] = 0
    this.shapeSeed[idx] = this.rand() * 6.2831853
    this.pinNoise[idx] = 0.85 + this.rand() * 0.33

    this.pushEraseDot(px, py, radius * 1.38, radius * 1.48)
    return idx
  }

  private spawnTopOverhangDrop(params: RainSimParams): number {
    const idx = this.allocDrop()
    if (idx < 0) return -1

    const minR = params.minR
    const maxR = Math.max(minR + 5, params.maxR)
    const ch = clamp(params.dropCharacter ?? 0.5, 0.0, 1.0)
    let nx = this.rand()
    if (params.centerSparse > 0.15) {
      for (let tries = 0; tries < 4; tries++) {
        const distCenter = Math.abs(nx - 0.5)
        if (distCenter > 0.17 || this.rand() > params.centerSparse * 0.84) break
        nx = this.rand()
      }
    }

    const u = this.rand()
    const loR = Math.max(lerp(11.4, 13.6, ch), maxR * lerp(0.58, 0.66, ch))
    const hiR = Math.max(loR + 2.2, Math.min(23.2, maxR * lerp(0.85, 0.96, ch)))
    const radius = lerp(loR, hiR, Math.pow(u, 1.32))
    const px = nx * this.width
    const py = -radius * 0.55

    this.x[idx] = px
    this.y[idx] = py
    this.prevX[idx] = px
    this.prevY[idx] = py
    this.r[idx] = radius
    this.isTrail[idx] = 0
    this.mergedThisStep[idx] = 0
    this.parentIdx[idx] = -1
    this.parentGrace[idx] = 0
    this.mergeMeanderTimer[idx] = 0

    this.vx[idx] = 0
    this.vy[idx] = (18 + this.rand() * 30) * params.fallSpeed
    this.slideState[idx] = 0.15
    this.tiltAngle[idx] = 0
    this.tailLen[idx] = 0.2
    this.spreadX[idx] = 0
    this.spreadY[idx] = 0
    this.oscAmp[idx] = 0.08
    this.oscPhase[idx] = 0
    this.trailDist[idx] = 0
    this.nextTrail[idx] = 36 + this.rand() * 104
    this.shedVolBudget[idx] = 0
    this.lastEraseR[idx] = radius
    this.age[idx] = 0
    this.shapeSeed[idx] = this.rand() * 6.2831853
    this.pinNoise[idx] = 0.85 + this.rand() * 0.3
    return idx
  }

  private spawnResidualBead(
    parentIdx: number,
    px: number,
    py: number,
    radius: number,
    parentAngle: number,
    parentVy: number,
  ): number {
    if (this.trailCount >= this.maxTrailBudget()) {
      if (!this.recycleOldestTrailBead()) return -1
    }
    const idx = this.allocDrop()
    if (idx < 0) return -1

    this.x[idx] = px
    this.y[idx] = py
    this.prevX[idx] = px
    this.prevY[idx] = py
    this.r[idx] = radius
    this.isTrail[idx] = 1
    this.trailCount++
    this.mergedThisStep[idx] = 0
    this.parentIdx[idx] = parentIdx
    this.parentGrace[idx] = 0.7
    this.mergeMeanderTimer[idx] = 0
    this.vx[idx] = 0
    this.vy[idx] = 0
    this.slideState[idx] = 0
    this.tiltAngle[idx] = parentAngle * 0.75
    this.tailLen[idx] = 0
    this.spreadX[idx] = -0.08
    this.spreadY[idx] = clamp(0.3 + parentVy * 0.0032, 0.28, 1.25)
    this.oscAmp[idx] = 0.14
    this.oscPhase[idx] = 0
    this.trailDist[idx] = 0
    this.nextTrail[idx] = 9999
    this.shedVolBudget[idx] = 0
    this.lastEraseR[idx] = radius
    this.age[idx] = 0
    this.shapeSeed[idx] = this.rand() * 6.2831853
    this.pinNoise[idx] = 0.95 + this.rand() * 0.3
    this.pushEraseDot(px, py, radius * 1.28, radius * 1.36)
    return idx
  }

  private pushMicro(
    x: number,
    y: number,
    rx: number,
    ry: number,
    thickness: number,
    seed: number,
    alphaScale: number,
  ): void {
    if (this.microQueueCount >= MAX_MICRO_QUEUE) return
    const o = this.microQueueCount * 12
    const d = this.microQueueData
    d[o] = x
    d[o + 1] = y
    d[o + 2] = rx
    d[o + 3] = ry
    d[o + 4] = thickness
    d[o + 5] = 0.0
    d[o + 6] = seed
    d[o + 7] = alphaScale
    d[o + 8] = 0.0
    d[o + 9] = 0.0
    d[o + 10] = 0.0
    d[o + 11] = 0.0
    this.microQueueCount++
  }

  private pushEraseDot(x: number, y: number, rx: number, ry: number): void {
    if (this.eraseQueueCount >= MAX_ERASE_QUEUE) return
    const eo = this.eraseQueueCount * 4
    this.eraseQueueData[eo] = x
    this.eraseQueueData[eo + 1] = y
    this.eraseQueueData[eo + 2] = rx
    this.eraseQueueData[eo + 3] = ry
    this.eraseQueueCount++
  }

  private pushEraseAndTrailSegment(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    radius: number,
  ): void {
    const dx = x1 - x0
    const dy = y1 - y0
    const dist = Math.sqrt(dx * dx + dy * dy)
    const stepDist = Math.max(1.8, radius * 0.35)
    const steps = Math.max(1, Math.min(18, Math.ceil(dist / stepDist)))
    const eraseRx = radius * 1.18
    const eraseRy = radius * 1.36
    const trailRx = Math.min(12.2, radius * 0.64)
    const trailRy = Math.min(14.0, radius * 0.8)

    for (let s = 1; s <= steps; s++) {
      const t = s / steps
      const sx = x0 + dx * t
      const sy = y0 + dy * t
      if (this.eraseQueueCount < MAX_ERASE_QUEUE) {
        const eo = this.eraseQueueCount * 4
        this.eraseQueueData[eo] = sx
        this.eraseQueueData[eo + 1] = sy
        this.eraseQueueData[eo + 2] = eraseRx
        this.eraseQueueData[eo + 3] = eraseRy
        this.eraseQueueCount++
      }
      if (this.trailQueueCount < MAX_TRAIL_QUEUE) {
        const to = this.trailQueueCount * 4
        this.trailQueueData[to] = sx
        this.trailQueueData[to + 1] = sy
        this.trailQueueData[to + 2] = trailRx
        this.trailQueueData[to + 3] = trailRy
        this.trailQueueCount++
      }
    }
  }

  generateInitialMicroField(params: RainSimParams, count: number): void {
    const target = Math.min(MAX_MICRO_QUEUE, count | 0)
    let added = 0
    let attempts = 0
    const maxAttempts = target * 4
    while (added < target && attempts < maxAttempts) {
      attempts++
      const nx = this.rand()
      const ny = this.rand()
      const clusterProb = this.surface.sampleCluster(nx, ny)
      const centerProb = this.centerKeepProb(nx, ny, params.centerSparse, true)
      if (this.rand() > clusterProb * centerProb) continue

      const u = this.rand()
      const visR = 1.55 + Math.pow(u, 2.2) * 1.75
      const rx = visR * (0.96 + this.rand() * 0.08)
      const ry = visR * (1.03 + this.rand() * 0.11)
      const thick = 0.03 + u * u * 0.1
      const alphaScale = 0.86 + this.rand() * 0.14
      this.pushMicro(
        nx * this.width,
        ny * this.height,
        rx,
        ry,
        thick,
        this.rand() * 6.2831853,
        alphaScale,
      )
      added++
    }
  }

  private isMicroCoveredByDrop(
    px: number,
    py: number,
    visR: number,
    maxR: number,
  ): boolean {
    const gCols = this.gridCols
    const gRows = this.gridRows
    const invCell = 1.0 / this.cellSize
    const cx = Math.max(0, Math.min(gCols - 1, (px * invCell) | 0))
    const cy = Math.max(0, Math.min(gRows - 1, (py * invCell) | 0))
    const xMin = cx > 0 ? cx - 1 : 0
    const xMax = cx < gCols - 1 ? cx + 1 : gCols - 1
    const yMin = cy > 0 ? cy - 1 : 0
    const yMax = cy < gRows - 1 ? cy + 1 : gRows - 1

    for (let gy = yMin; gy <= yMax; gy++) {
      const rowBase = gy * gCols
      for (let gx = xMin; gx <= xMax; gx++) {
        let j = this.cellHead[rowBase + gx]!
        while (j !== -1) {
          if (this.alive[j]) {
            const rj = this.r[j]!
            const dx = px - this.x[j]!
            const dy = py - this.y[j]!
            const excl = rj * 1.34 + visR + 2.0
            const d2 = dx * dx + dy * dy
            if (d2 < excl * excl) {
              if (
                !this.isTrail[j] &&
                this.vy[j]! <= 1.2 &&
                rj < maxR * 0.88 &&
                d2 < rj * 1.12 * (rj * 1.12)
              ) {
                const newR = Math.min(
                  maxR * 0.88,
                  Math.cbrt(rj * rj * rj + visR * visR * visR * 0.14),
                )
                this.r[j] = newR
                if (newR - this.lastEraseR[j]! >= 0.35) {
                  this.pushEraseDot(
                    this.x[j]!,
                    this.y[j]!,
                    newR * 1.38,
                    newR * 1.48,
                  )
                  this.lastEraseR[j] = newR
                }
              }
              return true
            }
          }
          j = this.dropNext[j]!
        }
      }
    }
    return false
  }

  private rebuildGrid(): void {
    const gCols = this.gridCols
    const gRows = this.gridRows
    const invCell = 1.0 / this.cellSize
    this.cellHead.fill(-1)
    for (let i = 0; i < MAX_DROPS; i++) {
      if (!this.alive[i]) continue
      const cx = Math.max(0, Math.min(gCols - 1, (this.x[i]! * invCell) | 0))
      const cy = Math.max(0, Math.min(gRows - 1, (this.y[i]! * invCell) | 0))
      const cell = cy * gCols + cx
      this.dropNext[i] = this.cellHead[cell]!
      this.cellHead[cell] = i
    }
  }

  private resolveCoalescence(
    dt: number,
    params: RainSimParams,
    maxVy: number,
  ): void {
    const mergeCapR = 24.0
    const coalesceParam = params.coalesceTendency
    const baseMergeFactor = clamp(0.86 + 0.06 * (coalesceParam - 1.0), 0.82, 0.96)
    const gCols = this.gridCols
    const gRows = this.gridRows
    const invCell = 1.0 / this.cellSize

    // Pass 0: Short-range meniscus capillary pull (strictly downward-safe: dy >= 0)
    this.rebuildGrid()
    for (let i = 0; i < MAX_DROPS; i++) {
      if (!this.alive[i]) continue
      const x = this.x[i]!
      const y = this.y[i]!
      const r = this.r[i]!
      const cx = Math.max(0, Math.min(gCols - 1, (x * invCell) | 0))
      const cy = Math.max(0, Math.min(gRows - 1, (y * invCell) | 0))
      const xMin = cx > 0 ? cx - 1 : 0
      const xMax = cx < gCols - 1 ? cx + 1 : gCols - 1
      const yMin = cy > 0 ? cy - 1 : 0
      const yMax = cy < gRows - 1 ? cy + 1 : gRows - 1

      for (let gy = yMin; gy <= yMax; gy++) {
        const rowBase = gy * gCols
        for (let gx = xMin; gx <= xMax; gx++) {
          let j = this.cellHead[rowBase + gx]!
          while (j !== -1) {
            const nextJ = this.dropNext[j]!
            if (j !== i && this.alive[j]) {
              const skipGrace =
                (this.parentIdx[j] === i && this.parentGrace[j]! > 0) ||
                (this.parentIdx[i] === j && this.parentGrace[i]! > 0)
              if (!skipGrace) {
                const rj = this.r[j]!
                if (r > rj || (r === rj && i < j)) {
                  const dx = this.x[j]! - x
                  const dy = this.y[j]! - y
                  const dist2 = dx * dx + dy * dy
                  const sumR = r + rj
                  const fastVy = Math.max(this.vy[i]!, this.vy[j]!)
                  const mergeFactor = Math.min(
                    0.99,
                    baseMergeFactor + Math.min(0.08, fastVy / 2200.0),
                  )
                  const rimMerge = sumR * mergeFactor
                  const burrMerge =
                    r >= 7.0 && rj < r * 0.75 ? r * 1.14 + rj * 0.25 : 0.0
                  const mergeDist = Math.max(rimMerge, burrMerge)
                  const capReach = Math.max(
                    mergeDist * 1.08,
                    sumR * (fastVy > 14 ? 1.18 : 1.08),
                  )
                  if (
                    dist2 >= mergeDist * mergeDist &&
                    dist2 < capReach * capReach &&
                    dist2 > 1e-4
                  ) {
                    const dist = Math.sqrt(dist2)
                    const pullT =
                      1.0 - (dist - mergeDist) / Math.max(1, capReach - mergeDist)
                    const pullStep = pullT * (46 + fastVy * 0.22) * dt
                    this.x[j] = this.x[j]! - (dx / dist) * pullStep
                    if (dy < 0) {
                      this.y[j] = this.y[j]! + (-dy / dist) * pullStep * 0.85
                    } else if (this.vy[i]! > 5 || this.vy[j]! > 5) {
                      this.y[i] = this.y[i]! + (dy / dist) * pullStep * 0.45
                    }
                  }
                }
              }
            }
            j = nextJ
          }
        }
      }
    }

    // Passes 1..4: True 3D volume + momentum conserving merges
    for (let pass = 0; pass < 4; pass++) {
      this.rebuildGrid()
      let mergedAny = false

      for (let i = 0; i < MAX_DROPS; i++) {
        if (!this.alive[i]) continue
        let x = this.x[i]!
        let y = this.y[i]!
        let r = this.r[i]!

        const cx = Math.max(0, Math.min(gCols - 1, (x * invCell) | 0))
        const cy = Math.max(0, Math.min(gRows - 1, (y * invCell) | 0))
        const xMin = cx > 0 ? cx - 1 : 0
        const xMax = cx < gCols - 1 ? cx + 1 : gCols - 1
        const yMin = cy > 0 ? cy - 1 : 0
        const yMax = cy < gRows - 1 ? cy + 1 : gRows - 1

        for (let gy = yMin; gy <= yMax; gy++) {
          const rowBase = gy * gCols
          for (let gx = xMin; gx <= xMax; gx++) {
            let j = this.cellHead[rowBase + gx]!
            while (j !== -1) {
              const nextJ = this.dropNext[j]!
              if (j !== i && this.alive[j]) {
                const rj = this.r[j]!
                if (r > rj || (r === rj && i < j)) {
                  const dx = this.x[j]! - x
                  const dy = this.y[j]! - y
                  const dist2 = dx * dx + dy * dy
                  const hasGrace =
                    (this.parentIdx[j] === i && this.parentGrace[j]! > 0) ||
                    (this.parentIdx[i] === j && this.parentGrace[i]! > 0)
                  const skipGrace = hasGrace && dist2 >= r * 1.12 * (r * 1.12)
                  if (!skipGrace) {
                    const sumR = r + rj
                    const fastVy = Math.max(this.vy[i]!, this.vy[j]!)
                    const mergeFactor = Math.min(
                      0.99,
                      baseMergeFactor + Math.min(0.08, fastVy / 2200.0),
                    )
                    const rimMerge = sumR * mergeFactor
                    const burrMerge =
                      r >= 7.0 && rj < r * 0.75 ? r * 1.14 + rj * 0.25 : 0.0
                    const mergeDist = Math.max(rimMerge, burrMerge)

                    if (dist2 < mergeDist * mergeDist) {
                      const v1 = r * r * r
                      const v2 = rj * rj * rj
                      const vSum = v1 + v2
                      const mergedR = Math.min(mergeCapR, Math.cbrt(vSum))
                      const wJ = v2 / Math.max(1e-3, vSum)

                      x += dx * wJ * 0.65
                      if (dy > 0) {
                        y += dy * wJ * 0.65
                      }
                      r = mergedR

                      const consVy =
                        (v1 * this.vy[i]! + v2 * this.vy[j]!) /
                        Math.max(1e-3, vSum)
                      const wettingRelease =
                        consVy > 5.0
                          ? (34 + r * 2.25) *
                            Math.sqrt(clamp(v2 / Math.max(9, v1), 0.04, 1.0)) *
                            (0.72 + 0.28 * coalesceParam)
                          : dy > 0
                            ? Math.min(20, dy * 0.85)
                            : 0
                      const newVy = Math.min(maxVy, consVy + wettingRelease)

                      const consVx =
                        (v1 * this.vx[i]! + v2 * this.vx[j]!) /
                        Math.max(1e-3, vSum)
                      const eccKick =
                        dx *
                        (4.8 + 1.65 * coalesceParam) *
                        Math.pow(clamp(wJ * 2.2, 0.15, 1.0), 0.52)
                      const maxMergeLat = Math.max(76.0, newVy * 0.62)
                      const newVx = clamp(consVx + eccKick, -maxMergeLat, maxMergeLat)

                      this.x[i] = x
                      this.y[i] = y
                      this.r[i] = r
                      this.vx[i] = newVx
                      this.vy[i] = newVy
                      if (this.isTrail[i]) {
                        this.isTrail[i] = 0
                        this.trailCount = Math.max(0, this.trailCount - 1)
                      }
                      this.mergedThisStep[i] = 1
                      this.mergeMeanderTimer[i] = 0.42
                      this.shedVolBudget[i] =
                        this.shedVolBudget[i]! + this.shedVolBudget[j]!

                      this.oscAmp[i] = Math.min(
                        0.46,
                        this.oscAmp[i]! + 0.16 + 0.32 * Math.sqrt(wJ),
                      )
                      this.oscPhase[i] = 0.0
                      this.spreadX[i] = this.spreadX[i]! * 0.25
                      this.spreadY[i] = this.spreadY[i]! * 0.25
                      this.age[i] = Math.min(this.age[i]!, 2.0)
                      this.pushEraseDot(x, y, r * 1.38, r * 1.48)
                      this.lastEraseR[i] = r

                      this.freeDrop(j)
                      this.stats.merges++
                      mergedAny = true
                    }
                  }
                }
              }
              j = nextJ
            }
          }
        }
      }
      if (!mergedAny) break
    }
  }

  countBurrPairs(largeThresh = 10.5, factor = 1.1): number {
    this.rebuildGrid()
    const gCols = this.gridCols
    const gRows = this.gridRows
    const invCell = 1.0 / this.cellSize
    let burrs = 0
    for (let i = 0; i < MAX_DROPS; i++) {
      if (!this.alive[i]) continue
      const r = this.r[i]!
      if (r < largeThresh) continue
      const x = this.x[i]!
      const y = this.y[i]!
      const lim = r * factor
      const lim2 = lim * lim
      const cx = Math.max(0, Math.min(gCols - 1, (x * invCell) | 0))
      const cy = Math.max(0, Math.min(gRows - 1, (y * invCell) | 0))
      const xMin = cx > 0 ? cx - 1 : 0
      const xMax = cx < gCols - 1 ? cx + 1 : gCols - 1
      const yMin = cy > 0 ? cy - 1 : 0
      const yMax = cy < gRows - 1 ? cy + 1 : gRows - 1
      for (let gy = yMin; gy <= yMax; gy++) {
        const rowBase = gy * gCols
        for (let gx = xMin; gx <= xMax; gx++) {
          let j = this.cellHead[rowBase + gx]!
          while (j !== -1) {
            if (j !== i && this.alive[j] && this.r[j]! < r) {
              const dx = this.x[j]! - x
              const dy = this.y[j]! - y
              if (dx * dx + dy * dy < lim2) burrs++
            }
            j = this.dropNext[j]!
          }
        }
      }
    }
    return burrs
  }

  getLiveTailBudget(): number {
    let sum = 0
    for (let i = 0; i < MAX_DROPS; i++) {
      if (this.alive[i]) sum += this.shedVolBudget[i]!
    }
    return sum
  }

  getRadiusQuantiles(): RainRadiusQuantiles {
    const radii: number[] = []
    for (let i = 0; i < MAX_DROPS; i++) {
      if (this.alive[i] && !this.isTrail[i]) radii.push(this.r[i]!)
    }
    if (radii.length === 0) return { count: 0, p50: 0, p90: 0, p95: 0, max: 0 }
    radii.sort((a, b) => a - b)
    const q = (p: number): number =>
      radii[Math.min(radii.length - 1, Math.floor(p * (radii.length - 1)))]!
    return {
      count: radii.length,
      p50: Number(q(0.5).toFixed(2)),
      p90: Number(q(0.9).toFixed(2)),
      p95: Number(q(0.95).toFixed(2)),
      max: Number(radii[radii.length - 1]!.toFixed(2)),
    }
  }

  countOverlappingPairs(): number {
    this.rebuildGrid()
    const gCols = this.gridCols
    const gRows = this.gridRows
    const invCell = 1.0 / this.cellSize
    let overlaps = 0
    for (let i = 0; i < MAX_DROPS; i++) {
      if (!this.alive[i]) continue
      const x = this.x[i]!
      const y = this.y[i]!
      const r = this.r[i]!
      const cx = Math.max(0, Math.min(gCols - 1, (x * invCell) | 0))
      const cy = Math.max(0, Math.min(gRows - 1, (y * invCell) | 0))
      const xMin = cx > 0 ? cx - 1 : 0
      const xMax = cx < gCols - 1 ? cx + 1 : gCols - 1
      const yMin = cy > 0 ? cy - 1 : 0
      const yMax = cy < gRows - 1 ? cy + 1 : gRows - 1
      for (let gy = yMin; gy <= yMax; gy++) {
        const rowBase = gy * gCols
        for (let gx = xMin; gx <= xMax; gx++) {
          let j = this.cellHead[rowBase + gx]!
          while (j !== -1) {
            if (j > i && this.alive[j]) {
              const skipGrace =
                (this.parentIdx[j] === i && this.parentGrace[j]! > 0) ||
                (this.parentIdx[i] === j && this.parentGrace[i]! > 0)
              if (!skipGrace) {
                const dx = this.x[j]! - x
                const dy = this.y[j]! - y
                const thresh = (r + this.r[j]!) * 0.55
                if (dx * dx + dy * dy < thresh * thresh) overlaps++
              }
            }
            j = this.dropNext[j]!
          }
        }
      }
    }
    return overlaps
  }

  step(
    dtSec: number,
    params: RainSimParams,
    accumulateQueues = false,
    weatherControlled = true,
  ): void {
    const dt = Math.min(Math.max(dtSec, 0.001), 0.05)
    if (!accumulateQueues) this.clearQueues()

    this.time += dt

    if (weatherControlled) {
      this.squallValue = 0.5
      this.squallMod = 1.0
    } else {
      const env = squallEnvelope(this.time, 48, 19.7)
      this.squallValue = env
      this.squallMod = 1.0 + (env - 0.5) * 0.3
    }
    this.windAngle = windTilt(this.time, 73.1)
    this.surface.decayWet(dt, params.fogRecoverySpeed ?? 1.0)

    const area = this.areaFactor()
    const minR = params.minR
    const maxR = Math.max(minR + 5, params.maxR)

    // 1. Fine spherical micro-condensation pearls
    if (params.microDensity > 0.001) {
      this.rebuildGrid()
      const microRate =
        params.microDensity * 480.0 * area * (0.65 + 0.35 * this.squallMod)
      this.microAccum += microRate * dt
      const toTry = Math.min(260, this.microAccum | 0)
      this.microAccum -= toTry
      for (let k = 0; k < toTry; k++) {
        const nx = this.rand()
        const ny = this.rand()
        const pKeep =
          this.surface.sampleCluster(nx, ny) *
          this.centerKeepProb(nx, ny, params.centerSparse, true)
        if (this.rand() > pKeep) continue
        const u = this.rand()
        const visR = 1.55 + Math.pow(u, 2.2) * 1.75
        const px = nx * this.width
        const py = ny * this.height
        if (this.isMicroCoveredByDrop(px, py, visR, maxR)) continue
        const rx = visR * (0.96 + this.rand() * 0.08)
        const ry = visR * (1.03 + this.rand() * 0.11)
        const thick = 0.03 + u * u * 0.1
        const alphaScale = 0.86 + this.rand() * 0.14
        this.pushMicro(
          px,
          py,
          rx,
          ry,
          thick,
          this.rand() * 6.2831853,
          alphaScale,
        )
      }
    }

    // 2. Authentic two-source rain feeding (airborne impacts + causal top overhang drips)
    const ch = clamp(params.dropCharacter ?? 0.5, 0.0, 1.0)
    const gustLvl = clamp(params.gustLevel ?? 0.45, 0.0, 1.0)
    const charRateMul = lerp(1.22, 0.8, ch)
    const softMaxDrops = Math.min(
      MAX_DROPS - 64,
      Math.max(240, Math.floor((480 + 520 * params.rainRate) * area)),
    )

    if (params.rainRate > 0.004) {
      const lambda = Math.max(
        0.25,
        params.rainRate * 46.0 * charRateMul * area * this.squallMod,
      )
      this.spawnTimer -= dt
      let spawned = 0
      while (this.spawnTimer <= 0 && spawned < 16) {
        if (this.activeCount < softMaxDrops) {
          this.spawnAirborneDrop(params)
        }
        const u = Math.max(1e-4, this.rand())
        this.spawnTimer += -Math.log(u) / lambda
        spawned++
      }

      if (params.rainRate > 0.14) {
        const gustPace =
          (0.55 + 0.95 * gustLvl) * this.squallMod * Math.max(0.45, area)
        this.gustTimer -= dt * gustPace
        if (this.gustTimer <= 0 && this.gustActive <= 0) {
          this.gustActive = 4 + Math.floor(this.rand() * (4 + gustLvl * 4))
          this.gustCenterX = 0.06 + this.rand() * 0.88
          this.gustCenterY = 0.04 + this.rand() * 0.48
          this.gustEmitTimer = 0
          this.gustTimer =
            (6.5 + this.rand() * 12.5) / Math.max(0.35, params.rainRate)
        }
      }
      if (this.gustActive > 0) {
        this.gustEmitTimer -= dt
        if (this.gustEmitTimer <= 0 && this.activeCount < softMaxDrops) {
          const gx = clamp(
            this.gustCenterX + (this.rand() - 0.5) * 0.11,
            0.02,
            0.98,
          )
          const gy = clamp(
            this.gustCenterY + (this.rand() - 0.5) * 0.22,
            0.01,
            0.72,
          )
          if (this.rand() <= this.centerKeepProb(gx, gy, params.centerSparse, false)) {
            this.spawnAirborneDrop(params, gx, gy)
          }
          this.gustActive--
          this.gustEmitTimer = 0.05 + this.rand() * 0.12
        }
      }
    }

    const topFeed = params.topFeedRate ?? 0.45
    if (topFeed > 0.008) {
      const topRate = Math.max(0.03, topFeed * 0.88 * area * this.squallMod)
      this.topFeedTimer -= dt
      let topSpawned = 0
      while (this.topFeedTimer <= 0 && topSpawned < 3) {
        if (this.activeCount < softMaxDrops) {
          this.spawnTopOverhangDrop(params)
        }
        const u = Math.max(1e-4, this.rand())
        this.topFeedTimer += -Math.log(u) / topRate
        topSpawned++
      }
    } else {
      this.topFeedTimer = Math.max(this.topFeedTimer, 0.4)
    }

    // 3. Furmidge Contact-Line Stick-Slip Integration + Continuous Mist Accretion
    const speedScale = Math.max(0.15, params.fallSpeed)
    const fricParam = params.frictionStrength
    const trailParam = params.trailLength
    const sinWind = Math.sin(this.windAngle)
    const surfOut = this.surfOut
    const invW = 1.0 / this.width
    const invH = 1.0 / this.height
    const maxVy = 460 + 260 * speedScale
    const protectClean = params.centerSparse > 0.12
    const largeThresh = 10.5

    const accretionGain = params.rainRate * 0.068 * this.squallMod
    const volLossPerDiam = 0.0098 + 0.0046 * clamp(trailParam, 0.0, 2.0)
    const gEff = 375.0 * speedScale

    for (let i = 0; i < MAX_DROPS; i++) {
      if (!this.alive[i]) continue

      let r = this.r[i]!
      let x = this.x[i]!
      let y = this.y[i]!
      let vx = this.vx[i]!
      let vy = Math.max(0, this.vy[i]!)

      this.prevX[i] = x
      this.prevY[i] = y
      this.mergedThisStep[i] = 0
      this.age[i] = this.age[i]! + dt
      if (this.parentGrace[i]! > 0) {
        this.parentGrace[i] = Math.max(0, this.parentGrace[i]! - dt)
      }
      if (this.mergeMeanderTimer[i]! > 0) {
        this.mergeMeanderTimer[i] = Math.max(0, this.mergeMeanderTimer[i]! - dt)
      }

      this.spreadX[i] = this.spreadX[i]! * Math.pow(0.0038, dt)
      this.spreadY[i] =
        this.spreadY[i]! * Math.pow(this.isTrail[i] ? 0.065 : 0.022, dt)
      if (this.oscAmp[i]! > 0.002) {
        this.oscPhase[i] =
          this.oscPhase[i]! + dt * (24.0 + 180.0 / Math.max(6.0, r))
        this.oscAmp[i] = this.oscAmp[i]! * Math.pow(0.004, dt)
      } else {
        this.oscAmp[i] = 0
      }

      this.surface.sample(x * invW, y * invH, surfOut)
      let localMu = surfOut.mu
      const localWet = surfOut.wet
      const pinSite = surfOut.pinSite
      const gradMuX = surfOut.gradX
      const wetGradX = surfOut.wetGradX

      const dClean = protectClean ? this.cleanZoneDist(x, y) : 2.0
      const inCleanZone = dClean < 1.04
      if (inCleanZone && !this.isTrail[i] && r > minR * 1.35) {
        localMu *= 0.22
      }

      if (
        !this.isTrail[i] &&
        vy <= 1.2 &&
        accretionGain > 0.001 &&
        !inCleanZone &&
        r < maxR * 0.85
      ) {
        const dr =
          accretionGain *
          (0.55 + 0.45 * this.surface.sampleCluster(x * invW, y * invH)) *
          dt
        if (dr > 0) {
          r = Math.min(maxR * 0.88, r + dr)
          this.r[i] = r
          if (r - this.lastEraseR[i]! >= 0.35) {
            this.pushEraseDot(x, y, r * 1.38, r * 1.48)
            this.lastEraseR[i] = r
          }
        }
      }

      const rCrit = this.computeCritRadius(localMu, fricParam, this.pinNoise[i]!)
      const ratioSq = (rCrit * rCrit) / Math.max(4.0, r * r)

      if (vy <= 1.2) {
        if (this.shedVolBudget[i]! > 1e-4) {
          const curV = r * r * r
          const targetR = Math.min(24.0, Math.cbrt(curV + this.shedVolBudget[i]!))
          const retractedV = targetR * targetR * targetR - curV
          r = targetR
          this.r[i] = r
          this.stats.volShedTotal = Math.max(
            0,
            this.stats.volShedTotal - retractedV,
          )
          this.shedVolBudget[i] = 0
          if (r - this.lastEraseR[i]! >= 0.3) {
            this.pushEraseDot(x, y, r * 1.38, r * 1.48)
            this.lastEraseR[i] = r
          }
        }

        if (ratioSq < 1.0) {
          const netG = gEff * (1.0 - ratioSq)
          vy += netG * dt
        } else if (inCleanZone && !this.isTrail[i] && r > minR * 1.45) {
          vy += 120.0 * speedScale * dt
        } else if (!this.isTrail[i] && r > minR * 2.4 && ratioSq < 1.08) {
          const creepProb = (1.08 - ratioSq) * 0.65 * dt
          if (this.rand() < creepProb) {
            vy += (16.0 + 22.0 * this.rand()) * speedScale
          } else {
            vy = 0
          }
        } else {
          vy = 0
        }
        vx *= Math.pow(0.01, dt)
      } else {
        const kineticEase = smoothstep(28.0, 130.0, vy)
        const dynRatioSq = ratioSq * lerp(0.96, 0.72, kineticEase)
        const netGravAccel = gEff * (1.0 - dynRatioSq)
        const viscCoeff =
          (11.2 / Math.max(4.5, r)) * (0.62 + 0.56 * localMu * fricParam)
        const lowSpeedPinDrag =
          dynRatioSq > 0.62
            ? smoothstep(78.0, 4.0, vy) * 92.0 * (dynRatioSq - 0.6)
            : 0.0
        const viscDrag = viscCoeff * vy + 0.00085 * vy * vy + lowSpeedPinDrag

        vy = vy + (netGravAccel - viscDrag) * dt
        if (vy <= 1.2 && dynRatioSq >= 0.82 && !inCleanZone) {
          vy = 0
        } else {
          vy = clamp(vy, 0, maxVy)
        }

        const vyFactor = smoothstep(6.0, 95.0, vy)
        const rivuletPull = wetGradX * 520.0 * vyFactor
        const roughSteer = -gradMuX * 640.0 * vyFactor * (0.55 + 0.45 * fricParam)
        const windLat = sinWind * 18.0 * speedScale * vyFactor

        vx += (rivuletPull + roughSteer + windLat) * dt
        const inMergeWindow = this.mergeMeanderTimer[i]! > 0
        const maxLat = inMergeWindow
          ? Math.max(76.0, vy * 0.62)
          : Math.max(24.0, vy * 0.36)
        vx = clamp(vx, -maxLat, maxLat)
        vx *= Math.pow(inMergeWindow ? 0.28 : 0.16, dt)
      }

      // Hard anti-gravity invariant
      if (vy < 0) vy = 0
      const stepX = vx * dt
      const stepY = vy * dt
      x += stepX
      y += stepY

      if (stepY < -1e-6) this.stats.upwardMoves++

      if (
        y - r * 3.0 > this.height ||
        x < -r * 3.5 ||
        x > this.width + r * 3.5
      ) {
        this.freeDrop(i)
        continue
      }

      this.x[i] = x
      this.y[i] = y
      this.vx[i] = vx
      this.vy[i] = vy

      const targetSlide = smoothstep(10.0, 220.0, vy)
      this.slideState[i] =
        this.slideState[i]! +
        (targetSlide - this.slideState[i]!) * Math.min(1.0, dt * 9.0)

      const targetAngle =
        vy > 8.0
          ? clamp(Math.atan2(vx, vy), -0.46, 0.46)
          : this.tiltAngle[i]! * Math.pow(0.25, dt)
      this.tiltAngle[i] =
        this.tiltAngle[i]! +
        (targetAngle - this.tiltAngle[i]!) * Math.min(1.0, dt * 11.0)

      const speedNorm = clamp(vy / 280.0, 0.0, 1.25)
      const targetTail =
        !this.isTrail[i] && vy > 12.0
          ? clamp(
              speedNorm *
                (0.48 + 0.52 * trailParam) *
                clamp((r - 5.5) / 10.0, 0.2, 1.15),
              0.0,
              1.38,
            )
          : 0.0
      this.tailLen[i] =
        this.tailLen[i]! +
        (targetTail - this.tailLen[i]!) *
          Math.min(1.0, dt * (targetTail > this.tailLen[i]! ? 7.5 : 4.5))

      const movedDist = Math.sqrt(stepX * stepX + stepY * stepY)

      if (movedDist > 0.2 && r > minR * 0.85) {
        this.pushEraseAndTrailSegment(this.prevX[i]!, this.prevY[i]!, x, y, r)
        this.lastEraseR[i] = r
        this.surface.stampWetSegment(
          this.prevX[i]! * invW,
          this.prevY[i]! * invH,
          x * invW,
          y * invH,
          r * 1.15 * invW,
          r * 1.15 * invH,
          clamp(0.45 + r * 0.04, 0.5, 1.0),
        )

        const pinKeepR = Math.max(minR * 1.45, rCrit * 0.8)
        if (vy > 6.0 && r > pinKeepR && (!protectClean || dClean > 0.96)) {
          const V = r * r * r
          const minV = pinKeepR * pinKeepR * pinKeepR
          const diam = 2.0 * r
          const wetSave = 1.0 - 0.35 * localWet
          const dV = Math.min(
            V * volLossPerDiam * wetSave * (movedDist / diam),
            Math.max(0, V - minV),
          )
          if (dV > 0) {
            r = Math.cbrt(V - dV)
            this.r[i] = r
            this.shedVolBudget[i] = this.shedVolBudget[i]! + dV
            this.stats.volShedTotal += dV
          }

          if (trailParam > 0.05) {
            this.trailDist[i] = this.trailDist[i]! + movedDist
            const sharpTurn = Math.abs(vx) > 26.0 ? 0.42 : 0.0
            const pinchChance =
              (pinSite * 0.92 + sharpTurn + 0.28) * clamp(trailParam, 0.2, 1.8)
            const budgetFull = this.shedVolBudget[i]! >= 4.2 * 4.2 * 4.2
            if (
              this.trailDist[i]! >= this.nextTrail[i]! &&
              (budgetFull || this.rand() < pinchChance)
            ) {
              const availV = this.shedVolBudget[i]!
              const takeFrac = budgetFull
                ? 0.8 + this.rand() * 0.2
                : 0.65 + this.rand() * 0.32
              const beadV = Math.min(availV * takeFrac, 6.2 * 6.2 * 6.2)
              const childR = Math.cbrt(Math.max(0, beadV))
              if (childR >= 1.85) {
                const gapMoved = this.trailDist[i]!
                this.trailDist[i] = 0
                const ang = this.tiltAngle[i]!
                const backDist = Math.max(
                  r * 1.28 + childR * 0.55,
                  r * (0.96 + this.tailLen[i]! * 0.62),
                )
                const bx =
                  x - Math.sin(ang) * backDist + (this.rand() - 0.5) * r * 0.24
                const by = y - Math.cos(ang) * backDist
                if (by > 2 && this.activeCount < MAX_DROPS - 16) {
                  const spawned = this.spawnResidualBead(
                    i,
                    bx,
                    by,
                    childR,
                    ang,
                    vy,
                  )
                  if (spawned >= 0) {
                    this.shedVolBudget[i] = Math.max(
                      0,
                      this.shedVolBudget[i]! - beadV,
                    )
                    this.stats.volTrailSpawned += beadV
                    if (this.stats.trailGaps.length < 2000) {
                      this.stats.trailGaps.push(gapMoved)
                    }
                  }
                }
                const expU = -Math.log(Math.max(0.03, this.rand()))
                this.nextTrail[i] = Math.max(
                  14.0,
                  (8.0 + expU * 62.0) / Math.max(0.45, trailParam),
                )
              }
            }
          }
        }
      }
    }

    // 4. Two-zone momentum-conserving coalescence
    this.resolveCoalescence(dt, params, maxVy)

    // 5. Refresh exact counts & pack GPU instances
    let finalMovingHeroes = 0
    let finalLarge = 0
    for (let i = 0; i < MAX_DROPS; i++) {
      if (!this.alive[i] || this.isTrail[i]) continue
      if (this.r[i]! >= largeThresh) {
        finalLarge++
        if (this.vy[i]! > 15.0) finalMovingHeroes++
      }
    }
    this.movingHeroCount = finalMovingHeroes
    this.largeDropCount = finalLarge
    this.packInstances()
  }

  packInstances(): void {
    const out = this.dropInstanceData
    let count = 0

    for (let i = 0; i < MAX_DROPS; i++) {
      if (!this.alive[i]) continue
      const r = this.r[i]!
      const s = this.slideState[i]!
      const sx = this.spreadX[i]!
      const sy = this.spreadY[i]!
      const osc =
        this.oscAmp[i]! > 0.002 ? Math.sin(this.oscPhase[i]!) * this.oscAmp[i]! : 0.0

      const bond = clamp((r - 3.5) / 14.8, 0.0, 1.0)
      const baseThick = clamp((r - 1.3) / 18.5, 0.06, 1.0)
      const thickness = baseThick / (1.0 + 0.85 * Math.max(0, sx + sy))

      const baseAspectX = lerp(0.98, 0.91, bond)
      const baseAspectY = lerp(1.05, 1.24, bond)
      const oscScaleX = 1.0 + osc * 0.22
      const oscScaleY = 1.0 - osc * 0.18

      const rx = Math.max(
        1.4,
        r * (baseAspectX * (1.0 - 0.1 * s) + sx * 0.72) * oscScaleX,
      )
      const ry = Math.max(
        1.5,
        r * (baseAspectY * (1.0 + 0.18 * s) + sy * 0.64) * oscScaleY,
      )
      const alphaScale = r < 2.0 ? Math.max(0, (r - 0.9) / 1.1) : 1.0

      const o = count * 12
      out[o] = this.x[i]!
      out[o + 1] = this.y[i]!
      out[o + 2] = rx
      out[o + 3] = ry
      out[o + 4] = thickness
      out[o + 5] = s
      out[o + 6] = this.shapeSeed[i]!
      out[o + 7] = alphaScale
      out[o + 8] = this.tiltAngle[i]!
      out[o + 9] = this.tailLen[i]!
      out[o + 10] = osc
      out[o + 11] = bond
      count++
    }

    this.dropInstanceCount = count
  }

  getSpeedSnapshot(params: Pick<RainSimParams, 'fallSpeed'>): RainSpeedSnapshot {
    const largeThresh = 10.5
    const maxVy = 460 + 260 * Math.max(0.15, params.fallSpeed)
    let mainTotal = 0
    let mainStill = 0
    let mainSlow = 0
    let mainMid = 0
    let mainFast = 0
    let mainCeiling = 0
    let largeTotal = 0
    let largeMoving = 0

    for (let i = 0; i < MAX_DROPS; i++) {
      if (!this.alive[i] || this.isTrail[i]) continue
      mainTotal++
      const vy = this.vy[i]!
      if (vy <= 1.2) mainStill++
      else if (vy <= 80.0) mainSlow++
      else if (vy <= 240.0) mainMid++
      else mainFast++
      if (vy >= maxVy * 0.92) mainCeiling++

      if (this.r[i]! >= largeThresh) {
        largeTotal++
        if (vy > 15.0) largeMoving++
      }
    }
    return {
      mainTotal,
      mainStill,
      mainSlow,
      mainMid,
      mainFast,
      mainCeiling,
      largeTotal,
      largeMoving,
      trailCount: this.trailCount,
      maxVy,
    }
  }

  findBestHeroRegion(cropW: number, cropH: number): HeroRegionResult {
    let bestIdx = -1
    let bestScore = -1
    for (let i = 0; i < MAX_DROPS; i++) {
      if (!this.alive[i] || this.isTrail[i]) continue
      const x = this.x[i]!
      const y = this.y[i]!
      const vy = this.vy[i]!
      if (x < cropW * 0.35 || x > this.width - cropW * 0.35) continue
      if (y < this.height * 0.22 || y > this.height * 0.78) continue
      const speedSweet = vy > 25 && vy < 400 ? 110 : vy > 6 ? 45 : 0
      const score = this.r[i]! * 4.5 + speedSweet + this.tailLen[i]! * 50
      if (score > bestScore) {
        bestScore = score
        bestIdx = i
      }
    }
    if (bestIdx < 0) {
      return {
        x: Math.round(this.width * 0.2),
        y: Math.round(this.height * 0.36),
        dropR: 0,
        dropVy: 0,
      }
    }
    const cx = Math.max(
      0,
      Math.min(this.width - cropW, Math.round(this.x[bestIdx]! - cropW * 0.5)),
    )
    const cy = Math.max(
      0,
      Math.min(this.height - cropH, Math.round(this.y[bestIdx]! - cropH * 0.42)),
    )
    return {
      x: cx,
      y: cy,
      dropX: this.x[bestIdx]!,
      dropY: this.y[bestIdx]!,
      dropR: this.r[bestIdx]!,
      dropVy: this.vy[bestIdx]!,
    }
  }
}

/**
 * Headless deterministic physics invariant auditor (used in CI Vitest tests).
 */
export function runPhysicsAudit(options?: {
  readonly durationSec?: number
  readonly presetId?: 0 | 1 | 2 | 3 | 4
  readonly width?: number
  readonly height?: number
  readonly seed?: number
  readonly dt?: number
}): RainPhysicsAuditResult {
  const dur = options?.durationSec ?? 60
  const pid: 0 | 1 | 2 | 3 | 4 = options?.presetId ?? 3
  const dt = options?.dt ?? 1 / 60
  const steps = Math.round(dur / dt)
  const testSim = new RainSimulation(
    options?.width ?? 2560,
    options?.height ?? 1440,
    options?.seed ?? 991128,
  )
  testSim.setLayoutMetrics(704, 1.0)
  const p = { ...PRESETS[pid] }

  let upwardNonMergeMoves = 0
  let overlapTicks = 0
  let consecutiveOverlapPeak = 0
  let curOverlapRun = 0
  let burrSamples = 0
  let maxBurrsInFrame = 0
  let stationaryShrinkSteps = 0
  let rapidShrink12To4In3s = 0

  const prevR = new Float32Array(MAX_DROPS)
  const prevId = new Int32Array(MAX_DROPS)
  const prevVy = new Float32Array(MAX_DROPS)
  const hiSeenTime = new Float32Array(MAX_DROPS)
  hiSeenTime.fill(-1)

  for (let s = 0; s < steps; s++) {
    const simT = s * dt
    for (let i = 0; i < MAX_DROPS; i++) {
      if (testSim.alive[i]) {
        prevR[i] = testSim.r[i]!
        prevId[i] = testSim.dropId[i]!
        prevVy[i] = testSim.vy[i]!
      } else {
        prevId[i] = 0
        hiSeenTime[i] = -1
      }
    }

    testSim.step(dt, p, false, true)

    for (let i = 0; i < MAX_DROPS; i++) {
      if (!testSim.alive[i]) {
        hiSeenTime[i] = -1
        continue
      }
      const curId = testSim.dropId[i]!
      if (curId === prevId[i]!) {
        if (!testSim.mergedThisStep[i] && testSim.y[i]! - testSim.prevY[i]! < -1e-6) {
          upwardNonMergeMoves++
        }
        if (
          prevVy[i]! <= 1.2 &&
          testSim.vy[i]! <= 1.2 &&
          testSim.r[i]! < prevR[i]! - 1e-4
        ) {
          stationaryShrinkSteps++
        }
        if (testSim.r[i]! >= 12.0) {
          hiSeenTime[i] = simT
        } else if (
          hiSeenTime[i]! >= 0 &&
          testSim.r[i]! < 4.0 &&
          simT - hiSeenTime[i]! <= 3.0
        ) {
          rapidShrink12To4In3s++
          hiSeenTime[i] = -1
        }
      } else {
        hiSeenTime[i] = testSim.r[i]! >= 12.0 ? simT : -1
      }
    }

    if (s % 6 === 0) {
      const ov = testSim.countOverlappingPairs()
      if (ov > 0) {
        overlapTicks++
        curOverlapRun++
        if (curOverlapRun > consecutiveOverlapPeak) {
          consecutiveOverlapPeak = curOverlapRun
        }
      } else {
        curOverlapRun = 0
      }
      const burrs = testSim.countBurrPairs(10.5, 1.1)
      if (burrs > 0) {
        burrSamples++
        if (burrs > maxBurrsInFrame) maxBurrsInFrame = burrs
      }
    }
  }

  const gaps = testSim.stats.trailGaps
  let gapCV = 0
  let gapMean = 0
  if (gaps.length >= 2) {
    for (let k = 0; k < gaps.length; k++) gapMean += gaps[k]!
    gapMean /= gaps.length
    let sumSq = 0
    for (let k = 0; k < gaps.length; k++) {
      const d = gaps[k]! - gapMean
      sumSq += d * d
    }
    gapCV = gapMean > 1e-6 ? Math.sqrt(sumSq / gaps.length) / gapMean : 0
  }
  const liveBudget = testSim.getLiveTailBudget()
  const volShed = testSim.stats.volShedTotal
  const volSpawned = testSim.stats.volTrailSpawned
  const quantiles = testSim.getRadiusQuantiles()

  return {
    preset: pid,
    durationSec: dur,
    ticks: steps,
    upwardNonMergeMoves,
    internalUpwardSteps: testSim.stats.upwardMoves,
    totalMerges: testSim.stats.merges,
    overlapSamples: overlapTicks,
    persistentOverlapRunsOver200ms:
      consecutiveOverlapPeak >= 2 ? consecutiveOverlapPeak : 0,
    burrSamples,
    maxBurrsInFrame,
    stationaryShrinkSteps,
    rapidShrink12To4In3s,
    volShedTotal: Number(volShed.toFixed(1)),
    volTrailSpawned: Number(volSpawned.toFixed(1)),
    liveTailBudget: Number(liveBudget.toFixed(1)),
    trailVolConservationRatio:
      volShed > 0 ? Number((volSpawned / volShed).toFixed(4)) : 1,
    trailVolWithLiveBudgetRatio:
      volShed > 0 ? Number(((volSpawned + liveBudget) / volShed).toFixed(4)) : 1,
    trailGapCount: gaps.length,
    trailGapMean: Number(gapMean.toFixed(1)),
    trailSpacingCV: Number(gapCV.toFixed(3)),
    radiusQuantiles: quantiles,
  }
}
