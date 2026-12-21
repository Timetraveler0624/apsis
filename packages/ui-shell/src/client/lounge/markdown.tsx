import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import { normalizeHexColor } from '../memory-page/avatar-utils.js'

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export interface LoungeMentionTarget {
  readonly agentId: string
  readonly displayName: string
  readonly accentColor?: string
}

export interface LoungeMarkdownClassNames {
  readonly root?: string
  readonly paragraph?: string
  readonly heading?: string
  readonly blockquote?: string
  readonly list?: string
  readonly listItem?: string
  readonly hr?: string
  readonly tableShell?: string
  readonly tableWrap?: string
  readonly table?: string
  readonly th?: string
  readonly td?: string
  readonly inlineCode?: string
  readonly link?: string
  readonly image?: string
  readonly mention?: string
  readonly mentionAll?: string
  readonly codeBlock?: string
  readonly codeHeader?: string
  readonly codeLang?: string
  readonly codeCopyBtn?: string
  readonly codeContent?: string
}

export interface LoungeCodeBlockRenderContext {
  readonly language: string
  readonly meta?: string
  readonly code: string
  readonly streaming: boolean
  readonly index: number
  readonly defaultNode: ReactNode
}

export interface LoungeMarkdownProps {
  readonly text: string
  readonly mentions?: readonly LoungeMentionTarget[]
  /** When `true`, fenced code blocks emit `data-streaming="true"` so `attachLongCodeFoldManager` waits until completion. */
  readonly streaming?: boolean
  /** Optional hook to replace or wrap specific fenced code blocks (e.g. Artifact cards / Mermaid). Return `undefined` to use the default code block. */
  readonly renderCodeBlock?: (ctx: LoungeCodeBlockRenderContext) => ReactNode | undefined
  readonly className?: string
  readonly classNames?: LoungeMarkdownClassNames
  readonly t?: ShellTranslate
}

export type MarkdownTableAlignment = 'left' | 'center' | 'right' | null

export type MarkdownListItemPart =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'block'; readonly block: MarkdownBlock }

export interface MarkdownListItem {
  readonly text: string
  readonly children?: readonly MarkdownBlock[]
  /** Ordered interleaved parts when continuation text appears after a nested sub-list. */
  readonly parts?: readonly MarkdownListItemPart[]
}

export type MarkdownBlock =
  | { readonly type: 'heading'; readonly level: 1 | 2 | 3 | 4; readonly text: string }
  | { readonly type: 'paragraph'; readonly text: string }
  | { readonly type: 'code'; readonly language: string; readonly meta?: string; readonly code: string }
  | { readonly type: 'blockquote'; readonly blocks: readonly MarkdownBlock[] }
  | {
      readonly type: 'list'
      readonly ordered: boolean
      readonly start: number
      readonly items: readonly string[]
      readonly nestedItems?: readonly MarkdownListItem[]
    }
  | {
      readonly type: 'table'
      readonly headers: readonly string[]
      readonly alignments: readonly MarkdownTableAlignment[]
      readonly rows: readonly (readonly string[])[]
    }
  | { readonly type: 'hr' }

export type MentionTokenSegment =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'mention'
      readonly raw: string
      readonly kind: 'all' | 'member'
      readonly target: string
      readonly accentColor?: string
    }

// ---------------------------------------------------------------------------
// URL Sanitization & Mention Tokenization (Pure, Zero-XSS)
// ---------------------------------------------------------------------------

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const EMAIL_PREFIX_CHAR_RE = /[a-zA-Z0-9._%+-]/
const ASCII_SLUG_CHAR_RE = /[a-zA-Z0-9_-]/
const AUTOLINK_START_RE = /^https?:\/\/[^\s<>()]+/i
const BROADCAST_ALIASES = ['全体成员', '全体', 'everyone', 'all'] as const
const COPY_FEEDBACK_MS = 1600

function cx(...values: readonly (string | false | null | undefined)[]): string {
  return values.filter((v): v is string => Boolean(v)).join(' ')
}

/**
 * Strictly validates that a markdown link URL uses `http:` or `https:` (rejecting
 * `javascript:`, `data:`, `vbscript:`, `file:`, and malformed/control-char URIs).
 */
export function sanitizeMarkdownUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null
  if (!/^https?:\/\//i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    return parsed.href
  } catch {
    return null
  }
}

/**
 * Strictly validates that an inline markdown image URL is a same-origin relative path
 * (e.g. `/api/apsis/groups/attachments?...`), preventing implicit third-party outbound requests
 * (Apsis zero-outbound-traffic privacy redline).
 */
export function sanitizeSameOriginImageUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) return null
  const pathPart = trimmed.split(/[?#]/, 1)[0] ?? ''
  if (pathPart.split('/').some(seg => seg === '..')) return null
  return trimmed
}

interface CompiledMentionCandidate {
  readonly label: string
  readonly lower: string
  readonly kind: 'all' | 'member'
  readonly target: string
  readonly accentColor?: string
  readonly endsWithAsciiSlug: boolean
}

function compileMentionCandidates(
  mentions: readonly LoungeMentionTarget[] | undefined,
): readonly CompiledMentionCandidate[] {
  const candidates: CompiledMentionCandidate[] = []
  const seenLower = new Set<string>()

  const pushCandidate = (
    rawLabel: string,
    kind: 'all' | 'member',
    target: string,
    accentColor?: string,
  ): void => {
    const trimmed = rawLabel.trim()
    if (!trimmed) return
    const lower = trimmed.toLowerCase()
    if (seenLower.has(lower)) return
    seenLower.add(lower)
    const lastChar = trimmed[trimmed.length - 1] ?? ''
    const safeAccent = accentColor ? (normalizeHexColor(accentColor) ?? undefined) : undefined
    candidates.push({
      label: trimmed,
      lower,
      kind,
      target,
      ...(safeAccent ? { accentColor: safeAccent } : {}),
      endsWithAsciiSlug: ASCII_SLUG_CHAR_RE.test(lastChar),
    })
  }

  for (const alias of BROADCAST_ALIASES) {
    pushCandidate(alias, 'all', 'all')
  }

  if (Array.isArray(mentions)) {
    for (const member of mentions) {
      if (!member) continue
      if (member.displayName) {
        pushCandidate(member.displayName, 'member', member.agentId, member.accentColor)
      }
      if (member.agentId) {
        pushCandidate(member.agentId, 'member', member.agentId, member.accentColor)
      }
    }
  }

  // Longest-first guarantees `@Senior Architect` beats `@Senior` and `@全体成员` beats `@全体`.
  candidates.sort((a, b) => b.label.length - a.label.length)
  return candidates
}

/**
 * Splits a plain-text segment into text runs and highlighted `@mention` tokens
 * matching room member names/IDs and broadcast aliases (`@all`, `@everyone`, `@全体`, `@全体成员`),
 * while guarding against email addresses and partial ASCII slug prefixes.
 */
export function tokenizeMentions(
  text: string,
  mentions?: readonly LoungeMentionTarget[],
): readonly MentionTokenSegment[] {
  if (!text || !text.includes('@')) {
    return text ? [{ type: 'text', text }] : []
  }

  const candidates = compileMentionCandidates(mentions)
  if (candidates.length === 0) {
    return [{ type: 'text', text }]
  }

  const lowerText = text.toLowerCase()
  const segments: MentionTokenSegment[] = []
  let plainStart = 0
  let cursor = 0

  while (cursor < text.length) {
    const atIndex = text.indexOf('@', cursor)
    if (atIndex === -1) break

    // Email prefix guard: skip `user@domain.com`
    if (atIndex > 0 && EMAIL_PREFIX_CHAR_RE.test(text[atIndex - 1] ?? '')) {
      cursor = atIndex + 1
      continue
    }

    let matched: CompiledMentionCandidate | null = null
    const afterAt = atIndex + 1
    for (const cand of candidates) {
      if (!lowerText.startsWith(cand.lower, afterAt)) continue
      const endIndex = afterAt + cand.label.length
      if (cand.endsWithAsciiSlug && endIndex < text.length) {
        const nextChar = text[endIndex] ?? ''
        if (ASCII_SLUG_CHAR_RE.test(nextChar)) continue
      }
      matched = cand
      break
    }

    if (!matched) {
      cursor = atIndex + 1
      continue
    }

    if (atIndex > plainStart) {
      segments.push({ type: 'text', text: text.slice(plainStart, atIndex) })
    }
    const endIndex = afterAt + matched.label.length
    segments.push({
      type: 'mention',
      raw: text.slice(atIndex, endIndex),
      kind: matched.kind,
      target: matched.target,
      ...(matched.accentColor ? { accentColor: matched.accentColor } : {}),
    })
    plainStart = endIndex
    cursor = endIndex
  }

  if (plainStart < text.length) {
    segments.push({ type: 'text', text: text.slice(plainStart) })
  }
  return segments
}

// ---------------------------------------------------------------------------
// Block-Level Markdown Parser
// ---------------------------------------------------------------------------

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/
const HEADING_RE = /^[ \t]{0,3}(#{1,4})[ \t]+(.+?)[ \t]*#*$/
const HR_RE = /^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const BLOCKQUOTE_RE = /^[ \t]{0,3}>[ \t]?(.*)$/
const UNORDERED_LIST_RE = /^[ \t]{0,3}[-*+][ \t]+(.*)$/
const ORDERED_LIST_RE = /^[ \t]{0,3}(\d{1,6})[.)][ \t]+(.*)$/
const INDENTED_UL_MARKER_RE = /^[-*+][ \t]+(.*)$/
const INDENTED_OL_MARKER_RE = /^(\d{1,6})[.)][ \t]+(.*)$/
const TABLE_ALIGN_CELL_RE = /^:?-{1,}:?$/

function measureIndent(line: string): number {
  let cols = 0
  for (let idx = 0; idx < line.length; idx += 1) {
    const ch = line[idx]
    if (ch === ' ') {
      cols += 1
    } else if (ch === '\t') {
      cols += 4 - (cols % 4)
    } else {
      break
    }
  }
  return cols
}

function matchListMarkerAtIndent(
  line: string,
): { readonly indent: number; readonly ordered: boolean; readonly start: number; readonly text: string } | null {
  const indent = measureIndent(line)
  const trimmed = line.trimStart()
  const ul = INDENTED_UL_MARKER_RE.exec(trimmed)
  if (ul) {
    return { indent, ordered: false, start: 1, text: ul[1] ?? '' }
  }
  const ol = INDENTED_OL_MARKER_RE.exec(trimmed)
  if (ol) {
    return {
      indent,
      ordered: true,
      start: Math.max(1, Number.parseInt(ol[1]!, 10) || 1),
      text: ol[2] ?? '',
    }
  }
  return null
}

