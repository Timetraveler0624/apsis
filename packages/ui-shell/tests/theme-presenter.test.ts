import { describe, expect, it, vi } from 'vitest'
import {
  APSIS_THEME_ATTRIBUTE,
  ApsisThemePresenter,
  DARK_ATTRIBUTE,
  THEME_SOURCE_ATTRIBUTE,
  type ThemeSnapshotLike,
} from '../src/client/theme/theme-presenter.js'

interface FakeStyleDeclaration {
  colorScheme: string
  readonly props: Map<string, string>
  setProperty(name: string, value: string): void
  removeProperty(name: string): string
  getPropertyValue(name: string): string
}

function createFakeStyle(): FakeStyleDeclaration {
  const props = new Map<string, string>()
  return {
    props,
    get colorScheme() {
      return props.get('color-scheme') ?? ''
    },
    set colorScheme(value: string) {
      if (value === '') props.delete('color-scheme')
      else props.set('color-scheme', value)
    },
    setProperty(name: string, value: string) {
      props.set(name, value)
    },
    removeProperty(name: string) {
      const prev = props.get(name) ?? ''
      props.delete(name)
      return prev
    },
    getPropertyValue(name: string) {
      return props.get(name) ?? ''
    },
  }
}

interface FakeElement {
  nodeName: string
  name: string
  content: string
  parentNode: FakeElement | null
  readonly children: FakeElement[]
  readonly attrs: Map<string, string>
  readonly style: FakeStyleDeclaration
  readonly isConnected: boolean
  setAttribute(name: string, value: string): void
  getAttribute(name: string): string | null
  hasAttribute(name: string): boolean
  removeAttribute(name: string): void
  append(...nodes: FakeElement[]): void
  remove(): void
}

interface RecordedObserver {
  callback: MutationCallback
  observations: { target: Node; options?: MutationObserverInit }[]
  disconnected: boolean
  trigger(records: Partial<MutationRecord>[]): void
}

function createMockDom(options?: {
  bodyBackground?: string
  rootBackground?: string
  rootCanvasVar?: string
  themedElementBg?: string
  themedElementCanvasVar?: string
}) {
  let bodyBackground = options?.bodyBackground ?? 'rgb(46, 52, 64)'
  let rootBackground = options?.rootBackground ?? 'rgba(0, 0, 0, 0)'
  let rootCanvasVar = options?.rootCanvasVar ?? '#2e3440'
  let themedElementBg = options?.themedElementBg ?? 'rgba(0, 0, 0, 0)'
  let themedElementCanvasVar = options?.themedElementCanvasVar ?? ''

  const makeEl = (tag: string, connectedByDefault = false): FakeElement => {
    const attrs = new Map<string, string>()
    const children: FakeElement[] = []
    let parentNode: FakeElement | null = null
    const el: FakeElement = {
      nodeName: tag.toUpperCase(),
      name: '',
      content: '',
      get parentNode() {
        return parentNode
      },
      set parentNode(next: FakeElement | null) {
        parentNode = next
      },
      children,
      attrs,
      style: createFakeStyle(),
      get isConnected() {
        return connectedByDefault || parentNode !== null
      },
      setAttribute(name: string, value: string) {
        attrs.set(name, value)
      },
      getAttribute(name: string) {
        return attrs.get(name) ?? null
      },
      hasAttribute(name: string) {
        return attrs.has(name)
      },
      removeAttribute(name: string) {
        attrs.delete(name)
      },
      append(...nodes: FakeElement[]) {
        for (const node of nodes) {
          node.parentNode = el
          children.push(node)
        }
      },
      remove() {
        if (parentNode === null) return
        const idx = parentNode.children.indexOf(el)
        if (idx !== -1) parentNode.children.splice(idx, 1)
        parentNode = null
      },
    }
    return el
  }

  const documentElement = makeEl('html', true)
  const head = makeEl('head', true)
  const body = makeEl('body', true)
  const themedEl = makeEl('div', true)
  let hasThemedChild = false

  const observers: RecordedObserver[] = []

  class FakeMutationObserver {
    private readonly record: RecordedObserver

    constructor(callback: MutationCallback) {
      this.record = {
        callback,
        observations: [],
        disconnected: false,
        trigger: (records) => {
          if (this.record.disconnected) return
          const normalized = records.map(r => ({
            type: r.type ?? 'childList',
            target: r.target ?? (head as unknown as Node),
            attributeName: r.attributeName ?? null,
            addedNodes: r.addedNodes ?? ([] as unknown as NodeList),
            removedNodes: r.removedNodes ?? ([] as unknown as NodeList),
          })) as unknown as MutationRecord[]
          callback(normalized, this as unknown as MutationObserver)
        },
      }
      observers.push(this.record)
    }

    observe(target: Node, init?: MutationObserverInit): void {
      this.record.observations.push({ target, options: init })
    }

    disconnect(): void {
      this.record.disconnected = true
    }

    takeRecords(): MutationRecord[] {
      return []
    }
  }

  const getComputedStyle = (el: Element): CSSStyleDeclaration => {
    const fake = el as unknown as FakeElement
    if (fake === body) {
      return {
        backgroundColor: bodyBackground,
        getPropertyValue: (prop: string) => (prop === '--apsis-canvas' ? rootCanvasVar : ''),
      } as unknown as CSSStyleDeclaration
    }
    if (fake === themedEl) {
      return {
        backgroundColor: themedElementBg,
        getPropertyValue: (prop: string) => (prop === '--apsis-canvas' ? themedElementCanvasVar : ''),
      } as unknown as CSSStyleDeclaration
    }
    return {
      backgroundColor: rootBackground,
      getPropertyValue: (prop: string) => (prop === '--apsis-canvas' ? rootCanvasVar : ''),
    } as unknown as CSSStyleDeclaration
  }

  const doc = {
    documentElement,
    head,
    body,
    defaultView: {
      MutationObserver: FakeMutationObserver,
      getComputedStyle,
    },
    createElement(tag: string) {
      return makeEl(tag, false)
    },
    querySelector(selector: string) {
      if (selector === `[${APSIS_THEME_ATTRIBUTE}]` && hasThemedChild) {
        return themedEl
      }
      return null
    },
  } as unknown as Document

  return {
    doc,
    documentElement,
    head,
    body,
    themedEl,
    observers,
    makeEl,
    setBodyBackground(bg: string) {
      bodyBackground = bg
    },
    setRootCanvasVar(val: string) {
      rootCanvasVar = val
    },
    setThemedElement(bg: string, canvasVar: string) {
      hasThemedChild = true
      themedElementBg = bg
      themedElementCanvasVar = canvasVar
    },
  }
}

