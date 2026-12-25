import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { normalizeApsisSessionId } from '../../chat/apsis-stores.js'
import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../../i18n.js'
import type { ApsisDraftStore } from '../../navigation/draft-store.js'
import { normalizeHexColor } from '../../memory-page/avatar-utils.js'
import { renderNonImageAvatarGlyph } from '../../shared/avatar-presets.js'
import { isSafeLocalAvatarSrc } from '../../shared/avatar-utils.js'
import { SettingsButton, SettingsToggle } from '../../settings/components/SettingsControls.js'
import {
  isGroupBusyError,
  isGroupNotFoundError,
  isGroupNotLoadedError,
  isGroupRetryUnavailableError,
  isPayloadTooLargeError,
  LOUNGE_HIDE_HUMAN_DISMISSED_STORAGE_KEY,
  LOUNGE_MAX_ATTACHMENTS,
  type LoungeAdapter,
  type LoungeAttachmentValidationError,
  type LoungeLocale,
  type LoungeMember,
  type LoungeRelayPhase,
  type LoungeRoutingMode,
  type LoungeSnapshot,
} from '../types.js'
import css from './LoungeShared.module.css'

export { css as loungeSharedCss }

export function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

const RESERVED_MENTION_ALL_NAMES = new Set(['all', 'everyone', '全体', '全体成员'])

/**
 * Returns `@DisplayName` when unambiguous in the room, or falls back to `@agentId`
 * whenever the display name is empty, contains whitespace, collides with `@all`/`@全体`,
 * or collides case-insensitively with another member's display name or agentId.
 */
export function resolveSafeMentionToken(
  member: Pick<LoungeMember, 'agentId' | 'displayName'>,
  allMembers: readonly Pick<LoungeMember, 'agentId' | 'displayName'>[],
): string {
  const rawName = member.displayName.trim()
  if (!rawName || /\s/.test(rawName)) {
    return `@${member.agentId}`
  }
  const lowerName = rawName.toLowerCase()
  if (RESERVED_MENTION_ALL_NAMES.has(lowerName)) {
    return `@${member.agentId}`
  }
  const hasCollision = allMembers.some(other => {
    if (other.agentId === member.agentId) return false
    return (
      other.displayName.trim().toLowerCase() === lowerName ||
      other.agentId.trim().toLowerCase() === lowerName
    )
  })
  return hasCollision ? `@${member.agentId}` : `@${rawName}`
}

// ---------------------------------------------------------------------------
// Cross-Mount Draft Revision & Deleted-Room Guard (R3-B-P2-01)
// ---------------------------------------------------------------------------

interface LoungeRoomDraftMeta {
  revision: number
  deletedGen: number
}

const loungeDraftMetaByStore = new WeakMap<ApsisDraftStore, Map<string, LoungeRoomDraftMeta>>()

function getLoungeDraftMeta(store: ApsisDraftStore, sessionId: string): LoungeRoomDraftMeta {
  const norm = normalizeApsisSessionId(sessionId) || sessionId
  let byRoom = loungeDraftMetaByStore.get(store)
  if (!byRoom) {
    byRoom = new Map()
    loungeDraftMetaByStore.set(store, byRoom)
  }
  let meta = byRoom.get(norm)
  if (!meta) {
    meta = { revision: 0, deletedGen: 0 }
    byRoom.set(norm, meta)
  }
  return meta
}

export function getLoungeDraftGuardState(
  store: ApsisDraftStore,
  sessionId: string,
): { readonly revision: number; readonly deletedGen: number } {
  const meta = getLoungeDraftMeta(store, sessionId)
  return { revision: meta.revision, deletedGen: meta.deletedGen }
}

export function bumpLoungeDraftRevision(store: ApsisDraftStore, sessionId: string): number {
  const meta = getLoungeDraftMeta(store, sessionId)
  meta.revision += 1
  return meta.revision
}

