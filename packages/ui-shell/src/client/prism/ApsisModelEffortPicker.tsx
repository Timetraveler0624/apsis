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
  resolveSessionAgentView,
  type ApsisStoreHooks,
} from '../chat/apsis-stores.js'
import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../i18n.js'
import { isSharedGroupSessionId } from '../navigation/session-model.js'
import type { ApsisOnboardingController } from '../onboarding/onboarding-store.js'
import {
  formatCatalogGroupLabel,
  type ProviderDisplayHintLike,
} from '../shared/provider-display.js'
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
import {
  BridgedModelLabelView,
  BridgedModelOptionsView,
  BridgedModelPaneView,
  createBridgedEntryBindingCache,
  createTeamDisableModalTagger,
  extractForwardedStandardProps,
  filterAndSortModelOptionEntries,
  isAgentTeamAllowedForSession,
  MODEL_LABEL_SLOT_NAME,
  MODEL_OPTIONS_SLOT_NAME,
  MODEL_PANE_SLOT_NAME,
  resolveSlotScope,
  selectSurvivingEntries,
  shouldAllowModelPaneEntry,
  useBridgedLocaleRevision,
  useBridgedSlotEntries,
  useSlotAbdicationState,
  type BridgedEntryBindingCache,
  type ModelMenuControls,
  type ModelMenuOptions,
  type ModelMenuPaneRef,
  type ModelSlotBridgeRegistryLike,
  type ModelSlotLocaleFaceLike,
  type SessionBindingLookup,
  type TeamDisableModalTagger,
} from './model-slot-bridge.js'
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

export interface ModelOptionBridgeHooks {
  readonly getFailureSeq: () => number
  readonly notifyActionSuccess: (
    originSessionId: string | undefined,
    baselineFailureSeq: number,
  ) => void
}

export interface ModelDetailPaneBridgeHooks extends ModelOptionBridgeHooks {
  readonly exitDetailPane: () => void
}

export interface ApsisModelEffortPickerProps {
  readonly sessionId?: string
  readonly groups: readonly PrismModelProviderGroupLike[]
  /** Optional provider routing hints (`baseURL`, `defaultBaseURL`, `declared`, `apiKeyEnv`) so group labels match Settings 1:1. */
  readonly providerHints?: readonly ProviderDisplayHintLike[]
  readonly current: PrismModelSelectionLike | null
  readonly retainedEffort?: string
  readonly status?: PrismModelDirectoryStateLike['status']
  readonly error?: string | null
  readonly locked?: boolean
  readonly onSelect?: (selection: PrismModelSelectionLike) => void | Promise<unknown>
  readonly onLoad?: () => void
  readonly renderModelLabel?: (
    group: PrismModelProviderGroupLike,
    model: PrismModelCatalogEntryLike,
    placement: 'trigger' | 'menu' | 'option',
    selected: boolean,
  ) => ReactNode
  readonly renderOptions?: (
    controls: ModelMenuOptions,
    bridgeHooks: ModelOptionBridgeHooks,
  ) => ReactNode
  readonly renderDetailPane?: (
    pane: ModelMenuPaneRef,
    controls: ModelMenuControls,
    bridgeHooks: ModelDetailPaneBridgeHooks,
  ) => ReactNode
  readonly isDetailPaneAllowed?: (paneKey: string) => boolean
  readonly storage?: MinimalModelEffortStorage | null
  /** True when zero usable models are configured across the host (replaces stale unroutable model name). */
  readonly needsModelSetup?: boolean
  /** Invoked when clicking the trigger in zero-model state to reveal the onboarding setup card. */
  readonly onRequestModelSetup?: () => void
  readonly t?: ShellTranslate
  readonly className?: string
}

interface OptionFailureNotice {
  readonly seq: number
  readonly sessionId: string | undefined
  readonly message: string
}

/**
 * Two-in-one crystal-glass Model + Hysteresis Reasoning Effort Picker.
 *
 * Resting trigger shows `Model · Effort` (or only `Model` when the selected model
 * exposes no reasoning efforts). Opening reveals a fuzzy-searchable provider-grouped
 * model list above a collapsible magnetic hysteresis reasoning slider (`1/3` forward,
 * `2/3` backward) with pointer drag, tick clicks, full `role="slider"` keyboard control,
 * and bridged DSH `conversation.input.model.{options,pane,label}` plugin extensions.
 */
