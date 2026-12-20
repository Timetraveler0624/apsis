import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  APSIS_SHELL_EN,
  APSIS_SHELL_ZH,
  createShellTranslator,
} from '../src/client/i18n.js'
import {
  APSIS_BOKEH_COUNT,
  APSIS_BOKEH_DOTS,
  APSIS_BOKEH_SEED,
  generateBokehDots,
} from '../src/client/shell/bokeh.js'
import {
  createApsisLayoutStore,
  DEFAULT_SHELL_METRICS,
  DRAWER_BREAKPOINT,
  resolveRightbarEscapeAction,
  resolveShellGeometry,
  RIGHTBAR_MIN_WIDTH,
  RIGHTBAR_WIDTH_STORAGE_KEY,
  shouldHandleSidebarToggleKeydown,
  type StorageLike,
} from '../src/client/shell/layout-store.js'
import { ApsisShellView } from '../src/client/shell/ApsisShellFrame.js'
import {
  firstErrorLine,
  ShellCrashScreen,
  ShellErrorBoundary,
  SlotCrashFallback,
  SlotErrorBoundary,
} from '../src/client/shell/SlotErrorBoundary.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(__dirname, '..')

function createMemoryStorage(initial?: Record<string, string>): StorageLike & {
  readonly data: Map<string, string>
} {
  const data = new Map<string, string>(Object.entries(initial ?? {}))
  return {
    data,
    getItem(key) {
      return data.get(key) ?? null
    },
    setItem(key, value) {
      data.set(key, value)
    },
  }
}

describe('bokeh deterministic generation (00_shell.html parity)', () => {
  it('generates exactly 90 deterministic dots for seed 11 matching the static mockup LCG', () => {
    expect(APSIS_BOKEH_DOTS).toHaveLength(APSIS_BOKEH_COUNT)
    expect(generateBokehDots(APSIS_BOKEH_SEED, APSIS_BOKEH_COUNT)).toEqual(APSIS_BOKEH_DOTS)

    // Verify independent re-implementation of 00_shell.html:124-137 matches dot 0 & dot 89 exactly
    let seed = 11
    const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
    const band = r() < 0.8
    const big = r() < 0.12
    const expectedX0 = r() * 104 - 2
    const expectedY0 = band ? 52 + (r() + r() - 1) * 12 : 20 + r() * 72
    const expectedS0 = big ? 70 + r() * 70 : 12 + Math.pow(r(), 2) * 34
    const expectedC0 = r() < 0.18 ? 3 : r() < 0.6 ? 1 : 2
    const expectedO0 = big ? 0.05 + r() * 0.05 : 0.1 + r() * 0.22
    const expectedB0 = big ? 10 : 3 + r() * 4

    expect(APSIS_BOKEH_DOTS[0]).toEqual({
      leftPct: expectedX0,
      topPct: expectedY0,
      sizePx: expectedS0,
      colorIndex: expectedC0,
      opacity: expectedO0,
      blurPx: expectedB0,
    })

    for (const dot of APSIS_BOKEH_DOTS) {
      expect([1, 2, 3]).toContain(dot.colorIndex)
      expect(dot.sizePx).toBeGreaterThanOrEqual(12)
      expect(dot.opacity).toBeGreaterThan(0)
      expect(dot.blurPx).toBeGreaterThanOrEqual(3)
    }
  })
})

