import {
  ATLAS_BLACKHOLE_ID,
  ATLAS_LOUNGE_SYSTEM_ID,
  buildSessionOrbitMoons,
  getActiveStarSystems,
  getSessionSystemId,
  getStarSystemById,
  matchesAtlasSearch,
} from './atlasDataAdapter.js'
import {
  BH_BASIS,
  BH_NORMAL,
  DEFAULT_ATLAS_FONT_MONO,
  DEFAULT_ATLAS_FONT_SANS,
  INNER_ORBIT_CAPS,
  KUIPER_INNER_RADIUS,
  KUIPER_RADIAL_SPAN,
  MAX_INNER_PLANETS,
  MOON_KIND_RGB,
  ORBIT_BASES,
  ORBIT_DEFS,
  TAN_HALF_FOV,
  add3,
  clamp,
  cross3,
  cssColorToRgb01,
  dot3,
  formatCanvasRgba,
  hashString32,
  invalidateAtlasCanvasThemeCache,
  len3,
  lerp,
  normalize3,
  orbitBasis,
  orbitPoint,
  readLiveAtlasCanvasTheme,
  resolveAtlasChromePalette,
  scale3,
  seededRand,
  sub3,
  type AtlasCanvasThemeSnapshot,
  type AtlasChromePalette,
} from './atlasMath.js'

export {
  DEFAULT_ATLAS_FONT_MONO,
  DEFAULT_ATLAS_FONT_SANS,
  invalidateAtlasCanvasThemeCache,
  readLiveAtlasCanvasTheme,
  resolveAtlasChromePalette,
  type AtlasCanvasThemeSnapshot,
  type AtlasChromePalette,
}
import {
  isStarDragKind,
  type AtlasBodyOrbitState,
  type AtlasCameraBasis,
  type AtlasCameraState,
  type AtlasDragKind,
  type AtlasDraggingPlanetState,
  type AtlasHitTarget,
  type AtlasLens,
  type AtlasPlanetSnapBackState,
  type AtlasProjectedPoint,
  type AtlasRgb01,
  type AtlasSessionNode,
  type AtlasStarStyle,
  type AtlasStarSystem,
  type AtlasTier,
  type AtlasUniverseModel,
  type AtlasVec3,
} from './atlasTypes.js'

/** Opaque disk radius in a planet quad. The remaining area holds its ring and atmosphere. */
export const ATLAS_PLANET_BODY_LOCAL_R = 0.42

/** Stable even if the session moves, gets renamed, pinned, archived or changes partner. */
export function atlasSurfaceSeed(sessionId: string): number {
  // Mix the high and low bits before splitting the seed into longitude and tilt.
  const h = hashString32(sessionId)
  const mixed = Math.imul(h ^ (h >>> 16), 0x7feb352d)
  return (mixed ^ (mixed >>> 15)) >>> 0
}

export interface AtlasDrawItemBody {
  readonly kind: 'body'
  readonly mode: 0 | 1 | 2
  readonly vz: number
  readonly ndcX: number
  readonly ndcY: number
  readonly pxR: number
  readonly col: AtlasRgb01
  readonly accent: AtlasRgb01
  readonly lightDir: AtlasVec3
  readonly alpha: number
  readonly pulse: number
  readonly flags: number
  /** Optional tidal elongation vector in screen-up coordinates (length = stretch amount, non-zero only while pulled by a Black Hole). */
  readonly stretch?: readonly [number, number]
  /** Optional volumetric star parameters `[volBlend, bodyR, starSeed, detailLod]` (used only for `mode === 0`). */
  readonly starParams?: readonly [number, number, number, number]
  /** Session identity only. Independent of orbit slot, timestamps, lens and archive state. */
  readonly surfaceSeed?: number
}

export const ATLAS_BH_QUAD_RS = 14.8
export const ATLAS_BH_DISK_OUTER_RS = 11.0
export const ATLAS_BH_SYSTEM_RS = 0.80
export const ATLAS_BH_GALAXY_RS = 1.32
/** Real 3D photosphere radius (world units) for a magnified Star System (nested cleanly inside r = 6.8 inner orbit). */
export const ATLAS_STAR_BODY_WORLD_R = 1.32
/** Billboard half-extent (world units) for a focused volumetric star, enclosing photosphere + chromosphere + soft corona. */
export const ATLAS_STAR_QUAD_WORLD_R = 4.50
/** Default normalized photosphere radius inside the star quad (`bodyR = ATLAS_STAR_BODY_WORLD_R / ATLAS_STAR_QUAD_WORLD_R`). */
export const ATLAS_STAR_BODY_LOCAL_R = ATLAS_STAR_BODY_WORLD_R / ATLAS_STAR_QUAD_WORLD_R
export const ATLAS_PLANET_CAPTURE_DUR = 0.25
export const ATLAS_PLANET_ESCAPE_DUR = 0.28

export interface AtlasDrawItemBlackHole {
  readonly kind: 'blackhole'
  readonly vz: number
  readonly ndcX: number
  readonly ndcY: number
  readonly pxR: number
  /** World-space center of the Black Hole (synced with `BH_BASIS` archived orbits). */
  readonly worldPos: AtlasVec3
  /** Equivalent Schwarzschild radius (`Rs`) in world units at this framing distance. */
  readonly worldRs: number
  /** Screen-radius adaptive geodesic raymarch step budget for 60/144fps LOD. */
  readonly maxSteps: number
  /** Optional custom right-handed local frame (defaults to shared `BH_LOCAL_X/Y/Z`). */
  readonly localBasis?: {
    readonly x: AtlasVec3
    readonly y: AtlasVec3
    readonly z: AtlasVec3
  }
  /** Optional pull/danger/opacity overrides (used by the bottom-right physical Black Hole portal). */
  readonly pullOverride?: number
  readonly dangerOverride?: number
  readonly opacity?: number
  readonly nScreen: readonly [number, number]
  readonly diskTilt: number
  readonly diskSign: number
  readonly hover: number
}

export interface AtlasEdgePortalGeometry {
  readonly x: number
  readonly y: number
  readonly basePxR: number
  readonly horizonRadius: number
  readonly singularityRadius: number
}

/**
 * Single source of truth for the on-demand bottom-right physical Black Hole portal
 * center and capture radii (aligned 1:1 with `--apsis-atlas-portal-offset` / `size`).
 */
export function computeEdgePortalGeometry(
  viewportW: number,
  viewportH: number,
): AtlasEdgePortalGeometry {
  const inset = clamp(Math.min(viewportW, viewportH) * 0.22, 92, 130)
  const scale = inset / 130
  return {
    x: viewportW - inset,
    y: viewportH - inset,
    basePxR: 134 * scale,
    horizonRadius: 112 * scale,
    singularityRadius: 42 * scale,
  }
}

export interface AtlasPlanetDragPullResult {
  readonly pullState: 'none' | 'horizon' | 'singularity' | 'escape'
  readonly sinkX: number
  readonly sinkY: number
  readonly distToSink: number
  readonly horizonRadius: number
  readonly singularityRadius: number
  /** Outer escape boundary horizontal/vertical semi-axes (CSS px) when dragging an archived planet inside `ATLAS_BLACKHOLE_ID`, or `null` otherwise. */
  readonly escapeRx: number | null
  readonly escapeRy: number | null
  /** Continuous gravitational pull intensity `[0..1]` driving tidal stretch, lighting, and scale tightening. */
  readonly pullProgress: number
}

/**
 * Checks whether the central Galaxy Black Hole is actually reachable inside the live viewport
 * (unlike `project3D().onScreen`, which keeps a 260px off-screen culling margin).
 * Shared by drag-start, live pull evaluation, and corner-portal handoff.
 */
export function isCentralBlackHoleInteractive(
  bhScreenPos: AtlasProjectedPoint | null | undefined,
  viewportW: number,
  viewportH: number,
  bhPxR?: number,
): boolean {
  if (!bhScreenPos?.visible || !bhScreenPos.onScreen) return false
  if (bhPxR !== undefined && bhPxR <= 0) return false
  return (
    bhScreenPos.x >= 0 &&
    bhScreenPos.x <= viewportW &&
    bhScreenPos.y >= 0 &&
    bhScreenPos.y <= viewportH
  )
}

/**
 * Resolves archive (`horizon`), delete (`singularity`), and Black Hole restore (`escape`) zones
 * against either the central physical Black Hole (inside `ATLAS_BLACKHOLE_ID` or visible in
 * Galaxy view for workspace-star drag) or the bottom-right physical Black Hole portal.
 */
export function resolvePlanetDragPullState(input: {
  readonly dragX: number
  readonly dragY: number
  readonly activeSystemId: string | null
  readonly viewportW: number
  readonly viewportH: number
  readonly bhScreenPos?: AtlasProjectedPoint | null
  readonly bhPxR?: number
  readonly isArchived?: boolean
  readonly dragKind?: AtlasDragKind
}): AtlasPlanetDragPullResult & { readonly useCentralBh: boolean } {
  const {
    dragX,
    dragY,
    activeSystemId,
    viewportW,
    viewportH,
    bhScreenPos,
    bhPxR,
    isArchived = false,
    dragKind = 'planet',
  } = input
  let sinkX: number
  let sinkY: number
  let horizonRadius: number
  let singularityRadius: number
  let escapeRx: number | null = null
  let escapeRy: number | null = null

  const isStarDrag = isStarDragKind(dragKind)
  const useCentralBh =
    activeSystemId === ATLAS_BLACKHOLE_ID ||
    (isStarDrag &&
      activeSystemId === null &&
      isCentralBlackHoleInteractive(bhScreenPos, viewportW, viewportH, bhPxR))

  if (useCentralBh) {
    if (bhScreenPos?.visible) {
      sinkX = bhScreenPos.x
      sinkY = bhScreenPos.y
      const r = bhPxR ?? 180
      singularityRadius =
        isStarDrag ? clamp(r * 0.30, 30, 72) : clamp(r * 0.24, 34, 72)
      horizonRadius =
        isStarDrag ? clamp(r * 0.82, 82, 168) : clamp(r * 0.66, 94, 168)
      if (isArchived && dragKind === 'planet') {
        const maxRy = viewportH * 0.43
        const minRy = Math.min(Math.max(horizonRadius + 46, 188), maxRy)
        escapeRy = clamp(Math.max(r * 1.08, viewportH * 0.36), minRy, Math.max(minRy, maxRy))
        const maxRx = viewportW * 0.44
        const minRx = Math.min(escapeRy, maxRx)
        // Wide ellipse encloses both inclined archived orbit rings (r = 15.8) so planets at the east/west apex never false-trigger on grab
        escapeRx = clamp(Math.max(r * 1.52, viewportW * 0.34), minRx, Math.max(minRx, maxRx))
      }
    } else {
      sinkX = viewportW * 0.5
      sinkY = viewportH * 0.5
      singularityRadius = 0
      horizonRadius = 0
      if (isArchived && dragKind === 'planet') {
        escapeRx = viewportW * 0.40
        escapeRy = viewportH * 0.38
      }
    }
  } else {
    const portal = computeEdgePortalGeometry(viewportW, viewportH)
    sinkX = portal.x
    sinkY = portal.y
    singularityRadius = portal.singularityRadius
    horizonRadius = portal.horizonRadius
  }

  const dx = dragX - sinkX
  const dy = dragY - sinkY
  const distToSink = Math.hypot(dx, dy)
  const escapedBoundary =
    escapeRx !== null &&
    escapeRy !== null &&
    escapeRx > 1 &&
    escapeRy > 1 &&
    Math.hypot(dx / escapeRx, dy / escapeRy) > 1.0

  const pullState: 'none' | 'horizon' | 'singularity' | 'escape' =
    singularityRadius > 0 && distToSink < singularityRadius
      ? 'singularity'
      : escapedBoundary
        ? 'escape'
        : horizonRadius > 0 && distToSink < horizonRadius
          ? 'horizon'
          : 'none'
  const outerInfluence = horizonRadius * 1.48
  const pullProgress =
    pullState === 'escape' || horizonRadius <= 0
      ? 0
      : clamp(
          1 - (distToSink - singularityRadius) / Math.max(1, outerInfluence - singularityRadius),
          0,
          1,
        )

  return {
    pullState,
    sinkX,
    sinkY,
    distToSink,
    horizonRadius,
    singularityRadius,
    escapeRx,
    escapeRy,
    pullProgress,
    useCentralBh,
  }
}

/**
 * Constructs a localized physical Schwarzschild Black Hole draw item anchored to the
 * bottom-right corner using the active camera's perspective rays so the live `uSkyCube`
 * seamlessly gravitationally lenses the actual background cosmos behind the corner.
 */
export function computeEdgePortalDrawItem(input: {
  readonly camBasis: AtlasCameraBasis
  readonly viewportW: number
  readonly viewportH: number
  readonly reveal: number
  readonly pull: number
  readonly danger: number
}): AtlasDrawItemBlackHole {
  const { camBasis, viewportW, viewportH, reveal, pull, danger } = input
  const portal = computeEdgePortalGeometry(viewportW, viewportH)
  const ndcX = (portal.x / Math.max(1, viewportW)) * 2 - 1
  const ndcY = 1 - (portal.y / Math.max(1, viewportH)) * 2
  const aspect = viewportW / Math.max(1, viewportH)

  // Non-normalized ray along main camera frustum so `camFwd` projection equals `1` (exact screen lock)
  const rayVec = add3(
    add3(camBasis.camFwd, scale3(camBasis.camRight, ndcX * aspect * TAN_HALF_FOV)),
    scale3(camBasis.camUp, ndcY * TAN_HALF_FOV),
  )
  const secTheta = len3(rayVec)
  const viewFwd = scale3(rayVec, 1 / Math.max(secTheta, 1e-4))
  const viewBack = scale3(viewFwd, -1)

  // Right-handed screen-aligned basis `(vRight, vUp, viewBack)` with `cross(vRight, vUp) === viewBack`
  const vRight = normalize3(cross3(viewFwd, camBasis.camUp))
  const vUp = normalize3(cross3(vRight, viewFwd))

  // Subtle -9° roll angling the approaching bright Doppler wing toward the starfield, +12° Gargantua tilt
  const roll = -0.16
  const cr = Math.cos(roll)
  const sr = Math.sin(roll)
  const rX = add3(scale3(vRight, cr), scale3(vUp, sr))
  const rY = add3(scale3(vRight, -sr), scale3(vUp, cr))

  const tilt = 0.21
  const ct = Math.cos(tilt)
  const st = Math.sin(tilt)
  const localX: AtlasVec3 = rX
  const localY: AtlasVec3 = add3(scale3(rY, ct), scale3(viewBack, st))
  const localZ: AtlasVec3 = add3(scale3(viewBack, ct), scale3(rY, -st))

  const smoothReveal = clamp(reveal, 0, 1)
  const easedScale = 0.62 + 0.38 * (1 - (1 - smoothReveal) * (1 - smoothReveal))
  const reactiveScale = 1 + clamp(pull, 0, 1) * 0.08 + clamp(danger, 0, 1) * 0.07
  const pxR = portal.basePxR * easedScale * reactiveScale

  const virtualDist = 28.0
  const worldPos = add3(camBasis.camPos, scale3(rayVec, virtualDist))
  const pxPerUnit = (viewportH * 0.5) / (TAN_HALF_FOV * virtualDist)
  const worldRs = pxR / Math.max(ATLAS_BH_QUAD_RS * pxPerUnit * secTheta * 1.08, 1e-4)

  const nScrX = dot3(localY, camBasis.camRight)
  const nScrY = dot3(localY, camBasis.camUp)
  const nLen = Math.hypot(nScrX, nScrY) || 1

  return {
    kind: 'blackhole',
    vz: 0.02,
    ndcX,
    ndcY,
    pxR,
    worldPos,
    worldRs,
    maxSteps: 112,
    localBasis: { x: localX, y: localY, z: localZ },
    pullOverride: clamp(pull, 0, 1),
    dangerOverride: clamp(danger, 0, 1),
    opacity: smoothReveal,
    nScreen: [nScrX / nLen, nScrY / nLen],
    diskTilt: Math.sin(tilt),
    diskSign: 1.0,
    hover: clamp(pull, 0, 1) * 0.65,
  }
}

/**
 * Advances a released planet's smooth damped-spring return (~300ms) or archive capture spiral (~250ms).
 * Returns `null` once settled so the planet hands control back to its live 3D orbital projection.
 */
export function stepPlanetSnapBack(input: {
  readonly snap: AtlasPlanetSnapBackState
  readonly dt: number
  readonly targetX: number
  readonly targetY: number
  readonly reducedMotion: boolean
}): AtlasPlanetSnapBackState | null {
  const { snap, dt, targetX, targetY, reducedMotion } = input
  if (reducedMotion || dt <= 0) {
    return reducedMotion ? null : snap
  }
  const safeDt = Math.min(dt, 0.05)
  snap.elapsed += safeDt

  if (snap.mode === 'capture') {
    if (snap.elapsed >= ATLAS_PLANET_CAPTURE_DUR) return null
    const remain = Math.max(0.016, ATLAS_PLANET_CAPTURE_DUR - snap.elapsed)
    const pullAlpha = 1 - Math.exp(-(safeDt / remain) * 3.4)
    const dx = snap.sinkX - snap.x
    const dy = snap.sinkY - snap.y
    // Gentle prograde spiral curl as the planet plunges toward the singularity
    const curl = safeDt * 2.6
    snap.x += dx * pullAlpha - dy * curl * 0.22
    snap.y += dy * pullAlpha + dx * curl * 0.22
    return snap
  }

  if (snap.mode === 'escape') {
    if (snap.elapsed >= ATLAS_PLANET_ESCAPE_DUR) return null
    const accel = 1 + safeDt * 5.2
    snap.vx *= accel
    snap.vy *= accel
    snap.x += snap.vx * safeDt
    snap.y += snap.vy * safeDt
    return snap
  }

  // Damped harmonic spring (ζ ≈ 0.81): crisp ~300ms return with subtle organic settle
  const subSteps = 2
  const h = safeDt / subSteps
  const stiffness = 340
  const damping = 30
  for (let i = 0; i < subSteps; i += 1) {
    const ax = (targetX - snap.x) * stiffness - snap.vx * damping
    const ay = (targetY - snap.y) * stiffness - snap.vy * damping
    snap.vx += ax * h
    snap.vy += ay * h
    snap.x += snap.vx * h
    snap.y += snap.vy * h
  }

  const dist = Math.hypot(targetX - snap.x, targetY - snap.y)
  const speed = Math.hypot(snap.vx, snap.vy)
  if (snap.elapsed >= 0.48 || (dist < 0.75 && speed < 18)) {
    return null
  }
  return snap
}

export interface AtlasBlackHoleFrameParams {
  readonly worldRs: number
  readonly pxR: number
  readonly maxSteps: number
  readonly onScreen: boolean
}

/**
 * Computes physical Schwarzschild Black Hole framing parameters (`worldRs`, billboard `pxR`,
 * screen-radius adaptive raymarch step LOD, and large-radius frustum visibility) so the
 * accretion disk (`ROUT = 11 Rs`) nests cleanly inside archived planet orbits (`r = 11.4`)
 * in system view while scaling smoothly into a readable landmark in galaxy overview.
 */
