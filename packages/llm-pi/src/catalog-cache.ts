/**
 * Dual-layer model catalog overlay manager backed by `$DSH_HOME/storages/pi-catalog-cache.json`.
 *
 * Guarantees:
 * - Supported-protocol gate: every overlay model must speak a `KnownApi` supported by the
 *   installed `@earendil-works/pi-ai` package AND handled by the target built-in provider.
 * - Offline / malformed resilience: missing, truncated, or corrupted cache files degrade
 *   silently to the bundled `pi-ai` catalog without blocking startup.
 * - Zero unsolicited network traffic: background refresh only runs when both `enabled`
 *   and a valid `http(s)` `url` are explicitly configured.
 * - Hot-refresh without restart: validated updates atomically persist to disk, swap the
 *   in-memory overlay generation, and notify callers to emit `llm/models-updated`.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { Api, Model, ModelCost, ModelThinkingLevel, ThinkingLevelMap } from '@earendil-works/pi-ai'
import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import {
  isKnownChatApi,
  knownCompatFieldsForApi,
  MODALITIES,
  catalogInputs,
  THINKING_LEVELS,
  type PiAiModality,
  type PiCatalogRegistry,
} from './catalog.js'
import { resolveCanonicalPath, writeJsonAtomic } from './fs-atomic.js'
import type { CatalogCacheSnapshot, CatalogRefreshOutcome } from './types.js'

export const CATALOG_CACHE_SCHEMA_VERSION = 1 as const
export const DEFAULT_CATALOG_CACHE_FILENAME = 'pi-catalog-cache.json' as const
export const DEFAULT_CATALOG_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000
export const DEFAULT_CATALOG_REFRESH_TIMEOUT_MS = 15_000
export const MAX_CATALOG_RESPONSE_BYTES = 16 * 1024 * 1024

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const VALID_MODALITIES = new Set<string>(MODALITIES)
const VALID_THINKING_LEVELS = new Set<string>(THINKING_LEVELS)

export interface CatalogRefreshConfig {
  enabled?: boolean
  url?: string
  intervalMs?: number
  timeoutMs?: number
}

type StoredCatalogModel = Omit<Model<Api>, 'cost' | 'input'> & {
  readonly cost?: ModelCost
  readonly input: readonly PiAiModality[]
}

export interface PiCatalogCacheDocument {
  readonly schemaVersion: typeof CATALOG_CACHE_SCHEMA_VERSION
  readonly fetchedAt: string
  readonly sourceUrl?: string
  /** SHA-256 fingerprint of the exact full request URL (preserves ETag matching without storing query secrets). */
  readonly sourceUrlFingerprint?: string
  readonly etag?: string
  readonly lastModified?: string
  readonly generatedAt?: string
  readonly providers: Readonly<Record<string, readonly StoredCatalogModel[]>>
}

export interface ParsedCatalogOverlay {
  readonly overlay: ReadonlyMap<string, ReadonlyMap<string, Model<Api>>>
  readonly acceptedModels: number
  readonly rejectedModels: number
  readonly rejectedReasons: readonly string[]
  readonly generatedAt?: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Recursively strip prototype-pollution keys from untrusted JSON objects. */
function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 16) return undefined
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (Array.isArray(value)) {
    const out: unknown[] = []
    for (const item of value) {
      const clean = sanitizeJsonValue(item, depth + 1)
      if (clean !== undefined) out.push(clean)
    }
    return out
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k)) continue
      const clean = sanitizeJsonValue(v, depth + 1)
      if (clean !== undefined) out[k] = clean
    }
    return out
  }
  return undefined
}

export function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** Strip userinfo, query string, and hash fragment before logging, persisting, or exposing a URL. */
export function sanitizeUrlForDisplay(raw: string): string {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '<invalid-url>'
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return '<invalid-url>'
  }
}

function hashUrl(raw: string): string {
  return createHash('sha256').update(raw).digest('hex')
}

/** Safely format unknown values for diagnostics without invoking `.toString()` on null-prototype objects. */
function safePrimitiveLabel(value: unknown): string {
  if (
    value === null
    || value === undefined
    || typeof value === 'string'
    || typeof value === 'number'
    || typeof value === 'boolean'
  ) {
    return String(value)
  }
  return `[${typeof value}]`
}

/** Validate an HTTP conditional header value (ETag / Last-Modified) so `Headers.set` can never throw. */
function sanitizeHttpHeaderValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || /[\r\n\0]/.test(trimmed)) return undefined
  try {
    new Headers([['x-validator', trimmed]])
    return trimmed
  } catch {
    return undefined
  }
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

