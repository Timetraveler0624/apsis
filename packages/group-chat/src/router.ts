import type { GroupMemberInfo, GroupRoutingMode } from './types.js'

/** Structured output of the fault-tolerant judge router parser. */
export interface ParsedJudgeDecision {
  readonly speakers: readonly string[]
  readonly reason?: string
  readonly parsedValidJson: boolean
}

/** Input passed to custom or core-infra judge model invocation. */
export interface JudgeRouterLlmInput {
  readonly system: string
  readonly prompt: string
  readonly signal?: AbortSignal
}

/** Pluggable judge invoker signature (backed by `apsisCoreInfra.invokeAuxiliaryModel` or test mocks). */
export type JudgeRouterInvoker = (input: JudgeRouterLlmInput) => Promise<string>

/** Recent utterance snippet shown to the judge model when deciding who replies next. */
export interface RecentGroupUtterance {
  readonly speakerLabel: string
  readonly agentId: string | null
  readonly text: string
}

/** Input to `selectNextGroupSpeakers`. */
export interface SelectSpeakersInput {
  readonly routingMode: GroupRoutingMode
  readonly members: readonly GroupMemberInfo[]
  readonly latestText: string
  /** Room scenario setting (`topic`) injected as shared context for contextual judge routing. */
  readonly roomTopic?: string
  /** When true, judge prompt uses strictly neutral participant framing without human/AI labels. */
  readonly hideHumanIdentity?: boolean
  /**
   * Legacy flag: when `true`, fail-closed immediately returns silent (`[]`) because AI replies
   * and AI `@mentions` never trigger other speakers.
   */
  readonly isAiRelayHop?: boolean
  /** Legacy unused field retained for signature compatibility. */
  readonly lastSpeakerAgentId?: string | null
  /** Legacy unused field retained for signature compatibility. */
  readonly roundRobinAnchorAgentId?: string | null
  /** Legacy unused field retained for signature compatibility (no longer enforces a speaker cap). */
  readonly remainingHops?: number
  readonly recentTranscript: readonly RecentGroupUtterance[]
  readonly judgeInvoker?: JudgeRouterInvoker
  readonly signal?: AbortSignal
}

