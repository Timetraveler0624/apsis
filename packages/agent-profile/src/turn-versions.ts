import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import {
  isReplacementSurfaceEvent,
  isSurfaceEvent,
  pluginRecordOf,
  type SessionEvent,
  type SessionHeader,
  type SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import type { TurnVersionRecord, TurnVersionsProjectionValue } from './types.js'

export const REGENERATE_SENTINEL_SOURCE_KIND = 'apsis:regenerate-sentinel' as const
export const TURN_VERSIONS_PROJECTION_KEY = 'plugin:apsis-agent-profile/turn-versions' as const

const NON_ORDINARY_USER_SOURCE_KINDS = new Set<string>([
  'compact-checkpoint',
  'apsis:memory-recall',
  'runtime-context',
  'tool-registry',
  'apsis:task-handoff',
  'apsis:trigger-wake',
  'apsis:trigger-stateless-anchor',
  'apsis:btw-context',
  'apsis:btw-promoted',
  REGENERATE_SENTINEL_SOURCE_KIND,
  'skill-catalog',
  'retry',
])

const NON_SURFACE_TOOL_EVENT_TYPES = new Set<string>([
  'tool/call',
  'tool/ptc-dispatch',
  'tool/ptc-dispatch-start',
])

export function isRegenerateSentinelMessage(message: UserMessage | undefined): boolean {
  return Boolean(
    message &&
      (message.source as { kind?: string } | undefined)?.kind === REGENERATE_SENTINEL_SOURCE_KIND,
  )
}

export function hasNonEmptyUserContent(content: readonly ContentBlock[] | undefined): boolean {
  if (!Array.isArray(content) || content.length === 0) return false
  return content.some(block => {
    if (!block || typeof block !== 'object') return false
    if (block.type === 'text') {
      return typeof block.text === 'string' && block.text.trim().length > 0
    }
    return true
  })
}

/**
 * Identifies an authentic human-authored ordinary `user/message` surface event (`M3`):
 * strictly requires `source.kind === 'user'` and non-empty content, skipping host `retry`
 * markers and internal context injections (`compact-checkpoint`, `apsis:memory-recall`,
 * `runtime-context`, `tool-registry`, `apsis:task-handoff`, `apsis:regenerate-sentinel`, `skill-catalog`).
 */
export function isOrdinaryUserSurfaceEvent(
  event: SessionEvent | undefined,
): event is SessionEvent<'user/message'> {
  if (!event || event.type !== 'user/message') return false
  const data = event.data as
    | { source?: { kind?: string }; content?: readonly ContentBlock[] }
    | undefined
  const kind = data?.source?.kind
  if (kind !== 'user' || NON_ORDINARY_USER_SOURCE_KINDS.has(kind)) return false
  return hasNonEmptyUserContent(data?.content)
}

/**
 * Returns true if the event represents a tool invocation or tool execution result (`H7`).
 * Pure text and thinking/reasoning assistant responses return false.
 */
export function isToolEventOrMessage(event: SessionEvent | undefined): boolean {
  if (!event) return false
  if (
    event.type === 'tool/result' ||
    NON_SURFACE_TOOL_EVENT_TYPES.has(event.type)
  ) {
    return true
  }
  if (event.type === 'assistant/message') {
    const content = (
      event.data as { message?: { content?: readonly ContentBlock[] } } | undefined
    )?.message?.content
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        const blockType = (block as { type?: unknown }).type
        if (
          blockType === 'tool-call' ||
          blockType === 'tool_call' ||
          blockType === 'tool-use'
        ) {
          return true
        }
      }
    }
  }
  return false
}

export function extractAssistantTextFromEvents(events: readonly SessionEvent[]): string {
  const segments: string[] = []
  for (const ev of events) {
    if (ev.type !== 'assistant/message') continue
    const content = (
      ev.data as { message?: { content?: readonly ContentBlock[] } } | undefined
    )?.message?.content
    if (!Array.isArray(content)) continue
    const parts: string[] = []
    for (const block of content) {
      if (
        block &&
        typeof block === 'object' &&
        block.type === 'text' &&
        typeof block.text === 'string'
      ) {
        const text = block.text.trim()
        if (text) parts.push(text)
      }
    }
    if (parts.length > 0) {
      segments.push(parts.join('\n'))
    }
  }
  return segments.join('\n\n')
}

