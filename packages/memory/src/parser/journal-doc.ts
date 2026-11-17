/**
 * Paragraph-level narrative journal parser (`journal/YYYY-MM-DD.md`).
 * Every narrative paragraph carries a trailing `<!-- src:s_42#t8-12 -->` or `<!-- src:solo -->` comment
 * so deleting a single session cleanly strips only its paragraphs without harming the rest of the day's journal.
 */

const INLINE_END_SRC_RE = /^(.*?)\s*<!--\s*src:([^\s<>]+)\s*-->\s*$/su
const STANDALONE_SRC_LINE_RE = /^<!--\s*src:([^\s<>]+)\s*-->\s*$/u

export type JournalBlock =
  | {
      readonly kind: 'heading'
      readonly rawBlock: string
    }
  | {
      readonly kind: 'paragraph'
      readonly text: string
      readonly src?: string
      /** Preserves whether `<!-- src:... -->` stood on its own trailing line vs inline at paragraph end. */
      readonly commentPlacement: 'inline' | 'newline' | 'none'
    }

export interface JournalDocument {
  readonly blocks: readonly JournalBlock[]
  readonly trailingNewline: boolean
}

export function parseJournalDocument(markdown: string): JournalDocument {
  const normalized = markdown.replace(/\r\n/g, '\n')
  if (normalized.trim().length === 0) {
    return { blocks: [], trailingNewline: normalized.endsWith('\n') }
  }

  const trailingNewline = normalized.endsWith('\n')
  const trimmedEnd = trailingNewline ? normalized.slice(0, -1) : normalized
  const rawChunks = trimmedEnd.split(/\n{2,}/)

  const blocks: JournalBlock[] = rawChunks.map(chunk => {
    if (/^\s*#/.test(chunk)) {
      return { kind: 'heading', rawBlock: chunk }
    }

    const lines = chunk.split('\n')
    const lastLine = lines[lines.length - 1] ?? ''
    const standaloneMatch = lines.length >= 2 ? STANDALONE_SRC_LINE_RE.exec(lastLine) : null
    if (standaloneMatch?.[1]) {
      return {
        kind: 'paragraph',
        text: lines.slice(0, -1).join('\n'),
        src: standaloneMatch[1],
        commentPlacement: 'newline',
      }
    }

    const inlineMatch = INLINE_END_SRC_RE.exec(chunk)
    if (inlineMatch?.[1] && inlineMatch[2]) {
      return {
        kind: 'paragraph',
        text: inlineMatch[1],
        src: inlineMatch[2],
        commentPlacement: 'inline',
      }
    }

    return {
      kind: 'paragraph',
      text: chunk,
      commentPlacement: 'none',
    }
  })

  return {
    blocks,
    trailingNewline,
  }
}

export function serializeJournalDocument(doc: JournalDocument): string {
  if (doc.blocks.length === 0) {
    return doc.trailingNewline ? '\n' : ''
  }

  const serializedBlocks = doc.blocks.map(block => {
    if (block.kind === 'heading') {
      return block.rawBlock
    }
    if (!block.src || block.commentPlacement === 'none') {
      return block.text
    }
    if (block.commentPlacement === 'newline') {
      return `${block.text}\n<!-- src:${block.src} -->`
    }
    return `${block.text} <!-- src:${block.src} -->`
  })

  const joined = serializedBlocks.join('\n\n')
  return doc.trailingNewline ? `${joined}\n` : joined
}

export function appendJournalParagraph(
  doc: JournalDocument,
  options: {
    readonly dateHeader?: string
    readonly text: string
    readonly src: string
    readonly placement?: 'inline' | 'newline'
  },
): JournalDocument {
  const blocks = [...doc.blocks]
  if (blocks.length === 0 && options.dateHeader) {
    blocks.push({
      kind: 'heading',
      rawBlock: `# ${options.dateHeader}`,
    })
  }

  blocks.push({
    kind: 'paragraph',
    text: options.text.trim(),
    src: options.src,
    commentPlacement: options.placement ?? 'inline',
  })

  return {
    blocks,
    trailingNewline: true,
  }
}

/**
 * Strip paragraphs whose `src` originates exclusively from `sessionId` (e.g. `s_<sessionId>` or `s_<sessionId>#t...`),
 * leaving all other paragraphs on the same day untouched.
 */
export function stripJournalParagraphsBySession(
  doc: JournalDocument,
  sessionId: string,
): { readonly doc: JournalDocument; readonly removedCount: number } {
  const targetPrefix = sessionId.startsWith('s_') ? sessionId : `s_${sessionId}`
  let removedCount = 0

  const nextBlocks = doc.blocks.filter(block => {
    if (block.kind !== 'paragraph' || !block.src) return true
    const origins = block.src.split(',').map(s => s.trim())
    const matchesTarget = origins.every(
      origin => origin === targetPrefix || origin.startsWith(`${targetPrefix}#`),
    )
    if (matchesTarget) {
      removedCount += 1
      return false
    }
    return true
  })

  return {
    doc: {
      blocks: nextBlocks,
      trailingNewline: doc.trailingNewline,
    },
    removedCount,
  }
}
