import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react'
import { isInternalBackgroundTask } from '../chat/background-task-policy.js'
import {
  ApsisConnectionBanner,
  type HostConnectionHandleLike,
} from '../chat/ApsisConnectionBanner.js'
import {
  classifyApsisPresetModeKind,
  clearBtwStateForParent,
  createApsisStoreHooks,
  getLoungeArchiveBridgeSnapshot,
  isLoungeRoomArchived,
  loungeArchiveBridgeStore,
  normalizeApsisSessionId,
  publishLoungeArchiveBridge,
  readApsisClients,
  readApsisTopicStatus,
  resetLoungeArchiveBridge,
  resolveSessionAgentView,
  subscribeLoungeArchiveBridge,
  useApsisTopicStatus,
  type ApsisAgentProfileSnapshotLike,
  type ApsisBtwSnapshotLike,
  type ApsisDeleteSessionPreviewLike,
  type ApsisDeleteSessionResultLike,
  type ApsisGroupChatSnapshotLike,
  type ApsisLoungeArchiveBridgeSnapshot,
  type ApsisMemorySnapshotLike,
  type ApsisServiceLookupLike,
  type ApsisTriggersSnapshotLike,
} from '../chat/apsis-stores.js'
import {
  ATLAS_LOUNGE_SYSTEM_ID,
  atlasWindowGeometryToZoomRect,
  loadAtlasPreferences,
  resolveTargetAtlasWindowGeometry,
  type AtlasFocusTransitionHint,
  type AtlasMinimizeBridge,
  type AtlasNavigationCommand,
  type AtlasSpatialTransitionState,
  type AtlasWindowsLayoutState,
  type AtlasWorkspaceDescriptor,
  type AtlasZoomRect,
  type MinimizeToAtlasRequest,
} from '../atlas/index.js'
import type { ShellTranslate } from '../i18n.js'
import { useEffectiveMotionLevel } from '../motion/index.js'
import {
  ApsisLeftRail,
  ApsisPartnerDeleteModal,
  ApsisSessionDeleteModal,
  ApsisSessionDrawer,
  ApsisSessionRenameModal,
  ApsisWorkspaceDeleteModal,
  ApsisWorkshopPageHeader,
  buildCharacterNavItems,
  collectPartnerOwnedSessions,
  collectWorkspaceOwnedSessions,
  countUncertainWorkspaceSessions,
  extractArchivedMessagesFromRecords,
  extractWorkspaceLabel,
  getSharedApsisDraftStore,
  isWorkshopHostPanel,
  normalizeWorkshopPanelId,
  resolveDefaultWorkshopPanelId,
  resolveExplicitSessionAgentId,
  resolveSessionAgentId,
  useWorkshopPanels,
  type ApsisDraftStore,
  type ArchivedSessionHistoryPage,
  type LeftRailActiveId,
  type NavigationCharacterItem,
  type NavigationSessionItem,
  type PartnerActionHandlers,
  type PartnerDeleteRequestOptions,
  type PartnerDeleteTarget,
  type SessionDeleteModalState,
  type SessionDrawerScope,
  type SessionHeaderActionHandlers,
  type WorkspaceActionHandlers,
  type WorkspaceDeleteRequestOptions,
  type WorkspaceDeleteTarget,
  type WorkshopSlotsRegistryLike,
} from '../navigation/index.js'
import { isSharedGroupSessionId } from '../navigation/session-model.js'
import { isLoungePanelId } from '../lounge/lounge-rightbar-bridge.js'
import { clearStagedLoungeAttachments } from '../lounge/components/LoungeComposer.js'
import { markLoungeRoomDraftDeleted } from '../lounge/components/LoungeShared.js'
import type { LoungeAdapter } from '../lounge/types.js'
import {
  ApsisAmbientAura,
  ApsisEdgeOutline,
  attachLongCodeFoldManager,
  createInkFadeController,
  type AmbientAuraState,
  type EdgeOutlineTurnItem,
  type InkFadeController,
} from '../prism/index.js'
import { clearRegisteredArtifactSessions } from '../artifacts/register-artifacts.js'
import { isChatStreamCodeBlock } from '../prism/long-code-fold.js'
import type { ApsisOnboardingController } from '../onboarding/onboarding-store.js'
import {
  resolveShellGeometry,
  type ApsisLayoutStore,
  type HostObservable,
  type ShellPosture,
} from './layout-store.js'
import {
  peekShouldRedirectStartupToHome,
  shouldRedirectStartupToHome,
  type ApsisAppearanceStore,
} from '../settings/index.js'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

export {
  getLoungeArchiveBridgeSnapshot,
  isLoungeRoomArchived,
  loungeArchiveBridgeStore,
  publishLoungeArchiveBridge,
  resetLoungeArchiveBridge,
  subscribeLoungeArchiveBridge,
  type ApsisLoungeArchiveBridgeSnapshot,
}

/**
 * Resolves the canonical raw session ID currently stored in host `sessionsState.byId`
 * (or existing `archivedSessionIds`) for an archive write so `s_`-prefixed host records
 * match Lounge bare IDs (and vice versa).
 */
export function resolveHostSessionIdForArchive(
  sessionId: string,
  sessionsById?: Readonly<Record<string, { readonly id?: string } | undefined>> | null,
  archivedSessionIds?: readonly string[] | null,
): string {
  const trimmed = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!trimmed) return ''
  const norm = normalizeApsisSessionId(trimmed)

  if (sessionsById) {
    const exact = sessionsById[trimmed]
    if (exact?.id?.trim()) return exact.id.trim()
    if (Object.prototype.hasOwnProperty.call(sessionsById, trimmed)) return trimmed
    if (norm) {
      const prefixedKey = `s_${norm}`
      if (sessionsById[prefixedKey]?.id?.trim()) return sessionsById[prefixedKey]!.id!.trim()
      if (Object.prototype.hasOwnProperty.call(sessionsById, prefixedKey)) return prefixedKey
      if (sessionsById[norm]?.id?.trim()) return sessionsById[norm]!.id!.trim()
      if (Object.prototype.hasOwnProperty.call(sessionsById, norm)) return norm
      for (const [key, entry] of Object.entries(sessionsById)) {
        const candidate = entry?.id?.trim() || key.trim()
        if (candidate && normalizeApsisSessionId(candidate) === norm) {
          return candidate
        }
      }
    }
  }

  if (Array.isArray(archivedSessionIds)) {
    for (const raw of archivedSessionIds) {
      if (raw === trimmed) return raw
    }
    if (norm) {
      for (const raw of archivedSessionIds) {
        if (typeof raw === 'string' && normalizeApsisSessionId(raw) === norm) {
          return raw
        }
      }
    }
  }

  return trimmed
}

/**
 * Resolves all raw archived session IDs currently persisted by host `workspacesState.archivedSessionIds`
 * matching `sessionId` (defending against `s_` prefix mismatch) so `unarchiveSession` always removes
 * the actual stored entry rather than silently succeeding on a mismatched ID.
 */
export function resolveHostArchivedSessionIdsForUnarchive(
  sessionId: string,
  archivedSessionIds?: readonly string[] | null,
  sessionsById?: Readonly<Record<string, { readonly id?: string } | undefined>> | null,
): readonly string[] {
  const trimmed = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!trimmed) return []
  const norm = normalizeApsisSessionId(trimmed)
  const matched: string[] = []
  const seen = new Set<string>()

  if (Array.isArray(archivedSessionIds)) {
    for (const raw of archivedSessionIds) {
      if (typeof raw !== 'string') continue
      if (raw === trimmed || (norm && normalizeApsisSessionId(raw) === norm)) {
        if (!seen.has(raw)) {
          seen.add(raw)
          matched.push(raw)
        }
      }
    }
  }

  if (matched.length > 0) return matched
  const fallback = resolveHostSessionIdForArchive(trimmed, sessionsById, null)
  return fallback ? [fallback] : [trimmed]
}
const HOME_TRANSITION_TIMEOUT_MS = 1800
const NATIVE_SESSION_IN_USE_RE =
  /session\/writer-held|\bdsh\s+web\b|正在运行的\s*DSH|running\s+DSH/i

/**
 * UX-3 approval card keyboard ergonomics bridge (P2-06):
 * - Auto-focuses `[data-approval-scroll]` once per live `requestKey` ONLY when focus is neutral
 *   (body/documentElement/composer) and no modal dialog is open, so Enter/Esc shortcuts work
 *   immediately without ever stealing keyboard consent from unrelated controls.
 * - Injects quiet `Esc` / `Enter` `<kbd>` hints, always removing disconnected `<kbd>` elements
 *   before dropping references so detached-then-reattached nodes never leak keycaps on dispose.
 */
export function attachApprovalKeyboardBridge(rootEl: Element): () => void {
  if (typeof document === 'undefined') return () => {}
  const focusedKeys = new Set<string>()
  const injectedKbds = new Set<HTMLElement>()

  const enhanceApprovals = (): void => {
    const cards = rootEl.querySelectorAll<HTMLElement>('[data-approval-key]')
    const liveKeys = new Set<string>()

    for (const card of Array.from(cards)) {
      const key = card.getAttribute('data-approval-key') ?? ''
      if (key) liveKeys.add(key)

      const scrollEl = card.querySelector<HTMLElement>('[data-approval-scroll]')
      if (key && scrollEl && !focusedKeys.has(key)) {
        focusedKeys.add(key)
        const inActiveMain =
          typeof card.closest !== 'function' ||
          rootEl.querySelector('[data-apsis-slot="main"]') === null ||
          card.closest('[data-apsis-slot="main"]') !== null
        const hasOpenModal =
          document.querySelector('[role="dialog"], [role="alertdialog"], [aria-modal="true"]') !==
          null
        const active = document.activeElement
        const activeClosest =
          active && typeof (active as { readonly closest?: unknown }).closest === 'function'
            ? (active as Element).closest('[data-composer-card]')
            : null
        const isNeutralFocus =
          active === null ||
          active === document.body ||
          active === document.documentElement ||
          activeClosest !== null
        if (inActiveMain && !hasOpenModal && isNeutralFocus && !card.contains(active)) {
          try {
            scrollEl.focus({ preventScroll: true })
          } catch {
            // Ignore focus errors in minimal DOM environments
          }
        }
      }

      const actionRow = card.querySelector<HTMLElement>(':scope > div > div:last-child')
      if (!actionRow) continue
      const buttons = actionRow.querySelectorAll<HTMLButtonElement>('button')
      if (buttons.length >= 2) {
        const rejectBtn = buttons[0]!
        const allowBtn = buttons[1]!
        if (!rejectBtn.querySelector('[data-apsis-approval-kbd]')) {
          const kbd = document.createElement('kbd')
          kbd.setAttribute('data-apsis-approval-kbd', 'true')
          kbd.setAttribute('aria-hidden', 'true')
          kbd.textContent = 'Esc'
          rejectBtn.appendChild(kbd)
          injectedKbds.add(kbd)
        }
        if (!allowBtn.querySelector('[data-apsis-approval-kbd]')) {
          const kbd = document.createElement('kbd')
          kbd.setAttribute('data-apsis-approval-kbd', 'true')
          kbd.setAttribute('aria-hidden', 'true')
          kbd.textContent = 'Enter'
          allowBtn.appendChild(kbd)
          injectedKbds.add(kbd)
        }
      }
    }

    // Prune keys for approvals that have unmounted so the set stays lifecycle-scoped.
    for (const prevKey of [...focusedKeys]) {
      if (!liveKeys.has(prevKey)) focusedKeys.delete(prevKey)
    }

    // Always detach disconnected injected `<kbd>` elements from their parent before dropping refs
    // so a detached-then-reattached card can never retain orphaned keycaps after dispose.
    for (const kbd of [...injectedKbds]) {
      if (!kbd.isConnected || !rootEl.contains(kbd)) {
        kbd.remove()
        injectedKbds.delete(kbd)
      }
    }
  }

  enhanceApprovals()
  let observer: MutationObserver | null = null
  let pendingRafId: number | null = null
  let pendingMicrotaskScheduled = false
  let disposed = false

  const nodeMayTouchApproval = (node: Node): boolean => {
    if (node.nodeType !== 1) return false
    const el = node as Element
    if (typeof el.hasAttribute === 'function' && el.hasAttribute('data-approval-key')) return true
    if (typeof el.querySelector === 'function' && el.querySelector('[data-approval-key]') !== null) {
      return true
    }
    return false
  }

  const recordsMayAffectApprovals = (records: readonly MutationRecord[]): boolean => {
    const hadActiveApprovals = focusedKeys.size > 0 || injectedKbds.size > 0
    for (const record of records) {
      const target = record.target
      if (target && target.nodeType === 1) {
        const targetEl = target as Element
        if (
          typeof targetEl.closest === 'function' &&
          targetEl.closest('[data-approval-key]') !== null
        ) {
          return true
        }
      }
      for (const added of Array.from(record.addedNodes)) {
        if (nodeMayTouchApproval(added)) return true
      }
      if (hadActiveApprovals && record.removedNodes.length > 0) {
        for (const removed of Array.from(record.removedNodes)) {
          if (removed.nodeType === 1) return true
        }
      }
    }
    return false
  }

  const scheduleEnhance = (): void => {
    if (disposed || pendingRafId !== null || pendingMicrotaskScheduled) return
    if (typeof requestAnimationFrame === 'function') {
      pendingRafId = requestAnimationFrame(() => {
        pendingRafId = null
        if (!disposed) enhanceApprovals()
      })
    } else {
      pendingMicrotaskScheduled = true
      queueMicrotask(() => {
        pendingMicrotaskScheduled = false
        if (!disposed) enhanceApprovals()
      })
    }
  }

  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver((records) => {
      if (!recordsMayAffectApprovals(records)) return
      scheduleEnhance()
    })
    observer.observe(rootEl, { childList: true, subtree: true })
  }

  return () => {
    disposed = true
    observer?.disconnect()
    if (pendingRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingRafId)
      pendingRafId = null
    }
    for (const kbd of [...injectedKbds]) {
      kbd.remove()
    }
    injectedKbds.clear()
    focusedKeys.clear()
  }
}

/**
 * UX-3 native branding sanitizer (P2-11):
 * Replaces leaked upstream `DSH` / `dsh web` session-in-use copy rendered by native body-portaled
 * `<Toast role="alert">` notices while Apsis UI shell is active (subtree: false, zero chat-flow cost).
 */
export function attachNativeBrandingSanitizer(t: ShellTranslate): () => void {
  if (typeof document === 'undefined' || !document.body) return () => {}
  const replacement = t('chat.error.sessionInUse')

  const sanitizeAlertNode = (el: Element): void => {
    if (el.getAttribute('role') !== 'alert') return
    const text = el.textContent ?? ''
    if (!NATIVE_SESSION_IN_USE_RE.test(text)) return
    const walker =
      typeof document.createTreeWalker === 'function'
        ? document.createTreeWalker(el, 4 /* NodeFilter.SHOW_TEXT */)
        : null
    if (walker) {
      let current = walker.nextNode()
      while (current) {
        if (current.nodeValue && NATIVE_SESSION_IN_USE_RE.test(current.nodeValue)) {
          current.nodeValue = replacement
        }
        current = walker.nextNode()
      }
      return
    }
    // Minimal DOM fallback (e.g. pure-Node FakeDom without TreeWalker)
    const walkChildren = (node: Node): void => {
      for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === 3 && child.nodeValue && NATIVE_SESSION_IN_USE_RE.test(child.nodeValue)) {
          child.nodeValue = replacement
        } else if (child.nodeType === 1) {
          walkChildren(child)
        }
      }
    }
    walkChildren(el)
  }

  const bodyChildren = document.body.children ?? document.body.childNodes ?? []
  for (const child of Array.from(bodyChildren)) {
    if (child && child.nodeType === 1) {
      sanitizeAlertNode(child as Element)
    }
  }

  let observer: MutationObserver | null = null
  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(mutations => {
      for (const m of mutations) {
        for (const added of Array.from(m.addedNodes)) {
          if (added.nodeType === 1) {
            sanitizeAlertNode(added as Element)
          }
        }
      }
    })
    observer.observe(document.body, { childList: true, subtree: false })
  }

  return () => {
    observer?.disconnect()
  }
}

// ---------------------------------------------------------------------------
// Defensive DSH runtime host interfaces (zero hard coupling)
// ---------------------------------------------------------------------------

interface HostSessionSummaryLike {
  readonly id: string
  readonly title?: string
  readonly displayTitle?: string
  readonly cwd?: string
  readonly parentId?: string
  readonly origin?: string
  readonly running?: boolean
  readonly blank?: boolean
  readonly updatedAt?: number
  readonly createdAt?: number
  readonly meta?: { readonly isSeeded?: boolean }
  readonly retainedBy?: Readonly<{ readonly mainView?: number }>
  readonly projectionValues?: Readonly<{ readonly agentPreset?: string | null }>
}

interface HostSessionListStateLike {
  readonly ids?: readonly string[]
  readonly byId?: Readonly<Record<string, HostSessionSummaryLike | undefined>>
  readonly phase?: string
}

interface HostSessionsServiceLike {
  readonly list?: HostObservable<HostSessionListStateLike>
  refresh?(): Promise<void>
  using?<R>(
    sessionId: string,
    options: { readonly source: string },
    fn: (ref: { readonly binding?: { readonly session?: { rename?(title: string): Promise<unknown> } } }) => Promise<R> | R,
  ): Promise<R>
  fork?(options: { readonly sessionId: string; readonly increaseTitle?: boolean }): Promise<
    string | { readonly sessionId?: string } | undefined
  >
}

interface HostRemoteSessionPageResponseLike {
  readonly ok?: boolean
  readonly value?: {
    readonly records?: readonly unknown[]
    readonly hasMore?: boolean
  }
  readonly records?: readonly unknown[]
  readonly hasMore?: boolean
}

interface HostRemoteSessionNamespaceLike {
  page?(request: {
    readonly address: { readonly kind: 'session'; readonly sessionId: string }
    readonly maxMessages?: number
    readonly beforeSeq?: number
  }): Promise<HostRemoteSessionPageResponseLike>
  events?(request: {
    readonly address: { readonly kind: 'session'; readonly sessionId: string }
    readonly maxMessages?: number
    readonly beforeSeq?: number
  }): Promise<HostRemoteSessionPageResponseLike>
}

interface HostRemoteServiceLike {
  readonly session?: HostRemoteSessionNamespaceLike
}

interface HostUiSessionServiceLike {
  readonly pendingInteractions?: HostObservable<ReadonlyMap<string, unknown>>
}

interface HostWorkspaceItemLike {
  readonly workspaceId: string
  readonly path?: string
  readonly title?: string
  readonly sessionIds?: readonly string[]
}

interface HostWorkspaceSnapshotLike {
  readonly items?: readonly HostWorkspaceItemLike[]
  readonly archivedSessionIds?: readonly string[]
  readonly pinnedSessionIds?: readonly string[]
  readonly phase?: string
}

interface HostWorkspacesServiceLike {
  readonly list?: HostObservable<HostWorkspaceSnapshotLike>
  delete?(workspaceId: string): Promise<void>
  archiveSession?(sessionId: string): void | Promise<void>
  unarchiveSession?(sessionId: string): void | Promise<void>
}

interface HostUiWorkspaceServiceLike {
  openSession?(sessionId: string): void | Promise<void>
  openWorkspace?(
    workspaceId: string,
    beforeOpen?: (sessionId: string) => void,
    options?: { readonly agentPreset?: string },
  ): void | Promise<void>
  startSession?(
    workspaceId?: string,
    options?: { readonly agentPreset?: string },
  ): void | Promise<unknown>
  pinSession?(sessionId: string): void | Promise<void>
  unpinSession?(sessionId: string): void | Promise<void>
  forkSession?(sessionId: string): void | Promise<void>
  archiveSession?(sessionId: string): void | Promise<void>
  unarchiveSession?(sessionId: string): void | Promise<void>
}

interface HostLayoutBridgeLike {
  selectPanel(panelId: string | null): void
}

export interface SpatialShellContextLike extends ApsisServiceLookupLike {
  readonly slots?: WorkshopSlotsRegistryLike
  readonly locale?: {
    subscribe?(listener: () => void): () => void
  }
}

const NOOP_SUBSCRIBE = (_listener: () => void): (() => void) => () => {}

const BLANK_SESSION_BIND_TIMEOUT_MS = 1800
const ASSISTANT_PROSE_SELECTOR = '[data-chat-flow-kind="assistant-step"]:not([data-chat-group-part="reasoning"])'
const INK_EXCLUDED_ANCESTOR_SELECTOR =
  'pre, code, script, style, svg, [data-tool], [data-turn-tail], [data-composer-card], button'
const PENDING_INTERACTION_DOM_SELECTOR =
  '[data-conversation-composer-overlay], [data-pending-interaction]'

