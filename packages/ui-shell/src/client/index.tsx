import '../styles/tokens.css?prepend'
import '../../lib/fonts/fonts.css'
import './theme/host-overrides.css?tail'
import { mountApsisStyles } from 'virtual:apsis-styles'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import {
  APSIS_SHELL_LOCALES,
  APSIS_SHELL_LOCALE_NS,
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from './i18n.js'
import {
  createApsisLayoutStore,
  DEFAULT_SHELL_METRICS,
  readShellMetrics,
  resolveRightbarEscapeAction,
  resolveShellGeometry,
  RIGHTBAR_MIN_WIDTH,
  shouldCloseLoungeRightbarOnEscape,
  shouldHandleDrawerSearchKeydown,
  shouldHandleSidebarToggleKeydown,
  type ApsisLayoutStore,
  type HostObservable,
  type PanelInfo,
  type ShellMetrics,
} from './shell/layout-store.js'
import {
  ApsisShellView,
  DocumentTitle,
  type SessionsSnapshotLike,
} from './shell/ApsisShellFrame.js'
import { ApsisPageAmbientCanvas } from './shell/ambient/index.js'
import {
  ShellErrorBoundary,
  SlotErrorBoundary,
  type SlotCrashInfo,
} from './shell/SlotErrorBoundary.js'
import { buildApsisThemeOverrides } from './theme/dsw-mapping.js'
import { ApsisThemePresenter, type ThemeSnapshotLike } from './theme/theme-presenter.js'
import { ApsisMetalContextKeeper, cleanupMetalFxStyleResidue } from './fx/index.js'
import {
  createApsisStoreHooks,
  normalizeApsisSessionId,
  readApsisClients,
  readLiveSessionBlank,
  registerBatch1ChatSlots,
  registerHistoryLookupToolView,
  registerStep5bChatSlots,
  registerUx3ChatSlots,
  type ApsisTriggersSnapshotLike,
} from './chat/index.js'
import {
  ApsisRainGlassCanvas,
  ApsisWindowEnvironmentPopover,
  createApsisHeroFrameSlot,
  createWindowEnvironmentStore,
  WindowEnvironmentProvider,
  type AwayMemoryPanelTarget,
  type WindowEnvironmentStore,
} from './home/index.js'
import {
  ApsisStarAtlas3D,
  createAtlasMinimizeBridge,
  type AtlasActivityMode,
  type AtlasFocusTransitionHint,
  type AtlasMinimizeBridge,
  type AtlasMoonItem,
} from './atlas/index.js'
import {
  APSIS_WORKSHOP_AUTOMATION_PANEL_ID,
  normalizeWorkshopPanelId,
  createApsisDraftStore,
  createApsisWorkspacePickerSlot,
  createPartnerActionsBridge,
  createSessionActionsBridge,
  createWorkspaceActionsBridge,
  registerSessionHeaderContextMenu,
  type ApsisDraftStore,
  type NavigationSessionItem,
  type PartnerActionsBridge,
  type SessionActionsBridge,
  type WorkspaceActionsBridge,
} from './navigation/index.js'
import { createPanelDeepLink, createSettingsPanelOpener, type AutomationDeepLinkTarget } from './navigation/panel-deep-link.js'
import { ApsisAutomationPage } from './automation/index.js'
import { isSharedGroupSessionId } from './navigation/session-model.js'
import {
  ApsisEmbeddedConversation,
  ApsisEmbeddedConversationSlotPanel,
  buildSessionFileAddress,
  ConnectedWingBtwBranchBadge,
  createBtwTabController,
  createRightWingController,
  type EmbeddedSessionProviderComponent,
} from './wing/index.js'
import {
  ApsisModelOnboardingCard,
  createApsisOnboardingController,
  type ApsisOnboardingController,
  type OnboardingAccountSnapshotLike,
  type OnboardingAccountUiServiceLike,
  type OnboardingRemoteAccountLike,
  type OnboardingRemoteModelsLike,
} from './onboarding/index.js'
import { registerBatch2PrismSlots, type PrismModelDirectoryLike } from './prism/index.js'
import { createArtifactsController, type ArtifactsControllerHandle } from './artifacts/index.js'
import {
  AppearanceProvider,
  ApsisSettingsPage,
  createAppearanceStore,
  createLiveSettingsAdapter,
  createWeatherClient,
  peekShouldRedirectStartupToHome,
  readPersistedStartupLanding,
  type ApsisAppearanceStore,
  type ApsisThemeMirrorLike,
  type LiveSettingsContextLike,
  type SettingsDeepLinkTarget,
} from './settings/index.js'
import {
  ApsisMemoryPage,
  createLiveMemoryPageAdapter,
  type MemoryPageDeepLinkTarget,
} from './memory-page/index.js'
import {
  ApsisEmbeddedLounge,
  ApsisLoungePage,
  createLiveLoungeAdapter,
  createLoungeRightbarBridge,
  isLoungePanelId,
  type LoungeAdapter,
  type LoungeCodeBlockRenderContext,
  type LoungeDeepLinkTarget,
  type LoungeRightbarBridge,
} from './lounge/index.js'
import { useSpatialShellBridge } from './shell/ApsisSpatialBridge.js'
import { mountApsisBrandFavicons } from './shell/brand-favicon.js'
import {
  attachBrowserNotificationFallback,
  attachDesktopNotificationNavigation,
  attachPresenceReturnTracker,
} from './shell/desktop-notifications.js'

export { ApsisShellView, DocumentTitle } from './shell/ApsisShellFrame.js'
export type { ApsisShellViewProps } from './shell/ApsisShellFrame.js'
export {
  ShellCrashScreen,
  ShellErrorBoundary,
  SlotCrashFallback,
  SlotErrorBoundary,
} from './shell/SlotErrorBoundary.js'
export { APSIS_BOKEH_DOTS, generateBokehDots } from './shell/bokeh.js'
export {
  createApsisLayoutStore,
  DEFAULT_SHELL_METRICS,
  DRAWER_BREAKPOINT,
  DRAWER_PINNED_STORAGE_KEY,
  readPersistedDrawerPinned,
  readShellMetrics,
  resolveRightbarEscapeAction,
  resolveShellGeometry,
  RIGHTBAR_MAX_RATIO,
  RIGHTBAR_MIN_WIDTH,
  shouldHandleDrawerSearchKeydown,
  shouldHandleSidebarToggleKeydown,
  writePersistedDrawerPinned,
} from './shell/layout-store.js'
export type { RightbarCardMode, ShellPosture } from './shell/layout-store.js'
export {
  APSIS_SHELL_EN,
  APSIS_SHELL_LOCALE_NS,
  APSIS_SHELL_LOCALES,
  APSIS_SHELL_ZH,
  createShellTranslator,
} from './i18n.js'
export * from './fx/index.js'
export * from './chat/index.js'
export * from './motion/index.js'
export * from './navigation/index.js'
export * from './home/index.js'
export * from './wing/index.js'
export * from './prism/index.js'
export * from './settings/index.js'
export * from './memory-page/index.js'
export * from './lounge/index.js'
export * from './atlas/index.js'
export { mountApsisBrandFavicons } from './shell/brand-favicon.js'
export * from './shell/desktop-notifications.js'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

type PublicSlotName =
  | 'sidebar'
  | 'main'
  | 'rightbar'
  | 'shell.bottom'
  | 'shell.leading'
  | 'shell.overlay'

type SupervisedSlotName = Exclude<PublicSlotName, 'shell.overlay'>

type InternalHostSlotName =
  | 'apsis.slot.sidebar'
  | 'apsis.slot.main'
  | 'apsis.slot.rightbar'
  | 'apsis.slot.bottom'
  | 'apsis.slot.leading'
  | 'apsis.slot.overlay'

const INTERNAL_HOST_SLOTS: Readonly<Record<PublicSlotName, InternalHostSlotName>> = {
  sidebar: 'apsis.slot.sidebar',
  main: 'apsis.slot.main',
  rightbar: 'apsis.slot.rightbar',
  'shell.bottom': 'apsis.slot.bottom',
  'shell.leading': 'apsis.slot.leading',
  'shell.overlay': 'apsis.slot.overlay',
}

const PUBLIC_SLOT_SPECS: Readonly<Record<PublicSlotName, { readonly kind: string; readonly scope: string }>> = {
  sidebar: { kind: 'single', scope: 'root' },
  main: { kind: 'keyed', scope: 'root' },
  rightbar: { kind: 'single', scope: 'root' },
  'shell.bottom': { kind: 'single', scope: 'root' },
  'shell.leading': { kind: 'single', scope: 'root' },
  'shell.overlay': { kind: 'list', scope: 'root' },
}

const SUPERVISED_SLOTS = new Set<string>([
  'sidebar',
  'main',
  'rightbar',
  'shell.bottom',
  'shell.leading',
])

interface StoredSlotEntryLike {
  readonly options: {
    readonly key?: string
    readonly id?: string
  }
  readonly registrant?: string
}

interface SidebarRightControllerLike {
  readonly mounted?: HostObservable<string | undefined>
  isExpanded(): boolean
  toggleExpanded(): void
  commandTarget(element?: Element | null): unknown
  toggleFullscreen(target: unknown): void
  openResource?(address: string, options?: Record<string, unknown>): void
}

interface ApsisLayoutService {
  readonly panelInfo: HostObservable<PanelInfo>
  selectPanel(panelId: string | null): void
  beginNavigation(): AbortSignal
  toggleSidebar(): void
  openRightbar(track: boolean, fullscreen: boolean): void
  closeRightbar(): void
}

interface ClientContextLike {
  readonly slots: {
    provideRoot(payload: { hooks: { panelInfo: HostObservable<PanelInfo> } }): () => void
    register(
      options: {
        name: string
        id?: string
        key?: string
        order?: number
        priority?: number
        locale?: string
        children?: Record<string, { kind: string; scope: string }>
      },
      component: (props: never) => ReactNode,
    ): () => void
    inject?(slotName: string, callback: () => () => void): () => void
    entries(slotName: string): readonly StoredSlotEntryLike[]
    entriesOfSlot?(slotName: string): readonly StoredSlotEntryLike[]
    subscribe(slotName: string, listener: () => void): () => void
    onEntryError?(
      listener: (
        key: string,
        registration: StoredSlotEntryLike,
        error: unknown,
        info: { readonly abdicated: boolean },
      ) => void,
    ): () => void
  }
  readonly theme: {
    getTheme(): ThemeSnapshotLike
    overrideTokens(
      source: string,
      overrides: Readonly<Record<string, { readonly light: string; readonly dark: string }>>,
    ): () => void
  }
  readonly locale: {
    register(namespace: string, dicts: Readonly<Record<string, Readonly<Record<string, string>>>>): () => void
    bind(namespace: string): ShellTranslate
    subscribe?(listener: () => void): () => void
  }
  readonly shortcuts: {
    register(command: {
      readonly id: string
      readonly label: () => string
      readonly aliases?: readonly string[]
      readonly defaults: Readonly<
        Record<string, { readonly code: string; readonly modifiers: readonly string[] }>
      >
      readonly regions: readonly string[]
      readonly modals: readonly string[]
      readonly resolve: (ctx: { readonly modal: string | null }) =>
        | { readonly status: 'pass' }
        | { readonly status: 'handled'; readonly run: () => void }
    }): () => void
  }
  readonly reflect: {
    provide(name: string, value: unknown): () => Promise<void> | void
  }
  get?(name: string): unknown
  inject?(
    deps: readonly string[],
    callback: (child: ClientContextLike) => void,
  ): (() => void) | { dispose(): void } | void
  effect(fn: () => () => void, label?: string): void
  on(event: string, listener: (snapshot: ThemeSnapshotLike) => void): () => void
}

interface RenderSlotFn {
  (name: string, ownerProps?: Record<string, unknown>, options?: { entryKey?: string }): ReactNode
}

interface RenderFactorySlotFn {
  (
    name: string,
    props?: Record<string, unknown>,
    options?: { readonly fallback?: ReactNode },
  ): ReactNode
}

interface RootShellProps {
  readonly renderSlot: RenderSlotFn
  readonly renderFactorySlot?: RenderFactorySlotFn
  readonly SessionProvider?: EmbeddedSessionProviderComponent
  readonly usePanelInfo?: <R>(selector: (info: PanelInfo) => R) => R
  readonly useSessions?: <R>(selector: (state: SessionsSnapshotLike) => R) => R
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

/** Session-scoped child slot rendering DSH's full conversation renderer + InputBar inside Star Atlas floating windows. */
const APSIS_ATLAS_CONVERSATION_SLOT_NAME = 'apsis.atlas.conversation'

interface SlotCrashRecord extends SlotCrashInfo {
  readonly entryKey?: string
}

type SlotCrashMap = Readonly<Partial<Record<SupervisedSlotName, SlotCrashRecord>>>

interface SlotSupervisor {
  readonly crashes: HostObservable<SlotCrashMap>
  reloadSlot(slotName: PublicSlotName): void
  getOccupantPluginId(slotName: PublicSlotName, entryKey?: string): string | undefined
}

function createCrashStore(): {
  readonly observable: HostObservable<SlotCrashMap>
  setCrash(slot: SupervisedSlotName, record: SlotCrashRecord): void
  clearCrash(slot: SupervisedSlotName): void
  clearAll(): void
} {
  let map: SlotCrashMap = {}
  const listeners = new Set<() => void>()
  const emit = (): void => {
    for (const listener of [...listeners]) listener()
  }
  return {
    observable: {
      getSnapshot: () => map,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    setCrash(slot, record) {
      map = { ...map, [slot]: record }
      emit()
    },
    clearCrash(slot) {
      if (!(slot in map)) return
      const next = { ...map }
      delete next[slot]
      map = next
      emit()
    },
    clearAll() {
      if (Object.keys(map).length === 0) return
      map = {}
      emit()
    },
  }
}

interface PassthroughProps {
  readonly renderSlot: RenderSlotFn
  readonly ownerProps?: Record<string, unknown>
  readonly entryKey?: string
}

function createPassthroughComponent(publicSlot: PublicSlotName): (props: PassthroughProps) => ReactNode {
  return function ApsisSlotPassthrough({ renderSlot, ownerProps, entryKey }: PassthroughProps): ReactNode {
    if (publicSlot === 'main') {
      return renderSlot('main', ownerProps ?? {}, { entryKey: entryKey ?? 'conversation' })
    }
    return renderSlot(publicSlot, ownerProps ?? {})
  }
}

interface HeroNavigationBridge {
  readonly store: HostObservable<readonly NavigationSessionItem[] | undefined>
  getNavigationSessions: () => readonly NavigationSessionItem[] | undefined
  connect(upstream: HostObservable<readonly NavigationSessionItem[]>): () => void
  dispose(): void
}

function createHeroNavigationBridge(): HeroNavigationBridge {
  let upstream: HostObservable<readonly NavigationSessionItem[]> | null = null
  let unsubUpstream: (() => void) | null = null
  const listeners = new Set<() => void>()

  const emit = (): void => {
    for (const listener of [...listeners]) {
      listener()
    }
  }

  const detachUpstream = (): void => {
    unsubUpstream?.()
    unsubUpstream = null
    upstream = null
  }

  return {
    store: {
      getSnapshot: () => upstream?.getSnapshot(),
      subscribe: listener => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    getNavigationSessions: () => upstream?.getSnapshot(),
    connect(nextUpstream) {
      if (upstream === nextUpstream && unsubUpstream !== null) {
        return () => {
          if (upstream === nextUpstream) {
            detachUpstream()
            emit()
          }
        }
      }
      detachUpstream()
      upstream = nextUpstream
      unsubUpstream = nextUpstream.subscribe(() => {
        emit()
      })
      emit()
      return () => {
        if (upstream === nextUpstream) {
          detachUpstream()
          emit()
        }
      }
    },
    dispose() {
      detachUpstream()
      listeners.clear()
    },
  }
}

interface ConnectedShellBodyProps {
  readonly ctx: ClientContextLike
  readonly rootProps: RootShellProps
  readonly layoutStore: ApsisLayoutStore
  readonly layout: ApsisLayoutService
  readonly supervisor: SlotSupervisor
  readonly getSidebarRight: () => SidebarRightControllerLike | undefined
  readonly navigationBridge?: HeroNavigationBridge
  readonly sessionActionsBridge?: SessionActionsBridge
  readonly workspaceActionsBridge?: WorkspaceActionsBridge
  readonly partnerActionsBridge?: PartnerActionsBridge
  readonly environmentStore: WindowEnvironmentStore
  readonly appearanceStore: ApsisAppearanceStore
  readonly onOpenLoungeRoom?: (sessionId: string) => void
  readonly onOpenLoungeCreate?: () => void
  readonly onOpenUserPersonas?: () => void
  readonly loungeAdapter?: LoungeAdapter
  readonly loungeRightbarBridge?: LoungeRightbarBridge
  readonly onOpenSession?: (sessionId: string) => void | Promise<void>
  readonly onOpenArtifactInFocus?: (
    sessionId: string,
    moon: AtlasMoonItem,
    hint?: AtlasFocusTransitionHint,
  ) => void
  readonly atlasMinimizeBridge?: AtlasMinimizeBridge
  readonly draftStore?: ApsisDraftStore
  readonly onboardingController?: ApsisOnboardingController
  readonly t: ShellTranslate
}

function resolveReturnPostureFromHost(ctx: ClientContextLike): 'home' | 'focus' {
  try {
    const sessionsSvc = ctx.get?.('sessions') as
      | {
          readonly list?: {
            getSnapshot?(): {
              readonly byId?: Readonly<
                Record<
                  string,
                  | {
                      readonly id?: string
                      readonly blank?: boolean
                      readonly retainedBy?: Readonly<{ readonly mainView?: number }>
                    }
                  | undefined
                >
              >
            }
          }
        }
      | undefined
    const byId = sessionsSvc?.list?.getSnapshot?.()?.byId
    if (!byId) return 'home'
    const current = Object.values(byId).find(
      session => (session?.retainedBy?.mainView ?? 0) > 0,
    )
    if (!current || !current.id || current.blank) return 'home'
    return readLiveSessionBlank(ctx, current.id) ? 'home' : 'focus'
  } catch {
    return 'home'
  }
}

function ConnectedApsisShellBody({
  ctx,
  rootProps,
  layoutStore,
  layout,
  supervisor,
  getSidebarRight,
  navigationBridge,
  sessionActionsBridge,
  workspaceActionsBridge,
  partnerActionsBridge,
  environmentStore,
  appearanceStore,
  onOpenLoungeRoom,
  onOpenLoungeCreate,
  onOpenUserPersonas,
  loungeAdapter,
  loungeRightbarBridge,
  onOpenSession,
  onOpenArtifactInFocus,
  atlasMinimizeBridge,
  draftStore,
  onboardingController,
  t,
}: ConnectedShellBodyProps): ReactNode {
  const layoutState = useSyncExternalStore(
    layoutStore.state.subscribe,
    layoutStore.state.getSnapshot,
    layoutStore.state.getSnapshot,
  )
  const slotCrashes = useSyncExternalStore(
    supervisor.crashes.subscribe,
    supervisor.crashes.getSnapshot,
    supervisor.crashes.getSnapshot,
  )
  const onboardingSnapshot = useSyncExternalStore(
    useCallback(
      (listener: () => void) =>
        onboardingController ? onboardingController.store.subscribe(listener) : () => {},
      [onboardingController],
    ),
    () => (onboardingController ? onboardingController.store.getSnapshot() : null),
    () => (onboardingController ? onboardingController.store.getSnapshot() : null),
  )
  const shellRef = useRef<HTMLDivElement>(null)
  const rightbarRef = useRef<HTMLElement>(null)
  const [metrics, setMetrics] = useState<ShellMetrics>(DEFAULT_SHELL_METRICS)
  const metricsRef = useRef<ShellMetrics>(metrics)
  metricsRef.current = metrics

  // Measure the app container width via ResizeObserver (never screen.width) + read CSS tokens.
  useIsomorphicLayoutEffect(() => {
    const el = shellRef.current
    if (!el) return
    let rafId: number | null = null
    let disposed = false

    const syncMeasurements = (): void => {
      const nextMetrics = readShellMetrics(el)
      setMetrics((prev) =>
        prev.sideW === nextMetrics.sideW &&
        prev.panelW === nextMetrics.panelW &&
        prev.frameGap === nextMetrics.frameGap &&
        prev.panelBreakpoint === nextMetrics.panelBreakpoint &&
        prev.readW === nextMetrics.readW &&
        prev.gutterMin === nextMetrics.gutterMin
          ? prev
          : nextMetrics,
      )
      const width = el.getBoundingClientRect().width
      if (width > 0) {
        layoutStore.setAppWidth(width, nextMetrics)
      }
    }

    syncMeasurements()

    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (disposed) return
      if (rafId === null) {
        rafId = requestAnimationFrame(() => {
          rafId = null
          syncMeasurements()
        })
      }
    })
    observer.observe(el)

    return () => {
      disposed = true
      observer.disconnect()
      if (rafId !== null) cancelAnimationFrame(rafId)
    }
  }, [layoutStore])

  const rawActivePanelId = rootProps.usePanelInfo
    ? rootProps.usePanelInfo(info => info.activePanelId)
    : layoutState.panelInfo.activePanelId
  const activePanelId = normalizeWorkshopPanelId(rawActivePanelId)
  const isLoungeActive = isLoungePanelId(activePanelId)
  const onboardingSuppressed =
    layoutState.posture === 'page' || layoutState.posture === 'atlas' || isLoungeActive
  const onboardingCardOpen = Boolean(
    onboardingSnapshot &&
      onboardingSnapshot.status === 'ready' &&
      onboardingSnapshot.needsModel &&
      onboardingSnapshot.presentation === 'open' &&
      !onboardingSuppressed,
  )

  const loungeRightbarState = useSyncExternalStore(
    useCallback(
      (listener: () => void) =>
        loungeRightbarBridge ? loungeRightbarBridge.state.subscribe(listener) : () => {},
      [loungeRightbarBridge],
    ),
    () =>
      loungeRightbarBridge
        ? loungeRightbarBridge.state.getSnapshot()
        : { open: false, portalHost: null },
    () =>
      loungeRightbarBridge
        ? loungeRightbarBridge.state.getSnapshot()
        : { open: false, portalHost: null },
  )

  const [loungeRightbarWidth, setLoungeRightbarWidth] = useState<number | null>(null)
  const isLoungeActiveRef = useRef(isLoungeActive)
  isLoungeActiveRef.current = isLoungeActive

  const handleLoungeRightbarHostRef = useCallback(
    (el: HTMLDivElement | null) => {
      loungeRightbarBridge?.setPortalHost(el)
    },
    [loungeRightbarBridge],
  )

  const activeLoungeRoomId = useSyncExternalStore(
    useCallback(
      (listener: () => void) =>
        loungeAdapter ? loungeAdapter.state.subscribe(listener) : () => {},
      [loungeAdapter],
    ),
    () => (loungeAdapter ? loungeAdapter.state.getSnapshot().activeRoomId : null),
    () => (loungeAdapter ? loungeAdapter.state.getSnapshot().activeRoomId : null),
  )

  // Close Lounge Rightbar automatically when navigating away from Lounge, leaving single-chat Rightbar intact.
  useEffect(() => {
    if (!isLoungeActive && loungeRightbarState.open) {
      loungeRightbarBridge?.setOpen(false)
    }
  }, [isLoungeActive, loungeRightbarState.open, loungeRightbarBridge])

  const effectiveLayoutState = useMemo(() => {
    if (!isLoungeActive) return layoutState
    return {
      ...layoutState,
      rightbarShown: loungeRightbarState.open,
      rightbarFullscreen: false,
      rightbarCardMode: 'docked-wing' as const,
      rightbarWidth: loungeRightbarWidth,
      rightbarFloatWidth: loungeRightbarWidth,
      pendingCollapseRightbar: false,
    }
  }, [isLoungeActive, layoutState, loungeRightbarState.open, loungeRightbarWidth])

  const geometry = useMemo(
    () => resolveShellGeometry(effectiveLayoutState, metrics),
    [effectiveLayoutState, metrics],
  )
  const geometryRef = useRef(geometry)
  geometryRef.current = geometry

  // Safety net: if downward crossing of 1600 raised pendingCollapseRightbar and native rightbar
  // didn't already collapse via `canShow: false` in its own useLayoutEffect, collapse it here.
  useEffect(() => {
    if (!layoutState.pendingCollapseRightbar) return
    const sidebarRight = getSidebarRight()
    if (sidebarRight?.isExpanded()) {
      try {
        sidebarRight.toggleExpanded()
      } catch {
        // Session may have unmounted concurrently.
      }
    }
    layoutStore.clearPendingCollapseRightbar()
  }, [layoutState.pendingCollapseRightbar, getSidebarRight, layoutStore])

  // Track discrete sidebar / rightbar-dock toggles for smooth transitions (never during resize or drag).
  const [dragging, setDragging] = useState(false)
  const [animating, setAnimating] = useState(0)
  const toggleSignature = `${String(geometry.sidebarInFlow)}:${geometry.rightbarMode}`
  const prevToggleRef = useRef(toggleSignature)
  const prevWidthRef = useRef(layoutState.appWidth)
  const animateLayout =
    !dragging &&
    prevWidthRef.current === layoutState.appWidth &&
    (animating > 0 || prevToggleRef.current !== toggleSignature)

  useIsomorphicLayoutEffect(() => {
    const widthChanged = prevWidthRef.current !== layoutState.appWidth
    prevWidthRef.current = layoutState.appWidth
    if (widthChanged) {
      prevToggleRef.current = toggleSignature
      setAnimating(0)
      return
    }
    if (prevToggleRef.current === toggleSignature) return
    prevToggleRef.current = toggleSignature
    setAnimating(count => count + 1)
  }, [toggleSignature, layoutState.appWidth])

  useEffect(() => {
    if (animating === 0) return
    const timer = setTimeout(() => {
      setAnimating(0)
    }, 520)
    return () => {
      clearTimeout(timer)
    }
  }, [animating])

  // Rightbar left-edge resize gesture (isolated per Lounge vs single-chat so Lounge resizing never mutates single-chat preferences)
  const rightbarDragOriginW = useRef(geometry.rightbarVisibleW)
  const handleRightbarResizeStart = useCallback(() => {
    rightbarDragOriginW.current = geometryRef.current.rightbarVisibleW
    setDragging(true)
  }, [])
  const handleRightbarResizeDelta = useCallback(
    (dx: number) => {
      const targetW = rightbarDragOriginW.current - dx
      if (isLoungeActiveRef.current) {
        const clamped = Math.max(
          RIGHTBAR_MIN_WIDTH,
          Math.min(geometryRef.current.rightbarMaxW, Math.round(targetW)),
        )
        setLoungeRightbarWidth(clamped)
        return
      }
      layoutStore.setRightbarWidth(targetW, metricsRef.current)
    },
    [layoutStore],
  )
  const handleRightbarResizeEnd = useCallback(() => {
    setDragging(false)
  }, [])
  const handleRightbarResizeReset = useCallback(() => {
    if (isLoungeActiveRef.current) {
      setLoungeRightbarWidth(null)
      return
    }
    layoutStore.resetRightbarWidth(metricsRef.current)
  }, [layoutStore])
  const handleRightbarResizeStep = useCallback(
    (deltaPx: number) => {
      const targetW = geometryRef.current.rightbarVisibleW + deltaPx
      if (isLoungeActiveRef.current) {
        const clamped = Math.max(
          RIGHTBAR_MIN_WIDTH,
          Math.min(geometryRef.current.rightbarMaxW, Math.round(targetW)),
        )
        setLoungeRightbarWidth(clamped)
        return
      }
      layoutStore.setRightbarWidth(targetW, metricsRef.current)
    },
    [layoutStore],
  )

  // §7 C #4 Rightbar Esc handler (single-chat & Lounge share docked persistence:
  // docked -> ignore Esc so users never accidentally dismiss persistent settings while chatting;
  // float / fullscreen -> Esc closes when no higher modal or tooltip sits above).
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (layoutStore.getState().posture === 'atlas') return
      if (isLoungeActive && loungeRightbarBridge) {
        if (
          !shouldCloseLoungeRightbarOnEscape(event, {
            rightbarOpen: loungeRightbarBridge.getState().open,
            rightbarMode: geometryRef.current.rightbarMode,
            doc: typeof document !== 'undefined' ? document : null,
          })
        ) {
          return
        }
        event.preventDefault()
        loungeRightbarBridge.requestClose()
        return
      }
      const action = resolveRightbarEscapeAction(
        event,
        rightbarRef.current,
        geometryRef.current.rightbarMode,
        typeof document !== 'undefined' ? document : null,
      )
      if (action === 'ignore') return
      const sidebarRight = getSidebarRight()
      if (!sidebarRight) return
      try {
        if (action === 'close') {
          if (sidebarRight.isExpanded()) {
            event.preventDefault()
            sidebarRight.toggleExpanded()
          }
        } else {
          const target = sidebarRight.commandTarget(null)
          if (target !== undefined) {
            event.preventDefault()
            sidebarRight.toggleFullscreen(target)
          }
        }
      } catch (err) {
        console.error('[apsis-ui-shell] rightbar Escape handling failed:', err)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [getSidebarRight, isLoungeActive, layoutStore, loungeRightbarBridge])

  const conversationCrash =
    slotCrashes.main &&
    (slotCrashes.main.entryKey === undefined || slotCrashes.main.entryKey === 'conversation')
      ? slotCrashes.main
      : null

  const pageCrash =
    activePanelId !== null &&
    slotCrashes.main &&
    (slotCrashes.main.entryKey === undefined || slotCrashes.main.entryKey === activePanelId)
      ? slotCrashes.main
      : null

  const sidebarContent = useMemo(
    () => (
      <SlotErrorBoundary
        slotName="sidebar"
        pluginId={supervisor.getOccupantPluginId('sidebar')}
        externalCrash={slotCrashes.sidebar ?? null}
        onReload={() => supervisor.reloadSlot('sidebar')}
        t={t}
      >
        {rootProps.renderSlot(INTERNAL_HOST_SLOTS.sidebar, {
          ownerProps: {
            collapsed: geometry.sidebarCollapsed,
            width: geometry.sidebarContentWidth,
            drawer: geometry.isDrawer,
          },
        })}
      </SlotErrorBoundary>
    ),
    [
      rootProps.renderSlot,
      geometry.sidebarCollapsed,
      geometry.sidebarContentWidth,
      geometry.isDrawer,
      slotCrashes.sidebar,
      supervisor,
      t,
    ],
  )

  // W-27: Keep `'conversation'` mounted persistently so opening/closing Settings, Memory,
  // Lounge, or Workshop never unmounts & cold-rebuilds Lexical, MetalFx, GooeyGroup, or
  // the conversation transcript (eliminating ~200ms of forced reflow on every panel close).
  const mainContent = useMemo(
    () => (
      <SlotErrorBoundary
        slotName="main"
        pluginId={supervisor.getOccupantPluginId('main', 'conversation')}
        externalCrash={conversationCrash}
        onReload={() => supervisor.reloadSlot('main')}
        t={t}
      >
        {rootProps.renderSlot(INTERNAL_HOST_SLOTS.main, {
          entryKey: 'conversation',
        })}
      </SlotErrorBoundary>
    ),
    [rootProps.renderSlot, conversationCrash, supervisor, t],
  )

  const focusOverlayContent = useMemo(
    () =>
      isLoungeActive && activePanelId !== null ? (
        <SlotErrorBoundary
          slotName="main"
          pluginId={supervisor.getOccupantPluginId('main', activePanelId)}
          externalCrash={pageCrash}
          onReload={() => supervisor.reloadSlot('main')}
          t={t}
        >
          {rootProps.renderSlot(INTERNAL_HOST_SLOTS.main, {
            entryKey: activePanelId,
          })}
        </SlotErrorBoundary>
      ) : null,
    [rootProps.renderSlot, isLoungeActive, activePanelId, pageCrash, supervisor, t],
  )

  const pageContent = useMemo(
    () =>
      !isLoungeActive && activePanelId !== null ? (
        <SlotErrorBoundary
          slotName="main"
          pluginId={supervisor.getOccupantPluginId('main', activePanelId)}
          externalCrash={pageCrash}
          onReload={() => supervisor.reloadSlot('main')}
          t={t}
        >
          {rootProps.renderSlot(INTERNAL_HOST_SLOTS.main, {
            entryKey: activePanelId,
          })}
        </SlotErrorBoundary>
      ) : null,
    [rootProps.renderSlot, isLoungeActive, activePanelId, pageCrash, supervisor, t],
  )

  // P0-01 & P2-01: Keep single-chat Rightbar subtree persistently mounted (hidden while Lounge is active)
  // and provide a stable DOM portal host inside the same Rightbar for Lounge settings (zero ReactNode loop).
  const singleChatRightbarSlot = useMemo(
    () => (
      <SlotErrorBoundary
        slotName="rightbar"
        pluginId={supervisor.getOccupantPluginId('rightbar')}
        externalCrash={slotCrashes.rightbar ?? null}
        onReload={() => supervisor.reloadSlot('rightbar')}
        t={t}
      >
        {rootProps.renderSlot(INTERNAL_HOST_SLOTS.rightbar, {
          ownerProps: {
            width: geometry.rightbarVisibleW,
            viewportWidth: layoutState.appWidth,
            canShow: geometry.rightbarCanShow,
          },
        })}
      </SlotErrorBoundary>
    ),
    [
      rootProps.renderSlot,
      geometry.rightbarVisibleW,
      layoutState.appWidth,
      geometry.rightbarCanShow,
      slotCrashes.rightbar,
      supervisor,
      t,
    ],
  )

  const rightbarContent = useMemo(
    () => (
      <>
        <div
          style={isLoungeActive ? { display: 'none' } : { height: '100%' }}
          aria-hidden={isLoungeActive || undefined}
          data-apsis-single-rightbar-layer="true"
        >
          {singleChatRightbarSlot}
        </div>
        <div
          ref={handleLoungeRightbarHostRef}
          style={isLoungeActive ? { height: '100%' } : { display: 'none' }}
          aria-hidden={!isLoungeActive || undefined}
          data-apsis-rightbar-content={isLoungeActive ? 'true' : undefined}
          data-apsis-lounge-rightbar-host="true"
        />
      </>
    ),
    [isLoungeActive, singleChatRightbarSlot, handleLoungeRightbarHostRef],
  )

  const bottomContent = useMemo(
    () => (
      <SlotErrorBoundary
        slotName="shell.bottom"
        pluginId={supervisor.getOccupantPluginId('shell.bottom')}
        externalCrash={slotCrashes['shell.bottom'] ?? null}
        onReload={() => supervisor.reloadSlot('shell.bottom')}
        t={t}
      >
        {rootProps.renderSlot(INTERNAL_HOST_SLOTS['shell.bottom'], {})}
      </SlotErrorBoundary>
    ),
    [rootProps.renderSlot, slotCrashes['shell.bottom'], supervisor, t],
  )

  const leadingContent = useMemo(
    () => (
      <SlotErrorBoundary
        slotName="shell.leading"
        pluginId={supervisor.getOccupantPluginId('shell.leading')}
        externalCrash={slotCrashes['shell.leading'] ?? null}
        onReload={() => supervisor.reloadSlot('shell.leading')}
        t={t}
      >
        {rootProps.renderSlot(INTERNAL_HOST_SLOTS['shell.leading'], {})}
      </SlotErrorBoundary>
    ),
    [rootProps.renderSlot, slotCrashes['shell.leading'], supervisor, t],
  )

  const overlayContent = useMemo(
    () => rootProps.renderSlot(INTERNAL_HOST_SLOTS['shell.overlay'], {}),
    [rootProps.renderSlot],
  )

  const handleCloseDrawer = useCallback(() => {
    layoutStore.closeDrawer()
  }, [layoutStore])

  const handleCloseFloatingDrawer = useCallback(() => {
    layoutStore.setFloatingDrawerOpen(false)
  }, [layoutStore])

  const renderWorkshopPanelIcon = useCallback(
    (panelId: string, active: boolean, size = 16, fallback?: ReactNode): ReactNode =>
      rootProps.renderFactorySlot?.(
        'sidebar.panel.icon',
        {
          id: panelId,
          size,
          active,
        },
        fallback !== undefined ? { fallback } : undefined,
      ) ??
      fallback ??
      null,
    [rootProps.renderFactorySlot],
  )

  const spatialBridge = useSpatialShellBridge({
    ctx,
    layoutStore,
    layout,
    activePanelId,
    posture: layoutState.posture,
    drawerPinned: layoutState.drawerPinned,
    floatingDrawerOpen: layoutState.floatingDrawerOpen,
    drawerSearchFocusSeq: layoutState.drawerSearchFocusSeq,
    shellRef,
    hasSlotError: Object.keys(slotCrashes).length > 0,
    appearanceStore,
    onOpenLoungeRoom,
    onOpenLoungeCreate,
    activeLoungeRoomId,
    loungeAdapter,
    atlasMinimizeBridge,
    renderWorkshopPanelIcon: rootProps.renderFactorySlot ? renderWorkshopPanelIcon : undefined,
    draftStore,
    onboardingController,
    t,
  })

  useEffect(() => {
    if (!navigationBridge) return
    return navigationBridge.connect(spatialBridge.navigationSessionsStore)
  }, [navigationBridge, spatialBridge.navigationSessionsStore])

  useEffect(() => {
    if (!sessionActionsBridge) return
    return sessionActionsBridge.connect(spatialBridge.sessionActionHandlers)
  }, [sessionActionsBridge, spatialBridge.sessionActionHandlers])

  useEffect(() => {
    if (!workspaceActionsBridge) return
    workspaceActionsBridge.setHandlers(spatialBridge.workspaceActionHandlers)
    return () => {
      workspaceActionsBridge.setHandlers(null)
    }
  }, [workspaceActionsBridge, spatialBridge.workspaceActionHandlers])

  useEffect(() => {
    if (!partnerActionsBridge) return
    partnerActionsBridge.setHandlers(spatialBridge.partnerActionHandlers)
    return () => {
      partnerActionsBridge.setHandlers(null)
    }
  }, [partnerActionsBridge, spatialBridge.partnerActionHandlers])

  // Mount WebGL2 rain glass once Home or Focus is visited and keep it continuously alive across
  // Home <-> Focus transitions (W-30 Option A: zero-jump window continuity, with quiet focus-mode
  // cadence & reading-column drop clearance), hibernating at 0fps only on Page / Atlas postures.
  const isHomePosture = layoutState.posture === 'home'
  const isPagePosture = layoutState.posture === 'page'
  const isWindowBackdropActive = isHomePosture || layoutState.posture === 'focus'
  const [rainHasMounted, setRainHasMounted] = useState(isWindowBackdropActive)
  if (isWindowBackdropActive && !rainHasMounted) {
    setRainHasMounted(true)
  }
  const [pageAmbientHasMounted, setPageAmbientHasMounted] = useState(isPagePosture)
  if (isPagePosture && !pageAmbientHasMounted) {
    setPageAmbientHasMounted(true)
  }
  const homeBackgroundSlot = useMemo(
    () =>
      rainHasMounted ? (
        <ApsisRainGlassCanvas
          environmentStore={environmentStore}
          active={isWindowBackdropActive}
          ambientMode={isHomePosture ? 'home' : 'focus'}
        />
      ) : null,
    [rainHasMounted, isWindowBackdropActive, isHomePosture, environmentStore],
  )
  const pageBackgroundSlot = useMemo(
    () =>
      pageAmbientHasMounted ? (
        <ApsisPageAmbientCanvas active={isPagePosture} />
      ) : null,
    [pageAmbientHasMounted, isPagePosture],
  )
  const homeOverlaySlot = useMemo(
    () =>
      isHomePosture ? (
        <ApsisWindowEnvironmentPopover environmentStore={environmentStore} t={t} />
      ) : null,
    [isHomePosture, environmentStore, t],
  )
  const [serviceRev, setServiceRev] = useState(0)
  useEffect(() => {
    try {
      const onFn = ctx.on
      if (typeof onFn !== 'function') return
      return onFn.call(ctx, 'internal/service' as never, (() => {
        setServiceRev(prev => prev + 1)
      }) as never)
    } catch {
      return undefined
    }
  }, [ctx])

  // UX-4: `/btw` side questions live natively in the right-sidebar `apsis-btw` tab (no floating chat overlay).
  const sideQuestionOverlayContent: ReactNode = null

  // Lazy-mount 3D Star Atlas on first visit and keep WebGL2 + baked cubemap warm at 0fps
  // when inactive so Expand & Shrink transitions start on frame 0 without cold-boot stalls.
  const isAtlasActive = layoutState.posture === 'atlas' && activePanelId === null
  const [atlasHasMounted, setAtlasHasMounted] = useState(isAtlasActive)
  if (isAtlasActive && !atlasHasMounted) {
    setAtlasHasMounted(true)
  }
  const atlasActivityMode: AtlasActivityMode = isAtlasActive
    ? 'active'
    : spatialBridge.atlasTransition?.direction === 'expand'
      ? 'backdrop'
      : 'hibernated'

  const atlasBridgeSnapshotsRef = useRef({
    groupChatSnapshot: spatialBridge.atlasBridge.groupChatSnapshot,
    memorySnapshot: spatialBridge.atlasBridge.memorySnapshot,
    onBeginExpandTransition: spatialBridge.atlasBridge.onBeginExpandTransition,
  })
  atlasBridgeSnapshotsRef.current = {
    groupChatSnapshot: spatialBridge.atlasBridge.groupChatSnapshot,
    memorySnapshot: spatialBridge.atlasBridge.memorySnapshot,
    onBeginExpandTransition: spatialBridge.atlasBridge.onBeginExpandTransition,
  }

  const handleAtlasOpenArtifactInFocus = useMemo(
    () =>
      onOpenArtifactInFocus
        ? (
            sid: string,
            moon: AtlasMoonItem,
            hint?: AtlasFocusTransitionHint,
          ) => {
            const latest = atlasBridgeSnapshotsRef.current
            // Lounge group rooms use inline preview only (no right-side Focus Canvas tab)
            if (isSharedGroupSessionId(sid, latest.groupChatSnapshot, latest.memorySnapshot)) {
              return
            }
            if (hint?.sourceRect) {
              latest.onBeginExpandTransition(sid, false, hint)
            }
            onOpenArtifactInFocus(sid, moon, hint)
          }
        : undefined,
    [onOpenArtifactInFocus],
  )

  const hasSessionsRetain = useMemo(() => {
    if (typeof ctx.get !== 'function') return false
    try {
      const svc = ctx.get('sessions') as { readonly retain?: unknown } | undefined
      return typeof svc?.retain === 'function'
    } catch {
      return false
    }
  }, [ctx])

  const renderAtlasEmbeddedConversation = useMemo(() => {
    const SessionProvider = rootProps.SessionProvider
    const renderSlot = rootProps.renderSlot
    if (!SessionProvider || typeof renderSlot !== 'function' || !hasSessionsRetain) {
      return undefined
    }
    return (sessionId: string, options?: { readonly active: boolean }): ReactNode => (
      <ApsisEmbeddedConversation
        key={sessionId}
        ctx={ctx}
        sessionId={sessionId}
        source="apsisAtlas"
        SessionProvider={SessionProvider}
        renderConversationSlot={() => renderSlot(APSIS_ATLAS_CONVERSATION_SLOT_NAME, {})}
        hideInheritedHistory={false}
        active={options?.active ?? true}
        t={t}
      />
    )
  }, [ctx, rootProps.SessionProvider, rootProps.renderSlot, hasSessionsRetain, t])

  const renderAtlasEmbeddedLounge = useMemo(() => {
    if (!loungeAdapter) return undefined
    return (
      sessionId: string,
      options: {
        readonly settingsOpen: boolean
        readonly onCloseSettings: () => void
        readonly active: boolean
        readonly renderCodeBlock?: (ctx: LoungeCodeBlockRenderContext) => ReactNode
      },
    ): ReactNode => (
      <ApsisEmbeddedLounge
        key={sessionId}
        sessionId={sessionId}
        adapter={loungeAdapter}
        draftStore={draftStore}
        t={t}
        settingsOpen={options.settingsOpen}
        onCloseSettings={options.onCloseSettings}
        onOpenRoom={onOpenLoungeRoom}
        onOpenUserPersonas={onOpenUserPersonas}
        active={options.active}
        {...(options.renderCodeBlock ? { renderCodeBlock: options.renderCodeBlock } : {})}
      />
    )
  }, [loungeAdapter, draftStore, t, onOpenLoungeRoom, onOpenUserPersonas])

  const atlasContent = atlasHasMounted ? (
    <ApsisStarAtlas3D
      ctx={ctx}
      sessions={spatialBridge.atlasBridge.sessions}
      characters={spatialBridge.atlasBridge.characters}
      workspaces={spatialBridge.atlasBridge.workspaces}
      archivedSessionIds={spatialBridge.atlasBridge.archivedSessionIds}
      catalogReady={spatialBridge.atlasBridge.catalogReady}
      agentsSnapshot={spatialBridge.atlasBridge.agentsSnapshot}
      memorySnapshot={spatialBridge.atlasBridge.memorySnapshot}
      groupChatSnapshot={spatialBridge.atlasBridge.groupChatSnapshot}
      triggersSnapshot={spatialBridge.atlasBridge.triggersSnapshot}
      btwSnapshot={spatialBridge.atlasBridge.btwSnapshot}
      hostSessionRunningById={spatialBridge.atlasBridge.hostSessionRunningById}
      drawerPinned={layoutState.drawerPinned && !geometry.isDrawer}
      hoveredDrawerSessionId={spatialBridge.atlasBridge.hoveredDrawerSessionId}
      navigationCommand={spatialBridge.atlasBridge.navigationCommand}
      activityMode={atlasActivityMode}
      captureBackdropOnExpand={false}
      renderEmbeddedConversation={renderAtlasEmbeddedConversation}
      renderEmbeddedLounge={renderAtlasEmbeddedLounge}
      onCollapseUnpinnedDrawer={handleCloseFloatingDrawer}
      onOpenSessionFocus={spatialBridge.atlasBridge.onOpenSessionFocus}
      onOpenArtifactInFocus={handleAtlasOpenArtifactInFocus}
      onArchiveSession={spatialBridge.atlasBridge.onArchiveSession}
      onArchiveWorkspaceSessions={spatialBridge.atlasBridge.onArchiveWorkspaceSessions}
      onRequestDeleteWorkspace={spatialBridge.atlasBridge.onRequestDeleteWorkspace}
      onArchivePartnerSessions={spatialBridge.atlasBridge.onArchivePartnerSessions}
      onArchiveLoungeRooms={spatialBridge.atlasBridge.onArchiveLoungeRooms}
      onRequestDeletePartner={spatialBridge.atlasBridge.onRequestDeletePartner}
      onUnarchiveSession={spatialBridge.atlasBridge.onUnarchiveSession}
      onRestoreAndOpenSession={spatialBridge.atlasBridge.onRestoreAndOpenSession}
      loadArchivedHistory={spatialBridge.atlasBridge.loadArchivedHistory}
      previewDeleteSession={spatialBridge.atlasBridge.previewDeleteSession}
      deleteSession={spatialBridge.atlasBridge.deleteSession}
      deleteLoungeRoom={spatialBridge.atlasBridge.deleteLoungeRoom}
      registerLiveWindowsLayoutGetter={spatialBridge.atlasBridge.registerLiveWindowsLayoutGetter}
      draftStore={draftStore}
      t={t}
    />
  ) : undefined

  return (
    <>
      <DocumentTitle
        productTitle={t('brand.title')}
        useSessions={rootProps.useSessions}
        usePanelInfo={rootProps.usePanelInfo}
      />
      <ApsisShellView
        geometry={geometry}
        metrics={metrics}
        posture={layoutState.posture}
        drawerOpen={layoutState.drawerOpen}
        dragging={dragging}
        animateLayout={animateLayout}
        shellRef={shellRef}
        rightbarRef={rightbarRef}
        onCloseDrawer={handleCloseDrawer}
        onRightbarResizeStart={handleRightbarResizeStart}
        onRightbarResizeDelta={handleRightbarResizeDelta}
        onRightbarResizeEnd={handleRightbarResizeEnd}
        onRightbarResizeReset={handleRightbarResizeReset}
        onRightbarResizeStep={handleRightbarResizeStep}
        sidebarContent={sidebarContent}
        railContent={layoutState.spatialRailEnabled ? spatialBridge.railContent : undefined}
        sessionDrawerContent={
          layoutState.spatialRailEnabled ? spatialBridge.sessionDrawerContent : undefined
        }
        drawerPinned={layoutState.drawerPinned}
        floatingDrawerOpen={layoutState.floatingDrawerOpen}
        onCloseFloatingDrawer={handleCloseFloatingDrawer}
        rightbarCardMode={effectiveLayoutState.rightbarCardMode}
        mainContent={mainContent}
        focusOverlayContent={focusOverlayContent}
        pageContent={pageContent}
        pageChromeHeader={spatialBridge.pageChromeHeader}
        atlasContent={atlasContent}
        rightbarContent={rightbarContent}
        bottomContent={bottomContent}
        leadingContent={leadingContent}
        overlayContent={overlayContent}
        homeBackgroundSlot={homeBackgroundSlot}
        homeBackgroundKeepAlive={rainHasMounted}
        homeBackgroundInFocus
        pageBackgroundSlot={pageBackgroundSlot}
        pageBackgroundKeepAlive={pageAmbientHasMounted}
        homeOverlaySlot={homeOverlaySlot}
        bottomAuraContent={spatialBridge.bottomAuraContent}
        edgeOutlineContent={spatialBridge.edgeOutlineContent}
        sideQuestionOverlayContent={sideQuestionOverlayContent}
        atlasTransition={spatialBridge.atlasTransition}
        onAtlasTransitionComplete={spatialBridge.clearAtlasTransition}
        onboardingCardOpen={onboardingCardOpen}
        t={t}
      />
      {spatialBridge.sessionActionModalsContent}
      {onboardingController ? (
        <ApsisModelOnboardingCard
          controller={onboardingController}
          suppressedByPosture={onboardingSuppressed}
          t={t}
        />
      ) : null}
    </>
  )
}

export const name = 'apsis-ui-shell-client'
export const inject = ['slots', 'theme', 'locale', 'shortcuts']

export function apply(ctx: ClientContextLike): void {
  // 0. Default DSH 0.3.0 `ui-session-panel` to collapsed on first launch when no user preference
  //    has been saved yet (docked mode keeps explicit-toggle-only behavior with zero click-outside
  //    auto-dismissal). If `ui-session-panel` already instantiated its store before `ui-shell`
  //    applied, perform one silent initial collapse so first boot stays uncluttered.
  const SESSION_PANEL_PINNED_KEY = 'dsh.sessionPanel.pinned'
  let shouldSyncInitialSessionPanelCollapse = false
  try {
    if (
      typeof localStorage !== 'undefined' &&
      localStorage.getItem(SESSION_PANEL_PINNED_KEY) === null
    ) {
      localStorage.setItem(SESSION_PANEL_PINNED_KEY, 'false')
      shouldSyncInitialSessionPanelCollapse = true
    }
  } catch {
    // Ignore storage restrictions
  }
  if (shouldSyncInitialSessionPanelCollapse && typeof document !== 'undefined') {
    ctx.effect(() => {
      const hasSessionPanelAlready = (() => {
        try {
          return ctx.get?.('sessionPanelActivities') !== undefined
        } catch {
          return false
        }
      })()
      if (!hasSessionPanelAlready) return () => {}
      let settled = false
      let observer: MutationObserver | null = null
      const stop = (): void => {
        if (settled) return
        settled = true
        observer?.disconnect()
        observer = null
      }
      const tryCollapseOnce = (): boolean => {
        if (settled) return true
        try {
          if (localStorage.getItem(SESSION_PANEL_PINNED_KEY) !== 'false') {
            stop()
            return true
          }
        } catch {
          // Proceed with DOM check
        }
        const toggle = document.querySelector<HTMLButtonElement>(
          "[data-apsis-root-shell] [data-session-panel-toggle][aria-expanded='true']:not([aria-disabled='true'])",
        )
        if (!toggle) return false
        const panel = document.querySelector("[data-apsis-root-shell] [data-session-panel='docked']")
        if (!panel) return false
        stop()
        toggle.click()
        return true
      }
      if (!tryCollapseOnce() && typeof MutationObserver !== 'undefined') {
        observer = new MutationObserver(() => {
          tryCollapseOnce()
        })
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['aria-expanded', 'aria-disabled', 'data-session-panel'],
        })
      }
      return stop
    }, 'apsis-ui-shell: default session panel collapsed on first launch')
  }

  // 1. Register Apsis shell i18n dictionary (falls back to 'common' automatically in ui-locale).
  ctx.effect(
    () => ctx.locale.register(APSIS_SHELL_LOCALE_NS, APSIS_SHELL_LOCALES),
    'apsis-ui-shell: locale dictionaries',
  )

  // 2. Mount lifecycle-managed CSS (<style data-apsis-style>) & Apsis theme takeover.
  // Retracts in exact reverse order on dispose: presenter -> theme overrides -> styles.
  let refreshThemeOverrides: (() => void) | null = null

  ctx.effect(() => {
    const disposeStyles = mountApsisStyles()
    let disposeFavicons: (() => void) | null = null
    let disposeOverrides: (() => void) | null = null
    let presenter: ApsisThemePresenter | null = null
    let offTheme: (() => void) | null = null

    const cleanup = (): void => {
      refreshThemeOverrides = null
      try {
        offTheme?.()
      } finally {
        offTheme = null
        try {
          presenter?.dispose()
        } finally {
          presenter = null
          try {
            disposeOverrides?.()
          } finally {
            disposeOverrides = null
            try {
              disposeFavicons?.()
            } finally {
              disposeFavicons = null
              disposeStyles()
            }
          }
        }
      }
    }

    try {
      disposeFavicons = mountApsisBrandFavicons()
      disposeOverrides = ctx.theme.overrideTokens('apsis-ui-shell', buildApsisThemeOverrides())
      let refreshingOverrides = false

      const refreshOverrides = (): void => {
        if (refreshingOverrides) return
        refreshingOverrides = true
        try {
          // Atomic replacement keeps the override layer continuously mounted (no intermediate native flash)
          // while bumping `ThemeRuntime.revision` so xterm `TerminalScreen` repaints its palette immediately.
          disposeOverrides = ctx.theme.overrideTokens('apsis-ui-shell', buildApsisThemeOverrides())
        } finally {
          refreshingOverrides = false
        }
      }
      refreshThemeOverrides = refreshOverrides

      const activePresenter = new ApsisThemePresenter({
        onApsisThemeChange: refreshOverrides,
      })
      presenter = activePresenter
      activePresenter.start()
      activePresenter.apply(ctx.theme.getTheme())

      offTheme = ctx.on('theme/change', (snapshot) => {
        activePresenter.apply(snapshot)
      })
    } catch (err) {
      try {
        cleanup()
      } catch {
        // Preserve original theme-init error while rolling back mounted styles and observers
      }
      throw err
    }

    return cleanup
  }, 'apsis-ui-shell: styles and theme takeover')

  // 3. Layout service, 6-passthrough-slot indirection for per-slot ErrorBoundary reload, & shortcuts.
  // Shared minimize-to-Atlas bridge connecting fullscreen single-chat & Lounge headers back to Star Atlas.
  const atlasMinimizeBridge = createAtlasMinimizeBridge()
  // Shared persistent draft store coordinating single-chat, Home (partner × workspace), Lounge & Star Atlas (`W-10`).
  const draftStore = createApsisDraftStore()
  const onboardingControllerRef: { current: ApsisOnboardingController | null } = { current: null }
  const openSettingsPanelRef: {
    current: ((target?: SettingsDeepLinkTarget) => boolean) | null
  } = { current: null }
  const openHomeSessionRef: {
    current: ((sessionId: string) => void | Promise<void>) | null
  } = { current: null }
  ctx.effect(() => () => {
    onboardingControllerRef.current = null
    openSettingsPanelRef.current = null
    openHomeSessionRef.current = null
    draftStore.dispose()
  }, 'apsis-ui-shell: persistent draft store')

  ctx.effect(() => {
    // Align frame-0 posture with the persisted startup landing preference (`'home'` by default)
    // so Rain Window mounts & fetches in parallel with DSH session hydration instead of sitting
    // on the dark Focus chat backdrop until `api/session/create` returns.
    const initialPosture = peekShouldRedirectStartupToHome(
      readPersistedStartupLanding(),
    )
      ? ('home' as const)
      : ('focus' as const)
    const layoutStore = createApsisLayoutStore({
      spatialRailEnabled: true,
      initialPosture,
    })
    const crashStore = createCrashStore()
    let navAbort = new AbortController()
    let reloadingSlot: PublicSlotName | null = null
    let shortcutHandledTimestamp = -1

    const boundTranslate = ctx.locale.bind(APSIS_SHELL_LOCALE_NS)
    const fallbackTranslate = createShellTranslator()
    const defaultTranslate: ShellTranslate = (key, params) => {
      try {
        return boundTranslate(key, params)
      } catch {
        return fallbackTranslate(key, params)
      }
    }
    const slotTranslateCache = new WeakMap<
      (key: string, params?: Record<string, unknown>) => string,
      ShellTranslate
    >()
    const resolveT = (slotT?: (key: string, params?: Record<string, unknown>) => string): ShellTranslate => {
      if (!slotT) return defaultTranslate
      let cached = slotTranslateCache.get(slotT)
      if (!cached) {
        cached = (key: ApsisShellLocaleKey, params) =>
          slotT(key, params as Record<string, unknown> | undefined)
        slotTranslateCache.set(slotT, cached)
      }
      return cached
    }

    const retainMainPanels = (): void => {
      if (reloadingSlot === 'main') return
      const keys = ctx.slots
        .entries('main')
        .flatMap(entry => (entry.options.key === undefined ? [] : [entry.options.key]))
      layoutStore.retainMainPanels(keys)
    }

    const memoryDeepLink = createPanelDeepLink<MemoryPageDeepLinkTarget>()
    const loungeDeepLink = createPanelDeepLink<LoungeDeepLinkTarget>()
    const settingsDeepLink = createPanelDeepLink<SettingsDeepLinkTarget>()
    const automationDeepLink = createPanelDeepLink<AutomationDeepLinkTarget>()
    let selectingMemoryViaDeepLink = false
    let selectingLoungeViaDeepLink = false
    let selectingSettingsViaDeepLink = false
    let selectingAutomationViaDeepLink = false

    const layout: ApsisLayoutService = {
      panelInfo: layoutStore.panelInfo,
      selectPanel(requestedId: string | null) {
        const panelId = normalizeWorkshopPanelId(requestedId)
        if (panelId !== null) {
          const exists = ctx.slots.entries('main').some(entry => entry.options.key === panelId)
          if (!exists) {
            throw new Error(`apsis-ui-shell: main panel "${panelId}" is not registered`)
          }
        }
        if (
          !selectingMemoryViaDeepLink &&
          (panelId === 'apsis-memory' || panelId === 'memory' || panelId === 'memory-profiles')
        ) {
          memoryDeepLink.clearPending()
        }
        if (
          !selectingLoungeViaDeepLink &&
          (panelId === 'apsis-lounge' || panelId === 'lounge' || panelId === 'group-chat')
        ) {
          loungeDeepLink.clearPending()
        }
        if (
          !selectingSettingsViaDeepLink &&
          (panelId === 'apsis-settings' || panelId === 'settings')
        ) {
          settingsDeepLink.clearPending()
        }
        if (!selectingAutomationViaDeepLink) automationDeepLink.clearPending()
        navAbort.abort()
        layoutStore.selectPanel(panelId)
      },
      beginNavigation() {
        navAbort.abort()
        navAbort = new AbortController()
        return navAbort.signal
      },
      toggleSidebar() {
        layoutStore.toggleSidebar()
      },
      openRightbar(track: boolean, fullscreen: boolean) {
        layoutStore.openRightbar(track, fullscreen)
      },
      closeRightbar() {
        layoutStore.closeRightbar()
      },
    }

    const hostDisposers = new Map<PublicSlotName, () => void>()

    const registerPublicSlotHost = (publicSlot: PublicSlotName): void => {
      hostDisposers.get(publicSlot)?.()
      const internalSlot = INTERNAL_HOST_SLOTS[publicSlot]
      const spec = PUBLIC_SLOT_SPECS[publicSlot]
      const dispose = ctx.slots.register(
        {
          name: internalSlot,
          children: {
            [publicSlot]: { kind: spec.kind, scope: spec.scope },
          },
        },
        createPassthroughComponent(publicSlot) as (props: never) => ReactNode,
      )
      hostDisposers.set(publicSlot, dispose)
    }

    const supervisor: SlotSupervisor = {
      crashes: crashStore.observable,
      reloadSlot(slotName: PublicSlotName) {
        reloadingSlot = slotName
        try {
          if (SUPERVISED_SLOTS.has(slotName)) {
            crashStore.clearCrash(slotName as SupervisedSlotName)
          }
          hostDisposers.get(slotName)?.()
          hostDisposers.delete(slotName)
          registerPublicSlotHost(slotName)
        } finally {
          reloadingSlot = null
        }
        if (slotName === 'main') {
          retainMainPanels()
        }
      },
      getOccupantPluginId(slotName: PublicSlotName, entryKey?: string): string | undefined {
        const list = ctx.slots.entriesOfSlot?.(slotName) ?? ctx.slots.entries(slotName)
        if (slotName === 'main' && entryKey !== undefined) {
          return (
            list.find(entry => entry.options.key === entryKey)?.registrant ??
            ctx.slots.entries(slotName).find(entry => entry.options.key === entryKey)?.registrant
          )
        }
        return list[0]?.registrant ?? ctx.slots.entries(slotName)[0]?.registrant
      },
    }

    const getSidebarRight = (): SidebarRightControllerLike | undefined => {
      const candidate = ctx.get?.('sidebarRight') as Partial<SidebarRightControllerLike> | undefined
      if (
        candidate &&
        typeof candidate.isExpanded === 'function' &&
        typeof candidate.toggleExpanded === 'function' &&
        typeof candidate.commandTarget === 'function' &&
        typeof candidate.toggleFullscreen === 'function'
      ) {
        return candidate as SidebarRightControllerLike
      }
      return undefined
    }

    const windowEnvironmentStore = createWindowEnvironmentStore()
    const appearanceStore = createAppearanceStore({
      themeMirror: ctx.theme as ApsisThemeMirrorLike,
      onThemeApplied: () => {
        refreshThemeOverrides?.()
      },
    })
    const weatherClient = createWeatherClient({
      windowEnvironmentStore,
      getCoreInfraClient: () => readApsisClients(ctx).coreInfra,
    })
    const resolveClassicSettingsOpener = (): (() => void) | null => {
      try {
        const slotApi = ctx.slots as unknown as {
          readonly entriesOfSlot?: (slot: string) => readonly unknown[]
          readonly entries: (slot: string) => readonly unknown[]
        }
        const entries = (
          typeof slotApi.entriesOfSlot === 'function'
            ? slotApi.entriesOfSlot('sidebar.settings')
            : slotApi.entries('sidebar.settings')
        ) as readonly {
          readonly store?: { create?(): { readonly actions?: { readonly open?: () => void } } }
          readonly options?: {
            readonly store?: { create?(): { readonly actions?: { readonly open?: () => void } } }
          }
        }[]
        for (const entry of entries) {
          const slotStore = entry.store ?? entry.options?.store
          const openFn = slotStore?.create?.()?.actions?.open
          if (typeof openFn === 'function') {
            return openFn
          }
        }
      } catch {
        // Ignore missing or uninitialized sidebar settings slot entries.
      }
      return null
    }
    const canOpenClassicSettings = (): boolean => resolveClassicSettingsOpener() !== null
    const openClassicSettings = (): void => {
      resolveClassicSettingsOpener()?.()
    }
    const resolveWorkshopPanelKey = (requestedId: string): string | undefined => {
      const panelId = normalizeWorkshopPanelId(requestedId)
      if (!panelId) return undefined
      try {
        const entries = ctx.slots.entries('main')
        const normalized = panelId.trim().toLowerCase()
        for (const entry of entries) {
          const key = entry.options?.key
          const id = entry.options?.id
          if (
            key === panelId ||
            id === panelId ||
            key?.toLowerCase() === normalized ||
            id?.toLowerCase() === normalized
          ) {
            return key ?? id
          }
        }
      } catch {
        // Ignore missing main slot entries.
      }
      return undefined
    }
    const canOpenWorkshopPanel = (panelId: string): boolean =>
      resolveWorkshopPanelKey(panelId) !== undefined
    const openWorkshopPanel = (panelId: string): boolean => {
      const targetKey = resolveWorkshopPanelKey(panelId)
      if (!targetKey) return false
      layoutStore.setFloatingDrawerOpen(false)
      layoutStore.setPosture('page')
      layout.selectPanel(targetKey)
      return true
    }
    const openMemoryPagePanel = (target?: MemoryPageDeepLinkTarget): boolean => {
      const memoryPanelKey = ctx.slots
        .entries('main')
        .map(entry => entry.options.key)
        .find(
          (key): key is string =>
            key === 'apsis-memory' || key === 'memory' || key === 'memory-profiles',
        )
      if (!memoryPanelKey) return false
      if (target) {
        memoryDeepLink.push(target)
        selectingMemoryViaDeepLink = true
      } else {
        memoryDeepLink.clearPending()
      }
      try {
        layoutStore.setFloatingDrawerOpen(false)
        layoutStore.setPosture('page')
        layout.selectPanel(memoryPanelKey)
      } finally {
        selectingMemoryViaDeepLink = false
      }
      return true
    }
    const openLoungePagePanel = (target?: LoungeDeepLinkTarget): boolean => {
      const loungePanelKey = ctx.slots
        .entries('main')
        .map(entry => entry.options.key)
        .find(
          (key): key is string =>
            key === 'apsis-lounge' || key === 'lounge' || key === 'group-chat',
        )
      if (!loungePanelKey) return false
      if (target) {
        loungeDeepLink.push(target)
        selectingLoungeViaDeepLink = true
      } else {
        loungeDeepLink.clearPending()
      }
      try {
        layoutStore.setFloatingDrawerOpen(false)
        layoutStore.setPosture('focus')
        layout.selectPanel(loungePanelKey)
      } finally {
        selectingLoungeViaDeepLink = false
      }
      return true
    }
    const openLoungeRoom = (sessionId: string): void => {
      const trimmed = sessionId.trim()
      if (!trimmed) return
      openLoungePagePanel({ sessionId: trimmed, mode: 'room' })
    }
    const openLoungeCreate = (): void => {
      openLoungePagePanel({ mode: 'create' })
    }
    const openAutomationPanel = (target?: AutomationDeepLinkTarget): boolean => {
      if (!canOpenWorkshopPanel(APSIS_WORKSHOP_AUTOMATION_PANEL_ID)) return false
      selectingAutomationViaDeepLink = true
      try {
        if (target) automationDeepLink.push(target)
        else automationDeepLink.clearPending()
        return openWorkshopPanel(APSIS_WORKSHOP_AUTOMATION_PANEL_ID)
      } finally {
        selectingAutomationViaDeepLink = false
      }
    }
    const openSettingsPanel = createSettingsPanelOpener(openAutomationPanel, target => {
      const settingsPanelKey = ctx.slots
        .entries('main')
        .map(entry => entry.options.key)
        .find((key): key is string => key === 'apsis-settings' || key === 'settings')
      if (!settingsPanelKey) return false
      if (target) {
        settingsDeepLink.push(target)
        selectingSettingsViaDeepLink = true
      } else {
        settingsDeepLink.clearPending()
      }
      try {
        layoutStore.setFloatingDrawerOpen(false)
        layoutStore.setPosture('page')
        layout.selectPanel(settingsPanelKey)
      } finally {
        selectingSettingsViaDeepLink = false
      }
      return true
    })
    const openHomeSession = (sessionId: string): void | Promise<void> => {
      const trimmed = sessionId.trim()
      if (!trimmed) return
      const uiWorkspace = ctx.get?.('uiWorkspace') as
        | { readonly openSession?: (id: string) => void | Promise<void> }
        | undefined
      layoutStore.setFloatingDrawerOpen(false)
      layoutStore.selectPanel(null)
      layoutStore.setPosture('focus')
      return uiWorkspace?.openSession?.(trimmed)
    }
    openSettingsPanelRef.current = openSettingsPanel
    openHomeSessionRef.current = openHomeSession
    const safeGetService = <T,>(serviceName: string): T | undefined => {
      try {
        return ctx.get?.(serviceName) as T | undefined
      } catch {
        return undefined
      }
    }
    const safeRemote = new Proxy<Record<string, unknown>>(
      {},
      {
        get(_target, prop) {
          if (typeof prop !== 'string') return undefined
          const dotted = safeGetService(`remote.${prop}`)
          if (dotted !== undefined) return dotted
          const rawRemote = safeGetService<Record<string, unknown>>('remote')
          if (!rawRemote) return undefined
          try {
            const val = rawRemote[prop]
            return typeof val === 'function' ? val.bind(rawRemote) : val
          } catch {
            return undefined
          }
        },
      },
    ) as unknown as LiveSettingsContextLike['remote']
    const settingsCtx: LiveSettingsContextLike = {
      get: (serviceName: string) =>
        serviceName === 'remote' ? safeRemote : safeGetService(serviceName),
      on: (event: string, listener: (...args: unknown[]) => void) =>
        ctx.on(event as never, listener as never),
      locale: ctx.locale as unknown as LiveSettingsContextLike['locale'],
      theme: ctx.theme as unknown as LiveSettingsContextLike['theme'],
      shortcuts: ctx.shortcuts as unknown as LiveSettingsContextLike['shortcuts'],
      get configForms() {
        return safeGetService<LiveSettingsContextLike['configForms']>('configForms')
      },
      get remote() {
        return safeRemote
      },
    }
    const settingsAdapter = createLiveSettingsAdapter({
      ctx: settingsCtx,
      appearanceStore,
      windowEnvironmentStore,
      weatherClient,
      openClassicSettings,
      canOpenClassicSettings,
      openWorkshopPanel,
      canOpenWorkshopPanel,
      subscribeSlot: (slotName, listener) => ctx.slots.subscribe(slotName, listener),
      openMemoryPage: target => {
        openMemoryPagePanel(target)
      },
      openSession: sessionId => {
        void openHomeSession(sessionId)
      },
    })
    const liveMemoryPageAdapter = createLiveMemoryPageAdapter(settingsCtx, {
      localeObservable: settingsAdapter.appearance.locale,
      openTriggersSettings: agentId => openAutomationPanel({ agentId }),
    })
    const liveLoungeAdapter = createLiveLoungeAdapter(settingsCtx, {
      localeObservable: settingsAdapter.appearance.locale,
    })
    const loungeRightbarBridge = createLoungeRightbarBridge()

    const getMainSessionIdForOnboarding = (): string | undefined => {
      try {
        const sessionsSvc = safeGetService<{
          readonly list?: {
            getSnapshot?(): {
              readonly byId?: Readonly<
                Record<
                  string,
                  | {
                      readonly id?: string
                      readonly retainedBy?: Readonly<{ readonly mainView?: number }>
                    }
                  | undefined
                >
              >
            }
          }
        }>('sessions')
        const byId = sessionsSvc?.list?.getSnapshot?.()?.byId
        if (!byId) return undefined
        const active = Object.values(byId).find(
          session => session !== undefined && (session.retainedBy?.mainView ?? 0) > 0,
        )
        return active?.id?.trim() || undefined
      } catch {
        return undefined
      }
    }

    const onboardingController = createApsisOnboardingController({
      modelsAdapter: settingsAdapter.models,
      getActiveSessionId: getMainSessionIdForOnboarding,
      getModelDirectory: sessionId => {
        const directories = safeGetService<{
          directoryFor?(id: string): PrismModelDirectoryLike | null | undefined
        }>('modelDirectories')
        return directories?.directoryFor?.(sessionId) ?? null
      },
      getAccountUi: () => safeGetService<OnboardingAccountUiServiceLike>('accountUi'),
      getRemoteAccount: () =>
        (safeRemote as unknown as { readonly account?: OnboardingRemoteAccountLike }).account,
      getRemoteModels: () =>
        (safeRemote as unknown as { readonly models?: OnboardingRemoteModelsLike }).models,
      getLocale: () => {
        try {
          return settingsAdapter.appearance.locale.getSnapshot().active || 'zh'
        } catch {
          return 'zh'
        }
      },
      getColorScheme: () => {
        try {
          return ctx.theme.getTheme?.().active?.colorScheme === 'light' ? 'light' : 'dark'
        } catch {
          return 'dark'
        }
      },
      subscribeAccountChange: listener => {
        try {
          if (typeof ctx.on !== 'function') return undefined
          return ctx.on('account-ui/change' as never, ((snap: OnboardingAccountSnapshotLike) => {
            listener(snap)
          }) as never)
        } catch {
          return undefined
        }
      },
      subscribeRemoteEvents: listener => {
        const remoteWithOn = safeRemote as unknown as {
          $on?(event: string, fn: () => void): () => void
        }
        if (typeof remoteWithOn?.$on !== 'function') return undefined
        const events = [
          'llm/adapters-updated',
          'llm/models-updated',
          'settings/document-updated',
          'credentials/record-updated',
          'credentials/reference-updated',
        ]
        const offs = events.map(evt => remoteWithOn.$on!(evt, listener))
        return () => {
          for (const off of offs) off()
        }
      },
      openModelSettings: () => {
        openSettingsPanel({ section: 'models' })
      },
    })
    onboardingControllerRef.current = onboardingController

    const heroNavigationBridge = createHeroNavigationBridge()
    const sessionActionsBridge = createSessionActionsBridge()
    const workspaceActionsBridge = createWorkspaceActionsBridge()
    const partnerActionsBridge = createPartnerActionsBridge()

    let artifactsControllerRef: ArtifactsControllerHandle | null = null
    let artifactOpenSeq = 0
    let cancelPendingArtifactOpen: (() => void) | null = null
    const openArtifactInFocus = (sessionId: string, moon: AtlasMoonItem): void => {
      const trimmed = sessionId.trim()
      if (!trimmed) return
      const targetNorm = normalizeApsisSessionId(trimmed)
      const entry = moon.artifactEntry
      const kind = moon.artifactKind ?? entry?.kind
      const code = entry?.code ?? moon.snippet ?? ''
      const lang =
        moon.artifactLang ?? entry?.lang ?? (kind === 'mermaid' ? 'mermaid' : 'html')

      cancelPendingArtifactOpen?.()
      cancelPendingArtifactOpen = null
      const mySeq = ++artifactOpenSeq

      let openResult: void | Promise<void>
      try {
        openResult = openHomeSession(trimmed)
      } catch {
        return
      }
      const hasInlineArtifactPayload = Boolean(kind && code.trim())
      const fileAddress =
        !hasInlineArtifactPayload && moon.filePath
          ? buildSessionFileAddress(trimmed, moon.filePath)
          : null
      if (!hasInlineArtifactPayload && !fileAddress) return

      const payload = hasInlineArtifactPayload
        ? {
            kind: kind!,
            lang,
            code,
            ...(entry?.meta ? { meta: entry.meta } : {}),
            origin: 'chat' as const,
          }
        : null

      const scheduleAdoptedOpen = (): void => {
        if (artifactOpenSeq !== mySeq) return
        const sr = getSidebarRight()
        const matchesMounted = (): boolean => {
          const mounted = sr?.mounted?.getSnapshot?.()
          if (!mounted) return false
          return mounted === trimmed || normalizeApsisSessionId(mounted) === targetNorm
        }
        const tryOpen = (): boolean => {
          if (artifactOpenSeq !== mySeq) return true
          if (payload) {
            if (!artifactsControllerRef) return true
            if (sr?.mounted && !matchesMounted()) return false
            return artifactsControllerRef.openInCanvas(trimmed, payload)
          }
          if (fileAddress) {
            if (!sr || typeof sr.openResource !== 'function') return true
            if (sr.mounted && !matchesMounted()) return false
            sr.openResource(fileAddress)
            return true
          }
          return true
        }

        if (tryOpen()) return
        if (!sr?.mounted) return

        let unsubMounted: (() => void) | null = null
        let pollTimer: ReturnType<typeof setInterval> | null = null
        let timeoutTimer: ReturnType<typeof setTimeout> | null = null
        const cleanup = (): void => {
          unsubMounted?.()
          unsubMounted = null
          if (pollTimer !== null) {
            clearInterval(pollTimer)
            pollTimer = null
          }
          if (timeoutTimer !== null) {
            clearTimeout(timeoutTimer)
            timeoutTimer = null
          }
          if (cancelPendingArtifactOpen === cleanup) {
            cancelPendingArtifactOpen = null
          }
        }
        cancelPendingArtifactOpen = cleanup

        const attempt = (): void => {
          if (tryOpen()) cleanup()
        }
        unsubMounted = sr.mounted.subscribe(attempt)
        pollTimer = setInterval(attempt, 40)
        timeoutTimer = setTimeout(cleanup, 2500)
      }

      if (openResult && typeof (openResult as Promise<void>).then === 'function') {
        void (openResult as Promise<void>).then(scheduleAdoptedOpen, () => {
          // Do not open an artifact into the wrong session when navigation rejects.
        })
      } else {
        scheduleAdoptedOpen()
      }
    }

    const openUserPersonasFromLounge = (): void => {
      loungeDeepLink.clearPending()
      openMemoryPagePanel({ kind: 'user-personas' })
    }

    const ApsisRootShell = (props: RootShellProps): ReactNode => {
      const t = resolveT(props.t)
      return (
        <ShellErrorBoundary t={t}>
          <ApsisMetalContextKeeper />
          <AppearanceProvider store={appearanceStore}>
            <WindowEnvironmentProvider store={windowEnvironmentStore}>
              <ConnectedApsisShellBody
                ctx={ctx}
                rootProps={props}
                layoutStore={layoutStore}
                layout={layout}
                supervisor={supervisor}
                getSidebarRight={getSidebarRight}
                navigationBridge={heroNavigationBridge}
                sessionActionsBridge={sessionActionsBridge}
                workspaceActionsBridge={workspaceActionsBridge}
                partnerActionsBridge={partnerActionsBridge}
                environmentStore={windowEnvironmentStore}
                appearanceStore={appearanceStore}
                onOpenLoungeRoom={openLoungeRoom}
                onOpenLoungeCreate={openLoungeCreate}
                onOpenUserPersonas={openUserPersonasFromLounge}
                loungeAdapter={liveLoungeAdapter}
                loungeRightbarBridge={loungeRightbarBridge}
                onOpenSession={openHomeSession}
                onOpenArtifactInFocus={openArtifactInFocus}
                atlasMinimizeBridge={atlasMinimizeBridge}
                draftStore={draftStore}
                onboardingController={onboardingController}
                t={t}
              />
            </WindowEnvironmentProvider>
          </AppearanceProvider>
        </ShellErrorBoundary>
      )
    }

    const disposePanelRoot = ctx.slots.provideRoot({
      hooks: { panelInfo: layout.panelInfo },
    })
    const disposeLayoutService = ctx.reflect.provide('layout', layout)

    const disposeRootSlot = ctx.slots.register(
      {
        name: 'root',
        locale: APSIS_SHELL_LOCALE_NS,
        children: {
          [INTERNAL_HOST_SLOTS.sidebar]: { kind: 'single', scope: 'root' },
          [INTERNAL_HOST_SLOTS.main]: { kind: 'single', scope: 'root' },
          [INTERNAL_HOST_SLOTS.rightbar]: { kind: 'single', scope: 'root' },
          [INTERNAL_HOST_SLOTS['shell.bottom']]: { kind: 'single', scope: 'root' },
          [INTERNAL_HOST_SLOTS['shell.leading']]: { kind: 'single', scope: 'root' },
          [INTERNAL_HOST_SLOTS['shell.overlay']]: { kind: 'single', scope: 'root' },
          [APSIS_ATLAS_CONVERSATION_SLOT_NAME]: { kind: 'single', scope: 'session' },
        },
      },
      ApsisRootShell as (props: never) => ReactNode,
    )

    const registerAtlasEmbeddedSlot = (): (() => void) =>
      ctx.slots.register(
        {
          name: APSIS_ATLAS_CONVERSATION_SLOT_NAME,
        },
        ApsisEmbeddedConversationSlotPanel as (props: never) => ReactNode,
      )
    const disposeAtlasEmbeddedSlot =
      typeof ctx.slots.inject === 'function'
        ? ctx.slots.inject(APSIS_ATLAS_CONVERSATION_SLOT_NAME, registerAtlasEmbeddedSlot)
        : registerAtlasEmbeddedSlot()

    // Register all 6 single-slot passthrough hosts synchronously so `ctx.slots.inject(...)`
    // fires immediately for every child plugin (sidebar, main, rightbar, bottom, leading, overlay).
    for (const publicSlot of Object.keys(INTERNAL_HOST_SLOTS) as PublicSlotName[]) {
      registerPublicSlotHost(publicSlot)
    }

    const disposeEntryError =
      ctx.slots.onEntryError?.((slotKey, registration, error) => {
        const pluginId = registration.registrant ?? 'unknown'
        if (slotKey === 'shell.overlay') {
          // §7 C #6: overlay list items log only; never take over the viewport.
          console.error(`[apsis-ui-shell] overlay slot entry crashed (plugin: ${pluginId}):`, error)
          return
        }
        if (!SUPERVISED_SLOTS.has(slotKey)) return

        const supervised = slotKey as SupervisedSlotName
        const survivors = ctx.slots.entriesOfSlot?.(slotKey) ?? []
        const hasSurvivor =
          supervised === 'main'
            ? survivors.some(entry => entry.options.key === registration.options.key)
            : survivors.length > 0
        if (hasSurvivor) return

        console.error(`[apsis-ui-shell] slot "${slotKey}" crashed (plugin: ${pluginId}):`, error)
        crashStore.setCrash(supervised, {
          pluginId,
          error,
          entryKey: registration.options.key,
        })
      }) ?? (() => {})

    // Register full-viewport `'apsis-settings'` panel inside DSH `'main'` slot
    const closeSettingsPanel = (): void => {
      settingsDeepLink.clearPending()
      layoutStore.setFloatingDrawerOpen(false)
      layoutStore.setPosture(resolveReturnPostureFromHost(ctx))
      layout.selectPanel(null)
    }
    const startHomeSessionWithPrompt = (options: {
      readonly prompt: string
      readonly agentPreset?: string
    }): boolean => {
      const uiWorkspace = safeGetService<{
        readonly startSession?: (
          workspaceId?: string,
          opts?: {
            readonly prompt?: string
            readonly whenDraftExists?: 'keep' | 'replace' | 'append'
            readonly agentPreset?: string
          },
        ) => void
      }>('uiWorkspace')
      if (typeof uiWorkspace?.startSession !== 'function') return false
      settingsDeepLink.clearPending()
      layoutStore.setFloatingDrawerOpen(false)
      layoutStore.setPosture('home')
      layout.selectPanel(null)
      uiWorkspace.startSession(undefined, {
        prompt: options.prompt,
        whenDraftExists: 'append',
        ...(options.agentPreset ? { agentPreset: options.agentPreset } : {}),
      })
      return true
    }
    const ApsisSettingsMainPanel = (props: {
      readonly t?: (key: string, params?: Record<string, unknown>) => string
    }): ReactNode => (
      <SlotErrorBoundary
        slotName="main"
        pluginId="apsis-ui-shell"
        onReload={() => supervisor.reloadSlot('main')}
        t={resolveT(props?.t)}
      >
        <ApsisSettingsPage
          adapter={settingsAdapter}
          deepLink={settingsDeepLink.observable}
          onConsumeDeepLink={settingsDeepLink.consume}
          onClose={closeSettingsPanel}
          onStartSessionInHome={startHomeSessionWithPrompt}
        />
      </SlotErrorBoundary>
    )
    const disposeSettingsPanel = ctx.slots.register(
      {
        name: 'main',
        key: 'apsis-settings',
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisSettingsMainPanel as (props: never) => ReactNode,
    )

    const ApsisAutomationMainPanel = (props: {
      readonly t?: (key: string, params?: Record<string, unknown>) => string
    }): ReactNode => {
      const t = resolveT(props?.t)
      return (
        <SlotErrorBoundary
          slotName="main"
          pluginId="apsis-ui-shell"
          onReload={() => supervisor.reloadSlot('main')}
          t={t}
        >
          <ApsisAutomationPage
            adapter={settingsAdapter.triggers}
            openSession={sessionId => void openHomeSession(sessionId)}
            deepLink={automationDeepLink.observable}
            onConsumeDeepLink={automationDeepLink.consume}
            onStartSessionInHome={startHomeSessionWithPrompt}
            t={t}
          />
        </SlotErrorBoundary>
      )
    }
    const disposeAutomationPanel = ctx.slots.register(
      {
        name: 'main',
        key: APSIS_WORKSHOP_AUTOMATION_PANEL_ID,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisAutomationMainPanel as (props: never) => ReactNode,
    )

    // Register full-viewport `'apsis-memory'` panel inside DSH `'main'` slot
    const closeMemoryPanel = (): void => {
      memoryDeepLink.clearPending()
      layoutStore.setFloatingDrawerOpen(false)
      layoutStore.setPosture(resolveReturnPostureFromHost(ctx))
      layout.selectPanel(null)
    }
    const ApsisMemoryMainPanel = (props: {
      readonly t?: (key: string, params?: Record<string, unknown>) => string
    }): ReactNode => (
      <SlotErrorBoundary
        slotName="main"
        pluginId="apsis-ui-shell"
        onReload={() => supervisor.reloadSlot('main')}
        t={resolveT(props?.t)}
      >
        <ApsisMemoryPage
          adapter={liveMemoryPageAdapter}
          deepLink={memoryDeepLink.observable}
          onConsumeDeepLink={memoryDeepLink.consume}
          onRequestDeletePartner={(agentId, opts) =>
            partnerActionsBridge.requestDeletePartner(agentId, opts)
          }
          onClose={closeMemoryPanel}
        />
      </SlotErrorBoundary>
    )
    const disposeMemoryPanel = ctx.slots.register(
      {
        name: 'main',
        key: 'apsis-memory',
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisMemoryMainPanel as (props: never) => ReactNode,
    )

    // Register first-class Focus-stage `'apsis-lounge'` panel inside DSH `'main'` slot
    const ApsisLoungeMainPanel = (props: {
      readonly t?: (key: string, params?: Record<string, unknown>) => string
    }): ReactNode => (
      <SlotErrorBoundary
        slotName="main"
        pluginId="apsis-ui-shell"
        onReload={() => supervisor.reloadSlot('main')}
        t={resolveT(props?.t)}
      >
        <ApsisLoungePage
          adapter={liveLoungeAdapter}
          draftStore={draftStore}
          deepLink={loungeDeepLink.observable}
          onConsumeDeepLink={loungeDeepLink.consume}
          onOpenUserPersonas={openUserPersonasFromLounge}
          onMinimizeToAtlas={sessionId =>
            atlasMinimizeBridge.requestMinimize({ sessionId, isGroup: true })
          }
          hideRoomList
          rightbarBridge={loungeRightbarBridge}
        />
      </SlotErrorBoundary>
    )
    const disposeLoungePanel = ctx.slots.register(
      {
        name: 'main',
        key: 'apsis-lounge',
        locale: APSIS_SHELL_LOCALE_NS,
      },
      ApsisLoungeMainPanel as (props: never) => ReactNode,
    )

    const disposeMainSub = ctx.slots.subscribe('main', retainMainPanels)
    retainMainPanels()

    // Register native `sidebar.left.toggle` shortcut + §7 C #4 Ctrl+B / Cmd+B fallback listener.
    const disposeShortcut = ctx.shortcuts.register({
      id: 'sidebar.left.toggle',
      label: () => boundTranslate('shortcut.toggleSidebar'),
      aliases: ['sidebar', 'toggle left sidebar'],
      defaults: {
        'desktop:macos': { code: 'KeyB', modifiers: ['primary'] },
        'desktop:windows': { code: 'KeyB', modifiers: ['primary'] },
        'desktop:linux': { code: 'KeyB', modifiers: ['primary'] },
        'web:macos': { code: 'KeyB', modifiers: ['primary', 'alt'] },
        'web:windows': { code: 'KeyB', modifiers: ['primary', 'alt'] },
      },
      regions: ['page', 'editable'],
      modals: ['sidebar'],
      resolve: ({ modal }) =>
        modal !== null && modal !== 'sidebar'
          ? { status: 'pass' }
          : {
              status: 'handled',
              run: () => {
                shortcutHandledTimestamp =
                  typeof performance !== 'undefined' ? performance.now() : Date.now()
                layout.toggleSidebar()
              },
            },
    })

    const readShortcutCatalogEntry = (commandId: string) => {
      try {
        const shortcutsAny = ctx.shortcuts as unknown as {
          readonly catalog?: {
            getSnapshot?(): readonly {
              readonly id: string
              readonly binding: {
                readonly code: string
                readonly secondCode?: string
                readonly modifiers: readonly string[]
              } | null
            }[]
          }
        }
        const rows = shortcutsAny?.catalog?.getSnapshot?.()
        if (!Array.isArray(rows)) return undefined
        const matched = rows.find(row => row?.id === commandId)
        if (!matched) return { found: false as const, binding: null }
        return { found: true as const, binding: matched.binding ?? null }
      } catch {
        return undefined
      }
    }

    const onCaptureKeyDown = (event: KeyboardEvent): void => {
      const doc = typeof document !== 'undefined' ? document : null
      const sidebarCatalogEntry = readShortcutCatalogEntry('sidebar.left.toggle')
      if (shouldHandleSidebarToggleKeydown(event, doc, { catalogEntry: sidebarCatalogEntry })) {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
        // Never double-toggle if `ctx.shortcuts` just handled this keydown event.
        if (shortcutHandledTimestamp >= 0 && now - shortcutHandledTimestamp < 32) {
          return
        }
        shortcutHandledTimestamp = now
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation?.()
        layout.toggleSidebar()
        return
      }
      const searchCatalogEntry = readShortcutCatalogEntry('session.search')
      if (shouldHandleDrawerSearchKeydown(event, doc, { catalogEntry: searchCatalogEntry })) {
        event.preventDefault()
        event.stopPropagation()
        // Block same-target `window` capture listeners (e.g. `dsh-spotlight`) from simultaneously
        // opening a second search modal on top of the Apsis Session Drawer and stealing focus.
        event.stopImmediatePropagation?.()
        layoutStore.focusDrawerSearch()
      }
    }

    const disposeSettingsShortcut = ctx.shortcuts.register({
      id: 'apsis.settings.open',
      label: () => boundTranslate('settings.title'),
      aliases: ['settings', 'preferences', 'apsis settings'],
      defaults: {
        'desktop:macos': { code: 'Comma', modifiers: ['primary', 'shift'] },
        'desktop:windows': { code: 'Comma', modifiers: ['primary', 'shift'] },
        'desktop:linux': { code: 'Comma', modifiers: ['primary', 'shift'] },
        'web:macos': { code: 'Comma', modifiers: ['primary'] },
        'web:windows': { code: 'Comma', modifiers: ['primary'] },
      },
      regions: ['page', 'editable'],
      modals: [],
      resolve: ({ modal }) =>
        modal !== null
          ? { status: 'pass' }
          : {
              status: 'handled',
              run: () => {
                const currentPanel = layoutStore.getState().panelInfo.activePanelId
                if (currentPanel === 'apsis-settings') {
                  closeSettingsPanel()
                } else {
                  layoutStore.setFloatingDrawerOpen(false)
                  layoutStore.setPosture('page')
                  layout.selectPanel('apsis-settings')
                }
              },
            },
    })

    const onSpotlightOpenCapture = (event: Event): void => {
      const doc = typeof document !== 'undefined' ? document : null
      if (doc?.documentElement?.getAttribute?.('data-apsis-shortcut-recording') === 'true') {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation?.()
      }
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', onCaptureKeyDown, true)
      window.addEventListener('dsh:spotlight:open', onSpotlightOpenCapture, true)
    }

    // Batch 2/3 (v0.3): Unified Window-Sill Hero HOC, Right Wing Accordion & Prism Composer/Reading Slots
    const getBatch2Clients = () => readApsisClients(ctx)
    const batch2Hooks = createApsisStoreHooks(getBatch2Clients)
    const openHomeMemoryPanel = (target?: AwayMemoryPanelTarget): boolean =>
      openMemoryPagePanel(target)
    const ApsisHeroFrameSlot = createApsisHeroFrameSlot({
      hooks: batch2Hooks,
      getClients: getBatch2Clients,
      getSessions: () => heroNavigationBridge.getNavigationSessions(),
      navigationSessionsStore: heroNavigationBridge.store,
      environmentStore: windowEnvironmentStore,
      onOpenSession: openHomeSession,
      onOpenLoungeRoom: openLoungeRoom,
      onOpenMemoryPanel: openHomeMemoryPanel,
      resolveT,
      ctx,
    })
    const registerHeroFrame = (): (() => void) =>
      ctx.slots.register(
        {
          name: 'conversation.hero.frame',
          id: 'pixel-whale',
          priority: -10,
          locale: APSIS_SHELL_LOCALE_NS,
        },
        ApsisHeroFrameSlot as (props: never) => ReactNode,
      )
    const disposeHeroFrame =
      typeof ctx.slots.inject === 'function'
        ? ctx.slots.inject('conversation.hero.frame', registerHeroFrame)
        : registerHeroFrame()

    // UX-2: Crystal-glass Hero workspace picker takeover (priority -10, zero child-slot re-declaration)
    // adding workspace deletion (wired to the shared high-risk confirmation modal) and preserving
    // native directory-picker / bridged `directoryFlow` fallback.
    const ApsisWorkspacePickerSlot = createApsisWorkspacePickerSlot({
      ctx,
      onRequestDeleteWorkspace: (workspaceId, options) => {
        workspaceActionsBridge.requestDeleteWorkspace(workspaceId, options)
      },
      resolveT,
    })
    const registerWorkspacePicker = (): (() => void) =>
      ctx.slots.register(
        {
          name: 'conversation.hero.workspace',
          id: 'apsis-workspace-picker',
          priority: -10,
          locale: APSIS_SHELL_LOCALE_NS,
        },
        ApsisWorkspacePickerSlot as (props: never) => ReactNode,
      )
    const disposeWorkspacePicker =
      typeof ctx.slots.inject === 'function'
        ? ctx.slots.inject('conversation.hero.workspace', registerWorkspacePicker)
        : registerWorkspacePicker()

    const artifactsController = createArtifactsController(ctx, {
      resolveT,
    })
    artifactsControllerRef = artifactsController
    const disposeArtifacts = (): void => {
      artifactsControllerRef = null
      artifactsController.dispose()
    }

    const renderWingSideQuestionSlot = (sessionId: string, wingT?: ShellTranslate): ReactNode => (
      <ConnectedWingBtwBranchBadge
        parentSessionId={sessionId}
        btwClient={readApsisClients(ctx).btw}
        t={wingT ?? defaultTranslate}
      />
    )

    let disposeRightWing: () => void
    let disposeBtwTab: () => void
    if (typeof ctx.inject === 'function') {
      const scope = ctx.inject(['sidebarRightTabs', 'sidebarRight'], child => {
        child.effect(() => {
          const ctrl = createRightWingController(child, {
            resolveT,
            layoutStore,
            getViewportWidth: () => layoutStore.getState().appWidth,
            onCardModeChange: mode => {
              layoutStore.setRightbarCardMode(mode)
            },
            onOpenPartnerMemory: agentId => {
              openMemoryPagePanel({
                ...(agentId ? { agentId } : {}),
                tab: 'memories',
              })
            },
            artifactStore: artifactsController.store,
            renderSideQuestionSlot: renderWingSideQuestionSlot,
          })
          return () => ctrl.dispose()
        }, 'apsis-ui-shell: right wing apsis-context tab')
        child.effect(() => {
          const btwCtrl = createBtwTabController(child, {
            resolveT,
            onOpenPromotedSession: sessionId => openHomeSession(sessionId),
          })
          return () => btwCtrl.dispose()
        }, 'apsis-ui-shell: right wing apsis-btw tab')
      })
      disposeRightWing = () => {
        if (typeof scope === 'function') {
          scope()
        } else if (scope && typeof scope.dispose === 'function') {
          scope.dispose()
        }
      }
      disposeBtwTab = () => {}
    } else {
      const rightWingController = createRightWingController(ctx, {
        resolveT,
        layoutStore,
        getViewportWidth: () => layoutStore.getState().appWidth,
        onCardModeChange: mode => {
          layoutStore.setRightbarCardMode(mode)
        },
        onOpenPartnerMemory: agentId => {
          openMemoryPagePanel({
            ...(agentId ? { agentId } : {}),
            tab: 'memories',
          })
        },
        artifactStore: artifactsController.store,
        renderSideQuestionSlot: renderWingSideQuestionSlot,
      })
      const btwTabController = createBtwTabController(ctx, {
        resolveT,
        onOpenPromotedSession: sessionId => openHomeSession(sessionId),
      })
      disposeRightWing = () => rightWingController.dispose()
      disposeBtwTab = () => btwTabController.dispose()
    }

    // UX-1: Silence upstream DSH preview notice ("DeepSeek Harness 0.2") & blocking DeepSeek-only
    // onboarding modal while `apsis-ui-shell` is active (restores automatically on Native UI switch).
    const ApsisOnboardingGate = (): ReactNode => null
    const registerOnboardingGate = (): (() => void) =>
      ctx.slots.register(
        {
          name: 'settings.onboarding',
          id: 'apsis-onboarding-gate',
          order: -1000,
          locale: APSIS_SHELL_LOCALE_NS,
        },
        ApsisOnboardingGate as (props: never) => ReactNode,
      )
    const disposeOnboardingGate =
      typeof ctx.slots.inject === 'function'
        ? ctx.slots.inject('settings.onboarding', registerOnboardingGate)
        : registerOnboardingGate()

    const disposePrismSlots = registerBatch2PrismSlots(ctx, {
      resolveT,
      onboardingController,
      modelsStateStore: settingsAdapter.models.state,
      loadModelsState: () => settingsAdapter.models.load(),
    })

    const disposeSessionHeaderMenu = registerSessionHeaderContextMenu(ctx, {
      bridge: sessionActionsBridge,
      getTranslate: () => defaultTranslate,
      getLang: () => (defaultTranslate('drawer.archived.roleUser') === 'You' ? 'en' : 'zh'),
    })

    // Step 5B: Reactive service readiness listener + Desktop notification click-ack + Browser fallback + Global presence-return
    const serviceReadyListeners = new Set<() => void>()
    const subscribeServiceReady = (listener: () => void): (() => void) => {
      serviceReadyListeners.add(listener)
      return () => {
        serviceReadyListeners.delete(listener)
      }
    }
    const notifyServiceReady = (): void => {
      for (const listener of [...serviceReadyListeners]) {
        try {
          listener()
        } catch {
          // Listener isolation.
        }
      }
    }
    let disposeServiceReadyEvent: (() => void) | undefined
    try {
      const onFn = ctx.on
      if (typeof onFn === 'function') {
        disposeServiceReadyEvent = onFn.call(ctx, 'internal/service' as never, (() => {
          notifyServiceReady()
        }) as never)
      }
    } catch {
      disposeServiceReadyEvent = undefined
    }

    const canOpenHostSession = (): boolean => {
      const uiWorkspace = safeGetService<{ readonly openSession?: unknown }>('uiWorkspace')
      return typeof uiWorkspace?.openSession === 'function'
    }

    const handleNotificationNavigateSession = async (target: {
      readonly sessionId: string
    }): Promise<boolean> => {
      const trimmed = target.sessionId.trim()
      if (!trimmed || !canOpenHostSession()) return false
      try {
        await openHomeSession(trimmed)
        void readApsisClients(ctx).triggers?.markSessionRead?.(trimmed)
        return true
      } catch {
        return false
      }
    }

    const hasDesktopBridge =
      typeof window !== 'undefined' &&
      Boolean((window as unknown as { apsisDesktop?: unknown }).apsisDesktop)

    const disposeDesktopNotificationNav = attachDesktopNotificationNavigation({
      canNavigate: canOpenHostSession,
      subscribeReady: subscribeServiceReady,
      onNavigateSession: handleNotificationNavigateSession,
    })

    let boundBrowserTriggersStore: HostObservable<ApsisTriggersSnapshotLike | null> | undefined
    let disposeCurrentBrowserFallback: () => void = () => {}
    const rebindBrowserNotificationFallback = (): void => {
      const nextStore = readApsisClients(ctx).triggers?.store
      if (nextStore === boundBrowserTriggersStore) return
      disposeCurrentBrowserFallback()
      boundBrowserTriggersStore = nextStore
      disposeCurrentBrowserFallback = attachBrowserNotificationFallback({
        triggersStore: nextStore,
        hasDesktopBridge,
        onNavigateSession: target => {
          void handleNotificationNavigateSession(target)
        },
      })
    }
    rebindBrowserNotificationFallback()
    const disposeBrowserFallbackRebind = subscribeServiceReady(rebindBrowserNotificationFallback)

    const disposePresenceReturn = attachPresenceReturnTracker({
      getReportFn: () => readApsisClients(ctx).triggers?.reportUserPresenceReturn,
      subscribeServiceReady,
    })

    return () => {
      disposePresenceReturn()
      disposeBrowserFallbackRebind()
      disposeCurrentBrowserFallback()
      disposeDesktopNotificationNav()
      disposeServiceReadyEvent?.()
      serviceReadyListeners.clear()
      disposeArtifacts()
      cancelPendingArtifactOpen?.()
      cancelPendingArtifactOpen = null
      artifactOpenSeq += 1
      disposeSessionHeaderMenu()
      disposePrismSlots()
      disposeOnboardingGate()
      disposeBtwTab()
      disposeRightWing()
      disposeWorkspacePicker()
      disposeHeroFrame()
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', onCaptureKeyDown, true)
        window.removeEventListener('dsh:spotlight:open', onSpotlightOpenCapture, true)
      }
      disposeSettingsShortcut()
      disposeShortcut()
      navAbort.abort()
      disposeLoungePanel()
      disposeMainSub()
      disposeMemoryPanel()
      disposeAutomationPanel()
      disposeSettingsPanel()
      disposeEntryError()
      crashStore.clearAll()
      for (const disposeHost of [...hostDisposers.values()].reverse()) {
        disposeHost()
      }
      hostDisposers.clear()
      disposeAtlasEmbeddedSlot()
      disposeRootSlot()
      disposePanelRoot()
      void disposeLayoutService()
      if (onboardingControllerRef.current === onboardingController) {
        onboardingControllerRef.current = null
      }
      if (openSettingsPanelRef.current === openSettingsPanel) {
        openSettingsPanelRef.current = null
      }
      if (openHomeSessionRef.current === openHomeSession) {
        openHomeSessionRef.current = null
      }
      onboardingController.dispose()
      loungeRightbarBridge.reset()
      liveLoungeAdapter.dispose()
      loungeDeepLink.clear()
      liveMemoryPageAdapter.dispose()
      memoryDeepLink.clear()
      settingsAdapter.dispose()
      settingsDeepLink.clear()
      automationDeepLink.clear()
      weatherClient.dispose()
      appearanceStore.dispose()
      partnerActionsBridge.dispose()
      workspaceActionsBridge.dispose()
      sessionActionsBridge.dispose()
      heroNavigationBridge.dispose()
      windowEnvironmentStore.dispose()
    }
  }, 'apsis-ui-shell: root shell takeover')

  // 4. Register Phase 4 Batch 1 single-chat UI slots (leaf / additive slots only; zero child slots)
  //    and guarantee zero DOM/style residue (`metal-fx-styles`) when switching back to native UI.
  ctx.effect(() => {
    const boundTranslate = ctx.locale.bind(APSIS_SHELL_LOCALE_NS)
    const fallbackTranslate = createShellTranslator()
    const resolveChatT = (
      slotT?: (key: string, params?: Record<string, unknown>) => string,
    ): ShellTranslate => {
      if (slotT) {
        return (key: ApsisShellLocaleKey, params) =>
          slotT(key, params as Record<string, unknown> | undefined)
      }
      return (key, params) => {
        try {
          return boundTranslate(key, params)
        } catch {
          return fallbackTranslate(key, params)
        }
      }
    }

    const disposeChatSlots = registerBatch1ChatSlots(ctx, resolveChatT, {
      onMinimizeToAtlas: sessionId =>
        atlasMinimizeBridge.requestMinimize({ sessionId, isGroup: false }),
      draftStore,
      modelSetupGate: {
        needsSetup: () => Boolean(onboardingControllerRef.current?.store.getSnapshot().needsModel),
        requestSetup: () => {
          onboardingControllerRef.current?.requestSetup()
        },
      },
    })
    const disposeStep5bSlots = registerStep5bChatSlots(ctx, resolveChatT)
    const disposeHistoryLookupToolView = registerHistoryLookupToolView(ctx, resolveChatT)
    const disposeUx3Slots = registerUx3ChatSlots(ctx, resolveChatT, {
      onOpenModelSettings: () => {
        openSettingsPanelRef.current?.({ section: 'models' })
      },
      onOpenSession: sessionId => openHomeSessionRef.current?.(sessionId),
    })
    return () => {
      disposeUx3Slots()
      disposeHistoryLookupToolView()
      disposeStep5bSlots()
      disposeChatSlots()
      cleanupMetalFxStyleResidue()
    }
  }, 'apsis-ui-shell: batch 1 single-chat slots')
}
