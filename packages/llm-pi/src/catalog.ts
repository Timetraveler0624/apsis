/**
 * Materialization of one provider route's model catalog, with support for
 * per-instance validated catalog overlays (`pi-catalog-cache.json`) and
 * opt-in dynamic providers (`google-ai-ultra`).
 *
 * Upgraded for `@earendil-works/pi-ai@^1.12.0` drift gates.
 */

import { builtinProviders, getAllBuiltinModels, getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import type { BuiltinProvider } from '@earendil-works/pi-ai/providers/all'
import type {
  AnthropicMessagesCompat,
  Api,
  BedrockCompat,
  ChatTemplateKwargValue,
  GoogleCompat,
  KnownApi,
  MistralConversationsCompat,
  Model,
  ModelCost,
  ModelThinkingLevel,
  OpenAICompletionsCompat,
  OpenAIResponsesCompat,
  Provider,
  ThinkingLevelMap,
} from '@earendil-works/pi-ai'

/**
 * Pricing placeholder for a model neither the bundled catalog nor the overlay describes.
 */
const NO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

/** One request modality a pi-ai model may accept. */
export type PiAiModality = Model<Api>['input'][number]

/** Drift gate over every pi-ai request modality. */
const MODALITY_GATE: Record<PiAiModality, true> = {
  text: true,
  image: true,
}

/** Every request modality a profile may declare. */
export const MODALITIES = Object.keys(MODALITY_GATE) as readonly PiAiModality[]

/** Drift gate over every pi-ai chat wire protocol (`KnownApi`). */
const KNOWN_API_GATE: Record<KnownApi, true> = {
  'openai-completions': true,
  'mistral-conversations': true,
  'openai-responses': true,
  'azure-openai-responses': true,
  'openai-codex-responses': true,
  'anthropic-messages': true,
  'bedrock-converse-stream': true,
  'google-generative-ai': true,
  'google-vertex': true,
  'google-interactions': true,
  'pi-messages': true,
}

/** Every wire protocol compiled into the installed `@earendil-works/pi-ai` package. */
export const KNOWN_CHAT_APIS: ReadonlySet<string> = new Set(Object.keys(KNOWN_API_GATE))

/** Type guard verifying an API string is a known chat protocol supported by installed `pi-ai`. */
export function isKnownChatApi(api: string): api is KnownApi {
  return KNOWN_CHAT_APIS.has(api)
}

function declaredInput(configured: readonly PiAiModality[] | undefined): Model<Api>['input'] | undefined {
  return configured === undefined || configured.length === 0 ? undefined : [...configured]
}

/** Drift gate over every pi-ai thinking level, in escalation order. */
const THINKING_LEVEL_GATE: Record<ModelThinkingLevel, true> = {
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
}

/** Every pi-ai thinking level a profile may declare, in escalation order. */
export const THINKING_LEVELS = Object.keys(THINKING_LEVEL_GATE) as readonly ModelThinkingLevel[]

/** One reasoning-dispatch wire format a profile may name. */
export type PiAiThinkingFormat = NonNullable<OpenAICompletionsCompat['thinkingFormat']>

/** Drift gate over every `OpenAICompletionsCompat['thinkingFormat']`. */
const THINKING_FORMAT_GATE: Record<PiAiThinkingFormat, true> = {
  openai: true,
  deepseek: true,
  openrouter: true,
  together: true,
  baseten: true,
  zai: true,
  qwen: true,
  'chat-template': true,
  'qwen-chat-template': true,
  'string-thinking': true,
  'ant-ling': true,
}

/** Reasoning-dispatch wire formats a profile may name, most-reached first. */
export const SUPPORTED_THINKING_FORMATS = Object.keys(THINKING_FORMAT_GATE) as readonly PiAiThinkingFormat[]

/** The output-cap field spellings pi-ai accepts. */
export type PiAiMaxTokensField = NonNullable<OpenAICompletionsCompat['maxTokensField']>

const MAX_TOKENS_FIELD_GATE: Record<PiAiMaxTokensField, true> = {
  max_completion_tokens: true,
  max_tokens: true,
}

export const MAX_TOKENS_FIELDS = Object.keys(MAX_TOKENS_FIELD_GATE) as readonly PiAiMaxTokensField[]

/** The reasoning-budget field spellings pi-ai accepts. */
export type PiAiThinkingTokenBudgetField = NonNullable<OpenAICompletionsCompat['thinkingTokenBudgetField']>

const THINKING_TOKEN_BUDGET_FIELD_GATE: Record<PiAiThinkingTokenBudgetField, true> = {
  thinking_token_budget: true,
  thinking_budget: true,
  thinking_budget_tokens: true,
}

export const THINKING_TOKEN_BUDGET_FIELDS = Object.keys(
  THINKING_TOKEN_BUDGET_FIELD_GATE,
) as readonly PiAiThinkingTokenBudgetField[]

/** The prompt-cache marker conventions pi-ai accepts. */
export type PiAiCacheControlFormat = NonNullable<OpenAICompletionsCompat['cacheControlFormat']>

const CACHE_CONTROL_FORMAT_GATE: Record<PiAiCacheControlFormat, true> = {
  anthropic: true,
}

export const CACHE_CONTROL_FORMATS = Object.keys(CACHE_CONTROL_FORMAT_GATE) as readonly PiAiCacheControlFormat[]

/** The conditions under which pi-ai sends `prompt_cache_key`. */
export type PiAiPromptCacheKeyMode = NonNullable<OpenAICompletionsCompat['promptCacheKeyMode']>

/** Drift gate over {@link PiAiPromptCacheKeyMode}; a new upstream mode fails compilation until named. */
const PROMPT_CACHE_KEY_MODE_GATE: Record<PiAiPromptCacheKeyMode, true> = {
  auto: true,
  enabled: true,
  disabled: true,
}

/** The `prompt_cache_key` modes a profile may name. */
export const PROMPT_CACHE_KEY_MODES = Object.keys(PROMPT_CACHE_KEY_MODE_GATE) as readonly PiAiPromptCacheKeyMode[]

/** The Google thinking wire formats a profile may name (`@earendil-works/pi-ai@^1.12.0`). */
export type PiAiGoogleThinkingConfig = NonNullable<GoogleCompat['thinkingConfig']>

/** Drift gate over {@link PiAiGoogleThinkingConfig}; a new upstream format fails compilation until named. */
const GOOGLE_THINKING_CONFIG_GATE: Record<PiAiGoogleThinkingConfig, true> = {
  budget: true,
  level: true,
}

/** The Google thinking config formats a profile may name. */
export const GOOGLE_THINKING_CONFIGS = Object.keys(GOOGLE_THINKING_CONFIG_GATE) as readonly PiAiGoogleThinkingConfig[]

/** The request-state placeholders a `chat_template_kwargs` value may name. */
export type PiAiChatTemplateVar = Extract<ChatTemplateKwargValue, { $var: string }>['$var']

const CHAT_TEMPLATE_VAR_GATE: Record<PiAiChatTemplateVar, true> = {
  'thinking.enabled': true,
  'thinking.effort': true,
  'thinking.budget': true,
}

export const CHAT_TEMPLATE_VARS = Object.keys(CHAT_TEMPLATE_VAR_GATE) as readonly PiAiChatTemplateVar[]

/** Whether this adapter serves one installed catalog provider (chat models or empty-catalog dynamic provider). */
function servesChat(provider: Provider): boolean {
  const id = provider.id as BuiltinProvider
  return getBuiltinModels(id).length > 0 || getAllBuiltinModels(id).length === 0
}

/** Extract normalized HTTP(S) origin when URL is fixed (non-templated and credential-free). */
export function extractHttpOrigin(rawUrl: string | undefined): string | undefined {
  if (typeof rawUrl !== 'string') return undefined
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    if (parsed.username.length > 0 || parsed.password.length > 0) return undefined
    if (parsed.hostname.includes('{') || parsed.hostname.includes('}')) return undefined
    return parsed.origin
  } catch {
    return undefined
  }
}

