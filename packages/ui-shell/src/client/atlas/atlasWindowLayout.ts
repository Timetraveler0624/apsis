import type { StorageLike } from '../shell/layout-store.js'
import { clamp } from './atlasMath.js'
import type {
  AtlasFloatingWindowState,
  AtlasLens,
  AtlasStarStyle,
  AtlasTileSnapshot,
  AtlasWindowGeometry,
  AtlasWindowSize,
  AtlasWindowsLayoutState,
} from './atlasTypes.js'

export const ATLAS_MAX_OPEN_WINDOWS = 6
export const ATLAS_MIN_WINDOW_W = 320
export const ATLAS_MIN_WINDOW_H = 280
export const ATLAS_MAX_PERSISTED_WINDOW_DIM = 4096
export const ATLAS_DEFAULT_WIN_TOP_Y = 66
export const ATLAS_DEFAULT_WIN_BOTTOM_GAP = 64
export const ATLAS_WINDOW_BOTTOM_SAFE_PX = 64
export const ATLAS_DEFAULT_WIN_RIGHT_GAP = 16
export const ATLAS_DEFAULT_WIN_WIDTH_RATIO = 0.30
export const ATLAS_DEFAULT_WIN_MAX_W = 840
export const ATLAS_DEFAULT_WIN_MAX_H = 920
export const ATLAS_Z_BASE = 10
export const ATLAS_Z_REBASE_THRESHOLD = 160
export const ATLAS_PERSIST_STORAGE_KEY = 'apsis.ui-shell.atlas3d.v1'
export const ATLAS_TAB_WINDOWS_STORAGE_KEY = 'apsis.ui-shell.atlas3d.windows.v1'

export interface AtlasPersistedPreferences {
  readonly version: 1
  readonly lens: AtlasLens
  readonly kuiperDepth: number
  readonly starStyle?: AtlasStarStyle
  readonly preferredWindowSize?: AtlasWindowSize | null
  readonly windows: readonly AtlasFloatingWindowState[]
  readonly focusedWindowId?: string | null
  readonly focusedSessionId: string | null
  readonly zCounter: number
  readonly isTiled: boolean
  readonly preTileSnapshot: AtlasTileSnapshot | null
}

function normalizeAtlasWindowSize(raw: unknown): AtlasWindowSize | null {
  if (!raw || typeof raw !== 'object') return null
  const candidate = raw as { readonly w?: unknown; readonly h?: unknown }
  if (
    typeof candidate.w !== 'number' ||
    !Number.isFinite(candidate.w) ||
    candidate.w <= 0 ||
    typeof candidate.h !== 'number' ||
    !Number.isFinite(candidate.h) ||
    candidate.h <= 0
  ) {
    return null
  }
  return {
    w: clamp(Math.round(candidate.w), ATLAS_MIN_WINDOW_W, ATLAS_MAX_PERSISTED_WINDOW_DIM),
    h: clamp(Math.round(candidate.h), ATLAS_MIN_WINDOW_H, ATLAS_MAX_PERSISTED_WINDOW_DIM),
  }
}

export interface AtlasViewportBounds {
  readonly width: number
  readonly height: number
  readonly leftInsetPx: number
  /** Extra top clearance (px) beneath an Electron frameless translucent drag band (`W-04`). */
  readonly topInsetPx?: number
}

function resolveAtlasTopInsetPx(viewport: AtlasViewportBounds): number {
  const raw = viewport.topInsetPx
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0
}

export function getAtlasWindowId(
  win: Pick<AtlasFloatingWindowState, 'id' | 'sessionId'>,
): string {
  const id = typeof win.id === 'string' ? win.id.trim() : ''
  return id || win.sessionId
}

export function getAtlasWindowTabs(
  win: Pick<AtlasFloatingWindowState, 'tabs' | 'sessionId' | 'activeSessionId'>,
): readonly string[] {
  const seen = new Set<string>()
  const clean: string[] = []
  if (Array.isArray(win.tabs)) {
    for (const raw of win.tabs) {
      if (typeof raw !== 'string') continue
      const trimmed = raw.trim()
      if (!trimmed || seen.has(trimmed)) continue
      seen.add(trimmed)
      clean.push(trimmed)
    }
  }
  const activeCandidate =
    typeof win.activeSessionId === 'string' && win.activeSessionId.trim()
      ? win.activeSessionId.trim()
      : typeof win.sessionId === 'string' && win.sessionId.trim()
        ? win.sessionId.trim()
        : ''
  if (clean.length === 0 && activeCandidate) {
    clean.push(activeCandidate)
  } else if (activeCandidate && !seen.has(activeCandidate)) {
    clean.push(activeCandidate)
  }
  return clean
}

export function getAtlasWindowActiveSessionId(
  win: Pick<AtlasFloatingWindowState, 'tabs' | 'sessionId' | 'activeSessionId'>,
): string {
  const tabs = getAtlasWindowTabs(win)
  const activeCandidate =
    typeof win.activeSessionId === 'string' && win.activeSessionId.trim()
      ? win.activeSessionId.trim()
      : ''
  if (activeCandidate && tabs.includes(activeCandidate)) return activeCandidate
  const sessionCandidate = typeof win.sessionId === 'string' ? win.sessionId.trim() : ''
  if (sessionCandidate && tabs.includes(sessionCandidate)) return sessionCandidate
  return tabs[0] ?? sessionCandidate
}

function normalizeAtlasWindow(win: AtlasFloatingWindowState): AtlasFloatingWindowState {
  const tabs = getAtlasWindowTabs(win)
  const activeSessionId = getAtlasWindowActiveSessionId(win)
  const id = getAtlasWindowId(win)
  return {
    ...win,
    id,
    tabs,
    activeSessionId,
    sessionId: activeSessionId,
  }
}

function allocateAtlasWindowId(windows: readonly AtlasFloatingWindowState[]): string {
  let maxNum = 0
  const used = new Set<string>()
  for (const w of windows) {
    const wid = getAtlasWindowId(w)
    used.add(wid)
    const match = /^win-(\d+)$/.exec(wid)
    if (match) {
      const n = Number(match[1])
      if (Number.isFinite(n) && n > maxNum) maxNum = n
    }
  }
  let candidate = `win-${maxNum + 1}`
  let bump = maxNum + 2
  while (used.has(candidate)) {
    candidate = `win-${bump}`
    bump += 1
  }
  return candidate
}

function findWindowIndexByKey(
  windows: readonly AtlasFloatingWindowState[],
  windowIdOrSessionId: string,
): number {
  const exactIdIdx = windows.findIndex(w => getAtlasWindowId(w) === windowIdOrSessionId)
  if (exactIdIdx >= 0) return exactIdIdx
  const activeIdx = windows.findIndex(
    w => getAtlasWindowActiveSessionId(w) === windowIdOrSessionId,
  )
  if (activeIdx >= 0) return activeIdx
  return windows.findIndex(w => getAtlasWindowTabs(w).includes(windowIdOrSessionId))
}

export function findAtlasWindowContainingSession(
  windows: readonly AtlasFloatingWindowState[],
  sessionId: string,
): AtlasFloatingWindowState | null {
  for (const w of windows) {
    if (getAtlasWindowTabs(w).includes(sessionId)) return w
  }
  return null
}

function pickTopVisibleWindow(
  windows: readonly AtlasFloatingWindowState[],
  preferredWindowId?: string | null,
  preferredSessionId?: string | null,
): AtlasFloatingWindowState | null {
  const visible = windows.filter(w => !w.minimized)
  if (visible.length === 0) return null
  if (preferredWindowId) {
    const byId = visible.find(w => getAtlasWindowId(w) === preferredWindowId)
    if (byId) return byId
  }
  if (preferredSessionId) {
    const bySess = visible.find(w => getAtlasWindowTabs(w).includes(preferredSessionId))
    if (bySess) return bySess
  }
  return [...visible].sort((a, b) => b.z - a.z)[0] ?? null
}

function resolveFocusAfterMutation(
  windows: readonly AtlasFloatingWindowState[],
  prevFocusedWindowId: string | null | undefined,
  prevFocusedSessionId: string | null,
): { readonly focusedWindowId: string | null; readonly focusedSessionId: string | null } {
  const visible = windows.filter(w => !w.minimized)
  if (visible.length === 0) {
    return { focusedWindowId: null, focusedSessionId: null }
  }
  if (prevFocusedWindowId) {
    const sameWin = visible.find(w => getAtlasWindowId(w) === prevFocusedWindowId)
    if (sameWin) {
      return {
        focusedWindowId: getAtlasWindowId(sameWin),
        focusedSessionId: getAtlasWindowActiveSessionId(sameWin),
      }
    }
  }
  if (prevFocusedSessionId) {
    const containing = visible.find(w => getAtlasWindowTabs(w).includes(prevFocusedSessionId))
    if (containing) {
      return {
        focusedWindowId: getAtlasWindowId(containing),
        focusedSessionId: getAtlasWindowActiveSessionId(containing),
      }
    }
  }
  const top = [...visible].sort((a, b) => b.z - a.z)[0]!
  return {
    focusedWindowId: getAtlasWindowId(top),
    focusedSessionId: getAtlasWindowActiveSessionId(top),
  }
}

