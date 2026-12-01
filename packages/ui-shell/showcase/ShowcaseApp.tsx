import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createShellTranslator } from '../src/client/i18n.ts'
import { ApsisMetalContextKeeper } from '../src/client/fx/index.ts'
import type { ApsisSessionMemoryMode } from '../src/client/chat/index.ts'
import { ApsisShellView } from '../src/client/shell/ApsisShellFrame.tsx'
import {
  DEFAULT_SHELL_METRICS,
  readShellMetrics,
  resolveShellGeometry,
  type ApsisLayoutState,
  type ShellMetrics,
} from '../src/client/shell/layout-store.ts'
import { ShellCrashScreen, SlotCrashFallback } from '../src/client/shell/SlotErrorBoundary.tsx'
import { Batch2Showcase, type Batch2StateId } from './Batch2Showcase.tsx'
import {
  BATCH3_THEMES,
  Batch3Showcase,
  type Batch3StateId,
  type Batch3ThemeId,
} from './Batch3Showcase.tsx'
import { SingleChatShowcase, type ChatScenarioMode } from './SingleChatShowcase.tsx'
import styles from './ShowcaseApp.module.css'

export type ShowcaseStateId =
  | 'chat-settled'
  | 'chat-expanded'
  | 'chat-running'
  | 'chat-streaming'
  | 'chat-empty'
  | 'chat-error'
  | 'chat-overlays'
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
  readonly group: 'chat' | 'shell'
  readonly chatScenario: ChatScenarioMode
  readonly initialDraft: string
  readonly initialMemoryMode: ApsisSessionMemoryMode
  readonly attachMenuOpen: boolean
  readonly contextPopoverOpen: boolean
  readonly sidebarCollapsed: boolean
  readonly drawerOpen: boolean
  readonly rightbarShown: boolean
  readonly rightbarFullscreen: boolean
  readonly crashedSlot: 'sidebar' | null
  readonly shellCrashed: boolean
}

const DEFAULT_SAMPLE_DRAFT = '继续检查 1360×860 窗口下输入框与流光边界的对比度'

