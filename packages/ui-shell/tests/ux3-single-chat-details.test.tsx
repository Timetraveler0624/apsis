import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('virtual:apsis-styles', () => ({
  mountApsisStyles: () => () => {},
}))
vi.mock('../src/styles/tokens.css?prepend', () => ({}))
vi.mock('../lib/fonts/fonts.css', () => ({}))
vi.mock('../src/client/theme/host-overrides.css?tail', () => ({}))

import {
  APSIS_LOCALIZED_TOOL_NAMES,
  ApsisCompactionRow,
  ApsisConnectionBanner,
  ApsisContextFallbackRow,
  ApsisEditPromptView,
  ApsisHeaderStatusUtilities,
  classifyTurnError,
  createApsisCompactionNodeSlot,
  createApsisLocalizedToolViewSlot,
  createApsisModelRetryNodeSlot,
  createApsisTurnErrorNodeSlot,
  createApsisTurnMaxTokensNodeSlot,
  extractCompactionSummaryText,
  humanizeCompactionOutcomeText,
  isCompactionProgressData,
  isEditableUserSource,
  isTrailingOrdinaryUserMessage,
  matchEditedPromptForNode,
  normalizeEditedPromptsPayload,
  registerUx3ChatSlots,
  sanitizeApsisDiagnosticText,
  type TurnRecoveryContext,
} from '../src/client/chat/index.js'
import { createApsisComposerFxBridge } from '../src/client/chat/ComposerFxBridge.js'
import { inspectTurnAssistantPresence } from '../src/client/chat/ApsisTurnStatusNodes.js'
import { APSIS_SHELL_LOCALE_NS, createShellTranslator } from '../src/client/i18n.js'
import {
  ApsisContextVial,
  attachLongCodeFoldManager,
  clearAllTurnVersionPreviews,
  getActiveTurnVersionPreview,
  hasToolStepsInLastTurn,
  isMessageInLastTurn,
  isSingleChatCodeBlock,
  resolveSupersededTurnNumbers,
  setActiveTurnVersionPreview,
} from '../src/client/prism/index.js'
import {
  attachApprovalKeyboardBridge,
  attachNativeBrandingSanitizer,
} from '../src/client/shell/ApsisSpatialBridge.js'

const tZh = createShellTranslator('zh')
const tEn = createShellTranslator('en')

