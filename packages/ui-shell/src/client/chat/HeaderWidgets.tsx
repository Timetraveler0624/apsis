import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createPortal } from 'react-dom'
import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../i18n.js'
import {
  beginSessionMemorySwitch,
  getBtwBranchesForParent,
  getSessionMemoryError,
  hasExplicitSessionMemoryMode,
  hasPendingSessionMemorySwitch,
  isMemorySessionModeLockedError,
  normalizeApsisSessionId,
  openBtwCard,
  resolveBackgroundActivityView,
  resolveSessionAgentView,
  resolveSessionMemoryView,
  resolveWebStatusView,
  setSessionMemoryError,
  shallowEqualRecord,
  subscribeSessionMemorySync,
  type ApsisAgentProfileSummaryLike,
  type ApsisClientsBundle,
  type ApsisServiceLookupLike,
  type ApsisSessionMemoryMode,
  type ApsisSessionModeKind,
  type ApsisStoreHooks,
  type HostObservable,
  type ResolvedBackgroundActivityView,
  type ResolvedSessionAgentView,
  type ResolvedSessionMemoryView,
  type ResolvedWebStatusView,
} from './apsis-stores.js'
import {
  buildFilesQuickTooltip,
  buildTerminalQuickTooltip,
  openOrFocusSidebarFiles,
  openOrFocusSidebarTerminal,
  resolveSessionCwd,
  resolveSidebarQuickActionsState,
  subscribeSidebarRightLayout,
  type SessionCwdRecordLike,
  type SidebarQuickActionServiceLike,
  type SidebarQuickActionsState,
  type SidebarShortcutsServiceLike,
} from '../wing/sidebar-quick-actions.js'
import { formatBackgroundTaskLabel } from './background-task-policy.js'
import styles from './HeaderWidgets.module.css'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

const VIEWPORT_MARGIN_PX = 8
const POPOVER_GAP_PX = 6

const MEMORY_MODES: readonly ApsisSessionMemoryMode[] = ['write', 'readonly', 'incognito']
const SWITCHABLE_AGENT_MODES: readonly ('chat' | 'task' | 'creator')[] = ['chat', 'task', 'creator']

const MODE_LOCALE_KEY: Readonly<Record<ApsisSessionModeKind, ApsisShellLocaleKey>> = {
  chat: 'chat.mode.chat',
  task: 'chat.mode.task',
  creator: 'chat.mode.creator',
  custom: 'chat.mode.custom',
  legacy: 'chat.mode.legacy',
}

const MEMORY_MODE_LABEL_KEY: Readonly<Record<ApsisSessionMemoryMode, ApsisShellLocaleKey>> = {
  write: 'chat.memory.mode.write',
  readonly: 'chat.memory.mode.readonly',
  incognito: 'chat.memory.mode.incognito',
}

const MEMORY_MODE_BADGE_KEY: Readonly<Record<ApsisSessionMemoryMode, ApsisShellLocaleKey>> = {
  write: 'chat.memory.badge.write',
  readonly: 'chat.memory.badge.readonly',
  incognito: 'chat.memory.badge.incognito',
}

const MEMORY_MODE_DESC_KEY: Readonly<Record<ApsisSessionMemoryMode, ApsisShellLocaleKey>> = {
  write: 'chat.memory.desc.write',
  readonly: 'chat.memory.desc.readonly',
  incognito: 'chat.memory.desc.incognito',
}

const WEB_STATUS_LOCALE_KEY: Readonly<
  Record<ResolvedWebStatusView['status'], ApsisShellLocaleKey>
> = {
  ready: 'chat.web.status.ready',
  degraded: 'chat.web.status.degraded',
  unconfigured: 'chat.web.status.unconfigured',
  disabled: 'chat.web.status.disabled',
}

// ---------------------------------------------------------------------------
// Compact vector icons (strictly currentColor, zero hardcoded colors)
// ---------------------------------------------------------------------------

const LOCK_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.tinyIcon}
    aria-hidden="true"
  >
    <rect x="3.25" y="7.25" width="9.5" height="6.5" rx="1.5" />
    <path d="M5.5 7.25V5.25a2.5 2.5 0 0 1 5 0v2" />
  </svg>
)

const CHEVRON_DOWN_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.tinyIcon}
    aria-hidden="true"
  >
    <path d="m4.5 6.25 3.5 3.5 3.5-3.5" />
  </svg>
)

const GLOBE_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.smallIcon}
    aria-hidden="true"
  >
    <circle cx="8" cy="8" r="5.75" />
    <path d="M2.5 8h11" />
    <path d="M8 2.25c1.65 1.55 2.5 3.55 2.5 5.75s-.85 4.2-2.5 5.75c-1.65-1.55-2.5-3.55-2.5-5.75s.85-4.2 2.5-5.75Z" />
  </svg>
)

const MINIMIZE_TO_ATLAS_ICON = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.smallIcon}
    aria-hidden="true"
  >
    <path d="M4 14h6v6M20 10h-6V4M14 10l7-7M10 14l-7 7" />
  </svg>
)

const FILES_QUICK_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.smallIcon}
    aria-hidden="true"
  >
    <path d="M2.25 4.25A1.25 1.25 0 0 1 3.5 3h2.9l1.35 1.5h4.75a1.25 1.25 0 0 1 1.25 1.25v6a1.25 1.25 0 0 1-1.25 1.25H3.5a1.25 1.25 0 0 1-1.25-1.25v-7.5Z" />
  </svg>
)

const TERMINAL_QUICK_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.smallIcon}
    aria-hidden="true"
  >
    <rect x="2" y="2.75" width="12" height="10.5" rx="1.75" />
    <path d="m4.75 6.25 2.25 1.75-2.25 1.75M8.5 9.75h2.75" />
  </svg>
)

// ---------------------------------------------------------------------------
// Shared body-portaled anchored popover (escapes .titleCluster overflow: clip)
// ---------------------------------------------------------------------------

interface PopoverCoords {
  readonly top: number
  readonly left: number
}

interface AnchoredPortalPopoverProps {
  readonly open: boolean
  readonly anchorRef: RefObject<HTMLElement | null>
  readonly align?: 'start' | 'end'
  readonly id?: string
  readonly role?: 'menu' | 'dialog'
  readonly ariaLabel: string
  readonly onClose: () => void
  readonly children: ReactNode
}

