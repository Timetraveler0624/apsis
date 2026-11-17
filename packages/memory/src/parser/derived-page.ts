import { generateDeterministicItemId } from './atomic-items.js'
import type { AtomicMemoryItem } from '../types.js'

/**
 * Parser and human-edit diff protector for derived synthesis pages (`cognition/*.md` and `CORE.md`).
 *
 * Dual protection contract (`05_memory_system_design.md` §3.2):
 * 1. Explicit `<!-- pinned --> ... <!-- /pinned -->` blocks survive re-derivation 100% verbatim.
 * 2. Block-level diff against `.snapshots/baseline/<relPath>`: if a user directly edits a `derived_from`
 *    paragraph in an editor (without writing any comment tags), the paragraph is automatically promoted
 *    to `<!-- pinned -->` AND extracted as a `src:manual` atomic item so re-derivation never overwrites human edits.
 */

const PINNED_BLOCK_RE = /^<!--\s*pinned\s*-->\n([\s\S]*?)\n<!--\s*\/pinned\s*-->$/u
const DERIVED_INLINE_RE = /^([\s\S]+?)\s+<!--\s*derived_from:\s*([a-zA-Z0-9_,\s-]+?)\s*-->$/u
const DERIVED_NEWLINE_RE = /^([\s\S]+?)\n<!--\s*derived_from:\s*([a-zA-Z0-9_,\s-]+?)\s*-->$/u

export type DerivedPageBlock =
  | {
      readonly kind: 'heading'
      readonly raw: string
    }
  | {
      readonly kind: 'pinned'
      readonly content: string
    }
  | {
      readonly kind: 'derived'
      readonly content: string
      readonly derivedFrom: readonly string[]
      readonly placement: 'inline' | 'newline'
    }
  | {
      readonly kind: 'freeform'
      readonly content: string
    }

export interface DerivedPageDocument {
  readonly blocks: readonly DerivedPageBlock[]
  readonly trailingNewline: boolean
}

function parseIdList(raw: string): string[] {
  return raw
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
}

export function parseDerivedPage(markdown: string): DerivedPageDocument {
  const normalized = markdown.replace(/\r\n/g, '\n')
  if (normalized.trim().length === 0) {
    return { blocks: [], trailingNewline: normalized.endsWith('\n') }
  }

  const trailingNewline = normalized.endsWith('\n')
  const body = trailingNewline ? normalized.slice(0, -1) : normalized

  // Split by blank lines while keeping multi-line `<!-- pinned --> ... <!-- /pinned -->` intact
  const chunks: string[] = []
  const lines = body.split('\n')
  let buffer: string[] = []
  let insidePinned = false

  const flush = (): void => {
    if (buffer.length > 0) {
      chunks.push(buffer.join('\n'))
      buffer = []
    }
  }

  for (const line of lines) {
    const trimmed = line.trim()
    if (!insidePinned && /^<!--\s*pinned\s*-->$/u.test(trimmed)) {
      flush()
      insidePinned = true
      buffer.push(line)
      continue
    }
    if (insidePinned) {
      buffer.push(line)
      if (/^<!--\s*\/pinned\s*-->$/u.test(trimmed)) {
        insidePinned = false
        flush()
      }
      continue
    }
    if (trimmed === '') {
      flush()
    } else {
      buffer.push(line)
    }
  }
  flush()

  const blocks: DerivedPageBlock[] = chunks.map(chunk => {
    const pinnedMatch = PINNED_BLOCK_RE.exec(chunk)
    if (pinnedMatch && pinnedMatch[1] !== undefined) {
      return {
        kind: 'pinned',
        content: pinnedMatch[1],
      }
    }

    if (/^\s*#/.test(chunk)) {
      return {
        kind: 'heading',
        raw: chunk,
      }
    }

    const derivedNewlineMatch = DERIVED_NEWLINE_RE.exec(chunk)
    if (derivedNewlineMatch?.[1] && derivedNewlineMatch[2]) {
      return {
        kind: 'derived',
        content: derivedNewlineMatch[1],
        derivedFrom: parseIdList(derivedNewlineMatch[2]),
        placement: 'newline',
      }
    }

    const derivedInlineMatch = DERIVED_INLINE_RE.exec(chunk)
    if (derivedInlineMatch?.[1] && derivedInlineMatch[2]) {
      return {
        kind: 'derived',
        content: derivedInlineMatch[1],
        derivedFrom: parseIdList(derivedInlineMatch[2]),
        placement: 'inline',
      }
    }

    return {
      kind: 'freeform',
      content: chunk,
    }
  })

  return {
    blocks,
    trailingNewline,
  }
}

