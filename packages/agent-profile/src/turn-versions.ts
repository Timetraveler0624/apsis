import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import {
  isReplacementSurfaceEvent,
  isSurfaceEvent,
  type SessionEvent,
  type SessionHeader,
  type SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type {
  EditedPromptEntry,
  TurnVersionRecord,
  TurnVersionsProjectionValue,
} from './types.js'

export const REGENERATE_SENTINEL_SOURCE_KIND = 'apsis:regenerate-sentinel' as const
export const TURN_VERSIONS_PROJECTION_KEY = 'plugin:apsis-agent-profile/turn-versions' as const

/**
 * Pure read-only internal chat memory/history lookup tools with zero external or disk side effects.
 * Turns that invoke ONLY these tools remain eligible for Path-A in-place regeneration and prompt editing.
 * (`memory_remember` is intentionally excluded because `supersedesItemId` mutates existing memory files.)
 */
export const SAFE_READ_ONLY_TURN_TOOLS: ReadonlySet<string> = new Set<string>([
  'memory_search',
  'memory_read_origin',
  'session_history_lookup',
])

export function isSafeReadOnlyToolName(name: unknown): boolean {
  return typeof name === 'string' && SAFE_READ_ONLY_TURN_TOOLS.has(name.trim())
}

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
  'tool/code-dispatch',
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
 * Identifies an authentic local owner-authored ordinary `user/message` surface event (`M3` + `P2-09`):
 * strictly requires `source.kind === 'user'`, excludes Liveshare `share-viewer` principals, and
 * requires non-empty content, skipping host `retry` markers and internal context injections.
 */
export function isOrdinaryUserSurfaceEvent(
  event: SessionEvent | undefined,
): event is SessionEvent<'user/message'> {
  if (!event || event.type !== 'user/message') return false
  const data = event.data as
    | {
        source?: { kind?: unknown; principal?: { kind?: unknown } | null }
        content?: readonly ContentBlock[]
      }
    | undefined
  const kind = data?.source?.kind
  if (typeof kind !== 'string' || kind !== 'user' || NON_ORDINARY_USER_SOURCE_KINDS.has(kind)) {
    return false
  }
  const principal = data?.source?.principal
  if (principal && typeof principal === 'object' && principal.kind === 'share-viewer') {
    return false
  }
  return hasNonEmptyUserContent(data?.content)
}

export function extractUserPromptText(content: readonly ContentBlock[] | undefined): string {
  if (!Array.isArray(content) || content.length === 0) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('')
}

/**
 * Replaces text blocks in a user message while preserving all non-text blocks (images, files, etc.)
 * in their original relative placement.
 */
export function replaceUserContentText(
  content: readonly ContentBlock[] | undefined,
  nextText: string,
): ContentBlock[] {
  const nonText: ContentBlock[] = []
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text') continue
      nonText.push(structuredClone(block))
    }
  }
  const trimmed = nextText.trim()
  if (trimmed.length > 0) {
    return [...nonText, { type: 'text', text: trimmed }]
  }
  return nonText
}

function extractSafeToolCallIdsFromEvent(event: SessionEvent | undefined): readonly string[] {
  if (!event) return []
  const ids: string[] = []
  if (event.type === 'tool/call') {
    const data = event.data as { readonly name?: unknown; readonly callId?: unknown } | undefined
    if (isSafeReadOnlyToolName(data?.name) && typeof data?.callId === 'string' && data.callId.trim()) {
      ids.push(data.callId.trim())
    }
    return ids
  }
  if (event.type === 'assistant/message') {
    const content = (
      event.data as { message?: { content?: readonly ContentBlock[] } } | undefined
    )?.message?.content
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        const rec = block as {
          readonly type?: unknown
          readonly name?: unknown
          readonly id?: unknown
          readonly callId?: unknown
        }
        if (rec.type === 'tool-call' || rec.type === 'tool_call' || rec.type === 'tool-use') {
          const cid =
            typeof rec.callId === 'string'
              ? rec.callId.trim()
              : typeof rec.id === 'string'
                ? rec.id.trim()
                : ''
          if (isSafeReadOnlyToolName(rec.name) && cid) {
            ids.push(cid)
          }
        }
      }
    }
  }
  return ids
}

