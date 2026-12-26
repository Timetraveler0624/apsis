/**
 * Configuration schema and provider-profile validation for `@apsis-ai/llm-pi`.
 * Preserves 100% compatibility with upstream `llm-pi-ai` settings schemas while adding
 * optional `catalogRefresh` and `googleAiUltra` extension seams.
 */

import { isAbsolute, join } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import type {
  CacheRetention,
  ChatTemplateKwargValue,
  ModelThinkingLevel,
  Provider,
  ThinkingBudgets,
  Transport,
} from '@earendil-works/pi-ai'
import z from '@deepseek-ai/schemastery'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import {
  resolveRetryPolicy,
  RetryPolicySchema,
  type ResolvedRetryPolicy,
  type RetryPolicyConfig,
} from '@deepseek-ai/dsh-llm'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'
import {
  CACHE_CONTROL_FORMATS,
  catalogProvider,
  CHAT_TEMPLATE_VARS,
  defaultCatalogRegistry,
  GOOGLE_THINKING_CONFIGS,
  isOfficialCatalogOrigin,
  MAX_TOKENS_FIELDS,
  MODALITIES,
  PiAiCatalogError,
  PROMPT_CACHE_KEY_MODES,
  resolveRouteModels,
  SUPPORTED_THINKING_FORMATS,
  THINKING_LEVELS,
  THINKING_TOKEN_BUDGET_FIELDS,
  type PiAiCompatProfile,
  type PiAiModality,
  type PiAiModelOverride,
  type PiAiModelProfile,
  type PiAiModelSelectionMode,
  type PiAiReasoningEfforts,
  type PiCatalogRegistry,
  type RouteCatalog,
} from './catalog.js'
import {
  DEFAULT_CATALOG_CACHE_FILENAME,
  DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
  DEFAULT_CATALOG_REFRESH_TIMEOUT_MS,
  isValidHttpUrl,
  type CatalogRefreshConfig,
} from './catalog-cache.js'
import { assertPathInsideDir } from './fs-atomic.js'
import { assertValidGoogleAiUltraConfig, type GoogleAiUltraConfig } from './google-ai-ultra.js'
import { buildProvider, supportedProtocols } from './provider.js'

export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000
/**
 * Default cap on aggregate base64 image payload, excluding text, tools, and JSON overhead. Per-image catalog
 * targets do not raise this cap; deployments keep it below the gateway's complete request-size limit.
 */
export const DEFAULT_MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024
export const DEFAULT_MAX_REQUEST_IMAGES = 50
export const DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM = 10
/** Number of equal image allocations used to derive the default hard per-image byte limit. */
export const DEFAULT_REQUEST_IMAGE_BUDGET_COUNT = 20
export const DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET = 2048 * 2048
/** Fallback hard per-image byte cap when the catalog declares none, before sharing the aggregate budget. */
export const DEFAULT_REQUEST_IMAGE_MAX_BYTES = 1024 * 1024
export const DEFAULT_CONTEXT_WINDOW = 1_000_000
export const DEFAULT_MAX_TOKENS = 128_000
export const DEFAULT_INPUT: readonly PiAiModality[] = ['text']

export type {
  PiAiCompatProfile,
  PiAiModality,
  PiAiModelOverride,
  PiAiModelProfile,
  PiAiModelSelectionMode,
  PiAiReasoningEfforts,
  PiAiThinkingFormat,
} from './catalog.js'
export type { CatalogRefreshConfig } from './catalog-cache.js'
export type { GoogleAiUltraConfig } from './google-ai-ultra.js'