function rebaseAtlasWindowZStack(
  windows: readonly AtlasFloatingWindowState[],
  zCounter: number,
  preTileSnapshot: AtlasTileSnapshot | null = null,
): {
  readonly windows: readonly AtlasFloatingWindowState[]
  readonly zCounter: number
  readonly preTileSnapshot: AtlasTileSnapshot | null
} {
  const maxWinZ = windows.reduce((acc, w) => Math.max(acc, w.z), 0)
  if (zCounter <= ATLAS_Z_REBASE_THRESHOLD && maxWinZ <= ATLAS_Z_REBASE_THRESHOLD) {
    return { windows, zCounter, preTileSnapshot }
  }
  const ranked = windows
    .map((win, idx) => ({ id: getAtlasWindowId(win), z: win.z, idx }))
    .sort((a, b) => (a.z !== b.z ? a.z - b.z : a.idx - b.idx))
  const nextZById = new Map<string, number>()
  ranked.forEach((entry, rank) => {
    nextZById.set(entry.id, ATLAS_Z_BASE + rank)
  })
  const rebasedWindows = windows.map(w => {
    const mapped = nextZById.get(getAtlasWindowId(w))
    return mapped !== undefined && mapped !== w.z ? { ...w, z: mapped } : w
  })
  let rebasedSnap: AtlasTileSnapshot | null = preTileSnapshot
  if (preTileSnapshot) {
    const snapEntries = Object.entries(preTileSnapshot).sort((a, b) => a[1].z - b[1].z)
    const nextSnap: Record<string, AtlasWindowGeometry> = {}
    snapEntries.forEach(([key, geom], rank) => {
      nextSnap[key] = { ...geom, z: ATLAS_Z_BASE + rank }
    })
    rebasedSnap = nextSnap
  }
  const nextCounter = Math.max(
    ATLAS_Z_BASE + rebasedWindows.length,
    ATLAS_Z_BASE + (rebasedSnap ? Object.keys(rebasedSnap).length : 0),
  )
  return {
    windows: rebasedWindows,
    zCounter: nextCounter,
    preTileSnapshot: rebasedSnap,
  }
}

export interface AtlasUnifiedZRebaseResult {
  readonly state: AtlasWindowsLayoutState
  readonly inspectorZ: number | undefined
  readonly rebased: boolean
}

/**
 * Unified Z-stack synchronizer/rebaser for both floating windows (including `preTileSnapshot`)
 * and the Atlas Inspector. Keeps relative stacking order intact and guarantees all z-indices stay
 * compact inside `[ATLAS_Z_BASE .. ATLAS_Z_BASE + N]` (well below `.tabDragGhost` `z: 202`).
 *
 * - Pass `{ focusInspector: true }` when focusing/opening the Inspector so it lands strictly on top.
 * - Pass `{ prevZCounter: prev.zCounter }` right after a window mutation (`focusAtlasWindow`,
 *   `openOrFocusAtlasWindow`, etc.) so an Inspector on the pre-rebase scale never strands above
 *   the newly focused floating window.
 */
export function rebaseAtlasZStackWithInspector(
  state: AtlasWindowsLayoutState,
  inspectorZ: number | undefined,
  options?: {
    readonly focusInspector?: boolean
    readonly prevZCounter?: number
  },
): AtlasUnifiedZRebaseResult {
  const focusInspector = options?.focusInspector === true
  const maxWinZ = state.windows.reduce((acc, w) => Math.max(acc, w.z), 0)

  // Case 1: Focusing or opening the Inspector -> ensure Inspector lands strictly above all windows
  if (focusInspector) {
    const candidateTopZ = Math.max(state.zCounter, maxWinZ, inspectorZ ?? 0) + 1
    if (candidateTopZ <= ATLAS_Z_REBASE_THRESHOLD) {
      return {
        state: { ...state, zCounter: candidateTopZ },
        inspectorZ: candidateTopZ,
        rebased: false,
      }
    }
    const ranked = state.windows
      .map((win, idx) => ({ id: getAtlasWindowId(win), z: win.z, idx }))
      .sort((a, b) => (a.z !== b.z ? a.z - b.z : a.idx - b.idx))
    const nextZById = new Map<string, number>()
    ranked.forEach((entry, rank) => {
      nextZById.set(entry.id, ATLAS_Z_BASE + rank)
    })
    const rebasedWindows = state.windows.map(w => {
      const mapped = nextZById.get(getAtlasWindowId(w))
      return mapped !== undefined && mapped !== w.z ? { ...w, z: mapped } : w
    })
    let rebasedSnap: AtlasTileSnapshot | null = state.preTileSnapshot
    if (rebasedSnap) {
      const snapEntries = Object.entries(rebasedSnap).sort((a, b) => a[1].z - b[1].z)
      const nextSnap: Record<string, AtlasWindowGeometry> = {}
      snapEntries.forEach(([key, geom], rank) => {
        nextSnap[key] = { ...geom, z: ATLAS_Z_BASE + rank }
      })
      rebasedSnap = nextSnap
    }
    const nextInspectorZ = ATLAS_Z_BASE + rebasedWindows.length
    const nextCounter = Math.max(
      nextInspectorZ + 1,
      ATLAS_Z_BASE + (rebasedSnap ? Object.keys(rebasedSnap).length : 0),
    )
    return {
      state: {
        ...state,
        windows: rebasedWindows,
        zCounter: nextCounter,
        preTileSnapshot: rebasedSnap,
      },
      inspectorZ: nextInspectorZ,
      rebased: true,
    }
  }

  // Case 2: A preceding window op just rebased `state` while `inspectorZ` remained on the old scale.
  // Re-pack Inspector strictly beneath the top-most window so the just-focused window stays in front.
  const stateJustRebased =
    inspectorZ !== undefined &&
    ((options?.prevZCounter !== undefined && state.zCounter < options.prevZCounter) ||
      inspectorZ > state.zCounter)

  if (stateJustRebased && inspectorZ !== undefined) {
    if (state.windows.length === 0) {
      const clampedInspZ = Math.min(inspectorZ, ATLAS_Z_BASE)
      return {
        state: { ...state, zCounter: Math.max(state.zCounter, clampedInspZ + 1) },
        inspectorZ: clampedInspZ,
        rebased: true,
      }
    }
    const ranked = state.windows
      .map((win, idx) => ({ id: getAtlasWindowId(win), z: win.z, idx }))
      .sort((a, b) => (a.z !== b.z ? a.z - b.z : a.idx - b.idx))
    const nextZById = new Map<string, number>()
    const topRank = ranked.length - 1
    let nextInspectorZ = ATLAS_Z_BASE
    ranked.forEach((entry, rank) => {
      if (rank < topRank) {
        nextZById.set(entry.id, ATLAS_Z_BASE + rank)
      } else {
        nextInspectorZ = ATLAS_Z_BASE + rank
        nextZById.set(entry.id, ATLAS_Z_BASE + rank + 1)
      }
    })
    const rebasedWindows = state.windows.map(w => {
      const mapped = nextZById.get(getAtlasWindowId(w))
      return mapped !== undefined && mapped !== w.z ? { ...w, z: mapped } : w
    })
    const nextCounter = Math.max(state.zCounter, ATLAS_Z_BASE + ranked.length + 1)
    return {
      state: {
        ...state,
        windows: rebasedWindows,
        zCounter: nextCounter,
      },
      inspectorZ: nextInspectorZ,
      rebased: true,
    }
  }

  // Case 3: General threshold check across windows + optional inspectorZ
  const maxAllZ = Math.max(state.zCounter, maxWinZ, inspectorZ ?? 0)
  if (maxAllZ <= ATLAS_Z_REBASE_THRESHOLD) {
    return { state, inspectorZ, rebased: false }
  }

  type StackEntry =
    | { readonly kind: 'window'; readonly id: string; readonly z: number; readonly order: number }
    | { readonly kind: 'inspector'; readonly z: number; readonly order: number }

  const entries: StackEntry[] = state.windows.map((win, idx) => ({
    kind: 'window',
    id: getAtlasWindowId(win),
    z: win.z,
    order: idx,
  }))
  if (inspectorZ !== undefined) {
    entries.push({ kind: 'inspector', z: inspectorZ, order: entries.length })
  }
  entries.sort((a, b) => (a.z !== b.z ? a.z - b.z : a.order - b.order))

  const nextZById = new Map<string, number>()
  let nextInspectorZ = inspectorZ
  entries.forEach((entry, rank) => {
    const mapped = ATLAS_Z_BASE + rank
    if (entry.kind === 'window') {
      nextZById.set(entry.id, mapped)
    } else {
      nextInspectorZ = mapped
    }
  })

  const rebasedWindows = state.windows.map(w => {
    const mapped = nextZById.get(getAtlasWindowId(w))
    return mapped !== undefined && mapped !== w.z ? { ...w, z: mapped } : w
  })
  let rebasedSnap: AtlasTileSnapshot | null = state.preTileSnapshot
  if (rebasedSnap) {
    const snapEntries = Object.entries(rebasedSnap).sort((a, b) => a[1].z - b[1].z)
    const nextSnap: Record<string, AtlasWindowGeometry> = {}
    snapEntries.forEach(([key, geom], rank) => {
      nextSnap[key] = { ...geom, z: ATLAS_Z_BASE + rank }
    })
    rebasedSnap = nextSnap
  }
  const nextCounter = Math.max(
    ATLAS_Z_BASE + entries.length,
    ATLAS_Z_BASE + (rebasedSnap ? Object.keys(rebasedSnap).length : 0),
  )
  return {
    state: {
      ...state,
      windows: rebasedWindows,
      zCounter: nextCounter,
      preTileSnapshot: rebasedSnap,
    },
    inspectorZ: nextInspectorZ,
    rebased: true,
  }
}

