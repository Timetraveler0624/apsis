import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import type { ShellTranslate } from '../../i18n.js'
import { MemoryTextarea } from '../../memory-page/components/MemoryPageShared.js'
import {
  SettingsInput,
  SettingsSelect,
} from '../../settings/components/SettingsControls.js'
import {
  LOUNGE_MIN_MEMBERS,
  type ApsisUserPersonaRecordLike,
  type LoungeMember,
  type LoungeRoomSummary,
  type LoungeRosterUpdateInput,
  type LoungeRoutingMode,
} from '../types.js'
import {
  cx,
  HideHumanIdentityField,
  isDefaultHumanPlaceholder,
  LoungeAvatarBadge,
  LoungeHelpTip,
  resolveActiveApsisTheme,
  routingModeDescKey,
  routingModeLabelKey,
} from './LoungeShared.js'
import css from './LoungeRoomDrawer.module.css'

export interface LoungeRoomDrawerProps {
  readonly open: boolean
  /** When true, renders flush inside the standard shell Rightbar without creating a body Portal or separate backdrop. */
  readonly embeddedInRightbar?: boolean
  readonly room: LoungeRoomSummary
  readonly availableProfiles: readonly LoungeMember[]
  readonly anchorRef?: RefObject<HTMLElement | null>
  /** Optional ref populated with a synchronous flush callback so composer send can enqueue pending text edits first. */
  readonly flushEditsRef?: MutableRefObject<(() => void) | null>
  readonly userPersonas?: readonly ApsisUserPersonaRecordLike[]
  readonly defaultUserPersonaId?: string | null
  readonly humanDisplayName?: string
  readonly saving?: boolean
  readonly savingHideHuman?: boolean
  readonly hasTopModalOpen?: boolean
  readonly initialHideIdentityModalOpen?: boolean
  readonly onClose: () => void
  readonly onSave: (input: LoungeRosterUpdateInput) => Promise<void>
  readonly onToggleHideHumanIdentity?: (nextChecked: boolean) => Promise<void>
  readonly onMentionMember?: (member: LoungeMember) => void
  readonly onOpenUserPersonas?: () => void
  readonly t: ShellTranslate
}

const ROUTING_MODES: readonly LoungeRoutingMode[] = [
  'mention_and_judge',
  'round_robin',
  'mention_only',
]

const MISSING_PERSONA_SENTINEL = '__apsis_missing_persona__'
const TOPIC_AUTOSAVE_DEBOUNCE_MS = 650
const SAVED_BADGE_DURATION_MS = 1600
const DRAG_THRESHOLD_PX = 6
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

interface DrawerAnchorRect {
  readonly top: number
  readonly left: number
  readonly right: number
  readonly width: number
  readonly height: number
}

interface RosterDragState {
  readonly agentId: string
  readonly pointerId: number
  readonly startY: number
  readonly currentY: number
  readonly active: boolean
  readonly initialOrder: readonly string[]
}

interface FieldTracker<T> {
  rev: number
  inFlight: number
  lastQueued: T | null
}

function createFieldTracker<T>(): FieldTracker<T> {
  return { rev: 0, inFlight: 0, lastQueued: null }
}

function renderRoutingModeIcon(mode: LoungeRoutingMode): ReactNode {
  switch (mode) {
    case 'mention_and_judge':
      return (
        <svg
          className={css.actionIconSvg}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M21 15a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2h7" />
          <path d="M18 3v4" />
          <path d="M16 5h4" />
        </svg>
      )
    case 'round_robin':
      return (
        <svg
          className={css.actionIconSvg}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M7 8h10a2 2 0 0 1 2 2v7l-3-2H7a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2Z" />
          <path d="M15 4H5a2 2 0 0 0-2 2v6" />
        </svg>
      )
    case 'mention_only':
      return (
        <svg
          className={css.actionIconSvg}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M21 14a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2Z" />
          <path d="m9 10 2 2 4-4" />
        </svg>
      )
  }
}

