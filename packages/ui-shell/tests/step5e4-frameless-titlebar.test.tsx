import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  clampWindowGeometry,
  computeDefaultAtlasWindowGeometry,
  createInitialWindowsLayout,
  openOrFocusAtlasWindow,
  toggleTileAtlasWindows,
} from '../src/client/atlas/atlasWindowLayout.js'
import {
  ApsisShellView,
  isDesktopFramelessTitlebarActive,
} from '../src/client/shell/ApsisShellFrame.js'
import { resolveShellGeometry } from '../src/client/shell/layout-store.js'
import {
  ApsisThemePresenter,
  DESKTOP_CHROME_SYNC_EVENT,
} from '../src/client/theme/theme-presenter.js'

const pkgRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))

function readPkgFile(relPath: string): string {
  return readFileSync(resolve(pkgRoot, relPath), 'utf8')
}

function createFakeDocForPresenter() {
  const events: string[] = []
  const attrs = new Map<string, string>()
  const bodyAttrs = new Map<string, string>()
  const makeStyle = () => {
    const map = new Map<string, string>()
    return {
      colorScheme: '',
      setProperty(k: string, v: string) {
        map.set(k, v)
      },
      removeProperty(k: string) {
        const prev = map.get(k) ?? ''
        map.delete(k)
        return prev
      },
      getPropertyValue(k: string) {
        return map.get(k) ?? ''
      },
    }
  }
  const headChildren: Array<{ name?: string; content?: string; isConnected: boolean; remove: () => void }> = []
  const documentElement = {
    style: makeStyle(),
    getAttribute: (name: string) => attrs.get(name) ?? null,
    setAttribute: (name: string, val: string) => attrs.set(name, val),
    removeAttribute: (name: string) => attrs.delete(name),
    hasAttribute: (name: string) => attrs.has(name),
  }
  const body = {
    style: makeStyle(),
    getAttribute: (name: string) => bodyAttrs.get(name) ?? null,
    setAttribute: (name: string, val: string) => bodyAttrs.set(name, val),
    removeAttribute: (name: string) => bodyAttrs.delete(name),
    hasAttribute: (name: string) => bodyAttrs.has(name),
  }
  const doc = {
    documentElement,
    body,
    head: {
      append(node: { name?: string; content?: string; isConnected: boolean; remove: () => void }) {
        node.isConnected = true
        headChildren.push(node)
      },
    },
    createElement(tag: string) {
      const node = {
        nodeName: tag.toUpperCase(),
        name: '',
        content: '',
        isConnected: false,
        remove() {
          node.isConnected = false
          const idx = headChildren.indexOf(node)
          if (idx >= 0) headChildren.splice(idx, 1)
        },
      }
      return node
    },
    querySelector: () => null,
    defaultView: {
      Event,
      dispatchEvent(ev: Event) {
        events.push(ev.type)
        return true
      },
      getComputedStyle: () => ({
        backgroundColor: '#2e3440',
        getPropertyValue: (prop: string) => (prop === '--apsis-canvas' ? '#2e3440' : ''),
      }),
    },
  }
  return { doc: doc as unknown as Document, events, attrs, bodyAttrs }
}

