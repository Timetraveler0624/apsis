import { anomaly } from './scene/orbit.ts'

export interface Point {
  x: number
  y: number
  z: number
}

export type Orbit = { a: number; e: number; tilt: number; phase: number; radius: number }

export interface SatelliteOrbit extends Orbit {
  /** Ascending node twist around Y so unfolded sub-orbits fan into distinct 3D planes. */
  node: number
  /** Orbital angular velocity multiplier relative to parent clock. */
  speed: number
  /** Resting tight radius factor before the planet unfolds. */
  restScale: number
  /** Accent tint for the satellite disc and ring. */
  color: string
  /** Primary artifact/memory satellite linked to #moon-link. */
  primary?: boolean
}

export interface OrbitTelemetry {
  r: number
  periapsis: number
  apoapsis: number
  e: number
  nuDeg: number
}

/**
 * Three inclined Keplerian ellipses around the project star.
 * Eccentricities stay safely outside the star corona (periapsis >= 0.35 > 3x star core)
 * while making periapsis brightening and speed-up authentically visible.
 */
export const tracks: Orbit[] = [
  { a: 0.435, e: 0.19, tilt: 0.19, phase: 5.24, radius: 0.056 },
  { a: 0.715, e: 0.24, tilt: -0.13, phase: 3.12, radius: 0.081 },
  { a: 0.995, e: 0.16, tilt: 0.08, phase: 1.08, radius: 0.071 },
]

/**
 * Shadow-clone sub-orbits unfolding around each conversation planet on selection.
 * At rest they hug the planet as tiny companion moons; on focus they fan out into layered rings.
 */
export const satelliteGroups: readonly (readonly SatelliteOrbit[])[] = [
  // Planet 0 · Window light (saved preference + backdrop plate)
  [
    {
      a: 0.155,
      e: 0.09,
      tilt: 0.24,
      node: 0.25,
      phase: 0.85,
      radius: 0.0145,
      speed: 0.72,
      restScale: 0.56,
      color: '#f6d8a2',
      primary: true,
    },
    {
      a: 0.218,
      e: 0.07,
      tilt: -0.34,
      node: 1.85,
      phase: 3.9,
      radius: 0.011,
      speed: -0.46,
      restScale: 0.44,
      color: '#9ecdf2',
    },
  ],
  // Planet 1 · Companion lounge (selected quote + alternate voice + private memory boundary)
  [
    {
      a: 0.175,
      e: 0.08,
      tilt: 0.26,
      node: 0.1,
      phase: 0.72,
      radius: 0.015,
      speed: 0.68,
      restScale: 0.62,
      color: '#f8daa5',
      primary: true,
    },
    {
      a: 0.238,
      e: 0.11,
      tilt: -0.29,
      node: 1.4,
      phase: 2.95,
      radius: 0.0115,
      speed: -0.44,
      restScale: 0.5,
      color: '#a8d1f5',
    },
    {
      a: 0.296,
      e: 0.06,
      tilt: 0.41,
      node: 2.65,
      phase: 5.1,
      radius: 0.0095,
      speed: 0.31,
      restScale: 0.42,
      color: '#d5dde8',
    },
  ],
  // Planet 2 · Postcard workspace (exported PNG + live preview + local file)
  [
    {
      a: 0.168,
      e: 0.07,
      tilt: 0.22,
      node: 0.4,
      phase: 1.05,
      radius: 0.015,
      speed: 0.66,
      restScale: 0.58,
      color: '#f7dba7',
      primary: true,
    },
    {
      a: 0.228,
      e: 0.1,
      tilt: -0.32,
      node: 1.95,
      phase: 3.45,
      radius: 0.011,
      speed: -0.42,
      restScale: 0.46,
      color: '#b4cef4',
    },
    {
      a: 0.285,
      e: 0.08,
      tilt: 0.36,
      node: 3.1,
      phase: 5.45,
      radius: 0.0095,
      speed: 0.29,
      restScale: 0.39,
      color: '#cfd9e6',
    },
  ],
]

