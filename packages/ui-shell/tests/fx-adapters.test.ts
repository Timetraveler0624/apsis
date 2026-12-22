import { readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { act, Component, createElement, type ReactNode, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error ESM script helper without .d.ts
import { buildClientBundle, PLATFORM_MODULES } from '../../../scripts/normalize-client-banner.mjs'
import { createApsisInputAttachSlot } from '../src/client/chat/ComposerFxBridge.js'
import { createShellTranslator } from '../src/client/i18n.js'
import {
  APSIS_ATTACH_MENU_DEFAULTS,
  APSIS_BORDER_BEAM_DEFAULTS,
  APSIS_METAL_SEND_DEFAULTS,
  APSIS_THINKING_ORB_DEFAULTS,
  ApsisAttachMenu,
  ApsisBorderBeam,
  ApsisMetalContextKeeper,
  ApsisMetalReflectScope,
  ApsisMetalSend,
  ApsisThinkingOrb,
  cleanupMetalFxStyleResidue,
  isMetalFxSupported,
  METAL_FX_STYLE_ELEMENT_ID,
  resolveChatFxStage,
  resolveOrbPresetSize,
  shouldMetalFlow,
  shouldShowMetalGlow,
  useMetalReflectTarget,
  usePrefersReducedMotion,
} from '../src/client/fx/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(__dirname, '..')
const tokensCssPath = resolve(pkgRoot, 'src', 'styles', 'tokens.css')

describe('Batch 1 Micro-FX locked L defaults & token parity', () => {
  it('locks exact L-approved micro-FX parameter defaults', () => {
    expect(APSIS_BORDER_BEAM_DEFAULTS).toEqual({
      spreadPx: 36,
      durationSec: 8.4,
      opacity: 0.37,
      borderRadiusPx: 18,
    })

    expect(APSIS_THINKING_ORB_DEFAULTS).toEqual({
      state: 'solving',
      palette: 'warm-white',
      size: 22,
      speed: 1,
    })

    expect(APSIS_METAL_SEND_DEFAULTS).toEqual({
      strength: 1,
      preset: 'chromatic',
      proximityRadiusPx: 120,
    })

    expect(APSIS_ATTACH_MENU_DEFAULTS).toEqual({
      mode: 'gooey',
      gooeyBlurPx: 7,
      gooeyContrast: 20,
    })
  })

  it('keeps tokens.css Batch 1 FX declarations aligned with locked defaults', () => {
    const css = readFileSync(tokensCssPath, 'utf8')
    expect(css).toContain('--apsis-beam-spread:            36px;')
    expect(css).toContain('--apsis-beam-duration:          8.4s;')
    expect(css).toContain('--apsis-beam-opacity:           .37;')
    expect(css).toContain('--apsis-orb-size:               22px;')
    expect(css).toContain('--apsis-orb-warm-white:         var(--apsis-p-ink);')
    expect(css).toContain('--apsis-metal-strength:         1;')
    expect(css).toContain('--apsis-metal-preset:           chromatic;')
    expect(css).toContain('--apsis-metal-proximity:        120;')
    expect(css).toContain('--apsis-gooey-blur:             7;')
  })

  it('maps arbitrary compact and showcase orb sizes onto valid thinking-orbs presets (20 | 64)', () => {
    expect(resolveOrbPresetSize(22)).toBe(20)
    expect(resolveOrbPresetSize(20)).toBe(20)
    expect(resolveOrbPresetSize(32)).toBe(20)
    expect(resolveOrbPresetSize(42)).toBe(64)
    expect(resolveOrbPresetSize(64)).toBe(64)
  })
})

describe('resolveChatFxStage — strict §5 single-hero-effect mutual exclusion', () => {
  it('resolves idle stage with all animated FX parked', () => {
    const res = resolveChatFxStage({ running: false, hasSendableText: false })
    expect(res).toEqual({
      stage: 'idle',
      hero: 'none',
      beamActive: false,
      orbsActive: false,
      orbState: null,
      metalVisible: true,
      metalFlowing: false,
      reducedMotion: false,
    })
  })

  it('resolves composing stage with metal-fx as sole hero', () => {
    const res = resolveChatFxStage({ running: false, hasSendableText: true })
    expect(res).toEqual({
      stage: 'composing',
      hero: 'metal-fx',
      beamActive: false,
      orbsActive: false,
      orbState: null,
      metalVisible: true,
      metalFlowing: true,
      reducedMotion: false,
    })
  })

  it('freezes metal flow in composing stage when reducedMotion is enabled', () => {
    const res = resolveChatFxStage({ running: false, hasSendableText: true, reducedMotion: true })
    expect(res.hero).toBe('metal-fx')
    expect(res.metalVisible).toBe(true)
    expect(res.metalFlowing).toBe(false)
    expect(res.beamActive).toBe(false)
    expect(res.orbsActive).toBe(false)
  })

  it('resolves thinking / tool / search stages with thinking-orbs as sole hero and metal stop ring parked', () => {
    const thinking = resolveChatFxStage({ running: true, hasSendableText: true, phase: 'thinking' })
    expect(thinking).toEqual({
      stage: 'thinking',
      hero: 'thinking-orbs',
      beamActive: false,
      orbsActive: true,
      orbState: 'working',
      metalVisible: true,
      metalFlowing: false,
      reducedMotion: false,
    })

    const tool = resolveChatFxStage({ running: true, hasSendableText: false, phase: 'tool' })
    expect(tool.stage).toBe('tool')
    expect(tool.hero).toBe('thinking-orbs')
    expect(tool.orbsActive).toBe(true)
    expect(tool.orbState).toBe('solving')
    expect(tool.beamActive).toBe(false)
    expect(tool.metalVisible).toBe(true)
    expect(tool.metalFlowing).toBe(false)

    const search = resolveChatFxStage({ running: true, hasSendableText: false, phase: 'search' })
    expect(search.stage).toBe('search')
    expect(search.hero).toBe('thinking-orbs')
    expect(search.orbsActive).toBe(true)
    expect(search.orbState).toBe('searching')
    expect(search.beamActive).toBe(false)
    expect(search.metalVisible).toBe(true)
    expect(search.metalFlowing).toBe(false)

    // Omitting phase while running defaults conservatively to thinking
    const fallback = resolveChatFxStage({ running: true, hasSendableText: false })
    expect(fallback.stage).toBe('thinking')
    expect(fallback.hero).toBe('thinking-orbs')
    expect(fallback.orbState).toBe('working')
  })

  it('resolves streaming stage with border-beam as sole hero (orbs off, metal stop ring parked)', () => {
    const res = resolveChatFxStage({ running: true, hasSendableText: true, phase: 'streaming' })
    expect(res).toEqual({
      stage: 'streaming',
      hero: 'border-beam',
      beamActive: true,
      orbsActive: false,
      orbState: null,
      metalVisible: true,
      metalFlowing: false,
      reducedMotion: false,
    })
  })

  it('never activates more than one animated hero effect across the full input matrix', () => {
    const phases = [undefined, null, 'thinking', 'tool', 'search', 'streaming'] as const
    for (const running of [false, true]) {
      for (const hasSendableText of [false, true]) {
        for (const phase of phases) {
          for (const reducedMotion of [false, true]) {
            const res = resolveChatFxStage({ running, hasSendableText, phase, reducedMotion })
            const activeCount = [res.beamActive, res.orbsActive, res.metalFlowing].filter(Boolean).length
            expect(activeCount).toBeLessThanOrEqual(1)
          }
        }
      }
    }
  })
})

describe('shouldMetalFlow & shouldShowMetalGlow — unified send/stop motion & proximity gating', () => {
  it('enables send glow ONLY when canSend && distance <= 120 && !reducedMotion && !disabled', () => {
    expect(shouldShowMetalGlow({ canSend: true, running: false, distancePx: 0 })).toBe(true)
    expect(shouldShowMetalGlow({ canSend: true, running: false, distancePx: 80 })).toBe(true)
    expect(shouldShowMetalGlow({ canSend: true, running: false, distancePx: 120 })).toBe(true)
    expect(shouldMetalFlow({ canSend: true, running: false, distancePx: 300 })).toBe(true)
    expect(shouldMetalFlow({ canSend: true, running: false, distancePx: 40 })).toBe(true)
  })

  it('keeps stop button calm/static away and wakes both flow and glow within 120px when running', () => {
    // Far away: calm static metal ring, zero glow (§5 mutex)
    expect(shouldMetalFlow({ canSend: false, running: true, distancePx: 120.1 })).toBe(false)
    expect(shouldShowMetalGlow({ canSend: false, running: true, distancePx: 120.1 })).toBe(false)
    expect(shouldMetalFlow({ canSend: false, running: true, distancePx: Number.POSITIVE_INFINITY })).toBe(false)
    expect(shouldShowMetalGlow({ canSend: false, running: true, distancePx: Number.POSITIVE_INFINITY })).toBe(false)

    // Near (<= 120px): metal ring flows smoothly and glow fades in
    expect(shouldMetalFlow({ canSend: false, running: true, distancePx: 120 })).toBe(true)
    expect(shouldShowMetalGlow({ canSend: false, running: true, distancePx: 120 })).toBe(true)
    expect(shouldMetalFlow({ canSend: false, running: true, distancePx: 0 })).toBe(true)
    expect(shouldShowMetalGlow({ canSend: false, running: true, distancePx: 0 })).toBe(true)

    // Reduced motion or disabled suppresses both flow & glow even at distance 0
    expect(shouldMetalFlow({ canSend: false, running: true, distancePx: 0, reducedMotion: true })).toBe(false)
    expect(shouldShowMetalGlow({ canSend: false, running: true, distancePx: 0, reducedMotion: true })).toBe(false)
    expect(shouldMetalFlow({ canSend: false, running: true, distancePx: 0, disabled: true })).toBe(false)
    expect(shouldShowMetalGlow({ canSend: false, running: true, distancePx: 0, disabled: true })).toBe(false)
  })

  it('suppresses glow outside proximity radius or for non-finite / negative distances', () => {
    expect(shouldShowMetalGlow({ canSend: true, running: false, distancePx: 120.1 })).toBe(false)
    expect(shouldShowMetalGlow({ canSend: true, running: false, distancePx: 240 })).toBe(false)
    expect(shouldShowMetalGlow({ canSend: true, running: false, distancePx: Number.POSITIVE_INFINITY })).toBe(false)
    expect(shouldShowMetalGlow({ canSend: true, running: false, distancePx: Number.NaN })).toBe(false)
    expect(shouldShowMetalGlow({ canSend: true, running: false, distancePx: -1 })).toBe(false)
  })

  it('suppresses flow and glow when idle empty, disabled, or under reducedMotion even at distance 0', () => {
    expect(shouldMetalFlow({ canSend: false, running: false, distancePx: 0 })).toBe(false)
    expect(shouldShowMetalGlow({ canSend: false, running: false, distancePx: 0 })).toBe(false)
    expect(shouldMetalFlow({ canSend: true, running: false, distancePx: 0, disabled: true })).toBe(false)
    expect(shouldShowMetalGlow({ canSend: true, running: false, distancePx: 0, disabled: true })).toBe(false)
    expect(shouldMetalFlow({ canSend: true, running: false, distancePx: 0, reducedMotion: true })).toBe(false)
    expect(shouldShowMetalGlow({ canSend: true, running: false, distancePx: 0, reducedMotion: true })).toBe(false)
    // Explicit non-stop mode while running with empty draft stays inert
    expect(shouldMetalFlow({ canSend: false, running: true, isStopMode: false, distancePx: 0 })).toBe(false)
    expect(shouldShowMetalGlow({ canSend: false, running: true, isStopMode: false, distancePx: 0 })).toBe(false)
  })

  it('respects custom proximityRadiusPx overrides', () => {
    expect(shouldShowMetalGlow({ canSend: true, running: false, distancePx: 150, proximityRadiusPx: 160 })).toBe(true)
    expect(shouldShowMetalGlow({ canSend: true, running: false, distancePx: 150, proximityRadiusPx: 100 })).toBe(false)
    expect(shouldMetalFlow({ canSend: false, running: true, distancePx: 150, proximityRadiusPx: 160 })).toBe(true)
    expect(shouldMetalFlow({ canSend: false, running: true, distancePx: 150, proximityRadiusPx: 100 })).toBe(false)
  })
})

describe('SSR-safe module imports & exported API surface', () => {
  it('imports all FX components, hooks, and helpers cleanly in Node without DOM globals', () => {
    expect(typeof ApsisBorderBeam).toBe('function')
    expect(typeof ApsisThinkingOrb).toBe('function')
    expect(typeof ApsisMetalSend).toBe('function')
    expect(typeof ApsisMetalContextKeeper).toBe('function')
    expect(typeof ApsisMetalReflectScope).toBe('function')
    expect(typeof useMetalReflectTarget).toBe('function')
    expect(typeof ApsisAttachMenu).toBe('function')
    expect(typeof usePrefersReducedMotion).toBe('function')
    expect(typeof isMetalFxSupported).toBe('function')
    expect(typeof cleanupMetalFxStyleResidue).toBe('function')
    expect(METAL_FX_STYLE_ELEMENT_ID).toBe('metal-fx-styles')
    // Calling isMetalFxSupported and cleanup in SSR/Node must be safe no-ops
    expect(isMetalFxSupported()).toBe(false)
    expect(() => cleanupMetalFxStyleResidue()).not.toThrow()
  })

  it('bundles all 4 Libraries.dev packages and FX CSS Modules cleanly via normalize-client-banner without unknown externals', async () => {
    const tempOut = join(tmpdir(), `apsis-fx-bundle-test-${Date.now()}.js`)
    try {
      const built = await buildClientBundle({
        pkgDir: pkgRoot,
        entry: 'src/client/fx/index.ts',
        out: tempOut,
      })
      const code = readFileSync(built.outPath, 'utf8')
      expect(code).toContain('window.__ModuleLoader__.load')
      // All 4 official Libraries.dev packages bundled cleanly
      expect(code).toContain('data-beam-bloom')
      expect(code).toContain('Searching…')
      expect(code).toContain('metal-fx-glow-svg')
      expect(code).toContain('data-gooey-svg')
      // Patched metal-fx@2.0.10 lifecycle guards bundled (no leaked top-level visibilitychange, detached webglcontextlost)
      expect(code).toContain('removeEventListener("webglcontextlost"')
      expect(code).toContain('removeEventListener("visibilitychange"')
      expect(code).not.toMatch(/typeof document\s*<\s*"u"\s*&&\s*document\.addEventListener\("visibilitychange",\s*\(\)\s*=>/)
      // All 4 FX CSS Modules registered via virtual:apsis-styles
      expect(code).toContain('@apsis-ai/ui-shell/src/client/fx/ApsisBorderBeam.module.css')
      expect(code).toContain('@apsis-ai/ui-shell/src/client/fx/ApsisThinkingOrb.module.css')
      expect(code).toContain('@apsis-ai/ui-shell/src/client/fx/ApsisMetalSend.module.css')
      expect(code).toContain('@apsis-ai/ui-shell/src/client/fx/ApsisAttachMenu.module.css')
      // Every remaining runtime require() must be in PLATFORM_MODULES
      const requiredModules = [...new Set([...code.matchAll(/\brequire\(["']([^"']+)["']\)/g)].map((m) => m[1]))]
      for (const mod of requiredModules) {
        expect(PLATFORM_MODULES).toContain(mod)
      }
    } finally {
      rmSync(tempOut, { force: true })
    }
  }, 30_000)
})

function createMinimalDom() {
  class FakeNode {
    nodeType: number
    ownerDocument: FakeDocument | null
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    textContent: string | null = ''
    constructor(nodeType: number, ownerDocument: FakeDocument | null) {
      this.nodeType = nodeType
      this.ownerDocument = ownerDocument
    }
    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null
    }
    appendChild<T extends FakeNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      this.childNodes.push(child)
      return child
    }
    insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      const idx = ref ? this.childNodes.indexOf(ref) : -1
      if (idx === -1) this.childNodes.push(child)
      else this.childNodes.splice(idx, 0, child)
      return child
    }
    removeChild<T extends FakeNode>(child: T): T {
      const idx = this.childNodes.indexOf(child)
      if (idx !== -1) this.childNodes.splice(idx, 1)
      child.parentNode = null
      return child
    }
    contains(other: unknown): boolean {
      let cur = other as FakeNode | null
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }
    addEventListener() {}
    removeEventListener() {}
  }

  class FakeElement extends FakeNode {
    tagName: string
    nodeName: string
    namespaceURI = 'http://www.w3.org/1999/xhtml'
    attributes = new Map<string, string>()
    style: Record<string, string> = {}
    className = ''
    disabled = false
    type = ''
    constructor(tag: string, doc: FakeDocument) {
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
    removeAttribute(name: string) {
      this.attributes.delete(name)
    }
    querySelector(): FakeElement | null {
      return null
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 32, height: 32, right: 32, bottom: 32 }
    }
  }

  class FakeDocument extends FakeNode {
    defaultView: Record<string, unknown>
    documentElement: FakeElement
    body: FakeElement
    head: FakeElement
    activeElement: FakeElement | null = null
    constructor() {
      super(9, null)
      this.defaultView = {
        document: this,
        addEventListener() {},
        removeEventListener() {},
        HTMLIFrameElement: class {},
      }
      this.documentElement = new FakeElement('html', this)
      this.head = new FakeElement('head', this)
      this.body = new FakeElement('body', this)
      this.documentElement.appendChild(this.head)
      this.documentElement.appendChild(this.body)
    }
    createElement(tag: string) {
      return new FakeElement(tag, this)
    }
    createElementNS(_ns: string, tag: string) {
      return new FakeElement(tag, this)
    }
    createTextNode(text: string) {
      const node = new FakeNode(3, this)
      node.textContent = text
      return node
    }
    querySelector(): FakeElement | null {
      return null
    }
    getElementById(): FakeElement | null {
      return null
    }
  }

  const doc = new FakeDocument()
  return { doc, win: doc.defaultView, FakeElement }
}

