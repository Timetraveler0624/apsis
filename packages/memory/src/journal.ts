import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { CasConflictError, readFileWithShaReadOnly, sha256Utf8, type CasFileStore } from './cas-fs.js'
import { resolveAllowedMemoryPath, type AgentMemoryPaths } from './layout.js'
import {
  endsWithClosingCodeFence,
  parseJournalDocument,
  serializeJournalDocument,
  type JournalDocument,
} from './parser/journal-doc.js'
import { sanitizeSecrets } from './sanitizer.js'
import type { JournalEntry, JournalMutationOptions, UpdateJournalEntryOptions } from './types.js'

export function isJournalDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) return false
  const ms = Date.parse(date)
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(date)
}

export function journalDateFromId(id: string): string | null {
  const m = /^j_(\d{4})(\d{2})(\d{2})_[a-f0-9]{20}$/u.exec(id)
  if (!m) return null
  const date = `${m[1]}-${m[2]}-${m[3]}`
  return isJournalDate(date) ? date : null
}

export function journalDates(root: string, paths: AgentMemoryPaths, baseline = false): string[] {
  const dir = baseline ? join(paths.baselineDir, 'journal') : paths.journalDir
  const checked = resolveAllowedMemoryPath(root, paths.agentDir, dir)
  if (!checked.exists || !checked.lstat?.isDirectory()) return []
  return readdirSync(checked.realPath, { withFileTypes: true })
    .filter(e => e.isFile() && e.name.endsWith('.md') && isJournalDate(e.name.slice(0, -3)))
    .map(e => e.name.slice(0, -3))
    .sort().reverse()
}

export function isPureHtmlComment(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  return trimmed.replace(/<!--[\s\S]*?-->/gu, '').trim().length === 0
}

/** Zero-based paragraph positions exclude headings. IDs survive edits to unrelated paragraphs. */
export function journalEntries(
  agentId: string, date: string, doc: JournalDocument, fileSha256: string,
): JournalEntry[] {
  const occurrences = new Map<string, number>()
  const entries: JournalEntry[] = []
  let index = 0
  for (const block of doc.blocks) {
    if (block.kind !== 'paragraph') continue
    const paragraphIndex = index++
    const text = sanitizeSecrets(block.text).sanitizedText.trim()
    if (!text || isPureHtmlComment(text)) continue
    const src = sanitizeSecrets(block.src ?? 'manual').sanitizedText
    const key = JSON.stringify([agentId, date, src, text])
    const ordinal = occurrences.get(key) ?? 0
    occurrences.set(key, ordinal + 1)
    const hash = sha256Utf8(key + ':' + ordinal).slice(0, 20)
    entries.push({
      entryId: `j_${date.replaceAll('-', '')}_${hash}`,
      date, paragraphIndex, text, src, fileSha256,
    })
  }
  return entries
}

export interface JournalDayStatEntry {
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly size: number
  readonly count: number
}

export type JournalLiveness = 'present' | 'absent' | 'unverifiable'

export type JournalDayLivenessCache = Map<
  string,
  ReturnType<typeof readJournalDay> | 'unverifiable'
>

export function readJournalDay(
  root: string,
  paths: AgentMemoryPaths,
  date: string,
  statCache?: Map<string, JournalDayStatEntry>,
) {
  if (!isJournalDate(date)) return null
  const path = join(paths.journalDir, date + '.md')
  const checked = resolveAllowedMemoryPath(root, paths.agentDir, path)
  if (!checked.exists || !checked.lstat?.isFile()) {
    statCache?.delete(checked.realPath)
    return null
  }
  const beforeStat = checked.lstat
  const file = readFileWithShaReadOnly(checked.realPath)
  if (!file.sha256) {
    statCache?.delete(checked.realPath)
    return null
  }
  const doc = parseJournalDocument(file.content)
  const entries = journalEntries(paths.agentId, date, doc, file.sha256)
  if (statCache) {
    try {
      // Double-checked seqlock: only cache when pre-read and post-read stats match identically,
      // preventing a concurrent external write mid-read from binding stale counts to new timestamps.
      const afterStat = lstatSync(checked.realPath)
      if (
        afterStat.isFile() &&
        afterStat.mtimeMs === beforeStat.mtimeMs &&
        afterStat.ctimeMs === beforeStat.ctimeMs &&
        afterStat.size === beforeStat.size
      ) {
        statCache.set(checked.realPath, {
          mtimeMs: afterStat.mtimeMs,
          ctimeMs: afterStat.ctimeMs,
          size: afterStat.size,
          count: entries.length,
        })
      } else {
        statCache.delete(checked.realPath)
      }
    } catch {
      statCache.delete(checked.realPath)
    }
  }
  return {
    path, doc, content: file.content, sha256: file.sha256, mtimeMs: file.mtimeMs,
    entries,
  }
}