function extractUnsafeToolCallIdsFromEvent(event: SessionEvent | undefined): readonly string[] {
  if (!event) return []
  const ids: string[] = []
  if (event.type === 'tool/call') {
    const data = event.data as { readonly name?: unknown; readonly callId?: unknown } | undefined
    if (!isSafeReadOnlyToolName(data?.name) && typeof data?.callId === 'string' && data.callId.trim()) {
      ids.push(data.callId.trim())
    }
    return ids
  }
  if (event.type === 'assistant/message') {
    const content = (
      event.data as { message?: { content?: readonly ContentBlock[] } } | undefined
    )?.message?.content
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        const rec = block as {
          readonly type?: unknown
          readonly name?: unknown
          readonly id?: unknown
          readonly callId?: unknown
        }
        if (rec.type === 'tool-call' || rec.type === 'tool_call' || rec.type === 'tool-use') {
          const cid =
            typeof rec.callId === 'string'
              ? rec.callId.trim()
              : typeof rec.id === 'string'
                ? rec.id.trim()
                : ''
          if (!isSafeReadOnlyToolName(rec.name) && cid) {
            ids.push(cid)
          }
        }
      }
    }
  }
  return ids
}

export function collectSafeReadOnlyToolCallIds(events: readonly SessionEvent[]): Set<string> {
  const safe = new Set<string>()
  const unsafe = new Set<string>()
  for (const ev of events) {
    for (const id of extractUnsafeToolCallIdsFromEvent(ev)) {
      unsafe.add(id)
    }
    for (const id of extractSafeToolCallIdsFromEvent(ev)) {
      safe.add(id)
    }
  }
  // Fail closed on any callId collision between safe and unsafe tools (`P1-03`).
  for (const id of unsafe) {
    safe.delete(id)
  }
  return safe
}

/**
 * Returns true if the event represents a tool invocation or tool execution result with potential
 * external or disk-mutating side effects (`H7` + `UX-3` + `P1-03`). Pure read-only internal
 * memory/history lookup calls (`memory_search`, `memory_read_origin`, `session_history_lookup`)
 * return false when correlated cleanly by canonical DSH fields (`message.toolCallId`,
 * `message.source.callId`, `callId`); unknown/unattributed tools fail closed (`true`).
 */
export function isExternalSideEffectToolEvent(
  event: SessionEvent | undefined,
  safeCallIds?: ReadonlySet<string> | Readonly<Record<string, true>>,
): boolean {
  if (!event) return false
  const hasSafeCallId = (cid: unknown): boolean => {
    if (typeof cid !== 'string' || !cid.trim() || !safeCallIds) return false
    const clean = cid.trim()
    if (typeof (safeCallIds as ReadonlySet<string>).has === 'function') {
      return (safeCallIds as ReadonlySet<string>).has(clean)
    }
    return Boolean((safeCallIds as Readonly<Record<string, true>>)[clean])
  }

  const eventType: string = event.type
  if (
    eventType === 'tool/ptc-dispatch' ||
    eventType === 'tool/ptc-dispatch-start' ||
    eventType === 'tool/code-dispatch'
  ) {
    return true
  }

  if (event.type === 'tool/call') {
    const data = event.data as { readonly name?: unknown } | undefined
    return !isSafeReadOnlyToolName(data?.name)
  }

  if (event.type === 'tool/result') {
    const data = event.data as
      | {
          readonly name?: unknown
          readonly toolName?: unknown
          readonly callId?: unknown
          readonly toolCallId?: unknown
          readonly message?: {
            readonly name?: unknown
            readonly callId?: unknown
            readonly toolCallId?: unknown
            readonly source?: { readonly callId?: unknown }
          }
        }
      | undefined
    const explicitName = data?.message?.name ?? data?.toolName ?? data?.name
    if (explicitName !== undefined) {
      return !isSafeReadOnlyToolName(explicitName)
    }
    const cid =
      data?.message?.toolCallId ??
      data?.message?.source?.callId ??
      data?.message?.callId ??
      data?.toolCallId ??
      data?.callId
    if (hasSafeCallId(cid)) return false
    return true
  }

  if (event.type === 'assistant/message') {
    const content = (
      event.data as { message?: { content?: readonly ContentBlock[] } } | undefined
    )?.message?.content
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        const rec = block as { readonly type?: unknown; readonly name?: unknown }
        if (rec.type === 'tool-call' || rec.type === 'tool_call' || rec.type === 'tool-use') {
          if (!isSafeReadOnlyToolName(rec.name)) {
            return true
          }
        }
      }
    }
  }
  return false
}