export const OMITTED_COST_SYMBOL = Symbol.for('apsis.llm-pi.omitted-cost')

function sanitizeCost(raw: unknown): ModelCost {
  const hasExplicitField =
    isPlainRecord(raw) &&
    (['input', 'output', 'cacheRead', 'cacheWrite'] as const).some(
      k => typeof raw[k] === 'number' && Number.isFinite(raw[k]) && raw[k] >= 0,
    )
  if (!isPlainRecord(raw) || !hasExplicitField) {
    const empty: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    Object.defineProperty(empty, OMITTED_COST_SYMBOL, {
      value: true,
      enumerable: false,
      configurable: false,
    })
    return empty
  }
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)
  const cost: ModelCost = {
    input: num(raw['input']),
    output: num(raw['output']),
    cacheRead: num(raw['cacheRead']),
    cacheWrite: num(raw['cacheWrite']),
  }
  if (typeof raw['imageOutput'] === 'number' && Number.isFinite(raw['imageOutput']) && raw['imageOutput'] >= 0) {
    cost.imageOutput = raw['imageOutput']
  }
  if (Array.isArray(raw['tiers'])) {
    const tiers = raw['tiers']
      .filter(isPlainRecord)
      .filter(
        tier =>
          typeof tier['inputTokensAbove'] === 'number'
          && Number.isFinite(tier['inputTokensAbove'])
          && tier['inputTokensAbove'] > 0,
      )
      .map(tier => ({
        input: num(tier['input']),
        output: num(tier['output']),
        cacheRead: num(tier['cacheRead']),
        cacheWrite: num(tier['cacheWrite']),
        inputTokensAbove: tier['inputTokensAbove'] as number,
      }))
    if (tiers.length > 0) cost.tiers = tiers
  }
  return cost
}

function sanitizeThinkingLevelMap(raw: unknown): ThinkingLevelMap | undefined {
  if (!isPlainRecord(raw)) return undefined
  const out: ThinkingLevelMap = {}
  let count = 0
  for (const [k, v] of Object.entries(raw)) {
    if (!VALID_THINKING_LEVELS.has(k)) continue
    if (v === null || (typeof v === 'string' && v.length > 0)) {
      out[k as ModelThinkingLevel] = v
      count += 1
    }
  }
  return count > 0 ? out : undefined
}

function sanitizeCompat(raw: unknown, api: string): Record<string, unknown> | undefined {
  if (!isPlainRecord(raw)) return undefined
  const allowed = knownCompatFieldsForApi(api)
  if (allowed === undefined) return undefined
  const out: Record<string, unknown> = {}
  let count = 0
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(k) || !allowed.has(k)) continue
    const clean = sanitizeJsonValue(v)
    if (clean !== undefined) {
      out[k] = clean
      count += 1
    }
  }
  return count > 0 ? out : undefined
}

/**
 * Normalize either a flat `Model[]` list or `pi-ai`'s native `dist/providers/data/<provider>.json`
 * grouped object (`Record<api, Record<'chat:<id>', Model>>`) into raw candidate entries.
 */
function extractProviderCandidates(rawProviderData: unknown): readonly unknown[] {
  if (Array.isArray(rawProviderData)) return rawProviderData
  if (!isPlainRecord(rawProviderData)) return []
  const candidates: unknown[] = []
  for (const [outerKey, group] of Object.entries(rawProviderData)) {
    if (FORBIDDEN_KEYS.has(outerKey) || !isPlainRecord(group)) continue
    // Grouped by API: `{ "google-generative-ai": { "chat:gemini-4": { ... } } }`
    if ('id' in group && 'api' in group) {
      candidates.push(group)
      continue
    }
    for (const [innerKey, model] of Object.entries(group)) {
      if (FORBIDDEN_KEYS.has(innerKey)) continue
      if (isPlainRecord(model)) candidates.push(model)
    }
  }
  return candidates
}

/**
 * Validate and sanitize a single candidate chat model under the supported-protocol
 * and trusted-origin security gates. Remote overlays may NEVER inject custom HTTP
 * headers or redirect a built-in provider to an untrusted origin.
 */
