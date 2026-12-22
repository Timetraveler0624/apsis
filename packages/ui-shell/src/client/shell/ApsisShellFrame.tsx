import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
} from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import { useEffectiveMotionLevel } from '../motion/index.js'
import { DESKTOP_CHROME_SYNC_EVENT } from '../theme/theme-presenter.js'
import {
  createUpstreamUniversalHasGuard,
  type UpstreamUniversalHasGuard,
} from '../theme/upstream-has-guard.js'
import {
  computeAtlasFlipTransform,
  formatAtlasFlipCssTransform,
  type AtlasSpatialTransitionState,
  type AtlasZoomRect,
} from '../atlas/atlasZoomTransition.js'
import { APSIS_BOKEH_DOTS } from './bokeh.js'
import {
  DEFAULT_SHELL_METRICS,
  LEADING_CLEARANCE_DESKTOP_PX,
  LEADING_CLEARANCE_SINGLE_PX,
  RAIL_DRAWER_GAP,
  RIGHTBAR_MIN_WIDTH,
  type PanelInfo,
  type ResolvedShellGeometry,
  type RightbarCardMode,
  type RightbarMode,
  type ShellMetrics,
  type ShellPosture,
} from './layout-store.js'
import css from './ApsisShellFrame.module.css'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

/** Ref-counted live shell mount counter so `document.body[data-apsis-root-active='true']`
 *  replaces expensive `body:has([data-apsis-root-shell])` ancestor invalidation with zero residue. */
let activeApsisShellCount = 0

/** Minimum valid measured card height (px) before caching `liveCardRectRef` for fullscreen transitions. */
const MIN_VALID_CARD_HEIGHT_PX = 40
const DEFAULT_ATLAS_ZOOM_DUR_MS = 340
const DEFAULT_ATLAS_ZOOM_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)'

function supportsWebAnimations(): boolean {
  return typeof Element !== 'undefined' && typeof Element.prototype?.animate === 'function'
}

function parseCssDurationMs(raw: string | null | undefined, fallbackMs: number): number {
  if (!raw) return fallbackMs
  const trimmed = raw.trim()
  if (!trimmed) return fallbackMs
  if (trimmed.endsWith('ms')) {
    const n = Number.parseFloat(trimmed.slice(0, -2))
    return Number.isFinite(n) && n >= 0 ? n : fallbackMs
  }
  if (trimmed.endsWith('s')) {
    const n = Number.parseFloat(trimmed.slice(0, -1))
    return Number.isFinite(n) && n >= 0 ? n * 1000 : fallbackMs
  }
  const n = Number.parseFloat(trimmed)
  return Number.isFinite(n) && n >= 0 ? n : fallbackMs
}

function readDesktopPanelTopInsetPx(el: HTMLElement | null, fallbackGapPx: number): number {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return fallbackGapPx
  }
  const target = el ?? document.documentElement
  if (!target) return fallbackGapPx
  try {
    const style = window.getComputedStyle(target)
    const rawTitlebar = Number.parseFloat(style.getPropertyValue('--apsis-titlebar-h'))
    const rawGapTop = Number.parseFloat(style.getPropertyValue('--apsis-frame-gap-top'))
    const titlebarPx = Number.isFinite(rawTitlebar) && rawTitlebar >= 0 ? rawTitlebar : 0
    const gapTopPx = Number.isFinite(rawGapTop) && rawGapTop >= 0 ? rawGapTop : fallbackGapPx
    return titlebarPx + gapTopPx
  } catch {
    return fallbackGapPx
  }
}

function dispatchDesktopChromeSync(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  try {
    if (typeof Event === 'function') {
      window.dispatchEvent(new Event(DESKTOP_CHROME_SYNC_EVENT))
    }
  } catch {
    // Ignore environments without Event constructor
  }
}

export function isDesktopFramelessTitlebarActive(doc?: Document | null): boolean {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : null)
  const root = targetDoc?.documentElement
  if (!root || typeof root.getAttribute !== 'function') return false
  const mode = root.getAttribute('data-apsis-desktop-titlebar')
  if (mode !== 'overlay' && mode !== 'inset') return false
  return root.getAttribute('data-apsis-desktop-fullscreen') !== 'true'
}

function useDesktopFramelessTitlebar(): boolean {
  const [active, setActive] = useState<boolean>(() => isDesktopFramelessTitlebarActive())

  useEffect(() => {
    if (typeof document === 'undefined') return
    const root = document.documentElement
    if (!root) return
    const sync = (): void => {
      const next = isDesktopFramelessTitlebarActive(document)
      setActive(prev => (prev === next ? prev : next))
    }
    sync()
    if (typeof MutationObserver !== 'function') return
    const observer = new MutationObserver(sync)
    observer.observe(root, {
      attributes: true,
      attributeFilter: ['data-apsis-desktop-titlebar', 'data-apsis-desktop-fullscreen'],
    })
    return () => {
      observer.disconnect()
    }
  }, [])

  return active
}

function computeAtlasExpandVisualFrom(
  sourceRect: AtlasZoomRect,
  targetRect: AtlasZoomRect,
): {
  readonly transform: string
  readonly clipPath: string
} {
  const safeToW = Math.max(1, targetRect.width)
  const safeToH = Math.max(1, targetRect.height)
  const flip = computeAtlasFlipTransform(sourceRect, targetRect)
  // Uniform scale preserves 1:1 chat prose aspect ratio (never squishes text horizontally)
  const uniformScale = Math.min(0.96, Math.max(0.76, Math.sqrt(flip.scaleX * flip.scaleY)))
  const tx = Math.round(flip.translateX * 0.14 * 100) / 100
  const ty = Math.round(flip.translateY * 0.14 * 100) / 100
  const insetTop = Math.max(0, Math.min(safeToH, Math.round(sourceRect.top - targetRect.top)))
  const insetLeft = Math.max(0, Math.min(safeToW, Math.round(sourceRect.left - targetRect.left)))
  const insetRight = Math.max(
    0,
    Math.min(safeToW, Math.round(targetRect.left + safeToW - (sourceRect.left + sourceRect.width))),
  )
  const insetBottom = Math.max(
    0,
    Math.min(safeToH, Math.round(targetRect.top + safeToH - (sourceRect.top + sourceRect.height))),
  )
  return {
    transform: `translate3d(${tx}px, ${ty}px, 0) scale(${uniformScale.toFixed(4)})`,
    clipPath: `inset(${insetTop}px ${insetRight}px ${insetBottom}px ${insetLeft}px round var(--apsis-radius-lg))`,
  }
}

function readAtlasZoomMotionSpec(el: HTMLElement | null): {
  readonly durationMs: number
  readonly easing: string
} {
  if (typeof window === 'undefined' || !el || typeof window.getComputedStyle !== 'function') {
    return {
      durationMs: DEFAULT_ATLAS_ZOOM_DUR_MS,
      easing: DEFAULT_ATLAS_ZOOM_EASE,
    }
  }
  const style = window.getComputedStyle(el)
  const durationMs = parseCssDurationMs(
    style.getPropertyValue('--apsis-atlas-zoom-dur'),
    DEFAULT_ATLAS_ZOOM_DUR_MS,
  )
  const easing = style.getPropertyValue('--apsis-atlas-zoom-ease').trim() || DEFAULT_ATLAS_ZOOM_EASE
  return { durationMs, easing }
}

function cx(...values: readonly (string | false | null | undefined)[]): string {
  return values.filter((value): value is string => Boolean(value)).join(' ')
}

export interface SessionsSnapshotLike {
  readonly byId: Readonly<
    Record<
      string,
      | {
          readonly id: string
          readonly title?: string
          readonly retainedBy?: Readonly<{ readonly mainView?: number }>
        }
      | undefined
    >
  >
}

export interface DocumentTitleProps {
  readonly productTitle: string
  readonly useSessions?: <R>(selector: (state: SessionsSnapshotLike) => R) => R
  readonly usePanelInfo?: <R>(selector: (info: PanelInfo) => R) => R
}

/**
 * Projects active session title into `document.title` when Conversation is the main panel,
 * restoring the previous document title on unmount for zero-residue hot disable.
 */
export function DocumentTitle({
  productTitle,
  useSessions,
  usePanelInfo,
}: DocumentTitleProps): null {
  const initialTitleRef = useRef<string | null>(null)
  const showSessionTitle = usePanelInfo ? usePanelInfo(info => info.activePanelId === null) : true
  const sessionTitle = useSessions
    ? useSessions((state) => {
        const current = Object.values(state.byId).find(
          session => (session?.retainedBy?.mainView ?? 0) > 0,
        )
        return !showSessionTitle || current === undefined ? undefined : current.title
      })
    : undefined

  useEffect(() => {
    if (typeof document === 'undefined') return
    if (initialTitleRef.current === null) {
      initialTitleRef.current = document.title
    }
    document.title = sessionTitle ? `${sessionTitle} — ${productTitle}` : productTitle
  }, [productTitle, sessionTitle])

  useEffect(() => {
    return () => {
      if (typeof document !== 'undefined' && initialTitleRef.current !== null) {
        document.title = initialTitleRef.current
      }
    }
  }, [])

  return null
}

interface RightbarDragHandleProps {
  readonly rightOffsetPx: number
  readonly currentWidthPx: number
  readonly maxWidthPx: number
  readonly label: string
  readonly title?: string
  readonly onStart: () => void
  readonly onDrag: (dx: number) => void
  readonly onEnd: () => void
  readonly onReset?: () => void
  readonly onStep?: (deltaPx: number) => void
}

