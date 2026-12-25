import type {
  ArtifactEntry,
  ArtifactKind,
  ArtifactLiveBlockRegistration,
  ArtifactVersionGroup,
} from './types.js'

const META_KV_RE = /\b(title|filename|file|name|id)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))/gi
const HTML_TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/i
const MD_HEADING_RE = /^[ ]{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/m
const MD_ANY_HEADING_RE = /^[ ]{0,3}#{1,6}[ \t]+\S/gm
const REACT_COMPONENT_NAME_RE =
  /(?:export\s+default\s+)?(?:function|const|class)\s+([A-Z][A-Za-z0-9_]*)\b/

export interface ParsedFenceBlock {
  readonly lang: string
  readonly meta: string
  readonly code: string
}

export interface ParsedFenceMeta {
  readonly title?: string
  readonly filename?: string
  readonly explicitId?: string
  readonly explicitArtifact: boolean
}

export function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function parseFenceMeta(meta?: string): ParsedFenceMeta {
  if (!meta || !meta.trim()) {
    return { explicitArtifact: false }
  }
  let title: string | undefined
  let filename: string | undefined
  let explicitId: string | undefined
  META_KV_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = META_KV_RE.exec(meta)) !== null) {
    const key = (match[1] ?? '').toLowerCase()
    const val = (match[2] ?? match[3] ?? match[4] ?? '').trim()
    if (!val) continue
    if (key === 'title') title = val
    else if (key === 'filename' || key === 'file' || key === 'name') filename = val
    else if (key === 'id') explicitId = val
  }
  const explicitArtifact =
    Boolean(title || filename || explicitId) || /\b(?:artifact|preview)\b/i.test(meta)
  return {
    ...(title ? { title } : {}),
    ...(filename ? { filename } : {}),
    ...(explicitId ? { explicitId } : {}),
    explicitArtifact,
  }
}

export function countLines(code: string): number {
  const len = code.length
  if (len === 0) return 0
  let count = 1
  for (let i = 0; i < len; i += 1) {
    const ch = code.charCodeAt(i)
    if (ch === 10) {
      count += 1
    } else if (ch === 13) {
      count += 1
      if (i + 1 < len && code.charCodeAt(i + 1) === 10) {
        i += 1
      }
    }
  }
  return count
}

/**
 * Determine whether a fenced code block should be treated as an Apsis Artifact.
 * - Always matches `mermaid`, `html`/`htm`, `svg`, `jsx`/`tsx`/`react`.
 * - Matches `markdown`/`md` only when explicitly tagged via meta OR substantial enough
 *   to be a standalone document (>= 2 headings, or >= 12 lines with heading / >= 400 chars).
 */
export function classifyArtifactFence(
  lang: string,
  code: string,
  meta?: string,
): ArtifactKind | null {
  const normalized = lang.trim().toLowerCase()
  if (normalized === 'mermaid') return 'mermaid'
  if (normalized === 'html' || normalized === 'htm') return 'html'
  if (normalized === 'svg') return 'svg'
  if (normalized === 'jsx' || normalized === 'tsx' || normalized === 'react') return 'react'
  if (normalized === 'markdown' || normalized === 'md') {
    const parsedMeta = parseFenceMeta(meta)
    if (parsedMeta.explicitArtifact) return 'markdown'
    const trimmed = code.trim()
    if (trimmed.length === 0) return null
    MD_ANY_HEADING_RE.lastIndex = 0
    const headings = trimmed.match(MD_ANY_HEADING_RE) ?? []
    if (headings.length >= 2) return 'markdown'
    const lines = countLines(trimmed)
    if (lines >= 12 && (headings.length >= 1 || trimmed.length >= 400)) {
      return 'markdown'
    }
    return null
  }
  return null
}

function inferMermaidLabel(code: string): string | undefined {
  const firstMeaningful = code
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith('%%'))
  if (!firstMeaningful) return undefined
  const lower = firstMeaningful.toLowerCase()
  if (lower.startsWith('flowchart') || lower.startsWith('graph')) return 'Flowchart'
  if (lower.startsWith('sequencediagram')) return 'Sequence Diagram'
  if (lower.startsWith('classdiagram')) return 'Class Diagram'
  if (lower.startsWith('statediagram')) return 'State Diagram'
  if (lower.startsWith('erdiagram')) return 'ER Diagram'
  if (lower.startsWith('gantt')) return 'Gantt Chart'
  if (lower.startsWith('pie')) return 'Pie Chart'
  if (lower.startsWith('mindmap')) return 'Mindmap'
  if (lower.startsWith('timeline')) return 'Timeline'
  if (lower.startsWith('gitgraph')) return 'Git Graph'
  return undefined
}

