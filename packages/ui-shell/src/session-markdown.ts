import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'

/** Authenticated Host route exporting a human-readable, tool-noise-free Markdown transcript (`W-18`). */
export const APSIS_SESSION_MARKDOWN_ROUTE_PATH = '/api/apsis/ui-shell/session.markdown' as const

export type SessionMarkdownLang = 'zh' | 'en'

export interface FormatApsisSessionMarkdownOptions {
  readonly lang?: SessionMarkdownLang
  readonly assistantName?: string | null
  readonly exportedAt?: Date | number
  readonly fallbackTitle?: string
}

export interface HostSessionQueryServiceLike {
  readSession(sessionId: string): Promise<{ readonly events: readonly unknown[] }>
}

export interface HostAgentProfileLookupLike {
  resolveAgentIdForSession?(sessionOrId: string): string
  getProfile?(agentId: string): { readonly displayName?: string } | undefined
}

export interface HostSessionMarkdownLookupContextLike {
  get?(key: string): unknown
}

export interface MountSessionMarkdownWebRouteOptions {
  readonly webServer: WebServer
  readonly rejectUnauthorized: (req: IncomingMessage) => number | undefined
  readonly lookupContext: HostSessionMarkdownLookupContextLike
  readonly now?: () => Date
}

const MAX_SESSION_ID_LENGTH = 256
const MAX_DISPLAYED_TOOL_TYPES = 8
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|svg|avif|heic|heif|ico|tiff?)$/i
const AUDIO_EXT_RE = /\.(?:mp3|wav|m4a|ogg|oga|flac|aac|opus|wma|aiff?)$/i
const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|mkv|avi|m4v|wmv|flv|mpeg|mpg|ogv)$/i

const IGNORED_NON_TEXT_BLOCK_TYPES = new Set<string>([
  'thinking',
  'reasoning',
  'redacted-thinking',
  'redacted_thinking',
  'tool-call',
  'tool_call',
  'tool-use',
  'tool_use',
  'tool-result',
  'tool_result',
])

const TOOL_CALL_BLOCK_TYPES = new Set<string>(['tool-call', 'tool_call', 'tool-use', 'tool_use'])

interface RawEventLike {
  readonly seq?: number
  readonly type?: string
  readonly ignorable?: boolean
  readonly surfaceOp?: string
  readonly data?: Record<string, unknown>
}

interface AttachmentRefLike {
  readonly attachmentId?: string
  readonly id?: string
  readonly name?: string
  readonly filename?: string
  readonly mediaType?: string
  readonly mimeType?: string
  readonly width?: number
  readonly height?: number
  readonly bytes?: number
  readonly size?: number
  readonly duration?: number
  readonly durationSec?: number
  readonly durationMs?: number
}

interface ExtractedContent {
  readonly text: string
  readonly mediaNotes: readonly string[]
}

interface TranscriptEntry {
  readonly kind: 'user' | 'assistant'
  readonly text: string
  readonly mediaNotes: readonly string[]
  readonly toolCounts?: ReadonlyMap<string, number>
}

interface SupersededRange {
  readonly startSeq: number
  readonly endSeq: number
}

function padTwo(n: number): string {
  return String(n).padStart(2, '0')
}

function formatExportTimestamp(date: Date): string {
  return `${String(date.getFullYear())}-${padTwo(date.getMonth() + 1)}-${padTwo(date.getDate())} ${padTwo(date.getHours())}:${padTwo(date.getMinutes())}`
}

function normalizeSingleLine(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/\r\n?|\n/gu, ' ').replace(/\s+/gu, ' ').trim()
}

function trimBlankEdgeLines(text: string): string {
  const lines = text.replace(/\r\n?/gu, '\n').split('\n')
  let start = 0
  let end = lines.length
  while (start < end && (lines[start]?.trim() ?? '') === '') start += 1
  while (end > start && (lines[end - 1]?.trim() ?? '') === '') end -= 1
  return lines.slice(start, end).join('\n')
}

function openingFence(line: string): { readonly character: string; readonly length: number } | undefined {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line)
  if (!match) return undefined
  const marker = match[1] ?? ''
  const info = match[2] ?? ''
  if (marker.startsWith('`') && info.includes('`')) return undefined
  return {
    character: marker.slice(0, 1),
    length: marker.length,
  }
}