function parseListBlock(
  lines: readonly string[],
  startIndex: number,
  depth = 0,
): { readonly block: Extract<MarkdownBlock, { readonly type: 'list' }>; readonly nextIndex: number } {
  const first = matchListMarkerAtIndent(lines[startIndex] ?? '')!
  const baseIndent = first.indent
  const ordered = first.ordered
  const startNum = first.start
  const rawItems: Array<{
    text: string
    children: MarkdownBlock[]
    parts: Array<{ kind: 'text'; text: string } | { kind: 'block'; block: MarkdownBlock }>
    hasInterleavedTextAfterChild: boolean
  }> = [
    {
      text: first.text,
      children: [],
      parts: [{ kind: 'text', text: first.text }],
      hasInterleavedTextAfterChild: false,
    },
  ]

  const appendContinuationText = (
    item: (typeof rawItems)[number],
    continuation: string,
  ): void => {
    item.text = `${item.text}\n${continuation}`
    if (item.children.length > 0) {
      item.hasInterleavedTextAfterChild = true
    }
    const lastPart = item.parts[item.parts.length - 1]
    if (lastPart && lastPart.kind === 'text') {
      lastPart.text = `${lastPart.text}\n${continuation}`
    } else {
      item.parts.push({ kind: 'text', text: continuation })
    }
  }

  let i = startIndex + 1
  while (i < lines.length) {
    const cur = lines[i] ?? ''
    if (cur.trim().length === 0) break

    const marker = matchListMarkerAtIndent(cur)
    if (marker) {
      if (marker.indent < baseIndent) {
        break
      }
      if (marker.indent === baseIndent) {
        if (marker.ordered !== ordered) break
        rawItems.push({
          text: marker.text,
          children: [],
          parts: [{ kind: 'text', text: marker.text }],
          hasInterleavedTextAfterChild: false,
        })
        i += 1
        continue
      }
      // Strictly deeper indentation -> nested sub-list belonging to the current item.
      if (depth < 8) {
        const nested = parseListBlock(lines, i, depth + 1)
        const currentItem = rawItems[rawItems.length - 1]!
        currentItem.children.push(nested.block)
        currentItem.parts.push({ kind: 'block', block: nested.block })
        i = nested.nextIndex
        continue
      }
      appendContinuationText(rawItems[rawItems.length - 1]!, cur.trim())
      i += 1
      continue
    }

    const indent = measureIndent(cur)
    if (indent > baseIndent && !isBlockStarter(cur.trimStart(), lines, i)) {
      appendContinuationText(rawItems[rawItems.length - 1]!, cur.trim())
      i += 1
      continue
    }
    break
  }

  const items = rawItems.map(entry => entry.text)
  const hasNested = rawItems.some(entry => entry.children.length > 0)
  const nestedItems: MarkdownListItem[] | undefined = hasNested
    ? rawItems.map(entry =>
        entry.children.length > 0
          ? {
              text: entry.text,
              children: entry.children,
              ...(entry.hasInterleavedTextAfterChild ? { parts: entry.parts } : {}),
            }
          : { text: entry.text },
      )
    : undefined

  return {
    block: {
      type: 'list',
      ordered,
      start: ordered ? startNum : 1,
      items,
      ...(nestedItems ? { nestedItems } : {}),
    },
    nextIndex: i,
  }
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1)

  const cells: string[] = []
  let current = ''
  let codeTicks = 0
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!
    if (ch === '`') {
      let run = 1
      while (i + run < trimmed.length && trimmed[i + run] === '`') run += 1
      if (codeTicks === 0) codeTicks = run
      else if (codeTicks === run) codeTicks = 0
      current += trimmed.slice(i, i + run)
      i += run - 1
      continue
    }
    if (codeTicks === 0 && ch === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i += 1
      continue
    }
    if (codeTicks === 0 && ch === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

function parseTableSeparator(
  headerLine: string,
  separatorLine: string,
): { readonly headers: string[]; readonly alignments: MarkdownTableAlignment[] } | null {
  if (!headerLine.includes('|')) return null
  if (!separatorLine.includes('-')) return null
  const headers = splitTableRow(headerLine)
  if (headers.length === 0) return null
  const sepCells = splitTableRow(separatorLine)
  if (sepCells.length !== headers.length) return null
  // Require an explicit pipe on single-column tables so `a | b` followed by `---` (hr) never misfires.
  if (sepCells.length === 1 && !separatorLine.includes('|')) return null

  const alignments: MarkdownTableAlignment[] = []
  for (const cell of sepCells) {
    if (!TABLE_ALIGN_CELL_RE.test(cell)) return null
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    if (left && right) alignments.push('center')
    else if (right) alignments.push('right')
    else if (left) alignments.push('left')
    else alignments.push(null)
  }
  return { headers, alignments }
}

function isTableBlockStart(lines: readonly string[], index: number): boolean {
  if (index + 1 >= lines.length) return false
  return parseTableSeparator(lines[index] ?? '', lines[index + 1] ?? '') !== null
}

function isBlockStarter(line: string, lines?: readonly string[], index?: number): boolean {
  if (
    FENCE_OPEN_RE.test(line) ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    BLOCKQUOTE_RE.test(line) ||
    UNORDERED_LIST_RE.test(line) ||
    ORDERED_LIST_RE.test(line)
  ) {
    return true
  }
  if (lines !== undefined && index !== undefined && isTableBlockStart(lines, index)) {
    return true
  }
  return false
}

/**
 * Parses markdown text into structured blocks safely (without executing or interpreting raw HTML).
 * Unclosed code fences at EOF are preserved as code blocks for smooth live streaming.
 */
export function parseMarkdownBlocks(source: string): readonly MarkdownBlock[] {
  if (!source) return []
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: MarkdownBlock[] = []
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
      const fenceChars = fenceMatch[1]!
      const fenceChar = fenceChars[0]!
      const fenceLen = fenceChars.length
      const infoRaw = (fenceMatch[2] ?? '').trim()
      const wsIdx = infoRaw.search(/\s/)
      const language = wsIdx === -1 ? infoRaw : infoRaw.slice(0, wsIdx)
      const meta = wsIdx === -1 ? '' : infoRaw.slice(wsIdx + 1).trim()
      const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${String(fenceLen)},}[ \\t]*$`)
      const codeLines: string[] = []
      i += 1
      while (i < lines.length) {
        const cur = lines[i] ?? ''
        if (closeRe.test(cur)) {
          i += 1
          break
        }
        codeLines.push(cur)
        i += 1
      }
      blocks.push({
        type: 'code',
        language,
        ...(meta ? { meta } : {}),
        code: codeLines.join('\n'),
      })
      continue
    }

    // 2. ATX Heading (h1 - h4)
    const headingMatch = HEADING_RE.exec(line)
    if (headingMatch) {
      const level = Math.min(4, Math.max(1, headingMatch[1]!.length)) as 1 | 2 | 3 | 4
      blocks.push({
        type: 'heading',
        level,
        text: headingMatch[2]!.trim(),
      })
      i += 1
      continue
    }

    // 3. Horizontal rule
    if (HR_RE.test(line)) {
      blocks.push({ type: 'hr' })
      i += 1
      continue
    }

    // 4. Blockquote (recursively parsed)
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length) {
        const qm = BLOCKQUOTE_RE.exec(lines[i] ?? '')
        if (!qm) break
        quoteLines.push(qm[1] ?? '')
        i += 1
      }
      blocks.push({
        type: 'blockquote',
        blocks: parseMarkdownBlocks(quoteLines.join('\n')),
      })
      continue
    }

    // 4.5. GFM Table
    if (i + 1 < lines.length) {
      const tableHead = parseTableSeparator(line, lines[i + 1] ?? '')
      if (tableHead) {
        i += 2
        const colCount = tableHead.headers.length
        const rows: string[][] = []
        while (i < lines.length) {
          const rowLine = lines[i] ?? ''
          if (
            rowLine.trim().length === 0 ||
            !rowLine.includes('|') ||
            FENCE_OPEN_RE.test(rowLine) ||
            HEADING_RE.test(rowLine) ||
            HR_RE.test(rowLine) ||
            BLOCKQUOTE_RE.test(rowLine)
          ) {
            break
          }
          const rawCells = splitTableRow(rowLine)
          const normalized = new Array<string>(colCount)
          for (let c = 0; c < colCount; c += 1) {
            normalized[c] = rawCells[c] ?? ''
          }
          rows.push(normalized)
          i += 1
        }
        blocks.push({
          type: 'table',
          headers: tableHead.headers,
          alignments: tableHead.alignments,
          rows,
        })
        continue
      }
    }

    // 5 & 6. Unordered or Ordered list (true indentation-column nested tree)
    if (UNORDERED_LIST_RE.test(line) || ORDERED_LIST_RE.test(line)) {
      const parsed = parseListBlock(lines, i)
      blocks.push(parsed.block)
      i = parsed.nextIndex
      continue
    }

    // 7. Paragraph (accumulates contiguous plain lines until blank line or block starter)
    const paraLines: string[] = [line]
    i += 1
    while (i < lines.length) {
      const cur = lines[i] ?? ''
      if (cur.trim().length === 0 || isBlockStarter(cur, lines, i)) break
      paraLines.push(cur)
      i += 1
    }
    blocks.push({
      type: 'paragraph',
      text: paraLines.join('\n'),
    })
  }

  return blocks
}

// ---------------------------------------------------------------------------
// Inline Markdown Parser & Renderer
// ---------------------------------------------------------------------------

const WORD_CHAR_RE = /[a-zA-Z0-9_]/
const ESCAPABLE_PUNCTUATION_RE = /^[\\`*_{}[\]()#+\-.!~|]/

interface InlineRenderContext {
  readonly mentions?: readonly LoungeMentionTarget[]
  readonly classNames?: LoungeMarkdownClassNames
}

function findMatchingBracket(text: string, openIdx: number): number {
  let depth = 0
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function findMatchingLinkParen(text: string, openIdx: number): number {
  let depth = 0
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '\n') return -1
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function findDelimiterClose(
  text: string,
  fromIdx: number,
  delim: string,
  requireWordBoundary: boolean,
): number {
  let pos = fromIdx
  while (pos < text.length) {
    const idx = text.indexOf(delim, pos)
    if (idx === -1) return -1
    // Skip escaped delimiter
    if (idx > 0 && text[idx - 1] === '\\') {
      pos = idx + 1
      continue
    }
    // Reject empty or whitespace-leading close
    if (idx === fromIdx || /\s/.test(text[idx - 1] ?? '')) {
      pos = idx + 1
      continue
    }
    if (requireWordBoundary) {
      const afterIdx = idx + delim.length
      if (afterIdx < text.length && WORD_CHAR_RE.test(text[afterIdx] ?? '')) {
        pos = idx + 1
        continue
      }
    }
    return idx
  }
  return -1
}

function trimAutolinkTrailingPunctuation(raw: string): string {
  let end = raw.length
  while (end > 0) {
    const ch = raw[end - 1]!
    if (ch === '.' || ch === ',' || ch === ';' || ch === ':' || ch === '!' || ch === '?' || ch === ']' || ch === '”' || ch === '’') {
      end -= 1
      continue
    }
    break
  }
  return raw.slice(0, end)
}

function renderMentionText(
  plain: string,
  ctx: InlineRenderContext,
  keyPrefix: string,
): ReactNode[] {
  const segments = tokenizeMentions(plain, ctx.mentions)
  const nodes: ReactNode[] = []
  segments.forEach((seg, idx) => {
    const key = `${keyPrefix}-m${String(idx)}`
    if (seg.type === 'text') {
      nodes.push(<Fragment key={key}>{seg.text}</Fragment>)
      return
    }
    const accentStyle: CSSProperties | undefined =
      seg.kind === 'member' && seg.accentColor
        ? ({ '--apsis-mention-accent': seg.accentColor } as CSSProperties)
        : undefined
    nodes.push(
      <span
        key={key}
        className={cx(
          ctx.classNames?.mention,
          seg.kind === 'all' && ctx.classNames?.mentionAll,
        )}
        data-apsis-lounge-mention={seg.target}
        data-mention-kind={seg.kind}
        style={accentStyle}
      >
        {seg.raw}
      </span>,
    )
  })
  return nodes
}

function renderInlineNodes(
  text: string,
  ctx: InlineRenderContext,
  keyPrefix: string,
  depth = 0,
): ReactNode[] {
  if (!text) return []
  if (depth > 8) {
    return renderMentionText(text, ctx, `${keyPrefix}-d`)
  }

  const out: ReactNode[] = []
  let plainBuf = ''
  let tokenSeq = 0

  const flushPlain = (): void => {
    if (!plainBuf) return
    out.push(...renderMentionText(plainBuf, ctx, `${keyPrefix}-p${String(tokenSeq++)}`))
    plainBuf = ''
  }

  let i = 0
  while (i < text.length) {
    const ch = text[i]!

    // Preserve explicit line breaks inside paragraphs/list items
    if (ch === '\n') {
      flushPlain()
      out.push(<br key={`${keyPrefix}-br${String(tokenSeq++)}`} />)
      i += 1
      continue
    }

    // Backslash escape
    if (ch === '\\' && i + 1 < text.length && ESCAPABLE_PUNCTUATION_RE.test(text[i + 1]!)) {
      plainBuf += text[i + 1]!
      i += 2
      continue
    }

    // Inline code span (`...` or ``...``)
    if (ch === '`') {
      let tickLen = 1
      while (i + tickLen < text.length && text[i + tickLen] === '`') {
        tickLen += 1
      }
      const marker = '`'.repeat(tickLen)
      const closeIdx = text.indexOf(marker, i + tickLen)
      if (closeIdx !== -1) {
        flushPlain()
        let codeContent = text.slice(i + tickLen, closeIdx)
        if (
          codeContent.length >= 2 &&
          codeContent.startsWith(' ') &&
          codeContent.endsWith(' ') &&
          codeContent.trim().length > 0
        ) {
          codeContent = codeContent.slice(1, -1)
        }
        out.push(
          <code
            key={`${keyPrefix}-c${String(tokenSeq++)}`}
            className={ctx.classNames?.inlineCode}
            data-apsis-lounge-inline-code="true"
          >
            {codeContent}
          </code>,
        )
        i = closeIdx + tickLen
        continue
      }
    }

    // Markdown image ![alt](url):
    // Only same-origin relative paths (e.g. `/api/apsis/groups/attachments?...`) render inline `<img>`;
    // external `http(s)://` URLs degrade to a safe external link to preserve Apsis's zero implicit outbound-fetch privacy rule.
    if (ch === '!' && text[i + 1] === '[') {
      const closeBracket = findMatchingBracket(text, i + 1)
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = findMatchingLinkParen(text, closeBracket + 1)
        if (closeParen !== -1) {
          const alt = text.slice(i + 2, closeBracket)
          const rawSrc = text.slice(closeBracket + 2, closeParen).trim()
          const sameOriginSrc = sanitizeSameOriginImageUrl(rawSrc)
          const safeExternalHref = sameOriginSrc ? null : sanitizeMarkdownUrl(rawSrc)
          flushPlain()
          const imgKey = `${keyPrefix}-img${String(tokenSeq++)}`
          if (sameOriginSrc) {
            out.push(
              <img
                key={imgKey}
                src={sameOriginSrc}
                alt={alt}
                loading="lazy"
                className={ctx.classNames?.image}
                data-apsis-lounge-md-image="true"
              />,
            )
          } else if (safeExternalHref) {
            out.push(
              <a
                key={imgKey}
                href={safeExternalHref}
                target="_blank"
                rel="noopener noreferrer"
                className={ctx.classNames?.link}
                data-apsis-lounge-link="true"
                data-apsis-lounge-external-image-link="true"
              >
                {alt || safeExternalHref}
              </a>,
            )
          } else if (alt) {
            out.push(<Fragment key={imgKey}>{alt}</Fragment>)
          }
          i = closeParen + 1
          continue
        }
      }
    }

    // Markdown link [label](url)
    if (ch === '[') {
      const closeBracket = findMatchingBracket(text, i)
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = findMatchingLinkParen(text, closeBracket + 1)
        if (closeParen !== -1) {
          const label = text.slice(i + 1, closeBracket)
          const rawHref = text.slice(closeBracket + 2, closeParen).trim()
          const safeHref = sanitizeMarkdownUrl(rawHref)
          flushPlain()
          const linkKey = `${keyPrefix}-a${String(tokenSeq++)}`
          const children = renderInlineNodes(label, ctx, `${linkKey}-lbl`, depth + 1)
          if (safeHref) {
            out.push(
              <a
                key={linkKey}
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
                className={ctx.classNames?.link}
                data-apsis-lounge-link="true"
              >
                {children}
              </a>,
            )
          } else {
            // Unsafe scheme (e.g. javascript:, data:) -> render plain label text only.
            out.push(<Fragment key={linkKey}>{children}</Fragment>)
          }
          i = closeParen + 1
          continue
        }
      }
    }

    // Bare http(s):// autolink
    if ((ch === 'h' || ch === 'H') && (i === 0 || /\s|\(|\[/.test(text[i - 1] ?? ''))) {
      const autoMatch = AUTOLINK_START_RE.exec(text.slice(i))
      if (autoMatch) {
        const candidate = trimAutolinkTrailingPunctuation(autoMatch[0])
        const safeHref = sanitizeMarkdownUrl(candidate)
        if (safeHref) {
          flushPlain()
          out.push(
            <a
              key={`${keyPrefix}-u${String(tokenSeq++)}`}
              href={safeHref}
              target="_blank"
              rel="noopener noreferrer"
              className={ctx.classNames?.link}
              data-apsis-lounge-link="true"
            >
              {candidate}
            </a>,
          )
          i += candidate.length
          continue
        }
      }
    }

    // Strikethrough ~~...~~
    if (ch === '~' && text[i + 1] === '~' && !/\s/.test(text[i + 2] ?? ' ')) {
      const closeIdx = findDelimiterClose(text, i + 2, '~~', false)
      if (closeIdx !== -1) {
        flushPlain()
        const k = `${keyPrefix}-s${String(tokenSeq++)}`
        out.push(
          <del key={k}>{renderInlineNodes(text.slice(i + 2, closeIdx), ctx, k, depth + 1)}</del>,
        )
        i = closeIdx + 2
        continue
      }
    }

    // Bold + Italic ***...***
    if (ch === '*' && text[i + 1] === '*' && text[i + 2] === '*' && !/\s/.test(text[i + 3] ?? ' ')) {
      const closeIdx = findDelimiterClose(text, i + 3, '***', false)
      if (closeIdx !== -1) {
        flushPlain()
        const k = `${keyPrefix}-bi${String(tokenSeq++)}`
        out.push(
          <strong key={k}>
            <em>{renderInlineNodes(text.slice(i + 3, closeIdx), ctx, k, depth + 1)}</em>
          </strong>,
        )
        i = closeIdx + 3
        continue
      }
    }

    // Bold **...** or __...__
    if (
      (ch === '*' && text[i + 1] === '*') ||
      (ch === '_' && text[i + 1] === '_' && (i === 0 || !WORD_CHAR_RE.test(text[i - 1] ?? '')))
    ) {
      const delim = ch === '*' ? '**' : '__'
      if (!/\s/.test(text[i + 2] ?? ' ')) {
        const closeIdx = findDelimiterClose(text, i + 2, delim, ch === '_')
        if (closeIdx !== -1) {
          flushPlain()
          const k = `${keyPrefix}-b${String(tokenSeq++)}`
          out.push(
            <strong key={k}>
              {renderInlineNodes(text.slice(i + 2, closeIdx), ctx, k, depth + 1)}
            </strong>,
          )
          i = closeIdx + 2
          continue
        }
      }
    }

    // Italic *...* or _..._
    if (
      (ch === '*' && text[i + 1] !== '*') ||
      (ch === '_' && text[i + 1] !== '_' && (i === 0 || !WORD_CHAR_RE.test(text[i - 1] ?? '')))
    ) {
      if (!/\s/.test(text[i + 1] ?? ' ')) {
        const closeIdx = findDelimiterClose(text, i + 1, ch, ch === '_')
        if (closeIdx !== -1) {
          flushPlain()
          const k = `${keyPrefix}-i${String(tokenSeq++)}`
          out.push(
            <em key={k}>{renderInlineNodes(text.slice(i + 1, closeIdx), ctx, k, depth + 1)}</em>,
          )
          i = closeIdx + 1
          continue
        }
      }
    }

    plainBuf += ch
    i += 1
  }

  flushPlain()
  return out
}

// ---------------------------------------------------------------------------
// Fenced Code Block Component (Long-Code-Fold Compatible `.md-code-block`)
// ---------------------------------------------------------------------------

interface LoungeCodeBlockProps {
  readonly language: string
  readonly code: string
  readonly streaming: boolean
  readonly classNames?: LoungeMarkdownClassNames
  readonly t: ShellTranslate
}

function countCodeLinesFast(code: string): number {
  const end = code.endsWith('\n') ? code.length - 1 : code.length
  if (end <= 0) return 0
  let lines = 1
  for (let i = 0; i < end; i += 1) {
    if (code.charCodeAt(i) === 10) lines += 1
  }
  return lines
}

const LoungeCodeBlock = memo(function LoungeCodeBlock({
  language,
  code,
  streaming,
  classNames,
  t,
}: LoungeCodeBlockProps): ReactNode {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [])

  const scheduleReset = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      setCopyState('idle')
    }, COPY_FEEDBACK_MS)
  }, [])

  const handleCopy = useCallback(() => {
    const finishCopied = (): void => {
      setCopyState('copied')
      scheduleReset()
    }
    const finishFailed = (): void => {
      setCopyState('failed')
      scheduleReset()
    }

    try {
      const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
      if (clipboard && typeof clipboard.writeText === 'function') {
        void clipboard.writeText(code).then(finishCopied, finishFailed)
        return
      }
      finishFailed()
    } catch {
      finishFailed()
    }
  }, [code, scheduleReset])

  const langLabel = language.trim() || t('lounge.stream.codeBlockLanguageFallback')
  const lineCount = useMemo(() => countCodeLinesFast(code), [code])
  const copyLabel =
    copyState === 'copied'
      ? t('lounge.common.copied')
      : copyState === 'failed'
        ? t('lounge.common.copyFailed')
        : t('lounge.common.copy')

  return (
    <div
      className={cx('md-code-block', classNames?.codeBlock)}
      data-apsis-lounge-code-block="true"
      data-language={langLabel}
      data-streaming={streaming ? 'true' : 'false'}
      data-apsis-code-lines-hint={String(lineCount)}
    >
      <div className={classNames?.codeHeader} data-code-block-banner="true">
        <span className={classNames?.codeLang}>{langLabel}</span>
        <button
          type="button"
          className={classNames?.codeCopyBtn}
          data-apsis-lounge-code-copy="true"
          data-copied={copyState === 'copied' ? 'true' : 'false'}
          data-copy-state={copyState}
          onClick={handleCopy}
        >
          {copyLabel}
        </button>
      </div>
      <div className={classNames?.codeContent} data-code-block-content="true">
        <pre>
          <code>{code}</code>
        </pre>
      </div>
    </div>
  )
})