interface FoldNodeMeta {
  readonly kind: 'user' | 'assistant' | 'tool' | 'other'
  readonly turn: number
  readonly hasTools?: boolean
  readonly replacedStartSeq?: number
}

export interface TurnVersionsFoldState {
  readonly currentTurn: number
  readonly surfaceNodes: readonly number[]
  readonly nodeMeta: Readonly<Record<string, FoldNodeMeta>>
  readonly allRecords: readonly TurnVersionRecord[]
  readonly supersededTurns: readonly number[]
  readonly tailNonSurfaceTools: boolean
  readonly view: TurnVersionsProjectionValue
}

const EMPTY_VIEW: TurnVersionsProjectionValue = {
  versions: [],
  supersededTurns: [],
  lastTurnHasTools: false,
}

const INITIAL_FOLD_STATE: TurnVersionsFoldState = {
  currentTurn: 0,
  surfaceNodes: [],
  nodeMeta: {},
  allRecords: [],
  supersededTurns: [],
  tailNonSurfaceTools: false,
  view: EMPTY_VIEW,
}

function parseTurnVersionRecord(raw: unknown): TurnVersionRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const data = raw as Partial<TurnVersionRecord>
  if (
    typeof data.version !== 'number' ||
    !Number.isFinite(data.version) ||
    typeof data.replacedAt !== 'string' ||
    typeof data.startSeq !== 'number' ||
    !Number.isFinite(data.startSeq) ||
    typeof data.endSeq !== 'number' ||
    !Number.isFinite(data.endSeq) ||
    typeof data.assistantText !== 'string'
  ) {
    return null
  }
  const turn =
    typeof data.turn === 'number' && Number.isInteger(data.turn) && data.turn >= 1
      ? data.turn
      : undefined
  const supersededTurns = Array.isArray(data.supersededTurns)
    ? [
        ...new Set(
          data.supersededTurns.filter(
            (n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1,
          ),
        ),
      ].sort((a, b) => a - b)
    : undefined

  return {
    version: data.version,
    replacedAt: data.replacedAt,
    startSeq: data.startSeq,
    endSeq: data.endSeq,
    assistantText: data.assistantText,
    ...(turn !== undefined ? { turn } : {}),
    ...(supersededTurns && supersededTurns.length > 0 ? { supersededTurns } : {}),
  }
}

function sameNumberArray(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameVersionArray(
  a: readonly TurnVersionRecord[],
  b: readonly TurnVersionRecord[],
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!
    const y = b[i]!
    if (
      x.version !== y.version ||
      x.replacedAt !== y.replacedAt ||
      x.startSeq !== y.startSeq ||
      x.endSeq !== y.endSeq ||
      x.assistantText !== y.assistantText ||
      x.turn !== y.turn
    ) {
      return false
    }
    const xs = x.supersededTurns ?? []
    const ys = y.supersededTurns ?? []
    if (!sameNumberArray(xs, ys)) return false
  }
  return true
}

function deriveView(
  surfaceNodes: readonly number[],
  nodeMeta: Readonly<Record<string, FoldNodeMeta>>,
  allRecords: readonly TurnVersionRecord[],
  supersededTurns: readonly number[],
  tailNonSurfaceTools: boolean,
  previousView: TurnVersionsProjectionValue,
): TurnVersionsProjectionValue {
  let tailUserIdx = -1
  for (let i = surfaceNodes.length - 1; i >= 0; i -= 1) {
    const seq = surfaceNodes[i]!
    if (nodeMeta[String(seq)]?.kind === 'user') {
      tailUserIdx = i
      break
    }
  }

  let versions: TurnVersionRecord[] = []
  let lastTurnHasTools = false

  if (tailUserIdx !== -1) {
    const tailUserSeq = surfaceNodes[tailUserIdx]!
    // M2: Collect ONLY strict ancestor `startSeq`s actually shadowed by `tailUserSeq`'s replacement chain
    // (excluding `tailUserSeq` itself so an unreplaced/failed write can never appear as superseded history).
    const ancestorStartSeqs = new Set<number>()
    let curSeq: number | undefined = nodeMeta[String(tailUserSeq)]?.replacedStartSeq
    for (let depth = 0; curSeq !== undefined && depth < 128; depth += 1) {
      if (ancestorStartSeqs.has(curSeq)) break
      ancestorStartSeqs.add(curSeq)
      curSeq = nodeMeta[String(curSeq)]?.replacedStartSeq
    }

    if (ancestorStartSeqs.size > 0 && allRecords.length > 0) {
      versions = allRecords
        .filter(rec => ancestorStartSeqs.has(rec.startSeq))
        .sort((a, b) => a.version - b.version || a.startSeq - b.startSeq)
    }

    lastTurnHasTools = tailNonSurfaceTools
    if (!lastTurnHasTools) {
      for (let i = tailUserIdx + 1; i < surfaceNodes.length; i += 1) {
        if (nodeMeta[String(surfaceNodes[i]!)]?.hasTools) {
          lastTurnHasTools = true
          break
        }
      }
    }
  }

  if (
    previousView.lastTurnHasTools === lastTurnHasTools &&
    sameNumberArray(previousView.supersededTurns, supersededTurns) &&
    sameVersionArray(previousView.versions, versions)
  ) {
    return previousView
  }

  return {
    versions,
    supersededTurns: [...supersededTurns],
    lastTurnHasTools,
  }
}