function closesFence(line: string, fence: { readonly character: string; readonly length: number }): boolean {
  return new RegExp(`^ {0,3}${fence.character}{${String(fence.length)},}\\s*$`, 'u').test(line)
}

function closeUnfinishedFence(markdown: string): string {
  const lines = markdown.replace(/\r\n?/gu, '\n').split('\n')
  let fence: { readonly character: string; readonly length: number } | undefined
  for (const line of lines) {
    if (fence !== undefined) {
      if (closesFence(line, fence)) fence = undefined
      continue
    }
    const opened = openingFence(line)
    if (opened !== undefined) {
      fence = opened
    }
  }
  if (fence === undefined) return markdown
  return `${markdown.replace(/\n+$/u, '')}\n${fence.character.repeat(fence.length)}`
}

function escapeInlineItalicBrackets(raw: string): string {
  return raw
    .replace(/\r\n?|\n/gu, ' ')
    .replace(/\s+/gu, ' ')
    .replace(/([\\*[\]])/gu, '\\$1')
    .trim()
}

function formatByteSize(bytes: unknown): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${String(Math.round(bytes))} B`
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024
    return `${kb >= 100 ? Math.round(kb) : Math.round(kb * 10) / 10} KB`
  }
  const mb = bytes / (1024 * 1024)
  return `${Math.round(mb * 10) / 10} MB`
}

function formatMediaDuration(ref: AttachmentRefLike): string {
  let seconds: number | undefined
  if (typeof ref.durationSec === 'number' && Number.isFinite(ref.durationSec) && ref.durationSec > 0) {
    seconds = ref.durationSec
  } else if (typeof ref.duration === 'number' && Number.isFinite(ref.duration) && ref.duration > 0) {
    seconds = ref.duration
  } else if (typeof ref.durationMs === 'number' && Number.isFinite(ref.durationMs) && ref.durationMs > 0) {
    seconds = ref.durationMs / 1000
  }
  if (seconds === undefined) return ''
  const rounded = Math.round(seconds)
  const mins = Math.floor(rounded / 60)
  const secs = rounded % 60
  return `${String(mins)}:${padTwo(secs)}`
}

type MediaKind = 'image' | 'audio' | 'video' | 'file' | 'attachment'

function classifyMediaKind(blockType: string, ref: AttachmentRefLike): MediaKind {
  const normalizedType = blockType.toLowerCase()
  if (normalizedType === 'image' || normalizedType === 'image_url') return 'image'
  if (normalizedType === 'audio' || normalizedType === 'input_audio') return 'audio'
  if (normalizedType === 'video') return 'video'

  const mime = (ref.mediaType ?? ref.mimeType ?? '').trim().toLowerCase()
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('audio/')) return 'audio'
  if (mime.startsWith('video/')) return 'video'

  const name = (ref.name ?? ref.filename ?? '').trim()
  if (name) {
    if (IMAGE_EXT_RE.test(name)) return 'image'
    if (AUDIO_EXT_RE.test(name)) return 'audio'
    if (VIDEO_EXT_RE.test(name)) return 'video'
  }

  return normalizedType === 'file' ? 'file' : 'attachment'
}

function formatMediaAnnotation(blockType: string, ref: AttachmentRefLike, lang: SessionMarkdownLang): string {
  const kind = classifyMediaKind(blockType, ref)
  const kindLabels: Readonly<Record<MediaKind, string>> =
    lang === 'en'
      ? {
          image: 'Image',
          audio: 'Audio',
          video: 'Video',
          file: 'File',
          attachment: 'Attachment',
        }
      : {
          image: '图片',
          audio: '音频',
          video: '视频',
          file: '文件',
          attachment: '附件',
        }

  const label = kindLabels[kind]
  const cleanName = escapeInlineItalicBrackets(ref.name ?? ref.filename ?? '')
  const details: string[] = []

  if (cleanName) details.push(cleanName)

  if (
    (kind === 'image' || kind === 'video') &&
    typeof ref.width === 'number' &&
    typeof ref.height === 'number' &&
    Number.isFinite(ref.width) &&
    Number.isFinite(ref.height) &&
    ref.width > 0 &&
    ref.height > 0
  ) {
    details.push(`${String(Math.round(ref.width))}×${String(Math.round(ref.height))}`)
  }

  if (kind === 'audio' || kind === 'video') {
    const dur = formatMediaDuration(ref)
    if (dur) details.push(dur)
  }

  if (kind === 'file' || kind === 'attachment') {
    const size = formatByteSize(ref.bytes ?? ref.size)
    if (size) details.push(size)
  }

  if (details.length === 0) {
    return `*[${label}]*`
  }

  const sep = lang === 'en' ? ': ' : '：'
  return `*[${label}${sep}${details.join(' · ')}]*`
}

function readBlockAttachmentRef(block: Record<string, unknown>): AttachmentRefLike | null {
  const att = block.attachment
  if (att && typeof att === 'object' && !Array.isArray(att)) {
    return att as AttachmentRefLike
  }
  const source = block.source
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    const rec = source as Record<string, unknown>
    return {
      name: typeof block.name === 'string' ? block.name : typeof rec.name === 'string' ? rec.name : undefined,
      filename:
        typeof block.filename === 'string'
          ? block.filename
          : typeof rec.filename === 'string'
            ? rec.filename
            : undefined,
      mediaType:
        typeof rec.media_type === 'string'
          ? rec.media_type
          : typeof rec.mediaType === 'string'
            ? rec.mediaType
            : typeof block.mediaType === 'string'
              ? block.mediaType
              : undefined,
      mimeType:
        typeof rec.mimeType === 'string'
          ? rec.mimeType
          : typeof block.mimeType === 'string'
            ? block.mimeType
            : undefined,
      width: typeof block.width === 'number' ? block.width : undefined,
      height: typeof block.height === 'number' ? block.height : undefined,
      bytes: typeof block.bytes === 'number' ? block.bytes : undefined,
      duration: typeof block.duration === 'number' ? block.duration : undefined,
      durationSec: typeof block.durationSec === 'number' ? block.durationSec : undefined,
      durationMs: typeof block.durationMs === 'number' ? block.durationMs : undefined,
    }
  }
  const hasMediaMeta =
    typeof block.name === 'string' ||
    typeof block.filename === 'string' ||
    typeof block.mediaType === 'string' ||
    typeof block.mimeType === 'string' ||
    typeof block.width === 'number' ||
    typeof block.duration === 'number' ||
    block.type === 'image' ||
    block.type === 'audio' ||
    block.type === 'video' ||
    block.type === 'file'
  if (!hasMediaMeta) return null
  return block as unknown as AttachmentRefLike
}

function extractMessageContent(content: unknown, lang: SessionMarkdownLang): ExtractedContent {
  if (!Array.isArray(content)) {
    return { text: '', mediaNotes: [] }
  }
  const textParts: string[] = []
  const mediaNotes: string[] = []
  const seenAttachmentKeys = new Set<string>()

  for (const item of content) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const block = item as Record<string, unknown>
    const type = typeof block.type === 'string' ? block.type : ''
    if (!type || IGNORED_NON_TEXT_BLOCK_TYPES.has(type)) continue

    if (type === 'text') {
      if (typeof block.text === 'string' && block.text.length > 0) {
        textParts.push(block.text)
      }
      continue
    }

    const ref = readBlockAttachmentRef(block)
    if (!ref) continue

    const note = formatMediaAnnotation(type, ref, lang)
    const dedupeKey =
      typeof ref.attachmentId === 'string' && ref.attachmentId
        ? `${ref.attachmentId}\u0000${ref.name ?? ref.filename ?? ''}`
        : `${type}\u0000${note}`
    if (seenAttachmentKeys.has(dedupeKey)) continue
    seenAttachmentKeys.add(dedupeKey)
    mediaNotes.push(note)
  }

  return {
    text: trimBlankEdgeLines(textParts.join('\n\n')),
    mediaNotes,
  }
}

function collectSupersededRanges(events: readonly RawEventLike[]): readonly SupersededRange[] {
  const ranges: SupersededRange[] = []
  for (const ev of events) {
    if (ev.ignorable !== true || ev.type !== 'plugin:apsis-agent-profile/turn-versions') continue
    const data = ev.data
    if (!data || typeof data !== 'object') continue
    const startSeq = data.startSeq
    const endSeq = data.endSeq
    if (
      typeof startSeq === 'number' &&
      typeof endSeq === 'number' &&
      Number.isFinite(startSeq) &&
      Number.isFinite(endSeq) &&
      endSeq >= startSeq
    ) {
      ranges.push({ startSeq, endSeq })
    }
  }
  return ranges
}

function isSeqInSupersededRanges(seq: unknown, ranges: readonly SupersededRange[]): boolean {
  if (typeof seq !== 'number' || !Number.isFinite(seq) || ranges.length === 0) return false
  for (const r of ranges) {
    if (seq >= r.startSeq && seq <= r.endSeq) return true
  }
  return false
}

function formatToolSummaryLine(toolCounts: ReadonlyMap<string, number>, lang: SessionMarkdownLang): string {
  let totalCalls = 0
  for (const count of toolCounts.values()) {
    totalCalls += count
  }
  if (totalCalls <= 0) return ''

  const entries = [...toolCounts.entries()]
  const displayed = entries.slice(0, MAX_DISPLAYED_TOOL_TYPES)
  const remaining = entries.length - displayed.length
  const separator = lang === 'en' ? ', ' : '、'

  const formattedNames = displayed.map(([name, count]) => {
    const safeName = escapeInlineItalicBrackets(name) || 'tool'
    return count > 1 ? `${safeName} ×${String(count)}` : safeName
  })

  let listStr = formattedNames.join(separator)
  if (remaining > 0) {
    listStr +=
      lang === 'en'
        ? `, and ${String(remaining)} more`
        : ` 等共 ${String(entries.length)} 种`
  }

  if (lang === 'en') {
    if (totalCalls === 1) {
      return `*Used tool: ${listStr}*`
    }
    return `*Used ${String(totalCalls)} tools: ${listStr}*`
  }

  if (totalCalls === 1) {
    return `*本轮调用了工具：${listStr}*`
  }
  return `*本轮调用了 ${String(totalCalls)} 次工具：${listStr}*`
}

/**
 * Extracts the latest bound `agentId` from raw committed session events (`plugin:apsis-agent-profile/binding`
 * or `plugin:apsis-memory/agent-binding`), returning `undefined` when none was recorded.
 */
export function extractBoundAgentIdFromEvents(events: readonly unknown[]): string | undefined {
  let fallbackMemoryAgentId: string | undefined
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const raw = events[i]
    if (!raw || typeof raw !== 'object') continue
    const ev = raw as RawEventLike
    if (ev.ignorable !== true) continue
    const agentId = typeof ev.data?.agentId === 'string' ? ev.data.agentId.trim() : ''
    if (!agentId) continue
    if (ev.type === 'plugin:apsis-agent-profile/binding') {
      return agentId
    }
    if (ev.type === 'plugin:apsis-memory/agent-binding' && !fallbackMemoryAgentId) {
      fallbackMemoryAgentId = agentId
    }
  }
  return fallbackMemoryAgentId
}

/**
 * Resolves the display name of the partner/assistant associated with a session using
 * committed binding records + live `apsisAgentProfile` host service when available.
 */
export function resolveSessionAssistantName(
  ctx: HostSessionMarkdownLookupContextLike,
  sessionId: string,
  events: readonly unknown[],
  lang: SessionMarkdownLang,
): string {
  const defaultName = lang === 'en' ? 'Assistant' : '助手'
  if (typeof ctx.get !== 'function') return defaultName

  let profileSvc: HostAgentProfileLookupLike | undefined
  try {
    profileSvc = ctx.get('apsisAgentProfile') as HostAgentProfileLookupLike | undefined
  } catch {
    profileSvc = undefined
  }
  if (!profileSvc) return defaultName

  let agentId = extractBoundAgentIdFromEvents(events)
  if (!agentId && typeof profileSvc.resolveAgentIdForSession === 'function') {
    try {
      const resolved = profileSvc.resolveAgentIdForSession(sessionId)
      if (typeof resolved === 'string' && resolved.trim().length > 0) {
        agentId = resolved.trim()
      }
    } catch {
      agentId = undefined
    }
  }

  if (agentId && typeof profileSvc.getProfile === 'function') {
    try {
      const profile = profileSvc.getProfile(agentId)
      const displayName = normalizeSingleLine(profile?.displayName)
      if (displayName) return displayName
    } catch {
      // Fall back to default assistant name.
    }
  }

  return defaultName
}

/**
 * Formats a committed DSH Session event log into a clean, human-readable Apsis Markdown document:
 * - No local disk path header; includes title + export timestamp & partner metadata line
 * - Clear `## 你` / `## {Partner}` (or `## You` / `## {Partner}`) turn headings with `---` dividers
 * - Strips all raw tool JSON inputs and full tool stdout/stderr dumps, replacing them with one
 *   concise italic summary line per turn when tools were invoked
 * - Preserves lightweight multimodal annotations (images, audio, video, files) for both user and AI
 * - Skips superseded pre-regeneration assistant turns (`plugin:apsis-agent-profile/turn-versions`)
 */
