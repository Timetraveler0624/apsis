import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { usePrefersReducedMotion } from '../fx/reduced-motion.js'
import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../i18n.js'
import {
  resolveSessionCompactionState,
  type ApsisClientsBundle,
  type ApsisStoreHooks,
} from '../chat/apsis-stores.js'
import {
  AnchoredPrismPopover,
  clampNumber,
  formatCompactTokens,
} from './prism-popover.js'
import styles from './ApsisContextVial.module.css'

export type ContextVialLevel = 'normal' | 'warn' | 'danger'

export type ContextSpliceKey = 'system' | 'tools' | 'messages'

export interface ContextPressureProjectionLike {
  readonly projectedTokens?: number
  readonly pressureTokens?: number
  readonly contextWindow?: number
}

export interface ContextBreakdownProjectionLike {
  readonly systemTokens: number
  readonly toolsTokens: number
  readonly messageTokens: number
}

export interface ContextVialOccupancy {
  readonly percent: number
  readonly usedTokens: number
  readonly contextWindow: number
  readonly level: ContextVialLevel
  /** True when backend has not yet probed the model context window; avoids displaying a fabricated window cap. */
  readonly unknownWindow?: boolean
}

export interface ContextSpliceSegment {
  readonly key: ContextSpliceKey
  readonly labelKey: ApsisShellLocaleKey
  readonly tokens: number
  /** Proportional bar width in `[0, 100]` relative to `contextWindow`. */
  readonly barWidthPercent: number
  /** Share of currently used tokens (`[0, 100]`). */
  readonly shareOfUsedPercent: number
}

const WARN_THRESHOLD_PERCENT = 75
const DANGER_THRESHOLD_PERCENT = 90

const SPLICE_ORDER: readonly {
  readonly key: ContextSpliceKey
  readonly field: keyof ContextBreakdownProjectionLike
  readonly labelKey: ApsisShellLocaleKey
}[] = [
  { key: 'system', field: 'systemTokens', labelKey: 'chat.context.system' },
  { key: 'tools', field: 'toolsTokens', labelKey: 'chat.context.tools' },
  { key: 'messages', field: 'messageTokens', labelKey: 'chat.context.messages' },
]

const LEVEL_STATUS_KEY: Readonly<Record<ContextVialLevel, ApsisShellLocaleKey>> = {
  normal: 'vial.status.normal',
  warn: 'vial.status.warn',
  danger: 'vial.status.danger',
}

/**
 * Classifies context usage percentage into the 3-tier liquid palette:
 * `<75%` normal, `75-89%` warn, `>=90%` danger.
 */
export function resolveContextVialLevel(percent: number): ContextVialLevel {
  if (!Number.isFinite(percent)) return 'normal'
  if (percent >= DANGER_THRESHOLD_PERCENT) return 'danger'
  if (percent >= WARN_THRESHOLD_PERCENT) return 'warn'
  return 'normal'
}

/**
 * Computes bounded display occupancy from a DSH `contextPressure` projection.
 * Returns `null` until both token count and positive `contextWindow` are known.
 */
export function computeContextOccupancy(
  pressure: ContextPressureProjectionLike | null | undefined,
): ContextVialOccupancy | null {
  if (!pressure || typeof pressure !== 'object') return null
  const rawUsed = pressure.projectedTokens ?? pressure.pressureTokens
  const rawWindow = pressure.contextWindow
  if (
    typeof rawUsed !== 'number' ||
    !Number.isFinite(rawUsed) ||
    typeof rawWindow !== 'number' ||
    !Number.isFinite(rawWindow) ||
    rawWindow <= 0
  ) {
    return null
  }
  const usedTokens = Math.max(0, rawUsed)
  const percent = clampNumber(Math.round((usedTokens / rawWindow) * 100), 0, 100)
  return {
    percent,
    usedTokens,
    contextWindow: rawWindow,
    level: resolveContextVialLevel(percent),
  }
}

