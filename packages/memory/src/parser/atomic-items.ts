import { createHash } from 'node:crypto'
import type { AtomicMemoryItem, MemorySourceKind } from '../types.js'

const INVALID_BADGE = '[已失效] '
const TRAILING_COMMENT_RE = /^(-\s+)(\[已失效\]\s+)?(.+?)\s+<!--\s*(id:[^<>]+?)\s*-->\s*$/u
const UNTAGGED_BULLET_RE = /^(-\s+)(.+?)\s*$/u
const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})/

const KNOWN_META_KEYS = new Set(['id', 'src', 'proof', 'since', 'supersedes', 'invalid_at'])

export type AtomicDocNode =
  | {
      readonly kind: 'atomic'
      readonly item: AtomicMemoryItem
      readonly explicitProof: boolean
    }
  | {
      readonly kind: 'untagged_bullet'
      readonly text: string
      /** Preserved when a bullet line carried a partial comment like `<!-- id:m_abc -->` missing `src`/`since`. */
      readonly existingId?: string
      readonly partialSrc?: readonly string[]
      readonly partialSince?: string
      readonly partialExtraMeta?: Readonly<Record<string, string>>
      readonly rawLine?: string
    }
  | {
      readonly kind: 'raw'
      readonly line: string
    }

export interface AtomicMarkdownDocument {
  readonly nodes: readonly AtomicDocNode[]
  readonly trailingNewline: boolean
}

/**
 * Generate a 40-bit (`10` hex chars) deterministic item ID (`m_<10hex>`),
 * keeping birthday-paradox collision probability negligible well past 100k items.
 */
export function generateDeterministicItemId(seedText: string): string {
  const hex = createHash('sha256').update(seedText, 'utf8').digest('hex').slice(0, 10)
  return `m_${hex}`
}

export function classifyMemorySourceKind(srcList: readonly string[]): MemorySourceKind {
  const first = srcList[0] ?? 'manual'
  if (first === 'solo') return 'solo'
  if (first === 'manual') return 'manual'
  if (first.startsWith('import_')) return 'import'
  if (first.startsWith('s_')) return 'session'
  return 'manual'
}

function parsePartialCommentTokens(metaBody: string): {
  readonly id: string
  readonly src: readonly string[]
  readonly proof?: number
  readonly explicitProof: boolean
  readonly since: string
  readonly supersedes?: string
  readonly invalidAt?: string
  readonly extraMeta: Readonly<Record<string, string>>
} {
  const kvPairs = metaBody.split(/\s+/)
  let id = ''
  let src: string[] = []
  let proof: number | undefined
  let explicitProof = false
  let since = ''
  let supersedes: string | undefined
  let invalidAt: string | undefined
  const extraMeta: Record<string, string> = {}

  for (const token of kvPairs) {
    const colonIdx = token.indexOf(':')
    if (colonIdx <= 0) continue
    const key = token.slice(0, colonIdx)
    const val = token.slice(colonIdx + 1)
    if (!val) continue

    switch (key) {
      case 'id':
        id = val
        break
      case 'src':
        src = val
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)
        break
      case 'proof': {
        const num = Number(val)
        if (Number.isInteger(num) && num >= 1) {
          proof = num
          explicitProof = true
        }
        break
      }
      case 'since':
        since = val
        break
      case 'supersedes':
        supersedes = val
        break
      case 'invalid_at':
        invalidAt = val
        break
      default:
        if (!KNOWN_META_KEYS.has(key)) {
          extraMeta[key] = val
        }
        break
    }
  }

  return {
    id,
    src,
    ...(proof === undefined ? {} : { proof }),
    explicitProof,
    since,
    ...(supersedes === undefined ? {} : { supersedes }),
    ...(invalidAt === undefined ? {} : { invalidAt }),
    extraMeta,
  }
}

export function parseAtomicItemLine(line: string): {
  readonly item: AtomicMemoryItem
  readonly explicitProof: boolean
} | null {
  const match = TRAILING_COMMENT_RE.exec(line)
  if (!match) return null

  const hasInvalidPrefix = Boolean(match[2])
  const bodyText = (match[3] ?? '').trim()
  const metaBody = (match[4] ?? '').trim()
  if (!bodyText) return null

  const parsed = parsePartialCommentTokens(metaBody)
  if (!parsed.id || parsed.src.length === 0 || !parsed.since) {
    return null
  }

  const hasExtra = Object.keys(parsed.extraMeta).length > 0

  return {
    item: {
      id: parsed.id,
      text: bodyText,
      src: parsed.src,
      ...(parsed.proof === undefined ? {} : { proof: parsed.proof }),
      since: parsed.since,
      ...(parsed.supersedes === undefined ? {} : { supersedes: parsed.supersedes }),
      ...(parsed.invalidAt !== undefined
        ? { invalidAt: parsed.invalidAt }
        : hasInvalidPrefix
          ? { invalidAt: parsed.since }
          : {}),
      ...(hasExtra ? { extraMeta: parsed.extraMeta } : {}),
    },
    explicitProof: parsed.explicitProof,
  }
}

