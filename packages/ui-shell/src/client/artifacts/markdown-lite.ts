/**
 * Pure, zero-dependency, XSS-safe Markdown & YAML frontmatter parser shared by:
 *   1. `sandbox-builder.ts` (isolated iframe preview for `markdown` artifacts)
 *   2. `DocumentMarkdownMermaid.tsx` (native workspace `.md` file preview with inline Mermaid)
 */

export interface MarkdownFrontmatterSplit {
  readonly source: string
  readonly body: string
}

export type MarkdownBlockNode =
  | { readonly type: 'heading'; readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly text: string }
  | { readonly type: 'paragraph'; readonly text: string }
  | { readonly type: 'code'; readonly lang: string; readonly meta: string; readonly code: string }
  | { readonly type: 'blockquote'; readonly blocks: readonly MarkdownBlockNode[] }
  | {
      readonly type: 'list'
      readonly ordered: boolean
      readonly items: readonly { readonly text: string; readonly checked?: boolean }[]
    }
  | {
      readonly type: 'table'
      readonly headers: readonly string[]
      readonly alignments: readonly ('left' | 'center' | 'right' | null)[]
      readonly rows: readonly (readonly string[])[]
    }
  | { readonly type: 'hr' }

export type MarkdownInlineToken =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'code'; readonly text: string }
  | { readonly type: 'strong'; readonly children: readonly MarkdownInlineToken[] }
  | { readonly type: 'em'; readonly children: readonly MarkdownInlineToken[] }
  | { readonly type: 'del'; readonly children: readonly MarkdownInlineToken[] }
  | { readonly type: 'link'; readonly href: string; readonly children: readonly MarkdownInlineToken[] }
  | { readonly type: 'image'; readonly src: string; readonly alt: string }

const FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})([^\r\n]*)$/
const HEADING_RE = /^[ ]{0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+[ \t]*)?$/
const HR_RE = /^[ ]{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const UNORDERED_ITEM_RE = /^[ ]{0,3}[-*+][ \t]+(.*)$/
const ORDERED_ITEM_RE = /^[ ]{0,3}\d+[.)][ \t]+(.*)$/
const TASK_PREFIX_RE = /^\[([ xX])\][ \t]+(.*)$/
const TABLE_ALIGN_CELL_RE = /^:?-{1,}:?$/

/** Split leading YAML frontmatter (`--- ... ---`) without evaluating YAML. */
export function splitMarkdownFrontmatter(text: string): MarkdownFrontmatterSplit | undefined {
  const match = FRONTMATTER_RE.exec(text)
  if (match === null) return undefined
  return {
    source: match[1] ?? '',
    body: text.slice(match[0].length),
  }
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Only permit safe link/image schemes (`https:`, `http:`, `mailto:`, `#`, or relative paths).
 * Explicitly rejects `javascript:`, `vbscript:`, `data:` (except safe raster data URIs for images).
 */
export function sanitizeMarkdownUrl(rawUrl: string, kind: 'link' | 'image'): string | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  if (
    trimmed.startsWith('#') ||
    (trimmed.startsWith('/') && !trimmed.startsWith('//')) ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../')
  ) {
    return trimmed
  }
  if (trimmed.startsWith('//')) return null
  const lower = trimmed.toLowerCase()
  if (lower.startsWith('https://') || lower.startsWith('http://')) {
    return trimmed
  }
  if (kind === 'link' && lower.startsWith('mailto:')) {
    return trimmed
  }
  if (
    kind === 'image' &&
    /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(trimmed)
  ) {
    return trimmed
  }
  // Plain relative path without scheme (no colon before first slash/query/hash)
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return trimmed
  }
  return null
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i += 1
    } else if (ch === '|') {
      cells.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  cells.push(current.trim())
  return cells
}

function parseTableSeparator(line: string): ('left' | 'center' | 'right' | null)[] | null {
  if (!line.includes('|') && !line.includes('-')) return null
  const cells = splitTableRow(line)
  if (cells.length === 0) return null
  const alignments: ('left' | 'center' | 'right' | null)[] = []
  for (const cell of cells) {
    if (!TABLE_ALIGN_CELL_RE.test(cell)) return null
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    if (left && right) alignments.push('center')
    else if (right) alignments.push('right')
    else if (left) alignments.push('left')
    else alignments.push(null)
  }
  return alignments
}