export function computeBlackHoleFrameParams(input: {
  readonly pr: AtlasProjectedPoint
  readonly distCam: number
  readonly isDistant: boolean
  readonly viewportW: number
  readonly viewportH: number
}): AtlasBlackHoleFrameParams {
  const { pr, distCam, isDistant, viewportW, viewportH } = input
  const safePxPerUnit = Math.max(pr.pxPerUnit, 1e-4)
  const offAxisBoost = 1 + 0.14 * Math.min(1.5, Math.hypot(pr.ndcX, pr.ndcY))

  let worldRs: number
  let pxR: number

  if (isDistant) {
    pxR = clamp(5.8 * pr.pxPerUnit, 16, 28)
    worldRs = pxR / (ATLAS_BH_QUAD_RS * safePxPerUnit)
  } else {
    const tFar = clamp((distCam - 68) / 160, 0, 1)
    const sFar = tFar * tFar * (3 - 2 * tFar)
    worldRs = lerp(ATLAS_BH_SYSTEM_RS, ATLAS_BH_GALAXY_RS, sFar)
    const rawPxR = worldRs * ATLAS_BH_QUAD_RS * pr.pxPerUnit * offAxisBoost
    const maxQuadPx = Math.hypot(viewportW, viewportH) * 0.72
    pxR = clamp(rawPxR, 26, maxQuadPx)
    if (rawPxR < 26) {
      // Keep physical raymarch scale proportional when clamped to minimum readable landmark size
      worldRs = pxR / (ATLAS_BH_QUAD_RS * safePxPerUnit * offAxisBoost)
    }
  }

  let maxSteps: number
  if (pxR <= 36) {
    maxSteps = 56
  } else if (pxR <= 120) {
    maxSteps = Math.round(lerp(64, 112, (pxR - 36) / 84))
  } else {
    maxSteps = Math.round(clamp(112 + (pxR - 120) * 0.20, 112, 188))
  }

  const pad = pxR + 40
  const onScreen =
    pr.visible &&
    pr.x > -pad &&
    pr.x < viewportW + pad &&
    pr.y > -pad &&
    pr.y < viewportH + pad

  return { worldRs, pxR, maxSteps, onScreen }
}

export interface AtlasStarFrameParams {
  readonly pxR: number
  readonly bodyR: number
  readonly volBlend: number
  readonly detailLod: number
  readonly onScreen: boolean
}

// Shared by the limb and its HUD caption. Once the corona quad is capped,
// the photosphere can still grow with perspective inside that fixed quad.
function stellarBodyRadius(pxR: number, pxPerUnit: number): number {
  return clamp((ATLAS_STAR_BODY_WORLD_R * pxPerUnit) / Math.max(pxR, 1), ATLAS_STAR_BODY_LOCAL_R, 0.56)
}

/**
 * Computes physical volumetric star framing and LOD parameters.
 * - Distant stars and Galaxy overview keep `volBlend = 0` so faraway stars stay clean, crisp, and spike-lit.
 * - Focused stars (System / Planet tiers or close wheel zoom) smoothly bloom into true-volume 3D spheres
 *   with physical world-scale perspective (`ATLAS_STAR_BODY_WORLD_R = 1.32`) nested cleanly inside `r = 6.8`.
 */
export function computeStarFrameParams(input: {
  readonly pr: AtlasProjectedPoint
  readonly distCam: number
  readonly isFocusedSys: boolean
  readonly isDistant: boolean
  readonly count: number
  readonly viewportW: number
  readonly viewportH: number
  readonly starStyle?: AtlasStarStyle
}): AtlasStarFrameParams {
  const {
    pr,
    distCam,
    isFocusedSys,
    isDistant,
    count,
    viewportW,
    viewportH,
    starStyle = 'volumetric',
  } = input

  if (isDistant) {
    const pxR = clamp(2.6 * pr.pxPerUnit, 9, 18)
    return {
      pxR,
      bodyR: ATLAS_STAR_BODY_LOCAL_R,
      volBlend: 0,
      detailLod: 0,
      onScreen: pr.visible && pr.onScreen,
    }
  }

  if (starStyle === 'classic') {
    const countBoost = 1 + Math.min(0.45, Math.log10(count + 1) * 0.18)
    const worldR = isFocusedSys ? 4.4 : 9.8 * countBoost
    const pxR = clamp(worldR * pr.pxPerUnit, isFocusedSys ? 34 : 18, isFocusedSys ? 136 : 64)
    return {
      pxR,
      bodyR: ATLAS_STAR_BODY_LOCAL_R,
      volBlend: 0,
      detailLod: 0,
      onScreen: pr.visible && pr.onScreen,
    }
  }

  if (!isFocusedSys) {
    const countBoost = 1 + Math.min(0.45, Math.log10(count + 1) * 0.18)
    const pxR = clamp(9.8 * countBoost * pr.pxPerUnit, 18, 64)
    const distT = clamp((95 - distCam) / 45, 0, 1)
    const distSmooth = distT * distT * (3 - 2 * distT)
    const pxSmooth = clamp((pxR - 30) / 28, 0, 1)
    const volBlend = distSmooth * pxSmooth
    const bodyPxR = pxR * ATLAS_STAR_BODY_LOCAL_R
    const detailLod = clamp((bodyPxR - 18) / 52, 0, 1)
    return {
      pxR,
      bodyR: ATLAS_STAR_BODY_LOCAL_R,
      volBlend,
      detailLod,
      onScreen: pr.visible && pr.onScreen,
    }
  }

  const rawQuadPx = ATLAS_STAR_QUAD_WORLD_R * pr.pxPerUnit
  const maxQuadPx = Math.round(clamp(Math.min(viewportW, viewportH) * 0.64, 180, 560))
  const pxR = clamp(rawQuadPx, 34, maxQuadPx)
  // Allow true perspective growth of the photosphere even at ultra-close wheel zoom while reserving >=44% for soft corona falloff
  const bodyR = stellarBodyRadius(pxR, pr.pxPerUnit)

  const tDist = clamp((140 - distCam) / 76, 0, 1)
  const sDist = tDist * tDist * (3 - 2 * tDist)
  const tPx = clamp((pxR - 28) / 28, 0, 1)
  const sPx = tPx * tPx * (3 - 2 * tPx)
  const volBlend = sDist * sPx
  const bodyPxR = pxR * bodyR
  const detailLod = clamp((bodyPxR - 18) / 52, 0, 1)

  const pad = pxR + 40
  const onScreen =
    pr.visible &&
    pr.x > -pad &&
    pr.x < viewportW + pad &&
    pr.y > -pad &&
    pr.y < viewportH + pad

  return { pxR, bodyR, volBlend, detailLod, onScreen }
}

export type AtlasDrawItem = AtlasDrawItemBody | AtlasDrawItemBlackHole

export interface AtlasDustInstance {
  readonly x: number
  readonly y: number
  readonly z: number
  readonly r: number
  readonly g: number
  readonly b: number
  readonly size: number
  readonly alpha: number
}

export interface AtlasDraggedPlanetAnchor {
  readonly id: string
  readonly isArchived: boolean
  readonly dragKind?: AtlasDragKind
  readonly protectedFromDelete?: boolean
  readonly useCentralBh?: boolean
  readonly homeX: number
  readonly homeY: number
  readonly homeVisible: boolean
  readonly homePxR: number
  readonly drawX: number
  readonly drawY: number
  readonly drawPxR: number
  readonly sinkX: number
  readonly sinkY: number
  readonly escapeRx: number | null
  readonly escapeRy: number | null
  readonly escapeTargetName?: string
  readonly escapeTargetRgb?: AtlasRgb01
  readonly pullState: 'none' | 'horizon' | 'singularity' | 'escape'
  readonly pullProgress: number
  readonly mode: 'drag' | 'return' | 'capture' | 'escape'
  readonly captureT: number
  readonly escapeT: number
}

export interface AtlasSceneFramePlan {
  readonly drawList: AtlasDrawItem[]
  readonly dustInstances: AtlasDustInstance[]
  readonly hitTargets: AtlasHitTarget[]
  readonly sysProjMap: ReadonlyMap<string, AtlasProjectedPoint>
  readonly sysPxRadiusMap: ReadonlyMap<string, number>
  readonly sysSessionCounts: ReadonlyMap<string, number>
  readonly sysMatchCounts: ReadonlyMap<string, number>
  readonly draggedPlanetAnchor: AtlasDraggedPlanetAnchor | null
  readonly activePlanetsProj: readonly {
    readonly s: AtlasSessionNode
    readonly c: AtlasBodyOrbitState
    readonly pr: AtlasProjectedPoint
    readonly pxR: number
    readonly matched: boolean
    readonly sysReveal: number
    readonly hasOpenWin: boolean
  }[]
  readonly kuiperLabels: readonly {
    readonly s: AtlasSessionNode
    readonly pr: AtlasProjectedPoint
    readonly matched: boolean
  }[]
  readonly activeMoonsProj: readonly {
    readonly m: AtlasBodyOrbitState['moons'][number]
    readonly pr: AtlasProjectedPoint
    readonly parentPos: AtlasVec3
    readonly reveal: number
  }[]
  readonly archivedProj: readonly {
    readonly s: AtlasSessionNode
    readonly c: AtlasBodyOrbitState
    readonly pr: AtlasProjectedPoint
    readonly pxR: number
    readonly matched?: boolean
  }[]
}

export interface AtlasHudLabels {
  readonly archivedSub: (count: number) => string
  readonly sessionSub: (count: number) => string
  readonly systemCenterArchived: (name: string, count: number) => string
  readonly systemCenterSessions: (name: string, count: number) => string
  readonly kuiperBeltTag: (count: number) => string
  readonly clusterName: (count: number) => { readonly name: string; readonly detail: string }
  readonly releaseDelete?: string
  readonly workspaceReleaseArchive?: string
  readonly workspaceReleaseDelete?: string
  readonly partnerReleaseArchive?: string
  readonly partnerReleaseDelete?: string
  readonly partnerProtectedReleaseDelete?: string
  readonly loungeReleaseArchive?: string
  readonly loungeReleaseDelete?: string
  readonly escapeHint?: string
  readonly releaseRestore?: (systemName: string) => string
  readonly releaseRestoreFallback?: string
}

export function computeCameraBasis(cam: AtlasCameraState): AtlasCameraBasis {
  const { target, yaw, pitch, dist } = cam
  const cp = Math.cos(pitch)
  const sp = Math.sin(pitch)
  const cy = Math.cos(yaw)
  const sy = Math.sin(yaw)
  const camPos: AtlasVec3 = [
    target[0] + dist * cp * sy,
    target[1] + dist * sp,
    target[2] + dist * cp * cy,
  ]
  const camFwd = normalize3(sub3(target, camPos))
  const camRight = normalize3(cross3(camFwd, [0, 1, 0]))
  const camUp = normalize3(cross3(camRight, camFwd))
  return { camPos, camRight, camUp, camFwd }
}

export function project3D(
  worldPos: AtlasVec3,
  basis: AtlasCameraBasis,
  viewportW: number,
  viewportH: number,
): AtlasProjectedPoint {
  const d = sub3(worldPos, basis.camPos)
  const vz = dot3(d, basis.camFwd)
  if (vz <= 0.15) {
    return {
      visible: false,
      onScreen: false,
      x: 0,
      y: 0,
      ndcX: 0,
      ndcY: 0,
      vz,
      pxPerUnit: 0,
    }
  }
  const vx = dot3(d, basis.camRight)
  const vy = dot3(d, basis.camUp)
  const aspect = viewportW / Math.max(1, viewportH)
  const invFov = 1 / TAN_HALF_FOV
  const ndcX = (vx * invFov) / aspect / vz
  const ndcY = (vy * invFov) / vz
  const x = (ndcX * 0.5 + 0.5) * viewportW
  const y = (0.5 - ndcY * 0.5) * viewportH
  const pxPerUnit = (viewportH * 0.5 * invFov) / vz
  const onScreen = x > -260 && x < viewportW + 260 && y > -260 && y < viewportH + 260
  return { visible: true, onScreen, x, y, ndcX, ndcY, vz, pxPerUnit }
}

/** Same world radius at every focus level. Ease only extreme fly-bys into a viewport safety limit. */
function projectPlanet(body: AtlasBodyOrbitState, camera: AtlasCameraBasis, w: number, h: number) {
  const pr = project3D([body.x, body.y, body.z], camera, w, h)
  const short = Math.max(1, Math.min(w, h))
  const raw = body.size * pr.pxPerUnit
  const shoulder = short * 0.24
  const extra = Math.max(0, raw - shoulder)
  const radius = Math.min(raw, shoulder) + extra / (1 + extra / (short * 0.08))
  const pxR = Math.max(body.ringType === 'archive' ? 10 : 11, radius / ATLAS_PLANET_BODY_LOCAL_R)
  // The normal center cull can drop a near limb or a ring while it still crosses the viewport.
  if (!pr.onScreen && pr.visible && pr.x > -pxR && pr.x < w + pxR && pr.y > -pxR && pr.y < h + pxR) {
    return { pr: { ...pr, onScreen: true }, pxR }
  }
  return { pr, pxR }
}

/** In the billboard's local frame positive z points back at the viewer. */
function planetLight(body: AtlasBodyOrbitState, source: AtlasVec3, camera: AtlasCameraBasis): AtlasVec3 {
  const ray = sub3(source, [body.x, body.y, body.z])
  return normalize3([dot3(ray, camera.camRight), dot3(ray, camera.camUp), -dot3(ray, camera.camFwd)])
}

export function computeGalaxyCam(viewportW: number, maxSystemRadius = 185): AtlasCameraState {
  const scale = maxSystemRadius > 205 ? maxSystemRadius / 185 : 1
  const baseDist = viewportW < 1500 ? 406 : 368
  return {
    target: [12, 4, -22],
    yaw: 0.36,
    pitch: 0.37,
    dist: Math.round(baseDist * scale),
  }
}

/**
 * Rule-of-thirds Planet framing: when a floating session window is open on the right, shifts
 * the camera target subtly right along `camRight` so the Planet and its Artifact Moons sit
 * comfortably in the left third of the viewport.
 */
export function computePlanetFramedTarget(
  planetWorldPos: AtlasVec3,
  yaw: number,
  pitch: number,
  dist: number,
  hasRightWindow: boolean,
): [number, number, number] {
  if (!hasRightWindow) return [planetWorldPos[0], planetWorldPos[1], planetWorldPos[2]]
  const cp = Math.cos(pitch)
  const sp = Math.sin(pitch)
  const cy = Math.cos(yaw)
  const sy = Math.sin(yaw)
  const fwd = normalize3([-cp * sy, -sp, -cp * cy])
  const right = normalize3(cross3(fwd, [0, 1, 0]))
  const offset = dist * 0.27
  return add3(planetWorldPos, scale3(right, offset))
}

/**
 * Assigns bounded 3D orbital rings (max 24 active planets across 4 inclined rings) + bounded
 * outer Kuiper belt (`r = 21.6..30.5`) for unlimited historical sessions + Black Hole accretion
 * orbits for archived sessions. Preserves prior `[x,y,z]` positions when `snapImmediate = false`
 * so switching Partner <-> Workspace lens triggers smooth 3D cross-galaxy morphing.
 */
export function assignSystemOrbits(
  universe: AtlasUniverseModel,
  lens: AtlasLens,
  bodyPosCache: Map<string, AtlasBodyOrbitState>,
  snapImmediate: boolean,
  clusterLabelFn?: (count: number) => { readonly name: string; readonly detail: string },
): void {
  const groups = new Map<string, AtlasSessionNode[]>()
  for (const sys of getActiveStarSystems(universe, lens)) {
    if (!sys.isBlackHole) groups.set(sys.id, [])
  }
  for (const s of universe.activeSessions) {
    const sid = getSessionSystemId(universe, lens, s)
    let bucket = groups.get(sid)
    if (!bucket) {
      bucket = []
      groups.set(sid, bucket)
    }
    bucket.push(s)
  }

  const liveIds = new Set<string>()

  for (const [sysId, list] of groups.entries()) {
    const sys = getStarSystemById(universe, lens, sysId)
    if (!sys) continue

    const sorted = [...list].sort((a, b) => {
      const pa = (a.pinned ? 2 : 0) + (a.streaming ? 3 : 0)
      const pb = (b.pinned ? 2 : 0) + (b.streaming ? 3 : 0)
      if (pa !== pb) return pb - pa
      return a.updatedMinutes - b.updatedMinutes
    })

    const ringBuckets: [AtlasSessionNode[], AtlasSessionNode[], AtlasSessionNode[], AtlasSessionNode[]] = [
      [],
      [],
      [],
      [],
    ]
    const kuiperList: AtlasSessionNode[] = []

    for (const s of sorted) {
      if (ringBuckets[0].length < INNER_ORBIT_CAPS[0]!) {
        ringBuckets[0].push(s)
      } else if (ringBuckets[1].length < INNER_ORBIT_CAPS[1]!) {
        ringBuckets[1].push(s)
      } else if (ringBuckets[2].length < INNER_ORBIT_CAPS[2]!) {
        ringBuckets[2].push(s)
      } else if (ringBuckets[3].length < INNER_ORBIT_CAPS[3]!) {
        ringBuckets[3].push(s)
      } else {
        kuiperList.push(s)
      }
    }

    ringBuckets.forEach((bucket, rIdx) => {
      const def = ORBIT_DEFS[rIdx]!
      const basis = ORBIT_BASES[rIdx] ?? orbitBasis(def.inc, def.node)
      bucket.forEach((s, idx) => {
        liveIds.add(s.id)
        const angle0 = (idx / Math.max(1, bucket.length)) * Math.PI * 2 + rIdx * 0.92
        const p0 = orbitPoint(sys.pos, basis, def.radius, angle0)
        const prev = bodyPosCache.get(s.id)
        const orbitMoons = buildSessionOrbitMoons(s.id, s.moons, clusterLabelFn)
        bodyPosCache.set(s.id, {
          x: !snapImmediate && prev ? prev.x : p0[0],
          y: !snapImmediate && prev ? prev.y : p0[1],
          z: !snapImmediate && prev ? prev.z : p0[2],
          sysId,
          ringType: 'orbit',
          orbitIdx: rIdx,
          radius: def.radius,
          angle0,
          speed: def.speed,
          basis,
          kuiperY: 0,
          kuiperAgeNorm: 0,
          size: s.pinned || s.streaming ? 0.78 : 0.58 + (3 - rIdx) * 0.04,
          moons: orbitMoons,
        })
      })
    })

    const rng = seededRand(hashString32(sysId))
    const maxMin = Math.max(1, ...kuiperList.map(k => k.updatedMinutes || 1))
    kuiperList.forEach((s, idx) => {
      liveIds.add(s.id)
      const ageNorm = clamp((s.updatedMinutes || 0) / maxMin, 0, 1)
      const rad = KUIPER_INNER_RADIUS + ageNorm * KUIPER_RADIAL_SPAN + (rng() - 0.5) * 1.4
      const angle0 = (idx * 2.39996 + rng() * 0.4) % (Math.PI * 2)
      // Gentle vertical thickness + older sessions settle subtly toward the lower Kuiper belt edge
      const kuiperY = (rng() - 0.5) * 1.8 - ageNorm * 1.75
      const p0: AtlasVec3 = [
        sys.pos[0] + Math.cos(angle0) * rad,
        sys.pos[1] + kuiperY,
        sys.pos[2] + Math.sin(angle0) * rad,
      ]
      const prev = bodyPosCache.get(s.id)
      const orbitMoons = buildSessionOrbitMoons(s.id, s.moons, clusterLabelFn)
      bodyPosCache.set(s.id, {
        x: !snapImmediate && prev ? prev.x : p0[0],
        y: !snapImmediate && prev ? prev.y : p0[1],
        z: !snapImmediate && prev ? prev.z : p0[2],
        sysId,
        ringType: 'kuiper',
        orbitIdx: -1,
        radius: rad,
        angle0,
        speed: 0.0028 * (1 - ageNorm * 0.45),
        basis: null,
        kuiperY,
        kuiperAgeNorm: ageNorm,
        size: 0.30 - ageNorm * 0.08,
        moons: orbitMoons,
      })
    })
  }

  // Archived sessions orbit strictly along the Black Hole's 3D accretion plane
  universe.archivedSessions.forEach((s, idx) => {
    liveIds.add(s.id)
    const band = idx % 2
    const rad = band === 0 ? 11.4 : 15.8
    const angle0 = (idx * 2.15 + band * 0.9) % (Math.PI * 2)
    const p0 = orbitPoint(universe.blackHoleSystem.pos, BH_BASIS, rad, angle0)
    const prev = bodyPosCache.get(s.id)
    const orbitMoons = buildSessionOrbitMoons(s.id, s.moons, clusterLabelFn)
    bodyPosCache.set(s.id, {
      x: !snapImmediate && prev ? prev.x : p0[0],
      y: !snapImmediate && prev ? prev.y : p0[1],
      z: !snapImmediate && prev ? prev.z : p0[2],
      sysId: ATLAS_BLACKHOLE_ID,
      ringType: 'archive',
      orbitIdx: band,
      radius: rad,
      angle0,
      speed: band === 0 ? 0.022 : 0.014,
      basis: BH_BASIS,
      kuiperY: 0,
      kuiperAgeNorm: 0,
      size: 0.56,
      moons: orbitMoons,
    })
  })

  // Prune stale deleted session entries
  for (const key of [...bodyPosCache.keys()]) {
    if (!liveIds.has(key)) bodyPosCache.delete(key)
  }
}

