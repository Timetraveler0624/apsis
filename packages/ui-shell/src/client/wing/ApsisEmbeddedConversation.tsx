import {
  createContext,
  createElement,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import { normalizeApsisSessionId, type ApsisServiceLookupLike } from '../chat/apsis-stores.js'
import styles from './ApsisEmbeddedConversation.module.css'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

// ---------------------------------------------------------------------------
// Defensive DSH session-retention & embedded conversation slot contracts
// ---------------------------------------------------------------------------

export interface EmbeddedSessionReferenceLike {
  readonly sessionId?: string
  readonly ready?: Promise<unknown>
  release(): void
}

/**
 * Optional observer context so parent containers (such as Star Atlas floating windows) can
 * inspect the already-retained session reference for lightweight moons/running projections
 * without calling `sessions.retain` a second time.
 */
export const ApsisEmbeddedSessionRefContext = createContext<
  ((sessionId: string, ref: EmbeddedSessionReferenceLike | null) => void) | null
>(null)

export interface EmbeddedSessionProviderProps {
  readonly session: EmbeddedSessionReferenceLike
  readonly children?: ReactNode
}

export type EmbeddedSessionProviderComponent = ComponentType<EmbeddedSessionProviderProps>

export interface EmbeddedSessionsServiceLike {
  readonly list?: {
    subscribe?(listener: () => void): () => void
    getSnapshot?(): {
      readonly byId?: Readonly<Record<string, { readonly id?: string; readonly blank?: boolean } | undefined>>
      readonly ids?: readonly string[]
      readonly phase?: string
    }
  }
  retain?(
    target: string,
    options: {
      readonly source: string
      readonly facets: { readonly conversation: true }
      readonly signal?: AbortSignal
    },
  ): EmbeddedSessionReferenceLike
  refresh?(): Promise<void>
}

export interface EmbeddedChatSnapshotLike {
  readonly order?: readonly string[]
  readonly nodes?: {
    get?(key: string): { readonly key?: string; readonly anchorSeq?: number } | undefined
  }
}

export interface EmbeddedConversationGroupedViewLike {
  readonly entries?: readonly { readonly kind: 'node' | 'group'; readonly key: string }[]
  readonly groups?: {
    get?(key: string): { readonly members?: readonly { readonly key: string }[] } | undefined
  }
  groupSource?(key: string): {
    getSnapshot?(): { readonly members?: readonly { readonly key: string }[] } | undefined
  } | undefined
}

export interface EmbeddedConversationSlotRuntimeProps {
  readonly sessionId?: string
  readonly useSession?: <R>(
    selector: (snapshot: {
      readonly blank?: boolean
      readonly awaitingFirstTurn?: boolean
      readonly running?: boolean
      readonly openState?: string
      readonly promptAttempted?: boolean
    }) => R,
  ) => R
  readonly useConversation?: <R>(
    selector: (snapshot: {
      readonly activeTargets?: { readonly size?: number }
      readonly views?: {
        grouped?(view: string): EmbeddedConversationGroupedViewLike | undefined
      }
    }) => R,
  ) => R
  readonly useChat?: <R>(selector: (snapshot: EmbeddedChatSnapshotLike) => R) => R
  readonly renderFactorySlot?: (
    name: string,
    ownerProps: Readonly<Record<string, unknown>>,
    overrides?: { readonly slots?: Readonly<Record<string, unknown>> },
  ) => ReactNode
}

interface BtwIsolationBridgeValue {
  readonly sessionId: string
  readonly hideInheritedHistory: boolean
  readonly cutoffSeq: number
  readonly resolveFallbackCutoffSeq: () => number
  readonly onInheritedKeysChange: (
    sessionId: string,
    keys: ReadonlySet<string>,
    reachedFork: boolean,
  ) => void
}

const ApsisBtwIsolationContext = createContext<BtwIsolationBridgeValue | null>(null)
const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>()

interface EmbeddedConversationViewsProps {
  readonly renderSlot: (name: string, ownerProps: Readonly<Record<string, unknown>>) => ReactNode
}

function FixedEmbeddedChatView(props: EmbeddedConversationViewsProps): ReactNode {
  return createElement(Fragment, null, props.renderSlot('conversation.session', { view: 'chat' }))
}

/**
 * Shared child-session conversation panel registered under session-scoped slots
 * (`apsis.btw.conversation` and `apsis.atlas.conversation`).
 *
 * Mirrors DSH `ui-subagent/sidebar-chat` `ConversationSlotPanel`, but intentionally forces
 * `hero: false` so embedded panes (narrow `/btw` rightbar & Atlas floating windows) ALWAYS render
 * the full main chat flow + native `InputBar` composer and never mount the full-screen Rain Window Hero.
 */
export const ApsisEmbeddedConversationSlotPanel = memo(function ApsisEmbeddedConversationSlotPanel(
  props: EmbeddedConversationSlotRuntimeProps,
): ReactNode {
  const session = props.useSession ? props.useSession(value => value) : undefined
  const activeTargetsSize = props.useConversation
    ? props.useConversation(value => value?.activeTargets?.size ?? 0)
    : 0
  const chatOrder = props.useChat ? props.useChat(value => value?.order) : undefined
  const chatNodes = props.useChat ? props.useChat(value => value?.nodes) : undefined
  const groupedChat = props.useConversation
    ? props.useConversation(value => value?.views?.grouped?.('chat'))
    : undefined
  const isolation = useContext(ApsisBtwIsolationContext)

  // Derive exact inherited ChatNode & ChatGroup keys from `anchorSeq < cutoffSeq` so `/btw`
  // isolation works identically on DSH 0.2.2-rc.3 (which does not emit an `inherited-history`
  // divider node) as well as future DSH versions.
  const isolationReport = useMemo(() => {
    if (!isolation?.hideInheritedHistory) {
      return { keys: EMPTY_STRING_SET, reachedFork: false }
    }
    const cutoff = Math.max(isolation.cutoffSeq, isolation.resolveFallbackCutoffSeq())
    if (cutoff <= 0) {
      return { keys: EMPTY_STRING_SET, reachedFork: false }
    }
    const inheritedKeys = new Set<string>()
    let reachedFork = false
    if (Array.isArray(chatOrder) && chatNodes && typeof chatNodes.get === 'function') {
      for (const key of chatOrder) {
        const node = chatNodes.get(key)
        if (node && typeof node.anchorSeq === 'number' && node.anchorSeq < cutoff) {
          inheritedKeys.add(key)
          reachedFork = true
        }
      }
    }
    if (groupedChat && Array.isArray(groupedChat.entries)) {
      for (const entry of groupedChat.entries) {
        if (entry.kind !== 'group') continue
        const group =
          groupedChat.groups?.get?.(entry.key) ??
          groupedChat.groupSource?.(entry.key)?.getSnapshot?.()
        const members = group?.members
        if (!Array.isArray(members) || members.length === 0) continue
        let allInherited = true
        for (const member of members) {
          if (!inheritedKeys.has(member.key)) {
            const node = chatNodes?.get?.(member.key)
            if (!node || typeof node.anchorSeq !== 'number' || node.anchorSeq >= cutoff) {
              allInherited = false
              break
            }
          }
        }
        if (allInherited) {
          inheritedKeys.add(entry.key)
          reachedFork = true
        }
      }
    }
    return { keys: inheritedKeys, reachedFork }
  }, [isolation, chatOrder, chatNodes, groupedChat])

  useIsomorphicLayoutEffect(() => {
    if (!isolation?.hideInheritedHistory) return
    isolation.onInheritedKeysChange(
      isolation.sessionId,
      isolationReport.keys,
      isolationReport.reachedFork,
    )
  }, [isolation, isolationReport])

  if (typeof props.renderFactorySlot !== 'function') return null

  const active =
    activeTargetsSize > 0 ||
    (!session?.blank && !session?.awaitingFirstTurn) ||
    Boolean(session?.running)
  const settling = !active && !session?.promptAttempted && session?.openState === 'loading'
  const phase = settling ? 'settling' : 'active'

  return props.renderFactorySlot(
    'conversation.content',
    { variant: 'embedded', phase, hero: false },
    { slots: { views: FixedEmbeddedChatView } },
  )
})

const NOOP_UNSUBSCRIBE = () => {}
const GET_NULL = () => null

function resolveSessionsService(
  ctx: ApsisServiceLookupLike | null | undefined,
): EmbeddedSessionsServiceLike | undefined {
  if (!ctx || typeof ctx.get !== 'function') return undefined
  try {
    const svc = ctx.get('sessions') as EmbeddedSessionsServiceLike | undefined
    if (svc && typeof svc.retain === 'function') return svc
  } catch {
    // Ignore uninjected service errors.
  }
  return undefined
}

function findCatalogSessionId(
  sessionsSvc: EmbeddedSessionsServiceLike | undefined,
  targetSessionId: string,
): string | null {
  const byId = sessionsSvc?.list?.getSnapshot?.()?.byId
  if (!byId || typeof byId !== 'object') return null
  if (byId[targetSessionId]) return targetSessionId
  const targetNorm = normalizeApsisSessionId(targetSessionId)
  if (!targetNorm) return null
  for (const [key, entry] of Object.entries(byId)) {
    if (!entry) continue
    if (normalizeApsisSessionId(entry.id ?? key) === targetNorm) {
      return entry.id ?? key
    }
  }
  return null
}

function resolveSessionEndSeedCutoff(
  ctx: ApsisServiceLookupLike | null | undefined,
  sessionId: string,
): number {
  if (!ctx || typeof ctx.get !== 'function' || !sessionId) return 0
  try {
    const sessionsSvc = ctx.get('sessions') as
      | {
          binding?(id: string): {
            readonly eventSource?: {
              getSnapshot?(): {
                readonly entries?: readonly { readonly event?: Record<string, unknown> }[]
                readonly events?: readonly Record<string, unknown>[]
              }
            }
          } | undefined
        }
      | undefined
    const snap = sessionsSvc?.binding?.(sessionId)?.eventSource?.getSnapshot?.()
    if (!snap || typeof snap !== 'object') return 0
    const rawEvents: readonly Record<string, unknown>[] = Array.isArray(snap.entries)
      ? snap.entries
          .map(item => (item && typeof item === 'object' ? (item.event ?? item) : null))
          .filter((ev): ev is Record<string, unknown> => Boolean(ev && typeof ev === 'object'))
      : Array.isArray(snap.events)
        ? snap.events
        : []
    let cutoff = 0
    for (let i = rawEvents.length - 1; i >= 0; i -= 1) {
      const ev = rawEvents[i]
      if (!ev || ev.type !== 'session/end-seed') continue
      const data = ev.data as { readonly inherited?: unknown } | undefined
      if (data?.inherited === true && typeof ev.seq === 'number' && Number.isFinite(ev.seq)) {
        cutoff = Math.max(cutoff, Math.floor(ev.seq) + 1)
        break
      }
    }
    return cutoff
  } catch {
    return 0
  }
}

/**
 * Pure DOM helper used by `/btw` embedded conversations (`hideInheritedHistory: true`):
 * locates the actual chat row container (supporting both DSH's nested
 * `[data-chat-flow] > [data-slot="conversation.chat.flow"]` wrapper and flat test DOM),
 * marks inherited rows (matched EITHER by `inheritedKeys` from `useChat` `anchorSeq < cutoffSeq`
 * for DSH 0.2.2-rc.3+ OR by `[data-chat-flow-kind='inherited-history']` divider for DSH 0.2.3+)
 * with `data-apsis-btw-inherited="true"` and `hidden` (so DSH's `useChatScroll` also skips them),
 * and sets `data-apsis-btw-reached-fork="true"` on `rootEl` ONLY once the fork boundary is
 * confirmed (so `[data-chat-history]` stays usable for long `/btw` branches until fork cutoff).
 */
export function markInheritedBtwFlowNodes(
  rootEl: Element | null | undefined,
  inheritedKeys?: ReadonlySet<string>,
  reachedForkFromModel = false,
): boolean {
  if (!rootEl || typeof rootEl.querySelector !== 'function') return false
  const setReachedFork = (reached: boolean): void => {
    if (
      typeof rootEl.getAttribute !== 'function' ||
      typeof rootEl.setAttribute !== 'function' ||
      typeof rootEl.hasAttribute !== 'function' ||
      typeof rootEl.removeAttribute !== 'function'
    ) {
      return
    }
    if (reached) {
      if (rootEl.getAttribute('data-apsis-btw-reached-fork') !== 'true') {
        rootEl.setAttribute('data-apsis-btw-reached-fork', 'true')
      }
    } else if (rootEl.hasAttribute('data-apsis-btw-reached-fork')) {
      rootEl.removeAttribute('data-apsis-btw-reached-fork')
    }
  }
  const flowEl = rootEl.querySelector('[data-chat-flow]')
  if (!flowEl) {
    setReachedFork(reachedForkFromModel)
    return reachedForkFromModel
  }
  const flowDirectChildren = Array.from(flowEl.children)
  const slotContainer =
    flowDirectChildren.find(child => child.getAttribute('data-slot') === 'conversation.chat.flow') ??
    null
  const rowContainer = slotContainer ?? flowEl
  if (slotContainer) {
    for (const directChild of flowDirectChildren) {
      if (directChild !== slotContainer && directChild.hasAttribute('data-apsis-btw-inherited')) {
        directChild.removeAttribute('data-apsis-btw-inherited')
        if (directChild.hasAttribute('data-apsis-btw-set-hidden')) {
          directChild.removeAttribute('hidden')
          directChild.removeAttribute('data-apsis-btw-set-hidden')
        }
      }
    }
  }
  const children = Array.from(rowContainer.children)
  let dividerIdx = -1
  for (let i = 0; i < children.length; i += 1) {
    if (children[i]?.getAttribute('data-chat-flow-kind') === 'inherited-history') {
      dividerIdx = i
    }
  }
  const hasKeySet = Boolean(inheritedKeys && inheritedKeys.size > 0)
  let matchedBySeq = false
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]
    if (!child) continue
    let isInherited = dividerIdx >= 0 && i <= dividerIdx
    if (!isInherited && hasKeySet && inheritedKeys) {
      const nodeKey = child.getAttribute('data-chat-node-key')
      const groupKey = child.getAttribute('data-chat-group-key')
      const flowKey = child.getAttribute('data-chat-flow-key')
      if (
        (nodeKey && inheritedKeys.has(nodeKey)) ||
        (groupKey && inheritedKeys.has(groupKey)) ||
        (flowKey && inheritedKeys.has(flowKey))
      ) {
        isInherited = true
      } else if (groupKey && typeof child.querySelectorAll === 'function') {
        const memberEls = Array.from(child.querySelectorAll('[data-chat-node-key]'))
        if (
          memberEls.length > 0 &&
          memberEls.every(el => {
            const k = el.getAttribute('data-chat-node-key')
            return Boolean(k && inheritedKeys.has(k))
          })
        ) {
          isInherited = true
        }
      }
      if (isInherited) matchedBySeq = true
    }
    if (isInherited) {
      if (child.getAttribute('data-apsis-btw-inherited') !== 'true') {
        child.setAttribute('data-apsis-btw-inherited', 'true')
      }
      if (!child.hasAttribute('hidden')) {
        child.setAttribute('hidden', '')
        child.setAttribute('data-apsis-btw-set-hidden', 'true')
      }
    } else if (child.hasAttribute('data-apsis-btw-inherited')) {
      child.removeAttribute('data-apsis-btw-inherited')
      if (child.hasAttribute('data-apsis-btw-set-hidden')) {
        child.removeAttribute('hidden')
        child.removeAttribute('data-apsis-btw-set-hidden')
      }
    }
  }
  const reached = dividerIdx >= 0 || reachedForkFromModel || matchedBySeq
  setReachedFork(reached)
  return reached
}