export function ApsisModelEffortPicker({
  sessionId,
  groups,
  providerHints,
  current,
  retainedEffort,
  status = 'ready',
  error = null,
  locked = false,
  onSelect,
  onLoad,
  renderModelLabel,
  renderOptions,
  renderDetailPane,
  isDetailPaneAllowed,
  storage,
  needsModelSetup = false,
  onRequestModelSetup,
  t: providedT,
  className,
}: ApsisModelEffortPickerProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const sliderTrackRef = useRef<HTMLDivElement | null>(null)
  const popoverBodyRef = useRef<HTMLDivElement | null>(null)
  const detailBackBtnRef = useRef<HTMLButtonElement | null>(null)
  const pendingReturnPaneKeyRef = useRef<string | null>(null)
  const popoverId = useId()

  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [dragging, setDragging] = useState(false)
  const [activeDetailPane, setActiveDetailPane] = useState<ModelMenuPaneRef | null>(null)
  const [optionFailure, setOptionFailure] = useState<OptionFailureNotice | null>(null)
  const optionFailureSeqRef = useRef(0)
  const currentSessionIdRef = useRef(sessionId)
  currentSessionIdRef.current = sessionId
  const draggingRef = useRef(false)
  const mountedRef = useRef(true)
  const prevSessionIdRef = useRef(sessionId)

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

  const groupLabelsById = useMemo(() => {
    const map = new Map<string, string>()
    const hints = providerHints ?? []
    for (const group of groups) {
      map.set(group.id, formatCatalogGroupLabel(group, hints, t, groups))
    }
    return map
  }, [groups, providerHints, t])

  const filteredGroups = useMemo(() => {
    const trimmed = query.trim()
    if (!trimmed) return groups

    const out: PrismModelProviderGroupLike[] = []
    for (const group of groups) {
      const displayGroupName = groupLabelsById.get(group.id) ?? group.name
      const scored = group.models
        .map((model, originalIndex) => {
          const match = fuzzyMatchModelQuery(
            [model.name, model.id, displayGroupName, group.name, group.id, model.description],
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
  }, [groups, groupLabelsById, query])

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

  const clearOptionFailureIfApplicable = useCallback(
    (originSessionId: string | undefined, baselineSeq: number) => {
      setOptionFailure(prev => {
        if (prev === null) return null
        if (prev.sessionId === originSessionId && prev.seq <= baselineSeq) {
          return null
        }
        return prev
      })
    },
    [],
  )

  const getOptionFailureSeq = useCallback(() => optionFailureSeqRef.current, [])

  const dispatchEffortSelect = useCallback(
    (selection: PrismModelSelectionLike) => {
      if (!onSelect) return
      const seq = ++commitSeqRef.current
      const originSessionId = currentSessionIdRef.current
      const baselineSeq = optionFailureSeqRef.current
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
          } else {
            clearOptionFailureIfApplicable(originSessionId, baselineSeq)
          }
        })
        .catch(() => {
          if (!mountedRef.current || commitSeqRef.current !== seq) return
          if (draggingRef.current || queuedCommitRef.current) return
          clearPendingEffort()
        })
    },
    [onSelect, clearPendingEffort, clearOptionFailureIfApplicable],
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

  const activeOptionFailure =
    optionFailure !== null && optionFailure.sessionId === sessionId ? optionFailure : null

  const clearOptionFailure = useCallback(() => {
    setOptionFailure(null)
  }, [])

  // Reset detail pane & inline/floating failure feedback whenever session changes.
  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return
    prevSessionIdRef.current = sessionId
    pendingReturnPaneKeyRef.current = null
    setActiveDetailPane(null)
    setOptionFailure(null)
  }, [sessionId])

  // Exit a detail pane immediately if its capability guard revokes access (e.g.
  // disabling legacy Agent Team on a restricted chat/minimal/group session).
  useEffect(() => {
    if (activeDetailPane === null) return
    if (isDetailPaneAllowed && !isDetailPaneAllowed(activeDetailPane.key)) {
      pendingReturnPaneKeyRef.current = activeDetailPane.key
      setActiveDetailPane(null)
    }
  }, [activeDetailPane, isDetailPaneAllowed])

  useEffect(() => {
    if (!open) {
      setQuery('')
      setActiveDetailPane(null)
      pendingReturnPaneKeyRef.current = null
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
    pendingReturnPaneKeyRef.current = null
    setActiveDetailPane(null)
    setOpen(false)
  }, [])

  // Scoped popover/trigger keyboard boundary (no document capture-phase hijack):
  // respects IME composition and higher aria-modal dialogs; handles Escape,
  // Shift+Tab (detail -> root), and Tab (detail -> close & focus trigger).
  useEffect(() => {
    if (!open || typeof document === 'undefined') return
    const popoverEl = popoverBodyRef.current
    const triggerEl = triggerRef.current
    if (!popoverEl && !triggerEl) return

    const isWithinBoundary = (node: Node | null | undefined): boolean => {
      if (!node) return false
      return Boolean(popoverEl?.contains(node) || triggerEl?.contains(node))
    }

    const hasHigherModalDialog = (): boolean =>
      document.querySelectorAll('[role="dialog"][aria-modal="true"]').length > 0

    const onBoundaryKeyDown = (event: KeyboardEvent) => {
      const keyCode = (event as { readonly keyCode?: number }).keyCode
      const isComposing = Boolean(event.isComposing) || keyCode === 229
      if (isComposing) {
        if (event.key === 'Escape') {
          // Stop bubble so AnchoredPrismPopover's document Escape handler does not
          // dismiss the menu while the user is cancelling an IME composition.
          event.stopPropagation()
        }
        return
      }

      if (hasHigherModalDialog()) return

      const target = event.target as Node | null
      const active = document.activeElement
      const targetInside = isWithinBoundary(target)
      const activeInside =
        active === null || active === document.body || isWithinBoundary(active)
      if (!targetInside || !activeInside) return

      if (activeDetailPane !== null) {
        if (event.key === 'Escape' || (event.key === 'Tab' && event.shiftKey)) {
          event.preventDefault()
          event.stopPropagation()
          pendingReturnPaneKeyRef.current = activeDetailPane.key
          setActiveDetailPane(null)
          return
        }
        if (event.key === 'Tab' && !event.shiftKey) {
          event.preventDefault()
          event.stopPropagation()
          handleClose()
          triggerRef.current?.focus()
          return
        }
        return
      }

      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        handleClose()
        triggerRef.current?.focus()
      }
    }

    popoverEl?.addEventListener('keydown', onBoundaryKeyDown)
    triggerEl?.addEventListener('keydown', onBoundaryKeyDown)
    return () => {
      popoverEl?.removeEventListener('keydown', onBoundaryKeyDown)
      triggerEl?.removeEventListener('keydown', onBoundaryKeyDown)
    }
  }, [open, activeDetailPane, handleClose])

  // Restore focus when drilling into or returning from a detail pane.
  useEffect(() => {
    if (!open || typeof document === 'undefined') return
    if (activeDetailPane !== null) {
      const container = popoverBodyRef.current
      if (container && !container.contains(document.activeElement)) {
        detailBackBtnRef.current?.focus()
      }
      return
    }
    const returnKey = pendingReturnPaneKeyRef.current
    if (returnKey === null) return
    pendingReturnPaneKeyRef.current = null
    const container = popoverBodyRef.current
    const optionButtons = container
      ? Array.from(container.querySelectorAll<HTMLButtonElement>('[data-model-menu-pane]'))
      : []
    const targetBtn = optionButtons.find(
      button => button.getAttribute('data-model-menu-pane') === returnKey,
    )
    if (targetBtn && !targetBtn.disabled) {
      targetBtn.focus()
    } else if (searchInputRef.current) {
      searchInputRef.current.focus()
    } else {
      triggerRef.current?.focus()
    }
  }, [open, activeDetailPane])

  const handleDismissMenu = useCallback(() => {
    pendingReturnPaneKeyRef.current = null
    setActiveDetailPane(null)
    setOpen(false)
    triggerRef.current?.focus()
  }, [])

  const handleReportOptionFailure = useCallback(
    (message: string) => {
      if (!mountedRef.current) return
      const trimmed = message.trim()
      if (trimmed.length === 0) return
      // Bind strictly to the originating session: ignore stale async failures
      // settling after the user has navigated to another session.
      if (sessionId !== currentSessionIdRef.current) return
      optionFailureSeqRef.current += 1
      setOptionFailure({
        seq: optionFailureSeqRef.current,
        sessionId,
        message: trimmed,
      })
    },
    [sessionId],
  )

  const handleOpenDetailPane = useCallback(
    (pane: ModelMenuPaneRef) => {
      if (isDetailPaneAllowed && !isDetailPaneAllowed(pane.key)) return
      pendingReturnPaneKeyRef.current = null
      setActiveDetailPane(pane)
    },
    [isDetailPaneAllowed],
  )

  const handleBackFromDetailPane = useCallback(() => {
    if (!activeDetailPane) return
    pendingReturnPaneKeyRef.current = activeDetailPane.key
    setActiveDetailPane(null)
  }, [activeDetailPane])

  const optionBridgeHooks = useMemo<ModelOptionBridgeHooks>(
    () => ({
      getFailureSeq: getOptionFailureSeq,
      notifyActionSuccess: clearOptionFailureIfApplicable,
    }),
    [getOptionFailureSeq, clearOptionFailureIfApplicable],
  )

  const detailPaneBridgeHooks = useMemo<ModelDetailPaneBridgeHooks>(
    () => ({
      ...optionBridgeHooks,
      exitDetailPane: () => {
        setActiveDetailPane(prev => {
          if (prev !== null) {
            pendingReturnPaneKeyRef.current = prev.key
          }
          return null
        })
      },
    }),
    [optionBridgeHooks],
  )

  const menuControls = useMemo<ModelMenuControls>(
    () => ({
      locked: modelListDisabled,
      dismiss: handleDismissMenu,
      reportFailure: handleReportOptionFailure,
    }),
    [modelListDisabled, handleDismissMenu, handleReportOptionFailure],
  )

  const menuOptions = useMemo<ModelMenuOptions>(
    () => ({
      ...menuControls,
      openPane: handleOpenDetailPane,
    }),
    [menuControls, handleOpenDetailPane],
  )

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

      const originSessionId = currentSessionIdRef.current
      const baselineSeq = optionFailureSeqRef.current
      void Promise.resolve(
        onSelect?.({
          provider: group.id,
          model: model.id,
          ...(nextEffort !== undefined ? { reasoningEffort: nextEffort } : {}),
        }),
      ).then(
        result => {
          if (!mountedRef.current) return
          if (
            result &&
            typeof result === 'object' &&
            (result as { readonly ok?: unknown }).ok === false
          ) {
            return
          }
          clearOptionFailureIfApplicable(originSessionId, baselineSeq)
        },
        () => {
          // Error surfaced on directory store.
        },
      )
    },
    [modelListDisabled, clearPendingEffort, onSelect, storage, clearOptionFailureIfApplicable],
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

  const isUnconfiguredModel = Boolean(needsModelSetup && !selectedEntry && groups.length === 0)
  const triggerShortName = isUnconfiguredModel
    ? t('onboarding.picker.setup')
    : (selectedEntry?.model.name ?? current?.model ?? t('model.searchPlaceholder'))
  const backLabel = t('model.detail.back')
  const sliderPercent = ratioForHysteresisIndex(displayedEffortIndex, efforts.length) * 100
  const triggerClass = [
    styles.trigger,
    isUnconfiguredModel ? styles.triggerUnconfigured : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <span className={styles.pickerAnchorWrap}>
      {!open && activeOptionFailure ? (
        <div
          className={styles.optionErrorToast}
          role="alert"
          data-apsis-model-option-error="true"
          data-apsis-model-option-toast="true"
          data-apsis-failure-seq={String(activeOptionFailure.seq)}
        >
          <span className={styles.optionErrorText}>{activeOptionFailure.message}</span>
          <button
            type="button"
            className={styles.optionErrorDismissBtn}
            aria-label={t('chat.error.dismiss')}
            onClick={clearOptionFailure}
          >
            ×
          </button>
        </div>
      ) : null}

      <button
        ref={triggerRef}
        type="button"
        className={triggerClass}
        data-apsis-model-picker="true"
        data-apsis-model-picker-session={sessionId}
        data-apsis-model-unconfigured={isUnconfiguredModel ? 'true' : undefined}
        data-has-effort={showEffortInTrigger ? 'true' : 'false'}
        data-status={status}
        title={isUnconfiguredModel ? t('onboarding.picker.setupTitle') : undefined}
        aria-haspopup={isUnconfiguredModel && onRequestModelSetup ? 'dialog' : 'menu'}
        aria-expanded={isUnconfiguredModel && onRequestModelSetup ? false : open}
        aria-controls={open ? popoverId : undefined}
        aria-busy={busy}
        disabled={locked && !isUnconfiguredModel}
        onClick={() => {
          if (isUnconfiguredModel && onRequestModelSetup) {
            setOpen(false)
            onRequestModelSetup()
            return
          }
          setOpen(v => !v)
        }}
      >
        {isUnconfiguredModel ? <span className={styles.setupDot} aria-hidden="true" /> : null}
        <span className={styles.modelShort}>
          {!isUnconfiguredModel && selectedEntry && renderModelLabel
            ? renderModelLabel(selectedEntry.group, selectedEntry.model, 'trigger', true)
            : triggerShortName}
        </span>
        {!isUnconfiguredModel && showEffortInTrigger ? (
          <>
            <span className={styles.effortSep} aria-hidden="true">
              ·
            </span>
            <span className={styles.effortCaption} data-apsis-model-effort-caption="true">
              {displayedEffortLabel}
            </span>
          </>
        ) : null}
        {!isUnconfiguredModel ? CHEVRON_ICON : null}
      </button>

      <AnchoredPrismPopover
        open={open}
        anchorRef={triggerRef}
        side="top"
        align="end"
        id={popoverId}
        role="dialog"
        ariaLabel={activeDetailPane ? activeDetailPane.title : triggerShortName}
        className={styles.modelPopover}
        dataTestAttr="model-effort"
        handleEscape={false}
        onClose={handleClose}
      >
        <div
          ref={popoverBodyRef}
          tabIndex={-1}
          className={styles.popoverBody}
          data-apsis-model-pane={activeDetailPane ? 'detail' : 'root'}
        >
          {activeOptionFailure ? (
            <div
              className={styles.optionErrorStrip}
              role="alert"
              data-apsis-model-option-error="true"
              data-apsis-failure-seq={String(activeOptionFailure.seq)}
            >
              <span className={styles.optionErrorText}>{activeOptionFailure.message}</span>
              <button
                type="button"
                className={styles.optionErrorDismissBtn}
                aria-label={t('chat.error.dismiss')}
                onClick={clearOptionFailure}
              >
                ×
              </button>
            </div>
          ) : null}

          {activeDetailPane ? (
            <div
              className={styles.detailPane}
              data-apsis-model-detail-pane={activeDetailPane.key}
              role="group"
              aria-label={activeDetailPane.title}
            >
              <button
                ref={detailBackBtnRef}
                type="button"
                className={styles.detailBackBtn}
                data-apsis-model-detail-back="true"
                aria-label={`${backLabel}: ${activeDetailPane.title}`}
                onClick={handleBackFromDetailPane}
              >
                <span className={styles.detailBackChevron} aria-hidden="true">
                  ‹
                </span>
                <span className={styles.detailBackTitle}>{activeDetailPane.title}</span>
              </button>
              <div className={styles.detailPaneBody}>
                {renderDetailPane?.(activeDetailPane, menuControls, detailPaneBridgeHooks)}
              </div>
            </div>
          ) : (
            <>
              <div className={styles.searchWrap}>
                {SEARCH_ICON}
                <input
                  ref={searchInputRef}
                  type="search"
                  className={styles.queryInput}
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
                  filteredGroups.map(group => {
                    const groupLabel = groupLabelsById.get(group.id) ?? group.name
                    return (
                      <div
                        key={group.id}
                        className={styles.providerGroup}
                        role="group"
                        aria-label={groupLabel}
                        data-apsis-model-group={group.id}
                      >
                        <div
                          className={styles.providerHeader}
                          data-apsis-model-group-header={group.id}
                        >
                          {groupLabel}
                        </div>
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
                                <span className={styles.modelItemName}>
                                  {renderModelLabel
                                    ? renderModelLabel(group, model, 'option', isSelected)
                                    : model.name}
                                </span>
                              </span>
                              {supportsEffort ? (
                                <span className={styles.modelItemBadge}>{t('chat.composer.reasoningPrefix')}</span>
                              ) : null}
                            </button>
                          )
                        })}
                      </div>
                    )
                  })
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

              {renderOptions ? (
                <div
                  className={styles.optionsSection}
                  data-apsis-model-options="true"
                  role="group"
                >
                  {renderOptions(menuOptions, optionBridgeHooks)}
                </div>
              ) : null}
            </>
          )}
        </div>
      </AnchoredPrismPopover>
    </span>
  )
}

