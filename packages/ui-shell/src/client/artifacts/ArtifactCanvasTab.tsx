import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import type { ShellTranslate } from '../i18n.js'
import { ApsisArtifactIcon } from '../wing/ApsisRightbarIcons.js'
import {
  exportHtmlDownload,
  exportSvgAsPngDownload,
  exportSvgDownload,
  saveArtifactToWorkspaceOrDownload,
} from './export-utils.js'
import {
  loadArtifactRuntimesForKind,
  preflightRenderMermaid,
  type MermaidApiLike,
} from './runtime-loader.js'
import {
  buildArtifactSandboxSrcDoc,
  readActiveApsisThemePalette,
} from './sandbox-builder.js'
import {
  buildArtifactFingerprint,
  makeArtifactExternalKey,
  normalizeArtifactSessionKey,
  type ArtifactPresentedFileItem,
  type ArtifactStore,
} from './scanner.js'
import type {
  ArtifactEntry,
  ArtifactRuntimeBundle,
  ArtifactVersionGroup,
  ArtifactViewportPreset,
} from './types.js'
import css from './ArtifactCanvasTab.module.css'

export interface ArtifactCanvasTabProps {
  readonly sessionId: string | undefined
  readonly groups: readonly ArtifactVersionGroup[]
  readonly entries: readonly ArtifactEntry[]
  readonly store: ArtifactStore
  readonly navigationParams?: Readonly<Record<string, unknown>>
  readonly navigationRevision?: number
  readonly t: ShellTranslate
  readonly fetchImpl?: typeof fetch
  readonly mermaidApi?: MermaidApiLike
  /** Session `deliverables/presented` files surfaced as direct launchers to native Document Preview when inline canvas is empty. */
  readonly presentedFiles?: readonly ArtifactPresentedFileItem[]
  readonly onOpenPresentedFile?: (sessionId: string, path: string) => void
}

type CanvasViewMode = 'preview' | 'source'
type CanvasBackdropMode = 'theme' | 'light'

type SaveBannerState =
  | null
  | { readonly tone: 'success' | 'info' | 'error'; readonly message: string }

interface GlassSelectOption {
  readonly value: string
  readonly label: string
}

const VIEWPORT_TARGET_WIDTH: Readonly<Record<'tablet' | 'mobile', number>> = {
  tablet: 768,
  mobile: 390,
}

const STAGE_HORIZONTAL_GUTTER = 24
const MIN_DIAGRAM_ZOOM = 50
const MAX_DIAGRAM_ZOOM = 200
const DIAGRAM_ZOOM_STEP = 25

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

const SUN_MOON_ICON = (
  <svg
    className={css.btnIcon}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <circle cx="8" cy="8" r="3" />
    <path d="M8 2.25v1.25M8 12.5v1.25M2.25 8H3.5M12.5 8h1.25M3.93 3.93l.89.89M11.18 11.18l.89.89M12.07 3.93l-.89.89M4.82 11.18l-.89.89" />
  </svg>
)

const MOON_ICON = (
  <svg
    className={css.btnIcon}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M12.75 9.65A5.25 5.25 0 0 1 6.35 3.25a5.25 5.25 0 1 0 6.4 6.4Z" />
  </svg>
)

const MORE_ICON = (
  <svg
    className={css.btnIcon}
    viewBox="0 0 16 16"
    fill="currentColor"
    aria-hidden="true"
  >
    <circle cx="3.5" cy="8" r="1.15" />
    <circle cx="8" cy="8" r="1.15" />
    <circle cx="12.5" cy="8" r="1.15" />
  </svg>
)

const OPEN_ARROW_ICON = (
  <svg
    className={css.presentedArrow}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M5.5 10.5 10.5 5.5" />
    <path d="M6.25 5.5h4.25v4.25" />
  </svg>
)

