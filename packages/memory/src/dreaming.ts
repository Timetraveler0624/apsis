import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomicSync, type ModelRouteConfig } from '@apsis-ai/core-infra'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { readFileWithShaReadOnly, type CasFileStore } from './cas-fs.js'
import {
  archiveExpiredInvalidatedItemsSync,
  isUserConversationReplacementEvent,
  regenerateAgentDerivedPagesSync,
  sanitizePersonSlug,
} from './governance.js'
import {
  normalizeGrowthProposalFields,
  parseGrowthProposalRecords,
  serializeGrowthProposalRecords,
} from './growth-cards.js'
import { isAuthenticHumanUserSourceKind } from './handoff.js'
import { isJournalDate, isSingleJournalParagraph } from './journal.js'
import { computeJournalDate, resolveAllowedMemoryPath, type MemoryStorageTopology } from './layout.js'
import {
  appendAtomicItems,
  extractAtomicItems,
  generateDeterministicItemId,
  parseAtomicDocument,
  serializeAtomicDocument,
  type AtomicDocNode,
  type AtomicMarkdownDocument,
} from './parser/atomic-items.js'
import {
  appendJournalParagraph,
  parseJournalDocument,
  serializeJournalDocument,
} from './parser/journal-doc.js'
import { sanitizeSecrets } from './sanitizer.js'
import { prepareFtsSearchQuery, tokenizeForFtsIndex } from './tokenizer.js'
import { isBlockedByTombstone, readAgentTombstones } from './tombstone.js'
import type {
  AtomicItemCategory,
  AtomicMemoryItem,
  SelfModelSelectionRef,
} from './types.js'

export interface DreamSessionTurn {
  readonly turnNumber: number
  readonly userText: string
  readonly assistantText: string
  /** Optional non-human system wake metadata (never attributed as user-spoken facts). */
  readonly systemWakeLabel?: string
  /** Highest session event `seq` covered by this turn. */
  readonly endEventSeq: number
}

export interface DreamSessionInput {
  readonly sessionId: string
  readonly sessionDate?: string
  readonly isSoloSession?: boolean
  readonly currentSeq: number
  /** Optional upper `seq` boundary. */
  readonly maxEventSeq?: number
  /** Closed `[startSeq, endSeq]` ranges generated while memory was globally disabled (`R2-P1-02`; permanently excluded). */
  readonly disabledSeqRanges?: readonly (readonly [number, number])[]
  /** Authentic DSH `SessionEvent[]` log (preferred: preserves exact `#tN` turn numbers across compaction). */
  readonly events?: readonly SessionEvent[]
  /** @internal Synthetic uncompacted test fixtures only; production callers MUST supply `events` (`CR-P2-02`). */
  readonly messages?: readonly Message[]
  readonly turns?: readonly DreamSessionTurn[]
  /** Optional read-only `<compacted-summary>` background context (strictly forbidden as sole source!). */
  readonly compactedSummaries?: readonly string[]
  /** Optional frozen user identity captured for this specific session (never live global persona on legacy sessions). */
  readonly userDisplayName?: string
  readonly userBio?: string
}

export type DreamOperation =
  | {
      readonly op: 'add_item'
      readonly target: AtomicItemCategory
      readonly text: string
      readonly turnNumbers: readonly number[]
      /** Optional person identifier / display name for Tier 1/Tier 2 social tracking (`Spec §2.2.2`). */
      readonly person?: string
      /** Optional topic tag (`'self'` | `'worldview'`). */
      readonly topic?: 'self' | 'worldview'
    }
  | {
      readonly op: 'supersede_item'
      readonly oldItemId: string
      readonly newText?: string
      readonly target?: AtomicItemCategory
      readonly turnNumbers: readonly number[]
    }
  | {
      readonly op: 'increment_proof'
      readonly itemId: string
      readonly turnNumbers: readonly number[]
      readonly promoteTo?: 'facts_and_prefs' | 'experiences'
      /** Optional person identifier when promoting a Tier 2 `passersby` item into a Tier 1 `relations/<person>.md` card. */
      readonly person?: string
    }
  | {
      readonly op: 'append_journal'
      readonly paragraph: string
      readonly turnNumbers: readonly number[]
      readonly date?: string
    }
  | {
      readonly op: 'propose_growth_card'
      readonly title: string
      readonly summary: string
      readonly proposedContent?: string
      readonly targetRelPath?: string
      readonly turnNumbers: readonly number[]
    }

export interface DreamingLlmCallInput {
  readonly category: 'memory:dreaming' | 'memory:self-cognition'
  readonly role: 'organizer' | 'self_cognition'
  readonly explicitRoute?: ModelRouteConfig
  readonly system: string
  readonly prompt: string
  readonly signal?: AbortSignal
}

export interface DreamingLlmCallOutput {
  readonly text: string
  readonly totalTokens?: number
}

export interface PersistedDreamFailureRecord {
  readonly count: number
  readonly lastFailedSeq: number
  readonly nextRetryAfter: number
}

export interface PersistedDreamingState {
  /** Schema version (`2` written by M2+ to distinguish new files from legacy pre-M2 state files). */
  readonly stateVersion?: number
  readonly sessions: Record<
    string,
    {
      readonly dreamedUpToSeq: number
      readonly lastDreamedAt: number
    }
  >
  readonly failedAttempts?: Record<string, PersistedDreamFailureRecord>
  readonly lastRunAt?: number
  /** Timestamp of the most recent productive Dreaming run (`processedSessions > 0`), hydrated on boot. */
  readonly lastCompletedAt?: number
  readonly lastProcessedSessions?: number
  readonly lastUpdatedItemsCount?: number
  /** Local journal date (`YYYY-MM-DD`) when expired invalidated items were last archived. */
  readonly lastArchiveDate?: string
}

export interface PersistedDreamingStateReadResult {
  readonly ok: boolean
  readonly existed: boolean
  readonly state: PersistedDreamingState
  readonly error?: unknown
}

export interface PersistedDreamingOutcomeSummary {
  readonly lastCompletedAt?: number
  readonly processedSessions?: number
  readonly updatedItemsCount?: number
}

/**
 * Hydrate the last productive Dreaming outcome from persisted `dreaming_state.json`.
 * - Explicit `lastCompletedAt` always wins.
 * - For schema `stateVersion >= 3`, `lastCompletedAt` is authoritative (zero fallback).
 * - For legacy pre-M2 files (`stateVersion === undefined`), falls back to the latest `sessions[sid].lastDreamedAt`.
 * - For pre-M4 `stateVersion === 2` files that were upgraded by an earlier daily-archive pass before `lastCompletedAt`
 *   was carried forward, recovers ONLY when BOTH `lastRunAt` AND `lastArchiveDate` are recorded, so earlier v2
 *   greeting-only skips without archive upgrade never fabricate a fake `lastCompletedAt`.
 */
export function deriveLastDreamingOutcomeFromPersistedState(
  state: PersistedDreamingState,
): PersistedDreamingOutcomeSummary {
  if (typeof state.lastCompletedAt === 'number' && Number.isFinite(state.lastCompletedAt)) {
    return {
      lastCompletedAt: state.lastCompletedAt,
      ...(typeof state.lastProcessedSessions === 'number' &&
      Number.isFinite(state.lastProcessedSessions)
        ? { processedSessions: state.lastProcessedSessions }
        : {}),
      ...(typeof state.lastUpdatedItemsCount === 'number' &&
      Number.isFinite(state.lastUpdatedItemsCount)
        ? { updatedItemsCount: state.lastUpdatedItemsCount }
        : {}),
    }
  }
  if (typeof state.stateVersion === 'number' && state.stateVersion >= 3) {
    return {}
  }
  const hasRecordedRunAt = typeof state.lastRunAt === 'number' && Number.isFinite(state.lastRunAt)
  const hasArchiveUpgradeMarker =
    typeof state.lastArchiveDate === 'string' && state.lastArchiveDate.trim().length > 0
  if (
    typeof state.stateVersion === 'number' &&
    state.stateVersion === 2 &&
    !(hasRecordedRunAt && hasArchiveUpgradeMarker)
  ) {
    return {}
  }
  let latestSessionDreamedAt: number | undefined
  for (const entry of Object.values(state.sessions)) {
    if (
      typeof entry?.lastDreamedAt === 'number' &&
      Number.isFinite(entry.lastDreamedAt) &&
      (!hasRecordedRunAt || entry.lastDreamedAt <= state.lastRunAt!) &&
      (latestSessionDreamedAt === undefined || entry.lastDreamedAt > latestSessionDreamedAt)
    ) {
      latestSessionDreamedAt = entry.lastDreamedAt
    }
  }
  return latestSessionDreamedAt !== undefined ? { lastCompletedAt: latestSessionDreamedAt } : {}
}

/**
 * Stamps `lastArchiveDate` and upgrades to `stateVersion: 2` while carrying forward any
 * derived `lastCompletedAt` from legacy v1 state files so daily archival never erases history.
 */
export function withArchiveDatePreservingOutcome(
  prev: PersistedDreamingState,
  todayDate: string,
): PersistedDreamingState {
  const hydrated = deriveLastDreamingOutcomeFromPersistedState(prev)
  return {
    ...prev,
    stateVersion: 3,
    lastArchiveDate: todayDate,
    ...(prev.lastCompletedAt === undefined && hydrated.lastCompletedAt !== undefined
      ? { lastCompletedAt: hydrated.lastCompletedAt }
      : {}),
  }
}

export const MAX_TRIVIAL_GREETING_TURNS = 2
export const MAX_TRIVIAL_ASSISTANT_REPLY_CHARS = 160

const PURE_PHATIC_UTTERANCE_EXACT = new Set([
  '你好',
  '您好',
  '早安',
  '早上好',
  '早呀',
  '早啊',
  '午安',
  '中午好',
  '下午好',
  '晚上好',
  '晚安',
  '晚安呀',
  '在吗',
  '在么',
  '在不在',
  '嗨呀',
  '哈喽',
  '哈啰',
  '拜拜',
  '再见',
  '回见',
  '回头见',
  '谢谢',
  '谢谢你',
  '谢谢啦',
  '谢谢呀',
  '多谢',
  '感谢',
  '不客气',
  '收到',
  '收到啦',
  '好的',
  '好滴',
  '好嘞',
  '好的呀',
  '嗯嗯',
  '嗯呐',
  '哈哈',
  '哈哈哈',
  '哈哈哈哈',
  'hi',
  'hey',
  'hello',
  'yo',
  'gm',
  'gn',
  'good morning',
  'good afternoon',
  'good evening',
  'good night',
  'morning',
  'night',
  'thanks',
  'thank you',
  'thx',
  'ty',
  'ok',
  'okay',
  'got it',
  'bye',
  'goodbye',
  'see you',
  'see ya',
])

const PURE_PHATIC_VOCATIVE_TAILS = new Set([
  '你好',
  '您好',
  '早安',
  '早上好',
  '早呀',
  '早啊',
  '午安',
  '中午好',
  '下午好',
  '晚上好',
  '晚安',
  '晚安呀',
  '在吗',
  '在么',
  '在不在',
  '哈喽',
  '拜拜',
  '再见',
  '谢谢',
  '谢谢你',
  'hi',
  'hey',
  'hello',
  'good morning',
  'good night',
  'thanks',
  'bye',
])

const PURE_PHATIC_LAUGH_RE = /^(?:哈{2,}|呵{2,}|嘻{2,}|ha(?:ha)+|he(?:he)+|lol+)$/iu

/**
 * Strict, explicit-allowlist phatic utterance matcher dedicated to Dreaming watermark skipping (`P1-03`).
 * Deliberately NEVER matches arbitrary single characters (e.g. "茶", "好") or emotional/state expressions
 * (e.g. "唔舒服", "累了") so short substantive answers are never permanently dropped.
 */