function mergeSupersededTurns(
  existing: readonly number[],
  additions: readonly number[],
): readonly number[] {
  if (additions.length === 0) return existing
  const set = new Set<number>(existing)
  let changed = false
  for (const t of additions) {
    if (Number.isInteger(t) && t >= 1 && !set.has(t)) {
      set.add(t)
      changed = true
    }
  }
  if (!changed) return existing
  return [...set].sort((a, b) => a - b)
}

export function applyTurnVersionsFoldEvent(
  state: TurnVersionsFoldState,
  event: SessionEvent,
): TurnVersionsFoldState {
  const seq = Number(event.seq)

  if (event.type === 'turn/start') {
    const explicitTurn = Number((event.data as { turn?: unknown } | undefined)?.turn ?? 0)
    const nextTurn = explicitTurn >= 1 ? explicitTurn : state.currentTurn + 1
    if (nextTurn === state.currentTurn) return state
    return {
      ...state,
      currentTurn: nextTurn,
    }
  }

  if (NON_SURFACE_TOOL_EVENT_TYPES.has(event.type)) {
    if (state.tailNonSurfaceTools) return state
    const nextView = deriveView(
      state.surfaceNodes,
      state.nodeMeta,
      state.allRecords,
      state.supersededTurns,
      true,
      state.view,
    )
    return {
      ...state,
      tailNonSurfaceTools: true,
      view: nextView,
    }
  }

  const pluginRec = pluginRecordOf(event)
  if (pluginRec?.type === TURN_VERSIONS_PROJECTION_KEY) {
    const parsed = parseTurnVersionRecord(pluginRec.data)
    if (!parsed) return state
    const addedTurns: number[] = []
    if (parsed.turn !== undefined) addedTurns.push(parsed.turn)
    if (parsed.supersededTurns) addedTurns.push(...parsed.supersededTurns)
    const nextRecords = [...state.allRecords, parsed]
    const nextSuperseded = mergeSupersededTurns(state.supersededTurns, addedTurns)
    const nextView = deriveView(
      state.surfaceNodes,
      state.nodeMeta,
      nextRecords,
      nextSuperseded,
      state.tailNonSurfaceTools,
      state.view,
    )
    return {
      ...state,
      allRecords: nextRecords,
      supersededTurns: nextSuperseded,
      view: nextView,
    }
  }

  if (!isSurfaceEvent(event)) {
    return state
  }

  const nextNodes = [...state.surfaceNodes]
  let shadowedSeqs: number[] = []
  let replacedStartSeq: number | undefined

  if (isReplacementSurfaceEvent(event)) {
    const startSeq = Number(event.surfaceOp.startSeq)
    const endSeq = Number(event.surfaceOp.endSeq)
    const startIdx = nextNodes.indexOf(startSeq)
    const endIdx = nextNodes.indexOf(endSeq)
    if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
      shadowedSeqs = nextNodes.slice(startIdx, endIdx + 1)
      nextNodes.splice(startIdx, endIdx - startIdx + 1, seq)
    } else {
      nextNodes.push(seq)
    }
    replacedStartSeq = startSeq
  } else {
    nextNodes.push(seq)
  }

  let nodeKind: FoldNodeMeta['kind'] = 'other'
  let nodeTurn = state.currentTurn
  let hasTools = false
  let nextTailNonSurfaceTools = state.tailNonSurfaceTools

  if (event.type === 'user/message') {
    if (isOrdinaryUserSurfaceEvent(event)) {
      nodeKind = 'user'
      nextTailNonSurfaceTools = false
    }
  } else if (event.type === 'assistant/message') {
    nodeKind = 'assistant'
    const payloadTurn = Number((event.data as { turn?: unknown } | undefined)?.turn ?? 0)
    if (Number.isInteger(payloadTurn) && payloadTurn >= 1) {
      nodeTurn = payloadTurn
    }
    hasTools = isToolEventOrMessage(event)
  } else if (event.type === 'tool/result') {
    nodeKind = 'tool'
    hasTools = true
  }

  // Only treat user-initiated replacements (not compaction checkpoints) as superseding turns for H5!
  const newlySupersededTurns: number[] = []
  if (
    event.type === 'user/message' &&
    nodeKind === 'user' &&
    shadowedSeqs.length > 0
  ) {
    for (const sSeq of shadowedSeqs) {
      const meta = state.nodeMeta[String(sSeq)]
      if (meta?.kind === 'assistant' && meta.turn >= 1) {
        newlySupersededTurns.push(meta.turn)
      }
    }
  }

  const nextMeta: Record<string, FoldNodeMeta> = {
    ...state.nodeMeta,
    [String(seq)]: {
      kind: nodeKind,
      turn: nodeTurn,
      ...(hasTools ? { hasTools: true } : {}),
      ...(replacedStartSeq !== undefined ? { replacedStartSeq } : {}),
    },
  }
  const nextSuperseded = mergeSupersededTurns(state.supersededTurns, newlySupersededTurns)
  const nextView = deriveView(
    nextNodes,
    nextMeta,
    state.allRecords,
    nextSuperseded,
    nextTailNonSurfaceTools,
    state.view,
  )

  return {
    currentTurn: state.currentTurn,
    surfaceNodes: nextNodes,
    nodeMeta: nextMeta,
    allRecords: state.allRecords,
    supersededTurns: nextSuperseded,
    tailNonSurfaceTools: nextTailNonSurfaceTools,
    view: nextView,
  }
}