export interface AnchorPreservingClampOptions {
  readonly minW?: number
  readonly minH?: number
  readonly rightMarginPx?: number
  readonly bottomSafePx?: number
}

/**
 * Clamps a partial geometry update `{ x?, y?, w?, h? }` against `viewport` bounds while
 * strictly preserving opposite anchor edges during West/North/East/South resizes (zero drift!).
 * Shared by both floating windows (`updateAtlasWindowGeometry`) and `ApsisAtlasInspector`.
 */
export function clampAnchorPreservingGeometry(
  prev: AtlasWindowGeometry,
  nextRect: Partial<Pick<AtlasWindowGeometry, 'x' | 'y' | 'w' | 'h'>>,
  viewport: AtlasViewportBounds,
  options?: AnchorPreservingClampOptions,
): AtlasWindowGeometry {
  const minW = options?.minW ?? ATLAS_MIN_WINDOW_W
  const minH = options?.minH ?? ATLAS_MIN_WINDOW_H
  const rightMargin = options?.rightMarginPx ?? 8
  const bottomSafe = options?.bottomSafePx ?? ATLAS_WINDOW_BOTTOM_SAFE_PX
  const topInset = resolveAtlasTopInsetPx(viewport)
  const minX = Math.max(74, viewport.leftInsetPx)
  const minY = 60 + topInset
  const maxW = Math.max(minW, Math.round(viewport.width - minX - rightMargin))
  const maxH = Math.max(minH, Math.round(viewport.height - minY - bottomSafe))

  let reqX = nextRect.x ?? prev.x
  let reqY = nextRect.y ?? prev.y
  let reqW = nextRect.w ?? prev.w
  let reqH = nextRect.h ?? prev.h

  // Preserve opposite right/bottom anchor when West/North resize crosses viewport min bounds
  if (nextRect.x !== undefined && nextRect.w !== undefined && reqX < minX) {
    const intendedRight = Math.round(reqX + reqW)
    const prevRight = Math.round(prev.x + prev.w)
    if (Math.abs(intendedRight - prevRight) <= 2) {
      reqX = minX
      reqW = Math.max(minW, intendedRight - minX)
    }
  }
  if (nextRect.y !== undefined && nextRect.h !== undefined && reqY < minY) {
    const intendedBottom = Math.round(reqY + reqH)
    const prevBottom = Math.round(prev.y + prev.h)
    if (Math.abs(intendedBottom - prevBottom) <= 2) {
      reqY = minY
      reqH = Math.max(minH, intendedBottom - minY)
    }
  }

  // Preserve left/top anchor when East/South resize crosses viewport right/bottom bounds
  if (nextRect.w !== undefined && Math.abs(Math.round(reqX) - Math.round(prev.x)) <= 2) {
    const maxRight = Math.round(viewport.width - rightMargin)
    if (reqX + reqW > maxRight) {
      reqW = Math.max(minW, maxRight - Math.round(reqX))
    }
  }
  if (nextRect.h !== undefined && Math.abs(Math.round(reqY) - Math.round(prev.y)) <= 2) {
    const maxBottom = Math.round(viewport.height - bottomSafe)
    if (reqY + reqH > maxBottom) {
      reqH = Math.max(minH, maxBottom - Math.round(reqY))
    }
  }

  const w = clamp(Math.round(reqW), minW, maxW)
  const h = clamp(Math.round(reqH), minH, maxH)
  const maxX = Math.max(minX, Math.round(viewport.width - w - rightMargin))
  const maxY = Math.max(minY, Math.round(viewport.height - h - bottomSafe))
  return {
    x: clamp(Math.round(reqX), minX, maxX),
    y: clamp(Math.round(reqY), minY, maxY),
    w,
    h,
    z: prev.z,
  }
}

export function createInitialWindowsLayout(): AtlasWindowsLayoutState {
  return {
    windows: [],
    focusedWindowId: null,
    focusedSessionId: null,
    zCounter: 20,
    isTiled: false,
    preTileSnapshot: null,
    preferredWindowSize: null,
  }
}

export function clampWindowGeometry(
  rect: AtlasWindowGeometry,
  viewport: AtlasViewportBounds,
): AtlasWindowGeometry {
  const topInset = resolveAtlasTopInsetPx(viewport)
  const minX = Math.max(74, viewport.leftInsetPx)
  const minY = 60 + topInset
  const maxW = Math.max(ATLAS_MIN_WINDOW_W, Math.round(viewport.width - minX - 8))
  const maxH = Math.max(
    ATLAS_MIN_WINDOW_H,
    Math.round(viewport.height - minY - ATLAS_WINDOW_BOTTOM_SAFE_PX),
  )
  const w = clamp(Math.round(rect.w), ATLAS_MIN_WINDOW_W, maxW)
  const h = clamp(Math.round(rect.h), ATLAS_MIN_WINDOW_H, maxH)
  // Keep right-edge header controls reachable and bottom composer above `.hudBottom`
  const maxX = Math.max(minX, Math.round(viewport.width - w - 8))
  const maxY = Math.max(minY, Math.round(viewport.height - h - ATLAS_WINDOW_BOTTOM_SAFE_PX))
  return {
    x: clamp(Math.round(rect.x), minX, maxX),
    y: clamp(Math.round(rect.y), minY, maxY),
    w,
    h,
    z: rect.z,
  }
}

export function computeDefaultAtlasWindowGeometry(
  visibleWindowCount: number,
  viewport: AtlasViewportBounds,
  options?: {
    readonly alignRight?: boolean
    readonly preferredSize?: AtlasWindowSize | null
  },
): Pick<AtlasWindowGeometry, 'x' | 'y' | 'w' | 'h'> {
  const topInset = resolveAtlasTopInsetPx(viewport)
  const defaultTopY = ATLAS_DEFAULT_WIN_TOP_Y + topInset
  const minX = Math.max(82, viewport.leftInsetPx + 4)
  const availW = Math.max(
    ATLAS_MIN_WINDOW_W,
    Math.round(viewport.width - minX - ATLAS_DEFAULT_WIN_RIGHT_GAP),
  )
  const maxClampW = Math.max(
    ATLAS_MIN_WINDOW_W,
    Math.round(viewport.width - Math.max(74, viewport.leftInsetPx) - 8),
  )
  const maxAllowedW = Math.max(ATLAS_MIN_WINDOW_W, Math.min(availW, maxClampW))

  const maxClampH = Math.max(
    ATLAS_MIN_WINDOW_H,
    Math.round(viewport.height - (60 + topInset) - ATLAS_WINDOW_BOTTOM_SAFE_PX),
  )
  const safeAvailH = Math.max(
    ATLAS_MIN_WINDOW_H,
    Math.round(viewport.height - defaultTopY - ATLAS_DEFAULT_WIN_BOTTOM_GAP),
  )
  const maxAllowedH = Math.max(ATLAS_MIN_WINDOW_H, Math.min(safeAvailH, maxClampH))

  const preferred = normalizeAtlasWindowSize(options?.preferredSize)
  let w: number
  let h: number
  if (preferred) {
    // Honor the user's explicit manually resized dimensions while keeping them safely inside HUD bounds.
    w = clamp(preferred.w, ATLAS_MIN_WINDOW_W, maxAllowedW)
    h = clamp(preferred.h, ATLAS_MIN_WINDOW_H, maxAllowedH)
  } else {
    const idealW = Math.max(360, Math.round(viewport.width * ATLAS_DEFAULT_WIN_WIDTH_RATIO))
    // Keep comfortable room for the left-framed planet & moons when a pinned drawer narrows the stage
    const cosmosFriendlyMaxW = Math.max(Math.min(380, availW), Math.round(availW * 0.64))
    w = clamp(
      Math.min(ATLAS_DEFAULT_WIN_MAX_W, idealW, cosmosFriendlyMaxW),
      ATLAS_MIN_WINDOW_W,
      maxAllowedW,
    )
    h = clamp(Math.min(ATLAS_DEFAULT_WIN_MAX_H, safeAvailH), ATLAS_MIN_WINDOW_H, maxClampH)
  }

  const cascadeIdx = visibleWindowCount % 4
  const offsetX = cascadeIdx * 28
  const offsetY = cascadeIdx * 20
  const maxX = Math.max(minX, Math.round(viewport.width - w - ATLAS_DEFAULT_WIN_RIGHT_GAP))
  const rawX = options?.alignRight
    ? viewport.width - w - ATLAS_DEFAULT_WIN_RIGHT_GAP - offsetX
    : viewport.width * 0.44 + offsetX
  const x = clamp(Math.round(rawX), minX, maxX)

  const maxY = Math.max(defaultTopY, Math.round(viewport.height - h - ATLAS_WINDOW_BOTTOM_SAFE_PX))
  const y = clamp(Math.round(defaultTopY + offsetY), defaultTopY, maxY)
  return { x, y, w, h }
}

