import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import {
  exportHtmlDownload,
  exportSvgAsPngDownload,
  exportSvgDownload,
  saveArtifactToWorkspaceOrDownload,
} from '../artifacts/export-utils.js'
import {
  loadArtifactRuntimesForKind,
  preflightRenderMermaid,
  type MermaidApiLike,
} from '../artifacts/runtime-loader.js'
import {
  buildArtifactSandboxSrcDoc,
  readActiveApsisThemePalette,
} from '../artifacts/sandbox-builder.js'
import type { ArtifactKind, ArtifactRuntimeBundle } from '../artifacts/types.js'
import type { ApsisServiceLookupLike } from '../chat/apsis-stores.js'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import type {
  ArchivedSessionHistoryPage,
  ArchivedSessionMessageItem,
} from '../navigation/ApsisArchivedSessionModal.js'
import { MOON_KIND_RGB, clamp, rgb01ToHex } from './atlasMath.js'
import {
  readAtlasWorkspaceFileBlobUrl,
  readAtlasWorkspaceFileText,
} from './atlasSessionBridge.js'
import type {
  AtlasInspectorState,
  AtlasMoonItem,
  AtlasSessionNode,
  AtlasWindowGeometry,
} from './atlasTypes.js'
import type { AtlasZoomRect } from './atlasZoomTransition.js'
import css from './ApsisAtlasInspector.module.css'

export const ATLAS_MIN_INSPECTOR_W = 320
export const ATLAS_MIN_INSPECTOR_H = 260

type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
const RESIZE_DIRS: readonly ResizeDir[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']

export interface ApsisAtlasInspectorProps {
  readonly ctx?: ApsisServiceLookupLike
  readonly inspector: AtlasInspectorState
  readonly session: AtlasSessionNode | null
  readonly drawerPinned: boolean
  /** Managed floating window geometry (x, y, w, h, z); falls back to internal state when omitted. */
  readonly geometry?: AtlasWindowGeometry
  readonly focused?: boolean
  readonly onFocus?: () => void
  readonly onUpdateGeometry?: (
    next: Partial<Pick<AtlasWindowGeometry, 'x' | 'y' | 'w' | 'h'>>,
  ) => void
  readonly onBackToCluster?: (clusterMoon: AtlasMoonItem, session: AtlasSessionNode) => void
  readonly loadArchivedHistory?: (
    sessionId: string,
    options?: { readonly beforeSeq?: number },
  ) => Promise<ArchivedSessionHistoryPage>
  readonly onSelectClusterItem: (
    moon: AtlasMoonItem,
    session: AtlasSessionNode,
    parentCluster?: AtlasMoonItem,
  ) => void
  readonly onOpenSessionWindow: (sessionId: string) => void
  readonly onOpenArtifactInFocus?: (
    sessionId: string,
    moon: AtlasMoonItem,
    sourceRect?: AtlasZoomRect,
  ) => void
  readonly onRestoreArchived?: (sessionId: string) => void | Promise<void>
  readonly onRestoreAndOpenArchived?: (sessionId: string) => void | Promise<void>
  readonly onRequestDeleteSession?: (session: AtlasSessionNode) => void
  readonly onClose: () => void
  readonly fetchImpl?: typeof fetch
  readonly mermaidApi?: MermaidApiLike
  readonly t?: ShellTranslate
}

const CLOSE_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <path d="M6 6l12 12M18 6 6 18" />
  </svg>
)

const EXPAND_FOCUS_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
  </svg>
)

const BACK_ICON = (
  <svg viewBox="0 0 24 24" className={css.iconSvg} aria-hidden="true">
    <path d="M15 18l-6-6 6-6" />
  </svg>
)

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

function resizeDirClass(dir: ResizeDir): string {
  switch (dir) {
    case 'n':
      return css.rzN!
    case 's':
      return css.rzS!
    case 'e':
      return css.rzE!
    case 'w':
      return css.rzW!
    case 'ne':
      return css.rzNe!
    case 'nw':
      return css.rzNw!
    case 'se':
      return css.rzSe!
    case 'sw':
      return css.rzSw!
  }
}

function moonTypeLabel(type: AtlasMoonItem['type'], t: ShellTranslate): string {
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

function defaultFilenameForKind(name: string, kind: ArtifactKind): string {
  const safeBase = name.replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '') || 'artifact'
  const extMap: Readonly<Record<ArtifactKind, string>> = {
    html: '.html',
    svg: '.svg',
    mermaid: '.mmd',
    react: '.tsx',
    markdown: '.md',
  }
  const ext = extMap[kind]
  return safeBase.toLowerCase().endsWith(ext) ? safeBase : `${safeBase}${ext}`
}

function isSafeLocalMediaUrl(url: string | undefined): boolean {
  if (!url) return false
  const trimmed = url.trim().toLowerCase()
  return (
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:') ||
    (trimmed.startsWith('/') && !trimmed.startsWith('//'))
  )
}

function isSafeExternalHttpsUrl(url: string | undefined): boolean {
  if (!url) return false
  try {
    const parsed = new URL(url.trim())
    if (parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
      return false
    }
    return true
  } catch {
    return false
  }
}

type SaveBannerState =
  | null
  | { readonly tone: 'success' | 'info' | 'error'; readonly message: string }

