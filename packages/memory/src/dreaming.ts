import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomicSync, type ModelRouteConfig } from '@apsis-ai/core-infra'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import type { CasFileStore } from './cas-fs.js'
import { computeJournalDate, toPosixRelPath, type MemoryStorageTopology } from './layout.js'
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
  parseDerivedPage,
  serializeDerivedPage,
  type DerivedPageBlock,
} from './parser/derived-page.js'
import {
  appendJournalParagraph,
  parseJournalDocument,
  serializeJournalDocument,
} from './parser/journal-doc.js'
import { sanitizeSecrets } from './sanitizer.js'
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
  /** Highest session event `seq` covered by this turn. */
  readonly endEventSeq: number
}

export interface DreamSessionInput {
  readonly sessionId: string
  readonly sessionDate?: string
  readonly isSoloSession?: boolean
  readonly currentSeq: number
  /** Primary conversation messages or pre-parsed turns. */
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

export interface PersistedDreamingState {
  readonly sessions: Record<
    string,
    {
      readonly dreamedUpToSeq: number
      readonly lastDreamedAt: number
    }
  >
  readonly lastRunAt?: number
}

export interface RunDreamingOptions {
  readonly agentId: string
  readonly topology: MemoryStorageTopology
  readonly cas: CasFileStore
  readonly sessions: readonly DreamSessionInput[]
  readonly invokeLlm: (input: DreamingLlmCallInput) => Promise<DreamingLlmCallOutput>
  readonly selfCognitionModel?: SelfModelSelectionRef
  readonly agentPrimaryModel?: ModelRouteConfig | null
  readonly agentPersonaPrompt?: string
  readonly sharePublicFacts?: boolean
  readonly journalRolloverHour?: number
  /** Cap recent incremental sessions cross-checked per run (`K = 3` default per Spec §4.2.2). */
  readonly maxSessionsPerRun?: number
  /** Single-run Token budget watergate (`24,000` default per Spec §4.2.2). */
  readonly maxTokensPerRun?: number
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
  readonly journalAppendedCount: number
  readonly growthProposalsCount: number
  readonly blockedByTombstoneCount: number
  readonly skippedSecondaryOnlySessions: number
  readonly stoppedByTokenBudget: boolean
  readonly consumedTokens: number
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
2. SELECTIVITY (FUTURE RECALL TEST): Ask "Would this still matter in future sessions?" Skip greetings ("早安", "你好"), acknowledgements ("收到", "好的"), transient debugging scratchpad logs, and generic one-off boilerplate Q&A.
3. THREE-WAY ATTRIBUTION & ROUTING:
   - "shared_facts": Objective environment, OS, hardware, toolchain, or shared project facts stated/confirmed by the user.
   - "facts_and_prefs": Durable user preferences, habits, personal relationships, constraints, or the agent's own stable aesthetic/craft preferences (keep first-person "我..." when about the agent itself).
   - "experiences": Meaningful joint milestones, breakthroughs, or solo explorations.
   - "observations": Tentative patterns noticed once ("proof:1") or agent hypotheses needing repeated multi-session confirmation.
   - "passersby": Brief Tier-2 mentions of peripheral acquaintances or their pets.
4. TEMPORAL RESOLUTION: Resolve relative time words ("昨天", "昨晚", "今天", "下周") into concrete YYYY-MM-DD dates anchored to the provided Session Date.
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

const COMPACTED_SUMMARY_BLOCK_RE = /<compacted-summary>([\s\S]*?)<\/compacted-summary>/giu
const RECALL_XML_BLOCK_RE = /<apsis-memory-(?:recall|snapshot)>[\s\S]*?<\/apsis-memory-(?:recall|snapshot)>/giu

export function loadPersistedDreamingState(stateFilePath: string): PersistedDreamingState {
  if (!existsSync(stateFilePath)) {
    return { sessions: {} }
  }
  try {
    const raw = JSON.parse(readFileSync(stateFilePath, 'utf8')) as Partial<PersistedDreamingState>
    if (raw && raw.sessions && typeof raw.sessions === 'object') {
      return {
        sessions: raw.sessions,
        ...(typeof raw.lastRunAt === 'number' ? { lastRunAt: raw.lastRunAt } : {}),
      }
    }
  } catch {
    // Rebuild cleanly from empty state if corrupted
  }
  return { sessions: {} }
}

function loadSuppressedDerivedKeys(suppressedFilePath: string): Set<string> {
  if (!existsSync(suppressedFilePath)) return new Set()
  try {
    const parsed = JSON.parse(readFileSync(suppressedFilePath, 'utf8')) as unknown
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((x): x is string => typeof x === 'string'))
    }
  } catch {
    // Ignore
  }
  return new Set()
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
export function extractAuthenticIncrementalTurns(input: {
  readonly messages?: readonly Message[]
  readonly turns?: readonly DreamSessionTurn[]
  readonly compactedSummaries?: readonly string[]
  readonly dreamedUpToSeq: number
  readonly currentSeq: number
}): {
  readonly primaryTurns: readonly DreamSessionTurn[]
  readonly secondarySummaries: readonly string[]
} {
  const secondarySummaries: string[] = (input.compactedSummaries ?? [])
    .map(s => sanitizeSecrets(s.trim()).sanitizedText)
    .filter(Boolean)

  if (input.turns && input.turns.length > 0) {
    const filtered = input.turns
      .filter(t => t.endEventSeq > input.dreamedUpToSeq)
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

    return { primaryTurns: filtered, secondarySummaries }
  }

  const msgs = input.messages ?? []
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

  for (let i = 0; i < msgs.length; i += 1) {
    const msg = msgs[i]!
    const approxSeq = Math.max(1, Math.round(((i + 1) / Math.max(1, msgs.length)) * input.currentSeq))

    if (msg.role === 'user') {
      const kind = (msg.source as { kind?: string } | undefined)?.kind
      if (
        kind === 'apsis:memory-recall' ||
        kind === 'runtime-context' ||
        kind === 'compact-checkpoint' ||
        kind === 'tool-registry'
      ) {
        continue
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
  flushTurn(input.currentSeq)

  const incremental = turns.filter(t => t.endEventSeq > input.dreamedUpToSeq)
  return {
    primaryTurns: incremental,
    secondarySummaries,
  }
}

function estimatePromptTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 2.6))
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

function parseDreamOperations(rawText: string): DreamOperation[] {
  const obj = extractJsonObjectFromText(rawText)
  if (!obj || !Array.isArray(obj.operations)) return []

  const validTargets = new Set<AtomicItemCategory>([
    'shared_facts',
    'facts_and_prefs',
    'experiences',
    'observations',
    'passersby',
  ])

  const ops: DreamOperation[] = []
  for (const entry of obj.operations) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    const op = rec.op
    const rawTurns = Array.isArray(rec.turnNumbers)
      ? rec.turnNumbers
          .map(n => Number(n))
          .filter(n => Number.isInteger(n) && n >= 1)
      : []

    if (op === 'add_item') {
      const target = rec.target as AtomicItemCategory
      const text = typeof rec.text === 'string' ? rec.text.trim() : ''
      if (validTargets.has(target) && text.length >= 2 && rawTurns.length > 0) {
        ops.push({ op: 'add_item', target, text, turnNumbers: rawTurns })
      }
    } else if (op === 'supersede_item') {
      const oldItemId = typeof rec.oldItemId === 'string' ? rec.oldItemId.trim() : ''
      const newText = typeof rec.newText === 'string' ? rec.newText.trim() : undefined
      const target = validTargets.has(rec.target as AtomicItemCategory)
        ? (rec.target as AtomicItemCategory)
        : undefined
      if (oldItemId && rawTurns.length > 0) {
        ops.push({
          op: 'supersede_item',
          oldItemId,
          ...(newText ? { newText } : {}),
          ...(target ? { target } : {}),
          turnNumbers: rawTurns,
        })
      }
    } else if (op === 'increment_proof') {
      const itemId = typeof rec.itemId === 'string' ? rec.itemId.trim() : ''
      const promoteTo =
        rec.promoteTo === 'facts_and_prefs' || rec.promoteTo === 'experiences'
          ? rec.promoteTo
          : undefined
      if (itemId && rawTurns.length > 0) {
        ops.push({
          op: 'increment_proof',
          itemId,
          turnNumbers: rawTurns,
          ...(promoteTo ? { promoteTo } : {}),
        })
      }
    } else if (op === 'append_journal') {
      const paragraph = typeof rec.paragraph === 'string' ? rec.paragraph.trim() : ''
      const date = typeof rec.date === 'string' ? rec.date.trim() : undefined
      if (paragraph.length >= 4 && rawTurns.length > 0) {
        ops.push({
          op: 'append_journal',
          paragraph,
          turnNumbers: rawTurns,
          ...(date ? { date } : {}),
        })
      }
    } else if (op === 'propose_growth_card') {
      const title = typeof rec.title === 'string' ? rec.title.trim() : ''
      const summary = typeof rec.summary === 'string' ? rec.summary.trim() : ''
      if (title && summary && rawTurns.length > 0) {
        ops.push({
          op: 'propose_growth_card',
          title,
          summary,
          turnNumbers: rawTurns,
        })
      }
    }
  }

  return ops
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

function rebuildCoreDerivedMarkdown(
  existingCoreMarkdown: string,
  activeFacts: readonly AtomicMemoryItem[],
  activeExperiences: readonly AtomicMemoryItem[],
  suppressedKeys: ReadonlySet<string>,
): string {
  const parsed = parseDerivedPage(existingCoreMarkdown)

  // Preserve headings at top if empty, plus ALL `pinned`, `unclosed_pinned`, and `code_fence` blocks 100% verbatim!
  const preservedTopBlocks: DerivedPageBlock[] = []
  let hasTitleHeading = false

  for (const b of parsed.blocks) {
    if (b.kind === 'heading' && /^#\s+/u.test(b.raw.trim())) {
      if (!hasTitleHeading) {
        preservedTopBlocks.push(b)
        hasTitleHeading = true
      }
      continue
    }
    if (b.kind === 'pinned' || b.kind === 'unclosed_pinned' || b.kind === 'code_fence') {
      preservedTopBlocks.push(b)
    }
  }

  if (!hasTitleHeading) {
    preservedTopBlocks.unshift({
      kind: 'heading',
      raw: '# Core Memory Snapshot',
    })
  }

  const nextBlocks: DerivedPageBlock[] = [...preservedTopBlocks]

  // Rank active facts by proof descending, then newest `since` descending, capped cleanly so CORE.md stays <= 200 lines
  const topFacts = [...activeFacts]
    .sort((a, b) => (b.proof ?? 1) - (a.proof ?? 1) || b.since.localeCompare(a.since))
    .slice(0, 30)

  if (topFacts.length > 0) {
    const unsuppressedFacts = topFacts.filter(item => !suppressedKeys.has(item.id))
    if (unsuppressedFacts.length > 0) {
      nextBlocks.push({
        kind: 'heading',
        raw: '## Key Facts & Preferences',
      })
      for (const item of unsuppressedFacts) {
        nextBlocks.push({
          kind: 'derived',
          content: `- ${item.text}`,
          derivedFrom: [item.id],
          placement: 'inline',
        })
      }
    }
  }

  const topExp = [...activeExperiences]
    .sort((a, b) => b.since.localeCompare(a.since))
    .slice(0, 8)
    .filter(item => !suppressedKeys.has(item.id))

  if (topExp.length > 0) {
    nextBlocks.push({
      kind: 'heading',
      raw: '## Recent Milestones',
    })
    for (const item of topExp) {
      nextBlocks.push({
        kind: 'derived',
        content: `- ${item.text}`,
        derivedFrom: [item.id],
        placement: 'inline',
      })
    }
  }

  const rendered = serializeDerivedPage({
    blocks: nextBlocks,
    trailingNewline: true,
  })
  const lines = rendered.split('\n')
  if (lines.length <= 200) {
    return rendered
  }
  return `${lines.slice(0, 199).join('\n')}\n`
}

function rebuildSelfCognitionMarkdown(
  existingSelfMarkdown: string,
  selfItems: readonly AtomicMemoryItem[],
  synthesizedNarrative: string | null,
  suppressedKeys: ReadonlySet<string>,
): string {
  const parsed = parseDerivedPage(existingSelfMarkdown)
  const nextBlocks: DerivedPageBlock[] = []
  let hasHeading = false

  for (const b of parsed.blocks) {
    if (b.kind === 'heading' && /^#\s+/u.test(b.raw.trim())) {
      if (!hasHeading) {
        nextBlocks.push(b)
        hasHeading = true
      }
      continue
    }
    if (b.kind === 'pinned' || b.kind === 'unclosed_pinned' || b.kind === 'code_fence') {
      nextBlocks.push(b)
    }
  }

  if (!hasHeading) {
    nextBlocks.unshift({
      kind: 'heading',
      raw: '# Self Cognition',
    })
  }

  const eligibleSelfItems = selfItems.filter(i => !suppressedKeys.has(i.id))
  if (eligibleSelfItems.length > 0) {
    const combinedKey = eligibleSelfItems.map(i => i.id).join(',')
    if (synthesizedNarrative && !suppressedKeys.has(combinedKey)) {
      nextBlocks.push({
        kind: 'derived',
        content: sanitizeSecrets(synthesizedNarrative.trim()).sanitizedText,
        derivedFrom: eligibleSelfItems.map(i => i.id),
        placement: 'newline',
      })
    } else {
      for (const item of eligibleSelfItems) {
        nextBlocks.push({
          kind: 'derived',
          content: `- ${item.text}`,
          derivedFrom: [item.id],
          placement: 'inline',
        })
      }
    }
  }

  return serializeDerivedPage({
    blocks: nextBlocks,
    trailingNewline: true,
  })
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
  const tombstones = readAgentTombstones(options.cas, paths.forgottenFile)
  const suppressedKeys = loadSuppressedDerivedKeys(paths.suppressedDerivedFile)

  // Filter sessions that have new events past `dreamedUpToSeq`, capped at the most recent `K = 3`
  const candidateSessions = options.sessions
    .filter(s => s.currentSeq > (persistedState.sessions[s.sessionId]?.dreamedUpToSeq ?? 0))
    .slice(-maxSessions)

  if (candidateSessions.length === 0) {
    return {
      processedSessions: 0,
      addedCount: 0,
      supersededCount: 0,
      proofIncrementedCount: 0,
      promotedCount: 0,
      journalAppendedCount: 0,
      growthProposalsCount: 0,
      blockedByTombstoneCount: 0,
      skippedSecondaryOnlySessions: 0,
      stoppedByTokenBudget: false,
      consumedTokens: 0,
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

  interface SessionPlannedBatch {
    readonly session: DreamSessionInput
    readonly sessionDate: string
    readonly validTurnSet: ReadonlySet<number>
    readonly ops: readonly DreamOperation[]
  }

  const plannedBatches: SessionPlannedBatch[] = []
  const secondaryOnlyWatermarkAdvances: { sessionId: string; seq: number }[] = []
  let skippedSecondaryOnlySessions = 0
  let stoppedByTokenBudget = false
  let consumedTokens = 0

  for (let idx = 0; idx < candidateSessions.length; idx += 1) {
    options.signal?.throwIfAborted()
    const session = candidateSessions[idx]!
    const prevWatermark = persistedState.sessions[session.sessionId]?.dreamedUpToSeq ?? 0
    const extracted = extractAuthenticIncrementalTurns({
      messages: session.messages,
      turns: session.turns,
      compactedSummaries: session.compactedSummaries,
      dreamedUpToSeq: prevWatermark,
      currentSeq: session.currentSeq,
    })

    // Layer 3 Hard Gate: if a session only contains `<compacted-summary>` or recall blocks and ZERO primary turns,
    // advance watermark cleanly and NEVER call LLM or generate items from secondary summaries!
    if (extracted.primaryTurns.length === 0) {
      skippedSecondaryOnlySessions += 1
      secondaryOnlyWatermarkAdvances.push({
        sessionId: session.sessionId,
        seq: session.currentSeq,
      })
      continue
    }

    const sessionDate = session.sessionDate ?? todayDate
    const existingLines = workingActiveItems
      .slice(0, 80)
      .map(
        x =>
          `- [${x.item.id} · ${x.category} · since:${x.item.since} · proof:${String(x.item.proof ?? 1)}] ${x.item.text}`,
      )
      .join('\n')

    const turnsFormatted = extracted.primaryTurns
      .map(t => {
        const parts: string[] = []
        if (t.userText) parts.push(`[Turn #t${String(t.turnNumber)} · USER]: ${t.userText}`)
        if (t.assistantText) {
          parts.push(`[Turn #t${String(t.turnNumber)} · AGENT]: ${t.assistantText}`)
        }
        return parts.join('\n')
      })
      .join('\n\n')

    const secondaryBlock =
      extracted.secondarySummaries.length > 0
        ? `<secondary-compacted-context>\n${extracted.secondarySummaries.join('\n')}\n</secondary-compacted-context>\n\n`
        : ''

    const userPrompt = [
      `Session ID: ${session.sessionId}`,
      `Session Event Date: ${sessionDate}`,
      `Session Mode: ${session.isSoloSession ? 'solo_exploration' : 'conversation'}`,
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

    const estInputTokens = estimatePromptTokens(DREAMING_SYSTEM_PROMPT + userPrompt)
    if (consumedTokens > 0 && consumedTokens + estInputTokens > maxTokens) {
      // Stop cleanly at session boundary when token budget watergate is reached (`Spec §4.2.2`)
      stoppedByTokenBudget = true
      break
    }

    options.onProgress?.(idx, candidateSessions.length, `consolidating:${session.sessionId}`)

    const llmRes = await options.invokeLlm({
      category: 'memory:dreaming',
      role: 'organizer',
      system: DREAMING_SYSTEM_PROMPT,
      prompt: userPrompt,
      ...(options.signal ? { signal: options.signal } : {}),
    })

    consumedTokens += llmRes.totalTokens ?? estInputTokens + estimatePromptTokens(llmRes.text)
    const ops = parseDreamOperations(llmRes.text)
    const validTurnSet = new Set(extracted.primaryTurns.map(t => t.turnNumber))

    plannedBatches.push({
      session,
      sessionDate,
      validTurnSet,
      ops,
    })

    if (consumedTokens >= maxTokens && idx + 1 < candidateSessions.length) {
      stoppedByTokenBudget = true
      break
    }
  }

  // Optional `selfCognitionModel` first-person synthesis BEFORE `commitSync` (`Spec §5.1`: `follow_agent_primary`)
  const hasSelfItemAdditions = plannedBatches.some(b =>
    b.ops.some(
      op =>
        (op.op === 'add_item' && /^我/u.test(op.text.trim())) ||
        (op.op === 'supersede_item' && op.newText && /^我/u.test(op.newText.trim())),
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
        .filter(x => x.category === 'facts_and_prefs' && /^我/u.test(x.item.text.trim()))
        .map(x => `- ${x.item.text}`),
      ...plannedBatches.flatMap(b =>
        b.ops.flatMap(op => {
          if (op.op === 'add_item' && /^我/u.test(op.text.trim())) return [`- ${op.text}`]
          if (op.op === 'supersede_item' && op.newText && /^我/u.test(op.newText.trim())) {
            return [`- ${op.newText}`]
          }
          return []
        }),
      ),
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

    for (const batch of plannedBatches) {
      for (const op of batch.ops) {
        const srcAnchor = buildDeterministicSrcTag(
          batch.session.sessionId,
          Boolean(batch.session.isSoloSession),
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

          const newId = allocateUniqueId(`${srcAnchor}:${targetCat}:${cleanText}`)
          const bucket = docsByCategory.get(targetCat)!
          bucket.doc = appendAtomicItems(bucket.doc, [
            {
              id: newId,
              text: cleanText,
              src: [srcAnchor],
              proof: 1,
              since: batch.sessionDate,
            },
          ])
          bucket.dirty = true
          activeNormalizedTexts.add(normKey)
          addedCount += 1
          itemsMutated = true
        } else if (op.op === 'supersede_item') {
          const located = findItemAcrossCategories(op.oldItemId)
          if (!located) continue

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

          // Mark `oldItemId` invalidated in-place
          const oldBucket = docsByCategory.get(located.category)!
          oldBucket.doc = {
            ...oldBucket.doc,
            nodes: oldBucket.doc.nodes.map((node): AtomicDocNode => {
              if (node.kind === 'atomic' && node.item.id === op.oldItemId) {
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
          supersededCount += 1
          itemsMutated = true

          if (newCleanText) {
            const destCatRaw = op.target ?? located.category
            const destCat: AtomicItemCategory =
              destCatRaw === 'shared_facts' && !sharePublicFacts ? 'facts_and_prefs' : destCatRaw
            const normNew = normalizeTextForExactDedup(newCleanText)
            if (normNew && !activeNormalizedTexts.has(normNew)) {
              const newId = allocateUniqueId(`${srcAnchor}:sup:${op.oldItemId}:${newCleanText}`)
              const destBucket = docsByCategory.get(destCat)!
              destBucket.doc = appendAtomicItems(destBucket.doc, [
                {
                  id: newId,
                  text: newCleanText,
                  src: [srcAnchor],
                  proof: 1,
                  since: batch.sessionDate,
                  supersedes: op.oldItemId,
                },
              ])
              destBucket.dirty = true
              activeNormalizedTexts.add(normNew)
              addedCount += 1
            }
          }
        } else if (op.op === 'increment_proof') {
          const located = findItemAcrossCategories(op.itemId)
          if (!located) continue

          const mergedSrc = [...new Set([...located.item.src, srcAnchor])]
          // Hindsight distinct-source proof rule: proof equals distinct supporting `src` count (never shrinks below prior explicit proof)
          const nextProof = Math.max((located.item.proof ?? 1) + (mergedSrc.length > located.item.src.length ? 1 : 0), mergedSrc.length)
          if (nextProof === (located.item.proof ?? 1) && mergedSrc.length === located.item.src.length) {
            continue
          }

          const shouldPromote =
            located.category === 'observations' &&
            (nextProof >= 3 || (op.promoteTo !== undefined && nextProof >= 2))

          const srcBucket = docsByCategory.get(located.category)!
          if (shouldPromote) {
            const destCat = op.promoteTo ?? 'facts_and_prefs'
            // Remove from `observations.md` and promote into `facts_and_prefs.md` / `experiences.md` preserving immutable `id`!
            srcBucket.doc = {
              ...srcBucket.doc,
              nodes: srcBucket.doc.nodes.filter(
                n => !(n.kind === 'atomic' && n.item.id === located.item.id),
              ),
            }
            srcBucket.dirty = true

            const destBucket = docsByCategory.get(destCat)!
            destBucket.doc = appendAtomicItems(destBucket.doc, [
              {
                ...located.item,
                src: mergedSrc,
                proof: nextProof,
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
          const nextJournal = appendJournalParagraph(parseJournalDocument(curJournal.content), {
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
          const cleanTitle = sanitizeSecrets(op.title.replace(/\r?\n/g, ' ').trim()).sanitizedText
          const cleanSummary = sanitizeSecrets(op.summary.trim()).sanitizedText
          if (!cleanTitle || !cleanSummary) continue

          const propId = `gp_${generateDeterministicItemId(`${srcAnchor}:${cleanTitle}`).slice(2, 10)}`
          const curProps = options.cas.read(paths.growthProposalsFile)
          if (!curProps.content.includes(`\`${propId}\``)) {
            const block = [
              '',
              `## [pending] \`${propId}\` · ${cleanTitle}`,
              `<!-- proposal direction:agent_to_user created_at:${new Date().toISOString()} src:${srcAnchor} -->`,
              cleanSummary,
              '',
            ].join('\n')
            options.cas.write(
              paths.growthProposalsFile,
              `${curProps.content.trimEnd()}\n${block}`,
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

    // Regenerate derived synthesis pages (`CORE.md` & `cognition/self.md`) AND synchronously update `.snapshots/baseline/`
    // inside the exact same commit so the file watcher never mistakes system writes for manual edits (`Clair 2B Convention #1`)!
    if (itemsMutated) {
      const activeFacts = extractAtomicItems(docsByCategory.get('facts_and_prefs')!.doc, {
        includeInvalidated: false,
      })
      const activeExp = extractAtomicItems(docsByCategory.get('experiences')!.doc, {
        includeInvalidated: false,
      })

      const writeDerivedWithBaselineSafe = (absPagePath: string, buildNext: (curContent: string) => string): void => {
        const curPage = options.cas.read(absPagePath)
        const rel = toPosixRelPath(paths.agentDir, absPagePath)
        const baselinePath = join(paths.baselineDir, rel)
        const curBaseline = options.cas.read(baselinePath)

        // If user edited the derived page concurrently while Dreaming LLM was running (page != baseline),
        // skip overwriting their unsaved manual edit — quiet maintenance will pin it first!
        if (
          curPage.exists &&
          curBaseline.exists &&
          curPage.sha256 !== curBaseline.sha256
        ) {
          return
        }

        const nextContent = buildNext(curPage.content)
        options.cas.write(absPagePath, nextContent, curPage.exists ? curPage.sha256 : null)
        options.cas.write(baselinePath, nextContent)
      }

      writeDerivedWithBaselineSafe(paths.coreFile, curContent =>
        rebuildCoreDerivedMarkdown(curContent, activeFacts, activeExp, suppressedKeys),
      )

      const selfFacts = activeFacts.filter(i => /^我/u.test(i.text.trim()))
      if (selfFacts.length > 0) {
        writeDerivedWithBaselineSafe(paths.selfCognitionFile, curContent =>
          rebuildSelfCognitionMarkdown(
            curContent,
            selfFacts,
            synthesizedSelfNarrative,
            suppressedKeys,
          ),
        )
      }
    }

    // Persist updated `dreamedUpToSeq` session watermarks
    const now = Date.now()
    const nextSessions = { ...persistedState.sessions }
    for (const s of secondaryOnlyWatermarkAdvances) {
      nextSessions[s.sessionId] = {
        dreamedUpToSeq: Math.max(nextSessions[s.sessionId]?.dreamedUpToSeq ?? 0, s.seq),
        lastDreamedAt: now,
      }
    }
    for (const batch of plannedBatches) {
      nextSessions[batch.session.sessionId] = {
        dreamedUpToSeq: Math.max(
          nextSessions[batch.session.sessionId]?.dreamedUpToSeq ?? 0,
          batch.session.currentSeq,
        ),
        lastDreamedAt: now,
      }
    }

    writeJsonAtomicSync(paths.dreamingStateFile, {
      sessions: nextSessions,
      lastRunAt: now,
    } satisfies PersistedDreamingState)

    return {
      processedSessions: plannedBatches.length,
      addedCount,
      supersededCount,
      proofIncrementedCount,
      promotedCount,
      journalAppendedCount,
      growthProposalsCount,
      blockedByTombstoneCount,
      skippedSecondaryOnlySessions,
      stoppedByTokenBudget,
      consumedTokens,
    }
  })
}