describe('ApsisMetalReflectScope + useMetalReflectTarget real React mount', () => {
  it('mounts and unmounts without Maximum update depth loop and keeps callback ref stable', () => {
    const { doc, win } = createMinimalDom()
    const g = globalThis as Record<string, unknown>
    const prevWindow = g.window
    const prevDocument = g.document
    const prevAct = g.IS_REACT_ACT_ENVIRONMENT

    g.window = win
    g.document = doc
    g.IS_REACT_ACT_ENVIRONMENT = true

    const seenRefs: Array<(el: HTMLElement | null) => void> = []
    let pillRenderCount = 0

    function ReasoningPill() {
      pillRenderCount += 1
      const reflectRef = useMetalReflectTarget()
      seenRefs.push(reflectRef)
      return createElement('button', { ref: reflectRef, type: 'button' }, '推理 · 高')
    }

    const container = doc.createElement('div')
    doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    try {
      // Mount ReasoningPill + ApsisMetalSend together inside ApsisMetalReflectScope
      act(() => {
        root.render(
          createElement(
            ApsisMetalReflectScope,
            null,
            createElement(ReasoningPill),
            createElement(ApsisMetalSend, { canSend: true, running: false }),
          ),
        )
      })

      // Pill must mount cleanly in 1 render without ref detach/attach oscillation
      expect(pillRenderCount).toBe(1)
      expect(seenRefs).toHaveLength(1)

      // Re-rendering the scope tree keeps useMetalReflectTarget() referentially identical
      act(() => {
        root.render(
          createElement(
            ApsisMetalReflectScope,
            null,
            createElement(ReasoningPill),
            createElement(ApsisMetalSend, { canSend: false, running: false }),
          ),
        )
      })
      expect(seenRefs).toHaveLength(2)
      expect(seenRefs[1]).toBe(seenRefs[0])

      // Unmounting detaches ref cleanly without throwing
      expect(() => {
        act(() => {
          root.unmount()
        })
      }).not.toThrow()
    } finally {
      if (prevWindow === undefined) delete g.window
      else g.window = prevWindow
      if (prevDocument === undefined) delete g.document
      else g.document = prevDocument
      if (prevAct === undefined) delete g.IS_REACT_ACT_ENVIRONMENT
      else g.IS_REACT_ACT_ENVIRONMENT = prevAct
    }
  })
})

