import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { checkSessionLog, SESSION_FORMAT_VERSION, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { describe, expect, it } from 'vitest'
import { turnVersionsProjectionDefinition as turns } from '../src/turn-versions.js'
import {
  applyBalanceEvent, balanceProjection, BALANCE_KEY, createBalanceTracker,
  insufficientBalance, officialBilling, type DeepSeekRoutes,
} from '../src/deepseek-balance.js'

const key = 'deepseek-official'
const account = 'deepseek-account'
const official = 'https://api.deepseek.com/anthropic/v1/messages'
const error = { code: 'QUOTA', status: 402, message: 'Insufficient Balance' }

function routes(endpoint = official): DeepSeekRoutes {
  return {
    routeKind: provider => provider === account ? 'account' : 'api-key',
    candidates({ billing, destination }) {
      expect(destination.url).toBe(official)
      return [{ kind: billing, endpoint }]
    },
  }
}

function step() {
  const id = SessionId('apsis-balance-test')
  const log = checkSessionLog(id, {
    version: SESSION_FORMAT_VERSION, id, cwd: process.cwd(), createdAt: Date.now(), isSeeded: false,
  }, undefined, undefined, 'snapshot')
  const data = new ArraySessionData(log, new MemorySessionDataService(new Context()))
  return { agent: { session: Session.fromData(data, { mode: 'create' }) }, turn: 1, step: 1 }
}

function end(code: string, status = 402, turn = 1): SessionEvent {
  return {
    type: 'turn/end', seq: 53, time: 100,
    data: { turn, reason: { kind: 'error', error: { ...error, code, status } } },
  } as SessionEvent
}

describe('DeepSeek balance evidence', () => {
  it.each([
    [key, 'api-key', 'QUOTA'],
    [account, 'account', 'ACCOUNT_QUOTA'],
  ] as const)('records minimal evidence for %s and waits for the matching failure', (provider, billing, code) => {
    const tracker = createBalanceTracker(routes)
    const req = step()
    tracker.begin(req, provider)
    const failure = { ...error, code, message: 'arbitrary upstream details must not be copied' }
    tracker.failed({ ...req, provider, failure })
    tracker.failed({ ...req, provider, failure })
    const events = req.agent.session.snapshotEvents()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: BALANCE_KEY, ignorable: true })
    expect(events[0]!.data).toEqual({ turn: 1, billing })
    const pending = events.reduce(applyBalanceEvent, balanceProjection.init())
    expect(balanceProjection.wire.view(pending)).toBeNull()
    expect(applyBalanceEvent(pending, end(code, 429))).toBeNull()
    expect(applyBalanceEvent(pending, end(code, 402, 2))).toBeNull()
    const confirmed = applyBalanceEvent(pending, end(code))
    expect(balanceProjection.wire.view(confirmed)).toEqual({ turn: 1, endSeq: 53, billing })
    for (const type of ['turn/start', 'step/start', 'user/message', 'assistant/attempt', 'assistant/message']) {
      expect(applyBalanceEvent(confirmed, { type } as SessionEvent)).toBeNull()
    }
    expect(applyBalanceEvent(null, end(code))).toBeNull()
  })

  it('folds only the retried empty error without editing the prompt or creating an answer version', () => {
    const { session } = step().agent
    const initial = turns.init(session.header, 0 as Parameters<typeof turns.init>[1])
    const started = turns.apply(initial, { type: 'turn/start', data: { turn: 1 } } as SessionEvent)
    const closed = turns.apply(started, end('QUOTA'))
    function wake(retryEmptyTurn?: number) {
      return {
        type: 'agent/inbox/spliced', data: {
          target: 'next-turn', start: 0,
          inserted: [{ source: { kind: 'apsis:regenerate-sentinel', retryEmptyTurn }, content: [] }],
        },
      } as unknown as SessionEvent
    }
    expect(turns.apply(closed, wake()).supersededTurns).toEqual([])
    expect(turns.apply(started, wake(1)).supersededTurns).toEqual([])
    expect(turns.apply(closed, wake(2)).supersededTurns).toEqual([])
    const retried = turns.apply(closed, wake(1))
    expect(retried.view.supersededTurns).toEqual([1])
    expect(retried.view.versions).toEqual([])
    expect(retried.durableEditedPrompts).toEqual({})
    expect(turns.apply(retried, wake(1)).supersededTurns).toEqual([1])
  })

  it('does not infer billing from a model name, a relay, an unresolved deployment or an account mismatch', () => {
    for (const provider of ['deepseek', 'openrouter', 'deepseek-official-proxy', 'openai', 'deepseek-v4']) {
      expect(officialBilling(provider, routes())).toBeUndefined()
    }
    for (const provider of [key, account]) {
      for (const endpoint of ['https://relay.invalid', 'https://api.deepseek.com.invalid', 'http://api.deepseek.com']) {
        expect(officialBilling(provider, routes(endpoint))).toBeUndefined()
      }
      expect(officialBilling(provider, undefined)).toBeUndefined()
      expect(officialBilling(provider, { ...routes(), candidates: () => [] })).toBeUndefined()
    }
    expect(officialBilling(account, { ...routes(), routeKind: () => 'api-key' })).toBeUndefined()
  })

  it('ignores generic quota, rate limits and non-DeepSeek error shapes', () => {
    expect(insufficientBalance('api-key', { code: 'QUOTA', message: '余额不足' })).toBe(true)
    expect(insufficientBalance('account', { code: 'ACCOUNT_QUOTA', message: 'Insufficient Balance' })).toBe(true)
    for (const failure of [
      { ...error, status: 429 },
      { ...error, code: 'ACCOUNT_QUOTA' },
      { ...error, code: 'RATE_LIMIT' },
      { code: 'QUOTA', message: 'quota exhausted' },
      { code: 'QUOTA', message: '402: unexpected' },
    ]) expect(insufficientBalance('api-key', failure)).toBe(false)
  })

  it('rejects changed deployment, provider swap, stale step, cross-session and superseded attempts', () => {
    let deployment = routes()
    const tracker = createBalanceTracker(() => deployment)
    const req = step()
    const fail = { ...req, provider: key, failure: error }
    tracker.begin(req, key)
    tracker.failed({ ...fail, agent: step().agent })
    tracker.failed({ ...fail, step: 2 })
    deployment = routes('https://relay.invalid')
    tracker.failed(fail)
    tracker.begin(req, key)
    deployment = routes()
    tracker.failed(fail)
    tracker.begin(req, key)
    tracker.failed({ ...fail, provider: account })
    tracker.begin(req, key)
    tracker.begin({ ...req, step: 2 }, 'openrouter')
    tracker.failed(fail)
    expect(req.agent.session.snapshotEvents()).toHaveLength(0)
  })
})