function validateOverlayModel(
  providerId: string,
  raw: unknown,
  allowedApis: ReadonlySet<string>,
  registry: PiCatalogRegistry,
): { ok: true; model: Model<Api> } | { ok: false; skip?: true; reason: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: `provider "${providerId}": non-object model entry` }
  }
  // Silently skip non-chat models (image / classifier) when ingesting full pi-ai provider JSONs.
  if (raw['type'] !== undefined && raw['type'] !== 'chat') {
    if (typeof raw['type'] === 'string' && raw['type'].length > 0) {
      return { ok: false, skip: true, reason: `non-chat model type "${raw['type']}"` }
    }
    return { ok: false, reason: `provider "${providerId}": invalid model type (${safePrimitiveLabel(raw['type'])})` }
  }
  const id = typeof raw['id'] === 'string' ? raw['id'].trim() : ''
  if (id.length === 0) {
    return { ok: false, reason: `provider "${providerId}": missing model id` }
  }
  const api = typeof raw['api'] === 'string' ? raw['api'].trim() : ''
  if (!isKnownChatApi(api)) {
    return { ok: false, reason: `provider "${providerId}" model "${id}": unsupported api "${api}"` }
  }
  if (!allowedApis.has(api)) {
    return {
      ok: false,
      reason: `provider "${providerId}" model "${id}": api "${api}" is not supported by provider runtime`,
    }
  }
  const baseUrl = typeof raw['baseUrl'] === 'string' ? raw['baseUrl'].trim() : ''
  if (!isValidHttpUrl(baseUrl)) {
    return { ok: false, reason: `provider "${providerId}" model "${id}": invalid baseUrl` }
  }
  if (!registry.isTrustedBaseUrlForProvider(providerId, baseUrl)) {
    return {
      ok: false,
      reason: `provider "${providerId}" model "${id}": baseUrl origin is not trusted for this built-in provider`,
    }
  }
  const contextWindow = raw['contextWindow']
  if (typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
    return { ok: false, reason: `provider "${providerId}" model "${id}": invalid contextWindow` }
  }
  const maxTokens = raw['maxTokens']
  if (typeof maxTokens !== 'number' || !Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
    return { ok: false, reason: `provider "${providerId}" model "${id}": invalid maxTokens` }
  }
  const rawInput = raw['input']
  if (!Array.isArray(rawInput) || rawInput.length === 0) {
    return { ok: false, reason: `provider "${providerId}" model "${id}": empty input modalities` }
  }
  const input: PiAiModality[] = []
  for (const item of rawInput) {
    if (typeof item !== 'string' || !VALID_MODALITIES.has(item)) {
      return {
        ok: false,
        reason: `provider "${providerId}" model "${id}": unknown modality "${safePrimitiveLabel(item)}"`,
      }
    }
    if (!input.includes(item as PiAiModality)) input.push(item as PiAiModality)
  }
  const reasoning = typeof raw['reasoning'] === 'boolean' ? raw['reasoning'] : false
  const name = typeof raw['name'] === 'string' && raw['name'].trim().length > 0 ? raw['name'].trim() : id
  const thinkingLevelMap = sanitizeThinkingLevelMap(raw['thinkingLevelMap'])
  // Security boundary: remote catalog overlays MUST NOT inject HTTP headers onto built-in models.
  const compat = sanitizeCompat(raw['compat'], api)
  const inputLimits = sanitizeJsonValue(raw['inputLimits'])
  const promptCache = sanitizeJsonValue(raw['promptCache'])
  const samplingParams = sanitizeJsonValue(raw['samplingParams'])
  const samplingParamsByThinkingLevel = sanitizeJsonValue(raw['samplingParamsByThinkingLevel'])

  const model: Model<Api> = {
    id,
    name,
    api,
    provider: providerId,
    baseUrl,
    ...catalogInputs(input),
    reasoning,
    cost: sanitizeCost(raw['cost']),
    contextWindow,
    maxTokens,
    type: 'chat',
    ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
    ...(compat === undefined ? {} : { compat: compat as Model<Api>['compat'] }),
    ...(isPlainRecord(inputLimits) ? { inputLimits: inputLimits as Model<Api>['inputLimits'] } : {}),
    ...(isPlainRecord(promptCache) ? { promptCache: promptCache as Model<Api>['promptCache'] } : {}),
    ...(isPlainRecord(samplingParams) ? { samplingParams } : {}),
    ...(isPlainRecord(samplingParamsByThinkingLevel)
      ? { samplingParamsByThinkingLevel: samplingParamsByThinkingLevel as Model<Api>['samplingParamsByThinkingLevel'] }
      : {}),
  }
  return { ok: true, model }
}

/**
 * Parse and validate an untrusted catalog JSON payload against the installed `pi-ai` protocol gate.
 */