/**
 * Incrementally updates orbiting Artifact Moons on existing planet entries in `bodyPosCache`
 * without re-sorting star systems or reassigning planet orbits.
 */
export function syncBodyOrbitMoons(
  universe: AtlasUniverseModel,
  bodyPosCache: Map<string, AtlasBodyOrbitState>,
  clusterLabelFn?: (count: number) => { readonly name: string; readonly detail: string },
  prevRawMoonsById?: Map<string, readonly AtlasSessionNode['moons'][number][]>,
): number {
  let updated = 0
  const updateOne = (s: AtlasSessionNode): void => {
    const body = bodyPosCache.get(s.id)
    if (!body) return
    if (prevRawMoonsById && prevRawMoonsById.get(s.id) === s.moons) return
    prevRawMoonsById?.set(s.id, s.moons)
    body.moons = buildSessionOrbitMoons(s.id, s.moons, clusterLabelFn)
    updated += 1
  }
  for (const s of universe.activeSessions) updateOne(s)
  for (const s of universe.archivedSessions) updateOne(s)
  return updated
}

export interface AtlasSearchIndex {
  readonly queryActive: boolean
  readonly matchedSessionIds: ReadonlySet<string> | null
  readonly sysSessionCounts: ReadonlyMap<string, number>
  readonly sysMatchCounts: ReadonlyMap<string, number>
}

/**
 * Precomputes per-system session counts and fuzzy search matches whenever `universe`, `lens`,
 * or `searchQuery` changes so the 60fps scene frame planner performs O(1) lookups instead of
 * running `matchesAtlasSearch` twice per session every frame.
 */
export function buildAtlasSearchIndex(
  universe: AtlasUniverseModel,
  lens: AtlasLens,
  searchQuery: string,
): AtlasSearchIndex {
  const qActive = searchQuery.trim().length > 0
  const sysSessionCounts = new Map<string, number>()
  const sysMatchCounts = new Map<string, number>()
  const matchedSessionIds = qActive ? new Set<string>() : null

  for (const s of universe.activeSessions) {
    const sid = getSessionSystemId(universe, lens, s)
    sysSessionCounts.set(sid, (sysSessionCounts.get(sid) ?? 0) + 1)
    if (qActive && matchesAtlasSearch(s, searchQuery, universe.partnerMap)) {
      matchedSessionIds!.add(s.id)
      sysMatchCounts.set(sid, (sysMatchCounts.get(sid) ?? 0) + 1)
    }
  }

  sysSessionCounts.set(ATLAS_BLACKHOLE_ID, universe.archivedSessions.length)
  if (qActive) {
    for (const s of universe.archivedSessions) {
      if (matchesAtlasSearch(s, searchQuery, universe.partnerMap)) {
        matchedSessionIds!.add(s.id)
        sysMatchCounts.set(
          ATLAS_BLACKHOLE_ID,
          (sysMatchCounts.get(ATLAS_BLACKHOLE_ID) ?? 0) + 1,
        )
      }
    }
  }

  return {
    queryActive: qActive,
    matchedSessionIds,
    sysSessionCounts,
    sysMatchCounts,
  }
}

export interface StepPhysicsInput {
  readonly dt: number
  readonly reducedMotion: boolean
  readonly universe: AtlasUniverseModel
  readonly lens: AtlasLens
  readonly bodyPosCache: Map<string, AtlasBodyOrbitState>
  readonly tier: AtlasTier
  readonly activeSystemId?: string | null
  readonly activePlanetId: string | null
  readonly hasOpenWindow: boolean
  readonly hoveredKind: AtlasHitTarget['kind'] | null
  readonly inspectingMoon: boolean
  readonly draggingPlanet: AtlasDraggingPlanetState | null
  readonly planetSnapBack?: AtlasPlanetSnapBackState | null
  readonly pointerActive: boolean
  readonly cam: AtlasCameraState
  readonly targetCam: AtlasCameraState
  readonly state: {
    orbitClock: number
    orbitRate: number
    moonClock: number
    moonRate: number
    bhPull: number
    bhDanger: number
    morphFlash: number
    portalReveal?: number
    portalPull?: number
    portalDanger?: number
  }
}

/**
 * Advances orbital revolutions (with Smart Hover Brake), smooth Partner<->Workspace 3D morphing,
 * planet-follow framing, and damped camera interpolation.
 */
export function stepAtlasPhysics(input: StepPhysicsInput): AtlasCameraBasis {
  const { dt, reducedMotion, universe, lens, bodyPosCache, state, cam, targetCam } = input

  const hoverPlanet = input.hoveredKind === 'planet' || input.hoveredKind === 'moon'
  const targetOrbitRate = reducedMotion
    ? 0
    : hoverPlanet || input.draggingPlanet
      ? 0
      : input.tier === 'planet'
        ? 0.04
        : 1.0
  const targetMoonRate = reducedMotion
    ? 0
    : input.hoveredKind === 'moon' || input.inspectingMoon
      ? 0
      : 1.0

  const ease = 1 - Math.exp(-dt * 8.0)
  state.orbitRate = lerp(state.orbitRate, targetOrbitRate, ease)
  state.moonRate = lerp(state.moonRate, targetMoonRate, ease)
  state.orbitClock += dt * state.orbitRate
  state.moonClock += dt * state.moonRate

  const morphSpeed = reducedMotion ? 1.0 : 1 - Math.exp(-dt * 5.2)
  const systemsMap = lens === 'partner' ? universe.partnerMap : universe.workspaceMap

  for (const s of universe.activeSessions) {
    const c = bodyPosCache.get(s.id)
    if (!c) continue
    const sys =
      c.sysId === ATLAS_BLACKHOLE_ID
        ? universe.blackHoleSystem
        : systemsMap.get(c.sysId)
    if (!sys) continue
    const ang = c.angle0 + state.orbitClock * c.speed
    let tx: number
    let ty: number
    let tz: number
    if (c.ringType === 'orbit' && c.basis) {
      const p = orbitPoint(sys.pos, c.basis, c.radius, ang)
      tx = p[0]
      ty = p[1]
      tz = p[2]
    } else {
      tx = sys.pos[0] + Math.cos(ang) * c.radius
      ty = sys.pos[1] + c.kuiperY
      tz = sys.pos[2] + Math.sin(ang) * c.radius
    }
    c.x = lerp(c.x, tx, morphSpeed)
    c.y = lerp(c.y, ty, morphSpeed)
    c.z = lerp(c.z, tz, morphSpeed)
  }

  for (const s of universe.archivedSessions) {
    const c = bodyPosCache.get(s.id)
    if (!c) continue
    const ang = c.angle0 + state.orbitClock * c.speed
    const p = orbitPoint(universe.blackHoleSystem.pos, BH_BASIS, c.radius, ang)
    c.x = lerp(c.x, p[0], morphSpeed)
    c.y = lerp(c.y, p[1], morphSpeed)
    c.z = lerp(c.z, p[2], morphSpeed)
  }

  if (input.tier === 'planet' && input.activePlanetId && !input.pointerActive) {
    const pc = bodyPosCache.get(input.activePlanetId)
    if (pc) {
      const framed = computePlanetFramedTarget(
        [pc.x, pc.y, pc.z],
        targetCam.yaw,
        targetCam.pitch,
        targetCam.dist,
        input.hasOpenWindow,
      )
      // With motion disabled dt is zero. Reframe immediately after a zoom or window close.
      const followEase = reducedMotion ? 1 : 1 - Math.exp(-dt * 4.5)
      targetCam.target[0] = lerp(targetCam.target[0], framed[0], followEase)
      targetCam.target[1] = lerp(targetCam.target[1], framed[1], followEase)
      targetCam.target[2] = lerp(targetCam.target[2], framed[2], followEase)
    }
  }

  const camEase = reducedMotion ? 1.0 : 1 - Math.exp(-dt * 7.8)
  cam.target[0] = lerp(cam.target[0], targetCam.target[0], camEase)
  cam.target[1] = lerp(cam.target[1], targetCam.target[1], camEase)
  cam.target[2] = lerp(cam.target[2], targetCam.target[2], camEase)
  cam.yaw = lerp(cam.yaw, targetCam.yaw, camEase)
  cam.pitch = lerp(cam.pitch, targetCam.pitch, camEase)
  cam.dist = lerp(cam.dist, targetCam.dist, camEase)

  // Gently decay initial grab offset so dragged sphere centers naturally under cursor without snapping
  if (input.draggingPlanet) {
    const offEase = reducedMotion ? 1.0 : 1 - Math.exp(-dt * 18.0)
    if (input.draggingPlanet.offsetX !== undefined) {
      input.draggingPlanet.offsetX = lerp(input.draggingPlanet.offsetX, 0, offEase)
      if (Math.abs(input.draggingPlanet.offsetX) < 0.05) input.draggingPlanet.offsetX = 0
    }
    if (input.draggingPlanet.offsetY !== undefined) {
      input.draggingPlanet.offsetY = lerp(input.draggingPlanet.offsetY, 0, offEase)
      if (Math.abs(input.draggingPlanet.offsetY) < 0.05) input.draggingPlanet.offsetY = 0
    }
  }

  const inBhSys = input.activeSystemId === ATLAS_BLACKHOLE_ID
  const useCentralBhPull =
    input.activeSystemId === undefined || inBhSys || Boolean(input.draggingPlanet?.useCentralBh)
  const pullTarget =
    useCentralBhPull && input.draggingPlanet?.pullState === 'horizon'
      ? 0.85
      : useCentralBhPull && input.draggingPlanet?.pullState === 'singularity'
        ? 1.0
        : 0.0
  const dangerTarget =
    useCentralBhPull && input.draggingPlanet?.pullState === 'singularity' ? 1.0 : 0.0
  state.bhPull = lerp(state.bhPull, pullTarget, ease)
  state.bhDanger = lerp(state.bhDanger, dangerTarget, ease)

  // Localized bottom-right physical Black Hole portal reveal & gravity feedback (active whenever not using central BH)
  const draggingUsesPortal =
    !inBhSys && input.draggingPlanet !== null && !input.draggingPlanet.useCentralBh
  const capturingInCorner = !inBhSys && input.planetSnapBack?.mode === 'capture'
  const portalTarget = draggingUsesPortal || capturingInCorner ? 1.0 : 0.0
  const portalPullTarget = capturingInCorner
    ? 0.92
    : draggingUsesPortal && input.draggingPlanet?.pullState === 'horizon'
      ? 0.88
      : draggingUsesPortal && input.draggingPlanet?.pullState === 'singularity'
        ? 1.0
        : 0.0
  const portalDangerTarget =
    draggingUsesPortal && input.draggingPlanet?.pullState === 'singularity' ? 1.0 : 0.0
  const portalEase = reducedMotion
    ? 1.0
    : 1 - Math.exp(-dt * (portalTarget > 0.5 ? 14.0 : 11.0))
  const nextReveal = lerp(state.portalReveal ?? 0, portalTarget, portalEase)
  state.portalReveal = nextReveal < 0.004 && portalTarget === 0 ? 0 : nextReveal
  state.portalPull = lerp(state.portalPull ?? 0, portalPullTarget, reducedMotion ? 1.0 : ease)
  state.portalDanger = lerp(state.portalDanger ?? 0, portalDangerTarget, reducedMotion ? 1.0 : ease)

  state.morphFlash = Math.max(0, state.morphFlash - dt * 1.1)

  return computeCameraBasis(cam)
}

export interface BuildScenePlanInput {
  readonly universe: AtlasUniverseModel
  readonly lens: AtlasLens
  readonly bodyPosCache: ReadonlyMap<string, AtlasBodyOrbitState>
  readonly camBasis: AtlasCameraBasis
  readonly viewportW: number
  readonly viewportH: number
  readonly tier: AtlasTier
  readonly activeSystemId: string | null
  readonly activePlanetId: string | null
  readonly activeMoonId: string | null
  readonly hovered: AtlasHitTarget | null
  readonly hoveredDrawerId: string | null
  readonly openWindowSessionIds: ReadonlySet<string>
  readonly searchQuery: string
  readonly kuiperDepth: number
  readonly timeSec: number
  readonly reducedMotion?: boolean
  readonly warmRgb: AtlasRgb01
  readonly draggingPlanet?: AtlasDraggingPlanetState | null
  readonly planetSnapBack?: AtlasPlanetSnapBackState | null
  readonly portalReveal?: number
  readonly portalPull?: number
  readonly portalDanger?: number
  readonly starStyle?: AtlasStarStyle
  readonly chromePalette?: AtlasChromePalette
}

export interface BuildScenePlanFullInput extends BuildScenePlanInput {
  readonly moonClock: number
  /** Optional precomputed search/count index from `buildAtlasSearchIndex` to avoid per-frame fuzzy scans. */
  readonly searchIndex?: AtlasSearchIndex
}

/**
 * Full 3D scene frame builder including revolving Artifact Moons and Black Hole archived planets.
 */