export function deriveArtifactTitle(
  kind: ArtifactKind,
  code: string,
  meta?: string,
  ordinal = 1,
): { readonly title: string; readonly semanticKey?: string } {
  const parsedMeta = parseFenceMeta(meta)
  // Prefer stable explicit `id` / `filename` over `title` for revision grouping,
  // while keeping the human-friendly `title` for display.
  const stableMetaKey = parsedMeta.explicitId
    ? `id:${parsedMeta.explicitId.toLowerCase()}`
    : parsedMeta.filename
      ? `file:${parsedMeta.filename.toLowerCase()}`
      : parsedMeta.title
        ? `meta:${parsedMeta.title.toLowerCase()}`
        : undefined
  if (parsedMeta.title) {
    return { title: parsedMeta.title, semanticKey: stableMetaKey }
  }
  if (parsedMeta.filename) {
    return { title: parsedMeta.filename, semanticKey: stableMetaKey }
  }
  if (parsedMeta.explicitId) {
    return { title: parsedMeta.explicitId, semanticKey: stableMetaKey }
  }

  if (kind === 'html' || kind === 'svg') {
    const titleMatch = HTML_TITLE_RE.exec(code)
    const extracted = titleMatch?.[1]?.replace(/\s+/g, ' ').trim()
    if (extracted && extracted.length > 0 && extracted.length <= 80) {
      return { title: extracted, semanticKey: `title:${extracted.toLowerCase()}` }
    }
  }

  if (kind === 'markdown') {
    const headingMatch = MD_HEADING_RE.exec(code)
    const heading = headingMatch?.[1]?.trim()
    if (heading && heading.length > 0 && heading.length <= 80) {
      return { title: heading, semanticKey: `heading:${heading.toLowerCase()}` }
    }
  }

  if (kind === 'react') {
    const compMatch = REACT_COMPONENT_NAME_RE.exec(code)
    const compName = compMatch?.[1]
    if (compName) {
      return { title: compName, semanticKey: `component:${compName.toLowerCase()}` }
    }
  }

  if (kind === 'mermaid') {
    const diagramLabel = inferMermaidLabel(code)
    if (diagramLabel) {
      return { title: diagramLabel }
    }
  }

  const defaults: Record<ArtifactKind, string> = {
    mermaid: 'Mermaid',
    html: 'HTML',
    svg: 'SVG',
    react: 'React',
    markdown: 'Markdown',
  }
  return { title: `${defaults[kind]} #${String(ordinal)}` }
}

function defaultExtensionForArtifact(kind: ArtifactKind, lang: string): string {
  switch (kind) {
    case 'mermaid':
      return 'mmd'
    case 'html':
      return 'html'
    case 'svg':
      return 'svg'
    case 'markdown':
      return 'md'
    case 'react':
      return lang === 'jsx' ? 'jsx' : 'tsx'
  }
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return cleaned || 'artifact'
}

export function deriveArtifactFilename(
  kind: ArtifactKind,
  lang: string,
  title: string,
  meta?: string,
): string {
  const parsedMeta = parseFenceMeta(meta)
  if (parsedMeta.filename) {
    const cleaned = parsedMeta.filename
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .split('/')
      .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
      .join('/')
    if (cleaned.length > 0) return cleaned
  }
  const ext = defaultExtensionForArtifact(kind, lang)
  return `artifacts/${sanitizeSlug(title)}.${ext}`
}

const FENCED_BLOCKS_CACHE_LIMIT = 256
const fencedBlocksCache = new Map<string, readonly ParsedFenceBlock[]>()