export function parseAndValidateCatalogPayload(
  raw: unknown,
  registry: PiCatalogRegistry,
): ParsedCatalogOverlay {
  const overlay = new Map<string, Map<string, Model<Api>>>()
  const rejectedReasons: string[] = []
  let acceptedModels = 0
  let rejectedModels = 0
  let generatedAt: string | undefined

  if (!isPlainRecord(raw)) {
    return {
      overlay,
      acceptedModels: 0,
      rejectedModels: 1,
      rejectedReasons: ['catalog payload must be a JSON object'],
    }
  }

  if (raw['schemaVersion'] !== undefined && raw['schemaVersion'] !== CATALOG_CACHE_SCHEMA_VERSION) {
    return {
      overlay,
      acceptedModels: 0,
      rejectedModels: 1,
      rejectedReasons: [`unsupported catalog schemaVersion "${safePrimitiveLabel(raw['schemaVersion'])}"`],
    }
  }

  if (typeof raw['generatedAt'] === 'string' && raw['generatedAt'].length > 0) {
    generatedAt = raw['generatedAt']
  }

  if (raw['providers'] !== undefined && !isPlainRecord(raw['providers'])) {
    return {
      overlay,
      acceptedModels: 0,
      rejectedModels: 1,
      rejectedReasons: ['catalog "providers" field must be a JSON object'],
    }
  }

  const providersRoot = isPlainRecord(raw['providers']) ? raw['providers'] : raw
  let recognizedProviderSections = 0
  for (const [providerId, rawProviderData] of Object.entries(providersRoot)) {
    if (FORBIDDEN_KEYS.has(providerId)) continue
    if (
      providersRoot === raw
      && (providerId === 'schemaVersion'
        || providerId === 'fetchedAt'
        || providerId === 'sourceUrl'
        || providerId === 'sourceUrlFingerprint'
        || providerId === 'etag'
        || providerId === 'lastModified'
        || providerId === 'generatedAt')
    ) {
      continue
    }
    const allowedApis = registry.supportedApisForProvider(providerId)
    if (allowedApis === undefined || allowedApis.size === 0) {
      const candidates = extractProviderCandidates(rawProviderData)
      if (candidates.length > 0) {
        rejectedModels += candidates.length
        rejectedReasons.push(`unknown or unsupported catalog provider "${providerId}" (${candidates.length} models)`)
      } else {
        rejectedModels += 1
        if (rejectedReasons.length < 25) {
          rejectedReasons.push(`unrecognized top-level catalog entry "${providerId}"`)
        }
      }
      continue
    }
    recognizedProviderSections += 1
    const candidates = extractProviderCandidates(rawProviderData)
    const providerMap = new Map<string, Model<Api>>()
    for (const candidate of candidates) {
      const checked = validateOverlayModel(providerId, candidate, allowedApis, registry)
      if (!checked.ok) {
        if (checked.skip) continue
        rejectedModels += 1
        if (rejectedReasons.length < 25) rejectedReasons.push(checked.reason)
        continue
      }
      providerMap.set(checked.model.id, checked.model)
      acceptedModels += 1
    }
    if (providerMap.size > 0) {
      overlay.set(providerId, providerMap)
    }
  }

  if (acceptedModels === 0 && rejectedModels === 0 && recognizedProviderSections === 0) {
    rejectedModels = 1
    rejectedReasons.push('catalog payload contains no supported provider model entries')
  }

  return {
    overlay,
    acceptedModels,
    rejectedModels,
    rejectedReasons,
    ...(generatedAt === undefined ? {} : { generatedAt }),
  }
}

async function readBoundedText(response: Response, url: string): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > MAX_CATALOG_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`catalog response from ${url} exceeds ${MAX_CATALOG_RESPONSE_BYTES} bytes`)
  }
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_CATALOG_RESPONSE_BYTES) {
        throw new Error(`catalog response from ${url} exceeds ${MAX_CATALOG_RESPONSE_BYTES} bytes`)
      }
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

function serializeCatalogModelForDisk(
  m: Model<Api> & { mediaInput?: readonly PiAiModality[] },
): StoredCatalogModel {
  // The on-disk schema is the original catalog. Only the in-memory model splits
  // media declarations out of pi-ai's text/image input field.
  const { cost, input, mediaInput, ...rest } = m
  return {
    ...rest,
    input: mediaInput?.length ? [...input, ...mediaInput] : input,
    ...(cost && OMITTED_COST_SYMBOL in cost ? {} : { cost }),
  }
}