const SHOWCASE_PRESETS: readonly ShowcasePreset[] = [
  {
    id: 'chat-settled',
    label: '单聊静态',
    group: 'chat',
    chatScenario: 'settled',
    initialDraft: DEFAULT_SAMPLE_DRAFT,
    initialMemoryMode: 'write',
    attachMenuOpen: false,
    contextPopoverOpen: false,
    sidebarCollapsed: false,
    drawerOpen: false,
    rightbarShown: false,
    rightbarFullscreen: false,
    crashedSlot: null,
    shellCrashed: false,
  },
  {
    id: 'chat-expanded',
    label: '步骤展开',
    group: 'chat',
    chatScenario: 'expanded',
    initialDraft: '',
    initialMemoryMode: 'write',
    attachMenuOpen: false,
    contextPopoverOpen: false,
    sidebarCollapsed: false,
    drawerOpen: false,
    rightbarShown: false,
    rightbarFullscreen: false,
    crashedSlot: null,
    shellCrashed: false,
  },
  {
    id: 'chat-running',
    label: '思考运行',
    group: 'chat',
    chatScenario: 'running',
    initialDraft: '',
    initialMemoryMode: 'write',
    attachMenuOpen: false,
    contextPopoverOpen: false,
    sidebarCollapsed: false,
    drawerOpen: false,
    rightbarShown: false,
    rightbarFullscreen: false,
    crashedSlot: null,
    shellCrashed: false,
  },
  {
    id: 'chat-streaming',
    label: '流式回复',
    group: 'chat',
    chatScenario: 'streaming',
    initialDraft: '',
    initialMemoryMode: 'write',
    attachMenuOpen: false,
    contextPopoverOpen: false,
    sidebarCollapsed: false,
    drawerOpen: false,
    rightbarShown: false,
    rightbarFullscreen: false,
    crashedSlot: null,
    shellCrashed: false,
  },
  {
    id: 'chat-empty',
    label: '空白新聊',
    group: 'chat',
    chatScenario: 'empty',
    initialDraft: '',
    initialMemoryMode: 'write',
    attachMenuOpen: false,
    contextPopoverOpen: false,
    sidebarCollapsed: false,
    drawerOpen: false,
    rightbarShown: false,
    rightbarFullscreen: false,
    crashedSlot: null,
    shellCrashed: false,
  },
  {
    id: 'chat-error',
    label: '异常分支',
    group: 'chat',
    chatScenario: 'error',
    initialDraft: '',
    initialMemoryMode: 'readonly',
    attachMenuOpen: false,
    contextPopoverOpen: false,
    sidebarCollapsed: false,
    drawerOpen: false,
    rightbarShown: false,
    rightbarFullscreen: false,
    crashedSlot: null,
    shellCrashed: false,
  },
  {
    id: 'chat-overlays',
    label: '浮层审计',
    group: 'chat',
    chatScenario: 'overlays',
    initialDraft: DEFAULT_SAMPLE_DRAFT,
    initialMemoryMode: 'write',
    attachMenuOpen: true,
    contextPopoverOpen: true,
    sidebarCollapsed: false,
    drawerOpen: false,
    rightbarShown: false,
    rightbarFullscreen: false,
    crashedSlot: null,
    shellCrashed: false,
  },
  // Batch 0 shell layout & resilience presets (all rendering live Batch 1 single-chat inside mainContent)
  {
    id: 'rightbar-docked',
    label: '右栏停靠',
    group: 'shell',
    chatScenario: 'settled',
    initialDraft: DEFAULT_SAMPLE_DRAFT,
    initialMemoryMode: 'write',
    attachMenuOpen: false,
    contextPopoverOpen: false,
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
    group: 'shell',
    chatScenario: 'settled',
    initialDraft: DEFAULT_SAMPLE_DRAFT,
    initialMemoryMode: 'write',
    attachMenuOpen: false,
    contextPopoverOpen: false,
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
    group: 'shell',
    chatScenario: 'settled',
    initialDraft: DEFAULT_SAMPLE_DRAFT,
    initialMemoryMode: 'write',
    attachMenuOpen: false,
    contextPopoverOpen: false,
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
    group: 'shell',
    chatScenario: 'settled',
    initialDraft: DEFAULT_SAMPLE_DRAFT,
    initialMemoryMode: 'write',
    attachMenuOpen: false,
    contextPopoverOpen: false,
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
    group: 'shell',
    chatScenario: 'settled',
    initialDraft: DEFAULT_SAMPLE_DRAFT,
    initialMemoryMode: 'write',
    attachMenuOpen: false,
    contextPopoverOpen: false,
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
    group: 'shell',
    chatScenario: 'settled',
    initialDraft: DEFAULT_SAMPLE_DRAFT,
    initialMemoryMode: 'write',
    attachMenuOpen: false,
    contextPopoverOpen: false,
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
    group: 'shell',
    chatScenario: 'settled',
    initialDraft: DEFAULT_SAMPLE_DRAFT,
    initialMemoryMode: 'write',
    attachMenuOpen: false,
    contextPopoverOpen: false,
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
    group: 'shell',
    chatScenario: 'settled',
    initialDraft: DEFAULT_SAMPLE_DRAFT,
    initialMemoryMode: 'write',
    attachMenuOpen: false,
    contextPopoverOpen: false,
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
  readonly reducedMotion: boolean
} {
  const params = new URLSearchParams(window.location.search)
  const rawState = params.get('state') as ShowcaseStateId | null
  const stateId: ShowcaseStateId =
    rawState && PRESET_MAP.has(rawState) ? rawState : 'chat-settled'
  const rawTheme = params.get('theme')
  const theme: ShowcaseThemeId = rawTheme === 'graphite' ? 'graphite' : 'nord'
  const showHud = params.get('hud') !== '0'
  const animate = params.get('animate') === '1'
  const reducedMotion = params.get('reducedMotion') === '1'
  return { stateId, theme, showHud, animate, reducedMotion }
}

function nextAnimationFrame(): Promise<void> {
  return new Promise(resolve => {
    requestAnimationFrame(() => resolve())
  })
}

interface ShowcaseControls {
  setState(id: ShowcaseStateId): void
  setTheme(theme: ShowcaseThemeId): void
  setAnimateLayout(enabled: boolean): void
  setSidebarCollapsed(collapsed: boolean): void
  setDrawerOpen(open: boolean): void
  setRightbarShown(shown: boolean): void
  setRightbarFullscreen(fullscreen: boolean): void
  setReducedMotion(enabled: boolean): void
  remountMetalSend(): Promise<void>
  setDraft(text: string): void
  setMemoryMode(mode: ApsisSessionMemoryMode): void
  toggleAttachMenu(open?: boolean): void
  toggleContextPopover(open?: boolean): void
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
    readonly reducedMotion: boolean
    readonly draft: string
    readonly memoryMode: ApsisSessionMemoryMode
    readonly attachMenuOpen: boolean
    readonly contextPopoverOpen: boolean
    readonly metalSendMounted: boolean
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

const BATCH2_STATE_IDS = new Set<string>([
  'b2-home',
  'b2-chat',
  'b2-task',
  'b2-drawer',
  'b2-prism-popovers',
  'b2-streaming',
  'b2-states',
  'b2-atlas',
])

const BATCH3_STATE_IDS = new Set<string>([
  'b3-night-rain-city',
  'b3-day-rain-city',
  'b3-night-rain-harbor',
  'b3-night-clear-city',
  'b3-rain-off-city',
  'b3-rain-off-procedural',
  'b3-empty-away',
  'b3-custom-mode',
  'b3-presence-popover',
  'b3-away-detail',
  'b3-env-popover',
  'b3-theme-warm-charcoal',
  'b3-theme-misty-rain',
  'b3-airy-density',
  'b3-reduced-motion',
  'b3-focus-unmount',
])

const BATCH3_THEME_SET = new Set<string>(BATCH3_THEMES)

type ShowcaseBatchMode = 'batch1' | 'batch2' | 'batch3'

function detectInitialView(): {
  readonly batch: ShowcaseBatchMode
  readonly b2State: Batch2StateId
  readonly b3State: Batch3StateId
  readonly b2Theme: ShowcaseThemeId
  readonly b3Theme?: Batch3ThemeId
  readonly showHud: boolean
} {
  if (typeof window === 'undefined') {
    return {
      batch: 'batch1',
      b2State: 'b2-chat',
      b3State: 'b3-night-rain-city',
      b2Theme: 'nord',
      showHud: true,
    }
  }
  const params = new URLSearchParams(window.location.search)
  const rawView = (params.get('view') ?? params.get('mode') ?? '').toLowerCase()
  const rawState = params.get('state') ?? ''
  const rawTheme = params.get('theme') ?? ''

  const isBatch3 = rawView === 'batch3' || BATCH3_STATE_IDS.has(rawState)
  const isBatch2 = !isBatch3 && (rawView === 'batch2' || BATCH2_STATE_IDS.has(rawState))

  const b2State: Batch2StateId = BATCH2_STATE_IDS.has(rawState)
    ? (rawState as Batch2StateId)
    : 'b2-chat'
  const b3State: Batch3StateId = BATCH3_STATE_IDS.has(rawState)
    ? (rawState as Batch3StateId)
    : 'b3-night-rain-city'
  const b2Theme: ShowcaseThemeId = rawTheme === 'graphite' ? 'graphite' : 'nord'
  const b3Theme: Batch3ThemeId | undefined = BATCH3_THEME_SET.has(rawTheme)
    ? (rawTheme as Batch3ThemeId)
    : undefined
  const showHud = params.get('hud') !== '0'

  return {
    batch: isBatch3 ? 'batch3' : isBatch2 ? 'batch2' : 'batch1',
    b2State,
    b3State,
    b2Theme,
    b3Theme,
    showHud,
  }
}

export function ShowcaseApp(): ReactNode {
  const init = useMemo(() => detectInitialView(), [])
  const [activeBatch, setActiveBatch] = useState<ShowcaseBatchMode>(init.batch)

  if (activeBatch === 'batch3') {
    return (
      <Batch3Showcase
        initialState={init.b3State}
        initialTheme={init.b3Theme}
        initialShowHud={init.showHud}
        onSwitchToBatch1={() => setActiveBatch('batch1')}
        onSwitchToBatch2={() => setActiveBatch('batch2')}
      />
    )
  }

  if (activeBatch === 'batch2') {
    return (
      <Batch2Showcase
        initialState={init.b2State}
        initialTheme={init.b2Theme}
        initialShowHud={init.showHud}
        onSwitchToBatch1={() => setActiveBatch('batch1')}
        onSwitchToBatch3={() => setActiveBatch('batch3')}
      />
    )
  }

  return (
    <Batch1ShowcaseApp
      onSwitchToBatch2={() => setActiveBatch('batch2')}
      onSwitchToBatch3={() => setActiveBatch('batch3')}
    />
  )
}

function Batch1ShowcaseApp({
  onSwitchToBatch2,
  onSwitchToBatch3,
}: {
  readonly onSwitchToBatch2: () => void
  readonly onSwitchToBatch3: () => void
}): ReactNode {
  const initial = useMemo(() => parseInitialQuery(), [])
  const initialPreset = PRESET_MAP.get(initial.stateId)!

  const stageRef = useRef<HTMLDivElement | null>(null)
  const [stateId, setStateId] = useState<ShowcaseStateId>(initial.stateId)
  const [theme, setTheme] = useState<ShowcaseThemeId>(initial.theme)
  const [showHud, setShowHud] = useState<boolean>(initial.showHud)
  const [animateLayout, setAnimateLayout] = useState<boolean>(initial.animate)
  const [reducedMotion, setReducedMotion] = useState<boolean>(initial.reducedMotion)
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

  // Batch 1 interactive chat showcase states
  const [draft, setDraft] = useState<string>(initialPreset.initialDraft)
  const [memoryMode, setMemoryMode] = useState<ApsisSessionMemoryMode>(
    initialPreset.initialMemoryMode,
  )
  const [attachMenuOpen, setAttachMenuOpen] = useState<boolean>(initialPreset.attachMenuOpen)
  const [contextPopoverOpen, setContextPopoverOpen] = useState<boolean>(
    initialPreset.contextPopoverOpen,
  )
  const [metalSendMounted, setMetalSendMounted] = useState<boolean>(true)

  const t = useMemo(() => createShellTranslator('zh'), [])
  const activePreset = PRESET_MAP.get(stateId) ?? initialPreset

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
    setDraft(preset.initialDraft)
    setMemoryMode(preset.initialMemoryMode)
    setAttachMenuOpen(preset.attachMenuOpen)
    setContextPopoverOpen(preset.contextPopoverOpen)
    setMetalSendMounted(true)
  }, [])

  const remountMetalSend = useCallback(async (): Promise<void> => {
    setMetalSendMounted(false)
    await nextAnimationFrame()
    setMetalSendMounted(true)
    await nextAnimationFrame()
    await nextAnimationFrame()
  }, [])

  const toggleAttachMenu = useCallback((open?: boolean) => {
    setAttachMenuOpen(prev => (typeof open === 'boolean' ? open : !prev))
  }, [])

  const toggleContextPopover = useCallback((open?: boolean) => {
    setContextPopoverOpen(prev => (typeof open === 'boolean' ? open : !prev))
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
      setReducedMotion,
      remountMetalSend,
      setDraft,
      setMemoryMode,
      toggleAttachMenu,
      toggleContextPopover,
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
        reducedMotion,
        draft,
        memoryMode,
        attachMenuOpen,
        contextPopoverOpen,
        metalSendMounted,
      }),
    }
    return () => {
      delete window.__showcaseControls
    }
  }, [
    applyPreset,
    remountMetalSend,
    toggleAttachMenu,
    toggleContextPopover,
    stateId,
    theme,
    appWidth,
    sidebarCollapsed,
    drawerOpen,
    rightbarShown,
    rightbarFullscreen,
    animateLayout,
    reducedMotion,
    draft,
    memoryMode,
    attachMenuOpen,
    contextPopoverOpen,
    metalSendMounted,
  ])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'TEXTAREA' ||
          target.tagName === 'INPUT' ||
          target.isContentEditable)
      ) {
        return
      }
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
      if (idx >= 1 && idx <= 7) {
        const targetPreset = SHOWCASE_PRESETS[idx - 1]
        if (targetPreset) applyPreset(targetPreset.id)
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
      <div className={styles.sidebarDemo}>
        <div className={styles.sidebarHead}>
          <span className={styles.wordmark}>
            apsis<i>.</i>
          </span>
          <button
            type="button"
            className={styles.iconBtn}
            title={t('shortcut.toggleSidebar')}
            onClick={handleToggleSidebar}
          >
            <SidebarIcon />
          </button>
        </div>
        <div className={styles.sidebarList}>
          <div className={styles.sidebarRowActive}>单聊视觉与样式层叠校验</div>
          <div className={styles.sidebarRow}>记忆模式锁定与分支保护</div>
          <div className={styles.sidebarRow}>微动效互斥与帧率回归</div>
        </div>
      </div>
    )

  const rightbarCornerButton =
    geometry.rightbarMode !== 'docked' ? (
      <button
        type="button"
        className={`${styles.iconBtn} ${geometry.rightbarMode === 'float' ? styles.iconBtnOn : ''}`}
        title="显示右栏"
        onClick={handleToggleRightbar}
      >
        <PanelIcon />
      </button>
    ) : null

  const mainContent = (
    <SingleChatShowcase
      scenario={activePreset.chatScenario}
      leadingClearance={geometry.leadingMounted}
      rightbarCornerButton={rightbarCornerButton}
      reducedMotion={reducedMotion}
      draft={draft}
      onDraftChange={setDraft}
      memoryMode={memoryMode}
      onMemoryModeChange={setMemoryMode}
      attachMenuOpen={attachMenuOpen}
      onAttachMenuOpenChange={setAttachMenuOpen}
      contextPopoverOpen={contextPopoverOpen}
      onContextPopoverOpenChange={setContextPopoverOpen}
      metalSendMounted={metalSendMounted}
      t={t}
    />
  )

  const leadingContent = (
    <button
      type="button"
      className={styles.iconBtn}
      title={t('shortcut.toggleSidebar')}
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
          右侧协作栏（文件、终端、记忆面板）
          <br />
          第 2 批将接入“这段对话”记忆侧板
        </div>
      </div>
    ) : null

  const chatPresets = SHOWCASE_PRESETS.filter(p => p.group === 'chat')
  const shellPresets = SHOWCASE_PRESETS.filter(p => p.group === 'shell')

  return (
    <div ref={stageRef} className={styles.stage} data-apsis-theme={theme}>
      {/* Mounted once at root so remountMetalSend() exercises the metal-fx 2.0.10 keeper path */}
      <ApsisMetalContextKeeper />

      {shellCrashed ? (
        <ShellCrashScreen
          error={new Error("TypeError: Cannot read properties of undefined (reading 'layout')")}
          onReload={() => applyPreset('chat-settled')}
          onSwitchToNative={() => applyPreset('chat-settled')}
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
          {chatPresets.map((preset, index) => (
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
          {shellPresets.slice(0, 4).map(preset => (
            <button
              key={preset.id}
              type="button"
              className={`${styles.hudBtn} ${stateId === preset.id ? styles.hudBtnActive : ''}`}
              onClick={() => {
                setAnimateLayout(true)
                applyPreset(preset.id)
              }}
            >
              {preset.label}
            </button>
          ))}
          <span className={styles.hudSep} />
          <button
            type="button"
            className={`${styles.hudBtn} ${reducedMotion ? styles.hudBtnActive : ''}`}
            onClick={() => setReducedMotion(prev => !prev)}
          >
            减弱动效
          </button>
          <button
            type="button"
            className={styles.hudBtn}
            onClick={() => setTheme(prev => (prev === 'nord' ? 'graphite' : 'nord'))}
          >
            {theme === 'nord' ? 'Nord' : 'Graphite'}
          </button>
          <span className={styles.hudSep} />
          <button
            type="button"
            className={styles.hudBtn}
            onClick={onSwitchToBatch2}
          >
            v0.3 总览
          </button>
          <button
            type="button"
            className={styles.hudBtn}
            onClick={onSwitchToBatch3}
          >
            Batch 3 · 雨窗
          </button>
        </div>
      )}
    </div>
  )
}