const FENCE_MARKER_RE = /^(`{3,}|~{3,})([^\n]*)$/
const LIST_MARKER_RE = /^(?:[-+*]|\d{1,9}[.)])([ \t]+|$)/

/** CommonMark §2.2 leading column count with 4-column tab stops. */
function countLeadingIndentCols(text: string): number {
  let cols = 0
  for (let idx = 0; idx < text.length; idx += 1) {
    const ch = text[idx]
    if (ch === ' ') cols += 1
    else if (ch === '\t') cols += 4 - (cols % 4)
    else break
  }
  return cols
}

/** Strip up to `maxCols` leading columns per CommonMark §2.2 (expanding partially-consumed tabs). */
function stripLeadingIndentCols(text: string, maxCols: number): string {
  if (maxCols <= 0) return text
  let cols = 0
  let idx = 0
  while (idx < text.length && cols < maxCols) {
    const ch = text[idx]
    if (ch === ' ') {
      cols += 1
      idx += 1
    } else if (ch === '\t') {
      const tabWidth = 4 - (cols % 4)
      if (cols + tabWidth <= maxCols) {
        cols += tabWidth
        idx += 1
      } else {
        const remaining = cols + tabWidth - maxCols
        return ' '.repeat(remaining) + text.slice(idx + 1)
      }
    } else {
      break
    }
  }
  return text.slice(idx)
}

/**
 * Linear O(n) iterative blockquote prefix consumer (zero regex backtracking even on 24+ nested `>`).
 * Consumes up to `maxDepth` markers (or all markers when `maxDepth` is omitted).
 */
function consumeBlockquotes(
  line: string,
  maxDepth = Number.POSITIVE_INFINITY,
): { readonly depth: number; readonly rest: string } {
  let pos = 0
  let depth = 0
  while (depth < maxDepth && pos < line.length) {
    let spaces = 0
    while (spaces < 3 && pos + spaces < line.length && line[pos + spaces] === ' ') {
      spaces += 1
    }
    if (line[pos + spaces] !== '>') break
    pos += spaces + 1
    if (line[pos] === ' ') pos += 1
    depth += 1
  }
  return { depth, rest: line.slice(pos) }
}

function extractFencedBlocksCached(markdown: string): readonly ParsedFenceBlock[] {
  if (!markdown || markdown.length === 0) return []
  // Fast reject when no fence delimiter exists anywhere in the text
  if (markdown.indexOf('```') === -1 && markdown.indexOf('~~~') === -1) {
    return []
  }

  const useCache = markdown.length >= 64
  if (useCache) {
    const hit = fencedBlocksCache.get(markdown)
    if (hit !== undefined) {
      return hit
    }
  }

  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const blocks: ParsedFenceBlock[] = []
  let i = 0
  let activeListDepth = 0
  const listIndentStack: number[] = []

  while (i < lines.length) {
    const line = lines[i] ?? ''
    const bq = consumeBlockquotes(line)
    if (bq.depth !== activeListDepth) {
      listIndentStack.length = 0
      activeListDepth = bq.depth
    }

    let rest = bq.rest
    let containerIndent = 0

    // Maintain a CommonMark §5.2 list container indentation stack so dedenting out of a nested
    // child list restores the enclosing parent list item's valid content column.
    const leadingCols = countLeadingIndentCols(rest)
    const afterLeading = stripLeadingIndentCols(rest, leadingCols)
    if (afterLeading.length === 0) {
      // Blank line keeps active list container stack alive for loose list items
      i += 1
      continue
    }
    while (
      listIndentStack.length > 0 &&
      listIndentStack[listIndentStack.length - 1]! > leadingCols
    ) {
      listIndentStack.pop()
    }
    const parentIndent =
      listIndentStack.length > 0 ? listIndentStack[listIndentStack.length - 1]! : 0
    const listMatch =
      leadingCols <= parentIndent + 3 ? LIST_MARKER_RE.exec(afterLeading) : null

    if (listMatch) {
      const markerTotal = listMatch[0].length
      const trailingSpaceLen = listMatch[1]?.length ?? 0
      // CommonMark §5.2: if a list marker is followed by 5+ spaces (indented code), content indent is marker + 1
      const effectiveMarkerSpaces = trailingSpaceLen >= 5 ? 1 : Math.max(1, trailingSpaceLen)
      const markerWidth = markerTotal - trailingSpaceLen + effectiveMarkerSpaces
      containerIndent = leadingCols + markerWidth
      listIndentStack.push(containerIndent)
      activeListDepth = bq.depth
      rest = stripLeadingIndentCols(rest, containerIndent)
    } else if (parentIndent > 0) {
      containerIndent = parentIndent
      rest = stripLeadingIndentCols(rest, containerIndent)
    }

    // Per CommonMark §4.5, opening fence indentation relative to container MUST be 0..3 spaces
    // (top-level 4-space indented code blocks are NOT fenced artifacts!).
    const fenceIndent = countLeadingIndentCols(rest)
    if (fenceIndent > 3) {
      i += 1
      continue
    }
    const openMatch = FENCE_MARKER_RE.exec(stripLeadingIndentCols(rest, fenceIndent))
    if (!openMatch) {
      i += 1
      continue
    }

    const marker = openMatch[1]!
    const markerChar = marker[0]!
    const markerLen = marker.length
    const infoRaw = (openMatch[2] ?? '').trim()
    // Backtick info strings cannot contain backticks per CommonMark §4.5
    if (markerChar === '`' && infoRaw.includes('`')) {
      i += 1
      continue
    }
    const langMatch = /^([\w-]+)/.exec(infoRaw)
    const lang = (langMatch?.[1] ?? '').toLowerCase()
    const meta = langMatch ? infoRaw.slice(langMatch[0].length).trim() : infoRaw
    const closeRe = new RegExp(
      `^[ ]{0,3}${markerChar === '`' ? '`' : '~'}{${String(markerLen)},}[ \\t]*$`,
    )

    const bodyLines: string[] = []
    i += 1
    let closed = false
    while (i < lines.length) {
      const cur = lines[i] ?? ''
      const curBq = consumeBlockquotes(cur, bq.depth)
      if (curBq.depth < bq.depth) {
        // Exited blockquote container before closing fence
        break
      }
      if (
        containerIndent > 0 &&
        curBq.rest.trim().length > 0 &&
        countLeadingIndentCols(curBq.rest) < containerIndent
      ) {
        // Exited enclosing list container before closing fence
        break
      }
      // Strip container (list) indentation first (supporting 4-column CommonMark tab stops), then
      // evaluate CommonMark §4.5 closing fence (0..3 spaces) BEFORE stripping `fenceIndent`, so
      // inner indented markers like `    ``` ` inside a 2-space fence are NEVER mistaken for close!
      const afterContainer = stripLeadingIndentCols(curBq.rest, containerIndent)
      if (closeRe.test(afterContainer)) {
        closed = true
        i += 1
        break
      }
      bodyLines.push(stripLeadingIndentCols(afterContainer, fenceIndent))
      i += 1
    }
    if (closed && lang.length > 0) {
      blocks.push({ lang, meta, code: bodyLines.join('\n') })
    }
  }

  if (useCache) {
    if (fencedBlocksCache.size >= FENCED_BLOCKS_CACHE_LIMIT) {
      const oldestKey = fencedBlocksCache.keys().next().value
      if (oldestKey !== undefined) {
        fencedBlocksCache.delete(oldestKey)
      }
    }
    fencedBlocksCache.set(markdown, blocks)
  }

  return blocks
}

