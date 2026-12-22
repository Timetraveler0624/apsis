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
import { fnv1a32Hex } from '../artifacts/scanner.js'
import type {
  ArtifactKind,
  ArtifactRuntimeBundle,
  ArtifactViewportPreset,
} from '../artifacts/types.js'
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
import { ATLAS_WINDOW_BOTTOM_SAFE_PX } from './atlasWindowLayout.js'
import type { AtlasZoomRect } from './atlasZoomTransition.js'
import css from './ApsisAtlasInspector.module.css'

export const ATLAS_MIN_INSPECTOR_W = 320
export const ATLAS_MIN_INSPECTOR_H = 260

const VIEWPORT_TARGET_WIDTH: Readonly<Record<'tablet' | 'mobile', number>> = {
  tablet: 768,
  mobile: 390,
}
const STAGE_HORIZONTAL_GUTTER = 24
const MIN_DIAGRAM_ZOOM = 50
const MAX_DIAGRAM_ZOOM = 200
const DIAGRAM_ZOOM_STEP = 25

type InspectorBackdropMode = 'theme' | 'light'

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
  /** True while any sibling floating window is actively being dragged/resized so preview iframes stay shielded. */
  readonly globalDragging?: boolean
  /** True when the inspected moon's owning session already has an open floating window, hiding redundant footer button. */
  readonly sessionWindowOpen?: boolean
  readonly onInteractionChange?: (interacting: boolean) => void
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

const MORE_ICON = (
  <svg viewBox="0 0 16 16" className={css.btnIcon} fill="currentColor" aria-hidden="true">
    <circle cx="3.5" cy="8" r="1.15" />
    <circle cx="8" cy="8" r="1.15" />
    <circle cx="12.5" cy="8" r="1.15" />
  </svg>
)

function resolveLightCanvasBackdropColor(): string {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function' || !document.body) {
    return 'Canvas'
  }
  const probe = document.createElement('div')
  probe.style.colorScheme = 'light'
  probe.style.backgroundColor = 'Canvas'
  probe.style.position = 'fixed'
  probe.style.visibility = 'hidden'
  probe.style.pointerEvents = 'none'
  document.body.appendChild(probe)
  try {
    const resolved = getComputedStyle(probe).backgroundColor
    return resolved && !resolved.endsWith(', 0)') && resolved !== 'transparent' ? resolved : 'Canvas'
  } finally {
    probe.remove()
  }
}

function inferArtifactKindFromFilePath(filePath: string | undefined): ArtifactKind | null {
  if (!filePath) return null
  const lower = filePath.trim().toLowerCase()
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html'
  if (lower.endsWith('.svg')) return 'svg'
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'markdown'
  if (lower.endsWith('.mmd') || lower.endsWith('.mermaid')) return 'mermaid'
  return null
}

function trySetPointerCapture(el: Element | null | undefined, pointerId: number): boolean {
  if (!el || typeof (el as HTMLElement).setPointerCapture !== 'function') return false
  try {
    ;(el as HTMLElement).setPointerCapture(pointerId)
    return true
  } catch {
    return false
  }
}

function tryReleasePointerCapture(el: Element | null | undefined, pointerId: number): void {
  if (!el || typeof (el as HTMLElement).releasePointerCapture !== 'function') return
  try {
    if (
      typeof (el as HTMLElement).hasPointerCapture !== 'function' ||
      (el as HTMLElement).hasPointerCapture(pointerId)
    ) {
      ;(el as HTMLElement).releasePointerCapture(pointerId)
    }
  } catch {
    // Ignore pointer capture release errors after detach
  }
}

