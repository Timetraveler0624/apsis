import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../i18n.js'
import type { HostObservable } from '../shell/layout-store.js'
import {
  fuzzyMatchModelQuery,
  ratioForHysteresisIndex,
  ratioFromPointerX,
  resolveEffectiveModelEffort,
  stepHysteresisIndex,
  writeRememberedModelEffort,
  type MinimalModelEffortStorage,
} from './hysteresis-slider.js'
import { AnchoredPrismPopover } from './prism-popover.js'
import styles from './ApsisModelEffortPicker.module.css'

// ---------------------------------------------------------------------------
// Decoupled catalog & directory types (compatible with DSH `ui-model-selection`)
// ---------------------------------------------------------------------------

export interface PrismModelReasoningEffortLike {
  readonly id: string
  readonly name: string
}

export interface PrismModelReasoningLike {
  readonly defaultEffort?: string
  readonly efforts: readonly PrismModelReasoningEffortLike[]
}

export interface PrismModelCatalogEntryLike {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: PrismModelReasoningLike
}

export interface PrismModelProviderGroupLike {
  readonly id: string
  readonly name: string
  readonly models: readonly PrismModelCatalogEntryLike[]
}

export interface PrismModelSelectionLike {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface PrismModelDirectoryStateLike {
  readonly current: PrismModelSelectionLike | null
  readonly retainedEffort?: string
  readonly routable?: boolean | null
  readonly groups: readonly PrismModelProviderGroupLike[]
  readonly status?: 'idle' | 'loading' | 'ready' | 'selecting' | 'error'
  readonly pending?: PrismModelSelectionLike | null
  readonly error?: string | null
}

export interface PrismModelDirectoryLike {
  readonly store: HostObservable<PrismModelDirectoryStateLike>
  load(): Promise<unknown>
  select(
    selection: PrismModelSelectionLike,
  ): Promise<{ readonly ok: boolean; readonly error?: { readonly code?: string; readonly message?: string } } | void>
}

// ---------------------------------------------------------------------------
// Icons & effort localization helpers
// ---------------------------------------------------------------------------

const CHEVRON_ICON = (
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
    <path d="m4.5 6.25 3.5 3.5 3.5-3.5" />
  </svg>
)

const SEARCH_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={styles.searchIcon}
    aria-hidden="true"
  >
    <circle cx="7.25" cy="7.25" r="4.5" />
    <path d="m10.75 10.75 3 3" />
  </svg>
)

const EFFORT_ID_TO_LOCALE_KEY: Readonly<Record<string, ApsisShellLocaleKey>> = {
  none: 'model.effort.none',
  off: 'model.effort.none',
  minimal: 'model.effort.low',
  low: 'model.effort.low',
  medium: 'model.effort.medium',
  high: 'model.effort.high',
  max: 'model.effort.max',
  xhigh: 'model.effort.max',
}

export function resolveEffortDisplayLabel(
  effort: PrismModelReasoningEffortLike,
  t: ShellTranslate,
): string {
  const normalizedId = effort.id.trim().toLowerCase()
  const key = EFFORT_ID_TO_LOCALE_KEY[normalizedId]
  // Use localized label when provider name merely echoes the canonical key (case-insensitively).
  if (key && (!effort.name || effort.name.trim().toLowerCase() === normalizedId)) {
    return t(key)
  }
  return effort.name || (key ? t(key) : effort.id)
}

