import { useSyncExternalStore } from 'react'

export type ForgottenMemoryStatus = 'forgotten' | 'not_found'

interface ForgottenMemoryRecord {
  readonly status: ForgottenMemoryStatus
  readonly text?: string
}

const MAX_FORGOTTEN_RECORDS = 500
const forgottenRecords = new Map<string, ForgottenMemoryRecord>()
const listeners = new Set<() => void>()
let storeVersion = 0

function emitChange(): void {
  storeVersion += 1
  for (const listener of [...listeners]) {
    listener()
  }
}

function normalizeScope(scope?: 'agent' | 'shared' | null, category?: string | null): 'agent' | 'shared' {
  if (scope === 'shared' || category === 'shared_facts') return 'shared'
  return 'agent'
}

export function buildForgottenMemoryKey(
  agentId: string | undefined | null,
  scope: 'agent' | 'shared' | undefined | null,
  itemId: string,
  category?: string | null,
  text?: string | null,
): string {
  const effectiveScope = normalizeScope(scope, category)
  const cleanId = itemId.trim()
  const baseKey =
    effectiveScope === 'shared'
      ? `*::shared::${cleanId}`
      : `${typeof agentId === 'string' && agentId.trim().length > 0 ? agentId.trim() : '__unscoped__'}::agent::${cleanId}`
  const trimmedText = typeof text === 'string' && text.trim().length > 0 ? text.trim() : undefined
  return trimmedText ? `${baseKey}::text::${trimmedText}` : `${baseKey}::any`
}

export function recordForgottenMemory(input: {
  readonly agentId?: string | null
  readonly scope?: 'agent' | 'shared' | null
  readonly category?: string | null
  readonly itemId: string
  readonly status?: ForgottenMemoryStatus
  readonly text?: string | null
}): void {
  const cleanId = input.itemId.trim()
  if (!cleanId) return
  const effectiveScope = normalizeScope(input.scope, input.category)
  // Never store unscoped wildcard keys for private agent items (`P1-03`):
  // only `shared` facts apply across partners.
  if (effectiveScope === 'agent' && !(typeof input.agentId === 'string' && input.agentId.trim().length > 0)) {
    return
  }
  const trimmedText = typeof input.text === 'string' && input.text.trim().length > 0 ? input.text.trim() : undefined
  const key = buildForgottenMemoryKey(input.agentId, effectiveScope, cleanId, input.category, trimmedText)
  const record: ForgottenMemoryRecord = {
    status: input.status ?? 'forgotten',
    ...(trimmedText ? { text: trimmedText } : {}),
  }
  if (forgottenRecords.has(key)) {
    forgottenRecords.delete(key)
  }
  forgottenRecords.set(key, record)
  while (forgottenRecords.size > MAX_FORGOTTEN_RECORDS) {
    const oldest = forgottenRecords.keys().next().value
    if (oldest === undefined) break
    forgottenRecords.delete(oldest)
  }
  emitChange()
}

export function lookupForgottenMemory(input: {
  readonly agentId?: string | null
  readonly scope?: 'agent' | 'shared' | null
  readonly category?: string | null
  readonly itemId: string
  readonly text?: string | null
}): ForgottenMemoryStatus | undefined {
  const cleanId = input.itemId.trim()
  if (!cleanId) return undefined
  const effectiveScope = normalizeScope(input.scope, input.category)
  if (effectiveScope === 'agent' && !(typeof input.agentId === 'string' && input.agentId.trim().length > 0)) {
    return undefined
  }
  const queryText = typeof input.text === 'string' && input.text.trim().length > 0 ? input.text.trim() : undefined
  if (queryText) {
    const exactKey = buildForgottenMemoryKey(input.agentId, effectiveScope, cleanId, input.category, queryText)
    const exactRecord = forgottenRecords.get(exactKey)
    if (exactRecord) return exactRecord.status
  }
  const anyKey = buildForgottenMemoryKey(input.agentId, effectiveScope, cleanId, input.category)
  const anyRecord = forgottenRecords.get(anyKey)
  if (anyRecord) return anyRecord.status
  return undefined
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): number {
  return storeVersion
}

/**
 * Subscribes a React component to cross-view memory forget updates (chat stream recall card,
 * right conversation wing, and full-viewport memory browser).
 */
export function useForgottenMemoryVersion(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function clearForgottenMemoryStoreForTest(): void {
  if (forgottenRecords.size === 0) return
  forgottenRecords.clear()
  emitChange()
}
