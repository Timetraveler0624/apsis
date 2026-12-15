import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

import { createShellTranslator } from '../src/client/i18n.js'
import {
  ApsisHeaderStatusUtilities,
  ApsisHistoryLookupRow,
  buildHistoryLookupRowModel,
  classifyProcessStep,
  createApsisHeaderUtilitiesSlot,
  createApsisHistoryLookupToolViewSlot,
  createApsisStoreHooks,
  registerHistoryLookupToolView,
  resolveBackgroundActivityView,
  resolveKnownToolDisplayLabel,
  resolveWebStatusView,
  SESSION_HISTORY_LOOKUP_TOOL_NAME,
} from '../src/client/chat/index.js'
import { resolveRightbarEscapeAction } from '../src/client/shell/layout-store.js'
import {
  buildFilesQuickTooltip,
  buildTerminalQuickTooltip,
  focusSidebarTerminalDom,
  formatShortcutKeys,
  openOrFocusSidebarFiles,
  openOrFocusSidebarTerminal,
  resolveSessionCwd,
  resolveSidebarQuickActionsState,
  resolveSidebarTabHost,
  SIDEBAR_FILES_SHORTCUT_ID,
  SIDEBAR_TERMINAL_SHORTCUT_ID,
  subscribeSidebarRightLayout,
  type SidebarQuickActionServiceLike,
  type SidebarRightLayoutLike,
  type SidebarShortcutCatalogEntryLike,
} from '../src/client/wing/index.js'

const tZh = createShellTranslator('zh')
const tEn = createShellTranslator('en')

