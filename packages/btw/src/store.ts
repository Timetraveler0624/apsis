import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readUtf8SyncWithRetry, writeJsonAtomicSync } from '@apsis-ai/core-infra'
import { normalizeBtwSessionId } from './fork.js'
import type { PersistedBtwBranchRecord, PersistedBtwIndexFile } from './types.js'

export const BTW_INDEX_FILENAME = 'apsis-btw-index.json' as const

function isValidPersistedBranch(raw: unknown): raw is PersistedBtwBranchRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Partial<PersistedBtwBranchRecord>
  return (
    typeof rec.sessionId === 'string' &&
    rec.sessionId.trim().length > 0 &&
    typeof rec.parentSessionId === 'string' &&
    rec.parentSessionId.trim().length > 0 &&
    typeof rec.title === 'string' &&
    typeof rec.firstQuestion === 'string' &&
    (rec.memoryMode === 'readonly' || rec.memoryMode === 'incognito') &&
    typeof rec.promoted === 'boolean' &&
    typeof rec.forkedAtSeq === 'number' &&
    Number.isFinite(rec.forkedAtSeq) &&
    typeof rec.inheritedEventCount === 'number' &&
    Number.isFinite(rec.inheritedEventCount) &&
    typeof rec.messageCount === 'number' &&
    Number.isFinite(rec.messageCount) &&
    typeof rec.createdAt === 'number' &&
    Number.isFinite(rec.createdAt) &&
    typeof rec.updatedAt === 'number' &&
    Number.isFinite(rec.updatedAt)
  )
}

export class BtwIndexStore {
  readonly filePath: string
  private readonly records = new Map<string, PersistedBtwBranchRecord>()

  constructor(storageDir: string) {
    this.filePath = join(storageDir, BTW_INDEX_FILENAME)
    this.load()
  }

  load(): void {
    this.records.clear()
    if (!existsSync(this.filePath)) return
    try {
      const rawText = readUtf8SyncWithRetry(this.filePath)
      const parsed = JSON.parse(rawText) as Partial<PersistedBtwIndexFile>
      if (!parsed || typeof parsed !== 'object' || !parsed.branches || typeof parsed.branches !== 'object') {
        return
      }
      for (const entry of Object.values(parsed.branches)) {
        if (!isValidPersistedBranch(entry)) continue
        const key = normalizeBtwSessionId(entry.sessionId)
        if (!key) continue
        this.records.set(key, {
          sessionId: entry.sessionId,
          parentSessionId: entry.parentSessionId,
          ...(typeof entry.agentId === 'string' && entry.agentId.trim()
            ? { agentId: entry.agentId.trim() }
            : {}),
          title: entry.title,
          firstQuestion: entry.firstQuestion,
          memoryMode: entry.memoryMode,
          promoted: entry.promoted,
          ...(typeof entry.promotedAt === 'number' && Number.isFinite(entry.promotedAt)
            ? { promotedAt: entry.promotedAt }
            : {}),
          forkedAtSeq: entry.forkedAtSeq,
          inheritedEventCount: entry.inheritedEventCount,
          messageCount: entry.messageCount,
          ...(typeof entry.lastAssistantPreview === 'string' && entry.lastAssistantPreview
            ? { lastAssistantPreview: entry.lastAssistantPreview }
            : {}),
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        })
      }
    } catch {
      // Recover cleanly from corrupted index; startup persistence reconciliation rebuilds it
      this.records.clear()
    }
  }

  save(): void {
    const branches: Record<string, PersistedBtwBranchRecord> = {}
    for (const [key, rec] of this.records.entries()) {
      branches[key] = rec
    }
    const payload: PersistedBtwIndexFile = {
      version: 1,
      branches,
    }
    writeJsonAtomicSync(this.filePath, payload)
  }

  has(sessionId: string): boolean {
    const key = normalizeBtwSessionId(sessionId)
    return key.length > 0 && this.records.has(key)
  }

  get(sessionId: string): PersistedBtwBranchRecord | undefined {
    const key = normalizeBtwSessionId(sessionId)
    return key ? this.records.get(key) : undefined
  }

  /**
   * Side-effect-free disk check of whether `sessionId` is already persisted as `promoted: true`
   * in `apsis-btw-index.json` (used under the session lifecycle lock before destructive operations).
   */
  readPersistedPromotedFlag(sessionId: string): boolean {
    const key = normalizeBtwSessionId(sessionId)
    if (!key || !existsSync(this.filePath)) return false
    try {
      const rawText = readUtf8SyncWithRetry(this.filePath)
      const parsed = JSON.parse(rawText) as Partial<PersistedBtwIndexFile>
      if (!parsed || typeof parsed !== 'object' || !parsed.branches || typeof parsed.branches !== 'object') {
        return false
      }
      const direct = parsed.branches[key]
      if (isValidPersistedBranch(direct)) return direct.promoted
      for (const entry of Object.values(parsed.branches)) {
        if (isValidPersistedBranch(entry) && normalizeBtwSessionId(entry.sessionId) === key) {
          return entry.promoted
        }
      }
    } catch {
      // Ignore unreadable index; in-memory store & session event log remain checked
    }
    return false
  }

  list(): PersistedBtwBranchRecord[] {
    return [...this.records.values()]
  }

  listUnpromotedByParent(parentSessionId: string): PersistedBtwBranchRecord[] {
    const parentKey = normalizeBtwSessionId(parentSessionId)
    const out: PersistedBtwBranchRecord[] = []
    for (const rec of this.records.values()) {
      if (!rec.promoted && normalizeBtwSessionId(rec.parentSessionId) === parentKey) {
        out.push(rec)
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt || a.sessionId.localeCompare(b.sessionId))
  }

  upsert(record: PersistedBtwBranchRecord, persist = true): PersistedBtwBranchRecord {
    const key = normalizeBtwSessionId(record.sessionId)
    if (!key) return record
    this.records.set(key, record)
    if (persist) this.save()
    return record
  }

  update(
    sessionId: string,
    patch: Partial<Omit<PersistedBtwBranchRecord, 'sessionId' | 'parentSessionId' | 'createdAt'>>,
    persist = true,
  ): PersistedBtwBranchRecord | undefined {
    const key = normalizeBtwSessionId(sessionId)
    const existing = this.records.get(key)
    if (!existing) return undefined
    const next: PersistedBtwBranchRecord = {
      ...existing,
      ...patch,
    }
    this.records.set(key, next)
    if (persist) this.save()
    return next
  }

  delete(sessionId: string, persist = true): boolean {
    const key = normalizeBtwSessionId(sessionId)
    const removed = this.records.delete(key)
    if (removed && persist) this.save()
    return removed
  }
}
