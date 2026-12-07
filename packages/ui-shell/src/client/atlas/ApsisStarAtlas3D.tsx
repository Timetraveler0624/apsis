import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import {
  normalizeApsisSessionId,
  type ApsisAgentProfileSnapshotLike,
  type ApsisBtwSnapshotLike,
  type ApsisDeleteSessionPreviewLike,
  type ApsisDeleteSessionResultLike,
  type ApsisGroupChatSnapshotLike,
  type ApsisMemorySnapshotLike,
  type ApsisServiceLookupLike,
  type ApsisTriggersSnapshotLike,
} from '../chat/apsis-stores.js'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import { useEffectiveMotionLevel } from '../motion/index.js'
import type { ArchivedSessionHistoryPage } from '../navigation/ApsisArchivedSessionModal.js'
import type {
  NavigationCharacterItem,
  NavigationSessionItem,
} from '../navigation/session-model.js'
import { ApsisAtlasDeleteModal } from './ApsisAtlasDeleteModal.js'
import { ApsisAtlasFloatingWindow } from './ApsisAtlasFloatingWindow.js'
import { ApsisAtlasInspector } from './ApsisAtlasInspector.js'
import {
  assignSystemOrbits,
  buildAtlasSceneFramePlanFull,
  computeCameraBasis,
  computeGalaxyCam,
  computePlanetFramedTarget,
  hitTest3D,
  project3D,
  renderAtlasHud2D,
  resolveWheelTierTransition,
  stepAtlasPhysics,
  stepBackAtlasTier,
  type AtlasHudLabels,
} from './atlasCameraAndOrbits.js'
import {
  ATLAS_BLACKHOLE_ID,
  buildAtlasUniverseModel,
  getActiveStarSystems,
  getSessionSystemId,
  getStarSystemById,
  type AtlasWorkspaceDescriptor,
} from './atlasDataAdapter.js'
import {
  ATLAS_CHROME_RGB,
  MAX_INNER_PLANETS,
  MOON_KIND_RGB,
  add3,
  clamp,
  cssColorToRgb01,
  resolveAtlasSkyPalette,
  rgb01ToHex,
  scale3,
} from './atlasMath.js'
import { hydrateAtlasSessionMoonsCold } from './atlasSessionBridge.js'
import type {
  AtlasBodyOrbitState,
  AtlasCameraBasis,
  AtlasCameraState,
  AtlasDraggingPlanetState,
  AtlasFloatingWindowState,
  AtlasHitTarget,
  AtlasInspectorState,
  AtlasLens,
  AtlasMoonItem,
  AtlasNavigationCommand,
  AtlasSessionNode,
  AtlasTier,
  AtlasWindowsLayoutState,
} from './atlasTypes.js'
import {
  createAtlasCosmosRenderer,
  renderAtlasFallback2D,
  type AtlasCosmosRenderer,
} from './atlasWebGLRenderer.js'
import {
  ATLAS_MAX_OPEN_WINDOWS,
  closeAllAtlasWindows,
  closeAtlasWindow,
  focusAtlasWindow,
  loadAtlasPreferences,
  minimizeAtlasWindow,
  openOrFocusAtlasWindow,
  pruneClosedOrMissingWindows,
  saveAtlasPreferences,
  toggleTileAtlasWindows,
  updateAtlasWindowGeometry,
  type AtlasViewportBounds,
} from './atlasWindowLayout.js'
import css from './ApsisStarAtlas3D.module.css'

export interface AtlasCatalogReadiness {
  readonly sessionsReady: boolean
  readonly workspacesReady: boolean
  readonly groupChatReady: boolean
}

export interface ApsisStarAtlas3DProps {
  readonly ctx?: ApsisServiceLookupLike
  readonly sessions: readonly NavigationSessionItem[]
  readonly characters: readonly NavigationCharacterItem[]
  readonly workspaces?: readonly AtlasWorkspaceDescriptor[]
  readonly archivedSessionIds?: ReadonlySet<string>
  readonly catalogReady?: AtlasCatalogReadiness
  readonly agentsSnapshot?: ApsisAgentProfileSnapshotLike | null
  readonly memorySnapshot?: ApsisMemorySnapshotLike | null
  readonly groupChatSnapshot?: ApsisGroupChatSnapshotLike | null
  readonly triggersSnapshot?: ApsisTriggersSnapshotLike | null
  readonly btwSnapshot?: ApsisBtwSnapshotLike | null
  readonly hostSessionRunningById?: ReadonlyMap<string, boolean>
  readonly drawerPinned?: boolean
  readonly hoveredDrawerSessionId?: string | null
  readonly navigationCommand?: AtlasNavigationCommand | null
  readonly themeOverride?: string
  readonly onCollapseUnpinnedDrawer?: () => void
  readonly onOpenSessionFocus?: (sessionId: string, isGroup: boolean) => void
  readonly onOpenArtifactInFocus?: (sessionId: string, moon: AtlasMoonItem) => void
  readonly onArchiveSession?: (sessionId: string) => void | Promise<void>
  readonly onUnarchiveSession?: (sessionId: string) => void | Promise<void>
  readonly onRestoreAndOpenSession?: (sessionId: string) => void | Promise<void>
  readonly loadArchivedHistory?: (
    sessionId: string,
    options?: { readonly beforeSeq?: number },
  ) => Promise<ArchivedSessionHistoryPage>
  readonly previewDeleteSession?: (
    sessionId: string,
    agentId?: string,
  ) => Promise<ApsisDeleteSessionPreviewLike>
  readonly deleteSession?: (
    sessionId: string,
    options?: {
      readonly agentId?: string
      readonly forbidLive?: boolean
    },
  ) => Promise<ApsisDeleteSessionResultLike | void>
  readonly t?: ShellTranslate
  readonly className?: string
}

const SEARCH_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <circle cx="11" cy="11" r="7" />
    <path d="m20 20-3.5-3.5" />
  </svg>
)

const TILE_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <rect x="3" y="4" width="8" height="7" rx="1.5" />
    <rect x="13" y="4" width="8" height="7" rx="1.5" />
    <rect x="3" y="13" width="8" height="7" rx="1.5" />
    <rect x="13" y="13" width="8" height="7" rx="1.5" />
  </svg>
)

const WINDOWS_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <rect x="3" y="5" width="13" height="10" rx="2" />
    <path d="M8 19h11a2 2 0 0 0 2-2V9" />
  </svg>
)

const RESET_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
    <path d="M3 3v5h5" />
  </svg>
)

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

function formatRelTime(mins: number, t: ShellTranslate): string {
  if (!Number.isFinite(mins) || mins < 2) return t('atlas.time.justNow')
  if (mins < 60) return t('atlas.time.minutesAgo', { count: Math.round(mins) })
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return t('atlas.time.hoursAgo', { count: hrs })
  const days = Math.floor(hrs / 24)
  if (days < 30) return t('atlas.time.daysAgo', { count: days })
  return t('atlas.time.monthsAgo', { count: Math.floor(days / 30) })
}

function moonKindLabel(type: AtlasMoonItem['type'], t: ShellTranslate): string {
  switch (type) {
    case 'artifact':
      return t('atlas.moon.kind.artifact')
    case 'image':
      return t('atlas.moon.kind.image')
    case 'video':
      return t('atlas.moon.kind.video')
    case 'cluster':
      return t('atlas.moon.kind.cluster')
    case 'code':
    default:
      return t('atlas.moon.kind.code')
  }
}

function readActiveThemeId(override?: string): string {
  if (override) return override
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.getAttribute('data-apsis-theme')
    if (attr) return attr
  }
  return 'nord'
}

interface TooltipRenderState {
  readonly hit: AtlasHitTarget
  readonly left: number
  readonly top: number
}

interface PointerDragState {
  readonly btn: number
  readonly x: number
  readonly y: number
  moved: boolean
  mode: 'orbit' | 'pan' | 'maybe-planet-drag' | 'drag-planet'
  readonly hit: AtlasHitTarget | null
  readonly startYaw: number
  readonly startPitch: number
  readonly startTarget: [number, number, number]
  readonly pointerId: number
}