export function buildAtlasSceneFramePlanFull(input: BuildScenePlanFullInput): AtlasSceneFramePlan {
  const {
    universe,
    lens,
    bodyPosCache,
    camBasis,
    viewportW,
    viewportH,
    tier,
    activeSystemId,
    activePlanetId,
    activeMoonId,
    hovered,
    hoveredDrawerId,
    openWindowSessionIds,
    searchQuery,
    kuiperDepth,
    timeSec,
    reducedMotion = false,
    moonClock,
    warmRgb,
    searchIndex,
    draggingPlanet = null,
    planetSnapBack = null,
    portalReveal = 0,
    portalPull = 0,
    portalDanger = 0,
    starStyle = 'volumetric',
    chromePalette,
  } = input

  const chrome = chromePalette ?? readLiveAtlasCanvasTheme().chrome
  const systems = getActiveStarSystems(universe, lens)
  const resolvedIndex = searchIndex ?? buildAtlasSearchIndex(universe, lens, searchQuery)
  const qActive = resolvedIndex.queryActive
  const matchedSessionIds = resolvedIndex.matchedSessionIds
  const depthNorm = clamp(kuiperDepth / 100, 0, 1)

  const drawList: AtlasDrawItem[] = []
  const dustInstances: AtlasDustInstance[] = []
  const hitTargets: AtlasHitTarget[] = []
  const sysProjMap = new Map<string, AtlasProjectedPoint>()
  const sysPxRadiusMap = new Map<string, number>()
  const sysDistMap = new Map<string, number>()
  const sysSessionCounts = resolvedIndex.sysSessionCounts
  const sysMatchCounts = resolvedIndex.sysMatchCounts
  let draggedPlanetAnchor: AtlasDraggedPlanetAnchor | null = null

  // 1a. Project & emit Black Hole first so workspace-star drag overrides know its live screen bounds
  for (const sys of systems) {
    if (!sys.isBlackHole) continue
    const distCam = len3(sub3(camBasis.camPos, sys.pos))
    sysDistMap.set(sys.id, distCam)
    const pr = project3D(sys.pos, camBasis, viewportW, viewportH)
    sysProjMap.set(sys.id, pr)
    if (!pr.visible) continue

    const isFocusedSys = activeSystemId === sys.id
    const count = universe.archivedSessions.length
    const bhMatchCount = sysMatchCounts.get(ATLAS_BLACKHOLE_ID) ?? 0
    const isHovered = hovered?.kind === 'blackhole' && hovered.id === sys.id
    const isDistant = !isFocusedSys && tier !== 'galaxy'

    const bhParams = computeBlackHoleFrameParams({
      pr,
      distCam,
      isDistant,
      viewportW,
      viewportH,
    })
    if (!bhParams.onScreen) continue
    const viewDir = normalize3(sub3(camBasis.camPos, sys.pos))
    const sinElev = dot3(viewDir, BH_NORMAL)
    const nScrX = dot3(BH_NORMAL, camBasis.camRight)
    const nScrY = dot3(BH_NORMAL, camBasis.camUp)
    const nLen = Math.hypot(nScrX, nScrY) || 1
    const { pxR, worldRs, maxSteps } = bhParams
    sysPxRadiusMap.set(sys.id, pxR)
    drawList.push({
      kind: 'blackhole',
      vz: pr.vz,
      ndcX: pr.ndcX,
      ndcY: pr.ndcY,
      pxR,
      worldPos: sys.pos,
      worldRs,
      maxSteps,
      nScreen: [nScrX / nLen, nScrY / nLen],
      diskTilt: clamp(Math.abs(sinElev), 0.15, 0.94),
      diskSign: sinElev >= 0 ? 1.0 : -1.0,
      hover: isHovered ? 1.0 : qActive && bhMatchCount > 0 ? 0.65 : 0.0,
    })
    hitTargets.push({
      kind: 'blackhole',
      id: 'blackhole',
      x: pr.x,
      y: pr.y,
      r: clamp(pxR * 0.44, 16, 118),
      vz: pr.vz,
      data: sys,
      isDistant,
      count,
    })
  }

  // Shared helper resolving lifted 3D sphere/star drag / spring snap-back / archive capture visuals
  const bhSysProj = sysProjMap.get(ATLAS_BLACKHOLE_ID) ?? null
  const bhSysPxR = sysPxRadiusMap.get(ATLAS_BLACKHOLE_ID)
  const activeSnap =
    planetSnapBack && (!draggingPlanet || draggingPlanet.id !== planetSnapBack.id)
      ? planetSnapBack
      : null

  const applyPlanetDragOverride = (params: {
    readonly id: string
    readonly isArchived: boolean
    readonly dragKind?: AtlasDragKind
    readonly homePr: AtlasProjectedPoint
    readonly origPxR: number
    readonly origCol: AtlasRgb01
    readonly vividCol?: AtlasRgb01
    readonly escapeTargetName?: string
    readonly escapeTargetRgb?: AtlasRgb01
    readonly origAccent: AtlasRgb01
    readonly origLightDir: AtlasVec3
    readonly origAlpha: number
    readonly origPulse: number
  }): {
    readonly active: boolean
    readonly pr: AtlasProjectedPoint
    readonly vz: number
    readonly pxR: number
    readonly col: AtlasRgb01
    readonly accent: AtlasRgb01
    readonly lightDir: AtlasVec3
    readonly alpha: number
    readonly pulse: number
    readonly stretch?: readonly [number, number]
  } => {
    const expectedKind = params.dragKind ?? 'planet'
    const isDrag =
      draggingPlanet !== null &&
      (draggingPlanet.dragKind ?? 'planet') === expectedKind &&
      draggingPlanet.id === params.id
    const isSnap =
      activeSnap !== null &&
      (activeSnap.dragKind ?? 'planet') === expectedKind &&
      activeSnap.id === params.id &&
      (params.isArchived || activeSnap.mode !== 'escape')
    if (!isDrag && !isSnap) {
      return {
        active: false,
        pr: params.homePr,
        vz: params.homePr.vz,
        pxR: params.origPxR,
        col: params.origCol,
        accent: params.origAccent,
        lightDir: params.origLightDir,
        alpha: params.origAlpha,
        pulse: params.origPulse,
      }
    }

    const safeW = Math.max(1, viewportW)
    const safeH = Math.max(1, viewportH)
    const vividCol = params.vividCol ?? params.origCol
    const escapeAccent = params.escapeTargetRgb ?? vividCol

    if (isDrag && draggingPlanet) {
      const baseX = draggingPlanet.screenX + (draggingPlanet.offsetX ?? 0)
      const baseY = draggingPlanet.screenY + (draggingPlanet.offsetY ?? 0)
      const pullRes = resolvePlanetDragPullState({
        dragX: baseX,
        dragY: baseY,
        activeSystemId,
        viewportW,
        viewportH,
        bhScreenPos: bhSysProj,
        bhPxR: bhSysPxR,
        isArchived: params.isArchived,
        dragKind: expectedKind,
      })
      // Keep drag state synchronized with live frame geometry as grab offsets decay.
      draggingPlanet.pullState = pullRes.pullState
      draggingPlanet.useCentralBh = pullRes.useCentralBh
      const isStar = isStarDragKind(expectedKind)
      const isProtected = Boolean(draggingPlanet.protectedFromDelete)
      const isDanger = pullRes.pullState === 'singularity' && !isProtected
      const isHorizon = pullRes.pullState === 'horizon' || (pullRes.pullState === 'singularity' && isProtected)
      const isEscape = pullRes.pullState === 'escape'
      const jitterAmp = isDanger && !reducedMotion ? 1.15 : 0
      const drawX = baseX + (jitterAmp > 0 ? Math.sin(timeSec * 52) * jitterAmp : 0)
      const drawY = baseY + (jitterAmp > 0 ? Math.cos(timeSec * 61) * jitterAmp : 0)
      const drawNdcX = (drawX / safeW) * 2 - 1
      const drawNdcY = 1 - (drawY / safeH) * 2

      const liftedPxR = clamp(
        Math.max(params.origPxR * 1.14, isStar ? 32 : 24),
        isStar ? 32 : 24,
        isStar ? 112 : 96,
      )
      const tighten = isDanger ? 0.76 : isHorizon ? 0.89 : isEscape ? 1.08 : 1.0
      const drawPxR = isEscape
        ? liftedPxR * tighten
        : liftedPxR * lerp(1.0, tighten, pullRes.pullProgress)

      // Shift Fresnel rim & specular lighting toward the Black Hole's glowing accretion disk
      const toSinkX = pullRes.sinkX - drawX
      const toSinkYUp = -(pullRes.sinkY - drawY)
      const toSinkLen = Math.hypot(toSinkX, toSinkYUp)
      const lightWeight = isEscape ? 0 : clamp(pullRes.pullProgress * 1.12, 0, 0.92)
      let lightDir = params.origLightDir
      if (toSinkLen > 2 && lightWeight > 0.02) {
        const sinkLight = normalize3([toSinkX, toSinkYUp, 68])
        lightDir = normalize3([
          lerp(params.origLightDir[0], sinkLight[0], lightWeight),
          lerp(params.origLightDir[1], sinkLight[1], lightWeight),
          lerp(params.origLightDir[2], sinkLight[2], lightWeight),
        ])
      }

      // Volume-preserving tidal elongation toward the Black Hole inside gravitational influence
      let stretch: readonly [number, number] | undefined
      if (!isEscape && toSinkLen > 3 && pullRes.pullProgress > 0.08) {
        const stretchAmt = isDanger
          ? lerp(0.16, 0.26, pullRes.pullProgress)
          : lerp(0.0, 0.16, pullRes.pullProgress)
        stretch = [(toSinkX / toSinkLen) * stretchAmt, (toSinkYUp / toSinkLen) * stretchAmt]
      }

      const dangerRed = chrome.dangerRed
      let col: AtlasRgb01 = params.origCol
      if (isDanger) {
        col = [
          lerp(params.origCol[0], dangerRed[0], 0.54),
          lerp(params.origCol[1], dangerRed[1], 0.54),
          lerp(params.origCol[2], dangerRed[2], 0.54),
        ]
      } else if (isEscape) {
        // Reawaken archived planet back to its full vivid partner color once outside escape boundary
        col = vividCol
      } else if (params.isArchived && pullRes.escapeRx !== null && pullRes.escapeRy !== null) {
        // Gradually re-infuse vivid color as the archived planet nears the elliptical escape boundary
        const boundaryNorm = Math.hypot(
          (drawX - pullRes.sinkX) / Math.max(1, pullRes.escapeRx),
          (drawY - pullRes.sinkY) / Math.max(1, pullRes.escapeRy),
        )
        const approach = clamp((boundaryNorm - 0.45) / 0.55, 0, 1)
        const wake = approach * 0.42
        col = [
          lerp(params.origCol[0], vividCol[0], wake),
          lerp(params.origCol[1], vividCol[1], wake),
          lerp(params.origCol[2], vividCol[2], wake),
        ]
      }
      const accent: AtlasRgb01 = isDanger ? dangerRed : isEscape ? escapeAccent : warmRgb
      const pulse = Math.max(
        params.origPulse,
        isDanger ? 1.25 : isEscape ? 1.18 : isHorizon ? 1.0 : 0.72,
      )

      draggedPlanetAnchor = {
        id: params.id,
        isArchived: params.isArchived,
        dragKind: expectedKind,
        ...(draggingPlanet.protectedFromDelete ? { protectedFromDelete: true } : {}),
        useCentralBh: pullRes.useCentralBh,
        homeX: params.homePr.x,
        homeY: params.homePr.y,
        homeVisible: params.homePr.visible && params.homePr.onScreen,
        homePxR: params.origPxR,
        drawX,
        drawY,
        drawPxR,
        sinkX: pullRes.sinkX,
        sinkY: pullRes.sinkY,
        escapeRx: pullRes.escapeRx,
        escapeRy: pullRes.escapeRy,
        ...(params.escapeTargetName ? { escapeTargetName: params.escapeTargetName } : {}),
        ...(params.escapeTargetRgb ? { escapeTargetRgb: params.escapeTargetRgb } : {}),
        pullState: pullRes.pullState,
        pullProgress: pullRes.pullProgress,
        mode: 'drag',
        captureT: 0,
        escapeT: 0,
      }

      return {
        active: true,
        pr: {
          visible: true,
          onScreen: true,
          x: drawX,
          y: drawY,
          ndcX: drawNdcX,
          ndcY: drawNdcY,
          vz: 0.01,
          pxPerUnit: params.homePr.pxPerUnit,
        },
        vz: 0.01,
        pxR: drawPxR,
        col,
        accent,
        lightDir,
        alpha: Math.max(params.origAlpha, 0.96),
        pulse,
        ...(stretch ? { stretch } : {}),
      }
    }

    // Active snap-back (`return` spring, `capture` archive plunge, or `escape` restore launch)
    const snap = activeSnap!
    const drawX = snap.x
    const drawY = snap.y
    const drawNdcX = (drawX / safeW) * 2 - 1
    const drawNdcY = 1 - (drawY / safeH) * 2

    if (snap.mode === 'escape') {
      const t = clamp(snap.elapsed / ATLAS_PLANET_ESCAPE_DUR, 0, 1)
      const fadeStart = clamp((t - 0.34) / 0.66, 0, 1)
      const fadeAlpha = 1 - fadeStart * fadeStart * (3 - 2 * fadeStart)
      const basePxR = clamp(Math.max(params.origPxR * 1.16, 26), 26, 92)
      const drawPxR = basePxR * (1 - 0.28 * t)
      const speedLen = Math.hypot(snap.vx, snap.vy)
      const stretchAmt = 0.22 * (1 - t * 0.4)
      const stretch: readonly [number, number] | undefined =
        speedLen > 4
          ? [(snap.vx / speedLen) * stretchAmt, (-snap.vy / speedLen) * stretchAmt]
          : undefined

      draggedPlanetAnchor = {
        id: params.id,
        isArchived: params.isArchived,
        dragKind: expectedKind,
        homeX: params.homePr.x,
        homeY: params.homePr.y,
        homeVisible: params.homePr.visible && params.homePr.onScreen,
        homePxR: params.origPxR,
        drawX,
        drawY,
        drawPxR,
        sinkX: snap.sinkX,
        sinkY: snap.sinkY,
        escapeRx: null,
        escapeRy: null,
        ...(params.escapeTargetName ? { escapeTargetName: params.escapeTargetName } : {}),
        ...(params.escapeTargetRgb ? { escapeTargetRgb: params.escapeTargetRgb } : {}),
        pullState: 'escape',
        pullProgress: 0,
        mode: 'escape',
        captureT: 0,
        escapeT: t,
      }

      return {
        active: true,
        pr: {
          visible: true,
          onScreen: true,
          x: drawX,
          y: drawY,
          ndcX: drawNdcX,
          ndcY: drawNdcY,
          vz: 0.012,
          pxPerUnit: params.homePr.pxPerUnit,
        },
        vz: 0.012,
        pxR: drawPxR,
        col: vividCol,
        accent: escapeAccent,
        lightDir: params.origLightDir,
        alpha: Math.max(params.origAlpha, 0.98) * fadeAlpha,
        pulse: 1.2 * (1 - t * 0.35),
        ...(stretch ? { stretch } : {}),
      }
    }

    if (snap.mode === 'capture') {
      const t = clamp(snap.elapsed / ATLAS_PLANET_CAPTURE_DUR, 0, 1)
      const fadeStart = clamp((t - 0.42) / 0.58, 0, 1)
      const fadeAlpha = 1 - fadeStart * fadeStart * (3 - 2 * fadeStart)
      const basePxR = clamp(Math.max(params.origPxR * 1.05, 22), 22, 86)
      const drawPxR = Math.max(5, basePxR * (1 - 0.82 * t * t))
      const toSinkX = snap.sinkX - drawX
      const toSinkYUp = -(snap.sinkY - drawY)
      const toSinkLen = Math.hypot(toSinkX, toSinkYUp)
      const stretchAmt = 0.28 * (1 - t * 0.35)
      const stretch: readonly [number, number] | undefined =
        toSinkLen > 2
          ? [(toSinkX / toSinkLen) * stretchAmt, (toSinkYUp / toSinkLen) * stretchAmt]
          : undefined

      draggedPlanetAnchor = {
        id: params.id,
        isArchived: params.isArchived,
        dragKind: expectedKind,
        homeX: params.homePr.x,
        homeY: params.homePr.y,
        homeVisible: params.homePr.visible && params.homePr.onScreen,
        homePxR: params.origPxR,
        drawX,
        drawY,
        drawPxR,
        sinkX: snap.sinkX,
        sinkY: snap.sinkY,
        escapeRx: null,
        escapeRy: null,
        pullState: 'horizon',
        pullProgress: 1 - t,
        mode: 'capture',
        captureT: t,
        escapeT: 0,
      }

      return {
        active: true,
        pr: {
          visible: true,
          onScreen: true,
          x: drawX,
          y: drawY,
          ndcX: drawNdcX,
          ndcY: drawNdcY,
          vz: 0.012,
          pxPerUnit: params.homePr.pxPerUnit,
        },
        vz: 0.012,
        pxR: drawPxR,
        col: [
          lerp(params.origCol[0], warmRgb[0], 0.35 + t * 0.4),
          lerp(params.origCol[1], warmRgb[1], 0.35 + t * 0.4),
          lerp(params.origCol[2], warmRgb[2], 0.35 + t * 0.4),
        ],
        accent: warmRgb,
        lightDir: params.origLightDir,
        alpha: Math.max(params.origAlpha, 0.96) * fadeAlpha,
        pulse: Math.max(params.origPulse, 1.05 * (1 - t * 0.4)),
        ...(stretch ? { stretch } : {}),
      }
    }

    // Damped spring return to live orbital anchor
    const homeDist = params.homePr.visible
      ? Math.hypot(drawX - params.homePr.x, drawY - params.homePr.y)
      : 0
    const liftFactor = clamp(homeDist / 90, 0, 1)
    const drawPxR = lerp(params.origPxR, clamp(Math.max(params.origPxR * 1.12, 22), 22, 92), liftFactor)

    draggedPlanetAnchor = {
      id: params.id,
      isArchived: params.isArchived,
      dragKind: expectedKind,
      homeX: params.homePr.x,
      homeY: params.homePr.y,
      homeVisible: params.homePr.visible && params.homePr.onScreen,
      homePxR: params.origPxR,
      drawX,
      drawY,
      drawPxR,
      sinkX: params.homePr.x,
      sinkY: params.homePr.y,
      escapeRx: null,
      escapeRy: null,
      pullState: 'none',
      pullProgress: 0,
      mode: 'return',
      captureT: 0,
      escapeT: 0,
    }

    return {
      active: true,
      pr: {
        visible: true,
        onScreen: true,
        x: drawX,
        y: drawY,
        ndcX: drawNdcX,
        ndcY: drawNdcY,
        vz: 0.015,
        pxPerUnit: params.homePr.pxPerUnit,
      },
      vz: 0.015,
      pxR: drawPxR,
      col: params.origCol,
      accent: params.origAccent,
      lightDir: params.origLightDir,
      alpha: Math.max(params.origAlpha, 0.94),
      pulse: Math.max(params.origPulse, 0.55 * liftFactor),
    }
  }

  // 1b. Regular Star Systems (supporting lifted workspace/partner/lounge star drag & damped spring return)
  for (const sys of systems) {
    if (sys.isBlackHole) continue
    const distCam = len3(sub3(camBasis.camPos, sys.pos))
    sysDistMap.set(sys.id, distCam)
    const pr = project3D(sys.pos, camBasis, viewportW, viewportH)
    sysProjMap.set(sys.id, pr)

    const sysDragKind: AtlasDragKind = sys.isLounge
      ? 'lounge-star'
      : lens === 'workspace'
        ? 'workspace-star'
        : 'partner-star'
    const isStarDragActive =
      (draggingPlanet?.dragKind === sysDragKind && draggingPlanet.id === sys.id) ||
      (activeSnap?.dragKind === sysDragKind && activeSnap.id === sys.id)
    if (!pr.visible && !isStarDragActive) continue

    const isFocusedSys = activeSystemId === sys.id
    if (!isFocusedSys && !pr.onScreen && !isStarDragActive) continue
    const count = sysSessionCounts.get(sys.id) ?? 0
    const matchCount = sysMatchCounts.get(sys.id) ?? 0
    const isHovered = hovered?.kind === 'system' && hovered.id === sys.id
    const isDistant = !isFocusedSys && tier !== 'galaxy'

    const starFrame = computeStarFrameParams({
      pr,
      distCam,
      isFocusedSys,
      isDistant,
      count,
      viewportW,
      viewportH,
      starStyle,
    })
    if (!starFrame.onScreen && !isStarDragActive) continue
    const { pxR, bodyR, volBlend, detailLod } = starFrame
    const starSeed = (hashString32(sys.id) % 10000) / 100
    sysPxRadiusMap.set(sys.id, pxR)
    const col = cssColorToRgb01(sys.color)
    const pulse =
      (isHovered ? 0.85 : 0) +
      (matchCount > 0 ? 0.95 : 0) +
      0.14 * Math.sin(timeSec * 1.4 + sys.pos[0])
    const alpha = isDistant
      ? isHovered
        ? 0.96
        : qActive && matchCount === 0
          ? 0.28
          : 0.72
      : qActive && matchCount === 0 && !isFocusedSys
        ? 0.36
        : 0.98

    const dragOverride = applyPlanetDragOverride({
      id: sys.id,
      isArchived: false,
      dragKind: sysDragKind,
      homePr: pr,
      origPxR: pxR,
      origCol: col,
      origAccent: warmRgb,
      origLightDir: [0, 0, 1],
      origAlpha: alpha,
      origPulse: pulse,
    })

    if (dragOverride.active) {
      sysProjMap.set(sys.id, dragOverride.pr)
    }

    drawList.push({
      kind: 'body',
      mode: 0,
      vz: dragOverride.vz,
      ndcX: dragOverride.pr.ndcX,
      ndcY: dragOverride.pr.ndcY,
      pxR: dragOverride.pxR,
      col: dragOverride.col,
      accent: dragOverride.accent,
      lightDir: dragOverride.lightDir,
      alpha: dragOverride.alpha,
      pulse: dragOverride.pulse,
      flags: sys.isLounge ? 1.5 : 0.0,
      ...(dragOverride.stretch ? { stretch: dragOverride.stretch } : {}),
      starParams: [volBlend, bodyR, starSeed, detailLod],
    })
    hitTargets.push({
      kind: 'system',
      id: sys.id,
      x: dragOverride.pr.x,
      y: dragOverride.pr.y,
      r: isDistant
        ? 15
        : isFocusedSys && starStyle !== 'classic'
          ? clamp(pxR * bodyR * 1.18, 18, 120)
          : clamp(pxR * 0.44, 15, 40),
      vz: dragOverride.vz,
      data: sys,
      count,
      matchCount,
      distCam,
      isDistant,
    })
  }

  // 2. Active Planets, Instanced Kuiper Belt & Artifact Moons
  const activePlanetsProj: Array<{
    readonly s: AtlasSessionNode
    readonly c: AtlasBodyOrbitState
    readonly pr: AtlasProjectedPoint
    readonly pxR: number
    readonly matched: boolean
    readonly sysReveal: number
    readonly hasOpenWin: boolean
  }> = []
  const kuiperLabels: Array<{
    readonly s: AtlasSessionNode
    readonly pr: AtlasProjectedPoint
    readonly matched: boolean
  }> = []
  const activeMoonsProj: Array<{
    readonly m: AtlasBodyOrbitState['moons'][number]
    readonly pr: AtlasProjectedPoint
    readonly parentPos: AtlasVec3
    readonly reveal: number
  }> = []

  for (const s of universe.activeSessions) {
    const c = bodyPosCache.get(s.id)
    if (!c) continue
    const sys = getStarSystemById(universe, lens, c.sysId)
    if (!sys) continue
    const isInActiveSys = activeSystemId === c.sysId
    const matched = qActive ? (matchedSessionIds?.has(s.id) ?? false) : true
    const isDragOrSnap =
      (draggingPlanet !== null && draggingPlanet.id === s.id) ||
      (activeSnap !== null && activeSnap.id === s.id && activeSnap.mode !== 'escape')

    const sysDist = sysDistMap.get(sys.id) ?? len3(sub3(camBasis.camPos, sys.pos))
    const sysReveal = isInActiveSys ? 1.0 : clamp((128 - sysDist) / 68, 0, 1)
    if (!isDragOrSnap && sysReveal <= 0.02 && !(qActive && matched)) continue

    const { pr, pxR: basePxR } = projectPlanet(c, camBasis, viewportW, viewportH)
    if (!isDragOrSnap && (!pr.visible || !pr.onScreen)) continue

    const colRgb = cssColorToRgb01(s.partnerColor)

    if (c.ringType === 'kuiper' && !isDragOrSnap && activePlanetId !== s.id) {
      const withinDepth = c.kuiperAgeNorm <= 0.18 + depthNorm * 0.86
      let alpha = sysReveal * (withinDepth ? 0.48 - c.kuiperAgeNorm * 0.24 : 0.11)
      let pSize = c.size * (withinDepth ? 1.25 : 0.82)
      let pCol: AtlasRgb01 = colRgb
      if (qActive) {
        if (matched) {
          alpha = 1.0
          pSize = 0.68
          pCol = warmRgb
        } else {
          alpha *= 0.14
        }
      }
      const isHov = hovered?.kind === 'planet' && hovered.id === s.id
      const isSel = hoveredDrawerId === s.id
      if (isHov || isSel) {
        alpha = 1.0
        pSize = 0.72
        pCol = warmRgb
      }

      dustInstances.push({
        x: c.x,
        y: c.y,
        z: c.z,
        r: pCol[0],
        g: pCol[1],
        b: pCol[2],
        size: pSize,
        alpha,
      })

      if ((isInActiveSys && withinDepth) || (qActive && matched) || isSel) {
        hitTargets.push({
          kind: 'planet',
          id: s.id,
          x: pr.x,
          y: pr.y,
          r: qActive && matched ? 11 : 7,
          vz: pr.vz,
          data: s,
          isKuiper: true,
          isArchived: false,
        })
        if ((qActive && matched) || isHov || isSel) {
          kuiperLabels.push({ s, pr, matched: qActive && matched })
        }
      }
      continue
    }

    const isFocusedPlanet = activePlanetId === s.id
    const isHov = hovered?.kind === 'planet' && hovered.id === s.id
    const isDrawerHov = hoveredDrawerId === s.id
    const hasOpenWin = openWindowSessionIds.has(s.id)
    const pulse =
      (s.streaming ? (reducedMotion ? 0.65 : 0.55 + 0.45 * Math.sin(timeSec * 3.1)) : 0) +
      (isHov || isDrawerHov || isFocusedPlanet ? 0.72 : 0) +
      (qActive && matched ? 0.85 : 0)
    const dim = qActive && !matched ? 0.22 : 1.0

    const baseAlpha = qActive && matched ? Math.max(sysReveal * dim, 0.92) : sysReveal * dim
    const dragVis = applyPlanetDragOverride({
      id: s.id,
      isArchived: false,
      homePr: pr,
      origPxR: basePxR,
      origCol: colRgb,
      origAccent: warmRgb,
      origLightDir: planetLight(c, sys.pos, camBasis),
      origAlpha: baseAlpha,
      origPulse: pulse,
    })

    drawList.push({
      kind: 'body',
      mode: 1,
      surfaceSeed: atlasSurfaceSeed(s.id),
      vz: dragVis.vz,
      ndcX: dragVis.pr.ndcX,
      ndcY: dragVis.pr.ndcY,
      pxR: dragVis.pxR,
      col: dragVis.col,
      accent: dragVis.accent,
      lightDir: dragVis.lightDir,
      alpha: dragVis.alpha,
      pulse: dragVis.pulse,
      flags: s.pinned || hasOpenWin ? 0.6 : 0.0,
      ...(dragVis.stretch ? { stretch: dragVis.stretch } : {}),
    })
    const diskR = dragVis.pxR * ATLAS_PLANET_BODY_LOCAL_R
    hitTargets.push({
      kind: 'planet',
      id: s.id,
      x: dragVis.pr.x,
      y: dragVis.pr.y,
      r: Math.max(diskR, 11),
      diskR,
      vz: dragVis.vz,
      data: s,
      isKuiper: c.ringType === 'kuiper',
      isArchived: false,
    })
    activePlanetsProj.push({
      s,
      c,
      pr: dragVis.pr,
      pxR: dragVis.pxR,
      matched,
      sysReveal: dragVis.active
        ? Math.max(sysReveal, 0.96)
        : qActive && matched
          ? Math.max(sysReveal, 0.92)
          : sysReveal,
      hasOpenWin,
    })

    if (isFocusedPlanet || (isInActiveSys && pr.vz < 18)) {
      const moonRevealBase = isFocusedPlanet ? 1.0 : clamp((18 - pr.vz) / 8, 0, 1)
      const moonReveal = dragVis.active ? moonRevealBase * 0.32 : moonRevealBase
      for (const m of c.moons) {
        const mAng = m.angle0 + moonClock * m.speed
        const mPos = orbitPoint([c.x, c.y, c.z], m.basis, m.radius, mAng)
        const mPr = project3D(mPos, camBasis, viewportW, viewportH)
        if (!mPr.visible || !mPr.onScreen) continue
        const mCol = MOON_KIND_RGB[m.type] ?? MOON_KIND_RGB.code
        const mHov = hovered?.kind === 'moon' && hovered.id === m.id
        const mSel = activeMoonId === m.id
        const mPxR = clamp(0.24 * 2.4 * mPr.pxPerUnit, 8, 19)
        const shapeFlag = m.isCluster
          ? 2.5
          : m.type === 'artifact'
            ? 3.5
            : m.type === 'image' || m.type === 'video'
              ? 4.5
              : 1.0
        drawList.push({
          kind: 'body',
          mode: 2,
          vz: mPr.vz,
          ndcX: mPr.ndcX,
          ndcY: mPr.ndcY,
          pxR: mPxR,
          col: mCol,
          accent: warmRgb,
          lightDir: [0.4, 0.5, 0.8],
          alpha: moonReveal,
          pulse: mHov || mSel ? 0.9 : 0.0,
          flags: shapeFlag,
        })
        hitTargets.push({
          kind: 'moon',
          id: m.id,
          x: mPr.x,
          y: mPr.y,
          r: clamp(mPxR * 0.58, 11, 22),
          vz: mPr.vz,
          data: m,
          parentSession: s,
        })
        activeMoonsProj.push({ m, pr: mPr, parentPos: [c.x, c.y, c.z], reveal: moonReveal })
      }
    }
  }

  // 3. Black Hole Archived Planets (depth-sorted in the same unified pass for front/back occlusion!)
  const bhDist =
    sysDistMap.get(universe.blackHoleSystem.id) ??
    len3(sub3(camBasis.camPos, universe.blackHoleSystem.pos))
  const bhReveal =
    activeSystemId === ATLAS_BLACKHOLE_ID ? 1.0 : clamp((115 - bhDist) / 60, 0, 1)
  const bhMatchCount = sysMatchCounts.get(ATLAS_BLACKHOLE_ID) ?? 0
  const archivedProj: Array<{
    readonly s: AtlasSessionNode
    readonly c: AtlasBodyOrbitState
    readonly pr: AtlasProjectedPoint
    readonly pxR: number
    readonly matched: boolean
  }> = []

  if (bhReveal > 0.02 || (qActive && bhMatchCount > 0)) {
    for (const s of universe.archivedSessions) {
      const c = bodyPosCache.get(s.id)
      if (!c) continue
      const matched = qActive ? (matchedSessionIds?.has(s.id) ?? false) : true
      const isDragOrSnap =
        (draggingPlanet !== null && draggingPlanet.id === s.id) ||
        (activeSnap !== null && activeSnap.id === s.id)
      if (!isDragOrSnap && bhReveal <= 0.02 && !(qActive && matched)) continue
      const { pr, pxR: basePxR } = projectPlanet(c, camBasis, viewportW, viewportH)
      if (!isDragOrSnap && (!pr.visible || !pr.onScreen)) continue
      const colRgb = cssColorToRgb01(s.partnerColor)
      const isSel = activePlanetId === s.id
      const isHov = hovered?.kind === 'planet' && hovered.id === s.id
      const baseArchivedCol: AtlasRgb01 = [
        colRgb[0] * 0.72 + 0.14,
        colRgb[1] * 0.74 + 0.14,
        colRgb[2] * 0.78 + 0.14,
      ]
      let escapeTargetName: string | undefined
      let escapeTargetRgb: AtlasRgb01 | undefined
      if (isDragOrSnap) {
        if (s.isGroup) {
          const loungeSys = getStarSystemById(universe, lens, ATLAS_LOUNGE_SYSTEM_ID)
          escapeTargetName = loungeSys?.name ?? s.partnerName
          escapeTargetRgb = loungeSys ? cssColorToRgb01(loungeSys.color, colRgb) : colRgb
        } else {
          const homeSysId = getSessionSystemId(universe, lens, { ...s, archived: false })
          const homeSys = getStarSystemById(universe, lens, homeSysId)
          if (homeSys && !homeSys.isBlackHole) {
            escapeTargetName = homeSys.name
            escapeTargetRgb = cssColorToRgb01(homeSys.color, colRgb)
          }
        }
      }
      const archDim = qActive && !matched ? 0.24 : 1.0
      const archivedOpacity = bhReveal * (isSel ? 1 : 0.9)
      const archAlpha = qActive && matched ? Math.max(archivedOpacity, 0.92) : archivedOpacity * archDim
      const archPulse = (isHov || isSel ? 0.85 : 0.1) + (qActive && matched ? 0.85 : 0)
      const dragVis = applyPlanetDragOverride({
        id: s.id,
        isArchived: true,
        homePr: pr,
        origPxR: basePxR,
        origCol: baseArchivedCol,
        vividCol: colRgb,
        ...(escapeTargetName ? { escapeTargetName } : {}),
        ...(escapeTargetRgb ? { escapeTargetRgb } : {}),
        origAccent: warmRgb,
        origLightDir: planetLight(c, universe.blackHoleSystem.pos, camBasis),
        origAlpha: archAlpha,
        origPulse: archPulse,
      })

      drawList.push({
        kind: 'body',
        mode: 1,
        surfaceSeed: atlasSurfaceSeed(s.id),
        vz: dragVis.vz,
        ndcX: dragVis.pr.ndcX,
        ndcY: dragVis.pr.ndcY,
        pxR: dragVis.pxR,
        col: dragVis.col,
        accent: dragVis.accent,
        lightDir: dragVis.lightDir,
        alpha: dragVis.alpha,
        pulse: dragVis.pulse,
        flags: 0.0,
        ...(dragVis.stretch ? { stretch: dragVis.stretch } : {}),
      })
      const diskR = dragVis.pxR * ATLAS_PLANET_BODY_LOCAL_R
      hitTargets.push({
        kind: 'planet',
        id: s.id,
        x: dragVis.pr.x,
        y: dragVis.pr.y,
        r: Math.max(diskR, 12),
        diskR,
        vz: dragVis.vz,
        data: s,
        isKuiper: false,
        isArchived: true,
      })
      archivedProj.push({ s, c, pr: dragVis.pr, pxR: dragVis.pxR, matched })
    }
  }

  // 4. On-Demand Localized Bottom-Right Physical Black Hole Portal (zero extra WebGL contexts)
  if (portalReveal > 0.004 && activeSystemId !== ATLAS_BLACKHOLE_ID) {
    drawList.push(
      computeEdgePortalDrawItem({
        camBasis,
        viewportW,
        viewportH,
        reveal: portalReveal,
        pull: portalPull,
        danger: portalDanger,
      }),
    )
  }

  // Sort back-to-front by view depth vz for seamless Premultiplied Alpha occlusion
  drawList.sort((a, b) => b.vz - a.vz)

  return {
    drawList,
    dustInstances,
    hitTargets,
    sysProjMap,
    sysPxRadiusMap,
    sysSessionCounts,
    sysMatchCounts,
    draggedPlanetAnchor,
    activePlanetsProj,
    kuiperLabels,
    activeMoonsProj,
    archivedProj,
  }
}

