import {
  BlockAssembler,
  createUserMessage,
  type ContentBlock,
  type GenerateOptions,
  type LlmRuntime,
  type RequestMessage,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import {
  AuxiliaryModelUnconfiguredError,
  DailyBackgroundBudgetExceededError,
} from './errors.js'
import type {
  AuxiliaryModelSlotId,
  ModelRouteConfig,
  ModelSlotView,
  ResolvedModelRoute,
  UsageBudgetClass,
  UsageRecord,
} from './types.js'
import { inferUsageBudgetClass, type BackgroundUsageLedger } from './usage-ledger.js'

declare module '@deepseek-ai/dsh-llm' {
  interface LlmRequestPurposeMap {
    'apsis-background': true
  }
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'apsis-background': true
  }
}

export type AuxiliaryModelTarget = AuxiliaryModelSlotId | ModelRouteConfig

export interface AuxiliaryModelPromptInput {
  /** Logical category for ledger attribution (e.g. `'memory:dreaming'`, `'memory:handoff'`, `'group:router'`). */
  readonly category: string
  /** Optional explicit budget classification; inferred from `category` when omitted (`§5-②`). */
  readonly budgetClass?: UsageBudgetClass
  readonly slot: AuxiliaryModelTarget
  readonly scopeKey?: string
  readonly system?: string
  readonly prompt?: string
  readonly messages?: readonly RequestMessage[]
  readonly maxTokens?: number
  readonly temperature?: number
  /** Allow explicit user-confirmed foreground/manual maintenance calls to run even when unattended daily budget is reached. */
  readonly bypassDailyBudget?: boolean
  readonly signal?: AbortSignal
}

export interface AuxiliaryModelCallResult {
  readonly text: string
  readonly blocks: readonly ContentBlock[]
  readonly route: ResolvedModelRoute
  readonly usage?: TokenUsage
  readonly ledgerRecord: UsageRecord
}

export interface AuxiliaryModelResolverDeps {
  readonly getConfiguredSlot: (slotId: AuxiliaryModelSlotId) => ModelRouteConfig | null
  readonly getDefaultModelFallback: () => ModelRouteConfig | null
  readonly getLlmRuntime: () => LlmRuntime | undefined
  readonly getDailyTokenBudget?: () => number
  readonly getDailyForegroundTokenBudget?: () => number
  readonly ledger: BackgroundUsageLedger
}

function normalizeRoute(raw: ModelRouteConfig | null | undefined): ModelRouteConfig | null {
  if (!raw) return null
  const provider = raw.provider.trim()
  const model = raw.model.trim()
  if (!provider || !model) return null
  return { provider, model }
}

export class AuxiliaryModelGateway {
  private disposed = false
  private readonly inFlight = new Set<Promise<unknown>>()

  constructor(private readonly deps: AuxiliaryModelResolverDeps) {}

  get isDisposed(): boolean {
    return this.disposed
  }

  get inFlightCount(): number {
    return this.inFlight.size
  }