/**
 * Produces `[H20]` splice-order segments (`system -> tools -> messages`).
 * Keeps total bar length anchored to `occupancy.percent` while scaling individual
 * slices proportionally from heuristic `breakdown` counts.
 */
export function buildContextSpliceSegments(
  occupancy: ContextVialOccupancy,
  breakdown: ContextBreakdownProjectionLike | null | undefined,
): readonly ContextSpliceSegment[] {
  if (!breakdown || typeof breakdown !== 'object') return []
  const rawCounts = SPLICE_ORDER.map(item => {
    const raw = breakdown[item.field]
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0
  })
  const total = rawCounts.reduce((acc, n) => acc + n, 0)
  if (total <= 0) {
    return SPLICE_ORDER.map(item => ({
      key: item.key,
      labelKey: item.labelKey,
      tokens: 0,
      barWidthPercent: 0,
      shareOfUsedPercent: 0,
    }))
  }

  return SPLICE_ORDER.map((item, idx) => {
    const tokens = rawCounts[idx] ?? 0
    const fraction = tokens / total
    return {
      key: item.key,
      labelKey: item.labelKey,
      tokens,
      barWidthPercent: Number((occupancy.percent * fraction).toFixed(2)),
      shareOfUsedPercent: Math.round(fraction * 100),
    }
  })
}

export interface ApsisContextVialProps {
  readonly pressure?: ContextPressureProjectionLike | null
  readonly breakdown?: ContextBreakdownProjectionLike | null
  /** Explicit occupancy override (useful for Showcase / pure tests). */
  readonly occupancy?: ContextVialOccupancy | null
  /** Bubbles animate strictly when `streaming === true` and reduced-motion is off. */
  readonly streaming?: boolean
  readonly compacting?: boolean
  readonly compactDisabled?: boolean
  readonly autoThresholdRatio?: number
  readonly compactionErrorMessage?: string | null
  readonly onDismissCompactionError?: () => void
  readonly onCompact?: () => void | Promise<unknown>
  /** Close the breakdown popover immediately when clicking compact (e.g. when the host opens a confirmation modal). */
  readonly closeOnCompact?: boolean
  /** Notifies host whenever the breakdown popover opens or closes (e.g. to dismiss sibling popovers). */
  readonly onOpenChange?: (open: boolean) => void
  readonly reducedMotion?: boolean
  readonly t?: ShellTranslate
  readonly className?: string
}

/**
 * Mini crystal-glass Context Vial (`12×20px` glass tube + meniscus + tabular percentage).
 * Strictly 0fps while idle; opens `[H20]` splice-order breakdown popover with hover slice
 * highlighting and one-click `/compact`.
 */
