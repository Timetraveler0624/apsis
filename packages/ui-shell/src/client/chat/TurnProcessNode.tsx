import {
  memo,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { type ApsisOrbState } from '../fx/index.js'
import {
  createShellTranslator,
  detectDocumentLocale,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../i18n.js'
import {
  resolveSessionCompactionState,
  type ApsisClientsBundle,
  type ApsisStoreHooks,
} from './apsis-stores.js'
import { buildProcessSummary, classifyProcessStep } from './process-model.js'
import styles from './TurnProcessNode.module.css'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

// ---------------------------------------------------------------------------
// Shared §5 live turn-phase detector (reused by ComposerFxBridge for exact mutex)
// ---------------------------------------------------------------------------

export interface LiveChatBlockLike {
  readonly kind: string
  readonly text?: string
  readonly name?: string
}

export interface LiveRunningCallLike {
  readonly phase?: string
  readonly name?: string
  readonly turn?: number
}

export interface LiveChatSnapshotLike {
  readonly legacy?: {
    readonly partial?: {
      readonly turn: number
      readonly step: number
      readonly blocks: readonly LiveChatBlockLike[]
    } | null
    readonly runningCalls?: readonly LiveRunningCallLike[]
  }
}

export type LiveTurnPhase = 'thinking' | 'tool' | 'search' | 'streaming' | null

export interface DerivedLiveTurnPhase {
  readonly phase: LiveTurnPhase
  /** True ONLY when running AND active assistant turn has non-empty streaming text without active tool calls. */
  readonly isStreamingProse: boolean
  readonly orbState: ApsisOrbState | null
  readonly stepLabelKey: ApsisShellLocaleKey | null
}

const IDLE_LIVE_PHASE: DerivedLiveTurnPhase = Object.freeze({
  phase: null,
  isStreamingProse: false,
  orbState: null,
  stepLabelKey: null,
})

const STREAMING_LIVE_PHASE: DerivedLiveTurnPhase = Object.freeze({
  phase: 'streaming',
  isStreamingProse: true,
  orbState: null,
  stepLabelKey: null,
})

const THINKING_LIVE_PHASE: DerivedLiveTurnPhase = Object.freeze({
  phase: 'thinking',
  isStreamingProse: false,
  orbState: 'solving',
  stepLabelKey: 'chat.process.step.thinkingRunning',
})

const LIVE_PHASE_CACHE = new Map<string, DerivedLiveTurnPhase>()

function internStepLivePhase(
  phase: 'thinking' | 'tool' | 'search',
  orbState: ApsisOrbState,
  stepLabelKey: ApsisShellLocaleKey,
): DerivedLiveTurnPhase {
  if (phase === 'thinking' && orbState === 'solving' && stepLabelKey === 'chat.process.step.thinkingRunning') {
    return THINKING_LIVE_PHASE
  }
  const cacheKey = `${phase}|${orbState}|${stepLabelKey}`
  const existing = LIVE_PHASE_CACHE.get(cacheKey)
  if (existing) return existing
  const created: DerivedLiveTurnPhase = Object.freeze({
    phase,
    isStreamingProse: false,
    orbState,
    stepLabelKey,
  })
  LIVE_PHASE_CACHE.set(cacheKey, created)
  return created
}

/**
 * Computes the single-protagonist §5 live phase from a DSH `ChatSnapshot`.
 * Returns referentially stable frozen singletons so `useChat(selector)` never triggers
 * redundant `useSyncExternalStore` re-renders across rAF chunk updates.
 */
export function deriveLiveTurnPhase(
  snapshot: LiveChatSnapshotLike | null | undefined,
  running: boolean,
  turnFilter?: number,
): DerivedLiveTurnPhase {
  if (!running) {
    return IDLE_LIVE_PHASE
  }

  const runningCalls = snapshot?.legacy?.runningCalls
  if (Array.isArray(runningCalls) && runningCalls.length > 0) {
    const matchingCalls = runningCalls.filter(call => {
      const activePhase =
        call.phase === undefined || call.phase === 'preparing' || call.phase === 'start'
      if (!activePhase) return false
      if (turnFilter !== undefined && call.turn !== undefined && call.turn !== turnFilter) {
        return false
      }
      return true
    })

    if (matchingCalls.length > 0) {
      const latestCall = matchingCalls[matchingCalls.length - 1]
      const classified = classifyProcessStep('tool-call', latestCall?.name)
      return internStepLivePhase(
        classified.category === 'search' ? 'search' : 'tool',
        classified.orbState,
        classified.runningLabelKey,
      )
    }
  }

  const partial = snapshot?.legacy?.partial
  const partialMatchesTurn =
    partial !== null &&
    partial !== undefined &&
    (turnFilter === undefined || partial.turn === turnFilter)

  if (partialMatchesTurn && Array.isArray(partial.blocks) && partial.blocks.length > 0) {
    const lastBlock = partial.blocks[partial.blocks.length - 1]
    if (lastBlock?.kind === 'tool-call') {
      const classified = classifyProcessStep('tool-call', lastBlock.name)
      return internStepLivePhase(
        classified.category === 'search' ? 'search' : 'tool',
        classified.orbState,
        classified.runningLabelKey,
      )
    }

    if (
      lastBlock?.kind === 'text' &&
      typeof lastBlock.text === 'string' &&
      lastBlock.text.trim().length > 0
    ) {
      return STREAMING_LIVE_PHASE
    }

    if (lastBlock?.kind === 'reasoning') {
      return THINKING_LIVE_PHASE
    }
  }

  return THINKING_LIVE_PHASE
}

export function sameDerivedLiveTurnPhase(
  a: DerivedLiveTurnPhase,
  b: DerivedLiveTurnPhase,
): boolean {
  return (
    a.phase === b.phase &&
    a.isStreamingProse === b.isStreamingProse &&
    a.orbState === b.orbState &&
    a.stepLabelKey === b.stepLabelKey
  )
}

// ---------------------------------------------------------------------------
// Pure Presentational Component: ApsisTurnProcessView (reusable by Showcase)
// ---------------------------------------------------------------------------

const LIVE_ORBIT_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.25"
    strokeLinecap="round"
    className={styles.liveOrbitIcon}
    aria-hidden="true"
  >
    <ellipse
      cx="8"
      cy="8"
      rx="6.1"
      ry="3.1"
      transform="rotate(-26 8 8)"
      className={styles.liveOrbitTrack}
    />
    <ellipse
      cx="8"
      cy="8"
      rx="6.1"
      ry="3.1"
      pathLength={100}
      transform="rotate(-26 8 8)"
      className={styles.liveOrbitArc}
    />
    <circle cx="8" cy="8" r="1.25" fill="currentColor" stroke="none" className={styles.liveOrbitCore} />
  </svg>
)

const CHEVRON_RIGHT_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.chevron}
    aria-hidden="true"
  >
    <path d="m6 4 4 4-4 4" />
  </svg>
)

