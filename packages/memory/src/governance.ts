import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { writeJsonAtomicSync } from '@apsis-ai/core-infra'
import { createDeveloperMessage, createUserMessage, type ContentBlock, type Message } from '@deepseek-ai/dsh-llm'
import {
  SessionSeq,
  isReplacementSurfaceEvent,
  type Session,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { CasFileStore } from './cas-fs.js'
import {
  parseGrowthProposalRecords,
  serializeGrowthProposalRecords,
} from './growth-cards.js'
import { parseHandoffDocument, serializeHandoffDocument } from './handoff.js'
import { journalEntries } from './journal.js'
import {
  assertSafeAgentSlug,
  resolveAllowedMemoryPath,
  toPosixRelPath,
  type AgentMemoryPaths,
  type MemoryStorageTopology,
} from './layout.js'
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
  reconcileDerivedPageManualEdit,
  serializeDerivedPage,
  type DerivedPageBlock,
} from './parser/derived-page.js'
import {
  parseJournalDocument,
  serializeJournalDocument,
  stripJournalParagraphsBySession,
  type JournalDocument,
} from './parser/journal-doc.js'
import { sanitizeSecrets } from './sanitizer.js'
import {
  buildDesensitizedFingerprint,
  readAgentTombstones,
  serializeForgottenJsonl,
  type ForgottenTombstoneEntry,
} from './tombstone.js'
import type {
  ApsisMemoryRecallMessageSource,
  ArchiveExpiredItemsResult,
  AtomicItemCategory,
  AtomicMemoryItem,
  ForgetItemResult,
  LinearTurnReplacementResult,
} from './types.js'

const PERSON_SLUG_SAFE_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/

export function sanitizePersonSlug(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const ascii = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  if (ascii && /[a-z0-9]/.test(ascii)) {
    const normalized = /^[a-z0-9]/.test(ascii) ? ascii : `p_${ascii}`
    if (PERSON_SLUG_SAFE_RE.test(normalized)) return normalized
  }
  // Deterministic ASCII-safe slug (`p_<8hex>`) for pure CJK / Unicode person names (e.g. "小林" -> `p_...`)
  const hashSlug = `p_${generateDeterministicItemId(`person:${trimmed.toLowerCase()}`).slice(2, 10)}`
  return PERSON_SLUG_SAFE_RE.test(hashSlug) ? hashSlug : null
}

export function loadSuppressedDerivedKeySet(suppressedFilePath: string): Set<string> {
  if (!existsSync(suppressedFilePath)) return new Set()
  try {
    const parsed = JSON.parse(readFileSync(suppressedFilePath, 'utf8')) as unknown
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((x): x is string => typeof x === 'string'))
    }
  } catch {
    // Ignore malformed file
  }
  return new Set()
}

export function saveSuppressedDerivedKeysSync(
  suppressedFilePath: string,
  keys: readonly string[],
): void {
  if (keys.length === 0) return
  const existing = loadSuppressedDerivedKeySet(suppressedFilePath)
  let added = false
  for (const k of keys) {
    if (!existing.has(k)) {
      existing.add(k)
      added = true
    }
  }
  if (!added && existsSync(suppressedFilePath)) return
  writeJsonAtomicSync(suppressedFilePath, [...existing].sort())
}

function preserveTopAndPinnedBlocks(
  existingMarkdown: string,
  defaultH1: string,
): DerivedPageBlock[] {
  const parsed = parseDerivedPage(existingMarkdown)
  const kept: DerivedPageBlock[] = []
  let hasH1 = false

  for (const b of parsed.blocks) {
    if (b.kind === 'heading' && /^#\s+/u.test(b.raw.trim())) {
      if (!hasH1) {
        kept.push(b)
        hasH1 = true
      }
      continue
    }
    if (b.kind === 'pinned' || b.kind === 'unclosed_pinned' || b.kind === 'code_fence') {
      kept.push(b)
    }
  }

  if (!hasH1) {
    kept.unshift({
      kind: 'heading',
      raw: defaultH1,
    })
  }
  return kept
}

