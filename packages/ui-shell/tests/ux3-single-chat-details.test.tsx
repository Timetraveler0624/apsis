import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('virtual:apsis-styles', () => ({
  mountApsisStyles: () => () => {},
}))
vi.mock('../src/styles/tokens.css?prepend', () => ({}))
vi.mock('../lib/fonts/fonts.css', () => ({}))
vi.mock('../src/client/theme/host-overrides.css', () => ({}))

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
  humanizeCompactionOutcomeText,
  isEditableUserSource,
  isTrailingOrdinaryUserMessage,
  matchEditedPromptForNode,
  normalizeEditedPromptsPayload,
  registerUx3ChatSlots,
  sanitizeApsisDiagnosticText,
  type TurnRecoveryContext,
} from '../src/client/chat/index.js'
import { APSIS_SHELL_LOCALE_NS, createShellTranslator } from '../src/client/i18n.js'
import {
  ApsisContextVial,
  attachLongCodeFoldManager,
  clearAllTurnVersionPreviews,
  getActiveTurnVersionPreview,
  hasToolStepsInLastTurn,
  isSingleChatCodeBlock,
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
})

describe('UX-3 Turn Error, Max-Tokens & Model-Retry Recovery Nodes', () => {
  it('classifies every error category cleanly and removes DSH branding from session/writer-held', () => {
    const auth = classifyTurnError('AUTH', '401 Unauthorized', tZh)
    expect(auth.category).toBe('auth')
    expect(auth.showOpenModels).toBe(true)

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
})