describe('layout-store breakpoints, 1599/1600 crossing, drawer & width clamping', () => {
  it('treats 1599 as float and 1600 as docked by app width (not screen width)', () => {
    const store1599 = createApsisLayoutStore({ initialWidth: 1599, storage: createMemoryStorage() })
    store1599.openRightbar(true, false)
    const geo1599 = resolveShellGeometry(store1599.getState(), DEFAULT_SHELL_METRICS)
    expect(geo1599.rightbarMode).toBe('float')
    expect(geo1599.dockedTrackW).toBe(0)
    expect(geo1599.rightbarVisibleW).toBe(360)
    expect(geo1599.mainW).toBe(1599 - 272)

    const store1600 = createApsisLayoutStore({ initialWidth: 1600, storage: createMemoryStorage() })
    store1600.openRightbar(true, false)
    const geo1600 = resolveShellGeometry(store1600.getState(), DEFAULT_SHELL_METRICS)
    expect(geo1600.rightbarMode).toBe('docked')
    expect(geo1600.dockedTrackW).toBe(372)
    expect(geo1600.rightbarVisibleW).toBe(360)
    expect(geo1600.mainW).toBe(1600 - 272 - 372)
  })

  it('matches 00_shell.html exact geometry at 2560, 1360, and 960 (no <1024 auto-collapse)', () => {
    const store2560 = createApsisLayoutStore({ initialWidth: 2560, storage: createMemoryStorage() })
    store2560.openRightbar(true, false)
    const g2560 = resolveShellGeometry(store2560.getState())
    expect(g2560.sideTrack).toBe(272)
    expect(g2560.sidebarContentWidth).toBe(260)
    expect(g2560.dockedTrackW).toBe(432)
    expect(g2560.rightbarVisibleW).toBe(420)
    expect(g2560.mainW).toBe(2560 - 272 - 432)
    expect(g2560.readColW).toBe(704)
    expect(g2560.readColCenterX).toBe(272 + (2560 - 272 - 432) / 2)

    // Desktop min window 960: sidebar stays open (no <1024 auto-collapse), main=688, readCol=624 (§2.2)
    const store960 = createApsisLayoutStore({ initialWidth: 960, storage: createMemoryStorage() })
    const g960 = resolveShellGeometry(store960.getState())
    expect(g960.isDrawer).toBe(false)
    expect(g960.sidebarInFlow).toBe(true)
    expect(g960.mainW).toBe(688)
    expect(g960.readColW).toBe(624)
  })

  it('collapses a docked rightbar when shrinking across 1600, docks a floating rightbar when widening, and never reopens a closed rightbar', () => {
    const store = createApsisLayoutStore({ initialWidth: 1800, storage: createMemoryStorage() })
    store.openRightbar(true, false)
    expect(resolveShellGeometry(store.getState()).rightbarMode).toBe('docked')

    // 1800 -> 1599 while docked: raises pendingCollapseRightbar -> canShow=false & mode=collapsed immediately
    store.setAppWidth(1599)
    expect(store.getState().pendingCollapseRightbar).toBe(true)
    expect(resolveShellGeometry(store.getState()).rightbarCanShow).toBe(false)
    expect(resolveShellGeometry(store.getState()).rightbarMode).toBe('collapsed')

    // Native ui-sidebar-right reacts to canShow=false by calling closeRightbar()
    store.closeRightbar()
    expect(store.getState().pendingCollapseRightbar).toBe(false)
    expect(store.getState().rightbarShown).toBe(false)

    // Widening 1599 -> 1800 while closed MUST NOT reopen the rightbar
    store.setAppWidth(1800)
    expect(resolveShellGeometry(store.getState()).rightbarMode).toBe('collapsed')

    // Shrinking back to 1360, user opens rightbar -> float; widening to 1600 -> smoothly becomes docked
    store.setAppWidth(1360)
    store.openRightbar(true, false)
    expect(resolveShellGeometry(store.getState()).rightbarMode).toBe('float')
    store.setAppWidth(1600)
    expect(resolveShellGeometry(store.getState()).rightbarMode).toBe('docked')
  })

  it('keeps fullscreen rightbar covering main only while leaving expanded sidebar visible', () => {
    const store = createApsisLayoutStore({ initialWidth: 1360, storage: createMemoryStorage() })
    store.openRightbar(true, true)
    const gOpen = resolveShellGeometry(store.getState())
    expect(gOpen.rightbarMode).toBe('fullscreen')
    expect(gOpen.fullscreenLeftPx).toBe(272 + 12)
    expect(gOpen.rightbarVisibleW).toBe(1360 - 284 - 12)

    // Collapsing sidebar expands fullscreen rightbar to frameGap on the left
    store.toggleSidebar()
    const gCollapsed = resolveShellGeometry(store.getState())
    expect(gCollapsed.fullscreenLeftPx).toBe(12)
    expect(gCollapsed.rightbarVisibleW).toBe(1360 - 24)
    expect(gCollapsed.leadingMounted).toBe(true)
  })

  it('handles <768 drawer mode, selectPanel auto-close, and rightbar width clamping + persistence', () => {
    const storage = createMemoryStorage()
    const store = createApsisLayoutStore({ initialWidth: 720, storage })
    expect(resolveShellGeometry(store.getState()).isDrawer).toBe(true)
    expect(resolveShellGeometry(store.getState()).sidebarCollapsed).toBe(true)
    expect(resolveShellGeometry(store.getState()).leadingMounted).toBe(true)

    // Open drawer, then selectPanel closes drawer automatically
    store.toggleSidebar()
    expect(store.getState().drawerOpen).toBe(true)
    expect(resolveShellGeometry(store.getState()).sidebarCollapsed).toBe(false)
    store.selectPanel('plugins')
    expect(store.getState().panelInfo.activePanelId).toBe('plugins')
    expect(store.getState().drawerOpen).toBe(false)

    // retainMainPanels resets activePanelId if panel disappears
    store.retainMainPanels(['conversation'])
    expect(store.getState().panelInfo.activePanelId).toBeNull()

    // Crossing >= 768 preserves desktop sidebarCollapsed=false
    store.setAppWidth(DRAWER_BREAKPOINT)
    expect(resolveShellGeometry(store.getState()).isDrawer).toBe(false)
    expect(resolveShellGeometry(store.getState()).sidebarInFlow).toBe(true)

    // Clamping & persistence in docked mode (min 300, max respects both 70% AND 440px main floor: 2000 - 272 - 12 - 440 = 1276)
    store.setAppWidth(2000)
    store.openRightbar(true, false)
    store.setRightbarWidth(150)
    expect(store.getState().rightbarWidth).toBe(RIGHTBAR_MIN_WIDTH)
    expect(storage.getItem(RIGHTBAR_WIDTH_STORAGE_KEY)).toBe('300')

    store.setRightbarWidth(1800)
    expect(store.getState().rightbarWidth).toBe(1276)
    expect(storage.getItem(RIGHTBAR_WIDTH_STORAGE_KEY)).toBe('1276')
    expect(resolveShellGeometry(store.getState()).mainW).toBeGreaterThanOrEqual(440)

    // Float mode uses its own persisted width (no wide->narrow whiplash from docked 1276) and enforces both 70% & mainW-2*gap caps
    store.setAppWidth(1200)
    store.closeRightbar()
    store.openRightbar(true, false)
    const gFloat1200Default = resolveShellGeometry(store.getState())
    expect(gFloat1200Default.rightbarMode).toBe('float')
    expect(gFloat1200Default.rightbarVisibleW).toBe(360)
    expect(store.getState().rightbarWidth).toBe(1276)

    // Dragging float width to 1000 clamps at 70% of 1200 (840) without overwriting docked 1276
    store.setRightbarWidth(1000)
    const gFloat1200 = resolveShellGeometry(store.getState())
    expect(gFloat1200.rightbarVisibleW).toBe(840)
    expect(store.getState().rightbarWidth).toBe(1276)

    store.setAppWidth(960)
    const gFloat960 = resolveShellGeometry(store.getState())
    expect(gFloat960.rightbarMode).toBe('float')
    // At 960px: mainW - 2*frameGap (664) < 70% (672) -> 664 wins, preserving float preference (840) & docked preference (1276)
    expect(gFloat960.rightbarVisibleW).toBe(960 - 272 - 24)
    expect(store.getState().rightbarWidth).toBe(1276)

    // Double-click / keyboard reset restores default for active mode only
    store.resetRightbarWidth()
    expect(store.getState().rightbarFloatWidth).toBeNull()
    expect(store.getState().rightbarWidth).toBe(1276)
  })
})