function resolveAnchoredTheme(anchorEl: HTMLElement | null): string | undefined {
  if (!anchorEl) return undefined
  const themed = anchorEl.closest<HTMLElement>('[data-apsis-theme]')
  return themed?.getAttribute('data-apsis-theme') ?? undefined
}

function AnchoredPortalPopover({
  open,
  anchorRef,
  align = 'start',
  id,
  role = 'dialog',
  ariaLabel,
  onClose,
  children,
}: AnchoredPortalPopoverProps): ReactNode {
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const [coords, setCoords] = useState<PopoverCoords | null>(null)
  const [themeId, setThemeId] = useState<string | undefined>(undefined)

  const syncPosition = useCallback(() => {
    const anchor = anchorRef.current
    if (!anchor || typeof window === 'undefined') return
    const rect = anchor.getBoundingClientRect()
    const popoverWidth = popoverRef.current?.offsetWidth ?? 220
    const rawLeft = align === 'end' ? rect.right - popoverWidth : rect.left
    const maxLeft = Math.max(VIEWPORT_MARGIN_PX, window.innerWidth - popoverWidth - VIEWPORT_MARGIN_PX)
    const left = Math.min(Math.max(VIEWPORT_MARGIN_PX, rawLeft), maxLeft)
    const top = Math.max(VIEWPORT_MARGIN_PX, rect.bottom + POPOVER_GAP_PX)
    setCoords(prev => (prev && prev.top === top && prev.left === left ? prev : { top, left }))
    setThemeId(resolveAnchoredTheme(anchor))
  }, [anchorRef, align])

  useIsomorphicLayoutEffect(() => {
    if (!open) return
    syncPosition()
    if (typeof window === 'undefined') return
    window.addEventListener('resize', syncPosition)
    window.addEventListener('scroll', syncPosition, true)
    return () => {
      window.removeEventListener('resize', syncPosition)
      window.removeEventListener('scroll', syncPosition, true)
    }
  }, [open, syncPosition])

  useEffect(() => {
    if (!open || typeof document === 'undefined') return
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (popoverRef.current?.contains(target)) return
      if (anchorRef.current?.contains(target)) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
        anchorRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, anchorRef, onClose])

  if (!open || typeof document === 'undefined' || !document.body) {
    return null
  }

  const posStyle: CSSProperties = coords
    ? { top: `${coords.top}px`, left: `${coords.left}px` }
    : { top: '0px', left: '0px', visibility: 'hidden' }

  return createPortal(
    <div
      ref={popoverRef}
      id={id}
      role={role}
      aria-label={ariaLabel}
      className={styles.popover}
      data-apsis-popover="true"
      data-apsis-theme={themeId}
      style={posStyle}
    >
      {children}
    </div>,
    document.body,
  )
}

// ---------------------------------------------------------------------------
// Shared memory explanation & mode-switching controller (reused by HeroBrand)
// ---------------------------------------------------------------------------

export function resolveMemoryLockMessage(
  memory: ResolvedSessionMemoryView,
  t: ShellTranslate,
): string {
  if (memory.isForkReadonly) {
    return t('chat.memory.reason.forkReadonly')
  }
  if (memory.isPendingDelete) {
    return t('chat.memory.reason.pendingDelete')
  }
  if (memory.reason === 'group') {
    return t('chat.memory.reason.group')
  }
  return t('chat.memory.lockedHint')
}

