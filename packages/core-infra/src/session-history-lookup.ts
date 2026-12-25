/**
 * Lightweight, read-only current-session compacted history lookup tool
 * (`@apsis-ai/core-infra/session-history-lookup`).
 *
 * Strictly scoped to the active `exec.agent.session` in memory:
 * - Zero disk scanning across sessions; zero cross-session reads;
 * - Safe with no workspace (`header.cwd === undefined`) and in `incognito` mode;
 * - Excludes fork-inherited parent history (`isOwnSeq` / `inheritedEventCount` + pruner provenance);
 * - Excludes group-chat sessions via both per-agent `tools.include(...)` (`AgentToolRegistry` semantics) and `execute()` defense-in-depth;
 * - Inspects only earlier turns occluded by live-reachable `compact-checkpoint` `surfaceOp: { op: 'replace' }`
 *   chains in exact logical surface order;
 * - Auto-denoises internal hidden injections, cross-block/nested XML tags, `reasoning`/thinking blocks,
 *   ANSI escape codes, and huge base64/binary blobs;
 * - Permanently mounted on single-chat presets (`apsis-chat`, `apsis-task`, `apsis-creator`, `apsis`)
 *   so the tool catalog stays invariant across steps (zero Prefix KV Cache break).
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  HarnessError,
  type ContentBlock,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import {
  SessionSeq,
  isReplacementSurfaceEvent,
  isSurfaceEvent,
  type Session,
  type SessionEvent,
} from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import z from '@deepseek-ai/schemastery'

export const name = 'apsis-session-history-lookup'
export const inject = ['tools'] as const

export const SESSION_HISTORY_LOOKUP_TOOL_NAME = 'session_history_lookup' as const

export const DEFAULT_SEARCH_LIMIT = 10
export const MAX_SEARCH_LIMIT = 50
export const MAX_SEARCH_QUERY_CHARS = 500
export const MAX_SEARCH_MULTI_TERMS = 12
export const SEARCH_SNIPPET_MAX_CHARS = 200
export const HARD_SEARCH_OUTPUT_MAX_CHARS = 12_000
export const SEARCH_CHAR_OFFSET_HINT_THRESHOLD = 4_000

export const DEFAULT_READ_BEFORE = 2
export const DEFAULT_READ_AFTER = 2
export const MAX_READ_WINDOW_NEIGHBORS = 10
export const MIN_READ_MAX_CHARS = 500
export const DEFAULT_READ_MAX_CHARS = 8_000
export const HARD_READ_MAX_CHARS = 10_000

export const NEIGHBOR_TOOL_RESULT_MAX_CHARS = 1_200
export const TOOL_CALL_ARGS_MAX_CHARS = 300
export const MAX_DISPLAY_TOOL_NAME_CHARS = 80
const COMPACT_DISPLAY_TOOL_NAME_CHARS = 40
export const DEFAULT_LOOKUP_TIMEOUT_MS = 15_000

const ASYNC_YIELD_EVENT_INTERVAL = 64
const ASYNC_YIELD_CHAR_INTERVAL = 32_768

export interface SessionHistoryLookupConfig {
  /** Default character cap for `action: "read"` (clamped to `[500, 10000]`, default `8000`). */
  readonly defaultMaxChars?: number
  /** Hard ceiling for `action: "read"` (clamped to `[500, 10000]`, default `10000`). */
  readonly hardMaxChars?: number
  /** Cooperative timeout budget in milliseconds (default `15000`). */
  readonly timeoutMs?: number
}

export const Config = z.object({
  defaultMaxChars: z
    .number()
    .step(1)
    .min(MIN_READ_MAX_CHARS)
    .max(HARD_READ_MAX_CHARS)
    .default(DEFAULT_READ_MAX_CHARS),
  hardMaxChars: z
    .number()
    .step(1)
    .min(MIN_READ_MAX_CHARS)
    .max(HARD_READ_MAX_CHARS)
    .default(HARD_READ_MAX_CHARS),
  timeoutMs: z.number().step(1).min(1).default(DEFAULT_LOOKUP_TIMEOUT_MS),
})

/**
 * Known internal/harness `user/message` source kinds that must be stripped from
 * compacted history lookup results.
 */
export const INTERNAL_HIDDEN_USER_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'compact-checkpoint',
  'apsis:memory-recall',
  'apsis:btw-context',
  'apsis:btw-promoted',
  'apsis:regenerate-sentinel',
  'apsis:task-handoff',
  'apsis:trigger-wake',
  'apsis:trigger-stateless-anchor',
  'runtime-context',
  'skill-catalog',
  'time-context',
  'tool-registry',
  'working-directory',
  'model-selection',
  'plan-mode',
  'agent-instructions',
  'tmux-context',
  'ptc-mode',
  'repeat-tool-reminder',
  'user-approval',
  'tool-jobs',
  'tool-goal',
  'dsh-session-title-llm',
  'hooks-claude-code',
  'hooks-codex',
  'cordis-host-runner',
  'timeline-priority',
  'session-reference',
  'skill-invocation',
  'goal',
  'schedule',
  'agent-message',
  'subagent-settled',
  'team-message',
  'webhook',
  'retry',
])

const INTERNAL_CONTEXT_FORMS: ReadonlySet<string> = new Set([
  'catalog',
  'snapshot',
  'instructions',
  'notice',
  'recall',
  'relay',
])

const STRIPPED_INTERNAL_XML_TAGS: readonly string[] = [
  'apsis-memory-recall',
  'apsis-memory-snapshot',
  'apsis-session-mode',
  'apsis-task-handoff',
  'runtime-context',
  'skill-catalog',
  'system-reminder',
  'think',
]

const STRIPPED_INTERNAL_XML_TAG_PREFIXES: readonly string[] = ['apsis-btw-']

export type CompactedEntryRole = 'user' | 'assistant' | 'tool_result'

export interface CompactedHistoryEntry {
  readonly seq: number
  readonly time: number
  readonly turn?: number
  readonly role: CompactedEntryRole
  readonly roleDetail?: string
  readonly toolName?: string
  readonly isError?: boolean
  readonly text: string
}

export interface CompactedHistoryCorpus {
  readonly compactionCount: number
  readonly occludedRawCount: number
  readonly entries: readonly CompactedHistoryEntry[]
  readonly liveSurfaceSeqs: ReadonlySet<number>
  readonly minOccludedSeq?: number
  readonly maxOccludedSeq?: number
}

export type SessionHistoryLookupArgs =
  | {
      readonly action: 'search'
      readonly query: string
      readonly limit?: number
    }
  | {
      readonly action: 'read'
      readonly seq: number
      readonly before?: number
      readonly after?: number
      readonly max_chars?: number
      readonly char_offset?: number
    }

interface ToolRunContextLike {
  readonly agent?: Agent
  readonly signal?: AbortSignal
}

interface GenericCallViewLike {
  readonly card: 'generic'
  readonly title: string
  readonly kind?: 'read' | 'search' | 'other'
  readonly rawInput?: unknown
}

export interface SessionHistoryLookupToolDefinition extends ToolSchema {
  readonly output: {
    readonly schema: { readonly type: 'string' }
    render(args: unknown, value: unknown): ContentBlock[]
  }
  readonly timeoutMs: number
  isConcurrencySafe(args: unknown): boolean
  execute(args: unknown, exec: ToolRunContextLike): Promise<string>
  presentCall(args: unknown): GenericCallViewLike | undefined
}

interface ToolSourceLike {
  get(name: string, scope?: object): SessionHistoryLookupToolDefinition | undefined
  getAll(scope?: object): readonly SessionHistoryLookupToolDefinition[]
}

interface ToolsServiceLike {
  include(registry: ToolSourceLike): () => void
}

interface AgentsServiceLike {
  list?(): readonly Agent[]
  get?(sessionId: Session['id']): Agent | undefined
}

/**
 * Per-agent tool registry matching `@deepseek-ai/dsh-tools`'s `AgentToolRegistry` contract:
 * - Unscoped queries (`scope === undefined`) expose the registered definition for conflict checks & catalogs.
 * - Agent-scoped queries (`scope !== undefined`) expose the tool only after `set(agent, [name])` admits it.
 */
export class SessionHistoryAgentToolRegistry implements ToolSourceLike {
  private readonly definitions: ReadonlyMap<string, SessionHistoryLookupToolDefinition>
  private readonly added = new WeakMap<object, ReadonlySet<string>>()

  constructor(definitions: readonly SessionHistoryLookupToolDefinition[]) {
    this.definitions = new Map(definitions.map(def => [def.name, def]))
  }

  get(toolName: string, scope?: object): SessionHistoryLookupToolDefinition | undefined {
    if (scope !== undefined && this.added.get(scope)?.has(toolName) !== true) return undefined
    return this.definitions.get(toolName)
  }

  getAll(scope?: object): readonly SessionHistoryLookupToolDefinition[] {
    if (scope === undefined) return [...this.definitions.values()]
    const names = this.added.get(scope)
    if (names === undefined || names.size === 0) return []
    const out: SessionHistoryLookupToolDefinition[] = []
    for (const def of this.definitions.values()) {
      if (names.has(def.name)) out.push(def)
    }
    return out
  }

  set(agent: Agent, names: readonly string[]): void {
    const unknown = names.filter(toolName => !this.definitions.has(toolName))
    if (unknown.length > 0) {
      throw new Error(
        `cannot add unregistered tool${unknown.length > 1 ? 's' : ''} ${unknown.map(toolName => `"${toolName}"`).join(', ')} to an Agent`,
      )
    }
    this.added.set(agent, new Set(names))
  }
}

export interface AsyncLookupExecutionOptions {
  readonly config?: SessionHistoryLookupConfig
  readonly signal?: AbortSignal
  readonly deadlineMs?: number
}

const TOOL_DESCRIPTION = [
  'Read-only lookup into earlier turns of the CURRENT session that were replaced/occluded by context compaction.',
  'Use ONLY when you need an exact detail (quote, path, number, command, error, or decision) lost or condensed during compaction in THIS session.',
  '- Do NOT use for recent turns still visible in your current conversation context.',
  '- Do NOT use for past/other sessions — use long-term memory tools for cross-session recall.',
  'Actions:',
  '- action="search": case-insensitive literal substring search over compacted history in this session; returns matching seq numbers, turn/role info, total match count, sanitized short snippets, and optional char_offset hints for long entries.',
  '- action="read": read compacted entries around a target seq with optional before/after neighbors, optional 0-based char_offset to paginate long target entries, and a hard character cap.',
].join('\n')

/**
 * Enforced DSH JSON Schema subset (only type/properties/required/enum/description).
 * Never emits unsupported keywords like `minimum` or `maxLength`.
 */
export const SESSION_HISTORY_LOOKUP_PARAMETERS_SCHEMA: Readonly<Record<string, unknown>> =
  Object.freeze({
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['search', 'read'],
        description:
          'Operation: "search" to find compacted turns by literal keyword, or "read" to read compacted turns around a seq.',
      },
      query: {
        type: 'string',
        description:
          'Required for action="search". Case-insensitive literal text to search for in compacted history.',
      },
      limit: {
        type: 'integer',
        description:
          'Optional for action="search". Maximum matching hits to return (1-50, default 10).',
      },
      seq: {
        type: 'integer',
        description:
          'Required for action="read". Event seq number from search results to inspect.',
      },
      before: {
        type: 'integer',
        description:
          'Optional for action="read". Number of preceding compacted entries to include (0-10, default 2).',
      },
      after: {
        type: 'integer',
        description:
          'Optional for action="read". Number of following compacted entries to include (0-10, default 2).',
      },
      max_chars: {
        type: 'integer',
        description:
          'Optional for action="read". Hard response character cap (500-10000, default 8000).',
      },
      char_offset: {
        type: 'integer',
        description:
          'Optional for action="read". 0-based character offset into the target entry text (default 0) for reading long messages past the character cap.',
      },
    },
    required: ['action'],
  })

function createToolArgsError(violations: readonly string[]): HarnessError {
  const err = new HarnessError(`invalid arguments: ${violations.join('; ')}`, 'INVALID_ARGS')
  err.name = 'ToolArgsError'
  return err
}

function createToolContextUnavailableError(message: string): HarnessError {
  const err = new HarnessError(message, 'TOOL_CONTEXT_UNAVAILABLE')
  err.name = 'ToolContextUnavailableError'
  return err
}

function createLookupTimeoutError(): HarnessError {
  const err = new HarnessError('session_history_lookup timed out', 'TIMEOUT')
  err.name = 'ToolTimeoutError'
  return err
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && !Object.is(value, -0)
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

function validateAndParseArgs(
  raw: unknown,
):
  | { readonly ok: true; readonly args: SessionHistoryLookupArgs }
  | { readonly ok: false; readonly violations: readonly string[] } {
  if (!isPlainRecord(raw)) {
    return { ok: false, violations: ['"arguments" must be an object'] }
  }

  const violations: string[] = []

  if (Object.hasOwn(raw, 'session_id') || Object.hasOwn(raw, 'sessionId')) {
    violations.push(
      'session_history_lookup is locked to the current session and does not accept session_id',
    )
  }

  const action = raw.action
  if (action !== 'search' && action !== 'read') {
    violations.push('"action" must be "search" or "read"')
    return { ok: false, violations }
  }

  if (action === 'search') {
    if (typeof raw.query !== 'string') {
      violations.push('"query" is required and must be a string when action is "search"')
    } else if (raw.query.trim().length === 0) {
      violations.push('"query" must be a non-empty string when action is "search"')
    } else if (raw.query.trim().length > MAX_SEARCH_QUERY_CHARS) {
      violations.push(`"query" must be at most ${String(MAX_SEARCH_QUERY_CHARS)} characters`)
    }

    let limit: number | undefined
    if (raw.limit !== undefined) {
      if (!isPositiveSafeInt(raw.limit)) {
        violations.push('"limit" must be a positive integer')
      } else {
        limit = clampInt(raw.limit, 1, MAX_SEARCH_LIMIT)
      }
    }

    if (violations.length > 0) return { ok: false, violations }
    return {
      ok: true,
      args: {
        action: 'search',
        query: (raw.query as string).trim(),
        ...(limit !== undefined ? { limit } : {}),
      },
    }
  }

  // action === 'read'
  if (!isNonNegativeSafeInt(raw.seq)) {
    violations.push('"seq" is required and must be a non-negative integer when action is "read"')
  }

  let before: number | undefined
  if (raw.before !== undefined) {
    if (!isNonNegativeSafeInt(raw.before)) {
      violations.push('"before" must be a non-negative integer')
    } else {
      before = clampInt(raw.before, 0, MAX_READ_WINDOW_NEIGHBORS)
    }
  }

  let after: number | undefined
  if (raw.after !== undefined) {
    if (!isNonNegativeSafeInt(raw.after)) {
      violations.push('"after" must be a non-negative integer')
    } else {
      after = clampInt(raw.after, 0, MAX_READ_WINDOW_NEIGHBORS)
    }
  }

  let maxChars: number | undefined
  if (raw.max_chars !== undefined) {
    if (!isPositiveSafeInt(raw.max_chars)) {
      violations.push('"max_chars" must be a positive integer')
    } else {
      maxChars = raw.max_chars
    }
  }

  let charOffset: number | undefined
  if (raw.char_offset !== undefined) {
    if (!isNonNegativeSafeInt(raw.char_offset)) {
      violations.push('"char_offset" must be a non-negative integer')
    } else {
      charOffset = raw.char_offset
    }
  }

  if (violations.length > 0) return { ok: false, violations }
  return {
    ok: true,
    args: {
      action: 'read',
      seq: raw.seq as number,
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
      ...(maxChars !== undefined ? { max_chars: maxChars } : {}),
      ...(charOffset !== undefined ? { char_offset: charOffset } : {}),
    },
  }
}

/**
 * Returns `true` when a `user/message` source represents an internal hidden
 * harness/plugin injection rather than authentic human dialogue.
 */
export function isHiddenInternalUserSource(source: unknown): boolean {
  if (!source || typeof source !== 'object') return false
  const rec = source as { readonly kind?: unknown; readonly form?: unknown }
  const kind = typeof rec.kind === 'string' ? rec.kind : undefined
  const form = typeof rec.form === 'string' ? rec.form : undefined

  if (kind !== undefined) {
    if (INTERNAL_HIDDEN_USER_SOURCE_KINDS.has(kind)) return true
    if (kind.startsWith('apsis:btw-')) return true
    if (kind !== 'user' && kind !== 'user-questions') return true
  }

  if (
    form !== undefined &&
    INTERNAL_CONTEXT_FORMS.has(form) &&
    kind !== 'user' &&
    kind !== 'user-questions'
  ) {
    return true
  }

  return false
}

/**
 * Detect group-chat sessions using the same persistent session-log facts as
 * `packages/core-infra/src/compaction.ts` (`header.origin` or `plugin:apsis-group-chat/session`).
 */
export function isGroupChatSession(session: Session): boolean {
  const origin = (session.header as { readonly origin?: string } | undefined)?.origin
  if (origin === 'group-chat' || origin === 'group') return true
  const events = readSessionEventsSafe(session)
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const rec = pluginRecordOf(events[i]!) as { readonly type?: string } | undefined
    if (rec?.type === 'plugin:apsis-group-chat/session') {
      return true
    }
  }
  return false
}

function isOwnEventSeq(session: Session, seqNum: number): boolean {
  const maybe = session as unknown as {
    isOwnSeq?: (seq: SessionSeq) => boolean
    inheritedEventCount?: number
  }
  if (typeof maybe.isOwnSeq === 'function') {
    return maybe.isOwnSeq(SessionSeq(seqNum))
  }
  if (typeof maybe.inheritedEventCount === 'number' && Number.isFinite(maybe.inheritedEventCount)) {
    return seqNum >= Number(maybe.inheritedEventCount)
  }
  return true
}