function readInspectorStageBounds(
  el: HTMLElement | null,
): { readonly width: number; readonly height: number } | null {
  const parent = el?.parentElement
  if (parent && typeof parent.getBoundingClientRect === 'function') {
    const r = parent.getBoundingClientRect()
    if (Number.isFinite(r.width) && r.width > 0 && Number.isFinite(r.height) && r.height > 0) {
      return { width: r.width, height: r.height }
    }
  }
  if (typeof window !== 'undefined' && window.innerWidth > 0 && window.innerHeight > 0) {
    return { width: window.innerWidth, height: window.innerHeight }
  }
  return null
}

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
  globalDragging = false,
  sessionWindowOpen = false,
  onInteractionChange,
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
  const headRef = useRef<HTMLElement | null>(null)
  const moreWrapRef = useRef<HTMLDivElement | null>(null)
  const activeGestureCleanupRef = useRef<(() => void) | null>(null)
  const onInteractionChangeRef = useRef(onInteractionChange)
  onInteractionChangeRef.current = onInteractionChange
  const interactingStateRef = useRef(false)
  const setInteractingTracked = useCallback((next: boolean) => {
    setInteracting(next)
    if (interactingStateRef.current !== next) {
      interactingStateRef.current = next
      onInteractionChangeRef.current?.(next)
    }
  }, [])

  // Inline artifact preview state (aligned with UX-4 R2-E ArtifactCanvasTab)
  const [viewMode, setViewMode] = useState<'preview' | 'source'>('preview')
  const [viewport, setViewport] = useState<ArtifactViewportPreset>('desktop')
  const [backdrop, setBackdrop] = useState<InspectorBackdropMode>('theme')
  const [diagramZoom, setDiagramZoom] = useState<number>(100)
  const [moreOpen, setMoreOpen] = useState(false)
  const [runtimeRetrySeq, setRuntimeRetrySeq] = useState(0)
  const [themeTick, setThemeTick] = useState(0)
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null)
  const [stageSize, setStageSize] = useState<{ readonly width: number; readonly height: number }>({
    width: 0,
    height: 0,
  })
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

  // Image zoom state ('fit' or numeric multiplier 0.25..4) & natural dimensions for sizer box
  const [imgZoom, setImgZoom] = useState<'fit' | number>('fit')
  const [imgNaturalSize, setImgNaturalSize] = useState<{
    readonly width: number
    readonly height: number
  } | null>(null)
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
      if (interactingStateRef.current) {
        interactingStateRef.current = false
        onInteractionChangeRef.current?.(false)
      }
    }
  }, [])

  // Observe live Apsis theme changes (`data-apsis-theme`) so sandboxed previews & Mermaid repaint live.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver !== 'function') return
    const target =
      document.querySelector('[data-apsis-root-shell]') ??
      document.querySelector('[data-apsis-theme]') ??
      document.documentElement
    if (!target) return
    const observer = new MutationObserver(() => {
      setThemeTick(tick => tick + 1)
    })
    observer.observe(target, { attributes: true, attributeFilter: ['data-apsis-theme', 'class'] })
    return () => {
      observer.disconnect()
    }
  }, [])

  // Dismiss compact `More` popover on outside pointerdown, Escape, or window blur (iframe focus).
  useEffect(() => {
    if (!moreOpen || typeof document === 'undefined') return
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null
      if (moreWrapRef.current && target && !moreWrapRef.current.contains(target)) {
        setMoreOpen(false)
      }
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setMoreOpen(false)
    }
    const onBlur = () => setMoreOpen(false)
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    const canListenWindow =
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function' &&
      typeof window.removeEventListener === 'function'
    if (canListenWindow) {
      window.addEventListener('blur', onBlur)
    }
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
      if (canListenWindow) {
        window.removeEventListener('blur', onBlur)
      }
    }
  }, [moreOpen])

  // Track preview stage dimensions for proportional viewport scaling & diagram zoom sizer box.
  useEffect(() => {
    if (!stageEl) return
    const measure = () => {
      const w = stageEl.clientWidth
      const h = stageEl.clientHeight
      if (Number.isFinite(w) && w > 0) {
        const nextH = Number.isFinite(h) && h > 0 ? h : 0
        setStageSize(prev => (prev.width === w && prev.height === nextH ? prev : { width: w, height: nextH }))
      }
    }
    measure()
    if (typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(measure)
    ro.observe(stageEl)
    return () => {
      ro.disconnect()
    }
  }, [stageEl, viewMode, viewport, runtimeState.loading, runtimeState.error, geom.w, geom.h])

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
    setInteractingTracked(false)
  }, [inspectorIdentityKey, setInteractingTracked])

  // Resolve direct inline renderable Artifact payload (HTML / SVG / Mermaid / React / Markdown)
  const directInlineArtifact = useMemo(() => {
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
      truncated: false,
      sourceKind: 'artifact' as const,
    }
  }, [isMoon, activeMoon])

  // Load workspace text for code / deliverables/presented file moons without a direct inline artifact payload
  // (including `.svg` deliverables even if classified as `'image'` so they promote into the full SVG vector toolbar: `P2-11`).
  const isSvgWorkspaceFile = Boolean(
    activeMoon?.filePath && activeMoon.filePath.trim().toLowerCase().endsWith('.svg'),
  )
  const readableFilePath =
    isMoon &&
    activeMoon &&
    activeMoon.filePath &&
    !directInlineArtifact &&
    activeMoon.type !== 'cluster' &&
    activeMoon.type !== 'video' &&
    (activeMoon.type !== 'image' || isSvgWorkspaceFile)
      ? activeMoon.filePath
      : undefined
  const expectedCodeKey = sessionId && readableFilePath ? `${sessionId}::${readableFilePath}` : ''
  // Include `inspector` reference in deps so re-opening or re-selecting a workspace file moon
  // always fetches fresh V2 content from disk and refreshes its content hash (`R2-P1-03`).
  useEffect(() => {
    if (!sessionId || !readableFilePath) {
      setFileTextState({ key: '', loading: false, text: null, truncated: false })
      return
    }
    const key = `${sessionId}::${readableFilePath}`
    const abortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null
    let cancelled = false
    setFileTextState({ key, loading: true, text: null, truncated: false })
    void readAtlasWorkspaceFileText(ctx, sessionId, readableFilePath, abortCtrl?.signal).then(res => {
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
  }, [ctx, sessionId, readableFilePath, inspector])

  const matchedFileText = fileTextState.key === expectedCodeKey ? fileTextState.text : null
  const matchedFileLoading = fileTextState.key === expectedCodeKey && fileTextState.loading
  const matchedFileTruncated = fileTextState.key === expectedCodeKey && fileTextState.truncated

  // Option B: Promote loaded renderable `deliverables/presented` file moons (.html/.svg/.md/.mmd) to inline preview
  // while strictly preserving `truncated` so truncated reads can NEVER overwrite the full workspace file (`UX6-P0-01`).
  const inlineArtifact = useMemo(() => {
    if (directInlineArtifact) return directInlineArtifact
    if (!isMoon || !activeMoon || !readableFilePath || matchedFileText === null || !matchedFileText.trim()) {
      return null
    }
    const inferredKind = inferArtifactKindFromFilePath(readableFilePath)
    if (!inferredKind) return null
    return {
      id: `file-${activeMoon.id}`,
      kind: inferredKind,
      title: activeMoon.name,
      code: matchedFileText,
      filename: readableFilePath,
      version: 1,
      truncated: matchedFileTruncated,
      sourceKind: 'file' as const,
    }
  }, [directInlineArtifact, isMoon, activeMoon, readableFilePath, matchedFileText, matchedFileTruncated])

  const isWorkspaceFileBacked = inlineArtifact?.sourceKind === 'file'
  const isTruncatedInlineFile = Boolean(inlineArtifact?.truncated)
  // Key file-moon external-resource opt-in by content hash so rewritten files at the same path
  // NEVER inherit stale external-network permissions (`UX6-P1-05`).
  const artifactKey = useMemo(() => {
    if (!inlineArtifact || !sessionId) return ''
    if (inlineArtifact.sourceKind === 'file') {
      return `${sessionId}::${inlineArtifact.id}::${fnv1a32Hex(inlineArtifact.code)}`
    }
    return `${sessionId}::${inlineArtifact.id}`
  }, [inlineArtifact, sessionId])
  const activeArtifactKeyRef = useRef(artifactKey)
  activeArtifactKeyRef.current = artifactKey
  const allowExternal = artifactKey ? allowExternalByKey[artifactKey] === true : false

  // Close save bar immediately when inspecting a workspace-backed or truncated file preview (`R2-P1-03`)
  useEffect(() => {
    if ((isWorkspaceFileBacked || isTruncatedInlineFile) && saveOpen) {
      setSaveOpen(false)
    }
  }, [isWorkspaceFileBacked, isTruncatedInlineFile, saveOpen])

  // Reset per-moon transient UI when switching targets
  useEffect(() => {
    setViewMode('preview')
    setViewport('desktop')
    setDiagramZoom(100)
    setMoreOpen(false)
    setImgZoom('fit')
    setImgNaturalSize(null)
    setCopied(false)
    setSaveOpen(false)
    setSaveBanner(null)
    setRuntimeRetrySeq(0)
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
      prev.kind === inlineArtifactKind &&
      !prev.error &&
      Object.keys(prev.bundle).length > 0 &&
      runtimeRetrySeq === 0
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
  }, [inlineArtifactKind, fetchImpl, runtimeRetrySeq])

  const srcDoc = useMemo(() => {
    void themeTick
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
      backdrop,
    })
  }, [inlineArtifact, allowExternal, runtimeState, backdrop, themeTick])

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
    !localThumbnailUrl &&
    !isSvgWorkspaceFile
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
      const captureTarget = headRef.current ?? event.currentTarget
      const captured = trySetPointerCapture(captureTarget, pointerId)
      const startX = event.clientX
      const startY = event.clientY
      const ox = geomRef.current.x
      const oy = geomRef.current.y
      let lastDx = 0
      let lastDy = 0
      let moved = false
      let rafId: number | null = null
      let finished = false

      const applyDragTransform = (): void => {
        rafId = null
        const el = cardRef.current
        if (el) {
          el.style.transform = `translate3d(${Math.round(lastDx)}px, ${Math.round(lastDy)}px, 0)`
        }
      }

      const cleanup = (finishMode: 'commit' | 'revert' | 'abort'): void => {
        if (finished) return
        finished = true
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId)
          rafId = null
        }
        if (captured) {
          tryReleasePointerCapture(captureTarget, pointerId)
        }
        const el = cardRef.current
        if (el) {
          el.style.transform = ''
        }
        setInteractingTracked(false)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('keydown', onEsc, true)
        window.removeEventListener('blur', onBlur)
        if (activeGestureCleanupRef.current === abortCleanup) {
          activeGestureCleanupRef.current = null
        }
        if (finishMode === 'commit' && moved) {
          updateGeom({
            x: ox + lastDx,
            y: oy + lastDy,
          })
        }
      }

      const onMove = (moveEv: PointerEvent): void => {
        if (moveEv.pointerId !== pointerId) return
        if (typeof moveEv.buttons === 'number' && moveEv.buttons === 0) {
          cleanup('commit')
          return
        }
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
      const abortCleanup = (): void => cleanup('abort')
      const onUp = (upEv: PointerEvent): void => {
        if (upEv.pointerId !== pointerId) return
        cleanup('commit')
      }
      const onCancel = (cancelEv: PointerEvent): void => {
        if (cancelEv.pointerId !== pointerId) return
        cleanup('revert')
      }
      const onEsc = (keyEv: KeyboardEvent): void => {
        const legacyCode = (keyEv as KeyboardEvent & { readonly keyCode?: number }).keyCode
        if (keyEv.isComposing || legacyCode === 229) return
        if (keyEv.key === 'Escape') {
          keyEv.preventDefault()
          keyEv.stopPropagation()
          keyEv.stopImmediatePropagation?.()
          cleanup('revert')
        }
      }
      const onBlur = (): void => {
        cleanup('revert')
      }
      setInteractingTracked(true)
      activeGestureCleanupRef.current = abortCleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('keydown', onEsc, { capture: true })
      window.addEventListener('blur', onBlur)
    },
    [onFocus, setInteractingTracked, updateGeom],
  )

  const handleResizePointerDown = useCallback(
    (dir: ResizeDir) => (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      event.stopPropagation()
      event.preventDefault()
      onFocus?.()

      activeGestureCleanupRef.current?.()
      const pointerId = event.pointerId
      const captureTarget = event.currentTarget
      const captured = trySetPointerCapture(captureTarget, pointerId)
      const startX = event.clientX
      const startY = event.clientY
      const ox = geomRef.current.x
      const oy = geomRef.current.y
      const ow = geomRef.current.w
      const oh = geomRef.current.h
      const rightAnchor = ox + ow
      const bottomAnchor = oy + oh
      const stageBounds = readInspectorStageBounds(cardRef.current)
      const minLeft = Math.min(ox, 8)
      const minTop = Math.min(oy, 56)
      let latestRect: { x: number; y: number; w: number; h: number } | null = null
      let rafId: number | null = null
      let finished = false
      cardRef.current?.setAttribute('data-atlas-resizing', 'true')

      const applyDomResizePreview = (rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }): void => {
        const el = cardRef.current
        if (!el) return
        el.style.left = `${Math.round(rect.x)}px`
        el.style.top = `${Math.round(rect.y)}px`
        el.style.width = `${Math.round(rect.w)}px`
        el.style.height = `${Math.round(rect.h)}px`
      }

      const flushPreview = (): void => {
        rafId = null
        if (!latestRect) return
        applyDomResizePreview(latestRect)
      }

      const cleanup = (finishMode: 'commit' | 'revert' | 'abort'): void => {
        if (finished) return
        finished = true
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId)
          rafId = null
        }
        if (captured) {
          tryReleasePointerCapture(captureTarget, pointerId)
        }
        cardRef.current?.removeAttribute('data-atlas-resizing')
        if (finishMode === 'commit') {
          // ALWAYS reset DOM inline preview styles back to canonical pre-gesture props BEFORE
          // committing so a boundary clamp returning unchanged `geometry` never leaves stale
          // out-of-bounds preview styles stuck on the DOM (`R2-P2-03`).
          applyDomResizePreview({ x: ox, y: oy, w: ow, h: oh })
          if (latestRect) {
            updateGeom(latestRect)
          }
        } else {
          applyDomResizePreview({ x: ox, y: oy, w: ow, h: oh })
        }
        latestRect = null
        setInteractingTracked(false)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('keydown', onEsc, true)
        window.removeEventListener('blur', onBlur)
        if (activeGestureCleanupRef.current === abortCleanup) {
          activeGestureCleanupRef.current = null
        }
      }

      const onMove = (moveEv: PointerEvent): void => {
        if (moveEv.pointerId !== pointerId) return
        if (typeof moveEv.buttons === 'number' && moveEv.buttons === 0) {
          cleanup('commit')
          return
        }
        const dx = moveEv.clientX - startX
        const dy = moveEv.clientY - startY
        let nx = ox
        let ny = oy
        let nw = ow
        let nh = oh
        if (dir.includes('e')) {
          nw = Math.max(ATLAS_MIN_INSPECTOR_W, ow + dx)
          if (stageBounds) {
            const maxW = Math.max(ATLAS_MIN_INSPECTOR_W, Math.max(ow, stageBounds.width - ox - 8))
            nw = Math.min(nw, maxW)
          }
        }
        if (dir.includes('s')) {
          nh = Math.max(ATLAS_MIN_INSPECTOR_H, oh + dy)
          if (stageBounds) {
            const maxH = Math.max(
              ATLAS_MIN_INSPECTOR_H,
              Math.max(oh, stageBounds.height - oy - ATLAS_WINDOW_BOTTOM_SAFE_PX),
            )
            nh = Math.min(nh, maxH)
          }
        }
        if (dir.includes('w')) {
          const maxW = Math.max(ATLAS_MIN_INSPECTOR_W, rightAnchor - minLeft)
          nw = Math.min(maxW, Math.max(ATLAS_MIN_INSPECTOR_W, ow - dx))
          nx = rightAnchor - nw
        }
        if (dir.includes('n')) {
          const maxH = Math.max(ATLAS_MIN_INSPECTOR_H, bottomAnchor - minTop)
          nh = Math.min(maxH, Math.max(ATLAS_MIN_INSPECTOR_H, oh - dy))
          ny = bottomAnchor - nh
        }
        latestRect = { x: nx, y: ny, w: nw, h: nh }
        if (typeof requestAnimationFrame === 'function') {
          if (rafId === null) {
            rafId = requestAnimationFrame(flushPreview)
          }
        } else {
          flushPreview()
        }
      }
      const abortCleanup = (): void => cleanup('abort')
      const onUp = (upEv: PointerEvent): void => {
        if (upEv.pointerId !== pointerId) return
        cleanup('commit')
      }
      const onCancel = (cancelEv: PointerEvent): void => {
        if (cancelEv.pointerId !== pointerId) return
        cleanup('revert')
      }
      const onEsc = (keyEv: KeyboardEvent): void => {
        const legacyCode = (keyEv as KeyboardEvent & { readonly keyCode?: number }).keyCode
        if (keyEv.isComposing || legacyCode === 229) return
        if (keyEv.key === 'Escape') {
          keyEv.preventDefault()
          keyEv.stopPropagation()
          keyEv.stopImmediatePropagation?.()
          cleanup('revert')
        }
      }
      const onBlur = (): void => {
        cleanup('revert')
      }
      setInteractingTracked(true)
      activeGestureCleanupRef.current = abortCleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('keydown', onEsc, { capture: true })
      window.addEventListener('blur', onBlur)
    },
    [onFocus, setInteractingTracked, updateGeom],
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
        theme: backdrop === 'light' ? 'default' : 'dark',
        ...(mermaidApi ? { mermaidApi } : {}),
      })
      return result.ok ? result.svg : null
    }
    return null
  }, [inlineArtifact, backdrop, mermaidApi])

  const handleExportSvg = useCallback(async () => {
    if (!inlineArtifact || inlineArtifact.truncated || exportBusy) return
    setMoreOpen(false)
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
    if (!inlineArtifact || inlineArtifact.truncated || exportBusy) return
    setMoreOpen(false)
    setExportBusy(true)
    try {
      const svg = await resolveSvgForExport()
      if (!svg) {
        setSaveBanner({ tone: 'error', message: t('artifact.canvas.exportError') })
        return
      }
      const bg =
        backdrop === 'light'
          ? resolveLightCanvasBackdropColor()
          : readActiveApsisThemePalette().canvas
      await exportSvgAsPngDownload(svg, inlineArtifact.filename, 2, { backgroundColor: bg })
    } catch {
      setSaveBanner({ tone: 'error', message: t('artifact.canvas.exportError') })
    } finally {
      if (mountedRef.current) setExportBusy(false)
    }
  }, [inlineArtifact, backdrop, exportBusy, resolveSvgForExport, t])

  const handleExportHtml = useCallback(() => {
    if (!inlineArtifact || inlineArtifact.truncated) return
    setMoreOpen(false)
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
            backdrop,
          })
    exportHtmlDownload(htmlPayload, inlineArtifact.filename)
  }, [inlineArtifact, srcDoc, allowExternal, runtimeState.bundle, backdrop])

  const handleConfirmSave = useCallback(async () => {
    if (
      !inlineArtifact ||
      inlineArtifact.sourceKind === 'file' ||
      inlineArtifact.truncated ||
      !session ||
      saving
    ) {
      return
    }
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
    Boolean(
      onOpenArtifactInFocus &&
        (inspector.moon.artifactEntry ||
          (inspector.moon.artifactKind && (inspector.moon.snippet ?? '').trim().length > 0) ||
          inspector.moon.filePath),
    )
  const isDiagramKind =
    inlineArtifact !== null && (inlineArtifact.kind === 'svg' || inlineArtifact.kind === 'mermaid')
  const canExportSvgPng = isDiagramKind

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
  const effectiveCodeContent =
    matchedFileText !== null ? matchedFileText : isMoon ? (inspector.moon.snippet ?? null) : null

  // Compute proportional viewport scaling & real outer sizer box matching UX-4 R2-E `ArtifactCanvasTab`
  const stageWidth = stageSize.width
  const stageHeight = stageSize.height
  const effectiveViewportScale = (() => {
    if (!inlineArtifact || isDiagramKind || viewport === 'desktop') return 1
    const targetW = VIEWPORT_TARGET_WIDTH[viewport]
    if (stageWidth <= 0) return 1
    const availW = Math.max(160, stageWidth - STAGE_HORIZONTAL_GUTTER)
    return availW < targetW ? Math.max(0.32, availW / targetW) : 1
  })()
  const diagramZoomScale = isDiagramKind ? diagramZoom / 100 : 1
  const isViewportScaled = Boolean(inlineArtifact && !isDiagramKind && effectiveViewportScale < 0.999)
  const isDiagramZoomed = Boolean(inlineArtifact && isDiagramKind && diagramZoom !== 100)

  let scaleBoxStyle: CSSProperties | undefined
  let frameScaleStyle: CSSProperties | undefined
  if (isViewportScaled && viewport !== 'desktop') {
    const targetW = VIEWPORT_TARGET_WIDTH[viewport]
    const availH = stageHeight > 0 ? Math.max(220, stageHeight - STAGE_HORIZONTAL_GUTTER) : 420
    const targetH = Math.round(availH / effectiveViewportScale)
    const scaledW = Math.round(targetW * effectiveViewportScale)
    const scaledH = Math.round(targetH * effectiveViewportScale)
    scaleBoxStyle = { width: `${String(scaledW)}px`, height: `${String(scaledH)}px` }
    frameScaleStyle = {
      position: 'absolute',
      top: 0,
      left: 0,
      width: `${String(targetW)}px`,
      height: `${String(targetH)}px`,
      transform: `scale(${effectiveViewportScale.toFixed(4)})`,
      transformOrigin: 'top left',
    }
  } else if (isDiagramZoomed) {
    if (stageWidth > 0 && stageHeight > 0) {
      const baseW = Math.max(220, stageWidth)
      const baseH = Math.max(220, stageHeight)
      scaleBoxStyle = {
        width: `${String(Math.round(baseW * diagramZoomScale))}px`,
        height: `${String(Math.round(baseH * diagramZoomScale))}px`,
      }
      frameScaleStyle = {
        position: 'absolute',
        top: 0,
        left: 0,
        width: `${String(baseW)}px`,
        height: `${String(baseH)}px`,
        transform: `scale(${diagramZoomScale.toFixed(2)})`,
        transformOrigin: 'top left',
      }
    } else {
      frameScaleStyle = {
        transform: `scale(${diagramZoomScale.toFixed(2)})`,
        transformOrigin: 'top left',
      }
    }
  }

  const showMoonOpenWindowBtn = isMoon && !session.archived && !sessionWindowOpen
  const showFooter = showMoonOpenWindowBtn || isArchive
  const showDragShield = interacting || globalDragging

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
      <header ref={headRef} className={css.head} onPointerDown={handleHeaderPointerDown}>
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

      {/* Inline Artifact Live Preview Toolbar (UX-4 R2-E parity) */}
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
            </div>

            <div className={css.toolbarGroup}>
              {viewMode === 'preview' && (
                isDiagramKind ? (
                  <div className={css.segmented} role="group" data-atlas-inspector-zoom="true">
                    <button
                      type="button"
                      className={css.segBtn}
                      disabled={diagramZoom <= MIN_DIAGRAM_ZOOM}
                      aria-label={t('artifact.canvas.zoomOut')}
                      title={t('artifact.canvas.zoomOut')}
                      data-atlas-inspector-zoom-action="out"
                      onClick={() =>
                        setDiagramZoom(prev => Math.max(MIN_DIAGRAM_ZOOM, prev - DIAGRAM_ZOOM_STEP))
                      }
                    >
                      −
                    </button>
                    <button
                      type="button"
                      className={css.segBtn}
                      aria-label={t('artifact.canvas.zoomFit')}
                      title={t('artifact.canvas.zoomFit')}
                      data-atlas-inspector-zoom-action="fit"
                      onClick={() => setDiagramZoom(100)}
                    >
                      {diagramZoom === 100 ? t('artifact.canvas.zoomFit') : `${String(diagramZoom)}%`}
                    </button>
                    <button
                      type="button"
                      className={css.segBtn}
                      disabled={diagramZoom >= MAX_DIAGRAM_ZOOM}
                      aria-label={t('artifact.canvas.zoomIn')}
                      title={t('artifact.canvas.zoomIn')}
                      data-atlas-inspector-zoom-action="in"
                      onClick={() =>
                        setDiagramZoom(prev => Math.min(MAX_DIAGRAM_ZOOM, prev + DIAGRAM_ZOOM_STEP))
                      }
                    >
                      +
                    </button>
                  </div>
                ) : (
                  <div className={css.segmented} role="group">
                    <button
                      type="button"
                      className={css.segBtn}
                      aria-pressed={viewport === 'desktop'}
                      title={t('artifact.canvas.viewportDesktop')}
                      data-atlas-inspector-viewport="desktop"
                      onClick={() => setViewport('desktop')}
                    >
                      {t('artifact.canvas.viewportDesktop')}
                    </button>
                    <button
                      type="button"
                      className={css.segBtn}
                      aria-pressed={viewport === 'tablet'}
                      title={t('artifact.canvas.viewportTablet')}
                      data-atlas-inspector-viewport="tablet"
                      onClick={() => setViewport('tablet')}
                    >
                      {t('artifact.canvas.viewportTabletShort')}
                    </button>
                    <button
                      type="button"
                      className={css.segBtn}
                      aria-pressed={viewport === 'mobile'}
                      title={t('artifact.canvas.viewportMobile')}
                      data-atlas-inspector-viewport="mobile"
                      onClick={() => setViewport('mobile')}
                    >
                      {t('artifact.canvas.viewportMobileShort')}
                    </button>
                  </div>
                )
              )}

              <div ref={moreWrapRef} className={css.moreWrap}>
                <button
                  type="button"
                  className={cx(css.toolIconBtn, allowExternal && css.toolBtnWarn)}
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  aria-label={t('artifact.canvas.moreActions')}
                  title={
                    allowExternal
                      ? `${t('artifact.canvas.moreActions')} · ${t('artifact.canvas.externalOn')}`
                      : t('artifact.canvas.moreActions')
                  }
                  data-atlas-inspector-more-toggle="true"
                  onClick={() => setMoreOpen(prev => !prev)}
                >
                  {MORE_ICON}
                  {allowExternal && <span className={css.warnDot} aria-hidden="true" />}
                </button>

                {moreOpen && (
                  <div
                    className={css.moreMenu}
                    role="menu"
                    aria-label={t('artifact.canvas.moreActions')}
                    data-atlas-inspector-more-menu="true"
                  >
                    {viewMode === 'preview' && (
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={backdrop === 'light'}
                        className={cx(css.menuItem, backdrop === 'light' && css.menuItemActive)}
                        data-atlas-inspector-backdrop={backdrop}
                        onClick={() => {
                          setBackdrop(prev => (prev === 'theme' ? 'light' : 'theme'))
                          setMoreOpen(false)
                        }}
                      >
                        <span className={css.menuDot} aria-hidden="true" />
                        <span className={css.menuItemLabel}>
                          {backdrop === 'light'
                            ? t('artifact.canvas.backdropDark')
                            : t('artifact.canvas.backdropLight')}
                        </span>
                      </button>
                    )}

                    <button
                      type="button"
                      role="menuitem"
                      className={css.menuItem}
                      data-atlas-inspector-copy="true"
                      onClick={() => {
                        void handleCopyText(inlineArtifact.code)
                        setMoreOpen(false)
                      }}
                    >
                      <span className={css.menuItemLabel}>
                        {copied ? t('artifact.canvas.copied') : t('artifact.canvas.copySource')}
                      </span>
                    </button>

                    {canExportSvgPng ? (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          className={css.menuItem}
                          disabled={exportBusy || isTruncatedInlineFile}
                          data-atlas-inspector-export="svg"
                          onClick={() => void handleExportSvg()}
                        >
                          <span className={css.menuItemLabel}>{t('artifact.canvas.exportSvg')}</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className={css.menuItem}
                          disabled={exportBusy || isTruncatedInlineFile}
                          data-atlas-inspector-export="png"
                          onClick={() => void handleExportPng()}
                        >
                          <span className={css.menuItemLabel}>{t('artifact.canvas.exportPng')}</span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        role="menuitem"
                        className={css.menuItem}
                        disabled={isTruncatedInlineFile}
                        data-atlas-inspector-export="html"
                        onClick={handleExportHtml}
                      >
                        <span className={css.menuItemLabel}>{t('artifact.canvas.exportHtml')}</span>
                      </button>
                    )}

                    {!isWorkspaceFileBacked && (
                      <button
                        type="button"
                        role="menuitem"
                        className={css.menuItem}
                        disabled={isTruncatedInlineFile}
                        aria-expanded={saveOpen}
                        data-atlas-inspector-save-toggle="true"
                        onClick={() => {
                          if (isTruncatedInlineFile) return
                          setMoreOpen(false)
                          setSaveOpen(prev => !prev)
                        }}
                      >
                        <span className={css.menuItemLabel}>{t('artifact.canvas.saveWorkspace')}</span>
                      </button>
                    )}

                    <div className={css.menuDivider} role="separator" />

                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={allowExternal}
                      className={cx(css.menuItem, allowExternal && css.menuItemWarn)}
                      title={
                        allowExternal
                          ? t('artifact.canvas.externalTooltipOn')
                          : t('artifact.canvas.externalTooltipOff')
                      }
                      data-atlas-inspector-external={allowExternal ? 'on' : 'off'}
                      onClick={() => {
                        setAllowExternalByKey(prev => ({ ...prev, [artifactKey]: !allowExternal }))
                        setMoreOpen(false)
                      }}
                    >
                      <span className={css.menuDot} aria-hidden="true" />
                      <span className={css.menuItemLabel}>
                        {allowExternal
                          ? t('artifact.canvas.externalOn')
                          : t('artifact.canvas.externalOff')}
                      </span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          {isTruncatedInlineFile && (
            <div
              className={css.statusBar}
              role="status"
              data-atlas-inspector-truncated-banner="true"
            >
              <span>{t('atlas.inspector.fileTruncated')}</span>
              {canOpenFocusCanvas && onOpenArtifactInFocus && inspector.kind === 'moon' && (
                <button
                  type="button"
                  className={css.toolBtn}
                  data-atlas-inspector-open-full-focus="true"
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
            </div>
          )}

          {saveOpen && !isWorkspaceFileBacked && !isTruncatedInlineFile && (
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
              data-atlas-inspector-status={saveBanner.tone}
            >
              <span>{saveBanner.message}</span>
              <button
                type="button"
                className={css.statusDismissBtn}
                aria-label={t('artifact.canvas.dismissStatus')}
                title={t('artifact.canvas.dismissStatus')}
                data-atlas-inspector-status-dismiss="true"
                onClick={() => setSaveBanner(null)}
              >
                ×
              </button>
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
            <div className={css.centerState} data-atlas-inspector-runtime="error">
              <p className={css.errorText}>
                {t('artifact.canvas.runtimeError', { message: runtimeState.error })}
              </p>
              <button
                type="button"
                className={css.toolBtn}
                data-atlas-inspector-runtime-retry="true"
                onClick={() => setRuntimeRetrySeq(seq => seq + 1)}
              >
                {t('artifact.canvas.retryRuntime')}
              </button>
            </div>
          ) : (
            <div
              ref={setStageEl}
              className={cx(css.sandboxWrap, isDiagramZoomed && css.sandboxWrapZoomed)}
              data-viewport={isDiagramKind ? 'desktop' : viewport}
              data-backdrop={backdrop}
              data-zoom-percent={isDiagramKind ? String(diagramZoom) : undefined}
              data-atlas-inspector-stage="true"
            >
              <div
                className={scaleBoxStyle ? css.scaleBox : css.scaleBoxFluid}
                style={scaleBoxStyle}
                data-atlas-inspector-scale-box={scaleBoxStyle ? 'true' : 'false'}
              >
                <div
                  className={cx(css.frameWrap, frameScaleStyle && css.frameWrapScaled)}
                  style={frameScaleStyle}
                >
                  <iframe
                    className={css.sandboxIframe}
                    // SECURITY INVARIANT: NEVER add `allow-same-origin`.
                    sandbox="allow-scripts"
                    referrerPolicy="no-referrer"
                    srcDoc={srcDoc}
                    title={t('artifact.canvas.iframeTitle', { title: inlineArtifact.title })}
                    data-apsis-atlas-inline-iframe="true"
                  />
                </div>
              </div>
              {showDragShield && (
                <div
                  className={css.dragShield}
                  data-atlas-inspector-drag-shield="true"
                  aria-hidden="true"
                />
              )}
            </div>
          )
        )}

        {/* Non-artifact Moons: Image / Video / Modified Code & Deliverable File */}
        {isMoon && !inlineArtifact && (
          <>
            {inspector.moon.type === 'image' && (
              effectiveImageUrl ? (
                <div
                  className={cx(
                    css.imageViewport,
                    typeof imgZoom === 'number' && css.imageViewportZoomed,
                  )}
                  onWheel={handleImageWheel}
                  data-atlas-inspector-image="true"
                >
                  {typeof imgZoom === 'number' && imgNaturalSize ? (
                    <div
                      className={css.imageSizer}
                      data-atlas-inspector-image-sizer="true"
                      style={{
                        width: `${String(Math.max(1, Math.round(imgNaturalSize.width * imgZoom)))}px`,
                        height: `${String(Math.max(1, Math.round(imgNaturalSize.height * imgZoom)))}px`,
                      }}
                    >
                      <img
                        src={effectiveImageUrl}
                        alt={inspector.moon.name}
                        className={css.imgZoomedSized}
                      />
                    </div>
                  ) : (
                    <img
                      src={effectiveImageUrl}
                      alt={inspector.moon.name}
                      className={imgZoom === 'fit' ? css.imgFit : css.imgZoomed}
                      onLoad={ev => {
                        const img = ev.currentTarget
                        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                          setImgNaturalSize({
                            width: img.naturalWidth,
                            height: img.naturalHeight,
                          })
                        }
                      }}
                      style={
                        typeof imgZoom === 'number'
                          ? { transform: `scale(${imgZoom})`, transformOrigin: 'top left' }
                          : undefined
                      }
                    />
                  )}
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

            {readableFilePath && matchedFileLoading ? (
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

      {showFooter && (
        <footer className={css.foot}>
          {showMoonOpenWindowBtn && (
            <button
              type="button"
              className={css.btnGhost}
              data-atlas-inspector-act="open-window"
              onClick={() => onOpenSessionWindow(session.id)}
            >
              {t('atlas.inspector.openWindow')}
            </button>
          )}

          {isArchive && (
            <>
              {onRequestDeleteSession && (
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