// ---------------------------------------------------------------------------
// DSH `conversation.input.model` (`priority: -10`) adapter factory
// ---------------------------------------------------------------------------

export interface ModelEffortSlotRuntimeProps {
  readonly sessionId?: string
  readonly locked?: boolean
  readonly t?: (key: string, params?: Record<string, unknown>) => string
  readonly useSession?: <R>(
    selector: (snapshot: { readonly blank?: boolean; readonly running?: boolean; readonly subagent?: unknown } | undefined) => R,
  ) => R
  readonly useSessions?: <R>(selector: (state: unknown) => R) => R
  readonly useProjection?: <R = unknown>(key: string, selector?: (value: unknown) => R) => R
  readonly useSessionStatus?: (...args: unknown[]) => unknown
  readonly [key: string]: unknown
}

export interface ModelEffortSlotFactoryDeps {
  readonly resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate
  readonly getModelDirectory: (sessionId: string) => PrismModelDirectoryLike | null | undefined
  readonly isAvailable?: (sessionId: string) => boolean
  readonly slots?: ModelSlotBridgeRegistryLike
  readonly getLocale?: () => ModelSlotLocaleFaceLike | null | undefined
  readonly getSessionBinding?: SessionBindingLookup
  readonly hooks?: ApsisStoreHooks
  readonly teamDisableModalTagger?: TeamDisableModalTagger | null
  readonly onBridgedEntryError?: (slotKey: string, entryId: string, error: unknown) => void
  readonly storage?: MinimalModelEffortStorage | null
  readonly onboardingController?: ApsisOnboardingController
  /** Optional settings models store supplying provider display hints (`baseURL`, `defaultBaseURL`, `declared`, `apiKeyEnv`). */
  readonly modelsStateStore?: HostObservable<{
    readonly status?: string
    readonly providers: readonly ProviderDisplayHintLike[]
  }>
  /** Lazy loader invoked on picker open when `modelsStateStore` is still `'idle'`. */
  readonly loadModelsState?: () => void | Promise<unknown>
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
  const storeHooks = deps.hooks

