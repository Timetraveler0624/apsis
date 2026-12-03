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
import { normalizeHexColor } from '../avatar-utils.js'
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
import { DreamingImportTab } from './DreamingImportTab.js'
import { GrowthProposalsTab } from './GrowthProposalsTab.js'
import { MemoryBrowserTab } from './MemoryBrowserTab.js'
import {
  AgentAvatarBadge,
  formatErrorMessage,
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
  growth: 'memoryPage.tab.growth',
  dreaming: 'memoryPage.tab.dreaming',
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
  onClose,
  t: explicitT,
  className,
}: ApsisMemoryPageProps): ReactNode {
  const state = useMemoryPageState(adapter)
  const t = useMemoryPageTranslator(adapter, explicitT)

  usePageEscapeToClose(onClose)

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
      setSelection(resolveMemoryPageDeepLink(deepLinkSnap.target, state.profiles, state.activeAgentId))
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

  useEffect(() => {
    if (!pendingAvatarWarning) return
    if (selection.kind !== 'agent' || selection.agentId !== pendingAvatarWarning.agentId) {
      setPendingAvatarWarning(null)
    }
  }, [selection, pendingAvatarWarning])

  // Keep selected agent valid if the roster changes (e.g. deleted from another window or refresh)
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

  const selectedProfile = useMemo(() => {
    if (selection.kind !== 'agent') return undefined
    return state.profiles.find(profile => profile.agentId === selection.agentId)
  }, [selection, state.profiles])

  const selectedAgentMemoryView =
    selection.kind === 'agent' ? state.memorySnapshot?.agents?.[selection.agentId] : undefined
  const selectedPendingGrowthCount = selectedAgentMemoryView?.pendingGrowthProposals?.length ?? 0
  const selectedDreamingRunning = selectedAgentMemoryView?.dreaming?.state === 'running'
  const conflictCount = state.memorySnapshot?.conflictFiles?.length ?? 0

  const activeUserPersona = useMemo(
    () =>
      state.activeUserPersonaId
        ? state.userPersonas.find(p => p.personaId === state.activeUserPersonaId) ?? null
        : null,
    [state.activeUserPersonaId, state.userPersonas],
  )

  const handleSelectAgent = useCallback((agentId: string) => {
    setSelection(prev => ({
      kind: 'agent',
      agentId,
      tab: prev.kind !== 'agent' || prev.agentId !== agentId ? 'profile' : prev.tab,
    }))
  }, [])

  const handleSelectTab = useCallback((tab: MemoryPageTab) => {
    setSelection(prev =>
      prev.kind === 'agent'
        ? { kind: 'agent', agentId: prev.agentId, tab }
        : { kind: 'agent', agentId: fallbackAgentId, tab },
    )
  }, [fallbackAgentId])

  const handleAgentDeleted = useCallback(
    (nextFallbackId: string) => {
      const targetId = nextFallbackId.trim() || fallbackAgentId
      setSelection({ kind: 'agent', agentId: targetId, tab: 'profile' })
    },
    [fallbackAgentId],
  )

  const handleAgentCreated = useCallback(
    (newAgentId: string, meta?: { readonly avatarError?: string }) => {
      const avatarError = meta?.avatarError?.trim()
      if (avatarError) {
        setPendingAvatarWarning({ agentId: newAgentId, message: avatarError })
      } else {
        setPendingAvatarWarning(null)
      }
      setSelection({ kind: 'agent', agentId: newAgentId, tab: 'profile' })
    },
    [],
  )

  const handleCancelCreate = useCallback(() => {
    setSelection({ kind: 'agent', agentId: fallbackAgentId, tab: 'profile' })
  }, [fallbackAgentId])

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
                const pendingCount =
                  state.memorySnapshot?.agents?.[profile.agentId]?.pendingGrowthProposals?.length ?? 0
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
                      accentColor={profile.accentColor}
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
              onClick={() => setSelection({ kind: 'create-agent' })}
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
              onClick={() => setSelection({ kind: 'user-personas' })}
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
                {activeUserPersona ? activeUserPersona.displayName : t('memoryPage.nav.identities')}
              </span>
              {activeUserPersona ? (
                <span className={css.navDefaultPill} data-testid="memory-nav-identities-default">
                  {t('memoryPage.identities.defaultBadge')}
                </span>
              ) : state.userPersonas.length > 0 ? (
                <span className={css.navCountPill} data-testid="memory-nav-identities-count">
                  {state.userPersonas.length}
                </span>
              ) : null}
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
            onClick={() => setSelection({ kind: 'shared' })}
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
            {!state.memoryEnabled && (
              <span
                className={css.navPausedDot}
                title={t('memoryPage.masterSwitch.off')}
                data-testid="memory-nav-shared-paused"
                aria-hidden="true"
              />
            )}
            {conflictCount > 0 && (
              <span className={css.navConflictPill} data-testid="memory-nav-conflicts-count">
                {conflictCount}
              </span>
            )}
          </button>
        </div>
      </aside>

      {/* Right Detail Pane */}
      <main className={css.detailPane}>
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
                    accentColor={selectedProfile?.accentColor}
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
                        {tab === 'growth' && selectedPendingGrowthCount > 0 && (
                          <span className={css.tabCount} data-testid="memory-tab-growth-badge">
                            {selectedPendingGrowthCount}
                          </span>
                        )}
                        {tab === 'dreaming' && selectedDreamingRunning && (
                          <span
                            className={css.tabRunningDot}
                            title={t('memoryPage.nav.dreamingActive')}
                            data-testid="memory-tab-dreaming-dot"
                            aria-hidden="true"
                          />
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
                  />
                )}
                {selection.tab === 'growth' && (
                  <GrowthProposalsTab
                    key={selection.agentId}
                    adapter={adapter}
                    agentId={selection.agentId}
                    t={t}
                  />
                )}
                {selection.tab === 'dreaming' && (
                  <DreamingImportTab
                    key={selection.agentId}
                    adapter={adapter}
                    agentId={selection.agentId}
                    t={t}
                  />
                )}
                {selection.tab === 'profile' && (
                  <>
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
                      key={selection.agentId}
                      adapter={adapter}
                      agentId={selection.agentId}
                      t={t}
                      onAgentDeleted={handleAgentDeleted}
                    />
                  </>
                )}
              </div>
            </>
          )}

          {selection.kind === 'user-personas' && <UserPersonasView adapter={adapter} t={t} />}

          {selection.kind === 'create-agent' && (
            <AgentCreateView
              adapter={adapter}
              t={t}
              onCreated={handleAgentCreated}
              onCancel={handleCancelCreate}
            />
          )}

          {selection.kind === 'shared' && <SharedMaintenanceView adapter={adapter} t={t} />}
        </div>
      </main>

      {onClose && (
        <ApsisPageCloseButton
          className={css.pageCloseSlot}
          label={t('memoryPage.backToChat')}
          onClose={onClose}
          data-testid="memory-page-close"
        />
      )}
    </div>
  )
}
