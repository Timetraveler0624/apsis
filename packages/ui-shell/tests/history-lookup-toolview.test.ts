import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  ApsisHistoryLookupRow,
  buildHistoryLookupRowModel,
  classifyProcessStep,
  createApsisHistoryLookupToolViewSlot,
  registerHistoryLookupToolView,
  resolveKnownToolDisplayLabel,
  SESSION_HISTORY_LOOKUP_TOOL_NAME,
} from '../src/client/chat/index.js'
import { createShellTranslator } from '../src/client/i18n.js'
import { resolveRightbarEscapeAction } from '../src/client/shell/layout-store.js'

const tZh = createShellTranslator('zh')
const tEn = createShellTranslator('en')

describe('Right-sidebar terminal & files Escape key isolation', () => {
  it('never closes floating/fullscreen rightbar on Escape when focus is inside xterm, file search input, or search settings dialog', () => {
    const makeEl = (matches: (sel: string) => boolean) => ({
      closest: (sel: string) => (matches(sel) ? {} : null),
    })

    const xtermArea = makeEl(sel => sel.includes('.xterm') || sel.includes('textarea'))
    const searchInput = makeEl(sel => sel.includes('input'))
    const settingsRuleBtn = makeEl(sel => sel.includes('[role="dialog"]'))
    const plainTreeBtn = makeEl(() => false)

    const insideSet = new Set<unknown>([xtermArea, searchInput, settingsRuleBtn, plainTreeBtn])
    const rightbar = {
      contains: (node: unknown) => insideSet.has(node),
    }

    const makeEsc = (target: unknown) => ({
      key: 'Escape',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      defaultPrevented: false,
      target: target as EventTarget,
    })

    const fakeDoc = { activeElement: null, querySelector: () => null }

    expect(resolveRightbarEscapeAction(makeEsc(xtermArea), rightbar, 'float', fakeDoc)).toBe('ignore')
    expect(resolveRightbarEscapeAction(makeEsc(searchInput), rightbar, 'float', fakeDoc)).toBe('ignore')
    expect(resolveRightbarEscapeAction(makeEsc(settingsRuleBtn), rightbar, 'fullscreen', fakeDoc)).toBe(
      'ignore',
    )
    expect(resolveRightbarEscapeAction(makeEsc(plainTreeBtn), rightbar, 'float', fakeDoc)).toBe('close')
  })
})