function findEmbeddedScrollContainer(rootEl: Element | null | undefined): HTMLElement | null {
  if (!rootEl || typeof rootEl.querySelector !== 'function') return null
  const explicit = rootEl.querySelector('[data-chat-scroll]') as HTMLElement | null
  if (explicit) return explicit
  const win = rootEl.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null)
  const getStyle =
    win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle.bind(win) : null
  const queue: Element[] = Array.from(rootEl.children ?? [])
  while (queue.length > 0) {
    const current = queue.shift()
    if (!current) continue
    const htmlEl = current as HTMLElement
    const inlineOverflowY = htmlEl.style?.overflowY ?? htmlEl.style?.overflow ?? ''
    if (
      inlineOverflowY === 'auto' ||
      inlineOverflowY === 'scroll' ||
      inlineOverflowY === 'overlay'
    ) {
      return htmlEl
    }
    if (getStyle) {
      try {
        const oy = getStyle(htmlEl)?.overflowY ?? ''
        if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
          return htmlEl
        }
      } catch {
        // Ignore computed-style failures on detached or synthetic nodes.
      }
    }
    if (current.children && current.children.length > 0) {
      for (let i = 0; i < current.children.length; i += 1) {
        const child = current.children[i]
        if (child) queue.push(child)
      }
    }
  }
  return null
}