describe('ApsisAttachMenu closed vs open ARIA menu roles', () => {
  const sampleItems = [
    { id: 'files', label: '上传文件' },
    { id: 'image', label: '上传图片' },
  ] as const

  it('omits role="menu" and role="menuitem" when closed in both gooey and glass modes so global shortcuts stay active', () => {
    for (const mode of ['gooey', 'glass'] as const) {
      const closedHtml = renderToStaticMarkup(
        createElement(ApsisAttachMenu, {
          items: sampleItems,
          mode,
          open: false,
          reducedMotion: mode === 'glass',
        }),
      )
      expect(closedHtml).not.toContain('role="menu"')
      expect(closedHtml).not.toContain('role="menuitem"')

      const openHtml = renderToStaticMarkup(
        createElement(ApsisAttachMenu, {
          items: sampleItems,
          mode,
          open: true,
          reducedMotion: mode === 'glass',
        }),
      )
      expect(openHtml).toContain('role="menu"')
      expect(openHtml.match(/role="menuitem"/g)?.length).toBe(sampleItems.length)
    }
  })

  it('supports upward and downward direction anchoring, stamps data-apsis-attach-direction, and auto-closes when direction flips', () => {
    const upHtml = renderToStaticMarkup(
      createElement(ApsisAttachMenu, {
        items: sampleItems,
        mode: 'glass',
        direction: 'up',
        open: true,
        reducedMotion: true,
      }),
    )
    expect(upHtml).toContain('data-apsis-attach-direction="up"')

    const downHtml = renderToStaticMarkup(
      createElement(ApsisAttachMenu, {
        items: sampleItems,
        mode: 'gooey',
        direction: 'down',
        open: false,
      }),
    )
    expect(downHtml).toContain('data-apsis-attach-direction="down"')

    const cssText = readFileSync(
      resolve(pkgRoot, 'src', 'client', 'fx', 'ApsisAttachMenu.module.css'),
      'utf8',
    )
    expect(cssText).toContain(".wrap[data-apsis-attach-direction='down'] .gooeyStage")
    expect(cssText).toContain(".wrap[data-apsis-attach-direction='down'] .popover")

    const tokensText = readFileSync(tokensCssPath, 'utf8')
    expect(tokensText).toContain('--apsis-gooey-stage-h:          204px;')
    expect(tokensText).toContain('--apsis-switch-track-on:')
    expect(tokensText).toContain('--apsis-env-switch-active-fill:')
    expect(tokensText).toContain('--apsis-composer-overlay-hero-max-h:')
    expect(tokensText).toContain('--apsis-settings-plugin-list-max-h: 420px;')

    // Auto-close when direction flips while open
    const { doc, win } = createMinimalDom()
    const g = globalThis as Record<string, unknown>
    const prevWindow = g.window
    const prevDocument = g.document
    const prevAct = g.IS_REACT_ACT_ENVIRONMENT
    g.window = win
    g.document = doc
    g.IS_REACT_ACT_ENVIRONMENT = true

    const onOpenChange = vi.fn()
    const container = doc.createElement('div')
    doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    try {
      act(() => {
        root.render(
          createElement(ApsisAttachMenu, {
            items: sampleItems,
            mode: 'glass',
            direction: 'down',
            defaultOpen: true,
            reducedMotion: true,
            onOpenChange,
          }),
        )
      })
      const wrap = container.childNodes[0] as unknown as { getAttribute(k: string): string | null }
      expect(wrap.getAttribute('data-apsis-attach-direction')).toBe('down')
      expect(wrap.getAttribute('data-apsis-attach-open')).toBe('true')
      expect(onOpenChange).not.toHaveBeenCalled()

      act(() => {
        root.render(
          createElement(ApsisAttachMenu, {
            items: sampleItems,
            mode: 'glass',
            direction: 'up',
            defaultOpen: true,
            reducedMotion: true,
            onOpenChange,
          }),
        )
      })
      expect(wrap.getAttribute('data-apsis-attach-direction')).toBe('up')
      expect(wrap.getAttribute('data-apsis-attach-open')).toBe('false')
      expect(onOpenChange).toHaveBeenCalledWith(false)

      act(() => {
        root.unmount()
      })
    } finally {
      if (prevWindow === undefined) delete g.window
      else g.window = prevWindow
      if (prevDocument === undefined) delete g.document
      else g.document = prevDocument
      if (prevAct === undefined) delete g.IS_REACT_ACT_ENVIRONMENT
      else g.IS_REACT_ACT_ENVIRONMENT = prevAct
    }
  })

  it('ApsisInputAttachSlot detects Hero vs Active phase, switches attach direction, and publishes/clears --apsis-composer-below-h', () => {
    const { doc, win } = createMinimalDom()
    const g = globalThis as Record<string, unknown>
    const prevWindow = g.window
    const prevDocument = g.document
    const prevAct = g.IS_REACT_ACT_ENVIRONMENT
    const prevMO = g.MutationObserver

    const observers: Array<{ callback: () => void; targets: unknown[] }> = []
    class FakeMutationObserver {
      private entry: { callback: () => void; targets: unknown[] }
      constructor(cb: () => void) {
        this.entry = { callback: cb, targets: [] }
        observers.push(this.entry)
      }
      observe(target: unknown) {
        this.entry.targets.push(target)
      }
      disconnect() {
        this.entry.targets = []
      }
    }

    ;(win as Record<string, unknown>).innerHeight = 900
    ;(win as Record<string, unknown>).matchMedia = () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    })
    const prevRO = g.ResizeObserver
    const prevRAF = g.requestAnimationFrame
    const prevCAF = g.cancelAnimationFrame
    g.ResizeObserver = class {
      observe() {}
      disconnect() {}
    }
    let nextRafId = 1
    const rafCallbacks = new Map<number, FrameRequestCallback>()
    g.requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafCallbacks.set(id, cb)
      return id
    }
    g.cancelAnimationFrame = (id: number) => {
      rafCallbacks.delete(id)
    }
    const flushRaf = () => {
      const pending = [...rafCallbacks.entries()]
      rafCallbacks.clear()
      for (const [, cb] of pending) {
        cb(16)
      }
    }
    g.window = win
    g.document = doc
    g.MutationObserver = FakeMutationObserver
    g.IS_REACT_ACT_ENVIRONMENT = true

    const heroFrame = doc.createElement('div')
    heroFrame.setAttribute('data-apsis-hero-frame', 'true')
    heroFrame.setAttribute('data-hero', 'true')
    const card = doc.createElement('div')
    card.setAttribute('data-composer-card', 'true')
    const cssProps = new Map<string, string>()
    ;(card.style as Record<string, unknown>).setProperty = (k: string, v: string) => {
      cssProps.set(k, v)
    }
    ;(card.style as Record<string, unknown>).removeProperty = (k: string) => {
      cssProps.delete(k)
    }
    card.getBoundingClientRect = () => ({ left: 100, top: 400, width: 704, height: 100, right: 804, bottom: 500 })

    // Wire minimal closest() on FakeElement prototype for the test hierarchy
    const attachClosest = (el: typeof card) => {
      ;(el as unknown as { closest: (sel: string) => unknown }).closest = function (sel: string) {
        let cur: unknown = this
        while (cur && typeof cur === 'object') {
          const node = cur as { getAttribute?: (k: string) => string | null; parentNode?: unknown }
          if (sel === '[data-composer-card]' && node.getAttribute?.('data-composer-card') !== null) return cur
          if (sel === '[data-apsis-hero-frame]' && node.getAttribute?.('data-apsis-hero-frame') !== null) return cur
          if (sel === '[data-conversation-content]' && node.getAttribute?.('data-conversation-content') !== null)
            return cur
          if (sel === '[data-content-phase]' && node.getAttribute?.('data-content-phase') !== null) return cur
          cur = node.parentNode
        }
        return null
      }
    }
    const slotHost = doc.createElement('div')
    heroFrame.appendChild(card)
    card.appendChild(slotHost)
    doc.body.appendChild(heroFrame)

    // Ensure every created element inherits closest()
    const origCreate = doc.createElement.bind(doc)
    doc.createElement = (tag: string) => {
      const el = origCreate(tag)
      attachClosest(el)
      return el
    }
    attachClosest(heroFrame)
    attachClosest(card)
    attachClosest(slotHost)

    const AttachSlot = createApsisInputAttachSlot(() => createShellTranslator('zh'))
    const root = createRoot(slotHost as unknown as Element)

    const findMenu = (node: typeof slotHost): typeof slotHost | null => {
      if (node.getAttribute?.('data-apsis-attach-menu') === 'true') return node
      for (const ch of node.childNodes) {
        const hit = findMenu(ch as typeof slotHost)
        if (hit) return hit
      }
      return null
    }

    try {
      act(() => {
        root.render(createElement(AttachSlot, {}))
      })
      act(() => {
        flushRaf()
      })

      const menuEl = findMenu(slotHost)!
      expect(menuEl).not.toBeNull()
      expect(menuEl.getAttribute('data-apsis-attach-direction')).toBe('down')
      // 900 - 500 - 16 = 384px (published on rAF to avoid forced sync reflow on mount)
      expect(cssProps.get('--apsis-composer-below-h')).toBe('384px')
      const stageBefore = menuEl.childNodes[0]?.childNodes[0] ?? null

      // Transition Hero -> Active
      heroFrame.setAttribute('data-hero', 'false')
      act(() => {
        for (const obs of observers) {
          if (obs.targets.includes(heroFrame)) obs.callback()
        }
      })

      expect(menuEl.getAttribute('data-apsis-attach-direction')).toBe('up')
      expect(cssProps.has('--apsis-composer-below-h')).toBe(false)
      // Verify <Liquid key={direction}> remounted its DOM container so MirroredItem re-measures offsetTop
      const stageAfter = menuEl.childNodes[0]?.childNodes[0] ?? null
      expect(stageBefore).not.toBeNull()
      expect(stageAfter).not.toBeNull()
      expect(stageAfter).not.toBe(stageBefore)

      act(() => {
        root.unmount()
      })
    } finally {
      if (prevWindow === undefined) delete g.window
      else g.window = prevWindow
      if (prevDocument === undefined) delete g.document
      else g.document = prevDocument
      if (prevAct === undefined) delete g.IS_REACT_ACT_ENVIRONMENT
      else g.IS_REACT_ACT_ENVIRONMENT = prevAct
      if (prevMO === undefined) delete g.MutationObserver
      else g.MutationObserver = prevMO
      if (prevRO === undefined) delete g.ResizeObserver
      else g.ResizeObserver = prevRO
      if (prevRAF === undefined) delete g.requestAnimationFrame
      else g.requestAnimationFrame = prevRAF
      if (prevCAF === undefined) delete g.cancelAnimationFrame
      else g.cancelAnimationFrame = prevCAF
    }
  })
})

