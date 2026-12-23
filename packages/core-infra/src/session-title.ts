import type { Context } from '@deepseek-ai/cordis'
import type {
  LlmResolvedModelInfo,
  ReasoningEffortId,
  StreamChunk,
  TokenUsage,
} from '@deepseek-ai/dsh-llm'
import {
  normalizeSessionTitle,
  SessionTitleProviderId,
  type SessionTitleProvider,
  type SessionTitleProviderRequest,
  type SessionTitleUserMessage,
} from '@deepseek-ai/dsh-session-title'
import {
  executeSessionTitleLlm,
  resolveSessionTitleLlmConfig,
  SESSION_TITLE_TIMEOUT_CODE,
  type SessionTitleLlmResponse,
} from '@deepseek-ai/dsh-session-title-llm'
import { DailyBackgroundBudgetExceededError } from './errors.js'
import type { ModelRouteConfig } from './types.js'
import type { BackgroundUsageLedger } from './usage-ledger.js'

export const APSIS_SESSION_TITLE_PROVIDER_ID = SessionTitleProviderId(
  'apsis-auxiliary-session-title',
)

export const DEFAULT_SESSION_TITLE_POLICY = Object.freeze({
  targetWords: 5,
  targetCjkCharacters: 10,
  maxInputBytes: 4096,
  maxOutputTokens: 4096,
  timeoutMs: 60_000,
})

export interface ApsisSessionTitlePolicy {
  readonly targetWords: number
  readonly targetCjkCharacters: number
  readonly maxInputBytes: number
  readonly maxOutputTokens: number
  readonly timeoutMs: number
}

export interface ApsisSessionTitleProviderDeps {
  readonly getConfiguredAuxiliaryRoute: () => ModelRouteConfig | null
  readonly getDefaultModelFallback: () => ModelRouteConfig | null
  readonly ledger: BackgroundUsageLedger
  readonly policy?: Partial<ApsisSessionTitlePolicy>
}

const EMPHASIS_WRAPPER = /^(?<marker>\*{1,3})(?<inner>\S(?:.*\S)?)\k<marker>$/u

function selectLeastReasoningEffort(
  model: Readonly<LlmResolvedModelInfo>,
): ReasoningEffortId | undefined {
  return model.reasoning?.efforts[0]?.id
}

function buildSystemPrompt(policy: ApsisSessionTitlePolicy): string {
  return [
    'Create a concise title for an AI assistant session from the supplied human messages.',
    'Return only the title on one line, in plain text of natural language, with no quotes, prefix, explanation, Markdown, XML, or terminal control codes. No code is allowed.',
    'Use the language of the messages.',
    `Aim for about ${policy.targetWords} words in non-CJK languages or ${policy.targetCjkCharacters} CJK characters.`,
    'If the messages give little to name, still return a short best-effort title, such as Greeting, instead of explaining.',
  ].join('\n')
}

function frameMessages(messages: readonly SessionTitleUserMessage[]): string {
  return `Generate the session title from this JSON array of human messages:\n${JSON.stringify(messages)}`
}

function sliceUtf16Safe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return ''
  if (maxUnits >= text.length) return text
  const end =
    text.charCodeAt(maxUnits - 1) >= 0xd800 && text.charCodeAt(maxUnits - 1) <= 0xdbff
      ? maxUnits - 1
      : maxUnits
  return text.slice(0, end)
}

/**
 * Frames the first user message as JSON while guaranteeing UTF-8 byte length stays
 * within `maxInputBytes` (so long pasted prompts still produce an LLM title instead of
 * aborting on input size validation).
 */