export interface ApsisTurnProcessViewProps {
  /** `'running'` renders Stage 1 live orb (until `isStreamingProse`); `'settled'` renders Stage 2 muted summary. */
  readonly status: 'running' | 'settled'
  /** Enforces §5 mutex: hides live orb immediately once final prose starts streaming. */
  readonly isStreamingProse?: boolean
  /** Orb animation state during Stage 1. Default: `'solving'`. */
  readonly orbState?: ApsisOrbState
  /** Active step label shown beside the live orb (e.g. `思考中…`, `联网检索`, `调用工具`). */
  readonly activeStepLabel?: string
  /** Optional explicit settled summary string (overrides `buildProcessSummary`). */
  readonly summaryLabel?: string
  readonly stepCount?: number
  readonly messageCount?: number
  readonly toolCallCount?: number
  readonly subagentCount?: number
  readonly inlineReasoning?: boolean
  readonly durationMs?: number | null
  readonly outcome?: 'completed' | 'stopped' | 'failed'
  readonly turn?: number
  /** Visual placement of the Stage 1 live orb (`'inline'` default vs `'tail'` anchored below active steps). */
  readonly placement?: 'inline' | 'tail'
  /** Whether the settled process steps are currently expanded. */
  readonly open?: boolean
  /** Whether clicking the settled summary toggles expansion. */
  readonly canToggle?: boolean
  readonly onToggle?: (nextOpen: boolean) => void
  readonly reducedMotion?: boolean
  readonly t?: ShellTranslate
  readonly lang?: 'zh' | 'en'
  readonly className?: string
}