/**
 * CommonMark-compatible fenced block extractor handling both ```` ``` ```` and `~~~`
 * fences of arbitrary backtick/tilde counts (preserving nested shorter fences).
 */
export function extractFencedBlocksFromMarkdown(markdown: string): ParsedFenceBlock[] {
  const cached = extractFencedBlocksCached(markdown)
  return cached.length === 0 ? [] : cached.slice()
}

function collectTextFromBlocks(blocks: unknown, out: string[]): void {
  if (!Array.isArray(blocks)) return
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    const rec = block as Record<string, unknown>
    if (rec.kind === 'text' && typeof rec.text === 'string' && rec.text.length > 0) {
      out.push(rec.text)
    } else if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.length > 0) {
      out.push(rec.text)
    }
  }
}

function collectTextFromNodeOrEvent(item: unknown, out: string[]): void {
  if (!item || typeof item !== 'object') return
  const rec = item as Record<string, unknown>
  const kind = typeof rec.kind === 'string' ? rec.kind : undefined
  const type = typeof rec.type === 'string' ? rec.type : undefined
  const role = typeof rec.role === 'string' ? rec.role : undefined

  const isAssistant =
    kind === 'assistant-step' ||
    kind === 'assistant' ||
    type === 'assistant-step' ||
    type === 'assistant' ||
    type === 'assistant/message' ||
    role === 'assistant'

  if (!isAssistant) return

  const data = rec.data && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : undefined
  // Skip sentinel turn-version recovery assistant records (`turn: 0, step: 0`) appended by
  // `@apsis-ai/agent-profile` for model-surface restoration; `ui-chat` never displays them as
  // separate rows, so event-source scanning must exclude them to stay 1:1 with `useChat` (`UX4-P2-14`).
  if (type === 'assistant/message' && data?.turn === 0 && data?.step === 0) {
    return
  }
  if (data) {
    collectTextFromBlocks(data.blocks, out)
    if (typeof data.text === 'string' && data.text.length > 0) out.push(data.text)
    if (typeof data.content === 'string' && data.content.length > 0) out.push(data.content)
    // Real DSH 0.2.2-rc.3 durable `assistant/message` event shape: `event.data.message.content`
    const message =
      data.message && typeof data.message === 'object'
        ? (data.message as Record<string, unknown>)
        : undefined
    if (message) {
      if (typeof message.content === 'string' && message.content.length > 0) {
        out.push(message.content)
      } else {
        collectTextFromBlocks(message.content, out)
      }
      collectTextFromBlocks(message.blocks, out)
      if (typeof message.text === 'string' && message.text.length > 0) {
        out.push(message.text)
      }
    }
  }

  collectTextFromBlocks(rec.blocks, out)
  if (typeof rec.text === 'string' && rec.text.length > 0) out.push(rec.text)
  if (typeof rec.content === 'string' && rec.content.length > 0) out.push(rec.content)
}

/** Extract chronological assistant Markdown text segments from a DSH `useChat` snapshot. */
export function extractAssistantTextsFromChatSnapshot(snapshot: unknown): string[] {
  if (!snapshot || typeof snapshot !== 'object') return []
  const rec = snapshot as Record<string, unknown>
  const out: string[] = []

  const legacy = rec.legacy as Record<string, unknown> | undefined
  if (legacy && Array.isArray(legacy.nodes)) {
    for (const node of legacy.nodes) collectTextFromNodeOrEvent(node, out)
    return out
  }

  const nodesStore = rec.nodes as
    | { values?: () => readonly unknown[]; get?: (id: string) => unknown }
    | undefined
  if (Array.isArray(rec.order) && nodesStore && typeof nodesStore.get === 'function') {
    for (const id of rec.order) {
      if (typeof id === 'string') {
        collectTextFromNodeOrEvent(nodesStore.get(id), out)
      }
    }
    return out
  }
  if (Array.isArray(rec.nodes)) {
    for (const node of rec.nodes) collectTextFromNodeOrEvent(node, out)
    return out
  }
  if (nodesStore && typeof nodesStore.values === 'function') {
    const values = nodesStore.values()
    if (Array.isArray(values)) {
      for (const node of values) collectTextFromNodeOrEvent(node, out)
    } else if (values && typeof (values as Iterable<unknown>)[Symbol.iterator] === 'function') {
      for (const node of values as Iterable<unknown>) collectTextFromNodeOrEvent(node, out)
    }
    return out
  }
  return out
}

/** Extract chronological assistant Markdown text segments from `sessions.binding(id).eventSource`. */
export function extractAssistantTextsFromEventSourceSnapshot(snapshot: unknown): string[] {
  if (!snapshot || typeof snapshot !== 'object') return []
  const rec = snapshot as Record<string, unknown>
  const out: string[] = []

  if (Array.isArray(rec.entries)) {
    for (const entry of rec.entries) {
      if (!entry || typeof entry !== 'object') continue
      const ev = (entry as { readonly event?: unknown }).event ?? entry
      collectTextFromNodeOrEvent(ev, out)
    }
    return out
  }
  if (Array.isArray(rec.events)) {
    for (const ev of rec.events) collectTextFromNodeOrEvent(ev, out)
  }
  return out
}