export function serializeDerivedPage(doc: DerivedPageDocument): string {
  if (doc.blocks.length === 0) {
    return doc.trailingNewline ? '\n' : ''
  }

  const parts = doc.blocks.map(block => {
    switch (block.kind) {
      case 'heading':
        return block.raw
      case 'pinned':
        return `<!-- pinned -->\n${block.content}\n<!-- /pinned -->`
      case 'derived': {
        const ids = block.derivedFrom.join(',')
        return block.placement === 'newline'
          ? `${block.content}\n<!-- derived_from: ${ids} -->`
          : `${block.content} <!-- derived_from: ${ids} -->`
      }
      case 'freeform':
        return block.content
    }
  })

  const joined = parts.join('\n\n')
  return doc.trailingNewline ? `${joined}\n` : joined
}

export interface ReconcileDerivedPageEditResult {
  readonly protectedDocument: DerivedPageDocument
  readonly promotedCount: number
  readonly extractedManualItems: readonly AtomicMemoryItem[]
}

/**
 * Compare user-edited derived page against the last system-written baseline snapshot.
 * Any `derived` block modified by the user (or newly added `freeform` paragraph) is automatically
 * wrapped in `<!-- pinned -->` and extracted into `src:manual` atomic items.
 */
export function reconcileDerivedPageManualEdit(
  baselineMarkdown: string | null,
  editedMarkdown: string,
  todayDate: string,
): ReconcileDerivedPageEditResult {
  const editedDoc = parseDerivedPage(editedMarkdown)
  const baselineDoc = baselineMarkdown ? parseDerivedPage(baselineMarkdown) : { blocks: [], trailingNewline: true }

  const baselineDerivedByKey = new Map<string, string>()
  const baselineDerivedInOrder: string[] = []
  const baselineFreeformTexts = new Set<string>()

  for (const block of baselineDoc.blocks) {
    if (block.kind === 'derived') {
      const key = block.derivedFrom.join(',')
      baselineDerivedByKey.set(key, block.content.trim())
      baselineDerivedInOrder.push(block.content.trim())
    } else if (block.kind === 'freeform') {
      baselineFreeformTexts.add(block.content.trim())
    }
  }

  let promotedCount = 0
  const extractedManualItems: AtomicMemoryItem[] = []
  let derivedCursor = 0

  const recordManualExtraction = (content: string): void => {
    const clean = content
      .replace(/^-\s+/, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!clean) return
    extractedManualItems.push({
      id: generateDeterministicItemId(`manual:derived:${clean}`),
      text: clean,
      src: ['manual'],
      since: todayDate,
    })
  }

  const nextBlocks: DerivedPageBlock[] = editedDoc.blocks.map(block => {
    if (block.kind === 'heading' || block.kind === 'pinned') {
      return block
    }

    if (block.kind === 'derived') {
      const key = block.derivedFrom.join(',')
      const expectedText = baselineDerivedByKey.get(key) ?? baselineDerivedInOrder[derivedCursor]
      derivedCursor += 1

      if (expectedText !== undefined && block.content.trim() !== expectedText) {
        promotedCount += 1
        recordManualExtraction(block.content)
        return {
          kind: 'pinned',
          content: block.content,
        }
      }
      return block
    }

    // `freeform`: user either stripped the `<!-- derived_from -->` tag while editing or typed a new paragraph
    if (!baselineFreeformTexts.has(block.content.trim())) {
      promotedCount += 1
      recordManualExtraction(block.content)
      return {
        kind: 'pinned',
        content: block.content,
      }
    }

    return block
  })

  return {
    protectedDocument: {
      blocks: nextBlocks,
      trailingNewline: true,
    },
    promotedCount,
    extractedManualItems,
  }
}