describe('session_history_lookup tool label, process classification & keyed toolview', () => {
  it('classifies session_history_lookup under searching orb with localized zh-CN & en-US labels', () => {
    const step = classifyProcessStep('tool', SESSION_HISTORY_LOOKUP_TOOL_NAME)
    expect(step).toEqual({
      category: 'search',
      orbState: 'searching',
      runningLabelKey: 'chat.process.step.historyLookup',
      settledLabelKey: 'chat.process.step.historyLookup',
    })
    expect(tZh(step.runningLabelKey)).toBe('回查对话历史')
    expect(tEn(step.runningLabelKey)).toBe('History lookup')
    expect(resolveKnownToolDisplayLabel(SESSION_HISTORY_LOOKUP_TOOL_NAME, tZh)).toBe('回查对话历史')
    expect(resolveKnownToolDisplayLabel(SESSION_HISTORY_LOOKUP_TOOL_NAME, tEn)).toBe('History lookup')
    expect(resolveKnownToolDisplayLabel('custom_other_tool', tZh)).toBe('custom_other_tool')
  })

  it('derives accurate search, read, error, and stopped row models and renders expandable disclosure row', () => {
    const searchModelZh = buildHistoryLookupRowModel(
      'result',
      {
        kind: 'tool-result',
        call: { argsRaw: JSON.stringify({ action: 'search', query: '配色方案' }) },
        content: [{ type: 'text', text: '#12 user: 讨论配色方案' }],
      },
      tZh,
    )
    expect(searchModelZh).toMatchObject({
      variant: 'search',
      state: 'ok',
      title: '回查对话历史',
      summary: '检索「配色方案」',
      output: '#12 user: 讨论配色方案',
    })

    const readModelEn = buildHistoryLookupRowModel(
      'result',
      {
        kind: 'tool-result',
        call: { argsRaw: JSON.stringify({ action: 'read', seq: 42, before: 2, after: 2, max_chars: 8000 }) },
        content: [{ type: 'text', text: 'Turn #42 full text' }],
      },
      tEn,
    )
    expect(readModelEn).toMatchObject({
      variant: 'read',
      state: 'ok',
      title: 'History lookup',
      summary: 'Read entry #42',
    })

    const readOffsetZh = buildHistoryLookupRowModel(
      'result',
      {
        kind: 'tool-result',
        call: {
          argsRaw: JSON.stringify({
            action: 'read',
            seq: 42,
            char_offset: 8000,
            max_chars: 8000,
          }),
        },
        content: [{ type: 'text', text: 'Continued text...' }],
      },
      tZh,
    )
    expect(readOffsetZh).toMatchObject({
      variant: 'read',
      state: 'ok',
      summary: '读取第 42 条记录 (+8000)',
    })

    const readOffsetEn = buildHistoryLookupRowModel(
      'result',
      {
        kind: 'tool-result',
        call: {
          argsRaw: JSON.stringify({
            action: 'read',
            seq: 42,
            char_offset: 8000,
            fromSeq: 1,
            toSeq: 99,
          }),
        },
        content: [{ type: 'text', text: 'Continued text...' }],
      },
      tEn,
    )
    expect(readOffsetEn.summary).toBe('Read entry #42 (+8000)')

    const errorModel = buildHistoryLookupRowModel(
      'result',
      {
        kind: 'tool-result',
        isError: true,
        call: { argsRaw: JSON.stringify({ action: 'search', query: 'x' }) },
        content: [{ type: 'text', text: 'Invalid arguments\nDetails...' }],
      },
      tZh,
    )
    expect(errorModel.state).toBe('error')
    expect(errorModel.summary).toBe('Invalid arguments')

    const collapsedHtml = renderToStaticMarkup(
      createElement(ApsisHistoryLookupRow, {
        model: searchModelZh,
        expanded: false,
        onToggle: () => {},
        t: tZh,
      }),
    )
    expect(collapsedHtml).toContain('data-tool="session_history_lookup"')
    expect(collapsedHtml).toContain('回查对话历史')
    expect(collapsedHtml).toContain('检索「配色方案」')
    expect(collapsedHtml).not.toContain('data-apsis-history-lookup-body')

    const expandedHtml = renderToStaticMarkup(
      createElement(ApsisHistoryLookupRow, {
        model: searchModelZh,
        expanded: true,
        onToggle: () => {},
        inspect: () => {},
        t: tZh,
      }),
    )
    expect(expandedHtml).toContain('data-apsis-history-lookup-body="true"')
    expect(expandedHtml).toContain('#12 user: 讨论配色方案')
    expect(expandedHtml).toContain('查看轨迹')
  })

  it('registers keyed tool.call.toolview slot for session_history_lookup and tears down cleanly', () => {
    const unregister = vi.fn()
    const registered: Array<{ name: string; key?: string; priority?: number }> = []
    const ctx = {
      slots: {
        register: vi.fn((opts: { name: string; key?: string; priority?: number }) => {
          registered.push(opts)
          return unregister
        }),
        inject: (_name: string, cb: () => () => void) => cb(),
      },
    }

    const dispose = registerHistoryLookupToolView(ctx, () => tEn)
    expect(registered).toHaveLength(1)
    expect(registered[0]).toMatchObject({
      name: 'tool.call.toolview',
      key: SESSION_HISTORY_LOOKUP_TOOL_NAME,
    })

    const Slot = createApsisHistoryLookupToolViewSlot(() => tEn)
    const html = renderToStaticMarkup(
      createElement(Slot, {
        phase: 'start',
        block: {
          phase: 'start',
          argsRaw: JSON.stringify({ action: 'read', seq: 15, before: 2, after: 2, char_offset: 4000 }),
        },
      }),
    )
    expect(html).toContain('History lookup')
    expect(html).toContain('Read entry #15 (+4000)')

    dispose()
    dispose()
    expect(unregister).toHaveBeenCalledTimes(1)
  })
})
