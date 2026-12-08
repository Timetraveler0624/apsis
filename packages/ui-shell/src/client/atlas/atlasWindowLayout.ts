import type { StorageLike } from '../shell/layout-store.js'
import { clamp } from './atlasMath.js'
import type {
  AtlasFloatingWindowState,
  AtlasLens,
  AtlasStarStyle,
  AtlasTileSnapshot,
  AtlasWindowGeometry,
  AtlasWindowsLayoutState,
} from './atlasTypes.js'

export const ATLAS_MAX_OPEN_WINDOWS = 6
export const ATLAS_MIN_WINDOW_W = 320
export const ATLAS_MIN_WINDOW_H = 280
export const ATLAS_DEFAULT_WIN_TOP_Y = 66
export const ATLAS_DEFAULT_WIN_BOTTOM_GAP = 58
export const ATLAS_DEFAULT_WIN_RIGHT_GAP = 16
export const ATLAS_DEFAULT_WIN_WIDTH_RATIO = 0.30
export const ATLAS_DEFAULT_WIN_MAX_W = 840
export const ATLAS_DEFAULT_WIN_MAX_H = 1440
export const ATLAS_PERSIST_STORAGE_KEY = 'apsis.ui-shell.atlas3d.v1'
export const ATLAS_TAB_WINDOWS_STORAGE_KEY = 'apsis.ui-shell.atlas3d.windows.v1'

export interface AtlasPersistedPreferences {
  readonly version: 1
  readonly lens: AtlasLens
  readonly kuiperDepth: number
  readonly starStyle?: AtlasStarStyle
  readonly windows: readonly AtlasFloatingWindowState[]
  readonly focusedSessionId: string | null
  readonly zCounter: number
  readonly isTiled: boolean
  readonly preTileSnapshot: AtlasTileSnapshot | null
}

export interface AtlasViewportBounds {
  readonly width: number
  readonly height: number
  readonly leftInsetPx: number
}

export function createInitialWindowsLayout(): AtlasWindowsLayoutState {
  return {
    windows: [],
    focusedSessionId: null,
    zCounter: 20,
    isTiled: false,
    preTileSnapshot: null,
  }
}

export function clampWindowGeometry(
  rect: AtlasWindowGeometry,
  viewport: AtlasViewportBounds,
): AtlasWindowGeometry {
  const maxW = Math.max(ATLAS_MIN_WINDOW_W, Math.round(viewport.width - viewport.leftInsetPx - 20))
  const maxH = Math.max(ATLAS_MIN_WINDOW_H, Math.round(viewport.height - 110))
  const w = clamp(Math.round(rect.w), ATLAS_MIN_WINDOW_W, maxW)
  const h = clamp(Math.round(rect.h), ATLAS_MIN_WINDOW_H, maxH)
  const minX = Math.max(74, viewport.leftInsetPx)
  const maxX = Math.max(minX, Math.round(viewport.width - 120))
  const minY = 60
  const maxY = Math.max(minY, Math.round(viewport.height - 68))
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
  options?: { readonly alignRight?: boolean },
): Pick<AtlasWindowGeometry, 'x' | 'y' | 'w' | 'h'> {
  const minX = Math.max(82, viewport.leftInsetPx + 4)
  const availW = Math.max(
    ATLAS_MIN_WINDOW_W,
    Math.round(viewport.width - minX - ATLAS_DEFAULT_WIN_RIGHT_GAP),
  )
  const maxClampW = Math.max(
    ATLAS_MIN_WINDOW_W,
    Math.round(viewport.width - viewport.leftInsetPx - 20),
  )
  const maxAllowedW = Math.max(ATLAS_MIN_WINDOW_W, Math.min(availW, maxClampW))
  const idealW = Math.max(360, Math.round(viewport.width * ATLAS_DEFAULT_WIN_WIDTH_RATIO))
  // Keep comfortable room for the left-framed planet & moons when a pinned drawer narrows the stage
  const cosmosFriendlyMaxW = Math.max(Math.min(380, availW), Math.round(availW * 0.64))
  const w = clamp(
    Math.min(ATLAS_DEFAULT_WIN_MAX_W, idealW, cosmosFriendlyMaxW),
    ATLAS_MIN_WINDOW_W,
    maxAllowedW,
  )

  const maxClampH = Math.max(ATLAS_MIN_WINDOW_H, Math.round(viewport.height - 110))
  const safeAvailH = Math.max(
    ATLAS_MIN_WINDOW_H,
    Math.round(viewport.height - ATLAS_DEFAULT_WIN_TOP_Y - ATLAS_DEFAULT_WIN_BOTTOM_GAP),
  )
  const h = clamp(Math.min(ATLAS_DEFAULT_WIN_MAX_H, safeAvailH), ATLAS_MIN_WINDOW_H, maxClampH)

  const cascadeIdx = visibleWindowCount % 4
  const offsetX = cascadeIdx * 28
  const offsetY = cascadeIdx * 20
  const maxX = Math.max(minX, Math.round(viewport.width - w - ATLAS_DEFAULT_WIN_RIGHT_GAP))
  const rawX = options?.alignRight
    ? viewport.width - w - ATLAS_DEFAULT_WIN_RIGHT_GAP - offsetX
    : viewport.width * 0.44 + offsetX
  const x = clamp(Math.round(rawX), minX, maxX)

  const maxY = Math.max(ATLAS_DEFAULT_WIN_TOP_Y, Math.round(viewport.height - h - 48))
  const y = clamp(Math.round(ATLAS_DEFAULT_WIN_TOP_Y + offsetY), ATLAS_DEFAULT_WIN_TOP_Y, maxY)
  return { x, y, w, h }
}

