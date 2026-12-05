import { Context, type Volatile } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CompactionResult } from '@deepseek-ai/dsh-compaction'
import { SessionSeq, type EpochHeader, type Session } from '@deepseek-ai/dsh-session'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import { describe, expect, it, vi } from 'vitest'
import {
  AdaptivePressureConfigError,
  ApsisCompactionEngine,
  clampAutoCompactionThresholdRatio,
  computeAdaptiveRetainRatio,
  computeAdaptiveSummaryMaxTokens,
  DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO,
  MAX_AUTO_COMPACTION_THRESHOLD_RATIO,
  MIN_AUTO_COMPACTION_THRESHOLD_RATIO,
  resolveAdaptiveCompactSpec,
} from '../src/compaction.js'

describe('Adaptive Compaction Policy Math (W-09)', () => {
  it('clamps thresholdRatio into [0.15, 0.85] with 0.3 default', () => {
    expect(DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO).toBe(0.3)
    expect(MIN_AUTO_COMPACTION_THRESHOLD_RATIO).toBe(0.15)
    expect(MAX_AUTO_COMPACTION_THRESHOLD_RATIO).toBe(0.85)

    expect(clampAutoCompactionThresholdRatio(undefined)).toBe(0.3)
    expect(clampAutoCompactionThresholdRatio(Number.NaN)).toBe(0.3)
    expect(clampAutoCompactionThresholdRatio(0.05)).toBe(0.15)
    expect(clampAutoCompactionThresholdRatio(0.15)).toBe(0.15)
    expect(clampAutoCompactionThresholdRatio(0.3)).toBe(0.3)
    expect(clampAutoCompactionThresholdRatio(0.85)).toBe(0.85)
    expect(clampAutoCompactionThresholdRatio(0.95)).toBe(0.85)
  })

  it('guarantees retainRatio < thresholdRatio and 0 <= retainTokens < thresholdTokens across 64k/128k/200k/1M windows and 15%-85% thresholds', () => {
    const models = [
      { label: '64k-std', contextWindow: 65_536, reserved: 8_192 },
      { label: '64k-tight', contextWindow: 64_000, reserved: 16_000 },
      { label: '64k-oversized-default', contextWindow: 65_536, reserved: 128_000 },
      { label: '128k-std', contextWindow: 128_000, reserved: 16_384 },
      { label: '128k-large-out', contextWindow: 128_000, reserved: 64_000 },
      { label: '128k-oversized-default', contextWindow: 128_000, reserved: 128_000 },
      { label: '200k-claude', contextWindow: 200_000, reserved: 32_000 },
      { label: '200k-piai-default', contextWindow: 200_000, reserved: 128_000 },
      { label: '1M-deepseek', contextWindow: 1_048_576, reserved: 256_000 },
    ] as const

    const ratios = [0.15, 0.2, 0.3, 0.45, 0.6, 0.75, 0.8, 0.85] as const

    for (const model of models) {
      for (const ratio of ratios) {
        const spec = resolveAdaptiveCompactSpec({
          target: { provider: 'test', model: model.label },
          contextWindow: model.contextWindow,
          reservedCompletionTokens: model.reserved,
          thresholdRatio: ratio,
        })

        expect(spec.messageBudgetTokens, `${model.label}@${String(ratio)} messageBudget`).toBeGreaterThan(0)
        expect(spec.pressureBudgetTokens, `${model.label}@${String(ratio)} pressureBudget`).toBeGreaterThan(0)
        expect(spec.thresholdTokens, `${model.label}@${String(ratio)} threshold <= pressure`).toBeLessThanOrEqual(
          spec.pressureBudgetTokens,
        )
        expect(spec.retainRatio, `${model.label}@${String(ratio)} retainRatio < thresholdRatio`).toBeLessThan(
          spec.thresholdRatio,
        )
        expect(spec.retainTokens, `${model.label}@${String(ratio)} retainTokens >= 0`).toBeGreaterThanOrEqual(0)
        expect(spec.retainTokens, `${model.label}@${String(ratio)} retainTokens < thresholdTokens`).toBeLessThan(
          spec.thresholdTokens,
        )
        expect(spec.maxTokens, `${model.label}@${String(ratio)} maxTokens`).toBeGreaterThan(0)
        expect(spec.maxTokens, `${model.label}@${String(ratio)} maxTokens <= W/4`).toBeLessThanOrEqual(
          Math.floor(model.contextWindow * 0.25),
        )
      }
    }
  })

  it('preserves full 65,536 headroom on 1M models and scales smoothly on 64k/128k models', () => {
    const deepseek1m30 = resolveAdaptiveCompactSpec({
      target: { provider: 'deepseek-official', model: 'deepseek-flash' },
      contextWindow: 1_048_576,
      reservedCompletionTokens: 256_000,
      thresholdRatio: 0.3,
    })
    expect(deepseek1m30.effectiveHeadroomTokens).toBe(65_536)
    expect(deepseek1m30.pressureBudgetTokens).toBe(727_040)
    expect(deepseek1m30.thresholdTokens).toBe(314_572)
    expect(deepseek1m30.retainRatio).toBe(0.12)
    expect(deepseek1m30.retainTokens).toBe(95_109)

    const deepseek1m80 = resolveAdaptiveCompactSpec({
      target: { provider: 'deepseek-official', model: 'deepseek-flash' },
      contextWindow: 1_048_576,
      reservedCompletionTokens: 256_000,
      thresholdRatio: 0.8,
    })
    expect(deepseek1m80.retainRatio).toBe(0.16)
    expect(deepseek1m80.thresholdTokens).toBe(727_040)

    const model64k15 = resolveAdaptiveCompactSpec({
      target: { provider: 'ollama', model: 'qwen-64k' },
      contextWindow: 65_536,
      reservedCompletionTokens: 8_192,
      thresholdRatio: 0.15,
    })
    expect(model64k15.effectiveHeadroomTokens).toBe(8_601)
    expect(model64k15.pressureBudgetTokens).toBe(48_743)
    expect(model64k15.thresholdTokens).toBe(9_830)
    expect(model64k15.retainRatio).toBe(0.06)
    expect(model64k15.retainTokens).toBeLessThan(model64k15.thresholdTokens)

    expect(computeAdaptiveRetainRatio(0.15)).toBe(0.06)
    expect(computeAdaptiveSummaryMaxTokens(65_536)).toBe(16_384)
    expect(computeAdaptiveSummaryMaxTokens(32_768)).toBe(8_192)
  })

  it('throws AdaptivePressureConfigError on invalid window or negative reserved output', () => {
    expect(() =>
      resolveAdaptiveCompactSpec({
        target: { provider: 'mock', model: 'bad' },
        contextWindow: 0,
        reservedCompletionTokens: 0,
        thresholdRatio: 0.3,
      }),
    ).toThrow(AdaptivePressureConfigError)

    expect(() =>
      resolveAdaptiveCompactSpec({
        target: { provider: 'mock', model: 'bad' },
        contextWindow: 128_000,
        reservedCompletionTokens: -1,
        thresholdRatio: 0.3,
      }),
    ).toThrow(AdaptivePressureConfigError)
  })
})

