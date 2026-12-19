import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import type {
  ApsisClientsBundle,
  ApsisRegenerateLastTurnResultLike,
  ApsisTurnVersionEntryLike,
} from '../chat/apsis-stores.js'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import styles from './ApsisRegenerateAction.module.css'

/** Projection key published by `@apsis-ai/agent-profile` for superseded turn & tool-gating metadata. */
export const TURN_VERSIONS_PROJECTION_KEY = 'plugin:apsis-agent-profile/turn-versions'

/** Backend 409 error code returned when attempting to regenerate a turn that executed tool calls. */
export const REGENERATE_TOOL_TURN_FORBIDDEN_CODE = 'APSIS_REGENERATE_TOOL_TURN_FORBIDDEN'

/** DOM attribute stamped onto superseded assistant flow rows (100% cleaned on unmount/dispose). */
export const SUPERSEDED_TURN_DOM_ATTR = 'data-apsis-superseded-turn'

const SUPERSEDED_FLOW_KINDS = [
  'assistant-step',
  'turn-process',
  'turn-tail',
  'turn-error',
  'turn-max-tokens',
  'model-retry',
] as const
const CHAT_FLOW_CONTAINER_SELECTOR = '[data-slot="conversation.chat.flow"], [data-chat-flow]'

const SAFE_READ_ONLY_TOOL_NAMES = new Set([
  'memory_search',
  'memory_read_origin',
  'session_history_lookup',
])

function isSafeReadOnlyToolName(name: unknown): boolean {
  return typeof name === 'string' && SAFE_READ_ONLY_TOOL_NAMES.has(name.trim())
}

const TOOL_NODE_KINDS = new Set([
  'tool',
  'tool-call',
  'tool-result',
  'tool-group',
  'subagent',
])

const TOOL_BLOCK_KINDS = new Set([
  'tool',
  'tool-call',
  'tool_call',
  'tool-use',
  'tool_use',
  'tool-result',
  'tool_result',
])

// ---------------------------------------------------------------------------
// Decoupled ChatSnapshot & turn-versions inspection (H5 + H7)
// ---------------------------------------------------------------------------

export interface RegenerateChatBlockLike {
  readonly kind?: string
  readonly type?: string
  readonly name?: string
}

export interface RegenerateChatNodeLike {
  readonly kind?: string
  readonly anchorSeq?: number
  readonly location?: { readonly kind?: string; readonly turn?: number }
  readonly data?: {
    readonly turn?: number
    readonly name?: string
    readonly toolName?: string
    readonly messageId?: string
    readonly toolCallCount?: number
    readonly hasTools?: boolean
    readonly blocks?: readonly RegenerateChatBlockLike[]
    readonly closing?: {
      readonly finalNode?: { readonly messageId?: string }
    } | null
    readonly finalNode?: { readonly messageId?: string }
  }
}

export interface RegenerateChatSnapshotLike {
  readonly timeline?: {
    readonly turnOrder?: readonly number[]
  }
  readonly locations?: {
    getTurn?(turn: number): readonly string[]
  }
  readonly nodes?: {
    get?(key: string): RegenerateChatNodeLike | undefined
    values?(): readonly RegenerateChatNodeLike[]
  }
}

export interface ApsisTurnVersionEntryExtended extends ApsisTurnVersionEntryLike {
  readonly turn?: number
  readonly supersededTurns?: readonly number[]
}

export interface TurnVersionsProjectionLike {
  readonly versions?: readonly ApsisTurnVersionEntryExtended[]
  readonly previousVersions?: readonly ApsisTurnVersionEntryExtended[]
  readonly supersededTurns?: readonly number[]
  readonly lastTurnHasTools?: boolean
}

export interface NormalizedTurnVersionsPayload {
  readonly versions: readonly ApsisTurnVersionEntryExtended[]
  readonly supersededTurns: readonly number[]
  readonly lastTurnHasTools: boolean
}

function collectVersionSupersededTurns(
  versions: readonly ApsisTurnVersionEntryExtended[],
): readonly (number | undefined)[] {
  const out: (number | undefined)[] = []
  for (const v of versions) {
    out.push(v.turn)
    if (Array.isArray(v.supersededTurns)) {
      for (const n of v.supersededTurns) out.push(n)
    }
  }
  return out
}

function isDisplayableAssistantVersion(entry: ApsisTurnVersionEntryExtended): boolean {
  return typeof entry.assistantText === 'string' && entry.assistantText.trim().length > 0
}

/**
 * Normalizes either a bare `ApsisTurnVersionEntryLike[]` array or a structured
 * `TurnVersionsProjectionLike` / wrapped RPC payload into a uniform shape.
 */
