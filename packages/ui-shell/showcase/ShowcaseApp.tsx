import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createShellTranslator } from '../src/client/i18n.ts'
import { ApsisShellView } from '../src/client/shell/ApsisShellFrame.tsx'
import {
  DEFAULT_SHELL_METRICS,
  readShellMetrics,
  resolveShellGeometry,
  type ApsisLayoutState,
  type ShellMetrics,
} from '../src/client/shell/layout-store.ts'
import { ShellCrashScreen, SlotCrashFallback } from '../src/client/shell/SlotErrorBoundary.tsx'
import styles from './ShowcaseApp.module.css'

export type ShowcaseStateId =
  | 'rightbar-docked'
  | 'rightbar-collapsed'
  | 'rightbar-float'
  | 'rightbar-fullscreen'
  | 'sidebar-collapsed'
  | 'sidebar-drawer'
  | 'slot-error'
  | 'shell-error'

export type ShowcaseThemeId = 'nord' | 'graphite'

interface ShowcasePreset {
  readonly id: ShowcaseStateId
  readonly label: string
  readonly sidebarCollapsed: boolean
  readonly drawerOpen: boolean
  readonly rightbarShown: boolean
  readonly rightbarFullscreen: boolean
  readonly crashedSlot: 'sidebar' | null
  readonly shellCrashed: boolean
}

const SHOWCASE_PRESETS: readonly ShowcasePreset[] = [
  {
    id: 'rightbar-docked',
    label: '右栏停靠',
    sidebarCollapsed: false,
    drawerOpen: false,
    rightbarShown: true,
    rightbarFullscreen: false,
    crashedSlot: null,
    shellCrashed: false,
  },
  {
    id: 'rightbar-collapsed',
    label: '右栏收起',
    sidebarCollapsed: false,
    drawerOpen: false,
    rightbarShown: false,
    rightbarFullscreen: false,
    crashedSlot: null,
    shellCrashed: false,
  },
  {
    id: 'rightbar-float',
    label: '右栏浮出',
    sidebarCollapsed: false,
    drawerOpen: false,
    rightbarShown: true,
    rightbarFullscreen: false,
    crashedSlot: null,
    shellCrashed: false,
  },
  {
    id: 'rightbar-fullscreen',
    label: '右栏全屏',
    sidebarCollapsed: false,
    drawerOpen: false,
    rightbarShown: true,
    rightbarFullscreen: true,
    crashedSlot: null,
    shellCrashed: false,
  },
  {
    id: 'sidebar-collapsed',
    label: '侧栏收起',
    sidebarCollapsed: true,
    drawerOpen: false,
    rightbarShown: false,
    rightbarFullscreen: false,
    crashedSlot: null,
    shellCrashed: false,
  },
  {
    id: 'sidebar-drawer',
    label: '侧栏抽屉',
    sidebarCollapsed: false,
    drawerOpen: true,
    rightbarShown: false,
    rightbarFullscreen: false,
    crashedSlot: null,
    shellCrashed: false,
  },
  {
    id: 'slot-error',
    label: '单槽出错',
    sidebarCollapsed: false,
    drawerOpen: false,
    rightbarShown: false,
    rightbarFullscreen: false,
    crashedSlot: 'sidebar',
    shellCrashed: false,
  },
  {
    id: 'shell-error',
    label: '外壳出错',
    sidebarCollapsed: false,
    drawerOpen: false,
    rightbarShown: false,
    rightbarFullscreen: false,
    crashedSlot: null,
    shellCrashed: true,
  },
]

const PRESET_MAP = new Map<ShowcaseStateId, ShowcasePreset>(
  SHOWCASE_PRESETS.map(preset => [preset.id, preset]),
)

function parseInitialQuery(): {
  readonly stateId: ShowcaseStateId
  readonly theme: ShowcaseThemeId
  readonly showHud: boolean
  readonly animate: boolean
} {
  const params = new URLSearchParams(window.location.search)
  const rawState = params.get('state') as ShowcaseStateId | null
  const stateId: ShowcaseStateId =
    rawState && PRESET_MAP.has(rawState) ? rawState : 'rightbar-collapsed'
  const rawTheme = params.get('theme')
  const theme: ShowcaseThemeId = rawTheme === 'graphite' ? 'graphite' : 'nord'
  const showHud = params.get('hud') !== '0'
  const animate = params.get('animate') === '1'
  return { stateId, theme, showHud, animate }
}

interface ShowcaseControls {
  setState(id: ShowcaseStateId): void
  setTheme(theme: ShowcaseThemeId): void
  setAnimateLayout(enabled: boolean): void
  setSidebarCollapsed(collapsed: boolean): void
  setDrawerOpen(open: boolean): void
  setRightbarShown(shown: boolean): void
  setRightbarFullscreen(fullscreen: boolean): void
  getSnapshot(): {
    readonly stateId: ShowcaseStateId
    readonly theme: ShowcaseThemeId
    readonly appWidth: number
    readonly sidebarCollapsed: boolean
    readonly drawerOpen: boolean
    readonly rightbarShown: boolean
    readonly rightbarFullscreen: boolean
    readonly rightbarMode: string
    readonly animateLayout: boolean
  }
}