export interface SessionSlotRuntimeProps {
  readonly sessionId?: string
  readonly useSession?: <R>(
    selector: (
      snapshot: { readonly blank?: boolean; readonly running?: boolean; readonly cwd?: string } | undefined,
    ) => R,
  ) => R
  readonly useSessions?: <R>(
    selector: (
      snapshot: { readonly byId?: Readonly<Record<string, SessionCwdRecordLike | undefined>> } | undefined,
    ) => R,
  ) => R
  readonly useProjection?: <R = unknown>(key: string, selector?: (value: unknown) => R) => R
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface SessionMemoryControllerState {
  readonly memory: ResolvedSessionMemoryView
  readonly pending: boolean
  readonly errorMessage: string | null
  readonly selectMode: (nextMode: ApsisSessionMemoryMode) => Promise<void>
  readonly clearError: () => void
}

/**
 * Shared controller used by both `ApsisHeaderMemorySlot` and `ApsisHeroMemoryQuickRowSlot`
 * so header and pre-first-turn hero share identical memory state resolution and 409 recovery.
 */
export function useSessionMemoryController(options: {
  readonly sessionId: string | undefined
  readonly sessionBlank: boolean
  readonly agentLocked: boolean
  readonly hooks: ApsisStoreHooks
  readonly getClients: () => ApsisClientsBundle
  readonly t: ShellTranslate
}): SessionMemoryControllerState {
  const { sessionId, sessionBlank, agentLocked, hooks, getClients, t } = options
  const [forcedLockedForSession, setForcedLockedForSession] = useState<string | null>(null)
  const [localPending, setLocalPending] = useState(false)

  useEffect(() => {
    setLocalPending(false)
    setForcedLockedForSession(prev => (prev === sessionId ? prev : null))
  }, [sessionId])

  const syncPending = useSyncExternalStore(
    subscribeSessionMemorySync,
    () => hasPendingSessionMemorySwitch(sessionId),
    () => false,
  )
  const syncError = useSyncExternalStore(
    subscribeSessionMemorySync,
    () => getSessionMemoryError(sessionId),
    () => null,
  )

  const pending = localPending || syncPending
  const errorMessage = syncError ? t(syncError.messageKey) : null
  const hasMemoryClient = Boolean(getClients().memory)

  const effectiveAgentLocked =
    agentLocked ||
    (sessionId !== undefined && forcedLockedForSession === sessionId) ||
    syncError?.code === 'APSIS_MEMORY_SESSION_MODE_LOCKED'

  const memory = hooks.useMemory(
    useCallback(
      snapshot =>
        resolveSessionMemoryView({
          sessionId,
          sessionBlank,
          agentLocked: effectiveAgentLocked,
          hasMemoryClient,
          memorySnapshot: snapshot,
        }),
      [sessionId, sessionBlank, effectiveAgentLocked, hasMemoryClient],
    ),
    shallowEqualRecord,
  )

  const hasExplicitMode = hooks.useMemory(
    useCallback(
      snapshot => hasExplicitSessionMemoryMode(sessionId, snapshot),
      [sessionId],
    ),
  )

  const selectMode = useCallback(
    async (nextMode: ApsisSessionMemoryMode) => {
      if (!sessionId || memory.availability !== 'ready' || !memory.canSwitch || pending) return
      if (nextMode === memory.mode && hasExplicitMode) {
        setSessionMemoryError(sessionId, null)
        return
      }
      const clients = getClients()
      const setter = clients.memory?.setSessionMode
      if (typeof setter !== 'function') return

      setLocalPending(true)
      setSessionMemoryError(sessionId, null)

      const run = (async () => {
        try {
          await setter(sessionId, nextMode)
        } catch (err) {
          if (isMemorySessionModeLockedError(err)) {
            setForcedLockedForSession(sessionId)
            setSessionMemoryError(sessionId, {
              code: 'APSIS_MEMORY_SESSION_MODE_LOCKED',
              messageKey: 'chat.memory.switchLockedError',
            })
            void clients.memory?.refresh?.().catch(() => {})
            void clients.agentProfile?.refresh?.().catch(() => {})
          } else {
            setSessionMemoryError(sessionId, {
              messageKey: 'chat.memory.switchError',
            })
          }
        } finally {
          setLocalPending(false)
        }
      })()

      beginSessionMemorySwitch(sessionId, run)
      await run
    },
    [
      sessionId,
      memory.availability,
      memory.canSwitch,
      memory.mode,
      hasExplicitMode,
      pending,
      getClients,
    ],
  )

  const clearError = useCallback(() => {
    setSessionMemoryError(sessionId, null)
  }, [sessionId])

  return { memory, pending, errorMessage, selectMode, clearError }
}

// ---------------------------------------------------------------------------
// 1. ApsisHeaderAgentPill (pure) & ApsisHeaderAgentSlot (DSH slot adapter)
// ---------------------------------------------------------------------------

export interface ApsisHeaderAgentPillProps {
  readonly agent: ResolvedSessionAgentView
  readonly profiles?: readonly ApsisAgentProfileSummaryLike[]
  readonly availableModes?: readonly ('chat' | 'task' | 'creator')[]
  /** Enables agent/mode switching popover when `!agent.locked`. */
  readonly canSwitch?: boolean
  readonly pending?: boolean
  readonly errorMessage?: string | null
  readonly onSelectAgent?: (agentId: string) => void | Promise<void>
  readonly onSelectMode?: (mode: 'chat' | 'task' | 'creator') => void | Promise<void>
  readonly t?: ShellTranslate
  readonly className?: string
}

export function ApsisHeaderAgentPill({
  agent,
  profiles = [],
  availableModes = SWITCHABLE_AGENT_MODES,
  canSwitch = false,
  pending = false,
  errorMessage = null,
  onSelectAgent,
  onSelectMode,
  t: providedT,
  className,
}: ApsisHeaderAgentPillProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverId = useId()

  const displayName = agent.displayName ?? t('chat.agent.fallbackName')
  const modeLabel = t(MODE_LOCALE_KEY[agent.modeKind])
  const isSwitchable = canSwitch && !agent.locked && Boolean(onSelectAgent || onSelectMode)
  const hasHandoff = Boolean(agent.handoffFromSessionId)
  const tooltip = agent.locked ? t('chat.agent.lockedTooltip') : `${displayName} · ${modeLabel}`

  const dotStyle: CSSProperties | undefined = agent.accentColor
    ? { backgroundColor: agent.accentColor }
    : undefined

  const handleClose = useCallback(() => {
    setOpen(false)
  }, [])

  const handleSelectAgent = useCallback(
    (agentId: string) => {
      setOpen(false)
      void onSelectAgent?.(agentId)
    },
    [onSelectAgent],
  )

  const handleSelectMode = useCallback(
    (mode: 'chat' | 'task' | 'creator') => {
      setOpen(false)
      void onSelectMode?.(mode)
    },
    [onSelectMode],
  )

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={
          className
            ? `${styles.pillBtn} ${styles.agentPill} ${className}`
            : `${styles.pillBtn} ${styles.agentPill}`
        }
        data-apsis-header-agent="true"
        data-agent-mode={agent.modeKind}
        data-locked={agent.locked ? 'true' : 'false'}
        aria-haspopup={isSwitchable ? 'menu' : 'dialog'}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title={tooltip}
        disabled={pending}
        onClick={() => setOpen(v => !v)}
      >
        <span className={styles.accentDot} style={dotStyle} aria-hidden="true" />
        <span className={styles.agentName}>{displayName}</span>
        <span className={styles.sepDot} aria-hidden="true">
          ·
        </span>
        <span className={styles.modeLabel}>{modeLabel}</span>
        {agent.locked ? LOCK_ICON : isSwitchable ? CHEVRON_DOWN_ICON : null}
      </button>

      <AnchoredPortalPopover
        open={open}
        anchorRef={triggerRef}
        id={popoverId}
        role={isSwitchable ? 'menu' : 'dialog'}
        ariaLabel={displayName}
        onClose={handleClose}
      >
        {isSwitchable ? (
          <>
            {profiles.length > 0 && onSelectAgent && (
              <>
                {profiles.map(profile => {
                  const selected = profile.agentId === agent.agentId
                  const pDotStyle: CSSProperties | undefined = profile.accentColor
                    ? { backgroundColor: profile.accentColor }
                    : undefined
                  return (
                    <button
                      key={profile.agentId}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      data-selected={selected ? 'true' : 'false'}
                      className={styles.menuItem}
                      disabled={pending}
                      onClick={() => handleSelectAgent(profile.agentId)}
                    >
                      <span className={styles.menuItemMarker} style={selected ? pDotStyle : undefined} aria-hidden="true" />
                      <span className={styles.menuItemText}>
                        <span className={styles.menuItemTitle}>{profile.displayName}</span>
                        {profile.bio ? <span className={styles.menuItemDesc}>{profile.bio}</span> : null}
                      </span>
                    </button>
                  )
                })}
                {onSelectMode && availableModes.length > 0 && <div className={styles.menuDivider} />}
              </>
            )}

            {onSelectMode && availableModes.length > 0 && (
              <div className={styles.modeRow} role="group" aria-label={modeLabel}>
                {availableModes.map(mode => {
                  const selected = agent.modeKind === mode
                  return (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={selected}
                      data-selected={selected ? 'true' : 'false'}
                      className={styles.modeOption}
                      disabled={pending}
                      onClick={() => handleSelectMode(mode)}
                    >
                      {t(MODE_LOCALE_KEY[mode])}
                    </button>
                  )
                })}
              </div>
            )}
          </>
        ) : (
          <div className={styles.infoBlock}>
            <div className={styles.infoHeader}>
              <span className={styles.accentDot} style={dotStyle} aria-hidden="true" />
              <span>
                {displayName} · {modeLabel}
              </span>
            </div>
            {agent.locked && <div className={styles.infoLine}>{t('chat.agent.lockedTooltip')}</div>}
            {hasHandoff && (
              <div className={styles.infoLine}>
                {t('chat.handoff.fromSession')}
                {agent.handoffSummary ? ` · ${agent.handoffSummary}` : ''}
              </div>
            )}
          </div>
        )}
        {errorMessage ? (
          <div className={styles.infoError} role="alert">
            {errorMessage}
          </div>
        ) : null}
      </AnchoredPortalPopover>
    </>
  )
}

