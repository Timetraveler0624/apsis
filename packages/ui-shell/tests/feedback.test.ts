import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { cleanReport } from '@apsis-ai/core-infra/feedback-shared'
import { createShellTranslator } from '../src/client/i18n.js'
import { githubIssue } from '../src/client/feedback/report.js'
import {
  ApsisFeedbackCommandIcon,
  parseFeedbackCommand,
  registerFeedbackTrigger,
  watchFeedbackDrafts,
} from '../src/client/feedback/entries.js'
import {
  installApsisLegacyCommandMenuFilter,
  type InputTriggerSourceLike,
} from '../src/client/chat/register-btw-trigger.js'

describe('Feedback input and draft lifecycle', () => {
  it('binds late, claims blank/regular/group sessions without a message, and releases stale chips', async () => {
    const open = vi.fn()
    const remove = vi.fn()
    const disposeScope = vi.fn()
    let bind!: (child: unknown) => void
    let source!: InputTriggerSourceLike
    const t = createShellTranslator('zh')
    const dispose = registerFeedbackTrigger({
      get: key => key === 'sessions' ? {
        list: { getSnapshot: () => ({ byId: { child: { origin: 'subagent' }, room: { origin: 'group' } } }) },
      } : undefined,
      inject(deps, fn) {
        expect(deps).toEqual(['inputTriggers'])
        bind = fn
        return { dispose: disposeScope }
      },
    }, open, t)
    expect(source).toBeUndefined()
    bind({ effect: (init: () => void) => init(), get: () => ({
      registerSource(value: InputTriggerSourceLike) { source = value; return remove },
    }) })
    const signal = new AbortController().signal
    const query = { position: 'leading', query: 'feed' }
    for (const sessionId of ['', 'main', 'room']) {
      const session = { sessionId, blank: !sessionId }
      const candidates = await source.candidates(session, query)
      expect(source.order).toBe(1)
      expect(candidates).toEqual([{
        name: 'feedback',
        label: '反馈',
        description: t('feedback.command'),
        hint: t('feedback.hint'),
        icon: ApsisFeedbackCommandIcon,
      }])
      expect(source.onPick({ candidate: candidates[0]!, session })).toEqual({ text: '' })
      expect(open).toHaveBeenLastCalledWith({ source: 'slash', sessionId, description: '' })
      expect(source.matchSpace!(session, '/feedback')).toHaveProperty('claim')
      const matched = await source.matchEnter!(session, '/feedback', signal)
      if (!matched || matched === 'handled') throw new Error('Expected a claim')
      expect(await matched.claim.submit('')).toEqual({ kind: 'success' })
      expect(open).toHaveBeenLastCalledWith({ source: 'slash', sessionId, description: '' })
      const claim = await source.matchClaim!(session, '/feedback', signal)
      await claim!.submit('prefill')
      expect(open).toHaveBeenLastCalledWith({ source: 'slash', sessionId, description: 'prefill' })
    }
    const child = { sessionId: 'child' }
    expect(await source.candidates(child, query)).toEqual([])
    expect(source.matchSpace!(child, '/feedback')).toBeUndefined()
    await expect(source.matchEnter!(child, '/feedback', signal)).rejects.toThrow(t('feedback.subagent'))
    expect(parseFeedbackCommand('/feedback-more')).toBeUndefined()
    expect(parseFeedbackCommand('/feedback  one\ntwo')).toBe('one\ntwo')
    const stale = await source.matchClaim!({ sessionId: 'main' }, '/feedback', signal)
    dispose()
    dispose()
    expect(remove).toHaveBeenCalledOnce()
    expect(disposeScope).toHaveBeenCalledOnce()
    expect((await stale!.submit('ignore')).kind).toBe('error')
    expect(open).toHaveBeenCalledTimes(9)
  })

  it('waits for the matching foreground session, ignores expired and replayed SSE drafts, detaches both subscriptions', () => {
    const open = vi.fn()
    const listeners = new Set<() => void>()
    const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
    const notify = () => listeners.forEach(fn => fn())
    const draft = { sessionId: 'one', id: 'd1', expiresAt: Date.now() + 60000, category: 'ux' as const, title: 'Lag', description: 'sk-private' }
    let active = 'two'
    const off = watchFeedbackDrafts({ subscribe, getSnapshot: () => ({ drafts: [draft] }) },
      { subscribe: fn => subscribe(() => fn()) }, () => active, open, new Set())
    expect(open).not.toHaveBeenCalled()
    active = 's_one'
    notify()
    notify()
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ description: '[REDACTED]', source: 'assistant-draft' }))
    draft.id = 'd2'
    draft.expiresAt = 1
    notify()
    off()
    expect(open).toHaveBeenCalledOnce()
    expect(listeners.size).toBe(0)
  })

  it('bounds encoded GitHub URLs without cutting a Unicode code point or exposing contact details', () => {
    const report = cleanReport({
      source: 'settings', category: 'ux', title: '界面', description: '✅ 🌊'.repeat(1400),
      contact: 'private@example.invalid', includeDiagnostics: true,
      diagnostics: { platform: 'win32', arch: 'x64', appVersion: '1', locale: 'zh', uiMode: 'apsis', modelProvider: 'example' },
    })
    const link = githubIssue(report)
    expect(link.shortened).toBe(true)
    expect(link.url.length).toBeLessThanOrEqual(6000)
    const url = new URL(link.url)
    expect(url.pathname).toBe('/Timetraveler0624/apsis/issues/new')
    expect(url.searchParams.get('body')).toContain('modelProvider')
    expect(url.searchParams.get('body')).not.toMatch(/private|�/)
    expect(githubIssue({ ...report, includeDiagnostics: false }).url).not.toContain('modelProvider')
  })

  it('hides legacy CLI commands from the Apsis slash menu and restores cleanly on teardown', async () => {
    class MockCommandUi {
      async candidates() {
        return [
          { name: 'compact', label: '压缩', section: '指令' },
          { name: 'agent', description: 'legacy cli' },
          { name: 'group', description: 'legacy cli' },
          { name: 'memory', description: 'legacy cli' },
          { name: 'mode', description: 'legacy cli' },
          { name: 'ui-mode', label: '切换到原生界面' },
        ]
      }
    }
    const commandUi = new MockCommandUi()
    let bind!: (child: unknown) => void
    const disposeScope = vi.fn()
    const dispose = installApsisLegacyCommandMenuFilter({
      inject(deps, fn) {
        expect(deps).toEqual(['commandUi'])
        bind = fn
        return { dispose: disposeScope }
      },
    })
    bind({
      effect: (init: () => () => void) => init(),
      get: (key: string) => (key === 'commandUi' ? commandUi : undefined),
    })

    const filtered = await commandUi.candidates()
    expect(filtered.map(item => item.name)).toEqual(['compact', 'ui-mode'])

    dispose()
    expect(disposeScope).toHaveBeenCalledOnce()
    expect(Object.prototype.hasOwnProperty.call(commandUi, 'candidates')).toBe(false)
    const restored = await commandUi.candidates()
    expect(restored.map(item => item.name)).toEqual([
      'compact',
      'agent',
      'group',
      'memory',
      'mode',
      'ui-mode',
    ])
  })

  it('restores real Cordis Service commandUi.candidates cleanly across repeated mount/dispose cycles without wrapper stacking', async () => {
    let baseCalls = 0
    class RealCommandUi extends Service {
      constructor(ctx: Context) {
        super(ctx, 'commandUi' as never, true)
      }
      async candidates() {
        baseCalls += 1
        return [
          { name: 'compact', label: '压缩' },
          { name: 'agent', description: 'legacy cli' },
          { name: 'memory', description: 'legacy cli' },
        ]
      }
    }

    const root = new Context()
    await root.plugin(RealCommandUi)
    try {
      const commandUi = root.get('commandUi' as never) as {
        candidates(): Promise<{ name: string }[]>
      }
      // Verify real Cordis Service proxy returns a fresh wrapper per read, making descriptor checks essential.
      expect(commandUi.candidates).not.toBe(commandUi.candidates)

      for (let cycle = 0; cycle < 3; cycle += 1) {
        const dispose = installApsisLegacyCommandMenuFilter(root as never)
        await new Promise<void>(r => setTimeout(r, 10))
        const filtered = await commandUi.candidates()
        expect(filtered.map(i => i.name)).toEqual(['compact'])
        dispose()
        await new Promise<void>(r => setTimeout(r, 10))
        expect(Object.prototype.hasOwnProperty.call(commandUi, 'candidates')).toBe(false)
        const restored = await commandUi.candidates()
        expect(restored.map(i => i.name)).toEqual(['compact', 'agent', 'memory'])
      }
      expect(baseCalls).toBe(6)
    } finally {
      await root.fiber.dispose()
    }
  })
})
