export interface PanelInfo {
  readonly activePanelId: string | null
}

export interface HostObservable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

export type RightbarMode = 'collapsed' | 'docked' | 'float' | 'fullscreen'

/** Top-level v0.3 spatial postures (with `atlas` seam reserved for post-Phase 4). */
export type ShellPosture = 'home' | 'focus' | 'page' | 'atlas'

/** Wide-screen right wing presentation: fit-content floating card vs full-height docked wing. */
export type RightbarCardMode = 'floating-card' | 'docked-wing'

export interface ShellMetrics {
  /** `--apsis-side-w` (includes left `--apsis-frame-gap`, default 272). */
  readonly sideW: number
  /** `--apsis-panel-w` (includes right `--apsis-frame-gap`, default 324). */
  readonly panelW: number
  /** `--apsis-frame-gap` (default 12). */
  readonly frameGap: number
  /** Unitless `--apsis-panel-breakpoint` (default 1600). */
  readonly panelBreakpoint: number
  /** `--apsis-read-w` (default 704). */
  readonly readW: number
  /** `--apsis-gutter-min` (default 32). */
  readonly gutterMin: number
  /** `--apsis-rail-w` (default 52). */
  readonly railW?: number
  /** `--apsis-drawer-w` (default 276). */
  readonly sessionDrawerW?: number
}

export const DEFAULT_SHELL_METRICS: ShellMetrics = Object.freeze({
  sideW: 272,
  panelW: 372,
  frameGap: 12,
  panelBreakpoint: 1600,
  readW: 704,
  gutterMin: 32,
  railW: 52,
  sessionDrawerW: 276,
})

/** App width below which the left sidebar switches to an overlay drawer (§2.2). */
export const DRAWER_BREAKPOINT = 768
/** Native rightbar minimum visible width in px (§2.3). */
export const RIGHTBAR_MIN_WIDTH = 300
/** Wide-screen threshold above which the default rightbar expands comfortably to 420px (UX-4). */
export const RIGHTBAR_WIDE_BREAKPOINT = 1680
/** Comfortable default visible rightbar width on wide/2K displays when not manually resized. */
export const RIGHTBAR_WIDE_DEFAULT_WIDTH = 420
/** Maximum docked rightbar width as a fraction of app width (§2.3). */
export const RIGHTBAR_MAX_RATIO = 0.7
/** Minimum main conversation column width preserved when resizing a docked rightbar (UX-4 R2). */
export const RIGHTBAR_MIN_MAIN_WIDTH = 440
/** Gap in px between the 52px floating rail and the sliding/pinned session drawer (`--apsis-space-2`). */
export const RAIL_DRAWER_GAP = 8
/** localStorage key persisting the user's dragged docked rightbar visible width. */
export const RIGHTBAR_WIDTH_STORAGE_KEY = 'apsis.ui-shell.rightbarWidth.v1'
/** localStorage key persisting the user's dragged floating-overlay rightbar visible width (separate from docked to avoid wide<->narrow whiplash). */
export const RIGHTBAR_FLOAT_WIDTH_STORAGE_KEY = 'apsis.ui-shell.rightbarFloatWidth.v1'
/** localStorage key persisting whether the v0.3 session drawer is pinned full-height in flow. */
export const DRAWER_PINNED_STORAGE_KEY = 'apsis.ui-shell.drawerPinned.v1'
/** Leading clearance published for native `ConversationRoot` title row when `shell.leading` is visible. */
export const LEADING_CLEARANCE_SINGLE_PX = 56
export const LEADING_CLEARANCE_DESKTOP_PX = 84

export interface ApsisLayoutState {
  readonly panelInfo: PanelInfo
  /** Top-level v0.3 spatial posture (`home` | `focus` | `page` | `atlas`). */
  readonly posture: ShellPosture
  /** Measured width of the app root container in px (never `screen.width`). */
  readonly appWidth: number
  /** Desktop/wide sidebar collapse state (`appWidth >= 768`). */
  readonly sidebarCollapsed: boolean
  /** Overlay drawer open state (`appWidth < 768`). */
  readonly drawerOpen: boolean
  /** Whether the v0.3 left 52px floating rail + sliding/pinnable drawer mode is active. */
  readonly spatialRailEnabled: boolean
  /** Persisted pin state for the v0.3 session drawer (false = fit-content floating, true = full-height in-flow). */
  readonly drawerPinned: boolean
  /** Remembers that Ctrl+B collapsed a pinned drawer so the next Ctrl+B restores pinned state. */
  readonly drawerPinnedRestoreOnToggle: boolean
  /** Ephemeral open state of the unpinned v0.3 floating session drawer. */
  readonly floatingDrawerOpen: boolean
  /** Incrementing signal to focus & select the session drawer search box (e.g. Ctrl+K). */
  readonly drawerSearchFocusSeq: number
  /** Reported by `ui-sidebar-right` via `openRightbar` / `closeRightbar`. */
  readonly rightbarShown: boolean
  /** Reported by `ui-sidebar-right` via `openRightbar(track, fullscreen)`. */
  readonly rightbarFullscreen: boolean
  /** Wide-screen rightbar presentation (`floating-card` default vs full-height `docked-wing`). */
  readonly rightbarCardMode: RightbarCardMode
  /** Persisted visible glass width of the docked rightbar in px, or null for default (`panelW - frameGap`). */
  readonly rightbarWidth: number | null
  /** Persisted visible glass width of the floating-overlay rightbar in px, or null for default. */
  readonly rightbarFloatWidth?: number | null
  /**
   * Transient one-shot flag raised when `appWidth` crosses downward across `panelBreakpoint`
   * while docked, pulsing `canShow: false` so native `ui-sidebar-right` collapses cleanly
   * without flashing a floating panel.
   */
  readonly pendingCollapseRightbar: boolean
}