export interface HeaderSlotFactoryDeps {
  readonly hooks: ApsisStoreHooks
  readonly getClients: () => ApsisClientsBundle
  readonly resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate
  readonly onMinimizeToAtlas?: (sessionId: string) => void
  readonly ctx?: ApsisServiceLookupLike & {
    readonly on?: (event: string, listener: () => void) => () => void
  }
  readonly subscribeRightbarState?: (listener: () => void) => () => void
}

export function createApsisHeaderAgentSlot(
  deps: HeaderSlotFactoryDeps,
): (props: SessionSlotRuntimeProps) => ReactNode {
  function ApsisHeaderAgentSlotInner(props: SessionSlotRuntimeProps): ReactNode {
    const t = deps.resolveT(props.t)
    const sessionId = props.sessionId
    const sessionBlank =
      typeof props.useSession === 'function' ? Boolean(props.useSession(s => s?.blank)) : false
    const presetProjection =
      typeof props.useProjection === 'function'
        ? props.useProjection<string | null>('agentPreset', v => (typeof v === 'string' ? v : null))
        : null
    const agentsSnapshot = deps.hooks.useAgents()
    const memorySnapshot = deps.hooks.useMemory()

    const agent = useMemo(
      () =>
        resolveSessionAgentView({
          sessionId,
          sessionBlank,
          presetProjection,
          agentsSnapshot,
          memorySnapshot,
        }),
      [sessionId, sessionBlank, presetProjection, agentsSnapshot, memorySnapshot],
    )

    const [pending, setPending] = useState(false)
    const clients = deps.getClients()
    const agentClient = clients.agentProfile
    const canSwitch = Boolean(
      sessionId &&
        !agent.locked &&
        agentClient &&
        (typeof agentClient.bindSession === 'function' ||
          typeof agentClient.selectSessionMode === 'function'),
    )

    const handleSelectAgent = useCallback(
      async (agentId: string) => {
        if (!sessionId || !agentClient?.bindSession) return
        setPending(true)
        try {
          await agentClient.bindSession(sessionId, agentId)
        } catch {
          void agentClient.refresh?.().catch(() => {})
        } finally {
          setPending(false)
        }
      },
      [sessionId, agentClient],
    )

    const handleSelectMode = useCallback(
      async (mode: 'chat' | 'task' | 'creator') => {
        if (!sessionId || !agentClient?.selectSessionMode) return
        setPending(true)
        try {
          await agentClient.selectSessionMode(sessionId, mode)
        } catch {
          void agentClient.refresh?.().catch(() => {})
        } finally {
          setPending(false)
        }
      },
      [sessionId, agentClient],
    )

    return (
      <ApsisHeaderAgentPill
        agent={agent}
        profiles={agentsSnapshot?.profiles}
        canSwitch={canSwitch}
        pending={pending}
        onSelectAgent={agentClient?.bindSession ? handleSelectAgent : undefined}
        onSelectMode={agentClient?.selectSessionMode ? handleSelectMode : undefined}
        t={t}
      />
    )
  }

  return function ApsisHeaderAgentSlot(props: SessionSlotRuntimeProps): ReactNode {
    const hookKey = `${Number(Boolean(props.sessionId))}:${Number(typeof props.useSession === 'function')}:${Number(typeof props.useProjection === 'function')}`
    return <ApsisHeaderAgentSlotInner key={hookKey} {...props} />
  }
}

// ---------------------------------------------------------------------------
// 2. ApsisHeaderMemoryControl (pure) & ApsisHeaderMemorySlot (DSH slot adapter)
// ---------------------------------------------------------------------------

export interface ApsisHeaderMemoryControlProps {
  readonly memory: ResolvedSessionMemoryView
  readonly pending?: boolean
  readonly errorMessage?: string | null
  readonly onDismissError?: () => void
  readonly onSelectMode?: (mode: ApsisSessionMemoryMode) => void | Promise<void>
  readonly t?: ShellTranslate
  readonly className?: string
}