/**
 * Per-instance catalog registry combining:
 * 1. Installed `pi-ai` built-in providers & static chat models
 * 2. Optional opt-in dynamic providers (e.g. `google-ai-ultra`)
 * 3. Validated remote catalog overlay (`pi-catalog-cache.json`)
 */
export class PiCatalogRegistry {
  private readonly builtins: ReadonlyMap<string, Provider>
  private readonly extraProviders = new Map<string, Provider>()
  private readonly baselineApis = new Map<string, ReadonlySet<string>>()
  private readonly baselineOrigins = new Map<string, ReadonlySet<string>>()
  private readonly baselineBaseUrls = new Map<string, ReadonlySet<string>>()
  private overlay: ReadonlyMap<string, ReadonlyMap<string, Model<Api>>> = new Map()
  private _generation = 0

  constructor(providers: readonly Provider[] = builtinProviders().filter(servesChat)) {
    const map = new Map<string, Provider>()
    for (const provider of providers) {
      map.set(provider.id, provider)
      this.recordBaselineTrust(provider.id, provider.baseUrl, provider.getModels())
    }
    // Pre-record known static baseline APIs & trusted origins for opt-in `google-ai-ultra`
    // so cache validation accepts its models even before the user toggles the seam on.
    const ultraModels = getBuiltinModels('google-ai-ultra' as BuiltinProvider) as Model<Api>[]
    if (ultraModels.length > 0) {
      this.recordBaselineTrust('google-ai-ultra', undefined, ultraModels)
    }
    this.builtins = map
  }

  private recordBaselineTrust(
    providerId: string,
    providerBaseUrl: string | undefined,
    models: readonly Model<Api>[],
  ): void {
    const apis = new Set<string>(this.baselineApis.get(providerId) ?? [])
    const origins = new Set<string>(this.baselineOrigins.get(providerId) ?? [])
    const urls = new Set<string>(this.baselineBaseUrls.get(providerId) ?? [])
    if (typeof providerBaseUrl === 'string' && providerBaseUrl.trim().length > 0) {
      urls.add(providerBaseUrl.trim())
      const origin = extractHttpOrigin(providerBaseUrl)
      if (origin !== undefined) origins.add(origin)
    }
    for (const model of models) {
      apis.add(model.api)
      if (typeof model.baseUrl === 'string' && model.baseUrl.trim().length > 0) {
        urls.add(model.baseUrl.trim())
        const origin = extractHttpOrigin(model.baseUrl)
        if (origin !== undefined) origins.add(origin)
      }
    }
    this.baselineApis.set(providerId, apis)
    this.baselineOrigins.set(providerId, origins)
    this.baselineBaseUrls.set(providerId, urls)
  }