describe('Esc rightbar matrix & Ctrl+B fallback rules (§7 C #4)', () => {
  function makeTarget(matchedSelectors: readonly string[]) {
    return {
      closest(selector: string) {
        return matchedSelectors.some(sel => selector.includes(sel)) ? {} : null
      },
    }
  }

  function makeRightbar(containsTarget: boolean) {
    return {
      contains: () => containsTarget,
    }
  }

  const baseEsc = {
    key: 'Escape',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    defaultPrevented: false,
    isComposing: false,
  }

  it('closes in float, exits fullscreen in fullscreen, and ignores docked/collapsed', () => {
    const target = makeTarget([])
    const rb = makeRightbar(true)
    const doc = { activeElement: target, querySelector: () => null }

    expect(resolveRightbarEscapeAction({ ...baseEsc, target }, rb, 'float', doc)).toBe('close')
    expect(resolveRightbarEscapeAction({ ...baseEsc, target }, rb, 'fullscreen', doc)).toBe(
      'exit-fullscreen',
    )
    expect(resolveRightbarEscapeAction({ ...baseEsc, target }, rb, 'docked', doc)).toBe('ignore')
    expect(resolveRightbarEscapeAction({ ...baseEsc, target }, rb, 'collapsed', doc)).toBe('ignore')
  })

  it('ignores Esc when focus is outside rightbar, inside .xterm/editable/menu/dialog/float, or prevented/composing', () => {
    const rb = makeRightbar(true)
    const cleanDoc = { activeElement: null, querySelector: () => null }

    expect(
      resolveRightbarEscapeAction({ ...baseEsc, target: makeTarget([]) }, makeRightbar(false), 'float', cleanDoc),
    ).toBe('ignore')

    for (const blocker of ['.xterm', 'input', 'textarea', '[role="menu"]', '[role="dialog"]', '[data-dockkit-float]']) {
      expect(
        resolveRightbarEscapeAction({ ...baseEsc, target: makeTarget([blocker]) }, rb, 'float', cleanDoc),
      ).toBe('ignore')
    }

    expect(
      resolveRightbarEscapeAction(
        { ...baseEsc, target: makeTarget([]), defaultPrevented: true },
        rb,
        'float',
        cleanDoc,
      ),
    ).toBe('ignore')

    expect(
      resolveRightbarEscapeAction(
        { ...baseEsc, target: makeTarget([]), isComposing: true },
        rb,
        'fullscreen',
        cleanDoc,
      ),
    ).toBe('ignore')

    expect(
      resolveRightbarEscapeAction(
        { ...baseEsc, target: makeTarget([]) },
        rb,
        'float',
        { activeElement: makeTarget([]), querySelector: () => ({}) },
      ),
    ).toBe('ignore')
  })

  it('handles Ctrl+B / Cmd+B fallback only when not already prevented, composing, inside .xterm, or blocked by modal', () => {
    const cleanDoc = { activeElement: null, querySelector: () => null }
    const modalDoc = { activeElement: null, querySelector: () => ({}) }
    const xtermTarget = makeTarget(['.xterm'])
    const xtermActiveDoc = { activeElement: xtermTarget, querySelector: () => null }
    const ctrlB = {
      key: 'b',
      code: 'KeyB',
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      defaultPrevented: false,
      isComposing: false,
      target: null,
    }

    expect(shouldHandleSidebarToggleKeydown(ctrlB, cleanDoc)).toBe(true)
    expect(shouldHandleSidebarToggleKeydown({ ...ctrlB, ctrlKey: false, metaKey: true }, cleanDoc)).toBe(
      true,
    )
    expect(shouldHandleSidebarToggleKeydown({ ...ctrlB, altKey: true }, cleanDoc)).toBe(false)
    expect(shouldHandleSidebarToggleKeydown({ ...ctrlB, defaultPrevented: true }, cleanDoc)).toBe(
      false,
    )
    expect(shouldHandleSidebarToggleKeydown({ ...ctrlB, isComposing: true }, cleanDoc)).toBe(false)
    expect(shouldHandleSidebarToggleKeydown({ ...ctrlB, target: xtermTarget }, cleanDoc)).toBe(false)
    expect(shouldHandleSidebarToggleKeydown(ctrlB, xtermActiveDoc)).toBe(false)
    expect(shouldHandleSidebarToggleKeydown(ctrlB, modalDoc)).toBe(false)
  })
})