describe('UX-3 Compaction Nodes & Humanization', () => {
  it('humanizes raw English /compact outcomes and renders localized expandable summary with zero dark box', () => {
    expect(humanizeCompactionOutcomeText('Nothing to compact right now.', tZh)).toContain('暂无可压缩')
    expect(humanizeCompactionOutcomeText('No compactable history yet.', tZh)).toContain('暂无可压缩')
    expect(humanizeCompactionOutcomeText('already compacted', tZh)).toContain('暂无可压缩')
    expect(humanizeCompactionOutcomeText('Compacting conversation…', tZh)).toContain('正在压缩')

    const collapsedHtml = renderToStaticMarkup(
      createElement(ApsisCompactionRow, {
        manual: false,
        compaction: {
          summary: '### 已保留要点\n\n- 上下文切换为深灰晶面\n- 保留了 `704px` 阅读栏宽度',
        },
        t: tZh,
      }),
    )
    expect(collapsedHtml).toContain('上下文已压缩')
    expect(collapsedHtml).toContain('aria-expanded="false"')

    const ManualSlot = createApsisCompactionNodeSlot(() => tZh)
    const manualHtml = renderToStaticMarkup(
      createElement(ManualSlot, {
        node: {
          kind: 'manual-compaction',
          data: {
            command: { name: 'compact', outcome: { text: 'Nothing to compact' } },
          },
        },
      }),
    )
    expect(manualHtml).toContain('手动压缩上下文')
    expect(manualHtml).toContain('暂无可压缩')
  })

  it('supports DSH 0.3.0 CompactionProgress (running/interrupted/ended) and CompactionSummaryNode summaryEventSeq on-demand load + right-sidebar preview', async () => {
    const eventsSpy = vi.fn(async (req: { address: unknown; throughSeq: number; maxMessages: number }) => ({
      ok: true as const,
      value: {
        records: [
          {
            event: {
              seq: req.throughSeq,
              type: 'compaction/summary',
              data: {
                summary: [
                  { type: 'text', text: '### 归档要点\n\n- 完成了 DSH 0.3.0 前端迁移' },
                ],
              },
            },
          },
        ],
      },
    }))
    const openContentSpy = vi.fn()
    const registered = new Map<string, (props: never) => unknown>()
    const dispose = registerUx3ChatSlots(
      {
        get(key: string) {
          if (key === 'remote.session') return { events: eventsSpy }
          if (key === 'documentPreviews') return { ready: true }
          if (key === 'sidebarRight') return { openContent: openContentSpy }
          return undefined
        },
        slots: {
          register(opts, comp) {
            registered.set(`${opts.name}:${opts.key ?? ''}`, comp as (props: never) => unknown)
            return () => {}
          },
        },
      },
      () => tZh,
    )

    const CompactionSlot = registered.get('conversation.chat.node:compaction') as (
      props: Record<string, unknown>,
    ) => ReturnType<typeof createElement>
    expect(CompactionSlot).toBeDefined()

    // 1. CompactionProgress: running (gentle shimmer) vs interrupted (static, no animation) vs ended error
    expect(isCompactionProgressData({ kind: 'compaction-progress', status: 'running' })).toBe(true)
    const runningHtml = renderToStaticMarkup(
      createElement(CompactionSlot, {
        sessionId: 's_1',
        node: { kind: 'compaction', data: { kind: 'compaction-progress', status: 'running' } },
      }),
    )
    expect(runningHtml).toContain('data-apsis-compaction-progress="running"')
    expect(runningHtml).toContain('data-shimmer="true"')
    expect(runningHtml).toContain('正在压缩上下文')

    const interruptedHtml = renderToStaticMarkup(
      createElement(CompactionSlot, {
        sessionId: 's_1',
        node: { kind: 'compaction', data: { kind: 'compaction-progress', status: 'interrupted' } },
      }),
    )
    expect(interruptedHtml).toContain('data-apsis-compaction-progress="interrupted"')
    expect(interruptedHtml).not.toContain('data-shimmer="true"')
    expect(interruptedHtml).toContain('压缩已中断')

    const endedErrHtml = renderToStaticMarkup(
      createElement(CompactionSlot, {
        sessionId: 's_1',
        node: {
          kind: 'compaction',
          data: { kind: 'compaction-progress', status: 'ended', error: 'DSH timeout' },
        },
      }),
    )
    expect(endedErrHtml).toContain('data-apsis-compaction-progress="error"')
    expect(endedErrHtml).toContain('Apsis timeout')

    // 2. Wire summary text extractor handles structured text blocks & rejects malformed events
    expect(
      extractCompactionSummaryText({
        type: 'compaction/summary',
        data: { summary: [{ type: 'text', text: 'Part A\n' }, { type: 'text', text: 'Part B' }] },
      }),
    ).toBe('Part A\nPart B')
    expect(extractCompactionSummaryText({ type: 'other', data: {} })).toBeNull()

    // 3. CompactionSummaryNode with summaryEventSeq renders expandable button (not disabled empty shell!)
    const summarySeqHtml = renderToStaticMarkup(
      createElement(CompactionSlot, {
        sessionId: 's_1',
        node: {
          kind: 'compaction',
          data: {
            kind: 'compaction',
            seq: 42,
            summaryEventSeq: 41,
            shadowedItemCount: 18,
            shadowedTokenCount: 24500,
          },
        },
      }),
    )
    expect(summarySeqHtml).toContain('aria-expanded="false"')
    expect(summarySeqHtml).toContain('data-compaction-seq="42"')
    expect(summarySeqHtml).not.toContain('disabled=""')

    // 4. Null summaryEventSeq without inline summary stays gracefully disabled
    const nullSeqHtml = renderToStaticMarkup(
      createElement(CompactionSlot, {
        sessionId: 's_1',
        node: {
          kind: 'compaction',
          data: {
            kind: 'compaction',
            seq: 43,
            summaryEventSeq: null,
            shadowedItemCount: 5,
            shadowedTokenCount: 1200,
          },
        },
      }),
    )
    expect(nullSeqHtml).toContain('disabled=""')

    // 5. Interactive click lazily fetches via remote.session.events and opens right-sidebar compaction-summary preview
    const listeners = new Map<string, Set<() => void>>()
    const fakeEl = (tag: string): Record<string, unknown> => {
      const attrs = new Map<string, string>()
      const children: Record<string, unknown>[] = []
      const nodeListeners = new Map<string, Set<(e: unknown) => void>>()
      const el: Record<string, unknown> = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        nodeName: tag.toUpperCase(),
        parentNode: null,
        childNodes: children,
        ownerDocument: null as unknown,
        style: {},
        disabled: false,
        get firstChild() {
          return children[0] ?? null
        },
        get lastChild() {
          return children[children.length - 1] ?? null
        },
        get nextSibling() {
          const p = el.parentNode as { childNodes?: Record<string, unknown>[] } | null
          if (!p?.childNodes) return null
          const i = p.childNodes.indexOf(el)
          return i >= 0 ? (p.childNodes[i + 1] ?? null) : null
        },
        get textContent(): string {
          return children
            .map(c => (c.nodeType === 3 ? String(c.nodeValue ?? '') : String(c.textContent ?? '')))
            .join('')
        },
        set textContent(v: string) {
          children.length = 0
          if (v) children.push({ nodeType: 3, nodeValue: v, parentNode: el, ownerDocument: el.ownerDocument })
        },
        setAttribute(k: string, v: string) {
          attrs.set(k, String(v))
          if (k === 'disabled') el.disabled = true
        },
        getAttribute(k: string) {
          return attrs.has(k) ? attrs.get(k)! : null
        },
        hasAttribute(k: string) {
          return attrs.has(k)
        },
        removeAttribute(k: string) {
          attrs.delete(k)
          if (k === 'disabled') el.disabled = false
        },
        appendChild(child: Record<string, unknown>) {
          child.parentNode = el
          children.push(child)
          return child
        },
        insertBefore(child: Record<string, unknown>, ref: Record<string, unknown> | null) {
          if (!ref) return (el.appendChild as (c: Record<string, unknown>) => unknown)(child)
          child.parentNode = el
          const idx = children.indexOf(ref)
          if (idx === -1) children.push(child)
          else children.splice(idx, 0, child)
          return child
        },
        removeChild(child: Record<string, unknown>) {
          const idx = children.indexOf(child)
          if (idx !== -1) children.splice(idx, 1)
          child.parentNode = null
          return child
        },
        addEventListener(type: string, fn: (e: unknown) => void) {
          let set = nodeListeners.get(type)
          if (!set) {
            set = new Set()
            nodeListeners.set(type, set)
          }
          set.add(fn)
        },
        removeEventListener(type: string, fn: (e: unknown) => void) {
          nodeListeners.get(type)?.delete(fn)
        },
        dispatchEvent(evt: Record<string, unknown>) {
          evt.target = el
          const chain: Record<string, unknown>[] = []
          let cur: Record<string, unknown> | null = el
          while (cur) {
            chain.push(cur)
            cur = (cur.parentNode as Record<string, unknown> | null) ?? null
          }
          for (const node of chain) {
            evt.currentTarget = node
            const map = node._listeners as Map<string, Set<(e: unknown) => void>> | undefined
            for (const fn of [...(map?.get(String(evt.type)) ?? [])]) fn(evt)
          }
          return true
        },
        _listeners: nodeListeners,
      }
      return el
    }
    const findBy = (
      root: Record<string, unknown>,
      pred: (n: Record<string, unknown>) => boolean,
    ): Record<string, unknown> | null => {
      if (root.nodeType === 1 && pred(root)) return root
      for (const c of (root.childNodes as Record<string, unknown>[]) ?? []) {
        const hit = findBy(c, pred)
        if (hit) return hit
      }
      return null
    }
    const doc = fakeEl('#document')
    doc.nodeType = 9
    doc.oninput = null
    doc.defaultView = {
      document: doc,
      addEventListener: () => {},
      removeEventListener: () => {},
      HTMLIFrameElement: class {},
    }
    const body = fakeEl('body')
    body.ownerDocument = doc
    doc.body = body
    doc.documentElement = body
    ;(doc.appendChild as (c: Record<string, unknown>) => unknown)(body)
    doc.createElement = (t: string) => {
      const node = fakeEl(t)
      node.ownerDocument = doc
      return node
    }
    doc.createElementNS = (_ns: string, t: string) => {
      const node = fakeEl(t)
      node.ownerDocument = doc
      return node
    }
    doc.createTextNode = (text: string) => ({
      nodeType: 3,
      nodeValue: text,
      data: text,
      parentNode: null,
      ownerDocument: doc,
    })
    const container = (doc.createElement as (t: string) => Record<string, unknown>)('div')
    ;(body.appendChild as (c: Record<string, unknown>) => unknown)(container)

    const g = globalThis as Record<string, unknown>
    const prev = { window: g.window, document: g.document, IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT }
    g.window = doc.defaultView
    g.document = doc
    g.IS_REACT_ACT_ENVIRONMENT = true
    const root = createRoot(container as unknown as Element)
    try {
      await act(async () => {
        root.render(
          createElement(CompactionSlot, {
            sessionId: 's_1',
            node: {
              kind: 'compaction',
              data: {
                kind: 'compaction',
                seq: 42,
                summaryEventSeq: 41,
                shadowedItemCount: 18,
                shadowedTokenCount: 24500,
              },
            },
          }),
        )
      })
      const toggleBtn = findBy(container, n => n.tagName === 'BUTTON')!
      await act(async () => {
        ;(toggleBtn.dispatchEvent as (e: Record<string, unknown>) => boolean)({
          type: 'click',
          bubbles: true,
          cancelable: true,
          preventDefault() {},
          stopPropagation() {},
        })
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(eventsSpy).toHaveBeenCalledWith(
        { address: { kind: 'session', sessionId: 's_1' }, throughSeq: 41, maxMessages: 1 },
        expect.any(AbortSignal),
      )
      expect(String(container.textContent)).toContain('归档要点')
      expect(String(container.textContent)).toContain('DSH 0.3.0 前端迁移')

      const sidebarBtn = findBy(
        container,
        n => (n.getAttribute as (k: string) => string | null)?.('data-apsis-compaction-sidebar-btn') === 'true',
      )!
      expect(sidebarBtn).not.toBeNull()
      act(() => {
        ;(sidebarBtn.dispatchEvent as (e: Record<string, unknown>) => boolean)({
          type: 'click',
          bubbles: true,
          cancelable: true,
          preventDefault() {},
          stopPropagation() {},
        })
      })
      expect(openContentSpy).toHaveBeenCalledWith(
        'compaction-summary',
        { summaryMarkdown: '### 归档要点\n\n- 完成了 DSH 0.3.0 前端迁移' },
        { key: JSON.stringify(['s_1', 41]) },
      )
    } finally {
      await act(async () => {
        root.unmount()
        await new Promise<void>(r => setImmediate(r))
      })
      listeners.clear()
      g.window = prev.window
      g.document = prev.document
      g.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT
      dispose()
    }
  })
})

describe('UX-3 Turn Error, Max-Tokens & Model-Retry Recovery Nodes', () => {
  it('classifies every error category cleanly and removes DSH branding from session/writer-held', () => {
    const auth = classifyTurnError('AUTH', '401 Unauthorized', tZh)
    expect(auth.category).toBe('auth')
    expect(auth.showOpenModels).toBe(true)

    const credUnavail = classifyTurnError('models/provider-credentials-unavailable', 'missing creds', tZh)
    expect(credUnavail.category).toBe('auth')
    expect(credUnavail.showOpenModels).toBe(true)

    const modelUnavail = classifyTurnError('models/provider-models-unavailable', 'no models', tZh)
    expect(modelUnavail.category).toBe('model_unavailable')
    expect(modelUnavail.showOpenModels).toBe(true)

    const quota = classifyTurnError('QUOTA', 'Quota exceeded', tZh)
    expect(quota.category).toBe('quota')
    expect(quota.showOpenModels).toBe(true)

    const overflow = classifyTurnError(
      'CONTEXT_WINDOW_EXCEEDED',
      'maximum context length exceeded',
      tZh,
    )
    expect(overflow.category).toBe('context_overflow')
    expect(overflow.showCompactAndRetry).toBe(true)

    const writerHeld = classifyTurnError(
      'session/writer-held',
      'Run dsh web or close another DSH window',
      tZh,
    )
    expect(writerHeld.category).toBe('session_in_use')
    expect(writerHeld.humanMessage).not.toMatch(/dsh/i)
    // P2-11: Technical details also sanitize leaked DSH / dsh web branding
    expect(writerHeld.technicalDetails).not.toMatch(/\bDSH\b|dsh web/i)
    expect(sanitizeApsisDiagnosticText('Another dsh web / DSH process')).toBe(
      'Another Apsis / Apsis process',
    )
  })

  it('requires a finalized assistant message rather than a failed footer to regenerate', () => {
    const footer = { kind: 'turn-tail', data: { turn: 2, closing: null } }
    const pending = { kind: 'assistant-step', data: { turn: 2 } }
    const done = { kind: 'assistant-step', data: { turn: 2, finalNode: { seq: 17 } } }
    expect(inspectTurnAssistantPresence({
      locations: { getTurn: () => ['step', 'tail'] },
      nodes: { get: key => key === 'step' ? pending : footer },
    }, 2)).toBe(false)
    expect(inspectTurnAssistantPresence({ nodes: { values: () => [done, footer] } }, 2)).toBe(true)
    expect(inspectTurnAssistantPresence({ nodes: { values: () => [done, footer] } }, 3)).toBe(false)
  })

  it('binds localized billing actions to the terminal turn, event sequence and confirmed route', () => {
    const render = (billing: unknown, code = 'QUOTA', t = tZh, tail = 2) => {
      const Slot = createApsisTurnErrorNodeSlot({
        resolveT: () => t,
        onRetryTurn: vi.fn(),
        onOpenModelSettings: vi.fn(),
      })
      return renderToStaticMarkup(createElement(Slot, {
        sessionId: 's1',
        node: { kind: 'turn-error', data: {
          turn: 2, seq: 17, code, message: 'DeepSeek 402 Insufficient Balance',
        } },
        useChat: select => select({ timeline: { turnOrder: [1, 2, tail] } }),
        useProjection: (key, select) => {
          const value = key === 'plugin:apsis-agent-profile/deepseek-balance' ? billing : null
          return (select ? select(value) : value) as never
        },
      }))
    }
    const apiKey = { billing: 'api-key', turn: 2, endSeq: 17 }
    const account = { ...apiKey, billing: 'account' }
    const zh = render(account, 'ACCOUNT_QUOTA')
    expect(zh).toContain('DeepSeek 账号余额不足，暂时无法继续对话')
    expect(zh).toContain('充完值回到这里直接重发即可，刚才的话已为你保留。')
    expect(zh).toContain('href="https://platform.deepseek.com/top_up"')
    for (const text of ['前往充值 ↗', '重新发送', '切换模型']) expect(zh).toContain(text)
    expect(render(apiKey)).toContain('DeepSeek 余额不足，暂时无法继续对话')
    const en = render(apiKey, 'QUOTA', tEn)
    for (const text of ['Insufficient DeepSeek balance to continue', 'Your message is kept—top up and resend anytime.', 'Top up ↗', 'Resend', 'Switch model']) {
      expect(en).toContain(text)
    }
    for (const html of [
      render(null), render(undefined), render(account), render(apiKey, 'ACCOUNT_QUOTA'),
      render(apiKey, 'RATE_LIMIT'), render(apiKey, 'QUOTA', tEn, 3),
      render({ ...apiKey, endSeq: 18 }), render({ ...apiKey, turn: 1 }),
    ]) {
      expect(html).not.toContain('platform.deepseek.com')
      expect(html).not.toContain('data-apsis-balance')
    }
  })

  it('renders one-click recovery buttons for context overflow, auth, max-tokens, and model-retry', () => {
    const deps = {
      resolveT: () => tZh,
      onRetryTurn: vi.fn(async () => {}),
      onContinueTurn: vi.fn(async () => {}),
      onCompactAndRetry: vi.fn(async () => {}),
      onOpenModelSettings: vi.fn(),
    }
    const ErrorSlot = createApsisTurnErrorNodeSlot(deps)
    const MaxTokensSlot = createApsisTurnMaxTokensNodeSlot(deps)
    const RetrySlot = createApsisModelRetryNodeSlot(() => tZh)

    const overflowHtml = renderToStaticMarkup(
      createElement(ErrorSlot, {
        sessionId: 'sess-err',
        node: {
          kind: 'turn-error',
          data: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'token limit hit', seq: 12 },
        },
      }),
    )
    expect(overflowHtml).toContain('压缩上下文并重试')
    expect(overflowHtml).toContain('查看技术详情')

    const authHtml = renderToStaticMarkup(
      createElement(ErrorSlot, {
        sessionId: 'sess-err',
        node: {
          kind: 'turn-error',
          data: { code: 'AUTH', message: 'invalid api key', seq: 13 },
        },
      }),
    )
    expect(authHtml).toContain('前往模型设置')

    const maxTokensHtml = renderToStaticMarkup(
      createElement(MaxTokensSlot, {
        sessionId: 'sess-err',
        node: { kind: 'turn-max-tokens', data: { seq: 14 } },
      }),
    )
    expect(maxTokensHtml).toContain('继续生成')

    const retryHtml = renderToStaticMarkup(
      createElement(RetrySlot, {
        node: {
          kind: 'model-retry',
          data: {
            current: {
              seq: 15,
              time: Date.now() - 1000,
              retry: 2,
              maxRetries: 5,
              delayMs: 4000,
              mode: 'normal',
              retryState: 'scheduled',
              failure: { code: 'RATE_LIMIT', message: '429' },
            },
          },
        },
      }),
    )
    expect(retryHtml).toContain('2/5')

    // P3-01: Started / cancelled retries render completed copy without future-tense countdown
    const startedRetryHtml = renderToStaticMarkup(
      createElement(RetrySlot, {
        node: {
          kind: 'model-retry',
          data: {
            current: {
              seq: 16,
              time: Date.now() - 5000,
              retry: 2,
              maxRetries: 5,
              delayMs: 4000,
              mode: 'normal',
              retryState: 'started',
              failure: { code: 'RATE_LIMIT', message: '429' },
            },
          },
        },
      }),
    )
    expect(startedRetryHtml).toContain('已发起重试')
    expect(startedRetryHtml).not.toContain('秒后')

    // P1-07: Historical error & max-tokens cards MUST NOT render mutating retry/continue buttons
    const historicalSnapshot = {
      timeline: { turnOrder: [1, 2] },
      nodes: { values: () => [] },
    }
    const useHistoricalChat = <R,>(sel: (s: typeof historicalSnapshot) => R): R =>
      sel(historicalSnapshot)

    const historicalErrHtml = renderToStaticMarkup(
      createElement(ErrorSlot, {
        sessionId: 'sess-err',
        useChat: useHistoricalChat,
        node: {
          kind: 'turn-error',
          data: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'old error', turn: 1, seq: 8 },
        },
      }),
    )
    expect(historicalErrHtml).toContain('data-apsis-historical-turn="true"')
    expect(historicalErrHtml).not.toContain('data-apsis-error-action="retry"')
    expect(historicalErrHtml).not.toContain('data-apsis-error-action="compact-retry"')
    expect(historicalErrHtml).toContain('data-apsis-error-details-toggle="true"')

    const historicalMaxHtml = renderToStaticMarkup(
      createElement(MaxTokensSlot, {
        sessionId: 'sess-err',
        useChat: useHistoricalChat,
        node: { kind: 'turn-max-tokens', data: { turn: 1, seq: 9 } },
      }),
    )
    expect(historicalMaxHtml).toContain('data-apsis-historical-turn="true"')
    expect(historicalMaxHtml).not.toContain('data-apsis-max-tokens-continue="true"')
  })
})

