import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomicSync, type ModelRouteConfig } from '@apsis-ai/core-infra'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import { pluginRecordOf, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { CasFileStore } from './cas-fs.js'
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
import { computeJournalDate, type MemoryStorageTopology } from './layout.js'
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
  readonly sessions: Record<
    string,
    {
      readonly dreamedUpToSeq: number
      readonly lastDreamedAt: number
    }
  >
  readonly failedAttempts?: Record<string, PersistedDreamFailureRecord>
  readonly lastRunAt?: number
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
  readonly sharePublicFacts?: boolean
  readonly journalRolloverHour?: number
  /** Cap recent incremental sessions cross-checked per run (`K = 3` default per Spec §4.2.2). */
  readonly maxSessionsPerRun?: number
  /** Single-run Token budget watergate (`24,000` default per Spec §4.2.2). */
  readonly maxTokensPerRun?: number
  /** Auto-archive invalidated items older than N days into `items/archive/*.md` (`30` default per Spec §3.2.2). */
  readonly archiveInvalidatedAfterDays?: number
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
  readonly stoppedByTokenBudget: boolean
  readonly consumedTokens: number
  readonly droppedInvalidOpCount?: number
  readonly failedParseCount?: number
  /** Remaining dirty sessions / unconsumed turns needing a follow-up Dreaming pass (`CR-P1-2`). */
  readonly remainingBacklogSessions?: number
}

/**
 * Hindsight-verified language preservation rule (`refs/hindsight/engine/retain/fact_extraction.py:1062`).
 * Tested across multilingual runs without naming specific example languages to prevent translation drift.
 */
const LANGUAGE_PRESERVATION_RULE =
  'LANGUAGE: Write every memory item, journal paragraph, and growth proposal in the same language and script as the input conversation. Never translate. Names, identifiers, code, and quoted text stay verbatim.'