export function formatApsisSessionMarkdown(
  events: readonly unknown[],
  options: FormatApsisSessionMarkdownOptions = {},
): string {
  const lang: SessionMarkdownLang = options.lang === 'en' ? 'en' : 'zh'
  const fallbackTitle =
    normalizeSingleLine(options.fallbackTitle) ||
    (lang === 'en' ? 'Untitled Session' : '未命名会话')
  const assistantName =
    normalizeSingleLine(options.assistantName) || (lang === 'en' ? 'Assistant' : '助手')
  const userHeading = lang === 'en' ? 'You' : '你'
  const exportedDate =
    options.exportedAt instanceof Date
      ? options.exportedAt
      : typeof options.exportedAt === 'number' && Number.isFinite(options.exportedAt)
        ? new Date(options.exportedAt)
        : new Date()

  const typedEvents: RawEventLike[] = []
  let latestTitle = ''
  for (const raw of events) {
    if (!raw || typeof raw !== 'object') continue
    const ev = raw as RawEventLike
    typedEvents.push(ev)
    if (ev.type === 'session/title') {
      const candidate = normalizeSingleLine(ev.data?.title)
      if (candidate) latestTitle = candidate
    }
  }

  const title = latestTitle || fallbackTitle
  const supersededRanges = collectSupersededRanges(typedEvents)

  const entries: TranscriptEntry[] = []

  // Mutable accumulator for the current assistant response phase (between user messages / turn boundaries)
  let pendingToolCounts = new Map<string, number>()
  let pendingCallIds = new Set<string>()
  let pendingFinalTexts: string[] = []
  let pendingFallbackText = ''
  let pendingMediaNotes: string[] = []
  let pendingMediaSeen = new Set<string>()

  const addToolCount = (name: string): void => {
    const clean = normalizeSingleLine(name) || 'tool'
    pendingToolCounts.set(clean, (pendingToolCounts.get(clean) ?? 0) + 1)
  }

  const addAssistantMedia = (notes: readonly string[]): void => {
    for (const note of notes) {
      if (pendingMediaSeen.has(note)) continue
      pendingMediaSeen.add(note)
      pendingMediaNotes.push(note)
    }
  }

  const flushAssistantPhase = (): void => {
    const chosenText =
      pendingFinalTexts.length > 0 ? pendingFinalTexts.join('\n\n') : pendingFallbackText
    const cleanText = trimBlankEdgeLines(chosenText)
    const hasTools = pendingToolCounts.size > 0
    if (cleanText.length > 0 || pendingMediaNotes.length > 0 || hasTools) {
      entries.push({
        kind: 'assistant',
        text: cleanText,
        mediaNotes: pendingMediaNotes,
        ...(hasTools ? { toolCounts: pendingToolCounts } : {}),
      })
    }
    pendingToolCounts = new Map()
    pendingCallIds = new Set()
    pendingFinalTexts = []
    pendingFallbackText = ''
    pendingMediaNotes = []
    pendingMediaSeen = new Set()
  }

  for (const ev of typedEvents) {
    switch (ev.type) {
      case 'turn/start':
      case 'turn/end': {
        flushAssistantPhase()
        break
      }
      case 'user/message': {
        if (ev.surfaceOp !== 'append') break
        const source = ev.data?.source as { readonly kind?: unknown } | undefined
        if (source?.kind !== 'user') break
        const extracted = extractMessageContent(ev.data?.content, lang)
        if (extracted.text.length === 0 && extracted.mediaNotes.length === 0) break
        flushAssistantPhase()
        entries.push({
          kind: 'user',
          text: extracted.text,
          mediaNotes: extracted.mediaNotes,
        })
        break
      }
      case 'assistant/message': {
        if (ev.surfaceOp !== 'append') break
        if (isSeqInSupersededRanges(ev.seq, supersededRanges)) break
        const message = ev.data?.message as { readonly content?: unknown } | undefined
        const content = Array.isArray(message?.content) ? message.content : []
        const hasToolCallBlock = content.some(
          block =>
            block !== null &&
            typeof block === 'object' &&
            typeof (block as { type?: unknown }).type === 'string' &&
            TOOL_CALL_BLOCK_TYPES.has((block as { type: string }).type),
        )
        const extracted = extractMessageContent(content, lang)
        addAssistantMedia(extracted.mediaNotes)
        if (extracted.text.length > 0) {
          if (hasToolCallBlock) {
            pendingFallbackText = extracted.text
          } else {
            pendingFinalTexts.push(extracted.text)
          }
        }
        break
      }
      case 'tool/call': {
        if (isSeqInSupersededRanges(ev.seq, supersededRanges)) break
        const callId = ev.data?.callId !== undefined ? String(ev.data.callId) : ''
        if (callId) pendingCallIds.add(callId)
        const toolName = typeof ev.data?.name === 'string' ? ev.data.name : 'tool'
        addToolCount(toolName)
        break
      }
      case 'tool/result': {
        if (ev.surfaceOp !== 'append') break
        if (isSeqInSupersededRanges(ev.seq, supersededRanges)) break
        const msg = ev.data?.message as { readonly toolCallId?: unknown; readonly toolName?: unknown } | undefined
        const callId = msg?.toolCallId !== undefined ? String(msg.toolCallId) : ''
        if (callId && !pendingCallIds.has(callId)) {
          pendingCallIds.add(callId)
          addToolCount(typeof msg?.toolName === 'string' ? msg.toolName : 'tool')
        }
        break
      }
      default:
        break
    }
  }
  flushAssistantPhase()

  const metaLine =
    lang === 'en'
      ? `*Exported ${formatExportTimestamp(exportedDate)} · Partner: ${escapeInlineItalicBrackets(assistantName)}*`
      : `*导出于 ${formatExportTimestamp(exportedDate)} · 伙伴：${escapeInlineItalicBrackets(assistantName)}*`

  const sections: string[] = [`# ${title}`, metaLine]

  let hasEmittedEntry = false
  let prevKind: 'user' | 'assistant' | null = null

  for (const entry of entries) {
    // Group each User -> Assistant exchange as a clean round separated by `---`.
    const startsNewRound =
      !hasEmittedEntry ||
      entry.kind === 'user' ||
      (entry.kind === 'assistant' && prevKind === 'assistant')

    if (startsNewRound) {
      sections.push('---')
    }

    if (entry.kind === 'user') {
      const bodyParts: string[] = []
      if (entry.mediaNotes.length > 0) {
        bodyParts.push(entry.mediaNotes.join('  \n'))
      }
      if (entry.text.length > 0) {
        bodyParts.push(closeUnfinishedFence(entry.text))
      }
      sections.push(`## ${userHeading}\n\n${bodyParts.join('\n\n')}`)
    } else {
      const bodyParts: string[] = []
      if (entry.toolCounts && entry.toolCounts.size > 0) {
        const summary = formatToolSummaryLine(entry.toolCounts, lang)
        if (summary) bodyParts.push(summary)
      }
      if (entry.text.length > 0) {
        bodyParts.push(closeUnfinishedFence(entry.text))
      }
      if (entry.mediaNotes.length > 0) {
        bodyParts.push(entry.mediaNotes.join('  \n'))
      }
      sections.push(`## ${assistantName}\n\n${bodyParts.join('\n\n')}`)
    }

    hasEmittedEntry = true
    prevKind = entry.kind
  }

  return `${sections.join('\n\n').trimEnd()}\n`
}