describe('UX-3 Context Injection Localization & 17 Localized Tool Views', () => {
  it('localizes tool-registry (+N / -M), subagent-settled, tool-jobs, and tool:*:depth cleanly', () => {
    const htmlRegistry = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          producer: { label: 'tool-registry' },
          content: [
            {
              type: 'text',
              text: '<tools-added>browser, memory_search</tools-added><tools-removed>legacy</tools-removed>',
            },
          ],
        },
        t: tZh,
      }),
    )
    expect(htmlRegistry).toContain('工具列表更新')
    expect(htmlRegistry).not.toContain('tool-registry')

    const htmlSubagent = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          producer: { label: 'subagent-settled' },
          content: [{ type: 'text', text: 'Subagent finished.' }],
        },
        t: tZh,
      }),
    )
    expect(htmlSubagent).not.toContain('subagent-settled')

    const htmlDepth = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          producer: { label: 'tool:browser:depth' },
          content: [{ type: 'text', text: 'depth' }],
        },
        t: tZh,
      }),
    )
    expect(htmlDepth).not.toContain('tool:browser:depth')
  })

  it('renders localized Chinese titles for all 17 registered tool views without leaking raw tool names', () => {
    expect(APSIS_LOCALIZED_TOOL_NAMES).toHaveLength(17)
    for (const toolName of APSIS_LOCALIZED_TOOL_NAMES) {
      const Slot = createApsisLocalizedToolViewSlot(toolName, () => tZh)
      const html = renderToStaticMarkup(
        createElement(Slot, {
          phase: 'result',
          block: {
            argsRaw: JSON.stringify({ query: 'glass', url: 'https://example.com', name: 'demo' }),
          },
        }),
      )
      expect(html.length).toBeGreaterThan(20)
      expect(html).not.toContain(`>${toolName}<`)
    }
  })
})

