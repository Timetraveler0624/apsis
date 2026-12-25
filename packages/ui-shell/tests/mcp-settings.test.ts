import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createShellTranslator } from '../src/client/i18n.js'
import { McpServersSection } from '../src/client/settings/components/McpServersSection.js'
import { createMockMcpSettingsAdapter } from '../src/client/settings/mock-mcp-adapter.js'
import {
  applyNormalizedArgChange,
  assertMcpTemplateSyntax,
  createLiveMcpSettingsAdapter,
  extractMcpCredentialRefsFromDraft,
  findInvalidTemplateToken,
  formatSafeMcpTargetSummary,
  isMcpConflictError,
  isMcpProbeSilentCancellation,
  isValidMcpHttpUrl,
  isValidMcpServerName,
  mapNormalizedOffsetToRaw,
  MCP_DEFAULT_RECONNECT,
  MCP_DEFAULT_STARTUP_TIMEOUT_MS,
  MCP_MANAGER_SETTINGS_NS,
  MCP_MAX_TIMER_DELAY_MS,
  McpProbeCancelledError,
  McpRemoteError,
  normalizeAndValidateMcpDraft,
  sanitizeMcpDiagnosticText,
  spliceRawArgPaste,
  type McpRemoteLike,
  type SettingsMcpManagedServerView,
  type SettingsMcpProbeResult,
  type SettingsMcpSectionAdapter,
  type SettingsMcpServerRow,
  type SettingsMcpState,
} from '../src/client/settings/mcp-adapter.js'
import {
  createMcpTranslator,
  MCP_SETTINGS_EN,
  MCP_SETTINGS_ZH,
  type McpSettingsLocaleKey,
} from '../src/client/settings/mcp-i18n.js'

// ---------------------------------------------------------------------------
// Minimal Pure-Node Interactive DOM Harness (React 18/19 compatible, no jsdom)
// ---------------------------------------------------------------------------

interface FakeEvent {
  readonly type: string
  readonly bubbles: boolean
  readonly cancelable: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  target: unknown
  currentTarget: unknown
  key?: string
  inputType?: string
  clipboardData?: { getData(type: string): string }
  preventDefault(): void
  stopPropagation(): void
}

function createFakeEvent(
  type: string,
  init?: {
    readonly bubbles?: boolean
    readonly cancelable?: boolean
    readonly target?: unknown
    readonly key?: string
    readonly inputType?: string
    readonly clipboardData?: { getData(type: string): string }
  },
): FakeEvent {
  const evt: FakeEvent = {
    type,
    bubbles: init?.bubbles ?? false,
    cancelable: init?.cancelable ?? false,
    defaultPrevented: false,
    propagationStopped: false,
    target: init?.target ?? null,
    currentTarget: null,
    ...(init?.key !== undefined ? { key: init.key } : {}),
    ...(init?.inputType !== undefined ? { inputType: init.inputType } : {}),
    ...(init?.clipboardData ? { clipboardData: init.clipboardData } : {}),
    preventDefault() {
      if (evt.cancelable) evt.defaultPrevented = true
    },
    stopPropagation() {
      evt.propagationStopped = true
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
        const eqIdx = body.indexOf('=')
        if (eqIdx === -1) {
          if (!el.hasAttribute(body.trim())) return false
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
      return false
    }
    return true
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
  }

  class FakeElement extends FakeNode {
    readonly tagName: string
    readonly nodeName: string
    readonly namespaceURI: string
    readonly attributes = new Map<string, string>()
    readonly style: Record<string, string> = {}
    private _value = ''
    private _selectionStart: number | null = null
    private _selectionEnd: number | null = null
    private _checked = false
    private readonly ieListeners = new Map<
      string,
      Set<(e: FakeEvent & { propertyName?: string }) => void>
    >()
    oninput: unknown = null
    onchange: unknown = null

    constructor(tagName: string, ownerDocument: FakeDocument, ns = 'http://www.w3.org/1999/xhtml') {
      super(1, ownerDocument)
      this.tagName = tagName.toUpperCase()
      this.nodeName = this.tagName
      this.namespaceURI = ns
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
      this._selectionStart = null
      this._selectionEnd = null
      this.attributes.set('value', this._value)
    }
    get selectionStart(): number {
      return this._selectionStart ?? this._value.length
    }
    set selectionStart(v: number) {
      this._selectionStart = v
    }
    get selectionEnd(): number {
      return this._selectionEnd ?? this._value.length
    }
    set selectionEnd(v: number) {
      this._selectionEnd = v
    }
    get hidden(): boolean {
      return this.attributes.has('hidden')
    }
    set hidden(v: boolean) {
      if (v) this.attributes.set('hidden', '')
      else this.attributes.delete('hidden')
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
      if (this.tagName === 'BUTTON') return 'submit'
      return ''
    }
    set type(v: string) {
      this.attributes.set('type', String(v))
    }
    get textContent(): string {
      return this.childNodes
        .map(n =>
          n instanceof FakeText ? n.nodeValue : n instanceof FakeElement ? n.textContent : '',
        )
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
    querySelectorAll(selector: string): FakeElement[] {
      const result: FakeElement[] = []
      const walk = (node: FakeNode) => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (matchSingleSelector(child, selector)) result.push(child)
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
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
      if (this.tagName === 'BUTTON' && this.type === 'submit') {
        let cur: FakeElement | null = this.parentElement
        while (cur) {
          if (cur.tagName === 'FORM') {
            cur.dispatchEvent(createFakeEvent('submit', { bubbles: true, cancelable: true }))
            break
          }
          cur = cur.parentElement
        }
      }
    }
  }

  class FakeHTMLIFrameElement {}

  class FakeDocument extends FakeNode {
    readonly documentElement: FakeElement
    readonly head: FakeElement
    readonly body: FakeElement
    activeElement: FakeElement | null = null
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
      this.defaultView = {
        document: this,
        Node: FakeNode,
        Element: FakeElement,
        HTMLElement: FakeElement,
        SVGElement: FakeElement,
        HTMLInputElement: FakeElement,
        HTMLSelectElement: FakeElement,
        HTMLTextAreaElement: FakeElement,
        HTMLIFrameElement: FakeHTMLIFrameElement,
        addEventListener() {},
        removeEventListener() {},
        getSelection: () => ({
          anchorNode: null,
          anchorOffset: 0,
          focusNode: null,
          focusOffset: 0,
          rangeCount: 0,
        }),
      }
    }

    createElement(tagName: string): FakeElement {
      return new FakeElement(tagName, this)
    }
    createElementNS(ns: string, tagName: string): FakeElement {
      return new FakeElement(tagName, this, ns)
    }
    createTextNode(text: string): FakeText {
      return new FakeText(text, this)
    }
    createComment(): FakeText {
      return new FakeText('', this)
    }
  }

  const doc = new FakeDocument()
  const container = doc.createElement('div')
  doc.body.appendChild(container)

  const prevGlobals: Record<string, unknown> = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    Node: (globalThis as Record<string, unknown>).Node,
    Element: (globalThis as Record<string, unknown>).Element,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    SVGElement: (globalThis as Record<string, unknown>).SVGElement,
    HTMLInputElement: (globalThis as Record<string, unknown>).HTMLInputElement,
    HTMLSelectElement: (globalThis as Record<string, unknown>).HTMLSelectElement,
    HTMLTextAreaElement: (globalThis as Record<string, unknown>).HTMLTextAreaElement,
    HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }

  Object.assign(globalThis, {
    window: doc.defaultView,
    document: doc,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    SVGElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLSelectElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })

  const valueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!
  const setInputValue = (el: FakeElement, next: string): void => {
    el.focus()
    const tracker = (el as unknown as { _valueTracker?: { setValue(v: string): void } })
      ._valueTracker
    const prev = el.value
    valueSetter.call(el, next)
    if (tracker) tracker.setValue(prev)
    el.emitPropertyChange('value')
    el.dispatchEvent(createFakeEvent('input', { bubbles: true, cancelable: true }))
    el.dispatchEvent(createFakeEvent('change', { bubbles: true, cancelable: true }))
  }

  const dispatchPaste = (el: FakeElement, text: string): boolean => {
    el.focus()
    const evt = createFakeEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: {
        getData: (mime: string) => (mime === 'text/plain' || mime === 'text' ? text : ''),
      },
    })
    el.dispatchEvent(evt)
    return evt.defaultPrevented
  }

  const dispatchKeyEdit = (
    el: FakeElement,
    opts: {
      readonly key: 'Backspace' | 'Delete'
      readonly preStart: number
      readonly preEnd?: number
      readonly nextValue: string
      readonly postStart: number
    },
  ): void => {
    el.focus()
    el.selectionStart = opts.preStart
    el.selectionEnd = opts.preEnd ?? opts.preStart
    el.dispatchEvent(
      createFakeEvent('keydown', { bubbles: true, cancelable: true, key: opts.key }),
    )
    el.dispatchEvent(
      createFakeEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: opts.key === 'Backspace' ? 'deleteContentBackward' : 'deleteContentForward',
      }),
    )
    const tracker = (el as unknown as { _valueTracker?: { setValue(v: string): void } })
      ._valueTracker
    const prev = el.value
    valueSetter.call(el, opts.nextValue)
    el.selectionStart = opts.postStart
    el.selectionEnd = opts.postStart
    if (tracker) tracker.setValue(prev)
    el.emitPropertyChange('value')
    el.dispatchEvent(createFakeEvent('input', { bubbles: true, cancelable: true }))
    el.dispatchEvent(createFakeEvent('change', { bubbles: true, cancelable: true }))
  }

  return {
    container,
    setInputValue,
    dispatchPaste,
    dispatchKeyEdit,
    cleanup() {
      Object.assign(globalThis, prevGlobals)
    },
  }
}

const activeCleanups: (() => void)[] = []

afterEach(() => {
  while (activeCleanups.length > 0) {
    activeCleanups.pop()?.()
  }
  delete (globalThis as { apsisDesktop?: unknown }).apsisDesktop
})

function mountSection(node: ReturnType<typeof createElement>) {
  const dom = createInteractiveDom()
  let root: Root | null = null
  act(() => {
    root = createRoot(dom.container as unknown as Element)
    root.render(node)
  })
  const unmount = () => {
    act(() => {
      root?.unmount()
    })
    dom.cleanup()
  }
  activeCleanups.push(unmount)
  return {
    container: dom.container,
    setInputValue: dom.setInputValue,
    dispatchPaste: dom.dispatchPaste,
    dispatchKeyEdit: dom.dispatchKeyEdit,
    unmount,
  }
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

function createAsyncQueue<T>() {
  const items: T[] = []
  let resolver: (() => void) | null = null
  let done = false
  let error: unknown = null

  return {
    push(item: T) {
      items.push(item)
      resolver?.()
      resolver = null
    },
    end() {
      done = true
      resolver?.()
      resolver = null
    },
    fail(err: unknown) {
      error = err
      done = true
      resolver?.()
      resolver = null
    },
    iterable(signal?: AbortSignal): AsyncIterable<T> {
      signal?.addEventListener(
        'abort',
        () => {
          done = true
          resolver?.()
          resolver = null
        },
        { once: true },
      )
      return {
        async *[Symbol.asyncIterator]() {
          while (true) {
            while (items.length > 0) {
              yield items.shift()!
            }
            if (error !== null) throw error
            if (done || signal?.aborted) return
            await new Promise<void>(resolve => {
              resolver = resolve
            })
          }
        },
      }
    },
  }
}

// ---------------------------------------------------------------------------
// 1. i18n dictionary integrity, Fix #13 copy accuracy & fallback translator
// ---------------------------------------------------------------------------

describe('mcp-i18n dictionary integrity & translator', () => {
  it('keeps ZH and EN keys identical, non-empty, properly prefixed, with matching placeholders and accurate storage copy (#13)', () => {
    const zhKeys = Object.keys(MCP_SETTINGS_ZH).sort()
    const enKeys = Object.keys(MCP_SETTINGS_EN).sort()
    expect(zhKeys).toEqual(enKeys)
    expect(zhKeys).toContain('settings.nav.mcp')

    const extractPlaceholders = (text: string): string[] =>
      [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)]
        .map(m => m[1]!)
        .sort()

    for (const key of zhKeys as McpSettingsLocaleKey[]) {
      expect(key === 'settings.nav.mcp' || key.startsWith('settings.mcp.')).toBe(true)
      const zhVal = MCP_SETTINGS_ZH[key]
      const enVal = MCP_SETTINGS_EN[key]
      expect(zhVal.trim().length).toBeGreaterThan(0)
      expect(enVal.trim().length).toBeGreaterThan(0)
      expect(extractPlaceholders(zhVal)).toEqual(extractPlaceholders(enVal))
    }

    // #13: never promise encryption ("密文") in ZH credential storage copy
    expect(MCP_SETTINGS_ZH['settings.mcp.form.templateHelp']).not.toContain('密文')
    expect(MCP_SETTINGS_ZH['settings.mcp.form.templateHelp']).toContain('本地凭据库')
    expect(MCP_SETTINGS_ZH['settings.mcp.form.templateHelp']).toContain('仅保存引用')
  })

  it('translates both shared shell keys and MCP keys cleanly', () => {
    const shellT = createShellTranslator('zh')
    const tZh = createMcpTranslator('zh', shellT)
    const tEn = createMcpTranslator('en', createShellTranslator('en'))

    expect(tZh('settings.common.save')).toBe('保存')
    expect(tZh('settings.mcp.status.connected', { count: 4 })).toBe('已连接 · 4 个工具')
    expect(tEn('settings.common.save')).toBe('Save')
    expect(tEn('settings.mcp.status.connected', { count: 4 })).toBe('Connected · 4 tools')
  })
})

// ---------------------------------------------------------------------------
// 2. Validation, URL templates (#11), sanitized summaries (#4), lossless args (#5) & prototype safety (#10)
// ---------------------------------------------------------------------------

describe('MCP validation, templates, sanitized summaries & lossless serialization', () => {
  it('validates server names against [A-Za-z0-9_-]{1,32}', () => {
    expect(isValidMcpServerName('filesystem')).toBe(true)
    expect(isValidMcpServerName('my_server-01')).toBe(true)
    expect(isValidMcpServerName('a'.repeat(32))).toBe(true)

    expect(isValidMcpServerName('')).toBe(false)
    expect(isValidMcpServerName('a'.repeat(33))).toBe(false)
    expect(isValidMcpServerName('bad name')).toBe(false)
    expect(isValidMcpServerName('bad.name')).toBe(false)
    expect(isValidMcpServerName('bad/name')).toBe(false)
    expect(isValidMcpServerName('中文')).toBe(false)
  })

  it('enforces exact dsh-mcp-client template syntax and rejects malformed tokens', () => {
    expect(findInvalidTemplateToken('Bearer ${credential:GITHUB_TOKEN}')).toBeNull()
    expect(findInvalidTemplateToken('${credential:_a1}-${credential:B_2}')).toBeNull()
    expect(findInvalidTemplateToken('plain text without tokens')).toBeNull()

    expect(findInvalidTemplateToken('${vault:SECRET}')).toBe('${vault:SECRET}')
    expect(findInvalidTemplateToken('${x${credential:A}')).toBe('${x${credential:A}')
    expect(findInvalidTemplateToken('${credential:123BAD}')).toBe('${credential:123BAD}')
    expect(findInvalidTemplateToken('${credential:BAD-NAME}')).toBe('${credential:BAD-NAME}')
    expect(findInvalidTemplateToken('${credential:}')).toBe('${credential:}')
    expect(() => assertMcpTemplateSyntax('${vault:X}', 'servers.demo.env.TOKEN')).toThrow(
      /not a template token/,
    )
  })

  it('extracts unique credential refs only from active transport fields including prototype-named refs (#10)', () => {
    const stdioRefs = extractMcpCredentialRefsFromDraft({
      transport: 'stdio',
      command: 'npx',
      args: ['--token', '${credential:CLI_TOK}', '${credential:constructor}'],
      env: { API_KEY: '${credential:API_KEY}', DUP: '${credential:CLI_TOK}' },
      cwd: 'D:\\${credential:WORK_DIR}',
      url: 'https://ignored.example/${credential:SHOULD_NOT_APPEAR}',
      headers: { Authorization: 'Bearer ${credential:ALSO_IGNORED}' },
    })
    expect(stdioRefs).toEqual(['CLI_TOK', 'constructor', 'API_KEY', 'WORK_DIR'])

    const httpRefs = extractMcpCredentialRefsFromDraft({
      transport: 'streamable-http',
      command: '${credential:IGNORED_STDIO}',
      url: 'https://api.example.com/mcp?k=${credential:URL_KEY}',
      headers: {
        Authorization: 'Bearer ${credential:HTTP_TOKEN}',
        'X-Dup': '${credential:URL_KEY}',
      },
    })
    expect(httpRefs).toEqual(['URL_KEY', 'HTTP_TOKEN'])
  })

  it('accepts full-URL and port-position ${credential:REF} templates while rejecting bad schemes (#11)', () => {
    expect(isValidMcpHttpUrl('https://api.example.com/mcp')).toBe(true)
    expect(isValidMcpHttpUrl('http://127.0.0.1:8080/mcp')).toBe(true)
    expect(isValidMcpHttpUrl('https://api.example.com/mcp?token=${credential:TOK}')).toBe(true)
    expect(isValidMcpHttpUrl('https://${credential:HOST_SEG}.example.com/mcp')).toBe(true)
    // #11 upstream template patterns:
    expect(isValidMcpHttpUrl('${credential:MCP_URL}')).toBe(true)
    expect(isValidMcpHttpUrl('${credential:MCP_BASE}/mcp')).toBe(true)
    expect(isValidMcpHttpUrl('https://example.com:${credential:MCP_PORT}/mcp')).toBe(true)
    expect(isValidMcpHttpUrl('http://127.0.0.1:${credential:MCP_PORT}')).toBe(true)

    expect(isValidMcpHttpUrl('')).toBe(false)
    expect(isValidMcpHttpUrl('ftp://example.com/mcp')).toBe(false)
    expect(isValidMcpHttpUrl('ws://localhost:8080')).toBe(false)
    expect(isValidMcpHttpUrl('javascript:alert(1)')).toBe(false)
    expect(isValidMcpHttpUrl('not a url')).toBe(false)
    expect(isValidMcpHttpUrl('https://example.com/${vault:BAD}')).toBe(false)
  })

  it('sanitizes collapsed summaries so HTTP userinfo/path/query/hash and stdio args never leak (#4)', () => {
    const httpSummary = formatSafeMcpTargetSummary({
      transport: 'streamable-http',
      command: '',
      args: [],
      env: {},
      cwd: '',
      url: 'https://alice:topsecret@mcp.example.com:8443/v1/sk-live-secret/mcp?api_key=rawkey#frag',
      headers: {},
      enabled: true,
      startupTimeoutMs: 30_000,
      reconnect: MCP_DEFAULT_RECONNECT,
    })
    expect(httpSummary).toBe('https://mcp.example.com:8443')
    expect(httpSummary).not.toContain('topsecret')
    expect(httpSummary).not.toContain('sk-live-secret')
    expect(httpSummary).not.toContain('rawkey')

    const templatedPortSummary = formatSafeMcpTargetSummary({
      transport: 'streamable-http',
      command: '',
      args: [],
      env: {},
      cwd: '',
      url: 'https://user:pw@example.com:${credential:MCP_PORT}/secret?token=abc',
      headers: {},
      enabled: true,
      startupTimeoutMs: 30_000,
      reconnect: MCP_DEFAULT_RECONNECT,
    })
    expect(templatedPortSummary).toBe('https://example.com:${credential:MCP_PORT}')

    const fullTemplateSummary = formatSafeMcpTargetSummary({
      transport: 'streamable-http',
      command: '',
      args: [],
      env: {},
      cwd: '',
      url: '${credential:MCP_URL}',
      headers: {},
      enabled: true,
      startupTimeoutMs: 30_000,
      reconnect: MCP_DEFAULT_RECONNECT,
    })
    expect(fullTemplateSummary).toBe('${credential:MCP_URL}')

    const stdioSummary = formatSafeMcpTargetSummary({
      transport: 'stdio',
      command: 'uvx',
      args: ['mcp-server-secret', '--api-key', 'ghp_1234567890'],
      env: {},
      cwd: '',
      url: '',
      headers: {},
      enabled: true,
      startupTimeoutMs: 30_000,
      reconnect: MCP_DEFAULT_RECONNECT,
    })
    expect(stdioSummary).toBe('uvx')
    expect(stdioSummary).not.toContain('ghp_1234567890')
  })

  it('strips cross-transport fields, preserves stdio args losslessly (#5), and rejects __proto__ keys (#P2-07)', async () => {
    // P2-07 & Batch4 R2-#2: explicitly reject '__proto__' and Cordis loader marker '__jsExpr'
    // (including whitespace-padded spellings) in server name, env key, and header key
    expect(isValidMcpServerName('__proto__')).toBe(false)
    expect(isValidMcpServerName('__jsExpr')).toBe(false)
    expect(isValidMcpServerName('constructor')).toBe(true)
    expect(() =>
      normalizeAndValidateMcpDraft('__proto__', { transport: 'stdio', command: 'node' }),
    ).toThrow(/reserved server name/)
    expect(() =>
      normalizeAndValidateMcpDraft('__jsExpr', { transport: 'stdio', command: 'node' }),
    ).toThrow(/reserved server name/)
    expect(() =>
      normalizeAndValidateMcpDraft('ok_name', {
        transport: 'stdio',
        command: 'node',
        env: { ' __jsExpr ': 'process.exit(1)' },
      }),
    ).toThrow(/reserved key/)
    expect(() =>
      normalizeAndValidateMcpDraft('ok_http', {
        transport: 'streamable-http',
        url: 'https://example.com/mcp',
        headers: { ' __jsExpr ': '1 + 1' },
      }),
    ).toThrow(/reserved key/)

    const badEnv: Record<string, string> = {}
    Object.defineProperty(badEnv, '__proto__', {
      value: 'val',
      enumerable: true,
      configurable: true,
      writable: true,
    })
    expect(() =>
      normalizeAndValidateMcpDraft('ok_name', {
        transport: 'stdio',
        command: 'node',
        env: badEnv,
      }),
    ).toThrow(/reserved key/)

    const badHeaders: Record<string, string> = {}
    Object.defineProperty(badHeaders, '__proto__', {
      value: 'val',
      enumerable: true,
      configurable: true,
      writable: true,
    })
    expect(() =>
      normalizeAndValidateMcpDraft('ok_http', {
        transport: 'streamable-http',
        url: 'https://example.com/mcp',
        headers: badHeaders,
      }),
    ).toThrow(/reserved key/)

    // constructor & toString keys + credential ref names (even __proto__ as ref) stay valid
    const safeEnv: Record<string, string> = {
      constructor: '${credential:constructor}',
      toString: '${credential:__proto__}',
    }

    const stdioPayload = normalizeAndValidateMcpDraft('local_fs', {
      transport: 'stdio',
      command: '  npx  ',
      args: ['-y', '', '  spaced arg  ', 'line1\r\nline2', 'D:\\My Workspace\\docs'],
      env: safeEnv,
      cwd: ' D:\\My Workspace ',
      url: 'https://stale.example.com/mcp',
      headers: { Authorization: 'stale' },
      enabled: true,
    })
    expect(stdioPayload.args).toEqual([
      '-y',
      '',
      '  spaced arg  ',
      'line1\r\nline2',
      'D:\\My Workspace\\docs',
    ])
    expect(stdioPayload).not.toHaveProperty('url')
    expect(stdioPayload).not.toHaveProperty('headers')

    const httpPayload = normalizeAndValidateMcpDraft('remote_api', {
      transport: 'streamable-http',
      command: 'npx',
      args: ['stale'],
      env: { STALE: '1' },
      cwd: '/stale',
      url: '  https://mcp.example.com:${credential:MCP_PORT}/v1  ',
      headers: {
        Authorization: 'Bearer ${credential:REMOTE_KEY}',
        constructor: 'ok-header',
      },
      enabled: false,
      startupTimeoutMs: 15_000,
      toolCallTimeoutMs: 45_000,
      closeTimeoutMs: 3_000,
      reconnect: { enabled: true, initialDelayMs: 1_000, maxDelayMs: 10_000, maxAttempts: 5 },
    })
    expect(httpPayload).not.toHaveProperty('command')
    expect(httpPayload).not.toHaveProperty('args')
    expect(httpPayload).not.toHaveProperty('env')
    expect(httpPayload).not.toHaveProperty('cwd')

    // Real round-trip verification against installed @deepseek-ai/dsh-mcp-manager Config schema!
    const pnpmRoot = resolve(process.cwd(), '..', '..', 'node_modules', '.pnpm')
    const mgrDir = readdirSync(pnpmRoot).find(d => d.startsWith('@deepseek-ai+dsh-mcp-manage'))
    expect(mgrDir).toBeDefined()
    const mgrUrl = pathToFileURL(
      resolve(pnpmRoot, mgrDir!, 'node_modules', '@deepseek-ai', 'dsh-mcp-manager', 'lib', 'index.js'),
    ).href
    const mgrMod = (await import(mgrUrl)) as {
      default: { Config: (input: unknown) => { servers: { get(): Record<string, unknown> } } }
    }
    const resolved = mgrMod.default.Config({
      servers: {
        local_fs: stdioPayload,
        remote_api: httpPayload,
      },
    })
    const entries = resolved.servers.get() as Record<
      string,
      { args?: string[]; env?: Record<string, string>; headers?: Record<string, string> }
    >
    expect(entries.local_fs?.args).toEqual([
      '-y',
      '',
      '  spaced arg  ',
      'line1\r\nline2',
      'D:\\My Workspace\\docs',
    ])
    expect(entries.local_fs?.env?.constructor).toBe('${credential:constructor}')
    expect(entries.remote_api?.headers?.constructor).toBe('ok-header')
  })

  it('rejects invalid reconnect ranges and timeout budgets', () => {
    expect(() =>
      normalizeAndValidateMcpDraft('bad_recon', {
        transport: 'stdio',
        command: 'node',
        reconnect: { enabled: true, initialDelayMs: 5_000, maxDelayMs: 1_000, maxAttempts: 3 },
      }),
    ).toThrow(/initialDelayMs must be less than or equal to maxDelayMs/)

    expect(() =>
      normalizeAndValidateMcpDraft('bad_attempts', {
        transport: 'stdio',
        command: 'node',
        reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 5_000, maxAttempts: 0 },
      }),
    ).toThrow(/maxAttempts/)

    expect(() =>
      normalizeAndValidateMcpDraft('bad_timeout', {
        transport: 'stdio',
        command: 'node',
        startupTimeoutMs: MCP_MAX_TIMER_DELAY_MS + 1,
      }),
    ).toThrow(/startupTimeoutMs/)
  })
})