interface MockSessionNode {
  readonly seq: SessionSeq
  readonly type: 'system/message' | 'user/message' | 'assistant/message'
  readonly tokens: number
}

function createFakeAgentAndMeter(options: {
  readonly provider: string
  readonly model: string
  readonly nodes: readonly MockSessionNode[]
}): {
  readonly agent: Agent
  readonly measurement: TokenMeasurement
} {
  const header: EpochHeader = {
    version: 1,
    config: { provider: options.provider, model: options.model },
  } as unknown as EpochHeader

  const eventsBySeq = new Map<number, { readonly seq: SessionSeq; readonly type: string; readonly data: unknown }>()
  for (const node of options.nodes) {
    eventsBySeq.set(Number(node.seq), {
      seq: node.seq,
      type: node.type,
      data:
        node.type === 'assistant/message'
          ? { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }
          : { role: node.type === 'system/message' ? 'system' : 'user', content: [{ type: 'text', text: 'hi' }] },
    })
  }

  const surfaceNodes = options.nodes.map(n => n.seq)
  const session = {
    id: 'sess_test_compaction',
    seq: surfaceNodes.length,
    surface: {
      nodes: surfaceNodes,
      replaceGeneration: 0,
    },
    requestHeader: () => header,
    eventAt: (seq: SessionSeq) => eventsBySeq.get(Number(seq)),
    deriveEventMessage: (ev: { data: unknown }) => ev.data,
  } as unknown as Session

  const totalTokens = options.nodes.reduce((sum, n) => sum + n.tokens, 0)
  const measurement = {
    totalTokens,
    nodes: options.nodes.map(n => ({
      seq: n.seq,
      tokens: n.tokens,
      heuristicTokens: n.tokens,
    })),
  } as unknown as TokenMeasurement

  const agent = {
    id: 'sess_test_compaction',
    session,
    options: { provider: options.provider, model: options.model },
  } as unknown as Agent

  return { agent, measurement }
}

