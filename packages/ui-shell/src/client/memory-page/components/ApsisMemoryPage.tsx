import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react'
import type { ApsisShellLocaleKey, ShellTranslate } from '../../i18n.js'
import {
  ApsisPageCloseButton,
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  usePageEscapeToClose,
} from '../../settings/components/SettingsControls.js'
import { DEFAULT_AGENT_ACCENT_HEX, normalizeHexColor } from '../avatar-utils.js'
import { getAutosaveCoordinator } from '../autosave-coordinator.js'
import {
  MEMORY_PAGE_TABS,
  resolveMemoryPageDeepLink,
  type ApsisMemoryPageAdapter,
  type HostObservable,
  type MemoryPageDeepLinkTarget,
  type MemoryPageNavSelection,
  type MemoryPageTab,
} from '../types.js'
import { AgentCreateView } from './AgentCreateView.js'
import { AgentProfileTab } from './AgentProfileTab.js'
import { IdleMemoriesView } from './IdleMemoriesView.js'
import { MemoryBrowserTab } from './MemoryBrowserTab.js'
import {
  AgentAvatarBadge,
  formatErrorMessage,
  MemoryConfirmModal,
  useMemoryPageState,
  useMemoryPageTranslator,
} from './MemoryPageShared.js'
import { SharedMaintenanceView } from './SharedMaintenanceView.js'
import { UserPersonasView } from './UserPersonasView.js'
import css from './ApsisMemoryPage.module.css'

export interface MemoryPageDeepLinkEnvelope {
  readonly target: MemoryPageDeepLinkTarget
  readonly seq: number
}

export interface ApsisMemoryPageProps {
  readonly adapter: ApsisMemoryPageAdapter
  readonly initialSelection?: MemoryPageNavSelection
  readonly deepLink?: HostObservable<MemoryPageDeepLinkEnvelope | null>
  /** One-shot callback invoked after a deep-link envelope `seq` has been consumed. */
  readonly onConsumeDeepLink?: (seq: number) => void
  /** Optional host-level shared partner deletion modal trigger (deletes 1v1 sessions + partner profile). */
  readonly onRequestDeletePartner?: (
    agentId: string,
    options?: { readonly onDeleted?: (nextAgentId: string | null) => void },
  ) => void
  readonly onClose?: () => void
  readonly t?: ShellTranslate
  readonly className?: string
}

const NOOP_UNSUB = (): void => {}
const NOOP_SUB = (): (() => void) => NOOP_UNSUB
const NULL_SNAP = (): MemoryPageDeepLinkEnvelope | null => null

const TAB_LABEL_KEYS: Readonly<Record<MemoryPageTab, ApsisShellLocaleKey>> = {
  profile: 'memoryPage.tab.profile',
  memories: 'memoryPage.tab.memories',
}

const SAFE_APSIS_VAR_RE = /^var\(--apsis-[a-z0-9-]+\)$/i

function sanitizeDotColor(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const hex = normalizeHexColor(trimmed)
  if (hex) return hex
  if (SAFE_APSIS_VAR_RE.test(trimmed)) return trimmed
  return undefined
}

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