export const ApsisTurnProcessView = memo(function ApsisTurnProcessView({
  status,
  isStreamingProse = false,
  orbState = 'solving',
  activeStepLabel,
  summaryLabel,
  stepCount,
  messageCount = 0,
  toolCallCount = 0,
  subagentCount = 0,
  inlineReasoning = false,
  durationMs = null,
  outcome = 'completed',
  turn,
  placement = 'inline',
  open = false,
  canToggle = true,
  onToggle,
  reducedMotion,
  t: providedT,
  lang,
  className,
}: ApsisTurnProcessViewProps): ReactNode {
  const effectiveLang: 'zh' | 'en' =
    lang ??
    (providedT
      ? /[\u4e00-\u9fff]/.test(providedT('chat.process.step.thinkingDone'))
        ? 'zh'
        : 'en'
      : detectDocumentLocale())
  const fallbackT = useMemo(() => createShellTranslator(effectiveLang), [effectiveLang])
  const t = providedT ?? fallbackT

  if (status === 'running') {
    // §5 single-hero mutex: yield to ApsisBorderBeam the instant final prose starts streaming.
    if (isStreamingProse) {
      return null
    }
    const liveLabel = activeStepLabel ?? t('chat.process.step.thinkingRunning')
    const liveClassName = [
      styles.liveRow,
      placement === 'tail' ? styles.liveRowTail : '',
      className ?? '',
    ]
      .filter(Boolean)
      .join(' ')
    return (
      <div
        className={liveClassName}
        data-apsis-turn-process="live"
        data-apsis-live-orb="true"
        data-apsis-live-orbit="true"
        data-apsis-live-phase={orbState}
        data-apsis-live-orb-placement={placement}
        data-apsis-reduced-motion={reducedMotion ? 'true' : undefined}
        data-turn-process={turn}
        role="status"
        aria-live="polite"
      >
        <span className={styles.liveOrbitWrap} aria-hidden="true">
          {LIVE_ORBIT_ICON}
        </span>
        <span className={styles.liveLabel}>{liveLabel}</span>
      </div>
    )
  }

  const totalToolSteps = Math.max(0, toolCallCount) + Math.max(0, subagentCount)
  const effectiveSteps =
    typeof stepCount === 'number' && Number.isFinite(stepCount)
      ? Math.max(0, Math.floor(stepCount))
      : totalToolSteps > 0
        ? totalToolSteps + (inlineReasoning ? 1 : 0)
        : 0

  const computedSummary =
    summaryLabel ??
    buildProcessSummary({
      steps:
        effectiveSteps > 0
          ? effectiveSteps
          : totalToolSteps === 0 && (inlineReasoning || messageCount === 0)
            ? [{ kind: 'reasoning' }]
            : Math.max(1, messageCount),
      durationMs,
      t,
      lang: effectiveLang,
      outcome,
    })

  const displayLabel = computedSummary || t('chat.process.summary.thoughtOnly')
  const toggleAriaLabel = canToggle
    ? open
      ? t('chat.process.toggle.collapse')
      : t('chat.process.toggle.expand')
    : displayLabel

  return (
    <>
      <span className={styles.srOnly} role="status" aria-live="polite" aria-atomic="true">
        {displayLabel}
      </span>
      <button
        type="button"
        className={className ? `${styles.summaryBtn} ${className}` : styles.summaryBtn}
        data-apsis-turn-process="settled"
        data-open={open ? '' : undefined}
        data-outcome={outcome}
        data-turn-process={turn}
        data-turn-process-messages={messageCount}
        data-turn-process-tool-calls={toolCallCount}
        data-turn-process-subagents={subagentCount}
        disabled={!canToggle}
        aria-expanded={canToggle ? open : undefined}
        aria-label={`${displayLabel} · ${toggleAriaLabel}`}
        onClick={event => {
          event.currentTarget.focus()
          onToggle?.(!open)
        }}
      >
        <span className={styles.summaryText}>{displayLabel}</span>
        {canToggle ? CHEVRON_RIGHT_ICON : null}
      </button>
    </>
  )
})