export function ApsisStarAtlas3D({
  ctx,
  sessions,
  characters,
  workspaces,
  archivedSessionIds,
  catalogReady,
  agentsSnapshot,
  memorySnapshot,
  groupChatSnapshot,
  triggersSnapshot,
  btwSnapshot,
  hostSessionRunningById,
  drawerPinned = false,
  hoveredDrawerSessionId = null,
  navigationCommand = null,
  themeOverride,
  onCollapseUnpinnedDrawer,
  onOpenSessionFocus,
  onOpenArtifactInFocus,
  onArchiveSession,
  onUnarchiveSession,
  onRestoreAndOpenSession,
  loadArchivedHistory,
  previewDeleteSession,
  deleteSession,
  t: providedT,
  className,
}: ApsisStarAtlas3DProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const motionLevel = useEffectiveMotionLevel()
  const reducedMotion = motionLevel === 'off'

  const initialPrefs = useMemo(() => loadAtlasPreferences(), [])

  const [lens, setLens] = useState<AtlasLens>(initialPrefs.lens)
  const [kuiperDepth, setKuiperDepth] = useState<number>(initialPrefs.kuiperDepth)
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [tier, setTier] = useState<AtlasTier>('galaxy')
  const [activeSystemId, setActiveSystemId] = useState<string | null>(null)
  const [activePlanetId, setActivePlanetId] = useState<string | null>(null)
  const [activeMoonId, setActiveMoonId] = useState<string | null>(null)
  const [inspector, setInspector] = useState<AtlasInspectorState>(null)
  const [deleteTarget, setDeleteTarget] = useState<AtlasSessionNode | null>(null)
  const [winMgrOpen, setWinMgrOpen] = useState<boolean>(false)
  const [toastMsg, setToastMsg] = useState<string | null>(null)
  const [cursorMode, setCursorMode] = useState<'default' | 'hover' | 'orbit' | 'pan' | 'drag'>('default')
  const [tooltip, setTooltip] = useState<TooltipRenderState | null>(null)
  const [portalState, setPortalState] = useState<{
    readonly visible: boolean
    readonly pull: 'none' | 'horizon' | 'singularity'
  }>({ visible: false, pull: 'none' })
  const [themeId, setThemeId] = useState<string>(() => readActiveThemeId(themeOverride))

  const [windowsState, setWindowsState] = useState<AtlasWindowsLayoutState>(() => ({
    windows: initialPrefs.windows,
    focusedSessionId: initialPrefs.focusedSessionId,
    zCounter: initialPrefs.zCounter,
    isTiled: initialPrefs.isTiled,
    preTileSnapshot: initialPrefs.preTileSnapshot,
  }))
  const [draftsBySession, setDraftsBySession] = useState<Readonly<Record<string, string>>>({})

  const clearSessionDraft = useCallback((sessionId: string) => {
    setDraftsBySession(prev => {
      if (!(sessionId in prev)) return prev
      const next = { ...prev }
      delete next[sessionId]
      return next
    })
  }, [])

  const handleWindowDraftChange = useCallback((sessionId: string, value: string) => {
    setDraftsBySession(prev => (prev[sessionId] === value ? prev : { ...prev, [sessionId]: value }))
  }, [])

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const effectiveCatalogReady: AtlasCatalogReadiness = useMemo(
    () => ({
      sessionsReady: catalogReady?.sessionsReady ?? true,
      workspacesReady: catalogReady?.workspacesReady ?? true,
      groupChatReady: catalogReady?.groupChatReady ?? true,
    }),
    [catalogReady?.sessionsReady, catalogReady?.workspacesReady, catalogReady?.groupChatReady],
  )
  const allCatalogsReady =
    effectiveCatalogReady.sessionsReady &&
    effectiveCatalogReady.workspacesReady &&
    effectiveCatalogReady.groupChatReady

  // Hydrated moons & previews cache (keyed by normalized session ID)
  const [moonsByNormId, setMoonsByNormId] = useState<ReadonlyMap<string, readonly AtlasMoonItem[]>>(
    () => new Map(),
  )
  const [previewByNormId, setPreviewByNormId] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  )
  const coldHydratedRef = useRef<Set<string>>(new Set())

  const stageRef = useRef<HTMLDivElement | null>(null)
  const glCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const hudCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const zoomReadoutRef = useRef<HTMLSpanElement | null>(null)
  const rendererRef = useRef<AtlasCosmosRenderer | null>(null)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showToast = useCallback((message: string) => {
    setToastMsg(message)
    if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null
      setToastMsg(null)
    }, 2600)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current)
    }
  }, [])

  // Observe live theme attribute changes on `document.documentElement`
  useEffect(() => {
    if (themeOverride) {
      setThemeId(themeOverride)
      return
    }
    if (typeof document === 'undefined') return
    const sync = (): void => {
      setThemeId(readActiveThemeId())
    }
    sync()
    if (typeof MutationObserver === 'undefined') return
    const obs = new MutationObserver(sync)
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-apsis-theme'],
    })
    return () => obs.disconnect()
  }, [themeOverride])

  const universeLabels = useMemo(
    () => ({
      defaultPartnerName: t('chat.agent.fallbackName'),
      loungeSystemName: t('atlas.system.lounge'),
      loungeSystemDesc: t('atlas.system.loungeDesc'),
      unassignedWorkspaceName: t('atlas.system.dailySpace'),
      unassignedWorkspaceDesc: t('atlas.system.dailySpaceDesc'),
      blackHoleSystemName: t('atlas.blackhole.name'),
      blackHoleSystemDesc: t('atlas.blackhole.desc'),
      untitledSession: t('drawer.untitled'),
      workspaceDescFallback: t('atlas.system.workspaceDescFallback'),
      partnerDescFallback: t('atlas.system.partnerDescFallback'),
    }),
    [t],
  )

  const universe = useMemo(
    () =>
      buildAtlasUniverseModel({
        sessions,
        characters,
        workspaces,
        archivedSessionIds,
        agentsSnapshot,
        memorySnapshot,
        groupChatSnapshot,
        triggersSnapshot,
        btwSnapshot,
        moonsBySessionId: moonsByNormId,
        previewBySessionId: previewByNormId,
        hostSessionRunningById,
        labels: universeLabels,
      }),
    [
      sessions,
      characters,
      workspaces,
      archivedSessionIds,
      agentsSnapshot,
      memorySnapshot,
      groupChatSnapshot,
      triggersSnapshot,
      btwSnapshot,
      moonsByNormId,
      previewByNormId,
      hostSessionRunningById,
      universeLabels,
    ],
  )

  const sessionByIdMap = useMemo(() => {
    const map = new Map<string, AtlasSessionNode>()
    for (const s of universe.activeSessions) map.set(s.id, s)
    for (const s of universe.archivedSessions) map.set(s.id, s)
    return map
  }, [universe])

  const validActiveSessionIds = useMemo(
    () => new Set(universe.activeSessions.map(s => s.id)),
    [universe.activeSessions],
  )

  // Prune floating windows ONLY after all catalogs are authoritative (handles both
  // populated catalogs and authoritative empty catalogs without cold-start pruning races).
  useEffect(() => {
    if (!allCatalogsReady) return
    setWindowsState(prev => pruneClosedOrMissingWindows(prev, validActiveSessionIds))
    setDraftsBySession(prev => {
      let changed = false
      const next: Record<string, string> = {}
      for (const [sid, draft] of Object.entries(prev)) {
        if (validActiveSessionIds.has(sid)) {
          next[sid] = draft
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [allCatalogsReady, validActiveSessionIds])

  // Persist user preferences & floating windows layout (debounced + guaranteed unmount flush)
  const latestPrefsRef = useRef({
    version: 1 as const,
    lens,
    kuiperDepth,
    windows: windowsState.windows,
    focusedSessionId: windowsState.focusedSessionId,
    zCounter: windowsState.zCounter,
    isTiled: windowsState.isTiled,
    preTileSnapshot: windowsState.preTileSnapshot,
  })
  latestPrefsRef.current = {
    version: 1 as const,
    lens,
    kuiperDepth,
    windows: windowsState.windows,
    focusedSessionId: windowsState.focusedSessionId,
    zCounter: windowsState.zCounter,
    isTiled: windowsState.isTiled,
    preTileSnapshot: windowsState.preTileSnapshot,
  }

  useEffect(() => {
    const timer = setTimeout(() => {
      saveAtlasPreferences(latestPrefsRef.current)
    }, 200)
    return () => clearTimeout(timer)
  }, [lens, kuiperDepth, windowsState])

  useEffect(() => {
    return () => {
      saveAtlasPreferences(latestPrefsRef.current)
    }
  }, [])

  // Mutable high-frequency 3D simulation state (zero 60fps React re-renders)
  const bodyPosCacheRef = useRef<Map<string, AtlasBodyOrbitState>>(new Map())
  const initCam = useMemo(() => computeGalaxyCam(1360), [])
  const camRef = useRef<AtlasCameraState>({
    target: [...initCam.target],
    yaw: initCam.yaw,
    pitch: initCam.pitch,
    dist: initCam.dist,
  })
  const targetCamRef = useRef<AtlasCameraState>({
    target: [...initCam.target],
    yaw: initCam.yaw,
    pitch: initCam.pitch,
    dist: initCam.dist,
  })
  const camBasisRef = useRef<AtlasCameraBasis>(computeCameraBasis(initCam))
  const physicsRef = useRef({
    orbitClock: 0,
    orbitRate: 1.0,
    moonClock: 0,
    moonRate: 1.0,
    bhPull: 0,
    bhDanger: 0,
    morphFlash: 0,
    timeSec: 0,
    lastFrameMs: 0,
  })
  const hitTargetsRef = useRef<readonly AtlasHitTarget[]>([])
  const hoveredRef = useRef<AtlasHitTarget | null>(null)
  const pointerDownRef = useRef<PointerDragState | null>(null)
  const draggingPlanetRef = useRef<AtlasDraggingPlanetState | null>(null)
  const pageVisibleRef = useRef<boolean>(typeof document !== 'undefined' ? !document.hidden : true)
  const requestRenderRef = useRef<() => void>(() => {})
  const restoreSeqRef = useRef(0)
  const pendingNavRafRef = useRef<number | null>(null)

  // Mirror React props/state into refs for zero-stale access inside rAF loop
  const stateRef = useRef({
    universe,
    lens,
    tier,
    activeSystemId,
    activePlanetId,
    activeMoonId,
    inspector,
    searchQuery,
    kuiperDepth,
    reducedMotion,
    themeId,
    hoveredDrawerSessionId,
    openWindowIds: new Set<string>(),
    hasOpenWindow: false,
  })

  const openWindowIds = useMemo(
    () => new Set(windowsState.windows.filter(w => !w.minimized).map(w => w.sessionId)),
    [windowsState.windows],
  )
  stateRef.current = {
    universe,
    lens,
    tier,
    activeSystemId,
    activePlanetId,
    activeMoonId,
    inspector,
    searchQuery,
    kuiperDepth,
    reducedMotion,
    themeId,
    hoveredDrawerSessionId,
    openWindowIds,
    hasOpenWindow: openWindowIds.size > 0,
  }

  const hudLabels = useMemo<AtlasHudLabels>(
    () => ({
      archivedSub: count => t('atlas.hud.archivedCount', { count }),
      sessionSub: count => t('atlas.hud.sessionCount', { count }),
      systemCenterArchived: (name, count) =>
        t('atlas.hud.systemCenterArchived', { name, count }),
      systemCenterSessions: (name, count) =>
        t('atlas.hud.systemCenterSessions', { name, count }),
      kuiperBeltTag: count => t('atlas.hud.kuiperTag', { count }),
      clusterName: count => ({
        name: t('atlas.moon.clusterName', { count }),
        detail: t('atlas.moon.clusterDetail', { count }),
      }),
    }),
    [t],
  )
  const hudLabelsRef = useRef(hudLabels)
  hudLabelsRef.current = hudLabels

  // Assign / smoothly morph 3D orbits whenever universe or lens updates
  const firstAssignDoneRef = useRef(false)
  useEffect(() => {
    assignSystemOrbits(
      universe,
      lens,
      bodyPosCacheRef.current,
      !firstAssignDoneRef.current,
      hudLabels.clusterName,
    )
    firstAssignDoneRef.current = true
  }, [universe, lens, hudLabels.clusterName])

  const getViewportBounds = useCallback((): AtlasViewportBounds => {
    const rect = stageRef.current?.getBoundingClientRect()
    return {
      width: Math.max(360, Math.round(rect?.width || 1360)),
      height: Math.max(320, Math.round(rect?.height || 860)),
      leftInsetPx: drawerPinned ? 376 : 82,
    }
  }, [drawerPinned])

  const handleMoonsHydrated = useCallback(
    (sessionId: string, moons: readonly AtlasMoonItem[] | null, preview: string) => {
      const norm = normalizeApsisSessionId(sessionId) || sessionId
      if (moons !== null) {
        setMoonsByNormId(prev => {
          const existing = prev.get(norm)
          if (
            existing &&
            existing.length === moons.length &&
            existing.every((m, idx) => m.id === moons[idx]?.id && m.detail === moons[idx]?.detail)
          ) {
            return prev
          }
          const next = new Map(prev)
          next.set(norm, moons)
          return next
        })
      }
      if (preview) {
        setPreviewByNormId(prev => {
          if (prev.get(norm) === preview) return prev
          const next = new Map(prev)
          next.set(norm, preview)
          return next
        })
      }
    },
    [],
  )

  const triggerColdMoonHydration = useCallback(
    (sessionId: string) => {
      const norm = normalizeApsisSessionId(sessionId) || sessionId
      if (coldHydratedRef.current.has(norm)) return
      coldHydratedRef.current.add(norm)
      void hydrateAtlasSessionMoonsCold(ctx, sessionId).then(res => {
        if (!res) return
        handleMoonsHydrated(sessionId, res.moons, res.preview)
      })
    },
    [ctx, handleMoonsHydrated],
  )

  const openWindow = useCallback(
    (sessionId: string, options?: { readonly alignRight?: boolean }) => {
      const viewport = getViewportBounds()
      let minimizedOther = false
      setWindowsState(prev => {
        const res = openOrFocusAtlasWindow(prev, sessionId, viewport, options)
        minimizedOther = res.autoMinimizedId !== null
        return res.state
      })
      if (minimizedOther) {
        showToast(t('atlas.toast.softCapMinimized', { max: ATLAS_MAX_OPEN_WINDOWS }))
      }
    },
    [getViewportBounds, showToast, t],
  )

  // ── 3-Tier Camera Navigation ──
  const flyToGalaxy = useCallback(
    (silent = false) => {
      setTier('galaxy')
      setActiveSystemId(null)
      setActivePlanetId(null)
      setActiveMoonId(null)
      setInspector(null)
      const vp = getViewportBounds()
      const maxR = Math.max(
        185,
        ...getActiveStarSystems(stateRef.current.universe, stateRef.current.lens).map(s =>
          Math.hypot(s.pos[0], s.pos[2]),
        ),
      )
      const g = computeGalaxyCam(vp.width, maxR)
      targetCamRef.current = {
        target: [...g.target],
        yaw: g.yaw,
        pitch: g.pitch,
        dist: g.dist,
      }
      if (!silent) {
        showToast(t('atlas.toast.backToGalaxy'))
      }
    },
    [getViewportBounds, showToast, t],
  )

  const flyToSystem = useCallback(
    (sysId: string, opts?: { readonly silent?: boolean; readonly yaw?: number; readonly pitch?: number }) => {
      const sys = getStarSystemById(stateRef.current.universe, stateRef.current.lens, sysId)
      if (!sys) return
      setTier('system')
      setActiveSystemId(sys.id)
      setActivePlanetId(null)
      setActiveMoonId(null)
      setInspector(null)
      const isBh = Boolean(sys.isBlackHole)
      const sysCount = stateRef.current.universe.activeSessions.filter(
        s => getSessionSystemId(stateRef.current.universe, stateRef.current.lens, s) === sys.id,
      ).length
      targetCamRef.current = {
        target: [sys.pos[0], sys.pos[1], sys.pos[2]],
        yaw: opts?.yaw ?? (isBh ? 0.42 : targetCamRef.current.yaw),
        pitch: opts?.pitch ?? (isBh ? 0.24 : 0.46),
        dist: isBh ? 36 : sysCount > MAX_INNER_PLANETS ? 54 : 44,
      }
      if (!opts?.silent) {
        showToast(
          isBh
            ? t('atlas.toast.enterBlackHole', { name: sys.name })
            : t('atlas.toast.enterSystem', { name: sys.name }),
        )
      }
    },
    [showToast, t],
  )

  const flyToPlanet = useCallback(
    (
      sessionId: string,
      opts?: { readonly openWindow?: boolean; readonly yaw?: number; readonly pitch?: number },
    ) => {
      const s = sessionByIdMap.get(sessionId)
      const cache = bodyPosCacheRef.current.get(sessionId)
      if (!s || !cache) return
      triggerColdMoonHydration(sessionId)
      const isArchived = cache.ringType === 'archive' || s.archived
      setTier('planet')
      setActiveSystemId(cache.sysId)
      setActivePlanetId(sessionId)
      setActiveMoonId(null)

      const yaw = opts?.yaw ?? targetCamRef.current.yaw
      const pitch = opts?.pitch ?? 0.30
      const dist = isArchived ? 8.2 : 9.4

      if (isArchived) {
        setInspector({ kind: 'archive', sessionId })
      } else if (opts?.openWindow !== false) {
        setInspector(null)
        openWindow(sessionId, { alignRight: true })
      }

      const framed = computePlanetFramedTarget(
        [cache.x, cache.y, cache.z],
        yaw,
        pitch,
        dist,
        !isArchived && opts?.openWindow !== false,
      )
      targetCamRef.current = { target: framed, yaw, pitch, dist }
    },
    [sessionByIdMap, triggerColdMoonHydration, openWindow],
  )

  const stepBackTier = useCallback(() => {
    const curInspector = stateRef.current.inspector
    const curTier = stateRef.current.tier
    if (curInspector && curTier === 'planet' && curInspector.kind !== 'archive') {
      setInspector(null)
      setActiveMoonId(null)
      return
    }
    const next = stepBackAtlasTier(curTier)
    if (curTier === 'planet' && next === 'system') {
      const parentId =
        stateRef.current.activeSystemId ??
        stateRef.current.universe.partnerSystems[0]?.id ??
        ATLAS_BLACKHOLE_ID
      flyToSystem(parentId, { silent: true })
      const sys = getStarSystemById(stateRef.current.universe, stateRef.current.lens, parentId)
      if (sys) showToast(t('atlas.toast.stepBackSystem', { name: sys.name }))
      return
    }
    if (curTier === 'system' && next === 'galaxy') {
      flyToGalaxy(true)
      showToast(t('atlas.toast.backToGalaxy'))
      return
    }
    flyToGalaxy(true)
  }, [flyToGalaxy, flyToSystem, showToast, t])

  // Reconcile focused planet, system, and inspector when sessions are archived or deleted externally
  useEffect(() => {
    if (!allCatalogsReady) return

    if (activePlanetId) {
      const planet = sessionByIdMap.get(activePlanetId)
      if (!planet) {
        setActivePlanetId(null)
        setActiveMoonId(null)
        setInspector(prev => (prev && prev.sessionId === activePlanetId ? null : prev))
        const stillHasSys =
          activeSystemId !== null &&
          getStarSystemById(universe, lens, activeSystemId) !== null
        if (stillHasSys && activeSystemId) {
          flyToSystem(activeSystemId, { silent: true })
        } else {
          flyToGalaxy(true)
        }
        return
      }
      if (planet.archived) {
        if (activeSystemId !== ATLAS_BLACKHOLE_ID) {
          setActiveSystemId(ATLAS_BLACKHOLE_ID)
        }
        setInspector(prev =>
          prev && prev.sessionId === activePlanetId && prev.kind !== 'archive'
            ? { kind: 'archive', sessionId: activePlanetId }
            : prev,
        )
        setActiveMoonId(null)
      }
    }

    if (inspector) {
      const inspSession = sessionByIdMap.get(inspector.sessionId)
      if (!inspSession) {
        setInspector(null)
        setActiveMoonId(null)
      } else if (inspSession.archived && inspector.kind !== 'archive') {
        setInspector({ kind: 'archive', sessionId: inspSession.id })
        setActiveMoonId(null)
      }
    }

    if (
      activeSystemId &&
      activeSystemId !== ATLAS_BLACKHOLE_ID &&
      !getStarSystemById(universe, lens, activeSystemId)
    ) {
      flyToGalaxy(true)
    }
  }, [
    allCatalogsReady,
    universe,
    lens,
    sessionByIdMap,
    activePlanetId,
    activeSystemId,
    inspector,
    flyToSystem,
    flyToGalaxy,
  ])

  // External bidirectional navigation commands (from Left Rail & Session Drawer)
  const lastNavSeqRef = useRef<number>(-1)
  useEffect(() => {
    if (!navigationCommand || navigationCommand.seq === lastNavSeqRef.current) return
    if (pendingNavRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingNavRafRef.current)
      pendingNavRafRef.current = null
    }
    const cmdSeq = navigationCommand.seq
    lastNavSeqRef.current = cmdSeq
    if (navigationCommand.kind === 'fly-galaxy') {
      flyToGalaxy(true)
    } else if (navigationCommand.kind === 'fly-blackhole') {
      flyToSystem(ATLAS_BLACKHOLE_ID)
    } else if (navigationCommand.kind === 'fly-system' && navigationCommand.targetId) {
      if (lens !== 'partner') {
        setLens('partner')
        physicsRef.current.morphFlash = 1.0
      }
      // Schedule on next frame if lens switched so partnerMap is active; guard against stale seq/unmount
      const tid = navigationCommand.targetId
      if (typeof requestAnimationFrame === 'function') {
        pendingNavRafRef.current = requestAnimationFrame(() => {
          pendingNavRafRef.current = null
          if (!mountedRef.current || lastNavSeqRef.current !== cmdSeq) return
          flyToSystem(tid)
        })
      } else {
        flyToSystem(tid)
      }
    } else if (navigationCommand.kind === 'fly-planet' && navigationCommand.targetId) {
      flyToPlanet(navigationCommand.targetId, {
        openWindow: navigationCommand.openWindow !== false,
      })
    }
    requestRenderRef.current()
  }, [navigationCommand, lens, flyToGalaxy, flyToSystem, flyToPlanet])

  useEffect(() => {
    return () => {
      if (pendingNavRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingNavRafRef.current)
        pendingNavRafRef.current = null
      }
    }
  }, [])

  const handleSwitchLens = useCallback(
    (next: AtlasLens) => {
      if (next === lens) return
      setLens(next)
      physicsRef.current.morphFlash = 1.0
      if (tier === 'planet' && activePlanetId) {
        const s = sessionByIdMap.get(activePlanetId)
        if (s && !s.archived) {
          setActiveSystemId(getSessionSystemId(universe, next, s))
        }
      } else if (tier === 'system' && activeSystemId !== ATLAS_BLACKHOLE_ID) {
        flyToGalaxy(true)
      }
      showToast(
        next === 'partner' ? t('atlas.toast.lensPartner') : t('atlas.toast.lensWorkspace'),
      )
    },
    [lens, tier, activePlanetId, activeSystemId, sessionByIdMap, universe, flyToGalaxy, showToast, t],
  )

  const handleToggleTile = useCallback(() => {
    setWinMgrOpen(false)
    const viewport = getViewportBounds()
    const result = toggleTileAtlasWindows(windowsState, viewport)
    if (result.action === 'empty') {
      setWindowsState(result.state)
      showToast(t('atlas.toast.noOpenWindows'))
      return
    }
    if (result.action === 'tiled') {
      onCollapseUnpinnedDrawer?.()
      setWindowsState(result.state)
      showToast(t('atlas.toast.tiledWindows', { count: result.count }))
      return
    }
    setWindowsState(result.state)
    showToast(t('atlas.toast.restoredWindows'))
  }, [getViewportBounds, windowsState, onCollapseUnpinnedDrawer, showToast, t])

  const handleArchive = useCallback(
    async (sessionId: string) => {
      const s = sessionByIdMap.get(sessionId)
      try {
        await onArchiveSession?.(sessionId)
      } catch {
        showToast(t('drawer.archived.actionFailed'))
        return
      }
      if (!mountedRef.current) return
      setWindowsState(prev => closeAtlasWindow(prev, sessionId))
      clearSessionDraft(sessionId)
      if (stateRef.current.activePlanetId === sessionId) {
        setActivePlanetId(null)
        setTier('system')
        setInspector(null)
      }
      if (s) showToast(t('atlas.toast.archived', { title: s.title }))
    },
    [sessionByIdMap, onArchiveSession, clearSessionDraft, showToast, t],
  )

  const handleRestoreArchived = useCallback(
    async (sessionId: string) => {
      const seq = ++restoreSeqRef.current
      const s = sessionByIdMap.get(sessionId)
      await onUnarchiveSession?.(sessionId)
      if (!mountedRef.current || restoreSeqRef.current !== seq) return
      setInspector(prev => (prev && prev.sessionId === sessionId ? null : prev))
      if (s) {
        const targetSysId = getSessionSystemId(
          stateRef.current.universe,
          stateRef.current.lens,
          { ...s, archived: false },
        )
        if (
          stateRef.current.activePlanetId === sessionId ||
          stateRef.current.activeSystemId === ATLAS_BLACKHOLE_ID
        ) {
          flyToSystem(targetSysId, { silent: true })
        }
        const sys = getStarSystemById(
          stateRef.current.universe,
          stateRef.current.lens,
          targetSysId,
        )
        showToast(t('atlas.toast.restored', { title: s.title, system: sys?.name ?? '' }))
      }
    },
    [sessionByIdMap, onUnarchiveSession, flyToSystem, showToast, t],
  )

  const handleSelectMoon = useCallback((moon: AtlasMoonItem, session: AtlasSessionNode) => {
    setActiveMoonId(moon.id)
    setInspector({
      kind: moon.isCluster ? 'cluster' : 'moon',
      sessionId: session.id,
      moon,
    })
  }, [])

  // ── WebGL2 + 2D HUD Animation Loop (Strict 0fps hidden pause & reduced-motion on-demand) ──
  useEffect(() => {
    const glCanvas = glCanvasRef.current
    const hudCanvas = hudCanvasRef.current
    if (!glCanvas || !hudCanvas) return

    let rafId: number | null = null
    let disposed = false

    const cancelFrame = (): void => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
      rafId = null
    }

    let cachedThemeId: string | null = null
    let cachedWarmRgb = ATLAS_CHROME_RGB.warmGold
    let cachedBaseRgb: readonly [number, number, number] = [0.18, 0.204, 0.251]

    const tick = (now: number): void => {
      rafId = null
      if (disposed || !pageVisibleRef.current) return

      const st = stateRef.current
      const phys = physicsRef.current
      let dt = 0
      if (!st.reducedMotion) {
        dt = Math.min(0.05, Math.max(0.001, (now - (phys.lastFrameMs || now)) / 1000))
        phys.lastFrameMs = now
        phys.timeSec += dt
      } else {
        phys.lastFrameMs = now
      }

      const rect = stageRef.current?.getBoundingClientRect()
      const w = Math.max(1, Math.round(rect?.width || 1360))
      const h = Math.max(1, Math.round(rect?.height || 860))
      const rawDpr = window.devicePixelRatio || 1
      const hudDpr = Math.min(rawDpr, 2)
      const glDpr = w * h > 2_000_000 ? Math.min(rawDpr, 1.5) : hudDpr
      const glPw = Math.round(w * glDpr)
      const glPh = Math.round(h * glDpr)
      const hudPw = Math.round(w * hudDpr)
      const hudPh = Math.round(h * hudDpr)

      const camBasis = stepAtlasPhysics({
        dt,
        reducedMotion: st.reducedMotion,
        universe: st.universe,
        lens: st.lens,
        bodyPosCache: bodyPosCacheRef.current,
        tier: st.tier,
        activePlanetId: st.activePlanetId,
        hasOpenWindow: st.hasOpenWindow,
        hoveredKind: hoveredRef.current?.kind ?? null,
        inspectingMoon: st.inspector?.kind === 'moon',
        draggingPlanet: draggingPlanetRef.current,
        pointerActive: pointerDownRef.current !== null,
        cam: camRef.current,
        targetCam: targetCamRef.current,
        state: phys,
      })
      camBasisRef.current = camBasis

      if (cachedThemeId !== st.themeId) {
        cachedThemeId = st.themeId
        const computedStyle =
          typeof window !== 'undefined' && stageRef.current
            ? window.getComputedStyle(stageRef.current)
            : null
        cachedWarmRgb = cssColorToRgb01(
          computedStyle?.getPropertyValue('--apsis-warm'),
          ATLAS_CHROME_RGB.warmGold,
        )
        cachedBaseRgb = cssColorToRgb01(
          computedStyle?.getPropertyValue('--apsis-canvas'),
          [0.18, 0.204, 0.251],
        )
      }
      const warmRgb = cachedWarmRgb
      const baseRgb = cachedBaseRgb
      const skyPalette = resolveAtlasSkyPalette(st.themeId)

      const plan = buildAtlasSceneFramePlanFull({
        universe: st.universe,
        lens: st.lens,
        bodyPosCache: bodyPosCacheRef.current,
        camBasis,
        viewportW: w,
        viewportH: h,
        tier: st.tier,
        activeSystemId: st.activeSystemId,
        activePlanetId: st.activePlanetId,
        activeMoonId: st.activeMoonId,
        hovered: hoveredRef.current,
        hoveredDrawerId: st.hoveredDrawerSessionId,
        openWindowSessionIds: st.openWindowIds,
        searchQuery: st.searchQuery,
        kuiperDepth: st.kuiperDepth,
        timeSec: phys.timeSec,
        moonClock: phys.moonClock,
        warmRgb,
        reducedMotion: st.reducedMotion,
      })

      const glInput = {
        pixelWidth: glPw,
        pixelHeight: glPh,
        cssWidth: w,
        cssHeight: h,
        camBasis,
        skyPalette,
        baseRgb,
        warmRgb,
        timeSec: phys.timeSec,
        reducedMotion: st.reducedMotion,
        bhPull: phys.bhPull,
        bhDanger: phys.bhDanger,
        drawList: plan.drawList,
        dustInstances: plan.dustInstances,
      }
      const glDrawn = renderer.render(glInput)

      if (hudCtx) {
        if (hudCanvas.width !== hudPw || hudCanvas.height !== hudPh) {
          hudCanvas.width = hudPw
          hudCanvas.height = hudPh
        }
        if (!glDrawn) {
          renderAtlasFallback2D(hudCtx, glInput, hudDpr)
        }
        renderAtlasHud2D({
          ctx: hudCtx,
          dpr: hudDpr,
          viewportW: w,
          viewportH: h,
          plan,
          universe: st.universe,
          lens: st.lens,
          bodyPosCache: bodyPosCacheRef.current,
          cam: camRef.current,
          camBasis,
          tier: st.tier,
          activeSystemId: st.activeSystemId,
          activePlanetId: st.activePlanetId,
          hovered: hoveredRef.current,
          draggingPlanet: draggingPlanetRef.current,
          searchQuery: st.searchQuery,
          morphFlash: phys.morphFlash,
          timeSec: phys.timeSec,
          warmRgb,
          labels: hudLabelsRef.current,
          skipClear: !glDrawn,
          reducedMotion: st.reducedMotion,
        })
      }

      hitTargetsRef.current = plan.hitTargets

      // Update distance telemetry via ref (0 React re-renders!)
      if (zoomReadoutRef.current) {
        const d = camRef.current.dist
        zoomReadoutRef.current.textContent =
          st.tier === 'galaxy'
            ? `${Math.round(d)} ly`
            : st.tier === 'system'
              ? `${d.toFixed(1)} AU`
              : `${d.toFixed(1)} Gm`
      }

      // In reduced-motion mode, stay strictly on-demand (zero idle loop)
      if (!st.reducedMotion && pageVisibleRef.current && !disposed) {
        scheduleFrame()
      }
    }

    const scheduleFrame = (): void => {
      if (
        disposed ||
        !pageVisibleRef.current ||
        rafId !== null ||
        typeof requestAnimationFrame !== 'function'
      ) {
        return
      }
      rafId = requestAnimationFrame(tick)
    }
    requestRenderRef.current = scheduleFrame

    const renderer = createAtlasCosmosRenderer(glCanvas, {
      onContextStateChange: () => {
        scheduleFrame()
      },
    })
    rendererRef.current = renderer
    const hudCtx = hudCanvas.getContext('2d')

    const onVisChange = (): void => {
      pageVisibleRef.current = !document.hidden
      if (document.hidden) {
        cancelFrame()
      } else {
        physicsRef.current.lastFrameMs = performance.now()
        scheduleFrame()
      }
    }
    document.addEventListener('visibilitychange', onVisChange)

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined' && stageRef.current) {
      resizeObserver = new ResizeObserver(() => {
        scheduleFrame()
      })
      resizeObserver.observe(stageRef.current)
    }

    scheduleFrame()

    return () => {
      disposed = true
      requestRenderRef.current = () => {}
      document.removeEventListener('visibilitychange', onVisChange)
      resizeObserver?.disconnect()
      cancelFrame()
      renderer.dispose()
      rendererRef.current = null
    }
  }, [])

  // Request a fresh on-demand frame whenever reactive Atlas state changes (essential in reduced-motion)
  useEffect(() => {
    requestRenderRef.current()
  }, [
    universe,
    lens,
    tier,
    activeSystemId,
    activePlanetId,
    activeMoonId,
    inspector,
    searchQuery,
    kuiperDepth,
    reducedMotion,
    themeId,
    hoveredDrawerSessionId,
    openWindowIds,
    drawerPinned,
  ])

  // ── Wheel Zoom + Automatic LOD Tier Transitions (native non-passive listener) ──
  useEffect(() => {
    const canvas = hudCanvasRef.current
    if (!canvas) return
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const direction: 'in' | 'out' = event.deltaY > 0 ? 'out' : 'in'
      const factor = direction === 'out' ? 1.12 : 0.89
      const nextDist = clamp(targetCamRef.current.dist * factor, 4.4, 620)
      targetCamRef.current.dist = nextDist

      const st = stateRef.current
      const res = resolveWheelTierTransition({
        tier: st.tier,
        activeSystemId: st.activeSystemId,
        activePlanetId: st.activePlanetId,
        nextDist,
        direction,
        camPos: camBasisRef.current.camPos,
        universe: st.universe,
        lens: st.lens,
      })
      if (res.changed) {
        setTier(res.nextTier)
        setActiveSystemId(res.nextSystemId)
        setActivePlanetId(res.nextPlanetId)
        if (res.nextPlanetId === null) {
          setActiveMoonId(null)
          setInspector(null)
        }
        if (res.nextTarget) {
          targetCamRef.current.target = [...res.nextTarget]
        }
      }
      requestRenderRef.current()
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [])

  // ── Global Keyboard Shortcuts inside Atlas (`/`, `0`, `Escape`) ──
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null
      const inEditable =
        target !== null &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      if (inEditable) {
        if (event.key === 'Escape') target.blur()
        return
      }
      if (event.key === '/') {
        event.preventDefault()
        searchInputRef.current?.focus()
      } else if (event.key === '0') {
        flyToGalaxy()
      } else if (event.key === 'Escape') {
        if (deleteTarget) {
          // ApsisAtlasDeleteModal owns Escape (including blocking Escape while deleting)
          return
        }
        if (winMgrOpen) {
          setWinMgrOpen(false)
        } else {
          stepBackTier()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [deleteTarget, winMgrOpen, flyToGalaxy, stepBackTier])

  // ── Pointer Gesture Handlers on 2D HUD Canvas ──
  const handleCanvasPointerDown = useCallback((event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (pointerDownRef.current !== null) return
    setWinMgrOpen(false)
    const canvas = hudCanvasRef.current
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const sx = event.clientX - rect.left
    const sy = event.clientY - rect.top
    const hit = hitTest3D(hitTargetsRef.current, sx, sy)
    try {
      canvas.setPointerCapture(event.pointerId)
    } catch {
      // Synthetic pointer events in tests may not support capture
    }

    if (event.button === 2) {
      pointerDownRef.current = {
        btn: 2,
        x: sx,
        y: sy,
        moved: false,
        mode: 'pan',
        hit: null,
        startYaw: targetCamRef.current.yaw,
        startPitch: targetCamRef.current.pitch,
        startTarget: [...targetCamRef.current.target],
        pointerId: event.pointerId,
      }
      requestRenderRef.current()
      return
    }

    if (event.button === 0) {
      pointerDownRef.current = {
        btn: 0,
        x: sx,
        y: sy,
        moved: false,
        mode:
          hit && hit.kind === 'planet' && stateRef.current.tier !== 'galaxy'
            ? 'maybe-planet-drag'
            : 'orbit',
        hit,
        startYaw: targetCamRef.current.yaw,
        startPitch: targetCamRef.current.pitch,
        startTarget: [...targetCamRef.current.target],
        pointerId: event.pointerId,
      }
      requestRenderRef.current()
    }
  }, [])

  const handleCanvasPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      const canvas = hudCanvasRef.current
      if (!canvas) return
      const rect = canvas.getBoundingClientRect()
      const sx = event.clientX - rect.left
      const sy = event.clientY - rect.top

      const pd = pointerDownRef.current
      if (pd && event.pointerId !== pd.pointerId) return
      if (!pd) {
        const hit = hitTest3D(hitTargetsRef.current, sx, sy)
        const prevHit = hoveredRef.current
        hoveredRef.current = hit
        if (hit && hit.kind === 'planet') {
          triggerColdMoonHydration(hit.id)
        }
        setCursorMode(hit ? 'hover' : 'default')
        if (hit && !draggingPlanetRef.current) {
          const left = clamp(sx + 18, 78, Math.max(78, rect.width - 294))
          const top = clamp(sy - 28, 66, Math.max(66, rect.height - 176))
          setTooltip({ hit, left, top })
        } else {
          setTooltip(prev => (prev === null ? prev : null))
        }
        if (prevHit?.kind !== hit?.kind || (prevHit && hit && 'id' in prevHit && 'id' in hit && prevHit.id !== hit.id)) {
          requestRenderRef.current()
        }
        return
      }

      const dx = sx - pd.x
      const dy = sy - pd.y
      if (!pd.moved && Math.hypot(dx, dy) > 5) {
        pd.moved = true
        setTooltip(null)
        if (pd.mode === 'maybe-planet-drag' && pd.hit && pd.hit.kind === 'planet') {
          pd.mode = 'drag-planet'
          draggingPlanetRef.current = {
            id: pd.hit.id,
            isArchived: pd.hit.isArchived,
            screenX: sx,
            screenY: sy,
            pullState: 'none',
          }
          setCursorMode('drag')
          if (stateRef.current.activeSystemId !== ATLAS_BLACKHOLE_ID) {
            setPortalState({ visible: true, pull: 'none' })
          }
        } else if (pd.mode === 'orbit') {
          setCursorMode('orbit')
        } else if (pd.mode === 'pan') {
          setCursorMode('pan')
        }
      }

      if (!pd.moved) return

      if (pd.mode === 'orbit') {
        targetCamRef.current.yaw = pd.startYaw - dx * 0.0056
        targetCamRef.current.pitch = clamp(pd.startPitch + dy * 0.0048, -1.24, 1.36)
      } else if (pd.mode === 'pan') {
        const panScale = camRef.current.dist * 0.00145
        const moveX = scale3(camBasisRef.current.camRight, -dx * panScale)
        const moveY = scale3(camBasisRef.current.camUp, dy * panScale)
        targetCamRef.current.target = add3(pd.startTarget, add3(moveX, moveY))
      } else if (pd.mode === 'drag-planet' && draggingPlanetRef.current) {
        draggingPlanetRef.current.screenX = sx
        draggingPlanetRef.current.screenY = sy
        if (stateRef.current.activeSystemId === ATLAS_BLACKHOLE_ID) {
          const bhPr = project3D(
            stateRef.current.universe.blackHoleSystem.pos,
            camBasisRef.current,
            rect.width,
            rect.height,
          )
          const distToBh = bhPr.visible ? Math.hypot(sx - bhPr.x, sy - bhPr.y) : 999
          draggingPlanetRef.current.pullState =
            distToBh < 62 ? 'singularity' : distToBh < 130 ? 'horizon' : 'none'
        } else {
          const distToCorner = Math.hypot(sx - (rect.width - 20), sy - (rect.height - 20))
          const nextPull: 'none' | 'horizon' | 'singularity' =
            distToCorner < 96 ? 'singularity' : distToCorner < 185 ? 'horizon' : 'none'
          draggingPlanetRef.current.pullState = nextPull
          setPortalState(prev =>
            prev.visible && prev.pull === nextPull ? prev : { visible: true, pull: nextPull },
          )
        }
      }
      requestRenderRef.current()
    },
    [triggerColdMoonHydration],
  )

  const handleCanvasPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      const pd = pointerDownRef.current
      const canvas = hudCanvasRef.current
      if (!pd || !canvas || event.pointerId !== pd.pointerId) return
      try {
        canvas.releasePointerCapture(pd.pointerId)
      } catch {
        // Ignore if capture already lost
      }
      setCursorMode('default')
      setPortalState({ visible: false, pull: 'none' })

      const rect = canvas.getBoundingClientRect()
      const sx = event.clientX - rect.left
      const sy = event.clientY - rect.top

      if (pd.mode === 'drag-planet' && draggingPlanetRef.current) {
        const dp = draggingPlanetRef.current
        draggingPlanetRef.current = null
        pointerDownRef.current = null
        if (dp.pullState === 'horizon' && !dp.isArchived) {
          void handleArchive(dp.id)
        } else if (dp.pullState === 'singularity') {
          const s = sessionByIdMap.get(dp.id)
          if (s) {
            if (s.isGroup) {
              showToast(t('atlas.delete.groupUnsupported'))
            } else {
              setDeleteTarget(s)
            }
          }
        }
        requestRenderRef.current()
        return
      }

      pointerDownRef.current = null

      if (pd.btn === 2 && !pd.moved) {
        stepBackTier()
        requestRenderRef.current()
        return
      }

      if (pd.btn === 0 && !pd.moved) {
        const hit = hitTest3D(hitTargetsRef.current, sx, sy)
        if (!hit) {
          requestRenderRef.current()
          return
        }
        if (hit.kind === 'blackhole') {
          flyToSystem(ATLAS_BLACKHOLE_ID)
        } else if (hit.kind === 'system') {
          flyToSystem(hit.id)
        } else if (hit.kind === 'planet') {
          flyToPlanet(hit.id)
        } else if (hit.kind === 'moon') {
          handleSelectMoon(hit.data, hit.parentSession)
        }
      }
      requestRenderRef.current()
    },
    [
      handleArchive,
      sessionByIdMap,
      stepBackTier,
      flyToSystem,
      flyToPlanet,
      handleSelectMoon,
      showToast,
      t,
    ],
  )

  const handleCanvasPointerCancel = useCallback((event: ReactPointerEvent<HTMLCanvasElement>) => {
    const pd = pointerDownRef.current
    if (!pd || event.pointerId !== pd.pointerId) return
    pointerDownRef.current = null
    draggingPlanetRef.current = null
    setCursorMode('default')
    setPortalState({ visible: false, pull: 'none' })
    requestRenderRef.current()
  }, [])

  const handleCanvasPointerLeave = useCallback(() => {
    if (!pointerDownRef.current) {
      hoveredRef.current = null
      setTooltip(null)
      setCursorMode('default')
      requestRenderRef.current()
    }
  }, [])

  // ── Derived HUD View Models ──
  const activeSysObj = activeSystemId ? getStarSystemById(universe, lens, activeSystemId) : null
  const activePlanetObj = activePlanetId ? (sessionByIdMap.get(activePlanetId) ?? null) : null
  const visibleWindows = useMemo(
    () => windowsState.windows.filter(w => !w.minimized),
    [windowsState.windows],
  )
  const minimizedWindows = useMemo(
    () => windowsState.windows.filter(w => w.minimized),
    [windowsState.windows],
  )
  const hasKuiperSessions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const s of universe.activeSessions) {
      const sid = getSessionSystemId(universe, lens, s)
      const next = (counts.get(sid) ?? 0) + 1
      if (next > MAX_INNER_PLANETS) return true
      counts.set(sid, next)
    }
    return false
  }, [universe, lens])

  const tierLabelText =
    tier === 'galaxy'
      ? `${t('atlas.breadcrumb.galaxy')} · ${
          lens === 'partner' ? t('atlas.lens.partner') : t('atlas.lens.workspace')
        }`
      : tier === 'system'
        ? `${activeSysObj?.name ?? ''} · ${t('atlas.telemetry.systemView')}`
        : t('atlas.telemetry.planetView')

  const depthLabelText =
    kuiperDepth >= 85
      ? t('atlas.kuiper.depthAll')
      : kuiperDepth <= 15
        ? t('atlas.kuiper.depthRecent')
        : t('atlas.kuiper.depthMixed')

  const inspectorSession = inspector ? (sessionByIdMap.get(inspector.sessionId) ?? null) : null

  const tooltipStyle: CSSProperties | undefined = tooltip
    ? { left: `${tooltip.left}px`, top: `${tooltip.top}px` }
    : undefined

  return (
    <section
      ref={stageRef}
      className={cx(css.stage, drawerPinned && css.drawerPinned, className)}
      data-apsis-star-atlas="true"
      data-atlas-tier={tier}
      data-atlas-lens={lens}
      data-atlas-tiled={windowsState.isTiled ? 'true' : 'false'}
      aria-label={t('rail.atlas')}
    >
      {/* 1. Full-bleed WebGL2 3D Universe Canvas */}
      <canvas ref={glCanvasRef} className={css.glCanvas} data-atlas-gl="true" aria-hidden="true" />

      {/* 2. Synchronized 2D Vector Orbit, Drop-Line & Label Canvas */}
      <canvas
        ref={hudCanvasRef}
        className={cx(
          css.hudCanvas,
          cursorMode === 'hover' && css.cursorHoverBody,
          cursorMode === 'orbit' && css.cursorOrbiting,
          cursorMode === 'pan' && css.cursorPanning,
          cursorMode === 'drag' && css.cursorDraggingPlanet,
        )}
        data-atlas-hud="true"
        onContextMenu={event => event.preventDefault()}
        onPointerDown={handleCanvasPointerDown}
        onPointerMove={handleCanvasPointerMove}
        onPointerUp={handleCanvasPointerUp}
        onPointerCancel={handleCanvasPointerCancel}
        onLostPointerCapture={handleCanvasPointerCancel}
        onPointerLeave={handleCanvasPointerLeave}
      />

      {/* 3. On-Demand Edge Event Horizon Portal (shown only while dragging a planet) */}
      <div
        className={cx(
          css.edgePortal,
          portalState.visible && css.edgePortalVisible,
          portalState.pull === 'horizon' && css.edgePortalHorizon,
          portalState.pull === 'singularity' && css.edgePortalDanger,
        )}
        data-atlas-edge-portal={portalState.pull}
        aria-hidden={!portalState.visible}
      >
        <span className={css.edgePortalLabel}>
          {portalState.pull === 'singularity'
            ? t('atlas.portal.releaseDelete')
            : portalState.pull === 'horizon'
              ? t('atlas.portal.releaseArchive')
              : t('atlas.portal.dragHint')}
        </span>
      </div>

      {/* 4. Top Crystal-Glass HUD Bar */}
      <div className={css.hudTop}>
        <div className={cx(css.hudGroup, css.glass)}>
          <nav className={css.breadcrumb} aria-label={t('atlas.breadcrumb.aria')}>
            <button
              type="button"
              className={cx(css.crumbBtn, tier === 'galaxy' && css.crumbCurrent)}
              data-atlas-crumb="galaxy"
              onClick={() => flyToGalaxy()}
            >
              <span>{t('atlas.breadcrumb.galaxy')}</span>
            </button>

            {activeSysObj && (
              <>
                <span className={css.crumbSep} aria-hidden="true">
                  ›
                </span>
                <button
                  type="button"
                  className={cx(css.crumbBtn, tier === 'system' && css.crumbCurrent)}
                  data-atlas-crumb="system"
                  onClick={() => flyToSystem(activeSysObj.id, { silent: true })}
                >
                  <span
                    className={css.dotSm}
                    style={{ backgroundColor: activeSysObj.color }}
                    aria-hidden="true"
                  />
                  <span>{activeSysObj.name}</span>
                </button>
              </>
            )}

            {activePlanetObj && (
              <>
                <span className={css.crumbSep} aria-hidden="true">
                  ›
                </span>
                <button
                  type="button"
                  className={cx(css.crumbBtn, css.crumbCurrent)}
                  data-atlas-crumb="planet"
                  onClick={() => flyToPlanet(activePlanetObj.id, { openWindow: false })}
                >
                  <span
                    className={css.dotSm}
                    style={{ backgroundColor: activePlanetObj.partnerColor }}
                    aria-hidden="true"
                  />
                  <span>{activePlanetObj.title}</span>
                </button>
              </>
            )}
          </nav>

          <span className={css.hudSep} aria-hidden="true" />

          <div className={css.lensSwitch} role="group" aria-label={t('atlas.lens.aria')}>
            <button
              type="button"
              className={cx(css.lensBtn, lens === 'partner' && css.lensBtnActive)}
              data-atlas-lens-btn="partner"
              aria-pressed={lens === 'partner'}
              onClick={() => handleSwitchLens('partner')}
            >
              {t('atlas.lens.partner')}
            </button>
            <button
              type="button"
              className={cx(css.lensBtn, lens === 'workspace' && css.lensBtnActive)}
              data-atlas-lens-btn="workspace"
              aria-pressed={lens === 'workspace'}
              onClick={() => handleSwitchLens('workspace')}
            >
              {t('atlas.lens.workspace')}
            </button>
          </div>
        </div>

        <div className={cx(css.hudGroup, css.glass)}>
          <div className={css.hudSearch}>
            {SEARCH_ICON}
            <input
              ref={searchInputRef}
              type="search"
              className={css.hudSearchInput}
              value={searchQuery}
              placeholder={t('atlas.search.placeholder')}
              aria-label={t('atlas.search.placeholder')}
              data-atlas-search="true"
              onChange={event => setSearchQuery(event.target.value)}
            />
            <span className={css.hudKbd} aria-hidden="true">
              /
            </span>
          </div>

          <span className={css.hudSep} aria-hidden="true" />

          <button
            type="button"
            className={cx(css.hudBtn, windowsState.isTiled && css.hudBtnActive)}
            data-atlas-tile-btn="true"
            aria-pressed={windowsState.isTiled}
            title={
              windowsState.isTiled ? t('atlas.tile.restoreTitle') : t('atlas.tile.tileTitle')
            }
            onClick={handleToggleTile}
          >
            {TILE_ICON}
            <span>
              {windowsState.isTiled ? t('atlas.tile.restore') : t('atlas.tile.tile')}
            </span>
          </button>

          <div className={css.winMgrWrap}>
            <button
              type="button"
              className={cx(css.hudBtn, winMgrOpen && css.hudBtnActive)}
              data-atlas-win-mgr="true"
              aria-expanded={winMgrOpen}
              onClick={() => setWinMgrOpen(prev => !prev)}
            >
              {WINDOWS_ICON}
              <span>{t('atlas.windows.label')}</span>
              <span className={css.hudCount}>{windowsState.windows.length}</span>
            </button>

            {winMgrOpen && (
              <div
                className={cx(css.popMenu, css.glass, css.popoverSurface)}
                data-atlas-win-mgr-menu="true"
                role="menu"
              >
                <div className={css.popHead}>
                  {t('atlas.windows.header', {
                    open: windowsState.windows.length,
                    max: ATLAS_MAX_OPEN_WINDOWS,
                  })}
                </div>
                {windowsState.windows.length === 0 ? (
                  <div className={css.popHead}>{t('atlas.windows.emptyHint')}</div>
                ) : (
                  windowsState.windows.map(w => {
                    const s = sessionByIdMap.get(w.sessionId)
                    if (!s) return null
                    return (
                      <button
                        key={w.sessionId}
                        type="button"
                        role="menuitem"
                        className={css.popItem}
                        onClick={() => {
                          setWinMgrOpen(false)
                          openWindow(w.sessionId)
                        }}
                      >
                        <span className={css.popItemLeft}>
                          <span
                            className={css.dotSm}
                            style={{ backgroundColor: s.partnerColor }}
                            aria-hidden="true"
                          />
                          <span className={css.popItemTitle}>{s.title}</span>
                        </span>
                        <span className={css.popItemMeta}>
                          {w.minimized ? t('atlas.windows.minimized') : t('atlas.windows.visible')}
                        </span>
                      </button>
                    )
                  })
                )}
                <div className={css.popSep} />
                <button
                  type="button"
                  role="menuitem"
                  className={css.popItem}
                  onClick={handleToggleTile}
                >
                  <span>
                    {windowsState.isTiled
                      ? t('atlas.tile.restoreMenu')
                      : t('atlas.tile.tileMenu')}
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={css.popItem}
                  onClick={() => {
                    setWinMgrOpen(false)
                    setWindowsState(prev => closeAllAtlasWindows(prev))
                    setDraftsBySession({})
                  }}
                >
                  <span>{t('atlas.windows.closeAll')}</span>
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            className={css.hudBtn}
            data-atlas-reset-cam="true"
            title={t('atlas.camera.resetTitle')}
            onClick={() => flyToGalaxy()}
          >
            {RESET_ICON}
            <span>{t('atlas.camera.reset')}</span>
          </button>
        </div>
      </div>

      {/* 5. Bottom Spatial Telemetry, Kuiper Belt Depth Slider & Minimized Dock */}
      <div className={css.hudBottom}>
        <div className={css.hudBottomLeft}>
          <div className={cx(css.scaleChip, css.glass)}>
            <span>{tierLabelText}</span>
            <span ref={zoomReadoutRef} className={css.zoomVal}>
              388 ly
            </span>
          </div>

          {hasKuiperSessions && (
            <label className={cx(css.depthChip, css.glass)}>
              <span>{t('atlas.kuiper.depthLabel')}</span>
              <input
                type="range"
                min={0}
                max={100}
                value={kuiperDepth}
                className={css.depthSlider}
                aria-label={t('atlas.kuiper.depthLabel')}
                onChange={event => setKuiperDepth(Number(event.target.value))}
              />
              <span>{depthLabelText}</span>
            </label>
          )}

          <div className={css.gestureHint}>{t('atlas.gesture.hint')}</div>
        </div>

        {minimizedWindows.length > 0 && (
          <div className={css.miniDockPills} data-atlas-mini-dock="true">
            {minimizedWindows.map(win => {
              const s = sessionByIdMap.get(win.sessionId)
              if (!s) return null
              return (
                <button
                  key={win.sessionId}
                  type="button"
                  className={cx(css.dockPill, css.glass)}
                  onClick={() => openWindow(win.sessionId)}
                >
                  <span
                    className={css.dotSm}
                    style={{ backgroundColor: s.partnerColor }}
                    aria-hidden="true"
                  />
                  <span>{s.title.length > 14 ? `${s.title.slice(0, 14)}…` : s.title}</span>
                </button>
              )
            })}
          </div>
        )}
      </div>

      {/* 6. Multi-Session Frosted Crystal-Glass Floating Windows Layer */}
      <div className={css.floatingLayer} data-atlas-floating-layer="true">
        {visibleWindows.map(win => {
          const s = sessionByIdMap.get(win.sessionId)
          if (!s || s.archived) return null
          const readyForSession = s.isGroup
            ? effectiveCatalogReady.groupChatReady && effectiveCatalogReady.workspacesReady
            : effectiveCatalogReady.sessionsReady && effectiveCatalogReady.workspacesReady
          if (!readyForSession) return null
          return (
            <ApsisAtlasFloatingWindow
              key={win.sessionId}
              ctx={ctx}
              win={win}
              session={s}
              focused={windowsState.focusedSessionId === win.sessionId}
              enabled={readyForSession && !s.archived}
              draft={draftsBySession[win.sessionId] ?? ''}
              onDraftChange={handleWindowDraftChange}
              onFocus={sid => setWindowsState(prev => focusAtlasWindow(prev, sid))}
              onUpdateGeometry={(sid, nextRect) =>
                setWindowsState(prev =>
                  updateAtlasWindowGeometry(prev, sid, nextRect, getViewportBounds()),
                )
              }
              onLocatePlanet={sid => {
                flyToPlanet(sid, { openWindow: false })
                showToast(t('atlas.toast.locatedPlanet'))
              }}
              onMaximizeFocus={(sid, isGroup) => onOpenSessionFocus?.(sid, isGroup)}
              onMinimize={sid => setWindowsState(prev => minimizeAtlasWindow(prev, sid))}
              onClose={sid => {
                setWindowsState(prev => closeAtlasWindow(prev, sid))
                clearSessionDraft(sid)
              }}
              onSelectMoon={handleSelectMoon}
              onMoonsHydrated={handleMoonsHydrated}
              t={t}
            />
          )
        })}
      </div>

      {/* 7. Restrained Hover Body Tooltip */}
      {tooltip && (
        <div
          className={cx(css.bodyTooltip, css.glass, css.popoverSurface)}
          style={tooltipStyle}
          data-atlas-tooltip={tooltip.hit.kind}
          role="tooltip"
        >
          {tooltip.hit.kind === 'blackhole' && (
            <>
              <div className={css.btTop}>
                <span
                  className={css.dotSm}
                  style={{ backgroundColor: tooltip.hit.data.color }}
                  aria-hidden="true"
                />
                <span className={css.btTitle}>{tooltip.hit.data.name}</span>
                <span className={css.btBadge}>
                  {t('atlas.hud.archivedCount', { count: tooltip.hit.count })}
                </span>
              </div>
              <div className={css.btMeta}>{t('atlas.tooltip.blackholeMeta')}</div>
              <div className={css.btPreview}>{tooltip.hit.data.desc}</div>
              <div className={css.btHint}>
                <span>{t('atlas.tooltip.enterBlackhole')}</span>
                <span>{t('atlas.tooltip.rightClickBack')}</span>
              </div>
            </>
          )}

          {tooltip.hit.kind === 'system' && (
            <>
              <div className={css.btTop}>
                <span
                  className={css.dotSm}
                  style={{ backgroundColor: tooltip.hit.data.color }}
                  aria-hidden="true"
                />
                <span className={css.btTitle}>{tooltip.hit.data.name}</span>
                <span className={css.btBadge}>
                  {lens === 'partner'
                    ? tooltip.hit.data.isLounge
                      ? t('atlas.tooltip.loungeCluster')
                      : t('atlas.tooltip.partnerStar')
                    : t('atlas.tooltip.workspaceDomain')}
                </span>
              </div>
              <div className={css.btMeta}>
                {t('atlas.hud.sessionCount', { count: tooltip.hit.count })}
                {tooltip.hit.matchCount > 0
                  ? ` · ${t('atlas.tooltip.matchCount', { count: tooltip.hit.matchCount })}`
                  : ''}
              </div>
              <div className={css.btPreview}>{tooltip.hit.data.desc}</div>
              <div className={css.btHint}>
                <span>
                  {tooltip.hit.isDistant
                    ? t('atlas.tooltip.crossWarp')
                    : t('atlas.tooltip.expandSystem')}
                </span>
                <span>{t('atlas.tooltip.leftDragOrbit')}</span>
              </div>
            </>
          )}

          {tooltip.hit.kind === 'planet' && (
            <>
              <div className={css.btTop}>
                <span
                  className={css.dotSm}
                  style={{ backgroundColor: tooltip.hit.data.partnerColor }}
                  aria-hidden="true"
                />
                <span className={css.btTitle}>{tooltip.hit.data.title}</span>
                <span
                  className={cx(
                    css.btBadge,
                    tooltip.hit.data.streaming && css.btBadgeLive,
                  )}
                >
                  {tooltip.hit.data.streaming
                    ? t('atlas.window.streaming')
                    : tooltip.hit.isArchived
                      ? t('drawer.archived.badge')
                      : tooltip.hit.isKuiper
                        ? t('atlas.kuiper.badge')
                        : tooltip.hit.data.isTrigger
                          ? t('atlas.planet.triggerBadge')
                          : t('atlas.planet.moonCount', {
                              count: tooltip.hit.data.moons.length,
                            })}
                </span>
              </div>
              <div className={css.btMeta}>
                {tooltip.hit.data.partnerName} · {tooltip.hit.data.workspaceName} ·{' '}
                {formatRelTime(tooltip.hit.data.updatedMinutes, t)}
              </div>
              {tooltip.hit.data.preview && (
                <div className={css.btPreview}>{tooltip.hit.data.preview}</div>
              )}
              <div className={css.btHint}>
                <span>
                  {tooltip.hit.isArchived
                    ? t('atlas.tooltip.archivedInspect')
                    : t('atlas.tooltip.planetZoom')}
                </span>
                <span>
                  {tooltip.hit.isArchived
                    ? t('atlas.tooltip.dragSingularity')
                    : t('atlas.tooltip.dragArchive')}
                </span>
              </div>
            </>
          )}

          {tooltip.hit.kind === 'moon' && (
            <>
              <div className={css.btTop}>
                <span
                  className={css.dotSm}
                  style={{
                    backgroundColor: rgb01ToHex(
                      MOON_KIND_RGB[tooltip.hit.data.type] ?? MOON_KIND_RGB.code,
                    ),
                  }}
                  aria-hidden="true"
                />
                <span className={css.btTitle}>{tooltip.hit.data.name}</span>
                <span className={css.btBadge}>{moonKindLabel(tooltip.hit.data.type, t)}</span>
              </div>
              <div className={css.btMeta}>{tooltip.hit.data.detail}</div>
              <div className={css.btHint}>
                <span>{t('atlas.tooltip.moonPreview')}</span>
                <span>{t('atlas.tooltip.hoverBrake')}</span>
              </div>
            </>
          )}
        </div>
      )}

      {/* 8. Artifact Moon / Overflow Cluster / Archived Session Inspector Card */}
      <ApsisAtlasInspector
        inspector={inspector}
        session={inspectorSession}
        drawerPinned={drawerPinned}
        loadArchivedHistory={loadArchivedHistory}
        onSelectClusterItem={(moon, session) => {
          setActiveMoonId(moon.id)
          setInspector({ kind: 'moon', sessionId: session.id, moon })
        }}
        onOpenSessionWindow={sid => {
          const s = sessionByIdMap.get(sid)
          if (!s || s.archived) return
          openWindow(sid, { alignRight: true })
        }}
        onOpenArtifactInFocus={
          onOpenArtifactInFocus
            ? (sid, moon) => {
                const s = sessionByIdMap.get(sid)
                if (!s || s.archived) return
                onOpenArtifactInFocus(sid, moon)
              }
            : undefined
        }
        onRestoreArchived={handleRestoreArchived}
        onRestoreAndOpenArchived={onRestoreAndOpenSession}
        onRequestDeleteSession={s => {
          if (s.isGroup) {
            showToast(t('atlas.delete.groupUnsupported'))
            return
          }
          setInspector(null)
          setDeleteTarget(s)
        }}
        onClose={() => {
          setInspector(null)
          setActiveMoonId(null)
        }}
        t={t}
      />

      {/* 9. Secondary-Confirmation Permanent Delete Modal */}
      <ApsisAtlasDeleteModal
        session={deleteTarget}
        previewDeleteSession={previewDeleteSession}
        deleteSession={deleteSession}
        onArchiveInstead={handleArchive}
        onDeleted={deletedId => {
          setWindowsState(prev => closeAtlasWindow(prev, deletedId))
          clearSessionDraft(deletedId)
          if (stateRef.current.activePlanetId === deletedId) {
            setActivePlanetId(null)
            setTier('system')
            setInspector(prev => (prev && prev.sessionId === deletedId ? null : prev))
          } else {
            setInspector(prev => (prev && prev.sessionId === deletedId ? null : prev))
          }
          const deletedTitle =
            sessionByIdMap.get(deletedId)?.title ??
            (deleteTarget?.id === deletedId ? deleteTarget.title : undefined)
          if (deletedTitle) {
            showToast(t('atlas.toast.deleted', { title: deletedTitle }))
          }
        }}
        onClose={() => setDeleteTarget(null)}
        t={t}
      />

      {/* 10. Subtle Bottom Toast Pill */}
      {toastMsg && (
        <div className={cx(css.softToast, css.glass, css.popoverSurface)} role="status">
          <span className={css.toastDot} aria-hidden="true" />
          <span>{toastMsg}</span>
        </div>
      )}
    </section>
  )
}
