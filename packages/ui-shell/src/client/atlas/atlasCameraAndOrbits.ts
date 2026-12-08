import {
  ATLAS_BLACKHOLE_ID,
  buildSessionOrbitMoons,
  getActiveStarSystems,
  getSessionSystemId,
  getStarSystemById,
  matchesAtlasSearch,
} from './atlasDataAdapter.js'
import {
  ATLAS_CHROME_RGB,
  BH_BASIS,
  BH_NORMAL,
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
  len3,
  lerp,
  normalize3,
  orbitBasis,
  orbitPoint,
  scale3,
  seededRand,
  sub3,
} from './atlasMath.js'
import type {
  AtlasBodyOrbitState,
  AtlasCameraBasis,
  AtlasCameraState,
  AtlasDraggingPlanetState,
  AtlasHitTarget,
  AtlasLens,
  AtlasProjectedPoint,
  AtlasRgb01,
  AtlasSessionNode,
  AtlasStarSystem,
  AtlasTier,
  AtlasUniverseModel,
  AtlasVec3,
} from './atlasTypes.js'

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
}

export const ATLAS_BH_QUAD_RS = 14.8
export const ATLAS_BH_DISK_OUTER_RS = 11.0
export const ATLAS_BH_SYSTEM_RS = 0.80
export const ATLAS_BH_GALAXY_RS = 1.32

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
  readonly nScreen: readonly [number, number]
  readonly diskTilt: number
  readonly diskSign: number
  readonly hover: number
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

export interface AtlasSceneFramePlan {
  readonly drawList: AtlasDrawItem[]
  readonly dustInstances: AtlasDustInstance[]
  readonly hitTargets: AtlasHitTarget[]
  readonly sysProjMap: ReadonlyMap<string, AtlasProjectedPoint>
  readonly sysPxRadiusMap: ReadonlyMap<string, number>
  readonly sysSessionCounts: ReadonlyMap<string, number>
  readonly sysMatchCounts: ReadonlyMap<string, number>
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
  }[]
}

export interface AtlasHudLabels {
  readonly archivedSub: (count: number) => string
  readonly sessionSub: (count: number) => string
  readonly systemCenterArchived: (name: string, count: number) => string
  readonly systemCenterSessions: (name: string, count: number) => string
  readonly kuiperBeltTag: (count: number) => string
  readonly clusterName: (count: number) => { readonly name: string; readonly detail: string }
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
    if (qActive && matchesAtlasSearch(s, searchQuery)) {
      matchedSessionIds!.add(s.id)
      sysMatchCounts.set(sid, (sysMatchCounts.get(sid) ?? 0) + 1)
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
  readonly activePlanetId: string | null
  readonly hasOpenWindow: boolean
  readonly hoveredKind: AtlasHitTarget['kind'] | null
  readonly inspectingMoon: boolean
  readonly draggingPlanet: AtlasDraggingPlanetState | null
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
      const followEase = 1 - Math.exp(-dt * 4.5)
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

  const pullTarget =
    input.draggingPlanet?.pullState === 'horizon'
      ? 0.85
      : input.draggingPlanet?.pullState === 'singularity'
        ? 1.0
        : 0.0
  const dangerTarget = input.draggingPlanet?.pullState === 'singularity' ? 1.0 : 0.0
  state.bhPull = lerp(state.bhPull, pullTarget, ease)
  state.bhDanger = lerp(state.bhDanger, dangerTarget, ease)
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
  } = input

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