export function ApsisHeaderMemoryControl({
  memory,
  pending = false,
  errorMessage = null,
  onDismissError,
  onSelectMode,
  t: providedT,
  className,
}: ApsisHeaderMemoryControlProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverId = useId()

  const handleClose = useCallback(() => {
    setOpen(false)
  }, [])

  const handlePickMode = useCallback(
    (nextMode: ApsisSessionMemoryMode) => {
      setOpen(false)
      void onSelectMode?.(nextMode)
    },
    [onSelectMode],
  )

  if (memory.availability === 'unavailable') {
    return null
  }

  if (memory.availability === 'loading') {
    const loadingLabel = t('chat.memory.loading')
    const loadingClassName = [
      styles.ghostBtn,
      styles.memoryGhost,
      styles.memoryLoading,
      className ?? '',
    ]
      .filter(Boolean)
      .join(' ')
    return (
      <button
        type="button"
        className={loadingClassName}
        data-apsis-memory-control="true"
        data-memory-availability="loading"
        data-memory-locked="true"
        aria-busy="true"
        title={loadingLabel}
        disabled
      >
        <span>{loadingLabel}</span>
      </button>
    )
  }

  const isGhost = memory.displayVariant === 'ghost'
  const isSwitchable = memory.canSwitch && Boolean(onSelectMode)
  const lockExplanation = resolveMemoryLockMessage(memory, t)

  const buttonLabel = t(MEMORY_MODE_BADGE_KEY[memory.mode])

  const variantClass = isGhost
    ? `${styles.ghostBtn} ${styles.memoryGhost}`
    : memory.mode === 'incognito'
      ? `${styles.pillBtn} ${styles.memoryIncognito}`
      : `${styles.pillBtn} ${styles.memoryReadonly}`

  const fullClassName = [variantClass, pending ? styles.memoryPending : '', className ?? '']
    .filter(Boolean)
    .join(' ')

  const tooltip = memory.locked ? lockExplanation : t(MEMORY_MODE_DESC_KEY[memory.mode])

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={fullClassName}
        data-apsis-memory-control="true"
        data-memory-availability={memory.availability}
        data-memory-mode={memory.mode}
        data-memory-variant={memory.displayVariant}
        data-memory-locked={memory.locked ? 'true' : 'false'}
        data-memory-reason={memory.reason}
        data-memory-error={errorMessage ? 'true' : undefined}
        aria-haspopup={isSwitchable ? 'menu' : 'dialog'}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-label={`${t('chat.memory.label')} · ${t(MEMORY_MODE_LABEL_KEY[memory.mode])}`}
        title={tooltip}
        disabled={pending}
        onClick={() => setOpen(v => !v)}
      >
        <span>{buttonLabel}</span>
        {memory.locked ? LOCK_ICON : null}
      </button>

      {errorMessage && !open ? (
        <span
          className={styles.memoryErrorNotice}
          role="alert"
          data-apsis-memory-error="true"
          title={errorMessage}
        >
          <span className={styles.memoryErrorText}>{errorMessage}</span>
          {onDismissError ? (
            <button
              type="button"
              className={styles.memoryErrorDismiss}
              aria-label={t('chat.error.dismiss')}
              onClick={onDismissError}
            >
              ×
            </button>
          ) : null}
        </span>
      ) : null}

      <AnchoredPortalPopover
        open={open}
        anchorRef={triggerRef}
        id={popoverId}
        role={isSwitchable ? 'menu' : 'dialog'}
        ariaLabel={t('chat.memory.menuLabel')}
        onClose={handleClose}
      >
        {isSwitchable ? (
          <>
            {MEMORY_MODES.map(mode => {
              const selected = memory.mode === mode
              return (
                <button
                  key={mode}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  data-selected={selected ? 'true' : 'false'}
                  data-memory-option={mode}
                  className={styles.menuItem}
                  disabled={pending}
                  onClick={() => handlePickMode(mode)}
                >
                  <span className={styles.menuItemMarker} aria-hidden="true" />
                  <span className={styles.menuItemText}>
                    <span className={styles.menuItemTitle}>{t(MEMORY_MODE_LABEL_KEY[mode])}</span>
                    <span className={styles.menuItemDesc}>{t(MEMORY_MODE_DESC_KEY[mode])}</span>
                  </span>
                </button>
              )
            })}
          </>
        ) : (
          <div className={styles.infoBlock}>
            <div className={styles.infoHeader}>
              <span>{t(MEMORY_MODE_BADGE_KEY[memory.mode])}</span>
              <span className={styles.sepDot} aria-hidden="true">
                ·
              </span>
              <span className={styles.modeLabel}>{t('chat.memory.lockedAfterFirstTurn')}</span>
            </div>
            <div className={styles.infoLine}>{lockExplanation}</div>
          </div>
        )}
        {errorMessage ? (
          <div className={styles.infoError} role="alert" data-apsis-memory-error="true">
            <span className={styles.infoErrorText}>{errorMessage}</span>
            {onDismissError ? (
              <button
                type="button"
                className={styles.memoryErrorDismiss}
                aria-label={t('chat.error.dismiss')}
                onClick={onDismissError}
              >
                ×
              </button>
            ) : null}
          </div>
        ) : null}
      </AnchoredPortalPopover>
    </>
  )
}

export function createApsisHeaderMemorySlot(
  deps: HeaderSlotFactoryDeps,
): (props: SessionSlotRuntimeProps) => ReactNode {
  function ApsisHeaderMemorySlotInner(props: SessionSlotRuntimeProps): ReactNode {
    const t = deps.resolveT(props.t)
    const sessionId = props.sessionId
    const sessionBlank =
      typeof props.useSession === 'function' ? Boolean(props.useSession(s => s?.blank)) : false
    const agentsSnapshot = deps.hooks.useAgents()
    const memorySnapshot = deps.hooks.useMemory()

    const agentView = useMemo(
      () =>
        resolveSessionAgentView({
          sessionId,
          sessionBlank,
          agentsSnapshot,
          memorySnapshot,
        }),
      [sessionId, sessionBlank, agentsSnapshot, memorySnapshot],
    )

    const controller = useSessionMemoryController({
      sessionId,
      sessionBlank,
      agentLocked: agentView.locked,
      hooks: deps.hooks,
      getClients: deps.getClients,
      t,
    })

    const hasMemorySetter = Boolean(deps.getClients().memory?.setSessionMode)

    return (
      <ApsisHeaderMemoryControl
        memory={controller.memory}
        pending={controller.pending}
        errorMessage={controller.errorMessage}
        onDismissError={controller.clearError}
        onSelectMode={hasMemorySetter ? controller.selectMode : undefined}
        t={t}
      />
    )
  }

  return function ApsisHeaderMemorySlot(props: SessionSlotRuntimeProps): ReactNode {
    const hookKey = `${Number(Boolean(props.sessionId))}:${Number(typeof props.useSession === 'function')}`
    return <ApsisHeaderMemorySlotInner key={hookKey} {...props} />
  }
}

