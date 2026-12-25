import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  checkSessionLog,
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { describe, expect, it } from 'vitest'
import { APSIS_CHAT_ALLOWED_TOOL_NAMES } from '../src/chat-skills.js'
import {
  computeTurnVersionsSummaryFromEvents,
  isOrdinaryUserSurfaceEvent,
} from '../src/turn-versions.js'

const sharedTestSessionData = new MemorySessionDataService(new Context())

function makeSession(id: string): Session {
  const sid = SessionId(id)
  return Session.fromData(
    new ArraySessionData(
      checkSessionLog(
        sid,
        {
          version: SESSION_FORMAT_VERSION,
          id: sid,
          createdAt: Date.now(),
          isSeeded: false,
        },
        undefined,
        undefined,
        'snapshot',
      ),
      sharedTestSessionData,
    ),
    { mode: 'create' },
  )
}

describe('Step 5B turn-versions trigger source exclusion', () => {
  it('excludes apsis:trigger-wake and apsis:trigger-stateless-anchor from isOrdinaryUserSurfaceEvent', () => {
    const session = makeSession('trigger-turn-versions-1')

    const ordinary = session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'Real human prompt' }],
        source: { kind: 'user' },
      }),
      { surfaceOp: 'append' },
    )

    const wake = session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: '[SYSTEM WAKE] Heartbeat check' }],
        source: {
          kind: 'apsis:trigger-wake',
          ruleId: 'hb-1',
          runId: 'run-1',
          wakeKind: 'heartbeat',
        } as unknown as { kind: 'user' },
      }),
      { surfaceOp: 'append' },
    )

    const anchor = session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: '[STATELESS ANCHOR] Task spec' }],
        source: {
          kind: 'apsis:trigger-stateless-anchor',
          ruleId: 'probe-1',
          runId: 'run-2',
        } as unknown as { kind: 'user' },
      }),
      {
        surfaceOp: { op: 'replace', startSeq: ordinary.seq, endSeq: wake.seq },
        sourceEventSeqs: [ordinary.seq, wake.seq],
      },
    )

    expect(isOrdinaryUserSurfaceEvent(ordinary)).toBe(true)
    expect(isOrdinaryUserSurfaceEvent(wake)).toBe(false)
    expect(isOrdinaryUserSurfaceEvent(anchor)).toBe(false)
  })

  it('does not mark prior assistant turns as superseded when apsis:trigger-stateless-anchor replaces surface range', () => {
    const session = makeSession('trigger-turn-versions-2')

    session.append('turn/start', { turn: 1 })
    const wake1 = session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'Scheduled trigger run 1' }],
        source: { kind: 'apsis:trigger-wake', ruleId: 'rule-1', runId: 'run-1' } as unknown as {
          kind: 'user'
        },
      }),
      { surfaceOp: 'append' },
    )
    const asst1 = session.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'Checked status; all clear.' }],
        }),
        stream: [],
      },
      { surfaceOp: 'append' },
    )
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Run 2 replaces prior surface nodes with a stateless anchor before waking
    session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'Stateless compact anchor for run 2' }],
        source: {
          kind: 'apsis:trigger-stateless-anchor',
          ruleId: 'rule-1',
          runId: 'run-2',
        } as unknown as { kind: 'user' },
      }),
      {
        surfaceOp: {
          op: 'replace',
          startSeq: SessionSeq(Number(wake1.seq)),
          endSeq: SessionSeq(Number(asst1.seq)),
        },
        sourceEventSeqs: [wake1.seq, asst1.seq],
      },
    )

    const summary = computeTurnVersionsSummaryFromEvents(session.snapshotEvents())
    expect(summary.supersededTurns).toEqual([])
    expect(summary.versions).toEqual([])
    expect(summary.lastTurnHasTools).toBe(false)
  })

  it('allows trigger_control through apsis-chat tool allowlist for heartbeat sessions', () => {
    expect(APSIS_CHAT_ALLOWED_TOOL_NAMES.has('trigger_control')).toBe(true)
    expect(APSIS_CHAT_ALLOWED_TOOL_NAMES.has('memory_search')).toBe(true)
    expect(APSIS_CHAT_ALLOWED_TOOL_NAMES.has('memory_remember')).toBe(true)
    expect(APSIS_CHAT_ALLOWED_TOOL_NAMES.has('skill')).toBe(true)
  })
})