function sendTextResponse(
  res: ServerResponse,
  statusCode: number,
  body: string,
  contentType: string,
  headOnly: boolean,
  extraHeaders?: Record<string, string>,
): void {
  const payload = Buffer.from(body, 'utf8')
  res.writeHead(statusCode, {
    'content-type': contentType,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': String(payload.byteLength),
    ...extraHeaders,
  })
  if (headOnly) {
    res.end()
  } else {
    res.end(payload)
  }
}

function resolveRequestLang(url: URL, req: IncomingMessage): SessionMarkdownLang {
  const rawParam = (url.searchParams.get('lang') ?? '').trim().toLowerCase()
  if (rawParam === 'en' || rawParam.startsWith('en-')) return 'en'
  if (rawParam === 'zh' || rawParam.startsWith('zh-')) return 'zh'
  const acceptLang = String(req.headers['accept-language'] ?? '').trim().toLowerCase()
  if (acceptLang.startsWith('en')) return 'en'
  return 'zh'
}

function isSessionNotFoundError(err: unknown): boolean {
  return (
    err instanceof Error &&
    'code' in err &&
    (err as { readonly code?: unknown }).code === 'SESSION_QUERY_SESSION_NOT_FOUND'
  )
}

/**
 * Mounts the fail-closed authenticated `GET/HEAD /api/apsis/ui-shell/session.markdown`
 * route onto DSH `webServer` with clean 404 teardown on plugin hot-disable.
 */