export interface SelectSpeakersResult {
  readonly speakers: readonly string[]
  readonly strategyUsed: 'mention' | 'judge' | 'round_robin' | 'silent'
  readonly reason?: string
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Parse explicit `@mention` targets from user or AI text.
 * Matches `@agentId` (case-insensitive) and `@displayName` (longest-first to avoid prefix shadowing),
 * plus `@all` / `@全体` / `@全体成员` for broadcasting to all room members.
 */
export function parseGroupMentions(
  text: string,
  members: readonly GroupMemberInfo[],
): string[] {
  if (!text.trim() || members.length === 0) return []

  if (/(?:^|[\s(（[【,，。!！?？:：])@(?:all|everyone|全体成员|全体)(?=$|[\s)）\]】,，。!！?？:：])/i.test(text)) {
    return members.map(m => m.agentId)
  }

  interface MatchHit {
    readonly index: number
    readonly agentId: string
  }

  // Build candidate tokens sorted longest-first so e.g. `@Liora Lin` wins over `@Liora`
  const candidates: Array<{ readonly token: string; readonly agentId: string; readonly isAsciiSlug: boolean }> = []
  for (const m of members) {
    candidates.push({ token: m.agentId, agentId: m.agentId, isAsciiSlug: true })
    const cleanDisplay = m.displayName.trim()
    if (cleanDisplay && cleanDisplay.toLowerCase() !== m.agentId.toLowerCase()) {
      candidates.push({
        token: cleanDisplay,
        agentId: m.agentId,
        isAsciiSlug: /^[a-z0-9_-]+$/i.test(cleanDisplay),
      })
    }
  }
  candidates.sort((a, b) => b.token.length - a.token.length)

  const hits: MatchHit[] = []
  const occupiedRanges: Array<[number, number]> = []

  const overlaps = (start: number, end: number): boolean =>
    occupiedRanges.some(([s, e]) => start < e && end > s)

  for (const cand of candidates) {
    const escaped = escapeRegExp(cand.token)
    // Require `@` not preceded by word/email char; for ASCII slugs ensure word boundary after token
    const suffixBoundary = cand.isAsciiSlug ? '(?![a-zA-Z0-9_-])' : ''
    const regex = new RegExp(`(?<![a-zA-Z0-9._%+-])@${escaped}${suffixBoundary}`, 'gi')
    let match: RegExpExecArray | null
    while ((match = regex.exec(text)) !== null) {
      const start = match.index
      const end = start + match[0].length
      if (!overlaps(start, end)) {
        occupiedRanges.push([start, end])
        hits.push({ index: start, agentId: cand.agentId })
      }
    }
  }

  hits.sort((a, b) => a.index - b.index)
  const orderedUnique: string[] = []
  const seen = new Set<string>()
  for (const hit of hits) {
    if (!seen.has(hit.agentId)) {
      seen.add(hit.agentId)
      orderedUnique.push(hit.agentId)
    }
  }
  return orderedUnique
}

/**
 * Strip `<think>...</think>` reasoning blocks (including unclosed trailing `<think>`),
 * markdown code fences, and extract a valid JSON payload from any open-weight / reasoning model.
 */
export function stripReasoningAndCodeFences(rawText: string): string {
  let cleaned = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, ' ')
    .replace(/<think>[\s\S]*$/gi, ' ')
    .trim()

  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced && fenced[1]) {
    cleaned = fenced[1].trim()
  }
  return cleaned
}

function extractBalancedJsonSnippet(text: string): string | null {
  const firstObj = text.indexOf('{')
  const firstArr = text.indexOf('[')
  const start =
    firstObj === -1
      ? firstArr
      : firstArr === -1
        ? firstObj
        : Math.min(firstObj, firstArr)
  if (start === -1) return null

  const openChar = text[start]
  const closeChar = openChar === '{' ? '}' : ']'
  let depth = 0
  let inString = false
  let escaped = false

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === openChar) depth += 1
    else if (ch === closeChar) {
      depth -= 1
      if (depth === 0) {
        return text.slice(start, i + 1)
      }
    }
  }
  return null
}

/**
 * Fault-tolerant parser for judge-router LLM output.
 * Compatible with reasoning models that emit `<think>...</think>` or prose around JSON without
 * requiring strict vendor `json_object` mode. Allows empty `[]` (no forced chatter) and strictly
 * enforces member allowlist + optional `forbiddenAgentId` anti-self-chatter guard.
 */
