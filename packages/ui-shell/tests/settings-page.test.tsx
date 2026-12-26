import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildProcessSummary } from '../src/client/chat/process-model.js'
import { createApsisTurnErrorNodeSlot } from '../src/client/chat/ApsisTurnStatusNodes.js'
import { FeedbackProvider } from '../src/client/feedback/FeedbackProvider.js'
import { createFeedbackBridge } from '../src/client/feedback/entries.js'
import { feedbackRedactionHints, type AssistantDraft } from '@apsis-ai/core-infra/feedback-shared'
import { APSIS_SHELL_EN, APSIS_SHELL_ZH, createShellTranslator, type ApsisShellLocaleKey } from '../src/client/i18n.js'
import {
  APSIS_THEME_CATALOG,
  createAppearanceStore,
  createLiveSettingsAdapter,
  DEFAULT_SAVED_NOTICE_DURATION_MS,
  SETTINGS_SECTION_IDS,
  SettingsButton,
  SettingsCheckbox,
  SettingsEmptyState,
  SettingsKbd,
  SettingsSelect,
  SettingsSlider,
  type ApsisSettingsAdapter,
  type MockSettingsScenario,
} from '../src/client/settings/index.js'
import { createMockSettingsAdapter } from '../src/client/settings/mock-adapters.js'
import {
  computeClampedHelpTipCoords,
  FieldHelpTip,
} from '../src/client/shared/FieldHelpTip.js'
import { ApsisSettingsPage } from '../src/client/settings/components/ApsisSettingsPage.js'
import { UpdateRailButton } from '../src/client/updates/UpdateRailButton.js'
import type { DesktopUpdateBridge, DesktopUpdateStatus } from '../src/desktop-updates.js'
import {
  AppearanceSection,
  computeComboboxMenuCoords,
} from '../src/client/settings/components/AppearanceSection.js'
import { createWeatherClient } from '../src/client/settings/weather-client.js'
import { createRealWeatherController } from '../src/weather-route.js'
import {
  BrowserSection,
  formatBrowserErrorMessage,
} from '../src/client/settings/components/BrowserSection.js'
import { BudgetLedgerSection } from '../src/client/settings/components/BudgetLedgerSection.js'
import { GeneralSection } from '../src/client/settings/components/GeneralSection.js'
import {
  formatEventToElectronAccelerator,
  HotkeysDesktopSection,
  isSupportedDshShortcutCode,
} from '../src/client/settings/components/HotkeysDesktopSection.js'
import { MemoryDefaultsSection } from '../src/client/settings/components/MemoryDefaultsSection.js'
import {
  formatCatalogGroupLabel,
  formatCompactMaskedKey,
  formatProviderDisplayName,
  hasCustomRelayOrigin,
  isConfiguredOrCustomProvider,
  isDormantOfficialDeepSeekClone,
  isDuplicateOfficialDeepSeek,
  isShadowedByActiveOfficialProvider,
  isSharingOfficialDeepSeekCredential,
  ModelsSection,
  resolveEffectiveProviderKeyRef,
} from '../src/client/settings/components/ModelsSection.js'
import { groupPickerCandidates } from '../src/client/settings/components/ModelCatalogPickerModal.js'
import {
  classifyPluginOrigin,
  RuntimeModulesInventory,
} from '../src/client/settings/components/PluginsAdvancedSection.js'
import { SystemSection } from '../src/client/settings/components/SystemSection.js'
import { ApsisAutomationPage } from '../src/client/automation/index.js'
import { ApsisWorkshopPageHeader } from '../src/client/navigation/ApsisWorkshopPageHeader.js'
import {
  formatWebRouteReason,
  WebSearchSection,
} from '../src/client/settings/components/WebSearchSection.js'

const tZh = createShellTranslator('zh')
const tEn = createShellTranslator('en')

// ---------------------------------------------------------------------------
// Pure-Node interactive DOM harness (no jsdom dependency, supports React 19)
// ---------------------------------------------------------------------------

interface FakeEventInit {
  readonly bubbles?: boolean
  readonly cancelable?: boolean
  readonly key?: string
  readonly code?: string
  readonly ctrlKey?: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
  readonly metaKey?: boolean
  readonly isComposing?: boolean
  readonly target?: unknown
  readonly relatedTarget?: unknown
}

interface FakeEvent {
  readonly type: string
  readonly bubbles: boolean
  readonly cancelable: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  immediatePropagationStopped: boolean
  target: unknown
  currentTarget: unknown
  relatedTarget: unknown
  key: string
  code: string
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
  isComposing: boolean
  preventDefault(): void
  stopPropagation(): void
  stopImmediatePropagation(): void
}

function createFakeEvent(type: string, init?: FakeEventInit): FakeEvent {
  const evt: FakeEvent = {
    type,
    bubbles: init?.bubbles ?? false,
    cancelable: init?.cancelable ?? false,
    defaultPrevented: false,
    propagationStopped: false,
    immediatePropagationStopped: false,
    target: init?.target ?? null,
    currentTarget: null,
    relatedTarget: init?.relatedTarget ?? null,
    key: init?.key ?? '',
    code: init?.code ?? '',
    ctrlKey: Boolean(init?.ctrlKey),
    altKey: Boolean(init?.altKey),
    shiftKey: Boolean(init?.shiftKey),
    metaKey: Boolean(init?.metaKey),
    isComposing: Boolean(init?.isComposing),
    preventDefault() {
      if (evt.cancelable) evt.defaultPrevented = true
    },
    stopPropagation() {
      evt.propagationStopped = true
    },
    stopImmediatePropagation() {
      evt.propagationStopped = true
      evt.immediatePropagationStopped = true
    },
  }
  return evt
}

function createInteractiveDom() {
  function matchSingleSelector(el: FakeElement, sel: string): boolean {
    const s = sel.trim()
    if (!s) return false
    let rest = s
    const tagMatch = /^([a-z0-9-]+)/i.exec(rest)
    if (tagMatch) {
      if (el.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false
      rest = rest.slice(tagMatch[0].length)
    }
    while (rest.length > 0) {
      if (rest.startsWith('[')) {
        const closeIdx = rest.indexOf(']')
        if (closeIdx === -1) return false
        const body = rest.slice(1, closeIdx)
        const prefixIdx = body.indexOf('^=')
        const eqIdx = body.indexOf('=')
        if (eqIdx === -1) {
          if (!el.hasAttribute(body.trim())) return false
        } else if (prefixIdx !== -1 && prefixIdx + 1 === eqIdx) {
          const name = body.slice(0, prefixIdx).trim()
          let expected = body.slice(eqIdx + 1).trim()
          if (
            (expected.startsWith('"') && expected.endsWith('"')) ||
            (expected.startsWith("'") && expected.endsWith("'"))
          ) {
            expected = expected.slice(1, -1)
          }
          const actual = el.getAttribute(name)
          if (!actual || !actual.startsWith(expected)) return false
        } else {
          const name = body.slice(0, eqIdx).trim()
          let expected = body.slice(eqIdx + 1).trim()
          if (
            (expected.startsWith('"') && expected.endsWith('"')) ||
            (expected.startsWith("'") && expected.endsWith("'"))
          ) {
            expected = expected.slice(1, -1)
          }
          if (el.getAttribute(name) !== expected) return false
        }
        rest = rest.slice(closeIdx + 1)
        continue
      }
      if (rest.startsWith('.')) {
        const clsMatch = /^\.([a-zA-Z0-9_-]+)/.exec(rest)
        if (!clsMatch) return false
        if (!el.className.split(/\s+/).includes(clsMatch[1]!)) return false
        rest = rest.slice(clsMatch[0].length)
        continue
      }
      return false
    }
    return true
  }

  function matchesSelector(el: FakeElement, selector: string): boolean {
    return selector.split(',').some(part => {
      const tokens = part.trim().split(/\s+/).filter(Boolean)
      if (tokens.length === 1) return matchSingleSelector(el, tokens[0]!)
      if (!matchSingleSelector(el, tokens[tokens.length - 1]!)) return false
      let cur = el.parentElement
      let idx = tokens.length - 2
      while (cur && idx >= 0) {
        if (matchSingleSelector(cur, tokens[idx]!)) idx -= 1
        cur = cur.parentElement
      }
      return idx < 0
    })
  }

  class FakeNode {
    readonly nodeType: number
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    ownerDocument: FakeDocument | null
    private listeners = new Map<string, Set<(e: FakeEvent) => void>>()

    constructor(nodeType: number, ownerDocument: FakeDocument | null) {
      this.nodeType = nodeType
      this.ownerDocument = ownerDocument
    }

    get parentElement(): FakeElement | null {
      return this.parentNode instanceof FakeElement ? this.parentNode : null
    }
    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null
    }
    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null
      const idx = this.parentNode.childNodes.indexOf(this)
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null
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
      if (!ref) {
        this.childNodes.push(child)
        return child
      }
      const idx = this.childNodes.indexOf(ref)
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
    addEventListener(type: string, fn: (e: FakeEvent) => void): void {
      let set = this.listeners.get(type)
      if (!set) {
        set = new Set()
        this.listeners.set(type, set)
      }
      set.add(fn)
    }
    removeEventListener(type: string, fn: (e: FakeEvent) => void): void {
      this.listeners.get(type)?.delete(fn)
    }
    dispatchEvent(event: FakeEvent): boolean {
      if (event.target === null) event.target = this
      let cur: FakeNode | null = this
      while (cur) {
        event.currentTarget = cur
        const set = cur.listeners.get(event.type)
        if (set) {
          for (const fn of [...set]) fn(event)
        }
        if (!event.bubbles || event.propagationStopped) break
        cur = cur.parentNode
      }
      return !event.defaultPrevented
    }
  }

  class FakeText extends FakeNode {
    nodeValue: string
    constructor(text: string, ownerDocument: FakeDocument) {
      super(3, ownerDocument)
      this.nodeValue = text
    }
    get data(): string {
      return this.nodeValue
    }
    set data(v: string) {
      this.nodeValue = String(v)
    }
    get textContent(): string {
      return this.nodeValue
    }
    set textContent(v: string) {
      this.nodeValue = String(v)
    }
  }

  class FakeElement extends FakeNode {
    readonly tagName: string
    readonly nodeName: string
    readonly namespaceURI: string
    readonly attributes = new Map<string, string>()
    readonly style: Record<string, unknown> & {
      setProperty(k: string, v: string): void
      removeProperty(k: string): void
      getPropertyValue(k: string): string
    }
    private _value = ''
    private _checked = false
    private readonly ieListeners = new Map<string, Set<(e: FakeEvent & { propertyName?: string }) => void>>()
    selected = false
    scrollTop = 0
    files: unknown[] | null = null
    oninput: unknown = null
    onchange: unknown = null

    constructor(tagName: string, ownerDocument: FakeDocument, ns = 'http://www.w3.org/1999/xhtml') {
      super(1, ownerDocument)
      this.tagName = tagName.toUpperCase()
      this.nodeName = this.tagName
      this.namespaceURI = ns
      const styleMap = new Map<string, string>()
      this.style = new Proxy(
        {
          setProperty(k: string, v: string) {
            styleMap.set(k, v)
          },
          removeProperty(k: string) {
            styleMap.delete(k)
          },
          getPropertyValue(k: string) {
            return styleMap.get(k) ?? ''
          },
        } as Record<string, unknown> & {
          setProperty(k: string, v: string): void
          removeProperty(k: string): void
          getPropertyValue(k: string): string
        },
        {
          set(target, prop, val) {
            if (typeof prop === 'string') {
              styleMap.set(prop, String(val))
              target[prop] = val
            }
            return true
          },
        },
      )
    }

    get id(): string {
      return this.attributes.get('id') ?? ''
    }
    set id(v: string) {
      this.attributes.set('id', String(v))
    }
    get className(): string {
      return this.attributes.get('class') ?? ''
    }
    set className(v: string) {
      this.attributes.set('class', String(v))
    }
    get value(): string {
      return this._value
    }
    set value(v: string) {
      this._value = String(v)
      this.attributes.set('value', this._value)
    }
    get defaultValue(): string {
      return this._value
    }
    set defaultValue(v: string) {
      this._value = String(v)
    }
    get checked(): boolean {
      return this._checked
    }
    set checked(v: boolean) {
      this._checked = Boolean(v)
    }
    get options(): FakeElement[] {
      return this.querySelectorAll('option')
    }
    get selectedIndex(): number {
      return this.options.findIndex(opt => opt.value === this._value)
    }
    set selectedIndex(idx: number) {
      const opt = this.options[idx]
      if (opt) this.value = opt.value
    }
    get disabled(): boolean {
      return this.attributes.has('disabled')
    }
    set disabled(v: boolean) {
      if (v) this.attributes.set('disabled', '')
      else this.attributes.delete('disabled')
    }
    get type(): string {
      const explicit = this.attributes.get('type')
      if (explicit) return explicit
      if (this.tagName === 'INPUT') return 'text'
      return ''
    }
    set type(v: string) {
      this.attributes.set('type', String(v))
    }
    getAttributeNames(): string[] {
      return [...this.attributes.keys()]
    }
    get textContent(): string {
      return this.childNodes
        .map(n => (n instanceof FakeText ? n.nodeValue : n instanceof FakeElement ? n.textContent : ''))
        .join('')
    }
    set textContent(v: string) {
      this.childNodes = []
      if (v) this.appendChild(new FakeText(String(v), this.ownerDocument!))
    }
    setAttribute(name: string, value: string): void {
      this.attributes.set(name, String(value))
      if (name === 'value') this._value = String(value)
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name)
    }
    removeAttribute(name: string): void {
      this.attributes.delete(name)
    }
    closest(selector: string): FakeElement | null {
      let cur: FakeElement | null = this
      while (cur) {
        if (matchesSelector(cur, selector)) return cur
        cur = cur.parentElement
      }
      return null
    }
    querySelectorAll(selector: string): FakeElement[] {
      const result: FakeElement[] = []
      const walk = (node: FakeNode) => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (matchesSelector(child, selector)) result.push(child)
            walk(child)
          }
        }
      }
      walk(this)
      return result
    }
    querySelector(selector: string): FakeElement | null {
      return this.querySelectorAll(selector)[0] ?? null
    }
    focus(): void {
      if (this.ownerDocument) this.ownerDocument.activeElement = this
      this.dispatchEvent(createFakeEvent('focusin', { bubbles: true }))
      this.dispatchEvent(createFakeEvent('focus', { bubbles: false }))
    }
    blur(): void {
      if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = null
      this.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      this.dispatchEvent(createFakeEvent('blur', { bubbles: false }))
    }
    get children(): FakeElement[] {
      return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement)
    }
    attachEvent(name: string, fn: (e: FakeEvent & { propertyName?: string }) => void): void {
      let set = this.ieListeners.get(name)
      if (!set) {
        set = new Set()
        this.ieListeners.set(name, set)
      }
      set.add(fn)
    }
    detachEvent(name: string, fn: (e: FakeEvent & { propertyName?: string }) => void): void {
      this.ieListeners.get(name)?.delete(fn)
    }
    emitPropertyChange(propertyName: string): void {
      const set = this.ieListeners.get('onpropertychange')
      if (!set) return
      const evt = Object.assign(createFakeEvent('propertychange', { bubbles: true }), {
        propertyName,
        target: this,
      })
      for (const fn of [...set]) fn(evt)
    }
    click(): void {
      if (this.disabled) return
      if (this.tagName === 'INPUT' && this.type === 'checkbox') {
        const prev = this._checked
        const tracker = (this as unknown as { _valueTracker?: { setValue(v: string): void } })
          ._valueTracker
        this._checked = !prev
        if (tracker) tracker.setValue(String(prev))
      }
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }
    getBoundingClientRect() {
      return { left: 100, top: 80, width: 200, height: 32, right: 300, bottom: 112 }
    }
  }

  class FakeDocument extends FakeNode {
    readonly documentElement: FakeElement
    readonly head: FakeElement
    readonly body: FakeElement
    activeElement: FakeElement | null = null
    hidden = false
    readonly windowCaptureListeners = new Map<string, Set<(e: FakeEvent) => void>>()
    readonly windowListeners = new Map<string, Set<(e: FakeEvent) => void>>()
    readonly defaultView: Record<string, unknown>

    constructor() {
      super(9, null)
      this.ownerDocument = this
      this.documentElement = new FakeElement('html', this)
      this.head = new FakeElement('head', this)
      this.body = new FakeElement('body', this)
      this.documentElement.appendChild(this.head)
      this.documentElement.appendChild(this.body)
      this.appendChild(this.documentElement)

      const winCaptureListeners = this.windowCaptureListeners
      const winListeners = this.windowListeners
      const isCaptureOption = (options?: boolean | { readonly capture?: boolean }): boolean =>
        typeof options === 'boolean' ? options : Boolean(options?.capture)
      this.defaultView = {
        document: this,
        innerWidth: 1360,
        innerHeight: 860,
        Node: FakeNode,
        Element: FakeElement,
        HTMLElement: FakeElement,
        SVGElement: FakeElement,
        HTMLInputElement: FakeElement,
        HTMLSelectElement: FakeElement,
        HTMLIFrameElement: class HTMLIFrameElement {},
        addEventListener(
          type: string,
          fn: (e: FakeEvent) => void,
          options?: boolean | { readonly capture?: boolean },
        ) {
          const map = isCaptureOption(options) ? winCaptureListeners : winListeners
          let set = map.get(type)
          if (!set) {
            set = new Set()
            map.set(type, set)
          }
          set.add(fn)
        },
        removeEventListener(
          type: string,
          fn: (e: FakeEvent) => void,
          options?: boolean | { readonly capture?: boolean },
        ) {
          const map = isCaptureOption(options) ? winCaptureListeners : winListeners
          map.get(type)?.delete(fn)
        },
        dispatchEvent(evt: FakeEvent) {
          const captureSet = winCaptureListeners.get(evt.type)
          if (captureSet) {
            for (const fn of [...captureSet]) {
              fn(evt)
              if (evt.immediatePropagationStopped) break
            }
          }
          if (!evt.propagationStopped) {
            const bubbleSet = winListeners.get(evt.type)
            if (bubbleSet) {
              for (const fn of [...bubbleSet]) {
                fn(evt)
                if (evt.immediatePropagationStopped) break
              }
            }
          }
          return !evt.defaultPrevented
        },
        matchMedia: () => ({
          matches: false,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }),
        getSelection: () => ({
          anchorNode: null,
          anchorOffset: 0,
          focusNode: null,
          focusOffset: 0,
          rangeCount: 0,
        }),
      }
    }

    createElement(tag: string): FakeElement {
      return new FakeElement(tag, this)
    }
    createElementNS(ns: string, tag: string): FakeElement {
      return new FakeElement(tag, this, ns)
    }
    createTextNode(text: string): FakeText {
      return new FakeText(text, this)
    }
    querySelector(selector: string): FakeElement | null {
      return this.documentElement.querySelector(selector)
    }
    querySelectorAll(selector: string): FakeElement[] {
      return this.documentElement.querySelectorAll(selector)
    }
  }

  const doc = new FakeDocument()
  const win = doc.defaultView

  const valueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!

  function changeInputValue(el: FakeElement, nextValue: string): void {
    el.focus()
    const tracker = (el as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker
    const prev = el.value
    valueSetter.call(el, nextValue)
    if (tracker) tracker.setValue(prev)
    el.emitPropertyChange('value')
    el.dispatchEvent(createFakeEvent('input', { bubbles: true, cancelable: true }))
    el.dispatchEvent(createFakeEvent('change', { bubbles: true, cancelable: true }))
  }

  function changeSelectValue(el: FakeElement, nextValue: string): void {
    const tracker = (el as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker
    const prev = el.value
    valueSetter.call(el, nextValue)
    for (const opt of el.options) {
      opt.selected = opt.value === nextValue
    }
    if (tracker) tracker.setValue(prev)
    el.dispatchEvent(createFakeEvent('change', { bubbles: true, cancelable: true }))
  }

  return {
    doc,
    win,
    FakeElement,
    changeInputValue,
    changeSelectValue,
    dispatchWindowKeyDown(init: FakeEventInit) {
      const evt = createFakeEvent('keydown', { bubbles: true, cancelable: true, ...init })
      ;(win.dispatchEvent as (e: FakeEvent) => boolean)(evt)
      return evt
    },
  }
}

async function withMountedDom<T>(
  run: (env: ReturnType<typeof createInteractiveDom> & {
    readonly container: ReturnType<typeof createInteractiveDom>['doc']['body']
    readonly root: Root
  }) => Promise<T> | T,
): Promise<T> {
  const env = createInteractiveDom()
  const g = globalThis as Record<string, unknown>
  const prevWindow = g.window
  const prevDocument = g.document
  const prevAct = g.IS_REACT_ACT_ENVIRONMENT
  const prevHTMLElement = g.HTMLElement
  const prevElement = g.Element
  const prevHTMLInputElement = g.HTMLInputElement
  const prevHTMLSelectElement = g.HTMLSelectElement

  g.window = env.win
  g.document = env.doc
  g.IS_REACT_ACT_ENVIRONMENT = true
  g.HTMLElement = env.FakeElement
  g.Element = env.FakeElement
  g.HTMLInputElement = env.FakeElement
  g.HTMLSelectElement = env.FakeElement

  const container = env.doc.createElement('div')
  env.doc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)

  try {
    return await run({ ...env, container, root })
  } finally {
    act(() => {
      root.unmount()
    })
    g.window = prevWindow
    g.document = prevDocument
    g.IS_REACT_ACT_ENVIRONMENT = prevAct
    g.HTMLElement = prevHTMLElement
    g.Element = prevElement
    g.HTMLInputElement = prevHTMLInputElement
    g.HTMLSelectElement = prevHTMLSelectElement
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

const activeAdapters: ApsisSettingsAdapter[] = []
function makeAdapter(scenario: MockSettingsScenario = 'default'): ApsisSettingsAdapter {
  const adapter = createMockSettingsAdapter(scenario)
  activeAdapters.push(adapter)
  return adapter
}

afterEach(() => {
  while (activeAdapters.length > 0) {
    activeAdapters.pop()?.dispose()
  }
})

// ---------------------------------------------------------------------------
// 0. Root ApsisSettingsPage — All 10 Sections & All 6 Mock Scenarios
// ---------------------------------------------------------------------------

describe('ApsisSettingsPage — 10-section navigation & 6 scenarios', () => {
  it('renders all 10 sections cleanly across all 6 mock scenarios without throwing', async () => {
    const scenarios: readonly MockSettingsScenario[] = [
      'default',
      'loading',
      'error',
      'desktop',
      'browser',
      'downloading',
    ]

    for (const scenario of scenarios) {
      await withMountedDom(async ({ container, root }) => {
        const adapter = makeAdapter(scenario)
        const onClose = vi.fn()
        const onSectionChange = vi.fn()

        act(() => {
          root.render(
            createElement(ApsisSettingsPage, {
              adapter,
              onClose,
              onSectionChange,
              t: tZh,
            }),
          )
        })

        expect(container.querySelector('[data-apsis-settings-page]')).not.toBeNull()

        for (const sectionId of SETTINGS_SECTION_IDS) {
          const navBtn = container.querySelector(`[data-testid="settings-nav-${sectionId}"]`)
          expect(navBtn).not.toBeNull()
          act(() => {
            navBtn!.click()
          })
          expect(
            container
              .querySelector('[data-apsis-settings-page]')
              ?.getAttribute('data-apsis-settings-active'),
          ).toBe(sectionId)
          expect(
            container.querySelector(`[data-apsis-settings-section="${sectionId}"]`),
          ).not.toBeNull()
        }

        // Back / close button triggers onClose
        act(() => {
          container.querySelector('[data-testid="settings-close-btn"]')!.click()
        })
        expect(onClose).toHaveBeenCalledTimes(1)
      })
    }
  })

  it('exercises Section 2 (Models inline editor, pure discover picker modal & unified auxiliary slot save) and Section 3 (Web Search probe & test) inside ApsisSettingsPage', async () => {
    await withMountedDom(async ({ container, doc, root, changeSelectValue }) => {
      const adapter = makeAdapter('default')

      act(() => {
        root.render(
          createElement(ApsisSettingsPage, {
            adapter,
            defaultSection: 'models',
            t: tEn,
          }),
        )
      })

      // Expand OpenAI inline editor (no Save config button)
      const expandOpenAi = container.querySelector('[data-testid="provider-expand-openai"]')!
      expect(expandOpenAi).not.toBeNull()
      act(() => {
        expandOpenAi.click()
      })
      expect(container.querySelector('[data-testid="provider-editor-openai"]')).not.toBeNull()

      // Discover models opens Portal picker modal WITHOUT auto-writing discovered models
      const discoverBtn = container.querySelector('[data-testid="provider-discover-openai"]')!
      await act(async () => {
        discoverBtn.click()
        await flushMicrotasks()
      })
      const pickerModal = doc.body.querySelector('[data-testid="model-catalog-picker-modal"]')!
      expect(pickerModal).not.toBeNull()
      expect(
        adapter.models.state
          .getSnapshot()
          .providers.find(p => p.provider === 'openai')
          ?.models.some(m => m.id === 'openai-default'),
      ).toBe(false)

      // Clicking `+` inside picker modal adds ONLY that model immediately
      const addDiscoveredBtn = pickerModal.querySelector(
        '[data-testid="picker-toggle-openai-default"]',
      )!
      await act(async () => {
        addDiscoveredBtn.click()
        await flushMicrotasks()
      })
      const openAiRow = adapter.models.state
        .getSnapshot()
        .providers.find(p => p.provider === 'openai')
      expect(openAiRow?.models.some(m => m.id === 'openai-default')).toBe(true)
      expect(openAiRow?.models.some(m => m.id === 'openai-fast')).toBe(false)

      // Close modal
      act(() => {
        pickerModal.querySelector('[data-testid="model-picker-close"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="model-catalog-picker-modal"]')).toBeNull()

      // Unified auxiliary model slot save (auxiliary -> openai::gpt-4.1-mini)
      const auxSelect = container.querySelector('[data-testid="aux-slot-auxiliary"]')!
      await act(async () => {
        changeSelectValue(auxSelect, 'openai::gpt-4.1-mini')
        await flushMicrotasks()
      })
      expect(adapter.models.state.getSnapshot().auxiliarySlots.auxiliary.configured).toEqual({
        provider: 'openai',
        model: 'gpt-4.1-mini',
      })
      expect(adapter.models.state.getSnapshot().auxiliarySlots.judge.configured).toEqual({
        provider: 'openai',
        model: 'gpt-4.1-mini',
      })

      // Navigate to Section 3 (Web Search) and verify compact status bar + Test Search
      act(() => {
        container.querySelector('[data-testid="settings-nav-web"]')!.click()
      })
      expect(container.querySelector('[data-apsis-settings-section="web"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="web-status-summary"]')?.textContent).toContain(
        'Gemini',
      )

      await act(async () => {
        container.querySelector('[data-testid="web-test-search-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="web-test-result"]')?.textContent).toContain(
        'Gemini',
      )
    })
  })
})

// ---------------------------------------------------------------------------
// 1. Section 1 — Appearance: 10 Themes, Reference City UX & Local Fonts
// ---------------------------------------------------------------------------

describe('Settings Section 1 — AppearanceSection', () => {
  it('mounts data-apsis-theme on all 10 theme swatches, renders Live Weather directly without home window duplicates, and loads local fonts', async () => {
    await withMountedDom(async ({ container, doc, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      const onSaved = vi.fn()

      act(() => {
        root.render(createElement(AppearanceSection, { adapter, t: tZh, onSaved }))
      })

      // 1. All 10 theme swatches mount data-apsis-theme={theme.id}
      const swatches = container.querySelectorAll('[data-apsis-theme]')
      expect(swatches).toHaveLength(10)
      const ids = swatches.map(el => el.getAttribute('data-apsis-theme'))
      for (const theme of APSIS_THEME_CATALOG) {
        expect(ids).toContain(theme.id)
      }

      // Clicking a theme option updates appearanceStore and triggers onSaved
      act(() => {
        container.querySelector('[data-apsis-theme-option="warm-charcoal"]')!.click()
      })
      expect(adapter.appearance.appearanceStore.getState().themeId).toBe('warm-charcoal')
      expect(onSaved).toHaveBeenCalledTimes(1)

      // 2. Live Weather card is directly visible (no expand button, no Apply button, no duplicated home window controls)
      expect(container.querySelector('[data-testid="expand-reference-city-btn"]')).toBeNull()
      expect(container.querySelector('[data-testid="apply-reference-city-btn"]')).toBeNull()
      expect(container.querySelector('[data-testid="settings-window-finetune-disclosure"]')).toBeNull()

      const cityConsole = container.querySelector('[data-testid="reference-city-console"]')
      expect(cityConsole).not.toBeNull()

      const cityInput = container.querySelector('[data-testid="reference-city-input"]')!
      expect(cityInput).not.toBeNull()
      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, 'Tokyo')
      })
      const cityMenu = doc.body.querySelector('[data-apsis-combobox-menu="reference-city-menu"]')!
      expect(cityMenu).not.toBeNull()
      const options = cityMenu.querySelectorAll('button[role="option"]')
      expect(options.length).toBeGreaterThan(0)
      expect(options.some(o => o.textContent.includes('Tokyo'))).toBe(true)

      // 3. Load local system fonts button lives in Typography header and populates local families in portaled dropdown
      const loadFontsBtn = container.querySelector('[data-testid="load-local-fonts-btn"]')!
      expect(loadFontsBtn).not.toBeNull()
      await act(async () => {
        loadFontsBtn.click()
        await flushMicrotasks()
      })
      expect(adapter.appearance.appearanceStore.getState().localFontsStatus).toBe('loaded')
      expect(adapter.appearance.appearanceStore.getState().localFontFamilies.length).toBeGreaterThan(0)

      // Open Sans combobox and confirm local fonts group renders inside document.body portal
      const sansTrigger = container
        .querySelector('[data-testid="sans-font-combobox"]')!
        .querySelector('button')!
      act(() => {
        sansTrigger.click()
      })
      const sansMenu = doc.body.querySelector('[data-apsis-combobox-menu="sans-font-combobox"]')!
      expect(sansMenu).not.toBeNull()
      const fontOptions = sansMenu.querySelectorAll('button[role="option"]')
      expect(fontOptions.some(o => o.textContent.includes('Sarasa Gothic SC'))).toBe(true)
    })
  })

  it('[P1-3] editing reference city or switching weather provider does not re-enable disabled weather sync', async () => {
    await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
      const adapter = makeAdapter('default')
      await adapter.appearance.weatherClient.configure({
        enabled: false,
        city: '杭州',
        provider: 'met-norway',
      })
      expect(adapter.appearance.weatherClient.getState().serverState?.enabled).toBe(false)

      const configureSpy = vi.spyOn(adapter.appearance.weatherClient, 'configure')
      const onSaved = vi.fn()

      act(() => {
        root.render(createElement(AppearanceSection, { adapter, t: tEn, onSaved }))
      })

      // Sync OFF must never show amber no-city warning banner
      expect(container.querySelector('[data-testid="live-weather-warn-banner"]')).toBeNull()
      expect(container.querySelector('[data-testid="apply-reference-city-btn"]')).toBeNull()

      // Editing reference city and pressing Enter commits immediately without enabling sync
      const cityInput = container.querySelector('[data-testid="reference-city-input"]')!
      act(() => {
        changeInputValue(cityInput, 'Tokyo')
      })
      await act(async () => {
        cityInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        )
        await flushMicrotasks()
      })

      const applyCall = configureSpy.mock.calls.at(-1)?.[0]
      expect(applyCall).toBeDefined()
      expect(applyCall?.city).toBe('Tokyo')
      expect(applyCall?.enabled).not.toBe(true)
      expect(adapter.appearance.weatherClient.getState().serverState?.enabled).toBe(false)
      expect(onSaved).toHaveBeenCalledTimes(1)

      // Switching weather provider via SettingsSelect while sync is off also preserves enabled === false
      const providerSelect = container.querySelector('[data-testid="live-weather-provider-select"]')!
      expect(providerSelect).not.toBeNull()
      await act(async () => {
        changeSelectValue(providerSelect, 'open-meteo')
        await flushMicrotasks()
      })

      const providerCall = configureSpy.mock.calls.at(-1)?.[0]
      expect(providerCall?.provider).toBe('open-meteo')
      expect(providerCall?.enabled).not.toBe(true)
      expect(adapter.appearance.weatherClient.getState().serverState?.enabled).toBe(false)
      expect(onSaved).toHaveBeenCalledTimes(2)
    })
  })
})

// ---------------------------------------------------------------------------
// 1b. Section 3 — Web Search Regressions & UX-7.5 Simplified Contract
// ---------------------------------------------------------------------------

function makeWebFakeDomEvent(type: string, init: FakeEventInit = {}): FakeEvent {
  const ev = {
    type,
    bubbles: init.bubbles ?? true,
    cancelable: init.cancelable ?? true,
    defaultPrevented: false,
    propagationStopped: false,
    immediatePropagationStopped: false,
    target: init.target ?? null,
    currentTarget: null,
    relatedTarget: init.relatedTarget ?? null,
    key: init.key ?? '',
    code: init.code ?? '',
    keyCode: init.key === 'Enter' ? 13 : 0,
    ctrlKey: init.ctrlKey ?? false,
    altKey: init.altKey ?? false,
    shiftKey: init.shiftKey ?? false,
    metaKey: init.metaKey ?? false,
    isComposing: init.isComposing ?? false,
    preventDefault() {
      ev.defaultPrevented = true
    },
    stopPropagation() {
      ev.propagationStopped = true
    },
    stopImmediatePropagation() {
      ev.immediatePropagationStopped = true
      ev.propagationStopped = true
    },
  }
  return ev as unknown as FakeEvent
}

describe('Settings Section 3 — WebSearchSection regressions & UX-7.5', () => {
  it('[P2-14a] keeps web search API key input populated when setCredential rejects, and triggers transient onSaved without permanent green banner on success', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      const onSaved = vi.fn()
      const onClearSaved = vi.fn()
      const setCredSpy = vi
        .spyOn(adapter.web, 'setCredential')
        .mockRejectedValueOnce(new Error('Credential store locked'))

      act(() => {
        root.render(createElement(WebSearchSection, { adapter, t: tEn, onSaved, onClearSaved }))
      })

      const tavilyRow = container.querySelector('[data-apsis-web-engine="tavily"]')!
      expect(tavilyRow).not.toBeNull()
      const keyInput = tavilyRow.querySelector('input[type="password"]')!
      const saveBtn = tavilyRow
        .querySelectorAll('button')
        .find(btn => btn.textContent === tEn('settings.models.providers.saveKey'))!

      act(() => {
        changeInputValue(keyInput, 'tvly-keep-me-on-error')
      })
      await act(async () => {
        saveBtn.click()
        await flushMicrotasks()
      })

      // Draft MUST remain populated when setCredential rejects, and error banner appears
      expect(tavilyRow.querySelector('input[type="password"]')?.value).toBe('tvly-keep-me-on-error')
      expect(container.textContent).toContain('Credential store locked')
      expect(onSaved).not.toHaveBeenCalled()
      expect(onClearSaved).toHaveBeenCalled()

      // Subsequent save succeeds -> clears input, triggers transient onSaved, and renders no permanent saved banner
      setCredSpy.mockResolvedValueOnce(undefined)
      await act(async () => {
        saveBtn.click()
        await flushMicrotasks()
      })
      expect(tavilyRow.querySelector('input[type="password"]')?.value).toBe('')
      expect(onSaved).toHaveBeenCalledTimes(1)
      expect(container.textContent).not.toContain(tEn('settings.common.saved'))
    })
  })

  it('[UX-7.5] disables test search and all third-party engine controls when master enableWebSearch toggle is off', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeAdapter('default')
      const onSaved = vi.fn()

      act(() => {
        root.render(createElement(WebSearchSection, { adapter, t: tZh, onSaved }))
      })

      const masterToggle = container.querySelector('[data-testid="web-enable-toggle"]')!
      expect(masterToggle.getAttribute('aria-checked')).toBe('true')
      expect(container.querySelector('[data-testid="web-test-search-btn"]')?.hasAttribute('disabled')).toBe(false)

      await act(async () => {
        masterToggle.click()
        await flushMicrotasks()
      })

      expect(onSaved).toHaveBeenCalledTimes(1)
      expect(container.querySelector('[data-testid="web-status-summary"]')?.textContent).toBe(
        tZh('settings.web.status.disabled'),
      )
      expect(container.querySelector('[data-testid="web-test-search-btn"]')?.hasAttribute('disabled')).toBe(true)

      const thirdPartyCard = container.querySelector('[data-testid="settings-web-third-party"]')!
      expect(thirdPartyCard).not.toBeNull()
      const inputs = thirdPartyCard.querySelectorAll('input')
      const selects = thirdPartyCard.querySelectorAll('select')
      const buttons = thirdPartyCard
        .querySelectorAll('button')
        .filter(btn => btn.getAttribute('data-testid') !== 'web-deepseek-reuse-help')
      expect(inputs.length).toBeGreaterThanOrEqual(4)
      expect(selects.length).toBeGreaterThanOrEqual(1)
      expect(buttons.length).toBeGreaterThanOrEqual(8)
      for (const input of inputs) {
        expect(input.hasAttribute('disabled')).toBe(true)
      }
      for (const select of selects) {
        expect(select.hasAttribute('disabled')).toBe(true)
      }
      for (const btn of buttons) {
        expect(btn.hasAttribute('disabled')).toBe(true)
      }
    })
  })

  it('[UX-7.5] omits standalone SearXNG save button, auto-saves on blur/Enter, skips unchanged values, and validates invalid URLs', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      const updateSpy = vi.spyOn(adapter.web, 'updateField')
      const onSaved = vi.fn()
      const onClearSaved = vi.fn()

      act(() => {
        root.render(createElement(WebSearchSection, { adapter, t: tZh, onSaved, onClearSaved }))
      })

      const searxngRow = container.querySelector('[data-apsis-web-engine="searxng"]')!
      expect(searxngRow).not.toBeNull()
      const rowButtons = searxngRow.querySelectorAll('button')
      expect(rowButtons.some(btn => btn.textContent === tZh('settings.common.save'))).toBe(false)
      expect(rowButtons.some(btn => btn.textContent === tZh('settings.web.route.test'))).toBe(true)

      const urlInput = searxngRow.querySelector('input[type="url"]')!
      expect(urlInput).not.toBeNull()

      // Invalid URL marks aria-invalid="true", shows error, and does not call updateField
      act(() => {
        changeInputValue(urlInput, 'ftp://invalid-searx')
      })
      await act(async () => {
        urlInput.dispatchEvent(makeWebFakeDomEvent('focusout', { bubbles: true }) as never)
        await flushMicrotasks()
      })
      expect(updateSpy).not.toHaveBeenCalled()
      expect(urlInput.getAttribute('aria-invalid')).toBe('true')
      expect(urlInput.getAttribute('aria-describedby')).toBeTruthy()
      expect(container.querySelector('[data-testid="web-searxng-error"]')?.textContent).toBe(
        tZh('settings.web.thirdParty.searxngInvalidUrl'),
      )

      // Reverting back to original value clears aria-invalid and validation error immediately
      act(() => {
        changeInputValue(urlInput, '')
      })
      expect(urlInput.getAttribute('aria-invalid')).toBeNull()
      expect(container.querySelector('[data-testid="web-searxng-error"]')).toBeNull()

      // Valid URL saves on blur and triggers onSaved
      act(() => {
        changeInputValue(urlInput, 'http://127.0.0.1:8080')
      })
      await act(async () => {
        urlInput.dispatchEvent(makeWebFakeDomEvent('focusout', { bubbles: true }) as never)
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledWith('searxngBaseURL', 'http://127.0.0.1:8080')
      expect(onSaved).toHaveBeenCalledTimes(1)

      // Blurring again without changing value does NOT fire redundant updateField
      await act(async () => {
        urlInput.dispatchEvent(makeWebFakeDomEvent('focusout', { bubbles: true }) as never)
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledTimes(1)

      // Pressing Enter saves updated URL
      act(() => {
        changeInputValue(urlInput, 'https://searx.example.com')
      })
      await act(async () => {
        urlInput.dispatchEvent(
          makeWebFakeDomEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }) as never,
        )
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledWith('searxngBaseURL', 'https://searx.example.com')
      expect(onSaved).toHaveBeenCalledTimes(2)

      // Invalid edit followed by reverting to the saved URL clears aria-invalid & error
      act(() => {
        changeInputValue(urlInput, 'not-a-url')
      })
      await act(async () => {
        urlInput.dispatchEvent(makeWebFakeDomEvent('focusout', { bubbles: true }) as never)
        await flushMicrotasks()
      })
      expect(urlInput.getAttribute('aria-invalid')).toBe('true')
      act(() => {
        changeInputValue(urlInput, 'https://searx.example.com')
      })
      expect(urlInput.getAttribute('aria-invalid')).toBeNull()
      expect(container.querySelector('[data-testid="web-searxng-error"]')).toBeNull()
    })
  })

  it('[UX-7.5 P2-1] does not swallow top test-search or master-toggle clicks during in-flight SearXNG blur save, and serializes save before follow-up action', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      const onSaved = vi.fn()
      const origUpdate = adapter.web.updateField.bind(adapter.web)
      const origTest = adapter.web.testSearch.bind(adapter.web)
      const callOrder: string[] = []
      let resolveSearxngSave: (() => void) | null = null

      vi.spyOn(adapter.web, 'updateField').mockImplementation(async (field, value) => {
        callOrder.push(`start:${String(field)}`)
        if (field === 'searxngBaseURL') {
          await new Promise<void>(resolve => {
            resolveSearxngSave = resolve
          })
        }
        await origUpdate(field, value)
        callOrder.push(`done:${String(field)}`)
      })
      vi.spyOn(adapter.web, 'testSearch').mockImplementation(async opts => {
        callOrder.push('start:testSearch')
        return origTest(opts)
      })

      act(() => {
        root.render(createElement(WebSearchSection, { adapter, t: tZh, onSaved }))
      })

      const urlInput = container.querySelector('[data-apsis-web-engine="searxng"] input[type="url"]')!
      const testBtn = container.querySelector('[data-testid="web-test-search-btn"]')!
      const masterToggle = container.querySelector('[data-testid="web-enable-toggle"]')!

      // 1. Edit SearXNG -> blur starts slow save -> top Test Search stays clickable & awaits save first
      act(() => {
        changeInputValue(urlInput, 'http://127.0.0.1:8080')
        urlInput.dispatchEvent(makeWebFakeDomEvent('focusout', { bubbles: true }) as never)
      })
      expect(testBtn.hasAttribute('disabled')).toBe(false)
      expect(masterToggle.hasAttribute('disabled')).toBe(false)

      act(() => {
        testBtn.click()
      })
      expect(callOrder).toEqual(['start:searxngBaseURL'])

      await act(async () => {
        resolveSearxngSave?.()
        resolveSearxngSave = null
        await flushMicrotasks()
      })
      expect(callOrder).toEqual(['start:searxngBaseURL', 'done:searxngBaseURL', 'start:testSearch'])

      // 2. Edit SearXNG again -> blur starts slow save -> master toggle stays clickable & executes after save
      callOrder.length = 0
      act(() => {
        changeInputValue(urlInput, 'http://127.0.0.1:9090')
        urlInput.dispatchEvent(makeWebFakeDomEvent('focusout', { bubbles: true }) as never)
      })
      expect(masterToggle.hasAttribute('disabled')).toBe(false)

      act(() => {
        masterToggle.click()
      })
      expect(callOrder).toEqual(['start:searxngBaseURL'])

      await act(async () => {
        resolveSearxngSave?.()
        resolveSearxngSave = null
        await flushMicrotasks()
      })
      expect(callOrder).toEqual([
        'start:searxngBaseURL',
        'done:searxngBaseURL',
        'start:enableWebSearch',
        'done:enableWebSearch',
      ])
    })
  })

  it('[UX-7.5 P2-2] suppresses onSaved callback if WebSearchSection unmounts before a slow save resolves', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeAdapter('default')
      const onSaved = vi.fn()
      const onClearSaved = vi.fn()
      let resolveSlowSave: (() => void) | null = null

      vi.spyOn(adapter.web, 'updateField').mockImplementation(
        () =>
          new Promise<void>(resolve => {
            resolveSlowSave = resolve
          }),
      )

      act(() => {
        root.render(createElement(WebSearchSection, { adapter, t: tZh, onSaved, onClearSaved }))
      })

      const preferNativeToggle = container.querySelector('[data-testid="web-prefer-native-toggle"]')!
      act(() => {
        preferNativeToggle.click()
      })

      // Switch away (unmount section) while save is still in flight
      act(() => {
        root.render(null)
      })

      await act(async () => {
        resolveSlowSave?.()
        await flushMicrotasks()
      })

      expect(onSaved).not.toHaveBeenCalled()
    })
  })

  it('[UX-7.5 P2-4 & P2-5] forwards explicit requestedProvider to top test search, filters out disabled native channels, and exposes unresolved route help tip', async () => {
    await withMountedDom(async ({ container, root }) => {
      const baseAdapter = makeAdapter('default')
      const baseState = baseAdapter.web.state.getSnapshot()
      const customState = {
        ...baseState,
        snapshot: {
          ...baseState.snapshot!,
          currentRoute: {
            requestedProvider: 'claude-web-search',
            llmProvider: 'anthropic',
            resolvedProviderId: 'claude-web-search',
            kind: 'explicit-provider' as const,
            reason: 'Explicitly configured search provider "claude-web-search" is active.',
          },
          providers: baseState.snapshot!.providers!.map(p =>
            p.id === 'openai-web-search' ? { ...p, enabled: false, ready: true } : p,
          ),
        },
      }
      const testSearchSpy = vi.fn(baseAdapter.web.testSearch)
      const patchedAdapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        web: {
          ...baseAdapter.web,
          state: { getSnapshot: () => customState, subscribe: () => () => {} },
          testSearch: testSearchSpy,
        },
      }

      act(() => {
        root.render(createElement(WebSearchSection, { adapter: patchedAdapter, t: tZh }))
      })

      // Disabled channel with stale ready:true MUST NOT appear in ready native badges
      expect(container.querySelector('[data-apsis-native-channel="openai-web-search"]')).toBeNull()
      expect(container.querySelector('[data-apsis-native-channel="gemini-grounding"]')).not.toBeNull()

      // Top test search forwards explicit requestedProvider instead of falling back to apsis-auto
      await act(async () => {
        container.querySelector('[data-testid="web-test-search-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(testSearchSpy).toHaveBeenCalledWith({
        providerId: 'claude-web-search',
        query: 'Apsis',
      })

      // When route is unresolved while enabled, compact status bar attaches a FieldHelpTip explaining why
      const unresolvedState = {
        ...customState,
        snapshot: {
          ...customState.snapshot!,
          currentRoute: {
            requestedProvider: 'apsis-auto',
            llmProvider: 'anthropic',
            resolvedProviderId: null,
            kind: 'unconfigured' as const,
            reason: 'No ready native or third-party web search provider for "anthropic".',
          },
        },
      }
      const unresolvedAdapter: ApsisSettingsAdapter = {
        ...patchedAdapter,
        web: {
          ...patchedAdapter.web,
          state: { getSnapshot: () => unresolvedState, subscribe: () => () => {} },
        },
      }
      act(() => {
        root.render(createElement(WebSearchSection, { adapter: unresolvedAdapter, t: tZh }))
      })
      expect(container.querySelector('[data-testid="web-status-reason-help"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="web-status-summary"]')?.getAttribute('title')).toContain(
        'anthropic',
      )
    })
  })

  it('UX-7.5 R3: serializes A->B->A SearXNG edits, preserves queued writes across unmount, guards failed auto-SearXNG test, and avoids dsh-spotlight aria-label hijack', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      const onSaved = vi.fn()
      const origUpdate = adapter.web.updateField.bind(adapter.web)
      const persistedUrls: string[] = []
      let releaseFirst: (() => void) | null = null
      let firstCall = true

      vi.spyOn(adapter.web, 'updateField').mockImplementation(async (field, value) => {
        if (field === 'searxngBaseURL') {
          if (firstCall) {
            firstCall = false
            await new Promise<void>(resolve => {
              releaseFirst = resolve
            })
          }
          persistedUrls.push(String(value))
        }
        return origUpdate(field, value)
      })

      act(() => {
        root.render(createElement(WebSearchSection, { adapter, t: tZh, onSaved }))
      })

      // Spotlight immunity: buttons must not put "搜索"/"Search" in aria-label; toggle uses aria-labelledby
      const masterToggle = container.querySelector('[data-testid="web-enable-toggle"]')!
      const helpTrigger = container.querySelector('[data-testid="settings-web-enable-help"]')!
      expect(masterToggle.getAttribute('aria-label')).toBeNull()
      const labelId = masterToggle.getAttribute('aria-labelledby')
      expect(labelId).toBeTruthy()
      expect(container.querySelector(`[id="${labelId!}"]`)?.textContent).toBe(
        tZh('settings.web.routing.enable'),
      )
      expect(helpTrigger.getAttribute('aria-label') ?? '').not.toMatch(/搜索|search/i)

      // A -> B (Enter, in-flight) -> revert to A (blur) -> unmount: both writes still persist cleanly
      const urlInput = container.querySelector('[data-apsis-web-engine="searxng"] input[type="url"]')!
      act(() => {
        changeInputValue(urlInput, 'http://127.0.0.1:8088')
      })
      act(() => {
        urlInput.dispatchEvent(makeWebFakeDomEvent('keydown', { key: 'Enter', bubbles: true }) as never)
      })
      act(() => {
        changeInputValue(urlInput, '')
      })
      act(() => {
        urlInput.dispatchEvent(makeWebFakeDomEvent('focusout', { bubbles: true }) as never)
      })
      // Unmount while queued writes are in flight: persistence must still complete without calling onSaved
      act(() => {
        root.unmount()
      })
      await act(async () => {
        releaseFirst?.()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      expect(persistedUrls).toEqual(['http://127.0.0.1:8088', ''])
      expect(onSaved).not.toHaveBeenCalled()
    })
  })

  it('UX-7.5b: renders General Search Engines with Preferred Engine select, DeepSeek Search API row (help tip, reuse toggle, conditional key input), unified Bocha label, and spotlight-safe button aria-labels', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeAdapter('default')
      const updateSpy = vi.spyOn(adapter.web, 'updateField')
      const testSpy = vi.spyOn(adapter.web, 'testSearch')
      const onSaved = vi.fn()

      act(() => {
        root.render(createElement(WebSearchSection, { adapter, t: tZh, onSaved }))
      })

      // 1. Unified Bocha naming (no Chinese prefix)
      const bochaRow = container.querySelector('[data-apsis-web-engine="bocha"]')!
      expect(bochaRow.textContent).toContain('Bocha')
      expect(bochaRow.textContent).not.toContain('博查')

      // 2. DeepSeek Search API row has FieldHelpTip (?), reuse toggle (no Search/搜索 in aria-label), test button, and hides duplicate key input when DEEPSEEK_API_KEY is already configured
      const dsRow = container.querySelector('[data-apsis-web-engine="deepseek-search-api"]')!
      expect(dsRow).not.toBeNull()
      expect(dsRow.querySelector('[data-testid="web-deepseek-reuse-help"]')).not.toBeNull()
      expect(dsRow.querySelector('input[type="password"]')).toBeNull()

      const reuseToggle = dsRow.querySelector('[data-testid="web-deepseek-reuse-toggle"]')!
      expect(reuseToggle.getAttribute('aria-checked')).toBe('true')
      expect(reuseToggle.getAttribute('aria-label') ?? '').not.toMatch(/搜索|search/i)

      await act(async () => {
        reuseToggle.click()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledWith('allowDeepSeekCrossModelSearch', false)

      await act(async () => {
        dsRow.querySelector('[data-testid="web-deepseek-test-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(testSpy).toHaveBeenCalledWith({
        providerId: 'deepseek-search-api',
        query: 'Apsis',
      })

      // 3. Preferred engine select includes DeepSeek and persists selection
      const prefSelect = container.querySelector('[data-testid="web-preferred-engine-select"]')!
      expect(prefSelect).not.toBeNull()
      expect(prefSelect.textContent).toContain('DeepSeek')
      expect(prefSelect.textContent).toContain('Bocha')
      expect(prefSelect.textContent).not.toContain('博查')

      // 4. Global Spotlight hijack immunity across ALL buttons in WebSearchSection
      for (const btn of container.querySelectorAll('button')) {
        expect(btn.getAttribute('aria-label') ?? '').not.toMatch(/搜索|search|buscar/i)
      }

      // 5. When DEEPSEEK_API_KEY is NOT configured, DeepSeek row reveals inline key input & disables test button
      const baseState = adapter.web.state.getSnapshot()
      const unconfiguredDsState = {
        ...baseState,
        snapshot: { ...baseState.snapshot!, deepseekApiKeyConfigured: false },
      }
      const unconfiguredDsAdapter: ApsisSettingsAdapter = {
        ...adapter,
        web: {
          ...adapter.web,
          state: {
            getSnapshot: () => unconfiguredDsState,
            subscribe: () => () => {},
          },
        },
      }
      act(() => {
        root.render(createElement(WebSearchSection, { adapter: unconfiguredDsAdapter, t: tZh }))
      })
      const unconfiguredRow = container.querySelector('[data-apsis-web-engine="deepseek-search-api"]')!
      expect(unconfiguredRow.querySelector('input[type="password"]')).not.toBeNull()
      expect(
        unconfiguredRow.querySelector('[data-testid="web-deepseek-test-btn"]')?.hasAttribute('disabled'),
      ).toBe(true)
    })
  })
})

// ---------------------------------------------------------------------------
// 2. Section 4 — Memory & Defaults
// ---------------------------------------------------------------------------

describe('Settings Section 4 — MemoryDefaultsSection', () => {
  it('renders live ONNX download progress bar in downloading scenario and error banner in error scenario', async () => {
    await withMountedDom(async ({ container, root }) => {
      const dlAdapter = makeAdapter('downloading')

      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter: dlAdapter, t: tZh }))
      })

      const progressWrap = container.querySelector('[data-testid="settings-embedding-download-progress"]')
      expect(progressWrap).not.toBeNull()
      const bar = progressWrap!.querySelector('[role="progressbar"]')
      expect(bar).not.toBeNull()
      expect(bar!.getAttribute('aria-valuenow')).toBe('57')
      expect(progressWrap!.textContent).toContain('MB')

      // Read-only monospace paths start tucked inside the collapsed Advanced disclosure
      expect(container.querySelector('[data-testid="settings-memory-root-dir"]')).toBeNull()
      const advDisclosure = container.querySelector('[data-testid="settings-memory-advanced-disclosure"]')!
      expect(advDisclosure).not.toBeNull()
      expect(advDisclosure.getAttribute('aria-expanded')).toBe('false')
      act(() => {
        advDisclosure.click()
      })
      expect(container.querySelector('[data-testid="settings-memory-root-dir"]')?.textContent).toBe(
        '~/.apsis/memory',
      )
      expect(container.querySelector('[data-testid="settings-memory-index-dir"]')?.textContent).toBe(
        '~/.apsis/index',
      )

      // Error scenario shows failure notice
      const errAdapter = makeAdapter('error')
      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter: errAdapter, t: tEn }))
      })
      const alerts = container.querySelectorAll('[role="alert"]')
      expect(alerts.length).toBeGreaterThan(0)
      expect(alerts.some(a => a.textContent.includes('ONNX'))).toBe(true)
    })
  })

  it('stages remote embedding mode as pending apply, hides stale coverage, omits empty apiKey, and calls onSaved', async () => {
    await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
      const adapter = makeAdapter('default')
      const updateSpy = vi.spyOn(adapter.memory, 'updateEmbeddingConfig')
      const onSaved = vi.fn()

      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tEn, onSaved }))
      })

      // Switch embedding mode to openai_compatible -> staged locally without calling adapter
      const modeSelect = container.querySelector('[data-testid="settings-embedding-mode"]')!
      await act(async () => {
        changeSelectValue(modeSelect, 'openai_compatible')
        await flushMicrotasks()
      })
      expect(updateSpy).not.toHaveBeenCalled()

      // Status strip shows Pending apply and hides stale local coverage
      const statusStrip = container.querySelector('[data-testid="settings-embedding-status"]')!
      expect(statusStrip.textContent).toContain(
        tEn('settings.memory.embedding.status.pendingApply'),
      )
      expect(statusStrip.textContent).not.toContain('Vector coverage')

      // Cross-provider switch (local -> openai_compatible) with empty apiKey -> sends apiKey: '' to clear stale key
      const applyBtn = container.querySelector('[data-testid="settings-embedding-remote-save"]')!
      expect(applyBtn.textContent).toBe(tEn('settings.common.apply'))
      await act(async () => {
        applyBtn.click()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledTimes(1)
      const switchPatch = updateSpy.mock.calls.at(-1)?.[0]
      expect(switchPatch).toMatchObject({
        mode: 'openai_compatible',
        apiBaseUrl: 'https://api.openai.com/v1',
        apiModel: 'text-embedding-3-small',
        apiKey: '',
      })
      expect(onSaved).toHaveBeenCalledTimes(1)

      // Same-provider re-apply with empty apiKey omits apiKey to preserve stored secret
      const modelInput = container.querySelector('[data-testid="settings-embedding-api-model"]')!
      act(() => {
        changeInputValue(modelInput, 'text-embedding-3-large')
      })
      await act(async () => {
        applyBtn.click()
        await flushMicrotasks()
      })
      const sameProviderPatch = updateSpy.mock.calls.at(-1)?.[0]
      expect(sameProviderPatch).toMatchObject({
        mode: 'openai_compatible',
        apiModel: 'text-embedding-3-large',
      })
      expect(Object.prototype.hasOwnProperty.call(sameProviderPatch, 'apiKey')).toBe(false)
      expect(onSaved).toHaveBeenCalledTimes(2)

      // Apply with non-empty apiKey -> shows Pending apply while dirty, commits apiKey, clears input
      const keyInput = container.querySelector('[data-testid="settings-embedding-apikey"]')!
      act(() => {
        changeInputValue(keyInput, 'sk-new-secret-key')
      })
      expect(
        container.querySelector('[data-testid="settings-embedding-status"]')?.textContent,
      ).toContain(tEn('settings.memory.embedding.status.pendingApply'))

      await act(async () => {
        applyBtn.click()
        await flushMicrotasks()
      })
      expect(updateSpy.mock.calls.at(-1)?.[0]).toMatchObject({
        mode: 'openai_compatible',
        apiKey: 'sk-new-secret-key',
      })
      expect(container.querySelector('[data-testid="settings-embedding-apikey"]')?.value).toBe('')
      expect(onSaved).toHaveBeenCalledTimes(3)
    })
  })

  it('toggles memory defaults in MemorySection without duplicate organizer row, switches self-cognition slot in ModelsSection, and updates agent/lounge defaults in GeneralSection', async () => {
    await withMountedDom(async ({ container, root, changeSelectValue }) => {
      const adapter = makeAdapter('default')

      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tZh }))
      })

      // Switch default session mode to readonly
      const readonlyBtn = container
        .querySelector('[data-testid="settings-memory-core"]')!
        .querySelectorAll('button[role="radio"]')
        .find(b => b.textContent === tZh('chat.memory.mode.readonly'))!
      await act(async () => {
        readonlyBtn.click()
        await flushMicrotasks()
      })
      expect(adapter.memory.state.getSnapshot().formValues.defaultSessionMemoryMode).toBe('readonly')

      // Subtle Memory page note renders
      expect(container.textContent).toContain(tZh('settings.memory.pageLinkNote'))
      // M2: Auto-dreaming description states ~30-minute idle cadence without extra frequency knobs
      expect(container.textContent).toContain('30 分钟')

      // UX-7.7a: Duplicate organizer model selector is removed from MemoryDefaultsSection
      expect(container.querySelector('[data-testid="settings-memory-organizer-model"]')).toBeNull()

      // Self-cognition & unified auxiliary model live in ModelsSection with clean single-row selects
      act(() => {
        root.render(createElement(ModelsSection, { adapter, t: tZh }))
      })
      expect(container.querySelector('[data-testid="aux-slot-auxiliary"]')).not.toBeNull()

      const modelSelect = container.querySelector('[data-testid="settings-memory-self-model-select"]')!
      expect(modelSelect).not.toBeNull()
      await act(async () => {
        changeSelectValue(modelSelect, 'openai::gpt-4.1-mini')
        await flushMicrotasks()
      })
      expect(adapter.memory.state.getSnapshot().formValues.selfCognitionModel).toEqual({
        mode: 'custom',
        provider: 'openai',
        model: 'gpt-4.1-mini',
      })

      // Selecting empty value restores follow_agent_primary cleanly
      await act(async () => {
        changeSelectValue(modelSelect, '')
        await flushMicrotasks()
      })
      expect(adapter.memory.state.getSnapshot().formValues.selfCognitionModel).toEqual({
        mode: 'follow_agent_primary',
        provider: '',
        model: '',
      })

      // UX-7.1: Partner defaults & Lounge defaults blocks are removed from GeneralSection
      act(() => {
        root.render(createElement(GeneralSection, { adapter, t: tZh }))
      })
      expect(container.querySelector('[data-testid="settings-agent-defaults"]')).toBeNull()
      expect(container.querySelector('[data-testid="settings-lounge-defaults"]')).toBeNull()
      expect(container.querySelector('[data-testid="settings-host-prefs"]')).not.toBeNull()
    })
  })

  it('UX-7.7a: shows paused badges on embedding status and both disclosures when master memory toggle is off', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeAdapter('downloading')

      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tEn }))
      })

      expect(
        container.querySelector('[data-testid="settings-embedding-download-progress"]'),
      ).not.toBeNull()

      // Toggle master switch off
      const masterToggle = container.querySelector('[data-testid="settings-memory-enabled"]')!
      await act(async () => {
        masterToggle.click()
        await flushMicrotasks()
      })

      expect(adapter.memory.state.getSnapshot().formValues.enabled).toBe(false)
      const statusStrip = container.querySelector('[data-testid="settings-embedding-status"]')!
      expect(statusStrip.textContent).toContain(tEn('settings.memory.embedding.status.paused'))
      expect(
        container.querySelector('[data-testid="settings-embedding-download-progress"]'),
      ).toBeNull()
      expect(
        container.querySelector('[data-testid="settings-memory-advanced-disclosure"]')?.textContent,
      ).toContain(tEn('settings.memory.status.paused'))
      expect(
        container.querySelector('[data-testid="settings-memory-maintenance-disclosure"]')
          ?.textContent,
      ).toContain(tEn('settings.memory.status.paused'))
    })
  })

  it('UX-7.7a: auto-saves advanced numeric fields on blur/Enter, rolls back invalid values, and reverts on Escape', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      const updateFieldSpy = vi.spyOn(adapter.memory, 'updateMemoryField')
      const onSaved = vi.fn()

      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tEn, onSaved }))
      })

      act(() => {
        container.querySelector('[data-testid="settings-memory-advanced-disclosure"]')!.click()
      })

      // 1. Blur auto-save on journalRolloverHour
      const rolloverInput = container.querySelector(
        '[data-testid="settings-memory-rollover-hour"]',
      )!
      act(() => {
        changeInputValue(rolloverInput, '6')
      })
      await act(async () => {
        rolloverInput.focus()
        rolloverInput.blur()
        await flushMicrotasks()
      })
      expect(updateFieldSpy).toHaveBeenCalledWith('journalRolloverHour', 6)
      expect(onSaved).toHaveBeenCalledTimes(1)

      // 2. Enter auto-save on recallTimeoutMs
      const timeoutInput = container.querySelector(
        '[data-testid="settings-memory-recall-timeout"]',
      )!
      act(() => {
        changeInputValue(timeoutInput, '1200')
      })
      await act(async () => {
        timeoutInput.focus()
        timeoutInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        )
        await flushMicrotasks()
      })
      expect(updateFieldSpy).toHaveBeenCalledWith('recallTimeoutMs', 1200)
      expect(onSaved).toHaveBeenCalledTimes(2)

      // 3. Invalid value rolls back maxRecalledItems without calling adapter
      const prevMaxRecalled = adapter.memory.state.getSnapshot().formValues.maxRecalledItems
      const maxRecalledInput = container.querySelector(
        '[data-testid="settings-memory-max-recalled"]',
      )!
      act(() => {
        changeInputValue(maxRecalledInput, '999')
      })
      await act(async () => {
        maxRecalledInput.focus()
        maxRecalledInput.blur()
        await flushMicrotasks()
      })
      expect(maxRecalledInput.value).toBe(String(prevMaxRecalled))
      expect(updateFieldSpy).not.toHaveBeenCalledWith('maxRecalledItems', 999)
      expect(container.querySelectorAll('[role="alert"]').length).toBeGreaterThan(0)

      // 4. Escape reverts archiveInvalidatedAfterDays without calling adapter
      const prevArchiveDays =
        adapter.memory.state.getSnapshot().formValues.archiveInvalidatedAfterDays
      const archiveInput = container.querySelector('[data-testid="settings-memory-archive-days"]')!
      act(() => {
        changeInputValue(archiveInput, '180')
      })
      await act(async () => {
        archiveInput.focus()
        archiveInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        )
        await flushMicrotasks()
      })
      expect(archiveInput.value).toBe(String(prevArchiveDays))
      expect(updateFieldSpy).not.toHaveBeenCalledWith('archiveInvalidatedAfterDays', 180)
    })
  })

  it('UX-7.7a: auto-saves local embedding fields on blur/Enter, rolls back invalid URL, renders default-variant copy buttons, and switches instantly to disabled', async () => {
    await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
      const adapter = makeAdapter('default')
      const updateEmbSpy = vi.spyOn(adapter.memory, 'updateEmbeddingConfig')
      const onSaved = vi.fn()

      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tEn, onSaved }))
      })

      // Copy buttons use default variant (not ghost)
      act(() => {
        container.querySelector('[data-testid="settings-memory-advanced-disclosure"]')!.click()
      })
      const copyRootBtn = container.querySelector('[data-testid="settings-memory-copy-root"]')!
      const copyIndexBtn = container.querySelector('[data-testid="settings-memory-copy-index"]')!
      expect(copyRootBtn.className.toLowerCase()).not.toContain('ghost')
      expect(copyIndexBtn.className.toLowerCase()).not.toContain('ghost')

      // Expand local embedding advanced disclosure
      act(() => {
        container
          .querySelector('[data-testid="settings-embedding-local-advanced-disclosure"]')!
          .click()
      })

      // 1. Valid localModel saves on blur
      const localModelInput = container.querySelector(
        '[data-testid="settings-embedding-local-model"]',
      )!
      act(() => {
        changeInputValue(localModelInput, 'Xenova/bge-m3')
      })
      await act(async () => {
        localModelInput.focus()
        localModelInput.blur()
        await flushMicrotasks()
      })
      expect(updateEmbSpy).toHaveBeenCalledWith({ localModel: 'Xenova/bge-m3' })
      expect(onSaved).toHaveBeenCalledTimes(1)

      // 2. Invalid hfEndpoint URL rolls back without calling adapter
      const prevHf = adapter.memory.state.getSnapshot().formValues.embedding.hfEndpoint
      const hfInput = container.querySelector('[data-testid="settings-embedding-hf-endpoint"]')!
      act(() => {
        changeInputValue(hfInput, 'ftp://invalid-mirror')
      })
      await act(async () => {
        hfInput.focus()
        hfInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        )
        await flushMicrotasks()
      })
      expect(hfInput.value).toBe(prevHf)
      expect(updateEmbSpy).not.toHaveBeenCalledWith({ hfEndpoint: 'ftp://invalid-mirror' })

      // 3. Valid hfEndpoint URL saves on Enter
      act(() => {
        changeInputValue(hfInput, 'https://hf-mirror.com')
      })
      await act(async () => {
        hfInput.focus()
        hfInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        )
        await flushMicrotasks()
      })
      expect(updateEmbSpy).toHaveBeenCalledWith({ hfEndpoint: 'https://hf-mirror.com' })
      expect(onSaved).toHaveBeenCalledTimes(2)

      // 4. Instant switch to disabled commits immediately and hides coverage
      const modeSelect = container.querySelector('[data-testid="settings-embedding-mode"]')!
      await act(async () => {
        changeSelectValue(modeSelect, 'disabled')
        await flushMicrotasks()
      })
      expect(updateEmbSpy).toHaveBeenLastCalledWith({ mode: 'disabled' })
      expect(onSaved).toHaveBeenCalledTimes(3)
      const statusStrip = container.querySelector('[data-testid="settings-embedding-status"]')!
      expect(statusStrip.textContent).toContain(tEn('settings.memory.embedding.status.disabled'))
      expect(statusStrip.textContent).not.toContain('Vector coverage')
    })
  })

  it('[P1-01] queues disable behind in-flight remote Apply so final disable intent wins', async () => {
    await withMountedDom(async ({ container, root, changeSelectValue }) => {
      const adapter = makeAdapter('default')
      const origUpdate = adapter.memory.updateEmbeddingConfig.bind(adapter.memory)

      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tEn }))
      })

      // First move to disabled so committed mode is disabled
      const modeSelect = container.querySelector('[data-testid="settings-embedding-mode"]')!
      await act(async () => {
        changeSelectValue(modeSelect, 'disabled')
        await flushMicrotasks()
      })
      expect(adapter.memory.state.getSnapshot().formValues.embedding.mode).toBe('disabled')

      // Defer the next updateEmbeddingConfig (Gemini Apply)
      let resolveGemini!: () => void
      const calls: Array<Partial<Record<string, unknown>>> = []
      vi.spyOn(adapter.memory, 'updateEmbeddingConfig').mockImplementation(async patch => {
        calls.push({ ...patch })
        if (patch.mode === 'gemini') {
          await new Promise<void>(resolve => {
            resolveGemini = () => {
              void origUpdate(patch).then(resolve)
            }
          })
          return
        }
        await origUpdate(patch)
      })

      // Stage Gemini and click Apply (in-flight)
      act(() => {
        changeSelectValue(modeSelect, 'gemini')
      })
      const applyBtn = container.querySelector('[data-testid="settings-embedding-remote-save"]')!
      await act(async () => {
        applyBtn.click()
        await flushMicrotasks()
      })

      // While Gemini Apply is still in-flight, user switches back to disabled
      await act(async () => {
        changeSelectValue(modeSelect, 'disabled')
        await flushMicrotasks()
      })

      // Flush deferred Gemini Apply and queued disabled write
      await act(async () => {
        resolveGemini()
        await flushMicrotasks()
        await flushMicrotasks()
      })

      expect(calls.length).toBe(2)
      expect(calls[0]?.mode).toBe('gemini')
      expect(calls[1]).toEqual({ mode: 'disabled' })
      expect(adapter.memory.state.getSnapshot().formValues.embedding.mode).toBe('disabled')
    })
  })

  it('[P1-02] isolates per-provider remote drafts, sends explicit Gemini endpoint, clears cross-provider key, and omits empty same-provider key', async () => {
    await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
      const adapter = makeAdapter('default')
      const updateSpy = vi.spyOn(adapter.memory, 'updateEmbeddingConfig')

      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tEn }))
      })

      const modeSelect = container.querySelector('[data-testid="settings-embedding-mode"]')!
      act(() => {
        changeSelectValue(modeSelect, 'openai_compatible')
      })

      // Configure custom OpenAI-compatible URL, model, and key
      const baseUrlInput = container.querySelector(
        '[data-testid="settings-embedding-api-base-url"]',
      )!
      const modelInput = container.querySelector('[data-testid="settings-embedding-api-model"]')!
      const keyInput = container.querySelector('[data-testid="settings-embedding-apikey"]')!
      act(() => {
        changeInputValue(baseUrlInput, 'https://custom-proxy.example.com/v1')
      })
      act(() => {
        changeInputValue(modelInput, 'custom-openai-embed')
      })
      act(() => {
        changeInputValue(keyInput, 'sk-openai-only')
      })

      const applyBtn = container.querySelector('[data-testid="settings-embedding-remote-save"]')!
      await act(async () => {
        applyBtn.click()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenLastCalledWith({
        mode: 'openai_compatible',
        apiProvider: 'openai_compatible',
        apiBaseUrl: 'https://custom-proxy.example.com/v1',
        apiModel: 'custom-openai-embed',
        apiKey: 'sk-openai-only',
      })

      // Switch to Gemini -> draft must NOT leak OpenAI custom model or key
      act(() => {
        changeSelectValue(modeSelect, 'gemini')
      })
      expect(container.querySelector('[data-testid="settings-embedding-api-model"]')?.value).toBe(
        'gemini-embedding-001',
      )
      expect(container.querySelector('[data-testid="settings-embedding-apikey"]')?.value).toBe('')

      // Apply Gemini -> sends explicit Gemini apiBaseUrl and clears cross-provider apiKey
      await act(async () => {
        container.querySelector('[data-testid="settings-embedding-remote-save"]')!.click()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenLastCalledWith({
        mode: 'gemini',
        apiProvider: 'gemini',
        apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiModel: 'gemini-embedding-001',
        apiKey: '',
      })

      // Same-provider Gemini re-apply with empty key omits apiKey
      const geminiModelInput = container.querySelector(
        '[data-testid="settings-embedding-api-model"]',
      )!
      act(() => {
        changeInputValue(geminiModelInput, 'gemini-embedding-exp')
      })
      await act(async () => {
        container.querySelector('[data-testid="settings-embedding-remote-save"]')!.click()
        await flushMicrotasks()
      })
      const sameGeminiPatch = updateSpy.mock.calls.at(-1)?.[0]
      expect(sameGeminiPatch).toEqual({
        mode: 'gemini',
        apiProvider: 'gemini',
        apiModel: 'gemini-embedding-exp',
      })
      expect(Object.prototype.hasOwnProperty.call(sameGeminiPatch, 'apiBaseUrl')).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(sameGeminiPatch, 'apiKey')).toBe(false)

      // Switching back to OpenAI preserves its isolated draft URL and model
      act(() => {
        changeSelectValue(modeSelect, 'openai_compatible')
      })
      expect(
        container.querySelector('[data-testid="settings-embedding-api-base-url"]')?.value,
      ).toBe('https://custom-proxy.example.com/v1')
      expect(container.querySelector('[data-testid="settings-embedding-api-model"]')?.value).toBe(
        'custom-openai-embed',
      )
    })
  })

  it('[P2-01] enforces exact backend numeric bounds (0-12 rollover, 100-5000 recallTimeout, 1-8 maxRecalled)', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      const updateFieldSpy = vi.spyOn(adapter.memory, 'updateMemoryField')

      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tEn }))
      })

      act(() => {
        container.querySelector('[data-testid="settings-memory-advanced-disclosure"]')!.click()
      })

      const rolloverInput = container.querySelector(
        '[data-testid="settings-memory-rollover-hour"]',
      )!
      const timeoutInput = container.querySelector(
        '[data-testid="settings-memory-recall-timeout"]',
      )!
      const maxRecalledInput = container.querySelector(
        '[data-testid="settings-memory-max-recalled"]',
      )!

      // Reject 13 (rollover), 50 & 5001 (recallTimeout), 9 (maxRecalled)
      act(() => {
        changeInputValue(rolloverInput, '13')
      })
      await act(async () => {
        rolloverInput.focus()
        rolloverInput.blur()
        await flushMicrotasks()
      })
      expect(updateFieldSpy).not.toHaveBeenCalledWith('journalRolloverHour', 13)

      act(() => {
        changeInputValue(timeoutInput, '50')
      })
      await act(async () => {
        timeoutInput.focus()
        timeoutInput.blur()
        await flushMicrotasks()
      })
      expect(updateFieldSpy).not.toHaveBeenCalledWith('recallTimeoutMs', 50)

      act(() => {
        changeInputValue(timeoutInput, '5001')
      })
      await act(async () => {
        timeoutInput.focus()
        timeoutInput.blur()
        await flushMicrotasks()
      })
      expect(updateFieldSpy).not.toHaveBeenCalledWith('recallTimeoutMs', 5001)

      act(() => {
        changeInputValue(maxRecalledInput, '9')
      })
      await act(async () => {
        maxRecalledInput.focus()
        maxRecalledInput.blur()
        await flushMicrotasks()
      })
      expect(updateFieldSpy).not.toHaveBeenCalledWith('maxRecalledItems', 9)

      // Accept boundary values 12, 5000, 8
      act(() => {
        changeInputValue(rolloverInput, '12')
      })
      await act(async () => {
        rolloverInput.focus()
        rolloverInput.blur()
        await flushMicrotasks()
      })
      expect(updateFieldSpy).toHaveBeenCalledWith('journalRolloverHour', 12)

      act(() => {
        changeInputValue(timeoutInput, '5000')
      })
      await act(async () => {
        timeoutInput.focus()
        timeoutInput.blur()
        await flushMicrotasks()
      })
      expect(updateFieldSpy).toHaveBeenCalledWith('recallTimeoutMs', 5000)

      act(() => {
        changeInputValue(maxRecalledInput, '8')
      })
      await act(async () => {
        maxRecalledInput.focus()
        maxRecalledInput.blur()
        await flushMicrotasks()
      })
      expect(updateFieldSpy).toHaveBeenCalledWith('maxRecalledItems', 8)
    })
  })

  it('[P2-02/P2-04/P2-07] handles A->B->A rapid edits, master disable ordering, cross-remount error retention, and feedbackSeq ordering', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      const origUpdateField = adapter.memory.updateMemoryField.bind(adapter.memory)
      const onSaved = vi.fn()
      const onClearSaved = vi.fn()

      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tEn, onSaved, onClearSaved }))
      })
      act(() => {
        container.querySelector('[data-testid="settings-memory-advanced-disclosure"]')!.click()
      })

      // 1. P2-02: 4 -> 6 -> 4 rapid blur while 6 is in-flight writes 4 last
      let resolveSix!: () => void
      const fieldCalls: Array<[string, unknown]> = []
      const fieldSpy = vi
        .spyOn(adapter.memory, 'updateMemoryField')
        .mockImplementation(async (field, value) => {
          fieldCalls.push([field, value])
          if (field === 'journalRolloverHour' && value === 6) {
            await new Promise<void>(resolve => {
              resolveSix = () => {
                void origUpdateField(field, value).then(resolve)
              }
            })
            return
          }
          await origUpdateField(field, value)
        })

      const rolloverInput = container.querySelector(
        '[data-testid="settings-memory-rollover-hour"]',
      )!
      act(() => {
        changeInputValue(rolloverInput, '6')
      })
      await act(async () => {
        rolloverInput.focus()
        rolloverInput.blur()
        await flushMicrotasks()
      })
      act(() => {
        changeInputValue(rolloverInput, '4')
      })
      await act(async () => {
        rolloverInput.focus()
        rolloverInput.blur()
        await flushMicrotasks()
      })

      await act(async () => {
        resolveSix()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      expect(fieldCalls).toEqual([
        ['journalRolloverHour', 6],
        ['journalRolloverHour', 4],
      ])
      expect(adapter.memory.state.getSnapshot().formValues.journalRolloverHour).toBe(4)

      // 2. P2-07 feedbackSeq: earlier resolved write after newer validation error must NOT call onSaved
      onSaved.mockClear()
      onClearSaved.mockClear()
      let resolveDelayed!: () => void
      fieldSpy.mockImplementation(async (field, value) => {
        if (field === 'journalRolloverHour' && value === 5) {
          await new Promise<void>(resolve => {
            resolveDelayed = () => {
              void origUpdateField(field, value).then(resolve)
            }
          })
          return
        }
        await origUpdateField(field, value)
      })

      act(() => {
        changeInputValue(rolloverInput, '5')
      })
      await act(async () => {
        rolloverInput.focus()
        rolloverInput.blur()
        await flushMicrotasks()
      })

      const maxRecalledInput = container.querySelector(
        '[data-testid="settings-memory-max-recalled"]',
      )!
      act(() => {
        changeInputValue(maxRecalledInput, '99')
      })
      act(() => {
        maxRecalledInput.focus()
        maxRecalledInput.blur()
      })
      expect(onClearSaved).toHaveBeenCalled()

      await act(async () => {
        resolveDelayed()
        await flushMicrotasks()
      })
      expect(onSaved).not.toHaveBeenCalled()

      // 3. P2-04: edit queued BEFORE master disable executes, while controls disable immediately when pending
      let resolveBeforeDisable!: () => void
      const disableOrderCalls: Array<[string, unknown]> = []
      fieldSpy.mockImplementation(async (field, value) => {
        disableOrderCalls.push([field, value])
        if (field === 'journalRolloverHour' && value === 7) {
          await new Promise<void>(resolve => {
            resolveBeforeDisable = () => {
              void origUpdateField(field, value).then(resolve)
            }
          })
          return
        }
        await origUpdateField(field, value)
      })

      act(() => {
        changeInputValue(rolloverInput, '7')
      })
      await act(async () => {
        rolloverInput.focus()
        rolloverInput.blur()
        await flushMicrotasks()
      })

      const masterToggle = container.querySelector('[data-testid="settings-memory-enabled"]')!
      act(() => {
        masterToggle.click()
      })
      // Immediately reflects pending disable in UI
      expect(rolloverInput.disabled).toBe(true)

      await act(async () => {
        resolveBeforeDisable()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      expect(disableOrderCalls).toEqual([
        ['journalRolloverHour', 7],
        ['enabled', false],
      ])

      // Re-enable for P2-07 cross-remount error retention test
      fieldSpy.mockImplementation(origUpdateField)
      await act(async () => {
        masterToggle.click()
        await flushMicrotasks()
      })

      let rejectWrite!: (err: Error) => void
      fieldSpy.mockImplementation(async () => {
        await new Promise<void>((_, reject) => {
          rejectWrite = reject
        })
      })

      act(() => {
        changeInputValue(rolloverInput, '9')
      })
      await act(async () => {
        rolloverInput.focus()
        rolloverInput.blur()
        await flushMicrotasks()
      })

      // Unmount before write rejects
      act(() => {
        root.render(null)
      })
      await act(async () => {
        rejectWrite(new Error('Disk write failed while away'))
        await flushMicrotasks()
      })

      // Remount and expand Advanced disclosure -> persisted error is still displayed
      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tEn, onSaved, onClearSaved }))
      })
      act(() => {
        container.querySelector('[data-testid="settings-memory-advanced-disclosure"]')!.click()
      })
      const alerts = container.querySelectorAll('[role="alert"]')
      expect(alerts.some(a => a.textContent.includes('Disk write failed while away'))).toBe(true)
    })
  })

  it('[P2-03] preserves newer remote draft edits made while an earlier Apply is in-flight', async () => {
    await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
      const adapter = makeAdapter('default')
      const origUpdate = adapter.memory.updateEmbeddingConfig.bind(adapter.memory)

      let resolveFirstApply!: () => void
      vi.spyOn(adapter.memory, 'updateEmbeddingConfig').mockImplementation(async patch => {
        await new Promise<void>(resolve => {
          resolveFirstApply = () => {
            void origUpdate(patch).then(resolve)
          }
        })
      })

      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tEn }))
      })

      const modeSelect = container.querySelector('[data-testid="settings-embedding-mode"]')!
      act(() => {
        changeSelectValue(modeSelect, 'openai_compatible')
      })

      const modelInput = container.querySelector('[data-testid="settings-embedding-api-model"]')!
      const keyInput = container.querySelector('[data-testid="settings-embedding-apikey"]')!
      act(() => {
        changeInputValue(modelInput, 'text-embedding-3-large')
      })
      act(() => {
        changeInputValue(keyInput, 'sk-first-key')
      })

      const applyBtn = container.querySelector('[data-testid="settings-embedding-remote-save"]')!
      await act(async () => {
        applyBtn.click()
        await flushMicrotasks()
      })

      // Edit model and key while first Apply is still in-flight
      act(() => {
        changeInputValue(modelInput, 'text-embedding-v4-draft')
      })
      act(() => {
        changeInputValue(keyInput, 'sk-second-key')
      })

      // Resolve first Apply -> newer draft MUST remain intact
      await act(async () => {
        resolveFirstApply()
        await flushMicrotasks()
      })

      expect(container.querySelector('[data-testid="settings-embedding-api-model"]')?.value).toBe(
        'text-embedding-v4-draft',
      )
      expect(container.querySelector('[data-testid="settings-embedding-apikey"]')?.value).toBe(
        'sk-second-key',
      )
    })
  })

  it('[P2-05] hides stale coverage and shows idle when embeddingStatus.modelKey reflects an older model on the same backend', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      const origUpdate = adapter.memory.updateEmbeddingConfig.bind(adapter.memory)

      // Update formValues.embedding.localModel while keeping embeddingStatus.modelKey at the old model
      vi.spyOn(adapter.memory, 'updateEmbeddingConfig').mockImplementation(async patch => {
        const beforeStatus = adapter.memory.state.getSnapshot().embeddingStatus
        await origUpdate(patch)
        const snap = adapter.memory.state.getSnapshot()
        if (beforeStatus && snap.embeddingStatus) {
          ;(snap.embeddingStatus as { modelKey?: string }).modelKey =
            'local:Xenova/paraphrase-multilingual-MiniLM-L12-v2'
        }
      })

      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tEn }))
      })

      // Expand local advanced disclosure and change localModel
      act(() => {
        container
          .querySelector('[data-testid="settings-embedding-local-advanced-disclosure"]')!
          .click()
      })

      const localModelInput = container.querySelector(
        '[data-testid="settings-embedding-local-model"]',
      )!
      act(() => {
        changeInputValue(localModelInput, 'Xenova/bge-m3')
      })
      await act(async () => {
        localModelInput.focus()
        localModelInput.blur()
        await flushMicrotasks()
      })

      const statusStrip = container.querySelector('[data-testid="settings-embedding-status"]')!
      expect(statusStrip.textContent).toContain(tEn('settings.memory.embedding.status.idle'))
      expect(statusStrip.textContent).not.toContain(tEn('settings.memory.embedding.status.ready'))
      expect(statusStrip.textContent).not.toContain('Vector coverage')
    })
  })

  it('UX-7.7 R2 regressions (P1-01, P2-01..05, P3-01, P3-04, P3-05): endpoint/key ownership, disable-resume, optimistic maintenance lock, per-target errors, A->B->A filter race, and mixed multi-partner modelKey', async () => {
    // 1. P1-01 & P2-01: Custom Gemini endpoint preserved on model update; cross-origin OpenAI clears key; disable -> remount -> re-enable preserves config & key
    await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
      const adapter = makeAdapter('default')
      await adapter.memory.updateEmbeddingConfig({
        mode: 'gemini',
        apiBaseUrl: 'https://gemini-proxy.internal/v1beta',
        apiModel: 'gemini-custom-v1',
        apiKey: 'secret-gem-1',
      })
      const updateSpy = vi.spyOn(adapter.memory, 'updateEmbeddingConfig')

      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tEn }))
      })
      const modelInput = container.querySelector('[data-testid="settings-embedding-api-model"]')!
      expect(modelInput.value).toBe('gemini-custom-v1')
      act(() => {
        changeInputValue(modelInput, 'gemini-custom-v2')
      })
      await act(async () => {
        container.querySelector('[data-testid="settings-embedding-remote-save"]')!.click()
        await flushMicrotasks()
      })
      const gemPatch = updateSpy.mock.calls.at(-1)?.[0]
      expect(gemPatch).toEqual({
        mode: 'gemini',
        apiProvider: 'gemini',
        apiModel: 'gemini-custom-v2',
      })
      expect(Object.prototype.hasOwnProperty.call(gemPatch, 'apiBaseUrl')).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(gemPatch, 'apiKey')).toBe(false)

      // Pause via disabled -> unmount -> remount -> re-select gemini -> Apply preserves custom model & omits apiKey/apiBaseUrl
      const modeSelect = container.querySelector('[data-testid="settings-embedding-mode"]')!
      await act(async () => {
        changeSelectValue(modeSelect, 'disabled')
        await flushMicrotasks()
      })
      act(() => {
        root.render(null)
      })
      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tEn }))
      })
      const remountedSelect = container.querySelector('[data-testid="settings-embedding-mode"]')!
      act(() => {
        changeSelectValue(remountedSelect, 'gemini')
      })
      expect(
        container.querySelector('[data-testid="settings-embedding-api-model"]')?.value,
      ).toBe('gemini-custom-v2')
      await act(async () => {
        container.querySelector('[data-testid="settings-embedding-remote-save"]')!.click()
        await flushMicrotasks()
      })
      const resumePatch = updateSpy.mock.calls.at(-1)?.[0]
      expect(resumePatch).toEqual({
        mode: 'gemini',
        apiProvider: 'gemini',
        apiModel: 'gemini-custom-v2',
      })

      // Cross-origin OpenAI-compatible switch with blank key clears stale key explicitly
      act(() => {
        changeSelectValue(remountedSelect, 'openai_compatible')
      })
      const baseUrlInput = container.querySelector(
        '[data-testid="settings-embedding-api-base-url"]',
      )!
      act(() => {
        changeInputValue(baseUrlInput, 'https://provider-a.example/v1')
      })
      await act(async () => {
        container.querySelector('[data-testid="settings-embedding-remote-save"]')!.click()
        await flushMicrotasks()
      })
      act(() => {
        changeInputValue(baseUrlInput, 'https://provider-b.example/v1')
      })
      await act(async () => {
        container.querySelector('[data-testid="settings-embedding-remote-save"]')!.click()
        await flushMicrotasks()
      })
      expect(updateSpy.mock.calls.at(-1)?.[0]).toMatchObject({
        mode: 'openai_compatible',
        apiBaseUrl: 'https://provider-b.example/v1',
        apiKey: '',
      })
    })

    // 2. P2-02 (optimistic master disable locks maintenance) + P2-03 (per-target error isolation) + P2-04 (A->B->A filter race)
    await withMountedDom(async ({ container, root, changeSelectValue }) => {
      const adapter = makeAdapter('default')
      const origUpdateField = adapter.memory.updateMemoryField.bind(adapter.memory)

      // P2-03: embeddingMode failure survives an unrelated toggle succeeding
      vi.spyOn(adapter.memory, 'updateEmbeddingConfig').mockRejectedValueOnce(
        new Error('Disable embedding failed'),
      )
      let resolveDisable!: () => void
      vi.spyOn(adapter.memory, 'updateMemoryField').mockImplementation(async (field, val) => {
        if (field === 'enabled' && val === false) {
          await new Promise<void>(resolve => {
            resolveDisable = () => {
              void origUpdateField(field, val).then(resolve)
            }
          })
          return
        }
        await origUpdateField(field, val)
      })

      let resolveErrorFilter!: (val: unknown) => void
      vi.spyOn(adapter.memory, 'readDiagnosticTraces').mockImplementation(async opts => {
        if (opts?.kind === 'error') {
          return new Promise(resolve => {
            resolveErrorFilter = resolve
          }) as never
        }
        return [
          {
            ts: '2026-12-23T21:00:00Z',
            kind: 'recall',
            action: 'recall_context',
            outcome: 'completed',
            queryPreview: 'cached-all-entry',
          },
        ]
      })

      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tEn }))
      })

      // Trigger embeddingMode failure, then succeed on an unrelated toggle -> error must stay visible!
      const modeSelect = container.querySelector('[data-testid="settings-embedding-mode"]')!
      await act(async () => {
        changeSelectValue(modeSelect, 'disabled')
        await flushMicrotasks()
      })
      expect(container.textContent).toContain('Disable embedding failed')

      await act(async () => {
        container.querySelector('[data-segment-value="readonly"]')!.click()
        await flushMicrotasks()
      })
      expect(container.textContent).toContain('Disable embedding failed')

      // Expand maintenance & traces -> A ('all') loads, switch to B ('error', pending), switch back to A ('all')
      await act(async () => {
        container.querySelector('[data-testid="settings-memory-maintenance-disclosure"]')!.click()
        await flushMicrotasks()
      })
      await act(async () => {
        container.querySelector('[data-testid="maintenance-traces-disclosure"]')!.click()
        await flushMicrotasks()
      })
      expect(container.textContent).toContain('cached-all-entry')

      act(() => {
        container.querySelector('[data-segment-value="error"]')!.click()
      })
      await act(async () => {
        await flushMicrotasks()
      })
      await act(async () => {
        container.querySelector('[data-segment-value="all"]')!.click()
        await flushMicrotasks()
      })
      // Late B response resolves -> MUST be ignored, cached A entry stays intact!
      await act(async () => {
        resolveErrorFilter([
          {
            ts: '2026-12-23T21:01:00Z',
            kind: 'error',
            action: 'run_dreaming',
            outcome: 'failed',
            queryPreview: 'late-error-entry',
          },
        ])
        await flushMicrotasks()
      })
      expect(container.textContent).toContain('cached-all-entry')
      expect(container.textContent).not.toContain('late-error-entry')

      // P2-02: Click master toggle OFF (deferred) -> maintenance Run Dreaming button disables IMMEDIATELY
      await act(async () => {
        container.querySelector('[data-testid="settings-memory-enabled"]')!.click()
        await flushMicrotasks()
      })
      expect(
        (container.querySelector('[data-testid="maintenance-run-dreaming-btn"]') as { disabled?: boolean })
          ?.disabled,
      ).toBe(true)
      await act(async () => {
        resolveDisable()
        await flushMicrotasks()
      })
    })

    // 3. P2-05: Multi-partner mixed modelKey withholds global ready/coverage
    const mixedSnap = {
      revision: 4,
      enabled: true,
      defaultAgentId: 'a',
      agents: {
        a: {
          agentId: 'a',
          indexStats: { activeItemCount: 2, sharedFactCount: 0 },
          embeddingStatus: {
            mode: 'openai_compatible' as const,
            modelKey: 'openai:https://api.openai.com/v1:model-b',
            state: 'ready' as const,
            activeCount: 2,
            vectorizedCount: 0,
            coverageRatio: 0,
          },
        },
        b: {
          agentId: 'b',
          indexStats: { activeItemCount: 8, sharedFactCount: 0 },
          embeddingStatus: {
            mode: 'openai_compatible' as const,
            modelKey: 'openai:https://api.openai.com/v1:model-a',
            state: 'ready' as const,
            activeCount: 8,
            vectorizedCount: 8,
            coverageRatio: 1,
          },
        },
      },
    }
    const mixedLive = createLiveSettingsAdapter({
      ctx: {
        get(name: string) {
          if (name === 'apsisMemoryClient') {
            return { store: { getSnapshot: () => mixedSnap, subscribe: () => () => {} } }
          }
          return undefined
        },
      },
    })
    try {
      const emb = mixedLive.memory.state.getSnapshot().embeddingStatus
      expect(emb?.state).toBe('idle')
      expect(emb?.mixedModelKeys).toBe(true)
      expect(emb?.vectorizedCount).toBe(0)
    } finally {
      mixedLive.dispose()
    }

    // 4. P3-05: Searching 'organizer' hits Models nav, not Memory nav
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      act(() => {
        root.render(createElement(ApsisSettingsPage, { adapter }))
      })
      const searchInput = container.querySelector('[data-testid="settings-nav-search"]')!
      act(() => {
        changeInputValue(searchInput, 'organizer')
      })
      expect(container.querySelector('[data-testid="settings-nav-models"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="settings-nav-memory"]')).toBeNull()
    })

    // 5. R3 P1-01 & P2-01 & P2-03: Explicit persisted apiProvider survives fresh adapter restart
    // (OpenAI relay using 'google/gemini-embedding-001' resets apiBaseUrl when switching to Gemini;
    // default OpenAI survives disabled+restart without wiping apiKey; in-flight cross-provider Apply + Disable never leaks draft).
    await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
      // Simulate fresh adapter after restart: disabled OpenAI relay whose model name contains 'gemini'
      const relayRestartAdapter = makeAdapter('default')
      await relayRestartAdapter.memory.updateEmbeddingConfig({
        mode: 'disabled',
        apiProvider: 'openai_compatible',
        apiBaseUrl: 'https://relay.example/v1',
        apiModel: 'google/gemini-embedding-001',
      })
      const relaySpy = vi.spyOn(relayRestartAdapter.memory, 'updateEmbeddingConfig')
      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter: relayRestartAdapter, t: tEn }))
      })
      const sel1 = container.querySelector('[data-testid="settings-embedding-mode"]')!
      act(() => {
        changeSelectValue(sel1, 'gemini')
      })
      act(() => {
        changeInputValue(
          container.querySelector('[data-testid="settings-embedding-apikey"]')!,
          'AIza-new-key',
        )
      })
      await act(async () => {
        container.querySelector('[data-testid="settings-embedding-remote-save"]')!.click()
        await flushMicrotasks()
      })
      expect(relaySpy.mock.calls.at(-1)?.[0]).toEqual({
        mode: 'gemini',
        apiProvider: 'gemini',
        apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiModel: 'gemini-embedding-001',
        apiKey: 'AIza-new-key',
      })

      // Simulate fresh adapter after restart: default OpenAI config paused via disabled -> resume omits apiKey
      const defaultOpenAiRestart = makeAdapter('default')
      await defaultOpenAiRestart.memory.updateEmbeddingConfig({
        mode: 'disabled',
        apiProvider: 'openai_compatible',
        apiBaseUrl: 'https://api.openai.com/v1',
        apiModel: 'text-embedding-3-small',
      })
      const openAiSpy = vi.spyOn(defaultOpenAiRestart.memory, 'updateEmbeddingConfig')
      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter: defaultOpenAiRestart, t: tEn }))
      })
      act(() => {
        changeSelectValue(
          container.querySelector('[data-testid="settings-embedding-mode"]')!,
          'openai_compatible',
        )
      })
      await act(async () => {
        container.querySelector('[data-testid="settings-embedding-remote-save"]')!.click()
        await flushMicrotasks()
      })
      const resumeDefaultPatch = openAiSpy.mock.calls.at(-1)?.[0]
      expect(resumeDefaultPatch).toEqual({
        mode: 'openai_compatible',
        apiProvider: 'openai_compatible',
        apiBaseUrl: 'https://api.openai.com/v1',
        apiModel: 'text-embedding-3-small',
      })
      expect(Object.prototype.hasOwnProperty.call(resumeDefaultPatch, 'apiKey')).toBe(false)

      // P2-03: In-flight cross-provider Apply (custom OpenAI -> Gemini) followed immediately by Disable does NOT overwrite OpenAI draft
      const raceAdapter = makeAdapter('default')
      await raceAdapter.memory.updateEmbeddingConfig({
        mode: 'openai_compatible',
        apiProvider: 'openai_compatible',
        apiBaseUrl: 'https://my-openai.example/v1',
        apiModel: 'my-embed-v1',
      })
      const origRaceUpdate = raceAdapter.memory.updateEmbeddingConfig.bind(raceAdapter.memory)
      let resolveGemApply!: () => void
      vi.spyOn(raceAdapter.memory, 'updateEmbeddingConfig').mockImplementation(async patch => {
        if (patch.mode === 'gemini') {
          await new Promise<void>(resolve => {
            resolveGemApply = () => {
              void origRaceUpdate(patch).then(resolve)
            }
          })
          return
        }
        await origRaceUpdate(patch)
      })
      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter: raceAdapter, t: tEn }))
      })
      const raceSel = container.querySelector('[data-testid="settings-embedding-mode"]')!
      act(() => {
        changeSelectValue(raceSel, 'gemini')
      })
      await act(async () => {
        container.querySelector('[data-testid="settings-embedding-remote-save"]')!.click()
        await flushMicrotasks()
      })
      await act(async () => {
        changeSelectValue(raceSel, 'disabled')
        await flushMicrotasks()
      })
      await act(async () => {
        resolveGemApply()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      act(() => {
        changeSelectValue(raceSel, 'openai_compatible')
      })
      expect(
        container.querySelector('[data-testid="settings-embedding-api-base-url"]')?.value,
      ).toBe('https://my-openai.example/v1')
      expect(container.querySelector('[data-testid="settings-embedding-api-model"]')?.value).toBe(
        'my-embed-v1',
      )

      // R4 P2-01: Legacy untagged OpenAI -> cross-provider Gemini Apply fails -> queued Disable still tags apiProvider from live committed snapshot
      const legacyFailAdapter = makeAdapter('default')
      await legacyFailAdapter.memory.updateEmbeddingConfig({
        mode: 'openai_compatible',
        apiProvider: '',
        apiBaseUrl: 'https://legacy-openai.example/v1',
        apiModel: 'legacy-embed-v1',
      })
      const origLegacyUpdate = legacyFailAdapter.memory.updateEmbeddingConfig.bind(
        legacyFailAdapter.memory,
      )
      let rejectLegacyGem!: (err: Error) => void
      const legacySpy = vi
        .spyOn(legacyFailAdapter.memory, 'updateEmbeddingConfig')
        .mockImplementation(async patch => {
          if (patch.mode === 'gemini') {
            await new Promise<void>((_, reject) => {
              rejectLegacyGem = reject
            })
            return
          }
          await origLegacyUpdate(patch)
        })
      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter: legacyFailAdapter, t: tEn }))
      })
      const legSel = container.querySelector('[data-testid="settings-embedding-mode"]')!
      act(() => {
        changeSelectValue(legSel, 'gemini')
      })
      await act(async () => {
        container.querySelector('[data-testid="settings-embedding-remote-save"]')!.click()
        await flushMicrotasks()
      })
      await act(async () => {
        changeSelectValue(legSel, 'disabled')
        await flushMicrotasks()
      })
      await act(async () => {
        rejectLegacyGem(new Error('Gemini save failed'))
        await flushMicrotasks()
        await flushMicrotasks()
      })
      expect(legacySpy.mock.calls.at(-1)?.[0]).toEqual({
        mode: 'disabled',
        apiProvider: 'openai_compatible',
      })
      expect(legacyFailAdapter.memory.state.getSnapshot().formValues.embedding.apiProvider).toBe(
        'openai_compatible',
      )
    })
  })

  it('[P2-14b] does not report Copied when navigator.clipboard.writeText is absent or rejects, and confirms only on success', async () => {
    const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const setNavigatorClipboard = (clipboard: unknown) => {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: clipboard === undefined ? {} : { clipboard },
      })
    }

    try {
      await withMountedDom(async ({ container, root }) => {
        const adapter = makeAdapter('default')

        act(() => {
          root.render(createElement(MemoryDefaultsSection, { adapter, t: tEn }))
        })

        // Expand Advanced disclosure to access read-only storage path copy buttons
        act(() => {
          container.querySelector('[data-testid="settings-memory-advanced-disclosure"]')!.click()
        })

        const copyRootBtn = container.querySelector('[data-testid="settings-memory-copy-root"]')!
        expect(copyRootBtn.textContent).toBe(tEn('settings.memory.paths.copyPath'))

        // 1. Missing clipboard API -> stays "Copy path", NEVER switches to "Copied"
        setNavigatorClipboard(undefined)
        await act(async () => {
          copyRootBtn.click()
          await flushMicrotasks()
        })
        expect(copyRootBtn.textContent).toBe(tEn('settings.memory.paths.copyPath'))

        // 2. Rejected writeText -> stays "Copy path", NEVER switches to "Copied"
        const writeReject = vi.fn().mockRejectedValueOnce(new Error('Clipboard permission denied'))
        setNavigatorClipboard({ writeText: writeReject })
        await act(async () => {
          copyRootBtn.click()
          await flushMicrotasks()
        })
        expect(writeReject).toHaveBeenCalledWith('~/.apsis/memory')
        expect(copyRootBtn.textContent).toBe(tEn('settings.memory.paths.copyPath'))

        // 3. Resolved writeText -> switches to "Copied"
        const writeResolve = vi.fn().mockResolvedValueOnce(undefined)
        setNavigatorClipboard({ writeText: writeResolve })
        await act(async () => {
          copyRootBtn.click()
          await flushMicrotasks()
        })
        expect(writeResolve).toHaveBeenCalledWith('~/.apsis/memory')
        expect(copyRootBtn.textContent).toBe(tEn('chat.message.copied'))

        // 4. Clicking the path link invokes POST /api/apsis/core-infra/open-directory
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
        try {
          const rootPathBtn = container.querySelector('[data-testid="settings-memory-root-dir"]')!
          expect(rootPathBtn.tagName).toBe('BUTTON')
          await act(async () => {
            rootPathBtn.click()
            await flushMicrotasks()
          })
          expect(fetchSpy).toHaveBeenCalledWith(
            '/api/apsis/core-infra/open-directory',
            expect.objectContaining({
              method: 'POST',
              body: JSON.stringify({ path: '~/.apsis/memory' }),
            }),
          )
        } finally {
          fetchSpy.mockRestore()
        }

        // 5. Maintenance panel: Target Partner uses h3 card title; disabled Replace import button stays neutral until directory is provided
        await act(async () => {
          container.querySelector('[data-testid="settings-memory-maintenance-disclosure"]')!.click()
          await flushMicrotasks()
        })
        const maintPanel = container.querySelector('[data-testid="settings-memory-maintenance-panel"]')!
        const headings = maintPanel.querySelectorAll('h3').map(h => h.textContent)
        expect(headings).toContain(tEn('settings.memory.maintenance.targetPartner'))
        expect(headings).toContain(tEn('settings.memory.maintenance.dreamingTitle'))

        const bundleCard = maintPanel.querySelector('[data-testid="maintenance-bundle-card"]')!
        const replaceBtn = bundleCard.querySelector('[data-segment-value="replace"]')!
        act(() => {
          replaceBtn.click()
        })
        const importSubmit = bundleCard.querySelector('[data-testid="bundle-import-submit-btn"]')!
        expect(importSubmit.disabled).toBe(true)
        expect(importSubmit.className).not.toContain('buttonDanger')
      })
    } finally {
      if (navDesc) {
        Object.defineProperty(globalThis, 'navigator', navDesc)
      } else {
        delete (globalThis as Record<string, unknown>).navigator
      }
    }
  })

  it('W-09 / UX-7.1: renders single-row auto-compaction slider + linked number input (15%–85%, default 30%) in GeneralSection, commits once on release, and resets to 30%', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      const updateSpy = vi.spyOn(adapter.memory, 'updateCompactionThresholdRatio')
      const onSaved = vi.fn()

      act(() => {
        root.render(createElement(GeneralSection, { adapter, t: tZh, onSaved }))
      })

      const row = container.querySelector('[data-testid="settings-memory-compaction"]')!
      expect(row).not.toBeNull()
      expect(row.textContent).not.toContain(tZh('settings.memory.compaction.rangeHint'))

      const slider = container.querySelector('[data-testid="settings-compaction-threshold-slider"]')!
      const numInput = container.querySelector('[data-testid="settings-compaction-threshold-input"]')!
      expect(slider).not.toBeNull()
      expect(numInput).not.toBeNull()
      expect(slider.getAttribute('min')).toBe('15')
      expect(slider.getAttribute('max')).toBe('85')
      expect(slider.value).toBe('30')
      expect(numInput.value).toBe('30')

      const resetBtn = container.querySelector('[data-testid="settings-compaction-reset-default"]')!
      expect(resetBtn).not.toBeNull()
      expect(resetBtn.disabled).toBe(true)

      // Dragging updates local preview & linked number input WITHOUT spamming backend writes
      act(() => {
        changeInputValue(slider, '55')
      })
      expect(slider.value).toBe('55')
      expect(numInput.value).toBe('55')
      expect(updateSpy).not.toHaveBeenCalled()

      // Releasing pointer + mouseup + blur commits ONCE with 0.55 and fires onSaved
      await act(async () => {
        slider.dispatchEvent(createFakeEvent('pointerup', { bubbles: true }))
        slider.dispatchEvent(createFakeEvent('mouseup', { bubbles: true }))
        slider.dispatchEvent(createFakeEvent('blur', { bubbles: false }))
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledTimes(1)
      expect(updateSpy).toHaveBeenLastCalledWith(0.55)
      expect(adapter.memory.state.getSnapshot().autoCompactionThresholdRatio).toBe(0.55)
      expect(resetBtn.disabled).toBe(false)
      expect(onSaved).toHaveBeenCalledTimes(1)

      // Clicking "Reset default" restores 0.3 and syncs both slider and number input
      await act(async () => {
        resetBtn.click()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledTimes(2)
      expect(updateSpy).toHaveBeenLastCalledWith(0.3)
      expect(adapter.memory.state.getSnapshot().autoCompactionThresholdRatio).toBe(0.3)
      expect(slider.value).toBe('30')
      expect(numInput.value).toBe('30')
      expect(resetBtn.disabled).toBe(true)
      expect(onSaved).toHaveBeenCalledTimes(2)

      // #14: On save failure after another tab synced 60%, rollback preserves authoritative 60% (never stale 30%) and does NOT fire onSaved
      const originalUpdate = adapter.memory.updateCompactionThresholdRatio.bind(adapter.memory)
      updateSpy.mockImplementationOnce(async () => {
        await originalUpdate(0.6)
        throw new Error('SETTINGS_CONFLICT')
      })
      act(() => {
        changeInputValue(slider, '40')
      })
      await act(async () => {
        slider.dispatchEvent(createFakeEvent('pointerup', { bubbles: true }))
        await flushMicrotasks()
      })
      expect(slider.value).toBe('60')
      expect(numInput.value).toBe('60')
      expect(onSaved).toHaveBeenCalledTimes(2)
    })
  })
})

// ---------------------------------------------------------------------------
// 3. Section 5 — Budget & Background Queue
// ---------------------------------------------------------------------------

describe('Settings Section 5 — BudgetLedgerSection', () => {
  it('renders cumulative KPI strip, Token Activity modes, model/category visual breakdown, account quota labels, and bottom paginated usage records without caps/scheduler', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeAdapter('default')

      act(() => {
        root.render(createElement(BudgetLedgerSection, { adapter, t: tEn }))
      })

      // UX-7.8: Daily auxiliary caps and internal background scheduler cards are removed from Usage page
      expect(container.querySelector('[data-testid="settings-budget-caps"]')).toBeNull()
      expect(container.querySelector('[data-testid="settings-budget-scheduler"]')).toBeNull()

      // Overview card: KPI strip + Token Activity heatmap modes (Daily / Weekly / Cumulative)
      expect(container.querySelector('[data-testid="settings-budget-overview"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="settings-budget-total-cost"]')?.textContent).toBe(
        '$0.0486',
      )
      expect(container.querySelector('[data-testid="settings-budget-activity-mode"]')).not.toBeNull()
      act(() => {
        container.querySelector('[data-testid="settings-budget-activity-tab-weekly"]')!.click()
      })
      act(() => {
        container.querySelector('[data-testid="settings-budget-activity-tab-cumulative"]')!.click()
      })
      act(() => {
        container.querySelector('[data-testid="settings-budget-activity-tab-daily"]')!.click()
      })

      // Breakdown defaults to By Model with color legend & account quota label
      const breakdownTable = container.querySelector('[data-testid="settings-budget-breakdown-table"]')!
      expect(breakdownTable.textContent).toContain('deepseek-official/deepseek-flash')
      expect(breakdownTable.textContent).toContain(tEn('settings.budget.summary.accountQuota'))

      // Switch breakdown pill to By Category
      const byCategoryBtn = container
        .querySelector('[data-testid="settings-budget-breakdown"]')!
        .querySelectorAll('button[role="radio"]')
        .find(b => b.textContent === tEn('settings.budget.breakdown.byCategory'))!
      act(() => {
        byCategoryBtn.click()
      })
      expect(
        container.querySelector('[data-testid="settings-budget-breakdown-table"]')?.textContent,
      ).toContain(tEn('settings.budget.category.memoryDreaming'))
      expect(
        container.querySelector('[data-testid="settings-budget-breakdown-table"]')?.querySelector('[title="memory:dreaming"]'),
      ).not.toBeNull()

      // Paginated usage records live at the bottom with default page size 20
      const recordsTable = container.querySelector('[data-testid="settings-budget-records-table"]')!
      expect(recordsTable.querySelectorAll('tbody tr')).toHaveLength(20)

      const nextBtn = container.querySelector('[data-testid="settings-budget-records-next"]')!
      await act(async () => {
        nextBtn.click()
        await flushMicrotasks()
      })
      expect(adapter.budget.state.getSnapshot().recordsPage.offset).toBe(20)
    })
  })

  it('UX-7.8 Gleam R1/R2 regressions (P2-05..P2-08): preserves in-flight pagination across revision bumps, clears stale page on reset, renders cumulative hitboxes & category legends', async () => {
    await withMountedDom(async ({ container, root }) => {
      const baseAdapter = makeAdapter('default')
      let currentState = baseAdapter.budget.state.getSnapshot()
      const listeners = new Set<() => void>()
      const loadCalls: Array<{ offset: number; limit: number }> = []
      const liveAdapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        budget: {
          ...baseAdapter.budget,
          state: {
            getSnapshot: () => currentState,
            subscribe: listener => {
              listeners.add(listener)
              return () => listeners.delete(listener)
            },
          },
          loadUsageRecords: async (offset = 0, limit = 20) => {
            loadCalls.push({ offset, limit })
            return { ...currentState.recordsPage, offset, limit }
          },
        },
      }

      act(() => {
        root.render(createElement(BudgetLedgerSection, { adapter: liveAdapter, t: tEn }))
      })
      await act(async () => {
        await flushMicrotasks()
      })
      expect(loadCalls).toEqual([{ offset: 0, limit: 20 }])

      // P2-06: Cumulative mode renders transparent hitboxes for hover inspection
      act(() => {
        container.querySelector('[data-testid="settings-budget-activity-tab-cumulative"]')!.click()
      })
      const hitRects = container.querySelectorAll(
        '[data-testid="settings-budget-overview"] svg rect[fill="transparent"]',
      )
      expect(hitRects.length).toBeGreaterThanOrEqual(60)

      // P2-07: Switching to By Category renders localized category legend entries (from daily byCategory)
      const byCategoryBtn = container
        .querySelector('[data-testid="settings-budget-breakdown"]')!
        .querySelectorAll('button[role="radio"]')
        .find(b => b.textContent === tEn('settings.budget.breakdown.byCategory'))!
      act(() => {
        byCategoryBtn.click()
      })
      const breakdownCard = container.querySelector('[data-testid="settings-budget-breakdown"]')!
      expect(breakdownCard.textContent).toContain(tEn('settings.budget.category.memoryCompaction'))
      expect(breakdownCard.textContent).toContain(tEn('settings.budget.category.memoryDreaming'))

      // R2 P2-05: Clicking Next (offset=20) while response is still pending, followed by a background
      // usage.revision bump, MUST reload offset=20 and NEVER regress back to offset=0!
      act(() => {
        container.querySelector('[data-testid="settings-budget-records-next"]')!.click()
      })
      expect(loadCalls.at(-1)).toEqual({ offset: 20, limit: 20 })

      const prevSnap = currentState.snapshot!
      const prevUsage = prevSnap.usage!
      currentState = {
        ...currentState,
        snapshot: {
          ...prevSnap,
          usage: {
            ...prevUsage,
            revision: (prevUsage.revision ?? 0) + 1,
          },
        },
      }
      await act(async () => {
        for (const fn of listeners) fn()
        await flushMicrotasks()
      })
      expect(loadCalls.at(-1)).toEqual({ offset: 20, limit: 20 })

      // R2 P2-06: Clearing the ledger (recordCount=0) hides stale records, and a subsequent new record
      // resets pagination cleanly back to offset=0 instead of staying stranded on page 2.
      currentState = {
        ...currentState,
        snapshot: {
          ...prevSnap,
          usage: {
            ...prevUsage,
            revision: (prevUsage.revision ?? 0) + 2,
            recordCount: 0,
            dailyActivity: [],
            byModel: {},
            byCategory: {},
          },
        },
      }
      await act(async () => {
        for (const fn of listeners) fn()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="settings-budget-records-table"]')).toBeNull()

      currentState = {
        ...currentState,
        snapshot: {
          ...prevSnap,
          usage: {
            ...prevUsage,
            revision: (prevUsage.revision ?? 0) + 3,
            recordCount: 1,
          },
        },
      }
      await act(async () => {
        for (const fn of listeners) fn()
        await flushMicrotasks()
      })
      expect(loadCalls.at(-1)).toEqual({ offset: 0, limit: 20 })
    })
  })
})

// ---------------------------------------------------------------------------
// 4. Section 6 — Hotkeys & Desktop
// ---------------------------------------------------------------------------

describe('Settings Section 6 — HotkeysDesktopSection', () => {
  it('formats KeyboardEvents into canonical Electron accelerators cleanly', () => {
    const noopEvent = { preventDefault() {}, stopPropagation() {} }
    expect(
      formatEventToElectronAccelerator(
        { ...noopEvent, key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true },
        'win32',
      ),
    ).toEqual({ accelerator: 'CommandOrControl+Shift+K' })

    expect(
      formatEventToElectronAccelerator(
        { ...noopEvent, key: 's', code: 'KeyS', altKey: true, shiftKey: true },
        'win32',
      ),
    ).toEqual({ accelerator: 'Alt+Shift+S' })

    expect(
      formatEventToElectronAccelerator(
        { ...noopEvent, key: 'a', code: 'KeyA' },
        'win32',
      ),
    ).toEqual({ error: 'need-modifier' })

    expect(
      formatEventToElectronAccelerator(
        { ...noopEvent, key: 'Control', code: 'ControlLeft', ctrlKey: true },
        'win32',
      ),
    ).toEqual({ error: 'modifier-only' })
  })

  it('supports desktop global hotkey recording/disable/reset and degrades gracefully in browser scenario', async () => {
    await withMountedDom(async ({ container, root, dispatchWindowKeyDown }) => {
      // Desktop scenario
      const desktopAdapter = makeAdapter('desktop')
      act(() => {
        root.render(createElement(HotkeysDesktopSection, { adapter: desktopAdapter, t: tEn }))
      })

      const activeStage = container.querySelector('[data-testid="settings-desktop-hotkey-active"]')!
      expect(activeStage).not.toBeNull()
      expect(activeStage.querySelectorAll('kbd').map(k => k.textContent)).toEqual(['Alt', 'Shift', 'S'])

      // Record a new desktop hotkey via real keydown
      act(() => {
        container.querySelector('[data-testid="settings-desktop-hotkey-record-btn"]')!.click()
      })
      expect(container.querySelector('[data-testid="settings-desktop-hotkey-recorder"]')).not.toBeNull()

      await act(async () => {
        dispatchWindowKeyDown({ key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true })
        await flushMicrotasks()
      })
      expect(desktopAdapter.hotkeys.state.getSnapshot().desktopHotkey?.hotkey).toBe(
        'CommandOrControl+Shift+K',
      )

      // Disable global hotkey
      await act(async () => {
        container.querySelector('[data-testid="settings-desktop-hotkey-disable-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(desktopAdapter.hotkeys.state.getSnapshot().desktopHotkey?.hotkey).toBeNull()

      // Reset to default
      await act(async () => {
        container.querySelector('[data-testid="settings-desktop-hotkey-reset-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(desktopAdapter.hotkeys.state.getSnapshot().desktopHotkey?.hotkey).toBe('Alt+Shift+S')

      // Conflict feedback preserves existing hotkey cleanly
      const failSpy = vi.spyOn(desktopAdapter.hotkeys, 'setGlobalHotkey').mockResolvedValueOnce({
        ok: false,
        hotkey: 'Alt+Shift+S',
        registered: true,
        defaultHotkey: 'Alt+Shift+S',
        overriddenByFlag: false,
        platform: 'win32',
        error: 'Hotkey already registered by another app',
      })
      act(() => {
        container.querySelector('[data-testid="settings-desktop-hotkey-record-btn"]')!.click()
      })
      await act(async () => {
        dispatchWindowKeyDown({ key: 'j', code: 'KeyJ', ctrlKey: true, altKey: true })
        await flushMicrotasks()
      })
      expect(failSpy).toHaveBeenCalledWith('CommandOrControl+Alt+J')
      expect(container.textContent).toContain('Hotkey already registered by another app')
      expect(desktopAdapter.hotkeys.state.getSnapshot().desktopHotkey?.hotkey).toBe('Alt+Shift+S')

      // In-app shortcut interactive recorder + reset
      act(() => {
        container.querySelector('[data-testid="settings-shortcut-edit-sidebar.left.toggle"]')!.click()
      })
      await act(async () => {
        dispatchWindowKeyDown({ key: 'l', code: 'KeyL', ctrlKey: true, altKey: true })
        await flushMicrotasks()
      })
      const updatedRow = desktopAdapter.hotkeys.state
        .getSnapshot()
        .catalog.find(r => r.id === 'sidebar.left.toggle')
      expect(updatedRow?.modified).toBe(true)
      expect(updatedRow?.binding).toEqual({ code: 'KeyL', modifiers: ['primary', 'alt'] })

      // Fixed shortcuts card renders read-only bindings
      expect(container.querySelector('[data-testid="settings-fixed-shortcuts-card"]')).not.toBeNull()

      // Clean-mode nullable defaultHotkey renders plain "Reset default" (no parens/hotkey) and disables it while null === null
      const cleanDesktopAdapter = makeAdapter('desktop')
      const cleanHotkeysSnapshot = {
        ...cleanDesktopAdapter.hotkeys.state.getSnapshot(),
        desktopHotkey: {
          hotkey: null,
          registered: false,
          defaultHotkey: null,
          overriddenByFlag: false,
          platform: 'win32',
        },
      }
      cleanDesktopAdapter.hotkeys.state.getSnapshot = () => cleanHotkeysSnapshot
      act(() => {
        root.render(createElement(HotkeysDesktopSection, { adapter: cleanDesktopAdapter, t: tEn }))
      })
      const cleanResetBtnEn = container.querySelector('[data-testid="settings-desktop-hotkey-reset-btn"]')!
      expect(cleanResetBtnEn.textContent).toBe('Reset default')
      expect(cleanResetBtnEn.textContent).not.toContain('(')
      expect(cleanResetBtnEn.textContent).not.toContain('Alt+Shift+S')
      expect(cleanResetBtnEn.disabled).toBe(true)

      act(() => {
        root.render(createElement(HotkeysDesktopSection, { adapter: cleanDesktopAdapter, t: tZh }))
      })
      const cleanResetBtnZh = container.querySelector('[data-testid="settings-desktop-hotkey-reset-btn"]')!
      expect(cleanResetBtnZh.textContent).toBe('恢复默认')
      expect(cleanResetBtnZh.textContent).not.toContain('(')
      expect(cleanResetBtnZh.textContent).not.toContain('Alt+Shift+S')
      expect(cleanResetBtnZh.disabled).toBe(true)

      // Browser scenario: calm read-only hint with zero misleading default hotkey preview
      const browserAdapter = makeAdapter('browser')
      act(() => {
        root.render(createElement(HotkeysDesktopSection, { adapter: browserAdapter, t: tEn }))
      })
      const browserFallback = container.querySelector(
        '[data-testid="settings-desktop-hotkey-browser-fallback"]',
      )
      expect(browserFallback).not.toBeNull()
      expect(container.querySelector('[data-testid="settings-desktop-hotkey-record-btn"]')).toBeNull()
      expect(browserFallback?.querySelectorAll('kbd')).toHaveLength(0)
      expect(browserFallback?.textContent).not.toContain('Alt+Shift+S')
      expect(browserFallback?.textContent).toContain(tEn('settings.hotkeys.desktop.browserOnlyHint'))
    })
  })

  it('[P2-10b] excludes self-conflict when re-recording own binding, guards unsupported DSH key codes, and surfaces rejected edit Promises inline', async () => {
    expect(isSupportedDshShortcutCode('KeyB')).toBe(true)
    expect(isSupportedDshShortcutCode('Comma')).toBe(true)
    expect(isSupportedDshShortcutCode('F12')).toBe(true)
    expect(isSupportedDshShortcutCode('Home')).toBe(false)
    expect(isSupportedDshShortcutCode('Numpad1')).toBe(false)

    await withMountedDom(async ({ container, root, dispatchWindowKeyDown }) => {
      const adapter = makeAdapter('desktop')
      const setSpy = vi.spyOn(adapter.hotkeys, 'setShortcutBinding')
      vi.spyOn(adapter.hotkeys, 'describeBinding').mockImplementation(binding => {
        if (!binding) return { keys: [], issue: null, conflicts: [] }
        if (binding.code === 'KeyB' && binding.modifiers.includes('primary')) {
          // Simulates DSH Shortcuts returning the command's OWN ID in conflicts
          return { keys: ['Ctrl', 'B'], issue: null, conflicts: ['sidebar.left.toggle'] }
        }
        if (binding.code === 'Comma' && binding.modifiers.includes('primary')) {
          return { keys: ['Ctrl', ','], issue: null, conflicts: ['settings.open'] }
        }
        return { keys: ['Ctrl', 'Alt', 'M'], issue: null, conflicts: [] }
      })

      act(() => {
        root.render(createElement(HotkeysDesktopSection, { adapter, t: tEn }))
      })

      // 1. Re-recording the command's own binding (Ctrl+B) succeeds without self-conflict
      act(() => {
        container.querySelector('[data-testid="settings-shortcut-edit-sidebar.left.toggle"]')!.click()
      })
      await act(async () => {
        dispatchWindowKeyDown({ key: 'b', code: 'KeyB', ctrlKey: true })
        await flushMicrotasks()
      })
      expect(setSpy).toHaveBeenCalledWith('sidebar.left.toggle', {
        code: 'KeyB',
        modifiers: ['primary'],
      })
      expect(
        container.querySelector('[data-apsis-shortcut-row="sidebar.left.toggle"]')?.textContent,
      ).not.toContain('Conflicts with')

      // 2. Pressing an unsupported DSH key code (Home) shows inline error without throwing
      act(() => {
        container.querySelector('[data-testid="settings-shortcut-edit-sidebar.left.toggle"]')!.click()
      })
      await act(async () => {
        dispatchWindowKeyDown({ key: 'Home', code: 'Home', ctrlKey: true })
        await flushMicrotasks()
      })
      expect(
        container.querySelector('[data-apsis-shortcut-row="sidebar.left.toggle"]')?.textContent,
      ).toContain(tEn('settings.hotkeys.inApp.issue.unsupportedKey'))

      // 3. Pressing another command's binding (Ctrl+,) still flags external conflict
      await act(async () => {
        dispatchWindowKeyDown({ key: ',', code: 'Comma', ctrlKey: true })
        await flushMicrotasks()
      })
      expect(
        container.querySelector('[data-apsis-shortcut-row="sidebar.left.toggle"]')?.textContent,
      ).toContain('settings.open')

      // 4. Rejected setShortcutBinding Promise surfaces error inline without unhandled rejection
      setSpy.mockRejectedValueOnce(new Error('Shortcuts IPC write failed'))
      await act(async () => {
        dispatchWindowKeyDown({ key: 'm', code: 'KeyM', ctrlKey: true, altKey: true })
        await flushMicrotasks()
      })
      expect(
        container.querySelector('[data-apsis-shortcut-row="sidebar.left.toggle"]')?.textContent,
      ).toContain('Shortcuts IPC write failed')
    })
  })
})

// ---------------------------------------------------------------------------
// 5. Section 7 — Plugins & Advanced
// ---------------------------------------------------------------------------

describe('Settings Section 7 — RuntimeModulesInventory & SystemSection', () => {
  it('finds System by update and version keywords in both languages', async () => {
    await withMountedDom(({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('desktop')
      act(() => root.render(createElement(ApsisSettingsPage, { adapter })))
      const input = container.querySelector('[data-testid="settings-nav-search"]')!
      for (const query of ['更新', '应用更新', '检查更新', '自动更新', '版本', 'update', 'updates', 'version']) {
        act(() => changeInputValue(input, query))
        expect(container.querySelector('[data-testid="settings-nav-system"]'), query).not.toBeNull()
      }
      expect(tZh('settings.system.subtitle')).toBe('应用更新、代码智能、插件管理、界面模式与诊断入口')
      expect(tEn('settings.system.subtitle')).toBe('Updates, code intelligence, plugins, interface shell, and diagnostics')
    })
  })

  it('reintroduces a repaired update in the same window, but not on an ordinary remount', async () => {
    const bridge: DesktopUpdateBridge = {
      getUpdateState: vi.fn(), onUpdateState: vi.fn(), checkForUpdates: vi.fn(),
      setAutoCheckUpdates: vi.fn(), restartAndInstallUpdate: vi.fn(), openUpdateDownload: vi.fn(),
    }
    vi.stubGlobal('getComputedStyle', () => ({ paddingLeft: '12px' }))
    try {
      await withMountedDom(({ container, root }) => {
        const show = (status: DesktopUpdateStatus) => act(() => {
          const state = { currentVersion: '0.1.0', version: '0.2.0', status, autoCheck: true }
          root.render(status === 'checking' ? null : createElement(UpdateRailButton, {
            key: status, updates: { bridge, state }, t: tZh, activeId: 'home',
            buttonClass: 'rail', buttonRef: null, onOpen: vi.fn(),
          }))
        })
        const pill = () => container.querySelector('[data-apsis-update-pill="ready"]')
        show('ready')
        expect(pill()).not.toBeNull()
        show('checking')
        show('ready')
        expect(pill()).toBeNull()
        show('install-error')
        expect(container.querySelector('[data-apsis-update-card="install-error"]')).not.toBeNull()
        show('checking')
        show('ready')
        expect(pill()).not.toBeNull()
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('filters plugins, toggles non-protected plugins, keeps protected UI shell locked, and fires escape-hatch callbacks', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      const openDocSpy = vi.spyOn(adapter.plugins, 'openSettingsDocument')
      const openClassicSpy = vi.spyOn(adapter.plugins, 'openClassicSettings')

      act(() => {
        root.render(createElement(RuntimeModulesInventory, { adapter, t: tEn }))
      })

      // Protected apsis-ui-shell toggle is disabled (Tier 1 upfront)
      const shellToggle = container.querySelector(
        '[data-testid="settings-plugin-toggle-apsis-ui-shell"]',
      )!
      expect(shellToggle.disabled).toBe(true)

      // Core DSH built-in ui-sidebar-terminal starts tucked inside collapsed disclosure
      expect(
        container.querySelector('[data-testid="settings-plugin-toggle-ui-sidebar-terminal"]'),
      ).toBeNull()
      const builtinDisclosure = container.querySelector(
        '[data-testid="settings-plugins-builtin-disclosure"]',
      )!
      expect(builtinDisclosure).not.toBeNull()
      expect(builtinDisclosure.getAttribute('aria-expanded')).toBe('false')
      act(() => {
        builtinDisclosure.click()
      })
      expect(builtinDisclosure.getAttribute('aria-expanded')).toBe('true')

      // Non-protected built-in plugin toggle works once expanded
      const termToggle = container.querySelector(
        '[data-testid="settings-plugin-toggle-ui-sidebar-terminal"]',
      )!
      expect(termToggle.disabled).toBe(false)
      await act(async () => {
        termToggle.click()
        await flushMicrotasks()
      })
      expect(
        adapter.plugins.state.getSnapshot().plugins.find(p => p.id === 'ui-sidebar-terminal')
          ?.enabled,
      ).toBe(true)

      // Search filters plugin list
      const searchInput = container.querySelector('[data-testid="settings-plugins-search"]')!
      act(() => {
        changeInputValue(searchInput, 'Lounge')
      })
      expect(container.querySelectorAll('[data-apsis-plugin-row]')).toHaveLength(1)

      // Developer tools toggle, Raw Config, and Classic Settings now live in SystemSection
      act(() => {
        root.render(createElement(SystemSection, { adapter, t: tEn }))
      })
      const devToggle = container.querySelector('[data-testid="settings-devtools-toggle"]')!
      await act(async () => {
        devToggle.click()
        await flushMicrotasks()
      })
      expect(adapter.plugins.state.getSnapshot().generalPrefs.developerTools).toBe(true)

      act(() => {
        container.querySelector('[data-testid="settings-open-classic"]')!.click()
      })
      await act(async () => {
        container.querySelector('[data-testid="settings-open-raw-config"]')!.click()
        await flushMicrotasks()
      })
      expect(openDocSpy).toHaveBeenCalledTimes(1)
      expect(openClassicSpy).toHaveBeenCalledTimes(1)

      // UX-7.8 P2-09: SystemSection surfaces LSP refresh error banner even when a stale snapshot is present
      const basePluginsState = adapter.plugins.state.getSnapshot()
      const staleWithErrState = {
        ...basePluginsState,
        lspAutoStatus: 'error' as const,
        lspAutoError: 'LSP snapshot HTTP 503',
        lspAutoAvailable: true,
        lspAutoSnapshot: {
          enabled: true,
          settled: true,
          probeTimeoutMs: 5000,
          activeCount: 1,
          servers: [
            {
              id: 'typescript',
              providerId: 'apsis-auto-typescript',
              status: 'active' as const,
              command: 'vtsls',
              extensions: ['.ts', '.tsx'],
            },
          ],
        },
      }
      const errLspAdapter: ApsisSettingsAdapter = {
        ...adapter,
        plugins: {
          ...adapter.plugins,
          state: {
            getSnapshot: () => staleWithErrState,
            subscribe: () => () => {},
          },
        },
      }
      act(() => {
        root.render(createElement(SystemSection, { adapter: errLspAdapter, t: tEn }))
      })
      const lspCard = container.querySelector('[data-testid="settings-system-lsp-auto"]')!
      expect(lspCard.textContent).toContain('TypeScript / JS')
      expect(lspCard.textContent).toContain('LSP snapshot HTTP 503')
    })
  })

  it('supports Plugins origin classification, segment filters, bounded viewport, and search auto-expansion of built-ins', async () => {
    expect(
      classifyPluginOrigin({
        id: 'apsis-memory',
        moduleName: '@apsis-ai/memory',
        title: 'Apsis Memory',
        enabled: true,
        phase: 'active',
      }),
    ).toBe('apsis')
    expect(
      classifyPluginOrigin({
        id: 'ui-sidebar-terminal',
        moduleName: '@deepseek-ai/dsh-client-ui-sidebar-terminal',
        title: 'Sidebar Terminal',
        enabled: false,
        phase: null,
      }),
    ).toBe('builtin')
    expect(
      classifyPluginOrigin({
        id: 'community-notes',
        moduleName: 'dsh-plugin-community-notes',
        title: 'Community Notes',
        enabled: true,
        phase: 'active',
      }),
    ).toBe('external')

    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')

      act(() => {
        root.render(createElement(RuntimeModulesInventory, { adapter, t: tEn }))
      })

      expect(container.querySelector('[data-testid="settings-plugins-scroll-viewport"]')).not.toBeNull()

      const filterGroup = container.querySelector('[data-testid="settings-plugins-filter"]')!
      expect(filterGroup).not.toBeNull()

      // 'apsis' filter hides built-in disclosure completely
      const apsisFilterBtn = filterGroup.querySelector('[data-segment-value="apsis"]')!
      act(() => {
        apsisFilterBtn.click()
      })
      expect(
        container.querySelector('[data-testid="settings-plugins-builtin-disclosure"]'),
      ).toBeNull()
      expect(container.querySelectorAll('[data-apsis-plugin-row]')).toHaveLength(5)

      // 'disabled' filter has 0 Tier-1 matches -> auto-expands built-ins so ui-sidebar-terminal is immediately reachable
      const disabledFilterBtn = filterGroup.querySelector('[data-segment-value="disabled"]')!
      act(() => {
        disabledFilterBtn.click()
      })
      const disclosureAfterDisabled = container.querySelector(
        '[data-testid="settings-plugins-builtin-disclosure"]',
      )!
      expect(disclosureAfterDisabled.getAttribute('aria-expanded')).toBe('true')
      expect(
        container.querySelector('[data-apsis-plugin-row="ui-sidebar-terminal"]'),
      ).not.toBeNull()

      // Switch back to 'all' -> built-in disclosure returns to collapsed
      const allFilterBtn = filterGroup.querySelector('[data-segment-value="all"]')!
      act(() => {
        allFilterBtn.click()
      })
      expect(
        container
          .querySelector('[data-testid="settings-plugins-builtin-disclosure"]')
          ?.getAttribute('aria-expanded'),
      ).toBe('false')

      // Searching 'terminal' auto-expands built-in disclosure
      const searchInput = container.querySelector('[data-testid="settings-plugins-search"]')!
      act(() => {
        changeInputValue(searchInput, 'terminal')
      })
      expect(
        container
          .querySelector('[data-testid="settings-plugins-builtin-disclosure"]')
          ?.getAttribute('aria-expanded'),
      ).toBe('true')
      expect(
        container.querySelector('[data-apsis-plugin-row="ui-sidebar-terminal"]'),
      ).not.toBeNull()
    })
  })
})

// ---------------------------------------------------------------------------
// 6. Phase 4 Live Polish — Providers Grid/Filter, Top-Right Close & Esc Guard
// ---------------------------------------------------------------------------

describe('Phase 4 Live Polish — Providers compact grid, top-right close × & Escape guard', () => {
  it('partitions configured/custom providers upfront, collapses unconfigured built-ins, and supports search & filter segment', async () => {
    expect(
      isConfiguredOrCustomProvider({
        provider: 'anthropic',
        displayName: 'Anthropic',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'anthropic'],
        active: false,
        configured: false,
        removable: false,
        derivedKeyRef: 'ANTHROPIC_API_KEY',
        keyConfigured: false,
        keyWritable: true,
        models: [],
      }),
    ).toBe(false)
    expect(
      isConfiguredOrCustomProvider({
        provider: 'custom-proxy',
        displayName: 'Custom Proxy',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'custom-proxy'],
        active: false,
        configured: false,
        removable: true,
        derivedKeyRef: 'CUSTOM_PROXY_API_KEY',
        keyConfigured: false,
        keyWritable: true,
        models: [],
      }),
    ).toBe(true)

    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')

      act(() => {
        root.render(createElement(ModelsSection, { adapter, t: tEn }))
      })

      // Configured providers upfront (deepseek-official, openai, google); unconfigured anthropic collapsed
      const configuredGrid = container.querySelector('[data-testid="settings-providers-configured-grid"]')!
      expect(configuredGrid).not.toBeNull()
      expect(configuredGrid.querySelectorAll('[data-apsis-provider-row]')).toHaveLength(3)
      expect(container.querySelector('[data-apsis-provider-row="anthropic"]')).toBeNull()

      const builtinDisclosure = container.querySelector(
        '[data-testid="settings-providers-builtin-disclosure"]',
      )!
      expect(builtinDisclosure).not.toBeNull()
      expect(builtinDisclosure.getAttribute('aria-expanded')).toBe('false')

      // Manual disclosure click reveals unconfigured Anthropic and allows inline expand
      act(() => {
        builtinDisclosure.click()
      })
      expect(builtinDisclosure.getAttribute('aria-expanded')).toBe('true')
      expect(container.querySelector('[data-apsis-provider-row="anthropic"]')).not.toBeNull()
      act(() => {
        container.querySelector('[data-testid="provider-expand-anthropic"]')!.click()
      })
      expect(container.querySelector('[data-testid="provider-editor-anthropic"]')).not.toBeNull()

      // Collapse disclosure again, then search 'anthropic' -> auto-expands built-in disclosure
      act(() => {
        builtinDisclosure.click()
      })
      expect(builtinDisclosure.getAttribute('aria-expanded')).toBe('false')

      const searchInput = container.querySelector('[data-testid="settings-providers-search"]')!
      act(() => {
        changeInputValue(searchInput, 'anthropic')
      })
      expect(
        container
          .querySelector('[data-testid="settings-providers-builtin-disclosure"]')
          ?.getAttribute('aria-expanded'),
      ).toBe('true')
      expect(container.querySelector('[data-apsis-provider-row="anthropic"]')).not.toBeNull()

      // UX-7.4: redundant All/Configured segment filter is removed; clearing search collapses built-in disclosure again
      expect(container.querySelector('[data-testid="settings-providers-filter"]')).toBeNull()
      act(() => {
        changeInputValue(searchInput, '')
      })
      expect(
        container
          .querySelector('[data-testid="settings-providers-builtin-disclosure"]')
          ?.getAttribute('aria-expanded'),
      ).toBe('false')
      expect(
        container.querySelectorAll(
          '[data-testid="settings-providers-configured-grid"] [data-apsis-provider-row]',
        ),
      ).toHaveLength(3)
    })
  })

  it('mounts top-right close × outside nav and closes on Escape while ignoring editable targets, hotkey recorders, and open modals', async () => {
    await withMountedDom(async ({ container, doc, root, dispatchWindowKeyDown }) => {
      const adapter = makeAdapter('desktop')
      const onClose = vi.fn()

      act(() => {
        root.render(
          createElement(ApsisSettingsPage, {
            adapter,
            defaultSection: 'plugins',
            onClose,
            t: tZh,
          }),
        )
      })

      // Close button is top-right outside left navColumn and carries localized tooltip
      const closeBtn = container.querySelector('[data-testid="settings-close-btn"]')!
      expect(closeBtn).not.toBeNull()
      expect(closeBtn.getAttribute('title')).toBe(tZh('settings.backToChat'))
      expect(closeBtn.getAttribute('aria-label')).toBe(tZh('settings.backToChat'))
      expect(
        container.querySelector('[data-apsis-settings-nav]')?.querySelector('[data-testid="settings-close-btn"]'),
      ).toBeNull()

      // 1. Escape while an input is focused must NOT close (plugins deep-link resolves to System; use nav search input)
      const searchInput = container.querySelector('[data-testid="settings-nav-search"]')!
      searchInput.focus()
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape', target: searchInput })
      })
      expect(onClose).not.toHaveBeenCalled()
      searchInput.blur()

      // 2. Escape with modifier must NOT close
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape', ctrlKey: true })
      })
      expect(onClose).not.toHaveBeenCalled()

      // 3. Escape while an open modal dialog exists must NOT close
      const modalEl = doc.createElement('div')
      modalEl.setAttribute('role', 'dialog')
      modalEl.setAttribute('aria-modal', 'true')
      doc.body.appendChild(modalEl)
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(onClose).not.toHaveBeenCalled()
      doc.body.removeChild(modalEl)

      // 4. Escape while recording a hotkey in HotkeysDesktopSection cancels recording and does NOT close Settings
      act(() => {
        container.querySelector('[data-testid="settings-nav-hotkeys"]')!.click()
      })
      act(() => {
        container.querySelector('[data-testid="settings-desktop-hotkey-record-btn"]')!.click()
      })
      expect(
        container.querySelector('[data-testid="settings-desktop-hotkey-recorder"]'),
      ).not.toBeNull()
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(
        container.querySelector('[data-testid="settings-desktop-hotkey-recorder"]'),
      ).toBeNull()
      expect(onClose).not.toHaveBeenCalled()

      // 5. Escape at idle closes Settings cleanly
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })

  it('[P2-09] keeps unsaved baseURL draft intact when saving an API key promotes an expanded built-in provider', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')

      act(() => {
        root.render(createElement(ModelsSection, { adapter, t: tEn }))
      })

      // Expand built-in disclosure and expand unconfigured 'anthropic'
      const builtinDisclosure = container.querySelector(
        '[data-testid="settings-providers-builtin-disclosure"]',
      )!
      act(() => {
        builtinDisclosure.click()
      })
      act(() => {
        container.querySelector('[data-testid="provider-expand-anthropic"]')!.click()
      })

      const editor = container.querySelector('[data-testid="provider-editor-anthropic"]')!
      expect(editor).not.toBeNull()

      // Enter unsaved draft baseURL + API key
      const baseUrlInput = editor.querySelector('input[type="url"]')!
      const apiKeyInput = editor.querySelector('input[type="password"]')!
      const saveKeyBtn = editor
        .querySelectorAll('button')
        .find(b => b.textContent === tEn('settings.models.providers.saveKey'))!

      act(() => {
        changeInputValue(baseUrlInput, 'https://proxy.anthropic.example/v1')
        changeInputValue(apiKeyInput, 'sk-ant-test-secret-9999')
      })
      expect(baseUrlInput.value).toBe('https://proxy.anthropic.example/v1')

      // Save API key -> store marks anthropic as keyConfigured: true, active: true
      await act(async () => {
        saveKeyBtn.click()
        await flushMicrotasks()
      })
      expect(
        adapter.models.state.getSnapshot().providers.find(p => p.provider === 'anthropic')
          ?.keyConfigured,
      ).toBe(true)

      // ProviderRowEditor MUST remain mounted in the built-in grid with the unsaved baseURL draft intact!
      const editorAfterSaveKey = container.querySelector(
        '[data-testid="settings-providers-builtin-grid"] [data-testid="provider-editor-anthropic"]',
      )
      expect(editorAfterSaveKey).not.toBeNull()
      expect(editorAfterSaveKey?.querySelector('input[type="url"]')?.value).toBe(
        'https://proxy.anthropic.example/v1',
      )

      // Collapsing the card unpins it and promotes anthropic cleanly into the configured grid
      act(() => {
        container.querySelector('[data-testid="provider-expand-anthropic"]')!.click()
      })
      expect(
        container.querySelector(
          '[data-testid="settings-providers-configured-grid"] [data-apsis-provider-row="anthropic"]',
        ),
      ).not.toBeNull()
      expect(
        container.querySelector('[data-testid="settings-providers-builtin-disclosure"]'),
      ).toBeNull()
    })
  })

  it('[P2-10] ignores Escape dispatched inside Dockkit floating windows or rightbar panels', async () => {
    await withMountedDom(async ({ doc, root, dispatchWindowKeyDown }) => {
      const adapter = makeAdapter('desktop')
      const onClose = vi.fn()

      act(() => {
        root.render(
          createElement(ApsisSettingsPage, {
            adapter,
            defaultSection: 'plugins',
            onClose,
            t: tEn,
          }),
        )
      })

      // 1. Escape on a button inside [data-dockkit-float] MUST NOT close Settings
      const floatHost = doc.createElement('div')
      floatHost.setAttribute('data-dockkit-float', '')
      const floatBtn = doc.createElement('button')
      floatBtn.textContent = 'Floating Terminal Action'
      floatHost.appendChild(floatBtn)
      doc.body.appendChild(floatHost)

      floatBtn.focus()
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape', target: floatBtn })
      })
      expect(onClose).not.toHaveBeenCalled()

      // Even if event.target is window/body while document.activeElement sits inside [data-dockkit-float]
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape', target: doc.body })
      })
      expect(onClose).not.toHaveBeenCalled()
      floatBtn.blur()
      doc.body.removeChild(floatHost)

      // 2. Escape inside [data-apsis-slot="rightbar"] MUST NOT close Settings
      const rightbarHost = doc.createElement('aside')
      rightbarHost.setAttribute('data-apsis-slot', 'rightbar')
      const rightbarBtn = doc.createElement('button')
      rightbarBtn.textContent = 'Rightbar Action'
      rightbarHost.appendChild(rightbarBtn)
      doc.body.appendChild(rightbarHost)

      rightbarBtn.focus()
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape', target: rightbarBtn })
      })
      expect(onClose).not.toHaveBeenCalled()
      rightbarBtn.blur()
      doc.body.removeChild(rightbarHost)

      // 3. Clean Escape outside external surfaces still closes Settings
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })

  it('maintains 1:1 ZH/EN parity and strictly neutral wording across the entire shell i18n catalog', () => {
    const zhKeys = Object.keys(APSIS_SHELL_ZH) as ApsisShellLocaleKey[]
    const enKeys = Object.keys(APSIS_SHELL_EN) as ApsisShellLocaleKey[]
    expect(zhKeys).toEqual(enKeys)

    const forbidden = /洛洛|Liora|澄澄|Clair|团子|恋人|陪伴/i
    for (const key of zhKeys) {
      expect(APSIS_SHELL_ZH[key].trim().length, `empty ZH ${key}`).toBeGreaterThan(0)
      expect(APSIS_SHELL_EN[key].trim().length, `empty EN ${key}`).toBeGreaterThan(0)
      expect(APSIS_SHELL_ZH[key], `forbidden ZH ${key}`).not.toMatch(forbidden)
      expect(APSIS_SHELL_EN[key], `forbidden EN ${key}`).not.toMatch(forbidden)
    }

    // Spot-check key global renames
    expect(APSIS_SHELL_ZH['rail.memory']).toBe('伙伴')
    expect(APSIS_SHELL_EN['rail.memory']).toBe('Partners')
    expect(APSIS_SHELL_ZH['memoryPage.tab.profile']).toBe('档案')
    expect(APSIS_SHELL_EN['memoryPage.tab.profile']).toBe('Profile')
    expect(APSIS_SHELL_ZH['memoryPage.tab.settings']).toBe('设定')
    expect(APSIS_SHELL_EN['memoryPage.tab.settings']).toBe('Settings')
    expect(APSIS_SHELL_ZH['memoryPage.nav.shared']).toBe('公共记忆')
    expect(APSIS_SHELL_EN['memoryPage.nav.shared']).toBe('Shared Memory')
    expect(APSIS_SHELL_ZH['memoryPage.nav.createAgent']).toBe('添加伙伴')
    expect(APSIS_SHELL_EN['memoryPage.nav.createAgent']).toBe('Add partner')
  })

  it('compacts long masked API keys, hides discovery on llm-deepseek, deduplicates shadowed deepseek clone, and exposes one-click enable for env-detected providers', async () => {
    expect(
      formatCompactMaskedKey(
        'sk-or-v1•••••••••••••••••••••••••••••••••••••••••••••••••••••••3d73',
      ),
    ).toBe('sk-or-v1••••3d73')
    expect(formatCompactMaskedKey('sk-0020c•••••••••••••••••••••••••••••d38e')).toBe(
      'sk-0020c••••d38e',
    )

    const officialDeepSeek = {
      provider: 'deepseek-official',
      displayName: 'DeepSeek',
      settingsNs: 'llm-deepseek',
      settingsPath: [] as readonly string[],
      active: true,
      configured: true,
      removable: false,
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      derivedKeyRef: 'DEEPSEEK_API_KEY',
      keyConfigured: false,
      keyWritable: true,
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
      catalogModelCount: 2,
    }
    const dormantPiAiDeepSeek = {
      provider: 'deepseek',
      displayName: 'deepseek',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'deepseek'] as readonly string[],
      active: false,
      configured: false,
      removable: false,
      declared: false,
      nativeAuthEnv: ['DEEPSEEK_API_KEY'],
      derivedKeyRef: 'DEEPSEEK_API_KEY',
      keyConfigured: true,
      keySource: 'file',
      keyMasked: 'sk-0020c•••••••••••••••••••••••••••••d38e',
      keyWritable: true,
      models: [],
    }
    const dormantEnvOpenRouter = {
      provider: 'openrouter',
      displayName: 'openrouter',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'openrouter'] as readonly string[],
      active: false,
      configured: false,
      removable: false,
      declared: false,
      nativeAuthEnv: ['OPENROUTER_API_KEY'],
      derivedKeyRef: 'OPENROUTER_API_KEY',
      keyConfigured: true,
      keySource: 'env',
      keyWritable: true,
      models: [],
      catalogModelCount: 240,
    }
    const rows = [officialDeepSeek, dormantPiAiDeepSeek, dormantEnvOpenRouter]
    expect(isShadowedByActiveOfficialProvider(dormantPiAiDeepSeek, rows)).toBe(true)
    expect(isShadowedByActiveOfficialProvider(dormantEnvOpenRouter, rows)).toBe(false)

    await withMountedDom(async ({ container, root }) => {
      const baseAdapter = makeAdapter('default')
      const saveProviderConfig = vi.fn(async () => {})
      const customState = {
        ...baseAdapter.models.state.getSnapshot(),
        providers: rows,
      }
      const adapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: {
            getSnapshot: () => customState,
            subscribe: () => () => {},
          },
          saveProviderConfig,
        },
      }

      act(() => {
        root.render(createElement(ModelsSection, { adapter, t: tZh }))
      })

      // Top grid contains deepseek-official + openrouter, NOT shadowed pi-ai `deepseek` clone
      const configuredGrid = container.querySelector(
        '[data-testid="settings-providers-configured-grid"]',
      )!
      expect(
        configuredGrid.querySelector('[data-apsis-provider-row="deepseek-official"]'),
      ).not.toBeNull()
      expect(
        configuredGrid.querySelector('[data-apsis-provider-row="openrouter"]'),
      ).not.toBeNull()
      expect(configuredGrid.querySelector('[data-apsis-provider-row="deepseek"]')).toBeNull()

      // Active deepseek-official without key shows "待配置密钥" (not "已就绪")
      const dsCard = configuredGrid.querySelector('[data-apsis-provider-row="deepseek-official"]')!
      expect(dsCard.textContent).toContain(tZh('settings.models.providers.statusNeedsKey'))
      expect(dsCard.textContent).not.toContain(tZh('settings.models.providers.statusActive'))

      // Expanding deepseek-official MUST NOT render "探测模型" (llm-deepseek has no discovery)
      act(() => {
        dsCard.querySelector('[data-testid="provider-expand-deepseek-official"]')!.click()
      })
      expect(
        container.querySelector('[data-testid="provider-discover-deepseek-official"]'),
      ).toBeNull()

      // Env-backed dormant openrouter shows "环境变量", catalog count 240, and one-click "启用"
      const orCard = configuredGrid.querySelector('[data-apsis-provider-row="openrouter"]')!
      expect(orCard.textContent).toContain(tZh('settings.models.providers.keyEnv'))
      expect(orCard.textContent).toContain(
        tZh('settings.models.providers.modelsCount', { count: 240 }),
      )
      const enableBtn = orCard.querySelector('[data-testid="provider-enable-openrouter"]')!
      expect(enableBtn).not.toBeNull()
      await act(async () => {
        enableBtn.click()
        await flushMicrotasks()
      })
      expect(saveProviderConfig).toHaveBeenCalledWith('openrouter', {})

      // Expanding env-backed openrouter hides Clear Key (cannot unset OS env) and omits protocol select on declared:false
      act(() => {
        orCard.querySelector('[data-testid="provider-expand-openrouter"]')!.click()
      })
      const orEditor = container.querySelector('[data-testid="provider-editor-openrouter"]')!
      expect(orEditor.textContent).not.toContain(tZh('settings.models.providers.clearKey'))
      expect(orEditor.querySelector('select')).toBeNull()
      expect(orEditor.textContent).toContain(
        tZh('settings.models.providers.catalogInheritedHint', { count: 240 }),
      )
    })
  })

  it('UX-7.5: renders compact human-readable status bar and ready native badges without grounding card, advanced drawer, or raw provider IDs', async () => {
    expect(
      formatWebRouteReason(
        {
          requestedProvider: 'apsis-auto',
          llmProvider: 'deepseek-official',
          resolvedProviderId: null,
          kind: 'unconfigured',
          reason: 'No ready native or third-party web search provider for "deepseek-official".',
        },
        tZh,
      ),
    ).toContain('deepseek-official')
    expect(
      formatWebRouteReason(
        {
          requestedProvider: 'apsis-auto',
          llmProvider: 'deepseek-official',
          resolvedProviderId: null,
          kind: 'unconfigured',
          reason: 'No ready native or third-party web search provider for "deepseek-official".',
        },
        tZh,
      ),
    ).not.toContain('No ready native')

    await withMountedDom(async ({ container, root }) => {
      const adapter = makeAdapter('default')

      act(() => {
        root.render(createElement(WebSearchSection, { adapter, t: tZh }))
      })

      // Old grounding channel card & advanced disclosure drawer are completely removed
      expect(container.querySelectorAll('[data-apsis-web-grounding]')).toHaveLength(0)
      expect(container.querySelector('[data-testid="web-probe-route-btn"]')).toBeNull()
      expect(container.textContent).not.toContain(tZh('settings.common.advancedToggle'))

      // Compact status bar exposes human-readable active source and ready native channels
      const statusSummary = container.querySelector('[data-testid="web-status-summary"]')
      expect(statusSummary?.textContent).toBe(
        tZh('settings.web.status.currentSource', { source: 'Gemini' }),
      )
      const nativeBadges = container.querySelectorAll('[data-apsis-native-channel]')
      const nativeNames = nativeBadges.map(el => el.textContent)
      expect(nativeNames).toContain('DeepSeek')
      expect(nativeNames).toContain('Gemini')
      expect(nativeNames).toContain('OpenAI')

      // Never leaks raw technical IDs, fixed model names, or env var jargon
      expect(container.textContent).not.toContain('apsis-auto')
      expect(container.textContent).not.toContain('gemini-grounding')
      expect(container.textContent).not.toContain('deepseek-search-api')
      expect(container.textContent).not.toContain('DEEPSEEK_API_KEY')
      expect(container.textContent).not.toContain('gemini-2.5-flash')

      // Simplified third-party card copy & bottom subtle AI config hint render cleanly
      expect(container.textContent).toContain(tZh('settings.web.thirdParty.title'))
      expect(container.textContent).toContain(tZh('settings.web.thirdParty.desc'))
      expect(container.querySelector('[data-testid="web-ai-config-hint"]')?.textContent).toBe(
        tZh('settings.web.aiConfigHint'),
      )
    })
  })

  it('enforces Phase 4 aesthetic polish: omits page-level refresh buttons, Themes subtitle, fallback clutter, and redundant active/disabled plugin badges', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = makeAdapter('default')

      act(() => {
        root.render(createElement(ApsisSettingsPage, { adapter, t: tZh }))
      })

      // 1. None of the 10 settings sections render a page-level "刷新" button in their header
      const refreshLabel = tZh('settings.common.refresh')
      for (const sectionId of SETTINGS_SECTION_IDS) {
        act(() => {
          container.querySelector(`[data-testid="settings-nav-${sectionId}"]`)!.click()
        })
        const header = container.querySelector(`[data-apsis-settings-section="${sectionId}"] header`)
        expect(header).not.toBeNull()
        const headerButtons = header!.querySelectorAll('button')
        expect(headerButtons.some(btn => btn.textContent.trim() === refreshLabel)).toBe(false)
      }

      // 2. Appearance Themes group omits its calibration subtitle
      act(() => {
        container.querySelector('[data-testid="settings-nav-appearance"]')!.click()
      })
      expect(container.textContent).not.toContain(tZh('settings.appearance.themes.desc'))

      // 3. Models auxiliary slots omit noisy effectiveFallback copy and show concise unified role hint
      act(() => {
        container.querySelector('[data-testid="settings-nav-models"]')!.click()
      })
      expect(container.textContent).not.toContain('当前生效回退')
      expect(container.textContent).toContain(tZh('settings.models.slots.auxiliaryHint'))
      expect(container.textContent).toContain(tZh('settings.memory.selfModel.hint'))
    })

    // 4. Plugins omit redundant active/disabled badges while keeping abnormal/transitional & external badges
    await withMountedDom(async ({ container, root }) => {
      const baseAdapter = makeAdapter('default')
      const customPluginsState = {
        ...baseAdapter.plugins.state.getSnapshot(),
        plugins: [
          {
            id: 'apsis-memory',
            entryId: 'apsis-memory',
            moduleName: '@apsis-ai/memory',
            title: 'Apsis Memory',
            enabled: true,
            phase: 'active' as const,
          },
          {
            id: 'community-notes',
            entryId: 'community-notes',
            moduleName: 'dsh-plugin-community-notes',
            title: 'Community Notes',
            enabled: false,
            phase: null,
          },
          {
            id: 'broken-ext',
            entryId: 'broken-ext',
            moduleName: 'dsh-plugin-broken',
            title: 'Broken Ext',
            enabled: true,
            phase: 'failed' as const,
            diagnostic: 'Module load failed',
          },
          {
            id: 'loading-ext',
            entryId: 'loading-ext',
            moduleName: 'dsh-plugin-loading',
            title: 'Loading Ext',
            enabled: true,
            phase: 'loading' as const,
          },
          {
            id: 'disabled-dep-ext',
            entryId: 'disabled-dep-ext',
            moduleName: 'dsh-plugin-disabled-dep',
            title: 'Disabled Dep Ext',
            enabled: false,
            phase: null,
            diagnostic: 'Required by companion plugin',
          },
        ],
      }
      const adapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        plugins: {
          ...baseAdapter.plugins,
          state: {
            getSnapshot: () => customPluginsState,
            subscribe: () => () => {},
          },
        },
      }

      act(() => {
        root.render(createElement(RuntimeModulesInventory, { adapter, t: tZh }))
      })

      // Normal active plugin: NO "运行中" badge
      const activeRow = container.querySelector('[data-apsis-plugin-row="apsis-memory"]')!
      expect(activeRow.textContent).not.toContain(tZh('settings.plugins.list.phase.active'))

      // Cleanly disabled external plugin: NO "未启用" badge, keeps "扩展" origin tag
      const cleanDisabledRow = container.querySelector('[data-apsis-plugin-row="community-notes"]')!
      expect(cleanDisabledRow.textContent).not.toContain(tZh('settings.plugins.list.phase.inactive'))
      expect(cleanDisabledRow.textContent).toContain(tZh('settings.plugins.list.externalOrigin'))

      // Failed plugin: shows "加载失败" badge + diagnostic
      const failedRow = container.querySelector('[data-apsis-plugin-row="broken-ext"]')!
      expect(failedRow.textContent).toContain(tZh('settings.plugins.list.phase.failed'))
      expect(failedRow.textContent).toContain('Module load failed')

      // Loading plugin: shows "加载中" badge
      const loadingRow = container.querySelector('[data-apsis-plugin-row="loading-ext"]')!
      expect(loadingRow.textContent).toContain(tZh('settings.plugins.list.phase.loading'))

      // Disabled plugin with diagnostic fault: shows "未启用" badge
      const diagDisabledRow = container.querySelector('[data-apsis-plugin-row="disabled-dep-ext"]')!
      expect(diagDisabledRow.textContent).toContain(tZh('settings.plugins.list.phase.inactive'))
    })
  })
})

// ---------------------------------------------------------------------------
// 7. Step 5E-7 (W-16) — 3-Group 10-Section IA, Browser, System, Disclosures & Bilingual Zero-Leak
// ---------------------------------------------------------------------------

describe('Step 5E-7 (W-16) — Settings IA restructuring, BrowserSection, SystemSection & bilingual integrity', () => {
  it('defaults to general, renders 3 groups × 10 flat nav items, and supports bilingual search + Enter jump + Escape clear', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')

      act(() => {
        root.render(createElement(ApsisSettingsPage, { adapter, t: tZh }))
      })

      expect(SETTINGS_SECTION_IDS).toHaveLength(10)
      expect(SETTINGS_SECTION_IDS).not.toContain('triggers')
      expect(container.querySelector('[data-testid="settings-nav-triggers"]')).toBeNull()
      expect(
        container.querySelector('[data-apsis-settings-page]')?.getAttribute('data-apsis-settings-active'),
      ).toBe('general')

      const groups = container.querySelectorAll('[data-apsis-settings-nav-group]')
      expect(groups.map(g => g.getAttribute('data-apsis-settings-nav-group'))).toEqual([
        'preferences',
        'capabilities',
        'system',
      ])
      expect(groups.map(g => g.querySelectorAll('[data-apsis-settings-nav-item]').length)).toEqual([3, 5, 2])
      expect(container.querySelectorAll('[data-apsis-settings-nav-item]')).toHaveLength(10)

      // Bilingual nav search: English keyword "cdp" matches browser even while UI is in Chinese
      const searchInput = container.querySelector('[data-testid="settings-nav-search"]')!
      act(() => {
        changeInputValue(searchInput, 'cdp')
      })
      expect(
        container.querySelectorAll('[data-apsis-settings-nav-item]').map(el => el.getAttribute('data-apsis-settings-nav-item')),
      ).toEqual(['browser'])

      // Pressing Enter jumps straight to the top matched section
      act(() => {
        searchInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      expect(
        container.querySelector('[data-apsis-settings-page]')?.getAttribute('data-apsis-settings-active'),
      ).toBe('browser')
      expect(container.querySelector('[data-apsis-settings-section="browser"]')).not.toBeNull()

      // Escape inside non-empty nav search clears the query without closing the page
      act(() => {
        searchInput.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      expect(searchInput.value).toBe('')
      expect(container.querySelectorAll('[data-apsis-settings-nav-item]')).toHaveLength(10)

      // Unmatched query renders empty state, Clear button restores all 10 items
      act(() => {
        changeInputValue(searchInput, 'zzz-no-match-xyz')
      })
      expect(container.querySelector('[data-testid="settings-nav-search-empty"]')).not.toBeNull()
      const clearBtn = container.querySelector('[data-testid="settings-nav-search-clear"]')!
      expect(clearBtn).not.toBeNull()
      act(() => {
        clearBtn.click()
      })
      expect(container.querySelectorAll('[data-apsis-settings-nav-item]')).toHaveLength(10)

      // Exact search "System" + Enter jumps to 'system' (NOT 'budget'/Usage), and IME isComposing is ignored
      act(() => {
        changeInputValue(searchInput, 'System')
      })
      act(() => {
        searchInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }),
        )
      })
      expect(
        container.querySelector('[data-apsis-settings-page]')?.getAttribute('data-apsis-settings-active'),
      ).toBe('browser')
      act(() => {
        searchInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        )
      })
      expect(
        container.querySelector('[data-apsis-settings-page]')?.getAttribute('data-apsis-settings-active'),
      ).toBe('system')

      // Bilingual group search in English UI: "偏好" matches preferences group
      act(() => {
        root.render(createElement(ApsisSettingsPage, { adapter, t: tEn }))
      })
      const searchEn = container.querySelector('[data-testid="settings-nav-search"]')!
      act(() => {
        changeInputValue(searchEn, '偏好')
      })
      expect(
        container
          .querySelectorAll('[data-apsis-settings-nav-item]')
          .map(el => el.getAttribute('data-apsis-settings-nav-item')),
      ).toEqual(['general', 'appearance', 'hotkeys'])
    })
  })

  it('exercises BrowserSection fields, collapsed Advanced CDP settings, test connection, and close running instance', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      const onSaved = vi.fn()
      const onClearSaved = vi.fn()

      act(() => {
        root.render(createElement(BrowserSection, { adapter, t: tZh, onSaved, onClearSaved }))
      })

      expect(container.querySelector('[data-apsis-settings-section="browser"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="settings-browser-core"]')).not.toBeNull()
      // Save buttons removed in UX-7.6a
      expect(container.querySelector('[data-testid="settings-browser-idle-save"]')).toBeNull()

      // Toggle defaultHeadless
      const headlessToggle = container.querySelector('[data-testid="settings-browser-headless"]')!
      await act(async () => {
        headlessToggle.click()
        await flushMicrotasks()
      })
      expect(adapter.browser.state.getSnapshot().formValues.defaultHeadless).toBe(false)
      expect(onSaved).toHaveBeenCalledTimes(1)

      // Save idleTimeoutMinutes immediately on blur (focusout)
      const idleInput = container.querySelector('[data-testid="settings-browser-idle-timeout"]')!
      act(() => {
        changeInputValue(idleInput, '45')
      })
      await act(async () => {
        idleInput.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
        await flushMicrotasks()
      })
      expect(adapter.browser.state.getSnapshot().formValues.idleTimeoutMinutes).toBe(45)
      expect(onSaved).toHaveBeenCalledTimes(2)

      // Out-of-range idleTimeoutMinutes (999) rolls back cleanly with inline error
      act(() => {
        idleInput.focus()
        changeInputValue(idleInput, '999')
      })
      await act(async () => {
        idleInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        )
        await flushMicrotasks()
      })
      expect(adapter.browser.state.getSnapshot().formValues.idleTimeoutMinutes).toBe(45)
      expect(idleInput.value).toBe('45')
      expect(container.querySelector('[data-testid="settings-browser-idle-timeout-error"]')).not.toBeNull()

      // Advanced disclosure starts collapsed
      const advToggle = container.querySelector('[data-testid="settings-browser-advanced"]')!
      expect(advToggle.getAttribute('aria-expanded')).toBe('false')
      expect(container.querySelector('[data-testid="settings-browser-cdp-url"]')).toBeNull()
      act(() => {
        advToggle.click()
      })
      expect(container.querySelector('[data-testid="settings-browser-advanced-save"]')).toBeNull()

      // Test valid & invalid CDP URLs inline
      const cdpInput = container.querySelector('[data-testid="settings-browser-cdp-url"]')!
      act(() => {
        changeInputValue(cdpInput, 'http://127.0.0.1:9222')
      })
      await act(async () => {
        container.querySelector('[data-testid="settings-browser-test-cdp"]')!.click()
        await flushMicrotasks()
      })
      const okBanner = container.querySelector('[data-testid="settings-browser-cdp-result"]')!
      expect(okBanner).not.toBeNull()
      expect(okBanner.textContent).toContain('Chrome')

      act(() => {
        changeInputValue(cdpInput, 'ftp://invalid-endpoint')
      })
      await act(async () => {
        container.querySelector('[data-testid="settings-browser-test-cdp"]')!.click()
        await flushMicrotasks()
      })
      const errBanner = container.querySelector('[data-testid="settings-browser-cdp-result"]')!
      expect(errBanner.textContent).toContain('http')

      // Save viewport, executable path, and CDP URL immediately via blur / Enter
      const widthInput = container.querySelector('[data-testid="settings-browser-viewport-width"]')!
      const heightInput = container.querySelector('[data-testid="settings-browser-viewport-height"]')!
      const execInput = container.querySelector('[data-testid="settings-browser-executable-path"]')!
      act(() => {
        changeInputValue(widthInput, '1440')
        changeInputValue(heightInput, '900')
        changeInputValue(execInput, '/usr/bin/chromium')
        changeInputValue(cdpInput, 'http://127.0.0.1:9222')
      })
      await act(async () => {
        widthInput.focus()
        widthInput.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
        heightInput.focus()
        heightInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        )
        execInput.focus()
        execInput.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
        cdpInput.focus()
        cdpInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        )
        await flushMicrotasks()
      })
      expect(adapter.browser.state.getSnapshot().formValues).toMatchObject({
        viewportWidth: 1440,
        viewportHeight: 900,
        executablePath: '/usr/bin/chromium',
        customCdpUrl: 'http://127.0.0.1:9222',
      })
    })
  })

  it('UX-7.6a BrowserSection regressions: disabled state linkage, blur/Enter instant save & rollback, friendly network errors, and transient onSaved without permanent banner', async () => {
    // 1. formatBrowserErrorMessage maps raw network/HTTP errors to friendly bilingual hints
    expect(formatBrowserErrorMessage('fetch failed', tZh)).toBe(
      tZh('settings.browser.error.connectionRefused'),
    )
    expect(formatBrowserErrorMessage('connect ECONNREFUSED 127.0.0.1:9222', tEn)).toBe(
      tEn('settings.browser.error.connectionRefused'),
    )
    expect(formatBrowserErrorMessage('getaddrinfo ENOTFOUND cdp.local', tZh)).toBe(
      tZh('settings.browser.error.hostNotFound'),
    )
    expect(formatBrowserErrorMessage('fetch failed: getaddrinfo EAI_AGAIN cdp.local', tEn)).toBe(
      tEn('settings.browser.error.hostNotFound'),
    )
    expect(formatBrowserErrorMessage('connect ETIMEDOUT 10.0.0.1:9222', tZh)).toBe(
      tZh('settings.browser.error.timeout'),
    )
    expect(formatBrowserErrorMessage('AbortError: The operation was aborted', tEn)).toBe(
      tEn('settings.browser.error.timeout'),
    )
    expect(formatBrowserErrorMessage('TypeError: Invalid URL', tZh)).toBe(
      tZh('settings.browser.error.invalidUrl'),
    )
    expect(formatBrowserErrorMessage('ERR_INVALID_URL', tEn)).toBe(
      tEn('settings.browser.error.invalidUrl'),
    )
    expect(formatBrowserErrorMessage('HTTP 401 Unauthorized', tZh)).toBe(
      tZh('settings.browser.error.unauthorized'),
    )
    expect(formatBrowserErrorMessage('403 Forbidden', tEn)).toBe(
      tEn('settings.browser.error.unauthorized'),
    )
    expect(formatBrowserErrorMessage('HTTP 404 Not Found', tZh)).toBe(
      tZh('settings.browser.error.notFound'),
    )
    expect(formatBrowserErrorMessage('Unexpected browser bridge fault', tEn)).toBe(
      'Unexpected browser bridge fault',
    )

    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      const onSaved = vi.fn()
      const onClearSaved = vi.fn()
      const updateFieldSpy = vi.spyOn(adapter.browser, 'updateField')

      act(() => {
        root.render(createElement(BrowserSection, { adapter, t: tZh, onSaved, onClearSaved }))
      })

      // 2. Refresh button uses default affordance (not ghost) and no permanent green saved banner exists
      const refreshBtn = container.querySelector('[data-testid="settings-browser-refresh-btn"]')!
      expect(refreshBtn.className).not.toContain('buttonGhost')

      const idleInput = container.querySelector('[data-testid="settings-browser-idle-timeout"]')!
      act(() => {
        idleInput.focus()
        changeInputValue(idleInput, '60')
      })
      expect(onClearSaved).toHaveBeenCalled()
      await act(async () => {
        idleInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        )
        await flushMicrotasks()
      })
      expect(adapter.browser.state.getSnapshot().formValues.idleTimeoutMinutes).toBe(60)
      expect(onSaved).toHaveBeenCalledTimes(1)
      expect(updateFieldSpy).toHaveBeenCalledTimes(1)
      // Repeated blur with unchanged value must not issue duplicate writes
      await act(async () => {
        idleInput.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
        await flushMicrotasks()
      })
      expect(updateFieldSpy).toHaveBeenCalledTimes(1)
      // No permanent green "已保存" banner inside BrowserSection
      const statusBanners = container.querySelectorAll('[role="status"]')
      expect(statusBanners.some(el => el.textContent?.includes(tZh('settings.common.saved')))).toBe(
        false,
      )

      // 3. Advanced field validation rollback + friendly CDP fetch failed error
      act(() => {
        container.querySelector('[data-testid="settings-browser-advanced"]')!.click()
      })
      const cdpInput = container.querySelector('[data-testid="settings-browser-cdp-url"]')!
      const prevCdp = adapter.browser.state.getSnapshot().formValues.customCdpUrl
      act(() => {
        changeInputValue(cdpInput, 'not-a-url')
      })
      await act(async () => {
        cdpInput.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
        await flushMicrotasks()
      })
      expect(cdpInput.value).toBe(prevCdp)
      expect(adapter.browser.state.getSnapshot().formValues.customCdpUrl).toBe(prevCdp)
      expect(container.querySelector('[data-testid="settings-browser-cdp-url-error"]')).not.toBeNull()

      vi.spyOn(adapter.browser, 'testRemoteCdp').mockResolvedValueOnce({
        ok: false,
        error: 'fetch failed',
      })
      act(() => {
        changeInputValue(cdpInput, 'http://127.0.0.1:9229')
      })
      await act(async () => {
        container.querySelector('[data-testid="settings-browser-test-cdp"]')!.click()
        await flushMicrotasks()
      })
      const cdpErr = container.querySelector('[data-testid="settings-browser-cdp-result"]')!
      expect(cdpErr.textContent).toContain(tZh('settings.browser.error.connectionRefused'))
      expect(cdpErr.textContent).not.toContain('fetch failed')

      // 4. Master switch OFF: status badge shows "已停用" / "Disabled", refresh & close & all Advanced controls disabled
      const baseSnap = adapter.browser.state.getSnapshot()
      const disabledRunningState = {
        ...baseSnap,
        formValues: { ...baseSnap.formValues, enabled: false, customCdpUrl: 'http://127.0.0.1:9222' },
        snapshot: baseSnap.snapshot ? { ...baseSnap.snapshot, status: 'running' as const } : null,
      }
      const disabledAdapter: ApsisSettingsAdapter = {
        ...adapter,
        browser: {
          ...adapter.browser,
          state: {
            getSnapshot: () => disabledRunningState,
            subscribe: () => () => {},
          },
        },
      }
      act(() => {
        root.render(createElement(BrowserSection, { adapter: disabledAdapter, t: tZh }))
      })

      const badgeZh = container.querySelector('[data-testid="settings-browser-status-badge"]')!
      expect(badgeZh.textContent).toBe(tZh('settings.browser.status.disabled'))
      expect(badgeZh.textContent).not.toContain(tZh('settings.browser.status.idle'))

      const isElDisabled = (selector: string): boolean => {
        const el = container.querySelector(selector) as
          | (HTMLElement & { readonly disabled?: boolean })
          | null
        return Boolean(el && (el.disabled || el.getAttribute('disabled') !== null))
      }
      expect(isElDisabled('[data-testid="settings-browser-refresh-btn"]')).toBe(true)
      expect(isElDisabled('[data-testid="settings-browser-close-btn"]')).toBe(true)
      expect(
        container.querySelector('[data-testid="settings-browser-close-btn"]')!.className,
      ).not.toContain('buttonGhost')

      const advContainer = container.querySelector(
        '[data-apsis-disclosure="settings-browser-advanced"]',
      )!
      expect(advContainer.className).toContain('browserSectionDisabled')
      expect(isElDisabled('[data-testid="settings-browser-viewport-width"]')).toBe(true)
      expect(isElDisabled('[data-testid="settings-browser-viewport-height"]')).toBe(true)
      expect(isElDisabled('[data-testid="settings-browser-executable-path"]')).toBe(true)
      expect(isElDisabled('[data-testid="settings-browser-cdp-url"]')).toBe(true)
      expect(isElDisabled('[data-testid="settings-browser-test-cdp"]')).toBe(true)

      act(() => {
        root.render(createElement(BrowserSection, { adapter: disabledAdapter, t: tEn }))
      })
      const badgeEn = container.querySelector('[data-testid="settings-browser-status-badge"]')!
      expect(badgeEn.textContent).toBe(tEn('settings.browser.status.disabled'))
      expect(badgeEn.textContent).not.toContain(tEn('settings.browser.status.idle'))
    })
  })

  it('UX-7.6a Codex R1 regressions (P1-01/02, P2-01..06): cross-remount FIFO ordering, external-update resync, stale error/draft isolation, disable guard, CDP invalid-blur & context-scoped HTTP errors', async () => {
    // P2-06 & R2 P2-03: real cdp-client "responded with HTTP 401/403/404." translates in 'cdp' context;
    // general context never mislabels "idleTimeoutMinutes" or host network errors as CDP faults
    expect(
      formatBrowserErrorMessage('CDP endpoint responded with HTTP 401.', tZh, 'cdp'),
    ).toBe(tZh('settings.browser.error.unauthorized'))
    expect(
      formatBrowserErrorMessage('CDP endpoint responded with HTTP 403.', tEn, 'cdp'),
    ).toBe(tEn('settings.browser.error.unauthorized'))
    expect(
      formatBrowserErrorMessage('CDP endpoint responded with HTTP 404.', tZh, 'cdp'),
    ).toBe(tZh('settings.browser.error.notFound'))
    expect(formatBrowserErrorMessage('Forbidden', tZh, 'general')).toBe('Forbidden')
    expect(
      formatBrowserErrorMessage('Failed to update browser field "idleTimeoutMinutes"', tZh, 'general'),
    ).toBe('Failed to update browser field "idleTimeoutMinutes"')
    expect(
      formatBrowserErrorMessage('Failed to update browser field "idleTimeoutMinutes"', tZh, 'cdp'),
    ).toBe('Failed to update browser field "idleTimeoutMinutes"')
    expect(formatBrowserErrorMessage('fetch failed', tZh, 'general')).toBe('fetch failed')

    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const baseAdapter = makeAdapter('default')
      let snap = baseAdapter.browser.state.getSnapshot()
      const listeners = new Set<() => void>()
      const emit = (next: typeof snap): void => {
        snap = next
        for (const fn of listeners) fn()
      }

      const writeLog: string[] = []
      const deferredWrites: Array<{
        readonly field: string
        readonly value: unknown
        readonly resolve: () => void
        readonly reject: (err: Error) => void
      }> = []

      const controlledBrowser: typeof baseAdapter.browser = {
        ...baseAdapter.browser,
        state: {
          getSnapshot: () => snap,
          subscribe: fn => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
        updateField: vi.fn((field, value) => {
          writeLog.push(`${String(field)}=${String(value)}`)
          return new Promise<void>((resolve, reject) => {
            deferredWrites.push({
              field: String(field),
              value,
              resolve: () => {
                emit({
                  ...snap,
                  formValues: { ...snap.formValues, [field]: value },
                })
                resolve()
              },
              reject,
            })
          })
        }),
        testRemoteCdp: vi.fn(async (url?: string) => ({
          ok: true,
          browser: `Chrome(${url ?? ''})`,
        })),
      }
      const controlledAdapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        browser: controlledBrowser,
      }
      const onSaved = vi.fn()
      const onClearSaved = vi.fn()

      // 1. P1-01: cross-unmount/remount FIFO queue preserves strict order (1440 -> 900 -> 1024)
      act(() => {
        root.render(
          createElement(BrowserSection, { adapter: controlledAdapter, t: tZh, onSaved, onClearSaved }),
        )
      })
      act(() => {
        container.querySelector('[data-testid="settings-browser-advanced"]')!.click()
      })
      const widthInput1 = container.querySelector('[data-testid="settings-browser-viewport-width"]')!
      const heightInput1 = container.querySelector('[data-testid="settings-browser-viewport-height"]')!
      act(() => {
        changeInputValue(widthInput1, '1440')
      })
      act(() => {
        widthInput1.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      })
      act(() => {
        changeInputValue(heightInput1, '900')
      })
      act(() => {
        heightInput1.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      })
      expect(writeLog).toEqual(['viewportWidth=1440'])

      // Unmount and remount BrowserSection while first write is still in-flight
      act(() => {
        root.render(null)
      })
      act(() => {
        root.render(
          createElement(BrowserSection, { adapter: controlledAdapter, t: tZh, onSaved, onClearSaved }),
        )
      })
      act(() => {
        container.querySelector('[data-testid="settings-browser-advanced"]')!.click()
      })
      const heightInput2 = container.querySelector('[data-testid="settings-browser-viewport-height"]')!
      expect(heightInput2.value).toBe('900')
      act(() => {
        changeInputValue(heightInput2, '1024')
        heightInput2.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      })
      // Must NOT jump ahead of queued 900!
      expect(writeLog).toEqual(['viewportWidth=1440'])

      while (deferredWrites.length > 0) {
        const next = deferredWrites.shift()!
        await act(async () => {
          next.resolve()
          await flushMicrotasks()
        })
      }
      expect(writeLog).toEqual(['viewportWidth=1440', 'viewportHeight=900', 'viewportHeight=1024'])
      expect(snap.formValues.viewportHeight).toBe(1024)

      // 2. P1-02: mid-write external update (60) resyncs draft after write settles, and unedited blur never re-writes
      const idleInput = container.querySelector('[data-testid="settings-browser-idle-timeout"]')!
      act(() => {
        changeInputValue(idleInput, '30')
        idleInput.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      })
      expect(deferredWrites).toHaveLength(1)
      // External window updates idleTimeoutMinutes to 60 before write settles
      act(() => {
        emit({
          ...snap,
          formValues: { ...snap.formValues, idleTimeoutMinutes: 60 },
        })
      })
      // Resolve original write without overwriting authoritative 60 in store
      const origIdleWrite = deferredWrites.shift()!
      await act(async () => {
        // Simulate server returning/keeping authoritative 60 on refresh
        origIdleWrite.resolve()
        emit({
          ...snap,
          formValues: { ...snap.formValues, idleTimeoutMinutes: 60 },
        })
        await flushMicrotasks()
      })
      expect(idleInput.value).toBe('60')
      const countBeforeUneditedBlur = writeLog.length
      await act(async () => {
        idleInput.focus()
        idleInput.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
        await flushMicrotasks()
      })
      expect(writeLog.length).toBe(countBeforeUneditedBlur)

      // 3. P2-01 & P2-02: older write failure does NOT clobber newer draft or pollute newer success
      act(() => {
        changeInputValue(idleInput, '35')
        idleInput.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      })
      // User immediately edits to 45 before 35 fails
      act(() => {
        changeInputValue(idleInput, '45')
      })
      const failWrite = deferredWrites.shift()!
      await act(async () => {
        failWrite.reject(new Error('transient write failure'))
        await flushMicrotasks()
      })
      // Newer draft '45' must remain intact and stale error must not overwrite feedback
      expect(idleInput.value).toBe('45')
      expect(container.querySelector('[data-testid="settings-browser-action-error"]')).toBeNull()

      // 3b. R2 P2-01: failure on field A (width) is preserved even when field B (height) succeeds right after
      const widthInputErr = container.querySelector('[data-testid="settings-browser-viewport-width"]')!
      const heightInputOk = container.querySelector('[data-testid="settings-browser-viewport-height"]')!
      act(() => {
        changeInputValue(widthInputErr, '1500')
      })
      act(() => {
        widthInputErr.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      })
      act(() => {
        changeInputValue(heightInputOk, '920')
      })
      act(() => {
        heightInputOk.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      })
      const failWidthWrite = deferredWrites.shift()!
      await act(async () => {
        failWidthWrite.reject(new Error('width rejected'))
        await flushMicrotasks()
      })
      const okHeightWrite = deferredWrites.shift()!
      await act(async () => {
        okHeightWrite.resolve()
        await flushMicrotasks()
      })
      expect(
        container.querySelector('[data-testid="settings-browser-action-error"]')?.textContent,
      ).toContain('width rejected')

      // 4. P2-04 & P2-05: invalid CDP URL blur blocks stale probe of old address A; disabling clears cdpResult
      act(() => {
        emit({
          ...snap,
          formValues: { ...snap.formValues, customCdpUrl: 'http://127.0.0.1:9222' },
        })
      })
      const cdpInput = container.querySelector('[data-testid="settings-browser-cdp-url"]')!
      const testBtn = container.querySelector('[data-testid="settings-browser-test-cdp"]')!
      // Valid test succeeds first
      await act(async () => {
        testBtn.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="settings-browser-cdp-result"]')).not.toBeNull()
      // Type invalid URL, trigger blur (rolls back to old A), then immediately click Test -> must NOT probe old A!
      const callsBeforeInvalidTest = (controlledBrowser.testRemoteCdp as ReturnType<typeof vi.fn>).mock
        .calls.length
      act(() => {
        changeInputValue(cdpInput, 'not-a-valid-url')
        cdpInput.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      })
      expect(container.querySelector('[data-testid="settings-browser-cdp-url-error"]')).not.toBeNull()
      await act(async () => {
        testBtn.click()
        await flushMicrotasks()
      })
      expect((controlledBrowser.testRemoteCdp as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
        callsBeforeInvalidTest,
      )
      expect(container.querySelector('[data-testid="settings-browser-cdp-result"]')).toBeNull()

      // Typing a valid new URL B -> blur starts in-flight save -> clicking Test shows B result cleanly;
      // if that save then rejects and rolls back to A, stale B result auto-clears (P2-05)
      act(() => {
        changeInputValue(cdpInput, 'http://127.0.0.1:9333')
      })
      act(() => {
        cdpInput.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      })
      await act(async () => {
        testBtn.click()
        await flushMicrotasks()
      })
      expect(
        container.querySelector('[data-testid="settings-browser-cdp-result"]')?.textContent,
      ).toContain('9333')
      const cdpSaveWrite = deferredWrites.shift()!
      await act(async () => {
        cdpSaveWrite.reject(new Error('save rejected'))
        await flushMicrotasks()
      })
      expect(cdpInput.value).toBe('http://127.0.0.1:9222')
      expect(container.querySelector('[data-testid="settings-browser-cdp-result"]')).toBeNull()

      // 5. P2-03 & R2 P1-01: clicking disable immediately locks controls (optimistic effectiveEnabled),
      // while preserving any earlier queued valid edit before enabled=false executes!
      const widthInputNow = container.querySelector('[data-testid="settings-browser-viewport-width"]')!
      const heightInputNow = container.querySelector('[data-testid="settings-browser-viewport-height"]')!
      act(() => {
        changeInputValue(widthInputNow, '1600')
      })
      act(() => {
        widthInputNow.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      })
      act(() => {
        changeInputValue(heightInputNow, '960')
      })
      act(() => {
        heightInputNow.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
      })
      act(() => {
        container.querySelector('[data-testid="settings-browser-enabled"]')!.click()
      })
      const widthAfterDisable = container.querySelector(
        '[data-testid="settings-browser-viewport-width"]',
      )!
      expect(Boolean(widthAfterDisable.disabled)).toBe(true)
      while (deferredWrites.length > 0) {
        const next = deferredWrites.shift()!
        await act(async () => {
          next.resolve()
          await flushMicrotasks()
        })
      }
      expect(writeLog.slice(-3)).toEqual([
        'viewportWidth=1600',
        'viewportHeight=960',
        'enabled=false',
      ])
      expect(snap.formValues.viewportHeight).toBe(960)
    })
  })

  it('exercises SystemSection UI mode switch and collapsed low-frequency disclosures across Appearance, Hotkeys, Web & Triggers', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('desktop')
      const switchNativeSpy = vi.spyOn(adapter.appearance, 'switchToNativeUi')

      // 1. SystemSection requires inline two-step confirmation before switching to native UI
      act(() => {
        root.render(createElement(SystemSection, { adapter, t: tZh }))
      })
      act(() => {
        container.querySelector('[data-testid="switch-native-ui-btn"]')!.click()
      })
      expect(switchNativeSpy).toHaveBeenCalledTimes(0)
      expect(container.querySelector('[data-testid="switch-native-ui-confirm-bar"]')).not.toBeNull()
      await act(async () => {
        container.querySelector('[data-testid="switch-native-ui-confirm"]')!.click()
        await flushMicrotasks()
      })
      expect(switchNativeSpy).toHaveBeenCalledTimes(1)

      // 2. AppearanceSection omits deduplicated home window controls (including fine-tune disclosure)
      act(() => {
        root.render(createElement(AppearanceSection, { adapter, t: tZh }))
      })
      expect(container.querySelector('[data-testid="settings-window-finetune-disclosure"]')).toBeNull()

      // 3. HotkeysDesktopSection collapses fixed shortcuts by default and auto-expands on search match
      act(() => {
        root.render(createElement(HotkeysDesktopSection, { adapter, t: tEn }))
      })
      const fixedDisclosure = container.querySelector('[data-testid="settings-fixed-shortcuts-disclosure"]')!
      expect(fixedDisclosure.getAttribute('aria-expanded')).toBe('false')
      const searchInput = container.querySelector('[data-testid="settings-shortcuts-search"]')!
      act(() => {
        changeInputValue(searchInput, 'Esc')
      })
      expect(
        container
          .querySelector('[data-testid="settings-fixed-shortcuts-disclosure"]')
          ?.getAttribute('aria-expanded'),
      ).toBe('true')

      // 4. WebSearchSection uses FieldHelpTip on core toggles, omits advanced drawer, and hides empty recent searches card
      const emptyWebAdapter = makeAdapter('default')
      const emptyWebSnap = {
        ...emptyWebAdapter.web.state.getSnapshot(),
        snapshot: {
          ...emptyWebAdapter.web.state.getSnapshot().snapshot!,
          recentSearches: [],
        },
      }
      const patchedWebAdapter: ApsisSettingsAdapter = {
        ...emptyWebAdapter,
        web: {
          ...emptyWebAdapter.web,
          state: { getSnapshot: () => emptyWebSnap, subscribe: () => () => {} },
        },
      }
      act(() => {
        root.render(createElement(WebSearchSection, { adapter: patchedWebAdapter, t: tZh }))
      })
      expect(container.querySelector('[data-testid="settings-web-recent"]')).toBeNull()
      expect(container.querySelector('[data-testid="settings-web-enable-help"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="settings-web-prefer-native-help"]')).not.toBeNull()
      const webAdvBtn = container
        .querySelectorAll('button[aria-expanded]')
        .find(btn => btn.textContent.includes(tZh('settings.common.advancedToggle')))
      expect(webAdvBtn).toBeUndefined()

      // 5. The Workshop empty state offers manual creation without an empty native section.
      const emptyTriggersBase = makeAdapter('default')
      const emptyTriggersSnap = {
        ...emptyTriggersBase.triggers.state.getSnapshot(),
        snapshot: {
          ...emptyTriggersBase.triggers.state.getSnapshot().snapshot!,
          rules: [],
          nativeSchedules: [],
        },
      }
      const patchedTriggersAdapter: ApsisSettingsAdapter = {
        ...emptyTriggersBase,
        triggers: {
          ...emptyTriggersBase.triggers,
          state: { getSnapshot: () => emptyTriggersSnap, subscribe: () => () => {} },
        },
      }
      act(() => {
        root.render(createElement(ApsisAutomationPage, { adapter: patchedTriggersAdapter.triggers, t: tZh }))
      })
      expect(container.textContent).toContain(tZh('automation.empty.all'))
      expect(container.querySelector('[data-testid="automation-empty-manual"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="automation-native"]')).toBeNull()
    })
  })

  it('leaks zero Chinese characters across all 10 settings sections when rendered in English', async () => {
    await withMountedDom(async ({ container, root }) => {
      const adapter = createMockSettingsAdapter('desktop', { initialLocale: 'en' })
      activeAdapters.push(adapter)

      act(() => {
        root.render(createElement(ApsisSettingsPage, { adapter, t: tEn }))
      })

      for (const sectionId of SETTINGS_SECTION_IDS) {
        act(() => {
          container.querySelector(`[data-testid="settings-nav-${sectionId}"]`)!.click()
        })

        // Expand every collapsed disclosure inside the current section to inspect tucked content too
        const disclosures = container.querySelectorAll('button[aria-expanded="false"]')
        for (const btn of disclosures) {
          act(() => {
            btn.click()
          })
        }

        // Exclude user-authored / city-name mock fixtures that intentionally show a CJK sample font/city
        const rawText = container.textContent ?? ''
        // Strip intentional native language name, bilingual font preview sample, CJK font family labels, and mock fixtures
        const cleaned = rawText
          .replace(/简体中文/g, '')
          .replace(/窗外细雨微澜|正文段落行距舒展/g, '')
          .replace(/杭州|北京|上海|深圳|广州|成都|南京|武汉|苏州|西安|台北|香港|东京|大阪|首尔/g, '')
          .replace(/星回|微软雅黑|苹方|思源黑体|思源宋体|霞鹜文楷|更纱黑体|晴空雨窗，万籁俱寂。/g, '')
          .replace(/每日晨报|每日复盘|仓库巡检/g, '')
        const leakedCjk = cleaned.match(/[\u4e00-\u9fff]+/g)
        expect(leakedCjk, `Unexpected CJK leak in EN section "${sectionId}": ${leakedCjk?.join(', ')}`).toBeNull()
      }
    })
  })

  it('5E-7 Codex UI regressions: preserves unsaved CDP draft on idle save, rejects blank numbers, formats CDP ok without targetsCount, clears nav search on deep-link, and infers EN in buildProcessSummary', async () => {
    // Finding #13: buildProcessSummary with only English translator uses English duration unit ("2s", never "2 秒")
    const summaryEn = buildProcessSummary({ steps: 1, durationMs: 2000, t: tEn })
    expect(summaryEn).toContain('2s')
    expect(summaryEn).not.toContain('秒')

    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')

      // Finding #7, #9, #11 in BrowserSection
      vi.spyOn(adapter.browser, 'testRemoteCdp').mockResolvedValueOnce({
        ok: true,
        browser: 'Chrome/134.0',
      })
      act(() => {
        root.render(createElement(BrowserSection, { adapter, t: tEn }))
      })

      act(() => {
        container.querySelector('[data-testid="settings-browser-advanced"]')!.click()
      })
      const cdpInput = container.querySelector('[data-testid="settings-browser-cdp-url"]')!
      act(() => {
        changeInputValue(cdpInput, 'http://127.0.0.1:9333')
      })

      // Saving idleTimeoutMinutes on blur MUST NOT wipe unsaved customCdpUrl draft
      const idleInput = container.querySelector('[data-testid="settings-browser-idle-timeout"]')!
      act(() => {
        changeInputValue(idleInput, '25')
      })
      await act(async () => {
        idleInput.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
        await flushMicrotasks()
      })
      expect(adapter.browser.state.getSnapshot().formValues.idleTimeoutMinutes).toBe(25)
      expect(container.querySelector('[data-testid="settings-browser-cdp-url"]')?.value).toBe(
        'http://127.0.0.1:9333',
      )

      // Finding #11: CDP test ok without targetsCount renders browser name without fabricating "0 target(s)"
      await act(async () => {
        container.querySelector('[data-testid="settings-browser-test-cdp"]')!.click()
        await flushMicrotasks()
      })
      const cdpBanner = container.querySelector('[data-testid="settings-browser-cdp-result"]')!
      expect(cdpBanner.textContent).toBe('Connected: Chrome/134.0')
      expect(cdpBanner.textContent).not.toContain('target')

      // Finding #9: Clearing viewportWidth and blurring MUST NOT silently persist 360
      const widthInput = container.querySelector('[data-testid="settings-browser-viewport-width"]')!
      const prevWidth = adapter.browser.state.getSnapshot().formValues.viewportWidth
      act(() => {
        changeInputValue(widthInput, '')
      })
      await act(async () => {
        widthInput.dispatchEvent(createFakeEvent('focusout', { bubbles: true }))
        await flushMicrotasks()
      })
      expect(adapter.browser.state.getSnapshot().formValues.viewportWidth).toBe(prevWidth)
      expect(widthInput.value).toBe(String(prevWidth))

      // Finding #16: Deep-link clears stale nav search filter so target section is visible in left nav
      let deepLinkSnap: { readonly seq: number; readonly target: { readonly section: 'triggers' } } | null = null
      const dlListeners = new Set<() => void>()
      const deepLinkObs = {
        getSnapshot: () => deepLinkSnap,
        subscribe(fn: () => void) {
          dlListeners.add(fn)
          return () => {
            dlListeners.delete(fn)
          }
        },
      }
      act(() => {
        root.render(createElement(ApsisSettingsPage, { adapter, deepLink: deepLinkObs, t: tEn }))
      })
      const navSearch = container.querySelector('[data-testid="settings-nav-search"]')!
      act(() => {
        changeInputValue(navSearch, 'cdp')
      })
      expect(container.querySelector('[data-testid="settings-nav-triggers"]')).toBeNull()

      act(() => {
        deepLinkSnap = { seq: 1, target: { section: 'triggers' } }
        for (const fn of [...dlListeners]) fn()
      })
      expect(navSearch.value).toBe('')
      expect(container.querySelector('[data-testid="settings-nav-triggers"]')).toBeNull()
      expect(container.querySelector('[data-testid="settings-nav-general"]')).not.toBeNull()
      expect(
        container.querySelector('[data-apsis-settings-page]')?.getAttribute('data-apsis-settings-active'),
      ).toBe('general')
    })
  })
})

describe('M4 Memory Settings Consolidation & Maintenance Panel', () => {
  it('aggregates deduplicated multi-partner embedding coverage across hydrated agents', () => {
    const memorySnapshot = {
      revision: 3,
      enabled: true,
      defaultAgentId: 'default',
      agents: {
        default: {
          agentId: 'default',
          indexStats: { activeItemCount: 0, sharedFactCount: 7, vectorizedItemCount: 7 },
          embeddingStatus: {
            mode: 'local' as const,
            modelKey: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
            state: 'ready' as const,
            activeCount: 7,
            vectorizedCount: 7,
            coverageRatio: 1,
          },
        },
        guzhou: {
          agentId: 'guzhou',
          indexStats: { activeItemCount: 9, sharedFactCount: 7, vectorizedItemCount: 16 },
          embeddingStatus: {
            mode: 'local' as const,
            modelKey: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
            state: 'ready' as const,
            activeCount: 16,
            vectorizedCount: 16,
            coverageRatio: 1,
          },
        },
        linyu: {
          agentId: 'linyu',
          indexStats: { activeItemCount: 8, sharedFactCount: 7, vectorizedItemCount: 15 },
          embeddingStatus: {
            mode: 'local' as const,
            modelKey: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
            state: 'ready' as const,
            activeCount: 15,
            vectorizedCount: 15,
            coverageRatio: 1,
          },
        },
      },
    }
    const memStore = {
      getSnapshot: () => memorySnapshot,
      subscribe: () => () => {},
    }
    const live = createLiveSettingsAdapter({
      ctx: {
        get(name: string) {
          if (name === 'apsisMemoryClient') return { store: memStore }
          return undefined
        },
      },
    })
    try {
      const emb = live.memory.state.getSnapshot().embeddingStatus
      expect(emb?.activeCount).toBe(24)
      expect(emb?.vectorizedCount).toBe(24)
      expect(emb?.coverageRatio).toBe(1)
    } finally {
      live.dispose()
    }
  })

  it('folds maintenance tools into Advanced Maintenance with lazy-loaded cards, polished 6-card layout, newest-first traces, plain Forgotten Records wording, and non-contradictory disabled state', async () => {
    const adapter = createMockSettingsAdapter('default', { initialLocale: 'zh' })
    activeAdapters.push(adapter)
    const listTombstonesSpy = vi.spyOn(adapter.memory, 'listTombstones')
    const readTracesSpy = vi.spyOn(adapter.memory, 'readDiagnosticTraces')

    await withMountedDom(async ({ container, root }) => {
      await act(async () => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tZh }))
        await flushMicrotasks()
      })

      // Maintenance disclosure is collapsed by default
      expect(container.querySelector('[data-testid="settings-memory-maintenance-panel"]')).toBeNull()

      // Expand Advanced Maintenance — Forgotten Records & Runtime Logs must remain lazy (not fetched yet)
      const maintDisclosure = container.querySelector(
        '[data-testid="settings-memory-maintenance-disclosure"]',
      )!
      await act(async () => {
        maintDisclosure.click()
        await flushMicrotasks()
      })

      const panel = container.querySelector('[data-testid="settings-memory-maintenance-panel"]')!
      expect(panel).not.toBeNull()
      expect(listTombstonesSpy).not.toHaveBeenCalled()
      expect(readTracesSpy).not.toHaveBeenCalled()
      expect(panel.querySelector('[data-testid="maintenance-forgotten-records-card"]')).toBeNull()
      expect(panel.querySelector('[data-testid="maintenance-traces-card"]')).toBeNull()

      // Target partner selector hides internal (default) suffix
      const partnerSelect = panel.querySelector('[data-testid="maintenance-partner-select"]')!
      expect(partnerSelect).not.toBeNull()
      expect(partnerSelect.textContent).not.toContain('(default)')

      // No abstract tombstone wording in ZH UI
      expect(panel.textContent).not.toContain('墓碑')
      expect(panel.textContent).toContain('已遗忘记录')

      // Card 1: hides duplicate autoIdle pill when memory is enabled, uses non-primary Run Now button
      const dreamingCard = panel.querySelector('[data-testid="maintenance-dreaming-card"]')!
      expect(dreamingCard.textContent).not.toContain(tZh('memoryPage.dreaming.status.autoIdleOn'))
      expect(dreamingCard.textContent).not.toContain(tZh('memoryPage.dreaming.status.autoIdleOff'))
      const runBtn = panel.querySelector('[data-testid="maintenance-run-dreaming-btn"]')!
      expect(runBtn.className).not.toContain('Primary')
      expect(runBtn.className).not.toContain('primary')

      // Card 3: SettingsCheckbox controls and FieldHelpTip icons render cleanly
      expect(panel.querySelector('[data-testid="bundle-export-overwrite-checkbox"]')).not.toBeNull()
      expect(
        panel.querySelector('[data-testid="bundle-import-include-shared-checkbox"]'),
      ).not.toBeNull()
      expect(panel.querySelector('[data-testid="bundle-card-help-tip"]')).not.toBeNull()
      expect(panel.querySelector('[data-testid="bundle-export-help-tip"]')).not.toBeNull()
      expect(panel.querySelector('[data-testid="bundle-import-help-tip"]')).not.toBeNull()
      expect(panel.querySelector('[data-testid="bundle-import-mode-help-tip"]')).not.toBeNull()

      // Card 4: zero-conflict state collapses into compact single-line green status strip
      expect(panel.querySelector('[data-testid="maintenance-conflicts-clean"]')).not.toBeNull()
      expect(panel.querySelector('[data-testid="maintenance-conflicts-card"]')).toBeNull()

      // Manual runDreaming surfaces explicit feedback banner across real backend result shapes (#17)
      // and must NOT eagerly fetch traces while Runtime Logs disclosure is closed
      const runDreamingSpy = vi
        .spyOn(adapter.memory, 'runDreaming')
        .mockResolvedValueOnce({
          processedSessions: 0,
          addedCount: 0,
          supersededCount: 0,
          failedParseCount: 0,
          remainingBacklogSessions: 0,
          refreshedDerivedPages: [],
        })
        .mockResolvedValueOnce({
          processedSessions: 1,
          addedCount: 2,
          supersededCount: 1,
          proofIncrementedCount: 0,
          promotedCount: 0,
          journalAppendedCount: 0,
          growthProposalsCount: 0,
          archivedExpiredCount: 0,
          refreshedDerivedPages: [],
        })
        .mockResolvedValueOnce({
          processedSessions: 0,
          addedCount: 0,
          failedParseCount: 1,
          remainingBacklogSessions: 2,
          refreshedDerivedPages: [],
        })
      await act(async () => {
        container.querySelector('[data-testid="maintenance-run-dreaming-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(runDreamingSpy).toHaveBeenCalledTimes(1)
      expect(readTracesSpy).not.toHaveBeenCalled()
      expect(panel.textContent).toContain(tZh('memoryPage.dreaming.runNoPending'))

      await act(async () => {
        container.querySelector('[data-testid="maintenance-run-dreaming-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(panel.textContent).toContain(
        tZh('memoryPage.dreaming.runCompletedWithUpdates', { sessions: 1, updated: 3 }),
      )

      await act(async () => {
        container.querySelector('[data-testid="maintenance-run-dreaming-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(panel.textContent).toContain(
        tZh('memoryPage.dreaming.runIncompleteNotice', { remaining: 2 }),
      )
      expect(readTracesSpy).not.toHaveBeenCalled()

      // Card 5: Expand Forgotten Records -> triggers listTombstones and hides engineering jargon
      await act(async () => {
        panel.querySelector('[data-testid="maintenance-forgotten-disclosure"]')!.click()
        await flushMicrotasks()
      })
      expect(listTombstonesSpy).toHaveBeenCalledTimes(1)
      const forgottenCard = panel.querySelector(
        '[data-testid="maintenance-forgotten-records-card"]',
      )!
      expect(forgottenCard).not.toBeNull()
      expect(forgottenCard.textContent).not.toContain('墓碑')
      expect(forgottenCard.querySelector('code')).toBeNull()
      const forgottenResult = await listTombstonesSpy.mock.results[0]?.value
      if (forgottenResult && forgottenResult.entries.length > 0) {
        const firstEntry = forgottenResult.entries[0]!
        for (const tok of firstEntry.tokenFingerprint) {
          expect(forgottenCard.textContent).not.toContain(tok)
        }
        if (firstEntry.itemId) {
          expect(forgottenCard.textContent).not.toContain(firstEntry.itemId)
        }
        if (firstEntry.tombstoneId) {
          expect(forgottenCard.textContent).not.toContain(firstEntry.tombstoneId)
        }
      }

      // Card 6: Expand Runtime Logs -> triggers readDiagnosticTraces, newest-first localized traces, default Refresh button
      await act(async () => {
        panel.querySelector('[data-testid="maintenance-traces-disclosure"]')!.click()
        await flushMicrotasks()
      })
      expect(readTracesSpy).toHaveBeenCalledTimes(1)
      const firstTrace = panel.querySelector('[data-testid="maintenance-trace-row-0"]')!
      const secondTrace = panel.querySelector('[data-testid="maintenance-trace-row-1"]')!
      expect(firstTrace.textContent).toContain(tZh('memoryPage.dreaming.traces.action.recall'))
      expect(secondTrace.textContent).toContain(
        tZh('memoryPage.dreaming.traces.action.run_dreaming'),
      )
      expect(secondTrace.textContent).toContain(
        tZh('memoryPage.dreaming.traces.outcome.completed'),
      )
      expect(firstTrace.querySelector('[title="recall_context"]')).not.toBeNull()
      expect(secondTrace.querySelector('[title="run_dreaming"]')).not.toBeNull()
      const refreshBtn = panel.querySelector('[data-testid="maintenance-traces-refresh"]')!
      expect(refreshBtn).not.toBeNull()
      expect(refreshBtn.className).not.toContain('Ghost')
      expect(refreshBtn.className).not.toContain('ghost')

      // Toggle global memory OFF -> disables embedding backend select AND reflects paused state in maintenance
      await act(async () => {
        container.querySelector('[data-testid="settings-memory-enabled"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="settings-embedding-mode"]')!.disabled).toBe(true)
      expect(
        container.querySelector('[data-testid="maintenance-run-dreaming-btn"]')!.disabled,
      ).toBe(true)
      expect(panel.textContent).toContain('空闲自动整理：总开关已关闭')
    })
  })

  it('UX-7.7 R1 Maintenance regressions (P2-06, P3-01, P3-03): reactive filter refresh without stale closure overwrite, export invalidates traces, and non-empty forgotten records hide raw IDs & title', async () => {
    const adapter = createMockSettingsAdapter('default', { initialLocale: 'zh' })
    activeAdapters.push(adapter)

    const listTombstonesSpy = vi.spyOn(adapter.memory, 'listTombstones').mockResolvedValue({
      entries: [
        {
          tombstoneId: 'tmb_secret_99',
          itemId: 'mem_internal_42',
          reason: '用户手动移除了旧地址',
          createdAt: '2026-12-23T20:00:00Z',
          tokenFingerprint: ['fp_alpha', 'fp_beta'],
        },
      ],
      total: 1,
    })

    const readTracesSpy = vi
      .spyOn(adapter.memory, 'readDiagnosticTraces')
      .mockImplementation(async opts => {
        if (opts?.kind === 'error') {
          return [
            {
              ts: '2026-12-23T20:10:00Z',
              kind: 'error',
              action: 'run_dreaming',
              outcome: 'failed',
              queryPreview: 'only-error-entry',
            },
          ]
        }
        return [
          {
            ts: '2026-12-23T20:05:00Z',
            kind: 'recall',
            action: 'recall_context',
            outcome: 'completed',
            queryPreview: 'all-recall-entry',
          },
        ]
      })

    let resolveDreaming!: (val: unknown) => void
    vi.spyOn(adapter.memory, 'runDreaming').mockImplementation(
      () =>
        new Promise(resolve => {
          resolveDreaming = resolve
        }),
    )
    const exportSpy = vi.spyOn(adapter.memory, 'exportBundle').mockResolvedValue({
      destinationDir: 'D:/backups/mem',
      exportedFiles: ['facts.md'],
    } as never)

    await withMountedDom(async ({ container, root, changeInputValue }) => {
      await act(async () => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tZh }))
        await flushMicrotasks()
      })
      await act(async () => {
        container.querySelector('[data-testid="settings-memory-maintenance-disclosure"]')!.click()
        await flushMicrotasks()
      })
      const panel = container.querySelector('[data-testid="settings-memory-maintenance-panel"]')!

      // P3-03: Non-empty forgotten record renders plain reason with zero raw IDs or title attribute
      await act(async () => {
        panel.querySelector('[data-testid="maintenance-forgotten-disclosure"]')!.click()
        await flushMicrotasks()
      })
      expect(listTombstonesSpy).toHaveBeenCalledTimes(1)
      const forgottenRow = panel.querySelector('[data-testid="maintenance-forgotten-row"]')!
      expect(forgottenRow).not.toBeNull()
      expect(forgottenRow.textContent).toContain('用户手动移除了旧地址')
      expect(forgottenRow.textContent).not.toContain('mem_internal_42')
      expect(forgottenRow.textContent).not.toContain('tmb_secret_99')
      expect(forgottenRow.textContent).not.toContain('fp_alpha')
      expect(forgottenRow.querySelector('[title="mem_internal_42"]')).toBeNull()
      expect(forgottenRow.querySelector('[title="tmb_secret_99"]')).toBeNull()

      // P2-06: Open traces on 'all', start dreaming, switch filter to 'error' before dreaming resolves
      await act(async () => {
        panel.querySelector('[data-testid="maintenance-traces-disclosure"]')!.click()
        await flushMicrotasks()
      })
      expect(panel.textContent).toContain('all-recall-entry')

      act(() => {
        panel.querySelector('[data-testid="maintenance-run-dreaming-btn"]')!.click()
      })
      const errorFilterBtn = panel.querySelector('[data-segment-value="error"]')!
      await act(async () => {
        errorFilterBtn.click()
        await flushMicrotasks()
      })
      expect(panel.textContent).toContain('only-error-entry')
      const callsBeforeResolve = readTracesSpy.mock.calls.length

      await act(async () => {
        resolveDreaming({ processedSessions: 0, addedCount: 0 })
        await flushMicrotasks()
        await flushMicrotasks()
      })
      // Refresh triggered by dreaming completion MUST preserve the active 'error' filter (never revert to 'all')
      const callsAfterResolve = readTracesSpy.mock.calls.slice(callsBeforeResolve)
      expect(callsAfterResolve.length).toBeGreaterThanOrEqual(1)
      expect(callsAfterResolve.every(c => c[0]?.kind === 'error')).toBe(true)
      expect(panel.textContent).toContain('only-error-entry')
      expect(panel.textContent).not.toContain('all-recall-entry')

      // P3-01: Collapse traces, export bundle, re-open traces -> must refetch fresh logs
      await act(async () => {
        panel.querySelector('[data-testid="maintenance-traces-disclosure"]')!.click()
        await flushMicrotasks()
      })
      const callsBeforeExport = readTracesSpy.mock.calls.length
      const exportInput = panel.querySelector('[data-testid="bundle-export-dir-input"]')!
      act(() => {
        changeInputValue(exportInput, 'D:/backups/mem')
      })
      await act(async () => {
        panel.querySelector('[data-testid="bundle-export-submit-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(exportSpy).toHaveBeenCalledTimes(1)
      expect(readTracesSpy.mock.calls.length).toBe(callsBeforeExport)

      await act(async () => {
        panel.querySelector('[data-testid="maintenance-traces-disclosure"]')!.click()
        await flushMicrotasks()
      })
      expect(readTracesSpy.mock.calls.length).toBe(callsBeforeExport + 1)
    })
  })

  it('M4 Codex P2-09 regression: exact per-scope vector coverage aggregates private + shared accurately when shared is unvectorized', () => {
    const mockSnap = {
      revision: 3,
      enabled: true,
      defaultAgentId: 'a',
      agents: {
        a: {
          revision: 1,
          agentId: 'a',
          indexStats: { activeItemCount: 2, sharedFactCount: 1 },
          embeddingStatus: {
            mode: 'local' as const,
            modelKey: 'local:minilm',
            state: 'ready' as const,
            activeCount: 2,
            vectorizedCount: 1,
            privateVectorizedCount: 1,
            sharedVectorizedCount: 0,
            coverageRatio: 0.5,
          },
        },
        b: {
          revision: 1,
          agentId: 'b',
          indexStats: { activeItemCount: 2, sharedFactCount: 1 },
          embeddingStatus: {
            mode: 'local' as const,
            modelKey: 'local:minilm',
            state: 'ready' as const,
            activeCount: 2,
            vectorizedCount: 1,
            privateVectorizedCount: 1,
            sharedVectorizedCount: 0,
            coverageRatio: 0.5,
          },
        },
      },
    }
    const memStore = {
      getSnapshot: () => mockSnap,
      subscribe: () => () => {},
    }
    const live = createLiveSettingsAdapter({
      ctx: {
        get(key: string) {
          if (key === 'apsisMemoryClient') return { store: memStore }
          return undefined
        },
      },
    })
    try {
      const emb = live.memory.state.getSnapshot().embeddingStatus!
      // 2 private active (both vectorized) + 1 shared active (0 vectorized) => 2 / 3 (NOT 1 / 3!)
      expect(emb.activeCount).toBe(3)
      expect(emb.vectorizedCount).toBe(2)
    } finally {
      live.dispose()
    }
  })
})

describe('Transparent feedback', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('persists the general switch through the live core config form', async () => {
    let enabled = true
    const set = vi.fn(async (_key: string, value: boolean) => { enabled = value; return true })
    const form = {
      getSnapshot: () => ({ value: { feedbackProactiveSuggest: enabled }, status: 'ready', writable: true }),
      subscribe: () => () => {}, set,
    }
    const live = createLiveSettingsAdapter({ ctx: {
      configForms: { get: (name: string) => name === 'apsis-core-infra' ? form : undefined } as never,
    } })
    try {
      expect(live.plugins.state.getSnapshot().generalPrefs.feedbackProactiveSuggest).toBe(true)
      await live.plugins.setFeedbackProactiveSuggest(false)
      expect(set).toHaveBeenCalledWith('feedbackProactiveSuggest', false)
      expect(live.plugins.state.getSnapshot().generalPrefs.feedbackProactiveSuggest).toBe(false)
    } finally {
      live.dispose()
    }
  })

  it('reviews a private draft, protects edits, supports offline fallbacks and retries only on confirmation', async () => {
    await withMountedDom(async ({ root, doc, win, changeInputValue, dispatchWindowKeyDown }) => {
      const adapter = makeAdapter()
      const network = vi.fn()
      vi.stubGlobal('fetch', network)
      const github = vi.fn()
      win.open = github
      const blob = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:local')
      let topic: { drafts: AssistantDraft[] } = { drafts: [] }
      const listeners = new Set<() => void>()
      const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
      const env = { appVersion: '0.1.0', platform: 'darwin', arch: 'arm64' }
      const feedbackRedaction = feedbackRedactionHints({ username: 'fixture-login' }, 456)
      const services = {
        apsisCoreInfraClient: {
          store: { getSnapshot: () => ({ feedbackEnvironment: env, feedbackRedaction }), subscribe },
          getTopicStatus: () => 'unavailable',
          topicStore: () => ({ getSnapshot: () => topic, subscribe }),
        },
        apsisAgentProfileClient: {
          store: { getSnapshot: () => ({ sessions: { main: { presetId: 'apsis-chat' } } }), subscribe },
        },
        sessions: { list: { subscribe } },
        modelDirectories: { directoryFor: () => ({ store: {
          getSnapshot: () => ({ current: { provider: 'example', model: 'model-one' } }),
        } }) },
      }
      const ErrorCard = createApsisTurnErrorNodeSlot({ resolveT: () => tZh })
      const ctx = { get: (key: string) => services[key as keyof typeof services] }
      const bridge = createFeedbackBridge(ctx, () => 'main', tZh)
      await act(async () => {
        root.render(createElement(FeedbackProvider, {
          ctx, settings: adapter, bridge, t: tZh,
          children: [
            createElement(GeneralSection, { key: 'settings', adapter, t: tZh }),
            ...['NETWORK', 'INTERRUPTED'].map(code => createElement(ErrorCard, {
              key: code, sessionId: 's_main',
              node: { kind: 'turn-error', data: { code, message: 'DSH sk-private echoed-conversation' } },
            })),
          ],
        }))
      })
      const button = (text: string) => {
        const item = doc.body.querySelectorAll('button').find(b => b.textContent === text)
        if (!item) throw new Error('Missing button ' + text + ': ' + doc.body.textContent)
        return item
      }
      const click = async (text: string) => act(async () => { button(text).click(); await flushMicrotasks() })
      const editor = () => doc.body.querySelector('[data-apsis-feedback]')!
      const preview = () => JSON.parse(editor().querySelector('pre')!.textContent)
      const toggle = doc.body.querySelector('[data-testid="settings-feedback"]')!.querySelector('[role="switch"]')!
      expect(toggle.getAttribute('aria-label')).toBe(tZh('feedback.proactive'))
      expect(toggle.getAttribute('aria-checked')).toBe('true')
      await act(async () => toggle.click())
      expect(toggle.getAttribute('aria-checked')).toBe('false')
      await act(async () => toggle.click())
      await click('打开反馈')
      expect(button('确认提交').disabled).toBe(true)
      await click('查看将发送的内容')
      expect(preview()).toMatchObject({ source: 'settings', includeDiagnostics: true, diagnostics: env })
      const titleInput = editor().querySelectorAll('input').find(field => field.type === 'text')!
      act(() => changeInputValue(titleInput, 'My edits by fixture-login'))
      expect(preview().title).toBe('My edits by <USER>')
      expect(preview().diagnostics).not.toHaveProperty('feedbackRedaction')
      act(() => { dispatchWindowKeyDown({ key: 'Escape', isComposing: true }) })
      expect(editor()).toBeTruthy()
      topic = { drafts: [{
        id: 'draft', sessionId: 'main', expiresAt: Date.now() + 60000,
        category: 'feature', title: 'New draft', description: 'sk-private',
      }] }
      act(() => listeners.forEach(fn => fn()))
      expect(titleInput.value).toBe('My edits by fixture-login')
      expect(doc.activeElement).toBe(titleInput)
      await click('载入草稿')
      expect(editor().textContent).toContain(tZh('feedback.assistant'))
      await click('查看将发送的内容')
      expect(preview()).toMatchObject({ title: 'New draft', category: 'feature', description: '[REDACTED]' })
      await click('不再主动提议')
      expect(toggle.getAttribute('aria-checked')).toBe('false')
      expect(editor().textContent).toContain(tZh('feedback.muted'))
      expect(preview().title).toBe('New draft')
      act(() => { dispatchWindowKeyDown({ key: 'Escape' }) })
      expect(editor()).toBeNull()
      expect(doc.body.querySelectorAll('[data-apsis-error-action="feedback"]')).toHaveLength(1)
      await click('反馈此问题')
      await click('查看将发送的内容')
      expect(preview()).toMatchObject({ source: 'error-card', category: 'bug', diagnostics: {
        ...env, preset: 'apsis-chat', modelProvider: 'example', modelId: 'model-one',
        errorCode: 'NETWORK', errorCategory: 'network', errorSummary: tZh('chat.error.network'),
      } })
      expect(editor().textContent).not.toMatch(/echoed-conversation|private/)
      expect(editor().querySelector('input[type="checkbox"]')).toBeNull()
      expect(editor().textContent).toContain(tZh('feedback.privacy'))
      expect(preview().includeDiagnostics).toBe(true)
      expect(preview()).toHaveProperty('diagnostics')
      await click('GitHub 提交')
      expect(github).toHaveBeenCalledOnce()
      expect(github.mock.calls[0]![0]).toContain('errorSummary')
      await click('导出诊断包')
      expect(JSON.parse(await (blob.mock.calls[0]![0] as Blob).text())).toEqual(preview())
      expect(network).not.toHaveBeenCalled()
      const before = preview()
      let resolve!: (res: Response) => void
      network.mockReturnValueOnce(new Promise<Response>(done => { resolve = done }))
      await click('确认提交')
      expect(button('提交中…').disabled).toBe(true)
      act(() => { dispatchWindowKeyDown({ key: 'Escape' }) })
      expect(editor()).toBeTruthy()
      await act(async () => resolve(Response.json({ ok: false }, { status: 504 })))
      expect(editor().textContent).toContain('你的内容已保留')
      expect(preview()).toEqual(before)
      network.mockResolvedValueOnce(Response.json({ ok: true, issueNumber: 123 }))
      await click('确认提交')
      expect(network).toHaveBeenCalledTimes(2)
      expect(network.mock.calls[1]![0]).toBe('/api/apsis/feedback/submit')
      expect(JSON.parse(network.mock.calls[1]![1].body)).toEqual(before)
      expect(editor().textContent).toContain('反馈已收到，谢谢你的帮助（#123）')
      await click('关闭')
      act(() => root.render(null))
      bridge.dispose()
      expect(listeners.size).toBe(0)
      expect(editor()).toBeNull()
    })
  })
})

describe('UX-7.0 Shared Controls Infrastructure & UX-7.1 General Section', () => {
  it('GeneralSection renders slimmed 3-row Chat card, updated link labels, transcript help tip, and linked compaction number input', async () => {
    await withMountedDom(async ({ container, doc, root, changeInputValue, dispatchWindowKeyDown }) => {
      const adapter = makeAdapter('default')
      const onSaved = vi.fn()
      const onClose = vi.fn()

      act(() => {
        root.render(
          createElement(ApsisSettingsPage, {
            adapter,
            defaultSection: 'general',
            onClose,
            t: tZh,
          }),
        )
      })

      // No nested <main> landmark inside ApsisSettingsPage
      expect(container.querySelector('main')).toBeNull()
      const detailPane = container.querySelector('section[data-apsis-settings-detail]')!
      expect(detailPane).not.toBeNull()
      expect(detailPane.getAttribute('aria-label')).toBe(tZh('settings.detail.aria'))

      // Single-concept card title "对话" (no compound "启动与对话")
      const card = container.querySelector('[data-testid="settings-host-prefs"]')!
      expect(card.querySelector('h3')?.textContent).toBe('对话')
      expect(container.textContent).not.toContain('启动默认视图')
      expect(container.textContent).not.toContain('回复进行时按 Enter')
      expect(container.textContent).not.toContain('底部用量统计精度')
      expect(container.querySelector('[data-testid="settings-agent-defaults"]')).toBeNull()
      expect(container.querySelector('[data-testid="settings-lounge-defaults"]')).toBeNull()

      // Link opening updated labels ("内置浏览器" / "外部浏览器") + transient saved notice
      const linkSeg = container.querySelector('[data-testid="settings-general-link-opening"]')!
      const linkBtns = linkSeg.querySelectorAll('button[role="radio"]')
      expect(linkBtns.map(b => b.textContent)).toEqual(['内置浏览器', '外部浏览器'])
      const savedPill = container.querySelector('[data-testid="settings-saved-notice"]')!
      expect(savedPill.getAttribute('data-visible')).toBe('false')

      await act(async () => {
        linkBtns[1]!.click()
        await flushMicrotasks()
      })
      expect(adapter.plugins.state.getSnapshot().generalPrefs.linkOpening).toBe('new-tab')
      expect(savedPill.getAttribute('data-visible')).toBe('true')
      expect(savedPill.textContent).toContain(tZh('settings.common.saved'))

      // Switching section clears transient saved notice immediately
      act(() => {
        container.querySelector('[data-testid="settings-nav-appearance"]')!.click()
      })
      expect(savedPill.getAttribute('data-visible')).toBe('false')

      // Switch back to general and test transcriptView help tip + Escape isolation
      act(() => {
        container.querySelector('[data-testid="settings-nav-general"]')!.click()
      })
      const transcriptHelpBtn = container.querySelector('[data-testid="settings-transcript-view-help"]')!
      expect(transcriptHelpBtn).not.toBeNull()
      act(() => {
        transcriptHelpBtn.click()
      })
      const portaledTip = doc.body.querySelector('[data-apsis-help-tip-bubble="true"]')!
      expect(portaledTip).not.toBeNull()
      expect(portaledTip.getAttribute('role')).toBe('tooltip')
      expect(portaledTip.textContent).toContain('精简')
      expect(portaledTip.textContent).toContain('完整')

      // Escape dismisses tooltip WITHOUT closing ApsisSettingsPage
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(doc.body.querySelector('[data-apsis-help-tip-bubble="true"]')).toBeNull()
      expect(onClose).not.toHaveBeenCalled()

      // Direct GeneralSection render with numeric input two-way sync, clamping (99->85, 5->15), and Escape revert
      const updateSpy = vi.spyOn(adapter.memory, 'updateCompactionThresholdRatio')
      act(() => {
        root.render(createElement(GeneralSection, { adapter, t: tEn, onSaved }))
      })

      expect(container.querySelector('[data-testid="settings-host-prefs"] h3')?.textContent).toBe('Chat')
      const enLinkBtns = container
        .querySelector('[data-testid="settings-general-link-opening"]')!
        .querySelectorAll('button[role="radio"]')
      expect(enLinkBtns.map(b => b.textContent)).toEqual(['Built-in browser', 'External browser'])

      const slider = container.querySelector('[data-testid="settings-compaction-threshold-slider"]')!
      const numInput = container.querySelector('[data-testid="settings-compaction-threshold-input"]')!
      expect(slider.value).toBe('30')
      expect(numInput.value).toBe('30')

      // Typing in-range number syncs slider immediately without committing until Enter/blur
      act(() => {
        changeInputValue(numInput, '48')
      })
      expect(slider.value).toBe('48')
      expect(updateSpy).not.toHaveBeenCalled()

      // Pressing Enter commits once (and blur does not double-commit)
      await act(async () => {
        numInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        numInput.blur()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledTimes(1)
      expect(updateSpy).toHaveBeenLastCalledWith(0.48)
      expect(onSaved).toHaveBeenCalledTimes(1)

      // Typing out-of-range high value (99) clamps to 85 on blur
      act(() => {
        changeInputValue(numInput, '99')
      })
      await act(async () => {
        numInput.blur()
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledTimes(2)
      expect(updateSpy).toHaveBeenLastCalledWith(0.85)
      expect(slider.value).toBe('85')
      expect(numInput.value).toBe('85')

      // Typing out-of-range low value (5) clamps to 15 on Enter
      act(() => {
        changeInputValue(numInput, '5')
      })
      await act(async () => {
        numInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        await flushMicrotasks()
      })
      expect(updateSpy).toHaveBeenCalledTimes(3)
      expect(updateSpy).toHaveBeenLastCalledWith(0.15)
      expect(slider.value).toBe('15')
      expect(numInput.value).toBe('15')

      // Typing a draft and pressing Escape reverts to last committed (15) without writing
      act(() => {
        changeInputValue(numInput, '72')
      })
      expect(slider.value).toBe('72')
      act(() => {
        numInput.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      expect(slider.value).toBe('15')
      expect(numInput.value).toBe('15')
      expect(updateSpy).toHaveBeenCalledTimes(3)
    })
  })

  it('auto-fades transient saved notice after timeout and prunes stale General search keywords', async () => {
    vi.useFakeTimers()
    try {
      await withMountedDom(async ({ container, root, changeInputValue }) => {
        const adapter = makeAdapter('default')

        act(() => {
          root.render(createElement(ApsisSettingsPage, { adapter, defaultSection: 'general', t: tZh }))
        })

        // Trigger a save -> pill becomes visible, then auto-hides after DEFAULT_SAVED_NOTICE_DURATION_MS
        const transcriptBtns = container
          .querySelector('[data-testid="settings-general-transcript-view"]')!
          .querySelectorAll('button[role="radio"]')
        await act(async () => {
          transcriptBtns[0]!.click()
          await flushMicrotasks()
        })
        const savedPill = container.querySelector('[data-testid="settings-saved-notice"]')!
        expect(savedPill.getAttribute('data-visible')).toBe('true')

        act(() => {
          vi.advanceTimersByTime(DEFAULT_SAVED_NOTICE_DURATION_MS + 50)
        })
        expect(savedPill.getAttribute('data-visible')).toBe('false')

        // Stale General keywords ("接力", "relay", "startup") must not match General anymore
        const searchInput = container.querySelector('[data-testid="settings-nav-search"]')!
        for (const stale of ['接力', 'relay', 'startup']) {
          act(() => {
            changeInputValue(searchInput, stale)
          })
          const ids = container
            .querySelectorAll('[data-apsis-settings-nav-item]')
            .map(el => el.getAttribute('data-apsis-settings-nav-item'))
          expect(ids, `stale keyword "${stale}" should not match general`).not.toContain('general')
        }

        // Valid General keywords ("压缩", "compaction", "链接") still match General
        for (const valid of ['压缩', 'compaction', '链接']) {
          act(() => {
            changeInputValue(searchInput, valid)
          })
          const ids = container
            .querySelectorAll('[data-apsis-settings-nav-item]')
            .map(el => el.getAttribute('data-apsis-settings-nav-item'))
          expect(ids, `valid keyword "${valid}" should match general`).toContain('general')
        }
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('clamps FieldHelpTip strictly inside viewport bounds across left, right, top, and bottom edges', () => {
    // Left edge near 0 -> clamped to safeMargin (12), never negative
    const leftClamped = computeClampedHelpTipCoords({
      triggerRect: { left: 4, top: 200, right: 20, bottom: 216, width: 16, height: 16 },
      bubbleWidth: 280,
      bubbleHeight: 64,
      viewportWidth: 1360,
      viewportHeight: 860,
    })
    expect(leftClamped.left).toBe(12)
    expect(leftClamped.placement).toBe('above')

    // Right edge near 1360 -> right boundary stays <= 1360 - 12
    const rightClamped = computeClampedHelpTipCoords({
      triggerRect: { left: 1336, top: 200, right: 1352, bottom: 216, width: 16, height: 16 },
      bubbleWidth: 280,
      bubbleHeight: 64,
      viewportWidth: 1360,
      viewportHeight: 860,
    })
    expect(rightClamped.left + 280).toBeLessThanOrEqual(1360 - 12)

    // Near top edge -> flips cleanly to 'below' so it never clips above viewport
    const topFlipped = computeClampedHelpTipCoords({
      triggerRect: { left: 400, top: 18, right: 416, bottom: 34, width: 16, height: 16 },
      bubbleWidth: 240,
      bubbleHeight: 80,
      viewportWidth: 1360,
      viewportHeight: 860,
    })
    expect(topFlipped.placement).toBe('below')
    expect(topFlipped.top).toBeGreaterThanOrEqual(34)
  })

  it('exercises SettingsCheckbox, SettingsSelect chevron wrapper, SettingsEmptyState, and UX-7.0 CSS contracts', async () => {
    await withMountedDom(async ({ container, root, changeSelectValue }) => {
      const onCheck = vi.fn()
      const onSelect = vi.fn()

      act(() => {
        root.render(
          createElement(
            'div',
            null,
            createElement(SettingsCheckbox, {
              checked: false,
              onChange: onCheck,
              label: '启用暖香槟勾选',
              description: '跨平台一致视觉',
              'data-testid': 'ux7-checkbox',
            }),
            createElement(SettingsCheckbox, {
              checked: true,
              disabled: true,
              onChange: onCheck,
              label: '禁用项',
              'data-testid': 'ux7-checkbox-disabled',
            }),
            createElement(
              SettingsSelect,
              {
                value: 'a',
                onChange: e => onSelect(e.target.value),
                'data-testid': 'ux7-select',
              },
              createElement('option', { value: 'a' }, 'Option A'),
              createElement('option', { value: 'b' }, 'Option B'),
            ),
            createElement(SettingsEmptyState, {
              message: '空态居中',
              action: createElement(SettingsButton, { variant: 'default' }, '添加'),
            }),
            createElement(FieldHelpTip, {
              text: '说明文案',
              'data-testid': 'ux7-help-trigger',
              tooltipTestId: 'ux7-help-bubble',
            }),
          ),
        )
      })

      // Checkbox interactive toggle + disabled guard
      const cb = container.querySelector('[data-testid="ux7-checkbox"]')!
      expect(cb.checked).toBe(false)
      act(() => {
        cb.click()
      })
      expect(onCheck).toHaveBeenCalledWith(true)

      const disabledCb = container.querySelector('[data-testid="ux7-checkbox-disabled"]')!
      expect(disabledCb.disabled).toBe(true)
      act(() => {
        disabledCb.click()
      })
      expect(onCheck).toHaveBeenCalledTimes(1)

      // Select wrapper has chevron SVG and preserves select change interaction
      const selectWrap = container.querySelector('[data-apsis-select-wrap]')!
      expect(selectWrap).not.toBeNull()
      expect(selectWrap.querySelector('svg')).not.toBeNull()
      const selectEl = container.querySelector('[data-testid="ux7-select"]')!
      act(() => {
        changeSelectValue(selectEl, 'b')
      })
      expect(onSelect).toHaveBeenCalledWith('b')

      // Static CSS hygiene verification for UX-7.0 fixes
      const controlsCss = readFileSync(
        resolve(__dirname, '../src/client/settings/components/SettingsControls.module.css'),
        'utf8',
      )
      expect(controlsCss).not.toContain('.row + .row')
      expect(controlsCss).toContain('.selectChevron')
      expect(controlsCss).not.toMatch(/\.select\s*\{[^}]*background-color:\s*var\(--apsis-surface-2\)/u)
      expect(controlsCss).toContain('.buttonPrimary:disabled')
      expect(controlsCss).toContain('.buttonDanger:disabled')
      expect(controlsCss).not.toMatch(/\.sliderWrap\s*\{[^}]*min-width:\s*var\(--apsis-settings-field-min-w\)/u)
      expect(controlsCss).toMatch(/\.slider\s*\{[^}]*min-width:\s*0;/u)
      expect(controlsCss).toMatch(/\.emptyState\s*\{[^}]*flex-direction:\s*column;/u)
      expect(controlsCss).toMatch(/\.rowLabelLine\s*\{[^}]*font-size:\s*var\(--apsis-type-md\)/u)
      expect(controlsCss).toMatch(/\.rowLabel\s*\{[^}]*font-size:\s*var\(--apsis-type-md\)/u)

      // P3-3: outer .modelSelect wrapper must not clip inner <select> focus-visible outline
      const opsCss = readFileSync(
        resolve(__dirname, '../src/client/settings/components/OpsSections.module.css'),
        'utf8',
      )
      expect(opsCss).not.toMatch(/\.modelSelect\s*\{[^}]*overflow:\s*hidden/u)
    })
  })

  it('P2-1 & P2-2: clicking Reset Default discards unsaved draft without intermediate write, and clearing input reverts to last committed value', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      await adapter.memory.updateCompactionThresholdRatio(0.55)

      let releaseSlowWrite: (() => void) | null = null
      const origUpdate = adapter.memory.updateCompactionThresholdRatio.bind(adapter.memory)
      const recordedRatios: number[] = []
      vi.spyOn(adapter.memory, 'updateCompactionThresholdRatio').mockImplementation(async ratio => {
        recordedRatios.push(ratio)
        if (releaseSlowWrite === null && ratio === 0.72) {
          await new Promise<void>(resolve => {
            releaseSlowWrite = resolve
          })
        }
        await origUpdate(ratio)
      })

      act(() => {
        root.render(createElement(ApsisSettingsPage, { adapter, defaultSection: 'general', t: tZh }))
      })

      const slider = container.querySelector('[data-testid="settings-compaction-threshold-slider"]')!
      const numInput = container.querySelector('[data-testid="settings-compaction-threshold-input"]')!
      const resetBtn = container.querySelector('[data-testid="settings-compaction-reset-default"]')!
      expect(slider.value).toBe('55')
      expect(numInput.value).toBe('55')
      expect(resetBtn.disabled).toBe(false)

      // P2-1: type 72 without Enter, then pointerdown + mousedown on Reset Default -> input blur -> click Reset Default
      act(() => {
        changeInputValue(numInput, '72')
      })
      expect(slider.value).toBe('72')

      await act(async () => {
        resetBtn.dispatchEvent(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }))
        resetBtn.dispatchEvent(createFakeEvent('mousedown', { bubbles: true, cancelable: true }))
        numInput.blur()
        resetBtn.click()
        await flushMicrotasks()
      })

      expect(recordedRatios).toEqual([0.3])
      expect(slider.value).toBe('30')
      expect(numInput.value).toBe('30')
      expect(resetBtn.disabled).toBe(true)

      // P2-2: starting from committed 30%, type 48 (preview), clear to '', blur -> must revert to 30% (not 48%)
      act(() => {
        changeInputValue(numInput, '48')
      })
      expect(slider.value).toBe('48')
      act(() => {
        changeInputValue(numInput, '')
      })
      await act(async () => {
        numInput.blur()
        await flushMicrotasks()
      })
      expect(numInput.value).toBe('30')
      expect(slider.value).toBe('30')
      expect(recordedRatios).toEqual([0.3])

      // Focusing and blurring the slider afterwards must NOT commit the abandoned 48% preview
      await act(async () => {
        slider.focus()
        slider.blur()
        await flushMicrotasks()
      })
      expect(recordedRatios).toEqual([0.3])
    })
  })

  it('P2-3: FieldHelpTip yields Escape to active editable input & IME, and clears pinned state when focus moves to another trigger', async () => {
    await withMountedDom(async ({ container, doc, root, changeInputValue, dispatchWindowKeyDown }) => {
      const adapter = makeAdapter('default')
      const updateSpy = vi.spyOn(adapter.memory, 'updateCompactionThresholdRatio')

      act(() => {
        root.render(createElement(ApsisSettingsPage, { adapter, defaultSection: 'general', t: tZh }))
      })

      const slider = container.querySelector('[data-testid="settings-compaction-threshold-slider"]')!
      const numInput = container.querySelector('[data-testid="settings-compaction-threshold-input"]')!
      const transcriptHelp = container.querySelector('[data-testid="settings-transcript-view-help"]')!
      const compactionHelp = container.querySelector('[data-testid="settings-compaction-threshold-help"]')!

      // Focus input, type 48, and hover over adjacent ? so FieldHelpTip is open while input is focused
      act(() => {
        changeInputValue(numInput, '48')
      })
      expect(doc.activeElement).toBe(numInput)
      act(() => {
        compactionHelp.parentElement!.dispatchEvent(createFakeEvent('mouseover', { bubbles: true }))
        compactionHelp.parentElement!.dispatchEvent(createFakeEvent('mouseenter', { bubbles: false }))
      })
      expect(doc.body.querySelectorAll('[data-apsis-help-tip-bubble="true"]').length).toBe(1)

      // Verify IME Escape (isComposing: true) is NOT intercepted by FieldHelpTip:
      const imeEvt = createFakeEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
        isComposing: true,
      })
      act(() => {
        // Trigger window capture listener first, then bubble from numInput (real DOM order)
        ;(doc.defaultView.dispatchEvent as (e: ReturnType<typeof createFakeEvent>) => boolean)(imeEvt)
        numInput.dispatchEvent(imeEvt)
      })
      expect(imeEvt.defaultPrevented).toBe(false)
      expect(numInput.value).toBe('48')

      // Real non-IME Escape while numInput is focused: window capture yields to editable input, numInput reverts 48 -> 30
      const escEvt = createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      act(() => {
        ;(doc.defaultView.dispatchEvent as (e: ReturnType<typeof createFakeEvent>) => boolean)(escEvt)
        if (!escEvt.propagationStopped) {
          numInput.dispatchEvent(escEvt)
        }
      })
      expect(slider.value).toBe('30')
      expect(numInput.value).toBe('30')
      await act(async () => {
        numInput.blur()
        await flushMicrotasks()
      })
      expect(updateSpy).not.toHaveBeenCalled()

      // Pin first ? button via click, then Tab/focus second ? button -> only 1 bubble may exist
      act(() => {
        transcriptHelp.focus()
        transcriptHelp.click()
      })
      expect(doc.body.querySelectorAll('[data-apsis-help-tip-bubble="true"]').length).toBe(1)

      act(() => {
        transcriptHelp.blur()
        compactionHelp.focus()
      })
      expect(doc.body.querySelectorAll('[data-apsis-help-tip-bubble="true"]').length).toBe(1)
      expect(
        doc.body.querySelector('[data-apsis-help-tip-bubble="true"]')?.textContent,
      ).toContain('30%')

      // Escape while non-editable ? trigger is focused closes tooltip
      act(() => {
        dispatchWindowKeyDown({ key: 'Escape' })
      })
      expect(doc.body.querySelectorAll('[data-apsis-help-tip-bubble="true"]').length).toBe(0)
    })
  })

  it('P2-4 & P3-1: keeps compaction lock independent across concurrent pref saves and clears stale saved notice on failure', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      let resolveCompaction: (() => void) | null = null
      let shouldFailNextCompaction = false
      const origUpdate = adapter.memory.updateCompactionThresholdRatio.bind(adapter.memory)

      vi.spyOn(adapter.memory, 'updateCompactionThresholdRatio').mockImplementation(async ratio => {
        if (shouldFailNextCompaction) {
          throw new Error('disk full')
        }
        await new Promise<void>(resolve => {
          resolveCompaction = resolve
        })
        await origUpdate(ratio)
      })

      act(() => {
        root.render(createElement(ApsisSettingsPage, { adapter, defaultSection: 'general', t: tZh }))
      })

      const slider = container.querySelector('[data-testid="settings-compaction-threshold-slider"]')!
      const numInput = container.querySelector('[data-testid="settings-compaction-threshold-input"]')!
      const linkBtns = container
        .querySelector('[data-testid="settings-general-link-opening"]')!
        .querySelectorAll('button[role="radio"]')
      const savedPill = container.querySelector('[data-testid="settings-saved-notice"]')!

      // Start slow compaction save (48%) -> compaction inputs are locked
      act(() => {
        changeInputValue(numInput, '48')
      })
      act(() => {
        numInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      expect(slider.disabled).toBe(true)
      expect(numInput.disabled).toBe(true)

      // P2-4: Toggle link opening while compaction save is still pending -> compaction lock MUST stay active
      await act(async () => {
        linkBtns[1]!.click()
        await flushMicrotasks()
      })
      expect(adapter.plugins.state.getSnapshot().generalPrefs.linkOpening).toBe('new-tab')
      expect(slider.disabled).toBe(true)
      expect(numInput.disabled).toBe(true)

      // Finish compaction save -> unlocks & shows transient saved notice
      await act(async () => {
        resolveCompaction?.()
        await flushMicrotasks()
      })
      expect(slider.disabled).toBe(false)
      expect(numInput.disabled).toBe(false)
      expect(slider.value).toBe('48')
      expect(savedPill.getAttribute('data-visible')).toBe('true')

      // P3-1: Within 1.8s, trigger a failing compaction save (64%) -> stale saved notice clears immediately & error banner shows alone
      shouldFailNextCompaction = true
      act(() => {
        changeInputValue(numInput, '64')
      })
      await act(async () => {
        numInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        await flushMicrotasks()
      })
      expect(savedPill.getAttribute('data-visible')).toBe('false')
      expect(container.textContent).toContain('disk full')
      expect(slider.value).toBe('48')
      expect(numInput.value).toBe('48')
    })
  })

  it('P3-2: SettingsSlider cancels pending debounce commit when external authoritative value updates or Escape reverts', async () => {
    vi.useFakeTimers()
    try {
      await withMountedDom(async ({ container, root, changeInputValue }) => {
        const onCommit = vi.fn()
        let currentVal = 30
        const renderSlider = (val: number): void => {
          currentVal = val
          root.render(
            createElement(SettingsSlider, {
              value: currentVal,
              min: 15,
              max: 85,
              step: 1,
              commitDebounceMs: 250,
              showNumberInput: true,
              'data-testid': 'debounced-slider',
              numberInputTestId: 'debounced-number',
              onChange: next => renderSlider(next),
              onCommit,
            }),
          )
        }

        act(() => {
          renderSlider(30)
        })

        const slider = container.querySelector('[data-testid="debounced-slider"]')!
        act(() => {
          changeInputValue(slider, '45')
          slider.dispatchEvent(createFakeEvent('pointerup', { bubbles: true }))
        })

        // Before 250ms debounce fires, authoritative external sync updates value to 61
        act(() => {
          vi.advanceTimersByTime(100)
          renderSlider(61)
        })

        // Advance well past original 250ms deadline -> stale 45 MUST NOT commit
        act(() => {
          vi.advanceTimersByTime(400)
        })
        expect(onCommit).not.toHaveBeenCalled()
        expect(slider.value).toBe('61')

        // Now drag to 70, release to arm debounce, then Escape in number input -> cancels timer & reverts to 61
        const numInput = container.querySelector('[data-testid="debounced-number"]')!
        act(() => {
          changeInputValue(slider, '70')
          slider.dispatchEvent(createFakeEvent('pointerup', { bubbles: true }))
        })
        expect(slider.value).toBe('70')
        act(() => {
          numInput.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        })
        act(() => {
          vi.advanceTimersByTime(400)
        })
        expect(onCommit).not.toHaveBeenCalled()
        expect(slider.value).toBe('61')
        expect(numInput.value).toBe('61')

        // Second drag starting during debounce window cancels first pending timer (only final release commits)
        act(() => {
          changeInputValue(slider, '45')
          slider.dispatchEvent(createFakeEvent('pointerup', { bubbles: true }))
        })
        act(() => {
          vi.advanceTimersByTime(120)
          changeInputValue(slider, '60')
        })
        act(() => {
          vi.advanceTimersByTime(200)
        })
        expect(onCommit).not.toHaveBeenCalled()
        act(() => {
          slider.dispatchEvent(createFakeEvent('pointerup', { bubbles: true }))
          vi.advanceTimersByTime(260)
        })
        expect(onCommit).toHaveBeenCalledTimes(1)
        expect(onCommit).toHaveBeenLastCalledWith(60)
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('R2 P2-1, P3-1, P3-2, P3-3 & P3-4: authoritative catch-up, out-of-range reset, pointercancel, ordered feedback, and singleton FieldHelpTip', async () => {
    await withMountedDom(async ({ container, doc, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      let releaseFirstWrite: (() => void) | null = null
      const origUpdate = adapter.memory.updateCompactionThresholdRatio.bind(adapter.memory)
      const recordedRatios: number[] = []
      vi.spyOn(adapter.memory, 'updateCompactionThresholdRatio').mockImplementation(async ratio => {
        recordedRatios.push(ratio)
        if (recordedRatios.length === 1) {
          await new Promise<void>(resolve => {
            releaseFirstWrite = resolve
          })
        }
        await origUpdate(ratio)
      })

      act(() => {
        root.render(createElement(ApsisSettingsPage, { adapter, defaultSection: 'general', t: tZh }))
      })

      // R2 P3-2: from default 30%, typing out-of-range '99' enables Reset Default and clicking it resets cleanly with 0 writes
      let numInput = container.querySelector('[data-testid="settings-compaction-threshold-input"]')!
      let slider = container.querySelector('[data-testid="settings-compaction-threshold-slider"]')!
      let resetBtn = container.querySelector('[data-testid="settings-compaction-reset-default"]')!
      expect(resetBtn.disabled).toBe(true)
      act(() => {
        changeInputValue(numInput, '99')
      })
      expect(resetBtn.disabled).toBe(false)
      await act(async () => {
        resetBtn.dispatchEvent(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }))
        resetBtn.dispatchEvent(createFakeEvent('mousedown', { bubbles: true, cancelable: true }))
        numInput.blur()
        resetBtn.click()
        await flushMicrotasks()
      })
      expect(numInput.value).toBe('30')
      expect(slider.value).toBe('30')
      expect(resetBtn.disabled).toBe(true)
      expect(recordedRatios).toEqual([])

      // R2 P2-1: slow write 48 -> switch section & return -> type 48 -> release slow write (Store=48) -> Escape stays 48 -> submit 30 succeeds!
      act(() => {
        changeInputValue(numInput, '48')
      })
      act(() => {
        numInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      act(() => {
        container.querySelector('[data-testid="settings-nav-appearance"]')!.click()
      })
      act(() => {
        container.querySelector('[data-testid="settings-nav-general"]')!.click()
      })
      numInput = container.querySelector('[data-testid="settings-compaction-threshold-input"]')!
      slider = container.querySelector('[data-testid="settings-compaction-threshold-slider"]')!
      act(() => {
        changeInputValue(numInput, '48')
      })
      await act(async () => {
        releaseFirstWrite?.()
        await flushMicrotasks()
      })
      expect(adapter.memory.state.getSnapshot().autoCompactionThresholdRatio).toBeCloseTo(0.48, 5)

      act(() => {
        numInput.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      expect(numInput.value).toBe('48')
      expect(slider.value).toBe('48')

      act(() => {
        changeInputValue(numInput, '30')
      })
      await act(async () => {
        numInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        await flushMicrotasks()
      })
      expect(recordedRatios).toEqual([0.48, 0.3])
      expect(adapter.memory.state.getSnapshot().autoCompactionThresholdRatio).toBeCloseTo(0.3, 5)

      // R2 P3-3: pointerdown -> pointercancel on Reset Default does not swallow subsequent normal blur commit
      resetBtn = container.querySelector('[data-testid="settings-compaction-reset-default"]')!
      act(() => {
        changeInputValue(numInput, '72')
      })
      await act(async () => {
        resetBtn.dispatchEvent(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }))
        resetBtn.dispatchEvent(createFakeEvent('pointercancel', { bubbles: true, cancelable: true }))
        numInput.blur()
        await flushMicrotasks()
      })
      expect(recordedRatios).toEqual([0.48, 0.3, 0.72])
      expect(slider.value).toBe('72')

      // R2 P3-1: earlier slow compaction success does not resurrect saved notice after newer failing linkOpening save
      let releaseSlowCompaction: (() => void) | null = null
      vi.spyOn(adapter.memory, 'updateCompactionThresholdRatio').mockImplementationOnce(async ratio => {
        await new Promise<void>(resolve => {
          releaseSlowCompaction = resolve
        })
        await origUpdate(ratio)
      })
      vi.spyOn(adapter.plugins, 'setLinkOpening').mockRejectedValueOnce(new Error('link pref failed'))

      act(() => {
        changeInputValue(numInput, '55')
      })
      act(() => {
        numInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      const linkBtns = container
        .querySelector('[data-testid="settings-general-link-opening"]')!
        .querySelectorAll('button[role="radio"]')
      await act(async () => {
        linkBtns[1]!.click()
        await flushMicrotasks()
      })
      const savedPill = container.querySelector('[data-testid="settings-saved-notice"]')!
      expect(container.textContent).toContain('link pref failed')
      expect(savedPill.getAttribute('data-visible')).toBe('false')

      await act(async () => {
        releaseSlowCompaction?.()
        await flushMicrotasks()
      })
      expect(savedPill.getAttribute('data-visible')).toBe('false')
      expect(container.textContent).toContain('link pref failed')

      // R2 P3-4: pinning first ? then hovering second ? (without focusing) keeps strictly 1 tooltip open
      const transcriptHelp = container.querySelector('[data-testid="settings-transcript-view-help"]')!
      const compactionHelp = container.querySelector('[data-testid="settings-compaction-threshold-help"]')!
      act(() => {
        transcriptHelp.click()
      })
      expect(doc.body.querySelectorAll('[data-apsis-help-tip-bubble="true"]').length).toBe(1)

      act(() => {
        compactionHelp.parentElement!.dispatchEvent(createFakeEvent('mouseover', { bubbles: true }))
        compactionHelp.parentElement!.dispatchEvent(createFakeEvent('mouseenter', { bubbles: false }))
      })
      expect(doc.body.querySelectorAll('[data-apsis-help-tip-bubble="true"]').length).toBe(1)
      expect(
        doc.body.querySelector('[data-apsis-help-tip-bubble="true"]')?.textContent,
      ).toContain('30%')
    })
  })

  it('R3 P2-1: slow compaction failure after fast linkOpening success still shows error banner and clears saved notice, while superseded same-field failure stays ignored', async () => {
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      let rejectSlowCompaction: ((err: Error) => void) | null = null
      vi.spyOn(adapter.memory, 'updateCompactionThresholdRatio').mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSlowCompaction = reject
          }),
      )

      act(() => {
        root.render(createElement(ApsisSettingsPage, { adapter, defaultSection: 'general', t: tZh }))
      })

      const slider = container.querySelector('[data-testid="settings-compaction-threshold-slider"]')!
      const numInput = container.querySelector('[data-testid="settings-compaction-threshold-input"]')!
      const linkBtns = container
        .querySelector('[data-testid="settings-general-link-opening"]')!
        .querySelectorAll('button[role="radio"]')
      const savedPill = container.querySelector('[data-testid="settings-saved-notice"]')!

      // 1. Type 52% then immediately click External browser (blur triggers slow compaction write, click succeeds linkOpening)
      act(() => {
        changeInputValue(numInput, '52')
      })
      await act(async () => {
        numInput.blur()
        linkBtns[1]!.click()
        await flushMicrotasks()
      })
      expect(adapter.plugins.state.getSnapshot().generalPrefs.linkOpening).toBe('new-tab')
      expect(savedPill.getAttribute('data-visible')).toBe('true')

      // 2. Compaction write fails -> MUST rollback to 30%, show error banner, and clear saved notice!
      await act(async () => {
        rejectSlowCompaction?.(new Error('compaction persist rejected'))
        await flushMicrotasks()
      })
      expect(slider.value).toBe('30')
      expect(numInput.value).toBe('30')
      expect(container.textContent).toContain('compaction persist rejected')
      expect(savedPill.getAttribute('data-visible')).toBe('false')

      // 3. Same-field retry supersedes older failure: first linkOpening click fails late after second succeeds -> saved notice stays intact & stale error ignored
      let rejectFirstLink: ((err: Error) => void) | null = null
      const origSetLink = adapter.plugins.setLinkOpening.bind(adapter.plugins)
      vi.spyOn(adapter.plugins, 'setLinkOpening')
        .mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, reject) => {
              rejectFirstLink = reject
            }),
        )
        .mockImplementationOnce(mode => origSetLink(mode))

      act(() => {
        linkBtns[0]!.click()
      })
      await act(async () => {
        linkBtns[1]!.click()
        await flushMicrotasks()
      })
      expect(savedPill.getAttribute('data-visible')).toBe('true')

      await act(async () => {
        rejectFirstLink?.(new Error('stale link error'))
        await flushMicrotasks()
      })
      expect(savedPill.getAttribute('data-visible')).toBe('true')
      expect(container.textContent).not.toContain('stale link error')
    })
  })
})

describe('UX-7.2 Appearance & UX-7.3 Shortcuts', () => {
  it('UX-7.2: removes all 12 duplicated home window controls, cleans 4 compound titles, prunes stale nav keywords, and portals frosted glass combobox menus into document.body', async () => {
    await withMountedDom(async ({ container, doc, root, changeInputValue }) => {
      const adapter = makeAdapter('default')

      act(() => {
        root.render(createElement(ApsisSettingsPage, { adapter, defaultSection: 'appearance', t: tZh }))
      })

      // 1. Clean single-concept titles in ZH
      expect(container.querySelector('[data-testid="settings-appearance-interface"] h3')?.textContent).toBe('界面')
      expect(container.querySelector('[data-testid="settings-appearance-typography"] h3')?.textContent).toBe('排版')
      expect(container.textContent).toContain('正文字体')
      expect(container.textContent).not.toContain('语言与动效')
      expect(container.textContent).not.toContain('字体与字号')
      expect(container.textContent).not.toContain('界面与正文字体')

      // Open sans combobox -> portaled into document.body with curated group title "精选字体" (no "内置与精选字体")
      const sansBtn = container
        .querySelector('[data-testid="sans-font-combobox"]')!
        .querySelector('button')!
      act(() => {
        sansBtn.click()
      })
      const sansMenuZh = doc.body.querySelector('[data-apsis-combobox-menu="sans-font-combobox"]')!
      expect(sansMenuZh).not.toBeNull()
      expect(sansMenuZh.parentNode).toBe(doc.body)
      expect(sansMenuZh.getAttribute('data-apsis-theme')).toBeTruthy()
      expect(sansMenuZh.textContent).toContain('精选字体')
      expect(sansMenuZh.textContent).not.toContain('内置与精选字体')

      // 2. All 12 duplicated Home Window controls are absent from AppearanceSection
      expect(container.querySelector('input[type="file"]')).toBeNull()
      expect(container.querySelector('[data-testid="settings-window-finetune-disclosure"]')).toBeNull()
      expect(container.querySelector('[data-testid="expand-reference-city-btn"]')).toBeNull()
      expect(container.querySelector('[data-testid="apply-reference-city-btn"]')).toBeNull()
      for (const removedControlLabel of [
        tZh('home.env.section.time'),
        tZh('home.env.section.weather'),
        tZh('home.env.section.backdrop'),
        tZh('home.env.section.quality'),
        tZh('home.env.glassClarity'),
        tZh('home.env.themeTint'),
        tZh('home.env.dayCeiling'),
        tZh('home.env.density'),
        tZh('home.env.hideAwayWhenEmpty'),
      ]) {
        expect(
          container.querySelector(`[aria-label="${removedControlLabel}"]`),
          `removed home window control "${removedControlLabel}" should not render`,
        ).toBeNull()
      }
      // Live Weather card shows title + accurate top-right hint + SettingsSelect chevron + helpTip on Reference City (and no home window reset button)
      const weatherCard = container.querySelector('[data-testid="reference-city-console"]')!
      expect(weatherCard.textContent).not.toContain(tZh('home.env.reset'))
      expect(weatherCard.querySelector('h3')?.textContent).toBe('实时天气')
      expect(weatherCard.textContent).toContain('首屏右上角')
      expect(weatherCard.textContent).not.toContain('右下角')
      expect(weatherCard.querySelector('[data-testid="settings-weather-city-help"]')).not.toBeNull()
      const providerWrap = weatherCard.querySelector('[data-apsis-select-wrap]')!
      expect(providerWrap).not.toBeNull()
      expect(providerWrap.querySelector('svg')).not.toBeNull()

      // 3. Stale appearance search keywords no longer match 'appearance'; valid keywords still match
      const navSearch = container.querySelector('[data-testid="settings-nav-search"]')!
      for (const stale of ['画质', '玻璃', '窗景', '雨窗', 'backdrop', 'glass', 'window', 'rain']) {
        act(() => {
          changeInputValue(navSearch, stale)
        })
        const matchedIds = container
          .querySelectorAll('[data-apsis-settings-nav-item]')
          .map(el => el.getAttribute('data-apsis-settings-nav-item'))
        expect(matchedIds, `stale keyword "${stale}" should not match appearance`).not.toContain('appearance')
      }
      for (const valid of ['外观', '主题', '排版', '实时天气', 'typography', 'weather', 'interface']) {
        act(() => {
          changeInputValue(navSearch, valid)
        })
        const matchedIds = container
          .querySelectorAll('[data-apsis-settings-nav-item]')
          .map(el => el.getAttribute('data-apsis-settings-nav-item'))
        expect(matchedIds, `valid keyword "${valid}" should match appearance`).toContain('appearance')
      }

      // 4. Clean single-concept titles & top-right hint in EN
      act(() => {
        root.render(createElement(AppearanceSection, { adapter, t: tEn }))
      })
      expect(container.querySelector('[data-testid="settings-appearance-interface"] h3')?.textContent).toBe('Interface')
      expect(container.querySelector('[data-testid="settings-appearance-typography"] h3')?.textContent).toBe('Typography')
      expect(container.textContent).toContain('Body font')
      expect(container.textContent).not.toContain('Language & Motion')
      expect(container.textContent).not.toContain('Interface & reading font')
      expect(container.querySelector('[data-testid="reference-city-console"] h3')?.textContent).toBe('Live Weather')
      expect(container.querySelector('[data-testid="reference-city-console"]')?.textContent).toContain('top-right')
      expect(container.querySelector('[data-testid="reference-city-console"]')?.textContent).not.toContain('bottom-right')

      const enSansBtn = container
        .querySelector('[data-testid="sans-font-combobox"]')!
        .querySelector('button')!
      act(() => {
        enSansBtn.click()
      })
      const sansMenuEn = doc.body.querySelector('[data-apsis-combobox-menu="sans-font-combobox"]')!
      expect(sansMenuEn.textContent).toContain('Curated fonts')
      expect(sansMenuEn.textContent).not.toContain('Bundled & curated fonts')

      // 5. Frosted glass portal CSS + single-row weather provider CSS contract
      const appearanceCss = readFileSync(
        resolve(__dirname, '../src/client/settings/components/AppearanceSection.module.css'),
        'utf8',
      )
      expect(appearanceCss).toMatch(/\.comboboxMenu\s*\{[^}]*background:\s*var\(--apsis-lounge-overlay-fill\)/u)
      expect(appearanceCss).toMatch(
        /\.comboboxMenu\s*\{[^}]*-webkit-backdrop-filter:\s*var\(--apsis-glass-filter\);[^}]*backdrop-filter:\s*var\(--apsis-glass-filter\);/u,
      )
      expect(appearanceCss).toMatch(/\.comboboxMenuPortaled\s*\{[^}]*position:\s*fixed;/u)
      expect(appearanceCss).toMatch(/\.weatherProviderControl\s*\{[^}]*flex-wrap:\s*nowrap;/u)
      expect(appearanceCss).toContain('@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))')
    })
  })

  it('UX-7.2: Live Weather suppresses amber warning when sync is off, warns only when sync is on without city, and commits city on pick/Enter/blur with IME & Escape guards', async () => {
    await withMountedDom(async ({ container, doc, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      await adapter.appearance.weatherClient.configure({
        enabled: false,
        city: '',
        provider: 'met-norway',
      })

      const configureSpy = vi.spyOn(adapter.appearance.weatherClient, 'configure')
      const onSaved = vi.fn()
      const onClearSaved = vi.fn()

      act(() => {
        root.render(createElement(AppearanceSection, { adapter, t: tZh, onSaved, onClearSaved }))
      })

      // 1. Sync OFF + empty city -> ZERO amber warning banner & Sync Now disabled
      expect(container.querySelector('[data-testid="live-weather-warn-banner"]')).toBeNull()
      expect(container.textContent).not.toContain(tZh('home.env.realWeather.noCity'))
      expect(container.querySelector('[data-testid="live-weather-refresh-btn"]')!.disabled).toBe(true)

      // 2. Turn sync ON while city is still empty -> amber warning appears & Sync Now stays disabled
      await act(async () => {
        container.querySelector('[data-testid="live-weather-sync-toggle"]')!.click()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="live-weather-warn-banner"]')?.textContent).toContain(
        tZh('home.env.realWeather.noCity'),
      )
      expect(container.querySelector('[data-testid="live-weather-refresh-btn"]')!.disabled).toBe(true)
      expect(onSaved).toHaveBeenCalledTimes(1)

      // 3. Pick a suggestion from portaled autocomplete -> commits immediately, clears amber warning, enables Sync Now
      const cityInput = container.querySelector('[data-testid="reference-city-input"]')!
      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, '杭州')
      })
      const cityMenu = doc.body.querySelector('[data-apsis-combobox-menu="reference-city-menu"]')!
      expect(cityMenu).not.toBeNull()
      expect(cityMenu.parentNode).toBe(doc.body)
      const hangzhouOpt = cityMenu
        .querySelectorAll('button[role="option"]')
        .find(opt => opt.textContent.includes('杭州'))!
      expect(hangzhouOpt).toBeDefined()
      await act(async () => {
        hangzhouOpt.click()
        await flushMicrotasks()
      })
      expect(adapter.appearance.weatherClient.getState().serverState?.city).toBe('杭州')
      expect(container.querySelector('[data-testid="live-weather-warn-banner"]')).toBeNull()
      expect(container.querySelector('[data-testid="live-weather-refresh-btn"]')!.disabled).toBe(false)
      expect(onSaved).toHaveBeenCalledTimes(2)

      // 4. IME isComposing Enter does NOT commit; Escape reverts draft without calling configure
      const callsBeforeDraft = configureSpy.mock.calls.length
      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, 'shanghai')
        cityInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }),
        )
      })
      expect(configureSpy).toHaveBeenCalledTimes(callsBeforeDraft)

      act(() => {
        cityInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        )
      })
      expect(cityInput.value).toBe('杭州')
      expect(configureSpy).toHaveBeenCalledTimes(callsBeforeDraft)

      // 5. Clearing input and blurring reverts to last committed city without calling configure
      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, '   ')
        cityInput.blur()
      })
      expect(cityInput.value).toBe('杭州')
      expect(configureSpy).toHaveBeenCalledTimes(callsBeforeDraft)

      // 6. Changing city and blurring commits once and fires onSaved
      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, 'London')
      })
      await act(async () => {
        cityInput.blur()
        await flushMicrotasks()
      })
      expect(configureSpy).toHaveBeenCalledTimes(callsBeforeDraft + 1)
      expect(configureSpy.mock.calls.at(-1)?.[0]).toEqual({ city: 'London' })
      expect(onSaved).toHaveBeenCalledTimes(3)

      // 7. Weather write failure clears saved notice and shows error banner
      configureSpy.mockRejectedValueOnce(new Error('weather endpoint offline'))
      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, 'Paris')
      })
      await act(async () => {
        cityInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        )
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="live-weather-error-banner"]')?.textContent).toContain(
        'weather endpoint offline',
      )
      expect(onSaved).toHaveBeenCalledTimes(3)
      expect(onClearSaved).toHaveBeenCalled()
    })
  })

  it('UX-7.2: Typography disables Reset at default, commits custom fonts on Enter/blur (not per keystroke) with IME/Escape safety, and fires onSaved', async () => {
    await withMountedDom(async ({ container, doc, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      const setTypoSpy = vi.spyOn(adapter.appearance.appearanceStore, 'setTypography')
      const onSaved = vi.fn()

      act(() => {
        root.render(createElement(AppearanceSection, { adapter, t: tZh, onSaved }))
      })

      // 1. Reset default button starts disabled while typography is at default
      const resetBtn = container.querySelector('[data-testid="typography-reset-default"]')!
      expect(resetBtn).not.toBeNull()
      expect(resetBtn.disabled).toBe(true)

      // 2. Select 'custom' sans font from portaled menu -> enables Reset default & shows custom input
      const sansTrigger = container
        .querySelector('[data-testid="sans-font-combobox"]')!
        .querySelector('button')!
      act(() => {
        sansTrigger.click()
      })
      const customSansOpt = doc.body
        .querySelector('[data-apsis-combobox-menu="sans-font-combobox"]')!
        .querySelectorAll('button[role="option"]')
        .find(o => o.textContent.includes(tZh('settings.appearance.font.sans.custom')))!
      act(() => {
        customSansOpt.click()
      })
      expect(resetBtn.disabled).toBe(false)
      expect(onSaved).toHaveBeenCalledTimes(1)

      // Typing into custom sans input does NOT call setTypography per keystroke
      const callsAfterSelect = setTypoSpy.mock.calls.length
      const customSansInput = container.querySelector('[data-testid="custom-sans-font-input"]')!
      expect(customSansInput).not.toBeNull()
      act(() => {
        changeInputValue(customSansInput, 'I')
        changeInputValue(customSansInput, 'IB')
        changeInputValue(customSansInput, 'IBM Plex Sans')
      })
      expect(setTypoSpy).toHaveBeenCalledTimes(callsAfterSelect)

      // IME Enter does not commit
      act(() => {
        customSansInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }),
        )
      })
      expect(setTypoSpy).toHaveBeenCalledTimes(callsAfterSelect)

      // Escape reverts draft without writing
      act(() => {
        customSansInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        )
      })
      expect(customSansInput.value).toBe('')
      expect(setTypoSpy).toHaveBeenCalledTimes(callsAfterSelect)

      // Typing again and blurring commits ONCE and triggers onSaved
      act(() => {
        customSansInput.focus()
        changeInputValue(customSansInput, 'IBM Plex Sans')
        customSansInput.blur()
      })
      expect(setTypoSpy).toHaveBeenCalledTimes(callsAfterSelect + 1)
      expect(adapter.appearance.appearanceStore.getState().typography.customSansFamily).toBe('IBM Plex Sans')
      expect(onSaved).toHaveBeenCalledTimes(2)

      // P3-1: Switching back to default preset while customSansFamily is still stored keeps Reset enabled!
      act(() => {
        sansTrigger.click()
      })
      const defaultSansOpt = doc.body
        .querySelector('[data-apsis-combobox-menu="sans-font-combobox"]')!
        .querySelectorAll('button[role="option"]')
        .find(o => o.textContent.includes(tZh('settings.appearance.font.sans.noto-sans-sc')))!
      act(() => {
        defaultSansOpt.click()
      })
      expect(resetBtn.disabled).toBe(false)
      expect(onSaved).toHaveBeenCalledTimes(3)

      // Custom mono font commits via Enter (not per keystroke)
      const monoTrigger = container
        .querySelector('[data-testid="mono-font-combobox"]')!
        .querySelector('button')!
      act(() => {
        monoTrigger.click()
      })
      const customMonoOpt = doc.body
        .querySelector('[data-apsis-combobox-menu="mono-font-combobox"]')!
        .querySelectorAll('button[role="option"]')
        .find(o => o.textContent.includes(tZh('settings.appearance.font.mono.custom')))!
      act(() => {
        customMonoOpt.click()
      })
      expect(onSaved).toHaveBeenCalledTimes(4)
      const callsBeforeMonoType = setTypoSpy.mock.calls.length
      const customMonoInput = container.querySelector('[data-testid="custom-mono-font-input"]')!
      act(() => {
        changeInputValue(customMonoInput, 'Maple Mono')
      })
      expect(setTypoSpy).toHaveBeenCalledTimes(callsBeforeMonoType)
      act(() => {
        customMonoInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        )
      })
      expect(setTypoSpy).toHaveBeenCalledTimes(callsBeforeMonoType + 1)
      expect(adapter.appearance.appearanceStore.getState().typography.customMonoFamily).toBe('Maple Mono')
      expect(onSaved).toHaveBeenCalledTimes(5)

      // Body size slider commits on release and triggers onSaved
      const bodySlider = container.querySelector('[data-testid="typography-body-size-slider"]')!
      act(() => {
        changeInputValue(bodySlider, '18')
      })
      act(() => {
        bodySlider.dispatchEvent(createFakeEvent('pointerup', { bubbles: true }))
      })
      expect(adapter.appearance.appearanceStore.getState().typography.bodyFontSize).toBe(18)
      expect(onSaved).toHaveBeenCalledTimes(6)

      // Clicking Reset default restores defaults (including clearing custom families), disables Reset again, and triggers onSaved
      act(() => {
        resetBtn.click()
      })
      expect(adapter.appearance.appearanceStore.getState().typography.sansFontId).toBe('noto-sans-sc')
      expect(adapter.appearance.appearanceStore.getState().typography.customSansFamily).toBe('')
      expect(adapter.appearance.appearanceStore.getState().typography.monoFontId).toBe('jetbrains-mono')
      expect(adapter.appearance.appearanceStore.getState().typography.customMonoFamily).toBe('')
      expect(adapter.appearance.appearanceStore.getState().typography.bodyFontSize).toBe(16)
      expect(resetBtn.disabled).toBe(true)
      expect(onSaved).toHaveBeenCalledTimes(7)
    })
  })

  it('UX-7.3: Hotkeys supports Edit, Disable <-> Enable round-trip (remembering prior hotkey), clean-mode Enable -> record, borderless SettingsKbd, hidden row.id, and single-concept group titles', async () => {
    await withMountedDom(async ({ container, root, dispatchWindowKeyDown }) => {
      // 1. SettingsKbd handles both '+'-delimited and plain key arrays cleanly, with zero button-like border CSS
      act(() => {
        root.render(
          createElement(
            'div',
            null,
            createElement(SettingsKbd, {
              keys: ['Ctrl', '+', 'Alt', '+', 'Shift', '+', 'U'],
              className: 'kbd-win',
            }),
            createElement(SettingsKbd, {
              keys: ['Ctrl', 'Alt', 'Shift', 'U'],
              className: 'kbd-plain',
            }),
            createElement(SettingsKbd, {
              keys: ['Ctrl', '+', '+'],
              className: 'kbd-plus',
            }),
            createElement(SettingsKbd, {
              keys: ['Esc'],
              className: 'kbd-single',
            }),
          ),
        )
      })
      const kbdWin = container.querySelector('.kbd-win')!
      const kbdPlain = container.querySelector('.kbd-plain')!
      const kbdPlus = container.querySelector('.kbd-plus')!
      const kbdSingle = container.querySelector('.kbd-single')!

      expect(kbdWin.querySelectorAll('kbd').map(k => k.textContent)).toEqual(['Ctrl', 'Alt', 'Shift', 'U'])
      expect(kbdWin.querySelectorAll('[data-apsis-kbd-sep]')).toHaveLength(3)
      expect(kbdPlain.querySelectorAll('kbd').map(k => k.textContent)).toEqual(['Ctrl', 'Alt', 'Shift', 'U'])
      expect(kbdPlain.querySelectorAll('[data-apsis-kbd-sep]')).toHaveLength(3)
      expect(kbdPlus.querySelectorAll('kbd').map(k => k.textContent)).toEqual(['Ctrl', '+'])
      expect(kbdPlus.querySelectorAll('[data-apsis-kbd-sep]')).toHaveLength(1)
      expect(kbdSingle.querySelectorAll('kbd').map(k => k.textContent)).toEqual(['Esc'])
      expect(kbdSingle.querySelectorAll('[data-apsis-kbd-sep]')).toHaveLength(0)

      const controlsCss = readFileSync(
        resolve(__dirname, '../src/client/settings/components/SettingsControls.module.css'),
        'utf8',
      )
      expect(controlsCss).toMatch(/\.kbd\s*\{[^}]*border:\s*0;[^}]*background:\s*transparent;[^}]*box-shadow:\s*none;/u)
      expect(controlsCss).not.toContain('--apsis-kbd-fill')
      expect(controlsCss).not.toContain('--apsis-kbd-ring')

      // 2. Desktop global hotkey: Edit label, Disable <-> Enable round-trip, Reset without parens & disabled when default
      const desktopAdapter = makeAdapter('desktop')
      const onSaved = vi.fn()
      const onClearSaved = vi.fn()

      act(() => {
        root.render(createElement(HotkeysDesktopSection, { adapter: desktopAdapter, t: tZh, onSaved, onClearSaved }))
      })

      const editBtn = container.querySelector('[data-testid="settings-desktop-hotkey-record-btn"]')!
      const toggleBtn = container.querySelector('[data-testid="settings-desktop-hotkey-disable-btn"]')!
      const resetBtn = container.querySelector('[data-testid="settings-desktop-hotkey-reset-btn"]')!

      expect(editBtn.textContent).toBe('编辑')
      expect(toggleBtn.textContent).toBe('禁用')
      expect(toggleBtn.disabled).toBe(false)
      expect(resetBtn.textContent).toBe('恢复默认')
      expect(resetBtn.textContent).not.toContain('(')
      expect(resetBtn.disabled).toBe(true)

      // Hidden internal command IDs in visible text (preserved only on title attribute)
      const inAppCard = container.querySelector('[data-testid="settings-inapp-shortcuts-card"]')!
      expect(inAppCard.textContent).not.toContain('apsis.ui.toggle')
      expect(inAppCard.textContent).not.toContain('sidebar.left.toggle')
      expect(inAppCard.textContent).not.toContain('settings.open')
      expect(inAppCard.querySelector('[title="apsis.ui.toggle"]')).not.toBeNull()
      expect(inAppCard.querySelector('[title="sidebar.left.toggle"]')).not.toBeNull()

      // Fixed shortcuts: hidden row.id + single-concept group titles ("输入" / "菜单")
      act(() => {
        container.querySelector('[data-testid="settings-fixed-shortcuts-disclosure"]')!.click()
      })
      const fixedCard = container.querySelector('[data-testid="settings-fixed-shortcuts-card"]')!
      expect(fixedCard.textContent).not.toContain('conversation.stop')
      expect(fixedCard.textContent).not.toContain('outline.jump')
      expect(fixedCard.querySelector('[title="conversation.stop"]')).not.toBeNull()
      expect(fixedCard.textContent).toContain('输入')
      expect(fixedCard.textContent).not.toContain('输入与编辑')
      expect(tZh('settings.hotkeys.inApp.group.menus')).toBe('菜单')
      expect(tEn('settings.hotkeys.inApp.group.input')).toBe('Input')
      expect(tEn('settings.hotkeys.inApp.group.menus')).toBe('Menus')

      // Record custom hotkey Ctrl+Shift+K -> enables Reset default & fires onSaved
      act(() => {
        editBtn.click()
      })
      await act(async () => {
        dispatchWindowKeyDown({ key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true })
        await flushMicrotasks()
      })
      expect(desktopAdapter.hotkeys.state.getSnapshot().desktopHotkey?.hotkey).toBe('CommandOrControl+Shift+K')
      expect(resetBtn.disabled).toBe(false)
      expect(onSaved).toHaveBeenCalledTimes(1)

      // Click Disable -> sets null, button stays clickable and switches to "启用"
      await act(async () => {
        toggleBtn.click()
        await flushMicrotasks()
      })
      expect(desktopAdapter.hotkeys.state.getSnapshot().desktopHotkey?.hotkey).toBeNull()
      expect(toggleBtn.disabled).toBe(false)
      expect(toggleBtn.textContent).toBe('启用')
      expect(onSaved).toHaveBeenCalledTimes(2)

      // Click Enable -> restores remembered CommandOrControl+Shift+K (NOT Alt+Shift+S!)
      await act(async () => {
        toggleBtn.click()
        await flushMicrotasks()
      })
      expect(desktopAdapter.hotkeys.state.getSnapshot().desktopHotkey?.hotkey).toBe('CommandOrControl+Shift+K')
      expect(toggleBtn.textContent).toBe('禁用')
      expect(onSaved).toHaveBeenCalledTimes(3)

      // Click Reset default -> restores Alt+Shift+S and disables Reset button again
      await act(async () => {
        resetBtn.click()
        await flushMicrotasks()
      })
      expect(desktopAdapter.hotkeys.state.getSnapshot().desktopHotkey?.hotkey).toBe('Alt+Shift+S')
      expect(resetBtn.disabled).toBe(true)
      expect(onSaved).toHaveBeenCalledTimes(4)

      // In-app edit + Reset all defaults triggers onSaved and disables Reset all afterward
      const resetAllBtn = container.querySelector('[data-testid="settings-shortcuts-reset-all"]')!
      expect(resetAllBtn.disabled).toBe(true)
      act(() => {
        container.querySelector('[data-testid="settings-shortcut-edit-sidebar.left.toggle"]')!.click()
      })
      await act(async () => {
        dispatchWindowKeyDown({ key: 'l', code: 'KeyL', ctrlKey: true, altKey: true })
        await flushMicrotasks()
      })
      expect(resetAllBtn.disabled).toBe(false)
      expect(onSaved).toHaveBeenCalledTimes(5)

      await act(async () => {
        resetAllBtn.click()
        await flushMicrotasks()
      })
      expect(resetAllBtn.disabled).toBe(true)
      expect(onSaved).toHaveBeenCalledTimes(6)

      // 3. Clean mode (hotkey: null, defaultHotkey: null): clicking Enable enters recording without passing null to setGlobalHotkey
      const cleanListeners = new Set<() => void>()
      let cleanState = {
        ...makeAdapter('desktop').hotkeys.state.getSnapshot(),
        desktopHotkey: {
          hotkey: null as string | null,
          registered: false,
          defaultHotkey: null as string | null,
          overriddenByFlag: false,
          platform: 'win32',
        },
      }
      const cleanSetSpy = vi.fn(async (next: string | null) => {
        const info = {
          ok: true,
          hotkey: next,
          registered: next !== null,
          defaultHotkey: null,
          overriddenByFlag: false,
          platform: 'win32',
        }
        cleanState = { ...cleanState, desktopHotkey: info }
        for (const fn of [...cleanListeners]) fn()
        return info
      })
      const baseClean = makeAdapter('desktop')
      const cleanAdapter: ApsisSettingsAdapter = {
        ...baseClean,
        hotkeys: {
          ...baseClean.hotkeys,
          state: {
            getSnapshot: () => cleanState,
            subscribe(fn) {
              cleanListeners.add(fn)
              return () => {
                cleanListeners.delete(fn)
              }
            },
          },
          setGlobalHotkey: cleanSetSpy,
        },
      }

      const cleanOnSaved = vi.fn()
      act(() => {
        root.render(createElement(HotkeysDesktopSection, { adapter: cleanAdapter, t: tEn, onSaved: cleanOnSaved }))
      })

      const cleanToggle = container.querySelector('[data-testid="settings-desktop-hotkey-disable-btn"]')!
      const cleanReset = container.querySelector('[data-testid="settings-desktop-hotkey-reset-btn"]')!
      expect(cleanToggle.textContent).toBe('Enable')
      expect(cleanToggle.disabled).toBe(false)
      expect(cleanReset.disabled).toBe(true)

      // Click Enable when both lastEnabled & defaultHotkey are null -> enters recording mode, never calls setGlobalHotkey(null)
      act(() => {
        cleanToggle.click()
      })
      expect(cleanSetSpy).not.toHaveBeenCalled()
      expect(container.querySelector('[data-testid="settings-desktop-hotkey-recorder"]')).not.toBeNull()

      // Press Ctrl+Alt+P -> records and saves, enables Reset default
      await act(async () => {
        dispatchWindowKeyDown({ key: 'p', code: 'KeyP', ctrlKey: true, altKey: true })
        await flushMicrotasks()
      })
      expect(cleanSetSpy).toHaveBeenCalledWith('CommandOrControl+Alt+P')
      expect(cleanOnSaved).toHaveBeenCalledTimes(1)
      expect(cleanReset.disabled).toBe(false)

      // Disable then re-Enable in clean mode -> restores remembered CommandOrControl+Alt+P directly!
      await act(async () => {
        cleanToggle.click()
        await flushMicrotasks()
      })
      expect(cleanSetSpy).toHaveBeenLastCalledWith(null)
      expect(cleanToggle.textContent).toBe('Enable')
      expect(cleanReset.disabled).toBe(true)

      await act(async () => {
        cleanToggle.click()
        await flushMicrotasks()
      })
      expect(cleanSetSpy).toHaveBeenLastCalledWith('CommandOrControl+Alt+P')
      expect(cleanToggle.textContent).toBe('Disable')
      expect(cleanOnSaved).toHaveBeenCalledTimes(3)

      // 4. Freshly mounted disabled state with non-null defaultHotkey ('Alt+Shift+S'): Enable falls back to defaultHotkey
      const preDisabledBase = makeAdapter('desktop')
      await preDisabledBase.hotkeys.setGlobalHotkey(null)
      const preDisabledSetSpy = vi.spyOn(preDisabledBase.hotkeys, 'setGlobalHotkey')
      const preDisabledOnSaved = vi.fn()
      act(() => {
        root.render(
          createElement(HotkeysDesktopSection, {
            adapter: preDisabledBase,
            t: tEn,
            onSaved: preDisabledOnSaved,
          }),
        )
      })
      const preDisabledToggle = container.querySelector('[data-testid="settings-desktop-hotkey-disable-btn"]')!
      expect(preDisabledToggle.textContent).toBe('Enable')
      await act(async () => {
        preDisabledToggle.click()
        await flushMicrotasks()
      })
      expect(preDisabledSetSpy).toHaveBeenLastCalledWith('Alt+Shift+S')
      expect(preDisabledBase.hotkeys.state.getSnapshot().desktopHotkey?.hotkey).toBe('Alt+Shift+S')
      expect(preDisabledOnSaved).toHaveBeenCalledTimes(1)
    })
  })

  it('UX-7.2/7.3 Round-2 Codex & Live-Audit regressions: SettingsKbd or/sequence/literal-slash/plus, spotlight interception, row borderless CSS, no Fixed badge, section-switch hotkey memory, and row error version guard', async () => {
    await withMountedDom(async ({ container, doc, win, root, dispatchWindowKeyDown }) => {
      // 1. SettingsKbd distinguishes combo (+), alternatives (/), sequence (space), and preserves trailing '/' or '+'
      act(() => {
        root.render(
          createElement(
            'div',
            null,
            createElement(SettingsKbd, { keys: ['↑', '↓'], className: 'kbd-arrows' }),
            createElement(SettingsKbd, { keys: ['Esc', 'Esc'], className: 'kbd-double-esc' }),
            createElement(SettingsKbd, { keys: ['Ctrl', '/'], className: 'kbd-slash' }),
            createElement(SettingsKbd, { keys: ['Ctrl', '+'], className: 'kbd-trailing-plus' }),
            createElement(SettingsKbd, { keys: ['Shift', '+', 'Enter'], className: 'kbd-shift-enter' }),
          ),
        )
      })
      const kbdArrows = container.querySelector('.kbd-arrows')!
      expect(kbdArrows.getAttribute('data-apsis-kbd-mode')).toBe('or')
      expect(kbdArrows.getAttribute('aria-label')).toBe('↑ / ↓')
      expect(kbdArrows.querySelectorAll('kbd').map(k => k.textContent)).toEqual(['↑', '↓'])
      expect(kbdArrows.querySelectorAll('[data-apsis-kbd-sep="/"]')).toHaveLength(1)
      expect(kbdArrows.querySelectorAll('[data-apsis-kbd-sep="+"]')).toHaveLength(0)

      const kbdDoubleEsc = container.querySelector('.kbd-double-esc')!
      expect(kbdDoubleEsc.getAttribute('data-apsis-kbd-mode')).toBe('sequence')
      expect(kbdDoubleEsc.getAttribute('aria-label')).toBe('Esc Esc')
      expect(kbdDoubleEsc.querySelectorAll('kbd').map(k => k.textContent)).toEqual(['Esc', 'Esc'])
      expect(kbdDoubleEsc.querySelectorAll('[data-apsis-kbd-sep]')).toHaveLength(0)

      const kbdSlash = container.querySelector('.kbd-slash')!
      expect(kbdSlash.getAttribute('data-apsis-kbd-mode')).toBe('combo')
      expect(kbdSlash.querySelectorAll('kbd').map(k => k.textContent)).toEqual(['Ctrl', '/'])
      expect(kbdSlash.querySelectorAll('[data-apsis-kbd-sep="+"]')).toHaveLength(1)

      const kbdTrailingPlus = container.querySelector('.kbd-trailing-plus')!
      expect(kbdTrailingPlus.querySelectorAll('kbd').map(k => k.textContent)).toEqual(['Ctrl', '+'])
      expect(kbdTrailingPlus.querySelectorAll('[data-apsis-kbd-sep="+"]')).toHaveLength(1)

      const kbdShiftEnter = container.querySelector('.kbd-shift-enter')!
      expect(kbdShiftEnter.querySelectorAll('kbd').map(k => k.textContent)).toEqual(['Shift', 'Enter'])
      expect(kbdShiftEnter.querySelectorAll('[data-apsis-kbd-sep="+"]')).toHaveLength(1)

      // 2. Micro-polish CSS: no border-top between shortcut rows
      const opsCss = readFileSync(
        resolve(__dirname, '../src/client/settings/components/OpsSections.module.css'),
        'utf8',
      )
      expect(opsCss).not.toMatch(/\.shortcutRow\s*\{[^}]*border-top:/u)

      // 3. P2-5: Disabling custom global hotkey persists restore target across Settings section switches
      const adapter = makeAdapter('desktop')
      act(() => {
        root.render(createElement(ApsisSettingsPage, { adapter, defaultSection: 'hotkeys', t: tZh }))
      })

      // Fixed shortcuts omit redundant per-row "固定" badge (only the outer disclosure title mentions 固定)
      act(() => {
        container.querySelector('[data-testid="settings-fixed-shortcuts-disclosure"]')!.click()
      })
      const fixedRows = container
        .querySelector('[data-testid="settings-fixed-shortcuts-card"]')!
        .querySelectorAll('[role="listitem"]')
      expect(fixedRows.length).toBeGreaterThan(0)
      for (const row of fixedRows) {
        expect(row.textContent).not.toContain(tZh('settings.hotkeys.inApp.fixedBadge'))
      }

      // Record Ctrl+Shift+K, disable it, switch to Appearance, return to Hotkeys, click Enable -> restores Ctrl+Shift+K!
      act(() => {
        container.querySelector('[data-testid="settings-desktop-hotkey-record-btn"]')!.click()
      })
      await act(async () => {
        dispatchWindowKeyDown({ key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true })
        await flushMicrotasks()
      })
      expect(adapter.hotkeys.state.getSnapshot().desktopHotkey?.hotkey).toBe('CommandOrControl+Shift+K')

      await act(async () => {
        container.querySelector('[data-testid="settings-desktop-hotkey-disable-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(adapter.hotkeys.state.getSnapshot().desktopHotkey?.hotkey).toBeNull()

      act(() => {
        container.querySelector('[data-testid="settings-nav-appearance"]')!.click()
      })
      expect(container.querySelector('[data-apsis-settings-section="appearance"]')).not.toBeNull()

      act(() => {
        container.querySelector('[data-testid="settings-nav-hotkeys"]')!.click()
      })
      const enableAfterReturn = container.querySelector('[data-testid="settings-desktop-hotkey-disable-btn"]')!
      expect(enableAfterReturn.textContent).toBe('启用')
      await act(async () => {
        enableAfterReturn.click()
        await flushMicrotasks()
      })
      expect(adapter.hotkeys.state.getSnapshot().desktopHotkey?.hotkey).toBe('CommandOrControl+Shift+K')

      // 4. Recording calls stopImmediatePropagation() blocking sibling window capture listeners & suppresses dsh:spotlight:open
      const laterCaptureSpy = vi.fn()
      const spotlightCloseSpy = vi.fn()
      ;(win.addEventListener as (t: string, fn: (e: unknown) => void, cap?: boolean) => void)(
        'dsh:spotlight:close',
        spotlightCloseSpy,
      )
      act(() => {
        container.querySelector('[data-testid="settings-shortcut-edit-sidebar.left.toggle"]')!.click()
      })
      expect(doc.documentElement.getAttribute('data-apsis-shortcut-recording')).toBe('true')
      ;(win.addEventListener as (t: string, fn: (e: unknown) => void, cap?: boolean) => void)(
        'keydown',
        laterCaptureSpy,
        true,
      )
      const openEvt = createFakeEvent('dsh:spotlight:open', { cancelable: true })
      ;(win.dispatchEvent as (e: FakeEvent) => boolean)(openEvt)
      expect(openEvt.defaultPrevented).toBe(true)
      expect(spotlightCloseSpy).toHaveBeenCalledTimes(1)

      await act(async () => {
        dispatchWindowKeyDown({ key: 'k', code: 'KeyK', ctrlKey: true, altKey: true, shiftKey: true })
        await flushMicrotasks()
      })
      expect(laterCaptureSpy).not.toHaveBeenCalled()
      ;(win.removeEventListener as (t: string, fn: (e: unknown) => void, cap?: boolean) => void)(
        'keydown',
        laterCaptureSpy,
        true,
      )
      ;(win.removeEventListener as (t: string, fn: (e: unknown) => void, cap?: boolean) => void)(
        'dsh:spotlight:close',
        spotlightCloseSpy,
      )

      // 5. P3-4: Stale in-flight setShortcutBinding success does NOT wipe a newer validation error on the same row
      let resolveSlowSet: ((res: { readonly status: 'saved' }) => void) | null = null
      vi.spyOn(adapter.hotkeys, 'setShortcutBinding').mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveSlowSet = resolve
          }),
      )
      act(() => {
        container.querySelector('[data-testid="settings-shortcut-edit-sidebar.left.toggle"]')!.click()
      })
      act(() => {
        dispatchWindowKeyDown({ key: 'm', code: 'KeyM', ctrlKey: true, altKey: true })
      })
      // Re-open recorder while slow save is still pending and press unsupported key 'Home'
      act(() => {
        container.querySelector('[data-testid="settings-shortcut-edit-sidebar.left.toggle"]')!.click()
      })
      act(() => {
        dispatchWindowKeyDown({ key: 'Home', code: 'Home', ctrlKey: true })
      })
      expect(
        container.querySelector('[data-apsis-shortcut-row="sidebar.left.toggle"]')?.textContent,
      ).toContain(tZh('settings.hotkeys.inApp.issue.unsupportedKey'))

      await act(async () => {
        resolveSlowSet?.({ status: 'saved' })
        await flushMicrotasks()
      })
      expect(
        container.querySelector('[data-apsis-shortcut-row="sidebar.left.toggle"]')?.textContent,
      ).toContain(tZh('settings.hotkeys.inApp.issue.unsupportedKey'))
    })
  })

  it('UX-7.2 Round-2 Codex regressions: city race safety (P2-1), blur-to-toggle coordination (P2-2), per-field weather errors (P2-3), IME blur deferral (P2-4), and Escape on portaled city option (P3-2)', async () => {
    await withMountedDom(async ({ container, doc, root, changeInputValue, changeSelectValue }) => {
      const adapter = makeAdapter('default')
      await adapter.appearance.weatherClient.configure({
        enabled: true,
        city: 'Berlin',
        provider: 'met-norway',
      })
      const origConfigure = adapter.appearance.weatherClient.configure.bind(adapter.appearance.weatherClient)
      const resolvers: Array<{
        readonly input: { readonly enabled?: boolean; readonly city?: string; readonly provider?: 'met-norway' | 'open-meteo' }
        readonly resolve: (opts?: { readonly staleOnly?: boolean }) => void
        readonly reject: (err: Error) => void
      }> = []

      const configureSpy = vi.spyOn(adapter.appearance.weatherClient, 'configure').mockImplementation(
        input =>
          new Promise((resolve, reject) => {
            resolvers.push({
              input,
              resolve: opts => {
                if (opts?.staleOnly) {
                  // Simulates an out-of-order late HTTP response arriving after a newer server state already landed.
                  resolve(adapter.appearance.weatherClient.getState().serverState)
                  return
                }
                void origConfigure(input).then(resolve, reject)
              },
              reject,
            })
          }),
      )

      const onSaved = vi.fn()
      const onClearSaved = vi.fn()

      act(() => {
        root.render(createElement(AppearanceSection, { adapter, t: tEn, onSaved, onClearSaved }))
      })

      const cityInput = container.querySelector('[data-testid="reference-city-input"]')!
      expect(cityInput.value).toBe('Berlin')

      // P2-1a & P2-1b: Submit Tokyo (req 0), while in-flight type London -> resolving req 0 MUST NOT clobber London!
      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, 'Tokyo')
      })
      act(() => {
        cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      expect(resolvers).toHaveLength(1)
      expect(resolvers[0]!.input).toEqual({ city: 'Tokyo' })

      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, 'London')
      })
      await act(async () => {
        resolvers[0]!.resolve()
        await flushMicrotasks()
      })
      expect(cityInput.value).toBe('London')

      // P2-1c: Submit London (req 1), then while in-flight re-submit Tokyo (req 2) -> req 2 MUST NOT be falsely deduped; out-of-order resolution keeps Tokyo!
      act(() => {
        cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      expect(resolvers).toHaveLength(2)
      expect(resolvers[1]!.input).toEqual({ city: 'London' })

      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, 'Tokyo')
      })
      act(() => {
        cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      expect(resolvers).toHaveLength(3)
      expect(resolvers[2]!.input).toEqual({ city: 'Tokyo' })

      await act(async () => {
        resolvers[2]!.resolve()
        await flushMicrotasks()
      })
      await act(async () => {
        resolvers[1]!.resolve({ staleOnly: true })
        await flushMicrotasks()
      })
      expect(cityInput.value).toBe('Tokyo')
      // Escape revert baseline must also be Tokyo (never overwritten by stale London response)
      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, 'TempDraft')
        cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      expect(cityInput.value).toBe('Tokyo')

      // P2-3: City commit fails -> switching provider succeeds -> city error stays visible & onSaved does NOT fire!
      const savedBeforeFail = onSaved.mock.calls.length
      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, 'InvalidPlace')
      })
      act(() => {
        cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      await act(async () => {
        resolvers[3]!.reject(new Error('geocode failed'))
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="live-weather-error-banner"]')?.textContent).toContain('geocode failed')

      const providerSelect = container.querySelector('[data-testid="live-weather-provider-select"]')!
      act(() => {
        changeSelectValue(providerSelect, 'open-meteo')
      })
      await act(async () => {
        resolvers[4]!.resolve()
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="live-weather-error-banner"]')?.textContent).toContain('geocode failed')
      expect(onSaved).toHaveBeenCalledTimes(savedBeforeFail)

      // P3-2: Focus portaled city suggestion and press Escape -> closes menu, reverts to Tokyo, clears city error, blur does NOT commit!
      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, 'Tok')
      })
      const cityMenu = doc.body.querySelector('[data-apsis-combobox-menu="reference-city-menu"]')!
      expect(cityMenu).not.toBeNull()
      const firstOption = cityMenu.querySelector('button[role="option"]')!
      act(() => {
        firstOption.focus()
        firstOption.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      expect(doc.body.querySelector('[data-apsis-combobox-menu="reference-city-menu"]')).toBeNull()
      expect(cityInput.value).toBe('Tokyo')
      expect(container.querySelector('[data-testid="live-weather-error-banner"]')).toBeNull()

      // P2-2: Edit city while sync ON, then mousedown + blur + click Toggle OFF -> toggle NOT disabled, sends atomic { enabled: false, city: 'Paris' }!
      const callsBeforeToggle = configureSpy.mock.calls.length
      const syncToggle = container.querySelector('[data-testid="live-weather-sync-toggle"]')!
      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, 'Paris')
      })
      act(() => {
        syncToggle.dispatchEvent(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }))
        syncToggle.dispatchEvent(createFakeEvent('mousedown', { bubbles: true, cancelable: true }))
        cityInput.blur()
        expect(syncToggle.disabled).toBe(false)
        syncToggle.click()
      })
      expect(configureSpy).toHaveBeenCalledTimes(callsBeforeToggle + 1)
      expect(configureSpy.mock.calls.at(-1)?.[0]).toEqual({ enabled: false, city: 'Paris' })
      await act(async () => {
        resolvers.at(-1)!.resolve()
        await flushMicrotasks()
      })
      expect(adapter.appearance.weatherClient.getState().serverState?.enabled).toBe(false)
      expect(adapter.appearance.weatherClient.getState().serverState?.city).toBe('Paris')

      // P2-4: IME blur deferral on reference city AND custom font inputs (compositionstart -> pinyin -> blur -> compositionend)
      const callsBeforeImeCity = configureSpy.mock.calls.length
      act(() => {
        cityInput.focus()
        cityInput.dispatchEvent(createFakeEvent('compositionstart', { bubbles: true }))
        changeInputValue(cityInput, 'dongjing')
        cityInput.blur()
      })
      expect(configureSpy).toHaveBeenCalledTimes(callsBeforeImeCity)

      act(() => {
        cityInput.value = '东京'
        cityInput.dispatchEvent(createFakeEvent('compositionend', { bubbles: true }))
      })
      expect(configureSpy).toHaveBeenCalledTimes(callsBeforeImeCity + 1)
      expect(configureSpy.mock.calls.at(-1)?.[0]).toEqual({ city: '东京' })
      await act(async () => {
        resolvers.at(-1)!.resolve()
        await flushMicrotasks()
      })

      // Same IME blur deferral for custom sans font input
      const setTypoSpy = vi.spyOn(adapter.appearance.appearanceStore, 'setTypography')
      const sansBtn = container.querySelector('[data-testid="sans-font-combobox"] button')!
      act(() => {
        sansBtn.click()
      })
      const customSansOpt = doc.body
        .querySelector('[data-apsis-combobox-menu="sans-font-combobox"]')!
        .querySelectorAll('button[role="option"]')
        .find(o => o.textContent.includes(tEn('settings.appearance.font.sans.custom')))!
      act(() => {
        customSansOpt.click()
      })
      const callsBeforeImeSans = setTypoSpy.mock.calls.length
      const customSansInput = container.querySelector('[data-testid="custom-sans-font-input"]')!
      act(() => {
        customSansInput.focus()
        customSansInput.dispatchEvent(createFakeEvent('compositionstart', { bubbles: true }))
        changeInputValue(customSansInput, 'siyuan')
        customSansInput.blur()
      })
      expect(setTypoSpy).toHaveBeenCalledTimes(callsBeforeImeSans)
      act(() => {
        customSansInput.value = '思源黑体'
        customSansInput.dispatchEvent(createFakeEvent('compositionend', { bubbles: true }))
      })
      expect(setTypoSpy).toHaveBeenCalledTimes(callsBeforeImeSans + 1)
      expect(adapter.appearance.appearanceStore.getState().typography.customSansFamily).toBe('思源黑体')
    })
  })

  it('UX-7.2 Round-3 regressions: omit stale provider on toggle (P2-2), city keyboard navigation (P2-5), portal non-overlap flip & maxHeight (P3-1), Escape/partial-failure/blank-toggle (P2-1 & P3-2), IME+toggle both orders & joint failure SSE/remount safety (P2-3 & P2-4)', async () => {
    // 1. P3-1: computeComboboxMenuCoords flips above trigger & caps maxHeight so menu NEVER overlaps trigger
    await withMountedDom(async ({ win }) => {
      ;(win as { innerWidth: number; innerHeight: number }).innerWidth = 1360
      ;(win as { innerWidth: number; innerHeight: number }).innerHeight = 860

      const makeFakeRectEl = (rect: {
        readonly left: number
        readonly top: number
        readonly width: number
        readonly height: number
      }) =>
        ({
          getBoundingClientRect: () => ({
            ...rect,
            right: rect.left + rect.width,
            bottom: rect.top + rect.height,
          }),
        }) as unknown as HTMLElement

      // 860px viewport, trigger at 594..626 (218px below, 578px above), 320px tall menu -> MUST flip above
      const lowerTrigger = makeFakeRectEl({ left: 420, top: 594, width: 320, height: 32 })
      const tallMenu = makeFakeRectEl({ left: 420, top: 0, width: 320, height: 320 })
      const coordsAbove = computeComboboxMenuCoords(lowerTrigger, tallMenu)!
      expect(coordsAbove.placement).toBe('above')
      expect(coordsAbove.bottom).toBe(860 - (594 - 4))
      expect(860 - coordsAbove.bottom).toBeLessThanOrEqual(594 - 4)
      expect(coordsAbove.maxHeight).toBe(594 - 4 - 12)
      expect(coordsAbove.top).toBeGreaterThanOrEqual(12)

      // First frame before menuEl mounts (estimated 280px) -> also flips above cleanly
      const coordsEstimatedAbove = computeComboboxMenuCoords(lowerTrigger, null)!
      expect(coordsEstimatedAbove.placement).toBe('above')
      expect(860 - coordsEstimatedAbove.bottom).toBeLessThanOrEqual(594 - 4)

      // Short filtered list (84px) fits below cleanly without unnecessary flip
      const shortMenu = makeFakeRectEl({ left: 420, top: 0, width: 320, height: 84 })
      const coordsShortBelow = computeComboboxMenuCoords(lowerTrigger, shortMenu)!
      expect(coordsShortBelow.placement).toBe('below')
      expect(coordsShortBelow.top).toBe(626 + 4)
      expect(coordsShortBelow.maxHeight).toBe(860 - 12 - 630)

      // Tight viewport (400px tall) where neither side fits 320px -> picks roomier side & clamps maxHeight without covering trigger
      ;(win as { innerHeight: number }).innerHeight = 400
      const midTrigger = makeFakeRectEl({ left: 420, top: 220, width: 320, height: 32 })
      const coordsTight = computeComboboxMenuCoords(midTrigger, tallMenu)!
      expect(coordsTight.placement).toBe('above')
      expect(coordsTight.maxHeight).toBe(220 - 4 - 12)
      expect(400 - coordsTight.bottom).toBeLessThanOrEqual(220 - 4)
      expect(coordsTight.top).toBeGreaterThanOrEqual(12)
    })

    // 2. P2-2 + P2-5 + P3-1 DOM placement + P2-1 + P3-2
    await withMountedDom(async ({ container, doc, win, root, changeInputValue, changeSelectValue }) => {
      const adapter = makeAdapter('default')
      await adapter.appearance.weatherClient.configure({
        enabled: false,
        city: 'Berlin',
        provider: 'met-norway',
      })
      const origConfigure = adapter.appearance.weatherClient.configure.bind(adapter.appearance.weatherClient)
      const queue: Array<{
        readonly input: { readonly enabled?: boolean; readonly city?: string; readonly provider?: 'met-norway' | 'open-meteo' }
        readonly resolve: () => void
        readonly reject: (err: Error) => void
      }> = []

      const configureSpy = vi.spyOn(adapter.appearance.weatherClient, 'configure').mockImplementation(
        input =>
          new Promise((resolve, reject) => {
            queue.push({
              input,
              resolve: () => {
                void origConfigure(input).then(resolve, reject)
              },
              reject,
            })
          }),
      )

      const onSaved = vi.fn()
      act(() => {
        root.render(createElement(AppearanceSection, { adapter, t: tEn, onSaved }))
      })

      // P2-2: Switch provider to open-meteo, then immediately toggle sync ON -> toggle payload MUST omit `provider`!
      const providerSelect = container.querySelector('[data-testid="live-weather-provider-select"]')!
      const syncToggle = container.querySelector('[data-testid="live-weather-sync-toggle"]')!
      act(() => {
        changeSelectValue(providerSelect, 'open-meteo')
      })
      act(() => {
        syncToggle.click()
      })
      expect(queue).toHaveLength(2)
      expect(queue[0]!.input).toEqual({ provider: 'open-meteo' })
      expect(queue[1]!.input).toEqual({ enabled: true })
      expect(Object.prototype.hasOwnProperty.call(queue[1]!.input, 'provider')).toBe(false)

      await act(async () => {
        queue[0]!.resolve()
        await flushMicrotasks()
      })
      await act(async () => {
        queue[1]!.resolve()
        await flushMicrotasks()
      })
      expect(adapter.appearance.weatherClient.getState().serverState?.provider).toBe('open-meteo')
      expect(adapter.appearance.weatherClient.getState().serverState?.enabled).toBe(true)

      // P3-1 DOM: Position reference-city-input near bottom of 860px viewport -> portaled menu flips above with bottom & maxHeight
      const cityInput = container.querySelector('[data-testid="reference-city-input"]')!
      cityInput.getBoundingClientRect = () => ({
        left: 420,
        top: 594,
        width: 320,
        height: 32,
        right: 740,
        bottom: 626,
      })

      // P2-5: Keyboard ArrowDown / ArrowUp / wrap / aria-activedescendant / Enter selects highlighted suggestion
      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, '')
      })
      const cityMenu = doc.body.querySelector('[data-apsis-combobox-menu="reference-city-menu"]')!
      expect(cityMenu).not.toBeNull()
      // Give the mounted portaled menu a realistic 12-item height (320px) and trigger resize re-measurement
      cityMenu.getBoundingClientRect = () => ({
        left: 420,
        top: 0,
        width: 320,
        height: 320,
        right: 740,
        bottom: 320,
      })
      act(() => {
        ;(win.dispatchEvent as (e: FakeEvent) => boolean)(createFakeEvent('resize'))
      })
      expect(cityMenu.getAttribute('data-apsis-combobox-placement')).toBe('above')
      expect(cityMenu.style.getPropertyValue('bottom')).toBe('270px')
      expect(cityMenu.style.getPropertyValue('maxHeight')).toBe('578px')
      expect(cityMenu.style.getPropertyValue('top')).toBe('')

      expect(cityInput.getAttribute('role')).toBe('combobox')
      expect(cityInput.getAttribute('aria-expanded')).toBe('true')
      expect(cityInput.getAttribute('aria-controls')).toBe(cityMenu.id)
      expect(cityInput.getAttribute('aria-activedescendant')).toBeNull()

      const options = cityMenu.querySelectorAll('button[role="option"]')
      expect(options.length).toBeGreaterThan(2)

      // ArrowDown highlights first option
      act(() => {
        cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      })
      expect(cityInput.getAttribute('aria-activedescendant')).toBe(options[0]!.id)
      expect(options[0]!.getAttribute('data-active')).toBe('true')

      // ArrowDown again moves to second option
      act(() => {
        cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      })
      expect(cityInput.getAttribute('aria-activedescendant')).toBe(options[1]!.id)
      expect(options[1]!.getAttribute('data-active')).toBe('true')

      // ArrowUp twice wraps from index 0 to last option
      act(() => {
        cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
        cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
      })
      expect(cityInput.getAttribute('aria-activedescendant')).toBe(options[options.length - 1]!.id)

      // ArrowDown wraps back to index 0, then Enter picks option 0
      act(() => {
        cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      })
      expect(cityInput.getAttribute('aria-activedescendant')).toBe(options[0]!.id)
      const callsBeforePick = configureSpy.mock.calls.length
      act(() => {
        cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      expect(configureSpy).toHaveBeenCalledTimes(callsBeforePick + 1)
      const pickedCityName = queue.at(-1)!.input.city!
      expect(pickedCityName.length).toBeGreaterThan(0)
      expect(doc.body.querySelector('[data-apsis-combobox-menu="reference-city-menu"]')).toBeNull()
      await act(async () => {
        queue.at(-1)!.resolve()
        await flushMicrotasks()
      })
      expect(cityInput.value).toBe(pickedCityName)

      // P2-1a: Escape while an in-flight city save is running does NOT block the confirmed save from syncing back into the input!
      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, 'Tokyo')
      })
      act(() => {
        cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      const tokyoReq = queue.at(-1)!
      expect(tokyoReq.input).toEqual({ city: 'Tokyo' })

      // User types temp draft and hits Escape while Tokyo save is still in flight
      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, 'TempScratch')
        cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      expect(cityInput.value).toBe(pickedCityName)

      // Now Tokyo save finishes -> input MUST sync to Tokyo (not remain stuck on old pickedCityName!)
      await act(async () => {
        tokyoReq.resolve()
        await flushMicrotasks()
      })
      expect(cityInput.value).toBe('Tokyo')

      // P2-1b: Req 1 (Osaka) succeeds, Req 2 (InvalidCity) fails -> Escape reverts to Osaka (not stale Tokyo)!
      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, 'Osaka')
      })
      act(() => {
        cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      const osakaReq = queue.at(-1)!

      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, 'InvalidCity')
      })
      act(() => {
        cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      const invalidReq = queue.at(-1)!

      await act(async () => {
        osakaReq.resolve()
        await flushMicrotasks()
      })
      await act(async () => {
        invalidReq.reject(new Error('unknown city'))
        await flushMicrotasks()
      })
      expect(container.querySelector('[data-testid="live-weather-error-banner"]')?.textContent).toContain('unknown city')
      expect(cityInput.value).toBe('InvalidCity')

      act(() => {
        cityInput.focus()
        cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      expect(cityInput.value).toBe('Osaka')

      // P3-2: Clearing city input to blank and clicking sync toggle directly reverts input visibly back to Osaka!
      const callsBeforeBlankToggle = configureSpy.mock.calls.length
      act(() => {
        cityInput.focus()
        changeInputValue(cityInput, '   ')
      })
      act(() => {
        syncToggle.dispatchEvent(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }))
        syncToggle.dispatchEvent(createFakeEvent('mousedown', { bubbles: true, cancelable: true }))
        cityInput.blur()
        syncToggle.click()
      })
      expect(cityInput.value).toBe('Osaka')
      expect(configureSpy).toHaveBeenCalledTimes(callsBeforeBlankToggle + 1)
      expect(queue.at(-1)!.input).toEqual({ enabled: false })
      await act(async () => {
        queue.at(-1)!.resolve()
        await flushMicrotasks()
      })
    })

    // 3. P2-3 (IME + Toggle BOTH orders) & P2-4 (Joint failure + SSE push + Escape + remount retry)
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const adapter = makeAdapter('default')
      await adapter.appearance.weatherClient.configure({
        enabled: true,
        city: 'Berlin',
        provider: 'met-norway',
      })
      const origConfigure = adapter.appearance.weatherClient.configure.bind(adapter.appearance.weatherClient)
      const pending: Array<{
        readonly input: { readonly enabled?: boolean; readonly city?: string; readonly provider?: 'met-norway' | 'open-meteo' }
        readonly resolve: () => void
        readonly reject: (err: Error) => void
      }> = []

      const configureSpy = vi.spyOn(adapter.appearance.weatherClient, 'configure').mockImplementation(
        input =>
          new Promise((resolve, reject) => {
            pending.push({
              input,
              resolve: () => {
                void origConfigure(input).then(resolve, reject)
              },
              reject,
            })
          }),
      )

      act(() => {
        root.render(createElement(AppearanceSection, { adapter, t: tZh }))
      })

      const cityInput = container.querySelector('[data-testid="reference-city-input"]')!
      const syncToggle = container.querySelector('[data-testid="live-weather-sync-toggle"]')!

      // P2-3 Order 1: pointerdown -> blur -> compositionend -> click (NO intermediate commitCity!)
      const callsOrder1 = configureSpy.mock.calls.length
      act(() => {
        cityInput.focus()
        cityInput.dispatchEvent(createFakeEvent('compositionstart', { bubbles: true }))
        changeInputValue(cityInput, 'dongjing')
        syncToggle.dispatchEvent(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }))
        syncToggle.dispatchEvent(createFakeEvent('mousedown', { bubbles: true, cancelable: true }))
        cityInput.blur()
        cityInput.value = '东京'
        cityInput.dispatchEvent(createFakeEvent('compositionend', { bubbles: true }))
      })
      expect(configureSpy).toHaveBeenCalledTimes(callsOrder1)

      act(() => {
        syncToggle.click()
      })
      expect(configureSpy).toHaveBeenCalledTimes(callsOrder1 + 1)
      expect(pending.at(-1)!.input).toEqual({ enabled: false, city: '东京' })
      await act(async () => {
        pending.at(-1)!.resolve()
        await flushMicrotasks()
      })
      expect(adapter.appearance.weatherClient.getState().serverState?.enabled).toBe(false)
      expect(adapter.appearance.weatherClient.getState().serverState?.city).toBe('东京')

      // P2-3 Order 2: pointerdown -> blur -> click (while composing!) -> compositionend (NEVER submits raw pinyin!)
      const callsOrder2 = configureSpy.mock.calls.length
      act(() => {
        cityInput.focus()
        cityInput.dispatchEvent(createFakeEvent('compositionstart', { bubbles: true }))
        changeInputValue(cityInput, 'balix')
        syncToggle.dispatchEvent(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }))
        syncToggle.dispatchEvent(createFakeEvent('mousedown', { bubbles: true, cancelable: true }))
        cityInput.blur()
        syncToggle.click()
      })
      expect(configureSpy).toHaveBeenCalledTimes(callsOrder2)

      act(() => {
        cityInput.value = '巴黎'
        cityInput.dispatchEvent(createFakeEvent('compositionend', { bubbles: true }))
      })
      expect(configureSpy).toHaveBeenCalledTimes(callsOrder2 + 1)
      expect(pending.at(-1)!.input).toEqual({ enabled: true, city: '巴黎' })
      await act(async () => {
        pending.at(-1)!.resolve()
        await flushMicrotasks()
      })
      expect(adapter.appearance.weatherClient.getState().serverState?.enabled).toBe(true)
      expect(adapter.appearance.weatherClient.getState().serverState?.city).toBe('巴黎')
    })

    // 4. Real createRealWeatherController + createWeatherClient Round-4 end-to-end regressions (P2-1, P2-2, P2-3, P3-1)
    const createRealWeatherHarness = (initial: {
      readonly enabled: boolean
      readonly city: string
      readonly provider: 'met-norway' | 'open-meteo'
    }) => {
      let failPersist = false
      const persisted: Array<{ enabled: boolean; city: string; provider: string }> = []
      const fetchCalls: string[] = []
      let holdWeatherFetch = false
      const pendingWeatherFetches: Array<() => void> = []

      const ctrl = createRealWeatherController({
        initialConfig: initial,
        cacheDir: null,
        random: () => 0,
        fetchImpl: async (url) => {
          fetchCalls.push(url)
          if (holdWeatherFetch) {
            await new Promise<void>(resolve => {
              pendingWeatherFetches.push(resolve)
            })
          }
          return new Response(
            JSON.stringify({
              properties: {
                timeseries: [{ data: { next_1_hours: { summary: { symbol_code: 'clearsky_day' } } } }],
              },
              current: { weather_code: 0 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        },
        persistConfig: async (patch) => {
          if (failPersist) throw new Error('disk full')
          persisted.push({ ...patch })
        },
      })

      let sseDelayMode = false
      let topicSnap = ctrl.getState()
      const sseListeners = new Set<() => void>()
      const queuedSseSnapshots: Array<ReturnType<typeof ctrl.getState>> = []

      const unsubCtrl = ctrl.subscribe(next => {
        if (sseDelayMode) {
          queuedSseSnapshots.push(next)
          return
        }
        topicSnap = next
        for (const fn of [...sseListeners]) fn()
      })

      const flushDelayedSse = () => {
        while (queuedSseSnapshots.length > 0) {
          topicSnap = queuedSseSnapshots.shift()!
          for (const fn of [...sseListeners]) fn()
        }
      }

      const weatherClient = createWeatherClient({
        autoConnect: true,
        coreInfraClient: {
          topicStore: () => ({
            getSnapshot: () => topicSnap,
            subscribe: fn => {
              sseListeners.add(fn)
              return () => {
                sseListeners.delete(fn)
              }
            },
          }),
        } as never,
        fetchImpl: async (_url, init) => {
          const method = init?.method ?? 'GET'
          if (method === 'GET') {
            return new Response(JSON.stringify(ctrl.getState()), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          }
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            action?: string
            enabled?: boolean
            city?: string
            provider?: 'met-norway' | 'open-meteo'
          }
          try {
            const state =
              body.action === 'refresh'
                ? await ctrl.refresh({ force: true })
                : await ctrl.configure({
                    ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
                    ...(body.city !== undefined ? { city: body.city } : {}),
                    ...(body.provider !== undefined ? { provider: body.provider } : {}),
                  })
            return new Response(JSON.stringify({ ok: true, state }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            return new Response(JSON.stringify({ ok: false, error: msg }), {
              status: 500,
              headers: { 'content-type': 'application/json' },
            })
          }
        },
      })

      const base = makeAdapter('default')
      const adapter: ApsisSettingsAdapter = {
        ...base,
        appearance: {
          ...base.appearance,
          weatherClient,
        },
      }

      return {
        adapter,
        ctrl,
        weatherClient,
        persisted,
        fetchCalls,
        pendingWeatherFetches,
        setFailPersist(v: boolean) {
          failPersist = v
        },
        setSseDelayMode(v: boolean) {
          sseDelayMode = v
        },
        setHoldWeatherFetch(v: boolean) {
          holdWeatherFetch = v
        },
        flushDelayedSse,
        dispose() {
          unsubCtrl()
          weatherClient.dispose()
          ctrl.dispose()
        },
      }
    }

    // 4a. P2-1 + P3-1: HTTP 500 before throttled SSE, remount keeps Berlin baseline, and Enter retry clears linked joint error & fires onSaved!
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const h = createRealWeatherHarness({ enabled: true, city: 'Berlin', provider: 'met-norway' })
      const onSaved = vi.fn()
      const configureSpy = vi.spyOn(h.weatherClient, 'configure')
      try {
        act(() => {
          root.render(createElement(AppearanceSection, { adapter: h.adapter, t: tEn, onSaved }))
        })
        const cityInput = container.querySelector('[data-testid="reference-city-input"]')!
        const syncToggle = container.querySelector('[data-testid="live-weather-sync-toggle"]')!

        // Hold SSE (simulating 150ms bridge throttle) so HTTP 500 arrives BEFORE SSE
        h.setFailPersist(true)
        h.setSseDelayMode(true)
        act(() => {
          cityInput.focus()
          changeInputValue(cityInput, 'Paris')
        })
        await act(async () => {
          syncToggle.dispatchEvent(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }))
          syncToggle.dispatchEvent(createFakeEvent('mousedown', { bubbles: true, cancelable: true }))
          cityInput.blur()
          syncToggle.click()
          await flushMicrotasks()
        })
        // Error banner renders once (deduplicated)
        const errText = container.querySelector('[data-testid="live-weather-error-banner"]')?.textContent ?? ''
        expect(errText).toContain('disk full')
        expect(errText.split('disk full')).toHaveLength(2)

        // Now throttled SSE flushes AFTER HTTP 500: SSE carries clean 'Berlin', NOT 'Paris'!
        act(() => {
          h.flushDelayedSse()
        })
        h.setSseDelayMode(false)
        expect(h.weatherClient.getState().serverState?.enabled).toBe(false)
        expect(h.weatherClient.getState().serverState?.city).toBe('Berlin')

        // P3-1: Disk recovers; user presses Enter directly on 'Paris' -> persists { enabled: false, city: 'Paris' },
        // clears linked joint error completely, AND fires onSaved!
        h.setFailPersist(false)
        const savedBeforeRetry = onSaved.mock.calls.length
        await act(async () => {
          cityInput.focus()
          cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
          await flushMicrotasks()
        })
        expect(h.persisted.at(-1)).toEqual({ enabled: false, city: 'Paris', provider: 'met-norway' })
        expect(container.querySelector('[data-testid="live-weather-error-banner"]')).toBeNull()
        expect(onSaved).toHaveBeenCalledTimes(savedBeforeRetry + 1)

        // Contrast for P2-1 remount: Fail another joint disable to 'Madrid' with delayed SSE, switch tabs & return ->
        // remounted input is 'Paris' (clean persisted baseline), Escape stays 'Paris', and submitting 'Madrid' is NOT deduped!
        await act(async () => {
          await h.ctrl.configure({ enabled: true, city: 'Paris' })
          await flushMicrotasks()
        })
        h.setFailPersist(true)
        h.setSseDelayMode(true)
        act(() => {
          cityInput.focus()
          changeInputValue(cityInput, 'Madrid')
        })
        await act(async () => {
          syncToggle.dispatchEvent(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }))
          syncToggle.dispatchEvent(createFakeEvent('mousedown', { bubbles: true, cancelable: true }))
          cityInput.blur()
          syncToggle.click()
          await flushMicrotasks()
        })
        act(() => {
          h.flushDelayedSse()
        })
        h.setSseDelayMode(false)

        act(() => {
          root.render(createElement(GeneralSection, { adapter: h.adapter, t: tEn }))
        })
        act(() => {
          root.render(createElement(AppearanceSection, { adapter: h.adapter, t: tEn, onSaved }))
        })
        const remountedInput = container.querySelector('[data-testid="reference-city-input"]')!
        expect(remountedInput.value).toBe('Paris')

        h.setFailPersist(false)
        const callsBeforeMadrid = configureSpy.mock.calls.length
        act(() => {
          remountedInput.focus()
          changeInputValue(remountedInput, 'Madrid')
        })
        await act(async () => {
          remountedInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
          await flushMicrotasks()
        })
        expect(configureSpy).toHaveBeenCalledTimes(callsBeforeMadrid + 1)
        expect(h.persisted.at(-1)).toEqual({ enabled: false, city: 'Madrid', provider: 'met-norway' })

        // P3-1 contrast: Failing joint ENABLE ({ enabled: true, city: 'Rome' }) -> Enter retry on 'Rome' saves city
        // while keeping `enabled` error visible because sync is still OFF!
        h.setFailPersist(true)
        const remountedToggle = container.querySelector('[data-testid="live-weather-sync-toggle"]')!
        act(() => {
          remountedInput.focus()
          changeInputValue(remountedInput, 'Rome')
        })
        await act(async () => {
          remountedToggle.dispatchEvent(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }))
          remountedToggle.dispatchEvent(createFakeEvent('mousedown', { bubbles: true, cancelable: true }))
          remountedInput.blur()
          remountedToggle.click()
          await flushMicrotasks()
        })
        expect(h.ctrl.getState().enabled).toBe(false)

        h.setFailPersist(false)
        const savedBeforeRomeRetry = onSaved.mock.calls.length
        await act(async () => {
          remountedInput.focus()
          remountedInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
          await flushMicrotasks()
        })
        expect(h.ctrl.getState().city).toBe('Rome')
        expect(h.ctrl.getState().enabled).toBe(false)
        expect(container.querySelector('[data-testid="live-weather-error-banner"]')?.textContent).toContain('disk full')
        expect(onSaved).toHaveBeenCalledTimes(savedBeforeRomeRetry)
      } finally {
        h.dispose()
      }
    })

    // 4b. P2-2 both paths: Cancelled failed city NEVER leaks into subsequent enable-sync or provider-change saves!
    await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
      // Path 1: Blank initial city -> failed disable with Paris -> Escape restores '' -> enable sync keeps '' & 0 weather fetches
      const blankHarness = createRealWeatherHarness({ enabled: true, city: '', provider: 'met-norway' })
      try {
        act(() => {
          root.render(createElement(AppearanceSection, { adapter: blankHarness.adapter, t: tEn }))
        })
        const cityInput = container.querySelector('[data-testid="reference-city-input"]')!
        const syncToggle = container.querySelector('[data-testid="live-weather-sync-toggle"]')!

        blankHarness.setFailPersist(true)
        act(() => {
          cityInput.focus()
          changeInputValue(cityInput, 'Paris')
        })
        await act(async () => {
          syncToggle.dispatchEvent(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }))
          syncToggle.dispatchEvent(createFakeEvent('mousedown', { bubbles: true, cancelable: true }))
          cityInput.blur()
          syncToggle.click()
          await flushMicrotasks()
        })

        act(() => {
          cityInput.focus()
          cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        })
        expect(cityInput.value).toBe('')

        blankHarness.setFailPersist(false)
        await act(async () => {
          syncToggle.click()
          await flushMicrotasks()
        })
        expect(blankHarness.persisted.at(-1)).toEqual({ enabled: true, city: '', provider: 'met-norway' })
        expect(blankHarness.fetchCalls).toHaveLength(0)
      } finally {
        blankHarness.dispose()
      }

      // Path 2: Berlin (disabled) -> failed city Paris -> Escape restores Berlin -> switch provider saves Berlin (NEVER Paris)!
      const providerHarness = createRealWeatherHarness({ enabled: false, city: 'Berlin', provider: 'met-norway' })
      try {
        act(() => {
          root.render(createElement(AppearanceSection, { adapter: providerHarness.adapter, t: tEn }))
        })
        const cityInput = container.querySelector('[data-testid="reference-city-input"]')!
        const providerSelect = container.querySelector('[data-testid="live-weather-provider-select"]')!

        providerHarness.setFailPersist(true)
        act(() => {
          cityInput.focus()
          changeInputValue(cityInput, 'Paris')
        })
        await act(async () => {
          cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
          await flushMicrotasks()
        })

        act(() => {
          cityInput.focus()
          cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        })
        expect(cityInput.value).toBe('Berlin')

        providerHarness.setFailPersist(false)
        await act(async () => {
          changeSelectValue(providerSelect, 'open-meteo')
          await flushMicrotasks()
        })
        expect(providerHarness.persisted.at(-1)).toEqual({
          enabled: false,
          city: 'Berlin',
          provider: 'open-meteo',
        })
        expect(cityInput.value).toBe('Berlin')
      } finally {
        providerHarness.dispose()
      }
    })

    // 4c. P2-3: Clean Escape-reverted draft does NOT overwrite in-flight 'Tokyo' on blur or toggle OFF,
    // while actively re-typing 'Berlin' DOES allow intentional override!
    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const h = createRealWeatherHarness({ enabled: true, city: 'Berlin', provider: 'met-norway' })
      const configureSpy = vi.spyOn(h.weatherClient, 'configure')
      try {
        act(() => {
          root.render(createElement(AppearanceSection, { adapter: h.adapter, t: tEn }))
        })
        const cityInput = container.querySelector('[data-testid="reference-city-input"]')!
        const syncToggle = container.querySelector('[data-testid="live-weather-sync-toggle"]')!

        // Hold outbound weather fetch so Tokyo's configure stays in flight
        h.setHoldWeatherFetch(true)
        act(() => {
          cityInput.focus()
          changeInputValue(cityInput, 'Tokyo')
        })
        act(() => {
          cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        })
        await act(async () => {
          await flushMicrotasks()
        })
        expect(configureSpy).toHaveBeenCalledTimes(1)
        expect(configureSpy.mock.calls[0]?.[0]).toEqual({ city: 'Tokyo' })

        // Type temp scratch and press Escape while Tokyo is in flight -> input shows 'Berlin' (clean)
        act(() => {
          cityInput.focus()
          changeInputValue(cityInput, 'TempScratch')
          cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        })
        expect(cityInput.value).toBe('Berlin')

        // Re-focusing and blurring without editing MUST NOT submit Berlin!
        act(() => {
          cityInput.focus()
          cityInput.blur()
        })
        expect(configureSpy).toHaveBeenCalledTimes(1)

        // Clicking Toggle OFF after Escape MUST send `{ enabled: false }` ONLY (NEVER `{ enabled: false, city: 'Berlin' }`)!
        await act(async () => {
          syncToggle.dispatchEvent(createFakeEvent('pointerdown', { bubbles: true, cancelable: true }))
          syncToggle.dispatchEvent(createFakeEvent('mousedown', { bubbles: true, cancelable: true }))
          syncToggle.click()
          while (h.pendingWeatherFetches.length > 0) {
            h.pendingWeatherFetches.shift()!()
          }
          await flushMicrotasks()
        })
        expect(configureSpy).toHaveBeenCalledTimes(2)
        expect(configureSpy.mock.calls[1]?.[0]).toEqual({ enabled: false })
        expect(h.persisted.at(-1)).toEqual({ enabled: false, city: 'Tokyo', provider: 'met-norway' })
        expect(cityInput.value).toBe('Tokyo')

        // Contrast: When user explicitly re-edits back to 'Berlin' while a newer city is in flight, intentional commit works!
        h.setHoldWeatherFetch(false)
        await act(async () => {
          await h.ctrl.configure({ enabled: true, city: 'Berlin' })
          await flushMicrotasks()
        })
        h.setHoldWeatherFetch(true)
        const callsBeforeOverride = configureSpy.mock.calls.length
        act(() => {
          cityInput.focus()
          changeInputValue(cityInput, 'Tokyo')
        })
        act(() => {
          cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        })
        await act(async () => {
          await flushMicrotasks()
        })
        act(() => {
          cityInput.focus()
          changeInputValue(cityInput, 'Temp')
          cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        })
        expect(cityInput.value).toBe('Berlin')
        // User actively edits text back to Berlin and blurs -> intentional commit overrides Tokyo
        act(() => {
          cityInput.focus()
          changeInputValue(cityInput, 'Berli')
        })
        act(() => {
          changeInputValue(cityInput, 'Berlin')
        })
        h.setHoldWeatherFetch(false)
        await act(async () => {
          cityInput.blur()
          while (h.pendingWeatherFetches.length > 0) {
            h.pendingWeatherFetches.shift()!()
          }
          await flushMicrotasks()
        })
        expect(configureSpy).toHaveBeenCalledTimes(callsBeforeOverride + 2)
        expect(configureSpy.mock.calls.at(-1)?.[0]).toEqual({ city: 'Berlin' })
        expect(h.persisted.at(-1)?.city).toBe('Berlin')
      } finally {
        h.dispose()
      }
    })

    // 4d. Round-5 P2-3 (external SSE city update during local city failure updates Escape baseline without clobbering failed draft)
    //     & Round-5 P3-1 (standalone disable failure cleared by subsequent city/provider save confirming enabled: false)
    await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
      const h = createRealWeatherHarness({ enabled: false, city: 'Berlin', provider: 'met-norway' })
      const onSaved = vi.fn()
      const configureSpy = vi.spyOn(h.weatherClient, 'configure')
      try {
        act(() => {
          root.render(createElement(AppearanceSection, { adapter: h.adapter, t: tEn, onSaved }))
        })
        const cityInput = container.querySelector('[data-testid="reference-city-input"]')!

        // P2-3: Fail saving Paris -> external update commits Tokyo via SSE -> failed draft stays 'Paris',
        // Escape reverts to authoritative 'Tokyo' (NOT stale 'Berlin'), and re-typing 'Berlin' is NOT deduped!
        h.setFailPersist(true)
        act(() => {
          cityInput.focus()
          changeInputValue(cityInput, 'Paris')
        })
        await act(async () => {
          cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
          await flushMicrotasks()
        })
        expect(container.querySelector('[data-testid="live-weather-error-banner"]')?.textContent).toContain('disk full')

        h.setFailPersist(false)
        await act(async () => {
          await h.ctrl.configure({ city: 'Tokyo' })
          await flushMicrotasks()
        })
        expect(cityInput.value).toBe('Paris')

        act(() => {
          cityInput.focus()
          cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        })
        expect(cityInput.value).toBe('Tokyo')

        // Actively re-typing Berlin is NOT falsely deduped against stale Berlin baseline -> persists Berlin!
        const callsBeforeBerlin = configureSpy.mock.calls.length
        act(() => {
          cityInput.focus()
          changeInputValue(cityInput, 'Berlin')
        })
        await act(async () => {
          cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
          await flushMicrotasks()
        })
        expect(configureSpy).toHaveBeenCalledTimes(callsBeforeBerlin + 1)
        expect(h.persisted.at(-1)?.city).toBe('Berlin')

        // P3-1: Standalone disable failure ({ enabled: false }) -> disk recovers -> switching provider or editing city
        // confirms persisted `enabled: false`, clears stale `disk full` banner, AND fires onSaved!
        await act(async () => {
          await h.ctrl.configure({ enabled: true, city: 'Berlin' })
          await flushMicrotasks()
        })
        const syncToggle = container.querySelector('[data-testid="live-weather-sync-toggle"]')!
        const providerSelect = container.querySelector('[data-testid="live-weather-provider-select"]')!

        h.setFailPersist(true)
        await act(async () => {
          syncToggle.click()
          await flushMicrotasks()
        })
        expect(container.querySelector('[data-testid="live-weather-error-banner"]')?.textContent).toContain('disk full')
        expect(h.ctrl.getState().enabled).toBe(false)

        h.setFailPersist(false)
        const savedBeforeProvider = onSaved.mock.calls.length
        await act(async () => {
          changeSelectValue(providerSelect, 'open-meteo')
          await flushMicrotasks()
        })
        expect(h.persisted.at(-1)).toEqual({
          enabled: false,
          city: 'Berlin',
          provider: 'open-meteo',
        })
        expect(container.querySelector('[data-testid="live-weather-error-banner"]')).toBeNull()
        expect(onSaved).toHaveBeenCalledTimes(savedBeforeProvider + 1)

        // Repeat P3-1 with city edit clearing standalone disable failure
        await act(async () => {
          await h.ctrl.configure({ enabled: true, city: 'Berlin' })
          await flushMicrotasks()
        })
        h.setFailPersist(true)
        await act(async () => {
          syncToggle.click()
          await flushMicrotasks()
        })
        expect(container.querySelector('[data-testid="live-weather-error-banner"]')?.textContent).toContain('disk full')

        h.setFailPersist(false)
        const savedBeforeCity = onSaved.mock.calls.length
        act(() => {
          cityInput.focus()
          changeInputValue(cityInput, 'Osaka')
        })
        await act(async () => {
          cityInput.dispatchEvent(createFakeEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
          await flushMicrotasks()
        })
        expect(h.persisted.at(-1)).toEqual({
          enabled: false,
          city: 'Osaka',
          provider: 'open-meteo',
        })
        expect(container.querySelector('[data-testid="live-weather-error-banner"]')).toBeNull()
        expect(onSaved).toHaveBeenCalledTimes(savedBeforeCity + 1)
      } finally {
        h.dispose()
      }
    })
  })
})

// ---------------------------------------------------------------------------
// UX-7.4: Models Page Overhaul, Concurrency Safety & Portal Model Catalog Picker (#101)
// ---------------------------------------------------------------------------

describe('UX-7.4 — ModelsSection & ModelCatalogPickerModal', () => {
  it('maps built-in provider slugs to human display names and classifies custom relays vs duplicate DeepSeek accurately', () => {
    expect(formatProviderDisplayName('google', 'google', false)).toBe('Google Gemini')
    expect(formatProviderDisplayName('openrouter', 'openrouter', false)).toBe('OpenRouter')
    expect(formatProviderDisplayName('xai', 'xai', false)).toBe('xAI')
    expect(formatProviderDisplayName('siliconflow', 'siliconflow', false)).toBe('SiliconFlow')
    expect(formatProviderDisplayName('cloudflare-ai-gateway', 'cloudflare-ai-gateway', false)).toBe(
      'Cloudflare AI Gateway',
    )
    expect(formatProviderDisplayName('my-local-relay', 'my-local-relay', true)).toBe(
      'my-local-relay',
    )
    expect(formatProviderDisplayName('acme-ai-cn', 'acme-ai-cn', false)).toBe('Acme AI CN')

    const officialDs = {
      provider: 'deepseek-official',
      displayName: 'DeepSeek',
      settingsNs: 'llm-deepseek',
      settingsPath: [] as readonly string[],
      active: true,
      configured: true,
      removable: false,
      declared: false,
      defaultBaseURL: 'https://api.deepseek.com',
      derivedKeyRef: 'DEEPSEEK_API_KEY',
      keyConfigured: true,
      keyWritable: true,
      models: [],
    }
    const nonRelayDuplicate = {
      provider: 'deepseek',
      displayName: 'deepseek',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'deepseek'] as readonly string[],
      active: true,
      configured: true,
      removable: true,
      declared: false,
      defaultBaseURL: 'https://api.deepseek.com',
      baseURL: 'https://api.deepseek.com/v1',
      derivedKeyRef: 'DEEPSEEK_API_KEY',
      keyConfigured: true,
      keyWritable: true,
      models: [],
    }
    const thirdPartyRelay = {
      ...nonRelayDuplicate,
      baseURL: 'https://proxy.relay.example/v1',
    }

    expect(hasCustomRelayOrigin(nonRelayDuplicate)).toBe(false)
    expect(hasCustomRelayOrigin(thirdPartyRelay)).toBe(true)
    expect(isDuplicateOfficialDeepSeek(nonRelayDuplicate, [officialDs, nonRelayDuplicate])).toBe(
      true,
    )
    expect(isDuplicateOfficialDeepSeek(thirdPartyRelay, [officialDs, thirdPartyRelay])).toBe(false)

    // Grouping helper: flat when no `/`, vendor-grouped when `/` exists
    const flat = groupPickerCandidates(
      [{ id: 'gpt-4.1' }, { id: 'o3-mini' }],
      'Other',
      p => formatProviderDisplayName(p),
    )
    expect(flat.grouped).toBe(false)
    expect(flat.groups).toHaveLength(1)

    const grouped = groupPickerCandidates(
      [
        { id: 'openai/gpt-4.1' },
        { id: 'anthropic/claude-sonnet-4.5' },
        { id: 'anthropic/claude-haiku-4.5' },
        { id: 'custom-flat-model' },
      ],
      'Other',
      p => formatProviderDisplayName(p),
    )
    expect(grouped.grouped).toBe(true)
    expect(grouped.groups.map(g => g.key)).toEqual(['anthropic', 'openai', '__other__'])
    expect(grouped.groups[0]?.label).toBe('Anthropic')
    expect(grouped.groups[0]?.items).toHaveLength(2)
  })

  it('renders Default Primary Model card with empty guidance, unavailable warning, live save, and omits orphan slotFilter', async () => {
    await withMountedDom(async ({ container, root, changeSelectValue }) => {
      const baseAdapter = makeAdapter('default')
      const onSaved = vi.fn()
      const setDefaultModel = vi.fn(async () => {})

      // 1. Empty catalog with no saved default -> shows friendly unconfigured guidance
      const emptyState = {
        ...baseAdapter.models.state.getSnapshot(),
        catalogGroups: [],
        catalogLoaded: true,
        defaultModel: null,
      }
      const emptyAdapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: { getSnapshot: () => emptyState, subscribe: () => () => {} },
          setDefaultModel,
        },
      }
      act(() => {
        root.render(createElement(ModelsSection, { adapter: emptyAdapter, t: tZh, onSaved }))
      })
      expect(container.querySelector('[data-testid="settings-default-model-card"]')?.textContent).toContain(
        tZh('settings.models.defaultModel.noModelsHint'),
      )

      // 2. Stale/missing saved default model -> shows honest warning banner & disabled unavailable option (without redundant 3rd badge)
      const staleState = {
        ...baseAdapter.models.state.getSnapshot(),
        catalogLoaded: true,
        defaultModel: { provider: 'removed-provider', model: 'ghost-model' },
      }
      const staleAdapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: { getSnapshot: () => staleState, subscribe: () => () => {} },
          setDefaultModel,
        },
      }
      act(() => {
        root.render(createElement(ModelsSection, { adapter: staleAdapter, t: tZh, onSaved }))
      })
      expect(
        container.querySelector('[data-testid="settings-default-model-unavailable"]'),
      ).toBeNull()
      expect(
        container.querySelector('[data-testid="settings-default-model-unavailable-banner"]'),
      ).not.toBeNull()
      expect(
        container.querySelector('[data-testid="settings-default-model-select"]')?.textContent,
      ).toContain(tZh('settings.models.defaultModel.unavailable'))
      // Orphan slotFilter input ("筛选模型…") is permanently removed even when catalog has > 4 models
      expect(
        container
          .querySelector('[data-testid="settings-auxiliary-models-card"]')
          ?.querySelector('input[type="search"]'),
      ).toBeNull()

      // Selecting a valid model persists via setDefaultModel and calls transient onSaved
      const defaultSelect = container.querySelector('[data-testid="settings-default-model-select"]')!
      await act(async () => {
        changeSelectValue(defaultSelect, 'openai::gpt-4.1')
        await flushMicrotasks()
      })
      expect(setDefaultModel).toHaveBeenCalledWith({ provider: 'openai', model: 'gpt-4.1' })
      expect(onSaved).toHaveBeenCalledTimes(1)
    })
  })

  it('fixes Custom badge (row.declared), Double DeepSeek (duplicate vs relay), Official DeepSeek Account OAuth, single Cancel on Add Custom, and hidden unconfigured triple badges', async () => {
    await withMountedDom(async ({ container, root }) => {
      const baseAdapter = makeAdapter('default')
      const removeProviderConfig = vi.fn(async () => {})
      const startDeepSeekSignIn = vi.fn(async () => {})
      const signOutDeepSeek = vi.fn(async () => {})
      const onSaved = vi.fn()

      const customState = {
        ...baseAdapter.models.state.getSnapshot(),
        deepSeekAccount: {
          available: true,
          signedIn: false,
          phase: 'idle' as const,
          authorizeUrl: null,
          attemptId: null,
          profileName: null,
          profileContact: null,
          error: null,
        },
        providers: [
          {
            provider: 'deepseek-official',
            displayName: 'DeepSeek',
            settingsNs: 'llm-deepseek',
            settingsPath: [] as readonly string[],
            active: true,
            configured: true,
            removable: false,
            declared: false,
            defaultBaseURL: 'https://api.deepseek.com',
            derivedKeyRef: 'DEEPSEEK_API_KEY',
            keyConfigured: false,
            keyWritable: true,
            models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
            catalogModelCount: 2,
          },
          {
            // Standalone deepseek-account should be merged into official DeepSeek card
            provider: 'deepseek-account',
            displayName: 'DeepSeek Account',
            settingsNs: 'llm-deepseek-account',
            settingsPath: [] as readonly string[],
            active: true,
            configured: true,
            removable: false,
            editable: false,
            derivedKeyRef: 'DEEPSEEK_ACCOUNT',
            keyConfigured: true,
            keyWritable: false,
            models: [],
          },
          {
            // Built-in Google with removable=true MUST NOT receive Custom badge because declared=false
            provider: 'google',
            displayName: 'google',
            settingsNs: 'llm-pi-ai',
            settingsPath: ['providers', 'google'] as readonly string[],
            active: true,
            configured: true,
            removable: true,
            declared: false,
            defaultBaseURL: 'https://generativelanguage.googleapis.com/v1beta',
            derivedKeyRef: 'GEMINI_API_KEY',
            keyConfigured: true,
            keyWritable: true,
            models: [{ id: 'gemini-2.5-pro' }],
          },
          {
            // Active non-relay duplicate llm-pi-ai/deepseek -> flagged Duplicate with one-click cleanup
            provider: 'deepseek',
            displayName: 'deepseek',
            settingsNs: 'llm-pi-ai',
            settingsPath: ['providers', 'deepseek'] as readonly string[],
            active: true,
            configured: true,
            removable: true,
            declared: false,
            defaultBaseURL: 'https://api.deepseek.com',
            derivedKeyRef: 'DEEPSEEK_API_KEY',
            keyConfigured: true,
            keyWritable: true,
            models: [],
          },
          {
            // Unconfigured built-in should hide noisy triple badges when disclosed
            provider: 'mistral',
            displayName: 'mistral',
            settingsNs: 'llm-pi-ai',
            settingsPath: ['providers', 'mistral'] as readonly string[],
            active: false,
            configured: false,
            removable: false,
            declared: false,
            derivedKeyRef: 'MISTRAL_API_KEY',
            keyConfigured: false,
            keyWritable: true,
            models: [],
          },
        ],
      }

      const adapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: { getSnapshot: () => customState, subscribe: () => () => {} },
          removeProviderConfig,
          startDeepSeekSignIn,
          signOutDeepSeek,
        },
      }

      act(() => {
        root.render(createElement(ModelsSection, { adapter, t: tZh, onSaved }))
      })

      // 1. Standalone deepseek-account card is merged (not duplicated)
      expect(container.querySelector('[data-apsis-provider-row="deepseek-account"]')).toBeNull()

      // 2. Official DeepSeek eliminates double "待配置密钥" + "未配置密钥" badges
      const officialCard = container.querySelector('[data-apsis-provider-row="deepseek-official"]')!
      expect(officialCard.textContent).toContain(tZh('settings.models.providers.statusNeedsKey'))
      expect(officialCard.textContent).not.toContain(tZh('settings.models.providers.keyMissing'))

      // Expanding Official DeepSeek exposes Sign In button and neutral/DeepSeek placeholders (never api.openai.com or gpt-4.1-mini)
      act(() => {
        officialCard.querySelector('[data-testid="provider-expand-deepseek-official"]')!.click()
      })
      const officialEditor = container.querySelector('[data-testid="provider-editor-deepseek-official"]')!
      expect(officialEditor.querySelector('[data-testid="deepseek-account-signin-btn"]')).not.toBeNull()
      expect(
        officialEditor
          .querySelector('[data-testid="provider-add-model-input-deepseek-official"]')
          ?.getAttribute('placeholder'),
      ).toContain('deepseek-chat')
      expect(
        officialEditor
          .querySelector('[data-testid="provider-baseurl-deepseek-official"]')
          ?.getAttribute('placeholder'),
      ).not.toContain('openai.com')

      await act(async () => {
        officialEditor.querySelector('[data-testid="deepseek-account-signin-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(startDeepSeekSignIn).toHaveBeenCalledTimes(1)

      // 3. Built-in Google renders "Google Gemini" and NEVER displays "自定义" badge despite removable=true
      const googleCard = container.querySelector('[data-apsis-provider-row="google"]')!
      expect(googleCard.textContent).toContain('Google Gemini')
      expect(googleCard.textContent).not.toContain(tZh('settings.models.providers.customBadge'))

      // 4 (P1-04): Unkeyed official DeepSeek MUST NOT falsely flag configured llm-pi-ai/deepseek as duplicate
      expect(container.querySelector('[data-testid="provider-duplicate-badge-deepseek"]')).toBeNull()
      expect(container.querySelector('[data-testid="provider-remove-duplicate-deepseek"]')).toBeNull()

      // 5. Unconfigured built-in Mistral hides noisy triple badges ("未启用", "未配置密钥", "0 个模型")
      act(() => {
        container.querySelector('[data-testid="settings-providers-builtin-disclosure"]')!.click()
      })
      const mistralCard = container.querySelector('[data-apsis-provider-row="mistral"]')!
      expect(mistralCard.textContent).toContain('Mistral')
      expect(mistralCard.textContent).not.toContain(tZh('settings.models.providers.statusInactive'))
      expect(mistralCard.textContent).not.toContain(tZh('settings.models.providers.keyMissing'))
      expect(mistralCard.textContent).not.toContain('0 个模型')

      // 6. Opening Add Custom Provider shows ONLY ONE Cancel button (header toggle hides while form is open)
      act(() => {
        container.querySelector('[data-testid="add-custom-provider-btn"]')!.click()
      })
      expect(container.querySelector('[data-testid="add-custom-provider-btn"]')).toBeNull()
      const cancelButtons = container
        .querySelector('[data-testid="settings-providers-card"]')!
        .querySelectorAll('button')
        .filter(b => b.textContent.trim() === tZh('settings.common.cancel'))
      expect(cancelButtons).toHaveLength(1)
    })
  })

  it('auto-saves Base URL/protocol/allowUnauthenticated via serialized FIFO queue, syncs revision after clearKey, and uses inline two-step remove confirm', async () => {
    await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
      const baseAdapter = makeAdapter('default')
      let liveRev = 10
      let liveRow = {
        provider: 'ollama-custom',
        displayName: 'ollama-custom',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'ollama-custom'] as readonly string[],
        active: true,
        configured: true,
        removable: true,
        declared: true,
        editable: true,
        baseURL: 'http://127.0.0.1:11434/v1',
        api: 'openai-completions',
        allowUnauthenticated: false,
        apiKeyEnv: 'OLLAMA_CUSTOM_API_KEY',
        derivedKeyRef: 'OLLAMA_CUSTOM_API_KEY',
        keyConfigured: true,
        keySource: 'file',
        keyMasked: 'sk-••••1234',
        keyWritable: true,
        models: [{ id: 'llama3.3' }],
        revision: liveRev,
      }
      const listeners = new Set<() => void>()
      let cachedSnap = {
        ...baseAdapter.models.state.getSnapshot(),
        providers: [liveRow],
      }
      const emit = () => {
        cachedSnap = {
          ...baseAdapter.models.state.getSnapshot(),
          providers: [liveRow],
        }
        for (const fn of [...listeners]) fn()
      }
      const getSnapshot = () => cachedSnap

      const callLog: string[] = []
      const seenRevisions: Array<number | undefined> = []
      let releaseClearKey!: () => void
      const clearKeyGate = new Promise<void>(resolve => {
        releaseClearKey = resolve
      })

      const unsetApiKey = vi.fn(async () => {
        callLog.push('unsetApiKey:start')
        await clearKeyGate
        liveRev += 1
        liveRow = { ...liveRow, keyConfigured: false, keySource: undefined, keyMasked: undefined, revision: liveRev }
        callLog.push(`unsetApiKey:end@${liveRev}`)
        emit()
      })
      const saveProviderConfig = vi.fn(
        async (
          _id: string,
          patch: {
            readonly baseURL?: string
            readonly api?: string
            readonly allowUnauthenticated?: boolean
            readonly expectedRevision?: number
          },
        ) => {
          callLog.push(`save:${Object.keys(patch).filter(k => k !== 'expectedRevision').join(',')}`)
          seenRevisions.push(patch.expectedRevision)
          liveRev += 1
          liveRow = {
            ...liveRow,
            ...(patch.baseURL !== undefined ? { baseURL: patch.baseURL } : {}),
            ...(patch.api !== undefined ? { api: patch.api } : {}),
            ...(patch.allowUnauthenticated !== undefined
              ? { allowUnauthenticated: patch.allowUnauthenticated }
              : {}),
            revision: liveRev,
          }
          emit()
        },
      )
      const removeProviderConfig = vi.fn(async () => {
        callLog.push('removeProvider')
      })
      const onSaved = vi.fn()

      const adapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: {
            getSnapshot,
            subscribe: fn => {
              listeners.add(fn)
              return () => listeners.delete(fn)
            },
          },
          unsetApiKey,
          saveProviderConfig,
          removeProviderConfig,
        },
      }

      act(() => {
        root.render(createElement(ModelsSection, { adapter, t: tEn, onSaved }))
      })

      act(() => {
        container.querySelector('[data-testid="provider-expand-ollama-custom"]')!.click()
      })
      const editor = container.querySelector('[data-testid="provider-editor-ollama-custom"]')!

      // No "Save config" button exists anywhere
      expect(editor.textContent).not.toContain('Save config')

      // IME composing Enter on Base URL must NOT trigger save
      const baseUrlInput = editor.querySelector('[data-testid="provider-baseurl-ollama-custom"]')!
      act(() => {
        changeInputValue(baseUrlInput, 'http://127.0.0.1:11435/v1')
        baseUrlInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }),
        )
      })
      expect(saveProviderConfig).not.toHaveBeenCalled()

      // Concurrent race: click Clear Key (held in flight), THEN immediately blur Base URL, toggle allowUnauthenticated, and change protocol!
      const clearKeyBtn = editor.querySelector('[data-testid="provider-clear-key-ollama-custom"]')!
      const allowUnauthBtn = editor.querySelector('[data-testid="provider-allow-unauth-ollama-custom"]')!
      const protocolSelect = editor.querySelector('[data-testid="provider-protocol-ollama-custom"]')!

      await act(async () => {
        clearKeyBtn.click()
        baseUrlInput.focus()
        baseUrlInput.blur()
        allowUnauthBtn.click()
        changeSelectValue(protocolSelect, 'openai-responses')
        await flushMicrotasks()
      })

      // While clearKey is still in flight, queued saves MUST NOT have fired yet
      expect(callLog).toEqual(['unsetApiKey:start'])

      // Release clearKey -> entire FIFO chain executes strictly in order with fresh monotonically advancing revisions (11, 12, 13)!
      await act(async () => {
        releaseClearKey()
        await flushMicrotasks()
        await flushMicrotasks()
      })

      expect(callLog).toEqual([
        'unsetApiKey:start',
        'unsetApiKey:end@11',
        'save:baseURL',
        'save:allowUnauthenticated,clearApiKeyEnv',
        'save:api',
      ])
      expect(seenRevisions).toEqual([11, 12, 13])
      expect(onSaved).toHaveBeenCalledTimes(4)

      // Inline two-step confirm for deleting custom provider
      act(() => {
        editor.querySelector('[data-testid="provider-remove-ollama-custom"]')!.click()
      })
      expect(removeProviderConfig).not.toHaveBeenCalled()
      expect(
        editor.querySelector('[data-testid="provider-remove-confirm-bar-ollama-custom"]'),
      ).not.toBeNull()
      await act(async () => {
        editor.querySelector('[data-testid="provider-remove-confirm-ollama-custom"]')!.click()
        await flushMicrotasks()
      })
      expect(removeProviderConfig).toHaveBeenCalledWith('ollama-custom')
    })
  })

  it('(#101) decouples discovery into Portal ModelCatalogPickerModal with search, vendor grouping/collapse, <=25 batch guard, serialized rapid +/- toggles, and legacy selected-models overflow protection', async () => {
    await withMountedDom(async ({ container, doc, root, changeInputValue }) => {
      const baseAdapter = makeAdapter('default')
      let liveRev = 1
      const initialLegacyModels = Array.from({ length: 18 }, (_, i) => ({
        id: `legacy/model-${String(i + 1).padStart(2, '0')}`,
      }))
      let liveRow = {
        provider: 'openrouter',
        displayName: 'openrouter',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'openrouter'] as readonly string[],
        active: true,
        configured: true,
        removable: true,
        declared: false,
        editable: true,
        defaultBaseURL: 'https://openrouter.ai/api/v1',
        derivedKeyRef: 'OPENROUTER_API_KEY',
        keyConfigured: true,
        keyWritable: true,
        models: initialLegacyModels,
        revision: liveRev,
      }
      const listeners = new Set<() => void>()
      let cachedOpenRouterSnap = {
        ...baseAdapter.models.state.getSnapshot(),
        providers: [liveRow],
      }
      const emit = () => {
        cachedOpenRouterSnap = {
          ...baseAdapter.models.state.getSnapshot(),
          providers: [liveRow],
        }
        for (const fn of [...listeners]) fn()
      }

      // 30 discovered models across anthropic (2) + google (28) -> total > 25 so "Add filtered" starts hidden!
      const discoveredCatalog = [
        { id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5' },
        { id: 'anthropic/claude-haiku-4.5', name: 'Claude Haiku 4.5' },
        ...Array.from({ length: 28 }, (_, i) => ({
          id: `google/gemini-model-${String(i + 1).padStart(2, '0')}`,
          name: `Gemini Model ${String(i + 1)}`,
        })),
      ]
      const discoverModels = vi.fn(async () => discoveredCatalog)
      const saveCalls: Array<{ models: readonly string[]; expectedRevision?: number }> = []
      const saveProviderConfig = vi.fn(
        async (
          _id: string,
          patch: {
            readonly models?: readonly { readonly id: string }[]
            readonly expectedRevision?: number
          },
        ) => {
          saveCalls.push({
            models: (patch.models ?? []).map(m => m.id),
            expectedRevision: patch.expectedRevision,
          })
          liveRev += 1
          liveRow = {
            ...liveRow,
            ...(patch.models !== undefined ? { models: [...patch.models] } : {}),
            revision: liveRev,
          }
          emit()
        },
      )
      const onSaved = vi.fn()

      const adapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: {
            getSnapshot: () => cachedOpenRouterSnap,
            subscribe: fn => {
              listeners.add(fn)
              return () => listeners.delete(fn)
            },
          },
          discoverModels,
          saveProviderConfig,
        },
      }

      act(() => {
        root.render(createElement(ModelsSection, { adapter, t: tEn, onSaved }))
      })

      // Expand OpenRouter -> legacy 18 models collapse to preview of 12 with Show all (18) + two-step Clear all
      act(() => {
        container.querySelector('[data-testid="provider-expand-openrouter"]')!.click()
      })
      const editor = container.querySelector('[data-testid="provider-editor-openrouter"]')!
      expect(editor.querySelectorAll('[data-selected-model]')).toHaveLength(12)
      const showAllBtn = editor.querySelector('[data-testid="provider-models-expand-openrouter"]')!
      expect(showAllBtn.textContent).toContain('18')
      act(() => {
        showAllBtn.click()
      })
      expect(editor.querySelectorAll('[data-selected-model]')).toHaveLength(18)

      // Inline two-step Clear all models empties the 18 legacy models cleanly
      act(() => {
        editor.querySelector('[data-testid="provider-clear-models-openrouter"]')!.click()
      })
      expect(saveProviderConfig).not.toHaveBeenCalled()
      await act(async () => {
        editor.querySelector('[data-testid="provider-clear-models-confirm-openrouter"]')!.click()
        await flushMicrotasks()
      })
      expect(liveRow.models).toHaveLength(0)

      // Click Discover models -> runs pure read-only discovery (NO extra saveProviderConfig call!) and opens Portal modal
      const savesBeforeDiscover = saveProviderConfig.mock.calls.length
      await act(async () => {
        editor.querySelector('[data-testid="provider-discover-openrouter"]')!.click()
        await flushMicrotasks()
      })
      expect(discoverModels).toHaveBeenCalledTimes(1)
      expect(saveProviderConfig).toHaveBeenCalledTimes(savesBeforeDiscover)

      const modal = doc.body.querySelector('[data-testid="model-catalog-picker-modal"]')!
      expect(modal).not.toBeNull()
      expect(modal.getAttribute('role')).toBe('dialog')
      expect(modal.getAttribute('aria-modal')).toBe('true')
      expect(
        doc.body
          .querySelector('[data-testid="model-catalog-picker-backdrop"]')
          ?.getAttribute('data-apsis-modal-portal'),
      ).toBe('true')

      // 30 filtered models (> 25) -> restrained "Add filtered" button MUST be hidden
      expect(modal.querySelector('[data-testid="model-picker-add-filtered"]')).toBeNull()

      // Vendor groups auto-grouped into anthropic & google; clicking group header collapses & expands
      const anthropicToggle = modal.querySelector('[data-testid="picker-group-toggle-anthropic"]')!
      expect(anthropicToggle.getAttribute('aria-expanded')).toBe('true')
      act(() => {
        anthropicToggle.click()
      })
      expect(anthropicToggle.getAttribute('aria-expanded')).toBe('false')
      expect(modal.querySelector('[data-picker-model="anthropic/claude-sonnet-4.5"]')).toBeNull()
      act(() => {
        anthropicToggle.click()
      })
      expect(modal.querySelector('[data-picker-model="anthropic/claude-sonnet-4.5"]')).not.toBeNull()

      // Search narrows to 2 Anthropic models (<= 25) -> restrained "Add filtered (2)" appears
      const searchInput = modal.querySelector('[data-testid="model-picker-search"]')!
      act(() => {
        changeInputValue(searchInput, 'claude')
      })
      expect(modal.querySelectorAll('[data-picker-model]')).toHaveLength(2)
      expect(modal.querySelector('[data-testid="model-picker-add-filtered"]')).not.toBeNull()

      // Rapid back-to-back `+` clicks persist serially without losing either model
      const plusSonnet = modal.querySelector('[data-testid="picker-toggle-anthropic/claude-sonnet-4.5"]')!
      const plusHaiku = modal.querySelector('[data-testid="picker-toggle-anthropic/claude-haiku-4.5"]')!
      await act(async () => {
        plusSonnet.click()
        plusHaiku.click()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      expect(liveRow.models.map(m => m.id)).toEqual([
        'anthropic/claude-sonnet-4.5',
        'anthropic/claude-haiku-4.5',
      ])
      expect(saveCalls.at(-2)?.models).toEqual(['anthropic/claude-sonnet-4.5'])
      expect(saveCalls.at(-1)?.models).toEqual([
        'anthropic/claude-sonnet-4.5',
        'anthropic/claude-haiku-4.5',
      ])
      expect(saveCalls.at(-1)?.expectedRevision).toBe((saveCalls.at(-2)?.expectedRevision ?? 0) + 1)

      // Switch to Selected filter -> shows only the 2 selected models; clicking `−` removes Haiku
      act(() => {
        modal.querySelector('[data-testid="model-picker-search-clear"]')!.click()
      })
      act(() => {
        modal.querySelector('[data-segment-value="selected"]')!.click()
      })
      expect(modal.querySelectorAll('[data-picker-model]')).toHaveLength(2)

      await act(async () => {
        modal.querySelector('[data-testid="picker-toggle-anthropic/claude-haiku-4.5"]')!.click()
        await flushMicrotasks()
      })
      expect(liveRow.models.map(m => m.id)).toEqual(['anthropic/claude-sonnet-4.5'])
      expect(modal.querySelectorAll('[data-picker-model]')).toHaveLength(1)
    })
  })

  it('(#109 P1-02/P2-07/P2-09) filters unauthenticated providers out of global selects, renders curated empty hint, shows legacySplit notice, distinguishes DeepSeek billing routes, and splits remove vs delete wording', async () => {
    await withMountedDom(async ({ container, root }) => {
      const baseAdapter = makeAdapter('default')
      const customState = {
        ...baseAdapter.models.state.getSnapshot(),
        deepSeekAccount: {
          available: true,
          signedIn: true,
          phase: 'signed-in' as const,
          authorizeUrl: null,
          attemptId: null,
          profileName: 'Dev',
          profileContact: null,
          error: null,
        },
        auxiliarySlots: {
          ...baseAdapter.models.state.getSnapshot().auxiliarySlots,
          legacySplit: {
            organizer: { provider: 'google', model: 'gemini-2.5-flash' },
            judge: { provider: 'deepseek-official', model: 'deepseek-chat' },
          },
        },
        catalogGroups: [
          {
            id: 'deepseek-account',
            name: 'DeepSeek Account',
            models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
          },
          {
            id: 'deepseek-official',
            name: 'DeepSeek',
            models: [{ id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }],
          },
          {
            id: 'deepseek',
            name: 'DeepSeek Relay',
            models: [{ id: 'deepseek-v3-relay', name: 'DeepSeek Relay' }],
          },
          {
            id: 'unauthed-cloud',
            name: 'Unauthed Cloud',
            models: [{ id: 'unusable-model', name: 'Unusable Model' }],
          },
          {
            id: 'local-keyless',
            name: 'Local Keyless',
            models: [{ id: 'llama3.3', name: 'Llama 3.3' }],
          },
        ],
        providers: [
          {
            provider: 'deepseek-official',
            displayName: 'DeepSeek',
            settingsNs: 'llm-deepseek',
            settingsPath: [] as readonly string[],
            active: true,
            configured: true,
            removable: false,
            declared: false,
            defaultBaseURL: 'https://api.deepseek.com',
            derivedKeyRef: 'DEEPSEEK_API_KEY',
            keyConfigured: true,
            keyWritable: true,
            models: [{ id: 'deepseek-reasoner' }],
          },
          {
            provider: 'deepseek',
            displayName: 'deepseek',
            settingsNs: 'llm-pi-ai',
            settingsPath: ['providers', 'deepseek'] as readonly string[],
            active: true,
            configured: true,
            removable: true,
            declared: false,
            defaultBaseURL: 'https://api.deepseek.com',
            baseURL: 'https://relay.example.com/v1',
            derivedKeyRef: 'DEEPSEEK_API_KEY',
            keyConfigured: true,
            keyWritable: true,
            models: [{ id: 'deepseek-v3-relay' }],
          },
          {
            provider: 'unauthed-cloud',
            displayName: 'Unauthed Cloud',
            settingsNs: 'llm-pi-ai',
            settingsPath: ['providers', 'unauthed-cloud'] as readonly string[],
            active: true,
            configured: true,
            removable: true,
            declared: false,
            apiKeyEnv: 'UNAUTHED_API_KEY',
            derivedKeyRef: 'UNAUTHED_API_KEY',
            keyConfigured: false,
            keyWritable: true,
            modelSelectionMode: 'curated' as const,
            catalogModelCount: 412,
            models: [],
          },
          {
            provider: 'local-keyless',
            displayName: 'Local Keyless',
            settingsNs: 'llm-pi-ai',
            settingsPath: ['providers', 'local-keyless'] as readonly string[],
            active: true,
            configured: true,
            removable: true,
            declared: true,
            baseURL: 'http://127.0.0.1:11434/v1',
            allowUnauthenticated: true,
            keyConfigured: false,
            keyWritable: true,
            models: [{ id: 'llama3.3' }],
          },
        ],
      }

      const adapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: { getSnapshot: () => customState, subscribe: () => () => {} },
        },
      }

      act(() => {
        root.render(createElement(ModelsSection, { adapter, t: tZh }))
      })

      // P1-02: Unauthenticated cloud provider models excluded from global selects; keyless local included
      const defaultSelect = container.querySelector('[data-testid="settings-default-model-select"]')!
      expect(defaultSelect.textContent).not.toContain('unusable-model')
      expect(defaultSelect.textContent).toContain('Llama 3.3')

      // P2-09: Global dropdown optgroups distinguish DeepSeek Account vs API Key vs Relay
      const optgroupLabels = defaultSelect
        .querySelectorAll('optgroup')
        .map(el => el.getAttribute('label'))
      expect(optgroupLabels).toContain(tZh('settings.models.route.deepseekAccount'))
      expect(optgroupLabels).toContain(tZh('settings.models.route.deepseekApiKey'))
      expect(optgroupLabels).toContain(tZh('settings.models.route.deepseekRelay'))

      // P2-07: Legacy split notice renders under Unified Auxiliary Model
      const splitNotice = container.querySelector('[data-testid="aux-slot-legacy-split-notice"]')
      expect(splitNotice).not.toBeNull()
      expect(splitNotice?.textContent).toContain('gemini-2.5-flash')
      expect(splitNotice?.textContent).toContain('deepseek-chat')

      // P1-02 curated empty state: built-in `unauthed-cloud` in curated mode shows 0 models + curatedEmptyHint (never 412)
      const unauthedCard = container.querySelector('[data-apsis-provider-row="unauthed-cloud"]')!
      expect(unauthedCard.textContent).toContain('0 个模型')
      expect(unauthedCard.textContent).not.toContain('412')

      // Built-in remove wording ("移除配置" / "确认移除") vs custom declared delete wording ("删除供应商" / "确认删除")
      act(() => {
        unauthedCard.querySelector('[data-testid="provider-expand-unauthed-cloud"]')!.click()
      })
      const unauthedEditor = container.querySelector('[data-testid="provider-editor-unauthed-cloud"]')!
      expect(unauthedEditor.textContent).toContain(tZh('settings.models.providers.curatedEmptyHint'))
      const builtInRemoveBtn = unauthedEditor.querySelector('[data-testid="provider-remove-unauthed-cloud"]')!
      expect(builtInRemoveBtn.textContent).toBe(tZh('settings.models.providers.removeCustom'))
      act(() => {
        builtInRemoveBtn.click()
      })
      expect(
        unauthedEditor.querySelector('[data-testid="provider-remove-confirm-unauthed-cloud"]')?.textContent,
      ).toBe(tZh('settings.models.providers.removeConfirmYes'))

      act(() => {
        container.querySelector('[data-testid="provider-expand-local-keyless"]')!.click()
      })
      const customEditor = container.querySelector('[data-testid="provider-editor-local-keyless"]')!
      const customDeleteBtn = customEditor.querySelector('[data-testid="provider-remove-local-keyless"]')!
      expect(customDeleteBtn.textContent).toBe(tZh('settings.models.providers.deleteCustom'))
      act(() => {
        customDeleteBtn.click()
      })
      expect(
        customEditor.querySelector('[data-testid="provider-remove-confirm-local-keyless"]')?.textContent,
      ).toBe(tZh('settings.models.providers.deleteCustomConfirmYes'))

      // Official DeepSeek hides raw `deepseek-official` code ID tag when expanded
      act(() => {
        container.querySelector('[data-testid="provider-expand-deepseek-official"]')!.click()
      })
      const dsCard = container.querySelector('[data-apsis-provider-row="deepseek-official"]')!
      expect(dsCard.textContent).not.toContain('deepseek-official')

      // Direct unit check on formatCatalogGroupLabel with merged providers list (no deepseek-account card)
      expect(
        formatCatalogGroupLabel(
          { id: 'deepseek-official', name: 'DeepSeek' },
          [customState.providers[0]!],
          tZh,
          customState.catalogGroups.slice(0, 2),
        ),
      ).toBe(tZh('settings.models.route.deepseekApiKey'))
    })
  })

  it('(#109 P1-03) serializes cross-provider edits across shared llm-pi-ai namespace and preserves external-window model inserts via reload & 409 conflict retry', async () => {
    await withMountedDom(async ({ container, root, changeInputValue, changeSelectValue }) => {
      const baseAdapter = makeAdapter('default')
      let liveRev = 5
      let openrouterRow = {
        provider: 'openrouter',
        displayName: 'openrouter',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'openrouter'] as readonly string[],
        active: true,
        configured: true,
        removable: true,
        declared: false,
        editable: true,
        baseURL: 'https://openrouter.ai/api/v1',
        defaultBaseURL: 'https://openrouter.ai/api/v1',
        derivedKeyRef: 'OPENROUTER_API_KEY',
        keyConfigured: true,
        keyWritable: true,
        models: [] as readonly { readonly id: string; readonly name?: string }[],
        revision: liveRev,
      }
      let localRow = {
        provider: 'local-b',
        displayName: 'local-b',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'local-b'] as readonly string[],
        active: true,
        configured: true,
        removable: true,
        declared: true,
        editable: true,
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:11434/v1',
        allowUnauthenticated: true,
        keyConfigured: false,
        keyWritable: true,
        models: [{ id: 'llama3.3' }],
        revision: liveRev,
      }

      const listeners = new Set<() => void>()
      let cachedSnap = {
        ...baseAdapter.models.state.getSnapshot(),
        providers: [openrouterRow, localRow],
        lastMutatedRevisions: {} as Record<string, number>,
      }
      const emit = () => {
        cachedSnap = {
          ...baseAdapter.models.state.getSnapshot(),
          providers: [openrouterRow, localRow],
          lastMutatedRevisions: { 'llm-pi-ai': liveRev },
        }
        for (const fn of [...listeners]) fn()
      }

      let releaseFirstAdd!: () => void
      const firstAddGate = new Promise<void>(resolve => {
        releaseFirstAdd = resolve
      })
      let externalInsertInjected = false
      let forceOne409 = false
      const saveTrace: Array<{ id: string; rev?: number; models?: readonly string[] }> = []

      const load = vi.fn(async () => {
        emit()
      })
      const saveProviderConfig = vi.fn(
        async (
          id: string,
          patch: {
            readonly baseURL?: string
            readonly api?: string
            readonly models?: readonly { readonly id: string; readonly name?: string }[]
            readonly expectedRevision?: number
          },
        ) => {
          saveTrace.push({
            id,
            rev: patch.expectedRevision,
            ...(patch.models ? { models: patch.models.map(m => m.id) } : {}),
          })
          if (id === 'openrouter' && patch.models?.some(m => m.id === 'model-a') && !externalInsertInjected) {
            await firstAddGate
            // Apply model-a (rev 5 -> 6), then simulate another window inserting `external-x` (rev 6 -> 7)
            liveRev = 6
            openrouterRow = { ...openrouterRow, models: [...patch.models], revision: liveRev }
            localRow = { ...localRow, revision: liveRev }
            emit()

            externalInsertInjected = true
            forceOne409 = true
            return
          }
          if (forceOne409) {
            forceOne409 = false
            // External window landed `external-x` at rev 7 right before our queued `model-b` mutate!
            liveRev = 7
            openrouterRow = {
              ...openrouterRow,
              models: [...openrouterRow.models, { id: 'external-x', name: 'external-x' }],
              revision: liveRev,
            }
            localRow = { ...localRow, revision: liveRev }
            throw new Error('409 revision conflict')
          }
          liveRev += 1
          if (id === 'openrouter') {
            openrouterRow = {
              ...openrouterRow,
              ...(patch.baseURL !== undefined ? { baseURL: patch.baseURL } : {}),
              ...(patch.models !== undefined ? { models: [...patch.models] } : {}),
              revision: liveRev,
            }
          } else if (id === 'local-b') {
            localRow = {
              ...localRow,
              ...(patch.api !== undefined ? { api: patch.api } : {}),
              revision: liveRev,
            }
          }
          localRow = { ...localRow, revision: liveRev }
          openrouterRow = { ...openrouterRow, revision: liveRev }
          emit()
        },
      )

      const adapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: {
            getSnapshot: () => cachedSnap,
            subscribe: fn => {
              listeners.add(fn)
              return () => listeners.delete(fn)
            },
          },
          load,
          saveProviderConfig,
        },
      }

      act(() => {
        root.render(createElement(ModelsSection, { adapter, t: tEn }))
      })

      // Expand openrouter and submit `model-a` (held by gate) + immediately submit `model-b`
      act(() => {
        container.querySelector('[data-testid="provider-expand-openrouter"]')!.click()
      })
      const orInput = container.querySelector('[data-testid="provider-add-model-input-openrouter"]')!
      const orForm = orInput.closest('form')!

      act(() => {
        changeInputValue(orInput, 'model-a')
      })
      await act(async () => {
        orForm.dispatchEvent(createFakeEvent('submit', { bubbles: true, cancelable: true }))
        await flushMicrotasks()
      })
      act(() => {
        changeInputValue(orInput, 'model-b')
      })
      await act(async () => {
        orForm.dispatchEvent(createFakeEvent('submit', { bubbles: true, cancelable: true }))
        await flushMicrotasks()
      })

      // While openrouter's `model-a` is still in flight, switch to `local-b` and change protocol
      act(() => {
        container.querySelector('[data-testid="provider-expand-local-b"]')!.click()
      })
      const localProto = container.querySelector('[data-testid="provider-protocol-local-b"]')!
      await act(async () => {
        changeSelectValue(localProto, 'openai-responses')
        await flushMicrotasks()
      })

      // Because both share namespace `llm-pi-ai`, neither `model-b` nor `local-b` fired yet!
      expect(saveTrace).toHaveLength(1)

      // Release `model-a` -> `model-b` hits 409, reloads `[model-a, external-x]` at rev 7, merges `[model-a, external-x, model-b]` at rev 7->8,
      // and then `local-b` runs cleanly at rev 8->9!
      await act(async () => {
        releaseFirstAdd()
        await flushMicrotasks()
        await flushMicrotasks()
        await flushMicrotasks()
        await flushMicrotasks()
      })

      expect(openrouterRow.models.map(m => m.id)).toEqual(['model-a', 'external-x', 'model-b'])
      expect(localRow.api).toBe('openai-responses')
      expect(saveTrace.at(-1)).toEqual({ id: 'local-b', rev: 8 })
    })
  })

  it('(#109 P1-04) flags duplicate llm-pi-ai/deepseek ONLY on same key ref with keyed official DeepSeek, protects independent keys/relays, and locks dormant deepseek clone until relay URL is set', async () => {
    const officialKeyed = {
      provider: 'deepseek-official',
      displayName: 'DeepSeek',
      settingsNs: 'llm-deepseek',
      settingsPath: [] as readonly string[],
      active: true,
      configured: true,
      removable: false,
      declared: false,
      defaultBaseURL: 'https://api.deepseek.com',
      derivedKeyRef: 'DEEPSEEK_API_KEY',
      keyConfigured: true,
      keyWritable: true,
      models: [{ id: 'deepseek-chat' }],
    }
    const officialAccountOnly = { ...officialKeyed, keyConfigured: false }
    const sameRefClone = {
      provider: 'deepseek',
      displayName: 'deepseek',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'deepseek'] as readonly string[],
      active: true,
      configured: true,
      removable: true,
      declared: false,
      defaultBaseURL: 'https://api.deepseek.com',
      derivedKeyRef: 'DEEPSEEK_API_KEY',
      keyConfigured: true,
      keyWritable: true,
      models: [],
    }
    const independentTeamKeyRow = {
      ...sameRefClone,
      apiKeyEnv: 'TEAM_DEEPSEEK_API_KEY',
    }
    const relayRow = {
      ...sameRefClone,
      baseURL: 'https://relay.example.com/v1',
    }
    const dormantClone = {
      ...sameRefClone,
      active: false,
      configured: false,
      removable: false,
      keyConfigured: false,
    }

    expect(isDuplicateOfficialDeepSeek(sameRefClone, [officialKeyed, sameRefClone])).toBe(true)
    expect(isDuplicateOfficialDeepSeek(independentTeamKeyRow, [officialKeyed, independentTeamKeyRow])).toBe(false)
    expect(isDuplicateOfficialDeepSeek(relayRow, [officialKeyed, relayRow])).toBe(false)
    expect(isDuplicateOfficialDeepSeek(sameRefClone, [officialAccountOnly, sameRefClone])).toBe(false)
    expect(isDormantOfficialDeepSeekClone(dormantClone, [officialKeyed, dormantClone])).toBe(true)
    expect(isDormantOfficialDeepSeekClone({ ...dormantClone, baseURL: 'https://relay.example.com/v1' }, [officialKeyed, dormantClone])).toBe(false)

    await withMountedDom(async ({ container, root, changeInputValue }) => {
      const baseAdapter = makeAdapter('default')
      const removeProviderConfig = vi.fn(async () => {})
      const setApiKey = vi.fn(async () => {})
      const customState = {
        ...baseAdapter.models.state.getSnapshot(),
        providers: [officialKeyed, sameRefClone],
      }
      const adapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: { getSnapshot: () => customState, subscribe: () => () => {} },
          removeProviderConfig,
          setApiKey,
        },
      }

      act(() => {
        root.render(createElement(ModelsSection, { adapter, t: tZh }))
      })
      // Same-ref active duplicate shows badge + one-click cleanup
      expect(container.querySelector('[data-testid="provider-duplicate-badge-deepseek"]')).not.toBeNull()
      await act(async () => {
        container.querySelector('[data-testid="provider-remove-duplicate-deepseek"]')!.click()
        await flushMicrotasks()
      })
      expect(removeProviderConfig).toHaveBeenCalledWith('deepseek')

      // Dormant clone blocks key save & discover until third-party relay baseURL is entered
      const dormantState = {
        ...baseAdapter.models.state.getSnapshot(),
        providers: [officialKeyed, dormantClone],
      }
      const dormantAdapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: { getSnapshot: () => dormantState, subscribe: () => () => {} },
          setApiKey,
        },
      }
      act(() => {
        root.render(createElement(ModelsSection, { adapter: dormantAdapter, t: tZh }))
      })
      act(() => {
        container.querySelector('[data-testid="settings-providers-builtin-disclosure"]')!.click()
      })
      act(() => {
        container.querySelector('[data-testid="provider-expand-deepseek"]')!.click()
      })
      const editor = container.querySelector('[data-testid="provider-editor-deepseek"]')!
      expect(editor.textContent).toContain(tZh('settings.models.providers.dormantDuplicateHint'))
      const saveKeyBtn = editor.querySelector('[data-testid="provider-save-key-deepseek"]')!
      expect(saveKeyBtn.hasAttribute('disabled')).toBe(true)
      expect(editor.querySelector('[data-testid="provider-discover-deepseek"]')?.hasAttribute('disabled')).toBe(true)

      // P1-01 (Round 4): Typing an uncommitted relay URL unlocks discovery, while key editing stays
      // locked until the relay URL is committed and the credential ref is isolated off DEEPSEEK_API_KEY.
      const baseUrlInput = editor.querySelector('[data-testid="provider-baseurl-deepseek"]')!
      act(() => {
        changeInputValue(baseUrlInput, 'https://relay.example.com/v1')
      })
      expect(editor.querySelector('[data-testid="provider-discover-deepseek"]')?.hasAttribute('disabled')).toBe(false)
      expect(saveKeyBtn.hasAttribute('disabled')).toBe(true)
    })
  })

  it('(#109 P2-02/P2-04/P2-05/P2-08) handles A->B->A protocol & in-flight Base URL typing, gates keyless toggle on cloud built-ins, invalidates discovery cache on endpoint change, handles skipped catalog refresh, and persists picker errors on card', async () => {
    await withMountedDom(async ({ container, doc, root, changeInputValue, changeSelectValue }) => {
      const baseAdapter = makeAdapter('default')
      let liveRev = 1
      let customRow = {
        provider: 'my-relay',
        displayName: 'My Relay',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'my-relay'] as readonly string[],
        active: true,
        configured: true,
        removable: true,
        declared: true,
        editable: true,
        api: 'openai-completions',
        baseURL: 'https://relay-a.example.com/v1',
        allowUnauthenticated: false,
        derivedKeyRef: 'MY_RELAY_API_KEY',
        keyConfigured: true,
        keyWritable: true,
        models: [] as readonly { readonly id: string }[],
        revision: liveRev,
      }
      const cloudBuiltinRow = {
        provider: 'openrouter',
        displayName: 'openrouter',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'openrouter'] as readonly string[],
        active: true,
        configured: true,
        removable: true,
        declared: false,
        editable: true,
        defaultBaseURL: 'https://openrouter.ai/api/v1',
        derivedKeyRef: 'OPENROUTER_API_KEY',
        keyConfigured: true,
        keyWritable: true,
        models: [],
        revision: liveRev,
      }
      const listeners = new Set<() => void>()
      let cachedSnap = {
        ...baseAdapter.models.state.getSnapshot(),
        providers: [customRow, cloudBuiltinRow],
      }
      const emit = () => {
        cachedSnap = {
          ...baseAdapter.models.state.getSnapshot(),
          providers: [customRow, cloudBuiltinRow],
        }
        for (const fn of [...listeners]) fn()
      }

      let releaseBWrite!: () => void
      const bWriteGate = new Promise<void>(resolve => {
        releaseBWrite = resolve
      })
      const savedApis: string[] = []
      const savedUrls: string[] = []
      let failNextModelSave = false

      const saveProviderConfig = vi.fn(
        async (
          id: string,
          patch: {
            readonly api?: string
            readonly baseURL?: string
            readonly models?: readonly { readonly id: string }[]
          },
        ) => {
          if (patch.models !== undefined && failNextModelSave) {
            failNextModelSave = false
            throw new Error('Write rejected by server')
          }
          if (patch.api !== undefined) {
            savedApis.push(patch.api)
            if (patch.api === 'openai-responses') {
              await bWriteGate
            }
            liveRev += 1
            customRow = { ...customRow, api: patch.api, revision: liveRev }
            emit()
            return
          }
          if (patch.baseURL !== undefined) {
            savedUrls.push(patch.baseURL)
            if (patch.baseURL === 'https://relay-b.example.com/v1') {
              await new Promise<void>(resolve => setTimeout(resolve, 15))
            }
            liveRev += 1
            customRow = { ...customRow, baseURL: patch.baseURL, revision: liveRev }
            emit()
            return
          }
          if (id === 'my-relay' && patch.models !== undefined) {
            liveRev += 1
            customRow = { ...customRow, models: [...patch.models], revision: liveRev }
            emit()
          }
        },
      )

      const discoverUrls: Array<string | undefined> = []
      const discoverModels = vi.fn(async (_id: string, opts?: { readonly baseURL?: string }) => {
        discoverUrls.push(opts?.baseURL)
        return [{ id: `model-from-${opts?.baseURL ?? 'default'}`, name: 'Discovered Model' }]
      })
      const refreshCatalog = vi.fn(async () => ({ ok: true, status: 'skipped' as const }))
      const onSaved = vi.fn()
      const onClearSaved = vi.fn()

      const adapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: {
            getSnapshot: () => cachedSnap,
            subscribe: fn => {
              listeners.add(fn)
              return () => listeners.delete(fn)
            },
          },
          saveProviderConfig,
          discoverModels,
          refreshCatalog,
        },
      }

      act(() => {
        root.render(createElement(ModelsSection, { adapter, t: tZh, onSaved, onClearSaved }))
      })

      // P2-05: refreshCatalog returning status:'skipped' reports catalogSkipped message (never catalogRefreshed)
      await act(async () => {
        container.querySelector('[data-testid="refresh-model-catalog-btn"]')!.click()
        await flushMicrotasks()
      })
      expect(onSaved).toHaveBeenCalledWith(tZh('settings.models.providers.catalogSkipped'))

      // P2-04: Official cloud built-in OpenRouter hides allowUnauthenticated toggle
      act(() => {
        container.querySelector('[data-testid="provider-expand-openrouter"]')!.click()
      })
      expect(container.querySelector('[data-testid="provider-allow-unauth-openrouter"]')).toBeNull()

      // Expand custom `my-relay`: protocol A -> B (in flight) -> A MUST commit A back!
      act(() => {
        container.querySelector('[data-testid="provider-expand-my-relay"]')!.click()
      })
      const editor = container.querySelector('[data-testid="provider-editor-my-relay"]')!
      const protoSelect = editor.querySelector('[data-testid="provider-protocol-my-relay"]')!
      await act(async () => {
        changeSelectValue(protoSelect, 'openai-responses')
        await flushMicrotasks()
        changeSelectValue(protoSelect, 'openai-completions')
        await flushMicrotasks()
      })
      await act(async () => {
        releaseBWrite()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      expect(savedApis).toEqual(['openai-responses', 'openai-completions'])
      expect(customRow.api).toBe('openai-completions')

      // P2-02: Base URL A -> B blur, then user types C while B is in flight -> B resolving must NOT wipe C!
      const urlInput = editor.querySelector('[data-testid="provider-baseurl-my-relay"]') as unknown as {
        value: string
        focus(): void
        blur(): void
      }
      act(() => {
        changeInputValue(urlInput as never, 'https://relay-b.example.com/v1')
      })
      act(() => {
        urlInput.focus()
        urlInput.blur()
      })
      act(() => {
        changeInputValue(urlInput as never, 'https://relay-c.example.com/v1')
      })
      await act(async () => {
        await new Promise<void>(resolve => setTimeout(resolve, 35))
        await flushMicrotasks()
      })
      expect(urlInput.value).toBe('https://relay-c.example.com/v1')
      expect(savedUrls).toEqual(['https://relay-b.example.com/v1'])

      // P2-05: Discover on relay-c uses fresh cache key for relay-c (never stale relay-b)
      await act(async () => {
        editor.querySelector('[data-testid="provider-discover-my-relay"]')!.click()
        await flushMicrotasks()
      })
      expect(discoverUrls.at(-1)).toBe('https://relay-c.example.com/v1')

      // P2-08: Trigger picker `+` failure then close modal -> error stays visible on provider card!
      const modal = doc.body.querySelector('[data-testid="model-catalog-picker-modal"]')!
      failNextModelSave = true
      await act(async () => {
        modal
          .querySelector('[data-testid="picker-toggle-model-from-https://relay-c.example.com/v1"]')!
          .click()
        await flushMicrotasks()
      })
      act(() => {
        modal.querySelector('[data-testid="model-picker-close"]')!.click()
      })
      expect(doc.body.querySelector('[data-testid="model-catalog-picker-modal"]')).toBeNull()
      const persistedCardErr = container.querySelector('[data-testid="provider-error-my-relay"]')
      expect(persistedCardErr?.textContent).toContain('Write rejected by server')
    })
  })

  it('(#105/#108 a11y) normalizes ~vendor prefix, handles two-step Escape in picker search, restores focus when trigger detaches, and syncs live Portal theme', async () => {
    // 1. `~anthropic/...` normalizes into `anthropic` group
    const grouped = groupPickerCandidates(
      [
        { id: '~anthropic/claude-opus-4-6', name: 'Claude Opus 4.6' },
        { id: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
      ],
      'Other',
      prefix => formatProviderDisplayName(prefix),
    )
    expect(grouped.grouped).toBe(true)
    expect(grouped.groups).toHaveLength(1)
    expect(grouped.groups[0]?.key).toBe('anthropic')
    expect(grouped.groups[0]?.label).toBe('Anthropic')
    expect(grouped.groups[0]?.items).toHaveLength(2)

    await withMountedDom(async ({ container, doc, root, changeInputValue }) => {
      const baseAdapter = makeAdapter('default')
      const discoverModels = vi.fn(async () => [
        { id: '~anthropic/claude-opus-4-6', name: 'Claude Opus 4.6' },
        { id: 'openai/gpt-4.1', name: 'GPT-4.1' },
      ])
      const customState = {
        ...baseAdapter.models.state.getSnapshot(),
        providers: [
          {
            provider: 'openrouter',
            displayName: 'openrouter',
            settingsNs: 'llm-pi-ai',
            settingsPath: ['providers', 'openrouter'] as readonly string[],
            active: true,
            configured: true,
            removable: true,
            declared: false,
            editable: true,
            defaultBaseURL: 'https://openrouter.ai/api/v1',
            derivedKeyRef: 'OPENROUTER_API_KEY',
            keyConfigured: true,
            keyWritable: true,
            models: [],
          },
        ],
      }
      const adapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: { getSnapshot: () => customState, subscribe: () => () => {} },
          discoverModels,
        },
      }

      doc.documentElement.setAttribute('data-apsis-theme', 'night')
      act(() => {
        root.render(createElement(ModelsSection, { adapter, t: tEn }))
      })
      act(() => {
        container.querySelector('[data-testid="provider-expand-openrouter"]')!.click()
      })
      await act(async () => {
        container.querySelector('[data-testid="provider-discover-openrouter"]')!.click()
        await flushMicrotasks()
      })

      const backdrop = doc.body.querySelector('[data-testid="model-catalog-picker-backdrop"]')!
      expect(backdrop.getAttribute('data-apsis-theme')).toBe('night')

      // Live theme switch propagates via MutationObserver if available in environment
      doc.documentElement.setAttribute('data-apsis-theme', 'daylight')
      await act(async () => {
        await flushMicrotasks()
      })
      if (typeof globalThis.MutationObserver === 'function') {
        expect(backdrop.getAttribute('data-apsis-theme')).toBe('daylight')
      }

      // First Escape inside non-empty search clears query WITHOUT closing modal; second Escape closes modal
      const searchInput = doc.body.querySelector('[data-testid="model-picker-search"]')!
      act(() => {
        changeInputValue(searchInput, 'opus')
      })
      expect(doc.body.querySelectorAll('[data-picker-model]')).toHaveLength(1)

      act(() => {
        searchInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        )
      })
      // Modal is STILL open and search query cleared!
      expect(doc.body.querySelector('[data-testid="model-catalog-picker-modal"]')).not.toBeNull()
      expect(doc.body.querySelectorAll('[data-picker-model]')).toHaveLength(2)

      // Second Escape closes the modal
      act(() => {
        searchInput.dispatchEvent(
          createFakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        )
      })
      expect(doc.body.querySelector('[data-testid="model-catalog-picker-modal"]')).toBeNull()

      // #115 focus boundary: when async Discover disabled its button and browser fell focus back to
      // document.body before modal opened, closing modal MUST restore focus to provider card button (NOT body)!
      act(() => {
        doc.body.focus()
      })
      await act(async () => {
        container.querySelector('[data-testid="provider-discover-openrouter"]')!.click()
        doc.body.focus()
        await flushMicrotasks()
      })
      expect(doc.body.querySelector('[data-testid="model-catalog-picker-modal"]')).not.toBeNull()
      act(() => {
        doc.body.querySelector('[data-testid="model-picker-close"]')!.click()
      })
      expect(doc.activeElement).not.toBe(doc.body)
      expect(
        doc.activeElement === container.querySelector('[data-testid="provider-select-models-openrouter"]') ||
          doc.activeElement === container.querySelector('[data-testid="provider-discover-openrouter"]'),
      ).toBe(true)
    })
  })

  it('(#119 P1-03/P2-01/P2-02/P2-05/P2-07/P2-08) locks dormant Clear Key, assigns isolated DeepSeek relay ref, checks two-sided origin, syncs general config rev/409, separates protocol default, guards same-length key & endpoint change, updates Memory copy, and disambiguates colliding DeepSeek API Key labels', async () => {
    // 1. P1-03: Two-sided origin check + isolated relay credential ref
    const officialOnCustomRelay = {
      provider: 'deepseek-official',
      displayName: 'DeepSeek',
      settingsNs: 'llm-deepseek',
      settingsPath: [] as readonly string[],
      active: true,
      configured: true,
      removable: false,
      declared: false,
      defaultBaseURL: 'https://api.deepseek.com',
      baseURL: 'https://official-proxy.example.com/v1',
      derivedKeyRef: 'DEEPSEEK_API_KEY',
      keyConfigured: true,
      keyWritable: true,
      models: [{ id: 'deepseek-chat' }],
    }
    const piOfficialOrigin = {
      provider: 'deepseek',
      displayName: 'deepseek',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'deepseek'] as readonly string[],
      active: true,
      configured: true,
      removable: true,
      declared: false,
      defaultBaseURL: 'https://api.deepseek.com',
      derivedKeyRef: 'DEEPSEEK_API_KEY',
      keyConfigured: true,
      keyWritable: true,
      models: [],
    }
    expect(isDuplicateOfficialDeepSeek(piOfficialOrigin, [officialOnCustomRelay, piOfficialOrigin])).toBe(false)

    const officialStandard = { ...officialOnCustomRelay, baseURL: undefined }
    const dormantWithFileKey = {
      ...piOfficialOrigin,
      active: false,
      configured: false,
      removable: false,
      keyConfigured: true,
      keySource: 'file',
    }
    expect(resolveEffectiveProviderKeyRef(dormantWithFileKey, [officialStandard, dormantWithFileKey], true)).toBe(
      'DEEPSEEK_RELAY_API_KEY',
    )
    expect(
      resolveEffectiveProviderKeyRef(
        { ...dormantWithFileKey, apiKeyEnv: 'TEAM_DEEPSEEK_API_KEY' },
        [officialStandard, dormantWithFileKey],
        true,
      ),
    ).toBe('TEAM_DEEPSEEK_API_KEY')

    // 2. P2-08: Colliding DeepSeek API Key routes (official + independent TEAM_KEY on official origin) get distinct labels
    const teamDeepSeekRow = {
      ...piOfficialOrigin,
      apiKeyEnv: 'TEAM_DEEPSEEK_API_KEY',
    }
    const collidingGroups = [
      { id: 'deepseek-official', name: 'DeepSeek' },
      { id: 'deepseek', name: 'deepseek' },
    ]
    const officialLabel = formatCatalogGroupLabel(
      collidingGroups[0]!,
      [officialStandard, teamDeepSeekRow],
      tZh,
      collidingGroups,
    )
    const teamLabel = formatCatalogGroupLabel(
      collidingGroups[1]!,
      [officialStandard, teamDeepSeekRow],
      tZh,
      collidingGroups,
    )
    expect(officialLabel).not.toBe(teamLabel)
    expect(officialLabel).toContain(tZh('settings.models.route.officialSuffix'))
    expect(teamLabel).toContain('TEAM_DEEPSEEK_API_KEY')

    await withMountedDom(async ({ container, doc, root, changeInputValue, changeSelectValue }) => {
      const baseAdapter = makeAdapter('default')
      let liveRev = 5
      let anthropicRow = {
        provider: 'anthropic',
        displayName: 'anthropic',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'anthropic'] as readonly string[],
        active: true,
        configured: true,
        removable: true,
        declared: false,
        editable: true,
        defaultBaseURL: 'https://api.anthropic.com',
        baseURL: 'https://ant-relay-a.example.com',
        api: undefined as string | undefined,
        derivedKeyRef: 'ANTHROPIC_API_KEY',
        keyConfigured: true,
        keyWritable: true,
        models: [] as readonly { readonly id: string }[],
        revision: liveRev,
      }
      const listeners = new Set<() => void>()
      let cachedSnap = {
        ...baseAdapter.models.state.getSnapshot(),
        providers: [officialStandard, dormantWithFileKey, anthropicRow],
      }
      const emit = () => {
        cachedSnap = {
          ...baseAdapter.models.state.getSnapshot(),
          providers: [officialStandard, dormantWithFileKey, anthropicRow],
        }
        for (const fn of [...listeners]) fn()
      }

      const unsetApiKey = vi.fn(async () => {})
      const setApiKey = vi.fn(async () => {})
      const discoverCalls: Array<{ baseURL?: string; api?: string; apiKey?: string }> = []
      const discoverModels = vi.fn(async (_ns: string, req: { baseURL?: string; api?: string; apiKey?: string }) => {
        discoverCalls.push(req)
        return [{ id: 'claude-relay-1', name: 'Claude Relay 1' }]
      })
      const saveHistory: Array<{ id: string; patch: Record<string, unknown> }> = []
      let forceOneBaseUrlConflict = false
      let externalConflictOnBaseUrl = false
      const load = vi.fn(async () => {
        emit()
      })
      const saveProviderConfig = vi.fn(async (id: string, patch: Record<string, unknown>) => {
        saveHistory.push({ id, patch })
        if (forceOneBaseUrlConflict) {
          forceOneBaseUrlConflict = false
          liveRev += 1
          anthropicRow = {
            ...anthropicRow,
            ...(externalConflictOnBaseUrl ? { baseURL: 'https://external-winner.example.com' } : {}),
            revision: liveRev,
          }
          throw new Error('409 revision conflict')
        }
        liveRev += 1
        if (id === 'anthropic') {
          anthropicRow = {
            ...anthropicRow,
            ...(patch.baseURL !== undefined ? { baseURL: String(patch.baseURL) } : {}),
            ...(patch.api !== undefined ? { api: String(patch.api) || undefined } : {}),
            ...(Array.isArray(patch.models) ? { models: patch.models as { id: string }[] } : {}),
            revision: liveRev,
          }
        }
        emit()
      })

      const adapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: {
            getSnapshot: () => cachedSnap,
            subscribe: fn => {
              listeners.add(fn)
              return () => listeners.delete(fn)
            },
          },
          load,
          unsetApiKey,
          setApiKey,
          discoverModels,
          saveProviderConfig,
        },
      }

      act(() => {
        root.render(createElement(ModelsSection, { adapter, t: tZh }))
      })

      // 3. P1-03 UI: Dormant PI `deepseek` locks Clear Key button AND never clears official DEEPSEEK_API_KEY
      act(() => {
        container.querySelector('[data-testid="settings-providers-builtin-disclosure"]')!.click()
      })
      act(() => {
        container.querySelector('[data-testid="provider-expand-deepseek"]')!.click()
      })
      const dsEditor = container.querySelector('[data-testid="provider-editor-deepseek"]')!
      const clearKeyBtn = dsEditor.querySelector('[data-testid="provider-clear-key-deepseek"]')!
      expect(clearKeyBtn).not.toBeNull()
      expect(clearKeyBtn.hasAttribute('disabled')).toBe(true)
      await act(async () => {
        clearKeyBtn.click()
        await flushMicrotasks()
      })
      expect(unsetApiKey).not.toHaveBeenCalled()

      // P1-01 (Round 4): Key save stays locked on draft URL until relay URL is committed & isolated
      // onto `DEEPSEEK_RELAY_API_KEY`; once committed, saving key writes `DEEPSEEK_RELAY_API_KEY`!
      const dsRelayUrl = dsEditor.querySelector('[data-testid="provider-baseurl-deepseek"]')!
      act(() => {
        changeInputValue(dsRelayUrl, 'https://relay.example.com/v1')
      })
      expect(
        dsEditor.querySelector('[data-testid="provider-save-key-deepseek"]')?.hasAttribute('disabled'),
      ).toBe(true)
      // Commit relay URL -> backend isolates derivedKeyRef to DEEPSEEK_RELAY_API_KEY
      cachedSnap = {
        ...cachedSnap,
        providers: [
          officialStandard,
          {
            ...dormantWithFileKey,
            configured: true,
            baseURL: 'https://relay.example.com/v1',
            derivedKeyRef: 'DEEPSEEK_RELAY_API_KEY',
            keyConfigured: false,
          },
          anthropicRow,
        ],
      }
      act(() => {
        for (const fn of [...listeners]) fn()
      })
      act(() => {
        changeInputValue(dsEditor.querySelector('[data-testid="provider-key-input-deepseek"]')!, 'sk-relay-secret')
      })
      await act(async () => {
        dsEditor.querySelector('[data-testid="provider-save-key-deepseek"]')!.click()
        await flushMicrotasks()
      })
      expect(setApiKey).toHaveBeenCalledWith('DEEPSEEK_RELAY_API_KEY', 'sk-relay-secret', 'deepseek')

      // 4. P2-02 UI: Built-in `anthropic` with unset `api` renders "" ("Default / provider protocol")
      //    and omits `api` during discovery; choosing `openai-completions` saves immediately!
      act(() => {
        container.querySelector('[data-testid="provider-expand-anthropic"]')!.click()
      })
      const antEditor = container.querySelector('[data-testid="provider-editor-anthropic"]')!
      const antProto = antEditor.querySelector('[data-testid="provider-protocol-anthropic"]') as unknown as {
        value: string
      }
      expect(antProto.value).toBe('')

      // 5. P2-05 (a): Two different draft keys of the EXACT SAME LENGTH produce distinct cache keys and re-discover!
      const antKeyInput = antEditor.querySelector('[data-testid="provider-key-input-anthropic"]')!
      act(() => {
        changeInputValue(antKeyInput, 'sk-aaaa1111')
      })
      await act(async () => {
        antEditor.querySelector('[data-testid="provider-discover-anthropic"]')!.click()
        await flushMicrotasks()
      })
      expect(discoverCalls).toHaveLength(1)
      expect(discoverCalls[0]?.api).toBeUndefined()
      act(() => {
        doc.body.querySelector('[data-testid="model-picker-close"]')!.click()
      })

      act(() => {
        changeInputValue(antKeyInput, 'sk-bbbb2222')
      })
      await act(async () => {
        antEditor.querySelector('[data-testid="provider-select-models-anthropic"]')!.click()
        await flushMicrotasks()
      })
      expect(discoverCalls).toHaveLength(2)
      expect(discoverCalls[1]?.apiKey).toBe('sk-bbbb2222')

      // 6. P2-05 (b): While picker is open, external window changes baseURL from A -> B;
      //    clicking `+` MUST abort with endpointChangedError instead of writing A's model into B!
      act(() => {
        liveRev += 1
        anthropicRow = {
          ...anthropicRow,
          baseURL: 'https://ant-relay-b.example.com',
          revision: liveRev,
        }
        emit()
      })
      const savesBeforeStalePick = saveHistory.length
      await act(async () => {
        doc.body.querySelector('[data-testid="picker-toggle-claude-relay-1"]')!.click()
        await flushMicrotasks()
      })
      expect(saveHistory.length).toBe(savesBeforeStalePick)
      expect(doc.body.querySelector('[data-testid="model-catalog-picker-modal"]')?.textContent).toContain(
        tZh('settings.models.picker.endpointChangedError'),
      )
      act(() => {
        doc.body.querySelector('[data-testid="model-picker-close"]')!.click()
      })

      // 7. P2-01: Idle editor syncs namespace baseline automatically when Store advances (rev 6 -> 7),
      //    and cross-field 409 conflict on Base URL auto-retries cleanly!
      liveRev = 9
      anthropicRow = { ...anthropicRow, revision: liveRev }
      act(() => {
        emit()
      })
      forceOneBaseUrlConflict = true
      externalConflictOnBaseUrl = false
      const antUrl = antEditor.querySelector('[data-testid="provider-baseurl-anthropic"]')!
      act(() => {
        changeInputValue(antUrl, 'https://ant-relay-c.example.com')
      })
      await act(async () => {
        antUrl.focus()
        antUrl.blur()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      // First attempt used fresh synced baseline 9 -> hit 409 (rev bumped to 10) -> auto-retried at rev 10 -> succeeded!
      expect(saveHistory.at(-2)?.patch).toMatchObject({
        baseURL: 'https://ant-relay-c.example.com',
        expectedRevision: 9,
      })
      expect(saveHistory.at(-1)?.patch).toMatchObject({
        baseURL: 'https://ant-relay-c.example.com',
        expectedRevision: 10,
      })
      expect(anthropicRow.baseURL).toBe('https://ant-relay-c.example.com')

      // Choosing explicit `openai-completions` from "" ("Default") saves immediately
      await act(async () => {
        changeSelectValue(antProto as never, 'openai-completions')
        await flushMicrotasks()
      })
      expect(saveHistory.at(-1)?.patch).toMatchObject({ api: 'openai-completions' })
    })

    // 8. P2-07: MemoryDefaultsSection honestly describes Unified Auxiliary Model + renders legacySplit notice
    await withMountedDom(async ({ container, root }) => {
      const baseAdapter = makeAdapter('default')
      const splitModelsState = {
        ...baseAdapter.models.state.getSnapshot(),
        auxiliarySlots: {
          ...baseAdapter.models.state.getSnapshot().auxiliarySlots,
          legacySplit: {
            organizer: { provider: 'google', model: 'gemini-2.5-flash' },
            judge: { provider: 'openai', model: 'gpt-4.1-mini' },
          },
        },
      }
      const adapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: { getSnapshot: () => splitModelsState, subscribe: () => () => {} },
        },
      }
      act(() => {
        root.render(createElement(MemoryDefaultsSection, { adapter, t: tZh }))
      })
      // UX-7.7a unified auxiliary model solely under Settings -> Models; MemoryDefaultsSection no longer duplicates it
      expect(container.querySelector('[data-testid="settings-memory-organizer-model"]')).toBeNull()
      expect(container.querySelector('[data-testid="settings-memory-organizer-legacy-split"]')).toBeNull()
    })
  })

  it('(#128 P1-01/P2-03/P2-04/P2-05/P2-06/P2-07/P2-08) blocks official-origin URL activation & shared DeepSeek key clearing on duplicate rows, preserves native OAuth in global selects, surfaces protocolRequiredHint, waits pending writes on Discover, keeps rediscover & draft versions isolated, holds dirty-draft baseline, and resets baseline on host restart', async () => {
    await withMountedDom(async ({ container, doc, root, changeInputValue }) => {
      const baseAdapter = makeAdapter('default')
      let liveRev = 5
      let connGen = 0
      const officialDs = {
        provider: 'deepseek-official',
        displayName: 'DeepSeek',
        settingsNs: 'llm-deepseek',
        settingsPath: [] as readonly string[],
        active: true,
        configured: true,
        removable: false,
        declared: false,
        defaultBaseURL: 'https://api.deepseek.com',
        derivedKeyRef: 'DEEPSEEK_API_KEY',
        keyConfigured: true,
        keySource: 'file',
        keyWritable: true,
        models: [{ id: 'deepseek-chat' }],
      }
      const dormantDs = {
        provider: 'deepseek',
        displayName: 'deepseek',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'deepseek'] as readonly string[],
        active: false,
        configured: false,
        removable: false,
        declared: false,
        editable: true,
        defaultBaseURL: 'https://api.deepseek.com',
        derivedKeyRef: 'DEEPSEEK_API_KEY',
        keyConfigured: true,
        keySource: 'file',
        keyWritable: true,
        models: [],
        revision: liveRev,
      }
      const copilotOAuth = {
        provider: 'github-copilot',
        displayName: 'github-copilot',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'github-copilot'] as readonly string[],
        active: true,
        configured: true,
        removable: true,
        declared: false,
        editable: true,
        nativeAuthEnv: ['GITHUB_TOKEN'] as readonly string[],
        derivedKeyRef: 'GITHUB_TOKEN',
        keyConfigured: false,
        keyWritable: true,
        models: [{ id: 'gpt-4o-copilot' }],
        revision: liveRev,
      }
      let openrouterRow = {
        provider: 'openrouter',
        displayName: 'openrouter',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'openrouter'] as readonly string[],
        active: true,
        configured: true,
        removable: true,
        declared: false,
        editable: true,
        defaultBaseURL: 'https://openrouter.ai/api/v1',
        baseURL: 'https://relay-a.example.com/v1' as string | undefined,
        api: undefined as string | undefined,
        derivedKeyRef: 'OPENROUTER_API_KEY',
        keyConfigured: true,
        keyWritable: true,
        models: [] as readonly { readonly id: string }[],
        revision: liveRev,
      }
      let currentDsRow = dormantDs
      const listeners = new Set<() => void>()
      let cachedSnap = {
        ...baseAdapter.models.state.getSnapshot(),
        connectionGeneration: connGen,
        catalogGroups: [
          {
            id: 'github-copilot',
            name: 'GitHub Copilot',
            models: [{ id: 'gpt-4o-copilot', name: 'GPT-4o Copilot' }],
          },
        ],
        providers: [officialDs, currentDsRow, copilotOAuth, openrouterRow],
      }
      const emit = () => {
        cachedSnap = {
          ...baseAdapter.models.state.getSnapshot(),
          connectionGeneration: connGen,
          catalogGroups: [
            {
              id: 'github-copilot',
              name: 'GitHub Copilot',
              models: [{ id: 'gpt-4o-copilot', name: 'GPT-4o Copilot' }],
            },
          ],
          providers: [officialDs, currentDsRow, copilotOAuth, openrouterRow],
        }
        for (const fn of [...listeners]) fn()
      }

      const unsetApiKey = vi.fn(async () => {})
      const discoverTrace: Array<{ baseURL?: string; apiKey?: string }> = []
      const discoverModels = vi.fn(async (_ns: string, req: { baseURL?: string; apiKey?: string }) => {
        discoverTrace.push({ baseURL: req.baseURL, apiKey: req.apiKey })
        return [{ id: 'relay-only-chat', name: 'Relay Only Chat' }]
      })
      const saveTrace: Array<{ id: string; patch: Record<string, unknown> }> = []
      let holdBaseUrlSave: (() => void) | null = null
      let rejectNextModelNeedsApi = false
      let rejectNextBaseUrl409 = false
      const saveProviderConfig = vi.fn(async (id: string, patch: Record<string, unknown>) => {
        saveTrace.push({ id, patch })
        if (rejectNextModelNeedsApi && Array.isArray(patch.models)) {
          rejectNextModelNeedsApi = false
          throw new Error('llm-pi-ai: provider "openrouter" model "relay-only-chat" needs an api')
        }
        if (rejectNextBaseUrl409 && patch.baseURL !== undefined) {
          rejectNextBaseUrl409 = false
          throw new Error('409 revision conflict')
        }
        if (patch.baseURL !== undefined && holdBaseUrlSave) {
          await new Promise<void>(resolve => {
            holdBaseUrlSave = resolve
          })
        }
        liveRev += 1
        if (id === 'openrouter') {
          openrouterRow = {
            ...openrouterRow,
            ...(patch.baseURL !== undefined ? { baseURL: String(patch.baseURL) || undefined } : {}),
            revision: liveRev,
          }
        }
        emit()
      })

      const adapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: {
            getSnapshot: () => cachedSnap,
            subscribe: fn => {
              listeners.add(fn)
              return () => listeners.delete(fn)
            },
          },
          load: vi.fn(async () => {
            emit()
          }),
          unsetApiKey,
          discoverModels,
          saveProviderConfig,
        },
      }

      act(() => {
        root.render(createElement(ModelsSection, { adapter, t: tZh }))
      })

      // 1. P2-03: Native OAuth `github-copilot` (keyConfigured=false, no apiKeyEnv) MUST appear in Default Model select!
      const defaultSelect = container.querySelector('[data-testid="settings-default-model-select"]')!
      expect(defaultSelect.textContent).toContain('GPT-4o Copilot')

      // 2. P1-01 (a): Typing official-origin `https://api.deepseek.com/v1` into dormant PI deepseek MUST NOT save/activate!
      act(() => {
        container.querySelector('[data-testid="settings-providers-builtin-disclosure"]')!.click()
      })
      act(() => {
        container.querySelector('[data-testid="provider-expand-deepseek"]')!.click()
      })
      const dsEditor = container.querySelector('[data-testid="provider-editor-deepseek"]')!
      const dsUrlInput = dsEditor.querySelector('[data-testid="provider-baseurl-deepseek"]')!
      act(() => {
        changeInputValue(dsUrlInput, 'https://api.deepseek.com/v1')
      })
      await act(async () => {
        dsUrlInput.focus()
        dsUrlInput.blur()
        await flushMicrotasks()
      })
      expect(saveTrace).toHaveLength(0)
      expect(dsEditor.textContent).toContain(tZh('settings.models.providers.dormantOfficialUrlBlocked'))

      // 3. P1-01 (b): Even if PI deepseek IS already configured/active as a duplicate sharing DEEPSEEK_API_KEY,
      //    Clear Key & Save Key MUST STILL stay locked!
      currentDsRow = { ...dormantDs, active: true, configured: true, removable: true }
      expect(isSharingOfficialDeepSeekCredential(currentDsRow, [officialDs, currentDsRow])).toBe(true)
      act(() => {
        emit()
      })
      const dupClearBtn = container.querySelector('[data-testid="provider-clear-key-deepseek"]')!
      expect(dupClearBtn.hasAttribute('disabled')).toBe(true)
      await act(async () => {
        dupClearBtn.click()
        await flushMicrotasks()
      })
      expect(unsetApiKey).not.toHaveBeenCalled()

      // 4. P2-05 & P2-06: Draft A -> Discover -> Re-discover (after external clear of baseURL) ->
      //    Close -> Draft B -> Select Models MUST discover Draft B (zero version collision) AND
      //    Re-discover MUST NOT reuse cleared baseURL!
      act(() => {
        container.querySelector('[data-testid="provider-expand-openrouter"]')!.click()
      })
      const orEditor = container.querySelector('[data-testid="provider-editor-openrouter"]')!
      const orKeyInput = orEditor.querySelector('[data-testid="provider-key-input-openrouter"]')!
      act(() => {
        changeInputValue(orKeyInput, 'sk-draft-AAA')
      })
      await act(async () => {
        orEditor.querySelector('[data-testid="provider-discover-openrouter"]')!.click()
        await flushMicrotasks()
      })
      expect(discoverTrace.at(-1)).toEqual({
        baseURL: 'https://relay-a.example.com/v1',
        apiKey: 'sk-draft-AAA',
      })

      // P1-02 (Round 4): External window clears baseURL (switching origin from relay-a -> openrouter.ai)
      // while `sk-draft-AAA` was bound to relay-a -> clicking Re-discover MUST abort without sending
      // `sk-draft-AAA` to openrouter.ai, clear stale `apiKey`, and surface keyOriginMismatchError!
      openrouterRow = { ...openrouterRow, baseURL: undefined, revision: ++liveRev }
      act(() => {
        emit()
      })
      const discoversBeforeOriginMismatch = discoverTrace.length
      await act(async () => {
        doc.body.querySelector('[data-testid="model-picker-rediscover"]')!.click()
        await flushMicrotasks()
      })
      expect(discoverTrace.length).toBe(discoversBeforeOriginMismatch)
      expect(doc.body.querySelector('[data-testid="model-catalog-picker-modal"]')?.textContent).toContain(
        tZh('settings.models.picker.keyOriginMismatchError'),
      )

      // Subsequent Re-discover (after stale apiKey dropped) probes openrouter.ai cleanly with baseURL: undefined and no stale apiKey!
      await act(async () => {
        doc.body.querySelector('[data-testid="model-picker-rediscover"]')!.click()
        await flushMicrotasks()
      })
      expect(discoverTrace.at(-1)).toEqual({ baseURL: undefined, apiKey: undefined })

      // P2-04: Clicking a model whose save throws "needs an api" displays actionable `protocolRequiredHint`!
      rejectNextModelNeedsApi = true
      await act(async () => {
        doc.body.querySelector('[data-testid="picker-toggle-relay-only-chat"]')!.click()
        await flushMicrotasks()
      })
      expect(doc.body.querySelector('[data-testid="model-catalog-picker-modal"]')?.textContent).toContain(
        tZh('settings.models.picker.protocolRequiredHint'),
      )

      act(() => {
        doc.body.querySelector('[data-testid="model-picker-close"]')!.click()
      })
      // P2-06: Enter Draft B (same length) and click Select Models -> MUST re-discover Draft B!
      act(() => {
        changeInputValue(orKeyInput, 'sk-draft-BBB')
      })
      await act(async () => {
        orEditor.querySelector('[data-testid="provider-select-models-openrouter"]')!.click()
        await flushMicrotasks()
      })
      expect(discoverTrace.at(-1)?.apiKey).toBe('sk-draft-BBB')
      act(() => {
        doc.body.querySelector('[data-testid="model-picker-close"]')!.click()
      })

      // 5. P2-07: Dirty Base URL draft preserves pre-edit baseline even when external Store update arrives first!
      const orUrlInput = orEditor.querySelector('[data-testid="provider-baseurl-openrouter"]')!
      const baselineBeforeDirty = liveRev
      act(() => {
        changeInputValue(orUrlInput, 'https://local-draft.example.com/v1')
      })
      // External window updates openrouter baseURL to another value & bumps revision BEFORE user blurs
      openrouterRow = {
        ...openrouterRow,
        baseURL: 'https://external-window.example.com/v1',
        revision: liveRev + 1,
      }
      liveRev += 1
      act(() => {
        emit()
      })
      rejectNextBaseUrl409 = true
      await act(async () => {
        orUrlInput.focus()
        orUrlInput.blur()
        await flushMicrotasks()
      })
      // Must have sent pre-edit baseline `baselineBeforeDirty` (NOT bumped external `liveRev`) and NOT retried over same-field edit!
      expect(saveTrace.at(-1)?.patch).toMatchObject({
        baseURL: 'https://local-draft.example.com/v1',
        expectedRevision: baselineBeforeDirty,
      })

      // 6. P2-08: Host restart bumps connectionGeneration and resets all namespace revisions to 0 -> next edit sends expectedRevision: 0!
      connGen += 1
      liveRev = 0
      currentDsRow = { ...currentDsRow, revision: 0 }
      copilotOAuth.revision = 0
      openrouterRow = { ...openrouterRow, revision: 0 }
      act(() => {
        emit()
      })
      act(() => {
        changeInputValue(orUrlInput, 'https://after-restart.example.com/v1')
      })
      await act(async () => {
        orUrlInput.focus()
        orUrlInput.blur()
        await flushMicrotasks()
      })
      expect(saveTrace.at(-1)?.patch).toMatchObject({
        baseURL: 'https://after-restart.example.com/v1',
        expectedRevision: 0,
      })
    })
  })

  it('(#135 P1-01/P1-02/P2-05) locks explicit shared DEEPSEEK_API_KEY even during draft relay input, blocks cross-origin draft key on failed URL save, and waits pending save on cache-hit Select models', async () => {
    await withMountedDom(async ({ container, doc, root, changeInputValue }) => {
      const baseAdapter = makeAdapter('default')
      let liveRev = 2
      const officialDs = {
        provider: 'deepseek-official',
        displayName: 'DeepSeek',
        settingsNs: 'llm-deepseek',
        settingsPath: [] as readonly string[],
        active: true,
        configured: true,
        removable: false,
        declared: false,
        defaultBaseURL: 'https://api.deepseek.com',
        derivedKeyRef: 'DEEPSEEK_API_KEY',
        keyConfigured: true,
        keySource: 'file',
        keyWritable: true,
        models: [{ id: 'deepseek-chat' }],
      }
      const explicitSharedDs = {
        provider: 'deepseek',
        displayName: 'deepseek',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'deepseek'] as readonly string[],
        active: true,
        configured: true,
        removable: true,
        declared: false,
        editable: true,
        defaultBaseURL: 'https://api.deepseek.com',
        apiKeyEnv: 'DEEPSEEK_API_KEY',
        derivedKeyRef: 'DEEPSEEK_API_KEY',
        keyConfigured: true,
        keySource: 'file',
        keyWritable: true,
        models: [],
        revision: liveRev,
      }
      let openrouterRow = {
        provider: 'openrouter',
        displayName: 'openrouter',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'openrouter'] as readonly string[],
        active: true,
        configured: true,
        removable: true,
        declared: false,
        editable: true,
        defaultBaseURL: 'https://openrouter.ai/api/v1',
        baseURL: 'https://relay-b.example.com/v1',
        derivedKeyRef: 'OPENROUTER_API_KEY',
        keyConfigured: true,
        keyWritable: true,
        models: [] as readonly { readonly id: string }[],
        revision: liveRev,
      }

      const listeners = new Set<() => void>()
      let cachedSnap = {
        ...baseAdapter.models.state.getSnapshot(),
        providers: [officialDs, explicitSharedDs, openrouterRow],
      }
      const emit = () => {
        cachedSnap = {
          ...baseAdapter.models.state.getSnapshot(),
          providers: [officialDs, explicitSharedDs, openrouterRow],
        }
        for (const fn of [...listeners]) fn()
      }

      const setApiKey = vi.fn(async () => {})
      const unsetApiKey = vi.fn(async () => {})
      const discoverLog: Array<{ baseURL?: string; apiKey?: string }> = []
      const discoverModels = vi.fn(async (_ns: string, req: { baseURL?: string; apiKey?: string }) => {
        discoverLog.push({ baseURL: req.baseURL, apiKey: req.apiKey })
        if (req.baseURL === 'https://relay-b.example.com/v1') {
          return [{ id: 'only-on-b', name: 'Only On B' }]
        }
        return [{ id: 'only-on-a', name: 'Only On A' }]
      })

      let pendingBaseUrlGate: Promise<void> | null = null
      let releasePendingBaseUrl: (() => void) | null = null
      let failPendingBaseUrl = false
      const armBaseUrlGate = (shouldFail: boolean) => {
        failPendingBaseUrl = shouldFail
        pendingBaseUrlGate = new Promise<void>(resolve => {
          releasePendingBaseUrl = resolve
        })
      }
      const savedModelsLog: Array<readonly string[]> = []
      const saveProviderConfig = vi.fn(async (id: string, patch: Record<string, unknown>) => {
        if (patch.baseURL !== undefined && pendingBaseUrlGate !== null) {
          const gate = pendingBaseUrlGate
          pendingBaseUrlGate = null
          await gate
          if (failPendingBaseUrl) {
            failPendingBaseUrl = false
            throw new Error('Synthetic baseURL save failure')
          }
        }
        liveRev += 1
        if (id === 'openrouter') {
          if (patch.baseURL !== undefined) {
            openrouterRow = { ...openrouterRow, baseURL: String(patch.baseURL), revision: liveRev }
          }
          if (Array.isArray(patch.models)) {
            const ms = patch.models as { id: string }[]
            savedModelsLog.push(ms.map(m => m.id))
            openrouterRow = { ...openrouterRow, models: ms, revision: liveRev }
          }
        }
        emit()
      })

      const adapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: {
            getSnapshot: () => cachedSnap,
            subscribe: fn => {
              listeners.add(fn)
              return () => listeners.delete(fn)
            },
          },
          setApiKey,
          unsetApiKey,
          discoverModels,
          saveProviderConfig,
        },
      }

      act(() => {
        root.render(createElement(ModelsSection, { adapter, t: tZh }))
      })

      // 1. P1-01: Explicit `apiKeyEnv: 'DEEPSEEK_API_KEY'` stays LOCKED even when user types a
      //    third-party relay URL draft before saving/isolating!
      act(() => {
        container.querySelector('[data-testid="provider-expand-deepseek"]')!.click()
      })
      const dsEditor = container.querySelector('[data-testid="provider-editor-deepseek"]')!
      act(() => {
        changeInputValue(dsEditor.querySelector('[data-testid="provider-baseurl-deepseek"]')!, 'https://third-party.example.com/v1')
      })
      const dsClearBtn = dsEditor.querySelector('[data-testid="provider-clear-key-deepseek"]')!
      expect(dsClearBtn.hasAttribute('disabled')).toBe(true)
      await act(async () => {
        dsClearBtn.click()
        await flushMicrotasks()
      })
      expect(unsetApiKey).not.toHaveBeenCalled()

      // 2. P2-05 (cache-hit Select models waits for pending save):
      //    Cache B -> move to A -> edit back to B (held!) -> click Select models -> B fails back to A!
      //    Must NOT open stale B cache or allow writing `only-on-b` into A!
      act(() => {
        container.querySelector('[data-testid="provider-expand-openrouter"]')!.click()
      })
      const orEditor = container.querySelector('[data-testid="provider-editor-openrouter"]')!
      await act(async () => {
        orEditor.querySelector('[data-testid="provider-discover-openrouter"]')!.click()
        await flushMicrotasks()
      })
      expect(doc.body.querySelector('[data-picker-model="only-on-b"]')).not.toBeNull()
      act(() => {
        doc.body.querySelector('[data-testid="model-picker-close"]')!.click()
      })

      // Switch to A cleanly
      const orUrl = orEditor.querySelector('[data-testid="provider-baseurl-openrouter"]')!
      act(() => {
        changeInputValue(orUrl, 'https://relay-a.example.com/v1')
      })
      await act(async () => {
        orUrl.focus()
        orUrl.blur()
        await flushMicrotasks()
      })
      expect(openrouterRow.baseURL).toBe('https://relay-a.example.com/v1')

      // Now edit back to B with save HELD in flight & configured to FAIL (revert to A),
      // and click "Select models" (cache-hit path)!
      armBaseUrlGate(true)
      act(() => {
        changeInputValue(orUrl, 'https://relay-b.example.com/v1')
      })
      act(() => {
        orUrl.focus()
        orUrl.blur()
      })
      act(() => {
        orEditor.querySelector('[data-testid="provider-select-models-openrouter"]')!.click()
      })
      // P2-05 (Round 5): While the pending URL save is STILL in flight (loading=true), cached
      // candidates from B MUST be hidden so the user cannot click `only-on-b` prematurely!
      expect(doc.body.querySelector('[data-picker-model="only-on-b"]')).toBeNull()
      // Release failing B save -> reverts to A -> Select models MUST discover A (NOT show `only-on-b`!)
      await act(async () => {
        releasePendingBaseUrl?.()
        releasePendingBaseUrl = null
        await flushMicrotasks()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      expect(doc.body.querySelector('[data-picker-model="only-on-b"]')).toBeNull()
      expect(doc.body.querySelector('[data-picker-model="only-on-a"]')).not.toBeNull()
      act(() => {
        doc.body.querySelector('[data-testid="model-picker-close"]')!.click()
      })

      // 3. P1-02: Edit A -> B (held & fails back to A), enter draft key for B, click Discover ->
      //    MUST abort with `keyOriginMismatchError`, NEVER transmit B's key to A, AND clear the
      //    mismatched editor draft so Save Key is disabled after closing the modal!
      const orKey = orEditor.querySelector('[data-testid="provider-key-input-openrouter"]') as HTMLInputElement
      const orSaveKeyBtn = orEditor.querySelector('[data-testid="provider-save-key-openrouter"]')!
      armBaseUrlGate(true)
      act(() => {
        changeInputValue(orUrl, 'https://relay-b.example.com/v1')
      })
      act(() => {
        changeInputValue(orKey, 'sk-secret-for-B-only')
      })
      act(() => {
        orUrl.focus()
        orUrl.blur()
      })
      const discoversBeforeLeakCheck = discoverLog.length
      act(() => {
        orEditor.querySelector('[data-testid="provider-discover-openrouter"]')!.click()
      })
      await act(async () => {
        releasePendingBaseUrl?.()
        releasePendingBaseUrl = null
        await flushMicrotasks()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      expect(discoverLog.length).toBe(discoversBeforeLeakCheck)
      expect(discoverLog.some(c => c.apiKey === 'sk-secret-for-B-only')).toBe(false)
      expect(doc.body.querySelector('[data-testid="model-catalog-picker-modal"]')?.textContent).toContain(
        tZh('settings.models.picker.keyOriginMismatchError'),
      )
      act(() => {
        doc.body.querySelector('[data-testid="model-picker-close"]')!.click()
      })
      expect(orKey.value).toBe('')
      expect(orSaveKeyBtn.hasAttribute('disabled')).toBe(true)

      // 4. P1-02 ① (Round 5): Clearing relay A Base URL to empty ("") binds the typed official key
      //    to `row.defaultBaseURL` (NOT stale `row.baseURL` A). If clearing fails, Discover MUST
      //    abort with 0 outbound calls and clear the editor draft!
      armBaseUrlGate(true)
      act(() => {
        changeInputValue(orUrl, '')
      })
      act(() => {
        orUrl.focus()
        orUrl.blur()
      })
      act(() => {
        changeInputValue(orKey, 'sk-official-openrouter-only')
      })
      const discoversBeforeClearUrlCheck = discoverLog.length
      act(() => {
        orEditor.querySelector('[data-testid="provider-discover-openrouter"]')!.click()
      })
      await act(async () => {
        releasePendingBaseUrl?.()
        releasePendingBaseUrl = null
        await flushMicrotasks()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      expect(discoverLog.length).toBe(discoversBeforeClearUrlCheck)
      expect(discoverLog.some(c => c.apiKey === 'sk-official-openrouter-only')).toBe(false)
      expect(doc.body.querySelector('[data-testid="model-catalog-picker-modal"]')?.textContent).toContain(
        tZh('settings.models.picker.keyOriginMismatchError'),
      )
      act(() => {
        doc.body.querySelector('[data-testid="model-picker-close"]')!.click()
      })
      expect(orKey.value).toBe('')
      expect(orSaveKeyBtn.hasAttribute('disabled')).toBe(true)

      // 5. P1-02 ② (Round 5): Edit A -> B (held & fails back to A), enter B's key and click Save Key ->
      //    queued `enqueueSetApiKey` MUST re-verify committed origin, reject with 0 `setApiKey` calls,
      //    and clear the editor draft; typing a fresh key for A afterward succeeds cleanly!
      armBaseUrlGate(true)
      act(() => {
        changeInputValue(orUrl, 'https://relay-b.example.com/v1')
      })
      act(() => {
        orUrl.focus()
        orUrl.blur()
      })
      act(() => {
        changeInputValue(orKey, 'sk-queued-save-B-only')
      })
      act(() => {
        orSaveKeyBtn.click()
      })
      await act(async () => {
        releasePendingBaseUrl?.()
        releasePendingBaseUrl = null
        await flushMicrotasks()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      expect(setApiKey).not.toHaveBeenCalled()
      expect(orEditor.textContent).toContain(tZh('settings.models.picker.keyOriginMismatchError'))
      expect(orKey.value).toBe('')
      expect(orSaveKeyBtn.hasAttribute('disabled')).toBe(true)

      // Now re-type a key bound to the reverted endpoint A and save -> succeeds!
      act(() => {
        changeInputValue(orKey, 'sk-valid-for-A')
      })
      await act(async () => {
        orSaveKeyBtn.click()
        await flushMicrotasks()
      })
      expect(setApiKey).toHaveBeenCalledTimes(1)
      expect(setApiKey).toHaveBeenCalledWith('OPENROUTER_API_KEY', 'sk-valid-for-A', 'openrouter')
      expect(savedModelsLog).toEqual([])
    })
  })

  it('UX-7.4a: rescues trapped llm-deepseek models: [] via unset, merges Account+API Key model counts, protects official models from destructive removal, and hides built-in raw ID tags', async () => {
    await withMountedDom(async ({ container, root }) => {
      let deepSeekUser: Record<string, unknown> = { models: [] }
      let deepSeekValue: Record<string, unknown> = { apiKeyEnv: 'DEEPSEEK_API_KEY', models: [] }
      let deepSeekRev = 3
      const mutateCalls: Array<{
        ns: string
        ops: readonly { op: string; path: readonly string[]; value?: unknown }[]
        rev: number | undefined
      }> = []
      const onSaved = vi.fn()

      const liveAdapter = createLiveSettingsAdapter({
        ctx: {
          get(name: string) {
            if (name === 'accountUi') {
              return {
                getSnapshot: () => ({
                  view: { status: 'credential-stored', attempt: null },
                  details: {
                    profile: { status: 'ready', value: { name: 'Nova', contact: null } },
                  },
                }),
              }
            }
            return undefined
          },
          remote: {
            account: {
              startSignIn: vi.fn(async () => ({ ok: true as const, value: { status: 'credential-stored' } })),
              signOut: vi.fn(async () => ({ ok: true as const, value: {} })),
            },
            llm: {
              listProviders: vi.fn(async () => ({
                ok: true as const,
                value: [
                  { id: 'deepseek-official', name: 'DeepSeek' },
                  { id: 'deepseek-account', name: 'DeepSeek Account' },
                  { id: 'google', name: 'google' },
                  { id: 'corp-relay', name: 'Corp Gateway' },
                ],
              })),
              listConfigurableProviders: vi.fn(async () => ({
                ok: true as const,
                value: [
                  {
                    provider: 'deepseek-official',
                    displayName: 'DeepSeek',
                    settingsNs: 'llm-deepseek',
                    settingsPath: [],
                    declared: false,
                    defaultBaseURL: 'https://api.deepseek.com',
                  },
                  {
                    provider: 'google',
                    displayName: 'google',
                    settingsNs: 'llm-pi-ai',
                    settingsPath: ['providers', 'google'],
                    declared: false,
                    defaultBaseURL: 'https://generativelanguage.googleapis.com/v1beta',
                  },
                  {
                    provider: 'corp-relay',
                    displayName: 'Corp Gateway',
                    settingsNs: 'llm-pi-ai',
                    settingsPath: ['providers', 'corp-relay'],
                    declared: true,
                  },
                ],
              })),
              discoverModels: vi.fn(async () => ({ ok: true as const, value: [] })),
            },
            models: {
              catalog: vi.fn(async () => ({
                ok: true as const,
                value: {
                  groups: [
                    {
                      id: 'deepseek-account',
                      name: 'DeepSeek Account',
                      models: [
                        { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                        { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
                      ],
                    },
                    ...(!Object.prototype.hasOwnProperty.call(deepSeekUser, 'models')
                      ? [
                          {
                            id: 'deepseek-official',
                            name: 'DeepSeek',
                            models: [
                              { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                              { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
                              { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
                            ],
                          },
                        ]
                      : Array.isArray(deepSeekUser.models) && deepSeekUser.models.length > 0
                        ? [
                            {
                              id: 'deepseek-official',
                              name: 'DeepSeek',
                              models: (deepSeekUser.models as Array<{ id: string }>).map(m => ({
                                id: m.id,
                                name: m.id,
                              })),
                            },
                          ]
                        : []),
                    {
                      id: 'google',
                      name: 'google',
                      models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
                    },
                  ],
                },
              })),
            },
            credentials: {
              describe: vi.fn(async () => ({
                ok: true as const,
                value: {
                  DEEPSEEK_API_KEY: { configured: true, source: 'file', masked: 'sk-••••1234', writable: true },
                  GOOGLE_API_KEY: { configured: true, source: 'file', masked: 'AIza••••5678', writable: true },
                  CORP_RELAY_API_KEY: { configured: true, source: 'file', masked: 'sk-••••9999', writable: true },
                },
              })),
              set: vi.fn(async () => ({ ok: true as const, value: {} })),
              unset: vi.fn(async () => ({ ok: true as const, value: {} })),
            },
            settings: {
              describe: vi.fn(async () => ({
                ok: true as const,
                value: {
                  writable: true,
                  namespaces: [
                    {
                      ns: 'llm-deepseek',
                      value: deepSeekValue,
                      user: deepSeekUser,
                      base: {
                        apiKeyEnv: 'DEEPSEEK_API_KEY',
                        models: [
                          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                          { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
                        ],
                      },
                      revision: deepSeekRev,
                    },
                    {
                      ns: 'llm-pi-ai',
                      value: {
                        providers: {
                          google: {
                            apiKeyEnv: 'GOOGLE_API_KEY',
                            modelSelectionMode: 'curated',
                            models: [{ id: 'gemini-2.5-pro' }],
                          },
                          'corp-relay': {
                            api: 'openai-completions',
                            baseURL: 'https://corp.example.com/v1',
                            apiKeyEnv: 'CORP_RELAY_API_KEY',
                            models: [{ id: 'corp-model' }],
                          },
                        },
                      },
                      user: {
                        providers: {
                          google: {
                            apiKeyEnv: 'GOOGLE_API_KEY',
                            modelSelectionMode: 'curated',
                            models: [{ id: 'gemini-2.5-pro' }],
                          },
                          'corp-relay': {
                            api: 'openai-completions',
                            baseURL: 'https://corp.example.com/v1',
                            apiKeyEnv: 'CORP_RELAY_API_KEY',
                            models: [{ id: 'corp-model' }],
                          },
                        },
                      },
                      base: { providers: {} },
                      revision: 1,
                    },
                  ],
                },
              })),
              mutate: vi.fn(
                async (
                  ns: string,
                  ops: readonly { op: string; path: readonly string[]; value?: unknown }[],
                  rev?: number,
                ) => {
                  mutateCalls.push({ ns, ops, rev })
                  if (ns === 'llm-deepseek') {
                    deepSeekRev += 1
                    for (const op of ops) {
                      if (op.op === 'unset' && op.path.length === 1 && op.path[0] === 'models') {
                        deepSeekUser = {}
                        deepSeekValue = {
                          apiKeyEnv: 'DEEPSEEK_API_KEY',
                          models: [
                            { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                            { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
                          ],
                        }
                      } else if (op.op === 'set' && op.path.length === 1 && op.path[0] === 'models') {
                        deepSeekUser = { models: op.value }
                        deepSeekValue = { apiKeyEnv: 'DEEPSEEK_API_KEY', models: op.value }
                      }
                    }
                    return {
                      ok: true as const,
                      value: { ns, value: deepSeekValue, user: deepSeekUser, revision: deepSeekRev },
                    }
                  }
                  return { ok: true as const, value: { ns, value: { providers: {} }, revision: 2 } }
                },
              ),
            },
          },
        },
        appearanceStore: createAppearanceStore({ storage: null, doc: null }),
      })

      await liveAdapter.models.load()
      act(() => {
        root.render(createElement(ModelsSection, { adapter: liveAdapter, t: tZh, onSaved }))
      })

      // 1. Merged official DeepSeek card counts Account models (2) instead of displaying 0 even while API Key has models: []
      expect(container.querySelector('[data-apsis-provider-row="deepseek-account"]')).toBeNull()
      const dsCard = container.querySelector('[data-apsis-provider-row="deepseek-official"]')!
      expect(dsCard.textContent).toContain(tZh('settings.models.providers.modelsCount', { count: 2 }))
      expect(dsCard.textContent).not.toContain(tZh('settings.models.providers.modelsCount', { count: 0 }))

      // 2. Expanding official DeepSeek shows auto-sync note, empty-override warning banner + Restore button, read-only account models, and gentle bottom hint
      act(() => {
        dsCard.querySelector('[data-testid="provider-expand-deepseek-official"]')!.click()
      })
      const dsEditor = container.querySelector('[data-testid="provider-editor-deepseek-official"]')!
      expect(dsEditor.querySelector('[data-testid="deepseek-official-sync-note"]')?.textContent).toBe(
        tZh('settings.models.providers.officialDeepSeekAutoSync'),
      )
      expect(dsEditor.textContent).not.toContain(tZh('settings.models.providers.noModelsManualOnly'))
      expect(dsEditor.querySelector('[data-testid="deepseek-manual-override-hint"]')?.textContent).toBe(
        tZh('settings.models.providers.officialDeepSeekManualHint'),
      )
      const overrideBanner = dsEditor.querySelector('[data-testid="deepseek-override-banner"]')!
      expect(overrideBanner.textContent).toContain(
        tZh('settings.models.providers.officialDeepSeekEmptyOverrideNotice'),
      )
      const accountSyncedBox = dsEditor.querySelector('[data-testid="deepseek-account-synced-models"]')!
      expect(accountSyncedBox.textContent).toContain('deepseek-chat')
      expect(accountSyncedBox.textContent).toContain('deepseek-reasoner')
      expect(accountSyncedBox.querySelectorAll('button')).toHaveLength(0)

      // 3. Clicking "恢复官方默认模型" sends `{ op: 'unset', path: ['models'] }`, fires onSaved, and merges deduplicated Account + API Key models (3)
      const restoreBtn = dsEditor.querySelector('[data-testid="deepseek-reset-default-models-btn"]')!
      await act(async () => {
        restoreBtn.click()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      expect(mutateCalls).toEqual([
        {
          ns: 'llm-deepseek',
          ops: [{ op: 'unset', path: ['models'] }],
          rev: 3,
        },
      ])
      expect(onSaved).toHaveBeenCalledTimes(1)
      expect(dsEditor.querySelector('[data-testid="deepseek-override-banner"]')).toBeNull()
      expect(dsCard.textContent).toContain(tZh('settings.models.providers.modelsCount', { count: 3 }))

      // Read-only official synced models box exposes NO destructive `×` remove buttons
      const syncedBox = dsEditor.querySelector('[data-testid="deepseek-official-synced-models"]')!
      expect(syncedBox.textContent).toContain('deepseek-chat')
      expect(syncedBox.textContent).toContain('deepseek-reasoner')
      expect(syncedBox.textContent).toContain('deepseek-v4-pro')
      expect(syncedBox.querySelectorAll('button')).toHaveLength(0)

      // 4. Built-in Google Gemini hides bare `google` raw ID tag when expanded, while custom `corp-relay` keeps its raw ID tag
      const googleCard = container.querySelector('[data-apsis-provider-row="google"]')!
      act(() => {
        googleCard.querySelector('[data-testid="provider-expand-google"]')!.click()
      })
      expect(googleCard.querySelector('[data-testid="provider-id-tag-google"]')).toBeNull()
      expect(dsCard.querySelector('[data-testid="provider-id-tag-deepseek-official"]')).toBeNull()

      const customCard = container.querySelector('[data-apsis-provider-row="corp-relay"]')!
      act(() => {
        customCard.querySelector('[data-testid="provider-expand-corp-relay"]')!.click()
      })
      expect(customCard.querySelector('[data-testid="provider-id-tag-corp-relay"]')?.textContent).toBe(
        'corp-relay',
      )

      // 5. Removing the last custom override chip on llm-deepseek also unsets `models` instead of locking to `models: []`
      deepSeekUser = { models: [{ id: 'deepseek-custom-only' }] }
      deepSeekValue = { apiKeyEnv: 'DEEPSEEK_API_KEY', models: [{ id: 'deepseek-custom-only' }] }
      await act(async () => {
        await liveAdapter.models.load()
      })
      act(() => {
        dsCard.querySelector('[data-testid="provider-expand-deepseek-official"]')!.click()
      })
      const customChipsBox = container.querySelector(
        '[data-testid="provider-selected-models-deepseek-official"]',
      )!
      const removeLastChipBtn = customChipsBox.querySelector('button')!
      await act(async () => {
        removeLastChipBtn.click()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      expect(mutateCalls.at(-1)).toEqual({
        ns: 'llm-deepseek',
        ops: [{ op: 'unset', path: ['models'] }],
        rev: 4,
      })

      liveAdapter.dispose()
    })
  })

  it('UX-7.4a Codex review fixes (P1-01, P2-01, P2-02): guards reset 409 conflicts, disables/aborts stale chip removals, and reports honest 0 models when unauthenticated', async () => {
    await withMountedDom(async ({ container, root }) => {
      // --- P2-02: Unauthenticated official DeepSeek with 2 DSH schema default entries MUST show 0 models (not 2) ---
      const baseAdapter = makeAdapter('default')
      const unauthedState = {
        ...baseAdapter.models.state.getSnapshot(),
        catalogLoaded: true,
        catalogGroups: [],
        deepSeekAccount: {
          available: true,
          signedIn: false,
          phase: 'idle' as const,
          authorizeUrl: null,
          attemptId: null,
          profileName: null,
          profileContact: null,
          error: null,
        },
        providers: [
          {
            provider: 'deepseek-official',
            displayName: 'DeepSeek',
            settingsNs: 'llm-deepseek',
            settingsPath: [] as readonly string[],
            active: true,
            configured: true,
            removable: false,
            declared: false,
            defaultBaseURL: 'https://api.deepseek.com',
            derivedKeyRef: 'DEEPSEEK_API_KEY',
            keyConfigured: false,
            keyWritable: true,
            models: [
              { id: 'deepseek-chat', name: 'DeepSeek Chat' },
              { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
            ],
            catalogModelCount: 0,
          },
        ],
      }
      const unauthedAdapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: { getSnapshot: () => unauthedState, subscribe: () => () => {} },
        },
      }
      act(() => {
        root.render(createElement(ModelsSection, { adapter: unauthedAdapter, t: tZh }))
      })
      const unauthedCard = container.querySelector('[data-apsis-provider-row="deepseek-official"]')!
      expect(unauthedCard.textContent).toContain(tZh('settings.models.providers.statusNeedsKey'))
      expect(unauthedCard.textContent).toContain(
        tZh('settings.models.providers.modelsCount', { count: 0 }),
      )
      expect(unauthedCard.textContent).not.toContain(
        tZh('settings.models.providers.modelsCount', { count: 2 }),
      )
      act(() => {
        unauthedCard.querySelector('[data-testid="provider-expand-deepseek-official"]')!.click()
      })
      expect(
        container.querySelector('[data-testid="deepseek-official-synced-models"]'),
      ).toBeNull()

      // --- P1-01 & P2-01: Mutable store harness for 409 conflict & in-flight reset races ---
      const listeners = new Set<() => void>()
      let liveState = {
        ...unauthedState,
        catalogGroups: [
          {
            id: 'deepseek-official',
            name: 'DeepSeek',
            models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
          },
        ],
        providers: [
          {
            ...unauthedState.providers[0]!,
            keyConfigured: true,
            hasUserModelsOverride: true as boolean | undefined,
            models: [] as readonly { readonly id: string; readonly name?: string }[],
            revision: 3,
          },
        ],
      }
      const emitState = (next: typeof liveState) => {
        liveState = next
        for (const fn of [...listeners]) fn()
      }
      const saveCalls: Array<{ providerId: string; patch: Record<string, unknown> }> = []
      let onSaveHandler: (
        providerId: string,
        patch: Record<string, unknown>,
      ) => Promise<void> = async () => {}
      let onLoadHandler: () => Promise<void> = async () => {}
      const onSaved = vi.fn()

      const raceAdapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: {
            getSnapshot: () => liveState,
            subscribe(fn) {
              listeners.add(fn)
              return () => listeners.delete(fn)
            },
          },
          load: vi.fn(async () => {
            await onLoadHandler()
          }),
          saveProviderConfig: vi.fn(async (providerId, patch) => {
            saveCalls.push({ providerId, patch: patch as Record<string, unknown> })
            await onSaveHandler(providerId, patch as Record<string, unknown>)
          }),
        },
      }

      act(() => {
        root.render(createElement(ModelsSection, { adapter: raceAdapter, t: tZh, onSaved }))
      })

      // 1 (P1-01 ③): Window A sees `models: []` (rev 3); Window B adds `deepseek-v4` (rev 4).
      //    409 reload detects `models` changed -> MUST NOT retry unset & MUST surface conflict!
      onSaveHandler = async () => {
        throw new Error('409 revision conflict')
      }
      onLoadHandler = async () => {
        emitState({
          ...liveState,
          providers: [
            {
              ...liveState.providers[0]!,
              hasUserModelsOverride: true,
              models: [{ id: 'deepseek-v4', name: 'DeepSeek V4' }],
              revision: 4,
            },
          ],
        })
      }
      await act(async () => {
        container.querySelector('[data-testid="deepseek-reset-default-models-btn"]')!.click()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      expect(saveCalls).toHaveLength(1)
      expect(saveCalls[0]?.patch).toMatchObject({ resetModels: true, expectedRevision: 3 })
      expect(liveState.providers[0]!.models.map(m => m.id)).toEqual(['deepseek-v4'])
      expect(
        container.querySelector('[data-testid="provider-error-deepseek-official"]')?.textContent,
      ).toContain('409')
      expect(onSaved).not.toHaveBeenCalled()

      // Also verify P2-02 factual non-empty override banner wording (does not falsely claim auto-sync paused)
      const customOverrideBannerText =
        container.querySelector('[data-testid="deepseek-override-banner"]')?.textContent ?? ''
      expect(customOverrideBannerText).toContain(
        tZh('settings.models.providers.officialDeepSeekCustomOverrideNotice'),
      )
      expect(customOverrideBannerText).not.toContain('已暂停')

      // 2 (P1-01 ②): Window B only changed baseURL (models still `[deepseek-v4]`, rev 5) ->
      //    409 reload sees identical `models` -> retries unset once at rev 5 and succeeds!
      saveCalls.length = 0
      let attemptCount = 0
      onSaveHandler = async (_id, patch) => {
        attemptCount += 1
        if (attemptCount === 1) throw new Error('409 revision conflict')
        expect(patch).toMatchObject({ resetModels: true, expectedRevision: 5 })
        emitState({
          ...liveState,
          providers: [
            {
              ...liveState.providers[0]!,
              hasUserModelsOverride: undefined,
              models: [
                { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
              ],
              revision: 6,
            },
          ],
        })
      }
      onLoadHandler = async () => {
        emitState({
          ...liveState,
          providers: [
            {
              ...liveState.providers[0]!,
              baseURL: 'https://api.deepseek.com',
              hasUserModelsOverride: true,
              models: [{ id: 'deepseek-v4', name: 'DeepSeek V4' }],
              revision: 5,
            },
          ],
        })
      }
      await act(async () => {
        container.querySelector('[data-testid="deepseek-reset-default-models-btn"]')!.click()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      expect(saveCalls).toHaveLength(2)
      expect(onSaved).toHaveBeenCalledTimes(1)
      expect(liveState.providers[0]!.hasUserModelsOverride).toBeUndefined()

      // 2b (P1-01 ①): Window B already restored official defaults before Window A's reset ->
      //    409 reload sees `!hasUserModelsOverride` -> completes cleanly with 0 redundant unset retries!
      act(() => {
        emitState({
          ...liveState,
          providers: [
            {
              ...liveState.providers[0]!,
              hasUserModelsOverride: true,
              models: [],
              revision: 6,
            },
          ],
        })
      })
      saveCalls.length = 0
      onSaveHandler = async () => {
        throw new Error('409 revision conflict')
      }
      onLoadHandler = async () => {
        emitState({
          ...liveState,
          providers: [
            {
              ...liveState.providers[0]!,
              hasUserModelsOverride: undefined,
              models: [
                { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
              ],
              revision: 7,
            },
          ],
        })
      }
      await act(async () => {
        container.querySelector('[data-testid="deepseek-reset-default-models-btn"]')!.click()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      expect(saveCalls).toHaveLength(1)
      expect(onSaved).toHaveBeenCalledTimes(2)
      expect(
        container.querySelector('[data-testid="provider-error-deepseek-official"]'),
      ).toBeNull()

      // 3 (P2-01 UI): While reset is in flight, custom chip `×` buttons are disabled!
      act(() => {
        emitState({
          ...liveState,
          providers: [
            {
              ...liveState.providers[0]!,
              hasUserModelsOverride: true,
              models: [
                { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
              ],
              revision: 7,
            },
          ],
        })
      })
      let releaseReset!: () => void
      onSaveHandler = async () => {
        await new Promise<void>(resolve => {
          releaseReset = resolve
        })
        emitState({
          ...liveState,
          providers: [
            {
              ...liveState.providers[0]!,
              hasUserModelsOverride: undefined,
              revision: 8,
            },
          ],
        })
      }
      await act(async () => {
        container.querySelector('[data-testid="deepseek-reset-default-models-btn"]')!.click()
        await flushMicrotasks()
      })
      const chipRemoveButtons = container.querySelectorAll(
        '[data-testid="provider-selected-models-deepseek-official"] button',
      )
      expect(chipRemoveButtons.length).toBe(2)
      for (const btn of chipRemoveButtons) {
        expect(btn.hasAttribute('disabled')).toBe(true)
      }
      await act(async () => {
        releaseReset()
        await flushMicrotasks()
        await flushMicrotasks()
      })

      // 4 (P2-01 409 race): Window A clicks `×` on custom chip while Window B already restored
      //    official defaults -> 409 reload sees `!hasUserModelsOverride` -> aborts with 0 retries!
      act(() => {
        emitState({
          ...liveState,
          providers: [
            {
              ...liveState.providers[0]!,
              hasUserModelsOverride: true,
              models: [
                { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
              ],
              revision: 9,
            },
          ],
        })
      })
      saveCalls.length = 0
      onSaveHandler = async () => {
        throw new Error('409 revision conflict')
      }
      onLoadHandler = async () => {
        emitState({
          ...liveState,
          providers: [
            {
              ...liveState.providers[0]!,
              hasUserModelsOverride: undefined,
              models: [
                { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
              ],
              revision: 10,
            },
          ],
        })
      }
      const firstChipRemove = container.querySelector(
        '[data-testid="provider-selected-models-deepseek-official"] button',
      )!
      await act(async () => {
        firstChipRemove.click()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      // Only the initial stale write failed with 409; retry aborted cleanly without rewriting a crippled list!
      expect(saveCalls).toHaveLength(1)
      expect(liveState.providers[0]!.hasUserModelsOverride).toBeUndefined()
      expect(liveState.providers[0]!.models.map(m => m.id)).toEqual([
        'deepseek-chat',
        'deepseek-reasoner',
      ])

      // 5 (P1-01 Round 2 pre-write guard): Queued reset behind a remove that 409-merges an external
      //    model (`external-c`) MUST check `preRow.models` BEFORE first `unset` and abort with 0 unsets!
      act(() => {
        emitState({
          ...liveState,
          providers: [
            {
              ...liveState.providers[0]!,
              hasUserModelsOverride: true,
              models: [
                { id: 'old-a', name: 'old-a' },
                { id: 'old-b', name: 'old-b' },
              ],
              revision: 11,
            },
          ],
        })
      })
      saveCalls.length = 0
      let releaseRemove!: () => void
      let removeCallCount = 0
      onSaveHandler = async (_id, patch) => {
        if (Array.isArray(patch.models)) {
          removeCallCount += 1
          if (removeCallCount === 1) {
            await new Promise<void>(resolve => {
              releaseRemove = resolve
            })
            throw new Error('409 revision conflict')
          }
          // Merged retry succeeds at rev 12 -> advances to rev 13 with [old-b, external-c]
          emitState({
            ...liveState,
            providers: [
              {
                ...liveState.providers[0]!,
                hasUserModelsOverride: true,
                models: patch.models as readonly { readonly id: string; readonly name?: string }[],
                revision: 13,
              },
            ],
          })
        }
      }
      onLoadHandler = async () => {
        // Window B inserted `external-c` at rev 12
        emitState({
          ...liveState,
          providers: [
            {
              ...liveState.providers[0]!,
              hasUserModelsOverride: true,
              models: [
                { id: 'old-a', name: 'old-a' },
                { id: 'old-b', name: 'old-b' },
                { id: 'external-c', name: 'external-c' },
              ],
              revision: 12,
            },
          ],
        })
      }
      // Step 1: Click `×` on `old-a` (optimistic UI now displays `[old-b]` while held in flight)
      const removeOldABtn = container.querySelector(
        '[data-selected-model="old-a"] button',
      )!
      await act(async () => {
        removeOldABtn.click()
        await flushMicrotasks()
      })
      // Step 2: Queue reset while remove is still in flight (captures optimistic clicked sig `[old-b]`)
      // Simulate card remount via search filter so `busyAction` resets and Restore button is enabled
      const searchBox = container.querySelector('[data-testid="settings-providers-search"]')!
      const rawInputSetter = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(searchBox),
        'value',
      )!.set!
      const setFilter = (val: string) => {
        searchBox.focus()
        const prev = (searchBox as unknown as { value: string }).value
        const tracker = (
          searchBox as unknown as { _valueTracker?: { setValue(v: string): void } }
        )._valueTracker
        rawInputSetter.call(searchBox, val)
        if (tracker) tracker.setValue(prev)
        ;(searchBox as unknown as { emitPropertyChange(p: string): void }).emitPropertyChange('value')
      }
      act(() => {
        setFilter('zzz-no-match')
      })
      act(() => {
        setFilter('')
      })
      act(() => {
        container.querySelector('[data-testid="deepseek-reset-default-models-btn"]')!.click()
      })
      // Step 3: Release remove -> 409 merges `external-c` -> queued reset checks `preRow.models` BEFORE unset and aborts!
      await act(async () => {
        releaseRemove()
        await flushMicrotasks()
        await flushMicrotasks()
        await flushMicrotasks()
      })
      expect(saveCalls.some(c => c.patch.resetModels === true)).toBe(false)
      expect(liveState.providers[0]!.models.map(m => m.id)).toEqual(['old-b', 'external-c'])
      expect(
        container.querySelector('[data-testid="provider-error-deepseek-official"]')?.textContent,
      ).toContain(tZh('settings.models.providers.resetModelsConflict'))

      // 6 (P2-02 Round 2): Even if a stale `deepseek-account` catalog group lingers while
      //    `deepSeekAccount.signedIn === false` and `!keyConfigured`, official card shows 0 models!
      const staleSignedOutState = {
        ...unauthedState,
        catalogGroups: [
          {
            id: 'deepseek-account',
            name: 'DeepSeek Account',
            models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
          },
        ],
      }
      const staleSignedOutAdapter: ApsisSettingsAdapter = {
        ...baseAdapter,
        models: {
          ...baseAdapter.models,
          state: { getSnapshot: () => staleSignedOutState, subscribe: () => () => {} },
        },
      }
      act(() => {
        root.render(createElement(ModelsSection, { adapter: staleSignedOutAdapter, t: tZh }))
      })
      const signedOutCard = container.querySelector('[data-apsis-provider-row="deepseek-official"]')!
      expect(signedOutCard.textContent).toContain(
        tZh('settings.models.providers.modelsCount', { count: 0 }),
      )
      expect(
        container.querySelector('[data-testid="deepseek-official-synced-models"]'),
      ).toBeNull()
    })
  })
})

describe('Workshop automation layer ordering', () => {
  it('handles Escape above the real page header and leaves the next lower layer in place', async () => {
    await withMountedDom(({ container, root, doc, dispatchWindowKeyDown, changeInputValue }) => {
      const adapter = makeAdapter().triggers
      const closePage = vi.fn()
      const panel = 'apsis-automation'
      act(() => root.render(createElement('div', null,
        createElement(ApsisWorkshopPageHeader, {
          panels: [{ id: panel, label: '自动化', order: 10, hasPanellistIcon: false }],
          activePanelId: panel, onSelectPanel: vi.fn(), onClose: closePage, t: tZh,
        }),
        createElement(ApsisAutomationPage, { adapter, t: tZh }),
      )))
      const find = (id: string) => container.querySelector(`[data-testid="automation-${id}"]`)
      const click = (id: string) => act(() => find(id)!.click())
      const escape = () => {
        act(() => {
          const evt = dispatchWindowKeyDown({ key: 'Escape' })
          expect(evt.defaultPrevented).toBe(true)
          expect(evt.propagationStopped).toBe(true)
        })
        expect(closePage).not.toHaveBeenCalled()
      }
      click('pageMenu')
      expect(container.querySelector('[role="menu"]')).not.toBeNull()
      act(() => doc.body.dispatchEvent(createFakeEvent('pointerdown', { bubbles: true })))
      expect(container.querySelector('[role="menu"]')).toBeNull()
      click('pageMenu')
      escape()
      expect(container.querySelector('[role="menu"]')).toBeNull()
      const search = find('search')!
      act(() => changeInputValue(search, 'CI'))
      act(() => search.dispatchEvent(createFakeEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true })))
      expect(search.value).toBe('')
      act(() => container.querySelector('[data-rule-id="trig_hb_1"]')!.click())
      click('ruleMenu')
      escape()
      expect(container.querySelector('[role="menu"]')).toBeNull()
      expect(find('drawer')).not.toBeNull()
      click('create-menu')
      expect(doc.querySelector('[data-apsis-split-menu]')).not.toBeNull()
      escape()
      expect(doc.querySelector('[data-apsis-split-menu]')).toBeNull()
      expect(find('drawer')).not.toBeNull()
      click('ruleMenu')
      click('delete')
      expect(find('confirm')).not.toBeNull()
      escape()
      expect(find('confirm')).toBeNull()
      expect(find('drawer')).not.toBeNull()
      escape()
      expect(find('drawer')).toBeNull()
      act(() => dispatchWindowKeyDown({ key: 'Escape' }))
      expect(closePage).toHaveBeenCalledTimes(1)
    })
  })
})