describe('Patched metal-fx@2.0.10 failed 2D context acquisition rollback & recovery', () => {
  it('leaks zero visibilitychange listeners or #metal-fx-styles on host/glow 2D failure and recovers cleanly on valid mount', async () => {
    let allow2d = false
    let max2dCalls = Number.POSITIVE_INFINITY
    let used2dCalls = 0
    const activeVisibilityListeners = new Set<unknown>()

    const createFakeWebGL2 = () => ({
      BLEND: 0x0be2,
      ONE: 1,
      ONE_MINUS_SRC_ALPHA: 0x0303,
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      FLOAT: 0x1406,
      TEXTURE0: 0x84c0,
      TEXTURE_2D: 0x0de1,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      LINEAR: 0x2601,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      CLAMP_TO_EDGE: 0x812f,
      enable() {},
      blendFunc() {},
      createShader: () => ({}),
      shaderSource() {},
      compileShader() {},
      getShaderParameter: () => true,
      getShaderInfoLog: () => '',
      deleteShader() {},
      createProgram: () => ({}),
      attachShader() {},
      linkProgram() {},
      getProgramParameter: () => true,
      getProgramInfoLog: () => '',
      useProgram() {},
      deleteProgram() {},
      createBuffer: () => ({}),
      bindBuffer() {},
      bufferData() {},
      deleteBuffer() {},
      getAttribLocation: () => 0,
      enableVertexAttribArray() {},
      vertexAttribPointer() {},
      getUniformLocation: () => ({}),
      createTexture: () => ({}),
      activeTexture() {},
      bindTexture() {},
      texImage2D() {},
      texParameteri() {},
      uniform1i() {},
      deleteTexture() {},
      getExtension: () => ({ loseContext() {} }),
    })

    const createFake2d = () => ({
      save() {},
      restore() {},
      scale() {},
      clearRect() {},
      drawImage() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      stroke() {},
      roundRect() {},
      fill() {},
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(Math.max(1, w * h * 4)),
      }),
      createImageData: (w: number, h: number) => ({
        data: new Uint8ClampedArray(Math.max(1, w * h * 4)),
      }),
      putImageData() {},
      fillStyle: '#000',
      strokeStyle: '#fff',
      lineCap: 'round',
      lineJoin: 'round',
      lineWidth: 1,
      globalCompositeOperation: 'source-over',
      globalAlpha: 1,
    })

    class TestNode {
      nodeType: number
      ownerDocument: TestDocument | null
      parentNode: TestNode | null = null
      childNodes: TestNode[] = []
      textContent: string | null = ''
      constructor(nodeType: number, ownerDocument: TestDocument | null) {
        this.nodeType = nodeType
        this.ownerDocument = ownerDocument
      }
      get firstChild(): TestNode | null {
        return this.childNodes[0] ?? null
      }
      appendChild<T extends TestNode>(child: T): T {
        if (child.parentNode) child.parentNode.removeChild(child)
        child.parentNode = this
        this.childNodes.push(child)
        return child
      }
      insertBefore<T extends TestNode>(child: T, ref: TestNode | null): T {
        if (child.parentNode) child.parentNode.removeChild(child)
        child.parentNode = this
        const idx = ref ? this.childNodes.indexOf(ref) : -1
        if (idx === -1) this.childNodes.push(child)
        else this.childNodes.splice(idx, 0, child)
        return child
      }
      removeChild<T extends TestNode>(child: T): T {
        const idx = this.childNodes.indexOf(child)
        if (idx !== -1) this.childNodes.splice(idx, 1)
        child.parentNode = null
        return child
      }
      remove() {
        this.parentNode?.removeChild(this)
      }
      addEventListener() {}
      removeEventListener() {}
    }

    class TestElement extends TestNode {
      tagName: string
      nodeName: string
      namespaceURI = 'http://www.w3.org/1999/xhtml'
      id = ''
      className = ''
      width = 0
      height = 0
      attributes = new Map<string, string>()
      style: Record<string, unknown> & { setProperty(k: string, v: string): void } = {
        setProperty(k: string, v: string) {
          ;(this as Record<string, unknown>)[k] = v
        },
      }
      constructor(tag: string, doc: TestDocument) {
        super(1, doc)
        this.tagName = tag.toUpperCase()
        this.nodeName = this.tagName
      }
      setAttribute(name: string, value: string) {
        if (name === 'id') this.id = String(value)
        this.attributes.set(name, String(value))
      }
      getAttribute(name: string): string | null {
        return this.attributes.get(name) ?? null
      }
      removeAttribute(name: string) {
        if (name === 'id') this.id = ''
        this.attributes.delete(name)
      }
      getBoundingClientRect() {
        return { left: 0, top: 0, width: 32, height: 32, right: 32, bottom: 32 }
      }
      getContext(type: string) {
        if (type === 'webgl2') return createFakeWebGL2()
        if (type === '2d') {
          if (!allow2d || used2dCalls >= max2dCalls) return null
          used2dCalls += 1
          return createFake2d()
        }
        return null
      }
    }

    class TestDocument extends TestNode {
      defaultView: Record<string, unknown>
      documentElement: TestElement
      head: TestElement
      body: TestElement
      hidden = false
      constructor() {
        super(9, null)
        this.defaultView = {
          document: this,
          devicePixelRatio: 1,
          addEventListener() {},
          removeEventListener() {},
          matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
          HTMLIFrameElement: class {},
        }
        this.documentElement = new TestElement('html', this)
        this.head = new TestElement('head', this)
        this.body = new TestElement('body', this)
        this.documentElement.appendChild(this.head)
        this.documentElement.appendChild(this.body)
      }
      createElement(tag: string) {
        return new TestElement(tag, this)
      }
      createElementNS(_ns: string, tag: string) {
        return new TestElement(tag, this)
      }
      createTextNode(text: string) {
        const node = new TestNode(3, this)
        node.textContent = text
        return node
      }
      getElementById(id: string): TestElement | null {
        const visit = (node: TestNode): TestElement | null => {
          if (node instanceof TestElement && node.id === id) return node
          for (const child of node.childNodes) {
            const found = visit(child)
            if (found) return found
          }
          return null
        }
        return visit(this.documentElement)
      }
      override addEventListener(type: string, listener: unknown) {
        if (type === 'visibilitychange') activeVisibilityListeners.add(listener)
      }
      override removeEventListener(type: string, listener: unknown) {
        if (type === 'visibilitychange') activeVisibilityListeners.delete(listener)
      }
    }

    class TestErrorBoundary extends Component<
      { readonly onCatch: (err: Error) => void; readonly children: ReactNode },
      { readonly hasError: boolean }
    > {
      override state = { hasError: false }
      static getDerivedStateFromError() {
        return { hasError: true }
      }
      override componentDidCatch(error: Error) {
        this.props.onCatch(error)
      }
      override render() {
        return this.state.hasError ? null : this.props.children
      }
    }

    const doc = new TestDocument()
    const g = globalThis as Record<string, unknown>
    const saved = {
      window: g.window,
      document: g.document,
      OffscreenCanvas: g.OffscreenCanvas,
      ResizeObserver: g.ResizeObserver,
      IntersectionObserver: g.IntersectionObserver,
      Path2D: g.Path2D,
      getComputedStyle: g.getComputedStyle,
      requestAnimationFrame: g.requestAnimationFrame,
      cancelAnimationFrame: g.cancelAnimationFrame,
      IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
    }

    let rafSeq = 1
    g.window = doc.defaultView
    g.document = doc
    g.OffscreenCanvas = undefined
    g.ResizeObserver = class {
      observe() {}
      disconnect() {}
    }
    g.IntersectionObserver = undefined
    g.Path2D = class {
      moveTo() {}
      lineTo() {}
      closePath() {}
      rect() {}
      addPath() {}
    }
    g.getComputedStyle = () => ({ borderTopLeftRadius: '16px' })
    g.requestAnimationFrame = () => ++rafSeq
    g.cancelAnimationFrame = () => {}
    g.IS_REACT_ACT_ENVIRONMENT = true

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const root1El = doc.createElement('div')
    const root2El = doc.createElement('div')
    const root3El = doc.createElement('div')
    doc.body.appendChild(root1El)
    doc.body.appendChild(root2El)
    doc.body.appendChild(root3El)
    const root1 = createRoot(root1El as unknown as Element)
    const root2 = createRoot(root2El as unknown as Element)
    const root3 = createRoot(root3El as unknown as Element)

    try {
      // Load a fresh ESM instance of patched metal-fx so isMetalFxSupported() evaluates against our test DOM
      const metalFxEntry = resolve(pkgRoot, 'node_modules', 'metal-fx', 'dist', 'index.es.js')
      const { MetalFx } = (await import(
        `${pathToFileURL(metalFxEntry).href}?rollback-test=${Date.now()}`
      )) as typeof import('metal-fx')

      // 1) Importing metal-fx must register zero top-level visibilitychange listeners or styles
      expect(activeVisibilityListeners.size).toBe(0)
      expect(doc.getElementById(METAL_FX_STYLE_ELEMENT_ID)).toBeNull()

      // 2) First mount fails because hostCanvas.getContext('2d') returns null
      allow2d = false
      const caughtErrors: Error[] = []
      act(() => {
        root1.render(
          createElement(
            TestErrorBoundary,
            { onCatch: (err) => caughtErrors.push(err) },
            createElement(
              MetalFx,
              { variant: 'circle', theme: 'dark', preset: 'chromatic', disableGlow: true },
              createElement('span'),
            ),
          ),
        )
      })
      expect(caughtErrors.some((e) => e.message.includes('canvas 2D context unavailable'))).toBe(true)
      // Must NOT leak a visibilitychange listener or inject #metal-fx-styles on failed 2D context acquisition
      expect(activeVisibilityListeners.size).toBe(0)
      expect(doc.getElementById(METAL_FX_STYLE_ELEMENT_ID)).toBeNull()

      act(() => {
        root1.unmount()
      })
      expect(activeVisibilityListeners.size).toBe(0)

      // 3) Subsequent valid mount succeeds, binds visibilitychange, and injects #metal-fx-styles
      allow2d = true
      act(() => {
        root2.render(
          createElement(
            MetalFx,
            { variant: 'circle', theme: 'dark', preset: 'chromatic', disableGlow: true },
            createElement('span'),
          ),
        )
      })
      expect(activeVisibilityListeners.size).toBe(1)
      expect(doc.getElementById(METAL_FX_STYLE_ELEMENT_ID)).not.toBeNull()

      // 4) Removing #metal-fx-styles externally and mounting another valid instance re-injects #metal-fx-styles
      cleanupMetalFxStyleResidue(doc as unknown as Document)
      expect(doc.getElementById(METAL_FX_STYLE_ELEMENT_ID)).toBeNull()
      act(() => {
        root3.render(
          createElement(
            MetalFx,
            { variant: 'circle', theme: 'dark', preset: 'chromatic', disableGlow: true },
            createElement('span'),
          ),
        )
      })
      expect(doc.getElementById(METAL_FX_STYLE_ELEMENT_ID)).not.toBeNull()
      expect(activeVisibilityListeners.size).toBe(1)

      // 5) Unmounting all active instances tears down the shared renderer & removes visibilitychange cleanly
      act(() => {
        root3.unmount()
        root2.unmount()
      })
      expect(activeVisibilityListeners.size).toBe(0)

      // 6) Glow-canvas 2D failure AFTER hostCanvas succeeded tears down sole renderer AND cleans #metal-fx-styles
      cleanupMetalFxStyleResidue(doc as unknown as Document)
      allow2d = true
      used2dCalls = 0
      max2dCalls = 1 // hostCanvas succeeds (Kn runs & injects #metal-fx-styles), glow canvas fails inside Ho()
      const glowEl = doc.createElement('div')
      doc.body.appendChild(glowEl)
      const glowRoot = createRoot(glowEl as unknown as Element)
      const glowErrors: Error[] = []
      act(() => {
        glowRoot.render(
          createElement(
            TestErrorBoundary,
            { onCatch: (err) => glowErrors.push(err) },
            createElement(
              MetalFx,
              { variant: 'circle', theme: 'dark', preset: 'chromatic', disableGlow: false },
              createElement('span'),
            ),
          ),
        )
      })
      expect(glowErrors.some((e) => e.message.includes('glow canvas 2D context unavailable'))).toBe(true)
      expect(activeVisibilityListeners.size).toBe(0)
      expect(doc.getElementById(METAL_FX_STYLE_ELEMENT_ID)).toBeNull()
      act(() => {
        glowRoot.unmount()
      })
    } finally {
      consoleErrorSpy.mockRestore()
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete g[k]
        else g[k] = v
      }
    }
  })
})