export function serializeAtomicItemLine(item: AtomicMemoryItem, includeProofWhenOne = false): string {
  const prefix = item.invalidAt ? `- ${INVALID_BADGE}` : '- '
  const metaTokens: string[] = [`id:${item.id}`, `src:${item.src.join(',')}`]

  if (item.proof !== undefined && (item.proof > 1 || includeProofWhenOne)) {
    metaTokens.push(`proof:${String(item.proof)}`)
  }
  metaTokens.push(`since:${item.since}`)
  if (item.supersedes) {
    metaTokens.push(`supersedes:${item.supersedes}`)
  }
  if (item.invalidAt) {
    metaTokens.push(`invalid_at:${item.invalidAt}`)
  }
  if (item.extraMeta) {
    for (const [k, v] of Object.entries(item.extraMeta)) {
      if (!KNOWN_META_KEYS.has(k) && v) {
        metaTokens.push(`${k}:${v}`)
      }
    }
  }

  const sanitizedText = item.text.replace(/\r?\n/g, ' ').trim()
  return `${prefix}${sanitizedText} <!-- ${metaTokens.join(' ')} -->`
}

export function parseAtomicDocument(markdown: string): AtomicMarkdownDocument {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (normalized.length === 0) {
    return { nodes: [], trailingNewline: false }
  }

  const trailingNewline = normalized.endsWith('\n')
  const body = trailingNewline ? normalized.slice(0, -1) : normalized
  const lines = body.split('\n')

  let activeFence: { readonly char: '`' | '~'; readonly len: number } | null = null

  const nodes: AtomicDocNode[] = lines.map(line => {
    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch?.[2]) {
      const marker = fenceMatch[2]
      const ch = marker[0] as '`' | '~'
      if (!activeFence) {
        activeFence = { char: ch, len: marker.length }
        return { kind: 'raw', line }
      }
      if (activeFence.char === ch && marker.length >= activeFence.len && line.trim() === marker) {
        activeFence = null
        return { kind: 'raw', line }
      }
    }

    if (activeFence) {
      return { kind: 'raw', line }
    }

    const parsedAtomic = parseAtomicItemLine(line)
    if (parsedAtomic) {
      return {
        kind: 'atomic',
        item: parsedAtomic.item,
        explicitProof: parsedAtomic.explicitProof,
      }
    }

    // Preserve explicit `id:m_...` on incomplete metadata comments (e.g. `- 喜欢猫 <!-- id:m_abc -->`)
    // instead of duplicating a second trailing comment on normalization!
    const partialMatch = TRAILING_COMMENT_RE.exec(line)
    if (partialMatch?.[3] && partialMatch[4]) {
      const partial = parsePartialCommentTokens(partialMatch[4])
      if (partial.id) {
        const cleanBody = partialMatch[2]
          ? `[已失效] ${partialMatch[3].trim()}`
          : partialMatch[3].trim()
        return {
          kind: 'untagged_bullet',
          text: cleanBody,
          existingId: partial.id,
          ...(partial.src.length > 0 ? { partialSrc: partial.src } : {}),
          ...(partial.since ? { partialSince: partial.since } : {}),
          ...(Object.keys(partial.extraMeta).length > 0
            ? { partialExtraMeta: partial.extraMeta }
            : {}),
          rawLine: line,
        }
      }
    }

    const bulletMatch = UNTAGGED_BULLET_RE.exec(line)
    if (bulletMatch && bulletMatch[2] && !bulletMatch[2].startsWith('<!--')) {
      return {
        kind: 'untagged_bullet',
        text: bulletMatch[2].trim(),
      }
    }

    return {
      kind: 'raw',
      line,
    }
  })

  return {
    nodes,
    trailingNewline,
  }
}

export function serializeAtomicDocument(doc: AtomicMarkdownDocument): string {
  if (doc.nodes.length === 0) {
    return doc.trailingNewline ? '\n' : ''
  }

  const lines = doc.nodes.map(node => {
    switch (node.kind) {
      case 'atomic':
        return serializeAtomicItemLine(node.item, node.explicitProof)
      case 'untagged_bullet':
        return node.rawLine ?? `- ${node.text}`
      case 'raw':
        return node.line
    }
  })

  return doc.trailingNewline ? `${lines.join('\n')}\n` : lines.join('\n')
}

export interface NormalizeManualBulletsResult {
  readonly doc: AtomicMarkdownDocument
  readonly newlyTaggedItems: readonly AtomicMemoryItem[]
}

