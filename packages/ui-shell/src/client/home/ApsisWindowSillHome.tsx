import {
  useCallback,
  useMemo,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react'
import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../i18n.js'
import {
  resolveSessionAgentView,
  type ApsisMemorySnapshotLike,
  type ApsisServiceLookupLike,
  type ApsisSessionMemoryMode,
  type ApsisSessionModeKind,
  type HostObservable,
  type ResolvedSessionMemoryView,
} from '../chat/apsis-stores.js'
import {
  useSessionMemoryController,
  type HeaderSlotFactoryDeps,
  type SessionSlotRuntimeProps,
} from '../chat/HeaderWidgets.js'
import { ApsisHeroBrandMark, ApsisHeroMemoryQuickRow } from '../chat/HeroBrand.js'
import {
  buildCharacterNavItems,
  type CharacterPresenceState,
  type NavigationCharacterItem,
  type NavigationSessionItem,
} from '../navigation/session-model.js'
import css from './ApsisWindowSillHome.module.css'

export type HomeGreetingKey =
  | 'home.greeting.morning'
  | 'home.greeting.afternoon'
  | 'home.greeting.evening'
  | 'home.greeting.night'

export type WindowSillMode = 'chat' | 'task' | 'creator'

export interface AwaySummaryItem {
  readonly id: string
  readonly kind: 'solo' | 'dreaming' | 'growth'
  readonly agentId: string
  readonly agentName?: string
  readonly text: string
  readonly timestamp?: number
  readonly count?: number
}

export interface ApsisWindowSillHomeProps {
  /** Character entries for the "Who's Home" micro-glow strip. */
  readonly characters: readonly NavigationCharacterItem[]
  /** Currently selected speaking character ID. */
  readonly activeAgentId?: string | null
  /** Currently selected mode (`chat` | `task` | `creator`). */
  readonly modeKind?: WindowSillMode
  /** Current workspace display label (shown automatically when `modeKind` is `task` or `creator`). */
  readonly workspaceLabel?: string | null
  /** Memory mode view for the `记忆 [ 开启 | 只读 | 关闭 ]` control. */
  readonly memory?: ResolvedSessionMemoryView | null
  readonly memoryPending?: boolean
  readonly memoryErrorMessage?: string | null
  readonly onDismissMemoryError?: () => void
  readonly onSelectMemoryMode?: (mode: ApsisSessionMemoryMode) => void | Promise<void>
  /** Optional memory snapshot used to derive "While You Were Away" items when `awayItems` is omitted. */
  readonly memorySnapshot?: ApsisMemorySnapshotLike | null
  /** Optional pre-derived away summary items. */
  readonly awayItems?: readonly AwaySummaryItem[]
  /** Optional custom greeting provided by the active character's archive (never hardcoded). */
  readonly greetingOverride?: string | null
  /** Optional deterministic clock date or hour (0–23) for time-of-day greeting. */
  readonly now?: Date | number
  /** Whether mode / character selection is locked (e.g. after first turn). */
  readonly locked?: boolean
  readonly onSelectAgent?: (agentId: string) => void | Promise<void>
  readonly onSelectMode?: (mode: WindowSillMode) => void | Promise<void>
  readonly onOpenWorkspacePicker?: () => void
  readonly onSelectAwayItem?: (item: AwaySummaryItem) => void
  /** Reserved Batch 3 full-bleed background mount (e.g. WebGL2 rain-on-glass canvas). */
  readonly backgroundSlot?: ReactNode
  /** Optional embedded composer slot placed right below the control strip. */
  readonly composerSlot?: ReactNode
  /** Compact header-only layout used inside DSH `conversation.hero.frame` HOC above the native composer. */
  readonly variant?: 'standalone' | 'framed'
  readonly t?: ShellTranslate
  readonly className?: string
}

const SWITCHABLE_MODES: readonly WindowSillMode[] = ['chat', 'task', 'creator']

const MODE_LOCALE_KEYS: Readonly<Record<WindowSillMode, ApsisShellLocaleKey>> = {
  chat: 'chat.mode.chat',
  task: 'chat.mode.task',
  creator: 'chat.mode.creator',
}

const PRESENCE_LOCALE_KEYS: Readonly<Record<CharacterPresenceState, ApsisShellLocaleKey>> = {
  busy: 'home.whosHome.status.busy',
  awake: 'home.whosHome.status.awake',
  solo: 'home.whosHome.status.solo',
  sleep: 'home.whosHome.status.sleep',
}

function cx(...values: readonly (string | false | null | undefined)[]): string {
  return values.filter((v): v is string => Boolean(v)).join(' ')
}

function isImageAvatar(avatar: string | undefined): boolean {
  if (!avatar) return false
  return (
    avatar.startsWith('http://') ||
    avatar.startsWith('https://') ||
    avatar.startsWith('data:image/') ||
    avatar.startsWith('/')
  )
}

function avatarGlyph(displayName: string, avatar?: string): string {
  if (avatar && !isImageAvatar(avatar)) {
    const trimmed = avatar.trim()
    if (trimmed.length > 0) return trimmed.slice(0, 2)
  }
  const clean = displayName.trim()
  return clean.length > 0 ? Array.from(clean)[0] ?? '?' : '?'
}

/**
 * Resolves the neutral time-of-day display greeting i18n key from local clock hour.
 * - 05:00–11:59 -> morning
 * - 12:00–17:59 -> afternoon
 * - 18:00–22:59 -> evening
 * - 23:00–04:59 -> night
 */
export function resolveGreetingKey(dateOrHour?: Date | number): HomeGreetingKey {
  let hour: number
  if (typeof dateOrHour === 'number' && Number.isFinite(dateOrHour)) {
    hour = ((Math.floor(dateOrHour) % 24) + 24) % 24
  } else if (dateOrHour instanceof Date && !Number.isNaN(dateOrHour.getTime())) {
    hour = dateOrHour.getHours()
  } else {
    hour = new Date().getHours()
  }

  if (hour >= 5 && hour < 12) return 'home.greeting.morning'
  if (hour >= 12 && hour < 18) return 'home.greeting.afternoon'
  if (hour >= 18 && hour < 23) return 'home.greeting.evening'
  return 'home.greeting.night'
}

/**
 * Extracts lightweight "While you were away" summary items from `ApsisMemorySnapshotLike`
 * (`soloAwaySummary`, `dreaming`, and `pendingGrowthProposals`).
 */
export function deriveAwaySummaryItems(
  memorySnapshot: ApsisMemorySnapshotLike | null | undefined,
  t: ShellTranslate,
  agentNames?: ReadonlyMap<string, string>,
): readonly AwaySummaryItem[] {
  const agents = memorySnapshot?.agents
  if (!agents) return []

  const items: AwaySummaryItem[] = []
  for (const [agentId, view] of Object.entries(agents)) {
    if (!view) continue
    const agentName = agentNames?.get(agentId)

    if (typeof view.soloAwaySummary === 'string' && view.soloAwaySummary.trim().length > 0) {
      items.push({
        id: `solo:${agentId}`,
        kind: 'solo',
        agentId,
        ...(agentName ? { agentName } : {}),
        text: view.soloAwaySummary.trim(),
      })
    }

    if (view.dreaming?.state === 'running') {
      items.push({
        id: `dreaming-live:${agentId}`,
        kind: 'dreaming',
        agentId,
        ...(agentName ? { agentName } : {}),
        text: t('chat.background.dreaming'),
      })
    } else if (
      typeof view.dreaming?.lastCompletedAt === 'number' &&
      Number.isFinite(view.dreaming.lastCompletedAt) &&
      view.dreaming.lastCompletedAt > 0
    ) {
      items.push({
        id: `dreaming-done:${agentId}`,
        kind: 'dreaming',
        agentId,
        ...(agentName ? { agentName } : {}),
        text: t('home.away.dreamingDone'),
        timestamp: view.dreaming.lastCompletedAt,
      })
    }

    const growthCount = Array.isArray(view.pendingGrowthProposals)
      ? view.pendingGrowthProposals.length
      : 0
    if (growthCount > 0) {
      items.push({
        id: `growth:${agentId}`,
        kind: 'growth',
        agentId,
        ...(agentName ? { agentName } : {}),
        text: t('home.away.pendingGrowth', { count: growthCount }),
        count: growthCount,
      })
    }
  }

  return items
}

function normalizeWindowSillMode(modeKind: ApsisSessionModeKind | undefined): WindowSillMode {
  if (modeKind === 'task' || modeKind === 'creator' || modeKind === 'chat') {
    return modeKind
  }
  return 'chat'
}

const FOLDER_ICON = (
  <svg viewBox="0 0 24 24" className={css.workspaceIcon} aria-hidden="true">
    <path d="M3 7a2 2 0 0 1 2-2h4.2l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
  </svg>
)

/**
 * Unified Window Sill Home & Empty New-Session Stage (`home` posture & DSH blank `hero` phase).
 * Renders soft KaiTi time-of-day greeting, "Who's Home" 4-state character micro-glow row,
 * "While You Were Away" lightweight summary, direct composer controls (character, mode with
 * conditional workspace pill, and `记忆 [ 开启 | 只读 | 关闭 ]`), plus reserved `backgroundSlot`
 * for Batch 3's WebGL2 rain-on-glass engine.
 */
export function ApsisWindowSillHome({
  characters,
  activeAgentId = null,
  modeKind = 'chat',
  workspaceLabel = null,
  memory = null,
  memoryPending = false,
  memoryErrorMessage = null,
  onDismissMemoryError,
  onSelectMemoryMode,
  memorySnapshot,
  awayItems: providedAwayItems,
  greetingOverride = null,
  now,
  locked = false,
  onSelectAgent,
  onSelectMode,
  onOpenWorkspacePicker,
  onSelectAwayItem,
  backgroundSlot,
  composerSlot,
  variant = 'standalone',
  t: providedT,
  className,
}: ApsisWindowSillHomeProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  const greetingText =
    greetingOverride && greetingOverride.trim().length > 0
      ? greetingOverride.trim()
      : t(resolveGreetingKey(now))

  const agentNameMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const ch of characters) {
      map.set(ch.agentId, ch.displayName)
    }
    return map
  }, [characters])

  const awayItems = useMemo(
    () => providedAwayItems ?? deriveAwaySummaryItems(memorySnapshot, t, agentNameMap),
    [providedAwayItems, memorySnapshot, t, agentNameMap],
  )

  const showWorkspacePill = modeKind === 'task' || modeKind === 'creator'
  const showControlBar = variant === 'standalone'

  return (
    <section
      className={cx(
        css.stage,
        variant === 'framed' && css.stageFramed,
        className,
      )}
      data-apsis-window-sill-home="true"
      data-variant={variant}
      data-mode={modeKind}
      aria-label={t('rail.home')}
    >
      {/* Reserved Batch 3 full-bleed background mount (e.g. WebGL2 rain glass canvas) */}
      {backgroundSlot !== undefined && backgroundSlot !== null && (
        <div
          className={css.backgroundSlot}
          data-apsis-home-background="true"
          aria-hidden="true"
        >
          {backgroundSlot}
        </div>
      )}

      <div className={css.content}>
        <h1 className={css.greeting} data-apsis-home-greeting="true">
          {greetingText}
        </h1>

        {/* "Who's Home" character micro-glow row */}
        {characters.length > 0 && (
          <div
            className={css.presenceSection}
            role="group"
            aria-label={t('home.whosHome.title')}
            data-apsis-whos-home="true"
          >
            {characters.map(char => {
              const selected = Boolean(activeAgentId && char.agentId === activeAgentId)
              const statusLabel = t(PRESENCE_LOCALE_KEYS[char.presence])
              const avatarStyle: CSSProperties | undefined = char.accentColor
                ? ({ '--apsis-char-accent': char.accentColor } as CSSProperties)
                : undefined

              return (
                <button
                  key={char.agentId}
                  type="button"
                  className={cx(css.presenceCard, selected && css.presenceCardSelected)}
                  data-apsis-home-char={char.agentId}
                  data-presence={char.presence}
                  data-selected={selected ? 'true' : 'false'}
                  aria-pressed={selected}
                  disabled={locked && !selected}
                  onClick={() => {
                    void onSelectAgent?.(char.agentId)
                  }}
                >
                  <span
                    className={cx(css.charAvatar, char.accentColor && css.charAvatarTinted)}
                    style={avatarStyle}
                  >
                    {isImageAvatar(char.avatar) ? (
                      <img src={char.avatar} alt="" className={css.charAvatarImg} aria-hidden="true" />
                    ) : (
                      <span aria-hidden="true">{avatarGlyph(char.displayName, char.avatar)}</span>
                    )}
                    <span
                      className={css.presenceDot}
                      data-presence={char.presence}
                      aria-hidden="true"
                    />
                  </span>
                  <span className={css.presenceInfo}>
                    <span className={css.presenceName}>{char.displayName}</span>
                    <span className={css.presenceStatus}>{statusLabel}</span>
                  </span>
                </button>
              )
            })}
          </div>
        )}

        {/* "While You Were Away" light activity summary */}
        <div className={css.awayCard} data-apsis-away-strip="true">
          <div className={css.awayHeader}>
            <span>{t('home.away.title')}</span>
          </div>
          {awayItems.length === 0 ? (
            <div className={css.awayEmpty} data-apsis-away-empty="true">
              {t('home.away.empty')}
            </div>
          ) : (
            <div className={css.awayList}>
              {awayItems.map(item => (
                <button
                  key={item.id}
                  type="button"
                  className={css.awayItem}
                  data-apsis-away-item={item.kind}
                  disabled={!onSelectAwayItem}
                  onClick={() => onSelectAwayItem?.(item)}
                >
                  <span className={css.awayDot} data-kind={item.kind} aria-hidden="true" />
                  <span className={css.awayText}>
                    {item.agentName ? `${item.agentName} · ${item.text}` : item.text}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Direct window-sill controls: character, mode (+ conditional workspace), memory 3-way */}
        {showControlBar && (
          <div className={css.controlBar} data-apsis-home-controls="true">
            {characters.length > 0 && onSelectAgent && (
              <div className={css.controlGroup} data-apsis-home-char-picker="true">
                <span className={css.controlLabel}>{t('home.composer.character')}</span>
                <div className={css.segmentPill} role="radiogroup" aria-label={t('home.composer.character')}>
                  {characters.map(char => {
                    const selected = char.agentId === activeAgentId
                    return (
                      <button
                        key={char.agentId}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-selected={selected ? 'true' : 'false'}
                        className={css.segmentBtn}
                        disabled={locked}
                        onClick={() => {
                          void onSelectAgent(char.agentId)
                        }}
                      >
                        {char.displayName}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            <div className={css.controlGroup} data-apsis-home-mode-picker="true">
              <span className={css.controlLabel}>{t('home.composer.mode')}</span>
              <div className={css.segmentPill} role="radiogroup" aria-label={t('home.composer.mode')}>
                {SWITCHABLE_MODES.map(mode => {
                  const selected = modeKind === mode
                  return (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      data-mode={mode}
                      data-selected={selected ? 'true' : 'false'}
                      className={css.segmentBtn}
                      disabled={locked || !onSelectMode}
                      onClick={() => {
                        void onSelectMode?.(mode)
                      }}
                    >
                      {t(MODE_LOCALE_KEYS[mode])}
                    </button>
                  )
                })}
              </div>
            </div>

            {showWorkspacePill && (
              <button
                type="button"
                className={css.workspaceChip}
                data-apsis-home-workspace="true"
                disabled={locked || !onOpenWorkspacePicker}
                onClick={onOpenWorkspacePicker}
              >
                {FOLDER_ICON}
                <span>{workspaceLabel?.trim() || t('home.composer.workspace')}</span>
              </button>
            )}

            {memory && (
              <ApsisHeroMemoryQuickRow
                memory={memory}
                pending={memoryPending}
                errorMessage={memoryErrorMessage}
                onDismissError={onDismissMemoryError}
                onSelectMode={onSelectMemoryMode}
                t={t}
              />
            )}
          </div>
        )}

        {composerSlot !== undefined && composerSlot !== null ? (
          <div className={css.composerWrap} data-apsis-home-composer-slot="true">
            {composerSlot}
          </div>
        ) : showControlBar ? (
          <p className={css.startHint}>{t('home.composer.startHint')}</p>
        ) : null}
      </div>
    </section>
  )
}

// ---------------------------------------------------------------------------
// Zero-breaking DSH Hero Slot Adapter Factories
// (`conversation.hero.frame`, `conversation.hero.brand.mark`, `conversation.hero.options`)
// ---------------------------------------------------------------------------

export interface HeroHostSessionEntryLike {
  readonly id: string
  readonly title?: string
  readonly blank?: boolean
  readonly running?: boolean
  readonly updatedAt?: number
  readonly cwd?: string
  readonly origin?: string
  readonly retainedBy?: Readonly<{ readonly mainView?: number }>
}

export interface HeroHostSessionsSnapshotLike {
  readonly byId?: Readonly<Record<string, HeroHostSessionEntryLike | undefined>>
}

export interface HeroFrameSlotRuntimeProps {
  /** DSH `HeroFrameOwnerProps.hero`: true when Conversation is in blank standalone home phase. */
  readonly hero: boolean
  /** DSH scrollBody + mounted composerSeat — MUST stay mounted across `hero: true <-> false`. */
  readonly children?: ReactNode
  readonly sessionId?: string
  /** DSH GlobalStandardProp automatically injected into root-scoped slots by `ui-session`. */
  readonly useSessions?: <R>(selector: (state: HeroHostSessionsSnapshotLike | undefined) => R) => R
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface HeroFrameSlotFactoryDeps extends HeaderSlotFactoryDeps {
  /** Optional provider for the currently active (mainView) session ID. */
  readonly getActiveSessionId?: () => string | undefined
  /** Optional provider for active sessions list (used to compute live character presence). */
  readonly getSessions?: () => readonly NavigationSessionItem[]
  /** Optional Cordis lookup used as fallback to read host `sessions` service snapshot. */
  readonly ctx?: ApsisServiceLookupLike
  /** Optional Batch 3 rain-glass background element to render when `hero === true`. */
  readonly renderBackground?: () => ReactNode
}

function readMainSessionIdFromSnapshot(
  snapshot: HeroHostSessionsSnapshotLike | undefined | null,
): string | undefined {
  const byId = snapshot?.byId
  if (!byId) return undefined
  const active = Object.values(byId).find(
    session => session !== undefined && (session.retainedBy?.mainView ?? 0) > 0,
  )
  return active?.id?.trim() || undefined
}

const NOOP_SUBSCRIBE = (_listener: () => void): (() => void) => () => {}

function getHostSessionsListObservable(
  ctx: ApsisServiceLookupLike | undefined,
): HostObservable<HeroHostSessionsSnapshotLike> | undefined {
  if (!ctx || typeof ctx.get !== 'function') return undefined
  try {
    const sessionsSvc = ctx.get('sessions') as
      | { readonly list?: HostObservable<HeroHostSessionsSnapshotLike> }
      | undefined
    if (
      sessionsSvc?.list &&
      typeof sessionsSvc.list.getSnapshot === 'function' &&
      typeof sessionsSvc.list.subscribe === 'function'
    ) {
      return sessionsSvc.list
    }
    return undefined
  } catch {
    return undefined
  }
}

function readHostSessionsSnapshotFromCtx(
  ctx: ApsisServiceLookupLike | undefined,
): HeroHostSessionsSnapshotLike | undefined {
  if (!ctx || typeof ctx.get !== 'function') return undefined
  try {
    const sessionsSvc = ctx.get('sessions') as
      | { readonly list?: { getSnapshot?(): HeroHostSessionsSnapshotLike } }
      | undefined
    return sessionsSvc?.list?.getSnapshot?.()
  } catch {
    return undefined
  }
}

function toNavigationSessionsFromHost(
  snapshot: HeroHostSessionsSnapshotLike | undefined | null,
): readonly NavigationSessionItem[] {
  const byId = snapshot?.byId
  if (!byId) return []
  const items: NavigationSessionItem[] = []
  for (const s of Object.values(byId)) {
    if (!s || s.origin === 'subagent') continue
    items.push({
      id: s.id,
      title: s.title,
      cwd: s.cwd ?? null,
      updatedAt: s.updatedAt,
      running: Boolean(s.running),
      blank: Boolean(s.blank),
    })
  }
  return items
}

/**
 * DSH `conversation.hero.frame` (`kind: 'hoc'`) zero-breaking adapter factory.
 * Keeps `children` (scrollBody + InputBar) stably mounted across `hero: true <-> false`
 * transitions while mounting the unified Window-Sill welcome header & Batch 3 background slot
 * whenever `hero === true`.
 */
export function createApsisHeroFrameSlot(
  deps: HeroFrameSlotFactoryDeps,
): (props: HeroFrameSlotRuntimeProps) => ReactNode {
  function ApsisHeroFrameWelcome({
    sessionId,
    useSessions,
    slotT,
  }: {
    readonly sessionId?: string
    readonly useSessions?: HeroFrameSlotRuntimeProps['useSessions']
    readonly slotT?: HeroFrameSlotRuntimeProps['t']
  }): ReactNode {
    const t = deps.resolveT(slotT)
    const agentsSnapshot = deps.hooks.useAgents()
    const memorySnapshot = deps.hooks.useMemory()
    const coreInfraSnapshot = deps.hooks.useCoreInfra()
    const [bindingPending, setBindingPending] = useState(false)

    // Subscribe to DSH global `useSessions` (available on every root-scoped slot) or `ctx.sessions.list`
    // so the active blank session ID and live presence stay accurate without needing `sessionId` prop.
    const hookSessionsSnapshot =
      typeof useSessions === 'function' ? useSessions(state => state) : undefined
    const ctxSessionsObs = useMemo(
      () =>
        typeof useSessions === 'function' ? undefined : getHostSessionsListObservable(deps.ctx),
      [useSessions],
    )
    const subscribeCtxSessions = useCallback(
      (listener: () => void) =>
        ctxSessionsObs ? ctxSessionsObs.subscribe(listener) : NOOP_SUBSCRIBE(listener),
      [ctxSessionsObs],
    )
    const getCtxSessionsSnapshot = useCallback(
      () => (ctxSessionsObs ? ctxSessionsObs.getSnapshot() : undefined),
      [ctxSessionsObs],
    )
    const ctxSessionsSnapshot = useSyncExternalStore(
      subscribeCtxSessions,
      getCtxSessionsSnapshot,
      getCtxSessionsSnapshot,
    )
    const hostSessionsSnapshot = hookSessionsSnapshot ?? ctxSessionsSnapshot

    const hostMainSessionId = useMemo(
      () => readMainSessionIdFromSnapshot(hostSessionsSnapshot),
      [hostSessionsSnapshot],
    )

    const resolveCurrentSessionId = useCallback((): string | undefined => {
      const explicit = sessionId?.trim()
      if (explicit) return explicit
      if (hostMainSessionId) return hostMainSessionId
      const fromDep = deps.getActiveSessionId?.()?.trim()
      if (fromDep) return fromDep
      return readMainSessionIdFromSnapshot(readHostSessionsSnapshotFromCtx(deps.ctx))
    }, [sessionId, hostMainSessionId])

    const resolvedSessionId = resolveCurrentSessionId()

    const activeAgent = useMemo(
      () =>
        resolveSessionAgentView({
          sessionId: resolvedSessionId,
          sessionBlank: true,
          agentsSnapshot,
          memorySnapshot,
        }),
      [resolvedSessionId, agentsSnapshot, memorySnapshot],
    )

    const characters = useMemo(() => {
      const profiles = agentsSnapshot?.profiles ?? []
      const sessions = deps.getSessions
        ? deps.getSessions()
        : toNavigationSessionsFromHost(
            hostSessionsSnapshot ?? readHostSessionsSnapshotFromCtx(deps.ctx),
          )
      return buildCharacterNavItems(profiles, sessions, memorySnapshot, coreInfraSnapshot, {
        activeSessionId: resolvedSessionId,
        agentsSnapshot,
      })
    }, [agentsSnapshot, hostSessionsSnapshot, memorySnapshot, coreInfraSnapshot, resolvedSessionId])

    const handleSelectAgent = useCallback(
      async (agentId: string) => {
        if (bindingPending || activeAgent.locked) return
        const agentClient = deps.getClients().agentProfile
        if (!agentClient) return
        const targetSessionId = resolveCurrentSessionId()
        setBindingPending(true)
        try {
          // Bind the active blank session FIRST so the very first message always targets `agentId`,
          // then sync global active agent so newly-created sessions also inherit it.
          if (targetSessionId && typeof agentClient.bindSession === 'function') {
            await agentClient.bindSession(targetSessionId, agentId)
          }
          if (typeof agentClient.setActiveAgent === 'function') {
            await agentClient.setActiveAgent(agentId)
          }
        } catch {
          void agentClient.refresh?.().catch(() => {})
        } finally {
          setBindingPending(false)
        }
      },
      [bindingPending, activeAgent.locked, resolveCurrentSessionId],
    )

    return (
      <div className={css.heroFrameTop} data-apsis-hero-welcome="true">
        <ApsisWindowSillHome
          variant="framed"
          characters={characters}
          activeAgentId={activeAgent.agentId}
          modeKind={normalizeWindowSillMode(activeAgent.modeKind)}
          memorySnapshot={memorySnapshot}
          locked={activeAgent.locked || bindingPending}
          onSelectAgent={handleSelectAgent}
          t={t}
        />
      </div>
    )
  }

  return function ApsisHeroFrameSlot({
    hero,
    children,
    sessionId,
    useSessions,
    t: slotT,
  }: HeroFrameSlotRuntimeProps): ReactNode {
    const hookKey = Number(typeof useSessions === 'function')
    return (
      <div
        className={css.heroFrameHoc}
        data-apsis-hero-frame="true"
        data-hero={hero ? 'true' : 'false'}
      >
        {hero && deps.renderBackground ? (
          <div
            className={css.backgroundSlot}
            data-apsis-home-background="true"
            aria-hidden="true"
          >
            {deps.renderBackground()}
          </div>
        ) : null}

        {hero ? (
          <ApsisHeroFrameWelcome
            key={hookKey}
            sessionId={sessionId}
            useSessions={useSessions}
            slotT={slotT}
          />
        ) : null}

        <div className={css.heroFrameBody}>{children}</div>
      </div>
    )
  }
}

export interface WindowSillBrandMarkSlotProps extends SessionSlotRuntimeProps {
  readonly size?: number
  readonly className?: string
}

/**
 * DSH `conversation.hero.brand.mark` adapter factory preserving Batch 1 orbital emblem
 * & per-character accent color synchronization.
 */
export function createApsisWindowSillBrandMarkSlot(
  deps: HeaderSlotFactoryDeps,
): (props: WindowSillBrandMarkSlotProps) => ReactNode {
  function ApsisWindowSillBrandMarkInner(props: WindowSillBrandMarkSlotProps): ReactNode {
    const sessionBlank =
      typeof props.useSession === 'function' ? Boolean(props.useSession(s => s?.blank)) : true
    const agentsSnapshot = deps.hooks.useAgents()
    const memorySnapshot = deps.hooks.useMemory()

    const agent = useMemo(
      () =>
        resolveSessionAgentView({
          sessionId: props.sessionId,
          sessionBlank,
          agentsSnapshot,
          memorySnapshot,
        }),
      [props.sessionId, sessionBlank, agentsSnapshot, memorySnapshot],
    )

    return (
      <ApsisHeroBrandMark
        size={props.size}
        accentColor={agent.accentColor}
        className={props.className}
      />
    )
  }

  return function ApsisWindowSillBrandMarkSlot(props: WindowSillBrandMarkSlotProps): ReactNode {
    const hookKey = `${Number(Boolean(props.sessionId))}:${Number(typeof props.useSession === 'function')}`
    return <ApsisWindowSillBrandMarkInner key={hookKey} {...props} />
  }
}

/**
 * DSH `conversation.hero.options` adapter factory combining mode switching (`chat / task / creator`)
 * with Batch 1's memory switching gate (`useSessionMemoryController` + `记忆 [ 开启 | 只读 | 关闭 ]`).
 */
export function createApsisWindowSillHeroOptionsSlot(
  deps: HeaderSlotFactoryDeps,
): (props: SessionSlotRuntimeProps) => ReactNode {
  function ApsisWindowSillHeroOptionsInner(props: SessionSlotRuntimeProps): ReactNode {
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

    const agentView = useMemo(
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

    const memoryController = useSessionMemoryController({
      sessionId,
      sessionBlank,
      agentLocked: agentView.locked,
      hooks: deps.hooks,
      getClients: deps.getClients,
      t,
    })

    const [modePending, setModePending] = useState(false)
    const clients = deps.getClients()
    const hasMemorySetter = Boolean(clients.memory?.setSessionMode)
    const hasModeSetter = Boolean(clients.agentProfile?.selectSessionMode)

    const handleSelectMode = useCallback(
      async (mode: WindowSillMode) => {
        const setter = deps.getClients().agentProfile?.selectSessionMode
        if (!sessionId || agentView.locked || modePending || typeof setter !== 'function') return
        setModePending(true)
        try {
          await setter(sessionId, mode)
        } catch {
          void deps.getClients().agentProfile?.refresh?.().catch(() => {})
        } finally {
          setModePending(false)
        }
      },
      [sessionId, agentView.locked, modePending],
    )

    const currentMode = normalizeWindowSillMode(agentView.modeKind)

    return (
      <div
        className={css.heroOptionsBundle}
        data-apsis-hero-options="true"
        data-mode={currentMode}
      >
        {!agentView.locked && hasModeSetter && (
          <div className={css.controlGroup} data-apsis-hero-mode-row="true">
            <span className={css.controlLabel}>{t('home.composer.mode')}</span>
            <div className={css.segmentPill} role="radiogroup" aria-label={t('home.composer.mode')}>
              {SWITCHABLE_MODES.map(mode => {
                const selected = currentMode === mode
                return (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-mode={mode}
                    data-selected={selected ? 'true' : 'false'}
                    className={css.segmentBtn}
                    disabled={modePending}
                    onClick={() => {
                      void handleSelectMode(mode)
                    }}
                  >
                    {t(MODE_LOCALE_KEYS[mode])}
                  </button>
                )
              })}
            </div>
          </div>
        )}

        <ApsisHeroMemoryQuickRow
          memory={memoryController.memory}
          pending={memoryController.pending}
          errorMessage={memoryController.errorMessage}
          onDismissError={memoryController.clearError}
          onSelectMode={hasMemorySetter ? memoryController.selectMode : undefined}
          t={t}
        />
      </div>
    )
  }

  return function ApsisWindowSillHeroOptionsSlot(props: SessionSlotRuntimeProps): ReactNode {
    const hookKey = `${Number(Boolean(props.sessionId))}:${Number(typeof props.useSession === 'function')}:${Number(typeof props.useProjection === 'function')}`
    return <ApsisWindowSillHeroOptionsInner key={hookKey} {...props} />
  }
}