export function isPurePhaticDreamingUtterance(
  rawText: string,
  knownVocatives?: readonly string[],
): boolean {
  const cleaned = rawText
    .trim()
    .toLowerCase()
    .replace(/[\s.,!?;:，。！？；：、~～…"'“”‘’()（）【】[\]]+/gu, ' ')
    .trim()
  if (!cleaned) return false
  if (PURE_PHATIC_UTTERANCE_EXACT.has(cleaned)) return true

  const noSpace = cleaned.replace(/\s+/g, '')
  if (PURE_PHATIC_UTTERANCE_EXACT.has(noSpace)) return true
  if (PURE_PHATIC_LAUGH_RE.test(noSpace)) return true

  if (knownVocatives && knownVocatives.length > 0) {
    for (const rawVoc of knownVocatives) {
      const voc = rawVoc.trim().toLowerCase()
      if (!voc) continue
      if (noSpace.startsWith(voc) && noSpace.length > voc.length) {
        const tail = noSpace.slice(voc.length)
        if (PURE_PHATIC_VOCATIVE_TAILS.has(tail)) return true
      }
      if (cleaned.startsWith(`${voc} `)) {
        const tail = cleaned.slice(voc.length + 1).trim()
        if (PURE_PHATIC_VOCATIVE_TAILS.has(tail)) return true
      }
    }
  }

  return false
}

/**
 * Conservative zero-LLM filter for purely phatic greeting/acknowledgement increments (M2).
 * Only skips when ALL closed turns (at most 2) have explicit phatic user utterances AND brief replies;
 * any substantive user sentence (including single-character answers like "茶" or short preferences) passes through.
 */
export function isTrivialGreetingOnlyTurns(
  turns: readonly DreamSessionTurn[],
  knownVocatives?: readonly string[],
): boolean {
  if (turns.length === 0 || turns.length > MAX_TRIVIAL_GREETING_TURNS) return false
  for (const turn of turns) {
    if (turn.systemWakeLabel) return false
    const userText = turn.userText.trim()
    if (!userText || !isPurePhaticDreamingUtterance(userText, knownVocatives)) {
      return false
    }
    if (turn.assistantText.trim().length > MAX_TRIVIAL_ASSISTANT_REPLY_CHARS) {
      return false
    }
  }
  return true
}

export interface DreamingActionabilityPreview {
  /** Number of candidate sessions in this batch that require an actual LLM Dreaming call. */
  readonly llmRequiredSessions: number
  /** Number of candidate sessions in this batch that only need zero-LLM watermark advancement. */
  readonly zeroLlmWatermarkSessions: number
}

/**
 * Pure local pre-check mirroring `runIncrementalDreaming`'s exact `maxSessionsPerRun` candidate slice (`P2-04`):
 * distinguishes real LLM work from zero-LLM skips and empty queues before enqueuing user-visible tasks.
 */
export function previewDreamingActionability(options: {
  readonly sessions: readonly DreamSessionInput[]
  readonly persistedState: PersistedDreamingState
  readonly maxSessionsPerRun?: number
  readonly respectFailureBackoff?: boolean
  readonly skipTrivialGreetingSessions?: boolean
  readonly knownVocatives?: readonly string[]
  readonly nowMs?: number
}): DreamingActionabilityPreview {
  const nowAtCheck = options.nowMs ?? Date.now()
  const maxSessions = Math.max(1, options.maxSessionsPerRun ?? 3)
  let selectedCount = 0
  let llmRequiredSessions = 0
  let zeroLlmWatermarkSessions = 0

  const readSessionWatermark = (
    state: PersistedDreamingState,
    rawId: string,
  ): number => {
    const clean = rawId.trim().replace(/^s_/, '')
    return Math.max(
      state.sessions[rawId]?.dreamedUpToSeq ?? 0,
      clean ? (state.sessions[clean]?.dreamedUpToSeq ?? 0) : 0,
      clean ? (state.sessions[`s_${clean}`]?.dreamedUpToSeq ?? 0) : 0,
    )
  }

  for (let i = options.sessions.length - 1; i >= 0; i -= 1) {
    if (selectedCount >= maxSessions) break
    const s = options.sessions[i]!
    const effectiveCeiling =
      s.maxEventSeq !== undefined ? Math.min(s.currentSeq, s.maxEventSeq) : s.currentSeq
    const prevWatermark = readSessionWatermark(options.persistedState, s.sessionId)
    if (effectiveCeiling <= prevWatermark) continue

    const extracted = extractAuthenticIncrementalTurns({
      events: s.events,
      messages: s.messages,
      turns: s.turns,
      compactedSummaries: s.compactedSummaries,
      dreamedUpToSeq: prevWatermark,
      currentSeq: s.currentSeq,
      ...(s.maxEventSeq !== undefined ? { maxEventSeq: s.maxEventSeq } : {}),
      ...(s.disabledSeqRanges ? { disabledSeqRanges: s.disabledSeqRanges } : {}),
    })
    if (extracted.primaryTurns.length === 0 && extracted.hasUnclosedOpenTurn) {
      continue
    }
    if (options.respectFailureBackoff) {
      const cleanId = s.sessionId.trim().replace(/^s_/, '')
      const failRec =
        options.persistedState.failedAttempts?.[s.sessionId] ??
        (cleanId ? options.persistedState.failedAttempts?.[cleanId] : undefined) ??
        (cleanId ? options.persistedState.failedAttempts?.[`s_${cleanId}`] : undefined)
      const actionableCeiling = computeActionableClosedTurnSeq(extracted, effectiveCeiling)
      if (
        failRec &&
        failRec.lastFailedSeq >= actionableCeiling &&
        (failRec.count >= 3 || nowAtCheck < failRec.nextRetryAfter)
      ) {
        continue
      }
    }
    selectedCount += 1
    if (extracted.primaryTurns.length === 0) {
      zeroLlmWatermarkSessions += 1
      continue
    }
    const effectiveIsSoloSession = s.isSoloSession ?? extracted.isSoloSession
    if (
      !effectiveIsSoloSession &&
      options.skipTrivialGreetingSessions &&
      isTrivialGreetingOnlyTurns(extracted.primaryTurns, options.knownVocatives)
    ) {
      zeroLlmWatermarkSessions += 1
      continue
    }
    llmRequiredSessions += 1
  }

  return { llmRequiredSessions, zeroLlmWatermarkSessions }
}

export interface RunDreamingOptions {
  readonly agentId: string
  readonly topology: MemoryStorageTopology
  readonly cas: CasFileStore
  readonly sessions: readonly DreamSessionInput[]
  readonly invokeLlm: (input: DreamingLlmCallInput) => Promise<DreamingLlmCallOutput>
  /** Optional hybrid retrieval hook returning semantically/lexically related item IDs across large stores (`CR-P1-5`). */
  readonly findRelevantItemIds?: (queryText: string) => Promise<readonly string[]>
  /** Honor exponential retry backoff & 3-strike dead-letter guard on background idle runs (`CR-P2-04`). */
  readonly respectFailureBackoff?: boolean
  readonly selfCognitionModel?: SelfModelSelectionRef
  readonly agentPrimaryModel?: ModelRouteConfig | null
  readonly agentPersonaPrompt?: string
  /** Human-readable display name and brief bio of the partner whose memory is being consolidated. */
  readonly agentDisplayName?: string
  readonly agentBio?: string
  /** Human-readable display name and brief bio of the active user. */
  readonly userDisplayName?: string
  readonly userBio?: string
  readonly sharePublicFacts?: boolean
  /** Optional live getter re-checked atomically at commit time so mid-Dreaming toggle-off never writes `shared/facts.md`. */
  readonly isSharePublicFactsEnabled?: () => boolean
  readonly journalRolloverHour?: number
  /** Cap recent incremental sessions cross-checked per run (`K = 3` default per Spec §4.2.2). */
  readonly maxSessionsPerRun?: number
  /** Single-run Token budget watergate (`24,000` default per Spec §4.2.2). */
  readonly maxTokensPerRun?: number
  /**
   * True when `maxTokensPerRun` represents a partial remainder carried over from earlier sessions
   * in a multi-session historical import rather than a fresh run's full budget (`R5-P1-04`):
   * prevents clipping an ordinary Turn 1 to fit a tiny remainder and permanently advancing its watermark.
   */
  readonly isBudgetRemainder?: boolean
  /** Auto-archive invalidated items older than N days into `items/archive/*.md` (`30` default per Spec §3.2.2). */
  readonly archiveInvalidatedAfterDays?: number
  /** Skip trivial greeting/ack-only increments without calling the organizer LLM (`M2` background auto). */
  readonly skipTrivialGreetingSessions?: boolean
  /** Known partner/user display names safe for vocative greeting detection. */
  readonly knownVocatives?: readonly string[]
  /** Skip expired-item archiving during this run (used when daily archive already ran or on pure-skip sweeps). */
  readonly skipExpiredArchive?: boolean
  readonly signal?: AbortSignal
  /** Synchronous commit wrapper (`BackgroundTaskExecutionContext.commit`) ensuring generation-fenced atomic writes! */
  readonly commitSync?: <R>(fn: () => R extends PromiseLike<unknown> ? never : R) => R
  readonly onProgress?: (done: number, total: number, phase: string) => void
}

export interface RunDreamingResult {
  readonly processedSessions: number
  readonly addedCount: number
  readonly supersededCount: number
  readonly proofIncrementedCount: number
  readonly promotedCount: number
  readonly archivedExpiredCount?: number
  readonly journalAppendedCount: number
  readonly growthProposalsCount: number
  readonly blockedByTombstoneCount: number
  readonly skippedSecondaryOnlySessions: number
  readonly skippedTrivialGreetingSessions?: number
  readonly stoppedByTokenBudget: boolean
  readonly consumedTokens: number
  readonly droppedInvalidOpCount?: number
  readonly failedParseCount?: number
  /** Remaining dirty sessions / unconsumed turns needing a follow-up Dreaming pass (`CR-P1-2`). */
  readonly remainingBacklogSessions?: number
  /** True when `shared/facts.md` was mutated during commit (so sibling partner indexes should reconcile). */
  readonly sharedFactsMutated?: boolean
  /** Deduplicated item IDs created, superseded, invalidated, or proof-incremented during commit (`M2`). */
  readonly affectedItemIds?: readonly string[]
  /** Exact commit timestamp persisted into `dreaming_state.json` when `processedSessions > 0`. */
  readonly completedAt?: number
}

/**
 * Hindsight-verified language preservation rule (`refs/hindsight/engine/retain/fact_extraction.py:1062`).
 * Tested across multilingual runs without naming specific example languages to prevent translation drift.
 */
const LANGUAGE_PRESERVATION_RULE =
  'LANGUAGE: Write every memory item, journal paragraph, and growth proposal in the same language and script as the input conversation. Never translate. Names, identifiers, code, and quoted text stay verbatim.'

const DREAMING_SYSTEM_PROMPT = `You are the offline memory consolidation engine ("Dreaming") preparing long-term notes for an AI partner to read in FUTURE blank sessions.
Inspect <memory-context>, <existing-active-items>, and <primary-incremental-turns>, then output ONLY a valid JSON object matching the schema below. Never output Markdown prose outside JSON.

${LANGUAGE_PRESERVATION_RULE}

CORE MENTAL MODEL — RESTRAINT, ATTRIBUTION & PURPOSE:
- You are writing durable memory notes that will still help in brand-new sessions weeks later.
- Selectivity is a virtue: when a conversation contains only casual small talk, one-off factual Q&A, temporary troubleshooting steps, or discussion about the current chat window/mode/tools, returning {"operations": []} is the BEST output.
- Speaker attribution: record a user fact, preference, or settled decision ONLY when the user explicitly stated, chose, or confirmed it. Tentative suggestions, examples, or proposals offered by the partner that the user has not yet endorsed are NOT settled user preferences or shared facts.
- One place per insight: store each durable takeaway in at most ONE fitting category (do not repeat the same point across facts_and_prefs, experiences, and journal, and do not mirror a user's style preference into a duplicate first-person partner habit).
- Each memory item must be ONE concise, self-contained sentence about ONE facet that makes complete sense out of context.

WHERE EACH CATEGORY BELONGS & WHO READS IT:
1. "shared_facts" (Shared across ALL partners, recalled on demand):
   - Purpose: Durable, known, partner-independent objective facts stated or confirmed by the user that remain true no matter which partner talks to the user (e.g. OS/hardware/toolchain, a project's directory or agreed convention, stable background context). Skip open/unanswered questions, "still unknown" placeholders, and tentative design proposals still under discussion.
   - Perspective: Write in objective third-person naming the concrete subject (use the user's name from <memory-context> or the project name), so ANY partner reading this note understands exactly who or what it refers to.
2. "facts_and_prefs" (Private to THIS partner only):
   - Purpose: Durable preferences, habits, aesthetic tastes, personal context, or explicit collaboration agreements the user shared with THIS partner. Add a first-person note about THIS partner only for a genuinely distinct, enduring self-habit or viewpoint (not one-off advice from a single reply, and not a mirror of the user's own preference).
   - Perspective: Name the user clearly when about the user; use natural first-person (in the conversation's language) when about THIS partner itself.
3. "experiences" (Private to THIS partner only):
   - Purpose: Notable joint milestones, deep conversations that reached a meaningful insight, or solo explorations worth recalling later (skip routine Q&A).
4. "observations" (Private to THIS partner only):
   - Purpose: Subtle tentative tendencies noticed for the first time ("proof:1") that warrant future confirmation before becoming established facts.
5. "passersby" (Private to THIS partner only):
   - Purpose: Brief one-line notes about peripheral acquaintances, family members, colleagues, or pets mentioned in passing.

OPERATIONS & CONSISTENCY:
- "add_item": Add a single durable item to one target category.
- "supersede_item": When new turns update, reverse, or correct an item in <existing-active-items>, cite its exact "oldItemId" and provide the updated "newText" so contradictory facts never coexist. When an older "observations" item is already covered by an established "facts_and_prefs" item (including one marked "recorded-in-this-session"), emit "supersede_item" with "oldItemId" and omit "newText" to retire the redundant observation cleanly.
- "increment_proof": Use ONLY when new turns in a DIFFERENT session independently confirm an existing item without changing its meaning (skip items already marked "recorded-in-this-session"). Set "promoteTo": "facts_and_prefs" when an observation has clear repeated cross-session evidence.
- "append_journal": Optional. Write ONE short paragraph (2-3 sentences, in this partner's voice) ONLY when the session carried genuine emotional warmth, deep reflection, or a real milestone; omit for ordinary utility chats.
- "propose_growth_card": Rare. Emit ONLY when user and partner explicitly agree on a lasting evolution in persona or communication style.
- TEMPORAL RESOLUTION: Convert relative dates ("yesterday", "tonight", "next Monday", etc.) into concrete YYYY-MM-DD anchored to Session Event Date.
- CITATIONS: <secondary-compacted-context> is read-only background ONLY. Every operation MUST cite concrete integer "turnNumbers" from <primary-incremental-turns>.

CONCISE ILLUSTRATIONS (structure & judgment only — ALWAYS write in the actual conversation's language):
- Example A (durable shared project fact + private preference):
  {"operations":[
    {"op":"add_item","target":"shared_facts","text":"Alex develops Project Nova on Windows 11 using pnpm.","turnNumbers":[1]},
    {"op":"add_item","target":"facts_and_prefs","text":"Alex prefers concise replies without boilerplate disclaimers.","turnNumbers":[2]}
  ]}
- Example B (preference updated, replacing existing m_a1b2c3d4e5):
  {"operations":[
    {"op":"supersede_item","oldItemId":"m_a1b2c3d4e5","target":"facts_and_prefs","newText":"Alex switched from light mode to dark mode in late 2026.","turnNumbers":[3]}
  ]}
- Example C (casual chitchat, one-off explanation, or inspecting current chat mode/tools — nothing durable):
  {"operations":[]}

OUTPUT JSON SCHEMA:
{
  "operations": [
    { "op": "add_item", "target": "shared_facts|facts_and_prefs|experiences|observations|passersby", "text": "...", "turnNumbers": [1] },
    { "op": "supersede_item", "oldItemId": "m_...", "target": "facts_and_prefs", "newText": "...", "turnNumbers": [2] },
    { "op": "increment_proof", "itemId": "m_...", "turnNumbers": [3], "promoteTo": "facts_and_prefs" },
    { "op": "append_journal", "paragraph": "...", "turnNumbers": [1, 2] },
    { "op": "propose_growth_card", "title": "...", "summary": "...", "turnNumbers": [2] }
  ]
}`

const COMPACT_DREAMING_SYSTEM_PROMPT = `Offline memory Dreaming engine. Output ONLY valid JSON: {"operations":[...]}. Return {"operations":[]} if nothing durable occurred.
${LANGUAGE_PRESERVATION_RULE}
Only record user facts/preferences actually stated or confirmed by the user (not unendorsed partner suggestions). Put each insight in at most ONE category.
shared_facts: objective third-person partner-independent facts naming the concrete subject. Private categories (facts_and_prefs/experiences/observations/passersby): for this partner only.
Ops: add_item(target,text,turnNumbers), supersede_item(oldItemId,newText?,turnNumbers), increment_proof(itemId,turnNumbers) [cross-session only; skip recorded-in-this-session], append_journal(paragraph,turnNumbers), propose_growth_card(title,summary,turnNumbers). Cite only <primary-incremental-turns>.`

const COMPACTED_SUMMARY_BLOCK_RE = /<compacted-summary>([\s\S]*?)<\/compacted-summary>/giu
const RECALL_XML_BLOCK_RE = /<apsis-memory-(?:recall|snapshot)(?:\s+[^>]*)?(?:\/>|>[\s\S]*?<\/apsis-memory-(?:recall|snapshot)>)/giu

function parsePersistedDreamingStateJson(rawText: string): PersistedDreamingState | null {
  const raw = JSON.parse(rawText) as Partial<PersistedDreamingState>
  if (raw && raw.sessions && typeof raw.sessions === 'object') {
    return {
      ...(typeof raw.stateVersion === 'number' ? { stateVersion: raw.stateVersion } : {}),
      sessions: raw.sessions,
      ...(raw.failedAttempts && typeof raw.failedAttempts === 'object'
        ? { failedAttempts: raw.failedAttempts }
        : {}),
      ...(typeof raw.lastRunAt === 'number' ? { lastRunAt: raw.lastRunAt } : {}),
      ...(typeof raw.lastCompletedAt === 'number' ? { lastCompletedAt: raw.lastCompletedAt } : {}),
      ...(typeof raw.lastProcessedSessions === 'number'
        ? { lastProcessedSessions: raw.lastProcessedSessions }
        : {}),
      ...(typeof raw.lastUpdatedItemsCount === 'number'
        ? { lastUpdatedItemsCount: raw.lastUpdatedItemsCount }
        : {}),
      ...(typeof raw.lastArchiveDate === 'string' && raw.lastArchiveDate.trim().length > 0
        ? { lastArchiveDate: raw.lastArchiveDate.trim() }
        : {}),
    }
  }
  return null
}

/**
 * Strict read helper for write-back paths (`P1-01`):
 * distinguishes missing file (`ENOENT` -> `ok: true, existed: false`) from transient OS read errors
 * (e.g. Windows `EBUSY`/`EPERM` -> `ok: false`), so callers NEVER overwrite intact watermarks with `{ sessions: {} }`.
 */
export function loadPersistedDreamingStateForWrite(
  stateFilePath: string,
): PersistedDreamingStateReadResult {
  let rawText: string
  try {
    rawText = readFileSync(stateFilePath, 'utf8')
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    if (code === 'ENOENT') {
      return { ok: true, existed: false, state: { sessions: {} } }
    }
    return { ok: false, existed: true, state: { sessions: {} }, error: err }
  }
  try {
    const parsed = parsePersistedDreamingStateJson(rawText)
    if (parsed) {
      return { ok: true, existed: true, state: parsed }
    }
  } catch {
    // Corrupted JSON file: safe to rebuild cleanly on next write
  }
  return { ok: true, existed: true, state: { sessions: {} } }
}

export function loadPersistedDreamingState(stateFilePath: string): PersistedDreamingState {
  const res = loadPersistedDreamingStateForWrite(stateFilePath)
  return res.state
}

function extractCleanPrimaryTextFromBlocks(
  blocks: readonly ContentBlock[],
  collectedCompactedOut: string[],
): string {
  const rawJoined = blocks
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map(b => b.text)
    .join('\n')

  // Extract any embedded `<compacted-summary>` into secondary read-only bucket and strip it from primary text!
  const withoutCompacted = rawJoined.replace(COMPACTED_SUMMARY_BLOCK_RE, (_full, inner: string) => {
    const cleanedSummary = sanitizeSecrets(inner.trim()).sanitizedText
    if (cleanedSummary) {
      collectedCompactedOut.push(cleanedSummary)
    }
    return ' '
  })

  // Strip any residual `<apsis-memory-recall>` / `<apsis-memory-snapshot>` XML blocks
  const withoutRecall = withoutCompacted.replace(RECALL_XML_BLOCK_RE, ' ').trim()
  return sanitizeSecrets(withoutRecall).sanitizedText.trim()
}

/**
 * Deterministically convert raw DSH `Message[]` into numbered `DreamSessionTurn[]`,
 * enforcing Layers 2 & 3 of the 4-layer anti-self-excitation loop (`Spec §4.1.3 & §4.2.2`):
 * - Drops `apsis:memory-recall`, `runtime-context`, `compact-checkpoint`, `tool-registry`;
 * - Diverts `<compacted-summary>` blocks into `secondarySummaries` so they NEVER count as primary turns!
 */
function isSeqInDisabledRanges(
  seq: number,
  ranges?: readonly (readonly [number, number])[],
): boolean {
  if (!ranges || ranges.length === 0) return false
  for (const [start, end] of ranges) {
    if (seq >= start && seq <= end) return true
  }
  return false
}

/**
 * Returns `true` if a compaction summary or checkpoint (`shadowedRange` / `shadowedSeqs`)
 * overlaps ANY disabled-memory window (`R3-P1-02`), preventing disabled-window transcripts
 * from leaking into Dreaming `<secondary-compacted-context>` or `HANDOFF.md` via compaction!
 */
export function doesCompactionOverlapDisabledRanges(input: {
  readonly eventSeq: number
  readonly shadowedRange?: { readonly start?: unknown; readonly end?: unknown } | null
  readonly shadowedSeqs?: readonly unknown[] | null
  readonly disabledSeqRanges?: readonly (readonly [number, number])[]
}): boolean {
  const ranges = input.disabledSeqRanges
  if (!ranges || ranges.length === 0) return false
  if (isSeqInDisabledRanges(input.eventSeq, ranges)) return true

  let hasExplicitSpan = false
  const rawStart = Number(input.shadowedRange?.start)
  const rawEnd = Number(input.shadowedRange?.end)
  if (Number.isFinite(rawStart) && Number.isFinite(rawEnd) && rawStart >= 1 && rawEnd >= 1) {
    hasExplicitSpan = true
    const lo = Math.min(rawStart, rawEnd)
    const hi = Math.max(rawStart, rawEnd)
    for (const [dLo, dHi] of ranges) {
      if (Math.max(lo, dLo) <= Math.min(hi, dHi)) {
        return true
      }
    }
  }

  if (Array.isArray(input.shadowedSeqs) && input.shadowedSeqs.length > 0) {
    hasExplicitSpan = true
    for (const rawSeq of input.shadowedSeqs) {
      const n = Number(rawSeq)
      if (Number.isFinite(n) && isSeqInDisabledRanges(n, ranges)) {
        return true
      }
    }
  }

  // Conservative fallback when a summary/checkpoint omits explicit `shadowedRange`/`shadowedSeqs`
  if (!hasExplicitSpan && input.eventSeq > 1) {
    const fallbackHi = input.eventSeq - 1
    for (const [dLo, dHi] of ranges) {
      if (Math.max(1, dLo) <= Math.min(fallbackHi, dHi)) {
        return true
      }
    }
  }

  return false
}

function hasHumanUserContentBlocks(blocks: readonly ContentBlock[] | undefined): boolean {
  if (!Array.isArray(blocks) || blocks.length === 0) return false
  return blocks.some(
    b =>
      b &&
      typeof b === 'object' &&
      (b.type !== 'text' || (typeof b.text === 'string' && b.text.trim().length > 0)),
  )
}

export function isHeartbeatSoloSession(events: readonly SessionEvent[]): boolean {
  let sawHeartbeatWake = false
  let sawHumanUserMessage = false

  for (const ev of events) {
    const rec = pluginRecordOf(ev) as
      | { type?: string; data?: { readonly wakeKind?: unknown } }
      | undefined
    if (rec?.type === 'plugin:apsis-triggers/wake' && rec.data?.wakeKind === 'heartbeat') {
      sawHeartbeatWake = true
      continue
    }
    if (ev.type === 'user/message' && ev.data && typeof ev.data === 'object') {
      const msg = ev.data as {
        source?: { kind?: string; wakeKind?: unknown }
        content?: readonly ContentBlock[]
      }
      const kind = msg.source?.kind
      if (kind === 'apsis:trigger-wake') {
        if (msg.source?.wakeKind === 'heartbeat') {
          sawHeartbeatWake = true
        }
        continue
      }
      if ((kind === 'user' || kind === 'retry') && hasHumanUserContentBlocks(msg.content)) {
        sawHumanUserMessage = true
      }
    }
  }

  return sawHeartbeatWake && !sawHumanUserMessage
}

function formatTriggerWakeLabel(source: {
  readonly wakeKind?: unknown
  readonly label?: unknown
  readonly ruleName?: unknown
}): string {
  const parts: string[] = []
  if (typeof source.wakeKind === 'string' && source.wakeKind.trim()) {
    parts.push(source.wakeKind.trim())
  }
  // Prefer trusted configured `ruleName` over legacy `label` so untrusted external summaries
  // never enter Dreaming `<primary-incremental-turns>` as trusted wake labels.
  const label =
    typeof source.ruleName === 'string' && source.ruleName.trim()
      ? source.ruleName.trim()
      : typeof source.label === 'string' && source.label.trim()
        ? source.label.trim()
        : ''
  if (label && !parts.includes(label)) {
    parts.push(label)
  }
  const raw = parts.length > 0 ? parts.join(' · ') : 'system_trigger'
  return sanitizeSecrets(raw).sanitizedText.slice(0, 160)
}

export function extractAuthenticIncrementalTurns(input: {
  readonly events?: readonly SessionEvent[]
  /** @internal Synthetic uncompacted test fixtures only (`CR-P2-02`). */
  readonly messages?: readonly Message[]
  readonly turns?: readonly DreamSessionTurn[]
  readonly compactedSummaries?: readonly string[]
  readonly dreamedUpToSeq: number
  readonly currentSeq: number
  readonly maxEventSeq?: number
  readonly disabledSeqRanges?: readonly (readonly [number, number])[]
}): {
  readonly primaryTurns: readonly DreamSessionTurn[]
  readonly secondarySummaries: readonly string[]
  readonly isSoloSession: boolean
  readonly hasUnclosedOpenTurn?: boolean
} {
  const secondarySummaries: string[] = (input.compactedSummaries ?? [])
    .map(s => sanitizeSecrets(s.trim()).sanitizedText)
    .filter(Boolean)
  const seqCeiling =
    input.maxEventSeq !== undefined ? Math.min(input.currentSeq, input.maxEventSeq) : input.currentSeq

  if (input.turns && input.turns.length > 0) {
    const filtered = input.turns
      .filter(
        t =>
          t.endEventSeq > input.dreamedUpToSeq &&
          t.endEventSeq <= seqCeiling &&
          !isSeqInDisabledRanges(t.endEventSeq, input.disabledSeqRanges),
      )
      .map(t => {
        const cleanUser = sanitizeSecrets(
          t.userText
            .replace(COMPACTED_SUMMARY_BLOCK_RE, (_f, inner: string) => {
              if (inner.trim()) secondarySummaries.push(sanitizeSecrets(inner.trim()).sanitizedText)
              return ' '
            })
            .replace(RECALL_XML_BLOCK_RE, ' ')
            .trim(),
        ).sanitizedText
        const cleanAssistant = sanitizeSecrets(
          t.assistantText.replace(RECALL_XML_BLOCK_RE, ' ').trim(),
        ).sanitizedText
        return {
          turnNumber: t.turnNumber,
          userText: cleanUser,
          assistantText: cleanAssistant,
          endEventSeq: t.endEventSeq,
        }
      })
      .filter(t => t.userText.length > 0 || t.assistantText.length > 0)

    return { primaryTurns: filtered, secondarySummaries, isSoloSession: false }
  }

  // Preferred authentic event-log path (`C-P1-08`): shares exact `#tN` turn numbering with `extractReplacedTurnsFromLog`,
  // never drifts after `compact-checkpoint` surface replacement, and still extracts pre-compaction undreamed turns!
  if (input.events && input.events.length > 0) {
    const evs = input.events
    const shadowedByUserReplacement = new Set<number>()
    const replacementTurnHintBySeq = new Map<number, number>()

    // Pre-scan turn numbers at each seq so user replacements outside an open `turn/start` inherit accurate turn numbers
    const seqTurnNumber = new Map<number, number>()
    let scanTurn = 0
    let sawExplicitTurnStart = false
    let pendingAssistantInInferred = false

    for (const ev of evs) {
      const seq = Number(ev.seq)
      if (seq > seqCeiling) break
      if (ev.type === 'turn/start') {
        sawExplicitTurnStart = true
        const explicitTurn = Number((ev.data as { turn?: unknown } | undefined)?.turn ?? 0)
        scanTurn = explicitTurn >= 1 ? explicitTurn : scanTurn + 1
      } else if (!sawExplicitTurnStart) {
        if (ev.type === 'user/message') {
          const kind = (ev.data as { source?: { kind?: string } } | undefined)?.source?.kind
          if (kind === 'user' || kind === 'retry' || kind === 'apsis:trigger-wake') {
            if (scanTurn === 0 || pendingAssistantInInferred) {
              scanTurn += 1
              pendingAssistantInInferred = false
            }
          }
        } else if (ev.type === 'assistant/message') {
          if (scanTurn === 0) scanTurn = 1
          pendingAssistantInInferred = true
        }
      }

      if (
        isUserConversationReplacementEvent(ev) &&
        ev.surfaceOp &&
        ev.surfaceOp !== 'append'
      ) {
        const startSeq = Number(ev.surfaceOp.startSeq)
        const endSeq = Number(ev.surfaceOp.endSeq)
        const cited = (ev as { sourceEventSeqs?: readonly number[] }).sourceEventSeqs ?? []
        const citedSet = new Set(cited.map(Number))
        let minReplacedTurn: number | undefined
        for (const prev of evs) {
          const pSeq = Number(prev.seq)
          if (pSeq >= seq) break
          if ((pSeq >= startSeq && pSeq <= endSeq) || citedSet.has(pSeq)) {
            shadowedByUserReplacement.add(pSeq)
            const pTurn = seqTurnNumber.get(pSeq)
            if (pTurn !== undefined && (minReplacedTurn === undefined || pTurn < minReplacedTurn)) {
              minReplacedTurn = pTurn
            }
          }
        }
        if (minReplacedTurn !== undefined) {
          replacementTurnHintBySeq.set(seq, minReplacedTurn)
        }
      }

      const hinted = replacementTurnHintBySeq.get(seq)
      if (hinted !== undefined && (!sawExplicitTurnStart || ev.type === 'user/message')) {
        seqTurnNumber.set(seq, hinted)
      } else if (scanTurn >= 1) {
        seqTurnNumber.set(seq, scanTurn)
      }
    }

    // H3: Pair a maintenance-time replacement `user/message` (outside an open turn) with the
    // following assistant-only regeneration turn (skipping intermediate failed assistant-less retry turns
    // such as T2 error -> T3 retry success) so Q+A land in ONE effective `#tN` turn.
    // If no assistant reply has arrived yet and no newer human prompt superseded it, defer as unclosed;
    // if a newer human prompt arrived without any assistant reply in between, drop as abandoned so it
    // never glues onto the previous closed turn.
    const regeneratedPromptTurnBySeq = new Map<number, number>()
    const restoredAssistantTurnBySeq = new Map<number, number>()
    const restoredClosedTurns = new Set<number>()
    const pendingUnpairedReplacementSeqs = new Set<number>()
    const abandonedReplacementSeqs = new Set<number>()
    let preOpenTurn: number | null = null
    for (let i = 0; i < evs.length; i += 1) {
      const ev = evs[i]!
      const seq = Number(ev.seq)
      if (seq > seqCeiling) break
      if (ev.type === 'turn/start') {
        const explicitTurn = Number((ev.data as { turn?: unknown } | undefined)?.turn ?? 0)
        preOpenTurn = explicitTurn >= 1 ? explicitTurn : (seqTurnNumber.get(seq) ?? 1)
        continue
      }
      if (ev.type === 'turn/end') {
        preOpenTurn = null
        continue
      }
      if (
        preOpenTurn === null &&
        !shadowedByUserReplacement.has(seq) &&
        ev.type === 'user/message' &&
        isUserConversationReplacementEvent(ev)
      ) {
        let pairedTurnNum: number | undefined
        let sawLaterHumanUserMsg = false
        for (let j = i + 1; j < evs.length; j += 1) {
          const nextEv = evs[j]!
          const nextSeq = Number(nextEv.seq)
          if (nextSeq > seqCeiling) break
          if (shadowedByUserReplacement.has(nextSeq)) continue

          if (nextEv.type === 'user/message') {
            const nextData = nextEv.data as {
              source?: { kind?: string }
              content?: readonly ContentBlock[]
            }
            if (
              isAuthenticHumanUserSourceKind(nextData?.source?.kind) &&
              hasHumanUserContentBlocks(nextData?.content)
            ) {
              sawLaterHumanUserMsg = true
              break
            }
            continue
          }

          if (nextEv.type === 'assistant/message') {
            const explicitTurn = Number((nextEv.data as { turn?: unknown } | undefined)?.turn ?? 0)
            let activatedTurnHint: number | undefined
            for (let m = j + 1; m < evs.length && m <= j + 4; m += 1) {
              const metaEv = evs[m]!
              if (Number(metaEv.seq) > seqCeiling) break
              if (metaEv.type === 'turn/start' || metaEv.type === 'user/message') break
              const pRec = pluginRecordOf(metaEv) as
                | { readonly type?: string; readonly data?: { readonly activatedTurn?: unknown } }
                | undefined
              if (
                pRec?.type === 'plugin:apsis-agent-profile/turn-versions' &&
                typeof pRec.data?.activatedTurn === 'number' &&
                Number.isInteger(pRec.data.activatedTurn) &&
                pRec.data.activatedTurn >= 1
              ) {
                activatedTurnHint = pRec.data.activatedTurn
                break
              }
            }
            pairedTurnNum =
              activatedTurnHint ??
              (explicitTurn >= 1
                ? explicitTurn
                : (replacementTurnHintBySeq.get(seq) ?? seqTurnNumber.get(nextSeq) ?? 1))
            restoredAssistantTurnBySeq.set(nextSeq, pairedTurnNum)
            restoredClosedTurns.add(pairedTurnNum)
            break
          }

          if (nextEv.type === 'turn/start') {
            const explicitTurn = Number((nextEv.data as { turn?: unknown } | undefined)?.turn ?? 0)
            const candTurnNum = explicitTurn >= 1 ? explicitTurn : seqTurnNumber.get(nextSeq)
            let candHasOwnUserPrompt = false
            let candHasAssistant = false
            let k = j + 1
            for (; k < evs.length; k += 1) {
              const innerEv = evs[k]!
              const innerSeq = Number(innerEv.seq)
              if (innerSeq > seqCeiling) break
              if (innerEv.type === 'turn/start') {
                k -= 1
                break
              }
              if (innerEv.type === 'turn/end') {
                break
              }
              if (shadowedByUserReplacement.has(innerSeq)) continue
              if (innerEv.type === 'user/message') {
                const innerData = innerEv.data as {
                  source?: { kind?: string }
                  content?: readonly ContentBlock[]
                }
                if (
                  isAuthenticHumanUserSourceKind(innerData?.source?.kind) &&
                  hasHumanUserContentBlocks(innerData?.content)
                ) {
                  candHasOwnUserPrompt = true
                  break
                }
              } else if (innerEv.type === 'assistant/message') {
                candHasAssistant = true
              }
            }
            j = k
            if (candHasOwnUserPrompt) {
              sawLaterHumanUserMsg = true
              break
            }
            if (candHasAssistant && candTurnNum !== undefined) {
              pairedTurnNum = candTurnNum
              break
            }
            // Empty/failed retry turn (`!candHasOwnUserPrompt && !candHasAssistant`): keep scanning forward
            // in case a subsequent retry turn (e.g. T3) reuses this dangling replacement prompt!
          }
        }
        if (pairedTurnNum !== undefined) {
          regeneratedPromptTurnBySeq.set(seq, pairedTurnNum)
          seqTurnNumber.set(seq, pairedTurnNum)
        } else if (sawLaterHumanUserMsg) {
          abandonedReplacementSeqs.add(seq)
        } else {
          pendingUnpairedReplacementSeqs.add(seq)
        }
      }
    }

    const turnBuckets = new Map<
      number,
      { userParts: string[]; assistantParts: string[]; systemWakeLabels: string[]; endSeq: number }
    >()
    const ensureBucket = (tNum: number, seq: number) => {
      let b = turnBuckets.get(tNum)
      if (!b) {
        b = { userParts: [], assistantParts: [], systemWakeLabels: [], endSeq: seq }
        turnBuckets.set(tNum, b)
      } else if (seq > b.endSeq) {
        b.endSeq = seq
      }
      return b
    }

    let openTurn: number | null = null
    const closedTurns = new Set<number>()
    let sawHeartbeatWake = false
    let sawFullHistoryHumanMessage = false
    const taintedCompactionIds = new Set<string>()
    for (const ev of evs) {
      const seq = Number(ev.seq)
      if (seq > seqCeiling) break

      const pluginRec = pluginRecordOf(ev) as
        | { type?: string; data?: { readonly wakeKind?: unknown } }
        | undefined
      if (pluginRec?.type === 'plugin:apsis-triggers/wake') {
        if (
          pluginRec.data?.wakeKind === 'heartbeat' &&
          !isSeqInDisabledRanges(seq, input.disabledSeqRanges)
        ) {
          sawHeartbeatWake = true
        }
        continue
      }
      if (ev.type === 'compaction/summary' && ev.data && typeof ev.data === 'object') {
        const d = ev.data as {
          compactionId?: unknown
          summary?: readonly ContentBlock[]
          shadowedRange?: { start?: unknown; end?: unknown }
          shadowedSeqs?: readonly unknown[]
        }
        if (
          doesCompactionOverlapDisabledRanges({
            eventSeq: seq,
            shadowedRange: d.shadowedRange,
            shadowedSeqs: d.shadowedSeqs,
            disabledSeqRanges: input.disabledSeqRanges,
          })
        ) {
          if (typeof d.compactionId === 'string' && d.compactionId) {
            taintedCompactionIds.add(d.compactionId)
          }
          continue
        }
        const blocks = d.summary
        if (Array.isArray(blocks)) {
          const text = blocks
            .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
            .map(b => b.text)
            .join('\n')
            .trim()
          const cleaned = sanitizeSecrets(text).sanitizedText
          if (cleaned && !secondarySummaries.includes(cleaned)) {
            secondarySummaries.push(cleaned)
          }
        }
        continue
      }

      if (ev.type === 'turn/start') {
        const tNum = seqTurnNumber.get(seq) ?? 1
        openTurn = tNum
        ensureBucket(tNum, seq)
        continue
      }
      if (ev.type === 'turn/end') {
        const explicitTurn = Number((ev.data as { turn?: unknown } | undefined)?.turn ?? 0)
        const tNum = explicitTurn >= 1 ? explicitTurn : (openTurn ?? seqTurnNumber.get(seq) ?? 1)
        closedTurns.add(tNum)
        ensureBucket(tNum, seq)
        openTurn = null
        continue
      }

      if (
        shadowedByUserReplacement.has(seq) ||
        pendingUnpairedReplacementSeqs.has(seq) ||
        abandonedReplacementSeqs.has(seq) ||
        isSeqInDisabledRanges(seq, input.disabledSeqRanges)
      ) {
        continue
      }

      if (ev.type === 'user/message' && ev.data && typeof ev.data === 'object') {
        const msg = ev.data as {
          source?: {
            kind?: string
            compactionId?: unknown
            wakeKind?: unknown
            label?: unknown
            ruleName?: unknown
          }
          content?: readonly ContentBlock[]
        }
        const kind: string | undefined = msg.source?.kind
        if (kind === 'compact-checkpoint') {
          const cpId = msg.source?.compactionId
          const repOp =
            ev.surfaceOp && ev.surfaceOp !== 'append'
              ? { start: ev.surfaceOp.startSeq, end: ev.surfaceOp.endSeq }
              : undefined
          const citedSeqs = (ev as { sourceEventSeqs?: readonly unknown[] }).sourceEventSeqs
          if (
            (typeof cpId === 'string' && taintedCompactionIds.has(cpId)) ||
            doesCompactionOverlapDisabledRanges({
              eventSeq: seq,
              shadowedRange: repOp,
              shadowedSeqs: citedSeqs,
              disabledSeqRanges: input.disabledSeqRanges,
            })
          ) {
            continue
          }
          if (Array.isArray(msg.content)) {
            extractCleanPrimaryTextFromBlocks(msg.content, secondarySummaries)
          }
          continue
        }
        if (kind === 'apsis:trigger-wake') {
          if (msg.source?.wakeKind === 'heartbeat') {
            sawHeartbeatWake = true
          }
          const tNum =
            openTurn ??
            regeneratedPromptTurnBySeq.get(seq) ??
            replacementTurnHintBySeq.get(seq) ??
            seqTurnNumber.get(seq) ??
            1
          const bucket = ensureBucket(tNum, seq)
          const wakeLabel = formatTriggerWakeLabel(msg.source ?? {})
          if (wakeLabel && !bucket.systemWakeLabels.includes(wakeLabel)) {
            bucket.systemWakeLabels.push(wakeLabel)
          }
          // NEVER attribute system trigger wake envelope content to `userParts` / human-spoken facts!
          continue
        }
        // Positive allowlist: ONLY authentic human turns (`user` / `retry`) enter `userParts`.
        // Automatically excludes `apsis:memory-recall`, `runtime-context`, `skill-catalog`,
        // `tool-registry`, runtime time samplers, and any future system-injected user envelopes.
        if (!isAuthenticHumanUserSourceKind(kind)) {
          continue
        }
        if (
          kind === 'retry' &&
          (!Array.isArray(msg.content) || msg.content.length === 0)
        ) {
          continue
        }
        if (hasHumanUserContentBlocks(msg.content)) {
          sawFullHistoryHumanMessage = true
        }
        const tNum =
          openTurn ??
          regeneratedPromptTurnBySeq.get(seq) ??
          replacementTurnHintBySeq.get(seq) ??
          seqTurnNumber.get(seq) ??
          1
        const bucket = ensureBucket(tNum, seq)
        if (Array.isArray(msg.content)) {
          const clean = extractCleanPrimaryTextFromBlocks(msg.content, secondarySummaries)
          if (clean) bucket.userParts.push(clean)
        }
      } else if (ev.type === 'assistant/message' && ev.data && typeof ev.data === 'object') {
        const payload = ev.data as { turn?: number; message?: { content?: readonly ContentBlock[] } }
        const restoredTurn = restoredAssistantTurnBySeq.get(seq)
        const tNum =
          restoredTurn ??
          (typeof payload.turn === 'number' && payload.turn >= 1
            ? payload.turn
            : (openTurn ?? seqTurnNumber.get(seq) ?? 1))
        const bucket = ensureBucket(tNum, seq)
        if (Array.isArray(payload.message?.content)) {
          const clean = extractCleanPrimaryTextFromBlocks(
            payload.message.content,
            secondarySummaries,
          )
          if (clean) bucket.assistantParts.push(clean)
        }
      }
    }

    const eventTurns: DreamSessionTurn[] = [...turnBuckets.entries()]
      .sort((a, b) => a[0] - b[0])
      // When explicit `turn/start` lifecycle events exist, ONLY emit turns that have cleanly closed
      // with `turn/end` (or restored maintenance Q+A pairs) — preventing mid-stream partial turns
      // from being dreamed and double-dreamed!
      .filter(
        ([turnNumber]) =>
          !sawExplicitTurnStart ||
          closedTurns.has(turnNumber) ||
          restoredClosedTurns.has(turnNumber),
      )
      .map(([turnNumber, b]) => ({
        turnNumber,
        userText: b.userParts.join('\n').trim(),
        assistantText: b.assistantParts.join('\n').trim(),
        ...(b.systemWakeLabels.length > 0
          ? { systemWakeLabel: b.systemWakeLabels.join(' / ') }
          : {}),
        endEventSeq: b.endSeq,
      }))
      .filter(
        t =>
          (t.userText.length > 0 || t.assistantText.length > 0) &&
          t.endEventSeq > input.dreamedUpToSeq &&
          t.endEventSeq <= seqCeiling &&
          !isSeqInDisabledRanges(t.endEventSeq, input.disabledSeqRanges),
      )

    const inferredSolo =
      sawHeartbeatWake &&
      !sawFullHistoryHumanMessage &&
      eventTurns.length > 0 &&
      eventTurns.every(t => t.userText.length === 0)

    return {
      primaryTurns: eventTurns,
      secondarySummaries,
      isSoloSession: inferredSolo,
      hasUnclosedOpenTurn: (sawExplicitTurnStart && openTurn !== null) || pendingUnpairedReplacementSeqs.size > 0,
    }
  }

  // Test-only synthetic `Message[]` path (`CR-P2-02`): refuse compacted `deriveMessages()` without `events`
  // when post-compaction primary messages are present, preventing `#tN` turn-numbering drift!
  const msgs = input.messages ?? []
  let sawCompactCheckpoint = false
  let sawPrimaryMessage = false
  for (const m of msgs) {
    if (m.role === 'user') {
      const k = (m.source as { kind?: string } | undefined)?.kind
      if (k === 'compact-checkpoint') {
        sawCompactCheckpoint = true
      } else if (isAuthenticHumanUserSourceKind(k)) {
        const cleaned = extractCleanPrimaryTextFromBlocks(m.content, [])
        if (cleaned) sawPrimaryMessage = true
      }
    } else if (m.role === 'assistant') {
      const cleaned = extractCleanPrimaryTextFromBlocks(m.content, [])
      if (cleaned) sawPrimaryMessage = true
    }
  }
  if (sawCompactCheckpoint && sawPrimaryMessage) {
    throw new Error(
      '[apsis-memory] Compaction-replaced `messages` cannot preserve exact `#tN` turn numbers; pass `events: SessionEvent[]` instead.',
    )
  }

  const turns: DreamSessionTurn[] = []
  let turnIdx = 0
  let pendingUserParts: string[] = []
  let pendingAssistantParts: string[] = []

  const flushTurn = (seqApprox: number): void => {
    const u = pendingUserParts.join('\n').trim()
    const a = pendingAssistantParts.join('\n').trim()
    pendingUserParts = []
    pendingAssistantParts = []
    if (!u && !a) return
    turnIdx += 1
    turns.push({
      turnNumber: turnIdx,
      userText: u,
      assistantText: a,
      endEventSeq: seqApprox,
    })
  }

  let sawHeartbeatWakeInMessages = false
  let sawHumanMessageInMessages = false
  for (let i = 0; i < msgs.length; i += 1) {
    const msg = msgs[i]!
    const approxSeq = Math.max(1, Math.round(((i + 1) / Math.max(1, msgs.length)) * seqCeiling))

    if (msg.role === 'user') {
      const src = msg.source as { kind?: string; wakeKind?: unknown } | undefined
      const kind = src?.kind
      if (kind === 'compact-checkpoint') {
        extractCleanPrimaryTextFromBlocks(msg.content, secondarySummaries)
        continue
      }
      if (kind === 'apsis:trigger-wake') {
        if (src?.wakeKind === 'heartbeat') {
          sawHeartbeatWakeInMessages = true
        }
        if (pendingAssistantParts.length > 0) {
          flushTurn(approxSeq - 1)
        }
        continue
      }
      if (!isAuthenticHumanUserSourceKind(kind)) {
        continue
      }
      if (hasHumanUserContentBlocks(msg.content)) {
        sawHumanMessageInMessages = true
      }
      if (pendingAssistantParts.length > 0) {
        flushTurn(approxSeq - 1)
      }
      const clean = extractCleanPrimaryTextFromBlocks(msg.content, secondarySummaries)
      if (clean) {
        pendingUserParts.push(clean)
      }
    } else if (msg.role === 'assistant') {
      const clean = extractCleanPrimaryTextFromBlocks(msg.content, secondarySummaries)
      if (clean) {
        pendingAssistantParts.push(clean)
      }
    }
  }
  flushTurn(seqCeiling)

  const incremental = turns.filter(t => t.endEventSeq > input.dreamedUpToSeq && t.endEventSeq <= seqCeiling)
  const inferredMsgSolo =
    sawHeartbeatWakeInMessages &&
    !sawHumanMessageInMessages &&
    incremental.length > 0 &&
    incremental.every(t => t.userText.length === 0)
  return {
    primaryTurns: incremental,
    secondarySummaries,
    isSoloSession: inferredMsgSolo,
  }
}

interface PromptTokenWeights {
  readonly cjk: number
  readonly other: number
}

function countPromptTokenWeights(text: string): PromptTokenWeights {
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xff00 && cp <= 0xffef)
    ) {
      cjk += 1
    } else {
      other += 1
    }
  }
  return { cjk, other }
}