export function resolveTargetAtlasWindowGeometry(
  prev: AtlasWindowsLayoutState,
  sessionId: string,
  viewport: AtlasViewportBounds,
  options?: {
    readonly alignRight?: boolean
    readonly openInNewWindow?: boolean
    readonly preferredSize?: AtlasWindowSize | null
  },
): Pick<AtlasWindowGeometry, 'x' | 'y' | 'w' | 'h'> {
  const existing = findAtlasWindowContainingSession(prev.windows, sessionId)
  if (existing) {
    const clamped = clampWindowGeometry(existing, viewport)
    return { x: clamped.x, y: clamped.y, w: clamped.w, h: clamped.h }
  }
  if (!options?.openInNewWindow) {
    const host = pickTopVisibleWindow(prev.windows, prev.focusedWindowId, prev.focusedSessionId)
    if (host) {
      const clamped = clampWindowGeometry(host, viewport)
      return { x: clamped.x, y: clamped.y, w: clamped.w, h: clamped.h }
    }
  }
  const visibleWins = prev.windows.filter(w => !w.minimized)
  const effectivePreferredSize =
    options?.preferredSize !== undefined ? options.preferredSize : prev.preferredWindowSize
  return computeDefaultAtlasWindowGeometry(visibleWins.length, viewport, {
    ...options,
    preferredSize: effectivePreferredSize,
  })
}

export function openOrFocusAtlasWindow(
  prev: AtlasWindowsLayoutState,
  sessionId: string,
  viewport: AtlasViewportBounds,
  options?: {
    readonly alignRight?: boolean
    readonly skipSpawnAnim?: boolean
    readonly openInNewWindow?: boolean
    readonly preferredSize?: AtlasWindowSize | null
  },
): { readonly state: AtlasWindowsLayoutState; readonly autoMinimizedId: string | null } {
  const existing = findAtlasWindowContainingSession(prev.windows, sessionId)
  const nextZ = prev.zCounter + 1

  // Case 1: Session already lives as a tab inside an existing window (visible or minimized).
  if (existing) {
    const existingId = getAtlasWindowId(existing)
    let autoMinimizedWindowId: string | null = null
    let autoMinimizedId: string | null = null
    if (existing.minimized) {
      const visible = prev.windows.filter(w => !w.minimized)
      if (visible.length >= ATLAS_MAX_OPEN_WINDOWS) {
        const oldest = [...visible].sort((a, b) => a.z - b.z)[0]
        if (oldest) {
          autoMinimizedWindowId = getAtlasWindowId(oldest)
          autoMinimizedId = getAtlasWindowActiveSessionId(oldest)
        }
      }
    }
    const clampedGeom = clampWindowGeometry(existing, viewport)
    const nextWindows = prev.windows.map(w => {
      const wid = getAtlasWindowId(w)
      if (wid === existingId) {
        const tabs = getAtlasWindowTabs(w)
        return {
          ...w,
          ...clampedGeom,
          id: existingId,
          tabs,
          activeSessionId: sessionId,
          sessionId,
          minimized: false,
          z: nextZ,
          animateLayout: false,
          justSpawned: false,
        }
      }
      if (autoMinimizedWindowId && wid === autoMinimizedWindowId) {
        return { ...w, minimized: true, animateLayout: false }
      }
      return w
    })
    const rebased = rebaseAtlasWindowZStack(nextWindows, nextZ, prev.preTileSnapshot)
    return {
      state: {
        ...prev,
        windows: rebased.windows,
        focusedWindowId: existingId,
        focusedSessionId: sessionId,
        zCounter: rebased.zCounter,
        preTileSnapshot: rebased.preTileSnapshot,
      },
      autoMinimizedId,
    }
  }

  // Case 2: Browser-style default — append as a new tab inside the focused/topmost visible window.
  if (!options?.openInNewWindow) {
    const host = pickTopVisibleWindow(prev.windows, prev.focusedWindowId, prev.focusedSessionId)
    if (host) {
      const hostId = getAtlasWindowId(host)
      const nextWindows = prev.windows.map(w => {
        const wid = getAtlasWindowId(w)
        if (wid !== hostId) return { ...w, justSpawned: false }
        const tabs = getAtlasWindowTabs(w)
        const nextTabs = tabs.includes(sessionId) ? tabs : [...tabs, sessionId]
        return {
          ...w,
          id: hostId,
          tabs: nextTabs,
          activeSessionId: sessionId,
          sessionId,
          z: nextZ,
          justSpawned: false,
        }
      })
      const rebased = rebaseAtlasWindowZStack(nextWindows, nextZ, prev.preTileSnapshot)
      return {
        state: {
          ...prev,
          windows: rebased.windows,
          focusedWindowId: hostId,
          focusedSessionId: sessionId,
          zCounter: rebased.zCounter,
          preTileSnapshot: rebased.preTileSnapshot,
        },
        autoMinimizedId: null,
      }
    }
  }

  // Case 3: No visible floating window exists (or explicit `openInNewWindow`) -> spawn a new window.
  const visibleWins = prev.windows.filter(w => !w.minimized)
  let autoMinimizedWindowId: string | null = null
  let autoMinimizedId: string | null = null
  if (visibleWins.length >= ATLAS_MAX_OPEN_WINDOWS) {
    const oldest = [...visibleWins].sort((a, b) => a.z - b.z)[0]
    if (oldest) {
      autoMinimizedWindowId = getAtlasWindowId(oldest)
      autoMinimizedId = getAtlasWindowActiveSessionId(oldest)
    }
  }

  const effectivePreferredSize =
    options?.preferredSize !== undefined ? options.preferredSize : prev.preferredWindowSize
  const { x, y, w, h } = computeDefaultAtlasWindowGeometry(visibleWins.length, viewport, {
    ...options,
    preferredSize: effectivePreferredSize,
  })
  const newWinId = allocateAtlasWindowId(prev.windows)

  const spawned: AtlasFloatingWindowState = {
    id: newWinId,
    sessionId,
    tabs: [sessionId],
    activeSessionId: sessionId,
    x,
    y,
    w,
    h,
    z: nextZ,
    minimized: false,
    justSpawned: options?.skipSpawnAnim !== true,
    animateLayout: false,
  }

  const updatedPrev = prev.windows.map(win => {
    const wid = getAtlasWindowId(win)
    return autoMinimizedWindowId && wid === autoMinimizedWindowId
      ? { ...win, minimized: true, animateLayout: false }
      : { ...win, justSpawned: false }
  })

  const rebased = rebaseAtlasWindowZStack([...updatedPrev, spawned], nextZ, null)
  return {
    state: {
      ...prev,
      windows: rebased.windows,
      focusedWindowId: newWinId,
      focusedSessionId: sessionId,
      zCounter: rebased.zCounter,
      // Opening a brand-new window clears tiled state so the user can re-tile cleanly
      isTiled: false,
      preTileSnapshot: null,
    },
    autoMinimizedId,
  }
}

export function focusAtlasWindow(
  prev: AtlasWindowsLayoutState,
  windowIdOrSessionId: string,
): AtlasWindowsLayoutState {
  const idx = findWindowIndexByKey(prev.windows, windowIdOrSessionId)
  if (idx < 0) return prev
  const target = prev.windows[idx]!
  const targetId = getAtlasWindowId(target)
  const targetActive = getAtlasWindowActiveSessionId(target)
  if (
    prev.focusedWindowId === targetId &&
    prev.focusedSessionId === targetActive &&
    target.z === prev.zCounter
  ) {
    return prev
  }
  const nextZ = prev.zCounter + 1
  const nextWindows = prev.windows.map((w, i) =>
    i === idx
      ? {
          ...w,
          id: targetId,
          activeSessionId: targetActive,
          sessionId: targetActive,
          z: nextZ,
          justSpawned: false,
        }
      : w,
  )
  const rebased = rebaseAtlasWindowZStack(nextWindows, nextZ, prev.preTileSnapshot)
  return {
    ...prev,
    zCounter: rebased.zCounter,
    focusedWindowId: targetId,
    focusedSessionId: targetActive,
    windows: rebased.windows,
    preTileSnapshot: rebased.preTileSnapshot,
  }
}

export function activateAtlasWindowTab(
  prev: AtlasWindowsLayoutState,
  windowIdOrSessionId: string,
  sessionId: string,
): AtlasWindowsLayoutState {
  const idx = findWindowIndexByKey(prev.windows, windowIdOrSessionId)
  if (idx < 0) return prev
  const target = prev.windows[idx]!
  const tabs = getAtlasWindowTabs(target)
  if (!tabs.includes(sessionId)) return prev
  const targetId = getAtlasWindowId(target)
  const currentActive = getAtlasWindowActiveSessionId(target)
  if (
    currentActive === sessionId &&
    !target.minimized &&
    prev.focusedWindowId === targetId &&
    prev.focusedSessionId === sessionId &&
    target.z === prev.zCounter
  ) {
    return prev
  }
  const nextZ = prev.zCounter + 1
  const nextWindows = prev.windows.map((w, i) =>
    i === idx
      ? {
          ...w,
          id: targetId,
          tabs,
          activeSessionId: sessionId,
          sessionId,
          minimized: false,
          z: nextZ,
          justSpawned: false,
        }
      : w,
  )
  const rebased = rebaseAtlasWindowZStack(nextWindows, nextZ, prev.preTileSnapshot)
  return {
    ...prev,
    zCounter: rebased.zCounter,
    focusedWindowId: targetId,
    focusedSessionId: sessionId,
    windows: rebased.windows,
    preTileSnapshot: rebased.preTileSnapshot,
  }
}

