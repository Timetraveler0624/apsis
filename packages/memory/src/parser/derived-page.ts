import { generateDeterministicItemId } from './atomic-items.js'
import type { AtomicMemoryItem } from '../types.js'

/**
 * Parser and human-edit diff protector for derived synthesis pages (`cognition/*.md` and `CORE.md`).
 */

const PINNED_OPEN_RE = /^<!--\s*pinned(?:\s+id:([^\s<>]+))?\s*-->$/u
const PINNED_CLOSE_RE = /^<!--\s*\/pinned\s*-->$/u
const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})/
const HEADING_LINE_RE = /^\s*#{1,6}\s+\S/u
const DERIVED_INLINE_RE = /^([\s\S]+?)\s+<!--\s*derived_from:\s*([a-zA-Z0-9_,\s-]+?)\s*-->$/u
const DERIVED_NEWLINE_RE = /^([\s\S]+?)\n<!--\s*derived_from:\s*([a-zA-Z0-9_,\s-]+?)\s*-->$/u

export type DerivedPageBlock =
  | {
      readonly kind: 'heading'
      readonly raw: string
      /** True when the heading had no blank line separating it from the next block. */
      readonly compactAfter?: boolean
    }
  | {
      readonly kind: 'code_fence'
      readonly raw: string
    }
  | {
      readonly kind: 'pinned'
      readonly content: string
      readonly itemId?: string
      readonly itemIds?: readonly string[]
    }
  | {
      readonly kind: 'unclosed_pinned'
      readonly raw: string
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

function classifyParagraphChunk(chunk: string): DerivedPageBlock {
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
}

export function parseDerivedPage(markdown: string): DerivedPageDocument {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (normalized.trim().length === 0) {
    return { blocks: [], trailingNewline: normalized.endsWith('\n') }
  }

  const trailingNewline = normalized.endsWith('\n')
  const body = trailingNewline ? normalized.slice(0, -1) : normalized
  const lines = body.split('\n')

  const blocks: DerivedPageBlock[] = []
  let paragraphBuf: string[] = []

  const flushParagraph = (): void => {
    if (paragraphBuf.length > 0) {
      blocks.push(classifyParagraphChunk(paragraphBuf.join('\n')))
      paragraphBuf = []
    }
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()

    // 1. Fenced code block (` ``` ` or `~~~`) — kept atomic even across internal blank lines or `#` comments
    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch?.[2]) {
      flushParagraph()
      const marker = fenceMatch[2]
      const ch = marker[0] as '`' | '~'
      const len = marker.length
      const fenceLines: string[] = [line]
      i += 1
      while (i < lines.length) {
        const inner = lines[i]!
        fenceLines.push(inner)
        const closeMatch = FENCE_OPEN_RE.exec(inner)
        if (
          closeMatch?.[2] &&
          closeMatch[2][0] === ch &&
          closeMatch[2].length >= len &&
          inner.trim() === closeMatch[2]
        ) {
          i += 1
          break
        }
        i += 1
      }
      blocks.push({ kind: 'code_fence', raw: fenceLines.join('\n') })
      continue
    }

    // 2. Explicit `<!-- pinned [id:...] -->` block — verify matching close before next pinned or EOF
    const pinnedOpen = PINNED_OPEN_RE.exec(trimmed)
    if (pinnedOpen) {
      flushParagraph()
      const rawIdList = pinnedOpen[1] ? parseIdList(pinnedOpen[1]) : []
      const firstId = rawIdList[0]
      let closeIdx = -1
      for (let j = i + 1; j < lines.length; j += 1) {
        const probe = lines[j]!.trim()
        if (PINNED_CLOSE_RE.test(probe)) {
          closeIdx = j
          break
        }
        if (PINNED_OPEN_RE.test(probe)) {
          break
        }
      }

      if (closeIdx !== -1) {
        const innerContent = lines.slice(i + 1, closeIdx).join('\n')
        blocks.push({
          kind: 'pinned',
          content: innerContent,
          ...(firstId ? { itemId: firstId } : {}),
          ...(rawIdList.length > 0 ? { itemIds: rawIdList } : {}),
        })
        i = closeIdx + 1
        continue
      }

      // Unclosed `<!-- pinned -->`: preserve up to next `<!-- pinned` or blank boundary without corrupting rest of doc
      const unclosedLines: string[] = [line]
      i += 1
      while (i < lines.length && lines[i]!.trim() !== '' && !PINNED_OPEN_RE.test(lines[i]!.trim())) {
        unclosedLines.push(lines[i]!)
        i += 1
      }
      blocks.push({ kind: 'unclosed_pinned', raw: unclosedLines.join('\n') })
      continue
    }

    // 3. Blank line flushes current paragraph
    if (trimmed === '') {
      flushParagraph()
      i += 1
      continue
    }

    // 4. Standalone Markdown heading line (never swallows an adjacent non-blank paragraph!)
    if (HEADING_LINE_RE.test(line)) {
      flushParagraph()
      const nextLine = lines[i + 1]
      const compactAfter = nextLine !== undefined && nextLine.trim() !== ''
      blocks.push({
        kind: 'heading',
        raw: line,
        ...(compactAfter ? { compactAfter: true } : {}),
      })
      i += 1
      continue
    }

    // 5. Ordinary / derived paragraph line
    paragraphBuf.push(line)
    i += 1
  }

  flushParagraph()

  return {
    blocks,
    trailingNewline,
  }
}