export interface ResolvedShellGeometry {
  readonly posture: ShellPosture
  readonly isDrawer: boolean
  /** Effective collapsed state passed as `sidebar` owner prop `collapsed`. */
  readonly sidebarCollapsed: boolean
  /** Whether the sidebar occupies column 1 in normal flow (`!isDrawer && !sidebarCollapsed`). */
  readonly sidebarInFlow: boolean
  /** Whether v0.3 floating 52px rail + session drawer mode is active. */
  readonly spatialRailEnabled: boolean
  /** Whether the v0.3 session drawer is pinned full-height in normal flow. */
  readonly drawerPinnedInFlow: boolean
  /** Width of the 52px floating left rail in px. */
  readonly railWidth: number
  /** Width of the v0.3 session drawer in px (clamped on narrow viewports). */
  readonly sessionDrawerWidth: number
  /** Left grid track width reserved when v0.3 session drawer is pinned in flow (0 otherwise). */
  readonly spatialLeftTrackW: number
  /** Grid column 1 width in px (`metrics.sideW` when in flow, `spatialLeftTrackW` in spatial mode, else `0`). */
  readonly sideTrack: number
  /** Visible width passed as `sidebar` owner prop `width` (`sideW - frameGap` = 260, clamped in narrow drawers). */
  readonly sidebarContentWidth: number
  /** Glass container width for drawer mode (`min(sideW - frameGap, appWidth - 2 * frameGap)`). */
  readonly drawerWidth: number
  readonly rightbarMode: RightbarMode
  /** Effective rightbar card mode (`floating-card` vs full-height `docked-wing`). */
  readonly rightbarCardMode: RightbarCardMode
  /** Grid column 3 width in px (`dockedVisibleW + frameGap` when docked, else `0`). */
  readonly dockedTrackW: number
  /** Effective visible glass panel width in px for the active rightbar mode. */
  readonly rightbarVisibleW: number
  /** Drag clamp upper bound for the current rightbar mode. */
  readonly rightbarMaxW: number
  /** Fullscreen left inset in px (`sideW + frameGap` when sidebar in flow, else `frameGap`). */
  readonly fullscreenLeftPx: number
  readonly mainX: number
  readonly mainW: number
  /** Reading column width matching `00_shell.html` (`min(readW, mainW - 2 * gutterMin)`). */
  readonly readColW: number
  /** Center X of the reading column (scrim anchor). */
  readonly readColCenterX: number
  /** Whether `shell.leading` is mounted (sidebar collapsed on desktop OR drawer mode). */
  readonly leadingMounted: boolean
  /** `canShow` owner prop passed to `rightbar` slot. */
  readonly rightbarCanShow: boolean
}

export function clampNumber(value: number, min: number, max: number): number {
  const safeMax = Math.max(min, max)
  return Math.min(safeMax, Math.max(min, Math.round(value)))
}

export function readShellMetrics(element: Element | null | undefined): ShellMetrics {
  if (!element || typeof getComputedStyle !== 'function') {
    return DEFAULT_SHELL_METRICS
  }
  const style = getComputedStyle(element)
  const readNum = (prop: string, fallback: number): number => {
    const raw = style.getPropertyValue(prop).trim()
    if (!raw) return fallback
    const parsed = Number.parseFloat(raw)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
  }
  return {
    sideW: readNum('--apsis-side-w', DEFAULT_SHELL_METRICS.sideW),
    panelW: readNum('--apsis-panel-w', DEFAULT_SHELL_METRICS.panelW),
    frameGap: readNum('--apsis-frame-gap', DEFAULT_SHELL_METRICS.frameGap),
    panelBreakpoint: readNum('--apsis-panel-breakpoint', DEFAULT_SHELL_METRICS.panelBreakpoint),
    readW: readNum('--apsis-read-w', DEFAULT_SHELL_METRICS.readW),
    gutterMin: readNum('--apsis-gutter-min', DEFAULT_SHELL_METRICS.gutterMin),
    railW: readNum('--apsis-rail-w', DEFAULT_SHELL_METRICS.railW ?? 52),
    sessionDrawerW: readNum('--apsis-drawer-w', DEFAULT_SHELL_METRICS.sessionDrawerW ?? 276),
  }
}

export function readPersistedRightbarWidth(
  storage?: StorageLike | null,
  storageKey: string = RIGHTBAR_WIDTH_STORAGE_KEY,
): number | null {
  const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!target) return null
  try {
    const raw = target.getItem(storageKey)
    if (raw === null || raw.trim() === '') return null
    const parsed = Number.parseFloat(raw)
    if (!Number.isFinite(parsed) || parsed < RIGHTBAR_MIN_WIDTH) return null
    return Math.round(parsed)
  } catch {
    return null
  }
}