describe('ApsisCompactionEngine Live Threshold Hot-Update & Preset Compatibility', () => {
  it('mounts cleanly with thresholdRatio=0.15 and reacts live when apsisCoreInfra threshold changes mid-session without reload', async () => {
    const ctx = new Context()
    let liveRatio = 0.5
    let modelWindow = 100_000
    let modelDefaultMaxTokens = 16_384

    const nodes: MockSessionNode[] = [
      { seq: SessionSeq(0), type: 'system/message', tokens: 2_000 },
      { seq: SessionSeq(1), type: 'user/message', tokens: 10_000 },
      { seq: SessionSeq(2), type: 'assistant/message', tokens: 10_000 },
      { seq: SessionSeq(3), type: 'user/message', tokens: 8_000 },
      { seq: SessionSeq(4), type: 'assistant/message', tokens: 5_000 },
    ]
    // Total = 35,000 tokens (35% of 100k window)
    const { agent, measurement } = createFakeAgentAndMeter({
      provider: 'mock',
      model: 'mock-100k',
      nodes,
    })

    let currentTotalTokens = measurement.totalTokens
    const measureFn = vi.fn(() => ({
      ...measurement,
      totalTokens: currentTotalTokens,
    }))

    ctx.provide('llm', {
      resolveModelInfo: async () => ({
        context: { contextWindow: modelWindow },
        defaultMaxTokens: modelDefaultMaxTokens,
      }),
    } as never)
    ctx.provide('tokenMeter', {
      measure: measureFn,
    } as never)
    ctx.provide('sessions', {} as never)
    ctx.provide('sessionProjections', {
      register: async () => ({ stateOf: () => null }),
    } as never)
    ctx.provide('apsisCoreInfra', {
      getAutoCompactionThresholdRatio: () => liveRatio,
    } as never)

    // Verify load succeeds even if initial static config passes thresholdRatio=0.15 (would throw on upstream dsh-compaction-basic!)
    const engine = new ApsisCompactionEngine(ctx, { thresholdRatio: 0.15 })
    const compactRegionSpy = vi
      .spyOn(engine, 'compactRegion')
      .mockImplementation(async (start, end): Promise<CompactionResult> => {
        currentTotalTokens = 4_000
        return {
          compactionId: 'cmp_live_1' as CompactionResult['compactionId'],
          startSeq: SessionSeq(10),
          summarySeq: SessionSeq(11),
          endSeq: SessionSeq(12),
          summary: [{ type: 'text', text: 'summary' }],
          shadowedRange: { start, end },
          shadowedSeqs: [start, end],
          shadowedTokenCount: 23_000,
        }
      })

    const controller = new AbortController()

    // 1. Live threshold = 50% (50k) > 35k tokens -> NO compaction
    expect(engine.getLiveThresholdRatio({ provider: 'mock', model: 'mock-100k' })).toBe(0.5)
    const first = await engine.compactIfNeeded(agent, 'pressure', controller.signal)
    expect(first).toBeNull()
    expect(compactRegionSpy).not.toHaveBeenCalled()

    // 2. User drags Settings slider down to 30% (30k) mid-session -> SAME engine immediately triggers compaction!
    liveRatio = 0.3
    expect(engine.getLiveThresholdRatio({ provider: 'mock', model: 'mock-100k' })).toBe(0.3)
    const second = await engine.compactIfNeeded(agent, 'pressure', controller.signal)
    expect(second).not.toBeNull()
    expect(compactRegionSpy).toHaveBeenCalledTimes(1)
    // System message at seq 0 must be preserved -> compacted range starts at seq 1
    expect(compactRegionSpy.mock.calls[0]?.[0]).toBe(SessionSeq(1))

    // 3. Switch to 64k model with live threshold = 15% (9,830 tokens) -> compacts cleanly without TargetPressureConfigError!
    modelWindow = 65_536
    modelDefaultMaxTokens = 8_192
    liveRatio = 0.15
    currentTotalTokens = 15_000
    const third = await engine.compactIfNeeded(agent, 'pressure', controller.signal)
    expect(third).not.toBeNull()
    expect(compactRegionSpy).toHaveBeenCalledTimes(2)

    await ctx.fiber.dispose()
  })

  it('respects explicit per-model modelPolicies thresholdRatio overrides including values outside [0.15, 0.85]', async () => {
    const ctx = new Context()
    const liveVol: Volatile<number> = { get: () => 0.3 }
    ctx.provide('llm', {} as never)
    ctx.provide('tokenMeter', {} as never)
    ctx.provide('sessions', {} as never)
    ctx.provide('sessionProjections', {
      register: async () => ({ stateOf: () => null }),
    } as never)
    ctx.provide('apsisCoreInfra', {
      getAutoCompactionThresholdRatio: () => liveVol.get(),
    } as never)

    const engine = new ApsisCompactionEngine(ctx, {
      modelPolicies: [
        { provider: 'special', model: 'pinned-mid', thresholdRatio: 0.65 },
        { provider: 'special', model: 'pinned-low', thresholdRatio: 0.1 },
        { provider: 'special', model: 'pinned-high', thresholdRatio: 0.9 },
      ],
    })

    expect(engine.getLiveThresholdRatio({ provider: 'special', model: 'pinned-mid' })).toBe(0.65)
    expect(engine.getLiveThresholdRatio({ provider: 'special', model: 'pinned-low' })).toBe(0.1)
    expect(engine.getLiveThresholdRatio({ provider: 'special', model: 'pinned-high' })).toBe(0.9)
    expect(engine.getLiveThresholdRatio({ provider: 'other', model: 'default-model' })).toBe(0.3)

    const lowSpec = engine.resolveLiveCompactSpec(
      { provider: 'special', model: 'pinned-low' },
      200_000,
      16_384,
    )
    expect(lowSpec.thresholdRatio).toBe(0.1)
    expect(lowSpec.retainRatio).toBeLessThan(0.1)
    expect(lowSpec.retainTokens).toBeLessThan(lowSpec.thresholdTokens)

    const highSpec = engine.resolveLiveCompactSpec(
      { provider: 'special', model: 'pinned-high' },
      1_048_576,
      65_536,
    )
    expect(highSpec.thresholdRatio).toBe(0.9)
    expect(highSpec.thresholdTokens).toBeLessThanOrEqual(highSpec.pressureBudgetTokens)

    await ctx.fiber.dispose()
  })

  it('caps summarization LLM request maxTokens adaptively for <64k models and oversized policies', async () => {
    const ctx = new Context()
    const capturedStreamOptions: Array<{ readonly maxTokens?: number; readonly model?: string }> = []
    let windowSize = 32_768

    ctx.provide('llm', {
      resolveModelInfo: async () => ({
        context: { contextWindow: windowSize },
        defaultMaxTokens: 8_192,
      }),
      stream: async function* (options: { readonly maxTokens?: number; readonly model?: string }) {
        capturedStreamOptions.push({ maxTokens: options.maxTokens, model: options.model })
        yield { type: 'text-delta', index: 0, text: 'Condensed conversation summary.' }
        yield { type: 'finish', reason: 'stop', usage: { inputTokens: 100, outputTokens: 20 } }
      },
    } as never)
    ctx.provide('tokenMeter', {} as never)
    ctx.provide('sessions', {} as never)
    ctx.provide('sessionProjections', {
      register: async () => ({ stateOf: () => null }),
    } as never)

    const engine = new ApsisCompactionEngine(ctx, {
      maxTokens: 65_536,
      modelPolicies: [{ provider: 'local', model: 'small-32k', maxTokens: 32_000 }],
    })

    const { agent } = createFakeAgentAndMeter({
      provider: 'local',
      model: 'small-32k',
      nodes: [
        { seq: SessionSeq(0), type: 'user/message', tokens: 1_000 },
        { seq: SessionSeq(1), type: 'assistant/message', tokens: 1_000 },
      ],
    })
    ;(agent.session as unknown as { toolHistory: () => unknown[] }).toolHistory = () => []

    // 1. 32k model with policy maxTokens=32,000 -> adaptively capped to floor(32_768 * 0.25) = 8,192
    const summarizeFn = (
      engine as unknown as {
        summarize(
          input: { readonly messages: readonly unknown[] },
          owner: Agent,
          signal?: AbortSignal,
        ): Promise<{ readonly summary: readonly { readonly text: string }[] }>
      }
    ).summarize.bind(engine)

    const res32k = await summarizeFn(
      { messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] },
      agent,
    )
    expect(res32k.summary[0]?.text).toContain('Condensed conversation summary')
    expect(capturedStreamOptions[0]?.maxTokens).toBe(8_192)

    // 2. 64k model with top-level oversized maxTokens=65,536 -> adaptively capped to floor(65_536 * 0.25) = 16,384
    windowSize = 65_536
    const { agent: agent64k } = createFakeAgentAndMeter({
      provider: 'local',
      model: 'std-64k',
      nodes: [{ seq: SessionSeq(0), type: 'user/message', tokens: 1_000 }],
    })
    ;(agent64k.session as unknown as { toolHistory: () => unknown[] }).toolHistory = () => []

    await summarizeFn(
      { messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] },
      agent64k,
    )
    expect(capturedStreamOptions[1]?.maxTokens).toBe(16_384)

    await ctx.fiber.dispose()
  })

  it('mounts standalone with only llm, tokenMeter, and sessions (no sessionProjections required) (#16)', async () => {
    const ctx = new Context()
    ctx.provide('llm', {} as never)
    ctx.provide('tokenMeter', {} as never)
    ctx.provide('sessions', {} as never)

    await ctx.plugin(ApsisCompactionEngine, {})
    expect(ctx.get('compaction')).toBeInstanceOf(ApsisCompactionEngine)

    await ctx.fiber.dispose()
  })

  it('loads policy-only retainRatio=0.4 without thresholdRatio and honors empty summarization override (#10)', async () => {
    const ctx = new Context()
    const capturedStreamOptions: Array<{
      readonly provider?: string
      readonly model?: string
      readonly maxTokens?: number
    }> = []

    ctx.provide('llm', {
      resolveModelInfo: async (_provider: string, model: string) => ({
        context: { contextWindow: model === 'small-32k' ? 32_768 : 1_048_576 },
        defaultMaxTokens: model === 'small-32k' ? 8_192 : 65_536,
      }),
      stream: async function* (options: {
        readonly provider?: string
        readonly model?: string
        readonly maxTokens?: number
      }) {
        capturedStreamOptions.push({
          provider: options.provider,
          model: options.model,
          maxTokens: options.maxTokens,
        })
        yield { type: 'text-delta', index: 0, text: 'Summary ok.' }
        yield { type: 'finish', reason: 'stop', usage: { inputTokens: 10, outputTokens: 5 } }
      },
    } as never)
    ctx.provide('tokenMeter', {} as never)
    ctx.provide('sessions', {} as never)

    // (a) Per-model retainRatio=0.4 without thresholdRatio must NOT reject plugin load
    // (b) Explicit empty summarizationProvider/Model must clear global 1M summary target and cap for 32k session model
    const engine = new ApsisCompactionEngine(ctx, {
      summarizationProvider: 'global-prov',
      summarizationModel: 'global-1m',
      maxTokens: 65_536,
      modelPolicies: [
        {
          provider: 'local',
          model: 'small-32k',
          retainRatio: 0.4,
          summarizationProvider: '',
          summarizationModel: '',
        },
      ],
    })

    const specAt30 = engine.resolveLiveCompactSpec(
      { provider: 'local', model: 'small-32k' },
      32_768,
      8_192,
    )
    expect(specAt30.retainRatio).toBeLessThan(specAt30.thresholdRatio)

    const { agent } = createFakeAgentAndMeter({
      provider: 'local',
      model: 'small-32k',
      nodes: [{ seq: SessionSeq(0), type: 'user/message', tokens: 1_000 }],
    })
    ;(agent.session as unknown as { toolHistory: () => unknown[] }).toolHistory = () => []

    const summarizeFn = (
      engine as unknown as {
        summarize(
          input: { readonly messages: readonly unknown[] },
          owner: Agent,
          signal?: AbortSignal,
        ): Promise<unknown>
      }
    ).summarize.bind(engine)

    await summarizeFn(
      { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
      agent,
    )
    expect(capturedStreamOptions[0]).toEqual({
      provider: 'local',
      model: 'small-32k',
      maxTokens: 8_192,
    })

    await ctx.fiber.dispose()
  })

  it('clamps oversized adapter default maxTokens on outbound agent/request to match compaction math (#5) and gates model switch on usable capacity (#11)', async () => {
    const ctx = new Context()
    let targetWindow = 65_536
    let targetDefaultMax = 128_000
    let measuredTokens = 40_000

    ctx.provide('llm', {
      resolveModelInfo: async () => ({
        context: { contextWindow: targetWindow },
        defaultMaxTokens: targetDefaultMax,
      }),
    } as never)
    ctx.provide('tokenMeter', {
      measure: () => ({
        totalTokens: measuredTokens,
        nodes: [{ seq: SessionSeq(0), tokens: measuredTokens, heuristicTokens: measuredTokens }],
      }),
    } as never)
    ctx.provide('sessions', {} as never)
    ctx.provide('apsisCoreInfra', {
      getAutoCompactionThresholdRatio: () => 0.3,
    } as never)

    const engine = new ApsisCompactionEngine(ctx, {})
    const { agent } = createFakeAgentAndMeter({
      provider: 'prov-1m',
      model: 'big-1m',
      nodes: [{ seq: SessionSeq(0), type: 'user/message', tokens: 40_000 }],
    })

    const signal = new AbortController().signal

    // #5: 65,536 window + 128,000 adapter default -> outbound agent/request clamps maxTokens to 16,384, matching compaction spec
    const clampedSpec = engine.resolveLiveCompactSpec(
      { provider: 'prov-64k', model: 'small-64k' },
      65_536,
      128_000,
    )
    expect(clampedSpec.effectiveReservedCompletionTokens).toBe(16_384)
    const outboundSameModel = await (
      ctx as unknown as {
        waterfall(
          name: string,
          payload: { agent: Agent; signal: AbortSignal },
          fallback: () => Promise<{ provider: string; model: string; maxTokens?: number }>,
        ): Promise<{ provider: string; model: string; maxTokens?: number }>
      }
    ).waterfall('agent/request', { agent, signal }, async () => ({
      provider: 'prov-1m',
      model: 'big-1m',
    }))
    expect(outboundSameModel.maxTokens).toBe(16_384)

    // #11: Switch to 128k target (reserved 8,192 -> 30% threshold = 38,400, usable pressureBudget = 101,837)
    // Single 40k uncompactable user message exceeds 30% auto-threshold but fits usable capacity -> MUST succeed!
    targetWindow = 128_000
    targetDefaultMax = 8_192
    measuredTokens = 40_000
    const switchedOk = await (
      ctx as unknown as {
        waterfall(
          name: string,
          payload: { agent: Agent; signal: AbortSignal },
          fallback: () => Promise<{ provider: string; model: string; maxTokens?: number }>,
        ): Promise<{ provider: string; model: string; maxTokens?: number }>
      }
    ).waterfall('agent/request', { agent, signal }, async () => ({
      provider: 'prov-128k',
      model: 'target-128k',
    }))
    expect(switchedOk.model).toBe('target-128k')
    expect(switchedOk.maxTokens).toBeUndefined()

    // #11: Single 110k uncompactable message exceeds 128k usable pressureBudget (101,837) -> MUST reject switch!
    measuredTokens = 110_000
    await expect(
      (
        ctx as unknown as {
          waterfall(
            name: string,
            payload: { agent: Agent; signal: AbortSignal },
            fallback: () => Promise<{ provider: string; model: string; maxTokens?: number }>,
          ): Promise<{ provider: string; model: string; maxTokens?: number }>
        }
      ).waterfall('agent/request', { agent, signal }, async () => ({
        provider: 'prov-128k',
        model: 'target-128k',
      })),
    ).rejects.toThrow(/Cannot switch to prov-128k\/target-128k/)

    await ctx.fiber.dispose()
  })
})