export function ApsisMemoryPage({
  adapter,
  initialSelection,
  deepLink,
  onConsumeDeepLink,
  onRequestDeletePartner,
  onClose,
  t: explicitT,
  className,
}: ApsisMemoryPageProps): ReactNode {
  const state = useMemoryPageState(adapter)
  const t = useMemoryPageTranslator(adapter, explicitT)

  const subscribeDeepLink = useCallback(
    (listener: () => void) => (deepLink ? deepLink.subscribe(listener) : NOOP_SUB()),
    [deepLink],
  )
  const getDeepLinkSnap = useCallback(
    () => (deepLink ? deepLink.getSnapshot() : NULL_SNAP()),
    [deepLink],
  )
  const deepLinkSnap = useSyncExternalStore(subscribeDeepLink, getDeepLinkSnap, getDeepLinkSnap)

  const [selection, setSelection] = useState<MemoryPageNavSelection>(() => {
    if (initialSelection) return initialSelection
    if (deepLinkSnap) {
      return resolveMemoryPageDeepLink(deepLinkSnap.target, state.profiles, state.activeAgentId)
    }
    return resolveMemoryPageDeepLink(undefined, state.profiles, state.activeAgentId)
  })

  const lastDeepLinkSeqRef = useRef<number>(
    !initialSelection && deepLinkSnap ? deepLinkSnap.seq : -1,
  )
  const lastConsumedDeepLinkSeqRef = useRef<number>(-1)

  useEffect(() => {
    if (!deepLinkSnap) return
    if (deepLinkSnap.seq !== lastDeepLinkSeqRef.current) {
      lastDeepLinkSeqRef.current = deepLinkSnap.seq
      const nextSelection = resolveMemoryPageDeepLink(
        deepLinkSnap.target,
        state.profiles,
        state.activeAgentId,
      )
      if (activeViewDirtyRef.current) {
        setPendingNavAction(() => () => {
          setActiveViewDirty(false)
          setSelection(nextSelection)
        })
      } else {
        setSelection(nextSelection)
      }
    }
    if (deepLinkSnap.seq !== lastConsumedDeepLinkSeqRef.current) {
      lastConsumedDeepLinkSeqRef.current = deepLinkSnap.seq
      onConsumeDeepLink?.(deepLinkSnap.seq)
    }
  }, [deepLinkSnap, state.profiles, state.activeAgentId, onConsumeDeepLink])

  const [pendingAvatarWarning, setPendingAvatarWarning] = useState<{
    readonly agentId: string
    readonly message: string
  } | null>(null)
  const [createdNotice, setCreatedNotice] = useState<{
    readonly agentId: string
    readonly name: string
    readonly kind?: 'created' | 'restored'
  } | null>(null)
  const [activeViewDirty, setActiveViewDirty] = useState(false)
  const activeViewDirtyRef = useRef(false)
  activeViewDirtyRef.current = activeViewDirty
  const [pendingNavAction, setPendingNavAction] = useState<(() => void) | null>(null)
  const detailPaneRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!pendingAvatarWarning) return
    if (selection.kind !== 'agent' || selection.agentId !== pendingAvatarWarning.agentId) {
      setPendingAvatarWarning(null)
    }
  }, [selection, pendingAvatarWarning])

  useEffect(() => {
    if (!createdNotice) return
    if (selection.kind !== 'agent' || selection.agentId !== createdNotice.agentId) {
      setCreatedNotice(null)
      return
    }
    const timer = setTimeout(() => {
      setCreatedNotice(prev => (prev === createdNotice ? null : prev))
    }, 3500)
    return () => {
      clearTimeout(timer)
    }
  }, [selection, createdNotice])

  // Always reset detail pane scroll position to top when switching partner, tab, or view
  useEffect(() => {
    if (detailPaneRef.current) {
      detailPaneRef.current.scrollTop = 0
    }
  }, [selection])

  const requestNavigate = useCallback(
    (action: () => void) => {
      if (activeViewDirty) {
        setPendingNavAction(() => action)
        return
      }
      action()
    },
    [activeViewDirty],
  )

  // Keep selected agent valid if the roster changes (e.g. deleted from another window or refresh)
  // and prune autosave coordinator slots for deleted or recreated (`createdAt` changed) partners & personas (`R4-P1-07`).
  useEffect(() => {
    if (state.agentsSnapshot !== null) {
      const coord = getAutosaveCoordinator(adapter)
      coord.pruneRemovedAgents(
        new Map(state.profiles.map(profile => [profile.agentId, profile.createdAt ?? null])),
      )
      coord.pruneRemovedPersonas(
        new Map(state.userPersonas.map(persona => [persona.personaId, persona.createdAt ?? null])),
      )
    }
  }, [adapter, state.agentsSnapshot, state.profiles, state.userPersonas])

  useEffect(() => {
    if (selection.kind !== 'agent') return
    if (state.profiles.length === 0) return
    const exists = state.profiles.some(profile => profile.agentId === selection.agentId)
    if (exists) return
    const fallbackId =
      state.profiles.find(p => p.agentId === state.activeAgentId)?.agentId ??
      state.profiles[0]?.agentId ??
      state.defaultAgentId
    setSelection({ kind: 'agent', agentId: fallbackId, tab: selection.tab })
  }, [selection, state.profiles, state.activeAgentId, state.defaultAgentId])

  const [toggleBusy, setToggleBusy] = useState(false)
  const [toggleError, setToggleError] = useState<string | null>(null)
  const isMountedRef = useRef(true)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  const handleToggleMemoryEnabled = useCallback(
    async (nextEnabled: boolean): Promise<void> => {
      if (toggleBusy || !state.memoryEnabledWritable) return
      setToggleBusy(true)
      setToggleError(null)
      try {
        await adapter.setMemoryEnabled(nextEnabled)
      } catch (err) {
        if (isMountedRef.current) {
          setToggleError(formatErrorMessage(err))
        }
      } finally {
        if (isMountedRef.current) {
          setToggleBusy(false)
        }
      }
    },
    [adapter, state.memoryEnabledWritable, toggleBusy],
  )

  const fallbackAgentId = useMemo(
    () =>
      state.profiles.find(p => p.agentId === state.activeAgentId)?.agentId ??
      state.profiles[0]?.agentId ??
      state.defaultAgentId ??
      'default',
    [state.profiles, state.activeAgentId, state.defaultAgentId],
  )

  // P3-01: When another tab/window clears the last idle memory while this tab is viewing
  // `idle-memories`, automatically navigate back to a valid partner profile and hide the entry.
  // Skip while an in-page restore is in flight so `handleOrphanRestored` lands directly on the restored partner.
  const idleRestorePendingRef = useRef(false)
  const handleIdleRestorePendingChange = useCallback((pending: boolean) => {
    idleRestorePendingRef.current = pending
  }, [])
  useEffect(() => {
    if (
      !idleRestorePendingRef.current &&
      selection.kind === 'idle-memories' &&
      state.agentsSnapshot !== null &&
      state.orphanAgents.length === 0
    ) {
      setActiveViewDirty(false)
      setSelection(prev =>
        prev.kind === 'idle-memories'
          ? { kind: 'agent', agentId: fallbackAgentId, tab: 'profile' }
          : prev,
      )
    }
  }, [selection.kind, state.agentsSnapshot, state.orphanAgents.length, fallbackAgentId])

  const selectedProfile = useMemo(() => {
    if (selection.kind !== 'agent') return undefined
    return state.profiles.find(profile => profile.agentId === selection.agentId)
  }, [selection, state.profiles])

  const selectedAgentMemoryView =
    selection.kind === 'agent' ? state.memorySnapshot?.agents?.[selection.agentId] : undefined
  const selectedPendingGrowthCount = (selectedAgentMemoryView?.pendingGrowthProposals ?? []).filter(
    p => p.status === 'pending' && p.direction !== 'user_to_agent',
  ).length

  const activeUserPersona = useMemo(
    () =>
      state.activeUserPersonaId
        ? state.userPersonas.find(p => p.personaId === state.activeUserPersonaId) ?? null
        : null,
    [state.activeUserPersonaId, state.userPersonas],
  )

  const handleSelectAgent = useCallback(
    (agentId: string) => {
      if (selection.kind === 'agent' && selection.agentId === agentId) return
      requestNavigate(() => {
        setActiveViewDirty(false)
        setSelection({ kind: 'agent', agentId, tab: 'profile' })
      })
    },
    [requestNavigate, selection],
  )

  const handleSelectTab = useCallback(
    (tab: MemoryPageTab) => {
      if (selection.kind === 'agent' && selection.tab === tab) return
      requestNavigate(() => {
        setActiveViewDirty(false)
        setSelection(prev =>
          prev.kind === 'agent'
            ? { kind: 'agent', agentId: prev.agentId, tab }
            : { kind: 'agent', agentId: fallbackAgentId, tab },
        )
      })
    },
    [fallbackAgentId, requestNavigate, selection],
  )

  const handleAgentDeleted = useCallback(
    (nextFallbackId: string) => {
      const targetId = nextFallbackId.trim() || fallbackAgentId
      setActiveViewDirty(false)
      setSelection({ kind: 'agent', agentId: targetId, tab: 'profile' })
    },
    [fallbackAgentId],
  )

  const handleAgentCreated = useCallback(
    (newAgentId: string, meta?: { readonly displayName?: string; readonly avatarError?: string }) => {
      const avatarError = meta?.avatarError?.trim()
      if (avatarError) {
        setPendingAvatarWarning({ agentId: newAgentId, message: avatarError })
      } else {
        setPendingAvatarWarning(null)
      }
      setCreatedNotice({
        agentId: newAgentId,
        name: meta?.displayName?.trim() || newAgentId,
        kind: 'created',
      })
      setActiveViewDirty(false)
      setSelection({ kind: 'agent', agentId: newAgentId, tab: 'profile' })
    },
    [],
  )

  const handleOrphanRestored = useCallback((restoredAgentId: string, displayName: string) => {
    setCreatedNotice({
      agentId: restoredAgentId,
      name: displayName.trim() || restoredAgentId,
      kind: 'restored',
    })
    setActiveViewDirty(false)
    setSelection({ kind: 'agent', agentId: restoredAgentId, tab: 'profile' })
  }, [])

  const handleOrphansCleared = useCallback(() => {
    setActiveViewDirty(false)
    setSelection({ kind: 'agent', agentId: fallbackAgentId, tab: 'profile' })
  }, [fallbackAgentId])

  const handleCancelCreate = useCallback(() => {
    requestNavigate(() => {
      setActiveViewDirty(false)
      setSelection({ kind: 'agent', agentId: fallbackAgentId, tab: 'profile' })
    })
  }, [fallbackAgentId, requestNavigate])

  const handleRequestClose = useCallback(() => {
    if (!onClose) return
    requestNavigate(() => {
      setActiveViewDirty(false)
      onClose()
    })
  }, [onClose, requestNavigate])

  usePageEscapeToClose(
    onClose && pendingNavAction === null ? handleRequestClose : undefined,
  )

  return (
    <div
      className={cx(css.pageShell, className)}
      data-apsis-memory-page="true"
      data-apsis-memory-enabled={state.memoryEnabled ? 'true' : 'false'}
      data-selection-kind={selection.kind}
    >
      {/* Left Navigation Column */}
      <aside className={css.navColumn} aria-label={t('memoryPage.nav.aria')}>
        <div className={cx(css.navHeader, onClose && css.navHeaderWithClose)}>
          <h1 className={css.navTitle}>{t('memoryPage.title')}</h1>
        </div>

        <nav className={css.navScroll} aria-label={t('memoryPage.nav.aria')}>
          {/* Partners Section */}
          <div className={css.navSection}>
            <span className={css.navGroupLabel}>{t('memoryPage.nav.agentsGroup')}</span>

            <div className={css.agentList}>
              {state.profiles.map(profile => {
                const active =
                  selection.kind === 'agent' && selection.agentId === profile.agentId
                const pendingCount = (
                  state.memorySnapshot?.agents?.[profile.agentId]?.pendingGrowthProposals ?? []
                ).filter(p => p.status === 'pending' && p.direction !== 'user_to_agent').length
                const safeDot = sanitizeDotColor(profile.accentColor)
                const dotStyle: CSSProperties | undefined = safeDot
                  ? ({ '--apsis-agent-dot': safeDot } as CSSProperties)
                  : undefined

                return (
                  <button
                    key={profile.agentId}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    data-testid={`memory-nav-agent-${profile.agentId}`}
                    data-active={active ? 'true' : 'false'}
                    className={cx(css.navItem, active && css.navItemActive)}
                    onClick={() => handleSelectAgent(profile.agentId)}
                  >
                    <AgentAvatarBadge
                      displayName={profile.displayName}
                      avatar={profile.avatar}
                      accentColor={profile.accentColor ?? DEFAULT_AGENT_ACCENT_HEX}
                      size="sm"
                    />
                    <span className={css.agentName}>{profile.displayName}</span>
                    <span className={css.agentDot} style={dotStyle} aria-hidden="true" />
                    {pendingCount > 0 && (
                      <span
                        className={css.navCountPill}
                        title={t('memoryPage.nav.pendingProposalsBadge', { count: pendingCount })}
                        data-testid={`memory-nav-pending-${profile.agentId}`}
                      >
                        {pendingCount}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>

            <button
              type="button"
              aria-current={selection.kind === 'create-agent' ? 'page' : undefined}
              data-testid="memory-nav-create-agent"
              data-active={selection.kind === 'create-agent' ? 'true' : 'false'}
              className={cx(
                css.navItem,
                css.createNavBtn,
                selection.kind === 'create-agent' && css.navItemActive,
              )}
              onClick={() => {
                if (selection.kind === 'create-agent') return
                requestNavigate(() => {
                  setActiveViewDirty(false)
                  setSelection({ kind: 'create-agent' })
                })
              }}
            >
              <svg
                className={css.navIcon}
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M8 3.5v9M3.5 8h9" />
              </svg>
              <span className={css.agentName}>{t('memoryPage.nav.createAgent')}</span>
            </button>
          </div>

          <div className={css.navDivider} role="separator" />

          {/* My Identities Section */}
          <div className={css.navSection}>
            <span className={css.navGroupLabel}>{t('memoryPage.nav.identitiesGroup')}</span>

            <button
              type="button"
              aria-current={selection.kind === 'user-personas' ? 'page' : undefined}
              data-testid="memory-nav-user-personas"
              data-active={selection.kind === 'user-personas' ? 'true' : 'false'}
              title={
                state.userPersonas.length > 0
                  ? t('memoryPage.nav.identitiesCount', { count: state.userPersonas.length })
                  : t('memoryPage.identities.noDefaultNote')
              }
              className={cx(css.navItem, selection.kind === 'user-personas' && css.navItemActive)}
              onClick={() => {
                if (selection.kind === 'user-personas') return
                requestNavigate(() => {
                  setActiveViewDirty(false)
                  setSelection({ kind: 'user-personas' })
                })
              }}
            >
              {activeUserPersona ? (
                <AgentAvatarBadge
                  displayName={activeUserPersona.displayName}
                  avatar={activeUserPersona.avatar}
                  size="sm"
                />
              ) : (
                <svg
                  className={css.navIcon}
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="8" cy="5.5" r="2.75" />
                  <path d="M3.25 13a4.75 4.75 0 0 1 9.5 0" />
                </svg>
              )}
              <span className={css.agentName}>
                {activeUserPersona
                  ? activeUserPersona.displayName
                  : state.userPersonas.length > 0
                    ? state.userPersonas[0]!.displayName
                    : t('memoryPage.nav.identities')}
              </span>
              {!activeUserPersona && state.userPersonas.length > 1 && (
                <span className={css.navCountPill} data-testid="memory-nav-identities-count">
                  {state.userPersonas.length}
                </span>
              )}
            </button>
          </div>
        </nav>

        <div className={css.navFooter}>
          <button
            type="button"
            aria-current={selection.kind === 'shared' ? 'page' : undefined}
            data-testid="memory-nav-shared"
            data-active={selection.kind === 'shared' ? 'true' : 'false'}
            className={cx(css.navItem, selection.kind === 'shared' && css.navItemActive)}
            onClick={() => {
              if (selection.kind === 'shared') return
              requestNavigate(() => {
                setActiveViewDirty(false)
                setSelection({ kind: 'shared' })
              })
            }}
          >
            <svg
              className={css.navIcon}
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="5.5" cy="8" r="2.75" />
              <circle cx="10.5" cy="8" r="2.75" />
            </svg>
            <span className={css.agentName}>{t('memoryPage.nav.shared')}</span>
          </button>

          {state.orphanAgents.length > 0 && (
            <button
              type="button"
              aria-current={selection.kind === 'idle-memories' ? 'page' : undefined}
              data-testid="memory-nav-idle-memories"
              data-active={selection.kind === 'idle-memories' ? 'true' : 'false'}
              className={cx(css.navItem, selection.kind === 'idle-memories' && css.navItemActive)}
              onClick={() => {
                if (selection.kind === 'idle-memories') return
                requestNavigate(() => {
                  setActiveViewDirty(false)
                  setSelection({ kind: 'idle-memories' })
                })
              }}
            >
              <svg
                className={css.navIcon}
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M2.5 5.25h11v7.25a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1V5.25Z" />
                <path d="M2 3.25h12v2H2v-2Z" />
                <path d="M6.25 8.5h3.5" />
              </svg>
              <span className={css.agentName}>{t('memoryPage.nav.idleMemories')}</span>
              {state.orphanAgents.length > 0 && (
                <span className={css.navCountPill} data-testid="memory-nav-idle-count">
                  {state.orphanAgents.length}
                </span>
              )}
            </button>
          )}
        </div>
      </aside>

      {/* Right Detail Pane */}
      <div ref={detailPaneRef} className={css.detailPane}>
        <div className={cx(css.detailInner, onClose && css.detailInnerWithClose)}>
          {toggleError && (
            <SettingsBanner tone="danger" data-testid="memory-page-toggle-error">
              {toggleError}
            </SettingsBanner>
          )}

          {!state.memoryEnabled && (
            <SettingsBanner
              tone="warn"
              data-testid="memory-page-disabled-banner"
              action={
                state.memoryEnabledWritable ? (
                  <SettingsButton
                    size="sm"
                    variant="primary"
                    disabled={toggleBusy}
                    data-testid="memory-page-reenable-btn"
                    onClick={() => void handleToggleMemoryEnabled(true)}
                  >
                    {t('memoryPage.disabledBanner.enableAction')}
                  </SettingsButton>
                ) : undefined
              }
            >
              <div className={css.disabledBannerBody}>
                <span className={css.disabledBannerTitle}>
                  {t('memoryPage.disabledBanner.title')}
                </span>
                <span>{t('memoryPage.disabledBanner.desc')}</span>
              </div>
            </SettingsBanner>
          )}

          {selection.kind === 'agent' && (
            <>
              <header className={css.agentHeaderWrap}>
                <div className={css.agentHeader}>
                  <AgentAvatarBadge
                    displayName={selectedProfile?.displayName ?? selection.agentId}
                    avatar={selectedProfile?.avatar}
                    accentColor={selectedProfile?.accentColor ?? DEFAULT_AGENT_ACCENT_HEX}
                    size="md"
                  />
                  <div className={css.agentHeaderMeta}>
                    <div className={css.agentHeaderTitleRow}>
                      <h2 className={css.agentDisplayName} data-testid="memory-page-agent-title">
                        {selectedProfile?.displayName ?? selection.agentId}
                      </h2>
                      <code className={css.agentSlug}>{selection.agentId}</code>
                      {selection.agentId === state.activeAgentId && (
                        <SettingsBadge tone="neutral">
                          {t('memoryPage.common.activeBadge')}
                        </SettingsBadge>
                      )}
                    </div>
                    {selectedProfile?.bio?.trim() && (
                      <p className={css.agentBioPreview}>{selectedProfile.bio.trim()}</p>
                    )}
                  </div>
                </div>

                <div
                  className={css.tabBar}
                  role="tablist"
                  aria-label={t('memoryPage.tab.aria')}
                >
                  {MEMORY_PAGE_TABS.map(tab => {
                    const active = selection.tab === tab
                    return (
                      <button
                        key={tab}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        data-testid={`memory-tab-${tab}`}
                        data-active={active ? 'true' : 'false'}
                        className={cx(css.tabBtn, active && css.tabBtnActive)}
                        onClick={() => handleSelectTab(tab)}
                      >
                        <span>{t(TAB_LABEL_KEYS[tab])}</span>
                        {tab === 'profile' && selectedPendingGrowthCount > 0 && (
                          <span className={css.tabCount} data-testid="memory-tab-growth-badge">
                            {selectedPendingGrowthCount}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              </header>

              <div className={css.tabContent} role="tabpanel" data-tab={selection.tab}>
                {selection.tab === 'memories' && (
                  <MemoryBrowserTab
                    key={selection.agentId}
                    adapter={adapter}
                    agentId={selection.agentId}
                    t={t}
                    onDirtyChange={setActiveViewDirty}
                  />
                )}
                {selection.tab === 'profile' && (
                  <>
                    {createdNotice && createdNotice.agentId === selection.agentId && (
                      <SettingsBanner
                        tone="success"
                        data-testid="memory-page-created-notice"
                        action={
                          <SettingsButton
                            size="sm"
                            variant="ghost"
                            onClick={() => setCreatedNotice(null)}
                          >
                            {t('memoryPage.memories.dismissNotice')}
                          </SettingsButton>
                        }
                      >
                        {createdNotice.kind === 'restored'
                          ? t('memoryPage.idle.restoredNotice', { name: createdNotice.name })
                          : t('agentProfile.create.createdNotice', { name: createdNotice.name })}
                      </SettingsBanner>
                    )}
                    {pendingAvatarWarning &&
                      pendingAvatarWarning.agentId === selection.agentId && (
                        <SettingsBanner
                          tone="warn"
                          data-testid="memory-page-avatar-warning"
                          action={
                            <SettingsButton
                              size="sm"
                              variant="ghost"
                              data-testid="memory-page-avatar-warning-dismiss"
                              onClick={() => setPendingAvatarWarning(null)}
                            >
                              {t('memoryPage.memories.dismissNotice')}
                            </SettingsButton>
                          }
                        >
                          <div className={css.disabledBannerBody}>
                            <span className={css.disabledBannerTitle}>
                              {t('agentProfile.avatar.uploadDeferredError')}
                            </span>
                            {pendingAvatarWarning.message !==
                              t('agentProfile.avatar.uploadDeferredError') && (
                              <span>{pendingAvatarWarning.message}</span>
                            )}
                          </div>
                        </SettingsBanner>
                      )}
                    <AgentProfileTab
                      key={`${selection.agentId}:${selectedProfile?.createdAt ?? ''}:profile`}
                      adapter={adapter}
                      agentId={selection.agentId}
                      t={t}
                      onRequestDeletePartner={onRequestDeletePartner}
                      onAgentDeleted={handleAgentDeleted}
                    />
                  </>
                )}
              </div>
            </>
          )}

          {selection.kind === 'user-personas' && (
            <UserPersonasView adapter={adapter} t={t} onDirtyChange={setActiveViewDirty} />
          )}

          {selection.kind === 'create-agent' && (
            <AgentCreateView
              adapter={adapter}
              t={t}
              onCreated={handleAgentCreated}
              onCancel={handleCancelCreate}
              onDirtyChange={setActiveViewDirty}
            />
          )}

          {selection.kind === 'shared' && (
            <SharedMaintenanceView
              adapter={adapter}
              t={t}
              onDirtyChange={setActiveViewDirty}
            />
          )}

          {selection.kind === 'idle-memories' && (
            <IdleMemoriesView
              adapter={adapter}
              t={t}
              onRestored={handleOrphanRestored}
              onAllCleared={handleOrphansCleared}
              onRestorePendingChange={handleIdleRestorePendingChange}
            />
          )}
        </div>
      </div>

      {onClose && (
        <ApsisPageCloseButton
          className={css.pageCloseSlot}
          label={t('memoryPage.backToChat')}
          onClose={handleRequestClose}
          data-testid="memory-page-close"
        />
      )}

      <MemoryConfirmModal
        open={pendingNavAction !== null}
        title={t('memoryPage.common.unsavedTitle')}
        description={t('memoryPage.common.unsavedDesc')}
        confirmLabel={t('memoryPage.common.unsavedDiscard')}
        cancelLabel={t('memoryPage.common.unsavedStay')}
        confirmVariant="danger"
        data-testid="memory-page-unsaved-modal"
        onCancel={() => setPendingNavAction(null)}
        onConfirm={() => {
          const next = pendingNavAction
          setPendingNavAction(null)
          setActiveViewDirty(false)
          next?.()
        }}
      />
    </div>
  )
}