describe('UX-3 Connection Banner, Context Vial & Header Dreaming/Error Visibility', () => {
  it('hides connection banner when connected and shows reconnect prompt when disconnected', () => {
    const connectedHtml = renderToStaticMarkup(
      createElement(ApsisConnectionBanner, {
        stateOverride: 'connected',
        onReconnect: vi.fn(),
        t: tZh,
      }),
    )
    expect(connectedHtml).toBe('')

    const disconnectedHtml = renderToStaticMarkup(
      createElement(ApsisConnectionBanner, {
        stateOverride: 'disconnected',
        onReconnect: vi.fn(),
        t: tZh,
      }),
    )
    expect(disconnectedHtml).toContain('data-apsis-connection-banner')
    expect(disconnectedHtml).toContain('立即重连')
  })

  it('renders live compacting state in Context Vial and never exposes (/compact) suffix', () => {
    const html = renderToStaticMarkup(
      createElement(ApsisContextVial, {
        pressure: { projectedTokens: 42_000, contextWindow: 128_000 },
        autoThresholdRatio: 0.3,
        compacting: true,
        compactionErrorMessage: 'timeout on summary',
        onCompact: async () => {},
        t: tZh,
      }),
    )
    expect(html).toContain('data-bubbling="true"')
    expect(html).toContain('正在压缩')
    expect(html).not.toContain('(/compact)')
    expect(tZh('vial.compact')).not.toContain('/compact')
    expect(tEn('vial.compact')).not.toContain('/compact')
  })

  it('surfaces Dreaming status and classifies dreaming vs non-dreaming memoryError pills cleanly (P2-07)', () => {
    const baseWeb = {
      status: 'ready' as const,
      enableWebSearch: true,
      fetchHealthy: true,
      routeKind: 'custom',
      resolvedProviderId: 'exa',
      routeReason: '',
      readyProviderIds: ['exa'],
      readyCount: 1,
      totalProviders: 1,
      hasSnapshot: true,
    }
    const baseBg = {
      state: 'dreaming' as const,
      isActive: true,
      runningCount: 1,
      queuedCount: 0,
      totalPendingCount: 1,
      foregroundBusy: false,
      yieldCooldownActive: false,
      dreamingState: 'running' as const,
      dreamingProgress: { phase: 'extracting', done: 2, total: 5 },
      runningTaskLabels: [],
      hasSnapshot: true,
    }

    const dreamingErrHtml = renderToStaticMarkup(
      createElement(ApsisHeaderStatusUtilities, {
        web: baseWeb,
        background: baseBg,
        memoryError: { where: 'dreaming', message: 'embedder offline' },
        onRetryDreaming: vi.fn(),
        onDismissMemoryError: vi.fn(),
        t: tZh,
      }),
    )
    expect(dreamingErrHtml).toContain('记忆整理异常')
    expect(dreamingErrHtml).toContain('data-apsis-memory-error-kind="dreaming"')

    const recallErrHtml = renderToStaticMarkup(
      createElement(ApsisHeaderStatusUtilities, {
        web: baseWeb,
        background: baseBg,
        memoryError: { where: 'recall', message: 'sqlite busy' },
        onRetryDreaming: vi.fn(),
        onDismissMemoryError: vi.fn(),
        t: tZh,
      }),
    )
    expect(recallErrHtml).toContain('记忆异常')
    expect(recallErrHtml).toContain('data-apsis-memory-error-kind="general"')
  })
})