export function computeTurnVersionsSummaryFromEvents(
  events: readonly SessionEvent[],
): TurnVersionsProjectionValue {
  let state = INITIAL_FOLD_STATE
  for (const ev of events) {
    state = applyTurnVersionsFoldEvent(state, ev)
  }
  return state.view
}

function validateTurnVersionsView(value: unknown): TurnVersionsProjectionValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid turn-versions projection view')
  }
  const obj = value as Partial<TurnVersionsProjectionValue>
  if (
    !Array.isArray(obj.versions) ||
    !Array.isArray(obj.supersededTurns) ||
    typeof obj.lastTurnHasTools !== 'boolean'
  ) {
    throw new Error('Invalid turn-versions projection view fields')
  }
  return obj as TurnVersionsProjectionValue
}

function validateTurnVersionsFoldState(value: unknown): TurnVersionsFoldState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid turn-versions projection state')
  }
  const obj = value as Partial<TurnVersionsFoldState>
  if (
    typeof obj.currentTurn !== 'number' ||
    !Array.isArray(obj.surfaceNodes) ||
    !obj.nodeMeta ||
    typeof obj.nodeMeta !== 'object' ||
    !Array.isArray(obj.allRecords) ||
    !Array.isArray(obj.supersededTurns) ||
    typeof obj.tailNonSurfaceTools !== 'boolean'
  ) {
    throw new Error('Invalid turn-versions projection state fields')
  }
  validateTurnVersionsView(obj.view)
  return obj as TurnVersionsFoldState
}

/**
 * Pure DSH `SessionProjection` unit registered under `'plugin:apsis-agent-profile/turn-versions'`
 * (`summary: false`) so frontend slots reactively observe `versions`, `supersededTurns`, and `lastTurnHasTools`.
 */
export const turnVersionsProjectionDefinition = {
  key: TURN_VERSIONS_PROJECTION_KEY,
  stateVersion: 1,
  stateSchema: { parse: validateTurnVersionsFoldState },
  init: (_header: SessionHeader, _inheritedEventCount: SessionLogOffset): TurnVersionsFoldState =>
    INITIAL_FOLD_STATE,
  apply: applyTurnVersionsFoldEvent,
  wire: {
    viewSchema: { parse: validateTurnVersionsView },
    view: (state: TurnVersionsFoldState): TurnVersionsProjectionValue => state.view,
    summary: false,
  },
} as const