export function normalizeTurnVersionsPayload(raw: unknown): NormalizedTurnVersionsPayload {
  if (Array.isArray(raw)) {
    const rawVersions = raw.filter(
      (item): item is ApsisTurnVersionEntryExtended =>
        Boolean(item) && typeof item === 'object' && typeof (item as { version?: unknown }).version === 'number',
    )
    const supersededTurns = collectUniqueTurnNumbers(collectVersionSupersededTurns(rawVersions))
    const versions = rawVersions.filter(isDisplayableAssistantVersion)
    return { versions, supersededTurns, lastTurnHasTools: false }
  }

  if (!raw || typeof raw !== 'object') {
    return { versions: [], supersededTurns: [], lastTurnHasTools: false }
  }

  const rec = raw as TurnVersionsProjectionLike
  const listRaw = Array.isArray(rec.versions)
    ? rec.versions
    : Array.isArray(rec.previousVersions)
      ? rec.previousVersions
      : []
  const rawVersions = listRaw.filter(
    (item): item is ApsisTurnVersionEntryExtended =>
      Boolean(item) && typeof item === 'object' && typeof (item as { version?: unknown }).version === 'number',
  )
  const supersededTurns = collectUniqueTurnNumbers([
    ...(Array.isArray(rec.supersededTurns) ? rec.supersededTurns : []),
    ...collectVersionSupersededTurns(rawVersions),
  ])
  const versions = rawVersions.filter(isDisplayableAssistantVersion)

  return {
    versions,
    supersededTurns,
    lastTurnHasTools: Boolean(rec.lastTurnHasTools),
  }
}

function collectUniqueTurnNumbers(candidates: readonly (number | undefined | null)[]): number[] {
  const seen = new Set<number>()
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      seen.add(Math.trunc(val))
    }
  }
  return [...seen].sort((a, b) => a - b)
}

function getLastTurnNumber(snapshot: RegenerateChatSnapshotLike | null | undefined): number | undefined {
  const turnOrder = snapshot?.timeline?.turnOrder
  if (!Array.isArray(turnOrder) || turnOrder.length === 0) return undefined
  const lastTurn = turnOrder[turnOrder.length - 1]
  return typeof lastTurn === 'number' && Number.isFinite(lastTurn) ? lastTurn : undefined
}

function getNodesForTurn(
  snapshot: RegenerateChatSnapshotLike | null | undefined,
  turn: number,
): readonly RegenerateChatNodeLike[] {
  const turnKeys = snapshot?.locations?.getTurn?.(turn)
  if (Array.isArray(turnKeys) && typeof snapshot?.nodes?.get === 'function') {
    const out: RegenerateChatNodeLike[] = []
    for (const key of turnKeys) {
      const node = snapshot.nodes.get(key)
      if (node) out.push(node)
    }
    return out
  }
  const allNodes = snapshot?.nodes?.values?.()
  if (Array.isArray(allNodes)) {
    return allNodes.filter(node => (node.data?.turn ?? node.location?.turn) === turn)
  }
  return []
}

/**
 * Determines whether a finalized assistant message (`messageId`) belongs to the
 * latest turn in `snapshot.timeline.turnOrder`.
 */
export function isMessageInLastTurn(
  snapshot: RegenerateChatSnapshotLike | null | undefined,
  messageId: string | undefined,
  explicitTurn?: number,
): boolean {
  const lastTurn = getLastTurnNumber(snapshot)
  if (lastTurn === undefined) return false

  if (typeof explicitTurn === 'number') {
    return explicitTurn === lastTurn
  }

  if (!messageId) return false

  // Fast path: inspect nodes belonging to `lastTurn` via locations index.
  const turnKeys = snapshot?.locations?.getTurn?.(lastTurn)
  if (Array.isArray(turnKeys) && typeof snapshot?.nodes?.get === 'function') {
    for (let i = turnKeys.length - 1; i >= 0; i -= 1) {
      const node = snapshot.nodes.get(turnKeys[i] as string)
      if (!node) continue
      const closingId = node.data?.closing?.finalNode?.messageId
      const directId = node.data?.messageId ?? node.data?.finalNode?.messageId
      if (closingId === messageId || directId === messageId) {
        return true
      }
    }
    return false
  }

  // Fallback path: scan materialized nodes when locations index is absent.
  const allNodes = snapshot?.nodes?.values?.()
  if (Array.isArray(allNodes)) {
    for (const node of allNodes) {
      const nodeTurn = node.data?.turn ?? node.location?.turn
      const closingId = node.data?.closing?.finalNode?.messageId
      const directId = node.data?.messageId ?? node.data?.finalNode?.messageId
      if (closingId === messageId || directId === messageId) {
        return nodeTurn === lastTurn
      }
    }
    return false
  }

  return false
}

/**
 * Inspects the latest turn in a `ChatSnapshot` to detect whether any side-effectful tool calls
 * or tool steps were executed (H7 + UX-3 frontend gating complementing backend 409 check).
 * Pure read-only internal memory/history lookups (`memory_search`, `memory_read_origin`,
 * `session_history_lookup`) are allowed when all observed tool calls in the turn are whitelisted.
 */
