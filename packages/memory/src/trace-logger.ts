import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { sanitizeSecrets } from './sanitizer.js'
import type { MemoryTraceEntry, MemoryTraceEventKind } from './types.js'

export type { MemoryTraceEntry, MemoryTraceEventKind }

const DEFAULT_MAX_TRACE_BYTES = 2 * 1024 * 1024 // 2 MB per segment (max 4 MB with `.prev.jsonl`)

function scrubStringField(raw: string | undefined, maxLen = 240): string | undefined {
  if (!raw) return undefined
  const clean = sanitizeSecrets(raw.replace(/\s+/g, ' ').trim()).sanitizedText
  if (!clean) return undefined
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean
}

function scrubUnknownValue(val: unknown, depth = 0): unknown {
  if (depth > 4 || val === null || val === undefined) return val
  if (typeof val === 'string') return scrubStringField(val, 300)
  if (typeof val === 'number' || typeof val === 'boolean') return val
  if (Array.isArray(val)) {
    return val.slice(0, 32).map(item => scrubUnknownValue(item, depth + 1))
  }
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (k === 'queryPreview') continue
      if (v !== undefined) {
        out[k] = scrubUnknownValue(v, depth + 1)
      }
    }
    return out
  }
  return String(val)
}

function stripLegacyQueryPreviewInPlace(obj: {
  queryPreview?: unknown
  queryLength?: unknown
  details?: Record<string, unknown>
}): boolean {
  let changed = false
  if (Object.prototype.hasOwnProperty.call(obj, 'queryPreview')) {
    if (typeof obj.queryLength !== 'number' && typeof obj.queryPreview === 'string') {
      obj.queryLength = obj.queryPreview.length
    }
    delete obj.queryPreview
    changed = true
  }
  if (
    obj.details &&
    typeof obj.details === 'object' &&
    !Array.isArray(obj.details) &&
    Object.prototype.hasOwnProperty.call(obj.details, 'queryPreview')
  ) {
    const nextDetails = { ...obj.details }
    if (typeof obj.queryLength !== 'number' && typeof nextDetails.queryPreview === 'string') {
      obj.queryLength = nextDetails.queryPreview.length
    }
    delete nextDetails.queryPreview
    obj.details = nextDetails
    changed = true
  }
  return changed
}

/**
 * Externalized Diagnostic Flight Recorder (`$DSH_HOME/logs/memory-trace.jsonl`):
 * - Designed for AI / developer troubleshooting when investigating missed recalls, false hits,
 *   Dreaming consolidation decisions, or fork/deletion governance actions;
 * - Strictly stored OUTSIDE `$DSH_HOME/memory/` so pure Markdown directories stay 100% clean;
 * - Best-effort non-blocking writes (`try/catch`), automatic secret scrubbing, 2MB ring rotation,
 *   and deterministic session scrubbing on `deleteSessionCascade`.
 */
export class MemoryTraceLogger {
  private readonly prevFilePath: string
  private readonly maxBytes: number
  private dirEnsured = false

  constructor(
    public readonly traceFilePath: string,
    options?: { readonly maxBytes?: number },
  ) {
    this.prevFilePath = traceFilePath.endsWith('.jsonl')
      ? `${traceFilePath.slice(0, -6)}.prev.jsonl`
      : `${traceFilePath}.prev`
    this.maxBytes = Math.max(16_384, options?.maxBytes ?? DEFAULT_MAX_TRACE_BYTES)
  }

  record(input: Omit<MemoryTraceEntry, 'ts'> & { readonly ts?: string }): void {
    try {
      if (!this.dirEnsured) {
        mkdirSync(dirname(this.traceFilePath), { recursive: true })
        this.dirEnsured = true
      }

      if (existsSync(this.traceFilePath)) {
        const size = statSync(this.traceFilePath).size
        if (size >= this.maxBytes) {
          renameSync(this.traceFilePath, this.prevFilePath)
        }
      }

      const cleanSessionId = input.sessionId ? input.sessionId.replace(/^s_/, '') : undefined
      const resolvedQueryLength =
        typeof input.queryLength === 'number' && Number.isFinite(input.queryLength)
          ? Math.max(0, Math.floor(input.queryLength))
          : typeof input.queryPreview === 'string' && input.queryPreview.length > 0
            ? input.queryPreview.length
            : undefined
      const entry: MemoryTraceEntry = {
        ts: input.ts ?? new Date().toISOString(),
        kind: input.kind,
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
        ...(input.action ? { action: input.action } : {}),
        ...(input.outcome ? { outcome: input.outcome } : {}),
        // Never persist raw user query plaintext (`queryPreview`) in diagnostic logs (`M08`);
        // record only queryLength, hit IDs, elapsedMs, and gating outcome.
        ...(resolvedQueryLength === undefined ? {} : { queryLength: resolvedQueryLength }),
        ...(input.elapsedMs === undefined ? {} : { elapsedMs: Number(input.elapsedMs.toFixed(2)) }),
        ...(input.details
          ? { details: scrubUnknownValue(input.details) as Record<string, unknown> }
          : {}),
      }

      appendFileSync(this.traceFilePath, `${JSON.stringify(entry)}\n`, 'utf8')
    } catch {
      // Diagnostic trace logging must NEVER interrupt foreground chat or memory commits
    }
  }