export function closeAtlasWindowTab(
  prev: AtlasWindowsLayoutState,
  windowIdOrSessionId: string,
  sessionId: string,
): AtlasWindowsLayoutState {
  let idx = findWindowIndexByKey(prev.windows, windowIdOrSessionId)
  if (idx < 0 || !getAtlasWindowTabs(prev.windows[idx]!).includes(sessionId)) {
    idx = prev.windows.findIndex(w => getAtlasWindowTabs(w).includes(sessionId))
  }
  if (idx < 0) return prev

  const target = prev.windows[idx]!
  const targetId = getAtlasWindowId(target)
  const tabs = getAtlasWindowTabs(target)
  const tabIdx = tabs.indexOf(sessionId)
  if (tabIdx < 0) return prev

  if (tabs.length <= 1) {
    return closeAtlasWindow(prev, targetId)
  }

  const remainingTabs = tabs.filter(sid => sid !== sessionId)
  const currentActive = getAtlasWindowActiveSessionId(target)
  const nextActive =
    currentActive === sessionId
      ? (remainingTabs[Math.min(tabIdx, remainingTabs.length - 1)] ?? remainingTabs[0]!)
      : currentActive

  const nextWindows = prev.windows.map((w, i) =>
    i === idx
      ? {
          ...w,
          id: targetId,
          tabs: remainingTabs,
          activeSessionId: nextActive,
          sessionId: nextActive,
          justSpawned: false,
        }
      : w,
  )

  const focus =
    prev.focusedWindowId === targetId || prev.focusedSessionId === sessionId
      ? {
          focusedWindowId: target.minimized
            ? resolveFocusAfterMutation(nextWindows, null, null).focusedWindowId
            : targetId,
          focusedSessionId: target.minimized
            ? resolveFocusAfterMutation(nextWindows, null, null).focusedSessionId
            : nextActive,
        }
      : {
          focusedWindowId: prev.focusedWindowId ?? null,
          focusedSessionId: prev.focusedSessionId,
        }

  return {
    ...prev,
    windows: nextWindows,
    focusedWindowId: focus.focusedWindowId,
    focusedSessionId: focus.focusedSessionId,
  }
}

export function closeAtlasSessionTab(
  prev: AtlasWindowsLayoutState,
  sessionId: string,
): AtlasWindowsLayoutState {
  const host = findAtlasWindowContainingSession(prev.windows, sessionId)
  if (!host) return prev
  return closeAtlasWindowTab(prev, getAtlasWindowId(host), sessionId)
}

export function reorderAtlasWindowTab(
  prev: AtlasWindowsLayoutState,
  windowIdOrSessionId: string,
  sessionId: string,
  targetIndex: number,
): AtlasWindowsLayoutState {
  const idx = findWindowIndexByKey(prev.windows, windowIdOrSessionId)
  if (idx < 0) return prev
  const target = prev.windows[idx]!
  const tabs = getAtlasWindowTabs(target)
  const fromIdx = tabs.indexOf(sessionId)
  if (fromIdx < 0 || tabs.length < 2) return prev
  const clampedTarget = clamp(Math.round(targetIndex), 0, tabs.length - 1)
  if (fromIdx === clampedTarget) return prev

  const reordered = [...tabs]
  reordered.splice(fromIdx, 1)
  reordered.splice(clampedTarget, 0, sessionId)
  const targetId = getAtlasWindowId(target)
  const activeSessionId = getAtlasWindowActiveSessionId(target)

  return {
    ...prev,
    windows: prev.windows.map((w, i) =>
      i === idx
        ? {
            ...w,
            id: targetId,
            tabs: reordered,
            activeSessionId,
            sessionId: activeSessionId,
          }
        : w,
    ),
  }
}

export function detachAtlasWindowTab(
  prev: AtlasWindowsLayoutState,
  sourceWindowIdOrSessionId: string,
  sessionId: string,
  targetRect: {
    readonly x: number
    readonly y: number
    readonly w?: number
    readonly h?: number
  },
  viewport: AtlasViewportBounds,
): {
  readonly state: AtlasWindowsLayoutState
  readonly newWindowId: string | null
  readonly autoMinimizedId: string | null
} {
  let srcIdx = findWindowIndexByKey(prev.windows, sourceWindowIdOrSessionId)
  if (srcIdx < 0 || !getAtlasWindowTabs(prev.windows[srcIdx]!).includes(sessionId)) {
    srcIdx = prev.windows.findIndex(w => getAtlasWindowTabs(w).includes(sessionId))
  }
  if (srcIdx < 0) {
    return { state: prev, newWindowId: null, autoMinimizedId: null }
  }

  const srcWin = prev.windows[srcIdx]!
  const srcId = getAtlasWindowId(srcWin)
  const srcTabs = getAtlasWindowTabs(srcWin)
  const tabIdx = srcTabs.indexOf(sessionId)
  // Detaching only applies when source window holds at least 2 tabs.
  if (tabIdx < 0 || srcTabs.length < 2) {
    return { state: prev, newWindowId: null, autoMinimizedId: null }
  }

  const remainingTabs = srcTabs.filter(sid => sid !== sessionId)
  const currentSrcActive = getAtlasWindowActiveSessionId(srcWin)
  const nextSrcActive =
    currentSrcActive === sessionId
      ? (remainingTabs[Math.min(tabIdx, remainingTabs.length - 1)] ?? remainingTabs[0]!)
      : currentSrcActive

  const visibleWins = prev.windows.filter(w => !w.minimized)
  let autoMinimizedWindowId: string | null = null
  let autoMinimizedId: string | null = null
  if (visibleWins.length >= ATLAS_MAX_OPEN_WINDOWS) {
    const candidates = visibleWins.filter(w => getAtlasWindowId(w) !== srcId)
    const oldest = [...(candidates.length > 0 ? candidates : visibleWins)].sort(
      (a, b) => a.z - b.z,
    )[0]
    if (oldest) {
      autoMinimizedWindowId = getAtlasWindowId(oldest)
      autoMinimizedId = getAtlasWindowActiveSessionId(oldest)
    }
  }

  const nextZ = prev.zCounter + 1
  const newWindowId = allocateAtlasWindowId(prev.windows)
  const desiredW = targetRect.w ?? srcWin.w
  const desiredH = targetRect.h ?? srcWin.h
  const bottomSafeMargin = ATLAS_WINDOW_BOTTOM_SAFE_PX
  const minComfortH = Math.min(desiredH, Math.max(ATLAS_MIN_WINDOW_H, 420))
  const maxSafeX = Math.max(
    Math.max(74, viewport.leftInsetPx),
    Math.round(viewport.width - desiredW - ATLAS_DEFAULT_WIN_RIGHT_GAP),
  )
  const topInset = resolveAtlasTopInsetPx(viewport)
  const minSafeY = 60 + topInset
  const safeX = clamp(Math.round(targetRect.x), Math.max(74, viewport.leftInsetPx), maxSafeX)
  const maxSafeY = Math.max(minSafeY, Math.round(viewport.height - minComfortH - bottomSafeMargin))
  const safeY = clamp(Math.round(targetRect.y), minSafeY, maxSafeY)
  const availHFromY = Math.max(
    ATLAS_MIN_WINDOW_H,
    Math.round(viewport.height - safeY - bottomSafeMargin),
  )
  const safeH = Math.min(desiredH, availHFromY)
  const clamped = clampWindowGeometry(
    {
      x: safeX,
      y: safeY,
      w: desiredW,
      h: safeH,
      z: nextZ,
    },
    viewport,
  )

  const detachedWindow: AtlasFloatingWindowState = {
    id: newWindowId,
    sessionId,
    tabs: [sessionId],
    activeSessionId: sessionId,
    x: clamped.x,
    y: clamped.y,
    w: clamped.w,
    h: clamped.h,
    z: nextZ,
    minimized: false,
    animateLayout: false,
    justSpawned: false,
  }

  const nextWindows = prev.windows.map((w, i) => {
    const wid = getAtlasWindowId(w)
    const isAutoMin = autoMinimizedWindowId !== null && wid === autoMinimizedWindowId
    if (i === srcIdx) {
      return {
        ...w,
        id: srcId,
        tabs: remainingTabs,
        activeSessionId: nextSrcActive,
        sessionId: nextSrcActive,
        minimized: isAutoMin ? true : w.minimized,
        animateLayout: false,
        justSpawned: false,
      }
    }
    if (isAutoMin) {
      return { ...w, minimized: true, animateLayout: false, justSpawned: false }
    }
    return { ...w, justSpawned: false }
  })

  const rebased = rebaseAtlasWindowZStack([...nextWindows, detachedWindow], nextZ, null)
  return {
    state: {
      ...prev,
      windows: rebased.windows,
      focusedWindowId: newWindowId,
      focusedSessionId: sessionId,
      zCounter: rebased.zCounter,
      isTiled: false,
      preTileSnapshot: null,
    },
    newWindowId,
    autoMinimizedId,
  }
}