export function LoungeRoomDrawer({
  open,
  embeddedInRightbar = false,
  room,
  availableProfiles,
  anchorRef,
  flushEditsRef,
  userPersonas = [],
  defaultUserPersonaId = null,
  humanDisplayName,
  saving = false,
  savingHideHuman = false,
  hasTopModalOpen = false,
  initialHideIdentityModalOpen = false,
  onClose,
  onSave,
  onToggleHideHumanIdentity,
  onMentionMember,
  onOpenUserPersonas,
  t,
}: LoungeRoomDrawerProps): ReactNode {
  const explicitPersonaId = room.userPersonaId?.trim() ?? ''

  const isPersonaMissing = Boolean(
    room.userPersonaMissing ||
      (explicitPersonaId &&
        userPersonas.length > 0 &&
        !userPersonas.some(persona => persona.personaId === explicitPersonaId)),
  )

  const initialPersonaValue = useMemo(
    () => (isPersonaMissing ? MISSING_PERSONA_SENTINEL : explicitPersonaId),
    [explicitPersonaId, isPersonaMissing],
  )

  const [title, setTitle] = useState(room.title)
  const [topic, setTopic] = useState(room.topic)
  const [scenarioExpanded, setScenarioExpanded] = useState(false)
  const [memberIds, setMemberIds] = useState<readonly string[]>(() => [...room.memberAgentIds])
  const [routingMode, setRoutingMode] = useState<LoungeRoutingMode>(room.routingMode)
  const [selectedPersonaId, setSelectedPersonaId] = useState<string>(initialPersonaValue)
  const [justSaved, setJustSaved] = useState(false)
  const [dragState, setDragState] = useState<RosterDragState | null>(null)
  const [anchorRect, setAnchorRect] = useState<DrawerAnchorRect | null>(null)
  const [portalTheme, setPortalTheme] = useState<string>(() => resolveActiveApsisTheme(null))

  const panelRef = useRef<HTMLElement | null>(null)
  const rosterRowRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const routingBtnRefs = useRef<Map<LoungeRoutingMode, HTMLButtonElement>>(new Map())
  const mountedRef = useRef(true)
  const topicDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const savedBadgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const titleRef = useRef(title)
  titleRef.current = title
  const topicRef = useRef(topic)
  topicRef.current = topic
  const memberIdsRef = useRef(memberIds)
  memberIdsRef.current = memberIds
  const routingModeRef = useRef(routingMode)
  routingModeRef.current = routingMode
  const selectedPersonaIdRef = useRef(selectedPersonaId)
  selectedPersonaIdRef.current = selectedPersonaId
  const roomRef = useRef(room)
  roomRef.current = room
  const initialPersonaValueRef = useRef(initialPersonaValue)
  initialPersonaValueRef.current = initialPersonaValue

  // Synchronous drag tracking refs (B3-P2-01) so first-crossing + immediate pointerup in the same tick still commits.
  const dragStateRef = useRef<RosterDragState | null>(dragState)
  const dragActiveRef = useRef(false)
  const dragCaptureElRef = useRef<HTMLDivElement | null>(null)

  // Per-field monotonic revision + in-flight trackers (B3-P1-01 & B3-P1-02):
  // - Intermediate server receipts NEVER clobber newer optimistic local state while a field has in-flight writes.
  // - Reverting a field back to the server value while an earlier edit is in flight STILL queues the revert.
  // - Failed writes roll back ONLY if no newer edit has superseded them.
  const fieldTrackersRef = useRef({
    title: createFieldTracker<string>(),
    topic: createFieldTracker<string>(),
    members: createFieldTracker<string>(),
    routing: createFieldTracker<LoungeRoutingMode>(),
    persona: createFieldTracker<string>(),
  })

  const prevServerRef = useRef({
    sessionId: room.sessionId,
    title: room.title,
    topic: room.topic,
    memberKey: room.memberAgentIds.join(','),
    routingMode: room.routingMode,
    initialPersonaValue,
  })

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (topicDebounceRef.current !== null) {
        clearTimeout(topicDebounceRef.current)
        topicDebounceRef.current = null
      }
      if (savedBadgeTimerRef.current !== null) {
        clearTimeout(savedBadgeTimerRef.current)
        savedBadgeTimerRef.current = null
      }
    }
  }, [])

  const flashSavedBadge = useCallback(() => {
    if (!mountedRef.current) return
    setJustSaved(true)
    if (savedBadgeTimerRef.current !== null) {
      clearTimeout(savedBadgeTimerRef.current)
    }
    savedBadgeTimerRef.current = setTimeout(() => {
      savedBadgeTimerRef.current = null
      if (mountedRef.current) {
        setJustSaved(false)
      }
    }, SAVED_BADGE_DURATION_MS)
  }, [])

  const persistTrackedField = useCallback(
    <T,>(
      tracker: FieldTracker<T>,
      nextCanonical: T,
      serverCanonical: T,
      patch: Omit<LoungeRosterUpdateInput, 'sessionId'>,
      onRollback: () => void,
      onSettledSuccess?: () => void,
    ): void => {
      const baseline =
        tracker.inFlight > 0 && tracker.lastQueued !== null ? tracker.lastQueued : serverCanonical
      if (nextCanonical === baseline) return

      const targetSessionId = roomRef.current.sessionId
      const myRev = ++tracker.rev
      tracker.inFlight += 1
      tracker.lastQueued = nextCanonical

      void onSave({
        sessionId: targetSessionId,
        ...patch,
      })
        .then(() => {
          tracker.inFlight = Math.max(0, tracker.inFlight - 1)
          if (tracker.inFlight === 0) {
            tracker.lastQueued = null
          }
          if (!mountedRef.current || roomRef.current.sessionId !== targetSessionId) return
          flashSavedBadge()
          if (tracker.inFlight === 0 && tracker.rev === myRev) {
            onSettledSuccess?.()
          }
        })
        .catch(() => {
          tracker.inFlight = Math.max(0, tracker.inFlight - 1)
          if (tracker.inFlight === 0) {
            tracker.lastQueued = null
          }
          if (!mountedRef.current || roomRef.current.sessionId !== targetSessionId) return
          if (tracker.rev === myRev) {
            onRollback()
          }
        })
    },
    [onSave, flashSavedBadge],
  )

  const commitTitleIfChanged = useCallback(
    (rawTitle?: string) => {
      const next = (rawTitle ?? titleRef.current).trim()
      persistTrackedField(
        fieldTrackersRef.current.title,
        next,
        roomRef.current.title.trim(),
        { title: next },
        () => {
          titleRef.current = roomRef.current.title
          setTitle(roomRef.current.title)
        },
        () => {
          if (titleRef.current.trim() === next && roomRef.current.title !== titleRef.current) {
            titleRef.current = roomRef.current.title
            setTitle(roomRef.current.title)
          }
        },
      )
    },
    [persistTrackedField],
  )

  const clearTopicDebounce = useCallback(() => {
    if (topicDebounceRef.current !== null) {
      clearTimeout(topicDebounceRef.current)
      topicDebounceRef.current = null
    }
  }, [])

  const commitTopicIfChanged = useCallback(
    (rawTopic?: string) => {
      clearTopicDebounce()
      const next = (rawTopic ?? topicRef.current).trim()
      persistTrackedField(
        fieldTrackersRef.current.topic,
        next,
        roomRef.current.topic.trim(),
        { topic: next },
        () => {
          topicRef.current = roomRef.current.topic
          setTopic(roomRef.current.topic)
        },
        () => {
          if (topicRef.current.trim() === next && roomRef.current.topic !== topicRef.current) {
            topicRef.current = roomRef.current.topic
            setTopic(roomRef.current.topic)
          }
        },
      )
    },
    [clearTopicDebounce, persistTrackedField],
  )

  const flushPendingTextEdits = useCallback(() => {
    commitTitleIfChanged()
    commitTopicIfChanged()
  }, [commitTitleIfChanged, commitTopicIfChanged])

  const flushPendingTextEditsRef = useRef(flushPendingTextEdits)
  flushPendingTextEditsRef.current = flushPendingTextEdits

  // Expose synchronous flush handle to ApsisLoungePage so sending a message flushes pending text edits first (B3-P1-03).
  useEffect(() => {
    if (!flushEditsRef) return
    if (!open) {
      flushEditsRef.current = null
      return
    }
    const flush = (): void => {
      flushPendingTextEditsRef.current()
    }
    flushEditsRef.current = flush
    return () => {
      if (flushEditsRef.current === flush) {
        flushEditsRef.current = null
      }
    }
  }, [flushEditsRef, open])

  // Flush any unblurred title / debounced scenario text cleanly if the drawer closes or unmounts.
  const prevOpenRef = useRef(open)
  useEffect(() => {
    if (prevOpenRef.current && !open) {
      flushPendingTextEditsRef.current()
    }
    prevOpenRef.current = open
  }, [open])

  useEffect(() => {
    return () => {
      flushPendingTextEditsRef.current()
    }
  }, [])

  const computeAnchorRect = useCallback((): DrawerAnchorRect => {
    const vw =
      (typeof document !== 'undefined' ? document.documentElement?.clientWidth : 0) ||
      (typeof window !== 'undefined' ? window.innerWidth : 0) ||
      1280
    const vh =
      (typeof document !== 'undefined' ? document.documentElement?.clientHeight : 0) ||
      (typeof window !== 'undefined' ? window.innerHeight : 0) ||
      860
    const anchorEl = anchorRef?.current ?? null
    if (!anchorEl || typeof anchorEl.getBoundingClientRect !== 'function') {
      return { top: 0, left: 0, right: 0, width: vw, height: vh }
    }
    const rect = anchorEl.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) {
      return { top: 0, left: 0, right: 0, width: vw, height: vh }
    }
    return {
      top: rect.top,
      left: rect.left,
      right: Math.max(0, vw - rect.right),
      width: rect.width,
      height: rect.height,
    }
  }, [anchorRef])

  useIsomorphicLayoutEffect(() => {
    if (!open || embeddedInRightbar) return
    const syncGeometry = (): void => {
      setPortalTheme(resolveActiveApsisTheme(anchorRef?.current ?? null))
      setAnchorRect(computeAnchorRect())
    }
    syncGeometry()
    window.addEventListener('resize', syncGeometry)
    window.addEventListener('scroll', syncGeometry, true)
    let ro: ResizeObserver | null = null
    const anchorEl = anchorRef?.current ?? null
    if (anchorEl && typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(syncGeometry)
      ro.observe(anchorEl)
    }
    return () => {
      window.removeEventListener('resize', syncGeometry)
      window.removeEventListener('scroll', syncGeometry, true)
      ro?.disconnect()
    }
  }, [open, embeddedInRightbar, anchorRef, computeAnchorRect])

  const titleId = useId()
  const nameInputId = useId()
  const topicInputId = useId()
  const routingGroupId = useId()
  const userPersonaSelectId = useId()
  const addSelectId = useId()

  // Sync incoming server updates field-by-field while preserving active local text edits and in-flight optimistic states.
  const nextMemberKey = room.memberAgentIds.join(',')
  useEffect(() => {
    const prev = prevServerRef.current
    const trackers = fieldTrackersRef.current
    if (prev.sessionId !== room.sessionId) {
      clearTopicDebounce()
      trackers.title = createFieldTracker<string>()
      trackers.topic = createFieldTracker<string>()
      trackers.members = createFieldTracker<string>()
      trackers.routing = createFieldTracker<LoungeRoutingMode>()
      trackers.persona = createFieldTracker<string>()
      dragStateRef.current = null
      dragActiveRef.current = false
      dragCaptureElRef.current = null
      setTitle(room.title)
      titleRef.current = room.title
      setTopic(room.topic)
      topicRef.current = room.topic
      setScenarioExpanded(false)
      const nextIds = [...room.memberAgentIds]
      memberIdsRef.current = nextIds
      setMemberIds(nextIds)
      routingModeRef.current = room.routingMode
      setRoutingMode(room.routingMode)
      selectedPersonaIdRef.current = initialPersonaValue
      setSelectedPersonaId(initialPersonaValue)
      setDragState(null)
    } else {
      if (prev.title !== room.title && trackers.title.inFlight === 0) {
        setTitle(curr => {
          const next = curr.trim() === prev.title.trim() ? room.title : curr
          titleRef.current = next
          return next
        })
      }
      if (prev.topic !== room.topic && trackers.topic.inFlight === 0) {
        setTopic(curr => {
          const next = curr.trim() === prev.topic.trim() ? room.topic : curr
          topicRef.current = next
          return next
        })
      }
      if (prev.memberKey !== nextMemberKey && trackers.members.inFlight === 0) {
        // External roster change arrived: cancel any active drag so stale initialOrder can never overwrite it.
        if (dragStateRef.current) {
          dragStateRef.current = null
          dragActiveRef.current = false
          dragCaptureElRef.current = null
          setDragState(null)
        }
        const nextIds = [...room.memberAgentIds]
        memberIdsRef.current = nextIds
        setMemberIds(nextIds)
      }
      if (prev.routingMode !== room.routingMode && trackers.routing.inFlight === 0) {
        routingModeRef.current = room.routingMode
        setRoutingMode(room.routingMode)
      }
      if (prev.initialPersonaValue !== initialPersonaValue && trackers.persona.inFlight === 0) {
        selectedPersonaIdRef.current = initialPersonaValue
        setSelectedPersonaId(initialPersonaValue)
      }
    }
    prevServerRef.current = {
      sessionId: room.sessionId,
      title: room.title,
      topic: room.topic,
      memberKey: nextMemberKey,
      routingMode: room.routingMode,
      initialPersonaValue,
    }
  }, [
    room.sessionId,
    room.title,
    room.topic,
    nextMemberKey,
    room.memberAgentIds,
    room.routingMode,
    initialPersonaValue,
    clearTopicDebounce,
  ])

  const requestClose = useCallback(() => {
    flushPendingTextEditsRef.current()
    onClose()
  }, [onClose])

  const requestCloseRef = useRef(requestClose)
  requestCloseRef.current = requestClose

  // Standalone (non-Rightbar) Escape listener.
  // When `embeddedInRightbar` is true, the shell host owns the single global Escape listener.
  useEffect(() => {
    if (!open || embeddedInRightbar || hasTopModalOpen) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      const kev = event as KeyboardEvent & { readonly keyCode?: number }
      if (kev.isComposing || kev.keyCode === 229) return
      if (event.key === 'Escape') {
        if (typeof document !== 'undefined') {
          const activeOverlay =
            document.querySelector('[role="dialog"][aria-modal="true"]') ??
            document.querySelector('[role="tooltip"][data-apsis-lounge-portal="true"]') ??
            panelRef.current?.querySelector('[role="dialog"][aria-modal="true"]')
          if (activeOverlay) return
        }
        event.stopPropagation()
        requestCloseRef.current()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, embeddedInRightbar, hasTopModalOpen])

  // Standalone (non-Rightbar) click-outside-anywhere dismissal.
  useEffect(() => {
    if (!open || embeddedInRightbar || hasTopModalOpen || typeof document === 'undefined') return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as HTMLElement | null
      if (!target) return
      if (panelRef.current?.contains(target)) return
      if (
        typeof target.closest === 'function' &&
        target.closest(
          '[data-apsis-lounge-settings-trigger="true"], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="tooltip"], [data-apsis-drawer-menu="true"]',
        )
      ) {
        return
      }
      requestCloseRef.current()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [open, embeddedInRightbar, hasTopModalOpen])

  const profileById = useMemo(() => {
    const map = new Map<string, LoungeMember>()
    for (const member of room.members) map.set(member.agentId, member)
    for (const profile of availableProfiles) map.set(profile.agentId, profile)
    return map
  }, [room.members, availableProfiles])

  const addableProfiles = useMemo(
    () => availableProfiles.filter(profile => !memberIds.includes(profile.agentId)),
    [availableProfiles, memberIds],
  )

  const commitRosterOrder = useCallback(
    (nextOrder: readonly string[]) => {
      const nextKey = nextOrder.join(',')
      memberIdsRef.current = [...nextOrder]
      setMemberIds([...nextOrder])
      persistTrackedField(
        fieldTrackersRef.current.members,
        nextKey,
        roomRef.current.memberAgentIds.join(','),
        { memberAgentIds: [...nextOrder] },
        () => {
          const rollback = [...roomRef.current.memberAgentIds]
          memberIdsRef.current = rollback
          setMemberIds(rollback)
        },
        () => {
          const synced = [...roomRef.current.memberAgentIds]
          memberIdsRef.current = synced
          setMemberIds(synced)
        },
      )
    },
    [persistTrackedField],
  )

  const handleRemoveMember = useCallback(
    (agentId: string) => {
      const prev = memberIdsRef.current
      if (prev.length <= LOUNGE_MIN_MEMBERS) return
      const next = prev.filter(id => id !== agentId)
      if (next.length === prev.length) return
      commitRosterOrder(next)
    },
    [commitRosterOrder],
  )

  const handleAddMemberImmediate = useCallback(
    (agentId: string) => {
      const target = agentId.trim()
      if (!target) return
      const prev = memberIdsRef.current
      if (prev.includes(target)) return
      commitRosterOrder([...prev, target])
    },
    [commitRosterOrder],
  )

  const handleKeyboardReorderMember = useCallback(
    (index: number, delta: -1 | 1) => {
      const prev = memberIdsRef.current
      const target = index + delta
      if (target < 0 || target >= prev.length) return
      const next = [...prev]
      const temp = next[index]!
      next[index] = next[target]!
      next[target] = temp
      commitRosterOrder(next)
    },
    [commitRosterOrder],
  )

  const computeReorderedListForPointerY = useCallback(
    (agentId: string, clientY: number): readonly string[] | null => {
      const order = memberIdsRef.current
      const dragIdx = order.indexOf(agentId)
      if (dragIdx < 0) return null
      let targetIdx = dragIdx
      for (let i = 0; i < order.length; i += 1) {
        if (i === dragIdx) continue
        const rowEl = rosterRowRefs.current.get(order[i]!)
        if (!rowEl || typeof rowEl.getBoundingClientRect !== 'function') continue
        const rect = rowEl.getBoundingClientRect()
        const midY = rect.top + rect.height / 2
        if (i < dragIdx && clientY < midY) {
          targetIdx = Math.min(targetIdx, i)
        } else if (i > dragIdx && clientY > midY) {
          targetIdx = Math.max(targetIdx, i)
        }
      }
      if (targetIdx === dragIdx) return null
      const next = [...order]
      const [moved] = next.splice(dragIdx, 1)
      next.splice(targetIdx, 0, moved!)
      return next
    },
    [],
  )

  const handleRosterPointerDown = useCallback(
    (agentId: string, event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || memberIdsRef.current.length < 2) return
      const target = event.target as HTMLElement | null
      if (target && typeof target.closest === 'function' && target.closest('button')) {
        return
      }
      event.currentTarget.setPointerCapture?.(event.pointerId)
      dragCaptureElRef.current = event.currentTarget
      dragActiveRef.current = false
      const initial: RosterDragState = {
        agentId,
        pointerId: event.pointerId,
        startY: event.clientY,
        currentY: event.clientY,
        active: false,
        initialOrder: [...memberIdsRef.current],
      }
      dragStateRef.current = initial
      setDragState(initial)
    },
    [],
  )

  useEffect(() => {
    if (!dragState) return

    const clearDrag = (): void => {
      const captureEl = dragCaptureElRef.current
      const current = dragStateRef.current
      if (captureEl && current) {
        try {
          if (captureEl.hasPointerCapture?.(current.pointerId)) {
            captureEl.releasePointerCapture?.(current.pointerId)
          }
        } catch {
          // Ignore release failures on detached nodes.
        }
      }
      dragCaptureElRef.current = null
      dragStateRef.current = null
      dragActiveRef.current = false
      setDragState(null)
    }

    const cancelDrag = (): void => {
      const current = dragStateRef.current
      if (!current) return
      const wasActive = dragActiveRef.current
      const initialOrder = current.initialOrder
      clearDrag()
      if (wasActive) {
        memberIdsRef.current = [...initialOrder]
        setMemberIds([...initialOrder])
      }
    }

    const handlePointerMove = (event: PointerEvent): void => {
      const current = dragStateRef.current
      if (!current || event.pointerId !== current.pointerId) return
      // Cancel cleanly if primary mouse button was released outside window.
      if (typeof event.buttons === 'number' && event.buttons === 0 && event.pointerType === 'mouse') {
        cancelDrag()
        return
      }
      const deltaY = event.clientY - current.startY
      const isNowActive = dragActiveRef.current || Math.abs(deltaY) >= DRAG_THRESHOLD_PX
      if (!isNowActive) return
      dragActiveRef.current = true

      const reordered = computeReorderedListForPointerY(current.agentId, event.clientY)
      if (reordered) {
        memberIdsRef.current = reordered
        setMemberIds(reordered)
        const nextDrag: RosterDragState = {
          ...current,
          active: true,
          startY: event.clientY,
          currentY: event.clientY,
        }
        dragStateRef.current = nextDrag
        setDragState(nextDrag)
        return
      }

      const nextDrag: RosterDragState = {
        ...current,
        active: true,
        currentY: event.clientY,
      }
      dragStateRef.current = nextDrag
      setDragState(nextDrag)
    }

    const handlePointerUp = (event: PointerEvent): void => {
      const current = dragStateRef.current
      if (!current || event.pointerId !== current.pointerId) return
      const wasActive = dragActiveRef.current
      if (wasActive && typeof event.clientY === 'number') {
        const finalMove = computeReorderedListForPointerY(current.agentId, event.clientY)
        if (finalMove) {
          memberIdsRef.current = finalMove
          setMemberIds(finalMove)
        }
      }
      const finalOrder = [...memberIdsRef.current]
      const initialKey = current.initialOrder.join(',')
      clearDrag()
      if (wasActive && finalOrder.join(',') !== initialKey) {
        commitRosterOrder(finalOrder)
      }
    }

    const handlePointerCancel = (event: PointerEvent): void => {
      const current = dragStateRef.current
      if (!current || event.pointerId !== current.pointerId) return
      cancelDrag()
    }

    const handleLostPointerCapture = (event: PointerEvent): void => {
      const current = dragStateRef.current
      if (!current || event.pointerId !== current.pointerId) return
      cancelDrag()
    }

    const captureEl = dragCaptureElRef.current
    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', handlePointerUp)
    window.addEventListener('pointercancel', handlePointerCancel)
    window.addEventListener('blur', cancelDrag)
    captureEl?.addEventListener('lostpointercapture', handleLostPointerCapture)
    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', handlePointerUp)
      window.removeEventListener('pointercancel', handlePointerCancel)
      window.removeEventListener('blur', cancelDrag)
      captureEl?.removeEventListener('lostpointercapture', handleLostPointerCapture)
    }
  }, [Boolean(dragState), computeReorderedListForPointerY, commitRosterOrder])

  const handleSelectRoutingMode = useCallback(
    (nextMode: LoungeRoutingMode) => {
      if (nextMode === routingModeRef.current) return
      routingModeRef.current = nextMode
      setRoutingMode(nextMode)
      persistTrackedField(
        fieldTrackersRef.current.routing,
        nextMode,
        roomRef.current.routingMode,
        { routingMode: nextMode },
        () => {
          routingModeRef.current = roomRef.current.routingMode
          setRoutingMode(roomRef.current.routingMode)
        },
        () => {
          routingModeRef.current = roomRef.current.routingMode
          setRoutingMode(roomRef.current.routingMode)
        },
      )
    },
    [persistTrackedField],
  )

  const handleRoutingKeyDown = useCallback(
    (currentIndex: number, event: ReactKeyboardEvent<HTMLButtonElement>) => {
      let nextIdx = currentIndex
      if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
        nextIdx = (currentIndex + 1) % ROUTING_MODES.length
      } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
        nextIdx = (currentIndex - 1 + ROUTING_MODES.length) % ROUTING_MODES.length
      } else {
        return
      }
      event.preventDefault()
      const nextMode = ROUTING_MODES[nextIdx]!
      handleSelectRoutingMode(nextMode)
      routingBtnRefs.current.get(nextMode)?.focus()
    },
    [handleSelectRoutingMode],
  )

  const handleSelectUserPersona = useCallback(
    (nextPersonaId: string) => {
      if (
        nextPersonaId === selectedPersonaIdRef.current ||
        nextPersonaId === MISSING_PERSONA_SENTINEL
      ) {
        return
      }
      selectedPersonaIdRef.current = nextPersonaId
      setSelectedPersonaId(nextPersonaId)
      persistTrackedField(
        fieldTrackersRef.current.persona,
        nextPersonaId,
        initialPersonaValueRef.current,
        { userPersonaId: nextPersonaId || null },
        () => {
          selectedPersonaIdRef.current = initialPersonaValueRef.current
          setSelectedPersonaId(initialPersonaValueRef.current)
        },
        () => {
          selectedPersonaIdRef.current = initialPersonaValueRef.current
          setSelectedPersonaId(initialPersonaValueRef.current)
        },
      )
    },
    [persistTrackedField],
  )

  const handleTopicChange = useCallback(
    (nextValue: string) => {
      topicRef.current = nextValue
      setTopic(nextValue)
      clearTopicDebounce()
      topicDebounceRef.current = setTimeout(() => {
        topicDebounceRef.current = null
        commitTopicIfChanged(nextValue)
      }, TOPIC_AUTOSAVE_DEBOUNCE_MS)
    },
    [clearTopicDebounce, commitTopicIfChanged],
  )

  const handleExpandScenario = useCallback(() => {
    setScenarioExpanded(true)
    const focusTextarea = () => {
      const el = panelRef.current?.querySelector<HTMLTextAreaElement>(
        '[data-testid="lounge-drawer-topic-input"]',
      )
      if (!el) return
      el.focus()
      if (typeof el.setSelectionRange === 'function') {
        const len = el.value.length
        el.setSelectionRange(len, len)
      }
    }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(focusTextarea)
    } else {
      focusTextarea()
    }
  }, [])

  const handleCollapseScenario = useCallback(() => {
    commitTopicIfChanged()
    setScenarioExpanded(false)
  }, [commitTopicIfChanged])

  const handleTitleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      const nativeEv = event.nativeEvent as KeyboardEvent & { readonly keyCode?: number }
      if (nativeEv.isComposing || nativeEv.keyCode === 229) return
      if (event.key === 'Enter') {
        event.preventDefault()
        commitTitleIfChanged(event.currentTarget.value)
        event.currentTarget.blur()
      }
    },
    [commitTitleIfChanged],
  )

  const handleToggleHideHuman = useCallback(
    (nextChecked: boolean) => {
      if (savingHideHuman) return
      if (onToggleHideHumanIdentity) {
        void onToggleHideHumanIdentity(nextChecked)
        return
      }
      void onSave({
        sessionId: roomRef.current.sessionId,
        hideHumanIdentity: nextChecked,
      })
    },
    [savingHideHuman, onToggleHideHumanIdentity, onSave],
  )

  const defaultPersona = useMemo(
    () =>
      defaultUserPersonaId
        ? (userPersonas.find(persona => persona.personaId === defaultUserPersonaId) ?? null)
        : null,
    [defaultUserPersonaId, userPersonas],
  )
  const followGlobalLabel = defaultPersona
    ? t('lounge.userPersona.followGlobal', { name: defaultPersona.displayName })
    : t('lounge.userPersona.followGlobalFallback')
  const fallbackDisplayName = !isDefaultHumanPlaceholder(room.effectiveHumanDisplayName)
    ? room.effectiveHumanDisplayName!.trim()
    : !isDefaultHumanPlaceholder(humanDisplayName)
      ? humanDisplayName!.trim()
      : t('lounge.stream.youLabel')

  const resolvedPortalTheme = open
    ? resolveActiveApsisTheme(anchorRef?.current ?? null) || portalTheme
    : portalTheme
  const canPortal = typeof document !== 'undefined' && Boolean(document.body)

  const backdropStyle = useMemo<CSSProperties | undefined>(() => {
    if (!anchorRect) return undefined
    // apsis-token-allow: dynamic viewport anchor coordinates computed from workspace getBoundingClientRect()
    return {
      top: `${String(Math.round(anchorRect.top))}px`,
      left: `${String(Math.round(anchorRect.left))}px`,
      width: `${String(Math.round(anchorRect.width))}px`,
      height: `${String(Math.round(anchorRect.height))}px`,
    }
  }, [anchorRect])

  const drawerStyle = useMemo<CSSProperties | undefined>(() => {
    if (!anchorRect) return undefined
    // apsis-token-allow: dynamic viewport anchor coordinates computed from workspace getBoundingClientRect()
    return {
      top: `${String(Math.round(anchorRect.top))}px`,
      right: `${String(Math.round(anchorRect.right))}px`,
      height: `${String(Math.round(anchorRect.height))}px`,
      maxWidth: `${String(Math.round(anchorRect.width * 0.92))}px`,
    }
  }, [anchorRect])

  if (!open) return null

  const trimmedTopic = topic.trim()
  const statusText =
    saving || savingHideHuman
      ? t('lounge.common.saving')
      : justSaved
        ? t('lounge.drawer.savedNotice')
        : null

  const drawerPanel = (
    <aside
      ref={panelRef}
      className={embeddedInRightbar ? css.drawerEmbedded : css.drawer}
      style={embeddedInRightbar ? undefined : drawerStyle}
      role="complementary"
      aria-labelledby={titleId}
      data-apsis-theme={embeddedInRightbar ? undefined : resolvedPortalTheme}
      data-apsis-lounge-portal={!embeddedInRightbar && canPortal ? 'true' : undefined}
      data-apsis-rightbar-content={embeddedInRightbar ? 'true' : undefined}
      data-apsis-lounge-drawer="true"
      data-testid="lounge-room-drawer"
    >
      <header className={css.drawerHeader}>
        <h3 id={titleId} className={css.drawerTitle}>
          {t('lounge.drawer.title')}
        </h3>
        {statusText && (
          <span className={css.saveStatus} role="status" data-testid="lounge-drawer-save-status">
            {statusText}
          </span>
        )}
      </header>

      <div className={css.drawerBody}>
        {/* 1. Basic Info */}
        <section className={css.section}>
          <h4 className={css.sectionTitle}>{t('lounge.drawer.detailsSection')}</h4>

          <div className={css.field}>
            <label htmlFor={nameInputId} className={css.fieldLabel}>
              {t('lounge.drawer.nameLabel')}
            </label>
            <SettingsInput
              id={nameInputId}
              value={title}
              placeholder={t('lounge.common.untitledRoom')}
              data-testid="lounge-drawer-title-input"
              onChange={event => {
                titleRef.current = event.target.value
                setTitle(event.target.value)
              }}
              onBlur={() => commitTitleIfChanged()}
              onKeyDown={handleTitleKeyDown}
            />
          </div>

          <div className={css.field}>
            <div className={css.fieldLabelRow}>
              <label htmlFor={topicInputId} className={css.fieldLabel}>
                {t('lounge.drawer.topicLabel')}
              </label>
              {scenarioExpanded && (
                <button
                  type="button"
                  className={css.scenarioCollapseBtn}
                  data-testid="lounge-drawer-scenario-collapse"
                  onClick={handleCollapseScenario}
                >
                  {t('lounge.drawer.topicCollapse')}
                </button>
              )}
            </div>

            {scenarioExpanded ? (
              <MemoryTextarea
                id={topicInputId}
                rows={5}
                value={topic}
                placeholder={t('lounge.drawer.topicEmpty')}
                data-testid="lounge-drawer-topic-input"
                onChange={event => handleTopicChange(event.target.value)}
                onBlur={() => commitTopicIfChanged()}
              />
            ) : (
              <button
                type="button"
                id={topicInputId}
                className={css.scenarioSummaryBtn}
                aria-expanded={false}
                title={t('lounge.drawer.topicExpand')}
                data-testid="lounge-drawer-scenario-toggle"
                onClick={handleExpandScenario}
              >
                <span
                  className={cx(
                    css.scenarioSummaryText,
                    !trimmedTopic && css.scenarioSummaryEmpty,
                  )}
                >
                  {trimmedTopic || t('lounge.drawer.topicEmpty')}
                </span>
                <svg
                  className={css.scenarioChevron}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </button>
            )}
          </div>
        </section>

        {/* 2. Members (User Identity first, then drag-to-reorder AI members) */}
        <section className={css.section}>
          <div className={css.sectionHeaderRow}>
            <h4 className={css.sectionTitle}>{t('lounge.drawer.rosterSection')}</h4>
            <LoungeHelpTip text={t('lounge.drawer.rosterHint')} />
          </div>

          <div className={css.field}>
            <div className={css.fieldLabelRow}>
              <div className={css.labelWithHelp}>
                <label htmlFor={userPersonaSelectId} className={css.fieldLabel}>
                  {t('lounge.userPersona.label')}
                </label>
                <LoungeHelpTip
                  text={
                    userPersonas.length > 0
                      ? t('lounge.userPersona.desc')
                      : t('lounge.userPersona.emptyHint', { name: fallbackDisplayName })
                  }
                />
              </div>
              {onOpenUserPersonas && (
                <button
                  type="button"
                  className={css.manageLinkBtn}
                  data-testid="lounge-manage-identities-btn"
                  onClick={onOpenUserPersonas}
                >
                  {t('lounge.userPersona.manageLink')}
                </button>
              )}
            </div>
            <SettingsSelect
              id={userPersonaSelectId}
              value={selectedPersonaId}
              data-testid="lounge-drawer-user-persona-select"
              onChange={event => handleSelectUserPersona(event.target.value)}
            >
              {isPersonaMissing && (
                <option value={MISSING_PERSONA_SENTINEL}>
                  {t('lounge.userPersona.missingOption', { name: fallbackDisplayName })}
                </option>
              )}
              <option value="">{followGlobalLabel}</option>
              {userPersonas.map(persona => (
                <option key={persona.personaId} value={persona.personaId}>
                  {persona.displayName}
                </option>
              ))}
            </SettingsSelect>
            {isPersonaMissing && (
              <p
                className={css.personaMissingNotice}
                role="status"
                data-testid="lounge-drawer-user-persona-missing"
              >
                {t('lounge.userPersona.missingNotice', { name: fallbackDisplayName })}
              </p>
            )}
          </div>

          <div className={css.rosterList} data-testid="lounge-drawer-roster-list">
            {memberIds.map((agentId, idx) => {
              const member = profileById.get(agentId)
              const displayName = member?.displayName ?? agentId
              const resolvedMember: LoungeMember = member ?? {
                agentId,
                displayName,
                bio: '',
                accentColor: '',
              }
              const atMin = memberIds.length <= LOUNGE_MIN_MEMBERS
              const isDragging = Boolean(dragState?.active && dragState.agentId === agentId)
              const dragOffsetY = isDragging && dragState ? dragState.currentY - dragState.startY : 0
              const rowStyle: CSSProperties | undefined = isDragging
                ? { transform: `translate3d(0, ${String(Math.round(dragOffsetY))}px, 0)` }
                : undefined

              return (
                <div
                  key={agentId}
                  ref={el => {
                    if (el) {
                      rosterRowRefs.current.set(agentId, el)
                    } else {
                      rosterRowRefs.current.delete(agentId)
                    }
                  }}
                  tabIndex={0}
                  style={rowStyle}
                  className={cx(css.rosterRow, isDragging && css.rosterRowDragging)}
                  title={t('lounge.drawer.rosterDragHint')}
                  aria-label={`${displayName} · ${t('lounge.drawer.rosterDragHint')}`}
                  aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                  data-dragging={isDragging ? 'true' : 'false'}
                  data-testid={`lounge-drawer-member-${agentId}`}
                  onPointerDown={event => handleRosterPointerDown(agentId, event)}
                  onKeyDown={event => {
                    if (event.altKey && event.key === 'ArrowUp') {
                      event.preventDefault()
                      handleKeyboardReorderMember(idx, -1)
                    } else if (event.altKey && event.key === 'ArrowDown') {
                      event.preventDefault()
                      handleKeyboardReorderMember(idx, 1)
                    }
                  }}
                >
                  <span className={css.rosterDragHandle} aria-hidden="true">
                    <svg
                      className={css.actionIconSvg}
                      viewBox="0 0 16 16"
                      fill="currentColor"
                    >
                      <circle cx="5.5" cy="3.5" r="1.15" />
                      <circle cx="10.5" cy="3.5" r="1.15" />
                      <circle cx="5.5" cy="8" r="1.15" />
                      <circle cx="10.5" cy="8" r="1.15" />
                      <circle cx="5.5" cy="12.5" r="1.15" />
                      <circle cx="10.5" cy="12.5" r="1.15" />
                    </svg>
                  </span>
                  <LoungeAvatarBadge
                    displayName={displayName}
                    avatar={member?.avatar}
                    accentColor={member?.accentColor}
                  />
                  <div className={css.rosterMeta}>
                    <span className={css.rosterName}>{displayName}</span>
                    <span className={css.rosterSlug}>@{agentId}</span>
                  </div>
                  <div className={css.rosterActions}>
                    <button
                      type="button"
                      className={css.iconActionBtn}
                      aria-label={t('lounge.drawer.rosterMention', { name: displayName })}
                      title={t('lounge.drawer.rosterMention', { name: displayName })}
                      data-testid={`lounge-drawer-mention-${agentId}`}
                      onClick={() => onMentionMember?.(resolvedMember)}
                    >
                      <svg
                        className={css.actionIconSvg}
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M21 15a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2Z" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      className={css.iconActionBtn}
                      disabled={atMin}
                      aria-label={t('lounge.drawer.rosterRemove')}
                      title={
                        atMin
                          ? t('lounge.drawer.rosterMinGuard')
                          : t('lounge.drawer.rosterRemove')
                      }
                      data-testid={`lounge-drawer-remove-${agentId}`}
                      onClick={() => handleRemoveMember(agentId)}
                    >
                      ×
                    </button>
                  </div>
                </div>
              )
            })}
          </div>

          {addableProfiles.length > 0 ? (
            <div className={css.addMemberRow}>
              <SettingsSelect
                id={addSelectId}
                value=""
                aria-label={t('lounge.drawer.rosterAdd')}
                data-testid="lounge-drawer-add-select"
                onChange={event => handleAddMemberImmediate(event.target.value)}
              >
                <option value="">{t('lounge.drawer.rosterAddPlaceholder')}</option>
                {addableProfiles.map(profile => (
                  <option key={profile.agentId} value={profile.agentId}>
                    {profile.displayName} (@{profile.agentId})
                  </option>
                ))}
              </SettingsSelect>
            </div>
          ) : (
            <p className={css.sectionHint}>{t('lounge.drawer.rosterAllAdded')}</p>
          )}
        </section>

        {/* 3. Speaking */}
        <section className={css.section}>
          <h4 id={routingGroupId} className={css.sectionTitle}>
            {t('lounge.drawer.orchestrationSection')}
          </h4>

          <div
            className={css.routingRadioGroup}
            role="radiogroup"
            aria-labelledby={routingGroupId}
            data-testid="lounge-drawer-routing-group"
          >
            {ROUTING_MODES.map((mode, idx) => {
              const selected = routingMode === mode
              return (
                <button
                  key={mode}
                  ref={el => {
                    if (el) {
                      routingBtnRefs.current.set(mode, el)
                    } else {
                      routingBtnRefs.current.delete(mode)
                    }
                  }}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  tabIndex={selected ? 0 : -1}
                  className={cx(css.routingCard, selected && css.routingCardActive)}
                  data-testid={`lounge-drawer-routing-${mode}`}
                  onClick={() => handleSelectRoutingMode(mode)}
                  onKeyDown={event => handleRoutingKeyDown(idx, event)}
                >
                  <span className={css.routingCardIcon}>{renderRoutingModeIcon(mode)}</span>
                  <span className={css.routingCardBody}>
                    <span className={css.routingCardTitle}>{t(routingModeLabelKey(mode))}</span>
                    <span className={css.routingCardDesc}>{t(routingModeDescKey(mode))}</span>
                  </span>
                </button>
              )
            })}
          </div>

          {/* Instant-save toggle: persists immediately upon confirmation */}
          <HideHumanIdentityField
            key={room.sessionId}
            scopeKey={room.sessionId}
            checked={room.hideHumanIdentity}
            disabled={savingHideHuman}
            initialModalOpen={initialHideIdentityModalOpen}
            testIdPrefix="lounge-drawer-hide-human"
            t={t}
            onChange={handleToggleHideHuman}
          />
        </section>
      </div>
    </aside>
  )

  if (embeddedInRightbar) {
    return drawerPanel
  }

  const drawerTree = (
    <>
      <div
        className={css.backdrop}
        style={backdropStyle}
        data-apsis-theme={resolvedPortalTheme}
        data-apsis-lounge-portal={canPortal ? 'true' : undefined}
        data-testid="lounge-drawer-backdrop"
        onClick={requestClose}
      />
      {drawerPanel}
    </>
  )

  return canPortal ? createPortal(drawerTree, document.body) : drawerTree
}
