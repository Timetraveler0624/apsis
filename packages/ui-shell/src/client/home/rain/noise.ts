/*
 * Clean-room deterministic PRNG, value noise, calm-night wind/squall envelopes,
 * seed=11 bokeh & city-light refraction generators, and 2D glass micro-roughness /
 * wet-rivulet lubrication field. Zero third-party dependencies.
 */
import type { BokehLightSpec, RefractLightSpec, SurfaceSample } from './types.js'

export function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0))
  return t * t * (3 - 2 * t)
}

export function quintic(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10)
}

export function createParkMiller(seed: number): () => number {
  let s = seed % 2147483647
  if (s <= 0) s += 2147483646
  return function next(): number {
    s = (s * 16807) % 2147483647
    return s / 2147483647
  }
}

export function createXorShift(seed: number): () => number {
  let x = (seed >>> 0) || 0x6d2b79f5
  return function next(): number {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) / 4294967296
  }
}

export function generateStartupSeed(): number {
  const nowPart = (Date.now() & 0x7fffffff) >>> 0
  const rndPart = Math.floor(Math.random() * 0x7fffffff) >>> 0
  return ((nowPart ^ ((rndPart << 7) | (rndPart >>> 25)) ^ 0x5bd1e995) >>> 0) || 133742
}

function hash1(n: number): number {
  let x = Math.imul(n ^ 0x45d9f3b, 0x45d9f3b)
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b)
  x = x ^ (x >>> 16)
  return (x >>> 0) / 4294967296
}