export function mergeAtlasWindowTab(
  prev: AtlasWindowsLayoutState,
  sourceWindowIdOrSessionId: string,
  sessionId: string,
  targetWindowIdOrSessionId: string,
  insertIndex?: number,
): AtlasWindowsLayoutState {
  let srcIdx = findWindowIndexByKey(prev.windows, sourceWindowIdOrSessionId)
  if (srcIdx < 0 || !getAtlasWindowTabs(prev.windows[srcIdx]!).includes(sessionId)) {
    srcIdx = prev.windows.findIndex(w => getAtlasWindowTabs(w).includes(sessionId))
  }
  const dstIdx = findWindowIndexByKey(prev.windows, targetWindowIdOrSessionId)
  if (srcIdx < 0 || dstIdx < 0 || srcIdx === dstIdx) return prev

  const srcWin = prev.windows[srcIdx]!
  const dstWin = prev.windows[dstIdx]!
  const srcId = getAtlasWindowId(srcWin)
  const dstId = getAtlasWindowId(dstWin)
  if (srcId === dstId) return prev

  const srcTabs = getAtlasWindowTabs(srcWin)
  const tabIdx = srcTabs.indexOf(sessionId)
  if (tabIdx < 0) return prev

  const remainingSrcTabs = srcTabs.filter(sid => sid !== sessionId)
  const srcWillClose = remainingSrcTabs.length === 0
  const currentSrcActive = getAtlasWindowActiveSessionId(srcWin)
  const nextSrcActive =
    currentSrcActive === sessionId
      ? (remainingSrcTabs[Math.min(tabIdx, remainingSrcTabs.length - 1)] ??
        remainingSrcTabs[0] ??
        '')
      : currentSrcActive

  const dstTabs = getAtlasWindowTabs(dstWin).filter(sid => sid !== sessionId)
  const safeInsertIdx =
    insertIndex !== undefined && Number.isFinite(insertIndex)
      ? clamp(Math.round(insertIndex), 0, dstTabs.length)
      : dstTabs.length
  const nextDstTabs = [...dstTabs]
  nextDstTabs.splice(safeInsertIdx, 0, sessionId)

  const nextZ = prev.zCounter + 1
  const nextWindows: AtlasFloatingWindowState[] = []
  for (let i = 0; i < prev.windows.length; i += 1) {
    const w = prev.windows[i]!
    if (i === srcIdx) {
      if (srcWillClose) continue
      nextWindows.push({
        ...w,
        id: srcId,
        tabs: remainingSrcTabs,
        activeSessionId: nextSrcActive,
        sessionId: nextSrcActive,
        justSpawned: false,
      })
      continue
    }
    if (i === dstIdx) {
      nextWindows.push({
        ...w,
        id: dstId,
        tabs: nextDstTabs,
        activeSessionId: sessionId,
        sessionId,
        minimized: false,
        z: nextZ,
        justSpawned: false,
      })
      continue
    }
    nextWindows.push({ ...w, justSpawned: false })
  }

  const rebased = rebaseAtlasWindowZStack(
    nextWindows,
    nextZ,
    srcWillClose ? null : prev.preTileSnapshot,
  )
  return {
    ...prev,
    windows: rebased.windows,
    focusedWindowId: dstId,
    focusedSessionId: sessionId,
    zCounter: rebased.zCounter,
    isTiled: srcWillClose ? false : prev.isTiled,
    preTileSnapshot: srcWillClose ? null : rebased.preTileSnapshot,
  }
}

/**
 * Merges every tab of `sourceWindowIdOrSessionId` (in order) into `targetWindowIdOrSessionId`
 * at `insertIndex`, activating the source window's active tab and closing the now-empty source.
 */
export function mergeAtlasWindowAllTabs(
  prev: AtlasWindowsLayoutState,
  sourceWindowIdOrSessionId: string,
  targetWindowIdOrSessionId: string,
  insertIndex?: number,
): AtlasWindowsLayoutState {
  const srcIdx = findWindowIndexByKey(prev.windows, sourceWindowIdOrSessionId)
  const dstIdx = findWindowIndexByKey(prev.windows, targetWindowIdOrSessionId)
  if (srcIdx < 0 || dstIdx < 0 || srcIdx === dstIdx) return prev

  const srcWin = prev.windows[srcIdx]!
  const dstWin = prev.windows[dstIdx]!
  const srcId = getAtlasWindowId(srcWin)
  const dstId = getAtlasWindowId(dstWin)
  if (srcId === dstId) return prev

  const srcTabs = getAtlasWindowTabs(srcWin)
  if (srcTabs.length === 0) return prev
  const srcActive = getAtlasWindowActiveSessionId(srcWin)
  const srcSet = new Set(srcTabs)
  const dstBaseTabs = getAtlasWindowTabs(dstWin).filter(sid => !srcSet.has(sid))
  const safeInsertIdx =
    insertIndex !== undefined && Number.isFinite(insertIndex)
      ? clamp(Math.round(insertIndex), 0, dstBaseTabs.length)
      : dstBaseTabs.length
  const nextDstTabs = [...dstBaseTabs]
  nextDstTabs.splice(safeInsertIdx, 0, ...srcTabs)

  const nextZ = prev.zCounter + 1
  const nextWindows: AtlasFloatingWindowState[] = []
  for (let i = 0; i < prev.windows.length; i += 1) {
    const w = prev.windows[i]!
    if (i === srcIdx) continue
    if (i === dstIdx) {
      nextWindows.push({
        ...w,
        id: dstId,
        tabs: nextDstTabs,
        activeSessionId: srcActive,
        sessionId: srcActive,
        minimized: false,
        z: nextZ,
        justSpawned: false,
      })
      continue
    }
    nextWindows.push({ ...w, justSpawned: false })
  }

  const rebased = rebaseAtlasWindowZStack(nextWindows, nextZ, null)
  return {
    ...prev,
    windows: rebased.windows,
    focusedWindowId: dstId,
    focusedSessionId: srcActive,
    zCounter: rebased.zCounter,
    isTiled: false,
    preTileSnapshot: null,
  }
}

export function minimizeAtlasWindow(
  prev: AtlasWindowsLayoutState,
  windowIdOrSessionId: string,
): AtlasWindowsLayoutState {
  const idx = findWindowIndexByKey(prev.windows, windowIdOrSessionId)
  if (idx < 0) return prev
  const target = prev.windows[idx]!
  const targetId = getAtlasWindowId(target)
  const nextWindows = prev.windows.map((w, i) =>
    i === idx ? { ...w, id: targetId, minimized: true, animateLayout: false } : w,
  )
  const hasVisible = nextWindows.some(w => !w.minimized)
  const wasFocused =
    prev.focusedWindowId === targetId ||
    (prev.focusedSessionId !== null && getAtlasWindowTabs(target).includes(prev.focusedSessionId))
  const focus = wasFocused
    ? resolveFocusAfterMutation(nextWindows, null, null)
    : {
        focusedWindowId: prev.focusedWindowId ?? null,
        focusedSessionId: prev.focusedSessionId,
      }
  return {
    ...prev,
    windows: nextWindows,
    focusedWindowId: focus.focusedWindowId,
    focusedSessionId: focus.focusedSessionId,
    isTiled: hasVisible ? prev.isTiled : false,
    preTileSnapshot: hasVisible ? prev.preTileSnapshot : null,
  }
}

export function closeAtlasWindow(
  prev: AtlasWindowsLayoutState,
  windowIdOrSessionId: string,
): AtlasWindowsLayoutState {
  const idx = findWindowIndexByKey(prev.windows, windowIdOrSessionId)
  if (idx < 0) return prev
  const target = prev.windows[idx]!
  const targetId = getAtlasWindowId(target)
  const nextWindows = prev.windows.filter((_, i) => i !== idx)
  const hasVisible = nextWindows.some(w => !w.minimized)
  const wasFocused =
    prev.focusedWindowId === targetId ||
    (prev.focusedSessionId !== null && getAtlasWindowTabs(target).includes(prev.focusedSessionId))
  const focus = wasFocused
    ? resolveFocusAfterMutation(nextWindows, null, null)
    : {
        focusedWindowId: prev.focusedWindowId ?? null,
        focusedSessionId: prev.focusedSessionId,
      }
  return {
    ...prev,
    windows: nextWindows,
    focusedWindowId: focus.focusedWindowId,
    focusedSessionId: focus.focusedSessionId,
    isTiled: hasVisible ? prev.isTiled : false,
    preTileSnapshot: hasVisible ? prev.preTileSnapshot : null,
  }
}

export function closeAllAtlasWindows(prev: AtlasWindowsLayoutState): AtlasWindowsLayoutState {
  if (prev.windows.length === 0) return prev
  return {
    ...prev,
    windows: [],
    focusedWindowId: null,
    focusedSessionId: null,
    isTiled: false,
    preTileSnapshot: null,
  }
}

export function clearTiledState(prev: AtlasWindowsLayoutState): AtlasWindowsLayoutState {
  if (!prev.isTiled && prev.preTileSnapshot === null) return prev
  return {
    ...prev,
    isTiled: false,
    preTileSnapshot: null,
  }
}

export function updateAtlasWindowGeometry(
  prev: AtlasWindowsLayoutState,
  windowIdOrSessionId: string,
  nextRect: Partial<Pick<AtlasWindowGeometry, 'x' | 'y' | 'w' | 'h'>>,
  viewport: AtlasViewportBounds,
): AtlasWindowsLayoutState {
  const targetIdx = findWindowIndexByKey(prev.windows, windowIdOrSessionId)
  if (targetIdx < 0) return prev
  const isResizeIntent = nextRect.w !== undefined || nextRect.h !== undefined
  let changed = false
  let nextPreferredSize = prev.preferredWindowSize ?? null
  const nextWindows = prev.windows.map((win, idx) => {
    if (idx !== targetIdx) return win
    const clamped = clampAnchorPreservingGeometry(win, nextRect, viewport)
    if (
      clamped.x === win.x &&
      clamped.y === win.y &&
      clamped.w === win.w &&
      clamped.h === win.h
    ) {
      return win
    }
    changed = true
    if (isResizeIntent && (clamped.w !== win.w || clamped.h !== win.h)) {
      nextPreferredSize = { w: clamped.w, h: clamped.h }
    }
    return {
      ...win,
      ...clamped,
      animateLayout: false,
      justSpawned: false,
    }
  })
  if (!changed) return prev
  return {
    ...prev,
    windows: nextWindows,
    isTiled: false,
    preTileSnapshot: null,
    preferredWindowSize: nextPreferredSize,
  }
}