  // 1. Star Systems & Black Hole
  for (const sys of systems) {
    const distCam = len3(sub3(camBasis.camPos, sys.pos))
    sysDistMap.set(sys.id, distCam)
    const pr = project3D(sys.pos, camBasis, viewportW, viewportH)
    sysProjMap.set(sys.id, pr)
    if (!pr.visible) continue
    if (!sys.isBlackHole && !pr.onScreen) continue

    const isFocusedSys = activeSystemId === sys.id
    const count = sys.isBlackHole
      ? universe.archivedSessions.length
      : (sysSessionCounts.get(sys.id) ?? 0)
    const matchCount = sysMatchCounts.get(sys.id) ?? 0
    const isHovered =
      hovered?.kind === (sys.isBlackHole ? 'blackhole' : 'system') && hovered.id === sys.id
    const isDistant = !isFocusedSys && tier !== 'galaxy'

    if (sys.isBlackHole) {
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
        hover: isHovered ? 1.0 : 0.0,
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
    } else {
      const countBoost = 1 + Math.min(0.45, Math.log10(count + 1) * 0.18)
      const worldR = isFocusedSys ? 4.4 : isDistant ? 2.6 : 9.8 * countBoost
      const pxR = isDistant
        ? clamp(worldR * pr.pxPerUnit, 9, 18)
        : clamp(worldR * pr.pxPerUnit, isFocusedSys ? 34 : 18, isFocusedSys ? 136 : 64)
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
      drawList.push({
        kind: 'body',
        mode: 0,
        vz: pr.vz,
        ndcX: pr.ndcX,
        ndcY: pr.ndcY,
        pxR,
        col,
        accent: warmRgb,
        lightDir: [0, 0, 1],
        alpha,
        pulse,
        flags: sys.isLounge ? 1.5 : 0.0,
      })
      hitTargets.push({
        kind: 'system',
        id: sys.id,
        x: pr.x,
        y: pr.y,
        r: isDistant ? 15 : clamp(pxR * 0.44, 15, 40),
        vz: pr.vz,
        data: sys,
        count,
        matchCount,
        distCam,
        isDistant,
      })
    }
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

    const sysDist = sysDistMap.get(sys.id) ?? len3(sub3(camBasis.camPos, sys.pos))
    const sysReveal = isInActiveSys ? 1.0 : clamp((128 - sysDist) / 68, 0, 1)
    if (sysReveal <= 0.02 && !(qActive && matched)) continue

    const pr = project3D([c.x, c.y, c.z], camBasis, viewportW, viewportH)
    if (!pr.visible || !pr.onScreen) continue

    const colRgb = cssColorToRgb01(s.partnerColor)

    if (c.ringType === 'kuiper') {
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
      const isSel = activePlanetId === s.id || hoveredDrawerId === s.id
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
      if (activePlanetId !== s.id) continue
    }

    const starDirWorld = normalize3(sub3(sys.pos, [c.x, c.y, c.z]))
    const lightView: AtlasVec3 = [
      dot3(starDirWorld, camBasis.camRight),
      dot3(starDirWorld, camBasis.camUp),
      clamp(-dot3(starDirWorld, camBasis.camFwd) * 0.6 + 0.55, 0.15, 0.95),
    ]
    const isFocusedPlanet = activePlanetId === s.id
    const isHov = hovered?.kind === 'planet' && hovered.id === s.id
    const isDrawerHov = hoveredDrawerId === s.id
    const hasOpenWin = openWindowSessionIds.has(s.id)
    const pulse =
      (s.streaming ? (reducedMotion ? 0.65 : 0.55 + 0.45 * Math.sin(timeSec * 3.1)) : 0) +
      (isHov || isDrawerHov || isFocusedPlanet ? 0.72 : 0) +
      (qActive && matched ? 0.85 : 0)
    const dim = qActive && !matched ? 0.22 : 1.0

    const worldRadius = c.size * (isFocusedPlanet ? 1.18 : 1.0)
    const pxR = clamp(worldRadius * 2.38 * pr.pxPerUnit, 11, isFocusedPlanet ? 112 : 44)
    drawList.push({
      kind: 'body',
      mode: 1,
      vz: pr.vz,
      ndcX: pr.ndcX,
      ndcY: pr.ndcY,
      pxR,
      col: colRgb,
      accent: warmRgb,
      lightDir: lightView,
      alpha: sysReveal * dim,
      pulse,
      flags: s.pinned || hasOpenWin ? 0.6 : 0.0,
    })
    hitTargets.push({
      kind: 'planet',
      id: s.id,
      x: pr.x,
      y: pr.y,
      r: clamp(pxR * 0.44, 11, 46),
      vz: pr.vz,
      data: s,
      isKuiper: false,
      isArchived: false,
    })
    activePlanetsProj.push({ s, c, pr, pxR, matched, sysReveal, hasOpenWin })

    if (isFocusedPlanet || (isInActiveSys && pr.vz < 18)) {
      const moonReveal = isFocusedPlanet ? 1.0 : clamp((18 - pr.vz) / 8, 0, 1)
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
  const archivedProj: Array<{
    readonly s: AtlasSessionNode
    readonly c: AtlasBodyOrbitState
    readonly pr: AtlasProjectedPoint
    readonly pxR: number
  }> = []

  if (bhReveal > 0.02) {
    for (const s of universe.archivedSessions) {
      const c = bodyPosCache.get(s.id)
      if (!c) continue
      const pr = project3D([c.x, c.y, c.z], camBasis, viewportW, viewportH)
      if (!pr.visible || !pr.onScreen) continue
      const colRgb = cssColorToRgb01(s.partnerColor)
      const isSel = activePlanetId === s.id
      const isHov = hovered?.kind === 'planet' && hovered.id === s.id
      const pxR = clamp(c.size * 2.2 * pr.pxPerUnit, 10, isSel ? 76 : 34)
      drawList.push({
        kind: 'body',
        mode: 1,
        vz: pr.vz,
        ndcX: pr.ndcX,
        ndcY: pr.ndcY,
        pxR,
        col: [colRgb[0] * 0.72 + 0.14, colRgb[1] * 0.74 + 0.14, colRgb[2] * 0.78 + 0.14],
        accent: warmRgb,
        lightDir: [-0.35, 0.35, 0.85],
        alpha: bhReveal * 0.9,
        pulse: isHov || isSel ? 0.85 : 0.1,
        flags: 0.0,
      })
      hitTargets.push({
        kind: 'planet',
        id: s.id,
        x: pr.x,
        y: pr.y,
        r: clamp(pxR * 0.48, 12, 38),
        vz: pr.vz,
        data: s,
        isKuiper: false,
        isArchived: true,
      })
      archivedProj.push({ s, c, pr, pxR })
    }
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
  } = input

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
        ATLAS_CHROME_RGB.iceLine,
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
          isInner ? warmRgb : ATLAS_CHROME_RGB.iceLine,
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
          ATLAS_CHROME_RGB.iceLine,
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
          m.isCluster ? ATLAS_CHROME_RGB.iceLine : warmRgb,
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

function formatCanvasFont(
  weight: number,
  size: number,
  family: 'sans' | 'mono' = 'sans',
): string {
  const stack =
    family === 'mono'
      ? '"JetBrains Mono", Inter, sans-serif'
      : 'Inter, system-ui, sans-serif'
  return `${weight} ${size}px ${stack}`
}

const FONT_LABEL_11 = formatCanvasFont(400, 11, 'sans')
const FONT_LABEL_10_5 = formatCanvasFont(400, 10.5, 'sans')
const FONT_LABEL_11_5 = formatCanvasFont(400, 11.5, 'sans')
const FONT_LABEL_12_5_MED = formatCanvasFont(500, 12.5, 'sans')
const FONT_LABEL_13_MED = formatCanvasFont(500, 13, 'sans')
const FONT_MONO_11 = formatCanvasFont(400, 11, 'mono')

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
  } = input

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
            },
            segBuf,
          )
    drawClippedOrbitSegments2D(ctx, segBuf, segCount)
  }

  const occupiedBoxes: Array<{ readonly x: number; readonly y: number; readonly w: number; readonly h: number }> = []
  const canPlaceLabel = (x: number, y: number, lw: number, lh: number): boolean => {
    for (const b of occupiedBoxes) {
      if (x < b.x + b.w + 6 && x + lw + 6 > b.x && y < b.y + b.h + 4 && y + lh + 4 > b.y) {
        return false
      }
    }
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
          : formatCanvasRgba(ATLAS_CHROME_RGB.iceLine, 0.14 * galAlpha)
        ctx.lineWidth = 1
        ctx.setLineDash([2, 3])
        ctx.stroke()
        ctx.setLineDash([])
      }
      if (pFoot.onScreen) {
        ctx.beginPath()
        ctx.arc(pFoot.x, pFoot.y, 2.2, 0, Math.PI * 2)
        ctx.fillStyle = formatCanvasRgba(ATLAS_CHROME_RGB.iceLine, 0.28 * galAlpha)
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
        if (kpPt.visible && kpPt.onScreen) {
          const kTag = labels.kuiperBeltTag(kuiperCount)
          ctx.font = FONT_LABEL_11
          const kw = measureTextCached(ctx, FONT_LABEL_11, kTag)
          ctx.fillStyle = formatCanvasRgba(ATLAS_CHROME_RGB.mutedText, 0.56)
          ctx.fillText(kTag, kpPt.x - kw * 0.5, kpPt.y + 4)
        }
      }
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
      const isHov = hovered?.kind === 'moon' && hovered.id === m.id
      ctx.font = FONT_LABEL_11
      const shortName = m.name.length > 18 ? `${m.name.slice(0, 17)}…` : m.name
      const tw = measureTextCached(ctx, FONT_LABEL_11, shortName)
      const candidates: readonly [number, number][] = [
        [pr.x + 17, pr.y + 4],
        [pr.x - tw - 17, pr.y + 4],
        [pr.x - tw * 0.5, pr.y - 16],
        [pr.x - tw * 0.5, pr.y + 24],
      ]
      let placed: readonly [number, number] | null = null
      for (const [cx, cy] of candidates) {
        if (canPlaceLabel(cx, cy - 10, tw, 13)) {
          placed = [cx, cy]
          break
        }
      }
      if (isHov || placed) {
        const [lx, ly] = placed ?? candidates[0]!
        ctx.fillStyle = isHov
          ? formatCanvasRgba(ATLAS_CHROME_RGB.brightText, 0.96)
          : formatCanvasRgba(ATLAS_CHROME_RGB.labelText, 0.78 * reveal)
        ctx.fillText(shortName, lx, ly)
      }
    }
  }

  // 5. Star System captions & distant micro-reticles (`✦ / ◎` distinguishing systems from skybox stars)
  for (const sys of systems) {
    const pr = plan.sysProjMap.get(sys.id)
    if (!pr?.visible || !pr.onScreen) continue
    const isFocusedSys = activeSystemId === sys.id
    const isHov =
      hovered !== null &&
      hovered.id === sys.id &&
      (hovered.kind === 'system' || hovered.kind === 'blackhole')
    const count = sys.isBlackHole
      ? universe.archivedSessions.length
      : (plan.sysSessionCounts.get(sys.id) ?? 0)
    const lastPxR = plan.sysPxRadiusMap.get(sys.id) ?? 46

    if (tier === 'galaxy') {
      const label = sys.name
      const sub = sys.isBlackHole ? labels.archivedSub(count) : labels.sessionSub(count)
      ctx.font = FONT_LABEL_13_MED
      const tw = measureTextCached(ctx, FONT_LABEL_13_MED, label)
      const ly = pr.y + (sys.isBlackHole ? Math.max(46, lastPxR * 0.72) : 28)
      const lx = pr.x - tw * 0.5
      ctx.fillStyle = isHov
        ? formatCanvasRgba(ATLAS_CHROME_RGB.brightText, 0.98)
        : formatCanvasRgba(ATLAS_CHROME_RGB.labelText, 0.90)
      ctx.fillText(label, lx, ly)

      ctx.font = FONT_MONO_11
      const sw = measureTextCached(ctx, FONT_MONO_11, sub)
      ctx.fillStyle = sys.isBlackHole
        ? formatCanvasRgba(warmRgb, 0.76)
        : formatCanvasRgba(ATLAS_CHROME_RGB.mutedText, 0.68)
      ctx.fillText(sub, pr.x - sw * 0.5, ly + 15)
    } else if (!isFocusedSys) {
      const tag = sys.isBlackHole ? `◎ ${sys.name}` : `✦ ${sys.name}`
      ctx.font = FONT_LABEL_10_5
      const tw = measureTextCached(ctx, FONT_LABEL_10_5, tag)
      const lx = pr.x + 11
      const ly = pr.y + 3
      ctx.strokeStyle = isHov
        ? formatCanvasRgba(warmRgb, 0.88)
        : formatCanvasRgba(ATLAS_CHROME_RGB.iceLine, 0.36)
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(pr.x, pr.y - 5.5)
      ctx.lineTo(pr.x + 5.5, pr.y)
      ctx.lineTo(pr.x, pr.y + 5.5)
      ctx.lineTo(pr.x - 5.5, pr.y)
      ctx.closePath()
      ctx.stroke()
      if (isHov || canPlaceLabel(lx, ly - 10, tw, 12)) {
        ctx.fillStyle = isHov
          ? formatCanvasRgba(ATLAS_CHROME_RGB.brightText, 0.94)
          : formatCanvasRgba(ATLAS_CHROME_RGB.mutedText, 0.62)
        ctx.fillText(tag, lx, ly)
      }
    } else if (tier === 'system') {
      ctx.font = FONT_LABEL_12_5_MED
      const tag = sys.isBlackHole
        ? labels.systemCenterArchived(sys.name, count)
        : labels.systemCenterSessions(sys.name, count)
      const tw = measureTextCached(ctx, FONT_LABEL_12_5_MED, tag)
      const yOff = sys.isBlackHole ? clamp(lastPxR * 0.54, 78, 148) : 34
      const lx = pr.x - tw * 0.5
      const ly = pr.y + yOff
      canPlaceLabel(lx - 6, ly - 14, tw + 12, 18)
      ctx.fillStyle = sys.isBlackHole
        ? formatCanvasRgba(warmRgb, 0.84)
        : formatCanvasRgba(ATLAS_CHROME_RGB.labelText, 0.78)
      ctx.fillText(tag, lx, ly)
    }
  }

  // 6. Active Planet labels & trigger pulse rings
  for (const item of plan.activePlanetsProj) {
    const { s, pr, pxR, matched, sysReveal, hasOpenWin } = item
    const isFocused = activePlanetId === s.id
    const isHov = hovered?.kind === 'planet' && hovered.id === s.id

    if (s.isTrigger) {
      const tr = clamp(pxR * 0.62, 10, 26)
      const ang = reducedMotion ? 0.85 : timeSec * 1.4
      ctx.beginPath()
      ctx.ellipse(pr.x, pr.y, tr, tr * 0.45, -0.45, 0, Math.PI * 2)
      ctx.strokeStyle = formatCanvasRgba(warmRgb, 0.42 * sysReveal)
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
      ctx.fillStyle = formatCanvasRgba(warmRgb, 0.96)
      ctx.fill()
    }

    if (tier === 'planet' && !isFocused && !isHov) continue

    const label = s.title.length > 14 ? `${s.title.slice(0, 13)}…` : s.title
    const planetFont = isFocused ? FONT_LABEL_13_MED : FONT_LABEL_11_5
    ctx.font = planetFont
    const tw = measureTextCached(ctx, planetFont, label)
    const lx = isFocused ? pr.x - tw * 0.5 : pr.x + clamp(pxR * 0.48, 10, 22)
    const ly = isFocused ? pr.y + clamp(pxR * 0.56, 26, 58) : pr.y + 4
    if (isFocused || isHov || (qActive && matched) || canPlaceLabel(lx, ly - 11, tw, 14)) {
      ctx.fillStyle =
        isFocused || isHov || (qActive && matched)
          ? formatCanvasRgba(ATLAS_CHROME_RGB.brightText, 0.96)
          : formatCanvasRgba(ATLAS_CHROME_RGB.labelText, 0.78 * sysReveal)
      ctx.fillText(label, lx, ly)
      if (hasOpenWin && !isFocused) {
        ctx.fillStyle = formatCanvasRgba(warmRgb, 0.82)
        ctx.fillRect(lx - 8, ly - 7, 4, 4)
      }
    }
  }

  // 7. Matched/hovered Kuiper Belt labels
  for (const k of plan.kuiperLabels) {
    const label = k.s.title.length > 16 ? `${k.s.title.slice(0, 15)}…` : k.s.title
    ctx.font = FONT_LABEL_11
    const tw = measureTextCached(ctx, FONT_LABEL_11, label)
    if (canPlaceLabel(k.pr.x + 9, k.pr.y - 8, tw, 13)) {
      ctx.fillStyle = k.matched
        ? formatCanvasRgba(warmRgb, 0.95)
        : formatCanvasRgba(ATLAS_CHROME_RGB.labelText, 0.85)
      ctx.fillText(label, k.pr.x + 9, k.pr.y + 3)
    }
  }

  // 8. Archived planets in Black Hole Star System
  for (const a of plan.archivedProj) {
    const isHov = hovered?.kind === 'planet' && hovered.id === a.s.id
    const label = a.s.title.length > 15 ? `${a.s.title.slice(0, 14)}…` : a.s.title
    ctx.font = FONT_LABEL_11_5
    const tw = measureTextCached(ctx, FONT_LABEL_11_5, label)
    const lx = a.pr.x + 12
    const ly = a.pr.y + 4
    if (isHov || canPlaceLabel(lx, ly - 10, tw, 13)) {
      ctx.fillStyle = isHov
        ? formatCanvasRgba(ATLAS_CHROME_RGB.brightText, 0.96)
        : formatCanvasRgba(warmRgb, 0.78)
      ctx.fillText(label, lx, ly)
    }
  }

  // 9. Gravitational filament when dragging a planet toward archive/delete
  if (draggingPlanet) {
    const inBhSys = activeSystemId === ATLAS_BLACKHOLE_ID
    const bhPr = plan.sysProjMap.get(ATLAS_BLACKHOLE_ID)
    const sinkX = inBhSys && bhPr?.visible ? bhPr.x : w - 36
    const sinkY = inBhSys && bhPr?.visible ? bhPr.y : h - 36
    const isDanger = draggingPlanet.pullState === 'singularity'
    const isPull = draggingPlanet.pullState === 'horizon' || isDanger

    if (isPull) {
      const mx = (draggingPlanet.screenX + sinkX) * 0.5 + (sinkY - draggingPlanet.screenY) * 0.12
      const my = (draggingPlanet.screenY + sinkY) * 0.5 - (sinkX - draggingPlanet.screenX) * 0.12
      const grad = ctx.createLinearGradient(
        draggingPlanet.screenX,
        draggingPlanet.screenY,
        sinkX,
        sinkY,
      )
      grad.addColorStop(
        0,
        isDanger
          ? formatCanvasRgba(ATLAS_CHROME_RGB.dangerRed, 0.88)
          : formatCanvasRgba(warmRgb, 0.85),
      )
      grad.addColorStop(1, formatCanvasRgba(ATLAS_CHROME_RGB.deepVoid, 0.08))
      ctx.beginPath()
      ctx.moveTo(draggingPlanet.screenX, draggingPlanet.screenY)
      ctx.quadraticCurveTo(mx, my, sinkX, sinkY)
      ctx.strokeStyle = grad
      ctx.lineWidth = isDanger ? 2.6 : 1.9
      ctx.stroke()
    }
    ctx.beginPath()
    ctx.arc(draggingPlanet.screenX, draggingPlanet.screenY, 8, 0, Math.PI * 2)
    ctx.fillStyle = isDanger
      ? formatCanvasRgba(ATLAS_CHROME_RGB.dangerRed, 0.92)
      : formatCanvasRgba(warmRgb, 0.94)
    ctx.fill()
  }

  ctx.restore()
}