export function serializeDerivedPage(doc: DerivedPageDocument): string {
  if (doc.blocks.length === 0) {
    return doc.trailingNewline ? '\n' : ''
  }

  let out = ''
  for (let idx = 0; idx < doc.blocks.length; idx += 1) {
    const block = doc.blocks[idx]!
    let rendered = ''
    switch (block.kind) {
      case 'heading':
        rendered = block.raw
        break
      case 'code_fence':
        rendered = block.raw
        break
      case 'pinned': {
        const ids =
          block.itemIds && block.itemIds.length > 0
            ? block.itemIds.join(',')
            : block.itemId ?? ''
        const openTag = ids ? `<!-- pinned id:${ids} -->` : '<!-- pinned -->'
        rendered = `${openTag}\n${block.content}\n<!-- /pinned -->`
        break
      }
      case 'unclosed_pinned':
        rendered = block.raw
        break
      case 'derived': {
        const ids = block.derivedFrom.join(',')
        rendered =
          block.placement === 'newline'
            ? `${block.content}\n<!-- derived_from: ${ids} -->`
            : `${block.content} <!-- derived_from: ${ids} -->`
        break
      }
      case 'freeform':
        rendered = block.content
        break
    }

    if (idx === 0) {
      out += rendered
    } else {
      const prev = doc.blocks[idx - 1]!
      const sep = prev.kind === 'heading' && prev.compactAfter ? '\n' : '\n\n'
      out += `${sep}${rendered}`
    }
  }

  return doc.trailingNewline ? `${out}\n` : out
}

export interface ReconcileDerivedPageEditResult {
  readonly protectedDocument: DerivedPageDocument
  readonly promotedCount: number
  readonly updatedPinnedCount: number
  readonly malformedPinnedCount: number
  readonly extractedManualItems: readonly AtomicMemoryItem[]
  /** Keys (`id1,id2`) of baseline `derived` blocks explicitly deleted by the user (negative signal for Dreaming). */
  readonly deletedDerivedKeys: readonly string[]
}

/**
 * Compare user-edited derived page against the last system-written baseline snapshot:
 * - Edited `derived` or new `freeform` blocks are wrapped in `<!-- pinned id:m_... -->` & extracted as manual items;
 * - Re-edited `<!-- pinned id:m_... -->` blocks update their linked manual item text in-place;
 * - Deleted `derived` blocks emit `deletedDerivedKeys` so Dreaming suppresses re-generating them;
 * - Fenced code blocks and unclosed `<!-- pinned -->` blocks are preserved safely without corruption.
 */