/**
 * Returns the cached entry count for `date` if the file's `(mtimeMs, ctimeMs, size)` matches `statCache`,
 * avoiding a full UTF-8 file read when skipping or counting untouched dates during pagination while
 * immediately catching external edits.
 */
export function getCachedJournalDayCount(
  root: string,
  paths: AgentMemoryPaths,
  date: string,
  statCache: Map<string, JournalDayStatEntry>,
): number | undefined {
  if (!isJournalDate(date)) return 0
  const path = join(paths.journalDir, date + '.md')
  const checked = resolveAllowedMemoryPath(root, paths.agentDir, path)
  if (!checked.exists || !checked.lstat?.isFile()) {
    statCache.delete(checked.realPath)
    return 0
  }
  const cached = statCache.get(checked.realPath)
  if (!cached) return undefined
  if (
    checked.lstat.mtimeMs === cached.mtimeMs &&
    checked.lstat.ctimeMs === cached.ctimeMs &&
    checked.lstat.size === cached.size
  ) {
    return cached.count
  }
  return undefined
}

export function findJournalEntry(root: string, paths: AgentMemoryPaths, entryId: string) {
  const date = journalDateFromId(entryId)
  if (!date) return undefined
  return readJournalDay(root, paths, date)?.entries.find(e => e.entryId === entryId)
}

/**
 * Checks whether a recalled journal entry still exists on disk while distinguishing
 * confirmed deletion (`absent`) from transient read/permission errors (`unverifiable`).
 * Accepts a per-pass `dayCache` so multiple recalls from the same date read the file at most once.
 */
export function checkJournalEntryLiveness(
  root: string,
  paths: AgentMemoryPaths,
  entryId: string,
  dayCache?: JournalDayLivenessCache,
): JournalLiveness {
  const date = journalDateFromId(entryId)
  if (!date) return 'absent'
  const cacheKey = `${paths.agentId}:${date}`
  let cached: ReturnType<typeof readJournalDay> | 'unverifiable' | undefined
  if (dayCache?.has(cacheKey)) {
    cached = dayCache.get(cacheKey)
  } else {
    try {
      cached = readJournalDay(root, paths, date)
    } catch {
      cached = 'unverifiable'
    }
    dayCache?.set(cacheKey, cached)
  }
  if (cached === 'unverifiable') return 'unverifiable'
  if (!cached) return 'absent'
  return cached.entries.some(e => e.entryId === entryId) ? 'present' : 'absent'
}

export function* iterateJournal(
  root: string, paths: AgentMemoryPaths, dates = journalDates(root, paths),
) {
  for (const date of dates) {
    const day = readJournalDay(root, paths, date)
    if (!day) continue
    for (const entry of day.entries.reverse()) {
      yield { entry, mtimeMs: day.mtimeMs, path: day.path }
    }
  }
}

/** The baseline is a mirror, never a second source for retrieval. */
export function syncJournalBaseline(
  root: string, paths: AgentMemoryPaths, cas: CasFileStore, date: string, content: string | null,
): void {
  const target = join(paths.baselineDir, 'journal', date + '.md')
  resolveAllowedMemoryPath(root, paths.agentDir, target)
  const prev = cas.peek(target)
  if (content === null) {
    if (prev.sha256) cas.remove(target, prev.sha256)
  } else if (!prev.exists || prev.content !== content) {
    cas.write(target, content, prev.sha256)
  }
}

export function isSingleJournalParagraph(text: string): boolean {
  if (!text || /<!--\s*src\s*:/iu.test(text) || isPureHtmlComment(text)) return false
  // Verify the serialized paragraph (including its provenance comment) cannot swallow the next entry.
  const synthetic = serializeJournalDocument({
    blocks: [
      {
        kind: 'paragraph',
        text,
        src: 's_check#t1',
        commentPlacement: endsWithClosingCodeFence(text) ? 'newline' : 'inline',
      },
      { kind: 'paragraph', text: 'next', src: 's_next#t2', commentPlacement: 'inline' },
    ],
    trailingNewline: true,
  })
  const { blocks } = parseJournalDocument(synthetic)
  return (
    blocks.length === 2 &&
    blocks[0]?.kind === 'paragraph' &&
    blocks[0].text === text &&
    blocks[0].src === 's_check#t1' &&
    blocks[1]?.kind === 'paragraph' &&
    blocks[1].text === 'next' &&
    blocks[1].src === 's_next#t2'
  )
}

