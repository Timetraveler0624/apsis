import { existsSync } from 'node:fs'
import { readFileWithShaReadOnly, type CasFileStore } from './cas-fs.js'
import { prepareFtsSearchQuery, tokenizeForFtsIndex } from './tokenizer.js'
import type { ForgottenTombstoneEntry } from './types.js'

export type { ForgottenTombstoneEntry }

/**
 * Plain-text `.forgotten.jsonl` tombstone ledger (`Spec §3.1 & §5.4.3`).
 * Travels inside exported `.md` memory bundles so rebuilding `index.sqlite` from scratch
 * or running offline `Dreaming` NEVER resurrects explicitly forgotten memories.
 */

export function buildDesensitizedFingerprint(text: string): string[] {
  const prepared = prepareFtsSearchQuery(text)
  if (prepared.conceptUnits.length > 0) {
    // Use primary semantic concept tokens (stopwords already stripped, zero cross-function-word bigram dilution!)
    const primaryTokens: string[] = []
    for (const unit of prepared.conceptUnits) {
      for (const tok of unit.tokens) {
        if (tok.length >= 2) {
          primaryTokens.push(tok)
        }
      }
    }
    const unique = [...new Set(primaryTokens)]
    if (unique.length >= 2) {
      return unique.slice(0, 24)
    }
  }

  const segmented = tokenizeForFtsIndex(text)
  if (!segmented) return []
  const unique = [...new Set(segmented.split(' ').filter(t => t.length >= 2))]
  return unique.slice(0, 24)
}

export function parseForgottenJsonl(rawContent: string): ForgottenTombstoneEntry[] {
  if (!rawContent.trim()) return []
  const lines = rawContent.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n')
  const entries: ForgottenTombstoneEntry[] = []

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as Partial<ForgottenTombstoneEntry>
      if (
        parsed &&
        typeof parsed.tombstoneId === 'string' &&
        Array.isArray(parsed.srcAnchors) &&
        Array.isArray(parsed.tokenFingerprint)
      ) {
        entries.push({
          tombstoneId: parsed.tombstoneId,
          ...(typeof parsed.itemId === 'string' ? { itemId: parsed.itemId } : {}),
          srcAnchors: parsed.srcAnchors.filter((x): x is string => typeof x === 'string'),
          tokenFingerprint: parsed.tokenFingerprint.filter((x): x is string => typeof x === 'string'),
          createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date(0).toISOString(),
          ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
        })
      }
    } catch {
      // Skip malformed line defensively
    }
  }

  return entries
}

export function serializeForgottenJsonl(entries: readonly ForgottenTombstoneEntry[]): string {
  if (entries.length === 0) return ''
  return `${entries.map(e => JSON.stringify(e)).join('\n')}\n`
}

export function readAgentTombstones(cas: CasFileStore, forgottenFilePath: string): ForgottenTombstoneEntry[] {
  if (!existsSync(forgottenFilePath)) return []
  return parseForgottenJsonl(cas.read(forgottenFilePath).content)
}

export function readAgentTombstonesReadOnly(forgottenFilePath: string): ForgottenTombstoneEntry[] {
  const snap = readFileWithShaReadOnly(forgottenFilePath)
  if (!snap.exists) return []
  return parseForgottenJsonl(snap.content)
}

function parseSessionTurnSpan(anchor: string): { sessionId: string; start: number; end: number } | null {
  const m = /^s_([^#]+)#t(\d+)(?:-(\d+))?$/u.exec(anchor.trim())
  if (!m?.[1] || !m[2]) return null
  const s = Number(m[2])
  const e = m[3] ? Number(m[3]) : s
  return { sessionId: m[1], start: Math.min(s, e), end: Math.max(s, e) }
}

function anchorsOverlap(a: string, b: string): boolean {
  if (a.trim() === b.trim()) return true
  const pa = parseSessionTurnSpan(a)
  const pb = parseSessionTurnSpan(b)
  if (!pa || !pb || pa.sessionId !== pb.sessionId) return false
  return pa.start <= pb.end && pb.start <= pa.end
}

/**
 * Dual-gate check (`Spec §5.4.3`):
 * 1. Deterministic source-anchor block (`s_42#t8-12` overlap);
 * 2. Semantic/token fingerprint overlap (`>= 0.72` Jaccard/containment on >= 3 tokens) catching paraphrased variants.
 */
export function isBlockedByTombstone(
  candidateText: string,
  candidateSrc: readonly string[],
  tombstones: readonly ForgottenTombstoneEntry[],
  candidateItemId?: string,
): boolean {
  if (tombstones.length === 0) return false

  const trimmedItemId = candidateItemId?.trim()
  if (trimmedItemId) {
    for (const tomb of tombstones) {
      if (tomb.itemId && tomb.itemId === trimmedItemId) {
        return true
      }
    }
  }

  for (const tomb of tombstones) {
    for (const cSrc of candidateSrc) {
      if (cSrc === 'manual' || cSrc === 'solo') continue
      if (tomb.srcAnchors.some(tSrc => anchorsOverlap(cSrc, tSrc))) {
        return true
      }
    }
  }

  const candTokens = new Set(buildDesensitizedFingerprint(candidateText))
  if (candTokens.size < 2) return false

  for (const tomb of tombstones) {
    if (tomb.tokenFingerprint.length < 2) continue
    let hits = 0
    for (const tok of tomb.tokenFingerprint) {
      if (candTokens.has(tok)) hits += 1
    }
    const minDenom = Math.min(candTokens.size, tomb.tokenFingerprint.length)
    if (minDenom >= 2 && hits / minDenom >= 0.75) {
      return true
    }
  }

  return false
}
