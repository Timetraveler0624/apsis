import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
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
  readonly t: ShellTranslate
  readonly fetchImpl?: typeof fetch
  readonly mermaidApi?: MermaidApiLike
}

type CanvasViewMode = 'preview' | 'source'

type SaveBannerState =
  | null
  | { readonly tone: 'success' | 'info' | 'error'; readonly message: string }

interface GlassSelectOption {
  readonly value: string
  readonly label: string
}

function GlassArtifactSelect({
  ariaLabel,
  dataSelectKind,
  value,
  options,
  onChange,
  compact = false,
}: {
  readonly ariaLabel: string
  readonly dataSelectKind: 'group' | 'version'
  readonly value: string
  readonly options: readonly GlassSelectOption[]
  readonly onChange: (nextValue: string) => void
  readonly compact?: boolean
}): ReactNode {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)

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
        setOpen(false)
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
        type="button"
        className={compact ? `${css.selectTrigger} ${css.selectTriggerCompact}` : css.selectTrigger}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-apsis-artifact-select={dataSelectKind}
        title={activeOption?.label}
        onClick={() => setOpen((prev) => !prev)}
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
          className={css.selectMenu}
          role="listbox"
          aria-label={ariaLabel}
          data-apsis-artifact-menu={dataSelectKind}
        >
          {options.map((opt) => {
            const selected = opt.value === value
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={selected}
                className={selected ? `${css.selectOption} ${css.selectOptionActive}` : css.selectOption}
                data-apsis-artifact-option={opt.value}
                onClick={() => {
                  onChange(opt.value)
                  setOpen(false)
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
  t,
  fetchImpl,
  mermaidApi,
}: ArtifactCanvasTabProps): ReactNode {
  const storeSnap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const sessionKey = normalizeArtifactSessionKey(sessionId)

  const [viewMode, setViewMode] = useState<CanvasViewMode>('preview')
  const [viewport, setViewport] = useState<ArtifactViewportPreset>('desktop')
  const [copied, setCopied] = useState(false)
  const [saveOpen, setSaveOpen] = useState(false)
  const [savePath, setSavePath] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveBanner, setSaveBanner] = useState<SaveBannerState>(null)
  const [exportBusy, setExportBusy] = useState(false)

  const [runtimeState, setRuntimeState] = useState<{
    readonly kind: string | null
    readonly loading: boolean
    readonly error: string | null
    readonly bundle: ArtifactRuntimeBundle
  }>({ kind: null, loading: false, error: null, bundle: {} })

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
  }, [store, sessionKey, navArtifactId, navFingerprint, navGroupKey])

  const selection = storeSnap.selectionBySession[sessionKey]

  const activeEntry: ArtifactEntry | undefined = useMemo(() => {
    if (entries.length === 0) return undefined
    if (selection?.artifactId) {
      const byId = entries.find((entry) => entry.id === selection.artifactId)
      if (byId) return byId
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
    }
    if (selection?.groupKey) {
      const group = groups.find((g) => g.groupKey === selection.groupKey)
      if (group) return group.latest
    }
    return groups[groups.length - 1]?.latest ?? entries[entries.length - 1]
  }, [entries, groups, selection])

  const activeGroup: ArtifactVersionGroup | undefined = useMemo(() => {
    if (!activeEntry) return undefined
    return groups.find((g) => g.groupKey === activeEntry.groupKey)
  }, [activeEntry, groups])

  // Keep save input synchronized with active artifact filename when switching artifacts.
  useEffect(() => {
    if (!activeEntry) return
    setSavePath(activeEntry.filename)
    setSaveBanner(null)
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
      prev.kind === activeKind && !prev.error && Object.keys(prev.bundle).length > 0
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
  }, [activeKind, fetchImpl])

  // Per-session, per-artifact external HTTPS opt-in (STRICTLY false by default).
  const allowExternal = activeEntry
    ? storeSnap.allowExternalByKey[makeArtifactExternalKey(sessionKey, activeEntry.id)] === true
    : false

  const srcDoc = useMemo(() => {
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
    })
  }, [activeEntry, allowExternal, runtimeState])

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
        theme: 'dark',
        ...(mermaidApi ? { mermaidApi } : {}),
      })
      return result.ok ? result.svg : null
    }
    return null
  }, [activeEntry, mermaidApi])

  const handleExportSvg = useCallback(async () => {
    if (!activeEntry || exportBusy) return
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
    setExportBusy(true)
    try {
      const svg = await resolveSvgForExport()
      if (!svg) {
        setSaveBanner({ tone: 'error', message: t('artifact.canvas.exportError') })
        return
      }
      await exportSvgAsPngDownload(svg, activeEntry.filename)
    } catch {
      setSaveBanner({ tone: 'error', message: t('artifact.canvas.exportError') })
    } finally {
      setExportBusy(false)
    }
  }, [activeEntry, exportBusy, resolveSvgForExport, t])

  const handleExportHtml = useCallback(() => {
    if (!activeEntry) return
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
          })
    exportHtmlDownload(htmlPayload, activeEntry.filename)
  }, [activeEntry, srcDoc, allowExternal, runtimeState.bundle])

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
    return (
      <div className={css.root} data-apsis-artifact-canvas="empty">
        <div className={css.emptyState}>
          <span className={css.emptyBadge} aria-hidden="true">
            <ApsisArtifactIcon size={20} />
          </span>
          <p className={css.emptyTitle}>{t('artifact.canvas.emptyTitle')}</p>
          <p className={css.emptyHint}>{t('artifact.canvas.emptyHint')}</p>
        </div>
      </div>
    )
  }

  const canExportSvgPng = activeEntry.kind === 'svg' || activeEntry.kind === 'mermaid'
  const groupOptions: readonly GlassSelectOption[] = groups.map((group) => ({
    value: group.groupKey,
    label: group.title,
  }))
  const versionOptions: readonly GlassSelectOption[] = activeGroup.versions.map((ver) => ({
    value: ver.id,
    label: t('artifact.card.versionBadge', { version: ver.version }),
  }))

  return (
    <div
      className={css.root}
      data-apsis-artifact-canvas="active"
      data-artifact-kind={activeEntry.kind}
      data-artifact-id={activeEntry.id}
    >
      <div className={css.toolbar} data-apsis-artifact-toolbar="true">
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

        <div className={css.toolbarSubRow}>
          {viewMode === 'preview' ? (
            <div className={css.segmented} role="group">
              <button
                type="button"
                className={css.segBtn}
                aria-pressed={viewport === 'desktop'}
                data-apsis-artifact-viewport="desktop"
                onClick={() => setViewport('desktop')}
              >
                {t('artifact.canvas.viewportDesktop')}
              </button>
              <button
                type="button"
                className={css.segBtn}
                aria-pressed={viewport === 'tablet'}
                data-apsis-artifact-viewport="tablet"
                onClick={() => setViewport('tablet')}
              >
                {t('artifact.canvas.viewportTablet')}
              </button>
              <button
                type="button"
                className={css.segBtn}
                aria-pressed={viewport === 'mobile'}
                data-apsis-artifact-viewport="mobile"
                onClick={() => setViewport('mobile')}
              >
                {t('artifact.canvas.viewportMobile')}
              </button>
            </div>
          ) : (
            <span className={css.subRowSpacer} />
          )}

          <div className={css.toolbarActions}>
            <button
              type="button"
              className={allowExternal ? `${css.toolBtn} ${css.toolBtnWarn}` : css.toolBtn}
              aria-pressed={allowExternal}
              title={
                allowExternal
                  ? t('artifact.canvas.externalTooltipOn')
                  : t('artifact.canvas.externalTooltipOff')
              }
              data-apsis-artifact-external={allowExternal ? 'on' : 'off'}
              onClick={handleToggleExternal}
            >
              {allowExternal ? t('artifact.canvas.externalOn') : t('artifact.canvas.externalOff')}
            </button>

            {canExportSvgPng ? (
              <>
                <button
                  type="button"
                  className={css.toolBtn}
                  disabled={exportBusy}
                  data-apsis-artifact-export="svg"
                  onClick={() => {
                    void handleExportSvg()
                  }}
                >
                  {t('artifact.canvas.exportSvg')}
                </button>
                <button
                  type="button"
                  className={css.toolBtn}
                  disabled={exportBusy}
                  data-apsis-artifact-export="png"
                  onClick={() => {
                    void handleExportPng()
                  }}
                >
                  {t('artifact.canvas.exportPng')}
                </button>
              </>
            ) : (
              <button
                type="button"
                className={css.toolBtn}
                data-apsis-artifact-export="html"
                onClick={handleExportHtml}
              >
                {t('artifact.canvas.exportHtml')}
              </button>
            )}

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

            <button
              type="button"
              className={css.toolBtn}
              aria-expanded={saveOpen}
              data-apsis-artifact-save-toggle="true"
              onClick={() => setSaveOpen((prev) => !prev)}
            >
              {t('artifact.canvas.saveWorkspace')}
            </button>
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
        </div>
      ) : (
        <div className={css.stage} data-viewport={viewport} data-apsis-artifact-stage="true">
          <div className={css.frameWrap}>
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
      )}
    </div>
  )
}