interface LoungeMarkdownTableProps {
  readonly headers: readonly string[]
  readonly alignments: readonly MarkdownTableAlignment[]
  readonly rows: readonly (readonly string[])[]
  readonly inlineCtx: InlineRenderContext
  readonly keyPrefix: string
}

const LoungeMarkdownTable = memo(function LoungeMarkdownTable({
  headers,
  alignments,
  rows,
  inlineCtx,
  keyPrefix,
}: LoungeMarkdownTableProps): ReactNode {
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const [scrollCue, setScrollCue] = useState<{ readonly left: boolean; readonly right: boolean }>({
    left: false,
    right: false,
  })

  const updateScrollCue = useCallback(() => {
    const el = wrapRef.current
    if (!el) return
    const maxScroll = el.scrollWidth - el.clientWidth
    const canRight = maxScroll > 2 && el.scrollLeft < maxScroll - 2
    const canLeft = maxScroll > 2 && el.scrollLeft > 2
    setScrollCue(prev =>
      prev.left === canLeft && prev.right === canRight ? prev : { left: canLeft, right: canRight },
    )
  }, [])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    updateScrollCue()
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(updateScrollCue)
      ro.observe(el)
      return () => ro.disconnect()
    }
    return undefined
  }, [updateScrollCue, headers.length, rows.length])

  return (
    <div
      className={inlineCtx.classNames?.tableShell}
      data-apsis-lounge-table-shell="true"
      data-scroll-left={scrollCue.left ? 'true' : 'false'}
      data-scroll-right={scrollCue.right ? 'true' : 'false'}
    >
      <div
        ref={wrapRef}
        className={inlineCtx.classNames?.tableWrap}
        data-apsis-lounge-table="true"
        onScroll={updateScrollCue}
      >
        <table className={inlineCtx.classNames?.table}>
          <thead>
            <tr>
              {headers.map((headerText, colIdx) => {
                const align = alignments[colIdx] ?? null
                return (
                  <th
                    key={`${keyPrefix}-th${String(colIdx)}`}
                    className={inlineCtx.classNames?.th}
                    style={align ? { textAlign: align } : undefined}
                  >
                    {renderInlineNodes(headerText, inlineCtx, `${keyPrefix}-th${String(colIdx)}`)}
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIdx) => (
              <tr key={`${keyPrefix}-tr${String(rowIdx)}`}>
                {row.map((cellText, colIdx) => {
                  const align = alignments[colIdx] ?? null
                  return (
                    <td
                      key={`${keyPrefix}-td${String(rowIdx)}-${String(colIdx)}`}
                      className={inlineCtx.classNames?.td}
                      style={align ? { textAlign: align } : undefined}
                    >
                      {renderInlineNodes(
                        cellText,
                        inlineCtx,
                        `${keyPrefix}-td${String(rowIdx)}-${String(colIdx)}`,
                      )}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
})

// ---------------------------------------------------------------------------
// Main Renderer Component
// ---------------------------------------------------------------------------

function renderBlocks(
  blocks: readonly MarkdownBlock[],
  inlineCtx: InlineRenderContext,
  streaming: boolean,
  t: ShellTranslate,
  keyPrefix: string,
  renderCodeBlock?: (ctx: LoungeCodeBlockRenderContext) => ReactNode | undefined,
  codeCounter?: { value: number },
): ReactNode[] {
  const counter = codeCounter ?? { value: 0 }
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-${String(index)}`
    switch (block.type) {
      case 'heading': {
        const children = renderInlineNodes(block.text, inlineCtx, `${key}-h`)
        const headingClass = inlineCtx.classNames?.heading
        if (block.level === 1) {
          return (
            <h1 key={key} className={headingClass} data-apsis-lounge-md-heading="1">
              {children}
            </h1>
          )
        }
        if (block.level === 2) {
          return (
            <h2 key={key} className={headingClass} data-apsis-lounge-md-heading="2">
              {children}
            </h2>
          )
        }
        if (block.level === 3) {
          return (
            <h3 key={key} className={headingClass} data-apsis-lounge-md-heading="3">
              {children}
            </h3>
          )
        }
        return (
          <h4 key={key} className={headingClass} data-apsis-lounge-md-heading="4">
            {children}
          </h4>
        )
      }
      case 'paragraph':
        return (
          <p key={key} className={inlineCtx.classNames?.paragraph}>
            {renderInlineNodes(block.text, inlineCtx, `${key}-p`)}
          </p>
        )
      case 'code': {
        const codeIndex = counter.value
        counter.value += 1
        const defaultNode = (
          <LoungeCodeBlock
            language={block.language}
            code={block.code}
            streaming={streaming}
            classNames={inlineCtx.classNames}
            t={t}
          />
        )
        if (renderCodeBlock) {
          const custom = renderCodeBlock({
            language: block.language,
            ...(block.meta ? { meta: block.meta } : {}),
            code: block.code,
            streaming,
            index: codeIndex,
            defaultNode,
          })
          if (custom !== undefined) {
            return <Fragment key={key}>{custom}</Fragment>
          }
        }
        return <Fragment key={key}>{defaultNode}</Fragment>
      }
      case 'blockquote':
        return (
          <blockquote key={key} className={inlineCtx.classNames?.blockquote}>
            {renderBlocks(
              block.blocks,
              inlineCtx,
              streaming,
              t,
              `${key}-q`,
              renderCodeBlock,
              counter,
            )}
          </blockquote>
        )
      case 'list': {
        const ListTag = block.ordered ? 'ol' : 'ul'
        const entries: readonly MarkdownListItem[] =
          block.nestedItems ?? block.items.map(text => ({ text }))
        return (
          <ListTag
            key={key}
            className={inlineCtx.classNames?.list}
            start={block.ordered && block.start !== 1 ? block.start : undefined}
          >
            {entries.map((entry, itemIdx) => {
              const liKey = `${key}-li${String(itemIdx)}`
              return (
                <li key={liKey} className={inlineCtx.classNames?.listItem}>
                  {entry.parts && entry.parts.length > 0 ? (
                    entry.parts.map((part, partIdx) =>
                      part.kind === 'text' ? (
                        <Fragment key={`${liKey}-p${String(partIdx)}`}>
                          {renderInlineNodes(part.text, inlineCtx, `${liKey}-p${String(partIdx)}`)}
                        </Fragment>
                      ) : (
                        <Fragment key={`${liKey}-b${String(partIdx)}`}>
                          {renderBlocks(
                            [part.block],
                            inlineCtx,
                            streaming,
                            t,
                            `${liKey}-b${String(partIdx)}`,
                            renderCodeBlock,
                            counter,
                          )}
                        </Fragment>
                      ),
                    )
                  ) : (
                    <>
                      {renderInlineNodes(entry.text, inlineCtx, liKey)}
                      {entry.children &&
                        entry.children.length > 0 &&
                        renderBlocks(
                          entry.children,
                          inlineCtx,
                          streaming,
                          t,
                          `${liKey}-sub`,
                          renderCodeBlock,
                          counter,
                        )}
                    </>
                  )}
                </li>
              )
            })}
          </ListTag>
        )
      }
      case 'table':
        return (
          <LoungeMarkdownTable
            key={key}
            headers={block.headers}
            alignments={block.alignments}
            rows={block.rows}
            inlineCtx={inlineCtx}
            keyPrefix={key}
          />
        )
      case 'hr':
        return <hr key={key} className={inlineCtx.classNames?.hr} />
    }
  })
}

/**
 * Lightweight, zero-XSS React Markdown renderer for Lounge group-chat & Star Atlas floating windows.
 * Never uses `dangerouslySetInnerHTML` or raw HTML execution, restricts links strictly to
 * `http(s)://`, supports GFM tables, highlights `@mention` tokens (including `@all` / `@全体`), and emits
 * `.md-code-block` + `[data-code-block-content]` compatible with shell-wide `attachLongCodeFoldManager`.
 */
export const LoungeMarkdown = memo(function LoungeMarkdown({
  text,
  mentions,
  streaming = false,
  renderCodeBlock,
  className,
  classNames,
  t: providedT,
}: LoungeMarkdownProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  const blocks = useMemo(() => parseMarkdownBlocks(text), [text])
  const inlineCtx = useMemo<InlineRenderContext>(
    () => ({ mentions, classNames }),
    [mentions, classNames],
  )
  const renderedBlocks = useMemo(
    () => renderBlocks(blocks, inlineCtx, streaming, t, 'md', renderCodeBlock),
    [blocks, inlineCtx, streaming, t, renderCodeBlock],
  )

  return (
    <div
      className={cx(classNames?.root, className)}
      data-apsis-lounge-markdown="true"
      data-streaming={streaming ? 'true' : 'false'}
    >
      {renderedBlocks}
    </div>
  )
})