describe('MetalFxErrorBoundary isolation in ApsisMetalContextKeeper & ApsisMetalSend', () => {
  it('contains mid-mount MetalFx throws without crashing the root shell, renders a working fallback send button, and cleans #metal-fx-styles', async () => {
    const { doc, win, FakeElement } = createMinimalDom()
    const g = globalThis as Record<string, unknown>
    const prevWindow = g.window
    const prevDocument = g.document
    const prevAct = g.IS_REACT_ACT_ENVIRONMENT

    // Extend minimal doc with real id tracking & remove() so #metal-fx-styles cleanup is verified
    const styleById = new Map<string, { remove(): void }>()
    const origCreateElement = doc.createElement.bind(doc)
    doc.createElement = (tag: string) => {
      const el = origCreateElement(tag) as InstanceType<typeof FakeElement> & {
        id: string
        remove(): void
      }
      el.id = ''
      el.remove = () => {
        if (el.id) styleById.delete(el.id)
        el.parentNode?.removeChild(el)
      }
      return el
    }
    doc.getElementById = (id: string) =>
      (styleById.get(id) as unknown as InstanceType<typeof FakeElement>) ?? null

    g.window = win
    g.document = doc
    g.IS_REACT_ACT_ENVIRONMENT = true

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onSendSpy = vi.fn()
    let outerCrashCount = 0

    class OuterShellBoundary extends Component<
      { readonly children: ReactNode },
      { readonly crashed: boolean }
    > {
      override state = { crashed: false }
      static getDerivedStateFromError() {
        return { crashed: true }
      }
      override componentDidCatch() {
        outerCrashCount += 1
      }
      override render() {
        return this.state.crashed ? createElement('div', { 'data-apsis-shell-crash': 'true' }) : this.props.children
      }
    }

    vi.resetModules()
    vi.doMock('metal-fx', () => ({
      isMetalFxSupported: () => true,
      MetalFx: function ThrowingMetalFx() {
        useLayoutEffect(() => {
          // Simulate #metal-fx-styles already injected before shader/glow throws
          const styleEl = doc.createElement('style') as InstanceType<typeof FakeElement> & {
            id: string
            remove(): void
          }
          styleEl.id = METAL_FX_STYLE_ELEMENT_ID
          doc.head.appendChild(styleEl)
          styleById.set(METAL_FX_STYLE_ELEMENT_ID, styleEl)
          throw new Error('metal-fx: simulated shader compile failure')
        }, [])
        return createElement('div', { 'data-metal-fx-mock': 'true' })
      },
    }))

    const container = doc.createElement('div')
    doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    try {
      const mod = await import('../src/client/fx/ApsisMetalSend.js')

      act(() => {
        root.render(
          createElement(
            OuterShellBoundary,
            null,
            createElement(
              'div',
              { 'data-apsis-root-shell': 'true' },
              createElement(mod.ApsisMetalContextKeeper, null),
              createElement(mod.ApsisMetalSend, {
                canSend: true,
                running: false,
                onSend: onSendSpy,
              }),
            ),
          ),
        )
      })

      // 1) Root shell survives (OuterShellBoundary never caught an error)
      expect(outerCrashCount).toBe(0)

      // 2) Zero stray #metal-fx-styles left behind after boundary catch
      expect(doc.getElementById(METAL_FX_STYLE_ELEMENT_ID)).toBeNull()

      // Walk rendered DOM tree to assert keeper collapsed to null and fallback send button works
      const allElements: Array<InstanceType<typeof FakeElement>> = []
      const walk = (node: { childNodes?: unknown[] }) => {
        if (node instanceof FakeElement) allElements.push(node)
        for (const child of node.childNodes ?? []) {
          walk(child as { childNodes?: unknown[] })
        }
      }
      walk(container)

      expect(allElements.some((el) => el.getAttribute('data-apsis-shell-crash') === 'true')).toBe(false)
      expect(allElements.some((el) => el.getAttribute('data-apsis-metal-keeper') === 'true')).toBe(false)
      expect(allElements.some((el) => el.getAttribute('data-apsis-metal-send') === 'true')).toBe(true)

      const fallbackBtn = allElements.find((el) => el.tagName === 'BUTTON') as
        | (InstanceType<typeof FakeElement> & Record<string, unknown>)
        | undefined
      expect(fallbackBtn).toBeDefined()
      expect(fallbackBtn?.disabled).toBe(false)

      // Trigger React onClick handler on the rendered fallback button
      const propsKey = fallbackBtn
        ? Object.keys(fallbackBtn).find((k) => k.startsWith('__reactProps$'))
        : undefined
      const reactProps = propsKey ? (fallbackBtn?.[propsKey] as { onClick?: () => void }) : undefined
      expect(typeof reactProps?.onClick).toBe('function')
      act(() => {
        reactProps?.onClick?.()
      })
      expect(onSendSpy).toHaveBeenCalledTimes(1)

      act(() => {
        root.unmount()
      })
    } finally {
      vi.doUnmock('metal-fx')
      vi.resetModules()
      consoleErrorSpy.mockRestore()
      if (prevWindow === undefined) delete g.window
      else g.window = prevWindow
      if (prevDocument === undefined) delete g.document
      else g.document = prevDocument
      if (prevAct === undefined) delete g.IS_REACT_ACT_ENVIRONMENT
      else g.IS_REACT_ACT_ENVIRONMENT = prevAct
    }
  })
})