export type AtlasTileActionResult =
  | { readonly action: 'empty'; readonly state: AtlasWindowsLayoutState }
  | { readonly action: 'tiled'; readonly count: number; readonly state: AtlasWindowsLayoutState }
  | { readonly action: 'restored'; readonly count: number; readonly state: AtlasWindowsLayoutState }

/**
 * Toggleable Tile <-> Restore floating window layout (explicit user spec):
 * - First click snapshots every visible window's `{ x, y, w, h, z }` and arranges them in a clean grid.
 * - Second click smoothly restores every window back to its exact pre-tile `{ x, y, w, h, z }`.
 */
export function toggleTileAtlasWindows(
  prev: AtlasWindowsLayoutState,
  viewport: AtlasViewportBounds,
): AtlasTileActionResult {
  const openWins = prev.windows.filter(w => !w.minimized)
  if (openWins.length === 0) {
    return {
      action: 'empty',
      state: clearTiledState(prev),
    }
  }

  // Restore original layout if currently tiled and snapshot exists.
  // Restore saved geometry for EVERY surviving snapshotted window (including currently minimized ones,
  // preserving their `minimized` flag) and reconcile focus with the restored z-order.
  if (prev.isTiled && prev.preTileSnapshot) {
    const snap = prev.preTileSnapshot
    let maxRestoredZ = prev.zCounter
    const restoredWindows = prev.windows.map(win => {
      const wid = getAtlasWindowId(win)
      const saved = snap[wid] ?? snap[win.sessionId]
      if (!saved) return win
      const clampedSaved = clampWindowGeometry(saved, viewport)
      if (clampedSaved.z > maxRestoredZ) maxRestoredZ = clampedSaved.z
      return {
        ...win,
        x: clampedSaved.x,
        y: clampedSaved.y,
        w: clampedSaved.w,
        h: clampedSaved.h,
        z: clampedSaved.z,
        animateLayout: !win.minimized,
        justSpawned: false,
      }
    })
    const rebased = rebaseAtlasWindowZStack(restoredWindows, maxRestoredZ, null)
    const topVisible = [...rebased.windows]
      .filter(w => !w.minimized)
      .sort((a, b) => b.z - a.z)[0]
    return {
      action: 'restored',
      count: openWins.length,
      state: {
        ...prev,
        windows: rebased.windows,
        focusedWindowId: topVisible ? getAtlasWindowId(topVisible) : null,
        focusedSessionId: topVisible ? getAtlasWindowActiveSessionId(topVisible) : null,
        zCounter: rebased.zCounter,
        isTiled: false,
        preTileSnapshot: null,
      },
    }
  }

  // Snapshot pre-tile layout keyed by stable window container ID and compute tidy reachable grid
  const snapshot: Record<string, AtlasWindowGeometry> = {}
  for (const win of openWins) {
    snapshot[getAtlasWindowId(win)] = { x: win.x, y: win.y, w: win.w, h: win.h, z: win.z }
  }

  const leftPad = Math.max(86, viewport.leftInsetPx + 4)
  const rightPad = 20
  const topPad = 70 + resolveAtlasTopInsetPx(viewport)
  // Reserve generous bottom clearance above `.hudBottom` / `.softToast` so tiled composers are never covered
  const bottomPad = Math.max(76, ATLAS_WINDOW_BOTTOM_SAFE_PX + 12)
  const gap = 14
  const availW = Math.max(ATLAS_MIN_WINDOW_W, viewport.width - leftPad - rightPad)
  const availH = Math.max(ATLAS_MIN_WINDOW_H, viewport.height - topPad - bottomPad)
  const desiredCols = openWins.length === 1 ? 1 : openWins.length <= 4 ? 2 : 3
  const maxFittingCols = Math.max(1, Math.floor((availW + gap) / (ATLAS_MIN_WINDOW_W + gap)))
  const cols = Math.min(desiredCols, maxFittingCols)
  const rows = Math.ceil(openWins.length / cols)
  const maxFittingRows = Math.max(1, Math.floor((availH + gap) / (ATLAS_MIN_WINDOW_H + gap)))
  const cellW = Math.max(ATLAS_MIN_WINDOW_W, Math.floor((availW - gap * (cols - 1)) / cols))
  const effectiveRows = Math.min(rows, maxFittingRows)
  const cellH = Math.max(
    ATLAS_MIN_WINDOW_H,
    Math.floor((availH - gap * (effectiveRows - 1)) / effectiveRows),
  )

  const posById = new Map<
    string,
    { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  >()
  const visibleSlots = cols * effectiveRows
  openWins.forEach((win, i) => {
    const slot = i % visibleSlots
    const overflowLayer = Math.floor(i / visibleSlots)
    const c = slot % cols
    const r = Math.floor(slot / cols)
    const rawX = leftPad + c * (cellW + gap) + overflowLayer * 22
    const rawY = topPad + r * (cellH + gap) + overflowLayer * 28
    const clampedW = Math.min(
      cellW,
      Math.max(ATLAS_MIN_WINDOW_W, viewport.width - leftPad - rightPad),
    )
    const clampedH = Math.min(
      cellH,
      Math.max(ATLAS_MIN_WINDOW_H, viewport.height - topPad - bottomPad),
    )
    const maxX = Math.max(leftPad, viewport.width - clampedW - 12)
    const maxY = Math.max(topPad, viewport.height - clampedH - bottomPad)
    posById.set(getAtlasWindowId(win), {
      x: clamp(Math.round(rawX), leftPad, maxX),
      y: clamp(Math.round(rawY), topPad, maxY),
      w: clampedW,
      h: clampedH,
    })
  })

  const tiledWindows = prev.windows.map(win => {
    const nextPos = posById.get(getAtlasWindowId(win))
    if (!nextPos) return win
    return {
      ...win,
      ...nextPos,
      animateLayout: true,
      justSpawned: false,
    }
  })

  return {
    action: 'tiled',
    count: openWins.length,
    state: {
      ...prev,
      windows: tiledWindows,
      isTiled: true,
      preTileSnapshot: snapshot,
    },
  }
}

export function pruneClosedOrMissingWindows(
  prev: AtlasWindowsLayoutState,
  validActiveSessionIds: ReadonlySet<string>,
): AtlasWindowsLayoutState {
  let changed = false
  const nextWindows: AtlasFloatingWindowState[] = []

  for (const win of prev.windows) {
    const tabs = getAtlasWindowTabs(win)
    const validTabs = tabs.filter(sid => validActiveSessionIds.has(sid))
    if (validTabs.length === 0) {
      changed = true
      continue
    }
    const curActive = getAtlasWindowActiveSessionId(win)
    const nextActive = validTabs.includes(curActive) ? curActive : validTabs[0]!
    if (validTabs.length !== tabs.length || nextActive !== curActive) {
      changed = true
      nextWindows.push({
        ...win,
        id: getAtlasWindowId(win),
        tabs: validTabs,
        activeSessionId: nextActive,
        sessionId: nextActive,
      })
    } else {
      nextWindows.push(win)
    }
  }

  if (!changed) return prev
  const hasVisible = nextWindows.some(w => !w.minimized)
  const focus = resolveFocusAfterMutation(
    nextWindows,
    prev.focusedWindowId,
    prev.focusedSessionId && validActiveSessionIds.has(prev.focusedSessionId)
      ? prev.focusedSessionId
      : null,
  )
  return {
    ...prev,
    windows: nextWindows,
    focusedWindowId: focus.focusedWindowId,
    focusedSessionId: focus.focusedSessionId,
    isTiled: hasVisible ? prev.isTiled : false,
    preTileSnapshot: hasVisible ? prev.preTileSnapshot : null,
  }
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null
  } catch {
    return null
  }
}

function defaultTabStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' && window.sessionStorage ? window.sessionStorage : null
  } catch {
    return null
  }
}