  /** Monotonic revision bumped whenever overlay models or extra providers change. */
  get generation(): number {
    return this._generation
  }

  /** Register or replace an opt-in dynamic provider (such as `google-ai-ultra`). */
  setExtraProvider(provider: Provider): void {
    this.extraProviders.set(provider.id, provider)
    this.recordBaselineTrust(provider.id, provider.baseUrl, provider.getModels())
    this._generation += 1
  }

  /** Remove an opt-in dynamic provider; returns true if one was present. */
  removeExtraProvider(providerId: string): boolean {
    if (!this.extraProviders.delete(providerId)) return false
    this._generation += 1
    return true
  }

  /** Replace the validated remote catalog overlay atomically. */
  setOverlay(next: ReadonlyMap<string, ReadonlyMap<string, Model<Api>>>): void {
    this.overlay = next
    this._generation += 1
  }

  /** Read the current validated overlay map. */
  getOverlay(): ReadonlyMap<string, ReadonlyMap<string, Model<Api>>> {
    return this.overlay
  }

  /** Return the provider instance for a catalog route, if available. */
  provider(providerId: string): Provider | undefined {
    return this.extraProviders.get(providerId) ?? this.builtins.get(providerId)
  }

  /** Return all currently active catalog provider ids in catalog order. */
  providerIds(): readonly string[] {
    const ids = [...this.builtins.keys()]
    for (const id of this.extraProviders.keys()) {
      if (!this.builtins.has(id)) ids.push(id)
    }
    return ids
  }

  /**
   * Chat wire protocols that a catalog provider's runtime implementation actually handles.
   * Used by `catalog-cache.ts` as the per-provider supported-protocol gate.
   */
  supportedApisForProvider(providerId: string): ReadonlySet<string> | undefined {
    return this.baselineApis.get(providerId)
  }

  /** Trusted HTTP(S) origins compiled into the bundled provider baseline. */
  trustedOriginsForProvider(providerId: string): ReadonlySet<string> {
    return this.baselineOrigins.get(providerId) ?? new Set<string>()
  }

  /**
   * Verify whether `candidateBaseUrl` stays within the trusted baseline origin(s)
   * (or exact bundled URL template for providers without a fixed host) for `providerId`.
   */
  isTrustedBaseUrlForProvider(providerId: string, candidateBaseUrl: string): boolean {
    const trimmed = candidateBaseUrl.trim()
    if (trimmed.length === 0) return false
    const trustedOrigins = this.baselineOrigins.get(providerId)
    if (trustedOrigins !== undefined && trustedOrigins.size > 0) {
      const origin = extractHttpOrigin(trimmed)
      return origin !== undefined && trustedOrigins.has(origin)
    }
    const trustedUrls = this.baselineBaseUrls.get(providerId)
    return trustedUrls !== undefined && trustedUrls.has(trimmed)
  }

  /**
   * Return the merged chat models for a catalog provider (bundled baseline + validated overlay).
   * Overlay entries update matching model ids and append newly released models without dropping
   * bundled entries, while strictly preserving bundled endpoints' trust boundary and never
   * allowing overlay entries to inject custom HTTP headers.
   */
  models(providerId: string): Map<string, Model<Api>> {
    const prov = this.provider(providerId)
    if (prov === undefined) return new Map()
    const baseModels = this.extraProviders.has(providerId)
      ? (prov.getModels() as readonly Model<Api>[])
      : (getBuiltinModels(providerId as BuiltinProvider) as Model<Api>[])
    const merged = new Map<string, Model<Api>>(baseModels.map(model => [model.id, model]))
    const overlayModels = this.overlay.get(providerId)
    if (overlayModels !== undefined) {
      for (const [id, model] of overlayModels) {
        if (!this.isTrustedBaseUrlForProvider(providerId, model.baseUrl)) continue
        const existing = merged.get(id)
        const { headers: _ignoredOverlayHeaders, ...safeOverlayModel } = model
        merged.set(id, {
          ...safeOverlayModel,
          ...(existing?.headers === undefined ? {} : { headers: existing.headers }),
        })
      }
    }
    return merged
  }
}

let defaultRegistry: PiCatalogRegistry | undefined

/** Shared read-only baseline registry for standalone callers without a plugin-scoped instance. */
export function defaultCatalogRegistry(): PiCatalogRegistry {
  defaultRegistry ??= new PiCatalogRegistry()
  return defaultRegistry
}

/** The installed catalog provider for one route, when pi-ai ships one this adapter serves. */
export function catalogProvider(
  provider: string,
  registry: PiCatalogRegistry = defaultCatalogRegistry(),
): Provider | undefined {
  return registry.provider(provider)
}

/** Every provider route the catalog registry serves, in catalog order. */
export function catalogProviderIds(
  registry: PiCatalogRegistry = defaultCatalogRegistry(),
): readonly string[] {
  return registry.providerIds()
}