export function writePersistedRightbarWidth(
  width: number,
  storage?: StorageLike | null,
  storageKey: string = RIGHTBAR_WIDTH_STORAGE_KEY,
): void {
  const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!target) return
  try {
    target.setItem(storageKey, String(Math.round(width)))
  } catch {
    // Storage quota / private mode failures keep working in-memory.
  }
}

export function clearPersistedRightbarWidth(
  storage?: StorageLike | null,
  storageKey: string = RIGHTBAR_WIDTH_STORAGE_KEY,
): void {
  const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!target) return
  try {
    if (typeof target.removeItem === 'function') {
      target.removeItem(storageKey)
    } else {
      target.setItem(storageKey, '')
    }
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function readPersistedDrawerPinned(storage?: StorageLike | null): boolean {
  const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!target) return false
  try {
    const raw = target.getItem(DRAWER_PINNED_STORAGE_KEY)
    return raw === 'true' || raw === '1'
  } catch {
    return false
  }
}

export function writePersistedDrawerPinned(pinned: boolean, storage?: StorageLike | null): void {
  const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!target) return
  try {
    target.setItem(DRAWER_PINNED_STORAGE_KEY, pinned ? 'true' : 'false')
  } catch {
    // Storage quota / private mode failures keep working in-memory.
  }
}

export function resolveShellGeometry(
  state: ApsisLayoutState,
  metrics: ShellMetrics = DEFAULT_SHELL_METRICS,
): ResolvedShellGeometry {
  const appWidth = Math.max(0, state.appWidth)
  const isDrawer = appWidth < DRAWER_BREAKPOINT
  const spatialRailEnabled = Boolean(state.spatialRailEnabled)
  const railWidth = metrics.railW ?? DEFAULT_SHELL_METRICS.railW ?? 52
  const nominalSessionDrawerW = metrics.sessionDrawerW ?? DEFAULT_SHELL_METRICS.sessionDrawerW ?? 276
  const drawerPinnedInFlow = spatialRailEnabled && !isDrawer && Boolean(state.drawerPinned)

  const sessionDrawerMaxW = Math.max(
    0,
    appWidth - (metrics.frameGap + railWidth + RAIL_DRAWER_GAP) - metrics.frameGap,
  )
  const sessionDrawerWidth = Math.max(0, Math.min(nominalSessionDrawerW, sessionDrawerMaxW))
  const spatialLeftTrackW = drawerPinnedInFlow
    ? metrics.frameGap + railWidth + RAIL_DRAWER_GAP + sessionDrawerWidth
    : 0

  const sidebarCollapsed = spatialRailEnabled
    ? !drawerPinnedInFlow && !state.floatingDrawerOpen
    : isDrawer
      ? !state.drawerOpen
      : state.sidebarCollapsed
  const sidebarInFlow = spatialRailEnabled
    ? drawerPinnedInFlow
    : !isDrawer && !state.sidebarCollapsed
  const sideTrack = spatialRailEnabled
    ? spatialLeftTrackW
    : sidebarInFlow
      ? metrics.sideW
      : 0
  const defaultSideVisible = Math.max(0, metrics.sideW - metrics.frameGap)
  const drawerWidth = Math.max(0, Math.min(defaultSideVisible, Math.max(0, appWidth - 2 * metrics.frameGap)))
  const sidebarContentWidth = spatialRailEnabled
    ? sessionDrawerWidth
    : isDrawer
      ? drawerWidth
      : sidebarInFlow
        ? defaultSideVisible
        : 0

  const isWideForDock = appWidth >= metrics.panelBreakpoint
  const rightbarMode: RightbarMode =
    !state.rightbarShown || state.pendingCollapseRightbar
      ? 'collapsed'
      : state.rightbarFullscreen || isDrawer
        ? 'fullscreen'
        : isWideForDock
          ? 'docked'
          : 'float'

  const rightbarCardMode: RightbarCardMode =
    rightbarMode === 'fullscreen'
      ? 'docked-wing'
      : state.rightbarCardMode ?? 'docked-wing'

  const baseVisibleRightbarW = Math.max(RIGHTBAR_MIN_WIDTH, metrics.panelW - metrics.frameGap)
  const defaultVisibleRightbarW =
    appWidth >= RIGHTBAR_WIDE_BREAKPOINT
      ? Math.max(baseVisibleRightbarW, RIGHTBAR_WIDE_DEFAULT_WIDTH)
      : baseVisibleRightbarW
  const preferredDockedW = state.rightbarWidth ?? defaultVisibleRightbarW
  const preferredFloatW = state.rightbarFloatWidth ?? baseVisibleRightbarW

  // Docked upper bound: 70% of appWidth AND never crushing the main reading column below RIGHTBAR_MIN_MAIN_WIDTH.
  const ratioMaxW = Math.max(RIGHTBAR_MIN_WIDTH, Math.floor(appWidth * RIGHTBAR_MAX_RATIO))
  const mainFloorMaxW = Math.max(
    RIGHTBAR_MIN_WIDTH,
    appWidth - sideTrack - metrics.frameGap - RIGHTBAR_MIN_MAIN_WIDTH,
  )
  const dockedMaxW = Math.max(
    RIGHTBAR_MIN_WIDTH,
    Math.min(ratioMaxW, mainFloorMaxW),
  )
  const dockedVisibleW = clampNumber(preferredDockedW, RIGHTBAR_MIN_WIDTH, dockedMaxW)
  const dockedTrackW = rightbarMode === 'docked' ? dockedVisibleW + metrics.frameGap : 0

  const mainX = sideTrack
  const mainW = Math.max(0, appWidth - sideTrack - dockedTrackW)

  // Float upper bound: mainW - 2 * frameGap (and never above 70% of appWidth).
  const floatRoomMaxW = Math.max(RIGHTBAR_MIN_WIDTH, mainW - 2 * metrics.frameGap)
  const floatMaxW = Math.max(RIGHTBAR_MIN_WIDTH, Math.min(ratioMaxW, floatRoomMaxW))
  const floatVisibleW = clampNumber(preferredFloatW, RIGHTBAR_MIN_WIDTH, floatMaxW)

  const fullscreenLeftPx = spatialRailEnabled
    ? drawerPinnedInFlow
      ? spatialLeftTrackW + metrics.frameGap
      : metrics.frameGap + railWidth + RAIL_DRAWER_GAP
    : sidebarInFlow
      ? metrics.sideW + metrics.frameGap
      : metrics.frameGap
  const fullscreenVisibleW = Math.max(
    RIGHTBAR_MIN_WIDTH,
    appWidth - fullscreenLeftPx - metrics.frameGap,
  )

  const rightbarVisibleW =
    rightbarMode === 'float'
      ? floatVisibleW
      : rightbarMode === 'fullscreen'
        ? fullscreenVisibleW
        : dockedVisibleW

  const rightbarMaxW = rightbarMode === 'float' ? floatMaxW : dockedMaxW
  const readColW = Math.max(0, Math.min(metrics.readW, mainW - 2 * metrics.gutterMin))
  const readColCenterX = mainX + mainW / 2
  const leadingMounted = spatialRailEnabled ? false : isDrawer || state.sidebarCollapsed
  const rightbarCanShow = !state.pendingCollapseRightbar

  return {
    posture: state.posture ?? 'focus',
    isDrawer,
    sidebarCollapsed,
    sidebarInFlow,
    spatialRailEnabled,
    drawerPinnedInFlow,
    railWidth,
    sessionDrawerWidth,
    spatialLeftTrackW,
    sideTrack,
    sidebarContentWidth,
    drawerWidth,
    rightbarMode,
    rightbarCardMode,
    dockedTrackW,
    rightbarVisibleW,
    rightbarMaxW,
    fullscreenLeftPx,
    mainX,
    mainW,
    readColW,
    readColCenterX,
    leadingMounted,
    rightbarCanShow,
  }
}

