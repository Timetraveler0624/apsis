import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type TextareaHTMLAttributes,
} from 'react'
import { createPortal } from 'react-dom'
import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../../i18n.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsEmptyState,
  SettingsInput,
} from '../../settings/components/SettingsControls.js'
import { normalizeHexColor } from '../avatar-utils.js'
import { renderNonImageAvatarGlyph } from '../../shared/avatar-presets.js'
import type {
  ApsisAtomicItemCategory,
  ApsisMemoryFileEntryLike,
  ApsisMemoryFileKind,
  ApsisMemoryFileReadResultLike,
  ApsisMemoryPageAdapter,
  ApsisMemorySearchHitLike,
  ApsisMemorySourceKind,
  MemoryPageAdapterState,
  MemoryPageLocale,
} from '../types.js'
import css from './MemoryPageShared.module.css'

export { css as memoryPageSharedCss }

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

// ---------------------------------------------------------------------------
// Reactive Adapter Hooks
// ---------------------------------------------------------------------------

export function useMemoryPageState(adapter: ApsisMemoryPageAdapter): MemoryPageAdapterState {
  return useSyncExternalStore(
    adapter.state.subscribe,
    adapter.state.getSnapshot,
    adapter.state.getSnapshot,
  )
}

export function useMemoryPageLocale(adapter: ApsisMemoryPageAdapter): MemoryPageLocale {
  return useSyncExternalStore(
    adapter.locale.subscribe,
    adapter.locale.getSnapshot,
    adapter.locale.getSnapshot,
  )
}

export function useMemoryPageTranslator(
  adapter: ApsisMemoryPageAdapter,
  explicitT?: ShellTranslate,
): ShellTranslate {
  const locale = useMemoryPageLocale(adapter)
  const fallbackT = useMemo(() => createShellTranslator(locale), [locale])
  return explicitT ?? fallbackT
}

// ---------------------------------------------------------------------------
// Pure Formatting & Locale Mapping Helpers
// ---------------------------------------------------------------------------

export function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message
  if (typeof err === 'string' && err.trim()) return err
  return String(err)
}