export function mountSessionMarkdownWebRoute(options: MountSessionMarkdownWebRouteOptions): () => void {
  const { webServer, rejectUnauthorized, lookupContext } = options
  const getNow = options.now ?? (() => new Date())

  return webServer.register({
    kind: 'exact',
    path: APSIS_SESSION_MARKDOWN_ROUTE_PATH,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const rejection = rejectUnauthorized(req)
      if (rejection !== undefined) {
        const status = rejection === 401 || rejection === 403 || rejection === 503 ? rejection : 401
        const msg =
          status === 503 ? 'Service Unavailable' : status === 403 ? 'Forbidden' : 'Unauthorized'
        sendTextResponse(res, status, msg, 'text/plain; charset=utf-8', (req.method ?? 'GET').toUpperCase() === 'HEAD')
        return
      }

      const method = (req.method ?? 'GET').toUpperCase()
      const headOnly = method === 'HEAD'
      if (method !== 'GET' && !headOnly) {
        sendTextResponse(
          res,
          405,
          'Method Not Allowed (expected GET or HEAD)',
          'text/plain; charset=utf-8',
          false,
          { allow: 'GET, HEAD' },
        )
        return
      }

      let parsedUrl: URL
      try {
        parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      } catch {
        sendTextResponse(res, 400, 'Invalid request URL', 'text/plain; charset=utf-8', headOnly)
        return
      }

      const sessionId = (parsedUrl.searchParams.get('sessionId') ?? '').trim()
      if (
        sessionId.length === 0 ||
        sessionId.length > MAX_SESSION_ID_LENGTH ||
        CONTROL_CHAR_RE.test(sessionId) ||
        sessionId.includes('/') ||
        sessionId.includes('\\')
      ) {
        sendTextResponse(
          res,
          400,
          'Missing or invalid sessionId query parameter',
          'text/plain; charset=utf-8',
          headOnly,
        )
        return
      }

      let sessionQuery: HostSessionQueryServiceLike | undefined
      try {
        sessionQuery = lookupContext.get?.('sessionQuery') as HostSessionQueryServiceLike | undefined
      } catch {
        sessionQuery = undefined
      }
      if (!sessionQuery || typeof sessionQuery.readSession !== 'function') {
        sendTextResponse(
          res,
          500,
          'Session Markdown export unavailable: missing sessionQuery service',
          'text/plain; charset=utf-8',
          headOnly,
        )
        return
      }

      const lang = resolveRequestLang(parsedUrl, req)
      try {
        const snapshot = await sessionQuery.readSession(sessionId)
        if (res.writableEnded || req.destroyed) return
        const events = Array.isArray(snapshot?.events) ? snapshot.events : []
        const assistantName = resolveSessionAssistantName(lookupContext, sessionId, events, lang)
        const markdown = formatApsisSessionMarkdown(events, {
          lang,
          assistantName,
          exportedAt: getNow(),
        })
        sendTextResponse(res, 200, markdown, 'text/markdown; charset=utf-8', headOnly)
      } catch (err) {
        if (res.writableEnded || req.destroyed) return
        if (isSessionNotFoundError(err)) {
          sendTextResponse(res, 404, 'Session not found', 'text/plain; charset=utf-8', headOnly)
          return
        }
        sendTextResponse(
          res,
          500,
          'Failed to read session log for Markdown export',
          'text/plain; charset=utf-8',
          headOnly,
        )
      }
    },
  })
}