/** The merged catalog models for one route, indexed by model id. */
export function catalogModels(
  provider: string,
  registry: PiCatalogRegistry = defaultCatalogRegistry(),
): Map<string, Model<Api>> {
  return registry.models(provider)
}

/**
 * Whether `customBaseURL` points to an official baseline origin for built-in catalog `provider`.
 * Always `true` when `customBaseURL` is omitted (the route uses bundled catalog endpoints).
 */
export function isOfficialCatalogOrigin(
  provider: string,
  customBaseURL: string | undefined,
  registry: PiCatalogRegistry = defaultCatalogRegistry(),
): boolean {
  if (customBaseURL === undefined) return true
  if (registry.provider(provider) === undefined) return true
  return registry.isTrustedBaseUrlForProvider(provider, customBaseURL)
}

/** Selectable reasoning efforts for one model. */
export type PiAiReasoningEfforts = Partial<Record<ModelThinkingLevel, string | null>>

type CompatDisposition = 'offer' | 'withhold'

/** Drift gate over every `OpenAICompletionsCompat` field (`@earendil-works/pi-ai@^1.10.0`). */
const COMPLETIONS_COMPAT_GATE = {
  supportsStore: 'offer',
  supportsDeveloperRole: 'offer',
  supportsReasoningEffort: 'offer',
  supportsUsageInStreaming: 'offer',
  supportsFinishReason: 'offer',
  maxTokensField: 'offer',
  requiresToolResultName: 'offer',
  requiresAssistantAfterToolResult: 'offer',
  requiresNonNullAssistantContent: 'offer',
  requiresToolsWithToolHistory: 'offer',
  requiresThinkingAsText: 'offer',
  requiresReasoningContentOnAssistantMessages: 'offer',
  thinkingFormat: 'offer',
  chatTemplateKwargs: 'offer',
  chatTemplateArgs: 'offer',
  supportsThinkingTokenBudget: 'offer',
  thinkingTokenBudgetField: 'offer',
  vllmPriority: 'offer',
  supportsStrictMode: 'offer',
  cacheControlFormat: 'offer',
  supportsLongCacheRetention: 'offer',
  openRouterRouting: 'withhold',
  vercelGatewayRouting: 'withhold',
  zaiToolStream: 'withhold',
  supportsOpenAIGrammarTools: 'withhold',
  sendSessionAffinityHeaders: 'withhold',
  supportsMidConvoSystemMessages: 'withhold',
  supportsMidConvoToolAdditions: 'withhold',
  sessionAffinityFormat: 'withhold',
  promptCacheKeyMode: 'offer',
} as const satisfies Record<keyof OpenAICompletionsCompat, CompatDisposition>

/** Drift gate over every `OpenAIResponsesCompat` field (`@earendil-works/pi-ai@^1.10.0`). */
const RESPONSES_COMPAT_GATE = {
  supportsDeveloperRole: 'offer',
  supportsMaxOutputTokens: 'offer',
  supportsStrictMode: 'offer',
  supportsLongCacheRetention: 'offer',
  sessionAffinityFormat: 'withhold',
  promptCacheKeyMode: 'offer',
  supportsOpenAIGrammarTools: 'withhold',
  supportsAdditionalTools: 'withhold',
  supportsToolSearch: 'withhold',
  supportsExplicitPromptCacheMode: 'withhold',
  supportsMidConvoSystemMessages: 'withhold',
  supportsMidConvoEffort: 'withhold',
} as const satisfies Record<keyof OpenAIResponsesCompat, CompatDisposition>

/** Drift gate over every `AnthropicMessagesCompat` field (`@earendil-works/pi-ai@^1.10.0`). */
const ANTHROPIC_COMPAT_GATE = {
  supportsEagerToolInputStreaming: 'offer',
  supportsLongCacheRetention: 'offer',
  supportsCacheControlOnTools: 'offer',
  supportsTemperature: 'offer',
  forceAdaptiveThinking: 'offer',
  allowEmptySignature: 'offer',
  supportsStrictTools: 'offer',
  supportsMessageThreads: 'offer',
  supportsMidConvoSystemMessages: 'offer',
  supportsMidConvoToolChanges: 'offer',
  sendSessionAffinityHeaders: 'withhold',
  sessionAffinityFormat: 'withhold',
  supportsMidConvoEffort: 'withhold',
  allowedFallbackModels: 'withhold',
} as const satisfies Record<keyof AnthropicMessagesCompat, CompatDisposition>

/** Drift gate over every `BedrockCompat` field (`@earendil-works/pi-ai@^1.10.0`). */
const BEDROCK_COMPAT_GATE = {
  supportsStrictMode: 'offer',
  supportsReasoningReplay: 'withhold',
} as const satisfies Record<keyof BedrockCompat, CompatDisposition>

/** Drift gate over every `MistralConversationsCompat` field (`@earendil-works/pi-ai@^1.10.0`). */
const MISTRAL_COMPAT_GATE = {
  supportsMidConvoSystemMessages: 'withhold',
  supportsStrictMode: 'offer',
} as const satisfies Record<keyof MistralConversationsCompat, CompatDisposition>