export interface ApsisLayoutStore {
  readonly state: HostObservable<ApsisLayoutState>
  readonly panelInfo: HostObservable<PanelInfo>
  getState(): ApsisLayoutState
  selectPanel(panelId: string | null): void
  retainMainPanels(registeredPanelIds: readonly string[]): void
  setPosture(posture: ShellPosture): void
  setSpatialRailEnabled(enabled: boolean): void
  setDrawerPinned(pinned: boolean): void
  toggleDrawerPinned(): void
  setFloatingDrawerOpen(open: boolean): void
  focusDrawerSearch(): void
  setRightbarCardMode(mode: RightbarCardMode): void
  toggleSidebar(): void
  closeDrawer(): void
  setAppWidth(width: number, metrics?: ShellMetrics): void
  openRightbar(track: boolean, fullscreen: boolean): void
  closeRightbar(): void
  setRightbarWidth(visiblePx: number, metrics?: ShellMetrics): void
  resetRightbarWidth(metrics?: ShellMetrics): void
  clearPendingCollapseRightbar(): void
}

export function createApsisLayoutStore(options?: {
  readonly initialWidth?: number
  readonly initialPosture?: ShellPosture
  readonly spatialRailEnabled?: boolean
  readonly initialRightbarCardMode?: RightbarCardMode
  readonly storage?: StorageLike | null
}): ApsisLayoutStore {
  const initialWidth =
    options?.initialWidth ?? (typeof window !== 'undefined' ? window.innerWidth : 1360)
  const storage = options?.storage

  let current: ApsisLayoutState = {
    panelInfo: { activePanelId: null },
    posture: options?.initialPosture ?? 'focus',
    appWidth: initialWidth,
    sidebarCollapsed: false,
    drawerOpen: false,
    spatialRailEnabled: Boolean(options?.spatialRailEnabled),
    drawerPinned: readPersistedDrawerPinned(storage),
    drawerPinnedRestoreOnToggle: false,
    floatingDrawerOpen: false,
    drawerSearchFocusSeq: 0,
    rightbarShown: false,
    rightbarFullscreen: false,
    rightbarCardMode: options?.initialRightbarCardMode ?? 'docked-wing',
    rightbarWidth: readPersistedRightbarWidth(storage, RIGHTBAR_WIDTH_STORAGE_KEY),
    rightbarFloatWidth: readPersistedRightbarWidth(storage, RIGHTBAR_FLOAT_WIDTH_STORAGE_KEY),
    pendingCollapseRightbar: false,
  }

  const stateListeners = new Set<() => void>()
  const panelListeners = new Set<() => void>()

  const commit = (next: ApsisLayoutState): void => {
    const panelChanged = current.panelInfo.activePanelId !== next.panelInfo.activePanelId
    if (
      !panelChanged &&
      current.posture === next.posture &&
      current.appWidth === next.appWidth &&
      current.sidebarCollapsed === next.sidebarCollapsed &&
      current.drawerOpen === next.drawerOpen &&
      current.spatialRailEnabled === next.spatialRailEnabled &&
      current.drawerPinned === next.drawerPinned &&
      current.drawerPinnedRestoreOnToggle === next.drawerPinnedRestoreOnToggle &&
      current.floatingDrawerOpen === next.floatingDrawerOpen &&
      current.drawerSearchFocusSeq === next.drawerSearchFocusSeq &&
      current.rightbarShown === next.rightbarShown &&
      current.rightbarFullscreen === next.rightbarFullscreen &&
      current.rightbarCardMode === next.rightbarCardMode &&
      current.rightbarWidth === next.rightbarWidth &&
      current.rightbarFloatWidth === next.rightbarFloatWidth &&
      current.pendingCollapseRightbar === next.pendingCollapseRightbar
    ) {
      return
    }
    current = next
    for (const listener of [...stateListeners]) listener()
    if (panelChanged) {
      for (const listener of [...panelListeners]) listener()
    }
  }

  const stateObservable: HostObservable<ApsisLayoutState> = {
    getSnapshot: () => current,
    subscribe: (listener) => {
      stateListeners.add(listener)
      return () => {
        stateListeners.delete(listener)
      }
    },
  }

  const panelInfoObservable: HostObservable<PanelInfo> = {
    getSnapshot: () => current.panelInfo,
    subscribe: (listener) => {
      panelListeners.add(listener)
      return () => {
        panelListeners.delete(listener)
      }
    },
  }

  return {
    state: stateObservable,
    panelInfo: panelInfoObservable,
    getState: () => current,

    selectPanel(panelId: string | null) {
      const nextPanelInfo =
        current.panelInfo.activePanelId === panelId ? current.panelInfo : { activePanelId: panelId }
      const pinnedInFlow = current.drawerPinned && current.appWidth >= DRAWER_BREAKPOINT
      commit({
        ...current,
        panelInfo: nextPanelInfo,
        drawerOpen: current.appWidth < DRAWER_BREAKPOINT ? false : current.drawerOpen,
        floatingDrawerOpen: pinnedInFlow ? current.floatingDrawerOpen : false,
      })
    },

    retainMainPanels(registeredPanelIds: readonly string[]) {
      const active = current.panelInfo.activePanelId
      if (active !== null && !registeredPanelIds.includes(active)) {
        commit({
          ...current,
          panelInfo: { activePanelId: null },
        })
      }
    },

    setPosture(posture: ShellPosture) {
      commit({
        ...current,
        posture,
        floatingDrawerOpen: posture === 'home' || posture === 'atlas' ? false : current.floatingDrawerOpen,
      })
    },

    setSpatialRailEnabled(enabled: boolean) {
      commit({
        ...current,
        spatialRailEnabled: Boolean(enabled),
      })
    },

    setDrawerPinned(pinned: boolean) {
      const nextPinned = Boolean(pinned)
      writePersistedDrawerPinned(nextPinned, storage)
      const pinnedInFlow = nextPinned && current.appWidth >= DRAWER_BREAKPOINT
      commit({
        ...current,
        drawerPinned: nextPinned,
        drawerPinnedRestoreOnToggle: false,
        floatingDrawerOpen: pinnedInFlow ? false : current.floatingDrawerOpen,
      })
    },

    toggleDrawerPinned() {
      const nextPinned = !current.drawerPinned
      writePersistedDrawerPinned(nextPinned, storage)
      const pinnedInFlow = nextPinned && current.appWidth >= DRAWER_BREAKPOINT
      commit({
        ...current,
        drawerPinned: nextPinned,
        drawerPinnedRestoreOnToggle: false,
        floatingDrawerOpen: pinnedInFlow ? false : current.floatingDrawerOpen,
      })
    },

    setFloatingDrawerOpen(open: boolean) {
      const nextOpen = Boolean(open)
      commit({
        ...current,
        floatingDrawerOpen: nextOpen,
        drawerPinnedRestoreOnToggle: nextOpen ? false : current.drawerPinnedRestoreOnToggle,
      })
    },

    focusDrawerSearch() {
      const nextSeq = current.drawerSearchFocusSeq + 1
      if (current.spatialRailEnabled) {
        const pinnedInFlow = current.drawerPinned && current.appWidth >= DRAWER_BREAKPOINT
        commit({
          ...current,
          floatingDrawerOpen: pinnedInFlow ? current.floatingDrawerOpen : true,
          drawerPinnedRestoreOnToggle: false,
          drawerSearchFocusSeq: nextSeq,
        })
        return
      }
      if (current.appWidth < DRAWER_BREAKPOINT) {
        commit({ ...current, drawerOpen: true, drawerSearchFocusSeq: nextSeq })
      } else {
        commit({ ...current, sidebarCollapsed: false, drawerSearchFocusSeq: nextSeq })
      }
    },

    setRightbarCardMode(mode: RightbarCardMode) {
      commit({
        ...current,
        rightbarCardMode: mode,
      })
    },

    toggleSidebar() {
      if (current.spatialRailEnabled) {
        const wideEnoughForPin = current.appWidth >= DRAWER_BREAKPOINT
        if (current.drawerPinned && wideEnoughForPin) {
          writePersistedDrawerPinned(false, storage)
          commit({
            ...current,
            drawerPinned: false,
            drawerPinnedRestoreOnToggle: true,
            floatingDrawerOpen: false,
          })
        } else if (
          !current.floatingDrawerOpen &&
          current.drawerPinnedRestoreOnToggle &&
          wideEnoughForPin
        ) {
          writePersistedDrawerPinned(true, storage)
          commit({
            ...current,
            drawerPinned: true,
            drawerPinnedRestoreOnToggle: false,
            floatingDrawerOpen: false,
          })
        } else {
          commit({
            ...current,
            drawerPinnedRestoreOnToggle: false,
            floatingDrawerOpen: !current.floatingDrawerOpen,
          })
        }
        return
      }
      if (current.appWidth < DRAWER_BREAKPOINT) {
        commit({ ...current, drawerOpen: !current.drawerOpen })
      } else {
        commit({ ...current, sidebarCollapsed: !current.sidebarCollapsed })
      }
    },

    closeDrawer() {
      if (!current.drawerOpen && !current.floatingDrawerOpen) return
      commit({ ...current, drawerOpen: false, floatingDrawerOpen: false })
    },

    setAppWidth(width: number, metrics: ShellMetrics = DEFAULT_SHELL_METRICS) {
      const rounded = Math.round(width)
      if (!Number.isFinite(rounded) || rounded <= 0 || rounded === current.appWidth) return

      const prevWasWide = current.appWidth >= metrics.panelBreakpoint
      const nextIsWide = rounded >= metrics.panelBreakpoint
      const crossedDrawer = (current.appWidth < DRAWER_BREAKPOINT) !== (rounded < DRAWER_BREAKPOINT)

      // §2.3: Crossing downward across 1600 while docked collapses the rightbar (never auto-reopens).
      const wasDocked = current.rightbarShown && !current.rightbarFullscreen && prevWasWide
      const shouldCollapseRightbar = wasDocked && !nextIsWide

      commit({
        ...current,
        appWidth: rounded,
        drawerOpen: crossedDrawer ? false : current.drawerOpen,
        floatingDrawerOpen: crossedDrawer ? false : current.floatingDrawerOpen,
        pendingCollapseRightbar: shouldCollapseRightbar
          ? true
          : nextIsWide
            ? false
            : current.pendingCollapseRightbar,
      })
    },

    openRightbar(_track: boolean, fullscreen: boolean) {
      commit({
        ...current,
        rightbarShown: true,
        rightbarFullscreen: fullscreen,
        pendingCollapseRightbar: false,
      })
    },

    closeRightbar() {
      commit({
        ...current,
        rightbarShown: false,
        rightbarFullscreen: false,
        pendingCollapseRightbar: false,
      })
    },

    setRightbarWidth(visiblePx: number, metrics: ShellMetrics = DEFAULT_SHELL_METRICS) {
      if (!Number.isFinite(visiblePx)) return
      const geometry = resolveShellGeometry(current, metrics)
      const clamped = clampNumber(visiblePx, RIGHTBAR_MIN_WIDTH, geometry.rightbarMaxW)
      if (geometry.rightbarMode === 'float') {
        writePersistedRightbarWidth(clamped, storage, RIGHTBAR_FLOAT_WIDTH_STORAGE_KEY)
        commit({
          ...current,
          rightbarFloatWidth: clamped,
        })
        return
      }
      writePersistedRightbarWidth(clamped, storage, RIGHTBAR_WIDTH_STORAGE_KEY)
      const defaultVisibleW = Math.max(RIGHTBAR_MIN_WIDTH, metrics.panelW - metrics.frameGap)
      const promotedCardMode: RightbarCardMode =
        clamped > defaultVisibleW ? 'docked-wing' : current.rightbarCardMode
      commit({
        ...current,
        rightbarWidth: clamped,
        rightbarCardMode: promotedCardMode,
      })
    },

    resetRightbarWidth(metrics: ShellMetrics = DEFAULT_SHELL_METRICS) {
      const geometry = resolveShellGeometry(current, metrics)
      if (geometry.rightbarMode === 'float') {
        clearPersistedRightbarWidth(storage, RIGHTBAR_FLOAT_WIDTH_STORAGE_KEY)
        commit({
          ...current,
          rightbarFloatWidth: null,
        })
        return
      }
      clearPersistedRightbarWidth(storage, RIGHTBAR_WIDTH_STORAGE_KEY)
      commit({
        ...current,
        rightbarWidth: null,
      })
    },

    clearPendingCollapseRightbar() {
      if (!current.pendingCollapseRightbar) return
      commit({
        ...current,
        pendingCollapseRightbar: false,
      })
    },
  }
}

