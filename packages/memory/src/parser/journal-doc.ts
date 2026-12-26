/**
 * Paragraph-level narrative journal parser (`journal/YYYY-MM-DD.md`).
 * Every narrative paragraph carries a trailing `<!-- src:s_42#t8-12 -->` or `<!-- src:solo -->` comment
 * so deleting a single session cleanly strips only its paragraphs without harming the rest of the day's journal.
 */

const INLINE_END_SRC_RE = /^(.*?)\s*<!--\s*src:([^\s<>]+)\s*-->\s*$/su
const STANDALONE_SRC_LINE_RE = /^<!--\s*src:([^\s<>]+)\s*-->\s*$/u
const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})/
const CLOSING_FENCE_LINE_RE = /^\s*(?:`{3,}|~{3,})\s*$/u
const HEADING_LINE_RE = /^\s*#{1,6}\s+\S/u

export function endsWithClosingCodeFence(text: string): boolean {
  const lines = text.trimEnd().split('\n')
  const last = lines[lines.length - 1] ?? ''
  return CLOSING_FENCE_LINE_RE.test(last)
}

export type JournalBlock =
  | {
      readonly kind: 'heading'
      readonly rawBlock: string
      readonly compactAfter?: boolean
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

function parseParagraphChunk(chunk: string): JournalBlock {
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
}

export function parseJournalDocument(markdown: string): JournalDocument {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (normalized.trim().length === 0) {
    return { blocks: [], trailingNewline: normalized.endsWith('\n') }
  }

  const trailingNewline = normalized.endsWith('\n')
  const body = trailingNewline ? normalized.slice(0, -1) : normalized
  const lines = body.split('\n')

  const blocks: JournalBlock[] = []
  let paraBuf: string[] = []

  const flushParagraph = (): void => {
    if (paraBuf.length > 0) {
      blocks.push(parseParagraphChunk(paraBuf.join('\n')))
      paraBuf = []
    }
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()

    // Keep fenced code blocks together even across blank lines
    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch?.[2]) {
      const marker = fenceMatch[2]
      const ch = marker[0] as '`' | '~'
      const len = marker.length
      paraBuf.push(line)
      i += 1
      while (i < lines.length) {
        const inner = lines[i]!
        paraBuf.push(inner)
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
      continue
    }

    if (trimmed === '') {
      flushParagraph()
      i += 1
      continue
    }

    // Split Markdown headings into standalone blocks even if immediately followed by a non-blank paragraph line!
    if (HEADING_LINE_RE.test(line)) {
      flushParagraph()
      const nextLine = lines[i + 1]
      const compactAfter = nextLine !== undefined && nextLine.trim() !== ''
      blocks.push({
        kind: 'heading',
        rawBlock: line,
        ...(compactAfter ? { compactAfter: true } : {}),
      })
      i += 1
      continue
    }

    paraBuf.push(line)
    i += 1
  }

  flushParagraph()

  return {
    blocks,
    trailingNewline,
  }
}

export function serializeJournalDocument(doc: JournalDocument): string {
  if (doc.blocks.length === 0) {
    return doc.trailingNewline ? '\n' : ''
  }

  let out = ''
  for (let idx = 0; idx < doc.blocks.length; idx += 1) {
    const block = doc.blocks[idx]!
    let rendered = ''
    if (block.kind === 'heading') {
      rendered = block.rawBlock
    } else if (!block.src || block.commentPlacement === 'none') {
      rendered = block.text
    } else if (block.commentPlacement === 'newline' || endsWithClosingCodeFence(block.text)) {
      rendered = `${block.text}\n<!-- src:${block.src} -->`
    } else {
      rendered = `${block.text} <!-- src:${block.src} -->`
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

  const trimmedText = options.text.trim()
  blocks.push({
    kind: 'paragraph',
    text: trimmedText,
    src: options.src,
    commentPlacement:
      options.placement === 'newline' || endsWithClosingCodeFence(trimmedText)
        ? 'newline'
        : (options.placement ?? 'inline'),
  })

  return {
    blocks,
    trailingNewline: true,
  }
}

/**
 * Strip paragraphs whose `src` originates exclusively from `sessionId`, and prune `sessionId`
 * from multi-session mixed paragraphs (`src:s_1,s_2 -> src:s_2`, returning `dirtyMixedIndices` for Step 2B-2 rewrite).
 */
export function stripJournalParagraphsBySession(
  doc: JournalDocument,
  sessionId: string,
): {
  readonly doc: JournalDocument
  readonly removedCount: number
  readonly dirtyMixedCount: number
} {
  const targetPrefix = sessionId.startsWith('s_') ? sessionId : `s_${sessionId}`
  let removedCount = 0
  let dirtyMixedCount = 0

  const isTargetOrigin = (origin: string): boolean =>
    origin === targetPrefix || origin.startsWith(`${targetPrefix}#`)

  const nextBlocks: JournalBlock[] = []
  for (const block of doc.blocks) {
    if (block.kind !== 'paragraph' || !block.src) {
      nextBlocks.push(block)
      continue
    }
    const origins = block.src
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
    const remaining = origins.filter(o => !isTargetOrigin(o))
    if (remaining.length === 0) {
      removedCount += 1
      continue
    }
    if (remaining.length < origins.length) {
      dirtyMixedCount += 1
      nextBlocks.push({
        ...block,
        src: remaining.join(','),
      })
      continue
    }
    nextBlocks.push(block)
  }

  return {
    doc: {
      blocks: nextBlocks,
      trailingNewline: doc.trailingNewline,
    },
    removedCount,
    dirtyMixedCount,
  }
}