/**
 * Assign deterministic `id:m_<10hex>` and `src:manual` to freehand bullet items
 * without HTML metadata comments (or fill missing `src`/`since` while preserving existing `id`),
 * respecting an optional cross-file `usedIds` set.
 */
export function normalizeUntaggedBullets(
  doc: AtomicMarkdownDocument,
  options: {
    readonly defaultDate: string
    readonly defaultSrc?: string
    readonly fileSeed?: string
    readonly usedIds?: Set<string>
  },
): NormalizeManualBulletsResult {
  const usedIds = options.usedIds ?? new Set<string>()
  for (const node of doc.nodes) {
    if (node.kind === 'atomic') {
      usedIds.add(node.item.id)
    }
  }

  const newlyTaggedItems: AtomicMemoryItem[] = []
  const srcTag = options.defaultSrc ?? 'manual'
  const filePrefix = options.fileSeed ? `${options.fileSeed}:` : ''

  const nextNodes: AtomicDocNode[] = doc.nodes.map((node, lineIdx) => {
    if (node.kind !== 'untagged_bullet') return node

    let candidateId: string
    if (node.existingId && !usedIds.has(node.existingId)) {
      candidateId = node.existingId
    } else {
      candidateId = generateDeterministicItemId(`${srcTag}:${filePrefix}${node.text}`)
      let salt = 1
      while (usedIds.has(candidateId)) {
        candidateId = generateDeterministicItemId(
          `${srcTag}:${filePrefix}${String(lineIdx)}:${String(salt)}:${node.text}`,
        )
        salt += 1
      }
    }
    usedIds.add(candidateId)

    const cleanText = node.text.startsWith('[已失效]')
      ? node.text.replace(/^\[已失效\]\s*/, '').trim()
      : node.text
    const isInvalid = node.text.startsWith('[已失效]')

    const item: AtomicMemoryItem = {
      id: candidateId,
      text: cleanText,
      src: node.partialSrc && node.partialSrc.length > 0 ? node.partialSrc : [srcTag],
      since: node.partialSince || options.defaultDate,
      ...(isInvalid ? { invalidAt: node.partialSince || options.defaultDate } : {}),
      ...(node.partialExtraMeta ? { extraMeta: node.partialExtraMeta } : {}),
    }
    newlyTaggedItems.push(item)

    return {
      kind: 'atomic',
      item,
      explicitProof: false,
    }
  })

  return {
    doc: {
      nodes: nextNodes,
      trailingNewline: doc.trailingNewline || nextNodes.length > 0,
    },
    newlyTaggedItems,
  }
}

export function extractAtomicItems(
  doc: AtomicMarkdownDocument,
  options: { readonly includeInvalidated?: boolean } = {},
): AtomicMemoryItem[] {
  const includeInvalidated = options.includeInvalidated ?? true
  const out: AtomicMemoryItem[] = []
  for (const node of doc.nodes) {
    if (node.kind !== 'atomic') continue
    if (!includeInvalidated && node.item.invalidAt !== undefined) continue
    out.push(node.item)
  }
  return out
}

export function appendAtomicItems(
  doc: AtomicMarkdownDocument,
  newItems: readonly AtomicMemoryItem[],
): AtomicMarkdownDocument {
  if (newItems.length === 0) return doc
  const existingIds = new Set(extractAtomicItems(doc).map(i => i.id))
  const additions: AtomicDocNode[] = []

  for (const item of newItems) {
    if (existingIds.has(item.id)) continue
    existingIds.add(item.id)
    additions.push({
      kind: 'atomic',
      item,
      explicitProof: item.proof !== undefined && item.proof > 1,
    })
  }

  return {
    nodes: [...doc.nodes, ...additions],
    trailingNewline: true,
  }
}

/**
 * Update existing atomic items in-place by `id` (or append when not yet present).
 * Used when a user re-edits a `<!-- pinned id:m_... -->` paragraph on a derived page.
 */
export function upsertAtomicItemsById(
  doc: AtomicMarkdownDocument,
  items: readonly AtomicMemoryItem[],
): AtomicMarkdownDocument {
  if (items.length === 0) return doc
  const byId = new Map(items.map(i => [i.id, i]))
  const matched = new Set<string>()

  const nextNodes: AtomicDocNode[] = doc.nodes.map(node => {
    if (node.kind !== 'atomic') return node
    const replacement = byId.get(node.item.id)
    if (!replacement) return node
    matched.add(node.item.id)
    return {
      kind: 'atomic',
      item: {
        ...node.item,
        text: replacement.text,
        since: replacement.since,
      },
      explicitProof: node.explicitProof,
    }
  })

  for (const item of items) {
    if (matched.has(item.id)) continue
    nextNodes.push({
      kind: 'atomic',
      item,
      explicitProof: item.proof !== undefined && item.proof > 1,
    })
  }

  return {
    nodes: nextNodes,
    trailingNewline: true,
  }
}