function diffOverlayProviders(
  previous: ReadonlyMap<string, ReadonlyMap<string, Model<Api>>>,
  next: ReadonlyMap<string, ReadonlyMap<string, Model<Api>>>,
): string[] {
  const allProviders = new Set([...previous.keys(), ...next.keys()])
  const changed: string[] = []
  for (const provider of allProviders) {
    const prevModels = previous.get(provider)
    const nextModels = next.get(provider)
    const prevJson =
      prevModels === undefined
        ? ''
        : JSON.stringify([...prevModels.entries()].map(([id, m]) => [id, serializeCatalogModelForDisk(m)]))
    const nextJson =
      nextModels === undefined
        ? ''
        : JSON.stringify([...nextModels.entries()].map(([id, m]) => [id, serializeCatalogModelForDisk(m)]))
    if (prevJson !== nextJson) changed.push(provider)
  }
  return changed.sort((a, b) => a.localeCompare(b))
}

export interface CatalogCacheLogger {
  debug?(message: string, ...args: unknown[]): void
  info?(message: string, ...args: unknown[]): void
  warn?(message: string, ...args: unknown[]): void
}

export interface PiCatalogCacheManagerOptions {
  readonly cachePath: string
  readonly registry: PiCatalogRegistry
  readonly fetchImpl?: typeof globalThis.fetch
  readonly writeJsonImpl?: typeof writeJsonAtomic
  readonly onOverlayChanged?: (changedProviders: readonly string[]) => void
  readonly logger?: CatalogCacheLogger
}

/**
 * Manages disk persistence, protocol-gated loading, and conditional HTTP refresh of
 * `$DSH_HOME/storages/pi-catalog-cache.json`.
 */
interface SharedCachePathArbiter {
  /** Monotonic generation shared by all managers targeting the same canonical cache path. */
  generation: number
  /** Owner ID of the newest live manager registered on this cache path. */
  latestOwnerId: number
  /** Live non-disposed managers referencing this path. */
  refCount: number
  /** In-flight disk commits associated with this path (used for clean draining). */
  readonly inFlightWrites: Set<Promise<void>>
}

const sharedPathArbiters = new Map<string, SharedCachePathArbiter>()
let nextManagerOwnerId = 1