/** Drift gate over every `GoogleCompat` field (`@earendil-works/pi-ai@^1.12.0`). */
const GOOGLE_COMPAT_GATE = {
  supportsStrictMode: 'offer',
  thinkingConfig: 'offer',
  requiresToolCallId: 'offer',
} as const satisfies Record<keyof GoogleCompat, CompatDisposition>

/** Every wire protocol pi-ai gives a compat type. */
type ApiWithCompat = { [K in KnownApi]: NonNullable<Model<K>['compat']> extends never ? never : K }[KnownApi]

/** The compat gate of every wire protocol a profile may configure. */
const COMPAT_GATES: Readonly<Record<ApiWithCompat, Readonly<Record<string, CompatDisposition>>>> = {
  'mistral-conversations': MISTRAL_COMPAT_GATE,
  'openai-completions': COMPLETIONS_COMPAT_GATE,
  'openai-responses': RESPONSES_COMPAT_GATE,
  'azure-openai-responses': RESPONSES_COMPAT_GATE,
  'openai-codex-responses': RESPONSES_COMPAT_GATE,
  'anthropic-messages': ANTHROPIC_COMPAT_GATE,
  'bedrock-converse-stream': BEDROCK_COMPAT_GATE,
  'google-generative-ai': GOOGLE_COMPAT_GATE,
  'google-vertex': GOOGLE_COMPAT_GATE,
}

/** Return the set of all recognized compat keys (offered + withheld) for one protocol. */
export function knownCompatFieldsForApi(api: string): ReadonlySet<string> | undefined {
  const gate = compatGate(api)
  return gate === undefined ? undefined : new Set(Object.keys(gate))
}

function compatGate(api: string): Readonly<Record<string, CompatDisposition>> | undefined {
  return (COMPAT_GATES as Readonly<Record<string, Readonly<Record<string, CompatDisposition>>>>)[api]
}

type OfferedIn<G> = { [K in keyof G]: G[K] extends 'offer' ? K : never }[keyof G]

type OfferedCompatField =
  | OfferedIn<typeof COMPLETIONS_COMPAT_GATE>
  | OfferedIn<typeof RESPONSES_COMPAT_GATE>
  | OfferedIn<typeof ANTHROPIC_COMPAT_GATE>
  | OfferedIn<typeof BEDROCK_COMPAT_GATE>
  | OfferedIn<typeof MISTRAL_COMPAT_GATE>
  | OfferedIn<typeof GOOGLE_COMPAT_GATE>