function RightbarDragHandle({
  rightOffsetPx,
  currentWidthPx,
  maxWidthPx,
  label,
  title,
  onStart,
  onDrag,
  onEnd,
  onReset,
  onStep,
}: RightbarDragHandleProps): ReactNode {
  const [dragging, setDragging] = useState(false)
  const originX = useRef(0)
  const latestX = useRef(0)
  const frameId = useRef<number | null>(null)
  const captureRef = useRef<{ readonly el: HTMLDivElement; readonly pointerId: number } | null>(null)
  const callbacksRef = useRef({ onStart, onDrag, onEnd, onReset, onStep })
  callbacksRef.current = { onStart, onDrag, onEnd, onReset, onStep }

  const finishDrag = useCallback(() => {
    const active = captureRef.current
    if (active === null) return
    captureRef.current = null
    if (frameId.current !== null) {
      cancelAnimationFrame(frameId.current)
      frameId.current = null
    }
    if (active.el.hasPointerCapture(active.pointerId)) {
      active.el.releasePointerCapture(active.pointerId)
    }
    setDragging(false)
    callbacksRef.current.onEnd()
  }, [])

  useEffect(() => finishDrag, [finishDrag])

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || captureRef.current !== null) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    captureRef.current = { el: event.currentTarget, pointerId: event.pointerId }
    originX.current = event.clientX
    latestX.current = event.clientX
    callbacksRef.current.onStart()
    setDragging(true)
  }, [])

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (captureRef.current?.pointerId !== event.pointerId) return
    latestX.current = event.clientX
    if (frameId.current === null) {
      frameId.current = requestAnimationFrame(() => {
        frameId.current = null
        callbacksRef.current.onDrag(latestX.current - originX.current)
      })
    }
  }, [])

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (captureRef.current?.pointerId !== event.pointerId) return
      callbacksRef.current.onDrag(event.clientX - originX.current)
      finishDrag()
    },
    [finishDrag],
  )

  const handlePointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (captureRef.current?.pointerId === event.pointerId) finishDrag()
    },
    [finishDrag],
  )

  const handleDoubleClick = useCallback(() => {
    callbacksRef.current.onReset?.()
  }, [])

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 64 : 24
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      callbacksRef.current.onStep?.(step)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      callbacksRef.current.onStep?.(-step)
    } else if (event.key === 'Home' || event.key === '0') {
      event.preventDefault()
      callbacksRef.current.onReset?.()
    }
  }, [])

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={RIGHTBAR_MIN_WIDTH}
      aria-valuemax={Math.max(RIGHTBAR_MIN_WIDTH, maxWidthPx)}
      aria-valuenow={Math.round(currentWidthPx)}
      title={title ?? label}
      className={css.dragHandle}
      style={{ right: `${rightOffsetPx}px` }}
      data-apsis-resize-handle="rightbar"
      data-dragging={dragging ? 'true' : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handlePointerCancel}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
    />
  )
}

export interface ApsisShellViewProps {
  readonly geometry: ResolvedShellGeometry
  readonly metrics?: ShellMetrics
  /** Optional explicit `data-apsis-theme` override (e.g. Showcase forced theme). Omitted in live app so `:root` / `html[data-apsis-theme]` cascades naturally. */
  readonly theme?: string
  /** Top-level v0.3 spatial posture (`home` | `focus` | `page` | `atlas`). Defaults to `geometry.posture`. */
  readonly posture?: ShellPosture
  readonly drawerOpen: boolean
  readonly dragging?: boolean
  readonly animateLayout?: boolean
  readonly shellRef?: Ref<HTMLDivElement>
  readonly rightbarRef?: Ref<HTMLElement>
  readonly onCloseDrawer?: () => void
  readonly onRightbarResizeStart?: () => void
  readonly onRightbarResizeDelta?: (dx: number) => void
  readonly onRightbarResizeEnd?: () => void
  readonly onRightbarResizeReset?: () => void
  readonly onRightbarResizeStep?: (deltaPx: number) => void
  /** Legacy Batch 0/1 sidebar slot content (rendered when `railContent`/`sessionDrawerContent` are omitted). */
  readonly sidebarContent?: ReactNode
  /** v0.3 left 52px floating character & space rail. Passing this enables the spatial rail + drawer layout. */
  readonly railContent?: ReactNode
  /** v0.3 fit-content sliding / pinnable session drawer adjacent to the left rail. */
  readonly sessionDrawerContent?: ReactNode
  /** Whether the v0.3 session drawer is pinned full-height in normal flow. */
  readonly drawerPinned?: boolean
  /** Whether the unpinned v0.3 floating session drawer is currently open. */
  readonly floatingDrawerOpen?: boolean
  /** Called when clicking the backdrop outside an open unpinned v0.3 floating drawer. */
  readonly onCloseFloatingDrawer?: () => void
  /** Wide-screen rightbar card presentation (`floating-card` default vs full-height `docked-wing`). */
  readonly rightbarCardMode?: RightbarCardMode
  readonly mainContent?: ReactNode
  /** Optional active focus-mode chat overlay (e.g. Lounge group chat) rendered directly on the live Focus Rain Window stage while keeping `mainContent` (single chat) mounted & hidden underneath with zero Lexical remount. */
  readonly focusOverlayContent?: ReactNode
  /** Optional active full-page panel rendered inside `.pageShell` when `posture === 'page'` while keeping `mainContent` (conversation) mounted & hidden underneath so closing full-page panels reveals the conversation on frame 0 without remounting Lexical/MetalFx/Gooey. */
  readonly pageContent?: ReactNode
  /** Optional lightweight `.pageShell` top chrome header (sibling switcher pills + `×` close button for host/extension full-page panels). */
  readonly pageChromeHeader?: ReactNode
  readonly rightbarContent?: ReactNode
  readonly bottomContent?: ReactNode
  readonly leadingContent?: ReactNode
  readonly overlayContent?: ReactNode
  /** Optional full-bleed background layer mounted between `.far` and `.shellGrid` in home (and optionally focus) posture (Batch 3 rain canvas seam). */
  readonly homeBackgroundSlot?: ReactNode
  /** When true, keeps `homeBackgroundSlot` mounted & hidden (`display: none`) across inactive postures so the WebGL2 rain canvas hibernates at 0fps instead of cold-rebuilding on every return. */
  readonly homeBackgroundKeepAlive?: boolean
  /** When true, keeps `homeBackgroundSlot` visible & live during `'focus'` posture underneath the centered reading scrim for zero-jump Home <-> Chat window continuity (W-30 Option A). */
  readonly homeBackgroundInFocus?: boolean
  /** Optional full-bleed ambient WebGL2 backdrop mounted for centered card `'page'` windows (UX-2.5A). */
  readonly pageBackgroundSlot?: ReactNode
  /** When true, keeps `pageBackgroundSlot` mounted & hidden (`display: none`) across inactive postures so its WebGL2 canvas hibernates at 0fps instead of cold-rebuilding on each open. */
  readonly pageBackgroundKeepAlive?: boolean
  /** Optional discreet top-right home overlay (e.g. Window Environment Popover), mounted ONLY in home posture. */
  readonly homeOverlaySlot?: ReactNode
  /** Optional bottom-edge ambient aura slot (non-toast tri-state feedback). */
  readonly bottomAuraContent?: ReactNode
  /** Optional reading-edge outline slot mounted inside the focus main stage. */
  readonly edgeOutlineContent?: ReactNode
  /** Optional translucent glass `/btw` side-question floating card mounted inside the focus main stage. */
  readonly sideQuestionOverlayContent?: ReactNode
  /** Optional persistent 3D Star Atlas layer (lazy-mounted & hibernated at 0fps when inactive so Atlas <-> Focus transitions start instantaneously without WebGL cold-boot or main-tree remount). */
  readonly atlasContent?: ReactNode
  /** Optional bidirectional GPU FLIP spatial zoom transition between Star Atlas and Focus/Lounge. */
  readonly atlasTransition?: AtlasSpatialTransitionState | null
  readonly onAtlasTransitionComplete?: (seq: number) => void
  /** True while the floating zero-model onboarding card is open over the main canvas. */
  readonly onboardingCardOpen?: boolean
  readonly t?: ShellTranslate
}

interface RightbarExitState {
  readonly kind: 'float' | 'docked' | 'fullscreen'
  readonly width: number
  readonly content: ReactNode
  readonly cardTopPx?: number | null
  readonly cardBottomPx?: number | null
}

interface RightbarFullscreenTransition {
  readonly direction: 'enter' | 'exit'
  readonly phase: 'from' | 'to'
  readonly fromWidth: number
  readonly toWidth: number
  readonly fromTopPx: number | null
  readonly toTopPx: number | null
  readonly fromBottomPx: number | null
  readonly toBottomPx: number | null
  readonly holdDockedTrackW: number | null
  readonly suppressRoomTransition: boolean
}

interface PrevRightbarGeo {
  readonly mode: RightbarMode
  readonly visibleW: number
  readonly dockedTrackW: number
  readonly isFloatingCard: boolean
}

interface MeasuredCardRect {
  readonly top: number
  readonly bottom: number
}

/**
 * Pure presentational/interactive Apsis shell view shared by live `ApsisRootShell`
 * and Wave 3's standalone Showcase (zero Cordis dependency).
 */