export function ApsisContextVial({
  pressure,
  breakdown,
  occupancy: explicitOccupancy,
  streaming = false,
  compacting: controlledCompacting,
  compactDisabled = false,
  autoThresholdRatio,
  compactionErrorMessage,
  onDismissCompactionError,
  onCompact,
  closeOnCompact = false,
  onOpenChange,
  reducedMotion: reducedMotionOverride,
  t: providedT,
  className,
}: ApsisContextVialProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const reducedMotion = usePrefersReducedMotion(reducedMotionOverride)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverId = useId()
  const mountedRef = useRef(true)

  const [open, setOpen] = useState(false)
  const openRef = useRef(false)
  const [hoveredSlice, setHoveredSlice] = useState<ContextSpliceKey | null>(null)
  const [localCompacting, setLocalCompacting] = useState(false)
  const [compactError, setCompactError] = useState<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const occupancy = useMemo(
    () => explicitOccupancy ?? computeContextOccupancy(pressure),
    [explicitOccupancy, pressure],
  )

  const updateOpen = useCallback(
    (next: boolean) => {
      if (openRef.current === next) return
      openRef.current = next
      setOpen(next)
      if (!next) {
        setHoveredSlice(null)
      }
      onOpenChange?.(next)
    },
    [onOpenChange],
  )

  useEffect(() => {
    if (!occupancy && open) {
      updateOpen(false)
    }
  }, [occupancy, open, updateOpen])

  const handleClose = useCallback(() => {
    updateOpen(false)
  }, [updateOpen])

  const isCompacting = Boolean(controlledCompacting) || localCompacting

  const handleCompact = useCallback(async () => {
    if (!onCompact || isCompacting || compactDisabled) return
    setCompactError(null)
    if (closeOnCompact) {
      handleClose()
    }
    setLocalCompacting(true)
    try {
      await onCompact()
    } catch (err) {
      if (mountedRef.current) {
        setCompactError(err instanceof Error ? err.message : t('chat.error.sendFailed'))
      }
    } finally {
      if (mountedRef.current) {
        setLocalCompacting(false)
      }
    }
  }, [onCompact, isCompacting, compactDisabled, closeOnCompact, handleClose, t])

  const segments = useMemo(
    () => (occupancy ? buildContextSpliceSegments(occupancy, breakdown) : []),
    [occupancy, breakdown],
  )

  if (!occupancy) return null

  const { percent, usedTokens, contextWindow, level, unknownWindow } = occupancy
  const bubbling = (streaming || isCompacting) && !reducedMotion && (percent > 0 || (Boolean(unknownWindow) && usedTokens > 0))
  const reading = unknownWindow
    ? usedTokens > 0
      ? `~${formatCompactTokens(usedTokens)}`
      : '--'
    : `${percent}%`
  const ariaLabel = unknownWindow
    ? t('vial.title')
    : t('chat.context.percent', { percent })
  const statusText = isCompacting ? t('vial.compacting') : t(LEVEL_STATUS_KEY[level])
  const autoThresholdPercent =
    typeof autoThresholdRatio === 'number' && Number.isFinite(autoThresholdRatio)
      ? Math.round(clampNumber(autoThresholdRatio, 0.15, 0.85) * 100)
      : null

  const liquidStyle: CSSProperties = {
    height: unknownWindow ? '0%' : `${percent}%`,
  }

  const visibleBarSegments = segments.filter(seg => seg.barWidthPercent > 0)
  const hasBreakdown = segments.length > 0 && visibleBarSegments.length > 0
  const triggerClass = className ? `${styles.trigger} ${className}` : styles.trigger

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClass}
        data-apsis-context-vial="true"
        data-level={level}
        data-percent={unknownWindow ? 'unknown' : percent}
        data-streaming={streaming ? 'true' : 'false'}
        data-bubbling={bubbling ? 'true' : 'false'}
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title={`${ariaLabel} · ${statusText}`}
        onClick={() => updateOpen(!open)}
      >
        <span className={styles.tube} aria-hidden="true">
          <span className={styles.liquid} style={liquidStyle}>
            {!unknownWindow && percent > 0 ? <span className={styles.meniscus} /> : null}
          </span>
          {bubbling ? (
            <span className={styles.bubbles} data-apsis-vial-bubbles="true">
              <span className={`${styles.bubble} ${styles.bubbleLeft}`} />
              <span className={`${styles.bubble} ${styles.bubbleRight}`} />
            </span>
          ) : null}
        </span>
        <span className={styles.percentLabel}>{reading}</span>
      </button>

      <AnchoredPrismPopover
        open={open}
        anchorRef={triggerRef}
        side="top"
        align="end"
        id={popoverId}
        role="dialog"
        ariaLabel={t('vial.title')}
        className={styles.vialPopover}
        dataTestAttr="context-vial"
        onClose={handleClose}
      >
        <div className={styles.popoverHeader}>
          <span className={styles.popoverTitleGroup}>
            <span className={styles.popoverTitle}>{t('vial.title')}</span>
            <span className={styles.statusBadge} data-level={level}>
              {statusText}
            </span>
          </span>
          <span className={styles.tokenTotals} data-apsis-vial-totals="true">
            {unknownWindow
              ? `~${formatCompactTokens(usedTokens)}`
              : `~${formatCompactTokens(usedTokens)} / ${formatCompactTokens(contextWindow)}`}
          </span>
        </div>

        <div className={styles.spliceBar} data-apsis-vial-bar="true" aria-hidden="true">
          {hasBreakdown ? (
            visibleBarSegments.map(seg => {
              const highlighted = hoveredSlice === seg.key
              const dimmed = hoveredSlice !== null && hoveredSlice !== seg.key
              return (
                <div
                  key={seg.key}
                  className={styles.spliceSegment}
                  data-slice={seg.key}
                  data-highlighted={highlighted ? 'true' : 'false'}
                  data-dimmed={dimmed ? 'true' : 'false'}
                  style={{ width: `${seg.barWidthPercent}%` }}
                  onMouseEnter={() => setHoveredSlice(seg.key)}
                  onMouseLeave={() => setHoveredSlice(null)}
                />
              )
            })
          ) : percent > 0 ? (
            <div
              className={styles.spliceSegment}
              data-slice="total"
              data-highlighted="false"
              data-dimmed="false"
              style={{ width: `${percent}%` }}
            />
          ) : null}
        </div>

        {segments.length > 0 ? (
          <div className={styles.rows} role="list" aria-label={t('vial.title')}>
            {segments.map(seg => {
              const highlighted = hoveredSlice === seg.key
              const dimmed = hoveredSlice !== null && hoveredSlice !== seg.key
              return (
                <div
                  key={seg.key}
                  role="listitem"
                  tabIndex={0}
                  className={styles.sliceRow}
                  data-apsis-vial-row={seg.key}
                  data-interactive="true"
                  data-highlighted={highlighted ? 'true' : 'false'}
                  data-dimmed={dimmed ? 'true' : 'false'}
                  onMouseEnter={() => setHoveredSlice(seg.key)}
                  onMouseLeave={() => setHoveredSlice(null)}
                  onFocus={() => setHoveredSlice(seg.key)}
                  onBlur={() => setHoveredSlice(null)}
                >
                  <span className={styles.sliceLeft}>
                    <span className={styles.swatch} data-slice={seg.key} aria-hidden="true" />
                    <span>{t(seg.labelKey)}</span>
                  </span>
                  <span className={styles.sliceValues}>
                    <span>{`~${formatCompactTokens(seg.tokens)}`}</span>
                    <span className={styles.sliceShare}>{`${seg.shareOfUsedPercent}%`}</span>
                  </span>
                </div>
              )
            })}
          </div>
        ) : null}

        <div className={styles.windowRow} data-apsis-vial-window="true">
          <span>{t('chat.context.window')}</span>
          <span>{unknownWindow ? t('vial.windowUnknown') : formatCompactTokens(contextWindow)}</span>
        </div>

        {autoThresholdPercent !== null ? (
          <div className={styles.windowRow} data-apsis-vial-threshold="true">
            <span>{t('vial.autoThreshold')}</span>
            <span>{`${autoThresholdPercent}%`}</span>
          </div>
        ) : null}

        {compactError || compactionErrorMessage ? (
          <div className={styles.errorNotice} role="alert">
            <span>{compactError ?? `${t('vial.compactionFailed')}：${compactionErrorMessage}`}</span>
            {!compactError && compactionErrorMessage && onDismissCompactionError ? (
              <button
                type="button"
                className={styles.compactBtn}
                onClick={() => {
                  void Promise.resolve(onDismissCompactionError()).catch(err => {
                    setCompactError(
                      err instanceof Error && err.message.trim().length > 0
                        ? err.message
                        : t('chat.memory.actionFailed'),
                    )
                  })
                }}
              >
                {t('chat.compaction.dismiss')}
              </button>
            ) : null}
          </div>
        ) : null}

        {onCompact ? (
          <button
            type="button"
            className={styles.compactBtn}
            data-apsis-vial-compact="true"
            aria-busy={isCompacting}
            disabled={isCompacting || compactDisabled}
            onClick={() => {
              void handleCompact()
            }}
          >
            {isCompacting ? t('vial.compacting') : t('vial.compact')}
          </button>
        ) : null}
      </AnchoredPrismPopover>
    </>
  )
}