function useOptionalObservable<T>(obs: HostObservable<T> | undefined): T | undefined {
  const subscribe = useCallback(
    (listener: () => void) => (obs ? obs.subscribe(listener) : NOOP_SUBSCRIBE(listener)),
    [obs],
  )
  const getSnapshot = useCallback(() => (obs ? obs.getSnapshot() : undefined), [obs])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function resolveHostService<T>(ctx: SpatialShellContextLike | undefined, name: string): T | undefined {
  if (!ctx || typeof ctx.get !== 'function') return undefined
  try {
    return ctx.get(name) as T | undefined
  } catch {
    return undefined
  }
}

/**
 * Resolves DSH's `remote.session` namespace dynamically: in DSH 0.2.2-rc.3 gateway, every Remote
 * namespace is registered as a dotted Cordis service (`ctx.get('remote.session')`), whereas mock/test
 * harnesses may expose `ctx.get('remote')?.session`. Guard property access against Cordis 4 uninjected throws.
 */
function resolveRemoteSessionNamespace(
  ctx: SpatialShellContextLike | undefined,
): HostRemoteSessionNamespaceLike | undefined {
  const direct = resolveHostService<HostRemoteSessionNamespaceLike>(ctx, 'remote.session')
  if (direct && (typeof direct.page === 'function' || typeof direct.events === 'function')) {
    return direct
  }
  const remoteSvc = resolveHostService<HostRemoteServiceLike>(ctx, 'remote')
  if (remoteSvc) {
    try {
      const sub = remoteSvc.session
      if (sub && (typeof sub.page === 'function' || typeof sub.events === 'function')) {
        return sub
      }
    } catch {
      // Cordis 4 throws on uninjected remote.<subservice> proxy access.
    }
  }
  return undefined
}

function escapeCssAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value)
  }
  return value.replace(/["\\]/g, '\\$&')
}

function extractSessionIdFromStartResult(result: unknown): string | undefined {
  if (typeof result === 'string') {
    const trimmed = result.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (result && typeof result === 'object') {
    const rec = result as Record<string, unknown>
    for (const key of ['sessionId', 'id']) {
      if (typeof rec[key] === 'string' && (rec[key] as string).trim().length > 0) {
        return (rec[key] as string).trim()
      }
    }
  }
  return undefined
}

function findMainBlankSessionId(state: HostSessionListStateLike | undefined): string | undefined {
  const byId = state?.byId
  if (!byId) return undefined
  const active = Object.values(byId).find(
    session => session !== undefined && (session.retainedBy?.mainView ?? 0) > 0 && Boolean(session.blank),
  )
  return active?.id?.trim() || undefined
}

// ---------------------------------------------------------------------------
// Exported pure / DOM helpers (M16 edge outline, Low 1 live ink-fade, Low 2 aura)
// ---------------------------------------------------------------------------

/**
 * Scans rendered user turns from the live chat DOM, prioritizing DSH's real
 * `data-chat-turn` and `data-chat-anchor-key` attributes with Showcase fallback
 * (`data-turn` / `data-turn-anchor`).
 */
export function collectTurnOutlineFromDom(root: ParentNode | null): readonly EdgeOutlineTurnItem[] {
  if (!root || typeof root.querySelectorAll !== 'function') return []
  const userNodes = Array.from(
    root.querySelectorAll<HTMLElement>('[data-chat-flow-kind="user"]'),
  ).filter(node => node.getAttribute('data-apsis-superseded-turn') !== 'true')
  if (userNodes.length === 0) return []
  return userNodes.map((node, index) => {
    const turnAttr = node.getAttribute('data-chat-turn') ?? node.getAttribute('data-turn')
    const parsedTurn = turnAttr ? Number.parseInt(turnAttr, 10) : Number.NaN
    const turn = Number.isFinite(parsedTurn) && parsedTurn > 0 ? parsedTurn : index + 1
    const bubble = node.querySelector('[data-message-bubble]') ?? node
    const rawText = (bubble.textContent ?? '').replace(/\s+/g, ' ').trim()
    const rawAnchor =
      node.getAttribute('data-chat-anchor-key') ??
      node.getAttribute('data-turn-anchor') ??
      (node.id || null)
    const anchorKey = rawAnchor && rawAnchor.trim().length > 0 ? rawAnchor.trim() : undefined
    return {
      turn,
      ...(anchorKey ? { anchorKey } : {}),
      prompt: rawText,
    }
  })
}

/**
 * Resolves the exact user-turn DOM element matching an outline item, aligning strictly
 * with DSH's `data-chat-anchor-key` / `data-chat-turn` (plus Showcase `data-turn-anchor` /
 * `data-turn` fallbacks) and NEVER falling back to assistant answer tails (`[data-turn-tail]`).
 */
export function resolveTurnElementFromDom(
  root: ParentNode | null | undefined,
  item: EdgeOutlineTurnItem,
): HTMLElement | null {
  if (!root || typeof root.querySelector !== 'function') return null

  const isEligible = (el: HTMLElement | null): el is HTMLElement =>
    el !== null &&
    !el.hasAttribute('data-turn-tail') &&
    el.getAttribute('data-chat-flow-kind') !== 'turn-tail' &&
    el.getAttribute('data-apsis-superseded-turn') !== 'true'

  const findFirst = (selector: string): HTMLElement | null => {
    if (typeof root.querySelectorAll === 'function') {
      const matches = root.querySelectorAll<HTMLElement>(selector)
      for (let i = 0; i < matches.length; i += 1) {
        const candidate = matches[i] ?? null
        if (isEligible(candidate)) return candidate
      }
      return null
    }
    const match = root.querySelector<HTMLElement>(selector)
    return isEligible(match) ? match : null
  }

  if (item.anchorKey) {
    const escaped = escapeCssAttrValue(item.anchorKey)
    const byKey =
      findFirst(`[data-chat-flow-kind="user"][data-chat-anchor-key="${escaped}"]`) ??
      findFirst(`[data-chat-anchor-key="${escaped}"]`) ??
      findFirst(`[data-chat-flow-kind="user"][data-turn-anchor="${escaped}"]`) ??
      findFirst(`[data-turn-anchor="${escaped}"]`) ??
      findFirst(`[data-anchor-key="${escaped}"]`)
    if (byKey) return byKey
  }

  return (
    findFirst(`[data-chat-flow-kind="user"][data-chat-turn="${item.turn}"]`) ??
    findFirst(`[data-chat-flow-kind="user"][data-turn="${item.turn}"]`) ??
    findFirst(`[data-chat-turn="${item.turn}"]`) ??
    findFirst(`[data-turn="${item.turn}"]`)
  )
}

/**
 * Locates the active session's current title element inside DSH's `ConversationSessionHeader`
 * (`header[data-window-drag] nav`) while strictly ignoring ancestor breadcrumb buttons and
 * subagent lineage widgets (`W-20`).
 */
export function findRenamableHeaderTitleElement(root: ParentNode | null | undefined): HTMLElement | null {
  if (!root || typeof root.querySelector !== 'function') return null
  const nav =
    root.querySelector<HTMLElement>("[data-slot='main.conversation'] header[data-window-drag] nav") ??
    root.querySelector<HTMLElement>('header[data-window-drag] nav')
  if (!nav) return null

  const navChildren = Array.from(nav.children)
  let lastSpan: HTMLElement | null = null
  for (let i = navChildren.length - 1; i >= 0; i -= 1) {
    const child = navChildren[i]
    if (child && child.tagName.toUpperCase() === 'SPAN') {
      lastSpan = child as HTMLElement
      break
    }
  }
  if (!lastSpan) return null
  if (typeof lastSpan.querySelector === 'function' && lastSpan.querySelector('button') !== null) {
    return null
  }

  const innerChildren = Array.from(lastSpan.children)
  const titleCandidates: HTMLElement[] = []
  let hasNonSlotElementChild = false
  for (const child of innerChildren) {
    if (child.hasAttribute('data-slot')) continue
    hasNonSlotElementChild = true
    if (child.tagName.toUpperCase() !== 'SPAN') continue
    const text = (child.textContent ?? '').trim()
    if (text.length > 0 && text !== '/') {
      titleCandidates.push(child as HTMLElement)
    }
  }
  if (titleCandidates.length > 0) {
    return titleCandidates[titleCandidates.length - 1] ?? null
  }
  if (!hasNonSlotElementChild) {
    const ownText = (lastSpan.textContent ?? '').trim()
    if (ownText.length > 0 && ownText !== '/') {
      return lastSpan
    }
  }
  return null
}

function isAssistantProseTextNode(node: Node): node is Text {
  if (node.nodeType !== 3) return false
  const parentEl = node.parentElement
  if (!parentEl || typeof parentEl.closest !== 'function') return false
  if (parentEl.closest(ASSISTANT_PROSE_SELECTOR) === null) return false
  if (parentEl.closest(INK_EXCLUDED_ANCESTOR_SELECTOR) !== null) return false
  return true
}

function collectTextNodes(root: Node, out: Text[]): void {
  if (root.nodeType === 3) {
    out.push(root as Text)
    return
  }
  const children = root.childNodes
  if (!children) return
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]
    if (child) collectTextNodes(child, out)
  }
}

/**
 * Attaches a live streaming ink-fade observer scoped strictly to newly streamed assistant
 * prose text nodes (ignoring pre-existing history, user messages, code blocks, tools, and
 * composer inputs). Disposing cancels all highlights and timers for 0fps idle / zero residue.
 */
export function attachLiveInkFadeBridge(
  root: Element,
  options?: {
    readonly controller?: InkFadeController
    readonly reducedMotion?: boolean
  },
): () => void {
  const ownsController = options?.controller === undefined
  const controller =
    options?.controller ?? createInkFadeController({ reducedMotion: options?.reducedMotion })

  if (!controller.isEnabled() || typeof MutationObserver === 'undefined') {
    return () => {
      controller.endStream()
      if (ownsController) controller.dispose()
    }
  }

  const seenLengths = new WeakMap<Text, number>()
  const existingTexts: Text[] = []
  collectTextNodes(root, existingTexts)
  for (const textNode of existingTexts) {
    const len = typeof textNode.data === 'string' ? textNode.data.length : 0
    seenLengths.set(textNode, len)
  }

  const processTextNode = (textNode: Text): void => {
    if (!isAssistantProseTextNode(textNode)) return
    const currentLen = typeof textNode.data === 'string' ? textNode.data.length : 0
    const prevLen = seenLengths.get(textNode) ?? 0
    seenLengths.set(textNode, currentLen)
    if (currentLen > prevLen) {
      controller.registerSpan(textNode, prevLen, currentLen)
    }
  }

  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'characterData' && record.target.nodeType === 3) {
        processTextNode(record.target as Text)
      } else if (record.type === 'childList') {
        for (const added of Array.from(record.addedNodes)) {
          if (added.nodeType === 3) {
            processTextNode(added as Text)
          } else if (added.nodeType === 1) {
            const texts: Text[] = []
            collectTextNodes(added, texts)
            for (const textNode of texts) {
              processTextNode(textNode)
            }
          }
        }
      }
    }
  })

  observer.observe(root, {
    subtree: true,
    childList: true,
    characterData: true,
  })

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    observer.disconnect()
    controller.endStream()
    if (ownsController) {
      controller.dispose()
    }
  }
}

/**
 * Checks whether the active session currently has an unanswered host pending interaction
 * (defending against `^s_` session ID prefix variance).
 */
export function hasSessionPendingInteraction(
  pendingMap: ReadonlyMap<string, unknown> | undefined | null,
  sessionId: string | undefined | null,
): boolean {
  if (!pendingMap || pendingMap.size === 0) return false
  const raw = sessionId?.trim()
  if (!raw) return false
  if (pendingMap.has(raw)) return true
  const norm = normalizeApsisSessionId(raw)
  if (!norm) return false
  if (pendingMap.has(norm)) return true
  for (const key of pendingMap.keys()) {
    if (normalizeApsisSessionId(key) === norm) return true
  }
  return false
}

/**
 * Resolves bottom tri-state ambient aura priority (`danger > warn > done > idle`).
 */
export function resolveAmbientAuraState(input: {
  readonly hasError: boolean
  readonly hasPendingInteraction: boolean
  readonly doneFlashActive: boolean
}): AmbientAuraState {
  if (input.hasError) return 'danger'
  if (input.hasPendingInteraction) return 'warn'
  if (input.doneFlashActive) return 'done'
  return 'idle'
}

export interface UseSpatialShellBridgeOptions {
  readonly ctx: SpatialShellContextLike | undefined
  readonly layoutStore: ApsisLayoutStore
  readonly layout: HostLayoutBridgeLike
  readonly activePanelId: string | null
  readonly posture: ShellPosture
  readonly drawerPinned: boolean
  /** Optional explicit effective in-flow pin flag (auto-derived from `layoutStore` when omitted). */
  readonly drawerPinnedInFlow?: boolean
  readonly floatingDrawerOpen: boolean
  readonly drawerSearchFocusSeq?: number
  readonly shellRef: RefObject<HTMLDivElement | null>
  readonly hasSlotError: boolean
  readonly appearanceStore?: ApsisAppearanceStore
  /** Optional Lounge room deep-link handler invoked when a shared group session is clicked. */
  readonly onOpenLoungeRoom?: (sessionId: string) => void | Promise<void>
  /** Optional Lounge create-room handler invoked when clicking `+` in the Lounge drawer scope. */
  readonly onOpenLoungeCreate?: () => void
  /** Currently active Lounge room sessionId for highlighting inside the unified left session drawer. */
  readonly activeLoungeRoomId?: string | null
  /** Live Lounge adapter for cold-room rename/archive/select coordination (P1-03 & P1-04). */
  readonly loungeAdapter?: LoungeAdapter
  /** Optional minimize-to-Atlas bridge shared with single-chat and Lounge fullscreen headers. */
  readonly atlasMinimizeBridge?: AtlasMinimizeBridge
  /** Optional native icon renderer backed by DSH's `sidebar.panel.icon` factory slot for Workshop panels. */
  readonly renderWorkshopPanelIcon?: (
    panelId: string,
    active: boolean,
    size?: number,
    fallback?: ReactNode,
  ) => ReactNode
  /** Shared persistent draft store (`W-10`) powering session drawer pencil indicators & delete cleanup. */
  readonly draftStore?: ApsisDraftStore
  /** Zero-model onboarding controller powering the collapsible left-rail setup badge (UX-1). */
  readonly onboardingController?: ApsisOnboardingController
  readonly t: ShellTranslate
}

/**
 * Resolves Atlas top inset (CSS px) under Electron frameless titlebar mode (`--apsis-titlebar-h`),
 * aligned 1:1 with `ApsisStarAtlas3D.getViewportBounds()` so shrink FLIP lands without vertical snap.
 */
export function readAtlasTopInsetPx(targetEl: Element | null | undefined): number {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return 0
  }
  const target = targetEl ?? (typeof document !== 'undefined' ? document.documentElement : null)
  if (!target) return 0
  try {
    const style = window.getComputedStyle(target)
    const rawTitlebar = Number.parseFloat(style.getPropertyValue('--apsis-titlebar-h'))
    if (Number.isFinite(rawTitlebar) && rawTitlebar > 0) {
      const rawHudTop = Number.parseFloat(style.getPropertyValue('--apsis-atlas-hud-top'))
      const rawBaseGap = Number.parseFloat(style.getPropertyValue('--apsis-space-4'))
      const baseGap = Number.isFinite(rawBaseGap) && rawBaseGap >= 0 ? rawBaseGap : 16
      return Number.isFinite(rawHudTop) && rawHudTop > baseGap
        ? Math.round(rawHudTop - baseGap)
        : Math.round(rawTitlebar)
    }
  } catch {
    return 0
  }
  return 0
}

/**
 * Aligns Atlas left inset (CSS px) strictly with `--apsis-atlas-hud-left` (`80px`) and
 * `--apsis-atlas-hud-left-pinned` (`364px`).
 */
export function resolveAtlasLeftInsetPx(drawerPinnedInFlow: boolean): number {
  return drawerPinnedInFlow ? 364 : 80
}

/**
 * Computes authoritative Group Chat catalog readiness for Star Atlas:
 * requires `groupChatSnapshot !== null && groupChatSnapshot.indexReady === true && groupChatSnapshot.persistenceConnected !== false`
 * whenever a group-chat client is present (matching `lounge/adapters.ts` `roomsAuthoritative`) so
 * cold startup persistence indexing or transient persistence disconnects never prematurely prune
 * persisted Lounge floating windows.
 */
export function resolveAtlasGroupChatReady(
  hasGroupChatClient: boolean,
  groupChatSnapshot: ApsisGroupChatSnapshotLike | null | undefined,
): boolean {
  return !hasGroupChatClient
    ? true
    : groupChatSnapshot !== null &&
        groupChatSnapshot !== undefined &&
        groupChatSnapshot.indexReady === true &&
        groupChatSnapshot.persistenceConnected !== false
}

export interface SpatialAtlasCatalogReadiness {
  readonly sessionsReady: boolean
  readonly workspacesReady: boolean
  readonly groupChatReady: boolean
}

export interface SpatialAtlasBridgeData {
  readonly sessions: readonly NavigationSessionItem[]
  readonly characters: readonly NavigationCharacterItem[]
  readonly workspaces: readonly AtlasWorkspaceDescriptor[]
  readonly archivedSessionIds: ReadonlySet<string>
  readonly catalogReady: SpatialAtlasCatalogReadiness
  readonly agentsSnapshot: ApsisAgentProfileSnapshotLike | null
  readonly memorySnapshot: ApsisMemorySnapshotLike | null
  readonly groupChatSnapshot: ApsisGroupChatSnapshotLike | null
  readonly triggersSnapshot: ApsisTriggersSnapshotLike | null
  readonly btwSnapshot: ApsisBtwSnapshotLike | null
  readonly hostSessionRunningById: ReadonlyMap<string, boolean>
  readonly hoveredDrawerSessionId: string | null
  readonly navigationCommand: AtlasNavigationCommand | null
  readonly onOpenSessionFocus: (
    sessionId: string,
    isGroup: boolean,
    hint?: AtlasFocusTransitionHint,
  ) => void
  readonly onBeginExpandTransition: (
    sessionId: string,
    isGroup: boolean,
    hint?: AtlasFocusTransitionHint,
  ) => void
  readonly onMinimizeToAtlas: (req: MinimizeToAtlasRequest) => void
  readonly onArchiveSession: (sessionId: string) => Promise<void>
  readonly onArchiveWorkspaceSessions: (workspaceId: string) => Promise<{
    readonly archivedCount: number
    readonly skippedRunningCount: number
    readonly failedCount?: number
    readonly notReady?: boolean
    readonly archivedSessionIds: readonly string[]
  }>
  readonly onRequestDeleteWorkspace: (
    workspaceId: string,
    options?: WorkspaceDeleteRequestOptions,
  ) => void
  readonly onArchivePartnerSessions: (agentId: string) => Promise<{
    readonly archivedCount: number
    readonly skippedRunningCount: number
    readonly failedCount?: number
    readonly notReady?: boolean
    readonly archivedSessionIds: readonly string[]
  }>
  readonly onArchiveLoungeRooms: () => Promise<{
    readonly archivedCount: number
    readonly skippedRunningCount: number
    readonly failedCount?: number
    readonly notReady?: boolean
    readonly archivedSessionIds: readonly string[]
  }>
  readonly onRequestDeletePartner: (
    agentId: string,
    options?: PartnerDeleteRequestOptions,
  ) => void
  readonly onUnarchiveSession: (sessionId: string) => Promise<void>
  readonly onRestoreAndOpenSession: (sessionId: string) => Promise<void>
  readonly loadArchivedHistory: (
    sessionId: string,
    options?: { readonly beforeSeq?: number },
  ) => Promise<ArchivedSessionHistoryPage>
  readonly previewDeleteSession: (
    sessionId: string,
    agentId?: string,
  ) => Promise<ApsisDeleteSessionPreviewLike>
  readonly deleteSession: (
    sessionId: string,
    options?: {
      readonly agentId?: string
      readonly forbidLive?: boolean
      readonly activeSessionId?: string
    },
  ) => Promise<ApsisDeleteSessionResultLike | void>
  /** Permanent delete callback for UX-5 Lounge multi-partner rooms (`handleDeleteLoungeRoom`). */
  readonly deleteLoungeRoom: (sessionId: string) => Promise<void>
  /**
   * Registers a synchronous live Atlas floating-window layout reader so shrink FLIP resolves
   * the exact latest window geometry without waiting on `saveAtlasPreferences`'s 200ms debounce.
   */
  readonly registerLiveWindowsLayoutGetter: (
    getter: (() => AtlasWindowsLayoutState | null) | null,
  ) => void
}

export interface SpatialShellBridgeResult {
  readonly railContent: ReactNode
  readonly sessionDrawerContent: ReactNode
  readonly sessionActionModalsContent: ReactNode
  readonly sessionActionHandlers: SessionHeaderActionHandlers
  readonly workspaceActionHandlers: WorkspaceActionHandlers
  readonly partnerActionHandlers: PartnerActionHandlers
  /** Universal `.pageShell` top switcher & close chrome for host/extension full-page panels (`W-26`). */
  readonly pageChromeHeader: ReactNode
  readonly bottomAuraContent: ReactNode
  readonly edgeOutlineContent: ReactNode
  readonly activeSessionId: string | null
  readonly activeSessionBlank: boolean
  readonly getNavigationSessions: () => readonly NavigationSessionItem[]
  readonly navigationSessionsStore: HostObservable<readonly NavigationSessionItem[]>
  /** Opens a specific Lounge room (delegating to `onOpenLoungeRoom` when provided, else selecting `'apsis-lounge'`). */
  readonly openLoungeRoom: (sessionId: string) => void
  /** Live Star Atlas 3D data & bidirectional navigation bridge. */
  readonly atlasBridge: SpatialAtlasBridgeData
  /** Reactive Lounge archive snapshot & archive/unarchive callbacks synchronized with Star Atlas. */
  readonly loungeArchiveBridge: ApsisLoungeArchiveBridgeSnapshot
  /** Active bidirectional FLIP spatial zoom transition between Star Atlas and Focus/Lounge. */
  readonly atlasTransition: AtlasSpatialTransitionState | null
  readonly clearAtlasTransition: (seq: number) => void
}

/**
 * Connects live DSH host services (`sessions`, `uiSession`, `workspaces`, `uiWorkspace`) and optional
 * Apsis clients (`agentProfile`, `memory`, `coreInfra`) to v0.3 spatial rail, fit-content/pinnable
 * session drawer, long code block folding, streaming ink fade, edge outline, and bottom ambient aura.
 */
