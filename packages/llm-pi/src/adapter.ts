/**
 * Generic pi-ai-backed implementation of the Harness LLM seam.
 *
 * Each resolution produces one immutable snapshot — the profiles plus a
 * `Models` collection holding the `Provider` each route built — and an
 * operation captures a whole snapshot before its first `await`.
 *
 * For `openai-completions` routes, wires zero-patch Gemini
 * `extra_content.google.thought_signature` capture & replay via pi-ai's
 * official `onProviderStreamEvent` and `onPayload` hooks.
 *
 * @module @apsis-ai/llm-pi/adapter
 */

import type {
  Api,
  AuthContext,
  CredentialStore,
  Model,
  Models,
  ModelThinkingLevel,
  MutableModels,
  ProviderResponse,
  SimpleStreamOptions,
  ThinkingLevel,
} from '@earendil-works/pi-ai'
import { estimateTextAndImageContentTokens } from '@earendil-works/pi-ai/utils/estimate'
import {
  attributionHeaders,
  contentHasImage,
  LlmAdapter,
  LlmError,
  offloadedImageText,
  requestImageHandleText,
  textOnlyImageText,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  ImageAttachmentAccess,
  LlmImageRequestPricing,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  ReasoningEffortId as ReasoningEffortIdType,
  ResolvedRetryPolicy,
  StreamChunk,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout'
import type { ResolvedPiAiProviderProfile } from './config.js'
import { requestImageTarget, toPiContext } from './context.js'
import { prepareMedia, routeMedia, withFileRetry, type MediaSource } from './media.js'
import { NO_MEDIA } from '@apsis-ai/core-infra/media'
import { resolveImageRequestBudget } from './image-policy.js'
import {
  collectGeminiReplaySignatures,
  createGeminiThoughtSignatureTracker,
  hasReplayableGeminiSignatures,
  injectGeminiReplaySignatures,
} from './gemini-openai-compat.js'
import { conversationUpdates, createModels, getSupportedThinkingLevels } from './models.js'
import { bindThinkingToPrefix } from './prefix-binding.js'
import type { PrefixDigests } from './prefix-binding.js'
import { toStreamChunks } from './stream.js'
import type { PiAiRequestHeaderContext } from './types.js'

/**
 * Initially active declaration added to an Anthropic request whose projected
 * tools are all deferred, because Anthropic rejects a tool list without one.
 */
const ANTHROPIC_TOOL_UPDATE_PLACEHOLDER: ToolSchema = {
  name: 'DeferredToolPlaceholder',
  description: 'Reserved placeholder that keeps deferred tool loading active; never call this tool.',
  parameters: { type: 'object', properties: {} },
}

/** One resolution's frozen view: the profiles and the collection built from them. */
interface PiAiSnapshot {
  profiles: ReadonlyMap<string, ResolvedPiAiProviderProfile>
  models: Models
}

/**
 * Internal non-secret sentinel used ONLY on explicitly unauthenticated custom
 * relays (`allowUnauthenticated: true` with no `apiKeyEnv`) to satisfy SDK
 * constructor checks, then stripped from all outgoing auth headers & query
 * params by {@link createUnauthenticatedFetch} before hitting the wire.
 */
const UNAUTHENTICATED_SENTINEL = 'apsis-unauthenticated-sentinel'

function createUnauthenticatedFetch(sentinel: string): typeof globalThis.fetch {
  type FetchInput = Parameters<typeof globalThis.fetch>[0]
  type FetchInit = Parameters<typeof globalThis.fetch>[1]
  type RawHeaders = ConstructorParameters<typeof Headers>[0]
  const bearerSentinel = `Bearer ${sentinel}`
  const stripAuthHeaders = (raw: RawHeaders | undefined): Headers => {
    const h = new Headers(raw)
    const auth = h.get('authorization')
    if (auth === bearerSentinel || auth === sentinel) h.delete('authorization')
    if (h.get('api-key') === sentinel) h.delete('api-key')
    if (h.get('x-api-key') === sentinel) h.delete('x-api-key')
    if (h.get('x-goog-api-key') === sentinel) h.delete('x-goog-api-key')
    return h
  }
  const stripSentinelQueryKey = (raw: string): string => {
    try {
      const parsed = new URL(raw)
      if (parsed.searchParams.get('key') === sentinel) {
        parsed.searchParams.delete('key')
        return parsed.toString()
      }
    } catch {
      // Leave unparseable input unchanged
    }
    return raw
  }

  return (input: FetchInput, init?: FetchInit): Promise<Response> => {
    if (input instanceof Request) {
      const cleanedUrl = stripSentinelQueryKey(input.url)
      const cleanedHeaders = stripAuthHeaders(init?.headers ?? input.headers)
      if (cleanedUrl === input.url) {
        return globalThis.fetch(new Request(input, { ...init, headers: cleanedHeaders }))
      }
      const nextBody = init?.body ?? input.body
      const requestInit: FetchInit & { duplex?: 'half' } = {
        method: init?.method ?? input.method,
        headers: cleanedHeaders,
        body: nextBody,
        signal: init?.signal ?? input.signal,
        ...(nextBody !== null && nextBody !== undefined ? { duplex: 'half' } : {}),
      }
      return globalThis.fetch(new Request(cleanedUrl, requestInit))
    }
    const cleanedInput: FetchInput = typeof input === 'string'
      ? stripSentinelQueryKey(input)
      : input instanceof URL
        ? new URL(stripSentinelQueryKey(input.toString()))
        : input
    return globalThis.fetch(cleanedInput, { ...init, headers: stripAuthHeaders(init?.headers) })
  }
}

/** Constructor options for {@link PiAiAdapter}. */
export interface PiAiAdapterOptions {
  profiles: () => ReadonlyMap<string, ResolvedPiAiProviderProfile>
  resolveApiKey: (provider: string, profile: ResolvedPiAiProviderProfile) => Promise<string | undefined>
  auth: PiAiAuthInjection
  /**
   * Re-validate live route authorization/consent right before request dispatch
   * (so calls prepared before consent revocation cannot fire afterward).
   */
  assertRouteAuthorized?: (provider: string, profile: ResolvedPiAiProviderProfile) => void
  /**
   * Optional per-provider live revocation AbortSignal merged into stream cancellation
   * so revoking consent also terminates in-flight streams immediately.
   */
  revocationSignalFor?: (provider: string) => AbortSignal | undefined
  prepareHeaders?: (request: PiAiRequestHeaderContext, headers: Headers) => Headers
  resolveAttachments?: () => AttachmentStore | undefined
  media?: Pick<MediaSource, 'events' | 'handle'>
  resolveImageAccess?: (attachments: AttachmentStore, ref: ImageAttachmentRef) => ImageAttachmentAccess | undefined
  onReplayDegrade?: (detail: { provider: string; model: string; reason: string }) => void
  onThinkingOmitted?: (detail: { provider: string; model: string; count: number }) => void
}

/** The two auth injectables a pi-ai collection is built with. */
export interface PiAiAuthInjection {
  credentials: CredentialStore
  authContext: AuthContext
}

/** Copy profile stream knobs into pi-ai's common option vocabulary. */
function profileOptions(
  profile: ResolvedPiAiProviderProfile,
  reasoning: ModelThinkingLevel | undefined,
  apiKey: string | undefined,
): SimpleStreamOptions {
  const enabledReasoning: ThinkingLevel | undefined = reasoning === 'off' ? undefined : reasoning
  return {
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(enabledReasoning === undefined ? {} : { reasoning: enabledReasoning }),
    ...(profile.thinkingBudgets === undefined ? {} : { thinkingBudgets: profile.thinkingBudgets }),
    ...(profile.cacheRetention === undefined ? {} : { cacheRetention: profile.cacheRetention }),
    ...(profile.transport === undefined ? {} : { transport: profile.transport }),
    ...(profile.timeoutMs === undefined ? {} : { timeoutMs: profile.timeoutMs }),
    ...(profile.websocketConnectTimeoutMs === undefined
      ? {}
      : { websocketConnectTimeoutMs: profile.websocketConnectTimeoutMs }),
    // The agent recovery layer owns visible attempts; one adapter call is one SDK attempt.
    maxRetries: 0,
  }
}

function describableReasoningLevel(
  model: Model<Api>,
  effort: ReasoningEffortIdType | ModelThinkingLevel,
): ModelThinkingLevel | undefined {
  return getSupportedThinkingLevels(model).some(level => level === effort)
    ? (effort as ModelThinkingLevel)
    : undefined
}

/**
 * The level a request that names no effort runs at, when the profile configures none.
 * pi-ai treats a request without an effort as `off`; a model without `off` has no default to report.
 */
function impliedReasoningLevel(model: Model<Api>): ModelThinkingLevel | undefined {
  return getSupportedThinkingLevels(model).find(level => level === 'off')
}

function resolveReasoningLevel(
  model: Model<Api>,
  effort: ReasoningEffortIdType | ModelThinkingLevel | undefined,
): ModelThinkingLevel | undefined {
  if (effort === undefined) return undefined
  const supported = getSupportedThinkingLevels(model)
  if (supported.some(level => level === effort)) return effort as ModelThinkingLevel
  throw new LlmError(
    `pi-ai provider "${model.provider}" model "${model.id}" does not support reasoning effort "${effort}"`,
    'UNSUPPORTED_REASONING_EFFORT',
  )
}

function reasoningInfo(
  model: Model<Api>,
  defaultLevel: ModelThinkingLevel | undefined,
): Pick<LlmResolvedModelInfo, 'reasoning'> | Record<string, never> {
  if (!model.reasoning) return {}
  const levels = getSupportedThinkingLevels(model)
  return {
    reasoning: {
      efforts: levels.map(level => ({
        id: brandString<ReasoningEffortIdType>(level),
        name: `${level.charAt(0).toUpperCase()}${level.slice(1)}`,
      })),
      ...(defaultLevel === undefined ? {} : { defaultEffort: brandString<ReasoningEffortIdType>(defaultLevel) }),
    },
  }
}

function requestHeaderDiagnostic(error: unknown): string {
  if (error instanceof TypeError) {
    return "TypeError during header preparation; check the contributing plugin's header names, values, and configuration"
  }
  return error instanceof Error
    ? error.message
    : 'the contributing plugin threw a non-Error value; throw an Error with a safe diagnostic'
}

function requestHeaders(
  configured: Readonly<Record<string, string>> | undefined,
  options: GenerateOptions<string>,
  baseURL: string,
  prepare: PiAiAdapterOptions['prepareHeaders'],
): Record<string, string> {
  try {
    const initial = new Headers()
    for (const [name, value] of Object.entries(configured ?? {})) initial.set(name, value)
    const request: PiAiRequestHeaderContext = Object.freeze({
      provider: options.provider,
      model: options.model,
      baseURL,
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
    })
    const headers = prepare === undefined ? initial : prepare(request, initial)
    for (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value)
    return Object.fromEntries(headers)
  } catch (error) {
    throw new LlmError(
      `pi-ai request header preparation failed for provider "${options.provider}": ${requestHeaderDiagnostic(error)}`,
      'REQUEST_HEADERS',
      { cause: error },
    )
  }
}

/** pi-ai-backed multi-provider adapter. */
export class PiAiAdapter extends LlmAdapter {
  private snapshot: PiAiSnapshot | undefined

  constructor(private readonly config: PiAiAdapterOptions) {
    super()
  }

  override imageRequestPricing(provider: string, model: string): LlmImageRequestPricing | undefined {
    const snapshot = this.current()
    const selected = snapshot.models.getModel(provider, model)
    if (selected === undefined) return undefined
    if (!selected.input.includes('image')) {
      return { priceImages: images => images.map(({ attachment }) => ({ visualTokens: 0, text: textOnlyImageText(attachment) })) }
    }
    const budget = resolveImageRequestBudget(selected, this.profileOf(snapshot, provider))
    // pi-ai counts image occurrences independently of their encoded bytes.
    const visualTokens = estimateTextAndImageContentTokens([{ type: 'image', mimeType: 'image/png', data: '' }])
    return {
      priceImages: (images) => {
        const attachments = this.config.resolveAttachments?.()
        return images.map(({ attachment, offloaded }) => {
          const access = attachments === undefined ? undefined : this.config.resolveImageAccess?.(attachments, attachment)
          if (offloaded) return { visualTokens: 0, text: offloadedImageText(attachment, access) }
          const target = requestImageTarget(attachment, budget)
          return { visualTokens, text: requestImageHandleText(attachment, target, access) }
        })
      },
    }
  }

  override imageRequestTarget(provider: string, model: string, image: ImageAttachmentRef) {
    const snapshot = this.current()
    const selected = this.modelOf(snapshot, provider, model)
    const profile = this.profileOf(snapshot, provider)
    return requestImageTarget(image, resolveImageRequestBudget(selected, profile))
  }

  private current(): PiAiSnapshot {
    const profiles = this.config.profiles()
    if (this.snapshot?.profiles === profiles) return this.snapshot
    const models: MutableModels = createModels(this.config.auth)
    for (const profile of profiles.values()) {
      if (profile.piProvider !== undefined) models.setProvider(profile.piProvider)
    }
    this.snapshot = { profiles, models }
    return this.snapshot
  }

  private profileOf(snapshot: PiAiSnapshot, provider: string): ResolvedPiAiProviderProfile {
    const profile = snapshot.profiles.get(provider)
    if (profile === undefined) {
      throw new LlmError(`pi-ai adapter does not own provider "${provider}"`, 'NO_ADAPTER')
    }
    return profile
  }

  private modelOf(snapshot: PiAiSnapshot, provider: string, model: string): Model<Api> {
    const profile = this.profileOf(snapshot, provider)
    const failure = profile.modelErrors.get(model)
      ?? (profile.piProvider === undefined ? profile.catalogError : undefined)
    if (failure !== undefined) throw new LlmError(failure, 'INVALID_CONFIG')
    const resolved = snapshot.models.getModel(provider, model)
    if (resolved === undefined) {
      throw new LlmError(`pi-ai provider "${provider}" has no configured model "${model}"`, 'UNKNOWN_MODEL')
    }
    return resolved
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.current().profiles.get(provider)?.displayName ?? provider }
  }

  mediaCapabilities(provider: string, model: string) {
    try {
      return routeMedia(this.modelOf(this.current(), provider, model))
    } catch {
      return NO_MEDIA
    }
  }

  override providerRetryPolicy(provider: string): ResolvedRetryPolicy | undefined {
    return this.current().profiles.get(provider)?.retryPolicy
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve().then(async () => {
      const snapshot = this.current()
      const profile = this.profileOf(snapshot, provider)
      this.config.assertRouteAuthorized?.(provider, profile)
      let apiKey: string | undefined
      try {
        apiKey = await this.config.resolveApiKey(provider, profile)
      } catch (error) {
        if (error instanceof LlmError && error.code === 'MISSING_CREDENTIAL') return []
        throw error
      }
      // P2-04: When no explicit `apiKeyEnv` resolved and the route is not an explicit keyless
      // endpoint, confirm via pi-ai's native `checkAuth()` that credentials (env var, stored
      // record, OAuth grant, or cloud ADC) actually exist before exposing models to chat/onboarding.
      const isExplicitKeyless =
        profile.allowUnauthenticated === true &&
        (profile.isCustomProvider || profile.usesCustomNonOfficialOrigin)
      if (apiKey === undefined && !isExplicitKeyless) {
        const piProvider = profile.piProvider
        const isExternallyGatedOAuth =
          provider === 'google-ai-ultra' &&
          piProvider !== undefined &&
          piProvider.auth.oauth !== undefined &&
          piProvider.auth.apiKey === undefined
        if (!isExternallyGatedOAuth) {
          const authCheck = await snapshot.models.checkAuth(provider)
          if (authCheck === undefined) return []
        }
      }
      return snapshot.models.getModels(provider).map(model => ({
        provider,
        id: model.id,
        name: model.name,
        inputModalities: [...model.input],
      }))
    })
  }

  override resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    return Promise.resolve().then(() => {
      const snapshot = this.current()
      return this.modelInfo(snapshot, provider, model)
    })
  }

  private modelInfo(snapshot: PiAiSnapshot, provider: string, model: string): LlmResolvedModelInfo {
    const profile = this.profileOf(snapshot, provider)
    this.config.assertRouteAuthorized?.(provider, profile)
    const resolvedModel = this.modelOf(snapshot, provider, model)
    // A configured level this model cannot take describes as no default, so
    // the request path still refuses it instead of running at `off`.
    const defaultLevel = profile.reasoning === undefined
      ? impliedReasoningLevel(resolvedModel)
      : describableReasoningLevel(resolvedModel, profile.reasoning)
    const configuredMaxTokens = profile.configuredMaxTokens.get(model)
    return {
      provider,
      id: model,
      name: resolvedModel.name,
      inputModalities: [...resolvedModel.input],
      context: { contextWindow: resolvedModel.contextWindow },
      ...(configuredMaxTokens === undefined ? {} : { defaultMaxTokens: configuredMaxTokens }),
      ...reasoningInfo(resolvedModel, defaultLevel),
      ...conversationUpdates(resolvedModel),
    }
  }

  override prepareCall(provider: string, model: string, _signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const snapshot = this.current()
    return Promise.resolve({
      model: this.modelInfo(snapshot, provider, model),
      stream: options => this.streamWithSnapshot(options, snapshot),
    })
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.streamWithSnapshot(options, this.current())
  }

  private async *streamWithSnapshot(
    options: GenerateOptions,
    snapshot: PiAiSnapshot,
  ): AsyncIterable<StreamChunk> {
    if (options.stop !== undefined) {
      throw new LlmError('llm-pi-ai does not support GenerateOptions.stop', 'UNSUPPORTED_OPTION')
    }
    const profile = this.profileOf(snapshot, options.provider)
    this.config.assertRouteAuthorized?.(options.provider, profile)
    const model = this.modelOf(snapshot, options.provider, options.model)
    const updates = conversationUpdates(model)
    const tools = options.tools ?? []
    const needsPlaceholder = model.api === 'anthropic-messages'
      && updates.toolUpdate === 'in-history'
      && tools.every(tool => tool.deferLoading === true)
      && options.messages.some(
        message =>
          message.role === 'developer'
          && message.content.some(block => block.type === 'tool-addition' || block.type === 'tool-removal'),
      )
    const rawRequest = needsPlaceholder
      ? { ...options, tools: [ANTHROPIC_TOOL_UPDATE_PLACEHOLDER, ...tools] }
      : options
    const reasoning = resolveReasoningLevel(
      model,
      options.reasoningEffort ?? profile.reasoning,
    )
    const apiKey = await this.config.resolveApiKey(options.provider, profile)
    // Re-check live consent/authorization after credential await.
    this.config.assertRouteAuthorized?.(options.provider, profile)

    const isExplicitKeylessRelay =
      (profile.usesCustomNonOfficialOrigin || profile.isCustomProvider) &&
      profile.allowUnauthenticated === true &&
      profile.apiKeyEnv === undefined &&
      apiKey === undefined

    const consumer = new AbortController()
    const revocationSignal = this.config.revocationSignalFor?.(options.provider)
    const upstreamSignals: AbortSignal[] = [consumer.signal]
    if (options.signal !== undefined) upstreamSignals.push(options.signal)
    if (revocationSignal !== undefined) upstreamSignals.push(revocationSignal)
    const upstream = upstreamSignals.length === 1 ? consumer.signal : AbortSignal.any(upstreamSignals)
    const streamIdleTimeoutMs = profile.streamIdleTimeoutMs
    using watchdog = idleWatchdog(upstream, streamIdleTimeoutMs, 'LLM_STREAM_IDLE_TIMEOUT')

    try {
      const media = this.config.media && await prepareMedia(rawRequest, model, {
        ...this.config.media,
        store: () => this.config.resolveAttachments?.(),
        signal: upstream,
        key: async () => {
          if (apiKey) return apiKey
          const auth = (await snapshot.models.getAuth(model, { signal: upstream }))?.auth
          if (auth?.baseUrl && auth.baseUrl !== model.baseUrl) return undefined
          return auth?.apiKey
        },
      })
      const request = media?.options ?? rawRequest
      const containsImage = options.messages.some(message => contentHasImage(message.content))
      if (containsImage && !model.input.includes('image')) {
        throw new LlmError(`pi-ai model "${model.id}" does not support image input`, 'UNSUPPORTED_CONTENT')
      }
      const attachments = containsImage ? this.config.resolveAttachments?.() : undefined
      if (containsImage && attachments === undefined) {
        throw new LlmError('pi-ai image input requires the durable attachment service', 'UNSUPPORTED_CONTENT')
      }
      const onReplayDegrade = (reason: string): void => {
        this.config.onReplayDegrade?.({ provider: options.provider, model: options.model, reason })
      }
      const prefixDigests: PrefixDigests = new Map()
      const converted = attachments === undefined
        ? toPiContext(request, undefined, onReplayDegrade, updates.systemPromptUpdate === 'in-history', prefixDigests)
        : await toPiContext(
            { ...request, signal: watchdog.signal },
            {
              attachments,
              resolveImageAccess: ref => this.config.resolveImageAccess?.(attachments, ref),
              maxRequestImageBytes: profile.maxRequestImageBytes,
              maxRequestImages: profile.maxRequestImages,
              imageOffloadCountQuantum: profile.imageOffloadCountQuantum,
              requestImagePolicy: resolveImageRequestBudget(model, profile),
            },
            onReplayDegrade,
            updates.systemPromptUpdate === 'in-history',
            prefixDigests,
          )
      const manualThinking = model.reasoning
        && reasoning !== undefined
        && reasoning !== 'off'
        && (model as Model<'anthropic-messages'>).compat?.forceAdaptiveThinking !== true
      const { context, digest } = bindThinkingToPrefix(
        converted,
        model.api,
        prefixDigests,
        manualThinking,
        count => {
          this.config.onThinkingOmitted?.({ provider: options.provider, model: options.model, count })
        },
      )

      // Final live consent/authorization check immediately before network dispatch.
      this.config.assertRouteAuthorized?.(options.provider, profile)

      const geminiTracker = model.api === 'openai-completions' ? createGeminiThoughtSignatureTracker() : undefined
      const geminiReplayTurns = model.api === 'openai-completions'
        ? collectGeminiReplaySignatures(context, model)
        : undefined

      const effectiveApiKey = isExplicitKeylessRelay ? UNAUTHENTICATED_SENTINEL : apiKey
      // The last response decides: pi-ai reports each one, and a call it
      // resends ends on the response to the request it sent last.
      let lastResponse: ProviderResponse | undefined
      const replay = geminiReplayTurns && hasReplayableGeminiSignatures(geminiReplayTurns) ? geminiReplayTurns : undefined
      const start = () => snapshot.models.streamSimple(model, context, {
        ...profileOptions(profile, reasoning, effectiveApiKey),
        onResponse: (response) => { lastResponse = response },
        ...(isExplicitKeylessRelay ? { fetch: createUnauthenticatedFetch(UNAUTHENTICATED_SENTINEL) } : {}),
        ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
        ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
        ...(options.sessionId === undefined ? {} : { sessionId: String(options.sessionId) }),
        signal: watchdog.signal,
        headers: requestHeaders(profile.headers, options, model.baseUrl, this.config.prepareHeaders),
        ...(geminiTracker === undefined
          ? {}
          : {
              onProviderStreamEvent: (chunk: unknown) => {
                geminiTracker.observeChunk(chunk)
              },
            }),
        ...(replay || media?.slots.length ? {
          onPayload: (payload: unknown) => {
            const withReplay = replay ? injectGeminiReplaySignatures(payload, replay) ?? payload : payload
            return media?.slots.length ? media.inject(withReplay) : withReplay
          },
        } : {}),
      })
      const events = media?.slots.some(slot => slot.reload)
        ? withFileRetry(start, media.slots, () => lastResponse?.status)
        : start()
      const iterator = toStreamChunks(
        events,
        model.contextWindow,
        options.signal,
        model.id,
        digest,
        geminiTracker === undefined ? undefined : finalMessage => geminiTracker.applyToMessage(finalMessage),
        () => lastResponse,
      )[Symbol.asyncIterator]()
      let exhausted = false
      try {
        while (true) {
          const result = await watchdog.next(iterator)
          if (revocationSignal?.aborted) {
            throw new LlmError(
              `llm-pi-ai: authorization for provider "${options.provider}" was revoked during active stream`,
              'AUTH',
            )
          }
          if (result.done) {
            exhausted = true
            return
          }
          yield result.value
        }
      } finally {
        if (!exhausted) {
          consumer.abort('pi-ai stream consumer stopped')
          /* v8 ignore next -- detached drain only rejects while unwinding an abandoned stream. */
          void iterator.return(undefined).catch(() => {})
        }
      }
    } catch (error: unknown) {
      if (revocationSignal?.aborted) {
        if (error instanceof LlmError && error.code === 'AUTH') throw error
        throw new LlmError(
          `llm-pi-ai: authorization for provider "${options.provider}" was revoked during active stream`,
          'AUTH',
          { cause: error },
        )
      }
      if (timeoutOf(watchdog.signal, 'LLM_STREAM_IDLE_TIMEOUT') !== undefined) {
        throw new LlmError(`pi-ai stream idle timeout after ${streamIdleTimeoutMs}ms`, 'TIMEOUT', { cause: error })
      }
      if (options.signal?.aborted) {
        throw new LlmError('pi-ai request aborted by caller', 'ABORTED', { cause: error })
      }
      throw error
    } finally {
      consumer.abort('pi-ai stream consumer stopped')
    }
  }
}