export function point(track: Orbit, theta: number): Point {
  const v = Math.sin(theta) * track.a * Math.sqrt(1 - track.e * track.e)
  return {
    x: (Math.cos(theta) + track.e) * track.a,
    y: v * Math.sin(track.tilt),
    z: v * Math.cos(track.tilt),
  }
}

export function satellitePoint(sat: SatelliteOrbit, theta: number, scale = 1): Point {
  const local = point({ ...sat, a: sat.a * scale }, theta)
  const cn = Math.cos(sat.node)
  const sn = Math.sin(sat.node)
  return {
    x: local.x * cn - local.z * sn,
    y: local.y,
    z: local.x * sn + local.z * cn,
  }
}

export function atTime(track: Orbit, seconds: number): Point {
  return point(track, anomaly(track.phase + (seconds * 0.018) / Math.pow(track.a, 1.5), track.e))
}

export function satelliteAtTime(sat: SatelliteOrbit, seconds: number, scale = 1): Point {
  const mean = sat.phase + (seconds * 0.018 * sat.speed) / Math.pow(Math.max(0.12, sat.a), 1.35)
  return satellitePoint(sat, anomaly(mean, sat.e), scale)
}

/** Normalized proximity to periapsis in [0, 1] for a given eccentric anomaly theta (periapsis at pi). */
export function periapsisProximity(track: Orbit, theta: number): number {
  const p = point(track, theta)
  const r = Math.hypot(p.x, p.y, p.z)
  const peri = track.a * (1 - track.e)
  const apo = track.a * (1 + track.e)
  const span = Math.max(1e-5, apo - peri)
  return Math.max(0, Math.min(1, 1 - (r - peri) / span))
}

/** Exact Keplerian orbital telemetry (radius, apsides, eccentricity, true anomaly in degrees). */
export function orbitTelemetry(track: Orbit, seconds: number): OrbitTelemetry {
  const mean = track.phase + (seconds * 0.018) / Math.pow(track.a, 1.5)
  const E = anomaly(mean, track.e)
  const p = point(track, E)
  const r = Math.hypot(p.x, p.y, p.z)
  // Because periapsis sits at E = pi (x = -a(1-e)), measure true anomaly nu from periapsis.
  const cosNu = -(Math.cos(E) + track.e) / (1 + track.e * Math.cos(E))
  const sinNu = (-Math.sqrt(1 - track.e * track.e) * Math.sin(E)) / (1 + track.e * Math.cos(E))
  let nuDeg = (Math.atan2(sinNu, cosNu) * 180) / Math.PI
  if (nuDeg < 0) nuDeg += 360
  return {
    r,
    periapsis: track.a * (1 - track.e),
    apoapsis: track.a * (1 + track.e),
    e: track.e,
    nuDeg,
  }
}

export const origin: Point = { x: 0, y: 0, z: 0 }

export function camera(
  yaw: number,
  pitch: number,
  roll: number,
  aim: Point,
  zoom: number,
  width: number,
  height: number,
) {
  const sp = Math.sin(pitch),
    cp = Math.cos(pitch)
  const sy = Math.sin(yaw),
    cy = Math.cos(yaw)
  const sr = Math.sin(roll),
    cr = Math.cos(roll)
  const distance = 4.65
  const factor = Math.min(width * 0.432, height * 0.54) * zoom
  return ({ x, y, z }: Point) => {
    x -= aim.x
    y -= aim.y
    z -= aim.z
    const right = x * cy - z * sy
    const fwd = z * cy + x * sy
    const down = y * cp + fwd * sp
    const depth = fwd * cp - y * sp
    const scale = (factor * distance) / (distance - depth)
    return {
      x: width * 0.49 + scale * (right * cr - down * sr),
      y: height * 0.466 + scale * (right * sr + down * cr),
      scale,
      depth,
    }
  }
}