export const ApsisAtlasInspector = memo(function ApsisAtlasInspector({
  ctx,
  inspector,
  session,
  drawerPinned,
  geometry: controlledGeom,
  focused = true,
  onFocus,
  onUpdateGeometry,
  onBackToCluster,
  loadArchivedHistory,
  onSelectClusterItem,
  onOpenSessionWindow,
  onOpenArtifactInFocus,
  onRestoreArchived,
  onRestoreAndOpenArchived,
  onRequestDeleteSession,
  onClose,
  fetchImpl,
  mermaidApi,
  t: providedT,
}: ApsisAtlasInspectorProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  const [localGeom, setLocalGeom] = useState<AtlasWindowGeometry>(() => ({
    x: drawerPinned ? 388 : 96,
    y: 92,
    w: 520,
    h: 460,
    z: 36,
  }))
  const geom = controlledGeom ?? localGeom
  const geomRef = useRef(geom)
  geomRef.current = geom

  const updateGeom = useCallback(
    (next: Partial<Pick<AtlasWindowGeometry, 'x' | 'y' | 'w' | 'h'>>) => {
      if (onUpdateGeometry) {
        onUpdateGeometry(next)
      } else {
        setLocalGeom(prev => ({
          ...prev,
          x: Math.max(0, Math.round(next.x ?? prev.x)),
          y: Math.max(0, Math.round(next.y ?? prev.y)),
          w: Math.max(ATLAS_MIN_INSPECTOR_W, Math.round(next.w ?? prev.w)),
          h: Math.max(ATLAS_MIN_INSPECTOR_H, Math.round(next.h ?? prev.h)),
        }))
      }
    },
    [onUpdateGeometry],
  )

  const [interacting, setInteracting] = useState(false)
  const cardRef = useRef<HTMLElement | null>(null)
  const activeGestureCleanupRef = useRef<(() => void) | null>(null)

  // Inline artifact preview state
  const [viewMode, setViewMode] = useState<'preview' | 'source'>('preview')
  const [allowExternalByKey, setAllowExternalByKey] = useState<Readonly<Record<string, boolean>>>({})
  const [runtimeState, setRuntimeState] = useState<{
    readonly kind: ArtifactKind | null
    readonly loading: boolean
    readonly error: string | null
    readonly bundle: ArtifactRuntimeBundle
  }>({ kind: null, loading: false, error: null, bundle: {} })
  const [copied, setCopied] = useState(false)
  const [exportBusy, setExportBusy] = useState(false)
  const [saveOpen, setSaveOpen] = useState(false)
  const [savePath, setSavePath] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveBanner, setSaveBanner] = useState<SaveBannerState>(null)

  // Image zoom state ('fit' or numeric multiplier 0.25..4) & per-media external HTTPS opt-in
  const [imgZoom, setImgZoom] = useState<'fit' | number>('fit')
  const [allowExternalMediaByKey, setAllowExternalMediaByKey] = useState<
    Readonly<Record<string, boolean>>
  >({})
  const saveSeqRef = useRef(0)

  // Workspace file / media lazy preview loader state
  const [fileTextState, setFileTextState] = useState<{
    readonly key: string
    readonly loading: boolean
    readonly text: string | null
    readonly truncated: boolean
  }>({ key: '', loading: false, text: null, truncated: false })
  const [mediaBlobState, setMediaBlobState] = useState<{
    readonly key: string
    readonly loading: boolean
    readonly url: string | null
  }>({ key: '', loading: false, url: null })

  // Archived session history state
  const [archMsgs, setArchMsgs] = useState<readonly ArchivedSessionMessageItem[]>([])
  const [archLoading, setArchLoading] = useState(false)
  const [archError, setArchError] = useState<string | null>(null)
  const [archBusy, setArchBusy] = useState(false)
  const reqSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const currentSessionIdRef = useRef<string | null>(session?.id ?? null)
  currentSessionIdRef.current = session?.id ?? null

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      activeGestureCleanupRef.current?.()
      activeGestureCleanupRef.current = null
    }
  }, [])

  const activeMoon = inspector && inspector.kind !== 'archive' ? inspector.moon : null
  const isMoon = inspector?.kind === 'moon'
  const sessionId = session?.id ?? null
  const inspectorIdentityKey = inspector
    ? `${inspector.kind}:${inspector.sessionId}:${inspector.kind === 'archive' ? '' : inspector.moon.id}`
    : ''

  // Always cancel any active drag/resize pointer gesture when inspector closes or switches target
  useEffect(() => {
    activeGestureCleanupRef.current?.()
    activeGestureCleanupRef.current = null
    setInteracting(false)
  }, [inspectorIdentityKey])

  // Resolve inline renderable Artifact payload (HTML / SVG / Mermaid / React / Markdown)
  const inlineArtifact = useMemo(() => {
    if (!isMoon || !activeMoon) return null
    const entry = activeMoon.artifactEntry
    const kind = entry?.kind ?? activeMoon.artifactKind
    const code = entry?.code ?? activeMoon.snippet ?? ''
    if (!kind || !code.trim()) return null
    return {
      id: entry?.id ?? activeMoon.id,
      kind,
      title: entry?.title ?? activeMoon.name,
      code,
      filename: entry?.filename ?? defaultFilenameForKind(activeMoon.name, kind),
      version: entry?.version ?? 1,
    }
  }, [isMoon, activeMoon])

  const hasInlineArtifact = inlineArtifact !== null
  const artifactKey = inlineArtifact && sessionId ? `${sessionId}::${inlineArtifact.id}` : ''
  const activeArtifactKeyRef = useRef(artifactKey)
  activeArtifactKeyRef.current = artifactKey
  const allowExternal = artifactKey ? allowExternalByKey[artifactKey] === true : false

  // Reset per-moon transient UI when switching targets
  useEffect(() => {
    setViewMode('preview')
    setImgZoom('fit')
    setCopied(false)
    setSaveOpen(false)
    setSaveBanner(null)
    if (inlineArtifact) {
      setSavePath(inlineArtifact.filename)
    } else {
      setSavePath('')
    }
  }, [activeMoon?.id, inlineArtifact?.id, inlineArtifact?.filename])

  // Lazily load offline runtimes only for `mermaid` and `react` artifacts
  const inlineArtifactKind = inlineArtifact?.kind ?? null
  useEffect(() => {
    if (!inlineArtifactKind) {
      setRuntimeState({ kind: null, loading: false, error: null, bundle: {} })
      return
    }
    if (inlineArtifactKind !== 'mermaid' && inlineArtifactKind !== 'react') {
      setRuntimeState({ kind: inlineArtifactKind, loading: false, error: null, bundle: {} })
      return
    }
    let cancelled = false
    setRuntimeState(prev =>
      prev.kind === inlineArtifactKind && !prev.error && Object.keys(prev.bundle).length > 0
        ? prev
        : { kind: inlineArtifactKind, loading: true, error: null, bundle: {} },
    )
    void loadArtifactRuntimesForKind(inlineArtifactKind, fetchImpl).then(
      bundle => {
        if (cancelled) return
        setRuntimeState({ kind: inlineArtifactKind, loading: false, error: null, bundle })
      },
      (err: unknown) => {
        if (cancelled) return
        setRuntimeState({
          kind: inlineArtifactKind,
          loading: false,
          error: err instanceof Error ? err.message : 'Failed to load offline runtime',
          bundle: {},
        })
      },
    )
    return () => {
      cancelled = true
    }
  }, [inlineArtifactKind, fetchImpl])

  const srcDoc = useMemo(() => {
    if (!inlineArtifact) return ''
    if (
      (inlineArtifact.kind === 'mermaid' || inlineArtifact.kind === 'react') &&
      (runtimeState.loading || runtimeState.kind !== inlineArtifact.kind || runtimeState.error)
    ) {
      return ''
    }
    return buildArtifactSandboxSrcDoc({
      kind: inlineArtifact.kind,
      code: inlineArtifact.code,
      title: inlineArtifact.title,
      allowExternal,
      runtimes: runtimeState.bundle,
      palette: readActiveApsisThemePalette(),
    })
  }, [inlineArtifact, allowExternal, runtimeState])

  // Load full workspace text for modified code/document moons (primitive deps so unrelated session updates never restart load)
  const codeFilePath = isMoon && activeMoon?.type === 'code' ? activeMoon.filePath : undefined
  const expectedCodeKey = sessionId && codeFilePath ? `${sessionId}::${codeFilePath}` : ''
  useEffect(() => {
    if (!sessionId || !codeFilePath || hasInlineArtifact) {
      setFileTextState({ key: '', loading: false, text: null, truncated: false })
      return
    }
    const key = `${sessionId}::${codeFilePath}`
    const abortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null
    let cancelled = false
    setFileTextState({ key, loading: true, text: null, truncated: false })
    void readAtlasWorkspaceFileText(ctx, sessionId, codeFilePath, abortCtrl?.signal).then(res => {
      if (cancelled) return
      setFileTextState({
        key,
        loading: false,
        text: res !== null ? res.text : null,
        truncated: Boolean(res?.truncated),
      })
    })
    return () => {
      cancelled = true
      abortCtrl?.abort()
    }
  }, [ctx, sessionId, codeFilePath, hasInlineArtifact])

  // Load workspace media bytes (image/video) whenever no safe local data:/blob: thumbnail exists
  const localThumbnailUrl =
    isMoon && activeMoon && isSafeLocalMediaUrl(activeMoon.thumbnailUrl)
      ? activeMoon.thumbnailUrl
      : undefined
  const externalThumbnailUrl =
    isMoon && activeMoon && !localThumbnailUrl && isSafeExternalHttpsUrl(activeMoon.thumbnailUrl)
      ? activeMoon.thumbnailUrl
      : undefined
  const mediaFilePath =
    isMoon &&
    activeMoon &&
    (activeMoon.type === 'image' || activeMoon.type === 'video') &&
    !localThumbnailUrl
      ? activeMoon.filePath
      : undefined
  const expectedMediaKey = sessionId && mediaFilePath ? `${sessionId}::${mediaFilePath}` : ''
  const mediaFallbackMime =
    activeMoon?.mimeType ?? (activeMoon?.type === 'video' ? 'video/mp4' : 'image/png')
  useEffect(() => {
    if (!sessionId || !mediaFilePath) {
      setMediaBlobState({ key: '', loading: false, url: null })
      return
    }
    const key = `${sessionId}::${mediaFilePath}`
    const abortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null
    let cancelled = false
    let ownedUrl: string | null = null
    setMediaBlobState({ key, loading: true, url: null })
    void readAtlasWorkspaceFileBlobUrl(
      ctx,
      sessionId,
      mediaFilePath,
      mediaFallbackMime,
      abortCtrl?.signal,
    ).then(url => {
      if (cancelled) {
        if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(url)
        }
        return
      }
      ownedUrl = url
      setMediaBlobState({ key, loading: false, url })
    })
    return () => {
      cancelled = true
      abortCtrl?.abort()
      if (ownedUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(ownedUrl)
      }
    }
  }, [ctx, sessionId, mediaFilePath, mediaFallbackMime])

  // Load archived history when inspecting Black Hole archived session
  const archiveSessionId = inspector?.kind === 'archive' ? inspector.sessionId : null
  useEffect(() => {
    const seq = ++reqSeqRef.current
    setArchMsgs([])
    setArchError(null)
    setArchBusy(false)
    if (!archiveSessionId || typeof loadArchivedHistory !== 'function') {
      setArchLoading(false)
      return
    }
    setArchLoading(true)
    void loadArchivedHistory(archiveSessionId).then(
      page => {
        if (reqSeqRef.current !== seq) return
        setArchMsgs(page.messages ?? [])
        setArchLoading(false)
      },
      () => {
        if (reqSeqRef.current !== seq) return
        setArchError(t('drawer.archived.loadFailed'))
        setArchLoading(false)
      },
    )
  }, [archiveSessionId, loadArchivedHistory, t])

  // ── Header Drag + 8-Direction Resize ──
  const handleHeaderPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      if ((event.target as HTMLElement | null)?.closest('button')) return
      event.preventDefault()
      onFocus?.()

      activeGestureCleanupRef.current?.()
      const pointerId = event.pointerId
      const startX = event.clientX
      const startY = event.clientY
      const ox = geomRef.current.x
      const oy = geomRef.current.y
      let lastDx = 0
      let lastDy = 0
      let moved = false
      let rafId: number | null = null

      const applyDragTransform = (): void => {
        rafId = null
        const el = cardRef.current
        if (el) {
          el.style.transform = `translate3d(${Math.round(lastDx)}px, ${Math.round(lastDy)}px, 0)`
        }
      }

      const onMove = (moveEv: PointerEvent): void => {
        if (moveEv.pointerId !== pointerId) return
        lastDx = moveEv.clientX - startX
        lastDy = moveEv.clientY - startY
        moved = true
        if (typeof requestAnimationFrame === 'function') {
          if (rafId === null) {
            rafId = requestAnimationFrame(applyDragTransform)
          }
        } else {
          applyDragTransform()
        }
      }
      const cleanup = (commitPosition: boolean): void => {
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId)
          rafId = null
        }
        const el = cardRef.current
        if (el) {
          el.style.transform = ''
        }
        setInteracting(false)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        if (activeGestureCleanupRef.current === cancelCleanup) {
          activeGestureCleanupRef.current = null
        }
        if (commitPosition && moved) {
          updateGeom({
            x: ox + lastDx,
            y: oy + lastDy,
          })
        }
      }
      const cancelCleanup = (): void => cleanup(false)
      const onUp = (upEv: PointerEvent): void => {
        if (upEv.pointerId !== pointerId) return
        cleanup(true)
      }
      setInteracting(true)
      activeGestureCleanupRef.current = cancelCleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    },
    [onFocus, updateGeom],
  )

  const handleResizePointerDown = useCallback(
    (dir: ResizeDir) => (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      event.stopPropagation()
      event.preventDefault()
      onFocus?.()

      activeGestureCleanupRef.current?.()
      const pointerId = event.pointerId
      const startX = event.clientX
      const startY = event.clientY
      const ox = geomRef.current.x
      const oy = geomRef.current.y
      const ow = geomRef.current.w
      const oh = geomRef.current.h
      let pendingRect: { x: number; y: number; w: number; h: number } | null = null
      let rafId: number | null = null

      const flushResize = (): void => {
        rafId = null
        if (!pendingRect) return
        const next = pendingRect
        pendingRect = null
        updateGeom(next)
      }

      const onMove = (moveEv: PointerEvent): void => {
        if (moveEv.pointerId !== pointerId) return
        const dx = moveEv.clientX - startX
        const dy = moveEv.clientY - startY
        let nx = ox
        let ny = oy
        let nw = ow
        let nh = oh
        if (dir.includes('e')) nw = Math.max(ATLAS_MIN_INSPECTOR_W, ow + dx)
        if (dir.includes('s')) nh = Math.max(ATLAS_MIN_INSPECTOR_H, oh + dy)
        if (dir.includes('w')) {
          nw = Math.max(ATLAS_MIN_INSPECTOR_W, ow - dx)
          nx = ox + (ow - nw)
        }
        if (dir.includes('n')) {
          nh = Math.max(ATLAS_MIN_INSPECTOR_H, oh - dy)
          ny = oy + (oh - nh)
        }
        pendingRect = { x: nx, y: ny, w: nw, h: nh }
        if (typeof requestAnimationFrame === 'function') {
          if (rafId === null) {
            rafId = requestAnimationFrame(flushResize)
          }
        } else {
          flushResize()
        }
      }
      const cleanup = (flushFinal: boolean): void => {
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId)
          rafId = null
        }
        if (flushFinal && pendingRect) {
          flushResize()
        } else {
          pendingRect = null
        }
        setInteracting(false)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        if (activeGestureCleanupRef.current === cancelCleanup) {
          activeGestureCleanupRef.current = null
        }
      }
      const cancelCleanup = (): void => cleanup(false)
      const onUp = (upEv: PointerEvent): void => {
        if (upEv.pointerId !== pointerId) return
        cleanup(true)
      }
      setInteracting(true)
      activeGestureCleanupRef.current = cancelCleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    },
    [onFocus, updateGeom],
  )

  // ── Inline Artifact Actions ──
  const handleCopyText = useCallback(async (text: string) => {
    if (!text) return
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      }
      setCopied(true)
      setTimeout(() => {
        if (mountedRef.current) setCopied(false)
      }, 1600)
    } catch {
      // Ignore clipboard failures in restricted contexts
    }
  }, [])

  const resolveSvgForExport = useCallback(async (): Promise<string | null> => {
    if (!inlineArtifact) return null
    if (inlineArtifact.kind === 'svg') return inlineArtifact.code
    if (inlineArtifact.kind === 'mermaid') {
      const result = await preflightRenderMermaid(inlineArtifact.code, {
        theme: 'dark',
        ...(mermaidApi ? { mermaidApi } : {}),
      })
      return result.ok ? result.svg : null
    }
    return null
  }, [inlineArtifact, mermaidApi])

  const handleExportSvg = useCallback(async () => {
    if (!inlineArtifact || exportBusy) return
    setExportBusy(true)
    try {
      const svg = await resolveSvgForExport()
      if (!svg) {
        setSaveBanner({ tone: 'error', message: t('artifact.canvas.exportError') })
        return
      }
      exportSvgDownload(svg, inlineArtifact.filename)
    } catch {
      setSaveBanner({ tone: 'error', message: t('artifact.canvas.exportError') })
    } finally {
      if (mountedRef.current) setExportBusy(false)
    }
  }, [inlineArtifact, exportBusy, resolveSvgForExport, t])

  const handleExportPng = useCallback(async () => {
    if (!inlineArtifact || exportBusy) return
    setExportBusy(true)
    try {
      const svg = await resolveSvgForExport()
      if (!svg) {
        setSaveBanner({ tone: 'error', message: t('artifact.canvas.exportError') })
        return
      }
      await exportSvgAsPngDownload(svg, inlineArtifact.filename)
    } catch {
      setSaveBanner({ tone: 'error', message: t('artifact.canvas.exportError') })
    } finally {
      if (mountedRef.current) setExportBusy(false)
    }
  }, [inlineArtifact, exportBusy, resolveSvgForExport, t])

  const handleExportHtml = useCallback(() => {
    if (!inlineArtifact) return
    const htmlPayload =
      inlineArtifact.kind === 'html'
        ? inlineArtifact.code
        : srcDoc ||
          buildArtifactSandboxSrcDoc({
            kind: inlineArtifact.kind,
            code: inlineArtifact.code,
            title: inlineArtifact.title,
            allowExternal,
            runtimes: runtimeState.bundle,
            palette: readActiveApsisThemePalette(),
          })
    exportHtmlDownload(htmlPayload, inlineArtifact.filename)
  }, [inlineArtifact, srcDoc, allowExternal, runtimeState.bundle])

  const handleConfirmSave = useCallback(async () => {
    if (!inlineArtifact || !session || saving) return
    const reqSeq = ++saveSeqRef.current
    const targetKey = activeArtifactKeyRef.current
    setSaving(true)
    setSaveBanner(null)
    try {
      const result = await saveArtifactToWorkspaceOrDownload({
        sessionId: session.id,
        relativePath: savePath.trim() || inlineArtifact.filename,
        content: inlineArtifact.code,
        ...(fetchImpl ? { fetchImpl } : {}),
      })
      if (!mountedRef.current || saveSeqRef.current !== reqSeq || activeArtifactKeyRef.current !== targetKey) {
        return
      }
      if (result.status === 'saved') {
        setSaveBanner({
          tone: 'success',
          message: t('artifact.canvas.savedOk', { path: result.relativePath }),
        })
        setSaveOpen(false)
      } else if (result.status === 'downloaded') {
        setSaveBanner({
          tone: 'info',
          message: t('artifact.canvas.savedDownloadFallback', { path: result.relativePath }),
        })
        setSaveOpen(false)
      } else {
        setSaveBanner({
          tone: 'error',
          message: t('artifact.canvas.saveError', { message: result.message }),
        })
      }
    } finally {
      if (mountedRef.current && saveSeqRef.current === reqSeq) setSaving(false)
    }
  }, [inlineArtifact, session, saving, savePath, fetchImpl, t])

  const handleRestore = useCallback(async () => {
    if (!session || archBusy || !onRestoreArchived) return
    const targetId = session.id
    setArchBusy(true)
    setArchError(null)
    try {
      await onRestoreArchived(targetId)
      if (mountedRef.current && currentSessionIdRef.current === targetId) {
        onClose()
      }
    } catch {
      if (mountedRef.current && currentSessionIdRef.current === targetId) {
        setArchError(t('drawer.archived.actionFailed'))
      }
    } finally {
      if (mountedRef.current && currentSessionIdRef.current === targetId) {
        setArchBusy(false)
      }
    }
  }, [session, archBusy, onRestoreArchived, onClose, t])

  const handleRestoreAndOpen = useCallback(async () => {
    if (!session || archBusy) return
    const fn = onRestoreAndOpenArchived ?? onRestoreArchived
    if (!fn) return
    const targetId = session.id
    setArchBusy(true)
    setArchError(null)
    try {
      await fn(targetId)
      if (mountedRef.current && currentSessionIdRef.current === targetId) {
        onClose()
      }
    } catch {
      if (mountedRef.current && currentSessionIdRef.current === targetId) {
        setArchError(t('drawer.archived.actionFailed'))
      }
    } finally {
      if (mountedRef.current && currentSessionIdRef.current === targetId) {
        setArchBusy(false)
      }
    }
  }, [session, archBusy, onRestoreAndOpenArchived, onRestoreArchived, onClose, t])

  const handleImageWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>) => {
    event.stopPropagation()
    const base = typeof imgZoom === 'number' ? imgZoom : 1
    const factor = event.deltaY < 0 ? 1.15 : 0.87
    setImgZoom(clamp(Math.round(base * factor * 100) / 100, 0.25, 4))
  }, [imgZoom])

  if (!inspector || !session) return null

  const isCluster = inspector.kind === 'cluster'
  const isArchive = inspector.kind === 'archive'
  const fromCluster = inspector.kind === 'moon' ? inspector.fromCluster : undefined

  const titleText = isArchive ? session.title : inspector.moon.name
  const subtitleText = isArchive
    ? `${t('atlas.blackhole.archivedBadge')} · ${session.partnerName} · ${session.workspaceName}`
    : `${moonTypeLabel(inspector.moon.type, t)} · ${t('atlas.inspector.belongsTo', { title: session.title })}`

  const canOpenFocusCanvas =
    isMoon &&
    !session.archived &&
    !session.isGroup &&
    Boolean(onOpenArtifactInFocus && inspector.moon.artifactEntry)
  const canExportSvgPng =
    inlineArtifact !== null && (inlineArtifact.kind === 'svg' || inlineArtifact.kind === 'mermaid')

  const matchedMediaBlobUrl =
    mediaBlobState.key === expectedMediaKey ? mediaBlobState.url : null
  const externalMediaAllowed =
    inspectorIdentityKey !== '' && allowExternalMediaByKey[inspectorIdentityKey] === true
  const resolvedMediaUrl =
    localThumbnailUrl ??
    matchedMediaBlobUrl ??
    (externalMediaAllowed ? externalThumbnailUrl : null) ??
    null
  const needsExternalMediaOptIn =
    !localThumbnailUrl && !matchedMediaBlobUrl && Boolean(externalThumbnailUrl) && !externalMediaAllowed

  const effectiveImageUrl =
    isMoon && inspector.moon.type === 'image' ? resolvedMediaUrl : null
  const effectiveVideoUrl =
    isMoon && inspector.moon.type === 'video' ? resolvedMediaUrl : null
  const matchedFileText = fileTextState.key === expectedCodeKey ? fileTextState.text : null
  const matchedFileLoading = fileTextState.key === expectedCodeKey && fileTextState.loading
  const matchedFileTruncated = fileTextState.key === expectedCodeKey && fileTextState.truncated
  const effectiveCodeContent =
    matchedFileText !== null ? matchedFileText : isMoon ? (inspector.moon.snippet ?? null) : null

  const cardStyle: CSSProperties = {
    left: `${geom.x}px`,
    top: `${geom.y}px`,
    width: `${geom.w}px`,
    height: `${geom.h}px`,
    zIndex: geom.z,
  }

  return (
    <aside
      ref={cardRef}
      className={cx(css.card, focused && css.focused, interacting && css.interacting)}
      style={cardStyle}
      data-apsis-atlas-inspector={inspector.kind}
      data-focused={focused ? 'true' : 'false'}
      aria-label={titleText}
      onPointerDown={() => onFocus?.()}
    >
      <header className={css.head} onPointerDown={handleHeaderPointerDown}>
        <div className={css.headLeft}>
          {fromCluster && onBackToCluster && (
            <button
              type="button"
              className={css.iconBtn}
              data-atlas-inspector-act="back-cluster"
              aria-label={t('atlas.inspector.backToCluster')}
              title={t('atlas.inspector.backToCluster')}
              onClick={event => {
                event.stopPropagation()
                onBackToCluster(fromCluster, session)
              }}
            >
              {BACK_ICON}
            </button>
          )}
          <div className={css.titleWrap}>
            <div className={css.title} title={titleText}>
              {titleText}
            </div>
            <div className={css.sub} title={subtitleText}>
              {subtitleText}
            </div>
          </div>
        </div>

        <div className={css.headActions}>
          {canOpenFocusCanvas && onOpenArtifactInFocus && inspector.kind === 'moon' && (
            <button
              type="button"
              className={cx(css.iconBtn, css.focusBtn)}
              data-atlas-inspector-act="open-focus"
              aria-label={t('atlas.inspector.openInCanvas')}
              title={t('atlas.inspector.openInCanvas')}
              onClick={event => {
                event.stopPropagation()
                const r = cardRef.current?.getBoundingClientRect()
                const domRect: AtlasZoomRect | undefined =
                  r && r.width > 10 && r.height > 10
                    ? {
                        left: Math.round(r.left),
                        top: Math.round(r.top),
                        width: Math.round(r.width),
                        height: Math.round(r.height),
                      }
                    : undefined
                onOpenArtifactInFocus(session.id, inspector.moon, domRect)
              }}
            >
              {EXPAND_FOCUS_ICON}
            </button>
          )}
          <button
            type="button"
            className={css.iconBtn}
            data-atlas-inspector-act="close"
            aria-label={t('drawer.archived.close')}
            title={t('drawer.archived.close')}
            onClick={event => {
              event.stopPropagation()
              onClose()
            }}
          >
            {CLOSE_ICON}
          </button>
        </div>
      </header>

      {/* Inline Artifact Live Preview Toolbar */}
      {inlineArtifact && (
        <>
          <div className={css.toolbar} data-atlas-inspector-toolbar="artifact">
            <div className={css.toolbarGroup}>
              <div className={css.segmented} role="group">
                <button
                  type="button"
                  className={css.segBtn}
                  aria-pressed={viewMode === 'preview'}
                  data-atlas-inspector-mode="preview"
                  onClick={() => setViewMode('preview')}
                >
                  {t('artifact.canvas.modePreview')}
                </button>
                <button
                  type="button"
                  className={css.segBtn}
                  aria-pressed={viewMode === 'source'}
                  data-atlas-inspector-mode="source"
                  onClick={() => setViewMode('source')}
                >
                  {t('artifact.canvas.modeSource')}
                </button>
              </div>
              <button
                type="button"
                className={cx(css.toolBtn, allowExternal && css.toolBtnWarn)}
                aria-pressed={allowExternal}
                title={
                  allowExternal
                    ? t('artifact.canvas.externalTooltipOn')
                    : t('artifact.canvas.externalTooltipOff')
                }
                data-atlas-inspector-external={allowExternal ? 'on' : 'off'}
                onClick={() =>
                  setAllowExternalByKey(prev => ({ ...prev, [artifactKey]: !allowExternal }))
                }
              >
                {allowExternal ? t('artifact.canvas.externalOn') : t('artifact.canvas.externalOff')}
              </button>
            </div>

            <div className={css.toolbarGroup}>
              {canExportSvgPng ? (
                <>
                  <button
                    type="button"
                    className={css.toolBtn}
                    disabled={exportBusy}
                    onClick={() => void handleExportSvg()}
                  >
                    {t('artifact.canvas.exportSvg')}
                  </button>
                  <button
                    type="button"
                    className={css.toolBtn}
                    disabled={exportBusy}
                    onClick={() => void handleExportPng()}
                  >
                    {t('artifact.canvas.exportPng')}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={css.toolBtn}
                  onClick={handleExportHtml}
                >
                  {t('artifact.canvas.exportHtml')}
                </button>
              )}
              <button
                type="button"
                className={css.toolBtn}
                onClick={() => void handleCopyText(inlineArtifact.code)}
              >
                {copied ? t('artifact.canvas.copied') : t('artifact.canvas.copySource')}
              </button>
              <button
                type="button"
                className={css.toolBtn}
                aria-expanded={saveOpen}
                onClick={() => setSaveOpen(prev => !prev)}
              >
                {t('artifact.canvas.saveWorkspace')}
              </button>
            </div>
          </div>

          {saveOpen && (
            <div className={css.saveBar}>
              <input
                type="text"
                className={css.saveInput}
                value={savePath}
                placeholder={t('artifact.canvas.savePathPlaceholder')}
                aria-label={t('artifact.canvas.savePathPlaceholder')}
                onChange={e => setSavePath(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') void handleConfirmSave()
                  else if (e.key === 'Escape') setSaveOpen(false)
                }}
              />
              <button
                type="button"
                className={css.toolBtn}
                disabled={saving}
                onClick={() => void handleConfirmSave()}
              >
                {saving ? t('artifact.canvas.saving') : t('artifact.canvas.saveConfirm')}
              </button>
              <button
                type="button"
                className={css.toolBtn}
                disabled={saving}
                onClick={() => setSaveOpen(false)}
              >
                {t('artifact.canvas.saveCancel')}
              </button>
            </div>
          )}

          {saveBanner && (
            <div
              className={cx(
                css.statusBar,
                saveBanner.tone === 'error' && css.statusError,
                saveBanner.tone === 'success' && css.statusSuccess,
              )}
              role="status"
            >
              {saveBanner.message}
            </div>
          )}
        </>
      )}

      {/* Image Zoom Toolbar */}
      {isMoon && inspector.moon.type === 'image' && effectiveImageUrl && (
        <div className={css.toolbar} data-atlas-inspector-toolbar="image">
          <div className={css.toolbarGroup}>
            <button
              type="button"
              className={cx(css.toolBtn, imgZoom === 'fit' && css.toolBtnActive)}
              onClick={() => setImgZoom('fit')}
            >
              {t('atlas.inspector.zoomFit')}
            </button>
            <button
              type="button"
              className={cx(css.toolBtn, imgZoom === 1 && css.toolBtnActive)}
              onClick={() => setImgZoom(1)}
            >
              1:1
            </button>
            <button
              type="button"
              className={css.toolBtn}
              aria-label={t('atlas.inspector.zoomOut')}
              onClick={() =>
                setImgZoom(prev => clamp(Math.round(((typeof prev === 'number' ? prev : 1) * 0.8) * 100) / 100, 0.25, 4))
              }
            >
              −
            </button>
            <span className={css.zoomReadout}>
              {imgZoom === 'fit' ? t('atlas.inspector.zoomFit') : `${Math.round(imgZoom * 100)}%`}
            </span>
            <button
              type="button"
              className={css.toolBtn}
              aria-label={t('atlas.inspector.zoomIn')}
              onClick={() =>
                setImgZoom(prev => clamp(Math.round(((typeof prev === 'number' ? prev : 1) * 1.25) * 100) / 100, 0.25, 4))
              }
            >
              +
            </button>
          </div>
        </div>
      )}

      <div
        className={cx(css.body, inlineArtifact && viewMode === 'preview' && css.bodyStage)}
        data-atlas-inspector-body="true"
      >
        {isCluster && inspector.moon.items && (
          <div className={css.list}>
            {inspector.moon.items.map(item => {
              const dotColor = rgb01ToHex(MOON_KIND_RGB[item.type] ?? MOON_KIND_RGB.code)
              return (
                <button
                  key={item.id}
                  type="button"
                  className={css.listItem}
                  onClick={() => onSelectClusterItem(item, session, inspector.moon)}
                >
                  <span
                    className={css.itemDot}
                    style={{ backgroundColor: dotColor }}
                    aria-hidden="true"
                  />
                  <div className={css.itemMain}>
                    <div className={css.itemName}>{item.name}</div>
                    <div className={css.itemMeta}>
                      {moonTypeLabel(item.type, t)}
                      {item.detail ? ` · ${item.detail}` : ''}
                    </div>
                  </div>
                </button>
              )
            })}
          </div>
        )}

        {/* Inline Live Artifact Sandbox Preview / Source */}
        {inlineArtifact && (
          viewMode === 'source' ? (
            <pre className={css.code} data-atlas-inspector-source="true">
              <code>{inlineArtifact.code}</code>
            </pre>
          ) : runtimeState.loading ? (
            <div className={css.centerState}>
              <p className={css.desc}>{t('artifact.canvas.loadingRuntime')}</p>
            </div>
          ) : runtimeState.error ? (
            <div className={css.centerState}>
              <p className={css.errorText}>
                {t('artifact.canvas.runtimeError', { message: runtimeState.error })}
              </p>
            </div>
          ) : (
            <div className={css.sandboxWrap}>
              <iframe
                className={css.sandboxIframe}
                // SECURITY INVARIANT: NEVER add `allow-same-origin`.
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                srcDoc={srcDoc}
                title={t('artifact.canvas.iframeTitle', { title: inlineArtifact.title })}
                data-apsis-atlas-inline-iframe="true"
              />
              {interacting && <div className={css.dragShield} aria-hidden="true" />}
            </div>
          )
        )}

        {/* Non-artifact Moons: Image / Video / Modified Code File */}
        {isMoon && !inlineArtifact && (
          <>
            {inspector.moon.type === 'image' && (
              effectiveImageUrl ? (
                <div
                  className={css.imageViewport}
                  onWheel={handleImageWheel}
                  data-atlas-inspector-image="true"
                >
                  <img
                    src={effectiveImageUrl}
                    alt={inspector.moon.name}
                    className={imgZoom === 'fit' ? css.imgFit : css.imgZoomed}
                    style={
                      typeof imgZoom === 'number'
                        ? { transform: `scale(${imgZoom})`, transformOrigin: 'top left' }
                        : undefined
                    }
                  />
                </div>
              ) : mediaBlobState.key === expectedMediaKey && mediaBlobState.loading ? (
                <p className={css.desc} aria-busy="true">
                  {t('atlas.inspector.loadingPreview')}
                </p>
              ) : needsExternalMediaOptIn ? (
                <div className={css.centerState}>
                  <button
                    type="button"
                    className={css.toolBtn}
                    data-atlas-inspector-external-media="true"
                    onClick={() =>
                      setAllowExternalMediaByKey(prev => ({ ...prev, [inspectorIdentityKey]: true }))
                    }
                  >
                    {t('artifact.canvas.externalOn')}
                  </button>
                </div>
              ) : null
            )}

            {inspector.moon.type === 'video' && (
              effectiveVideoUrl ? (
                <div className={css.videoWrap} data-atlas-inspector-video="true">
                  <video
                    src={effectiveVideoUrl}
                    className={css.videoPlayer}
                    controls
                    playsInline
                  />
                </div>
              ) : mediaBlobState.key === expectedMediaKey && mediaBlobState.loading ? (
                <p className={css.desc} aria-busy="true">
                  {t('atlas.inspector.loadingPreview')}
                </p>
              ) : needsExternalMediaOptIn ? (
                <div className={css.centerState}>
                  <button
                    type="button"
                    className={css.toolBtn}
                    data-atlas-inspector-external-media="true"
                    onClick={() =>
                      setAllowExternalMediaByKey(prev => ({ ...prev, [inspectorIdentityKey]: true }))
                    }
                  >
                    {t('artifact.canvas.externalOn')}
                  </button>
                </div>
              ) : null
            )}

            {inspector.moon.filePath && (
              <div className={css.metaRow}>
                <code className={css.pathText} title={inspector.moon.filePath}>
                  {inspector.moon.filePath}
                </code>
                <div className={css.metaRight}>
                  {(inspector.moon.addedLines || inspector.moon.deletedLines) ? (
                    <span className={css.diffStat}>
                      <span className={css.diffAdd}>+{inspector.moon.addedLines ?? 0}</span>
                      <span> / </span>
                      <span className={css.diffDel}>-{inspector.moon.deletedLines ?? 0}</span>
                    </span>
                  ) : null}
                  {effectiveCodeContent && (
                    <button
                      type="button"
                      className={css.toolBtn}
                      onClick={() => void handleCopyText(effectiveCodeContent)}
                    >
                      {copied ? t('artifact.canvas.copied') : t('artifact.canvas.copySource')}
                    </button>
                  )}
                </div>
              </div>
            )}

            {inspector.moon.type === 'code' && matchedFileLoading ? (
              <p className={css.desc} aria-busy="true">
                {t('atlas.inspector.loadingFile')}
              </p>
            ) : effectiveCodeContent !== null ? (
              <>
                <pre className={css.code} data-atlas-inspector-code="true">
                  <code>{effectiveCodeContent}</code>
                </pre>
                {matchedFileTruncated && (
                  <p className={css.truncatedNote}>{t('atlas.inspector.fileTruncated')}</p>
                )}
              </>
            ) : (
              <p className={css.desc}>
                {inspector.moon.detail || t('atlas.inspector.defaultMoonDesc')}
              </p>
            )}
          </>
        )}

        {isArchive && (
          <>
            {archError && (
              <p className={css.errorText} role="alert">
                {archError}
              </p>
            )}
            {archLoading ? (
              <p className={css.desc} aria-busy="true">
                {t('drawer.archived.loading')}
              </p>
            ) : archMsgs.length === 0 ? (
              <p className={css.desc}>
                {session.preview || t('drawer.archived.empty')}
              </p>
            ) : (
              <div className={css.archiveMsgs}>
                {archMsgs.slice(-10).map(msg => (
                  <div key={msg.id} className={css.archiveMsg}>
                    <span className={css.archiveRole}>
                      {msg.role === 'user'
                        ? t('drawer.archived.roleUser')
                        : t('drawer.archived.roleAssistant')}
                    </span>
                    <p className={css.archiveText}>{msg.text}</p>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      {!isCluster && !(isMoon && session.archived) && (
        <footer className={css.foot}>
          {isMoon && !session.archived && (
            <>
              <button
                type="button"
                className={css.btnGhost}
                onClick={() => onOpenSessionWindow(session.id)}
              >
                {t('atlas.inspector.openWindow')}
              </button>
              {canOpenFocusCanvas && onOpenArtifactInFocus && (
                <button
                  type="button"
                  className={css.btnGhost}
                  onClick={() => {
                    const r = cardRef.current?.getBoundingClientRect()
                    const domRect: AtlasZoomRect | undefined =
                      r && r.width > 10 && r.height > 10
                        ? {
                            left: Math.round(r.left),
                            top: Math.round(r.top),
                            width: Math.round(r.width),
                            height: Math.round(r.height),
                          }
                        : undefined
                    onOpenArtifactInFocus(session.id, inspector.moon, domRect)
                  }}
                >
                  {t('atlas.inspector.openInCanvas')}
                </button>
              )}
            </>
          )}

          {isArchive && (
            <>
              {onRequestDeleteSession && !session.isGroup && (
                <button
                  type="button"
                  className={css.btnDanger}
                  disabled={archBusy}
                  onClick={() => onRequestDeleteSession(session)}
                >
                  {t('drawer.action.deletePermanent')}
                </button>
              )}
              {onRestoreArchived && (
                <button
                  type="button"
                  className={css.btnGhost}
                  disabled={archBusy}
                  onClick={() => void handleRestore()}
                >
                  {t('atlas.blackhole.restoreSystem')}
                </button>
              )}
              {(onRestoreAndOpenArchived || onRestoreArchived) && (
                <button
                  type="button"
                  className={css.btnWarm}
                  disabled={archBusy}
                  onClick={() => void handleRestoreAndOpen()}
                >
                  {t('drawer.action.restoreAndOpen')}
                </button>
              )}
            </>
          )}
        </footer>
      )}

      {RESIZE_DIRS.map(dir => (
        <div
          key={dir}
          className={cx(css.rz, resizeDirClass(dir))}
          data-atlas-inspector-resize={dir}
          onPointerDown={handleResizePointerDown(dir)}
        />
      ))}
    </aside>
  )
})