export interface ApsisEmbeddedConversationProps {
  readonly ctx: ApsisServiceLookupLike
  readonly sessionId: string
  /** Retention source label forwarded to `ctx.sessions.retain`. */
  readonly source: string
  readonly SessionProvider: EmbeddedSessionProviderComponent
  readonly renderConversationSlot: () => ReactNode
  /** When true (for `/btw` rightbar branches), hides inherited parent turns above the fork cutoff. */
  readonly hideInheritedHistory?: boolean
  /** Number of leading events inherited from parent (`branch.inheritedEventCount`); all nodes at seq <= this count are hidden when `hideInheritedHistory` is true. */
  readonly inheritedCutoffSeq?: number
  /** False when parked inside a hidden keep-alive tab in Star Atlas floating windows. Defaults to true. */
  readonly active?: boolean
  readonly className?: string
  readonly t?: ShellTranslate
}

const RETAIN_RETRY_TIMEOUT_MS = 6000

/**
 * Shared embedded full-conversation shell reused by BOTH rightbar `/btw` branches and
 * Star Atlas floating windows:
 * - Retains the target session cleanly through DSH `ctx.sessions.retain` (auto-waiting/refreshing
 *   if a freshly created `/btw` branch has not yet landed in `sessions.list`).
 * - Releases the session reference symmetrically on session switch or unmount (zero leaked retainers).
 * - Wraps the session-scoped child slot in `<SessionProvider session={ref}>` to render the real
 *   main-conversation transcript, process folding, artifacts, and full `InputBar` composer.
 */
