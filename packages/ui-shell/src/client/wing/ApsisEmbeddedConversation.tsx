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
    options: { readonly source: string; readonly signal?: AbortSignal },
  ): EmbeddedSessionReferenceLike
  refresh?(): Promise<void>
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
    selector: (snapshot: { readonly activeTargets?: { readonly size?: number } }) => R,
  ) => R
  readonly renderFactorySlot?: (
    name: string,
    ownerProps: Readonly<Record<string, unknown>>,
    overrides?: { readonly slots?: Readonly<Record<string, unknown>> },
  ) => ReactNode
}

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
  const conversation = props.useConversation ? props.useConversation(value => value) : undefined
  if (typeof props.renderFactorySlot !== 'function') return null

  const active =
    (conversation?.activeTargets?.size ?? 0) > 0 ||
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

/**
 * Pure DOM helper used by `/btw` embedded conversations (`hideInheritedHistory: true`):
 * locates the actual chat row container (supporting both DSH's nested
 * `[data-chat-flow] > [data-slot="conversation.chat.flow"]` wrapper and flat test DOM),
 * marks `[data-chat-flow-kind='inherited-history']` and every preceding sibling with
 * `data-apsis-btw-inherited="true"`, and sets `data-apsis-btw-reached-fork="true"` on `rootEl`
 * ONLY once the fork boundary is confirmed in DOM (so `[data-chat-history]` stays usable for
 * loading/retrying earlier turns of long `/btw` branches until the fork point is reached).
 */
export function markInheritedBtwFlowNodes(rootEl: Element | null | undefined): boolean {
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
    setReachedFork(false)
    return false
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
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]
    if (!child) continue
    if (dividerIdx >= 0 && i <= dividerIdx) {
      if (child.getAttribute('data-apsis-btw-inherited') !== 'true') {
        child.setAttribute('data-apsis-btw-inherited', 'true')
      }
    } else if (child.hasAttribute('data-apsis-btw-inherited')) {
      child.removeAttribute('data-apsis-btw-inherited')
    }
  }
  if (dividerIdx >= 0) {
    setReachedFork(true)
    return true
  }
  setReachedFork(false)
  return false
}

export interface ApsisEmbeddedConversationProps {
  readonly ctx: ApsisServiceLookupLike
  readonly sessionId: string
  /** Retention source label forwarded to `ctx.sessions.retain(id, { source })`. */
  readonly source: string
  readonly SessionProvider: EmbeddedSessionProviderComponent
  readonly renderConversationSlot: () => ReactNode
  /** When true (for `/btw` rightbar branches), hides inherited parent turns above the fork divider. */
  readonly hideInheritedHistory?: boolean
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
  const sessionsListObs = sessionsSvc?.list
  const retainFn = sessionsSvc?.retain
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [retrySeq, setRetrySeq] = useState(0)
  const [retainError, setRetainError] = useState<string | null>(null)
  const [retained, setRetained] = useState<{
    readonly sessionId: string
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
  const catalogPresenceKey = resolvedCatalogId ?? ''

  // Request a list refresh once if the session (e.g. brand-new `/btw` branch) is not yet in `sessions.list`.
  const refreshedForRef = useRef<string>('')
  useEffect(() => {
    void listSnap
    const svc = sessionsSvcRef.current
    if (!sessionId || !svc || resolvedCatalogId) return
    const refreshKey = `${sessionId}:${String(retrySeq)}`
    if (refreshedForRef.current === refreshKey) return
    refreshedForRef.current = refreshKey
    void svc.refresh?.().catch(() => {
      // Handled gracefully by retry timeout if session truly does not exist.
    })
  }, [sessionId, resolvedCatalogId, retrySeq, listSnap])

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
          ...(controller ? { signal: controller.signal } : {}),
        })
        activeController = controller
        activeRef = ref
        setRetainError(prev => (prev === null ? prev : null))
        setRetained({ sessionId, ref })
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
  }, [sessionId, catalogPresenceKey, resolvedCatalogId, retainFn, source, retrySeq])

  // Local MutationObserver for `/btw` branches: hides inherited parent turns above the fork divider with zero global `:has()`.
  useIsomorphicLayoutEffect(() => {
    const container = rootRef.current
    if (!hideInheritedHistory) {
      if (container?.hasAttribute('data-apsis-btw-reached-fork')) {
        container.removeAttribute('data-apsis-btw-reached-fork')
      }
      return
    }
    if (!container) return

    const sync = (): void => {
      markInheritedBtwFlowNodes(container)
    }
    sync()

    if (typeof MutationObserver !== 'function') return
    const observer = new MutationObserver(sync)
    observer.observe(container, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-chat-flow-kind'],
    })
    return () => {
      observer.disconnect()
    }
  }, [hideInheritedHistory, sessionId, retained])

  const activeReference = retained && retained.sessionId === sessionId ? retained.ref : null
  const onSessionRef = useContext(ApsisEmbeddedSessionRefContext)
  useEffect(() => {
    if (!onSessionRef) return
    onSessionRef(sessionId, activeReference)
    return () => {
      onSessionRef(sessionId, null)
    }
  }, [onSessionRef, sessionId, activeReference])

  return (
    <div
      ref={rootRef}
      className={className ? `${styles.root} ${className}` : styles.root}
      data-apsis-embedded-chat="true"
      data-apsis-embedded-session-id={sessionId}
      data-apsis-btw-embedded={hideInheritedHistory ? 'true' : undefined}
    >
      {activeReference ? (
        <SessionProvider session={activeReference}>{renderConversationSlot()}</SessionProvider>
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
