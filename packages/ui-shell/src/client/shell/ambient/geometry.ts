/*
 * Pure mathematical Frenet-Serret constant-arc-length ribbon choreography for
 * Apsis Page Ambient Backdrop ("Ambient Drift" / 流光织境, UX-2.5A).
 *
 * Integrating unit tangent angles along constant arc steps guarantees:
 * - Zero self-folding cusps or artificial length distortion when morphing between
 *   straight lines, flowing silk waves, and precision chamfered geometric figures.
 * - Seamless loop closure: `closeWeight` (0.92..0.982) snaps endpoints together to 0.00px
 *   BEFORE `closeBlend` (0.975..0.998) raises end-cap opacity, preventing clipped seams.
 */

export type AmbientGeoType = 'hex' | 'orbit' | 'diamond' | 'triangle' | 'spiral' | 'waveLoop'

export type AmbientRibbonColorRole = 'accent' | 'silver'

export interface AmbientRibbonGroupSpec {
  readonly anchorX: number
  readonly anchorY: number
  readonly driftX: number
  readonly driftY: number
  readonly arcLen: number
  readonly angle: number
  readonly period: number
  readonly phase: number
  readonly geoType: AmbientGeoType
  readonly squashY: number
  readonly tilt: number
  readonly colorRole: AmbientRibbonColorRole
  readonly colorStart: number
  readonly colorMid: number
  readonly colorEnd: number
  readonly widthPx: number
  readonly alpha: number
  readonly echoCount: number
  readonly parallax: number
}

export interface RibbonPhaseWeights {
  readonly wLine: number
  readonly wWave: number
  readonly wGeo: number
}

export const AMBIENT_RIBBON_GROUPS: readonly AmbientRibbonGroupSpec[] = Object.freeze([
  // Left wing hero (accent): calm silver-cyan body with flowing glacier-cyan -> violet -> champagne
  Object.freeze({
    anchorX: 0.135,
    anchorY: 0.37,
    driftX: 0.038,
    driftY: 0.085,
    arcLen: 0.88,
    angle: -0.58,
    period: 30.0,
    phase: 0.42,
    geoType: 'hex',
    squashY: 1.0,
    tilt: 0.0,
    colorRole: 'accent',
    colorStart: 0.0,
    colorMid: 1.0,
    colorEnd: 2.0,
    widthPx: 20,
    alpha: 0.74,
    echoCount: 2,
    parallax: 24,
  }),
  // Right wing hero (accent): violet -> dusk rose -> champagne tilted 3D orbital ring
  Object.freeze({
    anchorX: 0.865,
    anchorY: 0.42,
    driftX: 0.042,
    driftY: 0.09,
    arcLen: 0.94,
    angle: 0.5,
    period: 33.0,
    phase: 0.78,
    geoType: 'orbit',
    squashY: 0.56,
    tilt: -0.34,
    colorRole: 'accent',
    colorStart: 1.0,
    colorMid: 4.0,
    colorEnd: 2.0,
    widthPx: 22,
    alpha: 0.76,
    echoCount: 2,
    parallax: 26,
  }),
  // Lower-left secondary (calm silver with teal/champagne pulse glints): chamfered diamond
  Object.freeze({
    anchorX: 0.155,
    anchorY: 0.76,
    driftX: 0.045,
    driftY: 0.055,
    arcLen: 0.74,
    angle: -0.26,
    period: 27.0,
    phase: 0.08,
    geoType: 'diamond',
    squashY: 0.78,
    tilt: 0.12,
    colorRole: 'silver',
    colorStart: 3.0,
    colorMid: 0.0,
    colorEnd: 2.0,
    widthPx: 17,
    alpha: 0.64,
    echoCount: 1,
    parallax: 18,
  }),
  // Lower-right secondary (calm silver with champagne pulse glints): chamfered triangle
  Object.freeze({
    anchorX: 0.85,
    anchorY: 0.77,
    driftX: 0.04,
    driftY: 0.055,
    arcLen: 0.76,
    angle: 0.32,
    period: 28.5,
    phase: 0.56,
    geoType: 'triangle',
    squashY: 1.0,
    tilt: 0.0,
    colorRole: 'silver',
    colorStart: 2.0,
    colorMid: 0.0,
    colorEnd: 3.0,
    widthPx: 17,
    alpha: 0.64,
    echoCount: 1,
    parallax: 20,
  }),
  // Deep far-field sweeping ribbon 1 (calm silver): golden spiral <-> diagonal line
  Object.freeze({
    anchorX: 0.36,
    anchorY: 0.25,
    driftX: 0.22,
    driftY: 0.08,
    arcLen: 1.12,
    angle: -0.24,
    period: 38.0,
    phase: 0.22,
    geoType: 'spiral',
    squashY: 0.82,
    tilt: -0.18,
    colorRole: 'silver',
    colorStart: 0.1,
    colorMid: 3.1,
    colorEnd: 1.1,
    widthPx: 25,
    alpha: 0.44,
    echoCount: 1,
    parallax: 11,
  }),
  // Deep far-field sweeping ribbon 2 (calm silver): slender S-wave loop <-> line
  Object.freeze({
    anchorX: 0.66,
    anchorY: 0.82,
    driftX: 0.22,
    driftY: 0.1,
    arcLen: 1.05,
    angle: 0.18,
    period: 35.0,
    phase: 0.9,
    geoType: 'waveLoop',
    squashY: 0.68,
    tilt: 0.16,
    colorRole: 'silver',
    colorStart: 4.0,
    colorMid: 1.2,
    colorEnd: 0.0,
    widthPx: 23,
    alpha: 0.44,
    echoCount: 1,
    parallax: 10,
  }),
])