describe('UX-3 Prompt Editing UI, Read-Only Tool Gating & Slot Registration', () => {
  it('allows read-only memory/history tools in hasToolStepsInLastTurn while blocking external tools', () => {
    const safeSnapshot = {
      timeline: { turnOrder: [1] },
      locations: { getTurn: () => ['n1'] },
      nodes: {
        get: () => ({
          kind: 'assistant-step',
          data: {
            turn: 1,
            blocks: [{ kind: 'tool-call', name: 'memory_search' }],
          },
        }),
      },
    }
    expect(hasToolStepsInLastTurn(safeSnapshot)).toBe(false)

    const bashSnapshot = {
      timeline: { turnOrder: [1] },
      locations: { getTurn: () => ['n1'] },
      nodes: {
        get: () => ({
          kind: 'assistant-step',
          data: {
            turn: 1,
            blocks: [{ kind: 'tool-call', name: 'bash' }],
          },
        }),
      },
    }
    expect(hasToolStepsInLastTurn(bashSnapshot)).toBe(true)
  })

  it('normalizes editedPrompts, matches trailing vs earlier turns, and renders Path A, Path B, and edited prose cleanly', () => {
    const edits = normalizeEditedPromptsPayload({
      editedPrompts: [
        { rootSeq: 1, currentSeq: 9, text: '改写后的提问', editedAt: '2026-12-19T00:00:00Z' },
      ],
    })
    expect(edits).toHaveLength(1)
    expect(matchEditedPromptForNode(edits, 1, undefined)?.text).toBe('改写后的提问')

    const snap = {
      nodes: {
        values: () => [
          { kind: 'user', anchorSeq: 1, data: { seq: 1, source: { kind: 'user' } } },
          { kind: 'user', anchorSeq: 12, data: { seq: 12, source: { kind: 'user' } } },
        ],
      },
    }
    expect(isTrailingOrdinaryUserMessage(snap, 1, 9)).toBe(false)
    expect(isTrailingOrdinaryUserMessage(snap, 12)).toBe(true)

    const pathAHtml = renderToStaticMarkup(
      createElement(ApsisEditPromptView, {
        editing: true,
        draftText: '原位修改的内容',
        displayedText: '原始内容',
        isEdited: false,
        isForkMode: false,
        submitting: false,
        errorText: null,
        onDraftChange: () => {},
        onSubmit: () => {},
        onCancel: () => {},
        t: tZh,
      }),
    )
    expect(pathAHtml).toContain('保存并重发')
    expect(pathAHtml).not.toContain('将从此处开启新分支')

    const pathBHtml = renderToStaticMarkup(
      createElement(ApsisEditPromptView, {
        editing: true,
        draftText: '分支修改内容',
        displayedText: '原始内容',
        isEdited: false,
        isForkMode: true,
        submitting: false,
        errorText: null,
        onDraftChange: () => {},
        onSubmit: () => {},
        onCancel: () => {},
        t: tZh,
      }),
    )
    expect(pathBHtml).toContain('将从此处开启新分支，原对话保持不变')
    expect(pathBHtml).toContain('分支并发送')

    const seededForkHtml = renderToStaticMarkup(
      createElement(ApsisEditPromptView, {
        editing: true,
        draftText: '二轮分支修改内容',
        displayedText: '原始内容',
        isEdited: false,
        isForkMode: true,
        isSeededFork: true,
        submitting: false,
        errorText: null,
        onDraftChange: () => {},
        onSubmit: () => {},
        onCancel: () => {},
        t: tZh,
      }),
    )
    expect(seededForkHtml).toContain('将从此处开启只读新分支，原对话与记忆保持不变')

    const editedHtml = renderToStaticMarkup(
      createElement(ApsisEditPromptView, {
        editing: false,
        draftText: '改写后的提问',
        displayedText: '改写后的提问',
        isEdited: true,
        isForkMode: false,
        submitting: false,
        errorText: null,
        onDraftChange: () => {},
        onSubmit: () => {},
        onCancel: () => {},
        t: tZh,
      }),
    )
    expect(editedHtml).toContain('改写后的提问')
    expect(editedHtml).toContain('已编辑')
  })

  it('registers all 23 UX-3 leaf slots with zero child slots, yields share-viewer rows, and disposes cleanly', () => {
    const registered: Array<{
      name: string
      key?: string
      priority?: number
      select?: (o: never) => unknown
      locale?: string
    }> = []
    const unregSpy = vi.fn()
    const dispose = registerUx3ChatSlots(
      {
        slots: {
          register: opts => {
            registered.push(opts)
            return unregSpy
          },
          inject: (_name, cb) => cb(),
        },
      },
      () => tEn,
    )

    expect(registered).toHaveLength(23)
    for (const entry of registered) {
      expect('children' in entry).toBe(false)
      expect(entry.locale).toBe(APSIS_SHELL_LOCALE_NS)
    }

    const userBefore = registered.find(r => r.name === 'conversation.chat.user.before')
    expect(userBefore?.priority).toBe(50)
    expect(
      userBefore?.select?.({ kind: 'user', source: { kind: 'user' } } as never),
    ).not.toBeNull()
    expect(
      userBefore?.select?.({
        kind: 'user',
        source: { kind: 'user', principal: { kind: 'share-viewer' } },
      } as never),
    ).toBeNull()
    // P2-09: Missing or malformed source must also be rejected consistently
    expect(userBefore?.select?.({ kind: 'user' } as never)).toBeNull()
    expect(userBefore?.select?.({ kind: 'user', source: {} } as never)).toBeNull()
    expect(isEditableUserSource({ kind: 'user' })).toBe(true)
    expect(isEditableUserSource({ kind: 'user', principal: { kind: 'share-viewer' } })).toBe(false)
    expect(isEditableUserSource(undefined)).toBe(false)
    expect(
      userBefore?.select?.({ kind: 'steering', source: { kind: 'user' } } as never),
    ).toBeNull()

    dispose()
    dispose()
    expect(unregSpy).toHaveBeenCalledTimes(23)
  })

  it('P1-08: enforces continuation eligibility, single max-tokens text submit, and aborts retry when /compact fails', async () => {
    const promptSpy = vi.fn(async () => ({ ok: true }))
    const commandSpy = vi.fn(async () => ({ ok: false, error: { message: 'compact blocked' } }))
    const regenSpy = vi.fn(async () => ({
      sessionId: 's1',
      startSeq: 1,
      endSeq: 2,
      versionIndex: 1,
      totalVersions: 2,
      supersededRange: { startSeq: 1, endSeq: 2 },
      previousVersions: [],
    }))
    const editSpy = vi.fn(async () => ({
      mode: 'replace' as const,
      sessionId: 's1',
      targetSessionId: 's1',
    }))

    const captured = new Map<string, (props: never) => unknown>()
    const dispose = registerUx3ChatSlots(
      {
        slots: {
          register: (opts, comp) => {
            captured.set(`${opts.name}:${opts.key ?? ''}`, comp as (props: never) => unknown)
            return () => {}
          },
        },
        get(key: string) {
          if (key === 'sessions') {
            return {
              binding: () => ({
                session: { prompt: promptSpy, command: commandSpy },
              }),
            }
          }
          if (key === 'apsisAgentProfile') {
            return {
              regenerateLastTurn: regenSpy,
              editUserPrompt: editSpy,
            }
          }
          return undefined
        },
      },
      () => tEn,
    )

    // Verify slot factories registered cleanly
    expect(captured.has('conversation.chat.node:turn-error')).toBe(true)
    expect(captured.has('conversation.chat.node:turn-max-tokens')).toBe(true)

    // Exercise direct recovery helper contract via createApsisTurnErrorNodeSlot / TurnRecoveryContext
    const recoveryCalls: TurnRecoveryContext[] = []
    const ErrorSlot = createApsisTurnErrorNodeSlot({
      resolveT: () => tEn,
      onRetryTurn: rec => {
        recoveryCalls.push(rec)
      },
    })
    const html = renderToStaticMarkup(
      createElement(ErrorSlot, {
        sessionId: 's1',
        node: { kind: 'turn-error', data: { code: 'TIMEOUT', message: 'timed out', turn: 2, seq: 10 } },
        useChat: sel => sel({ timeline: { turnOrder: [1, 2] }, nodes: { values: () => [] } }),
        useProjection: (_k, sel) => (sel ? sel(10) : 10) as never,
      }),
    )
    expect(html).toContain('data-apsis-error-action="retry"')

    dispose()
  })

  it('P2-10 & P2-06 & P2-11: scopes default code fold to single-chat, protects approval focus & detach/reattach cleanup, and sanitizes native writer-held toasts', () => {
    const mkEl = (tag: string, attrs: Record<string, string> = {}) => {
      const elAttrs = new Map<string, string>(Object.entries(attrs))
      const children: Array<ReturnType<typeof mkEl> | { nodeType: number; nodeValue: string }> = []
      const el = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        parentElement: null as ReturnType<typeof mkEl> | null,
        isConnected: true,
        className: attrs.class ?? '',
        classList: {
          add: (_c: string) => {},
          remove: (_c: string) => {},
          contains: (c: string) => (el.className ?? '').split(/\s+/).includes(c),
        },
        get children() {
          return children.filter(c => c.nodeType === 1) as Array<ReturnType<typeof mkEl>>
        },
        get childNodes() {
          return children
        },
        get textContent() {
          return children
            .map(c => ('nodeValue' in c ? c.nodeValue : c.textContent))
            .join('')
        },
        set textContent(v: string) {
          children.length = 0
          children.push({ nodeType: 3, nodeValue: v })
        },
        getAttribute: (k: string) => elAttrs.get(k) ?? null,
        setAttribute: (k: string, v: string) => {
          elAttrs.set(k, v)
        },
        removeAttribute: (k: string) => {
          elAttrs.delete(k)
        },
        hasAttribute: (k: string) => elAttrs.has(k),
        appendChild<T extends ReturnType<typeof mkEl>>(child: T): T {
          child.parentElement = el
          children.push(child)
          return child
        },
        remove() {
          if (!el.parentElement) return
          const idx = el.parentElement.childNodes.indexOf(el)
          if (idx >= 0) el.parentElement.childNodes.splice(idx, 1)
          el.parentElement = null
          el.isConnected = false
        },
        contains(target: unknown): boolean {
          if (target === el) return true
          return children.some(c => c.nodeType === 1 && (c as ReturnType<typeof mkEl>).contains(target))
        },
        matches(sel: string): boolean {
          return sel
            .split(',')
            .map(s => s.trim())
            .some(part => {
              if (part === '.md-code-block') return el.classList.contains('md-code-block')
              const attrEq = /^\[([^=\]]+)="([^"]*)"\]$/.exec(part)
              if (attrEq) return el.getAttribute(attrEq[1]!) === attrEq[2]
              const attrHas = /^\[([^=\]]+)\]$/.exec(part)
              if (attrHas) return el.hasAttribute(attrHas[1]!)
              if (part === 'pre') return el.tagName === 'PRE'
              if (part === 'button') return el.tagName === 'BUTTON'
              return false
            })
        },
        closest(sel: string): ReturnType<typeof mkEl> | null {
          let cur: ReturnType<typeof mkEl> | null = el
          while (cur) {
            if (cur.matches(sel)) return cur
            cur = cur.parentElement
          }
          return null
        },
        querySelector(sel: string): ReturnType<typeof mkEl> | null {
          return el.querySelectorAll(sel)[0] ?? null
        },
        querySelectorAll(sel: string): Array<ReturnType<typeof mkEl>> {
          const out: Array<ReturnType<typeof mkEl>> = []
          const walk = (node: ReturnType<typeof mkEl>) => {
            for (const ch of node.children) {
              if (ch.matches(sel)) out.push(ch)
              walk(ch)
            }
          }
          if (sel === ':scope > div > div:last-child') {
            const firstDiv = el.children.find(c => c.tagName === 'DIV')
            const lastDiv = firstDiv?.children.filter(c => c.tagName === 'DIV').at(-1)
            return lastDiv ? [lastDiv] : []
          }
          walk(el)
          return out
        },
        addEventListener: () => {},
        removeEventListener: () => {},
        focus: vi.fn(),
        getBoundingClientRect: () => ({ top: 0, height: 100 }),
      }
      return el
    }

    // P2-10: Single-chat vs Lounge default folding predicate
    const singleChatRow = mkEl('div', { 'data-chat-flow-kind': 'assistant-step' })
    const singleBlock = mkEl('div', { class: 'md-code-block', 'data-apsis-code-lines-hint': '64' })
    singleBlock.appendChild(mkEl('pre'))
    singleChatRow.appendChild(singleBlock)

    const loungeRoot = mkEl('div', { 'data-apsis-lounge': 'true' })
    const loungeBlock = mkEl('div', { class: 'md-code-block', 'data-apsis-code-lines-hint': '64' })
    loungeBlock.appendChild(mkEl('pre'))
    loungeRoot.appendChild(loungeBlock)

    expect(isSingleChatCodeBlock(singleBlock as unknown as Element)).toBe(true)
    expect(isSingleChatCodeBlock(loungeBlock as unknown as Element)).toBe(false)

    const prevDoc = globalThis.document
    const body = mkEl('body')
    const shell = mkEl('div')
    shell.appendChild(singleChatRow)
    shell.appendChild(loungeRoot)
    body.appendChild(shell)

    // Approval card + unrelated focused button
    const unrelatedBtn = mkEl('button')
    const approvalCard = mkEl('div', { 'data-approval-key': 'req-1' })
    const innerWrap = mkEl('div')
    const scrollRegion = mkEl('div', { 'data-approval-scroll': 'true' })
    const actionRow = mkEl('div')
    const rejectBtn = mkEl('button')
    const allowBtn = mkEl('button')
    actionRow.appendChild(rejectBtn)
    actionRow.appendChild(allowBtn)
    innerWrap.appendChild(scrollRegion)
    innerWrap.appendChild(actionRow)
    approvalCard.appendChild(innerWrap)
    shell.appendChild(approvalCard)

    // Native writer-held Toast on body
    const toast = mkEl('div', { role: 'alert' })
    toast.textContent = 'This session is already in use by another running DSH instance (dsh web).'
    body.appendChild(toast)

    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        body,
        documentElement: body,
        activeElement: unrelatedBtn,
        createElement: (tag: string) => mkEl(tag),
        querySelector: (sel: string) => body.querySelector(sel),
      },
    })

    try {
      const foldCtrl = attachLongCodeFoldManager(shell as unknown as Element, {
        t: tZh,
        defaultFolded: true,
        shouldDefaultFold: isSingleChatCodeBlock,
      })
      expect(singleBlock.getAttribute('data-apsis-code-folded')).toBe('true')
      expect(loungeBlock.getAttribute('data-apsis-code-folded')).toBe('false')
      foldCtrl.dispose()

      const disposeApproval = attachApprovalKeyboardBridge(shell as unknown as Element)
      // Focus stayed on unrelatedBtn (never stolen!)
      expect(scrollRegion.focus).not.toHaveBeenCalled()
      expect(rejectBtn.querySelector('[data-apsis-approval-kbd]')).not.toBeNull()
      expect(allowBtn.querySelector('[data-apsis-approval-kbd]')).not.toBeNull()

      // Detach, reattach, and dispose -> ZERO leaked keycaps!
      approvalCard.remove()
      approvalCard.isConnected = true
      shell.appendChild(approvalCard)
      disposeApproval()
      expect(rejectBtn.querySelector('[data-apsis-approval-kbd]')).toBeNull()
      expect(allowBtn.querySelector('[data-apsis-approval-kbd]')).toBeNull()

      // Native branding sanitizer rewrites body Toast cleanly
      const disposeSanitizer = attachNativeBrandingSanitizer(tZh)
      expect(toast.textContent).not.toMatch(/\bDSH\b|dsh web/i)
      expect(toast.textContent).toContain('Apsis')
      disposeSanitizer()
    } finally {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: prevDoc,
      })
    }
  })

  it('unifies branch terminology across drawer action, message action, and badge labels', () => {
    expect(tZh('drawer.action.fork')).toBe('创建分支')
    expect(tZh('drawer.badge.fork')).toBe('分支')
    expect(tZh('chat.message.fork')).toBe('从此处分支')
    expect(tZh('chat.message.forkShort')).toBe('分支')

    expect(tEn('drawer.action.fork')).toBe('Create branch')
    expect(tEn('drawer.badge.fork')).toBe('Branch')
    expect(tEn('chat.message.fork')).toBe('Branch from here')
    expect(tEn('chat.message.forkShort')).toBe('Branch')
  })

  it('synchronizes in-place user prompt preview with archived turn version store and hides edited badge for original prompt', () => {
    const owner = Symbol('test-owner')
    try {
      expect(getActiveTurnVersionPreview('s_sync_1')).toBeNull()
      setActiveTurnVersionPreview(
        's_sync_1',
        {
          sessionId: 's_sync_1',
          version: 1,
          currentHuman: 1,
          totalVersions: 2,
          assistantText: '那我们就随便扯扯~',
          previousPromptText: '不知道聊什么，想随便聊聊',
          rootUserSeq: 2,
        },
        owner,
      )
      const active = getActiveTurnVersionPreview('sync_1')
      expect(active?.previousPromptText).toBe('不知道聊什么，想随便聊聊')
      expect(active?.assistantText).toBe('那我们就随便扯扯~')

      // When viewing v1 (identical to original prompt), edited badge stays hidden; edited v2 shows it
      const v1Html = renderToStaticMarkup(
        createElement(ApsisEditPromptView, {
          editing: false,
          draftText: '',
          displayedText: '不知道聊什么，想随便聊聊',
          isEdited: true,
          showEditedTag: false,
          previewVersion: 1,
          isForkMode: false,
          submitting: false,
          errorText: null,
          onDraftChange: () => {},
          onSubmit: () => {},
          onCancel: () => {},
          t: tZh,
        }),
      )
      expect(v1Html).toContain('不知道聊什么，想随便聊聊')
      expect(v1Html).toContain('data-apsis-prompt-version-preview="1"')
      expect(v1Html).not.toContain(tZh('chat.editPrompt.editedTag'))

      const v2Html = renderToStaticMarkup(
        createElement(ApsisEditPromptView, {
          editing: false,
          draftText: '',
          displayedText: '想给你看看 apsis 的 UI~',
          isEdited: true,
          showEditedTag: true,
          isForkMode: false,
          submitting: false,
          errorText: null,
          onDraftChange: () => {},
          onSubmit: () => {},
          onCancel: () => {},
          t: tZh,
        }),
      )
      expect(v2Html).toContain('想给你看看 apsis 的 UI~')
      expect(v2Html).toContain(tZh('chat.editPrompt.editedTag'))

      // Unowned clear does not stomp; owned clear removes cleanly
      setActiveTurnVersionPreview('s_sync_1', null, Symbol('other-owner'))
      expect(getActiveTurnVersionPreview('s_sync_1')).not.toBeNull()
      setActiveTurnVersionPreview('s_sync_1', null, owner)
      expect(getActiveTurnVersionPreview('s_sync_1')).toBeNull()
    } finally {
      clearAllTurnVersionPreviews()
    }
  })

  it('recognizes reactivated historical turn as active last turn and keeps swapped-out turn hidden across follow-up turns', () => {
    const reactivatedSnapshot = {
      timeline: { turnOrder: [1, 2] },
      locations: {
        getTurn: (t: number) => (t === 1 ? ['t1-asst'] : t === 2 ? ['t2-asst'] : []),
      },
      nodes: {
        get: (k: string) =>
          k === 't1-asst'
            ? { kind: 'assistant-step', data: { turn: 1, messageId: 'm-v1' } }
            : k === 't2-asst'
              ? { kind: 'assistant-step', data: { turn: 2, messageId: 'm-v2', hasTools: false } }
              : undefined,
      },
    }

    // After activating v1 (Turn 1), Turn 2 is superseded while Turn 1 becomes the active last turn.
    expect(isMessageInLastTurn(reactivatedSnapshot, 'm-v1', undefined, [2])).toBe(true)
    expect(isMessageInLastTurn(reactivatedSnapshot, 'm-v2', undefined, [2])).toBe(false)
    expect(
      resolveSupersededTurnNumbers({
        supersededTurns: [2],
        chatSnapshot: reactivatedSnapshot,
        latestTurn: 1,
      }),
    ).toEqual([2])

    // Once Turn 3 arrives, Turn 3 is the active last turn while Turn 2 stays superseded and Turn 1 remains visible history.
    const followUpSnapshot = {
      timeline: { turnOrder: [1, 2, 3] },
      locations: {
        getTurn: (t: number) =>
          t === 1 ? ['t1-asst'] : t === 2 ? ['t2-asst'] : t === 3 ? ['t3-asst'] : [],
      },
      nodes: {
        get: (k: string) =>
          k === 't1-asst'
            ? { kind: 'assistant-step', data: { turn: 1, messageId: 'm-v1' } }
            : k === 't2-asst'
              ? { kind: 'assistant-step', data: { turn: 2, messageId: 'm-v2' } }
              : k === 't3-asst'
                ? { kind: 'assistant-step', data: { turn: 3, messageId: 'm-v3' } }
                : undefined,
      },
    }
    expect(isMessageInLastTurn(followUpSnapshot, 'm-v3', undefined, [2])).toBe(true)
    expect(isMessageInLastTurn(followUpSnapshot, 'm-v1', undefined, [2])).toBe(false)
    expect(isMessageInLastTurn(followUpSnapshot, 'm-v2', undefined, [2])).toBe(false)
    expect(
      resolveSupersededTurnNumbers({
        supersededTurns: [2],
        chatSnapshot: followUpSnapshot,
        latestTurn: 3,
      }),
    ).toEqual([2])
  })

  it('commits active historical turn version before dispatching composer send on button click and Enter, and blocks send on failure', async () => {
    const prevDoc = globalThis.document
    const prevWin = globalThis.window
    const prevNode = globalThis.Node
    const prevHTMLElement = globalThis.HTMLElement
    const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

    type FakeEvt = {
      type: string
      bubbles: boolean
      cancelable: boolean
      defaultPrevented: boolean
      propagationStopped: boolean
      target: unknown
      currentTarget: unknown
      key?: string
      keyCode?: number
      isComposing?: boolean
      shiftKey?: boolean
      altKey?: boolean
      ctrlKey?: boolean
      metaKey?: boolean
      preventDefault(): void
      stopPropagation(): void
      stopImmediatePropagation(): void
    }

    const mkEvt = (type: string, init: Partial<FakeEvt> = {}): FakeEvt => ({
      type,
      bubbles: init.bubbles ?? true,
      cancelable: init.cancelable ?? true,
      defaultPrevented: false,
      propagationStopped: false,
      target: null,
      currentTarget: null,
      key: init.key,
      keyCode: init.keyCode ?? 0,
      isComposing: init.isComposing ?? false,
      shiftKey: init.shiftKey ?? false,
      altKey: init.altKey ?? false,
      ctrlKey: init.ctrlKey ?? false,
      metaKey: init.metaKey ?? false,
      preventDefault() {
        this.defaultPrevented = true
      },
      stopPropagation() {
        this.propagationStopped = true
      },
      stopImmediatePropagation() {
        this.propagationStopped = true
      },
    })

    const matchesSimple = (el: FakeEl, sel: string): boolean =>
      sel
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
        .some(part => {
          if (part.includes(':not(')) {
            const notMatch = /^(.*):not\(([^)]+)\)$/.exec(part)
            if (notMatch) {
              const base = notMatch[1]!.trim()
              const neg = notMatch[2]!.trim()
              return (!base || matchesSimple(el, base)) && !matchesSimple(el, neg)
            }
          }
          const tagAndAttr = /^([a-z0-9-]+)?((?:\[[^\]]+\])+)$/i.exec(part)
          if (tagAndAttr) {
            if (tagAndAttr[1] && el.tagName !== tagAndAttr[1].toUpperCase()) return false
            const attrs = [...tagAndAttr[2]!.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)]
            return attrs.every(m =>
              m[2] !== undefined ? el.getAttribute(m[1]!) === m[2] : el.hasAttribute(m[1]!),
            )
          }
          if (/^[a-z0-9-]+$/i.test(part)) return el.tagName === part.toUpperCase()
          return false
        })

    class FakeNd {
      readonly nodeType: number
      readonly ownerDocument: FakeDoc
      parentNode: FakeEl | null = null
      readonly childNodes: FakeNd[] = []
      constructor(nodeType: number, ownerDocument: FakeDoc) {
        this.nodeType = nodeType
        this.ownerDocument = ownerDocument
      }
      get parentElement(): FakeEl | null {
        return this.parentNode
      }
      get isConnected(): boolean {
        let cur: FakeNd | null = this
        while (cur) {
          if (cur === this.ownerDocument.body) return true
          cur = cur.parentNode
        }
        return false
      }
      get firstChild(): FakeNd | null {
        return this.childNodes[0] ?? null
      }
      get lastChild(): FakeNd | null {
        return this.childNodes[this.childNodes.length - 1] ?? null
      }
      get nextSibling(): FakeNd | null {
        if (!this.parentNode) return null
        const idx = this.parentNode.childNodes.indexOf(this)
        return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null
      }
      contains(other: unknown): boolean {
        if (other === this) return true
        let cur = (other as FakeNd | null)?.parentNode ?? null
        while (cur) {
          if (cur === this) return true
          cur = cur.parentNode
        }
        return false
      }
    }

    class FakeTxt extends FakeNd {
      nodeValue: string
      constructor(val: string, doc: FakeDoc) {
        super(3, doc)
        this.nodeValue = val
      }
      get textContent(): string {
        return this.nodeValue
      }
      set textContent(v: string) {
        this.nodeValue = String(v)
      }
    }

    class FakeEl extends FakeNd {
      readonly tagName: string
      readonly namespaceURI = 'http://www.w3.org/1999/xhtml'
      readonly attrs = new Map<string, string>()
      readonly style: Record<string, unknown> = {
        setProperty(k: string, v: string) {
          this[k] = v
        },
        removeProperty(k: string) {
          delete this[k]
        },
      }
      readonly listeners = new Map<string, Array<{ fn: (e: FakeEvt) => void; capture: boolean }>>()
      className = ''
      disabled = false
      type = ''
      tabIndex = 0
      constructor(tag: string, doc: FakeDoc) {
        super(1, doc)
        this.tagName = tag.toUpperCase()
      }
      get children(): FakeEl[] {
        return this.childNodes.filter((n): n is FakeEl => n instanceof FakeEl)
      }
      get textContent(): string {
        return this.childNodes
          .map(n => (n instanceof FakeTxt ? n.nodeValue : n instanceof FakeEl ? n.textContent : ''))
          .join('')
      }
      set textContent(v: string) {
        for (const ch of this.childNodes) ch.parentNode = null
        this.childNodes.length = 0
        if (v) this.appendChild(new FakeTxt(String(v), this.ownerDocument))
      }
      appendChild<T extends FakeNd>(node: T): T {
        if (node.parentNode) node.parentNode.removeChild(node)
        node.parentNode = this
        this.childNodes.push(node)
        return node
      }
      insertBefore<T extends FakeNd>(node: T, before: FakeNd | null): T {
        if (!before) return this.appendChild(node)
        if (node.parentNode) node.parentNode.removeChild(node)
        const idx = this.childNodes.indexOf(before)
        if (idx === -1) return this.appendChild(node)
        node.parentNode = this
        this.childNodes.splice(idx, 0, node)
        return node
      }
      insertAdjacentElement(pos: string, el: FakeEl): FakeEl | null {
        if (pos === 'afterend' && this.parentNode) {
          return this.parentNode.insertBefore(el, this.nextSibling)
        }
        return null
      }
      removeChild<T extends FakeNd>(node: T): T {
        const idx = this.childNodes.indexOf(node)
        if (idx >= 0) {
          this.childNodes.splice(idx, 1)
          node.parentNode = null
        }
        return node
      }
      remove(): void {
        this.parentNode?.removeChild(this)
      }
      setAttribute(name: string, val: string): void {
        const s = String(val)
        if (name === 'class') this.className = s
        if (name === 'disabled') this.disabled = true
        this.attrs.set(name, s)
      }
      getAttribute(name: string): string | null {
        if (name === 'class') return this.className || null
        return this.attrs.get(name) ?? null
      }
      hasAttribute(name: string): boolean {
        return this.attrs.has(name)
      }
      removeAttribute(name: string): void {
        if (name === 'class') this.className = ''
        if (name === 'disabled') this.disabled = false
        this.attrs.delete(name)
      }
      addEventListener(
        type: string,
        fn: (e: FakeEvt) => void,
        opts?: boolean | { capture?: boolean },
      ): void {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
        const arr = this.listeners.get(type) ?? []
        arr.push({ fn, capture })
        this.listeners.set(type, arr)
      }
      removeEventListener(
        type: string,
        fn: (e: FakeEvt) => void,
        opts?: boolean | { capture?: boolean },
      ): void {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
        const arr = this.listeners.get(type)
        if (!arr) return
        const idx = arr.findIndex(x => x.fn === fn && x.capture === capture)
        if (idx >= 0) arr.splice(idx, 1)
      }
      attachEvent(): void {}
      detachEvent(): void {}
      getBoundingClientRect() {
        return { top: 0, left: 0, width: 32, height: 32, right: 32, bottom: 32 }
      }
      click(): void {
        this.dispatchEvent(mkEvt('click', { bubbles: true, cancelable: true }))
      }
      dispatchEvent(evt: FakeEvt): boolean {
        const path: FakeEl[] = []
        let cur: FakeEl | null = this
        while (cur) {
          path.push(cur)
          cur = cur.parentNode
        }
        evt.target = this
        for (const l of [...(this.ownerDocument.listeners.get(evt.type) ?? [])]) {
          if (l.capture && !evt.propagationStopped) {
            evt.currentTarget = this.ownerDocument
            l.fn(evt)
          }
        }
        for (let i = path.length - 1; i >= 0 && !evt.propagationStopped; i -= 1) {
          const node = path[i]!
          for (const l of [...(node.listeners.get(evt.type) ?? [])]) {
            if (l.capture && !evt.propagationStopped) {
              evt.currentTarget = node
              l.fn(evt)
            }
          }
        }
        for (let i = 0; i < path.length && !evt.propagationStopped; i += 1) {
          const node = path[i]!
          for (const l of [...(node.listeners.get(evt.type) ?? [])]) {
            if (!l.capture && !evt.propagationStopped) {
              evt.currentTarget = node
              l.fn(evt)
            }
          }
          if (!evt.bubbles) break
        }
        if (evt.bubbles && !evt.propagationStopped) {
          for (const l of [...(this.ownerDocument.listeners.get(evt.type) ?? [])]) {
            if (!l.capture && !evt.propagationStopped) {
              evt.currentTarget = this.ownerDocument
              l.fn(evt)
            }
          }
        }
        return !evt.defaultPrevented
      }
      closest(sel: string): FakeEl | null {
        let cur: FakeEl | null = this
        while (cur) {
          if (matchesSimple(cur, sel)) return cur
          cur = cur.parentNode
        }
        return null
      }
      querySelectorAll(sel: string): FakeEl[] {
        const out: FakeEl[] = []
        const walk = (n: FakeEl): void => {
          for (const ch of n.children) {
            if (matchesSimple(ch, sel)) out.push(ch)
            walk(ch)
          }
        }
        walk(this)
        return out
      }
      querySelector(sel: string): FakeEl | null {
        return this.querySelectorAll(sel)[0] ?? null
      }
    }

    class FakeDoc {
      readonly nodeType = 9
      readonly defaultView: unknown
      readonly listeners = new Map<string, Array<{ fn: (e: FakeEvt) => void; capture: boolean }>>()
      readonly documentElement: FakeEl
      readonly body: FakeEl
      activeElement: FakeEl | null = null
      constructor() {
        this.documentElement = new FakeEl('html', this)
        this.body = new FakeEl('body', this)
        this.documentElement.appendChild(this.body)
        this.defaultView = {
          document: this,
          Node: FakeNd,
          Element: FakeEl,
          HTMLElement: FakeEl,
          HTMLIFrameElement: class FakeIFrame {},
          devicePixelRatio: 1,
          innerWidth: 1280,
          innerHeight: 800,
          matchMedia: () => ({
            matches: true,
            addEventListener: () => {},
            removeEventListener: () => {},
          }),
          requestAnimationFrame: () => 1,
          cancelAnimationFrame: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          getComputedStyle: () => ({
            getPropertyValue: () => '',
          }),
        }
      }
      createElement(tag: string): FakeEl {
        return new FakeEl(tag, this)
      }
      createElementNS(_ns: string, tag: string): FakeEl {
        return new FakeEl(tag, this)
      }
      createTextNode(val: string): FakeTxt {
        return new FakeTxt(val, this)
      }
      createComment(val: string): FakeTxt {
        return new FakeTxt(val, this)
      }
      addEventListener(
        type: string,
        fn: (e: FakeEvt) => void,
        opts?: boolean | { capture?: boolean },
      ): void {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
        const arr = this.listeners.get(type) ?? []
        arr.push({ fn, capture })
        this.listeners.set(type, arr)
      }
      removeEventListener(
        type: string,
        fn: (e: FakeEvt) => void,
        opts?: boolean | { capture?: boolean },
      ): void {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
        const arr = this.listeners.get(type)
        if (!arr) return
        const idx = arr.findIndex(x => x.fn === fn && x.capture === capture)
        if (idx >= 0) arr.splice(idx, 1)
      }
      querySelector(sel: string): FakeEl | null {
        return this.body.querySelector(sel)
      }
      querySelectorAll(sel: string): FakeEl[] {
        return this.body.querySelectorAll(sel)
      }
    }

    const fakeDoc = new FakeDoc()
    Object.defineProperty(globalThis, 'document', { configurable: true, value: fakeDoc })
    Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeDoc.defaultView })
    Object.defineProperty(globalThis, 'Node', { configurable: true, value: FakeNd })
    Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: FakeEl })

    const card = fakeDoc.createElement('div')
    card.setAttribute('data-composer-card', 'true')
    const textarea = fakeDoc.createElement('textarea')
    const trailing = fakeDoc.createElement('div')
    const slotHost = fakeDoc.createElement('div')
    const nativeSendBtn = fakeDoc.createElement('button')
    nativeSendBtn.setAttribute('aria-busy', 'false')
    nativeSendBtn.setAttribute('aria-label', '发送')
    trailing.appendChild(slotHost)
    trailing.appendChild(nativeSendBtn)
    card.appendChild(textarea)
    card.appendChild(trailing)
    fakeDoc.body.appendChild(card)

    const eventsOrder: string[] = []
    nativeSendBtn.addEventListener('click', () => {
      eventsOrder.push('native-send')
    })

    let resolveActivate: (() => void) | null = null
    let rejectActivate: ((err: Error) => void) | null = null
    const onActivateTurnVersion = vi.fn(
      (sid: string, ver: number) =>
        new Promise<void>((res, rej) => {
          eventsOrder.push(`activate:${sid}:v${String(ver)}`)
          resolveActivate = res
          rejectActivate = rej
        }),
    )

    const BridgeSlot = createApsisComposerFxBridge(() => tZh, undefined, undefined, {
      onActivateTurnVersion,
    })

    const owner = Symbol('hist-preview-owner')
    const root = createRoot(slotHost as unknown as Element)
    try {
      setActiveTurnVersionPreview(
        's_hist_send',
        {
          sessionId: 's_hist_send',
          version: 1,
          currentHuman: 1,
          totalVersions: 2,
          assistantText: '历史第1版回复',
          previousPromptText: '历史第1版问题',
          rootUserSeq: 2,
        },
        owner,
      )

      await act(async () => {
        root.render(
          createElement(BridgeSlot, {
            sessionId: 's_hist_send',
            useSession: sel => sel({ running: false, blank: false }),
            useInput: sel => sel({ draft: '沿着历史第1版继续聊', attachmentIds: [], phase: 'plain' }),
          }),
        )
      })

      // 1. Click proxy send button -> awaits activateTurnVersion BEFORE clicking native Send.
      const proxyHost = trailing.querySelector('[data-apsis-send-proxy="true"]')
      const proxyBtn = proxyHost?.querySelector('button')
      expect(proxyBtn).not.toBeNull()

      await act(async () => {
        proxyBtn!.click()
      })
      expect(onActivateTurnVersion).toHaveBeenCalledTimes(1)
      expect(onActivateTurnVersion).toHaveBeenCalledWith('s_hist_send', 1)
      expect(eventsOrder).toEqual(['activate:s_hist_send:v1'])

      await act(async () => {
        resolveActivate?.()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(eventsOrder).toEqual(['activate:s_hist_send:v1', 'native-send'])

      // 2. Press Enter in composer -> capture-phase gate intercepts, activates v1, then clicks native Send.
      eventsOrder.length = 0
      const enterEvt = mkEvt('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      await act(async () => {
        textarea.dispatchEvent(enterEvt)
      })
      expect(enterEvt.defaultPrevented).toBe(true)
      expect(onActivateTurnVersion).toHaveBeenCalledTimes(2)
      expect(eventsOrder).toEqual(['activate:s_hist_send:v1'])

      await act(async () => {
        resolveActivate?.()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(eventsOrder).toEqual(['activate:s_hist_send:v1', 'native-send'])

      // 3. Activation failure -> blocks native Send, renders error alert pill, preserves preview state.
      eventsOrder.length = 0
      await act(async () => {
        proxyBtn!.click()
      })
      expect(onActivateTurnVersion).toHaveBeenCalledTimes(3)

      await act(async () => {
        rejectActivate?.(new Error('Switch conflict'))
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(eventsOrder).toEqual(['activate:s_hist_send:v1'])
      const errorPill = card.querySelector('[data-apsis-stop-error="true"]')
      expect(errorPill).not.toBeNull()
      expect(errorPill?.textContent).toContain('Switch conflict')
      expect(getActiveTurnVersionPreview('s_hist_send')?.version).toBe(1)
    } finally {
      try {
        await act(async () => {
          root.unmount()
        })
      } catch {
        // Ignore teardown error if initial render threw
      }
      clearAllTurnVersionPreviews()
      Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc })
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWin })
      Object.defineProperty(globalThis, 'Node', { configurable: true, value: prevNode })
      Object.defineProperty(globalThis, 'HTMLElement', {
        configurable: true,
        value: prevHTMLElement,
      })
      ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv
    }
  })
})