/** pi-ai wire-compatibility switches configurable on routes or individual models. */
export interface PiAiCompatProfile {
  /** Whether the endpoint accepts `store`; `openai-completions`. */
  supportsStore?: boolean
  /** Whether the endpoint accepts the `developer` role for the system prompt; `openai-completions` and the three Responses protocols. */
  supportsDeveloperRole?: boolean
  /** Whether the endpoint accepts `reasoning_effort`; `openai-completions`. */
  supportsReasoningEffort?: boolean
  /** Whether the endpoint accepts `stream_options: {include_usage: true}`; `openai-completions`. */
  supportsUsageInStreaming?: boolean
  /** Whether streams include `finish_reason`; `openai-completions`. */
  supportsFinishReason?: boolean
  /** Which output-cap field the endpoint reads; `openai-completions`. */
  maxTokensField?: NonNullable<OpenAICompletionsCompat['maxTokensField']>
  /** Whether tool results must carry `name`; `openai-completions`. */
  requiresToolResultName?: boolean
  /** Whether a user message after tool results needs an assistant message between; `openai-completions`. */
  requiresAssistantAfterToolResult?: boolean
  /** Whether replayed assistant messages with tool calls must send `content: ""` instead of `null`; `openai-completions`. */
  requiresNonNullAssistantContent?: boolean
  /** Whether history containing tool calls/results must still carry a `tools` parameter; `openai-completions`. */
  requiresToolsWithToolHistory?: boolean
  /** Whether thinking blocks must travel as text; `openai-completions`. */
  requiresThinkingAsText?: boolean
  /** Whether replayed assistant messages need an empty `reasoning_content` while reasoning is on; `openai-completions`. */
  requiresReasoningContentOnAssistantMessages?: boolean
  /** Reasoning parameter format the endpoint expects; `openai-completions`. */
  thinkingFormat?: PiAiThinkingFormat
  /** Kwargs sent as `chat_template_kwargs` under `chat-template` formats; `openai-completions`. */
  chatTemplateKwargs?: NonNullable<OpenAICompletionsCompat['chatTemplateKwargs']>
  /** Arguments sent as `chat_template_args` under `baseten`; `openai-completions`. */
  chatTemplateArgs?: NonNullable<OpenAICompletionsCompat['chatTemplateArgs']>
  /** Alias for `thinkingTokenBudgetField: "thinking_token_budget"`; `openai-completions`. */
  supportsThinkingTokenBudget?: boolean
  /** Request field carrying the reasoning budget from `thinkingBudgets`; `openai-completions`. */
  thinkingTokenBudgetField?: PiAiThinkingTokenBudgetField
  /** vLLM scheduler `priority`; `openai-completions`. */
  vllmPriority?: number
  /** Whether `openai-responses` accepts `max_output_tokens`. */
  supportsMaxOutputTokens?: boolean
  /** Whether the endpoint accepts `strict` in tool definitions; completions, Responses, Bedrock, Mistral, Google. */
  supportsStrictMode?: boolean
  /** Google thinking wire format (`budget` token budget vs `level` enum); `google-generative-ai` and `google-vertex`. */
  thinkingConfig?: PiAiGoogleThinkingConfig
  /** Whether function calls and responses must carry explicit tool call IDs; `google-generative-ai` and `google-vertex`. */
  requiresToolCallId?: boolean
  /** Prompt-cache marker convention; `openai-completions`. */
  cacheControlFormat?: NonNullable<OpenAICompletionsCompat['cacheControlFormat']>
  /**
   * When the request carries `prompt_cache_key`: `enabled` sends it whenever caching is active, `disabled` never
   * sends it, and `auto` keeps the protocol's default (on `openai-completions` only `api.openai.com` or long cache
   * retention). `openai-completions`, `openai-responses`, `azure-openai-responses`; Codex always sends the key.
   */
  promptCacheKeyMode?: PiAiPromptCacheKeyMode
  /** Whether the endpoint accepts long prompt-cache retention; completions, Responses, Anthropic. */
  supportsLongCacheRetention?: boolean
  /** Whether the endpoint accepts per-tool `eager_input_streaming`; `anthropic-messages`. */
  supportsEagerToolInputStreaming?: boolean
  /** Whether the endpoint accepts `cache_control` on tool definitions; `anthropic-messages`. */
  supportsCacheControlOnTools?: boolean
  /** Whether the endpoint accepts the `temperature` request field; `anthropic-messages`. */
  supportsTemperature?: boolean
  /** Whether to force adaptive thinking regardless of model id; `anthropic-messages`. */
  forceAdaptiveThinking?: boolean
  /** Whether to replay an empty thinking signature instead of converting thinking to text; `anthropic-messages`. */
  allowEmptySignature?: boolean
  /** Whether the endpoint accepts Anthropic strict tool schemas; `anthropic-messages`. */
  supportsStrictTools?: boolean
  /**
   * Whether the endpoint continues Anthropic message threads (a request carrying a Session id sends only the
   * messages after the previous reply). Unset, pi-ai uses threads only for `api.anthropic.com`; `anthropic-messages`.
   */
  supportsMessageThreads?: boolean
  /**
   * Whether the endpoint reads a `system` message placed after the first user message. `true` sends later system
   * prompts as `system` messages in history order; `false` wraps each in a `<system-reminder>` user message. Unset
   * keeps the installed catalog entry's value (`false` for unlisted models). `anthropic-messages`.
   */
  supportsMidConvoSystemMessages?: boolean
  /**
   * Whether the endpoint accepts `tool_addition` / `tool_removal` blocks (requires the `inline-tools-2026-09-15`
   * beta and `supportsMidConvoSystemMessages: true`). `false` resends the current tools on every request. Unset
   * keeps the installed catalog entry's value (`false` for unlisted models). `anthropic-messages`.
   */
  supportsMidConvoToolChanges?: boolean
}

type AssertNever<T extends never> = T
export type EveryProfileFieldIsOffered = AssertNever<Exclude<keyof PiAiCompatProfile, OfferedCompatField>>
export type EveryOfferedFieldIsDocumented = AssertNever<Exclude<OfferedCompatField, keyof PiAiCompatProfile>>

type AssertTrue<T extends true> = T
type UpstreamCompat = OpenAICompletionsCompat
  & OpenAIResponsesCompat
  & AnthropicMessagesCompat
  & BedrockCompat
  & MistralConversationsCompat
  & GoogleCompat

export type EveryProfileFieldMatchesUpstream = AssertTrue<
  PiAiCompatProfile extends Partial<Pick<UpstreamCompat, OfferedCompatField>>
    ? Partial<Pick<UpstreamCompat, OfferedCompatField>> extends PiAiCompatProfile ? true : false
    : false
>

function configuredCompatEntries(compat: PiAiCompatProfile | undefined): readonly (readonly [string, unknown])[] {
  return Object.entries(compat ?? {}).flatMap(([field, value]) => {
    const empty = typeof value === 'object' && value !== null && !Array.isArray(value)
      && Object.keys(value as object).length === 0
    return empty ? [] : [[field, value] as const]
  })
}

function compatProtocols(field: string): readonly string[] {
  return Object.entries(COMPAT_GATES).flatMap(([api, gate]) => (gate[field] === 'offer' ? [api] : []))
}

function offeredCompatFields(api: string): readonly string[] {
  return Object.entries(compatGate(api) ?? {}).flatMap(([field, disposition]) => (disposition === 'offer' ? [field] : []))
}

function allOfferedCompatFields(): readonly string[] {
  const fields = new Set<string>()
  for (const api of Object.keys(COMPAT_GATES)) {
    for (const field of offeredCompatFields(api)) fields.add(field)
  }
  return [...fields]
}