export function hasToolStepsInLastTurn(
  snapshot: RegenerateChatSnapshotLike | null | undefined,
): boolean {
  const lastTurn = getLastTurnNumber(snapshot)
  if (lastTurn === undefined) return false

  const nodes = getNodesForTurn(snapshot, lastTurn)
  let sawAnyExplicitToolNodeOrBlock = false
  let turnProcessReportsTools = false

  for (const node of nodes) {
    if (typeof node.kind === 'string' && TOOL_NODE_KINDS.has(node.kind)) {
      sawAnyExplicitToolNodeOrBlock = true
      const toolName = node.data?.toolName ?? node.data?.name
      if (!isSafeReadOnlyToolName(toolName)) {
        return true
      }
    }
    if (node.kind === 'turn-process') {
      if (
        (typeof node.data?.toolCallCount === 'number' && node.data.toolCallCount > 0) ||
        node.data?.hasTools === true
      ) {
        turnProcessReportsTools = true
      }
    }
    if (Array.isArray(node.data?.blocks)) {
      for (const block of node.data.blocks) {
        const blockKind = (block.kind ?? block.type ?? '').toLowerCase()
        if (TOOL_BLOCK_KINDS.has(blockKind)) {
          sawAnyExplicitToolNodeOrBlock = true
          if (!isSafeReadOnlyToolName(block.name)) {
            return true
          }
        }
      }
    }
  }
  return turnProcessReportsTools && !sawAnyExplicitToolNodeOrBlock
}

/**
 * Infers superseded DSH turn numbers from projection/version metadata plus optional
 * `ChatSnapshot` sequence ranges, strictly excluding the active `latestTurn`.
 */
export function resolveSupersededTurnNumbers(options: {
  readonly supersededTurns?: readonly number[]
  readonly versions?: readonly ApsisTurnVersionEntryExtended[]
  readonly chatSnapshot?: RegenerateChatSnapshotLike | null
  readonly latestTurn?: number
}): readonly number[] {
  const latestTurn = options.latestTurn ?? getLastTurnNumber(options.chatSnapshot)
  const collected = new Set<number>()

  if (Array.isArray(options.supersededTurns)) {
    for (const turn of options.supersededTurns) {
      if (typeof turn === 'number' && Number.isFinite(turn)) {
        collected.add(Math.trunc(turn))
      }
    }
  }

  if (Array.isArray(options.versions)) {
    for (const entry of options.versions) {
      if (typeof entry.turn === 'number' && Number.isFinite(entry.turn)) {
        collected.add(Math.trunc(entry.turn))
      }
      if (Array.isArray(entry.supersededTurns)) {
        for (const n of entry.supersededTurns) {
          if (typeof n === 'number' && Number.isFinite(n)) {
            collected.add(Math.trunc(n))
          }
        }
      }
    }

    // Sequence-range fallback when backend version entries omit explicit `turn`.
    const allNodes = options.chatSnapshot?.nodes?.values?.()
    if (Array.isArray(allNodes) && allNodes.length > 0) {
      for (const entry of options.versions) {
        if (typeof entry.turn === 'number') continue
        if (typeof entry.startSeq !== 'number' || typeof entry.endSeq !== 'number') continue
        for (const node of allNodes) {
          if (
            typeof node.anchorSeq === 'number' &&
            node.anchorSeq >= entry.startSeq &&
            node.anchorSeq <= entry.endSeq
          ) {
            const nodeTurn = node.data?.turn ?? node.location?.turn
            if (typeof nodeTurn === 'number' && Number.isFinite(nodeTurn)) {
              collected.add(Math.trunc(nodeTurn))
            }
          }
        }
      }
    }
  }

  if (typeof latestTurn === 'number') {
    collected.delete(latestTurn)
  }

  return [...collected].sort((a, b) => a - b)
}

const SUPERSEDED_STAMP_REFCOUNTS = new WeakMap<Element, number>()

function retainSupersededStamp(el: Element, stamped: Set<Element>): void {
  if (stamped.has(el)) {
    if (el.getAttribute(SUPERSEDED_TURN_DOM_ATTR) !== 'true') {
      el.setAttribute(SUPERSEDED_TURN_DOM_ATTR, 'true')
    }
    return
  }
  const prevCount = SUPERSEDED_STAMP_REFCOUNTS.get(el) ?? 0
  SUPERSEDED_STAMP_REFCOUNTS.set(el, prevCount + 1)
  stamped.add(el)
  if (el.getAttribute(SUPERSEDED_TURN_DOM_ATTR) !== 'true') {
    el.setAttribute(SUPERSEDED_TURN_DOM_ATTR, 'true')
  }
}

function releaseSupersededStamp(el: Element, stamped: Set<Element>): void {
  if (!stamped.delete(el)) return
  const nextCount = (SUPERSEDED_STAMP_REFCOUNTS.get(el) ?? 1) - 1
  if (nextCount <= 0) {
    SUPERSEDED_STAMP_REFCOUNTS.delete(el)
    el.removeAttribute(SUPERSEDED_TURN_DOM_ATTR)
  } else {
    SUPERSEDED_STAMP_REFCOUNTS.set(el, nextCount)
  }
}

/**
 * Stamps `data-apsis-superseded-turn="true"` onto superseded assistant-step /
 * turn-process / turn-tail flow rows inside `flowRoot` with per-element refcounting,
 * removing stale marks from any element no longer in `supersededTurns`.
 */