export function hitTest3D(
  hitTargets: readonly AtlasHitTarget[],
  sx: number,
  sy: number,
): AtlasHitTarget | null {
  const prio: Readonly<Record<AtlasHitTarget['kind'], number>> = {
    moon: 3,
    planet: 2,
    system: 1,
    blackhole: 1,
  }
  let best: AtlasHitTarget | null = null
  let bestDist = Infinity
  for (const t of hitTargets) {
    const d = Math.hypot(sx - t.x, sy - t.y)
    if (d <= t.r + 3) {
      // A covered centre must not steal a click on a larger, nearer planet's limb.
      // Match the painter's depth order on solid disks; keep nearest-centre for padded targets.
      if (best?.kind === 'planet' && t.kind === 'planet') {
        const solid = t.diskR !== undefined && d <= t.diskR
        const bestSolid = best.diskR !== undefined && bestDist <= best.diskR
        if (solid || bestSolid) {
          if (solid && (!bestSolid || t.vz <= best.vz)) {
            best = t
            bestDist = d
          }
          continue
        }
      }
      if (
        !best ||
        prio[t.kind] > prio[best.kind] ||
        (prio[t.kind] === prio[best.kind] && d < bestDist)
      ) {
        best = t
        bestDist = d
      }
    }
  }
  return best
}

export interface WheelTierTransitionResult {
  readonly nextTier: AtlasTier
  readonly nextSystemId: string | null
  readonly nextPlanetId: string | null
  readonly nextTarget?: [number, number, number]
  readonly changed: boolean
}

/**
 * Pure wheel-zoom LOD transition rules matching the approved 3D Star Atlas spec:
 * - Zooming out past `dist > 22` in `planet` steps back to `system`.
 * - Zooming out past `dist > 118` in `system` steps back to `galaxy`.
 * - Zooming in below `dist < 145` in `galaxy` near a star system (`d < 135`) enters `system`.
 */
export function resolveWheelTierTransition(input: {
  readonly tier: AtlasTier
  readonly activeSystemId: string | null
  readonly activePlanetId: string | null
  readonly nextDist: number
  readonly direction?: 'in' | 'out'
  readonly camPos: AtlasVec3
  readonly universe: AtlasUniverseModel
  readonly lens: AtlasLens
}): WheelTierTransitionResult {
  const {
    tier,
    activeSystemId,
    activePlanetId,
    nextDist,
    direction,
    camPos,
    universe,
    lens,
  } = input

  if (tier === 'planet' && direction !== 'in' && nextDist > 22) {
    const pid = activeSystemId ?? universe.partnerSystems[0]?.id ?? null
    const sys = getStarSystemById(universe, lens, pid)
    return {
      nextTier: 'system',
      nextSystemId: pid,
      nextPlanetId: null,
      ...(sys ? { nextTarget: [sys.pos[0], sys.pos[1], sys.pos[2]] } : {}),
      changed: true,
    }
  }
  if (tier === 'system' && direction !== 'in' && nextDist > 118) {
    return {
      nextTier: 'galaxy',
      nextSystemId: null,
      nextPlanetId: null,
      changed: true,
    }
  }
  if (tier === 'galaxy' && direction !== 'out' && nextDist < 145) {
    let nearest: AtlasStarSystem | null = null
    let bestD = Infinity
    for (const sys of getActiveStarSystems(universe, lens)) {
      const d = len3(sub3(camPos, sys.pos))
      if (d < bestD) {
        bestD = d
        nearest = sys
      }
    }
    if (nearest && bestD < 135) {
      return {
        nextTier: 'system',
        nextSystemId: nearest.id,
        nextPlanetId: null,
        nextTarget: [nearest.pos[0], nearest.pos[1], nearest.pos[2]],
        changed: true,
      }
    }
  }
  return {
    nextTier: tier,
    nextSystemId: activeSystemId,
    nextPlanetId: activePlanetId,
    changed: false,
  }
}

export function stepBackAtlasTier(tier: AtlasTier): AtlasTier {
  if (tier === 'planet') return 'system'
  if (tier === 'system') return 'galaxy'
  return 'galaxy'
}

export const ATLAS_ORBIT_SEGMENT_STRIDE = 12
export const ATLAS_MAX_ORBIT_SEGMENTS = 2048
export const ATLAS_ORBIT_Z_NEAR = 0.35
export const ATLAS_ORBIT_VIEWPORT_PAD = 24

const UNIT_CIRCLE_CACHE = new Map<number, Float32Array>()

function getUnitCircleTable(steps: number): Float32Array {
  let table = UNIT_CIRCLE_CACHE.get(steps)
  if (!table) {
    table = new Float32Array((steps + 1) * 2)
    for (let i = 0; i <= steps; i += 1) {
      const a = (i / steps) * Math.PI * 2
      table[i * 2] = Math.cos(a)
      table[i * 2 + 1] = Math.sin(a)
    }
    UNIT_CIRCLE_CACHE.set(steps, table)
  }
  return table
}

export interface ClippedSegment2DScratch {
  x0: number
  y0: number
  x1: number
  y1: number
  tMin: number
  tMax: number
}

/**
 * Zero-allocation Liang-Barsky 2D segment clipper against `[minX, maxX] x [minY, maxY]`.
 * Guarantees emitted screen coordinates stay strictly within the expanded viewport bounds so
 * neither WebGL2 nor Canvas 2D (`SkDashPathEffect`) ever receives exploding off-screen paths.
 */
export function clipSegment2D(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  out: ClippedSegment2DScratch,
): boolean {
  const dx = x1 - x0
  const dy = y1 - y0
  let t0 = 0
  let t1 = 1

  // Left: x >= minX  => -dx * t <= x0 - minX
  if (dx === 0) {
    if (x0 < minX || x0 > maxX) return false
  } else {
    let r = (minX - x0) / dx
    if (dx > 0) {
      if (r > t1) return false
      if (r > t0) t0 = r
    } else {
      if (r < t0) return false
      if (r < t1) t1 = r
    }
    // Right: x <= maxX
    r = (maxX - x0) / dx
    if (dx < 0) {
      if (r > t1) return false
      if (r > t0) t0 = r
    } else {
      if (r < t0) return false
      if (r < t1) t1 = r
    }
  }

  // Top & Bottom
  if (dy === 0) {
    if (y0 < minY || y0 > maxY) return false
  } else {
    let r = (minY - y0) / dy
    if (dy > 0) {
      if (r > t1) return false
      if (r > t0) t0 = r
    } else {
      if (r < t0) return false
      if (r < t1) t1 = r
    }
    r = (maxY - y0) / dy
    if (dy < 0) {
      if (r > t1) return false
      if (r > t0) t0 = r
    } else {
      if (r < t0) return false
      if (r < t1) t1 = r
    }
  }

  if (t0 > t1) return false
  out.x0 = x0 + dx * t0
  out.y0 = y0 + dy * t0
  out.x1 = x0 + dx * t1
  out.y1 = y0 + dy * t1
  out.tMin = t0
  out.tMax = t1
  return true
}