function hash2(ix: number, iy: number, seed: number): number {
  let h =
    Math.imul(ix, 374761393) +
    Math.imul(iy, 668265263) +
    Math.imul(seed, 1442695041)
  h = (h ^ (h >>> 13)) >>> 0
  h = Math.imul(h, 1274126177) >>> 0
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

export function valueNoise1D(x: number, offset = 0): number {
  const p = x + offset
  const i = Math.floor(p)
  const f = p - i
  const u = quintic(f)
  const a = hash1(i)
  const b = hash1(i + 1)
  return a + (b - a) * u
}

export function valueNoise2D(x: number, y: number, seed: number): number {
  const ix = Math.floor(x)
  const iy = Math.floor(y)
  const fx = x - ix
  const fy = y - iy
  const u = quintic(fx)
  const v = quintic(fy)
  const v00 = hash2(ix, iy, seed)
  const v10 = hash2(ix + 1, iy, seed)
  const v01 = hash2(ix, iy + 1, seed)
  const v11 = hash2(ix + 1, iy + 1, seed)
  const nx0 = v00 + (v10 - v00) * u
  const nx1 = v01 + (v11 - v01) * u
  return nx0 + (nx1 - nx0) * v
}

export function squallEnvelope(
  timeSec: number,
  basePeriodSec = 55,
  seedOffset = 17.3,
): number {
  const p = Math.max(8, basePeriodSec || 55)
  const s = seedOffset || 17.3
  const n1 = valueNoise1D(timeSec / p, s)
  const n2 = valueNoise1D(timeSec / (p * 1.6180339887), s + 131.7)
  const n3 = valueNoise1D(timeSec / (p * 2.4142135624), s + 419.3)
  const raw = n1 * 0.52 + n2 * 0.31 + n3 * 0.17
  return clamp01((raw - 0.14) / 0.72)
}

export function windTilt(timeSec: number, seedOffset = 0): number {
  // Calm-night zero-mean micro-breeze with no constant rightward drift bias
  const s = seedOffset + 73.1
  const a = valueNoise1D(timeSec / 31.0, s) - 0.5
  const b = valueNoise1D(timeSec / 73.7, s + 211.0) - 0.5
  return (a * 0.65 + b * 0.35) * 0.018
}

/**
 * Exact 90 bokeh spots matching Apsis shell/bokeh.ts (seed = 11).
 */
export function generateBokehData(seed = 11): readonly BokehLightSpec[] {
  const r = createParkMiller(seed)
  const out: BokehLightSpec[] = []
  for (let i = 0; i < 90; i++) {
    const band = r() < 0.8
    const big = r() < 0.12
    const xPct = r() * 104 - 2
    const yPct = band ? 52 + (r() + r() - 1) * 12 : 20 + r() * 72
    const s = big ? 70 + r() * 70 : 12 + Math.pow(r(), 2) * 34
    const c: 1 | 2 | 3 = r() < 0.18 ? 3 : r() < 0.6 ? 1 : 2
    const o = big ? 0.05 + r() * 0.05 : 0.1 + r() * 0.22
    const b = big ? 10 : 3 + r() * 4
    out.push({
      x: xPct / 100,
      y: yPct / 100,
      size: s,
      colorIdx: c,
      opacity: o,
      blur: b,
      big,
      phase: (i * 2.3999632) % 6.2831853,
    })
  }
  return out
}

/**
 * Physically grounded distant city-light orbs for the unfrosted refraction backdrop.
 * Reuses exact seed=11 positions (90 primary + 46 secondary = 136 lights) so each
 * droplet's refracted light corresponds faithfully to the real defocused lights behind it.
 */
export function generateRefractLights(seed = 11): readonly RefractLightSpec[] {
  const base = generateBokehData(seed)
  const r = createParkMiller(seed + 7919)
  const out: RefractLightSpec[] = []

  for (let i = 0; i < base.length; i++) {
    const b = base[i]!
    out.push({
      x: b.x,
      y: b.y,
      size: b.big ? b.size * 0.82 : Math.max(18, b.size * 0.86),
      colorIdx: b.colorIdx,
      opacity: Math.min(0.64, b.opacity * (b.big ? 1.45 : 1.65)),
      blur: b.big ? 10.0 : 4.5,
    })
  }

  for (let i = 0; i < 46; i++) {
    const x = r() * 1.04 - 0.02
    const y = 0.04 + r() * 0.92
    const c: 1 | 2 | 3 = r() < 0.38 ? 3 : r() < 0.72 ? 1 : 2
    const isHorizon = Math.abs(y - 0.56) < 0.17
    const isUpper = y < 0.36
    out.push({
      x,
      y,
      size: isHorizon
        ? 14 + r() * 18
        : isUpper
          ? 16 + r() * 24
          : 18 + r() * 26,
      colorIdx: c,
      opacity: isHorizon
        ? 0.08 + r() * 0.1
        : isUpper
          ? 0.2 + r() * 0.22
          : 0.16 + r() * 0.18,
      blur: isUpper ? 4.5 + r() * 5.0 : 5.5 + r() * 6.5,
    })
  }

  return out
}

/**
 * 2D Glass Surface Micro-Roughness, Pinning-Site & Wet-Rivulet Field.
 * Default 192x108 grid (~13.3 CSS pixels per cell at 2560x1440) balances smooth bilinear
 * rivulet channeling with low CPU decayWet overhead.
 */
export class SurfaceField {
  readonly cols: number
  readonly rows: number
  seed: number
  readonly mu: Float32Array
  readonly pinSite: Float32Array
  readonly wet: Float32Array
  readonly cluster: Float32Array

  constructor(cols = 192, rows = 108, seed = 409) {
    this.cols = Math.max(4, cols | 0)
    this.rows = Math.max(4, rows | 0)
    this.seed = seed || 409
    const total = this.cols * this.rows
    this.mu = new Float32Array(total)
    this.pinSite = new Float32Array(total)
    this.wet = new Float32Array(total)
    this.cluster = new Float32Array(total)
    this.rebuild(this.seed)
  }

  rebuild(seed: number): void {
    this.seed = seed
    const cols = this.cols
    const rows = this.rows
    for (let y = 0; y < rows; y++) {
      const ny = y / rows
      for (let x = 0; x < cols; x++) {
        const nx = x / cols
        const n1 = valueNoise2D(nx * 4.2, ny * 2.6, seed)
        const n2 = valueNoise2D(nx * 12.5, ny * 7.8, seed + 37)
        const n3 = valueNoise2D(nx * 32.0, ny * 20.0, seed + 91)
        const n4 = valueNoise2D(nx * 70.0, ny * 42.0, seed + 149)
        const v = n1 * 0.44 + n2 * 0.29 + n3 * 0.17 + n4 * 0.1
        // Wide physical contact-angle hysteresis band [0.28, 2.72]
        this.mu[y * cols + x] = 0.28 + Math.pow(v, 1.05) * 2.44

        // Sparse sharp micro-defect pinning sites
        const defect = valueNoise2D(nx * 64.0, ny * 40.0, seed + 311)
        this.pinSite[y * cols + x] = smoothstep(0.66, 0.9, defect)

        this.wet[y * cols + x] = 0

        // Smooth organic condensation coverage
        const c1 = valueNoise2D(nx * 3.8, ny * 2.4, seed + 173)
        const c2 = valueNoise2D(nx * 10.5, ny * 6.8, seed + 257)
        const cPatch = clamp01((c1 * 0.62 + c2 * 0.38 - 0.16) / 0.66)
        const edgeCool = Math.min(
          1,
          Math.hypot((nx - 0.5) * 1.35, (ny - 0.5) * 1.25),
        )
        this.cluster[y * cols + x] =
          0.62 + 0.38 * Math.pow(cPatch, 1.05) * (0.78 + 0.22 * edgeCool)
      }
    }
  }

  sampleCluster(nx: number, ny: number): number {
    const cols = this.cols
    const rows = this.rows
    const ix = Math.max(0, Math.min(cols - 1, Math.floor(nx * cols)))
    const iy = Math.max(0, Math.min(rows - 1, Math.floor(ny * rows)))
    return this.cluster[iy * cols + ix]!
  }

  clearWet(): void {
    this.wet.fill(0)
  }

  decayWet(dt: number, fogRecoverySpeed: number): void {
    const decay = (dt / 46.0) * fogRecoverySpeed
    const wet = this.wet
    for (let i = 0, len = wet.length; i < len; i++) {
      const v = wet[i]! - decay
      wet[i] = v > 0 ? v : 0
    }
  }

  /**
   * Stamps a soft Gaussian-profile wet rivulet along a sliding drop's segment
   * so subsequent drops feel a smooth inward capillary attraction toward the channel center.
   */
  stampWetSegment(
    nx0: number,
    ny0: number,
    nx1: number,
    ny1: number,
    radiusNormX: number,
    radiusNormY: number,
    strength = 1.0,
  ): void {
    const cols = this.cols
    const rows = this.rows
    const colsM1 = cols - 1
    const rowsM1 = rows - 1
    const dx = (nx1 - nx0) * colsM1
    const dy = (ny1 - ny0) * rowsM1
    const steps = Math.max(1, Math.min(10, Math.ceil(Math.hypot(dx, dy) / 0.8)))
    const rx = Math.max(1.2, radiusNormX * colsM1)
    const ry = Math.max(1.2, radiusNormY * rowsM1)
    const irx = Math.ceil(rx)
    const iry = Math.ceil(ry)

    for (let s = 1; s <= steps; s++) {
      const t = s / steps
      const cx = (nx0 + (nx1 - nx0) * t) * colsM1
      const cy = (ny0 + (ny1 - ny0) * t) * rowsM1
      const x0 = Math.max(0, Math.floor(cx - irx))
      const x1 = Math.min(colsM1, Math.ceil(cx + irx))
      const y0 = Math.max(0, Math.floor(cy - iry))
      const y1 = Math.min(rowsM1, Math.ceil(cy + iry))
      for (let y = y0; y <= y1; y++) {
        const dyN = (y - cy) / ry
        const dy2 = dyN * dyN
        if (dy2 >= 1.0) continue
        const rowOff = y * cols
        for (let x = x0; x <= x1; x++) {
          const dxN = (x - cx) / rx
          const d2 = dxN * dxN + dy2
          if (d2 >= 1.0) continue
          const wVal = (1.0 - d2) * strength
          const idx = rowOff + x
          if (wVal > this.wet[idx]!) this.wet[idx] = wVal
        }
      }
    }
  }

  private bilerpWet(fx: number, fy: number): number {
    const cols = this.cols
    const rows = this.rows
    const cfx = fx < 0 ? 0 : fx > cols - 1.001 ? cols - 1.001 : fx
    const cfy = fy < 0 ? 0 : fy > rows - 1.001 ? rows - 1.001 : fy
    const ix = cfx | 0
    const iy = cfy | 0
    const tx = cfx - ix
    const ty = cfy - iy
    const i00 = iy * cols + ix
    const i01 = i00 + cols
    const wet = this.wet
    const w0 = wet[i00]! + (wet[i00 + 1]! - wet[i00]!) * tx
    const w1 = wet[i01]! + (wet[i01 + 1]! - wet[i01]!) * tx
    return w0 + (w1 - w0) * ty
  }

  private bilerpEffMu(fx: number, fy: number): number {
    const cols = this.cols
    const rows = this.rows
    const cfx = fx < 0 ? 0 : fx > cols - 1.001 ? cols - 1.001 : fx
    const cfy = fy < 0 ? 0 : fy > rows - 1.001 ? rows - 1.001 : fy
    const ix = cfx | 0
    const iy = cfy | 0
    const tx = cfx - ix
    const ty = cfy - iy
    const i00 = iy * cols + ix
    const i10 = i00 + 1
    const i01 = i00 + cols
    const i11 = i01 + 1
    const mu = this.mu
    const wet = this.wet
    const m00 = mu[i00]! * (1.0 - 0.58 * wet[i00]!)
    const m10 = mu[i10]! * (1.0 - 0.58 * wet[i10]!)
    const m01 = mu[i01]! * (1.0 - 0.58 * wet[i01]!)
    const m11 = mu[i11]! * (1.0 - 0.58 * wet[i11]!)
    const m0 = m00 + (m10 - m00) * tx
    const m1 = m01 + (m11 - m01) * tx
    return m0 + (m1 - m0) * ty
  }

  /**
   * Bilinear sample of effective pinning mu, local wet level, defect pinSite,
   * and strictly symmetric continuous horizontal gradients (zero floor-rounding drift bias).
   */
  sample(nx: number, ny: number, out: SurfaceSample): void {
    const cols = this.cols
    const rows = this.rows
    const fx = Math.max(0, Math.min(cols - 1.001, nx * (cols - 1)))
    const fy = Math.max(0, Math.min(rows - 1.001, ny * (rows - 1)))
    const ix = Math.round(fx)
    const iy = Math.round(fy)
    const pinIdx = Math.min(rows - 1, iy) * cols + Math.min(cols - 1, ix)

    out.wet = this.bilerpWet(fx, fy)
    out.mu = this.bilerpEffMu(fx, fy)
    out.pinSite = this.pinSite[pinIdx]!

    // Strictly symmetric continuous central difference (+/- 1.2 cells)
    const h = 1.2
    out.gradX = (this.bilerpEffMu(fx + h, fy) - this.bilerpEffMu(fx - h, fy)) * 0.5
    out.wetGradX = (this.bilerpWet(fx + h, fy) - this.bilerpWet(fx - h, fy)) * 0.5
  }
}
