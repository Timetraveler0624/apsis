import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
} from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import { APSIS_BOKEH_DOTS } from './bokeh.js'
import {
  DEFAULT_SHELL_METRICS,
  LEADING_CLEARANCE_DESKTOP_PX,
  LEADING_CLEARANCE_SINGLE_PX,
  RAIL_DRAWER_GAP,
  type PanelInfo,
  type ResolvedShellGeometry,
  type RightbarCardMode,
  type RightbarMode,
  type ShellMetrics,
  type ShellPosture,
} from './layout-store.js'
import css from './ApsisShellFrame.module.css'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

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
  readonly label: string
  readonly onStart: () => void
  readonly onDrag: (dx: number) => void
  readonly onEnd: () => void
}

function RightbarDragHandle({
  rightOffsetPx,
  label,
  onStart,
  onDrag,
  onEnd,
}: RightbarDragHandleProps): ReactNode {
  const [dragging, setDragging] = useState(false)
  const originX = useRef(0)
  const latestX = useRef(0)
  const frameId = useRef<number | null>(null)
  const captureRef = useRef<{ readonly el: HTMLDivElement; readonly pointerId: number } | null>(null)
  const callbacksRef = useRef({ onStart, onDrag, onEnd })
  callbacksRef.current = { onStart, onDrag, onEnd }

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

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      className={css.dragHandle}
      style={{ right: `${rightOffsetPx}px` }}
      data-apsis-resize-handle="rightbar"
      data-dragging={dragging ? 'true' : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handlePointerCancel}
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
  readonly rightbarContent?: ReactNode
  readonly bottomContent?: ReactNode
  readonly leadingContent?: ReactNode
  readonly overlayContent?: ReactNode
  /** Optional full-bleed background layer mounted between `.far` and `.shellGrid` ONLY in home posture (Batch 3 rain canvas seam). */
  readonly homeBackgroundSlot?: ReactNode
  /** Optional discreet top-right home overlay (e.g. Window Environment Popover), mounted ONLY in home posture. */
  readonly homeOverlaySlot?: ReactNode
  /** Optional bottom-edge ambient aura slot (non-toast tri-state feedback). */
  readonly bottomAuraContent?: ReactNode
  /** Optional reading-edge outline slot mounted inside the focus main stage. */
  readonly edgeOutlineContent?: ReactNode
  readonly t?: ShellTranslate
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
  sidebarContent,
  railContent,
  sessionDrawerContent,
  drawerPinned,
  floatingDrawerOpen = false,
  onCloseFloatingDrawer,
  rightbarCardMode,
  mainContent,
  rightbarContent,
  bottomContent,
  leadingContent,
  overlayContent,
  homeBackgroundSlot,
  homeOverlaySlot,
  bottomAuraContent,
  edgeOutlineContent,
  t = createShellTranslator(),
}: ApsisShellViewProps): ReactNode {
  const { rightbarMode, isDrawer, sidebarCollapsed, leadingMounted } = geometry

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

  const scrimCenterX =
    isSpatialRail && !geometry.spatialRailEnabled
      ? effectiveLeftTrack + Math.max(0, geometry.mainW + geometry.sideTrack - effectiveLeftTrack) / 2
      : geometry.readColCenterX

  // Track docked/float -> collapsed transitions synchronously on frame 0 so glass and content
  // exit together with zero instant pop-out or empty-glass pause (V7/V8/V9).
  const prevRightbarModeRef = useRef<RightbarMode>(rightbarMode)
  const lastRightbarWidthRef = useRef<number>(geometry.rightbarVisibleW)
  const retainedRightbarContentRef = useRef<ReactNode>(null)
  const [exitState, setExitState] = useState<{
    readonly kind: 'float' | 'docked'
    readonly width: number
    readonly content: ReactNode
  } | null>(null)

  if (rightbarMode === 'docked' || rightbarMode === 'float') {
    lastRightbarWidthRef.current = geometry.rightbarVisibleW
  }
  if (rightbarMode !== 'collapsed' && rightbarContent !== null && rightbarContent !== undefined) {
    retainedRightbarContentRef.current = rightbarContent
  }

  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches

  const prevMode = prevRightbarModeRef.current
  const enteringExitKind: 'float' | 'docked' | null =
    rightbarMode === 'collapsed'
      ? prevMode === 'float'
        ? 'float'
        : prevMode === 'docked' && animateLayout && !dragging && !prefersReducedMotion
          ? 'docked'
          : null
      : null

  const activeExit =
    rightbarMode !== 'collapsed'
      ? null
      : enteringExitKind !== null
        ? {
            kind: enteringExitKind,
            width: lastRightbarWidthRef.current,
            content: retainedRightbarContentRef.current,
          }
        : exitState

  const exitingFloat = activeExit?.kind === 'float'
  const exitingDocked = activeExit?.kind === 'docked'

  useIsomorphicLayoutEffect(() => {
    const prev = prevRightbarModeRef.current
    prevRightbarModeRef.current = rightbarMode
    if (rightbarMode !== 'collapsed') {
      setExitState(null)
      return
    }
    if (prev === 'float') {
      const snapshot = retainedRightbarContentRef.current
      retainedRightbarContentRef.current = null
      setExitState({ kind: 'float', width: lastRightbarWidthRef.current, content: snapshot })
    } else if (prev === 'docked' && animateLayout && !dragging && !prefersReducedMotion) {
      const snapshot = retainedRightbarContentRef.current
      retainedRightbarContentRef.current = null
      setExitState({ kind: 'docked', width: lastRightbarWidthRef.current, content: snapshot })
    } else if (prev !== 'collapsed') {
      retainedRightbarContentRef.current = null
    }
  }, [rightbarMode, animateLayout, dragging, prefersReducedMotion])

  useEffect(() => {
    if (exitState === null) return
    const fallbackMs = exitState.kind === 'float' ? 280 : 480
    const timer = setTimeout(() => {
      setExitState(null)
    }, fallbackMs)
    return () => {
      clearTimeout(timer)
    }
  }, [exitState])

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

  const rightbarBackdropStyle: CSSProperties | undefined =
    rightbarMode === 'fullscreen'
      ? { left: `${geometry.fullscreenLeftPx}px` }
      : rightbarMode === 'float'
        ? { width: `${geometry.rightbarVisibleW}px` }
        : exitingFloat
          ? { width: `${activeExit.width}px` }
          : undefined

  const rightbarHostStyle: CSSProperties | undefined =
    rightbarMode === 'fullscreen'
      ? { left: `${geometry.fullscreenLeftPx}px` }
      : rightbarMode === 'float'
        ? { width: `${geometry.rightbarVisibleW}px` }
        : exitingFloat
          ? { width: `${activeExit.width}px` }
          : undefined

  const rightbarInnerStyle: CSSProperties | undefined =
    rightbarMode === 'docked'
      ? { width: `${geometry.rightbarVisibleW}px` }
      : exitingDocked
        ? { width: `${activeExit.width}px` }
        : rightbarMode === 'float' || rightbarMode === 'fullscreen' || exitingFloat
          ? { width: '100%' }
          : undefined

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

  return (
    <div
      ref={shellRef}
      className={css.app}
      data-apsis-root-shell="active"
      data-apsis-theme={theme}
      data-apsis-posture={effectivePosture}
      data-apsis-spatial-rail={isSpatialRail ? 'true' : undefined}
      data-apsis-drawer-pinned={effectiveDrawerPinnedInFlow ? 'true' : undefined}
      data-apsis-floating-drawer-open={effectiveFloatingDrawerOpen ? 'true' : undefined}
      data-apsis-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
      data-apsis-sidebar-drawer={isDrawer ? 'true' : undefined}
      data-apsis-drawer-open={isDrawer && drawerOpen ? 'true' : undefined}
      data-apsis-rightbar-mode={rightbarMode}
      data-apsis-has-rightbar={
        rightbarContent !== undefined && rightbarContent !== null ? 'true' : undefined
      }
      data-apsis-rightbar-card-mode={effectiveRightbarCardMode}
      data-apsis-dragging={dragging ? 'true' : undefined}
      data-apsis-animating={animateLayout ? 'true' : undefined}
      style={
        {
          '--dsh-frame-leading-clearance': `${leadingClearancePx}px`,
        } as CSSProperties
      }
    >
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
        <div
          className={css.farScrim}
          data-apsis-far-scrim="true"
          style={{
            left: `${scrimCenterX}px`,
            width: `calc(${geometry.readColW}px + var(--apsis-far-scrim-extra))`,
          }}
        />
        <div className={css.farGrain} />
      </div>

      {/* Batch 3 full-bleed background slot (e.g. WebGL2 rain glass canvas — strictly mounted on home posture) */}
      {effectivePosture === 'home' &&
        homeBackgroundSlot !== undefined &&
        homeBackgroundSlot !== null && (
          <div className={css.homeBgHost} data-apsis-slot="home-background" aria-hidden="true">
            {homeBackgroundSlot}
          </div>
        )}

      {/* Optional bottom-edge tri-state ambient aura mount */}
      {bottomAuraContent !== undefined && bottomAuraContent !== null && (
        <div className={css.bottomAuraHost} data-apsis-slot="bottom-aura">
          {bottomAuraContent}
        </div>
      )}

      {/* 2. Two-row shell grid: row 1 = .room (3 columns), row 2 = shell.bottom */}
      <div className={css.shellGrid}>
        <div
          className={css.room}
          data-apsis-room="true"
          style={{
            gridTemplateColumns: `${effectiveLeftTrack}px minmax(0, 1fr) ${geometry.dockedTrackW}px`,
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
                <div className={css.railHost} data-apsis-slot="rail">
                  {railContent}
                </div>
              )}

              {effectiveFloatingDrawerOpen && onCloseFloatingDrawer && (
                <div
                  className={cx(
                    css.floatingDrawerMask,
                    isDrawer && css.floatingDrawerMaskDimmed,
                  )}
                  data-apsis-floating-drawer-mask="true"
                  aria-hidden="true"
                  onClick={onCloseFloatingDrawer}
                />
              )}

              {sessionDrawerContent !== undefined && sessionDrawerContent !== null && (
                <aside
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
            className={cx(
              css.main,
              isSpatialRail && !effectiveDrawerPinnedInFlow && css.mainWithFloatingRail,
              effectivePosture === 'page' && css.mainPagePosture,
            )}
            data-apsis-slot="main"
            aria-hidden={rightbarMode === 'fullscreen' || undefined}
            {...inertProp((!isSpatialRail && isDrawer && drawerOpen) || rightbarMode === 'fullscreen')}
          >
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

            {effectivePosture === 'home' &&
              homeOverlaySlot !== undefined &&
              homeOverlaySlot !== null && (
                <div className={css.homeOverlayHost} data-apsis-slot="home-overlay">
                  {homeOverlaySlot}
                </div>
              )}

            {edgeOutlineContent !== undefined &&
              edgeOutlineContent !== null &&
              effectivePosture === 'focus' && (
                <div className={css.edgeOutlineHost} data-apsis-slot="edge-outline">
                  {edgeOutlineContent}
                </div>
              )}

            {effectivePosture === 'page' ? (
              <div className={cx(css.pageShell, css.glass)} data-apsis-page-shell="true">
                <div className={css.pageShellViewport}>{mainContent}</div>
              </div>
            ) : (
              mainContent
            )}
          </main>

          <div
            className={isDockedFloatingCard ? css.rightbarCardWrap : css.rightbarPassThrough}
            data-apsis-rightbar-card-wrap={isDockedFloatingCard ? 'floating-card' : undefined}
          >
            {/* Sibling crystal glass backdrop for rightbar (never wraps ui-dockkit fixed floats!) */}
            <div
              className={cx(
                css.panelBackdrop,
                css.glass,
                rightbarMode === 'docked' &&
                  (isDockedFloatingCard ? css.panelBackdropDockedCard : css.panelBackdropDocked),
                rightbarMode === 'float' && css.panelBackdropFloat,
                rightbarMode === 'fullscreen' && css.panelBackdropFullscreen,
                rightbarMode === 'collapsed' &&
                  !exitingFloat &&
                  !exitingDocked &&
                  css.panelBackdropCollapsed,
                rightbarMode === 'collapsed' && exitingDocked && css.panelBackdropDockedExiting,
                rightbarMode === 'collapsed' && exitingFloat && css.panelBackdropExiting,
              )}
              data-apsis-rightbar-backdrop={rightbarMode}
              aria-hidden="true"
              style={rightbarBackdropStyle}
              onAnimationEnd={
                exitingFloat
                  ? (event) => {
                      if (event.target === event.currentTarget) setExitState(null)
                    }
                  : undefined
              }
              onTransitionEnd={
                exitingDocked
                  ? (event) => {
                      if (event.target === event.currentTarget && event.propertyName === 'opacity') {
                        setExitState(null)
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
                rightbarMode === 'docked' &&
                  (isDockedFloatingCard ? css.rightbarDockedCard : css.rightbarDocked),
                rightbarMode === 'float' && css.rightbarFloat,
                rightbarMode === 'fullscreen' && css.rightbarFullscreen,
                rightbarMode === 'collapsed' &&
                  !exitingFloat &&
                  !exitingDocked &&
                  css.rightbarCollapsed,
                rightbarMode === 'collapsed' && exitingDocked && css.rightbarDockedExiting,
                rightbarMode === 'collapsed' && exitingFloat && css.rightbarFloatExiting,
              )}
              data-apsis-slot="rightbar"
              data-apsis-rightbar-surface={rightbarMode}
              data-apsis-rightbar-card={effectiveRightbarCardMode}
              data-apsis-rightbar-exiting={activeExit?.kind}
              style={rightbarHostStyle}
              {...inertProp(!isSpatialRail && isDrawer && drawerOpen)}
            >
              <div
                className={cx(
                  css.rightbarInner,
                  isDockedFloatingCard && css.rightbarInnerCard,
                )}
                style={rightbarInnerStyle}
              >
                {effectiveRightbarContent}
              </div>
            </aside>
          </div>

          {(rightbarMode === 'docked' || rightbarMode === 'float') &&
            onRightbarResizeStart &&
            onRightbarResizeDelta &&
            onRightbarResizeEnd && (
              <RightbarDragHandle
                rightOffsetPx={geometry.rightbarVisibleW + metrics.frameGap}
                label={t('resize.rightbar')}
                onStart={onRightbarResizeStart}
                onDrag={onRightbarResizeDelta}
                onEnd={onRightbarResizeEnd}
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

      <div className={css.overlayLayer} data-apsis-slot="shell.overlay">
        {overlayContent}
      </div>
    </div>
  )
}