  function ApsisModelEffortSlotInner(props: ModelEffortSlotRuntimeProps): ReactNode {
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

    const onboardingController = deps.onboardingController
    const subscribeOnboarding = useCallback(
      (listener: () => void) =>
        onboardingController ? onboardingController.store.subscribe(listener) : NOOP_SUBSCRIBE(),
      [onboardingController],
    )
    const getOnboardingSnapshot = useCallback(
      () => (onboardingController ? onboardingController.store.getSnapshot() : null),
      [onboardingController],
    )
    const onboardingState = useSyncExternalStore(
      subscribeOnboarding,
      getOnboardingSnapshot,
      getOnboardingSnapshot,
    )
    const modelsStateStore = deps.modelsStateStore
    const subscribeModelsState = useCallback(
      (listener: () => void) =>
        modelsStateStore ? modelsStateStore.subscribe(listener) : NOOP_SUBSCRIBE(),
      [modelsStateStore],
    )
    const getModelsStateSnapshot = useCallback(
      () => (modelsStateStore ? modelsStateStore.getSnapshot() : null),
      [modelsStateStore],
    )
    const modelsState = useSyncExternalStore(
      subscribeModelsState,
      getModelsStateSnapshot,
      getModelsStateSnapshot,
    )
    const directoryHasModels = useMemo(
      () => state.groups.some(group => group.models.length > 0),
      [state.groups],
    )
    useEffect(() => {
      if (!onboardingController?.reportDirectoryModels || !directory) return
      if (directoryHasModels) {
        onboardingController.reportDirectoryModels(true)
      } else if (state.status === 'ready') {
        onboardingController.reportDirectoryModels(false)
      }
    }, [onboardingController, directory, directoryHasModels, state.status])
    useEffect(() => {
      if (!onboardingController?.reportDirectoryModels) return
      return () => {
        onboardingController.reportDirectoryModels?.(null)
      }
    }, [onboardingController])
    const needsModelSetup = Boolean(onboardingState?.needsModel)
    const handleRequestModelSetup = useCallback(() => {
      onboardingController?.requestSetup()
    }, [onboardingController])

    const agentsSnapshot = storeHooks ? storeHooks.useAgents() : null
    const memorySnapshot = storeHooks ? storeHooks.useMemory() : null
    const groupChatSnapshot = storeHooks?.useGroupChat ? storeHooks.useGroupChat() : null

    const sessionBlank =
      typeof props.useSession === 'function' ? Boolean(props.useSession(s => s?.blank)) : false
    const presetProjection =
      typeof props.useProjection === 'function'
        ? props.useProjection<string | null>('agentPreset', v => (typeof v === 'string' ? v : null))
        : null
    const agentTeamEnabled =
      typeof props.useProjection === 'function'
        ? props.useProjection<boolean>('agentTeam', v =>
            Boolean(v && typeof v === 'object' && (v as { readonly enabled?: unknown }).enabled === true),
          )
        : false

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
    const isGroupChat = useMemo(
      () => isSharedGroupSessionId(sessionId, groupChatSnapshot, memorySnapshot),
      [sessionId, groupChatSnapshot, memorySnapshot],
    )
    const effectivePresetId = agentView.presetId ?? presetProjection ?? null
    const agentTeamAllowed = isAgentTeamAllowedForSession(
      effectivePresetId,
      isGroupChat,
      agentView.modeKind,
    )

    // Own a component-lifecycle-bound single-session binding cache (zero global sessionId leak;
    // garbage-collected automatically with this fiber on unmount without breaking React StrictMode).
    const bindingCacheRef = useRef<BridgedEntryBindingCache | null>(null)
    if (bindingCacheRef.current === null) {
      bindingCacheRef.current = createBridgedEntryBindingCache()
    }
    const bindingCache = bindingCacheRef.current

    // Release previous session bindings immediately on session switch even when the
    // model menu stays closed and no `model.label` entry is registered.
    useEffect(() => {
      bindingCache.syncSession(sessionId)
    }, [bindingCache, sessionId])

    // Own a StrictMode-safe fallback modal tagger scoped to this slot instance if none was
    // injected from `registerBatch2PrismSlots` (survives popover close, cleans up on unmount).
    const fallbackTaggerRef = useRef<TeamDisableModalTagger | null>(null)
    useEffect(() => {
      if (deps.teamDisableModalTagger !== undefined) return
      const tagger = createTeamDisableModalTagger()
      fallbackTaggerRef.current = tagger
      return () => {
        tagger.dispose()
        if (fallbackTaggerRef.current === tagger) {
          fallbackTaggerRef.current = null
        }
      }
    }, [])
    const fallbackTaggerProxy = useMemo<TeamDisableModalTagger>(
      () => ({
        arm: title => fallbackTaggerRef.current?.arm(title),
        checkNow: () => fallbackTaggerRef.current?.checkNow(),
        dispose: () => fallbackTaggerRef.current?.dispose(),
      }),
      [],
    )
    const activeModalTagger =
      deps.teamDisableModalTagger !== undefined
        ? deps.teamDisableModalTagger
        : fallbackTaggerProxy

    const locale = deps.getLocale?.()
    const localeRevision = useBridgedLocaleRevision(locale)
    const optionCandidates = useBridgedSlotEntries(deps.slots, MODEL_OPTIONS_SLOT_NAME, 'list')
    const paneCandidates = useBridgedSlotEntries(deps.slots, MODEL_PANE_SLOT_NAME, 'keyed')
    const labelCandidates = useBridgedSlotEntries(deps.slots, MODEL_LABEL_SLOT_NAME, 'single')

    const optionScope = resolveSlotScope(deps.slots, MODEL_OPTIONS_SLOT_NAME)
    const paneScope = resolveSlotScope(deps.slots, MODEL_PANE_SLOT_NAME)
    const labelScope = resolveSlotScope(deps.slots, MODEL_LABEL_SLOT_NAME)

    const optionAbdication = useSlotAbdicationState(optionCandidates)
    const paneAbdication = useSlotAbdicationState(paneCandidates)
    const labelAbdication = useSlotAbdicationState(labelCandidates)

    const optionFilterContext = useMemo(
      () => ({
        agentTeamAllowed,
        agentTeamEnabled,
      }),
      [agentTeamAllowed, agentTeamEnabled],
    )

    const hasVisibleOptions = useMemo(() => {
      const survivors = selectSurvivingEntries(
        optionCandidates,
        'list',
        optionAbdication.abdicated,
      )
      return filterAndSortModelOptionEntries(survivors, optionFilterContext).length > 0
    }, [optionCandidates, optionAbdication.abdicated, optionFilterContext])

    const hasSurvivingLabel = useMemo(
      () => selectSurvivingEntries(labelCandidates, 'single', labelAbdication.abdicated).length > 0,
      [labelCandidates, labelAbdication.abdicated],
    )

    const isDetailPaneAllowed = useCallback(
      (paneKey: string) => shouldAllowModelPaneEntry(paneKey, optionFilterContext),
      [optionFilterContext],
    )

    const forwardedStandardProps = useMemo(
      () => extractForwardedStandardProps(props),
      [props],
    )

    const handleLoad = useCallback(() => {
      if (modelsStateStore && deps.loadModelsState && modelsStateStore.getSnapshot().status === 'idle') {
        void Promise.resolve(deps.loadModelsState()).catch(() => {
          // Non-fatal: fallback display names remain usable without settings hints
        })
      }
      if (!directory) return
      void directory.load().catch(() => {
        // Error surfaced on directory.store
      })
    }, [directory, modelsStateStore])

    const handleSelect = useCallback(
      async (selection: PrismModelSelectionLike) => {
        if (!directory) return { ok: false }
        try {
          return await directory.select(selection)
        } catch {
          // Error surfaced on directory.store
          return { ok: false }
        }
      },
      [directory],
    )

    const renderModelLabel = useMemo(() => {
      if (!hasSurvivingLabel) return undefined
      return (
        group: PrismModelProviderGroupLike,
        model: PrismModelCatalogEntryLike,
        placement: 'trigger' | 'menu' | 'option',
        selected: boolean,
      ): ReactNode => (
        <BridgedModelLabelView
          entries={labelCandidates}
          scope={labelScope}
          slots={deps.slots}
          getSessionBinding={deps.getSessionBinding}
          bindingCache={bindingCache}
          owner={{
            provider: { id: group.id, name: group.name },
            model: model as unknown as {
              readonly id: string
              readonly name: string
              readonly [key: string]: unknown
            },
            placement,
            selected,
          }}
          fallback={model.name}
          sessionId={sessionId}
          standardProps={forwardedStandardProps}
          locale={locale}
          localeRevision={localeRevision}
          abdicated={labelAbdication.abdicated}
          onAbdicate={labelAbdication.abdicate}
          onEntryError={deps.onBridgedEntryError}
        />
      )
    }, [
      hasSurvivingLabel,
      labelCandidates,
      labelScope,
      sessionId,
      forwardedStandardProps,
      locale,
      localeRevision,
      labelAbdication.abdicated,
      labelAbdication.abdicate,
    ])

    const renderOptions = useMemo(() => {
      if (!hasVisibleOptions) return undefined
      return (
        controls: ModelMenuOptions,
        bridgeHooks: ModelOptionBridgeHooks,
      ): ReactNode => (
        <BridgedModelOptionsView
          entries={optionCandidates}
          filterContext={optionFilterContext}
          scope={optionScope}
          slots={deps.slots}
          getSessionBinding={deps.getSessionBinding}
          bindingCache={bindingCache}
          agentTeamAllowed={agentTeamAllowed}
          onTeamActionSuccess={bridgeHooks.notifyActionSuccess}
          getFailureSeq={bridgeHooks.getFailureSeq}
          teamDisableModalTagger={activeModalTagger}
          sessionId={sessionId}
          standardProps={forwardedStandardProps}
          controls={controls}
          locale={locale}
          localeRevision={localeRevision}
          abdicated={optionAbdication.abdicated}
          onAbdicate={optionAbdication.abdicate}
          onEntryError={deps.onBridgedEntryError}
        />
      )
    }, [
      hasVisibleOptions,
      optionCandidates,
      optionFilterContext,
      optionScope,
      bindingCache,
      agentTeamAllowed,
      activeModalTagger,
      sessionId,
      forwardedStandardProps,
      locale,
      localeRevision,
      optionAbdication.abdicated,
      optionAbdication.abdicate,
    ])

    const renderDetailPane = useMemo(() => {
      if (paneCandidates.length === 0) return undefined
      return (
        pane: ModelMenuPaneRef,
        controls: ModelMenuControls,
        bridgeHooks: ModelDetailPaneBridgeHooks,
      ): ReactNode => (
        <BridgedModelPaneView
          entries={paneCandidates}
          paneKey={pane.key}
          scope={paneScope}
          slots={deps.slots}
          getSessionBinding={deps.getSessionBinding}
          bindingCache={bindingCache}
          agentTeamAllowed={agentTeamAllowed}
          agentTeamEnabled={agentTeamEnabled}
          onRestrictedTeamDisabled={bridgeHooks.exitDetailPane}
          onTeamActionSuccess={bridgeHooks.notifyActionSuccess}
          getFailureSeq={bridgeHooks.getFailureSeq}
          teamDisableModalTagger={activeModalTagger}
          sessionId={sessionId}
          standardProps={forwardedStandardProps}
          controls={controls}
          locale={locale}
          localeRevision={localeRevision}
          abdicated={paneAbdication.abdicated}
          onAbdicate={paneAbdication.abdicate}
          onEntryError={deps.onBridgedEntryError}
        />
      )
    }, [
      paneCandidates,
      paneScope,
      bindingCache,
      agentTeamAllowed,
      agentTeamEnabled,
      activeModalTagger,
      sessionId,
      forwardedStandardProps,
      locale,
      localeRevision,
      paneAbdication.abdicated,
      paneAbdication.abdicate,
    ])

    if (!available || !directory) return null

    return (
      <ApsisModelEffortPicker
        sessionId={sessionId}
        groups={state.groups}
        providerHints={modelsState?.providers}
        current={state.current}
        retainedEffort={state.retainedEffort}
        status={state.status}
        error={state.error}
        locked={Boolean(props.locked)}
        onLoad={handleLoad}
        onSelect={handleSelect}
        renderModelLabel={renderModelLabel}
        renderOptions={renderOptions}
        renderDetailPane={renderDetailPane}
        isDetailPaneAllowed={isDetailPaneAllowed}
        storage={deps.storage}
        needsModelSetup={needsModelSetup}
        onRequestModelSetup={onboardingController ? handleRequestModelSetup : undefined}
        t={t}
      />
    )
  }

  return function ApsisModelEffortSlot(props: ModelEffortSlotRuntimeProps): ReactNode {
    const hookKey = `${Number(Boolean(props.sessionId))}:${Number(typeof props.useSession === 'function')}:${Number(typeof props.useProjection === 'function')}`
    return <ApsisModelEffortSlotInner key={hookKey} {...props} />
  }
}