export function formatMemoryTimestamp(ts: number | string | undefined | null): string {
  if (ts === undefined || ts === null || ts === '') return ''
  const date = typeof ts === 'number' ? new Date(ts) : new Date(ts)
  const ms = date.getTime()
  if (!Number.isFinite(ms)) {
    return typeof ts === 'string' ? ts : ''
  }
  const yyyy = date.getFullYear()
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mi = String(date.getMinutes()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`
}

export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return '0'
  return Math.round(value).toLocaleString()
}

export function memoryCategoryLabelKey(category: ApsisAtomicItemCategory): ApsisShellLocaleKey {
  switch (category) {
    case 'facts_and_prefs':
      return 'memoryPage.memories.category.facts_and_prefs'
    case 'experiences':
      return 'memoryPage.memories.category.experiences'
    case 'observations':
      return 'memoryPage.memories.category.observations'
    case 'passersby':
      return 'memoryPage.memories.category.passersby'
    case 'shared_facts':
      return 'memoryPage.memories.category.shared_facts'
  }
}

export function memorySourceLabelKey(source: ApsisMemorySourceKind): ApsisShellLocaleKey {
  switch (source) {
    case 'session':
      return 'memoryPage.memories.source.session'
    case 'import':
      return 'memoryPage.memories.source.import'
    case 'manual':
      return 'memoryPage.memories.source.manual'
    case 'solo':
      return 'memoryPage.memories.source.solo'
  }
}

export function memoryChannelLabelKey(
  channel: ApsisMemorySearchHitLike['channel'],
): ApsisShellLocaleKey {
  switch (channel) {
    case 'fts':
      return 'memoryPage.memories.channel.fts'
    case 'vector':
      return 'memoryPage.memories.channel.vector'
    case 'hybrid':
      return 'memoryPage.memories.channel.hybrid'
    case 'substring':
      return 'memoryPage.memories.channel.substring'
  }
}

export function memoryFileKindLabelKey(kind: ApsisMemoryFileKind): ApsisShellLocaleKey {
  switch (kind) {
    case 'core':
      return 'memoryPage.memories.filesDrawer.kind.core'
    case 'handoff':
      return 'memoryPage.memories.filesDrawer.kind.handoff'
    case 'cognition':
      return 'memoryPage.memories.filesDrawer.kind.cognition'
    case 'journal':
      return 'memoryPage.memories.filesDrawer.kind.journal'
    case 'items':
      return 'memoryPage.memories.filesDrawer.kind.items'
    case 'archive':
      return 'memoryPage.memories.filesDrawer.kind.archive'
    case 'inbox':
      return 'memoryPage.memories.filesDrawer.kind.inbox'
    case 'tombstone':
      return 'memoryPage.memories.filesDrawer.kind.tombstone'
    case 'shared':
      return 'memoryPage.memories.filesDrawer.kind.shared'
    case 'conflict':
      return 'memoryPage.memories.filesDrawer.kind.conflict'
  }
}

// ---------------------------------------------------------------------------
// AgentAvatarBadge
// ---------------------------------------------------------------------------

const SAFE_AVATAR_SRC_RE = /^(?:\/|https?:\/\/|data:image\/)/i
const SAFE_APSIS_CSS_VAR_RE = /^var\(--apsis-[a-z0-9-]+\)$/i

function isRenderableAvatarSrc(raw: string | undefined): raw is string {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  return trimmed.length > 0 && SAFE_AVATAR_SRC_RE.test(trimmed)
}

function sanitizeAccentColor(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const hex = normalizeHexColor(trimmed)
  if (hex) return hex
  if (SAFE_APSIS_CSS_VAR_RE.test(trimmed)) return trimmed
  return undefined
}

export interface AgentAvatarBadgeProps {
  readonly displayName: string
  readonly avatar?: string
  readonly accentColor?: string
  readonly size?: 'sm' | 'md' | 'lg'
  readonly className?: string
}

export function AgentAvatarBadge({
  displayName,
  avatar,
  accentColor,
  size = 'md',
  className,
}: AgentAvatarBadgeProps): ReactNode {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const trimmedAvatar = typeof avatar === 'string' ? avatar.trim() : ''
  const showImage = isRenderableAvatarSrc(trimmedAvatar) && failedSrc !== trimmedAvatar

  const safeAccent = sanitizeAccentColor(accentColor)
  const accentStyle = useMemo<CSSProperties | undefined>(
    () => (safeAccent ? ({ '--apsis-avatar-accent': safeAccent } as CSSProperties) : undefined),
    [safeAccent],
  )

  const glyph = useMemo(
    () => renderNonImageAvatarGlyph(displayName, trimmedAvatar),
    [displayName, trimmedAvatar],
  )

  return (
    <span
      className={cx(
        css.avatarBadge,
        safeAccent && css.avatarBadgeTinted,
        size === 'sm' && css.avatarSm,
        size === 'md' && css.avatarMd,
        size === 'lg' && css.avatarLg,
        className,
      )}
      style={accentStyle}
      aria-hidden="true"
    >
      {showImage ? (
        <img
          className={css.avatarImg}
          src={trimmedAvatar}
          alt={displayName}
          draggable={false}
          onError={() => setFailedSrc(trimmedAvatar)}
        />
      ) : (
        <span className={css.avatarGlyph}>{glyph}</span>
      )}
    </span>
  )
}

// ---------------------------------------------------------------------------
// MemoryTextarea (aligned with SettingsInput tokens)
// ---------------------------------------------------------------------------

export interface MemoryTextareaProps
  extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'className'> {
  readonly mono?: boolean
  readonly className?: string
}

export function MemoryTextarea({
  mono = false,
  className,
  ...rest
}: MemoryTextareaProps): ReactNode {
  return <textarea className={cx(css.textarea, mono && css.textareaMono, className)} {...rest} />
}

// ---------------------------------------------------------------------------
// MemoryInspectorDrawer
// ---------------------------------------------------------------------------

export interface MemoryInspectorDrawerProps {
  readonly open: boolean
  readonly title: string
  readonly subtitle?: string
  readonly closeLabel: string
  readonly onClose: () => void
  readonly headerActions?: ReactNode
  readonly children: ReactNode
  readonly className?: string
  readonly 'data-testid'?: string
}

export function MemoryInspectorDrawer({
  open,
  title,
  subtitle,
  closeLabel,
  onClose,
  headerActions,
  children,
  className,
  'data-testid': testId,
}: MemoryInspectorDrawerProps): ReactNode {
  const titleId = useId()
  const subtitleId = useId()
  const panelRef = useRef<HTMLDivElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onCloseRef.current()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    panelRef.current?.focus()
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  if (!open) return null

  return (
    <div
      className={css.drawerBackdrop}
      onClick={event => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={subtitle ? subtitleId : undefined}
        tabIndex={-1}
        className={cx(css.drawerPanel, className)}
        data-testid={testId}
      >
        <header className={css.drawerHeader}>
          <div className={css.drawerTitleGroup}>
            <h3 id={titleId} className={css.drawerTitle}>
              {title}
            </h3>
            {subtitle && (
              <p id={subtitleId} className={css.drawerSubtitle}>
                {subtitle}
              </p>
            )}
          </div>
          <div className={css.drawerHeaderActions}>
            {headerActions}
            <SettingsButton
              size="sm"
              variant="ghost"
              ariaLabel={closeLabel}
              onClick={onClose}
            >
              {closeLabel}
            </SettingsButton>
          </div>
        </header>
        <div className={css.drawerBody}>{children}</div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// MemoryConfirmModal
// ---------------------------------------------------------------------------

export interface MemoryConfirmModalProps {
  readonly open: boolean
  readonly title: string
  readonly description: string
  readonly confirmLabel: string
  readonly busyLabel?: string
  readonly cancelLabel: string
  readonly confirmVariant?: 'danger' | 'primary' | 'default'
  readonly busy?: boolean
  readonly error?: string | null
  readonly inputLabel?: string
  readonly inputPlaceholder?: string
  readonly inputValue?: string
  readonly onInputChange?: (next: string) => void
  readonly onConfirm: () => void
  readonly onCancel: () => void
  readonly 'data-testid'?: string
}

function resolveActiveApsisTheme(anchorEl: Element | null): string {
  const fromAncestor = anchorEl
    ?.closest?.('[data-apsis-theme]')
    ?.getAttribute?.('data-apsis-theme')
    ?.trim()
  if (fromAncestor) return fromAncestor
  if (typeof document !== 'undefined') {
    const fromRoot = document.documentElement?.getAttribute?.('data-apsis-theme')?.trim()
    if (fromRoot) return fromRoot
    const fromBody = document.body?.getAttribute?.('data-apsis-theme')?.trim()
    if (fromBody) return fromBody
    const fromAny = document
      .querySelector?.('[data-apsis-theme]')
      ?.getAttribute?.('data-apsis-theme')
      ?.trim()
    if (fromAny) return fromAny
  }
  return 'nord'
}

export function MemoryConfirmModal({
  open,
  title,
  description,
  confirmLabel,
  busyLabel,
  cancelLabel,
  confirmVariant = 'danger',
  busy = false,
  error = null,
  inputLabel,
  inputPlaceholder,
  inputValue,
  onInputChange,
  onConfirm,
  onCancel,
  'data-testid': testId,
}: MemoryConfirmModalProps): ReactNode {
  const titleId = useId()
  const descId = useId()
  const inputId = useId()
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const onCancelRef = useRef(onCancel)
  onCancelRef.current = onCancel
  const [portalTheme, setPortalTheme] = useState<string>(() => resolveActiveApsisTheme(null))

  useEffect(() => {
    if (!open) return
    setPortalTheme(resolveActiveApsisTheme(anchorRef.current))
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) {
        event.stopPropagation()
        onCancelRef.current()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    panelRef.current?.focus()
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, busy])

  if (!open) return null

  const resolvedTheme = resolveActiveApsisTheme(anchorRef.current) || portalTheme
  const modalNode = (
    <div
      className={css.modalBackdrop}
      data-apsis-theme={resolvedTheme}
      data-apsis-modal-portal="true"
      onClick={event => {
        if (event.target === event.currentTarget && !busy) {
          onCancel()
        }
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
        className={css.modalPanel}
        data-testid={testId}
      >
        <div className={css.modalHeader}>
          <h3 id={titleId} className={css.modalTitle}>
            {title}
          </h3>
          <p id={descId} className={css.modalDesc}>
            {description}
          </p>
        </div>

        {onInputChange && (
          <div className={css.modalField}>
            {inputLabel && (
              <label htmlFor={inputId} className={css.modalFieldLabel}>
                {inputLabel}
              </label>
            )}
            <SettingsInput
              id={inputId}
              disabled={busy}
              value={inputValue ?? ''}
              placeholder={inputPlaceholder}
              onChange={event => onInputChange(event.target.value)}
            />
          </div>
        )}

        {error && <SettingsBanner tone="danger">{error}</SettingsBanner>}

        <div className={css.modalActions}>
          <SettingsButton size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </SettingsButton>
          <SettingsButton
            size="sm"
            variant={confirmVariant}
            disabled={busy}
            onClick={onConfirm}
          >
            {busy && busyLabel ? busyLabel : confirmLabel}
          </SettingsButton>
        </div>
      </div>
    </div>
  )

  return (
    <>
      <span ref={anchorRef} hidden aria-hidden="true" />
      {typeof document !== 'undefined' && document.body
        ? createPortal(modalNode, document.body)
        : modalNode}
    </>
  )
}

// ---------------------------------------------------------------------------
// MemoryConfirmBar (lightweight inline confirmation bar)
// ---------------------------------------------------------------------------

export interface MemoryConfirmBarProps {
  readonly title: string
  readonly description?: string
  readonly confirmLabel: string
  readonly busyLabel?: string
  readonly cancelLabel: string
  readonly tone?: 'neutral' | 'danger'
  readonly confirmVariant?: 'danger' | 'primary' | 'default'
  readonly busy?: boolean
  readonly error?: string | null
  readonly inputLabel?: string
  readonly inputPlaceholder?: string
  readonly inputValue?: string
  readonly onInputChange?: (next: string) => void
  readonly onConfirm: () => void
  readonly onCancel: () => void
  readonly className?: string
  readonly 'data-testid'?: string
}

export function MemoryConfirmBar({
  title,
  description,
  confirmLabel,
  busyLabel,
  cancelLabel,
  tone = 'danger',
  confirmVariant = 'danger',
  busy = false,
  error = null,
  inputLabel,
  inputPlaceholder,
  inputValue,
  onInputChange,
  onConfirm,
  onCancel,
  className,
  'data-testid': testId,
}: MemoryConfirmBarProps): ReactNode {
  const inputId = useId()

  return (
    <div
      role="region"
      aria-label={title}
      className={cx(css.confirmBar, tone === 'danger' && css.confirmBarDanger, className)}
      data-testid={testId}
    >
      <div className={css.confirmBarText}>
        <p className={css.confirmBarTitle}>{title}</p>
        {description && <p className={css.confirmBarDesc}>{description}</p>}
      </div>

      {error && <SettingsBanner tone="danger">{error}</SettingsBanner>}

      <div className={css.confirmBarRow}>
        {onInputChange && (
          <div className={css.confirmBarInput}>
            <SettingsInput
              id={inputId}
              aria-label={inputLabel ?? inputPlaceholder}
              disabled={busy}
              value={inputValue ?? ''}
              placeholder={inputPlaceholder}
              onChange={event => onInputChange(event.target.value)}
            />
          </div>
        )}
        <div className={css.confirmBarButtons}>
          <SettingsButton size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </SettingsButton>
          <SettingsButton
            size="sm"
            variant={confirmVariant}
            disabled={busy}
            onClick={onConfirm}
          >
            {busy && busyLabel ? busyLabel : confirmLabel}
          </SettingsButton>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// MemoryFileInspectorDrawer (reusable read-only raw memory file viewer)
// ---------------------------------------------------------------------------

export interface MemoryFileInspectorDrawerProps {
  readonly adapter: ApsisMemoryPageAdapter
  readonly agentId?: string
  readonly open: boolean
  readonly initialRelPath?: string | null
  readonly singleFileOnly?: boolean
  readonly onClose: () => void
  readonly t: ShellTranslate
  readonly 'data-testid'?: string
}

export function MemoryFileInspectorDrawer({
  adapter,
  agentId,
  open,
  initialRelPath = null,
  singleFileOnly = false,
  onClose,
  t,
  'data-testid': testId,
}: MemoryFileInspectorDrawerProps): ReactNode {
  const [files, setFiles] = useState<readonly ApsisMemoryFileEntryLike[]>([])
  const [filesLoading, setFilesLoading] = useState(false)
  const [filesError, setFilesError] = useState<string | null>(null)
  const [selectedRelPath, setSelectedRelPath] = useState<string | null>(initialRelPath)
  const [fileData, setFileData] = useState<ApsisMemoryFileReadResultLike | null>(null)
  const [fileLoading, setFileLoading] = useState(false)
  const [fileError, setFileError] = useState<string | null>(null)

  const listReqRef = useRef(0)
  const readReqRef = useRef(0)

  // Load file list when opened (unless singleFileOnly)
  useEffect(() => {
    if (!open) return
    if (singleFileOnly) {
      setFiles([])
      setFilesError(null)
      setFilesLoading(false)
      setSelectedRelPath(initialRelPath ?? null)
      return
    }

    const reqId = ++listReqRef.current
    setFilesLoading(true)
    setFilesError(null)
    void adapter.memory
      .listFiles(agentId)
      .then(result => {
        if (reqId !== listReqRef.current) return
        const nextFiles = result.files.filter(f => f.exists)
        setFiles(nextFiles)
        setFilesLoading(false)
        setSelectedRelPath(prev => {
          if (initialRelPath) return initialRelPath
          if (prev && nextFiles.some(f => f.relPath === prev)) return prev
          const core = nextFiles.find(f => f.kind === 'core')
          return core?.relPath ?? nextFiles[0]?.relPath ?? null
        })
      })
      .catch(err => {
        if (reqId !== listReqRef.current) return
        setFiles([])
        setFilesError(formatErrorMessage(err))
        setFilesLoading(false)
      })
  }, [adapter, agentId, open, initialRelPath, singleFileOnly])

  // Sync explicit initialRelPath when drawer re-opens on another file
  useEffect(() => {
    if (open && initialRelPath) {
      setSelectedRelPath(initialRelPath)
    }
  }, [open, initialRelPath])

  // Read selected file content
  useEffect(() => {
    if (!open || !selectedRelPath) {
      setFileData(null)
      setFileError(null)
      setFileLoading(false)
      return
    }

    const reqId = ++readReqRef.current
    setFileLoading(true)
    setFileError(null)
    void adapter.memory
      .readFile(selectedRelPath, agentId)
      .then(result => {
        if (reqId !== readReqRef.current) return
        setFileData(result)
        setFileLoading(false)
      })
      .catch(err => {
        if (reqId !== readReqRef.current) return
        setFileData(null)
        setFileError(formatErrorMessage(err))
        setFileLoading(false)
      })
  }, [adapter, agentId, open, selectedRelPath])

  const formatDisplayRelPath = (relPath: string): string => {
    const agentPrefix = agentId ? `agents/${agentId}/` : ''
    return agentPrefix && relPath.startsWith(agentPrefix)
      ? relPath.slice(agentPrefix.length)
      : relPath
  }

  const previewNode = (
    <div className={css.filePreviewPane}>
      {selectedRelPath ? (
        <>
          <div className={css.filePreviewMeta}>
            <span className={css.filePreviewPath} title={selectedRelPath}>
              {formatDisplayRelPath(selectedRelPath)}
            </span>
            {fileData && (
              <span>
                {formatMemoryTimestamp(fileData.mtimeMs)}
              </span>
            )}
          </div>
          {fileData?.truncated && (
            <SettingsBanner tone="warn">
              {t('memoryPage.memories.filesDrawer.truncated')}
            </SettingsBanner>
          )}
          {fileLoading ? (
            <SettingsEmptyState message={t('memoryPage.common.loading')} />
          ) : fileError ? (
            <SettingsBanner tone="danger">{fileError}</SettingsBanner>
          ) : (fileData?.content ?? '').trim().length === 0 ? (
            <SettingsEmptyState message={t('memoryPage.memories.filesDrawer.emptyFile')} />
          ) : (
            <pre className={css.filePreviewCode}>{fileData?.content ?? ''}</pre>
          )}
        </>
      ) : (
        <SettingsEmptyState message={t('memoryPage.memories.filesDrawer.selectPrompt')} />
      )}
    </div>
  )

  return (
    <MemoryInspectorDrawer
      open={open}
      title={t('memoryPage.memories.filesDrawer.title')}
      subtitle={t('memoryPage.memories.filesDrawer.subtitle')}
      closeLabel={t('memoryPage.common.close')}
      onClose={onClose}
      className={!singleFileOnly ? css.drawerPanelWide : undefined}
      headerActions={
        <SettingsBadge tone="neutral">{t('memoryPage.common.readOnly')}</SettingsBadge>
      }
      data-testid={testId ?? 'memory-files-drawer'}
    >
      {filesError && <SettingsBanner tone="danger">{filesError}</SettingsBanner>}

      {singleFileOnly ? (
        <div className={css.fileInspectorSingle}>{previewNode}</div>
      ) : filesLoading && files.length === 0 ? (
        <SettingsEmptyState message={t('memoryPage.common.loading')} />
      ) : files.length === 0 ? (
        <SettingsEmptyState message={t('memoryPage.memories.filesDrawer.empty')} />
      ) : (
        <div className={css.fileInspectorSplit}>
          <div className={css.fileListPane} role="listbox" aria-label={t('memoryPage.memories.filesDrawer.title')}>
            {files.map(entry => {
              const active = entry.relPath === selectedRelPath
              const displayPath = formatDisplayRelPath(entry.relPath)
              return (
                <button
                  key={entry.relPath}
                  type="button"
                  role="option"
                  aria-selected={active}
                  title={entry.relPath}
                  className={cx(css.fileListBtn, active && css.fileListBtnActive)}
                  onClick={() => setSelectedRelPath(entry.relPath)}
                >
                  <span className={css.fileListKind}>{t(memoryFileKindLabelKey(entry.kind))}</span>
                  <span className={css.fileListPath} title={entry.relPath}>
                    {displayPath}
                  </span>
                </button>
              )
            })}
          </div>
          {previewNode}
        </div>
      )}
    </MemoryInspectorDrawer>
  )
}
