import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'

export const BALANCE_KEY = 'plugin:apsis-agent-profile/deepseek-balance' as const
type Billing = 'account' | 'api-key'
interface Evidence {
  readonly turn: number
  readonly billing: Billing
}
type BalanceState = (Evidence & { readonly endSeq?: number }) | null

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    'plugin:apsis-agent-profile/deepseek-balance': Evidence
  }
}

// Only need route metadata. Do not resolve credentials or copy provider messages/URLs into the log.
export interface DeepSeekRoutes {
  routeKind(provider: string): Billing | undefined
  candidates(request: {
    consumer: string
    accepts: Billing[]
    billing: Billing
    route: string
    destination: { url: string }
  }): readonly { kind: Billing; endpoint?: string }[]
}

const OFFICIAL_DESTINATION = 'https://api.deepseek.com/anthropic/v1/messages'

export function officialBilling(provider: string, routes?: DeepSeekRoutes): Billing | undefined {
  const billing = provider === 'deepseek-account' ? 'account'
    : provider === 'deepseek-official' ? 'api-key' : undefined
  if (!billing || routes?.routeKind(provider) !== billing) return
  // DSH rejects an absolute destination whose origin differs from the configured
  // deployment (including environment overrides). An unresolved candidate fails closed.
  const candidates = routes.candidates({
    consumer: 'apsis-agent-profile', accepts: [billing], billing, route: provider,
    destination: { url: OFFICIAL_DESTINATION },
  })
  if (candidates.some(c => c.kind === billing && c.endpoint === OFFICIAL_DESTINATION)) return billing
}

interface Failure {
  readonly code: string
  readonly message: string
  readonly status?: number
}

export function insufficientBalance(billing: Billing, failure: Failure): boolean {
  if (failure.code !== (billing === 'account' ? 'ACCOUNT_QUOTA' : 'QUOTA')) return false
  // https://api-docs.deepseek.com/quick_start/error_codes/ — 429 and generic quota are not 402.
  if (failure.status !== undefined) return failure.status === 402
  return /^(?:insufficient[ _]balance|(?:账户|账号)?余额不足)[.!。！]?$/i.test(failure.message.trim())
}

interface Step {
  readonly agent: { readonly session: Session }
  readonly turn: number
  readonly step: number
}

export function createBalanceTracker(readRoutes: () => DeepSeekRoutes | undefined) {
  const attempts = new WeakMap<Session, Evidence & { step: number }>()
  return {
    begin({ agent, turn, step }: Step, provider: string) {
      attempts.delete(agent.session)
      const billing = officialBilling(provider, readRoutes())
      if (billing) attempts.set(agent.session, { turn, step, billing })
    },
    failed({ agent, turn, step, provider, failure }: Step & { provider: string; failure: Failure }) {
      const attempt = attempts.get(agent.session)
      if (!attempt || attempt.turn !== turn || attempt.step !== step) return
      attempts.delete(agent.session)
      if (!insufficientBalance(attempt.billing, failure)) return
      if (officialBilling(provider, readRoutes()) !== attempt.billing) return
      appendPluginRecord(agent.session, BALANCE_KEY, { turn, billing: attempt.billing })
    },
  }
}

function parseState(value: unknown): BalanceState {
  if (value === null) return null
  const data = value as Partial<NonNullable<BalanceState>>
  if (
    typeof data?.turn !== 'number' || !Number.isSafeInteger(data.turn) || data.turn < 1 ||
    (data.billing !== 'account' && data.billing !== 'api-key') ||
    (data.endSeq !== undefined && (!Number.isSafeInteger(data.endSeq) || data.endSeq < 0))
  ) throw new Error('Invalid balance evidence')
  return value as BalanceState
}

export function applyBalanceEvent(state: BalanceState, event: SessionEvent): BalanceState {
  if (event.type === 'turn/start' || event.type === 'step/start' || event.type === 'user/message' ||
      event.type === 'assistant/message' || event.type === 'assistant/attempt') return null
  if (event.type === 'turn/end') {
    const { turn, reason } = event.data
    if (state?.turn !== turn || state.endSeq !== undefined || reason.kind !== 'error' ||
        !insufficientBalance(state.billing, reason.error)) return null
    return { ...state, endSeq: Number(event.seq) }
  }
  const record = pluginRecordOf(event)
  if (record?.type !== BALANCE_KEY) return state
  try {
    const parsed = parseState(record.data)
    return parsed && parsed.endSeq === undefined ? parsed : null
  } catch {
    return null
  }
}

export const balanceProjection = {
  key: BALANCE_KEY,
  stateVersion: 1,
  stateSchema: { parse: parseState },
  init: (): BalanceState => null,
  apply: applyBalanceEvent,
  wire: {
    viewSchema: { parse: parseState },
    view: (state: BalanceState) => state?.endSeq === undefined ? null : state,
    summary: false,
  },
} as const