export interface PiAiProviderProfile {
  apiKeyEnv?: string
  /** Explicitly opt into keyless requests for a local custom provider (e.g. Ollama) or when overriding a built-in provider's baseURL to a non-official local endpoint. */
  allowUnauthenticated?: boolean
  displayName?: string
  api?: string
  baseURL?: string
  /**
   * Controls how `models` interacts with a built-in provider's shipped catalog:
   * - `'catalog'` (legacy default): empty `models` inherits the full built-in catalog.
   * - `'curated'`: exposes strictly `models` (even when empty, exposing 0 models instead of flooding the catalog).
   */
  modelSelectionMode?: PiAiModelSelectionMode
  models?: PiAiModelProfile[]
  modelOverrides?: Record<string, PiAiModelOverride>
  compat?: PiAiCompatProfile
  defaultContextWindow?: number
  defaultMaxTokens?: number
  defaultInput?: PiAiModality[]
  headers?: Record<string, string>
  reasoning?: ModelThinkingLevel
  thinkingBudgets?: ThinkingBudgets
  cacheRetention?: CacheRetention
  transport?: Transport
  timeoutMs?: number
  websocketConnectTimeoutMs?: number
  streamIdleTimeoutMs?: number
  maxRequestImageBytes?: number
  maxRequestImages?: number
  imageOffloadCountQuantum?: number
  /** Fixed divisor of maxRequestImageBytes when allocating hard per-image budgets; independent of current image count. Default: 20. */
  requestImageBudgetCount?: number
  requestImagePixelBudget?: number
  /** Maximum width and height for each request image; omission uses the selected pi-ai model's resize limits. */
  requestImageMaxDimension?: number
  /**
   * Hard per-image encoded-byte cap overriding the selected model's base64 budget. The effective cap is the smaller
   * of this value and the route's equal share of maxRequestImageBytes. Omission uses the catalog budget converted
   * to raw bytes, or 1 MiB without catalog metadata.
   */
  requestImageMaxBytes?: number
  retryPolicy?: RetryPolicyConfig
}

export interface ResolvedPiAiProviderProfile
  extends Omit<PiAiProviderProfile, 'apiKeyEnv' | 'retryPolicy' | 'models' | 'displayName' | 'requestImageMaxBytes'> {
  provider: string
  displayName: string
  apiKeyEnv?: CredentialRef
  streamIdleTimeoutMs: number
  maxRequestImageBytes: number
  maxRequestImages: number
  imageOffloadCountQuantum: number
  /** Positive fixed divisor of the aggregate image-byte budget after defaulting. */
  requestImageBudgetCount: number
  requestImagePixelBudget: number
  /** Configured hard per-image cap in raw encoded bytes, before the request budget is shared. */
  maxImageBytes?: number
  retryPolicy: ResolvedRetryPolicy
  /** True when a built-in catalog route overrides `baseURL` to a non-official origin. */
  usesCustomNonOfficialOrigin: boolean
  /** True when this provider is user-defined outside the built-in pi-ai catalog (e.g. Ollama). */
  isCustomProvider: boolean
  piProvider?: Provider
  catalogError?: string
  modelErrors: ReadonlyMap<string, string>
  configuredMaxTokens: ReadonlyMap<string, number>
}

export interface Config {
  providers: Volatile<Record<string, PiAiProviderProfile>>
  catalogRefresh?: Volatile<CatalogRefreshConfig>
  googleAiUltra?: Volatile<GoogleAiUltraConfig>
  /** Internal override for catalog cache file path (defaults to `$DSH_HOME/storages/pi-catalog-cache.json`). */
  catalogCachePath?: string
}

export type Options = {
  providers?: Record<string, PiAiProviderProfile>
  catalogRefresh?: CatalogRefreshConfig
  googleAiUltra?: GoogleAiUltraConfig
  catalogCachePath?: string
}

const thinkingBudgets = z.object({
  minimal: z.number(),
  low: z.number(),
  medium: z.number(),
  high: z.number(),
})

const chatTemplateKwarg: z<ChatTemplateKwargValue> = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.const(null),
  z.object({
    $var: z.union(CHAT_TEMPLATE_VARS).required(),
    omitWhenOff: z.boolean(),
  }),
])