/**
 * Unified assistant-text selector shared by BOTH the Right-Wing Artifacts list and the
 * Artifact Canvas tab (`UX4-P2-14`), guaranteeing identical artifact IDs and version numbering
 * across turn-version restores and live updates.
 */
export function resolveSessionArtifactAssistantTexts(
  chatSnapshot: unknown,
  eventSourceSnapshot: unknown,
): readonly string[] {
  const fromChat = extractAssistantTextsFromChatSnapshot(chatSnapshot)
  if (fromChat.length > 0) return fromChat
  return extractAssistantTextsFromEventSourceSnapshot(eventSourceSnapshot)
}

export interface ArtifactPresentedFileItem {
  readonly path: string
  readonly basename: string
  readonly directory?: string
  readonly ext: string
}

const CONTROL_CHAR_PATH_RE = /[\u0000-\u001f\u007f]/

function buildPresentedFileItem(rawPath: string): ArtifactPresentedFileItem | null {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return null
  if (CONTROL_CHAR_PATH_RE.test(rawPath)) return null
  const norm = rawPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  if (!norm) return null
  const slash = norm.lastIndexOf('/')
  const basename = slash >= 0 ? norm.slice(slash + 1) : norm
  const directory = slash > 0 ? norm.slice(0, slash) : undefined
  if (!basename) return null
  const dot = basename.lastIndexOf('.')
  const ext = dot > 0 && dot < basename.length - 1 ? basename.slice(dot + 1).toUpperCase().slice(0, 6) : 'FILE'
  return {
    path: rawPath,
    basename,
    ...(directory ? { directory } : {}),
    ext,
  }
}

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/

function buildPresentedFileDedupeKey(rawPath: string, workspaceCwd?: string | null): string {
  const norm = rawPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  const isCaseInsensitiveWindows =
    WINDOWS_DRIVE_PATH_RE.test(rawPath) ||
    (typeof workspaceCwd === 'string' && WINDOWS_DRIVE_PATH_RE.test(workspaceCwd.trim()))
  return isCaseInsensitiveWindows ? norm.toLowerCase() : norm
}

function collectPresentedItemsFromChat(
  snapshot: unknown,
  workspaceCwd?: string | null,
): readonly ArtifactPresentedFileItem[] {
  if (!snapshot || typeof snapshot !== 'object') return []
  const timeline = (snapshot as { readonly timeline?: unknown }).timeline
  if (!timeline || typeof timeline !== 'object') return []
  const tl = timeline as {
    readonly turnOrder?: readonly number[]
    readonly turns?: ReadonlyMap<number, unknown> | Readonly<Record<string, unknown>>
  }
  const turns = tl.turns
  if (!turns) return []

  const dedup = new Map<string, ArtifactPresentedFileItem>()
  const order: string[] = []
  const readTurn = (turnId: number | string): unknown =>
    turns instanceof Map ? turns.get(Number(turnId)) : (turns as Readonly<Record<string, unknown>>)[String(turnId)]

  const keys: readonly (number | string)[] = Array.isArray(tl.turnOrder)
    ? tl.turnOrder
    : turns instanceof Map
      ? Array.from(turns.keys())
      : Object.keys(turns)

  for (const turnId of keys) {
    const loc = readTurn(turnId) as { readonly data?: { get?(k: string): unknown } } | undefined
    const deliv = loc?.data?.get?.('deliverables') as
      | { readonly presented?: readonly { readonly path?: unknown }[] }
      | undefined
    if (!Array.isArray(deliv?.presented)) continue
    for (const item of deliv.presented) {
      if (!item || typeof item !== 'object' || typeof item.path !== 'string') continue
      const parsed = buildPresentedFileItem(item.path)
      if (!parsed) continue
      const key = buildPresentedFileDedupeKey(parsed.path, workspaceCwd)
      if (!dedup.has(key)) order.push(key)
      dedup.set(key, parsed)
    }
  }
  return order.map((k) => dedup.get(k)!).filter(Boolean)
}

function collectPresentedItemsFromEventSource(
  snapshot: unknown,
  workspaceCwd?: string | null,
): readonly ArtifactPresentedFileItem[] {
  if (!snapshot || typeof snapshot !== 'object') return []
  const rec = snapshot as Record<string, unknown>
  const rawEvents: unknown[] = Array.isArray(rec.entries)
    ? rec.entries.map((entry) =>
        entry && typeof entry === 'object' ? ((entry as { readonly event?: unknown }).event ?? entry) : null,
      )
    : Array.isArray(rec.events)
      ? rec.events
      : []

  const dedup = new Map<string, ArtifactPresentedFileItem>()
  const order: string[] = []

  for (const rawEv of rawEvents) {
    if (!rawEv || typeof rawEv !== 'object') continue
    const ev = rawEv as Record<string, unknown>
    if (ev.type !== 'deliverables/presented') continue
    const data = ev.data && typeof ev.data === 'object' ? (ev.data as Record<string, unknown>) : undefined
    if (!data || !Array.isArray(data.files)) continue
    for (const f of data.files) {
      if (!f || typeof f !== 'object') continue
      const rawPath = (f as { readonly path?: unknown }).path
      if (typeof rawPath !== 'string') continue
      const parsed = buildPresentedFileItem(rawPath)
      if (!parsed) continue
      const key = buildPresentedFileDedupeKey(parsed.path, workspaceCwd)
      if (!dedup.has(key)) order.push(key)
      dedup.set(key, parsed)
    }
  }
  return order.map((k) => dedup.get(k)!).filter(Boolean)
}