/**
 * Returns true if the event represents a side-effectful tool invocation or tool execution result (`H7`).
 * Pure text, reasoning, and whitelisted read-only memory/history lookup calls return false.
 */
export function isToolEventOrMessage(
  event: SessionEvent | undefined,
  safeCallIds?: ReadonlySet<string> | Readonly<Record<string, true>>,
): boolean {
  return isExternalSideEffectToolEvent(event, safeCallIds)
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
  readonly rootUserSeq?: number
  readonly rootUserMessageId?: string
  readonly promptText?: string
  readonly originalPromptText?: string
  readonly editedAt?: string
}

export interface TurnVersionsFoldState {
  readonly currentTurn: number
  readonly turnOpen: boolean
  readonly turnHasOutput: boolean
  readonly surfaceNodes: readonly number[]
  readonly nodeMeta: Readonly<Record<string, FoldNodeMeta>>
  readonly safeCallIds: Readonly<Record<string, true>>
  readonly unsafeCallIds: Readonly<Record<string, true>>
  readonly durableEditedPrompts: Readonly<Record<string, EditedPromptEntry>>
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
  turnOpen: false,
  turnHasOutput: false,
  surfaceNodes: [],
  nodeMeta: {},
  safeCallIds: {},
  unsafeCallIds: {},
  durableEditedPrompts: {},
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
  const editedPrompt = data.editedPrompt === true ? true : undefined
  const promptText = typeof data.promptText === 'string' ? data.promptText : undefined
  const previousPromptText =
    typeof data.previousPromptText === 'string' ? data.previousPromptText : undefined
  const rootUserSeq =
    typeof data.rootUserSeq === 'number' && Number.isFinite(data.rootUserSeq)
      ? Math.trunc(data.rootUserSeq)
      : undefined
  const rootUserMessageId =
    typeof data.rootUserMessageId === 'string' && data.rootUserMessageId.trim()
      ? data.rootUserMessageId
      : undefined
  const activatedTurn =
    typeof data.activatedTurn === 'number' &&
    Number.isInteger(data.activatedTurn) &&
    data.activatedTurn >= 1
      ? data.activatedTurn
      : undefined
  const activatedVersion =
    typeof data.activatedVersion === 'number' &&
    Number.isInteger(data.activatedVersion) &&
    data.activatedVersion >= 1
      ? data.activatedVersion
      : undefined

  return {
    version: data.version,
    replacedAt: data.replacedAt,
    startSeq: data.startSeq,
    endSeq: data.endSeq,
    assistantText: data.assistantText,
    ...(turn !== undefined ? { turn } : {}),
    ...(supersededTurns && supersededTurns.length > 0 ? { supersededTurns } : {}),
    ...(editedPrompt ? { editedPrompt } : {}),
    ...(promptText !== undefined ? { promptText } : {}),
    ...(previousPromptText !== undefined ? { previousPromptText } : {}),
    ...(rootUserSeq !== undefined ? { rootUserSeq } : {}),
    ...(rootUserMessageId !== undefined ? { rootUserMessageId } : {}),
    ...(activatedTurn !== undefined ? { activatedTurn } : {}),
    ...(activatedVersion !== undefined ? { activatedVersion } : {}),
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
      x.turn !== y.turn ||
      x.editedPrompt !== y.editedPrompt ||
      x.promptText !== y.promptText ||
      x.previousPromptText !== y.previousPromptText ||
      x.rootUserSeq !== y.rootUserSeq ||
      x.rootUserMessageId !== y.rootUserMessageId ||
      x.activatedTurn !== y.activatedTurn ||
      x.activatedVersion !== y.activatedVersion
    ) {
      return false
    }
    const xs = x.supersededTurns ?? []
    const ys = y.supersededTurns ?? []
    if (!sameNumberArray(xs, ys)) return false
  }
  return true
}