export function renderCoreDerivedMarkdown(
  existingCoreMarkdown: string,
  activeFacts: readonly AtomicMemoryItem[],
  activeExperiences: readonly AtomicMemoryItem[],
  suppressedKeys: ReadonlySet<string>,
): string {
  const nextBlocks = preserveTopAndPinnedBlocks(existingCoreMarkdown, '# Core Memory Snapshot')

  const isPinnedAtomic = (item: AtomicMemoryItem): boolean =>
    item.extraMeta?.pinned === 'true' || item.extraMeta?.pinned === '1'

  // Filter suppressed keys BEFORE slicing so suppressed items never consume top-30 / top-8 slots (`CR-P2-14`)!
  const topFacts = [...activeFacts]
    .filter(item => item.extraMeta?.tier !== '1' && !suppressedKeys.has(item.id))
    .sort(
      (a, b) =>
        Number(isPinnedAtomic(b)) - Number(isPinnedAtomic(a)) ||
        (b.proof ?? 1) - (a.proof ?? 1) ||
        b.since.localeCompare(a.since),
    )
    .slice(0, 30)

  if (topFacts.length > 0) {
    nextBlocks.push({
      kind: 'heading',
      raw: '## Key Facts & Preferences',
    })
    for (const item of topFacts) {
      nextBlocks.push({
        kind: 'derived',
        content: `- ${item.text}`,
        derivedFrom: [item.id],
        placement: 'inline',
      })
    }
  }

  const topExp = [...activeExperiences]
    .filter(item => !suppressedKeys.has(item.id))
    .sort(
      (a, b) =>
        Number(isPinnedAtomic(b)) - Number(isPinnedAtomic(a)) ||
        b.since.localeCompare(a.since),
    )
    .slice(0, 8)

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

  // Block-safe 200-line cap (`CR-P2-14`): trim ONLY auto-derived blocks from the tail,
  // NEVER slicing a `<!-- pinned ... -->` or code-fence block in half!
  const trimBlocksToLineCap = (blocks: DerivedPageBlock[], maxLines: number): DerivedPageBlock[] => {
    const working = [...blocks]
    while (working.length > 1) {
      const candidateText = serializeDerivedPage({ blocks: working, trailingNewline: true })
      if (candidateText.split('\n').length <= maxLines) {
        return working
      }
      let lastDerivedIdx = -1
      for (let i = working.length - 1; i >= 0; i -= 1) {
        if (working[i]?.kind === 'derived') {
          lastDerivedIdx = i
          break
        }
      }
      if (lastDerivedIdx === -1) {
        // Remaining content is exclusively H1 + user `pinned` blocks -> keep user text intact without corrupting markers!
        break
      }
      working.splice(lastDerivedIdx, 1)
      // Drop orphaned H2 section header if all derived bullets under it were trimmed
      for (let i = working.length - 1; i >= 1; i -= 1) {
        const cur = working[i]
        const next = working[i + 1]
        if (
          cur?.kind === 'heading' &&
          /^##\s+/u.test(cur.raw.trim()) &&
          (!next || (next.kind === 'heading' && /^##\s+/u.test(next.raw.trim())))
        ) {
          working.splice(i, 1)
        }
      }
    }
    return working
  }

  return serializeDerivedPage({
    blocks: trimBlocksToLineCap(nextBlocks, 200),
    trailingNewline: true,
  })
}

export function renderSelfCognitionDerivedMarkdown(
  existingSelfMarkdown: string,
  selfItems: readonly AtomicMemoryItem[],
  synthesizedNarrative: string | null,
  suppressedKeys: ReadonlySet<string>,
): string {
  const nextBlocks = preserveTopAndPinnedBlocks(existingSelfMarkdown, '# Self Cognition')
  const eligible = selfItems.filter(i => !suppressedKeys.has(i.id))

  if (eligible.length > 0) {
    const combinedKey = eligible.map(i => i.id).join(',')
    if (synthesizedNarrative && !suppressedKeys.has(combinedKey)) {
      nextBlocks.push({
        kind: 'derived',
        content: sanitizeSecrets(synthesizedNarrative.trim()).sanitizedText,
        derivedFrom: eligible.map(i => i.id),
        placement: 'newline',
      })
    } else {
      for (const item of eligible) {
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

export function renderWorldviewDerivedMarkdown(
  existingWorldviewMarkdown: string,
  worldviewItems: readonly AtomicMemoryItem[],
  suppressedKeys: ReadonlySet<string>,
): string {
  const nextBlocks = preserveTopAndPinnedBlocks(existingWorldviewMarkdown, '# Worldview & Craft')
  const eligible = worldviewItems.filter(i => !suppressedKeys.has(i.id))

  for (const item of eligible) {
    nextBlocks.push({
      kind: 'derived',
      content: `- ${item.text}`,
      derivedFrom: [item.id],
      placement: 'inline',
    })
  }

  return serializeDerivedPage({
    blocks: nextBlocks,
    trailingNewline: true,
  })
}

export function renderRelationCardDerivedMarkdown(
  existingCardMarkdown: string,
  personDisplayName: string,
  relationItems: readonly AtomicMemoryItem[],
  suppressedKeys: ReadonlySet<string>,
): { markdown: string; hasNonHeadingContent: boolean } {
  const nextBlocks = preserveTopAndPinnedBlocks(
    existingCardMarkdown,
    `# ${personDisplayName}`,
  )
  const eligible = relationItems.filter(i => !suppressedKeys.has(i.id))

  for (const item of eligible) {
    nextBlocks.push({
      kind: 'derived',
      content: `- ${item.text}`,
      derivedFrom: [item.id],
      placement: 'inline',
    })
  }

  const hasNonHeadingContent = nextBlocks.some(b => b.kind !== 'heading')
  return {
    markdown: serializeDerivedPage({
      blocks: nextBlocks,
      trailingNewline: true,
    }),
    hasNonHeadingContent,
  }
}

/**
 * Deterministically regenerate all derived synthesis pages (`CORE.md`, `cognition/self.md`,
 * `cognition/worldview.md`, and `cognition/relations/*.md`) from remaining active atomic items,
 * ALWAYS synchronously updating `.snapshots/baseline/<relPath>` in the exact same step (`Step 2B Convention #1`)!
 */
export type DerivedPageScope = 'core' | 'self' | 'worldview' | 'relations'

export function regenerateAgentDerivedPagesSync(options: {
  readonly paths: AgentMemoryPaths
  readonly cas: CasFileStore
  readonly todayDate: string
  readonly activeFacts?: readonly AtomicMemoryItem[]
  readonly activeExperiences?: readonly AtomicMemoryItem[]
  readonly synthesizedSelfNarrative?: string | null
  readonly pages?: readonly DerivedPageScope[]
}): string[] {
  const { paths, cas, todayDate } = options
  const targetPages = new Set<DerivedPageScope>(
    options.pages ?? ['core', 'self', 'worldview', 'relations'],
  )
  if (targetPages.size === 0) {
    return []
  }
  const suppressedKeys = loadSuppressedDerivedKeySet(paths.suppressedDerivedFile)

  const activeFacts =
    options.activeFacts ??
    extractAtomicItems(parseAtomicDocument(cas.read(paths.itemFiles.facts_and_prefs).content), {
      includeInvalidated: false,
    })
  const activeExp =
    options.activeExperiences ??
    extractAtomicItems(parseAtomicDocument(cas.read(paths.itemFiles.experiences).content), {
      includeInvalidated: false,
    })

  const refreshedRelPaths: string[] = []

  const protectConcurrentManualEdits = (
    absPagePath: string,
  ): {
    baseContent: string
    expectedSha: string | null
    curPage: ReturnType<CasFileStore['read']>
    curBaseline: ReturnType<CasFileStore['read']>
  } => {
    const rel = toPosixRelPath(paths.agentDir, absPagePath)
    const baselinePath = join(paths.baselineDir, rel)
    const curPage = cas.read(absPagePath)
    const curBaseline = cas.read(baselinePath)

    let baseContent = curPage.content
    let expectedSha = curPage.exists ? curPage.sha256 : null

    // If user edited the derived page concurrently before quiet-window flush ran, auto-pin their edit AND record
    // any deleted derived keys (`CR-P2-13`) so zero manual edits/deletions are overwritten!
    if (curPage.exists && curBaseline.exists && curPage.sha256 !== curBaseline.sha256) {
      const diff = reconcileDerivedPageManualEdit(curBaseline.content, curPage.content, todayDate)
      if (diff.deletedDerivedKeys.length > 0) {
        saveSuppressedDerivedKeysSync(paths.suppressedDerivedFile, diff.deletedDerivedKeys)
        for (const key of diff.deletedDerivedKeys) {
          suppressedKeys.add(key)
        }
      }
      if (diff.promotedCount > 0 || diff.updatedPinnedCount > 0) {
        baseContent = serializeDerivedPage(diff.protectedDocument)
        expectedSha = cas.write(absPagePath, baseContent, expectedSha)
      }
      if (diff.extractedManualItems.length > 0) {
        const curFacts = cas.read(paths.itemFiles.facts_and_prefs)
        const nextFactsDoc = appendAtomicItems(
          parseAtomicDocument(curFacts.content),
          diff.extractedManualItems,
        )
        cas.write(
          paths.itemFiles.facts_and_prefs,
          serializeAtomicDocument(nextFactsDoc),
          curFacts.exists ? curFacts.sha256 : null,
        )
      }
    }

    return { baseContent, expectedSha, curPage, curBaseline }
  }

  const writeDerivedPageWithBaseline = (
    absPagePath: string,
    renderFn: (protectedCurrentContent: string) => string,
  ): void => {
    const rel = toPosixRelPath(paths.agentDir, absPagePath)
    const baselinePath = join(paths.baselineDir, rel)
    const { baseContent, expectedSha, curPage, curBaseline } =
      protectConcurrentManualEdits(absPagePath)

    const nextContent = renderFn(baseContent)
    if (!curPage.exists || nextContent !== baseContent) {
      cas.write(absPagePath, nextContent, expectedSha)
      cas.write(baselinePath, nextContent)
      refreshedRelPaths.push(rel)
    } else if (!curBaseline.exists || curBaseline.content !== nextContent) {
      cas.write(baselinePath, nextContent)
    }
  }

  // 1. `CORE.md`
  if (targetPages.has('core')) {
    writeDerivedPageWithBaseline(paths.coreFile, cur =>
      renderCoreDerivedMarkdown(cur, activeFacts, activeExp, suppressedKeys),
    )
  }

  // 2. `cognition/self.md`
  if (targetPages.has('self')) {
    const selfItems = activeFacts.filter(
      i =>
        /^(?:我|I(?:\s|['’](?:m|ve|d|ll)\b)|My\b)/iu.test(i.text.trim()) ||
        i.extraMeta?.topic === 'self',
    )
    writeDerivedPageWithBaseline(paths.selfCognitionFile, cur =>
      renderSelfCognitionDerivedMarkdown(
        cur,
        selfItems,
        options.synthesizedSelfNarrative ?? null,
        suppressedKeys,
      ),
    )
  }

  // 3. `cognition/worldview.md`
  if (targetPages.has('worldview')) {
    const worldviewItems = [...activeFacts, ...activeExp].filter(
      i => i.extraMeta?.topic === 'worldview',
    )
    if (worldviewItems.length > 0 || existsSync(paths.worldviewFile)) {
      writeDerivedPageWithBaseline(paths.worldviewFile, cur =>
        renderWorldviewDerivedMarkdown(cur, worldviewItems, suppressedKeys),
      )
    }
  }

  // 4. `cognition/relations/<personSlug>.md` (Tier 1 & Tier 0 impression cards)
  if (targetPages.has('relations')) {
    const itemsByPerson = new Map<string, { displayName: string; items: AtomicMemoryItem[] }>()
    for (const item of [...activeFacts, ...activeExp]) {
      const rawPerson = item.extraMeta?.person
      if (!rawPerson) continue
      const slug = sanitizePersonSlug(rawPerson)
      if (!slug) continue
      const display = item.extraMeta?.person_name
        ? decodeURIComponent(item.extraMeta.person_name)
        : rawPerson
      let group = itemsByPerson.get(slug)
      if (!group) {
        group = { displayName: display, items: [] }
        itemsByPerson.set(slug, group)
      }
      group.items.push(item)
    }

    const existingRelationSlugs = new Set<string>()
    if (existsSync(paths.relationsDir)) {
      for (const entry of readdirSync(paths.relationsDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.md')) {
          existingRelationSlugs.add(entry.name.slice(0, -3))
        }
      }
    }

    const allSlugs = new Set<string>([...itemsByPerson.keys(), ...existingRelationSlugs])
    for (const slug of allSlugs) {
      const cardPath = join(paths.relationsDir, `${slug}.md`)
      const rel = toPosixRelPath(paths.agentDir, cardPath)
      const baselinePath = join(paths.baselineDir, rel)
      const group = itemsByPerson.get(slug)

      if (!group || group.items.length === 0) {
        if (!existsSync(cardPath)) continue
        // Protect concurrent unflushed manual edits BEFORE deciding whether the card is empty (`C-P1-12`)!
        const { baseContent, expectedSha, curPage, curBaseline } =
          protectConcurrentManualEdits(cardPath)
        const rendered = renderRelationCardDerivedMarkdown(baseContent, slug, [], suppressedKeys)
        if (!rendered.hasNonHeadingContent) {
          // All supporting atomic items were deleted and no user `pinned` blocks exist -> remove empty card & baseline!
          rmSync(cardPath, { force: true })
          cas.forgetHash(cardPath)
          rmSync(baselinePath, { force: true })
          cas.forgetHash(baselinePath)
          refreshedRelPaths.push(rel)
        } else {
          const nextContent = rendered.markdown
          if (!curPage.exists || nextContent !== baseContent) {
            cas.write(cardPath, nextContent, expectedSha)
            cas.write(baselinePath, nextContent)
            refreshedRelPaths.push(rel)
          } else if (!curBaseline.exists || curBaseline.content !== nextContent) {
            cas.write(baselinePath, nextContent)
          }
        }
        continue
      }

      writeDerivedPageWithBaseline(cardPath, cur =>
        renderRelationCardDerivedMarkdown(cur, group.displayName, group.items, suppressedKeys)
          .markdown,
      )
    }
  }

  return refreshedRelPaths
}

// --- 1. Multi-Branch Fork & Lineage Detection (`Spec §5.3` + Option ② Child-Only Lock) ---

export function isSeededForkSession(
  session: Session,
  events: readonly SessionEvent[],
): boolean {
  if (session.header?.origin === 'subagent') return false
  if (session.header?.isSeeded === true) return true
  const inheritedCount = Number(
    (session as unknown as { inheritedEventCount?: number }).inheritedEventCount ?? 0,
  )
  if (inheritedCount > 0) return true

  for (const ev of events) {
    if (
      ev.type === 'session/end-seed' &&
      ev.data &&
      typeof ev.data === 'object' &&
      (ev.data as { inherited?: unknown }).inherited === true
    ) {
      return true
    }
  }
  return false
}

/**
 * Extract the immutable `MessageId` of the session's first authentic human `user/message`.
 * Because DSH `buildForkSeed` copies exact frozen prefix events into forked child sessions,
 * any child forked from Session A shares the exact same root user `MessageId`!
 */
export function extractRootUserMessageId(events: readonly SessionEvent[]): string | null {
  for (const ev of events) {
    if (
      ev.type === 'user/message' &&
      ev.data &&
      typeof ev.data === 'object' &&
      (ev.data as { source?: { kind?: string } }).source?.kind === 'user' &&
      typeof (ev.data as { id?: unknown }).id === 'string'
    ) {
      return (ev.data as { id: string }).id
    }
  }
  return null
}

// --- 2. Linear `ReplacementSurfaceEvent` Turn Mapping & Deterministic Invalidation (`Spec §5.3`) ---

export function isUserConversationReplacementEvent(event: SessionEvent): boolean {
  if (!isReplacementSurfaceEvent(event)) return false
  // Ignore system-prompt node-0 normalization, developer tool updates, and single tool-result rewrites
  if (
    event.type === 'system/message' ||
    event.type === 'developer/message' ||
    event.type === 'tool/result'
  ) {
    return false
  }
  if (event.type === 'user/message') {
    const srcKind = (event.data as { source?: { kind?: string } } | undefined)?.source?.kind
    // Compaction checkpoints & stateless trigger anchors shadow historical surface ranges —
    // NEVER treat them as user undo/regenerate replacements!
    if (
      srcKind === 'compact-checkpoint' ||
      srcKind === 'apsis:memory-recall' ||
      srcKind === 'runtime-context' ||
      srcKind === 'tool-registry' ||
      srcKind === 'apsis:trigger-stateless-anchor'
    ) {
      return false
    }
  }
  return true
}

export function extractReplacedTurnsFromLog(
  events: readonly SessionEvent[],
  replacementEvent: SessionEvent,
): { replacedTurnNumbers: number[]; startSeq: number } | null {
  if (!isUserConversationReplacementEvent(replacementEvent)) return null
  const op = replacementEvent.surfaceOp
  if (!op || op === 'append') return null

  const startSeq = Number(op.startSeq)
  const endSeq = Number(op.endSeq)
  if (!Number.isFinite(startSeq) || !Number.isFinite(endSeq)) return null

  const shadowedSet = new Set<number>()
  const cited = (replacementEvent as { sourceEventSeqs?: readonly number[] }).sourceEventSeqs
  if (Array.isArray(cited)) {
    for (const s of cited) shadowedSet.add(Number(s))
  }

  let currentTurn = 0
  let openTurn: number | null = null
  let sawExplicitTurnStart = false
  let pendingAssistantInInferredTurn = false
  const replacedTurns = new Set<number>()
  const fallbackReplacedTurns = new Set<number>()

  for (const ev of events) {
    const seq = Number(ev.seq)
    if (seq >= Number(replacementEvent.seq)) break

    if (ev.type === 'turn/start') {
      sawExplicitTurnStart = true
      const explicitTurn = Number((ev.data as { turn?: unknown } | undefined)?.turn ?? 0)
      currentTurn = explicitTurn >= 1 ? explicitTurn : currentTurn + 1
      openTurn = currentTurn
    } else if (ev.type === 'turn/end') {
      const explicitTurn = Number((ev.data as { turn?: unknown } | undefined)?.turn ?? 0)
      const endTurn = explicitTurn >= 1 ? explicitTurn : (openTurn ?? currentTurn)
      const inReplacedRange = (seq >= startSeq && seq <= endSeq) || shadowedSet.has(seq)
      if (inReplacedRange && endTurn >= 1) {
        replacedTurns.add(endTurn)
      }
      openTurn = null
      continue
    } else if (!sawExplicitTurnStart) {
      if (ev.type === 'user/message') {
        const kind = (ev.data as { source?: { kind?: string } } | undefined)?.source?.kind
        if (kind === 'user' || kind === 'retry') {
          if (currentTurn === 0 || pendingAssistantInInferredTurn) {
            currentTurn += 1
            pendingAssistantInInferredTurn = false
          }
        }
      } else if (ev.type === 'assistant/message') {
        if (currentTurn === 0) currentTurn = 1
        pendingAssistantInInferredTurn = true
      }
    }

    const inReplacedRange = (seq >= startSeq && seq <= endSeq) || shadowedSet.has(seq)
    if (inReplacedRange) {
      if (ev.type === 'assistant/message') {
        const explicitMsgTurn = Number((ev.data as { turn?: unknown } | undefined)?.turn ?? 0)
        if (Number.isInteger(explicitMsgTurn) && explicitMsgTurn >= 1) {
          replacedTurns.add(explicitMsgTurn)
          continue
        }
      }
      if (sawExplicitTurnStart) {
        if (openTurn !== null && openTurn >= 1) {
          replacedTurns.add(openTurn)
        } else if (currentTurn >= 1) {
          fallbackReplacedTurns.add(currentTurn)
        }
      } else if (currentTurn >= 1) {
        replacedTurns.add(currentTurn)
      }
    }
  }

  const finalTurns = replacedTurns.size > 0 ? replacedTurns : fallbackReplacedTurns
  return {
    replacedTurnNumbers: [...finalTurns].sort((a, b) => a - b),
    startSeq,
  }
}

function parseSessionAnchor(
  anchor: string,
): { readonly sessionId: string; readonly turnStart?: number; readonly turnEnd?: number } | null {
  const m = /^s_([^#]+)(?:#t(\d+)(?:-(\d+))?)?$/u.exec(anchor.trim())
  if (!m?.[1]) return null
  if (!m[2]) {
    return { sessionId: m[1] }
  }
  const s = Number(m[2])
  const e = m[3] ? Number(m[3]) : s
  return {
    sessionId: m[1],
    turnStart: Math.min(s, e),
    turnEnd: Math.max(s, e),
  }
}

function anchorOverlapsReplacedTurns(
  anchor: string,
  targetSessionId: string,
  replacedTurnSet: ReadonlySet<number>,
): boolean {
  const parsed = parseSessionAnchor(anchor)
  if (!parsed || parsed.sessionId !== targetSessionId) return false
  if (parsed.turnStart === undefined || parsed.turnEnd === undefined) {
    return false
  }
  for (let t = parsed.turnStart; t <= parsed.turnEnd; t += 1) {
    if (replacedTurnSet.has(t)) return true
  }
  return false
}

const QUICK_NOTE_ID_COMMENT_RE = /<!--\s*id:([^\s>]+)\s*-->/u

/**
 * Remove quick-note lines in `inbox/quick_notes.md` whose embedded `<!-- id:... -->` matches
 * any forgotten or session-deleted `itemId` (`M03`). Legacy lines lacking an explicit ID tag
 * are preserved untouched so identical text from unrelated notes is never deleted by mistake.
 */
export function pruneQuickNotesByItemIdsSync(
  quickNotesFile: string,
  itemIds: ReadonlySet<string>,
  cas: CasFileStore,
): number {
  if (itemIds.size === 0 || !existsSync(quickNotesFile)) return 0
  const cur = cas.read(quickNotesFile)
  if (!cur.exists) return 0

  const lines = cur.content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n')
  const kept: string[] = []
  let removedCount = 0

  for (const line of lines) {
    const match = QUICK_NOTE_ID_COMMENT_RE.exec(line)
    if (match?.[1] && itemIds.has(match[1])) {
      removedCount += 1
      continue
    }
    kept.push(line)
  }

  if (removedCount === 0) return 0
  const nextContent = `${kept.join('\n').replace(/\n+$/u, '')}\n`
  cas.write(quickNotesFile, nextContent, cur.sha256)
  return removedCount
}

/** Retire the old IDs only after CAS succeeds, including paragraphs whose mixed source changed. */
function commitPrunedJournal(
  options: {
    readonly agentId: string
    readonly cas: CasFileStore
    readonly onJournalRemoved?: (entryId: string) => void
  },
  path: string, date: string, sha256: string | null, before: JournalDocument, after: JournalDocument,
): boolean {
  if (!sha256) return false
  const empty = !after.blocks.some(b => b.kind === 'paragraph')
  if (empty) options.cas.remove(path, sha256)
  else options.cas.write(path, serializeJournalDocument(after), sha256)
  if (options.onJournalRemoved) {
    const kept = new Set(journalEntries(options.agentId, date, after, '').map(e => e.entryId))
    for (const { entryId } of journalEntries(options.agentId, date, before, sha256)) {
      if (!kept.has(entryId)) options.onJournalRemoved(entryId)
    }
  }
  return empty
}

export function executeLinearTurnReplacementSync(options: {
  readonly agentId: string
  readonly onJournalRemoved?: (entryId: string) => void
  readonly sessionId: string
  readonly replacedTurnNumbers: readonly number[]
  readonly rewindDreamSeqTo?: number
  readonly topology: MemoryStorageTopology
  readonly cas: CasFileStore
  readonly sharePublicFacts: boolean
  readonly todayDate: string
}): LinearTurnReplacementResult {
  const cleanSessionId = options.sessionId.replace(/^s_/, '')
  const replacedSet = new Set(options.replacedTurnNumbers.filter(n => Number.isInteger(n) && n >= 1))
  const paths = options.topology.ensureAgentScaffold(options.agentId)

  const invalidatedItemIds: string[] = []
  const prunedMultiSourceItemIds: string[] = []
  let strippedJournalParagraphs = 0
  let itemsMutated = false
  let sharedFactsMutated = false
  const sharedFactsAbs = resolve(options.topology.sharedFactsFile)

  if (replacedSet.size > 0) {
    // Decouple source-based turn-replacement cleanup from the `sharePublicFacts` read toggle (`M04`/`M06`):
    // always invalidate/prune `shared/facts.md` items sourced from withdrawn turns so re-enabling
    // shared facts later can never resurrect retracted statements.
    const targetFiles = [
      options.topology.sharedFactsFile,
      paths.itemFiles.facts_and_prefs,
      paths.itemFiles.experiences,
      paths.itemFiles.observations,
      paths.itemFiles.passersby,
    ]

    for (const filePath of targetFiles) {
      if (!existsSync(filePath)) continue
      const curRead = options.cas.read(filePath)
      const doc = parseAtomicDocument(curRead.content)
      let fileDirty = false

      const nextNodes: AtomicDocNode[] = doc.nodes.map(node => {
        if (node.kind !== 'atomic' || node.item.invalidAt) return node

        const remainingSrc = node.item.src.filter(
          a => !anchorOverlapsReplacedTurns(a, cleanSessionId, replacedSet),
        )
        if (remainingSrc.length === node.item.src.length) {
          return node
        }

        fileDirty = true
        itemsMutated = true

        if (remainingSrc.length === 0) {
          invalidatedItemIds.push(node.item.id)
          return {
            kind: 'atomic',
            item: {
              ...node.item,
              invalidAt: options.todayDate,
            },
            explicitProof: node.explicitProof,
          }
        }

        prunedMultiSourceItemIds.push(node.item.id)
        const nextProof = Math.max(1, remainingSrc.length)
        return {
          kind: 'atomic',
          item: {
            ...node.item,
            src: remainingSrc,
            proof: nextProof,
          },
          explicitProof: nextProof > 1,
        }
      })

      if (fileDirty) {
        if (resolve(filePath) === sharedFactsAbs) {
          sharedFactsMutated = true
        }
        options.cas.write(
          filePath,
          serializeAtomicDocument({ nodes: nextNodes, trailingNewline: true }),
          curRead.sha256,
        )
      }
    }

    // Strip journal paragraphs whose `src` exclusively cites the replaced turns
    if (existsSync(paths.journalDir)) {
      resolveAllowedMemoryPath(options.topology.memoryRootDir, paths.agentDir, paths.journalDir)
      for (const entry of readdirSync(paths.journalDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue
        const jPath = join(paths.journalDir, entry.name)
        const curJ = options.cas.read(jPath)
        const jDoc = parseJournalDocument(curJ.content)
        let jDirty = false
        const nextBlocks = []

        for (const block of jDoc.blocks) {
          if (block.kind !== 'paragraph' || !block.src) {
            nextBlocks.push(block)
            continue
          }
          const origins = block.src
            .split(',')
            .map(s => s.trim())
            .filter(Boolean)
          const kept = origins.filter(
            o => !anchorOverlapsReplacedTurns(o, cleanSessionId, replacedSet),
          )
          if (kept.length === 0) {
            strippedJournalParagraphs += 1
            jDirty = true
            continue
          }
          if (kept.length < origins.length) {
            jDirty = true
            nextBlocks.push({ ...block, src: kept.join(',') })
            continue
          }
          nextBlocks.push(block)
        }

        if (jDirty) {
          commitPrunedJournal(options, jPath, entry.name.slice(0, -3), curJ.sha256, jDoc, {
            blocks: nextBlocks, trailingNewline: true,
          })
        }
      }
    }
  }

  // Rewind `dreamedUpToSeq` watermark so the regenerated turn(s) will be consolidated on next Dreaming run!
  let rewoundDreamWatermarkTo: number | null = null
  if (existsSync(paths.dreamingStateFile)) {
    try {
      const state = JSON.parse(readFileSync(paths.dreamingStateFile, 'utf8')) as {
        sessions?: Record<string, { dreamedUpToSeq: number; lastDreamedAt: number }>
        lastRunAt?: number
      }
      const legacyPrefixedId = `s_${cleanSessionId}`
      const prevCanon = state.sessions?.[cleanSessionId]
      const prevLegacy = state.sessions?.[legacyPrefixedId]
      const prevMaxSeq = Math.max(prevCanon?.dreamedUpToSeq ?? -1, prevLegacy?.dreamedUpToSeq ?? -1)
      if (prevMaxSeq >= 0) {
        const targetCap =
          options.rewindDreamSeqTo !== undefined ? Math.max(0, options.rewindDreamSeqTo) : 0
        if (prevMaxSeq > targetCap || prevLegacy !== undefined) {
          rewoundDreamWatermarkTo = Math.min(prevMaxSeq, targetCap)
          const nextSessions: Record<string, { dreamedUpToSeq: number; lastDreamedAt: number }> = {
            ...(state.sessions ?? {}),
          }
          delete nextSessions[legacyPrefixedId]
          nextSessions[cleanSessionId] = {
            dreamedUpToSeq: rewoundDreamWatermarkTo,
            lastDreamedAt: Date.now(),
          }
          writeJsonAtomicSync(paths.dreamingStateFile, {
            ...state,
            sessions: nextSessions,
          })
        }
      }
    } catch {
      // Ignore state read failure
    }
  }

  const refreshedDerivedPages = itemsMutated
    ? regenerateAgentDerivedPagesSync({
        paths,
        cas: options.cas,
        todayDate: options.todayDate,
      })
    : []

  return {
    sessionId: cleanSessionId,
    agentId: options.agentId,
    replacedTurnNumbers: [...replacedSet].sort((a, b) => a - b),
    invalidatedItemIds,
    prunedMultiSourceItemIds,
    strippedJournalParagraphs,
    rewoundDreamWatermarkTo,
    refreshedDerivedPages,
    sharedFactsMutated,
  }
}

// --- 3. Lightweight Persistent Session Lineage Ledger & Generation-Fenced Full-Scope Deletion (`Spec §5.3 & §5.4.2`) ---

export interface PendingSessionDeleteIntent {
  readonly primaryAgentId: string
  readonly affectedAgentIds: readonly string[]
  readonly cascadedSessionIds: readonly string[]
  /** Persisted when deletion was initiated under partner-deletion retain/purge mode (`P1-04`). */
  readonly preserveMemory?: boolean
}

export interface PersistedSessionLineageEntry {
  readonly agentId?: string
  readonly mode?: 'write' | 'readonly' | 'incognito'
  readonly modeReason?: 'user' | 'fork_readonly' | 'group'
  /** True when a cold `setSessionMode()` changed mode in lineage before a live session existed to append it to JSONL (`UX4-P1-03`). */
  readonly pendingModeSyncToLog?: boolean
  /** True when a cold `bindSessionToAgent()` changed binding in lineage before a live session existed to append it to JSONL (`UX4-P1-02`). */
  readonly pendingAgentSyncToLog?: boolean
  readonly origin?: 'subagent' | 'foreground'
  readonly parentSessionId?: string
  readonly rootUserMessageId?: string
  readonly isSeededFork?: boolean
  /** True when the session is a shared multi-agent group chat (v1 always `readonly`, `P3-P0-01`). */
  readonly isGroupSession?: boolean
  /** True when the session originated as an `/btw` side-question fork (permanently monotonic non-writable). */
  readonly isBtwSession?: boolean
  /** True when an `/btw` side-question session was explicitly promoted into a detached formal session. */
  readonly isPromotedBtw?: boolean
  /** Latest observed session `seq` for cold-session Dreaming catch-up (`CR-P1-2`). */
  readonly lastKnownSeq?: number
  /** Highest cold `seq` already confirmed caught up with `dreamedUpToSeq` to avoid redundant cold I/O. */
  readonly dreamCaughtUpSeq?: number
  /** Closed `[startSeq, endSeq]` ranges generated while memory was globally disabled (`R2-P1-02`; never retroactively consolidated). */
  readonly disabledSeqRanges?: readonly (readonly [number, number])[]
  /** Consecutive cold `observeSession` read failures so unreadable/deleted entries never starve real backlog (`R3-P2-03`). */
  readonly coldReadFailures?: number
  /** Retry-safe tombstone intent written BEFORE cascade so transient `EPERM` retries never lose `agentId` (`CR-P1-3`). */
  readonly pendingDelete?: PendingSessionDeleteIntent | null
  readonly updatedAt: number
}

export interface PersistedSessionLineageLedger {
  readonly sessions: Record<string, PersistedSessionLineageEntry>
}

export interface PersistedMemoryGovernanceMeta {
  /** Unix epoch ms when `@apsis-ai/memory` first booted or became enabled (`R3-P1-01`). */
  readonly firstEnabledAt?: number
  /** Global `[startMs, endMsOrNull]` intervals while `@apsis-ai/memory` ran with `enabled === false` (`R3-P1-01`). */
  readonly disabledTimeIntervals?: readonly (readonly [number, number | null])[]
  /** Set `true` when `.session-lineage.json` was quarantined and awaits reconstruction from session event logs (`R3-P2-01`). */
  readonly lineageQuarantinedNeedsRebuild?: boolean
}

export interface ExtractedSessionLogGovernanceMeta {
  readonly agentId?: string
  readonly profileAgentId?: string
  readonly mode?: 'write' | 'readonly' | 'incognito'
  readonly modeReason?: 'user' | 'fork_readonly' | 'group'
  readonly isGroupSession: boolean
  readonly isBtwSession: boolean
  readonly isPromotedBtwSession: boolean
  readonly sawBlankUserReadonly: boolean
  readonly sawTurnStart: boolean
  readonly sawMemoryPluginRecord: boolean
  readonly sawDisabledWindowRecord: boolean
  readonly disabledSeqRanges: readonly (readonly [number, number])[]
}

export interface ReadOnlySessionLineageSnapshot {
  readonly status: 'ok' | 'missing' | 'corrupt'
  readonly needsRebuild: boolean
  readonly ledger: PersistedSessionLineageLedger
  readonly pendingDeleteSet: ReadonlySet<string>
}

export interface ReadOnlyGovernanceMetaResult {
  readonly corrupt: boolean
  readonly meta: PersistedMemoryGovernanceMeta
}

interface LineageCacheSlot {
  readonly mtimeMs: number
  readonly size: number
  readonly ledger: PersistedSessionLineageLedger
  readonly pendingDeleteSet: ReadonlySet<string>
}

const lineageCacheByPath = new Map<string, LineageCacheSlot>()

function buildPendingDeleteSet(ledger: PersistedSessionLineageLedger): ReadonlySet<string> {
  const out = new Set<string>()
  for (const [sid, entry] of Object.entries(ledger.sessions)) {
    if (entry.pendingDelete) {
      out.add(sid)
      for (const cSid of entry.pendingDelete.cascadedSessionIds) {
        out.add(cSid.replace(/^s_/, ''))
      }
    }
  }
  return out
}

export function resolveGovernanceMetaFilePath(memoryRootDir: string): string {
  return join(resolve(memoryRootDir), '.governance-meta.json')
}

export function loadGovernanceMeta(memoryRootDir: string): PersistedMemoryGovernanceMeta {
  return readGovernanceMetaReadOnly(memoryRootDir).meta
}

/**
 * Pure side-effect-free governance metadata reader (`UX4-P2-01`).
 * Distinguishes missing metadata (`corrupt: false`) from unreadable/malformed JSON (`corrupt: true`).
 */
export function readGovernanceMetaReadOnly(memoryRootDir: string): ReadOnlyGovernanceMetaResult {
  const filePath = resolveGovernanceMetaFilePath(memoryRootDir)
  try {
    statSync(filePath)
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    if (code === 'ENOENT') {
      return { corrupt: false, meta: {} }
    }
    return { corrupt: true, meta: {} }
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedMemoryGovernanceMeta>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { corrupt: true, meta: {} }
    }
    // Reject malformed security-critical governance flags (e.g. `"true"` or `1` for boolean rebuild flag)
    // instead of silently dropping them (`UX4-P2-01`).
    if (
      parsed.lineageQuarantinedNeedsRebuild !== undefined &&
      typeof parsed.lineageQuarantinedNeedsRebuild !== 'boolean'
    ) {
      return { corrupt: true, meta: {} }
    }
    if (
      parsed.firstEnabledAt !== undefined &&
      (typeof parsed.firstEnabledAt !== 'number' || !Number.isFinite(parsed.firstEnabledAt))
    ) {
      return { corrupt: true, meta: {} }
    }
    if (parsed.disabledTimeIntervals !== undefined) {
      if (!Array.isArray(parsed.disabledTimeIntervals)) {
        return { corrupt: true, meta: {} }
      }
      for (const pair of parsed.disabledTimeIntervals) {
        if (
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          typeof pair[0] !== 'number' ||
          !Number.isFinite(pair[0]) ||
          (pair[1] !== null && (typeof pair[1] !== 'number' || !Number.isFinite(pair[1])))
        ) {
          return { corrupt: true, meta: {} }
        }
      }
    }
    return {
      corrupt: false,
      meta: {
        ...(parsed.firstEnabledAt !== undefined ? { firstEnabledAt: parsed.firstEnabledAt } : {}),
        ...(parsed.disabledTimeIntervals !== undefined
          ? { disabledTimeIntervals: parsed.disabledTimeIntervals }
          : {}),
        ...(parsed.lineageQuarantinedNeedsRebuild !== undefined
          ? { lineageQuarantinedNeedsRebuild: parsed.lineageQuarantinedNeedsRebuild }
          : {}),
      },
    }
  } catch {
    return { corrupt: true, meta: {} }
  }
}

export function saveGovernanceMeta(
  memoryRootDir: string,
  meta: PersistedMemoryGovernanceMeta,
): void {
  writeJsonAtomicSync(resolveGovernanceMetaFilePath(memoryRootDir), meta)
}

export function recordMemoryEnabledStateInGovernanceMeta(
  memoryRootDir: string,
  enabled: boolean,
  nowMs = Date.now(),
): PersistedMemoryGovernanceMeta {
  const readRes = readGovernanceMetaReadOnly(memoryRootDir)
  if (readRes.corrupt) {
    // Never clobber a malformed `.governance-meta.json` on boot/toggle — preserve the raw file
    // so valid `disabledTimeIntervals` / quarantine flags are never silently wiped (`UX4-P2-01`).
    return { lineageQuarantinedNeedsRebuild: true }
  }
  const cur = readRes.meta
  const intervals: [number, number | null][] = (cur.disabledTimeIntervals ?? []).map(pair => [
    Number(pair[0]),
    pair[1] === null ? null : Number(pair[1]),
  ])
  let mutated = false
  let firstEnabledAt = cur.firstEnabledAt

  if (enabled) {
    if (firstEnabledAt === undefined) {
      firstEnabledAt = nowMs
      mutated = true
    }
    const last = intervals.at(-1)
    if (last && last[1] === null) {
      last[1] = Math.max(last[0], nowMs)
      mutated = true
    }
  } else {
    const last = intervals.at(-1)
    if (!last || last[1] !== null) {
      intervals.push([nowMs, null])
      mutated = true
    }
  }

  if (!mutated) return cur

  const next: PersistedMemoryGovernanceMeta = {
    ...(firstEnabledAt === undefined ? {} : { firstEnabledAt }),
    ...(intervals.length > 0 ? { disabledTimeIntervals: intervals } : {}),
    ...(cur.lineageQuarantinedNeedsRebuild === undefined
      ? {}
      : { lineageQuarantinedNeedsRebuild: cur.lineageQuarantinedNeedsRebuild }),
  }
  saveGovernanceMeta(memoryRootDir, next)
  return next
}

export function markLineageQuarantinedInGovernanceMeta(
  memoryRootDir: string,
  needsRebuild: boolean,
): void {
  const readRes = readGovernanceMetaReadOnly(memoryRootDir)
  if (readRes.corrupt) {
    return
  }
  const cur = readRes.meta
  if (Boolean(cur.lineageQuarantinedNeedsRebuild) === needsRebuild) return
  saveGovernanceMeta(memoryRootDir, {
    ...cur,
    lineageQuarantinedNeedsRebuild: needsRebuild,
  })
}

export function mergeDisabledSeqRanges(
  existing: readonly (readonly [number, number])[] | undefined,
  addRange: readonly [number, number],
): readonly (readonly [number, number])[] {
  const s = Math.max(0, Math.floor(Math.min(addRange[0], addRange[1])))
  const e = Math.max(0, Math.floor(Math.max(addRange[0], addRange[1])))
  if (e <= 0) return existing ? [...existing] : []

  const all: [number, number][] = [
    ...(existing ?? []).map((r): [number, number] => [Math.min(r[0], r[1]), Math.max(r[0], r[1])]),
    [s, e],
  ]
  all.sort((a, b) => a[0] - b[0] || a[1] - b[1])

  const merged: [number, number][] = []
  for (const cur of all) {
    const prev = merged.at(-1)
    if (!prev || cur[0] > prev[1] + 1) {
      merged.push(cur)
    } else if (cur[1] > prev[1]) {
      prev[1] = cur[1]
    }
  }
  return merged
}

export function mergeDisabledRangeLists(
  first: readonly (readonly [number, number])[] | undefined,
  second: readonly (readonly [number, number])[] | undefined,
): readonly (readonly [number, number])[] {
  let out: readonly (readonly [number, number])[] = first ? [...first] : []
  if (!second || second.length === 0) return out
  for (const r of second) {
    out = mergeDisabledSeqRanges(out, r)
  }
  return out
}

export function computeTimeWindowDisabledSeqRanges(
  events: readonly SessionEvent[],
  intervals: readonly (readonly [number, number | null])[] | undefined,
): readonly (readonly [number, number])[] {
  if (!intervals || intervals.length === 0 || events.length === 0) return []
  const overlapsDisabledInterval = (startMs: number, endMs: number): boolean => {
    const lo = Math.min(startMs, endMs)
    const hi = Math.max(startMs, endMs)
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo <= 0 || hi <= 0) return false
    return intervals.some(([disStart, disEnd]) => {
      if (!Number.isFinite(disStart)) return false
      if (disEnd === null) return hi >= disStart
      if (!Number.isFinite(disEnd)) return false
      const dLo = Math.min(disStart, disEnd)
      const dHi = Math.max(disStart, disEnd)
      return hi >= dLo && lo < dHi
    })
  }

  let out: readonly (readonly [number, number])[] = []
  let lastTurnEndSeq = 0
  let curTurnStartMs = 0
  let curTurnMaxMs = 0
  const recordTurnEventTime = (rawTime: unknown): void => {
    const tMs = Number(rawTime ?? 0)
    if (!Number.isFinite(tMs) || tMs <= 0) return
    if (curTurnStartMs <= 0 || tMs < curTurnStartMs) {
      curTurnStartMs = tMs
    }
    if (tMs > curTurnMaxMs) {
      curTurnMaxMs = tMs
    }
  }

  for (const ev of events) {
    const seq = Number(ev.seq)
    if (ev.type === 'turn/start') {
      recordTurnEventTime((ev as { time?: unknown }).time)
    } else if (ev.type === 'user/message') {
      const srcKind = (ev.data as { source?: { kind?: string } } | undefined)?.source?.kind
      if (srcKind === 'user' || srcKind === 'retry') {
        recordTurnEventTime((ev as { time?: unknown }).time)
      }
    } else if (
      ev.type === 'assistant/message' ||
      ev.type === 'tool/call' ||
      ev.type === 'tool/result'
    ) {
      recordTurnEventTime((ev as { time?: unknown }).time)
    } else if (ev.type === 'turn/end' && seq > 0) {
      recordTurnEventTime((ev as { time?: unknown }).time)
      const endMs = curTurnMaxMs > 0 ? curTurnMaxMs : Number((ev as { time?: unknown }).time ?? 0)
      const startMs = curTurnStartMs > 0 ? curTurnStartMs : endMs
      if (overlapsDisabledInterval(startMs, endMs)) {
        out = mergeDisabledSeqRanges(out, [lastTurnEndSeq + 1, seq])
      }
      lastTurnEndSeq = seq
      curTurnStartMs = 0
      curTurnMaxMs = 0
    }
  }

  // Conservatively exclude any trailing unclosed turn whose span already overlaps a disabled interval (`M01`)
  const lastEventSeq = Number(events.at(-1)?.seq ?? 0)
  if (curTurnStartMs > 0 && lastEventSeq > lastTurnEndSeq) {
    const openEndMs = curTurnMaxMs > 0 ? curTurnMaxMs : curTurnStartMs
    if (overlapsDisabledInterval(curTurnStartMs, openEndMs)) {
      out = mergeDisabledSeqRanges(out, [lastTurnEndSeq + 1, lastEventSeq])
    }
  }

  return out
}

/**
 * Resolve the inclusive start `seq` of events locally owned by this session
 * (strictly after the last fork-inherited `session/end-seed { inherited: true }` marker
 * and at or after any explicitly provided `inheritedEventCount`).
 */
export function resolveLocalForkStartSeq(
  events: readonly SessionEvent[],
  inheritedEventCount?: number,
): number {
  let start =
    typeof inheritedEventCount === 'number' && Number.isFinite(inheritedEventCount)
      ? Math.max(0, Math.floor(inheritedEventCount))
      : 0
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!
    if (
      ev.type === 'session/end-seed' &&
      ev.data &&
      typeof ev.data === 'object' &&
      (ev.data as { readonly inherited?: unknown }).inherited === true
    ) {
      const afterCut = Number(ev.seq) + 1
      if (Number.isFinite(afterCut) && afterCut > start) {
        start = afterCut
      }
      break
    }
  }
  return start
}

export function hasPromotedBtwRecord(
  events: readonly SessionEvent[],
  inheritedEventCount?: number,
): boolean {
  const localStartSeq = resolveLocalForkStartSeq(events, inheritedEventCount)
  for (const ev of events) {
    if (Number(ev.seq) < localStartSeq) continue
    const rec = pluginRecordOf(ev) as
      | { type?: string; data?: { readonly promoted?: unknown } }
      | undefined
    if (!rec?.type) continue
    if (rec.type === 'plugin:apsis-btw/promoted') return true
    if (rec.type === 'plugin:apsis-btw/meta' && rec.data?.promoted === true) return true
  }
  return false
}

export function extractSessionLogGovernanceMeta(
  events: readonly SessionEvent[],
  inheritedEventCount?: number,
): ExtractedSessionLogGovernanceMeta {
  const localStartSeq = resolveLocalForkStartSeq(events, inheritedEventCount)
  let agentId: string | undefined
  let explicitProfileAgentId: string | undefined
  let frozenPersonaAgentId: string | undefined
  let mode: 'write' | 'readonly' | 'incognito' | undefined
  let modeReason: 'user' | 'fork_readonly' | 'group' | undefined
  let isGroupSession = false
  let isBtwSession = false
  let isPromotedBtwSession = false
  let sawTurnStart = false
  let sawBlankUserReadonly = false
  let sawMemoryPluginRecord = false
  let sawDisabledWindowRecord = false
  let disabledSeqRanges: readonly (readonly [number, number])[] = []

  for (const ev of events) {
    if (ev.type === 'turn/start') {
      sawTurnStart = true
    }
    const rec = pluginRecordOf(ev) as { type?: string; data?: unknown } | undefined
    if (!rec?.type) continue
    if (rec.type === 'plugin:apsis-group-chat/session') {
      isGroupSession = true
      continue
    }
    if (rec.type === 'plugin:apsis-btw/meta') {
      if (Number(ev.seq) < localStartSeq) continue
      isBtwSession = true
      if (
        rec.data &&
        typeof rec.data === 'object' &&
        (rec.data as { promoted?: unknown }).promoted === true
      ) {
        isPromotedBtwSession = true
      }
      continue
    }
    if (rec.type === 'plugin:apsis-btw/promoted') {
      if (Number(ev.seq) < localStartSeq) continue
      isBtwSession = true
      isPromotedBtwSession = true
      continue
    }
    if (!rec.data || typeof rec.data !== 'object') continue
    if (rec.type === 'plugin:apsis-memory/session-mode') {
      sawMemoryPluginRecord = true
      const m = (rec.data as { mode?: unknown }).mode
      const r = (rec.data as { reason?: unknown }).reason
      if (m === 'write' || m === 'readonly' || m === 'incognito') {
        mode = m
        modeReason = r === 'fork_readonly' || r === 'user' || r === 'group' ? r : undefined
        if (m === 'readonly' && r !== 'fork_readonly' && r !== 'group' && !sawTurnStart) {
          sawBlankUserReadonly = true
        }
      }
    } else if (rec.type === 'plugin:apsis-memory/agent-binding') {
      sawMemoryPluginRecord = true
      const rawAgent = (rec.data as { agentId?: unknown }).agentId
      if (typeof rawAgent === 'string') {
        try {
          agentId = assertSafeAgentSlug(rawAgent)
        } catch {
          // Ignore malformed slug in historical record
        }
      }
    } else if (rec.type === 'plugin:apsis-agent-profile/binding') {
      const rawAgent = (rec.data as { agentId?: unknown }).agentId
      if (typeof rawAgent === 'string') {
        try {
          explicitProfileAgentId = assertSafeAgentSlug(rawAgent)
        } catch {
          // Ignore malformed slug in historical record
        }
      }
    } else if (rec.type === 'plugin:apsis-agent-profile/frozen-persona') {
      const rawAgent = (rec.data as { agentId?: unknown }).agentId
      if (typeof rawAgent === 'string') {
        try {
          frozenPersonaAgentId = assertSafeAgentSlug(rawAgent)
        } catch {
          // Ignore malformed slug in historical record
        }
      }
    } else if (rec.type === 'plugin:apsis-memory/disabled-window') {
      sawMemoryPluginRecord = true
      sawDisabledWindowRecord = true
      const s = Number((rec.data as { startSeq?: unknown }).startSeq)
      const e = Number((rec.data as { endSeq?: unknown }).endSeq)
      if (Number.isFinite(s) && Number.isFinite(e) && e > 0) {
        disabledSeqRanges = mergeDisabledSeqRanges(disabledSeqRanges, [Math.max(1, s), e])
      }
    }
  }

  const profileAgentId = explicitProfileAgentId ?? frozenPersonaAgentId

  return {
    ...(agentId ? { agentId } : {}),
    ...(profileAgentId ? { profileAgentId } : {}),
    ...(mode ? { mode } : {}),
    ...(modeReason ? { modeReason } : {}),
    isGroupSession,
    isBtwSession,
    isPromotedBtwSession,
    sawBlankUserReadonly,
    sawTurnStart,
    sawMemoryPluginRecord,
    sawDisabledWindowRecord,
    disabledSeqRanges,
  }
}

export function getPendingDeleteSessionSet(lineageFilePath: string): ReadonlySet<string> {
  loadSessionLineageLedger(lineageFilePath)
  return lineageCacheByPath.get(resolve(lineageFilePath))?.pendingDeleteSet ?? new Set<string>()
}

function isValidPersistedLineageEntry(value: unknown): value is PersistedSessionLineageEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  if (rec.agentId !== undefined) {
    if (typeof rec.agentId !== 'string') return false
    try {
      assertSafeAgentSlug(rec.agentId)
    } catch {
      return false
    }
  }
  if (
    rec.mode !== undefined &&
    rec.mode !== 'write' &&
    rec.mode !== 'readonly' &&
    rec.mode !== 'incognito'
  ) {
    return false
  }
  if (
    rec.modeReason !== undefined &&
    rec.modeReason !== 'user' &&
    rec.modeReason !== 'fork_readonly' &&
    rec.modeReason !== 'group'
  ) {
    return false
  }
  if (rec.pendingModeSyncToLog !== undefined && typeof rec.pendingModeSyncToLog !== 'boolean') {
    return false
  }
  if (rec.pendingAgentSyncToLog !== undefined && typeof rec.pendingAgentSyncToLog !== 'boolean') {
    return false
  }
  if (rec.origin !== undefined && rec.origin !== 'subagent' && rec.origin !== 'foreground') {
    return false
  }
  if (rec.parentSessionId !== undefined && typeof rec.parentSessionId !== 'string') return false
  if (rec.rootUserMessageId !== undefined && typeof rec.rootUserMessageId !== 'string') return false
  if (rec.isSeededFork !== undefined && typeof rec.isSeededFork !== 'boolean') return false
  if (rec.isGroupSession !== undefined && typeof rec.isGroupSession !== 'boolean') return false
  if (rec.isBtwSession !== undefined && typeof rec.isBtwSession !== 'boolean') return false
  if (rec.isPromotedBtw !== undefined && typeof rec.isPromotedBtw !== 'boolean') return false
  if (rec.pendingDelete !== undefined && rec.pendingDelete !== null) {
    if (typeof rec.pendingDelete !== 'object' || Array.isArray(rec.pendingDelete)) return false
    const pd = rec.pendingDelete as Record<string, unknown>
    if (
      !Array.isArray(pd.cascadedSessionIds) ||
      !pd.cascadedSessionIds.every(item => typeof item === 'string')
    ) {
      return false
    }
  }
  return true
}

/**
 * Pure side-effect-free lineage ledger reader (`UX4-P2-01`).
 * Never renames corrupted files, never writes `.governance-meta.json`, and never mutates caches.
 * Also reads `.governance-meta.json` read-only so quarantined ledgers awaiting rebuild stay conservative,
 * and validates entry shapes so malformed values (e.g. `{"sessions":{"x":"oops"}}`) fail closed.
 */
export function readSessionLineageLedgerReadOnly(
  lineageFilePath: string,
): ReadOnlySessionLineageSnapshot {
  const key = resolve(lineageFilePath)
  const govMetaRes = readGovernanceMetaReadOnly(dirname(key))
  const needsRebuild =
    govMetaRes.corrupt || govMetaRes.meta.lineageQuarantinedNeedsRebuild === true

  let st: ReturnType<typeof statSync>
  try {
    st = statSync(key)
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    if (code === 'ENOENT') {
      return {
        status: 'missing',
        needsRebuild,
        ledger: { sessions: {} },
        pendingDeleteSet: new Set(),
      }
    }
    return {
      status: 'corrupt',
      needsRebuild: true,
      ledger: { sessions: {} },
      pendingDeleteSet: new Set(),
    }
  }

  const cached = lineageCacheByPath.get(key)
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    const allValid = Object.values(cached.ledger.sessions).every(isValidPersistedLineageEntry)
    if (allValid) {
      return {
        status: 'ok',
        needsRebuild,
        ledger: cached.ledger,
        pendingDeleteSet: cached.pendingDeleteSet,
      }
    }
    return {
      status: 'corrupt',
      needsRebuild: true,
      ledger: { sessions: {} },
      pendingDeleteSet: new Set(),
    }
  }

  try {
    const rawText = readFileSync(key, 'utf8')
    const raw = JSON.parse(rawText) as Partial<PersistedSessionLineageLedger>
    if (raw && raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)) {
      const entries = Object.values(raw.sessions)
      if (entries.every(isValidPersistedLineageEntry)) {
        const ledger: PersistedSessionLineageLedger = { sessions: { ...raw.sessions } }
        return {
          status: 'ok',
          needsRebuild,
          ledger,
          pendingDeleteSet: buildPendingDeleteSet(ledger),
        }
      }
    }
  } catch {
    // Strictly read-only: leave quarantine/repair to explicit maintenance paths.
  }
  return {
    status: 'corrupt',
    needsRebuild: true,
    ledger: { sessions: {} },
    pendingDeleteSet: new Set(),
  }
}

export function loadSessionLineageLedger(lineageFilePath: string): PersistedSessionLineageLedger {
  const key = resolve(lineageFilePath)
  let st: ReturnType<typeof statSync>
  try {
    st = statSync(key)
  } catch {
    lineageCacheByPath.delete(key)
    return { sessions: {} }
  }

  const cached = lineageCacheByPath.get(key)
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.ledger
  }

  try {
    const rawText = readFileSync(key, 'utf8')
    const raw = JSON.parse(rawText) as Partial<PersistedSessionLineageLedger>
    if (raw && raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)) {
      const ledger: PersistedSessionLineageLedger = { sessions: { ...raw.sessions } }
      lineageCacheByPath.set(key, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        ledger,
        pendingDeleteSet: buildPendingDeleteSet(ledger),
      })
      return ledger
    }
  } catch {
    // Fall through to quarantine below
  }

  // Quarantine corrupted lineage file instead of silently overwriting it on next upsert (`R2-P2-03`),
  // and flag `lineageQuarantinedNeedsRebuild: true` so managed sessions reconstruct `agentId`/`disabledSeqRanges` (`R3-P2-01`)!
  try {
    const quarantinePath = `${key}.corrupt.${String(Date.now())}.json`
    renameSync(key, quarantinePath)
  } catch {
    // Ignore quarantine rename error if concurrently removed
  }
  try {
    markLineageQuarantinedInGovernanceMeta(dirname(key), true)
  } catch {
    // Ignore governance meta write error on read-only fs
  }
  lineageCacheByPath.delete(key)
  return { sessions: {} }
}

export function saveSessionLineageLedger(
  lineageFilePath: string,
  ledger: PersistedSessionLineageLedger,
): void {
  const key = resolve(lineageFilePath)
  writeJsonAtomicSync(key, ledger)
  try {
    const st = statSync(key)
    const normalizedLedger: PersistedSessionLineageLedger = { sessions: { ...ledger.sessions } }
    lineageCacheByPath.set(key, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      ledger: normalizedLedger,
      pendingDeleteSet: buildPendingDeleteSet(normalizedLedger),
    })
  } catch {
    lineageCacheByPath.delete(key)
  }
}

export function upsertSessionLineageEntry(
  lineageFilePath: string,
  rawSessionId: string,
  patch: Partial<
    Omit<PersistedSessionLineageEntry, 'updatedAt' | 'agentId' | 'mode' | 'modeReason'>
  > & {
    readonly agentId?: string | null
    readonly mode?: PersistedSessionLineageEntry['mode'] | null
    readonly modeReason?: PersistedSessionLineageEntry['modeReason'] | null
  },
): PersistedSessionLineageLedger {
  const sid = rawSessionId.trim().replace(/^s_/, '')
  if (!sid) return loadSessionLineageLedger(lineageFilePath)
  const current = loadSessionLineageLedger(lineageFilePath)
  const legacyPrefixedKey = `s_${sid}`
  const hasLegacyDuplicate = Object.prototype.hasOwnProperty.call(
    current.sessions,
    legacyPrefixedKey,
  )
  const canonPrev = current.sessions[sid]
  const legacyPrev = hasLegacyDuplicate ? current.sessions[legacyPrefixedKey] : undefined
  // Always prefer canonical `canonPrev` while preserving monotonic safety fields from any legacy duplicate (`R7-P1-05`).
  const prev: PersistedSessionLineageEntry | undefined =
    canonPrev && legacyPrev
      ? (() => {
          const mergedDisabled = mergeDisabledRangeLists(
            canonPrev.disabledSeqRanges,
            legacyPrev.disabledSeqRanges,
          )
          return {
            ...legacyPrev,
            ...canonPrev,
            ...(canonPrev.rootUserMessageId ?? legacyPrev.rootUserMessageId
              ? { rootUserMessageId: canonPrev.rootUserMessageId ?? legacyPrev.rootUserMessageId }
              : {}),
            ...(canonPrev.pendingDelete ?? legacyPrev.pendingDelete
              ? { pendingDelete: canonPrev.pendingDelete ?? legacyPrev.pendingDelete }
              : {}),
            ...(mergedDisabled.length > 0 ? { disabledSeqRanges: mergedDisabled } : {}),
          }
        })()
      : (canonPrev ?? legacyPrev)
  const definedPatch = Object.fromEntries(
    Object.entries(patch).filter(([, v]) => v !== undefined),
  ) as Record<string, unknown>

  const mergedBase: Record<string, unknown> = {
    ...(prev ?? {}),
    ...definedPatch,
    updatedAt: Date.now(),
  }
  if (patch.pendingDelete === null) delete mergedBase.pendingDelete
  if (patch.agentId === null) delete mergedBase.agentId
  if (patch.mode === null) delete mergedBase.mode
  if (patch.modeReason === null) delete mergedBase.modeReason
  const nextEntry = mergedBase as unknown as PersistedSessionLineageEntry

  const unchanged =
    prev !== undefined &&
    prev.agentId === nextEntry.agentId &&
    prev.mode === nextEntry.mode &&
    prev.modeReason === nextEntry.modeReason &&
    prev.pendingModeSyncToLog === nextEntry.pendingModeSyncToLog &&
    prev.pendingAgentSyncToLog === nextEntry.pendingAgentSyncToLog &&
    prev.origin === nextEntry.origin &&
    prev.parentSessionId === nextEntry.parentSessionId &&
    prev.rootUserMessageId === nextEntry.rootUserMessageId &&
    prev.isSeededFork === nextEntry.isSeededFork &&
    prev.isGroupSession === nextEntry.isGroupSession &&
    prev.isBtwSession === nextEntry.isBtwSession &&
    prev.isPromotedBtw === nextEntry.isPromotedBtw &&
    prev.lastKnownSeq === nextEntry.lastKnownSeq &&
    prev.dreamCaughtUpSeq === nextEntry.dreamCaughtUpSeq &&
    prev.coldReadFailures === nextEntry.coldReadFailures &&
    JSON.stringify(prev.disabledSeqRanges ?? null) ===
      JSON.stringify(nextEntry.disabledSeqRanges ?? null) &&
    JSON.stringify(prev.pendingDelete ?? null) === JSON.stringify(nextEntry.pendingDelete ?? null)

  if (unchanged && !hasLegacyDuplicate) return current

  const nextSessions: Record<string, PersistedSessionLineageEntry> = {
    ...current.sessions,
  }
  if (hasLegacyDuplicate) {
    delete nextSessions[legacyPrefixedKey]
  }
  nextSessions[sid] = nextEntry
  const nextLedger: PersistedSessionLineageLedger = {
    sessions: nextSessions,
  }
  saveSessionLineageLedger(lineageFilePath, nextLedger)
  return nextLedger
}

export function removeSessionsFromLineageLedger(
  lineageFilePath: string,
  sessionIds: readonly string[],
): void {
  if (!existsSync(lineageFilePath) || sessionIds.length === 0) return
  const current = loadSessionLineageLedger(lineageFilePath)
  let mutated = false
  const removedSet = new Set(sessionIds.map(r => r.replace(/^s_/, '')))
  const nextSessions = { ...current.sessions }
  for (const sid of removedSet) {
    if (sid in nextSessions) {
      delete nextSessions[sid]
      mutated = true
    }
  }
  // Also prune any legacy `subagent` clutter entries (`R2-P2-03`)
  for (const [sid, entry] of Object.entries(nextSessions)) {
    if (entry.origin === 'subagent') {
      delete nextSessions[sid]
      mutated = true
    }
  }
  if (mutated) {
    saveSessionLineageLedger(lineageFilePath, { sessions: nextSessions })
  }
}

export function collectCascadedSessionIds(
  rootSessionId: string,
  knownHeaders: readonly Pick<
    SessionHeader,
    'id' | 'parentSession' | 'origin' | 'isSeeded' | 'createdAt'
  >[],
  lineageContext?: {
    readonly ledger?: PersistedSessionLineageLedger
    readonly rootUserMessageIdBySession?: ReadonlyMap<string, string>
    /** Sessions explicitly detached from their original parent (e.g. promoted `/btw` formal sessions). */
    readonly detachedSessionIds?: ReadonlySet<string>
    /** Optional per-session event logs inspected for `plugin:apsis-btw/promoted` detachment markers. */
    readonly knownEventsBySession?: ReadonlyMap<string, readonly SessionEvent[]>
    /** Optional per-session `inheritedEventCount` cutoffs for local-boundary promoted detection. */
    readonly inheritedEventCountBySession?: ReadonlyMap<string, number>
  },
): string[] {
  const normalizeSid = (raw: string): string => raw.trim().replace(/^s_/, '')
  const cleanRoot = normalizeSid(rootSessionId)
  const detachedSet = new Set<string>()
  if (lineageContext?.detachedSessionIds) {
    for (const rawDetached of lineageContext.detachedSessionIds) {
      const normalized = normalizeSid(rawDetached)
      if (normalized) detachedSet.add(normalized)
    }
  }
  const ledger = lineageContext?.ledger
  if (ledger) {
    for (const [sid, entry] of Object.entries(ledger.sessions)) {
      if (entry.isPromotedBtw) {
        detachedSet.add(normalizeSid(sid))
      }
    }
  }
  if (lineageContext?.knownEventsBySession) {
    for (const [sid, evs] of lineageContext.knownEventsBySession.entries()) {
      const inheritedCut =
        lineageContext.inheritedEventCountBySession?.get(sid) ??
        lineageContext.inheritedEventCountBySession?.get(normalizeSid(sid))
      if (hasPromotedBtwRecord(evs, inheritedCut)) {
        detachedSet.add(normalizeSid(sid))
      }
    }
  }

  const isDetachedChild = (cid: string): boolean => {
    const normalized = normalizeSid(cid)
    return normalized !== cleanRoot && detachedSet.has(normalized)
  }

  const childrenByParent = new Map<string, Set<string>>()
  const explicitParentByChild = new Map<string, string>()
  const addEdge = (rawPid: string, rawCid: string): void => {
    const pid = normalizeSid(rawPid)
    const cid = normalizeSid(rawCid)
    if (!pid || !cid || pid === cid) return
    if (isDetachedChild(cid)) return
    let set = childrenByParent.get(pid)
    if (!set) {
      set = new Set<string>()
      childrenByParent.set(pid, set)
    }
    set.add(cid)
  }

  for (const h of knownHeaders) {
    if (!h.parentSession) continue
    const pid = normalizeSid(String(h.parentSession))
    const cid = normalizeSid(String(h.id))
    if (pid && cid && pid !== cid) {
      explicitParentByChild.set(cid, pid)
    }
    addEdge(pid, cid)
  }

  const rootMsgMap = new Map<string, string>()
  const seededSet = new Set<string>()
  const subagentSet = new Set<string>()

  for (const h of knownHeaders) {
    const hid = normalizeSid(String(h.id))
    if (h.origin === 'subagent') {
      subagentSet.add(hid)
    } else if (h.isSeeded) {
      seededSet.add(hid)
    }
  }

  if (ledger) {
    for (const [rawSid, entry] of Object.entries(ledger.sessions)) {
      const sid = normalizeSid(rawSid)
      if (entry.origin === 'subagent') {
        subagentSet.add(sid)
      }
      if (entry.parentSessionId) {
        const pid = normalizeSid(entry.parentSessionId)
        if (pid && sid && pid !== sid && !explicitParentByChild.has(sid)) {
          explicitParentByChild.set(sid, pid)
        }
        addEdge(pid, sid)
      }
      if (entry.rootUserMessageId && entry.origin !== 'subagent' && !subagentSet.has(sid)) {
        rootMsgMap.set(sid, entry.rootUserMessageId)
      }
      if (entry.isSeededFork && entry.origin !== 'subagent' && !subagentSet.has(sid)) {
        seededSet.add(sid)
      }
    }
  }

  if (lineageContext?.rootUserMessageIdBySession) {
    for (const [rawSid, msgId] of lineageContext.rootUserMessageIdBySession.entries()) {
      const sid = normalizeSid(rawSid)
      if (!subagentSet.has(sid)) {
        rootMsgMap.set(sid, msgId)
      }
    }
  }

  const explicitChainCrossesDetached = (cid: string): boolean => {
    const seen = new Set<string>()
    let cur: string | undefined = cid
    while (cur && !seen.has(cur) && seen.size < 32) {
      seen.add(cur)
      if (isDetachedChild(cur)) return true
      cur = explicitParentByChild.get(cur)
    }
    return false
  }

  // Link foreground seeded fork branches (`isSeeded: true`) sharing an exact root human `MessageId` with their ancestor session (`C-P1-07`)
  for (const [parentSid, parentRootMsg] of rootMsgMap.entries()) {
    for (const [candidateSid, candidateRootMsg] of rootMsgMap.entries()) {
      if (
        candidateSid !== parentSid &&
        candidateRootMsg === parentRootMsg &&
        seededSet.has(candidateSid) &&
        !seededSet.has(parentSid)
      ) {
        // Never allow `rootUserMessageId` fallback to link past an explicit parent relationship
        // (or a detached promoted `/btw` ancestor) into independent grandchildren!
        if (explicitParentByChild.has(candidateSid) || explicitChainCrossesDetached(candidateSid)) {
          continue
        }
        addEdge(parentSid, candidateSid)
      }
    }
  }

  const visited = new Set<string>([cleanRoot])
  const queue: string[] = [cleanRoot]
  while (queue.length > 0) {
    const cur = queue.shift()!
    const kids = childrenByParent.get(cur)
    if (!kids) continue
    for (const kid of kids) {
      if (!visited.has(kid)) {
        visited.add(kid)
        queue.push(kid)
      }
    }
  }

  return [...visited]
}

/**
 * Mirrors `@deepseek-ai/dsh-session-persistence-jsonl` `encodeSegment()` (`format.ts:199-214`):
 * encodes non-`[A-Za-z0-9._-]` code units (and `~`, `.`, `..`) as `~XXXX` uppercase UTF-16 hex
 * so dedicated session directories like `team:1` -> `team~003A1` match reliably on deletion.
 */
export function encodeDshSessionSegment(raw: string): string {
  if (raw.length === 0) return ''
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch
    } else {
      out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
    }
  }
  return out
}

