import { createElement, useCallback, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { APSIS_SHELL_LOCALE_NS, createShellTranslator, type ShellTranslate } from '../i18n.js'
import {
  getBtwBranchesForParent,
  normalizeApsisSessionId,
  readApsisClients,
  registerBtwTabHost,
  resetAllBtwUiState,
  useApsisStore,
  type ApsisServiceLookupLike,
} from '../chat/apsis-stores.js'
import { resolveBtwSessionEligibility } from '../chat/register-btw-trigger.js'
import { ApsisBtwFloatingOverlay } from './ApsisBtwCard.js'
import {
  ApsisEmbeddedConversation,
  ApsisEmbeddedConversationSlotPanel,
  type EmbeddedSessionProviderComponent,
} from './ApsisEmbeddedConversation.js'
import { ApsisBtwIcon } from './ApsisRightbarIcons.js'
import {
  DSH_SIDEBAR_RIGHT_STORAGE_PREFIX,
  type RightWingContextLike,
  type SidebarRightServiceLike,
  type SidebarRightTabsRegistryLike,
} from './register-right-wing.js'
import { pruneTabKindsFromPersistedSidebarLayouts } from './sidebar-layout-pruner.js'

/** Stage 1 tab definition ID & Stage 2 keyed slot key for docked `/btw` side-question panel. */
export const APSIS_BTW_TAB_ID = 'apsis-btw-tab'

/** Tab kind passed to `ctx.sidebarRight.openTab('apsis-btw')`. */
export const APSIS_BTW_TAB_KIND = 'apsis-btw'

/** Session-scoped child slot rendering DSH's full conversation renderer + InputBar for a `/btw` branch. */
export const APSIS_BTW_CONVERSATION_SLOT_NAME = 'apsis.btw.conversation'

export interface BtwTabSlotRuntimeProps {
  readonly sessionId?: string
  readonly SessionProvider?: EmbeddedSessionProviderComponent
  readonly renderSlot?: (name: string, ownerProps: Readonly<Record<string, unknown>>) => ReactNode
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface RegisterBtwTabOptions {
  readonly resolveT?: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate
  readonly onOpenPromotedSession?: (sessionId: string) => void | Promise<void>
}

export interface BtwTabControllerHandle {
  readonly dispose: () => void
  readonly openForSession: (parentSessionId: string) => void
}

const NOOP_UNSUBSCRIBE = () => {}
const GET_UNDEFINED = () => undefined

interface SessionsListObservableLike {
  subscribe?(listener: () => void): () => void
  getSnapshot?(): unknown
}

function resolveSessionsListObservable(
  ctx: RightWingContextLike & ApsisServiceLookupLike,
): SessionsListObservableLike | undefined {
  if (typeof ctx.get !== 'function') return undefined
  try {
    const sessionsSvc = ctx.get('sessions') as { readonly list?: SessionsListObservableLike } | undefined
    const list = sessionsSvc?.list
    if (list && typeof list.subscribe === 'function' && typeof list.getSnapshot === 'function') {
      return list
    }
  } catch {
    // Ignore uninjected service errors.
  }
  return undefined
}

function resolveSidebarRightTabs(ctx: RightWingContextLike): SidebarRightTabsRegistryLike | undefined {
  if (ctx.sidebarRightTabs && typeof ctx.sidebarRightTabs.register === 'function') {
    return ctx.sidebarRightTabs
  }
  if (typeof ctx.get === 'function') {
    const svc = ctx.get('sidebarRightTabs') as SidebarRightTabsRegistryLike | undefined
    if (svc && typeof svc.register === 'function') return svc
  }
  return undefined
}

function resolveSidebarRightService(ctx: RightWingContextLike): SidebarRightServiceLike | undefined {
  if (ctx.sidebarRight && typeof ctx.sidebarRight.openTab === 'function') {
    return ctx.sidebarRight
  }
  if (typeof ctx.get === 'function') {
    const svc = ctx.get('sidebarRight') as SidebarRightServiceLike | undefined
    if (svc && typeof svc.openTab === 'function') return svc
  }
  return undefined
}

function closeAllBtwTabs(sidebarRight: SidebarRightServiceLike | undefined): void {
  const knownSessions = new Set<string>()
  if (sidebarRight) {
    const mountedSession = sidebarRight.mounted?.getSnapshot()
    if (mountedSession) knownSessions.add(mountedSession)
    const closedKeys = new Set<string>()
    const tryClose = (sid: string | undefined, tabId: string): void => {
      if (sid) knownSessions.add(sid)
      const key = `${sid ?? ''}:${tabId}`
      if (closedKeys.has(key)) return
      closedKeys.add(key)
      try {
        if (sid && typeof sidebarRight.closeIn === 'function') {
          sidebarRight.closeIn(sid, tabId)
          return
        }
        if (typeof sidebarRight.close === 'function' && (!sid || sid === mountedSession)) {
          sidebarRight.close(tabId)
        }
      } catch {
        // Ignore already-unmounted rightbar sessions
      }
    }

    for (const entry of sidebarRight.openTabs?.getSnapshot() ?? []) {
      if (entry.kind === APSIS_BTW_TAB_KIND) {
        tryClose(entry.sessionId, entry.tabId)
      }
    }
    if (mountedSession && typeof sidebarRight.tabsIn === 'function') {
      try {
        for (const tab of sidebarRight.tabsIn(mountedSession)) {
          if (tab.kind === APSIS_BTW_TAB_KIND) {
            tryClose(mountedSession, tab.id)
          }
        }
      } catch {
        // Ignore un-adopted session
      }
    }
  }

  // Also prune cold (non-adopted) persisted layouts so switching to Native UI leaves zero orphan tabs (`UX4-P2-09`).
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      pruneTabKindsFromPersistedSidebarLayouts(
        window.localStorage,
        [APSIS_BTW_TAB_KIND],
        DSH_SIDEBAR_RIGHT_STORAGE_PREFIX,
        knownSessions,
      )
    }
  } catch {
    // Ignore storage access errors in restricted environments.
  }
}