export function syncSupersededTurnDomAttributes(
  flowRoot: ParentNode | null | undefined,
  supersededTurns: readonly number[],
  stamped: Set<Element>,
): number {
  const nextTargets = new Set<Element>()

  if (flowRoot && typeof flowRoot.querySelectorAll === 'function' && supersededTurns.length > 0) {
    const selectors: string[] = []
    for (const turn of supersededTurns) {
      if (!Number.isFinite(turn)) continue
      const n = String(Math.trunc(turn))
      for (const kind of SUPERSEDED_FLOW_KINDS) {
        selectors.push(`[data-chat-flow-kind="${kind}"][data-chat-turn="${n}"]`)
      }
    }
    if (selectors.length > 0) {
      for (const el of Array.from(flowRoot.querySelectorAll(selectors.join(', ')))) {
        nextTargets.add(el)
      }
    }
  }

  for (const prevEl of [...stamped]) {
    if (!nextTargets.has(prevEl)) {
      releaseSupersededStamp(prevEl, stamped)
    }
  }

  for (const targetEl of nextTargets) {
    retainSupersededStamp(targetEl, stamped)
  }

  return stamped.size
}

/**
 * Removes 100% of stamped `data-apsis-superseded-turn` attributes tracked in `stamped`
 * (releasing per-element refcounts cleanly).
 */
export function clearSupersededTurnDomAttributes(stamped: Set<Element>): void {
  for (const el of [...stamped]) {
    releaseSupersededStamp(el, stamped)
  }
  stamped.clear()
}

/**
 * Detects backend HTTP 409 / `APSIS_REGENERATE_TOOL_TURN_FORBIDDEN` errors.
 */
export function isRegenerateToolTurnForbiddenError(err: unknown): boolean {
  if (err === null || err === undefined) return false
  if (typeof err === 'string') {
    return err.includes(REGENERATE_TOOL_TURN_FORBIDDEN_CODE)
  }
  if (typeof err !== 'object') return false
  const rec = err as Record<string, unknown>
  if (rec.code === REGENERATE_TOOL_TURN_FORBIDDEN_CODE) return true
  const message =
    typeof rec.message === 'string'
      ? rec.message
      : typeof rec.error === 'string'
        ? rec.error
        : ''
  if (message.includes(REGENERATE_TOOL_TURN_FORBIDDEN_CODE)) return true
  if ((rec.status === 409 || rec.statusCode === 409) && /\btool\b/i.test(message)) {
    return true
  }
  if (rec.cause && rec.cause !== err) {
    return isRegenerateToolTurnForbiddenError(rec.cause)
  }
  return false
}

function formatToolTurnForbiddenNotice(t: ShellTranslate): string {
  return t('chat.message.regenerateToolTurnDisabled')
}

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect

const REGENERATE_ICON_PATH = (
  <>
    <path d="M13 8a5 5 0 1 1-1.3-3.36" />
    <path d="M13 2.75v2.75h-2.75" />
  </>
)

// ---------------------------------------------------------------------------
// Pure component: ApsisRegenerateAction
// ---------------------------------------------------------------------------

export interface ApsisRegenerateActionProps {
  /** Only renders when this assistant reply is the last turn in the conversation. */
  readonly isLastTurn: boolean
  /** True when this slot instance itself sits on a superseded turn (keeps H5 DOM hiding active while the replacement turn streams). */
  readonly isSupersededTurn?: boolean
  /** Hides trigger while streaming (unless an active regenerate request is settling). */
  readonly running?: boolean
  /** True when the last turn invoked tools (H7: renders muted `aria-disabled` button with explanatory tooltip). */
  readonly hasTools?: boolean
  /** Superseded DSH turn numbers whose old flow rows should receive `data-apsis-superseded-turn="true"` (H5). */
  readonly supersededTurns?: readonly number[]
  /** Optional explicit chat flow root for H5 superseded turn DOM marking (auto-discovered from DOM when omitted). */
  readonly flowContainer?: ParentNode | null
  readonly previousVersions?: readonly ApsisTurnVersionEntryExtended[]
  readonly onRegenerate?: () => Promise<
    | (ApsisRegenerateLastTurnResultLike & { readonly supersededTurns?: readonly number[] })
    | void
  > | void
  readonly onPreviewVersionChange?: (version: ApsisTurnVersionEntryExtended | null) => void
  readonly t?: ShellTranslate
  readonly className?: string
}

/**
 * Last-turn-only Regenerate action with subtle `< 1/2 >` read-only version pager.
 *
 * - H5: Stamps `data-apsis-superseded-turn="true"` onto replaced assistant/process/tail
 *   chat rows so old replies never duplicate alongside the latest reply, and removes 100%
 *   of stamped attributes on unmount/cleanup.
 * - H7: Renders the regenerate button muted with `aria-disabled="true"` and an explanatory
 *   hover/focus capsule tooltip when `hasTools` is true (preserving `< 1/2 >` if archived
 *   versions exist), and renders a neutral bilingual notice on 409
 *   `APSIS_REGENERATE_TOOL_TURN_FORBIDDEN`.
 */