function isBlockStarter(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? ''
  if (line.trim().length === 0) return true
  if (FENCE_OPEN_RE.test(line)) return true
  if (HEADING_RE.test(line)) return true
  if (HR_RE.test(line)) return true
  if (/^[ ]{0,3}>/.test(line)) return true
  if (UNORDERED_ITEM_RE.test(line) || ORDERED_ITEM_RE.test(line)) return true
  if (
    line.includes('|') &&
    index + 1 < lines.length &&
    parseTableSeparator(lines[index + 1] ?? '') !== null
  ) {
    return true
  }
  return false
}

/** Parse Markdown body into a block AST supporting nested code fences, tables, lists, and quotes. */
export function parseMarkdownBlocks(source: string): MarkdownBlockNode[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: MarkdownBlockNode[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i] ?? ''
    if (line.trim().length === 0) {
      i += 1
      continue
    }

    // 1. Fenced code block (``` or ~~~)
    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1]!
      const markerChar = marker[0]!
      const markerLen = marker.length
      const infoRaw = (fenceMatch[2] ?? '').trim()
      const langMatch = /^([\w-]+)/.exec(infoRaw)
      const lang = (langMatch?.[1] ?? '').toLowerCase()
      const meta = langMatch ? infoRaw.slice(langMatch[0].length).trim() : infoRaw
      const closeRe = new RegExp(`^[ ]{0,3}${markerChar === '`' ? '`' : '~'}{${String(markerLen)},}[ \\t]*$`)
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !closeRe.test(lines[i] ?? '')) {
        codeLines.push(lines[i] ?? '')
        i += 1
      }
      if (i < lines.length) i += 1 // consume closing fence
      blocks.push({ type: 'code', lang, meta, code: codeLines.join('\n') })
      continue
    }

    // 2. ATX Heading
    const headingMatch = HEADING_RE.exec(line)
    if (headingMatch) {
      const level = Math.min(6, Math.max(1, headingMatch[1]!.length)) as 1 | 2 | 3 | 4 | 5 | 6
      blocks.push({ type: 'heading', level, text: (headingMatch[2] ?? '').trim() })
      i += 1
      continue
    }

    // 3. Horizontal rule
    if (HR_RE.test(line)) {
      blocks.push({ type: 'hr' })
      i += 1
      continue
    }

    // 4. Blockquote
    if (/^[ ]{0,3}>/.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^[ ]{0,3}>/.test(lines[i] ?? '')) {
        quoteLines.push((lines[i] ?? '').replace(/^[ ]{0,3}>[ ]?/, ''))
        i += 1
      }
      blocks.push({ type: 'blockquote', blocks: parseMarkdownBlocks(quoteLines.join('\n')) })
      continue
    }

    // 5. GFM Table
    if (line.includes('|') && i + 1 < lines.length) {
      const alignments = parseTableSeparator(lines[i + 1] ?? '')
      if (alignments !== null) {
        const headers = splitTableRow(line)
        i += 2
        const rows: string[][] = []
        while (i < lines.length) {
          const rowLine = lines[i] ?? ''
          if (rowLine.trim().length === 0 || !rowLine.includes('|')) break
          rows.push(splitTableRow(rowLine))
          i += 1
        }
        blocks.push({ type: 'table', headers, alignments, rows })
        continue
      }
    }

    // 6. Unordered or ordered list
    const unorderedFirst = UNORDERED_ITEM_RE.exec(line)
    const orderedFirst = ORDERED_ITEM_RE.exec(line)
    if (unorderedFirst || orderedFirst) {
      const ordered = Boolean(orderedFirst && !unorderedFirst)
      const itemRe = ordered ? ORDERED_ITEM_RE : UNORDERED_ITEM_RE
      const items: { text: string; checked?: boolean }[] = []
      while (i < lines.length) {
        const cur = lines[i] ?? ''
        const itemMatch = itemRe.exec(cur)
        if (!itemMatch) break
        let body = itemMatch[1] ?? ''
        let checked: boolean | undefined
        if (!ordered) {
          const task = TASK_PREFIX_RE.exec(body)
          if (task) {
            checked = task[1]!.toLowerCase() === 'x'
            body = task[2] ?? ''
          }
        }
        i += 1
        while (
          i < lines.length &&
          (lines[i] ?? '').trim().length > 0 &&
          !isBlockStarter(lines, i)
        ) {
          body += ` ${(lines[i] ?? '').trim()}`
          i += 1
        }
        items.push(checked === undefined ? { text: body } : { text: body, checked })
      }
      blocks.push({ type: 'list', ordered, items })
      continue
    }

    // 7. Paragraph
    const paraLines: string[] = [line]
    i += 1
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i] ?? '')
      i += 1
    }
    blocks.push({ type: 'paragraph', text: paraLines.join('\n') })
  }

  return blocks
}