describe('Step 5E-4 (W-04): Electron frameless immersive titlebar & safe insets', () => {
  it('renders the translucent top drag band and evaluates desktop frameless state cleanly', () => {
    const geometry = resolveShellGeometry({
      appWidth: 1360,
      sidebarCollapsed: false,
      rightbarOpen: false,
      rightbarFullscreen: false,
      rightbarWidth: 324,
      posture: 'home',
      spatialRailEnabled: true,
    })

    const html = renderToStaticMarkup(
      createElement(ApsisShellView, {
        geometry,
        posture: 'home',
        drawerOpen: false,
        homeOverlaySlot: createElement('button', { type: 'button', 'data-testid': 'home-env-trigger' }, '窗景'),
        mainContent: createElement('div', { 'data-testid': 'main-slot' }, 'Home'),
      }),
    )

    expect(html).toContain('data-apsis-desktop-drag-bar="true"')
    expect(html).not.toContain('data-apsis-desktop-frameless="true"')
    // Electron resolves overlapping drag/no-drag regions by DOM order, not CSS z-index:
    // home-overlay must come after mainContent in DOM order so header[data-window-drag] never swallows clicks.
    const mainIdx = html.indexOf('data-testid="main-slot"')
    const overlayIdx = html.indexOf('data-apsis-slot="home-overlay"')
    expect(mainIdx).toBeGreaterThan(-1)
    expect(overlayIdx).toBeGreaterThan(mainIdx)

    const fakeDoc = (mode: string | null, fullscreen: string | null) =>
      ({
        documentElement: {
          getAttribute: (name: string) =>
            name === 'data-apsis-desktop-titlebar'
              ? mode
              : name === 'data-apsis-desktop-fullscreen'
                ? fullscreen
                : null,
        },
      }) as unknown as Document

    expect(isDesktopFramelessTitlebarActive(fakeDoc(null, null))).toBe(false)
    expect(isDesktopFramelessTitlebarActive(fakeDoc('native', null))).toBe(false)
    expect(isDesktopFramelessTitlebarActive(fakeDoc('overlay', null))).toBe(true)
    expect(isDesktopFramelessTitlebarActive(fakeDoc('inset', null))).toBe(true)
    expect(isDesktopFramelessTitlebarActive(fakeDoc('overlay', 'true'))).toBe(false)
    expect(isDesktopFramelessTitlebarActive(fakeDoc('inset', 'true'))).toBe(false)
  })

  it('notifies desktop chrome bridge on theme apply, theme color refresh, and hot-disable dispose', () => {
    const { doc, events, attrs, bodyAttrs } = createFakeDocForPresenter()
    const presenter = new ApsisThemePresenter({ doc })

    presenter.apply({
      preference: 'dark',
      active: { colorScheme: 'dark', tokens: { '--dsw-alias-bg-base': '#2e3440' } },
    })
    expect(events).toEqual([DESKTOP_CHROME_SYNC_EVENT])

    presenter.refreshThemeColor()
    expect(events).toEqual([DESKTOP_CHROME_SYNC_EVENT, DESKTOP_CHROME_SYNC_EVENT])

    presenter.dispose()
    expect(events).toEqual([
      DESKTOP_CHROME_SYNC_EVENT,
      DESKTOP_CHROME_SYNC_EVENT,
      DESKTOP_CHROME_SYNC_EVENT,
    ])
    expect(attrs.has('data-ds-theme-source')).toBe(false)
    expect(bodyAttrs.has('data-ds-dark-theme')).toBe(false)
  })

  it('declares frameless titlebar tokens, fullscreen reset, drag band, and conversation header no-drag guards', () => {
    const tokensCss = readPkgFile('src/styles/tokens.css')
    expect(tokensCss).toContain('--apsis-titlebar-h:        0px;')
    expect(tokensCss).toContain('--apsis-titlebar-height-desktop: 36px;')
    expect(tokensCss).toContain(
      ":root[data-apsis-desktop-titlebar='overlay']:not([data-apsis-desktop-fullscreen='true'])",
    )
    expect(tokensCss).toContain(
      ":root[data-apsis-desktop-titlebar='inset']:not([data-apsis-desktop-fullscreen='true'])",
    )
    expect(tokensCss).toContain('--dsh-dockkit-float-top:           var(--apsis-titlebar-h);')

    const frameCss = readPkgFile('src/client/shell/ApsisShellFrame.module.css')
    expect(frameCss).toContain('.titlebarDragBand')
    expect(frameCss).toContain('-webkit-app-region: drag;')
    expect(frameCss).toContain('padding-top: var(--apsis-titlebar-h);')
    expect(frameCss).toContain('calc(var(--apsis-titlebar-h) + var(--apsis-frame-gap-top))')
    expect(frameCss).toContain('calc(var(--apsis-titlebar-h) + var(--apsis-page-pad-top))')

    const overridesCss = readPkgFile('src/client/theme/host-overrides.css')
    expect(overridesCss).toContain(
      "[data-apsis-root-shell][data-apsis-desktop-frameless='true'] [data-slot='main.conversation'] header[data-window-drag]",
    )
    expect(overridesCss).toContain(
      "[data-apsis-root-shell][data-apsis-desktop-frameless='true']:not([data-apsis-posture='home']) [data-slot='main.conversation'] header[data-window-drag]",
    )
    expect(overridesCss).toContain('-webkit-app-region: no-drag;')

    // Floating overlays over the frameless header drag strip (e.g., Home `窗景` button & popovers) must explicitly opt out of window drag
    expect(frameCss).toContain('.homeOverlayHost > * {\n    pointer-events: auto;\n    -webkit-app-region: no-drag;')
    const envPopoverCss = readPkgFile('src/client/home/ApsisWindowEnvironmentPopover.module.css')
    expect(envPopoverCss).toContain('-webkit-app-region: no-drag;')
    const prismPopoverCss = readPkgFile('src/client/prism/prism-popover.module.css')
    expect(prismPopoverCss).toContain('-webkit-app-region: no-drag;')

    const atlasCss = readPkgFile('src/client/atlas/ApsisStarAtlas3D.module.css')
    expect(atlasCss).toContain('top: var(--apsis-atlas-hud-top);')
  })

  it('shifts Star Atlas floating windows and tiling safely below the desktop frameless titlebar while preserving web coordinates', () => {
    const webViewport = { width: 1360, height: 860, leftInsetPx: 82 }
    const desktopViewport = { width: 1360, height: 860, leftInsetPx: 82, topInsetPx: 28 }

    const webClamped = clampWindowGeometry({ x: 200, y: 10, w: 420, h: 400, z: 1 }, webViewport)
    const desktopClamped = clampWindowGeometry(
      { x: 200, y: 10, w: 420, h: 400, z: 1 },
      desktopViewport,
    )
    expect(webClamped.y).toBe(60)
    expect(desktopClamped.y).toBe(88)

    const webDefault = computeDefaultAtlasWindowGeometry(0, webViewport)
    const desktopDefault = computeDefaultAtlasWindowGeometry(0, desktopViewport)
    expect(webDefault.y).toBe(66)
    expect(desktopDefault.y).toBe(94)

    let state = createInitialWindowsLayout()
    state = openOrFocusAtlasWindow(state, 'sess-a', desktopViewport).state
    state = openOrFocusAtlasWindow(state, 'sess-b', desktopViewport, {
      openInNewWindow: true,
    }).state
    const tiled = toggleTileAtlasWindows(state, desktopViewport)
    expect(tiled.action).toBe('tiled')
    expect(tiled.state.isTiled).toBe(true)
    for (const win of tiled.state.windows) {
      expect(win.y).toBeGreaterThanOrEqual(98)
    }
  })
})