describe('ApsisThemePresenter', () => {
  it('forces dark DOM flags even when native snapshot resolves to light / system(light), and projects fonts + tokens + meta', () => {
    const dom = createMockDom({ bodyBackground: 'rgb(46, 52, 64)' })
    const presenter = new ApsisThemePresenter({ doc: dom.doc })

    const lightSnapshot: ThemeSnapshotLike = {
      preference: 'light',
      active: {
        colorScheme: 'light',
        tokens: {
          '--dsw-alias-bg-base': 'var(--apsis-canvas)',
          '--dsw-alias-label-primary': 'var(--apsis-text)',
        },
      },
      fontSizes: { text: 16, code: 13, terminal: 14 },
      fontFamilies: { text: '"Inter"', code: '"JetBrains Mono"', terminal: '' },
    }

    presenter.apply(lightSnapshot)

    expect(dom.documentElement.style.colorScheme).toBe('dark')
    expect(dom.documentElement.getAttribute(THEME_SOURCE_ATTRIBUTE)).toBe('dark')
    expect(dom.body.hasAttribute(DARK_ATTRIBUTE)).toBe(true)

    expect(dom.body.style.getPropertyValue('--dsh-content-font-size')).toBe('16px')
    expect(dom.body.style.getPropertyValue('--dsh-code-font-size')).toBe('13px')
    expect(dom.body.style.getPropertyValue('--dsh-terminal-font-size')).toBe('14px')

    expect(dom.body.style.getPropertyValue('--dsh-font-family-text')).toBe('"Inter"')
    expect(dom.body.style.getPropertyValue('--dsh-font-family-code')).toBe('"JetBrains Mono"')
    expect(dom.body.style.getPropertyValue('--dsh-font-family-terminal')).toBe('')

    expect(dom.body.style.getPropertyValue('--dsw-alias-bg-base')).toBe('var(--apsis-canvas)')
    expect(dom.body.style.getPropertyValue('--dsw-alias-label-primary')).toBe('var(--apsis-text)')

    const metas = dom.head.children.filter(el => el.nodeName === 'META' && el.name === 'theme-color')
    expect(metas).toHaveLength(1)
    expect(metas[0]!.content).toBe('rgb(46, 52, 64)')
  })

  it('updates live font sizes, clears emptied font families, and replaces stale token keys cleanly', () => {
    const dom = createMockDom()
    const presenter = new ApsisThemePresenter({ doc: dom.doc })

    presenter.apply({
      preference: 'system',
      active: {
        colorScheme: 'light',
        tokens: { '--dsw-alias-bg-base': 'var(--apsis-canvas)', '--dsw-old-token': 'var(--apsis-warm)' },
      },
      fontSizes: { text: 14, code: 11, terminal: 13 },
      fontFamilies: { text: '"Noto Sans SC"', code: '', terminal: '"Cascadia Code"' },
    })

    expect(dom.body.style.getPropertyValue('--dsw-old-token')).toBe('var(--apsis-warm)')
    expect(dom.body.style.getPropertyValue('--dsh-font-family-text')).toBe('"Noto Sans SC"')
    expect(dom.body.style.getPropertyValue('--dsh-font-family-terminal')).toBe('"Cascadia Code"')

    presenter.apply({
      preference: 'system',
      active: {
        colorScheme: 'dark',
        tokens: { '--dsw-alias-bg-base': 'var(--apsis-canvas)' },
      },
      fontSizes: { text: 18, code: 14, terminal: 15 },
      fontFamilies: { text: '', code: '"Fira Code"', terminal: '' },
    })

    expect(dom.body.style.getPropertyValue('--dsw-old-token')).toBe('')
    expect(dom.body.style.getPropertyValue('--dsh-content-font-size')).toBe('18px')
    expect(dom.body.style.getPropertyValue('--dsh-code-font-size')).toBe('14px')
    expect(dom.body.style.getPropertyValue('--dsh-terminal-font-size')).toBe('15px')
    expect(dom.body.style.getPropertyValue('--dsh-font-family-text')).toBe('')
    expect(dom.body.style.getPropertyValue('--dsh-font-family-code')).toBe('"Fira Code"')
    expect(dom.body.style.getPropertyValue('--dsh-font-family-terminal')).toBe('')
  })

  it('falls back to [data-apsis-theme] / :root --apsis-canvas when body background is transparent', () => {
    const dom = createMockDom({
      bodyBackground: 'rgba(0, 0, 0, 0)',
      rootCanvasVar: '#2e3440',
    })
    dom.setThemedElement('rgba(0, 0, 0, 0)', '#252b31')

    const presenter = new ApsisThemePresenter({ doc: dom.doc })
    presenter.apply({
      active: { colorScheme: 'dark', tokens: {} },
    })

    const meta = dom.head.children.find(el => el.name === 'theme-color')
    expect(meta?.content).toBe('#252b31')
  })

  it('observes head <style> changes and data-apsis-theme mutations to refresh meta[name="theme-color"] and notify callback', () => {
    const dom = createMockDom({ bodyBackground: 'rgb(46, 52, 64)' })
    const onApsisThemeChange = vi.fn()
    const presenter = new ApsisThemePresenter({ doc: dom.doc, onApsisThemeChange })

    presenter.start()
    presenter.apply({ active: { colorScheme: 'light', tokens: {} } })

    expect(dom.observers).toHaveLength(2)
    const [styleObserver, attrObserver] = dom.observers
    expect(styleObserver).toBeDefined()
    expect(attrObserver).toBeDefined()

    // Simulate stylesheet update changing computed body background
    dom.setBodyBackground('rgb(37, 43, 49)')
    const styleEl = dom.makeEl('style')
    styleObserver!.trigger([{ type: 'childList', addedNodes: [styleEl] as unknown as NodeList }])
    expect(dom.head.children.find(el => el.name === 'theme-color')?.content).toBe('rgb(37, 43, 49)')
    expect(onApsisThemeChange).not.toHaveBeenCalled()

    // Non-style nodes must not spuriously trigger refresh
    dom.setBodyBackground('rgb(1, 2, 3)')
    const linkEl = dom.makeEl('link')
    styleObserver!.trigger([{ type: 'childList', addedNodes: [linkEl] as unknown as NodeList }])
    expect(dom.head.children.find(el => el.name === 'theme-color')?.content).toBe('rgb(37, 43, 49)')

    // Simulate data-apsis-theme="graphite" attribute change
    dom.setBodyBackground('rgb(33, 33, 33)')
    dom.documentElement.setAttribute(APSIS_THEME_ATTRIBUTE, 'graphite')
    attrObserver!.trigger([{ type: 'attributes', target: dom.documentElement as unknown as Node, attributeName: APSIS_THEME_ATTRIBUTE }])
    expect(dom.head.children.find(el => el.name === 'theme-color')?.content).toBe('rgb(33, 33, 33)')
    expect(onApsisThemeChange).toHaveBeenCalledTimes(1)
  })

  it('retracts ONLY its own writes on dispose() with zero residue, leaving foreign attrs, styles, and metas intact', () => {
    const dom = createMockDom({ bodyBackground: 'rgb(46, 52, 64)' })

    // Seed foreign document state before presenter activates
    dom.documentElement.setAttribute('data-foreign-root', 'keep')
    dom.documentElement.style.setProperty('--dsh-hairline-width', '1px')
    dom.body.setAttribute('data-foreign-body', 'keep')
    dom.body.style.setProperty('--foreign-token', '42px')
    const foreignMeta = dom.makeEl('meta')
    foreignMeta.name = 'description'
    foreignMeta.content = 'keep-me'
    dom.head.append(foreignMeta)
    const foreignThemeMeta = dom.makeEl('meta')
    foreignThemeMeta.name = 'theme-color'
    foreignThemeMeta.content = '#ffffff'
    dom.head.append(foreignThemeMeta)

    const onApsisThemeChange = vi.fn()
    const presenter = new ApsisThemePresenter({ doc: dom.doc, onApsisThemeChange })
    presenter.start()
    presenter.apply({
      preference: 'light',
      active: {
        colorScheme: 'light',
        tokens: {
          '--dsw-alias-bg-base': 'var(--apsis-canvas)',
          '--dsw-alias-label-primary': 'var(--apsis-text)',
        },
      },
      fontSizes: { text: 15, code: 12, terminal: 13 },
      fontFamilies: { text: '"Inter"', code: '"JetBrains Mono"', terminal: '' },
    })

    // Owned meta is appended beside foreign metas
    expect(dom.head.children).toHaveLength(3)

    // Dispose (and verify idempotency)
    presenter.dispose()
    presenter.dispose()

    // Observers disconnected
    expect(dom.observers.every(obs => obs.disconnected)).toBe(true)

    // Presenter writes retracted
    expect(dom.documentElement.style.colorScheme).toBe('')
    expect(dom.documentElement.hasAttribute(THEME_SOURCE_ATTRIBUTE)).toBe(false)
    expect(dom.body.hasAttribute(DARK_ATTRIBUTE)).toBe(false)
    expect(dom.body.style.getPropertyValue('--dsh-content-font-size')).toBe('')
    expect(dom.body.style.getPropertyValue('--dsh-code-font-size')).toBe('')
    expect(dom.body.style.getPropertyValue('--dsh-terminal-font-size')).toBe('')
    expect(dom.body.style.getPropertyValue('--dsh-font-family-text')).toBe('')
    expect(dom.body.style.getPropertyValue('--dsh-font-family-code')).toBe('')
    expect(dom.body.style.getPropertyValue('--dsw-alias-bg-base')).toBe('')
    expect(dom.body.style.getPropertyValue('--dsw-alias-label-primary')).toBe('')

    // Foreign state completely untouched
    expect(dom.documentElement.getAttribute('data-foreign-root')).toBe('keep')
    expect(dom.documentElement.style.getPropertyValue('--dsh-hairline-width')).toBe('1px')
    expect(dom.body.getAttribute('data-foreign-body')).toBe('keep')
    expect(dom.body.style.getPropertyValue('--foreign-token')).toBe('42px')
    expect(dom.head.children).toEqual([foreignMeta, foreignThemeMeta])
  })

  it('does not strip pre-existing host attributes if disposed before apply() was ever called', () => {
    const dom = createMockDom()
    dom.documentElement.style.colorScheme = 'light'
    dom.documentElement.setAttribute(THEME_SOURCE_ATTRIBUTE, 'light')
    dom.body.setAttribute(DARK_ATTRIBUTE, '')
    dom.body.style.setProperty('--dsh-content-font-size', '14px')

    const presenter = new ApsisThemePresenter({ doc: dom.doc })
    presenter.start()
    presenter.dispose()

    expect(dom.documentElement.style.colorScheme).toBe('light')
    expect(dom.documentElement.getAttribute(THEME_SOURCE_ATTRIBUTE)).toBe('light')
    expect(dom.body.hasAttribute(DARK_ATTRIBUTE)).toBe(true)
    expect(dom.body.style.getPropertyValue('--dsh-content-font-size')).toBe('14px')
  })
})