// ---------------------------------------------------------------------------
// 3. ApsisHeaderStatusUtilities (pure) & ApsisHeaderUtilitiesSlot (DSH adapter)
// ---------------------------------------------------------------------------

export interface SidebarQuickActionsUiProps {
  readonly state: SidebarQuickActionsState
  readonly onOpenFiles: () => void
  readonly onOpenTerminal: (options?: { readonly forceNew?: boolean }) => void
}

export interface ApsisHeaderStatusUtilitiesProps {
  readonly web: ResolvedWebStatusView
  readonly background: ResolvedBackgroundActivityView
  readonly btwBranchCount?: number
  readonly btwRunning?: boolean
  readonly onOpenBtwCard?: () => void
  readonly onMinimizeToAtlas?: () => void
  readonly sidebarQuick?: SidebarQuickActionsUiProps
  readonly t?: ShellTranslate
  readonly className?: string
}

export function ApsisHeaderStatusUtilities({
  web,
  background,
  btwBranchCount = 0,
  btwRunning = false,
  onOpenBtwCard,
  onMinimizeToAtlas,
  sidebarQuick,
  t: providedT,
  className,
}: ApsisHeaderStatusUtilitiesProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const [openPanel, setOpenPanel] = useState<'web' | 'background' | null>(null)
  const webAnchorRef = useRef<HTMLButtonElement | null>(null)
  const bgAnchorRef = useRef<HTMLButtonElement | null>(null)
  const webPopoverId = useId()
  const bgPopoverId = useId()

  const showWeb = web.hasSnapshot
  const showBg = background.isActive
  const showBtw = btwBranchCount > 0 && Boolean(onOpenBtwCard)
  const showSidebarQuick = Boolean(sidebarQuick?.state.available)
  const showMinimizeAtlas = Boolean(onMinimizeToAtlas)

  const handleClose = useCallback(() => {
    setOpenPanel(null)
  }, [])

  if (!showWeb && !showBg && !showBtw && !showSidebarQuick && !showMinimizeAtlas) {
    return null
  }

  const webAttention = web.status === 'degraded' || web.status === 'unconfigured'
  const webLabel = t(WEB_STATUS_LOCALE_KEY[web.status])
  const webBtnClass = webAttention ? `${styles.utilBtn} ${styles.utilBtnWarn}` : styles.utilBtn
  const webDotClass =
    web.status === 'ready'
      ? `${styles.statusDot} ${styles.statusDotReady}`
      : webAttention
        ? `${styles.statusDot} ${styles.statusDotWarn}`
        : `${styles.statusDot} ${styles.statusDotDisabled}`

  const bgLabel =
    background.state === 'dreaming'
      ? t('chat.background.dreaming')
      : background.state === 'yielding'
        ? t('chat.background.yielding')
        : t('chat.background.organizing')

  const bgTooltip = t('chat.background.tooltip', {
    running: background.runningCount,
    queued: background.queuedCount,
  })

  return (
    <div
      className={className ? `${styles.utilitiesGroup} ${className}` : styles.utilitiesGroup}
      data-apsis-header-utilities="true"
    >
      {showBtw && (
        <button
          type="button"
          className={btwRunning ? `${styles.utilBtn} ${styles.utilBtnActive}` : styles.utilBtn}
          data-apsis-btw-header-pill="true"
          data-running={btwRunning ? 'true' : 'false'}
          aria-label={t('btw.header.pillAria', { count: btwBranchCount })}
          title={t('btw.header.pillAria', { count: btwBranchCount })}
          onClick={onOpenBtwCard}
        >
          <span
            className={
              btwRunning
                ? `${styles.statusDot} ${styles.statusDotPulse}`
                : `${styles.statusDot} ${styles.statusDotReady}`
            }
            aria-hidden="true"
          />
          <span>{t('btw.header.pillLabel', { count: btwBranchCount })}</span>
        </button>
      )}

      {showBg && (
        <>
          <button
            ref={bgAnchorRef}
            type="button"
            className={`${styles.utilBtn} ${styles.utilBtnActive}`}
            data-apsis-background-status={background.state}
            aria-haspopup="dialog"
            aria-expanded={openPanel === 'background'}
            aria-controls={openPanel === 'background' ? bgPopoverId : undefined}
            title={bgTooltip}
            onClick={() => setOpenPanel(cur => (cur === 'background' ? null : 'background'))}
          >
            <span className={`${styles.statusDot} ${styles.statusDotPulse}`} aria-hidden="true" />
            <span>{bgLabel}</span>
          </button>

          <AnchoredPortalPopover
            open={openPanel === 'background'}
            anchorRef={bgAnchorRef}
            align="end"
            id={bgPopoverId}
            role="dialog"
            ariaLabel={bgLabel}
            onClose={handleClose}
          >
            <div className={styles.infoBlock}>
              <div className={styles.infoHeader}>
                <span className={`${styles.statusDot} ${styles.statusDotPulse}`} aria-hidden="true" />
                <span>{bgLabel}</span>
              </div>
              <div className={styles.infoLine}>{bgTooltip}</div>
              {(background.runningTasks && background.runningTasks.length > 0) ||
              background.runningTaskLabels.length > 0 ? (
                <ul className={styles.taskList}>
                  {(background.runningTasks && background.runningTasks.length > 0
                    ? background.runningTasks.map(task => formatBackgroundTaskLabel(task, t))
                    : background.runningTaskLabels
                  )
                    .filter(label => label.length > 0)
                    .map((label, idx) => (
                      <li key={`${label}-${String(idx)}`} className={styles.taskRow}>
                        {label}
                      </li>
                    ))}
                </ul>
              ) : null}
            </div>
          </AnchoredPortalPopover>
        </>
      )}

      {showWeb && (
        <>
          <button
            ref={webAnchorRef}
            type="button"
            className={webBtnClass}
            data-apsis-web-status={web.status}
            aria-haspopup="dialog"
            aria-expanded={openPanel === 'web'}
            aria-controls={openPanel === 'web' ? webPopoverId : undefined}
            aria-label={webLabel}
            title={webLabel}
            onClick={() => setOpenPanel(cur => (cur === 'web' ? null : 'web'))}
          >
            {GLOBE_ICON}
            <span className={webDotClass} aria-hidden="true" />
            {webAttention ? <span>{webLabel}</span> : null}
          </button>

          <AnchoredPortalPopover
            open={openPanel === 'web'}
            anchorRef={webAnchorRef}
            align="end"
            id={webPopoverId}
            role="dialog"
            ariaLabel={webLabel}
            onClose={handleClose}
          >
            <div className={styles.infoBlock}>
              <div className={styles.infoHeader}>
                <span className={webDotClass} aria-hidden="true" />
                <span>{webLabel}</span>
              </div>
              {web.resolvedProviderId ? (
                <div className={styles.infoLine}>
                  {t('chat.web.tooltip.route', { provider: web.resolvedProviderId })}
                </div>
              ) : null}
              <div className={styles.infoLine}>
                {t('chat.web.tooltip.readyCount', { count: web.readyCount })}
              </div>
              {web.enableWebSearch && !web.fetchHealthy ? (
                <div className={styles.infoWarn}>{t('chat.web.tooltip.fetchDegraded')}</div>
              ) : null}
              {webAttention ? (
                <div className={styles.infoLine}>{t('chat.web.tooltip.openSettings')}</div>
              ) : null}
            </div>
          </AnchoredPortalPopover>
        </>
      )}

      {showSidebarQuick && sidebarQuick && (() => {
        const quickState = sidebarQuick.state
        const filesTooltip = buildFilesQuickTooltip(quickState, t)
        const terminalTooltip = buildTerminalQuickTooltip(quickState, t)
        return (
          <>
            <button
              type="button"
              className={`${styles.utilBtn} ${styles.sidebarQuickBtn}`}
              data-apsis-sidebar-quick="files"
              data-workspace-ready={quickState.hasWorkspace ? 'true' : 'false'}
              aria-disabled={!quickState.hasWorkspace || undefined}
              aria-pressed={quickState.filesActive}
              aria-label={filesTooltip}
              aria-keyshortcuts={quickState.hasWorkspace ? quickState.filesShortcutAria : undefined}
              title={filesTooltip}
              onClick={() => {
                if (!quickState.hasWorkspace) return
                sidebarQuick.onOpenFiles()
              }}
            >
              {FILES_QUICK_ICON}
            </button>
            <button
              type="button"
              className={`${styles.utilBtn} ${styles.sidebarQuickBtn}`}
              data-apsis-sidebar-quick="terminal"
              data-workspace-ready={quickState.hasWorkspace ? 'true' : 'false'}
              data-has-open-terminal={quickState.hasOpenTerminal ? 'true' : 'false'}
              aria-pressed={quickState.terminalActive}
              aria-label={terminalTooltip}
              aria-keyshortcuts={quickState.terminalShortcutAria}
              title={terminalTooltip}
              onClick={event => {
                sidebarQuick.onOpenTerminal({ forceNew: event.shiftKey })
              }}
            >
              {TERMINAL_QUICK_ICON}
            </button>
          </>
        )
      })()}

      {showMinimizeAtlas && onMinimizeToAtlas && (
        <button
          type="button"
          className={`${styles.utilBtn} ${styles.atlasMinimizeBtn}`}
          data-apsis-minimize-to-atlas="true"
          aria-label={t('atlas.window.minimizeToAtlas')}
          title={t('atlas.window.minimizeToAtlas')}
          onClick={onMinimizeToAtlas}
        >
          {MINIMIZE_TO_ATLAS_ICON}
        </button>
      )}
    </div>
  )
}