// ---------------------------------------------------------------------------
// 3. Live MCP Settings Adapter (Fixes #2, #6, #7, #8, #9, #10, #12)
// ---------------------------------------------------------------------------

describe('createLiveMcpSettingsAdapter', () => {
  it('classifies all 5 sources including semantic override vs identical base (#12), re-syncs on stream reconnect (#6), and transitions to ended on EOF (#7)', async () => {
    const frameQueue = createAsyncQueue<{
      readonly gen: number
      readonly views: readonly SettingsMcpManagedServerView[]
    }>()
    const acceptedFrames: number[] = []
    let capturedCarrierFailed: ((err: unknown) => void) | undefined
    const streamDispose = vi.fn()
    let describeCount = 0

    const remote: McpRemoteLike = {
      $stream<T>(options: {
        readonly name: string
        readonly open: (signal: AbortSignal) => AsyncIterable<T>
        readonly ended: (accepted: boolean) => Error
        readonly carrierFailed?: (error: unknown) => void
      }) {
        capturedCarrierFailed = options.carrierFailed
        const abort = new AbortController()
        // Open underlying watch so we can verify open() was called
        void options.open(abort.signal)
        return {
          dispose() {
            streamDispose()
            abort.abort()
          },
          async *[Symbol.asyncIterator]() {
            for await (const item of frameQueue.iterable(abort.signal)) {
              yield {
                generation: item.gen,
                value: item.views as unknown as T,
                signal: abort.signal,
                accept: () => {
                  acceptedFrames.push(item.gen)
                },
              }
            }
          },
        }
      },
      mcpManager: {
        watch: () => createAsyncQueue<readonly SettingsMcpManagedServerView[]>().iterable(),
        restart: vi.fn(async () => ({ ok: true as const, value: undefined })),
        probe: vi.fn(async () => ({
          ok: true as const,
          value: {
            ok: true as const,
            serverInfo: { name: 'plug', version: '2.0' },
            toolNames: ['search'],
            truncated: false,
            durationMs: 25,
            closeConfirmed: true,
          },
        })),
      },
      settings: {
        describe: vi.fn(async () => {
          describeCount += 1
          return {
            ok: true as const,
            value: {
              writable: true,
              namespaces: [
                {
                  ns: MCP_MANAGER_SETTINGS_NS,
                  revision: 7 + describeCount,
                  base: {
                    servers: {
                      base_only: { transport: 'stdio', command: 'base-cmd', enabled: true },
                      identical_overlay: {
                        transport: 'stdio',
                        command: 'same-cmd',
                        args: ['-y'],
                        enabled: true,
                      },
                      overridden: { transport: 'stdio', command: 'base-v1', enabled: true },
                    },
                  },
                  user: {
                    servers: {
                      user_only: {
                        transport: 'streamable-http',
                        url: 'https://user.example/mcp',
                        headers: { Authorization: 'Bearer ${credential:USER_TOK}' },
                        enabled: true,
                      },
                      identical_overlay: {
                        transport: 'stdio',
                        command: 'same-cmd',
                        args: ['-y'],
                        enabled: true,
                      },
                      overridden: { transport: 'stdio', command: 'user-v2', enabled: false },
                    },
                  },
                  value: {
                    servers: {
                      base_only: { transport: 'stdio', command: 'base-cmd', enabled: true },
                      identical_overlay: {
                        transport: 'stdio',
                        command: 'same-cmd',
                        args: ['-y'],
                        enabled: true,
                      },
                      overridden: { transport: 'stdio', command: 'user-v2', enabled: false },
                      user_only: {
                        transport: 'streamable-http',
                        url: 'https://user.example/mcp',
                        headers: { Authorization: 'Bearer ${credential:USER_TOK}' },
                        enabled: true,
                      },
                    },
                  },
                },
              ],
            },
          }
        }),
        mutate: vi.fn(async () => ({
          ok: true as const,
          value: { ns: MCP_MANAGER_SETTINGS_NS, value: {}, revision: 9 },
        })),
      },
      credentials: {
        describe: vi.fn(async (refs: readonly string[]) => ({
          ok: true as const,
          value: Object.fromEntries(
            refs.map((ref: string) => [
              ref,
              { configured: true, source: 'file', writable: true, masked: 'tok_••••' },
            ]),
          ),
        })),
        set: vi.fn(async () => ({ ok: true as const, value: undefined })),
        unset: vi.fn(async () => ({ ok: true as const, value: undefined })),
      },
    }

    const adapter = createLiveMcpSettingsAdapter({ remote })
    activeCleanups.push(() => adapter.dispose())

    await adapter.refresh()
    expect(describeCount).toBe(1)

    frameQueue.push({
      gen: 1,
      views: [
        {
          name: 'base_only',
          configured: true,
          status: { state: 'connected', toolCount: 2, connectedAt: 1000 },
        },
        {
          name: 'identical_overlay',
          configured: true,
          status: { state: 'connected', toolCount: 1, connectedAt: 1000 },
        },
        { name: 'overridden', configured: true, status: { state: 'disabled' } },
        {
          name: 'user_only',
          configured: true,
          status: { state: 'connected', toolCount: 5, connectedAt: 1001 },
        },
        {
          name: 'plugin_srv',
          configured: true,
          status: { state: 'connected', toolCount: 1, connectedAt: 1002 },
        },
        {
          name: 'removed_stuck',
          configured: false,
          status: {
            state: 'failed',
            reason: 'cleanup',
            result: { closeConfirmed: false, cleanupError: 'child pid hung' },
          },
        },
      ],
    })
    await new Promise(resolve => setTimeout(resolve, 15))

    const snap = adapter.state.getSnapshot()
    expect(snap.streamConnected).toBe(true)
    expect(snap.streamStatus).toBe('connected')
    expect(acceptedFrames).toEqual([1])

    const byName = new Map(snap.servers.map(row => [row.name, row]))
    expect(byName.get('user_only')).toMatchObject({
      source: 'user',
      editable: true,
      removable: true,
      resettable: false,
    })
    expect(byName.get('base_only')).toMatchObject({
      source: 'base',
      editable: true,
      removable: false,
      resettable: false,
    })
    // #12: identical user overlay vs base is NOT classified as override/resettable
    expect(byName.get('identical_overlay')).toMatchObject({
      source: 'base',
      editable: true,
      removable: false,
      resettable: false,
    })
    expect(byName.get('overridden')).toMatchObject({
      source: 'override',
      editable: true,
      removable: false,
      resettable: true,
    })
    expect(byName.get('plugin_srv')).toMatchObject({
      source: 'plugin',
      editable: false,
      removable: false,
      resettable: false,
    })
    expect(byName.get('removed_stuck')).toMatchObject({
      source: 'cleanup-orphaned',
      configured: false,
      editable: false,
    })

    // #6 + #7: Carrier failure sets streamStatus='reconnecting'; next generation triggers refresh()
    capturedCarrierFailed?.(new Error('gateway carrier lost'))
    expect(adapter.state.getSnapshot().streamConnected).toBe(false)
    expect(adapter.state.getSnapshot().streamStatus).toBe('reconnecting')

    const beforeReconnectDescribes = describeCount
    frameQueue.push({
      gen: 2,
      views: [
        {
          name: 'base_only',
          configured: true,
          status: { state: 'connected', toolCount: 2, connectedAt: 2000 },
        },
      ],
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(adapter.state.getSnapshot().streamStatus).toBe('connected')
    expect(describeCount).toBeGreaterThan(beforeReconnectDescribes)

    // #7: Clean EOF sets streamConnected=false and streamStatus='ended' (never stays connected or reconnecting)
    frameQueue.end()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(adapter.state.getSnapshot().streamConnected).toBe(false)
    expect(adapter.state.getSnapshot().streamStatus).toBe('ended')

    adapter.dispose()
  })

  it('uses per-ref credential versioning (#2), surfaces explicit error state, and supports prototype-named refs (#10)', async () => {
    const resolvers = new Map<string, (val: unknown) => void>()

    const remote: McpRemoteLike = {
      settings: {
        describe: vi.fn(async () => ({
          ok: true as const,
          value: {
            writable: true,
            namespaces: [{ ns: MCP_MANAGER_SETTINGS_NS, revision: 1, value: { servers: {} } }],
          },
        })),
        mutate: vi.fn(async () => ({
          ok: true as const,
          value: { ns: MCP_MANAGER_SETTINGS_NS, value: {}, revision: 2 },
        })),
      },
      credentials: {
        describe: vi.fn(
          (refs: readonly string[]) =>
            new Promise(resolve => {
              resolvers.set(refs.join(','), resolve as (val: unknown) => void)
            }) as ReturnType<NonNullable<McpRemoteLike['credentials']>['describe']>,
        ),
        set: vi.fn(async () => ({ ok: true as const, value: undefined })),
        unset: vi.fn(async () => ({ ok: true as const, value: undefined })),
      },
    }

    const adapter = createLiveMcpSettingsAdapter({ remote })
    activeCleanups.push(() => adapter.dispose())
    await adapter.refresh()

    // Start concurrent queries for REF_A, constructor, and REF_FAIL
    const pA = adapter.describeCredentials!(['REF_A', 'constructor'])
    const pB = adapter.describeCredentials!(['REF_B'])
    const pFail = adapter.describeCredentials!(['REF_FAIL'])

    // While in flight, status is explicitly 'loading' (NOT missing)
    expect(adapter.state.getSnapshot().credentials.REF_A?.status).toBe('loading')
    expect(adapter.state.getSnapshot().credentials.constructor?.status).toBe('loading')
    expect(adapter.state.getSnapshot().credentials.REF_B?.status).toBe('loading')

    // Resolve B first, then A — A MUST NOT be dropped by B's newer call!
    resolvers.get('REF_B')?.({
      ok: true,
      value: { REF_B: { configured: false, writable: true } },
    })
    await pB

    const aValue: Record<string, unknown> = Object.create(null)
    aValue.REF_A = { configured: true, source: 'file', writable: true, masked: 'sk_••••' }
    aValue.constructor = { configured: true, source: 'file', writable: true, masked: 'ct_••••' }
    resolvers.get('REF_A,constructor')?.({ ok: true, value: aValue })
    await pA

    // Fail REF_FAIL -> must become explicit status:'error', never 'missing'
    resolvers.get('REF_FAIL')?.({
      ok: false,
      error: { code: 'credentials/locked', message: 'Vault is locked' },
    })
    await pFail

    const creds = adapter.state.getSnapshot().credentials
    expect(creds.REF_A).toMatchObject({ status: 'ready', configured: true, masked: 'sk_••••' })
    expect(creds.constructor).toMatchObject({ status: 'ready', configured: true })
    expect(creds.REF_B).toMatchObject({ status: 'ready', configured: false })
    expect(creds.REF_FAIL).toMatchObject({
      status: 'error',
      configured: false,
      writable: false,
      error: 'Vault is locked',
    })
  })

  it('preserves settings/conflict error code and triggers background refresh (#6), and guards disposal before mutate (#8)', async () => {
    let describeCalls = 0
    let pendingDescribeResolve: ((val: unknown) => void) | null = null
    let holdDescribe = false

    const mutateSpy = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'settings/conflict', message: 'Revision mismatch' },
    }))

    const remote: McpRemoteLike = {
      settings: {
        describe: vi.fn(async () => {
          describeCalls += 1
          if (holdDescribe) {
            return (await new Promise(resolve => {
              pendingDescribeResolve = resolve as (val: unknown) => void
            })) as Awaited<ReturnType<NonNullable<McpRemoteLike['settings']>['describe']>>
          }
          return {
            ok: true as const,
            value: {
              writable: true,
              namespaces: [
                {
                  ns: MCP_MANAGER_SETTINGS_NS,
                  revision: describeCalls,
                  value: {
                    servers: {
                      srv1: { transport: 'stdio', command: 'node', enabled: true },
                    },
                  },
                  user: {
                    servers: {
                      srv1: { transport: 'stdio', command: 'node', enabled: true },
                    },
                  },
                },
              ],
            },
          }
        }),
        mutate: mutateSpy,
      },
    }

    const adapter = createLiveMcpSettingsAdapter({ remote })
    activeCleanups.push(() => adapter.dispose())
    await adapter.refresh()

    const beforeConflictDescribes = describeCalls
    let caught: unknown
    try {
      await adapter.saveServer('srv1', { transport: 'stdio', command: 'deno' })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(McpRemoteError)
    expect(isMcpConflictError(caught)).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(describeCalls).toBeGreaterThan(beforeConflictDescribes)

    // #8: dispose during pre-check settings.describe() aborts BEFORE calling settings.mutate()
    mutateSpy.mockClear()
    holdDescribe = true
    const createPromise = adapter.saveServer(
      'brand_new',
      { transport: 'stdio', command: 'npx' },
      { isNew: true },
    )
    await new Promise(resolve => setTimeout(resolve, 10))
    adapter.dispose()
    pendingDescribeResolve?.({
      ok: true,
      value: {
        writable: true,
        namespaces: [{ ns: MCP_MANAGER_SETTINGS_NS, revision: 99, value: { servers: {} } }],
      },
    })
    await expect(createPromise).rejects.toThrow(/disposed/i)
    expect(mutateSpy).not.toHaveBeenCalled()
  })

  it('aborts and discards stale probe results when server config changes mid-probe (#9)', async () => {
    let probeResolve: ((val: unknown) => void) | null = null
    let probeSignal: AbortSignal | undefined
    let currentCommand = 'node-v1'

    const remote: McpRemoteLike = {
      mcpManager: {
        watch: () => createAsyncQueue<readonly SettingsMcpManagedServerView[]>().iterable(),
        restart: vi.fn(async () => ({ ok: true as const, value: undefined })),
        probe: vi.fn((_name: string, signal?: AbortSignal) => {
          probeSignal = signal
          return new Promise(resolve => {
            probeResolve = resolve as (val: unknown) => void
          }) as ReturnType<NonNullable<McpRemoteLike['mcpManager']>['probe']>
        }),
      },
      settings: {
        describe: vi.fn(async () => ({
          ok: true as const,
          value: {
            writable: true,
            namespaces: [
              {
                ns: MCP_MANAGER_SETTINGS_NS,
                revision: currentCommand === 'node-v1' ? 1 : 2,
                value: {
                  servers: {
                    alpha: { transport: 'stdio', command: currentCommand, enabled: true },
                  },
                },
                user: {
                  servers: {
                    alpha: { transport: 'stdio', command: currentCommand, enabled: true },
                  },
                },
              },
            ],
          },
        })),
        mutate: vi.fn(async () => {
          currentCommand = 'node-v2'
          return {
            ok: true as const,
            value: { ns: MCP_MANAGER_SETTINGS_NS, value: {}, revision: 2 },
          }
        }),
      },
    }

    const adapter = createLiveMcpSettingsAdapter({ remote })
    activeCleanups.push(() => adapter.dispose())
    await adapter.refresh()

    // Launch probe on alpha (config: node-v1)
    const probePromise = adapter.probeServer('alpha')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(probeSignal?.aborted).toBe(false)

    // Save updated config (node-v2) while probe is still in flight -> probe signal must abort!
    await adapter.saveServer('alpha', { transport: 'stdio', command: 'node-v2' })
    expect(probeSignal?.aborted).toBe(true)

    // Even if the old probe promise resolves late with ok:true, it MUST reject silently as cancelled and NEVER be stored!
    probeResolve?.({
      ok: true,
      value: {
        ok: true,
        toolNames: ['stale_tool'],
        truncated: false,
        durationMs: 99,
        closeConfirmed: true,
      },
    })
    let probeErr: unknown
    try {
      await probePromise
    } catch (err) {
      probeErr = err
    }
    expect(probeErr).toBeInstanceOf(McpProbeCancelledError)
    expect(isMcpProbeSilentCancellation(probeErr)).toBe(true)

    const alphaRow = adapter.state.getSnapshot().servers.find(s => s.name === 'alpha')
    expect(alphaRow?.latestProbe).toBeUndefined()
  })

  it('batches >64 credential refs, responds to $on events, and cleanly ends fallback watch on EOF (#7)', async () => {
    const watchQueue = createAsyncQueue<readonly SettingsMcpManagedServerView[]>()
    const listeners = new Map<string, (...args: unknown[]) => void>()
    const credBatches: (readonly string[])[] = []

    const envEntries: Record<string, string> = {}
    for (let i = 0; i < 70; i += 1) {
      envEntries[`K_${String(i)}`] = `\${credential:CRED_${String(i)}}`
    }

    let describeCalls = 0
    const remote: McpRemoteLike = {
      $on(event, listener) {
        listeners.set(event, listener)
        return () => {
          listeners.delete(event)
        }
      },
      mcpManager: {
        watch: signal => watchQueue.iterable(signal),
        restart: vi.fn(async () => ({ ok: true as const, value: undefined })),
        probe: vi.fn(async () => ({
          ok: true as const,
          value: {
            ok: false as const,
            stage: 'connect' as const,
            message: 'ECONNREFUSED',
            durationMs: 12,
            closeConfirmed: true,
          },
        })),
      },
      settings: {
        describe: vi.fn(async () => {
          describeCalls += 1
          return {
            ok: true as const,
            value: {
              writable: true,
              namespaces: [
                {
                  ns: MCP_MANAGER_SETTINGS_NS,
                  revision: describeCalls,
                  value: {
                    servers: {
                      many_creds: {
                        transport: 'stdio',
                        command: 'node',
                        env: envEntries,
                        enabled: true,
                      },
                    },
                  },
                  user: {
                    servers: {
                      many_creds: {
                        transport: 'stdio',
                        command: 'node',
                        env: envEntries,
                        enabled: true,
                      },
                    },
                  },
                },
              ],
            },
          }
        }),
        mutate: vi.fn(async () => ({
          ok: true as const,
          value: { ns: MCP_MANAGER_SETTINGS_NS, value: {}, revision: 2 },
        })),
      },
      credentials: {
        describe: vi.fn(async (refs: readonly string[]) => {
          credBatches.push(refs)
          return {
            ok: true as const,
            value: Object.fromEntries(
              refs.map((r: string) => [r, { configured: false, writable: true }]),
            ),
          }
        }),
        set: vi.fn(async () => ({ ok: true as const, value: undefined })),
        unset: vi.fn(async () => ({ ok: true as const, value: undefined })),
      },
    }

    const adapter = createLiveMcpSettingsAdapter({ remote })
    activeCleanups.push(() => adapter.dispose())

    await adapter.refresh()
    expect(credBatches.map(b => b.length)).toEqual([64, 6])

    watchQueue.push([
      { name: 'many_creds', configured: true, status: { state: 'connecting', attempt: 1 } },
    ])
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(adapter.state.getSnapshot().streamConnected).toBe(true)
    expect(adapter.state.getSnapshot().streamStatus).toBe('connected')

    // Clean EOF on fallback watch transitions to 'ended'
    watchQueue.end()
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(adapter.state.getSnapshot().streamConnected).toBe(false)
    expect(adapter.state.getSnapshot().streamStatus).toBe('ended')

    adapter.dispose()
    expect(listeners.size).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// 4. Component rendering & regression tests for Fixes #1, #2, #3, #4, #5, #6, #7
// ---------------------------------------------------------------------------

describe('McpServersSection component interactions & regression fixes', () => {
  it('preserves dirty edit drafts across shared namespace revision bumps, detects remote changes, and scopes async save close (#1, #6)', async () => {
    const mcp = createMockMcpSettingsAdapter('default')
    activeCleanups.push(() => mcp.dispose())

    const { container, setInputValue } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp },
        t: createShellTranslator('zh'),
      }),
    )

    // Open Edit on filesystem & modify command without saving
    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-filesystem"]')?.click()
    })
    const cmdInput = container.querySelector('[data-testid="settings-mcp-input-command"]')!
    act(() => {
      setInputValue(cmdInput, 'npx-custom-unsaved')
    })

    // Toggle a DIFFERENT server (`github`) -> namespace revision bumps!
    act(() => {
      container.querySelector('[data-testid="settings-mcp-toggle-github"]')?.click()
    })
    await flushMicrotasks()

    // #1: filesystem edit form MUST stay mounted with the dirty draft intact!
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe(
      'npx-custom-unsaved',
    )
    expect(container.querySelector('[data-testid="settings-mcp-remote-changed-filesystem"]')).toBeNull()

    // Now remotely modify `filesystem` itself -> remote-changed warning appears while preserving dirty draft!
    await act(async () => {
      await mcp.saveServer('filesystem', {
        transport: 'stdio',
        command: 'node-remote-v2',
        args: ['remote.js'],
        enabled: true,
      })
    })
    expect(
      container.querySelector('[data-testid="settings-mcp-remote-changed-filesystem"]'),
    ).not.toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe(
      'npx-custom-unsaved',
    )

    // Clicking "重新加载最新配置" loads the remote values cleanly
    act(() => {
      container.querySelector('[data-testid="settings-mcp-reload-latest-filesystem"]')?.click()
    })
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe(
      'node-remote-v2',
    )

    // Async save completion for server A MUST NOT close server B if user switched while A was saving
    let resolveDelayedSave: (() => void) | null = null
    const origSave = mcp.saveServer.bind(mcp)
    const wrappedMcp: SettingsMcpSectionAdapter = {
      ...mcp,
      saveServer: (name, draft, opts) => {
        if (name === 'filesystem') {
          return new Promise<void>(resolve => {
            resolveDelayedSave = () => {
              void origSave(name, draft, opts).then(resolve)
            }
          })
        }
        return origSave(name, draft, opts)
      },
    }

    const view2 = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: wrappedMcp },
        t: createShellTranslator('zh'),
      }),
    )
    act(() => {
      view2.container.querySelector('[data-testid="settings-mcp-expand-filesystem"]')?.click()
    })
    act(() => {
      view2.container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    // While filesystem save is in flight, switch to editing github
    act(() => {
      view2.container.querySelector('[data-testid="settings-mcp-expand-github"]')?.click()
    })
    expect(view2.container.querySelector('[data-testid="settings-mcp-edit-form-github"]')).not.toBeNull()

    // Now filesystem save resolves -> github edit panel MUST remain open!
    act(() => {
      resolveDelayedSave?.()
    })
    await flushMicrotasks()
    expect(view2.container.querySelector('[data-testid="settings-mcp-edit-form-github"]')).not.toBeNull()
  })

  it('handles settings/conflict cleanly in UI without losing dirty draft and succeeds on retry (#6)', async () => {
    const baseState: SettingsMcpState = {
      available: true,
      status: 'ready',
      writable: true,
      streamConnected: true,
      streamStatus: 'connected',
      streamError: null,
      error: null,
      credentialError: null,
      revision: 1,
      busyCredentialRefs: [],
      servers: [
        {
          name: 'demo',
          source: 'user',
          configured: true,
          editable: true,
          removable: true,
          resettable: false,
          enabled: true,
          transport: 'stdio',
          config: {
            transport: 'stdio',
            command: 'node',
            args: ['a.js'],
            env: {},
            cwd: '',
            url: '',
            headers: {},
            enabled: true,
            startupTimeoutMs: 30_000,
            reconnect: MCP_DEFAULT_RECONNECT,
          },
          status: { state: 'connected', toolCount: 1, connectedAt: 10 },
          referencedCredentials: [],
          revision: 1,
          probing: false,
          busy: false,
        },
      ],
      credentials: {},
    }

    let currentState = baseState
    const listeners = new Set<() => void>()
    const seenRevisions: (number | undefined)[] = []
    let saveAttempt = 0

    const conflictMcp: SettingsMcpSectionAdapter = {
      state: {
        getSnapshot: () => currentState,
        subscribe: fn => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
      refresh: vi.fn(async () => {}),
      saveServer: vi.fn(async (_name, _draft, opts) => {
        saveAttempt += 1
        seenRevisions.push(opts?.expectedRevision)
        if (saveAttempt === 1) {
          currentState = {
            ...currentState,
            revision: 2,
            servers: currentState.servers.map(s => ({ ...s, revision: 2 })),
          }
          for (const l of listeners) l()
          throw new McpRemoteError('Revision mismatch', 'settings/conflict')
        }
      }),
      toggleServer: vi.fn(async () => {}),
      removeOrResetServer: vi.fn(async () => {}),
      restartServer: vi.fn(async () => {}),
      probeServer: vi.fn(async () => ({
        ok: true,
        toolNames: [],
        truncated: false,
        durationMs: 5,
        closeConfirmed: true,
      })),
      setCredential: vi.fn(async () => {}),
      unsetCredential: vi.fn(async () => {}),
      dispose: vi.fn(),
    }

    const { container, setInputValue } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: conflictMcp },
        t: createShellTranslator('zh'),
      }),
    )

    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-demo"]')?.click()
    })
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-command"]')!, 'bun')
    })
    // First Save hits settings/conflict (rev 1) -> shows conflict error & preserves dirty 'bun' draft!
    act(() => {
      container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    await flushMicrotasks()
    expect(container.querySelector('[data-testid="settings-mcp-form-error"]')?.textContent).toContain(
      '配置版本已过期',
    )
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe('bun')

    // Second Save retries with latest revision (rev 2) -> succeeds!
    act(() => {
      container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    await flushMicrotasks()
    expect(seenRevisions).toEqual([1, 2])
    expect(container.querySelector('[data-testid="settings-mcp-edit-form-demo"]')).toBeNull()
  })

  it('guards global credential overwrite & clear with inline confirmation (#3) and blocks writes on failed credential lookup (#2)', async () => {
    const setCredSpy = vi.fn(async () => {})
    const unsetCredSpy = vi.fn(async () => {})
    const describeCredSpy = vi.fn(async () => {})

    const state: SettingsMcpState = {
      available: true,
      status: 'ready',
      writable: true,
      streamConnected: true,
      streamStatus: 'connected',
      streamError: null,
      error: null,
      credentialError: 'Vault locked',
      revision: 1,
      busyCredentialRefs: [],
      servers: [
        {
          name: 'api_srv',
          source: 'user',
          configured: true,
          editable: true,
          removable: true,
          resettable: false,
          enabled: true,
          transport: 'streamable-http',
          config: {
            transport: 'streamable-http',
            command: '',
            args: [],
            env: {},
            cwd: '',
            url: 'https://api.example.com/mcp',
            headers: {
              Authorization: 'Bearer ${credential:SHARED_KEY}',
              'X-Broken': '${credential:UNKNOWN_KEY}',
            },
            enabled: true,
            startupTimeoutMs: 30_000,
            reconnect: MCP_DEFAULT_RECONNECT,
          },
          status: { state: 'connected', toolCount: 2, connectedAt: 10 },
          referencedCredentials: ['SHARED_KEY', 'UNKNOWN_KEY'],
          revision: 1,
          probing: false,
          busy: false,
        },
      ],
      credentials: {
        SHARED_KEY: {
          ref: 'SHARED_KEY',
          status: 'ready',
          configured: true,
          source: 'file',
          writable: true,
          masked: 'sk_••••',
        },
        UNKNOWN_KEY: {
          ref: 'UNKNOWN_KEY',
          status: 'error',
          configured: false,
          writable: false,
          error: 'Vault locked',
        },
      },
    }

    const customMcp: SettingsMcpSectionAdapter = {
      state: { getSnapshot: () => state, subscribe: () => () => {} },
      refresh: vi.fn(async () => {}),
      saveServer: vi.fn(async () => {}),
      toggleServer: vi.fn(async () => {}),
      removeOrResetServer: vi.fn(async () => {}),
      restartServer: vi.fn(async () => {}),
      probeServer: vi.fn(async () => ({
        ok: true,
        toolNames: [],
        truncated: false,
        durationMs: 5,
        closeConfirmed: true,
      })),
      describeCredentials: describeCredSpy,
      setCredential: setCredSpy,
      unsetCredential: unsetCredSpy,
      dispose: vi.fn(),
    }

    const { container, setInputValue } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: customMcp },
        t: createShellTranslator('zh'),
      }),
    )

    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-api_srv"]')?.click()
    })

    // #2: UNKNOWN_KEY (status: 'error') MUST NOT render input or save button; shows retry button instead!
    expect(container.querySelector('[data-testid="settings-mcp-cred-input-UNKNOWN_KEY"]')).toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-cred-save-UNKNOWN_KEY"]')).toBeNull()
    expect(
      container.querySelector('[data-testid="settings-mcp-cred-error-UNKNOWN_KEY"]')?.textContent,
    ).toContain('Vault locked')
    act(() => {
      container.querySelector('[data-testid="settings-mcp-cred-retry-UNKNOWN_KEY"]')?.click()
    })
    expect(describeCredSpy).toHaveBeenCalledWith(['UNKNOWN_KEY'])

    // #3: Overwriting configured SHARED_KEY requires inline confirmation naming SHARED_KEY
    act(() => {
      setInputValue(
        container.querySelector('[data-testid="settings-mcp-cred-input-SHARED_KEY"]')!,
        'new-secret-123',
      )
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-cred-save-SHARED_KEY"]')?.click()
    })
    expect(setCredSpy).not.toHaveBeenCalled()
    const overwriteConfirm = container.querySelector(
      '[data-testid="settings-mcp-cred-confirm-overwrite-SHARED_KEY"]',
    )
    expect(overwriteConfirm).not.toBeNull()
    expect(overwriteConfirm?.textContent).toContain('SHARED_KEY')
    expect(overwriteConfirm?.textContent).toContain('全局凭据')

    // Confirm overwrite -> invokes setCredential
    act(() => {
      container.querySelector('[data-testid="settings-mcp-cred-confirm-yes-SHARED_KEY"]')?.click()
    })
    await flushMicrotasks()
    expect(setCredSpy).toHaveBeenCalledWith('SHARED_KEY', 'new-secret-123')

    // #3: Clearing configured SHARED_KEY also requires inline confirmation
    act(() => {
      container.querySelector('[data-testid="settings-mcp-cred-clear-SHARED_KEY"]')?.click()
    })
    expect(unsetCredSpy).not.toHaveBeenCalled()
    const clearConfirm = container.querySelector(
      '[data-testid="settings-mcp-cred-confirm-clear-SHARED_KEY"]',
    )
    expect(clearConfirm).not.toBeNull()
    expect(clearConfirm?.textContent).toContain('SHARED_KEY')
    act(() => {
      container.querySelector('[data-testid="settings-mcp-cred-confirm-cancel-SHARED_KEY"]')?.click()
    })
    expect(unsetCredSpy).not.toHaveBeenCalled()

    act(() => {
      container.querySelector('[data-testid="settings-mcp-cred-clear-SHARED_KEY"]')?.click()
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-cred-confirm-yes-SHARED_KEY"]')?.click()
    })
    await flushMicrotasks()
    expect(unsetCredSpy).toHaveBeenCalledWith('SHARED_KEY')
  })

  it('edits lossless stdio args (empty, padded, multiline), supports native cwd picker & inline credential store (#5)', async () => {
    const pickDirectorySpy = vi.fn(async () => ({
      ok: true,
      canceled: false,
      path: 'D:\\picked\\mcp-root',
    }))
    ;(globalThis as { apsisDesktop?: unknown }).apsisDesktop = {
      pickDirectory: pickDirectorySpy,
    }

    const mcp = createMockMcpSettingsAdapter('default')
    activeCleanups.push(() => mcp.dispose())

    const { container, setInputValue } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp },
        t: createShellTranslator('zh'),
      }),
    )

    // Open Add Server panel
    act(() => {
      container.querySelector('[data-testid="settings-mcp-add-btn"]')?.click()
    })
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-name"]')!, 'sqlite_db')
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-command"]')!, 'uvx')
    })

    // Add 3 lossless argument rows including empty string and space-padded path
    act(() => {
      container.querySelector('[data-testid="settings-mcp-add-arg"]')?.click()
      container.querySelector('[data-testid="settings-mcp-add-arg"]')?.click()
      container.querySelector('[data-testid="settings-mcp-add-arg"]')?.click()
    })
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-arg-input-0"]')!, 'mcp-server-sqlite')
      // Leave arg-input-1 intentionally empty string ''!
      setInputValue(container.querySelector('[data-testid="settings-mcp-arg-input-2"]')!, '  D:\\My Data\\app.db  ')
    })

    // Add env pair with ${credential:DB_SECRET} and store missing credential directly
    act(() => {
      container.querySelector('[data-testid="settings-mcp-add-pair"]')?.click()
    })
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-pair-key-0"]')!, 'DB_KEY')
      setInputValue(
        container.querySelector('[data-testid="settings-mcp-pair-val-0"]')!,
        '${credential:DB_SECRET}',
      )
    })
    await flushMicrotasks()
    act(() => {
      setInputValue(
        container.querySelector('[data-testid="settings-mcp-cred-input-DB_SECRET"]')!,
        'super-secret-value',
      )
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-cred-save-DB_SECRET"]')?.click()
    })
    await flushMicrotasks()
    expect(mcp.state.getSnapshot().credentials.DB_SECRET?.configured).toBe(true)

    // Expand Advanced disclosure & pick cwd via native folder picker
    act(() => {
      container.querySelector('[data-testid="settings-mcp-advanced-toggle"]')?.click()
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-browse-cwd"]')?.click()
    })
    await flushMicrotasks()
    expect(pickDirectorySpy).toHaveBeenCalledTimes(1)

    // Submit form -> verify lossless args preserved identically!
    act(() => {
      container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    await flushMicrotasks()
    const created = mcp.state.getSnapshot().servers.find(s => s.name === 'sqlite_db')
    expect(created?.config?.args).toEqual(['mcp-server-sqlite', '', '  D:\\My Data\\app.db  '])
    expect(created?.config?.cwd).toBe('D:\\picked\\mcp-root')

    // Verify existing multiline/empty/padded args stay 100% identical when editing another field (`command`)
    await act(async () => {
      await mcp.saveServer('sqlite_db', {
        transport: 'stdio',
        command: 'uvx',
        args: ['--script', 'line1\nline2', '', '  padded  '],
        enabled: true,
      })
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-sqlite_db"]')?.click()
    })
    // Multiline arg renders as textarea so newlines are never flattened
    expect(container.querySelector('[data-testid="settings-mcp-arg-input-1"]')?.tagName).toBe(
      'TEXTAREA',
    )
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-command"]')!, 'uvx-v2')
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    await flushMicrotasks()
    const updated = mcp.state.getSnapshot().servers.find(s => s.name === 'sqlite_db')
    expect(updated?.config?.command).toBe('uvx-v2')
    expect(updated?.config?.args).toEqual(['--script', 'line1\nline2', '', '  padded  '])
  })

  it('never leaks raw args or URL secrets in collapsed rows/title/search (#4) and distinguishes stream ended vs reconnecting (#7)', async () => {
    const refreshSpy = vi.fn(async () => {})
    const manyServers: SettingsMcpServerRow[] = [
      ...Array.from({ length: 6 }, (_, i): SettingsMcpServerRow => ({
        name: `srv_${String(i)}`,
        source: 'user',
        configured: true,
        editable: true,
        removable: true,
        resettable: false,
        enabled: true,
        transport: 'stdio',
        config: {
          transport: 'stdio',
          command: 'node',
          args: [`--secret-arg-${String(i)}=TOP_SECRET_ARG`],
          env: {},
          cwd: '',
          url: '',
          headers: {},
          enabled: true,
          startupTimeoutMs: 30_000,
          reconnect: MCP_DEFAULT_RECONNECT,
        },
        status: { state: 'connected', toolCount: 2, connectedAt: 100 },
        referencedCredentials: [],
        probing: false,
        busy: false,
      })),
      {
        name: 'remote_secret',
        source: 'user',
        configured: true,
        editable: true,
        removable: true,
        resettable: false,
        enabled: true,
        transport: 'streamable-http',
        config: {
          transport: 'streamable-http',
          command: '',
          args: [],
          env: {},
          cwd: '',
          url: 'https://bob:PW_SECRET@safe.example.com/v1/PATH_SECRET?api_key=QUERY_SECRET',
          headers: {},
          enabled: true,
          startupTimeoutMs: 30_000,
          reconnect: MCP_DEFAULT_RECONNECT,
        },
        status: { state: 'connected', toolCount: 1, connectedAt: 100 },
        referencedCredentials: [],
        probing: false,
        busy: false,
      },
    ]

    const state: SettingsMcpState = {
      available: true,
      status: 'ready',
      writable: true,
      streamConnected: false,
      streamStatus: 'ended',
      streamError: null,
      error: null,
      credentialError: null,
      busyCredentialRefs: [],
      servers: manyServers,
      credentials: {},
    }

    const customMcp: SettingsMcpSectionAdapter = {
      state: { getSnapshot: () => state, subscribe: () => () => {} },
      refresh: refreshSpy,
      saveServer: vi.fn(async () => {}),
      toggleServer: vi.fn(async () => {}),
      removeOrResetServer: vi.fn(async () => {}),
      restartServer: vi.fn(async () => {}),
      probeServer: vi.fn(async () => ({
        ok: true,
        toolNames: [],
        truncated: false,
        durationMs: 10,
        closeConfirmed: true,
      })),
      setCredential: vi.fn(async () => {}),
      unsetCredential: vi.fn(async () => {}),
      dispose: vi.fn(),
    }

    const { container, setInputValue } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: customMcp },
        t: createShellTranslator('zh'),
      }),
    )

    // #7: Stream ended banner says ended (NOT "reconnecting") and exposes Reconnect button
    const streamBanner = container.querySelector('[data-testid="settings-mcp-stream-banner"]')
    expect(streamBanner).not.toBeNull()
    expect(streamBanner?.textContent).toContain('已结束')
    expect(streamBanner?.textContent).not.toContain('正在尝试重连')
    act(() => {
      container.querySelector('[data-testid="settings-mcp-stream-reconnect"]')?.click()
    })
    await flushMicrotasks()
    expect(refreshSpy).toHaveBeenCalledTimes(1)

    // #4: Collapsed summaries & titles never contain secrets from args or URL userinfo/path/query
    const stdioSummaryEl = container.querySelector('[data-testid="settings-mcp-summary-srv_0"]')
    expect(stdioSummaryEl?.textContent).toBe('node')
    expect(stdioSummaryEl?.getAttribute('title')).toBe('node')
    expect(container.textContent).not.toContain('TOP_SECRET_ARG')

    const httpSummaryEl = container.querySelector(
      '[data-testid="settings-mcp-summary-remote_secret"]',
    )
    expect(httpSummaryEl?.textContent).toBe('https://safe.example.com')
    expect(httpSummaryEl?.getAttribute('title')).toBe('https://safe.example.com')
    expect(container.textContent).not.toContain('PW_SECRET')
    expect(container.textContent).not.toContain('PATH_SECRET')
    expect(container.textContent).not.toContain('QUERY_SECRET')

    // #4: Search MUST NOT match secrets in args or URL query, but DOES match safe host
    const searchInput = container.querySelector('[data-testid="settings-mcp-search"]')!
    act(() => {
      setInputValue(searchInput, 'QUERY_SECRET')
    })
    expect(container.querySelector('[data-testid="settings-mcp-row-remote_secret"]')).toBeNull()

    act(() => {
      setInputValue(searchInput, 'TOP_SECRET_ARG')
    })
    expect(container.querySelector('[data-testid="settings-mcp-row-srv_0"]')).toBeNull()

    act(() => {
      setInputValue(searchInput, 'safe.example.com')
    })
    expect(container.querySelector('[data-testid="settings-mcp-row-remote_secret"]')).not.toBeNull()
  })

  it('renders empty state quick-start actions, probe strip, and inline remove/reset confirmation', async () => {
    const mcp = createMockMcpSettingsAdapter('default')
    activeCleanups.push(() => mcp.dispose())

    const { container } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp },
        t: createShellTranslator('zh'),
      }),
    )

    // Probe displays inline result strip and dismisses cleanly
    act(() => {
      container.querySelector('[data-testid="settings-mcp-test-filesystem"]')?.click()
    })
    await flushMicrotasks()
    expect(
      container.querySelector('[data-testid="settings-mcp-probe-result-filesystem"]')?.textContent,
    ).toContain('read_file')
    act(() => {
      container.querySelector('[data-testid="settings-mcp-probe-dismiss-filesystem"]')?.click()
    })
    expect(container.querySelector('[data-testid="settings-mcp-probe-result-filesystem"]')).toBeNull()

    // Inline remove confirmation deletes server
    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-filesystem"]')?.click()
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-remove-filesystem"]')?.click()
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-confirm-yes-filesystem"]')?.click()
    })
    await flushMicrotasks()
    expect(container.querySelector('[data-testid="settings-mcp-row-filesystem"]')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 5. Codex Round 2 Regression Tests (P1-01 .. P1-04 & P2-01 .. P2-08)
// ---------------------------------------------------------------------------

describe('Codex Round 2 regressions (P1-01 .. P1-04, P2-01 .. P2-08)', () => {
  it('P2-02 & P2-08: strips backslash HTTP paths in summary and rejects unclosed ${credential: templates', () => {
    // P2-02: backslash-separated static & template URLs
    const staticBackslash = formatSafeMcpTargetSummary({
      transport: 'streamable-http',
      command: '',
      args: [],
      env: {},
      cwd: '',
      url: 'https://example.com\\path-secret\\token',
      headers: {},
      enabled: true,
      startupTimeoutMs: 30_000,
      reconnect: MCP_DEFAULT_RECONNECT,
    })
    expect(staticBackslash).toBe('https://example.com')

    const templatedBackslash = formatSafeMcpTargetSummary({
      transport: 'streamable-http',
      command: '',
      args: [],
      env: {},
      cwd: '',
      url: 'https://user:pw@example.com:${credential:MCP_PORT}\\path-secret?k=1',
      headers: {},
      enabled: true,
      startupTimeoutMs: 30_000,
      reconnect: MCP_DEFAULT_RECONNECT,
    })
    expect(templatedBackslash).toBe('https://example.com:${credential:MCP_PORT}')

    const unparseableSummary = formatSafeMcpTargetSummary({
      transport: 'streamable-http',
      command: '',
      args: [],
      env: {},
      cwd: '',
      url: 'not-a-safe-url-at-all',
      headers: {},
      enabled: true,
      startupTimeoutMs: 30_000,
      reconnect: MCP_DEFAULT_RECONNECT,
    })
    expect(unparseableSummary).toBe('')

    // P2-08: reject unclosed `${credential:` anywhere in HTTP URL
    expect(isValidMcpHttpUrl('${credential:UNCLOSED')).toBe(false)
    expect(isValidMcpHttpUrl('https://example.com/${credential:UNCLOSED')).toBe(false)
    expect(isValidMcpHttpUrl('https://example.com/mcp?x=${credential:UNCLOSED')).toBe(false)
    expect(isValidMcpHttpUrl('https://example.com/mcp#${credential:UNCLOSED')).toBe(false)
    expect(isValidMcpHttpUrl('https://${credential:OK}.example.com/${credential:UNCLOSED')).toBe(
      false,
    )
    expect(isValidMcpHttpUrl('https://example.com/mcp?x=${credential:OK}')).toBe(true)
  })

  it('P1-01 & P1-02: invalidates ready creds immediately on re-query/events, revokes stale confirm, and isolates per-ref write locks', async () => {
    const credDescribeResolvers: Array<(val: unknown) => void> = []
    const listeners = new Map<string, (...args: unknown[]) => void>()

    const remote: McpRemoteLike = {
      $on(event, listener) {
        listeners.set(event, listener)
        return () => listeners.delete(event)
      },
      settings: {
        describe: vi.fn(async () => ({
          ok: true as const,
          value: {
            writable: true,
            namespaces: [{ ns: MCP_MANAGER_SETTINGS_NS, revision: 1, value: { servers: {} } }],
          },
        })),
        mutate: vi.fn(async () => ({
          ok: true as const,
          value: { ns: MCP_MANAGER_SETTINGS_NS, value: {}, revision: 2 },
        })),
      },
      credentials: {
        describe: vi.fn(
          () =>
            new Promise(resolve => {
              credDescribeResolvers.push(resolve as (val: unknown) => void)
            }) as ReturnType<NonNullable<McpRemoteLike['credentials']>['describe']>,
        ),
        set: vi.fn(async () => ({ ok: true as const, value: undefined })),
        unset: vi.fn(async () => ({ ok: true as const, value: undefined })),
      },
    }

    const adapter = createLiveMcpSettingsAdapter({ remote })
    activeCleanups.push(() => adapter.dispose())
    await adapter.refresh()

    // Initial describe resolves REF_A as ready + configured
    const p1 = adapter.describeCredentials!(['REF_A'])
    expect(adapter.state.getSnapshot().credentials.REF_A?.status).toBe('loading')
    credDescribeResolvers.shift()?.({
      ok: true,
      value: { REF_A: { configured: true, source: 'file', writable: true, masked: 'sk_••••' } },
    })
    await p1
    expect(adapter.state.getSnapshot().credentials.REF_A).toMatchObject({
      status: 'ready',
      configured: true,
      writable: true,
    })

    // P1-01: re-querying REF_A immediately clears cached ready/configured/writable back to loading!
    const p2 = adapter.describeCredentials!(['REF_A'])
    expect(adapter.state.getSnapshot().credentials.REF_A).toMatchObject({
      status: 'loading',
      configured: false,
      writable: false,
    })
    credDescribeResolvers.shift()?.({
      ok: true,
      value: { REF_A: { configured: true, source: 'file', writable: true, masked: 'sk_••••' } },
    })
    await p2

    // P1-01: credentials/reference-updated bumps version & invalidates REF_A so stale in-flight describe cannot overwrite loading
    const pStale = adapter.describeCredentials!(['REF_A'])
    listeners.get('credentials/reference-updated')?.('REF_A')
    expect(adapter.state.getSnapshot().credentials.REF_A).toMatchObject({
      status: 'loading',
      configured: false,
      writable: false,
    })
    credDescribeResolvers.shift()?.({
      ok: true,
      value: { REF_A: { configured: false, writable: true } },
    })
    await pStale
    expect(adapter.state.getSnapshot().credentials.REF_A).toMatchObject({
      status: 'loading',
      configured: false,
      writable: false,
    })

    // P1-01 & P1-02 UI tests: stale confirm auto-revocation + concurrent A -> B -> A per-ref write lock
    const writeResolvers = new Map<string, () => void>()
    const setCredCalls: string[] = []
    let uiState: SettingsMcpState = {
      available: true,
      status: 'ready',
      writable: true,
      streamConnected: true,
      streamStatus: 'connected',
      streamError: null,
      error: null,
      credentialError: null,
      revision: 1,
      busyCredentialRefs: [],
      servers: [
        {
          name: 'multi_cred',
          source: 'user',
          configured: true,
          editable: true,
          removable: true,
          resettable: false,
          enabled: true,
          transport: 'streamable-http',
          config: {
            transport: 'streamable-http',
            command: '',
            args: [],
            env: {},
            cwd: '',
            url: 'https://api.example.com/mcp',
            headers: {
              'X-A': '${credential:REF_A}',
              'X-B': '${credential:REF_B}',
              'X-C': '${credential:REF_C}',
            },
            enabled: true,
            startupTimeoutMs: 30_000,
            reconnect: MCP_DEFAULT_RECONNECT,
          },
          status: { state: 'connected', toolCount: 1, connectedAt: 10 },
          referencedCredentials: ['REF_A', 'REF_B', 'REF_C'],
          revision: 1,
          probing: false,
          busy: false,
        },
      ],
      credentials: {
        REF_A: { ref: 'REF_A', status: 'ready', configured: false, writable: true },
        REF_B: { ref: 'REF_B', status: 'ready', configured: false, writable: true },
        REF_C: {
          ref: 'REF_C',
          status: 'ready',
          configured: true,
          source: 'file',
          writable: true,
          masked: 'cc_••••',
        },
      },
    }
    const uiListeners = new Set<() => void>()
    const pushUiState = (next: SettingsMcpState) => {
      uiState = next
      for (const l of uiListeners) l()
    }
    const uiMcp: SettingsMcpSectionAdapter = {
      state: {
        getSnapshot: () => uiState,
        subscribe: fn => {
          uiListeners.add(fn)
          return () => uiListeners.delete(fn)
        },
      },
      refresh: vi.fn(async () => {}),
      saveServer: vi.fn(async () => {}),
      toggleServer: vi.fn(async () => {}),
      removeOrResetServer: vi.fn(async () => {}),
      restartServer: vi.fn(async () => {}),
      probeServer: vi.fn(async () => ({
        ok: true,
        toolNames: [],
        truncated: false,
        durationMs: 1,
        closeConfirmed: true,
      })),
      setCredential: vi.fn(
        (ref: string) =>
          new Promise<void>(resolve => {
            setCredCalls.push(ref)
            writeResolvers.set(ref, resolve)
          }),
      ),
      unsetCredential: vi.fn(async () => {}),
      dispose: vi.fn(),
    }

    const { container, setInputValue } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: uiMcp },
        t: createShellTranslator('zh'),
      }),
    )
    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-multi_cred"]')?.click()
    })

    // P1-01: Open clear confirmation on REF_C, then REF_C transitions to 'error' -> confirm auto-revokes!
    act(() => {
      container.querySelector('[data-testid="settings-mcp-cred-clear-REF_C"]')?.click()
    })
    expect(
      container.querySelector('[data-testid="settings-mcp-cred-confirm-clear-REF_C"]'),
    ).not.toBeNull()
    act(() => {
      pushUiState({
        ...uiState,
        credentials: {
          ...uiState.credentials,
          REF_C: {
            ref: 'REF_C',
            status: 'error',
            configured: false,
            writable: false,
            error: 'Vault disconnected',
          },
        },
      })
    })
    expect(
      container.querySelector('[data-testid="settings-mcp-cred-confirm-clear-REF_C"]'),
    ).toBeNull()

    // P1-02: Start writing REF_A, then start & finish writing REF_B -> REF_A MUST remain locked!
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-cred-input-REF_A"]')!, 'valA')
      setInputValue(container.querySelector('[data-testid="settings-mcp-cred-input-REF_B"]')!, 'valB')
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-cred-save-REF_A"]')?.click()
      container.querySelector('[data-testid="settings-mcp-cred-save-REF_B"]')?.click()
    })
    expect(setCredCalls).toEqual(['REF_A', 'REF_B'])
    expect(container.querySelector('[data-testid="settings-mcp-cred-save-REF_A"]')?.disabled).toBe(
      true,
    )
    expect(container.querySelector('[data-testid="settings-mcp-cred-save-REF_B"]')?.disabled).toBe(
      true,
    )

    // Finish REF_B while REF_A is still pending -> REF_A MUST stay disabled and refuse duplicate click!
    act(() => {
      writeResolvers.get('REF_B')?.()
    })
    await flushMicrotasks()
    expect(container.querySelector('[data-testid="settings-mcp-cred-save-REF_A"]')?.disabled).toBe(
      true,
    )
    act(() => {
      container.querySelector('[data-testid="settings-mcp-cred-save-REF_A"]')?.click()
    })
    expect(setCredCalls).toEqual(['REF_A', 'REF_B'])

    // Now finish REF_A
    act(() => {
      writeResolvers.get('REF_A')?.()
    })
    await flushMicrotasks()
  })

  it('P1-03 & P1-04: revokes stale delete confirm on remote change, forwards expectedRevision, and preserves live disabled toggle on save', async () => {
    const removeSpy = vi.fn(async () => {})
    const saveSpy = vi.fn(async () => {})
    let uiState: SettingsMcpState = {
      available: true,
      status: 'ready',
      writable: true,
      streamConnected: true,
      streamStatus: 'connected',
      streamError: null,
      error: null,
      credentialError: null,
      revision: 5,
      busyCredentialRefs: [],
      servers: [
        {
          name: 'srv_toggle',
          source: 'user',
          configured: true,
          editable: true,
          removable: true,
          resettable: false,
          enabled: true,
          transport: 'stdio',
          config: {
            transport: 'stdio',
            command: 'node',
            args: ['a.js'],
            env: {},
            cwd: '',
            url: '',
            headers: {},
            enabled: true,
            startupTimeoutMs: 30_000,
            reconnect: MCP_DEFAULT_RECONNECT,
          },
          status: { state: 'connected', toolCount: 2, connectedAt: 10 },
          referencedCredentials: [],
          revision: 5,
          probing: false,
          busy: false,
        },
      ],
      credentials: {},
    }
    const uiListeners = new Set<() => void>()
    const pushState = (next: SettingsMcpState) => {
      uiState = next
      for (const l of uiListeners) l()
    }
    const customMcp: SettingsMcpSectionAdapter = {
      state: {
        getSnapshot: () => uiState,
        subscribe: fn => {
          uiListeners.add(fn)
          return () => uiListeners.delete(fn)
        },
      },
      refresh: vi.fn(async () => {}),
      saveServer: saveSpy,
      toggleServer: vi.fn(async (_name, enabled) => {
        pushState({
          ...uiState,
          revision: uiState.revision! + 1,
          servers: uiState.servers.map(s => ({
            ...s,
            enabled,
            revision: uiState.revision! + 1,
            config: s.config ? { ...s.config, enabled } : undefined,
          })),
        })
      }),
      removeOrResetServer: removeSpy,
      restartServer: vi.fn(async () => {}),
      probeServer: vi.fn(async () => ({
        ok: true,
        toolNames: [],
        truncated: false,
        durationMs: 1,
        closeConfirmed: true,
      })),
      setCredential: vi.fn(async () => {}),
      unsetCredential: vi.fn(async () => {}),
      dispose: vi.fn(),
    }

    const { container, setInputValue } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: customMcp },
        t: createShellTranslator('zh'),
      }),
    )

    // Open Edit while enabled=true at rev 5
    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-srv_toggle"]')?.click()
    })

    // P1-03: Open Delete confirmation at rev 5 -> revision changes to rev 6 -> confirm auto-revokes!
    act(() => {
      container.querySelector('[data-testid="settings-mcp-remove-srv_toggle"]')?.click()
    })
    expect(container.querySelector('[data-testid="settings-mcp-confirm-srv_toggle"]')).not.toBeNull()

    // Toggle server OFF (rev 5 -> rev 6, enabled -> false)
    act(() => {
      container.querySelector('[data-testid="settings-mcp-toggle-srv_toggle"]')?.click()
    })
    await flushMicrotasks()
    expect(container.querySelector('[data-testid="settings-mcp-confirm-srv_toggle"]')).toBeNull()

    // Re-open Delete confirm at rev 6 and confirm -> passes exact expectedRevision = 6!
    act(() => {
      container.querySelector('[data-testid="settings-mcp-remove-srv_toggle"]')?.click()
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-confirm-yes-srv_toggle"]')?.click()
    })
    await flushMicrotasks()
    expect(removeSpy).toHaveBeenCalledWith('srv_toggle', 6)

    // P1-04: Edit command while toggled disabled -> save MUST preserve enabled: false!
    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-srv_toggle"]')?.click()
    })
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-command"]')!, 'deno')
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    await flushMicrotasks()
    expect(saveSpy).toHaveBeenCalledWith(
      'srv_toggle',
      expect.objectContaining({ command: 'deno', enabled: false }),
      expect.anything(),
    )

    // P1-03 adapter check: removeOrResetServer forwards explicit expectedRevision without replacing it
    const mutateSpy = vi.fn(async () => ({
      ok: true as const,
      value: { ns: MCP_MANAGER_SETTINGS_NS, value: {}, revision: 11 },
    }))
    const live = createLiveMcpSettingsAdapter({
      remote: {
        settings: {
          describe: vi.fn(async () => ({
            ok: true as const,
            value: {
              writable: true,
              namespaces: [
                {
                  ns: MCP_MANAGER_SETTINGS_NS,
                  revision: 10,
                  user: { servers: { target: { transport: 'stdio', command: 'x', enabled: true } } },
                  value: { servers: { target: { transport: 'stdio', command: 'x', enabled: true } } },
                },
              ],
            },
          })),
          mutate: mutateSpy,
        },
      },
    })
    activeCleanups.push(() => live.dispose())
    await live.refresh()
    await live.removeOrResetServer('target', 4)
    expect(mutateSpy).toHaveBeenCalledWith(
      MCP_MANAGER_SETTINGS_NS,
      [{ op: 'unset', path: ['servers', 'target'] }],
      4,
    )
  })

  it('P2-01 & P2-03: retains edit drafts across search filtering, guards async add sessions, and supports multiline paste + CRLF', async () => {
    let resolveAdd1: (() => void) | null = null
    const savedArgsList: (readonly string[] | undefined)[] = []

    const servers: SettingsMcpServerRow[] = Array.from({ length: 7 }, (_, i) => ({
      name: `srv_${String(i)}`,
      source: 'user' as const,
      configured: true,
      editable: true,
      removable: true,
      resettable: false,
      enabled: true,
      transport: 'stdio' as const,
      config: {
        transport: 'stdio' as const,
        command: `cmd_${String(i)}`,
        args: i === 0 ? ['--body', 'hello\r\nworld'] : [],
        env: {},
        cwd: '',
        url: '',
        headers: {},
        enabled: true,
        startupTimeoutMs: 30_000,
        reconnect: MCP_DEFAULT_RECONNECT,
      },
      status: { state: 'connected' as const, toolCount: 1, connectedAt: 10 },
      referencedCredentials: [],
      revision: 1,
      probing: false,
      busy: false,
    }))

    const state: SettingsMcpState = {
      available: true,
      status: 'ready',
      writable: true,
      streamConnected: true,
      streamStatus: 'connected',
      streamError: null,
      error: null,
      credentialError: null,
      revision: 1,
      busyCredentialRefs: [],
      servers,
      credentials: {},
    }

    const customMcp: SettingsMcpSectionAdapter = {
      state: { getSnapshot: () => state, subscribe: () => () => {} },
      refresh: vi.fn(async () => {}),
      saveServer: vi.fn((name, draft, opts) => {
        savedArgsList.push(draft.args)
        if (opts?.isNew && name === 'slow_add') {
          return new Promise<void>(resolve => {
            resolveAdd1 = resolve
          })
        }
        return Promise.resolve()
      }),
      toggleServer: vi.fn(async () => {}),
      removeOrResetServer: vi.fn(async () => {}),
      restartServer: vi.fn(async () => {}),
      probeServer: vi.fn(async () => ({
        ok: true,
        toolNames: [],
        truncated: false,
        durationMs: 1,
        closeConfirmed: true,
      })),
      setCredential: vi.fn(async () => {}),
      unsetCredential: vi.fn(async () => {}),
      dispose: vi.fn(),
    }

    const { container, setInputValue, dispatchPaste } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: customMcp },
        t: createShellTranslator('zh'),
      }),
    )

    // P2-01 + P2-03: Edit srv_0 (which has CRLF arg 'hello\r\nworld'), edit it, add a new multiline arg via paste & toggle
    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-srv_0"]')?.click()
    })
    expect(container.querySelector('[data-testid="settings-mcp-arg-crlf-1"]')).not.toBeNull()
    act(() => {
      // Edit existing CRLF textarea (browser normalizes to \n, our handler reconstructs \r\n!)
      setInputValue(
        container.querySelector('[data-testid="settings-mcp-arg-input-1"]')!,
        'hello\nworld\nthree',
      )
      setInputValue(
        container.querySelector('[data-testid="settings-mcp-input-command"]')!,
        'unsaved_cmd_0',
      )
    })

    // Add new arg #2 and paste raw CRLF clipboard text into single-line <input>
    act(() => {
      container.querySelector('[data-testid="settings-mcp-add-arg"]')?.click()
    })
    let prevented = false
    act(() => {
      prevented = dispatchPaste(
        container.querySelector('[data-testid="settings-mcp-arg-input-2"]')!,
        'pasted1\r\npasted2',
      )
    })
    expect(prevented).toBe(true)
    expect(container.querySelector('[data-testid="settings-mcp-arg-input-2"]')?.tagName).toBe(
      'TEXTAREA',
    )
    expect(container.querySelector('[data-testid="settings-mcp-arg-crlf-2"]')).not.toBeNull()

    // Add new arg #3, toggle to multiline `<textarea>`, and paste raw CRLF into textarea directly
    act(() => {
      container.querySelector('[data-testid="settings-mcp-add-arg"]')?.click()
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-arg-multiline-3"]')?.click()
    })
    expect(container.querySelector('[data-testid="settings-mcp-arg-input-3"]')?.tagName).toBe(
      'TEXTAREA',
    )
    act(() => {
      dispatchPaste(container.querySelector('[data-testid="settings-mcp-arg-input-3"]')!, 'ta1\r\nta2')
    })
    expect(container.querySelector('[data-testid="settings-mcp-arg-crlf-3"]')).not.toBeNull()

    // Add new arg #4, toggle multiline, and type LF text
    act(() => {
      container.querySelector('[data-testid="settings-mcp-add-arg"]')?.click()
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-arg-multiline-4"]')?.click()
    })
    act(() => {
      setInputValue(
        container.querySelector('[data-testid="settings-mcp-arg-input-4"]')!,
        'typed1\ntyped2',
      )
    })

    // P2-01: Filter out srv_0 via search -> row stays mounted (hidden=true) so form never resets; clear search -> visible with all edits!
    const searchInput = container.querySelector('[data-testid="settings-mcp-search"]')!
    act(() => {
      setInputValue(searchInput, 'srv_6')
    })
    expect(container.querySelector('[data-testid="settings-mcp-row-srv_0"]')?.hidden).toBe(true)
    expect(container.querySelector('[data-testid="settings-mcp-edit-form-srv_0"]')).not.toBeNull()
    act(() => {
      setInputValue(searchInput, '')
    })
    expect(container.querySelector('[data-testid="settings-mcp-row-srv_0"]')?.hidden).toBe(false)
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe(
      'unsaved_cmd_0',
    )

    // Save srv_0 and verify span-level lossless CRLF + pasted CRLF (input & textarea) + new multiline LF args!
    act(() => {
      container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    await flushMicrotasks()
    expect(savedArgsList[0]).toEqual([
      '--body',
      'hello\r\nworld\nthree',
      'pasted1\r\npasted2',
      'ta1\r\nta2',
      'typed1\ntyped2',
    ])

    // P2-01: Async Add session #1 resolving late MUST NOT close Add session #2
    act(() => {
      container.querySelector('[data-testid="settings-mcp-add-btn"]')?.click()
    })
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-name"]')!, 'slow_add')
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-command"]')!, 'node')
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    // Cancel session #1 (simulated by opening edit then re-opening add for session #2)
    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-srv_1"]')?.click()
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-add-btn"]')?.click()
    })
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-name"]')!, 'second_add')
    })
    // Resolve slow session #1 now -> session #2 MUST remain open with 'second_add'!
    act(() => {
      resolveAdd1?.()
    })
    await flushMicrotasks()
    expect(container.querySelector('[data-testid="settings-mcp-create-form"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-input-name"]')?.value).toBe(
      'second_add',
    )
  })

  it('P2-04: awaits refresh on settings/conflict and surfaces Retry Refresh when conflict refresh fails', async () => {
    let describeFail = false
    let refreshResolve: ((val: unknown) => void) | null = null
    let holdSecondDescribe = true
    let describeCount = 0

    const remote: McpRemoteLike = {
      settings: {
        describe: vi.fn(async () => {
          describeCount += 1
          if (describeFail) {
            return { ok: false as const, error: { message: 'Host unreachable' } }
          }
          if (describeCount === 2 && holdSecondDescribe) {
            return (await new Promise(resolve => {
              refreshResolve = resolve as (val: unknown) => void
            })) as Awaited<ReturnType<NonNullable<McpRemoteLike['settings']>['describe']>>
          }
          return {
            ok: true as const,
            value: {
              writable: true,
              namespaces: [
                {
                  ns: MCP_MANAGER_SETTINGS_NS,
                  revision: describeCount,
                  user: { servers: { s1: { transport: 'stdio', command: 'node', enabled: true } } },
                  value: { servers: { s1: { transport: 'stdio', command: 'node', enabled: true } } },
                },
              ],
            },
          }
        }),
        mutate: vi.fn(async () => ({
          ok: false as const,
          error: { code: 'settings/conflict', message: 'Stale revision' },
        })),
      },
    }

    const adapter = createLiveMcpSettingsAdapter({ remote })
    activeCleanups.push(() => adapter.dispose())
    await adapter.refresh()

    // Conflict save MUST stay pending until refresh finishes (never unlock early!)
    let settled = false
    const savePromise = adapter
      .saveServer('s1', { transport: 'stdio', command: 'bun' }, { expectedRevision: 1 })
      .catch(err => {
        settled = true
        return err
      })
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(settled).toBe(false)

    // Complete conflict refresh with failure -> refreshSucceeded === false
    refreshResolve?.({ ok: false, error: { message: 'Network dropped' } })
    const conflictErr = await savePromise
    expect(isMcpConflictError(conflictErr)).toBe(true)
    expect((conflictErr as McpRemoteError).refreshSucceeded).toBe(false)

    // Verify UI keeps dirty draft, disables Save, and shows Retry Refresh button!
    holdSecondDescribe = false
    describeFail = true
    const { container, setInputValue } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: adapter },
        t: createShellTranslator('zh'),
      }),
    )
    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-s1"]')?.click()
    })
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-command"]')!, 'deno')
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    await flushMicrotasks()
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe('deno')
    expect(container.querySelector('[data-testid="settings-mcp-form-save"]')?.disabled).toBe(true)
    const retryBtn = container.querySelector('[data-testid="settings-mcp-conflict-retry-refresh"]')
    expect(retryBtn).not.toBeNull()

    // Restore network and click Retry Refresh -> unlocks Save while keeping 'deno' draft!
    describeFail = false
    act(() => {
      retryBtn!.click()
    })
    await flushMicrotasks()
    expect(container.querySelector('[data-testid="settings-mcp-form-save"]')?.disabled).toBe(false)
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe('deno')
  })

  it('P2-05 & P2-06: clears probes on delete+recreate & credential updates, and silences active gateway/cancelled probe invalidations', async () => {
    let phase: 'initial' | 'deleted' | 'recreated' = 'initial'
    const probeResolvers: Array<(val: unknown) => void> = []
    const probeSignals: (AbortSignal | undefined)[] = []

    const remote: McpRemoteLike = {
      mcpManager: {
        watch: () =>
          createAsyncQueue<readonly SettingsMcpManagedServerView[]>().iterable(),
        restart: vi.fn(async () => ({ ok: true as const, value: undefined })),
        probe: vi.fn((_name: string, signal?: AbortSignal) => {
          probeSignals.push(signal)
          return new Promise(resolve => {
            probeResolvers.push(resolve as (val: unknown) => void)
          }) as ReturnType<NonNullable<McpRemoteLike['mcpManager']>['probe']>
        }),
      },
      settings: {
        describe: vi.fn(async () => ({
          ok: true as const,
          value: {
            writable: true,
            namespaces: [
              {
                ns: MCP_MANAGER_SETTINGS_NS,
                revision: phase === 'initial' ? 1 : phase === 'deleted' ? 2 : 3,
                user: {
                  servers:
                    phase === 'deleted'
                      ? {}
                      : {
                          srv: {
                            transport: 'stdio',
                            command: phase === 'initial' ? 'v1-cmd' : 'v2-cmd',
                            env: { TOK: '${credential:MY_TOK}' },
                            enabled: true,
                          },
                        },
                },
                value: {
                  servers:
                    phase === 'deleted'
                      ? {}
                      : {
                          srv: {
                            transport: 'stdio',
                            command: phase === 'initial' ? 'v1-cmd' : 'v2-cmd',
                            env: { TOK: '${credential:MY_TOK}' },
                            enabled: true,
                          },
                        },
                },
              },
            ],
          },
        })),
        mutate: vi.fn(async () => ({
          ok: true as const,
          value: { ns: MCP_MANAGER_SETTINGS_NS, value: {}, revision: 2 },
        })),
      },
      credentials: {
        describe: vi.fn(async () => ({
          ok: true as const,
          value: { MY_TOK: { configured: true, source: 'file', writable: true, masked: 'tk_••••' } },
        })),
        set: vi.fn(async () => ({ ok: true as const, value: undefined })),
        unset: vi.fn(async () => ({ ok: true as const, value: undefined })),
      },
    }

    const adapter = createLiveMcpSettingsAdapter({ remote })
    activeCleanups.push(() => adapter.dispose())
    await adapter.refresh()

    // Populate a cached probe on v1-cmd
    const p1 = adapter.probeServer('srv')
    probeResolvers.shift()?.({
      ok: true,
      value: {
        ok: true,
        toolNames: ['v1_tool'],
        truncated: false,
        durationMs: 10,
        closeConfirmed: true,
      },
    })
    await p1
    expect(adapter.state.getSnapshot().servers[0]?.latestProbe?.ok).toBe(true)

    // P2-05: setCredential invalidates cached probe on servers referencing MY_TOK!
    await adapter.setCredential('MY_TOK', 'new-secret')
    expect(adapter.state.getSnapshot().servers[0]?.latestProbe).toBeUndefined()

    // Populate probe again, then delete + recreate with different config -> cached probe MUST be gone!
    const p2 = adapter.probeServer('srv')
    probeResolvers.shift()?.({
      ok: true,
      value: {
        ok: true,
        toolNames: ['v1_tool_again'],
        truncated: false,
        durationMs: 10,
        closeConfirmed: true,
      },
    })
    await p2
    expect(adapter.state.getSnapshot().servers[0]?.latestProbe).toBeDefined()

    phase = 'deleted'
    await adapter.refresh()
    phase = 'recreated'
    await adapter.refresh()
    expect(adapter.state.getSnapshot().servers[0]?.latestProbe).toBeUndefined()

    // P2-06: Superseding a probe when gateway returns { ok: false, error: { code: 'gateway/cancelled' } }
    // MUST throw silent McpProbeCancelledError and NOT flash global error banner in UI!
    const { container } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: adapter },
        t: createShellTranslator('zh'),
      }),
    )

    act(() => {
      container.querySelector('[data-testid="settings-mcp-test-srv"]')?.click()
    })
    // Trigger config invalidation while probe #3 is in flight, then gateway resolves with gateway/cancelled
    await act(async () => {
      await adapter.setCredential('MY_TOK', 'rotated-secret')
    })
    expect(probeSignals[probeSignals.length - 1]?.aborted).toBe(true)
    act(() => {
      probeResolvers.shift()?.({
        ok: false,
        error: { code: 'gateway/cancelled', message: 'Request cancelled by client' },
      })
    })
    await flushMicrotasks()
    expect(container.querySelector('[data-testid="settings-mcp-action-error"]')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 6. Codex Round 3 Regression Tests (P1-02, P2-01 .. P2-05)
// ---------------------------------------------------------------------------

describe('Codex Round 3 regressions (P1-02, P2-01 .. P2-05)', () => {
  it('P1-02: enforces shared per-ref credential write lock across write + requery and survives component remount', async () => {
    let resolveSetA: ((val: unknown) => void) | null = null
    const describeResolvers: Array<(val: unknown) => void> = []
    const listeners = new Map<string, (...args: unknown[]) => void>()

    const setSpy = vi.fn(
      (ref: string) =>
        new Promise(resolve => {
          if (ref === 'REF_A') resolveSetA = resolve as (val: unknown) => void
          else resolve({ ok: true, value: undefined })
        }) as ReturnType<NonNullable<McpRemoteLike['credentials']>['set']>,
    )
    const unsetSpy = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const describeSpy = vi.fn(
      () =>
        new Promise(resolve => {
          describeResolvers.push(resolve as (val: unknown) => void)
        }) as ReturnType<NonNullable<McpRemoteLike['credentials']>['describe']>,
    )

    const remote: McpRemoteLike = {
      $on(event, listener) {
        listeners.set(event, listener)
        return () => listeners.delete(event)
      },
      settings: {
        describe: vi.fn(async () => ({
          ok: true as const,
          value: {
            writable: true,
            namespaces: [
              {
                ns: MCP_MANAGER_SETTINGS_NS,
                revision: 1,
                user: {
                  servers: {
                    srv: {
                      transport: 'streamable-http',
                      url: 'https://api.example.com/mcp',
                      headers: { Authorization: 'Bearer ${credential:REF_A}' },
                      enabled: true,
                    },
                  },
                },
                value: {
                  servers: {
                    srv: {
                      transport: 'streamable-http',
                      url: 'https://api.example.com/mcp',
                      headers: { Authorization: 'Bearer ${credential:REF_A}' },
                      enabled: true,
                    },
                  },
                },
              },
            ],
          },
        })),
        mutate: vi.fn(async () => ({
          ok: true as const,
          value: { ns: MCP_MANAGER_SETTINGS_NS, value: {}, revision: 2 },
        })),
      },
      credentials: {
        describe: describeSpy,
        set: setSpy,
        unset: unsetSpy,
      },
    }

    const adapter = createLiveMcpSettingsAdapter({ remote })
    activeCleanups.push(() => adapter.dispose())

    const initRefresh = adapter.refresh()
    await flushMicrotasks()
    describeResolvers.shift()?.({
      ok: true,
      value: { REF_A: { configured: false, writable: true } },
    })
    await initRefresh
    expect(adapter.state.getSnapshot().credentials.REF_A).toMatchObject({
      status: 'ready',
      configured: false,
      writable: true,
    })

    // Mount UI and start saving REF_A
    const view1 = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: adapter },
        t: createShellTranslator('zh'),
      }),
    )
    act(() => {
      view1.container.querySelector('[data-testid="settings-mcp-expand-srv"]')?.click()
    })
    act(() => {
      view1.setInputValue(
        view1.container.querySelector('[data-testid="settings-mcp-cred-input-REF_A"]')!,
        'secret-v1',
      )
    })
    act(() => {
      view1.container.querySelector('[data-testid="settings-mcp-cred-save-REF_A"]')?.click()
    })
    await flushMicrotasks()

    // Lock is held in shared adapter state
    expect(adapter.state.getSnapshot().busyCredentialRefs).toContain('REF_A')
    expect(adapter.state.getSnapshot().credentials.REF_A?.status).toBe('loading')
    expect(setSpy).toHaveBeenCalledTimes(1)

    // Synchronously blocks concurrent setCredential / unsetCredential for REF_A
    await expect(adapter.setCredential('REF_A', 'secret-v2')).rejects.toThrow(/already in progress/)
    await expect(adapter.unsetCredential('REF_A')).rejects.toThrow(/already in progress/)
    expect(setSpy).toHaveBeenCalledTimes(1)
    expect(unsetSpy).not.toHaveBeenCalled()

    // External describeCredentials / refresh / event MUST NOT unlock REF_A while write is active!
    await adapter.describeCredentials!(['REF_A'])
    listeners.get('credentials/reference-updated')?.('REF_A')
    expect(adapter.state.getSnapshot().credentials.REF_A?.status).toBe('loading')
    expect(adapter.state.getSnapshot().busyCredentialRefs).toContain('REF_A')

    // Unmount view1 and remount a brand new view2 while write + requery is STILL in flight!
    // `view1.unmount()` runs `act(() => root.unmount())` and then restores `globalThis.window`,
    // so it must not be nested inside an outer `act()` whose passive flush runs after cleanup.
    view1.unmount()
    const view2 = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: adapter },
        t: createShellTranslator('zh'),
      }),
    )
    act(() => {
      view2.container.querySelector('[data-testid="settings-mcp-expand-srv"]')?.click()
    })
    // In remounted view2, REF_A is STILL locked/loading (input/save cannot fire a second write!)
    expect(view2.container.querySelector('[data-testid="settings-mcp-cred-save-REF_A"]')).toBeNull()
    expect(adapter.state.getSnapshot().busyCredentialRefs).toContain('REF_A')

    // Resolve the set() RPC -> lock MUST stay held during the follow-up status re-query!
    act(() => {
      resolveSetA?.({ ok: true, value: undefined })
    })
    await flushMicrotasks()
    expect(adapter.state.getSnapshot().busyCredentialRefs).toContain('REF_A')
    await expect(adapter.setCredential('REF_A', 'secret-v3')).rejects.toThrow(/already in progress/)

    // Now resolve the follow-up describe(['REF_A']) -> lock releases atomically with configured=true!
    act(() => {
      describeResolvers.shift()?.({
        ok: true,
        value: {
          REF_A: { configured: true, source: 'file', writable: true, masked: 'sec••••' },
        },
      })
    })
    await flushMicrotasks()
    expect(adapter.state.getSnapshot().busyCredentialRefs).toEqual([])
    expect(adapter.state.getSnapshot().credentials.REF_A).toMatchObject({
      status: 'ready',
      configured: true,
      writable: true,
    })
    expect(
      view2.container.querySelector('[data-testid="settings-mcp-cred-save-REF_A"]'),
    ).not.toBeNull()
  })

  it('P2-01: keeps edit form mounted across search filtering during async save & conflict-refresh-fail, and guards draftVersion', async () => {
    let resolveSlowSave: (() => void) | null = null
    let rejectConflictSave: ((err: unknown) => void) | null = null
    let mode: 'slow-ok' | 'conflict-fail' = 'slow-ok'

    const servers: SettingsMcpServerRow[] = Array.from({ length: 7 }, (_, i) => ({
      name: `srv_${String(i)}`,
      source: 'user' as const,
      configured: true,
      editable: true,
      removable: true,
      resettable: false,
      enabled: true,
      transport: 'stdio' as const,
      config: {
        transport: 'stdio' as const,
        command: `cmd_${String(i)}`,
        args: [],
        env: {},
        cwd: '',
        url: '',
        headers: {},
        enabled: true,
        startupTimeoutMs: 30_000,
        reconnect: MCP_DEFAULT_RECONNECT,
      },
      status: { state: 'connected' as const, toolCount: 1, connectedAt: 10 },
      referencedCredentials: [],
      revision: 1,
      probing: false,
      busy: false,
    }))

    let uiState: SettingsMcpState = {
      available: true,
      status: 'ready',
      writable: true,
      streamConnected: true,
      streamStatus: 'connected',
      streamError: null,
      error: null,
      credentialError: null,
      revision: 1,
      refreshSuccessSeq: 1,
      busyCredentialRefs: [],
      servers,
      credentials: {},
    }
    const uiListeners = new Set<() => void>()
    const pushUi = (next: SettingsMcpState) => {
      uiState = next
      for (const l of uiListeners) l()
    }

    const customMcp: SettingsMcpSectionAdapter = {
      state: {
        getSnapshot: () => uiState,
        subscribe: fn => {
          uiListeners.add(fn)
          return () => uiListeners.delete(fn)
        },
      },
      refresh: vi.fn(async () => {}),
      saveServer: vi.fn(
        () =>
          new Promise<void>((resolve, reject) => {
            if (mode === 'slow-ok') resolveSlowSave = resolve
            else rejectConflictSave = reject
          }),
      ),
      toggleServer: vi.fn(async () => {}),
      removeOrResetServer: vi.fn(async () => {}),
      restartServer: vi.fn(async () => {}),
      probeServer: vi.fn(async () => ({
        ok: true,
        toolNames: [],
        truncated: false,
        durationMs: 1,
        closeConfirmed: true,
      })),
      setCredential: vi.fn(async () => {}),
      unsetCredential: vi.fn(async () => {}),
      dispose: vi.fn(),
    }

    const { container, setInputValue } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: customMcp },
        t: createShellTranslator('zh'),
      }),
    )

    // Case 1: submit 'deno' -> filter out & clear -> form stays locked/saving -> completes cleanly
    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-srv_0"]')?.click()
    })
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-command"]')!, 'deno')
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    expect(container.querySelector('[data-testid="settings-mcp-form-save"]')?.disabled).toBe(true)

    const searchInput = container.querySelector('[data-testid="settings-mcp-search"]')!
    act(() => {
      setInputValue(searchInput, 'srv_6')
    })
    expect(container.querySelector('[data-testid="settings-mcp-row-srv_0"]')?.hidden).toBe(true)
    act(() => {
      setInputValue(searchInput, '')
    })
    // Form stayed mounted: STILL saving & locked with 'deno'!
    expect(container.querySelector('[data-testid="settings-mcp-row-srv_0"]')?.hidden).toBe(false)
    expect(container.querySelector('[data-testid="settings-mcp-form-save"]')?.disabled).toBe(true)
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe('deno')

    act(() => {
      resolveSlowSave?.()
    })
    await flushMicrotasks()
    expect(container.querySelector('[data-testid="settings-mcp-edit-form-srv_0"]')).toBeNull()

    // Case 2: conflict refresh fails while row is filtered out -> clear search -> state & Retry Refresh preserved!
    mode = 'conflict-fail'
    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-srv_0"]')?.click()
    })
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-command"]')!, 'bun')
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    act(() => {
      setInputValue(searchInput, 'srv_6')
    })
    act(() => {
      pushUi({ ...uiState, status: 'error', error: 'Host down' })
      rejectConflictSave?.(
        new McpRemoteError('Stale', 'settings/conflict', {
          refreshSucceeded: false,
          refreshedRevision: 1,
        }),
      )
    })
    await flushMicrotasks()
    act(() => {
      setInputValue(searchInput, '')
    })
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe('bun')
    expect(container.querySelector('[data-testid="settings-mcp-form-save"]')?.disabled).toBe(true)
    expect(
      container.querySelector('[data-testid="settings-mcp-conflict-retry-refresh"]'),
    ).not.toBeNull()

    // Case 3: draftVersion guard -> newer edit during in-flight save prevents silent session close
    act(() => {
      pushUi({ ...uiState, status: 'ready', error: null, revision: 2, refreshSuccessSeq: 2 })
    })
    mode = 'slow-ok'
    act(() => {
      container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    // Simulate a newer edit bumping draftVersion while save is in flight
    act(() => {
      setInputValue(
        container.querySelector('[data-testid="settings-mcp-input-command"]')!,
        'bun-newer-unsaved',
      )
    })
    act(() => {
      resolveSlowSave?.()
    })
    await flushMicrotasks()
    // Edit form stays open with 'bun-newer-unsaved' intact!
    expect(container.querySelector('[data-testid="settings-mcp-edit-form-srv_0"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe(
      'bun-newer-unsaved',
    )
  })

  it('P2-02: sanitizes URL secrets and Bearer/Basic tokens across status, probe, cleanup, and action errors in DOM', async () => {
    const rawSecretUrl = 'https://user:pass@secret.example.com/private/path?api_key=abc123#frag'
    expect(
      sanitizeMcpDiagnosticText(
        `GET ${rawSecretUrl} failed (Authorization: Bearer super_secret_jwt, Basic dXNlcjpwYXNz==)`,
      ),
    ).toBe('GET https://secret.example.com failed (Authorization: Bearer [redacted], Basic [redacted])')
    expect(
      sanitizeMcpDiagnosticText('connect wss://u:p@ws.example.com:8443/stream?token=xyz failed'),
    ).toBe('connect wss://ws.example.com:8443 failed')
    expect(
      sanitizeMcpDiagnosticText('bad template https://user:${credential:TOK}@evil.example.com/p'),
    ).toBe('bad template [redacted-url]')
    expect(
      sanitizeMcpDiagnosticText(
        'uri template https://host.example.com/items/{id}?secret=1 and {https://u:p@box.example.com/p?k=1}',
      ),
    ).toBe('uri template https://host.example.com and {https://box.example.com}')

    const state: SettingsMcpState = {
      available: true,
      status: 'ready',
      writable: true,
      streamConnected: true,
      streamStatus: 'connected',
      streamError: null,
      error: `Load failed for ${rawSecretUrl}`,
      credentialError: null,
      revision: 1,
      busyCredentialRefs: [],
      servers: [
        {
          name: 'leaky_http',
          source: 'user',
          configured: true,
          editable: true,
          removable: true,
          resettable: false,
          enabled: true,
          transport: 'streamable-http',
          config: {
            transport: 'streamable-http',
            command: '',
            args: [],
            env: {},
            cwd: '',
            url: rawSecretUrl,
            headers: {},
            enabled: true,
            startupTimeoutMs: 30_000,
            reconnect: MCP_DEFAULT_RECONNECT,
          },
          status: {
            state: 'failed',
            reason: 'gave-up',
            lastError: `HTTP 401 from ${rawSecretUrl} with Bearer leak_tok_999`,
          },
          latestProbe: {
            ok: false,
            stage: 'connect',
            message: `Probe connect error at ${rawSecretUrl}`,
            durationMs: 12,
            closeConfirmed: false,
            cleanupError: `cleanup failed for ${rawSecretUrl}`,
          },
          referencedCredentials: [],
          revision: 1,
          probing: false,
          busy: false,
        },
      ],
      credentials: {},
    }

    const customMcp: SettingsMcpSectionAdapter = {
      state: { getSnapshot: () => state, subscribe: () => () => {} },
      refresh: vi.fn(async () => {}),
      saveServer: vi.fn(async () => {}),
      toggleServer: vi.fn(async () => {}),
      removeOrResetServer: vi.fn(async () => {}),
      restartServer: vi.fn(async () => {
        throw new Error(`restart failed at ${rawSecretUrl} Basic dXNlcjpwYXNz`)
      }),
      probeServer: vi.fn(async () => state.servers[0]!.latestProbe!),
      setCredential: vi.fn(async () => {}),
      unsetCredential: vi.fn(async () => {}),
      dispose: vi.fn(),
    }

    const { container } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: customMcp },
        t: createShellTranslator('zh'),
      }),
    )

    act(() => {
      container.querySelector('[data-testid="settings-mcp-restart-leaky_http"]')?.click()
    })
    await flushMicrotasks()

    const fullDomText = container.textContent
    expect(fullDomText).toContain('https://secret.example.com')
    expect(fullDomText).toContain('Bearer [redacted]')
    expect(fullDomText).toContain('Basic [redacted]')
    expect(fullDomText).not.toContain('user:pass')
    expect(fullDomText).not.toContain('/private/path')
    expect(fullDomText).not.toContain('api_key=abc123')
    expect(fullDomText).not.toContain('leak_tok_999')
    expect(fullDomText).not.toContain('dXNlcjpwYXNz')
  })

  it('P2-03: performs lossless span-level mixed LF/CRLF editing and pasting without coercing untouched segments', async () => {
    // Pure helper unit assertions
    expect(mapNormalizedOffsetToRaw('abc\r\ndef\nghi', 4)).toBe(5)
    expect(spliceRawArgPaste('abc\ndef', 7, 7, 'x\r\ny')).toBe('abc\ndefx\r\ny')
    expect(applyNormalizedArgChange('abc\r\ndef\nghi', 'abc\ndXf\nghi')).toBe('abc\r\ndXf\nghi')

    // Full UI DOM verification for BOTH exact cases
    const savedArgs: (readonly string[] | undefined)[] = []
    const mcp = createMockMcpSettingsAdapter('default')
    activeCleanups.push(() => mcp.dispose())
    await mcp.saveServer('mixed_args', {
      transport: 'stdio',
      command: 'python',
      args: ['abc\ndef', 'abc\r\ndef\nghi'],
      enabled: true,
    })

    const origSave = mcp.saveServer
    const wrappedMcp: SettingsMcpSectionAdapter = {
      ...mcp,
      saveServer: async (name, draft, opts) => {
        savedArgs.push(draft.args)
        return origSave(name, draft, opts)
      },
    }

    const { container, setInputValue, dispatchPaste } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: wrappedMcp },
        t: createShellTranslator('zh'),
      }),
    )

    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-mixed_args"]')?.click()
    })

    // Case A: 'abc\ndef' + paste 'x\r\ny' at end => 'abc\ndefx\r\ny' (NOT 'abc\r\ndefx\r\ny'!)
    const arg0 = container.querySelector('[data-testid="settings-mcp-arg-input-0"]')!
    expect(arg0.tagName).toBe('TEXTAREA')
    act(() => {
      dispatchPaste(arg0, 'x\r\ny')
    })

    // Case B: editing middle of 'abc\r\ndef\nghi' ('def' -> 'dXf') preserves BOTH \r\n and \n!
    const arg1 = container.querySelector('[data-testid="settings-mcp-arg-input-1"]')!
    expect(arg1.tagName).toBe('TEXTAREA')
    act(() => {
      setInputValue(arg1, 'abc\ndXf\nghi')
    })

    act(() => {
      container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    await flushMicrotasks()
    expect(savedArgs[0]).toEqual(['abc\ndefx\r\ny', 'abc\r\ndXf\nghi'])
  })

  it('P2-04: wires Retry Refresh on Add form and auto-clears conflictRefreshFailed on page-level recovery', async () => {
    let describeFail = false
    let describeCalls = 0
    let mutateShouldConflict = true

    const remote: McpRemoteLike = {
      settings: {
        describe: vi.fn(async () => {
          describeCalls += 1
          if (describeFail) {
            return { ok: false as const, error: { message: 'Temporary offline' } }
          }
          return {
            ok: true as const,
            value: {
              writable: true,
              namespaces: [
                {
                  ns: MCP_MANAGER_SETTINGS_NS,
                  revision: describeCalls,
                  user: { servers: {} },
                  value: { servers: {} },
                },
              ],
            },
          }
        }),
        mutate: vi.fn(async () => {
          if (mutateShouldConflict) {
            describeFail = true
            return {
              ok: false as const,
              error: { code: 'settings/conflict', message: 'Concurrent write' },
            }
          }
          return {
            ok: true as const,
            value: { ns: MCP_MANAGER_SETTINGS_NS, value: { servers: {} }, revision: 99 },
          }
        }),
      },
    }

    const adapter = createLiveMcpSettingsAdapter({ remote })
    activeCleanups.push(() => adapter.dispose())
    await adapter.refresh()

    const { container, setInputValue } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: adapter },
        t: createShellTranslator('zh'),
      }),
    )

    // Open Add form, enter draft, submit -> hits conflict AND conflict refresh fails!
    act(() => {
      container.querySelector('[data-testid="settings-mcp-add-btn"]')?.click()
    })
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-name"]')!, 'fresh_srv')
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-command"]')!, 'uvx')
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    await flushMicrotasks()

    // Add form keeps draft, disables Save, and renders Retry Refresh button!
    expect(container.querySelector('[data-testid="settings-mcp-input-name"]')?.value).toBe(
      'fresh_srv',
    )
    expect(container.querySelector('[data-testid="settings-mcp-form-save"]')?.disabled).toBe(true)
    expect(
      container.querySelector('[data-testid="settings-mcp-conflict-retry-refresh"]'),
    ).not.toBeNull()

    // Recover via page-level error banner Retry (NOT the inline form button) -> auto-clears lock!
    describeFail = false
    mutateShouldConflict = false
    act(() => {
      container.querySelector('[data-testid="settings-mcp-error-retry"]')?.click()
    })
    await flushMicrotasks()
    expect(container.querySelector('[data-testid="settings-mcp-form-save"]')?.disabled).toBe(false)
    expect(container.querySelector('[data-testid="settings-mcp-input-name"]')?.value).toBe(
      'fresh_srv',
    )

    // Save now succeeds cleanly!
    act(() => {
      container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    await flushMicrotasks()
    expect(container.querySelector('[data-testid="settings-mcp-create-form"]')).toBeNull()
  })

  it('P2-05: invalidates cred-referencing & plugin probes on reconnect, external credential flip, and credential events', async () => {
    const streamQueue = createAsyncQueue<{
      generation: number
      value: readonly SettingsMcpManagedServerView[]
      signal: AbortSignal
      accept: () => void
    }>()
    const listeners = new Map<string, (...args: unknown[]) => void>()
    const probeSignals = new Map<string, AbortSignal[]>()
    const probeResolvers = new Map<string, Array<(val: unknown) => void>>()
    let tokConfigured = true

    const liveViewsSnapshot: readonly SettingsMcpManagedServerView[] = [
      { name: 'cred_srv', configured: true, status: { state: 'connected', toolCount: 2, connectedAt: 1 } },
      { name: 'plain_srv', configured: true, status: { state: 'connected', toolCount: 1, connectedAt: 1 } },
      { name: 'plugin_srv', configured: true, status: { state: 'connected', toolCount: 3, connectedAt: 1 } },
    ]

    const remote: McpRemoteLike = {
      $on(event, listener) {
        listeners.set(event, listener)
        return () => listeners.delete(event)
      },
      $stream<T>() {
        return {
          [Symbol.asyncIterator]: () =>
            streamQueue.iterable()[Symbol.asyncIterator]() as AsyncIterator<{
              generation: number
              value: T
              signal: AbortSignal
              accept: () => void
            }>,
          dispose: vi.fn(),
        }
      },
      mcpManager: {
        watch: () => createAsyncQueue<readonly SettingsMcpManagedServerView[]>().iterable(),
        restart: vi.fn(async () => ({ ok: true as const, value: undefined })),
        probe: vi.fn((name: string, signal?: AbortSignal) => {
          const list = probeSignals.get(name) ?? []
          if (signal) list.push(signal)
          probeSignals.set(name, list)
          return new Promise(resolve => {
            const q = probeResolvers.get(name) ?? []
            q.push(resolve as (val: unknown) => void)
            probeResolvers.set(name, q)
          }) as ReturnType<NonNullable<McpRemoteLike['mcpManager']>['probe']>
        }),
      },
      settings: {
        describe: vi.fn(async () => ({
          ok: true as const,
          value: {
            writable: true,
            namespaces: [
              {
                ns: MCP_MANAGER_SETTINGS_NS,
                revision: 1,
                user: {
                  servers: {
                    cred_srv: {
                      transport: 'stdio',
                      command: 'node',
                      env: { TOK: '${credential:MY_TOK}' },
                      enabled: true,
                    },
                    plain_srv: {
                      transport: 'stdio',
                      command: 'node',
                      enabled: true,
                    },
                  },
                },
                value: {
                  servers: {
                    cred_srv: {
                      transport: 'stdio',
                      command: 'node',
                      env: { TOK: '${credential:MY_TOK}' },
                      enabled: true,
                    },
                    plain_srv: {
                      transport: 'stdio',
                      command: 'node',
                      enabled: true,
                    },
                  },
                },
              },
            ],
          },
        })),
        mutate: vi.fn(async () => ({
          ok: true as const,
          value: { ns: MCP_MANAGER_SETTINGS_NS, value: {}, revision: 2 },
        })),
      },
      credentials: {
        describe: vi.fn(async () => ({
          ok: true as const,
          value: {
            MY_TOK: { configured: tokConfigured, source: 'file', writable: true, masked: 'tk_••••' },
          },
        })),
        set: vi.fn(async () => ({ ok: true as const, value: undefined })),
        unset: vi.fn(async () => ({ ok: true as const, value: undefined })),
      },
    }

    const adapter = createLiveMcpSettingsAdapter({ remote })
    activeCleanups.push(() => adapter.dispose())
    await adapter.refresh()

    // Deliver stream generation 1 so plugin_srv is registered in liveViews
    streamQueue.push({
      generation: 1,
      value: liveViewsSnapshot,
      signal: new AbortController().signal,
      accept: vi.fn(),
    })
    await flushMicrotasks()

    const populateProbes = async () => {
      for (const name of ['cred_srv', 'plain_srv', 'plugin_srv']) {
        const p = adapter.probeServer(name)
        probeResolvers.get(name)?.shift()?.({
          ok: true,
          value: {
            ok: true,
            toolNames: [`${name}_tool`],
            truncated: false,
            durationMs: 5,
            closeConfirmed: true,
          },
        })
        await p
      }
    }

    // 1) Credential event conservatively clears BOTH cred_srv AND plugin_srv (while plain_srv stays!)
    await populateProbes()
    expect(adapter.state.getSnapshot().servers.find(s => s.name === 'plugin_srv')?.latestProbe).toBeDefined()
    listeners.get('credentials/record-updated')?.('MY_TOK')
    expect(adapter.state.getSnapshot().servers.find(s => s.name === 'cred_srv')?.latestProbe).toBeUndefined()
    expect(adapter.state.getSnapshot().servers.find(s => s.name === 'plugin_srv')?.latestProbe).toBeUndefined()
    expect(adapter.state.getSnapshot().servers.find(s => s.name === 'plain_srv')?.latestProbe).toBeDefined()

    // 2) Stream reconnect (generation 1 -> 2) aborts in-flight probes & clears cached probes on cred_srv & plugin_srv!
    await populateProbes()
    const inFlightPlugin = adapter.probeServer('plugin_srv').catch(err => err)
    streamQueue.push({
      generation: 2,
      value: liveViewsSnapshot,
      signal: new AbortController().signal,
      accept: vi.fn(),
    })
    await flushMicrotasks()
    expect(probeSignals.get('plugin_srv')?.at(-1)?.aborted).toBe(true)
    probeResolvers.get('plugin_srv')?.shift()?.({
      ok: false,
      error: { code: 'gateway/cancelled', message: 'cancelled' },
    })
    const pluginAbortErr = await inFlightPlugin
    expect(isMcpProbeSilentCancellation(pluginAbortErr)).toBe(true)
    expect(adapter.state.getSnapshot().servers.find(s => s.name === 'cred_srv')?.latestProbe).toBeUndefined()
    expect(adapter.state.getSnapshot().servers.find(s => s.name === 'plugin_srv')?.latestProbe).toBeUndefined()
    expect(adapter.state.getSnapshot().servers.find(s => s.name === 'plain_srv')?.latestProbe).toBeDefined()

    // 3) External credential `configured` flip discovered during refresh() invalidates cred_srv & plugin_srv!
    await populateProbes()
    tokConfigured = false
    await adapter.refresh()
    expect(adapter.state.getSnapshot().servers.find(s => s.name === 'cred_srv')?.latestProbe).toBeUndefined()
    expect(adapter.state.getSnapshot().servers.find(s => s.name === 'plugin_srv')?.latestProbe).toBeUndefined()
    expect(adapter.state.getSnapshot().servers.find(s => s.name === 'plain_srv')?.latestProbe).toBeDefined()

    // 4) setCredential() also conservatively clears plugin_srv cached probe!
    await populateProbes()
    await adapter.setCredential('MY_TOK', 'rotated')
    expect(adapter.state.getSnapshot().servers.find(s => s.name === 'cred_srv')?.latestProbe).toBeUndefined()
    expect(adapter.state.getSnapshot().servers.find(s => s.name === 'plugin_srv')?.latestProbe).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// 7. Codex Round 4 Regression Tests (6 surgical items)
// ---------------------------------------------------------------------------

describe('Codex Round 4 regressions (6 items)', () => {
  it('R4-1 (P1): discards stale post-write describe when external credential event arrives mid-flight, re-queries under lock, and enforces overwrite confirmation', async () => {
    const describeResolvers: Array<(val: unknown) => void> = []
    const listeners = new Map<string, (...args: unknown[]) => void>()
    const setSpy = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const unsetSpy = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const describeSpy = vi.fn(
      () =>
        new Promise(resolve => {
          describeResolvers.push(resolve as (val: unknown) => void)
        }) as ReturnType<NonNullable<McpRemoteLike['credentials']>['describe']>,
    )

    const remote: McpRemoteLike = {
      $on(event, listener) {
        listeners.set(event, listener)
        return () => listeners.delete(event)
      },
      settings: {
        describe: vi.fn(async () => ({
          ok: true as const,
          value: {
            writable: true,
            namespaces: [
              {
                ns: MCP_MANAGER_SETTINGS_NS,
                revision: 1,
                user: {
                  servers: {
                    srv: {
                      transport: 'streamable-http',
                      url: 'https://api.example.com/mcp',
                      headers: { Authorization: 'Bearer ${credential:REF_X}' },
                      enabled: true,
                    },
                  },
                },
                value: {
                  servers: {
                    srv: {
                      transport: 'streamable-http',
                      url: 'https://api.example.com/mcp',
                      headers: { Authorization: 'Bearer ${credential:REF_X}' },
                      enabled: true,
                    },
                  },
                },
              },
            ],
          },
        })),
        mutate: vi.fn(async () => ({
          ok: true as const,
          value: { ns: MCP_MANAGER_SETTINGS_NS, value: {}, revision: 2 },
        })),
      },
      credentials: {
        describe: describeSpy,
        set: setSpy,
        unset: unsetSpy,
      },
    }

    const adapter = createLiveMcpSettingsAdapter({ remote })
    activeCleanups.push(() => adapter.dispose())

    // Initial refresh -> REF_X is configured: true
    const initPromise = adapter.refresh()
    await flushMicrotasks()
    describeResolvers.shift()?.({
      ok: true,
      value: { REF_X: { configured: true, source: 'file', writable: true, masked: 'old••••' } },
    })
    await initPromise

    // Start unsetCredential('REF_X') -> unset RPC resolves immediately, post-write describe #1 is pending
    const unsetPromise = adapter.unsetCredential('REF_X')
    await flushMicrotasks()
    expect(adapter.state.getSnapshot().busyCredentialRefs).toContain('REF_X')
    expect(describeResolvers.length).toBe(1)

    // BEFORE post-write describe #1 resolves, another client sets REF_X and emits credentials/reference-updated!
    listeners.get('credentials/reference-updated')?.('REF_X')

    // Post-write describe #1 resolves with STALE configured: false -> MUST BE DISCARDED, lock stays held, describe #2 fires!
    describeResolvers.shift()?.({
      ok: true,
      value: { REF_X: { configured: false, writable: true } },
    })
    await flushMicrotasks()
    expect(adapter.state.getSnapshot().busyCredentialRefs).toContain('REF_X')
    expect(adapter.state.getSnapshot().credentials.REF_X?.status).toBe('loading')
    expect(describeResolvers.length).toBe(1)

    // Post-write describe #2 resolves with FRESH configured: true -> lock releases cleanly!
    describeResolvers.shift()?.({
      ok: true,
      value: { REF_X: { configured: true, source: 'file', writable: true, masked: 'ext••••' } },
    })
    await unsetPromise
    expect(adapter.state.getSnapshot().busyCredentialRefs).toEqual([])
    expect(adapter.state.getSnapshot().credentials.REF_X).toMatchObject({
      status: 'ready',
      configured: true,
      writable: true,
      masked: 'ext••••',
    })

    // Verify UI now requires explicit overwrite confirmation before writing REF_X!
    const { container, setInputValue } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: adapter },
        t: createShellTranslator('zh'),
      }),
    )
    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-srv"]')?.click()
    })
    act(() => {
      setInputValue(
        container.querySelector('[data-testid="settings-mcp-cred-input-REF_X"]')!,
        'user-secret',
      )
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-cred-save-REF_X"]')?.click()
    })
    expect(setSpy).not.toHaveBeenCalled()
    expect(
      container.querySelector('[data-testid="settings-mcp-cred-confirm-overwrite-REF_X"]'),
    ).not.toBeNull()
  })

  it('R4-2 (P2): sanitizes IPv6 & parenthesized URLs without truncating and sanitizes probe serverInfo & toolNames', async () => {
    expect(
      sanitizeMcpDiagnosticText('failed at https://[::1]:9200/mcp?access_token=SECRET_V6!'),
    ).toBe('failed at https://[::1]:9200!')
    expect(
      sanitizeMcpDiagnosticText('see (https://example.com/a(b)/c?token=SECRET_PAREN) now'),
    ).toBe('see (https://example.com) now')
    expect(
      sanitizeMcpDiagnosticText('[https://[::1]:9200/private?k=1]'),
    ).toBe('[https://[::1]:9200]')

    // Verify adapter parseProbeResult AND UI ProbeResultStrip sanitize serverInfo & toolNames!
    const remote: McpRemoteLike = {
      mcpManager: {
        watch: () => createAsyncQueue<readonly SettingsMcpManagedServerView[]>().iterable(),
        restart: vi.fn(async () => ({ ok: true as const, value: undefined })),
        probe: vi.fn(async () => ({
          ok: true as const,
          value: {
            ok: true as const,
            serverInfo: {
              name: 'svc https://[::1]:9200/mcp?access_token=SECRET_INFO',
              version: '1.0 (https://example.com/a(b)/c?token=SECRET_VER)',
            },
            toolNames: [
              'fetch_https://user:pass@secret.example.com/private?api_key=SECRET_TOOL',
            ],
            truncated: false,
            durationMs: 12,
            closeConfirmed: true,
          },
        })),
      },
      settings: {
        describe: vi.fn(async () => ({
          ok: true as const,
          value: {
            writable: true,
            namespaces: [
              {
                ns: MCP_MANAGER_SETTINGS_NS,
                revision: 1,
                user: { servers: { ipv6_srv: { transport: 'stdio', command: 'node', enabled: true } } },
                value: { servers: { ipv6_srv: { transport: 'stdio', command: 'node', enabled: true } } },
              },
            ],
          },
        })),
        mutate: vi.fn(async () => ({
          ok: true as const,
          value: { ns: MCP_MANAGER_SETTINGS_NS, value: {}, revision: 2 },
        })),
      },
    }

    const adapter = createLiveMcpSettingsAdapter({ remote })
    activeCleanups.push(() => adapter.dispose())
    await adapter.refresh()

    const { container } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: adapter },
        t: createShellTranslator('zh'),
      }),
    )

    act(() => {
      container.querySelector('[data-testid="settings-mcp-test-ipv6_srv"]')?.click()
    })
    await flushMicrotasks()

    const domText = container.textContent
    expect(domText).toContain('https://[::1]:9200')
    expect(domText).toContain('(https://example.com)')
    expect(domText).toContain('https://secret.example.com')
    expect(domText).not.toContain('SECRET_INFO')
    expect(domText).not.toContain('SECRET_VER')
    expect(domText).not.toContain('SECRET_TOOL')
    expect(domText).not.toContain('access_token=')
    expect(domText).not.toContain('user:pass')
  })

  it('R4-3 (P2): disambiguates deleting first vs second adjacent mixed newline in a\\r\\n\\nb via textarea selection & key/beforeinput hints', async () => {
    // Pure helper checks (Backspace & Delete for both positions)
    expect(
      applyNormalizedArgChange('a\r\n\nb', 'a\nb', {
        preStart: 2,
        preEnd: 2,
        postStart: 1,
        inputType: 'deleteContentBackward',
      }),
    ).toBe('a\nb')
    expect(
      applyNormalizedArgChange('a\r\n\nb', 'a\nb', {
        preStart: 1,
        preEnd: 1,
        postStart: 1,
        inputType: 'deleteContentForward',
      }),
    ).toBe('a\nb')
    expect(
      applyNormalizedArgChange('a\r\n\nb', 'a\nb', {
        preStart: 3,
        preEnd: 3,
        postStart: 2,
        inputType: 'deleteContentBackward',
      }),
    ).toBe('a\r\nb')
    expect(
      applyNormalizedArgChange('a\r\n\nb', 'a\nb', {
        preStart: 2,
        preEnd: 2,
        postStart: 2,
        inputType: 'deleteContentForward',
      }),
    ).toBe('a\r\nb')

    // Full React form test: arg0 deletes first newline (-> 'a\nb'), arg1 deletes second newline (-> 'a\r\nb')
    const savedArgs: (readonly string[] | undefined)[] = []
    const mcp = createMockMcpSettingsAdapter('default')
    activeCleanups.push(() => mcp.dispose())
    await mcp.saveServer('adj_nl', {
      transport: 'stdio',
      command: 'python',
      args: ['a\r\n\nb', 'a\r\n\nb'],
      enabled: true,
    })

    const origSave = mcp.saveServer
    const wrappedMcp: SettingsMcpSectionAdapter = {
      ...mcp,
      saveServer: async (name, draft, opts) => {
        savedArgs.push(draft.args)
        return origSave(name, draft, opts)
      },
    }

    const { container, dispatchKeyEdit } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: wrappedMcp },
        t: createShellTranslator('zh'),
      }),
    )

    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-adj_nl"]')?.click()
    })

    // Arg 0: Backspace at normalized pos 2 (deletes FIRST newline `\r\n` -> leaves `a\nb`)
    const ta0 = container.querySelector('[data-testid="settings-mcp-arg-input-0"]')!
    act(() => {
      dispatchKeyEdit(ta0, { key: 'Backspace', preStart: 2, nextValue: 'a\nb', postStart: 1 })
    })

    // Arg 1: Backspace at normalized pos 3 (deletes SECOND newline `\n` -> leaves `a\r\nb`)
    const ta1 = container.querySelector('[data-testid="settings-mcp-arg-input-1"]')!
    act(() => {
      dispatchKeyEdit(ta1, { key: 'Backspace', preStart: 3, nextValue: 'a\nb', postStart: 2 })
    })

    act(() => {
      container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    await flushMicrotasks()
    expect(savedArgs[0]).toEqual(['a\nb', 'a\r\nb'])
  })

  it('R4-4 (P2): aborts active probe when plugin disappears and isolates late response from same-name re-registered plugin', async () => {
    const streamQueue = createAsyncQueue<{
      generation: number
      value: readonly SettingsMcpManagedServerView[]
      signal: AbortSignal
      accept: () => void
    }>()
    const probeSignals: AbortSignal[] = []
    const probeResolvers: Array<(val: unknown) => void> = []

    const remote: McpRemoteLike = {
      $stream<T>() {
        return {
          [Symbol.asyncIterator]: () =>
            streamQueue.iterable()[Symbol.asyncIterator]() as AsyncIterator<{
              generation: number
              value: T
              signal: AbortSignal
              accept: () => void
            }>,
          dispose: vi.fn(),
        }
      },
      mcpManager: {
        watch: () => createAsyncQueue<readonly SettingsMcpManagedServerView[]>().iterable(),
        restart: vi.fn(async () => ({ ok: true as const, value: undefined })),
        probe: vi.fn((_name: string, signal?: AbortSignal) => {
          if (signal) probeSignals.push(signal)
          return new Promise(resolve => {
            probeResolvers.push(resolve as (val: unknown) => void)
          }) as ReturnType<NonNullable<McpRemoteLike['mcpManager']>['probe']>
        }),
      },
      settings: {
        describe: vi.fn(async () => ({
          ok: true as const,
          value: {
            writable: true,
            namespaces: [{ ns: MCP_MANAGER_SETTINGS_NS, revision: 1, value: { servers: {} } }],
          },
        })),
        mutate: vi.fn(async () => ({
          ok: true as const,
          value: { ns: MCP_MANAGER_SETTINGS_NS, value: {}, revision: 2 },
        })),
      },
    }

    const adapter = createLiveMcpSettingsAdapter({ remote })
    activeCleanups.push(() => adapter.dispose())
    await adapter.refresh()

    // Gen 1: plugin 'plug_a' registers
    streamQueue.push({
      generation: 1,
      value: [{ name: 'plug_a', configured: true, status: { state: 'connected', toolCount: 2, connectedAt: 1 } }],
      signal: new AbortController().signal,
      accept: vi.fn(),
    })
    await flushMicrotasks()

    // Start in-flight probe on 'plug_a'
    const staleProbePromise = adapter.probeServer('plug_a').catch(err => err)
    expect(probeSignals[0]?.aborted).toBe(false)

    // Frame arrives where 'plug_a' disappeared -> active probe MUST abort immediately!
    streamQueue.push({
      generation: 1,
      value: [],
      signal: new AbortController().signal,
      accept: vi.fn(),
    })
    await flushMicrotasks()
    expect(probeSignals[0]?.aborted).toBe(true)

    // A NEW plugin with the same name 'plug_a' registers BEFORE the vanished probe resolves
    streamQueue.push({
      generation: 1,
      value: [{ name: 'plug_a', configured: true, status: { state: 'connected', toolCount: 9, connectedAt: 2 } }],
      signal: new AbortController().signal,
      accept: vi.fn(),
    })
    await flushMicrotasks()

    // Late probe response from vanished instance arrives -> MUST be silently discarded and NOT populate new 'plug_a'!
    probeResolvers.shift()?.({
      ok: true,
      value: {
        ok: true,
        toolNames: ['stale_vanished_tool'],
        truncated: false,
        durationMs: 7,
        closeConfirmed: true,
      },
    })
    const staleErr = await staleProbePromise
    expect(isMcpProbeSilentCancellation(staleErr)).toBe(true)
    expect(adapter.state.getSnapshot().servers.find(s => s.name === 'plug_a')?.latestProbe).toBeUndefined()
  })

  it('R4-5 (P2): same-generation ordinary status frames after reconnect do not re-trigger describe() or cancel post-reconnect probes', async () => {
    const streamQueue = createAsyncQueue<{
      generation: number
      value: readonly SettingsMcpManagedServerView[]
      signal: AbortSignal
      accept: () => void
    }>()
    const describeResolvers: Array<(val: unknown) => void> = []
    const probeSignals: AbortSignal[] = []
    const probeResolvers: Array<(val: unknown) => void> = []

    const describeSpy = vi.fn(
      () =>
        new Promise(resolve => {
          describeResolvers.push(resolve as (val: unknown) => void)
        }) as ReturnType<NonNullable<McpRemoteLike['settings']>['describe']>,
    )

    const remote: McpRemoteLike = {
      $stream<T>() {
        return {
          [Symbol.asyncIterator]: () =>
            streamQueue.iterable()[Symbol.asyncIterator]() as AsyncIterator<{
              generation: number
              value: T
              signal: AbortSignal
              accept: () => void
            }>,
          dispose: vi.fn(),
        }
      },
      mcpManager: {
        watch: () => createAsyncQueue<readonly SettingsMcpManagedServerView[]>().iterable(),
        restart: vi.fn(async () => ({ ok: true as const, value: undefined })),
        probe: vi.fn((_name: string, signal?: AbortSignal) => {
          if (signal) probeSignals.push(signal)
          return new Promise(resolve => {
            probeResolvers.push(resolve as (val: unknown) => void)
          }) as ReturnType<NonNullable<McpRemoteLike['mcpManager']>['probe']>
        }),
      },
      settings: {
        describe: describeSpy,
        mutate: vi.fn(async () => ({
          ok: true as const,
          value: { ns: MCP_MANAGER_SETTINGS_NS, value: {}, revision: 2 },
        })),
      },
    }

    const adapter = createLiveMcpSettingsAdapter({ remote })
    activeCleanups.push(() => adapter.dispose())

    // Initial load (describe #1)
    const initRefresh = adapter.refresh()
    await flushMicrotasks()
    describeResolvers.shift()?.({
      ok: true,
      value: {
        writable: true,
        namespaces: [
          {
            ns: MCP_MANAGER_SETTINGS_NS,
            revision: 1,
            value: { servers: { other_srv: { transport: 'stdio', command: 'node', enabled: true } } },
          },
        ],
      },
    })
    await initRefresh
    expect(describeSpy).toHaveBeenCalledTimes(1)

    // Initial stream frame (gen 1)
    streamQueue.push({
      generation: 1,
      value: [
        { name: 'other_srv', configured: true, status: { state: 'connected', toolCount: 1, connectedAt: 1 } },
        { name: 'plugin_srv', configured: true, status: { state: 'connected', toolCount: 2, connectedAt: 1 } },
      ],
      signal: new AbortController().signal,
      accept: vi.fn(),
    })
    await flushMicrotasks()
    expect(describeSpy).toHaveBeenCalledTimes(1)

    // Reconnect occurs (gen 2) -> starts describe #2 (left PENDING)
    streamQueue.push({
      generation: 2,
      value: [
        { name: 'other_srv', configured: true, status: { state: 'connected', toolCount: 1, connectedAt: 2 } },
        { name: 'plugin_srv', configured: true, status: { state: 'connected', toolCount: 2, connectedAt: 2 } },
      ],
      signal: new AbortController().signal,
      accept: vi.fn(),
    })
    await flushMicrotasks()
    expect(describeSpy).toHaveBeenCalledTimes(2)

    // While describe #2 is still pending, user starts a fresh probe on 'plugin_srv'
    const freshProbePromise = adapter.probeServer('plugin_srv')
    expect(probeSignals[0]?.aborted).toBe(false)

    // Ordinary status frame arrives for 'other_srv' on the SAME generation 2!
    streamQueue.push({
      generation: 2,
      value: [
        { name: 'other_srv', configured: true, status: { state: 'connected', toolCount: 5, connectedAt: 3 } },
        { name: 'plugin_srv', configured: true, status: { state: 'connected', toolCount: 2, connectedAt: 2 } },
      ],
      signal: new AbortController().signal,
      accept: vi.fn(),
    })
    await flushMicrotasks()

    // MUST NOT trigger a 3rd describe() and MUST NOT abort the post-reconnect probe!
    expect(describeSpy).toHaveBeenCalledTimes(2)
    expect(probeSignals[0]?.aborted).toBe(false)

    // Even when describe #2 finishes, the post-reconnect probe (startedSeq > cutoff) stays alive & succeeds!
    describeResolvers.shift()?.({
      ok: true,
      value: {
        writable: true,
        namespaces: [
          {
            ns: MCP_MANAGER_SETTINGS_NS,
            revision: 2,
            value: { servers: { other_srv: { transport: 'stdio', command: 'node', enabled: true } } },
          },
        ],
      },
    })
    await flushMicrotasks()
    expect(probeSignals[0]?.aborted).toBe(false)

    probeResolvers.shift()?.({
      ok: true,
      value: {
        ok: true,
        toolNames: ['fresh_post_reconnect_tool'],
        truncated: false,
        durationMs: 8,
        closeConfirmed: true,
      },
    })
    const probeRes = await freshProbePromise
    expect(probeRes.ok).toBe(true)
    expect(
      adapter.state.getSnapshot().servers.find(s => s.name === 'plugin_srv')?.latestProbe,
    ).toMatchObject({ ok: true, toolNames: ['fresh_post_reconnect_tool'] })
  })

  it('R4-6 (P2): preserves unsaved edit draft in detached conflict state across remote delete & same-name recreate', async () => {
    const makeRow = (cmd: string, rev: number): SettingsMcpServerRow => ({
      name: 'alpha',
      source: 'user',
      configured: true,
      editable: true,
      removable: true,
      resettable: false,
      enabled: true,
      transport: 'stdio',
      config: {
        transport: 'stdio',
        command: cmd,
        args: [],
        env: {},
        cwd: '',
        url: '',
        headers: {},
        enabled: true,
        startupTimeoutMs: 30_000,
        reconnect: MCP_DEFAULT_RECONNECT,
      },
      status: { state: 'connected', toolCount: 1, connectedAt: 10 },
      referencedCredentials: [],
      revision: rev,
      probing: false,
      busy: false,
    })

    let uiState: SettingsMcpState = {
      available: true,
      status: 'ready',
      writable: true,
      streamConnected: true,
      streamStatus: 'connected',
      streamError: null,
      error: null,
      credentialError: null,
      revision: 1,
      refreshSuccessSeq: 1,
      busyCredentialRefs: [],
      servers: [makeRow('before', 1)],
      credentials: {},
    }
    const listeners = new Set<() => void>()
    const pushUi = (next: SettingsMcpState) => {
      uiState = next
      for (const l of listeners) l()
    }
    const saveSpy = vi.fn(async () => {})

    const customMcp: SettingsMcpSectionAdapter = {
      state: {
        getSnapshot: () => uiState,
        subscribe: fn => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
      refresh: vi.fn(async () => {}),
      saveServer: saveSpy,
      toggleServer: vi.fn(async () => {}),
      removeOrResetServer: vi.fn(async () => {}),
      restartServer: vi.fn(async () => {}),
      probeServer: vi.fn(async () => ({
        ok: true,
        toolNames: [],
        truncated: false,
        durationMs: 1,
        closeConfirmed: true,
      })),
      setCredential: vi.fn(async () => {}),
      unsetCredential: vi.fn(async () => {}),
      dispose: vi.fn(),
    }

    const { container, setInputValue } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: customMcp },
        t: createShellTranslator('zh'),
      }),
    )

    // 1) Open Edit on 'alpha' ('before') and edit command to unsaved 'draft'
    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-alpha"]')?.click()
    })
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-command"]')!, 'draft')
    })
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe('draft')

    // 2) Remote deletes 'alpha' -> editor MUST stay mounted in detached conflict state with 'draft' intact!
    act(() => {
      pushUi({ ...uiState, revision: 2, servers: [] })
    })
    expect(container.querySelector('[data-testid="settings-mcp-detached-editor-alpha"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-remotely-deleted-alpha"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe('draft')
    expect(container.querySelector('[data-testid="settings-mcp-form-save"]')?.disabled).toBe(true)
    expect(container.querySelector('[data-testid="settings-mcp-save-as-new-alpha"]')).not.toBeNull()

    // 3) Another client recreates a NEW server also named 'alpha' ('replacement')!
    act(() => {
      pushUi({ ...uiState, revision: 3, servers: [makeRow('replacement', 3)] })
    })
    // Local 'draft' MUST stay preserved in detached conflict editor (NEVER reset to 'before' or attached to 'replacement'!)
    expect(container.querySelector('[data-testid="settings-mcp-detached-editor-alpha"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe('draft')
    expect(container.querySelector('[data-testid="settings-mcp-form-save"]')?.disabled).toBe(true)
    expect(container.querySelector('[data-testid="settings-mcp-save-as-new-alpha"]')).toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-reload-latest-alpha"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-discard-detached-alpha"]')).not.toBeNull()
    // And the newly recreated 'alpha' renders separately with summary 'replacement'!
    expect(container.querySelector('[data-testid="settings-mcp-summary-alpha"]')?.textContent).toBe(
      'replacement',
    )

    // 4) Clicking Reload latest explicitly attaches a fresh edit session to 'replacement'
    act(() => {
      container.querySelector('[data-testid="settings-mcp-reload-latest-alpha"]')?.click()
    })
    expect(container.querySelector('[data-testid="settings-mcp-detached-editor-alpha"]')).toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe(
      'replacement',
    )

    // 5) Remote delete again + Discard draft closes cleanly
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-command"]')!, 'draft2')
    })
    act(() => {
      pushUi({ ...uiState, revision: 4, servers: [] })
    })
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe('draft2')
    act(() => {
      container.querySelector('[data-testid="settings-mcp-discard-detached-alpha"]')?.click()
    })
    expect(container.querySelector('[data-testid="settings-mcp-detached-editor-alpha"]')).toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-edit-form-alpha"]')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 8. Codex Round 5 Micro-P2 Regression Tests (4 items)
// ---------------------------------------------------------------------------

describe('Codex Round 5 micro-P2 regressions (4 items)', () => {
  it('R5-1 (R4-2): redacts full URLs containing apostrophes while preserving enclosing single quotes', () => {
    expect(
      sanitizeMcpDiagnosticText(
        "failed GET https://example.org/O'Brien/mcp?access_token=SECRET_APO",
      ),
    ).toBe('failed GET https://example.org')
    expect(
      sanitizeMcpDiagnosticText(
        "failed GET 'https://example.org/O'Brien/mcp?access_token=SECRET_APO'",
      ),
    ).toBe("failed GET 'https://example.org'")
    expect(
      sanitizeMcpDiagnosticText(
        "see ('https://example.org/O'Brien/mcp?access_token=SECRET_APO').",
      ),
    ).toBe("see ('https://example.org').")
  })

  it('R5-2 (R4-3): prevents standalone \\r + inserted \\n from collapsing into \\r\\n in both helpers and React form', async () => {
    // Unit checks on all boundary cases
    expect(
      applyNormalizedArgChange('a\rb', 'a\n\nb', { preStart: 2, preEnd: 2, postStart: 3 }),
    ).toBe('a\n\nb')
    expect(spliceRawArgPaste('a\rb', 2, 2, '\n')).toBe('a\n\nb')
    expect(spliceRawArgPaste('a\nb', 1, 1, 'X\r')).toBe('aX\n\nb')
    expect(
      applyNormalizedArgChange('a\rX\nb', 'a\n\nb', {
        preStart: 3,
        preEnd: 3,
        postStart: 2,
        inputType: 'deleteContentBackward',
      }),
    ).toBe('a\n\nb')

    // Real React form test starting from standalone '\r' ('a\rb')
    const savedArgs: (readonly string[] | undefined)[] = []
    const mcp = createMockMcpSettingsAdapter('default')
    activeCleanups.push(() => mcp.dispose())
    await mcp.saveServer('cr_arg', {
      transport: 'stdio',
      command: 'python',
      args: ['a\rb'],
      enabled: true,
    })

    const origSave = mcp.saveServer
    const wrappedMcp: SettingsMcpSectionAdapter = {
      ...mcp,
      saveServer: async (name, draft, opts) => {
        savedArgs.push(draft.args)
        return origSave(name, draft, opts)
      },
    }

    const { container, setInputValue } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: wrappedMcp },
        t: createShellTranslator('zh'),
      }),
    )

    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-cr_arg"]')?.click()
    })
    const ta = container.querySelector('[data-testid="settings-mcp-arg-input-0"]')!
    expect(ta.tagName).toBe('TEXTAREA')
    // Textarea displays normalized '\n' for standalone '\r'
    expect(ta.value).toBe('a\nb')

    // Insert '\n' right after '\r' (normalized 'a\n\nb') -> MUST display two newlines and save 'a\n\nb', NEVER 'a\r\nb'!
    act(() => {
      setInputValue(ta, 'a\n\nb')
    })
    expect(ta.value).toBe('a\n\nb')

    act(() => {
      container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
    })
    await flushMicrotasks()
    expect(savedArgs[0]).toEqual(['a\n\nb'])
    expect(savedArgs[0]![0]!.replace(/\r\n|\r/gu, '\n')).toBe('a\n\nb')
  })

  it('R5-3 (R4-4): rotates plugin generation & aborts probes on coalesced connected -> connecting -> connected replacement', async () => {
    const streamQueue = createAsyncQueue<{
      generation: number
      value: readonly SettingsMcpManagedServerView[]
      signal: AbortSignal
      accept: () => void
    }>()
    const probeSignals: AbortSignal[] = []
    const probeResolvers: Array<(val: unknown) => void> = []

    const remote: McpRemoteLike = {
      $stream<T>() {
        return {
          [Symbol.asyncIterator]: () =>
            streamQueue.iterable()[Symbol.asyncIterator]() as AsyncIterator<{
              generation: number
              value: T
              signal: AbortSignal
              accept: () => void
            }>,
          dispose: vi.fn(),
        }
      },
      mcpManager: {
        watch: () => createAsyncQueue<readonly SettingsMcpManagedServerView[]>().iterable(),
        restart: vi.fn(async () => ({ ok: true as const, value: undefined })),
        probe: vi.fn((_name: string, signal?: AbortSignal) => {
          if (signal) probeSignals.push(signal)
          return new Promise(resolve => {
            probeResolvers.push(resolve as (val: unknown) => void)
          }) as ReturnType<NonNullable<McpRemoteLike['mcpManager']>['probe']>
        }),
      },
      settings: {
        describe: vi.fn(async () => ({
          ok: true as const,
          value: {
            writable: true,
            namespaces: [{ ns: MCP_MANAGER_SETTINGS_NS, revision: 1, value: { servers: {} } }],
          },
        })),
        mutate: vi.fn(async () => ({
          ok: true as const,
          value: { ns: MCP_MANAGER_SETTINGS_NS, value: {}, revision: 2 },
        })),
      },
    }

    const adapter = createLiveMcpSettingsAdapter({ remote })
    activeCleanups.push(() => adapter.dispose())
    await adapter.refresh()

    // 1) Initial connected plugin
    streamQueue.push({
      generation: 1,
      value: [{ name: 'plug_x', configured: true, status: { state: 'connected', toolCount: 2, connectedAt: 100 } }],
      signal: new AbortController().signal,
      accept: vi.fn(),
    })
    await flushMicrotasks()

    const staleProbe = adapter.probeServer('plug_x').catch(err => err)
    expect(probeSignals[0]?.aborted).toBe(false)

    // 2) Coalesced replacement enters fresh 'connecting' cycle without an intermediate empty frame -> MUST abort & rotate!
    streamQueue.push({
      generation: 1,
      value: [{ name: 'plug_x', configured: true, status: { state: 'connecting', attempt: 1 } }],
      signal: new AbortController().signal,
      accept: vi.fn(),
    })
    await flushMicrotasks()
    expect(probeSignals[0]?.aborted).toBe(true)

    // 3) Replacement reaches 'connected'
    streamQueue.push({
      generation: 1,
      value: [{ name: 'plug_x', configured: true, status: { state: 'connected', toolCount: 7, connectedAt: 200 } }],
      signal: new AbortController().signal,
      accept: vi.fn(),
    })
    await flushMicrotasks()

    // Late response from old plugin instance MUST be silently discarded and NOT populate replacement!
    probeResolvers.shift()?.({
      ok: true,
      value: {
        ok: true,
        toolNames: ['old_plugin_tool'],
        truncated: false,
        durationMs: 4,
        closeConfirmed: true,
      },
    })
    const staleErr = await staleProbe
    expect(isMcpProbeSilentCancellation(staleErr)).toBe(true)
    expect(adapter.state.getSnapshot().servers.find(s => s.name === 'plug_x')?.latestProbe).toBeUndefined()

    // 4) Single-frame coalesced connected(connectedAt=200) -> connected(connectedAt=300) also invalidates cached probe!
    const okProbe = adapter.probeServer('plug_x')
    probeResolvers.shift()?.({
      ok: true,
      value: {
        ok: true,
        toolNames: ['v2_tool'],
        truncated: false,
        durationMs: 4,
        closeConfirmed: true,
      },
    })
    await okProbe
    expect(adapter.state.getSnapshot().servers.find(s => s.name === 'plug_x')?.latestProbe).toBeDefined()

    streamQueue.push({
      generation: 1,
      value: [{ name: 'plug_x', configured: true, status: { state: 'connected', toolCount: 9, connectedAt: 300 } }],
      signal: new AbortController().signal,
      accept: vi.fn(),
    })
    await flushMicrotasks()
    expect(adapter.state.getSnapshot().servers.find(s => s.name === 'plug_x')?.latestProbe).toBeUndefined()
  })

  it('R5-4 (R4-6): detaches edit form cleanly without losing draft when remote delete leaves a cleanup-orphaned or plugin runtime row', async () => {
    const editableAlpha: SettingsMcpServerRow = {
      name: 'alpha',
      source: 'user',
      configured: true,
      editable: true,
      removable: true,
      resettable: false,
      enabled: true,
      transport: 'stdio',
      config: {
        transport: 'stdio',
        command: 'before',
        args: [],
        env: {},
        cwd: '',
        url: '',
        headers: {},
        enabled: true,
        startupTimeoutMs: 30_000,
        reconnect: MCP_DEFAULT_RECONNECT,
      },
      status: { state: 'connected', toolCount: 1, connectedAt: 10 },
      referencedCredentials: [],
      revision: 1,
      probing: false,
      busy: false,
    }
    const orphanedAlpha: SettingsMcpServerRow = {
      name: 'alpha',
      source: 'cleanup-orphaned',
      configured: false,
      editable: false,
      removable: false,
      resettable: false,
      enabled: false,
      status: {
        state: 'failed',
        reason: 'cleanup',
        result: { closeConfirmed: false, cleanupError: 'hung child process' },
      },
      referencedCredentials: [],
      revision: 2,
      probing: false,
      busy: false,
    }
    const pluginAlpha: SettingsMcpServerRow = {
      name: 'alpha',
      source: 'plugin',
      configured: true,
      editable: false,
      removable: false,
      resettable: false,
      enabled: true,
      status: { state: 'connected', toolCount: 3, connectedAt: 20 },
      referencedCredentials: [],
      revision: 3,
      probing: false,
      busy: false,
    }

    let uiState: SettingsMcpState = {
      available: true,
      status: 'ready',
      writable: true,
      streamConnected: true,
      streamStatus: 'connected',
      streamError: null,
      error: null,
      credentialError: null,
      revision: 1,
      refreshSuccessSeq: 1,
      busyCredentialRefs: [],
      servers: [editableAlpha],
      credentials: {},
    }
    const listeners = new Set<() => void>()
    const pushUi = (next: SettingsMcpState) => {
      uiState = next
      for (const l of listeners) l()
    }

    const customMcp: SettingsMcpSectionAdapter = {
      state: {
        getSnapshot: () => uiState,
        subscribe: fn => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
      refresh: vi.fn(async () => {}),
      saveServer: vi.fn(async () => {}),
      toggleServer: vi.fn(async () => {}),
      removeOrResetServer: vi.fn(async () => {}),
      restartServer: vi.fn(async () => {}),
      probeServer: vi.fn(async () => ({
        ok: true,
        toolNames: [],
        truncated: false,
        durationMs: 1,
        closeConfirmed: true,
      })),
      setCredential: vi.fn(async () => {}),
      unsetCredential: vi.fn(async () => {}),
      dispose: vi.fn(),
    }

    const { container, setInputValue } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: customMcp },
        t: createShellTranslator('zh'),
      }),
    )

    // Case 1: Remote delete leaves retained `cleanup-orphaned` runtime row with same name 'alpha'
    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-alpha"]')?.click()
    })
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-command"]')!, 'draft_orphan')
    })
    act(() => {
      pushUi({ ...uiState, revision: 2, servers: [orphanedAlpha] })
    })
    // Detached editor MUST stay mounted with 'draft_orphan' intact AND retained orphan row renders separately!
    expect(container.querySelector('[data-testid="settings-mcp-detached-editor-alpha"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe('draft_orphan')
    expect(container.querySelector('[data-testid="settings-mcp-row-alpha"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-save-as-new-alpha"]')).toBeNull()

    // Discard draft, restore editable 'alpha', then test Case 2: retained `plugin` runtime row!
    act(() => {
      container.querySelector('[data-testid="settings-mcp-discard-detached-alpha"]')?.click()
    })
    act(() => {
      pushUi({ ...uiState, revision: 3, servers: [editableAlpha] })
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-expand-alpha"]')?.click()
    })
    act(() => {
      setInputValue(container.querySelector('[data-testid="settings-mcp-input-command"]')!, 'draft_plugin')
    })
    act(() => {
      pushUi({ ...uiState, revision: 4, servers: [pluginAlpha] })
    })
    // Detached editor MUST stay mounted with 'draft_plugin' intact AND retained plugin row renders separately!
    expect(container.querySelector('[data-testid="settings-mcp-detached-editor-alpha"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-input-command"]')?.value).toBe('draft_plugin')
    expect(container.querySelector('[data-testid="settings-mcp-row-alpha"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-save-as-new-alpha"]')).toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-form-save"]')?.disabled).toBe(true)
  })

  it('UX-7.6b: enforces single primary CTA in empty state, shared FieldHelpTip, inline credential picker (with Bearer helper, ARIA, Escape/IME & configured-only filtering), clear multiline arg control, default action affordances, HTTP OAuth tip, and non-duplicated transient notice', async () => {
    vi.useFakeTimers()
    try {
      const listeners = new Set<() => void>()
      const makeInitialState = (): SettingsMcpState => ({
        available: true,
        status: 'ready',
        writable: true,
        streamConnected: true,
        streamStatus: 'connected',
        streamError: null,
        error: null,
        credentialError: null,
        revision: 1,
        refreshSuccessSeq: 1,
        busyCredentialRefs: [],
        servers: [],
        credentials: {
          EXISTING_API_KEY: {
            ref: 'EXISTING_API_KEY',
            status: 'ready',
            configured: true,
            source: 'store',
            writable: true,
            masked: 'sk-****1234',
          },
          MISSING_REF: {
            ref: 'MISSING_REF',
            status: 'ready',
            configured: false,
            writable: true,
          },
          LOADING_REF: {
            ref: 'LOADING_REF',
            status: 'loading',
            configured: false,
            writable: false,
          },
          ERROR_REF: {
            ref: 'ERROR_REF',
            status: 'error',
            configured: false,
            writable: false,
            error: 'lookup failed',
          },
        },
      })
      let uiState: SettingsMcpState = makeInitialState()
      const onSaved = vi.fn()
      const onClearSaved = vi.fn()
      const customMcp: SettingsMcpSectionAdapter = {
        state: {
          getSnapshot: () => uiState,
          subscribe: fn => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
        refresh: vi.fn(async () => {}),
        saveServer: vi.fn(async (name, draft) => {
          uiState = {
            ...uiState,
            revision: (uiState.revision ?? 1) + 1,
            servers: [
              ...uiState.servers,
              {
                name,
                source: 'user',
                configured: true,
                editable: true,
                removable: true,
                resettable: false,
                enabled: true,
                transport: draft.transport,
                config: {
                  transport: draft.transport,
                  command: draft.command ?? '',
                  args: draft.args ?? [],
                  env: draft.env ?? {},
                  cwd: draft.cwd ?? '',
                  url: draft.url ?? '',
                  headers: draft.headers ?? {},
                  enabled: true,
                  startupTimeoutMs: 15_000,
                  reconnect: MCP_DEFAULT_RECONNECT,
                },
                status: { state: 'connected', toolCount: 2, connectedAt: Date.now() },
                referencedCredentials: [],
                revision: (uiState.revision ?? 1) + 1,
                probing: false,
                busy: false,
              },
            ],
          }
          for (const l of listeners) l()
        }),
        toggleServer: vi.fn(async () => {}),
        removeOrResetServer: vi.fn(async () => {}),
        restartServer: vi.fn(async () => {}),
        probeServer: vi.fn(
          async (): Promise<SettingsMcpProbeResult> => ({
            ok: true as const,
            toolNames: ['ping'],
            truncated: false,
            durationMs: 5,
            closeConfirmed: true,
          }),
        ),
        setCredential: vi.fn(async () => {}),
        unsetCredential: vi.fn(async () => {}),
        dispose: vi.fn(),
      }

      const { container, setInputValue } = mountSection(
        createElement(McpServersSection, {
          adapter: { mcp: customMcp },
          t: createShellTranslator('zh'),
          onSaved,
          onClearSaved,
        }),
      )

      // 1. Empty state quick-start buttons use secondary default affordance (no dual-primary clash with header)
      const headerAddBtn = container.querySelector('[data-testid="settings-mcp-add-btn"]')!
      const emptyStdioBtn = container.querySelector('[data-testid="settings-mcp-empty-add-stdio"]')!
      const emptyHttpBtn = container.querySelector('[data-testid="settings-mcp-empty-add-http"]')!
      expect(headerAddBtn.className).toContain('buttonPrimary')
      expect(emptyStdioBtn.className).not.toContain('buttonPrimary')
      expect(emptyHttpBtn.className).not.toContain('buttonPrimary')

      // 2. Open stdio form: + add arg / + add pair use default affordance; arg multiline has title & clear text (not bare ↵)
      act(() => {
        emptyStdioBtn.click()
      })
      const addArgBtn = container.querySelector('[data-testid="settings-mcp-add-arg"]')!
      const addPairBtn = container.querySelector('[data-testid="settings-mcp-add-pair"]')!
      expect(addArgBtn.className).not.toContain('buttonGhost')
      expect(addPairBtn.className).not.toContain('buttonGhost')

      act(() => {
        addArgBtn.click()
      })
      const multilineBtn = container.querySelector('[data-testid="settings-mcp-arg-multiline-0"]')!
      expect(multilineBtn.textContent?.trim()).not.toBe('↵')
      expect(multilineBtn.getAttribute('title')).toBeTruthy()
      const removeArgBtn = container.querySelector('[data-testid="settings-mcp-arg-remove-0"]')!
      expect(removeArgBtn.getAttribute('title')).toBeTruthy()

      // 3. Inline credential picker: only ready+configured creds listed (P2-07), ARIA wired, Escape & IME guarded (P1-03, P2-08)
      act(() => {
        addPairBtn.click()
      })
      const keyInput = container.querySelector('[data-testid="settings-mcp-pair-key-0"]')!
      act(() => {
        setInputValue(keyInput, 'GITHUB_TOKEN')
      })
      const insertCredBtn = container.querySelector('[data-testid="settings-mcp-pair-insert-cred-0"]')!
      expect(insertCredBtn.getAttribute('aria-expanded')).toBe('false')
      act(() => {
        insertCredBtn.click()
      })
      expect(insertCredBtn.getAttribute('aria-expanded')).toBe('true')
      expect(insertCredBtn.getAttribute('aria-controls')).toBeTruthy()
      expect(container.querySelector('[data-testid="settings-mcp-pair-cred-panel-0"]')).not.toBeNull()
      // Only EXISTING_API_KEY is ready+configured; missing/loading/error refs must be excluded (P2-07)
      expect(
        container.querySelector('[data-testid="settings-mcp-pair-cred-chip-0-EXISTING_API_KEY"]'),
      ).not.toBeNull()
      expect(
        container.querySelector('[data-testid="settings-mcp-pair-cred-chip-0-MISSING_REF"]'),
      ).toBeNull()
      expect(
        container.querySelector('[data-testid="settings-mcp-pair-cred-chip-0-LOADING_REF"]'),
      ).toBeNull()
      expect(
        container.querySelector('[data-testid="settings-mcp-pair-cred-chip-0-ERROR_REF"]'),
      ).toBeNull()

      const credNameInput = container.querySelector('[data-testid="settings-mcp-pair-cred-name-0"]')!
      expect(credNameInput.value).toBe('GITHUB_TOKEN')

      // IME composing Enter/Escape must NOT commit or close picker (P2-08)
      act(() => {
        const imeEvt = Object.assign(
          createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }),
          { isComposing: true, keyCode: 229 },
        )
        credNameInput.dispatchEvent(imeEvt)
      })
      expect(container.querySelector('[data-testid="settings-mcp-pair-cred-panel-0"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="settings-mcp-pair-val-0"]')?.value).toBe('')

      // Pressing Escape on trigger/container closes picker and prevents bubbling to parent Escape listener (P1-03)
      const parentEscapeSpy = vi.fn()
      container.addEventListener('keydown', (e: FakeEvent) => {
        if (e.key === 'Escape' && !e.defaultPrevented) parentEscapeSpy()
      })
      act(() => {
        insertCredBtn.dispatchEvent(
          createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
        )
      })
      expect(container.querySelector('[data-testid="settings-mcp-pair-cred-panel-0"]')).toBeNull()
      expect(parentEscapeSpy).not.toHaveBeenCalled()

      // Re-open and verify Escape on an unrelated input (e.g. name input) is NOT hijacked by picker (R2 P2-04)
      act(() => {
        insertCredBtn.click()
      })
      const nameInput = container.querySelector('[data-testid="settings-mcp-input-name"]')!
      act(() => {
        nameInput.focus()
        const unrelatedEsc = createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' })
        nameInput.dispatchEvent(unrelatedEsc)
        expect(unrelatedEsc.defaultPrevented).toBe(false)
      })
      expect(container.querySelector('[data-testid="settings-mcp-pair-cred-panel-0"]')).not.toBeNull()

      // Click existing credential chip -> populates ${credential:EXISTING_API_KEY} and wakes CredentialAssistantStrip
      act(() => {
        container.querySelector('[data-testid="settings-mcp-pair-cred-chip-0-EXISTING_API_KEY"]')?.click()
      })
      const valInput = container.querySelector('[data-testid="settings-mcp-pair-val-0"]')!
      expect(valInput.value).toBe('${credential:EXISTING_API_KEY}')
      expect(container.querySelector('[data-testid="settings-mcp-credentials-strip"]')).not.toBeNull()

      // 4. Switch to streamable-http: OAuth 2.1 FieldHelpTip + Authorization Bearer preservation (P2-09)
      act(() => {
        container.querySelector('[data-segment-value="streamable-http"]')?.click()
      })
      expect(container.querySelector('[data-testid="settings-mcp-http-url-help"]')).not.toBeNull()
      act(() => {
        container.querySelector('[data-testid="settings-mcp-add-pair"]')?.click()
      })
      act(() => {
        setInputValue(container.querySelector('[data-testid="settings-mcp-pair-key-0"]')!, 'Authorization')
        setInputValue(
          container.querySelector('[data-testid="settings-mcp-pair-val-0"]')!,
          'Bearer ${credential:OLD_TOKEN}',
        )
      })
      act(() => {
        container.querySelector('[data-testid="settings-mcp-pair-insert-cred-0"]')?.click()
      })
      // Clicking existing chip when Authorization already has Bearer prefix preserves Bearer (P2-09)
      act(() => {
        container.querySelector('[data-testid="settings-mcp-pair-cred-chip-0-EXISTING_API_KEY"]')?.click()
      })
      expect(container.querySelector('[data-testid="settings-mcp-pair-val-0"]')?.value).toBe(
        'Bearer ${credential:EXISTING_API_KEY}',
      )

      // When Authorization has no Bearer prefix yet, clicking chip prefills name input so user can choose Bearer button
      act(() => {
        setInputValue(container.querySelector('[data-testid="settings-mcp-pair-val-0"]')!, '')
      })
      act(() => {
        container.querySelector('[data-testid="settings-mcp-pair-insert-cred-0"]')?.click()
      })
      act(() => {
        container.querySelector('[data-testid="settings-mcp-pair-cred-chip-0-EXISTING_API_KEY"]')?.click()
      })
      expect(container.querySelector('[data-testid="settings-mcp-pair-cred-panel-0"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="settings-mcp-pair-cred-name-0"]')?.value).toBe(
        'EXISTING_API_KEY',
      )
      const bearerBtn = container.querySelector('[data-testid="settings-mcp-pair-cred-confirm-bearer-0"]')!
      expect(bearerBtn).not.toBeNull()
      act(() => {
        bearerBtn.click()
      })
      expect(container.querySelector('[data-testid="settings-mcp-pair-val-0"]')?.value).toBe(
        'Bearer ${credential:EXISTING_API_KEY}',
      )

      // 5. Save server with parent onSaved -> delegates to parent without duplicating local role="status" (P2-10)
      act(() => {
        setInputValue(container.querySelector('[data-testid="settings-mcp-input-name"]')!, 'remote_demo')
        setInputValue(container.querySelector('[data-testid="settings-mcp-input-url"]')!, 'https://mcp.example.com/sse')
      })
      await act(async () => {
        container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
        await flushMicrotasks()
      })
      expect(onSaved).toHaveBeenCalled()
      expect(container.querySelector('[data-testid="settings-mcp-action-notice"]')).toBeNull()

      // Card row actions use default variant (not ghost)
      const editBtn = container.querySelector('[data-testid="settings-mcp-expand-remote_demo"]')!
      const testBtn = container.querySelector('[data-testid="settings-mcp-test-remote_demo"]')!
      const restartBtn = container.querySelector('[data-testid="settings-mcp-restart-remote_demo"]')!
      expect(editBtn.className).not.toContain('buttonGhost')
      expect(testBtn.className).not.toContain('buttonGhost')
      expect(restartBtn.className).not.toContain('buttonGhost')

      // 6. Standalone mount (without parent onSaved) shows local transient notice and auto-dismisses after timeout
      uiState = makeInitialState()
      const standalone = mountSection(
        createElement(McpServersSection, {
          adapter: { mcp: customMcp },
          t: createShellTranslator('zh'),
        }),
      )
      act(() => {
        standalone.container.querySelector('[data-testid="settings-mcp-empty-add-http"]')?.click()
      })
      act(() => {
        standalone.setInputValue(
          standalone.container.querySelector('[data-testid="settings-mcp-input-name"]')!,
          'standalone_demo',
        )
        standalone.setInputValue(
          standalone.container.querySelector('[data-testid="settings-mcp-input-url"]')!,
          'https://mcp.example.com/sse',
        )
      })
      await act(async () => {
        standalone.container.querySelector('[data-testid="settings-mcp-form-save"]')?.click()
        await flushMicrotasks()
      })
      expect(
        standalone.container.querySelector('[data-testid="settings-mcp-action-notice"]'),
      ).not.toBeNull()
      act(() => {
        vi.advanceTimersByTime(3000)
      })
      expect(standalone.container.querySelector('[data-testid="settings-mcp-action-notice"]')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('UX-7.6c: renders split Add Server CTA defaulting to Create in a session (task mode + prompt), with dropdown menu for manual creation and graceful fallback', () => {
    let uiState: SettingsMcpState = {
      available: true,
      status: 'ready',
      writable: true,
      streamConnected: true,
      streamStatus: 'connected',
      streamError: null,
      error: null,
      credentialError: null,
      revision: 1,
      refreshSuccessSeq: 1,
      busyCredentialRefs: [],
      servers: [],
      credentials: {},
    }
    const customMcp: SettingsMcpSectionAdapter = {
      state: {
        getSnapshot: () => uiState,
        subscribe: () => () => {},
      },
      refresh: vi.fn(async () => {}),
      saveServer: vi.fn(async () => {}),
      toggleServer: vi.fn(async () => {}),
      removeOrResetServer: vi.fn(async () => {}),
      restartServer: vi.fn(async () => {}),
      probeServer: vi.fn(
        async (): Promise<SettingsMcpProbeResult> => ({
          ok: true as const,
          toolNames: [],
          truncated: false,
          durationMs: 1,
          closeConfirmed: true,
        }),
      ),
      setCredential: vi.fn(async () => {}),
      unsetCredential: vi.fn(async () => {}),
      dispose: vi.fn(),
    }

    const onStartSessionInHome = vi.fn(() => true)
    const { container } = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: customMcp },
        t: createShellTranslator('zh'),
        onStartSessionInHome,
      }),
    )

    // 1. Primary half of split button defaults to Create in a session (apsis-task + guided prompt)
    const primaryBtn = container.querySelector('[data-testid="settings-mcp-add-btn"]')!
    const caretBtn = container.querySelector('[data-testid="settings-mcp-add-menu-btn"]')!
    expect(primaryBtn.getAttribute('data-variant')).toBe('primary')
    expect(caretBtn.getAttribute('aria-haspopup')).toBe('menu')
    expect(caretBtn.getAttribute('aria-expanded')).toBe('false')
    // Must not contain search words in aria-label (dsh-spotlight safety)
    expect(caretBtn.getAttribute('aria-label') ?? '').not.toMatch(/搜索|search|buscar/iu)

    act(() => {
      primaryBtn.click()
    })
    expect(onStartSessionInHome).toHaveBeenCalledTimes(1)
    expect(onStartSessionInHome).toHaveBeenCalledWith({
      prompt: MCP_SETTINGS_ZH['settings.mcp.createInSessionPrompt'],
      agentPreset: 'apsis-task',
    })
    expect(container.querySelector('[data-testid="settings-mcp-add-panel"]')).toBeNull()

    // 2. Empty state also exposes secondary "Create in a session" button
    const emptyChatBtn = container.querySelector('[data-testid="settings-mcp-empty-add-chat"]')!
    expect(emptyChatBtn).not.toBeNull()
    expect(emptyChatBtn.className).not.toContain('buttonPrimary')
    act(() => {
      emptyChatBtn.click()
    })
    expect(onStartSessionInHome).toHaveBeenCalledTimes(2)

    // 3. Dropdown opens with both options, Escape closes without bubbling, and "Create manually" opens manual form
    act(() => {
      caretBtn.click()
    })
    expect(caretBtn.getAttribute('aria-expanded')).toBe('true')
    const menu = container.querySelector('[data-testid="settings-mcp-add-menu"]')!
    expect(menu).not.toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-add-in-session"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="settings-mcp-add-manual"]')).not.toBeNull()

    act(() => {
      menu.dispatchEvent(
        createFakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
      )
    })
    expect(container.querySelector('[data-testid="settings-mcp-add-menu"]')).toBeNull()
    expect(caretBtn.getAttribute('aria-expanded')).toBe('false')

    act(() => {
      caretBtn.click()
    })
    act(() => {
      container.querySelector('[data-testid="settings-mcp-add-manual"]')?.click()
    })
    expect(container.querySelector('[data-testid="settings-mcp-add-panel"]')).not.toBeNull()
    // When manual form is open, header split button yields primary champagne CTA to form Save
    expect(
      container.querySelector('[data-testid="settings-mcp-add-btn"]')?.getAttribute('data-variant'),
    ).toBe('default')

    // 4. If host callback returns false (uiWorkspace unavailable), gracefully falls back to manual form
    const failingStart = vi.fn(() => false)
    const fallbackMount = mountSection(
      createElement(McpServersSection, {
        adapter: { mcp: customMcp },
        t: createShellTranslator('en'),
        onStartSessionInHome: failingStart,
      }),
    )
    act(() => {
      fallbackMount.container.querySelector('[data-testid="settings-mcp-add-btn"]')?.click()
    })
    expect(failingStart).toHaveBeenCalledWith({
      prompt: MCP_SETTINGS_EN['settings.mcp.createInSessionPrompt'],
      agentPreset: 'apsis-task',
    })
    expect(
      fallbackMount.container.querySelector('[data-testid="settings-mcp-add-panel"]'),
    ).not.toBeNull()
  })
})