export function reconcileDerivedPageManualEdit(
  baselineMarkdown: string | null,
  editedMarkdown: string,
  todayDate: string,
): ReconcileDerivedPageEditResult {
  const editedDoc = parseDerivedPage(editedMarkdown)
  const baselineDoc = baselineMarkdown
    ? parseDerivedPage(baselineMarkdown)
    : { blocks: [], trailingNewline: true }

  const baselineDerivedByKey = new Map<string, string>()
  const baselineDerivedKeysInOrder: string[] = []
  const baselinePinnedByKey = new Map<string, string>()
  const baselineFreeformTexts = new Set<string>()

  for (const block of baselineDoc.blocks) {
    if (block.kind === 'derived') {
      const key = block.derivedFrom.join(',')
      baselineDerivedByKey.set(key, block.content.trim())
      baselineDerivedKeysInOrder.push(key)
    } else if (block.kind === 'pinned') {
      const pinKey = (block.itemIds && block.itemIds.length > 0
        ? block.itemIds
        : block.itemId
          ? [block.itemId]
          : []
      ).join(',')
      if (pinKey) {
        baselinePinnedByKey.set(pinKey, block.content.trim())
      }
    } else if (block.kind === 'freeform') {
      baselineFreeformTexts.add(block.content.trim())
    }
  }

  let promotedCount = 0
  let updatedPinnedCount = 0
  let malformedPinnedCount = 0
  const extractedManualItems: AtomicMemoryItem[] = []
  const accountedDerivedKeys = new Set<string>()
  let derivedCursor = 0

  /**
   * Extract manual items from a prose or Markdown bullet-list block (`R-P1-2`):
   * multi-line `- a\n- b` lists split into separate atomic items instead of collapsing into `a - b`!
   */
  const extractItemsFromBlockContent = (
    content: string,
    existingIds: readonly string[] = [],
  ): AtomicMemoryItem[] => {
    const nonEmptyLines = content
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
    const isBulletList =
      nonEmptyLines.length > 0 && nonEmptyLines.every(l => /^[-*+]\s+\S/u.test(l))

    const segments = isBulletList
      ? nonEmptyLines.map(l => l.replace(/^[-*+]\s+/u, '').trim())
      : [content.replace(/^[-*+]\s+/u, '').replace(/\s+/g, ' ').trim()]

    const items: AtomicMemoryItem[] = []
    for (let idx = 0; idx < segments.length; idx += 1) {
      const clean = segments[idx]!.replace(/\s+/g, ' ').trim()
      if (!clean) continue
      const id = existingIds[idx] ?? generateDeterministicItemId(`manual:derived:${clean}`)
      items.push({
        id,
        text: clean,
        src: ['manual'],
        since: todayDate,
      })
    }
    return items
  }

  const nextBlocks: DerivedPageBlock[] = editedDoc.blocks.map(block => {
    if (block.kind === 'heading' || block.kind === 'code_fence') {
      return block
    }

    if (block.kind === 'unclosed_pinned') {
      malformedPinnedCount += 1
      return block
    }

    if (block.kind === 'pinned') {
      const curIds =
        block.itemIds && block.itemIds.length > 0
          ? block.itemIds
          : block.itemId
            ? [block.itemId]
            : []
      const pinKey = curIds.join(',')
      if (pinKey) {
        const prevPinnedText = baselinePinnedByKey.get(pinKey)
        if (prevPinnedText !== undefined && prevPinnedText !== block.content.trim()) {
          const items = extractItemsFromBlockContent(block.content, curIds)
          if (items.length > 0) {
            updatedPinnedCount += 1
            extractedManualItems.push(...items)
            const nextIds = items.map(i => i.id)
            return {
              kind: 'pinned',
              content: block.content,
              itemId: nextIds[0]!,
              itemIds: nextIds,
            }
          }
        }
      }
      return block
    }

    if (block.kind === 'derived') {
      const key = block.derivedFrom.join(',')
      accountedDerivedKeys.add(key)
      const fallbackKey = baselineDerivedKeysInOrder[derivedCursor]
      const expectedText =
        baselineDerivedByKey.get(key) ??
        (fallbackKey ? baselineDerivedByKey.get(fallbackKey) : undefined)
      derivedCursor += 1

      if (expectedText !== undefined && block.content.trim() !== expectedText) {
        promotedCount += 1
        const items = extractItemsFromBlockContent(block.content)
        extractedManualItems.push(...items)
        const ids = items.map(i => i.id)
        return {
          kind: 'pinned',
          content: block.content,
          ...(ids[0] ? { itemId: ids[0], itemIds: ids } : {}),
        }
      }
      return block
    }

    // `freeform`: user either stripped the `<!-- derived_from -->` tag while editing or typed a new paragraph / list
    if (!baselineFreeformTexts.has(block.content.trim())) {
      promotedCount += 1
      const items = extractItemsFromBlockContent(block.content)
      extractedManualItems.push(...items)
      const ids = items.map(i => i.id)
      return {
        kind: 'pinned',
        content: block.content,
        ...(ids[0] ? { itemId: ids[0], itemIds: ids } : {}),
      }
    }

    return block
  })

  const deletedDerivedKeys: string[] = []
  for (const key of baselineDerivedByKey.keys()) {
    if (!accountedDerivedKeys.has(key)) {
      deletedDerivedKeys.push(key)
    }
  }

  return {
    protectedDocument: {
      blocks: nextBlocks,
      trailingNewline: true,
    },
    promotedCount,
    updatedPinnedCount,
    malformedPinnedCount,
    extractedManualItems,
    deletedDerivedKeys,
  }
}
