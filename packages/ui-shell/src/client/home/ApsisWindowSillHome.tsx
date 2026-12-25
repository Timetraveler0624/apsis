import { Context } from '@deepseek-ai/cordis'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../i18n.js'
import { ApsisThinkingOrb } from '../fx/index.js'
import { renderPresetAvatarIcon } from '../shared/avatar-presets.js'
import {
  normalizeApsisSessionId,
  resolveSessionAgentView,
  type ApsisCompletedTaskStatus,
  type ApsisCoreInfraSnapshotLike,
  type ApsisGroupChatSnapshotLike,
  type ApsisGrowthProposalSummaryLike,
  type ApsisMemorySnapshotLike,
  type ApsisModePresetViewLike,
  type ApsisServiceLookupLike,
  type ApsisSessionMemoryMode,
  type ApsisSessionModeKind,
  type ApsisTriggersSnapshotLike,
  type HostObservable,
  type ResolvedSessionMemoryView,
} from '../chat/apsis-stores.js'
import {
  formatBackgroundTaskLabel,
  isDreamingTaskKind,
  isInternalBackgroundTask,
} from '../chat/background-task-policy.js'
import {
  useSessionMemoryController,
  type HeaderSlotFactoryDeps,
  type SessionSlotRuntimeProps,
} from '../chat/HeaderWidgets.js'
import { ApsisHeroBrandMark, ApsisHeroMemoryQuickRow } from '../chat/HeroBrand.js'
import { ApsisHeroBrandCard } from './ApsisHeroBrandCard.js'
import { AnchoredPrismPopover } from '../prism/prism-popover.js'
import {
  buildCharacterNavItems,
  formatSingleAvatarInitial,
  isSharedGroupSessionId,
  type CharacterPresenceState,
  type NavigationCharacterItem,
  type NavigationSessionItem,
} from '../navigation/session-model.js'
import {
  useWindowEnvironment,
  type ForegroundDensity,
  type WindowEnvironmentStore,
} from './rain/index.js'
import css from './ApsisWindowSillHome.module.css'

export type HomeGreetingKey =
  | 'home.greeting.morning'
  | 'home.greeting.afternoon'
  | 'home.greeting.evening'
  | 'home.greeting.night'

export type WindowSillMode = 'chat' | 'task' | 'creator' | 'custom'

export interface AwaySummaryItem {
  readonly id: string
  readonly kind: 'solo' | 'dreaming' | 'growth' | 'task'
  readonly agentId: string
  readonly agentName?: string
  readonly text: string
  readonly timestamp?: number
  readonly count?: number
  readonly processedSessions?: number
  readonly sessionId?: string
  readonly taskStatus?: ApsisCompletedTaskStatus
  readonly detail?: string
  readonly proposals?: readonly ApsisGrowthProposalSummaryLike[]
}

export interface DeriveAwaySummaryOptions {
  readonly coreInfraSnapshot?: ApsisCoreInfraSnapshotLike | null
  readonly triggersSnapshot?: ApsisTriggersSnapshotLike | null
  readonly nowMs?: number
  /** Only include finished background tasks (and completed dreaming when explicitly provided) at or after this epoch ms. Defaults to `nowMs - 24h` for finished tasks. */
  readonly awaySince?: number
  readonly maxItems?: number
}

export interface AwayMemoryPanelTarget {
  readonly agentId: string
  readonly kind: AwaySummaryItem['kind']
}

export interface ApsisWindowSillHomeProps {
  /** Character entries for the "Who's Home" micro-glow strip. */
  readonly characters: readonly NavigationCharacterItem[]
  /** Currently selected speaking character ID. */
  readonly activeAgentId?: string | null
  /** Currently selected mode (`chat` | `task` | `creator` | `custom`). */
  readonly modeKind?: WindowSillMode
  /** Currently active custom preset ID when `modeKind === 'custom'`. */
  readonly activePresetId?: string | null
  /** Available custom mode presets for the `自定义 ▾` selector. */
  readonly customPresets?: readonly ApsisModePresetViewLike[]
  /** Current workspace display label (shown cleanly in the composer sub-tray for `task` / `creator`). */
  readonly workspaceLabel?: string | null
  /** Memory mode view for the `记忆 [ 开启 | 只读 | 关闭 ]` control. */
  readonly memory?: ResolvedSessionMemoryView | null
  readonly memoryPending?: boolean
  readonly memoryErrorMessage?: string | null
  readonly onDismissMemoryError?: () => void
  readonly onSelectMemoryMode?: (mode: ApsisSessionMemoryMode) => void | Promise<void>
  /** Optional memory snapshot used to derive "While You Were Away" items when `awayItems` is omitted. */
  readonly memorySnapshot?: ApsisMemorySnapshotLike | null
  /** Optional core-infra snapshot used to surface recent finished background tasks in "While You Were Away". */
  readonly coreInfraSnapshot?: ApsisCoreInfraSnapshotLike | null
  /** Optional Lounge group-chat snapshot used to detect shared group rooms in "Who's Home" popovers. */
  readonly groupChatSnapshot?: ApsisGroupChatSnapshotLike | null
  /** Optional `@apsis-ai/triggers` snapshot used to surface `home-away` deliveries in "While You Were Away". */
  readonly triggersSnapshot?: ApsisTriggersSnapshotLike | null
  /** Optional away-boundary epoch ms for filtering completed background items. */
  readonly awaySince?: number
  /** Optional pre-derived away summary items. */
  readonly awayItems?: readonly AwaySummaryItem[]
  /** Hide the "While You Were Away" card completely when empty (defaults to `WindowEnvironmentStore` setting, `true`). */
  readonly hideAwayWhenEmpty?: boolean
  /** Visual density preset (`standard` | `airy`). Defaults to `WindowEnvironmentStore` setting. */
  readonly foregroundDensity?: ForegroundDensity
  /** Optional `WindowEnvironmentStore` override for reactive density & empty-away syncing. */
  readonly environmentStore?: WindowEnvironmentStore
  /** Optional custom greeting provided by the active character's archive (never hardcoded). */
  readonly greetingOverride?: string | null
  /** Optional deterministic clock date or hour (0–23) for time-of-day greeting. */
  readonly now?: Date | number
  /** Whether mode / character selection is locked (e.g. after first turn). */
  readonly locked?: boolean
  readonly onSelectAgent?: (agentId: string) => void | Promise<void>
  /** Jump directly to an existing session from the multi-session hover popover or away detail card. */
  readonly onOpenSession?: (sessionId: string) => void | Promise<void>
  /** Jump directly to a Lounge group room when clicking an active group session in "Who's Home" popover. */
  readonly onOpenLoungeRoom?: (sessionId: string) => void | Promise<void>
  /** Navigate to the Memory & Profiles panel if registered (returns `true` if handled). */
  readonly onOpenMemoryPanel?: (target: AwayMemoryPanelTarget) => boolean | void
  readonly onSelectMode?: (mode: WindowSillMode) => void | Promise<void>
  /** Invoked when picking a specific custom mode preset from `自定义 ▾`. */
  readonly onSelectCustomPreset?: (presetId: string) => void | Promise<void>
  readonly onOpenWorkspacePicker?: () => void
  /** Optional handler when clicking an away row. Returning `false` falls back to the built-in detail popover. */
  readonly onSelectAwayItem?: (item: AwaySummaryItem) => boolean | void
  /** When true (no workspace registered & no active session), shows a calm 2-choice unlock strip above the composer. */
  readonly noWorkspaceEmptyState?: boolean
  readonly noWorkspacePending?: boolean
  readonly noWorkspaceError?: string | null
  readonly onQuickStartChat?: () => void | Promise<void>
  readonly onPickWorkspaceFolder?: () => void | Promise<void>
  /** Reserved full-bleed background mount (e.g. WebGL2 rain-on-glass canvas). */
  readonly backgroundSlot?: ReactNode
  /** Optional embedded composer slot placed right below the primary control strip. */
  readonly composerSlot?: ReactNode
  /** Optional extra controls rendered in the subtle sub-tray below the composer. */
  readonly composerSubTraySlot?: ReactNode
  /** Compact header-only layout used inside DSH `conversation.hero.frame` HOC above the native composer. */
  readonly variant?: 'standalone' | 'framed'
  readonly t?: ShellTranslate
  readonly className?: string
}

const BUILTIN_MODES: readonly Exclude<WindowSillMode, 'custom'>[] = ['chat', 'task', 'creator']

const MODE_LOCALE_KEYS: Readonly<Record<Exclude<WindowSillMode, 'custom'>, ApsisShellLocaleKey>> = {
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

const AWAY_KIND_PRIORITY: Readonly<Record<AwaySummaryItem['kind'], number>> = {
  solo: 0,
  dreaming: 1,
  growth: 2,
  task: 3,
}

const DEFAULT_MAX_AWAY_ITEMS = 5
export const DEFAULT_AWAY_LOOKBACK_MS = 24 * 60 * 60 * 1000
export const AWAY_LAST_SEEN_STORAGE_KEY = 'apsis.home.awaySince'
const LIVE_CLOCK_TICK_MS = 60_000
const HOVER_OPEN_DELAY_MS = 180
const HOVER_CLOSE_DELAY_MS = 220

function readPersistedAwaySince(nowMs: number): number {
  const fallback = nowMs - DEFAULT_AWAY_LOOKBACK_MS
  try {
    if (typeof window === 'undefined' || !window.localStorage) return fallback
    const raw = window.localStorage.getItem(AWAY_LAST_SEEN_STORAGE_KEY)
    if (!raw) return fallback
    const parsed = Number(raw)
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > nowMs) return fallback
    return parsed
  } catch {
    return fallback
  }
}

function writePersistedAwaySince(timestampMs: number): void {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(AWAY_LAST_SEEN_STORAGE_KEY, String(Math.floor(timestampMs)))
  } catch {
    // Ignore storage quota / privacy restrictions
  }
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

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

function avatarGlyph(displayName: string, avatar?: string): string {
  return formatSingleAvatarInitial(displayName, avatar)
}

function resolveNowMs(dateOrHour?: Date | number): number {
  if (dateOrHour instanceof Date && !Number.isNaN(dateOrHour.getTime())) {
    return dateOrHour.getTime()
  }
  return Date.now()
}