const compatProfile: z<PiAiCompatProfile> = z.object({
  supportsStore: z.boolean(),
  supportsDeveloperRole: z.boolean(),
  supportsReasoningEffort: z.boolean(),
  supportsUsageInStreaming: z.boolean(),
  supportsFinishReason: z.boolean(),
  maxTokensField: z.union(MAX_TOKENS_FIELDS),
  requiresToolResultName: z.boolean(),
  requiresAssistantAfterToolResult: z.boolean(),
  requiresNonNullAssistantContent: z.boolean(),
  requiresToolsWithToolHistory: z.boolean(),
  requiresThinkingAsText: z.boolean(),
  requiresReasoningContentOnAssistantMessages: z.boolean(),
  thinkingFormat: z.union(SUPPORTED_THINKING_FORMATS),
  chatTemplateKwargs: z.dict(chatTemplateKwarg),
  chatTemplateArgs: z.dict(chatTemplateKwarg),
  supportsThinkingTokenBudget: z.boolean(),
  thinkingTokenBudgetField: z.union(THINKING_TOKEN_BUDGET_FIELDS),
  vllmPriority: z.number().step(1),
  supportsMaxOutputTokens: z.boolean(),
  supportsStrictMode: z.boolean(),
  thinkingConfig: z.union(GOOGLE_THINKING_CONFIGS),
  requiresToolCallId: z.boolean(),
  cacheControlFormat: z.union(CACHE_CONTROL_FORMATS),
  supportsLongCacheRetention: z.boolean(),
  supportsEagerToolInputStreaming: z.boolean(),
  supportsCacheControlOnTools: z.boolean(),
  supportsTemperature: z.boolean(),
  forceAdaptiveThinking: z.boolean(),
  allowEmptySignature: z.boolean(),
  supportsStrictTools: z.boolean(),
  supportsMessageThreads: z.boolean(),
  supportsMidConvoSystemMessages: z.boolean(),
  supportsMidConvoToolChanges: z.boolean(),
  promptCacheKeyMode: z.union(PROMPT_CACHE_KEY_MODES),
})

const reasoningEfforts = z.dict(
  z.union([z.string(), z.const(null)]),
  z.union(THINKING_LEVELS),
) as unknown as z<PiAiReasoningEfforts>

const modelFields = {
  name: z.string(),
  contextWindow: z.number().step(1).min(1),
  maxTokens: z.number().step(1).min(1),
  input: z.array(z.union(MODALITIES)),
  reasoningEfforts: z.union([z.const(false), reasoningEfforts]),
  compat: compatProfile,
}

const modelProfile: z<PiAiModelProfile> = z.object({
  id: z.string().required(),
  ...modelFields,
})

const modelOverride: z<PiAiModelOverride> = z.object(modelFields)

const profile = z.object({
  apiKeyEnv: z.string().role('credential-ref'),
  allowUnauthenticated: z.boolean(),
  displayName: z.string(),
  api: z.union(supportedProtocols()),
  baseURL: z.string(),
  modelSelectionMode: z.union(['catalog', 'curated']),
  models: z.array(modelProfile),
  modelOverrides: z.dict(modelOverride),
  compat: compatProfile,
  defaultContextWindow: z.number().step(1).min(1).default(DEFAULT_CONTEXT_WINDOW),
  defaultMaxTokens: z.number().step(1).min(1).default(DEFAULT_MAX_TOKENS),
  defaultInput: z.array(z.union(MODALITIES)).default([...DEFAULT_INPUT]),
  headers: z.dict(z.string()),
  reasoning: z.union(THINKING_LEVELS),
  thinkingBudgets,
  cacheRetention: z.union(['none', 'short', 'long']),
  transport: z.union(['sse', 'websocket', 'websocket-cached', 'auto']),
  timeoutMs: z.natural(),
  websocketConnectTimeoutMs: z.natural(),
  streamIdleTimeoutMs: z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
  maxRequestImageBytes: z.number().step(1).min(1).default(DEFAULT_MAX_REQUEST_IMAGE_BYTES),
  maxRequestImages: z.number().step(1).min(1).default(DEFAULT_MAX_REQUEST_IMAGES),
  imageOffloadCountQuantum: z.number().step(1).min(1),
  requestImageBudgetCount: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_REQUEST_IMAGE_BUDGET_COUNT),
  requestImagePixelBudget: z.number().step(1).min(1).default(DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET),
  requestImageMaxDimension: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
  requestImageMaxBytes: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
  retryPolicy: RetryPolicySchema,
})

const catalogRefreshSchema: z<CatalogRefreshConfig> = z.object({
  enabled: z.boolean().default(false),
  url: z.string(),
  intervalMs: z
    .number()
    .step(1)
    .min(60_000)
    .max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_CATALOG_REFRESH_INTERVAL_MS),
  timeoutMs: z
    .number()
    .step(1)
    .min(1_000)
    .max(120_000)
    .default(DEFAULT_CATALOG_REFRESH_TIMEOUT_MS),
})