/**
 * Registers `/btw` side-question panel natively as a right-sidebar tab (`apsis-btw-tab` / `apsis-btw`)
 * and connects `openBtwCard` / `toggleBtwTab` directly to `ctx.sidebarRight`.
 */
export function createBtwTabController(
  ctx: RightWingContextLike & ApsisServiceLookupLike,
  options: RegisterBtwTabOptions = {},
): BtwTabControllerHandle {
  const fallbackT = createShellTranslator()
  const resolveT =
    options.resolveT ??
    ((slotT?: (key: string, params?: Record<string, unknown>) => string) =>
      slotT ? (key, params) => slotT(key, params as Record<string, unknown> | undefined) : fallbackT)

  const sidebarRightTabs = resolveSidebarRightTabs(ctx)
  const sidebarRight = resolveSidebarRightService(ctx)
  const disposers: Array<() => void> = []
  let disposed = false

  const matchesMountedSession = (parentSessionId?: string): boolean => {
    const targetNorm = normalizeApsisSessionId(parentSessionId)
    if (!targetNorm) return true
    const mountedRaw = sidebarRight?.mounted?.getSnapshot?.()
    const mountedNorm = normalizeApsisSessionId(mountedRaw)
    if (!mountedNorm) return true
    return targetNorm === mountedNorm
  }

  const captureFocusToken = (parentSessionId?: string): string | null => {
    if (disposed || !sidebarRight) return null
    if (!matchesMountedSession(parentSessionId)) return null
    try {
      const mountedNorm = normalizeApsisSessionId(sidebarRight.mounted?.getSnapshot?.()) ?? ''
      const expanded =
        typeof sidebarRight.isExpanded === 'function' ? Boolean(sidebarRight.isExpanded()) : true
      const activeTab = typeof sidebarRight.active === 'function' ? sidebarRight.active() : undefined
      return `${mountedNorm}|${expanded ? '1' : '0'}|${activeTab?.id ?? ''}|${activeTab?.kind ?? ''}`
    } catch {
      return null
    }
  }

  const openForSession = (
    parentSessionId?: string,
    opts?: { readonly expectedFocusToken?: string | null },
  ): void => {
    if (disposed || !sidebarRight) return
    // Guard against late async `/btw` completion opening the rightbar on a DIFFERENT session (`UX4-P2-05`).
    if (!matchesMountedSession(parentSessionId)) return
    // Distinguish omitted focus guard (`undefined`, e.g. explicit user click) from an async guard
    // (`string` or `null`). If capture returned `null` (e.g. Atlas initiated for session A while B
    // was mounted) or focus/expansion changed (e.g. user manually collapsed the rightbar or switched
    // to Terminal), keep the updated branch state without stealing focus or re-expanding (`UX4-P2-06`).
    if (opts && 'expectedFocusToken' in opts && opts.expectedFocusToken !== undefined) {
      if (opts.expectedFocusToken === null) {
        return
      }
      const currentToken = captureFocusToken(parentSessionId)
      if (currentToken === null || currentToken !== opts.expectedFocusToken) {
        return
      }
    }
    try {
      sidebarRight.openTab(APSIS_BTW_TAB_KIND)
    } catch {
      // Ignore transient rightbar mount timing
    }
  }

  const toggleForSession = (parentSessionId?: string): void => {
    if (disposed || !sidebarRight) return
    if (!matchesMountedSession(parentSessionId)) return
    try {
      const expanded = typeof sidebarRight.isExpanded === 'function' ? sidebarRight.isExpanded() : false
      const activeTab = typeof sidebarRight.active === 'function' ? sidebarRight.active() : undefined
      if (expanded && activeTab?.kind === APSIS_BTW_TAB_KIND && typeof sidebarRight.toggleExpanded === 'function') {
        sidebarRight.toggleExpanded()
        return
      }
      sidebarRight.openTab(APSIS_BTW_TAB_KIND)
    } catch {
      // Ignore transient rightbar mount timing
    }
  }

  disposers.push(
    registerBtwTabHost({
      openTab: (parentSessionId, _branchSessionId, opts) => openForSession(parentSessionId, opts),
      toggleTab: parentSessionId => toggleForSession(parentSessionId),
      captureFocusToken: parentSessionId => captureFocusToken(parentSessionId),
    }),
  )

  if (sidebarRightTabs) {
    disposers.push(
      sidebarRightTabs.register({
        id: APSIS_BTW_TAB_ID,
        kind: APSIS_BTW_TAB_KIND,
        multiple: false,
        priority: 'extension',
        title: () => resolveT()('btw.card.title'),
        guide: [
          {
            id: APSIS_BTW_TAB_KIND,
            order: -5,
            title: () => resolveT()('btw.card.title'),
            description: () => resolveT()('btw.tab.guideDesc'),
            icon: ApsisBtwIcon,
          },
        ],
      }),
    )
  }

  const BtwTabBodySlot = (props?: BtwTabSlotRuntimeProps): ReactNode => {
    const t = resolveT(props?.t)
    const sessionId = props?.sessionId ?? sidebarRight?.mounted.getSnapshot() ?? undefined
    const clients = readApsisClients(ctx)
    const btwClient = clients.btw
    const memorySnapshot = useApsisStore(clients.memory?.store)
    const groupChatSnapshot = useApsisStore(clients.groupChat?.store)

    // Subscribe reactively to DSH `sessions.list` so blank -> started flips immediately (`UX4-P2-08`).
    const sessionsListObs = resolveSessionsListObservable(ctx)
    const subscribeSessions = useCallback(
      (listener: () => void) =>
        sessionsListObs?.subscribe ? sessionsListObs.subscribe(listener) : NOOP_UNSUBSCRIBE,
      [sessionsListObs],
    )
    const getSessionsSnap = useCallback(
      () => (sessionsListObs?.getSnapshot ? sessionsListObs.getSnapshot() : GET_UNDEFINED()),
      [sessionsListObs],
    )
    const sessionsListSnap = useSyncExternalStore(
      subscribeSessions,
      getSessionsSnap,
      getSessionsSnap,
    )

    const eligibility = useMemo(() => {
      void sessionsListSnap
      return resolveBtwSessionEligibility(ctx, sessionId, {
        memorySnapshot,
        groupChatSnapshot,
      })
    }, [sessionId, sessionsListSnap, memorySnapshot, groupChatSnapshot])

    const SessionProvider = props?.SessionProvider
    const renderSlot = props?.renderSlot
    const hasRetain = useMemo(() => {
      if (typeof ctx.get !== 'function') return false
      try {
        const svc = ctx.get('sessions') as { readonly retain?: unknown } | undefined
        return typeof svc?.retain === 'function'
      } catch {
        return false
      }
    }, [])

    const renderEmbeddedBranchConversation = useMemo(() => {
      if (!SessionProvider || typeof renderSlot !== 'function' || !hasRetain) {
        return undefined
      }
      return (branchSessionId: string, branch?: { readonly inheritedEventCount?: number }): ReactNode =>
        createElement(ApsisEmbeddedConversation, {
          key: branchSessionId,
          ctx,
          sessionId: branchSessionId,
          source: 'apsisBtw',
          SessionProvider,
          renderConversationSlot: () => renderSlot(APSIS_BTW_CONVERSATION_SLOT_NAME, {}),
          hideInheritedHistory: true,
          ...(typeof branch?.inheritedEventCount === 'number'
            ? { inheritedCutoffSeq: branch.inheritedEventCount }
            : {}),
          t,
        })
    }, [SessionProvider, renderSlot, hasRetain, t])

    return createElement(ApsisBtwFloatingOverlay, {
      variant: 'docked',
      parentSessionId: sessionId,
      parentSessionBlank: eligibility.reason === 'blank',
      parentIneligibleReason: eligibility.reason === 'ok' ? null : eligibility.reason,
      btwClient,
      renderEmbeddedBranchConversation,
      onOpenPromotedSession: options.onOpenPromotedSession,
      t,
    })
  }

  const BtwTabTitleSlot = (props?: BtwTabSlotRuntimeProps): ReactNode => {
    const t = resolveT(props?.t)
    const sessionId = props?.sessionId ?? sidebarRight?.mounted.getSnapshot() ?? undefined
    const btwClient = readApsisClients(ctx).btw
    const snapshot = useApsisStore(btwClient?.store)
    const count = useMemo(
      () => getBtwBranchesForParent(snapshot, sessionId).length,
      [snapshot, sessionId],
    )
    const base = t('btw.card.title')
    const label = count > 0 ? `${base} (${String(count)})` : base
    return createElement(
      'span',
      {
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 'var(--apsis-space-1)',
          minWidth: 0,
        },
      },
      createElement(ApsisBtwIcon, { size: 14 }),
      createElement(
        'span',
        {
          style: {
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        },
        label,
      ),
    )
  }

  const registerBody = (): (() => void) =>
    ctx.slots.register(
      {
        name: 'sidebar.right.pane.tab',
        key: APSIS_BTW_TAB_ID,
        locale: APSIS_SHELL_LOCALE_NS,
        children: {
          [APSIS_BTW_CONVERSATION_SLOT_NAME]: { kind: 'single', scope: 'session' },
        },
      },
      BtwTabBodySlot as (props: never) => ReactNode,
    )

  const registerEmbeddedConversation = (): (() => void) =>
    ctx.slots.register(
      {
        name: APSIS_BTW_CONVERSATION_SLOT_NAME,
      },
      ApsisEmbeddedConversationSlotPanel as (props: never) => ReactNode,
    )

  const registerTitle = (): (() => void) =>
    ctx.slots.register(
      {
        name: 'sidebar.right.pane.tab.title',
        key: APSIS_BTW_TAB_ID,
        locale: APSIS_SHELL_LOCALE_NS,
      },
      BtwTabTitleSlot as (props: never) => ReactNode,
    )

  if (typeof ctx.slots.inject === 'function') {
    disposers.push(ctx.slots.inject('sidebar.right.pane.tab', registerBody))
    disposers.push(ctx.slots.inject(APSIS_BTW_CONVERSATION_SLOT_NAME, registerEmbeddedConversation))
    disposers.push(ctx.slots.inject('sidebar.right.pane.tab.title', registerTitle))
  } else {
    disposers.push(registerBody())
    disposers.push(registerEmbeddedConversation())
    disposers.push(registerTitle())
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    try {
      try {
        closeAllBtwTabs(sidebarRight)
      } catch {
        // Isolate cold-storage / tab-close errors so teardown always completes (`UX4-P2-09`).
      }
      try {
        resetAllBtwUiState()
      } catch {
        // Ignore store listener errors on teardown.
      }
    } finally {
      for (let i = disposers.length - 1; i >= 0; i -= 1) {
        try {
          disposers[i]?.()
        } catch {
          // Never abort remaining slot/tab unregistrations.
        }
      }
      disposers.length = 0
    }
  }

  return {
    dispose,
    openForSession,
  }
}