export function ApsisRegenerateAction({
  isLastTurn,
  isSupersededTurn = false,
  running = false,
  hasTools = false,
  supersededTurns: externalSupersededTurns = [],
  flowContainer,
  previousVersions: externalVersions = [],
  onRegenerate,
  onPreviewVersionChange,
  t: providedT,
  className,
}: ApsisRegenerateActionProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const touchPointerRef = useRef(false)
  const mountedRef = useRef(true)

  const [regenerating, setRegenerating] = useState(false)
  const [errorState, setErrorState] = useState<{
    readonly message: string
    readonly code?: string
  } | null>(null)
  const [localVersions, setLocalVersions] = useState<
    readonly ApsisTurnVersionEntryExtended[] | null
  >(null)
  const [localSupersededTurns, setLocalSupersededTurns] = useState<readonly number[]>([])
  // `previewIndex`: null = latest live reply (`totalVersions - 1`), otherwise 0-based index into `versions`
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)
  const [previewHostEl, setPreviewHostEl] = useState<HTMLDivElement | null>(null)
  const [tooltipPos, setTooltipPos] = useState<{
    readonly left: number
    readonly top: number
    readonly side: 'bottom' | 'top'
  } | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const allVersions = localVersions ?? externalVersions
  const versions = useMemo(
    () => allVersions.filter(isDisplayableAssistantVersion),
    [allVersions],
  )
  const totalVersions = versions.length + 1
  const latestIndex = totalVersions - 1

  const effectiveSupersededTurns = useMemo(
    () =>
      collectUniqueTurnNumbers([
        ...externalSupersededTurns,
        ...localSupersededTurns,
        ...collectVersionSupersededTurns(allVersions),
      ]),
    [externalSupersededTurns, localSupersededTurns, allVersions],
  )
  const supersededKey = effectiveSupersededTurns.join(',')

  // H5: Mark superseded assistant/process/tail rows inside the chat flow and clean up 100% on unmount.
  useEffect(() => {
    if ((!isLastTurn && !isSupersededTurn) || effectiveSupersededTurns.length === 0) return
    const flowRoot: ParentNode | null =
      flowContainer ??
      rootRef.current?.closest(CHAT_FLOW_CONTAINER_SELECTOR) ??
      (typeof document !== 'undefined' ? document : null)
    if (!flowRoot) return

    const stamped = new Set<Element>()
    const sync = (): void => {
      syncSupersededTurnDomAttributes(flowRoot, effectiveSupersededTurns, stamped)
    }
    sync()

    let observer: MutationObserver | null = null
    if (
      typeof MutationObserver !== 'undefined' &&
      (flowRoot as { readonly nodeType?: number }).nodeType === 1
    ) {
      observer = new MutationObserver(() => {
        sync()
      })
      observer.observe(flowRoot as unknown as Node, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['data-chat-turn', 'data-chat-flow-kind'],
      })
    }

    return () => {
      observer?.disconnect()
      clearSupersededTurnDomAttributes(stamped)
    }
  }, [isLastTurn, isSupersededTurn, flowContainer, supersededKey, effectiveSupersededTurns])

  // Keep previewIndex in bounds when versions list changes.
  const effectiveIndex =
    previewIndex === null
      ? latestIndex
      : Math.max(0, Math.min(latestIndex, previewIndex))

  const previewedVersion =
    effectiveIndex < versions.length ? (versions[effectiveIndex] ?? null) : null
  const hasPreview = previewedVersion !== null
  const isToolBlocked = hasTools
  const isNativeDisabled = !isToolBlocked && (regenerating || running || !onRegenerate)
  const canShowTooltip = !running && !regenerating && (isToolBlocked || Boolean(onRegenerate))

  useEffect(() => {
    onPreviewVersionChange?.(previewedVersion)
  }, [previewedVersion, onPreviewVersionChange])

  // W-03: Portal preview card out of fixed-height `.actions` row into ancestor `[data-turn-tail]`
  // flex column before paint (`useLayoutEffect`) so there is zero 1-frame inline flash or prose collision.
  useIsomorphicLayoutEffect(() => {
    if (!hasPreview || !isLastTurn || (running && !regenerating) || typeof document === 'undefined') {
      setPreviewHostEl(null)
      return
    }
    const turnTail = rootRef.current?.closest('[data-turn-tail]')
    if (!turnTail) {
      setPreviewHostEl(null)
      return
    }
    const hostEl = document.createElement('div')
    hostEl.setAttribute('data-apsis-version-preview-host', 'true')
    hostEl.className = styles.previewHost ?? ''
    turnTail.appendChild(hostEl)
    setPreviewHostEl(hostEl)
    return () => {
      setPreviewHostEl(null)
      hostEl.remove()
    }
  }, [hasPreview, isLastTurn, running, regenerating])

  useEffect(() => {
    if (!canShowTooltip) {
      setTooltipPos(null)
    }
  }, [canShowTooltip])

  const showTooltip = useCallback(() => {
    if (!canShowTooltip) return
    const rect = btnRef.current?.getBoundingClientRect()
    const vw = typeof window !== 'undefined' && typeof window.innerWidth === 'number' ? window.innerWidth : 0
    const vh = typeof window !== 'undefined' && typeof window.innerHeight === 'number' ? window.innerHeight : 0
    const rawLeft = rect ? rect.left + rect.width / 2 : 0
    const left = vw > 96 && rawLeft > 0 ? Math.max(48, Math.min(vw - 48, rawLeft)) : rawLeft
    const shouldFlipTop = Boolean(rect && vh > 0 && rect.bottom + 48 > vh && rect.top >= 44)
    const side: 'bottom' | 'top' = shouldFlipTop ? 'top' : 'bottom'
    const top = shouldFlipTop
      ? Math.max(8, (rect?.top ?? 0) - 8)
      : (rect?.bottom ?? 0) + 8
    setTooltipPos({ left, top, side })
  }, [canShowTooltip])

  const hideTooltip = useCallback(() => {
    setTooltipPos(null)
  }, [])

  // Dismiss fixed tooltip immediately on viewport/container scroll or window resize so it never floats detached.
  useEffect(() => {
    if (!tooltipPos || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return
    }
    window.addEventListener('scroll', hideTooltip, true)
    window.addEventListener('resize', hideTooltip)
    return () => {
      window.removeEventListener('scroll', hideTooltip, true)
      window.removeEventListener('resize', hideTooltip)
    }
  }, [tooltipPos, hideTooltip])

  // Sync externalVersions updates cleanly when newer versions arrive from backend.
  useEffect(() => {
    if (externalVersions.length > 0 && localVersions && externalVersions.length >= localVersions.length) {
      setLocalVersions(null)
    }
  }, [externalVersions, localVersions])

  const handleRegenerate = useCallback(async () => {
    if (!onRegenerate || regenerating || running || hasTools) return
    setErrorState(null)
    setRegenerating(true)
    setPreviewIndex(null)
    try {
      const result = await onRegenerate()
      if (mountedRef.current && result) {
        if (Array.isArray(result.previousVersions)) {
          setLocalVersions(result.previousVersions as readonly ApsisTurnVersionEntryExtended[])
          setPreviewIndex(null)
        }
        if (Array.isArray(result.supersededTurns)) {
          setLocalSupersededTurns(collectUniqueTurnNumbers(result.supersededTurns))
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        if (isRegenerateToolTurnForbiddenError(err)) {
          setErrorState({
            code: REGENERATE_TOOL_TURN_FORBIDDEN_CODE,
            message: formatToolTurnForbiddenNotice(t),
          })
        } else {
          setErrorState({
            message:
              err instanceof Error && err.message.trim().length > 0
                ? err.message
                : t('chat.message.regenerateFailed'),
          })
        }
      }
    } finally {
      if (mountedRef.current) {
        setRegenerating(false)
      }
    }
  }, [onRegenerate, regenerating, running, hasTools, t])

  const handlePrev = useCallback(() => {
    setPreviewIndex(prev => {
      const cur = prev === null ? latestIndex : prev
      return Math.max(0, cur - 1)
    })
  }, [latestIndex])

  const handleNext = useCallback(() => {
    setPreviewIndex(prev => {
      const cur = prev === null ? latestIndex : prev
      const next = Math.min(latestIndex, cur + 1)
      return next >= latestIndex ? null : next
    })
  }, [latestIndex])

  if (!isLastTurn) return null
  if (running && !regenerating) return null

  const showRegenerateButton = true
  const showPager = totalVersions > 1

  const rootClass = className ? `${styles.root} ${className}` : styles.root
  const currentHuman = effectiveIndex + 1
  const versionLabel = t('chat.message.versionLabel', {
    current: currentHuman,
    total: totalVersions,
  })
  const regenLabel = isToolBlocked
    ? t('chat.message.regenerateToolTurnDisabled')
    : regenerating
      ? t('chat.message.regenerating')
      : t('chat.message.regenerate')

  const resolveThemeAttr = (): string | undefined => {
    if (!rootRef.current || typeof rootRef.current.closest !== 'function') return undefined
    return (
      rootRef.current
        .closest<HTMLElement>('[data-apsis-theme]')
        ?.getAttribute('data-apsis-theme') ?? undefined
    )
  }

  const tooltipNode =
    tooltipPos && showRegenerateButton && canShowTooltip ? (
      <span
        role="tooltip"
        className={styles.regenTooltip}
        data-apsis-regenerate-tooltip="true"
        data-side={tooltipPos.side}
        data-apsis-theme={resolveThemeAttr()}
        style={{ left: tooltipPos.left, top: tooltipPos.top }}
      >
        {regenLabel}
      </span>
    ) : null

  const hasTurnTailAncestor = Boolean(rootRef.current?.closest?.('[data-turn-tail]'))

  const previewCardNode = previewedVersion ? (
    <div
      className={styles.previewCard}
      role="region"
      aria-label={t('chat.message.versionArchivedBadge')}
      data-apsis-version-preview="true"
      data-preview-version={previewedVersion.version}
    >
      <div className={styles.previewHeader}>
        <span className={styles.previewBadge}>
          <span>{t('chat.message.versionArchivedBadge')}</span>
          <span>·</span>
          <span>{versionLabel}</span>
        </span>
        <button
          type="button"
          className={styles.previewCloseBtn}
          data-apsis-version-return-latest="true"
          onClick={() => setPreviewIndex(null)}
        >
          {t('chat.error.dismiss')}
        </button>
      </div>
      <p className={styles.previewBody}>{previewedVersion.assistantText}</p>
    </div>
  ) : null

  return (
    <span
      ref={rootRef}
      className={rootClass}
      data-apsis-regenerate-action="true"
      data-tool-turn-blocked={hasTools ? 'true' : undefined}
    >
      {showRegenerateButton ? (
        <button
          ref={btnRef}
          type="button"
          className={
            isToolBlocked ? `${styles.regenBtn} ${styles.regenBtnToolBlocked}` : styles.regenBtn
          }
          data-apsis-regenerate-btn="true"
          data-disabled-reason={isToolBlocked ? 'tools' : undefined}
          aria-label={regenLabel}
          aria-disabled={isToolBlocked ? 'true' : undefined}
          aria-busy={regenerating}
          disabled={isNativeDisabled}
          onPointerDown={event => {
            touchPointerRef.current = event.pointerType === 'touch'
          }}
          onPointerEnter={event => {
            touchPointerRef.current = event.pointerType === 'touch'
            if (!touchPointerRef.current) showTooltip()
          }}
          onPointerLeave={hideTooltip}
          onMouseEnter={() => {
            if (!touchPointerRef.current) showTooltip()
          }}
          onMouseLeave={hideTooltip}
          onKeyDown={() => {
            touchPointerRef.current = false
          }}
          onFocus={() => {
            if (!touchPointerRef.current) showTooltip()
          }}
          onBlur={() => {
            touchPointerRef.current = false
            hideTooltip()
          }}
          onClick={event => {
            if (isToolBlocked) {
              event.preventDefault()
              return
            }
            hideTooltip()
            void handleRegenerate()
          }}
        >
          <svg
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={
              regenerating ? `${styles.regenIcon} ${styles.regenIconSpin}` : styles.regenIcon
            }
            aria-hidden="true"
          >
            {REGENERATE_ICON_PATH}
          </svg>
        </button>
      ) : null}

      {showPager ? (
        <span
          className={styles.pager}
          data-apsis-version-pager="true"
          data-current-version={currentHuman}
          data-total-versions={totalVersions}
        >
          <button
            type="button"
            className={styles.pagerBtn}
            data-apsis-version-prev="true"
            aria-label={t('chat.message.versionPrev')}
            disabled={effectiveIndex <= 0 || regenerating}
            onClick={handlePrev}
          >
            ‹
          </button>
          <span className={styles.pagerLabel} aria-label={versionLabel}>
            {`${currentHuman}/${totalVersions}`}
          </span>
          <button
            type="button"
            className={styles.pagerBtn}
            data-apsis-version-next="true"
            aria-label={t('chat.message.versionNext')}
            disabled={effectiveIndex >= latestIndex || regenerating}
            onClick={handleNext}
          >
            ›
          </button>
        </span>
      ) : null}

      {errorState ? (
        <span
          className={styles.errorBadge}
          role="alert"
          data-apsis-regenerate-error="true"
          data-error-code={errorState.code}
        >
          {errorState.message}
        </span>
      ) : null}

      {tooltipNode &&
        (typeof document !== 'undefined' && document.body
          ? createPortal(tooltipNode, document.body)
          : tooltipNode)}

      {previewCardNode &&
        (previewHostEl
          ? createPortal(previewCardNode, previewHostEl)
          : !hasTurnTailAncestor
            ? previewCardNode
            : null)}
    </span>
  )
}