declare global {
  interface Window {
    __showcaseControls?: ShowcaseControls
  }
}

function SidebarIcon(): ReactNode {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M9 4v16" />
    </svg>
  )
}

function PanelIcon(): ReactNode {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M15 4v16" />
    </svg>
  )
}

export function ShowcaseApp(): ReactNode {
  const initial = useMemo(() => parseInitialQuery(), [])
  const initialPreset = PRESET_MAP.get(initial.stateId)!

  const stageRef = useRef<HTMLDivElement | null>(null)
  const [stateId, setStateId] = useState<ShowcaseStateId>(initial.stateId)
  const [theme, setTheme] = useState<ShowcaseThemeId>(initial.theme)
  const [showHud, setShowHud] = useState<boolean>(initial.showHud)
  const [animateLayout, setAnimateLayout] = useState<boolean>(initial.animate)
  const [appWidth, setAppWidth] = useState<number>(() => window.innerWidth)
  const [metrics, setMetrics] = useState<ShellMetrics>(DEFAULT_SHELL_METRICS)

  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(initialPreset.sidebarCollapsed)
  const [drawerOpen, setDrawerOpen] = useState<boolean>(initialPreset.drawerOpen)
  const [rightbarShown, setRightbarShown] = useState<boolean>(initialPreset.rightbarShown)
  const [rightbarFullscreen, setRightbarFullscreen] = useState<boolean>(
    initialPreset.rightbarFullscreen,
  )
  const [crashedSlot, setCrashedSlot] = useState<'sidebar' | null>(initialPreset.crashedSlot)
  const [shellCrashed, setShellCrashed] = useState<boolean>(initialPreset.shellCrashed)
  const [rightbarWidth, setRightbarWidth] = useState<number | null>(null)
  const [dragging, setDragging] = useState<boolean>(false)
  const dragOriginW = useRef<number>(DEFAULT_SHELL_METRICS.panelW - DEFAULT_SHELL_METRICS.frameGap)

  const t = useMemo(() => createShellTranslator('zh'), [])

  const applyPreset = useCallback((id: ShowcaseStateId) => {
    const preset = PRESET_MAP.get(id)
    if (!preset) return
    setStateId(id)
    setSidebarCollapsed(preset.sidebarCollapsed)
    setDrawerOpen(preset.drawerOpen)
    setRightbarShown(preset.rightbarShown)
    setRightbarFullscreen(preset.rightbarFullscreen)
    setCrashedSlot(preset.crashedSlot)
    setShellCrashed(preset.shellCrashed)
  }, [])

  useEffect(() => {
    document.documentElement.setAttribute('data-apsis-theme', theme)
  }, [theme])

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const sync = (): void => {
      setAppWidth(Math.round(el.getBoundingClientRect().width || window.innerWidth))
      setMetrics(readShellMetrics(el))
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(el)
    return () => {
      observer.disconnect()
    }
  }, [])

  const layoutState: ApsisLayoutState = useMemo(
    () => ({
      panelInfo: { activePanelId: null },
      appWidth,
      sidebarCollapsed,
      drawerOpen,
      rightbarShown,
      rightbarFullscreen,
      rightbarWidth,
      pendingCollapseRightbar: false,
    }),
    [appWidth, sidebarCollapsed, drawerOpen, rightbarShown, rightbarFullscreen, rightbarWidth],
  )

  const geometry = useMemo(
    () => resolveShellGeometry(layoutState, metrics),
    [layoutState, metrics],
  )

  const geometryRef = useRef(geometry)
  geometryRef.current = geometry

  useEffect(() => {
    window.__showcaseControls = {
      setState: applyPreset,
      setTheme,
      setAnimateLayout,
      setSidebarCollapsed,
      setDrawerOpen,
      setRightbarShown,
      setRightbarFullscreen,
      getSnapshot: () => ({
        stateId,
        theme,
        appWidth,
        sidebarCollapsed,
        drawerOpen,
        rightbarShown,
        rightbarFullscreen,
        rightbarMode: geometryRef.current.rightbarMode,
        animateLayout,
      }),
    }
    return () => {
      delete window.__showcaseControls
    }
  }, [
    applyPreset,
    stateId,
    theme,
    appWidth,
    sidebarCollapsed,
    drawerOpen,
    rightbarShown,
    rightbarFullscreen,
    animateLayout,
  ])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const key = event.key.toLowerCase()
      if (key === 'h') {
        setShowHud(prev => !prev)
        return
      }
      if (key === 't') {
        setTheme(prev => (prev === 'nord' ? 'graphite' : 'nord'))
        return
      }
      const idx = Number.parseInt(key, 10)
      if (idx >= 1 && idx <= SHOWCASE_PRESETS.length) {
        const target = SHOWCASE_PRESETS[idx - 1]
        if (target) applyPreset(target.id)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [applyPreset])

  const handleToggleSidebar = useCallback(() => {
    setAnimateLayout(true)
    if (geometryRef.current.isDrawer) {
      setDrawerOpen(prev => !prev)
    } else {
      setSidebarCollapsed(prev => !prev)
    }
  }, [])

  const handleToggleRightbar = useCallback(() => {
    setAnimateLayout(true)
    setRightbarFullscreen(false)
    setRightbarShown(prev => !prev)
  }, [])

  const handleResizeStart = useCallback(() => {
    dragOriginW.current = geometryRef.current.rightbarVisibleW
    setDragging(true)
  }, [])

  const handleResizeDelta = useCallback((dx: number) => {
    const next = Math.max(
      300,
      Math.min(geometryRef.current.rightbarMaxW, Math.round(dragOriginW.current - dx)),
    )
    setRightbarWidth(next)
  }, [])

  const handleResizeEnd = useCallback(() => {
    setDragging(false)
  }, [])

  const sidebarContent =
    crashedSlot === 'sidebar' ? (
      <SlotCrashFallback
        pluginId="@deepseek-ai/dsh-client-ui-sidebar"
        onReload={() => setCrashedSlot(null)}
        t={t}
      />
    ) : (
      <div className={styles.slotBox}>
        <div className={styles.note}>
          <b className={styles.noteTitle}>
            侧栏 · <code>sidebar</code> 槽
          </b>
          第 0 批：里面是原生的会话列表，颜色走映射
          <br />
          第 2 批换成 Apsis 的
        </div>
      </div>
    )

  const mainContent = (
    <div className={styles.slotBox}>
      <div className={styles.note}>
        <b className={styles.noteTitle}>
          主区 · <code>main</code> 槽
        </b>
        第 0 批：里面是原生的对话界面，颜色走映射
        <br />
        第 1 批换成 Apsis 的对话屏，会话标题栏也在那一批
      </div>
      {geometry.rightbarMode !== 'docked' && (
        <button
          type="button"
          className={`${styles.iconBtn} ${styles.cornerBtn} ${geometry.rightbarMode === 'float' ? styles.iconBtnOn : ''}`}
          title="显示右栏"
          onClick={handleToggleRightbar}
        >
          <PanelIcon />
        </button>
      )}
    </div>
  )

  const leadingContent = (
    <button
      type="button"
      className={styles.iconBtn}
      title="展开侧栏"
      onClick={handleToggleSidebar}
    >
      <SidebarIcon />
    </button>
  )

  const rightbarContent =
    geometry.rightbarMode !== 'collapsed' ? (
      <div className={styles.rightbarInner} data-apsis-rightbar-content="true">
        <div className={styles.note}>
          <b className={styles.noteTitle}>
            右栏 · <code>rightbar</code> 槽
          </b>
          第 0 批：里面是原生的右侧栏
          <br />
          （文件、终端、浏览器……）
          <br />
          第 2 批加“这段对话”，排第一个
        </div>
      </div>
    ) : null

  return (
    <div ref={stageRef} className={styles.stage} data-apsis-theme={theme}>
      {shellCrashed ? (
        <ShellCrashScreen
          error={new Error("TypeError: Cannot read properties of undefined (reading 'layout')")}
          onReload={() => applyPreset('rightbar-collapsed')}
          onSwitchToNative={() => applyPreset('rightbar-collapsed')}
          t={t}
        />
      ) : (
        <ApsisShellView
          geometry={geometry}
          metrics={metrics}
          theme={theme}
          drawerOpen={drawerOpen}
          dragging={dragging}
          animateLayout={animateLayout}
          onCloseDrawer={() => setDrawerOpen(false)}
          onRightbarResizeStart={handleResizeStart}
          onRightbarResizeDelta={handleResizeDelta}
          onRightbarResizeEnd={handleResizeEnd}
          sidebarContent={sidebarContent}
          mainContent={mainContent}
          rightbarContent={rightbarContent}
          leadingContent={leadingContent}
          t={t}
        />
      )}

      {showHud && (
        <div className={styles.hud} role="toolbar" aria-label="Showcase controls">
          {SHOWCASE_PRESETS.map((preset, index) => (
            <button
              key={preset.id}
              type="button"
              className={`${styles.hudBtn} ${stateId === preset.id ? styles.hudBtnActive : ''}`}
              onClick={() => {
                setAnimateLayout(true)
                applyPreset(preset.id)
              }}
            >
              {index + 1} · {preset.label}
            </button>
          ))}
          <span className={styles.hudSep} />
          <button
            type="button"
            className={styles.hudBtn}
            onClick={() => setTheme(prev => (prev === 'nord' ? 'graphite' : 'nord'))}
          >
            主题：{theme === 'nord' ? 'Nord' : 'Graphite'}
          </button>
        </div>
      )}
    </div>
  )
}