function parseTaskScopeKey(scopeKey: string | undefined): {
  readonly agentId: string
  readonly sessionId?: string
} {
  if (typeof scopeKey !== 'string') return { agentId: '' }
  const trimmed = scopeKey.trim()
  if (!trimmed) return { agentId: '' }
  if (trimmed.startsWith('agent:')) {
    const rest = trimmed.slice('agent:'.length)
    const parts = rest.split(':')
    const agentId = parts[0]?.trim() ?? ''
    if (parts[1] === 'session' && parts[2]?.trim()) {
      return { agentId, sessionId: parts[2].trim() }
    }
    return { agentId }
  }
  if (trimmed.startsWith('session:')) {
    const sid = trimmed.slice('session:'.length).trim()
    return { agentId: '', ...(sid ? { sessionId: sid } : {}) }
  }
  if (trimmed.startsWith('s_')) {
    return { agentId: '', sessionId: trimmed }
  }
  return { agentId: '' }
}

/**
 * Formats a concise neutral relative timestamp label for "While You Were Away" rows and popovers.
 */
export function formatRelativeAwayTime(
  timestampMs: number | undefined,
  t: ShellTranslate,
  nowMs: number = Date.now(),
): string | null {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return null
  }
  const diffMs = Math.max(0, nowMs - timestampMs)
  if (diffMs < 60_000) {
    return t('home.away.time.justNow')
  }
  if (diffMs < 3_600_000) {
    return t('home.away.time.minutesAgo', { count: Math.floor(diffMs / 60_000) })
  }
  if (diffMs < 86_400_000) {
    return t('home.away.time.hoursAgo', { count: Math.floor(diffMs / 3_600_000) })
  }
  return t('home.away.time.daysAgo', { count: Math.floor(diffMs / 86_400_000) })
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
 * Extracts real "While you were away" summary items from `ApsisMemorySnapshotLike`
 * (`soloAwaySummary`, `dreaming` with `processedSessions`, and `pendingGrowthProposals`)
 * and `ApsisCoreInfraSnapshotLike` (`scheduler.recentFinishedTasks`, deduplicated against
 * dreaming items and capped cleanly to 5 rows by default).
 */
export function deriveAwaySummaryItems(
  memorySnapshot: ApsisMemorySnapshotLike | null | undefined,
  t: ShellTranslate,
  agentNames?: ReadonlyMap<string, string>,
  options?: DeriveAwaySummaryOptions,
): readonly AwaySummaryItem[] {
  const maxItems =
    typeof options?.maxItems === 'number' && options.maxItems > 0
      ? Math.floor(options.maxItems)
      : DEFAULT_MAX_AWAY_ITEMS
  const effectiveNowMs =
    typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now()
  const hasExplicitAwaySince =
    typeof options?.awaySince === 'number' && Number.isFinite(options.awaySince)
  const taskAwaySince = hasExplicitAwaySince
    ? options!.awaySince!
    : effectiveNowMs - DEFAULT_AWAY_LOOKBACK_MS

  const items: Array<{ readonly item: AwaySummaryItem; readonly order: number }> = []
  const dreamingAgentIds = new Set<string>()
  let seq = 0

  const agents = memorySnapshot?.agents
  if (agents) {
    for (const [agentId, view] of Object.entries(agents)) {
      if (!view) continue
      const agentName = agentNames?.get(agentId)

      if (typeof view.soloAwaySummary === 'string' && view.soloAwaySummary.trim().length > 0) {
        const trimmed = view.soloAwaySummary.trim()
        items.push({
          order: seq++,
          item: {
            id: `solo:${agentId}`,
            kind: 'solo',
            agentId,
            ...(agentName ? { agentName } : {}),
            text: trimmed,
            detail: trimmed,
          },
        })
      }

      if (view.dreaming?.state === 'running') {
        dreamingAgentIds.add(agentId)
        items.push({
          order: seq++,
          item: {
            id: `dreaming-live:${agentId}`,
            kind: 'dreaming',
            agentId,
            ...(agentName ? { agentName } : {}),
            text: t('chat.background.dreaming'),
          },
        })
      } else if (
        typeof view.dreaming?.lastCompletedAt === 'number' &&
        Number.isFinite(view.dreaming.lastCompletedAt) &&
        view.dreaming.lastCompletedAt > 0 &&
        (!hasExplicitAwaySince || view.dreaming.lastCompletedAt >= options!.awaySince!)
      ) {
        const hasZeroProcessed =
          typeof view.dreaming.processedSessions === 'number' &&
          Number.isFinite(view.dreaming.processedSessions) &&
          view.dreaming.processedSessions <= 0
        const hasZeroUpdates =
          typeof view.dreaming.updatedItemsCount === 'number' &&
          Number.isFinite(view.dreaming.updatedItemsCount) &&
          view.dreaming.updatedItemsCount <= 0
        if (!hasZeroProcessed && !hasZeroUpdates) {
          dreamingAgentIds.add(agentId)
          const processed =
            typeof view.dreaming.processedSessions === 'number' &&
            Number.isFinite(view.dreaming.processedSessions) &&
            view.dreaming.processedSessions > 0
              ? Math.floor(view.dreaming.processedSessions)
              : undefined
          items.push({
            order: seq++,
            item: {
              id: `dreaming-done:${agentId}`,
              kind: 'dreaming',
              agentId,
              ...(agentName ? { agentName } : {}),
              text:
                processed !== undefined
                  ? t('home.away.dreamingDoneWithCount', { count: processed })
                  : t('home.away.dreamingDone'),
              timestamp: view.dreaming.lastCompletedAt,
              ...(processed !== undefined ? { processedSessions: processed } : {}),
            },
          })
        }
      }

      const proposals = Array.isArray(view.pendingGrowthProposals)
        ? view.pendingGrowthProposals
        : []
      if (proposals.length > 0) {
        items.push({
          order: seq++,
          item: {
            id: `growth:${agentId}`,
            kind: 'growth',
            agentId,
            ...(agentName ? { agentName } : {}),
            text: t('home.away.pendingGrowth', { count: proposals.length }),
            count: proposals.length,
            proposals,
          },
        })
      }
    }
  }

  const finishedTasks = options?.coreInfraSnapshot?.scheduler?.recentFinishedTasks
  if (Array.isArray(finishedTasks)) {
    for (const task of finishedTasks) {
      if (!task || typeof task !== 'object') continue
      if (task.status !== 'completed' && task.status !== 'failed') continue
      const finishedAt =
        typeof task.finishedAt === 'number' && Number.isFinite(task.finishedAt) && task.finishedAt > 0
          ? task.finishedAt
          : undefined
      if (finishedAt === undefined || finishedAt < taskAwaySince) {
        continue
      }

      if (isInternalBackgroundTask(task)) {
        continue
      }

      const parsedScope = parseTaskScopeKey(task.scopeKey)
      // Completed dreaming runs are represented exclusively via `view.dreaming` (only when they
      // actually processed sessions and produced memory updates). Failed dreaming tasks still surface!
      if (task.status === 'completed' && isDreamingTaskKind(task.kind)) {
        continue
      }

      const label = formatBackgroundTaskLabel(task, t)
      const agentName = parsedScope.agentId ? agentNames?.get(parsedScope.agentId) : undefined

      items.push({
        order: seq++,
        item: {
          id: `task:${task.id}`,
          kind: 'task',
          agentId: parsedScope.agentId,
          ...(agentName ? { agentName } : {}),
          text:
            task.status === 'failed'
              ? t('home.away.taskFailed', { label })
              : t('home.away.taskDone', { label }),
          timestamp: finishedAt,
          ...(parsedScope.sessionId ? { sessionId: parsedScope.sessionId } : {}),
          taskStatus: task.status,
          ...(typeof task.errorMessage === 'string' && task.errorMessage.trim().length > 0
            ? { detail: task.errorMessage.trim() }
            : {}),
        },
      })
    }
  }

  const triggerDeliveries = options?.triggersSnapshot?.awayDeliveries
  if (Array.isArray(triggerDeliveries)) {
    const seenIds = new Set<string>()
    for (const delivery of triggerDeliveries) {
      if (!delivery || typeof delivery !== 'object') continue
      const ts =
        typeof delivery.timestamp === 'number' &&
        Number.isFinite(delivery.timestamp) &&
        delivery.timestamp > 0
          ? delivery.timestamp
          : undefined
      if (ts === undefined || ts < taskAwaySince) continue
      const text = typeof delivery.text === 'string' ? delivery.text.trim() : ''
      if (!text) continue
      const dedupeKey = `trigger:${delivery.id}`
      if (seenIds.has(dedupeKey)) continue
      seenIds.add(dedupeKey)
      const agentId = typeof delivery.agentId === 'string' ? delivery.agentId.trim() : ''
      const agentName = agentId ? agentNames?.get(agentId) : undefined
      const sessionId =
        typeof delivery.sessionId === 'string' && delivery.sessionId.trim().length > 0
          ? delivery.sessionId.trim()
          : undefined
      items.push({
        order: seq++,
        item: {
          id: dedupeKey,
          kind: delivery.kind === 'solo' ? 'solo' : 'task',
          agentId,
          ...(agentName ? { agentName } : {}),
          text,
          timestamp: ts,
          ...(sessionId ? { sessionId } : {}),
          ...(typeof delivery.ruleName === 'string' && delivery.ruleName.trim().length > 0
            ? { detail: delivery.ruleName.trim() }
            : { detail: text }),
        },
      })
    }
  }

  return items
    .sort((a, b) => {
      const rankDiff = AWAY_KIND_PRIORITY[a.item.kind] - AWAY_KIND_PRIORITY[b.item.kind]
      if (rankDiff !== 0) return rankDiff
      const tsDiff = (b.item.timestamp ?? 0) - (a.item.timestamp ?? 0)
      if (tsDiff !== 0) return tsDiff
      return a.order - b.order
    })
    .slice(0, maxItems)
    .map(entry => entry.item)
}

function normalizeWindowSillMode(modeKind: ApsisSessionModeKind | undefined): WindowSillMode {
  if (modeKind === 'task' || modeKind === 'creator' || modeKind === 'chat' || modeKind === 'custom') {
    return modeKind
  }
  return 'chat'
}