function safeSlice(str: string, start: number, end: number = str.length): string {
  let lo = Math.max(0, Math.min(start, str.length))
  let hi = Math.max(lo, Math.min(end, str.length))
  if (lo > 0 && lo < hi) {
    const code = str.charCodeAt(lo)
    if (code >= 0xdc00 && code <= 0xdfff) lo += 1
  }
  if (hi > lo && hi < str.length) {
    const code = str.charCodeAt(hi - 1)
    if (code >= 0xd800 && code <= 0xdbff) hi -= 1
  }
  return str.slice(lo, hi)
}

function alignStartOffset(str: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, str.length))
  if (clamped > 0 && clamped < str.length) {
    const code = str.charCodeAt(clamped)
    if (code >= 0xdc00 && code <= 0xdfff) return clamped + 1
  }
  return clamped
}

function truncateMiddleOrEnd(text: string, maxChars: number, suffix: string): string {
  if (text.length <= maxChars) return text
  if (maxChars <= suffix.length) return safeSlice(text, 0, Math.max(0, maxChars))
  const keep = Math.max(0, maxChars - suffix.length)
  return `${safeSlice(text, 0, keep).trimEnd()}${suffix}`
}

/**
 * Cap *displayed* tool names so pathological/adversarial tool names cannot blow
 * search/read output caps, while preserving raw internal `entry.toolName` for exact
 * `session_history_lookup` self-echo suppression.
 */
function formatDisplayToolName(
  toolName: string,
  maxChars = MAX_DISPLAY_TOOL_NAME_CHARS,
): string {
  const collapsed = toolName.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  if (maxChars <= 1) return safeSlice(collapsed, 0, Math.max(0, maxChars))
  return `${safeSlice(collapsed, 0, maxChars - 1).trimEnd()}…`
}

/**
 * Deterministic structural deep-equality check for frozen JSON-like DSH content
 * block trees (ignoring object keys whose value is `undefined` and independent of
 * property insertion order).
 */
function areJsonLikeValuesEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true
  if (depth > 32) return false
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return false
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!areJsonLikeValuesEqual(a[i], b[i], depth + 1)) return false
    }
    return true
  }
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  const keysA = Object.keys(recA).filter(k => recA[k] !== undefined)
  const keysB = Object.keys(recB).filter(k => recB[k] !== undefined)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(recB, key) || recB[key] === undefined) return false
    if (!areJsonLikeValuesEqual(recA[key], recB[key], depth + 1)) return false
  }
  return true
}

/**
 * Exact ECMAScript `/\s/` whitespace classification (WhiteSpace + LineTerminator),
 * matching `String.prototype.replace(/\s+/g, ' ')` for both ASCII and Unicode spaces
 * (e.g. `\u00a0`, `\u2000`..`\u200a`, `\u2028`, `\u2029`, `\u202f`, `\u205f`, `\u3000`, `\ufeff`).
 */
function isSearchWhitespaceCode(code: number): boolean {
  if (code <= 0x20) {
    return (
      code === 0x20 || // space
      code === 0x09 || // \t
      code === 0x0a || // \n
      code === 0x0d || // \r
      code === 0x0b || // \v
      code === 0x0c // \f
    )
  }
  if (code < 0xa0) return false
  return (
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  )
}

/**
 * Canonical context-independent per-code-point case folding shared across text,
 * query, and multi-term search tokens. Normalizes Greek final sigma (`ς`, U+03C2)
 * to regular sigma (`σ`, U+03C3) per Unicode CaseFolding.txt so `ΟΣ` / `ος` / `οσ`
 * match identically while keeping exact UTF-16 offset maps back to original text.
 */
function foldSearchUnit(unit: string): string {
  const lower = unit.toLowerCase()
  return lower === '\u03c2' ? '\u03c3' : lower
}

function foldSearchString(input: string): string {
  let allAscii = true
  for (let i = 0; i < input.length; i += 1) {
    if (input.charCodeAt(i) > 127) {
      allAscii = false
      break
    }
  }
  if (allAscii) return input.toLowerCase()

  const parts: string[] = []
  let i = 0
  while (i < input.length) {
    const code = input.charCodeAt(i)
    const isSurrogatePair =
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < input.length &&
      input.charCodeAt(i + 1) >= 0xdc00 &&
      input.charCodeAt(i + 1) <= 0xdfff
    const step = isSurrogatePair ? 2 : 1
    parts.push(foldSearchUnit(input.slice(i, i + step)))
    i += step
  }
  return parts.join('')
}

interface CooperativeControl {
  readonly signal?: AbortSignal
  readonly deadlineMs?: number
  eventsSinceYield: number
  charsSinceYield: number
}

function checkCooperativeInterrupt(ctrl: CooperativeControl | undefined): void {
  if (!ctrl) return
  ctrl.signal?.throwIfAborted()
  if (ctrl.deadlineMs !== undefined && Date.now() >= ctrl.deadlineMs) {
    throw createLookupTimeoutError()
  }
}

function yieldEventLoop(): Promise<void> {
  return new Promise(resolve => {
    if (typeof setImmediate === 'function') {
      setImmediate(resolve)
    } else {
      setTimeout(resolve, 0)
    }
  })
}

async function maybeYield(
  ctrl: CooperativeControl | undefined,
  eventsDelta: number,
  charsDelta: number,
): Promise<void> {
  if (!ctrl) return
  checkCooperativeInterrupt(ctrl)
  ctrl.eventsSinceYield += eventsDelta
  ctrl.charsSinceYield += charsDelta
  if (
    ctrl.eventsSinceYield >= ASYNC_YIELD_EVENT_INTERVAL ||
    ctrl.charsSinceYield >= ASYNC_YIELD_CHAR_INTERVAL
  ) {
    ctrl.eventsSinceYield = 0
    ctrl.charsSinceYield = 0
    await yieldEventLoop()
    checkCooperativeInterrupt(ctrl)
  }
}

/**
 * Length-preserving ASCII case folding (`A-Z` -> `a-z`) so UTF-16 indices remain
 * strictly 1:1 even in the presence of length-changing Unicode characters like `İ`.
 */
function asciiLowerCharCode(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code
}

function isAsciiTagNameChar(code: number): boolean {
  const lower = asciiLowerCharCode(code)
  return (
    (lower >= 97 && lower <= 122) || // a-z
    (lower >= 48 && lower <= 57) || // 0-9
    lower === 45 || // -
    lower === 95 // _
  )
}

function isAsciiWhitespaceOrTagDelim(code: number | undefined): boolean {
  return (
    code === undefined ||
    code === 62 || // >
    code === 47 || // /
    code === 32 || // space
    code === 9 || // \t
    code === 10 || // \n
    code === 13 // \r
  )
}

function readAsciiLowerTagName(input: string, start: number): { readonly name: string; readonly end: number } | undefined {
  if (start >= input.length) return undefined
  const first = asciiLowerCharCode(input.charCodeAt(start))
  if (!(first >= 97 && first <= 122)) return undefined
  let pos = start + 1
  while (pos < input.length && isAsciiTagNameChar(input.charCodeAt(pos))) {
    pos += 1
  }
  const delim = pos < input.length ? input.charCodeAt(pos) : undefined
  if (!isAsciiWhitespaceOrTagDelim(delim)) return undefined
  // Pure ASCII slice -> `.toLowerCase()` is guaranteed length-preserving
  return { name: input.slice(start, pos).toLowerCase(), end: pos }
}

function isStrippedTagName(tagName: string): boolean {
  for (const exact of STRIPPED_INTERNAL_XML_TAGS) {
    if (tagName === exact) return true
  }
  for (const prefix of STRIPPED_INTERNAL_XML_TAG_PREFIXES) {
    if (tagName.startsWith(prefix)) return true
  }
  return false
}

type XmlStartTagScanResult =
  | { readonly kind: 'gt'; readonly index: number }
  | { readonly kind: 'lt'; readonly index: number }
  | { readonly kind: 'eof' }

/**
 * Scan from `from` (just after `<tagName`) to find the closing `>` of an XML start
 * or self-closing tag while ignoring `>` / `/>` inside single- or double-quoted
 * attribute values (`attr="the /> operator"`, `attr='a > b'`).
 *
 * Stops on any unescaped `<` (illegal inside XML `AttValue` per XML 1.0 `[^<&"]`)
 * or EOF so the outer scanner advances monotonically past the scanned span in strict O(N) time.
 */
function findXmlStartTagEnd(input: string, from: number): XmlStartTagScanResult {
  const len = input.length
  let quote: 0 | 34 | 39 = 0
  let sawEquals = false

  for (let i = from; i < len; i += 1) {
    const code = input.charCodeAt(i)
    if (code === 60) {
      return { kind: 'lt', index: i }
    }
    if (quote !== 0) {
      if (code === quote) quote = 0
      continue
    }
    if (code === 62) {
      return { kind: 'gt', index: i }
    }
    if (code === 61) {
      sawEquals = true
    } else if (code === 32 || code === 9 || code === 10 || code === 13) {
      // Preserve `sawEquals` across optional whitespace between `=` and quote
    } else if ((code === 34 || code === 39) && sawEquals) {
      quote = code
      sawEquals = false
    } else {
      sawEquals = false
    }
  }
  return { kind: 'eof' }
}

async function findXmlStartTagEndAsync(
  input: string,
  from: number,
  ctrl: CooperativeControl,
): Promise<XmlStartTagScanResult> {
  const len = input.length
  let quote: 0 | 34 | 39 = 0
  let sawEquals = false
  let lastYieldPos = from

  for (let i = from; i < len; i += 1) {
    if (i - lastYieldPos >= ASYNC_YIELD_CHAR_INTERVAL) {
      await maybeYield(ctrl, 0, i - lastYieldPos)
      lastYieldPos = i
    }
    const code = input.charCodeAt(i)
    if (code === 60) return { kind: 'lt', index: i }
    if (quote !== 0) {
      if (code === quote) quote = 0
      continue
    }
    if (code === 62) return { kind: 'gt', index: i }
    if (code === 61) {
      sawEquals = true
    } else if (code === 32 || code === 9 || code === 10 || code === 13) {
      // Preserve `sawEquals` across optional whitespace between `=` and quote
    } else if ((code === 34 || code === 39) && sawEquals) {
      quote = code
      sawEquals = false
    } else {
      sawEquals = false
    }
  }
  return { kind: 'eof' }
}

/**
 * Push a newly completed `[start, end]` interval onto a stack of disjoint sorted
 * intervals in amortized O(1) time (since `end` increases monotonically as tokens
 * are processed left-to-right). Handles arbitrarily nested AND cross-nested tags
 * in true O(T) = O(N) time with zero `.sort()`.
 */
function pushMergedIntervalLinear(
  merged: Array<[number, number]>,
  start: number,
  end: number,
): void {
  let mergeStart = start
  while (merged.length > 0 && merged[merged.length - 1]![1] >= mergeStart) {
    const prev = merged.pop()!
    if (prev[0] < mergeStart) mergeStart = prev[0]
  }
  merged.push([mergeStart, end])
}

function buildStrippedStringFromMerged(
  input: string,
  merged: ReadonlyArray<readonly [number, number]>,
): string {
  if (merged.length === 0) return input
  const out: string[] = []
  let cursor = 0
  for (const [start, end] of merged) {
    if (start > cursor) out.push(input.slice(cursor, start))
    cursor = end
  }
  if (cursor < input.length) out.push(input.slice(cursor))
  return out.join('')
}

/**
 * True O(N) stack-based stripper for paired internal XML blocks (`<apsis-memory-recall>`,
 * `<apsis-btw-*>`, `<runtime-context>`, `<skill-catalog>`, `<system-reminder>`, `<think>`, etc.).
 * - Uses length-preserving ASCII folding (immune to `İ` UTF-16 index drift);
 * - Tracks single/double attribute quotes so `>` / `/>` inside quoted attributes do not terminate tags;
 * - Properly handles nested & cross-nested tags via O(N) linear interval merge (zero `.sort()`);
 * - Never rescans suffixes on unclosed tags (true O(N) even on 100k unclosed tags);
 * - Leaves unclosed literal mentions untouched.
 */
export function stripInternalXmlBlocks(input: string): string {
  if (!input.includes('<')) return input

  const openStacks = new Map<string, number[]>()
  const merged: Array<[number, number]> = []
  let pos = 0
  const len = input.length

  while (pos < len) {
    const lt = input.indexOf('<', pos)
    if (lt === -1) break

    const nextCode = lt + 1 < len ? input.charCodeAt(lt + 1) : undefined
    if (nextCode === 47) {
      // Closing tag `</tagName>`
      const parsed = readAsciiLowerTagName(input, lt + 2)
      if (parsed && isStrippedTagName(parsed.name)) {
        let closePos = parsed.end
        while (
          closePos < len &&
          (input.charCodeAt(closePos) === 32 ||
            input.charCodeAt(closePos) === 9 ||
            input.charCodeAt(closePos) === 10 ||
            input.charCodeAt(closePos) === 13)
        ) {
          closePos += 1
        }
        if (closePos < len && input.charCodeAt(closePos) === 62) {
          const stack = openStacks.get(parsed.name)
          if (stack && stack.length > 0) {
            const openStart = stack.pop()!
            pushMergedIntervalLinear(merged, openStart, closePos + 1)
          }
          pos = closePos + 1
          continue
        }
      }
      pos = lt + 1
      continue
    }

    // Opening or self-closing tag `<tagName ...>`
    const parsed = readAsciiLowerTagName(input, lt + 1)
    if (parsed && isStrippedTagName(parsed.name)) {
      const scan = findXmlStartTagEnd(input, parsed.end)
      if (scan.kind === 'eof') break
      if (scan.kind === 'lt') {
        pos = scan.index
        continue
      }
      const gt = scan.index
      const isSelfClosing = gt > parsed.end && input.charCodeAt(gt - 1) === 47
      if (isSelfClosing) {
        pushMergedIntervalLinear(merged, lt, gt + 1)
      } else {
        let stack = openStacks.get(parsed.name)
        if (!stack) {
          stack = []
          openStacks.set(parsed.name, stack)
        }
        stack.push(lt)
      }
      pos = gt + 1
      continue
    }

    pos = lt + 1
  }

  return buildStrippedStringFromMerged(input, merged)
}

async function stripInternalXmlBlocksAsync(
  input: string,
  ctrl: CooperativeControl,
): Promise<string> {
  checkCooperativeInterrupt(ctrl)
  if (!input.includes('<')) return input

  const openStacks = new Map<string, number[]>()
  const merged: Array<[number, number]> = []
  let pos = 0
  let lastYieldPos = 0
  const len = input.length

  while (pos < len) {
    if (pos - lastYieldPos >= ASYNC_YIELD_CHAR_INTERVAL) {
      await maybeYield(ctrl, 0, pos - lastYieldPos)
      lastYieldPos = pos
    }
    const lt = input.indexOf('<', pos)
    if (lt === -1) break

    const nextCode = lt + 1 < len ? input.charCodeAt(lt + 1) : undefined
    if (nextCode === 47) {
      const parsed = readAsciiLowerTagName(input, lt + 2)
      if (parsed && isStrippedTagName(parsed.name)) {
        let closePos = parsed.end
        while (
          closePos < len &&
          (input.charCodeAt(closePos) === 32 ||
            input.charCodeAt(closePos) === 9 ||
            input.charCodeAt(closePos) === 10 ||
            input.charCodeAt(closePos) === 13)
        ) {
          closePos += 1
        }
        if (closePos < len && input.charCodeAt(closePos) === 62) {
          const stack = openStacks.get(parsed.name)
          if (stack && stack.length > 0) {
            const openStart = stack.pop()!
            pushMergedIntervalLinear(merged, openStart, closePos + 1)
          }
          pos = closePos + 1
          continue
        }
      }
      pos = lt + 1
      continue
    }

    const parsed = readAsciiLowerTagName(input, lt + 1)
    if (parsed && isStrippedTagName(parsed.name)) {
      const scan = await findXmlStartTagEndAsync(input, parsed.end, ctrl)
      if (scan.kind === 'eof') break
      if (scan.kind === 'lt') {
        pos = scan.index
        continue
      }
      const gt = scan.index
      const isSelfClosing = gt > parsed.end && input.charCodeAt(gt - 1) === 47
      if (isSelfClosing) {
        pushMergedIntervalLinear(merged, lt, gt + 1)
      } else {
        let stack = openStacks.get(parsed.name)
        if (!stack) {
          stack = []
          openStacks.set(parsed.name, stack)
        }
        stack.push(lt)
      }
      pos = gt + 1
      continue
    }

    pos = lt + 1
  }

  checkCooperativeInterrupt(ctrl)
  return buildStrippedStringFromMerged(input, merged)
}

// Linear-time ANSI escape strippers (CSI, OSC, 2-byte ESC) applied before binary detection
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const ANSI_ESC_TWO_BYTE_RE = /\x1b[@-Z\\-_]/g

// Exclude \t (0x09), \n (0x0A), \v (0x0B), \f (0x0C), \r (0x0D) — valid ECMAScript /\s/ whitespace
const BINARY_CONTROL_RE = /[\x00-\x08\x0E-\x1F\x7F]/g

function isControlByteCode(c: number): boolean {
  return (c >= 0 && c <= 8) || (c >= 14 && c <= 31) || c === 127
}

function isOpaqueTokenCharCode(c: number): boolean {
  return (
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    (c >= 48 && c <= 57) || // 0-9
    c === 43 || // +
    c === 47 || // /
    c === 61 || // =
    c === 95 || // _
    c === 45 // -
  )
}