function GlassArtifactSelect({
  ariaLabel,
  dataSelectKind,
  value,
  options,
  onChange,
  compact = false,
  align = 'left',
}: {
  readonly ariaLabel: string
  readonly dataSelectKind: 'group' | 'version'
  readonly value: string
  readonly options: readonly GlassSelectOption[]
  readonly onChange: (nextValue: string) => void
  readonly compact?: boolean
  readonly align?: 'left' | 'right'
}): ReactNode {
  const [open, setOpen] = useState(false)
  const [focusedIndex, setFocusedIndex] = useState(0)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([])

  const activeIndex = Math.max(
    0,
    options.findIndex((opt) => opt.value === value),
  )

  useEffect(() => {
    if (!open) return
    setFocusedIndex(activeIndex)
    optionRefs.current[activeIndex]?.focus?.()
  }, [open, activeIndex])

  useEffect(() => {
    if (!open || typeof document === 'undefined') return
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null
      if (wrapRef.current && target && !wrapRef.current.contains(target)) {
        setOpen(false)
      }
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        const hadFocusInside = Boolean(
          wrapRef.current && document.activeElement && wrapRef.current.contains(document.activeElement),
        )
        setOpen(false)
        if (hadFocusInside) {
          triggerRef.current?.focus?.()
        }
      }
    }
    const onWindowBlur = () => {
      // Fires when focus moves into a sandboxed preview `<iframe>` or another window (`UX4-P3-03`).
      setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    const canListenWindow =
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function' &&
      typeof window.removeEventListener === 'function'
    if (canListenWindow) {
      window.addEventListener('blur', onWindowBlur)
    }
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
      if (canListenWindow) {
        window.removeEventListener('blur', onWindowBlur)
      }
    }
  }, [open])

  const moveFocus = useCallback(
    (nextIdx: number) => {
      if (options.length === 0) return
      const clamped = ((nextIdx % options.length) + options.length) % options.length
      setFocusedIndex(clamped)
      optionRefs.current[clamped]?.focus?.()
    },
    [options.length],
  )

  const handleTriggerKeyDown = (ev: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault()
      if (!open) {
        setOpen(true)
        return
      }
      moveFocus(ev.key === 'ArrowDown' ? focusedIndex + 1 : focusedIndex - 1)
    } else if (ev.key === 'Home' && open) {
      ev.preventDefault()
      moveFocus(0)
    } else if (ev.key === 'End' && open) {
      ev.preventDefault()
      moveFocus(options.length - 1)
    }
  }

  const handleMenuKeyDown = (ev: ReactKeyboardEvent<HTMLDivElement>) => {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault()
      moveFocus(focusedIndex + 1)
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault()
      moveFocus(focusedIndex - 1)
    } else if (ev.key === 'Home') {
      ev.preventDefault()
      moveFocus(0)
    } else if (ev.key === 'End') {
      ev.preventDefault()
      moveFocus(options.length - 1)
    } else if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus?.()
    }
  }

  const activeOption = options.find((opt) => opt.value === value) ?? options[0]

  return (
    <div
      ref={wrapRef}
      className={css.selectWrap}
      onBlur={(ev) => {
        if (!open) return
        const nextFocus = ev.relatedTarget as Node | null
        if (!nextFocus || !wrapRef.current?.contains(nextFocus)) {
          setOpen(false)
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={compact ? `${css.selectTrigger} ${css.selectTriggerCompact}` : css.selectTrigger}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-apsis-artifact-select={dataSelectKind}
        title={activeOption?.label}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className={css.selectValue}>{activeOption?.label ?? ''}</span>
        <svg
          className={css.selectChevron}
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3 4.75 6 7.75l3-3" />
        </svg>
      </button>

      {open ? (
        <div
          className={align === 'right' ? `${css.selectMenu} ${css.selectMenuRight}` : css.selectMenu}
          role="listbox"
          aria-label={ariaLabel}
          data-apsis-artifact-menu={dataSelectKind}
          onKeyDown={handleMenuKeyDown}
        >
          {options.map((opt, idx) => {
            const selected = opt.value === value
            return (
              <button
                key={opt.value}
                ref={(el) => {
                  optionRefs.current[idx] = el
                }}
                type="button"
                role="option"
                aria-selected={selected}
                className={selected ? `${css.selectOption} ${css.selectOptionActive}` : css.selectOption}
                data-apsis-artifact-option={opt.value}
                onFocus={() => setFocusedIndex(idx)}
                onClick={() => {
                  onChange(opt.value)
                  setOpen(false)
                  triggerRef.current?.focus?.()
                }}
              >
                <span className={css.selectDot} aria-hidden="true" />
                <span className={css.selectOptionLabel}>{opt.label}</span>
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

export function ArtifactCanvasTab({
  sessionId,
  groups,
  entries,
  store,
  navigationParams,
  navigationRevision,
  t,
  fetchImpl,
  mermaidApi,
  presentedFiles,
  onOpenPresentedFile,
}: ArtifactCanvasTabProps): ReactNode {
  const storeSnap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const sessionKey = normalizeArtifactSessionKey(sessionId)

  const [viewMode, setViewMode] = useState<CanvasViewMode>('preview')
  const [viewport, setViewport] = useState<ArtifactViewportPreset>('desktop')
  const [backdrop, setBackdrop] = useState<CanvasBackdropMode>('theme')
  const [zoomPercent, setZoomPercent] = useState<number>(100)
  const [copied, setCopied] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [saveOpen, setSaveOpen] = useState(false)
  const [savePath, setSavePath] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveBanner, setSaveBanner] = useState<SaveBannerState>(null)
  const [exportBusy, setExportBusy] = useState(false)
  const [runtimeRetrySeq, setRuntimeRetrySeq] = useState(0)
  const [themeTick, setThemeTick] = useState(0)
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null)
  const [stageSize, setStageSize] = useState<{ readonly width: number; readonly height: number }>({
    width: 0,
    height: 0,
  })

  const moreWrapRef = useRef<HTMLDivElement | null>(null)

  const [runtimeState, setRuntimeState] = useState<{
    readonly kind: string | null
    readonly loading: boolean
    readonly error: string | null
    readonly bundle: ArtifactRuntimeBundle
  }>({ kind: null, loading: false, error: null, bundle: {} })

  // Observe live Apsis theme changes (`data-apsis-theme`) so sandboxed previews repaint immediately.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver !== 'function') return
    const target =
      document.querySelector('[data-apsis-root-shell]') ??
      document.querySelector('[data-apsis-theme]') ??
      document.documentElement
    if (!target) return
    const observer = new MutationObserver(() => {
      setThemeTick((tick) => tick + 1)
    })
    observer.observe(target, { attributes: true, attributeFilter: ['data-apsis-theme', 'class'] })
    return () => {
      observer.disconnect()
    }
  }, [])

  // Close the compact `More` menu on outside pointerdown, Escape, or iframe focus blur.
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

  // Track stage dimensions via callback ref so empty -> first artifact mount measures immediately (`R2-12`).
  useEffect(() => {
    if (!stageEl) return
    const measure = () => {
      const w = stageEl.clientWidth
      const h = stageEl.clientHeight
      if (Number.isFinite(w) && w > 0) {
        const nextH = Number.isFinite(h) && h > 0 ? h : 0
        setStageSize((prev) => (prev.width === w && prev.height === nextH ? prev : { width: w, height: nextH }))
      }
    }
    measure()
    if (typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(measure)
    ro.observe(stageEl)
    return () => {
      ro.disconnect()
    }
  }, [stageEl, viewMode, viewport, runtimeState.loading, runtimeState.error])

  // Sync incoming navigation params (`openTab('apsis-artifact', { params })`) into selection store.
  const navArtifactId =
    typeof navigationParams?.artifactId === 'string' ? navigationParams.artifactId : undefined
  const navFingerprint =
    typeof navigationParams?.fingerprint === 'string' ? navigationParams.fingerprint : undefined
  const navGroupKey =
    typeof navigationParams?.groupKey === 'string' ? navigationParams.groupKey : undefined

  useEffect(() => {
    if (!navArtifactId && !navFingerprint && !navGroupKey) return
    store.selectArtifact(sessionKey, {
      ...(navArtifactId ? { artifactId: navArtifactId } : {}),
      ...(navFingerprint ? { fingerprint: navFingerprint } : {}),
      ...(navGroupKey ? { groupKey: navGroupKey } : {}),
    })
    setViewMode('preview')
  }, [store, sessionKey, navArtifactId, navFingerprint, navGroupKey, navigationRevision])

  const selection = storeSnap.selectionBySession[sessionKey]

  const activeEntry: ArtifactEntry | undefined = useMemo(() => {
    if (entries.length === 0) return undefined
    if (selection?.artifactId) {
      const byId = entries.find((entry) => entry.id === selection.artifactId)
      if (byId) return byId
      if (navArtifactId && selection.artifactId === navArtifactId) return undefined
    }
    if (selection?.fingerprint) {
      const byFp = [...entries]
        .reverse()
        .find(
          (entry) =>
            buildArtifactFingerprint(entry.kind, entry.lang, entry.code, entry.meta) ===
            selection.fingerprint,
        )
      if (byFp) return byFp
      if (navFingerprint && selection.fingerprint === navFingerprint) return undefined
    }
    if (!selection && (navArtifactId || navFingerprint)) {
      if (navArtifactId) {
        return entries.find((entry) => entry.id === navArtifactId)
      }
      if (navFingerprint) {
        return [...entries]
          .reverse()
          .find(
            (entry) =>
              buildArtifactFingerprint(entry.kind, entry.lang, entry.code, entry.meta) ===
              navFingerprint,
          )
      }
    }
    if (selection?.groupKey) {
      const group = groups.find((g) => g.groupKey === selection.groupKey)
      if (group) return group.latest
    }
    return groups[groups.length - 1]?.latest ?? entries[entries.length - 1]
  }, [entries, groups, selection, navArtifactId, navFingerprint])

  const activeGroup: ArtifactVersionGroup | undefined = useMemo(() => {
    if (!activeEntry) return undefined
    return groups.find((g) => g.groupKey === activeEntry.groupKey)
  }, [activeEntry, groups])

  // Keep save input synchronized with active artifact filename when switching artifacts.
  useEffect(() => {
    if (!activeEntry) return
    setSavePath(activeEntry.filename)
    setSaveBanner(null)
    setZoomPercent(100)
  }, [activeEntry?.id, activeEntry?.filename])

  // Lazily load offline runtimes only for `mermaid` and `react` artifacts.
  const activeKind = activeEntry?.kind ?? null
  useEffect(() => {
    if (!activeKind) {
      setRuntimeState({ kind: null, loading: false, error: null, bundle: {} })
      return
    }
    if (activeKind !== 'mermaid' && activeKind !== 'react') {
      setRuntimeState({ kind: activeKind, loading: false, error: null, bundle: {} })
      return
    }

    let cancelled = false
    setRuntimeState((prev) =>
      prev.kind === activeKind && !prev.error && Object.keys(prev.bundle).length > 0 && runtimeRetrySeq === 0
        ? prev
        : { kind: activeKind, loading: true, error: null, bundle: {} },
    )

    void loadArtifactRuntimesForKind(activeKind, fetchImpl).then(
      (bundle) => {
        if (cancelled) return
        setRuntimeState({ kind: activeKind, loading: false, error: null, bundle })
      },
      (err: unknown) => {
        if (cancelled) return
        setRuntimeState({
          kind: activeKind,
          loading: false,
          error: err instanceof Error ? err.message : 'Failed to load offline runtime',
          bundle: {},
        })
      },
    )

    return () => {
      cancelled = true
    }
  }, [activeKind, fetchImpl, runtimeRetrySeq])

  // Per-session, per-artifact external HTTPS opt-in (STRICTLY false by default).
  const allowExternal = activeEntry
    ? storeSnap.allowExternalByKey[makeArtifactExternalKey(sessionKey, activeEntry.id)] === true
    : false

  const srcDoc = useMemo(() => {
    void themeTick
    if (!activeEntry) return ''
    if (
      (activeEntry.kind === 'mermaid' || activeEntry.kind === 'react') &&
      (runtimeState.loading || runtimeState.kind !== activeEntry.kind || runtimeState.error)
    ) {
      return ''
    }
    return buildArtifactSandboxSrcDoc({
      kind: activeEntry.kind,
      code: activeEntry.code,
      title: activeEntry.title,
      allowExternal,
      runtimes: runtimeState.bundle,
      palette: readActiveApsisThemePalette(),
      backdrop,
    })
  }, [activeEntry, allowExternal, runtimeState, backdrop, themeTick])

  const handleSelectGroup = useCallback(
    (nextGroupKey: string) => {
      const targetGroup = groups.find((g) => g.groupKey === nextGroupKey)
      if (!targetGroup) return
      store.selectArtifact(sessionKey, {
        groupKey: targetGroup.groupKey,
        artifactId: targetGroup.latest.id,
      })
    },
    [groups, store, sessionKey],
  )

  const handleSelectVersion = useCallback(
    (nextArtifactId: string) => {
      const target = entries.find((e) => e.id === nextArtifactId)
      if (!target) return
      store.selectArtifact(sessionKey, {
        groupKey: target.groupKey,
        artifactId: target.id,
      })
    },
    [entries, store, sessionKey],
  )

  const handleToggleExternal = useCallback(() => {
    if (!activeEntry) return
    store.setAllowExternal(sessionKey, activeEntry.id, !allowExternal)
  }, [activeEntry, allowExternal, sessionKey, store])

  const handleCopySource = useCallback(async () => {
    if (!activeEntry) return
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(activeEntry.code)
      }
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch {
      // Ignore clipboard failures in restricted contexts.
    }
  }, [activeEntry])

  const resolveSvgForExport = useCallback(async (): Promise<string | null> => {
    if (!activeEntry) return null
    if (activeEntry.kind === 'svg') return activeEntry.code
    if (activeEntry.kind === 'mermaid') {
      const result = await preflightRenderMermaid(activeEntry.code, {
        theme: backdrop === 'light' ? 'default' : 'dark',
        ...(mermaidApi ? { mermaidApi } : {}),
      })
      return result.ok ? result.svg : null
    }
    return null
  }, [activeEntry, backdrop, mermaidApi])

  const handleExportSvg = useCallback(async () => {
    if (!activeEntry || exportBusy) return
    setMoreOpen(false)
    setExportBusy(true)
    try {
      const svg = await resolveSvgForExport()
      if (!svg) {
        setSaveBanner({ tone: 'error', message: t('artifact.canvas.exportError') })
        return
      }
      exportSvgDownload(svg, activeEntry.filename)
    } catch {
      setSaveBanner({ tone: 'error', message: t('artifact.canvas.exportError') })
    } finally {
      setExportBusy(false)
    }
  }, [activeEntry, exportBusy, resolveSvgForExport, t])

  const handleExportPng = useCallback(async () => {
    if (!activeEntry || exportBusy) return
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
      await exportSvgAsPngDownload(svg, activeEntry.filename, 2, { backgroundColor: bg })
    } catch {
      setSaveBanner({ tone: 'error', message: t('artifact.canvas.exportError') })
    } finally {
      setExportBusy(false)
    }
  }, [activeEntry, backdrop, exportBusy, resolveSvgForExport, t])

  const handleExportHtml = useCallback(() => {
    if (!activeEntry) return
    setMoreOpen(false)
    const htmlPayload =
      activeEntry.kind === 'html'
        ? activeEntry.code
        : srcDoc ||
          buildArtifactSandboxSrcDoc({
            kind: activeEntry.kind,
            code: activeEntry.code,
            title: activeEntry.title,
            allowExternal,
            runtimes: runtimeState.bundle,
            palette: readActiveApsisThemePalette(),
            backdrop,
          })
    exportHtmlDownload(htmlPayload, activeEntry.filename)
  }, [activeEntry, srcDoc, allowExternal, runtimeState.bundle, backdrop])

  const handleConfirmSave = useCallback(async () => {
    if (!activeEntry || saving) return
    setSaving(true)
    setSaveBanner(null)
    try {
      const result = await saveArtifactToWorkspaceOrDownload({
        sessionId,
        relativePath: savePath.trim() || activeEntry.filename,
        content: activeEntry.code,
        ...(fetchImpl ? { fetchImpl } : {}),
      })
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
      setSaving(false)
    }
  }, [activeEntry, saving, sessionId, savePath, fetchImpl, t])

  if (!activeEntry || !activeGroup) {
    const hasPresented = Boolean(presentedFiles && presentedFiles.length > 0)
    return (
      <div className={css.root} data-apsis-artifact-canvas="empty">
        <div className={css.emptyState}>
          <span className={css.emptyBadge} aria-hidden="true">
            <ApsisArtifactIcon size={20} />
          </span>
          <p className={css.emptyTitle}>{t('artifact.canvas.emptyTitle')}</p>
          {hasPresented && presentedFiles ? (
            <div className={css.presentedSection} data-apsis-artifact-presented-list="true">
              <p className={css.presentedHeading}>{t('artifact.canvas.presentedFilesTitle')}</p>
              <ul className={css.presentedList}>
                {presentedFiles.map((file) => (
                  <li key={file.path}>
                    <button
                      type="button"
                      className={css.presentedBtn}
                      disabled={!sessionId || !onOpenPresentedFile}
                      title={file.path}
                      data-apsis-artifact-presented-file={file.path}
                      onClick={() => {
                        if (sessionId && onOpenPresentedFile) {
                          onOpenPresentedFile(sessionId, file.path)
                        }
                      }}
                    >
                      <span className={css.presentedBadge} aria-hidden="true">
                        {file.ext}
                      </span>
                      <span className={css.presentedMeta}>
                        <span className={css.presentedName}>{file.basename}</span>
                        {file.directory ? (
                          <span className={css.presentedDir}>{file.directory}</span>
                        ) : null}
                      </span>
                      {OPEN_ARROW_ICON}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className={css.emptyHint}>{t('artifact.canvas.emptyHint')}</p>
          )}
        </div>
      </div>
    )
  }

  const isDiagramKind = activeEntry.kind === 'svg' || activeEntry.kind === 'mermaid'
  const canExportSvgPng = isDiagramKind
  const groupOptions: readonly GlassSelectOption[] = groups.map((group) => ({
    value: group.groupKey,
    label: group.title,
  }))
  const versionOptions: readonly GlassSelectOption[] = activeGroup.versions.map((ver) => ({
    value: ver.id,
    label: t('artifact.card.versionBadge', { version: ver.version }),
  }))

  // Compute proportional viewport scale so 768px/390px frames genuinely reflect target layout width
  // even inside a 360px-420px right sidebar, with an outer layout sizer box preventing phantom scroll tails.
  const stageWidth = stageSize.width
  const stageHeight = stageSize.height
  const effectiveViewportScale = (() => {
    if (isDiagramKind || viewport === 'desktop') return 1
    const targetW = VIEWPORT_TARGET_WIDTH[viewport]
    if (stageWidth <= 0) return 1
    const availW = Math.max(160, stageWidth - STAGE_HORIZONTAL_GUTTER)
    return availW < targetW ? Math.max(0.32, availW / targetW) : 1
  })()

  const diagramZoomScale = isDiagramKind ? zoomPercent / 100 : 1
  const isViewportScaled = !isDiagramKind && effectiveViewportScale < 0.999
  const isDiagramZoomed = isDiagramKind && zoomPercent !== 100

  let scaleBoxStyle: CSSProperties | undefined
  let frameScaleStyle: CSSProperties | undefined

  if (isViewportScaled && viewport !== 'desktop') {
    const targetW = VIEWPORT_TARGET_WIDTH[viewport]
    const availH = stageHeight > 0 ? Math.max(240, stageHeight - STAGE_HORIZONTAL_GUTTER) : 480
    const targetH = Math.round(availH / effectiveViewportScale)
    const scaledW = Math.round(targetW * effectiveViewportScale)
    const scaledH = Math.round(targetH * effectiveViewportScale)
    scaleBoxStyle = {
      width: `${String(scaledW)}px`,
      height: `${String(scaledH)}px`,
    }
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
      const baseW = Math.max(240, stageWidth)
      const baseH = Math.max(240, stageHeight)
      const scaledW = Math.round(baseW * diagramZoomScale)
      const scaledH = Math.round(baseH * diagramZoomScale)
      scaleBoxStyle = {
        width: `${String(scaledW)}px`,
        height: `${String(scaledH)}px`,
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

  return (
    <div
      className={css.root}
      data-apsis-artifact-canvas="active"
      data-artifact-kind={activeEntry.kind}
      data-artifact-id={activeEntry.id}
    >
      <div className={css.toolbar} data-apsis-artifact-toolbar="true">
        {/* Row 1: Artifact selector + version selector + Preview/Source switch */}
        <div className={css.toolbarRow}>
          <div className={css.toolbarLead}>
            {groups.length > 1 ? (
              <GlassArtifactSelect
                ariaLabel={t('artifact.canvas.selectArtifact')}
                dataSelectKind="group"
                value={activeGroup.groupKey}
                options={groupOptions}
                onChange={handleSelectGroup}
              />
            ) : (
              <span className={css.titleChip} title={activeEntry.title}>
                {activeEntry.title}
              </span>
            )}

            {activeGroup.versions.length > 1 ? (
              <GlassArtifactSelect
                ariaLabel={t('artifact.canvas.selectVersion')}
                dataSelectKind="version"
                value={activeEntry.id}
                options={versionOptions}
                onChange={handleSelectVersion}
                compact
                align="right"
              />
            ) : (
              <span className={css.versionPill}>
                {t('artifact.card.versionBadge', { version: activeEntry.version })}
              </span>
            )}
          </div>

          <div className={css.segmented} role="group">
            <button
              type="button"
              className={css.segBtn}
              aria-pressed={viewMode === 'preview'}
              data-apsis-artifact-mode="preview"
              onClick={() => setViewMode('preview')}
            >
              {t('artifact.canvas.modePreview')}
            </button>
            <button
              type="button"
              className={css.segBtn}
              aria-pressed={viewMode === 'source'}
              data-apsis-artifact-mode="source"
              onClick={() => setViewMode('source')}
            >
              {t('artifact.canvas.modeSource')}
            </button>
          </div>
        </div>

        {/* Row 2 (strictly single-line): Viewport or Diagram Zoom on left; Backdrop + Copy + More menu on right */}
        <div className={css.toolbarSubRow}>
          {viewMode === 'preview' ? (
            isDiagramKind ? (
              <div className={css.segmented} role="group" data-apsis-artifact-zoom="true">
                <button
                  type="button"
                  className={css.segBtn}
                  disabled={zoomPercent <= MIN_DIAGRAM_ZOOM}
                  aria-label={t('artifact.canvas.zoomOut')}
                  title={t('artifact.canvas.zoomOut')}
                  data-apsis-artifact-zoom-action="out"
                  onClick={() =>
                    setZoomPercent((prev) => Math.max(MIN_DIAGRAM_ZOOM, prev - DIAGRAM_ZOOM_STEP))
                  }
                >
                  −
                </button>
                <button
                  type="button"
                  className={css.segBtn}
                  aria-label={t('artifact.canvas.zoomFit')}
                  title={t('artifact.canvas.zoomFit')}
                  data-apsis-artifact-zoom-action="fit"
                  onClick={() => setZoomPercent(100)}
                >
                  {zoomPercent === 100 ? t('artifact.canvas.zoomFit') : `${String(zoomPercent)}%`}
                </button>
                <button
                  type="button"
                  className={css.segBtn}
                  disabled={zoomPercent >= MAX_DIAGRAM_ZOOM}
                  aria-label={t('artifact.canvas.zoomIn')}
                  title={t('artifact.canvas.zoomIn')}
                  data-apsis-artifact-zoom-action="in"
                  onClick={() =>
                    setZoomPercent((prev) => Math.min(MAX_DIAGRAM_ZOOM, prev + DIAGRAM_ZOOM_STEP))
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
                  data-apsis-artifact-viewport="desktop"
                  onClick={() => setViewport('desktop')}
                >
                  {t('artifact.canvas.viewportDesktop')}
                </button>
                <button
                  type="button"
                  className={css.segBtn}
                  aria-pressed={viewport === 'tablet'}
                  title={t('artifact.canvas.viewportTablet')}
                  data-apsis-artifact-viewport="tablet"
                  onClick={() => setViewport('tablet')}
                >
                  {t('artifact.canvas.viewportTabletShort')}
                </button>
                <button
                  type="button"
                  className={css.segBtn}
                  aria-pressed={viewport === 'mobile'}
                  title={t('artifact.canvas.viewportMobile')}
                  data-apsis-artifact-viewport="mobile"
                  onClick={() => setViewport('mobile')}
                >
                  {t('artifact.canvas.viewportMobileShort')}
                </button>
              </div>
            )
          ) : (
            <span className={css.subRowSpacer} />
          )}

          <div className={css.toolbarActions}>
            {viewMode === 'preview' ? (
              <button
                type="button"
                className={css.toolIconBtn}
                aria-pressed={backdrop === 'light'}
                aria-label={
                  backdrop === 'light'
                    ? t('artifact.canvas.backdropDark')
                    : t('artifact.canvas.backdropLight')
                }
                title={
                  backdrop === 'light'
                    ? t('artifact.canvas.backdropDark')
                    : t('artifact.canvas.backdropLight')
                }
                data-apsis-artifact-backdrop={backdrop}
                onClick={() => setBackdrop((prev) => (prev === 'theme' ? 'light' : 'theme'))}
              >
                {backdrop === 'light' ? MOON_ICON : SUN_MOON_ICON}
              </button>
            ) : null}

            <button
              type="button"
              className={css.toolBtn}
              data-apsis-artifact-copy="true"
              onClick={() => {
                void handleCopySource()
              }}
            >
              {copied ? t('artifact.canvas.copied') : t('artifact.canvas.copySource')}
            </button>

            <div ref={moreWrapRef} className={css.moreWrap}>
              <button
                type="button"
                className={allowExternal ? `${css.toolIconBtn} ${css.toolBtnWarn}` : css.toolIconBtn}
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                aria-label={t('artifact.canvas.moreActions')}
                title={
                  allowExternal
                    ? `${t('artifact.canvas.moreActions')} · ${t('artifact.canvas.externalOn')}`
                    : t('artifact.canvas.moreActions')
                }
                data-apsis-artifact-more-toggle="true"
                onClick={() => setMoreOpen((prev) => !prev)}
              >
                {MORE_ICON}
                {allowExternal ? <span className={css.warnDot} aria-hidden="true" /> : null}
              </button>

              {moreOpen ? (
                <div
                  className={`${css.selectMenu} ${css.selectMenuRight}`}
                  role="menu"
                  aria-label={t('artifact.canvas.moreActions')}
                  data-apsis-artifact-more-menu="true"
                >
                  {canExportSvgPng ? (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        className={css.selectOption}
                        disabled={exportBusy}
                        data-apsis-artifact-export="svg"
                        onClick={() => {
                          void handleExportSvg()
                        }}
                      >
                        <span className={css.selectOptionLabel}>{t('artifact.canvas.exportSvg')}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className={css.selectOption}
                        disabled={exportBusy}
                        data-apsis-artifact-export="png"
                        onClick={() => {
                          void handleExportPng()
                        }}
                      >
                        <span className={css.selectOptionLabel}>{t('artifact.canvas.exportPng')}</span>
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      role="menuitem"
                      className={css.selectOption}
                      data-apsis-artifact-export="html"
                      onClick={handleExportHtml}
                    >
                      <span className={css.selectOptionLabel}>{t('artifact.canvas.exportHtml')}</span>
                    </button>
                  )}

                  <button
                    type="button"
                    role="menuitem"
                    className={css.selectOption}
                    aria-expanded={saveOpen}
                    data-apsis-artifact-save-toggle="true"
                    onClick={() => {
                      setMoreOpen(false)
                      setSaveOpen((prev) => !prev)
                    }}
                  >
                    <span className={css.selectOptionLabel}>{t('artifact.canvas.saveWorkspace')}</span>
                  </button>

                  <div className={css.menuDivider} role="separator" />

                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={allowExternal}
                    className={allowExternal ? `${css.selectOption} ${css.selectOptionWarn}` : css.selectOption}
                    title={
                      allowExternal
                        ? t('artifact.canvas.externalTooltipOn')
                        : t('artifact.canvas.externalTooltipOff')
                    }
                    data-apsis-artifact-external={allowExternal ? 'on' : 'off'}
                    onClick={() => {
                      handleToggleExternal()
                      setMoreOpen(false)
                    }}
                  >
                    <span className={css.selectDot} aria-hidden="true" />
                    <span className={css.selectOptionLabel}>
                      {allowExternal ? t('artifact.canvas.externalOn') : t('artifact.canvas.externalOff')}
                    </span>
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {saveOpen ? (
        <div className={css.saveBar} data-apsis-artifact-save-bar="true">
          <input
            type="text"
            className={css.saveInput}
            value={savePath}
            placeholder={t('artifact.canvas.savePathPlaceholder')}
            aria-label={t('artifact.canvas.savePathPlaceholder')}
            data-apsis-artifact-save-input="true"
            onChange={(e) => setSavePath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                void handleConfirmSave()
              } else if (e.key === 'Escape') {
                setSaveOpen(false)
              }
            }}
          />
          <button
            type="button"
            className={css.toolBtn}
            disabled={saving}
            data-apsis-artifact-save-confirm="true"
            onClick={() => {
              void handleConfirmSave()
            }}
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
      ) : null}

      {saveBanner ? (
        <div
          className={
            saveBanner.tone === 'error'
              ? `${css.statusBar} ${css.statusError}`
              : saveBanner.tone === 'success'
                ? `${css.statusBar} ${css.statusSuccess}`
                : css.statusBar
          }
          role="status"
          data-apsis-artifact-status={saveBanner.tone}
        >
          <span>{saveBanner.message}</span>
          <button
            type="button"
            className={css.statusDismissBtn}
            aria-label={t('artifact.canvas.dismissStatus')}
            title={t('artifact.canvas.dismissStatus')}
            data-apsis-artifact-status-dismiss="true"
            onClick={() => setSaveBanner(null)}
          >
            ×
          </button>
        </div>
      ) : null}

      {viewMode === 'source' ? (
        <pre className={css.sourceView} data-apsis-artifact-source-view="true">
          <code>{activeEntry.code}</code>
        </pre>
      ) : runtimeState.loading ? (
        <div className={css.emptyState} data-apsis-artifact-runtime="loading">
          <p className={css.emptyHint}>{t('artifact.canvas.loadingRuntime')}</p>
        </div>
      ) : runtimeState.error ? (
        <div className={css.emptyState} data-apsis-artifact-runtime="error">
          <p className={css.emptyTitle}>
            {t('artifact.canvas.runtimeError', { message: runtimeState.error })}
          </p>
          <button
            type="button"
            className={css.toolBtn}
            data-apsis-artifact-runtime-retry="true"
            onClick={() => setRuntimeRetrySeq((seq) => seq + 1)}
          >
            {t('artifact.canvas.retryRuntime')}
          </button>
        </div>
      ) : (
        <div
          ref={setStageEl}
          className={isDiagramZoomed ? `${css.stage} ${css.stageZoomed}` : css.stage}
          data-viewport={isDiagramKind ? 'desktop' : viewport}
          data-backdrop={backdrop}
          data-zoom-percent={isDiagramKind ? String(zoomPercent) : undefined}
          data-apsis-artifact-stage="true"
        >
          {/* Always preserve the single `.scaleBox > .frameWrap > iframe` tree so switching
              Desktop <-> Tablet <-> Mobile or Zoom never unmounts/rebuilds the iframe (`R2-06`). */}
          <div
            className={scaleBoxStyle ? css.scaleBox : css.scaleBoxFluid}
            style={scaleBoxStyle}
            data-apsis-artifact-scale-box={scaleBoxStyle ? 'true' : 'false'}
          >
            <div
              className={
                frameScaleStyle ? `${css.frameWrap} ${css.frameWrapScaled}` : css.frameWrap
              }
              style={frameScaleStyle}
            >
              <iframe
                className={css.iframe}
                // SECURITY INVARIANT: NEVER add `allow-same-origin`.
                sandbox="allow-scripts"
                srcDoc={srcDoc}
                title={t('artifact.canvas.iframeTitle', { title: activeEntry.title })}
                data-apsis-artifact-iframe="true"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