describe('ApsisMetalSend unified liquid-metal stop mode proximity flow & glow', () => {
  it('renders stop mode inside unified MetalFx shell, stays paused/no-glow when far, and wakes flow + glow + reflection within 120px', async () => {
    const { doc, win, FakeElement } = createMinimalDom()
    const g = globalThis as Record<string, unknown>
    const prevWindow = g.window
    const prevDocument = g.document
    const prevAct = g.IS_REACT_ACT_ENVIRONMENT

    // Capture window pointermove listeners so we can simulate live cursor approach/departure
    const pointerMoveListeners = new Set<(event: { clientX: number; clientY: number }) => void>()
    win.addEventListener = (type: string, fn: (event: { clientX: number; clientY: number }) => void) => {
      if (type === 'pointermove') pointerMoveListeners.add(fn)
    }
    win.removeEventListener = (type: string, fn: (event: { clientX: number; clientY: number }) => void) => {
      if (type === 'pointermove') pointerMoveListeners.delete(fn)
    }

    g.window = win
    g.document = doc
    g.IS_REACT_ACT_ENVIRONMENT = true

    const observedMetalProps: Array<{
      paused?: boolean
      reflectionTargets?: ReadonlyArray<unknown>
      style?: Record<string, unknown>
    }> = []

    vi.resetModules()
    vi.doMock('metal-fx', () => ({
      isMetalFxSupported: () => true,
      MetalFx: function MockMetalFx(props: {
        readonly paused?: boolean
        readonly reflectionTargets?: ReadonlyArray<unknown>
        readonly style?: Record<string, unknown>
        readonly disableGlow?: boolean
        readonly children?: ReactNode
      }) {
        // Ignore the offscreen 1x1 keeper (`disableGlow: true`) so we record only the primary button shell
        if (!props.disableGlow) {
          observedMetalProps.push({
            paused: props.paused,
            reflectionTargets: props.reflectionTargets,
            style: props.style,
          })
        }
        return createElement('div', { 'data-mock-metal-shell': 'true' }, props.children)
      },
    }))

    const container = doc.createElement('div')
    doc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    const onStopSpy = vi.fn()

    try {
      const mod = await import('../src/client/fx/ApsisMetalSend.js')

      function Harness({
        reducedMotion = false,
        disabled = false,
      }: {
        readonly reducedMotion?: boolean
        readonly disabled?: boolean
      }) {
        const reflectRef = mod.useMetalReflectTarget()
        return createElement(
          'div',
          null,
          createElement('button', { ref: reflectRef, type: 'button' }, '推理 · 高'),
          createElement(mod.ApsisMetalSend, {
            canSend: false,
            running: true,
            reducedMotion,
            disabled,
            onStop: onStopSpy,
          }),
        )
      }

      const renderHarness = (props?: { reducedMotion?: boolean; disabled?: boolean }) => {
        act(() => {
          root.render(
            createElement(mod.ApsisMetalReflectScope, null, createElement(Harness, props)),
          )
        })
      }

      const findSlot = () => {
        let found: InstanceType<typeof FakeElement> | null = null
        const walk = (node: { childNodes?: unknown[] }) => {
          if (node instanceof FakeElement && node.getAttribute('data-apsis-metal-send') === 'true') {
            found = node
            return
          }
          for (const child of node.childNodes ?? []) walk(child as { childNodes?: unknown[] })
        }
        walk(container)
        return found as InstanceType<typeof FakeElement> | null
      }

      const findStopButton = (slot: InstanceType<typeof FakeElement>) => {
        let found: (InstanceType<typeof FakeElement> & Record<string, unknown>) | null = null
        const walk = (node: { childNodes?: unknown[] }) => {
          if (node instanceof FakeElement && node.tagName === 'BUTTON') {
            found = node as InstanceType<typeof FakeElement> & Record<string, unknown>
            return
          }
          for (const child of node.childNodes ?? []) walk(child as { childNodes?: unknown[] })
        }
        walk(slot)
        return found as (InstanceType<typeof FakeElement> & Record<string, unknown>) | null
      }

      const hasMetalShell = (slot: InstanceType<typeof FakeElement>) => {
        let found = false
        const walk = (node: { childNodes?: unknown[] }) => {
          if (node instanceof FakeElement && node.getAttribute('data-mock-metal-shell') === 'true') {
            found = true
            return
          }
          for (const child of node.childNodes ?? []) walk(child as { childNodes?: unknown[] })
        }
        walk(slot)
        return found
      }

      // 1) Initial mount in stop mode (pointer far): unified MetalFx shell with --apsis-metal-fill / --apsis-metal-ink, paused & no glow
      renderHarness()
      const slot = findSlot()
      expect(slot).not.toBeNull()
      expect(hasMetalShell(slot!)).toBe(true)
      expect(slot!.getAttribute('data-apsis-metal-mode')).toBe('stop')
      expect(slot!.getAttribute('data-apsis-metal-running')).toBe('true')
      expect(slot!.getAttribute('data-apsis-metal-paused')).toBe('true')
      expect(slot!.getAttribute('data-apsis-metal-glow')).toBe('false')
      const initialMetal = observedMetalProps.at(-1)
      expect(initialMetal?.paused).toBe(true)
      expect(initialMetal?.reflectionTargets).toEqual([])
      expect(initialMetal?.style?.background).toBe('var(--apsis-metal-fill)')
      expect(initialMetal?.style?.color).toBe('var(--apsis-metal-ink)')

      // 2) Move pointer within 120px of button center (16, 16) -> flows, glows, reflects onto pill
      act(() => {
        for (const fn of pointerMoveListeners) fn({ clientX: 20, clientY: 20 })
      })
      expect(slot!.getAttribute('data-apsis-metal-paused')).toBe('false')
      expect(slot!.getAttribute('data-apsis-metal-glow')).toBe('true')
      const nearMetal = observedMetalProps.at(-1)
      expect(nearMetal?.paused).toBe(false)
      expect(nearMetal?.reflectionTargets?.length).toBe(1)

      // 3) While near, reducedMotion freezes flow, glow, and reflection
      renderHarness({ reducedMotion: true })
      expect(slot!.getAttribute('data-apsis-metal-paused')).toBe('true')
      expect(slot!.getAttribute('data-apsis-metal-glow')).toBe('false')
      expect(observedMetalProps.at(-1)?.reflectionTargets).toEqual([])

      // 4) While near, disabled freezes flow and glow
      renderHarness({ reducedMotion: false, disabled: true })
      expect(slot!.getAttribute('data-apsis-metal-paused')).toBe('true')
      expect(slot!.getAttribute('data-apsis-metal-glow')).toBe('false')

      // 5) Re-enable while near -> resumes; move pointer far (400, 400) -> returns to calm static ring
      renderHarness({ reducedMotion: false, disabled: false })
      expect(slot!.getAttribute('data-apsis-metal-paused')).toBe('false')
      expect(slot!.getAttribute('data-apsis-metal-glow')).toBe('true')
      act(() => {
        for (const fn of pointerMoveListeners) fn({ clientX: 400, clientY: 400 })
      })
      expect(slot!.getAttribute('data-apsis-metal-paused')).toBe('true')
      expect(slot!.getAttribute('data-apsis-metal-glow')).toBe('false')
      expect(observedMetalProps.at(-1)?.reflectionTargets).toEqual([])

      // 6) Clicking the unified stop button triggers onStop
      const stopBtn = findStopButton(slot!)
      expect(stopBtn).not.toBeNull()
      const propsKey = Object.keys(stopBtn!).find((k) => k.startsWith('__reactProps$'))
      const reactProps = propsKey ? (stopBtn![propsKey] as { onClick?: () => void }) : undefined
      act(() => {
        reactProps?.onClick?.()
      })
      expect(onStopSpy).toHaveBeenCalledTimes(1)

      act(() => {
        root.unmount()
      })
    } finally {
      vi.doUnmock('metal-fx')
      vi.resetModules()
      if (prevWindow === undefined) delete g.window
      else g.window = prevWindow
      if (prevDocument === undefined) delete g.document
      else g.document = prevDocument
      if (prevAct === undefined) delete g.IS_REACT_ACT_ENVIRONMENT
      else g.IS_REACT_ACT_ENVIRONMENT = prevAct
    }
  })
})