export function frameFirstMessageWithinLimit(
  first: SessionTitleUserMessage,
  maxInputBytes: number,
): string {
  const full = frameMessages([first])
  if (Buffer.byteLength(full, 'utf8') <= maxInputBytes) return full

  let lo = 0
  let hi = first.text.length
  let best = frameMessages([{ seq: first.seq, text: '' }])
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const candidateText = `${sliceUtf16Safe(first.text, mid)}…`
    const candidate = frameMessages([{ seq: first.seq, text: candidateText }])
    if (Buffer.byteLength(candidate, 'utf8') <= maxInputBytes) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

function titleFromOutput(text: string): string {
  const line =
    text
      .split(/\r?\n/u)
      .map(item => item.trim())
      .find(item => item.length > 0) ?? ''
  const groups = EMPHASIS_WRAPPER.exec(line)?.groups
  const marker = groups?.['marker']
  const inner = groups?.['inner']
  return marker === undefined || inner === undefined || inner.includes(marker) ? line : inner
}

function titleFromResponse(response: SessionTitleLlmResponse): string {
  switch (response.finish.kind) {
    case 'stop':
      break
    case 'tool-calls':
      throw new Error('session-title-llm: title output must contain text only')
    case 'max-tokens':
      throw new Error('session-title-llm: title output reached maxOutputTokens')
  }
  if (response.blocks.some(block => block.type === 'tool-call')) {
    throw new Error('session-title-llm: title output must contain text only')
  }
  const text = response.blocks
    .filter(
      (block): block is Extract<(typeof response.blocks)[number], { type: 'text' }> =>
        block.type === 'text',
    )
    .map(block => block.text)
    .join(' ')
  const title = normalizeSessionTitle(titleFromOutput(text), Number.MAX_SAFE_INTEGER)
  if (title.length === 0) throw new Error('session-title-llm: title model produced no text')
  return title
}

function normalizeRoute(route: ModelRouteConfig | null | undefined): ModelRouteConfig | null {
  if (!route) return null
  const provider = route.provider.trim()
  const model = route.model.trim()
  if (!provider || !model) return null
  return { provider, model }
}

function isAbortFailure(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true
  if (!err || typeof err !== 'object') return false
  const rec = err as { readonly name?: unknown; readonly code?: unknown }
  return rec.name === 'AbortError' || rec.code === SESSION_TITLE_TIMEOUT_CODE
}

export function buildApsisSessionTitleProvider(
  ctx: Context,
  deps: ApsisSessionTitleProviderDeps,
): SessionTitleProvider {
  const policy: ApsisSessionTitlePolicy = {
    ...DEFAULT_SESSION_TITLE_POLICY,
    ...(deps.policy ?? {}),
  }

  return {
    id: APSIS_SESSION_TITLE_PROVIDER_ID,
    automatic: 'first-prompt',
    async generate(request: SessionTitleProviderRequest) {
      const first = request.messages[0]
      if (first === undefined) {
        throw new Error('apsis-session-title: first-prompt title provider requires one human message')
      }

      // P2-01: Respect daily foreground auxiliary token budget before dispatching an LLM call.
      // Return silently with the upstream fallback title without recording an error or usage entry.
      if (deps.ledger.isDailyForegroundBudgetExceeded()) {
        const fallbackTitle =
          request.currentTitle?.title ?? normalizeSessionTitle(first.text, 64)
        if (fallbackTitle.length > 0) {
          return {
            title: fallbackTitle,
            messageSeqs: [first.seq],
          }
        }
        throw new DailyBackgroundBudgetExceededError(
          deps.ledger.getTodayForegroundTokens(),
          deps.ledger.getSnapshot().dailyForegroundTokenBudget ?? 0,
          'foreground',
        )
      }

      // Dynamic resolution on every invocation:
      // 1. Explicit unified auxiliaryModel (with legacy organizer/judge fallback)
      // 2. Active session route (`request.route`) when following default
      // 3. Global default primary model (`agentDefaultModel`) if `request.route` is absent
      const explicitAux = normalizeRoute(deps.getConfiguredAuxiliaryRoute())
      const fallbackDefault =
        explicitAux === null && request.route === undefined
          ? normalizeRoute(deps.getDefaultModelFallback())
          : null
      const overrideRoute = explicitAux ?? fallbackDefault
      const attemptedRoute = overrideRoute ?? normalizeRoute(request.route)

      const llmConfig = resolveSessionTitleLlmConfig({
        maxInputBytes: policy.maxInputBytes,
        maxOutputTokens: policy.maxOutputTokens,
        timeoutMs: policy.timeoutMs,
        ...(overrideRoute !== null
          ? { provider: overrideRoute.provider, model: overrideRoute.model }
          : {}),
      })

      const startedAt = Date.now()
      let capturedUsage: TokenUsage | undefined
      let executedRoute: ModelRouteConfig | undefined
      let recorded = false

      const rawLlm = ctx.llm
      // P1-01: Real `@deepseek-ai/dsh-llm` returns `Object.freeze({...})` from `prepareCall()`,
      // where `stream` is a non-writable, non-configurable own data property. Never wrap a frozen
      // prepared call in a Proxy (JS Proxy `get` invariant throws TypeError); construct an
      // independent wrapper object copying all own properties and closing over `call.stream`.
      const meteredLlm = Object.create(rawLlm) as typeof rawLlm
      Object.defineProperty(meteredLlm, 'prepareCall', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: async (
          ...args: Parameters<typeof rawLlm.prepareCall>
        ): ReturnType<typeof rawLlm.prepareCall> => {
          const call = await rawLlm.prepareCall(...args)
          executedRoute = {
            provider: call.config.provider,
            model: call.config.model,
          }
          const originalStream = call.stream
          return {
            ...call,
            stream: (options: Parameters<typeof call.stream>[0]) => {
              const inner = originalStream.call(call, options)
              return (async function* (): AsyncIterable<StreamChunk> {
                for await (const chunk of inner) {
                  if (chunk.type === 'usage') {
                    capturedUsage = chunk.usage
                  }
                  yield chunk
                }
              })()
            },
          }
        },
      })

      const meteredCtx = Object.create(ctx) as Context
      Object.defineProperty(meteredCtx, 'llm', {
        configurable: true,
        enumerable: true,
        get: () => meteredLlm,
      })

      const recordUsage = (status: 'ok' | 'aborted' | 'error'): void => {
        if (recorded) return
        const route = executedRoute ?? attemptedRoute
        if (!route) return
        recorded = true
        deps.ledger.record({
          category: 'session:title',
          budgetClass: 'foreground',
          slot: 'auxiliary',
          provider: route.provider,
          model: route.model,
          scopeKey: request.session.id,
          durationMs: Date.now() - startedAt,
          status,
          ...(capturedUsage === undefined ? {} : { usage: capturedUsage }),
        })
      }

      try {
        const response = await executeSessionTitleLlm(
          meteredCtx,
          llmConfig,
          request,
          APSIS_SESSION_TITLE_PROVIDER_ID,
          {
            system: buildSystemPrompt(policy),
            input: frameFirstMessageWithinLimit(first, policy.maxInputBytes),
            messageSeqs: [first.seq],
            selectReasoningEffort: selectLeastReasoningEffort,
          },
        )
        const title = titleFromResponse(response)
        recordUsage('ok')
        return {
          title,
          messageSeqs: [first.seq],
          model: response.model,
        }
      } catch (err) {
        recordUsage(isAbortFailure(err, request.signal) ? 'aborted' : 'error')
        throw err
      }
    },
  }
}

export function registerApsisSessionTitleProvider(
  ctx: Context,
  deps: ApsisSessionTitleProviderDeps,
): () => Promise<void> {
  const provider = buildApsisSessionTitleProvider(ctx, deps)
  return ctx.sessionTitle.register(provider)
}