function matchesDedicatedSessionDirName(parentDirName: string, rawSid: string): boolean {
  if (!parentDirName || !rawSid) return false
  const encodedSid = encodeDshSessionSegment(rawSid)
  const candidates = encodedSid && encodedSid !== rawSid ? [rawSid, encodedSid] : [rawSid]
  for (const candidate of candidates) {
    if (parentDirName === candidate) return true
    if (parentDirName === `session-${candidate}` || parentDirName === `s_${candidate}`) return true
    // Exact delimiter boundary check (`<prefix>--<sid>` or `<prefix>_<sid>`), NEVER substring `.includes()` (`CR-P2-03`)!
    const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`(?:^|[-_.])${escaped}$`, 'u').test(parentDirName)) return true
  }
  return false
}

export async function teardownLiveHostSessionsAsync(options: {
  readonly sessionIds: readonly string[]
  readonly sessionsSvc?: {
    get(id: SessionId): Session | undefined
    list(): readonly Session[]
    detach?(id: SessionId): boolean
    enter?: unknown
  }
  readonly agentsSvc?: {
    get(id: SessionId):
      | {
          readonly status?: string
          cancel?(cause: unknown): void
          whenIdle?(): Promise<void>
          dispose?(): Promise<void> | void
        }
      | undefined
  }
  readonly disposeLiveSession?: (sessionId: string) => Promise<void> | void
}): Promise<void> {
  for (const rawSid of options.sessionIds) {
    const sid = rawSid as SessionId
    const wasActive =
      options.sessionsSvc?.get(sid) !== undefined || options.agentsSvc?.get(sid) !== undefined

    if (wasActive && options.disposeLiveSession) {
      await options.disposeLiveSession(rawSid)
    }

    const liveAgent = options.agentsSvc?.get(sid)
    if (liveAgent) {
      // Never call `liveAgent.scope.dispose()` directly on a DSH `ReactLoopAgent`: that tears down
      // the Cordis scope without closing `stored.handle` (leaving Windows `.lock` leases open) or
      // detaching from `AgentRegistry`. Only invoke an explicit `liveAgent.dispose()` capability.
      if (typeof liveAgent.dispose === 'function') {
        try {
          liveAgent.cancel?.({ kind: 'disposed' })
        } catch {
          // Ignore cancel failure during teardown
        }
        await liveAgent.dispose()
      }
    }

    if (typeof options.sessionsSvc?.detach === 'function') {
      options.sessionsSvc.detach(sid)
    }

    const stillInSessionStore = options.sessionsSvc?.get(sid) !== undefined
    const stillInAgentRegistry = options.agentsSvc?.get(sid) !== undefined
    if (stillInSessionStore || stillInAgentRegistry) {
      throw new Error(
        `[apsis-memory] Cannot delete live session "${rawSid}": session remains active in host registry without a registered AgentHandle disposer.`,
      )
    }
  }
}