export function smootherstep(edge0: number, edge1: number, x: number): number {
  const denom = edge1 - edge0
  if (denom === 0) return x >= edge1 ? 1 : 0
  const t = Math.max(0, Math.min(1, (x - edge0) / denom))
  return t * t * t * (t * (t * 6 - 15) + 10)
}

export function isClosedAmbientGeo(geoType: AmbientGeoType): boolean {
  return (
    geoType === 'hex' ||
    geoType === 'diamond' ||
    geoType === 'triangle' ||
    geoType === 'orbit'
  )
}

/**
 * Evaluate continuous tangent angle `theta(s) in [0, 2*pi]` for a precision chamfered
 * regular n-gon. Straight segments stay strictly flat; corners turn smoothly over `+-cornerW`
 * via C2 quintic smootherstep, with `s = 0` and `s = 1` centered on a flat edge midpoint.
 */
export function evalPolygonTangentAngle(s: number, sides: number, cornerW: number): number {
  const turn = (Math.PI * 2) / sides
  let total = 0
  for (let k = 0; k < sides; k++) {
    const vk = (k + 0.5) / sides
    total += turn * smootherstep(vk - cornerW, vk + cornerW, s)
  }
  return total
}

export function evalGeoTangentAngle(geoType: AmbientGeoType, s: number): number {
  switch (geoType) {
    case 'hex':
      return evalPolygonTangentAngle(s, 6, 0.028)
    case 'diamond':
      return evalPolygonTangentAngle(s, 4, 0.032)
    case 'triangle':
      return evalPolygonTangentAngle(s, 3, 0.042)
    case 'orbit':
      return s * Math.PI * 2.0
    case 'spiral':
      return Math.pow(Math.max(0, s), 1.48) * Math.PI * 3.15
    case 'waveLoop':
      return Math.sin(s * Math.PI * 2.0) * 1.95 + (s - 0.5) * 0.4
  }
}

/**
 * 5-beat morph choreography along normalized cycle `u in [0, 1)`:
 * straight line -> flowing silk wave -> precision geometry hold -> flowing wave -> straight line.
 * Weights always sum strictly to `1.0`.
 */
export function evalRibbonPhaseWeights(cycle: number): RibbonPhaseWeights {
  const u = ((cycle % 1) + 1) % 1
  if (u < 0.16) return { wLine: 1, wWave: 0, wGeo: 0 }
  if (u < 0.34) {
    const f = smootherstep(0.16, 0.34, u)
    return { wLine: 1 - f, wWave: f, wGeo: 0 }
  }
  if (u < 0.52) {
    const f = smootherstep(0.34, 0.52, u)
    return { wLine: 0, wWave: 1 - f, wGeo: f }
  }
  if (u < 0.74) return { wLine: 0, wWave: 0, wGeo: 1 }
  if (u < 0.9) {
    const f = smootherstep(0.74, 0.9, u)
    return { wLine: 0, wWave: f, wGeo: 1 - f }
  }
  const f = smootherstep(0.9, 1.0, u)
  return { wLine: f, wWave: 1 - f, wGeo: 0 }
}

/**
 * Compute closure snap factor (`closeWeight`) and end-cap opacity blend (`closeBlend`).
 * Invariant: whenever `closeBlend > 0`, `closeWeight` is already near 1.0 (0.00px endpoint gap).
 */
export function computeClosureFactors(
  geoType: AmbientGeoType,
  wGeo: number,
): { readonly closeWeight: number; readonly closeBlend: number } {
  if (!isClosedAmbientGeo(geoType)) {
    return { closeWeight: 0, closeBlend: 0 }
  }
  return {
    closeWeight: wGeo > 0.92 ? smootherstep(0.92, 0.982, wGeo) : 0,
    closeBlend: smootherstep(0.975, 0.998, wGeo),
  }
}