describe('sidebar-quick-actions: Files & Terminal quick entries + workspace availability', () => {
  it('resolves session cwd across direct values, exact map hits, and s_-prefixed IDs', () => {
    expect(resolveSessionCwd('s_abc', '/direct/path', undefined)).toBe('/direct/path')
    expect(
      resolveSessionCwd('s_abc', undefined, {
        abc: { id: 'abc', cwd: 'D:/workspace/demo' },
      }),
    ).toBe('D:/workspace/demo')
    expect(
      resolveSessionCwd('abc', undefined, {
        s_abc: { id: 's_abc', cwd: '/proj/one' },
      }),
    ).toBe('/proj/one')
    expect(resolveSessionCwd('s_missing', undefined, { other: { id: 'other', cwd: '/x' } })).toBeNull()
  })

  it('formats shortcut caps and resolves live shortcut hints, workspace readiness, and active states', () => {
    expect(formatShortcutKeys(['Ctrl', 'P'])).toBe('Ctrl+P')
    expect(formatShortcutKeys(['⌘', 'P'])).toBe('⌘P')
    expect(formatShortcutKeys([])).toBeUndefined()

    const catalog: readonly SidebarShortcutCatalogEntryLike[] = [
      { id: SIDEBAR_FILES_SHORTCUT_ID, keys: ['Ctrl', 'P'], aria: 'Control+P' },
      { id: SIDEBAR_TERMINAL_SHORTCUT_ID, keys: ['Ctrl', '`'], aria: 'Control+Backquote' },
    ]
    const sidebarRight: SidebarQuickActionServiceLike = {
      openTab: vi.fn(),
      isExpanded: () => true,
      active: () => ({ id: 't_files', kind: 'files' }),
      tabsIn: () => [
        { id: 't_files', kind: 'files' },
        { id: 't_term_1', kind: 'terminal' },
      ],
    }

    const withWs = resolveSidebarQuickActionsState({
      sessionId: 's_1',
      sidebarRight,
      cwd: 'D:/repo',
      shortcutCatalog: catalog,
    })
    expect(withWs).toMatchObject({
      available: true,
      hasWorkspace: true,
      filesActive: true,
      terminalActive: false,
      hasOpenTerminal: true,
      filesShortcutDisplay: 'Ctrl+P',
      filesShortcutAria: 'Control+P',
      terminalShortcutDisplay: 'Ctrl+`',
      terminalShortcutAria: 'Control+Backquote',
    })
    expect(buildFilesQuickTooltip(withWs, tZh)).toBe('工作区文件（Ctrl+P）')
    expect(buildFilesQuickTooltip(withWs, tEn)).toBe('Workspace files (Ctrl+P)')
    expect(buildTerminalQuickTooltip(withWs, tZh)).toBe('聚焦终端 · Shift+点击新建（Ctrl+`）')
    expect(buildTerminalQuickTooltip(withWs, tEn)).toBe('Focus terminal · Shift+click for new (Ctrl+`)')

    // Without workspace and no open terminal
    const noWs = resolveSidebarQuickActionsState({
      sessionId: 's_2',
      sidebarRight: {
        openTab: vi.fn(),
        isExpanded: () => false,
        active: () => undefined,
        tabsIn: () => [],
      },
      cwd: null,
      shortcutCatalog: catalog,
    })
    expect(noWs.hasWorkspace).toBe(false)
    expect(noWs.filesActive).toBe(false)
    expect(buildFilesQuickTooltip(noWs, tZh)).toBe('工作区文件 · 需先绑定工作区')
    expect(buildFilesQuickTooltip(noWs, tEn)).toBe('Workspace files · Bind a workspace first')
    expect(buildTerminalQuickTooltip(noWs, tZh)).toBe('终端 · 使用默认目录（Ctrl+`）')
    expect(buildTerminalQuickTooltip(noWs, tEn)).toBe('Terminal · Uses default directory (Ctrl+`)')
  })

  it('opens/focuses Files only when workspace is bound, and focuses/expands existing Terminal or spawns new on Shift+click', () => {
    const openTab = vi.fn()
    const focus = vi.fn()
    let expanded = false
    const toggleExpanded = vi.fn(() => {
      expanded = !expanded
    })
    let tabs: Array<{ id: string; kind: string }> = []

    const sidebarRight: SidebarQuickActionServiceLike = {
      openTab,
      focus,
      isExpanded: () => expanded,
      toggleExpanded,
      tabsIn: () => tabs,
      active: () => tabs[0],
    }

    // Files blocked cleanly when workspace is unbound
    expect(openOrFocusSidebarFiles(sidebarRight, { hasWorkspace: false })).toBe(false)
    expect(openTab).not.toHaveBeenCalled()

    // Files opens when workspace is bound
    expect(openOrFocusSidebarFiles(sidebarRight, { hasWorkspace: true })).toBe(true)
    expect(openTab).toHaveBeenCalledWith('files')

    // Terminal with no existing tab opens a fresh terminal
    openTab.mockClear()
    expect(openOrFocusSidebarTerminal(sidebarRight, { sessionId: 's_1' })).toBe(true)
    expect(openTab).toHaveBeenCalledWith('terminal')

    // Terminal with an existing tab while rightbar collapsed -> expands + focuses without spawning duplicate PTY
    openTab.mockClear()
    tabs = [{ id: 'term_1', kind: 'terminal' }]
    expanded = false
    expect(openOrFocusSidebarTerminal(sidebarRight, { sessionId: 's_1' })).toBe(true)
    expect(toggleExpanded).toHaveBeenCalledTimes(1)
    expect(focus).toHaveBeenCalledWith('term_1')
    expect(openTab).not.toHaveBeenCalled()

    // Shift+click (forceNew: true) opens an additional terminal tab
    expect(openOrFocusSidebarTerminal(sidebarRight, { sessionId: 's_1', forceNew: true })).toBe(true)
    expect(openTab).toHaveBeenCalledWith('terminal')
  })

  it('handles detached floating Files & Terminal panes without expanding collapsed docked bar or duplicating Files (P2-09)', () => {
    const openTab = vi.fn()
    const focus = vi.fn()
    const toggleExpanded = vi.fn()

    let layout: SidebarRightLayoutLike = {
      expanded: false,
      activePaneId: 'pane_float_files',
      floats: ['pane_float_files', 'pane_float_term'],
      nodes: {
        pane_dock: { kind: 'pane', id: 'pane_dock', host: 'dock', tabs: ['tab_ctx'], activeTabId: 'tab_ctx' },
        pane_float_files: {
          kind: 'pane',
          id: 'pane_float_files',
          host: 'float',
          tabs: ['tab_files'],
          activeTabId: 'tab_files',
        },
        pane_float_term: {
          kind: 'pane',
          id: 'pane_float_term',
          host: 'float',
          tabs: ['tab_term'],
          activeTabId: 'tab_term',
        },
      },
      tabs: {
        tab_ctx: { id: 'tab_ctx', kind: 'apsis-context' },
        tab_files: { id: 'tab_files', kind: 'files' },
        tab_term: { id: 'tab_term', kind: 'terminal' },
      },
    }

    const sidebarRight: SidebarQuickActionServiceLike = {
      openTab,
      focus,
      toggleExpanded,
      isExpanded: () => Boolean(layout.expanded),
      layoutOf: () => layout,
      active: () => {
        const pane = layout.activePaneId ? layout.nodes?.[layout.activePaneId] : undefined
        return pane?.activeTabId ? layout.tabs?.[pane.activeTabId] : undefined
      },
      tabsIn: () => Object.values(layout.tabs ?? {}).filter((t): t is NonNullable<typeof t> => Boolean(t)),
    }

    expect(resolveSidebarTabHost(sidebarRight, 's_1', 'tab_files')).toBe('float')
    expect(resolveSidebarTabHost(sidebarRight, 's_1', 'tab_term')).toBe('float')
    expect(resolveSidebarTabHost(sidebarRight, 's_1', 'tab_ctx')).toBe('dock')

    // Floating Files tab is active even though docked column is collapsed!
    const floatFilesState = resolveSidebarQuickActionsState({
      sessionId: 's_1',
      sidebarRight,
      cwd: 'D:/repo',
    })
    expect(floatFilesState.filesActive).toBe(true)
    expect(floatFilesState.terminalActive).toBe(false)

    // Clicking Files focuses existing floating Files tab without calling toggleExpanded or openTab (zero duplicates)
    expect(openOrFocusSidebarFiles(sidebarRight, { sessionId: 's_1', hasWorkspace: true })).toBe(true)
    expect(focus).toHaveBeenCalledWith('tab_files')
    expect(toggleExpanded).not.toHaveBeenCalled()
    expect(openTab).not.toHaveBeenCalled()

    // Clicking Terminal focuses existing floating Terminal tab without expanding the collapsed docked bar
    focus.mockClear()
    expect(openOrFocusSidebarTerminal(sidebarRight, { sessionId: 's_1' })).toBe(true)
    expect(focus).toHaveBeenCalledWith('tab_term')
    expect(toggleExpanded).not.toHaveBeenCalled()
    expect(openTab).not.toHaveBeenCalled()

    // Switch active pane to floating Terminal -> terminalActive becomes true while docked column stays collapsed
    layout = { ...layout, activePaneId: 'pane_float_term' }
    const floatTermState = resolveSidebarQuickActionsState({
      sessionId: 's_1',
      sidebarRight,
      cwd: 'D:/repo',
    })
    expect(floatTermState.filesActive).toBe(false)
    expect(floatTermState.terminalActive).toBe(true)

    // Docked Files tab in a collapsed docked column -> NOT active; clicking expands docked bar & focuses existing tab
    layout = {
      expanded: false,
      activePaneId: 'pane_dock',
      floats: [],
      nodes: {
        pane_dock: {
          kind: 'pane',
          id: 'pane_dock',
          host: 'dock',
          tabs: ['tab_files'],
          activeTabId: 'tab_files',
        },
      },
      tabs: { tab_files: { id: 'tab_files', kind: 'files' } },
    }
    expect(resolveSidebarQuickActionsState({ sessionId: 's_1', sidebarRight, cwd: 'D:/repo' }).filesActive).toBe(
      false,
    )
    focus.mockClear()
    expect(openOrFocusSidebarFiles(sidebarRight, { sessionId: 's_1', hasWorkspace: true })).toBe(true)
    expect(toggleExpanded).toHaveBeenCalledTimes(1)
    expect(focus).toHaveBeenCalledWith('tab_files')
    expect(openTab).not.toHaveBeenCalled()
  })

  it('moves DOM keyboard focus into xterm for already-visible docked/floating terminals and defers focus when unhiding (P2-09)', () => {
    class FakeFocusEl {
      readonly tagName: string
      readonly attrs = new Map<string, string>()
      readonly classes = new Set<string>()
      readonly children: FakeFocusEl[] = []
      parentElement: FakeFocusEl | null = null
      inert = false
      disabled = false
      focusCalls: Array<FocusOptions | undefined> = []

      constructor(
        tag: string,
        private readonly docRef: { activeElement: FakeFocusEl | null; readonly root: FakeFocusEl },
      ) {
        this.tagName = tag.toUpperCase()
      }

      get isConnected(): boolean {
        let cur: FakeFocusEl | null = this
        while (cur) {
          if (cur === this.docRef.root) return true
          cur = cur.parentElement
        }
        return false
      }

      setAttribute(name: string, value: string): void {
        this.attrs.set(name, value)
        if (name === 'class') {
          this.classes.clear()
          for (const cls of value.split(/\s+/u).filter(Boolean)) this.classes.add(cls)
        }
      }

      getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null
      }

      hasAttribute(name: string): boolean {
        return this.attrs.has(name)
      }

      removeAttribute(name: string): void {
        this.attrs.delete(name)
      }

      appendChild(child: FakeFocusEl): FakeFocusEl {
        child.parentElement = this
        this.children.push(child)
        return child
      }

      contains(other: unknown): boolean {
        let cur = other as FakeFocusEl | null
        while (cur) {
          if (cur === this) return true
          cur = cur.parentElement
        }
        return false
      }

      focus(options?: FocusOptions): void {
        this.focusCalls.push(options)
        this.docRef.activeElement = this
      }

      matches(selector: string): boolean {
        for (const part of selector.split(',').map(s => s.trim())) {
          if (part.startsWith('.')) {
            if (this.classes.has(part.slice(1))) return true
            continue
          }
          const attrVal = /^\[([a-z0-9-]+)=['"]([^'"]+)['"]\]$/iu.exec(part)
          if (attrVal && this.attrs.get(attrVal[1]!) === attrVal[2]) return true
          const attrOnly = /^\[([a-z0-9-]+)\]$/iu.exec(part)
          if (attrOnly && this.attrs.has(attrOnly[1]!)) return true
          if (this.tagName === part.toUpperCase()) return true
        }
        return false
      }

      closest(selector: string): FakeFocusEl | null {
        let cur: FakeFocusEl | null = this
        while (cur) {
          if (cur.matches(selector)) return cur
          cur = cur.parentElement
        }
        return null
      }

      querySelectorAll(selector: string): FakeFocusEl[] {
        const out: FakeFocusEl[] = []
        const walk = (node: FakeFocusEl): void => {
          for (const child of node.children) {
            if (child.matches(selector)) out.push(child)
            walk(child)
          }
        }
        walk(this)
        return out
      }

      querySelector(selector: string): FakeFocusEl | null {
        return this.querySelectorAll(selector)[0] ?? null
      }
    }

    const docRef: { activeElement: FakeFocusEl | null; root: FakeFocusEl } = {
      activeElement: null,
      root: null as unknown as FakeFocusEl,
    }
    const html = new FakeFocusEl('html', docRef)
    docRef.root = html
    const body = html.appendChild(new FakeFocusEl('body', docRef))
    const headerBtn = body.appendChild(new FakeFocusEl('button', docRef))
    const composerInput = body.appendChild(new FakeFocusEl('textarea', docRef))

    // Active session container
    const sessionEl = body.appendChild(new FakeFocusEl('div', docRef))
    sessionEl.setAttribute('data-sidebar-right-session', 's_1')

    // Docked panel (expanded initially)
    const panel = sessionEl.appendChild(new FakeFocusEl('div', docRef))
    panel.setAttribute('data-sidebar-right-panel', 'push')
    panel.setAttribute('data-sidebar-right-open', 'true')

    const buildTerminalTab = (
      parent: FakeFocusEl,
      tabId: string,
      opts?: { readonly float?: boolean; readonly hidden?: boolean; readonly noXterm?: boolean },
    ) => {
      const cell = parent.appendChild(new FakeFocusEl('div', docRef))
      cell.setAttribute('data-dockkit-host', opts?.float ? 'float' : 'dock')
      if (opts?.hidden) cell.setAttribute('hidden', '')

      const section = cell.appendChild(new FakeFocusEl('section', docRef))
      section.setAttribute('data-dockkit-content', tabId)
      if (opts?.float) {
        section.setAttribute('data-dockkit-float', `pane_${tabId}`)
      } else {
        section.setAttribute('data-dockkit-pane', `pane_${tabId}`)
      }
      if (opts?.hidden) {
        section.setAttribute('aria-hidden', 'true')
        section.inert = true
      }

      const header = section.appendChild(new FakeFocusEl('div', docRef))
      const closeTabBtn = header.appendChild(new FakeFocusEl('button', docRef))

      const bodyWrap = section.appendChild(new FakeFocusEl('div', docRef))
      bodyWrap.setAttribute('data-sidebar-right-tab', tabId)
      const termRoot = bodyWrap.appendChild(new FakeFocusEl('section', docRef))
      termRoot.setAttribute('data-sidebar-terminal', '')

      let xtermTextarea: FakeFocusEl | null = null
      let recoveryBtn: FakeFocusEl | null = null
      if (opts?.noXterm) {
        recoveryBtn = termRoot.appendChild(new FakeFocusEl('button', docRef))
      } else {
        const xterm = termRoot.appendChild(new FakeFocusEl('div', docRef))
        xterm.setAttribute('class', 'xterm')
        xtermTextarea = xterm.appendChild(new FakeFocusEl('textarea', docRef))
        xtermTextarea.setAttribute('class', 'xterm-helper-textarea')
      }
      return { cell, section, closeTabBtn, xtermTextarea, recoveryBtn }
    }

    const dockedVisible = buildTerminalTab(panel, 'term_dock')
    const dockedHidden = buildTerminalTab(panel, 'term_hidden', { hidden: true })
    const emptyTerminal = buildTerminalTab(panel, 'term_empty', { noXterm: true })
    const floatingVisible = buildTerminalTab(sessionEl, 'term_float', { float: true })

    // Retained background session with colliding-looking structure must be ignored
    const bgSession = body.appendChild(new FakeFocusEl('div', docRef))
    bgSession.setAttribute('data-sidebar-right-session', 's_other')
    bgSession.setAttribute('hidden', '')
    const bgTerminal = buildTerminalTab(bgSession, 'term_dock')

    const fakeDoc = {
      body,
      documentElement: html,
      get activeElement() {
        return docRef.activeElement
      },
      querySelectorAll: (sel: string) => html.querySelectorAll(sel),
      querySelector: (sel: string) => html.querySelector(sel),
    } as unknown as Document

    const pendingFrames: FrameRequestCallback[] = []
    const prevRaf = globalThis.requestAnimationFrame
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      configurable: true,
      writable: true,
      value: (cb: FrameRequestCallback) => {
        pendingFrames.push(cb)
        return pendingFrames.length
      },
    })

    try {
      // 1. Already-visible docked terminal -> synchronously moves focus from header button to xterm
      docRef.activeElement = headerBtn
      const focusDock = vi.fn()
      const toggleDock = vi.fn()
      const dockSvc: SidebarQuickActionServiceLike = {
        openTab: vi.fn(),
        focus: focusDock,
        toggleExpanded: toggleDock,
        isExpanded: () => true,
        active: () => ({ id: 'term_dock', kind: 'terminal' }),
        tabsIn: () => [{ id: 'term_dock', kind: 'terminal' }],
      }

      expect(openOrFocusSidebarTerminal(dockSvc, { sessionId: 's_1', doc: fakeDoc })).toBe(true)
      expect(focusDock).toHaveBeenCalledWith('term_dock')
      expect(toggleDock).not.toHaveBeenCalled()
      expect(docRef.activeElement).toBe(dockedVisible.xtermTextarea)
      expect(dockedVisible.xtermTextarea?.focusCalls).toEqual([{ preventScroll: true }])
      expect(bgTerminal.xtermTextarea?.focusCalls).toHaveLength(0)
      expect(dockedHidden.xtermTextarea?.focusCalls).toHaveLength(0)
      expect(pendingFrames).toHaveLength(0)

      // 2. Already-visible floating terminal while docked bar is collapsed -> focuses xterm without expanding docked bar
      panel.removeAttribute('data-sidebar-right-open')
      docRef.activeElement = headerBtn
      const focusFloat = vi.fn()
      const toggleFloat = vi.fn()
      const floatSvc: SidebarQuickActionServiceLike = {
        openTab: vi.fn(),
        focus: focusFloat,
        toggleExpanded: toggleFloat,
        isExpanded: () => false,
        tabHost: () => 'float',
        active: () => ({ id: 'term_float', kind: 'terminal' }),
        tabsIn: () => [{ id: 'term_float', kind: 'terminal' }],
      }

      expect(openOrFocusSidebarTerminal(floatSvc, { sessionId: 's_1', doc: fakeDoc })).toBe(true)
      expect(focusFloat).toHaveBeenCalledWith('term_float')
      expect(toggleFloat).not.toHaveBeenCalled()
      expect(docRef.activeElement).toBe(floatingVisible.xtermTextarea)
      expect(floatingVisible.xtermTextarea?.focusCalls).toEqual([{ preventScroll: true }])
      expect(pendingFrames).toHaveLength(0)

      // 3. Collapsed/hidden docked terminal -> expands + focuses; waits for React commit then focuses xterm on next frame
      docRef.activeElement = headerBtn
      const focusHidden = vi.fn()
      const toggleHidden = vi.fn()
      const hiddenSvc: SidebarQuickActionServiceLike = {
        openTab: vi.fn(),
        focus: focusHidden,
        toggleExpanded: toggleHidden,
        isExpanded: () => false,
        tabHost: () => 'dock',
        active: () => ({ id: 'tab_files', kind: 'files' }),
        tabsIn: () => [{ id: 'term_hidden', kind: 'terminal' }],
      }

      expect(openOrFocusSidebarTerminal(hiddenSvc, { sessionId: 's_1', doc: fakeDoc })).toBe(true)
      expect(toggleHidden).toHaveBeenCalledTimes(1)
      expect(focusHidden).toHaveBeenCalledWith('term_hidden')
      expect(docRef.activeElement).toBe(headerBtn)
      expect(dockedHidden.xtermTextarea?.focusCalls).toHaveLength(0)
      expect(pendingFrames).toHaveLength(1)

      // Simulate React committing the expanded & selected tab before the next animation frame
      panel.setAttribute('data-sidebar-right-open', 'true')
      dockedHidden.cell.removeAttribute('hidden')
      dockedHidden.section.removeAttribute('aria-hidden')
      dockedHidden.section.inert = false
      pendingFrames.shift()!(16)
      expect(docRef.activeElement).toBe(dockedHidden.xtermTextarea)
      expect(dockedHidden.xtermTextarea?.focusCalls).toEqual([{ preventScroll: true }])

      // 4. Deferred retry never steals focus if the user deliberately moved focus elsewhere first
      dockedHidden.cell.setAttribute('hidden', '')
      dockedHidden.section.setAttribute('aria-hidden', 'true')
      dockedHidden.section.inert = true
      docRef.activeElement = headerBtn
      expect(openOrFocusSidebarTerminal(hiddenSvc, { sessionId: 's_1', doc: fakeDoc })).toBe(true)
      expect(pendingFrames).toHaveLength(1)
      dockedHidden.cell.removeAttribute('hidden')
      dockedHidden.section.removeAttribute('aria-hidden')
      dockedHidden.section.inert = false
      docRef.activeElement = composerInput
      pendingFrames.shift()!(32)
      expect(docRef.activeElement).toBe(composerInput)

      // 5. Recovery/missingTerminal state without xterm focuses the action button inside [data-sidebar-terminal], never the tab close button
      docRef.activeElement = headerBtn
      expect(focusSidebarTerminalDom('term_empty', { sessionId: 's_1', doc: fakeDoc })).toBe(true)
      expect(docRef.activeElement).toBe(emptyTerminal.recoveryBtn)
      expect(emptyTerminal.closeTabBtn.focusCalls).toHaveLength(0)
    } finally {
      Object.defineProperty(globalThis, 'requestAnimationFrame', {
        configurable: true,
        writable: true,
        value: prevRaf,
      })
    }
  })

  it('subscribes to session adopted surface store on active tab switches and unsubscribes cleanly without leaks (P2-08)', () => {
    const sessionListeners = new Map<string, Set<() => void>>()
    const createSessionStore = (sid: string, initialActiveTabId: string) => {
      const listeners = new Set<() => void>()
      sessionListeners.set(sid, listeners)
      let activeTabId = initialActiveTabId
      return {
        setActive(nextTabId: string) {
          activeTabId = nextTabId
          for (const l of [...listeners]) l()
        },
        store: {
          getSnapshot: () => ({
            bySession: {
              [sid]: {
                layout: {
                  expanded: true,
                  activePaneId: 'p1',
                  nodes: {
                    p1: {
                      kind: 'pane',
                      id: 'p1',
                      host: 'dock' as const,
                      tabs: ['t_files', 't_term'],
                      activeTabId,
                    },
                  },
                  tabs: {
                    t_files: { id: 't_files', kind: 'files' },
                    t_term: { id: 't_term', kind: 'terminal' },
                  },
                },
              },
            },
          }),
          subscribe: (l: () => void) => {
            listeners.add(l)
            return () => {
              listeners.delete(l)
            }
          },
        },
      }
    }

    const s1 = createSessionStore('s_1', 't_files')
    const s2 = createSessionStore('s_2', 't_term')
    const openTabsListeners = new Set<() => void>()
    const adopted = new Map<string, { readonly store: typeof s1.store }>()

    const sidebarRight: SidebarQuickActionServiceLike = {
      openTab: vi.fn(),
      openTabs: {
        getSnapshot: () => [],
        subscribe: l => {
          openTabsListeners.add(l)
          return () => {
            openTabsListeners.delete(l)
          }
        },
      },
      adopted,
    }

    const onLayoutChange = vi.fn()
    // Subscribe BEFORE s_1's store is adopted -> lazy rebind occurs on openTabs commit!
    const disposeS1 = subscribeSidebarRightLayout(sidebarRight, 's_1', onLayoutChange)
    expect(sessionListeners.get('s_1')?.size).toBe(0)

    adopted.set('s_1', { store: s1.store })
    for (const l of [...openTabsListeners]) l()
    expect(sessionListeners.get('s_1')?.size).toBe(1)

    // Switching active tab between already-open Files <-> Terminal fires immediately!
    onLayoutChange.mockClear()
    s1.setActive('t_term')
    expect(onLayoutChange).toHaveBeenCalledTimes(1)
    s1.setActive('t_files')
    expect(onLayoutChange).toHaveBeenCalledTimes(2)

    // Switching sessions disposes s_1 cleanly (0 listeners left) and binds s_2
    disposeS1()
    expect(sessionListeners.get('s_1')?.size).toBe(0)
    expect(openTabsListeners.size).toBe(0)

    adopted.set('s_2', { store: s2.store })
    const disposeS2 = subscribeSidebarRightLayout(sidebarRight, 's_2', onLayoutChange)
    expect(sessionListeners.get('s_2')?.size).toBe(1)
    onLayoutChange.mockClear()
    s2.setActive('t_files')
    expect(onLayoutChange).toHaveBeenCalledTimes(1)

    disposeS2()
    expect(sessionListeners.get('s_2')?.size).toBe(0)
  })

  it('renders restrained header quick buttons via ApsisHeaderUtilitiesSlot across blank, no-workspace, and workspace-bound sessions', () => {
    const openTab = vi.fn()
    const focus = vi.fn()
    const hooks = createApsisStoreHooks(() => ({}))

    const ctx = {
      get: (name: string) => {
        if (name === 'sidebarRight') {
          return {
            openTab,
            focus,
            isExpanded: () => true,
            tabsIn: () => [{ id: 'tab_files', kind: 'files' }],
            active: () => ({ id: 'tab_files', kind: 'files' }),
          }
        }
        if (name === 'shortcuts') {
          return {
            catalog: {
              getSnapshot: () => [
                { id: SIDEBAR_FILES_SHORTCUT_ID, keys: ['Ctrl', 'P'], aria: 'Control+P' },
                { id: SIDEBAR_TERMINAL_SHORTCUT_ID, keys: ['Ctrl', '`'], aria: 'Control+Backquote' },
              ],
              subscribe: () => () => {},
            },
          }
        }
        return undefined
      },
    }

    const SlotZh = createApsisHeaderUtilitiesSlot({
      hooks,
      getClients: () => ({}),
      resolveT: () => tZh,
      ctx,
    })

    const SlotEn = createApsisHeaderUtilitiesSlot({
      hooks,
      getClients: () => ({}),
      resolveT: () => tEn,
      ctx,
    })

    // Blank Hero session stays completely clean (no quick buttons)
    const blankHtml = renderToStaticMarkup(
      createElement(SlotZh, {
        sessionId: 's_blank',
        useSession: sel => sel({ blank: true, cwd: 'D:/repo' }),
      }),
    )
    expect(blankHtml).toBe('')

    // Active session without workspace -> Files shows disabled hint, Terminal stays interactive
    const noWsHtml = renderToStaticMarkup(
      createElement(SlotZh, {
        sessionId: 's_noworkspace',
        useSession: sel => sel({ blank: false }),
      }),
    )
    expect(noWsHtml).toContain('data-apsis-sidebar-quick="files"')
    expect(noWsHtml).toContain('data-apsis-sidebar-quick="terminal"')
    expect(noWsHtml).toContain('aria-disabled="true"')
    expect(noWsHtml).toContain('data-workspace-ready="false"')
    expect(noWsHtml).toContain('工作区文件 · 需先绑定工作区')
    expect(noWsHtml).toContain('终端 · 使用默认目录（Ctrl+`）')

    // Active session with workspace bound (via useSessions fallback) -> Files enabled, active pressed & shortcut hint
    const withWsHtmlEn = renderToStaticMarkup(
      createElement(SlotEn, {
        sessionId: 's_withws',
        useSession: sel => sel({ blank: false }),
        useSessions: sel =>
          sel({ byId: { withws: { id: 'withws', cwd: 'D:/workspace/apsis' } } }),
      }),
    )
    expect(withWsHtmlEn).toContain('data-apsis-sidebar-quick="files"')
    expect(withWsHtmlEn).toContain('data-workspace-ready="true"')
    expect(withWsHtmlEn).toContain('aria-pressed="true"')
    expect(withWsHtmlEn).toContain('aria-keyshortcuts="Control+P"')
    expect(withWsHtmlEn).toContain('Workspace files (Ctrl+P)')
    expect(withWsHtmlEn).toContain('Terminal (Ctrl+`)')
    expect(withWsHtmlEn).not.toContain('aria-disabled="true"')
  })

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

  it('keeps existing ApsisHeaderStatusUtilities behavior unchanged when sidebarQuick is omitted', () => {
    const html = renderToStaticMarkup(
      createElement(ApsisHeaderStatusUtilities, {
        web: resolveWebStatusView(null),
        background: resolveBackgroundActivityView(null, null, null),
        t: tZh,
      }),
    )
    expect(html).toBe('')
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

    // P2-11: real schema `char_offset > 0` renders concise offset suffix (zh-CN & en-US),
    // and non-schema fields like `fromSeq`/`toSeq` are never parsed or allowed to override `seq`.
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

    // Render collapsed vs expanded row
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

    // Slot component handles interactive local disclosure when useDisclosure is omitted (real schema args)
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