export class SessionPersistenceDeleteUnsupportedError extends Error {
  readonly code = 'APSIS_MEMORY_DELETE_UNAVAILABLE' as const
  readonly statusCode = 503 as const
  constructor(message: string) {
    super(message)
    this.name = 'SessionPersistenceDeleteUnsupportedError'
  }
}

export interface SessionPersistenceForDelete {
  stat?(id: SessionId): Promise<{ location?: { kind: string; path: string } } | undefined>
  delete?(id: SessionId): Promise<void>
  flush?(): Promise<void>
}

function isNotFoundPersistenceError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  const name = err instanceof Error ? err.name : ''
  return (
    code === 'ENOENT' ||
    name === 'SessionPersistenceNotFoundError' ||
    /not[-_ ]?found/i.test(String(err))
  )
}

async function statPersistedSessionSafe(
  persistenceSvc: SessionPersistenceForDelete,
  rawSid: string,
): Promise<{ location?: { kind: string; path: string } } | undefined> {
  if (typeof persistenceSvc.stat !== 'function') return undefined
  try {
    return await persistenceSvc.stat(rawSid as SessionId)
  } catch (err) {
    if (isNotFoundPersistenceError(err)) return undefined
    throw err
  }
}

/**
 * Authoritative persistence deletability pre-check (`Y02` / `Y03`):
 * Fails closed BEFORE live detach or plain-text memory cascade whenever a mounted
 * `sessionPersistence` backend stores a target session without exposing `delete()`
 * or a valid materialized `location.path` (for example DSH SQLite persistence).
 */