export function markLoungeRoomDraftDeleted(store: ApsisDraftStore, sessionId: string): void {
  const meta = getLoungeDraftMeta(store, sessionId)
  meta.deletedGen += 1
  meta.revision += 1
}

// ---------------------------------------------------------------------------
// Reactive Adapter Hooks
// ---------------------------------------------------------------------------

export function useLoungeState(adapter: LoungeAdapter): LoungeSnapshot {
  return useSyncExternalStore(
    adapter.state.subscribe,
    adapter.state.getSnapshot,
    adapter.state.getSnapshot,
  )
}

export function useLoungeLocale(adapter: LoungeAdapter): LoungeLocale {
  return useSyncExternalStore(
    adapter.locale.subscribe,
    adapter.locale.getSnapshot,
    adapter.locale.getSnapshot,
  )
}

export function useLoungeTranslator(
  adapter: LoungeAdapter,
  explicitT?: ShellTranslate,
): ShellTranslate {
  const locale = useLoungeLocale(adapter)
  const fallbackT = useMemo(() => createShellTranslator(locale), [locale])
  return explicitT ?? fallbackT
}

// ---------------------------------------------------------------------------
// Pure Formatting, Accent Sanitization & Error Mapping Helpers
// ---------------------------------------------------------------------------

const SAFE_APSIS_CSS_VAR_RE = /^var\(--apsis-[a-z0-9-]+\)$/i

export function sanitizeSpeakerAccent(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const hex = normalizeHexColor(trimmed)
  if (hex) return hex
  if (SAFE_APSIS_CSS_VAR_RE.test(trimmed)) return trimmed
  return undefined
}

export function formatLoungeError(err: unknown, t: ShellTranslate): string {
  if (isGroupBusyError(err)) return t('lounge.error.roomBusy')
  if (isGroupNotFoundError(err)) return t('lounge.error.roomNotFound')
  if (isGroupNotLoadedError(err)) return t('lounge.error.roomNotLoaded')
  if (isGroupRetryUnavailableError(err)) return t('lounge.error.retryUnavailable')
  if (isPayloadTooLargeError(err)) return t('lounge.error.payloadTooLarge')
  if (err instanceof Error && err.message.trim()) return err.message.trim()
  if (typeof err === 'string' && err.trim()) return err.trim()
  return t('lounge.error.generic')
}

export function formatAttachmentValidationError(
  error: LoungeAttachmentValidationError,
  t: ShellTranslate,
): string {
  switch (error.code) {
    case 'media_too_large': return t('media.tooLarge')
    case 'unsupported_media': return t('media.unsupported')
    case 'max_count_exceeded':
      return t('lounge.composer.attachErrorCount', { max: LOUNGE_MAX_ATTACHMENTS })
    case 'unsupported_image_type':
      return t('lounge.composer.attachErrorImageType')
    case 'image_too_large':
      return t('lounge.composer.attachErrorImageSize')
    case 'file_too_large':
      return t('lounge.composer.attachErrorFileSize')
    case 'binary_file_rejected':
      return t('lounge.composer.attachErrorBinary')
    case 'empty_file':
    case 'read_failed':
      return t('lounge.composer.attachErrorRead')
  }
}