function isHexCharCode(c: number): boolean {
  return (
    (c >= 48 && c <= 57) || // 0-9
    (c >= 65 && c <= 70) || // A-F
    (c >= 97 && c <= 102) // a-f
  )
}

function isDataUriMimeCharCode(c: number): boolean {
  return (
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    (c >= 48 && c <= 57) || // 0-9
    c === 46 || // .
    c === 43 || // +
    c === 47 || // /
    c === 95 || // _
    c === 45 // -
  )
}

function matchAnsiEscapeLengthAt(input: string, pos: number): number {
  const len = input.length
  if (pos + 1 >= len) return 0
  const next = input.charCodeAt(pos + 1)
  if (next === 91) {
    // CSI: \x1b\[[0-?]*[ -/]*[@-~]
    let i = pos + 2
    while (i < len) {
      const c = input.charCodeAt(i)
      if (c >= 0x30 && c <= 0x3f) i += 1
      else break
    }
    while (i < len) {
      const c = input.charCodeAt(i)
      if (c >= 0x20 && c <= 0x2f) i += 1
      else break
    }
    if (i < len) {
      const c = input.charCodeAt(i)
      if (c >= 0x40 && c <= 0x7e) return i - pos + 1
    }
    return 0
  }
  if (next === 93) {
    // OSC: \x1b\][^\x07\x1b]*(?:\x07|\x1b\\)
    let i = pos + 2
    while (i < len) {
      const c = input.charCodeAt(i)
      if (c === 7) return i - pos + 1
      if (c === 0x1b) {
        if (i + 1 < len && input.charCodeAt(i + 1) === 92) return i - pos + 2
        return 0
      }
      i += 1
    }
    return 0
  }
  // 2-byte ESC: \x1b[@-Z\\-_]
  if ((next >= 0x40 && next <= 0x5a) || next === 0x5c || next === 0x5d || next === 0x5e || next === 0x5f) {
    return 2
  }
  return 0
}

function stripAnsiEscapes(input: string): string {
  if (!input.includes('\x1b')) return input
  return input
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_TWO_BYTE_RE, '')
}

async function stripAnsiEscapesAsync(input: string, ctrl: CooperativeControl): Promise<string> {
  checkCooperativeInterrupt(ctrl)
  if (!input.includes('\x1b')) return input
  const len = input.length
  const parts: string[] = []
  let cursor = 0
  let pos = 0
  let lastYieldPos = 0

  while (pos < len) {
    if (pos - lastYieldPos >= ASYNC_YIELD_CHAR_INTERVAL) {
      await maybeYield(ctrl, 0, pos - lastYieldPos)
      lastYieldPos = pos
    }
    const esc = input.indexOf('\x1b', pos)
    if (esc === -1) break
    const matchLen = matchAnsiEscapeLengthAt(input, esc)
    if (matchLen > 0) {
      if (esc > cursor) parts.push(input.slice(cursor, esc))
      cursor = esc + matchLen
      pos = cursor
    } else {
      pos = esc + 1
    }
  }
  if (cursor === 0) return input
  if (cursor < len) parts.push(input.slice(cursor))
  return parts.join('')
}

function matchDataUriBase64EndAt(input: string, start: number): number {
  // Matches `data:[a-zA-Z0-9.+/_-]{1,80};base64,[A-Za-z0-9+/=_-]{64,}`
  const len = input.length
  let i = start + 5 // after `data:`
  let mimeLen = 0
  while (i < len && mimeLen < 80 && isDataUriMimeCharCode(input.charCodeAt(i))) {
    i += 1
    mimeLen += 1
  }
  if (mimeLen === 0 || !input.startsWith(';base64,', i)) return -1
  const payloadStart = i + 8
  let j = payloadStart
  while (j < len && isOpaqueTokenCharCode(input.charCodeAt(j))) {
    j += 1
  }
  return j - payloadStart >= 64 ? j : -1
}

function stripDataUriBase64(input: string): string {
  if (!input.includes(';base64,')) return input
  const len = input.length
  let parts: string[] | undefined
  let cursor = 0
  let pos = 0
  while (pos < len) {
    const idx = input.indexOf('data:', pos)
    if (idx === -1) break
    const end = matchDataUriBase64EndAt(input, idx)
    if (end !== -1) {
      parts ??= []
      if (idx > cursor) parts.push(input.slice(cursor, idx))
      parts.push(`[omitted base64 data URI (${String(end - idx)} chars)]`)
      cursor = end
      pos = end
    } else {
      pos = idx + 5
    }
  }
  if (!parts) return input
  if (cursor < len) parts.push(input.slice(cursor))
  return parts.join('')
}

async function stripDataUriBase64Async(input: string, ctrl: CooperativeControl): Promise<string> {
  checkCooperativeInterrupt(ctrl)
  if (!input.includes(';base64,')) return input
  const len = input.length
  let parts: string[] | undefined
  let cursor = 0
  let pos = 0
  let lastYieldPos = 0

  while (pos < len) {
    if (pos - lastYieldPos >= ASYNC_YIELD_CHAR_INTERVAL) {
      await maybeYield(ctrl, 0, pos - lastYieldPos)
      lastYieldPos = pos
    }
    const idx = input.indexOf('data:', pos)
    if (idx === -1) break
    // Inline scan with yielding inside huge base64 data URIs
    let i = idx + 5
    let mimeLen = 0
    while (i < len && mimeLen < 80 && isDataUriMimeCharCode(input.charCodeAt(i))) {
      i += 1
      mimeLen += 1
    }
    if (mimeLen > 0 && input.startsWith(';base64,', i)) {
      const payloadStart = i + 8
      let j = payloadStart
      while (j < len && isOpaqueTokenCharCode(input.charCodeAt(j))) {
        j += 1
        if (j - lastYieldPos >= ASYNC_YIELD_CHAR_INTERVAL) {
          await maybeYield(ctrl, 0, j - lastYieldPos)
          lastYieldPos = j
        }
      }
      if (j - payloadStart >= 64) {
        parts ??= []
        if (idx > cursor) parts.push(input.slice(cursor, idx))
        parts.push(`[omitted base64 data URI (${String(j - idx)} chars)]`)
        cursor = j
        pos = j
        continue
      }
    }
    pos = idx + 5
  }
  if (!parts) return input
  if (cursor < len) parts.push(input.slice(cursor))
  return parts.join('')
}

function isBase64OrBinaryStats(
  tokenLen: number,
  allHex: boolean,
  hasUpper: boolean,
  hasLower: boolean,
  hasDigit: boolean,
  endsWithEq: boolean,
): boolean {
  if (tokenLen < 256) return false
  if (allHex) return true
  if (hasUpper && hasLower && hasDigit) return true
  return endsWithEq && (hasUpper || hasLower) && hasDigit
}

function stripLongOpaqueTokens(input: string): string {
  const len = input.length
  if (len < 256) return input
  let parts: string[] | undefined
  let cursor = 0
  let i = 0

  while (i < len) {
    const code = input.charCodeAt(i)
    if (!isOpaqueTokenCharCode(code)) {
      i += 1
      continue
    }
    const start = i
    let allHex = true
    let hasUpper = false
    let hasLower = false
    let hasDigit = false
    let lastCode = code
    while (i < len) {
      const c = input.charCodeAt(i)
      if (!isOpaqueTokenCharCode(c)) break
      lastCode = c
      if (allHex && !isHexCharCode(c)) allHex = false
      if (c >= 65 && c <= 90) hasUpper = true
      else if (c >= 97 && c <= 122) hasLower = true
      else if (c >= 48 && c <= 57) hasDigit = true
      i += 1
    }
    const tokenLen = i - start
    if (isBase64OrBinaryStats(tokenLen, allHex, hasUpper, hasLower, hasDigit, lastCode === 61)) {
      parts ??= []
      if (start > cursor) parts.push(input.slice(cursor, start))
      parts.push(`[omitted base64/binary payload (${String(tokenLen)} chars)]`)
      cursor = i
    }
  }

  if (!parts) return input
  if (cursor < len) parts.push(input.slice(cursor))
  return parts.join('')
}

async function stripLongOpaqueTokensAsync(
  input: string,
  ctrl: CooperativeControl,
): Promise<string> {
  checkCooperativeInterrupt(ctrl)
  const len = input.length
  if (len < 256) return input
  let parts: string[] | undefined
  let cursor = 0
  let i = 0
  let lastYieldPos = 0

  while (i < len) {
    if (i - lastYieldPos >= ASYNC_YIELD_CHAR_INTERVAL) {
      await maybeYield(ctrl, 0, i - lastYieldPos)
      lastYieldPos = i
    }
    const code = input.charCodeAt(i)
    if (!isOpaqueTokenCharCode(code)) {
      i += 1
      continue
    }
    const start = i
    let allHex = true
    let hasUpper = false
    let hasLower = false
    let hasDigit = false
    let lastCode = code
    while (i < len) {
      if (i - lastYieldPos >= ASYNC_YIELD_CHAR_INTERVAL) {
        await maybeYield(ctrl, 0, i - lastYieldPos)
        lastYieldPos = i
      }
      const c = input.charCodeAt(i)
      if (!isOpaqueTokenCharCode(c)) break
      lastCode = c
      if (allHex && !isHexCharCode(c)) allHex = false
      if (c >= 65 && c <= 90) hasUpper = true
      else if (c >= 97 && c <= 122) hasLower = true
      else if (c >= 48 && c <= 57) hasDigit = true
      i += 1
    }
    const tokenLen = i - start
    if (isBase64OrBinaryStats(tokenLen, allHex, hasUpper, hasLower, hasDigit, lastCode === 61)) {
      parts ??= []
      if (start > cursor) parts.push(input.slice(cursor, start))
      parts.push(`[omitted base64/binary payload (${String(tokenLen)} chars)]`)
      cursor = i
    }
  }

  if (!parts) return input
  if (cursor < len) parts.push(input.slice(cursor))
  return parts.join('')
}