const CLIP_SCRATCH: ClippedSegment2DScratch = {
  x0: 0,
  y0: 0,
  x1: 0,
  y1: 0,
  tMin: 0,
  tMax: 1,
}

const HUD_ORBIT_FALLBACK_BUF = new Float32Array(
  ATLAS_MAX_ORBIT_SEGMENTS * ATLAS_ORBIT_SEGMENT_STRIDE,
)

export interface BuildOrbitSegmentsInput {
  readonly viewportW: number
  readonly viewportH: number
  readonly plan: AtlasSceneFramePlan
  readonly universe: AtlasUniverseModel
  readonly lens: AtlasLens
  readonly bodyPosCache: ReadonlyMap<string, AtlasBodyOrbitState>
  readonly cam: AtlasCameraState
  readonly camBasis: AtlasCameraBasis
  readonly tier: AtlasTier
  readonly activeSystemId: string | null
  readonly activePlanetId: string | null
  readonly hovered: AtlasHitTarget | null
  readonly warmRgb: AtlasRgb01
  readonly chromePalette?: AtlasChromePalette
}

/**
 * Projects, 3D-near-plane-clips (`zNear = 0.35`), and 2D-viewport-clips all active 3D orbital
 * rings directly into a pre-allocated flat `Float32Array` (stride = 12 floats:
 * `[x0, y0, x1, y1, r, g, b, a, lineWidth, dashOn, dashPeriod, dashStart]`) with zero
 * per-vertex heap allocations or `Math.cos`/`Math.sin` calls.
 */
export function buildAtlasOrbitSegments(
  input: BuildOrbitSegmentsInput,
  out: Float32Array,
): number {
  const {
    viewportW: w,
    viewportH: h,
    plan,
    universe,
    lens,
    bodyPosCache,
    cam,
    camBasis,
    tier,
    activeSystemId,
    activePlanetId,
    hovered,
    warmRgb,
    chromePalette,
  } = input

  const chrome = chromePalette ?? readLiveAtlasCanvasTheme().chrome
  const maxSegments = Math.floor(out.length / ATLAS_ORBIT_SEGMENT_STRIDE)
  if (maxSegments <= 0 || w <= 0 || h <= 0) return 0

  const aspect = w / Math.max(1, h)
  const invFov = 1 / TAN_HALF_FOV
  const projXScale = (invFov / aspect) * (w * 0.5)
  const projYScale = invFov * (h * 0.5)
  const halfW = w * 0.5
  const halfH = h * 0.5

  const camPx = camBasis.camPos[0]
  const camPy = camBasis.camPos[1]
  const camPz = camBasis.camPos[2]
  const rightX = camBasis.camRight[0]
  const rightY = camBasis.camRight[1]
  const rightZ = camBasis.camRight[2]
  const upX = camBasis.camUp[0]
  const upY = camBasis.camUp[1]
  const upZ = camBasis.camUp[2]
  const fwdX = camBasis.camFwd[0]
  const fwdY = camBasis.camFwd[1]
  const fwdZ = camBasis.camFwd[2]

  const minX = -ATLAS_ORBIT_VIEWPORT_PAD
  const minY = -ATLAS_ORBIT_VIEWPORT_PAD
  const maxX = w + ATLAS_ORBIT_VIEWPORT_PAD
  const maxY = h + ATLAS_ORBIT_VIEWPORT_PAD

  let count = 0

  const appendRing = (
    cx: number,
    cy: number,
    cz: number,
    ux: number,
    uy: number,
    uz: number,
    vxBasis: number,
    vyBasis: number,
    vzBasis: number,
    radius: number,
    steps: number,
    rgb: AtlasRgb01,
    alpha: number,
    lineWidth: number,
    dashOn: number,
    dashPeriod: number,
  ): void => {
    if (alpha <= 0.002 || count >= maxSegments) return
    const trig = getUnitCircleTable(steps)
    const r = rgb[0]
    const g = rgb[1]
    const b = rgb[2]

    // First sample point (i = 0) in camera view space
    let ca = trig[0]!
    let sa = trig[1]!
    let dx = cx + (ux * ca + vxBasis * sa) * radius - camPx
    let dy = cy + (uy * ca + vyBasis * sa) * radius - camPy
    let dz = cz + (uz * ca + vzBasis * sa) * radius - camPz
    let prevVx = dx * rightX + dy * rightY + dz * rightZ
    let prevVy = dx * upX + dy * upY + dz * upZ
    let prevVz = dx * fwdX + dy * fwdY + dz * fwdZ

    let dashAcc = 0

    for (let i = 1; i <= steps; i += 1) {
      ca = trig[i * 2]!
      sa = trig[i * 2 + 1]!
      dx = cx + (ux * ca + vxBasis * sa) * radius - camPx
      dy = cy + (uy * ca + vyBasis * sa) * radius - camPy
      dz = cz + (uz * ca + vzBasis * sa) * radius - camPz
      const curVx = dx * rightX + dy * rightY + dz * rightZ
      const curVy = dx * upX + dy * upY + dz * upZ
      const curVz = dx * fwdX + dy * fwdY + dz * fwdZ

      let ax = prevVx
      let ay = prevVy
      let az = prevVz
      let bx = curVx
      let by = curVy
      let bz = curVz

      prevVx = curVx
      prevVy = curVy
      prevVz = curVz

      // 3D near-plane frustum clipping (`z >= ATLAS_ORBIT_Z_NEAR`)
      if (az <= ATLAS_ORBIT_Z_NEAR && bz <= ATLAS_ORBIT_Z_NEAR) {
        dashAcc = 0
        continue
      }
      if (az <= ATLAS_ORBIT_Z_NEAR) {
        const t = (ATLAS_ORBIT_Z_NEAR - az) / (bz - az)
        ax = ax + (bx - ax) * t
        ay = ay + (by - ay) * t
        az = ATLAS_ORBIT_Z_NEAR
      } else if (bz <= ATLAS_ORBIT_Z_NEAR) {
        const t = (ATLAS_ORBIT_Z_NEAR - az) / (bz - az)
        bx = ax + (bx - ax) * t
        by = ay + (by - ay) * t
        bz = ATLAS_ORBIT_Z_NEAR
      }

      const sx0 = (ax / az) * projXScale + halfW
      const sy0 = halfH - (ay / az) * projYScale
      const sx1 = (bx / bz) * projXScale + halfW
      const sy1 = halfH - (by / bz) * projYScale

      const rawLen = dashPeriod > 0.5 ? Math.hypot(sx1 - sx0, sy1 - sy0) : 0

      if (clipSegment2D(sx0, sy0, sx1, sy1, minX, minY, maxX, maxY, CLIP_SCRATCH)) {
        const clDx = CLIP_SCRATCH.x1 - CLIP_SCRATCH.x0
        const clDy = CLIP_SCRATCH.y1 - CLIP_SCRATCH.y0
        if (clDx * clDx + clDy * clDy >= 0.01 && count < maxSegments) {
          const base = count * ATLAS_ORBIT_SEGMENT_STRIDE
          out[base + 0] = CLIP_SCRATCH.x0
          out[base + 1] = CLIP_SCRATCH.y0
          out[base + 2] = CLIP_SCRATCH.x1
          out[base + 3] = CLIP_SCRATCH.y1
          out[base + 4] = r
          out[base + 5] = g
          out[base + 6] = b
          out[base + 7] = alpha
          out[base + 8] = lineWidth
          out[base + 9] = dashOn
          out[base + 10] = dashPeriod
          out[base + 11] =
            dashPeriod > 0.5 ? (dashAcc + CLIP_SCRATCH.tMin * rawLen) % dashPeriod : 0
          count += 1
        }
      }

      if (dashPeriod > 0.5) {
        dashAcc = (dashAcc + rawLen) % dashPeriod
      }
    }
  }

  // 1. Galaxy ecliptic reference rings (flat XZ plane at y = 0, z = -32)
  if (tier === 'galaxy' || cam.dist > 140) {
    const galAlpha = tier === 'galaxy' ? 1.0 : clamp((cam.dist - 140) / 140, 0, 1)
    for (const rr of [110, 205]) {
      appendRing(
        0,
        0,
        -32,
        1,
        0,
        0,
        0,
        0,
        1,
        rr,
        96,
        chrome.iceLine,
        0.068 * galAlpha,
        1.0,
        0,
        0,
      )
    }
  }

  // 2. Active star system 3D inclined planetary rings + Kuiper boundary OR Black Hole twin rings
  if (activeSystemId) {
    const sys = getStarSystemById(universe, lens, activeSystemId)
    if (sys && !sys.isBlackHole) {
      const orbitAlpha = tier === 'planet' ? 0.36 : 0.92
      ORBIT_DEFS.forEach((def, idx) => {
        const basis = ORBIT_BASES[idx] ?? orbitBasis(def.inc, def.node)
        const isInner = idx === 0
        appendRing(
          sys.pos[0],
          sys.pos[1],
          sys.pos[2],
          basis.u[0],
          basis.u[1],
          basis.u[2],
          basis.v[0],
          basis.v[1],
          basis.v[2],
          def.radius,
          88,
          isInner ? warmRgb : chrome.iceLine,
          (isInner ? 0.22 : 0.15 - idx * 0.02) * orbitAlpha,
          isInner ? 1.15 : 1.0,
          0,
          0,
        )
      })

      const totalInSys = plan.sysSessionCounts.get(sys.id) ?? 0
      const kuiperCount = Math.max(0, totalInSys - MAX_INNER_PLANETS)
      if (kuiperCount > 0) {
        appendRing(
          sys.pos[0],
          sys.pos[1] - 0.6,
          sys.pos[2],
          1,
          0,
          0,
          0,
          0,
          1,
          21.5,
          96,
          chrome.iceLine,
          0.10 * orbitAlpha,
          1.0,
          2,
          8,
        )
      }
    } else if (sys?.isBlackHole) {
      const bhPos = universe.blackHoleSystem.pos
      for (const r of [11.4, 15.8]) {
        appendRing(
          bhPos[0],
          bhPos[1],
          bhPos[2],
          BH_BASIS.u[0],
          BH_BASIS.u[1],
          BH_BASIS.u[2],
          BH_BASIS.v[0],
          BH_BASIS.v[1],
          BH_BASIS.v[2],
          r,
          84,
          warmRgb,
          0.17,
          1.0,
          0,
          0,
        )
      }
    }
  }

  // 3. Level 3 Moon orbits around focused planet (drawn directly from `pc.moons` so orbits never
  //    pop out when a moon dot momentarily passes off-screen during close zoom)
  if (activePlanetId) {
    const pc = bodyPosCache.get(activePlanetId)
    if (pc && pc.moons.length > 0) {
      for (const m of pc.moons) {
        const isHov = hovered?.kind === 'moon' && hovered.id === m.id
        appendRing(
          pc.x,
          pc.y,
          pc.z,
          m.basis.u[0],
          m.basis.u[1],
          m.basis.u[2],
          m.basis.v[0],
          m.basis.v[1],
          m.basis.v[2],
          m.radius,
          64,
          m.isCluster ? chrome.iceLine : warmRgb,
          m.isCluster ? (isHov ? 0.38 : 0.16) : isHov ? 0.44 : 0.18,
          isHov ? 1.25 : 0.9,
          m.isCluster ? 3 : 0,
          m.isCluster ? 7 : 0,
        )
      }
    }
  }

  return count
}

function drawClippedOrbitSegments2D(
  ctx: CanvasRenderingContext2D,
  segments: Float32Array,
  segmentCount: number,
): void {
  if (segmentCount <= 0) return
  let batchOpen = false
  let curR = -1
  let curG = -1
  let curB = -1
  let curA = -1
  let curLw = -1
  let curDashOn = -1
  let curDashPeriod = -1
  let lastX = Number.NaN
  let lastY = Number.NaN

  const flush = (): void => {
    if (!batchOpen) return
    ctx.stroke()
    batchOpen = false
    lastX = Number.NaN
    lastY = Number.NaN
  }

  for (let i = 0; i < segmentCount; i += 1) {
    const base = i * ATLAS_ORBIT_SEGMENT_STRIDE
    const x0 = segments[base + 0]!
    const y0 = segments[base + 1]!
    const x1 = segments[base + 2]!
    const y1 = segments[base + 3]!
    const r = segments[base + 4]!
    const g = segments[base + 5]!
    const b = segments[base + 6]!
    const a = segments[base + 7]!
    const lw = segments[base + 8]!
    const dashOn = segments[base + 9]!
    const dashPeriod = segments[base + 10]!

    if (
      !batchOpen ||
      r !== curR ||
      g !== curG ||
      b !== curB ||
      a !== curA ||
      lw !== curLw ||
      dashOn !== curDashOn ||
      dashPeriod !== curDashPeriod
    ) {
      flush()
      curR = r
      curG = g
      curB = b
      curA = a
      curLw = lw
      curDashOn = dashOn
      curDashPeriod = dashPeriod
      ctx.beginPath()
      ctx.strokeStyle = formatCanvasRgba([r, g, b], a)
      ctx.lineWidth = lw
      if (typeof ctx.setLineDash === 'function') {
        if (dashPeriod > 0.5) {
          ctx.setLineDash([dashOn, Math.max(1, dashPeriod - dashOn)])
        } else {
          ctx.setLineDash([])
        }
      }
      batchOpen = true
    }

    if (Math.abs(x0 - lastX) > 0.05 || Math.abs(y0 - lastY) > 0.05) {
      ctx.moveTo(x0, y0)
    }
    ctx.lineTo(x1, y1)
    lastX = x1
    lastY = y1
  }

  flush()
  if (typeof ctx.setLineDash === 'function') {
    ctx.setLineDash([])
  }
}

export interface RenderHud2DInput {
  readonly ctx: CanvasRenderingContext2D
  readonly dpr: number
  readonly viewportW: number
  readonly viewportH: number
  readonly plan: AtlasSceneFramePlan
  readonly universe: AtlasUniverseModel
  readonly lens: AtlasLens
  readonly bodyPosCache: ReadonlyMap<string, AtlasBodyOrbitState>
  readonly cam: AtlasCameraState
  readonly camBasis: AtlasCameraBasis
  readonly tier: AtlasTier
  readonly activeSystemId: string | null
  readonly activePlanetId: string | null
  readonly hovered: AtlasHitTarget | null
  readonly draggingPlanet: AtlasDraggingPlanetState | null
  readonly searchQuery: string
  readonly morphFlash: number
  readonly timeSec: number
  readonly reducedMotion?: boolean
  readonly skipClear?: boolean
  /** When `true`, WebGL2 already rendered all 3D orbital rings in GPU Pass 1.5; Canvas 2D skips stroking them. */
  readonly skipOrbitRings?: boolean
  /** Optional pre-built clipped orbit segments shared with WebGL2 (used when `skipOrbitRings` is `false`). */
  readonly orbitSegments?: Float32Array
  readonly orbitSegmentCount?: number
  readonly warmRgb: AtlasRgb01
  readonly labels: AtlasHudLabels
  readonly starStyle?: AtlasStarStyle
  readonly chromePalette?: AtlasChromePalette
  readonly fontSans?: string
  readonly fontMono?: string
  /** Left rail safe clearance (CSS px) preventing projected labels from slipping under the rail. Defaults to 72. */
  readonly leftSafePx?: number
}

/**
 * Renders the synchronized 2D vector & typography HUD canvas over the WebGL2 3D cosmos:
 * ecliptic rings, vertical drop-lines, cross-system constellation filaments, 3D orbital rings,
 * Kuiper belt indicator, moon orbits + collision-free labels, distant singularity micro-reticles,
 * trigger beacon rings, and drag-to-archive gravitational filament.
 */
const TEXT_WIDTH_CACHE_BY_CTX = new WeakMap<CanvasRenderingContext2D, Map<string, number>>()
const MAX_TEXT_WIDTH_CACHE_ENTRIES = 512

function measureTextCached(ctx: CanvasRenderingContext2D, font: string, text: string): number {
  let cache = TEXT_WIDTH_CACHE_BY_CTX.get(ctx)
  if (!cache) {
    cache = new Map<string, number>()
    TEXT_WIDTH_CACHE_BY_CTX.set(ctx, cache)
  }
  const key = `${font}\u0000${text}`
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  ctx.font = font
  const width = ctx.measureText(text).width
  if (cache.size >= MAX_TEXT_WIDTH_CACHE_ENTRIES) {
    cache.clear()
  }
  cache.set(key, width)
  return width
}

const MIN_CANVAS_LABEL_PX = 12
const DEFAULT_LEFT_SAFE_PX = 72

function formatCanvasFont(
  weight: number,
  size: number,
  family: 'sans' | 'mono' = 'sans',
  fontSans = DEFAULT_ATLAS_FONT_SANS,
  fontMono = DEFAULT_ATLAS_FONT_MONO,
): string {
  const clampedSize = Math.max(MIN_CANVAS_LABEL_PX, size)
  const stack = family === 'mono' ? fontMono : fontSans
  return `${weight} ${clampedSize}px ${stack}`
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width * 0.5, height * 0.5)
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + width - r, y)
  ctx.quadraticCurveTo(x + width, y, x + width, y + r)
  ctx.lineTo(x + width, y + height - r)
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height)
  ctx.lineTo(x + r, y + height)
  ctx.quadraticCurveTo(x, y + height, x, y + height - r)
  ctx.lineTo(x, y + r)
  ctx.quadraticCurveTo(x, y, x + r, y)
  if (typeof ctx.closePath === 'function') ctx.closePath()
}