/**
 * Resolve deduplicated `deliverables/presented` files from the active session so Artifact Canvas
 * empty state can link directly into DSH's native Document Preview tabs without duplicating renderers.
 * Preserves exact filename case in case-sensitive or unknown workspaces (`U17`).
 */
export function resolveSessionPresentedFiles(
  chatSnapshot: unknown,
  eventSourceSnapshot: unknown,
  filterPath?: (path: string) => boolean,
  workspaceCwd?: string | null,
): readonly ArtifactPresentedFileItem[] {
  const fromChat = collectPresentedItemsFromChat(chatSnapshot, workspaceCwd)
  const raw =
    fromChat.length > 0 ? fromChat : collectPresentedItemsFromEventSource(eventSourceSnapshot, workspaceCwd)
  if (raw.length === 0) return []
  return filterPath ? raw.filter((item) => filterPath(item.path)) : raw
}

export interface ScannedArtifactsResult {
  readonly entries: readonly ArtifactEntry[]
  readonly groups: readonly ArtifactVersionGroup[]
}

export function buildArtifactFingerprint(
  kind: ArtifactKind,
  lang: string,
  code: string,
  meta?: string,
): string {
  return `${kind}:${fnv1a32Hex(`${lang}\u0000${meta ?? ''}\u0000${code}`)}`
}

/**
 * Scan ordered assistant markdown segments (plus any live mounted fence registrations)
 * into deterministic `ArtifactEntry` items grouped into `v1 / v2 / ...` version chains.
 */
export function scanArtifactsFromSources(
  markdownTexts: readonly string[],
  liveRegistrations: readonly ArtifactLiveBlockRegistration[] = [],
): ScannedArtifactsResult {
  const rawBlocks: ArtifactLiveBlockRegistration[] = []
  const seenFingerprints = new Set<string>()
  const hasHistoryTexts = markdownTexts.some((text) => text.trim().length > 0)

  for (const text of markdownTexts) {
    for (const fence of extractFencedBlocksCached(text)) {
      const kind = classifyArtifactFence(fence.lang, fence.code, fence.meta)
      if (!kind) continue
      const fp = buildArtifactFingerprint(kind, fence.lang, fence.code, fence.meta)
      seenFingerprints.add(fp)
      rawBlocks.push({ kind, lang: fence.lang, code: fence.code, meta: fence.meta })
    }
  }

  // When conversation history is present, prune stale chat `liveRegistrations` that no longer
  // appear in active history (avoiding ghost artifacts after regeneration/rollback), while
  // preserving document-originated artifacts (e.g. Mermaid zoomed from a workspace `.md` file).
  for (const reg of liveRegistrations) {
    if (hasHistoryTexts && reg.origin !== 'document') continue
    const fp = buildArtifactFingerprint(reg.kind, reg.lang, reg.code, reg.meta)
    if (!seenFingerprints.has(fp)) {
      seenFingerprints.add(fp)
      rawBlocks.push(reg)
    }
  }

  const perKindCount = new Map<ArtifactKind, number>()
  const groupedRaw = new Map<
    string,
    Array<{
      readonly kind: ArtifactKind
      readonly lang: string
      readonly code: string
      readonly meta?: string
      readonly title: string
      readonly filename: string
      readonly sourceIndex: number
    }>
  >()
  const groupOrder: string[] = []

  for (let idx = 0; idx < rawBlocks.length; idx += 1) {
    const block = rawBlocks[idx]!
    const ordinal = (perKindCount.get(block.kind) ?? 0) + 1
    perKindCount.set(block.kind, ordinal)

    const { title, semanticKey } = deriveArtifactTitle(block.kind, block.code, block.meta, ordinal)
    const filename = deriveArtifactFilename(block.kind, block.lang, title, block.meta)
    const groupKey = semanticKey ? `${block.kind}:${semanticKey}` : `${block.kind}:default`

    let bucket = groupedRaw.get(groupKey)
    if (!bucket) {
      bucket = []
      groupedRaw.set(groupKey, bucket)
      groupOrder.push(groupKey)
    }
    bucket.push({
      kind: block.kind,
      lang: block.lang,
      code: block.code,
      ...(block.meta ? { meta: block.meta } : {}),
      title,
      filename,
      sourceIndex: idx,
    })
  }

  const allEntries: ArtifactEntry[] = []
  const groups: ArtifactVersionGroup[] = []

  for (const groupKey of groupOrder) {
    const bucket = groupedRaw.get(groupKey)!
    const totalVersions = bucket.length
    const versions: ArtifactEntry[] = bucket.map((item, vIdx) => {
      const version = vIdx + 1
      const id = `${buildArtifactFingerprint(item.kind, item.lang, item.code, item.meta)}-v${String(version)}-${String(item.sourceIndex)}`
      return {
        id,
        groupKey,
        version,
        totalVersions,
        kind: item.kind,
        lang: item.lang,
        title: item.title,
        filename: item.filename,
        code: item.code,
        ...(item.meta ? { meta: item.meta } : {}),
        lineCount: countLines(item.code),
        sourceIndex: item.sourceIndex,
      }
    })
    const latest = versions[versions.length - 1]!
    groups.push({
      groupKey,
      kind: latest.kind,
      title: latest.title,
      filename: latest.filename,
      versions,
      latest,
    })
    allEntries.push(...versions)
  }

  allEntries.sort((a, b) => a.sourceIndex - b.sourceIndex)
  return { entries: allEntries, groups }
}