function findSelectedModelEntry(
  groups: readonly PrismModelProviderGroupLike[],
  current: PrismModelSelectionLike | null,
): { readonly group: PrismModelProviderGroupLike; readonly model: PrismModelCatalogEntryLike } | null {
  if (!current) return null
  for (const group of groups) {
    if (group.id !== current.provider) continue
    for (const model of group.models) {
      if (model.id === current.model) return { group, model }
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Pure component: ApsisModelEffortPicker
// ---------------------------------------------------------------------------

export interface ApsisModelEffortPickerProps {
  readonly groups: readonly PrismModelProviderGroupLike[]
  readonly current: PrismModelSelectionLike | null
  readonly retainedEffort?: string
  readonly status?: PrismModelDirectoryStateLike['status']
  readonly error?: string | null
  readonly locked?: boolean
  readonly onSelect?: (selection: PrismModelSelectionLike) => void | Promise<unknown>
  readonly onLoad?: () => void
  readonly storage?: MinimalModelEffortStorage | null
  readonly t?: ShellTranslate
  readonly className?: string
}

/**
 * Two-in-one crystal-glass Model + Hysteresis Reasoning Effort Picker.
 *
 * Resting trigger shows `Model · Effort` (or only `Model` when the selected model
 * exposes no reasoning efforts). Opening reveals a fuzzy-searchable provider-grouped
 * model list above a collapsible magnetic hysteresis reasoning slider (`1/3` forward,
 * `2/3` backward) with pointer drag, tick clicks, and full `role="slider"` keyboard control.
 */
export function ApsisModelEffortPicker({
  groups,
  current,
  retainedEffort,
  status = 'ready',
  error = null,
  locked = false,
  onSelect,
  onLoad,
  storage,
  t: providedT,
  className,
}: ApsisModelEffortPickerProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const sliderTrackRef = useRef<HTMLDivElement | null>(null)
  const popoverId = useId()

  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [dragging, setDragging] = useState(false)
  const draggingRef = useRef(false)
  const mountedRef = useRef(true)

  const [pendingEffort, setPendingEffort] = useState<{
    readonly modelKey: string
    readonly effortId: string
  } | null>(null)
  const pendingEffortRef = useRef<{
    readonly modelKey: string
    readonly effortId: string
  } | null>(null)
  const queuedCommitRef = useRef<{
    readonly modelKey: string
    readonly provider: string
    readonly model: string
    readonly effortId: string
  } | null>(null)
  const commitSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const currentModelKey = current ? `${current.provider}::${current.model}` : null
  const statusRef = useRef(status)
  statusRef.current = status
  const currentRef = useRef(current)
  currentRef.current = current

  const selectedEntry = useMemo(
    () => findSelectedModelEntry(groups, current),
    [groups, current],
  )

  const efforts = selectedEntry?.model.reasoning?.efforts ?? []
  const hasEffortSlider = efforts.length >= 2

  const activeEffortId = useMemo(() => {
    if (!current || !selectedEntry || efforts.length === 0) return undefined
    return resolveEffectiveModelEffort({
      provider: current.provider,
      model: current.model,
      efforts,
      currentEffort: current.reasoningEffort,
      defaultEffort: selectedEntry.model.reasoning?.defaultEffort,
      storage,
    })
  }, [current, selectedEntry, efforts, storage])

  const pendingEffortForModel =
    pendingEffort && currentModelKey && pendingEffort.modelKey === currentModelKey
      ? pendingEffort.effortId
      : undefined

  const displayedEffortId =
    pendingEffortForModel && efforts.some(item => item.id === pendingEffortForModel)
      ? pendingEffortForModel
      : activeEffortId

  const displayedEffortIndex = useMemo(() => {
    if (!displayedEffortId || efforts.length === 0) return 0
    const idx = efforts.findIndex(item => item.id === displayedEffortId)
    return idx >= 0 ? idx : 0
  }, [displayedEffortId, efforts])

  const displayedEffortIndexRef = useRef(displayedEffortIndex)
  displayedEffortIndexRef.current = displayedEffortIndex

  const displayedEffortEntry = efforts[displayedEffortIndex]
  const displayedEffortLabel = displayedEffortEntry
    ? resolveEffortDisplayLabel(displayedEffortEntry, t)
    : retainedEffort

  const showEffortInTrigger = Boolean(
    selectedEntry && efforts.length > 0 && displayedEffortLabel,
  )

  const filteredGroups = useMemo(() => {
    const trimmed = query.trim()
    if (!trimmed) return groups

    const out: PrismModelProviderGroupLike[] = []
    for (const group of groups) {
      const scored = group.models
        .map((model, originalIndex) => {
          const match = fuzzyMatchModelQuery(
            [model.name, model.id, group.name, group.id, model.description],
            trimmed,
          )
          return { model, originalIndex, match }
        })
        .filter(item => item.match.matched)
        .sort((a, b) => a.match.score - b.match.score || a.originalIndex - b.originalIndex)

      if (scored.length > 0) {
        out.push({
          ...group,
          models: scored.map(item => item.model),
        })
      }
    }
    return out
  }, [groups, query])

  const busy = status === 'selecting'
  const modelListDisabled = locked || busy

  const clearPendingEffort = useCallback(() => {
    pendingEffortRef.current = null
    setPendingEffort(null)
  }, [])

  const setPendingEffortSync = useCallback((modelKey: string, effortId: string) => {
    const next = { modelKey, effortId }
    pendingEffortRef.current = next
    setPendingEffort(next)
  }, [])

  const dispatchEffortSelect = useCallback(
    (selection: PrismModelSelectionLike) => {
      if (!onSelect) return
      const seq = ++commitSeqRef.current
      Promise.resolve(onSelect(selection))
        .then(result => {
          if (!mountedRef.current || commitSeqRef.current !== seq) return
          if (draggingRef.current || queuedCommitRef.current) return
          const failed =
            Boolean(result) &&
            typeof result === 'object' &&
            'ok' in (result as Record<string, unknown>) &&
            (result as { readonly ok?: boolean }).ok === false
          if (failed) {
            clearPendingEffort()
          }
        })
        .catch(() => {
          if (!mountedRef.current || commitSeqRef.current !== seq) return
          if (draggingRef.current || queuedCommitRef.current) return
          clearPendingEffort()
        })
    },
    [onSelect, clearPendingEffort],
  )

  const commitEffortSelection = useCallback(
    (provider: string, model: string, effortId: string) => {
      const modelKey = `${provider}::${model}`
      writeRememberedModelEffort(provider, model, effortId, storage)

      // When the host directory is mid-selection (`status === 'selecting'`), never drop
      // the user's resting target: hold it in local pending + queue so it commits
      // automatically the moment the in-flight switch finishes.
      if (statusRef.current === 'selecting') {
        setPendingEffortSync(modelKey, effortId)
        queuedCommitRef.current = { modelKey, provider, model, effortId }
        return
      }

      queuedCommitRef.current = null
      const latestCurrent = currentRef.current
      if (
        latestCurrent &&
        latestCurrent.provider === provider &&
        latestCurrent.model === model &&
        latestCurrent.reasoningEffort === effortId
      ) {
        clearPendingEffort()
        return
      }

      setPendingEffortSync(modelKey, effortId)
      dispatchEffortSelect({
        provider,
        model,
        reasoningEffort: effortId,
      })
    },
    [storage, setPendingEffortSync, clearPendingEffort, dispatchEffortSelect],
  )

  // Drop stale pending/queued effort when switching models or when session locks.
  useEffect(() => {
    if (locked) {
      draggingRef.current = false
      setDragging(false)
      queuedCommitRef.current = null
      clearPendingEffort()
      return
    }
    if (queuedCommitRef.current && queuedCommitRef.current.modelKey !== currentModelKey) {
      queuedCommitRef.current = null
    }
    if (pendingEffortRef.current && pendingEffortRef.current.modelKey !== currentModelKey) {
      clearPendingEffort()
    }
  }, [locked, currentModelKey, clearPendingEffort])

  // Flush queued resting effort as soon as host exits `'selecting'`, or settle confirmed pending effort.
  useEffect(() => {
    if (locked || draggingRef.current || status === 'selecting') return

    const queued = queuedCommitRef.current
    if (queued && currentModelKey && queued.modelKey === currentModelKey) {
      queuedCommitRef.current = null
      if (current?.reasoningEffort === queued.effortId) {
        clearPendingEffort()
        return
      }
      setPendingEffortSync(queued.modelKey, queued.effortId)
      dispatchEffortSelect({
        provider: queued.provider,
        model: queued.model,
        reasoningEffort: queued.effortId,
      })
      return
    }

    const pending = pendingEffortRef.current
    if (!pending) return
    if (
      pending.modelKey === currentModelKey &&
      (current?.reasoningEffort === pending.effortId || status === 'error')
    ) {
      clearPendingEffort()
    }
  }, [
    status,
    locked,
    currentModelKey,
    current?.reasoningEffort,
    dispatchEffortSelect,
    clearPendingEffort,
    setPendingEffortSync,
  ])

  useEffect(() => {
    if (!open) {
      setQuery('')
      if (draggingRef.current) {
        draggingRef.current = false
        setDragging(false)
        if (!queuedCommitRef.current) {
          clearPendingEffort()
        }
      }
      return
    }
    onLoad?.()
  }, [open, onLoad, clearPendingEffort])

  const handleClose = useCallback(() => {
    setOpen(false)
  }, [])

  const handlePickModel = useCallback(
    (group: PrismModelProviderGroupLike, model: PrismModelCatalogEntryLike) => {
      if (modelListDisabled) return
      queuedCommitRef.current = null
      clearPendingEffort()
      const modelEfforts = model.reasoning?.efforts ?? []
      const nextEffort =
        modelEfforts.length > 0
          ? resolveEffectiveModelEffort({
              provider: group.id,
              model: model.id,
              efforts: modelEfforts,
              defaultEffort: model.reasoning?.defaultEffort,
              preferRemembered: true,
              storage,
            })
          : undefined

      if (nextEffort) {
        writeRememberedModelEffort(group.id, model.id, nextEffort, storage)
      }

      void onSelect?.({
        provider: group.id,
        model: model.id,
        ...(nextEffort !== undefined ? { reasoningEffort: nextEffort } : {}),
      })
    },
    [modelListDisabled, clearPendingEffort, onSelect, storage],
  )

  const previewEffortIndex = useCallback(
    (nextIndex: number): string | null => {
      if (locked || !current || efforts.length < 2) return null
      const clamped = Math.max(0, Math.min(efforts.length - 1, Math.round(nextIndex)))
      const targetEffort = efforts[clamped]
      if (!targetEffort) return null
      displayedEffortIndexRef.current = clamped
      setPendingEffortSync(`${current.provider}::${current.model}`, targetEffort.id)
      return targetEffort.id
    },
    [locked, current, efforts, setPendingEffortSync],
  )

  const commitEffortIndex = useCallback(
    (nextIndex: number) => {
      if (locked || !current || efforts.length < 2) return
      const targetId = previewEffortIndex(nextIndex)
      if (!targetId) return
      commitEffortSelection(current.provider, current.model, targetId)
    },
    [locked, current, efforts.length, previewEffortIndex, commitEffortSelection],
  )

  const handleSliderPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (locked || !current || efforts.length < 2) return
      if (event.button !== 0 && event.pointerType === 'mouse') return
      const track = sliderTrackRef.current
      if (!track) return
      draggingRef.current = true
      setDragging(true)
      if (typeof track.setPointerCapture === 'function' && typeof event.pointerId === 'number') {
        try {
          track.setPointerCapture(event.pointerId)
        } catch {
          // Synthetic pointer events in pure-Node test DOM may not register active pointer IDs.
        }
      }
      const ratio = ratioFromPointerX(event.clientX, track.getBoundingClientRect())
      const nextIdx = stepHysteresisIndex(displayedEffortIndexRef.current, ratio, efforts.length, {
        mode: 'click',
      })
      previewEffortIndex(nextIdx)
    },
    [locked, current, efforts.length, previewEffortIndex],
  )

  const handleSliderPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!draggingRef.current || locked || efforts.length < 2) return
      const track = sliderTrackRef.current
      if (!track) return
      const ratio = ratioFromPointerX(event.clientX, track.getBoundingClientRect())
      const nextIdx = stepHysteresisIndex(displayedEffortIndexRef.current, ratio, efforts.length, {
        mode: 'drag',
      })
      if (nextIdx !== displayedEffortIndexRef.current) {
        previewEffortIndex(nextIdx)
      }
    },
    [locked, efforts.length, previewEffortIndex],
  )

  const releaseTrackCapture = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const track = sliderTrackRef.current
    if (track && typeof track.releasePointerCapture === 'function' && typeof event.pointerId === 'number') {
      try {
        track.releasePointerCapture(event.pointerId)
      } catch {
        // Ignore release mismatch on synthetic events.
      }
    }
  }, [])

  const handleSliderPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!draggingRef.current) return
      draggingRef.current = false
      setDragging(false)
      releaseTrackCapture(event)

      const latestCurrent = currentRef.current
      if (locked || !latestCurrent || efforts.length < 2) return
      const modelKey = `${latestCurrent.provider}::${latestCurrent.model}`
      const restingEffortId =
        pendingEffortRef.current?.modelKey === modelKey
          ? pendingEffortRef.current.effortId
          : efforts[displayedEffortIndexRef.current]?.id
      if (!restingEffortId) return
      commitEffortSelection(latestCurrent.provider, latestCurrent.model, restingEffortId)
    },
    [locked, efforts, releaseTrackCapture, commitEffortSelection],
  )

  const handleSliderPointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!draggingRef.current) return
      draggingRef.current = false
      setDragging(false)
      releaseTrackCapture(event)
      if (!queuedCommitRef.current) {
        clearPendingEffort()
      }
    },
    [releaseTrackCapture, clearPendingEffort],
  )

  const handleSliderKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (locked || efforts.length < 2) return
      const lastIdx = efforts.length - 1
      let nextIdx: number | null = null
      if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
        nextIdx = Math.min(lastIdx, displayedEffortIndexRef.current + 1)
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
        nextIdx = Math.max(0, displayedEffortIndexRef.current - 1)
      } else if (event.key === 'Home') {
        nextIdx = 0
      } else if (event.key === 'End') {
        nextIdx = lastIdx
      }
      if (nextIdx !== null) {
        event.preventDefault()
        commitEffortIndex(nextIdx)
      }
    },
    [locked, efforts.length, commitEffortIndex],
  )

  const triggerShortName = selectedEntry?.model.name ?? current?.model ?? t('model.searchPlaceholder')
  const sliderPercent = ratioForHysteresisIndex(displayedEffortIndex, efforts.length) * 100
  const triggerClass = className ? `${styles.trigger} ${className}` : styles.trigger

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClass}
        data-apsis-model-picker="true"
        data-has-effort={showEffortInTrigger ? 'true' : 'false'}
        data-status={status}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-busy={busy}
        disabled={locked}
        onClick={() => setOpen(v => !v)}
      >
        <span className={styles.modelShort}>{triggerShortName}</span>
        {showEffortInTrigger ? (
          <>
            <span className={styles.effortSep} aria-hidden="true">
              ·
            </span>
            <span className={styles.effortCaption} data-apsis-model-effort-caption="true">
              {displayedEffortLabel}
            </span>
          </>
        ) : null}
        {CHEVRON_ICON}
      </button>

      <AnchoredPrismPopover
        open={open}
        anchorRef={triggerRef}
        side="top"
        align="end"
        id={popoverId}
        role="dialog"
        ariaLabel={triggerShortName}
        className={styles.modelPopover}
        dataTestAttr="model-effort"
        onClose={handleClose}
      >
        <div className={styles.searchWrap}>
          {SEARCH_ICON}
          <input
            ref={searchInputRef}
            type="search"
            className={styles.searchInput}
            data-apsis-model-search="true"
            value={query}
            placeholder={t('model.searchPlaceholder')}
            aria-label={t('model.searchPlaceholder')}
            onChange={event => setQuery(event.target.value)}
          />
          {query.length > 0 ? (
            <button
              type="button"
              className={styles.clearSearchBtn}
              aria-label={t('drawer.search.clear')}
              onClick={() => {
                setQuery('')
                searchInputRef.current?.focus()
              }}
            >
              ×
            </button>
          ) : null}
        </div>

        {error ? (
          <div className={styles.errorStrip} role="alert">
            <span>{error}</span>
            {onLoad ? (
              <button type="button" className={styles.retryBtn} onClick={onLoad}>
                {t('chat.error.retry')}
              </button>
            ) : null}
          </div>
        ) : null}

        <div className={styles.modelList} role="menu" aria-label={t('model.searchPlaceholder')}>
          {filteredGroups.length === 0 ? (
            <div className={styles.emptyState} data-apsis-model-empty="true">
              {t('model.empty')}
            </div>
          ) : (
            filteredGroups.map(group => (
              <div key={group.id} className={styles.providerGroup} role="group" aria-label={group.name}>
                <div className={styles.providerHeader}>{group.name}</div>
                {group.models.map(model => {
                  const isSelected =
                    current?.provider === group.id && current?.model === model.id
                  const supportsEffort = (model.reasoning?.efforts.length ?? 0) >= 2
                  return (
                    <button
                      key={`${group.id}/${model.id}`}
                      type="button"
                      role="menuitemradio"
                      aria-checked={isSelected}
                      data-apsis-model-option={`${group.id}/${model.id}`}
                      data-selected={isSelected ? 'true' : 'false'}
                      className={styles.modelItem}
                      disabled={modelListDisabled}
                      onClick={() => handlePickModel(group, model)}
                    >
                      <span className={styles.modelItemLeft}>
                        <span className={styles.warmDot} aria-hidden="true" />
                        <span className={styles.modelItemName}>{model.name}</span>
                      </span>
                      {supportsEffort ? (
                        <span className={styles.modelItemBadge}>{t('chat.composer.reasoningPrefix')}</span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            ))
          )}
        </div>

        <div
          className={styles.effortCollapse}
          data-apsis-effort-section="true"
          data-effort-visible={hasEffortSlider ? 'true' : 'false'}
          aria-hidden={!hasEffortSlider}
        >
          <div className={styles.effortCollapseInner}>
            {hasEffortSlider ? (
              <div className={styles.effortSection}>
                <div className={styles.effortHeader}>
                  <span>{t('model.effort.title')}</span>
                  <span className={styles.effortValue} data-apsis-effort-value="true">
                    {displayedEffortLabel}
                  </span>
                </div>

                <div
                  ref={sliderTrackRef}
                  role="slider"
                  tabIndex={locked ? -1 : 0}
                  aria-label={t('model.effort.title')}
                  aria-valuemin={0}
                  aria-valuemax={efforts.length - 1}
                  aria-valuenow={displayedEffortIndex}
                  aria-valuetext={displayedEffortLabel ?? displayedEffortId ?? ''}
                  aria-disabled={locked}
                  data-apsis-effort-slider="true"
                  data-dragging={dragging ? 'true' : 'false'}
                  data-pending-effort={pendingEffortForModel ?? ''}
                  className={styles.sliderTrackWrap}
                  onPointerDown={handleSliderPointerDown}
                  onPointerMove={handleSliderPointerMove}
                  onPointerUp={handleSliderPointerUp}
                  onPointerCancel={handleSliderPointerCancel}
                  onKeyDown={handleSliderKeyDown}
                >
                  <div className={styles.sliderTrack}>
                    <div className={styles.sliderFill} style={{ width: `${sliderPercent}%` }} />
                  </div>
                  <div className={styles.sliderTicksTrack} aria-hidden="true">
                    {efforts.map((effort, idx) => {
                      const tickPct = ratioForHysteresisIndex(idx, efforts.length) * 100
                      return (
                        <span
                          key={effort.id}
                          className={styles.sliderTickDot}
                          data-passed={idx <= displayedEffortIndex ? 'true' : 'false'}
                          style={{ left: `${tickPct}%` }}
                        />
                      )
                    })}
                  </div>
                  <div
                    className={styles.sliderThumb}
                    style={{ left: `${sliderPercent}%` }}
                    aria-hidden="true"
                  />
                </div>

                <div className={styles.effortLabels}>
                  {efforts.map((effort, idx) => {
                    const label = resolveEffortDisplayLabel(effort, t)
                    const active = idx === displayedEffortIndex
                    return (
                      <button
                        key={effort.id}
                        type="button"
                        className={styles.effortLabelBtn}
                        data-apsis-effort-stop={effort.id}
                        data-active={active ? 'true' : 'false'}
                        disabled={locked}
                        onClick={() => commitEffortIndex(idx)}
                      >
                        {label}
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </AnchoredPrismPopover>
    </>
  )
}

// ---------------------------------------------------------------------------
// DSH `conversation.input.model` (`priority: -10`) adapter factory
// ---------------------------------------------------------------------------

export interface ModelEffortSlotRuntimeProps {
  readonly sessionId?: string
  readonly locked?: boolean
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface ModelEffortSlotFactoryDeps {
  readonly resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate
  readonly getModelDirectory: (sessionId: string) => PrismModelDirectoryLike | null | undefined
  readonly isAvailable?: (sessionId: string) => boolean
  readonly storage?: MinimalModelEffortStorage | null
}

const EMPTY_DIRECTORY_STATE: PrismModelDirectoryStateLike = Object.freeze({
  current: null,
  routable: null,
  groups: [],
  status: 'idle',
  pending: null,
  error: null,
})

const NOOP_SUBSCRIBE = () => () => {}

export function createApsisModelEffortSlot(
  deps: ModelEffortSlotFactoryDeps,
): (props: ModelEffortSlotRuntimeProps) => ReactNode {
  return function ApsisModelEffortSlot(props: ModelEffortSlotRuntimeProps): ReactNode {
    const t = deps.resolveT(props.t)
    const sessionId = props.sessionId
    const available = Boolean(
      sessionId && (deps.isAvailable ? deps.isAvailable(sessionId) : true),
    )

    const directory = useMemo(() => {
      if (!sessionId || !available) return null
      try {
        return deps.getModelDirectory(sessionId) ?? null
      } catch {
        return null
      }
    }, [sessionId, available])

    const subscribe = useCallback(
      (listener: () => void) => (directory ? directory.store.subscribe(listener) : NOOP_SUBSCRIBE()),
      [directory],
    )
    const getSnapshot = useCallback(
      () => (directory ? directory.store.getSnapshot() : EMPTY_DIRECTORY_STATE),
      [directory],
    )
    const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

    const handleLoad = useCallback(() => {
      if (!directory) return
      void directory.load().catch(() => {
        // Error surfaced on directory.store
      })
    }, [directory])

    const handleSelect = useCallback(
      async (selection: PrismModelSelectionLike) => {
        if (!directory) return
        try {
          await directory.select(selection)
        } catch {
          // Error surfaced on directory.store
        }
      },
      [directory],
    )

    if (!available || !directory) return null

    return (
      <ApsisModelEffortPicker
        groups={state.groups}
        current={state.current}
        retainedEffort={state.retainedEffort}
        status={state.status}
        error={state.error}
        locked={Boolean(props.locked)}
        onLoad={handleLoad}
        onSelect={handleSelect}
        storage={deps.storage}
        t={t}
      />
    )
  }
}