export async function assertHostSessionsPersistenceDeletableAsync(options: {
  readonly sessionIds: readonly string[]
  readonly persistenceSvc?: SessionPersistenceForDelete
}): Promise<void> {
  const { persistenceSvc, sessionIds } = options
  if (!persistenceSvc || sessionIds.length === 0) return

  if (typeof persistenceSvc.delete === 'function') return

  if (typeof persistenceSvc.stat !== 'function') {
    throw new SessionPersistenceDeleteUnsupportedError(
      '[apsis-memory] Session persistence backend does not expose delete() or stat(); refusing to delete session without authoritative persistence removal.',
    )
  }

  if (typeof persistenceSvc.flush === 'function') {
    try {
      await persistenceSvc.flush()
    } catch {
      // Best-effort pre-flush so pending JSONL files materialize their `location.path` before stat
    }
  }

  for (const rawSid of sessionIds) {
    const snap = await statPersistedSessionSafe(persistenceSvc, rawSid)
    if (!snap) continue
    const locPath = typeof snap.location?.path === 'string' ? snap.location.path.trim() : ''
    if (!locPath || !existsSync(locPath)) {
      throw new SessionPersistenceDeleteUnsupportedError(
        `[apsis-memory] Session persistence backend stores "${rawSid}" without a delete() API or valid materialized file path; refusing to delete session.`,
      )
    }
  }
}