// ---------------------------------------------------------------------------
// DSH `conversation.composer.dock` slot adapter factory
// ---------------------------------------------------------------------------

export interface ContextVialSlotRuntimeProps {
  readonly sessionId?: string
  readonly useSession?: <R>(
    selector: (snapshot: { readonly running?: boolean; readonly blank?: boolean } | undefined) => R,
  ) => R
  readonly useProjection?: <R = unknown>(key: string, selector?: (value: unknown) => R) => R
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface ContextVialSlotFactoryDeps {
  readonly resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate
  readonly runCommand?: (sessionId: string, commandLine: string) => Promise<unknown>
  readonly hooks?: Pick<ApsisStoreHooks, 'useCoreInfra'>
  readonly getClients?: () => Pick<ApsisClientsBundle, 'coreInfra'>
}

export function createApsisContextVialSlot(
  deps: ContextVialSlotFactoryDeps,
): (props: ContextVialSlotRuntimeProps) => ReactNode {
  const useCoreInfraHook = deps.hooks?.useCoreInfra
  function ApsisContextVialSlotInner(props: ContextVialSlotRuntimeProps): ReactNode {
    const t = deps.resolveT(props.t)
    const sessionId = props.sessionId
    const coreInfraSnapshot = useCoreInfraHook ? useCoreInfraHook() : null
    const compactionState = useMemo(
      () => resolveSessionCompactionState(coreInfraSnapshot, sessionId),
      [coreInfraSnapshot, sessionId],
    )
    const running =
      typeof props.useSession === 'function' ? Boolean(props.useSession(s => s?.running)) : false
    const pressure =
      typeof props.useProjection === 'function'
        ? props.useProjection<ContextPressureProjectionLike | undefined>('contextPressure', v =>
            v && typeof v === 'object' ? (v as ContextPressureProjectionLike) : undefined,
          )
        : undefined
    const breakdown =
      typeof props.useProjection === 'function'
        ? props.useProjection<ContextBreakdownProjectionLike | undefined>('contextBreakdown', v =>
            v && typeof v === 'object' ? (v as ContextBreakdownProjectionLike) : undefined,
          )
        : undefined

    const handleCompact = useCallback(async () => {
      if (!sessionId || !deps.runCommand) return
      await deps.runCommand(sessionId, '/compact')
    }, [sessionId])

    const handleDismissError = useCallback(async () => {
      if (!sessionId) return
      const cleared = await deps.getClients?.().coreInfra?.clearCompactionError?.(sessionId)
      if (cleared === false) {
        throw new Error(t('chat.memory.actionFailed'))
      }
    }, [sessionId, t])

    return (
      <ApsisContextVial
        pressure={pressure}
        breakdown={breakdown}
        streaming={running}
        compacting={Boolean(compactionState.active)}
        autoThresholdRatio={compactionState.autoThresholdRatio}
        compactionErrorMessage={compactionState.lastError?.message ?? null}
        onDismissCompactionError={compactionState.lastError ? handleDismissError : undefined}
        compactDisabled={running || Boolean(compactionState.active) || !sessionId}
        onCompact={sessionId && deps.runCommand ? handleCompact : undefined}
        t={t}
      />
    )
  }

  return function ApsisContextVialSlot(props: ContextVialSlotRuntimeProps): ReactNode {
    const hookKey = `${Number(Boolean(props.sessionId))}:${Number(typeof props.useSession === 'function')}:${Number(typeof props.useProjection === 'function')}`
    return <ApsisContextVialSlotInner key={hookKey} {...props} />
  }
}