export function ApsisShellView({
  geometry,
  metrics = DEFAULT_SHELL_METRICS,
  theme,
  posture,
  drawerOpen,
  dragging = false,
  animateLayout = false,
  shellRef,
  rightbarRef,
  onCloseDrawer,
  onRightbarResizeStart,
  onRightbarResizeDelta,
  onRightbarResizeEnd,
  onRightbarResizeReset,
  onRightbarResizeStep,
  sidebarContent,
  railContent,
  sessionDrawerContent,
  drawerPinned,
  floatingDrawerOpen = false,
  onCloseFloatingDrawer,
  rightbarCardMode,
  mainContent,
  focusOverlayContent,
  pageContent,
  pageChromeHeader,
  rightbarContent,
  bottomContent,
  leadingContent,
  overlayContent,
  homeBackgroundSlot,
  homeBackgroundKeepAlive = false,
  homeBackgroundInFocus = false,
  pageBackgroundSlot,
  pageBackgroundKeepAlive = false,
  homeOverlaySlot,
  bottomAuraContent,
  edgeOutlineContent,
  sideQuestionOverlayContent,
  atlasContent,
  atlasTransition = null,
  onAtlasTransitionComplete,
  onboardingCardOpen = false,
  t = createShellTranslator(),
}: ApsisShellViewProps): ReactNode {
  const { rightbarMode, isDrawer, sidebarCollapsed, leadingMounted } = geometry
  const motionLevel = useEffectiveMotionLevel()
  const desktopFrameless = useDesktopFramelessTitlebar()

  useIsomorphicLayoutEffect(() => {
    if (typeof document === 'undefined' || !document.body) return
    activeApsisShellCount += 1
    document.body.setAttribute('data-apsis-root-active', 'true')
    return () => {
      activeApsisShellCount = Math.max(0, activeApsisShellCount - 1)
      if (activeApsisShellCount === 0 && typeof document !== 'undefined' && document.body) {
        document.body.removeAttribute('data-apsis-root-active')
      }
    }
  }, [])

  const upstreamHasGuardRef = useRef<UpstreamUniversalHasGuard | null>(null)
  useIsomorphicLayoutEffect(() => {
    if (typeof document === 'undefined') return
    const guard = createUpstreamUniversalHasGuard(document)
    upstreamHasGuardRef.current = guard
    return () => {
      guard.dispose()
      if (upstreamHasGuardRef.current === guard) {
        upstreamHasGuardRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    upstreamHasGuardRef.current?.sync()
  }, [rightbarMode])

  const effectivePosture: ShellPosture = posture ?? geometry.posture ?? 'focus'
  const isSpatialRail = railContent !== undefined || sessionDrawerContent !== undefined
  const effectiveDrawerPinned = isSpatialRail ? Boolean(drawerPinned ?? geometry.drawerPinnedInFlow) : false
  const effectiveDrawerPinnedInFlow = effectiveDrawerPinned && !isDrawer
  const effectiveFloatingDrawerOpen =
    isSpatialRail && !effectiveDrawerPinnedInFlow && Boolean(floatingDrawerOpen)
  const effectiveRightbarCardMode: RightbarCardMode =
    rightbarMode === 'fullscreen' || rightbarMode === 'float'
      ? 'docked-wing'
      : rightbarCardMode ?? geometry.rightbarCardMode ?? 'floating-card'
  const isDockedFloatingCard =
    rightbarMode === 'docked' && effectiveRightbarCardMode === 'floating-card'

  const railW = metrics.railW ?? DEFAULT_SHELL_METRICS.railW ?? 52
  const nominalSessionDrawerW =
    geometry.sessionDrawerWidth > 0
      ? geometry.sessionDrawerWidth
      : metrics.sessionDrawerW ?? DEFAULT_SHELL_METRICS.sessionDrawerW ?? 276
  const effectiveLeftTrack = isSpatialRail
    ? effectiveDrawerPinnedInFlow
      ? geometry.spatialRailEnabled
        ? geometry.spatialLeftTrackW
        : metrics.frameGap + railW + RAIL_DRAWER_GAP + nominalSessionDrawerW
      : 0
    : geometry.sideTrack

  const baseScrimCenterX =
    isSpatialRail && !geometry.spatialRailEnabled
      ? effectiveLeftTrack + Math.max(0, geometry.mainW + geometry.sideTrack - effectiveLeftTrack) / 2
      : geometry.readColCenterX

  // Track rightbar exit transitions (`float` / `docked` / `fullscreen` -> `collapsed`),
  // strict `collapsed -> float | fullscreen` float-enter replay gating, and right-edge-anchored
  // width/rect transitions (`docked <-> fullscreen`, `float <-> fullscreen`) synchronously on frame 0.
  const roomRef = useRef<HTMLDivElement | null>(null)
  const railHostRef = useRef<HTMLDivElement | null>(null)
  const sessionDrawerRef = useRef<HTMLElement | null>(null)
  const backdropRef = useRef<HTMLDivElement | null>(null)
  const liveCardRectRef = useRef<MeasuredCardRect | null>(null)
  const prevRightbarGeoRef = useRef<PrevRightbarGeo>({
    mode: rightbarMode,
    visibleW: geometry.rightbarVisibleW,
    dockedTrackW: geometry.dockedTrackW,
    isFloatingCard: isDockedFloatingCard,
  })
  const lastRightbarWidthRef = useRef<number>(geometry.rightbarVisibleW)
  const retainedRightbarContentRef = useRef<ReactNode>(null)
  const [exitState, setExitState] = useState<RightbarExitState | null>(null)
  const [floatEnterActive, setFloatEnterActive] = useState(false)
  const [dockedEnterActive, setDockedEnterActive] = useState(false)
  const [fsTransition, setFsTransition] = useState<RightbarFullscreenTransition | null>(null)

  if (rightbarMode !== 'collapsed') {
    lastRightbarWidthRef.current = geometry.rightbarVisibleW
  }
  if (rightbarMode !== 'collapsed' && rightbarContent !== null && rightbarContent !== undefined) {
    retainedRightbarContentRef.current = rightbarContent
  }

  const prefersReducedMotion =
    motionLevel === 'off' ||
    (typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches)

  // Bidirectional GPU FLIP zoom transition (Atlas floating window <-> Fullscreen Focus / Lounge).
  // Uses single-frame synchronous Web Animations API in `useIsomorphicLayoutEffect` so the GPU
  // compositor begins interpolating on frame 0 (zero forced reflow re-render, zero double-rAF wait),
  // with a clean CSS transition fallback for environments without `Element.prototype.animate`.
  const mainSlotRef = useRef<HTMLElement | null>(null)
  const [homeHasRightbarExpandBtn, setHomeHasRightbarExpandBtn] = useState(false)
  const showHomeOverlay =
    effectivePosture === 'home' && homeOverlaySlot !== undefined && homeOverlaySlot !== null

  // Only inspect `[data-sidebar-right-expand]:not(:disabled)` while Home overlay is mounted,
  // avoiding `.main:has(...)` which would mark `<main>` with Blink subtree `:has()` invalidation in chat!
  useEffect(() => {
    if (!showHomeOverlay) {
      setHomeHasRightbarExpandBtn(false)
      return
    }
    const mainEl = mainSlotRef.current
    if (!mainEl || typeof mainEl.querySelector !== 'function') {
      setHomeHasRightbarExpandBtn(false)
      return
    }
    const sync = (): void => {
      const present = Boolean(mainEl.querySelector('[data-sidebar-right-expand]:not(:disabled)'))
      setHomeHasRightbarExpandBtn(prev => (prev === present ? prev : present))
    }
    sync()
    if (typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(sync)
    observer.observe(mainEl, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-sidebar-right-expand', 'disabled'],
    })
    return () => {
      observer.disconnect()
    }
  }, [showHomeOverlay])
  const atlasLayerRef = useRef<HTMLDivElement | null>(null)
  const expandBackdropRef = useRef<HTMLDivElement | null>(null)
  const shrinkGhostRef = useRef<HTMLDivElement | null>(null)
  const hasAtlasLayer = atlasContent !== undefined && atlasContent !== null
  const waapiSupported = supportsWebAnimations()
  const [atlasZoomPhase, setAtlasZoomPhase] = useState<'from' | 'to'>('from')
  const prevAtlasZoomSeqRef = useRef<number>(-1)
  const onAtlasTransitionCompleteRef = useRef(onAtlasTransitionComplete)
  onAtlasTransitionCompleteRef.current = onAtlasTransitionComplete

  // Invalidate any stale transition immediately if user rapidly navigated to an incompatible posture
  const transitionMatchesPosture =
    atlasTransition !== null &&
    ((atlasTransition.direction === 'expand' && effectivePosture !== 'atlas') ||
      (atlasTransition.direction === 'shrink' && effectivePosture === 'atlas'))

  const activeAtlasTransition: AtlasSpatialTransitionState | null =
    atlasTransition !== null && transitionMatchesPosture && !prefersReducedMotion
      ? atlasTransition
      : null
  const effectiveAtlasZoomPhase: 'from' | 'to' =
    activeAtlasTransition === null
      ? 'to'
      : prevAtlasZoomSeqRef.current !== activeAtlasTransition.seq
        ? 'from'
        : atlasZoomPhase

  useIsomorphicLayoutEffect(() => {
    if (atlasTransition === null) {
      prevAtlasZoomSeqRef.current = -1
      setAtlasZoomPhase('from')
      return
    }
    if (prefersReducedMotion || !transitionMatchesPosture) {
      prevAtlasZoomSeqRef.current = atlasTransition.seq
      onAtlasTransitionCompleteRef.current?.(atlasTransition.seq)
      return
    }
    if (prevAtlasZoomSeqRef.current !== atlasTransition.seq) {
      prevAtlasZoomSeqRef.current = atlasTransition.seq
      if (!waapiSupported) {
        setAtlasZoomPhase('from')
      }
    }
  }, [atlasTransition, prefersReducedMotion, transitionMatchesPosture, waapiSupported])

  // Frame-0 synchronous WAAPI launcher (real Chromium/Electron): starts GPU animations before first paint
  useIsomorphicLayoutEffect(() => {
    if (activeAtlasTransition === null || !waapiSupported) return
    const seq = activeAtlasTransition.seq
    const animations: Animation[] = []
    let completeTimer: ReturnType<typeof setTimeout> | null = null
    let finished = false

    const finish = (): void => {
      if (finished) return
      finished = true
      if (completeTimer !== null) {
        clearTimeout(completeTimer)
        completeTimer = null
      }
      onAtlasTransitionCompleteRef.current?.(seq)
    }

    const specEl =
      activeAtlasTransition.direction === 'shrink'
        ? (shrinkGhostRef.current ?? atlasLayerRef.current ?? mainSlotRef.current)
        : (mainSlotRef.current ?? atlasLayerRef.current)
    const { durationMs, easing } = readAtlasZoomMotionSpec(specEl)
    if (durationMs <= 0) {
      finish()
      return
    }

    let primaryAnim: Animation | null = null

    if (activeAtlasTransition.direction === 'expand') {
      const mainEl = mainSlotRef.current
      if (mainEl && typeof mainEl.animate === 'function') {
        const measured = mainEl.getBoundingClientRect()
        const targetRect: AtlasZoomRect =
          measured && measured.width > 10 && measured.height > 10
            ? {
                left: Math.round(measured.left),
                top: Math.round(measured.top),
                width: Math.round(measured.width),
                height: Math.round(measured.height),
              }
            : activeAtlasTransition.targetRect
        const expandFrom = computeAtlasExpandVisualFrom(activeAtlasTransition.sourceRect, targetRect)
        primaryAnim = mainEl.animate(
          [
            { transform: expandFrom.transform, clipPath: expandFrom.clipPath, opacity: 0.82 },
            {
              transform: 'translate3d(0, 0, 0) scale(1)',
              clipPath: 'inset(0px 0px 0px 0px round 0px)',
              opacity: 1,
            },
          ],
          { duration: durationMs, easing, fill: 'both' },
        )
        animations.push(primaryAnim)
      }

      const backdropEl = hasAtlasLayer ? atlasLayerRef.current : expandBackdropRef.current
      if (backdropEl && typeof backdropEl.animate === 'function') {
        const bgAnim = backdropEl.animate(
          [
            { transform: 'scale(1)', opacity: 0.96 },
            { transform: 'scale(1.055)', opacity: 0 },
          ],
          { duration: durationMs, easing, fill: 'both' },
        )
        animations.push(bgAnim)
        if (!primaryAnim) primaryAnim = bgAnim
      }
    } else {
      const ghostEl = shrinkGhostRef.current
      if (ghostEl && typeof ghostEl.animate === 'function') {
        const flip = computeAtlasFlipTransform(
          activeAtlasTransition.sourceRect,
          activeAtlasTransition.targetRect,
        )
        const fromTf = formatAtlasFlipCssTransform(flip)
        primaryAnim = ghostEl.animate(
          [
            { transform: fromTf },
            { transform: 'translate3d(0, 0, 0) scale(1, 1)' },
          ],
          { duration: durationMs, easing, fill: 'both' },
        )
        animations.push(primaryAnim)
        const fadeDelay = Math.round(durationMs * 0.54)
        const fadeDur = Math.max(1, durationMs - fadeDelay)
        animations.push(
          ghostEl.animate(
            [{ opacity: 0.94 }, { opacity: 0 }],
            { duration: fadeDur, delay: fadeDelay, easing, fill: 'both' },
          ),
        )
      }

      const stageEl = hasAtlasLayer ? atlasLayerRef.current : mainSlotRef.current
      if (stageEl && typeof stageEl.animate === 'function') {
        const stageAnim = stageEl.animate(
          [
            { transform: 'scale(1.045)', opacity: 0.38 },
            { transform: 'scale(1)', opacity: 1 },
          ],
          { duration: durationMs, easing, fill: 'both' },
        )
        animations.push(stageAnim)
        if (!primaryAnim) primaryAnim = stageAnim
      }
    }

    if (!primaryAnim) {
      finish()
      return
    }

    primaryAnim.onfinish = finish
    completeTimer = setTimeout(finish, durationMs + 90)

    return () => {
      if (completeTimer !== null) {
        clearTimeout(completeTimer)
        completeTimer = null
      }
      for (const anim of animations) {
        anim.onfinish = null
        try {
          anim.cancel()
        } catch {
          // Ignore if animation was already cleaned up
        }
      }
    }
  }, [activeAtlasTransition, hasAtlasLayer, waapiSupported])

  // CSS fallback transition driver for environments without Web Animations API (e.g. happy-dom tests)
  useEffect(() => {
    if (activeAtlasTransition === null || waapiSupported) return
    const seq = activeAtlasTransition.seq
    let raf1: number | null = null
    let stepTimer: ReturnType<typeof setTimeout> | null = null
    let completeTimer: ReturnType<typeof setTimeout> | null = null
    let finished = false

    const finish = (): void => {
      if (finished) return
      finished = true
      if (completeTimer !== null) {
        clearTimeout(completeTimer)
        completeTimer = null
      }
      onAtlasTransitionCompleteRef.current?.(seq)
    }

    const animEl =
      activeAtlasTransition.direction === 'shrink' ? shrinkGhostRef.current : mainSlotRef.current
    const onTransitionEnd = (ev: Event): void => {
      if (ev.target !== animEl) return
      const prop = (ev as TransitionEvent).propertyName
      if (prop === 'transform' || prop === 'opacity') {
        finish()
      }
    }
    animEl?.addEventListener('transitionend', onTransitionEnd)

    const startFinishFallback = (): void => {
      completeTimer = setTimeout(finish, 420)
    }

    if (typeof requestAnimationFrame === 'function') {
      raf1 = requestAnimationFrame(() => {
        raf1 = null
        setAtlasZoomPhase('to')
        startFinishFallback()
      })
    } else {
      stepTimer = setTimeout(() => {
        stepTimer = null
        setAtlasZoomPhase('to')
        startFinishFallback()
      }, 0)
    }

    return () => {
      animEl?.removeEventListener('transitionend', onTransitionEnd)
      if (raf1 !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf1)
      if (stepTimer !== null) clearTimeout(stepTimer)
      if (completeTimer !== null) clearTimeout(completeTimer)
    }
  }, [activeAtlasTransition, waapiSupported])

  const prevGeo = prevRightbarGeoRef.current
  const prevMode = prevGeo.mode

  const enteringExitKind: 'float' | 'docked' | 'fullscreen' | null =
    rightbarMode === 'collapsed'
      ? prevMode === 'float'
        ? 'float'
        : prevMode === 'fullscreen'
          ? 'fullscreen'
          : prevMode === 'docked' && animateLayout && !dragging && !prefersReducedMotion
            ? 'docked'
            : null
      : null

  const activeExit: RightbarExitState | null =
    rightbarMode !== 'collapsed'
      ? null
      : enteringExitKind !== null
        ? {
            kind: enteringExitKind,
            width: lastRightbarWidthRef.current,
            content: retainedRightbarContentRef.current,
            ...(enteringExitKind === 'docked' && prevGeo.isFloatingCard && liveCardRectRef.current
              ? {
                  cardTopPx: liveCardRectRef.current.top,
                  cardBottomPx: liveCardRectRef.current.bottom,
                }
              : {}),
          }
        : exitState

  const exitingFloat = activeExit?.kind === 'float'
  const exitingFullscreen = activeExit?.kind === 'fullscreen'
  const exitingOverlay = exitingFloat || exitingFullscreen
  const exitingDocked = activeExit?.kind === 'docked'

  const isFsEnter =
    rightbarMode === 'fullscreen' && (prevMode === 'docked' || prevMode === 'float')
  const isFsExit =
    prevMode === 'fullscreen' && (rightbarMode === 'docked' || rightbarMode === 'float')

  let enteringFsTransition: RightbarFullscreenTransition | null = null
  if ((isFsEnter || isFsExit) && animateLayout && !dragging && !prefersReducedMotion) {
    const fromWidth = prevGeo.visibleW
    const toWidth = geometry.rightbarVisibleW
    const savedCard = liveCardRectRef.current
    const useFromCardRect = isFsEnter && prevGeo.isFloatingCard && savedCard !== null
    const useToCardRect = isFsExit && isDockedFloatingCard && savedCard !== null
    const fullscreenTopPx = readDesktopPanelTopInsetPx(roomRef.current, metrics.frameGap)
    const fromTopPx = useFromCardRect ? savedCard.top : useToCardRect ? fullscreenTopPx : null
    const toTopPx = useFromCardRect ? fullscreenTopPx : useToCardRect ? savedCard.top : null
    const fromBottomPx = useFromCardRect
      ? savedCard.bottom
      : useToCardRect
        ? metrics.frameGap
        : null
    const toBottomPx = useFromCardRect
      ? metrics.frameGap
      : useToCardRect
        ? savedCard.bottom
        : null
    const cardRectChanged = fromTopPx !== toTopPx || fromBottomPx !== toBottomPx
    if (Math.abs(fromWidth - toWidth) >= 2 || cardRectChanged) {
      const involvesDocked =
        (isFsEnter && prevMode === 'docked') || (isFsExit && rightbarMode === 'docked')
      enteringFsTransition = {
        direction: isFsEnter ? 'enter' : 'exit',
        phase: 'from',
        fromWidth,
        toWidth,
        fromTopPx,
        toTopPx,
        fromBottomPx,
        toBottomPx,
        holdDockedTrackW: isFsEnter && prevMode === 'docked' ? prevGeo.dockedTrackW : null,
        suppressRoomTransition: involvesDocked,
      }
    }
  }

  const activeFsTransition: RightbarFullscreenTransition | null =
    dragging || !animateLayout || prefersReducedMotion || rightbarMode === 'collapsed'
      ? null
      : enteringFsTransition !== null
        ? enteringFsTransition
        : prevMode !== rightbarMode
          ? null
          : fsTransition

  const enteringFloatEnter =
    prevMode === 'collapsed' &&
    (rightbarMode === 'float' || rightbarMode === 'fullscreen') &&
    !dragging

  const isFloatEntering =
    activeFsTransition === null &&
    (rightbarMode === 'float' || rightbarMode === 'fullscreen') &&
    (enteringFloatEnter || floatEnterActive)

  const enteringDockedEnter =
    prevMode === 'collapsed' &&
    rightbarMode === 'docked' &&
    animateLayout &&
    !dragging &&
    !prefersReducedMotion

  const isDockedEntering =
    activeFsTransition === null &&
    rightbarMode === 'docked' &&
    (enteringDockedEnter || dockedEnterActive)

  // W-25: Suppress per-frame `.room` grid-template-columns and `.farScrim` layout transitions
  // during docked rightbar expand/collapse (matching fullscreen's single-layout-pass GPU glide).
  const suppressRoomLayoutTransition =
    Boolean(activeFsTransition?.suppressRoomTransition) || isDockedEntering || exitingDocked

  const isAtlasPosture = effectivePosture === 'atlas'
  const effectiveRightbarMode: RightbarMode = isAtlasPosture ? 'collapsed' : rightbarMode
  const effectiveDockedTrackW = isAtlasPosture
    ? 0
    : activeFsTransition?.holdDockedTrackW ?? geometry.dockedTrackW
  const scrimCenterX =
    activeFsTransition?.holdDockedTrackW !== null &&
    activeFsTransition?.holdDockedTrackW !== undefined
      ? baseScrimCenterX - (activeFsTransition.holdDockedTrackW - geometry.dockedTrackW) / 2
      : baseScrimCenterX

  useIsomorphicLayoutEffect(() => {
    if (!isDockedFloatingCard || activeFsTransition !== null) return
    const measure = (): void => {
      const roomEl = roomRef.current
      const backdropEl = backdropRef.current
      if (
        !roomEl ||
        !backdropEl ||
        typeof roomEl.getBoundingClientRect !== 'function' ||
        typeof backdropEl.getBoundingClientRect !== 'function'
      ) {
        return
      }
      const roomRect = roomEl.getBoundingClientRect()
      const backdropRect = backdropEl.getBoundingClientRect()
      if (roomRect.height <= 0 || backdropRect.height < MIN_VALID_CARD_HEIGHT_PX) return
      const minTopInsetPx = readDesktopPanelTopInsetPx(roomEl, metrics.frameGap)
      liveCardRectRef.current = {
        top: Math.max(minTopInsetPx, Math.round(backdropRect.top - roomRect.top)),
        bottom: Math.max(metrics.frameGap, Math.round(roomRect.bottom - backdropRect.bottom)),
      }
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    if (backdropRef.current) ro.observe(backdropRef.current)
    if (roomRef.current) ro.observe(roomRef.current)
    return () => {
      ro.disconnect()
    }
  }, [isDockedFloatingCard, activeFsTransition, metrics.frameGap])

  useIsomorphicLayoutEffect(() => {
    const prev = prevRightbarGeoRef.current
    prevRightbarGeoRef.current = {
      mode: rightbarMode,
      visibleW: geometry.rightbarVisibleW,
      dockedTrackW: geometry.dockedTrackW,
      isFloatingCard: isDockedFloatingCard,
    }

    if (rightbarMode === 'docked' && !isDockedFloatingCard) {
      liveCardRectRef.current = null
    }

    if (rightbarMode === 'collapsed') {
      setFsTransition(null)
      setFloatEnterActive(false)
      setDockedEnterActive(false)
      if (prev.mode === 'float' || prev.mode === 'fullscreen') {
        const snapshot = retainedRightbarContentRef.current
        retainedRightbarContentRef.current = null
        setExitState({ kind: prev.mode, width: lastRightbarWidthRef.current, content: snapshot })
      } else if (prev.mode === 'docked' && animateLayout && !dragging && !prefersReducedMotion) {
        const snapshot = retainedRightbarContentRef.current
        retainedRightbarContentRef.current = null
        const savedCard = prev.isFloatingCard ? liveCardRectRef.current : null
        setExitState({
          kind: 'docked',
          width: lastRightbarWidthRef.current,
          content: snapshot,
          ...(savedCard ? { cardTopPx: savedCard.top, cardBottomPx: savedCard.bottom } : {}),
        })
      } else if (prev.mode !== 'collapsed') {
        retainedRightbarContentRef.current = null
      }
      return
    }

    setExitState(null)

    if (dragging || !animateLayout || prefersReducedMotion) {
      setFsTransition(null)
    } else if (enteringFsTransition !== null) {
      setFsTransition(enteringFsTransition)
    } else if (
      prev.mode !== rightbarMode ||
      (prev.mode === rightbarMode && prev.visibleW !== geometry.rightbarVisibleW)
    ) {
      setFsTransition(null)
    }

    if (
      prev.mode === 'collapsed' &&
      (rightbarMode === 'float' || rightbarMode === 'fullscreen') &&
      !dragging
    ) {
      setFloatEnterActive(true)
    } else if (prev.mode !== rightbarMode || dragging) {
      setFloatEnterActive(false)
    }

    if (
      prev.mode === 'collapsed' &&
      rightbarMode === 'docked' &&
      animateLayout &&
      !dragging &&
      !prefersReducedMotion
    ) {
      setDockedEnterActive(true)
    } else if (
      prev.mode !== rightbarMode ||
      dragging ||
      !animateLayout ||
      prefersReducedMotion
    ) {
      setDockedEnterActive(false)
    }
  }, [
    rightbarMode,
    geometry.rightbarVisibleW,
    geometry.dockedTrackW,
    isDockedFloatingCard,
    animateLayout,
    dragging,
    prefersReducedMotion,
  ])

  useEffect(() => {
    if (exitState === null) return
    const fallbackMs = 280
    const timer = setTimeout(() => {
      setExitState(null)
    }, fallbackMs)
    return () => {
      clearTimeout(timer)
    }
  }, [exitState])

  useEffect(() => {
    if (fsTransition === null) return
    let raf1: number | null = null
    let raf2: number | null = null
    let stepTimer: ReturnType<typeof setTimeout> | null = null

    if (fsTransition.phase === 'from') {
      if (typeof requestAnimationFrame === 'function') {
        raf1 = requestAnimationFrame(() => {
          raf1 = null
          raf2 = requestAnimationFrame(() => {
            raf2 = null
            setFsTransition(prev =>
              prev && prev.phase === 'from' ? { ...prev, phase: 'to' } : prev,
            )
          })
        })
      } else {
        stepTimer = setTimeout(() => {
          stepTimer = null
          setFsTransition(prev =>
            prev && prev.phase === 'from' ? { ...prev, phase: 'to' } : prev,
          )
        }, 0)
      }
    }

    const fallbackTimer = setTimeout(
      () => {
        setFsTransition(null)
      },
      fsTransition.phase === 'from' ? 540 : 480,
    )

    return () => {
      if (raf1 !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf1)
      if (raf2 !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf2)
      if (stepTimer !== null) clearTimeout(stepTimer)
      clearTimeout(fallbackTimer)
    }
  }, [fsTransition])

  useEffect(() => {
    if (!floatEnterActive) return
    const timer = setTimeout(() => {
      setFloatEnterActive(false)
    }, prefersReducedMotion ? 220 : 480)
    return () => {
      clearTimeout(timer)
    }
  }, [floatEnterActive, prefersReducedMotion])

  useEffect(() => {
    if (!dockedEnterActive) return
    const timer = setTimeout(() => {
      setDockedEnterActive(false)
    }, prefersReducedMotion ? 220 : 420)
    return () => {
      clearTimeout(timer)
    }
  }, [dockedEnterActive, prefersReducedMotion])

  // W-21: Desktop non-modal floating drawer — never mount a blocking fullscreen mask on >=768px;
  // outside clicks pass straight through to underlying controls while dismissing the drawer cleanly.
  useEffect(() => {
    if (!effectiveFloatingDrawerOpen || isDrawer || !onCloseFloatingDrawer) return
    if (typeof document === 'undefined') return

    let closedInGesture = false

    const isInsideDrawerEcosystem = (target: EventTarget | null): boolean => {
      if (!target || typeof target !== 'object') return false
      const node = target as Node
      if (railHostRef.current?.contains(node)) return true
      if (sessionDrawerRef.current?.contains(node)) return true
      const el =
        typeof (target as Element).closest === 'function'
          ? (target as Element)
          : (node.parentElement ?? null)
      if (!el || typeof el.closest !== 'function') return false
      return Boolean(
        el.closest(
          '[data-apsis-slot="rail"], [data-apsis-slot="session-drawer"], [data-apsis-drawer-menu="true"], [data-apsis-modal-backdrop="true"], [data-apsis-delete-backdrop="true"], [data-apsis-rename-backdrop="true"], [data-apsis-workspace-delete-backdrop="true"], [data-apsis-workspace-delete-dialog="true"], [data-apsis-archived-modal="true"], [data-apsis-archived-backdrop="true"]',
        ),
      )
    }

    const handleOutsidePress = (event: Event): void => {
      if (closedInGesture) return
      if (isInsideDrawerEcosystem(event.target)) return
      closedInGesture = true
      onCloseFloatingDrawer()
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || closedInGesture) return
      if (
        document.querySelector(
          '[data-apsis-drawer-menu="true"], [data-apsis-modal-backdrop="true"], [data-apsis-delete-backdrop="true"], [data-apsis-rename-backdrop="true"], [data-apsis-workspace-delete-backdrop="true"], [data-apsis-workspace-delete-dialog="true"], [data-apsis-archived-modal="true"]',
        )
      ) {
        return
      }
      const active = document.activeElement as HTMLElement | null
      if (
        active &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.getAttribute('contenteditable') === 'true')
      ) {
        return
      }
      closedInGesture = true
      onCloseFloatingDrawer()
    }

    document.addEventListener('pointerdown', handleOutsidePress, true)
    document.addEventListener('mousedown', handleOutsidePress, true)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePress, true)
      document.removeEventListener('mousedown', handleOutsidePress, true)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [effectiveFloatingDrawerOpen, isDrawer, onCloseFloatingDrawer])

  const hasDesktopLeadingPair =
    typeof document !== 'undefined' && document.documentElement.hasAttribute('data-platform')
  const leadingClearancePx = leadingMounted
    ? hasDesktopLeadingPair
      ? LEADING_CLEARANCE_DESKTOP_PX
      : LEADING_CLEARANCE_SINGLE_PX
    : 0

  const sidebarHidden = isDrawer ? !drawerOpen : sidebarCollapsed
  const sideLockedW = isDrawer
    ? geometry.drawerWidth
    : Math.max(0, metrics.sideW - metrics.frameGap)

  const rightbarOverlayStyle: CSSProperties | undefined =
    activeFsTransition !== null
      ? {
          width: `${
            activeFsTransition.phase === 'from'
              ? activeFsTransition.fromWidth
              : activeFsTransition.toWidth
          }px`,
          ...(activeFsTransition.phase === 'from'
            ? activeFsTransition.fromTopPx !== null
              ? { top: `${activeFsTransition.fromTopPx}px` }
              : {}
            : activeFsTransition.toTopPx !== null
              ? { top: `${activeFsTransition.toTopPx}px` }
              : {}),
          ...(activeFsTransition.phase === 'from'
            ? activeFsTransition.fromBottomPx !== null
              ? { bottom: `${activeFsTransition.fromBottomPx}px` }
              : {}
            : activeFsTransition.toBottomPx !== null
              ? { bottom: `${activeFsTransition.toBottomPx}px` }
              : {}),
        }
      : rightbarMode === 'fullscreen'
        ? {
            width: `${geometry.rightbarVisibleW}px`,
            maxWidth: `calc(100% - ${geometry.fullscreenLeftPx + metrics.frameGap}px)`,
          }
        : rightbarMode === 'float'
          ? { width: `${geometry.rightbarVisibleW}px` }
          : exitingOverlay
            ? { width: `${activeExit.width}px` }
            : exitingDocked
              ? {
                  width: `${activeExit.width}px`,
                  ...(activeExit.cardTopPx !== null && activeExit.cardTopPx !== undefined
                    ? { top: `${activeExit.cardTopPx}px` }
                    : {}),
                  ...(activeExit.cardBottomPx !== null && activeExit.cardBottomPx !== undefined
                    ? { bottom: `${activeExit.cardBottomPx}px` }
                    : {}),
                }
              : undefined

  const rightbarBackdropStyle: CSSProperties | undefined = rightbarOverlayStyle
  const rightbarHostStyle: CSSProperties | undefined = rightbarOverlayStyle

  const rightbarInnerStyle: CSSProperties | undefined =
    activeFsTransition !== null
      ? { width: '100%' }
      : rightbarMode === 'docked'
        ? { width: `${geometry.rightbarVisibleW}px` }
        : rightbarMode === 'float' ||
            rightbarMode === 'fullscreen' ||
            exitingOverlay ||
            exitingDocked
          ? { width: '100%' }
          : undefined

  const useCardWrap = isDockedFloatingCard && activeFsTransition === null
  const rightbarTransitionAttr =
    activeFsTransition !== null ? `fullscreen-${activeFsTransition.direction}` : undefined

  const effectiveRightbarContent =
    rightbarMode !== 'collapsed'
      ? rightbarContent
      : activeExit !== null
        ? (rightbarContent ?? activeExit.content)
        : rightbarContent

  const inertProp = (active: boolean): Record<string, string | undefined> =>
    active ? { inert: '' } : {}

  const sessionDrawerVisible = effectiveDrawerPinnedInFlow || effectiveFloatingDrawerOpen
  const sessionDrawerHidden = isSpatialRail && !sessionDrawerVisible

  const atlasLayerState: 'active' | 'backdrop' | 'hidden' = !hasAtlasLayer
    ? 'hidden'
    : isAtlasPosture
      ? 'active'
      : activeAtlasTransition?.direction === 'expand'
        ? 'backdrop'
        : 'hidden'

  const atlasMainStyle: CSSProperties | undefined = (() => {
    if (!activeAtlasTransition) return undefined
    if (activeAtlasTransition.direction === 'expand') {
      if (waapiSupported) {
        return { overflow: 'hidden' }
      }
      if (effectiveAtlasZoomPhase === 'from') {
        const expandFrom = computeAtlasExpandVisualFrom(
          activeAtlasTransition.sourceRect,
          activeAtlasTransition.targetRect,
        )
        return {
          transform: expandFrom.transform,
          clipPath: expandFrom.clipPath,
          opacity: 0.82,
          overflow: 'hidden',
        }
      }
      return {
        transform: 'translate3d(0, 0, 0) scale(1)',
        clipPath: 'inset(0px 0px 0px 0px round 0px)',
        opacity: 1,
        overflow: 'hidden',
      }
    }
    // Shrink direction: when no separate `atlasContent` layer is provided, animate `.main` directly (fallback)
    if (hasAtlasLayer || waapiSupported) return undefined
    if (effectiveAtlasZoomPhase === 'from') {
      return {
        transform: 'scale(1.045)',
        opacity: 0.38,
      }
    }
    return {
      transform: 'scale(1)',
      opacity: 1,
    }
  })()

  const atlasLayerFallbackStyle: CSSProperties | undefined = (() => {
    if (!hasAtlasLayer || waapiSupported || !activeAtlasTransition) return undefined
    if (activeAtlasTransition.direction === 'shrink' && atlasLayerState === 'active') {
      if (effectiveAtlasZoomPhase === 'from') {
        return {
          transform: 'scale(1.045)',
          opacity: 0.38,
        }
      }
      return {
        transform: 'scale(1)',
        opacity: 1,
      }
    }
    return undefined
  })()

  const atlasShrinkGhostStyle: CSSProperties | undefined = (() => {
    if (!activeAtlasTransition || activeAtlasTransition.direction !== 'shrink') return undefined
    const dest = activeAtlasTransition.targetRect
    const base: CSSProperties = {
      left: `${dest.left}px`,
      top: `${dest.top}px`,
      width: `${dest.width}px`,
      height: `${dest.height}px`,
    }
    if (waapiSupported) {
      return base
    }
    if (effectiveAtlasZoomPhase === 'from') {
      const flip = computeAtlasFlipTransform(activeAtlasTransition.sourceRect, dest)
      return {
        ...base,
        transform: formatAtlasFlipCssTransform(flip),
        borderRadius: '0px',
        opacity: 0.94,
      }
    }
    return {
      ...base,
      transform: 'translate3d(0, 0, 0) scale(1, 1)',
      borderRadius: 'var(--apsis-radius-lg)',
      opacity: 0,
    }
  })()

  useEffect(() => {
    dispatchDesktopChromeSync()
    return () => {
      dispatchDesktopChromeSync()
    }
  }, [theme])

  const mainHiddenForAtlas = hasAtlasLayer && isAtlasPosture

  return (
    <div
      ref={shellRef}
      className={css.app}
      data-apsis-root-shell="active"
      data-apsis-theme={theme}
      data-apsis-motion={motionLevel}
      data-apsis-desktop-frameless={desktopFrameless ? 'true' : undefined}
      data-apsis-posture={effectivePosture}
      data-apsis-spatial-rail={isSpatialRail ? 'true' : undefined}
      data-apsis-drawer-pinned={effectiveDrawerPinnedInFlow ? 'true' : undefined}
      data-apsis-floating-drawer-open={effectiveFloatingDrawerOpen ? 'true' : undefined}
      data-apsis-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
      data-apsis-sidebar-drawer={isDrawer ? 'true' : undefined}
      data-apsis-drawer-open={isDrawer && drawerOpen ? 'true' : undefined}
      data-apsis-rightbar-mode={effectiveRightbarMode}
      data-apsis-rightbar-transition={isAtlasPosture ? undefined : rightbarTransitionAttr}
      data-apsis-onboarding-open={onboardingCardOpen ? 'true' : undefined}
      data-apsis-rightbar-transition-phase={isAtlasPosture ? undefined : activeFsTransition?.phase}
      data-apsis-suppress-room-transition={
        !isAtlasPosture && suppressRoomLayoutTransition ? 'true' : undefined
      }
      data-apsis-has-rightbar={
        rightbarContent !== undefined && rightbarContent !== null ? 'true' : undefined
      }
      data-apsis-rightbar-card-mode={effectiveRightbarCardMode}
      data-apsis-dragging={dragging ? 'true' : undefined}
      data-apsis-animating={animateLayout ? 'true' : undefined}
      data-apsis-has-atlas-layer={hasAtlasLayer ? 'true' : undefined}
      data-apsis-atlas-transition={activeAtlasTransition?.direction}
      data-apsis-atlas-transition-phase={
        activeAtlasTransition ? (waapiSupported ? 'waapi' : effectiveAtlasZoomPhase) : undefined
      }
      style={
        {
          '--dsh-frame-leading-clearance': `${leadingClearancePx}px`,
        } as CSSProperties
      }
    >
      {/* 0. Electron frameless translucent top drag band (W-04; display:none in browser & fullscreen) */}
      <div
        className={css.titlebarDragBand}
        data-apsis-desktop-drag-bar="true"
        aria-hidden="true"
      />

      {/* 1. Static GPU-isolated far-ground layer */}
      <div className={css.far} aria-hidden="true" data-apsis-far="true">
        <div className={css.farBg} />
        <div className={css.farHaze} />
        <div className={css.farHorizon} />
        <div className={css.farBokeh}>
          {APSIS_BOKEH_DOTS.map((dot, index) => (
            <span
              key={index}
              style={{
                left: `${dot.leftPct}%`,
                top: `${dot.topPct}%`,
                width: `${dot.sizePx}px`,
                height: `${dot.sizePx}px`,
                background: `radial-gradient(circle, var(--apsis-far-bokeh-${dot.colorIndex}) 0%, var(--apsis-far-bokeh-${dot.colorIndex}) 45%, transparent 72%)`,
                opacity: dot.opacity,
                filter: `blur(${dot.blurPx}px)`,
              }}
            />
          ))}
        </div>
        <div className={css.farGrain} />
      </div>

      {/* Batch 3 / W-30 full-bleed background slot (WebGL2 rain glass canvas — live in home & optionally focus for zero-jump continuity; hibernated at 0fps via display:none when inactive) */}
      {(() => {
        const homeBgActive =
          effectivePosture === 'home' || (homeBackgroundInFocus && effectivePosture === 'focus')
        if ((!homeBgActive && !homeBackgroundKeepAlive) || homeBackgroundSlot === undefined || homeBackgroundSlot === null) {
          return null
        }
        return (
          <div
            className={cx(
              css.homeBgHost,
              !homeBgActive && css.homeBgHostHidden,
            )}
            data-apsis-slot="home-background"
            data-apsis-home-bg-state={homeBgActive ? 'active' : 'hibernated'}
            hidden={!homeBgActive}
            aria-hidden="true"
          >
            {homeBackgroundSlot}
          </div>
        )
      })()}

      {/* UX-2.5A full-bleed ambient drift backdrop slot for all centered glass-card page windows (hibernated at 0fps outside 'page' posture) */}
      {(() => {
        const pageBgActive = effectivePosture === 'page'
        if ((!pageBgActive && !pageBackgroundKeepAlive) || pageBackgroundSlot === undefined || pageBackgroundSlot === null) {
          return null
        }
        return (
          <div
            className={cx(
              css.homeBgHost,
              !pageBgActive && css.homeBgHostHidden,
            )}
            data-apsis-slot="page-background"
            data-apsis-page-bg-state={pageBgActive ? 'active' : 'hibernated'}
            hidden={!pageBgActive}
            aria-hidden="true"
          >
            {pageBackgroundSlot}
          </div>
        )
      })()}

      {/* Focus reading veil & gentle peripheral vignette layered ABOVE both .far and .homeBgHost so live window scenery stays calm and readable behind chat prose */}
      <div className={css.scrimLayer} aria-hidden="true" data-apsis-scrim-layer="true">
        <div className={css.focusVignette} />
        <div
          className={css.farScrim}
          data-apsis-far-scrim="true"
          style={{
            left: `${scrimCenterX}px`,
            width: `calc(${geometry.readColW}px + var(--apsis-far-scrim-extra))`,
          }}
        />
      </div>

      {/* Optional bottom-edge tri-state ambient aura mount */}
      {bottomAuraContent !== undefined && bottomAuraContent !== null && (
        <div className={css.bottomAuraHost} data-apsis-slot="bottom-aura">
          {bottomAuraContent}
        </div>
      )}

      {/* 2. Two-row shell grid: row 1 = .room (3 columns), row 2 = shell.bottom */}
      <div className={css.shellGrid}>
        <div
          ref={roomRef}
          className={css.room}
          data-apsis-room="true"
          style={{
            gridTemplateColumns: `${effectiveLeftTrack}px minmax(0, 1fr) ${effectiveDockedTrackW}px`,
          }}
        >
          {!isSpatialRail && isDrawer && (
            <div
              className={css.drawerMask}
              data-apsis-drawer-mask="true"
              aria-hidden="true"
              onClick={drawerOpen ? onCloseDrawer : undefined}
            />
          )}

          {isSpatialRail ? (
            <>
              {railContent !== undefined && railContent !== null && (
                <div ref={railHostRef} className={css.railHost} data-apsis-slot="rail">
                  {railContent}
                </div>
              )}

              {effectiveFloatingDrawerOpen && isDrawer && onCloseFloatingDrawer && (
                <div
                  className={cx(
                    css.floatingDrawerMask,
                    css.floatingDrawerMaskDimmed,
                  )}
                  data-apsis-floating-drawer-mask="true"
                  aria-hidden="true"
                  onClick={onCloseFloatingDrawer}
                />
              )}

              {sessionDrawerContent !== undefined && sessionDrawerContent !== null && (
                <aside
                  ref={sessionDrawerRef}
                  className={cx(
                    css.sessionDrawer,
                    css.glass,
                    effectiveDrawerPinnedInFlow ? css.sessionDrawerPinned : css.sessionDrawerFloat,
                    sessionDrawerVisible && css.sessionDrawerOpen,
                  )}
                  data-apsis-slot="session-drawer"
                  data-pinned={effectiveDrawerPinnedInFlow ? 'true' : 'false'}
                  data-open={sessionDrawerVisible ? 'true' : 'false'}
                  aria-hidden={sessionDrawerHidden || undefined}
                  {...inertProp(sessionDrawerHidden)}
                >
                  <div className={css.sessionDrawerViewport}>{sessionDrawerContent}</div>
                </aside>
              )}

              {sidebarContent !== undefined && sidebarContent !== null && (
                <div
                  className={css.hiddenSidebarHost}
                  data-apsis-slot="sidebar"
                  aria-hidden="true"
                  {...inertProp(true)}
                >
                  {sidebarContent}
                </div>
              )}
            </>
          ) : (
            <aside
              className={cx(
                css.side,
                css.glass,
                isDrawer && css.sideDrawer,
                !isDrawer && sidebarCollapsed && css.sideCollapsed,
              )}
              data-apsis-slot="sidebar"
              style={isDrawer ? { width: `${geometry.drawerWidth}px` } : undefined}
              aria-hidden={sidebarHidden || undefined}
              {...inertProp(sidebarHidden)}
            >
              <div className={css.sideViewport}>
                <div className={css.sideInner} style={{ width: `${sideLockedW}px` }}>
                  {sidebarContent}
                </div>
              </div>
            </aside>
          )}

          <main
            ref={mainSlotRef}
            className={cx(
              css.main,
              isSpatialRail && !effectiveDrawerPinnedInFlow && css.mainWithFloatingRail,
              effectivePosture === 'page' && css.mainPagePosture,
              activeAtlasTransition !== null &&
                (activeAtlasTransition.direction === 'expand' || !hasAtlasLayer) &&
                css.mainAtlasZooming,
              activeAtlasTransition?.direction === 'expand' &&
                hasAtlasLayer &&
                css.mainAtlasExpandAbove,
              !waapiSupported &&
                activeAtlasTransition !== null &&
                (activeAtlasTransition.direction === 'expand' || !hasAtlasLayer) &&
                effectiveAtlasZoomPhase === 'to' &&
                css.mainAtlasZoomActive,
            )}
            style={atlasMainStyle}
            data-apsis-slot="main"
            data-apsis-drop-scope="main"
            data-apsis-drop-inactive={
              effectivePosture === 'atlas' || effectivePosture === 'page' ? 'true' : undefined
            }
            aria-hidden={
              mainHiddenForAtlas || (!isAtlasPosture && rightbarMode === 'fullscreen') || undefined
            }
            {...inertProp(
              mainHiddenForAtlas ||
                (!isSpatialRail && isDrawer && drawerOpen) ||
                (!isAtlasPosture && rightbarMode === 'fullscreen'),
            )}
          >
            {pageContent !== undefined || focusOverlayContent !== undefined ? (
              <>
                <div
                  className={cx(
                    css.mainConversationLayer,
                    (effectivePosture === 'page' ||
                      (effectivePosture === 'focus' &&
                        focusOverlayContent !== undefined &&
                        focusOverlayContent !== null)) &&
                      css.mainConversationLayerHidden,
                  )}
                  data-apsis-main-conversation-layer="true"
                  data-apsis-drop-inactive={
                    effectivePosture === 'page' ||
                    (effectivePosture === 'focus' &&
                      focusOverlayContent !== undefined &&
                      focusOverlayContent !== null)
                      ? 'true'
                      : undefined
                  }
                  aria-hidden={
                    effectivePosture === 'page' ||
                    (effectivePosture === 'focus' &&
                      focusOverlayContent !== undefined &&
                      focusOverlayContent !== null) ||
                    undefined
                  }
                  {...inertProp(
                    effectivePosture === 'page' ||
                      (effectivePosture === 'focus' &&
                        focusOverlayContent !== undefined &&
                        focusOverlayContent !== null),
                  )}
                >
                  {mainContent}
                </div>
                {effectivePosture === 'focus' &&
                  focusOverlayContent !== undefined &&
                  focusOverlayContent !== null && (
                    <div
                      className={css.mainFocusOverlayLayer}
                      data-apsis-focus-overlay="true"
                    >
                      {focusOverlayContent}
                    </div>
                  )}
                {effectivePosture === 'page' && pageContent !== null && pageContent !== undefined && (
                  <div className={cx(css.pageShell, css.glass)} data-apsis-page-shell="true">
                    <div className={css.pageShellViewport}>
                      {pageChromeHeader ? (
                        <>
                          {pageChromeHeader}
                          <div className={css.pageShellBody} data-apsis-page-shell-body="true">
                            {pageContent}
                          </div>
                        </>
                      ) : (
                        pageContent
                      )}
                    </div>
                  </div>
                )}
              </>
            ) : effectivePosture === 'page' ? (
              <div className={cx(css.pageShell, css.glass)} data-apsis-page-shell="true">
                <div className={css.pageShellViewport}>
                  {pageChromeHeader ? (
                    <>
                      {pageChromeHeader}
                      <div className={css.pageShellBody} data-apsis-page-shell-body="true">
                        {mainContent}
                      </div>
                    </>
                  ) : (
                    mainContent
                  )}
                </div>
              </div>
            ) : (
              mainContent
            )}

            {/* Electron app-region drag/no-drag resolves overlaps by DOM order, not CSS z-index:
                keep interactive absolute overlays after mainContent so header[data-window-drag] never swallows clicks. */}
            {(leadingMounted || (isSpatialRail && sidebarCollapsed)) && (
              <div
                className={cx(css.leading, isSpatialRail && css.leadingHidden)}
                data-apsis-slot="shell.leading"
                aria-hidden={isSpatialRail || undefined}
                {...inertProp(isSpatialRail || (isDrawer && drawerOpen))}
              >
                {leadingContent}
              </div>
            )}

            {showHomeOverlay && (
                <div
                  className={css.homeOverlayHost}
                  data-apsis-slot="home-overlay"
                  data-apsis-home-expand-clearance={homeHasRightbarExpandBtn ? 'true' : undefined}
                >
                  {homeOverlaySlot}
                </div>
              )}

            {edgeOutlineContent !== undefined &&
              edgeOutlineContent !== null &&
              effectivePosture === 'focus' &&
              !(focusOverlayContent !== undefined && focusOverlayContent !== null) && (
                <div className={css.edgeOutlineHost} data-apsis-slot="edge-outline">
                  {edgeOutlineContent}
                </div>
              )}

            {sideQuestionOverlayContent !== undefined &&
              sideQuestionOverlayContent !== null &&
              effectivePosture === 'focus' &&
              !(focusOverlayContent !== undefined && focusOverlayContent !== null) && (
                <div className={css.sideQuestionOverlayHost} data-apsis-slot="btw-overlay">
                  {sideQuestionOverlayContent}
                </div>
              )}
          </main>

          {hasAtlasLayer && (
            <div
              ref={atlasLayerRef}
              className={cx(
                css.atlasLayer,
                atlasLayerState === 'active' && css.atlasLayerActive,
                atlasLayerState === 'backdrop' && css.atlasLayerBackdrop,
                atlasLayerState === 'hidden' && css.atlasLayerHidden,
                !waapiSupported &&
                  atlasLayerState === 'backdrop' &&
                  effectiveAtlasZoomPhase === 'to' &&
                  css.atlasLayerBackdropExit,
                activeAtlasTransition?.direction === 'shrink' &&
                  atlasLayerState === 'active' &&
                  css.mainAtlasZooming,
                !waapiSupported &&
                  activeAtlasTransition?.direction === 'shrink' &&
                  atlasLayerState === 'active' &&
                  effectiveAtlasZoomPhase === 'to' &&
                  css.mainAtlasZoomActive,
              )}
              style={atlasLayerFallbackStyle}
              data-apsis-slot="atlas"
              data-apsis-atlas-layer-state={atlasLayerState}
              data-apsis-atlas-zoom-backdrop={atlasLayerState === 'backdrop' ? 'true' : undefined}
              aria-hidden={atlasLayerState !== 'active' || undefined}
              {...inertProp(atlasLayerState !== 'active')}
            >
              {atlasContent}
            </div>
          )}

          <div
            className={useCardWrap ? css.rightbarCardWrap : css.rightbarPassThrough}
            data-apsis-rightbar-card-wrap={useCardWrap ? 'floating-card' : undefined}
          >
            {/* Sibling crystal glass backdrop for rightbar (never wraps ui-dockkit fixed floats!) */}
            <div
              ref={backdropRef}
              className={cx(
                css.panelBackdrop,
                css.glass,
                activeFsTransition !== null && css.panelBackdropFsTransition,
                activeFsTransition?.direction === 'exit' &&
                  activeFsTransition.phase === 'to' &&
                  rightbarMode === 'docked' &&
                  css.panelBackdropFsExitToDocked,
                activeFsTransition?.phase === 'to' && css.fsTransitionActive,
                activeFsTransition === null &&
                  rightbarMode === 'docked' &&
                  (isDockedFloatingCard ? css.panelBackdropDockedCard : css.panelBackdropDocked),
                activeFsTransition === null &&
                  isDockedEntering &&
                  css.panelBackdropDockedEntering,
                activeFsTransition === null && rightbarMode === 'float' && css.panelBackdropFloat,
                activeFsTransition === null &&
                  rightbarMode === 'fullscreen' &&
                  css.panelBackdropFullscreen,
                activeFsTransition === null && isFloatEntering && css.panelBackdropFloatEntering,
                rightbarMode === 'collapsed' &&
                  !exitingOverlay &&
                  !exitingDocked &&
                  css.panelBackdropCollapsed,
                rightbarMode === 'collapsed' && exitingDocked && css.panelBackdropDockedExiting,
                rightbarMode === 'collapsed' && exitingOverlay && css.panelBackdropExiting,
              )}
              data-apsis-rightbar-backdrop={rightbarMode}
              data-apsis-rightbar-entering={isFloatEntering ? 'true' : undefined}
              data-apsis-rightbar-docked-entering={isDockedEntering ? 'true' : undefined}
              data-apsis-rightbar-transition-phase={activeFsTransition?.phase}
              aria-hidden="true"
              style={rightbarBackdropStyle}
              onAnimationEnd={
                exitingOverlay || exitingDocked
                  ? (event) => {
                      if (event.target === event.currentTarget) setExitState(null)
                    }
                  : isFloatEntering
                    ? (event) => {
                        if (event.target === event.currentTarget) setFloatEnterActive(false)
                      }
                    : isDockedEntering
                      ? (event) => {
                          if (event.target === event.currentTarget) setDockedEnterActive(false)
                        }
                      : undefined
              }
              onTransitionEnd={
                activeFsTransition !== null && activeFsTransition.phase === 'to'
                  ? (event) => {
                      if (event.target !== event.currentTarget) return
                      const widthChanged =
                        Math.abs(activeFsTransition.fromWidth - activeFsTransition.toWidth) >= 2
                      if (
                        event.propertyName === 'width' ||
                        (!widthChanged &&
                          (event.propertyName === 'top' || event.propertyName === 'bottom'))
                      ) {
                        setFsTransition(null)
                      }
                    }
                  : undefined
              }
            />

            {/* Rightbar slot container: intentionally free of backdrop-filter / transform / z-index */}
            <aside
              ref={rightbarRef}
              className={cx(
                css.rightbarHost,
                activeFsTransition !== null && css.rightbarFsTransition,
                activeFsTransition?.phase === 'to' && css.fsTransitionActive,
                activeFsTransition === null &&
                  rightbarMode === 'docked' &&
                  (isDockedFloatingCard ? css.rightbarDockedCard : css.rightbarDocked),
                activeFsTransition === null && isDockedEntering && css.rightbarDockedEntering,
                activeFsTransition === null && rightbarMode === 'float' && css.rightbarFloat,
                activeFsTransition === null &&
                  rightbarMode === 'fullscreen' &&
                  css.rightbarFullscreen,
                activeFsTransition === null && isFloatEntering && css.rightbarFloatEntering,
                rightbarMode === 'collapsed' &&
                  !exitingOverlay &&
                  !exitingDocked &&
                  css.rightbarCollapsed,
                rightbarMode === 'collapsed' && exitingDocked && css.rightbarDockedExiting,
                rightbarMode === 'collapsed' && exitingOverlay && css.rightbarFloatExiting,
              )}
              data-apsis-slot="rightbar"
              data-apsis-rightbar-surface={rightbarMode}
              data-apsis-rightbar-card={effectiveRightbarCardMode}
              data-apsis-rightbar-exiting={activeExit?.kind}
              data-apsis-rightbar-entering={isFloatEntering ? 'true' : undefined}
              data-apsis-rightbar-docked-entering={isDockedEntering ? 'true' : undefined}
              data-apsis-rightbar-transition={rightbarTransitionAttr}
              style={rightbarHostStyle}
              aria-hidden={isAtlasPosture || undefined}
              {...inertProp(isAtlasPosture || (!isSpatialRail && isDrawer && drawerOpen))}
            >
              <div
                className={cx(css.rightbarInner, useCardWrap && css.rightbarInnerCard)}
                style={rightbarInnerStyle}
              >
                {effectiveRightbarContent}
              </div>
            </aside>
          </div>

          {!isAtlasPosture &&
            (rightbarMode === 'docked' || rightbarMode === 'float') &&
            activeFsTransition === null &&
            !isDockedEntering &&
            onRightbarResizeStart &&
            onRightbarResizeDelta &&
            onRightbarResizeEnd && (
              <RightbarDragHandle
                rightOffsetPx={geometry.rightbarVisibleW + metrics.frameGap}
                currentWidthPx={geometry.rightbarVisibleW}
                maxWidthPx={geometry.rightbarMaxW}
                label={t('resize.rightbar')}
                title={t('resize.rightbarHint')}
                onStart={onRightbarResizeStart}
                onDrag={onRightbarResizeDelta}
                onEnd={onRightbarResizeEnd}
                onReset={onRightbarResizeReset}
                onStep={onRightbarResizeStep}
              />
            )}
        </div>

        <div
          className={css.bottomRow}
          data-apsis-slot="shell.bottom"
          {...inertProp(!isSpatialRail && isDrawer && drawerOpen)}
        >
          {bottomContent}
        </div>
      </div>

      {/* Legacy fallback expand backdrop when Atlas is not hosted in a persistent `atlasContent` layer */}
      {!hasAtlasLayer && activeAtlasTransition?.direction === 'expand' && (
        <div
          ref={expandBackdropRef}
          className={cx(
            css.atlasZoomBackdrop,
            !waapiSupported && effectiveAtlasZoomPhase === 'to' && css.atlasZoomBackdropExit,
          )}
          data-apsis-atlas-zoom-backdrop="true"
          aria-hidden="true"
        >
          {activeAtlasTransition.backdropDataUrl && (
            <img
              src={activeAtlasTransition.backdropDataUrl}
              alt=""
              draggable={false}
              className={css.atlasZoomBackdropImg}
            />
          )}
        </div>
      )}

      {/* Atlas FLIP shrink ghost (fullscreen glass frame contracts smoothly into the target floating window rect) */}
      {activeAtlasTransition?.direction === 'shrink' && atlasShrinkGhostStyle && (
        <div
          ref={shrinkGhostRef}
          className={cx(
            css.atlasShrinkGhost,
            !waapiSupported && effectiveAtlasZoomPhase === 'to' && css.atlasShrinkGhostActive,
          )}
          style={atlasShrinkGhostStyle}
          data-apsis-atlas-shrink-ghost="true"
          aria-hidden="true"
        >
          <div className={css.atlasShrinkGhostHead}>
            <span
              className={css.atlasShrinkGhostDot}
              style={
                activeAtlasTransition.accentColor
                  ? { backgroundColor: activeAtlasTransition.accentColor }
                  : undefined
              }
            />
            {activeAtlasTransition.title && (
              <span className={css.atlasShrinkGhostTitle}>{activeAtlasTransition.title}</span>
            )}
          </div>
          <div className={css.atlasShrinkGhostBody}>
            <span className={css.atlasShrinkGhostLine} />
            <span className={css.atlasShrinkGhostLineShort} />
          </div>
        </div>
      )}

      <div className={css.overlayLayer} data-apsis-slot="shell.overlay">
        {overlayContent}
      </div>
    </div>
  )
}