function sameEditedPromptsArray(
  a: readonly EditedPromptEntry[] | undefined,
  b: readonly EditedPromptEntry[] | undefined,
): boolean {
  const la = a ?? []
  const lb = b ?? []
  if (la.length !== lb.length) return false
  for (let i = 0; i < la.length; i += 1) {
    const x = la[i]!
    const y = lb[i]!
    if (
      x.rootSeq !== y.rootSeq ||
      x.rootMessageId !== y.rootMessageId ||
      x.currentSeq !== y.currentSeq ||
      x.text !== y.text ||
      x.editedAt !== y.editedAt
    ) {
      return false
    }
  }
  return true
}

function deriveView(
  surfaceNodes: readonly number[],
  nodeMeta: Readonly<Record<string, FoldNodeMeta>>,
  durableEditedPrompts: Readonly<Record<string, EditedPromptEntry>>,
  allRecords: readonly TurnVersionRecord[],
  supersededTurns: readonly number[],
  tailNonSurfaceTools: boolean,
  previousView: TurnVersionsProjectionValue,
): TurnVersionsProjectionValue {
  let tailUserIdx = -1
  let tailTurnStartIdx = -1
  for (let i = 0; i < surfaceNodes.length; i += 1) {
    const seq = surfaceNodes[i]!
    const meta = nodeMeta[String(seq)]
    if (meta?.kind !== 'user') continue
    tailUserIdx = i
  }

  // P1-09: Derive editedPrompts from durable state independent of model-surface compaction!
  const editedPrompts = Object.values(durableEditedPrompts).sort(
    (a, b) => a.rootSeq - b.rootSeq || a.currentSeq - b.currentSeq,
  )

  let versions: TurnVersionRecord[] = []
  let lastTurnHasTools = false

  if (tailUserIdx !== -1) {
    const tailUserSeq = surfaceNodes[tailUserIdx]!
    const tailMeta = nodeMeta[String(tailUserSeq)]
    // P1-04: Walk back to the earliest surface node belonging to the same owning turn so a mid-turn
    // steering user message NEVER hides earlier side-effect tools executed in the same turn.
    tailTurnStartIdx = tailUserIdx
    if (tailMeta && tailMeta.turn >= 1) {
      for (let i = tailUserIdx - 1; i >= 0; i -= 1) {
        const m = nodeMeta[String(surfaceNodes[i]!)]
        if (m && m.turn === tailMeta.turn) {
          tailTurnStartIdx = i
        } else if (m && m.turn > 0 && m.turn < tailMeta.turn) {
          break
        }
      }
    }
    // M2: Collect ONLY strict ancestor `startSeq`s actually shadowed by `tailUserSeq`'s replacement chain
    // (excluding `tailUserSeq` itself so an unreplaced/failed write can never appear as superseded history).
    const findUserMetaInRange = (
      startSeq: number,
      endSeq: number,
    ): { readonly seq: number; readonly meta: FoldNodeMeta } | undefined => {
      const direct = nodeMeta[String(startSeq)]
      if (direct?.kind === 'user') return { seq: startSeq, meta: direct }
      const lo = Math.min(startSeq, endSeq)
      const hi = Math.max(startSeq, endSeq)
      for (let s = lo; s <= hi; s += 1) {
        const m = nodeMeta[String(s)]
        if (m?.kind === 'user') return { seq: s, meta: m }
      }
      return undefined
    }

    const ancestorStartSeqs = new Set<number>()
    let curSeq: number | undefined = tailMeta?.replacedStartSeq
    for (let depth = 0; curSeq !== undefined && depth < 128; depth += 1) {
      if (ancestorStartSeqs.has(curSeq)) break
      ancestorStartSeqs.add(curSeq)
      const curMeta = nodeMeta[String(curSeq)]
      let nextSeq: number | undefined = curMeta?.replacedStartSeq
      if (nextSeq === undefined && curMeta?.kind !== 'user') {
        const matchingRec = allRecords.find(r => r.startSeq === curSeq)
        if (matchingRec) {
          const innerUser = findUserMetaInRange(matchingRec.startSeq, matchingRec.endSeq)
          nextSeq = innerUser?.meta.replacedStartSeq
        }
      }
      curSeq = nextSeq
    }

    if (ancestorStartSeqs.size > 0 && allRecords.length > 0) {
      const chainRecords = allRecords
        .filter(rec => ancestorStartSeqs.has(rec.startSeq))
        .sort((a, b) => a.version - b.version || a.startSeq - b.startSeq)
      // Exclude versions that were reactivated back into the live turn (their content is either
      // currently live or already archived again under a newer version number if later swapped out).
      const reactivatedVersions = new Set<number>()
      for (const rec of chainRecords) {
        if (rec.activatedVersion !== undefined) {
          reactivatedVersions.add(rec.activatedVersion)
        }
      }
      versions = chainRecords
        .filter(rec => !reactivatedVersions.has(rec.version))
        .map(rec => {
          const innerUser = findUserMetaInRange(rec.startSeq, rec.endSeq)
          const resolvedPrevPrompt = rec.previousPromptText ?? innerUser?.meta.promptText
          const resolvedRootSeq =
            rec.rootUserSeq ?? innerUser?.meta.rootUserSeq ?? innerUser?.seq
          const resolvedRootMsgId =
            rec.rootUserMessageId ?? innerUser?.meta.rootUserMessageId
          if (
            resolvedPrevPrompt === rec.previousPromptText &&
            resolvedRootSeq === rec.rootUserSeq &&
            resolvedRootMsgId === rec.rootUserMessageId
          ) {
            return rec
          }
          return {
            ...rec,
            ...(resolvedPrevPrompt !== undefined ? { previousPromptText: resolvedPrevPrompt } : {}),
            ...(resolvedRootSeq !== undefined ? { rootUserSeq: resolvedRootSeq } : {}),
            ...(resolvedRootMsgId !== undefined ? { rootUserMessageId: resolvedRootMsgId } : {}),
          }
        })
    }

    lastTurnHasTools = tailNonSurfaceTools
    if (!lastTurnHasTools) {
      for (let i = tailTurnStartIdx; i < surfaceNodes.length; i += 1) {
        if (nodeMeta[String(surfaceNodes[i]!)]?.hasTools) {
          lastTurnHasTools = true
          break
        }
      }
    }
  }

  const nextEdited = editedPrompts.length > 0 ? editedPrompts : undefined

  if (
    previousView.lastTurnHasTools === lastTurnHasTools &&
    sameNumberArray(previousView.supersededTurns, supersededTurns) &&
    sameVersionArray(previousView.versions, versions) &&
    sameEditedPromptsArray(previousView.editedPrompts, nextEdited)
  ) {
    return previousView
  }

  return {
    versions,
    supersededTurns: [...supersededTurns],
    lastTurnHasTools,
    ...(nextEdited !== undefined ? { editedPrompts: nextEdited } : {}),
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

function mergeCallIdMap(
  existing: Readonly<Record<string, true>>,
  added: readonly string[],
  excluded?: Readonly<Record<string, true>>,
): Readonly<Record<string, true>> {
  let next: Record<string, true> | null = null
  for (const id of added) {
    if (excluded?.[id]) continue
    if (!existing[id]) {
      if (!next) next = { ...existing }
      next[id] = true
    }
  }
  if (excluded) {
    for (const id of Object.keys(excluded)) {
      if ((next ?? existing)[id]) {
        if (!next) next = { ...existing }
        delete next[id]
      }
    }
  }
  return next ?? existing
}

export function applyTurnVersionsFoldEvent(
  state: TurnVersionsFoldState,
  event: SessionEvent,
): TurnVersionsFoldState {
  const seq = Number(event.seq)
  const nextUnsafeCallIds = mergeCallIdMap(
    state.unsafeCallIds,
    extractUnsafeToolCallIdsFromEvent(event),
  )
  const nextSafeCallIds = mergeCallIdMap(
    state.safeCallIds,
    extractSafeToolCallIdsFromEvent(event),
    nextUnsafeCallIds,
  )

  if (event.type === 'turn/start') {
    const explicitTurn = Number((event.data as { turn?: unknown } | undefined)?.turn ?? 0)
    const nextTurn = explicitTurn >= 1 ? explicitTurn : state.currentTurn + 1
    return {
      ...state,
      currentTurn: nextTurn,
      turnOpen: true,
      turnHasOutput: false,
      safeCallIds: nextSafeCallIds,
      unsafeCallIds: nextUnsafeCallIds,
    }
  }

  if (event.type === 'turn/end') {
    if (!state.turnOpen && nextSafeCallIds === state.safeCallIds && nextUnsafeCallIds === state.unsafeCallIds) {
      return state
    }
    return {
      ...state,
      turnOpen: false,
      turnHasOutput: false,
      safeCallIds: nextSafeCallIds,
      unsafeCallIds: nextUnsafeCallIds,
    }
  }

  if (NON_SURFACE_TOOL_EVENT_TYPES.has(event.type)) {
    const isSideEffect = isExternalSideEffectToolEvent(event, nextSafeCallIds)
    const nextTurnHasOutput = state.turnOpen ? true : state.turnHasOutput
    if (!isSideEffect) {
      if (
        nextSafeCallIds === state.safeCallIds &&
        nextUnsafeCallIds === state.unsafeCallIds &&
        nextTurnHasOutput === state.turnHasOutput
      ) {
        return state
      }
      return {
        ...state,
        turnHasOutput: nextTurnHasOutput,
        safeCallIds: nextSafeCallIds,
        unsafeCallIds: nextUnsafeCallIds,
      }
    }
    if (state.tailNonSurfaceTools) {
      return {
        ...state,
        turnHasOutput: nextTurnHasOutput,
        safeCallIds: nextSafeCallIds,
        unsafeCallIds: nextUnsafeCallIds,
      }
    }
    const nextView = deriveView(
      state.surfaceNodes,
      state.nodeMeta,
      state.durableEditedPrompts,
      state.allRecords,
      state.supersededTurns,
      true,
      state.view,
    )
    return {
      ...state,
      turnHasOutput: nextTurnHasOutput,
      safeCallIds: nextSafeCallIds,
      unsafeCallIds: nextUnsafeCallIds,
      tailNonSurfaceTools: true,
      view: nextView,
    }
  }

  // Reuse the existing superseded-row view for an empty failed attempt. The
  // original user node stays active, with no edit or synthetic answer version.
  if (event.type === 'agent/inbox/spliced' && event.data.target === 'next-turn' &&
      !state.turnOpen && state.currentTurn > 0 && event.data.inserted.some(({ source }) =>
        source.kind === REGENERATE_SENTINEL_SOURCE_KIND && source.retryEmptyTurn === state.currentTurn,
      )) {
    const supersededTurns = mergeSupersededTurns(state.supersededTurns, [state.currentTurn])
    return { ...state, supersededTurns, view: { ...state.view, supersededTurns } }
  }

  const pluginRec = pluginRecordOf(event)
  if (pluginRec?.type === TURN_VERSIONS_PROJECTION_KEY) {
    const parsed = parseTurnVersionRecord(pluginRec.data)
    if (!parsed) return state
    const addedTurns: number[] = []
    if (parsed.turn !== undefined) addedTurns.push(parsed.turn)
    if (parsed.supersededTurns) addedTurns.push(...parsed.supersededTurns)
    const nextRecords = [...state.allRecords, parsed]
    let nextSuperseded = mergeSupersededTurns(state.supersededTurns, addedTurns)
    if (parsed.activatedTurn !== undefined && nextSuperseded.includes(parsed.activatedTurn)) {
      nextSuperseded = nextSuperseded.filter(t => t !== parsed.activatedTurn)
    }
    let nextDurableEdits = state.durableEditedPrompts
    if (parsed.editedPrompt && parsed.rootUserSeq !== undefined && parsed.promptText !== undefined) {
      const existing = state.durableEditedPrompts[String(parsed.rootUserSeq)]
      const bestCurrentSeq = Math.max(existing?.currentSeq ?? parsed.rootUserSeq, parsed.endSeq, parsed.startSeq)
      nextDurableEdits = {
        ...state.durableEditedPrompts,
        [String(parsed.rootUserSeq)]: {
          rootSeq: parsed.rootUserSeq,
          ...(parsed.rootUserMessageId !== undefined
            ? { rootMessageId: parsed.rootUserMessageId }
            : existing?.rootMessageId !== undefined
              ? { rootMessageId: existing.rootMessageId }
              : {}),
          currentSeq: bestCurrentSeq,
          text: parsed.promptText,
          editedAt: parsed.replacedAt,
        },
      }
    }
    const nextView = deriveView(
      state.surfaceNodes,
      state.nodeMeta,
      nextDurableEdits,
      nextRecords,
      nextSuperseded,
      state.tailNonSurfaceTools,
      state.view,
    )
    return {
      ...state,
      safeCallIds: nextSafeCallIds,
      unsafeCallIds: nextUnsafeCallIds,
      durableEditedPrompts: nextDurableEdits,
      allRecords: nextRecords,
      supersededTurns: nextSuperseded,
      view: nextView,
    }
  }

  if (!isSurfaceEvent(event)) {
    return nextSafeCallIds === state.safeCallIds && nextUnsafeCallIds === state.unsafeCallIds
      ? state
      : { ...state, safeCallIds: nextSafeCallIds, unsafeCallIds: nextUnsafeCallIds }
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
  let nextTurnHasOutput = state.turnHasOutput
  let rootUserSeq: number | undefined
  let rootUserMessageId: string | undefined
  let promptText: string | undefined
  let originalPromptText: string | undefined
  let editedAt: string | undefined
  let nextDurableEdits = state.durableEditedPrompts

  if (event.type === 'user/message') {
    if (isOrdinaryUserSurfaceEvent(event)) {
      nodeKind = 'user'
      // P1-04: Only reset `tailNonSurfaceTools` when starting a fresh turn (or replacing a clean turn),
      // NEVER when a mid-turn steering message arrives after assistant/tool output in an open turn!
      const isMidTurnSteering = !isReplacementSurfaceEvent(event) && state.turnOpen && state.turnHasOutput
      if (!isMidTurnSteering) {
        nextTailNonSurfaceTools = false
      }
      const msgData = event.data as {
        readonly id?: unknown
        readonly content?: readonly ContentBlock[]
      }
      promptText = extractUserPromptText(msgData.content)
      let prevMeta =
        replacedStartSeq !== undefined ? state.nodeMeta[String(replacedStartSeq)] : undefined
      if (prevMeta?.kind !== 'user' && shadowedSeqs.length > 0) {
        for (const sSeq of shadowedSeqs) {
          const candidate = state.nodeMeta[String(sSeq)]
          if (candidate?.kind === 'user') {
            prevMeta = candidate
            break
          }
        }
      }
      if (prevMeta?.kind === 'user') {
        rootUserSeq = prevMeta.rootUserSeq ?? replacedStartSeq
        rootUserMessageId = prevMeta.rootUserMessageId
        originalPromptText = prevMeta.originalPromptText ?? prevMeta.promptText
        const evTime = (event as { readonly time?: unknown }).time
        const isoTime =
          typeof evTime === 'number' && Number.isFinite(evTime)
            ? new Date(evTime).toISOString()
            : prevMeta.editedAt
        if (promptText !== originalPromptText && rootUserSeq !== undefined) {
          editedAt = isoTime
          nextDurableEdits = {
            ...state.durableEditedPrompts,
            [String(rootUserSeq)]: {
              rootSeq: rootUserSeq,
              ...(rootUserMessageId !== undefined ? { rootMessageId: rootUserMessageId } : {}),
              currentSeq: seq,
              text: promptText,
              ...(isoTime !== undefined ? { editedAt: isoTime } : {}),
            },
          }
        } else if (rootUserSeq !== undefined && state.durableEditedPrompts[String(rootUserSeq)]) {
          // User explicitly edited back to original text -> keep currentSeq updated or clear if identical.
          const copy = { ...state.durableEditedPrompts }
          delete copy[String(rootUserSeq)]
          nextDurableEdits = copy
        }
      } else {
        rootUserSeq = seq
        rootUserMessageId =
          typeof msgData.id === 'string' && msgData.id.trim() ? msgData.id : undefined
        originalPromptText = promptText
      }
    }
  } else if (event.type === 'assistant/message') {
    nodeKind = 'assistant'
    if (state.turnOpen) nextTurnHasOutput = true
    const payloadTurn = Number((event.data as { turn?: unknown } | undefined)?.turn ?? 0)
    if (Number.isInteger(payloadTurn) && payloadTurn >= 1) {
      nodeTurn = payloadTurn
    } else if (payloadTurn === 0) {
      nodeTurn = 0
    }
    hasTools = isExternalSideEffectToolEvent(event, nextSafeCallIds)
  } else if (event.type === 'tool/result') {
    nodeKind = 'tool'
    if (state.turnOpen) nextTurnHasOutput = true
    hasTools = isExternalSideEffectToolEvent(event, nextSafeCallIds)
  }

  // Only treat user-initiated replacements (not compaction checkpoints) as superseding turns for H5 + P1-05!
  // Include shadowed `user` nodes too so failed turns with zero assistant reply (`turn/start -> user -> turn/end(error)`)
  // are superseded cleanly!
  const newlySupersededTurns: number[] = []
  if (
    event.type === 'user/message' &&
    nodeKind === 'user' &&
    shadowedSeqs.length > 0
  ) {
    for (const sSeq of shadowedSeqs) {
      const meta = state.nodeMeta[String(sSeq)]
      if (
        meta &&
        (meta.kind === 'assistant' || meta.kind === 'user' || meta.kind === 'tool') &&
        meta.turn >= 1
      ) {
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
      ...(rootUserSeq !== undefined ? { rootUserSeq } : {}),
      ...(rootUserMessageId !== undefined ? { rootUserMessageId } : {}),
      ...(promptText !== undefined ? { promptText } : {}),
      ...(originalPromptText !== undefined ? { originalPromptText } : {}),
      ...(editedAt !== undefined ? { editedAt } : {}),
    },
  }
  const nextSuperseded = mergeSupersededTurns(state.supersededTurns, newlySupersededTurns)
  const nextView = deriveView(
    nextNodes,
    nextMeta,
    nextDurableEdits,
    state.allRecords,
    nextSuperseded,
    nextTailNonSurfaceTools,
    state.view,
  )

  return {
    currentTurn: state.currentTurn,
    turnOpen: state.turnOpen,
    turnHasOutput: nextTurnHasOutput,
    surfaceNodes: nextNodes,
    nodeMeta: nextMeta,
    safeCallIds: nextSafeCallIds,
    unsafeCallIds: nextUnsafeCallIds,
    durableEditedPrompts: nextDurableEdits,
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
    typeof obj.turnOpen !== 'boolean' ||
    typeof obj.turnHasOutput !== 'boolean' ||
    !Array.isArray(obj.surfaceNodes) ||
    !obj.nodeMeta ||
    typeof obj.nodeMeta !== 'object' ||
    !obj.safeCallIds ||
    typeof obj.safeCallIds !== 'object' ||
    !obj.unsafeCallIds ||
    typeof obj.unsafeCallIds !== 'object' ||
    !obj.durableEditedPrompts ||
    typeof obj.durableEditedPrompts !== 'object' ||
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
 * (`summary: false`) so frontend slots reactively observe `versions`, `supersededTurns`,
 * `editedPrompts`, and `lastTurnHasTools`.
 */
export const turnVersionsProjectionDefinition = {
  key: TURN_VERSIONS_PROJECTION_KEY,
  stateVersion: 5,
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