export function useSpatialShellBridge({
  ctx,
  layoutStore,
  layout,
  activePanelId: rawActivePanelId,
  posture,
  drawerPinned,
  drawerPinnedInFlow: providedDrawerPinnedInFlow,
  floatingDrawerOpen,
  drawerSearchFocusSeq = 0,
  shellRef,
  hasSlotError,
  appearanceStore,
  onOpenLoungeRoom,
  onOpenLoungeCreate,
  activeLoungeRoomId = null,
  loungeAdapter,
  atlasMinimizeBridge,
  renderWorkshopPanelIcon,
  draftStore,
  onboardingController,
  t,
}: UseSpatialShellBridgeOptions): SpatialShellBridgeResult {
  const activePanelId = normalizeWorkshopPanelId(rawActivePanelId)
  const getClients = useCallback(() => readApsisClients(ctx), [ctx])
  const apsisHooks = useMemo(() => createApsisStoreHooks(getClients), [getClients])

  const agentsSnapshot = apsisHooks.useAgents()
  const memorySnapshot = apsisHooks.useMemory()
  const coreInfraSnapshot = apsisHooks.useCoreInfra()
  const groupChatSnapshot = apsisHooks.useGroupChat ? apsisHooks.useGroupChat() : null
  const coreInfraClient = getClients().coreInfra
  const btwTopicStatus = useApsisTopicStatus(coreInfraClient, 'btw')
  const triggersTopicStatus = useApsisTopicStatus(coreInfraClient, 'triggers')
  const btwTopicStatusRef = useRef(btwTopicStatus)
  btwTopicStatusRef.current = btwTopicStatus
  const triggersTopicStatusRef = useRef(triggersTopicStatus)
  triggersTopicStatusRef.current = triggersTopicStatus
  const triggersSnapshot = apsisHooks.useTriggers ? apsisHooks.useTriggers() : null
  const btwSnapshot = apsisHooks.useBtw ? apsisHooks.useBtw() : null
  const effectiveMotionLevel = useEffectiveMotionLevel()

  const liveLayoutState = useOptionalObservable(layoutStore.state) ?? layoutStore.getState()
  const liveGeometry = useMemo(() => resolveShellGeometry(liveLayoutState), [liveLayoutState])
  // Effective in-flow pin state: false whenever viewport shrinks below DRAWER_BREAKPOINT (<768px)
  const effectiveDrawerPinnedInFlow =
    providedDrawerPinnedInFlow ?? (drawerPinned && !liveGeometry.isDrawer)

  const sessionsService = resolveHostService<HostSessionsServiceLike>(ctx, 'sessions')
  const uiSessionService = resolveHostService<HostUiSessionServiceLike>(ctx, 'uiSession')
  const workspacesService = resolveHostService<HostWorkspacesServiceLike>(ctx, 'workspaces')
  const uiWorkspaceService = resolveHostService<HostUiWorkspaceServiceLike>(ctx, 'uiWorkspace')
  // P0-01: Keep refs to Cordis Service proxies (which return new bound Proxies on every ctx.get())
  // so archive/unarchive callbacks keep stable identities across renders and never trigger bridge loops.
  const workspacesServiceRef = useRef(workspacesService)
  workspacesServiceRef.current = workspacesService
  const uiWorkspaceServiceRef = useRef(uiWorkspaceService)
  uiWorkspaceServiceRef.current = uiWorkspaceService
  const loungeAdapterRef = useRef(loungeAdapter)
  loungeAdapterRef.current = loungeAdapter
  const activeLoungeRoomIdRef = useRef(activeLoungeRoomId)
  activeLoungeRoomIdRef.current = activeLoungeRoomId

  const sessionsState = useOptionalObservable(sessionsService?.list)
  const pendingInteractionsMap = useOptionalObservable(uiSessionService?.pendingInteractions)
  const workspacesState = useOptionalObservable(workspacesService?.list)
  const draftSnapshot = useOptionalObservable(draftStore?.state)

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      workspaceDeleteSeqRef.current += 1
      workspaceDeletionInFlightRef.current = false
      partnerDeleteSeqRef.current += 1
      partnerDeletionInFlightRef.current = false
    }
  }, [])

  const sessionsStateRef = useRef(sessionsState)
  sessionsStateRef.current = sessionsState
  const workspacesStateRef = useRef(workspacesState)
  workspacesStateRef.current = workspacesState
  const btwSnapshotRef = useRef(btwSnapshot)
  btwSnapshotRef.current = btwSnapshot
  const groupChatSnapshotRef = useRef(groupChatSnapshot)
  groupChatSnapshotRef.current = groupChatSnapshot
  const memorySnapshotRef = useRef(memorySnapshot)
  memorySnapshotRef.current = memorySnapshot
  const agentsSnapshotRef = useRef(agentsSnapshot)
  agentsSnapshotRef.current = agentsSnapshot
  const triggersSnapshotRef = useRef(triggersSnapshot)
  triggersSnapshotRef.current = triggersSnapshot
  const workspaceDeletionInFlightRef = useRef(false)
  const partnerDeletionInFlightRef = useRef(false)

  const [drawerScope, setDrawerScope] = useState<SessionDrawerScope>('character')
  // Decoupled from `activeRailId`: hovering character B previews B in the drawer ONLY,
  // never mutating `activeRailId` so clicking B reliably switches to B's latest session.
  const [drawerCharacterId, setDrawerCharacterId] = useState<string | null>(null)
  const [hoveredDrawerSessionId, setHoveredDrawerSessionId] = useState<string | null>(null)
  const [atlasNavCommand, setAtlasNavCommand] = useState<AtlasNavigationCommand | null>(null)
  const [atlasTransition, setAtlasTransition] = useState<AtlasSpatialTransitionState | null>(null)
  const atlasNavSeqRef = useRef(0)
  const atlasTransitionSeqRef = useRef(0)

  const clearAtlasTransition = useCallback((seq: number) => {
    setAtlasTransition(prev => (prev && prev.seq === seq ? null : prev))
  }, [])

  const measureShellMainRect = useCallback((): AtlasZoomRect => {
    const shellEl = shellRef.current
    const mainEl = shellEl?.querySelector<HTMLElement>('[data-apsis-slot="main"]') ?? shellEl
    const rect = mainEl?.getBoundingClientRect()
    if (rect && rect.width > 10 && rect.height > 10) {
      return {
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      }
    }
    const vw = typeof window !== 'undefined' ? window.innerWidth || 1360 : 1360
    const vh = typeof window !== 'undefined' ? window.innerHeight || 860 : 860
    return { left: 0, top: 0, width: vw, height: vh }
  }, [shellRef])

  useEffect(() => {
    if (posture !== 'atlas') {
      setHoveredDrawerSessionId(null)
      setAtlasNavCommand(null)
    }
  }, [posture])

  const newSessionSeqRef = useRef(0)
  const pendingBlankCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    return () => {
      newSessionSeqRef.current += 1
      pendingBlankCleanupRef.current?.()
      pendingBlankCleanupRef.current = null
    }
  }, [])

  const navigationSessions = useMemo<readonly NavigationSessionItem[]>(() => {
    const byId = sessionsState?.byId
    if (!byId) return []

    const archivedSet = new Set(
      (workspacesState?.archivedSessionIds ?? []).map(id => normalizeApsisSessionId(id)),
    )
    const pinnedSet = new Set(
      (workspacesState?.pinnedSessionIds ?? []).map(id => normalizeApsisSessionId(id)),
    )

    const wsBySessionId = new Map<
      string,
      { readonly id: string; readonly title: string | null; readonly path: string | null }
    >()
    for (const ws of workspacesState?.items ?? []) {
      const cleanTitle = ws.title?.trim() || null
      const cleanPath = ws.path?.trim() || null
      for (const sid of ws.sessionIds ?? []) {
        wsBySessionId.set(normalizeApsisSessionId(sid), {
          id: ws.workspaceId,
          title: cleanTitle,
          path: cleanPath,
        })
      }
    }

    const groupSessionIds = new Set<string>()
    for (const g of groupChatSnapshot?.groups ?? []) {
      const norm = normalizeApsisSessionId(g?.sessionId)
      if (norm) groupSessionIds.add(norm)
    }
    for (const gid of memorySnapshot?.groupSessionIds ?? []) {
      const norm = normalizeApsisSessionId(gid)
      if (norm) groupSessionIds.add(norm)
    }

    const forkSessionIds = new Set<string>()
    for (const fid of memorySnapshot?.forkSessionIds ?? []) {
      const norm = normalizeApsisSessionId(fid)
      if (norm) forkSessionIds.add(norm)
    }

    const hiddenBtwIds = new Set<string>()
    for (const bid of btwSnapshot?.hiddenSessionIds ?? []) {
      const norm = normalizeApsisSessionId(bid)
      if (norm) hiddenBtwIds.add(norm)
    }

    const unreadTriggerIds = new Set<string>()
    for (const uid of triggersSnapshot?.unreadSessionIds ?? []) {
      const norm = normalizeApsisSessionId(uid)
      if (norm) unreadTriggerIds.add(norm)
    }

    const triggerRuleBySessionId = new Map<string, string>()
    for (const rule of triggersSnapshot?.rules ?? []) {
      const norm = normalizeApsisSessionId(rule?.sessionId)
      if (norm) {
        triggerRuleBySessionId.set(norm, rule.id)
        if (rule.hasUnread) unreadTriggerIds.add(norm)
      }
    }

    const result: NavigationSessionItem[] = []
    for (const session of Object.values(byId)) {
      if (!session || session.origin === 'subagent') continue
      const cleanId = normalizeApsisSessionId(session.id)
      if (!cleanId) continue
      // Hide unpromoted `/btw` side-question child sessions from main left navigation.
      if (hiddenBtwIds.has(cleanId)) continue

      const wsInfo = wsBySessionId.get(cleanId)
      const reason =
        memorySnapshot?.sessionModeReasons?.[session.id] ??
        memorySnapshot?.sessionModeReasons?.[cleanId]
      const isGroupSession = groupSessionIds.has(cleanId) || reason === 'group'
      // Exclude shared Lounge group sessions from single-character session lists so they never
      // leak into the default character's drawer or open in single-chat mode.
      if (isGroupSession) continue

      const resolvedAgent = resolveSessionAgentView({
        sessionId: session.id,
        sessionBlank: session.blank,
        presetProjection: session.projectionValues?.agentPreset ?? null,
        agentsSnapshot,
        memorySnapshot,
      })

      const hasExplicitMode =
        Boolean(session.blank) ||
        !resolvedAgent.isColdFallback ||
        resolvedAgent.presetId !== null ||
        Boolean(reason) ||
        session.projectionValues !== undefined

      const triggerRuleId = triggerRuleBySessionId.get(cleanId) ?? null
      const hasUnreadTrigger = unreadTriggerIds.has(cleanId)

      result.push({
        id: session.id,
        title: session.displayTitle?.trim() || session.title?.trim() || t('drawer.untitled'),
        agentId: resolvedAgent?.agentId ?? null,
        explicitAgentId: resolvedAgent?.explicitAgentId ?? null,
        modeKind:
          resolvedAgent?.modeKind ??
          classifyApsisPresetModeKind(session.projectionValues?.agentPreset),
        hasExplicitMode,
        workspaceId: wsInfo?.id ?? null,
        workspaceTitle: wsInfo?.title ?? null,
        workspacePath: wsInfo?.path ?? null,
        cwd: session.cwd ?? null,
        ...(typeof session.updatedAt === 'number' && Number.isFinite(session.updatedAt)
          ? { updatedAt: session.updatedAt }
          : {}),
        ...(typeof session.createdAt === 'number' && Number.isFinite(session.createdAt)
          ? { createdAt: session.createdAt }
          : {}),
        running: Boolean(session.running),
        pinned: pinnedSet.has(cleanId),
        archived: archivedSet.has(cleanId),
        blank: Boolean(session.blank),
        isFork: Boolean(
          session.meta?.isSeeded ||
            reason === 'fork_readonly' ||
            forkSessionIds.has(cleanId),
        ),
        isTriggerSession: triggerRuleId !== null,
        triggerRuleId,
        hasUnreadTrigger,
      })
    }

    return result
  }, [
    sessionsState,
    workspacesState,
    agentsSnapshot,
    memorySnapshot,
    groupChatSnapshot,
    triggersSnapshot,
    btwSnapshot,
    t,
  ])

  const loungeDrawerSessions = useMemo<readonly NavigationSessionItem[]>(() => {
    const groups = groupChatSnapshot?.groups
    if (!Array.isArray(groups) || groups.length === 0) return []
    const archivedSet = new Set(
      (workspacesState?.archivedSessionIds ?? []).map(id => normalizeApsisSessionId(id)),
    )
    const profileNameById = new Map<string, string>()
    for (const p of agentsSnapshot?.profiles ?? []) {
      if (p?.agentId) {
        profileNameById.set(p.agentId, p.displayName?.trim() || p.agentId)
      }
    }
    const items: NavigationSessionItem[] = []
    for (const room of groups) {
      const sid = room?.sessionId?.trim()
      if (!sid) continue
      const cleanId = normalizeApsisSessionId(sid)
      if (!cleanId) continue
      const relay = room.relay
      const isRoomBusy =
        Boolean(relay?.thinkingAgentId) ||
        Boolean(relay?.activeAttemptId) ||
        (relay?.phase !== undefined && relay.phase !== 'idle') ||
        (relay?.queuedAgentIds?.length ?? 0) > 0 ||
        (relay?.pendingUserQueueSize ?? 0) > 0
      const updatedMs = room.updatedAt ? Date.parse(room.updatedAt) : Number.NaN
      const createdMs = room.createdAt ? Date.parse(room.createdAt) : Number.NaN
      const memberNames: string[] = []
      if (Array.isArray(room.members) && room.members.length > 0) {
        for (const m of room.members) {
          if (!m?.agentId) continue
          memberNames.push(m.displayName?.trim() || profileNameById.get(m.agentId) || m.agentId)
        }
      } else if (Array.isArray(room.memberAgentIds)) {
        for (const id of room.memberAgentIds) {
          memberNames.push(profileNameById.get(id) || id)
        }
      }
      items.push({
        id: sid,
        title: room.title?.trim() || t('lounge.common.untitledRoom'),
        isGroup: true,
        blank: false,
        archived: archivedSet.has(cleanId),
        running: isRoomBusy,
        ...(Number.isFinite(updatedMs) ? { updatedAt: updatedMs } : {}),
        ...(Number.isFinite(createdMs) ? { createdAt: createdMs } : {}),
        ...(typeof room.topic === 'string' && room.topic.trim() ? { loungeTopic: room.topic.trim() } : {}),
        ...(memberNames.length > 0 ? { loungeMemberNames: memberNames, loungeMemberCount: memberNames.length } : {}),
      })
    }
    return items
  }, [groupChatSnapshot, workspacesState, agentsSnapshot, t])

  const navigationSessionsRef = useRef(navigationSessions)
  navigationSessionsRef.current = navigationSessions
  const navigationSessionsListenersRef = useRef(new Set<() => void>())
  const getNavigationSessions = useCallback(() => navigationSessionsRef.current, [])
  const navigationSessionsStore = useMemo<HostObservable<readonly NavigationSessionItem[]>>(
    () => ({
      getSnapshot: () => navigationSessionsRef.current,
      subscribe(listener: () => void) {
        navigationSessionsListenersRef.current.add(listener)
        return () => {
          navigationSessionsListenersRef.current.delete(listener)
        }
      },
    }),
    [],
  )

  useEffect(() => {
    for (const listener of [...navigationSessionsListenersRef.current]) {
      listener()
    }
  }, [navigationSessions])

  const activeHostSession = useMemo(() => {
    const byId = sessionsState?.byId
    if (!byId) return undefined
    return Object.values(byId).find(session => (session?.retainedBy?.mainView ?? 0) > 0)
  }, [sessionsState])

  const activeSessionId = activeHostSession?.id ?? null
  const activeSessionIdRef = useRef<string | null>(activeSessionId)
  activeSessionIdRef.current = activeSessionId
  const prevFocusedSessionIdRef = useRef<string | null>(null)
  const activeSessionBlank = Boolean(activeHostSession?.blank)
  const activeSessionBlankRef = useRef<boolean>(activeSessionBlank)
  activeSessionBlankRef.current = activeSessionBlank
  const activeSessionRunning = Boolean(activeHostSession?.running)

  const homeTransitionSeqRef = useRef(0)
  const pendingHomeTransitionRef = useRef<{
    readonly seq: number
    readonly timer: ReturnType<typeof setTimeout> | null
  } | null>(null)

  const cancelPendingHomeTransition = useCallback(() => {
    homeTransitionSeqRef.current += 1
    // U18: Unify explicit navigation cancellation so any user navigation away (Settings, Memory,
    // Lounge, Atlas, or another Session) immediately invalidates in-flight `startBlankSessionForAgent`
    // RPCs and unsubscribes pending blank-session binding listeners.
    newSessionSeqRef.current += 1
    pendingBlankCleanupRef.current?.()
    pendingBlankCleanupRef.current = null
    const pending = pendingHomeTransitionRef.current
    if (pending) {
      if (pending.timer !== null) {
        clearTimeout(pending.timer)
      }
      pendingHomeTransitionRef.current = null
    }
  }, [])

  useEffect(() => cancelPendingHomeTransition, [cancelPendingHomeTransition])

  const activeSessionAgent = useMemo(
    () =>
      resolveSessionAgentView({
        sessionId: activeSessionId,
        sessionBlank: activeSessionBlank,
        presetProjection: activeHostSession?.projectionValues?.agentPreset ?? null,
        agentsSnapshot,
        memorySnapshot,
      }),
    [activeSessionId, activeSessionBlank, activeHostSession, agentsSnapshot, memorySnapshot],
  )

  const characters = useMemo(() => {
    const profiles = agentsSnapshot?.profiles ?? []
    return buildCharacterNavItems(
      profiles,
      navigationSessions,
      memorySnapshot,
      coreInfraSnapshot,
      {
        activeSessionId,
        agentsSnapshot,
        groupChatSnapshot,
        triggersSnapshot,
        btwSnapshot,
      },
    )
  }, [
    agentsSnapshot,
    navigationSessions,
    memorySnapshot,
    coreInfraSnapshot,
    groupChatSnapshot,
    triggersSnapshot,
    btwSnapshot,
    activeSessionId,
  ])

  // Auto-clear trigger unread micro-dot when the user focuses/opens a trigger-owned session.
  useEffect(() => {
    if (!activeSessionId || activePanelId !== null || posture !== 'focus') return
    const activeNorm = normalizeApsisSessionId(activeSessionId)
    if (!activeNorm) return
    const unreadIds = triggersSnapshot?.unreadSessionIds ?? []
    const isUnread = unreadIds.some(id => normalizeApsisSessionId(id) === activeNorm)
    if (isUnread) {
      void getClients().triggers?.markSessionRead?.(activeSessionId)
    }
  }, [activeSessionId, activePanelId, posture, triggersSnapshot, getClients])

  // Real foreground active character (drives `activeRailId`; never changed by mouse hover)
  const activeCharacterId =
    activeSessionAgent.agentId ??
    agentsSnapshot?.activeAgentId ??
    characters[0]?.agentId ??
    null

  // Drawer preview character (driven by hover/click; falls back to foreground character)
  const drawerEffectiveCharacterId = drawerCharacterId ?? activeCharacterId

  const drawerEffectiveCharacterName = useMemo(() => {
    const found = characters.find(item => item.agentId === drawerEffectiveCharacterId)
    return found?.displayName ?? activeSessionAgent.displayName ?? t('chat.agent.fallbackName')
  }, [characters, drawerEffectiveCharacterId, activeSessionAgent.displayName, t])

  const layoutRef = useRef(layout)
  layoutRef.current = layout

  const startupHomeHoldRef = useRef<boolean>(
    Boolean(
      appearanceStore &&
        peekShouldRedirectStartupToHome(appearanceStore.getState().startupLanding),
    ),
  )

  useEffect(() => {
    if (!startupHomeHoldRef.current) return
    const timer = setTimeout(() => {
      startupHomeHoldRef.current = false
    }, 2500)
    return () => {
      clearTimeout(timer)
    }
  }, [])

  // Sync top-level posture cleanly BEFORE paint with host main panel / blank session phase.
  // Selecting an explicit host panel (e.g. Plugin Manager) must exit `'atlas'` into `'page'`.
  // When an atomic Home transition (W-28) was requested from an active non-blank session, commit
  // both `selectPanel(null)` and `posture='home'` in the exact frame the blank session takes over
  // so old chat prose never flashes on top of the Rain Window background.
  useIsomorphicLayoutEffect(() => {
    const pendingHome = pendingHomeTransitionRef.current
    if (pendingHome && (activeSessionBlank || activeSessionId === null)) {
      cancelPendingHomeTransition()
      startupHomeHoldRef.current = false
      if (activePanelId !== null) {
        layoutRef.current.selectPanel(null)
      }
      if (layoutStore.getState().posture !== 'home') {
        layoutStore.setPosture('home')
      }
      return
    }

    const current = layoutStore.getState().posture
    if (activePanelId !== null) {
      startupHomeHoldRef.current = false
      const targetPanelPosture = isLoungePanelId(activePanelId) ? 'focus' : 'page'
      if (current !== targetPanelPosture) layoutStore.setPosture(targetPanelPosture)
      return
    }
    if (current === 'atlas') {
      startupHomeHoldRef.current = false
      return
    }
    if (activeSessionBlank) {
      startupHomeHoldRef.current = false
      if (current !== 'home') layoutStore.setPosture('home')
      return
    }
    if (startupHomeHoldRef.current && current === 'home') {
      // Keep the frame-0 Rain Window steady while the one-shot startup landing redirect
      // swaps any transiently restored previous non-blank session to a fresh blank session.
      return
    }
    if (activeSessionId && current !== 'focus') {
      layoutStore.setPosture('focus')
    }
  }, [activePanelId, activeSessionBlank, activeSessionId, layoutStore])

  // Codex #8: Multi-tab deleted-session recovery — if the currently viewed non-blank session in this
  // tab disappears from `sessionsState.byId` (deleted in another tab via `api-session/removed`),
  // cleanly transition this tab back to `'home'` and open a fresh session without touching brand-new boots.
  useEffect(() => {
    if (workspaceDeletionInFlightRef.current || partnerDeletionInFlightRef.current) return
    if (activeSessionId && !activeSessionBlank) {
      prevFocusedSessionIdRef.current = activeSessionId
      return
    }
    const prevId = prevFocusedSessionIdRef.current
    if (!prevId) return
    const byId = sessionsState?.byId
    if (!byId || prevId in byId) {
      if (activeSessionBlank) prevFocusedSessionIdRef.current = null
      return
    }
    prevFocusedSessionIdRef.current = null
    if (activePanelId === null && layoutStore.getState().posture === 'focus') {
      layout.selectPanel(null)
      layoutStore.setPosture('home')
      void uiWorkspaceService?.startSession?.()
    }
  }, [activeSessionId, activeSessionBlank, sessionsState, activePanelId, layout, layoutStore, uiWorkspaceService])

  // One-shot per-tab startup landing check: when set to `'home'` and DSH restored a non-blank
  // previous session on fresh boot, open a blank Rain Window Home session once without hijacking HMR.
  const startupLandingCheckedRef = useRef(false)
  useEffect(() => {
    if (startupLandingCheckedRef.current) return
    if (
      !appearanceStore ||
      !uiWorkspaceService ||
      typeof uiWorkspaceService.startSession !== 'function'
    ) {
      return
    }
    if (!activeHostSession) return
    startupLandingCheckedRef.current = true

    const landing = appearanceStore.getState().startupLanding
    const shouldGoHome = shouldRedirectStartupToHome(landing)
    if (!shouldGoHome) {
      startupHomeHoldRef.current = false
      if (
        activePanelId === null &&
        !activeSessionBlank &&
        layoutStore.getState().posture !== 'focus'
      ) {
        layoutStore.setPosture('focus')
      }
      return
    }
    if (!activeSessionBlank && activePanelId === null) {
      layoutStore.setFloatingDrawerOpen(false)
      cancelPendingHomeTransition()
      const seq = homeTransitionSeqRef.current
      const timer = setTimeout(() => {
        if (pendingHomeTransitionRef.current?.seq === seq) {
          pendingHomeTransitionRef.current = null
          startupHomeHoldRef.current = false
        }
      }, HOME_TRANSITION_TIMEOUT_MS)
      pendingHomeTransitionRef.current = { seq, timer }
      void uiWorkspaceService.startSession()
    } else {
      startupHomeHoldRef.current = false
    }
  }, [
    appearanceStore,
    uiWorkspaceService,
    activeHostSession,
    activeSessionBlank,
    activePanelId,
    cancelPendingHomeTransition,
    layoutStore,
  ])

  const startBlankSessionForAgent = useCallback(
    async (targetAgentId?: string | null): Promise<void> => {
      const seq = ++newSessionSeqRef.current
      pendingBlankCleanupRef.current?.()
      pendingBlankCleanupRef.current = null

      const agentClient = getClients().agentProfile
      const cleanAgentId = targetAgentId?.trim() || undefined

      // Step 1: Await setActiveAgent BEFORE startSession so any newly created session
      // inherits the intended character synchronously on creation.
      if (cleanAgentId && typeof agentClient?.setActiveAgent === 'function') {
        try {
          await agentClient.setActiveAgent(cleanAgentId)
        } catch {
          // Continue opening blank session even if global active-agent update fails.
        }
      }
      if (!mountedRef.current || newSessionSeqRef.current !== seq) return

      // Step 2: Launch or reuse blank session.
      let startResult: unknown
      if (typeof uiWorkspaceService?.startSession === 'function') {
        try {
          startResult = await uiWorkspaceService.startSession()
        } catch {
          return
        }
      }
      if (!mountedRef.current || newSessionSeqRef.current !== seq || !cleanAgentId) return
      if (typeof agentClient?.bindSession !== 'function') return

      const bindIfFresh = async (sessionId: string): Promise<void> => {
        if (!mountedRef.current || newSessionSeqRef.current !== seq) return
        try {
          await agentClient.bindSession?.(sessionId, cleanAgentId)
        } catch {
          void agentClient.refresh?.().catch(() => {})
        }
      }

      // Step 3: Explicitly bind the created or reused blank session so reusing an
      // already-open blank session never retains the previous character binding.
      const directId = extractSessionIdFromStartResult(startResult)
      if (directId) {
        await bindIfFresh(directId)
        return
      }

      const listObs = sessionsService?.list
      let lastBoundNorm = ''
      const immediateBlankId = findMainBlankSessionId(listObs?.getSnapshot())
      if (immediateBlankId) {
        lastBoundNorm = normalizeApsisSessionId(immediateBlankId)
        await bindIfFresh(immediateBlankId)
      }

      if (!listObs || newSessionSeqRef.current !== seq) return

      let settled = false
      let timerId: ReturnType<typeof setTimeout> | null = null
      let unsubscribe: (() => void) | null = null

      const cleanup = (): void => {
        if (settled) return
        settled = true
        if (timerId !== null) {
          clearTimeout(timerId)
          timerId = null
        }
        unsubscribe?.()
        unsubscribe = null
        if (pendingBlankCleanupRef.current === cleanup) {
          pendingBlankCleanupRef.current = null
        }
      }

      pendingBlankCleanupRef.current = cleanup
      unsubscribe = listObs.subscribe(() => {
        if (settled || newSessionSeqRef.current !== seq) {
          cleanup()
          return
        }
        const blankId = findMainBlankSessionId(listObs.getSnapshot())
        if (!blankId) return
        const blankNorm = normalizeApsisSessionId(blankId)
        if (blankNorm && blankNorm !== lastBoundNorm) {
          lastBoundNorm = blankNorm
          cleanup()
          void bindIfFresh(blankId)
        }
      })

      timerId = setTimeout(cleanup, BLANK_SESSION_BIND_TIMEOUT_MS)
    },
    [getClients, uiWorkspaceService, sessionsService],
  )

  const requestAtomicHomeTransition = useCallback(
    (options?: {
      readonly agentId?: string | null
      readonly collapseDrawer?: boolean
    }) => {
      if (options?.collapseDrawer !== false) {
        layoutStore.setFloatingDrawerOpen(false)
      }

      const hasActiveNonBlank =
        activeSessionIdRef.current !== null && !activeSessionBlankRef.current
      const canStartSession = typeof uiWorkspaceService?.startSession === 'function'

      // Already on a blank session (or no active non-blank session / no host startSession):
      // commit immediately in a single frame with zero async wait.
      if (!hasActiveNonBlank || !canStartSession) {
        cancelPendingHomeTransition()
        layout.selectPanel(null)
        layoutStore.setPosture('home')
        if (options?.agentId !== undefined) {
          void startBlankSessionForAgent(options.agentId)
        } else if (!activeSessionBlankRef.current && canStartSession) {
          void uiWorkspaceService.startSession?.()
        }
        return
      }

      // W-28: Active non-blank session is still mounted in `main`. Keep current posture & scrim
      // stable during the brief blank-session RPC so old chat prose never flashes on top of the
      // Rain Window background, then commit `selectPanel(null)` + `posture='home'` atomically
      // in `useIsomorphicLayoutEffect` the instant the blank session takes over `mainView`.
      cancelPendingHomeTransition()
      const seq = homeTransitionSeqRef.current
      const timer = setTimeout(() => {
        if (pendingHomeTransitionRef.current?.seq === seq) {
          pendingHomeTransitionRef.current = null
        }
      }, HOME_TRANSITION_TIMEOUT_MS)
      pendingHomeTransitionRef.current = { seq, timer }

      if (options?.agentId !== undefined) {
        void startBlankSessionForAgent(options.agentId).catch(() => {
          if (pendingHomeTransitionRef.current?.seq === seq) {
            cancelPendingHomeTransition()
          }
        })
      } else {
        const res = uiWorkspaceService.startSession?.()
        if (res && typeof (res as Promise<unknown>).catch === 'function') {
          void (res as Promise<unknown>).catch(() => {
            if (pendingHomeTransitionRef.current?.seq === seq) {
              cancelPendingHomeTransition()
            }
          })
        }
      }
    },
    [
      cancelPendingHomeTransition,
      layout,
      layoutStore,
      startBlankSessionForAgent,
      uiWorkspaceService,
    ],
  )

  const trySelectRegisteredPanel = useCallback(
    (candidates: readonly string[], targetPosture: 'page' | 'focus' = 'page'): boolean => {
      cancelPendingHomeTransition()
      const entries = ctx?.slots?.entries?.('main') ?? []
      const keys = new Set(entries.map(entry => entry.options.key).filter(Boolean))
      for (const candidate of candidates) {
        if (keys.has(candidate)) {
          layoutStore.setPosture(targetPosture)
          layoutStore.setFloatingDrawerOpen(false)
          layout.selectPanel(candidate)
          return true
        }
      }
      return false
    },
    [cancelPendingHomeTransition, ctx, layout, layoutStore],
  )

  const handleSelectHome = useCallback(() => {
    requestAtomicHomeTransition({ collapseDrawer: true })
  }, [requestAtomicHomeTransition])

  const handleSelectAtlas = useCallback(() => {
    cancelPendingHomeTransition()
    layout.selectPanel(null)
    layoutStore.setFloatingDrawerOpen(false)
    if (posture === 'atlas') {
      atlasNavSeqRef.current += 1
      setAtlasNavCommand({ seq: atlasNavSeqRef.current, kind: 'fly-galaxy' })
      return
    }
    layoutStore.setPosture('atlas')
  }, [cancelPendingHomeTransition, layout, layoutStore, posture])

  const handleSelectLounge = useCallback(() => {
    cancelPendingHomeTransition()
    setDrawerScope('lounge')
    if (posture === 'atlas') {
      // P2-10: When Group Chat is authoritatively ready with 0 active non-archived Lounge rooms,
      // open the Lounge session drawer so the user can click `+` to create a room instead of
      // dispatching a no-op fly to a non-existent star. When not yet ready, still dispatch
      // `fly-system(ATLAS_LOUNGE_SYSTEM_ID)` so Star Atlas holds and executes it once ready.
      const groupClient = getClients().groupChat
      const liveGroupSnap = groupClient?.store.getSnapshot() ?? groupChatSnapshotRef.current
      const isGroupChatReady = resolveAtlasGroupChatReady(Boolean(groupClient), liveGroupSnap)
      if (isGroupChatReady) {
        const archivedNorms = new Set<string>()
        for (const id of workspacesStateRef.current?.archivedSessionIds ?? []) {
          if (typeof id !== 'string') continue
          archivedNorms.add(id)
          const norm = normalizeApsisSessionId(id)
          if (norm) archivedNorms.add(norm)
        }
        const activeLoungeCount = (liveGroupSnap?.groups ?? []).filter(room => {
          const sid = typeof room?.sessionId === 'string' ? room.sessionId.trim() : ''
          if (!sid) return false
          const norm = normalizeApsisSessionId(sid)
          return Boolean(norm) && !archivedNorms.has(sid) && !archivedNorms.has(norm)
        }).length
        if (activeLoungeCount === 0) {
          if (!effectiveDrawerPinnedInFlow) {
            layoutStore.setFloatingDrawerOpen(true)
          }
          return
        }
      }
      if (!effectiveDrawerPinnedInFlow) {
        layoutStore.setFloatingDrawerOpen(false)
      }
      atlasNavSeqRef.current += 1
      setAtlasNavCommand({
        seq: atlasNavSeqRef.current,
        kind: 'fly-system',
        targetId: ATLAS_LOUNGE_SYSTEM_ID,
      })
      return
    }
    if (isLoungePanelId(activePanelId) && posture === 'focus') {
      if (!effectiveDrawerPinnedInFlow) {
        layoutStore.setFloatingDrawerOpen(!floatingDrawerOpen)
      }
      return
    }
    if (!effectiveDrawerPinnedInFlow) {
      layoutStore.setFloatingDrawerOpen(false)
    }
    if (!trySelectRegisteredPanel(['apsis-lounge', 'lounge', 'group-chat'], 'focus')) {
      layout.selectPanel(null)
      layoutStore.setPosture('home')
    }
  }, [
    activePanelId,
    posture,
    effectiveDrawerPinnedInFlow,
    floatingDrawerOpen,
    cancelPendingHomeTransition,
    trySelectRegisteredPanel,
    getClients,
    layout,
    layoutStore,
  ])

  const handleHoverLounge = useCallback(() => {
    if (characterDraggingRef.current) return
    setDrawerScope('lounge')
    if (!effectiveDrawerPinnedInFlow) {
      layoutStore.setFloatingDrawerOpen(true)
    }
  }, [effectiveDrawerPinnedInFlow, layoutStore])

  const handleRequestOpenLoungeDrawer = useCallback(() => {
    setDrawerScope('lounge')
    if (!effectiveDrawerPinnedInFlow) {
      layoutStore.setFloatingDrawerOpen(!floatingDrawerOpen)
    }
  }, [effectiveDrawerPinnedInFlow, floatingDrawerOpen, layoutStore])

  useEffect(() => {
    if (isLoungePanelId(activePanelId)) {
      setDrawerScope('lounge')
    }
  }, [activePanelId])

  const openLoungeRoom = useCallback(
    (sessionId: string) => {
      const trimmed = sessionId.trim()
      if (!trimmed) return
      cancelPendingHomeTransition()
      if (!effectiveDrawerPinnedInFlow) {
        layoutStore.setFloatingDrawerOpen(false)
      }
      if (onOpenLoungeRoom) {
        void onOpenLoungeRoom(trimmed)
        return
      }
      handleSelectLounge()
    },
    [cancelPendingHomeTransition, effectiveDrawerPinnedInFlow, layoutStore, onOpenLoungeRoom, handleSelectLounge],
  )

  const handleSelectCharacter = useCallback(
    (agentId: string, latestSessionId: string | null) => {
      if (posture === 'atlas') {
        cancelPendingHomeTransition()
        setDrawerCharacterId(agentId)
        setDrawerScope('character')
        if (!effectiveDrawerPinnedInFlow) {
          layoutStore.setFloatingDrawerOpen(false)
        }
        atlasNavSeqRef.current += 1
        setAtlasNavCommand({
          seq: atlasNavSeqRef.current,
          kind: 'fly-system',
          targetId: agentId,
        })
        return
      }

      const isAlreadyFocused =
        posture === 'focus' &&
        activePanelId === null &&
        activeSessionAgent.agentId === agentId &&
        latestSessionId !== null &&
        normalizeApsisSessionId(latestSessionId) === normalizeApsisSessionId(activeSessionId)

      setDrawerCharacterId(agentId)
      setDrawerScope('character')

      if (
        latestSessionId &&
        isSharedGroupSessionId(latestSessionId, groupChatSnapshot, memorySnapshot)
      ) {
        openLoungeRoom(latestSessionId)
        return
      }

      if (isAlreadyFocused) {
        cancelPendingHomeTransition()
        layout.selectPanel(null)
        if (!effectiveDrawerPinnedInFlow) {
          layoutStore.setFloatingDrawerOpen(!floatingDrawerOpen)
        }
        return
      }

      if (!effectiveDrawerPinnedInFlow) {
        layoutStore.setFloatingDrawerOpen(false)
      }
      if (latestSessionId && typeof uiWorkspaceService?.openSession === 'function') {
        cancelPendingHomeTransition()
        layout.selectPanel(null)
        layoutStore.setPosture('focus')
        void uiWorkspaceService.openSession(latestSessionId)
        return
      }

      // No existing session for this character yet -> open unified window-sill home with character bound atomically.
      requestAtomicHomeTransition({
        agentId,
        collapseDrawer: !effectiveDrawerPinnedInFlow,
      })
    },
    [
      posture,
      activePanelId,
      activeSessionAgent.agentId,
      activeSessionId,
      effectiveDrawerPinnedInFlow,
      floatingDrawerOpen,
      groupChatSnapshot,
      memorySnapshot,
      openLoungeRoom,
      layout,
      layoutStore,
      uiWorkspaceService,
      cancelPendingHomeTransition,
      requestAtomicHomeTransition,
    ],
  )

  // Hovering a character previews their sessions in the drawer WITHOUT changing `activeRailId`.
  const characterDraggingRef = useRef(false)

  const handleCharacterDragStateChange = useCallback(
    (dragging: boolean) => {
      characterDraggingRef.current = dragging
      if (dragging && !effectiveDrawerPinnedInFlow && floatingDrawerOpen) {
        layoutStore.setFloatingDrawerOpen(false)
      }
    },
    [effectiveDrawerPinnedInFlow, floatingDrawerOpen, layoutStore],
  )

  const handleReorderCharacters = useCallback(
    async (orderedAgentIds: readonly string[]) => {
      const client = getClients().agentProfile
      if (!client) return
      try {
        if (typeof client.reorderProfiles === 'function') {
          await client.reorderProfiles(orderedAgentIds)
        } else if (typeof client.invokeAction === 'function') {
          await client.invokeAction({
            action: 'reorder_profiles',
            agentIds: [...orderedAgentIds],
          })
        }
      } catch {
        // Client already refreshes/reverts snapshot on conflict or read-only storage
      }
    },
    [getClients],
  )

  const handleHoverCharacter = useCallback(
    (agentId: string) => {
      if (characterDraggingRef.current) return
      setDrawerCharacterId(agentId)
      setDrawerScope('character')
      if (!effectiveDrawerPinnedInFlow) {
        layoutStore.setFloatingDrawerOpen(true)
      }
    },
    [effectiveDrawerPinnedInFlow, layoutStore],
  )

  // Clicking the already-active character on the rail re-opens (or reveals) their drawer,
  // including when shrunk below 768px while `drawerPinned` was true on wide screens.
  const handleRequestOpenDrawer = useCallback(
    (agentId: string) => {
      setDrawerCharacterId(agentId)
      setDrawerScope('character')
      if (!effectiveDrawerPinnedInFlow) {
        layoutStore.setFloatingDrawerOpen(true)
      }
    },
    [effectiveDrawerPinnedInFlow, layoutStore],
  )

  const handleSelectMemory = useCallback(() => {
    if (!effectiveDrawerPinnedInFlow) {
      layoutStore.setFloatingDrawerOpen(false)
    }
    if (!trySelectRegisteredPanel(['apsis-memory', 'memory', 'memory-profiles'])) {
      layoutStore.setPosture('page')
    }
  }, [effectiveDrawerPinnedInFlow, trySelectRegisteredPanel, layoutStore])

  const handleSelectSettings = useCallback(() => {
    if (!effectiveDrawerPinnedInFlow) {
      layoutStore.setFloatingDrawerOpen(false)
    }
    if (!trySelectRegisteredPanel(['apsis-settings', 'settings'])) {
      layoutStore.setPosture('page')
    }
  }, [effectiveDrawerPinnedInFlow, trySelectRegisteredPanel, layoutStore])

  // W-26: Dynamic Workshop (`sidebar.panellist`) projection, last-visited memory, & universal page close
  const workshopPanels = useWorkshopPanels(ctx, t)
  const lastWorkshopPanelIdRef = useRef<string | null>(null)
  useEffect(() => {
    if (isWorkshopHostPanel(activePanelId)) {
      lastWorkshopPanelIdRef.current = activePanelId
    }
  }, [activePanelId])

  const handleSelectWorkshopPanel = useCallback(
    (panelId: string) => {
      const trimmed = normalizeWorkshopPanelId(panelId)
      if (!trimmed) return
      if (!effectiveDrawerPinnedInFlow) {
        layoutStore.setFloatingDrawerOpen(false)
      }
      lastWorkshopPanelIdRef.current = trimmed
      trySelectRegisteredPanel([trimmed])
    },
    [effectiveDrawerPinnedInFlow, layoutStore, trySelectRegisteredPanel],
  )

  const handleSelectWorkshop = useCallback(() => {
    const targetId = resolveDefaultWorkshopPanelId(workshopPanels, lastWorkshopPanelIdRef.current)
    if (targetId) {
      handleSelectWorkshopPanel(targetId)
    }
  }, [workshopPanels, handleSelectWorkshopPanel])

  const handleOpenWorkshopHover = useCallback(() => {
    if (!effectiveDrawerPinnedInFlow && floatingDrawerOpen) {
      layoutStore.setFloatingDrawerOpen(false)
    }
  }, [effectiveDrawerPinnedInFlow, floatingDrawerOpen, layoutStore])

  const handleCloseWorkshopPage = useCallback(() => {
    cancelPendingHomeTransition()
    layoutStore.setFloatingDrawerOpen(false)
    const targetPosture =
      activeSessionIdRef.current && !activeSessionBlankRef.current ? 'focus' : 'home'
    layoutStore.setPosture(targetPosture)
    layout.selectPanel(null)
  }, [cancelPendingHomeTransition, layout, layoutStore])

  const beginExpandTransition = useCallback(
    (sessionId: string, isGroup: boolean, hint?: AtlasFocusTransitionHint) => {
      if (!hint?.sourceRect) return
      const targetRect = measureShellMainRect()
      atlasTransitionSeqRef.current += 1
      setAtlasTransition({
        seq: atlasTransitionSeqRef.current,
        direction: 'expand',
        sessionId,
        isGroup,
        sourceRect: hint.sourceRect,
        targetRect,
        ...(hint.backdropDataUrl ? { backdropDataUrl: hint.backdropDataUrl } : {}),
        ...(hint.title ? { title: hint.title } : {}),
        ...(hint.accentColor ? { accentColor: hint.accentColor } : {}),
      })
    },
    [measureShellMainRect],
  )

  const handleOpenSessionFocus = useCallback(
    (sessionId: string, isGroup = false, hint?: AtlasFocusTransitionHint) => {
      const effectiveGroup =
        isGroup || isSharedGroupSessionId(sessionId, groupChatSnapshot, memorySnapshot)
      if (hint?.sourceRect) {
        beginExpandTransition(sessionId, effectiveGroup, hint)
      }
      if (effectiveGroup) {
        openLoungeRoom(sessionId)
        return
      }
      cancelPendingHomeTransition()
      layout.selectPanel(null)
      layoutStore.setPosture('focus')
      if (!effectiveDrawerPinnedInFlow) {
        layoutStore.setFloatingDrawerOpen(false)
      }
      void getClients().triggers?.markSessionRead?.(sessionId)
      void uiWorkspaceService?.openSession?.(sessionId)
    },
    [
      groupChatSnapshot,
      memorySnapshot,
      beginExpandTransition,
      openLoungeRoom,
      effectiveDrawerPinnedInFlow,
      cancelPendingHomeTransition,
      layout,
      layoutStore,
      getClients,
      uiWorkspaceService,
    ],
  )

  const liveAtlasWindowsLayoutGetterRef = useRef<(() => AtlasWindowsLayoutState | null) | null>(null)
  const registerLiveAtlasWindowsLayoutGetter = useCallback(
    (getter: (() => AtlasWindowsLayoutState | null) | null) => {
      liveAtlasWindowsLayoutGetterRef.current = getter
    },
    [],
  )

  const handleMinimizeToAtlas = useCallback(
    (req: MinimizeToAtlasRequest) => {
      const trimmedId = req.sessionId.trim()
      if (!trimmedId) return
      const shellRect = shellRef.current?.getBoundingClientRect()
      const stageOffset = {
        left: Math.round(shellRect?.left ?? 0),
        top: Math.round(shellRect?.top ?? 0),
      }
      const stageW = Math.max(
        360,
        Math.round(shellRect?.width || (typeof window !== 'undefined' ? window.innerWidth : 1360)),
      )
      const stageH = Math.max(
        320,
        Math.round(shellRect?.height || (typeof window !== 'undefined' ? window.innerHeight : 860)),
      )
      const topInsetPx = readAtlasTopInsetPx(shellRef.current)
      const leftInsetPx = resolveAtlasLeftInsetPx(effectiveDrawerPinnedInFlow)
      const sourceRect = measureShellMainRect()
      const liveLayout = liveAtlasWindowsLayoutGetterRef.current?.() ?? null
      const layoutForTarget: AtlasWindowsLayoutState =
        liveLayout ??
        (() => {
          const savedPrefs = loadAtlasPreferences()
          return {
            windows: savedPrefs.windows,
            focusedWindowId: savedPrefs.focusedWindowId ?? null,
            focusedSessionId: savedPrefs.focusedSessionId,
            zCounter: savedPrefs.zCounter,
            isTiled: savedPrefs.isTiled,
            preTileSnapshot: savedPrefs.preTileSnapshot,
            preferredWindowSize: savedPrefs.preferredWindowSize ?? null,
          }
        })()
      const targetGeom = resolveTargetAtlasWindowGeometry(
        layoutForTarget,
        trimmedId,
        {
          width: stageW,
          height: stageH,
          leftInsetPx,
          topInsetPx,
        },
        { alignRight: true },
      )
      const targetRect = atlasWindowGeometryToZoomRect(targetGeom, stageOffset)

      // Resolve display title/color for the subtle shrink glass card
      const norm = normalizeApsisSessionId(trimmedId)
      const navMatch = navigationSessionsRef.current.find(
        s => s.id === trimmedId || normalizeApsisSessionId(s.id) === norm,
      )
      const groupMatch = (groupChatSnapshot?.groups ?? []).find(
        g => g?.sessionId === trimmedId || normalizeApsisSessionId(g?.sessionId) === norm,
      )
      const title = req.title ?? navMatch?.title ?? groupMatch?.title ?? t('drawer.untitled')
      const charMatch = navMatch?.agentId
        ? characters.find(c => c.agentId === navMatch.agentId)
        : undefined
      const accentColor = req.accentColor ?? charMatch?.accentColor

      atlasTransitionSeqRef.current += 1
      setAtlasTransition({
        seq: atlasTransitionSeqRef.current,
        direction: 'shrink',
        sessionId: trimmedId,
        isGroup: req.isGroup,
        sourceRect,
        targetRect,
        title,
        ...(accentColor ? { accentColor } : {}),
      })

      cancelPendingHomeTransition()
      if (!effectiveDrawerPinnedInFlow) {
        layoutStore.setFloatingDrawerOpen(false)
      }
      layout.selectPanel(null)
      layoutStore.setPosture('atlas')
      atlasNavSeqRef.current += 1
      setAtlasNavCommand({
        seq: atlasNavSeqRef.current,
        kind: 'fly-planet',
        targetId: trimmedId,
        openWindow: true,
        skipSpawnAnim: true,
      })
    },
    [
      shellRef,
      measureShellMainRect,
      effectiveDrawerPinnedInFlow,
      groupChatSnapshot,
      characters,
      layout,
      layoutStore,
      t,
    ],
  )

  useEffect(() => {
    if (!atlasMinimizeBridge) return
    return atlasMinimizeBridge.subscribe(handleMinimizeToAtlas)
  }, [atlasMinimizeBridge, handleMinimizeToAtlas])

  const handleNewLoungeRoom = useCallback(() => {
    if (!effectiveDrawerPinnedInFlow) {
      layoutStore.setFloatingDrawerOpen(false)
    }
    if (onOpenLoungeCreate) {
      onOpenLoungeCreate()
      return
    }
    handleSelectLounge()
  }, [effectiveDrawerPinnedInFlow, layoutStore, onOpenLoungeCreate, handleSelectLounge])

  const handleSelectLoungeRoom = useCallback(
    (sessionId: string) => {
      if (posture === 'atlas') {
        if (!effectiveDrawerPinnedInFlow) {
          layoutStore.setFloatingDrawerOpen(false)
        }
        atlasNavSeqRef.current += 1
        setAtlasNavCommand({
          seq: atlasNavSeqRef.current,
          kind: 'fly-planet',
          targetId: sessionId,
          openWindow: true,
        })
        return
      }
      openLoungeRoom(sessionId)
    },
    [posture, effectiveDrawerPinnedInFlow, layoutStore, openLoungeRoom],
  )

  const handleRenameLoungeRoom = useCallback(
    async (sessionId: string, nextTitle: string) => {
      // P1-04: Route through `loungeAdapter.updateRoom` so cold indexed rooms auto-open and serialize cleanly.
      const adapter = loungeAdapterRef.current
      if (adapter && typeof adapter.updateRoom === 'function') {
        await adapter.updateRoom({ sessionId, title: nextTitle })
        return
      }
      const groupClient = getClients().groupChat
      if (!groupClient || typeof groupClient.updateRoster !== 'function') return
      await groupClient.updateRoster({ sessionId, title: nextTitle })
    },
    [getClients],
  )

  const handleDeleteLoungeRoom = useCallback(
    async (sessionId: string) => {
      const trimmed = sessionId.trim()
      const targetNorm = normalizeApsisSessionId(trimmed)
      // UX6-P1-01: Re-read authoritative live Group Chat & host session busy state immediately
      // before invoking deleteRoom so active relays / queued speakers are never aborted silently.
      const isRelayBusy = (
        relay:
          | {
              readonly phase?: string
              readonly thinkingAgentId?: string | null
              readonly activeAttemptId?: string | null
              readonly queuedAgentIds?: readonly string[]
              readonly pendingUserQueueSize?: number
            }
          | null
          | undefined,
      ): boolean =>
        Boolean(relay?.thinkingAgentId) ||
        Boolean(relay?.activeAttemptId) ||
        (relay?.phase !== undefined && relay.phase !== 'idle') ||
        (relay?.queuedAgentIds?.length ?? 0) > 0 ||
        (relay?.pendingUserQueueSize ?? 0) > 0

      const groupClient = getClients().groupChat
      const liveGroupSnap = groupClient?.store.getSnapshot() ?? groupChatSnapshotRef.current
      const liveGroupRoom = targetNorm
        ? (liveGroupSnap?.groups ?? []).find(
            g => normalizeApsisSessionId(g?.sessionId) === targetNorm,
          )
        : undefined
      const adapter = loungeAdapterRef.current
      const liveAdapterRoom =
        targetNorm && adapter?.state && typeof adapter.state.getSnapshot === 'function'
          ? adapter.state
              .getSnapshot()
              .rooms.find(r => normalizeApsisSessionId(r.sessionId) === targetNorm)
          : undefined
      const liveSessionsById =
        sessionsService?.list?.getSnapshot?.()?.byId ?? sessionsStateRef.current?.byId ?? {}
      const rawSession =
        liveSessionsById[trimmed] ??
        (targetNorm
          ? (liveSessionsById[targetNorm] ?? liveSessionsById[`s_${targetNorm}`])
          : undefined)
      if (
        isRelayBusy(liveGroupRoom?.relay) ||
        isRelayBusy(liveAdapterRoom?.relay) ||
        Boolean(rawSession?.running)
      ) {
        const busyErr = new Error(t('drawer.delete.liveWarning')) as Error & { code?: string }
        busyErr.code = 'APSIS_GROUP_BUSY'
        throw busyErr
      }

      if (adapter && typeof adapter.deleteRoom === 'function') {
        await adapter.deleteRoom(sessionId)
      } else {
        if (!groupClient || typeof groupClient.deleteGroup !== 'function') {
          throw new Error('Group chat delete service unavailable')
        }
        await groupClient.deleteGroup(sessionId)
      }
      // P2-04: Clear both text draft and staged attachments (revoking Blob URLs) even when the
      // room's floating Lounge tab is unmounted/closed.
      const targetDraftStore = draftStore ?? getSharedApsisDraftStore()
      markLoungeRoomDraftDeleted(targetDraftStore, sessionId)
      targetDraftStore.clearLoungeDraft(sessionId)
      clearStagedLoungeAttachments(targetDraftStore, sessionId, { revokeBlobUrls: true })
      clearRegisteredArtifactSessions([sessionId])
      try {
        await sessionsService?.refresh?.()
      } catch {
        // Best-effort client session list reconciliation
      }
    },
    [getClients, draftStore, sessionsService, t],
  )

  const handleSelectSession = useCallback(
    (sessionId: string) => {
      if (posture === 'atlas') {
        cancelPendingHomeTransition()
        if (!effectiveDrawerPinnedInFlow) {
          layoutStore.setFloatingDrawerOpen(false)
        }
        void getClients().triggers?.markSessionRead?.(sessionId)
        atlasNavSeqRef.current += 1
        setAtlasNavCommand({
          seq: atlasNavSeqRef.current,
          kind: 'fly-planet',
          targetId: sessionId,
          openWindow: true,
        })
        return
      }
      handleOpenSessionFocus(sessionId, false)
    },
    [
      posture,
      cancelPendingHomeTransition,
      effectiveDrawerPinnedInFlow,
      layoutStore,
      getClients,
      handleOpenSessionFocus,
    ],
  )

  const handleNewSession = useCallback(
    (agentId?: string | null) => {
      requestAtomicHomeTransition({
        agentId: agentId ?? null,
        collapseDrawer: !effectiveDrawerPinnedInFlow,
      })
    },
    [effectiveDrawerPinnedInFlow, requestAtomicHomeTransition],
  )

  const handleRenameSession = useCallback(
    async (sessionId: string, nextTitle: string) => {
      if (typeof sessionsService?.using !== 'function') return
      await sessionsService.using(sessionId, { source: 'workspaceOperation' }, ref =>
        ref.binding?.session?.rename?.(nextTitle),
      )
    },
    [sessionsService],
  )

  const handleTogglePinSession = useCallback(
    async (sessionId: string, pinned: boolean) => {
      if (pinned) {
        await uiWorkspaceService?.pinSession?.(sessionId)
      } else {
        await uiWorkspaceService?.unpinSession?.(sessionId)
      }
    },
    [uiWorkspaceService],
  )

  const handleForkSession = useCallback(
    async (sessionId: string) => {
      if (typeof uiWorkspaceService?.forkSession === 'function') {
        await uiWorkspaceService.forkSession(sessionId)
        return
      }
      const forked = await sessionsService?.fork?.({ sessionId, increaseTitle: true })
      const childId = typeof forked === 'string' ? forked : forked?.sessionId
      if (childId) {
        await uiWorkspaceService?.openSession?.(childId)
      }
    },
    [uiWorkspaceService, sessionsService],
  )

  const handleHandoffToTask = useCallback(
    async (sessionId: string) => {
      const agentClient = getClients().agentProfile
      if (!agentClient || typeof agentClient.handoffToTask !== 'function') return
      const res = (await agentClient.handoffToTask({ fromSessionId: sessionId })) as
        | { readonly taskSessionId?: string }
        | undefined
      if (res?.taskSessionId) {
        handleSelectSession(res.taskSessionId)
      }
    },
    [getClients, handleSelectSession],
  )

  const handleArchiveSession = useCallback(async (sessionId: string) => {
    const targetId = resolveHostSessionIdForArchive(
      sessionId,
      sessionsStateRef.current?.byId,
      workspacesStateRef.current?.archivedSessionIds,
    )
    if (!targetId) {
      throw new Error('Invalid session ID for archive')
    }
    const uiWs = uiWorkspaceServiceRef.current
    if (typeof uiWs?.archiveSession === 'function') {
      await uiWs.archiveSession(targetId)
      return
    }
    const ws = workspacesServiceRef.current
    if (typeof ws?.archiveSession === 'function') {
      await ws.archiveSession(targetId)
      return
    }
    throw new Error('Archive session service unavailable')
  }, [])

  const handleUnarchiveSession = useCallback(async (sessionId: string) => {
    const targets = resolveHostArchivedSessionIdsForUnarchive(
      sessionId,
      workspacesStateRef.current?.archivedSessionIds,
      sessionsStateRef.current?.byId,
    )
    if (targets.length === 0) {
      throw new Error('Invalid session ID for unarchive')
    }
    const uiWs = uiWorkspaceServiceRef.current
    const ws = workspacesServiceRef.current
    const unarchiveFn =
      typeof uiWs?.unarchiveSession === 'function'
        ? uiWs.unarchiveSession.bind(uiWs)
        : typeof ws?.unarchiveSession === 'function'
          ? ws.unarchiveSession.bind(ws)
          : null
    if (!unarchiveFn) {
      throw new Error('Unarchive session service unavailable')
    }
    for (const targetId of targets) {
      await unarchiveFn(targetId)
    }
  }, [])

  // P1-03: Lounge archive preserves busy-room guard and auto-switches away if archiving the active room.
  const handleArchiveLoungeRoom = useCallback(
    async (sessionId: string) => {
      const targetNorm = normalizeApsisSessionId(sessionId)
      const latestRoom = (groupChatSnapshotRef.current?.groups ?? []).find(
        g => normalizeApsisSessionId(g?.sessionId) === targetNorm,
      )
      const relay = latestRoom?.relay
      const isBusy =
        Boolean(relay?.thinkingAgentId) ||
        Boolean(relay?.activeAttemptId) ||
        (relay?.phase !== undefined && relay.phase !== 'idle') ||
        (relay?.queuedAgentIds?.length ?? 0) > 0 ||
        (relay?.pendingUserQueueSize ?? 0) > 0
      if (isBusy) {
        const contextMenus = resolveHostService<{ notify?(text: string, success?: boolean): void }>(
          ctx,
          'contextMenus',
        )
        contextMenus?.notify?.(t('drawer.delete.liveWarning'), false)
        return
      }
      await handleArchiveSession(sessionId)
      const currentActiveNorm = normalizeApsisSessionId(activeLoungeRoomIdRef.current)
      if (currentActiveNorm && currentActiveNorm === targetNorm) {
        const archivedNorms = new Set<string>(
          (workspacesStateRef.current?.archivedSessionIds ?? []).map(id =>
            normalizeApsisSessionId(id),
          ),
        )
        archivedNorms.add(targetNorm)
        const nextRoom = (groupChatSnapshotRef.current?.groups ?? []).find(g => {
          const n = normalizeApsisSessionId(g?.sessionId)
          return Boolean(n) && !archivedNorms.has(n)
        })
        if (nextRoom?.sessionId) {
          void loungeAdapterRef.current?.selectRoom(nextRoom.sessionId).catch(() => {})
        }
      }
    },
    [ctx, handleArchiveSession, t],
  )

  // UX-6 Atlas single-body archive guard: routes Lounge rooms through `handleArchiveLoungeRoom`
  // (busy-room guard + active-room switch) and refuses archiving live/running 1v1 sessions.
  const handleAtlasArchiveSession = useCallback(
    async (sessionId: string) => {
      const trimmed = sessionId.trim()
      if (!trimmed) {
        throw new Error('Invalid session ID for archive')
      }
      const targetNorm = normalizeApsisSessionId(trimmed)
      const byId = sessionsStateRef.current?.byId ?? {}
      const rawSession = byId[trimmed] ?? (targetNorm ? byId[targetNorm] : undefined)
      const latestRoom = (groupChatSnapshotRef.current?.groups ?? []).find(
        g => normalizeApsisSessionId(g?.sessionId) === targetNorm,
      )
      const isGroup =
        Boolean(latestRoom) ||
        isSharedGroupSessionId(trimmed, groupChatSnapshotRef.current, memorySnapshotRef.current)

      if (isGroup) {
        const relay = latestRoom?.relay
        const isBusy =
          Boolean(relay?.thinkingAgentId) ||
          Boolean(relay?.activeAttemptId) ||
          (relay?.phase !== undefined && relay.phase !== 'idle') ||
          (relay?.queuedAgentIds?.length ?? 0) > 0 ||
          (relay?.pendingUserQueueSize ?? 0) > 0 ||
          Boolean(rawSession?.running)
        if (isBusy) {
          const contextMenus = resolveHostService<{ notify?(text: string, success?: boolean): void }>(
            ctx,
            'contextMenus',
          )
          contextMenus?.notify?.(t('drawer.delete.liveWarning'), false)
          throw new Error(t('drawer.delete.liveWarning'))
        }
        await handleArchiveLoungeRoom(trimmed)
        return
      }

      const navMatch = navigationSessionsRef.current.find(
        s => s.id === trimmed || normalizeApsisSessionId(s.id) === targetNorm,
      )
      if (Boolean(rawSession?.running) || Boolean(navMatch?.running)) {
        const contextMenus = resolveHostService<{ notify?(text: string, success?: boolean): void }>(
          ctx,
          'contextMenus',
        )
        contextMenus?.notify?.(t('drawer.delete.liveWarning'), false)
        throw new Error(t('drawer.delete.liveWarning'))
      }
      await handleArchiveSession(trimmed)
    },
    [ctx, handleArchiveLoungeRoom, handleArchiveSession, t],
  )

  const handleRestoreAndOpenSession = useCallback(
    async (sessionId: string) => {
      await handleUnarchiveSession(sessionId)
      handleOpenSessionFocus(sessionId, false)
    },
    [handleUnarchiveSession, handleOpenSessionFocus],
  )

  const handleRestoreAndOpenLoungeRoom = useCallback(
    async (sessionId: string) => {
      await handleUnarchiveSession(sessionId)
      openLoungeRoom(sessionId)
    },
    [handleUnarchiveSession, openLoungeRoom],
  )

  const handleLoadArchivedHistory = useCallback(
    async (
      sessionId: string,
      options?: { readonly beforeSeq?: number },
    ): Promise<ArchivedSessionHistoryPage> => {
      const remoteSession = resolveRemoteSessionNamespace(ctx)
      const loader = remoteSession?.page ?? remoteSession?.events
      if (typeof loader !== 'function') {
        throw new Error('Archived session history service unavailable')
      }
      const raw = await loader({
        address: { kind: 'session', sessionId },
        maxMessages: 80,
        ...(options?.beforeSeq !== undefined ? { beforeSeq: options.beforeSeq } : {}),
      })
      if (raw && typeof raw === 'object' && 'ok' in raw && raw.ok === false) {
        throw new Error('Failed to fetch archived session history')
      }
      const payload =
        raw && typeof raw === 'object' && 'value' in raw && raw.value
          ? raw.value
          : raw
      const records = Array.isArray(payload?.records) ? payload.records : []
      const parsed = extractArchivedMessagesFromRecords(records, {
        imagePlaceholder: t('drawer.archived.imagePlaceholder'),
        attachmentPlaceholder: t('drawer.archived.attachmentPlaceholder'),
      })
      return {
        messages: parsed.messages,
        hasMore: Boolean(payload?.hasMore),
        ...(parsed.oldestSeq !== undefined ? { oldestSeq: parsed.oldestSeq } : {}),
        ...(parsed.replacedRanges.length > 0 ? { replacedRanges: parsed.replacedRanges } : {}),
      }
    },
    [ctx, t],
  )

  const handlePreviewDeleteSession = useCallback(
    async (sessionId: string, agentId?: string) => {
      const memClient = getClients().memory
      if (!memClient || typeof memClient.previewDeleteSession !== 'function') {
        const targetNorm = normalizeApsisSessionId(sessionId)
        const matched = navigationSessionsRef.current.find(
          s => normalizeApsisSessionId(s.id) === targetNorm,
        )
        return {
          sessionId,
          agentId: agentId ?? 'default',
          cascadedSessionIds: [sessionId],
          affectedAgentIds: [agentId ?? 'default'],
          isLive: Boolean(matched?.running),
        }
      }
      return memClient.previewDeleteSession(sessionId, agentId)
    },
    [getClients],
  )

  const handleDeleteSession = useCallback(
    async (
      sessionId: string,
      options?: {
        readonly agentId?: string
        readonly forbidLive?: boolean
        readonly activeSessionId?: string
        readonly skipNavigateHome?: boolean
        readonly preserveMemory?: boolean
        readonly expectedOwnerAgentId?: string
        readonly disallowGroup?: boolean
      },
    ) => {
      const memClient = getClients().memory
      if (!memClient || typeof memClient.deleteSession !== 'function') {
        throw new Error('Memory delete service unavailable')
      }
      const initialActiveId = activeSessionIdRef.current
      const result = await memClient.deleteSession(sessionId, {
        ...(options?.agentId ? { agentId: options.agentId } : {}),
        forbidLive: true,
        ...(initialActiveId ? { activeSessionId: initialActiveId } : {}),
        ...(options?.preserveMemory === true ? { preserveMemory: true } : {}),
        ...(options?.expectedOwnerAgentId
          ? { expectedOwnerAgentId: options.expectedOwnerAgentId }
          : {}),
        ...(options?.disallowGroup === true ? { disallowGroup: true } : {}),
      })
      if (draftStore) {
        draftStore.clearSessionDraft(sessionId, { removeStorage: true })
        for (const cid of result?.cascadedSessionIds ?? []) {
          draftStore.clearSessionDraft(cid, { removeStorage: true })
        }
      }
      clearBtwStateForParent(sessionId)
      for (const cid of result?.cascadedSessionIds ?? []) {
        clearBtwStateForParent(cid)
      }
      clearRegisteredArtifactSessions([sessionId, ...(result?.cascadedSessionIds ?? [])])
      if (!options?.skipNavigateHome) {
        try {
          await sessionsService?.refresh?.()
        } catch {
          // Best-effort client list reconciliation
        }
        // Codex #8: Read the LIVE `activeSessionIdRef.current` AFTER async delete completes so
        // switching from A -> B while A deletes never pulls the user off B back to Home.
        const currentActiveNorm = normalizeApsisSessionId(activeSessionIdRef.current)
        const deletedNorms = new Set<string>([
          normalizeApsisSessionId(sessionId),
          ...(result?.cascadedSessionIds ?? []).map(cid => normalizeApsisSessionId(cid)),
        ])
        if (currentActiveNorm && deletedNorms.has(currentActiveNorm)) {
          prevFocusedSessionIdRef.current = null
          layout.selectPanel(null)
          layoutStore.setPosture('home')
          void uiWorkspaceService?.startSession?.()
        }
      }
      return result
    },
    [getClients, draftStore, sessionsService, layout, layoutStore, uiWorkspaceService],
  )

  // Shared header-menu Rename & cascade-Delete modals (W-20)
  const [headerRenameSession, setHeaderRenameSession] = useState<NavigationSessionItem | null>(null)
  const [headerDeleteModal, setHeaderDeleteModal] = useState<SessionDeleteModalState | null>(null)
  const headerDeleteSeqRef = useRef(0)

  const sessionTitleById = useMemo(() => {
    const map = new Map<string, string>()
    for (const s of navigationSessions) {
      const label = s.title?.trim() || t('drawer.untitled')
      map.set(s.id, label)
      map.set(normalizeApsisSessionId(s.id), label)
    }
    return map
  }, [navigationSessions, t])

  const openHeaderRenameModal = useCallback((session: NavigationSessionItem) => {
    setHeaderRenameSession(session)
  }, [])

  const closeHeaderRenameModal = useCallback(() => {
    setHeaderRenameSession(null)
  }, [])

  const submitHeaderRenameModal = useCallback(
    async (sessionId: string, nextTitle: string) => {
      await handleRenameSession(sessionId, nextTitle)
      setHeaderRenameSession(null)
      const contextMenus = resolveHostService<{ notify?(text: string, success?: boolean): void }>(
        ctx,
        'contextMenus',
      )
      contextMenus?.notify?.(t('header.session.renamed'), true)
    },
    [handleRenameSession, ctx, t],
  )

  const openHeaderDeleteModal = useCallback(
    (session: NavigationSessionItem) => {
      if (session.running) {
        const contextMenus = resolveHostService<{ notify?(text: string, success?: boolean): void }>(
          ctx,
          'contextMenus',
        )
        contextMenus?.notify?.(t('drawer.delete.liveWarning'), false)
        return
      }
      const ownerAgentId =
        resolveSessionAgentId(session, memorySnapshot, agentsSnapshot) ?? undefined
      const reqSeq = ++headerDeleteSeqRef.current

      setHeaderDeleteModal({
        session,
        agentId: ownerAgentId,
        phase: 'loading',
        preview: null,
        errorMessage: null,
      })

      void handlePreviewDeleteSession(session.id, ownerAgentId).then(
        preview => {
          if (headerDeleteSeqRef.current !== reqSeq) return
          setHeaderDeleteModal(prev =>
            prev
              ? {
                  ...prev,
                  phase: 'ready',
                  preview,
                  errorMessage: null,
                }
              : null,
          )
        },
        () => {
          if (headerDeleteSeqRef.current !== reqSeq) return
          setHeaderDeleteModal(prev =>
            prev
              ? {
                  ...prev,
                  phase: 'error',
                  preview: null,
                  errorMessage: t('drawer.delete.failed'),
                }
              : null,
          )
        },
      )
    },
    [ctx, memorySnapshot, agentsSnapshot, handlePreviewDeleteSession, t],
  )

  const closeHeaderDeleteModal = useCallback(() => {
    if (headerDeleteModal?.phase === 'deleting') return
    headerDeleteSeqRef.current += 1
    setHeaderDeleteModal(null)
  }, [headerDeleteModal?.phase])

  const confirmHeaderDeleteModal = useCallback(async () => {
    if (!headerDeleteModal || headerDeleteModal.phase !== 'ready' || !headerDeleteModal.preview) {
      return
    }
    if (headerDeleteModal.preview.isLive) return
    const reqSeq = ++headerDeleteSeqRef.current
    const targetSession = headerDeleteModal.session
    const resolvedAgentId = headerDeleteModal.preview.agentId || headerDeleteModal.agentId

    setHeaderDeleteModal(prev => (prev ? { ...prev, phase: 'deleting', errorMessage: null } : null))
    try {
      await handleDeleteSession(targetSession.id, {
        ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
        forbidLive: true,
        ...(activeSessionIdRef.current ? { activeSessionId: activeSessionIdRef.current } : {}),
      })
      if (headerDeleteSeqRef.current !== reqSeq) return
      setHeaderDeleteModal(null)
    } catch {
      if (headerDeleteSeqRef.current !== reqSeq) return
      setHeaderDeleteModal(prev =>
        prev
          ? {
              ...prev,
              phase: 'ready',
              errorMessage: t('drawer.delete.failed'),
            }
          : null,
      )
    }
  }, [headerDeleteModal, handleDeleteSession, t])

  const resolveShellThemeAttr = (): string | undefined => {
    const el = shellRef.current
    if (el && typeof el.getAttribute === 'function') {
      const direct = el.getAttribute('data-apsis-theme')
      if (direct) return direct
    }
    if (typeof document !== 'undefined') {
      return document.documentElement?.getAttribute('data-apsis-theme') ?? undefined
    }
    return undefined
  }

  const hasHandoffCapability = Boolean(getClients().agentProfile?.handoffToTask)
  const sessionActionHandlers = useMemo<SessionHeaderActionHandlers>(
    () => ({
      getSessions: getNavigationSessions,
      sessionsStore: navigationSessionsStore,
      togglePinSession: handleTogglePinSession,
      openRenameModal: openHeaderRenameModal,
      forkSession: handleForkSession,
      ...(hasHandoffCapability ? { handoffToTask: handleHandoffToTask } : {}),
      archiveSession: handleArchiveSession,
      unarchiveSession: handleUnarchiveSession,
      openDeleteModal: openHeaderDeleteModal,
    }),
    [
      getNavigationSessions,
      navigationSessionsStore,
      handleTogglePinSession,
      openHeaderRenameModal,
      handleForkSession,
      hasHandoffCapability,
      handleHandoffToTask,
      handleArchiveSession,
      handleUnarchiveSession,
      openHeaderDeleteModal,
    ],
  )

  // Shared high-risk workspace deletion confirmation modal (3 surfaces: Hero dropdown, Drawer, Star Atlas)
  const [workspaceDeleteTarget, setWorkspaceDeleteTarget] =
    useState<WorkspaceDeleteTarget | null>(null)
  const [workspaceDeleteDeleting, setWorkspaceDeleteDeleting] = useState(false)
  const [workspaceDeleteError, setWorkspaceDeleteError] = useState<string | null>(null)
  const workspaceDeleteOptionsRef = useRef<WorkspaceDeleteRequestOptions | undefined>(undefined)
  const workspaceDeleteSeqRef = useRef(0)

  const checkWorkspaceOwnershipSnapshotsReady = useCallback((): boolean => {
    const curSessions = sessionsStateRef.current
    const curWorkspaces = workspacesStateRef.current
    if (sessionsService?.list && (!curSessions || curSessions.phase === 'pending')) {
      return false
    }
    if (workspacesService?.list && (!curWorkspaces || curWorkspaces.phase === 'pending')) {
      return false
    }
    const clients = getClients()
    const liveBtwStatus =
      readApsisTopicStatus(clients.coreInfra, 'btw') ?? btwTopicStatusRef.current
    if (clients.btw && btwSnapshotRef.current === null && liveBtwStatus !== 'unavailable') {
      return false
    }
    if (clients.groupChat && groupChatSnapshotRef.current === null) return false
    if (clients.memory && memorySnapshotRef.current === null) return false
    if (clients.agentProfile && agentsSnapshotRef.current === null) return false
    return true
  }, [sessionsService, workspacesService, getClients])

  const inspectWorkspaceDeleteState = useCallback(
    (workspaceId: string) => {
      const navSessions = navigationSessionsRef.current
      const curSessions = sessionsStateRef.current
      const curWorkspaces = workspacesStateRef.current
      const curBtw = btwSnapshotRef.current
      const ownedSessions = collectWorkspaceOwnedSessions(navSessions, workspaceId)
      const uncertainSessionCount = countUncertainWorkspaceSessions(navSessions, workspaceId)

      const ownedNorms = new Set<string>(
        ownedSessions.map(s => normalizeApsisSessionId(s.id)).filter(Boolean),
      )
      const alreadyCountedRunningNorms = new Set<string>(
        ownedSessions
          .filter(s => Boolean(s.running))
          .map(s => normalizeApsisSessionId(s.id))
          .filter(Boolean),
      )

      // Collect unpromoted `/btw` branches attached to owned workspace parent sessions.
      const attachedBtwNorms = new Set<string>()
      let extraRunningCount = 0
      const allBtwBranches = curBtw?.branches ?? []
      for (const branch of allBtwBranches) {
        if (!branch || branch.promoted) continue
        const parentNorm = normalizeApsisSessionId(branch.parentSessionId)
        const childNorm = normalizeApsisSessionId(branch.sessionId)
        if (!parentNorm || !childNorm || !ownedNorms.has(parentNorm)) continue
        if (attachedBtwNorms.has(childNorm)) continue
        attachedBtwNorms.add(childNorm)
        const rawChild = curSessions?.byId?.[branch.sessionId] ?? curSessions?.byId?.[childNorm]
        if (branch.running || rawChild?.running) {
          if (!alreadyCountedRunningNorms.has(childNorm)) {
            alreadyCountedRunningNorms.add(childNorm)
            extraRunningCount += 1
          }
        }
      }

      // Also catch ANY running session bound to this workspace in raw `sessionsState.byId`
      // (including `blank: true && running: true` or newly created sessions).
      const wsEntry = (curWorkspaces?.items ?? []).find(ws => ws.workspaceId === workspaceId)
      const wsBoundNorms = new Set<string>(
        (wsEntry?.sessionIds ?? []).map(sid => normalizeApsisSessionId(sid)).filter(Boolean),
      )
      for (const rawSession of Object.values(curSessions?.byId ?? {})) {
        if (!rawSession || !rawSession.running) continue
        const norm = normalizeApsisSessionId(rawSession.id)
        if (!norm || alreadyCountedRunningNorms.has(norm)) continue
        if (!wsBoundNorms.has(norm)) continue
        const navMatch = navSessions.find(s => normalizeApsisSessionId(s.id) === norm)
        // Skip Daily Chat or shared Lounge groups that merely share a placeholder workspaceId.
        if (navMatch && (navMatch.modeKind === 'chat' || navMatch.isGroup)) continue
        if (isSharedGroupSessionId(rawSession.id, groupChatSnapshotRef.current)) continue
        alreadyCountedRunningNorms.add(norm)
        extraRunningCount += 1
      }

      return {
        ownedSessions,
        attachedBtwCount: attachedBtwNorms.size,
        extraRunningCount,
        uncertainSessionCount,
      }
    },
    [],
  )

  const handleRequestDeleteWorkspace = useCallback(
    (workspaceId: string, options?: WorkspaceDeleteRequestOptions) => {
      const trimmedId = workspaceId.trim()
      if (!trimmedId) return
      const wsEntry = (workspacesState?.items ?? []).find(ws => ws.workspaceId === trimmedId)
      const fallbackSession = navigationSessionsRef.current.find(s => s.workspaceId === trimmedId)
      const wsPath = wsEntry?.path?.trim() || fallbackSession?.workspacePath?.trim() || null
      const wsTitle = extractWorkspaceLabel(
        wsPath,
        wsEntry?.title ?? fallbackSession?.workspaceTitle,
        trimmedId,
      )
      workspaceDeleteOptionsRef.current = options
      setWorkspaceDeleteError(null)
      setWorkspaceDeleteDeleting(false)
      setWorkspaceDeleteTarget({
        workspaceId: trimmedId,
        title: wsTitle,
        path: wsPath,
      })
    },
    [workspacesState?.items],
  )

  const closeWorkspaceDeleteModal = useCallback(() => {
    if (workspaceDeleteDeleting) return
    workspaceDeleteSeqRef.current += 1
    workspaceDeleteOptionsRef.current = undefined
    setWorkspaceDeleteError(null)
    setWorkspaceDeleteTarget(null)
  }, [workspaceDeleteDeleting])

  const workspaceDeleteInspection = useMemo(() => {
    if (!workspaceDeleteTarget) {
      return {
        ownedSessions: [] as readonly NavigationSessionItem[],
        attachedBtwCount: 0,
        extraRunningCount: 0,
        uncertainSessionCount: 0,
      }
    }
    void sessionsState
    void workspacesState
    void btwSnapshot
    void groupChatSnapshot
    return inspectWorkspaceDeleteState(workspaceDeleteTarget.workspaceId)
  }, [
    workspaceDeleteTarget,
    navigationSessions,
    sessionsState,
    workspacesState,
    btwSnapshot,
    groupChatSnapshot,
    inspectWorkspaceDeleteState,
  ])

  const workspaceDeleteNotReadyReason = useMemo<string | null>(() => {
    if (!workspaceDeleteTarget) return null
    if (typeof workspacesService?.delete !== 'function') {
      return t('workspace.delete.serviceUnavailable')
    }
    void sessionsState
    void workspacesState
    void btwSnapshot
    void btwTopicStatus
    void groupChatSnapshot
    void memorySnapshot
    void agentsSnapshot
    if (!checkWorkspaceOwnershipSnapshotsReady()) {
      return t('workspace.delete.notReady')
    }
    return null
  }, [
    workspaceDeleteTarget,
    workspacesService,
    sessionsState,
    workspacesState,
    btwSnapshot,
    btwTopicStatus,
    groupChatSnapshot,
    memorySnapshot,
    agentsSnapshot,
    checkWorkspaceOwnershipSnapshotsReady,
    t,
  ])

  const handleConfirmDeleteWorkspace = useCallback(async () => {
    if (!workspaceDeleteTarget || workspaceDeleteDeleting) return
    const target = workspaceDeleteTarget

    if (typeof workspacesService?.delete !== 'function') {
      setWorkspaceDeleteError(t('workspace.delete.serviceUnavailable'))
      return
    }
    if (!checkWorkspaceOwnershipSnapshotsReady()) {
      setWorkspaceDeleteError(t('workspace.delete.notReady'))
      return
    }

    const initialInspection = inspectWorkspaceDeleteState(target.workspaceId)
    if (initialInspection.uncertainSessionCount > 0) {
      setWorkspaceDeleteError(
        t('workspace.delete.uncertainWarning', {
          count: initialInspection.uncertainSessionCount,
        }),
      )
      return
    }
    const liveOwned = initialInspection.ownedSessions
    const initialRunningCount =
      liveOwned.filter(s => Boolean(s.running)).length + initialInspection.extraRunningCount
    if (initialRunningCount > 0) {
      setWorkspaceDeleteError(t('workspace.delete.liveWarning', { count: initialRunningCount }))
      return
    }

    const reqSeq = ++workspaceDeleteSeqRef.current
    const onAfterDeleted = workspaceDeleteOptionsRef.current?.onDeleted
    const remainingWorkspaces = (workspacesStateRef.current?.items ?? []).filter(
      ws => ws.workspaceId !== target.workspaceId,
    )
    const nextWorkspaceId = remainingWorkspaces[0]?.workspaceId ?? null
    const deletedWsRawEntry = (workspacesStateRef.current?.items ?? []).find(
      ws => ws.workspaceId === target.workspaceId,
    )
    const targetRawSessionNorms = new Set<string>(
      (deletedWsRawEntry?.sessionIds ?? [])
        .map(sid => normalizeApsisSessionId(sid))
        .filter(Boolean),
    )

    // Snapshot foreground active session BEFORE deleting so `api-session/removed` events arriving
    // mid-batch never break post-deletion workspace recovery.
    const initialActiveNorm = normalizeApsisSessionId(activeSessionIdRef.current)
    const initialOwnedNorms = new Set<string>(
      liveOwned.map(s => normalizeApsisSessionId(s.id)).filter(Boolean),
    )
    const initialActiveWasInDeletedWs =
      Boolean(initialActiveNorm) &&
      (initialOwnedNorms.has(initialActiveNorm) ||
        (activeSessionBlankRef.current && targetRawSessionNorms.has(initialActiveNorm)))

    setWorkspaceDeleteDeleting(true)
    setWorkspaceDeleteError(null)
    workspaceDeletionInFlightRef.current = true

    const deletedNorms = new Set<string>()
    let deletedSessionCount = 0
    let failedSessionCount = 0

    try {
      // Pre-flight cascade verification: block if backend preview reports a live session or any
      // protected session (Daily Chat, Lounge group room, or session owned by another workspace).
      const protectedNorms = new Set<string>()
      for (const s of navigationSessionsRef.current) {
        const norm = normalizeApsisSessionId(s.id)
        if (!norm) continue
        if (
          s.modeKind === 'chat' ||
          s.isGroup ||
          (s.workspaceId && s.workspaceId !== target.workspaceId)
        ) {
          protectedNorms.add(norm)
        }
      }
      for (const g of groupChatSnapshotRef.current?.groups ?? []) {
        const norm = normalizeApsisSessionId(g?.sessionId)
        if (norm) protectedNorms.add(norm)
      }
      for (const gid of memorySnapshotRef.current?.groupSessionIds ?? []) {
        const norm = normalizeApsisSessionId(gid)
        if (norm) protectedNorms.add(norm)
      }

      const memClient = getClients().memory
      if (memClient && typeof memClient.previewDeleteSession === 'function') {
        for (const session of liveOwned) {
          const ownerAgentId =
            resolveSessionAgentId(session, memorySnapshotRef.current, agentsSnapshotRef.current) ??
            undefined
          const preview = await handlePreviewDeleteSession(session.id, ownerAgentId)
          if (!mountedRef.current || workspaceDeleteSeqRef.current !== reqSeq) return
          if (preview?.isLive) {
            setWorkspaceDeleteDeleting(false)
            setWorkspaceDeleteError(t('workspace.delete.liveWarning', { count: 1 }))
            return
          }
          for (const cid of preview?.cascadedSessionIds ?? []) {
            const cNorm = normalizeApsisSessionId(cid)
            if (cNorm && protectedNorms.has(cNorm)) {
              setWorkspaceDeleteDeleting(false)
              setWorkspaceDeleteError(t('workspace.delete.protectedCascadeBlocked'))
              return
            }
          }
        }
      }

      for (const session of liveOwned) {
        if (!mountedRef.current || workspaceDeleteSeqRef.current !== reqSeq) return
        const norm = normalizeApsisSessionId(session.id)
        if (norm && deletedNorms.has(norm)) continue
        const ownerAgentId =
          resolveSessionAgentId(session, memorySnapshotRef.current, agentsSnapshotRef.current) ??
          undefined
        try {
          const res = await handleDeleteSession(session.id, {
            ...(ownerAgentId ? { agentId: ownerAgentId } : {}),
            forbidLive: true,
            skipNavigateHome: true,
          })
          if (norm) deletedNorms.add(norm)
          deletedSessionCount += 1
          for (const cid of res?.cascadedSessionIds ?? []) {
            const cNorm = normalizeApsisSessionId(cid)
            if (cNorm) deletedNorms.add(cNorm)
          }
        } catch {
          failedSessionCount += 1
        }
        if (!mountedRef.current || workspaceDeleteSeqRef.current !== reqSeq) return
      }

      if (failedSessionCount > 0) {
        try {
          await sessionsService?.refresh?.()
        } catch {
          // Best-effort refresh after partial failure
        }
        if (!mountedRef.current || workspaceDeleteSeqRef.current !== reqSeq) return
        setWorkspaceDeleteDeleting(false)
        setWorkspaceDeleteError(
          deletedSessionCount > 0
            ? t('workspace.delete.partialFailed', {
                deleted: deletedSessionCount,
                failed: failedSessionCount,
              })
            : t('workspace.delete.failed'),
        )
        return
      }

      // Re-verify latest membership & running state right before removing workspace registration so
      // any session created or started mid-deletion is NEVER orphaned or stripped of its draft.
      const postDeleteInspection = inspectWorkspaceDeleteState(target.workspaceId)
      const remainingUnremovedOwned = postDeleteInspection.ownedSessions.filter(s => {
        const norm = normalizeApsisSessionId(s.id)
        return Boolean(norm) && !deletedNorms.has(norm)
      })
      const postRunningCount =
        remainingUnremovedOwned.filter(s => Boolean(s.running)).length +
        postDeleteInspection.extraRunningCount
      if (
        remainingUnremovedOwned.length > 0 ||
        postRunningCount > 0 ||
        postDeleteInspection.uncertainSessionCount > 0
      ) {
        try {
          await sessionsService?.refresh?.()
        } catch {
          // Best-effort refresh
        }
        if (!mountedRef.current || workspaceDeleteSeqRef.current !== reqSeq) return
        setWorkspaceDeleteDeleting(false)
        setWorkspaceDeleteError(t('workspace.delete.newSessionsBlocked'))
        return
      }

      // Snapshot blank sessions belonging ONLY to this workspace so drafts are cleared strictly
      // AFTER `workspacesService.delete()` succeeds.
      const blankIdsToClear = collectWorkspaceOwnedSessions(
        navigationSessionsRef.current,
        target.workspaceId,
        { includeBlank: true },
      )
        .filter(s => Boolean(s.blank) && !s.running)
        .map(s => s.id)

      await workspacesService.delete(target.workspaceId)
      if (!mountedRef.current || workspaceDeleteSeqRef.current !== reqSeq) return

      if (draftStore) {
        for (const blankId of blankIdsToClear) {
          draftStore.clearSessionDraft(blankId, { removeStorage: true })
        }
      }
      for (const blankId of blankIdsToClear) {
        clearBtwStateForParent(blankId)
      }
      clearRegisteredArtifactSessions(blankIdsToClear)

      try {
        await sessionsService?.refresh?.()
      } catch {
        // Best-effort client session list refresh
      }
      if (!mountedRef.current || workspaceDeleteSeqRef.current !== reqSeq) return

      const currentActiveNorm = normalizeApsisSessionId(activeSessionIdRef.current)
      const userSwitchedElsewhere =
        Boolean(currentActiveNorm) &&
        currentActiveNorm !== initialActiveNorm &&
        !deletedNorms.has(currentActiveNorm) &&
        !targetRawSessionNorms.has(currentActiveNorm)
      const shouldRecoverWorkspace =
        !userSwitchedElsewhere &&
        (initialActiveWasInDeletedWs ||
          (Boolean(currentActiveNorm) && deletedNorms.has(currentActiveNorm)))

      if (shouldRecoverWorkspace) {
        prevFocusedSessionIdRef.current = null
        if (posture !== 'atlas') {
          layout.selectPanel(null)
          layoutStore.setPosture('home')
        }
        if (nextWorkspaceId) {
          if (typeof uiWorkspaceService?.openWorkspace === 'function') {
            void uiWorkspaceService.openWorkspace(nextWorkspaceId)
          } else {
            void uiWorkspaceService?.startSession?.(nextWorkspaceId)
          }
        } else {
          void uiWorkspaceService?.startSession?.()
        }
      }

      onAfterDeleted?.(nextWorkspaceId)
      workspaceDeleteOptionsRef.current = undefined
      setWorkspaceDeleteDeleting(false)
      setWorkspaceDeleteTarget(null)

      const contextMenus = resolveHostService<{ notify?(text: string, success?: boolean): void }>(
        ctx,
        'contextMenus',
      )
      contextMenus?.notify?.(
        deletedSessionCount > 0
          ? t('workspace.delete.toastDone', { name: target.title, count: deletedSessionCount })
          : t('workspace.delete.toastDoneEmpty', { name: target.title }),
        true,
      )
    } catch {
      try {
        await sessionsService?.refresh?.()
      } catch {
        // Best-effort refresh on failure
      }
      if (!mountedRef.current || workspaceDeleteSeqRef.current !== reqSeq) return
      setWorkspaceDeleteDeleting(false)
      setWorkspaceDeleteError(
        deletedSessionCount > 0
          ? t('workspace.delete.partialFailed', {
              deleted: deletedSessionCount,
              failed: Math.max(1, failedSessionCount),
            })
          : t('workspace.delete.failed'),
      )
    } finally {
      if (workspaceDeleteSeqRef.current === reqSeq || !mountedRef.current) {
        workspaceDeletionInFlightRef.current = false
      }
    }
  }, [
    workspaceDeleteTarget,
    workspaceDeleteDeleting,
    workspacesService,
    checkWorkspaceOwnershipSnapshotsReady,
    inspectWorkspaceDeleteState,
    getClients,
    handlePreviewDeleteSession,
    handleDeleteSession,
    draftStore,
    sessionsService,
    posture,
    layout,
    layoutStore,
    uiWorkspaceService,
    ctx,
    t,
  ])

  const handleArchiveWorkspaceSessions = useCallback(
    async (workspaceId: string) => {
      if (!checkWorkspaceOwnershipSnapshotsReady()) {
        return {
          archivedCount: 0,
          skippedRunningCount: 0,
          failedCount: 0,
          notReady: true,
          archivedSessionIds: [],
        }
      }
      const uncertainCount = countUncertainWorkspaceSessions(
        navigationSessionsRef.current,
        workspaceId,
      )
      if (uncertainCount > 0) {
        return {
          archivedCount: 0,
          skippedRunningCount: 0,
          failedCount: 0,
          notReady: true,
          archivedSessionIds: [],
        }
      }
      const owned = collectWorkspaceOwnedSessions(navigationSessionsRef.current, workspaceId)
      const activeOwned = owned.filter(s => !s.archived)
      const archivedSessionIds: string[] = []
      let skippedRunningCount = 0
      let failedCount = 0
      for (const session of activeOwned) {
        if (!mountedRef.current) break
        const norm = normalizeApsisSessionId(session.id)
        const freshRaw =
          sessionsStateRef.current?.byId?.[session.id] ??
          (norm ? sessionsStateRef.current?.byId?.[norm] : undefined)
        if (session.running || freshRaw?.running) {
          skippedRunningCount += 1
          continue
        }
        try {
          await handleArchiveSession(session.id)
          archivedSessionIds.push(session.id)
        } catch {
          failedCount += 1
        }
      }
      return {
        archivedCount: archivedSessionIds.length,
        skippedRunningCount,
        failedCount,
        notReady: false,
        archivedSessionIds,
      }
    },
    [checkWorkspaceOwnershipSnapshotsReady, handleArchiveSession],
  )

  const workspaceActionHandlers = useMemo<WorkspaceActionHandlers>(
    () => ({
      requestDeleteWorkspace: handleRequestDeleteWorkspace,
    }),
    [handleRequestDeleteWorkspace],
  )

  // Shared high-risk partner deletion confirmation modal (2 surfaces: Companions & Memory page, 3D Star Atlas)
  const [partnerDeleteTarget, setPartnerDeleteTarget] = useState<PartnerDeleteTarget | null>(null)
  const [partnerDeleteDeleting, setPartnerDeleteDeleting] = useState(false)
  const [partnerDeleteError, setPartnerDeleteError] = useState<string | null>(null)
  const partnerDeleteOptionsRef = useRef<PartnerDeleteRequestOptions | undefined>(undefined)
  const partnerDeleteSeqRef = useRef(0)

  const inspectPartnerDeleteState = useCallback(
    (agentId: string) => {
      const navSessions = navigationSessionsRef.current
      const curSessions = sessionsStateRef.current
      const curBtw = btwSnapshotRef.current
      const curMemory = memorySnapshotRef.current
      const curAgents = agentsSnapshotRef.current
      const curGroups = groupChatSnapshotRef.current
      const curTriggers = triggersSnapshotRef.current

      const ownedSessions = collectPartnerOwnedSessions(navSessions, agentId, {
        includeBlank: false,
        includeArchived: true,
        memorySnapshot: curMemory,
        agentsSnapshot: curAgents,
        groupChatSnapshot: curGroups,
        btwSnapshot: curBtw,
      })

      const ownedNorms = new Set<string>(
        ownedSessions.map(s => normalizeApsisSessionId(s.id)).filter(Boolean),
      )
      const alreadyCountedRunningNorms = new Set<string>(
        ownedSessions
          .filter(s => Boolean(s.running))
          .map(s => normalizeApsisSessionId(s.id))
          .filter(Boolean),
      )

      const attachedBtwNorms = new Set<string>()
      let extraRunningCount = 0
      for (const branch of curBtw?.branches ?? []) {
        if (!branch || branch.promoted) continue
        const parentNorm = normalizeApsisSessionId(branch.parentSessionId)
        const childNorm = normalizeApsisSessionId(branch.sessionId)
        if (!parentNorm || !childNorm || !ownedNorms.has(parentNorm)) continue
        if (attachedBtwNorms.has(childNorm)) continue
        attachedBtwNorms.add(childNorm)
        const rawChild = curSessions?.byId?.[branch.sessionId] ?? curSessions?.byId?.[childNorm]
        if (branch.running || rawChild?.running) {
          if (!alreadyCountedRunningNorms.has(childNorm)) {
            alreadyCountedRunningNorms.add(childNorm)
            extraRunningCount += 1
          }
        }
      }

      // Also catch any running blank/new 1v1 session explicitly bound to this partner.
      for (const rawSession of Object.values(curSessions?.byId ?? {})) {
        if (!rawSession || !rawSession.running) continue
        const norm = normalizeApsisSessionId(rawSession.id)
        if (!norm || alreadyCountedRunningNorms.has(norm)) continue
        if (isSharedGroupSessionId(rawSession.id, curGroups, curMemory)) continue
        const explicitOwner = resolveExplicitSessionAgentId(
          { id: rawSession.id },
          curMemory,
          curAgents,
        )
        if (explicitOwner !== agentId) continue
        alreadyCountedRunningNorms.add(norm)
        extraRunningCount += 1
      }

      let activeBackgroundReason: string | null = null
      const busyInLounge = (curGroups?.groups ?? []).some(g => {
        const relay = g?.relay
        if (!relay) return false
        const isMember = Array.isArray(g.memberAgentIds) && g.memberAgentIds.includes(agentId)
        return (
          relay.thinkingAgentId === agentId ||
          (Array.isArray(relay.queuedAgentIds) && relay.queuedAgentIds.includes(agentId)) ||
          (isMember &&
            ((relay.phase !== undefined && relay.phase !== 'idle') ||
              Boolean(relay.activeAttemptId) ||
              (relay.pendingUserQueueSize ?? 0) > 0))
        )
      })
      if (busyInLounge) {
        activeBackgroundReason = t('partner.delete.bgSpeakingWarning')
      } else {
        const isDreaming = curMemory?.agents?.[agentId]?.dreaming?.state === 'running'
        const isTriggerRunning =
          Array.isArray(curTriggers?.runningAgentIds) &&
          curTriggers!.runningAgentIds!.includes(agentId)
        if (isDreaming || isTriggerRunning) {
          activeBackgroundReason = t('partner.delete.bgDreamingWarning')
        }
      }

      return {
        ownedSessions,
        attachedBtwCount: attachedBtwNorms.size,
        extraRunningCount,
        activeBackgroundReason,
      }
    },
    [t],
  )

  const handleRequestDeletePartner = useCallback(
    (agentId: string, options?: PartnerDeleteRequestOptions) => {
      const trimmedId = agentId.trim()
      if (!trimmedId) return
      const defaultId =
        agentsSnapshotRef.current?.defaultAgentId?.trim() ||
        memorySnapshotRef.current?.defaultAgentId?.trim() ||
        'default'
      if (trimmedId === defaultId) {
        const contextMenus = resolveHostService<{ notify?(text: string, success?: boolean): void }>(
          ctx,
          'contextMenus',
        )
        contextMenus?.notify?.(t('partner.delete.defaultProtected'), false)
        return
      }
      const profile = (agentsSnapshotRef.current?.profiles ?? []).find(
        p => p.agentId === trimmedId,
      )
      const displayName = profile?.displayName?.trim() || trimmedId
      partnerDeleteOptionsRef.current = options
      setPartnerDeleteError(null)
      setPartnerDeleteDeleting(false)
      setPartnerDeleteTarget({
        agentId: trimmedId,
        displayName,
        ...(profile?.accentColor ? { accentColor: profile.accentColor } : {}),
        ...(profile?.bio ? { bio: profile.bio } : {}),
      })
    },
    [ctx, t],
  )

  const closePartnerDeleteModal = useCallback(() => {
    if (partnerDeleteDeleting) return
    partnerDeleteSeqRef.current += 1
    partnerDeleteOptionsRef.current = undefined
    setPartnerDeleteError(null)
    setPartnerDeleteTarget(null)
  }, [partnerDeleteDeleting])

  const partnerDeleteInspection = useMemo(() => {
    if (!partnerDeleteTarget) {
      return {
        ownedSessions: [] as readonly NavigationSessionItem[],
        attachedBtwCount: 0,
        extraRunningCount: 0,
        activeBackgroundReason: null as string | null,
      }
    }
    void sessionsState
    void btwSnapshot
    void groupChatSnapshot
    void memorySnapshot
    void agentsSnapshot
    void triggersSnapshot
    return inspectPartnerDeleteState(partnerDeleteTarget.agentId)
  }, [
    partnerDeleteTarget,
    navigationSessions,
    sessionsState,
    btwSnapshot,
    groupChatSnapshot,
    memorySnapshot,
    agentsSnapshot,
    triggersSnapshot,
    inspectPartnerDeleteState,
  ])

  const partnerDeleteNotReadyReason = useMemo<string | null>(() => {
    if (!partnerDeleteTarget) return null
    const clients = getClients()
    const apClient = clients.agentProfile
    if (
      !apClient ||
      (typeof apClient.deleteProfile !== 'function' && typeof apClient.invokeAction !== 'function')
    ) {
      return t('partner.delete.serviceUnavailable')
    }
    void sessionsState
    void workspacesState
    void btwSnapshot
    void btwTopicStatus
    void groupChatSnapshot
    void memorySnapshot
    void agentsSnapshot
    void triggersSnapshot
    void triggersTopicStatus
    const liveTriggersStatus =
      readApsisTopicStatus(clients.coreInfra, 'triggers') ?? triggersTopicStatusRef.current
    const triggersBlocking =
      Boolean(clients.triggers) &&
      triggersSnapshotRef.current === null &&
      liveTriggersStatus !== 'unavailable'
    if (!checkWorkspaceOwnershipSnapshotsReady() || triggersBlocking) {
      return t('partner.delete.notReady')
    }
    const curProfiles = agentsSnapshotRef.current?.profiles
    if (
      Array.isArray(curProfiles) &&
      !curProfiles.some(p => p.agentId === partnerDeleteTarget.agentId)
    ) {
      return t('partner.delete.missingPartner')
    }
    return null
  }, [
    partnerDeleteTarget,
    getClients,
    sessionsState,
    workspacesState,
    btwSnapshot,
    btwTopicStatus,
    groupChatSnapshot,
    memorySnapshot,
    agentsSnapshot,
    triggersSnapshot,
    triggersTopicStatus,
    checkWorkspaceOwnershipSnapshotsReady,
    t,
  ])

  const handleConfirmDeletePartner = useCallback(
    async (opts: { readonly purgeMemory: boolean }) => {
      if (!partnerDeleteTarget || partnerDeleteDeleting) return
      const target = partnerDeleteTarget
      const clients = getClients()
      const apClient = clients.agentProfile
      if (
        !apClient ||
        (typeof apClient.deleteProfile !== 'function' && typeof apClient.invokeAction !== 'function')
      ) {
        setPartnerDeleteError(t('partner.delete.serviceUnavailable'))
        return
      }
      const liveTriggersStatus =
        readApsisTopicStatus(clients.coreInfra, 'triggers') ?? triggersTopicStatusRef.current
      const triggersBlocking =
        Boolean(clients.triggers) &&
        triggersSnapshotRef.current === null &&
        liveTriggersStatus !== 'unavailable'
      if (!checkWorkspaceOwnershipSnapshotsReady() || triggersBlocking) {
        setPartnerDeleteError(t('partner.delete.notReady'))
        return
      }
      const curProfiles = agentsSnapshotRef.current?.profiles
      if (Array.isArray(curProfiles) && !curProfiles.some(p => p.agentId === target.agentId)) {
        setPartnerDeleteError(t('partner.delete.missingPartner'))
        return
      }

      const defaultId =
        agentsSnapshotRef.current?.defaultAgentId?.trim() ||
        memorySnapshotRef.current?.defaultAgentId?.trim() ||
        'default'
      if (target.agentId === defaultId) {
        setPartnerDeleteError(t('partner.delete.defaultProtected'))
        return
      }

      const initialInspection = inspectPartnerDeleteState(target.agentId)
      const liveOwned = initialInspection.ownedSessions
      const initialRunningCount =
        liveOwned.filter(s => Boolean(s.running)).length + initialInspection.extraRunningCount
      if (initialRunningCount > 0) {
        setPartnerDeleteError(t('partner.delete.liveWarning', { count: initialRunningCount }))
        return
      }
      if (initialInspection.activeBackgroundReason) {
        setPartnerDeleteError(initialInspection.activeBackgroundReason)
        return
      }

      const reqSeq = ++partnerDeleteSeqRef.current
      const onAfterDeleted = partnerDeleteOptionsRef.current?.onDeleted
      const initialActiveNorm = normalizeApsisSessionId(activeSessionIdRef.current)
      const initialOwnedNorms = new Set<string>(
        liveOwned.map(s => normalizeApsisSessionId(s.id)).filter(Boolean),
      )
      const initialActiveExplicitOwner = activeSessionIdRef.current
        ? resolveExplicitSessionAgentId(
            { id: activeSessionIdRef.current, explicitAgentId: null },
            memorySnapshotRef.current,
            agentsSnapshotRef.current,
          )
        : null
      const initialActiveWasInDeletedPartner =
        Boolean(initialActiveNorm) &&
        (initialOwnedNorms.has(initialActiveNorm) || initialActiveExplicitOwner === target.agentId)

      setPartnerDeleteDeleting(true)
      setPartnerDeleteError(null)
      partnerDeletionInFlightRef.current = true

      const deletedNorms = new Set<string>()
      let deletedSessionCount = 0
      let failedSessionCount = 0
      let firstSessionError: string | null = null

      try {
        // P1-03 & P1-05: Execute backend preflight (profile existence, optimistic updatedAt token,
        // store writability, containment/symlink checks, and cross-service idle checks) BEFORE deleting any 1v1 session!
        let expectedUpdatedAt: string | undefined
        if (typeof apClient.preflightDeleteProfile === 'function') {
          const preflight = await apClient.preflightDeleteProfile(target.agentId, {
            purgeMemory: opts.purgeMemory,
          })
          if (!mountedRef.current || partnerDeleteSeqRef.current !== reqSeq) return
          expectedUpdatedAt = preflight?.expectedUpdatedAt
        } else if (typeof apClient.invokeAction === 'function') {
          const preflight = await apClient.invokeAction<{ readonly expectedUpdatedAt?: string }>(
            {
              action: 'preflight_delete_profile',
              agentId: target.agentId,
              purgeMemory: opts.purgeMemory,
            },
            { skipRefresh: true },
          )
          if (!mountedRef.current || partnerDeleteSeqRef.current !== reqSeq) return
          expectedUpdatedAt = preflight?.expectedUpdatedAt
        }

        // P0-02: Pre-flight cascade verification — block if any owned session is live, affects
        // another partner (`preview.affectedAgentIds`), or cascades into a Lounge group / other partner.
        const protectedNorms = new Set<string>()
        for (const s of navigationSessionsRef.current) {
          const norm = normalizeApsisSessionId(s.id)
          if (!norm) continue
          const explicitOwner = resolveExplicitSessionAgentId(
            s,
            memorySnapshotRef.current,
            agentsSnapshotRef.current,
          )
          if (s.isGroup || (explicitOwner && explicitOwner !== target.agentId)) {
            protectedNorms.add(norm)
          }
        }
        for (const g of groupChatSnapshotRef.current?.groups ?? []) {
          const norm = normalizeApsisSessionId(g?.sessionId)
          if (norm) protectedNorms.add(norm)
        }
        for (const gid of memorySnapshotRef.current?.groupSessionIds ?? []) {
          const norm = normalizeApsisSessionId(gid)
          if (norm) protectedNorms.add(norm)
        }

        const memClient = getClients().memory
        if (memClient && typeof memClient.previewDeleteSession === 'function') {
          for (const session of liveOwned) {
            const preview = await handlePreviewDeleteSession(session.id, target.agentId)
            if (!mountedRef.current || partnerDeleteSeqRef.current !== reqSeq) return
            if (preview?.isLive) {
              setPartnerDeleteDeleting(false)
              setPartnerDeleteError(t('partner.delete.liveWarning', { count: 1 }))
              return
            }
            const affectedOtherPartner = (preview?.affectedAgentIds ?? []).some(
              affId => typeof affId === 'string' && affId.trim() !== '' && affId !== target.agentId,
            )
            if (affectedOtherPartner) {
              setPartnerDeleteDeleting(false)
              setPartnerDeleteError(t('partner.delete.protectedCascadeBlocked'))
              return
            }
            for (const cid of preview?.cascadedSessionIds ?? []) {
              const cNorm = normalizeApsisSessionId(cid)
              if (cNorm && protectedNorms.has(cNorm)) {
                setPartnerDeleteDeleting(false)
                setPartnerDeleteError(t('partner.delete.protectedCascadeBlocked'))
                return
              }
            }
          }
        }

        // Delete all owned 1v1 sessions with strict backend ownership & no-group constraints + `preserveMemory: true`.
        // P1-03: Abort the batch immediately on the first session failure instead of continuing blindly.
        for (const session of liveOwned) {
          if (!mountedRef.current || partnerDeleteSeqRef.current !== reqSeq) return
          const norm = normalizeApsisSessionId(session.id)
          if (norm && deletedNorms.has(norm)) continue
          try {
            const res = await handleDeleteSession(session.id, {
              agentId: target.agentId,
              expectedOwnerAgentId: target.agentId,
              disallowGroup: true,
              forbidLive: true,
              skipNavigateHome: true,
              preserveMemory: true,
            })
            if (norm) deletedNorms.add(norm)
            deletedSessionCount += 1
            for (const cid of res?.cascadedSessionIds ?? []) {
              const cNorm = normalizeApsisSessionId(cid)
              if (cNorm) deletedNorms.add(cNorm)
            }
          } catch (err) {
            failedSessionCount += 1
            firstSessionError = err instanceof Error && err.message.trim() ? err.message.trim() : null
            break
          }
          if (!mountedRef.current || partnerDeleteSeqRef.current !== reqSeq) return
        }

        if (failedSessionCount > 0) {
          try {
            await sessionsService?.refresh?.()
          } catch {
            // Best-effort refresh
          }
          if (!mountedRef.current || partnerDeleteSeqRef.current !== reqSeq) return
          setPartnerDeleteDeleting(false)
          setPartnerDeleteError(
            deletedSessionCount > 0
              ? t('partner.delete.partialFailed', {
                  deleted: deletedSessionCount,
                  failed: failedSessionCount,
                })
              : (firstSessionError ?? t('partner.delete.failed')),
          )
          return
        }

        // Re-verify no new / running sessions appeared mid-batch before removing partner profile.
        const postInspection = inspectPartnerDeleteState(target.agentId)
        const remainingOwned = postInspection.ownedSessions.filter(s => {
          const norm = normalizeApsisSessionId(s.id)
          return Boolean(norm) && !deletedNorms.has(norm)
        })
        const postRunningCount =
          remainingOwned.filter(s => Boolean(s.running)).length + postInspection.extraRunningCount
        if (
          remainingOwned.length > 0 ||
          postRunningCount > 0 ||
          Boolean(postInspection.activeBackgroundReason)
        ) {
          try {
            await sessionsService?.refresh?.()
          } catch {
            // Best-effort refresh
          }
          if (!mountedRef.current || partnerDeleteSeqRef.current !== reqSeq) return
          setPartnerDeleteDeleting(false)
          setPartnerDeleteError(
            postInspection.activeBackgroundReason ?? t('partner.delete.newSessionsBlocked'),
          )
          return
        }

        // Collect blank sessions explicitly bound to this partner so drafts & bindings are cleaned up.
        const blankIdsToClear = collectPartnerOwnedSessions(
          navigationSessionsRef.current,
          target.agentId,
          {
            includeBlank: true,
            includeArchived: true,
            memorySnapshot: memorySnapshotRef.current,
            agentsSnapshot: agentsSnapshotRef.current,
            groupChatSnapshot: groupChatSnapshotRef.current,
            btwSnapshot: btwSnapshotRef.current,
          },
        )
          .filter(s => Boolean(s.blank) && !s.running)
          .map(s => s.id)

        const deleteRes =
          typeof apClient.deleteProfile === 'function'
            ? await apClient.deleteProfile(target.agentId, {
                purgeMemory: opts.purgeMemory,
                ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
              })
            : await apClient.invokeAction!<{
                readonly deletedAgentId: string
                readonly activeAgentId: string
                readonly memoryPurged?: boolean
                readonly memoryPurgeError?: string
                readonly agentDirPurgeError?: string
              }>({
                action: 'delete_profile',
                agentId: target.agentId,
                purgeMemory: opts.purgeMemory,
                ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
              })
        if (!mountedRef.current || partnerDeleteSeqRef.current !== reqSeq) return

        const nextFallbackAgentId = deleteRes?.activeAgentId ?? defaultId
        if (draftStore) {
          for (const blankId of blankIdsToClear) {
            draftStore.clearSessionDraft(blankId, { removeStorage: true })
          }
        }
        for (const blankId of blankIdsToClear) {
          clearBtwStateForParent(blankId)
        }
        clearRegisteredArtifactSessions(blankIdsToClear)
        // P1-06: Rebind any surviving blank sessions that were bound to the deleted partner back to
        // the fallback active/default partner so sending a message later never resurrects the deleted partition.
        for (const blankId of blankIdsToClear) {
          try {
            await apClient.bindSession?.(blankId, nextFallbackAgentId)
          } catch {
            // Best-effort blank-session rebind
          }
        }

        try {
          await Promise.allSettled([
            sessionsService?.refresh?.() ?? Promise.resolve(),
            memClient?.refresh?.() ?? Promise.resolve(),
            apClient.refresh?.() ?? Promise.resolve(),
          ])
        } catch {
          // Best-effort refresh
        }
        if (!mountedRef.current || partnerDeleteSeqRef.current !== reqSeq) return

        const currentActiveNorm = normalizeApsisSessionId(activeSessionIdRef.current)
        const blankClearNorms = new Set(
          blankIdsToClear.map(id => normalizeApsisSessionId(id)).filter(Boolean),
        )
        const userSwitchedElsewhere =
          Boolean(currentActiveNorm) &&
          currentActiveNorm !== initialActiveNorm &&
          !deletedNorms.has(currentActiveNorm) &&
          !blankClearNorms.has(currentActiveNorm)
        const shouldRecoverForeground =
          !userSwitchedElsewhere &&
          (initialActiveWasInDeletedPartner ||
            (Boolean(currentActiveNorm) &&
              (deletedNorms.has(currentActiveNorm) || blankClearNorms.has(currentActiveNorm))))

        const isViewingMemoryPage =
          activePanelId === 'apsis-memory' ||
          activePanelId === 'memory' ||
          activePanelId === 'memory-profiles'
        if (shouldRecoverForeground) {
          prevFocusedSessionIdRef.current = null
          if (posture !== 'atlas' && !isViewingMemoryPage) {
            layout.selectPanel(null)
            layoutStore.setPosture('home')
            void uiWorkspaceService?.startSession?.()
          }
        }

        onAfterDeleted?.(deleteRes?.activeAgentId ?? defaultId)
        partnerDeleteOptionsRef.current = undefined
        setPartnerDeleteDeleting(false)
        setPartnerDeleteTarget(null)

        const contextMenus = resolveHostService<{ notify?(text: string, success?: boolean): void }>(
          ctx,
          'contextMenus',
        )
        const purgeWarnError = deleteRes?.memoryPurgeError || deleteRes?.agentDirPurgeError
        if (opts.purgeMemory && purgeWarnError) {
          contextMenus?.notify?.(
            t('partner.delete.memoryPurgeWarn', {
              name: target.displayName,
              error: purgeWarnError,
            }),
            false,
          )
        } else if (opts.purgeMemory) {
          contextMenus?.notify?.(
            deletedSessionCount > 0
              ? t('partner.delete.toastDonePurged', {
                  name: target.displayName,
                  count: deletedSessionCount,
                })
              : t('partner.delete.toastDonePurgedEmpty', { name: target.displayName }),
            true,
          )
        } else {
          contextMenus?.notify?.(
            deletedSessionCount > 0
              ? t('partner.delete.toastDoneRetained', {
                  name: target.displayName,
                  count: deletedSessionCount,
                })
              : t('partner.delete.toastDoneRetainedEmpty', { name: target.displayName }),
            true,
          )
        }
      } catch (err) {
        try {
          await sessionsService?.refresh?.()
        } catch {
          // Best-effort refresh
        }
        if (!mountedRef.current || partnerDeleteSeqRef.current !== reqSeq) return
        setPartnerDeleteDeleting(false)
        setPartnerDeleteError(
          err instanceof Error && err.message.trim()
            ? err.message
            : deletedSessionCount > 0
              ? t('partner.delete.partialFailed', {
                  deleted: deletedSessionCount,
                  failed: Math.max(1, failedSessionCount),
                })
              : t('partner.delete.failed'),
        )
      } finally {
        if (partnerDeleteSeqRef.current === reqSeq || !mountedRef.current) {
          partnerDeletionInFlightRef.current = false
        }
      }
    },
    [
      partnerDeleteTarget,
      partnerDeleteDeleting,
      getClients,
      checkWorkspaceOwnershipSnapshotsReady,
      inspectPartnerDeleteState,
      handlePreviewDeleteSession,
      handleDeleteSession,
      draftStore,
      sessionsService,
      activePanelId,
      posture,
      layout,
      layoutStore,
      uiWorkspaceService,
      ctx,
      t,
    ],
  )

  const handleArchivePartnerSessions = useCallback(
    async (agentId: string) => {
      if (!checkWorkspaceOwnershipSnapshotsReady()) {
        return {
          archivedCount: 0,
          skippedRunningCount: 0,
          failedCount: 0,
          notReady: true,
          archivedSessionIds: [],
        }
      }
      const activeOwned = collectPartnerOwnedSessions(navigationSessionsRef.current, agentId, {
        includeBlank: false,
        includeArchived: false,
        memorySnapshot: memorySnapshotRef.current,
        agentsSnapshot: agentsSnapshotRef.current,
        groupChatSnapshot: groupChatSnapshotRef.current,
        btwSnapshot: btwSnapshotRef.current,
      })
      const archivedSessionIds: string[] = []
      let skippedRunningCount = 0
      let failedCount = 0
      for (const session of activeOwned) {
        if (!mountedRef.current) break
        const norm = normalizeApsisSessionId(session.id)
        const freshRaw =
          sessionsStateRef.current?.byId?.[session.id] ??
          (norm ? sessionsStateRef.current?.byId?.[norm] : undefined)
        if (session.running || freshRaw?.running) {
          skippedRunningCount += 1
          continue
        }
        try {
          await handleArchiveSession(session.id)
          archivedSessionIds.push(session.id)
        } catch {
          failedCount += 1
        }
      }
      return {
        archivedCount: archivedSessionIds.length,
        skippedRunningCount,
        failedCount,
        notReady: false,
        archivedSessionIds,
      }
    },
    [checkWorkspaceOwnershipSnapshotsReady, handleArchiveSession],
  )

  const handleArchiveLoungeRooms = useCallback(async () => {
    if (!checkWorkspaceOwnershipSnapshotsReady()) {
      return {
        archivedCount: 0,
        skippedRunningCount: 0,
        failedCount: 0,
        notReady: true,
        archivedSessionIds: [],
      }
    }
    const archivedNorms = new Set<string>()
    for (const sid of workspacesStateRef.current?.archivedSessionIds ?? []) {
      const norm = normalizeApsisSessionId(sid)
      if (norm) archivedNorms.add(norm)
    }
    const initialGroups = groupChatSnapshotRef.current?.groups ?? []
    const archivedSessionIds: string[] = []
    let skippedRunningCount = 0
    let failedCount = 0
    for (const room of initialGroups) {
      if (!mountedRef.current) break
      const sid = room?.sessionId?.trim()
      if (!sid) continue
      const norm = normalizeApsisSessionId(sid)
      if (!norm || archivedNorms.has(norm)) continue
      // P2-05: Re-read latest room & session live state right before archiving each room, and
      // honor the full orchestrator busy semantics (compacting, routing, speaking, queued speakers, pending user queue).
      const freshRoom =
        (groupChatSnapshotRef.current?.groups ?? []).find(
          g => normalizeApsisSessionId(g?.sessionId) === norm,
        ) ?? room
      const byId = sessionsStateRef.current?.byId ?? {}
      const rawSession = byId[sid] ?? byId[norm]
      const relay = freshRoom.relay
      const isRoomBusy =
        Boolean(relay?.thinkingAgentId) ||
        Boolean(relay?.activeAttemptId) ||
        (relay?.phase !== undefined && relay.phase !== 'idle') ||
        (relay?.queuedAgentIds?.length ?? 0) > 0 ||
        (relay?.pendingUserQueueSize ?? 0) > 0 ||
        Boolean(rawSession?.running)
      if (isRoomBusy) {
        skippedRunningCount += 1
        continue
      }
      try {
        await handleArchiveSession(sid)
        archivedSessionIds.push(sid)
      } catch {
        failedCount += 1
      }
    }
    return {
      archivedCount: archivedSessionIds.length,
      skippedRunningCount,
      failedCount,
      notReady: false,
      archivedSessionIds,
    }
  }, [checkWorkspaceOwnershipSnapshotsReady, handleArchiveSession])

  const partnerActionHandlers = useMemo<PartnerActionHandlers>(
    () => ({
      requestDeletePartner: handleRequestDeletePartner,
    }),
    [handleRequestDeletePartner],
  )

  const sessionActionModalsContent = (
    <>
      <ApsisSessionRenameModal
        sessionId={headerRenameSession?.id ?? null}
        initialTitle={headerRenameSession?.title?.trim() ?? ''}
        onSubmit={submitHeaderRenameModal}
        onCancel={closeHeaderRenameModal}
        themeAttr={resolveShellThemeAttr()}
        t={t}
      />
      <ApsisSessionDeleteModal
        state={headerDeleteModal}
        sessionTitleById={sessionTitleById}
        onCancel={closeHeaderDeleteModal}
        onConfirm={confirmHeaderDeleteModal}
        themeAttr={resolveShellThemeAttr()}
        t={t}
      />
      <ApsisWorkspaceDeleteModal
        target={workspaceDeleteTarget}
        ownedSessions={workspaceDeleteInspection.ownedSessions}
        extraRunningCount={workspaceDeleteInspection.extraRunningCount}
        attachedBtwCount={workspaceDeleteInspection.attachedBtwCount}
        uncertainSessionCount={workspaceDeleteInspection.uncertainSessionCount}
        notReadyReason={workspaceDeleteNotReadyReason}
        deleting={workspaceDeleteDeleting}
        errorMessage={workspaceDeleteError}
        onCancel={closeWorkspaceDeleteModal}
        onConfirm={handleConfirmDeleteWorkspace}
        themeAttr={resolveShellThemeAttr()}
        t={t}
      />
      <ApsisPartnerDeleteModal
        target={partnerDeleteTarget}
        ownedSessions={partnerDeleteInspection.ownedSessions}
        extraRunningCount={partnerDeleteInspection.extraRunningCount}
        attachedBtwCount={partnerDeleteInspection.attachedBtwCount}
        activeBackgroundReason={partnerDeleteInspection.activeBackgroundReason}
        notReadyReason={partnerDeleteNotReadyReason}
        deleting={partnerDeleteDeleting}
        errorMessage={partnerDeleteError}
        onCancel={closePartnerDeleteModal}
        onConfirm={handleConfirmDeletePartner}
        themeAttr={resolveShellThemeAttr()}
        t={t}
      />
    </>
  )

  const activeRailId = useMemo<LeftRailActiveId>(() => {
    if (posture === 'atlas') return 'atlas'
    if (activePanelId === 'settings' || activePanelId === 'apsis-settings') return 'settings'
    if (
      activePanelId === 'apsis-memory' ||
      activePanelId === 'memory' ||
      activePanelId === 'memory-profiles'
    ) {
      return 'memory'
    }
    if (activePanelId === 'apsis-lounge' || activePanelId === 'lounge' || activePanelId === 'group-chat') {
      return 'lounge'
    }
    if (isWorkshopHostPanel(activePanelId)) {
      return 'workshop'
    }
    if (posture === 'home' || activeSessionBlank) return 'home'
    if (activeCharacterId) return `character:${activeCharacterId}`
    return 'home'
  }, [posture, activePanelId, activeSessionBlank, activeCharacterId])

  // W-20: Click (or Enter/Space) the active top-left session title to open the shared rename modal,
  // strictly guarded against blank sessions, subagent sessions, ancestor crumbs, and zero-residue teardown.
  const activeHostSessionOrigin = activeHostSession?.origin
  const activeHostSessionTitle =
    activeHostSession?.displayTitle?.trim() || activeHostSession?.title?.trim() || ''

  useEffect(() => {
    const shellEl = shellRef.current
    if (
      !shellEl ||
      posture !== 'focus' ||
      activePanelId !== null ||
      !activeSessionId ||
      activeSessionBlank ||
      activeHostSessionOrigin === 'subagent'
    ) {
      return
    }
    const mainEl = shellEl.querySelector<HTMLElement>('[data-apsis-slot="main"]')
    if (!mainEl) return

    interface BoundTitleHandle {
      readonly el: HTMLElement
      readonly prevTitle: string | null
      readonly prevRole: string | null
      readonly prevTabIndex: string | null
      readonly prevAriaLabel: string | null
      readonly disposeListeners: () => void
    }

    let bound: BoundTitleHandle | null = null
    const renameHint = t('header.session.clickToRename')

    const triggerRename = (): void => {
      const currentId = activeSessionIdRef.current
      if (!currentId) return
      const matched =
        navigationSessionsRef.current.find(
          item =>
            item.id === currentId ||
            normalizeApsisSessionId(item.id) === normalizeApsisSessionId(currentId),
        ) ?? null
      const liveText = (bound?.el.textContent ?? '').trim()
      const session: NavigationSessionItem = matched ?? {
        id: currentId,
        title: activeHostSessionTitle || liveText || t('drawer.untitled'),
      }
      openHeaderRenameModal(session)
    }

    const restoreAttr = (el: HTMLElement, name: string, prev: string | null): void => {
      if (prev === null) {
        el.removeAttribute(name)
      } else {
        el.setAttribute(name, prev)
      }
    }

    const detachBound = (): void => {
      if (!bound) return
      const current = bound
      bound = null
      current.disposeListeners()
      current.el.removeAttribute('data-apsis-renamable-title')
      restoreAttr(current.el, 'title', current.prevTitle)
      restoreAttr(current.el, 'role', current.prevRole)
      restoreAttr(current.el, 'tabindex', current.prevTabIndex)
      restoreAttr(current.el, 'aria-label', current.prevAriaLabel)
    }

    const syncTitleBinding = (): void => {
      const target = findRenamableHeaderTitleElement(mainEl)
      if (bound && bound.el === target) {
        if (bound.el.getAttribute('title') !== renameHint) {
          bound.el.setAttribute('title', renameHint)
        }
        if (bound.el.getAttribute('aria-label') !== renameHint) {
          bound.el.setAttribute('aria-label', renameHint)
        }
        return
      }
      detachBound()
      if (!target) return

      const prevTitle = target.getAttribute('title')
      const prevRole = target.getAttribute('role')
      const prevTabIndex = target.getAttribute('tabindex')
      const prevAriaLabel = target.getAttribute('aria-label')

      target.setAttribute('data-apsis-renamable-title', 'true')
      target.setAttribute('title', renameHint)
      target.setAttribute('role', 'button')
      target.setAttribute('tabindex', '0')
      target.setAttribute('aria-label', renameHint)

      const onClick = (event: MouseEvent): void => {
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        ) {
          return
        }
        const selectionText =
          typeof window !== 'undefined' && typeof window.getSelection === 'function'
            ? (window.getSelection()?.toString() ?? '').trim()
            : ''
        if (selectionText.length > 0) return
        event.preventDefault()
        event.stopPropagation()
        triggerRename()
      }

      const onKeyDown = (event: KeyboardEvent): void => {
        if (
          event.defaultPrevented ||
          event.isComposing ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey
        ) {
          return
        }
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        event.stopPropagation()
        triggerRename()
      }

      target.addEventListener('click', onClick)
      target.addEventListener('keydown', onKeyDown)

      bound = {
        el: target,
        prevTitle,
        prevRole,
        prevTabIndex,
        prevAriaLabel,
        disposeListeners: () => {
          target.removeEventListener('click', onClick)
          target.removeEventListener('keydown', onKeyDown)
        },
      }
    }

    syncTitleBinding()
    let observer: MutationObserver | null = null
    let titleRafId: number | null = null
    if (typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver((records) => {
        if (bound?.el.isConnected) {
          const touchesHeader = records.some((record) => {
            const target = record.target
            if (!target || target.nodeType !== 1) return true
            const el = target as Element
            if (typeof el.closest !== 'function') return true
            return el.closest('[data-chat-flow]') === null
          })
          if (!touchesHeader) return
        }
        if (typeof requestAnimationFrame !== 'function') {
          syncTitleBinding()
          return
        }
        if (titleRafId !== null) return
        titleRafId = requestAnimationFrame(() => {
          titleRafId = null
          syncTitleBinding()
        })
      })
      observer.observe(mainEl, { childList: true, subtree: true })
    }

    return () => {
      observer?.disconnect()
      if (titleRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(titleRafId)
      }
      detachBound()
    }
  }, [
    shellRef,
    posture,
    activePanelId,
    activeSessionId,
    activeSessionBlank,
    activeHostSessionOrigin,
    activeHostSessionTitle,
    openHeaderRenameModal,
    t,
  ])

  // Long code block sticky manual folding manager (zero residue on unmount; default-folded in single-chat & Lounge streams)
  useEffect(() => {
    const shellEl = shellRef.current
    if (!shellEl) return
    const controller = attachLongCodeFoldManager(shellEl, {
      t,
      defaultFolded: true,
      shouldDefaultFold: isChatStreamCodeBlock,
    })
    return () => {
      controller.dispose()
    }
  }, [shellRef, t])

  // UX-3: Approval card keyboard ergonomics (auto-focus `[data-approval-scroll]` once per live requestKey
  // only from neutral focus without open modals, plus quiet Esc/Enter keycap hints; 100% zero residue on dispose).
  useEffect(() => {
    const shellEl = shellRef.current
    if (!shellEl) return
    return attachApprovalKeyboardBridge(shellEl)
  }, [shellRef])

  // UX-3: Sanitize native body-portaled writer-held Toast branding (`DSH` / `dsh web` -> Apsis) while shell is active.
  useEffect(() => attachNativeBrandingSanitizer(t), [t])

  // Low 1: Live streaming ink character fade-in (0fps when idle/off, 100% cleared on stop/unmount)
  useEffect(() => {
    const shellEl = shellRef.current
    if (
      !shellEl ||
      posture !== 'focus' ||
      !activeSessionRunning ||
      effectiveMotionLevel === 'off'
    ) {
      return
    }
    const mainEl = shellEl.querySelector<HTMLElement>('[data-apsis-slot="main"]')
    if (!mainEl) return
    return attachLiveInkFadeBridge(mainEl, { reducedMotion: false })
  }, [shellRef, posture, activeSessionRunning, activeSessionId, effectiveMotionLevel])

  // Live Edge Outline scanner + DOM pending-interaction detector inside `[data-apsis-slot='main']`
  const [outlineItems, setOutlineItems] = useState<readonly EdgeOutlineTurnItem[]>([])
  const [scrollContainerEl, setScrollContainerEl] = useState<HTMLElement | null>(null)
  const [hasDomPendingInteraction, setHasDomPendingInteraction] = useState(false)

  useEffect(() => {
    const shellEl = shellRef.current
    if (!shellEl) {
      setOutlineItems([])
      setScrollContainerEl(null)
      setHasDomPendingInteraction(false)
      return
    }
    const mainEl = shellEl.querySelector<HTMLElement>('[data-apsis-slot="main"]')
    if (!mainEl) return

    const overlayStampedEls = new Set<HTMLElement>()

    const clearOverlayStamped = (): void => {
      for (const el of overlayStampedEls) {
        el.removeAttribute('data-apsis-has-overlay')
      }
      overlayStampedEls.clear()
    }

    const syncComposerOverlayAttrs = (): void => {
      const hasComposerOverlay = Boolean(mainEl.querySelector('[data-conversation-composer-overlay]'))
      const targets = [
        mainEl.querySelector<HTMLElement>('[data-phase="active"]'),
        mainEl.querySelector<HTMLElement>('[data-conversation-content]'),
        mainEl.querySelector<HTMLElement>('[data-conversation-scroll]'),
      ].filter((el): el is HTMLElement => el !== null)
      const targetSet = new Set(targets)
      for (const prev of [...overlayStampedEls]) {
        if (!hasComposerOverlay || !targetSet.has(prev)) {
          prev.removeAttribute('data-apsis-has-overlay')
          overlayStampedEls.delete(prev)
        }
      }
      if (hasComposerOverlay) {
        for (const el of targets) {
          if (el.getAttribute('data-apsis-has-overlay') !== 'true') {
            el.setAttribute('data-apsis-has-overlay', 'true')
          }
          overlayStampedEls.add(el)
        }
      }
    }

    const syncMainDom = (): void => {
      syncComposerOverlayAttrs()
      const pendingOverlayPresent = Boolean(mainEl.querySelector(PENDING_INTERACTION_DOM_SELECTOR))
      setHasDomPendingInteraction(prev => (prev === pendingOverlayPresent ? prev : pendingOverlayPresent))

      if (posture !== 'focus') {
        setOutlineItems(prev => (prev.length === 0 ? prev : []))
        setScrollContainerEl(prev => (prev === null ? prev : null))
        return
      }

      const scrollEl = mainEl.querySelector<HTMLElement>('[data-conversation-scroll]')
      setScrollContainerEl(prev => (prev === scrollEl ? prev : scrollEl))
      const next = collectTurnOutlineFromDom(mainEl)
      setOutlineItems(prev => {
        if (
          prev.length === next.length &&
          prev.every(
            (item, idx) =>
              item.turn === next[idx]?.turn &&
              item.anchorKey === next[idx]?.anchorKey &&
              item.prompt === next[idx]?.prompt,
          )
        ) {
          return prev
        }
        return next
      })
    }

    syncMainDom()
    if (typeof MutationObserver === 'undefined') {
      return () => {
        clearOverlayStamped()
      }
    }
    let rafId: number | null = null
    const observer = new MutationObserver((records) => {
      // Ignore step-disclosure expand/collapse mutations inside long process chains so toggling
      // any of 100+ steps schedules zero DOM-wide outline scans.
      const relevant = records.some((record) => {
        const target = record.target
        if (!target || target.nodeType !== 1) return true
        const el = target as Element
        if (typeof el.closest !== 'function') return true
        if (
          record.type === 'attributes' &&
          (record.attributeName === 'data-conversation-composer-overlay' ||
            record.attributeName === 'data-pending-interaction')
        ) {
          return true
        }
        return el.closest('[data-step-process-body], [data-tool], [data-variant="think"]') === null
      })
      if (!relevant) return
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        syncMainDom()
      })
    })
    observer.observe(mainEl, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'data-chat-flow-kind',
        'data-chat-turn',
        'data-apsis-superseded-turn',
        'data-conversation-composer-overlay',
        'data-pending-interaction',
        'data-content-phase',
        'data-phase',
      ],
    })

    return () => {
      observer.disconnect()
      if (rafId !== null) cancelAnimationFrame(rafId)
      clearOverlayStamped()
    }
  }, [shellRef, posture, activeSessionId])

  const resolveOutlineTurnElement = useCallback(
    (item: EdgeOutlineTurnItem): HTMLElement | null => {
      const scopeRoot =
        scrollContainerEl ??
        shellRef.current?.querySelector<HTMLElement>('[data-apsis-slot="main"]') ??
        null
      return resolveTurnElementFromDom(scopeRoot, item)
    },
    [scrollContainerEl, shellRef],
  )

  // Bottom tri-state ambient aura (non-intrusive danger > warn > done > idle)
  const prevRunningTasksRef = useRef(0)
  const [doneFlashActive, setDoneFlashActive] = useState(false)
  const runningTasksCount = (coreInfraSnapshot?.scheduler?.runningTasks ?? []).filter(
    task => !isInternalBackgroundTask(task),
  ).length

  useEffect(() => {
    const prev = prevRunningTasksRef.current
    prevRunningTasksRef.current = runningTasksCount
    if (prev > 0 && runningTasksCount === 0) {
      setDoneFlashActive(true)
    }
  }, [runningTasksCount])

  const hasPendingInteraction = useMemo(
    () =>
      hasDomPendingInteraction ||
      hasSessionPendingInteraction(pendingInteractionsMap, activeSessionId),
    [hasDomPendingInteraction, pendingInteractionsMap, activeSessionId],
  )

  const auraState: AmbientAuraState = useMemo(
    () =>
      resolveAmbientAuraState({
        hasError: Boolean(hasSlotError || memorySnapshot?.lastError || agentsSnapshot?.lastError),
        hasPendingInteraction,
        doneFlashActive,
      }),
    [
      hasSlotError,
      memorySnapshot?.lastError,
      agentsSnapshot?.lastError,
      hasPendingInteraction,
      doneFlashActive,
    ],
  )

  const handleDoneAutoFade = useCallback(() => {
    setDoneFlashActive(false)
  }, [])

  const onboardingState = useOptionalObservable(onboardingController?.store)
  const showModelSetupInRail = Boolean(onboardingState?.needsModel)
  const modelSetupOpen = Boolean(
    onboardingState?.needsModel &&
      onboardingState.presentation === 'open' &&
      posture !== 'page' &&
      posture !== 'atlas',
  )
  const handleSelectModelSetup = useCallback(() => {
    if (!onboardingController) return
    if (posture === 'page' || posture === 'atlas') {
      handleSelectHome()
      onboardingController.open()
      return
    }
    onboardingController.toggle()
  }, [onboardingController, posture, handleSelectHome])

  const loungeRunning = useMemo(() => {
    for (const room of groupChatSnapshot?.groups ?? []) {
      const relay = room?.relay
      if (!relay) continue
      if (
        (relay.phase !== undefined && relay.phase !== 'idle') ||
        Boolean(relay.thinkingAgentId) ||
        Boolean(relay.activeAttemptId) ||
        (relay.queuedAgentIds?.length ?? 0) > 0 ||
        (relay.pendingUserQueueSize ?? 0) > 0
      ) {
        return true
      }
    }
    return false
  }, [groupChatSnapshot])

  const railContent = useMemo(
    () => (
      <ApsisLeftRail
        activeId={activeRailId}
        characters={characters}
        loungeRunning={loungeRunning}
        drawerOpen={effectiveDrawerPinnedInFlow || floatingDrawerOpen}
        workshopPanels={workshopPanels}
        activeWorkshopPanelId={isWorkshopHostPanel(activePanelId) ? activePanelId : null}
        showModelSetup={showModelSetupInRail}
        modelSetupOpen={modelSetupOpen}
        onSelectModelSetup={showModelSetupInRail ? handleSelectModelSetup : undefined}
        onSelectHome={handleSelectHome}
        onSelectAtlas={handleSelectAtlas}
        onSelectCharacter={handleSelectCharacter}
        onHoverCharacter={handleHoverCharacter}
        onRequestOpenDrawer={handleRequestOpenDrawer}
        onReorderCharacters={handleReorderCharacters}
        onCharacterDragStateChange={handleCharacterDragStateChange}
        onSelectLounge={handleSelectLounge}
        onHoverLounge={handleHoverLounge}
        onRequestOpenLoungeDrawer={handleRequestOpenLoungeDrawer}
        onSelectWorkshop={workshopPanels.length > 0 ? handleSelectWorkshop : undefined}
        onSelectWorkshopPanel={workshopPanels.length > 0 ? handleSelectWorkshopPanel : undefined}
        onOpenWorkshopHover={handleOpenWorkshopHover}
        renderWorkshopPanelIcon={renderWorkshopPanelIcon}
        onSelectMemory={handleSelectMemory}
        onSelectSettings={handleSelectSettings}
        t={t}
      />
    ),
    [
      activeRailId,
      characters,
      loungeRunning,
      effectiveDrawerPinnedInFlow,
      floatingDrawerOpen,
      workshopPanels,
      activePanelId,
      showModelSetupInRail,
      modelSetupOpen,
      handleSelectModelSetup,
      handleSelectHome,
      handleSelectAtlas,
      handleSelectCharacter,
      handleHoverCharacter,
      handleRequestOpenDrawer,
      handleReorderCharacters,
      handleCharacterDragStateChange,
      handleSelectLounge,
      handleHoverLounge,
      handleRequestOpenLoungeDrawer,
      handleSelectWorkshop,
      handleSelectWorkshopPanel,
      handleOpenWorkshopHover,
      renderWorkshopPanelIcon,
      handleSelectMemory,
      handleSelectSettings,
      t,
    ],
  )

  const pageChromeHeader = useMemo<ReactNode>(() => {
    if (posture !== 'page' || !isWorkshopHostPanel(activePanelId)) {
      return null
    }
    return (
      <ApsisWorkshopPageHeader
        panels={workshopPanels}
        activePanelId={activePanelId}
        onSelectPanel={handleSelectWorkshopPanel}
        onClose={handleCloseWorkshopPage}
        renderPanelIcon={renderWorkshopPanelIcon}
        t={t}
      />
    )
  }, [
    posture,
    activePanelId,
    workshopPanels,
    handleSelectWorkshopPanel,
    handleCloseWorkshopPage,
    renderWorkshopPanelIcon,
    t,
  ])

  const handleCloseFloatingDrawer = useCallback(() => {
    layoutStore.setFloatingDrawerOpen(false)
  }, [layoutStore])

  const sessionDrawerContent = useMemo(
    () => (
      <ApsisSessionDrawer
        sessions={navigationSessions}
        loungeSessions={loungeDrawerSessions}
        activeLoungeRoomId={activeLoungeRoomId}
        loungeDraftSessionIds={draftSnapshot?.loungeDraftIds}
        activeSessionId={activeSessionId}
        activeCharacterId={drawerEffectiveCharacterId}
        activeCharacterName={drawerEffectiveCharacterName}
        scope={drawerScope}
        onScopeChange={setDrawerScope}
        pinned={effectiveDrawerPinnedInFlow}
        onTogglePin={next => layoutStore.setDrawerPinned(next)}
        searchFocusSeq={drawerSearchFocusSeq}
        onRequestCloseFloatingDrawer={handleCloseFloatingDrawer}
        onRequestDeleteWorkspace={handleRequestDeleteWorkspace}
        onNewSession={handleNewSession}
        onSelectSession={handleSelectSession}
        onNewLoungeRoom={handleNewLoungeRoom}
        onSelectLoungeRoom={handleSelectLoungeRoom}
        onRenameLoungeRoom={handleRenameLoungeRoom}
        onArchiveLoungeRoom={handleArchiveLoungeRoom}
        onUnarchiveLoungeRoom={handleUnarchiveSession}
        onRestoreAndOpenLoungeRoom={handleRestoreAndOpenLoungeRoom}
        onDeleteLoungeRoom={handleDeleteLoungeRoom}
        onHoverSession={posture === 'atlas' ? setHoveredDrawerSessionId : undefined}
        onRenameSession={handleRenameSession}
        onTogglePinSession={handleTogglePinSession}
        onForkSession={handleForkSession}
        onHandoffToTask={hasHandoffCapability ? handleHandoffToTask : undefined}
        onArchiveSession={handleArchiveSession}
        onUnarchiveSession={handleUnarchiveSession}
        onRestoreAndOpenSession={handleRestoreAndOpenSession}
        loadArchivedHistory={handleLoadArchivedHistory}
        previewDeleteSession={handlePreviewDeleteSession}
        deleteSession={handleDeleteSession}
        memorySnapshot={memorySnapshot}
        agentsSnapshot={agentsSnapshot}
        btwSnapshot={btwSnapshot}
        draftSessionIds={draftSnapshot?.sessionDraftIds}
        t={t}
      />
    ),
    [
      navigationSessions,
      loungeDrawerSessions,
      activeLoungeRoomId,
      draftSnapshot?.loungeDraftIds,
      activeSessionId,
      drawerEffectiveCharacterId,
      drawerEffectiveCharacterName,
      drawerScope,
      effectiveDrawerPinnedInFlow,
      layoutStore,
      drawerSearchFocusSeq,
      handleCloseFloatingDrawer,
      handleRequestDeleteWorkspace,
      handleNewSession,
      handleSelectSession,
      handleNewLoungeRoom,
      handleSelectLoungeRoom,
      handleRenameLoungeRoom,
      handleArchiveLoungeRoom,
      handleRestoreAndOpenLoungeRoom,
      handleDeleteLoungeRoom,
      posture,
      handleRenameSession,
      handleTogglePinSession,
      handleForkSession,
      hasHandoffCapability,
      handleHandoffToTask,
      handleArchiveSession,
      handleUnarchiveSession,
      handleRestoreAndOpenSession,
      handleLoadArchivedHistory,
      handlePreviewDeleteSession,
      handleDeleteSession,
      memorySnapshot,
      agentsSnapshot,
      btwSnapshot,
      draftSnapshot?.sessionDraftIds,
      t,
    ],
  )

  const hostConnection = useMemo<HostConnectionHandleLike | undefined>(() => {
    try {
      return ctx?.get?.('connection') as HostConnectionHandleLike | undefined
    } catch {
      return undefined
    }
  }, [ctx])

  const bottomAuraContent = useMemo(
    () => (
      <>
        <ApsisConnectionBanner connection={hostConnection} t={t} />
        <ApsisAmbientAura
          state={auraState}
          onDoneAutoFade={handleDoneAutoFade}
          t={t}
        />
      </>
    ),
    [hostConnection, auraState, handleDoneAutoFade, t],
  )

  const edgeOutlineContent = useMemo(
    () =>
      posture === 'focus' ? (
        <ApsisEdgeOutline
          items={outlineItems}
          scrollContainer={scrollContainerEl}
          resolveTurnElement={resolveOutlineTurnElement}
          t={t}
        />
      ) : null,
    [posture, outlineItems, scrollContainerEl, resolveOutlineTurnElement, t],
  )

  const hostSessionRunningById = useMemo<ReadonlyMap<string, boolean>>(() => {
    const map = new Map<string, boolean>()
    const byId = sessionsState?.byId
    if (!byId) return map
    for (const session of Object.values(byId)) {
      if (!session?.id) continue
      const running = Boolean(session.running)
      map.set(session.id, running)
      const norm = normalizeApsisSessionId(session.id)
      if (norm) map.set(norm, running)
    }
    return map
  }, [sessionsState])

  const atlasWorkspaces = useMemo<readonly AtlasWorkspaceDescriptor[]>(() => {
    const items = workspacesState?.items ?? []
    return items.map(ws => ({
      workspaceId: ws.workspaceId,
      title: ws.title,
      path: ws.path,
    }))
  }, [workspacesState])

  const atlasArchivedSessionIds = useMemo<ReadonlySet<string>>(() => {
    const set = new Set<string>()
    for (const id of workspacesState?.archivedSessionIds ?? []) {
      set.add(id)
      const norm = normalizeApsisSessionId(id)
      if (norm) set.add(norm)
    }
    return set
  }, [workspacesState])

  const hasGroupChatClient = Boolean(getClients().groupChat)
  const atlasCatalogReady = useMemo<SpatialAtlasCatalogReadiness>(() => {
    const sessionsReady = !sessionsService?.list
      ? true
      : sessionsState !== undefined &&
        (typeof sessionsState.phase === 'string'
          ? sessionsState.phase === 'ready'
          : sessionsState.byId !== undefined)
    const workspacesReady = !workspacesService?.list
      ? true
      : workspacesState !== undefined &&
        (typeof workspacesState.phase === 'string' ? workspacesState.phase === 'ready' : true)
    const groupChatReady = resolveAtlasGroupChatReady(hasGroupChatClient, groupChatSnapshot)
    return {
      sessionsReady,
      workspacesReady,
      groupChatReady,
    }
  }, [
    sessionsService?.list,
    sessionsState,
    workspacesService?.list,
    workspacesState,
    hasGroupChatClient,
    groupChatSnapshot,
  ])

  const atlasBridge = useMemo<SpatialAtlasBridgeData>(
    () => ({
      sessions: navigationSessions,
      characters,
      workspaces: atlasWorkspaces,
      archivedSessionIds: atlasArchivedSessionIds,
      catalogReady: atlasCatalogReady,
      agentsSnapshot,
      memorySnapshot,
      groupChatSnapshot,
      triggersSnapshot,
      btwSnapshot,
      hostSessionRunningById,
      hoveredDrawerSessionId,
      navigationCommand: atlasNavCommand,
      onOpenSessionFocus: handleOpenSessionFocus,
      onBeginExpandTransition: beginExpandTransition,
      onMinimizeToAtlas: handleMinimizeToAtlas,
      onArchiveSession: handleAtlasArchiveSession,
      onArchiveWorkspaceSessions: handleArchiveWorkspaceSessions,
      onRequestDeleteWorkspace: handleRequestDeleteWorkspace,
      onArchivePartnerSessions: handleArchivePartnerSessions,
      onArchiveLoungeRooms: handleArchiveLoungeRooms,
      onRequestDeletePartner: handleRequestDeletePartner,
      onUnarchiveSession: handleUnarchiveSession,
      onRestoreAndOpenSession: handleRestoreAndOpenSession,
      loadArchivedHistory: handleLoadArchivedHistory,
      previewDeleteSession: handlePreviewDeleteSession,
      deleteSession: handleDeleteSession,
      deleteLoungeRoom: handleDeleteLoungeRoom,
      registerLiveWindowsLayoutGetter: registerLiveAtlasWindowsLayoutGetter,
    }),
    [
      navigationSessions,
      characters,
      atlasWorkspaces,
      atlasArchivedSessionIds,
      atlasCatalogReady,
      agentsSnapshot,
      memorySnapshot,
      groupChatSnapshot,
      triggersSnapshot,
      btwSnapshot,
      hostSessionRunningById,
      hoveredDrawerSessionId,
      atlasNavCommand,
      handleOpenSessionFocus,
      beginExpandTransition,
      handleMinimizeToAtlas,
      handleAtlasArchiveSession,
      handleArchiveWorkspaceSessions,
      handleRequestDeleteWorkspace,
      handleArchivePartnerSessions,
      handleArchiveLoungeRooms,
      handleRequestDeletePartner,
      handleUnarchiveSession,
      handleRestoreAndOpenSession,
      handleLoadArchivedHistory,
      handlePreviewDeleteSession,
      handleDeleteSession,
      handleDeleteLoungeRoom,
      registerLiveAtlasWindowsLayoutGetter,
    ],
  )

  const loungeArchiveBridge = useMemo<ApsisLoungeArchiveBridgeSnapshot>(
    () => ({
      archivedSessionIds: atlasArchivedSessionIds,
      archiveRoom: handleArchiveSession,
      unarchiveRoom: handleUnarchiveSession,
    }),
    [atlasArchivedSessionIds, handleArchiveSession, handleUnarchiveSession],
  )

  const loungeArchiveBridgeOwnerRef = useRef<symbol | null>(null)
  if (loungeArchiveBridgeOwnerRef.current === null) {
    loungeArchiveBridgeOwnerRef.current = Symbol('apsis.loungeArchiveBridge')
  }

  useIsomorphicLayoutEffect(() => {
    publishLoungeArchiveBridge(loungeArchiveBridge, loungeArchiveBridgeOwnerRef.current!)
  }, [loungeArchiveBridge])

  useIsomorphicLayoutEffect(() => {
    const owner = loungeArchiveBridgeOwnerRef.current!
    return () => {
      resetLoungeArchiveBridge(owner)
    }
  }, [])

  return {
    railContent,
    sessionDrawerContent,
    sessionActionModalsContent,
    sessionActionHandlers,
    workspaceActionHandlers,
    partnerActionHandlers,
    pageChromeHeader,
    bottomAuraContent,
    edgeOutlineContent,
    activeSessionId,
    activeSessionBlank,
    getNavigationSessions,
    navigationSessionsStore,
    openLoungeRoom,
    atlasBridge,
    loungeArchiveBridge,
    atlasTransition,
    clearAtlasTransition,
  }
}