export function resolveTargetAtlasWindowGeometry(
  prev: AtlasWindowsLayoutState,
  sessionId: string,
  viewport: AtlasViewportBounds,
  options?: { readonly alignRight?: boolean },
): Pick<AtlasWindowGeometry, 'x' | 'y' | 'w' | 'h'> {
  const existing = prev.windows.find(w => w.sessionId === sessionId)
  if (existing) {
    return clampWindowGeometry(existing, viewport)
  }
  const visibleWins = prev.windows.filter(w => !w.minimized)
  return computeDefaultAtlasWindowGeometry(visibleWins.length, viewport, options)
}

export function openOrFocusAtlasWindow(
  prev: AtlasWindowsLayoutState,
  sessionId: string,
  viewport: AtlasViewportBounds,
  options?: { readonly alignRight?: boolean; readonly skipSpawnAnim?: boolean },
): { readonly state: AtlasWindowsLayoutState; readonly autoMinimizedId: string | null } {
  const existing = prev.windows.find(w => w.sessionId === sessionId)
  const nextZ = prev.zCounter + 1

  if (existing) {
    // Restoring an already minimized window while at soft cap auto-minimizes the oldest visible one
    let autoMinimizedId: string | null = null
    if (existing.minimized) {
      const visible = prev.windows.filter(w => !w.minimized)
      if (visible.length >= ATLAS_MAX_OPEN_WINDOWS) {
        const oldest = [...visible].sort((a, b) => a.z - b.z)[0]
        if (oldest) autoMinimizedId = oldest.sessionId
      }
    }
    const clampedGeom = clampWindowGeometry(existing, viewport)
    const nextWindows = prev.windows.map(w => {
      if (w.sessionId === sessionId) {
        return {
          ...w,
          ...clampedGeom,
          minimized: false,
          z: nextZ,
          animateLayout: false,
          justSpawned: false,
        }
      }
      if (autoMinimizedId && w.sessionId === autoMinimizedId) {
        return { ...w, minimized: true, animateLayout: false }
      }
      return w
    })
    return {
      state: {
        ...prev,
        windows: nextWindows,
        focusedSessionId: sessionId,
        zCounter: nextZ,
      },
      autoMinimizedId,
    }
  }

  const visibleWins = prev.windows.filter(w => !w.minimized)
  let autoMinimizedId: string | null = null
  if (visibleWins.length >= ATLAS_MAX_OPEN_WINDOWS) {
    const oldest = [...visibleWins].sort((a, b) => a.z - b.z)[0]
    if (oldest) autoMinimizedId = oldest.sessionId
  }

  const { x, y, w, h } = computeDefaultAtlasWindowGeometry(visibleWins.length, viewport, options)

  const spawned: AtlasFloatingWindowState = {
    sessionId,
    x,
    y,
    w,
    h,
    z: nextZ,
    minimized: false,
    justSpawned: options?.skipSpawnAnim !== true,
    animateLayout: false,
  }

  const updatedPrev = prev.windows.map(win =>
    autoMinimizedId && win.sessionId === autoMinimizedId
      ? { ...win, minimized: true, animateLayout: false }
      : { ...win, justSpawned: false },
  )

  return {
    state: {
      ...prev,
      windows: [...updatedPrev, spawned],
      focusedSessionId: sessionId,
      zCounter: nextZ,
      // Opening a brand-new window clears tiled state so the user can re-tile cleanly
      isTiled: false,
      preTileSnapshot: null,
    },
    autoMinimizedId,
  }
}

export function focusAtlasWindow(
  prev: AtlasWindowsLayoutState,
  sessionId: string,
): AtlasWindowsLayoutState {
  const target = prev.windows.find(w => w.sessionId === sessionId)
  if (!target) return prev
  if (prev.focusedSessionId === sessionId && target.z === prev.zCounter) return prev
  const nextZ = prev.zCounter + 1
  return {
    ...prev,
    zCounter: nextZ,
    focusedSessionId: sessionId,
    windows: prev.windows.map(w =>
      w.sessionId === sessionId ? { ...w, z: nextZ, justSpawned: false } : w,
    ),
  }
}