// ---------------------------------------------------------------------------
// Reactive per-session Artifact Store (`useSyncExternalStore`-compatible)
// ---------------------------------------------------------------------------

export interface ArtifactSessionSelection {
  readonly artifactId?: string
  readonly fingerprint?: string
  readonly groupKey?: string
}

export interface ArtifactStoreSnapshot {
  readonly revision: number
  readonly liveBySession: Readonly<Record<string, readonly ArtifactLiveBlockRegistration[]>>
  readonly selectionBySession: Readonly<Record<string, ArtifactSessionSelection>>
  /** Per-session, per-artifact external HTTPS opt-in map keyed by `${sessionKey}::${artifactId}` (STRICTLY `false` by default). */
  readonly allowExternalByKey: Readonly<Record<string, boolean>>
}

export interface ArtifactStore {
  readonly getSnapshot: () => ArtifactStoreSnapshot
  readonly subscribe: (listener: () => void) => () => void
  readonly registerLiveBlock: (sessionId: string, block: ArtifactLiveBlockRegistration) => string
  readonly selectArtifact: (sessionId: string, selection: ArtifactSessionSelection) => void
  readonly getAllowExternal: (sessionId: string, artifactId: string) => boolean
  readonly setAllowExternal: (sessionId: string, artifactId: string, allow: boolean) => void
  readonly setActiveSession?: (sessionId: string | null | undefined) => void
  readonly clearSession: (sessionId: string) => void
  readonly clear: () => void
}

export interface CreateArtifactStoreOptions {
  /** Maximum number of inactive sessions retained in memory before LRU eviction (`U03`). */
  readonly maxInactiveSessions?: number
}

export const DEFAULT_MAX_INACTIVE_ARTIFACT_SESSIONS = 32

const DEFAULT_SESSION_BUCKET = '__default__'

export function normalizeArtifactSessionKey(sessionId: string | null | undefined): string {
  if (typeof sessionId !== 'string') return DEFAULT_SESSION_BUCKET
  const trimmed = sessionId.trim()
  return trimmed.length > 0 ? trimmed : DEFAULT_SESSION_BUCKET
}

export function makeArtifactExternalKey(
  sessionId: string | null | undefined,
  artifactId: string,
): string {
  return `${normalizeArtifactSessionKey(sessionId)}::${artifactId}`
}

function expandSessionCleanupKeys(sessionId: string | null | undefined): readonly string[] {
  const primary = normalizeArtifactSessionKey(sessionId)
  if (primary === DEFAULT_SESSION_BUCKET) return [primary]
  if (primary.startsWith('s_') && primary.length > 2) {
    return [primary, primary.slice(2)]
  }
  return [primary, `s_${primary}`]
}