export function renderAtlasHud2D(input: RenderHud2DInput): void {
  const {
    ctx,
    dpr,
    viewportW: w,
    viewportH: h,
    plan,
    universe,
    lens,
    bodyPosCache,
    cam,
    camBasis,
    tier,
    activeSystemId,
    activePlanetId,
    hovered,
    draggingPlanet,
    searchQuery,
    morphFlash,
    timeSec,
    reducedMotion = false,
    skipClear = false,
    skipOrbitRings = false,
    orbitSegments,
    orbitSegmentCount,
    warmRgb,
    labels,
    chromePalette,
    fontSans: providedFontSans,
    fontMono: providedFontMono,
    leftSafePx: providedLeftSafePx,
  } = input

  const liveTheme = readLiveAtlasCanvasTheme(ctx.canvas ?? null)
  const chrome = chromePalette ?? liveTheme.chrome
  const fontSans = providedFontSans || liveTheme.fontSans
  const fontMono = providedFontMono || liveTheme.fontMono
  const fontLabel12 = formatCanvasFont(400, 12, 'sans', fontSans, fontMono)
  const fontLabel12_5Med = formatCanvasFont(500, 12.5, 'sans', fontSans, fontMono)
  const fontLabel13Med = formatCanvasFont(500, 13, 'sans', fontSans, fontMono)
  const fontMono12 = formatCanvasFont(400, 12, 'mono', fontSans, fontMono)
  const leftSafePx =
    typeof providedLeftSafePx === 'number' && Number.isFinite(providedLeftSafePx) && providedLeftSafePx >= 0
      ? providedLeftSafePx
      : DEFAULT_LEFT_SAFE_PX
  const rightSafePad = 14
  const clampLabelX = (rawX: number, labelW: number, minX = leftSafePx): number => {
    const maxX = Math.max(minX, w - labelW - rightSafePad)
    return clamp(rawX, minX, maxX)
  }
  // Reserve and draw against the same visible disk. At an edge, try the other side
  // before clamping: clamping the preferred position alone puts text on the planet.
  const planetCaption = (
    pr: AtlasProjectedPoint, pxR: number, tw: number, focused: boolean, minX = leftSafePx,
  ): readonly [number, number] => {
    const radius = pxR * ATLAS_PLANET_BODY_LOCAL_R
    const gap = radius + 8
    const below = pr.y + Math.max(26, radius + 21)
    const above = pr.y - radius - 12
    const centered = clampLabelX(pr.x - tw * 0.5, tw, minX)
    const top = 24
    const bottom = Math.max(top, h - 22)
    if (focused && below <= bottom) return [centered, Math.max(top, below)]
    if (focused && above >= top) return [centered, Math.min(above, bottom)]
    const sideY = clamp(pr.y + 4, top, bottom)
    if (pr.x + gap + tw <= w - rightSafePad) return [Math.max(minX, pr.x + gap), sideY]
    if (pr.x - gap - tw >= minX) return [pr.x - gap - tw, sideY]
    return [centered, clamp(below <= bottom ? below : above, top, bottom)]
  }
  // A narrow antialiased keyline keeps fine strokes legible over photospheres and
  // bright accretion disks without a backing plate or a per-label blur pass.
  const caption = (text: string, x: number, y: number, opacity = 1): void => {
    ctx.save()
    ctx.lineJoin = 'round'
    ctx.lineWidth = 2.8
    ctx.strokeStyle = formatCanvasRgba(chrome.deepVoid, 0.88 * opacity)
    ctx.strokeText(text, x, y)
    ctx.restore()
    ctx.fillText(text, x, y)
  }

  const systems = getActiveStarSystems(universe, lens)
  const qActive = searchQuery.trim().length > 0

  ctx.save()
  ctx.scale(dpr, dpr)
  if (!skipClear) {
    ctx.clearRect(0, 0, w, h)
  }

  // 0. Fallback 2D clipped 3D orbital rings (only when WebGL2 GPU orbit pass is inactive)
  if (!skipOrbitRings) {
    const segBuf = orbitSegments ?? HUD_ORBIT_FALLBACK_BUF
    const segCount =
      orbitSegments !== undefined && orbitSegmentCount !== undefined
        ? orbitSegmentCount
        : buildAtlasOrbitSegments(
            {
              viewportW: w,
              viewportH: h,
              plan,
              universe,
              lens,
              bodyPosCache,
              cam,
              camBasis,
              tier,
              activeSystemId,
              activePlanetId,
              hovered,
              warmRgb,
              chromePalette: chrome,
            },
            segBuf,
          )
    drawClippedOrbitSegments2D(ctx, segBuf, segCount)
  }

  const occupiedBoxes: Array<{ readonly x: number; readonly y: number; readonly w: number; readonly h: number }> = []
  const overlapsOccupied = (x: number, y: number, lw: number, lh: number): boolean => {
    for (const b of occupiedBoxes) {
      if (x < b.x + b.w + 6 && x + lw + 6 > b.x && y < b.y + b.h + 4 && y + lh + 4 > b.y) {
        return true
      }
    }
    return false
  }
  const canPlaceLabel = (x: number, y: number, lw: number, lh: number): boolean => {
    if (overlapsOccupied(x, y, lw, lh)) return false
    occupiedBoxes.push({ x, y, w: lw, h: lh })
    return true
  }

  // 1. Galaxy vertical altitude drop-lines (Homeworld / EVE spatial anchor, viewport-clipped)
  if (tier === 'galaxy' || cam.dist > 140) {
    const galAlpha = tier === 'galaxy' ? 1.0 : clamp((cam.dist - 140) / 140, 0, 1)
    const minX = -ATLAS_ORBIT_VIEWPORT_PAD
    const minY = -ATLAS_ORBIT_VIEWPORT_PAD
    const maxX = w + ATLAS_ORBIT_VIEWPORT_PAD
    const maxY = h + ATLAS_ORBIT_VIEWPORT_PAD

    for (const sys of systems) {
      const pTop = plan.sysProjMap.get(sys.id)
      const pFoot = project3D([sys.pos[0], 0, sys.pos[2]], camBasis, w, h)
      if (!pTop?.visible || !pFoot.visible) continue
      if (clipSegment2D(pTop.x, pTop.y, pFoot.x, pFoot.y, minX, minY, maxX, maxY, CLIP_SCRATCH)) {
        ctx.beginPath()
        ctx.moveTo(CLIP_SCRATCH.x0, CLIP_SCRATCH.y0)
        ctx.lineTo(CLIP_SCRATCH.x1, CLIP_SCRATCH.y1)
        ctx.strokeStyle = sys.isBlackHole
          ? formatCanvasRgba(warmRgb, 0.18 * galAlpha)
          : formatCanvasRgba(chrome.iceLine, 0.14 * galAlpha)
        ctx.lineWidth = 1
        ctx.setLineDash([2, 3])
        ctx.stroke()
        ctx.setLineDash([])
      }
      if (pFoot.onScreen) {
        ctx.beginPath()
        ctx.arc(pFoot.x, pFoot.y, 2.2, 0, Math.PI * 2)
        ctx.fillStyle = formatCanvasRgba(chrome.iceLine, 0.28 * galAlpha)
        ctx.fill()
      }
    }
  }

  // 2. Cross-system constellation filaments when hovering a star or morphing lens
  const bridgeSysId =
    hovered?.kind === 'system'
      ? hovered.id
      : morphFlash > 0.05
        ? activeSystemId
        : null
  if (bridgeSysId && bridgeSysId !== ATLAS_BLACKHOLE_ID && tier === 'galaxy') {
    const p0 = plan.sysProjMap.get(bridgeSysId)
    if (p0?.visible && p0.onScreen) {
      const myKeys = new Set(
        universe.activeSessions
          .filter(s => getSessionSystemId(universe, lens, s) === bridgeSysId)
          .map(s => (lens === 'partner' ? s.workspaceId : s.partnerId)),
      )
      const relatedIds = new Set<string>()
      for (const s of universe.activeSessions) {
        const sid = getSessionSystemId(universe, lens, s)
        if (sid === bridgeSysId) continue
        const otherKey = lens === 'partner' ? s.workspaceId : s.partnerId
        if (myKeys.has(otherKey)) relatedIds.add(sid)
      }
      for (const rid of relatedIds) {
        const p1 = plan.sysProjMap.get(rid)
        if (!p1?.visible || !p1.onScreen) continue
        const midX = (p0.x + p1.x) * 0.5
        const midY = (p0.y + p1.y) * 0.5 - 26
        ctx.beginPath()
        ctx.moveTo(p0.x, p0.y)
        ctx.quadraticCurveTo(midX, midY, p1.x, p1.y)
        ctx.strokeStyle = formatCanvasRgba(warmRgb, 0.24)
        ctx.lineWidth = 1.1
        ctx.setLineDash([4, 5])
        ctx.stroke()
        ctx.setLineDash([])
      }
    }
  }

  // 3. Kuiper belt caption tag in system view (orbital rings themselves rendered by GPU Pass 1.5 or Step 0)
  if (activeSystemId && tier === 'system') {
    const sys = getStarSystemById(universe, lens, activeSystemId)
    if (sys && !sys.isBlackHole) {
      const totalInSys = plan.sysSessionCounts.get(sys.id) ?? 0
      const kuiperCount = Math.max(0, totalInSys - MAX_INNER_PLANETS)
      if (kuiperCount > 0) {
        const kpPt = project3D([sys.pos[0], sys.pos[1] - 1.2, sys.pos[2] + 25.5], camBasis, w, h)
        if (kpPt.visible && kpPt.onScreen && kpPt.x >= -16 && kpPt.x <= w + 16) {
          const kTag = labels.kuiperBeltTag(kuiperCount)
          ctx.font = fontLabel12
          const kw = measureTextCached(ctx, fontLabel12, kTag)
          const kx = clampLabelX(kpPt.x - kw * 0.5, kw)
          ctx.fillStyle = formatCanvasRgba(chrome.mutedText, 0.56)
          caption(kTag, kx, kpPt.y + 4)
        }
      }
    }
  }

  // Reserve the focused planet's sphere & title label box BEFORE placing Moon labels so
  // nearby satellite labels (e.g. `image.png`) automatically clear the planet title vertically.
  let focusedPlanetLabelBox: {
    readonly x: number
    readonly y: number
    readonly w: number
    readonly h: number
  } | null = null
  if (activePlanetId) {
    const focusedItem = plan.activePlanetsProj.find(item => item.s.id === activePlanetId)
      ?? plan.archivedProj.find(item => item.s.id === activePlanetId)
    if (focusedItem) {
      const { s, pr, pxR } = focusedItem
      const bodyPad = Math.max(pxR * ATLAS_PLANET_BODY_LOCAL_R + 3, 16)
      occupiedBoxes.push({
        x: pr.x - bodyPad,
        y: pr.y - bodyPad,
        w: bodyPad * 2,
        h: bodyPad * 2,
      })
      const fLabel = s.title.length > 14 ? `${s.title.slice(0, 13)}…` : s.title
      ctx.font = fontLabel13Med
      const fTw = measureTextCached(ctx, fontLabel13Med, fLabel)
      const [fLx, fLy] = planetCaption(pr, pxR, fTw, true)
      focusedPlanetLabelBox = { x: fLx - 4, y: fLy - 13, w: fTw + 8, h: 17 }
      occupiedBoxes.push(focusedPlanetLabelBox)
    }
  }

  // 4. Level 3 collision-free moon labels (moon orbit rings rendered by GPU Pass 1.5 or Step 0)
  if (plan.activeMoonsProj.length > 0 && activePlanetId) {
    for (const item of plan.activeMoonsProj) {
      if (item.m.sessionId !== activePlanetId) continue
      occupiedBoxes.push({ x: item.pr.x - 10, y: item.pr.y - 10, w: 20, h: 20 })
    }
    for (const item of plan.activeMoonsProj) {
      if (item.m.sessionId !== activePlanetId) continue
      const { m, pr, reveal } = item
      if (pr.x < -16 || pr.x > w + 16) continue
      const isHov = hovered?.kind === 'moon' && hovered.id === m.id
      ctx.font = fontLabel12
      const shortName = m.name.length > 18 ? `${m.name.slice(0, 17)}…` : m.name
      const tw = measureTextCached(ctx, fontLabel12, shortName)
      const candidates: readonly [number, number][] = [
        [clampLabelX(pr.x + 17, tw), pr.y + 4],
        [clampLabelX(pr.x - tw - 17, tw), pr.y + 4],
        [clampLabelX(pr.x - tw * 0.5, tw), pr.y - 16],
        [clampLabelX(pr.x - tw * 0.5, tw), pr.y + 24],
        [clampLabelX(pr.x + 17, tw), pr.y - 16],
        [clampLabelX(pr.x + 17, tw), pr.y + 24],
        [clampLabelX(pr.x - tw * 0.5, tw), pr.y - 34],
        [clampLabelX(pr.x - tw * 0.5, tw), pr.y + 42],
      ]
      let placed: readonly [number, number] | null = null
      for (const [cx, rawCy] of candidates) {
        const cy = clamp(rawCy, 20, Math.max(20, h - 14))
        if (canPlaceLabel(cx, cy - 11, tw, 14)) {
          placed = [cx, cy]
          break
        }
      }
      if (isHov || placed) {
        let [lx, ly] = placed ?? candidates[0]!
        if (!placed && focusedPlanetLabelBox) {
          // Lightweight vertical nudge if even hovered fallback overlaps the focused planet title
          if (
            lx < focusedPlanetLabelBox.x + focusedPlanetLabelBox.w + 6 &&
            lx + tw + 6 > focusedPlanetLabelBox.x &&
            ly - 11 < focusedPlanetLabelBox.y + focusedPlanetLabelBox.h + 4 &&
            ly + 3 > focusedPlanetLabelBox.y
          ) {
            const aboveY = focusedPlanetLabelBox.y - 8
            const belowY = focusedPlanetLabelBox.y + focusedPlanetLabelBox.h + 15
            ly =
              pr.y < focusedPlanetLabelBox.y && aboveY >= 20
                ? aboveY
                : clamp(belowY, 20, Math.max(20, h - 14))
          }
        }
        ctx.fillStyle = isHov
          ? formatCanvasRgba(chrome.brightText, 0.96)
          : formatCanvasRgba(chrome.labelText, 0.80 * reveal)
        caption(shortName, lx, ly, isHov ? 1 : reveal)
      }
    }
  }

  // 5. Star System captions & distant micro-reticles (`✦ / ◎` distinguishing systems from skybox stars)
  for (const sys of systems) {
    const pr = plan.sysProjMap.get(sys.id)
    if (!pr?.visible || !pr.onScreen || pr.x < -16 || pr.x > w + 16) continue
    const isFocusedSys = activeSystemId === sys.id
    const isHov =
      hovered !== null &&
      hovered.id === sys.id &&
      (hovered.kind === 'system' || hovered.kind === 'blackhole')
    const count = sys.isBlackHole
      ? universe.archivedSessions.length
      : (plan.sysSessionCounts.get(sys.id) ?? 0)
    const matchCount = plan.sysMatchCounts.get(sys.id) ?? 0
    const lastPxR = plan.sysPxRadiusMap.get(sys.id) ?? 46

    if (tier === 'galaxy') {
      const label = sys.name
      const sub = sys.isBlackHole ? labels.archivedSub(count) : labels.sessionSub(count)
      ctx.font = fontLabel13Med
      const tw = measureTextCached(ctx, fontLabel13Med, label)
      const ly = pr.y + (sys.isBlackHole ? Math.max(46, lastPxR * 0.72) : 28)
      const lx = clampLabelX(pr.x - tw * 0.5, tw)
      ctx.fillStyle =
        isHov || (qActive && matchCount > 0)
          ? formatCanvasRgba(chrome.brightText, 0.98)
          : formatCanvasRgba(chrome.labelText, 0.90)
      caption(label, lx, ly)

      ctx.font = fontMono12
      const sw = measureTextCached(ctx, fontMono12, sub)
      const sx = clampLabelX(pr.x - sw * 0.5, sw)
      ctx.fillStyle = sys.isBlackHole
        ? formatCanvasRgba(warmRgb, qActive && matchCount > 0 ? 0.94 : 0.78)
        : formatCanvasRgba(chrome.mutedText, 0.72)
      caption(sub, sx, ly + 16)
    } else if (!isFocusedSys) {
      const tag = sys.isBlackHole ? `◎ ${sys.name}` : `✦ ${sys.name}`
      ctx.font = fontLabel12
      const tw = measureTextCached(ctx, fontLabel12, tag)
      const lx = clampLabelX(pr.x + 11, tw)
      const ly = pr.y + 4
      ctx.strokeStyle = isHov
        ? formatCanvasRgba(warmRgb, 0.88)
        : formatCanvasRgba(chrome.iceLine, 0.36)
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(pr.x, pr.y - 5.5)
      ctx.lineTo(pr.x + 5.5, pr.y)
      ctx.lineTo(pr.x, pr.y + 5.5)
      ctx.lineTo(pr.x - 5.5, pr.y)
      ctx.closePath()
      ctx.stroke()
      if (isHov || canPlaceLabel(lx, ly - 11, tw, 14)) {
        ctx.fillStyle = isHov
          ? formatCanvasRgba(chrome.brightText, 0.94)
          : formatCanvasRgba(chrome.mutedText, 0.66)
        caption(tag, lx, ly)
      }
    } else if (tier === 'system') {
      ctx.font = fontLabel12_5Med
      const tag = sys.isBlackHole
        ? labels.systemCenterArchived(sys.name, count)
        : labels.systemCenterSessions(sys.name, count)
      const tw = measureTextCached(ctx, fontLabel12_5Med, tag)
      const yOff = sys.isBlackHole
        ? clamp(lastPxR * 0.52, 78, Math.max(78, h - pr.y - 126))
        : input.starStyle === 'classic'
          ? 34
          : clamp(lastPxR * stellarBodyRadius(lastPxR, pr.pxPerUnit) + 26, 36, Math.max(36, h - pr.y - 62))
      const lx = clampLabelX(pr.x - tw * 0.5, tw)
      const ly = pr.y + yOff
      canPlaceLabel(lx - 6, ly - 14, tw + 12, 18)
      ctx.fillStyle = sys.isBlackHole
        ? formatCanvasRgba(warmRgb, 0.84)
        : formatCanvasRgba(chrome.labelText, 0.78)
      caption(tag, lx, ly)
    }
  }

  // 6. Active Planet labels & trigger pulse rings
  const activeAnchor = plan.draggedPlanetAnchor
  for (const item of plan.activePlanetsProj) {
    const { s, pr, pxR, matched, sysReveal, hasOpenWin } = item
    const isFocused = activePlanetId === s.id
    const isHov = hovered?.kind === 'planet' && hovered.id === s.id
    const isThisAnchored = activeAnchor !== null && activeAnchor.id === s.id
    if (isThisAnchored && activeAnchor.mode === 'capture') continue
    const hideLabelInGravity =
      isThisAnchored && activeAnchor.mode === 'drag' && activeAnchor.pullState !== 'none'
    const dragLabelFade = hideLabelInGravity ? 0.0 : 1.0

    if (s.isTrigger) {
      const tr = Math.max(10, pxR * ATLAS_PLANET_BODY_LOCAL_R + 8)
      const ang = reducedMotion ? 0.85 : timeSec * 1.4
      ctx.beginPath()
      ctx.ellipse(pr.x, pr.y, tr, tr * 0.45, -0.45, 0, Math.PI * 2)
      ctx.strokeStyle = formatCanvasRgba(warmRgb, 0.42 * sysReveal * dragLabelFade)
      ctx.lineWidth = 1
      ctx.stroke()
      const bx =
        pr.x +
        Math.cos(ang) * tr * Math.cos(-0.45) -
        Math.sin(ang) * tr * 0.45 * Math.sin(-0.45)
      const by =
        pr.y +
        Math.cos(ang) * tr * Math.sin(-0.45) +
        Math.sin(ang) * tr * 0.45 * Math.cos(-0.45)
      ctx.beginPath()
      ctx.arc(bx, by, 2.2, 0, Math.PI * 2)
      ctx.fillStyle = formatCanvasRgba(warmRgb, 0.96 * dragLabelFade)
      ctx.fill()
    }

    if (hideLabelInGravity) continue
    if (tier === 'planet' && !isFocused && !isHov && !isThisAnchored) continue
    if (!isThisAnchored && (pr.x < -16 || pr.x > w + 16 || pr.y < -16 || pr.y > h + 16)) continue

    const label = s.title.length > 14 ? `${s.title.slice(0, 13)}…` : s.title
    const planetFont = isFocused ? fontLabel13Med : fontLabel12
    ctx.font = planetFont
    const tw = measureTextCached(ctx, planetFont, label)
    const minPlanetX = hasOpenWin && !isFocused ? leftSafePx + 10 : leftSafePx
    const [lx, ly] = planetCaption(pr, pxR, tw, isFocused, minPlanetX)
    const highlighted = isFocused || isHov || isThisAnchored || (qActive && matched)
    if (highlighted || canPlaceLabel(lx, ly - 11, tw, 15)) {
      ctx.fillStyle = highlighted
        ? formatCanvasRgba(chrome.brightText, 0.96)
        : formatCanvasRgba(chrome.labelText, 0.80 * sysReveal)
      caption(label, lx, ly, highlighted ? 1 : sysReveal)
      if (hasOpenWin && !isFocused) {
        ctx.fillStyle = formatCanvasRgba(warmRgb, 0.82 * dragLabelFade)
        ctx.fillRect(lx - 8, ly - 7, 4, 4)
      }
    }
  }

  // 7. Matched/hovered Kuiper Belt labels
  for (const k of plan.kuiperLabels) {
    if (k.pr.x < -16 || k.pr.x > w + 16) continue
    const label = k.s.title.length > 16 ? `${k.s.title.slice(0, 15)}…` : k.s.title
    ctx.font = fontLabel12
    const tw = measureTextCached(ctx, fontLabel12, label)
    const lx = clampLabelX(k.pr.x + 9, tw)
    if (canPlaceLabel(lx, k.pr.y - 9, tw, 14)) {
      ctx.fillStyle = k.matched
        ? formatCanvasRgba(warmRgb, 0.95)
        : formatCanvasRgba(chrome.labelText, 0.85)
      caption(label, lx, k.pr.y + 4)
    }
  }

  // 8. Archived planets in Black Hole Star System
  for (const a of plan.archivedProj) {
    const isHov = hovered?.kind === 'planet' && hovered.id === a.s.id
    const isThisAnchored = activeAnchor !== null && activeAnchor.id === a.s.id
    const isSearchMatch = qActive && Boolean(a.matched)
    if (
      isThisAnchored &&
      (activeAnchor.mode === 'escape' ||
        (activeAnchor.mode === 'drag' && activeAnchor.pullState !== 'none'))
    ) {
      continue
    }
    if (!isThisAnchored && (a.pr.x < -16 || a.pr.x > w + 16 || a.pr.y < -16 || a.pr.y > h + 16)) continue
    const isFocused = activePlanetId === a.s.id
    const maxChars = isFocused ? 14 : 15
    const label = a.s.title.length > maxChars ? `${a.s.title.slice(0, maxChars - 1)}…` : a.s.title
    const planetFont = isFocused ? fontLabel13Med : fontLabel12
    ctx.font = planetFont
    const tw = measureTextCached(ctx, planetFont, label)
    const [lx, ly] = planetCaption(a.pr, a.pxR, tw, isFocused)
    const highlighted = isFocused || isHov || isThisAnchored || isSearchMatch
    if (highlighted || canPlaceLabel(lx, ly - 11, tw, 14)) {
      ctx.fillStyle = highlighted
        ? formatCanvasRgba(chrome.brightText, 0.96)
        : formatCanvasRgba(warmRgb, qActive ? 0.34 : 0.78)
      caption(label, lx, ly, qActive && !highlighted ? 0.34 : 1)
    }
  }

  // 9. Orbital home anchor, Black Hole escape boundary, elastic tether & tidal/escape filaments
  if (activeAnchor) {
    const {
      isArchived,
      homeX,
      homeY,
      homeVisible,
      homePxR,
      drawX,
      drawY,
      drawPxR,
      sinkX,
      sinkY,
      escapeRx,
      escapeRy,
      escapeTargetName,
      escapeTargetRgb,
      pullState,
      pullProgress,
      mode,
      captureT,
      escapeT,
    } = activeAnchor
    const homeDist = homeVisible ? Math.hypot(drawX - homeX, drawY - homeY) : 0
    const canDash = typeof ctx.setLineDash === 'function'
    const isEscaping = pullState === 'escape'
    const restoreRgb = escapeTargetRgb ?? chrome.iceLine

    // On-demand elliptical Black Hole gravity escape boundary enclosing both archived orbit rings
    if (
      isArchived &&
      mode === 'drag' &&
      escapeRx !== null &&
      escapeRy !== null &&
      escapeRx > 40 &&
      escapeRy > 40
    ) {
      // Parametric angle on the ellipse facing the dragged planet
      const ellipAng = Math.atan2(
        (drawY - sinkY) / escapeRy,
        (drawX - sinkX) / escapeRx,
      )

      ctx.beginPath()
      ctx.ellipse(sinkX, sinkY, escapeRx, escapeRy, 0, 0, Math.PI * 2)
      ctx.strokeStyle = isEscaping
        ? formatCanvasRgba(restoreRgb, 0.44)
        : formatCanvasRgba(chrome.iceLine, 0.22)
      ctx.lineWidth = isEscaping ? 1.25 : 1.05
      if (canDash) ctx.setLineDash([5, 6])
      ctx.stroke()
      if (canDash) ctx.setLineDash([])

      // Highlighted exit arc on the ellipse facing the dragged planet
      const arcSpan = isEscaping ? 0.50 : 0.34
      ctx.beginPath()
      ctx.ellipse(sinkX, sinkY, escapeRx, escapeRy, 0, ellipAng - arcSpan, ellipAng + arcSpan)
      ctx.strokeStyle = isEscaping
        ? formatCanvasRgba(restoreRgb, 0.88)
        : formatCanvasRgba(chrome.iceLine, 0.44)
      ctx.lineWidth = isEscaping ? 2.0 : 1.3
      ctx.stroke()

      // Subtle outward ripple arc once crossed into escape territory
      if (isEscaping) {
        ctx.beginPath()
        ctx.ellipse(
          sinkX,
          sinkY,
          escapeRx + 7,
          escapeRy + 7,
          0,
          ellipAng - 0.38,
          ellipAng + 0.38,
        )
        ctx.strokeStyle = formatCanvasRgba(restoreRgb, 0.36)
        ctx.lineWidth = 1.0
        ctx.stroke()
      }

      // Restrained escape guidance caption beneath the escape boundary in neutral drag state
      if (pullState === 'none' && labels.escapeHint) {
        const hint = labels.escapeHint
        ctx.font = fontLabel12
        const tw = measureTextCached(ctx, fontLabel12, hint)
        const hintY = clamp(sinkY + escapeRy + 20, 40, h - 22)
        const hintX = clampLabelX(sinkX - tw * 0.5, tw)
        ctx.fillStyle = formatCanvasRgba(chrome.mutedText, 0.72)
        ctx.fillText(hint, hintX, hintY)
      }
    }

    // Subtle dashed orbital anchor + receding tether so user sees where the planet springs back
    if ((mode === 'drag' || mode === 'return') && homeVisible && homeDist > 8) {
      const anchorR = clamp(homePxR * 0.42, 7, 16)
      const distFade = clamp((homeDist - 8) / 28, 0, 1)
      // Tether gently dissolves as Black Hole gravity takes over OR once the planet escapes the gravity well
      const tetherAlpha =
        isEscaping
          ? 0
          : distFade * (mode === 'drag' ? lerp(0.38, 0.06, pullProgress) : 0.30)
      const anchorAlpha =
        distFade * (mode === 'drag' ? (isEscaping ? 0.22 : lerp(0.56, 0.24, pullProgress)) : 0.42)
      const anchorRgb =
        pullState === 'singularity'
          ? chrome.dangerRed
          : isEscaping
            ? restoreRgb
            : chrome.iceLine

      ctx.beginPath()
      ctx.arc(homeX, homeY, anchorR, 0, Math.PI * 2)
      ctx.strokeStyle = formatCanvasRgba(anchorRgb, anchorAlpha)
      ctx.lineWidth = 1.1
      if (canDash) ctx.setLineDash([3, 3.5])
      ctx.stroke()
      if (canDash) ctx.setLineDash([])

      ctx.beginPath()
      ctx.arc(homeX, homeY, 2.0, 0, Math.PI * 2)
      ctx.fillStyle = formatCanvasRgba(anchorRgb, anchorAlpha * 1.1)
      ctx.fill()

      const ux = (drawX - homeX) / homeDist
      const uy = (drawY - homeY) / homeDist
      const startX = homeX + ux * (anchorR + 3)
      const startY = homeY + uy * (anchorR + 3)
      const endGap = Math.max(10, drawPxR * 0.46)
      if (homeDist > anchorR + endGap + 6 && tetherAlpha > 0.015) {
        const endX = drawX - ux * endGap
        const endY = drawY - uy * endGap
        ctx.beginPath()
        ctx.moveTo(startX, startY)
        ctx.lineTo(endX, endY)
        ctx.strokeStyle = formatCanvasRgba(anchorRgb, tetherAlpha)
        ctx.lineWidth = 1.0
        if (canDash) ctx.setLineDash([2.5, 4.5])
        ctx.stroke()
        if (canDash) ctx.setLineDash([])
      }
    }

    // Escape trail + floating restore capsule once archived planet crosses outside the escape ring
    if (isArchived && (isEscaping || mode === 'escape')) {
      const dxOut = drawX - sinkX
      const dyOut = drawY - sinkY
      const distOut = Math.hypot(dxOut, dyOut)
      if (distOut > 24) {
        const ux = dxOut / distOut
        const uy = dyOut / distOut
        let tailBaseR = Math.max(24, distOut - 86)
        if (mode === 'escape') {
          tailBaseR = Math.max(24, distOut - 132)
        } else if (escapeRx !== null && escapeRy !== null) {
          const crossNorm = Math.hypot(dxOut / escapeRx, dyOut / escapeRy)
          const boundaryDist = crossNorm > 1e-3 ? distOut / crossNorm : distOut - 72
          tailBaseR = Math.max(24, boundaryDist - 14)
        }
        const tailX = sinkX + ux * tailBaseR
        const tailY = sinkY + uy * tailBaseR
        const trailFade = mode === 'escape' ? clamp(1 - escapeT * 0.85, 0.08, 1) : 1.0
        const trailGrad = ctx.createLinearGradient(drawX, drawY, tailX, tailY)
        trailGrad.addColorStop(0, formatCanvasRgba(restoreRgb, 0.86 * trailFade))
        trailGrad.addColorStop(0.55, formatCanvasRgba(restoreRgb, 0.36 * trailFade))
        trailGrad.addColorStop(1, formatCanvasRgba(restoreRgb, 0.0))
        ctx.beginPath()
        ctx.moveTo(drawX, drawY)
        ctx.lineTo(tailX, tailY)
        ctx.strokeStyle = trailGrad
        ctx.lineWidth = mode === 'escape' ? 2.4 : 1.8
        ctx.stroke()
      }

      if (mode === 'drag') {
        const restoreText =
          escapeTargetName && labels.releaseRestore
            ? labels.releaseRestore(escapeTargetName)
            : labels.releaseRestoreFallback
        if (restoreText) {
          ctx.font = fontLabel12
          const tw = measureTextCached(ctx, fontLabel12, restoreText)
          const padX = 10
          const dotGap = 11
          const pillW = tw + padX * 2 + dotGap
          const pillH = 25
          const preferAbove = drawY - drawPxR * 0.56 - pillH - 12 > 54
          const pillY = preferAbove
            ? drawY - drawPxR * 0.56 - pillH - 12
            : Math.min(h - pillH - 14, drawY + drawPxR * 0.56 + 12)
          const pillX = clampLabelX(drawX - pillW * 0.5, pillW)

          drawRoundedRectPath(ctx, pillX, pillY, pillW, pillH, pillH * 0.5)
          ctx.fillStyle = formatCanvasRgba(chrome.deepVoid, 0.86)
          ctx.fill()
          ctx.strokeStyle = formatCanvasRgba(restoreRgb, 0.62)
          ctx.lineWidth = 1
          ctx.stroke()

          ctx.beginPath()
          ctx.arc(pillX + padX + 3, pillY + pillH * 0.5, 3, 0, Math.PI * 2)
          ctx.fillStyle = formatCanvasRgba(restoreRgb, 0.96)
          ctx.fill()

          ctx.fillStyle = formatCanvasRgba(chrome.brightText, 0.96)
          ctx.fillText(restoreText, pillX + padX + dotGap, pillY + 17)
        }
      }
    }

    // Curved dual-strand tidal accretion stream when pulled into horizon/singularity or plunging on archive
    const isDanger = pullState === 'singularity'
    const isPull = pullState === 'horizon' || isDanger || mode === 'capture'
    if (isPull) {
      const fadeCapture = mode === 'capture' ? clamp(1 - captureT * 0.85, 0.1, 1) : 1.0
      const dxS = sinkX - drawX
      const dyS = sinkY - drawY
      const distS = Math.hypot(dxS, dyS)
      if (distS > 8) {
        const strandRgb = isDanger ? chrome.dangerRed : warmRgb
        const mx1 = (drawX + sinkX) * 0.5 + dyS * 0.18
        const my1 = (drawY + sinkY) * 0.5 - dxS * 0.18
        const grad1 = ctx.createLinearGradient(drawX, drawY, sinkX, sinkY)
        grad1.addColorStop(0, formatCanvasRgba(strandRgb, (isDanger ? 0.92 : 0.88) * fadeCapture))
        grad1.addColorStop(0.58, formatCanvasRgba(strandRgb, (isDanger ? 0.54 : 0.46) * fadeCapture))
        grad1.addColorStop(1, formatCanvasRgba(chrome.deepVoid, 0.05))
        ctx.beginPath()
        ctx.moveTo(drawX, drawY)
        ctx.quadraticCurveTo(mx1, my1, sinkX, sinkY)
        ctx.strokeStyle = grad1
        ctx.lineWidth = isDanger ? 2.4 : 1.85
        ctx.stroke()

        // Secondary delicate tidal filament curving gently on the opposing flank
        const mx2 = (drawX + sinkX) * 0.5 - dyS * 0.12
        const my2 = (drawY + sinkY) * 0.5 + dxS * 0.12
        const grad2 = ctx.createLinearGradient(drawX, drawY, sinkX, sinkY)
        grad2.addColorStop(0, formatCanvasRgba(strandRgb, (isDanger ? 0.50 : 0.44) * fadeCapture))
        grad2.addColorStop(1, formatCanvasRgba(chrome.deepVoid, 0.02))
        ctx.beginPath()
        ctx.moveTo(drawX, drawY)
        ctx.quadraticCurveTo(mx2, my2, sinkX, sinkY)
        ctx.strokeStyle = grad2
        ctx.lineWidth = 1.1
        ctx.stroke()
      }

      // Inside Black Hole star system OR dragging a workspace/partner/lounge star onto the central galaxy Black Hole,
      // surface a crisp action capsule beneath the Black Hole horizon/singularity.
      if (mode === 'drag' && isStarDragKind(activeAnchor.dragKind) && activeAnchor.useCentralBh) {
        const isProtectedStar = Boolean(activeAnchor.protectedFromDelete)
        const starDanger = isDanger && !isProtectedStar
        const starHint =
          activeAnchor.dragKind === 'workspace-star'
            ? isDanger
              ? labels.workspaceReleaseDelete
              : labels.workspaceReleaseArchive
            : activeAnchor.dragKind === 'lounge-star'
              ? isDanger
                ? labels.loungeReleaseDelete
                : labels.loungeReleaseArchive
              : isDanger
                ? isProtectedStar
                  ? labels.partnerProtectedReleaseDelete
                  : labels.partnerReleaseDelete
                : labels.partnerReleaseArchive
        if (starHint) {
          ctx.font = fontLabel12
          const tw = measureTextCached(ctx, fontLabel12, starHint)
          const padX = 11
          const pillW = tw + padX * 2
          const pillH = 25
          const bhR = plan.sysPxRadiusMap.get(ATLAS_BLACKHOLE_ID) ?? 110
          const pillY = clamp(sinkY + clamp(bhR * 0.62, 54, 114), 56, h - pillH - 18)
          const pillX = clampLabelX(sinkX - pillW * 0.5, pillW)
          const borderRgb = starDanger ? chrome.dangerRed : warmRgb

          drawRoundedRectPath(ctx, pillX, pillY, pillW, pillH, pillH * 0.5)
          ctx.fillStyle = formatCanvasRgba(chrome.deepVoid, 0.88)
          ctx.fill()
          ctx.strokeStyle = formatCanvasRgba(borderRgb, 0.68)
          ctx.lineWidth = 1
          ctx.stroke()

          ctx.fillStyle = formatCanvasRgba(
            starDanger ? chrome.dangerRed : chrome.brightText,
            0.96,
          )
          ctx.fillText(starHint, pillX + padX, pillY + 17)
        }
      } else if (
        activeSystemId === ATLAS_BLACKHOLE_ID &&
        mode === 'drag' &&
        isDanger &&
        labels.releaseDelete
      ) {
        const hint = labels.releaseDelete
        ctx.font = fontLabel12
        const tw = measureTextCached(ctx, fontLabel12, hint)
        const hx = clampLabelX(sinkX - tw * 0.5, tw)
        ctx.fillStyle = formatCanvasRgba(chrome.dangerRed, 0.92)
        ctx.fillText(hint, hx, sinkY + clamp((plan.sysPxRadiusMap.get(ATLAS_BLACKHOLE_ID) ?? 140) * 0.44, 58, 102))
      }
    }
  } else if (draggingPlanet) {
    // Fallback when `renderAtlasHud2D` is invoked standalone with an older/minimal plan
    const dragX = draggingPlanet.screenX + (draggingPlanet.offsetX ?? 0)
    const dragY = draggingPlanet.screenY + (draggingPlanet.offsetY ?? 0)
    const pullRes = resolvePlanetDragPullState({
      dragX,
      dragY,
      activeSystemId,
      viewportW: w,
      viewportH: h,
      bhScreenPos: plan.sysProjMap.get(ATLAS_BLACKHOLE_ID),
      bhPxR: plan.sysPxRadiusMap.get(ATLAS_BLACKHOLE_ID),
      isArchived: draggingPlanet.isArchived,
      dragKind: draggingPlanet.dragKind ?? 'planet',
    })
    const isDanger = pullRes.pullState === 'singularity'
    if (pullRes.pullState === 'horizon' || isDanger) {
      const mx = (dragX + pullRes.sinkX) * 0.5 + (pullRes.sinkY - dragY) * 0.14
      const my = (dragY + pullRes.sinkY) * 0.5 - (pullRes.sinkX - dragX) * 0.14
      const grad = ctx.createLinearGradient(
        dragX,
        dragY,
        pullRes.sinkX,
        pullRes.sinkY,
      )
      grad.addColorStop(
        0,
        isDanger
          ? formatCanvasRgba(chrome.dangerRed, 0.86)
          : formatCanvasRgba(warmRgb, 0.78),
      )
      grad.addColorStop(1, formatCanvasRgba(chrome.deepVoid, 0.05))
      ctx.beginPath()
      ctx.moveTo(dragX, dragY)
      ctx.quadraticCurveTo(mx, my, pullRes.sinkX, pullRes.sinkY)
      ctx.strokeStyle = grad
      ctx.lineWidth = isDanger ? 2.2 : 1.65
      ctx.stroke()
    }
  }

  ctx.restore()
}