export type RightbarEscapeAction = 'ignore' | 'close' | 'exit-fullscreen'

export interface KeyboardEventLike {
  readonly key: string
  readonly code?: string
  readonly keyCode?: number
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly altKey: boolean
  readonly shiftKey: boolean
  readonly repeat?: boolean
  readonly defaultPrevented: boolean
  readonly isComposing?: boolean
  readonly target: EventTarget | null
  getModifierState?(keyArg: string): boolean
}

export interface ShortcutCatalogBindingLike {
  readonly code: string
  readonly secondCode?: string
  readonly modifiers: readonly string[]
}

export interface ShortcutKeydownOptions {
  /**
   * Optional live lookup state from `ctx.shortcuts.catalog`:
   * - `found: false` -> fallback to default chord
   * - `found: true, binding: null` -> user explicitly unbound this shortcut (do not intercept)
   * - `found: true, binding: {...}` -> match user's effective binding (plus web-ergonomic Ctrl/Cmd+K when `session.search` still uses `KeyK`)
   */
  readonly catalogEntry?: {
    readonly found: boolean
    readonly binding: ShortcutCatalogBindingLike | null
  }
}

const RIGHTBAR_ESC_BLOCKING_SELECTOR =
  '.xterm, input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="menu"], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [data-menu-material]'