function normalizeLineBreaks(input: string): string {
  if (!input.includes('\r') && !input.includes('\n\n\n')) return input.trim()
  return input.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

async function normalizeLineBreaksAsync(
  input: string,
  ctrl: CooperativeControl,
): Promise<string> {
  checkCooperativeInterrupt(ctrl)
  if (!input.includes('\r') && !input.includes('\n\n\n')) return input.trim()
  const len = input.length
  const parts: string[] = []
  let runStart = 0
  let consecutiveNewlines = 0
  let lastYieldPos = 0

  for (let i = 0; i < len; i += 1) {
    if (i - lastYieldPos >= ASYNC_YIELD_CHAR_INTERVAL) {
      await maybeYield(ctrl, 0, i - lastYieldPos)
      lastYieldPos = i
    }
    const c = input.charCodeAt(i)
    if (c === 13 && i + 1 < len && input.charCodeAt(i + 1) === 10) {
      // Skip `\r` of `\r\n` (keeping `\n` on next iteration)
      if (i > runStart) parts.push(input.slice(runStart, i))
      runStart = i + 1
      continue
    }
    if (c === 10) {
      consecutiveNewlines += 1
      if (consecutiveNewlines > 2) {
        if (i > runStart) parts.push(input.slice(runStart, i))
        runStart = i + 1
      }
    } else {
      consecutiveNewlines = 0
    }
  }
  if (runStart < len) parts.push(input.slice(runStart))
  return parts.join('').trim()
}

/**
 * Strip ANSI escape sequences, embedded internal XML tags, base64 data URIs,
 * huge raw base64/binary payloads, and raw control bytes from text.
 */
export function sanitizeHistoryText(raw: string): string {
  if (raw.length === 0) return ''

  // Strip ANSI terminal escape sequences FIRST so colored CLI logs aren't misclassified as binary
  const ansiClean = stripAnsiEscapes(raw)

  let controlCount = 0
  for (let i = 0; i < ansiClean.length; i += 1) {
    if (isControlByteCode(ansiClean.charCodeAt(i))) {
      controlCount += 1
    }
  }
  if (ansiClean.length >= 64 && (controlCount >= 16 || controlCount / ansiClean.length >= 0.05)) {
    return `[omitted binary payload (${String(ansiClean.length)} chars)]`
  }

  let text = controlCount > 0 ? ansiClean.replace(BINARY_CONTROL_RE, '') : ansiClean
  text = stripInternalXmlBlocks(text)
  text = stripDataUriBase64(text)
  text = stripLongOpaqueTokens(text)
  return normalizeLineBreaks(text)
}

/**
 * Cooperative async equivalent of `sanitizeHistoryText` that yields every ~32KB
 * *inside* large single strings so `AbortSignal` and `timeoutMs` interrupt promptly.
 */
async function sanitizeHistoryTextAsync(
  raw: string,
  ctrl: CooperativeControl,
): Promise<string> {
  checkCooperativeInterrupt(ctrl)
  if (raw.length === 0) return ''
  if (raw.length <= ASYNC_YIELD_CHAR_INTERVAL) {
    return sanitizeHistoryText(raw)
  }

  const ansiClean = await stripAnsiEscapesAsync(raw, ctrl)

  let controlCount = 0
  for (let start = 0; start < ansiClean.length; start += ASYNC_YIELD_CHAR_INTERVAL) {
    const end = Math.min(ansiClean.length, start + ASYNC_YIELD_CHAR_INTERVAL)
    for (let i = start; i < end; i += 1) {
      if (isControlByteCode(ansiClean.charCodeAt(i))) {
        controlCount += 1
      }
    }
    await maybeYield(ctrl, 0, end - start)
  }

  if (ansiClean.length >= 64 && (controlCount >= 16 || controlCount / ansiClean.length >= 0.05)) {
    return `[omitted binary payload (${String(ansiClean.length)} chars)]`
  }

  let text: string
  if (controlCount > 0) {
    const cleanedChunks: string[] = []
    for (let start = 0; start < ansiClean.length; start += ASYNC_YIELD_CHAR_INTERVAL) {
      const end = Math.min(ansiClean.length, start + ASYNC_YIELD_CHAR_INTERVAL)
      cleanedChunks.push(ansiClean.slice(start, end).replace(BINARY_CONTROL_RE, ''))
      await maybeYield(ctrl, 0, end - start)
    }
    text = cleanedChunks.join('')
  } else {
    text = ansiClean
  }

  text = await stripInternalXmlBlocksAsync(text, ctrl)
  text = await stripDataUriBase64Async(text, ctrl)
  text = await stripLongOpaqueTokensAsync(text, ctrl)
  return normalizeLineBreaksAsync(text, ctrl)
}

const MAX_TOOL_ARGS_JSON_DEPTH = 32

function sanitizeJsonValueSync(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return sanitizeHistoryText(value)
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_TOOL_ARGS_JSON_DEPTH) return '[omitted nested value]'
  if (Array.isArray(value)) {
    return value.map(item => sanitizeJsonValueSync(item, depth + 1))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const cleanKey = sanitizeHistoryText(k)
    const cleanVal = sanitizeJsonValueSync(v, depth + 1)
    Object.defineProperty(out, cleanKey, {
      value: cleanVal,
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return out
}

async function sanitizeJsonValueAsync(
  value: unknown,
  ctrl: CooperativeControl,
  depth = 0,
): Promise<unknown> {
  if (typeof value === 'string') return sanitizeHistoryTextAsync(value, ctrl)
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_TOOL_ARGS_JSON_DEPTH) return '[omitted nested value]'
  await maybeYield(ctrl, 1, 0)
  if (Array.isArray(value)) {
    const out: unknown[] = []
    for (const item of value) {
      out.push(await sanitizeJsonValueAsync(item, ctrl, depth + 1))
    }
    return out
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const cleanKey = await sanitizeHistoryTextAsync(k, ctrl)
    const cleanVal = await sanitizeJsonValueAsync(v, ctrl, depth + 1)
    Object.defineProperty(out, cleanKey, {
      value: cleanVal,
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return out
}

/**
 * Safely render a compact preview for a `tool-call` block's JSON `arguments`:
 * parse JSON first so JSON-escaped quotes inside strings (e.g. `\"`) decode before
 * XML/base64 sanitization, then re-serialize & truncate. If `JSON.parse` fails,
 * omit the unreliable raw preview rather than risking leaking unparsed hidden XML.
 */
function sanitizeToolCallArgsPreview(rawArgs: string): string {
  const trimmed = rawArgs.trim()
  if (trimmed.length === 0) return ''
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return ''
  }
  const sanitized = sanitizeJsonValueSync(parsed)
  const serialized = JSON.stringify(sanitized)
  if (typeof serialized !== 'string') return ''
  const compact = serialized.replace(/\s+/g, ' ').trim()
  return compact.length > TOOL_CALL_ARGS_MAX_CHARS
    ? `${safeSlice(compact, 0, TOOL_CALL_ARGS_MAX_CHARS - 1)}…`
    : compact
}

async function sanitizeToolCallArgsPreviewAsync(
  rawArgs: string,
  ctrl: CooperativeControl,
): Promise<string> {
  checkCooperativeInterrupt(ctrl)
  const trimmed = rawArgs.trim()
  if (trimmed.length === 0) return ''
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return ''
  }
  const sanitized = await sanitizeJsonValueAsync(parsed, ctrl)
  checkCooperativeInterrupt(ctrl)
  const serialized = JSON.stringify(sanitized)
  if (typeof serialized !== 'string') return ''
  const compact = serialized.replace(/\s+/g, ' ').trim()
  return compact.length > TOOL_CALL_ARGS_MAX_CHARS
    ? `${safeSlice(compact, 0, TOOL_CALL_ARGS_MAX_CHARS - 1)}…`
    : compact
}

function formatByteSize(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${String(Math.round(bytes))} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Extract denoised text from a message's content blocks, coalescing contiguous `text`
 * blocks (ignoring interleaved `reasoning`/`thinking` blocks) so XML tags spanning
 * multiple text chunks are stripped cleanly.
 */
function extractBlocksText(
  blocks: readonly ContentBlock[] | undefined,
  options: { readonly includeToolCalls: boolean },
): { readonly text: string; readonly scannedChars: number } {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return { text: '', scannedChars: 0 }
  }
  const parts: string[] = []
  let textBuffer = ''
  let scannedChars = 0

  const flushTextBuffer = (): void => {
    if (textBuffer.length === 0) return
    scannedChars += textBuffer.length
    const cleaned = sanitizeHistoryText(textBuffer)
    textBuffer = ''
    if (cleaned.length > 0) parts.push(cleaned)
  }

  for (const rawBlock of blocks) {
    if (!rawBlock || typeof rawBlock !== 'object') continue
    const block = rawBlock as {
      readonly type?: string
      readonly text?: unknown
      readonly name?: unknown
      readonly arguments?: unknown
      readonly attachment?: {
        readonly name?: unknown
        readonly mimeType?: unknown
        readonly bytes?: unknown
      }
    }
    const blockType = block.type
    if (
      blockType === 'reasoning' ||
      blockType === 'thinking' ||
      blockType === 'thought' ||
      blockType === 'tool-addition' ||
      blockType === 'tool-removal'
    ) {
      continue
    }

    if (blockType === 'text') {
      if (typeof block.text === 'string' && block.text.length > 0) {
        textBuffer += block.text
      }
      continue
    }

    flushTextBuffer()

    if (blockType === 'image') {
      const nameVal =
        typeof block.attachment?.name === 'string' && block.attachment.name.trim().length > 0
          ? block.attachment.name.trim()
          : typeof block.attachment?.mimeType === 'string' && block.attachment.mimeType.trim().length > 0
            ? block.attachment.mimeType.trim()
            : 'image'
      parts.push(`[image: ${nameVal}]`)
      continue
    }

    if (blockType === 'file') {
      const nameVal =
        typeof block.attachment?.name === 'string' && block.attachment.name.trim().length > 0
          ? block.attachment.name.trim()
          : 'file'
      const sizeStr = formatByteSize(
        typeof block.attachment?.bytes === 'number' ? block.attachment.bytes : undefined,
      )
      parts.push(sizeStr ? `[file: ${nameVal} (${sizeStr})]` : `[file: ${nameVal}]`)
      continue
    }

    if (blockType === 'tool-call' && options.includeToolCalls) {
      const toolName = typeof block.name === 'string' ? block.name.trim() : ''
      if (!toolName || toolName === SESSION_HISTORY_LOOKUP_TOOL_NAME) continue
      const displayName = formatDisplayToolName(toolName)
      const rawArgs = typeof block.arguments === 'string' ? block.arguments : ''
      scannedChars += rawArgs.length
      const compactArgs = sanitizeToolCallArgsPreview(rawArgs)
      parts.push(compactArgs ? `[tool_call: ${displayName}(${compactArgs})]` : `[tool_call: ${displayName}]`)
    }
  }

  flushTextBuffer()
  return { text: parts.join('\n').trim(), scannedChars }
}

async function extractBlocksTextAsync(
  blocks: readonly ContentBlock[] | undefined,
  options: { readonly includeToolCalls: boolean },
  ctrl: CooperativeControl,
): Promise<{ readonly text: string; readonly scannedChars: number }> {
  checkCooperativeInterrupt(ctrl)
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return { text: '', scannedChars: 0 }
  }
  const parts: string[] = []
  const textChunks: string[] = []
  let textBufferLen = 0
  let scannedChars = 0

  const flushTextBuffer = async (): Promise<void> => {
    if (textBufferLen === 0) return
    const combined = textChunks.length === 1 ? textChunks[0]! : textChunks.join('')
    textChunks.length = 0
    textBufferLen = 0
    scannedChars += combined.length
    const cleaned = await sanitizeHistoryTextAsync(combined, ctrl)
    if (cleaned.length > 0) parts.push(cleaned)
  }

  for (const rawBlock of blocks) {
    if (!rawBlock || typeof rawBlock !== 'object') continue
    const block = rawBlock as {
      readonly type?: string
      readonly text?: unknown
      readonly name?: unknown
      readonly arguments?: unknown
      readonly attachment?: {
        readonly name?: unknown
        readonly mimeType?: unknown
        readonly bytes?: unknown
      }
    }
    const blockType = block.type
    if (
      blockType === 'reasoning' ||
      blockType === 'thinking' ||
      blockType === 'thought' ||
      blockType === 'tool-addition' ||
      blockType === 'tool-removal'
    ) {
      continue
    }

    if (blockType === 'text') {
      if (typeof block.text === 'string' && block.text.length > 0) {
        textChunks.push(block.text)
        textBufferLen += block.text.length
      }
      continue
    }

    await flushTextBuffer()

    if (blockType === 'image') {
      const nameVal =
        typeof block.attachment?.name === 'string' && block.attachment.name.trim().length > 0
          ? block.attachment.name.trim()
          : typeof block.attachment?.mimeType === 'string' && block.attachment.mimeType.trim().length > 0
            ? block.attachment.mimeType.trim()
            : 'image'
      parts.push(`[image: ${nameVal}]`)
      continue
    }

    if (blockType === 'file') {
      const nameVal =
        typeof block.attachment?.name === 'string' && block.attachment.name.trim().length > 0
          ? block.attachment.name.trim()
          : 'file'
      const sizeStr = formatByteSize(
        typeof block.attachment?.bytes === 'number' ? block.attachment.bytes : undefined,
      )
      parts.push(sizeStr ? `[file: ${nameVal} (${sizeStr})]` : `[file: ${nameVal}]`)
      continue
    }

    if (blockType === 'tool-call' && options.includeToolCalls) {
      const toolName = typeof block.name === 'string' ? block.name.trim() : ''
      if (!toolName || toolName === SESSION_HISTORY_LOOKUP_TOOL_NAME) continue
      const displayName = formatDisplayToolName(toolName)
      const rawArgs = typeof block.arguments === 'string' ? block.arguments : ''
      scannedChars += rawArgs.length
      const compactArgs = await sanitizeToolCallArgsPreviewAsync(rawArgs, ctrl)
      parts.push(compactArgs ? `[tool_call: ${displayName}(${compactArgs})]` : `[tool_call: ${displayName}]`)
    }
  }

  await flushTextBuffer()
  return { text: parts.join('\n').trim(), scannedChars }
}

function readSessionEventsSafe(session: Session): readonly SessionEvent[] {
  const maybe = session as unknown as {
    snapshotEvents?: () => readonly SessionEvent[]
    eventAt?: (seq: SessionSeq) => SessionEvent | undefined
    seq?: number
  }
  if (typeof maybe.snapshotEvents === 'function') {
    return maybe.snapshotEvents()
  }
  if (typeof maybe.eventAt === 'function' && typeof maybe.seq === 'number' && maybe.seq > 0) {
    const collected: SessionEvent[] = []
    for (let i = 0; i < maybe.seq; i += 1) {
      const ev = maybe.eventAt(SessionSeq(i))
      if (ev !== undefined) collected.push(ev)
    }
    return collected
  }
  return []
}

function isCompactionReplacementEvent(event: SessionEvent): boolean {
  if (event.type !== 'user/message') return false
  if (!isReplacementSurfaceEvent(event)) return false
  const source = (event.data as { readonly source?: { readonly kind?: unknown } } | undefined)?.source
  return source?.kind === 'compact-checkpoint'
}

interface PendingToolCallEntry {
  readonly id: number
  readonly callId: string
  readonly name: string
  readonly scopeKey: string
  callSeq?: number
}

interface ReplayPassResult {
  readonly eventBySeq: Map<number, SessionEvent>
  readonly surfaceOrder: number[]
  readonly liveSurfaceSeqs: Set<number>
  readonly compactionReplacements: Map<number, readonly number[]>
  readonly compactionCheckpointSeqs: Set<number>
  readonly turnBySeq: Map<number, number>
  readonly toolNameByResultSeq: Map<number, string>
  readonly inheritedOriginBySeq: Map<number, boolean>
}

function removeCallEntryById(queue: PendingToolCallEntry[] | undefined, entryId: number): void {
  if (!queue || queue.length === 0) return
  const idx = queue.findIndex(item => item.id === entryId)
  if (idx >= 0) queue.splice(idx, 1)
}

function pushCallEntryToMapQueue(
  map: Map<string, PendingToolCallEntry[]>,
  key: string,
  entry: PendingToolCallEntry,
): void {
  let queue = map.get(key)
  if (!queue) {
    queue = []
    map.set(key, queue)
  }
  queue.push(entry)
}

function stepReplayEvent(
  session: Session,
  ev: SessionEvent,
  state: {
    currentTurn: number | undefined
    nextCallEntryId: number
    readonly eventBySeq: Map<number, SessionEvent>
    readonly surfaceOrder: number[]
    readonly compactionReplacements: Map<number, readonly number[]>
    readonly compactionCheckpointSeqs: Set<number>
    readonly turnBySeq: Map<number, number>
    readonly toolNameByResultSeq: Map<number, string>
    readonly inheritedOriginBySeq: Map<number, boolean>
    readonly toolCallBySeq: Map<number, PendingToolCallEntry>
    readonly scopedCallQueuesByKey: Map<string, PendingToolCallEntry[]>
    readonly unmatchedAssistantCallsByKey: Map<string, PendingToolCallEntry[]>
    readonly openCallsByCallId: Map<string, PendingToolCallEntry[]>
  },
): void {
  const seqNum = Number(ev.seq)
  state.eventBySeq.set(seqNum, ev)

  const registerToolCall = (
    turn: number | undefined,
    step: number | undefined,
    callId: string,
    toolName: string,
    origin: 'assistant' | 'tool-call',
    callSeq?: number,
  ): PendingToolCallEntry => {
    const scopeKey = `${String(turn ?? -1)}:${String(step ?? -1)}:${callId}`
    if (origin === 'assistant') {
      const entry: PendingToolCallEntry = {
        id: state.nextCallEntryId,
        callId,
        name: toolName,
        scopeKey,
      }
      state.nextCallEntryId += 1
      pushCallEntryToMapQueue(state.scopedCallQueuesByKey, scopeKey, entry)
      pushCallEntryToMapQueue(state.unmatchedAssistantCallsByKey, scopeKey, entry)
      pushCallEntryToMapQueue(state.openCallsByCallId, callId, entry)
      return entry
    }
    // `tool/call` event: pair with the earliest unmatched `assistant/message` entry for the
    // same `(turn, step, callId)` and `toolName` so its unique slot `id` carries `callSeq`
    // (avoiding both double-enqueueing AND out-of-order cross-deletion across duplicate names).
    const unmatched = state.unmatchedAssistantCallsByKey.get(scopeKey)
    const idx = unmatched ? unmatched.findIndex(item => item.name === toolName) : -1
    if (unmatched && idx >= 0) {
      const paired = unmatched.splice(idx, 1)[0]!
      if (callSeq !== undefined) paired.callSeq = callSeq
      return paired
    }
    const entry: PendingToolCallEntry = {
      id: state.nextCallEntryId,
      callId,
      name: toolName,
      scopeKey,
      ...(callSeq !== undefined ? { callSeq } : {}),
    }
    state.nextCallEntryId += 1
    pushCallEntryToMapQueue(state.scopedCallQueuesByKey, scopeKey, entry)
    pushCallEntryToMapQueue(state.openCallsByCallId, callId, entry)
    return entry
  }

  if (ev.type === 'turn/start') {
    const turnVal = (ev.data as { readonly turn?: unknown } | undefined)?.turn
    if (typeof turnVal === 'number' && Number.isInteger(turnVal)) {
      state.currentTurn = turnVal
    }
    state.openCallsByCallId.clear()
    return
  }

  if (ev.type === 'tool/call') {
    const data = ev.data as {
      readonly turn?: unknown
      readonly step?: unknown
      readonly callId?: unknown
      readonly name?: unknown
    } | undefined
    const turn = typeof data?.turn === 'number' && Number.isInteger(data.turn) ? data.turn : state.currentTurn
    const step = typeof data?.step === 'number' && Number.isInteger(data.step) ? data.step : undefined
    if (typeof data?.callId === 'string' && typeof data.name === 'string' && data.name.trim()) {
      const trimmedName = data.name.trim()
      const entry = registerToolCall(turn, step, data.callId, trimmedName, 'tool-call', seqNum)
      state.toolCallBySeq.set(seqNum, entry)
    }
    return
  }

  if (ev.type === 'assistant/message') {
    const data = ev.data as {
      readonly turn?: unknown
      readonly step?: unknown
      readonly message?: { readonly content?: readonly ContentBlock[] }
    } | undefined
    const turn = typeof data?.turn === 'number' && Number.isInteger(data.turn) ? data.turn : state.currentTurn
    const step = typeof data?.step === 'number' && Number.isInteger(data.step) ? data.step : undefined
    if (turn !== undefined) state.turnBySeq.set(seqNum, turn)
    if (Array.isArray(data?.message?.content)) {
      for (const block of data.message.content) {
        if (
          block &&
          typeof block === 'object' &&
          block.type === 'tool-call' &&
          typeof block.id === 'string' &&
          typeof block.name === 'string' &&
          block.name.trim()
        ) {
          registerToolCall(turn, step, block.id, block.name.trim(), 'assistant')
        }
      }
    }
  } else if (ev.type === 'tool/result') {
    const data = ev.data as { readonly turn?: unknown } | undefined
    const turn = typeof data?.turn === 'number' && Number.isInteger(data.turn) ? data.turn : state.currentTurn
    if (turn !== undefined) state.turnBySeq.set(seqNum, turn)
  } else if (ev.type === 'user/message' && state.currentTurn !== undefined) {
    state.turnBySeq.set(seqNum, state.currentTurn)
  }

  if (!isSurfaceEvent(ev)) return

  const isOwn = isOwnEventSeq(session, seqNum)

  if (ev.surfaceOp === 'append') {
    state.surfaceOrder.push(seqNum)
    state.inheritedOriginBySeq.set(seqNum, !isOwn)

    if (ev.type === 'tool/result') {
      const data = ev.data as {
        readonly turn?: unknown
        readonly step?: unknown
        readonly message?: { readonly toolCallId?: unknown }
      } | undefined
      const callId = typeof data?.message?.toolCallId === 'string' ? data.message.toolCallId : undefined
      const turn = typeof data?.turn === 'number' && Number.isInteger(data.turn) ? data.turn : state.currentTurn
      const step = typeof data?.step === 'number' && Number.isInteger(data.step) ? data.step : undefined
      const scopeKey = callId !== undefined ? `${String(turn ?? -1)}:${String(step ?? -1)}:${callId}` : undefined

      let resolvedName: string | undefined

      // 1. FIRST: resolve explicit `tool/call` event referenced by `sourceEventSeqs` and remove
      //    THAT EXACT call record by `entry.id` (exact even when `[read, lookup, read]` settle
      //    out of order mixing explicit refs and FIFO fallbacks).
      const srcSeqs = (ev as { readonly sourceEventSeqs?: readonly SessionSeq[] }).sourceEventSeqs
      if (Array.isArray(srcSeqs)) {
        for (const srcSeq of srcSeqs) {
          const rec = state.toolCallBySeq.get(Number(srcSeq))
          if (rec && (callId === undefined || rec.callId === callId)) {
            resolvedName = rec.name
            removeCallEntryById(state.scopedCallQueuesByKey.get(rec.scopeKey), rec.id)
            removeCallEntryById(state.openCallsByCallId.get(rec.callId), rec.id)
            break
          }
        }
      }

      // 2. Fallback when no explicit `sourceEventSeqs` -> `tool/call` ref exists:
      //    consume from the per-(turn, step, callId) FIFO queue, then per-callId FIFO queue.
      if (resolvedName === undefined && callId !== undefined) {
        const scopedQueue = scopeKey !== undefined ? state.scopedCallQueuesByKey.get(scopeKey) : undefined
        const openQueue = state.openCallsByCallId.get(callId)
        if (scopedQueue && scopedQueue.length > 0) {
          const shifted = scopedQueue.shift()!
          resolvedName = shifted.name
          removeCallEntryById(openQueue, shifted.id)
        } else if (openQueue && openQueue.length > 0) {
          const shifted = openQueue.shift()!
          resolvedName = shifted.name
          removeCallEntryById(state.scopedCallQueuesByKey.get(shifted.scopeKey), shifted.id)
        }
      }

      if (resolvedName !== undefined) {
        state.toolNameByResultSeq.set(seqNum, resolvedName)
      }
    }
    return
  }

  if (isReplacementSurfaceEvent(ev)) {
    const startNum = Number(ev.surfaceOp.startSeq)
    const endNum = Number(ev.surfaceOp.endSeq)
    const startIdx = state.surfaceOrder.indexOf(startNum)
    const endIdx = state.surfaceOrder.indexOf(endNum)
    // Strict DSH surface semantics: ignore malformed/unmatched replacement ranges without fallback.
    if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
      return
    }
    const removed = state.surfaceOrder.slice(startIdx, endIdx + 1)
    state.surfaceOrder.splice(startIdx, endIdx - startIdx + 1, seqNum)

    if (isCompactionReplacementEvent(ev)) {
      state.compactionCheckpointSeqs.add(seqNum)
      state.compactionReplacements.set(seqNum, removed)
      state.inheritedOriginBySeq.set(seqNum, !isOwn)
    } else if (ev.type === 'tool/result') {
      // Propagate both inherited provenance and resolved toolName across tool-result-pruner rewrites.
      const anyRemovedInherited = removed.some(r => state.inheritedOriginBySeq.get(r) === true)
      state.inheritedOriginBySeq.set(seqNum, !isOwn || anyRemovedInherited)

      let propagatedName: string | undefined
      for (const r of removed) {
        const candidate = state.toolNameByResultSeq.get(r)
        if (candidate !== undefined) {
          propagatedName = candidate
          break
        }
      }
      if (propagatedName === undefined) {
        const srcSeqs = (ev as { readonly sourceEventSeqs?: readonly SessionSeq[] }).sourceEventSeqs
        const data = ev.data as {
          readonly turn?: unknown
          readonly step?: unknown
          readonly message?: { readonly toolCallId?: unknown }
        } | undefined
        const callId = typeof data?.message?.toolCallId === 'string' ? data.message.toolCallId : undefined
        if (Array.isArray(srcSeqs)) {
          for (const srcSeq of srcSeqs) {
            const fromResult = state.toolNameByResultSeq.get(Number(srcSeq))
            if (fromResult !== undefined) {
              propagatedName = fromResult
              break
            }
            const fromCall = state.toolCallBySeq.get(Number(srcSeq))
            if (fromCall && (callId === undefined || fromCall.callId === callId)) {
              propagatedName = fromCall.name
              break
            }
          }
        }
        if (propagatedName === undefined && callId !== undefined) {
          const turn = typeof data?.turn === 'number' && Number.isInteger(data.turn) ? data.turn : state.currentTurn
          const step = typeof data?.step === 'number' && Number.isInteger(data.step) ? data.step : undefined
          const scopedQueue = state.scopedCallQueuesByKey.get(`${String(turn ?? -1)}:${String(step ?? -1)}:${callId}`)
          propagatedName = scopedQueue?.[0]?.name
        }
      }
      if (propagatedName !== undefined) {
        state.toolNameByResultSeq.set(seqNum, propagatedName)
      }
    } else {
      // Non-compaction surface replacement (e.g. regenerate copy vs local edited prompt).
      // Propagate inherited provenance when a local replacement verbatim-copies an inherited
      // message (e.g. `agent-profile` regenerate on a forked session); genuine user edits with
      // modified content remain local and searchable.
      const isVerbatimInheritedCopy = removed.some(r => {
        if (state.inheritedOriginBySeq.get(r) !== true) return false
        const prevEv = state.eventBySeq.get(r)
        if (!prevEv || prevEv.type !== ev.type) return false
        if (ev.type === 'user/message') {
          const prevContent = (prevEv.data as { readonly content?: unknown } | undefined)?.content
          const curContent = (ev.data as { readonly content?: unknown } | undefined)?.content
          return areJsonLikeValuesEqual(prevContent, curContent)
        }
        if (ev.type === 'assistant/message') {
          const prevContent = (prevEv.data as { readonly message?: { readonly content?: unknown } } | undefined)
            ?.message?.content
          const curContent = (ev.data as { readonly message?: { readonly content?: unknown } } | undefined)
            ?.message?.content
          return areJsonLikeValuesEqual(prevContent, curContent)
        }
        return false
      })
      state.inheritedOriginBySeq.set(seqNum, !isOwn || isVerbatimInheritedCopy)
    }
  }
}

function expandReachableCompactedSeqs(
  session: Session,
  replay: ReplayPassResult,
): { readonly orderedOwnOccludedSeqs: number[]; readonly compactionCount: number } {
  const liveNodes = (session as unknown as { readonly surface?: { readonly nodes?: readonly SessionSeq[] } })
    .surface?.nodes
  const finalSurfaceNodes: number[] = Array.isArray(liveNodes)
    ? liveNodes.map(s => Number(s))
    : replay.surfaceOrder

  const orderedOwnOccludedSeqs: number[] = []
  const visitedCheckpoints = new Set<number>()
  const seenOccluded = new Set<number>()
  let ownCompactionCount = 0

  // Traverse ONLY checkpoints reachable from final live surface nodes, expanding left-to-right in surface order!
  for (const rootSeq of finalSurfaceNodes) {
    if (!replay.compactionCheckpointSeqs.has(rootSeq)) continue
    const stack: number[] = [rootSeq]
    while (stack.length > 0) {
      const nodeSeq = stack.pop()!
      if (replay.compactionCheckpointSeqs.has(nodeSeq)) {
        if (visitedCheckpoints.has(nodeSeq)) continue
        visitedCheckpoints.add(nodeSeq)
        if (isOwnEventSeq(session, nodeSeq)) {
          ownCompactionCount += 1
        }
        const removed = replay.compactionReplacements.get(nodeSeq) ?? []
        for (let i = removed.length - 1; i >= 0; i -= 1) {
          stack.push(removed[i]!)
        }
      } else if (
        !replay.liveSurfaceSeqs.has(nodeSeq) &&
        !seenOccluded.has(nodeSeq) &&
        replay.inheritedOriginBySeq.get(nodeSeq) !== true &&
        isOwnEventSeq(session, nodeSeq)
      ) {
        seenOccluded.add(nodeSeq)
        orderedOwnOccludedSeqs.push(nodeSeq)
      }
    }
  }

  return {
    orderedOwnOccludedSeqs,
    compactionCount: ownCompactionCount,
  }
}

function extractEntryFromEvent(
  seqNum: number,
  replay: ReplayPassResult,
): { readonly entry?: CompactedHistoryEntry; readonly scannedChars: number } {
  const ev = replay.eventBySeq.get(seqNum)
  if (!ev) return { scannedChars: 0 }
  const turn = replay.turnBySeq.get(seqNum)

  if (ev.type === 'user/message') {
    const data = ev.data as {
      readonly source?: { readonly kind?: unknown; readonly form?: unknown }
      readonly content?: readonly ContentBlock[]
    }
    if (isHiddenInternalUserSource(data.source)) return { scannedChars: 0 }
    const { text, scannedChars } = extractBlocksText(data.content, { includeToolCalls: false })
    if (!text) return { scannedChars }
    const sourceKind = typeof data.source?.kind === 'string' ? data.source.kind : undefined
    return {
      scannedChars,
      entry: {
        seq: seqNum,
        time: ev.time,
        ...(turn !== undefined ? { turn } : {}),
        role: 'user',
        ...(sourceKind === 'user-questions' ? { roleDetail: 'answer' } : {}),
        text,
      },
    }
  }

  if (ev.type === 'assistant/message') {
    const data = ev.data as {
      readonly message?: { readonly content?: readonly ContentBlock[] }
    }
    const { text, scannedChars } = extractBlocksText(data.message?.content, { includeToolCalls: true })
    if (!text) return { scannedChars }
    return {
      scannedChars,
      entry: {
        seq: seqNum,
        time: ev.time,
        ...(turn !== undefined ? { turn } : {}),
        role: 'assistant',
        text,
      },
    }
  }

  if (ev.type === 'tool/result') {
    const data = ev.data as {
      readonly message?: {
        readonly toolCallId?: unknown
        readonly content?: readonly ContentBlock[]
        readonly isError?: unknown
      }
      readonly error?: { readonly name?: unknown; readonly code?: unknown }
    }
    const toolName = replay.toolNameByResultSeq.get(seqNum)
    if (toolName === SESSION_HISTORY_LOOKUP_TOOL_NAME) return { scannedChars: 0 }

    const isError = data.message?.isError === true || data.error !== undefined
    const extracted = extractBlocksText(data.message?.content, { includeToolCalls: false })
    let text = extracted.text
    if (!text && data.error) {
      const errName = typeof data.error.name === 'string' ? data.error.name : ''
      const errCode = typeof data.error.code === 'string' ? data.error.code : ''
      text = [errName, errCode].filter(Boolean).join(': ')
    }
    if (!text) return { scannedChars: extracted.scannedChars }

    return {
      scannedChars: extracted.scannedChars,
      entry: {
        seq: seqNum,
        time: ev.time,
        ...(turn !== undefined ? { turn } : {}),
        role: 'tool_result',
        ...(toolName !== undefined ? { toolName } : {}),
        ...(isError ? { isError: true } : {}),
        text,
      },
    }
  }

  return { scannedChars: 0 }
}

async function extractEntryFromEventAsync(
  seqNum: number,
  replay: ReplayPassResult,
  ctrl: CooperativeControl,
): Promise<{ readonly entry?: CompactedHistoryEntry; readonly scannedChars: number }> {
  checkCooperativeInterrupt(ctrl)
  const ev = replay.eventBySeq.get(seqNum)
  if (!ev) return { scannedChars: 0 }
  const turn = replay.turnBySeq.get(seqNum)

  if (ev.type === 'user/message') {
    const data = ev.data as {
      readonly source?: { readonly kind?: unknown; readonly form?: unknown }
      readonly content?: readonly ContentBlock[]
    }
    if (isHiddenInternalUserSource(data.source)) return { scannedChars: 0 }
    const { text, scannedChars } = await extractBlocksTextAsync(
      data.content,
      { includeToolCalls: false },
      ctrl,
    )
    if (!text) return { scannedChars }
    const sourceKind = typeof data.source?.kind === 'string' ? data.source.kind : undefined
    return {
      scannedChars,
      entry: {
        seq: seqNum,
        time: ev.time,
        ...(turn !== undefined ? { turn } : {}),
        role: 'user',
        ...(sourceKind === 'user-questions' ? { roleDetail: 'answer' } : {}),
        text,
      },
    }
  }

  if (ev.type === 'assistant/message') {
    const data = ev.data as {
      readonly message?: { readonly content?: readonly ContentBlock[] }
    }
    const { text, scannedChars } = await extractBlocksTextAsync(
      data.message?.content,
      { includeToolCalls: true },
      ctrl,
    )
    if (!text) return { scannedChars }
    return {
      scannedChars,
      entry: {
        seq: seqNum,
        time: ev.time,
        ...(turn !== undefined ? { turn } : {}),
        role: 'assistant',
        text,
      },
    }
  }

  if (ev.type === 'tool/result') {
    const data = ev.data as {
      readonly message?: {
        readonly toolCallId?: unknown
        readonly content?: readonly ContentBlock[]
        readonly isError?: unknown
      }
      readonly error?: { readonly name?: unknown; readonly code?: unknown }
    }
    const toolName = replay.toolNameByResultSeq.get(seqNum)
    if (toolName === SESSION_HISTORY_LOOKUP_TOOL_NAME) return { scannedChars: 0 }

    const isError = data.message?.isError === true || data.error !== undefined
    const extracted = await extractBlocksTextAsync(
      data.message?.content,
      { includeToolCalls: false },
      ctrl,
    )
    let text = extracted.text
    if (!text && data.error) {
      const errName = typeof data.error.name === 'string' ? data.error.name : ''
      const errCode = typeof data.error.code === 'string' ? data.error.code : ''
      text = [errName, errCode].filter(Boolean).join(': ')
    }
    if (!text) return { scannedChars: extracted.scannedChars }

    return {
      scannedChars: extracted.scannedChars,
      entry: {
        seq: seqNum,
        time: ev.time,
        ...(turn !== undefined ? { turn } : {}),
        role: 'tool_result',
        ...(toolName !== undefined ? { toolName } : {}),
        ...(isError ? { isError: true } : {}),
        text,
      },
    }
  }

  return { scannedChars: 0 }
}

function finalizeCorpus(
  compactionCount: number,
  occludedRawCount: number,
  entries: readonly CompactedHistoryEntry[],
  liveSurfaceSeqs: ReadonlySet<number>,
): CompactedHistoryCorpus {
  if (entries.length === 0) {
    return {
      compactionCount,
      occludedRawCount,
      entries: [],
      liveSurfaceSeqs,
    }
  }
  let minSeq = entries[0]!.seq
  let maxSeq = entries[0]!.seq
  for (let i = 1; i < entries.length; i += 1) {
    const s = entries[i]!.seq
    if (s < minSeq) minSeq = s
    if (s > maxSeq) maxSeq = s
  }
  return {
    compactionCount,
    occludedRawCount,
    entries,
    liveSurfaceSeqs,
    minOccludedSeq: minSeq,
    maxOccludedSeq: maxSeq,
  }
}

function initReplayState() {
  return {
    currentTurn: undefined as number | undefined,
    nextCallEntryId: 1,
    eventBySeq: new Map<number, SessionEvent>(),
    surfaceOrder: [] as number[],
    compactionReplacements: new Map<number, readonly number[]>(),
    compactionCheckpointSeqs: new Set<number>(),
    turnBySeq: new Map<number, number>(),
    toolNameByResultSeq: new Map<number, string>(),
    inheritedOriginBySeq: new Map<number, boolean>(),
    toolCallBySeq: new Map<number, PendingToolCallEntry>(),
    scopedCallQueuesByKey: new Map<string, PendingToolCallEntry[]>(),
    unmatchedAssistantCallsByKey: new Map<string, PendingToolCallEntry[]>(),
    openCallsByCallId: new Map<string, PendingToolCallEntry[]>(),
  }
}

function buildReplayResult(session: Session, state: ReturnType<typeof initReplayState>): ReplayPassResult {
  const liveNodes = (session as unknown as { readonly surface?: { readonly nodes?: readonly SessionSeq[] } })
    .surface?.nodes
  const liveSurfaceSeqs = new Set<number>(
    Array.isArray(liveNodes) ? liveNodes.map(s => Number(s)) : state.surfaceOrder,
  )
  return {
    eventBySeq: state.eventBySeq,
    surfaceOrder: state.surfaceOrder,
    liveSurfaceSeqs,
    compactionReplacements: state.compactionReplacements,
    compactionCheckpointSeqs: state.compactionCheckpointSeqs,
    turnBySeq: state.turnBySeq,
    toolNameByResultSeq: state.toolNameByResultSeq,
    inheritedOriginBySeq: state.inheritedOriginBySeq,
  }
}

/**
 * Synchronous builder for the strictly current-session compacted history corpus.
 */
export function buildCompactedHistoryCorpus(session: Session): CompactedHistoryCorpus {
  const events = readSessionEventsSafe(session)
  const state = initReplayState()
  for (const ev of events) {
    stepReplayEvent(session, ev, state)
  }
  const replay = buildReplayResult(session, state)
  if (replay.compactionReplacements.size === 0) {
    return finalizeCorpus(0, 0, [], replay.liveSurfaceSeqs)
  }
  const { orderedOwnOccludedSeqs, compactionCount } = expandReachableCompactedSeqs(session, replay)
  if (compactionCount === 0 || orderedOwnOccludedSeqs.length === 0) {
    return finalizeCorpus(
      orderedOwnOccludedSeqs.length === 0 ? 0 : compactionCount,
      orderedOwnOccludedSeqs.length,
      [],
      replay.liveSurfaceSeqs,
    )
  }
  const entries: CompactedHistoryEntry[] = []
  for (const seqNum of orderedOwnOccludedSeqs) {
    const { entry } = extractEntryFromEvent(seqNum, replay)
    if (entry) entries.push(entry)
  }
  return finalizeCorpus(compactionCount, orderedOwnOccludedSeqs.length, entries, replay.liveSurfaceSeqs)
}

/**
 * Cooperative async builder yielding periodically (including *inside* huge single
 * messages every ~32KB) so `AbortSignal` and `timeoutMs` deadlines interrupt cleanly.
 */
async function buildCompactedHistoryCorpusAsync(
  session: Session,
  ctrl: CooperativeControl,
): Promise<CompactedHistoryCorpus> {
  checkCooperativeInterrupt(ctrl)
  const events = readSessionEventsSafe(session)
  const state = initReplayState()
  for (const ev of events) {
    stepReplayEvent(session, ev, state)
    await maybeYield(ctrl, 1, 0)
  }
  const replay = buildReplayResult(session, state)
  if (replay.compactionReplacements.size === 0) {
    return finalizeCorpus(0, 0, [], replay.liveSurfaceSeqs)
  }
  const { orderedOwnOccludedSeqs, compactionCount } = expandReachableCompactedSeqs(session, replay)
  if (compactionCount === 0 || orderedOwnOccludedSeqs.length === 0) {
    return finalizeCorpus(
      orderedOwnOccludedSeqs.length === 0 ? 0 : compactionCount,
      orderedOwnOccludedSeqs.length,
      [],
      replay.liveSurfaceSeqs,
    )
  }
  const entries: CompactedHistoryEntry[] = []
  for (const seqNum of orderedOwnOccludedSeqs) {
    const { entry, scannedChars } = await extractEntryFromEventAsync(seqNum, replay, ctrl)
    if (entry) entries.push(entry)
    await maybeYield(ctrl, 1, scannedChars)
  }
  return finalizeCorpus(compactionCount, orderedOwnOccludedSeqs.length, entries, replay.liveSurfaceSeqs)
}

function formatEntryRole(
  entry: CompactedHistoryEntry,
  maxToolNameChars = MAX_DISPLAY_TOOL_NAME_CHARS,
): string {
  if (entry.role === 'user') {
    return entry.roleDetail ? `user (${entry.roleDetail})` : 'user'
  }
  if (entry.role === 'assistant') return 'assistant'
  const toolPart = entry.toolName
    ? ` (${formatDisplayToolName(entry.toolName, maxToolNameChars)})`
    : ''
  const errPart = entry.isError ? ' [error]' : ''
  return `tool_result${toolPart}${errPart}`
}

function formatIsoTime(ms: number): string {
  if (!Number.isFinite(ms)) return 'unknown-time'
  try {
    return new Date(ms).toISOString()
  } catch {
    return 'unknown-time'
  }
}

/**
 * Build a case-folded string alongside an exact mapping from each UTF-16 offset
 * in `folded` back to its UTF-16 offset in `normalized` AND in `rawText`, so
 * length-changing lowercase expansions (e.g. `İ` -> `i\u0307`) never drift snippet
 * or `char_offset` indices.
 */
interface NormalizedSearchView {
  /** Whitespace-collapsed original-case display string (matches `rawIndexAtFlat`). */
  readonly flat: string
  /** Case-folded search string (folded via `foldSearchUnit`). */
  readonly folded: string
  /** Maps each UTF-16 index in `folded` (0..folded.length) to its UTF-16 index in `flat`. */
  readonly flatIndexAtFolded: Int32Array
  /** Maps each UTF-16 index in `flat` (0..flat.length) to its UTF-16 index in `entry.text`. */
  readonly rawIndexAtFlat: Int32Array
}

function buildNormalizedSearchView(entry: CompactedHistoryEntry): NormalizedSearchView {
  const raw = entry.text
  const prefix =
    entry.role === 'tool_result' && entry.toolName
      ? `${formatDisplayToolName(entry.toolName)}: `
      : ''

  // Pass 1: Collapse runs of Unicode `/\s/` whitespace in `raw` while tracking exact `raw` UTF-16 offsets
  const flatParts: string[] = []
  const rawIndexBuf = new Int32Array(prefix.length + raw.length + 1)
  let flatLen = 0

  if (prefix.length > 0) {
    flatParts.push(prefix)
    flatLen = prefix.length
    // `rawIndexBuf[0..prefix.length-1]` is already zero-initialized -> raw offset 0
  }

  let inSpace = false
  let started = false
  let runStart = -1
  for (let i = 0; i < raw.length; i += 1) {
    if (isSearchWhitespaceCode(raw.charCodeAt(i))) {
      if (runStart !== -1) {
        flatParts.push(raw.slice(runStart, i))
        runStart = -1
      }
      if (started && !inSpace) {
        inSpace = true
        flatParts.push(' ')
        rawIndexBuf[flatLen] = i
        flatLen += 1
      }
    } else {
      started = true
      inSpace = false
      if (runStart === -1) runStart = i
      rawIndexBuf[flatLen] = i
      flatLen += 1
    }
  }
  if (runStart !== -1) {
    flatParts.push(raw.slice(runStart, raw.length))
  }
  if (inSpace && flatLen > prefix.length) {
    flatParts.pop()
    flatLen -= 1
  }

  const flat = flatParts.length === 1 ? flatParts[0]! : flatParts.join('')
  rawIndexBuf[flatLen] = raw.length
  const rawIndexAtFlat = rawIndexBuf.subarray(0, flatLen + 1)

  // Pass 2: Build canonically case-folded string with exact UTF-16 offset map back to `flat`
  let allAscii = true
  for (let i = 0; i < flat.length; i += 1) {
    if (flat.charCodeAt(i) > 127) {
      allAscii = false
      break
    }
  }

  if (allAscii) {
    const folded = flat.toLowerCase()
    const flatIndexAtFolded = new Int32Array(folded.length + 1)
    for (let i = 0; i <= folded.length; i += 1) flatIndexAtFolded[i] = i
    return { flat, folded, flatIndexAtFolded, rawIndexAtFlat }
  }

  const foldedParts: string[] = []
  let flatIdxBuf = new Int32Array(flat.length + 64)
  let foldedLen = 0
  let i = 0
  while (i < flat.length) {
    const code = flat.charCodeAt(i)
    const isSurrogatePair =
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < flat.length &&
      flat.charCodeAt(i + 1) >= 0xdc00 &&
      flat.charCodeAt(i + 1) <= 0xdfff
    const step = isSurrogatePair ? 2 : 1
    const lowerUnit = foldSearchUnit(flat.slice(i, i + step))
    foldedParts.push(lowerUnit)
    if (foldedLen + lowerUnit.length + 1 > flatIdxBuf.length) {
      const nextBuf = new Int32Array(Math.max(flatIdxBuf.length * 2, foldedLen + lowerUnit.length + 64))
      nextBuf.set(flatIdxBuf)
      flatIdxBuf = nextBuf
    }
    for (let k = 0; k < lowerUnit.length; k += 1) {
      flatIdxBuf[foldedLen] = i
      foldedLen += 1
    }
    i += step
  }

  const folded = foldedParts.join('')
  flatIdxBuf[foldedLen] = flat.length
  const flatIndexAtFolded = flatIdxBuf.subarray(0, foldedLen + 1)
  return { flat, folded, flatIndexAtFolded, rawIndexAtFlat }
}

/**
 * Cooperative async equivalent of `buildNormalizedSearchView` yielding every ~32KB
 * inside huge single entries so `AbortSignal` and `timeoutMs` remain responsive.
 */
async function buildNormalizedSearchViewAsync(
  entry: CompactedHistoryEntry,
  ctrl: CooperativeControl,
): Promise<NormalizedSearchView> {
  checkCooperativeInterrupt(ctrl)
  if (entry.text.length <= ASYNC_YIELD_CHAR_INTERVAL) {
    return buildNormalizedSearchView(entry)
  }

  const raw = entry.text
  const prefix =
    entry.role === 'tool_result' && entry.toolName
      ? `${formatDisplayToolName(entry.toolName)}: `
      : ''

  const flatParts: string[] = []
  const rawIndexBuf = new Int32Array(prefix.length + raw.length + 1)
  let flatLen = 0

  if (prefix.length > 0) {
    flatParts.push(prefix)
    flatLen = prefix.length
  }

  let inSpace = false
  let started = false
  let runStart = -1
  let lastYieldPos = 0

  for (let i = 0; i < raw.length; i += 1) {
    if (i - lastYieldPos >= ASYNC_YIELD_CHAR_INTERVAL) {
      if (runStart !== -1) {
        flatParts.push(raw.slice(runStart, i))
        runStart = i
      }
      await maybeYield(ctrl, 0, i - lastYieldPos)
      lastYieldPos = i
    }
    if (isSearchWhitespaceCode(raw.charCodeAt(i))) {
      if (runStart !== -1) {
        flatParts.push(raw.slice(runStart, i))
        runStart = -1
      }
      if (started && !inSpace) {
        inSpace = true
        flatParts.push(' ')
        rawIndexBuf[flatLen] = i
        flatLen += 1
      }
    } else {
      started = true
      inSpace = false
      if (runStart === -1) runStart = i
      rawIndexBuf[flatLen] = i
      flatLen += 1
    }
  }
  if (runStart !== -1) {
    flatParts.push(raw.slice(runStart, raw.length))
  }
  if (inSpace && flatLen > prefix.length) {
    flatParts.pop()
    flatLen -= 1
  }

  const flat = flatParts.length === 1 ? flatParts[0]! : flatParts.join('')
  rawIndexBuf[flatLen] = raw.length
  const rawIndexAtFlat = rawIndexBuf.subarray(0, flatLen + 1)

  let allAscii = true
  for (let start = 0; start < flat.length; start += ASYNC_YIELD_CHAR_INTERVAL) {
    const end = Math.min(flat.length, start + ASYNC_YIELD_CHAR_INTERVAL)
    for (let i = start; i < end; i += 1) {
      if (flat.charCodeAt(i) > 127) {
        allAscii = false
        break
      }
    }
    if (!allAscii) break
    await maybeYield(ctrl, 0, end - start)
  }

  if (allAscii) {
    const foldedChunks: string[] = []
    const flatIndexAtFolded = new Int32Array(flat.length + 1)
    for (let start = 0; start < flat.length; start += ASYNC_YIELD_CHAR_INTERVAL) {
      const end = Math.min(flat.length, start + ASYNC_YIELD_CHAR_INTERVAL)
      foldedChunks.push(flat.slice(start, end).toLowerCase())
      for (let i = start; i < end; i += 1) flatIndexAtFolded[i] = i
      await maybeYield(ctrl, 0, end - start)
    }
    flatIndexAtFolded[flat.length] = flat.length
    const folded = foldedChunks.length === 1 ? foldedChunks[0]! : foldedChunks.join('')
    return { flat, folded, flatIndexAtFolded, rawIndexAtFlat }
  }

  const foldedChunks: string[] = []
  const foldedParts: string[] = []
  let flatIdxBuf = new Int32Array(flat.length + 64)
  let foldedLen = 0
  let i = 0
  lastYieldPos = 0
  while (i < flat.length) {
    if (i - lastYieldPos >= ASYNC_YIELD_CHAR_INTERVAL) {
      if (foldedParts.length > 0) {
        foldedChunks.push(foldedParts.join(''))
        foldedParts.length = 0
      }
      await maybeYield(ctrl, 0, i - lastYieldPos)
      lastYieldPos = i
    }
    const code = flat.charCodeAt(i)
    const isSurrogatePair =
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < flat.length &&
      flat.charCodeAt(i + 1) >= 0xdc00 &&
      flat.charCodeAt(i + 1) <= 0xdfff
    const step = isSurrogatePair ? 2 : 1
    const lowerUnit = foldSearchUnit(flat.slice(i, i + step))
    foldedParts.push(lowerUnit)
    if (foldedLen + lowerUnit.length + 1 > flatIdxBuf.length) {
      const nextBuf = new Int32Array(Math.max(flatIdxBuf.length * 2, foldedLen + lowerUnit.length + 64))
      nextBuf.set(flatIdxBuf)
      flatIdxBuf = nextBuf
    }
    for (let k = 0; k < lowerUnit.length; k += 1) {
      flatIdxBuf[foldedLen] = i
      foldedLen += 1
    }
    i += step
  }

  if (foldedParts.length > 0) {
    foldedChunks.push(foldedParts.join(''))
    foldedParts.length = 0
  }
  const folded = foldedChunks.length === 1 ? foldedChunks[0]! : foldedChunks.join('')
  flatIdxBuf[foldedLen] = flat.length
  const flatIndexAtFolded = flatIdxBuf.subarray(0, foldedLen + 1)
  return { flat, folded, flatIndexAtFolded, rawIndexAtFlat }
}

function extractSnippetAroundOrigRange(
  flat: string,
  origStart: number,
  origEnd: number,
): string {
  if (flat.length <= SEARCH_SNIPPET_MAX_CHARS) return flat

  const matchLen = Math.max(1, origEnd - origStart)
  const safeStart = Math.max(0, Math.min(origStart, flat.length))
  const beforeBudget = Math.floor((SEARCH_SNIPPET_MAX_CHARS - Math.min(matchLen, 60)) * 0.4)
  const start = Math.max(0, safeStart - beforeBudget)
  const end = Math.min(flat.length, start + SEARCH_SNIPPET_MAX_CHARS)
  const adjustedStart = Math.max(0, end - SEARCH_SNIPPET_MAX_CHARS)
  const prefix = adjustedStart > 0 ? '…' : ''
  const suffix = end < flat.length ? '…' : ''
  return `${prefix}${safeSlice(flat, adjustedStart, end).trim()}${suffix}`
}

interface SearchHit {
  readonly entry: CompactedHistoryEntry
  readonly snippet: string
  readonly suggestedCharOffset?: number
}

function matchEntryInView(
  entry: CompactedHistoryEntry,
  view: NormalizedSearchView,
  foldedPos: number,
  foldedLen: number,
): SearchHit {
  const flatStart = view.flatIndexAtFolded[Math.min(foldedPos, view.folded.length)] ?? 0
  const flatEnd = view.flatIndexAtFolded[Math.min(foldedPos + foldedLen, view.folded.length)] ?? flatStart
  const rawMatchOffset = view.rawIndexAtFlat[Math.min(flatStart, view.flat.length)] ?? 0
  const needsOffsetHint =
    rawMatchOffset >= SEARCH_CHAR_OFFSET_HINT_THRESHOLD ||
    (entry.text.length > DEFAULT_READ_MAX_CHARS && rawMatchOffset > 200)
  const suggestedCharOffset = needsOffsetHint
    ? alignStartOffset(entry.text, Math.max(0, rawMatchOffset - 200))
    : undefined

  return {
    entry,
    snippet: extractSnippetAroundOrigRange(view.flat, flatStart, Math.max(flatStart + 1, flatEnd)),
    ...(suggestedCharOffset !== undefined && suggestedCharOffset > 0 ? { suggestedCharOffset } : {}),
  }
}

function formatSearchResults(
  corpus: CompactedHistoryCorpus,
  normalizedQuery: string,
  hits: readonly SearchHit[],
  matchMode: 'exact' | 'all-terms',
  limit: number,
  tooManyMultiTermsCount?: number,
): string {
  const spanSummary = `Compacted history: ${String(corpus.entries.length)} entries across ${String(corpus.compactionCount)} compaction${corpus.compactionCount === 1 ? '' : 's'} (seq ${String(corpus.minOccludedSeq)}..${String(corpus.maxOccludedSeq)}).`

  if (hits.length === 0) {
    const lines = [spanSummary, `No matches found for ${JSON.stringify(normalizedQuery)}.`]
    if (tooManyMultiTermsCount !== undefined) {
      lines.push(
        `Exact phrase was not found, and multi-term fallback is limited to ${String(MAX_SEARCH_MULTI_TERMS)} distinct terms (query had ${String(tooManyMultiTermsCount)}). Shorten the query to a few key literal terms.`,
      )
    } else {
      lines.push(
        `Try a shorter literal keyword, or use action="read" with a seq within ${String(corpus.minOccludedSeq)}..${String(corpus.maxOccludedSeq)}.`,
      )
    }
    return lines.join('\n')
  }

  const totalMatches = hits.length
  const modeNote = matchMode === 'all-terms' ? ' (matched all terms)' : ''
  const footerHint =
    'Use action="read" with a seq above (and optional before/after or char_offset) to inspect full compacted turns.'

  const formatRow = (index: number, hit: SearchHit): string => {
    const turnPart = hit.entry.turn !== undefined ? ` | turn ${String(hit.entry.turn)}` : ''
    const offsetPart =
      hit.suggestedCharOffset !== undefined ? ` | char_offset=${String(hit.suggestedCharOffset)}` : ''
    return (
      `${String(index + 1)}. seq ${String(hit.entry.seq)}${turnPart} | ${formatEntryRole(hit.entry)} | ${formatIsoTime(hit.entry.time)}${offsetPart}\n` +
      `   ${hit.snippet}`
    )
  }

  const assemble = (rows: readonly string[], cappedByChars: boolean): string => {
    const lines: string[] = [
      spanSummary,
      `Found ${String(totalMatches)} match${totalMatches === 1 ? '' : 'es'} for ${JSON.stringify(normalizedQuery)}${modeNote} (showing ${String(rows.length)} of ${String(totalMatches)}):`,
      '',
      ...rows,
    ]
    if (rows.length < totalMatches) {
      lines.push(
        '',
        cappedByChars
          ? `Result list truncated at the ${String(HARD_SEARCH_OUTPUT_MAX_CHARS)}-char cap (${String(totalMatches - rows.length)} more matches omitted). Narrow your query to see specific hits.`
          : `Showing first ${String(rows.length)} of ${String(totalMatches)} matches. Narrow your query or raise limit (up to ${String(MAX_SEARCH_LIMIT)}).`,
      )
    }
    lines.push('', footerHint)
    return lines.join('\n')
  }

  const maxRows = Math.min(limit, totalMatches)
  const renderedRows: string[] = []
  let outputCappedByChars = false

  for (let i = 0; i < maxRows; i += 1) {
    const row = formatRow(i, hits[i]!)
    const candidateRows = [...renderedRows, row]
    const willHaveMore = candidateRows.length < totalMatches
    const candidateText = assemble(candidateRows, willHaveMore)
    if (candidateText.length > HARD_SEARCH_OUTPUT_MAX_CHARS) {
      if (renderedRows.length > 0) {
        outputCappedByChars = true
        break
      }
      // Even 1st hit exceeded cap (only possible with extreme query + snippet); trim snippet cleanly
      const overflow = candidateText.length - HARD_SEARCH_OUTPUT_MAX_CHARS
      const maxSnippetLen = Math.max(0, hits[i]!.snippet.length - overflow - 16)
      const trimmedHit: SearchHit = {
        ...hits[i]!,
        snippet:
          maxSnippetLen >= 4
            ? truncateMiddleOrEnd(hits[i]!.snippet, maxSnippetLen, '…')
            : safeSlice(hits[i]!.snippet, 0, maxSnippetLen),
      }
      renderedRows.push(formatRow(i, trimmedHit))
      if (renderedRows.length < totalMatches) outputCappedByChars = true
      break
    }
    renderedRows.push(row)
  }

  // Guarantee exact hard ceiling even if switching from uncapped to capped footer adds truncation prose
  while (
    renderedRows.length > 1 &&
    assemble(renderedRows, outputCappedByChars).length > HARD_SEARCH_OUTPUT_MAX_CHARS
  ) {
    renderedRows.pop()
    outputCappedByChars = true
  }

  const finalOut = assemble(renderedRows, outputCappedByChars)
  if (finalOut.length <= HARD_SEARCH_OUTPUT_MAX_CHARS) {
    return finalOut
  }
  return `${safeSlice(finalOut, 0, HARD_SEARCH_OUTPUT_MAX_CHARS - 1).trimEnd()}…`
}

function checkMultiTermHit(
  entry: CompactedHistoryEntry,
  view: NormalizedSearchView,
  foldedTerms: readonly string[],
): SearchHit | undefined {
  let firstPos = -1
  let firstLen = 0
  for (const term of foldedTerms) {
    const idx = view.folded.indexOf(term)
    if (idx === -1) return undefined
    if (firstPos === -1 || idx < firstPos) {
      firstPos = idx
      firstLen = term.length
    }
  }
  return matchEntryInView(entry, view, firstPos, firstLen)
}

function searchCompactedCorpusSync(
  corpus: CompactedHistoryCorpus,
  query: string,
  limit: number,
): string {
  if (corpus.compactionCount === 0) {
    return 'No compacted history in this session. Earlier turns are still visible in the current context; no lookup is needed.'
  }

  if (corpus.entries.length === 0) {
    return `Compacted history exists (${String(corpus.compactionCount)} compaction${corpus.compactionCount === 1 ? '' : 's'}), but no readable user/assistant/tool entries remained after filtering internal system messages.`
  }

  const normalizedQuery = query.replace(/\s+/g, ' ').trim()
  const foldedNeedle = foldSearchString(normalizedQuery)
  const uniqueFoldedTerms = [...new Set(foldedNeedle.split(' ').filter(Boolean))]
  const canMultiTerm =
    uniqueFoldedTerms.length >= 2 && uniqueFoldedTerms.length <= MAX_SEARCH_MULTI_TERMS
  const foldedTerms = canMultiTerm ? uniqueFoldedTerms : []

  const exactHits: SearchHit[] = []
  const termHits: SearchHit[] = []

  // Single streaming pass: build & discard each entry's NormalizedSearchView immediately
  // so Int32Array offset maps are never retained across the corpus.
  for (const entry of corpus.entries) {
    const view = buildNormalizedSearchView(entry)
    const pos = view.folded.indexOf(foldedNeedle)
    if (pos !== -1) {
      exactHits.push(matchEntryInView(entry, view, pos, foldedNeedle.length))
      if (termHits.length > 0) termHits.length = 0
      continue
    }
    if (exactHits.length === 0 && canMultiTerm) {
      const hit = checkMultiTermHit(entry, view, foldedTerms)
      if (hit) termHits.push(hit)
    }
  }

  if (exactHits.length > 0) {
    return formatSearchResults(corpus, normalizedQuery, exactHits, 'exact', limit)
  }

  if (uniqueFoldedTerms.length > MAX_SEARCH_MULTI_TERMS) {
    return formatSearchResults(corpus, normalizedQuery, [], 'exact', limit, uniqueFoldedTerms.length)
  }

  if (termHits.length > 0) {
    return formatSearchResults(corpus, normalizedQuery, termHits, 'all-terms', limit)
  }

  return formatSearchResults(corpus, normalizedQuery, [], 'exact', limit)
}

async function searchCompactedCorpusAsync(
  corpus: CompactedHistoryCorpus,
  query: string,
  limit: number,
  ctrl: CooperativeControl,
): Promise<string> {
  checkCooperativeInterrupt(ctrl)
  if (corpus.compactionCount === 0) {
    return 'No compacted history in this session. Earlier turns are still visible in the current context; no lookup is needed.'
  }

  if (corpus.entries.length === 0) {
    return `Compacted history exists (${String(corpus.compactionCount)} compaction${corpus.compactionCount === 1 ? '' : 's'}), but no readable user/assistant/tool entries remained after filtering internal system messages.`
  }

  const normalizedQuery = query.replace(/\s+/g, ' ').trim()
  const foldedNeedle = foldSearchString(normalizedQuery)
  const uniqueFoldedTerms = [...new Set(foldedNeedle.split(' ').filter(Boolean))]
  const canMultiTerm =
    uniqueFoldedTerms.length >= 2 && uniqueFoldedTerms.length <= MAX_SEARCH_MULTI_TERMS
  const foldedTerms = canMultiTerm ? uniqueFoldedTerms : []

  const exactHits: SearchHit[] = []
  const termHits: SearchHit[] = []

  // Single streaming pass with intra-entry cooperative yielding and zero corpus-wide view retention.
  for (const entry of corpus.entries) {
    const view = await buildNormalizedSearchViewAsync(entry, ctrl)
    checkCooperativeInterrupt(ctrl)
    const pos = view.folded.indexOf(foldedNeedle)
    if (pos !== -1) {
      exactHits.push(matchEntryInView(entry, view, pos, foldedNeedle.length))
      if (termHits.length > 0) termHits.length = 0
    } else if (exactHits.length === 0 && canMultiTerm) {
      const hit = checkMultiTermHit(entry, view, foldedTerms)
      if (hit) termHits.push(hit)
    }
    await maybeYield(ctrl, 1, entry.text.length)
  }

  if (exactHits.length > 0) {
    return formatSearchResults(corpus, normalizedQuery, exactHits, 'exact', limit)
  }

  if (uniqueFoldedTerms.length > MAX_SEARCH_MULTI_TERMS) {
    return formatSearchResults(corpus, normalizedQuery, [], 'exact', limit, uniqueFoldedTerms.length)
  }

  if (termHits.length > 0) {
    return formatSearchResults(corpus, normalizedQuery, termHits, 'all-terms', limit)
  }

  return formatSearchResults(corpus, normalizedQuery, [], 'exact', limit)
}

function formatEntryHeader(
  entry: CompactedHistoryEntry,
  isTarget: boolean,
  charOffset = 0,
): string {
  const turnPart = entry.turn !== undefined ? ` | turn ${String(entry.turn)}` : ''
  const targetTag = isTarget
    ? charOffset > 0
      ? ` [target, from char_offset ${String(charOffset)}/${String(entry.text.length)}]`
      : ' [target]'
    : ''
  return `--- seq ${String(entry.seq)}${turnPart} | ${formatEntryRole(entry)} | ${formatIsoTime(entry.time)}${targetTag} ---`
}

function formatEntryBody(entry: CompactedHistoryEntry, isTarget: boolean, charOffset = 0): string {
  if (isTarget) {
    return charOffset > 0 ? entry.text.slice(charOffset) : entry.text
  }
  if (entry.role === 'tool_result' && entry.text.length > NEIGHBOR_TOOL_RESULT_MAX_CHARS) {
    const omitted = entry.text.length - NEIGHBOR_TOOL_RESULT_MAX_CHARS
    return `${safeSlice(entry.text, 0, NEIGHBOR_TOOL_RESULT_MAX_CHARS).trimEnd()}\n... [tool result condensed; ${String(omitted)} chars omitted — read seq ${String(entry.seq)} directly for more]`
  }
  return entry.text
}

function formatTargetBlockWithCap(
  headerLine: string,
  remainingBody: string,
  sliceStart: number,
  budget: number,
): {
  readonly block: string
  readonly truncated: boolean
  readonly nextCharOffset?: number
} {
  const full = `${headerLine}\n${remainingBody}`
  if (full.length <= budget) return { block: full, truncated: false }

  const headerOverhead = headerLine.length + 1
  const availForBody = Math.max(0, budget - headerOverhead)
  const makeSuffix = (nextOffset: number, remaining: number, short: boolean): string =>
    short
      ? `\n... [+${String(nextOffset)}]`
      : `\n... [truncated; next char_offset=${String(nextOffset)}, ${String(remaining)} chars left]`

  const probeLongSuffix = makeSuffix(sliceStart + remainingBody.length, remainingBody.length, false)
  const useShortSuffix = availForBody <= probeLongSuffix.length + 1

  let keep = Math.max(0, availForBody - (useShortSuffix ? 16 : probeLongSuffix.length))

  // Converge exact suffix width using exact nextCharOffset and omitted character counts
  for (let pass = 0; pass < 4; pass += 1) {
    const piece = safeSlice(remainingBody, 0, keep)
    const nextOffset = sliceStart + piece.length
    const remaining = Math.max(1, remainingBody.length - piece.length)
    const suffix = makeSuffix(nextOffset, remaining, useShortSuffix)
    const nextKeep = Math.max(0, availForBody - suffix.length)
    if (nextKeep === keep) break
    keep = nextKeep
  }

  let piece = safeSlice(remainingBody, 0, keep)
  let nextOffset = sliceStart + piece.length
  let remaining = Math.max(1, remainingBody.length - piece.length)
  let suffix = makeSuffix(nextOffset, remaining, useShortSuffix)

  while (piece.length > 0 && piece.length + suffix.length > availForBody) {
    piece = safeSlice(remainingBody, 0, Math.max(0, availForBody - suffix.length))
    nextOffset = sliceStart + piece.length
    remaining = Math.max(1, remainingBody.length - piece.length)
    suffix = makeSuffix(nextOffset, remaining, useShortSuffix)
  }

  if (piece.length + suffix.length <= availForBody) {
    return {
      block: `${headerLine}\n${piece}${suffix}`,
      truncated: true,
      ...(piece.length > 0 ? { nextCharOffset: nextOffset } : {}),
    }
  }
  const barePiece = safeSlice(remainingBody, 0, availForBody)
  return {
    block: `${headerLine}\n${barePiece}`,
    truncated: true,
    ...(barePiece.length > 0 ? { nextCharOffset: sliceStart + barePiece.length } : {}),
  }
}

function formatNeighborBlockWithCap(
  headerLine: string,
  body: string,
  budget: number,
): { readonly block: string; readonly truncated: boolean } {
  const full = `${headerLine}\n${body}`
  if (full.length <= budget) return { block: full, truncated: false }

  const headerOverhead = headerLine.length + 1
  const availForBody = Math.max(16, budget - headerOverhead)
  let keep = Math.max(1, availForBody - 52)
  for (let pass = 0; pass < 2; pass += 1) {
    const omitted = Math.max(1, body.length - keep)
    const suffix = `\n... [truncated; ${String(omitted)} chars omitted]`
    keep = Math.max(1, availForBody - suffix.length)
  }
  const piece = safeSlice(body, 0, keep)
  const omitted = Math.max(1, body.length - piece.length)
  const suffix = `\n... [truncated; ${String(omitted)} chars omitted]`
  return {
    block: `${headerLine}\n${piece}${suffix}`,
    truncated: true,
  }
}

function findNearestCompactedSeqs(
  entries: readonly CompactedHistoryEntry[],
  seq: number,
): { readonly prev?: number; readonly next?: number } {
  let prev: number | undefined
  let next: number | undefined
  for (const entry of entries) {
    if (entry.seq < seq && (prev === undefined || entry.seq > prev)) {
      prev = entry.seq
    } else if (entry.seq > seq && (next === undefined || entry.seq < next)) {
      next = entry.seq
    }
  }
  return {
    ...(prev !== undefined ? { prev } : {}),
    ...(next !== undefined ? { next } : {}),
  }
}

function composeReadOutput(header: string, blocks: readonly string[], footer: string): string {
  const parts = [header, '', blocks.join('\n\n')]
  if (footer.length > 0) parts.push('', footer)
  return parts.join('\n')
}

function readCompactedCorpus(
  corpus: CompactedHistoryCorpus,
  options: {
    readonly seq: number
    readonly before: number
    readonly after: number
    readonly maxChars: number
    readonly charOffset: number
  },
): string {
  if (corpus.compactionCount === 0) {
    return 'No compacted history in this session. Earlier turns are still visible in the current context; no lookup is needed.'
  }

  if (corpus.entries.length === 0) {
    return `Compacted history exists (${String(corpus.compactionCount)} compaction${corpus.compactionCount === 1 ? '' : 's'}), but no readable user/assistant/tool entries remained after filtering internal system messages.`
  }

  if (corpus.liveSurfaceSeqs.has(options.seq)) {
    return `seq ${String(options.seq)} is still visible in the current uncompacted conversation context; no history lookup is needed.`
  }

  const targetIdx = corpus.entries.findIndex(e => e.seq === options.seq)
  if (targetIdx === -1) {
    const nearest = findNearestCompactedSeqs(corpus.entries, options.seq)
    const nearestParts: string[] = []
    if (nearest.prev !== undefined) nearestParts.push(`previous seq ${String(nearest.prev)}`)
    if (nearest.next !== undefined) nearestParts.push(`next seq ${String(nearest.next)}`)
    const nearestLine =
      nearestParts.length > 0
        ? `Nearest readable compacted entries: ${nearestParts.join(', ')}.`
        : ''
    return [
      `seq ${String(options.seq)} is not a readable compacted dialogue/tool entry (it may be an internal/filtered event or outside compacted history).`,
      `Compacted history spans seq ${String(corpus.minOccludedSeq)}..${String(corpus.maxOccludedSeq)} (${String(corpus.entries.length)} entries across ${String(corpus.compactionCount)} compaction${corpus.compactionCount === 1 ? '' : 's'}).`,
      ...(nearestLine ? [nearestLine] : []),
    ].join('\n')
  }

  const targetEntry = corpus.entries[targetIdx]!
  const sliceStart = alignStartOffset(targetEntry.text, options.charOffset)
  if (options.charOffset > 0 && sliceStart >= targetEntry.text.length) {
    return `char_offset ${String(options.charOffset)} is past the end of seq ${String(options.seq)} (length ${String(targetEntry.text.length)} chars). Use char_offset=0 or a smaller offset (< ${String(targetEntry.text.length)}).`
  }

  const windowStartIdx = Math.max(0, targetIdx - options.before)
  const windowEndIdx = Math.min(corpus.entries.length - 1, targetIdx + options.after)

  const headerLine =
    `Compacted history around seq ${String(options.seq)} ` +
    `(${String(corpus.entries.length)} entries, ${String(corpus.compactionCount)} compaction${corpus.compactionCount === 1 ? '' : 's'}, seq ${String(corpus.minOccludedSeq)}..${String(corpus.maxOccludedSeq)}):`

  const buildFooter = (
    firstIdx: number,
    lastIdx: number,
    truncationNote?: string,
    compact = false,
  ): string => {
    const parts: string[] = []
    if (truncationNote) parts.push(truncationNote)
    const navHints: string[] = []
    if (firstIdx > 0) {
      const prevSeq = corpus.entries[firstIdx - 1]!.seq
      navHints.push(
        compact
          ? `prev seq ${String(prevSeq)}`
          : `earlier: seq ${String(prevSeq)} (${String(firstIdx)} before)`,
      )
    }
    if (lastIdx < corpus.entries.length - 1) {
      const nextSeq = corpus.entries[lastIdx + 1]!.seq
      const remaining = corpus.entries.length - 1 - lastIdx
      navHints.push(
        compact
          ? `next seq ${String(nextSeq)}`
          : `later: seq ${String(nextSeq)} (${String(remaining)} after)`,
      )
    }
    if (navHints.length > 0) {
      parts.push(
        compact
          ? `More: ${navHints.join(', ')}.`
          : `More compacted entries available — ${navHints.join('; ')}.`,
      )
    }
    return parts.join('\n')
  }

  const buildTruncationNote = (
    omittedBefore: number,
    omittedAfter: number,
    neighborTrimmed: boolean,
    nextCharOffset: number | undefined,
    compact = false,
  ): string => {
    const omittedParts: string[] = []
    if (omittedBefore > 0) omittedParts.push(`${String(omittedBefore)} earlier`)
    if (omittedAfter > 0) omittedParts.push(`${String(omittedAfter)} later`)

    if (nextCharOffset !== undefined) {
      if (compact) {
        return `Truncated at ${String(options.maxChars)}-char cap. Continue: action="read" seq=${String(options.seq)} char_offset=${String(nextCharOffset)} before=0 after=0.`
      }
      const omittedClause =
        omittedParts.length > 0 ? ` (omitted ${omittedParts.join(' and ')} window entries)` : ''
      return `Output truncated to fit the ${String(options.maxChars)}-char cap${omittedClause}. Continue reading seq ${String(options.seq)} with action="read", seq=${String(options.seq)}, char_offset=${String(nextCharOffset)}, before=0, after=0.`
    }

    if (omittedParts.length > 0) {
      if (compact) {
        return `Truncated at ${String(options.maxChars)}-char cap (omitted ${omittedParts.join(' & ')}).`
      }
      const trimClause = neighborTrimmed ? '; long neighbor text trimmed' : ''
      return `Output truncated to fit the ${String(options.maxChars)}-char cap (omitted ${omittedParts.join(' and ')} window ${omittedBefore + omittedAfter === 1 ? 'entry' : 'entries'}${trimClause}). Narrow before/after or read adjacent seq directly.`
    }
    if (compact) {
      return `Truncated at ${String(options.maxChars)}-char cap (neighbor trimmed).`
    }
    return `Output truncated to fit the ${String(options.maxChars)}-char cap (long neighbor text trimmed).`
  }

  // 1. Fast path: entire requested window fits within `options.maxChars` without truncation.
  const fullBlocks: string[] = []
  for (let i = windowStartIdx; i <= windowEndIdx; i += 1) {
    const entry = corpus.entries[i]!
    const isTarget = i === targetIdx
    const offset = isTarget ? sliceStart : 0
    fullBlocks.push(`${formatEntryHeader(entry, isTarget, offset)}\n${formatEntryBody(entry, isTarget, offset)}`)
  }
  const fastFooter = buildFooter(windowStartIdx, windowEndIdx)
  const fastResult = composeReadOutput(headerLine, fullBlocks, fastFooter)
  if (fastResult.length <= options.maxChars) {
    return fastResult
  }

  // 2. Target-first exact budget fitting: NEVER drop or chop away target text due to neighbors!
  const targetHeader = formatEntryHeader(targetEntry, true, sliceStart)
  const targetRemainingBody = formatEntryBody(targetEntry, true, sliceStart)
  const fullTargetBlock = `${targetHeader}\n${targetRemainingBody}`

  const omittedBeforeTargetOnly = targetIdx - windowStartIdx
  const omittedAfterTargetOnly = windowEndIdx - targetIdx
  const targetOnlyUntruncatedFooter = buildFooter(
    targetIdx,
    targetIdx,
    buildTruncationNote(omittedBeforeTargetOnly, omittedAfterTargetOnly, false, undefined),
  )
  const targetOnlyUntruncated = composeReadOutput(
    headerLine,
    [fullTargetBlock],
    targetOnlyUntruncatedFooter,
  )

  // Case 2A: Even the target entry alone exceeds `options.maxChars` -> drop all neighbors,
  // progressively compact framing, and trim ONLY target body with exact char_offset continuation.
  // `output.length <= options.maxChars` is enforced as an unconditional invariant.
  if (targetOnlyUntruncated.length > options.maxChars) {
    const useCompact = options.maxChars <= 700
    const activeHeader = useCompact
      ? `Compacted seq ${String(options.seq)} (${String(corpus.entries.length)} entries):`
      : headerLine
    const activeTargetHeader = useCompact
      ? `--- seq ${String(targetEntry.seq)} | ${formatEntryRole(targetEntry, COMPACT_DISPLAY_TOOL_NAME_CHARS)}${sliceStart > 0 ? ` [target +${String(sliceStart)}]` : ' [target]'} ---`
      : targetHeader
    const activeFullTargetBlock = `${activeTargetHeader}\n${targetRemainingBody}`

    const makeCase2AFooter = (
      nextOffset: number | undefined,
      includeNav: boolean,
      compactFooter: boolean,
    ): string => {
      const hasTruncation =
        nextOffset !== undefined || omittedBeforeTargetOnly > 0 || omittedAfterTargetOnly > 0
      const note = hasTruncation
        ? buildTruncationNote(
            omittedBeforeTargetOnly,
            omittedAfterTargetOnly,
            false,
            nextOffset,
            compactFooter,
          )
        : undefined
      return includeNav ? buildFooter(targetIdx, targetIdx, note, compactFooter) : (note ?? '')
    }

    // Step 1: Check whether compact footer (first with nav, then without nav) already
    // fits the ENTIRE target body untruncated strictly within `options.maxChars`.
    for (const includeNav of [true, false]) {
      const untruncatedFooter = makeCase2AFooter(undefined, includeNav, true)
      const untruncatedCandidate = composeReadOutput(
        activeHeader,
        [activeFullTargetBlock],
        untruncatedFooter,
      )
      if (untruncatedCandidate.length <= options.maxChars) {
        return untruncatedCandidate
      }
    }

    // Step 2: Target itself must be truncated. Converge exact target block + exact footer
    // strictly under `options.maxChars` (preserving rich prose for caps > 700, compacting if tight).
    const compactModes: readonly boolean[] = useCompact ? [true] : [false, true]
    for (const compactFooter of compactModes) {
      for (const includeNav of [true, false]) {
        let estimatedNextOffset = sliceStart + Math.max(1, targetRemainingBody.length)
        for (let pass = 0; pass < 5; pass += 1) {
          const estFooter = makeCase2AFooter(estimatedNextOffset, includeNav, compactFooter)
          const estOverhead =
            activeHeader.length + 2 + (estFooter.length > 0 ? estFooter.length + 2 : 0)
          const availableForTarget = options.maxChars - estOverhead
          if (includeNav && availableForTarget < activeTargetHeader.length + 80) {
            break
          }
          if (availableForTarget <= activeTargetHeader.length + 1) {
            break
          }
          const capped = formatTargetBlockWithCap(
            activeTargetHeader,
            targetRemainingBody,
            sliceStart,
            availableForTarget,
          )
          const exactNextOffset = capped.truncated ? capped.nextCharOffset : undefined
          const exactFooter = makeCase2AFooter(exactNextOffset, includeNav, compactFooter)
          const assembled = composeReadOutput(activeHeader, [capped.block], exactFooter)
          if (assembled.length <= options.maxChars) {
            return assembled
          }
          const overflow = assembled.length - options.maxChars
          const tightenedBudget = Math.min(
            availableForTarget - overflow - 2,
            capped.block.length - overflow - 2,
          )
          if (tightenedBudget <= activeTargetHeader.length + 1) {
            break
          }
          const tightenedTarget = formatTargetBlockWithCap(
            activeTargetHeader,
            targetRemainingBody,
            sliceStart,
            tightenedBudget,
          )
          const tightenedOffset = tightenedTarget.truncated
            ? tightenedTarget.nextCharOffset
            : undefined
          const tightenedFooter = makeCase2AFooter(tightenedOffset, includeNav, compactFooter)
          const tightenedOut = composeReadOutput(
            activeHeader,
            [tightenedTarget.block],
            tightenedFooter,
          )
          if (tightenedOut.length <= options.maxChars) {
            return tightenedOut
          }
          if (tightenedOffset !== undefined) {
            estimatedNextOffset = tightenedOffset
          }
        }
      }
    }

    // Step 3: Ultra-tight fallback — minimal header + no footer nav + exact remaining target budget
    const minimalHeader = `Compacted seq ${String(options.seq)}:`
    const minimalTargetHeader = `--- seq ${String(targetEntry.seq)} [target] ---`
    const minimalBudget = Math.max(
      minimalTargetHeader.length + 2,
      options.maxChars - minimalHeader.length - 2,
    )
    const minimalBlock = formatTargetBlockWithCap(
      minimalTargetHeader,
      targetRemainingBody,
      sliceStart,
      minimalBudget,
    )
    const minimalOut = composeReadOutput(minimalHeader, [minimalBlock.block], '')
    if (minimalOut.length <= options.maxChars) {
      return minimalOut
    }
    return safeSlice(minimalOut, 0, options.maxChars)
  }

  // Case 2B: Target fits completely untruncated! Expand contiguously outward to nearest neighbors using exact length checks.
  const selectedBlocks = new Map<number, string>([[targetIdx, fullTargetBlock]])
  let firstIncluded = targetIdx
  let lastIncluded = targetIdx
  let anyNeighborTrimmed = false
  let stopLeft = false
  let stopRight = false

  const buildOrdered = (map: ReadonlyMap<number, string>, lo: number, hi: number): string[] => {
    const out: string[] = []
    for (let i = lo; i <= hi; i += 1) {
      const b = map.get(i)
      if (b !== undefined) out.push(b)
    }
    return out
  }

  const maxDist = Math.max(targetIdx - windowStartIdx, windowEndIdx - targetIdx)
  for (let d = 1; d <= maxDist; d += 1) {
    if (stopLeft && stopRight) break
    const candidates: Array<{ readonly idx: number; readonly side: 'left' | 'right' }> = []
    if (!stopLeft && targetIdx - d >= windowStartIdx) {
      candidates.push({ idx: targetIdx - d, side: 'left' })
    }
    if (!stopRight && targetIdx + d <= windowEndIdx) {
      candidates.push({ idx: targetIdx + d, side: 'right' })
    }

    for (const { idx, side } of candidates) {
      const entry = corpus.entries[idx]!
      const entryHeader = formatEntryHeader(entry, false)
      const entryBody = formatEntryBody(entry, false)
      const fullNeighbor = `${entryHeader}\n${entryBody}`

      const nextFirst = side === 'left' ? idx : firstIncluded
      const nextLast = side === 'right' ? idx : lastIncluded
      const nextOmittedBefore = nextFirst - windowStartIdx
      const nextOmittedAfter = windowEndIdx - nextLast
      const isTruncated = nextOmittedBefore > 0 || nextOmittedAfter > 0 || anyNeighborTrimmed

      selectedBlocks.set(idx, fullNeighbor)
      const candidateFooter = buildFooter(
        nextFirst,
        nextLast,
        isTruncated
          ? buildTruncationNote(nextOmittedBefore, nextOmittedAfter, anyNeighborTrimmed, undefined)
          : undefined,
      )
      const candidateOut = composeReadOutput(
        headerLine,
        buildOrdered(selectedBlocks, nextFirst, nextLast),
        candidateFooter,
      )

      if (candidateOut.length <= options.maxChars) {
        firstIncluded = nextFirst
        lastIncluded = nextLast
        continue
      }

      // Remove full candidate and try a cleanly truncated excerpt ONLY for immediate d === 1 neighbor
      selectedBlocks.delete(idx)
      if (d === 1) {
        const trimmedFooter = buildFooter(
          nextFirst,
          nextLast,
          buildTruncationNote(nextOmittedBefore, nextOmittedAfter, true, undefined),
        )
        const baseBlocks = buildOrdered(selectedBlocks, firstIncluded, lastIncluded)
        const baseOverhead =
          headerLine.length +
          2 +
          baseBlocks.join('\n\n').length +
          2 + // separator for the new neighbor block
          (trimmedFooter.length > 0 ? trimmedFooter.length + 2 : 0)
        const availForNeighbor = options.maxChars - baseOverhead
        if (availForNeighbor >= entryHeader.length + 100) {
          const capped = formatNeighborBlockWithCap(entryHeader, entryBody, availForNeighbor)
          selectedBlocks.set(idx, capped.block)
          const verified = composeReadOutput(
            headerLine,
            buildOrdered(selectedBlocks, nextFirst, nextLast),
            trimmedFooter,
          )
          if (verified.length <= options.maxChars) {
            firstIncluded = nextFirst
            lastIncluded = nextLast
            anyNeighborTrimmed = true
          } else {
            selectedBlocks.delete(idx)
          }
        }
      }

      if (side === 'left') stopLeft = true
      else stopRight = true
    }
  }

  const omittedBefore = firstIncluded - windowStartIdx
  const omittedAfter = windowEndIdx - lastIncluded
  const finalTruncated = omittedBefore > 0 || omittedAfter > 0 || anyNeighborTrimmed
  const finalFooter = buildFooter(
    firstIncluded,
    lastIncluded,
    finalTruncated
      ? buildTruncationNote(omittedBefore, omittedAfter, anyNeighborTrimmed, undefined)
      : undefined,
  )
  return composeReadOutput(
    headerLine,
    buildOrdered(selectedBlocks, firstIncluded, lastIncluded),
    finalFooter,
  )
}

function resolveCharBounds(config: SessionHistoryLookupConfig): {
  readonly hardMaxChars: number
  readonly defaultMaxChars: number
} {
  const hardMaxChars = clampInt(
    config.hardMaxChars ?? HARD_READ_MAX_CHARS,
    MIN_READ_MAX_CHARS,
    HARD_READ_MAX_CHARS,
  )
  const defaultMaxChars = clampInt(
    config.defaultMaxChars ?? DEFAULT_READ_MAX_CHARS,
    MIN_READ_MAX_CHARS,
    hardMaxChars,
  )
  return { hardMaxChars, defaultMaxChars }
}

/**
 * Pure synchronous execution entry point over an explicit `Session` (useful for
 * deterministic unit tests). Rejects group-chat sessions.
 */
export function executeSessionHistoryLookup(
  session: Session,
  rawArgs: unknown,
  config: SessionHistoryLookupConfig = {},
): string {
  const parsed = validateAndParseArgs(rawArgs)
  if (!parsed.ok) {
    throw createToolArgsError(parsed.violations)
  }
  if (isGroupChatSession(session)) {
    throw createToolContextUnavailableError(
      `${SESSION_HISTORY_LOOKUP_TOOL_NAME} is unavailable in group-chat sessions`,
    )
  }

  const { hardMaxChars, defaultMaxChars } = resolveCharBounds(config)
  const corpus = buildCompactedHistoryCorpus(session)
  const args = parsed.args

  if (args.action === 'search') {
    return searchCompactedCorpusSync(corpus, args.query, args.limit ?? DEFAULT_SEARCH_LIMIT)
  }

  const effectiveMaxChars = clampInt(
    args.max_chars ?? defaultMaxChars,
    MIN_READ_MAX_CHARS,
    hardMaxChars,
  )
  return readCompactedCorpus(corpus, {
    seq: args.seq,
    before: args.before ?? DEFAULT_READ_BEFORE,
    after: args.after ?? DEFAULT_READ_AFTER,
    maxChars: effectiveMaxChars,
    charOffset: args.char_offset ?? 0,
  })
}

/**
 * Cooperative async execution entry point honoring `AbortSignal` and wall-clock `deadlineMs`.
 */
export async function executeSessionHistoryLookupAsync(
  session: Session,
  rawArgs: unknown,
  options: AsyncLookupExecutionOptions = {},
): Promise<string> {
  const ctrl: CooperativeControl = {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
    eventsSinceYield: 0,
    charsSinceYield: 0,
  }
  checkCooperativeInterrupt(ctrl)

  const parsed = validateAndParseArgs(rawArgs)
  if (!parsed.ok) {
    throw createToolArgsError(parsed.violations)
  }
  if (isGroupChatSession(session)) {
    throw createToolContextUnavailableError(
      `${SESSION_HISTORY_LOOKUP_TOOL_NAME} is unavailable in group-chat sessions`,
    )
  }

  const config = options.config ?? {}
  const { hardMaxChars, defaultMaxChars } = resolveCharBounds(config)
  const corpus = await buildCompactedHistoryCorpusAsync(session, ctrl)
  const args = parsed.args

  if (args.action === 'search') {
    return searchCompactedCorpusAsync(corpus, args.query, args.limit ?? DEFAULT_SEARCH_LIMIT, ctrl)
  }

  checkCooperativeInterrupt(ctrl)
  const effectiveMaxChars = clampInt(
    args.max_chars ?? defaultMaxChars,
    MIN_READ_MAX_CHARS,
    hardMaxChars,
  )
  return readCompactedCorpus(corpus, {
    seq: args.seq,
    before: args.before ?? DEFAULT_READ_BEFORE,
    after: args.after ?? DEFAULT_READ_AFTER,
    maxChars: effectiveMaxChars,
    charOffset: args.char_offset ?? 0,
  })
}

/**
 * Construct the `session_history_lookup` DSH `ToolDefinition`.
 */
export function createSessionHistoryLookupTool(
  config: SessionHistoryLookupConfig = {},
): SessionHistoryLookupToolDefinition {
  const timeoutMs =
    typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? Math.trunc(config.timeoutMs)
      : DEFAULT_LOOKUP_TIMEOUT_MS

  return {
    name: SESSION_HISTORY_LOOKUP_TOOL_NAME,
    description: TOOL_DESCRIPTION,
    parameters: SESSION_HISTORY_LOOKUP_PARAMETERS_SCHEMA as Record<string, unknown>,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    timeoutMs,
    isConcurrencySafe(args: unknown): boolean {
      return validateAndParseArgs(args).ok
    },
    async execute(args: unknown, exec: ToolRunContextLike): Promise<string> {
      exec.signal?.throwIfAborted()
      const parsed = validateAndParseArgs(args)
      if (!parsed.ok) {
        throw createToolArgsError(parsed.violations)
      }
      const session = exec.agent?.session
      if (!session) {
        throw createToolContextUnavailableError(
          `${SESSION_HISTORY_LOOKUP_TOOL_NAME} requires a calling agent with an active session`,
        )
      }
      if (isGroupChatSession(session)) {
        throw createToolContextUnavailableError(
          `${SESSION_HISTORY_LOOKUP_TOOL_NAME} is unavailable in group-chat sessions`,
        )
      }
      const deadlineMs = Date.now() + timeoutMs
      return executeSessionHistoryLookupAsync(session, parsed.args, {
        config,
        ...(exec.signal !== undefined ? { signal: exec.signal } : {}),
        deadlineMs,
      })
    },
    presentCall(args: unknown): GenericCallViewLike | undefined {
      const parsed = validateAndParseArgs(args)
      if (!parsed.ok) return undefined
      if (parsed.args.action === 'search') {
        return {
          card: 'generic',
          kind: 'search',
          title: 'Lookup compacted history',
          rawInput: parsed.args.query,
        }
      }
      return {
        card: 'generic',
        kind: 'read',
        title: `Read compacted seq ${String(parsed.args.seq)}`,
        rawInput: {
          seq: parsed.args.seq,
          ...(parsed.args.before !== undefined ? { before: parsed.args.before } : {}),
          ...(parsed.args.after !== undefined ? { after: parsed.args.after } : {}),
          ...(parsed.args.char_offset !== undefined && parsed.args.char_offset > 0
            ? { char_offset: parsed.args.char_offset }
            : {}),
        },
      }
    },
  }
}

export function apply(ctx: Context, config: SessionHistoryLookupConfig = {}): void {
  const tools = (ctx as unknown as { readonly tools?: ToolsServiceLike }).tools
  if (!tools || typeof tools.include !== 'function') {
    throw new Error(`${name}: missing required "tools" service`)
  }
  const tool = createSessionHistoryLookupTool(config)
  const registry = new SessionHistoryAgentToolRegistry([tool])

  const getAgents = (): AgentsServiceLike | undefined => {
    const bag = ctx as unknown as {
      get?(key: 'agents'): AgentsServiceLike | undefined
      readonly agents?: AgentsServiceLike
    }
    return typeof bag.get === 'function' ? bag.get('agents') : bag.agents
  }

  const syncAgent = (agent: Agent | undefined): void => {
    if (!agent?.session) return
    registry.set(agent, isGroupChatSession(agent.session) ? [] : [tool.name])
  }

  const syncAll = (): void => {
    const agents = getAgents()
    if (!agents || typeof agents.list !== 'function') return
    for (const agent of agents.list()) syncAgent(agent)
  }

  tools.include(registry)
  syncAll()

  const events = ctx as unknown as {
    on?(event: string, listener: (...args: unknown[]) => void, options?: { global?: boolean }): () => void
  }
  if (typeof events.on === 'function') {
    events.on('agent/created', (payload: unknown) => {
      const agent = (payload as { readonly agent?: Agent } | undefined)?.agent
      syncAgent(agent)
    })
    events.on(
      'agent-preset/selected',
      (sessionId: unknown) => {
        const agents = getAgents()
        if (agents && typeof agents.get === 'function' && sessionId !== undefined) {
          syncAgent(agents.get(sessionId as Session['id']))
        } else {
          syncAll()
        }
      },
      { global: true },
    )
    events.on(
      'session/event',
      (session: unknown, event: unknown) => {
        if (!session || !event || typeof event !== 'object') return
        const rec = pluginRecordOf(event as SessionEvent) as { readonly type?: string } | undefined
        if (rec?.type !== 'plugin:apsis-group-chat/session') return
        const sid = (session as Session).id
        const agents = getAgents()
        if (agents && typeof agents.get === 'function') {
          syncAgent(agents.get(sid))
        } else {
          syncAll()
        }
      },
      { global: true },
    )
  }
}

export default {
  name,
  inject,
  Config,
  apply,
}