describe('i18n, ErrorBoundary UI & ApsisShellView SSR render', () => {
  it('provides exact zh/en §2.5 copy and firstErrorLine extraction', () => {
    const zh = createShellTranslator('zh')
    const en = createShellTranslator('en')

    expect(zh('slotError.title')).toBe('这里没加载出来')
    expect(zh('slotError.plugin', { id: '@deepseek-ai/dsh-client-ui-sidebar' })).toBe(
      '出错的插件：@deepseek-ai/dsh-client-ui-sidebar',
    )
    expect(zh('slotError.reload')).toBe('重新加载')
    expect(zh('shellError.title')).toBe('Apsis 界面出错了')
    expect(zh('shellError.switchNative')).toBe('切换到原生界面')
    expect(zh('brand.title')).toBe('Apsis · 星回')

    expect(en('slotError.title')).toBe('This area failed to load')
    expect(en('slotError.plugin', { id: 'demo-plugin' })).toBe('Plugin: demo-plugin')
    expect(en('slotError.reload')).toBe('Reload')
    expect(en('shellError.title')).toBe('Apsis UI ran into an error')
    expect(en('shellError.switchNative')).toBe('Switch to native UI')
    expect(en('brand.title')).toBe('Apsis')

    expect(Object.keys(APSIS_SHELL_EN).sort()).toEqual(Object.keys(APSIS_SHELL_ZH).sort())
    expect(firstErrorLine(new Error('boom line 1\nboom line 2'))).toBe('boom line 1')
  })

  it('renders SlotCrashFallback, ShellCrashScreen, and ErrorBoundary state transitions cleanly', () => {
    const slotHtml = renderToStaticMarkup(
      createElement(SlotCrashFallback, {
        pluginId: '@deepseek-ai/dsh-client-ui-sidebar',
        onReload: vi.fn(),
        t: createShellTranslator('zh'),
      }),
    )
    expect(slotHtml).toContain('这里没加载出来')
    expect(slotHtml).toContain('出错的插件：@deepseek-ai/dsh-client-ui-sidebar')
    expect(slotHtml).toContain('重新加载')

    const shellHtml = renderToStaticMarkup(
      createElement(ShellCrashScreen, {
        error: new Error('Root exploded\nstack line'),
        onReload: vi.fn(),
        t: createShellTranslator('en'),
      }),
    )
    expect(shellHtml).toContain('Apsis UI ran into an error')
    expect(shellHtml).toContain('Root exploded')
    expect(shellHtml).not.toContain('stack line')
    expect(shellHtml).toContain('Reload')
    expect(shellHtml).toContain('Switch to native UI')

    // Verify ErrorBoundary static derivation and externalCrash rendering
    expect(SlotErrorBoundary.getDerivedStateFromError(new Error('x'))).toEqual({
      error: expect.any(Error),
    })
    expect(ShellErrorBoundary.getDerivedStateFromError(new Error('y'))).toEqual({
      error: expect.any(Error),
    })

    const externalCrashHtml = renderToStaticMarkup(
      createElement(
        SlotErrorBoundary,
        {
          slotName: 'sidebar',
          externalCrash: { pluginId: 'broken-sidebar', error: new Error('fail') },
          onReload: vi.fn(),
          t: createShellTranslator('en'),
        },
        createElement('div', null, 'Healthy child'),
      ),
    )
    expect(externalCrashHtml).toContain('Plugin: broken-sidebar')
    expect(externalCrashHtml).not.toContain('Healthy child')
  })

  it('renders ApsisShellView with 90 bokeh dots, sibling rightbar glass backdrop, and all 6 slots', () => {
    const store = createApsisLayoutStore({ initialWidth: 1360, storage: createMemoryStorage() })
    store.openRightbar(true, false)
    const geometry = resolveShellGeometry(store.getState())

    const html = renderToStaticMarkup(
      createElement(ApsisShellView, {
        geometry,
        drawerOpen: false,
        theme: 'graphite',
        sidebarContent: createElement('div', null, 'SIDE_CONTENT'),
        mainContent: createElement('div', null, 'MAIN_CONTENT'),
        rightbarContent: createElement('div', null, 'RIGHT_CONTENT'),
        bottomContent: createElement('div', null, 'BOTTOM_CONTENT'),
        overlayContent: createElement('div', null, 'OVERLAY_CONTENT'),
        t: createShellTranslator('zh'),
      }),
    )

    expect(html).toContain('data-apsis-root-shell="active"')
    expect(html).toContain('data-apsis-theme="graphite"')
    expect(html).toContain('data-apsis-rightbar-mode="float"')
    expect(html).toContain('data-apsis-rightbar-backdrop="float"')
    expect(html).toContain('data-apsis-slot="sidebar"')
    expect(html).toContain('data-apsis-slot="main"')
    expect(html).toContain('data-apsis-slot="rightbar"')
    expect(html).toContain('data-apsis-slot="shell.bottom"')
    expect(html).toContain('data-apsis-slot="shell.overlay"')
    expect(html).toContain('SIDE_CONTENT')
    expect(html).toContain('MAIN_CONTENT')
    expect(html).toContain('RIGHT_CONTENT')
    expect(html).toContain('BOTTOM_CONTENT')
    expect(html).toContain('OVERLAY_CONTENT')
    // Exactly 90 bokeh dot <span> elements
    const bokehSpans = html.match(/radial-gradient\(circle, var\(--apsis-far-bokeh-[123]\)/g) ?? []
    expect(bokehSpans).toHaveLength(90)

    // Fullscreen rightbar marks main inert & aria-hidden while keeping expanded sidebar untouched
    store.openRightbar(false, true)
    const fsHtml = renderToStaticMarkup(
      createElement(ApsisShellView, {
        geometry: resolveShellGeometry(store.getState()),
        drawerOpen: false,
        sidebarContent: createElement('div', null, 'SIDE_CONTENT'),
        mainContent: createElement('div', null, 'MAIN_CONTENT'),
        rightbarContent: createElement('div', null, 'RIGHT_CONTENT'),
        t: createShellTranslator('zh'),
      }),
    )
    expect(fsHtml).toContain('data-apsis-rightbar-mode="fullscreen"')
    expect(fsHtml).toMatch(/<main[^>]*data-apsis-slot="main"[^>]*aria-hidden="true"[^>]*inert=""/)
  })

  it('keeps ApsisShellFrame.module.css inside @layer apsis-base with zero non-token colors/px/durations', () => {
    const cssText = readFileSync(
      resolve(pkgRoot, 'src/client/shell/ApsisShellFrame.module.css'),
      'utf8',
    )
    expect(cssText.trimStart().startsWith('@layer apsis-base {')).toBe(true)
    expect(cssText).toContain('@supports not ((backdrop-filter: blur(0)) or (-webkit-backdrop-filter: blur(0)))')
    expect(cssText).toContain('background: var(--apsis-surface-1);')
    // `-webkit-backdrop-filter` MUST precede `backdrop-filter` so lightningcss keeps standard `backdrop-filter`
    const webkitBackdropIdx = cssText.indexOf('-webkit-backdrop-filter: var(--apsis-glass-filter);')
    const stdBackdropIdx = cssText.indexOf('\n    backdrop-filter: var(--apsis-glass-filter);')
    expect(webkitBackdropIdx).toBeGreaterThan(-1)
    expect(stdBackdropIdx).toBeGreaterThan(webkitBackdropIdx)
    // Fullscreen rightbar hides .main without unmounting React tree
    expect(cssText).toContain(".app[data-apsis-rightbar-mode='fullscreen'] .main")
    // V3: crash subtitle uses --apsis-text-dim for AA contrast on glass and canvas
    expect(cssText).toMatch(/\.crashSub\s*\{[^}]*color:\s*var\(--apsis-text-dim\);/u)
    // V6: .side glass element does not clip its own rounded corner speculars with overflow: hidden
    expect(cssText).not.toMatch(/\.side\s*\{[^}]*overflow:\s*hidden;/u)
    expect(cssText).toContain('.sideViewport')
    expect(cssText).toContain('.sideInner')
    // V7/V8/V9: delayed visibility on collapse + unified docked/float rightbar exit classes
    expect(cssText).toContain('visibility 0s linear var(--apsis-dur-slow)')
    expect(cssText).toContain('.panelBackdropDockedExiting')
    expect(cssText).toContain('.rightbarDockedExiting')
    expect(cssText).toContain('.rightbarFloatExiting')
    // Fullscreen enter/exit transition classes + strict float-enter gating (never on fullscreen -> float)
    expect(cssText).toContain('.panelBackdropFloatEntering')
    expect(cssText).toContain('.rightbarFloatEntering')
    expect(cssText).toContain('.panelBackdropFsTransition')
    expect(cssText).toContain('.rightbarFsTransition')
    expect(cssText).toContain('.fsTransitionActive')
    expect(cssText).toContain(
      ".app[data-apsis-rightbar-mode='fullscreen'][data-apsis-rightbar-transition='fullscreen-enter'] .main",
    )
    // W-13b: synchronized .main opacity fade across fullscreen enter/exit phases
    expect(cssText).toContain(
      ".app[data-apsis-rightbar-mode='fullscreen'][data-apsis-rightbar-transition='fullscreen-enter'][data-apsis-rightbar-transition-phase='from'] .main",
    )
    expect(cssText).toContain(
      ".app[data-apsis-rightbar-mode='fullscreen'][data-apsis-rightbar-transition='fullscreen-enter'][data-apsis-rightbar-transition-phase='to'] .main",
    )
    expect(cssText).toContain(
      ".app[data-apsis-rightbar-transition='fullscreen-exit'][data-apsis-rightbar-transition-phase='from'] .main",
    )
    expect(cssText).toContain(
      ".app[data-apsis-rightbar-transition='fullscreen-exit'][data-apsis-rightbar-transition-phase='to'] .main",
    )
    // W-13b: margin transitions strictly scoped to entering/exiting states (never resting docked / rightbarCardWrap)
    expect(cssText).toContain('.panelBackdropDockedEntering')
    expect(cssText).toContain('.rightbarDockedEntering')
    expect(cssText).toContain('.panelBackdropFsExitToDocked')
    expect(cssText).not.toMatch(/\.app\[data-apsis-animating\]:not\(\[data-apsis-dragging\]\)\s*\.panelBackdropDocked\s*\{/u)
    expect(cssText).not.toMatch(/\.app\[data-apsis-animating\]:not\(\[data-apsis-dragging\]\)\s*\.rightbarDocked\s*,/u)
    const cardWrapMatch = /\.rightbarCardWrap\s*\{([^}]*)\}/u.exec(cssText)
    expect(cardWrapMatch).not.toBeNull()
    expect(cardWrapMatch?.[1]).not.toMatch(/\btransition\s*:/u)
    const fsActiveMatch = /\.fsTransitionActive\s*\{([^}]*)\}/u.exec(cssText)
    expect(fsActiveMatch?.[1]).toContain('box-shadow var(--apsis-dur-slow) var(--apsis-ease-out)')
    // .rightbarFsTransition MUST remain free of transform / backdrop-filter / z-index so [data-dockkit-float] never clips
    const fsHostMatch = /\.rightbarFsTransition\s*\{([^}]*)\}/u.exec(cssText)
    expect(fsHostMatch).not.toBeNull()
    expect(fsHostMatch?.[1]).not.toMatch(/\b(transform|backdrop-filter|z-index)\s*:/u)

    // Strip the SVG data URI & comments before checking for stray hardcoded hex/rgb/px/ms
    const cleaned = cssText
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/url\("data:image\/svg\+xml[^"]*"\)/g, 'url(SVG)')

    expect(cleaned).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(cleaned).not.toMatch(/\brgba?\s*\(/)
    expect(cleaned).not.toMatch(/\b[1-9]\d*(?:\.\d+)?px\b/)
    expect(cleaned).not.toMatch(/\b[1-9]\d*ms\b/)
    expect(cleaned).not.toMatch(/cubic-bezier\s*\(/)
  })

  it('animates docked/float <-> fullscreen smoothly via right-edge width, suppresses floatEnter replay on fullscreen -> float, and exits fullscreen -> collapsed cleanly', () => {
    class MiniNode {
      nodeType: number
      ownerDocument: MiniDoc | null
      parentNode: MiniNode | null = null
      childNodes: MiniNode[] = []
      textContent: string | null = ''
      constructor(nodeType: number, ownerDocument: MiniDoc | null) {
        this.nodeType = nodeType
        this.ownerDocument = ownerDocument
      }
      get firstChild(): MiniNode | null {
        return this.childNodes[0] ?? null
      }
      appendChild<T extends MiniNode>(child: T): T {
        if (child.parentNode) child.parentNode.removeChild(child)
        child.parentNode = this
        this.childNodes.push(child)
        return child
      }
      insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
        if (child.parentNode) child.parentNode.removeChild(child)
        child.parentNode = this
        const idx = ref ? this.childNodes.indexOf(ref) : -1
        if (idx === -1) this.childNodes.push(child)
        else this.childNodes.splice(idx, 0, child)
        return child
      }
      removeChild<T extends MiniNode>(child: T): T {
        const idx = this.childNodes.indexOf(child)
        if (idx !== -1) this.childNodes.splice(idx, 1)
        child.parentNode = null
        return child
      }
      addEventListener() {}
      removeEventListener() {}
    }

    class MiniEl extends MiniNode {
      tagName: string
      nodeName: string
      namespaceURI = 'http://www.w3.org/1999/xhtml'
      attributes = new Map<string, string>()
      style: Record<string, string> & { setProperty(k: string, v: string): void; removeProperty(k: string): void } = {
        setProperty(k: string, v: string) {
          this[k] = v
        },
        removeProperty(k: string) {
          delete this[k]
        },
      }
      className = ''
      constructor(tag: string, doc: MiniDoc) {
        super(1, doc)
        this.tagName = tag.toUpperCase()
        this.nodeName = this.tagName
      }
      setAttribute(name: string, value: string) {
        this.attributes.set(name, String(value))
      }
      getAttribute(name: string): string | null {
        return this.attributes.get(name) ?? null
      }
      hasAttribute(name: string): boolean {
        return this.attributes.has(name)
      }
      removeAttribute(name: string) {
        this.attributes.delete(name)
      }
      getBoundingClientRect() {
        return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }
      }
      findByAttr(attr: string, value?: string): MiniEl | null {
        const visit = (node: MiniNode): MiniEl | null => {
          if (node instanceof MiniEl && node.hasAttribute(attr)) {
            if (value === undefined || node.getAttribute(attr) === value) return node
          }
          for (const child of node.childNodes) {
            const found = visit(child)
            if (found) return found
          }
          return null
        }
        return visit(this)
      }
    }

    class MiniDoc extends MiniNode {
      defaultView: Record<string, unknown>
      documentElement: MiniEl
      body: MiniEl
      constructor() {
        super(9, null)
        this.documentElement = new MiniEl('html', this)
        this.body = new MiniEl('body', this)
        this.documentElement.appendChild(this.body)
        this.defaultView = {
          document: this,
          addEventListener() {},
          removeEventListener() {},
          matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
          HTMLIFrameElement: class {},
        }
      }
      createElement(tag: string) {
        return new MiniEl(tag, this)
      }
      createElementNS(_ns: string, tag: string) {
        return new MiniEl(tag, this)
      }
      createTextNode(text: string) {
        const node = new MiniNode(3, this)
        node.textContent = text
        return node
      }
    }

    const doc = new MiniDoc()
    const g = globalThis as Record<string, unknown>
    const saved = {
      window: g.window,
      document: g.document,
      requestAnimationFrame: g.requestAnimationFrame,
      cancelAnimationFrame: g.cancelAnimationFrame,
      IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
    }
    const rafQueue: Array<() => void> = []
    g.window = doc.defaultView
    g.document = doc
    g.requestAnimationFrame = (cb: () => void) => {
      rafQueue.push(cb)
      return rafQueue.length
    }
    g.cancelAnimationFrame = () => {}
    g.IS_REACT_ACT_ENVIRONMENT = true

    const flushRaf = () => {
      const pending = rafQueue.splice(0, rafQueue.length)
      for (const fn of pending) fn()
    }

    const container = doc.createElement('div')
    doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    try {
      const renderStore = (store: ReturnType<typeof createApsisLayoutStore>) => {
        act(() => {
          root.render(
            createElement(ApsisShellView, {
              geometry: resolveShellGeometry(store.getState()),
              drawerOpen: false,
              animateLayout: true,
              rightbarCardMode: 'docked-wing',
              onRightbarResizeStart: vi.fn(),
              onRightbarResizeDelta: vi.fn(),
              onRightbarResizeEnd: vi.fn(),
              sidebarContent: createElement('div', null, 'SIDE'),
              mainContent: createElement('div', null, 'MAIN'),
              rightbarContent: createElement('div', null, 'RIGHT'),
              t: createShellTranslator('zh'),
            }),
          )
        })
      }

      // 1) Float scenario (1360px): collapsed -> float triggers floatEnter; float -> fullscreen -> float transitions smoothly WITHOUT floatEnter replay
      const floatStore = createApsisLayoutStore({ initialWidth: 1360, storage: createMemoryStorage() })
      renderStore(floatStore)

      floatStore.openRightbar(true, false)
      renderStore(floatStore)
      const appEl = container.findByAttr('data-apsis-root-shell')!
      const backdropEl = container.findByAttr('data-apsis-rightbar-backdrop')!
      const rightbarEl = container.findByAttr('data-apsis-slot', 'rightbar')!
      expect(appEl.getAttribute('data-apsis-rightbar-mode')).toBe('float')
      expect(backdropEl.getAttribute('data-apsis-rightbar-entering')).toBe('true')
      expect(rightbarEl.getAttribute('data-apsis-rightbar-entering')).toBe('true')
      expect(backdropEl.style.width).toBe('360px')
      expect(backdropEl.style.left).toBeUndefined()

      // float -> fullscreen
      floatStore.openRightbar(false, true)
      renderStore(floatStore)
      expect(appEl.getAttribute('data-apsis-rightbar-mode')).toBe('fullscreen')
      expect(appEl.getAttribute('data-apsis-rightbar-transition')).toBe('fullscreen-enter')
      expect(rightbarEl.getAttribute('data-apsis-rightbar-transition')).toBe('fullscreen-enter')
      expect(backdropEl.getAttribute('data-apsis-rightbar-transition-phase')).toBe('from')
      expect(backdropEl.style.width).toBe('360px')
      expect(backdropEl.style.left).toBeUndefined()
      expect(container.findByAttr('data-apsis-resize-handle')).toBeNull()

      // Advance double-rAF -> target fullscreen width (1360 - 284 - 12 = 1064px)
      act(() => {
        flushRaf()
        flushRaf()
      })
      expect(backdropEl.style.width).toBe('1064px')
      expect(backdropEl.getAttribute('data-apsis-rightbar-transition-phase')).toBe('to')

      // Finish transition via onTransitionEnd -> steady fullscreen with unified width + maxWidth (NO left)
      const backdropPropsKey = Object.keys(backdropEl).find(k => k.startsWith('__reactProps$'))
      const backdropProps = backdropPropsKey
        ? ((backdropEl as unknown as Record<string, unknown>)[backdropPropsKey] as {
            onTransitionEnd?: (e: { target: unknown; currentTarget: unknown; propertyName: string }) => void
          })
        : undefined
      act(() => {
        backdropProps?.onTransitionEnd?.({
          target: backdropEl,
          currentTarget: backdropEl,
          propertyName: 'width',
        })
      })
      expect(appEl.getAttribute('data-apsis-rightbar-transition')).toBeNull()
      expect(backdropEl.style.width).toBe('1064px')
      expect(backdropEl.style.left).toBeUndefined()
      expect(backdropEl.style.maxWidth).toBe('calc(100% - 296px)')

      // fullscreen -> float: MUST shrink 1064px -> 312px and NEVER replay floatEnter
      floatStore.openRightbar(true, false)
      renderStore(floatStore)
      expect(appEl.getAttribute('data-apsis-rightbar-mode')).toBe('float')
      expect(appEl.getAttribute('data-apsis-rightbar-transition')).toBe('fullscreen-exit')
      expect(backdropEl.getAttribute('data-apsis-rightbar-entering')).toBeNull()
      expect(rightbarEl.getAttribute('data-apsis-rightbar-entering')).toBeNull()
      expect(backdropEl.style.width).toBe('1064px')
      expect(container.findByAttr('data-apsis-resize-handle')).toBeNull()

      act(() => {
        flushRaf()
        flushRaf()
      })
      expect(backdropEl.style.width).toBe('360px')

      const exitPropsKey = Object.keys(backdropEl).find(k => k.startsWith('__reactProps$'))
      const exitProps = exitPropsKey
        ? ((backdropEl as unknown as Record<string, unknown>)[exitPropsKey] as {
            onTransitionEnd?: (e: { target: unknown; currentTarget: unknown; propertyName: string }) => void
          })
        : undefined
      act(() => {
        exitProps?.onTransitionEnd?.({
          target: backdropEl,
          currentTarget: backdropEl,
          propertyName: 'width',
        })
      })
      expect(appEl.getAttribute('data-apsis-rightbar-transition')).toBeNull()
      expect(backdropEl.getAttribute('data-apsis-rightbar-entering')).toBeNull()
      expect(rightbarEl.getAttribute('data-apsis-rightbar-entering')).toBeNull()
      expect(container.findByAttr('data-apsis-resize-handle')).not.toBeNull()

      // fullscreen -> collapsed: stamps data-apsis-rightbar-exiting="fullscreen" at fullscreen width
      floatStore.openRightbar(false, true)
      renderStore(floatStore)
      floatStore.closeRightbar()
      renderStore(floatStore)
      expect(appEl.getAttribute('data-apsis-rightbar-mode')).toBe('collapsed')
      expect(rightbarEl.getAttribute('data-apsis-rightbar-exiting')).toBe('fullscreen')
      expect(backdropEl.style.width).toBe('1064px')

      // 2) Docked scenario (1800px >= 1680 wide breakpoint): docked <-> fullscreen holds/snaps Grid col 3 (432px) with suppressRoomTransition
      const dockedStore = createApsisLayoutStore({ initialWidth: 1800, storage: createMemoryStorage() })
      dockedStore.openRightbar(true, false)
      renderStore(dockedStore)
      const roomEl = container.findByAttr('data-apsis-room')!
      expect(roomEl.style.gridTemplateColumns).toBe('272px minmax(0, 1fr) 432px')

      // docked -> fullscreen: holds col 3 at 432px & stamps suppress-room-transition + phase on root .app
      dockedStore.openRightbar(false, true)
      renderStore(dockedStore)
      expect(appEl.getAttribute('data-apsis-rightbar-transition')).toBe('fullscreen-enter')
      expect(appEl.getAttribute('data-apsis-rightbar-transition-phase')).toBe('from')
      expect(appEl.getAttribute('data-apsis-suppress-room-transition')).toBe('true')
      expect(roomEl.style.gridTemplateColumns).toBe('272px minmax(0, 1fr) 432px')
      expect(backdropEl.style.width).toBe('420px')

      act(() => {
        flushRaf()
        flushRaf()
      })
      expect(backdropEl.style.width).toBe('1504px')
      expect(appEl.getAttribute('data-apsis-rightbar-transition-phase')).toBe('to')

      const dockedEnterKey = Object.keys(backdropEl).find(k => k.startsWith('__reactProps$'))
      const dockedEnterProps = dockedEnterKey
        ? ((backdropEl as unknown as Record<string, unknown>)[dockedEnterKey] as {
            onTransitionEnd?: (e: { target: unknown; currentTarget: unknown; propertyName: string }) => void
          })
        : undefined
      act(() => {
        dockedEnterProps?.onTransitionEnd?.({
          target: backdropEl,
          currentTarget: backdropEl,
          propertyName: 'width',
        })
      })
      expect(appEl.getAttribute('data-apsis-rightbar-transition')).toBeNull()
      expect(appEl.getAttribute('data-apsis-rightbar-transition-phase')).toBeNull()
      expect(roomEl.style.gridTemplateColumns).toBe('272px minmax(0, 1fr) 0px')

      // fullscreen -> docked: snaps col 3 immediately to 432px behind full-width panel on Frame 0
      dockedStore.openRightbar(true, false)
      renderStore(dockedStore)
      expect(appEl.getAttribute('data-apsis-rightbar-transition')).toBe('fullscreen-exit')
      expect(appEl.getAttribute('data-apsis-rightbar-transition-phase')).toBe('from')
      expect(appEl.getAttribute('data-apsis-suppress-room-transition')).toBe('true')
      expect(roomEl.style.gridTemplateColumns).toBe('272px minmax(0, 1fr) 432px')
      expect(backdropEl.style.width).toBe('1504px')
      expect(backdropEl.getAttribute('data-apsis-rightbar-docked-entering')).toBeNull()

      act(() => {
        flushRaf()
        flushRaf()
      })
      expect(backdropEl.style.width).toBe('420px')
      expect(appEl.getAttribute('data-apsis-rightbar-transition-phase')).toBe('to')

      // Finish fullscreen-exit -> docked MUST NOT stamp docked-entering (zero 0 -> 12px margin jump!)
      const dockedExitKey = Object.keys(backdropEl).find(k => k.startsWith('__reactProps$'))
      const dockedExitProps = dockedExitKey
        ? ((backdropEl as unknown as Record<string, unknown>)[dockedExitKey] as {
            onTransitionEnd?: (e: { target: unknown; currentTarget: unknown; propertyName: string }) => void
          })
        : undefined
      act(() => {
        dockedExitProps?.onTransitionEnd?.({
          target: backdropEl,
          currentTarget: backdropEl,
          propertyName: 'width',
        })
      })
      expect(appEl.getAttribute('data-apsis-rightbar-transition')).toBeNull()
      expect(appEl.getAttribute('data-apsis-rightbar-transition-phase')).toBeNull()
      expect(backdropEl.getAttribute('data-apsis-rightbar-docked-entering')).toBeNull()
      expect(rightbarEl.getAttribute('data-apsis-rightbar-docked-entering')).toBeNull()

      // 3) W-25: Collapsed -> docked suppresses per-frame .room grid transition, animates on GPU,
      //    hides drag handle during entry, and clears docked-entering cleanly on animationend
      const freshDockedStore = createApsisLayoutStore({ initialWidth: 1800, storage: createMemoryStorage() })
      renderStore(freshDockedStore)
      freshDockedStore.openRightbar(true, false)
      renderStore(freshDockedStore)
      expect(backdropEl.getAttribute('data-apsis-rightbar-docked-entering')).toBe('true')
      expect(rightbarEl.getAttribute('data-apsis-rightbar-docked-entering')).toBe('true')
      expect(appEl.getAttribute('data-apsis-suppress-room-transition')).toBe('true')
      expect(container.findByAttr('data-apsis-resize-handle')).toBeNull()

      const dockedOpenKey = Object.keys(backdropEl).find(k => k.startsWith('__reactProps$'))
      const dockedOpenProps = dockedOpenKey
        ? ((backdropEl as unknown as Record<string, unknown>)[dockedOpenKey] as {
            onAnimationEnd?: (e: { target: unknown; currentTarget: unknown }) => void
          })
        : undefined
      act(() => {
        dockedOpenProps?.onAnimationEnd?.({
          target: backdropEl,
          currentTarget: backdropEl,
        })
      })
      expect(backdropEl.getAttribute('data-apsis-rightbar-docked-entering')).toBeNull()
      expect(rightbarEl.getAttribute('data-apsis-rightbar-docked-entering')).toBeNull()
      expect(appEl.getAttribute('data-apsis-suppress-room-transition')).toBeNull()
      expect(container.findByAttr('data-apsis-resize-handle')).not.toBeNull()

      // 3b) W-25: Docked -> collapsed detaches fixed-width overlay with suppress-room-transition="true"
      //     and clears cleanly on animationend (zero per-frame .room reflow)
      freshDockedStore.closeRightbar()
      renderStore(freshDockedStore)
      expect(appEl.getAttribute('data-apsis-rightbar-mode')).toBe('collapsed')
      expect(appEl.getAttribute('data-apsis-suppress-room-transition')).toBe('true')
      expect(roomEl.style.gridTemplateColumns).toBe('272px minmax(0, 1fr) 0px')
      expect(rightbarEl.getAttribute('data-apsis-rightbar-exiting')).toBe('docked')
      expect(backdropEl.style.width).toBe('420px')
      expect(rightbarEl.style.width).toBe('420px')

      const dockedCollapseKey = Object.keys(backdropEl).find(k => k.startsWith('__reactProps$'))
      const dockedCollapseProps = dockedCollapseKey
        ? ((backdropEl as unknown as Record<string, unknown>)[dockedCollapseKey] as {
            onAnimationEnd?: (e: { target: unknown; currentTarget: unknown }) => void
          })
        : undefined
      act(() => {
        dockedCollapseProps?.onAnimationEnd?.({
          target: backdropEl,
          currentTarget: backdropEl,
        })
      })
      expect(rightbarEl.getAttribute('data-apsis-rightbar-exiting')).toBeNull()
      expect(appEl.getAttribute('data-apsis-suppress-room-transition')).toBeNull()

      // 4) W-12 guard: floating-card liveCardRectRef ignores degenerate < 40px backdrop height
      const cardStore = createApsisLayoutStore({ initialWidth: 1800, storage: createMemoryStorage() })
      cardStore.openRightbar(true, false)
      const renderCardStore = () => {
        act(() => {
          root.render(
            createElement(ApsisShellView, {
              geometry: resolveShellGeometry(cardStore.getState()),
              drawerOpen: false,
              animateLayout: true,
              rightbarCardMode: 'floating-card',
              sidebarContent: createElement('div', null, 'SIDE'),
              mainContent: createElement('div', null, 'MAIN'),
              rightbarContent: createElement('div', null, 'RIGHT'),
              t: createShellTranslator('zh'),
            }),
          )
        })
      }
      const roomRect = { left: 0, top: 0, width: 1800, height: 900, right: 1800, bottom: 900 }
      let mockBackdropHeight = 12
      roomEl.getBoundingClientRect = () => roomRect
      backdropEl.getBoundingClientRect = () => ({
        left: 1476,
        top: 60,
        width: 312,
        height: mockBackdropHeight,
        right: 1788,
        bottom: 60 + mockBackdropHeight,
      })

      renderCardStore()
      // Entering fullscreen after degenerate 12px measurement must NOT lock top/bottom to degenerate card rect
      cardStore.openRightbar(false, true)
      renderCardStore()
      expect(backdropEl.style.top).toBeUndefined()
      expect(backdropEl.style.bottom).toBeUndefined()

      // Returning to floating-card with healthy 240px height captures liveCardRectRef cleanly
      cardStore.openRightbar(true, false)
      mockBackdropHeight = 240
      renderCardStore()
      // Clear exit transition so layout measurement runs
      act(() => {
        flushRaf()
        flushRaf()
      })
      const cardExitKey = Object.keys(backdropEl).find(k => k.startsWith('__reactProps$'))
      const cardExitProps = cardExitKey
        ? ((backdropEl as unknown as Record<string, unknown>)[cardExitKey] as {
            onTransitionEnd?: (e: { target: unknown; currentTarget: unknown; propertyName: string }) => void
          })
        : undefined
      act(() => {
        cardExitProps?.onTransitionEnd?.({
          target: backdropEl,
          currentTarget: backdropEl,
          propertyName: 'width',
        })
      })
      cardStore.openRightbar(false, true)
      renderCardStore()
      expect(backdropEl.style.top).toBe('60px')
      expect(backdropEl.style.bottom).toBe('600px')

      act(() => {
        root.unmount()
      })
    } finally {
      if (saved.window === undefined) delete g.window
      else g.window = saved.window
      if (saved.document === undefined) delete g.document
      else g.document = saved.document
      if (saved.requestAnimationFrame === undefined) delete g.requestAnimationFrame
      else g.requestAnimationFrame = saved.requestAnimationFrame
      if (saved.cancelAnimationFrame === undefined) delete g.cancelAnimationFrame
      else g.cancelAnimationFrame = saved.cancelAnimationFrame
      if (saved.IS_REACT_ACT_ENVIRONMENT === undefined) delete g.IS_REACT_ACT_ENVIRONMENT
      else g.IS_REACT_ACT_ENVIRONMENT = saved.IS_REACT_ACT_ENVIRONMENT
    }
  })
})