const FOLDER_ICON = (
  <svg viewBox="0 0 24 24" className={css.workspaceIcon} aria-hidden="true">
    <path d="M3 7a2 2 0 0 1 2-2h4.2l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
  </svg>
)

// ---------------------------------------------------------------------------
// Shared zero-shift Mode selector (`对话 | 任务 | 创造 | 自定义 ▾`)
// ---------------------------------------------------------------------------

interface WindowSillModeControlProps {
  readonly modeKind: WindowSillMode
  readonly activePresetId?: string | null
  readonly customPresets?: readonly ApsisModePresetViewLike[]
  readonly disabled?: boolean
  readonly onSelectMode?: (mode: WindowSillMode) => void | Promise<void>
  readonly onSelectCustomPreset?: (presetId: string) => void | Promise<void>
  readonly t: ShellTranslate
}

function WindowSillModeControl({
  modeKind,
  activePresetId = null,
  customPresets,
  disabled = false,
  onSelectMode,
  onSelectCustomPreset,
  t,
}: WindowSillModeControlProps): ReactNode {
  const [customOpen, setCustomOpen] = useState(false)
  const customBtnRef = useRef<HTMLButtonElement | null>(null)

  const usableCustomPresets = useMemo(
    () => (customPresets ?? []).filter(preset => preset.modeKind === 'custom' && !preset.broken),
    [customPresets],
  )

  const activeCustomPreset = useMemo(() => {
    if (modeKind !== 'custom') return undefined
    if (activePresetId) {
      return usableCustomPresets.find(preset => preset.presetId === activePresetId)
    }
    return undefined
  }, [modeKind, activePresetId, usableCustomPresets])

  const isCustomSelected = modeKind === 'custom'
  const showCustomModeTrigger = usableCustomPresets.length > 0 || isCustomSelected
  const customButtonText =
    isCustomSelected && activeCustomPreset?.name?.trim()
      ? activeCustomPreset.name.trim()
      : t('home.mode.customTrigger')

  const handleCloseCustom = useCallback(() => {
    setCustomOpen(false)
  }, [])

  const canSelectAnyMode = Boolean(onSelectMode || onSelectCustomPreset)

  return (
    <div
      className={css.controlGroup}
      data-apsis-home-mode-picker="true"
      data-apsis-hero-mode-row="true"
    >
      <span className={css.controlLabel}>{t('home.composer.mode')}</span>
      <div className={css.segmentPill} role="radiogroup" aria-label={t('home.composer.mode')}>
        {BUILTIN_MODES.map(mode => {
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
              disabled={disabled || !onSelectMode}
              onClick={() => {
                setCustomOpen(false)
                void onSelectMode?.(mode)
              }}
            >
              {t(MODE_LOCALE_KEYS[mode])}
            </button>
          )
        })}

        {showCustomModeTrigger ? (
          <button
            ref={customBtnRef}
            type="button"
            className={cx(css.segmentBtn, css.customModeBtn)}
            data-mode="custom"
            data-apsis-custom-mode-trigger="true"
            data-selected={isCustomSelected ? 'true' : 'false'}
            aria-haspopup="menu"
            aria-expanded={customOpen}
            title={customButtonText}
            disabled={disabled || !canSelectAnyMode}
            onClick={() => setCustomOpen(prev => !prev)}
          >
            <span className={css.customModeLabel}>{customButtonText}</span>
            <span className={css.customModeCaret} aria-hidden="true">
              ▾
            </span>
          </button>
        ) : null}
      </div>

      {showCustomModeTrigger ? (
        <AnchoredPrismPopover
          open={customOpen}
          anchorRef={customBtnRef}
          side="bottom"
          align="end"
          role="menu"
          ariaLabel={t('home.mode.customMenuAria')}
          className={css.customModePopover}
          dataTestAttr="custom-mode"
          onClose={handleCloseCustom}
        >
          {usableCustomPresets.length === 0 ? (
            <p className={css.customModeEmpty} data-apsis-custom-mode-empty="true">
              {t('home.mode.customEmpty')}
            </p>
          ) : (
            <div className={css.customModeList}>
              {usableCustomPresets.map(preset => {
                const selected = isCustomSelected && activePresetId === preset.presetId
                const displayName = preset.name?.trim() || preset.presetId
                return (
                  <button
                    key={preset.presetId}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    data-selected={selected ? 'true' : 'false'}
                    data-apsis-custom-preset={preset.presetId}
                    className={css.customModeOption}
                    onClick={() => {
                      setCustomOpen(false)
                      if (onSelectCustomPreset) {
                        void onSelectCustomPreset(preset.presetId)
                      } else {
                        void onSelectMode?.('custom')
                      }
                    }}
                  >
                    <span className={css.customModeOptionHead}>
                      <span className={css.customModeOptionName}>{displayName}</span>
                      {selected && <span className={css.warmDot} aria-hidden="true" />}
                    </span>
                    {preset.description?.trim() && (
                      <span className={css.customModeOptionDesc}>{preset.description.trim()}</span>
                    )}
                  </button>
                )
              })}
            </div>
          )}
        </AnchoredPrismPopover>
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// "Who's Home" 4-state pill + hover/click multi-session popover (§9.2)
// ---------------------------------------------------------------------------

interface PresenceCharacterPillProps {
  readonly character: NavigationCharacterItem
  readonly selected: boolean
  readonly locked: boolean
  readonly nowMs: number
  readonly orbPhaseOffset?: number
  readonly groupChatSnapshot?: ApsisGroupChatSnapshotLike | null
  readonly memorySnapshot?: ApsisMemorySnapshotLike | null
  readonly onSelectAgent?: (agentId: string) => void | Promise<void>
  readonly onOpenSession?: (sessionId: string) => void | Promise<void>
  readonly onOpenLoungeRoom?: (sessionId: string) => void | Promise<void>
  readonly t: ShellTranslate
}

function PresenceCharacterPill({
  character,
  selected,
  locked,
  nowMs,
  orbPhaseOffset = 0,
  groupChatSnapshot,
  memorySnapshot,
  onSelectAgent,
  onOpenSession,
  onOpenLoungeRoom,
  t,
}: PresenceCharacterPillProps): ReactNode {
  const [popoverOpen, setPopoverOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      clearTimeout(openTimerRef.current)
      openTimerRef.current = null
    }
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  useEffect(() => clearTimers, [clearTimers])

  const hasExplicitSessions = character.sessions !== undefined
  const sessions = character.sessions ?? []
  const sessionCount = hasExplicitSessions ? sessions.length : character.activeSessionCount
  const isGroupRoomSession = useCallback(
    (sessionId: string, explicitGroupFlag?: boolean): boolean =>
      Boolean(explicitGroupFlag) ||
      isSharedGroupSessionId(sessionId, groupChatSnapshot, memorySnapshot),
    [groupChatSnapshot, memorySnapshot],
  )
  const openPresenceTarget = useCallback(
    (sessionId: string, explicitGroupFlag?: boolean): void => {
      if (isGroupRoomSession(sessionId, explicitGroupFlag) && onOpenLoungeRoom) {
        void onOpenLoungeRoom(sessionId)
        return
      }
      void onOpenSession?.(sessionId)
    },
    [isGroupRoomSession, onOpenLoungeRoom, onOpenSession],
  )
  const canOpenLatestFallback =
    Boolean(character.latestSessionId) &&
    (isGroupRoomSession(character.latestSessionId!)
      ? Boolean(onOpenLoungeRoom || onOpenSession)
      : Boolean(onOpenSession))
  const hasPopoverSessions = hasExplicitSessions ? sessions.length > 0 : canOpenLatestFallback

  const handleClosePopover = useCallback(() => {
    clearTimers()
    setPopoverOpen(false)
  }, [clearTimers])

  const scheduleHoverOpen = useCallback(() => {
    if (!hasPopoverSessions) return
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
    if (popoverOpen || openTimerRef.current !== null) return
    openTimerRef.current = setTimeout(() => {
      openTimerRef.current = null
      setPopoverOpen(true)
    }, HOVER_OPEN_DELAY_MS)
  }, [hasPopoverSessions, popoverOpen])

  const scheduleHoverClose = useCallback(() => {
    if (openTimerRef.current !== null) {
      clearTimeout(openTimerRef.current)
      openTimerRef.current = null
    }
    if (!popoverOpen || closeTimerRef.current !== null) return
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null
      setPopoverOpen(false)
    }, HOVER_CLOSE_DELAY_MS)
  }, [popoverOpen])

  const cancelHoverClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const handleCardKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (event.key === 'ArrowDown' && hasPopoverSessions) {
        event.preventDefault()
        clearTimers()
        setPopoverOpen(true)
      }
    },
    [clearTimers, hasPopoverSessions],
  )

  const statusLabel = t(PRESENCE_LOCALE_KEYS[character.presence])
  const isRunningOrb = character.presence === 'busy'
  const avatarStyle: CSSProperties | undefined = character.accentColor
    ? ({ '--apsis-char-accent': character.accentColor } as CSSProperties)
    : undefined

  return (
    <div
      ref={wrapRef}
      className={cx(
        css.presenceItem,
        selected && css.presenceItemSelected,
        isRunningOrb && css.presenceItemRunning,
      )}
      data-apsis-home-char-wrap={character.agentId}
      data-selected={selected ? 'true' : 'false'}
      data-running={isRunningOrb ? 'true' : 'false'}
      data-popover-open={popoverOpen ? 'true' : 'false'}
      onMouseEnter={scheduleHoverOpen}
      onMouseLeave={scheduleHoverClose}
    >
      <button
        type="button"
        className={cx(css.presenceCard, hasPopoverSessions && css.presenceCardWithBadge)}
        data-apsis-home-char={character.agentId}
        data-presence={character.presence}
        data-selected={selected ? 'true' : 'false'}
        aria-pressed={selected}
        disabled={locked && !selected}
        draggable={false}
        onDragStart={event => event.preventDefault()}
        onKeyDown={handleCardKeyDown}
        onClick={() => {
          handleClosePopover()
          void onSelectAgent?.(character.agentId)
        }}
      >
        <span
          className={css.charAvatar}
          data-running={isRunningOrb ? 'true' : 'false'}
          style={avatarStyle}
        >
          <span className={cx(css.charAvatarClip, character.accentColor && css.charAvatarTinted)}>
            <span className={css.staticFace} aria-hidden="true">
              {isImageAvatar(character.avatar) ? (
                <img
                  src={character.avatar}
                  alt=""
                  className={css.charAvatarImg}
                  draggable={false}
                />
              ) : (
                <span aria-hidden="true">
                  {renderPresetAvatarIcon(character.avatar, { size: 22 }) ??
                    avatarGlyph(character.displayName, character.avatar)}
                </span>
              )}
            </span>
            <span className={css.orbLayer} aria-hidden="true">
              <ApsisThinkingOrb
                active={isRunningOrb}
                state="solving"
                palette="warm-white"
                size={48}
                phaseOffset={orbPhaseOffset}
                aria-label={`${character.displayName} · ${statusLabel}`}
              />
            </span>
          </span>
          <span
            className={css.presenceDot}
            data-presence={character.presence}
            aria-hidden="true"
          />
        </span>
        <span className={css.capsuleInfoDrawer}>
          <span
            className={cx(
              css.capsuleInfoInner,
              hasPopoverSessions && css.capsuleInfoInnerWithBadge,
            )}
          >
            <span className={css.presenceInfo}>
              <span className={css.presenceName}>{character.displayName}</span>
              <span className={css.presenceStatus}>{statusLabel}</span>
            </span>
          </span>
        </span>
      </button>

      {hasPopoverSessions && (
        <span className={css.capsuleBadgeDrawer}>
          <span className={css.capsuleBadgeInner}>
            <button
              type="button"
              className={css.presenceCountBtn}
              data-apsis-home-char-sessions={character.agentId}
              aria-label={t('home.whosHome.sessionsAria', { name: character.displayName })}
              aria-expanded={popoverOpen}
              aria-haspopup="dialog"
              onClick={event => {
                event.stopPropagation()
                clearTimers()
                setPopoverOpen(prev => !prev)
              }}
            >
              {sessionCount > 1 ? String(sessionCount) : '▾'}
            </button>
          </span>
        </span>
      )}

      <AnchoredPrismPopover
        open={popoverOpen}
        anchorRef={wrapRef}
        side="bottom"
        align="start"
        role="dialog"
        ariaLabel={t('home.whosHome.sessionsAria', { name: character.displayName })}
        className={css.presencePopover}
        dataTestAttr="presence-sessions"
        onClose={handleClosePopover}
      >
        <div
          onMouseEnter={cancelHoverClose}
          onMouseLeave={scheduleHoverClose}
        >
          <div className={css.presencePopHeader}>
            <span className={css.presencePopTitle}>{character.displayName}</span>
            <span className={css.presencePopCount}>
              {sessionCount > 0
                ? t('home.whosHome.sessionsCount', { count: sessionCount })
                : statusLabel}
            </span>
          </div>

          {sessions.length > 0 ? (
            <div className={css.presenceSessionList}>
              {sessions.map(session => {
                const relTime = formatRelativeAwayTime(session.updatedAt ?? session.createdAt, t, nowMs)
                const isGroup = isGroupRoomSession(session.id, session.isGroup)
                const canOpen = isGroup
                  ? Boolean(onOpenLoungeRoom || onOpenSession)
                  : Boolean(onOpenSession)
                return (
                  <button
                    key={session.id}
                    type="button"
                    className={css.presenceSessionItem}
                    data-apsis-presence-session={session.id}
                    data-apsis-presence-group={isGroup ? 'true' : 'false'}
                    disabled={!canOpen}
                    onClick={() => {
                      handleClosePopover()
                      openPresenceTarget(session.id, session.isGroup)
                    }}
                  >
                    <span
                      className={css.presenceSessionDot}
                      data-running={session.running ? 'true' : 'false'}
                      aria-hidden="true"
                    />
                    <span className={css.presenceSessionTitle}>
                      {session.title?.trim() || t('drawer.untitled')}
                    </span>
                    {relTime && <span className={css.presenceSessionMeta}>{relTime}</span>}
                  </button>
                )
              })}
            </div>
          ) : !hasExplicitSessions && character.latestSessionId && canOpenLatestFallback ? (
            <div className={css.presenceSessionList}>
              <button
                type="button"
                className={css.presenceSessionItem}
                data-apsis-presence-session={character.latestSessionId}
                data-apsis-presence-group={
                  isGroupRoomSession(character.latestSessionId) ? 'true' : 'false'
                }
                onClick={() => {
                  handleClosePopover()
                  openPresenceTarget(character.latestSessionId!)
                }}
              >
                <span className={css.presenceSessionDot} data-running="false" aria-hidden="true" />
                <span className={css.presenceSessionTitle}>{t('home.whosHome.openSession')}</span>
              </button>
            </div>
          ) : (
            <p className={css.presenceEmptyHint}>{t('home.whosHome.noSessions')}</p>
          )}

          {onSelectAgent && (
            <button
              type="button"
              className={css.presenceNewBtn}
              data-apsis-presence-new-chat={character.agentId}
              disabled={locked && !selected}
              onClick={() => {
                handleClosePopover()
                void onSelectAgent(character.agentId)
              }}
            >
              {t('home.whosHome.startNew', { name: character.displayName })}
            </button>
          )}
        </div>
      </AnchoredPrismPopover>
    </div>
  )
}