function safeLookupService<T>(
  ctx: HeaderSlotFactoryDeps['ctx'],
  key: string,
): T | undefined {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(key)
      if (value !== undefined) return value as T
    }
  } catch {
    // Ignore cordis optional lookup misses.
  }
  const direct = (ctx as Readonly<Record<string, unknown>>)[key]
  return direct !== undefined ? (direct as T) : undefined
}

export function createApsisHeaderUtilitiesSlot(
  deps: HeaderSlotFactoryDeps,
): (props: SessionSlotRuntimeProps) => ReactNode {
  function ApsisHeaderUtilitiesSlotInner(props: SessionSlotRuntimeProps): ReactNode {
    const t = deps.resolveT(props.t)
    const sessionId = props.sessionId
    const sessionBlank =
      typeof props.useSession === 'function' ? Boolean(props.useSession(s => s?.blank)) : false
    const directCwd =
      typeof props.useSession === 'function' ? props.useSession(s => s?.cwd) : undefined
    const sessionsByIdFromHook =
      typeof props.useSessions === 'function' ? props.useSessions(state => state?.byId) : undefined
    const webSnapshot = deps.hooks.useWeb()
    const coreInfraSnapshot = deps.hooks.useCoreInfra()
    const memorySnapshot = deps.hooks.useMemory()
    const agentsSnapshot = deps.hooks.useAgents()
    const btwSnapshot = deps.hooks.useBtw?.() ?? null
    const [quickRev, setQuickRev] = useState(0)
    const [serviceRev, setServiceRev] = useState(0)

    const bumpQuickRev = useCallback(() => {
      setQuickRev(v => v + 1)
    }, [])

    useEffect(() => {
      if (typeof deps.ctx?.on !== 'function') return undefined
      try {
        return deps.ctx.on('internal/service', () => {
          setServiceRev(v => v + 1)
        })
      } catch {
        return undefined
      }
    }, [])

    useEffect(() => {
      void serviceRev
      const cleanups: Array<() => void> = []
      const sidebarRight = safeLookupService<SidebarQuickActionServiceLike>(deps.ctx, 'sidebarRight')
      const shortcuts = safeLookupService<SidebarShortcutsServiceLike>(deps.ctx, 'shortcuts')
      const sessionsStore = safeLookupService<
        HostObservable<{ readonly byId?: Readonly<Record<string, SessionCwdRecordLike | undefined>> }>
      >(deps.ctx, 'sessions')

      if (sidebarRight) {
        cleanups.push(subscribeSidebarRightLayout(sidebarRight, sessionId, bumpQuickRev))
      }
      if (shortcuts?.catalog && typeof shortcuts.catalog.subscribe === 'function') {
        cleanups.push(shortcuts.catalog.subscribe(bumpQuickRev))
      }
      if (
        typeof props.useSessions !== 'function' &&
        sessionsStore &&
        typeof sessionsStore.subscribe === 'function'
      ) {
        cleanups.push(sessionsStore.subscribe(bumpQuickRev))
      }
      if (typeof deps.subscribeRightbarState === 'function') {
        cleanups.push(deps.subscribeRightbarState(bumpQuickRev))
      }

      return () => {
        for (const dispose of cleanups) {
          try {
            dispose()
          } catch {
            // Isolate listener teardown.
          }
        }
      }
    }, [bumpQuickRev, props.useSessions, serviceRev, sessionId])

    const agentId = useMemo(
      () =>
        resolveSessionAgentView({
          sessionId,
          sessionBlank,
          agentsSnapshot,
          memorySnapshot,
        }).agentId,
      [sessionId, sessionBlank, agentsSnapshot, memorySnapshot],
    )

    const btwBranches = useMemo(
      () => (sessionBlank ? [] : getBtwBranchesForParent(btwSnapshot, sessionId)),
      [btwSnapshot, sessionId, sessionBlank],
    )
    const btwRunning = useMemo(() => btwBranches.some(b => b.running), [btwBranches])
    const handleOpenBtw = useCallback(() => {
      if (!sessionId) return
      openBtwCard(sessionId, btwBranches[0]?.sessionId)
    }, [sessionId, btwBranches])

    const web = useMemo(() => resolveWebStatusView(webSnapshot), [webSnapshot])
    const background = useMemo(
      () => resolveBackgroundActivityView(coreInfraSnapshot, memorySnapshot, agentId),
      [coreInfraSnapshot, memorySnapshot, agentId],
    )

    const isHiddenBtwSession = useMemo(() => {
      if (!sessionId || !btwSnapshot) return false
      const norm = normalizeApsisSessionId(sessionId)
      for (const hiddenId of btwSnapshot.hiddenSessionIds ?? []) {
        if (
          hiddenId === sessionId ||
          (norm !== '' && normalizeApsisSessionId(hiddenId) === norm)
        ) {
          return true
        }
      }
      for (const branch of btwSnapshot.branches ?? []) {
        if (
          !branch.promoted &&
          (branch.sessionId === sessionId ||
            (norm !== '' && normalizeApsisSessionId(branch.sessionId) === norm))
        ) {
          return true
        }
      }
      return false
    }, [btwSnapshot, sessionId])

    const canShowSessionTools = Boolean(sessionId && !sessionBlank && !isHiddenBtwSession)
    const canMinimizeToAtlas = Boolean(canShowSessionTools && deps.onMinimizeToAtlas)

    const handleMinimizeToAtlas = useCallback(() => {
      if (!canMinimizeToAtlas || !sessionId || !deps.onMinimizeToAtlas) return
      deps.onMinimizeToAtlas(sessionId)
    }, [canMinimizeToAtlas, sessionId])

    const sidebarQuick = useMemo((): SidebarQuickActionsUiProps | undefined => {
      void quickRev
      void serviceRev
      if (!canShowSessionTools) return undefined
      const sidebarRight = safeLookupService<SidebarQuickActionServiceLike>(deps.ctx, 'sidebarRight')
      if (!sidebarRight || typeof sidebarRight.openTab !== 'function') return undefined

      const shortcuts = safeLookupService<SidebarShortcutsServiceLike>(deps.ctx, 'shortcuts')
      const shortcutCatalog =
        shortcuts?.catalog && typeof shortcuts.catalog.getSnapshot === 'function'
          ? shortcuts.catalog.getSnapshot()
          : undefined
      const sessionsStore =
        sessionsByIdFromHook === undefined
          ? safeLookupService<
              HostObservable<{ readonly byId?: Readonly<Record<string, SessionCwdRecordLike | undefined>> }>
            >(deps.ctx, 'sessions')
          : undefined
      const sessionsById =
        sessionsByIdFromHook ??
        (sessionsStore && typeof sessionsStore.getSnapshot === 'function'
          ? sessionsStore.getSnapshot()?.byId
          : undefined)
      const cwd = resolveSessionCwd(sessionId, directCwd, sessionsById)
      const state = resolveSidebarQuickActionsState({
        sessionId,
        sidebarRight,
        cwd,
        shortcutCatalog,
      })
      if (!state.available) return undefined

      return {
        state,
        onOpenFiles: () => {
          const liveSvc = safeLookupService<SidebarQuickActionServiceLike>(deps.ctx, 'sidebarRight')
          if (
            openOrFocusSidebarFiles(liveSvc, {
              sessionId,
              hasWorkspace: state.hasWorkspace,
            })
          ) {
            bumpQuickRev()
          }
        },
        onOpenTerminal: options => {
          const liveSvc = safeLookupService<SidebarQuickActionServiceLike>(deps.ctx, 'sidebarRight')
          if (
            openOrFocusSidebarTerminal(liveSvc, {
              sessionId,
              forceNew: options?.forceNew,
            })
          ) {
            bumpQuickRev()
          }
        },
      }
    }, [quickRev, serviceRev, canShowSessionTools, sessionId, directCwd, sessionsByIdFromHook, bumpQuickRev])

    return (
      <ApsisHeaderStatusUtilities
        web={web}
        background={background}
        btwBranchCount={btwBranches.length}
        btwRunning={btwRunning}
        onOpenBtwCard={btwBranches.length > 0 ? handleOpenBtw : undefined}
        sidebarQuick={sidebarQuick}
        onMinimizeToAtlas={canMinimizeToAtlas ? handleMinimizeToAtlas : undefined}
        t={t}
      />
    )
  }

  return function ApsisHeaderUtilitiesSlot(props: SessionSlotRuntimeProps): ReactNode {
    const hookKey = `${Number(Boolean(props.sessionId))}:${Number(typeof props.useSession === 'function')}:${Number(typeof props.useSessions === 'function')}`
    return <ApsisHeaderUtilitiesSlotInner key={hookKey} {...props} />
  }
}