// ---------------------------------------------------------------------------
// DSH `conversation.chat.assistant-actions` (`list`, `scope: 'session'`) adapter
// ---------------------------------------------------------------------------

export interface RegenerateActionSlotRuntimeProps {
  readonly messageId?: string
  readonly sessionId?: string
  readonly useChat?: <R>(selector: (snapshot: RegenerateChatSnapshotLike) => R) => R
  readonly useSession?: <R>(
    selector: (snapshot: { readonly running?: boolean } | undefined) => R,
  ) => R
  readonly useProjection?: <R = unknown>(key: string, selector?: (value: unknown) => R) => R
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface RegenerateActionSlotFactoryDeps {
  readonly getClients: () => ApsisClientsBundle
  readonly resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate
}

function resolveMessageTurnNumber(
  snapshot: RegenerateChatSnapshotLike | null | undefined,
  messageId: string | undefined,
): number | undefined {
  if (!snapshot || !messageId) return undefined
  const turnOrder = snapshot.timeline?.turnOrder
  if (Array.isArray(turnOrder) && typeof snapshot.locations?.getTurn === 'function') {
    for (let i = turnOrder.length - 1; i >= 0; i -= 1) {
      const turn = turnOrder[i]
      if (typeof turn !== 'number' || !Number.isFinite(turn)) continue
      const nodes = getNodesForTurn(snapshot, turn)
      for (const node of nodes) {
        const closingId = node.data?.closing?.finalNode?.messageId
        const directId = node.data?.messageId ?? node.data?.finalNode?.messageId
        if (closingId === messageId || directId === messageId) {
          return Math.trunc(turn)
        }
      }
    }
  }
  const allNodes = snapshot.nodes?.values?.()
  if (Array.isArray(allNodes)) {
    for (const node of allNodes) {
      const closingId = node.data?.closing?.finalNode?.messageId
      const directId = node.data?.messageId ?? node.data?.finalNode?.messageId
      if (closingId === messageId || directId === messageId) {
        const nodeTurn = node.data?.turn ?? node.location?.turn
        if (typeof nodeTurn === 'number' && Number.isFinite(nodeTurn)) {
          return Math.trunc(nodeTurn)
        }
      }
    }
  }
  return undefined
}

export function createApsisRegenerateActionSlot(
  deps: RegenerateActionSlotFactoryDeps,
): (props: RegenerateActionSlotRuntimeProps) => ReactNode {
  function ApsisRegenerateActionSlotInner(props: RegenerateActionSlotRuntimeProps): ReactNode {
    const t = deps.resolveT(props.t)
    const sessionId = props.sessionId
    const messageId = props.messageId

    const running =
      typeof props.useSession === 'function' ? Boolean(props.useSession(s => s?.running)) : false

    const chatSnapshot =
      typeof props.useChat === 'function' ? props.useChat(snapshot => snapshot) : undefined

    const isLastTurn = useMemo(
      () => isMessageInLastTurn(chatSnapshot, messageId),
      [chatSnapshot, messageId],
    )
    const chatHasTools = useMemo(
      () => (isLastTurn ? hasToolStepsInLastTurn(chatSnapshot) : false),
      [chatSnapshot, isLastTurn],
    )

    const projectedRaw =
      typeof props.useProjection === 'function'
        ? props.useProjection<unknown>(TURN_VERSIONS_PROJECTION_KEY, v => v)
        : undefined
    const projectedMeta = useMemo(
      () => normalizeTurnVersionsPayload(projectedRaw),
      [projectedRaw],
    )

    const [rpcMeta, setRpcMeta] = useState<NormalizedTurnVersionsPayload>(() => ({
      versions: [],
      supersededTurns: [],
      lastTurnHasTools: false,
    }))

    useEffect(() => {
      setRpcMeta({ versions: [], supersededTurns: [], lastTurnHasTools: false })
      if (!isLastTurn || !sessionId || running) return
      const client = deps.getClients().agentProfile
      if (typeof client?.listTurnVersions !== 'function') return
      let cancelled = false
      void client
        .listTurnVersions(sessionId)
        .then(raw => {
          if (!cancelled) {
            setRpcMeta(normalizeTurnVersionsPayload(raw))
          }
        })
        .catch(() => {
          // Ignore optional version-list fetch failures.
        })
      return () => {
        cancelled = true
      }
    }, [isLastTurn, sessionId, messageId, running])

    const mergedVersions =
      rpcMeta.versions.length >= projectedMeta.versions.length
        ? rpcMeta.versions
        : projectedMeta.versions

    const latestTurn = getLastTurnNumber(chatSnapshot)
    const supersededTurns = useMemo(
      () =>
        resolveSupersededTurnNumbers({
          supersededTurns: [
            ...projectedMeta.supersededTurns,
            ...rpcMeta.supersededTurns,
          ],
          versions: mergedVersions,
          chatSnapshot,
          latestTurn,
        }),
      [projectedMeta.supersededTurns, rpcMeta.supersededTurns, mergedVersions, chatSnapshot, latestTurn],
    )

    const ownTurn = useMemo(
      () => resolveMessageTurnNumber(chatSnapshot, messageId),
      [chatSnapshot, messageId],
    )
    const isSupersededTurn =
      typeof ownTurn === 'number' && supersededTurns.includes(ownTurn)

    const lastTurnHasTools =
      projectedMeta.lastTurnHasTools || rpcMeta.lastTurnHasTools || chatHasTools

    const handleRegenerate = useCallback(async () => {
      if (!sessionId) return
      const client = deps.getClients().agentProfile
      if (typeof client?.regenerateLastTurn !== 'function') {
        throw new Error(t('chat.message.regenerateFailed'))
      }
      const result = await client.regenerateLastTurn(sessionId)
      if (result) {
        const normalized = normalizeTurnVersionsPayload(result)
        setRpcMeta(prev => ({
          versions: normalized.versions.length > 0 ? normalized.versions : prev.versions,
          supersededTurns: collectUniqueTurnNumbers([
            ...prev.supersededTurns,
            ...normalized.supersededTurns,
          ]),
          lastTurnHasTools: normalized.lastTurnHasTools,
        }))
      }
      return result
    }, [sessionId, t])

    const hasClient = Boolean(deps.getClients().agentProfile?.regenerateLastTurn)

    return (
      <ApsisRegenerateAction
        key={`${sessionId ?? ''}:${messageId ?? ''}`}
        isLastTurn={isLastTurn}
        isSupersededTurn={isSupersededTurn}
        running={running}
        hasTools={lastTurnHasTools}
        supersededTurns={supersededTurns}
        previousVersions={mergedVersions}
        onRegenerate={sessionId && hasClient ? handleRegenerate : undefined}
        t={t}
      />
    )
  }

  return function ApsisRegenerateActionSlot(props: RegenerateActionSlotRuntimeProps): ReactNode {
    const hookKey = `${Number(Boolean(props.sessionId))}:${Number(typeof props.useChat === 'function')}:${Number(typeof props.useSession === 'function')}:${Number(typeof props.useProjection === 'function')}`
    return <ApsisRegenerateActionSlotInner key={hookKey} {...props} />
  }
}