const googleAiUltraSchema: z<GoogleAiUltraConfig> = z.object({
  enabled: z.boolean().default(false),
  clientIdEnv: z.string().role('credential-ref'),
  clientSecretEnv: z.string().role('credential-ref'),
  unpaidServicesTermsAccepted: z.boolean().default(false),
})

/** Runtime schema for {@link Config}. */
export const Config: z<Options, Config> = z.object({
  providers: z.dict(profile).default({}).volatile(),
  catalogRefresh: catalogRefreshSchema
    .default({
      enabled: false,
      intervalMs: DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
      timeoutMs: DEFAULT_CATALOG_REFRESH_TIMEOUT_MS,
    })
    .volatile(),
  googleAiUltra: googleAiUltraSchema
    .default({
      enabled: false,
      unpaidServicesTermsAccepted: false,
    })
    .volatile(),
  catalogCachePath: z.string().hidden(),
}) as unknown as z<Options, Config>

/** Resolve and validate the catalog cache path strictly inside active `$DSH_HOME`. */
export function resolveConfinedCatalogCachePath(configuredPath: string | undefined): string {
  const homeRoot = dshHomePath()
  const storagesDir = dshHomePath('storages')
  const trimmed = typeof configuredPath === 'string' ? configuredPath.trim() : ''
  const rawTarget = trimmed.length === 0
    ? join(storagesDir, DEFAULT_CATALOG_CACHE_FILENAME)
    : isAbsolute(trimmed)
      ? trimmed
      : join(storagesDir, trimmed)
  return assertPathInsideDir(rawTarget, homeRoot, 'llm-pi-ai: catalogCachePath')
}

/** Validate optional top-level extension fields (`catalogRefresh`, `googleAiUltra`, `catalogCachePath`). */
export function assertValidExtensionConfig(
  config: Pick<Options, 'catalogRefresh' | 'googleAiUltra' | 'catalogCachePath'>,
): void {
  const url = config.catalogRefresh?.url?.trim()
  if (url !== undefined && url.length > 0 && !isValidHttpUrl(url)) {
    throw new Error('llm-pi-ai: catalogRefresh.url must be a valid http:// or https:// URL')
  }
  assertValidGoogleAiUltraConfig(config.googleAiUltra)
  if (config.catalogCachePath !== undefined && config.catalogCachePath.trim().length > 0) {
    resolveConfinedCatalogCachePath(config.catalogCachePath)
  }
}

/** Reserved object property and Cordis Loader expression keys forbidden in provider IDs and headers. */
export const FORBIDDEN_CONFIG_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  '__jsExpr',
])

const FORBIDDEN_CONFIG_OBJECT_KEYS_LOWER: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  '__jsexpr',
])

/** Valid slug for user-defined custom provider routes (prevents control chars, whitespace, path traversal). */
export const CUSTOM_PROVIDER_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/