export function formatLoungeTimestamp(ts: number | string | undefined | null): string {
  if (ts === undefined || ts === null || ts === '') return ''
  const date = typeof ts === 'number' ? new Date(ts) : new Date(ts)
  const ms = date.getTime()
  if (!Number.isFinite(ms)) return ''
  const hh = String(date.getHours()).padStart(2, '0')
  const mi = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mi}`
}

export function formatByteSize(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

export function routingModeLabelKey(mode: LoungeRoutingMode): ApsisShellLocaleKey {
  switch (mode) {
    case 'mention_and_judge':
      return 'lounge.create.routing.mention_and_judge'
    case 'mention_only':
      return 'lounge.create.routing.mention_only'
    case 'round_robin':
      return 'lounge.create.routing.round_robin'
  }
}

export function routingModeShortLabelKey(mode: LoungeRoutingMode): ApsisShellLocaleKey {
  switch (mode) {
    case 'mention_and_judge':
      return 'lounge.header.routingShort.mention_and_judge'
    case 'mention_only':
      return 'lounge.header.routingShort.mention_only'
    case 'round_robin':
      return 'lounge.header.routingShort.round_robin'
  }
}

export function routingModeDescKey(mode: LoungeRoutingMode): ApsisShellLocaleKey {
  switch (mode) {
    case 'mention_and_judge':
      return 'lounge.create.routingDesc.mention_and_judge'
    case 'mention_only':
      return 'lounge.create.routingDesc.mention_only'
    case 'round_robin':
      return 'lounge.create.routingDesc.round_robin'
  }
}

export function resolveActiveApsisTheme(anchorEl: Element | null): string {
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
    const fromAny = document.querySelector?.('[data-apsis-theme]')?.getAttribute?.('data-apsis-theme')?.trim()
    if (fromAny) return fromAny
  }
  return 'nord'
}

/** Returns true when a human display name is blank or the default English fallback placeholder `'User'`. */
export function isDefaultHumanPlaceholder(raw: string | undefined | null): boolean {
  if (typeof raw !== 'string') return true
  const trimmed = raw.trim()
  return trimmed.length === 0 || trimmed.toLowerCase() === 'user'
}

export function relayPhaseBadgeKey(phase: LoungeRelayPhase): ApsisShellLocaleKey | null {
  switch (phase) {
    case 'speaking':
      return 'lounge.sidebar.badge.speaking'
    case 'thinking':
      return 'lounge.sidebar.badge.thinking'
    case 'recalling':
      return 'lounge.sidebar.badge.recalling'
    case 'compacting':
      return 'lounge.sidebar.badge.compacting'
    case 'idle':
      return null
  }
}

// ---------------------------------------------------------------------------
// LocalStorage Helper for First-Enable Hide-Human-Identity Modal
// ---------------------------------------------------------------------------

export function isHideHumanNoticeDismissed(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false
    return window.localStorage.getItem(LOUNGE_HIDE_HUMAN_DISMISSED_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function persistHideHumanNoticeDismissed(): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(LOUNGE_HIDE_HUMAN_DISMISSED_STORAGE_KEY, '1')
  } catch {
    // Ignore storage quota or private-browsing exceptions.
  }
}

// ---------------------------------------------------------------------------
// Single-Character Avatar Initials & LoungeAvatarBadge
// ---------------------------------------------------------------------------

const LOUNGE_AVATAR_STACK_MAX_VISIBLE = 3

function isRenderableAvatarSrc(raw: string | undefined): raw is string {
  return isSafeLocalAvatarSrc(raw)
}

/**
 * Extracts a single fallback initial for Lounge avatars:
 * the first CJK character or uppercase first Latin/alphanumeric character (never 2-letter strings).
 */
export function getLoungeAvatarInitial(displayName: string): string {
  const trimmed = displayName.trim()
  if (!trimmed) return '·'
  const chars = Array.from(trimmed)
  const first = chars.find(ch => /[\p{L}\p{N}]/u.test(ch)) ?? chars[0]
  if (!first) return '·'
  const upper = first.toUpperCase()
  return Array.from(upper)[0] ?? first
}

export interface LoungeAvatarBadgeProps {
  readonly displayName: string
  readonly avatar?: string
  readonly accentColor?: string
  readonly className?: string
}

export function LoungeAvatarBadge({
  displayName,
  avatar,
  accentColor,
  className,
}: LoungeAvatarBadgeProps): ReactNode {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const trimmedAvatar = typeof avatar === 'string' ? avatar.trim() : ''
  const showImage = isRenderableAvatarSrc(trimmedAvatar) && failedSrc !== trimmedAvatar

  const safeAccent = sanitizeSpeakerAccent(accentColor)
  const accentStyle = useMemo<CSSProperties | undefined>(
    () => (safeAccent ? ({ '--apsis-avatar-accent': safeAccent } as CSSProperties) : undefined),
    [safeAccent],
  )

  const initial = useMemo(() => getLoungeAvatarInitial(displayName), [displayName])
  const glyphContent = useMemo(
    () =>
      trimmedAvatar
        ? renderNonImageAvatarGlyph(displayName, trimmedAvatar, { iconSize: '56%' })
        : initial,
    [displayName, trimmedAvatar, initial],
  )

  return (
    <span
      className={cx(css.avatarBadge, className)}
      style={accentStyle}
      data-apsis-lounge-avatar="true"
      data-avatar-initial={showImage ? undefined : initial}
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
        <span className={css.avatarGlyph}>{glyphContent}</span>
      )}
    </span>
  )
}

// ---------------------------------------------------------------------------
// MemberAvatarStack (overlapping mini member badges, capped at 3 + overflow)
// ---------------------------------------------------------------------------

export interface MemberAvatarStackProps {
  readonly members: readonly LoungeMember[]
  readonly maxVisible?: number
  readonly className?: string
}

export function MemberAvatarStack({
  members,
  maxVisible = LOUNGE_AVATAR_STACK_MAX_VISIBLE,
  className,
}: MemberAvatarStackProps): ReactNode {
  const cappedMax = Math.max(
    1,
    Math.min(LOUNGE_AVATAR_STACK_MAX_VISIBLE, Math.floor(maxVisible)),
  )
  const visible = members.slice(0, cappedMax)
  const overflow = Math.max(0, members.length - visible.length)

  return (
    <span
      className={cx(css.avatarStack, className)}
      data-apsis-lounge-avatar-stack="true"
      aria-hidden="true"
    >
      {visible.map(member => (
        <span key={member.agentId} className={css.avatarStackItem}>
          <LoungeAvatarBadge
            displayName={member.displayName}
            avatar={member.avatar}
            accentColor={member.accentColor}
          />
        </span>
      ))}
      {overflow > 0 && (
        <span className={css.avatarStackOverflow} data-apsis-lounge-avatar-overflow={String(overflow)}>
          +{overflow}
        </span>
      )}
    </span>
  )
}

// ---------------------------------------------------------------------------
// LoungeHelpTip (Portaled `?` Help Tooltip — zero clipping in 332px drawer + Escape closes)
// ---------------------------------------------------------------------------

export interface LoungeHelpTipProps {
  readonly text: string
  readonly ariaLabel?: string
  readonly triggerTestId?: string
  readonly tooltipTestId?: string
  readonly className?: string
}

interface HelpTipCoords {
  readonly top: number
  readonly left: number
  readonly placement: 'above' | 'below'
}

const TOOLTIP_SAFE_MARGIN = 12
const TOOLTIP_ESTIMATED_MAX_W = 280
const TOOLTIP_GAP = 8
const TOOLTIP_MIN_ABOVE_SPACE = 88

export function LoungeHelpTip({
  text,
  ariaLabel,
  triggerTestId,
  tooltipTestId,
  className,
}: LoungeHelpTipProps): ReactNode {
  const [pinned, setPinned] = useState(false)
  const [hoverOpen, setHoverOpen] = useState(false)
  const [focusOpen, setFocusOpen] = useState(false)
  const [coords, setCoords] = useState<HelpTipCoords | null>(null)
  const [portalTheme, setPortalTheme] = useState<string>(() => resolveActiveApsisTheme(null))
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const tooltipId = useId()

  const open = pinned || hoverOpen || focusOpen

  const computeCoords = useCallback((): HelpTipCoords => {
    const el = triggerRef.current
    const vw = typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280
    const halfW = Math.min(TOOLTIP_ESTIMATED_MAX_W, Math.max(160, vw - TOOLTIP_SAFE_MARGIN * 2)) / 2
    if (!el || typeof el.getBoundingClientRect !== 'function') {
      return { top: TOOLTIP_MIN_ABOVE_SPACE, left: TOOLTIP_SAFE_MARGIN + halfW, placement: 'above' }
    }
    const rect = el.getBoundingClientRect()
    const rawCenterX = rect.left + rect.width / 2
    const clampedCenterX = Math.max(
      TOOLTIP_SAFE_MARGIN + halfW,
      Math.min(vw - TOOLTIP_SAFE_MARGIN - halfW, rawCenterX),
    )
    const placement: 'above' | 'below' = rect.top >= TOOLTIP_MIN_ABOVE_SPACE ? 'above' : 'below'
    const top = placement === 'above' ? rect.top - TOOLTIP_GAP : rect.bottom + TOOLTIP_GAP
    return { top, left: clampedCenterX, placement }
  }, [])

  const syncAnchor = useCallback(() => {
    setPortalTheme(resolveActiveApsisTheme(triggerRef.current))
    setCoords(computeCoords())
  }, [computeCoords])

  const closeAll = useCallback(() => {
    setPinned(false)
    setHoverOpen(false)
    setFocusOpen(false)
  }, [])

  useEffect(() => {
    if (!open) return
    syncAnchor()
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeAll()
      }
    }
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (target && triggerRef.current?.contains(target)) return
      closeAll()
    }
    const handleReposition = (): void => {
      setCoords(computeCoords())
    }
    window.addEventListener('keydown', handleKeyDown, true)
    document.addEventListener('pointerdown', handlePointerDown, true)
    window.addEventListener('scroll', handleReposition, true)
    window.addEventListener('resize', handleReposition)
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true)
      document.removeEventListener('pointerdown', handlePointerDown, true)
      window.removeEventListener('scroll', handleReposition, true)
      window.removeEventListener('resize', handleReposition)
    }
  }, [open, syncAnchor, computeCoords, closeAll])

  const resolvedTheme = open ? resolveActiveApsisTheme(triggerRef.current) || portalTheme : portalTheme
  const canPortal = typeof document !== 'undefined' && Boolean(document.body)

  const tooltipStyle = useMemo<CSSProperties | undefined>(() => {
    if (!canPortal || !coords) return undefined
    // apsis-token-allow: dynamic viewport anchor coordinates computed from trigger getBoundingClientRect()
    return { top: `${String(Math.round(coords.top))}px`, left: `${String(Math.round(coords.left))}px` }
  }, [canPortal, coords])

  const tooltipNode = open ? (
    <span
      id={tooltipId}
      role="tooltip"
      data-apsis-theme={resolvedTheme}
      data-apsis-lounge-portal={canPortal ? 'true' : undefined}
      data-placement={coords?.placement ?? 'above'}
      data-testid={tooltipTestId}
      className={cx(css.helpTooltip, canPortal && css.helpTooltipPortaled)}
      style={tooltipStyle}
    >
      {text}
    </span>
  ) : null

  return (
    <span
      className={cx(css.helpWrap, className)}
      onMouseEnter={() => {
        syncAnchor()
        setHoverOpen(true)
      }}
      onMouseLeave={() => {
        setHoverOpen(false)
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={css.helpBtn}
        aria-label={ariaLabel ?? text}
        aria-describedby={open ? tooltipId : undefined}
        aria-expanded={open}
        data-testid={triggerTestId}
        onFocus={() => {
          syncAnchor()
          setFocusOpen(true)
        }}
        onBlur={() => {
          setFocusOpen(false)
        }}
        onClick={() => {
          if (pinned) {
            closeAll()
          } else {
            syncAnchor()
            setPinned(true)
          }
        }}
      >
        ?
      </button>
      {tooltipNode && (canPortal ? createPortal(tooltipNode, document.body) : tooltipNode)}
    </span>
  )
}

// ---------------------------------------------------------------------------
// HideHumanIdentityField (Compact Experimental Toggle + `?` Tooltip + Modal)
// ---------------------------------------------------------------------------

export interface HideHumanIdentityFieldProps {
  readonly checked: boolean
  readonly onChange: (nextChecked: boolean) => void
  readonly disabled?: boolean
  readonly initialModalOpen?: boolean
  /** Optional room scope key; changing it automatically dismisses any in-flight confirmation modal. */
  readonly scopeKey?: string
  readonly t: ShellTranslate
  readonly testIdPrefix?: string
  readonly className?: string
}

export function HideHumanIdentityField({
  checked,
  onChange,
  disabled = false,
  initialModalOpen = false,
  scopeKey,
  t,
  testIdPrefix = 'lounge-hide-human',
  className,
}: HideHumanIdentityFieldProps): ReactNode {
  const [modalOpen, setModalOpen] = useState(initialModalOpen)
  const [dontShowAgain, setDontShowAgain] = useState(false)
  const [portalTheme, setPortalTheme] = useState<string>(() => resolveActiveApsisTheme(null))
  const prevScopeKeyRef = useRef<string | undefined>(scopeKey)

  useEffect(() => {
    if (prevScopeKeyRef.current !== scopeKey) {
      prevScopeKeyRef.current = scopeKey
      setModalOpen(false)
      setDontShowAgain(false)
    }
  }, [scopeKey])

  const modalTitleId = useId()
  const modalDescId = useId()
  const checkboxId = useId()
  const fieldRef = useRef<HTMLDivElement | null>(null)
  const modalPanelRef = useRef<HTMLDivElement | null>(null)

  const closeModal = useCallback(() => {
    setModalOpen(false)
    setDontShowAgain(false)
  }, [])

  useEffect(() => {
    if (!modalOpen) return
    setPortalTheme(resolveActiveApsisTheme(fieldRef.current))
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        closeModal()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    modalPanelRef.current?.focus()
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [modalOpen, closeModal])

  const handleToggleChange = useCallback(
    (next: boolean) => {
      if (!next) {
        onChange(false)
        return
      }
      if (isHideHumanNoticeDismissed()) {
        onChange(true)
        return
      }
      setPortalTheme(resolveActiveApsisTheme(fieldRef.current))
      setDontShowAgain(false)
      setModalOpen(true)
    },
    [onChange],
  )

  const handleConfirmEnable = useCallback(() => {
    if (dontShowAgain) {
      persistHideHumanNoticeDismissed()
    }
    setModalOpen(false)
    setDontShowAgain(false)
    onChange(true)
  }, [dontShowAgain, onChange])

  const resolvedTheme = modalOpen ? resolveActiveApsisTheme(fieldRef.current) || portalTheme : portalTheme
  const modalNode = modalOpen ? (
    <div
      className={css.modalBackdrop}
      data-apsis-theme={resolvedTheme}
      data-apsis-lounge-portal="true"
      onClick={event => {
        if (event.target === event.currentTarget) {
          closeModal()
        }
      }}
    >
      <div
        ref={modalPanelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={modalTitleId}
        aria-describedby={modalDescId}
        tabIndex={-1}
        className={css.modalPanel}
        data-testid={`${testIdPrefix}-modal`}
      >
        <div className={css.modalHeader}>
          <h3 id={modalTitleId} className={css.modalTitle}>
            {t('lounge.experimental.hideHumanIdentity.modalTitle')}
          </h3>
          <p id={modalDescId} className={css.modalBody}>
            {t('lounge.experimental.hideHumanIdentity.modalBody')}
          </p>
        </div>

        <label htmlFor={checkboxId} className={css.checkboxRow}>
          <input
            id={checkboxId}
            type="checkbox"
            className={css.checkboxInput}
            checked={dontShowAgain}
            data-testid={`${testIdPrefix}-dont-show`}
            onChange={event => setDontShowAgain(event.target.checked)}
          />
          <span>{t('lounge.experimental.hideHumanIdentity.dontShowAgain')}</span>
        </label>

        <div className={css.modalActions}>
          <SettingsButton
            size="sm"
            variant="ghost"
            data-testid={`${testIdPrefix}-cancel`}
            onClick={closeModal}
          >
            {t('lounge.experimental.hideHumanIdentity.cancel')}
          </SettingsButton>
          <SettingsButton
            size="sm"
            variant="primary"
            data-testid={`${testIdPrefix}-confirm`}
            onClick={handleConfirmEnable}
          >
            {t('lounge.experimental.hideHumanIdentity.confirm')}
          </SettingsButton>
        </div>
      </div>
    </div>
  ) : null

  return (
    <div
      ref={fieldRef}
      className={cx(css.expRow, className)}
      data-apsis-lounge-experimental="hideHumanIdentity"
    >
      <div className={css.expLabelCluster}>
        <span className={css.expLabel}>{t('lounge.experimental.hideHumanIdentity.label')}</span>
        <span className={css.expBadge}>{t('lounge.experimental.badge')}</span>
        <LoungeHelpTip
          text={t('lounge.experimental.hideHumanIdentity.tooltip')}
          ariaLabel={t('lounge.experimental.hideHumanIdentity.helpAria')}
          triggerTestId={`${testIdPrefix}-help`}
          tooltipTestId={`${testIdPrefix}-tooltip`}
        />
      </div>

      <SettingsToggle
        checked={checked}
        disabled={disabled}
        ariaLabel={t('lounge.experimental.hideHumanIdentity.label')}
        data-testid={`${testIdPrefix}-toggle`}
        onChange={handleToggleChange}
      />

      {modalNode &&
        (typeof document !== 'undefined' && document.body
          ? createPortal(modalNode, document.body)
          : modalNode)}
    </div>
  )
}

// ---------------------------------------------------------------------------
// ImageLightboxModal (clickable message attachment image preview)
// ---------------------------------------------------------------------------

export interface ImageLightboxTarget {
  readonly src: string
  readonly alt: string
  readonly name: string
}

export interface ImageLightboxModalProps {
  readonly target: ImageLightboxTarget | null
  readonly onClose: () => void
  readonly t: ShellTranslate
}

export function ImageLightboxModal({
  target,
  onClose,
  t,
}: ImageLightboxModalProps): ReactNode {
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const [portalTheme, setPortalTheme] = useState<string>(() => resolveActiveApsisTheme(null))

  useEffect(() => {
    if (!target) return
    setPortalTheme(resolveActiveApsisTheme(anchorRef.current))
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
  }, [target])

  if (!target) return null

  const resolvedTheme = resolveActiveApsisTheme(anchorRef.current) || portalTheme
  const lightboxNode = (
    <div
      className={css.lightboxBackdrop}
      data-apsis-theme={resolvedTheme}
      data-apsis-lounge-portal="true"
      data-testid="lounge-image-lightbox"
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
        aria-label={target.name}
        tabIndex={-1}
        className={css.lightboxPanel}
      >
        <div className={css.lightboxHeader}>
          <span className={css.lightboxTitle}>{target.name}</span>
          <SettingsButton
            size="sm"
            variant="ghost"
            ariaLabel={t('lounge.common.close')}
            onClick={onClose}
          >
            {t('lounge.common.close')}
          </SettingsButton>
        </div>
        <img className={css.lightboxImg} src={target.src} alt={target.alt} />
      </div>
    </div>
  )

  return (
    <>
      <span ref={anchorRef} hidden aria-hidden="true" />
      {typeof document !== 'undefined' && document.body
        ? createPortal(lightboxNode, document.body)
        : lightboxNode}
    </>
  )
}