const DREAMING_SYSTEM_PROMPT = `You are the offline memory consolidation engine ("Dreaming") for an AI agent.
Your job is to inspect authentic incremental conversation turns alongside existing atomic memory items, and output ONLY a valid JSON object containing structured deterministic operations. Never output Markdown prose outside JSON.

${LANGUAGE_PRESERVATION_RULE}

CORE EXTRACTION & CONSOLIDATION RULES:
1. ATOMIC SINGLE-FACET ITEMS: Each memory item must be ONE concise, self-contained sentence about ONE subject and ONE facet (e.g. hardware spec, beverage preference, recurring schedule, project rule). Never join unrelated facts into one bullet, and never invent arithmetic.
2. SELECTIVITY (FUTURE RECALL TEST): Ask "Would this still matter in future sessions?" Skip trivial greetings, bare acknowledgements, transient debugging scratchpad logs, and generic one-off boilerplate Q&A.
3. THREE-WAY ATTRIBUTION & ROUTING:
   - "shared_facts": Objective environment, OS, hardware, toolchain, or shared project facts stated/confirmed by the user.
   - "facts_and_prefs": Durable user preferences, habits, personal relationships, constraints, or the agent's own stable aesthetic/craft preferences (use first-person perspective in the conversation's language when about the agent itself).
   - "experiences": Meaningful joint milestones, breakthroughs, or solo explorations.
   - "observations": Tentative patterns noticed once ("proof:1") or agent hypotheses needing repeated multi-session confirmation.
   - "passersby": Brief Tier-2 mentions of peripheral acquaintances or their pets.
4. TEMPORAL RESOLUTION: Resolve relative time expressions (e.g. yesterday, last night, today, next week, in whatever language the conversation uses) into concrete YYYY-MM-DD dates anchored to the provided Session Date.
5. STATE SUPERSEDING (NO FENCE-SITTING): When a new turn updates, reverses, or replaces an existing item (e.g. upgraded Node version, changed shortcut key, switched preference from light theme to dark theme), emit "supersede_item" citing the old item's exact "oldItemId" and providing the updated "newText" — NEVER leave contradictory old and new facts active side by side!
6. EVIDENCE PROOF COUNTING: When a turn independently confirms an existing item or observation without changing its meaning, emit "increment_proof" citing its exact "itemId" (do NOT create a duplicate item). If an observation now has strong repeated evidence, set "promoteTo": "facts_and_prefs".
7. SECONDARY SUMMARY RESTRICTION: Any <secondary-compacted-context> block is read-only background context ONLY. NEVER extract or cite items from <secondary-compacted-context>; every operation MUST cite concrete "turnNumbers" (integers) from <primary-incremental-turns>.
8. PERSONA BOUNDARY: Never mutate core persona rules directly. If a meaningful mutual evolution in persona/style emerges, emit "propose_growth_card".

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

const COMPACT_DREAMING_SYSTEM_PROMPT = `Offline memory Dreaming engine. Output ONLY valid JSON: {"operations":[...]}.
${LANGUAGE_PRESERVATION_RULE}
Ops: add_item(target,text,turnNumbers), supersede_item(oldItemId,newText,turnNumbers), increment_proof(itemId,turnNumbers), append_journal(paragraph,turnNumbers), propose_growth_card(title,summary,turnNumbers). Never cite <secondary-compacted-context>.`

const COMPACTED_SUMMARY_BLOCK_RE = /<compacted-summary>([\s\S]*?)<\/compacted-summary>/giu
const RECALL_XML_BLOCK_RE = /<apsis-memory-(?:recall|snapshot)(?:\s+[^>]*)?(?:\/>|>[\s\S]*?<\/apsis-memory-(?:recall|snapshot)>)/giu

export function loadPersistedDreamingState(stateFilePath: string): PersistedDreamingState {
  if (!existsSync(stateFilePath)) {
    return { sessions: {} }
  }
  try {
    const raw = JSON.parse(readFileSync(stateFilePath, 'utf8')) as Partial<PersistedDreamingState>
    if (raw && raw.sessions && typeof raw.sessions === 'object') {
      return {
        sessions: raw.sessions,
        ...(raw.failedAttempts && typeof raw.failedAttempts === 'object'
          ? { failedAttempts: raw.failedAttempts }
          : {}),
        ...(typeof raw.lastRunAt === 'number' ? { lastRunAt: raw.lastRunAt } : {}),
      }
    }
  } catch {
    // Rebuild cleanly from empty state if corrupted
  }
  return { sessions: {} }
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

      if (isUserConversationReplacementEvent(ev) && ev.surfaceOp && ev.surfaceOp !== 'append') {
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
    // immediately following assistant-only regeneration turn so Q+A land in ONE effective `#tN`
    // turn matching `memory_remember` & `extractReplacedTurnsFromLog`.
    const regeneratedPromptTurnBySeq = new Map<number, number>()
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
        let nextTurnNum: number | undefined
        let nextTurnStartIdx = -1
        for (let j = i + 1; j < evs.length; j += 1) {
          const nextEv = evs[j]!
          const nextSeq = Number(nextEv.seq)
          if (nextSeq > seqCeiling) break
          if (nextEv.type === 'turn/start') {
            const explicitTurn = Number((nextEv.data as { turn?: unknown } | undefined)?.turn ?? 0)
            nextTurnNum = explicitTurn >= 1 ? explicitTurn : seqTurnNumber.get(nextSeq)
            nextTurnStartIdx = j
            break
          }
          if (!shadowedByUserReplacement.has(nextSeq) && nextEv.type === 'user/message') {
            const nextKind = (nextEv.data as { source?: { kind?: string } } | undefined)?.source
              ?.kind
            if (nextKind === 'user') break
          }
        }
        if (nextTurnNum !== undefined && nextTurnStartIdx !== -1) {
          let nextTurnHasOwnUserPrompt = false
          let nextTurnHasAssistant = false
          for (let k = nextTurnStartIdx + 1; k < evs.length; k += 1) {
            const innerEv = evs[k]!
            const innerSeq = Number(innerEv.seq)
            if (innerSeq > seqCeiling) break
            if (innerEv.type === 'turn/start' || innerEv.type === 'turn/end') break
            if (shadowedByUserReplacement.has(innerSeq)) continue
            if (innerEv.type === 'user/message') {
              const innerData = innerEv.data as {
                source?: { kind?: string }
                content?: readonly ContentBlock[]
              }
              const innerKind = innerData?.source?.kind
              if (
                innerKind === 'user' &&
                Array.isArray(innerData.content) &&
                innerData.content.some(
                  b =>
                    b.type !== 'text' || (typeof b.text === 'string' && b.text.trim().length > 0),
                )
              ) {
                nextTurnHasOwnUserPrompt = true
                break
              }
            } else if (innerEv.type === 'assistant/message') {
              nextTurnHasAssistant = true
            }
          }
          if (!nextTurnHasOwnUserPrompt && nextTurnHasAssistant) {
            regeneratedPromptTurnBySeq.set(seq, nextTurnNum)
            seqTurnNumber.set(seq, nextTurnNum)
          }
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
        ensureBucket(tNum, seq)
        openTurn = null
        continue
      }

      if (shadowedByUserReplacement.has(seq) || isSeqInDisabledRanges(seq, input.disabledSeqRanges)) {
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
        if (
          kind === 'apsis:memory-recall' ||
          kind === 'runtime-context' ||
          kind === 'tool-registry' ||
          kind === 'apsis:regenerate-sentinel' ||
          kind === 'apsis:trigger-stateless-anchor' ||
          kind === 'apsis:btw-context' ||
          kind === 'apsis:btw-promoted'
        ) {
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
        if (
          kind === 'retry' &&
          (!Array.isArray(msg.content) || msg.content.length === 0)
        ) {
          continue
        }
        if ((kind === 'user' || kind === 'retry') && hasHumanUserContentBlocks(msg.content)) {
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
        const tNum =
          typeof payload.turn === 'number' && payload.turn >= 1
            ? payload.turn
            : (openTurn ?? seqTurnNumber.get(seq) ?? 1)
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
      } else if (
        k !== 'apsis:memory-recall' &&
        k !== 'runtime-context' &&
        k !== 'tool-registry' &&
        k !== 'apsis:trigger-wake' &&
        k !== 'apsis:trigger-stateless-anchor' &&
        k !== 'apsis:btw-context' &&
        k !== 'apsis:btw-promoted'
      ) {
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
      if (
        kind === 'apsis:memory-recall' ||
        kind === 'runtime-context' ||
        kind === 'tool-registry' ||
        kind === 'apsis:trigger-stateless-anchor' ||
        kind === 'apsis:btw-context' ||
        kind === 'apsis:btw-promoted'
      ) {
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

/**
 * CJK-aware token estimator (`CR-P2-05`): CJK ideographs/fullwidth ~1.05 tokens/char; ASCII/Latin ~0.32 tokens/char.
 */
export function estimatePromptTokens(text: string): number {
  if (!text) return 1
  let cjkChars = 0
  let otherChars = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if ((cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xffef)) {
      cjkChars += 1
    } else {
      otherChars += 1
    }
  }
  return Math.max(1, Math.ceil(cjkChars * 1.05 + otherChars * 0.32))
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

/**
 * Run incremental offline `Dreaming` consolidation (`Spec §4.2 & §5.1` + Clair's 2B Conventions):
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
  const maxTokens = Math.max(1_000, options.maxTokensPerRun ?? 24_000)
  const sharePublicFacts = options.sharePublicFacts ?? true

  const persistedState = loadPersistedDreamingState(paths.dreamingStateFile)
  const tombstones = [
    ...readAgentTombstones(options.cas, paths.forgottenFile),
    ...(sharePublicFacts
      ? readAgentTombstones(options.cas, options.topology.sharedForgottenFile)
      : []),
  ]

  const nowAtStart = Date.now()
  // Filter sessions that have new events past `dreamedUpToSeq` (honoring `maxEventSeq` readonly boundary + 3-strike backoff)
  const eligibleDirtySessions = options.sessions.filter(s => {
    const effectiveCeiling =
      s.maxEventSeq !== undefined ? Math.min(s.currentSeq, s.maxEventSeq) : s.currentSeq
    const prevWatermark = persistedState.sessions[s.sessionId]?.dreamedUpToSeq ?? 0
    if (effectiveCeiling <= prevWatermark) return false

    if (options.respectFailureBackoff) {
      const failRec = persistedState.failedAttempts?.[s.sessionId]
      if (failRec && failRec.lastFailedSeq >= effectiveCeiling) {
        // 3 consecutive malformed JSON failures at the same seq -> dead-letter until new turns arrive (`CR-P2-04`)
        if (failRec.count >= 3 || nowAtStart < failRec.nextRetryAfter) {
          return false
        }
      }
    }
    return true
  })

  const candidateSessions = eligibleDirtySessions.slice(-maxSessions)
  const unscheduledSliceCount = Math.max(0, eligibleDirtySessions.length - candidateSessions.length)

  if (candidateSessions.length === 0) {
    const runArchiveOnly = options.commitSync ?? (<R>(fn: () => R): R => fn())
    const archivedRes = runArchiveOnly(() =>
      archiveExpiredInvalidatedItemsSync({
        agentId: options.agentId,
        topology: options.topology,
        cas: options.cas,
        todayDate,
        archiveAfterDays: options.archiveInvalidatedAfterDays ?? 30,
      }),
    )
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
      stoppedByTokenBudget: false,
      consumedTokens: 0,
      remainingBacklogSessions: 0,
    }
  }

  // Load current active items across files as context for the organizer LLM
  const readActiveByCategory = (cat: AtomicItemCategory): AtomicMemoryItem[] => {
    const filePath =
      cat === 'shared_facts' ? options.topology.sharedFactsFile : paths.itemFiles[cat]
    if (!existsSync(filePath)) return []
    return extractAtomicItems(parseAtomicDocument(options.cas.read(filePath).content), {
      includeInvalidated: false,
    })
  }

  const workingActiveItems: { category: AtomicItemCategory; item: AtomicMemoryItem }[] = [
    ...(sharePublicFacts
      ? readActiveByCategory('shared_facts').map(item => ({
          category: 'shared_facts' as const,
          item,
        }))
      : []),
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
  const failedParseSessions: { sessionId: string; failedSeq: number }[] = []
  let totalDroppedInvalidOpCount = 0
  let partialTurnSlicedSessions = 0
  let skippedUnexaminedCandidateCount = 0
  let skippedSecondaryOnlySessions = 0
  let stoppedByTokenBudget = false
  let consumedTokens = 0

  const renderUserPromptForTurns = (
    session: DreamSessionInput,
    isSoloSession: boolean,
    sessionDate: string,
    existingLines: string,
    secondarySummaries: readonly string[],
    turnsToFormat: readonly DreamSessionTurn[],
  ): string => {
    const turnsFormatted = turnsToFormat
      .map(t => {
        const parts: string[] = []
        if (t.systemWakeLabel) {
          parts.push(
            `[Turn #t${String(t.turnNumber)} · SYSTEM WAKE (not user-spoken)]: ${t.systemWakeLabel}`,
          )
        }
        if (t.userText) parts.push(`[Turn #t${String(t.turnNumber)} · USER]: ${t.userText}`)
        if (t.assistantText) {
          parts.push(`[Turn #t${String(t.turnNumber)} · AGENT]: ${t.assistantText}`)
        }
        return parts.join('\n')
      })
      .join('\n\n')

    const secondaryBlock =
      secondarySummaries.length > 0
        ? `<secondary-compacted-context>\n${secondarySummaries.join('\n')}\n</secondary-compacted-context>\n\n`
        : ''

    return [
      `Session ID: ${session.sessionId}`,
      `Session Event Date: ${sessionDate}`,
      `Session Mode: ${isSoloSession ? 'solo_exploration' : 'conversation'}`,
      '',
      `<existing-active-items>`,
      existingLines || '(empty)',
      `</existing-active-items>`,
      '',
      secondaryBlock + `<primary-incremental-turns>`,
      turnsFormatted,
      `</primary-incremental-turns>`,
      '',
      LANGUAGE_PRESERVATION_RULE,
    ].join('\n')
  }

  for (let idx = 0; idx < candidateSessions.length; idx += 1) {
    options.signal?.throwIfAborted()
    const session = candidateSessions[idx]!
    const effectiveSessionCeiling =
      session.maxEventSeq !== undefined
        ? Math.min(session.currentSeq, session.maxEventSeq)
        : session.currentSeq
    const prevWatermark = persistedState.sessions[session.sessionId]?.dreamedUpToSeq ?? 0
    const extracted = extractAuthenticIncrementalTurns({
      events: session.events,
      messages: session.messages,
      turns: session.turns,
      compactedSummaries: session.compactedSummaries,
      dreamedUpToSeq: prevWatermark,
      currentSeq: session.currentSeq,
      ...(session.maxEventSeq !== undefined ? { maxEventSeq: session.maxEventSeq } : {}),
      ...(session.disabledSeqRanges ? { disabledSeqRanges: session.disabledSeqRanges } : {}),
    })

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
    const sessionDate = session.sessionDate ?? todayDate
    let semanticHitIds = new Set<string>()
    if (options.findRelevantItemIds && workingActiveItems.length > 80) {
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

    // Select top-80 most relevant existing items (`CR-P1-5`) and scrub secrets (`C-P1-14`)
    const selectedExistingItems = selectRelevantActiveItemsForOrganizer(
      workingActiveItems,
      session.sessionId,
      extracted.primaryTurns,
      semanticHitIds,
      80,
    )
    const existingLines = selectedExistingItems
      .map(
        x =>
          `- [${x.item.id} · ${x.category} · since:${x.item.since} · proof:${String(x.item.proof ?? 1)}] ${sanitizeSecrets(x.item.text).sanitizedText}`,
      )
      .join('\n')

    // Token budget pre-check & lossless turn window slicing (`C-P2-02`)
    const activeSystemPrompt =
      maxTokens <= 2_500 ? COMPACT_DREAMING_SYSTEM_PROMPT : DREAMING_SYSTEM_PROMPT
    const outputHeadroom = Math.min(384, Math.max(96, Math.floor(maxTokens * 0.12)))
    const remainingInputBudget = maxTokens - consumedTokens - outputHeadroom
    if (consumedTokens > 0 && remainingInputBudget < 200) {
      stoppedByTokenBudget = true
      skippedUnexaminedCandidateCount += candidateSessions.length - idx
      break
    }

    let selectedTurns: DreamSessionTurn[] = [...extracted.primaryTurns]
    let userPrompt = renderUserPromptForTurns(
      session,
      effectiveIsSoloSession,
      sessionDate,
      existingLines,
      extracted.secondarySummaries,
      selectedTurns,
    )
    let estInputTokens = estimatePromptTokens(activeSystemPrompt + userPrompt)

    const effectiveInputCeiling = Math.max(256, maxTokens - consumedTokens - outputHeadroom)
    if (estInputTokens > effectiveInputCeiling) {
      // Binary/linear shrink to longest turn prefix fitting within remaining budget
      let fitCount = 0
      for (let k = 1; k <= extracted.primaryTurns.length; k += 1) {
        const candidatePrompt = renderUserPromptForTurns(
          session,
          effectiveIsSoloSession,
          sessionDate,
          existingLines,
          extracted.secondarySummaries,
          extracted.primaryTurns.slice(0, k),
        )
        if (estimatePromptTokens(activeSystemPrompt + candidatePrompt) <= effectiveInputCeiling) {
          fitCount = k
        } else {
          break
        }
      }

      if (fitCount === 0) {
        if (consumedTokens > 0) {
          // Defer to next run where full `maxTokens` budget is available
          stoppedByTokenBudget = true
          skippedUnexaminedCandidateCount += candidateSessions.length - idx
          break
        }
        // Single giant turn exceeds `maxTokens` on a fresh budget: clip turn text to fit CJK/ASCII budget without deadlocking!
        const firstTurn = extracted.primaryTurns[0]!
        const emptyEnvelopePrompt = renderUserPromptForTurns(
          session,
          effectiveIsSoloSession,
          sessionDate,
          existingLines,
          [],
          [{ ...firstTurn, userText: 'x', assistantText: '' }],
        )
        const envelopeTokens = estimatePromptTokens(activeSystemPrompt + emptyEnvelopePrompt)
        const availableTurnTokens = Math.max(48, effectiveInputCeiling - envelopeTokens)
        const maxTurnChars = Math.max(48, Math.floor(availableTurnTokens * 0.92))
        const clippedUser = firstTurn.userText.slice(0, Math.ceil(maxTurnChars * 0.7))
        const remChars = Math.max(0, maxTurnChars - clippedUser.length)
        const clippedAssistant = firstTurn.assistantText.slice(0, remChars)
        selectedTurns = [
          {
            ...firstTurn,
            userText: clippedUser,
            assistantText: clippedAssistant,
          },
        ]
        userPrompt = renderUserPromptForTurns(
          session,
          effectiveIsSoloSession,
          sessionDate,
          existingLines,
          [],
          selectedTurns,
        )
        estInputTokens = estimatePromptTokens(activeSystemPrompt + userPrompt)
        stoppedByTokenBudget = true
        if (extracted.primaryTurns.length > 1) {
          partialTurnSlicedSessions += 1
        }
      } else {
        selectedTurns = extracted.primaryTurns.slice(0, fitCount)
        userPrompt = renderUserPromptForTurns(
          session,
          effectiveIsSoloSession,
          sessionDate,
          existingLines,
          extracted.secondarySummaries,
          selectedTurns,
        )
        estInputTokens = estimatePromptTokens(activeSystemPrompt + userPrompt)
        if (fitCount < extracted.primaryTurns.length) {
          stoppedByTokenBudget = true
          partialTurnSlicedSessions += 1
        }
      }
    }

    const watermarkTargetSeq =
      selectedTurns.length < extracted.primaryTurns.length
        ? selectedTurns[selectedTurns.length - 1]!.endEventSeq
        : effectiveSessionCeiling

    options.onProgress?.(idx, candidateSessions.length, `consolidating:${session.sessionId}`)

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
    const parsedOps = parseDreamOperations(llmRes.text)
    totalDroppedInvalidOpCount += parsedOps.droppedInvalidCount
    if (!parsedOps.ok) {
      failedParseSessions.push({
        sessionId: session.sessionId,
        failedSeq: effectiveSessionCeiling,
      })
      if (stoppedByTokenBudget) {
        skippedUnexaminedCandidateCount += Math.max(0, candidateSessions.length - idx - 1)
        break
      }
      continue
    }

    const ops = parsedOps.operations
    const validTurnSet = new Set(selectedTurns.map(t => t.turnNumber))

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
          op.target === 'shared_facts' && !sharePublicFacts ? 'facts_and_prefs' : op.target
        const cleanText = sanitizeSecrets(op.text.replace(/\r?\n/g, ' ').trim()).sanitizedText
        if (!cleanText || isBlockedByTombstone(cleanText, [srcAnchor], tombstones)) continue
        const previewId = allocateVirtualPreviewId(`${srcAnchor}:${targetCat}:${cleanText}`)
        workingActiveItems.push({
          category: targetCat,
          item: {
            id: previewId,
            text: cleanText,
            src: [srcAnchor],
            proof: 1,
            since: sessionDate,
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
            destCatRaw === 'shared_facts' && !sharePublicFacts ? 'facts_and_prefs' : destCatRaw
          const previewId = allocateVirtualPreviewId(
            `${srcAnchor}:sup:${oldEntry.item.id}:${newCleanText}`,
          )
          workingActiveItems.push({
            category: destCat,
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
          const mergedSrc = [...new Set([...prev.item.src, srcAnchor])]
          workingActiveItems[foundIdx] = {
            category: prev.category,
            item: {
              ...prev.item,
              src: mergedSrc,
              proof: Math.max((prev.item.proof ?? 1) + 1, mergedSrc.length),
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
      skippedUnexaminedCandidateCount += Math.max(0, candidateSessions.length - idx - 1)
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

    const previewSelfTexts = [
      ...workingActiveItems
        .filter(
          x =>
            x.category === 'facts_and_prefs' &&
            (x.item.extraMeta?.topic === 'self' || firstPersonSelfRe.test(x.item.text.trim())),
        )
        .map(x => `- ${sanitizeSecrets(x.item.text).sanitizedText}`),
    ]

    if (previewSelfTexts.length > 0) {
      try {
        const personaHeader = options.agentPersonaPrompt?.trim()
          ? `Persona Voice Reference:\n${options.agentPersonaPrompt.trim().slice(0, 1500)}\n\n`
          : ''
        const selfRes = await options.invokeLlm({
          category: 'memory:self-cognition',
          role: 'self_cognition',
          ...(explicitRoute ? { explicitRoute } : {}),
          system: `${personaHeader}Synthesize the following first-person self-cognition memory items into one concise, natural first-person paragraph (2-4 sentences) preserving the speaker's authentic tone and language. Output plain text only, no headings or HTML comments.\n${LANGUAGE_PRESERVATION_RULE}`,
          prompt: previewSelfTexts.join('\n'),
          ...(options.signal ? { signal: options.signal } : {}),
        })
        consumedTokens += selfRes.totalTokens ?? estimatePromptTokens(selfRes.text)
        if (selfRes.text.trim().length >= 8) {
          synthesizedSelfNarrative = sanitizeSecrets(selfRes.text.trim()).sanitizedText
        }
      } catch {
        // Fallback to clean deterministic derived bullets if primary/self model is unavailable
        synthesizedSelfNarrative = null
      }
    }
  }

  // --- Synchronous Generation-Fenced Commit Transaction (`Clair 2B Conventions #1 & #2`) ---
  const runCommit = options.commitSync ?? (<R>(fn: () => R): R => fn())

  return runCommit(() => {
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
    const activeNormalizedTexts = new Set<string>()

    for (const [cat, filePath] of Object.entries(categoryPaths) as [AtomicItemCategory, string][]) {
      const readRes = options.cas.read(filePath)
      const doc = parseAtomicDocument(readRes.content)
      for (const item of extractAtomicItems(doc, { includeInvalidated: true })) {
        usedIds.add(item.id)
        if (!item.invalidAt) {
          activeNormalizedTexts.add(normalizeTextForExactDedup(item.text))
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

    // PASS 1 (`CR-P1-6`): Pre-scan every planned session batch for concurrent manual-edit conflicts!
    // If ANY op in a session batch touches an externally edited item, skip the ENTIRE session batch atomically
    // so sibling ops (`append_journal`, `add_item`) are NEVER written twice on the deferred retry run!
    for (const batch of plannedBatches) {
      let hasManualConflict = false
      for (const op of batch.ops) {
        if (op.op === 'supersede_item') {
          const located = findItemAcrossCategories(op.oldItemId)
          if (located && wasExternallyEditedDuringInference(located.item)) {
            hasManualConflict = true
            break
          }
        } else if (op.op === 'increment_proof') {
          const located = findItemAcrossCategories(op.itemId)
          if (located && wasExternallyEditedDuringInference(located.item)) {
            hasManualConflict = true
            break
          }
        }
      }
      if (hasManualConflict) {
        deferredByManualEditSessionIds.add(batch.session.sessionId)
      }
    }

    // PASS 2: Apply ONLY non-conflicting batches atomically!
    for (const batch of plannedBatches) {
      if (deferredByManualEditSessionIds.has(batch.session.sessionId)) {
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
          const targetCat: AtomicItemCategory =
            op.target === 'shared_facts' && !sharePublicFacts ? 'facts_and_prefs' : op.target
          const cleanText = sanitizeSecrets(op.text.replace(/\r?\n/g, ' ').trim()).sanitizedText
          if (!cleanText) continue

          if (isBlockedByTombstone(cleanText, [srcAnchor], tombstones)) {
            blockedByTombstoneCount += 1
            continue
          }

          const normKey = normalizeTextForExactDedup(cleanText)
          if (!normKey || activeNormalizedTexts.has(normKey)) {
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
          activeNormalizedTexts.add(normKey)
          mutatedInCommitIds.add(newId)
          addedCount += 1
          itemsMutated = true
        } else if (op.op === 'supersede_item') {
          const effectiveOldId = resolveChainedTargetId(op.oldItemId)
          const located = findItemAcrossCategories(effectiveOldId)
          if (!located) continue

          // Spec §3.2 (`C-P1-11`): Manual edits ALWAYS win — if user edited this item while LLM was running, yield!
          if (wasExternallyEditedDuringInference(located.item)) {
            deferredByManualEditSessionIds.add(batch.session.sessionId)
            continue
          }

          // Hindsight `stated_after` temporal guard: older backfilled session cannot overwrite a newer belief!
          if (batch.sessionDate < located.item.since) {
            continue
          }

          const newCleanText = op.newText
            ? sanitizeSecrets(op.newText.replace(/\r?\n/g, ' ').trim()).sanitizedText
            : ''
          if (newCleanText && isBlockedByTombstone(newCleanText, [srcAnchor], tombstones)) {
            blockedByTombstoneCount += 1
            continue
          }

          // Mark `effectiveOldId` invalidated in-place
          const oldBucket = docsByCategory.get(located.category)!
          oldBucket.doc = {
            ...oldBucket.doc,
            nodes: oldBucket.doc.nodes.map((node): AtomicDocNode => {
              if (node.kind === 'atomic' && node.item.id === effectiveOldId) {
                activeNormalizedTexts.delete(normalizeTextForExactDedup(node.item.text))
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
              destCatRaw === 'shared_facts' && !sharePublicFacts ? 'facts_and_prefs' : destCatRaw
            const normNew = normalizeTextForExactDedup(newCleanText)
            if (normNew && !activeNormalizedTexts.has(normNew)) {
              const newId = allocateUniqueId(`${srcAnchor}:sup:${effectiveOldId}:${newCleanText}`)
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
              activeNormalizedTexts.add(normNew)
              mutatedInCommitIds.add(newId)
              supersededRedirectMap.set(op.oldItemId, newId)
              supersededRedirectMap.set(effectiveOldId, newId)
              addedCount += 1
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
            const destCat = op.promoteTo ?? 'facts_and_prefs'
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

          proofIncrementedCount += 1
          itemsMutated = true
        } else if (op.op === 'append_journal') {
          const cleanPara = sanitizeSecrets(op.paragraph.trim()).sanitizedText
          if (!cleanPara || isBlockedByTombstone(cleanPara, [srcAnchor], tombstones)) {
            if (cleanPara) blockedByTombstoneCount += 1
            continue
          }
          const journalDate =
            op.date && /^\d{4}-\d{2}-\d{2}$/u.test(op.date) ? op.date : batch.sessionDate
          const journalPath = join(paths.journalDir, `${journalDate}.md`)
          const curJournal = options.cas.read(journalPath)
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
    const archiveRes = archiveExpiredInvalidatedItemsSync({
      agentId: options.agentId,
      topology: options.topology,
      cas: options.cas,
      todayDate,
      archiveAfterDays: options.archiveInvalidatedAfterDays ?? 30,
    })

    // Regenerate derived synthesis pages (`CORE.md`, `cognition/self.md`, `cognition/worldview.md`, `cognition/relations/*.md`)
    // AND synchronously update `.snapshots/baseline/` inside the exact same commit (`Clair 2B Convention #1`)!
    if (itemsMutated) {
      const activeFacts = extractAtomicItems(docsByCategory.get('facts_and_prefs')!.doc, {
        includeInvalidated: false,
      })
      const activeExp = extractAtomicItems(docsByCategory.get('experiences')!.doc, {
        includeInvalidated: false,
      })
      regenerateAgentDerivedPagesSync({
        paths,
        cas: options.cas,
        todayDate,
        activeFacts,
        activeExperiences: activeExp,
        synthesizedSelfNarrative,
      })
    }

    // Persist updated `dreamedUpToSeq` session watermarks + failure retry backoff (`CR-P2-04`)
    const now = Date.now()
    const nextSessions = { ...persistedState.sessions }
    const nextFailed: Record<string, PersistedDreamFailureRecord> = {
      ...(persistedState.failedAttempts ?? {}),
    }

    for (const f of failedParseSessions) {
      const prevFail = nextFailed[f.sessionId]
      const nextCount =
        prevFail && prevFail.lastFailedSeq === f.failedSeq ? prevFail.count + 1 : 1
      const backoffMs =
        nextCount === 1 ? 30_000 : nextCount === 2 ? 120_000 : 600_000
      nextFailed[f.sessionId] = {
        count: nextCount,
        lastFailedSeq: f.failedSeq,
        nextRetryAfter: now + backoffMs,
      }
    }

    for (const s of secondaryOnlyWatermarkAdvances) {
      delete nextFailed[s.sessionId]
      nextSessions[s.sessionId] = {
        dreamedUpToSeq: Math.max(nextSessions[s.sessionId]?.dreamedUpToSeq ?? 0, s.seq),
        lastDreamedAt: now,
      }
    }
    let committedSessions = 0
    for (const batch of plannedBatches) {
      if (deferredByManualEditSessionIds.has(batch.session.sessionId)) {
        continue
      }
      committedSessions += 1
      delete nextFailed[batch.session.sessionId]
      nextSessions[batch.session.sessionId] = {
        dreamedUpToSeq: Math.max(
          nextSessions[batch.session.sessionId]?.dreamedUpToSeq ?? 0,
          batch.watermarkTargetSeq,
        ),
        lastDreamedAt: now,
      }
    }

    writeJsonAtomicSync(paths.dreamingStateFile, {
      sessions: nextSessions,
      ...(Object.keys(nextFailed).length > 0 ? { failedAttempts: nextFailed } : {}),
      lastRunAt: now,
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
      stoppedByTokenBudget,
      consumedTokens,
      droppedInvalidOpCount: totalDroppedInvalidOpCount,
      failedParseCount: failedParseSessions.length,
      remainingBacklogSessions,
    }
  })
}