function tokenWeightsToTokens(cjk: number, other: number): number {
  if (cjk === 0 && other === 0) return 1
  return Math.max(1, Math.ceil(cjk * 1.05 + other * 0.32))
}

/**
 * CJK-aware token estimator (`CR-P2-05`): CJK ideographs/fullwidth ~1.05 tokens/char; ASCII/Latin ~0.32 tokens/char.
 */
export function estimatePromptTokens(text: string): number {
  if (!text) return 1
  const { cjk, other } = countPromptTokenWeights(text)
  return tokenWeightsToTokens(cjk, other)
}

function extractJsonObjectFromText(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed)
  const candidate = fenceMatch?.[1]?.trim() ?? trimmed
  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  if (firstBrace === -1 || lastBrace <= firstBrace) return null
  try {
    const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    return null
  }
  return null
}

type ParsedDreamOperationsResult =
  | { readonly ok: true; readonly operations: DreamOperation[]; readonly droppedInvalidCount: number }
  | { readonly ok: false; readonly error: string; readonly droppedInvalidCount: number }

const SAFE_DREAM_GROWTH_REL_RE =
  /^(?:CORE\.md|cognition\/self\.md|cognition\/worldview\.md|cognition\/relations\/[a-z0-9][a-z0-9_-]{0,47}\.md)$/