  async dispose(options: { readonly drainTimeoutMs?: number } = {}): Promise<void> {
    this.disposed = true
    if (this.inFlight.size === 0) return
    const pending = Promise.allSettled([...this.inFlight])
    const timeoutMs = Math.max(0, options.drainTimeoutMs ?? 50)
    if (timeoutMs === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        pending,
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, timeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  resolveSlot(target: AuxiliaryModelTarget): ResolvedModelRoute | null {
    if (typeof target !== 'string') {
      const explicit = normalizeRoute(target)
      return explicit ? { ...explicit, source: 'explicit' } : null
    }

    const configured = normalizeRoute(this.deps.getConfiguredSlot(target))
    if (configured) {
      return { ...configured, source: 'configured' }
    }

    const fallback = normalizeRoute(this.deps.getDefaultModelFallback())
    if (fallback) {
      return { ...fallback, source: 'default_fallback' }
    }

    return null
  }

  getSlotView(slotId: AuxiliaryModelSlotId): ModelSlotView {
    const configured = normalizeRoute(this.deps.getConfiguredSlot(slotId))
    const effective = this.resolveSlot(slotId)
    return {
      slotId,
      configured,
      effective,
    }
  }

  async invoke(input: AuxiliaryModelPromptInput): Promise<AuxiliaryModelCallResult> {
    if (this.disposed) {
      throw new Error(
        '[apsis-core-infra] Auxiliary model gateway has been disposed; refusing new model invocation.',
      )
    }
    const callPromise = this.invokeInternal(input)
    this.inFlight.add(callPromise)
    try {
      return await callPromise
    } finally {
      this.inFlight.delete(callPromise)
    }
  }

  private async invokeInternal(input: AuxiliaryModelPromptInput): Promise<AuxiliaryModelCallResult> {
    const slotTag: AuxiliaryModelSlotId | 'custom' = typeof input.slot === 'string' ? input.slot : 'custom'
    const route = this.resolveSlot(input.slot)
    if (!route) {
      throw new AuxiliaryModelUnconfiguredError(
        typeof input.slot === 'string' ? input.slot : `${input.slot.provider}/${input.slot.model}`,
      )
    }

    const llm = this.deps.getLlmRuntime()
    if (!llm) {
      throw new Error('[apsis-core-infra] Host LlmRuntime (`ctx.llm`) is not available.')
    }

    const budgetClass: UsageBudgetClass = input.budgetClass ?? inferUsageBudgetClass(input.category)

    if (!input.bypassDailyBudget) {
      if (budgetClass === 'background') {
        const budget = this.deps.getDailyTokenBudget?.() ?? 0
        if (Number.isFinite(budget) && budget > 0) {
          if (this.deps.ledger.isDailyBackgroundBudgetExceeded(budget)) {
            const usedToday = this.deps.ledger.getTodayBackgroundTokens()
            throw new DailyBackgroundBudgetExceededError(usedToday, budget, 'background', {
              budgetUnknown: this.deps.ledger.isBudgetUnknown(),
            })
          }
        }
      } else {
        const fgBudget = this.deps.getDailyForegroundTokenBudget?.() ?? 0
        if (Number.isFinite(fgBudget) && fgBudget > 0) {
          if (this.deps.ledger.isDailyForegroundBudgetExceeded(fgBudget)) {
            const usedFgToday = this.deps.ledger.getTodayForegroundTokens()
            throw new DailyBackgroundBudgetExceededError(usedFgToday, fgBudget, 'foreground', {
              budgetUnknown: this.deps.ledger.isBudgetUnknown(),
            })
          }
        }
      }
    }

    input.signal?.throwIfAborted()
    const startedAt = Date.now()
    const assembler = new BlockAssembler()

    try {
      const prepared = await llm.prepareCall(
        {
          provider: route.provider,
          model: route.model,
          ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
          ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
        },
        input.signal,
      )

      const messages: RequestMessage[] =
        input.messages && input.messages.length > 0
          ? [...input.messages]
          : [
              createUserMessage({
                source: { kind: 'user' },
                content: [{ type: 'text', text: input.prompt ?? '' }],
              }),
            ]

      const options: GenerateOptions = {
        ...prepared.config,
        ...(input.system === undefined ? {} : { system: input.system }),
        messages,
        purpose: 'apsis-background',
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      }

      for await (const chunk of prepared.stream(options)) {
        assembler.push(chunk)
        if (input.signal?.aborted) {
          break
        }
      }

      const finish = assembler.finish
      if (finish.kind === 'aborted' || input.signal?.aborted) {
        const abortErr =
          input.signal?.reason instanceof Error
            ? input.signal.reason
            : new Error(finish.kind === 'aborted' ? finish.failure.message : 'Auxiliary model call aborted')
        const ledgerRecord = this.deps.ledger.record({
          category: input.category,
          budgetClass,
          slot: slotTag,
          provider: route.provider,
          model: route.model,
          ...(input.scopeKey === undefined ? {} : { scopeKey: input.scopeKey }),
          durationMs: Date.now() - startedAt,
          status: 'aborted',
          ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
        })
        Object.assign(abortErr, { ledgerRecord })
        throw abortErr
      }

      if (finish.kind === 'error') {
        const failureErr = new Error(
          `[apsis-core-infra] Auxiliary LLM error (${finish.failure.code}): ${finish.failure.message}`,
        )
        const ledgerRecord = this.deps.ledger.record({
          category: input.category,
          budgetClass,
          slot: slotTag,
          provider: route.provider,
          model: route.model,
          ...(input.scopeKey === undefined ? {} : { scopeKey: input.scopeKey }),
          durationMs: Date.now() - startedAt,
          status: 'error',
          ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
        })
        Object.assign(failureErr, { ledgerRecord })
        throw failureErr
      }

      const blocks = assembler.blocks()
      const text = blocks
        .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
        .map(b => b.text)
        .join('')

      const ledgerRecord = this.deps.ledger.record({
        category: input.category,
        budgetClass,
        slot: slotTag,
        provider: route.provider,
        model: route.model,
        ...(input.scopeKey === undefined ? {} : { scopeKey: input.scopeKey }),
        durationMs: Date.now() - startedAt,
        status: 'ok',
        ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
      })

      return {
        text,
        blocks,
        route,
        ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
        ledgerRecord,
      }
    } catch (err) {
      // Record failed/aborted attempt if not already recorded above
      if (!(err && typeof err === 'object' && 'ledgerRecord' in err)) {
        const isAbort = Boolean(input.signal?.aborted)
        this.deps.ledger.record({
          category: input.category,
          budgetClass,
          slot: slotTag,
          provider: route.provider,
          model: route.model,
          ...(input.scopeKey === undefined ? {} : { scopeKey: input.scopeKey }),
          durationMs: Date.now() - startedAt,
          status: isAbort ? 'aborted' : 'error',
          ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
        })
      }
      throw err
    }
  }
}