/** Parse inline Markdown spans (code, links, images, strong, em, del). */
export function parseMarkdownInline(text: string): MarkdownInlineToken[] {
  const tokens: MarkdownInlineToken[] = []
  let i = 0
  let plain = ''

  const flushPlain = (): void => {
    if (plain.length > 0) {
      tokens.push({ type: 'text', text: plain })
      plain = ''
    }
  }

  while (i < text.length) {
    const ch = text[i]!

    // Escaped punctuation
    if (ch === '\\' && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|]/.test(text[i + 1]!)) {
      plain += text[i + 1]!
      i += 2
      continue
    }

    // Inline code span
    if (ch === '`') {
      let tickLen = 1
      while (text[i + tickLen] === '`') tickLen += 1
      const delim = '`'.repeat(tickLen)
      const end = text.indexOf(delim, i + tickLen)
      if (end !== -1) {
        flushPlain()
        tokens.push({ type: 'code', text: text.slice(i + tickLen, end).trim() })
        i = end + tickLen
        continue
      }
    }

    // Image `![alt](url)`
    if (ch === '!' && text[i + 1] === '[') {
      const closeBracket = text.indexOf(']', i + 2)
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2)
        if (closeParen !== -1) {
          const alt = text.slice(i + 2, closeBracket)
          const src = text.slice(closeBracket + 2, closeParen).trim()
          flushPlain()
          tokens.push({ type: 'image', src, alt })
          i = closeParen + 1
          continue
        }
      }
    }

    // Link `[label](url)`
    if (ch === '[') {
      const closeBracket = text.indexOf(']', i + 1)
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2)
        if (closeParen !== -1) {
          const label = text.slice(i + 1, closeBracket)
          const href = text.slice(closeBracket + 2, closeParen).trim()
          const safeHref = sanitizeMarkdownUrl(href, 'link')
          flushPlain()
          if (safeHref !== null) {
            tokens.push({ type: 'link', href: safeHref, children: parseMarkdownInline(label) })
          } else {
            tokens.push({ type: 'text', text: label })
          }
          i = closeParen + 1
          continue
        }
      }
    }

    // Strong (`**...**` or `__...__`)
    if ((ch === '*' && text[i + 1] === '*') || (ch === '_' && text[i + 1] === '_')) {
      const delim = ch + ch
      const end = text.indexOf(delim, i + 2)
      if (end !== -1 && end > i + 2) {
        flushPlain()
        tokens.push({ type: 'strong', children: parseMarkdownInline(text.slice(i + 2, end)) })
        i = end + 2
        continue
      }
    }

    // Strikethrough (`~~...~~`)
    if (ch === '~' && text[i + 1] === '~') {
      const end = text.indexOf('~~', i + 2)
      if (end !== -1 && end > i + 2) {
        flushPlain()
        tokens.push({ type: 'del', children: parseMarkdownInline(text.slice(i + 2, end)) })
        i = end + 2
        continue
      }
    }

    // Emphasis (`*...*` or `_..._`)
    if (ch === '*' || ch === '_') {
      const end = text.indexOf(ch, i + 1)
      if (end !== -1 && end > i + 1 && !/\s/.test(text[i + 1] ?? '') && !/\s/.test(text[end - 1] ?? '')) {
        flushPlain()
        tokens.push({ type: 'em', children: parseMarkdownInline(text.slice(i + 1, end)) })
        i = end + 1
        continue
      }
    }

    plain += ch
    i += 1
  }

  flushPlain()
  return tokens
}