export function parseJudgeDecision(
  rawText: string,
  options: {
    readonly memberAgentIds: readonly string[]
    readonly forbiddenAgentId?: string | null
    readonly maxPick?: number
  },
): ParsedJudgeDecision {
  const memberSet = new Set(options.memberAgentIds)
  const lowerMap = new Map<string, string>()
  for (const id of options.memberAgentIds) {
    lowerMap.set(id.toLowerCase(), id)
  }
  const forbidden = options.forbiddenAgentId ?? null
  const maxPick = Math.max(0, options.maxPick ?? options.memberAgentIds.length)

  const cleaned = stripReasoningAndCodeFences(rawText)
  const snippet = extractBalancedJsonSnippet(cleaned)
  if (!snippet) {
    return { speakers: [], parsedValidJson: false }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(snippet)
  } catch {
    return { speakers: [], parsedValidJson: false }
  }

  let rawCandidates: unknown[] = []
  let reason: string | undefined

  if (Array.isArray(parsed)) {
    rawCandidates = parsed
  } else if (parsed && typeof parsed === 'object') {
    const rec = parsed as Record<string, unknown>
    if (typeof rec['reason'] === 'string' && rec['reason'].trim().length > 0) {
      reason = rec['reason'].trim()
    }
    const listField = rec['speakers'] ?? rec['nextSpeakers'] ?? rec['next_speakers'] ?? rec['agents']
    if (Array.isArray(listField)) {
      rawCandidates = listField
    } else if (typeof rec['next'] === 'string' && rec['next'].trim()) {
      rawCandidates = [rec['next']]
    } else if (typeof rec['speaker'] === 'string' && rec['speaker'].trim()) {
      rawCandidates = [rec['speaker']]
    } else if (rec['next'] === null || rec['speaker'] === null) {
      rawCandidates = []
    }
  } else {
    return { speakers: [], parsedValidJson: false }
  }

  const resolved: string[] = []
  const seen = new Set<string>()
  for (const item of rawCandidates) {
    if (typeof item !== 'string') continue
    const clean = item.trim().replace(/^@/, '')
    const canonical = memberSet.has(clean) ? clean : lowerMap.get(clean.toLowerCase())
    if (!canonical) continue
    if (forbidden && canonical === forbidden) continue
    if (seen.has(canonical)) continue
    seen.add(canonical)
    resolved.push(canonical)
    if (resolved.length >= maxPick) break
  }

  return {
    speakers: resolved,
    ...(reason ? { reason } : {}),
    parsedValidJson: true,
  }
}

/** Build the compact, vendor-neutral prompt for the group chat contextual router judge model. */
export function buildJudgeRoutingPrompt(input: {
  readonly members: readonly GroupMemberInfo[]
  readonly recentTranscript: readonly RecentGroupUtterance[]
  readonly roomTopic?: string
  readonly hideHumanIdentity?: boolean
  readonly isAiRelayHop?: boolean
  readonly lastSpeakerAgentId?: string | null
  readonly remainingHops?: number
}): { readonly system: string; readonly prompt: string } {
  const hideHuman = input.hideHumanIdentity === true
  const memberLines = input.members.map(m => {
    const bio = m.bio.trim() ? ` — ${m.bio.trim()}` : ''
    return `- "${m.agentId}" (${m.displayName})${bio}`
  })

  const rawTopic = input.roomTopic?.trim() ?? ''

  const transcriptLines = input.recentTranscript.slice(-10).map(row => {
    const clipped = row.text.length > 360 ? `${row.text.slice(0, 359)}…` : row.text
    return `${row.speakerLabel}: ${clipped}`
  })

  const system = hideHuman
    ? [
        'You are a neutral conversation router for a multi-participant group chat.',
        'A participant just spoke. Based on the room scenario setting, candidate participant profiles, and recent messages, decide which candidate participant(s) should naturally reply next.',
        'Rules:',
        '- Return JSON ONLY in the shape: {"speakers": ["candidateId", ...], "reason": "short note"}.',
        '- Always select at least 1 valid candidate from the candidate list, in the order they should reply (each candidate at most once). Pick a single candidate when the message is aimed at one participant or specialty; pick multiple or all candidates when the message invites group discussion, game rounds, or everyone\'s input.',
        '- Use ONLY exact candidate id strings from the candidate list.',
      ].join('\n')
    : [
        'You are a neutral conversation router for a multi-agent living-room group chat.',
        'The user just spoke. Based on the room scenario setting, participant profiles, and recent messages, decide which AI member(s) should naturally reply now.',
        'Rules:',
        '- Return JSON ONLY in the shape: {"speakers": ["agentId", ...], "reason": "short note"}.',
        '- Always select at least 1 valid member from the roster, in the order they should reply (each member at most once). Pick a single member when a message is aimed at one persona or specialty; pick multiple or all members when the message invites group discussion, game rounds, or everyone\'s input.',
        '- Use ONLY exact agentId strings from the roster.',
      ].join('\n')

  const promptParts = [
    ...(rawTopic ? ['### Room Scenario', rawTopic, ''] : []),
    hideHuman ? '### Candidate Participants' : '### Roster',
    ...memberLines,
    '',
    '### Recent Conversation',
    ...(transcriptLines.length > 0 ? transcriptLines : ['(empty)']),
    '',
    'Respond with JSON: {"speakers": [...], "reason": "..."}',
  ]

  return { system, prompt: promptParts.join('\n') }
}