export interface JournalMutationResult {
  readonly entry: JournalEntry | null
  readonly removedIds: readonly string[]
  readonly survivingIds: readonly string[]
  readonly baselineError?: unknown
}

/** Runs synchronously inside the same per-agent write barrier as Dreaming and session cleanup. */
export function mutateJournal(
  root: string, paths: AgentMemoryPaths, cas: CasFileStore,
  opts: JournalMutationOptions | UpdateJournalEntryOptions,
): JournalMutationResult {
  const invalid = () => Object.assign(new Error('Expected a single journal paragraph and a valid entry ID.'), {
    code: 'APSIS_MEMORY_BAD_REQUEST',
  })
  const date = journalDateFromId(opts.entryId)
  if (!date || !opts.expectedFileSha256 || typeof opts.expectedText !== 'string') throw invalid()
  const day = readJournalDay(root, paths, date)
  const entry = day?.entries.find(e => e.entryId === opts.entryId)
  if (!day || day.sha256 !== opts.expectedFileSha256 || !entry || entry.text !== opts.expectedText) {
    throw new CasConflictError(join(paths.journalDir, date + '.md'), opts.expectedFileSha256, day?.sha256 ?? null)
  }

  const blocks = [...day.doc.blocks]
  let position = -1
  const i = blocks.findIndex(b => b.kind === 'paragraph' && ++position === entry.paragraphIndex)
  const block = blocks[i]
  if (!block || block.kind !== 'paragraph') throw invalid()
  const deleting = !('text' in opts)
  if (deleting) {
    blocks.splice(i, 1)
  } else {
    const text = sanitizeSecrets(opts.text.replace(/\r\n?/gu, '\n').trim()).sanitizedText.trim()
    if (!isSingleJournalParagraph(text) || !text.replace(/\[REDACTED_\w+\]/gu, '').trim()) throw invalid()
    blocks[i] = {
      ...block,
      text,
      ...(block.src && endsWithClosingCodeFence(text) ? { commentPlacement: 'newline' as const } : {}),
    }
  }

  const content = serializeJournalDocument({ ...day.doc, blocks })
  // Reject edits that change the Markdown structure (including a fence swallowing the next entry).
  const parsed = parseJournalDocument(content)
  if (parsed.blocks.length !== blocks.length || blocks.some((b, idx) => {
    const next = parsed.blocks[idx]
    return b.kind === 'paragraph' && (next?.kind !== 'paragraph' || next.src !== b.src || next.text !== b.text)
  })) throw invalid()
  const trailingCheck = parseJournalDocument(
    (content.endsWith('\n') ? content : `${content}\n`) + '\nnext-sentinel <!-- src:s_next#t2 -->\n',
  )
  const sentinelBlock = trailingCheck.blocks[trailingCheck.blocks.length - 1]
  if (
    trailingCheck.blocks.length !== blocks.length + 1 ||
    sentinelBlock?.kind !== 'paragraph' ||
    sentinelBlock.text !== 'next-sentinel' ||
    sentinelBlock.src !== 's_next#t2'
  ) {
    throw invalid()
  }

  const nextEntries = journalEntries(paths.agentId, date, parsed, sha256Utf8(content))
  const next = deleting ? null : nextEntries.find(e => e.paragraphIndex === entry.paragraphIndex)
  if (next === undefined) throw invalid()
  // Only remove the physical date file when no paragraph blocks remain (never drop handwritten blocks).
  const empty = parsed.blocks.every(b => b.kind === 'heading')
  resolveAllowedMemoryPath(root, paths.agentDir, join(paths.baselineDir, 'journal', date + '.md'))
  if (empty) cas.remove(day.path, day.sha256)
  else cas.write(day.path, content, day.sha256)

  let baselineError: unknown
  try {
    syncJournalBaseline(root, paths, cas, date, empty ? null : content)
  } catch (err) {
    baselineError = err
  }

  const beforeIds = new Set(day.entries.map(e => e.entryId))
  const afterIds = new Set(nextEntries.map(e => e.entryId))
  const removedIds = [...beforeIds].filter(id => !afterIds.has(id))
  const survivingIds = [...afterIds]
  return {
    entry: next,
    removedIds,
    survivingIds,
    ...(baselineError !== undefined ? { baselineError } : {}),
  }
}