function sanitizeDreamGrowthTargetRelPath(raw?: string): string | undefined {
  if (!raw) return undefined
  const normalized = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '')
  if (SAFE_DREAM_GROWTH_REL_RE.test(normalized)) {
    return normalized
  }
  // Map `cognition/relations/<personName>[.md]` via `sanitizePersonSlug` (`R2-P2-10`)
  const relMatch = /^cognition\/relations\/([^/]+?)(?:\.md)?$/iu.exec(normalized)
  if (relMatch?.[1]) {
    let rawPerson = relMatch[1].trim()
    try {
      rawPerson = decodeURIComponent(rawPerson).trim()
    } catch {
      // Keep raw string
    }
    const slug = sanitizePersonSlug(rawPerson)
    if (slug) {
      const mapped = `cognition/relations/${slug}.md`
      if (SAFE_DREAM_GROWTH_REL_RE.test(mapped)) {
        return mapped
      }
    }
  }
  // Never silently coerce unrecognized targets to `cognition/self.md` (`R2-P2-10`):
  // leave undefined so the proposal awaits explicit user target selection!
  return undefined
}

/**
 * Per-operation tolerant schema validator (`CR-P2-04` & `R2-P2-09`):
 * - Rejects top-level malformed/truncated JSON (`ok: false`) so broken responses never advance watermarks;
 * - Inside a valid `operations` array, drops individual malformed ops instead of discarding sibling valid ops;
 * - If the model returned >= 1 operations and EVERY single op failed validation, treats the batch as a schema failure
 *   (`ok: false`) so watermarks do NOT advance past unconsolidated turns!
 */
function parseDreamOperations(rawText: string): ParsedDreamOperationsResult {
  const obj = extractJsonObjectFromText(rawText)
  if (!obj || !Array.isArray(obj.operations)) {
    return {
      ok: false,
      error: 'Malformed Dreaming JSON or missing operations array.',
      droppedInvalidCount: 0,
    }
  }

  const validTargets = new Set<AtomicItemCategory>([
    'shared_facts',
    'facts_and_prefs',
    'experiences',
    'observations',
    'passersby',
  ])

  const ops: DreamOperation[] = []
  let droppedInvalidCount = 0

  for (const entry of obj.operations) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      droppedInvalidCount += 1
      continue
    }
    const rec = entry as Record<string, unknown>
    const op = rec.op
    const rawTurns = Array.isArray(rec.turnNumbers)
      ? rec.turnNumbers
          .map(n => Number(n))
          .filter(n => Number.isInteger(n) && n >= 1)
      : []

    if (rawTurns.length === 0) {
      droppedInvalidCount += 1
      continue
    }

    if (op === 'add_item') {
      const target = rec.target as AtomicItemCategory
      const text = typeof rec.text === 'string' ? rec.text.trim() : ''
      const person = typeof rec.person === 'string' && rec.person.trim() ? rec.person.trim() : undefined
      const topic = rec.topic === 'self' || rec.topic === 'worldview' ? rec.topic : undefined
      if (!validTargets.has(target) || typeof rec.text !== 'string' || text.length < 2) {
        droppedInvalidCount += 1
        continue
      }
      ops.push({
        op: 'add_item',
        target,
        text,
        turnNumbers: rawTurns,
        ...(person ? { person } : {}),
        ...(topic ? { topic } : {}),
      })
    } else if (op === 'supersede_item') {
      const oldItemId = typeof rec.oldItemId === 'string' ? rec.oldItemId.trim() : ''
      const newText = typeof rec.newText === 'string' ? rec.newText.trim() : undefined
      const target = validTargets.has(rec.target as AtomicItemCategory)
        ? (rec.target as AtomicItemCategory)
        : undefined
      if (!oldItemId || (rec.newText !== undefined && typeof rec.newText !== 'string')) {
        droppedInvalidCount += 1
        continue
      }
      ops.push({
        op: 'supersede_item',
        oldItemId,
        ...(newText ? { newText } : {}),
        ...(target ? { target } : {}),
        turnNumbers: rawTurns,
      })
    } else if (op === 'increment_proof') {
      const itemId = typeof rec.itemId === 'string' ? rec.itemId.trim() : ''
      const promoteTo =
        rec.promoteTo === 'facts_and_prefs' || rec.promoteTo === 'experiences'
          ? rec.promoteTo
          : undefined
      const person = typeof rec.person === 'string' && rec.person.trim() ? rec.person.trim() : undefined
      if (!itemId) {
        droppedInvalidCount += 1
        continue
      }
      ops.push({
        op: 'increment_proof',
        itemId,
        turnNumbers: rawTurns,
        ...(promoteTo ? { promoteTo } : {}),
        ...(person ? { person } : {}),
      })
    } else if (op === 'append_journal') {
      const paragraph = typeof rec.paragraph === 'string' ? rec.paragraph.trim() : ''
      const date = typeof rec.date === 'string' ? rec.date.trim() : undefined
      if (typeof rec.paragraph !== 'string' || paragraph.length < 4) {
        droppedInvalidCount += 1
        continue
      }
      ops.push({
        op: 'append_journal',
        paragraph,
        turnNumbers: rawTurns,
        ...(date ? { date } : {}),
      })
    } else if (op === 'propose_growth_card') {
      const title = typeof rec.title === 'string' ? rec.title.trim() : ''
      const summary = typeof rec.summary === 'string' ? rec.summary.trim() : ''
      const proposedContent =
        typeof rec.proposedContent === 'string' && rec.proposedContent.trim()
          ? rec.proposedContent.trim()
          : undefined
      const rawTargetRel =
        typeof rec.targetRelPath === 'string' && rec.targetRelPath.trim()
          ? rec.targetRelPath.trim()
          : undefined
      const safeTargetRel = sanitizeDreamGrowthTargetRelPath(rawTargetRel)
      if (!title || !summary) {
        droppedInvalidCount += 1
        continue
      }
      ops.push({
        op: 'propose_growth_card',
        title,
        summary,
        ...(proposedContent ? { proposedContent } : {}),
        ...(safeTargetRel ? { targetRelPath: safeTargetRel } : {}),
        turnNumbers: rawTurns,
      })
    } else {
      droppedInvalidCount += 1
    }
  }

  if (obj.operations.length > 0 && ops.length === 0) {
    return {
      ok: false,
      error: `All ${String(obj.operations.length)} Dreaming operation(s) failed schema validation.`,
      droppedInvalidCount,
    }
  }

  return { ok: true, operations: ops, droppedInvalidCount }
}

/**
 * Relevance-guided active item selector for Organizer context (`CR-P1-5`):
 * Breaks the blind first-80 file-order slice on large memory stores by prioritizing:
 * 1. Hybrid semantic+FTS worker hits (if `semanticHitIds` provided);
 * 2. Items already citing the current session (`s_<sessionId>`);
 * 3. Items lexically overlapping with the current batch's conversation tokens / person entities;
 * 4. High-proof & most-recent fallback items up to `cap` (`80`).
 */
function selectRelevantActiveItemsForOrganizer(
  workingActiveItems: readonly { category: AtomicItemCategory; item: AtomicMemoryItem }[],
  sessionId: string,
  turns: readonly DreamSessionTurn[],
  semanticHitIds: ReadonlySet<string>,
  cap = 80,
): readonly { category: AtomicItemCategory; item: AtomicMemoryItem }[] {
  if (workingActiveItems.length <= cap) {
    return workingActiveItems
  }

  const cleanSid = sessionId.replace(/^s_/, '')
  const sessionSrcPrefix = `s_${cleanSid}`
  const combinedTurnText = turns
    .map(t => `${t.userText} ${t.assistantText}`)
    .join('\n')
    .slice(0, 6_000)

  const prepared = prepareFtsSearchQuery(combinedTurnText)
  const queryTokens = new Set<string>()
  for (const unit of prepared.conceptUnits) {
    for (const tok of unit.tokens) {
      if (tok.length >= 2 || /^[a-z0-9]+$/iu.test(tok)) {
        queryTokens.add(tok.toLowerCase())
      }
    }
  }
  for (const tok of tokenizeForFtsIndex(combinedTurnText).split(' ')) {
    if (tok.length >= 2) queryTokens.add(tok.toLowerCase())
  }

  const scored = workingActiveItems.map((entry, originalIdx) => {
    const { item } = entry
    let score = 0
    if (semanticHitIds.has(item.id)) {
      score += 100
    }
    if (item.src.some(s => s === sessionSrcPrefix || s.startsWith(`${sessionSrcPrefix}#`))) {
      score += 60
    }
    const personName = item.extraMeta?.person_name
      ? decodeURIComponent(item.extraMeta.person_name).toLowerCase()
      : item.extraMeta?.person?.toLowerCase()
    if (personName && personName.length >= 2 && combinedTurnText.toLowerCase().includes(personName)) {
      score += 40
    }

    if (queryTokens.size > 0) {
      const itemTokens = new Set(
        tokenizeForFtsIndex(item.text)
          .split(' ')
          .filter(Boolean)
          .map(t => t.toLowerCase()),
      )
      let overlap = 0
      for (const qt of queryTokens) {
        if (itemTokens.has(qt)) {
          // Boost specific ASCII identifiers/versions (`node`, `rtx`, `v24`) over common words
          overlap += /^[a-z0-9._-]+$/iu.test(qt) ? 3 : 1
        }
      }
      score += overlap * 5
    }

    return { entry, originalIdx, score }
  })

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const sinceCmp = b.entry.item.since.localeCompare(a.entry.item.since)
    if (sinceCmp !== 0) return sinceCmp
    return (b.entry.item.proof ?? 1) - (a.entry.item.proof ?? 1) || a.originalIdx - b.originalIdx
  })

  return scored.slice(0, cap).map(s => s.entry)
}

function buildDeterministicSrcTag(
  sessionId: string,
  isSoloSession: boolean,
  requestedTurns: readonly number[],
  validTurnSet: ReadonlySet<number>,
): string | null {
  if (isSoloSession) return 'solo'
  const verified = [...new Set(requestedTurns.filter(t => validTurnSet.has(t)))].sort((a, b) => a - b)
  if (verified.length === 0) return null
  const cleanSid = sessionId.replace(/^s_/, '')
  const first = verified[0]!
  const last = verified[verified.length - 1]!
  return first === last ? `s_${cleanSid}#t${String(first)}` : `s_${cleanSid}#t${String(first)}-${String(last)}`
}

function normalizeTextForExactDedup(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s.,!?;:，。！？；：、"'“”‘’()（）[\]【】-]+/gu, '')
    .trim()
}

function inferPersonNameFromPasserbyText(text: string): string {
  const m = /^([\p{L}\p{N}_-]{2,16}?)(?:是|养了|住在|在|做|喜欢|负责|家的)/u.exec(text.trim())
  return m?.[1]?.trim() || 'acquaintance'
}

function hasSameSessionCitation(
  srcList: readonly string[],
  sessionId: string,
  isSoloSession = false,
): boolean {
  if (isSoloSession && srcList.includes('solo')) {
    return true
  }
  const cleanSid = sessionId.replace(/^s_/, '')
  const sessionPrefix = `s_${cleanSid}`
  const soloPrefix = `solo_${cleanSid}`
  return srcList.some(
    s =>
      s === sessionPrefix ||
      s.startsWith(`${sessionPrefix}#`) ||
      s === soloPrefix ||
      s.startsWith(`${soloPrefix}#`),
  )
}