function assertOfferedCompatFields(
  provider: string,
  site: string,
  compat: PiAiCompatProfile | undefined,
): void {
  for (const [field, value] of Object.entries(compat ?? {})) {
    if (compatProtocols(field).length === 0) {
      const declared = Object.values(COMPAT_GATES).some(gate => gate[field] !== undefined)
      if (declared) {
        invalid(
          provider,
          `${site} sets compat "${field}", which is not configurable here: pi-ai's installed`
            + ' catalog sets it for the vendors that need it, so name that provider as the route instead',
        )
      }
      invalid(
        provider,
        `${site} sets compat "${field}", which no wire protocol declares; the configurable`
          + ` switches are ${allOfferedCompatFields().join(', ')}`,
      )
    }
    if (value == null) {
      invalid(
        provider,
        `${site} sets compat "${field}" with no value; give it one, or remove the key to`
          + " leave the field to the next layer — the installed catalog entry, then pi-ai's own detection",
      )
    }
  }
}

/** One configured model entry: an id plus the catalog fields it overrides. */
export interface PiAiModelProfile {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  input?: PiAiModality[]
  reasoningEfforts?: false | PiAiReasoningEfforts
  compat?: PiAiCompatProfile
}

export type PiAiModelOverride = Omit<PiAiModelProfile, 'id'>

export type PiAiModelSelectionMode = 'catalog' | 'curated'

export interface RouteCatalogRequest {
  provider: string
  api?: string
  baseURL?: string
  modelSelectionMode?: PiAiModelSelectionMode
  models?: readonly PiAiModelProfile[]
  modelOverrides?: Readonly<Record<string, PiAiModelOverride>>
  compat?: PiAiCompatProfile
  defaultContextWindow: number
  defaultMaxTokens: number
  defaultInput: Model<Api>['input']
}

/** An expected configuration failure that stored-catalog reads may retain for repair. */
export class PiAiCatalogError extends Error {}

function invalid(provider: string, detail: string): never {
  throw new PiAiCatalogError(`llm-pi-ai: provider "${provider}" ${detail}`)
}

function sharedCatalogApi(defaults: ReadonlyMap<string, Model<Api>>): string | undefined {
  const apis = new Set<string>()
  for (const model of defaults.values()) apis.add(model.api)
  return apis.size === 1 ? [...apis][0] : undefined
}

interface ModelReasoning {
  reasoning: boolean
  thinkingLevelMap?: ThinkingLevelMap
}

function resolveModelReasoning(
  provider: string,
  entry: PiAiModelProfile,
  base: Model<Api> | undefined,
): ModelReasoning {
  const efforts = entry.reasoningEfforts
  if (efforts === undefined) {
    return { reasoning: base?.reasoning ?? false }
  }
  if (efforts === false) return { reasoning: false }
  if ((efforts as unknown) === null || Object.keys(efforts).length === 0) {
    invalid(
      provider,
      `model "${entry.id}" has an empty reasoningEfforts; declare the offered levels, set`
        + " false for a non-reasoning model, or omit the field to keep the installed catalog's capability",
    )
  }
  const declared = THINKING_LEVELS.flatMap(level => {
    const wire = efforts[level]
    return wire === undefined ? [] : [[level, wire] as const]
  })
  for (const [level, wire] of declared) {
    if (wire === null) {
      if (level !== 'off') {
        invalid(
          provider,
          `model "${entry.id}" reasoningEfforts.${level} needs the wire value dispatch`
            + ' should send; only "off" may leave it empty',
        )
      }
    } else if (wire.length === 0) {
      invalid(provider, `model "${entry.id}" reasoningEfforts.${level} must not be an empty string`)
    }
  }
  if (!declared.some(([level]) => level !== 'off')) {
    invalid(
      provider,
      `model "${entry.id}" reasoningEfforts offers no level beyond "off"; declare a thinking`
        + ' level, or set reasoningEfforts to false for a non-reasoning model',
    )
  }
  const map: ThinkingLevelMap = {}
  for (const level of THINKING_LEVELS) {
    const wire = efforts[level]
    if (wire === undefined) {
      map[level] = null
    } else if (wire !== null) {
      map[level] = wire
    }
  }
  return { reasoning: true, thinkingLevelMap: map }
}

type ModelCompat =
  | OpenAICompletionsCompat
  | OpenAIResponsesCompat
  | AnthropicMessagesCompat
  | BedrockCompat
  | MistralConversationsCompat
  | GoogleCompat

function resolveModelCompat(
  provider: string,
  entry: PiAiModelProfile,
  route: PiAiCompatProfile | undefined,
  base: Model<Api> | undefined,
  api: string,
): { compat: ModelCompat } | Record<string, never> {
  const gate = compatGate(api)
  const configured: Record<string, unknown> = {}
  for (const [field, value] of configuredCompatEntries(route)) {
    if (gate?.[field] !== 'offer') continue
    configured[field] = value
  }
  for (const [field, value] of configuredCompatEntries(entry.compat)) {
    if (gate?.[field] !== 'offer') {
      const offered = offeredCompatFields(api)
      invalid(
        provider,
        `model "${entry.id}" sets compat "${field}", but its api is "${api}", which does not`
          + ` take it; that switch exists on ${compatProtocols(field).join(', ')}, and "${api}" offers`
          + ` ${offered.length === 0 ? 'no configurable compat' : offered.join(', ')}`,
      )
    }
    configured[field] = value
  }
  if (Object.keys(configured).length === 0) return {}
  const inherited = base?.api === api ? base.compat : undefined
  return { compat: { ...inherited, ...configured } as ModelCompat }
}