const GLOBAL_MODAL_OR_MENU_SELECTOR =
  '[role="menu"], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], [data-apsis-workspace-delete-dialog="true"]'

const NON_SIDEBAR_MODAL_SELECTOR =
  '[role="menu"], [role="dialog"][aria-modal="true"]:not([data-shortcut-modal="sidebar"]), [role="alertdialog"][aria-modal="true"], [data-apsis-workspace-delete-dialog="true"]'

const SHORTCUT_RECORDING_SELECTOR = '[data-recording="true"], [data-shortcut-recording="true"]'

interface ShortcutDocLike {
  readonly activeElement?: unknown
  readonly documentElement?: { getAttribute?(name: string): string | null } | null
  querySelector?(selector: string): unknown
}

function isShortcutRecordingActive(doc?: ShortcutDocLike | null): boolean {
  if (!doc) return false
  if (doc.documentElement?.getAttribute?.('data-apsis-shortcut-recording') === 'true') {
    return true
  }
  return Boolean(doc.querySelector?.(SHORTCUT_RECORDING_SELECTOR))
}

function isComposingOrAltGraphKeydown(event: KeyboardEventLike): boolean {
  if (event.isComposing || event.keyCode === 229 || event.key === 'Process' || event.key === 'Dead') {
    return true
  }
  if (typeof event.getModifierState === 'function' && event.getModifierState('AltGraph')) {
    return true
  }
  return false
}