function sanitizePromptContextField(raw: string | undefined, maxLen: number): string {
  if (!raw) return ''
  const scrubbed = sanitizeSecrets(raw).sanitizedText
  const singleLine = scrubbed.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!singleLine) return ''
  return singleLine
    .slice(0, maxLen)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function unescapeUserProfileXmlText(raw: string): string {
  return raw.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

export function extractFrozenUserIdentityFromEvents(events?: readonly SessionEvent[]): {
  readonly found: boolean
  readonly displayName: string
  readonly bio: string
} {
  if (!events || events.length === 0) {
    return { found: false, displayName: '', bio: '' }
  }
  let frozenText: string | null = null
  for (const ev of events) {
    const rec = pluginRecordOf(ev) as
      | { readonly type?: string; readonly data?: { readonly text?: unknown } }
      | undefined
    if (
      rec?.type === 'plugin:apsis-agent-profile/frozen-user-persona' &&
      rec.data &&
      typeof rec.data.text === 'string'
    ) {
      frozenText = rec.data.text
    }
  }
  if (frozenText === null) {
    return { found: false, displayName: '', bio: '' }
  }
  const trimmed = frozenText.trim()
  if (!trimmed) {
    return { found: true, displayName: '', bio: '' }
  }
  const inner = trimmed
    .replace(/^<user-profile>\s*/i, '')
    .replace(/\s*<\/user-profile>$/i, '')
  let displayName = ''
  const bioLines: string[] = []
  let inBio = false
  for (const line of inner.split(/\r?\n/)) {
    if (!inBio && /^Name:\s*/i.test(line)) {
      displayName = unescapeUserProfileXmlText(line.replace(/^Name:\s*/i, '').trim())
    } else if (!inBio && /^Bio:\s*/i.test(line)) {
      inBio = true
      const rest = unescapeUserProfileXmlText(line.replace(/^Bio:\s*/i, '').trim())
      if (rest) bioLines.push(rest)
    } else if (inBio) {
      const rest = unescapeUserProfileXmlText(line.trim())
      if (rest) bioLines.push(rest)
    }
  }
  return {
    found: true,
    displayName,
    bio: bioLines.join(' ').trim(),
  }
}

/**
 * Compute the canonical failure-breaker sequence key for a session (`P2-01`).
 * Always keys off the last eligible closed turn's `endEventSeq` when closed turns exist so
 * reopening an unchanged cold session (appending trailing non-turn metadata/header events)
 * never shifts the breaker key and permits a 4th LLM call after 3 consecutive parse failures.
 */
export function computeActionableClosedTurnSeq(
  extracted: { readonly primaryTurns: readonly DreamSessionTurn[] },
  fallbackCeiling: number,
): number {
  return extracted.primaryTurns.length > 0
    ? extracted.primaryTurns[extracted.primaryTurns.length - 1]!.endEventSeq
    : fallbackCeiling
}

/**
 * Run incremental offline `Dreaming` consolidation (`Spec §4.2 & §5.1` + Step 2B Conventions):
 * 1. Performs all async LLM calls (`organizer` + optional `follow_agent_primary` self-cognition synthesis)
 *    BEFORE entering `commitSync(...)`, honoring `signal` preemption and token budget watergates;
 * 2. Applies all plain-text `.md` updates, `.snapshots/baseline/*` syncs, and `dreaming_state.json`
 *    watermarks atomically inside a single synchronous `commitSync(...)` barrier!
 */
export async function runIncrementalDreaming(
  options: RunDreamingOptions,
): Promise<RunDreamingResult> {
  const paths = options.topology.ensureAgentScaffold(options.agentId)
  const rolloverHour = options.journalRolloverHour ?? 4
  const todayDate = computeJournalDate(Date.now(), rolloverHour)
  const maxSessions = Math.max(1, options.maxSessionsPerRun ?? 3)
  // Respect explicit small remaining token budgets (e.g. historical consolidation remainders) without rounding up to 1,000 (`P1-04`).
  const maxTokens = Math.max(0, Math.floor(options.maxTokensPerRun ?? 24_000))
  const sharePublicFacts = options.sharePublicFacts ?? true

  const persistedState = loadPersistedDreamingState(paths.dreamingStateFile)
  const tombstones = [
    ...readAgentTombstones(options.cas, paths.forgottenFile),
    ...(sharePublicFacts
      ? readAgentTombstones(options.cas, options.topology.sharedForgottenFile)
      : []),
  ]

  const nowAtStart = Date.now()
  const readPersistedWatermark = (rawId: string): number => {
    const clean = rawId.trim().replace(/^s_/, '')
    return Math.max(
      persistedState.sessions[rawId]?.dreamedUpToSeq ?? 0,
      clean ? (persistedState.sessions[clean]?.dreamedUpToSeq ?? 0) : 0,
      clean ? (persistedState.sessions[`s_${clean}`]?.dreamedUpToSeq ?? 0) : 0,
    )
  }
  // Filter sessions that have new events past `dreamedUpToSeq` (honoring `maxEventSeq` readonly boundary)
  const eligibleDirtySessions = options.sessions.filter(s => {
    const effectiveCeiling =
      s.maxEventSeq !== undefined ? Math.min(s.currentSeq, s.maxEventSeq) : s.currentSeq
    const prevWatermark = readPersistedWatermark(s.sessionId)
    return effectiveCeiling > prevWatermark
  })

  // Select up to `maxSessions` most recent actionable sessions WITHOUT letting an unclosed mid-stream
  // or crashed open-turn session consume quota and starve older ready sessions, AND apply failure backoff
  // against the actionable closed-turn ceiling so a trailing open turn never bypasses the 3-strike breaker!
  interface PreparedCandidate {
    readonly session: DreamSessionInput
    readonly effectiveSessionCeiling: number
    readonly extracted: ReturnType<typeof extractAuthenticIncrementalTurns>
  }
  const selectedCandidatesReversed: PreparedCandidate[] = []
  let unscheduledSliceCount = 0
  for (let i = eligibleDirtySessions.length - 1; i >= 0; i -= 1) {
    const s = eligibleDirtySessions[i]!
    const effectiveSessionCeiling =
      s.maxEventSeq !== undefined ? Math.min(s.currentSeq, s.maxEventSeq) : s.currentSeq
    const prevWatermark = readPersistedWatermark(s.sessionId)
    const extracted = extractAuthenticIncrementalTurns({
      events: s.events,
      messages: s.messages,
      turns: s.turns,
      compactedSummaries: s.compactedSummaries,
      dreamedUpToSeq: prevWatermark,
      currentSeq: s.currentSeq,
      ...(s.maxEventSeq !== undefined ? { maxEventSeq: s.maxEventSeq } : {}),
      ...(s.disabledSeqRanges ? { disabledSeqRanges: s.disabledSeqRanges } : {}),
    })
    // Skip sessions that ONLY have an unclosed open turn right now (do NOT consume a `maxSessions` slot)
    if (extracted.primaryTurns.length === 0 && extracted.hasUnclosedOpenTurn) {
      continue
    }
    if (options.respectFailureBackoff) {
      const cleanId = s.sessionId.trim().replace(/^s_/, '')
      const failRec =
        persistedState.failedAttempts?.[s.sessionId] ??
        (cleanId ? persistedState.failedAttempts?.[cleanId] : undefined) ??
        (cleanId ? persistedState.failedAttempts?.[`s_${cleanId}`] : undefined)
      const actionableCeiling = computeActionableClosedTurnSeq(extracted, effectiveSessionCeiling)
      if (failRec && failRec.lastFailedSeq >= actionableCeiling) {
        // 3 consecutive malformed JSON failures at the same actionable closed-turn seq -> dead-letter until new closed turns arrive (`CR-P2-04`, `P2-01`)
        if (failRec.count >= 3 || nowAtStart < failRec.nextRetryAfter) {
          continue
        }
      }
    }
    if (selectedCandidatesReversed.length < maxSessions) {
      selectedCandidatesReversed.push({ session: s, effectiveSessionCeiling, extracted })
    } else {
      unscheduledSliceCount += 1
    }
  }
  const candidateEntries = selectedCandidatesReversed.reverse()

  if (candidateEntries.length === 0) {
    const runArchiveOnly = options.commitSync ?? (<R>(fn: () => R): R => fn())
    const archivedRes = options.skipExpiredArchive
      ? { archivedCount: 0 }
      : runArchiveOnly(() => {
          const res = archiveExpiredInvalidatedItemsSync({
            agentId: options.agentId,
            topology: options.topology,
            cas: options.cas,
            todayDate,
            archiveAfterDays: options.archiveInvalidatedAfterDays ?? 30,
          })
          const latestRead = loadPersistedDreamingStateForWrite(paths.dreamingStateFile)
          if (
            latestRead.ok &&
            latestRead.state.lastArchiveDate !== todayDate &&
            (res.archivedCount > 0 || latestRead.existed)
          ) {
            writeJsonAtomicSync(
              paths.dreamingStateFile,
              withArchiveDatePreservingOutcome(latestRead.state, todayDate),
            )
          }
          return res
        })
    return {
      processedSessions: 0,
      addedCount: 0,
      supersededCount: 0,
      proofIncrementedCount: 0,
      promotedCount: 0,
      archivedExpiredCount: archivedRes.archivedCount,
      journalAppendedCount: 0,
      growthProposalsCount: 0,
      blockedByTombstoneCount: 0,
      skippedSecondaryOnlySessions: 0,
      skippedTrivialGreetingSessions: 0,
      stoppedByTokenBudget: false,
      consumedTokens: 0,
      remainingBacklogSessions: 0,
      affectedItemIds: [],
    }
  }

  // Load current active items across files via `cas.peek()` so read-only pre-scans never swallow pending watcher diffs (`R5-P2-04`)
  const readActiveByCategory = (cat: AtomicItemCategory): AtomicMemoryItem[] => {
    const filePath =
      cat === 'shared_facts' ? options.topology.sharedFactsFile : paths.itemFiles[cat]
    if (!existsSync(filePath)) return []
    return extractAtomicItems(parseAtomicDocument(options.cas.peek(filePath).content), {
      includeInvalidated: false,
    })
  }

  const isShareEnabledLive = (): boolean =>
    sharePublicFacts &&
    (options.isSharePublicFactsEnabled ? options.isSharePublicFactsEnabled() : true)

  const preExistingSharedItems = sharePublicFacts ? readActiveByCategory('shared_facts') : []
  const preExistingSharedIds = new Set<string>(preExistingSharedItems.map(item => item.id))

  const workingActiveItems: {
    category: AtomicItemCategory
    item: AtomicMemoryItem
    isPreExistingShared?: boolean
  }[] = [
    ...preExistingSharedItems.map(item => ({
      category: 'shared_facts' as const,
      item,
      isPreExistingShared: true,
    })),
    ...readActiveByCategory('facts_and_prefs').map(item => ({
      category: 'facts_and_prefs' as const,
      item,
    })),
    ...readActiveByCategory('experiences').map(item => ({
      category: 'experiences' as const,
      item,
    })),
    ...readActiveByCategory('observations').map(item => ({
      category: 'observations' as const,
      item,
    })),
    ...readActiveByCategory('passersby').map(item => ({
      category: 'passersby' as const,
      item,
    })),
  ]

  // Capture initial raw text per item ID BEFORE async LLM calls so concurrent manual edits are never clobbered (`C-P1-11` / `Spec §3.2`)
  const snapshotItemTextById = new Map<string, string>()
  for (const entry of workingActiveItems) {
    snapshotItemTextById.set(entry.item.id, entry.item.text)
  }
  const virtualUsedIds = new Set<string>(workingActiveItems.map(x => x.item.id))
  const stagedOpPreviewIds = new WeakMap<DreamOperation, string>()
  const allocateVirtualPreviewId = (seed: string): string => {
    let id = generateDeterministicItemId(seed)
    let salt = 1
    while (virtualUsedIds.has(id)) {
      id = generateDeterministicItemId(`${seed}:${String(salt)}`)
      salt += 1
    }
    virtualUsedIds.add(id)
    return id
  }

  interface SessionPlannedBatch {
    readonly session: DreamSessionInput
    readonly isSoloSession: boolean
    readonly sessionDate: string
    readonly validTurnSet: ReadonlySet<number>
    readonly watermarkTargetSeq: number
    readonly ops: readonly DreamOperation[]
  }

  const plannedBatches: SessionPlannedBatch[] = []
  const secondaryOnlyWatermarkAdvances: { sessionId: string; seq: number }[] = []
  const trivialGreetingWatermarkAdvances: { sessionId: string; seq: number }[] = []
  const failedParseSessions: { sessionId: string; failedSeq: number }[] = []
  let totalDroppedInvalidOpCount = 0
  let partialTurnSlicedSessions = 0
  let skippedUnexaminedCandidateCount = 0
  let skippedSecondaryOnlySessions = 0
  let skippedTrivialGreetingSessions = 0
  let stoppedByTokenBudget = false
  let consumedTokens = 0

  const resolvedAgentName =
    sanitizePromptContextField(options.agentDisplayName, 80) ||
    sanitizePromptContextField(options.agentId, 80) ||
    options.agentId
  const resolvedAgentBio = sanitizePromptContextField(options.agentBio, 180)
  const agentSpeakerTag = `${resolvedAgentName} (Agent)`

  const resolveUserIdentityForSession = (
    session: DreamSessionInput,
  ): { readonly userName: string; readonly userBio: string; readonly userSpeakerTag: string } => {
    const frozen = extractFrozenUserIdentityFromEvents(session.events)
    let rawName = ''
    let rawBio = ''
    if (frozen.found) {
      rawName = frozen.displayName
      rawBio = frozen.bio
    } else if (session.userDisplayName !== undefined || session.userBio !== undefined) {
      rawName = session.userDisplayName ?? ''
      rawBio = session.userBio ?? ''
    } else if (!session.events || session.events.length === 0) {
      // Synthetic non-event callers (e.g. unit tests passing `turns`/`messages`) may supply top-level user identity;
      // authentic event-log sessions lacking `frozen-user-persona` stay anonymous per `agent-profile` P1-11!
      rawName = options.userDisplayName ?? ''
      rawBio = options.userBio ?? ''
    }
    const cleanName = sanitizePromptContextField(rawName, 80) || 'User'
    const cleanBio = sanitizePromptContextField(rawBio, 180)
    return {
      userName: cleanName,
      userBio: cleanBio,
      userSpeakerTag: cleanName === 'User' ? 'User' : `${cleanName} (User)`,
    }
  }

  const fullSysPromptWeights = countPromptTokenWeights(DREAMING_SYSTEM_PROMPT)
  const compactSysPromptWeights = countPromptTokenWeights(COMPACT_DREAMING_SYSTEM_PROMPT)

  const formatSingleTurn = (
    t: DreamSessionTurn,
    userTag: string,
    agentTag: string,
  ): string => {
    const parts: string[] = []
    if (t.systemWakeLabel) {
      parts.push(
        `[Turn #t${String(t.turnNumber)} · SYSTEM WAKE (not user-spoken)]: ${t.systemWakeLabel}`,
      )
    }
    if (t.userText) parts.push(`[Turn #t${String(t.turnNumber)} · ${userTag}]: ${t.userText}`)
    if (t.assistantText) {
      parts.push(`[Turn #t${String(t.turnNumber)} · ${agentTag}]: ${t.assistantText}`)
    }
    return parts.join('\n')
  }

  const buildPromptHeaderAndFooter = (
    session: DreamSessionInput,
    isSoloSession: boolean,
    sessionDate: string,
    userIdent: { readonly userName: string; readonly userBio: string; readonly userSpeakerTag: string },
    secondarySummaries: readonly string[],
    omitOptionalMeta: boolean,
  ): {
    readonly prefixBeforeExisting: string
    readonly betweenExistingAndTurns: string
    readonly suffixAfterTurns: string
    readonly userTag: string
    readonly agentTag: string
  } => {
    const secondaryBlock =
      secondarySummaries.length > 0
        ? `<secondary-compacted-context>\n${secondarySummaries.join('\n')}\n</secondary-compacted-context>\n\n`
        : ''

    const agentMetaLine = omitOptionalMeta
      ? `Agent: ${options.agentId.slice(0, 32)}`
      : resolvedAgentBio
        ? `Agent (owner of this private memory): ${resolvedAgentName} (${options.agentId}) — ${resolvedAgentBio}`
        : `Agent (owner of this private memory): ${resolvedAgentName} (${options.agentId})`
    const userMetaLine = omitOptionalMeta
      ? `User: ${userIdent.userName === 'User' ? 'User' : userIdent.userName.slice(0, 24)}`
      : userIdent.userBio
        ? `User: ${userIdent.userName} — ${userIdent.userBio}`
        : `User: ${userIdent.userName}`
    const sessionIdLine = omitOptionalMeta
      ? `Session ID: ${session.sessionId.slice(0, 48)}`
      : `Session ID: ${session.sessionId}`

    return {
      prefixBeforeExisting: [
        `<memory-context>`,
        agentMetaLine,
        userMetaLine,
        sessionIdLine,
        `Session Event Date: ${sessionDate}`,
        `Session Mode: ${isSoloSession ? 'solo_exploration' : 'conversation'}`,
        `</memory-context>`,
        '',
        `<existing-active-items>`,
        '',
      ].join('\n'),
      betweenExistingAndTurns: `\n</existing-active-items>\n\n${secondaryBlock}<primary-incremental-turns>\n`,
      suffixAfterTurns: `\n</primary-incremental-turns>\n\n${LANGUAGE_PRESERVATION_RULE}`,
      userTag: omitOptionalMeta ? 'User' : userIdent.userSpeakerTag,
      agentTag: omitOptionalMeta ? 'Agent' : agentSpeakerTag,
    }
  }

  for (let idx = 0; idx < candidateEntries.length; idx += 1) {
    options.signal?.throwIfAborted()
    const { session, effectiveSessionCeiling, extracted } = candidateEntries[idx]!

    // Layer 3 Hard Gate: if a session only contains `<compacted-summary>` or recall blocks and ZERO primary turns,
    // advance watermark cleanly and NEVER call LLM or generate items from secondary summaries!
    if (extracted.primaryTurns.length === 0) {
      skippedSecondaryOnlySessions += 1
      secondaryOnlyWatermarkAdvances.push({
        sessionId: session.sessionId,
        seq: effectiveSessionCeiling,
      })
      continue
    }

    const effectiveIsSoloSession = session.isSoloSession ?? extracted.isSoloSession
    // M2 Zero-LLM Phatic Greeting Gate: skip purely phatic greeting/ack increments without burning LLM calls.
    // Strictly cap watermark at the last closed turn seq (`P1-02`) so any trailing unclosed substantive turn is preserved!
    if (
      !effectiveIsSoloSession &&
      options.skipTrivialGreetingSessions &&
      isTrivialGreetingOnlyTurns(extracted.primaryTurns, options.knownVocatives)
    ) {
      skippedTrivialGreetingSessions += 1
      trivialGreetingWatermarkAdvances.push({
        sessionId: session.sessionId,
        seq: computeActionableClosedTurnSeq(extracted, effectiveSessionCeiling),
      })
      continue
    }
    const sessionDate = session.sessionDate ?? todayDate
    // Derive shared-item visibility from the immutable `preExistingSharedIds` set so proof increments
    // never drop shared provenance, and recompute visibility AFTER async semantic lookup (`P1-02`)!
    const buildVisibleActiveItems = (allowShared: boolean) =>
      allowShared
        ? workingActiveItems
        : workingActiveItems
            .filter(w => !preExistingSharedIds.has(w.item.id) && !w.isPreExistingShared)
            .map(w =>
              w.category === 'shared_facts'
                ? { ...w, category: 'facts_and_prefs' as const }
                : w,
            )

    const preLookupActiveItems = buildVisibleActiveItems(isShareEnabledLive())

    let semanticHitIds = new Set<string>()
    if (options.findRelevantItemIds && preLookupActiveItems.length > 80) {
      try {
        const querySample = extracted.primaryTurns
          .map(t => `${t.userText} ${t.assistantText}`)
          .join(' ')
          .slice(0, 1_500)
        const hitList = await options.findRelevantItemIds(querySample)
        semanticHitIds = new Set(hitList)
      } catch {
        // Fallback cleanly to deterministic lexical selector
      }
    }

    const shareAllowedPostLookup = isShareEnabledLive()
    const activeItemsForSession = buildVisibleActiveItems(shareAllowedPostLookup)
    if (!shareAllowedPostLookup && semanticHitIds.size > 0) {
      for (const id of [...semanticHitIds]) {
        if (preExistingSharedIds.has(id)) {
          semanticHitIds.delete(id)
        }
      }
    }

    // Select top-80 most relevant existing items (`CR-P1-5`) and scrub secrets (`C-P1-14`)
    const selectedExistingItems = selectRelevantActiveItemsForOrganizer(
      activeItemsForSession,
      session.sessionId,
      extracted.primaryTurns,
      semanticHitIds,
      80,
    )
    const formattedExistingLines = selectedExistingItems.map(x => {
      const recordedInThisSession = hasSameSessionCitation(
        x.item.src,
        session.sessionId,
        effectiveIsSoloSession,
      )
      return `- [${x.item.id} · ${x.category} · since:${x.item.since} · proof:${String(x.item.proof ?? 1)}${
        recordedInThisSession ? ' · recorded-in-this-session' : ''
      }] ${sanitizeSecrets(x.item.text).sanitizedText}`
    })

    // Precompute exact additive `(cjk, other)` prefix weights for existing lines so binary searches are O(1) per probe (`P2-10`)!
    const existCjkPrefix = new Int32Array(formattedExistingLines.length + 1)
    const existOtherPrefix = new Int32Array(formattedExistingLines.length + 1)
    for (let i = 0; i < formattedExistingLines.length; i += 1) {
      const w = countPromptTokenWeights(formattedExistingLines[i]!)
      existCjkPrefix[i + 1] = existCjkPrefix[i]! + w.cjk
      existOtherPrefix[i + 1] = existOtherPrefix[i]! + w.other + (i > 0 ? 1 : 0) // '\n' joiner
    }
    const emptyExistingOther = 7 // '(empty)'

    const existingBlockWeights = (count: number): PromptTokenWeights =>
      count <= 0
        ? { cjk: 0, other: emptyExistingOther }
        : { cjk: existCjkPrefix[count]!, other: existOtherPrefix[count]! }

    const userIdent = resolveUserIdentityForSession(session)

    // Lazy precomputation of formatted turn strings + exact prefix weights per `omitOptionalMeta` mode (`P2-10`)
    const buildTurnCache = (omitOptionalMeta: boolean) => {
      const uTag = omitOptionalMeta ? 'User' : userIdent.userSpeakerTag
      const aTag = omitOptionalMeta ? 'Agent' : agentSpeakerTag
      const formatted = extracted.primaryTurns.map(t => formatSingleTurn(t, uTag, aTag))
      const cjkPrefix = new Int32Array(formatted.length + 1)
      const otherPrefix = new Int32Array(formatted.length + 1)
      for (let i = 0; i < formatted.length; i += 1) {
        const w = countPromptTokenWeights(formatted[i]!)
        cjkPrefix[i + 1] = cjkPrefix[i]! + w.cjk
        otherPrefix[i + 1] = otherPrefix[i]! + w.other + (i > 0 ? 2 : 0) // '\n\n' joiner
      }
      return { formatted, cjkPrefix, otherPrefix }
    }
    let fullTurnCache: ReturnType<typeof buildTurnCache> | null = null
    let compactTurnCache: ReturnType<typeof buildTurnCache> | null = null
    const getTurnCache = (omitOptionalMeta: boolean) => {
      if (omitOptionalMeta) {
        compactTurnCache ??= buildTurnCache(true)
        return compactTurnCache
      }
      fullTurnCache ??= buildTurnCache(false)
      return fullTurnCache
    }

    // Token budget pre-check & lossless turn window slicing (`C-P2-02`, `P1-04`, `P2-10`):
    // Strict priority ladder preserving authentic user dialogue first:
    //   1. Drop `<secondary-compacted-context>` BEFORE touching `<existing-active-items>`;
    //   2. Binary-search `<existing-active-items>` count keeping ALL turns lossless;
    //   3. Switch to `COMPACT_DREAMING_SYSTEM_PROMPT`;
    //   4. Drop optional verbose identity metadata (`agentBio` / `userBio` / verbose tags);
    //   5. Binary-search longest lossless turn prefix (`O(log T)`), then refill existing items;
    //   6. ONLY clip Turn 1 strictly within ceiling if Turn 1 alone exceeds budget (abort without advancing watermark if un-fittable).
    let activeSystemPrompt =
      maxTokens <= 2_500 ? COMPACT_DREAMING_SYSTEM_PROMPT : DREAMING_SYSTEM_PROMPT
    const outputHeadroom = Math.min(384, Math.max(96, Math.floor(maxTokens * 0.12)))
    const effectiveInputCeiling = maxTokens - consumedTokens - outputHeadroom
    if (effectiveInputCeiling < 256) {
      stoppedByTokenBudget = true
      skippedUnexaminedCandidateCount += candidateEntries.length - idx
      break
    }

    const computePromptTokensFast = (
      sysPrompt: string,
      envelopeW: PromptTokenWeights,
      existCount: number,
      turnCjk: number,
      turnOther: number,
    ): number => {
      const sysW =
        sysPrompt === COMPACT_DREAMING_SYSTEM_PROMPT
          ? compactSysPromptWeights
          : fullSysPromptWeights
      const exW = existingBlockWeights(existCount)
      return tokenWeightsToTokens(
        sysW.cjk + envelopeW.cjk + exW.cjk + turnCjk,
        sysW.other + envelopeW.other + exW.other + turnOther,
      )
    }

    const getEnvelopeSpec = (secSummaries: readonly string[], omitOptionalMeta: boolean) => {
      const parts = buildPromptHeaderAndFooter(
        session,
        effectiveIsSoloSession,
        sessionDate,
        userIdent,
        secSummaries,
        omitOptionalMeta,
      )
      const w1 = countPromptTokenWeights(parts.prefixBeforeExisting)
      const w2 = countPromptTokenWeights(parts.betweenExistingAndTurns)
      const w3 = countPromptTokenWeights(parts.suffixAfterTurns)
      return {
        parts,
        weights: {
          cjk: w1.cjk + w2.cjk + w3.cjk,
          other: w1.other + w2.other + w3.other,
        } satisfies PromptTokenWeights,
      }
    }

    const maxFittingExistingFast = (
      sysPrompt: string,
      envelopeW: PromptTokenWeights,
      turnCjk: number,
      turnOther: number,
    ): number => {
      if (computePromptTokensFast(sysPrompt, envelopeW, 0, turnCjk, turnOther) > effectiveInputCeiling) {
        return -1
      }
      const totalExist = formattedExistingLines.length
      if (totalExist === 0) return 0
      if (
        computePromptTokensFast(sysPrompt, envelopeW, totalExist, turnCjk, turnOther) <=
        effectiveInputCeiling
      ) {
        return totalExist
      }
      let lo = 0
      let hi = totalExist
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        if (
          computePromptTokensFast(sysPrompt, envelopeW, mid, turnCjk, turnOther) <=
          effectiveInputCeiling
        ) {
          lo = mid
        } else {
          hi = mid - 1
        }
      }
      return lo
    }

    let activeSecondarySummaries: readonly string[] = extracted.secondarySummaries
    let activeOmitOptionalMeta = false
    let activeExistingCount = formattedExistingLines.length
    let selectedTurns: DreamSessionTurn[] = [...extracted.primaryTurns]
    let selectedTurnStrings: string[] | null = null
    let unFittableUnderBudget = false

    const initialTurnCache = getTurnCache(false)
    const allTurnsCount = extracted.primaryTurns.length
    const initialEnvelope = getEnvelopeSpec(activeSecondarySummaries, false)
    const initialEstTokens = computePromptTokensFast(
      activeSystemPrompt,
      initialEnvelope.weights,
      activeExistingCount,
      initialTurnCache.cjkPrefix[allTurnsCount]!,
      initialTurnCache.otherPrefix[allTurnsCount]!,
    )

    if (initialEstTokens > effectiveInputCeiling) {
      // Step 1: Drop secondary compacted summaries FIRST (before trimming any `<existing-active-items>`) (`P1-04`)!
      if (activeSecondarySummaries.length > 0) {
        activeSecondarySummaries = []
      }
      let envNoSec = getEnvelopeSpec(activeSecondarySummaries, false)
      let fitAllExisting = maxFittingExistingFast(
        activeSystemPrompt,
        envNoSec.weights,
        initialTurnCache.cjkPrefix[allTurnsCount]!,
        initialTurnCache.otherPrefix[allTurnsCount]!,
      )

      // Step 2: Switch to compact system prompt if all turns still exceed ceiling with 0 existing items
      if (fitAllExisting < 0 && activeSystemPrompt !== COMPACT_DREAMING_SYSTEM_PROMPT) {
        activeSystemPrompt = COMPACT_DREAMING_SYSTEM_PROMPT
        fitAllExisting = maxFittingExistingFast(
          activeSystemPrompt,
          envNoSec.weights,
          initialTurnCache.cjkPrefix[allTurnsCount]!,
          initialTurnCache.otherPrefix[allTurnsCount]!,
        )
      }

      // Step 3: Drop optional verbose identity metadata (`agentBio` / `userBio` / verbose tags) before slicing turns (`P1-04`)!
      if (fitAllExisting < 0) {
        const compactEnv = getEnvelopeSpec(activeSecondarySummaries, true)
        const compactTurns = getTurnCache(true)
        const fitCompactAll = maxFittingExistingFast(
          activeSystemPrompt,
          compactEnv.weights,
          compactTurns.cjkPrefix[allTurnsCount]!,
          compactTurns.otherPrefix[allTurnsCount]!,
        )
        if (fitCompactAll >= 0) {
          activeOmitOptionalMeta = true
          envNoSec = compactEnv
          fitAllExisting = fitCompactAll
        }
      }

      if (fitAllExisting >= 0) {
        activeExistingCount = fitAllExisting
      } else {
        // Step 4: Binary-search longest lossless turn prefix (`O(log T)`) with compact prompt & minimal metadata (`P2-10`)!
        activeOmitOptionalMeta = true
        const compactEnv = getEnvelopeSpec(activeSecondarySummaries, true)
        const compactTurns = getTurnCache(true)
        let loT = 0
        let hiT = allTurnsCount
        while (loT < hiT) {
          const midT = Math.ceil((loT + hiT) / 2)
          if (
            computePromptTokensFast(
              activeSystemPrompt,
              compactEnv.weights,
              0,
              compactTurns.cjkPrefix[midT]!,
              compactTurns.otherPrefix[midT]!,
            ) <= effectiveInputCeiling
          ) {
            loT = midT
          } else {
            hiT = midT - 1
          }
        }
        const fitCount = loT

        if (fitCount === 0) {
          if (consumedTokens > 0 || options.isBudgetRemainder) {
            stoppedByTokenBudget = true
            skippedUnexaminedCandidateCount += candidateEntries.length - idx
            break
          }
          // Step 5: Single giant turn ALONE exceeds ceiling even with compact prompt, minimal metadata & 0 existing items ->
          // binary-search clipped character count strictly within `effectiveInputCeiling`!
          activeExistingCount = 0
          activeSecondarySummaries = []
          const firstTurn = extracted.primaryTurns[0]!
          const totalTurnChars = firstTurn.userText.length + firstTurn.assistantText.length
          const buildClippedTurn = (maxChars: number): DreamSessionTurn => {
            const clippedUser = firstTurn.userText.slice(0, Math.ceil(maxChars * 0.7))
            const remChars = Math.max(0, maxChars - clippedUser.length)
            const clippedAssistant = firstTurn.assistantText.slice(0, remChars)
            return {
              ...firstTurn,
              userText: clippedUser,
              assistantText: clippedAssistant,
            }
          }
          const clippedTurnFits = (maxChars: number): boolean => {
            const candTurn = buildClippedTurn(maxChars)
            const candStr = formatSingleTurn(candTurn, compactEnv.parts.userTag, compactEnv.parts.agentTag)
            const candW = countPromptTokenWeights(candStr)
            return (
              computePromptTokensFast(
                activeSystemPrompt,
                compactEnv.weights,
                0,
                candW.cjk,
                candW.other,
              ) <= effectiveInputCeiling
            )
          }

          const minUsableChars = Math.min(16, totalTurnChars)
          if (minUsableChars === 0 || !clippedTurnFits(minUsableChars)) {
            unFittableUnderBudget = true
          } else {
            let loC = minUsableChars
            let hiC = totalTurnChars
            while (loC < hiC) {
              const midC = Math.ceil((loC + hiC) / 2)
              if (clippedTurnFits(midC)) {
                loC = midC
              } else {
                hiC = midC - 1
              }
            }
            const clipped = buildClippedTurn(loC)
            selectedTurns = [clipped]
            selectedTurnStrings = [
              formatSingleTurn(clipped, compactEnv.parts.userTag, compactEnv.parts.agentTag),
            ]
            stoppedByTokenBudget = true
            if (extracted.primaryTurns.length > 1) {
              partialTurnSlicedSessions += 1
            }
          }
        } else {
          selectedTurns = extracted.primaryTurns.slice(0, fitCount)
          activeExistingCount = Math.max(
            0,
            maxFittingExistingFast(
              activeSystemPrompt,
              compactEnv.weights,
              compactTurns.cjkPrefix[fitCount]!,
              compactTurns.otherPrefix[fitCount]!,
            ),
          )
          if (fitCount < extracted.primaryTurns.length) {
            stoppedByTokenBudget = true
            partialTurnSlicedSessions += 1
          }
        }
      }
    }

    if (unFittableUnderBudget) {
      // Strictly refuse to invoke LLM or advance watermark when even minimal prompt cannot fit `effectiveInputCeiling` (`P1-04`).
      stoppedByTokenBudget = true
      skippedUnexaminedCandidateCount += candidateEntries.length - idx
      break
    }

    const finalEnv = getEnvelopeSpec(activeSecondarySummaries, activeOmitOptionalMeta)
    const finalExistingBlock =
      activeExistingCount > 0
        ? formattedExistingLines.slice(0, activeExistingCount).join('\n')
        : '(empty)'
    const finalTurnsBlock = (
      selectedTurnStrings ??
      getTurnCache(activeOmitOptionalMeta).formatted.slice(0, selectedTurns.length)
    ).join('\n\n')
    const userPrompt =
      finalEnv.parts.prefixBeforeExisting +
      finalExistingBlock +
      finalEnv.parts.betweenExistingAndTurns +
      finalTurnsBlock +
      finalEnv.parts.suffixAfterTurns
    const estInputTokens = estimatePromptTokens(activeSystemPrompt + userPrompt)
    if (estInputTokens > effectiveInputCeiling) {
      stoppedByTokenBudget = true
      skippedUnexaminedCandidateCount += candidateEntries.length - idx
      break
    }

    const actionableSessionCeiling = computeActionableClosedTurnSeq(
      extracted,
      effectiveSessionCeiling,
    )
    const watermarkTargetSeq =
      selectedTurns.length < extracted.primaryTurns.length || extracted.hasUnclosedOpenTurn
        ? selectedTurns[selectedTurns.length - 1]!.endEventSeq
        : effectiveSessionCeiling

    options.onProgress?.(idx, candidateEntries.length, `consolidating:${session.sessionId}`)

    const llmRes = await options.invokeLlm({
      category: 'memory:dreaming',
      role: 'organizer',
      system: activeSystemPrompt,
      prompt: userPrompt,
      ...(options.signal ? { signal: options.signal } : {}),
    })

    consumedTokens += llmRes.totalTokens ?? estInputTokens + estimatePromptTokens(llmRes.text)
    if (consumedTokens >= maxTokens) {
      stoppedByTokenBudget = true
    }

    // Hold session watermark if LLM output failed top-level JSON validation or all ops were invalid (`C-P1-09`, `CR-P2-04`, `R2-P2-09`)
    // Record `actionableSessionCeiling` (NOT sliced `watermarkTargetSeq`) so budget-sliced failures still honor backoff & 3-strike breaker (`P2-01`)!
    const parsedOps = parseDreamOperations(llmRes.text)
    totalDroppedInvalidOpCount += parsedOps.droppedInvalidCount
    if (!parsedOps.ok) {
      failedParseSessions.push({
        sessionId: session.sessionId,
        failedSeq: actionableSessionCeiling,
      })
      if (stoppedByTokenBudget) {
        skippedUnexaminedCandidateCount += Math.max(0, candidateEntries.length - idx - 1)
        break
      }
      continue
    }

    const ops = parsedOps.operations
    const validTurnSet = new Set(selectedTurns.map(t => t.turnNumber))
    const shareAllowedAtStaging = isShareEnabledLive()

    // Fold planned operations into `workingActiveItems` immediately so subsequent sessions in the same batch
    // see up-to-date IDs and texts (`C-P1-10`)!
    for (const op of ops) {
      const srcAnchor = buildDeterministicSrcTag(
        session.sessionId,
        effectiveIsSoloSession,
        op.turnNumbers,
        validTurnSet,
      )
      if (!srcAnchor) continue

      if (op.op === 'add_item') {
        const targetCat: AtomicItemCategory =
          op.target === 'shared_facts' && !shareAllowedAtStaging ? 'facts_and_prefs' : op.target
        const cleanText = sanitizeSecrets(op.text.replace(/\r?\n/g, ' ').trim()).sanitizedText
        if (!cleanText || isBlockedByTombstone(cleanText, [srcAnchor], tombstones)) continue
        const previewId = allocateVirtualPreviewId(`${srcAnchor}:${targetCat}:${cleanText}`)
        stagedOpPreviewIds.set(op, previewId)
        workingActiveItems.push({
          category: targetCat,
          item: {
            id: previewId,
            text: cleanText,
            src: [srcAnchor],
            proof: 1,
            since: sessionDate,
            ...(op.topic ? { extraMeta: { topic: op.topic } } : {}),
          },
        })
      } else if (op.op === 'supersede_item') {
        const foundIdx = workingActiveItems.findIndex(w => w.item.id === op.oldItemId)
        if (foundIdx === -1) continue
        const oldEntry = workingActiveItems[foundIdx]!
        if (sessionDate < oldEntry.item.since) continue
        const newCleanText = op.newText
          ? sanitizeSecrets(op.newText.replace(/\r?\n/g, ' ').trim()).sanitizedText
          : ''
        if (newCleanText && isBlockedByTombstone(newCleanText, [srcAnchor], tombstones)) continue
        workingActiveItems.splice(foundIdx, 1)
        if (newCleanText) {
          const destCatRaw = op.target ?? oldEntry.category
          const destCat: AtomicItemCategory =
            destCatRaw === 'shared_facts' && !shareAllowedAtStaging ? 'facts_and_prefs' : destCatRaw
          const previewId = allocateVirtualPreviewId(
            `${srcAnchor}:sup:${oldEntry.item.id}:${newCleanText}`,
          )
          stagedOpPreviewIds.set(op, previewId)
          const hasSharedAncestry = Boolean(
            oldEntry.isPreExistingShared || preExistingSharedIds.has(oldEntry.item.id),
          )
          workingActiveItems.push({
            category: destCat,
            ...(hasSharedAncestry ? { isPreExistingShared: true } : {}),
            item: {
              id: previewId,
              text: newCleanText,
              src: [srcAnchor],
              proof: 1,
              since: sessionDate,
              supersedes: oldEntry.item.id,
              ...(oldEntry.item.extraMeta ? { extraMeta: oldEntry.item.extraMeta } : {}),
            },
          })
        }
      } else if (op.op === 'increment_proof') {
        const foundIdx = workingActiveItems.findIndex(w => w.item.id === op.itemId)
        if (foundIdx !== -1) {
          const prev = workingActiveItems[foundIdx]!
          if (hasSameSessionCitation(prev.item.src, session.sessionId, effectiveIsSoloSession)) {
            continue
          }
          const mergedSrc = [...new Set([...prev.item.src, srcAnchor])]
          const nextProof = Math.max(
            (prev.item.proof ?? 1) + (mergedSrc.length > prev.item.src.length ? 1 : 0),
            mergedSrc.length,
          )
          if (nextProof === (prev.item.proof ?? 1) && mergedSrc.length === prev.item.src.length) {
            continue
          }
          workingActiveItems[foundIdx] = {
            ...prev,
            category: prev.category,
            ...(prev.isPreExistingShared || preExistingSharedIds.has(prev.item.id)
              ? { isPreExistingShared: true }
              : {}),
            item: {
              ...prev.item,
              src: mergedSrc,
              proof: nextProof,
            },
          }
        }
      }
    }

    plannedBatches.push({
      session,
      isSoloSession: effectiveIsSoloSession,
      sessionDate,
      validTurnSet,
      watermarkTargetSeq,
      ops,
    })

    if (stoppedByTokenBudget) {
      skippedUnexaminedCandidateCount += Math.max(0, candidateEntries.length - idx - 1)
      break
    }
  }

  // Optional `selfCognitionModel` first-person synthesis BEFORE `commitSync` (`Spec §5.1`: `follow_agent_primary`)
  const firstPersonSelfRe = /^(?:我|I(?:\s|['’](?:m|ve|d|ll)\b)|My\b)/iu
  const hasSelfItemAdditions = plannedBatches.some(b =>
    b.ops.some(
      op =>
        (op.op === 'add_item' &&
          (op.topic === 'self' || firstPersonSelfRe.test(op.text.trim()))) ||
        (op.op === 'supersede_item' && op.newText && firstPersonSelfRe.test(op.newText.trim())),
    ),
  )

  let synthesizedSelfNarrative: string | null = null
  let synthesizedSelfInputSnapshot: readonly string[] | null = null
  if (hasSelfItemAdditions && consumedTokens < maxTokens) {
    options.signal?.throwIfAborted()
    const selfCfg = options.selfCognitionModel ?? {
      mode: 'follow_agent_primary',
      provider: '',
      model: '',
    }
    const explicitRoute =
      selfCfg.mode === 'custom' && selfCfg.provider.trim() && selfCfg.model.trim()
        ? { provider: selfCfg.provider.trim(), model: selfCfg.model.trim() }
        : options.agentPrimaryModel ?? undefined

    const seenSelfNorms = new Set<string>()
    const previewSelfEntries: { readonly cleanText: string; readonly normKey: string }[] = []
    for (const x of workingActiveItems) {
      if (
        x.category === 'facts_and_prefs' &&
        (x.item.extraMeta?.topic === 'self' || firstPersonSelfRe.test(x.item.text.trim()))
      ) {
        const clean = sanitizeSecrets(x.item.text).sanitizedText
        const normKey = normalizeTextForExactDedup(clean)
        if (!normKey || seenSelfNorms.has(normKey)) continue
        seenSelfNorms.add(normKey)
        previewSelfEntries.push({ cleanText: clean, normKey })
      }
    }

    if (previewSelfEntries.length > 0) {
      // Explicitly budget self-cognition synthesis input within remaining `maxTokens` (`R4-P1-02`)!
      const selfOutputHeadroom = Math.min(192, Math.max(64, Math.floor(maxTokens * 0.1)))
      const selfInputCeiling = maxTokens - consumedTokens - selfOutputHeadroom
      const baseSelfSystem = `Synthesize the following first-person self-cognition memory items into one concise, natural first-person paragraph (2-4 sentences) preserving the speaker's authentic tone and language. Output plain text only, no headings or HTML comments.\n${LANGUAGE_PRESERVATION_RULE}`
      const personaHeader = options.agentPersonaPrompt?.trim()
        ? `Persona Voice Reference:\n${options.agentPersonaPrompt.trim().slice(0, 1500)}\n\n`
        : ''
      const selfPrompt = previewSelfEntries.map(e => `- ${e.cleanText}`).join('\n')

      let chosenSelfSystem: string | null = null
      let estSelfInputTokens = 0
      if (selfInputCeiling >= 96) {
        const withPersonaSystem = `${personaHeader}${baseSelfSystem}`
        const withPersonaEst = estimatePromptTokens(withPersonaSystem + selfPrompt)
        if (withPersonaEst <= selfInputCeiling) {
          chosenSelfSystem = withPersonaSystem
          estSelfInputTokens = withPersonaEst
        } else {
          const withoutPersonaEst = estimatePromptTokens(baseSelfSystem + selfPrompt)
          if (withoutPersonaEst <= selfInputCeiling) {
            chosenSelfSystem = baseSelfSystem
            estSelfInputTokens = withoutPersonaEst
          }
        }
      }

      if (chosenSelfSystem !== null) {
        try {
          const selfRes = await options.invokeLlm({
            category: 'memory:self-cognition',
            role: 'self_cognition',
            ...(explicitRoute ? { explicitRoute } : {}),
            system: chosenSelfSystem,
            prompt: selfPrompt,
            ...(options.signal ? { signal: options.signal } : {}),
          })
          consumedTokens +=
            selfRes.totalTokens ?? estSelfInputTokens + estimatePromptTokens(selfRes.text)
          if (consumedTokens >= maxTokens) {
            stoppedByTokenBudget = true
          }
          if (selfRes.text.trim().length >= 8) {
            synthesizedSelfNarrative = sanitizeSecrets(selfRes.text.trim()).sanitizedText
            // Snapshot exact sanitized strings (not lossy punctuation-stripped dedup keys) so changes like
            // `1.5 seconds` -> `15 seconds` during synthesis invalidate the stale narrative (`R5-P2-05`).
            synthesizedSelfInputSnapshot = previewSelfEntries.map(e => e.cleanText.trim()).sort()
          }
        } catch {
          // Fallback to clean deterministic derived bullets if primary/self model is unavailable
          synthesizedSelfNarrative = null
          synthesizedSelfInputSnapshot = null
        }
      }
    }
  }

  // --- Synchronous Generation-Fenced Commit Transaction (`Step 2B Conventions #1 & #2`) ---
  const runCommit = options.commitSync ?? (<R>(fn: () => R): R => fn())

  return runCommit(() => {
    const canWriteSharedAtCommit =
      sharePublicFacts &&
      (options.isSharePublicFactsEnabled ? options.isSharePublicFactsEnabled() : true)
    // Re-read fresh agent + shared tombstones inside `runCommit` so an explicit cross-partner
    // forget during LLM inference blocks resurrection even without bumping sibling generations (`M04`/`M06`)!
    const commitTombstones = [
      ...readAgentTombstones(options.cas, paths.forgottenFile),
      ...(canWriteSharedAtCommit
        ? readAgentTombstones(options.cas, options.topology.sharedForgottenFile)
        : []),
    ]
    let addedCount = 0
    let supersededCount = 0
    let proofIncrementedCount = 0
    let promotedCount = 0
    let journalAppendedCount = 0
    let growthProposalsCount = 0
    let blockedByTombstoneCount = 0
    let itemsMutated = false

    const categoryPaths: Record<AtomicItemCategory, string> = {
      shared_facts: options.topology.sharedFactsFile,
      facts_and_prefs: paths.itemFiles.facts_and_prefs,
      experiences: paths.itemFiles.experiences,
      observations: paths.itemFiles.observations,
      passersby: paths.itemFiles.passersby,
    }

    const docsByCategory = new Map<
      AtomicItemCategory,
      { doc: AtomicMarkdownDocument; initialSha: string | null; dirty: boolean }
    >()

    const usedIds = new Set<string>()
    const activeNormalizedTextToIds = new Map<string, Set<string>>()
    const addActiveNorm = (text: string, id: string): void => {
      const key = normalizeTextForExactDedup(text)
      if (!key) return
      let ids = activeNormalizedTextToIds.get(key)
      if (!ids) {
        ids = new Set<string>()
        activeNormalizedTextToIds.set(key, ids)
      }
      ids.add(id)
    }
    const removeActiveNorm = (text: string, id: string): void => {
      const key = normalizeTextForExactDedup(text)
      if (!key) return
      const ids = activeNormalizedTextToIds.get(key)
      if (!ids) return
      ids.delete(id)
      if (ids.size === 0) {
        activeNormalizedTextToIds.delete(key)
      }
    }

    for (const [cat, filePath] of Object.entries(categoryPaths) as [AtomicItemCategory, string][]) {
      // When `sharePublicFacts` is OFF (at start OR toggled off before commit), keep `shared/facts.md`
      // strictly read-only for ID collision checks and NEVER load it into `docsByCategory`!
      if (cat === 'shared_facts' && !canWriteSharedAtCommit) {
        const roShared = readFileWithShaReadOnly(filePath)
        if (roShared.exists) {
          for (const item of extractAtomicItems(parseAtomicDocument(roShared.content), {
            includeInvalidated: true,
          })) {
            usedIds.add(item.id)
          }
        }
        continue
      }
      // Read via `cas.peek()` so no-op Dreaming or untouched ledgers never swallow pending external watcher diffs (`R5-P2-04`);
      // mutated ledgers still enforce CAS `initialSha` and update `knownHashes` inside `cas.write()`.
      const readRes = options.cas.peek(filePath)
      const doc = parseAtomicDocument(readRes.content)
      for (const item of extractAtomicItems(doc, { includeInvalidated: true })) {
        usedIds.add(item.id)
        if (!item.invalidAt) {
          addActiveNorm(item.text, item.id)
        }
      }
      docsByCategory.set(cat, {
        doc,
        initialSha: readRes.exists ? readRes.sha256 : null,
        dirty: false,
      })
    }

    const allocateUniqueId = (seed: string): string => {
      let id = generateDeterministicItemId(seed)
      let salt = 1
      while (usedIds.has(id)) {
        id = generateDeterministicItemId(`${seed}:${String(salt)}`)
        salt += 1
      }
      usedIds.add(id)
      return id
    }

    const findItemAcrossCategories = (
      targetId: string,
    ): { category: AtomicItemCategory; item: AtomicMemoryItem } | null => {
      for (const [cat, state] of docsByCategory.entries()) {
        for (const node of state.doc.nodes) {
          if (node.kind === 'atomic' && node.item.id === targetId && !node.item.invalidAt) {
            return { category: cat, item: node.item }
          }
        }
      }
      return null
    }

    const supersededRedirectMap = new Map<string, string>()
    const mutatedInCommitIds = new Set<string>()
    const deferredByManualEditSessionIds = new Set<string>()

    const resolveChainedTargetId = (rawId: string): string => {
      let cur = rawId
      const visited = new Set<string>()
      while (supersededRedirectMap.has(cur) && !visited.has(cur)) {
        visited.add(cur)
        cur = supersededRedirectMap.get(cur)!
      }
      return cur
    }

    const wasExternallyEditedDuringInference = (item: AtomicMemoryItem): boolean => {
      if (mutatedInCommitIds.has(item.id)) return false
      const preText = snapshotItemTextById.get(item.id)
      if (preText === undefined) return false
      return item.text !== preText
    }

    // PASS 1 (`CR-P1-6` & `P1-02`): Pre-scan every planned session batch for concurrent manual-edit conflicts
    // OR mid-run shared-facts toggle-off touching pre-existing `shared/facts.md` items (plus any downstream
    // batch referencing a staged ID from a deferred batch). Defer affected batches atomically so sibling ops
    // (`append_journal`, `add_item`) are NEVER written twice and updates are never silently lost on retry.
    const allStagedPreviewIds = new Set<string>()
    for (const batch of plannedBatches) {
      for (const op of batch.ops) {
        const previewId = stagedOpPreviewIds.get(op)
        if (previewId) allStagedPreviewIds.add(previewId)
      }
    }
    const deferredStagedPreviewIds = new Set<string>()
    const unresolvedStagedPreviewIds = new Set<string>()
    for (const batch of plannedBatches) {
      let hasBatchConflict = false
      for (const op of batch.ops) {
        if (op.op === 'supersede_item') {
          if (
            deferredStagedPreviewIds.has(op.oldItemId) ||
            (!canWriteSharedAtCommit && preExistingSharedIds.has(op.oldItemId))
          ) {
            hasBatchConflict = true
            break
          }
          const located = findItemAcrossCategories(op.oldItemId)
          if (located && wasExternallyEditedDuringInference(located.item)) {
            hasBatchConflict = true
            break
          }
        } else if (op.op === 'increment_proof') {
          if (
            deferredStagedPreviewIds.has(op.itemId) ||
            (!canWriteSharedAtCommit && preExistingSharedIds.has(op.itemId))
          ) {
            hasBatchConflict = true
            break
          }
          const located = findItemAcrossCategories(op.itemId)
          if (located && wasExternallyEditedDuringInference(located.item)) {
            hasBatchConflict = true
            break
          }
        }
      }
      if (hasBatchConflict) {
        deferredByManualEditSessionIds.add(batch.session.sessionId)
        for (const op of batch.ops) {
          const previewId = stagedOpPreviewIds.get(op)
          if (previewId) deferredStagedPreviewIds.add(previewId)
        }
      }
    }

    const resolveUnambiguousDedupTarget = (
      normKey: string,
      expectedScope: 'shared' | 'private',
    ): string | null => {
      const candidateIds = activeNormalizedTextToIds.get(normKey)
      if (!candidateIds || candidateIds.size !== 1) return null
      const [onlyId] = candidateIds
      if (!onlyId) return null
      const located = findItemAcrossCategories(onlyId)
      if (!located || wasExternallyEditedDuringInference(located.item)) return null
      // Never redirect a private staged preview to a shared canonical item (or vice versa) (`R5-P1-03`).
      const actualScope: 'shared' | 'private' =
        located.category === 'shared_facts' ? 'shared' : 'private'
      if (actualScope !== expectedScope) return null
      return located.item.id
    }

    // PASS 2: Apply ONLY non-conflicting batches atomically!
    for (const batch of plannedBatches) {
      if (deferredByManualEditSessionIds.has(batch.session.sessionId)) {
        continue
      }
      // Pre-flight check (`R4-P1-01`): verify every cross-batch staged preview reference in this batch resolves
      // to an unambiguous, live, un-edited item BEFORE applying any op of this batch!
      let batchHasUnresolvableStagedRef = false
      const intraBatchPreviewIds = new Set<string>()
      for (const op of batch.ops) {
        if (op.op === 'supersede_item' || op.op === 'increment_proof') {
          const refId = op.op === 'supersede_item' ? op.oldItemId : op.itemId
          if (
            deferredStagedPreviewIds.has(refId) ||
            unresolvedStagedPreviewIds.has(refId)
          ) {
            batchHasUnresolvableStagedRef = true
            break
          }
          if (allStagedPreviewIds.has(refId) && !intraBatchPreviewIds.has(refId)) {
            const resolvedId = resolveChainedTargetId(refId)
            const located = findItemAcrossCategories(resolvedId)
            if (!located || wasExternallyEditedDuringInference(located.item)) {
              batchHasUnresolvableStagedRef = true
              break
            }
          }
        }
        const prodId = stagedOpPreviewIds.get(op)
        if (prodId) intraBatchPreviewIds.add(prodId)
      }
      if (batchHasUnresolvableStagedRef) {
        deferredByManualEditSessionIds.add(batch.session.sessionId)
        for (const op of batch.ops) {
          const previewId = stagedOpPreviewIds.get(op)
          if (previewId) deferredStagedPreviewIds.add(previewId)
        }
        continue
      }

      for (const op of batch.ops) {
        const srcAnchor = buildDeterministicSrcTag(
          batch.session.sessionId,
          batch.isSoloSession,
          op.turnNumbers,
          batch.validTurnSet,
        )
        if (!srcAnchor) continue

        if (op.op === 'add_item') {
          const stagedPreviewId = stagedOpPreviewIds.get(op)
          const targetCat: AtomicItemCategory =
            op.target === 'shared_facts' && !canWriteSharedAtCommit ? 'facts_and_prefs' : op.target
          const cleanText = sanitizeSecrets(op.text.replace(/\r?\n/g, ' ').trim()).sanitizedText
          if (!cleanText) {
            if (stagedPreviewId) unresolvedStagedPreviewIds.add(stagedPreviewId)
            continue
          }

          if (isBlockedByTombstone(cleanText, [srcAnchor], commitTombstones)) {
            blockedByTombstoneCount += 1
            if (stagedPreviewId) unresolvedStagedPreviewIds.add(stagedPreviewId)
            continue
          }

          const normKey = normalizeTextForExactDedup(cleanText)
          if (!normKey) {
            if (stagedPreviewId) unresolvedStagedPreviewIds.add(stagedPreviewId)
            continue
          }
          if (activeNormalizedTextToIds.has(normKey)) {
            // Establish scope-preserving canonical redirect on unambiguous dedup (`R4-P1-01`, `R5-P1-03`).
            if (stagedPreviewId) {
              const expectedScope: 'shared' | 'private' =
                targetCat === 'shared_facts' ? 'shared' : 'private'
              const canonicalId = resolveUnambiguousDedupTarget(normKey, expectedScope)
              if (canonicalId) {
                supersededRedirectMap.set(stagedPreviewId, canonicalId)
              } else {
                unresolvedStagedPreviewIds.add(stagedPreviewId)
              }
            }
            continue
          }

          const extraMeta: Record<string, string> = {}
          if (op.person) {
            const pSlug = sanitizePersonSlug(op.person)
            if (pSlug) {
              extraMeta.person = pSlug
              extraMeta.person_name = encodeURIComponent(op.person.trim())
              if (targetCat !== 'passersby') {
                extraMeta.tier = '1'
              }
            }
          }
          if (op.topic) {
            extraMeta.topic = op.topic
          }
          extraMeta.origin = 'dreaming'

          const newId = allocateUniqueId(`${srcAnchor}:${targetCat}:${cleanText}`)
          if (stagedPreviewId && stagedPreviewId !== newId) {
            supersededRedirectMap.set(stagedPreviewId, newId)
          }
          const bucket = docsByCategory.get(targetCat)!
          bucket.doc = appendAtomicItems(bucket.doc, [
            {
              id: newId,
              text: cleanText,
              src: [srcAnchor],
              proof: 1,
              since: batch.sessionDate,
              ...(Object.keys(extraMeta).length > 0 ? { extraMeta } : {}),
            },
          ])
          bucket.dirty = true
          addActiveNorm(cleanText, newId)
          mutatedInCommitIds.add(newId)
          addedCount += 1
          itemsMutated = true
        } else if (op.op === 'supersede_item') {
          const stagedPreviewId = stagedOpPreviewIds.get(op)
          const effectiveOldId = resolveChainedTargetId(op.oldItemId)
          const located = findItemAcrossCategories(effectiveOldId)
          if (!located) {
            if (stagedPreviewId) unresolvedStagedPreviewIds.add(stagedPreviewId)
            continue
          }

          // Spec §3.2 (`C-P1-11`): Manual edits ALWAYS win — if user edited this item while LLM was running, yield!
          if (wasExternallyEditedDuringInference(located.item)) {
            deferredByManualEditSessionIds.add(batch.session.sessionId)
            if (stagedPreviewId) deferredStagedPreviewIds.add(stagedPreviewId)
            continue
          }

          // Hindsight `stated_after` temporal guard: older backfilled session cannot overwrite a newer belief!
          if (batch.sessionDate < located.item.since) {
            if (stagedPreviewId) unresolvedStagedPreviewIds.add(stagedPreviewId)
            continue
          }

          const newCleanText = op.newText
            ? sanitizeSecrets(op.newText.replace(/\r?\n/g, ' ').trim()).sanitizedText
            : ''
          if (newCleanText && isBlockedByTombstone(newCleanText, [srcAnchor], commitTombstones)) {
            blockedByTombstoneCount += 1
            if (stagedPreviewId) unresolvedStagedPreviewIds.add(stagedPreviewId)
            continue
          }

          // Mark `effectiveOldId` invalidated in-place
          const oldBucket = docsByCategory.get(located.category)!
          oldBucket.doc = {
            ...oldBucket.doc,
            nodes: oldBucket.doc.nodes.map((node): AtomicDocNode => {
              if (node.kind === 'atomic' && node.item.id === effectiveOldId) {
                removeActiveNorm(node.item.text, node.item.id)
                return {
                  kind: 'atomic',
                  item: {
                    ...node.item,
                    invalidAt: batch.sessionDate,
                  },
                  explicitProof: node.explicitProof,
                }
              }
              return node
            }),
          }
          oldBucket.dirty = true
          mutatedInCommitIds.add(effectiveOldId)
          supersededCount += 1
          itemsMutated = true

          if (newCleanText) {
            const destCatRaw = op.target ?? located.category
            const destCat: AtomicItemCategory =
              destCatRaw === 'shared_facts' && !canWriteSharedAtCommit ? 'facts_and_prefs' : destCatRaw
            const normNew = normalizeTextForExactDedup(newCleanText)
            if (normNew && !activeNormalizedTextToIds.has(normNew)) {
              const newId = allocateUniqueId(`${srcAnchor}:sup:${effectiveOldId}:${newCleanText}`)
              if (stagedPreviewId && stagedPreviewId !== newId) {
                supersededRedirectMap.set(stagedPreviewId, newId)
              }
              const destBucket = docsByCategory.get(destCat)!
              destBucket.doc = appendAtomicItems(destBucket.doc, [
                {
                  id: newId,
                  text: newCleanText,
                  src: [srcAnchor],
                  proof: 1,
                  since: batch.sessionDate,
                  supersedes: effectiveOldId,
                  extraMeta: { ...(located.item.extraMeta ?? {}), origin: 'dreaming' },
                },
              ])
              destBucket.dirty = true
              addActiveNorm(newCleanText, newId)
              mutatedInCommitIds.add(newId)
              supersededRedirectMap.set(op.oldItemId, newId)
              supersededRedirectMap.set(effectiveOldId, newId)
              addedCount += 1
            } else if (normNew && stagedPreviewId) {
              const expectedScope: 'shared' | 'private' =
                destCat === 'shared_facts' ? 'shared' : 'private'
              const canonicalId = resolveUnambiguousDedupTarget(normNew, expectedScope)
              if (canonicalId) {
                supersededRedirectMap.set(stagedPreviewId, canonicalId)
                supersededRedirectMap.set(op.oldItemId, canonicalId)
                supersededRedirectMap.set(effectiveOldId, canonicalId)
              } else {
                unresolvedStagedPreviewIds.add(stagedPreviewId)
              }
            }
          }
        } else if (op.op === 'increment_proof') {
          const effectiveId = resolveChainedTargetId(op.itemId)
          const located = findItemAcrossCategories(effectiveId)
          if (!located) continue

          if (wasExternallyEditedDuringInference(located.item)) {
            deferredByManualEditSessionIds.add(batch.session.sessionId)
            continue
          }

          // Cross-session proof discipline: an item already citing this same session (e.g. saved mid-session
          // via `memory_remember`, or solo journal already tagged `solo`) must not inflate `proof` again.
          if (
            hasSameSessionCitation(
              located.item.src,
              batch.session.sessionId,
              batch.isSoloSession,
            )
          ) {
            continue
          }

          const mergedSrc = [...new Set([...located.item.src, srcAnchor])]
          // Hindsight distinct-source proof rule: proof equals distinct supporting `src` count (never shrinks below prior explicit proof)
          const nextProof = Math.max(
            (located.item.proof ?? 1) + (mergedSrc.length > located.item.src.length ? 1 : 0),
            mergedSrc.length,
          )
          if (nextProof === (located.item.proof ?? 1) && mergedSrc.length === located.item.src.length) {
            continue
          }

          const shouldPromoteObservation =
            located.category === 'observations' &&
            (nextProof >= 3 || (op.promoteTo !== undefined && nextProof >= 2))

          // Spec §2.2.2: 3-tier social gradient — Tier 2 `passersby.md` promotes to Tier 1 `relations/<person>.md` after repeated interactions (`proof >= 3` or explicit promote >= 2)
          const shouldPromotePasserbyToTier1 =
            located.category === 'passersby' &&
            (nextProof >= 3 || (op.promoteTo !== undefined && nextProof >= 2))

          const srcBucket = docsByCategory.get(located.category)!
          if (shouldPromoteObservation || shouldPromotePasserbyToTier1) {
            const destCatRaw: AtomicItemCategory = op.promoteTo ?? 'facts_and_prefs'
            const destCat: AtomicItemCategory =
              (destCatRaw as string) === 'shared_facts' && !canWriteSharedAtCommit
                ? 'facts_and_prefs'
                : destCatRaw
            srcBucket.doc = {
              ...srcBucket.doc,
              nodes: srcBucket.doc.nodes.filter(
                n => !(n.kind === 'atomic' && n.item.id === located.item.id),
              ),
            }
            srcBucket.dirty = true

            let promotedExtraMeta = located.item.extraMeta
            if (shouldPromotePasserbyToTier1) {
              const rawPersonName =
                op.person?.trim() ||
                (located.item.extraMeta?.person_name
                  ? decodeURIComponent(located.item.extraMeta.person_name)
                  : located.item.extraMeta?.person) ||
                inferPersonNameFromPasserbyText(located.item.text)
              const pSlug = sanitizePersonSlug(rawPersonName) ?? 'acquaintance'
              promotedExtraMeta = {
                ...(located.item.extraMeta ?? {}),
                person: pSlug,
                person_name: encodeURIComponent(rawPersonName),
                tier: '1',
              }
            }

            const destBucket = docsByCategory.get(destCat)!
            destBucket.doc = appendAtomicItems(destBucket.doc, [
              {
                ...located.item,
                src: mergedSrc,
                proof: nextProof,
                ...(promotedExtraMeta ? { extraMeta: promotedExtraMeta } : {}),
              },
            ])
            destBucket.dirty = true
            promotedCount += 1
          } else {
            srcBucket.doc = {
              ...srcBucket.doc,
              nodes: srcBucket.doc.nodes.map((node): AtomicDocNode => {
                if (node.kind === 'atomic' && node.item.id === located.item.id) {
                  return {
                    kind: 'atomic',
                    item: {
                      ...node.item,
                      src: mergedSrc,
                      proof: nextProof,
                    },
                    explicitProof: true,
                  }
                }
                return node
              }),
            }
            srcBucket.dirty = true
          }

          mutatedInCommitIds.add(located.item.id)
          proofIncrementedCount += 1
          itemsMutated = true
        } else if (op.op === 'append_journal') {
          const cleanPara = sanitizeSecrets(op.paragraph.trim()).sanitizedText.replace(/\r\n?/gu, '\n')
          if (!isSingleJournalParagraph(cleanPara)) continue
          if (!cleanPara || isBlockedByTombstone(cleanPara, [srcAnchor], commitTombstones)) {
            if (cleanPara) blockedByTombstoneCount += 1
            continue
          }
          const journalDate =
            op.date && isJournalDate(op.date) ? op.date : batch.sessionDate
          const journalPath = join(paths.journalDir, `${journalDate}.md`)
          resolveAllowedMemoryPath(options.topology.memoryRootDir, paths.agentDir, journalPath)
          const curJournal = options.cas.peek(journalPath)
          const parsedJournal = parseJournalDocument(curJournal.content)
          const normNewPara = normalizeTextForExactDedup(cleanPara)
          const alreadyHasIdenticalPara = parsedJournal.blocks.some(
            b =>
              b.kind === 'paragraph' &&
              b.src === srcAnchor &&
              normalizeTextForExactDedup(b.text) === normNewPara,
          )
          if (alreadyHasIdenticalPara) {
            continue
          }
          const nextJournal = appendJournalParagraph(parsedJournal, {
            dateHeader: journalDate,
            text: cleanPara,
            src: srcAnchor,
            placement: 'inline',
          })
          options.cas.write(
            journalPath,
            serializeJournalDocument(nextJournal),
            curJournal.exists ? curJournal.sha256 : null,
          )
          journalAppendedCount += 1
        } else if (op.op === 'propose_growth_card') {
          const normProp = normalizeGrowthProposalFields({
            title: sanitizeSecrets(op.title).sanitizedText,
            summary: sanitizeSecrets(op.summary).sanitizedText,
            ...(op.proposedContent
              ? { proposedContent: sanitizeSecrets(op.proposedContent).sanitizedText }
              : {}),
            ...(op.targetRelPath ? { targetRelPath: op.targetRelPath } : {}),
          })
          if (!normProp.title || !normProp.summary) continue

          const propId = `gp_${generateDeterministicItemId(`${srcAnchor}:${normProp.title}`).slice(2, 10)}`
          const curProps = options.cas.read(paths.growthProposalsFile)
          const existingProps = parseGrowthProposalRecords(curProps.content)
          if (!existingProps.some(p => p.id === propId)) {
            const nowIso = new Date().toISOString()
            const nextProps = [
              ...existingProps,
              {
                id: propId,
                direction: 'agent_to_user' as const,
                status: 'pending' as const,
                createdAt: nowIso,
                updatedAt: nowIso,
                title: normProp.title,
                summary: normProp.summary,
                ...(normProp.proposedContent ? { proposedContent: normProp.proposedContent } : {}),
                ...(normProp.targetRelPath ? { targetRelPath: normProp.targetRelPath } : {}),
                evidenceSrc: [srcAnchor],
                userApproved: false,
                agentApproved: true,
              },
            ]
            options.cas.write(
              paths.growthProposalsFile,
              serializeGrowthProposalRecords(nextProps),
              curProps.exists ? curProps.sha256 : null,
            )
            growthProposalsCount += 1
          }
        }
      }
    }

    // Write mutated atomic item ledgers via CAS
    for (const [cat, state] of docsByCategory.entries()) {
      if (!state.dirty) continue
      const targetPath = categoryPaths[cat]
      options.cas.write(targetPath, serializeAtomicDocument(state.doc), state.initialSha)
    }

    // Auto-archive invalidated items older than N days (`30` default per Spec §3.2.2) into `items/archive/*.md`
    const archiveRes = options.skipExpiredArchive
      ? { archivedCount: 0 }
      : archiveExpiredInvalidatedItemsSync({
          agentId: options.agentId,
          topology: options.topology,
          cas: options.cas,
          todayDate,
          archiveAfterDays: options.archiveInvalidatedAfterDays ?? 30,
        })

    // Regenerate derived synthesis pages (`CORE.md`, `cognition/self.md`, `cognition/worldview.md`, `cognition/relations/*.md`)
    // AND synchronously update `.snapshots/baseline/` inside the exact same commit (`Step 2B Convention #1`)!
    if (itemsMutated) {
      const activeFacts = extractAtomicItems(docsByCategory.get('facts_and_prefs')!.doc, {
        includeInvalidated: false,
      })
      const activeExp = extractAtomicItems(docsByCategory.get('experiences')!.doc, {
        includeInvalidated: false,
      })
      // Validate pre-commit self-cognition synthesis against ACTUALLY committed self facts (`R4-P1-02`);
      // if any batch was deferred or diverged during commit, discard stale synthesis rather than persisting deferred text!
      let validatedSelfNarrative: string | null = null
      if (synthesizedSelfNarrative !== null && synthesizedSelfInputSnapshot !== null) {
        const committedSelfExact = [
          ...new Set(
            activeFacts
              .filter(
                item =>
                  item.extraMeta?.topic === 'self' || firstPersonSelfRe.test(item.text.trim()),
              )
              .map(item => sanitizeSecrets(item.text).sanitizedText.trim())
              .filter(Boolean),
          ),
        ].sort()
        const matchesCommitted =
          committedSelfExact.length === synthesizedSelfInputSnapshot.length &&
          committedSelfExact.every((text, i) => text === synthesizedSelfInputSnapshot![i])
        if (matchesCommitted) {
          validatedSelfNarrative = synthesizedSelfNarrative
        }
      }
      regenerateAgentDerivedPagesSync({
        paths,
        cas: options.cas,
        todayDate,
        activeFacts,
        activeExperiences: activeExp,
        synthesizedSelfNarrative: validatedSelfNarrative,
      })
    }

    // Persist updated `dreamedUpToSeq` session watermarks + failure retry backoff (`CR-P2-04`)
    // Re-read strictly inside `commitSync` (`P1-01`): if a transient I/O error (e.g. Windows EBUSY) prevents
    // reading existing watermarks, abort writing `dreaming_state.json` instead of clobbering intact history!
    const latestRead = loadPersistedDreamingStateForWrite(paths.dreamingStateFile)
    if (!latestRead.ok) {
      throw latestRead.error instanceof Error
        ? latestRead.error
        : new Error(`Failed to read dreaming_state.json safely: ${String(latestRead.error)}`)
    }
    const latestPersisted = latestRead.state
    const now = Date.now()
    const nextSessions = { ...latestPersisted.sessions }
    const nextFailed: Record<string, PersistedDreamFailureRecord> = {
      ...(latestPersisted.failedAttempts ?? {}),
    }

    const normalizeKey = (rawId: string): string => rawId.trim().replace(/^s_/, '') || rawId

    for (const f of failedParseSessions) {
      const key = normalizeKey(f.sessionId)
      const legacyKey = `s_${key}`
      const prevFail = nextFailed[key] ?? nextFailed[f.sessionId] ?? nextFailed[legacyKey]
      const nextCount =
        prevFail && prevFail.lastFailedSeq === f.failedSeq ? prevFail.count + 1 : 1
      const backoffMs =
        nextCount === 1 ? 30_000 : nextCount === 2 ? 120_000 : 600_000
      delete nextFailed[legacyKey]
      nextFailed[key] = {
        count: nextCount,
        lastFailedSeq: f.failedSeq,
        nextRetryAfter: now + backoffMs,
      }
    }

    for (const s of secondaryOnlyWatermarkAdvances) {
      const key = normalizeKey(s.sessionId)
      const legacyKey = `s_${key}`
      delete nextFailed[key]
      delete nextFailed[legacyKey]
      const prevSeq = Math.max(
        nextSessions[key]?.dreamedUpToSeq ?? 0,
        nextSessions[legacyKey]?.dreamedUpToSeq ?? 0,
      )
      delete nextSessions[legacyKey]
      nextSessions[key] = {
        dreamedUpToSeq: Math.max(prevSeq, s.seq),
        lastDreamedAt: now,
      }
    }
    for (const s of trivialGreetingWatermarkAdvances) {
      const key = normalizeKey(s.sessionId)
      const legacyKey = `s_${key}`
      delete nextFailed[key]
      delete nextFailed[legacyKey]
      const prevSeq = Math.max(
        nextSessions[key]?.dreamedUpToSeq ?? 0,
        nextSessions[legacyKey]?.dreamedUpToSeq ?? 0,
      )
      delete nextSessions[legacyKey]
      nextSessions[key] = {
        dreamedUpToSeq: Math.max(prevSeq, s.seq),
        lastDreamedAt: now,
      }
    }
    let committedSessions = 0
    for (const batch of plannedBatches) {
      if (deferredByManualEditSessionIds.has(batch.session.sessionId)) {
        continue
      }
      committedSessions += 1
      const key = normalizeKey(batch.session.sessionId)
      const legacyKey = `s_${key}`
      delete nextFailed[key]
      delete nextFailed[legacyKey]
      const prevSeq = Math.max(
        nextSessions[key]?.dreamedUpToSeq ?? 0,
        nextSessions[legacyKey]?.dreamedUpToSeq ?? 0,
      )
      delete nextSessions[legacyKey]
      nextSessions[key] = {
        dreamedUpToSeq: Math.max(prevSeq, batch.watermarkTargetSeq),
        lastDreamedAt: now,
      }
    }

    const committedUpdatedItemsCount =
      addedCount +
      supersededCount +
      proofIncrementedCount +
      journalAppendedCount +
      growthProposalsCount

    const persistedOutcome: PersistedDreamingOutcomeSummary =
      committedSessions > 0
        ? {
            lastCompletedAt: now,
            processedSessions: committedSessions,
            updatedItemsCount: committedUpdatedItemsCount,
          }
        : deriveLastDreamingOutcomeFromPersistedState(latestPersisted)
    const nextRunAt = committedSessions > 0 ? now : latestPersisted.lastRunAt
    const nextArchiveDate = !options.skipExpiredArchive
      ? todayDate
      : latestPersisted.lastArchiveDate

    writeJsonAtomicSync(paths.dreamingStateFile, {
      stateVersion: 3,
      sessions: nextSessions,
      ...(Object.keys(nextFailed).length > 0 ? { failedAttempts: nextFailed } : {}),
      ...(nextRunAt !== undefined ? { lastRunAt: nextRunAt } : {}),
      ...(persistedOutcome.lastCompletedAt !== undefined
        ? { lastCompletedAt: persistedOutcome.lastCompletedAt }
        : {}),
      ...(persistedOutcome.processedSessions !== undefined
        ? { lastProcessedSessions: persistedOutcome.processedSessions }
        : {}),
      ...(persistedOutcome.updatedItemsCount !== undefined
        ? { lastUpdatedItemsCount: persistedOutcome.updatedItemsCount }
        : {}),
      ...(nextArchiveDate ? { lastArchiveDate: nextArchiveDate } : {}),
    } satisfies PersistedDreamingState)

    const remainingBacklogSessions =
      unscheduledSliceCount +
      skippedUnexaminedCandidateCount +
      partialTurnSlicedSessions +
      deferredByManualEditSessionIds.size

    return {
      processedSessions: committedSessions,
      addedCount,
      supersededCount,
      proofIncrementedCount,
      promotedCount,
      archivedExpiredCount: archiveRes.archivedCount,
      journalAppendedCount,
      growthProposalsCount,
      blockedByTombstoneCount,
      skippedSecondaryOnlySessions,
      skippedTrivialGreetingSessions,
      stoppedByTokenBudget,
      consumedTokens,
      droppedInvalidOpCount: totalDroppedInvalidOpCount,
      failedParseCount: failedParseSessions.length,
      remainingBacklogSessions,
      sharedFactsMutated: Boolean(docsByCategory.get('shared_facts')?.dirty),
      affectedItemIds: [...mutatedInCommitIds],
      ...(committedSessions > 0 ? { completedAt: now } : {}),
    }
  })
}