export async function purgeHostSessionArtifactsAsync(options: {
  readonly sessionIds: readonly string[]
  readonly sessionsSvc?: {
    get(id: SessionId): Session | undefined
    list(): readonly Session[]
    detach?(id: SessionId): boolean
    enter?: unknown
  }
  readonly agentsSvc?: {
    get(id: SessionId):
      | {
          readonly status?: string
          cancel?(cause: unknown): void
          whenIdle?(): Promise<void>
          dispose?(): Promise<void> | void
        }
      | undefined
  }
  readonly persistenceSvc?: SessionPersistenceForDelete
  readonly sessionQuerySvc?: {
    searchSessions?(req: { query: string; limit: number }): Promise<unknown>
  }
  readonly disposeLiveSession?: (sessionId: string) => Promise<void> | void
}): Promise<number> {
  // Pre-check authoritative persistence deletability BEFORE detaching/disposing live host sessions (`Y02` / `Y03`)
  await assertHostSessionsPersistenceDeletableAsync({
    sessionIds: options.sessionIds,
    ...(options.persistenceSvc ? { persistenceSvc: options.persistenceSvc } : {}),
  })

  await teardownLiveHostSessionsAsync(options)
  if (typeof options.persistenceSvc?.flush === 'function') {
    try {
      await options.persistenceSvc.flush()
    } catch {
      // Best-effort flush to release Windows file handles prior to deletion
    }
  }

  let purgedPersistedLogs = 0

  for (const rawSid of options.sessionIds) {
    const sid = rawSid as SessionId
    const persistenceSvc = options.persistenceSvc
    if (!persistenceSvc) continue

    if (typeof persistenceSvc.delete === 'function') {
      const existedBefore =
        typeof persistenceSvc.stat === 'function'
          ? (await statPersistedSessionSafe(persistenceSvc, rawSid)) !== undefined
          : true
      try {
        await persistenceSvc.delete(sid)
        if (existedBefore) purgedPersistedLogs += 1
      } catch (err) {
        if (!isNotFoundPersistenceError(err)) {
          throw new Error(
            `[apsis-memory] Failed to delete persisted host session "${rawSid}" via persistence.delete(): ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
      if (typeof persistenceSvc.stat === 'function') {
        const postSnap = await statPersistedSessionSafe(persistenceSvc, rawSid)
        if (postSnap) {
          throw new Error(
            `[apsis-memory] Persisted host session "${rawSid}" remained present after persistence.delete().`,
          )
        }
      }
      continue
    }

    if (typeof persistenceSvc.stat !== 'function') {
      throw new SessionPersistenceDeleteUnsupportedError(
        `[apsis-memory] Session persistence backend does not expose delete() or stat() for "${rawSid}".`,
      )
    }

    const snap = await statPersistedSessionSafe(persistenceSvc, rawSid)
    if (!snap) continue

    const locPath = typeof snap.location?.path === 'string' ? snap.location.path.trim() : ''
    if (!locPath || !existsSync(locPath)) {
      throw new SessionPersistenceDeleteUnsupportedError(
        `[apsis-memory] Session persistence backend stores "${rawSid}" without a delete() API or valid materialized file path; refusing to report deletion.`,
      )
    }

    const absLoc = resolve(locPath)
    const parentDir = dirname(absLoc)
    const parentName = basename(parentDir)
    const targetToRemove = matchesDedicatedSessionDirName(parentName, rawSid) ? parentDir : absLoc

    try {
      rmSync(targetToRemove, {
        recursive: targetToRemove === parentDir,
        force: false,
        maxRetries: 3,
        retryDelay: 60,
      })
      purgedPersistedLogs += 1
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT') {
        throw new Error(
          `[apsis-memory] Failed to purge persisted host session log for "${rawSid}" at "${targetToRemove}": ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    // Post-delete verification (`Y02` / `Y03`): ensure persistence no longer reports this session!
    const postSnap = await statPersistedSessionSafe(persistenceSvc, rawSid)
    if (postSnap) {
      throw new Error(
        `[apsis-memory] Persisted host session "${rawSid}" remained present after deleting "${targetToRemove}".`,
      )
    }
  }

  // Trigger immediate `session-query-sqlite` reconciliation so `persisted_docs` & `live_docs` FTS rows are purged now!
  if (options.sessionQuerySvc && typeof options.sessionQuerySvc.searchSessions === 'function') {
    try {
      await options.sessionQuerySvc.searchSessions({
        query: 'apsis_session_delete_reconcile_probe',
        limit: 1,
      })
    } catch {
      // Ignore `SESSION_QUERY_SEARCH_DISABLED` or empty-corpus errors
    }
  }

  return purgedPersistedLogs
}

function isOriginFromSessions(origin: string, targetSessionSet: ReadonlySet<string>): boolean {
  const parsed = parseSessionAnchor(origin)
  return parsed !== null && targetSessionSet.has(parsed.sessionId)
}

export function executeSessionMemoryCascadeSync(options: {
  readonly agentId: string
  readonly onJournalRemoved?: (entryId: string) => void
  readonly cascadedSessionIds: readonly string[]
  readonly topology: MemoryStorageTopology
  readonly cas: CasFileStore
  readonly sharePublicFacts: boolean
  readonly todayDate: string
}): {
  readonly removedHandoffCount: number
  readonly strippedJournalParagraphs: number
  readonly deletedJournalFiles: number
  readonly deletedItemIds: readonly string[]
  readonly prunedMultiSourceItemIds: readonly string[]
  readonly refreshedDerivedPages: readonly string[]
  readonly sharedFactsMutated: boolean
} {
  const targetSet = new Set(options.cascadedSessionIds.map(s => s.replace(/^s_/, '')))
  const paths = options.topology.ensureAgentScaffold(options.agentId)

  // 1. Clean `HANDOFF.md` entries for deleted sessions
  let removedHandoffCount = 0
  if (existsSync(paths.handoffFile)) {
    const curHandoff = options.cas.read(paths.handoffFile)
    const handoffDoc = parseHandoffDocument(curHandoff.content)
    const keptEntries = handoffDoc.entries.filter(e => !targetSet.has(e.sessionId.replace(/^s_/, '')))
    removedHandoffCount = handoffDoc.entries.length - keptEntries.length
    if (removedHandoffCount > 0) {
      options.cas.write(
        paths.handoffFile,
        serializeHandoffDocument({ ...handoffDoc, entries: keptEntries }),
        curHandoff.sha256,
      )
    }
  }

  // 2. Strip matching narrative paragraphs from `journal/*.md` (preserving same-day paragraphs from other sessions!)
  let strippedJournalParagraphs = 0
  let deletedJournalFiles = 0
  if (existsSync(paths.journalDir)) {
    resolveAllowedMemoryPath(options.topology.memoryRootDir, paths.agentDir, paths.journalDir)
    for (const entry of readdirSync(paths.journalDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      const jPath = join(paths.journalDir, entry.name)
      const curJ = options.cas.read(jPath)
      const original = parseJournalDocument(curJ.content)
      let jDoc = original
      let fileRemovedCount = 0
      let fileDirtyCount = 0

      for (const sid of targetSet) {
        const res = stripJournalParagraphsBySession(jDoc, sid)
        jDoc = res.doc
        fileRemovedCount += res.removedCount
        fileDirtyCount += res.dirtyMixedCount
      }

      strippedJournalParagraphs += fileRemovedCount
      if (fileRemovedCount > 0 || fileDirtyCount > 0) {
        if (commitPrunedJournal(options, jPath, entry.name.slice(0, -3), curJ.sha256, original, jDoc)) {
          deletedJournalFiles += 1
        }
      }
    }
  }

  // 3. Prune `dreaming_state.json` watermarks & session-named `.snapshots/` files
  if (existsSync(paths.dreamingStateFile)) {
    try {
      const state = JSON.parse(readFileSync(paths.dreamingStateFile, 'utf8')) as {
        sessions?: Record<string, { dreamedUpToSeq: number; lastDreamedAt: number }>
        lastRunAt?: number
      }
      if (state.sessions) {
        let stateMutated = false
        const nextSessions = { ...state.sessions }
        for (const sid of targetSet) {
          if (sid in nextSessions) {
            delete nextSessions[sid]
            stateMutated = true
          }
        }
        if (stateMutated) {
          writeJsonAtomicSync(paths.dreamingStateFile, {
            ...state,
            sessions: nextSessions,
          })
        }
      }
    } catch {
      // Ignore
    }
  }

  if (existsSync(paths.snapshotsDir)) {
    const scrubPreImportSnapshotDir = (snapRoot: string, dirPath: string): void => {
      for (const item of readdirSync(dirPath, { withFileTypes: true })) {
        const abs = join(dirPath, item.name)
        if (item.isDirectory()) {
          scrubPreImportSnapshotDir(snapRoot, abs)
          continue
        }
        if (!item.isFile() || !item.name.endsWith('.md')) continue

        const relInSnap = toPosixRelPath(snapRoot, abs)
        if (item.name === 'HANDOFF.md') {
          const cur = options.cas.read(abs)
          const doc = parseHandoffDocument(cur.content)
          const kept = doc.entries.filter(e => !targetSet.has(e.sessionId.replace(/^s_/, '')))
          if (kept.length !== doc.entries.length) {
            options.cas.write(
              abs,
              serializeHandoffDocument({ ...doc, entries: kept }),
              cur.sha256,
            )
          }
        } else if (relInSnap.includes('journal/')) {
          const cur = options.cas.read(abs)
          let jDoc = parseJournalDocument(cur.content)
          let snapRemoved = 0
          let snapDirty = 0
          for (const sid of targetSet) {
            const res = stripJournalParagraphsBySession(jDoc, sid)
            jDoc = res.doc
            snapRemoved += res.removedCount
            snapDirty += res.dirtyMixedCount
          }
          if (snapRemoved > 0 || snapDirty > 0) {
            const hasRemaining = jDoc.blocks.some(b => b.kind === 'paragraph')
            if (!hasRemaining) {
              rmSync(abs, { force: true })
              options.cas.forgetHash(abs)
            } else {
              options.cas.write(abs, serializeJournalDocument(jDoc), cur.sha256)
            }
          }
        } else if (relInSnap.includes('items/') || item.name === 'facts.md') {
          const cur = options.cas.read(abs)
          const doc = parseAtomicDocument(cur.content)
          let snapMutated = false
          const nextNodes = doc.nodes.flatMap((node): AtomicDocNode[] => {
            if (node.kind !== 'atomic') return [node]
            const cited = node.item.src.filter(s => isOriginFromSessions(s, targetSet))
            if (cited.length === 0) return [node]
            snapMutated = true
            const rem = node.item.src.filter(s => !isOriginFromSessions(s, targetSet))
            if (rem.length === 0) return []
            return [
              {
                kind: 'atomic',
                item: { ...node.item, src: rem, proof: rem.length },
                explicitProof: true,
              },
            ]
          })
          if (snapMutated) {
            options.cas.write(
              abs,
              serializeAtomicDocument({ nodes: nextNodes, trailingNewline: true }),
              cur.sha256,
            )
          }
        }
      }
    }

    for (const entry of readdirSync(paths.snapshotsDir, { withFileTypes: true })) {
      const snapTarget = join(paths.snapshotsDir, entry.name)
      if (entry.isFile()) {
        if ([...targetSet].some(sid => entry.name.includes(sid))) {
          rmSync(snapTarget, { force: true })
          options.cas.forgetHash(snapTarget)
        }
      } else if (entry.isDirectory() && entry.name.startsWith('pre-import-')) {
        // Scrub matching session origins inside pre-import backup snapshots (`C-P1-04` / `Spec §5.4.2`);
        // `persona-versions/` is intentionally untouched because persona drafts carry zero `#s_xxx` items.
        scrubPreImportSnapshotDir(snapTarget, snapTarget)
      }
    }
  }

  // Also prune pending `growth_proposals.md` drafts whose sole evidence came from the deleted session(s)
  if (existsSync(paths.growthProposalsFile)) {
    const curProps = options.cas.read(paths.growthProposalsFile)
    const props = parseGrowthProposalRecords(curProps.content)
    let propsMutated = false
    const nextProps = props.flatMap(p => {
      if (p.status !== 'pending' || p.evidenceSrc.length === 0) return [p]
      const keptSrc = p.evidenceSrc.filter(s => !isOriginFromSessions(s, targetSet))
      if (keptSrc.length === p.evidenceSrc.length) return [p]
      propsMutated = true
      if (keptSrc.length === 0) return []
      return [{ ...p, evidenceSrc: keptSrc }]
    })
    if (propsMutated) {
      options.cas.write(
        paths.growthProposalsFile,
        serializeGrowthProposalRecords(nextProps),
        curProps.sha256,
      )
    }
  }

  // 4. Deterministic atomic item cascade across `shared/facts.md`, `items/*.md`, AND `items/archive/*.md`!
  // Decouple source-based deletion from the `sharePublicFacts` read switch (`M06`): always scan and
  // clean/prune `shared/facts.md` items sourced from the deleted session(s) even when sharing is currently off.
  const deletedItemIds: string[] = []
  const prunedMultiSourceItemIds: string[] = []
  let sharedFactsMutated = false
  const sharedFactsAbs = resolve(options.topology.sharedFactsFile)

  const archiveFiles: string[] = []
  if (existsSync(paths.archiveDir)) {
    for (const entry of readdirSync(paths.archiveDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        archiveFiles.push(join(paths.archiveDir, entry.name))
      }
    }
  }

  const candidateLedgerFiles = [
    options.topology.sharedFactsFile,
    paths.itemFiles.facts_and_prefs,
    paths.itemFiles.experiences,
    paths.itemFiles.observations,
    paths.itemFiles.passersby,
    ...archiveFiles,
  ]

  for (const ledgerPath of candidateLedgerFiles) {
    if (!existsSync(ledgerPath)) continue
    const curRead = options.cas.read(ledgerPath)
    const doc = parseAtomicDocument(curRead.content)
    let ledgerMutated = false
    const nextNodes: AtomicDocNode[] = []

    for (const node of doc.nodes) {
      if (node.kind !== 'atomic') {
        nextNodes.push(node)
        continue
      }

      const remainingSrc = node.item.src.filter(s => !isOriginFromSessions(s, targetSet))
      if (remainingSrc.length === node.item.src.length) {
        nextNodes.push(node)
        continue
      }

      ledgerMutated = true
      if (remainingSrc.length === 0) {
        deletedItemIds.push(node.item.id)
        continue
      }

      prunedMultiSourceItemIds.push(node.item.id)
      const nextProof = Math.max(1, remainingSrc.length)
      nextNodes.push({
        kind: 'atomic',
        item: {
          ...node.item,
          src: remainingSrc,
          proof: nextProof,
        },
        explicitProof: nextProof > 1,
      })
    }

    if (ledgerMutated) {
      if (resolve(ledgerPath) === sharedFactsAbs) {
        sharedFactsMutated = true
      }
      options.cas.write(
        ledgerPath,
        serializeAtomicDocument({ nodes: nextNodes, trailingNewline: true }),
        curRead.sha256,
      )
    }
  }

  // 4b. Synchronously purge matching tagged quick notes from `inbox/quick_notes.md` (`M03`)
  if (deletedItemIds.length > 0) {
    pruneQuickNotesByItemIdsSync(paths.quickNotesFile, new Set(deletedItemIds), options.cas)
  }

  // 5. Regenerate derived synthesis pages (`CORE.md`, `cognition/*.md`) cleanly from remaining valid items + sync baselines!
  const refreshedDerivedPages = regenerateAgentDerivedPagesSync({
    paths,
    cas: options.cas,
    todayDate: options.todayDate,
  })

  return {
    removedHandoffCount,
    strippedJournalParagraphs,
    deletedJournalFiles,
    deletedItemIds,
    prunedMultiSourceItemIds,
    refreshedDerivedPages,
    sharedFactsMutated,
  }
}

// --- 4. Explicit-Only `.forgotten.jsonl` Tombstone Forget (`Spec §5.4.3`) ---

export class ForgetItemTextMismatchError extends Error {
  readonly code = 'APSIS_MEMORY_FORGET_TEXT_MISMATCH' as const
  readonly statusCode = 409 as const
  readonly itemId: string
  constructor(itemId: string) {
    super(
      `[apsis-memory] Memory item "${itemId}" has been edited since it was shown; reload the latest memory content before forgetting.`,
    )
    this.name = 'ForgetItemTextMismatchError'
    this.itemId = itemId
  }
}

export function executeExplicitForgetItemSync(options: {
  readonly agentId: string
  readonly itemId: string
  readonly scope?: 'agent' | 'shared'
  readonly reason?: string
  readonly expectedText?: string
  readonly topology: MemoryStorageTopology
  readonly cas: CasFileStore
  readonly sharePublicFacts: boolean
  readonly todayDate: string
  readonly nowIso?: string
}): ForgetItemResult {
  const paths = options.topology.ensureAgentScaffold(options.agentId)
  const targetId = options.itemId.trim()
  if (!targetId) {
    return {
      found: false,
      itemId: targetId,
      agentId: options.agentId,
      refreshedDerivedPages: [],
    }
  }

  const archiveFiles: string[] = []
  if (options.scope !== 'shared') {
    const checkedArchiveDir = resolveAllowedMemoryPath(
      options.topology.memoryRootDir,
      paths.agentDir,
      paths.archiveDir,
    )
    if (checkedArchiveDir.exists && checkedArchiveDir.lstat?.isDirectory()) {
      for (const entry of readdirSync(checkedArchiveDir.realPath, { withFileTypes: true })) {
        if (!entry.isSymbolicLink() && entry.isFile() && entry.name.endsWith('.md')) {
          archiveFiles.push(join(paths.archiveDir, entry.name))
        }
      }
    }
  }

  const candidateFiles: readonly { readonly filePath: string; readonly subrootDir: string }[] =
    options.scope === 'shared'
      ? [{ filePath: options.topology.sharedFactsFile, subrootDir: options.topology.sharedDir }]
      : options.scope === 'agent'
        ? [
            { filePath: paths.itemFiles.facts_and_prefs, subrootDir: paths.agentDir },
            { filePath: paths.itemFiles.experiences, subrootDir: paths.agentDir },
            { filePath: paths.itemFiles.observations, subrootDir: paths.agentDir },
            { filePath: paths.itemFiles.passersby, subrootDir: paths.agentDir },
            ...archiveFiles.map(filePath => ({ filePath, subrootDir: paths.agentDir })),
          ]
        : [
            ...(options.sharePublicFacts
              ? [{ filePath: options.topology.sharedFactsFile, subrootDir: options.topology.sharedDir }]
              : []),
            { filePath: paths.itemFiles.facts_and_prefs, subrootDir: paths.agentDir },
            { filePath: paths.itemFiles.experiences, subrootDir: paths.agentDir },
            { filePath: paths.itemFiles.observations, subrootDir: paths.agentDir },
            { filePath: paths.itemFiles.passersby, subrootDir: paths.agentDir },
            ...archiveFiles.map(filePath => ({ filePath, subrootDir: paths.agentDir })),
          ]

  let foundItem: AtomicMemoryItem | null = null
  let hitFilePath: string | null = null
  let hitReadSha: string | null = null
  let hitRemainingNodes: AtomicDocNode[] | null = null
  let removedFromRelPath: string | undefined

  for (const { filePath, subrootDir } of candidateFiles) {
    const checked = resolveAllowedMemoryPath(options.topology.memoryRootDir, subrootDir, filePath)
    if (!checked.exists || !checked.lstat?.isFile()) continue
    const curRead = options.cas.read(filePath)
    const doc = parseAtomicDocument(curRead.content)
    const hitNode = doc.nodes.find(n => n.kind === 'atomic' && n.item.id === targetId)
    if (!hitNode || hitNode.kind !== 'atomic') continue

    foundItem = hitNode.item
    hitFilePath = filePath
    hitReadSha = curRead.sha256
    hitRemainingNodes = doc.nodes.filter(n => !(n.kind === 'atomic' && n.item.id === targetId))
    removedFromRelPath = toPosixRelPath(options.topology.memoryRootDir, filePath)
    break
  }

  if (!foundItem || !hitFilePath || !hitRemainingNodes) {
    // Idempotent retry cleanup (`M03`): if a previous forget attempt already deleted the fact item
    // from `items/*.md` but failed on the second CAS write to `inbox/quick_notes.md`, do NOT
    // short-circuit — still prune any remaining `<!-- id:targetId -->` line and refresh derived pages!
    if (options.scope !== 'shared') {
      const checkedQuickNotes = resolveAllowedMemoryPath(
        options.topology.memoryRootDir,
        paths.agentDir,
        paths.quickNotesFile,
      )
      if (checkedQuickNotes.exists && checkedQuickNotes.lstat?.isFile()) {
        const prunedQuickNotes = pruneQuickNotesByItemIdsSync(
          paths.quickNotesFile,
          new Set([targetId]),
          options.cas,
        )
        if (prunedQuickNotes > 0) {
          const existingTombstone = readAgentTombstones(options.cas, paths.forgottenFile).find(
            t => t.itemId === targetId,
          )
          const refreshedDerivedPages = regenerateAgentDerivedPagesSync({
            paths,
            cas: options.cas,
            todayDate: options.todayDate,
          })
          return {
            found: true,
            itemId: targetId,
            agentId: options.agentId,
            ...(existingTombstone ? { tombstoneId: existingTombstone.tombstoneId } : {}),
            removedFromRelPath: toPosixRelPath(options.topology.memoryRootDir, paths.quickNotesFile),
            refreshedDerivedPages,
          }
        }
      }
    }
    return {
      found: false,
      itemId: targetId,
      agentId: options.agentId,
      refreshedDerivedPages: [],
    }
  }

  // Optimistic content verification (`M3 P1-02`): prevent a stale historical recall card from deleting
  // (and tombstoning) an in-place edited newer version of the same `m_...` item!
  if (
    typeof options.expectedText === 'string' &&
    options.expectedText.trim().length > 0 &&
    foundItem.text.trim() !== options.expectedText.trim()
  ) {
    throw new ForgetItemTextMismatchError(foundItem.id)
  }

  const isSharedFact = resolve(hitFilePath) === resolve(options.topology.sharedFactsFile)
  const targetForgottenFile = isSharedFact
    ? options.topology.sharedForgottenFile
    : paths.forgottenFile
  resolveAllowedMemoryPath(
    options.topology.memoryRootDir,
    isSharedFact ? options.topology.sharedDir : paths.agentDir,
    targetForgottenFile,
  )

  const nowIso = options.nowIso ?? new Date().toISOString()
  // Scrub any secrets BEFORE extracting desensitized token fingerprint (`Spec §5.4.3`: never store raw secrets in tombstone!)
  const sanitizedItemText = sanitizeSecrets(foundItem.text).sanitizedText
  const fingerprint = buildDesensitizedFingerprint(sanitizedItemText)
  const srcAnchors = foundItem.src.filter(s => s !== 'manual' && s !== 'solo')

  // STEP 1 (`C-P1-05` & `C-P1-03`): Persist idempotent tombstone FIRST (before deleting from `.md`!)
  // so any transient disk error leaves the item intact for clean retry and shared tombstones protect all Agents!
  const existingTombstones = readAgentTombstones(options.cas, targetForgottenFile)
  const alreadyRecorded = existingTombstones.find(t => t.itemId === foundItem!.id)
  const tombstoneId =
    alreadyRecorded?.tombstoneId ??
    `tomb_${generateDeterministicItemId(`${targetId}:${nowIso}`).slice(2, 10)}`

  if (!alreadyRecorded) {
    const curForgottenRead = options.cas.read(targetForgottenFile)
    const entry: ForgottenTombstoneEntry = {
      tombstoneId,
      itemId: foundItem.id,
      srcAnchors,
      tokenFingerprint: fingerprint,
      createdAt: nowIso,
      ...(options.reason?.trim()
        ? { reason: sanitizeSecrets(options.reason.trim()).sanitizedText }
        : {}),
    }
    options.cas.write(
      targetForgottenFile,
      serializeForgottenJsonl([...existingTombstones, entry]),
      curForgottenRead.exists ? curForgottenRead.sha256 : null,
    )
  }

  // STEP 2: Remove item from `.md` ledger only AFTER tombstone is safely persisted on disk
  options.cas.write(
    hitFilePath,
    serializeAtomicDocument({ nodes: hitRemainingNodes, trailingNewline: true }),
    hitReadSha,
  )

  // STEP 2b (`M03`): Keep `inbox/quick_notes.md` synchronized when forgetting a tagged quick note
  if (!isSharedFact) {
    const checkedQuickNotes = resolveAllowedMemoryPath(
      options.topology.memoryRootDir,
      paths.agentDir,
      paths.quickNotesFile,
    )
    if (checkedQuickNotes.exists && checkedQuickNotes.lstat?.isFile()) {
      pruneQuickNotesByItemIdsSync(paths.quickNotesFile, new Set([foundItem.id]), options.cas)
    }
  }

  const refreshedDerivedPages = isSharedFact
    ? []
    : regenerateAgentDerivedPagesSync({
        paths,
        cas: options.cas,
        todayDate: options.todayDate,
      })

  return {
    found: true,
    itemId: foundItem.id,
    agentId: options.agentId,
    tombstoneId,
    ...(removedFromRelPath ? { removedFromRelPath } : {}),
    refreshedDerivedPages,
  }
}

// --- 5. `invalid_at` 30-Day Automatic Archiving (`Spec §3.2.2`) ---

function daysBetweenIsoDates(olderDate: string, newerDate: string): number | null {
  const olderMs = Date.parse(`${olderDate}T00:00:00Z`)
  const newerMs = Date.parse(`${newerDate}T00:00:00Z`)
  if (!Number.isFinite(olderMs) || !Number.isFinite(newerMs)) return null
  return Math.floor((newerMs - olderMs) / 86_400_000)
}

const ARCHIVE_HEADERS: Readonly<Record<Exclude<AtomicItemCategory, 'shared_facts'>, string>> = {
  facts_and_prefs: '# Archived Facts & Preferences\n',
  experiences: '# Archived Experiences\n',
  observations: '# Archived Observations\n',
  passersby: '# Archived Passersby\n',
}

export function archiveExpiredInvalidatedItemsSync(options: {
  readonly agentId: string
  readonly topology: MemoryStorageTopology
  readonly cas: CasFileStore
  readonly todayDate: string
  readonly archiveAfterDays?: number
}): ArchiveExpiredItemsResult {
  const thresholdDays = Math.max(1, Math.floor(options.archiveAfterDays ?? 30))
  const paths = options.topology.ensureAgentScaffold(options.agentId)
  const categories: readonly Exclude<AtomicItemCategory, 'shared_facts'>[] = [
    'facts_and_prefs',
    'experiences',
    'observations',
    'passersby',
  ]

  const archivedItemIds: string[] = []

  for (const cat of categories) {
    const activeFilePath = paths.itemFiles[cat]
    if (!existsSync(activeFilePath)) continue

    // Use hash-preserving `cas.peek()` for read-only scanning (`P2-10`) so zero-archive sweeps
    // never advance CAS baseline hashes and swallow pending external manual edits!
    const peekedActive = options.cas.peek(activeFilePath)
    const peekedDoc = parseAtomicDocument(peekedActive.content)
    let hasExpired = false
    for (const node of peekedDoc.nodes) {
      if (node.kind === 'atomic' && node.item.invalidAt) {
        const ageDays = daysBetweenIsoDates(node.item.invalidAt, options.todayDate)
        if (ageDays !== null && ageDays >= thresholdDays) {
          hasExpired = true
          break
        }
      }
    }
    if (!hasExpired) continue

    const curActive = options.cas.read(activeFilePath)
    const activeDoc = parseAtomicDocument(curActive.content)
    const toArchive: AtomicMemoryItem[] = []
    const keptNodes: AtomicDocNode[] = []

    for (const node of activeDoc.nodes) {
      if (node.kind === 'atomic' && node.item.invalidAt) {
        const ageDays = daysBetweenIsoDates(node.item.invalidAt, options.todayDate)
        if (ageDays !== null && ageDays >= thresholdDays) {
          toArchive.push(node.item)
          archivedItemIds.push(node.item.id)
          continue
        }
      }
      keptNodes.push(node)
    }

    if (toArchive.length === 0) continue

    const archiveFilePath = join(paths.archiveDir, `${cat}.md`)
    const curArchive = options.cas.read(archiveFilePath)
    const seedArchiveDoc: AtomicMarkdownDocument = curArchive.exists
      ? parseAtomicDocument(curArchive.content)
      : parseAtomicDocument(ARCHIVE_HEADERS[cat])
    const nextArchiveDoc = appendAtomicItems(seedArchiveDoc, toArchive)

    // Write archive file FIRST so zero items can ever be lost on crash, then trim active file!
    options.cas.write(
      archiveFilePath,
      serializeAtomicDocument(nextArchiveDoc),
      curArchive.exists ? curArchive.sha256 : null,
    )
    options.cas.write(
      activeFilePath,
      serializeAtomicDocument({ nodes: keptNodes, trailingNewline: true }),
      curActive.sha256,
    )
  }

  return {
    agentId: options.agentId,
    archivedCount: archivedItemIds.length,
    archivedItemIds,
  }
}

// --- 6. Live Session Historical Recall Block Sanitizer (Dangling Purged Item Guard) ---

export function filterPurgedItemsFromRecallMessages<
  M extends {
    readonly role: string
    readonly source?: unknown
    readonly content: readonly ContentBlock[]
  },
>(
  messages: readonly M[],
  purgedItemIds: ReadonlySet<string>,
  isItemPurged?: (itemId: string, recallAgentId?: string) => boolean,
): M[] {
  if (purgedItemIds.size === 0 && !isItemPurged) return [...messages]
  const checkPurged = (id: string, agentId?: string): boolean =>
    purgedItemIds.has(id) || Boolean(isItemPurged?.(id, agentId))

  const out: M[] = []
  for (const msg of messages) {
    if (msg.role !== 'user') {
      out.push(msg)
      continue
    }
    const src = msg.source as Partial<ApsisMemoryRecallMessageSource> | undefined
    if (src?.kind !== 'apsis:memory-recall' || !Array.isArray(src.itemIds)) {
      out.push(msg)
      continue
    }

    if (!src.itemIds.some(id => checkPurged(id, src.agentId))) {
      out.push(msg)
      continue
    }

    const keptIds = src.itemIds.filter(id => !checkPurged(id, src.agentId))
    if (keptIds.length === 0) {
      // Every recalled item in this historical injection was deleted or forgotten -> omit completely!
      continue
    }

    const rawText = msg.content
      .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
      .map(b => b.text)
      .join('\n')

    const filteredLines = rawText.split('\n').filter(line => {
      const m = /^-\s+\[([mj]_[a-zA-Z0-9_-]+)\b/u.exec(line.trim())
      if (!m?.[1]) return true
      return !checkPurged(m[1], src.agentId)
    })

    const keptBadges = Array.isArray(src.items)
      ? src.items.filter(b => !checkPurged(b.itemId, src.agentId))
      : []
    const prevRef = src.references?.[0]
    const preservedOmitted = Math.max(0, prevRef?.omittedMessages ?? 0)
    const preservedTruncated = Boolean(prevRef?.truncated)

    out.push(
      createUserMessage({
        source: {
          kind: 'apsis:memory-recall',
          form: 'recall',
          references: [
            {
              label: `Long-Term Memory (${String(keptIds.length)})`,
              retainedMessages: keptIds.length,
              omittedMessages: preservedOmitted,
              truncated: preservedTruncated,
            },
          ],
          agentId: src.agentId ?? 'default',
          itemIds: keptIds,
          items: keptBadges,
          ...(src.visibleTo ? { visibleTo: src.visibleTo } : {}),
        },
        content: [{ type: 'text', text: filteredLines.join('\n') }],
      }) as unknown as M,
    )
  }
  return out
}

/**
 * Redact purged/forgotten recall items directly on a live DSH `Session` surface BEFORE `AgentLoop.buildRequest`
 * freezes `options` (`C-P1-02`):
 * - Uses native DSH `surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }` with zero upstream patching;
 * - When all recalled items in a node were purged, replaces that node with an empty `developer/message`
 *   (`content: []`), which DSH `deriveEventMessage()` projects to `null` so it vanishes from LLM requests!
 */
export function redactPurgedRecallNodesOnSession(
  session: Session,
  purgedItemIds: ReadonlySet<string>,
  position?: { readonly turn?: number; readonly step?: number },
  isItemPurged?: (itemId: string, recallAgentId?: string) => boolean,
): number {
  if (purgedItemIds.size === 0 && !isItemPurged) return 0
  const checkPurged = (id: string, agentId?: string): boolean =>
    purgedItemIds.has(id) || Boolean(isItemPurged?.(id, agentId))
  const surface = (session as unknown as { surface?: { nodes?: readonly number[] } }).surface
  const snapshotFn = (session as unknown as { snapshotEvents?: () => readonly SessionEvent[] })
    .snapshotEvents
  const appendFn = (session as unknown as { append?: Session['append'] }).append
  if (!surface || !Array.isArray(surface.nodes) || typeof snapshotFn !== 'function' || typeof appendFn !== 'function') {
    return 0
  }

  let events: readonly SessionEvent[]
  try {
    events = snapshotFn.call(session)
  } catch {
    return 0
  }

  const eventBySeq = new Map<number, SessionEvent>()
  let lastPositiveTurn = 1
  for (const ev of events) {
    eventBySeq.set(Number(ev.seq), ev)
    if (ev.type === 'turn/start' && ev.data && typeof ev.data === 'object') {
      const t = Number((ev.data as { turn?: unknown }).turn ?? 0)
      if (Number.isInteger(t) && t >= 1) lastPositiveTurn = t
    }
  }

  const resolvedTurn = Math.max(1, Math.floor(position?.turn ?? lastPositiveTurn))
  const resolvedStep = Math.max(1, Math.floor(position?.step ?? 1))

  const activeNodes = [...surface.nodes].map(Number)
  let redactedCount = 0

  for (const nodeSeq of activeNodes) {
    const ev = eventBySeq.get(nodeSeq)
    if (!ev || ev.type !== 'user/message' || !ev.data || typeof ev.data !== 'object') continue
    const msg = ev.data as Message
    const src = msg.source as Partial<ApsisMemoryRecallMessageSource> | undefined
    if (src?.kind !== 'apsis:memory-recall' || !Array.isArray(src.itemIds)) continue
    if (!src.itemIds.some(id => checkPurged(id, src.agentId))) continue

    const filtered = filterPurgedItemsFromRecallMessages([msg], purgedItemIds, isItemPurged)
    const seqBranded = SessionSeq(nodeSeq)
    try {
      if (filtered.length === 0) {
        session.append(
          'developer/message',
          {
            turn: resolvedTurn,
            step: resolvedStep,
            message: createDeveloperMessage({
              source: {
                kind: 'apsis:memory-recall-redacted',
              } as unknown as ReturnType<typeof createDeveloperMessage>['source'],
              content: [],
            }),
          },
          {
            surfaceOp: { op: 'replace', startSeq: seqBranded, endSeq: seqBranded },
            sourceEventSeqs: [seqBranded],
          },
        )
      } else {
        const updated = filtered[0]!
        session.append(
          'user/message',
          {
            ...(updated as unknown as ReturnType<typeof createUserMessage>),
            id: (msg as { id: ReturnType<typeof createUserMessage>['id'] }).id,
          },
          {
            surfaceOp: { op: 'replace', startSeq: seqBranded, endSeq: seqBranded },
            sourceEventSeqs: [seqBranded],
          },
        )
      }
      redactedCount += 1
    } catch {
      // Session may be read-only / detached (e.g. unannounced seed); will retry when resumed as live agent
    }
  }

  return redactedCount
}