export function minimizeAtlasWindow(
  prev: AtlasWindowsLayoutState,
  sessionId: string,
): AtlasWindowsLayoutState {
  const nextWindows = prev.windows.map(w =>
    w.sessionId === sessionId ? { ...w, minimized: true, animateLayout: false } : w,
  )
  const hasVisible = nextWindows.some(w => !w.minimized)
  const nextFocused =
    prev.focusedSessionId === sessionId
      ? ([...nextWindows].filter(w => !w.minimized).sort((a, b) => b.z - a.z)[0]?.sessionId ?? null)
      : prev.focusedSessionId
  return {
    ...prev,
    windows: nextWindows,
    focusedSessionId: nextFocused,
    isTiled: hasVisible ? prev.isTiled : false,
    preTileSnapshot: hasVisible ? prev.preTileSnapshot : null,
  }
}

export function closeAtlasWindow(
  prev: AtlasWindowsLayoutState,
  sessionId: string,
): AtlasWindowsLayoutState {
  const nextWindows = prev.windows.filter(w => w.sessionId !== sessionId)
  const hasVisible = nextWindows.some(w => !w.minimized)
  const nextFocused =
    prev.focusedSessionId === sessionId
      ? ([...nextWindows].filter(w => !w.minimized).sort((a, b) => b.z - a.z)[0]?.sessionId ?? null)
      : prev.focusedSessionId
  return {
    ...prev,
    windows: nextWindows,
    focusedSessionId: nextFocused,
    isTiled: hasVisible ? prev.isTiled : false,
    preTileSnapshot: hasVisible ? prev.preTileSnapshot : null,
  }
}

