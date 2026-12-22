import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import {
  clearBtwStateForParent,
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
import type {
  LoungeCodeBlockRenderContext,
  LoungeMentionTarget,
} from '../lounge/markdown.js'
import { useEffectiveMotionLevel } from '../motion/index.js'
import type { ArchivedSessionHistoryPage } from '../navigation/ApsisArchivedSessionModal.js'
import {
  getSharedApsisDraftStore,
  type ApsisDraftStore,
} from '../navigation/draft-store.js'
import type {
  NavigationCharacterItem,
  NavigationSessionItem,
} from '../navigation/session-model.js'
import { ApsisAtlasDeleteModal } from './ApsisAtlasDeleteModal.js'
import {
  ApsisAtlasFloatingWindow,
  revokeAtlasAttachmentUrls,
  type AtlasDetachedWindowSpawn,
} from './ApsisAtlasFloatingWindow.js'
import {
  ApsisAtlasInspector,
  ATLAS_MIN_INSPECTOR_H,
  ATLAS_MIN_INSPECTOR_W,
} from './ApsisAtlasInspector.js'
import {
  ATLAS_MAX_ORBIT_SEGMENTS,
  ATLAS_ORBIT_SEGMENT_STRIDE,
  assignSystemOrbits,
  buildAtlasOrbitSegments,
  buildAtlasSceneFramePlanFull,
  buildAtlasSearchIndex,
  computeCameraBasis,
  computeGalaxyCam,
  computePlanetFramedTarget,
  hitTest3D,
  invalidateAtlasCanvasThemeCache,
  isCentralBlackHoleInteractive,
  project3D,
  readLiveAtlasCanvasTheme,
  renderAtlasHud2D,
  resolvePlanetDragPullState,
  resolveWheelTierTransition,
  stepAtlasPhysics,
  stepBackAtlasTier,
  stepPlanetSnapBack,
  syncBodyOrbitMoons,
  type AtlasHudLabels,
  type AtlasSearchIndex,
} from './atlasCameraAndOrbits.js'
import {
  ATLAS_BLACKHOLE_ID,
  ATLAS_LOUNGE_SYSTEM_ID,
  buildAtlasUniverseModel,
  getActiveStarSystems,
  getSessionSystemId,
  getStarSystemById,
  sanitizeAtlasPreviewText,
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
import {
  isStarDragKind,
  type AtlasBodyOrbitState,
  type AtlasCameraBasis,
  type AtlasCameraState,
  type AtlasDragKind,
  type AtlasDraggingPlanetState,
  type AtlasFloatingWindowState,
  type AtlasHitTarget,
  type AtlasInspectorState,
  type AtlasLens,
  type AtlasMoonItem,
  type AtlasNavigationCommand,
  type AtlasPendingAttachment,
  type AtlasPlanetSnapBackState,
  type AtlasSessionNode,
  type AtlasStarStyle,
  type AtlasTabDragPreview,
  type AtlasTier,
  type AtlasWindowGeometry,
  type AtlasWindowsLayoutState,
} from './atlasTypes.js'
import {
  createAtlasCosmosRenderer,
  renderAtlasFallback2D,
  type AtlasCosmosRenderer,
  type AtlasWebGLFrameInput,
} from './atlasWebGLRenderer.js'
import {
  atlasWindowGeometryToZoomRect,
  type AtlasFocusTransitionHint,
  type AtlasZoomRect,
} from './atlasZoomTransition.js'
import {
  ATLAS_MAX_OPEN_WINDOWS,
  activateAtlasWindowTab,
  clampAnchorPreservingGeometry,
  closeAllAtlasWindows,
  closeAtlasSessionTab,
  closeAtlasWindow,
  closeAtlasWindowTab,
  detachAtlasWindowTab,
  focusAtlasWindow,
  getAtlasWindowActiveSessionId,
  getAtlasWindowId,
  getAtlasWindowTabs,
  loadAtlasPreferences,
  mergeAtlasWindowAllTabs,
  mergeAtlasWindowTab,
  minimizeAtlasWindow,
  openOrFocusAtlasWindow,
  pruneClosedOrMissingWindows,
  rebaseAtlasZStackWithInspector,
  reorderAtlasWindowTab,
  saveAtlasPreferences,
  toggleTileAtlasWindows,
  updateAtlasWindowGeometry,
  type AtlasViewportBounds,
} from './atlasWindowLayout.js'
import css from './ApsisStarAtlas3D.module.css'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect
const EMPTY_ATTACHMENTS: readonly AtlasPendingAttachment[] = Object.freeze([])

const STAR_VOLUMETRIC_ICON = (
  <svg className={css.starStyleIcon} viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="6.1" fill="none" stroke="currentColor" strokeWidth="1" strokeOpacity="0.4" />
    <circle cx="8" cy="8" r="3.9" fill="currentColor" fillOpacity="0.9" />
  </svg>
)

const STAR_CLASSIC_ICON = (
  <svg className={css.starStyleIcon} viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="2.0" fill="currentColor" fillOpacity="0.9" />
  </svg>
)

export type AtlasActivityMode = 'active' | 'backdrop' | 'hibernated'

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
  /**
   * Persistent keep-alive lifecycle mode when hosted in an always-mounted shell layer.
   * Defaults to `'active'` for standalone usage and tests.
   */
  readonly activityMode?: AtlasActivityMode
  /**
   * Legacy fallback: synchronously read back a JPEG snapshot on expand when no live Atlas
   * backdrop layer is kept mounted. Defaults to `false` to avoid 150-350ms GPU readback stalls.
   */
  readonly captureBackdropOnExpand?: boolean
  readonly onCollapseUnpinnedDrawer?: () => void
  readonly onOpenSessionFocus?: (
    sessionId: string,
    isGroup: boolean,
    hint?: AtlasFocusTransitionHint,
  ) => void
  readonly onOpenArtifactInFocus?: (
    sessionId: string,
    moon: AtlasMoonItem,
    hint?: AtlasFocusTransitionHint,
  ) => void
  readonly onArchiveSession?: (sessionId: string) => void | Promise<void>
  readonly onArchiveWorkspaceSessions?: (workspaceId: string) => Promise<{
    readonly archivedCount: number
    readonly skippedRunningCount: number
    readonly failedCount?: number
    readonly notReady?: boolean
    readonly archivedSessionIds?: readonly string[]
  }>
  readonly onRequestDeleteWorkspace?: (workspaceId: string) => void
  readonly onArchivePartnerSessions?: (agentId: string) => Promise<{
    readonly archivedCount: number
    readonly skippedRunningCount: number
    readonly failedCount?: number
    readonly notReady?: boolean
    readonly archivedSessionIds?: readonly string[]
  }>
  readonly onArchiveLoungeRooms?: () => Promise<{
    readonly archivedCount: number
    readonly skippedRunningCount: number
    readonly failedCount?: number
    readonly notReady?: boolean
    readonly archivedSessionIds?: readonly string[]
  }>
  readonly onRequestDeletePartner?: (agentId: string) => void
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
  /** Permanent delete callback for UX-5 Lounge multi-partner rooms (`session.isGroup === true`). */
  readonly deleteLoungeRoom?: (sessionId: string) => Promise<void>
  /** Synchronous live window layout getter registered with the shell bridge for zero-lag Focus -> Atlas shrink FLIP. */
  readonly registerLiveWindowsLayoutGetter?: (
    getter: (() => AtlasWindowsLayoutState | null) | null,
  ) => void
  /** Shared persistent draft store (`W-10`) syncing Focus single-chat, Lounge rooms, and Atlas floating windows. */
  readonly draftStore?: ApsisDraftStore
  /** Optional full DSH main-conversation renderer reused inside active single-chat floating windows (UX-4 R2-D). */
  readonly renderEmbeddedConversation?: (
    sessionId: string,
    options?: { readonly active: boolean },
  ) => ReactNode
  /** Optional UX-5 embedded Lounge room renderer reused inside active Lounge floating windows (UX-6). */
  readonly renderEmbeddedLounge?: (
    sessionId: string,
    options: {
      readonly settingsOpen: boolean
      readonly onCloseSettings: () => void
      readonly active: boolean
      readonly renderCodeBlock?: (ctx: LoungeCodeBlockRenderContext) => ReactNode
    },
  ) => ReactNode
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

const CLEAR_SEARCH_ICON = (
  <svg viewBox="0 0 16 16" className={css.iconSvg} aria-hidden="true">
    <path d="M4.5 4.5 11.5 11.5" />
    <path d="M11.5 4.5 4.5 11.5" />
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

function readActiveThemeId(override?: string, anchorEl?: Element | null): string {
  if (override) return override
  if (anchorEl && typeof anchorEl.closest === 'function') {
    const ancestorAttr = anchorEl.closest('[data-apsis-theme]')?.getAttribute('data-apsis-theme')
    if (ancestorAttr) return ancestorAttr
  }
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.getAttribute('data-apsis-theme')
    if (attr) return attr
  }
  return 'nord'
}

function readAtlasTopInsetPx(targetEl: Element | null): number {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return 0
  }
  const target = targetEl ?? (typeof document !== 'undefined' ? document.documentElement : null)
  if (!target) return 0
  try {
    const style = window.getComputedStyle(target)
    const rawTitlebar = Number.parseFloat(style.getPropertyValue('--apsis-titlebar-h'))
    if (Number.isFinite(rawTitlebar) && rawTitlebar > 0) {
      const rawHudTop = Number.parseFloat(style.getPropertyValue('--apsis-atlas-hud-top'))
      const rawBaseGap = Number.parseFloat(style.getPropertyValue('--apsis-space-4'))
      const baseGap = Number.isFinite(rawBaseGap) && rawBaseGap >= 0 ? rawBaseGap : 16
      return Number.isFinite(rawHudTop) && rawHudTop > baseGap
        ? Math.round(rawHudTop - baseGap)
        : Math.round(rawTitlebar)
    }
  } catch {
    return 0
  }
  return 0
}

function hitIdentityKey(hit: AtlasHitTarget | null): string {
  if (!hit) return ''
  return `${hit.kind}:${hit.id}`
}

interface PointerDragState {
  readonly btn: number
  readonly x: number
  readonly y: number
  moved: boolean
  mode:
    | 'orbit'
    | 'pan'
    | 'maybe-planet-drag'
    | 'drag-planet'
    | 'maybe-star-drag'
    | 'drag-star'
  readonly hit: AtlasHitTarget | null
  readonly startYaw: number
  readonly startPitch: number
  readonly startTarget: [number, number, number]
  readonly pointerId: number
}

function resolveDraggableStarHit(
  hit: AtlasHitTarget | null,
  currentLens: AtlasLens,
  defaultAgentId: string,
): { readonly dragKind: AtlasDragKind; readonly protectedFromDelete: boolean } | null {
  if (!hit || hit.kind !== 'system' || hit.isDistant || hit.data.isBlackHole) {
    return null
  }
  if (currentLens === 'workspace') {
    if (hit.data.isUnassignedWorkspace || hit.data.isLounge) return null
    return { dragKind: 'workspace-star', protectedFromDelete: false }
  }
  if (currentLens === 'partner') {
    if (hit.data.isLounge) {
      return { dragKind: 'lounge-star', protectedFromDelete: true }
    }
    return {
      dragKind: 'partner-star',
      protectedFromDelete: hit.id === defaultAgentId,
    }
  }
  return null
}

export const ApsisStarAtlas3D = memo(function ApsisStarAtlas3D({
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
  activityMode = 'active',
  captureBackdropOnExpand = false,
  onCollapseUnpinnedDrawer,
  onOpenSessionFocus,
  onOpenArtifactInFocus,
  onArchiveSession,
  onArchiveWorkspaceSessions,
  onRequestDeleteWorkspace,
  onArchivePartnerSessions,
  onArchiveLoungeRooms,
  onRequestDeletePartner,
  onUnarchiveSession,
  onRestoreAndOpenSession,
  loadArchivedHistory,
  previewDeleteSession,
  deleteSession,
  deleteLoungeRoom,
  registerLiveWindowsLayoutGetter,
  draftStore: providedDraftStore,
  renderEmbeddedConversation,
  renderEmbeddedLounge,
  t: providedT,
  className,
}: ApsisStarAtlas3DProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const draftStore = useMemo(
    () => providedDraftStore ?? getSharedApsisDraftStore(),
    [providedDraftStore],
  )
  const draftSnapshot = useSyncExternalStore(
    draftStore.state.subscribe,
    draftStore.state.getSnapshot,
    draftStore.state.getSnapshot,
  )
  void draftSnapshot.version
  const motionLevel = useEffectiveMotionLevel()
  const reducedMotion = motionLevel === 'off'

  const initialPrefs = useMemo(() => loadAtlasPreferences(), [])

  const [lens, setLens] = useState<AtlasLens>(initialPrefs.lens)
  const [kuiperDepth, setKuiperDepth] = useState<number>(initialPrefs.kuiperDepth)
  const [starStyle, setStarStyle] = useState<AtlasStarStyle>(
    initialPrefs.starStyle === 'classic' ? 'classic' : 'volumetric',
  )
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [tier, setTier] = useState<AtlasTier>('galaxy')
  const [activeSystemId, setActiveSystemId] = useState<string | null>(null)
  const [activePlanetId, setActivePlanetId] = useState<string | null>(null)
  const [activeMoonId, setActiveMoonId] = useState<string | null>(null)
  const [inspector, setInspector] = useState<AtlasInspectorState>(null)
  const [inspectorGeom, setInspectorGeom] = useState<AtlasWindowGeometry>({
    x: 112,
    y: 86,
    w: 520,
    h: 480,
    z: 36,
  })
  const [inspectorFocused, setInspectorFocused] = useState<boolean>(false)
  const inspectorUserMovedRef = useRef<boolean>(false)
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null)
  const deleteTargetFallbackRef = useRef<AtlasSessionNode | null>(null)
  const [winMgrOpen, setWinMgrOpen] = useState<boolean>(false)
  const [floatingWindowInteracting, setFloatingWindowInteracting] = useState<boolean>(false)
  const [inspectorInteracting, setInspectorInteracting] = useState<boolean>(false)
  const floatingWindowInteractingRef = useRef<boolean>(false)
  const floatingInteractionCountRef = useRef<number>(0)
  const inspectorInteractingRef = useRef<boolean>(false)
  const handleFloatingWindowInteractionChange = useCallback((interacting: boolean) => {
    if (interacting) {
      floatingInteractionCountRef.current += 1
    } else {
      floatingInteractionCountRef.current = Math.max(0, floatingInteractionCountRef.current - 1)
    }
    const anyActive = floatingInteractionCountRef.current > 0
    floatingWindowInteractingRef.current = anyActive
    setFloatingWindowInteracting(prev => (prev === anyActive ? prev : anyActive))
    if (!interacting) {
      // `onCancelDetachedTab` / commit callbacks fire strictly before `onInteractionChange(false)`.
      preDetachLayoutRef.current = null
    }
  }, [])
  const handleInspectorInteractionChange = useCallback((interacting: boolean) => {
    inspectorInteractingRef.current = interacting
    setInspectorInteracting(interacting)
  }, [])
  const openDeleteTarget = useCallback((sessionNode: AtlasSessionNode) => {
    deleteTargetFallbackRef.current = sessionNode
    setDeleteTargetId(sessionNode.id)
  }, [])
  const closeDeleteTarget = useCallback(() => {
    setDeleteTargetId(null)
    deleteTargetFallbackRef.current = null
  }, [])
  const [toastMsg, setToastMsg] = useState<string | null>(null)
  const [cursorMode, setCursorMode] = useState<'default' | 'hover' | 'orbit' | 'pan' | 'drag'>('default')
  const [tooltipHit, setTooltipHit] = useState<AtlasHitTarget | null>(null)
  const [portalState, setPortalState] = useState<{
    readonly visible: boolean
    readonly pull: 'none' | 'horizon' | 'singularity'
    readonly dragKind?: AtlasDragKind
    readonly protectedFromDelete?: boolean
  }>({ visible: false, pull: 'none', dragKind: 'planet' })
  const resolvedDefaultAgentId =
    agentsSnapshot?.defaultAgentId?.trim() ||
    memorySnapshot?.defaultAgentId?.trim() ||
    'default'
  const [themeId, setThemeId] = useState<string>(() => readActiveThemeId(themeOverride))
  const [themeRev, setThemeRev] = useState<number>(0)

  const [windowsState, setWindowsState] = useState<AtlasWindowsLayoutState>(() => ({
    windows: initialPrefs.windows,
    focusedWindowId: initialPrefs.focusedWindowId ?? null,
    focusedSessionId: initialPrefs.focusedSessionId,
    zCounter: initialPrefs.zCounter,
    isTiled: initialPrefs.isTiled,
    preTileSnapshot: initialPrefs.preTileSnapshot,
    preferredWindowSize: initialPrefs.preferredWindowSize ?? null,
  }))
  const windowsStateRef = useRef(windowsState)
  windowsStateRef.current = windowsState
  const preDetachLayoutRef = useRef<{
    readonly detachedWindowId: string
    readonly state: AtlasWindowsLayoutState
    readonly inspectorZ: number
  } | null>(null)
  const [tabDragPreview, setTabDragPreview] = useState<AtlasTabDragPreview | null>(null)
  const [attachmentsBySession, setAttachmentsBySession] = useState<
    Readonly<Record<string, readonly AtlasPendingAttachment[]>>
  >({})
  const attachmentsBySessionRef = useRef(attachmentsBySession)
  attachmentsBySessionRef.current = attachmentsBySession
  const sessionIsGroupRef = useRef<ReadonlyMap<string, boolean>>(new Map())

  const clearSessionAttachments = useCallback((sessionId: string) => {
    setAttachmentsBySession(prev => {
      const existing = prev[sessionId]
      if (!existing) return prev
      revokeAtlasAttachmentUrls(existing)
      const next = { ...prev }
      delete next[sessionId]
      return next
    })
  }, [])

  const clearSessionDraft = useCallback(
    (sessionId: string) => {
      clearSessionAttachments(sessionId)
      if (sessionIsGroupRef.current.get(sessionId)) {
        draftStore.clearLoungeDraft(sessionId)
      } else {
        draftStore.clearSessionDraft(sessionId, { removeStorage: true })
      }
      clearBtwStateForParent(sessionId)
    },
    [clearSessionAttachments, draftStore],
  )

  const handleWindowDraftChange = useCallback(
    (sessionId: string, value: string) => {
      const isGroup = Boolean(sessionIsGroupRef.current.get(sessionId))
      if (isGroup) {
        draftStore.setLoungeDraft(sessionId, value)
        return
      }
      draftStore.setSessionDraft(sessionId, value)
      // Mirror into any live retained DSH SessionInput shell so Focus composer stays in sync immediately.
      try {
        const sessionsSvc = ctx?.get?.('sessions') as
          | {
              binding?(id: string): { readonly ctx?: unknown } | undefined
              scope?(id: string): { get?(name: string): unknown } | undefined
            }
          | undefined
        const binding = sessionsSvc?.binding?.(sessionId)
        if (binding?.ctx) {
          const conv =
            (sessionsSvc?.scope?.(sessionId)?.get?.('conversation') ??
              ctx?.get?.('conversation')) as
              | { readonly input?: { for?(actx: unknown): { setDraft?(text: string): void } } }
              | undefined
          conv?.input?.for?.(binding.ctx)?.setDraft?.(value)
        }
      } catch {
        // Cold or unmounted session: localStorage mirror already updated by draftStore.setSessionDraft.
      }
    },
    [ctx, draftStore],
  )

  const handleWindowAttachmentsChange = useCallback(
    (
      sessionId: string,
      updater: (prev: readonly AtlasPendingAttachment[]) => readonly AtlasPendingAttachment[],
    ) => {
      setAttachmentsBySession(prev => {
        const cur = prev[sessionId] ?? EMPTY_ATTACHMENTS
        const updated = updater(cur)
        if (updated === cur) return prev
        if (updated.length === 0) {
          if (!(sessionId in prev)) return prev
          const next = { ...prev }
          delete next[sessionId]
          return next
        }
        return { ...prev, [sessionId]: updated }
      })
    },
    [],
  )

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      for (const list of Object.values(attachmentsBySessionRef.current)) {
        revokeAtlasAttachmentUrls(list)
      }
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
  const winMgrWrapRef = useRef<HTMLDivElement | null>(null)
  const winMgrMenuRef = useRef<HTMLDivElement | null>(null)
  const zoomReadoutRef = useRef<HTMLSpanElement | null>(null)
  const tooltipElRef = useRef<HTMLDivElement | null>(null)
  const tooltipPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 })
  const topInsetPxRef = useRef<number>(0)
  const stageSizeRef = useRef<{ width: number; height: number } | null>(null)
  const canvasRectRef = useRef<{ left: number; top: number; width: number; height: number } | null>(
    null,
  )
  const lastZoomTextRef = useRef<string>('')
  const lastZoomWriteMsRef = useRef<number>(0)
  const lastZoomTierRef = useRef<AtlasTier>('galaxy')
  const orbitSegmentsBufRef = useRef<Float32Array | null>(null)
  const inspectorGeomRef = useRef(inspectorGeom)
  inspectorGeomRef.current = inspectorGeom
  const cursorModeRef = useRef<'default' | 'hover' | 'orbit' | 'pan' | 'drag'>('default')
  const lastGlInputRef = useRef<AtlasWebGLFrameInput | null>(null)
  const rendererRef = useRef<AtlasCosmosRenderer | null>(null)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const setCursorModeIfChanged = useCallback(
    (next: 'default' | 'hover' | 'orbit' | 'pan' | 'drag') => {
      if (cursorModeRef.current === next) return
      cursorModeRef.current = next
      setCursorMode(next)
    },
    [],
  )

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

  // Register live window layout getter synchronously so Focus -> Atlas shrink FLIP reads exact geometry with 0ms lag
  useIsomorphicLayoutEffect(() => {
    if (!registerLiveWindowsLayoutGetter) return
    const getter = (): AtlasWindowsLayoutState | null => windowsStateRef.current
    registerLiveWindowsLayoutGetter(getter)
    return () => {
      registerLiveWindowsLayoutGetter(null)
    }
  }, [registerLiveWindowsLayoutGetter])

  // Close Window Manager popover whenever clicking outside (floating windows, HUD controls, left rail, or canvas)
  useEffect(() => {
    if (!winMgrOpen || typeof document === 'undefined') return
    const onOutsidePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (!target) {
        setWinMgrOpen(false)
        return
      }
      if (
        winMgrWrapRef.current?.contains(target) ||
        winMgrMenuRef.current?.contains(target)
      ) {
        return
      }
      setWinMgrOpen(false)
    }
    document.addEventListener('pointerdown', onOutsidePointerDown, true)
    return () => document.removeEventListener('pointerdown', onOutsidePointerDown, true)
  }, [winMgrOpen])

  // Observe live theme, font-override style, and frameless desktop titlebar changes across document root & scoped theme wrappers
  useEffect(() => {
    invalidateAtlasCanvasThemeCache()
    topInsetPxRef.current = readAtlasTopInsetPx(stageRef.current)
    if (themeOverride) {
      setThemeId(themeOverride)
      setThemeRev(prev => prev + 1)
    }
    if (typeof document === 'undefined') return
    const sync = (): void => {
      invalidateAtlasCanvasThemeCache()
      topInsetPxRef.current = readAtlasTopInsetPx(stageRef.current)
      setThemeId(readActiveThemeId(themeOverride, stageRef.current))
      setThemeRev(prev => prev + 1)
      requestRenderRef.current()
    }
    sync()
    if (typeof MutationObserver === 'undefined') return
    const obs = new MutationObserver(sync)
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        'data-apsis-theme',
        'style',
        'data-apsis-desktop-titlebar',
        'data-apsis-desktop-fullscreen',
      ],
    })
    const scopedThemedAncestor =
      stageRef.current && typeof stageRef.current.closest === 'function'
        ? stageRef.current.closest('[data-apsis-theme]')
        : null
    if (scopedThemedAncestor && scopedThemedAncestor !== document.documentElement) {
      obs.observe(scopedThemedAncestor, {
        attributes: true,
        attributeFilter: ['data-apsis-theme', 'style'],
      })
    }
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

  // Structural universe model (excludes hydrated moons & previews so single-session hydration
  // never rebuilds all session nodes or re-runs full galaxy orbit sorting/assignment).
  const baseUniverse = useMemo(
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
      hostSessionRunningById,
      universeLabels,
    ],
  )

  // Structural-sharing overlay: only sessions whose hydrated `moons` or `preview` actually changed
  // receive a new `AtlasSessionNode` reference; all other floating windows preserve `memo` identity.
  const prevEnrichedNodesRef = useRef<
    Map<string, { readonly base: AtlasSessionNode; readonly node: AtlasSessionNode }>
  >(new Map())
  const universe = useMemo(() => {
    if (moonsByNormId.size === 0 && previewByNormId.size === 0) {
      prevEnrichedNodesRef.current.clear()
      return baseUniverse
    }
    const prevCache = prevEnrichedNodesRef.current
    const nextCache = new Map<
      string,
      { readonly base: AtlasSessionNode; readonly node: AtlasSessionNode }
    >()
    const enrichList = (list: readonly AtlasSessionNode[]): readonly AtlasSessionNode[] => {
      let changed = false
      const out = new Array<AtlasSessionNode>(list.length)
      for (let i = 0; i < list.length; i += 1) {
        const baseNode = list[i]!
        const norm = normalizeApsisSessionId(baseNode.id) || baseNode.id
        const nextMoons = moonsByNormId.get(norm) ?? baseNode.moons
        const rawHydratedPreview = previewByNormId.get(norm)
        const hydratedPreview = rawHydratedPreview ? sanitizeAtlasPreviewText(rawHydratedPreview) : ''
        const nextPreview =
          hydratedPreview.length > 0 ? hydratedPreview : baseNode.preview

        const prevEntry = prevCache.get(baseNode.id)
        if (
          prevEntry &&
          prevEntry.base === baseNode &&
          prevEntry.node.moons === nextMoons &&
          prevEntry.node.preview === nextPreview
        ) {
          out[i] = prevEntry.node
          nextCache.set(baseNode.id, prevEntry)
          if (prevEntry.node !== baseNode) changed = true
          continue
        }

        if (nextMoons === baseNode.moons && nextPreview === baseNode.preview) {
          out[i] = baseNode
          nextCache.set(baseNode.id, { base: baseNode, node: baseNode })
        } else {
          const enriched: AtlasSessionNode = {
            ...baseNode,
            moons: nextMoons,
            preview: nextPreview,
          }
          out[i] = enriched
          nextCache.set(baseNode.id, { base: baseNode, node: enriched })
          changed = true
        }
      }
      return changed ? out : list
    }

    const activeSessions = enrichList(baseUniverse.activeSessions)
    const archivedSessions = enrichList(baseUniverse.archivedSessions)
    prevEnrichedNodesRef.current = nextCache
    if (
      activeSessions === baseUniverse.activeSessions &&
      archivedSessions === baseUniverse.archivedSessions
    ) {
      return baseUniverse
    }
    return {
      ...baseUniverse,
      activeSessions,
      archivedSessions,
    }
  }, [baseUniverse, moonsByNormId, previewByNormId])

  const searchIndex = useMemo<AtlasSearchIndex>(
    () => buildAtlasSearchIndex(universe, lens, searchQuery),
    [universe, lens, searchQuery],
  )

  const sessionByIdMap = useMemo(() => {
    const map = new Map<string, AtlasSessionNode>()
    for (const s of universe.activeSessions) map.set(s.id, s)
    for (const s of universe.archivedSessions) map.set(s.id, s)
    return map
  }, [universe])

  const deleteTarget = useMemo(
    () => (deleteTargetId ? (sessionByIdMap.get(deleteTargetId) ?? null) : null),
    [deleteTargetId, sessionByIdMap],
  )

  const allMentionTargets = useMemo<readonly LoungeMentionTarget[]>(() => {
    return universe.partnerSystems
      .filter(sys => !sys.isLounge && !sys.isBlackHole)
      .map(sys => ({
        agentId: sys.id,
        displayName: sys.name,
        accentColor: sys.color,
      }))
  }, [universe.partnerSystems])

  const mentionTargetById = useMemo(() => {
    const map = new Map<string, LoungeMentionTarget>()
    for (const target of allMentionTargets) {
      map.set(target.agentId, target)
    }
    return map
  }, [allMentionTargets])

  const validActiveSessionIds = useMemo(
    () => new Set(universe.activeSessions.map(s => s.id)),
    [universe.activeSessions],
  )

  sessionIsGroupRef.current = useMemo(() => {
    const map = new Map<string, boolean>()
    for (const s of universe.activeSessions) map.set(s.id, s.isGroup)
    for (const s of universe.archivedSessions) map.set(s.id, s.isGroup)
    return map
  }, [universe.activeSessions, universe.archivedSessions])

  // Prune floating windows ONLY after all catalogs are authoritative (handles both
  // populated catalogs and authoritative empty catalogs without cold-start pruning races).
  useEffect(() => {
    if (!allCatalogsReady) return
    setWindowsState(prev => pruneClosedOrMissingWindows(prev, validActiveSessionIds))
    setAttachmentsBySession(prev => {
      let changed = false
      const next: Record<string, readonly AtlasPendingAttachment[]> = {}
      for (const [sid, list] of Object.entries(prev)) {
        if (validActiveSessionIds.has(sid)) {
          next[sid] = list
        } else {
          revokeAtlasAttachmentUrls(list)
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [allCatalogsReady, validActiveSessionIds])

  // Persist user preferences & floating windows layout (debounced + immediate resize flush + guaranteed unmount flush)
  const latestPrefsRef = useRef({
    version: 1 as const,
    lens,
    kuiperDepth,
    starStyle,
    preferredWindowSize: windowsState.preferredWindowSize ?? null,
    windows: windowsState.windows,
    focusedWindowId: windowsState.focusedWindowId ?? null,
    focusedSessionId: windowsState.focusedSessionId,
    zCounter: windowsState.zCounter,
    isTiled: windowsState.isTiled,
    preTileSnapshot: windowsState.preTileSnapshot,
  })
  latestPrefsRef.current = {
    version: 1 as const,
    lens,
    kuiperDepth,
    starStyle,
    preferredWindowSize: windowsState.preferredWindowSize ?? null,
    windows: windowsState.windows,
    focusedWindowId: windowsState.focusedWindowId ?? null,
    focusedSessionId: windowsState.focusedSessionId,
    zCounter: windowsState.zCounter,
    isTiled: windowsState.isTiled,
    preTileSnapshot: windowsState.preTileSnapshot,
  }

  const lastSavedPreferredSizeRef = useRef(initialPrefs.preferredWindowSize ?? null)
  useEffect(() => {
    const nextSize = windowsState.preferredWindowSize ?? null
    const prevSize = lastSavedPreferredSizeRef.current
    if (nextSize?.w !== prevSize?.w || nextSize?.h !== prevSize?.h) {
      lastSavedPreferredSizeRef.current = nextSize
      // Flush immediately after a manual resize commit so even an instant app quit persists the new size.
      saveAtlasPreferences(latestPrefsRef.current)
      return
    }
    const timer = setTimeout(() => {
      saveAtlasPreferences(latestPrefsRef.current)
    }, 200)
    return () => clearTimeout(timer)
  }, [lens, kuiperDepth, starStyle, windowsState])

  useEffect(() => {
    const flushNow = (): void => {
      saveAtlasPreferences(latestPrefsRef.current)
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', flushNow)
      window.addEventListener('beforeunload', flushNow)
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', flushNow)
        window.removeEventListener('beforeunload', flushNow)
      }
      flushNow()
    }
  }, [])

  // Resume the 3D cosmos rAF loop smoothly right after floating window drag/resize/FLIP-tile finishes.
  useEffect(() => {
    if (floatingWindowInteracting || inspectorInteracting) return
    if (stateRef.current.activityMode === 'hibernated' || stateRef.current.reducedMotion) return
    physicsRef.current.lastFrameMs =
      typeof performance !== 'undefined' ? performance.now() : Date.now()
    requestRenderRef.current()
  }, [floatingWindowInteracting, inspectorInteracting])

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
    portalReveal: 0,
    portalPull: 0,
    portalDanger: 0,
    morphFlash: 0,
    timeSec: 0,
    lastFrameMs: 0,
  })
  const hitTargetsRef = useRef<readonly AtlasHitTarget[]>([])
  const hoveredRef = useRef<AtlasHitTarget | null>(null)
  const pointerDownRef = useRef<PointerDragState | null>(null)
  const draggingPlanetRef = useRef<AtlasDraggingPlanetState | null>(null)
  const planetSnapBackRef = useRef<AtlasPlanetSnapBackState | null>(null)
  const lastBhPxRRef = useRef(180)
  const [webglReady, setWebglReady] = useState(false)
  const pageVisibleRef = useRef<boolean>(typeof document !== 'undefined' ? !document.hidden : true)
  const requestRenderRef = useRef<() => void>(() => {})
  const cancelFrameRef = useRef<() => void>(() => {})
  const syncAndRenderNowRef = useRef<() => void>(() => {})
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
    searchIndex,
    kuiperDepth,
    starStyle,
    reducedMotion,
    themeId,
    themeRev,
    drawerPinned,
    anyWindowInteracting: floatingWindowInteracting || inspectorInteracting,
    hoveredDrawerSessionId,
    activityMode,
    openWindowIds: new Set<string>(),
    hasOpenWindow: false,
  })

  const openWindowIds = useMemo(() => {
    const ids = new Set<string>()
    for (const w of windowsState.windows) {
      if (w.minimized) continue
      for (const sid of getAtlasWindowTabs(w)) {
        ids.add(sid)
      }
    }
    return ids
  }, [windowsState.windows])
  stateRef.current = {
    universe,
    lens,
    tier,
    activeSystemId,
    activePlanetId,
    activeMoonId,
    inspector,
    searchQuery,
    searchIndex,
    kuiperDepth,
    starStyle,
    reducedMotion,
    themeId,
    themeRev,
    drawerPinned,
    anyWindowInteracting: floatingWindowInteracting || inspectorInteracting,
    hoveredDrawerSessionId,
    activityMode,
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
      releaseDelete: t('atlas.portal.releaseDelete'),
      workspaceReleaseArchive: t('atlas.portal.workspaceReleaseArchive'),
      workspaceReleaseDelete: t('atlas.portal.workspaceReleaseDelete'),
      partnerReleaseArchive: t('atlas.portal.partnerReleaseArchive'),
      partnerReleaseDelete: t('atlas.portal.partnerReleaseDelete'),
      partnerProtectedReleaseDelete: t('atlas.portal.partnerProtectedReleaseDelete'),
      loungeReleaseArchive: t('atlas.portal.loungeReleaseArchive'),
      loungeReleaseDelete: t('atlas.portal.loungeReleaseDelete'),
      escapeHint: t('atlas.portal.escapeHint'),
      releaseRestore: system => t('atlas.portal.releaseRestore', { system }),
      releaseRestoreFallback: t('atlas.portal.releaseRestoreFallback'),
    }),
    [t],
  )
  const hudLabelsRef = useRef(hudLabels)
  hudLabelsRef.current = hudLabels

  // Assign / smoothly morph 3D orbits ONLY on structural universe or lens changes
  const firstAssignDoneRef = useRef(false)
  const syncedRawMoonsByIdRef = useRef<Map<string, readonly AtlasMoonItem[]>>(new Map())
  useEffect(() => {
    assignSystemOrbits(
      stateRef.current.universe,
      lens,
      bodyPosCacheRef.current,
      !firstAssignDoneRef.current,
      hudLabels.clusterName,
    )
    syncedRawMoonsByIdRef.current.clear()
    for (const s of stateRef.current.universe.activeSessions) {
      syncedRawMoonsByIdRef.current.set(s.id, s.moons)
    }
    for (const s of stateRef.current.universe.archivedSessions) {
      syncedRawMoonsByIdRef.current.set(s.id, s.moons)
    }
    firstAssignDoneRef.current = true
  }, [baseUniverse, lens, hudLabels.clusterName])

  // Incrementally patch single-planet orbiting moons when hydration updates `moonsByNormId`
  useEffect(() => {
    if (!firstAssignDoneRef.current) return
    syncBodyOrbitMoons(
      universe,
      bodyPosCacheRef.current,
      hudLabels.clusterName,
      syncedRawMoonsByIdRef.current,
    )
  }, [universe, moonsByNormId, hudLabels.clusterName])

  const getViewportBounds = useCallback((): AtlasViewportBounds => {
    const topInsetPx = readAtlasTopInsetPx(stageRef.current)
    topInsetPxRef.current = topInsetPx
    const cached = stageSizeRef.current
    if (cached && cached.width > 1 && cached.height > 1) {
      return {
        width: Math.max(360, Math.round(cached.width)),
        height: Math.max(320, Math.round(cached.height)),
        leftInsetPx: drawerPinned ? 376 : 82,
        topInsetPx,
      }
    }
    const stageEl = stageRef.current
    // Prefer untransformed layout dimensions (`clientWidth`/`clientHeight`) so FLIP scale transforms never skew placement
    const layoutW = stageEl?.clientWidth || stageEl?.offsetWidth || 0
    const layoutH = stageEl?.clientHeight || stageEl?.offsetHeight || 0
    if (layoutW > 1 && layoutH > 1) {
      return {
        width: Math.max(360, Math.round(layoutW)),
        height: Math.max(320, Math.round(layoutH)),
        leftInsetPx: drawerPinned ? 376 : 82,
        topInsetPx,
      }
    }
    const rect = stageEl?.getBoundingClientRect()
    const winW = typeof window !== 'undefined' && window.innerWidth > 1 ? window.innerWidth : 1360
    const winH = typeof window !== 'undefined' && window.innerHeight > 1 ? window.innerHeight : 860
    return {
      width: Math.max(360, Math.round(rect && rect.width > 1 ? rect.width : winW)),
      height: Math.max(320, Math.round(rect && rect.height > 1 ? rect.height : winH)),
      leftInsetPx: drawerPinned ? 376 : 82,
      topInsetPx,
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
        const cleanPreview = sanitizeAtlasPreviewText(preview)
        if (cleanPreview) {
          setPreviewByNormId(prev => {
            if (prev.get(norm) === cleanPreview) return prev
            const next = new Map(prev)
            next.set(norm, cleanPreview)
            return next
          })
        }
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

  const syncWindowMutationWithInspectorZ = useCallback(
    (prev: AtlasWindowsLayoutState, next: AtlasWindowsLayoutState): AtlasWindowsLayoutState => {
      const activeInspectorZ = stateRef.current.inspector ? inspectorGeomRef.current.z : undefined
      const rebased = rebaseAtlasZStackWithInspector(next, activeInspectorZ, {
        prevZCounter: prev.zCounter,
      })
      if (rebased.rebased && rebased.inspectorZ !== undefined) {
        const nextInspZ = rebased.inspectorZ
        inspectorGeomRef.current = { ...inspectorGeomRef.current, z: nextInspZ }
        setInspectorGeom(g => (g.z === nextInspZ ? g : { ...g, z: nextInspZ }))
      }
      return rebased.state
    },
    [],
  )

  const openWindow = useCallback(
    (
      sessionId: string,
      options?: { readonly alignRight?: boolean; readonly skipSpawnAnim?: boolean },
    ) => {
      preDetachLayoutRef.current = null
      const viewport = getViewportBounds()
      let minimizedOther = false
      setInspectorFocused(false)
      setWindowsState(prev => {
        const res = openOrFocusAtlasWindow(prev, sessionId, viewport, options)
        minimizedOther = res.autoMinimizedId !== null
        return syncWindowMutationWithInspectorZ(prev, res.state)
      })
      if (minimizedOther) {
        showToast(t('atlas.toast.softCapMinimized', { max: ATLAS_MAX_OPEN_WINDOWS }))
      }
    },
    [getViewportBounds, syncWindowMutationWithInspectorZ, showToast, t],
  )

  const focusInspectorWindow = useCallback(() => {
    setInspectorFocused(true)
    setWindowsState(prev => {
      const res = rebaseAtlasZStackWithInspector(prev, inspectorGeomRef.current.z, {
        focusInspector: true,
      })
      if (res.inspectorZ !== undefined) {
        const nextInspZ = res.inspectorZ
        inspectorGeomRef.current = { ...inspectorGeomRef.current, z: nextInspZ }
        setInspectorGeom(g => (g.z === nextInspZ ? g : { ...g, z: nextInspZ }))
      }
      return res.state
    })
  }, [])

  const openInspectorAtSmartRect = useCallback(
    (next: Exclude<AtlasInspectorState, null>) => {
      const vp = getViewportBounds()
      const desiredW =
        next.kind === 'archive' || next.kind === 'cluster'
          ? Math.min(436, Math.max(ATLAS_MIN_INSPECTOR_W, Math.round(vp.width * 0.32)))
          : Math.min(580, Math.max(440, Math.round(vp.width * 0.42)))
      const desiredH =
        next.kind === 'archive' || next.kind === 'cluster'
          ? Math.min(460, Math.max(ATLAS_MIN_INSPECTOR_H, Math.round(vp.height * 0.56)))
          : Math.min(540, Math.max(380, Math.round(vp.height * 0.64)))

      // Always emit a fresh inspector object identity so re-selecting an Option B workspace file moon refreshes V2 content
      setInspector({ ...next })
      setInspectorFocused(true)
      setWindowsState(prev => {
        const res = rebaseAtlasZStackWithInspector(prev, inspectorGeomRef.current.z, {
          focusInspector: true,
        })
        const nextZ = res.inspectorZ ?? prev.zCounter + 1
        setInspectorGeom(cur => {
          const topInset = Math.max(0, Math.round(vp.topInsetPx ?? 0))
          const minX = Math.max(74, vp.leftInsetPx)
          const maxW = Math.max(ATLAS_MIN_INSPECTOR_W, Math.round(vp.width - minX - 20))
          const maxH = Math.max(ATLAS_MIN_INSPECTOR_H, Math.round(vp.height - 110 - topInset))
          let nextGeom: AtlasWindowGeometry
          if (inspectorUserMovedRef.current) {
            const clamped = clampAnchorPreservingGeometry(cur, {}, vp, {
              minW: ATLAS_MIN_INSPECTOR_W,
              minH: ATLAS_MIN_INSPECTOR_H,
            })
            nextGeom = { ...clamped, z: nextZ }
          } else {
            // Smart non-overlapping placement: avoid covering left planet when room permits
            const w = clamp(desiredW, ATLAS_MIN_INSPECTOR_W, maxW)
            const h = clamp(desiredH, ATLAS_MIN_INSPECTOR_H, maxH)
            const openWins = res.state.windows.filter(win => !win.minimized)
            const rawX =
              openWins.length > 0
                ? Math.max(minX + 12, Math.round(vp.width * 0.5 - w * 0.5 - 36))
                : Math.round(vp.width - w - 28)
            const x = clamp(rawX, minX, Math.max(minX, vp.width - w - 18))
            const defaultMinY = 62 + topInset
            const y = clamp(Math.round(76 + topInset), defaultMinY, Math.max(defaultMinY, vp.height - h - 56))
            nextGeom = { x, y, w, h, z: nextZ }
          }
          inspectorGeomRef.current = nextGeom
          return nextGeom
        })
        return res.state
      })
    },
    [getViewportBounds],
  )

  const handleUpdateInspectorGeometry = useCallback(
    (next: Partial<Pick<AtlasWindowGeometry, 'x' | 'y' | 'w' | 'h'>>) => {
      inspectorUserMovedRef.current = true
      const vp = getViewportBounds()
      setInspectorGeom(prev => {
        const clamped = clampAnchorPreservingGeometry(prev, next, vp, {
          minW: ATLAS_MIN_INSPECTOR_W,
          minH: ATLAS_MIN_INSPECTOR_H,
        })
        inspectorGeomRef.current = clamped
        return clamped
      })
    },
    [getViewportBounds],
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
    (
      sysId: string,
      opts?: {
        readonly silent?: boolean
        readonly yaw?: number
        readonly pitch?: number
        readonly lensOverride?: AtlasLens
      },
    ) => {
      const effectiveLens = opts?.lensOverride ?? stateRef.current.lens
      const sys = getStarSystemById(stateRef.current.universe, effectiveLens, sysId)
      if (!sys) return
      setTier('system')
      setActiveSystemId(sys.id)
      setActivePlanetId(null)
      setActiveMoonId(null)
      setInspector(null)
      const isBh = Boolean(sys.isBlackHole)
      const sysCount = stateRef.current.universe.activeSessions.filter(
        s => getSessionSystemId(stateRef.current.universe, effectiveLens, s) === sys.id,
      ).length
      targetCamRef.current = {
        target: [sys.pos[0], sys.pos[1], sys.pos[2]],
        yaw: opts?.yaw ?? (isBh ? 0.40 : targetCamRef.current.yaw),
        pitch: opts?.pitch ?? (isBh ? 0.52 : 0.46),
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
      opts?: {
        readonly openWindow?: boolean
        readonly skipSpawnAnim?: boolean
        readonly yaw?: number
        readonly pitch?: number
      },
    ): boolean => {
      const s = sessionByIdMap.get(sessionId)
      if (!s) return false
      let cache = bodyPosCacheRef.current.get(sessionId)
      if (!cache) {
        assignSystemOrbits(
          stateRef.current.universe,
          stateRef.current.lens,
          bodyPosCacheRef.current,
          !firstAssignDoneRef.current,
          hudLabels.clusterName,
        )
        cache = bodyPosCacheRef.current.get(sessionId)
      }
      if (!cache) return false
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
        openInspectorAtSmartRect({ kind: 'archive', sessionId })
      } else if (opts?.openWindow !== false) {
        setInspector(null)
        setInspectorFocused(false)
        openWindow(sessionId, {
          alignRight: true,
          ...(opts?.skipSpawnAnim ? { skipSpawnAnim: true } : {}),
        })
      }

      const framed = computePlanetFramedTarget(
        [cache.x, cache.y, cache.z],
        yaw,
        pitch,
        dist,
        !isArchived && opts?.openWindow !== false,
      )
      targetCamRef.current = { target: framed, yaw, pitch, dist }
      return true
    },
    [sessionByIdMap, hudLabels.clusterName, triggerColdMoonHydration, openInspectorAtSmartRect, openWindow],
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

  // External bidirectional navigation commands (from Left Rail, Session Drawer & Minimize-to-Atlas)
  const lastNavSeqRef = useRef<number>(-1)
  useEffect(() => {
    if (!navigationCommand || navigationCommand.seq === lastNavSeqRef.current) return
    if (pendingNavRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingNavRafRef.current)
      pendingNavRafRef.current = null
    }
    const cmdSeq = navigationCommand.seq
    if (navigationCommand.kind === 'fly-galaxy') {
      lastNavSeqRef.current = cmdSeq
      flyToGalaxy(true)
    } else if (navigationCommand.kind === 'fly-blackhole') {
      lastNavSeqRef.current = cmdSeq
      flyToSystem(ATLAS_BLACKHOLE_ID)
    } else if (navigationCommand.kind === 'fly-system' && navigationCommand.targetId) {
      const tid = navigationCommand.targetId
      const targetExistsInPartner = getStarSystemById(universe, 'partner', tid) !== null
      if (
        tid === ATLAS_LOUNGE_SYSTEM_ID &&
        !effectiveCatalogReady.groupChatReady &&
        !targetExistsInPartner
      ) {
        // Hold Lounge fly-system pending until groupChatSnapshot finishes indexing & Lounge star appears
        return
      }
      lastNavSeqRef.current = cmdSeq
      if (lens !== 'partner') {
        setLens('partner')
        physicsRef.current.morphFlash = 1.0
      }
      // Schedule on next frame if lens switched so partnerMap is active; guard against stale seq/unmount
      if (typeof requestAnimationFrame === 'function') {
        pendingNavRafRef.current = requestAnimationFrame(() => {
          pendingNavRafRef.current = null
          if (!mountedRef.current || lastNavSeqRef.current !== cmdSeq) return
          flyToSystem(tid, { lensOverride: 'partner' })
        })
      } else {
        flyToSystem(tid, { lensOverride: 'partner' })
      }
    } else if (navigationCommand.kind === 'fly-planet' && navigationCommand.targetId) {
      const landed = flyToPlanet(navigationCommand.targetId, {
        openWindow: navigationCommand.openWindow !== false,
        ...(navigationCommand.skipSpawnAnim ? { skipSpawnAnim: true } : {}),
      })
      if (landed) {
        lastNavSeqRef.current = cmdSeq
      } else if (allCatalogsReady) {
        // Catalogs are authoritative and target session does not exist in Atlas; consume so it won't loop
        lastNavSeqRef.current = cmdSeq
      } else {
        // Keep pending until catalogs finish loading!
        return
      }
    } else {
      lastNavSeqRef.current = cmdSeq
    }
    requestRenderRef.current()
  }, [
    navigationCommand,
    lens,
    allCatalogsReady,
    effectiveCatalogReady.groupChatReady,
    universe,
    flyToGalaxy,
    flyToSystem,
    flyToPlanet,
  ])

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
    preDetachLayoutRef.current = null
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
      setWindowsState(prev => closeAtlasSessionTab(prev, sessionId))
      clearSessionAttachments(sessionId)
      if (stateRef.current.activePlanetId === sessionId) {
        setActivePlanetId(null)
        setTier('system')
        setInspector(null)
      }
      if (s) showToast(t('atlas.toast.archived', { title: s.title }))
    },
    [sessionByIdMap, onArchiveSession, clearSessionAttachments, showToast, t],
  )

  const handleRestoreArchived = useCallback(
    async (sessionId: string, options?: { readonly stayInCurrentSystem?: boolean }) => {
      const seq = ++restoreSeqRef.current
      const s = sessionByIdMap.get(sessionId)
      try {
        await onUnarchiveSession?.(sessionId)
      } catch {
        showToast(t('drawer.archived.actionFailed'))
        return
      }
      if (!mountedRef.current || restoreSeqRef.current !== seq) return
      setInspector(prev => (prev && prev.sessionId === sessionId ? null : prev))
      if (s) {
        const targetSysId = getSessionSystemId(
          stateRef.current.universe,
          stateRef.current.lens,
          { ...s, archived: false },
        )
        if (
          !options?.stayInCurrentSystem &&
          (stateRef.current.activePlanetId === sessionId ||
            stateRef.current.activeSystemId === ATLAS_BLACKHOLE_ID)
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

  const captureAtlasExpandHint = useCallback(
    (session: AtlasSessionNode | undefined, fallbackRect?: AtlasZoomRect): AtlasFocusTransitionHint => {
      // Flush latest window layout synchronously so an immediate Shrink back lands on the exact rect.
      saveAtlasPreferences(latestPrefsRef.current)
      let backdropDataUrl: string | null = null
      if (
        captureBackdropOnExpand &&
        !stateRef.current.reducedMotion &&
        rendererRef.current &&
        lastGlInputRef.current
      ) {
        backdropDataUrl = rendererRef.current.captureDataUrl(lastGlInputRef.current)
      }
      return {
        ...(fallbackRect ? { sourceRect: fallbackRect } : {}),
        ...(backdropDataUrl ? { backdropDataUrl } : {}),
        ...(session?.title ? { title: session.title } : {}),
        ...(session?.partnerColor ? { accentColor: session.partnerColor } : {}),
      }
    },
    [captureBackdropOnExpand],
  )

  const handleMaximizeFocusWithZoom = useCallback(
    (sid: string, isGroup: boolean, win: AtlasFloatingWindowState, domRect?: AtlasZoomRect) => {
      const stageRect = stageRef.current?.getBoundingClientRect()
      const sourceRect =
        domRect && domRect.width > 10 && domRect.height > 10
          ? domRect
          : atlasWindowGeometryToZoomRect(win, {
              left: stageRect?.left ?? 0,
              top: stageRect?.top ?? 0,
            })
      const session = sessionByIdMap.get(sid)
      onOpenSessionFocus?.(sid, isGroup, captureAtlasExpandHint(session, sourceRect))
    },
    [sessionByIdMap, onOpenSessionFocus, captureAtlasExpandHint],
  )

  const windowsByIdRef = useRef<ReadonlyMap<string, AtlasFloatingWindowState>>(new Map())
  const windowsBySessionRef = useRef<ReadonlyMap<string, AtlasFloatingWindowState>>(new Map())
  const windowMaps = useMemo(() => {
    const byId = new Map<string, AtlasFloatingWindowState>()
    const bySession = new Map<string, AtlasFloatingWindowState>()
    for (const w of windowsState.windows) {
      byId.set(getAtlasWindowId(w), w)
      for (const sid of getAtlasWindowTabs(w)) {
        bySession.set(sid, w)
      }
    }
    return { byId, bySession }
  }, [windowsState.windows])
  windowsByIdRef.current = windowMaps.byId
  windowsBySessionRef.current = windowMaps.bySession

  // Stable floating-window callbacks so `memo(ApsisAtlasFloatingWindow)` skips full chat re-renders on zoom tier transitions
  const handleFocusWindow = useCallback(
    (windowId: string) => {
      preDetachLayoutRef.current = null
      setInspectorFocused(false)
      setWindowsState(prev =>
        syncWindowMutationWithInspectorZ(prev, focusAtlasWindow(prev, windowId)),
      )
    },
    [syncWindowMutationWithInspectorZ],
  )

  const handleSelectWindowTab = useCallback(
    (windowId: string, sessionId: string) => {
      preDetachLayoutRef.current = null
      setInspectorFocused(false)
      setWindowsState(prev =>
        syncWindowMutationWithInspectorZ(prev, activateAtlasWindowTab(prev, windowId, sessionId)),
      )
    },
    [syncWindowMutationWithInspectorZ],
  )

  const handleCloseWindowTab = useCallback(
    (windowId: string, sessionId: string) => {
      preDetachLayoutRef.current = null
      setWindowsState(prev => closeAtlasWindowTab(prev, windowId, sessionId))
      clearSessionAttachments(sessionId)
    },
    [clearSessionAttachments],
  )

  const handleReorderWindowTab = useCallback(
    (windowId: string, sessionId: string, targetIndex: number) => {
      setWindowsState(prev => reorderAtlasWindowTab(prev, windowId, sessionId, targetIndex))
    },
    [],
  )

  const handleDetachWindowTab = useCallback(
    (
      sourceWindowId: string,
      sessionId: string,
      dropPoint: { readonly clientX: number; readonly clientY: number },
    ): AtlasDetachedWindowSpawn | null => {
      const viewport = getViewportBounds()
      const stageRect = stageRef.current?.getBoundingClientRect()
      const targetX = dropPoint.clientX - (stageRect?.left ?? 0) - 88
      const targetY = dropPoint.clientY - (stageRect?.top ?? 0) - 18
      const prevSnapshot = windowsStateRef.current
      const prevInspectorZ = inspectorGeomRef.current.z
      const res = detachAtlasWindowTab(
        prevSnapshot,
        sourceWindowId,
        sessionId,
        { x: targetX, y: targetY },
        viewport,
      )
      if (!res.newWindowId) return null
      preDetachLayoutRef.current = {
        detachedWindowId: res.newWindowId,
        state: prevSnapshot,
        inspectorZ: prevInspectorZ,
      }
      setInspectorFocused(false)
      const nextState = syncWindowMutationWithInspectorZ(prevSnapshot, res.state)
      windowsStateRef.current = nextState
      setWindowsState(nextState)
      if (res.autoMinimizedId !== null) {
        showToast(t('atlas.toast.softCapMinimized', { max: ATLAS_MAX_OPEN_WINDOWS }))
      }
      const created = nextState.windows.find(w => getAtlasWindowId(w) === res.newWindowId)
      return created ? { windowId: res.newWindowId, x: created.x, y: created.y } : null
    },
    [getViewportBounds, syncWindowMutationWithInspectorZ, showToast, t],
  )

  const handleCancelDetachedTab = useCallback((detachedWindowId: string) => {
    const saved = preDetachLayoutRef.current
    if (!saved || saved.detachedWindowId !== detachedWindowId) return
    preDetachLayoutRef.current = null
    windowsStateRef.current = saved.state
    setWindowsState(saved.state)
    if (inspectorGeomRef.current.z !== saved.inspectorZ) {
      inspectorGeomRef.current = { ...inspectorGeomRef.current, z: saved.inspectorZ }
      setInspectorGeom(g => (g.z === saved.inspectorZ ? g : { ...g, z: saved.inspectorZ }))
    }
  }, [])

  const handleMergeWindowTab = useCallback(
    (
      sourceWindowId: string,
      sessionId: string,
      targetWindowId: string,
      insertIndex?: number,
    ) => {
      preDetachLayoutRef.current = null
      setInspectorFocused(false)
      setWindowsState(prev =>
        syncWindowMutationWithInspectorZ(
          prev,
          mergeAtlasWindowTab(prev, sourceWindowId, sessionId, targetWindowId, insertIndex),
        ),
      )
    },
    [syncWindowMutationWithInspectorZ],
  )

  const handleMergeWindowAllTabs = useCallback(
    (
      sourceWindowId: string,
      targetWindowId: string,
      insertIndex?: number,
    ) => {
      preDetachLayoutRef.current = null
      setInspectorFocused(false)
      setWindowsState(prev =>
        syncWindowMutationWithInspectorZ(
          prev,
          mergeAtlasWindowAllTabs(prev, sourceWindowId, targetWindowId, insertIndex),
        ),
      )
    },
    [syncWindowMutationWithInspectorZ],
  )

  const handleUpdateWindowGeometry = useCallback(
    (windowId: string, nextRect: Partial<Pick<AtlasFloatingWindowState, 'x' | 'y' | 'w' | 'h'>>) => {
      preDetachLayoutRef.current = null
      setWindowsState(prev => updateAtlasWindowGeometry(prev, windowId, nextRect, getViewportBounds()))
    },
    [getViewportBounds],
  )

  const handleLocateWindowPlanet = useCallback(
    (sid: string) => {
      flyToPlanet(sid, { openWindow: false })
      showToast(t('atlas.toast.locatedPlanet'))
    },
    [flyToPlanet, showToast, t],
  )

  const handleMaximizeWindowFocus = useCallback(
    (sid: string, isGroup: boolean, domRect?: AtlasZoomRect) => {
      const win = windowsBySessionRef.current.get(sid) ?? windowsByIdRef.current.get(sid)
      if (!win) {
        const session = sessionByIdMap.get(sid)
        onOpenSessionFocus?.(sid, isGroup, captureAtlasExpandHint(session, domRect))
        return
      }
      handleMaximizeFocusWithZoom(sid, isGroup, win, domRect)
    },
    [sessionByIdMap, onOpenSessionFocus, captureAtlasExpandHint, handleMaximizeFocusWithZoom],
  )

  const handleMinimizeWindow = useCallback((windowId: string) => {
    preDetachLayoutRef.current = null
    setWindowsState(prev => minimizeAtlasWindow(prev, windowId))
  }, [])

  const handleCloseWindow = useCallback(
    (windowId: string) => {
      preDetachLayoutRef.current = null
      const closingWin = windowsByIdRef.current.get(windowId)
      const tabIds = closingWin ? getAtlasWindowTabs(closingWin) : [windowId]
      setWindowsState(prev => closeAtlasWindow(prev, windowId))
      for (const sid of tabIds) {
        clearSessionAttachments(sid)
      }
    },
    [clearSessionAttachments],
  )
  const handleSelectMoon = useCallback(
    (moon: AtlasMoonItem, session: AtlasSessionNode) => {
      setActiveMoonId(moon.id)
      openInspectorAtSmartRect({
        kind: moon.isCluster ? 'cluster' : 'moon',
        sessionId: session.id,
        moon,
      })
    },
    [openInspectorAtSmartRect],
  )

  const handleInspectorBackToCluster = useCallback(
    (clusterMoon: AtlasMoonItem, session: AtlasSessionNode) => {
      setActiveMoonId(clusterMoon.id)
      openInspectorAtSmartRect({
        kind: 'cluster',
        sessionId: session.id,
        moon: clusterMoon,
      })
    },
    [openInspectorAtSmartRect],
  )

  const handleInspectorSelectClusterItem = useCallback(
    (moon: AtlasMoonItem, session: AtlasSessionNode, parentCluster?: AtlasMoonItem) => {
      setActiveMoonId(moon.id)
      openInspectorAtSmartRect({
        kind: 'moon',
        sessionId: session.id,
        moon,
        ...(parentCluster ? { fromCluster: parentCluster } : {}),
      })
    },
    [openInspectorAtSmartRect],
  )

  const handleInspectorOpenSessionWindow = useCallback(
    (sid: string) => {
      const s = sessionByIdMap.get(sid)
      if (!s || s.archived) return
      openWindow(sid, { alignRight: true })
    },
    [sessionByIdMap, openWindow],
  )

  const handleInspectorOpenArtifactInFocus = useMemo(
    () =>
      onOpenArtifactInFocus
        ? (sid: string, moon: AtlasMoonItem, domRect?: AtlasZoomRect) => {
            const s = sessionByIdMap.get(sid)
            if (!s || s.archived) return
            const stageRect = stageRef.current?.getBoundingClientRect()
            const sourceRect =
              domRect && domRect.width > 10 && domRect.height > 10
                ? domRect
                : atlasWindowGeometryToZoomRect(inspectorGeomRef.current, {
                    left: stageRect?.left ?? 0,
                    top: stageRect?.top ?? 0,
                  })
            onOpenArtifactInFocus(sid, moon, captureAtlasExpandHint(s, sourceRect))
          }
        : undefined,
    [onOpenArtifactInFocus, sessionByIdMap, captureAtlasExpandHint],
  )

  const handleInspectorRequestDeleteSession = useCallback(
    (s: AtlasSessionNode) => {
      setInspector(null)
      setInspectorFocused(false)
      openDeleteTarget(s)
    },
    [openDeleteTarget],
  )

  const handleInspectorClose = useCallback(() => {
    setInspector(null)
    setInspectorFocused(false)
    setActiveMoonId(null)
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
    let cachedThemeRev = -1
    let cachedWarmRgb = ATLAS_CHROME_RGB.warmGold
    let cachedBaseRgb: readonly [number, number, number] = [0.18, 0.204, 0.251]
    let lastOrbitCount = 0
    let lastOrbitKey = ''
    let lastOrbitCam = new Float64Array(13)
    let hasLastOrbit = false
    let hasRenderedOnce = false
    let lastRenderedW = 0
    let lastRenderedH = 0

    const tick = (now: number): void => {
      rafId = null
      if (disposed || !pageVisibleRef.current || stateRef.current.activityMode === 'hibernated') {
        return
      }

      const st = stateRef.current
      const phys = physicsRef.current

      // Read cached stage dimensions (updated via ResizeObserver) to avoid per-frame layout reflow
      const cachedSz = stageSizeRef.current
      const w = Math.max(
        1,
        Math.round(
          cachedSz?.width || stageRef.current?.clientWidth || window.innerWidth || 1360,
        ),
      )
      const h = Math.max(
        1,
        Math.round(
          cachedSz?.height || stageRef.current?.clientHeight || window.innerHeight || 860,
        ),
      )

      // Freeze the already-composited 3D cosmos frame while floating windows drag, resize, or
      // FLIP-tile so 100% of GPU bandwidth serves crystal-glass backdrop-filter compositing.
      if (
        hasRenderedOnce &&
        st.anyWindowInteracting &&
        !pointerDownRef.current &&
        !draggingPlanetRef.current &&
        !planetSnapBackRef.current &&
        cachedThemeId === st.themeId &&
        cachedThemeRev === st.themeRev &&
        w === lastRenderedW &&
        h === lastRenderedH
      ) {
        phys.lastFrameMs = now
        return
      }

      let dt = 0
      if (!st.reducedMotion) {
        dt = Math.min(0.05, Math.max(0.001, (now - (phys.lastFrameMs || now)) / 1000))
        phys.lastFrameMs = now
        phys.timeSec += dt
      } else {
        phys.lastFrameMs = now
      }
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
        activeSystemId: st.activeSystemId,
        activePlanetId: st.activePlanetId,
        hasOpenWindow: st.hasOpenWindow,
        hoveredKind: hoveredRef.current?.kind ?? null,
        inspectingMoon: st.inspector?.kind === 'moon',
        draggingPlanet: draggingPlanetRef.current,
        planetSnapBack: planetSnapBackRef.current,
        pointerActive: pointerDownRef.current !== null,
        cam: camRef.current,
        targetCam: targetCamRef.current,
        state: phys,
      })
      camBasisRef.current = camBasis

      // Advance released planet or star damped spring return / archive capture plunge
      if (planetSnapBackRef.current) {
        const snap = planetSnapBackRef.current
        if (isStarDragKind(snap.dragKind)) {
          const sys = getStarSystemById(st.universe, st.lens, snap.id)
          if (!sys) {
            planetSnapBackRef.current = null
          } else {
            const homePr = project3D(sys.pos, camBasis, w, h)
            planetSnapBackRef.current = stepPlanetSnapBack({
              snap,
              dt,
              targetX: homePr.visible ? homePr.x : snap.x,
              targetY: homePr.visible ? homePr.y : snap.y,
              reducedMotion: st.reducedMotion,
            })
          }
        } else {
          const body = bodyPosCacheRef.current.get(snap.id)
          if (!body) {
            planetSnapBackRef.current = null
          } else {
            const homePr = project3D([body.x, body.y, body.z], camBasis, w, h)
            planetSnapBackRef.current = stepPlanetSnapBack({
              snap,
              dt,
              targetX: homePr.visible ? homePr.x : snap.x,
              targetY: homePr.visible ? homePr.y : snap.y,
              reducedMotion: st.reducedMotion,
            })
          }
        }
      }

      if (cachedThemeId !== st.themeId || cachedThemeRev !== st.themeRev) {
        cachedThemeId = st.themeId
        cachedThemeRev = st.themeRev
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
      const canvasTheme = readLiveAtlasCanvasTheme(stageRef.current)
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
        searchIndex: st.searchIndex,
        kuiperDepth: st.kuiperDepth,
        starStyle: st.starStyle,
        timeSec: phys.timeSec,
        moonClock: phys.moonClock,
        warmRgb,
        reducedMotion: st.reducedMotion,
        draggingPlanet: draggingPlanetRef.current,
        planetSnapBack: planetSnapBackRef.current,
        portalReveal: phys.portalReveal,
        portalPull: phys.portalPull,
        portalDanger: phys.portalDanger,
      })
      const bhPxRNow = plan.sysPxRadiusMap.get(ATLAS_BLACKHOLE_ID)
      if (bhPxRNow !== undefined) {
        lastBhPxRRef.current = bhPxRNow
      }

      // Sync corner portal HUD state with live drag pull state as grab offsets decay or camera eases.
      const liveDrag = draggingPlanetRef.current
      if (liveDrag) {
        const dragKind = liveDrag.dragKind ?? 'planet'
        const isProt = Boolean(liveDrag.protectedFromDelete)
        if (!liveDrag.useCentralBh) {
          const portalPull: 'none' | 'horizon' | 'singularity' =
            liveDrag.pullState === 'singularity'
              ? 'singularity'
              : liveDrag.pullState === 'horizon'
                ? 'horizon'
                : 'none'
          setPortalState(prev =>
            prev.visible &&
            prev.pull === portalPull &&
            prev.dragKind === dragKind &&
            Boolean(prev.protectedFromDelete) === isProt
              ? prev
              : {
                  visible: true,
                  pull: portalPull,
                  dragKind,
                  protectedFromDelete: isProt,
                },
          )
        } else {
          setPortalState(prev =>
            prev.visible
              ? {
                  visible: false,
                  pull: 'none',
                  dragKind,
                  protectedFromDelete: isProt,
                }
              : prev,
          )
        }
      }

      let orbitSegBuf = orbitSegmentsBufRef.current
      if (!orbitSegBuf) {
        orbitSegBuf = new Float32Array(ATLAS_MAX_ORBIT_SEGMENTS * ATLAS_ORBIT_SEGMENT_STRIDE)
        orbitSegmentsBufRef.current = orbitSegBuf
      }

      // Skip recomputing & re-uploading orbital segments on stationary frames (e.g. hover brake or settled planet window)
      const focusBody = st.activePlanetId ? bodyPosCacheRef.current.get(st.activePlanetId) : undefined
      const focusMoonsLen = focusBody?.moons.length ?? 0
      const focusFirstMoonId = focusMoonsLen > 0 ? focusBody!.moons[0]!.id : ''
      const hoveredKey = hitIdentityKey(hoveredRef.current)
      const orbitStateKey = `${w}x${h}|${st.tier}|${st.lens}|${st.activeSystemId ?? ''}|${st.activePlanetId ?? ''}|${hoveredKey}|${st.themeId}|${st.themeRev}|${focusMoonsLen}|${focusFirstMoonId}|${plan.activeMoonsProj.length}`
      const focusX = focusBody?.x ?? 0
      const focusY = focusBody?.y ?? 0
      const focusZ = focusBody?.z ?? 0
      const orbitGeomStable =
        hasLastOrbit &&
        lastOrbitKey === orbitStateKey &&
        Math.abs(lastOrbitCam[0]! - camBasis.camPos[0]) < 1e-5 &&
        Math.abs(lastOrbitCam[1]! - camBasis.camPos[1]) < 1e-5 &&
        Math.abs(lastOrbitCam[2]! - camBasis.camPos[2]) < 1e-5 &&
        Math.abs(lastOrbitCam[3]! - camBasis.camFwd[0]) < 1e-6 &&
        Math.abs(lastOrbitCam[4]! - camBasis.camFwd[1]) < 1e-6 &&
        Math.abs(lastOrbitCam[5]! - camBasis.camFwd[2]) < 1e-6 &&
        Math.abs(lastOrbitCam[6]! - camBasis.camRight[0]) < 1e-6 &&
        Math.abs(lastOrbitCam[7]! - camBasis.camRight[1]) < 1e-6 &&
        Math.abs(lastOrbitCam[8]! - camBasis.camRight[2]) < 1e-6 &&
        Math.abs(lastOrbitCam[9]! - camRef.current.dist) < 1e-4 &&
        Math.abs(lastOrbitCam[10]! - focusX) < 1e-5 &&
        Math.abs(lastOrbitCam[11]! - focusY) < 1e-5 &&
        Math.abs(lastOrbitCam[12]! - focusZ) < 1e-5

      let orbitSegmentCount = lastOrbitCount
      let orbitSegmentsDirty = false
      if (!orbitGeomStable) {
        orbitSegmentCount = buildAtlasOrbitSegments(
          {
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
            warmRgb,
            chromePalette: canvasTheme.chrome,
          },
          orbitSegBuf,
        )
        lastOrbitCount = orbitSegmentCount
        lastOrbitKey = orbitStateKey
        lastOrbitCam[0] = camBasis.camPos[0]
        lastOrbitCam[1] = camBasis.camPos[1]
        lastOrbitCam[2] = camBasis.camPos[2]
        lastOrbitCam[3] = camBasis.camFwd[0]
        lastOrbitCam[4] = camBasis.camFwd[1]
        lastOrbitCam[5] = camBasis.camFwd[2]
        lastOrbitCam[6] = camBasis.camRight[0]
        lastOrbitCam[7] = camBasis.camRight[1]
        lastOrbitCam[8] = camBasis.camRight[2]
        lastOrbitCam[9] = camRef.current.dist
        lastOrbitCam[10] = focusX
        lastOrbitCam[11] = focusY
        lastOrbitCam[12] = focusZ
        hasLastOrbit = true
        orbitSegmentsDirty = true
      }

      const glInput: AtlasWebGLFrameInput = {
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
        orbitSegments: orbitSegBuf,
        orbitSegmentCount,
        orbitSegmentsDirty,
      }
      lastGlInputRef.current = glInput
      const glDrawn = renderer.render(glInput)
      hasRenderedOnce = true
      lastRenderedW = w
      lastRenderedH = h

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
          skipOrbitRings: glDrawn && renderer.hasOrbitPass(),
          orbitSegments: orbitSegBuf,
          orbitSegmentCount,
          reducedMotion: st.reducedMotion,
          starStyle: st.starStyle,
          chromePalette: canvasTheme.chrome,
          fontSans: canvasTheme.fontSans,
          fontMono: canvasTheme.fontMono,
          leftSafePx: st.drawerPinned ? 364 : 72,
        })
      }

      hitTargetsRef.current = plan.hitTargets

      // Update distance telemetry via ref (throttled ~12 Hz during active zoom to avoid per-frame
      // DOM style/paint/backdrop-filter invalidation; flushed immediately on settle or tier switch).
      if (zoomReadoutRef.current) {
        const d = camRef.current.dist
        const distSettled = Math.abs(d - targetCamRef.current.dist) <= 0.04
        const tierChanged = lastZoomTierRef.current !== st.tier
        if (
          st.reducedMotion ||
          distSettled ||
          tierChanged ||
          now - lastZoomWriteMsRef.current >= 80
        ) {
          const nextZoomText =
            st.tier === 'galaxy'
              ? `${Math.round(d)} ly`
              : st.tier === 'system'
                ? `${d.toFixed(1)} AU`
                : `${d.toFixed(1)} Gm`
          if (lastZoomTextRef.current !== nextZoomText) {
            lastZoomTextRef.current = nextZoomText
            // Mutate the existing Text node's `.data` (`characterData`) instead of reassigning
            // `textContent` (`childList`), avoiding unnecessary shell-wide MutationObserver wakeups.
            const readoutEl = zoomReadoutRef.current
            const firstNode = readoutEl.firstChild
            if (firstNode && firstNode.nodeType === 3) {
              ;(firstNode as Text).data = nextZoomText
            } else {
              readoutEl.textContent = nextZoomText
            }
            lastZoomWriteMsRef.current = now
          }
          lastZoomTierRef.current = st.tier
        }
      }

      // In reduced-motion mode, stay strictly on-demand (zero idle loop)
      if (
        !st.reducedMotion &&
        pageVisibleRef.current &&
        st.activityMode !== 'hibernated' &&
        !disposed
      ) {
        scheduleFrame()
      }
    }

    const scheduleFrame = (): void => {
      if (
        disposed ||
        !pageVisibleRef.current ||
        stateRef.current.activityMode === 'hibernated' ||
        rafId !== null ||
        typeof requestAnimationFrame !== 'function'
      ) {
        return
      }
      rafId = requestAnimationFrame(tick)
    }
    requestRenderRef.current = scheduleFrame
    cancelFrameRef.current = cancelFrame

    const renderer = createAtlasCosmosRenderer(glCanvas, {
      onContextStateChange: () => {
        setWebglReady(renderer.isWebGLReady())
        scheduleFrame()
      },
    })
    rendererRef.current = renderer
    setWebglReady(renderer.isWebGLReady())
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

    const syncStageSize = (): void => {
      canvasRectRef.current = null
      const el = stageRef.current
      if (!el) return
      const lw = el.clientWidth || el.offsetWidth
      const lh = el.clientHeight || el.offsetHeight
      if (lw > 0 && lh > 0) {
        stageSizeRef.current = { width: Math.round(lw), height: Math.round(lh) }
        return
      }
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        stageSizeRef.current = { width: Math.round(rect.width), height: Math.round(rect.height) }
      }
    }
    syncStageSize()
    const invalidateCanvasRect = (): void => {
      canvasRectRef.current = null
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', invalidateCanvasRect)
    }

    syncAndRenderNowRef.current = () => {
      if (disposed || !pageVisibleRef.current || stateRef.current.activityMode === 'hibernated') {
        return
      }
      syncStageSize()
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
      physicsRef.current.lastFrameMs = now
      cancelFrame()
      tick(now)
    }

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined' && stageRef.current) {
      resizeObserver = new ResizeObserver(entries => {
        canvasRectRef.current = null
        const entry = entries[0]
        if (entry && entry.contentRect.width > 0 && entry.contentRect.height > 0) {
          stageSizeRef.current = {
            width: Math.round(entry.contentRect.width),
            height: Math.round(entry.contentRect.height),
          }
        } else {
          syncStageSize()
        }
        if (stateRef.current.activityMode !== 'hibernated') {
          scheduleFrame()
        }
      })
      resizeObserver.observe(stageRef.current)
    }

    if (stateRef.current.activityMode !== 'hibernated') {
      scheduleFrame()
    }

    return () => {
      disposed = true
      requestRenderRef.current = () => {}
      cancelFrameRef.current = () => {}
      syncAndRenderNowRef.current = () => {}
      document.removeEventListener('visibilitychange', onVisChange)
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', invalidateCanvasRect)
      }
      resizeObserver?.disconnect()
      cancelFrame()
      renderer.dispose()
      rendererRef.current = null
    }
  }, [])

  // Keep-alive lifecycle transitions: strict 0fps hibernate when hidden & synchronous frame-0 wake on return
  const prevActivityModeRef = useRef<AtlasActivityMode>(activityMode)
  useIsomorphicLayoutEffect(() => {
    const prev = prevActivityModeRef.current
    prevActivityModeRef.current = activityMode
    if (prev === activityMode) return

    if (prev === 'active') {
      saveAtlasPreferences(latestPrefsRef.current)
      hoveredRef.current = null
      pointerDownRef.current = null
      draggingPlanetRef.current = null
      planetSnapBackRef.current = null
      physicsRef.current.portalReveal = 0
      physicsRef.current.portalPull = 0
      physicsRef.current.portalDanger = 0
      setTooltipHit(null)
      setWinMgrOpen(false)
      setTabDragPreview(null)
      setPortalState({ visible: false, pull: 'none', dragKind: 'planet' })
      setCursorModeIfChanged('default')
    }

    if (activityMode === 'hibernated') {
      cancelFrameRef.current()
    } else if (prev === 'hibernated') {
      syncAndRenderNowRef.current()
    } else {
      requestRenderRef.current()
    }
  }, [activityMode, setCursorModeIfChanged])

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
    starStyle,
    reducedMotion,
    themeId,
    themeRev,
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
      if (!Number.isFinite(event.deltaY) || event.deltaY === 0) return
      const direction: 'in' | 'out' = event.deltaY > 0 ? 'out' : 'in'
      const deltaPx =
        event.deltaMode === 1
          ? event.deltaY * 32
          : event.deltaMode === 2
            ? event.deltaY * 320
            : event.deltaY
      const factor = Math.exp(clamp(deltaPx, -240, 240) * 0.00113)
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

  // ── Global Keyboard Shortcuts inside Atlas (`/`, `Alt+T`, `R`/`0`, `Escape`) ──
  useEffect(() => {
    if (activityMode !== 'active') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
        return
      }
      // Suspend Star Atlas background shortcuts whenever an active modal dialog is open
      if (typeof document !== 'undefined') {
        const modals =
          typeof document.querySelectorAll === 'function'
            ? Array.from(document.querySelectorAll('[aria-modal="true"]'))
            : typeof document.documentElement?.querySelectorAll === 'function'
              ? Array.from(document.documentElement.querySelectorAll('[aria-modal="true"]'))
              : document.querySelector?.('[aria-modal="true"]')
                ? [document.querySelector('[aria-modal="true"]')!]
                : []
        const hasVisibleModal = modals.some(el => {
          const htmlEl = el as HTMLElement
          return !(
            typeof htmlEl.closest === 'function' &&
            htmlEl.closest('[inert], [hidden], [aria-hidden="true"]')
          )
        })
        if (hasVisibleModal) {
          return
        }
      }
      const target = event.target as HTMLElement | null
      const tagName = target?.tagName?.toUpperCase() ?? ''
      const inEditable =
        target !== null &&
        (tagName === 'INPUT' ||
          tagName === 'TEXTAREA' ||
          tagName === 'SELECT' ||
          Boolean(target.isContentEditable) ||
          (typeof target.closest === 'function' &&
            Boolean(target.closest('[contenteditable="true"], [contenteditable=""]'))))
      if (inEditable) {
        if (event.key === 'Escape') target.blur()
        return
      }
      if (
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        (event.key === 't' || event.key === 'T' || event.code === 'KeyT')
      ) {
        event.preventDefault()
        handleToggleTile()
        return
      }
      const hasModifier = Boolean(event.ctrlKey || event.metaKey || event.altKey)
      if (!hasModifier && event.key === '/') {
        event.preventDefault()
        searchInputRef.current?.focus()
      } else if (!hasModifier && (event.key === 'r' || event.key === 'R' || event.key === '0')) {
        event.preventDefault()
        flyToGalaxy()
      } else if (event.key === 'Escape') {
        if (deleteTarget) {
          // ApsisAtlasDeleteModal owns Escape (including blocking Escape while deleting)
          return
        }
        if (
          floatingWindowInteractingRef.current ||
          inspectorInteractingRef.current ||
          stateRef.current.anyWindowInteracting
        ) {
          // Active floating window / inspector drag or resize owns Escape cancellation
          return
        }
        if (winMgrOpen) {
          event.preventDefault()
          setWinMgrOpen(false)
        } else if (stateRef.current.inspector) {
          event.preventDefault()
          handleInspectorClose()
        } else {
          stepBackTier()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    activityMode,
    deleteTarget,
    winMgrOpen,
    handleToggleTile,
    handleInspectorClose,
    flyToGalaxy,
    stepBackTier,
  ])

  // Invalidate cached canvas rect whenever layout-shifting shell props change
  useEffect(() => {
    canvasRectRef.current = null
  }, [drawerPinned, activityMode])

  const readCanvasRect = useCallback((canvas: HTMLCanvasElement, forceFresh = false) => {
    if (!forceFresh && canvasRectRef.current && canvasRectRef.current.width > 0) {
      return canvasRectRef.current
    }
    const r = canvas.getBoundingClientRect()
    const cached = { left: r.left, top: r.top, width: r.width, height: r.height }
    if (cached.width > 0 && cached.height > 0) {
      canvasRectRef.current = cached
    }
    return cached
  }, [])

  // ── Pointer Gesture Handlers on 2D HUD Canvas ──
  const handleCanvasPointerDown = useCallback((event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (pointerDownRef.current !== null) return
    setWinMgrOpen(false)
    const canvas = hudCanvasRef.current
    if (!canvas) return
    const rect = readCanvasRect(canvas, true)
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
      const starDragMeta = resolveDraggableStarHit(
        hit,
        stateRef.current.lens,
        resolvedDefaultAgentId,
      )
      const canDragStar =
        starDragMeta !== null &&
        ((starDragMeta.dragKind === 'workspace-star' &&
          Boolean(onArchiveWorkspaceSessions || onRequestDeleteWorkspace)) ||
          (starDragMeta.dragKind === 'partner-star' &&
            Boolean(onArchivePartnerSessions || onRequestDeletePartner)) ||
          (starDragMeta.dragKind === 'lounge-star' && Boolean(onArchiveLoungeRooms)))
      const nextMode: PointerDragState['mode'] =
        hit && hit.kind === 'planet' && stateRef.current.tier !== 'galaxy'
          ? 'maybe-planet-drag'
          : canDragStar
            ? 'maybe-star-drag'
            : 'orbit'
      pointerDownRef.current = {
        btn: 0,
        x: sx,
        y: sy,
        moved: false,
        mode: nextMode,
        hit,
        startYaw: targetCamRef.current.yaw,
        startPitch: targetCamRef.current.pitch,
        startTarget: [...targetCamRef.current.target],
        pointerId: event.pointerId,
      }
      requestRenderRef.current()
    }
  }, [
    readCanvasRect,
    resolvedDefaultAgentId,
    onArchiveWorkspaceSessions,
    onRequestDeleteWorkspace,
    onArchivePartnerSessions,
    onArchiveLoungeRooms,
    onRequestDeletePartner,
  ])

  const handleCanvasPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      const canvas = hudCanvasRef.current
      if (!canvas) return
      const rect = readCanvasRect(canvas, false)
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
        setCursorModeIfChanged(hit ? 'hover' : 'default')
        const prevKey = hitIdentityKey(prevHit)
        const nextKey = hitIdentityKey(hit)
        if (hit && !draggingPlanetRef.current) {
          if (prevKey !== nextKey) {
            topInsetPxRef.current = readAtlasTopInsetPx(stageRef.current)
          }
          const minLeft = stateRef.current.drawerPinned ? 372 : 80
          const minTop = topInsetPxRef.current + 60
          const left = Math.round(clamp(sx + 18, minLeft, Math.max(minLeft, rect.width - 276)))
          const top = Math.round(clamp(sy - 28, minTop, Math.max(minTop, rect.height - 148)))
          tooltipPosRef.current = { x: left, y: top }
          if (tooltipElRef.current) {
            tooltipElRef.current.style.transform = `translate3d(${left}px, ${top}px, 0)`
          }
          if (prevKey !== nextKey) {
            setTooltipHit(hit)
          }
        } else if (prevKey !== '') {
          setTooltipHit(prev => (prev === null ? prev : null))
        }
        if (prevKey !== nextKey) {
          requestRenderRef.current()
        }
        return
      }

      const dx = sx - pd.x
      const dy = sy - pd.y
      if (!pd.moved && Math.hypot(dx, dy) > 5) {
        pd.moved = true
        setTooltipHit(prev => (prev === null ? prev : null))
        if (pd.mode === 'maybe-planet-drag' && pd.hit && pd.hit.kind === 'planet') {
          pd.mode = 'drag-planet'
          planetSnapBackRef.current = null
          draggingPlanetRef.current = {
            id: pd.hit.id,
            isArchived: pd.hit.isArchived,
            dragKind: 'planet',
            useCentralBh: stateRef.current.activeSystemId === ATLAS_BLACKHOLE_ID,
            screenX: sx,
            screenY: sy,
            offsetX: pd.hit.x - pd.x,
            offsetY: pd.hit.y - pd.y,
            pullState: 'none',
          }
          setCursorModeIfChanged('drag')
          if (stateRef.current.activeSystemId !== ATLAS_BLACKHOLE_ID) {
            setPortalState({ visible: true, pull: 'none', dragKind: 'planet' })
          }
        } else if (pd.mode === 'maybe-star-drag' && pd.hit && pd.hit.kind === 'system') {
          const starMeta = resolveDraggableStarHit(
            pd.hit,
            stateRef.current.lens,
            resolvedDefaultAgentId,
          )
          const resolvedKind: AtlasDragKind = starMeta?.dragKind ?? 'workspace-star'
          const protectedFromDelete = Boolean(starMeta?.protectedFromDelete)
          pd.mode = 'drag-star'
          planetSnapBackRef.current = null
          const bhPr = project3D(
            stateRef.current.universe.blackHoleSystem.pos,
            camBasisRef.current,
            rect.width,
            rect.height,
          )
          const useCentralBh =
            stateRef.current.activeSystemId === null &&
            isCentralBlackHoleInteractive(bhPr, rect.width, rect.height, lastBhPxRRef.current)
          draggingPlanetRef.current = {
            id: pd.hit.id,
            isArchived: false,
            dragKind: resolvedKind,
            ...(protectedFromDelete ? { protectedFromDelete: true } : {}),
            useCentralBh,
            screenX: sx,
            screenY: sy,
            offsetX: pd.hit.x - pd.x,
            offsetY: pd.hit.y - pd.y,
            pullState: 'none',
          }
          setCursorModeIfChanged('drag')
          if (!useCentralBh) {
            setPortalState({
              visible: true,
              pull: 'none',
              dragKind: resolvedKind,
              protectedFromDelete,
            })
          }
        } else if (pd.mode === 'orbit') {
          setCursorModeIfChanged('orbit')
        } else if (pd.mode === 'pan') {
          setCursorModeIfChanged('pan')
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
      } else if (
        (pd.mode === 'drag-planet' || pd.mode === 'drag-star') &&
        draggingPlanetRef.current
      ) {
        const dp = draggingPlanetRef.current
        const dragKind = dp.dragKind ?? 'planet'
        dp.screenX = sx
        dp.screenY = sy
        const dragX = sx + (dp.offsetX ?? 0)
        const dragY = sy + (dp.offsetY ?? 0)
        const bhPr =
          stateRef.current.activeSystemId === ATLAS_BLACKHOLE_ID || isStarDragKind(dragKind)
            ? project3D(
                stateRef.current.universe.blackHoleSystem.pos,
                camBasisRef.current,
                rect.width,
                rect.height,
              )
            : null
        const pullRes = resolvePlanetDragPullState({
          dragX,
          dragY,
          activeSystemId: stateRef.current.activeSystemId,
          viewportW: rect.width,
          viewportH: rect.height,
          bhScreenPos: bhPr,
          bhPxR: lastBhPxRRef.current,
          isArchived: dp.isArchived,
          dragKind,
        })
        dp.pullState = pullRes.pullState
        dp.useCentralBh = pullRes.useCentralBh
        if (!pullRes.useCentralBh) {
          const portalPull: 'none' | 'horizon' | 'singularity' =
            pullRes.pullState === 'singularity'
              ? 'singularity'
              : pullRes.pullState === 'horizon'
                ? 'horizon'
                : 'none'
          const isProt = Boolean(dp.protectedFromDelete)
          setPortalState(prev =>
            prev.visible &&
            prev.pull === portalPull &&
            prev.dragKind === dragKind &&
            Boolean(prev.protectedFromDelete) === isProt
              ? prev
              : {
                  visible: true,
                  pull: portalPull,
                  dragKind,
                  protectedFromDelete: isProt,
                },
          )
        } else {
          const isProt = Boolean(dp.protectedFromDelete)
          setPortalState(prev =>
            prev.visible
              ? { visible: false, pull: 'none', dragKind, protectedFromDelete: isProt }
              : prev,
          )
        }
      }
      requestRenderRef.current()
    },
    [readCanvasRect, triggerColdMoonHydration, setCursorModeIfChanged, resolvedDefaultAgentId],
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
      setCursorModeIfChanged('default')
      setPortalState({ visible: false, pull: 'none', dragKind: 'planet' })

      const rect = canvas.getBoundingClientRect()
      const sx = event.clientX - rect.left
      const sy = event.clientY - rect.top

      if (pd.mode === 'drag-star' && draggingPlanetRef.current) {
        const dp = draggingPlanetRef.current
        const dragKind: AtlasDragKind = dp.dragKind ?? 'workspace-star'
        const isProtectedFromDelete = Boolean(dp.protectedFromDelete)
        dp.screenX = sx
        dp.screenY = sy
        const releaseX = sx + (dp.offsetX ?? 0)
        const releaseY = sy + (dp.offsetY ?? 0)
        const bhPr = project3D(
          stateRef.current.universe.blackHoleSystem.pos,
          camBasisRef.current,
          rect.width,
          rect.height,
        )
        const pullRes = resolvePlanetDragPullState({
          dragX: releaseX,
          dragY: releaseY,
          activeSystemId: stateRef.current.activeSystemId,
          viewportW: rect.width,
          viewportH: rect.height,
          bhScreenPos: bhPr,
          bhPxR: lastBhPxRRef.current,
          isArchived: false,
          dragKind,
        })
        const finalPull = pullRes.pullState
        const targetId = dp.id
        const targetLens: AtlasLens = dragKind === 'workspace-star' ? 'workspace' : 'partner'
        const targetSys = getStarSystemById(stateRef.current.universe, targetLens, targetId)
        const targetName = targetSys?.name ?? targetId
        draggingPlanetRef.current = null
        pointerDownRef.current = null

        // Star systems (workspace / partner / Lounge) NEVER enter the archive Black Hole —
        // always snap smoothly back to their orbital seat.
        if (!stateRef.current.reducedMotion) {
          planetSnapBackRef.current = {
            id: targetId,
            isArchived: false,
            dragKind,
            mode: 'return',
            x: releaseX,
            y: releaseY,
            vx: 0,
            vy: 0,
            sinkX: pullRes.sinkX,
            sinkY: pullRes.sinkY,
            elapsed: 0,
          }
        }

        if (dragKind === 'workspace-star') {
          if (finalPull === 'horizon' && onArchiveWorkspaceSessions) {
            void onArchiveWorkspaceSessions(targetId).then(
              result => {
                if (!mountedRef.current) return
                for (const archivedId of result.archivedSessionIds ?? []) {
                  setWindowsState(prev => closeAtlasSessionTab(prev, archivedId))
                }
                if (result.notReady) {
                  showToast(t('atlas.toast.workspaceArchiveNotReady'))
                } else if ((result.failedCount ?? 0) > 0 && result.archivedCount > 0) {
                  showToast(
                    t('atlas.toast.workspaceArchivePartialFailed', {
                      name: targetName,
                      count: result.archivedCount,
                      failed: result.failedCount ?? 0,
                    }),
                  )
                } else if ((result.failedCount ?? 0) > 0) {
                  showToast(t('drawer.archived.actionFailed'))
                } else if (result.archivedCount > 0 && result.skippedRunningCount > 0) {
                  showToast(
                    t('atlas.toast.workspaceArchiveSkippedRunning', {
                      name: targetName,
                      count: result.archivedCount,
                      running: result.skippedRunningCount,
                    }),
                  )
                } else if (result.archivedCount > 0) {
                  showToast(
                    t('atlas.toast.workspaceArchived', {
                      name: targetName,
                      count: result.archivedCount,
                    }),
                  )
                } else if (result.skippedRunningCount > 0) {
                  showToast(t('atlas.toast.workspaceArchiveAllRunning', { name: targetName }))
                } else {
                  showToast(t('atlas.toast.workspaceArchiveEmpty', { name: targetName }))
                }
              },
              () => {
                if (!mountedRef.current) return
                showToast(t('drawer.archived.actionFailed'))
              },
            )
          } else if (finalPull === 'singularity' && onRequestDeleteWorkspace) {
            onRequestDeleteWorkspace(targetId)
          }
        } else if (dragKind === 'partner-star') {
          if (finalPull === 'horizon' && onArchivePartnerSessions) {
            void onArchivePartnerSessions(targetId).then(
              result => {
                if (!mountedRef.current) return
                for (const archivedId of result.archivedSessionIds ?? []) {
                  setWindowsState(prev => closeAtlasSessionTab(prev, archivedId))
                }
                if (result.notReady) {
                  showToast(t('atlas.toast.workspaceArchiveNotReady'))
                } else if ((result.failedCount ?? 0) > 0 && result.archivedCount > 0) {
                  showToast(
                    t('atlas.toast.workspaceArchivePartialFailed', {
                      name: targetName,
                      count: result.archivedCount,
                      failed: result.failedCount ?? 0,
                    }),
                  )
                } else if ((result.failedCount ?? 0) > 0) {
                  showToast(t('drawer.archived.actionFailed'))
                } else if (result.archivedCount > 0 && result.skippedRunningCount > 0) {
                  showToast(
                    t('atlas.toast.partnerArchiveSkippedRunning', {
                      name: targetName,
                      count: result.archivedCount,
                      running: result.skippedRunningCount,
                    }),
                  )
                } else if (result.archivedCount > 0) {
                  showToast(
                    t('atlas.toast.partnerArchived', {
                      name: targetName,
                      count: result.archivedCount,
                    }),
                  )
                } else if (result.skippedRunningCount > 0) {
                  showToast(t('atlas.toast.partnerArchiveAllRunning', { name: targetName }))
                } else {
                  showToast(t('atlas.toast.partnerArchiveEmpty', { name: targetName }))
                }
              },
              () => {
                if (!mountedRef.current) return
                showToast(t('drawer.archived.actionFailed'))
              },
            )
          } else if (finalPull === 'singularity') {
            if (isProtectedFromDelete || targetId === resolvedDefaultAgentId) {
              showToast(t('atlas.toast.partnerDefaultDeleteBlocked'))
            } else if (onRequestDeletePartner) {
              onRequestDeletePartner(targetId)
            }
          }
        } else if (dragKind === 'lounge-star') {
          if (finalPull === 'horizon' && onArchiveLoungeRooms) {
            void onArchiveLoungeRooms().then(
              result => {
                if (!mountedRef.current) return
                for (const archivedId of result.archivedSessionIds ?? []) {
                  setWindowsState(prev => closeAtlasSessionTab(prev, archivedId))
                }
                if (result.notReady) {
                  showToast(t('atlas.toast.workspaceArchiveNotReady'))
                } else if ((result.failedCount ?? 0) > 0 && result.archivedCount > 0) {
                  showToast(
                    t('atlas.toast.workspaceArchivePartialFailed', {
                      name: targetName,
                      count: result.archivedCount,
                      failed: result.failedCount ?? 0,
                    }),
                  )
                } else if ((result.failedCount ?? 0) > 0) {
                  showToast(t('drawer.archived.actionFailed'))
                } else if (result.archivedCount > 0 && result.skippedRunningCount > 0) {
                  showToast(
                    t('atlas.toast.loungeArchiveSkippedRunning', {
                      count: result.archivedCount,
                      running: result.skippedRunningCount,
                    }),
                  )
                } else if (result.archivedCount > 0) {
                  showToast(
                    t('atlas.toast.loungeArchived', {
                      count: result.archivedCount,
                    }),
                  )
                } else if (result.skippedRunningCount > 0) {
                  showToast(t('atlas.toast.loungeArchiveAllRunning'))
                } else {
                  showToast(t('atlas.toast.loungeArchiveEmpty'))
                }
              },
              () => {
                if (!mountedRef.current) return
                showToast(t('drawer.archived.actionFailed'))
              },
            )
          } else if (finalPull === 'singularity') {
            showToast(t('atlas.toast.loungeDeleteBlocked'))
          }
        }

        requestRenderRef.current()
        return
      }

      if (pd.mode === 'drag-planet' && draggingPlanetRef.current) {
        const dp = draggingPlanetRef.current
        dp.screenX = sx
        dp.screenY = sy
        const releaseX = sx + (dp.offsetX ?? 0)
        const releaseY = sy + (dp.offsetY ?? 0)
        const bhPr =
          stateRef.current.activeSystemId === ATLAS_BLACKHOLE_ID
            ? project3D(
                stateRef.current.universe.blackHoleSystem.pos,
                camBasisRef.current,
                rect.width,
                rect.height,
              )
            : null
        const pullRes = resolvePlanetDragPullState({
          dragX: releaseX,
          dragY: releaseY,
          activeSystemId: stateRef.current.activeSystemId,
          viewportW: rect.width,
          viewportH: rect.height,
          bhScreenPos: bhPr,
          bhPxR: lastBhPxRRef.current,
          isArchived: dp.isArchived,
        })
        const finalPull = pullRes.pullState
        draggingPlanetRef.current = null
        pointerDownRef.current = null

        if (finalPull === 'horizon' && !dp.isArchived) {
          if (!stateRef.current.reducedMotion) {
            planetSnapBackRef.current = {
              id: dp.id,
              isArchived: false,
              mode: 'capture',
              x: releaseX,
              y: releaseY,
              vx: 0,
              vy: 0,
              sinkX: pullRes.sinkX,
              sinkY: pullRes.sinkY,
              elapsed: 0,
            }
          }
          void handleArchive(dp.id)
        } else if (finalPull === 'escape' && dp.isArchived) {
          if (!stateRef.current.reducedMotion) {
            const outDx = releaseX - pullRes.sinkX
            const outDy = releaseY - pullRes.sinkY
            const outLen = Math.hypot(outDx, outDy) || 1
            planetSnapBackRef.current = {
              id: dp.id,
              isArchived: true,
              mode: 'escape',
              x: releaseX,
              y: releaseY,
              vx: (outDx / outLen) * 520,
              vy: (outDy / outLen) * 520,
              sinkX: pullRes.sinkX,
              sinkY: pullRes.sinkY,
              elapsed: 0,
            }
          }
          void handleRestoreArchived(dp.id, { stayInCurrentSystem: true })
        } else {
          if (!stateRef.current.reducedMotion) {
            planetSnapBackRef.current = {
              id: dp.id,
              isArchived: dp.isArchived,
              mode: 'return',
              x: releaseX,
              y: releaseY,
              vx: 0,
              vy: 0,
              sinkX: pullRes.sinkX,
              sinkY: pullRes.sinkY,
              elapsed: 0,
            }
          }
          if (finalPull === 'singularity') {
            const s = sessionByIdMap.get(dp.id)
            if (s) {
              openDeleteTarget(s)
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
          flyToSystem(ATLAS_BLACKHOLE_ID, {
            silent:
              stateRef.current.tier === 'system' &&
              stateRef.current.activeSystemId === ATLAS_BLACKHOLE_ID,
          })
        } else if (hit.kind === 'system') {
          flyToSystem(hit.id, {
            silent:
              stateRef.current.tier === 'system' && stateRef.current.activeSystemId === hit.id,
          })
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
      handleRestoreArchived,
      onArchiveWorkspaceSessions,
      onRequestDeleteWorkspace,
      onArchivePartnerSessions,
      onArchiveLoungeRooms,
      onRequestDeletePartner,
      resolvedDefaultAgentId,
      sessionByIdMap,
      openDeleteTarget,
      stepBackTier,
      flyToSystem,
      flyToPlanet,
      handleSelectMoon,
      setCursorModeIfChanged,
      showToast,
      t,
    ],
  )

  // If the currently focused workspace or partner star is deleted externally, return cleanly to Galaxy overview;
  // if its 3D orbital seat shifts (e.g. another workspace/partner was added/removed), keep the system camera centered on it.
  useEffect(() => {
    if (activeSystemId === null || activeSystemId === ATLAS_BLACKHOLE_ID) return
    if (lens === 'workspace' && !universe.workspaceMap.has(activeSystemId)) {
      flyToGalaxy()
      return
    }
    if (lens === 'partner' && !universe.partnerMap.has(activeSystemId)) {
      flyToGalaxy()
      return
    }
    if (tier === 'system' && !pointerDownRef.current) {
      const liveSys = getStarSystemById(universe, lens, activeSystemId)
      if (liveSys) {
        const cur = targetCamRef.current.target
        if (
          Math.abs(cur[0] - liveSys.pos[0]) > 0.01 ||
          Math.abs(cur[1] - liveSys.pos[1]) > 0.01 ||
          Math.abs(cur[2] - liveSys.pos[2]) > 0.01
        ) {
          targetCamRef.current = {
            ...targetCamRef.current,
            target: [liveSys.pos[0], liveSys.pos[1], liveSys.pos[2]],
          }
          requestRenderRef.current()
        }
      }
    }
  }, [lens, tier, activeSystemId, universe, flyToGalaxy])

  const handleCanvasPointerCancel = useCallback((event: ReactPointerEvent<HTMLCanvasElement>) => {
    const pd = pointerDownRef.current
    if (!pd || event.pointerId !== pd.pointerId) return
    if (
      (pd.mode === 'drag-planet' || pd.mode === 'drag-star') &&
      draggingPlanetRef.current &&
      !stateRef.current.reducedMotion
    ) {
      const dp = draggingPlanetRef.current
      planetSnapBackRef.current = {
        id: dp.id,
        isArchived: dp.isArchived,
        dragKind: dp.dragKind ?? 'planet',
        mode: 'return',
        x: dp.screenX + (dp.offsetX ?? 0),
        y: dp.screenY + (dp.offsetY ?? 0),
        vx: 0,
        vy: 0,
        sinkX: 0,
        sinkY: 0,
        elapsed: 0,
      }
    }
    pointerDownRef.current = null
    draggingPlanetRef.current = null
    setCursorModeIfChanged('default')
    setPortalState({ visible: false, pull: 'none', dragKind: 'planet' })
    requestRenderRef.current()
  }, [setCursorModeIfChanged])

  const handleCanvasPointerLeave = useCallback(() => {
    if (!pointerDownRef.current) {
      hoveredRef.current = null
      setTooltipHit(prev => (prev === null ? prev : null))
      setCursorModeIfChanged('default')
      requestRenderRef.current()
    }
  }, [setCursorModeIfChanged])

  // ── Derived HUD View Models ──
  const activeSysObj = activeSystemId ? getStarSystemById(universe, lens, activeSystemId) : null
  const activePlanetObj = activePlanetId ? (sessionByIdMap.get(activePlanetId) ?? null) : null
  const visibleWindows = useMemo(
    () => windowsState.windows.filter(w => !w.minimized),
    [windowsState.windows],
  )
  const resolvedVisibleWindows = useMemo(() => {
    const out: {
      readonly win: AtlasFloatingWindowState
      readonly windowId: string
      readonly activeSession: AtlasSessionNode
      readonly tabSessions: readonly AtlasSessionNode[]
    }[] = []
    for (const win of visibleWindows) {
      const windowId = getAtlasWindowId(win)
      const tabIds = getAtlasWindowTabs(win)
      const tabSessions: AtlasSessionNode[] = []
      for (const sid of tabIds) {
        const node = sessionByIdMap.get(sid)
        if (node && !node.archived) tabSessions.push(node)
      }
      if (tabSessions.length === 0) continue
      const activeId = getAtlasWindowActiveSessionId(win)
      const activeSession = tabSessions.find(node => node.id === activeId) ?? tabSessions[0]!
      out.push({
        win,
        windowId,
        activeSession,
        tabSessions,
      })
    }
    return out
  }, [visibleWindows, sessionByIdMap])

  const mentionTargetsByWindowId = useMemo(() => {
    const map = new Map<string, readonly LoungeMentionTarget[]>()
    for (const item of resolvedVisibleWindows) {
      const s = item.activeSession
      if (!s.isGroup) continue
      if (s.participants && s.participants.length > 0) {
        const list: LoungeMentionTarget[] = []
        for (const id of s.participants) {
          const target = mentionTargetById.get(id)
          if (target) list.push(target)
        }
        map.set(item.windowId, list)
      } else {
        map.set(item.windowId, allMentionTargets)
      }
    }
    return map
  }, [resolvedVisibleWindows, mentionTargetById, allMentionTargets])
  const minimizedWindows = useMemo(
    () => windowsState.windows.filter(w => w.minimized),
    [windowsState.windows],
  )
  const visibleWindowCount = visibleWindows.length

  useEffect(() => {
    if (activityMode !== 'active' || resolvedVisibleWindows.length === 0) {
      floatingInteractionCountRef.current = 0
      floatingWindowInteractingRef.current = false
      setFloatingWindowInteracting(false)
      if (activityMode !== 'active') {
        preDetachLayoutRef.current = null
      }
    }
  }, [activityMode, resolvedVisibleWindows.length])

  useEffect(() => {
    if (activityMode !== 'active' || !inspector) {
      inspectorInteractingRef.current = false
      setInspectorInteracting(false)
    }
  }, [activityMode, inspector])

  const isFloatingTabReady = useCallback(
    (tabSession: AtlasSessionNode): boolean =>
      tabSession.isGroup
        ? effectiveCatalogReady.groupChatReady && effectiveCatalogReady.workspacesReady
        : effectiveCatalogReady.sessionsReady && effectiveCatalogReady.workspacesReady,
    [
      effectiveCatalogReady.groupChatReady,
      effectiveCatalogReady.sessionsReady,
      effectiveCatalogReady.workspacesReady,
    ],
  )

  const activeSystemHasKuiper = useMemo(() => {
    if (tier !== 'system' || !activeSystemId || activeSystemId === ATLAS_BLACKHOLE_ID) {
      return false
    }
    let count = 0
    for (const s of universe.activeSessions) {
      if (getSessionSystemId(universe, lens, s) === activeSystemId) {
        count += 1
        if (count > MAX_INNER_PLANETS) return true
      }
    }
    return false
  }, [tier, activeSystemId, universe, lens])

  const activeSystemSessionCount = useMemo(() => {
    if (tier !== 'system' || !activeSystemId) return -1
    if (activeSystemId === ATLAS_BLACKHOLE_ID) return universe.archivedSessions.length
    return searchIndex.sysSessionCounts.get(activeSystemId) ?? 0
  }, [tier, activeSystemId, universe.archivedSessions.length, searchIndex.sysSessionCounts])

  const trimmedSearchQuery = searchQuery.trim()
  const searchDisplayMatches = useMemo(() => {
    if (!trimmedSearchQuery) return 0
    const sessionHits = searchIndex.matchedSessionIds?.size ?? 0
    if (sessionHits > 0) return sessionHits
    const qLower = trimmedSearchQuery.toLowerCase()
    const seenSysIds = new Set<string>()
    for (const sys of getActiveStarSystems(universe, lens)) {
      if (seenSysIds.has(sys.id)) continue
      if (sys.name.toLowerCase().includes(qLower) || sys.desc.toLowerCase().includes(qLower)) {
        seenSysIds.add(sys.id)
      }
    }
    if (
      !seenSysIds.has(universe.blackHoleSystem.id) &&
      (universe.blackHoleSystem.name.toLowerCase().includes(qLower) ||
        universe.blackHoleSystem.desc.toLowerCase().includes(qLower))
    ) {
      seenSysIds.add(universe.blackHoleSystem.id)
    }
    return seenSysIds.size
  }, [trimmedSearchQuery, searchIndex, universe, lens])

  const handleSearchKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') {
        if (searchQuery) {
          event.preventDefault()
          event.stopPropagation()
          setSearchQuery('')
        } else {
          event.currentTarget.blur()
        }
        return
      }
      if (event.key !== 'Enter') return
      const q = searchQuery.trim()
      if (!q) return
      event.preventDefault()

      const matchedIds = searchIndex.matchedSessionIds
      if (matchedIds && matchedIds.size > 0) {
        let bestActive: AtlasSessionNode | null = null
        let bestInCurrentSys = false
        for (const s of universe.activeSessions) {
          if (!matchedIds.has(s.id)) continue
          const inCur =
            activeSystemId !== null && getSessionSystemId(universe, lens, s) === activeSystemId
          if (
            !bestActive ||
            (inCur && !bestInCurrentSys) ||
            (inCur === bestInCurrentSys && s.updatedMinutes < bestActive.updatedMinutes)
          ) {
            bestActive = s
            bestInCurrentSys = inCur
          }
        }
        let bestTarget = bestActive
        if (!bestTarget) {
          for (const s of universe.archivedSessions) {
            if (!matchedIds.has(s.id)) continue
            if (!bestTarget || s.updatedMinutes < bestTarget.updatedMinutes) {
              bestTarget = s
            }
          }
        }
        if (bestTarget) {
          if (tier === 'planet' && activePlanetId === bestTarget.id) {
            if (bestTarget.archived) {
              openInspectorAtSmartRect({ kind: 'archive', sessionId: bestTarget.id })
            } else {
              openWindow(bestTarget.id, { alignRight: true })
            }
          } else {
            flyToPlanet(bestTarget.id)
          }
          requestRenderRef.current()
          return
        }
      }

      const qLower = q.toLowerCase()
      const bh = universe.blackHoleSystem
      if (bh.name.toLowerCase().includes(qLower) || bh.desc.toLowerCase().includes(qLower)) {
        flyToSystem(ATLAS_BLACKHOLE_ID)
        requestRenderRef.current()
        return
      }
      const matchedSys = getActiveStarSystems(universe, lens).find(
        sys => sys.name.toLowerCase().includes(qLower) || sys.desc.toLowerCase().includes(qLower),
      )
      if (matchedSys) {
        flyToSystem(matchedSys.id)
        requestRenderRef.current()
      }
    },
    [
      searchQuery,
      searchIndex,
      universe,
      lens,
      tier,
      activeSystemId,
      activePlanetId,
      flyToPlanet,
      flyToSystem,
      openWindow,
      openInspectorAtSmartRect,
    ],
  )

  const inspectorSessionWindowOpen = useMemo(
    () =>
      Boolean(
        inspector &&
          windowsState.windows.some(
            w => !w.minimized && getAtlasWindowTabs(w).includes(inspector.sessionId),
          ),
      ),
    [inspector, windowsState.windows],
  )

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

  const tooltipStyle: CSSProperties | undefined = tooltipHit
    ? {
        transform: `translate3d(${tooltipPosRef.current.x}px, ${tooltipPosRef.current.y}px, 0)`,
      }
    : undefined

  return (
    <section
      ref={stageRef}
      className={cx(
        css.stage,
        drawerPinned && css.drawerPinned,
        portalState.visible && css.portalActive,
        activityMode === 'backdrop' && css.stageBackdrop,
        className,
      )}
      data-apsis-star-atlas="true"
      data-apsis-theme={themeOverride || undefined}
      data-atlas-activity={activityMode}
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

      {/* 3. On-Demand Edge Event Horizon Portal (label overlay; physical Black Hole rendered in WebGL2 Pass 3) */}
      <div
        className={cx(
          css.edgePortal,
          webglReady && css.edgePortalWebgl,
          portalState.visible && css.edgePortalVisible,
          portalState.pull === 'horizon' && css.edgePortalHorizon,
          portalState.pull === 'singularity' &&
            !portalState.protectedFromDelete &&
            css.edgePortalDanger,
          portalState.pull === 'singularity' &&
            portalState.protectedFromDelete &&
            css.edgePortalHorizon,
        )}
        data-atlas-edge-portal={portalState.pull}
        data-atlas-edge-portal-mode={webglReady ? 'webgl' : 'fallback'}
        aria-hidden={!portalState.visible}
      >
        <span className={css.edgePortalLabel}>
          {portalState.dragKind === 'workspace-star'
            ? portalState.pull === 'singularity'
              ? t('atlas.portal.workspaceReleaseDelete')
              : portalState.pull === 'horizon'
                ? t('atlas.portal.workspaceReleaseArchive')
                : t('atlas.portal.workspaceDragHint')
            : portalState.dragKind === 'lounge-star'
              ? portalState.pull === 'singularity'
                ? t('atlas.portal.loungeReleaseDelete')
                : portalState.pull === 'horizon'
                  ? t('atlas.portal.loungeReleaseArchive')
                  : t('atlas.portal.loungeDragHint')
              : portalState.dragKind === 'partner-star'
                ? portalState.pull === 'singularity'
                  ? portalState.protectedFromDelete
                    ? t('atlas.portal.partnerProtectedReleaseDelete')
                    : t('atlas.portal.partnerReleaseDelete')
                  : portalState.pull === 'horizon'
                    ? t('atlas.portal.partnerReleaseArchive')
                    : portalState.protectedFromDelete
                      ? t('atlas.portal.partnerProtectedDragHint')
                      : t('atlas.portal.partnerDragHint')
                : portalState.pull === 'singularity'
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
              <span className={css.crumbText}>{t('atlas.breadcrumb.galaxy')}</span>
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
                  <span className={css.crumbText}>{activeSysObj.name}</span>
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
                  <span className={css.crumbText}>{activePlanetObj.title}</span>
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

        <div className={css.hudTopRight}>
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
                onKeyDown={handleSearchKeyDown}
              />
              {trimmedSearchQuery.length > 0 && (
                <span
                  className={cx(
                    css.hudSearchCount,
                    searchDisplayMatches === 0 && css.hudSearchEmpty,
                  )}
                  data-atlas-search-count={searchDisplayMatches}
                  data-atlas-search-empty={searchDisplayMatches === 0 ? 'true' : undefined}
                >
                  {searchDisplayMatches > 0
                    ? t('atlas.search.matches', { count: searchDisplayMatches })
                    : t('atlas.search.noMatches')}
                </span>
              )}
              {searchQuery.length > 0 ? (
                <button
                  type="button"
                  className={css.hudSearchClear}
                  aria-label={t('atlas.search.clear')}
                  title={t('atlas.search.clear')}
                  data-atlas-search-clear="true"
                  onClick={() => {
                    setSearchQuery('')
                    searchInputRef.current?.focus()
                  }}
                >
                  {CLEAR_SEARCH_ICON}
                </button>
              ) : (
                <span className={css.hudKbd} aria-hidden="true">
                  /
                </span>
              )}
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

            <div ref={winMgrWrapRef} className={css.winMgrWrap}>
              <button
                type="button"
                className={cx(css.hudBtn, winMgrOpen && css.hudBtnActive)}
                data-atlas-win-mgr="true"
                aria-expanded={winMgrOpen}
                onClick={() => setWinMgrOpen(prev => !prev)}
              >
                {WINDOWS_ICON}
                <span>{t('atlas.windows.label')}</span>
                <span className={css.hudCount} data-atlas-win-count={visibleWindowCount}>
                  {visibleWindowCount}
                </span>
              </button>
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

          {winMgrOpen && (
            <div
              ref={winMgrMenuRef}
              className={cx(css.popMenu, css.glass, css.popoverSurface)}
              data-atlas-win-mgr-menu="true"
              role="menu"
            >
              <div className={css.popHead}>
                {t('atlas.windows.header', {
                  open: visibleWindowCount,
                  max: ATLAS_MAX_OPEN_WINDOWS,
                })}
              </div>
              {windowsState.windows.length === 0 ? (
                <div className={css.popHead}>{t('atlas.windows.emptyHint')}</div>
              ) : (
                windowsState.windows.map(w => {
                  const wid = getAtlasWindowId(w)
                  const activeSid = getAtlasWindowActiveSessionId(w)
                  const validTabs = getAtlasWindowTabs(w)
                    .map(sid => sessionByIdMap.get(sid))
                    .filter((node): node is AtlasSessionNode => Boolean(node && !node.archived))
                  if (validTabs.length === 0) return null
                  if (validTabs.length === 1) {
                    const s = validTabs[0]!
                    return (
                      <button
                        key={wid}
                        type="button"
                        role="menuitem"
                        className={css.popItem}
                        onClick={() => {
                          setWinMgrOpen(false)
                          openWindow(s.id)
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
                  }
                  return (
                    <div key={wid} className={css.popWinGroup} data-atlas-win-mgr-group={wid}>
                      <div className={css.popWinGroupHead}>
                        <span>{t('atlas.window.tabCount', { count: validTabs.length })}</span>
                        <span>
                          {w.minimized ? t('atlas.windows.minimized') : t('atlas.windows.visible')}
                        </span>
                      </div>
                      {validTabs.map(tabNode => {
                        const isTabActive = tabNode.id === activeSid
                        return (
                          <button
                            key={tabNode.id}
                            type="button"
                            role="menuitem"
                            data-atlas-win-mgr-tab={tabNode.id}
                            className={cx(
                              css.popItem,
                              css.popTabItem,
                              isTabActive && css.popTabItemActive,
                            )}
                            onClick={() => {
                              setWinMgrOpen(false)
                              openWindow(tabNode.id)
                            }}
                          >
                            <span className={css.popItemLeft}>
                              <span
                                className={css.dotSm}
                                style={{ backgroundColor: tabNode.partnerColor }}
                                aria-hidden="true"
                              />
                              <span className={css.popItemTitle}>{tabNode.title}</span>
                            </span>
                            {isTabActive && <span className={css.popActiveDot} aria-hidden="true" />}
                          </button>
                        )
                      })}
                    </div>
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
                  for (const list of Object.values(attachmentsBySessionRef.current)) {
                    revokeAtlasAttachmentUrls(list)
                  }
                  setAttachmentsBySession({})
                }}
              >
                <span>{t('atlas.windows.closeAll')}</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* 5. Bottom Spatial Telemetry, Kuiper Belt Depth Slider & Minimized Dock */}
      <div className={css.hudBottom}>
        <div className={css.hudBottomLeft}>
          <div
            className={cx(css.starStyleSwitch, css.glass)}
            role="group"
            aria-label={t('atlas.starStyle.group')}
            data-atlas-star-style-switch="true"
          >
            <button
              type="button"
              className={cx(
                css.starStyleBtn,
                starStyle === 'volumetric' && css.starStyleBtnActive,
              )}
              aria-label={t('atlas.starStyle.volumetric')}
              title={t('atlas.starStyle.volumetric')}
              aria-pressed={starStyle === 'volumetric'}
              data-atlas-star-style="volumetric"
              onClick={() => setStarStyle('volumetric')}
            >
              {STAR_VOLUMETRIC_ICON}
            </button>
            <button
              type="button"
              className={cx(
                css.starStyleBtn,
                starStyle === 'classic' && css.starStyleBtnActive,
              )}
              aria-label={t('atlas.starStyle.classic')}
              title={t('atlas.starStyle.classic')}
              aria-pressed={starStyle === 'classic'}
              data-atlas-star-style="classic"
              onClick={() => setStarStyle('classic')}
            >
              {STAR_CLASSIC_ICON}
            </button>
          </div>

          <div className={cx(css.scaleChip, css.glass)}>
            <span>{tierLabelText}</span>
            <span ref={zoomReadoutRef} className={css.zoomVal}>
              388 ly
            </span>
          </div>

          {activeSystemHasKuiper && (
            <label className={cx(css.depthChip, css.glass)} data-atlas-kuiper-slider="true">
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
              const wid = getAtlasWindowId(win)
              const activeSid = getAtlasWindowActiveSessionId(win)
              const validTabs = getAtlasWindowTabs(win)
                .map(sid => sessionByIdMap.get(sid))
                .filter((node): node is AtlasSessionNode => Boolean(node && !node.archived))
              if (validTabs.length === 0) return null
              const s = validTabs.find(node => node.id === activeSid) ?? validTabs[0]!
              const extraCount = validTabs.length - 1
              return (
                <button
                  key={wid}
                  type="button"
                  className={cx(css.dockPill, css.glass)}
                  onClick={() => openWindow(s.id)}
                >
                  <span
                    className={css.dotSm}
                    style={{ backgroundColor: s.partnerColor }}
                    aria-hidden="true"
                  />
                  <span>{s.title.length > 14 ? `${s.title.slice(0, 14)}…` : s.title}</span>
                  {extraCount > 0 && (
                    <span
                      className={css.dockTabBadge}
                      data-atlas-dock-tab-count={validTabs.length}
                    >
                      +{extraCount}
                    </span>
                  )}
                </button>
              )
            })}
          </div>
        )}
      </div>

      {/* 6. Multi-Session & Inline Artifact Preview Frosted Crystal-Glass Floating Windows Layer */}
      {activityMode !== 'hibernated' && (
        <div className={css.floatingLayer} data-atlas-floating-layer="true">
          {resolvedVisibleWindows.map(({ win, windowId, activeSession: s, tabSessions }) => {
            const readyForSession = s.isGroup
              ? effectiveCatalogReady.groupChatReady && effectiveCatalogReady.workspacesReady
              : effectiveCatalogReady.sessionsReady && effectiveCatalogReady.workspacesReady
            if (!readyForSession) return null
            const windowMentionTargets = s.isGroup
              ? mentionTargetsByWindowId.get(windowId)
              : undefined
            const isFocusedWin =
              (windowsState.focusedWindowId
                ? windowsState.focusedWindowId === windowId
                : windowsState.focusedSessionId === s.id) && !inspectorFocused
            const isMergeTarget =
              tabDragPreview?.mode === 'merge' && tabDragPreview.targetWindowId === windowId
            return (
              <ApsisAtlasFloatingWindow
                key={windowId}
                ctx={ctx}
                win={win}
                session={s}
                tabs={tabSessions}
                focused={isFocusedWin}
                enabled={readyForSession && !s.archived}
                isTabReady={isFloatingTabReady}
                draft={
                  s.isGroup
                    ? draftStore.getLoungeDraft(s.id)
                    : draftStore.getSessionDraftText(s.id)
                }
                attachments={attachmentsBySession[s.id] ?? EMPTY_ATTACHMENTS}
                mentionTargets={windowMentionTargets}
                mergeDropActive={isMergeTarget}
                mergeInsertIndex={isMergeTarget ? tabDragPreview.insertIndex : null}
                onDraftChange={handleWindowDraftChange}
                onAttachmentsChange={handleWindowAttachmentsChange}
                onFocus={handleFocusWindow}
                onSelectTab={handleSelectWindowTab}
                onCloseTab={handleCloseWindowTab}
                onReorderTab={handleReorderWindowTab}
                onDetachTab={handleDetachWindowTab}
                onCancelDetachedTab={handleCancelDetachedTab}
                onMergeTab={handleMergeWindowTab}
                onMergeWindow={handleMergeWindowAllTabs}
                onTabDragChange={setTabDragPreview}
                onUpdateGeometry={handleUpdateWindowGeometry}
                onLocatePlanet={handleLocateWindowPlanet}
                onMaximizeFocus={handleMaximizeWindowFocus}
                onMinimize={handleMinimizeWindow}
                onClose={handleCloseWindow}
                onSelectMoon={handleSelectMoon}
                onMoonsHydrated={handleMoonsHydrated}
                onInteractionChange={handleFloatingWindowInteractionChange}
                renderEmbeddedConversation={renderEmbeddedConversation}
                renderEmbeddedLounge={renderEmbeddedLounge}
                t={t}
              />
            )
          })}

          {/* Crisp Floating Tab Ghost while tearing out or merging a tab across windows */}
          {tabDragPreview &&
            (tabDragPreview.mode === 'detach' || tabDragPreview.mode === 'merge') && (() => {
              const stageRect = stageRef.current?.getBoundingClientRect()
              const gx = Math.round(tabDragPreview.clientX - (stageRect?.left ?? 0) + 14)
              const gy = Math.round(tabDragPreview.clientY - (stageRect?.top ?? 0) + 20)
              return (
                <div
                  className={cx(
                    css.tabDragGhost,
                    css.glass,
                    tabDragPreview.mode === 'merge' && css.tabDragGhostMerge,
                  )}
                  style={{ transform: `translate3d(${gx}px, ${gy}px, 0)` }}
                  data-atlas-tab-drag-ghost={tabDragPreview.mode}
                  aria-hidden="true"
                >
                  <span
                    className={css.dotSm}
                    style={{ backgroundColor: tabDragPreview.partnerColor }}
                  />
                  <span className={css.tabDragGhostTitle}>{tabDragPreview.title}</span>
                  <span className={css.tabDragGhostHint}>
                    {tabDragPreview.mode === 'merge'
                      ? (tabDragPreview.tabCount ?? 1) > 1
                        ? t('atlas.window.dragMergeMultiHint', {
                            count: tabDragPreview.tabCount ?? 1,
                          })
                        : t('atlas.window.dragMergeHint')
                      : t('atlas.window.dragDetachHint')}
                  </span>
                </div>
              )
            })()}

          {/* Draggable, Resizable, Inline-Preview Artifact / Cluster / Archive Floating Window */}
          <ApsisAtlasInspector
            ctx={ctx}
            inspector={inspector}
            session={inspectorSession}
            drawerPinned={drawerPinned}
            geometry={inspectorGeom}
            focused={inspectorFocused}
            globalDragging={floatingWindowInteracting}
            sessionWindowOpen={inspectorSessionWindowOpen}
            onInteractionChange={handleInspectorInteractionChange}
            onFocus={focusInspectorWindow}
            onUpdateGeometry={handleUpdateInspectorGeometry}
            onBackToCluster={handleInspectorBackToCluster}
            loadArchivedHistory={loadArchivedHistory}
            onSelectClusterItem={handleInspectorSelectClusterItem}
            onOpenSessionWindow={handleInspectorOpenSessionWindow}
            onOpenArtifactInFocus={handleInspectorOpenArtifactInFocus}
            onRestoreArchived={handleRestoreArchived}
            onRestoreAndOpenArchived={onRestoreAndOpenSession}
            onRequestDeleteSession={handleInspectorRequestDeleteSession}
            onClose={handleInspectorClose}
            t={t}
          />
        </div>
      )}

      {/* 7. Restrained Hover Body Tooltip (ref-positioned translate3d, zero mousemove re-renders) */}
      {tooltipHit && (
        <div
          ref={tooltipElRef}
          className={cx(css.bodyTooltip, css.glass, css.popoverSurface)}
          style={tooltipStyle}
          data-atlas-tooltip={tooltipHit.kind}
          role="tooltip"
        >
          {tooltipHit.kind === 'blackhole' && (
            <>
              <div className={css.btTop}>
                <span
                  className={css.dotSm}
                  style={{ backgroundColor: tooltipHit.data.color }}
                  aria-hidden="true"
                />
                <span className={css.btTitle}>{tooltipHit.data.name}</span>
                <span className={css.btBadge}>
                  {t('atlas.hud.archivedCount', { count: tooltipHit.count })}
                </span>
              </div>
              <div className={css.btMeta}>
                {activeSystemId === ATLAS_BLACKHOLE_ID && tier !== 'galaxy'
                  ? t('atlas.tooltip.insideBlackholeMeta')
                  : t('atlas.tooltip.blackholeMeta')}
              </div>
              <div className={css.btPreview}>{tooltipHit.data.desc}</div>
            </>
          )}

          {tooltipHit.kind === 'system' && (
            <>
              <div className={css.btTop}>
                <span
                  className={css.dotSm}
                  style={{ backgroundColor: tooltipHit.data.color }}
                  aria-hidden="true"
                />
                <span className={css.btTitle}>{tooltipHit.data.name}</span>
                <span className={css.btBadge}>
                  {lens === 'partner'
                    ? tooltipHit.data.isLounge
                      ? t('atlas.tooltip.loungeCluster')
                      : t('atlas.tooltip.partnerStar')
                    : tooltipHit.data.isLounge
                      ? t('atlas.tooltip.loungeCluster')
                      : t('atlas.tooltip.workspaceDomain')}
                </span>
              </div>
              <div className={css.btMeta}>
                {activeSystemId === tooltipHit.id && tier !== 'galaxy' && !tooltipHit.isDistant
                  ? t('atlas.tooltip.insideSystemMeta', { count: tooltipHit.count })
                  : t('atlas.hud.sessionCount', { count: tooltipHit.count })}
                {tooltipHit.matchCount > 0
                  ? ` · ${t('atlas.tooltip.matchCount', { count: tooltipHit.matchCount })}`
                  : ''}
              </div>
              <div className={css.btPreview}>{tooltipHit.data.desc}</div>
            </>
          )}

          {tooltipHit.kind === 'planet' && (() => {
            const livePlanet = sessionByIdMap.get(tooltipHit.id) ?? tooltipHit.data
            const showWorkspaceInMeta =
              Boolean(livePlanet.workspaceName) &&
              !livePlanet.isGroup &&
              livePlanet.workspaceName !== livePlanet.partnerName
            return (
              <>
                <div className={css.btTop}>
                  <span
                    className={css.dotSm}
                    style={{ backgroundColor: livePlanet.partnerColor }}
                    aria-hidden="true"
                  />
                  <span className={css.btTitle}>{livePlanet.title}</span>
                  <span
                    className={cx(
                      css.btBadge,
                      livePlanet.streaming && css.btBadgeLive,
                    )}
                  >
                    {livePlanet.streaming
                      ? t('atlas.window.streaming')
                      : livePlanet.archived || tooltipHit.isArchived
                        ? t('drawer.archived.badge')
                        : tooltipHit.isKuiper
                          ? t('atlas.kuiper.badge')
                          : livePlanet.isTrigger
                            ? t('atlas.planet.triggerBadge')
                            : t('atlas.planet.moonCount', {
                                count: livePlanet.moons.length,
                              })}
                  </span>
                </div>
                <div className={css.btMeta}>
                  {livePlanet.partnerName}
                  {showWorkspaceInMeta ? ` · ${livePlanet.workspaceName}` : ''} ·{' '}
                  {formatRelTime(livePlanet.updatedMinutes, t)}
                </div>
                {livePlanet.preview && (
                  <div className={css.btPreview}>{livePlanet.preview}</div>
                )}
              </>
            )
          })()}

          {tooltipHit.kind === 'moon' && (
            <>
              <div className={css.btTop}>
                <span
                  className={css.dotSm}
                  style={{
                    backgroundColor: rgb01ToHex(
                      MOON_KIND_RGB[tooltipHit.data.type] ?? MOON_KIND_RGB.code,
                    ),
                  }}
                  aria-hidden="true"
                />
                <span className={css.btTitle}>{tooltipHit.data.name}</span>
                <span className={css.btBadge}>{moonKindLabel(tooltipHit.data.type, t)}</span>
              </div>
              <div className={css.btMeta}>{tooltipHit.data.detail}</div>
            </>
          )}
        </div>
      )}

      {/* 8. Quiet Empty System / Empty Black Hole Micro-Caption */}
      {tier === 'system' && activeSysObj && activeSystemSessionCount === 0 && (
        <div
          className={css.emptySystemHint}
          data-atlas-empty-hint={activeSystemId === ATLAS_BLACKHOLE_ID ? 'blackhole' : 'system'}
          aria-live="polite"
        >
          {activeSystemId === ATLAS_BLACKHOLE_ID
            ? t('atlas.empty.blackHole')
            : t('atlas.empty.system')}
        </div>
      )}

      {/* 9. Secondary-Confirmation Permanent Delete Modal */}
      <ApsisAtlasDeleteModal
        session={deleteTarget}
        previewDeleteSession={previewDeleteSession}
        deleteSession={deleteSession}
        deleteLoungeRoom={deleteLoungeRoom}
        onArchiveInstead={handleArchive}
        onDeleted={deletedId => {
          setWindowsState(prev => closeAtlasSessionTab(prev, deletedId))
          clearSessionDraft(deletedId)
          if (stateRef.current.activePlanetId === deletedId) {
            setActivePlanetId(null)
            setTier('system')
            setInspector(prev => (prev && prev.sessionId === deletedId ? null : prev))
          } else {
            setInspector(prev => (prev && prev.sessionId === deletedId ? null : prev))
          }
          const deletedNode =
            sessionByIdMap.get(deletedId) ??
            (deleteTargetFallbackRef.current?.id === deletedId
              ? deleteTargetFallbackRef.current
              : undefined)
          if (deletedNode?.title) {
            showToast(
              deletedNode.isGroup
                ? t('atlas.toast.deletedLounge', { title: deletedNode.title })
                : t('atlas.toast.deleted', { title: deletedNode.title }),
            )
          }
        }}
        onClose={closeDeleteTarget}
        t={t}
      />

      {/* 10. Subtle Top-Center Toast Pill */}
      {toastMsg && (
        <div className={cx(css.softToast, css.glass, css.popoverSurface)} role="status">
          <span className={css.toastDot} aria-hidden="true" />
          <span>{toastMsg}</span>
        </div>
      )}
    </section>
  )
})