const FORBIDDEN_HEADER_VALUE_RE =
  /(?:__jsExpr|__proto__|["'](?:constructor|prototype)["']|(?:\.|\[)\s*(?:constructor|prototype)\b|\b(?:constructor|prototype)\s*(?:\.|\[))/i

export function isForbiddenConfigObjectKey(key: string): boolean {
  const trimmed = key.trim()
  return (
    FORBIDDEN_CONFIG_OBJECT_KEYS.has(key)
    || FORBIDDEN_CONFIG_OBJECT_KEYS.has(trimmed)
    || FORBIDDEN_CONFIG_OBJECT_KEYS_LOWER.has(trimmed.toLowerCase())
  )
}

export function isForbiddenHeaderValue(value: unknown): boolean {
  if (typeof value !== 'string') return true
  const trimmed = value.trim()
  if (FORBIDDEN_CONFIG_OBJECT_KEYS_LOWER.has(trimmed.toLowerCase())) return true
  return FORBIDDEN_HEADER_VALUE_RE.test(trimmed)
}

function assertNoForbiddenOwnKeys(obj: object, contextLabel: string): void {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (isForbiddenConfigObjectKey(key)) {
      throw new Error(`llm-pi-ai: ${contextLabel} contains forbidden reserved key "${key}"`)
    }
  }
}

/**
 * Validate raw untrusted settings objects BEFORE Schemastery `z.dict` coercion (which can
 * silently drop `__proto__`) and BEFORE profile resolution.
 */
export function assertSafeRawProviderConfig(raw: unknown): void {
  if (raw === undefined || raw === null) return
  if (typeof raw !== 'object' || Array.isArray(raw)) return
  assertNoForbiddenOwnKeys(raw, 'config')
  if (!Object.prototype.hasOwnProperty.call(raw, 'providers')) return
  const providers = (raw as Record<string, unknown>)['providers']
  if (providers === undefined || providers === null) return
  if (Array.isArray(providers)) {
    throw new Error('llm-pi-ai: providers is now a dict keyed by provider route, not an array of profiles')
  }
  if (typeof providers !== 'object') return
  assertNoForbiddenOwnKeys(providers, 'providers')
  for (const [provider, source] of Object.entries(providers as Record<string, unknown>)) {
    if (isForbiddenConfigObjectKey(provider)) {
      throw new Error(`llm-pi-ai: provider "${provider}" is a forbidden reserved key`)
    }
    if (source === null || typeof source !== 'object' || Array.isArray(source)) continue
    assertNoForbiddenOwnKeys(source, `provider "${provider}"`)
    if (Object.prototype.hasOwnProperty.call(source, 'headers')) {
      const headers = (source as Record<string, unknown>)['headers']
      if (headers !== undefined) {
        if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) {
          throw new Error(`llm-pi-ai: provider "${provider}" headers must be a key-value map`)
        }
        assertValidHeaders(provider, headers as Readonly<Record<string, string>>)
      }
    }
  }
}

/** Reject new or changed provider profiles that cannot be served. */
export function assertServiceable(
  config: Options,
  previous?: Options,
  registry: PiCatalogRegistry = defaultCatalogRegistry(),
): void {
  assertSafeRawProviderConfig(config)
  assertValidExtensionConfig(config)
  const prevProviders = previous?.providers
  const changed = Object.fromEntries(
    Object.entries(config.providers ?? {}).filter(([provider, prof]) => {
      const prevProf =
        prevProviders && Object.prototype.hasOwnProperty.call(prevProviders, provider)
          ? prevProviders[provider]
          : undefined
      return !deepEqualJson(prof, prevProf)
    }),
  )
  resolveProfiles(changed, 'strict', registry)
}

function rejectRemovedFields(provider: string, source: PiAiProviderProfile): void {
  const legacy = source as PiAiProviderProfile & {
    provider?: unknown
    maxRetries?: unknown
    maxRetryDelayMs?: unknown
  }
  if ('provider' in legacy) {
    throw new Error(`llm-pi-ai: provider "${provider}" sets "provider", which moved to the providers dict key`)
  }
  if ('maxRetries' in legacy || 'maxRetryDelayMs' in legacy) {
    throw new Error(
      `llm-pi-ai: provider "${provider}" sets maxRetries or maxRetryDelayMs, which were removed;`
        + ' compose agent recovery with dsh-llm-retry',
    )
  }
}

function assertValidHeaders(provider: string, headers: Readonly<Record<string, string>> | undefined): void {
  if (headers === undefined) return
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new Error(`llm-pi-ai: provider "${provider}" headers must be a key-value map`)
  }
  assertNoForbiddenOwnKeys(headers, `provider "${provider}" headers`)
  for (const [name, value] of Object.entries(headers)) {
    if (isForbiddenConfigObjectKey(name)) {
      throw new Error(`llm-pi-ai: provider "${provider}" header "${name}" is a forbidden reserved key`)
    }
    if (typeof value !== 'string') {
      throw new Error(
        `llm-pi-ai: provider "${provider}" header "${name}" value must be a string`
          + ' (reserved expression objects such as "__jsExpr" are forbidden)',
      )
    }
    if (isForbiddenHeaderValue(value)) {
      throw new Error(
        `llm-pi-ai: provider "${provider}" header "${name}" value contains a forbidden reserved key or expression`,
      )
    }
    try {
      new Headers([[name, value]])
    } catch {
      throw new Error(
        `llm-pi-ai: provider "${provider}" header "${name}" is not valid for Fetch;`
          + ' use a valid HTTP field name and a single-line value representable as bytes',
      )
    }
  }
}