/**
 * Determine which group member(s) should reply to a user message given the routing mode,
 * explicit `@mentions`, room scenario setting, and optional contextual judge model.
 *
 * Guarantees:
 * - AI replies / AI `@mentions` (`isAiRelayHop: true`) NEVER trigger any additional speakers.
 * - Explicit user `@mentions` always take priority across all three modes without artificial caps.
 * - `mention_only` (指定发言): silent unless the user explicitly `@mentions` member(s).
 * - `round_robin` (全员回复): every roster member replies once in roster order.
 * - `mention_and_judge` (情境发言): single-shot contextual judge selects 1..N members once each.
 */
export async function selectNextGroupSpeakers(
  input: SelectSpeakersInput,
): Promise<SelectSpeakersResult> {
  if (input.members.length === 0) {
    return { speakers: [], strategyUsed: 'silent', reason: 'empty_roster' }
  }

  // Hard rule: AI replies and AI `@mentions` NEVER trigger other speakers.
  if (input.isAiRelayHop === true) {
    return { speakers: [], strategyUsed: 'silent', reason: 'ai_relay_disabled' }
  }

  // 1. Explicit user `@mention` ALWAYS wins across all modes (no relay-hop cap)
  const mentioned = parseGroupMentions(input.latestText, input.members)
  if (mentioned.length > 0) {
    return {
      speakers: mentioned,
      strategyUsed: 'mention',
      reason: 'explicit_mention',
    }
  }

  // 2. `mention_only` (指定发言): never auto-speak without explicit @mention
  if (input.routingMode === 'mention_only') {
    return {
      speakers: [],
      strategyUsed: 'silent',
      reason: 'mention_only_no_match',
    }
  }

  // 3. `round_robin` (全员回复): every member speaks once in roster order
  if (input.routingMode === 'round_robin') {
    return {
      speakers: input.members.map(m => m.agentId),
      strategyUsed: 'round_robin',
      reason: 'all_members_in_order',
    }
  }

  // 4. `mention_and_judge` (情境发言): single-shot contextual judge deciding 1..N speakers
  if (input.judgeInvoker) {
    const promptPayload = buildJudgeRoutingPrompt({
      members: input.members,
      recentTranscript: input.recentTranscript,
      ...(input.roomTopic ? { roomTopic: input.roomTopic } : {}),
      ...(input.hideHumanIdentity ? { hideHumanIdentity: true } : {}),
    })
    try {
      const raw = await input.judgeInvoker({
        system: promptPayload.system,
        prompt: promptPayload.prompt,
        ...(input.signal ? { signal: input.signal } : {}),
      })
      const parsed = parseJudgeDecision(raw, {
        memberAgentIds: input.members.map(m => m.agentId),
        maxPick: input.members.length,
      })
      if (parsed.parsedValidJson && parsed.speakers.length > 0) {
        return {
          speakers: parsed.speakers,
          strategyUsed: 'judge',
          ...(parsed.reason ? { reason: parsed.reason } : {}),
        }
      }
    } catch {
      // Fall through to deterministic fallback below on human turns
    }
  }

  // Deterministic fallback when no judge model is available or JSON failed:
  // Pick the first member so the user never gets dead silence.
  const fallback = input.members[0]?.agentId
  return fallback
    ? {
        speakers: [fallback],
        strategyUsed: 'round_robin',
        reason: 'human_turn_fallback',
      }
    : {
        speakers: [],
        strategyUsed: 'silent',
      }
}