  readRecent(options?: {
    readonly limit?: number
    readonly agentId?: string
    readonly sessionId?: string
    readonly kind?: MemoryTraceEventKind
  }): MemoryTraceEntry[] {
    const cap = Math.max(1, Math.min(500, options?.limit ?? 50))
    const files = [this.prevFilePath, this.traceFilePath].filter(f => existsSync(f))
    if (files.length === 0) return []

    const parsed: MemoryTraceEntry[] = []
    const filterSid = options?.sessionId?.replace(/^s_/, '')

    for (const file of files) {
      let raw = ''
      try {
        raw = readFileSync(file, 'utf8')
      } catch {
        continue
      }
      for (const line of raw.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const obj = JSON.parse(trimmed) as MemoryTraceEntry & {
            queryPreview?: unknown
            queryLength?: unknown
            details?: Record<string, unknown>
          }
          if (options?.agentId && obj.agentId !== options.agentId) continue
          if (filterSid && obj.sessionId !== filterSid) continue
          if (options?.kind && obj.kind !== options.kind) continue
          stripLegacyQueryPreviewInPlace(obj)
          parsed.push(obj)
        } catch {
          // Ignore truncated line
        }
      }
    }

    return parsed.slice(-cap)
  }

  scrubSessions(sessionIds: readonly string[]): number {
    if (sessionIds.length === 0) return 0
    const targetSet = new Set(sessionIds.map(s => s.replace(/^s_/, '')))
    let removedLines = 0

    for (const file of [this.prevFilePath, this.traceFilePath]) {
      if (!existsSync(file)) continue
      try {
        const raw = readFileSync(file, 'utf8')
        const kept: string[] = []
        let mutated = false
        for (const line of raw.split('\n')) {
          const trimmed = line.trim()
          if (!trimmed) continue
          try {
            const obj = JSON.parse(trimmed) as {
              sessionId?: string
              queryPreview?: unknown
              queryLength?: unknown
              details?: Record<string, unknown>
            }
            if (obj.sessionId && targetSet.has(obj.sessionId.replace(/^s_/, ''))) {
              mutated = true
              removedLines += 1
              continue
            }
            let lineModified = stripLegacyQueryPreviewInPlace(obj)
            // Scrub deleted session IDs from `details.candidateSessionIds` arrays (`P2-12`)
            if (obj.details && Array.isArray(obj.details.candidateSessionIds)) {
              const filtered = obj.details.candidateSessionIds.filter(
                entry =>
                  typeof entry !== 'string' || !targetSet.has(entry.replace(/^s_/, '')),
              )
              if (filtered.length !== obj.details.candidateSessionIds.length) {
                obj.details = { ...obj.details, candidateSessionIds: filtered }
                lineModified = true
              }
            }
            if (lineModified) {
              mutated = true
              removedLines += 1
              kept.push(JSON.stringify(obj))
              continue
            }
          } catch {
            // Keep unparsed line
          }
          kept.push(trimmed)
        }
        if (mutated) {
          writeFileSync(file, kept.length > 0 ? `${kept.join('\n')}\n` : '', 'utf8')
        }
      } catch {
        // Ignore
      }
    }

    return removedLines
  }

  scrubItems(itemIds: readonly string[]): number {
    const cleanedIds = itemIds.map(id => id.trim()).filter(Boolean)
    if (cleanedIds.length === 0) return 0
    const targetSet = new Set(cleanedIds)
    let removedLines = 0

    const referencesTargetItem = (details: Record<string, unknown> | undefined): boolean => {
      if (!details) return false
      if (typeof details.itemId === 'string' && targetSet.has(details.itemId)) return true
      if (typeof details.supersededItemId === 'string' && targetSet.has(details.supersededItemId)) {
        return true
      }
      return false
    }

    const scrubRecallDiagnostics = (
      diag: unknown,
    ): { readonly changed: boolean; readonly value: unknown } => {
      if (!diag || typeof diag !== 'object' || Array.isArray(diag)) {
        return { changed: false, value: diag }
      }
      const d = { ...(diag as Record<string, unknown>) }
      let changed = false
      const nearMiss = d.topNearMissVec as { readonly itemId?: unknown } | undefined
      if (nearMiss && typeof nearMiss.itemId === 'string' && targetSet.has(nearMiss.itemId)) {
        delete d.topNearMissVec
        changed = true
      }
      const below = d.topBelowThreshold as { readonly itemId?: unknown } | undefined
      if (below && typeof below.itemId === 'string' && targetSet.has(below.itemId)) {
        delete d.topBelowThreshold
        changed = true
      }
      return { changed, value: d }
    }

    for (const file of [this.prevFilePath, this.traceFilePath]) {
      if (!existsSync(file)) continue
      try {
        const raw = readFileSync(file, 'utf8')
        const kept: string[] = []
        let mutated = false
        for (const line of raw.split('\n')) {
          const trimmed = line.trim()
          if (!trimmed) continue
          try {
            const obj = JSON.parse(trimmed) as {
              queryPreview?: unknown
              queryLength?: unknown
              details?: Record<string, unknown>
            }
            if (referencesTargetItem(obj.details)) {
              mutated = true
              removedLines += 1
              continue
            }
            // Always strip any residual historical `queryPreview` on remaining rows (`M08`)
            let lineModified = stripLegacyQueryPreviewInPlace(obj)
            let nextDetails = obj.details ? { ...obj.details } : undefined
            let dropLine = false

            // Scrub forgotten item IDs from `recall` `details.hits[].itemId` (`D2-02`)
            if (nextDetails && Array.isArray(nextDetails.hits)) {
              const filteredHits = nextDetails.hits.filter(entry => {
                if (!entry || typeof entry !== 'object') return true
                const hitId = (entry as { readonly itemId?: unknown }).itemId
                return typeof hitId !== 'string' || !targetSet.has(hitId)
              })
              if (filteredHits.length !== nextDetails.hits.length) {
                lineModified = true
                if (filteredHits.length === 0) {
                  dropLine = true
                } else {
                  nextDetails.hits = filteredHits
                  if (typeof nextDetails.hitCount === 'number') {
                    nextDetails.hitCount = filteredHits.length
                  }
                  delete obj.queryPreview
                }
              }
            }

            if (dropLine) {
              mutated = true
              removedLines += 1
              continue
            }

            if (nextDetails && nextDetails.diagnostics !== undefined) {
              const diagRes = scrubRecallDiagnostics(nextDetails.diagnostics)
              if (diagRes.changed) {
                nextDetails.diagnostics = diagRes.value
                delete obj.queryPreview
                lineModified = true
              }
            }

            // Scrub forgotten item IDs from `details.affectedItemIds` arrays (`P2-12`)
            if (nextDetails && Array.isArray(nextDetails.affectedItemIds)) {
              const filtered = nextDetails.affectedItemIds.filter(
                entry => typeof entry !== 'string' || !targetSet.has(entry),
              )
              if (filtered.length !== nextDetails.affectedItemIds.length) {
                nextDetails.affectedItemIds = filtered
                lineModified = true
              }
            }

            if (lineModified) {
              if (nextDetails !== undefined) {
                obj.details = nextDetails
              }
              mutated = true
              removedLines += 1
              kept.push(JSON.stringify(obj))
              continue
            }
          } catch {
            // Keep unparsed line
          }
          kept.push(trimmed)
        }
        if (mutated) {
          writeFileSync(file, kept.length > 0 ? `${kept.join('\n')}\n` : '', 'utf8')
        }
      } catch {
        // Ignore
      }
    }

    return removedLines
  }

  /**
   * Purge all historical diagnostic trace entries belonging to `agentId` across both the active
   * log segment and rotated `.prev.jsonl` segment without affecting any other agent (`D2-02` / `M08`).
   */
  scrubAgent(agentId: string): number {
    const targetAgent = agentId.trim()
    if (!targetAgent) return 0
    let removedLines = 0

    for (const file of [this.prevFilePath, this.traceFilePath]) {
      if (!existsSync(file)) continue
      try {
        const raw = readFileSync(file, 'utf8')
        const kept: string[] = []
        let mutated = false
        for (const line of raw.split('\n')) {
          const trimmed = line.trim()
          if (!trimmed) continue
          try {
            const obj = JSON.parse(trimmed) as {
              agentId?: unknown
              queryPreview?: unknown
              queryLength?: unknown
              details?: Record<string, unknown>
            }
            if (obj.agentId === targetAgent) {
              mutated = true
              removedLines += 1
              continue
            }
            if (stripLegacyQueryPreviewInPlace(obj)) {
              mutated = true
              removedLines += 1
              kept.push(JSON.stringify(obj))
              continue
            }
          } catch {
            // Keep unparsed line
          }
          kept.push(trimmed)
        }
        if (mutated) {
          writeFileSync(file, kept.length > 0 ? `${kept.join('\n')}\n` : '', 'utf8')
        }
      } catch {
        // Ignore
      }
    }

    return removedLines
  }
}