/** Resolve scalar defaults and materialize each route's serviceable models. */
export function resolveProfiles(
  providers: Readonly<Record<string, PiAiProviderProfile>> | undefined,
  validation: 'strict' | 'deferred' = 'strict',
  registry: PiCatalogRegistry = defaultCatalogRegistry(),
): Map<string, ResolvedPiAiProviderProfile> {
  if (Array.isArray(providers)) {
    throw new Error('llm-pi-ai: providers is now a dict keyed by provider route, not an array of profiles')
  }
  if (providers !== undefined && providers !== null && typeof providers === 'object') {
    assertNoForbiddenOwnKeys(providers, 'providers')
  }
  const entries = Object.entries(providers ?? {})
  const resolved = new Map<string, ResolvedPiAiProviderProfile>()
  for (const [provider, source] of entries) {
    if (isForbiddenConfigObjectKey(provider)) {
      throw new Error(`llm-pi-ai: provider "${provider}" is a forbidden reserved key`)
    }
    if (source === null || typeof source !== 'object' || Array.isArray(source)) {
      throw new Error(`llm-pi-ai: provider "${provider}" profile must be an object`)
    }
    assertNoForbiddenOwnKeys(source, `provider "${provider}"`)
    rejectRemovedFields(provider, source)
    if ('imageTargetBytes' in source) {
      throw new Error('llm-pi-ai: imageTargetBytes is not configurable; pi uses the effective per-image cap as the target')
    }
    if ('maxImageBytes' in source) {
      throw new Error(`llm-pi-ai: provider "${provider}" must use requestImageMaxBytes to set the per-image cap; maxImageBytes is internal`)
    }
    if (provider.length === 0) throw new Error('llm-pi-ai: provider names must be non-empty')
    const isBuiltInCatalog = catalogProvider(provider, registry) !== undefined
    if (!isBuiltInCatalog && !CUSTOM_PROVIDER_ID_PATTERN.test(provider)) {
      throw new Error(
        `llm-pi-ai: custom provider "${provider}" must match ${CUSTOM_PROVIDER_ID_PATTERN.source}`,
      )
    }
    if (source.baseURL !== undefined && source.baseURL.length === 0) {
      throw new Error(`llm-pi-ai: provider "${provider}" has an empty baseURL`)
    }
    if (source.displayName !== undefined && source.displayName.length === 0) {
      throw new Error(`llm-pi-ai: provider "${provider}" has an empty displayName`)
    }
    assertValidHeaders(provider, source.headers)
    const streamIdleTimeoutMs = source.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
    if (!Number.isFinite(streamIdleTimeoutMs) || streamIdleTimeoutMs <= 0 || streamIdleTimeoutMs > MAX_TIMER_DELAY_MS) {
      throw new Error(
        `llm-pi-ai: provider "${provider}" streamIdleTimeoutMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`,
      )
    }
    const maxRequestImageBytes = source.maxRequestImageBytes ?? DEFAULT_MAX_REQUEST_IMAGE_BYTES
    if (!Number.isSafeInteger(maxRequestImageBytes) || maxRequestImageBytes <= 0) {
      throw new Error(`llm-pi-ai: provider "${provider}" maxRequestImageBytes must be a positive integer`)
    }
    const requestImageBudgetCount = source.requestImageBudgetCount ?? DEFAULT_REQUEST_IMAGE_BUDGET_COUNT
    if (!Number.isSafeInteger(requestImageBudgetCount) || requestImageBudgetCount <= 0) {
      throw new Error(`llm-pi-ai: provider "${provider}" requestImageBudgetCount must be a positive safe integer`)
    }
    if (requestImageBudgetCount > Math.floor(maxRequestImageBytes / 4)) {
      throw new Error(`llm-pi-ai: provider "${provider}" maxRequestImageBytes must allow four base64 bytes per requestImageBudgetCount`)
    }
    const maxRequestImages = source.maxRequestImages ?? DEFAULT_MAX_REQUEST_IMAGES
    if (!Number.isSafeInteger(maxRequestImages) || maxRequestImages <= 0) {
      throw new Error(`llm-pi-ai: provider "${provider}" maxRequestImages must be a positive safe integer`)
    }
    const imageOffloadCountQuantum =
      source.imageOffloadCountQuantum ?? Math.min(DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM, maxRequestImages)
    if (
      !Number.isSafeInteger(imageOffloadCountQuantum)
      || imageOffloadCountQuantum <= 0
      || imageOffloadCountQuantum > maxRequestImages
    ) {
      throw new Error(
        `llm-pi-ai: provider "${provider}" imageOffloadCountQuantum must be a positive safe integer no greater than maxRequestImages`,
      )
    }
    const requestImagePixelBudget = source.requestImagePixelBudget ?? DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET
    if (!Number.isSafeInteger(requestImagePixelBudget) || requestImagePixelBudget <= 0) {
      throw new Error(`llm-pi-ai: provider "${provider}" requestImagePixelBudget must be a positive safe integer`)
    }
    for (const field of ['requestImageMaxDimension', 'requestImageMaxBytes'] as const) {
      const value = source[field]
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
        throw new Error(`llm-pi-ai: provider "${provider}" ${field} must be a positive safe integer`)
      }
    }
    const defaultInput = [...(source.defaultInput ?? DEFAULT_INPUT)]
    if (defaultInput.length === 0) {
      throw new Error(`llm-pi-ai: provider "${provider}" defaultInput must name at least one modality`)
    }
    const displayName = source.displayName ?? provider
    let catalog: RouteCatalog | undefined
    let piProvider: Provider | undefined
    let catalogError: string | undefined
    try {
      catalog = resolveRouteModels(
        {
          provider,
          ...(source.api === undefined ? {} : { api: source.api }),
          ...(source.baseURL === undefined ? {} : { baseURL: source.baseURL }),
          ...(source.modelSelectionMode === undefined
            ? {}
            : { modelSelectionMode: source.modelSelectionMode }),
          ...(source.models === undefined ? {} : { models: source.models }),
          ...(source.modelOverrides === undefined ? {} : { modelOverrides: source.modelOverrides }),
          ...(source.compat === undefined ? {} : { compat: source.compat }),
          defaultInput,
          defaultContextWindow: source.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW,
          defaultMaxTokens: source.defaultMaxTokens ?? DEFAULT_MAX_TOKENS,
        },
        validation,
        registry,
      )
      catalogError = catalog.modelErrors.values().next().value
      piProvider = buildProvider(
        {
          provider,
          displayName,
          ...(source.api === undefined ? {} : { api: source.api }),
          ...(source.baseURL === undefined ? {} : { baseURL: source.baseURL }),
          models: catalog.models,
          namesCredential: source.apiKeyEnv !== undefined,
        },
        registry,
      )
    } catch (error) {
      if (validation === 'strict' || !(error instanceof PiAiCatalogError)) throw error
      catalogError ??= error.message
    }
    const usesCustomNonOfficialOrigin = isBuiltInCatalog
      && source.baseURL !== undefined
      && !isOfficialCatalogOrigin(provider, source.baseURL, registry)
    const { apiKeyEnv, retryPolicy, models: _models, displayName: _displayName, requestImageMaxBytes, ...rest } = source
    resolved.set(provider, {
      ...rest,
      ...(requestImageMaxBytes === undefined ? {} : { maxImageBytes: requestImageMaxBytes }),
      provider,
      displayName,
      ...(apiKeyEnv === undefined ? {} : { apiKeyEnv: credentialRef(apiKeyEnv) }),
      streamIdleTimeoutMs,
      maxRequestImageBytes,
      maxRequestImages,
      imageOffloadCountQuantum,
      requestImagePixelBudget,
      requestImageBudgetCount,
      retryPolicy: resolveRetryPolicy(retryPolicy, `llm-pi-ai: provider "${provider}" retryPolicy`),
      usesCustomNonOfficialOrigin,
      isCustomProvider: !isBuiltInCatalog,
      ...(rest.headers === undefined ? {} : { headers: { ...rest.headers } }),
      ...(rest.thinkingBudgets === undefined ? {} : { thinkingBudgets: { ...rest.thinkingBudgets } }),
      configuredMaxTokens: catalog?.configuredMaxTokens ?? new Map(),
      modelErrors: catalog?.modelErrors ?? new Map(),
      ...(piProvider === undefined ? {} : { piProvider }),
      ...(catalogError === undefined ? {} : { catalogError }),
    })
  }
  return resolved
}