export function createArtifactStore(options: CreateArtifactStoreOptions = {}): ArtifactStore {
  const maxInactiveSessions =
    typeof options.maxInactiveSessions === 'number' &&
    Number.isFinite(options.maxInactiveSessions) &&
    options.maxInactiveSessions >= 1
      ? Math.floor(options.maxInactiveSessions)
      : DEFAULT_MAX_INACTIVE_ARTIFACT_SESSIONS

  const listeners = new Set<() => void>()
  let revision = 0
  let liveBySession: Record<string, readonly ArtifactLiveBlockRegistration[]> = {}
  let selectionBySession: Record<string, ArtifactSessionSelection> = {}
  let allowExternalByKey: Record<string, boolean> = {}
  let activeSessionKey: string | null = null

  // Per-session fingerprint -> index cache eliminates O(N) re-hashing on every `registerLiveBlock` (`U03`).
  const fingerprintIndexBySession = new Map<string, Map<string, number>>()
  // LRU insertion order of tracked session keys (oldest first).
  const trackedSessionOrder = new Set<string>()

  let snapshot: ArtifactStoreSnapshot = {
    revision,
    liveBySession,
    selectionBySession,
    allowExternalByKey,
  }

  const emit = (): void => {
    revision += 1
    snapshot = {
      revision,
      liveBySession,
      selectionBySession,
      allowExternalByKey,
    }
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // Isolate subscriber failures.
      }
    }
  }

  const deleteSessionKeyInternal = (key: string): boolean => {
    const prefix = `${key}::`
    let changed = false
    trackedSessionOrder.delete(key)
    fingerprintIndexBySession.delete(key)
    if (Object.prototype.hasOwnProperty.call(liveBySession, key)) {
      const nextLive = { ...liveBySession }
      delete nextLive[key]
      liveBySession = nextLive
      changed = true
    }
    if (Object.prototype.hasOwnProperty.call(selectionBySession, key)) {
      const nextSel = { ...selectionBySession }
      delete nextSel[key]
      selectionBySession = nextSel
      changed = true
    }
    const remainingExternal: Record<string, boolean> = {}
    let removedExternal = false
    for (const [k, v] of Object.entries(allowExternalByKey)) {
      if (k.startsWith(prefix)) {
        removedExternal = true
      } else {
        remainingExternal[k] = v
      }
    }
    if (removedExternal) {
      allowExternalByKey = remainingExternal
      changed = true
    }
    return changed
  }

  const touchSessionAndEvict = (key: string): void => {
    trackedSessionOrder.delete(key)
    trackedSessionOrder.add(key)

    let inactiveCount = 0
    for (const candidate of trackedSessionOrder) {
      if (candidate !== activeSessionKey) {
        inactiveCount += 1
      }
    }
    if (inactiveCount <= maxInactiveSessions) return

    for (const candidate of [...trackedSessionOrder]) {
      if (inactiveCount <= maxInactiveSessions) break
      if (candidate === activeSessionKey || candidate === key) continue
      deleteSessionKeyInternal(candidate)
      inactiveCount -= 1
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setActiveSession(sessionId: string | null | undefined): void {
      activeSessionKey =
        typeof sessionId === 'string' && sessionId.trim().length > 0
          ? normalizeArtifactSessionKey(sessionId)
          : null
      if (activeSessionKey && trackedSessionOrder.has(activeSessionKey)) {
        trackedSessionOrder.delete(activeSessionKey)
        trackedSessionOrder.add(activeSessionKey)
      }
    },
    registerLiveBlock(sessionId: string, block: ArtifactLiveBlockRegistration): string {
      const key = normalizeArtifactSessionKey(sessionId)
      const fp = buildArtifactFingerprint(block.kind, block.lang, block.code, block.meta)
      const existing = liveBySession[key] ?? []
      let fpIndex = fingerprintIndexBySession.get(key)
      if (!fpIndex) {
        fpIndex = new Map<string, number>()
        for (let i = 0; i < existing.length; i += 1) {
          const item = existing[i]!
          fpIndex.set(buildArtifactFingerprint(item.kind, item.lang, item.code, item.meta), i)
        }
        fingerprintIndexBySession.set(key, fpIndex)
      }
      const existingIdx = fpIndex.get(fp)
      if (existingIdx !== undefined) {
        touchSessionAndEvict(key)
        const prevItem = existing[existingIdx]!
        if (prevItem.origin === block.origin || block.origin !== 'document') {
          return fp
        }
        const nextList = [...existing]
        nextList[existingIdx] = { ...prevItem, origin: 'document' }
        liveBySession = { ...liveBySession, [key]: nextList }
        emit()
        return fp
      }
      const nextList = [...existing, block]
      fpIndex.set(fp, nextList.length - 1)
      liveBySession = {
        ...liveBySession,
        [key]: nextList,
      }
      touchSessionAndEvict(key)
      emit()
      return fp
    },
    selectArtifact(sessionId: string, selection: ArtifactSessionSelection): void {
      const key = normalizeArtifactSessionKey(sessionId)
      const prev = selectionBySession[key]
      if (
        prev &&
        prev.artifactId === selection.artifactId &&
        prev.fingerprint === selection.fingerprint &&
        prev.groupKey === selection.groupKey
      ) {
        touchSessionAndEvict(key)
        return
      }
      selectionBySession = {
        ...selectionBySession,
        [key]: selection,
      }
      touchSessionAndEvict(key)
      emit()
    },
    getAllowExternal(sessionId: string, artifactId: string): boolean {
      return allowExternalByKey[makeArtifactExternalKey(sessionId, artifactId)] === true
    },
    setAllowExternal(sessionId: string, artifactId: string, allow: boolean): void {
      const key = normalizeArtifactSessionKey(sessionId)
      const compositeKey = makeArtifactExternalKey(sessionId, artifactId)
      const normalized = Boolean(allow)
      if ((allowExternalByKey[compositeKey] === true) === normalized) return
      if (!normalized) {
        const next = { ...allowExternalByKey }
        delete next[compositeKey]
        allowExternalByKey = next
      } else {
        allowExternalByKey = {
          ...allowExternalByKey,
          [compositeKey]: true,
        }
        touchSessionAndEvict(key)
      }
      emit()
    },
    clearSession(sessionId: string): void {
      let changed = false
      for (const candidateKey of expandSessionCleanupKeys(sessionId)) {
        if (deleteSessionKeyInternal(candidateKey)) {
          changed = true
        }
      }
      if (changed) emit()
    },
    clear(): void {
      liveBySession = {}
      selectionBySession = {}
      allowExternalByKey = {}
      fingerprintIndexBySession.clear()
      trackedSessionOrder.clear()
      activeSessionKey = null
      emit()
    },
  }
}