describe('ApsisMetalSend Star Atlas expand transform & stale geometry protection (Step 3/6)', () => {
  it('detects scale-distorted slots and stale MetalFx circle geometry without false positives on layout-less or HiDPI elements', async () => {
    const mod = await import('../src/client/fx/ApsisMetalSend.js')

    // Layout-less DOM (happy-dom / minimal test DOM) must never false-positive
    expect(
      mod.isMetalSlotScaleDistorted({
        offsetWidth: 0,
        offsetHeight: 0,
        getBoundingClientRect: () => ({ width: 0, height: 0 }),
      } as unknown as HTMLElement),
    ).toBe(false)

    // Untransformed 34x34 slot -> not distorted
    expect(
      mod.isMetalSlotScaleDistorted({
        offsetWidth: 34,
        offsetHeight: 34,
        getBoundingClientRect: () => ({ width: 34, height: 34 }),
      } as unknown as HTMLElement),
    ).toBe(false)

    // Sub-pixel rounding tolerance (e.g. 125%/150% Windows DPI) -> not distorted
    expect(
      mod.isMetalSlotScaleDistorted({
        offsetWidth: 34,
        offsetHeight: 34,
        getBoundingClientRect: () => ({ width: 33.6, height: 34.4 }),
      } as unknown as HTMLElement),
    ).toBe(false)

    // Non-uniform FLIP scale(0.32, 0.65) -> distorted!
    expect(
      mod.isMetalSlotScaleDistorted({
        offsetWidth: 34,
        offsetHeight: 34,
        getBoundingClientRect: () => ({ width: 10.9, height: 22.1 }),
      } as unknown as HTMLElement),
    ).toBe(true)

    // Stale MetalFx geometry: squished 4px borderRadius & 8x18 backing canvas on 34x34 slot
    const prevWin = (globalThis as Record<string, unknown>).window
    ;(globalThis as Record<string, unknown>).window = { devicePixelRatio: 1 }
    try {
      const makeSlot = (borderRadius: string, canvasW: number, canvasH: number) =>
        ({
          offsetWidth: 34,
          offsetHeight: 34,
          querySelector: (sel: string) =>
            sel === '.metal-fx-root'
              ? {
                  style: { borderRadius },
                  querySelector: (childSel: string) =>
                    childSel === 'canvas.metal-fx-canvas' ? { width: canvasW, height: canvasH } : null,
                }
              : null,
        }) as unknown as HTMLElement

      expect(mod.isMetalFxGeometryStale(makeSlot('17px', 34, 34))).toBe(false)
      expect(mod.isMetalFxGeometryStale(makeSlot('4px', 34, 34))).toBe(true)
      expect(mod.isMetalFxGeometryStale(makeSlot('17px', 8, 18))).toBe(true)

      ;(globalThis as Record<string, unknown>).window = { devicePixelRatio: 2 }
      expect(mod.isMetalFxGeometryStale(makeSlot('17px', 68, 68))).toBe(false)
      expect(mod.isMetalFxGeometryStale(makeSlot('17px', 16, 36))).toBe(true)
    } finally {
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window
      else (globalThis as Record<string, unknown>).window = prevWin
    }
  })

  it('defers MetalFx mount during Star Atlas expand FLIP and mounts crisp circle once expand settles, and self-heals mid-animation corruption', async () => {
    const { doc, win, FakeElement } = createMinimalDom()
    const g = globalThis as Record<string, unknown>
    const saved = {
      window: g.window,
      document: g.document,
      MutationObserver: g.MutationObserver,
      ResizeObserver: g.ResizeObserver,
      requestAnimationFrame: g.requestAnimationFrame,
      cancelAnimationFrame: g.cancelAnimationFrame,
      IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
    }

    const mutationEntries: Array<{
      target: unknown
      cb: () => void
      disconnected: boolean
    }> = []
    class FakeMutationObserver {
      private cb: () => void
      private records: Array<{ target: unknown; cb: () => void; disconnected: boolean }> = []
      constructor(cb: () => void) {
        this.cb = cb
      }
      observe(target: unknown) {
        const rec = { target, cb: this.cb, disconnected: false }
        this.records.push(rec)
        mutationEntries.push(rec)
      }
      disconnect() {
        for (const rec of this.records) rec.disconnected = true
        this.records = []
      }
    }

    const rafQueue = new Map<number, () => void>()
    let rafSeq = 1
    const flushNextRaf = () => {
      const entries = [...rafQueue.entries()]
      rafQueue.clear()
      for (const [, fn] of entries) fn()
    }

    let simulatedScaleX = 0.28
    let simulatedScaleY = 0.56
    let simulatedBorderRadius = '17px'
    let simulatedCanvasW = 34
    let simulatedCanvasH = 34

    // Enhance FakeElement with layout size, scaled rect, closest, and querySelector
    const enhanceElement = (el: InstanceType<typeof FakeElement>) => {
      const ext = el as InstanceType<typeof FakeElement> & {
        offsetWidth: number
        offsetHeight: number
        width: number
        height: number
        closest: (sel: string) => unknown
        querySelector: (sel: string) => unknown
      }
      ext.offsetWidth = 34
      ext.offsetHeight = 34
      ext.width = 0
      ext.height = 0
      ext.getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        width: 34 * simulatedScaleX,
        height: 34 * simulatedScaleY,
        right: 34 * simulatedScaleX,
        bottom: 34 * simulatedScaleY,
      })
      ext.closest = function (sel: string) {
        const selectors = sel.split(',').map((s) => s.trim())
        let cur: unknown = this
        while (cur && typeof cur === 'object') {
          const node = cur as InstanceType<typeof FakeElement>
          for (const s of selectors) {
            if (
              s === '[data-apsis-atlas-transition="expand"]' &&
              node.getAttribute?.('data-apsis-atlas-transition') === 'expand'
            ) {
              return cur
            }
            if (
              s === '[data-apsis-atlas-transition]' &&
              node.getAttribute?.('data-apsis-atlas-transition') !== null
            ) {
              return cur
            }
            if (
              s === '[data-apsis-root-shell]' &&
              node.getAttribute?.('data-apsis-root-shell') !== null
            ) {
              return cur
            }
          }
          cur = node.parentNode
        }
        return null
      }
      ext.querySelector = function (sel: string): unknown {
        const matches = (node: InstanceType<typeof FakeElement>): boolean => {
          const cls = (node.getAttribute('class') ?? node.className ?? '').split(/\s+/)
          if (sel === '[data-apsis-metal-primary="true"]') {
            return node.getAttribute('data-apsis-metal-primary') === 'true'
          }
          if (sel === '.metal-fx-root') return cls.includes('metal-fx-root')
          if (sel === 'canvas.metal-fx-canvas') {
            return node.tagName === 'CANVAS' && cls.includes('metal-fx-canvas')
          }
          return false
        }
        const walk = (node: { childNodes?: unknown[] }): unknown => {
          for (const child of node.childNodes ?? []) {
            if (child instanceof FakeElement) {
              if (matches(child)) return child
              const nested = walk(child)
              if (nested) return nested
            }
          }
          return null
        }
        return walk(this)
      }
      return ext
    }

    const origCreate = doc.createElement.bind(doc)
    doc.createElement = (tag: string) => enhanceElement(origCreate(tag))
    const origQueryDoc = doc.querySelector.bind(doc)
    doc.querySelector = ((sel: string) => {
      if (sel === '[data-apsis-atlas-transition="expand"]') {
        const walk = (node: { childNodes?: unknown[] }): InstanceType<typeof FakeElement> | null => {
          for (const child of node.childNodes ?? []) {
            if (child instanceof FakeElement) {
              if (child.getAttribute('data-apsis-atlas-transition') === 'expand') return child
              const nested = walk(child)
              if (nested) return nested
            }
          }
          return null
        }
        return walk(doc.body)
      }
      return origQueryDoc()
    }) as typeof doc.querySelector

    ;(win as Record<string, unknown>).devicePixelRatio = 1
    g.window = win
    g.document = doc
    g.MutationObserver = FakeMutationObserver
    g.ResizeObserver = class {
      observe() {}
      disconnect() {}
    }
    g.requestAnimationFrame = (fn: () => void) => {
      const id = ++rafSeq
      rafQueue.set(id, fn)
      return id
    }
    g.cancelAnimationFrame = (id: number) => {
      rafQueue.delete(id)
    }
    g.IS_REACT_ACT_ENVIRONMENT = true

    const mountedShellRects: Array<{ width: number; height: number }> = []
    let metalRootElRef: (InstanceType<typeof FakeElement> & { style: Record<string, string> }) | null =
      null
    let metalCanvasElRef: (InstanceType<typeof FakeElement> & { width: number; height: number }) | null =
      null

    vi.resetModules()
    vi.doMock('metal-fx', () => ({
      isMetalFxSupported: () => true,
      MetalFx: function MockGeometryMetalFx(props: {
        readonly disableGlow?: boolean
        readonly children?: ReactNode
        readonly [key: string]: unknown
      }) {
        useLayoutEffect(() => {
          if (props.disableGlow) return
          const w = Math.round(34 * simulatedScaleX)
          const h = Math.round(34 * simulatedScaleY)
          mountedShellRects.push({ width: w, height: h })
          if (metalRootElRef) {
            metalRootElRef.style.borderRadius = simulatedBorderRadius
            metalRootElRef.style.visibility = 'hidden'
          }
          if (metalCanvasElRef) {
            metalCanvasElRef.width = simulatedCanvasW
            metalCanvasElRef.height = simulatedCanvasH
          }
        }, [props.disableGlow])
        return createElement(
          'div',
          {
            className: 'metal-fx-root',
            'data-apsis-metal-primary': props['data-apsis-metal-primary'],
            ref: (el: unknown) => {
              if (!props.disableGlow) {
                metalRootElRef = el as typeof metalRootElRef
              }
            },
          },
          createElement('canvas', {
            className: 'metal-fx-canvas',
            ref: (el: unknown) => {
              if (!props.disableGlow) {
                metalCanvasElRef = el as typeof metalCanvasElRef
              }
            },
          }),
          props.children,
        )
      },
    }))

    const shellEl = doc.createElement('div')
    shellEl.setAttribute('data-apsis-root-shell', 'active')
    shellEl.setAttribute('data-apsis-atlas-transition', 'expand')
    const mountEl = doc.createElement('div')
    shellEl.appendChild(mountEl)
    doc.body.appendChild(shellEl)
    const root = createRoot(mountEl as unknown as Element)

    const collectElements = () => {
      const list: Array<InstanceType<typeof FakeElement>> = []
      const walk = (node: { childNodes?: unknown[] }) => {
        if (node instanceof FakeElement) list.push(node)
        for (const child of node.childNodes ?? []) walk(child as { childNodes?: unknown[] })
      }
      walk(mountEl)
      return list
    }

    try {
      const mod = await import('../src/client/fx/ApsisMetalSend.js')

      // 1) Mount while Star Atlas expand FLIP is active & scaled (0.28x, 0.56y):
      //    MetalFx must NOT mount with distorted rect; circular fallback button renders instead.
      act(() => {
        root.render(createElement(mod.ApsisMetalSend, { canSend: false, running: false }))
      })
      expect(mountedShellRects).toHaveLength(0)
      const duringExpandEls = collectElements()
      const slot = duringExpandEls.find((el) => el.getAttribute('data-apsis-metal-send') === 'true')
      expect(slot?.getAttribute('data-apsis-metal-deferred')).toBe('true')
      expect(duringExpandEls.filter((el) => el.tagName === 'BUTTON')).toHaveLength(1)

      // 2) Expand FLIP finishes: attribute clears & geometry returns to 1:1 (34x34)
      simulatedScaleX = 1
      simulatedScaleY = 1
      simulatedBorderRadius = '17px'
      simulatedCanvasW = 34
      simulatedCanvasH = 34
      shellEl.removeAttribute('data-apsis-atlas-transition')
      act(() => {
        for (const entry of [...mutationEntries]) {
          if (!entry.disconnected && entry.target === shellEl) entry.cb()
        }
      })

      expect(mountedShellRects).toEqual([{ width: 34, height: 34 }])
      const afterExpandEls = collectElements()
      expect(slot?.getAttribute('data-apsis-metal-deferred')).toBeNull()
      // Underlay bridges the gap while MetalFx waits for first WebGL copy, still exposing exactly 1 <button>
      expect(afterExpandEls.some((el) => el.getAttribute('data-apsis-metal-underlay') === 'true')).toBe(
        true,
      )
      expect(afterExpandEls.filter((el) => el.tagName === 'BUTTON')).toHaveLength(1)

      // 3) Simulate mid-animation ResizeObserver corruption on an already-mounted MetalFx:
      //    borderRadius shrunk to 4px and backing canvas squished to 8x18, then expand finishes.
      shellEl.setAttribute('data-apsis-atlas-transition', 'expand')
      if (metalRootElRef) metalRootElRef.style.borderRadius = '4px'
      if (metalCanvasElRef) {
        metalCanvasElRef.width = 8
        metalCanvasElRef.height = 18
      }
      simulatedBorderRadius = '17px'
      simulatedCanvasW = 34
      simulatedCanvasH = 34
      shellEl.removeAttribute('data-apsis-atlas-transition')

      act(() => {
        for (const entry of [...mutationEntries]) {
          if (!entry.disconnected && entry.target === shellEl) entry.cb()
        }
        flushNextRaf()
        flushNextRaf()
      })

      // Self-healed with a fresh 34x34 MetalFx mount
      expect(mountedShellRects).toEqual([
        { width: 34, height: 34 },
        { width: 34, height: 34 },
      ])
      expect(metalRootElRef?.style.borderRadius).toBe('17px')
      expect(metalCanvasElRef?.width).toBe(34)
      expect(metalCanvasElRef?.height).toBe(34)

      act(() => {
        root.unmount()
      })
    } finally {
      vi.doUnmock('metal-fx')
      vi.resetModules()
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete g[k]
        else g[k] = v
      }
    }
  })

  it('detects and self-heals a paused metal-fx canvas wiped transparent by a ResizeObserver width/height reset', async () => {
    const { doc, win, FakeElement } = createMinimalDom()
    const g = globalThis as Record<string, unknown>
    const saved = {
      window: g.window,
      document: g.document,
      MutationObserver: g.MutationObserver,
      ResizeObserver: g.ResizeObserver,
      IntersectionObserver: g.IntersectionObserver,
      requestAnimationFrame: g.requestAnimationFrame,
      cancelAnimationFrame: g.cancelAnimationFrame,
      IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
    }

    const mutationEntries: Array<{ cb: () => void; target: unknown; disconnected: boolean }> = []
    class FakeMutationObserver {
      private cb: () => void
      private entries: Array<{ cb: () => void; target: unknown; disconnected: boolean }> = []
      constructor(cb: () => void) {
        this.cb = cb
      }
      observe(target: unknown) {
        const entry = { cb: this.cb, target, disconnected: false }
        this.entries.push(entry)
        mutationEntries.push(entry)
      }
      disconnect() {
        for (const e of this.entries) e.disconnected = true
      }
    }

    let rafSeq = 0
    const rafQueue = new Map<number, () => void>()
    const flushNextRaf = () => {
      const pending = [...rafQueue.entries()]
      rafQueue.clear()
      for (const [, fn] of pending) fn()
    }

    let canvasOpaque = true
    let redrawShouldPaint = true

    const enhanceElement = (el: InstanceType<typeof FakeElement>) => {
      const ext = el as InstanceType<typeof FakeElement> & {
        offsetWidth: number
        offsetHeight: number
        width: number
        height: number
        closest: (sel: string) => unknown
        querySelector: (sel: string) => unknown
        getContext: (kind: string) => unknown
      }
      Object.defineProperty(ext, 'offsetWidth', { get: () => 34, configurable: true })
      Object.defineProperty(ext, 'offsetHeight', { get: () => 34, configurable: true })
      ext.width = 51
      ext.height = 51
      ext.getBoundingClientRect = () => ({ left: 0, top: 0, width: 34, height: 34, right: 34, bottom: 34 })
      ext.closest = () => null
      ext.getContext = (kind: string) => {
        if (kind !== '2d') return null
        return {
          getImageData: () => ({
            data: canvasOpaque
              ? new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255])
              : new Uint8ClampedArray([0, 0, 0, 0, 0, 0, 0, 0]),
          }),
        }
      }
      ext.querySelector = function (sel: string): unknown {
        const matches = (node: InstanceType<typeof FakeElement>): boolean => {
          const cls = (node.getAttribute('class') ?? node.className ?? '').split(/\s+/)
          if (sel === '[data-apsis-metal-primary="true"]') {
            return node.getAttribute('data-apsis-metal-primary') === 'true'
          }
          if (sel === '.metal-fx-root') return cls.includes('metal-fx-root')
          if (sel === 'canvas.metal-fx-canvas') {
            return node.tagName === 'CANVAS' && cls.includes('metal-fx-canvas')
          }
          return false
        }
        const walk = (node: { childNodes?: unknown[] }): unknown => {
          for (const child of node.childNodes ?? []) {
            if (child instanceof FakeElement) {
              if (matches(child)) return child
              const nested = walk(child)
              if (nested) return nested
            }
          }
          return null
        }
        return walk(this)
      }
      return ext
    }

    const origCreate = doc.createElement.bind(doc)
    doc.createElement = (tag: string) => enhanceElement(origCreate(tag))
    ;(win as Record<string, unknown>).devicePixelRatio = 1.5
    g.window = win
    g.document = doc
    g.MutationObserver = FakeMutationObserver
    g.ResizeObserver = class {
      observe() {}
      disconnect() {}
    }
    g.IntersectionObserver = class {
      observe() {}
      disconnect() {}
    }
    g.requestAnimationFrame = (fn: () => void) => {
      const id = ++rafSeq
      rafQueue.set(id, fn)
      return id
    }
    g.cancelAnimationFrame = (id: number) => {
      rafQueue.delete(id)
    }
    g.IS_REACT_ACT_ENVIRONMENT = true

    let metalMountCount = 0
    let metalRootElRef: (InstanceType<typeof FakeElement> & { style: Record<string, string> }) | null = null
    let metalCanvasElRef: (InstanceType<typeof FakeElement> & { width: number; height: number }) | null = null
    const redrawMock = vi.fn((canvas: HTMLCanvasElement) => {
      if (canvas && redrawShouldPaint) {
        canvasOpaque = true
      }
    })

    vi.resetModules()
    vi.doMock('metal-fx', () => ({
      isMetalFxSupported: () => true,
      redrawInstance: redrawMock,
      MetalFx: function MockBlankCheckMetalFx(props: {
        readonly disableGlow?: boolean
        readonly children?: ReactNode
        readonly [key: string]: unknown
      }) {
        useLayoutEffect(() => {
          if (props['data-apsis-metal-primary'] !== 'true') return
          metalMountCount += 1
          if (metalRootElRef) {
            metalRootElRef.style.borderRadius = '17px'
            metalRootElRef.style.visibility = 'visible'
          }
          if (metalCanvasElRef) {
            metalCanvasElRef.width = 51
            metalCanvasElRef.height = 51
          }
        }, [props['data-apsis-metal-primary']])
        return createElement(
          'div',
          {
            className: 'metal-fx-root',
            'data-apsis-metal-primary': props['data-apsis-metal-primary'],
            ref: (el: unknown) => {
              if (props['data-apsis-metal-primary'] === 'true') {
                metalRootElRef = el as typeof metalRootElRef
              }
            },
          },
          createElement('canvas', {
            className: 'metal-fx-canvas',
            ref: (el: unknown) => {
              if (props['data-apsis-metal-primary'] === 'true') {
                metalCanvasElRef = el as typeof metalCanvasElRef
              }
            },
          }),
          props.children,
        )
      },
    }))

    const mountEl = doc.createElement('div')
    doc.body.appendChild(mountEl)
    const root = createRoot(mountEl as unknown as Element)

    try {
      const mod = await import('../src/client/fx/ApsisMetalSend.js')

      act(() => {
        root.render(createElement(mod.ApsisMetalSend, { canSend: false, running: false }))
      })
      expect(metalMountCount).toBe(1)
      expect(metalCanvasElRef).not.toBeNull()

      const findMetalSendSlot = (node: { childNodes?: unknown[] }): HTMLElement | null => {
        for (const child of node.childNodes ?? []) {
          if (child instanceof FakeElement) {
            if (child.getAttribute('data-apsis-metal-send') === 'true') {
              return child as unknown as HTMLElement
            }
            const nested = findMetalSendSlot(child)
            if (nested) return nested
          }
        }
        return null
      }
      const slotEl = findMetalSendSlot(mountEl)
      expect(slotEl).not.toBeNull()
      expect(mod.isMetalFxCanvasBlank(slotEl)).toBe(false)

      // 1) Simulate metal-fx ResizeObserver resetting canvas.width/height while paused -> wipes pixels transparent
      canvasOpaque = false
      expect(mod.isMetalFxCanvasBlank(slotEl)).toBe(true)

      act(() => {
        for (const entry of [...mutationEntries]) {
          if (!entry.disconnected && entry.target === metalCanvasElRef) entry.cb()
        }
        flushNextRaf()
        flushNextRaf()
      })

      // Immediate zero-flicker recovery via redrawInstance without remounting
      expect(redrawMock).toHaveBeenCalledTimes(1)
      expect(redrawMock).toHaveBeenCalledWith(metalCanvasElRef)
      expect(mod.isMetalFxCanvasBlank(slotEl)).toBe(false)
      expect(metalMountCount).toBe(1)

      // 2) If redrawInstance cannot repaint (e.g. missing frozen frame), falls back to clean remount
      redrawShouldPaint = false
      canvasOpaque = false
      act(() => {
        for (const entry of [...mutationEntries]) {
          if (!entry.disconnected && entry.target === metalCanvasElRef) entry.cb()
        }
        flushNextRaf()
        flushNextRaf()
      })

      expect(redrawMock).toHaveBeenCalledTimes(2)
      expect(metalMountCount).toBe(2)

      act(() => {
        root.unmount()
      })
    } finally {
      vi.doUnmock('metal-fx')
      vi.resetModules()
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete g[k]
        else g[k] = v
      }
    }
  })
})