function matchesShortcutBinding(
  event: KeyboardEventLike,
  binding: ShortcutCatalogBindingLike,
): boolean {
  if (binding.secondCode !== undefined) return false
  const codeMatch = event.code ? event.code === binding.code : false
  const letterMatch =
    !event.code &&
    binding.code.startsWith('Key') &&
    event.key.toLowerCase() === binding.code.slice(3).toLowerCase()
  if (!codeMatch && !letterMatch) return false

  const mods = new Set(binding.modifiers)
  const wantCtrl = mods.has('control')
  const wantMeta = mods.has('meta')
  const wantAlt = mods.has('alt')
  const wantShift = mods.has('shift')
  const wantPrimary = mods.has('primary')

  if (wantPrimary) {
    if (!(event.ctrlKey || event.metaKey)) return false
  } else {
    if (event.ctrlKey !== wantCtrl || event.metaKey !== wantMeta) return false
  }
  return event.altKey === wantAlt && event.shiftKey === wantShift
}

interface ElementLike {
  closest?(selector: string): unknown
  contains?(node: unknown): boolean
}

function asElementLike(value: unknown): ElementLike | null {
  if (value && typeof value === 'object' && ('closest' in value || 'contains' in value)) {
    return value as ElementLike
  }
  return null
}

/**
 * §7 C #4 rightbar Escape ruling:
 * - Float -> `'close'`
 * - Fullscreen -> `'exit-fullscreen'`
 * - Docked / collapsed -> `'ignore'`
 * - Focus inside `.xterm`, editable controls, independent dockkit floats, or when any menu/dialog/IME/defaultPrevented is active -> `'ignore'`.
 */
export function resolveRightbarEscapeAction(
  event: KeyboardEventLike,
  rightbarEl: ElementLike | null,
  rightbarMode: RightbarMode,
  doc?: { readonly activeElement?: unknown; querySelector?(selector: string): unknown } | null,
): RightbarEscapeAction {
  if (
    event.key !== 'Escape' ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    event.shiftKey ||
    event.repeat ||
    event.defaultPrevented ||
    event.isComposing
  ) {
    return 'ignore'
  }

  if (rightbarMode !== 'float' && rightbarMode !== 'fullscreen') {
    return 'ignore'
  }

  if (!rightbarEl || typeof rightbarEl.contains !== 'function') {
    return 'ignore'
  }

  const targetEl = asElementLike(event.target)
  const activeEl = asElementLike(doc?.activeElement)
  const focusInRightbar =
    (targetEl !== null && rightbarEl.contains(targetEl)) ||
    (activeEl !== null && rightbarEl.contains(activeEl))

  if (!focusInRightbar) {
    return 'ignore'
  }

  // Independent dockkit floating windows (`[data-dockkit-float]`) are separate surfaces.
  if (
    targetEl?.closest?.('[data-dockkit-float]') ||
    activeEl?.closest?.('[data-dockkit-float]')
  ) {
    return 'ignore'
  }

  // Skip when focus is inside terminal, editable inputs, menus, dialogs, or popovers.
  if (
    targetEl?.closest?.(RIGHTBAR_ESC_BLOCKING_SELECTOR) ||
    activeEl?.closest?.(RIGHTBAR_ESC_BLOCKING_SELECTOR)
  ) {
    return 'ignore'
  }

  // Skip if any portaled modal dialog or menu is currently open anywhere in the document.
  if (doc?.querySelector?.(GLOBAL_MODAL_OR_MENU_SELECTOR)) {
    return 'ignore'
  }

  return rightbarMode === 'float' ? 'close' : 'exit-fullscreen'
}