function parseSavedWindowsPayload(
  parsed: Partial<AtlasPersistedPreferences> | null,
): {
  readonly windows: readonly AtlasFloatingWindowState[]
  readonly focusedWindowId: string | null
  readonly focusedSessionId: string | null
  readonly zCounter: number
  readonly isTiled: boolean
  readonly preTileSnapshot: AtlasTileSnapshot | null
} {
  const windows: AtlasFloatingWindowState[] = []
  const seenSessions = new Set<string>()
  const usedWindowIds = new Set<string>()

  if (parsed && Array.isArray(parsed.windows)) {
    for (const rawWin of parsed.windows) {
      if (!rawWin || typeof rawWin !== 'object') continue
      if (
        typeof rawWin.x !== 'number' ||
        typeof rawWin.y !== 'number' ||
        typeof rawWin.w !== 'number' ||
        typeof rawWin.h !== 'number'
      ) {
        continue
      }

      // Accept both v2 multi-tab (`tabs`, `activeSessionId`, `id`) and legacy v1 (`sessionId`) records.
      const rawTabs: string[] = []
      if (Array.isArray(rawWin.tabs)) {
        for (const item of rawWin.tabs) {
          if (typeof item !== 'string') continue
          const sid = item.trim()
          if (!sid || seenSessions.has(sid)) continue
          seenSessions.add(sid)
          rawTabs.push(sid)
        }
      }
      const fallbackSid =
        typeof rawWin.activeSessionId === 'string' && rawWin.activeSessionId.trim()
          ? rawWin.activeSessionId.trim()
          : typeof rawWin.sessionId === 'string' && rawWin.sessionId.trim()
            ? rawWin.sessionId.trim()
            : ''
      if (rawTabs.length === 0) {
        if (!fallbackSid || seenSessions.has(fallbackSid)) continue
        seenSessions.add(fallbackSid)
        rawTabs.push(fallbackSid)
      }

      const activeSessionId =
        fallbackSid && rawTabs.includes(fallbackSid) ? fallbackSid : rawTabs[0]!

      const candidateId =
        typeof rawWin.id === 'string' && rawWin.id.trim() ? rawWin.id.trim() : ''
      const resolvedId =
        candidateId && !usedWindowIds.has(candidateId)
          ? candidateId
          : allocateAtlasWindowId(windows)
      usedWindowIds.add(resolvedId)

      windows.push(
        normalizeAtlasWindow({
          id: resolvedId,
          sessionId: activeSessionId,
          tabs: rawTabs,
          activeSessionId,
          x: Math.round(rawWin.x),
          y: Math.round(rawWin.y),
          w: Math.max(ATLAS_MIN_WINDOW_W, Math.round(rawWin.w)),
          h: Math.max(ATLAS_MIN_WINDOW_H, Math.round(rawWin.h)),
          z:
            typeof rawWin.z === 'number' && Number.isFinite(rawWin.z) ? Math.round(rawWin.z) : 20,
          minimized: Boolean(rawWin.minimized),
        }),
      )
    }
  }

  let preTileSnapshot: AtlasTileSnapshot | null = null
  if (parsed?.preTileSnapshot && typeof parsed.preTileSnapshot === 'object') {
    const cleanSnap: Record<string, AtlasWindowGeometry> = {}
    for (const [key, geom] of Object.entries(parsed.preTileSnapshot)) {
      if (
        geom &&
        typeof geom === 'object' &&
        typeof geom.x === 'number' &&
        typeof geom.y === 'number' &&
        typeof geom.w === 'number' &&
        typeof geom.h === 'number' &&
        typeof geom.z === 'number'
      ) {
        cleanSnap[key] = {
          x: Math.round(geom.x),
          y: Math.round(geom.y),
          w: Math.max(ATLAS_MIN_WINDOW_W, Math.round(geom.w)),
          h: Math.max(ATLAS_MIN_WINDOW_H, Math.round(geom.h)),
          z: Math.round(geom.z),
        }
      }
    }
    if (Object.keys(cleanSnap).length > 0) preTileSnapshot = cleanSnap
  }

  const rawFocusedWinId =
    typeof parsed?.focusedWindowId === 'string' && parsed.focusedWindowId.trim()
      ? parsed.focusedWindowId.trim()
      : null
  const rawFocusedSessionId =
    typeof parsed?.focusedSessionId === 'string' && parsed.focusedSessionId.trim()
      ? parsed.focusedSessionId.trim()
      : null
  const resolvedFocus =
    windows.length > 0
      ? resolveFocusAfterMutation(windows, rawFocusedWinId, rawFocusedSessionId)
      : { focusedWindowId: null, focusedSessionId: rawFocusedSessionId }

  const isTiled =
    Boolean(parsed?.isTiled) && preTileSnapshot !== null && windows.some(w => !w.minimized)
  const rawZCounter =
    typeof parsed?.zCounter === 'number' && Number.isFinite(parsed.zCounter)
      ? Math.max(20, Math.round(parsed.zCounter))
      : 20
  const rebased = rebaseAtlasWindowZStack(windows, rawZCounter, isTiled ? preTileSnapshot : null)
  return {
    windows: rebased.windows,
    focusedWindowId: resolvedFocus.focusedWindowId,
    focusedSessionId: resolvedFocus.focusedSessionId,
    zCounter: rebased.zCounter,
    isTiled,
    preTileSnapshot: isTiled ? rebased.preTileSnapshot : null,
  }
}

export function loadAtlasPreferences(
  storage?: StorageLike | null,
  tabStorage?: StorageLike | null,
): AtlasPersistedPreferences {
  const sharedStore = storage !== undefined ? storage : defaultStorage()
  // Per-tab window layout uses `sessionStorage` in browser so sibling tabs never overwrite each other's
  // closed windows; explicit single-storage test overrides keep reading/writing both from `storage`.
  const winStore =
    tabStorage !== undefined
      ? tabStorage
      : storage !== undefined
        ? storage
        : (defaultTabStorage() ?? sharedStore)

  const fallback: AtlasPersistedPreferences = {
    version: 1,
    lens: 'partner',
    kuiperDepth: 48,
    starStyle: 'volumetric',
    preferredWindowSize: null,
    windows: [],
    focusedWindowId: null,
    focusedSessionId: null,
    zCounter: 20,
    isTiled: false,
    preTileSnapshot: null,
  }

  let lens: AtlasLens = 'partner'
  let kuiperDepth = 48
  let starStyle: AtlasStarStyle = 'volumetric'
  let preferredWindowSize: AtlasWindowSize | null = null
  let legacyParsed: Partial<AtlasPersistedPreferences> | null = null

  if (sharedStore) {
    try {
      const raw = sharedStore.getItem(ATLAS_PERSIST_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<AtlasPersistedPreferences> | null
        if (parsed && parsed.version === 1) {
          lens = parsed.lens === 'workspace' ? 'workspace' : 'partner'
          kuiperDepth =
            typeof parsed.kuiperDepth === 'number' && Number.isFinite(parsed.kuiperDepth)
              ? clamp(Math.round(parsed.kuiperDepth), 0, 100)
              : 48
          starStyle = parsed.starStyle === 'classic' ? 'classic' : 'volumetric'
          preferredWindowSize = normalizeAtlasWindowSize(parsed.preferredWindowSize)
          legacyParsed = parsed
        }
      }
    } catch {
      // Ignore corrupt storage
    }
  }

  let winParsed: Partial<AtlasPersistedPreferences> | null = null
  if (winStore) {
    try {
      const rawTab = winStore.getItem(ATLAS_TAB_WINDOWS_STORAGE_KEY)
      if (rawTab) {
        const parsed = JSON.parse(rawTab) as (Partial<AtlasPersistedPreferences> & { readonly version?: unknown }) | null
        if (parsed && (parsed.version === 1 || parsed.version === 2)) {
          winParsed = parsed
        }
      }
    } catch {
      // Ignore corrupt tab storage
    }
  }

  const effectiveWinSource =
    winParsed ?? (storage !== undefined && tabStorage === undefined ? legacyParsed : null)
  if (!effectiveWinSource && !legacyParsed) return fallback

  const winState = parseSavedWindowsPayload(effectiveWinSource)
  return {
    version: 1,
    lens,
    kuiperDepth,
    starStyle,
    preferredWindowSize,
    ...winState,
  }
}

function requestDesktopStorageFlushBestEffort(): void {
  try {
    const desk =
      typeof window !== 'undefined'
        ? (window as Window & { readonly apsisDesktop?: { readonly flushStorage?: () => void } })
            .apsisDesktop
        : undefined
    desk?.flushStorage?.()
  } catch {
    // Ignore optional desktop bridge errors
  }
}

export function saveAtlasPreferences(
  prefs: AtlasPersistedPreferences,
  storage?: StorageLike | null,
  tabStorage?: StorageLike | null,
): void {
  const sharedStore = storage !== undefined ? storage : defaultStorage()
  const winStore =
    tabStorage !== undefined
      ? tabStorage
      : storage !== undefined
        ? storage
        : (defaultTabStorage() ?? sharedStore)

  const cleanWindows = prefs.windows.map(w => {
    const id = getAtlasWindowId(w)
    const tabs = getAtlasWindowTabs(w)
    const activeSessionId = getAtlasWindowActiveSessionId(w)
    return {
      id,
      sessionId: activeSessionId,
      tabs,
      activeSessionId,
      x: Math.round(w.x),
      y: Math.round(w.y),
      w: Math.round(w.w),
      h: Math.round(w.h),
      z: Math.round(w.z),
      minimized: Boolean(w.minimized),
    }
  })

  if (sharedStore) {
    try {
      const cleanPreferredSize = normalizeAtlasWindowSize(prefs.preferredWindowSize)
      const serialized = JSON.stringify({
        version: 1,
        lens: prefs.lens,
        kuiperDepth: prefs.kuiperDepth,
        starStyle: prefs.starStyle === 'classic' ? 'classic' : 'volumetric',
        preferredWindowSize: cleanPreferredSize,
      })
      const prevRaw = sharedStore.getItem(ATLAS_PERSIST_STORAGE_KEY)
      if (prevRaw !== serialized) {
        sharedStore.setItem(ATLAS_PERSIST_STORAGE_KEY, serialized)
        if (storage === undefined) {
          requestDesktopStorageFlushBestEffort()
        }
      }
    } catch {
      // Ignore storage quota or restricted context errors.
    }
  }

  if (winStore) {
    try {
      winStore.setItem(
        ATLAS_TAB_WINDOWS_STORAGE_KEY,
        JSON.stringify({
          version: 1,
          windows: cleanWindows,
          focusedWindowId: prefs.focusedWindowId ?? null,
          focusedSessionId: prefs.focusedSessionId,
          zCounter: prefs.zCounter,
          isTiled: prefs.isTiled,
          preTileSnapshot: prefs.preTileSnapshot,
        }),
      )
    } catch {
      // Ignore storage quota or restricted context errors.
    }
  }
}