export interface RouteCatalog {
  models: readonly Model<Api>[]
  modelErrors: ReadonlyMap<string, string>
  configuredMaxTokens: ReadonlyMap<string, number>
}

export function resolveRouteModels(
  request: RouteCatalogRequest,
  validation: 'strict' | 'deferred' = 'strict',
  registry: PiCatalogRegistry = defaultCatalogRegistry(),
): RouteCatalog {
  const { provider } = request
  const defaults = catalogModels(provider, registry)
  const providerBaseUrl = catalogProvider(provider, registry)?.baseUrl
  const configured = request.models ?? []
  const overrides = request.modelOverrides ?? {}
  const curatedMode = request.modelSelectionMode === 'curated'
  const modelErrors = new Map<string, string>()

  for (const [id, override] of Object.entries(overrides)) {
    if (id.length === 0) invalid(provider, 'has a modelOverrides entry with an empty model id')
    if (defaults.size === 0) {
      invalid(
        provider,
        `sets modelOverrides for "${id}", but the installed catalog does not describe this route;`
          + ' a declared route spells every model out in its models list',
      )
    }
    if (!curatedMode && configured.length > 0) {
      invalid(
        provider,
        `sets modelOverrides for "${id}" beside a models list; models already replaces the served`
          + ' catalog, so declare the fields on its entries',
      )
    }
    if (!defaults.has(id)) {
      const message = `modelOverrides names "${id}", which the installed catalog does not describe`
      if (validation === 'strict') invalid(provider, message)
      modelErrors.set(id, `llm-pi-ai: provider "${provider}" ${message}`)
    }
    if ('id' in override) {
      invalid(provider, `modelOverrides entry "${id}" sets "id", which is the dict key`)
    }
  }

  const entries: readonly PiAiModelProfile[] = curatedMode
    ? configured.map(entry => {
        const override = overrides[entry.id]
        return override ? { ...entry, ...override, id: entry.id } : entry
      })
    : configured.length > 0
      ? configured
      : [...defaults.values()].map(model => ({ id: model.id, ...overrides[model.id] }))
  if (entries.length === 0) {
    assertOfferedCompatFields(provider, 'route', request.compat)
    return { models: [], configuredMaxTokens: new Map(), modelErrors }
  }

  const routeApi = sharedCatalogApi(defaults)
  assertOfferedCompatFields(provider, 'route', request.compat)
  const seen = new Set<string>()
  const configuredMaxTokens = new Map<string, number>()

  const resolveEntry = (entry: PiAiModelProfile): Model<Api> => {
    assertOfferedCompatFields(provider, `model "${entry.id}"`, entry.compat)
    if (entry.id.length === 0) invalid(provider, 'has a model with an empty id')
    if (seen.has(entry.id)) invalid(provider, `lists model "${entry.id}" more than once`)
    seen.add(entry.id)
    const base = defaults.get(entry.id)
    const api = request.api ?? base?.api ?? routeApi
    if (api === undefined) {
      invalid(
        provider,
        `model "${entry.id}" needs an api; the installed catalog does not describe it, so set the`
          + " route's api to the wire protocol its endpoint speaks",
      )
    }
    const baseUrl = request.baseURL ?? base?.baseUrl ?? providerBaseUrl
    if (baseUrl === undefined) {
      invalid(provider, `model "${entry.id}" needs a baseURL; the installed catalog does not describe this route`)
    }
    const contextWindow = entry.contextWindow ?? base?.contextWindow ?? request.defaultContextWindow
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
      invalid(provider, `model "${entry.id}" contextWindow must be a positive integer`)
    }
    const maxTokens = entry.maxTokens ?? base?.maxTokens ?? request.defaultMaxTokens
    if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
      invalid(provider, `model "${entry.id}" maxTokens must be a positive integer`)
    }
    if (entry.maxTokens !== undefined) configuredMaxTokens.set(entry.id, entry.maxTokens)
    return {
      ...base,
      id: entry.id,
      name: entry.name ?? base?.name ?? entry.id,
      api,
      provider,
      baseUrl,
      input: declaredInput(entry.input) ?? base?.input ?? [...request.defaultInput],
      cost: base?.cost ?? NO_COST,
      contextWindow,
      maxTokens,
      ...resolveModelReasoning(provider, entry, base),
      ...resolveModelCompat(provider, entry, request.compat, base, api),
    }
  }

  const models: Model<Api>[] = []
  for (const entry of entries) {
    let model: Model<Api>
    try {
      model = resolveEntry(entry)
    } catch (error) {
      if (validation === 'strict' || !(error instanceof PiAiCatalogError)) throw error
      modelErrors.set(entry.id, error.message)
      continue
    }
    models.push(model)
  }

  const serviceableModels = models.filter(model => !modelErrors.has(model.id))
  for (const [field] of configuredCompatEntries(request.compat)) {
    const takers = compatProtocols(field)
    if (serviceableModels.some(model => takers.includes(model.api))) continue
    invalid(
      provider,
      `sets compat "${field}", but no model on the route speaks a protocol that takes it;`
        + ` it exists on ${takers.join(', ')}`,
    )
  }
  return { models: serviceableModels, configuredMaxTokens, modelErrors }
}
