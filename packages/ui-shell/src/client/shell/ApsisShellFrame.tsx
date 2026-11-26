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
  type PanelInfo,
  type ResolvedShellGeometry,
  type RightbarMode,
  type ShellMetrics,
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
  readonly drawerOpen: boolean
  readonly dragging?: boolean
  readonly animateLayout?: boolean
  readonly shellRef?: Ref<HTMLDivElement>
  readonly rightbarRef?: Ref<HTMLElement>
  readonly onCloseDrawer?: () => void
  readonly onRightbarResizeStart?: () => void
  readonly onRightbarResizeDelta?: (dx: number) => void
  readonly onRightbarResizeEnd?: () => void
  readonly sidebarContent?: ReactNode
  readonly mainContent?: ReactNode
  readonly rightbarContent?: ReactNode
  readonly bottomContent?: ReactNode
  readonly leadingContent?: ReactNode
  readonly overlayContent?: ReactNode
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
  mainContent,
  rightbarContent,
  bottomContent,
  leadingContent,
  overlayContent,
  t = createShellTranslator(),
}: ApsisShellViewProps): ReactNode {
  const { rightbarMode, isDrawer, sidebarCollapsed, leadingMounted } = geometry

  // Track float -> collapsed transition so the sibling glass backdrop plays the §2.3 exit motion.
  const prevRightbarModeRef = useRef<RightbarMode>(rightbarMode)
  const lastFloatWidthRef = useRef<number>(geometry.rightbarVisibleW)
  const [exitingFloat, setExitingFloat] = useState(false)

  if (rightbarMode === 'float') {
    lastFloatWidthRef.current = geometry.rightbarVisibleW
  }

  useIsomorphicLayoutEffect(() => {
    const prev = prevRightbarModeRef.current
    prevRightbarModeRef.current = rightbarMode
    if (prev === 'float' && rightbarMode === 'collapsed') {
      setExitingFloat(true)
    } else if (rightbarMode !== 'collapsed') {
      setExitingFloat(false)
    }
  }, [rightbarMode])

  useEffect(() => {
    if (!exitingFloat) return
    const timer = setTimeout(() => {
      setExitingFloat(false)
    }, 320)
    return () => {
      clearTimeout(timer)
    }
  }, [exitingFloat])

  const hasDesktopLeadingPair =
    typeof document !== 'undefined' && document.documentElement.hasAttribute('data-platform')
  const leadingClearancePx = leadingMounted
    ? hasDesktopLeadingPair
      ? LEADING_CLEARANCE_DESKTOP_PX
      : LEADING_CLEARANCE_SINGLE_PX
    : 0

  const sidebarHidden = isDrawer ? !drawerOpen : sidebarCollapsed

  const rightbarBackdropStyle: CSSProperties =
    rightbarMode === 'fullscreen'
      ? { left: `${geometry.fullscreenLeftPx}px` }
      : rightbarMode === 'docked' || rightbarMode === 'float'
        ? { width: `${geometry.rightbarVisibleW}px` }
        : exitingFloat
          ? { width: `${lastFloatWidthRef.current}px` }
          : { width: '0px' }

  const rightbarHostStyle: CSSProperties | undefined =
    rightbarMode === 'fullscreen'
      ? { left: `${geometry.fullscreenLeftPx}px` }
      : rightbarMode === 'float'
        ? { width: `${geometry.rightbarVisibleW}px` }
        : undefined

  const inertProp = (active: boolean): Record<string, string | undefined> =>
    active ? { inert: '' } : {}

  return (
    <div
      ref={shellRef}
      className={css.app}
      data-apsis-root-shell="active"
      data-apsis-theme={theme}
      data-apsis-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
      data-apsis-sidebar-drawer={isDrawer ? 'true' : undefined}
      data-apsis-drawer-open={isDrawer && drawerOpen ? 'true' : undefined}
      data-apsis-rightbar-mode={rightbarMode}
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
            left: `${geometry.readColCenterX}px`,
            width: `calc(${geometry.readColW}px + var(--apsis-far-scrim-extra))`,
          }}
        />
        <div className={css.farGrain} />
      </div>

      {/* 2. Two-row shell grid: row 1 = .room (3 columns), row 2 = shell.bottom */}
      <div className={css.shellGrid}>
        <div
          className={css.room}
          data-apsis-room="true"
          style={{
            gridTemplateColumns: `${geometry.sideTrack}px minmax(0, 1fr) ${geometry.dockedTrackW}px`,
          }}
        >
          {isDrawer && (
            <div
              className={css.drawerMask}
              data-apsis-drawer-mask="true"
              aria-hidden="true"
              onClick={drawerOpen ? onCloseDrawer : undefined}
            />
          )}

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
            {sidebarContent}
          </aside>

          <main
            className={css.main}
            data-apsis-slot="main"
            aria-hidden={rightbarMode === 'fullscreen' || undefined}
            {...inertProp((isDrawer && drawerOpen) || rightbarMode === 'fullscreen')}
          >
            {leadingMounted && (
              <div
                className={css.leading}
                data-apsis-slot="shell.leading"
                {...inertProp(isDrawer && drawerOpen)}
              >
                {leadingContent}
              </div>
            )}
            {mainContent}
          </main>

          {/* Sibling crystal glass backdrop for rightbar (never wraps ui-dockkit fixed floats!) */}
          <div
            className={cx(
              css.panelBackdrop,
              css.glass,
              rightbarMode === 'docked' && css.panelBackdropDocked,
              rightbarMode === 'float' && css.panelBackdropFloat,
              rightbarMode === 'fullscreen' && css.panelBackdropFullscreen,
              rightbarMode === 'collapsed' && !exitingFloat && css.panelBackdropCollapsed,
              rightbarMode === 'collapsed' && exitingFloat && css.panelBackdropExiting,
            )}
            data-apsis-rightbar-backdrop={rightbarMode}
            aria-hidden="true"
            style={rightbarBackdropStyle}
            onAnimationEnd={exitingFloat ? () => setExitingFloat(false) : undefined}
          />

          {/* Rightbar slot container: intentionally free of backdrop-filter / transform / z-index */}
          <aside
            ref={rightbarRef}
            className={cx(
              css.rightbarHost,
              rightbarMode === 'docked' && css.rightbarDocked,
              rightbarMode === 'float' && css.rightbarFloat,
              rightbarMode === 'fullscreen' && css.rightbarFullscreen,
              rightbarMode === 'collapsed' && css.rightbarCollapsed,
            )}
            data-apsis-slot="rightbar"
            data-apsis-rightbar-surface={rightbarMode}
            style={rightbarHostStyle}
            {...inertProp(isDrawer && drawerOpen)}
          >
            {rightbarContent}
          </aside>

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
          {...inertProp(isDrawer && drawerOpen)}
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
