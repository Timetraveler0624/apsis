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
  /** True when the trigger message came from an AI member (relay hop > 0). */
  readonly isAiRelayHop: boolean
  /** The agentId of the AI member who just spoke (forbidden on AI relay hops to prevent self-chatter). */
  readonly lastSpeakerAgentId?: string | null
  /** Index/anchor for deterministic `round_robin` rotation. */
  readonly roundRobinAnchorAgentId?: string | null
  /** Maximum speakers allowed to be queued from this routing step. */
  readonly remainingHops: number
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

/** Build the compact, vendor-neutral prompt for the group chat router judge model. */
export function buildJudgeRoutingPrompt(input: {
  readonly members: readonly GroupMemberInfo[]
  readonly recentTranscript: readonly RecentGroupUtterance[]
  readonly isAiRelayHop: boolean
  readonly lastSpeakerAgentId?: string | null
  readonly remainingHops: number
}): { readonly system: string; readonly prompt: string } {
  const memberLines = input.members.map(m => {
    const bio = m.bio.trim() ? ` — ${m.bio.trim()}` : ''
    const forbiddenTag =
      input.isAiRelayHop && input.lastSpeakerAgentId === m.agentId
        ? ' [JUST SPOKE - DO NOT PICK]'
        : ''
    return `- "${m.agentId}" (${m.displayName})${bio}${forbiddenTag}`
  })

  const transcriptLines = input.recentTranscript.slice(-8).map(row => {
    const clipped = row.text.length > 360 ? `${row.text.slice(0, 359)}…` : row.text
    return `${row.speakerLabel}: ${clipped}`
  })

  const system = [
    'You are a neutral conversation router for a multi-agent living-room group chat.',
    'Decide which AI member(s), if any, should naturally respond next based on their profiles and recent messages.',
    'Rules:',
    '- Return JSON ONLY in the shape: {"speakers": ["agentId"], "reason": "short note"}.',
    '- Return {"speakers": []} when the conversation has reached a natural pause and nobody needs to force a reply.',
    input.isAiRelayHop
      ? `- An AI member (${input.lastSpeakerAgentId ?? 'unknown'}) just spoke. Do NOT pick the same member twice in a row. Pick another member ONLY if they have something genuinely complementary to add; otherwise return {"speakers": []}.`
      : '- The human user just spoke. Pick the 1 (or at most 2) most natural responder(s).',
    `- Never select more than ${String(Math.max(1, input.remainingHops))} speaker(s).`,
    '- Use ONLY exact agentId strings from the roster.',
  ].join('\n')

  const prompt = [
    '### Roster',
    ...memberLines,
    '',
    '### Recent Conversation',
    ...(transcriptLines.length > 0 ? transcriptLines : ['(empty)']),
    '',
    'Respond with JSON: {"speakers": [...], "reason": "..."}',
  ].join('\n')

  return { system, prompt }
}

/**
 * Determine which group member(s) should speak next given the routing mode, mentions,
 * relay hop context, and optional judge auxiliary model.
 */
export async function selectNextGroupSpeakers(
  input: SelectSpeakersInput,
): Promise<SelectSpeakersResult> {
  const maxPick = Math.max(0, input.remainingHops)
  if (maxPick === 0 || input.members.length === 0) {
    return { speakers: [], strategyUsed: 'silent', reason: 'relay_cap_reached' }
  }

  const forbidden = input.isAiRelayHop ? (input.lastSpeakerAgentId ?? null) : null

  // 1. Explicit `@mention` ALWAYS wins across all modes
  const mentioned = parseGroupMentions(input.latestText, input.members)
    .filter(id => !forbidden || id !== forbidden)
    .slice(0, maxPick)
  if (mentioned.length > 0) {
    return {
      speakers: mentioned,
      strategyUsed: 'mention',
      reason: 'explicit_mention',
    }
  }

  // 2. `mention_only`: never auto-speak without explicit @mention
  if (input.routingMode === 'mention_only') {
    return {
      speakers: [],
      strategyUsed: 'silent',
      reason: 'mention_only_no_match',
    }
  }

  // 3. `round_robin`: deterministic rotation skipping the speaker who just spoke on AI hops
  if (input.routingMode === 'round_robin') {
    const anchor = input.lastSpeakerAgentId ?? input.roundRobinAnchorAgentId ?? null
    const ids = input.members.map(m => m.agentId)
    if (!anchor) {
      return {
        speakers: ids.slice(0, 1),
        strategyUsed: 'round_robin',
        reason: 'round_robin_first',
      }
    }
    const idx = ids.indexOf(anchor)
    const ordered =
      idx === -1 ? ids : [...ids.slice(idx + 1), ...ids.slice(0, idx + 1)]
    const nextCandidate = ordered.find(id => !forbidden || id !== forbidden)
    return nextCandidate
      ? {
          speakers: [nextCandidate],
          strategyUsed: 'round_robin',
          reason: 'round_robin_next',
        }
      : {
          speakers: [],
          strategyUsed: 'silent',
          reason: 'round_robin_no_eligible_peer',
        }
  }

  // 4. `mention_and_judge`: ask auxiliary judge model, falling back gracefully on human turns
  if (input.judgeInvoker) {
    const promptPayload = buildJudgeRoutingPrompt({
      members: input.members,
      recentTranscript: input.recentTranscript,
      isAiRelayHop: input.isAiRelayHop,
      lastSpeakerAgentId: input.lastSpeakerAgentId,
      remainingHops: maxPick,
    })
    try {
      const raw = await input.judgeInvoker({
        system: promptPayload.system,
        prompt: promptPayload.prompt,
        ...(input.signal ? { signal: input.signal } : {}),
      })
      const parsed = parseJudgeDecision(raw, {
        memberAgentIds: input.members.map(m => m.agentId),
        forbiddenAgentId: forbidden,
        maxPick,
      })
      if (parsed.parsedValidJson) {
        return {
          speakers: parsed.speakers,
          strategyUsed: parsed.speakers.length > 0 ? 'judge' : 'silent',
          ...(parsed.reason ? { reason: parsed.reason } : {}),
        }
      }
    } catch {
      // Fall through to deterministic fallback below on human turns; stay quiet on AI relay hops
    }
  }

  // Deterministic fallback when no judge model is available or JSON failed:
  // On human turns, pick the next eligible member so the user never gets dead silence;
  // On AI relay hops, stop cleanly instead of looping blindly.
  if (input.isAiRelayHop) {
    return {
      speakers: [],
      strategyUsed: 'silent',
      reason: 'judge_unavailable_stop_relay',
    }
  }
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
