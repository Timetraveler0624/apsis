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
      if (v !== undefined) {
        out[k] = scrubUnknownValue(v, depth + 1)
      }
    }
    return out
  }
  return String(val)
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
      const entry: MemoryTraceEntry = {
        ts: input.ts ?? new Date().toISOString(),
        kind: input.kind,
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
        ...(input.action ? { action: input.action } : {}),
        ...(input.outcome ? { outcome: input.outcome } : {}),
        ...(input.queryPreview ? { queryPreview: scrubStringField(input.queryPreview, 200) } : {}),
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
          const obj = JSON.parse(trimmed) as MemoryTraceEntry
          if (options?.agentId && obj.agentId && obj.agentId !== options.agentId) continue
          if (filterSid && obj.sessionId !== filterSid) continue
          if (options?.kind && obj.kind !== options.kind) continue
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
              details?: Record<string, unknown>
            }
            if (obj.sessionId && targetSet.has(obj.sessionId.replace(/^s_/, ''))) {
              mutated = true
              removedLines += 1
              continue
            }
            // Scrub deleted session IDs from `details.candidateSessionIds` arrays (`P2-12`)
            if (obj.details && Array.isArray(obj.details.candidateSessionIds)) {
              const filtered = obj.details.candidateSessionIds.filter(
                entry =>
                  typeof entry !== 'string' || !targetSet.has(entry.replace(/^s_/, '')),
              )
              if (filtered.length !== obj.details.candidateSessionIds.length) {
                obj.details = { ...obj.details, candidateSessionIds: filtered }
                mutated = true
                removedLines += 1
                kept.push(JSON.stringify(obj))
                continue
              }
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
            const obj = JSON.parse(trimmed) as { details?: Record<string, unknown> }
            if (referencesTargetItem(obj.details)) {
              mutated = true
              removedLines += 1
              continue
            }
            // Scrub forgotten item IDs from `details.affectedItemIds` arrays (`P2-12`)
            if (obj.details && Array.isArray(obj.details.affectedItemIds)) {
              const filtered = obj.details.affectedItemIds.filter(
                entry => typeof entry !== 'string' || !targetSet.has(entry),
              )
              if (filtered.length !== obj.details.affectedItemIds.length) {
                obj.details = { ...obj.details, affectedItemIds: filtered }
                mutated = true
                removedLines += 1
                kept.push(JSON.stringify(obj))
                continue
              }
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