export const ApsisEmbeddedConversation = memo(function ApsisEmbeddedConversation({
  ctx,
  sessionId,
  source,
  SessionProvider,
  renderConversationSlot,
  hideInheritedHistory = false,
  inheritedCutoffSeq,
  active = true,
  className,
  t: providedT,
}: ApsisEmbeddedConversationProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const tRef = useRef(t)
  tRef.current = t
  const sessionsSvc = resolveSessionsService(ctx)
  const sessionsSvcRef = useRef(sessionsSvc)
  sessionsSvcRef.current = sessionsSvc
  // ClientSessions instances share a prototype retain method. The catalog store is stable
  // per client, unlike its snapshots or the wrappers returned by some ctx.get adapters.
  const sessionsListObs = sessionsSvc?.list
  const retainFn = sessionsSvc?.retain
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [retrySeq, setRetrySeq] = useState(0)
  const [retainError, setRetainError] = useState<string | null>(null)
  const [retained, setRetained] = useState<{
    readonly sessionId: string
    readonly list: EmbeddedSessionsServiceLike['list']
    readonly ref: EmbeddedSessionReferenceLike
  } | null>(null)

  const subscribeList = useCallback(
    (listener: () => void) =>
      sessionsListObs?.subscribe ? sessionsListObs.subscribe(listener) : NOOP_UNSUBSCRIBE,
    [sessionsListObs],
  )
  const getListSnap = useCallback(
    () => (sessionsListObs?.getSnapshot ? sessionsListObs.getSnapshot() : GET_NULL()),
    [sessionsListObs],
  )
  const listSnap = useSyncExternalStore(subscribeList, getListSnap, getListSnap)

  // Determine exact catalog session id when present in `sessions.list`.
  const resolvedCatalogId = findCatalogSessionId(sessionsSvc, sessionId)

  // Request a list refresh once if the session (e.g. brand-new `/btw` branch) is not yet in `sessions.list`.
  const refreshedForRef = useRef<{ key: string; list: EmbeddedSessionsServiceLike['list'] } | null>(null)
  useEffect(() => {
    void listSnap
    const svc = sessionsSvcRef.current
    if (!sessionId || !svc || resolvedCatalogId) return
    const refreshKey = `${sessionId}:${String(retrySeq)}`
    if (refreshedForRef.current?.key === refreshKey && refreshedForRef.current.list === sessionsListObs) return
    refreshedForRef.current = { key: refreshKey, list: sessionsListObs }
    void svc.refresh?.().catch(() => {
      // Handled gracefully by retry timeout if session truly does not exist.
    })
  }, [sessionId, resolvedCatalogId, retrySeq, sessionsListObs, listSnap])

  // Retain target session once present (or directly if host supports retaining uncatalogued IDs) and release cleanly.
  useEffect(() => {
    setRetainError(prev => (prev === null ? prev : null))
    const svc = sessionsSvcRef.current
    if (!sessionId || !svc || typeof retainFn !== 'function') {
      setRetained(prev => (prev === null ? prev : null))
      setRetainError(tRef.current('btw.embedded.unavailable'))
      return
    }

    const effectiveId = resolvedCatalogId || sessionId
    let activeRef: EmbeddedSessionReferenceLike | null = null
    let activeController: AbortController | null = null
    let disposed = false
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null

    const tryAcquire = (): boolean => {
      if (disposed || activeRef) return true
      try {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
        const ref = retainFn.call(svc, effectiveId, {
          source,
          // DSH only assembles chat nodes while a view holds this facet, even with a live event feed.
          facets: { conversation: true },
          ...(controller ? { signal: controller.signal } : {}),
        })
        activeController = controller
        activeRef = ref
        setRetainError(prev => (prev === null ? prev : null))
        setRetained({ sessionId, list: sessionsListObs, ref })
        return true
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!resolvedCatalogId && /unknown session/i.test(msg)) {
          return false
        }
        setRetained(prev => (prev === null ? prev : null))
        setRetainError(tRef.current('btw.embedded.unavailable'))
        return true
      }
    }

    if (!tryAcquire()) {
      setRetained(prev => (prev === null ? prev : null))
      timeoutTimer = setTimeout(() => {
        if (!disposed && !activeRef) {
          setRetainError(tRef.current('btw.embedded.unavailable'))
        }
      }, RETAIN_RETRY_TIMEOUT_MS)
    }

    return () => {
      disposed = true
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer)
        timeoutTimer = null
      }
      if (activeController) {
        try {
          activeController.abort()
        } catch {
          // Ignore abort errors during rapid teardown.
        }
        activeController = null
      }
      if (activeRef) {
        const toRelease = activeRef
        activeRef = null
        try {
          toRelease.release()
        } catch {
          // Ignore double-release during rapid teardown.
        }
      }
    }
  }, [sessionId, sessionsListObs, resolvedCatalogId, retainFn, source, retrySeq])

  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const inheritedStateRef = useRef<{
    readonly sessionId: string
    readonly keys: ReadonlySet<string>
    readonly reachedFork: boolean
  }>({ sessionId, keys: EMPTY_STRING_SET, reachedFork: false })

  // Local MutationObserver + model-driven sync for `/btw` branches: hides inherited parent turns
  // strictly before the fork cutoff with zero global `:has()`.
  const syncInheritedDom = useCallback((): void => {
    const container = rootRef.current
    if (!container || !hideInheritedHistory) return
    const state = inheritedStateRef.current
    const isCurrent = state.sessionId === sessionIdRef.current
    markInheritedBtwFlowNodes(
      container,
      isCurrent ? state.keys : EMPTY_STRING_SET,
      isCurrent ? state.reachedFork : false,
    )
  }, [hideInheritedHistory])

  const handleInheritedKeysChange = useCallback(
    (reportSessionId: string, keys: ReadonlySet<string>, reachedFork: boolean): void => {
      if (reportSessionId !== sessionIdRef.current) return
      inheritedStateRef.current = { sessionId: reportSessionId, keys, reachedFork }
      syncInheritedDom()
    },
    [syncInheritedDom],
  )

  const resolveFallbackCutoffSeq = useCallback((): number => {
    if (!hideInheritedHistory) return 0
    return resolveSessionEndSeedCutoff(ctx, resolvedCatalogId || sessionId)
  }, [hideInheritedHistory, ctx, resolvedCatalogId, sessionId])

  // Compute authoritative inclusive start seq for local `/btw` events, matching
  // `@apsis-ai/btw` `resolveLocalBranchStartSeq`: `inheritedEventCount` is the count of copied
  // parent events (`seq 0..count-1`), and `session/end-seed { inherited: true }` advances the
  // start to `endSeed.seq + 1`, so every inherited node satisfies `anchorSeq < cutoff`.
  const effectiveCutoffSeq = useMemo(() => {
    if (!hideInheritedHistory) return 0
    const propCutoff =
      typeof inheritedCutoffSeq === 'number' && Number.isFinite(inheritedCutoffSeq) && inheritedCutoffSeq > 0
        ? Math.floor(inheritedCutoffSeq)
        : 0
    return Math.max(propCutoff, resolveFallbackCutoffSeq())
  }, [hideInheritedHistory, inheritedCutoffSeq, resolveFallbackCutoffSeq, retained])

  const isolationContextValue = useMemo<BtwIsolationBridgeValue | null>(
    () =>
      hideInheritedHistory
        ? {
            sessionId,
            hideInheritedHistory: true,
            cutoffSeq: effectiveCutoffSeq,
            resolveFallbackCutoffSeq,
            onInheritedKeysChange: handleInheritedKeysChange,
          }
        : null,
    [
      sessionId,
      hideInheritedHistory,
      effectiveCutoffSeq,
      resolveFallbackCutoffSeq,
      handleInheritedKeysChange,
    ],
  )

  useIsomorphicLayoutEffect(() => {
    const container = rootRef.current
    if (!hideInheritedHistory) {
      inheritedStateRef.current = { sessionId, keys: EMPTY_STRING_SET, reachedFork: false }
      if (container?.hasAttribute('data-apsis-btw-reached-fork')) {
        container.removeAttribute('data-apsis-btw-reached-fork')
      }
      return
    }
    if (!container || !active) return

    syncInheritedDom()

    if (typeof MutationObserver !== 'function') return
    const observer = new MutationObserver(syncInheritedDom)
    observer.observe(container, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-chat-flow-kind', 'data-chat-node-key', 'data-chat-group-key'],
    })
    return () => {
      observer.disconnect()
    }
  }, [hideInheritedHistory, active, sessionId, retained, effectiveCutoffSeq, syncInheritedDom])

  const activeReference =
    retained && retained.sessionId === sessionId && retained.list === sessionsListObs ? retained.ref : null
  const onSessionRef = useContext(ApsisEmbeddedSessionRefContext)
  useEffect(() => {
    if (!onSessionRef) return
    onSessionRef(sessionId, activeReference)
    return () => {
      onSessionRef(sessionId, null)
    }
  }, [onSessionRef, sessionId, activeReference])

  // Preserve scrollTop across `active: true -> false -> true` tab switches while unmounting the
  // embedded slot when hidden so DSH `ComposerAttachments` never keeps global `document` drag/drop
  // listeners active for hidden 1v1 tabs (`R4-P1-01`). Retention stays alive in `sessions.retain`.
  const prevActiveRef = useRef(active)
  const lastScrollTopRef = useRef<{ readonly sessionId: string; readonly scrollTop: number } | null>(
    null,
  )
  const pendingRestoreScrollRef = useRef<{
    readonly sessionId: string
    readonly scrollTop: number
  } | null>(null)

  if (prevActiveRef.current && !active) {
    const liveScrollEl = findEmbeddedScrollContainer(rootRef.current)
    const liveTop =
      liveScrollEl &&
      typeof liveScrollEl.scrollTop === 'number' &&
      Number.isFinite(liveScrollEl.scrollTop)
        ? liveScrollEl.scrollTop
        : lastScrollTopRef.current?.sessionId === sessionId
          ? lastScrollTopRef.current.scrollTop
          : null
    if (liveTop !== null) {
      pendingRestoreScrollRef.current = { sessionId, scrollTop: liveTop }
    }
  }

  useEffect(() => {
    if (!active) return
    const root = rootRef.current
    if (!root || typeof root.addEventListener !== 'function') return
    const onScroll = (ev: Event): void => {
      const target = ev.target as HTMLElement | null
      const scrollEl =
        target && typeof target.scrollTop === 'number'
          ? target
          : findEmbeddedScrollContainer(root)
      if (
        scrollEl &&
        typeof scrollEl.scrollTop === 'number' &&
        Number.isFinite(scrollEl.scrollTop)
      ) {
        lastScrollTopRef.current = {
          sessionId: sessionIdRef.current,
          scrollTop: scrollEl.scrollTop,
        }
      }
    }
    root.addEventListener('scroll', onScroll, { passive: true, capture: true })
    return () => {
      root.removeEventListener('scroll', onScroll, { capture: true })
    }
  }, [active])

  useIsomorphicLayoutEffect(() => {
    prevActiveRef.current = active
    if (lastScrollTopRef.current && lastScrollTopRef.current.sessionId !== sessionId) {
      lastScrollTopRef.current = null
    }
    if (
      pendingRestoreScrollRef.current &&
      pendingRestoreScrollRef.current.sessionId !== sessionId
    ) {
      pendingRestoreScrollRef.current = null
    }
    if (!active || !activeReference) return
    const pending = pendingRestoreScrollRef.current
    if (!pending || pending.sessionId !== sessionId) return
    pendingRestoreScrollRef.current = null

    const root = rootRef.current
    if (!root) return
    const targetTop = pending.scrollTop
    const applyRestore = (): boolean => {
      const scrollEl = findEmbeddedScrollContainer(root)
      if (!scrollEl) return false
      scrollEl.scrollTop = targetTop
      return true
    }
    applyRestore()

    if (typeof requestAnimationFrame !== 'function') return
    let userInteracted = false
    let rafId: number | null = null
    const cancelRestoreOnUserInput = (): void => {
      userInteracted = true
    }
    root.addEventListener('wheel', cancelRestoreOnUserInput, { passive: true, capture: true })
    root.addEventListener('pointerdown', cancelRestoreOnUserInput, { passive: true, capture: true })
    rafId = requestAnimationFrame(() => {
      rafId = null
      if (!userInteracted) {
        applyRestore()
      }
    })
    return () => {
      root.removeEventListener('wheel', cancelRestoreOnUserInput, { capture: true })
      root.removeEventListener('pointerdown', cancelRestoreOnUserInput, { capture: true })
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
    }
  }, [active, activeReference, sessionId])

  return (
    <div
      ref={rootRef}
      className={className ? `${styles.root} ${className}` : styles.root}
      data-apsis-embedded-chat="true"
      data-apsis-embedded-session-id={sessionId}
      data-apsis-embedded-active={active ? 'true' : 'false'}
      data-apsis-drop-scope={hideInheritedHistory ? 'btw' : undefined}
      data-apsis-btw-embedded={hideInheritedHistory ? 'true' : undefined}
    >
      {!active ? null : activeReference ? (
        <ApsisBtwIsolationContext.Provider value={isolationContextValue}>
          <SessionProvider session={activeReference}>{renderConversationSlot()}</SessionProvider>
        </ApsisBtwIsolationContext.Provider>
      ) : retainError ? (
        <div className={styles.statusWrap} role="alert" data-apsis-embedded-error="true">
          <span>{retainError}</span>
          <button
            type="button"
            className={styles.retryBtn}
            onClick={() => setRetrySeq(seq => seq + 1)}
          >
            {t('btw.embedded.retry')}
          </button>
        </div>
      ) : (
        <div className={styles.statusWrap} role="status" data-apsis-embedded-loading="true">
          <span>{t('btw.embedded.loading')}</span>
        </div>
      )}
    </div>
  )
})
