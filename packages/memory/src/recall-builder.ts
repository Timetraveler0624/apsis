import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { parseGrowthProposalRecords } from './growth-cards.js'
import { sanitizeSecrets } from './sanitizer.js'
import { extractAtomicItems, parseAtomicDocument } from './parser/atomic-items.js'
import type {
  ApsisMemoryRecallMessageSource,
  GrowthProposalSummary,
  RecalledItemSummary,
} from './types.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'apsis:memory-recall': ApsisMemoryRecallMessageSource
  }
}

export interface BuildRecallUserMessageInput {
  readonly agentId: string
  readonly hits: readonly RecalledItemSummary[]
  readonly timedOut?: boolean
  readonly totalCandidates?: number
  readonly maxChars?: number
  readonly visibleTo?: string
}

/**
 * Construct a DSH `UserMessage` carrying `source: { kind: 'apsis:memory-recall', form: 'recall', references: [...], items: [...] }`.
 * - Satisfies `ui-chat/ContextBody.tsx` strict 4-field `references` contract (`label`, `retainedMessages`,
 *   `omittedMessages`, `truncated`) so native UI renders a clean collapsible recall row without any client patch.
 * - Persists rich per-item provenance (`itemId`, `sinceDate`, `sourceKind`, `category`) directly in `source.items`
 *   so Phase 4 UI renders badges straight from session history without bloating global snapshots (`Target 4.2`).
 */
export function buildMemoryRecallUserMessage(input: BuildRecallUserMessageInput): UserMessage {
  if (input.timedOut && input.hits.length === 0) {
    return createUserMessage({
      source: {
        kind: 'apsis:memory-recall',
        form: 'recall',
        references: [
          {
            label: 'Long-Term Memory (timeout)',
            retainedMessages: 0,
            omittedMessages: 0,
            truncated: true,
          },
        ],
        agentId: input.agentId,
        itemIds: [],
        items: [],
        ...(input.visibleTo ? { visibleTo: input.visibleTo } : {}),
      },
      content: [{ type: 'text', text: '<apsis-memory-recall status="timeout">\n</apsis-memory-recall>' }],
    })
  }

  const maxChars = Math.max(200, input.maxChars ?? 1800)
  const lines: string[] = []
  let charCount = 0
  let truncated = false
  const keptHits: RecalledItemSummary[] = []

  // Keep atomic line/character limits independent of the single optional narrative excerpt.
  const journal = input.hits.find(hit => hit.category === 'journal')
  for (const hit of input.hits) {
    if (hit.category === 'journal') continue
    const scopeTag = hit.category === 'shared_facts' ? ' · shared' : ''
    const line = `- [${hit.itemId}${scopeTag} · since:${hit.sinceDate}] ${hit.textPreview}`
    if (charCount + line.length > maxChars && keptHits.length > 0) {
      truncated = true
      break
    }
    lines.push(line)
    keptHits.push(hit)
    charCount += line.length + 1
  }

  if (journal) {
    const text = sanitizeSecrets(journal.textPreview).sanitizedText
      .replace(/<\/?apsis-memory-[^>]*>/giu, '').replace(/\s+/gu, ' ').trim()
    const excerpt = Array.from(text).slice(0, 240).join('')
    if (excerpt) {
      lines.push(`- [${journal.itemId} · journal · ${journal.sinceDate}] ${excerpt}`)
      keptHits.push(journal)
      if (excerpt !== text) truncated = true
    }
  }

  const totalCandidates = Math.max(keptHits.length, input.totalCandidates ?? input.hits.length)
  const omittedMessages = Math.max(0, totalCandidates - keptHits.length)

  const openTag =
    omittedMessages > 0 || truncated
      ? `<apsis-memory-recall omitted="${String(omittedMessages)}">`
      : '<apsis-memory-recall>'
  const body = `${openTag}\n${lines.join('\n')}\n</apsis-memory-recall>`

  return createUserMessage({
    source: {
      kind: 'apsis:memory-recall',
      form: 'recall',
      references: [
        {
          label: `Long-Term Memory (${String(keptHits.length)})`,
          retainedMessages: keptHits.length,
          omittedMessages,
          truncated,
        },
      ],
      agentId: input.agentId,
      itemIds: keptHits.map(h => h.itemId),
      items: keptHits.map(h => ({
        itemId: h.itemId,
        sinceDate: h.sinceDate,
        sourceKind: h.sourceKind,
        category: h.category,
      })),
      ...(input.visibleTo ? { visibleTo: input.visibleTo } : {}),
    },
    content: [{ type: 'text', text: body }],
  })
}

/**
 * Zero-cost micro-summary derived from active `src:solo` items created since `lastSeenDate`.
 */
export function buildSoloAwayMicroSummary(
  experiencesMarkdown: string,
  lastSeenDate?: string,
): string | null {
  if (!experiencesMarkdown.trim()) return null
  const items = extractAtomicItems(parseAtomicDocument(experiencesMarkdown), {
    includeInvalidated: false,
  })
  const soloItems = items.filter(item => {
    if (!item.src.includes('solo')) return false
    if (lastSeenDate && item.since < lastSeenDate) return false
    return true
  })

  if (soloItems.length === 0) return null
  const latest = soloItems.slice(-2).map(i => i.text)
  return latest.join('；')
}

export function parseGrowthProposalsMarkdown(markdown: string): GrowthProposalSummary[] {
  return parseGrowthProposalRecords(markdown)
}
