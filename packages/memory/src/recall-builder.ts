import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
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
  const maxChars = Math.max(200, input.maxChars ?? 1800)
  const lines: string[] = []
  let charCount = 0
  let truncated = false
  const keptHits: RecalledItemSummary[] = []

  for (const hit of input.hits) {
    const line = `- [${hit.itemId} · since:${hit.sinceDate}] ${hit.textPreview}`
    if (charCount + line.length > maxChars && keptHits.length > 0) {
      truncated = true
      break
    }
    lines.push(line)
    keptHits.push(hit)
    charCount += line.length + 1
  }

  const totalCandidates = Math.max(keptHits.length, input.totalCandidates ?? input.hits.length)
  const omittedMessages = Math.max(0, totalCandidates - keptHits.length)

  const body = `<apsis-memory-recall>\n${lines.join('\n')}\n</apsis-memory-recall>`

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

const PROPOSAL_HEADING_RE = /^##\s+\[(pending|accepted|rejected)\]\s+`([^`]+)`\s+·\s+(.+)$/iu
const PROPOSAL_META_RE = /^<!--\s*proposal\s+direction:(agent_to_user|user_to_agent)\s+created_at:([^\s]+)(?:\s+src:([^\s]+))?\s*-->$/u

export function parseGrowthProposalsMarkdown(markdown: string): GrowthProposalSummary[] {
  const lines = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n')
  const proposals: GrowthProposalSummary[] = []

  let i = 0
  while (i < lines.length) {
    const head = PROPOSAL_HEADING_RE.exec((lines[i] ?? '').trim())
    if (!head) {
      i += 1
      continue
    }

    const status = (head[1]?.toLowerCase() ?? 'pending') as GrowthProposalSummary['status']
    const id = head[2] ?? ''
    const title = (head[3] ?? '').trim()
    i += 1

    let direction: GrowthProposalSummary['direction'] = 'agent_to_user'
    let createdAt = new Date(0).toISOString()
    let evidenceSrc: string[] = []
    const bodyLines: string[] = []

    while (i < lines.length && !PROPOSAL_HEADING_RE.test((lines[i] ?? '').trim())) {
      const line = (lines[i] ?? '').trim()
      const meta = PROPOSAL_META_RE.exec(line)
      if (meta) {
        direction = (meta[1] ?? 'agent_to_user') as GrowthProposalSummary['direction']
        createdAt = meta[2] ?? createdAt
        if (meta[3]) {
          evidenceSrc = meta[3].split(',').filter(Boolean)
        }
      } else if (line && !line.startsWith('#')) {
        bodyLines.push(line)
      }
      i += 1
    }

    if (id && title) {
      proposals.push({
        id,
        direction,
        status,
        createdAt,
        title,
        summary: bodyLines.join(' ').slice(0, 240),
        evidenceSrc,
      })
    }
  }

  return proposals
}