function renderInlineTokensToHtml(tokens: readonly MarkdownInlineToken[]): string {
  let out = ''
  for (const token of tokens) {
    switch (token.type) {
      case 'text':
        out += escapeHtml(token.text).replace(/\n/g, '<br />')
        break
      case 'code':
        out += `<code>${escapeHtml(token.text)}</code>`
        break
      case 'strong':
        out += `<strong>${renderInlineTokensToHtml(token.children)}</strong>`
        break
      case 'em':
        out += `<em>${renderInlineTokensToHtml(token.children)}</em>`
        break
      case 'del':
        out += `<del>${renderInlineTokensToHtml(token.children)}</del>`
        break
      case 'link':
        out += `<a href="${escapeHtml(token.href)}" target="_blank" rel="noopener noreferrer">${renderInlineTokensToHtml(token.children)}</a>`
        break
      case 'image': {
        const safeSrc = sanitizeMarkdownUrl(token.src, 'image')
        if (safeSrc !== null) {
          out += `<img src="${escapeHtml(safeSrc)}" alt="${escapeHtml(token.alt)}" />`
        } else {
          out += escapeHtml(token.alt)
        }
        break
      }
    }
  }
  return out
}

function renderBlocksToHtml(blocks: readonly MarkdownBlockNode[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    switch (block.type) {
      case 'heading':
        parts.push(`<h${String(block.level)}>${renderInlineTokensToHtml(parseMarkdownInline(block.text))}</h${String(block.level)}>`)
        break
      case 'paragraph':
        parts.push(`<p>${renderInlineTokensToHtml(parseMarkdownInline(block.text))}</p>`)
        break
      case 'code': {
        const langAttr = block.lang ? ` data-lang="${escapeHtml(block.lang)}"` : ''
        parts.push(`<pre${langAttr}><code>${escapeHtml(block.code)}</code></pre>`)
        break
      }
      case 'blockquote':
        parts.push(`<blockquote>${renderBlocksToHtml(block.blocks)}</blockquote>`)
        break
      case 'list': {
        const tag = block.ordered ? 'ol' : 'ul'
        const itemsHtml = block.items
          .map((item) => {
            const checkbox =
              item.checked === undefined
                ? ''
                : `<input type="checkbox" disabled${item.checked ? ' checked' : ''} /> `
            return `<li>${checkbox}${renderInlineTokensToHtml(parseMarkdownInline(item.text))}</li>`
          })
          .join('')
        parts.push(`<${tag}>${itemsHtml}</${tag}>`)
        break
      }
      case 'table': {
        const headCells = block.headers
          .map((cell, idx) => {
            const align = block.alignments[idx]
            const alignAttr = align ? ` style="text-align:${align}"` : ''
            return `<th${alignAttr}>${renderInlineTokensToHtml(parseMarkdownInline(cell))}</th>`
          })
          .join('')
        const bodyRows = block.rows
          .map((row) => {
            const cells = block.headers
              .map((_, idx) => {
                const align = block.alignments[idx]
                const alignAttr = align ? ` style="text-align:${align}"` : ''
                return `<td${alignAttr}>${renderInlineTokensToHtml(parseMarkdownInline(row[idx] ?? ''))}</td>`
              })
              .join('')
            return `<tr>${cells}</tr>`
          })
          .join('')
        parts.push(`<table><thead><tr>${headCells}</tr></thead><tbody>${bodyRows}</tbody></table>`)
        break
      }
      case 'hr':
        parts.push('<hr />')
        break
    }
  }
  return parts.join('\n')
}

/** Render Markdown (with optional YAML frontmatter) into safe, escaped HTML for the sandbox iframe. */
export function renderMarkdownToSafeHtml(markdown: string): string {
  const split = splitMarkdownFrontmatter(markdown)
  const frontmatterHtml =
    split && split.source.trim().length > 0
      ? `<pre class="apsis-frontmatter">${escapeHtml(split.source)}</pre>\n`
      : ''
  const blocks = parseMarkdownBlocks(split ? split.body : markdown)
  return `${frontmatterHtml}${renderBlocksToHtml(blocks)}`
}