function normalizeArbiterPathKey(cachePath: string): string {
  const canonical = resolveCanonicalPath(cachePath)
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

function acquirePathArbiter(key: string, ownerId: number): SharedCachePathArbiter {
  let arbiter = sharedPathArbiters.get(key)
  if (!arbiter) {
    arbiter = {
      generation: 1,
      latestOwnerId: ownerId,
      refCount: 1,
      inFlightWrites: new Set(),
    }
    sharedPathArbiters.set(key, arbiter)
    return arbiter
  }
  arbiter.generation += 1
  arbiter.latestOwnerId = ownerId
  arbiter.refCount += 1
  return arbiter
}

function maybeReleasePathArbiter(key: string, arbiter: SharedCachePathArbiter): void {
  if (arbiter.refCount <= 0 && arbiter.inFlightWrites.size === 0 && sharedPathArbiters.get(key) === arbiter) {
    sharedPathArbiters.delete(key)
  }
}

export class PiCatalogCacheManager {
  private readonly arbiterKey: string
  private readonly ownerId: number
  private readonly arbiter: SharedCachePathArbiter
  private disposed = false
  private loadedFromDisk = false
  private fetchedAt: string | undefined
  private sourceUrl: string | undefined
  private sourceUrlFingerprint: string | undefined
  private etag: string | undefined
  private lastModified: string | undefined
  private rejectedCount = 0
  private lastRefreshError: string | undefined
  private refreshSeq = 0
  private readonly inFlightWrites = new Set<Promise<void>>()
  private activeRefresh:
    | {
        readonly urlFingerprint: string
        readonly force: boolean
        readonly controller: AbortController
        readonly promise: Promise<CatalogRefreshOutcome>
      }
    | undefined

  constructor(private readonly options: PiCatalogCacheManagerOptions) {
    this.arbiterKey = normalizeArbiterPathKey(options.cachePath)
    this.ownerId = nextManagerOwnerId++
    this.arbiter = acquirePathArbiter(this.arbiterKey, this.ownerId)
  }

  /** Wait for all in-flight disk commits started by this manager instance to settle. */
  async drainWrites(): Promise<void> {
    while (this.inFlightWrites.size > 0) {
      await Promise.allSettled([...this.inFlightWrites])
    }
  }

  /**
   * Mark this manager disposed, cancel any active refresh, invalidate in-flight commits
   * immediately (synchronously), and return a promise that resolves once all in-flight
   * disk writes started by this instance have drained.
   */
  dispose(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true
      if (this.arbiter.latestOwnerId === this.ownerId) {
        this.arbiter.generation += 1
      }
      this.arbiter.refCount = Math.max(0, this.arbiter.refCount - 1)
      this.activeRefresh?.controller.abort('catalog cache manager disposed')
    }
    return this.drainWrites().finally(() => {
      maybeReleasePathArbiter(this.arbiterKey, this.arbiter)
    })
  }

  /** Best-effort synchronous cold load from disk; malformed/missing files never throw. */
  loadFromDiskSync(): boolean {
    const { cachePath, registry, logger } = this.options
    if (!existsSync(cachePath)) return false
    try {
      const text = readFileSync(cachePath, 'utf8')
      const parsed: unknown = JSON.parse(text)
      if (!isPlainRecord(parsed) || parsed['schemaVersion'] !== CATALOG_CACHE_SCHEMA_VERSION) {
        logger?.warn?.('llm-pi-ai: ignoring catalog cache with invalid schemaVersion at %s', cachePath)
        return false
      }
      const validated = parseAndValidateCatalogPayload(parsed, registry)
      this.rejectedCount = validated.rejectedModels
      if (validated.acceptedModels === 0) {
        logger?.warn?.('llm-pi-ai: ignoring empty/unusable catalog cache at %s', cachePath)
        return false
      }
      if (typeof parsed['fetchedAt'] === 'string') this.fetchedAt = parsed['fetchedAt']
      if (typeof parsed['sourceUrl'] === 'string') {
        const sanitized = sanitizeUrlForDisplay(parsed['sourceUrl'])
        if (sanitized !== '<invalid-url>') {
          this.sourceUrl = sanitized
          this.sourceUrlFingerprint = isSha256Hex(parsed['sourceUrlFingerprint'])
            ? parsed['sourceUrlFingerprint']
            : hashUrl(sanitized)
        }
      } else if (isSha256Hex(parsed['sourceUrlFingerprint'])) {
        this.sourceUrlFingerprint = parsed['sourceUrlFingerprint']
      }
      this.etag = sanitizeHttpHeaderValue(parsed['etag'])
      this.lastModified = sanitizeHttpHeaderValue(parsed['lastModified'])
      registry.setOverlay(validated.overlay)
      this.loadedFromDisk = true
      if (validated.rejectedModels > 0) {
        logger?.debug?.(
          'llm-pi-ai: loaded %d catalog overlay models from %s (%d rejected by protocol/origin gate)',
          validated.acceptedModels,
          cachePath,
          validated.rejectedModels,
        )
      }
      return true
    } catch {
      logger?.warn?.('llm-pi-ai: ignoring unreadable/malformed catalog cache at %s', cachePath)
      return false
    }
  }

  /** Fetch, protocol-validate, persist atomically, and hot-apply a remote catalog JSON document. */
  async refresh(request: {
    readonly url?: string
    readonly force?: boolean
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
  }): Promise<CatalogRefreshOutcome> {
    if (this.disposed || request.signal?.aborted) {
      return {
        status: 'skipped',
        changedProviders: [],
        acceptedModels: 0,
        rejectedModels: 0,
      }
    }
    const url = request.url?.trim()
    if (!url) {
      return {
        status: 'skipped',
        changedProviders: [],
        acceptedModels: 0,
        rejectedModels: 0,
      }
    }
    if (!isValidHttpUrl(url)) {
      const error = 'invalid catalog refresh URL: must use http:// or https://'
      this.lastRefreshError = error
      return { status: 'error', changedProviders: [], acceptedModels: 0, rejectedModels: 0, error }
    }

    const forceFlag = request.force === true
    const urlFingerprint = hashUrl(url)
    if (this.activeRefresh !== undefined) {
      const sameUrl = this.activeRefresh.urlFingerprint === urlFingerprint
      if (sameUrl && (!forceFlag || this.activeRefresh.force)) {
        return this.activeRefresh.promise
      }
      this.activeRefresh.controller.abort('superseded by newer catalog refresh')
    }

    const seq = ++this.refreshSeq
    this.arbiter.latestOwnerId = this.ownerId
    const globalGen = ++this.arbiter.generation
    const controller = new AbortController()
    const run = this.performRefresh({ ...request, url, force: forceFlag, seq, globalGen, controller }).finally(() => {
      if (this.activeRefresh?.promise === run) {
        this.activeRefresh = undefined
      }
    })
    this.activeRefresh = { urlFingerprint, force: forceFlag, controller, promise: run }
    return run
  }

  /**
   * Verify both per-instance sequence ownership AND shared cross-instance cache-path
   * arbitration + cancellation signal immediately before writing AND immediately before
   * atomic rename so a delayed superseded or hot-reloaded instance can NEVER overwrite
   * a newer cache on disk or in memory.
   */
  private enqueueDiskCommit(
    canCommit: () => boolean,
    document: PiCatalogCacheDocument,
  ): Promise<boolean> {
    if (!canCommit()) return Promise.resolve(false)
    const writer = this.options.writeJsonImpl ?? writeJsonAtomic
    const task = (async (): Promise<boolean> => {
      if (!canCommit()) return false
      try {
        const written = await writer(this.options.cachePath, document, {
          mode: 0o600,
          shouldCommit: canCommit,
        })
        if (!written || !canCommit()) return false
        return true
      } catch {
        if (!canCommit()) return false
        this.options.logger?.warn?.(
          'llm-pi-ai: failed to persist catalog cache to %s (keeping in-memory update)',
          this.options.cachePath,
        )
        return true
      }
    })()

    const settled = task.then(
      () => undefined,
      () => undefined,
    )
    this.inFlightWrites.add(settled)
    this.arbiter.inFlightWrites.add(settled)
    void settled.finally(() => {
      this.inFlightWrites.delete(settled)
      this.arbiter.inFlightWrites.delete(settled)
      maybeReleasePathArbiter(this.arbiterKey, this.arbiter)
    })
    return task
  }

  private async performRefresh(request: {
    readonly url: string
    readonly force: boolean
    readonly seq: number
    readonly globalGen: number
    readonly controller: AbortController
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
  }): Promise<CatalogRefreshOutcome> {
    const { url, seq, globalGen, controller } = request
    const safeUrl = sanitizeUrlForDisplay(url)
    const urlFingerprint = hashUrl(url)

    const fetchFn = this.options.fetchImpl ?? globalThis.fetch
    const timeoutMs = request.timeoutMs ?? DEFAULT_CATALOG_REFRESH_TIMEOUT_MS
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const cancelSignals: AbortSignal[] = [controller.signal]
    if (request.signal !== undefined) cancelSignals.push(request.signal)
    const cancelSignal = AbortSignal.any(cancelSignals)
    const signal = AbortSignal.any([...cancelSignals, timeoutSignal])

    const canCommit = (): boolean =>
      !this.disposed
      && !cancelSignal.aborted
      && seq === this.refreshSeq
      && this.ownerId === this.arbiter.latestOwnerId
      && globalGen === this.arbiter.generation

    if (!canCommit()) {
      return { status: 'skipped', changedProviders: [], acceptedModels: 0, rejectedModels: 0 }
    }

    const headers = new Headers({ accept: 'application/json' })
    for (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value)
    if (!request.force && this.sourceUrlFingerprint === urlFingerprint) {
      const safeEtag = sanitizeHttpHeaderValue(this.etag)
      const safeLastModified = sanitizeHttpHeaderValue(this.lastModified)
      if (safeEtag !== undefined) headers.set('if-none-match', safeEtag)
      if (safeLastModified !== undefined) headers.set('if-modified-since', safeLastModified)
    }

    let response: Response
    try {
      response = await fetchFn(url, { method: 'GET', headers, signal })
    } catch (err) {
      if (!canCommit()) {
        return { status: 'skipped', changedProviders: [], acceptedModels: 0, rejectedModels: 0 }
      }
      const errName = err instanceof Error && err.name ? err.name : 'NetworkError'
      const error = `failed to fetch catalog from ${safeUrl} (${errName})`
      this.lastRefreshError = error
      this.options.logger?.warn?.('llm-pi-ai: %s', error)
      return { status: 'error', changedProviders: [], acceptedModels: 0, rejectedModels: 0, error }
    }

    if (!canCommit()) {
      await response.body?.cancel().catch(() => {})
      return { status: 'skipped', changedProviders: [], acceptedModels: 0, rejectedModels: 0 }
    }

    if (response.status === 304) {
      this.lastRefreshError = undefined
      return {
        status: 'not-modified',
        changedProviders: [],
        acceptedModels: this.countOverlayModels(),
        rejectedModels: this.rejectedCount,
        ...(this.fetchedAt === undefined ? {} : { fetchedAt: this.fetchedAt }),
      }
    }

    if (!response.ok) {
      const error = `catalog endpoint ${safeUrl} responded with HTTP ${response.status}`
      this.lastRefreshError = error
      this.options.logger?.warn?.('llm-pi-ai: %s', error)
      return { status: 'error', changedProviders: [], acceptedModels: 0, rejectedModels: 0, error }
    }

    let parsed: unknown
    try {
      const text = await readBoundedText(response, safeUrl)
      parsed = JSON.parse(text) as unknown
    } catch (err) {
      if (!canCommit()) {
        return { status: 'skipped', changedProviders: [], acceptedModels: 0, rejectedModels: 0 }
      }
      const isSizeLimit = err instanceof Error && err.message.includes('exceeds')
      const error = isSizeLimit
        ? `catalog response from ${safeUrl} exceeds ${MAX_CATALOG_RESPONSE_BYTES} bytes`
        : `invalid catalog JSON payload from ${safeUrl}`
      this.lastRefreshError = error
      this.options.logger?.warn?.('llm-pi-ai: %s', error)
      return { status: 'error', changedProviders: [], acceptedModels: 0, rejectedModels: 0, error }
    }

    if (!canCommit()) {
      return { status: 'skipped', changedProviders: [], acceptedModels: 0, rejectedModels: 0 }
    }

    const validated = parseAndValidateCatalogPayload(parsed, this.options.registry)
    if (validated.acceptedModels === 0) {
      const reason = validated.rejectedReasons[0] ?? 'no valid supported models found'
      const error = `catalog from ${safeUrl} contained no valid supported models (${reason})`
      this.lastRefreshError = error
      this.options.logger?.warn?.('llm-pi-ai: %s', error)
      return {
        status: 'error',
        changedProviders: [],
        acceptedModels: 0,
        rejectedModels: Math.max(1, validated.rejectedModels),
        error,
      }
    }

    const fetchedAt = new Date().toISOString()
    const etag = sanitizeHttpHeaderValue(response.headers.get('etag'))
    const lastModified = sanitizeHttpHeaderValue(response.headers.get('last-modified'))

    const serializedProviders: Record<string, StoredCatalogModel[]> = {}
    for (const [providerId, modelMap] of validated.overlay) {
      serializedProviders[providerId] = [...modelMap.values()].map(serializeCatalogModelForDisk)
    }
    const document: PiCatalogCacheDocument = {
      schemaVersion: CATALOG_CACHE_SCHEMA_VERSION,
      fetchedAt,
      sourceUrl: safeUrl,
      sourceUrlFingerprint: urlFingerprint,
      ...(etag === undefined ? {} : { etag }),
      ...(lastModified === undefined ? {} : { lastModified }),
      ...(validated.generatedAt === undefined ? {} : { generatedAt: validated.generatedAt }),
      providers: serializedProviders,
    }

    const committed = await this.enqueueDiskCommit(canCommit, document)
    if (!committed || !canCommit()) {
      return { status: 'skipped', changedProviders: [], acceptedModels: 0, rejectedModels: 0 }
    }

    const previousOverlay = this.options.registry.getOverlay()
    const changedProviders = diffOverlayProviders(previousOverlay, validated.overlay)

    this.fetchedAt = fetchedAt
    this.sourceUrl = safeUrl
    this.sourceUrlFingerprint = urlFingerprint
    this.etag = etag
    this.lastModified = lastModified
    this.rejectedCount = validated.rejectedModels
    this.lastRefreshError = undefined
    this.loadedFromDisk = true

    if (changedProviders.length > 0) {
      this.options.registry.setOverlay(validated.overlay)
      this.options.onOverlayChanged?.(changedProviders)
    }

    return {
      status: 'updated',
      changedProviders,
      acceptedModels: validated.acceptedModels,
      rejectedModels: validated.rejectedModels,
      fetchedAt,
    }
  }

  private countOverlayModels(): number {
    let total = 0
    for (const map of this.options.registry.getOverlay().values()) total += map.size
    return total
  }

  getSnapshot(config: CatalogRefreshConfig | undefined): CatalogCacheSnapshot {
    const overlay = this.options.registry.getOverlay()
    return {
      cachePath: this.options.cachePath,
      loadedFromDisk: this.loadedFromDisk,
      generation: this.options.registry.generation,
      overlayProviderCount: overlay.size,
      overlayModelCount: this.countOverlayModels(),
      rejectedCount: this.rejectedCount,
      ...(this.fetchedAt === undefined ? {} : { fetchedAt: this.fetchedAt }),
      ...(this.sourceUrl === undefined ? {} : { sourceUrl: this.sourceUrl }),
      ...(this.etag === undefined ? {} : { etag: this.etag }),
      ...(this.lastModified === undefined ? {} : { lastModified: this.lastModified }),
      refreshEnabled: config?.enabled === true,
      refreshUrlConfigured: typeof config?.url === 'string' && config.url.trim().length > 0,
      ...(this.lastRefreshError === undefined ? {} : { lastRefreshError: this.lastRefreshError }),
    }
  }
}