export function closeAllAtlasWindows(prev: AtlasWindowsLayoutState): AtlasWindowsLayoutState {
  if (prev.windows.length === 0) return prev
  return {
    ...prev,
    windows: [],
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
  sessionId: string,
  nextRect: Partial<Pick<AtlasWindowGeometry, 'x' | 'y' | 'w' | 'h'>>,
  viewport: AtlasViewportBounds,
): AtlasWindowsLayoutState {
  let changed = false
  const nextWindows = prev.windows.map(win => {
    if (win.sessionId !== sessionId) return win
    const clamped = clampWindowGeometry(
      {
        x: nextRect.x ?? win.x,
        y: nextRect.y ?? win.y,
        w: nextRect.w ?? win.w,
        h: nextRect.h ?? win.h,
        z: win.z,
      },
      viewport,
    )
    if (
      clamped.x === win.x &&
      clamped.y === win.y &&
      clamped.w === win.w &&
      clamped.h === win.h
    ) {
      return win
    }
    changed = true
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
      const saved = snap[win.sessionId]
      if (!saved) return win
      if (saved.z > maxRestoredZ) maxRestoredZ = saved.z
      return {
        ...win,
        x: saved.x,
        y: saved.y,
        w: saved.w,
        h: saved.h,
        z: saved.z,
        animateLayout: !win.minimized,
        justSpawned: false,
      }
    })
    const topVisible = [...restoredWindows]
      .filter(w => !w.minimized)
      .sort((a, b) => b.z - a.z)[0]
    return {
      action: 'restored',
      count: openWins.length,
      state: {
        ...prev,
        windows: restoredWindows,
        focusedSessionId: topVisible?.sessionId ?? null,
        zCounter: maxRestoredZ,
        isTiled: false,
        preTileSnapshot: null,
      },
    }
  }

  // Snapshot pre-tile layout and compute tidy reachable grid
  const snapshot: Record<string, AtlasWindowGeometry> = {}
  for (const win of openWins) {
    snapshot[win.sessionId] = { x: win.x, y: win.y, w: win.w, h: win.h, z: win.z }
  }

  const leftPad = Math.max(86, viewport.leftInsetPx + 4)
  const rightPad = 20
  const topPad = 70
  const bottomPad = 62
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

  const posById = new Map<string, { readonly x: number; readonly y: number; readonly w: number; readonly h: number }>()
  const visibleSlots = cols * effectiveRows
  openWins.forEach((win, i) => {
    const slot = i % visibleSlots
    const overflowLayer = Math.floor(i / visibleSlots)
    const c = slot % cols
    const r = Math.floor(slot / cols)
    const rawX = leftPad + c * (cellW + gap) + overflowLayer * 22
    const rawY = topPad + r * (cellH + gap) + overflowLayer * 28
    const clampedW = Math.min(cellW, Math.max(ATLAS_MIN_WINDOW_W, viewport.width - leftPad - rightPad))
    const clampedH = Math.min(cellH, Math.max(ATLAS_MIN_WINDOW_H, viewport.height - topPad - bottomPad))
    const maxX = Math.max(leftPad, viewport.width - clampedW - 12)
    const maxY = Math.max(topPad, viewport.height - Math.min(clampedH, 120) - bottomPad)
    posById.set(win.sessionId, {
      x: clamp(Math.round(rawX), leftPad, maxX),
      y: clamp(Math.round(rawY), topPad, maxY),
      w: clampedW,
      h: clampedH,
    })
  })

  const tiledWindows = prev.windows.map(win => {
    const nextPos = posById.get(win.sessionId)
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
  const filtered = prev.windows.filter(w => validActiveSessionIds.has(w.sessionId))
  if (filtered.length === prev.windows.length) return prev
  const hasVisible = filtered.some(w => !w.minimized)
  const nextFocused =
    prev.focusedSessionId && validActiveSessionIds.has(prev.focusedSessionId)
      ? prev.focusedSessionId
      : ([...filtered].filter(w => !w.minimized).sort((a, b) => b.z - a.z)[0]?.sessionId ?? null)
  return {
    ...prev,
    windows: filtered,
    focusedSessionId: nextFocused,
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
  readonly focusedSessionId: string | null
  readonly zCounter: number
  readonly isTiled: boolean
  readonly preTileSnapshot: AtlasTileSnapshot | null
} {
  const windows: AtlasFloatingWindowState[] = []
  if (parsed && Array.isArray(parsed.windows)) {
    for (const rawWin of parsed.windows) {
      if (!rawWin || typeof rawWin !== 'object') continue
      if (
        typeof rawWin.sessionId !== 'string' ||
        !rawWin.sessionId.trim() ||
        typeof rawWin.x !== 'number' ||
        typeof rawWin.y !== 'number' ||
        typeof rawWin.w !== 'number' ||
        typeof rawWin.h !== 'number'
      ) {
        continue
      }
      windows.push({
        sessionId: rawWin.sessionId,
        x: Math.round(rawWin.x),
        y: Math.round(rawWin.y),
        w: Math.max(ATLAS_MIN_WINDOW_W, Math.round(rawWin.w)),
        h: Math.max(ATLAS_MIN_WINDOW_H, Math.round(rawWin.h)),
        z: typeof rawWin.z === 'number' && Number.isFinite(rawWin.z) ? Math.round(rawWin.z) : 20,
        minimized: Boolean(rawWin.minimized),
      })
    }
  }

  let preTileSnapshot: AtlasTileSnapshot | null = null
  if (parsed?.preTileSnapshot && typeof parsed.preTileSnapshot === 'object') {
    const cleanSnap: Record<string, AtlasWindowGeometry> = {}
    for (const [sid, geom] of Object.entries(parsed.preTileSnapshot)) {
      if (
        geom &&
        typeof geom === 'object' &&
        typeof geom.x === 'number' &&
        typeof geom.y === 'number' &&
        typeof geom.w === 'number' &&
        typeof geom.h === 'number' &&
        typeof geom.z === 'number'
      ) {
        cleanSnap[sid] = {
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

  const isTiled = Boolean(parsed?.isTiled) && preTileSnapshot !== null && windows.some(w => !w.minimized)
  return {
    windows,
    focusedSessionId: typeof parsed?.focusedSessionId === 'string' ? parsed.focusedSessionId : null,
    zCounter:
      typeof parsed?.zCounter === 'number' && Number.isFinite(parsed.zCounter)
        ? Math.max(20, Math.round(parsed.zCounter))
        : 20,
    isTiled,
    preTileSnapshot: isTiled ? preTileSnapshot : null,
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
    windows: [],
    focusedSessionId: null,
    zCounter: 20,
    isTiled: false,
    preTileSnapshot: null,
  }

  let lens: AtlasLens = 'partner'
  let kuiperDepth = 48
  let starStyle: AtlasStarStyle = 'volumetric'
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
        const parsed = JSON.parse(rawTab) as Partial<AtlasPersistedPreferences> | null
        if (parsed && parsed.version === 1) winParsed = parsed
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
    ...winState,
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

  const cleanWindows = prefs.windows.map(w => ({
    sessionId: w.sessionId,
    x: Math.round(w.x),
    y: Math.round(w.y),
    w: Math.round(w.w),
    h: Math.round(w.h),
    z: Math.round(w.z),
    minimized: Boolean(w.minimized),
  }))

  if (sharedStore) {
    try {
      sharedStore.setItem(
        ATLAS_PERSIST_STORAGE_KEY,
        JSON.stringify({
          version: 1,
          lens: prefs.lens,
          kuiperDepth: prefs.kuiperDepth,
          starStyle: prefs.starStyle === 'classic' ? 'classic' : 'volumetric',
        }),
      )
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