/**
 * Lounge Rightbar Escape ruling:
 * - Docked (desktop persistent settings panel) -> `false`
 * - Float / fullscreen -> `true` ONLY when unmodified, un-prevented, not IME-composing,
 *   and no higher modal dialog, tooltip, or `@mention` popover is currently open.
 */
export function shouldCloseLoungeRightbarOnEscape(
  event: Pick<
    KeyboardEventLike,
    'key' | 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey' | 'repeat' | 'defaultPrevented' | 'isComposing'
  > & {
    readonly keyCode?: number
  },
  options: {
    readonly rightbarOpen: boolean
    readonly rightbarMode: RightbarMode
    readonly doc?: { querySelector?(selector: string): unknown } | null
  },
): boolean {
  if (
    event.key !== 'Escape' ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    event.shiftKey ||
    event.repeat ||
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229
  ) {
    return false
  }
  if (!options.rightbarOpen) return false
  if (options.rightbarMode !== 'float' && options.rightbarMode !== 'fullscreen') return false
  const overlayQuery =
    '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], [role="tooltip"][data-apsis-lounge-portal="true"], [data-testid="lounge-mention-popover"]'
  if (options.doc?.querySelector?.(overlayQuery)) {
    return false
  }
  return true
}

/**
 * §7 C #4 `Ctrl+B` / `Cmd+B` fallback guard (yields whenever `ctx.shortcuts` already handled the event
 * or the user unbound/rebound `sidebar.left.toggle` in Settings).
 */
export function shouldHandleSidebarToggleKeydown(
  event: KeyboardEventLike,
  doc?: ShortcutDocLike | null,
  options?: ShortcutKeydownOptions,
): boolean {
  if (event.defaultPrevented || event.repeat || isComposingOrAltGraphKeydown(event)) {
    return false
  }
  if (isShortcutRecordingActive(doc)) {
    return false
  }

  const catalog = options?.catalogEntry
  if (catalog?.found) {
    if (catalog.binding === null) return false
    const matchesLive = matchesShortcutBinding(event, catalog.binding)
    const isDefaultKeyB = catalog.binding.code === 'KeyB'
    const matchesErgonomicWebB =
      isDefaultKeyB &&
      (event.code === 'KeyB' || event.key.toLowerCase() === 'b') &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey
    if (!matchesLive && !matchesErgonomicWebB) return false
  } else {
    const isKeyB = event.code === 'KeyB' || event.key.toLowerCase() === 'b'
    if (!isKeyB) return false
    const hasPrimary = event.ctrlKey || event.metaKey
    if (!hasPrimary || event.altKey || event.shiftKey) {
      return false
    }
  }

  // Match `sidebar.left.toggle` (`regions: ['page', 'editable']`): keep Ctrl+B free inside `.xterm` terminals.
  const targetEl = asElementLike(event.target)
  const activeEl = asElementLike(doc?.activeElement)
  if (targetEl?.closest?.('.xterm') || activeEl?.closest?.('.xterm')) {
    return false
  }

  // Yield to any foreground menu or modal dialog other than the sidebar drawer itself.
  if (doc?.querySelector?.(NON_SIDEBAR_MODAL_SELECTOR)) {
    return false
  }

  return true
}

/**
 * `Ctrl+K` / `Cmd+K` (plus web-safe `Ctrl+Alt+K`) guard to reveal the Apsis Session Drawer
 * and focus its search input instead of targeting the hidden native `WorkspaceBrowser`.
 * Honors user rebinding/unbinding of `session.search` in `ctx.shortcuts.catalog`.
 */
export function shouldHandleDrawerSearchKeydown(
  event: KeyboardEventLike,
  doc?: ShortcutDocLike | null,
  options?: ShortcutKeydownOptions,
): boolean {
  if (event.defaultPrevented || event.repeat || isComposingOrAltGraphKeydown(event)) {
    return false
  }
  if (isShortcutRecordingActive(doc)) {
    return false
  }

  const catalog = options?.catalogEntry
  if (catalog?.found) {
    if (catalog.binding === null) return false
    const matchesLive = matchesShortcutBinding(event, catalog.binding)
    const isDefaultKeyK = catalog.binding.code === 'KeyK'
    const matchesErgonomicK =
      isDefaultKeyK &&
      (event.code === 'KeyK' || event.key.toLowerCase() === 'k') &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey
    if (!matchesLive && !matchesErgonomicK) return false
  } else {
    const isKeyK = event.code === 'KeyK' || event.key.toLowerCase() === 'k'
    if (!isKeyK) return false
    const hasPrimary = event.ctrlKey || event.metaKey
    if (!hasPrimary || event.shiftKey) {
      return false
    }
  }

  const targetEl = asElementLike(event.target)
  const activeEl = asElementLike(doc?.activeElement)
  if (targetEl?.closest?.('.xterm') || activeEl?.closest?.('.xterm')) {
    return false
  }

  if (doc?.querySelector?.(NON_SIDEBAR_MODAL_SELECTOR)) {
    return false
  }

  return true
}