// ---------------------------------------------------------------------------
// DSH Slot Adapter: conversation.chat.node[key='turn-process'] (priority: -10)
// ---------------------------------------------------------------------------

export interface DshTurnLocationLike {
  readonly kind: string
  readonly turn?: {
    readonly turn: number
    readonly status: 'open' | 'closed'
    readonly start?: { readonly time: number }
    readonly end?: {
      readonly time: number
      readonly data?: { readonly reason?: { readonly kind?: string } }
    }
  }
}

export interface DshTurnProcessNodeDataLike {
  readonly turn: number
  readonly messageCount?: number
  readonly toolCallCount?: number
  readonly subagentCount?: number
  readonly inlineReasoning?: boolean
}

export interface DshTurnProcessOwnerStateLike {
  readonly foldable: boolean
  readonly hasContent: boolean
  readonly open: boolean
  readonly setOpen: (open: boolean) => void
}

export interface ApsisTurnProcessSlotProps {
  readonly sessionId?: string
  readonly node: {
    readonly kind: 'turn-process'
    readonly key?: string
    readonly location?: DshTurnLocationLike
    readonly data: DshTurnProcessNodeDataLike
  }
  readonly turnProcess?: DshTurnProcessOwnerStateLike
  readonly useSession?: <R>(selector: (snapshot: { readonly running?: boolean } | undefined) => R) => R
  readonly useChat?: <R>(selector: (snapshot: LiveChatSnapshotLike) => R) => R
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface ApsisTurnProcessSlotOptions {
  readonly hooks?: Pick<ApsisStoreHooks, 'useCoreInfra'>
  readonly getClients?: () => Pick<ApsisClientsBundle, 'coreInfra'>
}

export function createApsisTurnProcessSlot(
  resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate,
  options?: ApsisTurnProcessSlotOptions,
): (props: ApsisTurnProcessSlotProps) => ReactNode {
  const useCoreInfraHook = options?.hooks?.useCoreInfra
  const ApsisTurnProcessSlotInner = memo(function ApsisTurnProcessSlotInner({
    sessionId,
    node,
    turnProcess,
    useSession,
    useChat,
    t: slotT,
  }: ApsisTurnProcessSlotProps): ReactNode {
    const t = resolveT(slotT)
    const coreInfraSnapshot = useCoreInfraHook ? useCoreInfraHook() : null
    const compactionState = useMemo(
      () => resolveSessionCompactionState(coreInfraSnapshot, sessionId),
      [coreInfraSnapshot, sessionId],
    )
    const location = node?.location
    const turnInfo =
      location && (location.kind === 'turn' || location.kind === 'step') ? location.turn : undefined
    const isClosed = turnInfo?.status === 'closed'

    const sessionRunning =
      typeof useSession === 'function' ? Boolean(useSession(s => s?.running)) : false
    const targetTurn = node?.data?.turn
    const shouldInspectLive = !isClosed && sessionRunning

    const livePhase =
      typeof useChat === 'function'
        ? useChat(snapshot => deriveLiveTurnPhase(snapshot, shouldInspectLive, targetTurn))
        : deriveLiveTurnPhase(undefined, shouldInspectLive, targetTurn)

    const anchorRef = useRef<HTMLSpanElement | null>(null)
    const [tailPortalHost, setTailPortalHost] = useState<HTMLSpanElement | null>(null)
    const shouldMountTailOrb = !isClosed && sessionRunning && !livePhase.isStreamingProse
    const shouldCollapseTopTurnRow =
      shouldInspectLive && (tailPortalHost !== null || livePhase.isStreamingProse)

    // Stamp explicit attributes on `[data-chat-flow]` & `[data-chat-flow-kind='turn-process']`
    // so `host-overrides.css` Rule 14 never attaches subtree `:has(...)` to the 100+ step chat flow.
    useIsomorphicLayoutEffect(() => {
      if (!shouldInspectLive) return
      const anchorEl = anchorRef.current
      if (!anchorEl || typeof anchorEl.closest !== 'function') return
      const flowEl = anchorEl.closest<HTMLElement>('[data-chat-flow]')
      if (!flowEl) return
      flowEl.setAttribute('data-apsis-flow-running', 'true')
      return () => {
        flowEl.removeAttribute('data-apsis-flow-running')
      }
    }, [shouldInspectLive])

    useIsomorphicLayoutEffect(() => {
      if (!shouldCollapseTopTurnRow) return
      const anchorEl = anchorRef.current
      if (!anchorEl || typeof anchorEl.closest !== 'function') return
      const turnProcessEl = anchorEl.closest<HTMLElement>("[data-chat-flow-kind='turn-process']")
      if (!turnProcessEl) return
      turnProcessEl.setAttribute('data-apsis-turn-collapse', 'true')
      return () => {
        turnProcessEl.removeAttribute('data-apsis-turn-collapse')
      }
    }, [shouldCollapseTopTurnRow])

    // W-23: Anchor the live Apsis thinking orb at DSH's tail `[data-chat-running]` slot
    // so long multi-step tool chains keep the orbital indicator visible right below the
    // newest active step instead of scrolling out of view above the step list.
    useIsomorphicLayoutEffect(() => {
      if (!shouldMountTailOrb || typeof document === 'undefined') {
        setTailPortalHost(null)
        return
      }
      const anchorEl = anchorRef.current
      if (!anchorEl || typeof anchorEl.closest !== 'function') {
        setTailPortalHost(null)
        return
      }
      const flowEl = anchorEl.closest<HTMLElement>('[data-chat-flow]')
      if (!flowEl || typeof flowEl.querySelector !== 'function') {
        setTailPortalHost(null)
        return
      }

      let boundRunningEl: HTMLElement | null = null
      let portalHost: HTMLSpanElement | null = null

      const detachTailHost = (): void => {
        if (portalHost) {
          portalHost.remove()
          portalHost = null
        }
        if (boundRunningEl) {
          boundRunningEl.removeAttribute('data-apsis-tail-orb-host')
          boundRunningEl = null
        }
        setTailPortalHost(null)
      }

      const syncTailHost = (): void => {
        const runningEl = flowEl.querySelector<HTMLElement>(
          '[data-chat-running]:not([data-holding])',
        )
        if (!runningEl) {
          if (boundRunningEl || portalHost) {
            detachTailHost()
          }
          return
        }
        if (runningEl === boundRunningEl && portalHost && portalHost.isConnected) {
          return
        }
        detachTailHost()
        boundRunningEl = runningEl
        boundRunningEl.setAttribute('data-apsis-tail-orb-host', 'true')
        portalHost = document.createElement('span')
        portalHost.className = styles.tailPortalHost ?? ''
        portalHost.setAttribute('data-apsis-tail-orb-portal', 'true')
        boundRunningEl.appendChild(portalHost)
        setTailPortalHost(portalHost)
      }

      syncTailHost()

      let observer: MutationObserver | null = null
      if (typeof MutationObserver !== 'undefined') {
        observer = new MutationObserver((records) => {
          const relevant = records.some((record) => {
            const target = record.target
            if (!target || target.nodeType !== 1) return true
            const el = target as Element
            if (typeof el.closest !== 'function') return true
            return el.closest('[data-step-process-body], [data-tool], [data-variant="think"]') === null
          })
          if (relevant) {
            syncTailHost()
          }
        })
        observer.observe(flowEl, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-holding'],
        })
      }

      return () => {
        observer?.disconnect()
        detachTailHost()
      }
    }, [shouldMountTailOrb])

    if (!isClosed) {
      if (!sessionRunning && !compactionState.active) {
        return null
      }
      const isCompactingNow = Boolean(compactionState.active)
      const liveView = (
        <ApsisTurnProcessView
          status="running"
          isStreamingProse={!isCompactingNow && livePhase.isStreamingProse}
          orbState={isCompactingNow ? 'solving' : (livePhase.orbState ?? 'solving')}
          activeStepLabel={
            isCompactingNow
              ? t('chat.process.step.compacting')
              : livePhase.stepLabelKey
                ? t(livePhase.stepLabelKey)
                : t('chat.process.step.thinkingRunning')
          }
          turn={targetTurn}
          placement={tailPortalHost ? 'tail' : 'inline'}
          t={t}
        />
      )
      return (
        <>
          <span
            ref={anchorRef}
            className={styles.tailAnchor}
            data-apsis-turn-running="true"
            data-apsis-streaming-prose={!isCompactingNow && livePhase.isStreamingProse ? 'true' : 'false'}
            aria-hidden="true"
          />
          {tailPortalHost && typeof document !== 'undefined'
            ? createPortal(liveView, tailPortalHost)
            : liveView}
          {compactionState.lastError && !isCompactingNow ? (
            <div className={styles.compactionWarn} role="status" data-apsis-compaction-warn="true">
              <span>{t('chat.compaction.failed')}</span>
              {sessionId ? (
                <button
                  type="button"
                  className={styles.compactionWarnDismiss}
                  onClick={() => {
                    void options?.getClients?.().coreInfra?.clearCompactionError?.(sessionId)
                  }}
                >
                  {t('chat.compaction.dismiss')}
                </button>
              ) : null}
            </div>
          ) : null}
        </>
      )
    }

    if (!turnProcess) {
      return null
    }

    const reasonKind = turnInfo?.end?.data?.reason?.kind
    const stopped = reasonKind === 'aborted' || reasonKind === 'interrupted'
    const failed = reasonKind === 'error'
    const alwaysOpen = stopped || failed
    const open = !turnProcess.foldable || turnProcess.open
    const canToggle = turnProcess.foldable && turnProcess.hasContent && !alwaysOpen

    const elapsedMs =
      turnInfo?.start !== undefined && turnInfo?.end !== undefined && !stopped && !failed
        ? Math.max(1000, turnInfo.end.time - turnInfo.start.time)
        : null

    const outcome: 'completed' | 'stopped' | 'failed' = stopped
      ? 'stopped'
      : failed
        ? 'failed'
        : 'completed'

    return (
      <ApsisTurnProcessView
        status="settled"
        turn={targetTurn}
        messageCount={node.data.messageCount ?? 0}
        toolCallCount={node.data.toolCallCount ?? 0}
        subagentCount={node.data.subagentCount ?? 0}
        inlineReasoning={Boolean(node.data.inlineReasoning)}
        durationMs={elapsedMs}
        outcome={outcome}
        open={open}
        canToggle={canToggle}
        onToggle={nextOpen => {
          turnProcess.setOpen(nextOpen)
        }}
        t={t}
      />
    )
  })

  return function ApsisTurnProcessSlot(props: ApsisTurnProcessSlotProps): ReactNode {
    const hookKey = `${Number(typeof props.useSession === 'function')}:${Number(typeof props.useChat === 'function')}`
    return <ApsisTurnProcessSlotInner key={hookKey} {...props} />
  }
}