/**
 * Unified Window Sill Home & Empty New-Session Stage (`home` posture & DSH blank `hero` phase).
 * Renders soft KaiTi time-of-day greeting, "Who's Home" 4-state character micro-glow row with
 * multi-session hover/click popover, "While You Were Away" real activity card (hidden cleanly
 * when empty by default), and a strictly zero-shift primary control strip (`模式 [ 对话 | 任务 |
 * 创造 | 自定义 ▾ ]` + `记忆 [ 开启 | 只读 | 关闭 ]`) with conditional workspace chip placed in
 * a dedicated sub-tray below the composer.
 */
export function ApsisWindowSillHome({
  characters,
  activeAgentId = null,
  modeKind = 'chat',
  activePresetId = null,
  customPresets,
  workspaceLabel = null,
  memory = null,
  memoryPending = false,
  memoryErrorMessage = null,
  onDismissMemoryError,
  onSelectMemoryMode,
  memorySnapshot,
  coreInfraSnapshot,
  groupChatSnapshot,
  triggersSnapshot,
  awaySince,
  awayItems: providedAwayItems,
  hideAwayWhenEmpty,
  foregroundDensity,
  environmentStore,
  greetingOverride = null,
  now,
  locked = false,
  onSelectAgent,
  onOpenSession,
  onOpenLoungeRoom,
  onOpenMemoryPanel,
  onSelectMode,
  onSelectCustomPreset,
  onOpenWorkspacePicker,
  onSelectAwayItem,
  noWorkspaceEmptyState = false,
  noWorkspacePending = false,
  noWorkspaceError = null,
  onQuickStartChat,
  onPickWorkspaceFolder,
  backgroundSlot,
  composerSlot,
  composerSubTraySlot,
  variant = 'standalone',
  t: providedT,
  className,
}: ApsisWindowSillHomeProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  const envState = useWindowEnvironment(environmentStore)
  const effectiveDensity: ForegroundDensity =
    foregroundDensity ?? envState.settings.foregroundDensity
  const effectiveHideAwayWhenEmpty: boolean =
    hideAwayWhenEmpty ?? envState.settings.hideAwayWhenEmpty

  const hasExplicitNow = now !== undefined
  const [liveTickMs, setLiveTickMs] = useState<number>(() => Date.now())

  useEffect(() => {
    if (hasExplicitNow) return
    setLiveTickMs(Date.now())
    const timer = setInterval(() => {
      setLiveTickMs(Date.now())
    }, LIVE_CLOCK_TICK_MS)
    return () => {
      clearInterval(timer)
    }
  }, [hasExplicitNow])

  const nowMs = useMemo(
    () => (hasExplicitNow ? resolveNowMs(now) : liveTickMs),
    [hasExplicitNow, now, liveTickMs],
  )

  const greetingText =
    greetingOverride && greetingOverride.trim().length > 0
      ? greetingOverride.trim()
      : t(resolveGreetingKey(hasExplicitNow ? now : new Date(nowMs)))

  const agentNameMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const ch of characters) {
      map.set(ch.agentId, ch.displayName)
    }
    return map
  }, [characters])

  const characterById = useMemo(() => {
    const map = new Map<string, NavigationCharacterItem>()
    for (const ch of characters) {
      map.set(ch.agentId, ch)
    }
    return map
  }, [characters])

  const awayItems = useMemo(
    () =>
      providedAwayItems ??
      deriveAwaySummaryItems(memorySnapshot, t, agentNameMap, {
        coreInfraSnapshot,
        triggersSnapshot,
        nowMs,
        ...(awaySince !== undefined ? { awaySince } : {}),
      }),
    [
      providedAwayItems,
      memorySnapshot,
      coreInfraSnapshot,
      triggersSnapshot,
      awaySince,
      t,
      agentNameMap,
      nowMs,
    ],
  )

  const [activeAwayDetail, setActiveAwayDetail] = useState<AwaySummaryItem | null>(null)
  const awayAnchorRef = useRef<HTMLButtonElement | null>(null)

  const handleCloseAwayDetail = useCallback(() => {
    setActiveAwayDetail(null)
  }, [])

  const handleAwayItemClick = useCallback(
    (item: AwaySummaryItem, buttonEl: HTMLButtonElement | null) => {
      if (onSelectAwayItem) {
        const result = onSelectAwayItem(item)
        if (result !== false) {
          setActiveAwayDetail(null)
          return
        }
      }

      if (item.sessionId && onOpenSession) {
        setActiveAwayDetail(null)
        void onOpenSession(item.sessionId)
        return
      }

      if (
        (item.kind === 'solo' || item.kind === 'dreaming' || item.kind === 'growth') &&
        onOpenMemoryPanel
      ) {
        const navigated = onOpenMemoryPanel({ agentId: item.agentId, kind: item.kind })
        if (navigated === true) {
          setActiveAwayDetail(null)
          return
        }
      }

      awayAnchorRef.current = buttonEl
      setActiveAwayDetail(prev => (prev?.id === item.id ? null : item))
    },
    [onSelectAwayItem, onOpenSession, onOpenMemoryPanel],
  )

  const showWorkspacePill = modeKind === 'task' || modeKind === 'creator' || modeKind === 'custom'
  const showControlBar = variant === 'standalone'
  const showAwayCard = awayItems.length > 0 || !effectiveHideAwayWhenEmpty
  const showSubTray =
    showControlBar &&
    (showWorkspacePill || (composerSubTraySlot !== undefined && composerSubTraySlot !== null))

  const activeCharacter = activeAgentId ? characterById.get(activeAgentId) : undefined
  const detailChar = activeAwayDetail ? characterById.get(activeAwayDetail.agentId) : undefined
  const detailRelTime = activeAwayDetail
    ? formatRelativeAwayTime(activeAwayDetail.timestamp, t, nowMs)
    : null

  const chatPlaceholder = t('home.composer.placeholderChat')
  const stageStyle = useMemo<CSSProperties>(
    () => ({ '--apsis-hero-chat-placeholder': JSON.stringify(chatPlaceholder) }) as CSSProperties,
    [chatPlaceholder],
  )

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
      data-apsis-chat-placeholder={chatPlaceholder}
      data-density={effectiveDensity}
      style={stageStyle}
      aria-label={t('rail.home')}
    >
      {/* Reserved full-bleed background mount (e.g. WebGL2 rain glass canvas) */}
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
        <div className={css.heroHeaderGroup}>
          <ApsisHeroBrandCard accentColor={activeCharacter?.accentColor} />
          <h1 className={css.greeting} data-apsis-home-greeting="true">
            {greetingText}
          </h1>
        </div>

        {/* "Who's Home" 4-state character micro-glow row + multi-session hover/click popover */}
        {characters.length > 0 && (
          <div
            className={css.presenceSection}
            role="group"
            aria-label={t('home.whosHome.title')}
            data-apsis-whos-home="true"
          >
            {characters.map((char, index) => (
              <PresenceCharacterPill
                key={char.agentId}
                character={char}
                selected={Boolean(activeAgentId && char.agentId === activeAgentId)}
                orbPhaseOffset={index * 1.9}
                locked={locked}
                nowMs={nowMs}
                groupChatSnapshot={groupChatSnapshot}
                memorySnapshot={memorySnapshot}
                onSelectAgent={onSelectAgent}
                onOpenSession={onOpenSession}
                onOpenLoungeRoom={onOpenLoungeRoom}
                t={t}
              />
            ))}
          </div>
        )}

        {/* No-workspace cold-start unlock strip: lets users start chatting immediately or pick a folder */}
        {noWorkspaceEmptyState && (onQuickStartChat || onPickWorkspaceFolder) && (
          <div className={css.noWorkspaceStrip} data-apsis-empty-workspace-guide="true">
            <p className={css.noWorkspaceHint}>{t('home.noWorkspace.hint')}</p>
            <div className={css.noWorkspaceActions}>
              {onQuickStartChat && (
                <button
                  type="button"
                  className={css.noWorkspacePrimaryBtn}
                  data-apsis-quick-start-chat="true"
                  disabled={noWorkspacePending}
                  onClick={() => {
                    void onQuickStartChat()
                  }}
                >
                  {noWorkspacePending
                    ? t('home.noWorkspace.preparing')
                    : t('home.noWorkspace.quickChat')}
                </button>
              )}
              {onPickWorkspaceFolder && (
                <button
                  type="button"
                  className={css.noWorkspaceSecondaryBtn}
                  data-apsis-pick-workspace="true"
                  disabled={noWorkspacePending}
                  onClick={() => {
                    void onPickWorkspaceFolder()
                  }}
                >
                  {t('home.noWorkspace.pickFolder')}
                </button>
              )}
            </div>
            {noWorkspaceError ? (
              <p className={css.noWorkspaceError} role="alert">
                {noWorkspaceError}
              </p>
            ) : null}
          </div>
        )}

        {/* "While You Were Away" real activity summary (hidden cleanly when empty by default) */}
        {showAwayCard && (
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
                {awayItems.map(item => {
                  const relTime = formatRelativeAwayTime(item.timestamp, t, nowMs)
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={css.awayItem}
                      data-apsis-away-item={item.kind}
                      data-apsis-away-id={item.id}
                      onClick={event => handleAwayItemClick(item, event.currentTarget)}
                    >
                      <span
                        className={css.awayDot}
                        data-kind={item.kind}
                        data-status={item.taskStatus}
                        aria-hidden="true"
                      />
                      <span className={css.awayText}>
                        {item.agentName ? `${item.agentName} · ${item.text}` : item.text}
                      </span>
                      {relTime && (
                        <span className={css.awayTime} data-apsis-away-time="true">
                          {relTime}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {/* Actionable "While You Were Away" inline detail popover */}
        <AnchoredPrismPopover
          open={activeAwayDetail !== null}
          anchorRef={awayAnchorRef}
          side="bottom"
          align="start"
          role="dialog"
          ariaLabel={t('home.away.detail.title')}
          className={css.awayDetailPopover}
          dataTestAttr="away-detail"
          onClose={handleCloseAwayDetail}
        >
          {activeAwayDetail && (
            <>
              <div className={css.awayDetailHeader}>
                <h2 className={css.awayDetailTitle}>
                  {activeAwayDetail.agentName || t('home.away.detail.title')}
                </h2>
                {detailRelTime && <span className={css.awayTime}>{detailRelTime}</span>}
              </div>

              <p className={css.awayDetailText}>{activeAwayDetail.text}</p>

              {activeAwayDetail.detail && activeAwayDetail.detail !== activeAwayDetail.text && (
                <p className={css.awayDetailSub}>{activeAwayDetail.detail}</p>
              )}

              {activeAwayDetail.proposals && activeAwayDetail.proposals.length > 0 && (
                <div className={css.awayProposalList} data-apsis-away-proposals="true">
                  {activeAwayDetail.proposals.map((proposal, index) => (
                    <div
                      key={proposal.id ?? `proposal-${index}`}
                      className={css.awayProposalItem}
                    >
                      <span className={css.awayProposalTitle}>
                        {proposal.title?.trim() || `#${index + 1}`}
                      </span>
                      {proposal.summary?.trim() && (
                        <span className={css.awayProposalSummary}>{proposal.summary.trim()}</span>
                      )}
                    </div>
                  ))}
                </div>
              )}

              <div className={css.awayDetailActions}>
                {activeAwayDetail.sessionId && onOpenSession ? (
                  <button
                    type="button"
                    className={css.awayActionBtn}
                    data-apsis-away-open-session={activeAwayDetail.sessionId}
                    onClick={() => {
                      const sid = activeAwayDetail.sessionId!
                      handleCloseAwayDetail()
                      void onOpenSession(sid)
                    }}
                  >
                    {t('home.away.detail.openTaskSession')}
                  </button>
                ) : detailChar?.latestSessionId && onOpenSession ? (
                  <button
                    type="button"
                    className={css.awayActionBtn}
                    data-apsis-away-open-session={detailChar.latestSessionId}
                    onClick={() => {
                      const sid = detailChar.latestSessionId!
                      handleCloseAwayDetail()
                      void onOpenSession(sid)
                    }}
                  >
                    {t('home.away.detail.openLatestSession')}
                  </button>
                ) : onSelectAgent && activeAwayDetail.agentId ? (
                  <button
                    type="button"
                    className={css.awayActionBtn}
                    data-apsis-away-select-agent={activeAwayDetail.agentId}
                    onClick={() => {
                      const aid = activeAwayDetail.agentId
                      handleCloseAwayDetail()
                      void onSelectAgent(aid)
                    }}
                  >
                    {t('home.away.detail.startChat', {
                      name: activeAwayDetail.agentName || activeAwayDetail.agentId,
                    })}
                  </button>
                ) : null}

                <button
                  type="button"
                  className={cx(css.awayActionBtn, css.awayCloseBtn)}
                  data-apsis-away-detail-close="true"
                  onClick={handleCloseAwayDetail}
                >
                  {t('home.away.detail.close')}
                </button>
              </div>
            </>
          )}
        </AnchoredPrismPopover>

        {/* Zero-Shift Primary Control Row: ONLY Mode (`对话 | 任务 | 创造 | 自定义 ▾`) + Memory (`开启 | 只读 | 关闭`) */}
        {showControlBar && (
          <div className={css.controlBar} data-apsis-home-controls="true">
            <WindowSillModeControl
              modeKind={modeKind}
              activePresetId={activePresetId}
              customPresets={customPresets}
              disabled={locked}
              onSelectMode={onSelectMode}
              onSelectCustomPreset={onSelectCustomPreset}
              t={t}
            />

            {memory && (
              <ApsisHeroMemoryQuickRow
                memory={memory}
                pending={memoryPending}
                errorMessage={memoryErrorMessage}
                onDismissError={onDismissMemoryError}
                onSelectMode={onSelectMemoryMode}
                t={t}
                className={css.homeMemoryRow}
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

        {/* Dedicated subtle sub-tray BELOW composer so conditional Workspace chip never shifts Mode/Memory */}
        {showControlBar && (
          <div
            className={css.composerSubTray}
            data-apsis-home-subtray="true"
            data-has-items={showSubTray ? 'true' : 'false'}
          >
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
            {composerSubTraySlot}
          </div>
        )}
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
  readonly displayTitle?: string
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

export interface HeroHostWorkspacesSnapshotLike {
  readonly phase?: string
  readonly items?: readonly unknown[]
  readonly archivedSessionIds?: readonly string[]
  readonly pinnedSessionIds?: readonly string[]
}

export interface HeroFrameSlotFactoryDeps extends HeaderSlotFactoryDeps {
  /** Optional provider for the currently active (mainView) session ID. */
  readonly getActiveSessionId?: () => string | undefined
  /** Optional provider for active sessions list (used to compute live character presence & multi-session popover). */
  readonly getSessions?: () => readonly NavigationSessionItem[] | undefined
  /** Optional reactive store emitting merged spatial navigation sessions (auto-updates on archive/pin). */
  readonly navigationSessionsStore?: HostObservable<readonly NavigationSessionItem[] | undefined>
  /** Optional deterministic away-boundary epoch ms (defaults to persisted last-seen boundary). */
  readonly awaySince?: number
  /** Optional callback to open an existing session from Who's Home or Away detail card. */
  readonly onOpenSession?: (sessionId: string) => void | Promise<void>
  /** Optional callback to jump directly to a Lounge group room from Who's Home popover. */
  readonly onOpenLoungeRoom?: (sessionId: string) => void | Promise<void>
  /** Optional callback to navigate to a registered Memory & Profiles main panel (returns `true` if navigated). */
  readonly onOpenMemoryPanel?: (target: AwayMemoryPanelTarget) => boolean | void
  /** Optional `WindowEnvironmentStore` override. */
  readonly environmentStore?: WindowEnvironmentStore
  /** Optional Cordis lookup used as fallback to read host `sessions` / `workspaces` service snapshots. */
  readonly ctx?: ApsisServiceLookupLike
  /** Optional rain-glass background element to render when `hero === true`. */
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

function readRootContext(ctx: unknown): unknown {
  if (!ctx || typeof ctx !== 'object') return undefined
  try {
    const symRoot = (ctx as Record<symbol, unknown>)[Context.root]
    if (symRoot !== undefined) return symRoot
  } catch {
    // Ignore proxy lookup errors.
  }
  // Cordis 4.2.1 removed `ctx.root` and treats `.root` on a Context proxy as an uninjected service lookup.
  if (!(ctx instanceof Context)) {
    try {
      return (ctx as { readonly root?: unknown }).root
    } catch {
      return undefined
    }
  }
  return undefined
}

function resolveOptionalCtxService(
  ctx: ApsisServiceLookupLike | undefined,
  name: string,
): unknown {
  if (!ctx) return undefined
  const rootCtx = readRootContext(ctx) as ApsisServiceLookupLike | undefined
  for (const candidate of [ctx, rootCtx]) {
    if (!candidate || typeof candidate.get !== 'function') continue
    try {
      const value = candidate.get(name)
      if (value !== undefined) return value
    } catch {
      // Ignore Cordis uninjected access errors.
    }
  }
  return undefined
}

function getHostWorkspacesListObservable(
  ctx: ApsisServiceLookupLike | undefined,
): HostObservable<HeroHostWorkspacesSnapshotLike> | undefined {
  const wsSvc = resolveOptionalCtxService(ctx, 'workspaces') as
    | { readonly list?: HostObservable<HeroHostWorkspacesSnapshotLike> }
    | undefined
  if (
    wsSvc?.list &&
    typeof wsSvc.list.getSnapshot === 'function' &&
    typeof wsSvc.list.subscribe === 'function'
  ) {
    return wsSvc.list
  }
  return undefined
}

function toNavigationSessionsFromHost(
  snapshot: HeroHostSessionsSnapshotLike | undefined | null,
  workspacesSnapshot?: HeroHostWorkspacesSnapshotLike | null,
): readonly NavigationSessionItem[] {
  const byId = snapshot?.byId
  if (!byId) return []
  const archivedSet = new Set(
    (workspacesSnapshot?.archivedSessionIds ?? []).map(id => normalizeApsisSessionId(id)),
  )
  const pinnedSet = new Set(
    (workspacesSnapshot?.pinnedSessionIds ?? []).map(id => normalizeApsisSessionId(id)),
  )
  const items: NavigationSessionItem[] = []
  for (const s of Object.values(byId)) {
    if (!s || s.origin === 'subagent') continue
    const cleanId = normalizeApsisSessionId(s.id)
    if (cleanId && archivedSet.has(cleanId)) continue
    items.push({
      id: s.id,
      title: s.displayTitle ?? s.title,
      cwd: s.cwd ?? null,
      updatedAt: s.updatedAt,
      running: Boolean(s.running),
      pinned: cleanId ? pinnedSet.has(cleanId) : false,
      archived: false,
      blank: Boolean(s.blank),
    })
  }
  return items
}

/**
 * DSH `conversation.hero.frame` (`kind: 'hoc'`) zero-breaking adapter factory.
 * Keeps `children` (scrollBody + InputBar) stably mounted across `hero: true <-> false`
 * transitions while mounting the unified Window-Sill welcome header & optional background slot
 * whenever `hero === true`.
 */
export function createApsisHeroFrameSlot(
  deps: HeroFrameSlotFactoryDeps,
): (props: HeroFrameSlotRuntimeProps) => ReactNode {
  const useGroupChatHook = deps.hooks.useGroupChat
  const useTriggersHook = deps.hooks.useTriggers
  const useBtwHook = deps.hooks.useBtw

  function ApsisHeroFrameWelcome({
    sessionId,
    useSessions,
    slotT,
    onActiveModeChange,
  }: {
    readonly sessionId?: string
    readonly useSessions?: HeroFrameSlotRuntimeProps['useSessions']
    readonly slotT?: HeroFrameSlotRuntimeProps['t']
    readonly onActiveModeChange?: (mode: WindowSillMode) => void
  }): ReactNode {
    const t = deps.resolveT(slotT)
    const agentsSnapshot = deps.hooks.useAgents()
    const memorySnapshot = deps.hooks.useMemory()
    const coreInfraSnapshot = deps.hooks.useCoreInfra()
    const groupChatSnapshot = useGroupChatHook ? useGroupChatHook() : null
    const triggersSnapshot = useTriggersHook ? useTriggersHook() : null
    const btwSnapshot = useBtwHook ? useBtwHook() : null
    const [bindingPending, setBindingPending] = useState(false)
    const [emptyWorkspacePending, setEmptyWorkspacePending] = useState(false)
    const [emptyWorkspaceError, setEmptyWorkspaceError] = useState<string | null>(null)
    const [serviceRev, setServiceRev] = useState(0)
    const mountedRef = useRef(true)
    const emptyWorkspaceLockRef = useRef(false)
    const emptyWorkspaceOpSeqRef = useRef(0)
    const emptyWorkspaceAbortRef = useRef<AbortController | null>(null)

    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
        emptyWorkspaceOpSeqRef.current += 1
        emptyWorkspaceAbortRef.current?.abort()
        emptyWorkspaceAbortRef.current = null
      }
    }, [])

    useEffect(() => {
      const disposers: (() => void)[] = []
      try {
        const ctxWithEvents = deps.ctx as
          | (ApsisServiceLookupLike & {
              readonly on?: (event: string, listener: () => void) => () => void
              readonly root?: { readonly on?: (event: string, listener: () => void) => () => void }
            })
          | undefined
        const bump = (): void => {
          setServiceRev(prev => prev + 1)
        }
        if (typeof ctxWithEvents?.on === 'function') {
          const d = ctxWithEvents.on('internal/service', bump)
          if (typeof d === 'function') disposers.push(d)
        }
        const rootWithEvents = readRootContext(ctxWithEvents) as
          | { readonly on?: (event: string, listener: () => void) => () => void }
          | undefined
        if (typeof rootWithEvents?.on === 'function' && rootWithEvents !== ctxWithEvents) {
          const d = rootWithEvents.on('internal/service', bump)
          if (typeof d === 'function') disposers.push(d)
        }
        // Close any render -> effect race if workspaces registered before listeners attached.
        if (getHostWorkspacesListObservable(deps.ctx)) {
          setServiceRev(prev => (prev === 0 ? 1 : prev))
        }
      } catch {
        // Ignore unavailable event bus.
      }
      return () => {
        for (const d of disposers) d()
      }
    }, [])

    // Subscribe to DSH global `useSessions` (available on every root-scoped slot) or `ctx.sessions.list`
    // so the active blank session ID and live presence stay accurate without needing `sessionId` prop.
    const hookSessionsSnapshot =
      typeof useSessions === 'function' ? useSessions(state => state) : undefined
    const ctxSessionsObs = useMemo(() => {
      void serviceRev
      return typeof useSessions === 'function' ? undefined : getHostSessionsListObservable(deps.ctx)
    }, [useSessions, serviceRev])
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

    // Subscribe to reactive spatial sessions store AND/OR host `workspaces.list` so archiving
    // or pinning sessions updates "Who's Home" immediately without stale memoization.
    const navStore = deps.navigationSessionsStore
    const subscribeNavStore = useCallback(
      (listener: () => void) => (navStore ? navStore.subscribe(listener) : NOOP_SUBSCRIBE(listener)),
      [navStore],
    )
    const getNavStoreSnapshot = useCallback(
      () => (navStore ? navStore.getSnapshot() : undefined),
      [navStore],
    )
    const reactiveNavSessions = useSyncExternalStore(
      subscribeNavStore,
      getNavStoreSnapshot,
      getNavStoreSnapshot,
    )

    const ctxWorkspacesObs = useMemo(() => {
      void serviceRev
      return getHostWorkspacesListObservable(deps.ctx)
    }, [serviceRev])
    const subscribeCtxWorkspaces = useCallback(
      (listener: () => void) =>
        ctxWorkspacesObs ? ctxWorkspacesObs.subscribe(listener) : NOOP_SUBSCRIBE(listener),
      [ctxWorkspacesObs],
    )
    const getCtxWorkspacesSnapshot = useCallback(
      () => (ctxWorkspacesObs ? ctxWorkspacesObs.getSnapshot() : undefined),
      [ctxWorkspacesObs],
    )
    const ctxWorkspacesSnapshot = useSyncExternalStore(
      subscribeCtxWorkspaces,
      getCtxWorkspacesSnapshot,
      getCtxWorkspacesSnapshot,
    )

    // Track persisted away boundary (updated when window hides or user leaves Home)
    // and report optional presence-return duration to `@apsis-ai/triggers`.
    const [liveAwaySince, setLiveAwaySince] = useState<number>(
      () => deps.awaySince ?? readPersistedAwaySince(Date.now()),
    )
    useEffect(() => {
      if (deps.awaySince !== undefined) return
      const handleVisibilityChange = () => {
        if (typeof document === 'undefined') return
        if (document.hidden) {
          const mark = Date.now()
          writePersistedAwaySince(mark)
          setLiveAwaySince(mark)
        }
      }
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibilityChange)
      }
      return () => {
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', handleVisibilityChange)
        }
        writePersistedAwaySince(Date.now())
      }
    }, [])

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

    const activeHomeGreeting = useMemo<string | undefined>(() => {
      const profiles = agentsSnapshot?.profiles ?? []
      const targetId =
        activeAgent.agentId ?? agentsSnapshot?.activeAgentId ?? agentsSnapshot?.defaultAgentId
      const matched = targetId
        ? profiles.find(profile => profile.agentId === targetId)
        : undefined
      const raw = matched?.homeGreeting?.trim()
      return raw ? raw : undefined
    }, [agentsSnapshot, activeAgent.agentId])

    const characters = useMemo(() => {
      const profiles = agentsSnapshot?.profiles ?? []
      const bridgedSessions = reactiveNavSessions ?? deps.getSessions?.()
      const sessions =
        bridgedSessions !== undefined
          ? bridgedSessions
          : toNavigationSessionsFromHost(
              hostSessionsSnapshot ?? readHostSessionsSnapshotFromCtx(deps.ctx),
              ctxWorkspacesSnapshot,
            )
      return buildCharacterNavItems(profiles, sessions, memorySnapshot, coreInfraSnapshot, {
        activeSessionId: resolvedSessionId,
        agentsSnapshot,
        groupChatSnapshot,
        triggersSnapshot,
        btwSnapshot,
      })
    }, [
      agentsSnapshot,
      reactiveNavSessions,
      hostSessionsSnapshot,
      ctxWorkspacesSnapshot,
      memorySnapshot,
      coreInfraSnapshot,
      groupChatSnapshot,
      triggersSnapshot,
      btwSnapshot,
      resolvedSessionId,
    ])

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

    const activeMode = normalizeWindowSillMode(activeAgent.modeKind)

    const prevSessionIdRef = useRef<string | undefined>(resolvedSessionId)
    useEffect(() => {
      if (prevSessionIdRef.current !== resolvedSessionId) {
        prevSessionIdRef.current = resolvedSessionId
        // Invalidate any in-flight empty-workspace action if the user navigated to a session.
        if (resolvedSessionId) {
          emptyWorkspaceOpSeqRef.current += 1
          emptyWorkspaceAbortRef.current?.abort()
          emptyWorkspaceAbortRef.current = null
        }
      }
    }, [resolvedSessionId])

    const activeSessionSummary = resolvedSessionId
      ? hostSessionsSnapshot?.byId?.[resolvedSessionId]
      : undefined
    // Show the calm 2-choice guide whenever the Host workspace list is settled and empty,
    // including the post-deletion state where a retained blank session lost its owning workspace.
    const isNoWorkspaceEmptyState = Boolean(
      ctxWorkspacesSnapshot !== undefined &&
        (ctxWorkspacesSnapshot.phase === undefined || ctxWorkspacesSnapshot.phase === 'ready') &&
        Array.isArray(ctxWorkspacesSnapshot.items) &&
        ctxWorkspacesSnapshot.items.length === 0 &&
        (!resolvedSessionId || activeSessionSummary === undefined || activeSessionSummary.blank !== false),
    )

    const triggerFallbackWorkspacePickerButton = useCallback((): boolean => {
      if (typeof document === 'undefined') return false
      const btn = document.querySelector<HTMLButtonElement>(
        "[data-apsis-hero-frame='true'][data-hero='true'] [data-composer-seat] button[aria-haspopup='menu']",
      )
      if (!btn || btn.disabled) return false
      btn.click()
      return true
    }, [])

    const beginEmptyWorkspaceOp = useCallback(() => {
      emptyWorkspaceLockRef.current = true
      const opId = ++emptyWorkspaceOpSeqRef.current
      emptyWorkspaceAbortRef.current?.abort()
      const abortController = typeof AbortController === 'function' ? new AbortController() : null
      emptyWorkspaceAbortRef.current = abortController
      const layoutSvc = resolveOptionalCtxService(deps.ctx, 'layout') as
        | { beginNavigation?(): AbortSignal }
        | undefined
      const navSignal =
        typeof layoutSvc?.beginNavigation === 'function' ? layoutSvc.beginNavigation() : undefined
      const isStillValid = (): boolean =>
        mountedRef.current &&
        emptyWorkspaceOpSeqRef.current === opId &&
        !(abortController?.signal.aborted ?? false) &&
        !(navSignal?.aborted ?? false)
      return { opId, abortController, isStillValid }
    }, [])

    const finishEmptyWorkspaceOp = useCallback((opId: number) => {
      if (emptyWorkspaceOpSeqRef.current === opId) {
        emptyWorkspaceAbortRef.current = null
      }
      emptyWorkspaceLockRef.current = false
      if (mountedRef.current) {
        setEmptyWorkspacePending(false)
      }
    }, [])

    const handleQuickStartChat = useCallback(async () => {
      if (emptyWorkspaceLockRef.current) return
      const { opId, abortController, isStillValid } = beginEmptyWorkspaceOp()
      setEmptyWorkspacePending(true)
      setEmptyWorkspaceError(null)
      try {
        const uiWorkspace = resolveOptionalCtxService(deps.ctx, 'uiWorkspace') as
          | {
              openWorkspace?(
                workspaceId: string,
                beforeOpen?: (sessionId: string) => void,
                options?: { readonly agentPreset?: string },
              ): Promise<void>
            }
          | undefined
        const workspacesSvc = resolveOptionalCtxService(deps.ctx, 'workspaces') as
          | {
              create?(input: { readonly path: string }): Promise<
                | { readonly workspaceId?: string; readonly workspace?: { readonly workspaceId?: string } }
                | undefined
              >
            }
          | undefined
        if (
          typeof workspacesSvc?.create !== 'function' ||
          typeof uiWorkspace?.openWorkspace !== 'function' ||
          typeof fetch !== 'function'
        ) {
          if (!triggerFallbackWorkspacePickerButton() && isStillValid()) {
            setEmptyWorkspaceError(t('home.noWorkspace.error'))
          }
          return
        }

        // Strict profile-isolated Host route: never silently fall back to OS home directory (`~/apsis-chat`).
        const resp = await fetch('/api/apsis/ui-shell/workspaces/quick-chat', {
          method: 'POST',
          credentials: 'same-origin',
          ...(abortController ? { signal: abortController.signal } : {}),
        })
        if (!isStillValid()) return

        if (resp.status === 404) {
          // Legacy host without quick-chat route -> let user pick a folder explicitly.
          if (!triggerFallbackWorkspacePickerButton() && isStillValid()) {
            setEmptyWorkspaceError(t('home.noWorkspace.error'))
          }
          return
        }
        if (!resp.ok) {
          if (isStillValid()) setEmptyWorkspaceError(t('home.noWorkspace.error'))
          return
        }

        const payload = (await resp.json()) as { readonly ok?: boolean; readonly path?: unknown }
        if (!isStillValid()) return
        const targetPath =
          payload?.ok === true && typeof payload.path === 'string' ? payload.path.trim() : ''
        if (!targetPath) {
          if (isStillValid()) setEmptyWorkspaceError(t('home.noWorkspace.error'))
          return
        }

        const created = await workspacesSvc.create({ path: targetPath })
        if (!isStillValid()) return
        const workspaceId = created?.workspaceId ?? created?.workspace?.workspaceId
        if (!workspaceId) {
          if (isStillValid()) setEmptyWorkspaceError(t('home.noWorkspace.error'))
          return
        }
        await uiWorkspace.openWorkspace(workspaceId, undefined, { agentPreset: 'apsis-chat' })
      } catch {
        if (isStillValid()) {
          setEmptyWorkspaceError(t('home.noWorkspace.error'))
        }
      } finally {
        finishEmptyWorkspaceOp(opId)
      }
    }, [beginEmptyWorkspaceOp, finishEmptyWorkspaceOp, t, triggerFallbackWorkspacePickerButton])

    const handlePickWorkspaceFolder = useCallback(async () => {
      if (emptyWorkspaceLockRef.current) return
      const { opId, isStillValid } = beginEmptyWorkspaceOp()
      setEmptyWorkspacePending(true)
      setEmptyWorkspaceError(null)
      try {
        const uiWorkspace = resolveOptionalCtxService(deps.ctx, 'uiWorkspace') as
          | {
              pickDirectory?(): Promise<string | null>
              openWorkspace?(
                workspaceId: string,
                beforeOpen?: (sessionId: string) => void,
                options?: { readonly agentPreset?: string },
              ): Promise<void>
            }
          | undefined
        const workspacesSvc = resolveOptionalCtxService(deps.ctx, 'workspaces') as
          | {
              create?(input: { readonly path: string }): Promise<
                | { readonly workspaceId?: string; readonly workspace?: { readonly workspaceId?: string } }
                | undefined
              >
            }
          | undefined

        if (
          typeof uiWorkspace?.pickDirectory !== 'function' ||
          typeof workspacesSvc?.create !== 'function' ||
          typeof uiWorkspace?.openWorkspace !== 'function'
        ) {
          if (!triggerFallbackWorkspacePickerButton() && isStillValid()) {
            setEmptyWorkspaceError(t('home.noWorkspace.error'))
          }
          return
        }

        // Narrow capability-fallback catch strictly to `pickDirectory()` so real create/open failures show errors instead of reopening the picker.
        let pickedPath: string | null = null
        let nativePickerUnavailable = false
        try {
          pickedPath = await uiWorkspace.pickDirectory()
        } catch {
          nativePickerUnavailable = true
        }
        if (!isStillValid()) return

        if (nativePickerUnavailable) {
          if (!triggerFallbackWorkspacePickerButton() && isStillValid()) {
            setEmptyWorkspaceError(t('home.noWorkspace.error'))
          }
          return
        }

        if (!pickedPath) return
        const created = await workspacesSvc.create({ path: pickedPath })
        if (!isStillValid()) return
        const workspaceId = created?.workspaceId ?? created?.workspace?.workspaceId
        if (!workspaceId) {
          if (isStillValid()) setEmptyWorkspaceError(t('home.noWorkspace.error'))
          return
        }
        await uiWorkspace.openWorkspace(workspaceId, undefined, { agentPreset: 'apsis-task' })
      } catch {
        if (isStillValid()) {
          setEmptyWorkspaceError(t('home.noWorkspace.error'))
        }
      } finally {
        finishEmptyWorkspaceOp(opId)
      }
    }, [beginEmptyWorkspaceOp, finishEmptyWorkspaceOp, t, triggerFallbackWorkspacePickerButton])

    useIsomorphicLayoutEffect(() => {
      onActiveModeChange?.(activeMode)
    }, [activeMode, onActiveModeChange])

    return (
      <div
        className={css.heroFrameTop}
        data-apsis-hero-welcome="true"
        data-has-session={resolvedSessionId ? 'true' : 'false'}
        data-workspace-count={ctxWorkspacesSnapshot?.items?.length ?? -1}
        data-workspace-phase={ctxWorkspacesSnapshot?.phase ?? 'none'}
      >
        <ApsisWindowSillHome
          variant="framed"
          characters={characters}
          activeAgentId={activeAgent.agentId}
          modeKind={activeMode}
          activePresetId={activeAgent.presetId}
          memorySnapshot={memorySnapshot}
          coreInfraSnapshot={coreInfraSnapshot}
          groupChatSnapshot={groupChatSnapshot}
          triggersSnapshot={triggersSnapshot}
          awaySince={deps.awaySince ?? liveAwaySince}
          environmentStore={deps.environmentStore}
          greetingOverride={activeHomeGreeting}
          locked={activeAgent.locked || bindingPending}
          noWorkspaceEmptyState={isNoWorkspaceEmptyState}
          noWorkspacePending={emptyWorkspacePending}
          noWorkspaceError={emptyWorkspaceError}
          onQuickStartChat={handleQuickStartChat}
          onPickWorkspaceFolder={handlePickWorkspaceFolder}
          onSelectAgent={handleSelectAgent}
          onOpenSession={deps.onOpenSession}
          onOpenLoungeRoom={deps.onOpenLoungeRoom}
          onOpenMemoryPanel={deps.onOpenMemoryPanel}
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
    const t = deps.resolveT(slotT)
    const agentsSnapshot = deps.hooks.useAgents()
    const memorySnapshot = deps.hooks.useMemory()
    const [welcomeMode, setWelcomeMode] = useState<WindowSillMode | null>(null)
    const fallbackSessionId =
      sessionId?.trim() ||
      deps.getActiveSessionId?.()?.trim() ||
      readMainSessionIdFromSnapshot(readHostSessionsSnapshotFromCtx(deps.ctx))
    const fallbackMode = useMemo(
      () =>
        normalizeWindowSillMode(
          resolveSessionAgentView({
            sessionId: fallbackSessionId,
            sessionBlank: true,
            agentsSnapshot,
            memorySnapshot,
          }).modeKind,
        ),
      [fallbackSessionId, agentsSnapshot, memorySnapshot],
    )

    useEffect(() => {
      if (!hero) {
        setWelcomeMode(null)
      }
    }, [hero])

    const activeMode: WindowSillMode = hero ? (welcomeMode ?? fallbackMode) : fallbackMode
    const chatPlaceholder = t('home.composer.placeholderChat')
    const heroFrameStyle = useMemo<CSSProperties>(
      () => ({ '--apsis-hero-chat-placeholder': JSON.stringify(chatPlaceholder) }) as CSSProperties,
      [chatPlaceholder],
    )
    const hookKey = Number(typeof useSessions === 'function')
    const heroFrameRef = useRef<HTMLDivElement | null>(null)

    // Stamp explicit attributes onto Hero composer-seat wrappers ONLY while `hero === true`
    // so `host-overrides.css` Rules 19/20/23 never place `div:has(...)` or ancestor `:has(...)`
    // onto active chat sessions (100% cleaned up the moment `hero` turns false or unmounts).
    const useHeroLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect
    useHeroLayoutEffect(() => {
      if (!hero) return
      const frameEl = heroFrameRef.current
      if (!frameEl || typeof frameEl.querySelector !== 'function') return

      const stamped = new Map<Element, Set<string>>()
      const mark = (el: Element, attr: string, value = 'true'): void => {
        if (el.getAttribute(attr) !== value) {
          el.setAttribute(attr, value)
        }
        let set = stamped.get(el)
        if (!set) {
          set = new Set<string>()
          stamped.set(el, set)
        }
        set.add(attr)
      }
      const clearStale = (nextMarks: Map<Element, Set<string>>): void => {
        for (const [el, attrs] of [...stamped]) {
          const keep = nextMarks.get(el)
          for (const attr of [...attrs]) {
            if (!keep?.has(attr)) {
              el.removeAttribute(attr)
              attrs.delete(attr)
            }
          }
          if (attrs.size === 0) stamped.delete(el)
        }
      }
      const clearAll = (): void => {
        for (const [el, attrs] of stamped) {
          for (const attr of attrs) {
            el.removeAttribute(attr)
          }
        }
        stamped.clear()
      }

      const syncHeroDom = (): void => {
        const nextMarks = new Map<Element, Set<string>>()
        const record = (el: Element, attr: string, value = 'true'): void => {
          mark(el, attr, value)
          let set = nextMarks.get(el)
          if (!set) {
            set = new Set<string>()
            nextMarks.set(el, set)
          }
          set.add(attr)
        }

        const seat = frameEl.querySelector('[data-composer-seat]')
        if (seat && typeof seat.querySelectorAll === 'function') {
          // Rule 19: hide native EmptyHero brand wrapper (contains brand mark, not composer card)
          const brandMark = seat.querySelector("[data-slot='conversation.hero.brand.mark']")
          let cur: Element | null = brandMark?.parentElement ?? null
          while (cur && cur !== seat) {
            if (cur.tagName === 'DIV' && cur.querySelector('[data-composer-card]') === null) {
              record(cur, 'data-apsis-hero-brand')
            }
            cur = cur.parentElement
          }

          // Rule 20 & 23: identify workspace row, options wrapper, leaked preset span, and card wrapper
          const wsSlot = seat.querySelector("[data-slot='conversation.hero.workspace']")
          const wsRow = wsSlot?.parentElement ?? null
          if (
            wsRow &&
            wsRow !== seat &&
            wsRow.tagName === 'DIV' &&
            wsRow.querySelector('[data-composer-card]') === null
          ) {
            const firstChild = wsRow.firstElementChild
            const hasLeadingMenuBtn =
              firstChild !== null &&
              firstChild.tagName === 'BUTTON' &&
              firstChild.getAttribute('aria-haspopup') === 'menu'
            if (hasLeadingMenuBtn) {
              record(wsRow, 'data-apsis-hero-ws-row')
              for (const child of Array.from(wsRow.children)) {
                if (
                  child.tagName === 'DIV' &&
                  child.querySelector("[data-apsis-hero-options='true']") !== null
                ) {
                  record(child, 'data-apsis-hero-options-wrap')
                }
              }
            }
            // Hide any leaked native agentPreset wrapper span (Rule 23, both normal & no-workspace)
            for (const span of Array.from(wsRow.querySelectorAll('span'))) {
              if (
                span.querySelector("button[aria-haspopup='menu']") !== null &&
                span.querySelector("[data-apsis-hero-options='true']") === null
              ) {
                record(span, 'data-apsis-hero-preset-wrap')
              }
            }
          }

          const composerBar = seat.querySelector("[data-slot='conversation.composer.bar']")
          if (composerBar) {
            for (const child of Array.from(composerBar.children)) {
              if (
                child.tagName === 'DIV' &&
                Array.from(child.children).some((c) => c.hasAttribute('data-composer-card'))
              ) {
                record(child, 'data-apsis-hero-card-wrap')
              }
            }
          }
        }

        // Sync chat-mode flag for placeholder override & workspace chip hiding
        const optionsEl = frameEl.querySelector("[data-apsis-hero-options='true']")
        const optionsMode = optionsEl?.getAttribute('data-mode')
        const effectiveMode = optionsMode ?? frameEl.getAttribute('data-apsis-hero-mode')
        if (effectiveMode === 'chat') {
          record(frameEl, 'data-apsis-hero-chat-mode')
        }

        clearStale(nextMarks)
      }

      syncHeroDom()

      let observer: MutationObserver | null = null
      if (typeof MutationObserver !== 'undefined') {
        observer = new MutationObserver(() => {
          syncHeroDom()
        })
        observer.observe(frameEl, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-mode', 'data-apsis-hero-mode'],
        })
      }

      return () => {
        observer?.disconnect()
        clearAll()
      }
    }, [hero, activeMode])

    return (
      <div
        ref={heroFrameRef}
        className={css.heroFrameHoc}
        data-apsis-hero-frame="true"
        data-hero={hero ? 'true' : 'false'}
        data-apsis-hero-mode={hero ? activeMode : undefined}
        data-apsis-hero-chat-mode={hero && activeMode === 'chat' ? 'true' : undefined}
        data-apsis-chat-placeholder={hero ? chatPlaceholder : undefined}
        style={hero ? heroFrameStyle : undefined}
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
            onActiveModeChange={setWelcomeMode}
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
 * DSH `conversation.hero.options` adapter factory combining zero-shift mode switching
 * (`对话 | 任务 | 创造 | 自定义 ▾`) with Batch 1's memory switching gate
 * (`useSessionMemoryController` + `记忆 [ 开启 | 只读 | 关闭 ]`).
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

    const customPresets = useMemo(
      () => (agentsSnapshot?.availablePresets ?? []).filter(p => p.modeKind === 'custom' && !p.broken),
      [agentsSnapshot],
    )

    const submitModeSelection = useCallback(
      async (modeOrPresetId: string) => {
        const setter = deps.getClients().agentProfile?.selectSessionMode
        if (!sessionId || agentView.locked || modePending || typeof setter !== 'function') return
        setModePending(true)
        try {
          await setter(sessionId, modeOrPresetId)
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
          <WindowSillModeControl
            modeKind={currentMode}
            activePresetId={agentView.presetId}
            customPresets={customPresets}
            disabled={modePending}
            onSelectMode={submitModeSelection}
            onSelectCustomPreset={submitModeSelection}
            t={t}
          />
        )}

        <ApsisHeroMemoryQuickRow
          memory={memoryController.memory}
          pending={memoryController.pending}
          errorMessage={memoryController.errorMessage}
          onDismissError={memoryController.clearError}
          onSelectMode={hasMemorySetter ? memoryController.selectMode : undefined}
          t={t}
          className={css.homeMemoryRow}
        />
      </div>
    )
  }

  return function ApsisWindowSillHeroOptionsSlot(props: SessionSlotRuntimeProps): ReactNode {
    const hookKey = `${Number(Boolean(props.sessionId))}:${Number(typeof props.useSession === 'function')}:${Number(typeof props.useProjection === 'function')}`
    return <ApsisWindowSillHeroOptionsInner key={hookKey} {...props} />
  }
}
