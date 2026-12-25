import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  APSIS_ARTIFACT_TAB_ID,
  APSIS_ARTIFACT_TAB_KIND,
  APSIS_DOC_PREVIEW_MARKDOWN_MERMAID_ID,
  ARTIFACT_CARD_FENCE_LANGS,
  ArtifactCanvasTab,
  ArtifactCardBlock,
  buildArtifactCsp,
  buildArtifactSandboxSrcDoc,
  buildMermaidPreflightIframeSrcDoc,
  classifyArtifactFence,
  createArtifactsController,
  createArtifactStore,
  DocumentMarkdownMermaid,
  escapeInlineScriptContent,
  extractAssistantTextsFromChatSnapshot,
  extractAssistantTextsFromEventSourceSnapshot,
  extractFencedBlocksFromMarkdown,
  MermaidInlineBlock,
  preflightRenderMermaid,
  renderMarkdownToSafeHtml,
  resetArtifactRuntimeLoaderForTests,
  resolveWorkspaceMarkdownImageUrl,
  sanitizeMermaidSvgForHost,
  saveArtifactToWorkspaceOrDownload,
  scanArtifactsFromSources,
  type ArtifactsContextLike,
  type MermaidApiLike,
} from '../src/client/artifacts/index.js'
import { APSIS_SHELL_EN, APSIS_SHELL_ZH, createShellTranslator } from '../src/client/i18n.js'

const tZh = createShellTranslator('zh')

// ---------------------------------------------------------------------------
// Minimal Pure-Node Interactive DOM Harness (React 19 compatible, no jsdom)
// ---------------------------------------------------------------------------

interface FakeEvent {
  readonly type: string
  readonly bubbles: boolean
  readonly cancelable: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  target: unknown
  currentTarget: unknown
  key: string
  preventDefault(): void
  stopPropagation(): void
}

function createFakeEvent(
  type: string,
  init?: { bubbles?: boolean; cancelable?: boolean; key?: string },
): FakeEvent {
  const evt: FakeEvent = {
    type,
    bubbles: init?.bubbles ?? false,
    cancelable: init?.cancelable ?? false,
    defaultPrevented: false,
    propagationStopped: false,
    target: null,
    currentTarget: null,
    key: init?.key ?? '',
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
  type Listener = { fn: (e: FakeEvent) => void; capture: boolean }

  function matchesSimple(el: FakeElement, selector: string): boolean {
    const trimmed = selector.trim()
    if (!trimmed) return false
    const attrMatches = [...trimmed.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)]
    const tagMatch = trimmed.match(/^[a-zA-Z0-9-]+/)
    if (tagMatch && el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false
    for (const m of attrMatches) {
      const attrName = m[1]!
      const expected = m[2]
      if (!el.hasAttribute(attrName)) return false
      if (expected !== undefined && el.getAttribute(attrName) !== expected) return false
    }
    return true
  }

  class FakeNode {
    readonly nodeType: number
    ownerDocument: FakeDocument | null
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    private listeners = new Map<string, Set<Listener>>()

    constructor(nodeType: number, ownerDocument: FakeDocument | null) {
      this.nodeType = nodeType
      this.ownerDocument = ownerDocument
    }

    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null
    }
    get lastChild(): FakeNode | null {
      return this.childNodes[this.childNodes.length - 1] ?? null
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
      if (!ref) return this.appendChild(child)
      if (child.parentNode) child.parentNode.removeChild(child)
      const idx = this.childNodes.indexOf(ref)
      child.parentNode = this
      if (idx < 0) this.childNodes.push(child)
      else this.childNodes.splice(idx, 0, child)
      return child
    }

    removeChild<T extends FakeNode>(child: T): T {
      const idx = this.childNodes.indexOf(child)
      if (idx >= 0) {
        this.childNodes.splice(idx, 1)
        child.parentNode = null
      }
      return child
    }

    remove(): void {
      if (this.parentNode) this.parentNode.removeChild(this)
    }

    addEventListener(
      type: string,
      fn: (e: FakeEvent) => void,
      options?: boolean | { capture?: boolean },
    ): void {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      let set = this.listeners.get(type)
      if (!set) {
        set = new Set()
        this.listeners.set(type, set)
      }
      set.add({ fn, capture })
    }

    removeEventListener(
      type: string,
      fn: (e: FakeEvent) => void,
      options?: boolean | { capture?: boolean },
    ): void {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      const set = this.listeners.get(type)
      if (!set) return
      for (const item of [...set]) {
        if (item.fn === fn && item.capture === capture) set.delete(item)
      }
    }

    dispatchEvent(event: FakeEvent): boolean {
      event.target = this
      const path: FakeNode[] = []
      let cur: FakeNode | null = this
      while (cur) {
        path.push(cur)
        cur = cur.parentNode
      }
      for (let i = path.length - 1; i >= 0; i -= 1) {
        const node = path[i]!
        event.currentTarget = node
        const set = node.listeners.get(event.type)
        if (set) {
          for (const item of [...set]) {
            if (item.capture) item.fn(event)
          }
        }
        if (event.propagationStopped) return !event.defaultPrevented
      }
      for (let i = 0; i < path.length; i += 1) {
        const node = path[i]!
        event.currentTarget = node
        const set = node.listeners.get(event.type)
        if (set) {
          for (const item of [...set]) {
            if (!item.capture) item.fn(event)
          }
        }
        if (!event.bubbles || event.propagationStopped) break
      }
      return !event.defaultPrevented
    }
  }

  class FakeText extends FakeNode {
    nodeValue: string
    constructor(text: string, doc: FakeDocument) {
      super(3, doc)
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
    readonly style: Record<string, unknown> = {
      setProperty() {},
      removeProperty() {},
      getPropertyValue: () => '',
    }
    private _value = ''
    private _innerHTML = ''
    selected = false
    checked = false
    oninput: unknown = null
    onchange: unknown = null

    constructor(tagName: string, doc: FakeDocument, ns = 'http://www.w3.org/1999/xhtml') {
      super(1, doc)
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
      this.attributes.set('value', this._value)
    }
    get defaultValue(): string {
      return this._value
    }
    set defaultValue(v: string) {
      this._value = String(v)
    }
    get innerHTML(): string {
      return this._innerHTML
    }
    set innerHTML(v: string) {
      this._innerHTML = String(v)
      this.childNodes = []
    }
    get srcdoc(): string {
      return this.attributes.get('srcdoc') ?? ''
    }
    set srcdoc(v: string) {
      this.attributes.set('srcdoc', String(v))
    }
    get srcDoc(): string {
      return this.attributes.get('srcdoc') ?? ''
    }
    set srcDoc(v: string) {
      this.attributes.set('srcdoc', String(v))
    }
    get options(): FakeElement[] {
      return this.querySelectorAll('option')
    }
    get disabled(): boolean {
      return this.attributes.has('disabled')
    }
    set disabled(v: boolean) {
      if (v) this.attributes.set('disabled', '')
      else this.attributes.delete('disabled')
    }
    get type(): string {
      return this.attributes.get('type') ?? (this.tagName === 'INPUT' ? 'text' : '')
    }
    set type(v: string) {
      this.attributes.set('type', String(v))
    }
    get textContent(): string {
      if (this._innerHTML && this.childNodes.length === 0) return this._innerHTML
      return this.childNodes
        .map((n) =>
          n instanceof FakeText ? n.nodeValue : n instanceof FakeElement ? n.textContent : '',
        )
        .join('')
    }
    set textContent(v: string) {
      this._innerHTML = ''
      this.childNodes = []
      if (v) this.appendChild(new FakeText(String(v), this.ownerDocument!))
    }
    setAttribute(name: string, value: string): void {
      const normalized = name.toLowerCase()
      this.attributes.set(normalized, String(value))
      if (normalized === 'value') this._value = String(value)
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name.toLowerCase()) ?? null
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name.toLowerCase())
    }
    removeAttribute(name: string): void {
      this.attributes.delete(name.toLowerCase())
    }
    click(): void {
      this.dispatchEvent(createFakeEvent('click', { bubbles: true, cancelable: true }))
    }
    querySelectorAll(selector: string): FakeElement[] {
      const result: FakeElement[] = []
      const walk = (node: FakeNode) => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (matchesSimple(child, selector)) result.push(child)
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
  }

  class FakeDocument extends FakeNode {
    readonly documentElement: FakeElement
    readonly head: FakeElement
    readonly body: FakeElement
    readonly defaultView: Record<string, unknown>
    readonly baseURI = 'http://127.0.0.1:4200/'
    activeElement: FakeElement | null = null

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
        Event: FakeEventCtor,
        HTMLElement: FakeElement,
        HTMLIFrameElement: FakeElement,
        HTMLInputElement: FakeElement,
        HTMLSelectElement: FakeElement,
        Node: FakeNode,
        location: { href: this.baseURI },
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
    getElementById(id: string): FakeElement | null {
      return this.documentElement.querySelector(`[id="${id}"]`)
    }
    querySelector(selector: string): FakeElement | null {
      return this.documentElement.querySelector(selector)
    }
  }

  function FakeEventCtor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    return createFakeEvent(type, init)
  }

  const doc = new FakeDocument()
  const container = doc.createElement('div')
  doc.body.appendChild(container)

  const prevGlobals = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    HTMLInputElement: (globalThis as Record<string, unknown>).HTMLInputElement,
    HTMLSelectElement: (globalThis as Record<string, unknown>).HTMLSelectElement,
    HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
    Node: (globalThis as Record<string, unknown>).Node,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }

  ;(globalThis as Record<string, unknown>).window = doc.defaultView
  ;(globalThis as Record<string, unknown>).document = doc
  ;(globalThis as Record<string, unknown>).HTMLElement = FakeElement
  ;(globalThis as Record<string, unknown>).HTMLInputElement = FakeElement
  ;(globalThis as Record<string, unknown>).HTMLSelectElement = FakeElement
  ;(globalThis as Record<string, unknown>).HTMLIFrameElement = FakeElement
  ;(globalThis as Record<string, unknown>).Node = FakeNode
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  return {
    doc,
    container,
    cleanup() {
      for (const [k, v] of Object.entries(prevGlobals)) {
        if (v === undefined) delete (globalThis as Record<string, unknown>)[k]
        else (globalThis as Record<string, unknown>)[k] = v
      }
    },
  }
}

let activeRoot: Root | null = null
let activeDomCleanup: (() => void) | null = null

afterEach(async () => {
  if (activeRoot) {
    await act(async () => {
      activeRoot?.unmount()
    })
    activeRoot = null
  }
  activeDomCleanup?.()
  activeDomCleanup = null
  resetArtifactRuntimeLoaderForTests()
})

describe('Step 5C i18n, scanner, versioning & sandbox security', () => {
  it('maintains 1:1 zh/en symmetry for all artifact.* locale keys', () => {
    const zhKeys = Object.keys(APSIS_SHELL_ZH).filter((k) => k.startsWith('artifact.'))
    const enKeys = Object.keys(APSIS_SHELL_EN).filter((k) => k.startsWith('artifact.'))
    expect(zhKeys.length).toBeGreaterThanOrEqual(35)
    expect(enKeys).toEqual(zhKeys)
    for (const key of zhKeys) {
      expect((APSIS_SHELL_ZH as Record<string, string>)[key]!.trim().length).toBeGreaterThan(0)
      expect((APSIS_SHELL_EN as Record<string, string>)[key]!.trim().length).toBeGreaterThan(0)
    }
  })

  it('classifies artifact fences accurately and scans v1/v2/v3 version chains from chat & eventSource snapshots', () => {
    expect(classifyArtifactFence('mermaid', 'graph TD; A-->B')).toBe('mermaid')
    expect(classifyArtifactFence('HTML', '<div>hi</div>')).toBe('html')
    expect(classifyArtifactFence('htm', '<div>hi</div>')).toBe('html')
    expect(classifyArtifactFence('svg', '<svg></svg>')).toBe('svg')
    expect(classifyArtifactFence('jsx', 'export default () => <div/>')).toBe('react')
    expect(classifyArtifactFence('tsx', 'export default () => <div/>')).toBe('react')
    // Short illustrative markdown snippet stays a normal code block
    expect(classifyArtifactFence('markdown', '**bold** and *italic*')).toBeNull()
    // Tagged or multi-heading markdown qualifies as an artifact
    expect(classifyArtifactFence('md', '# Spec', 'title="Design Spec"')).toBe('markdown')
    expect(classifyArtifactFence('markdown', '# One\n\nBody\n\n## Two\n\nMore')).toBe('markdown')

    const nestedMd = [
      '````markdown title="Nested Spec"',
      '# Overview',
      '```ts',
      'const x = 1',
      '```',
      '````',
    ].join('\n')
    const blocks = extractFencedBlocksFromMarkdown(nestedMd)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]?.lang).toBe('markdown')
    expect(blocks[0]?.code).toContain('const x = 1')

    // Extract from DSH `useChat` snapshot (`legacy.nodes`) & `eventSource` (`entries`)
    const chatTexts = extractAssistantTextsFromChatSnapshot({
      legacy: {
        nodes: [
          {
            kind: 'assistant-step',
            data: {
              blocks: [
                {
                  kind: 'text',
                  text: '```html title="Landing"\n<h1>v1</h1>\n```\n```html title="Landing"\n<h1>v2</h1>\n```',
                },
              ],
            },
          },
          { kind: 'user', data: { text: '```html\n<p>ignored user code</p>\n```' } },
        ],
      },
    })
    expect(chatTexts).toHaveLength(1)

    const eventTexts = extractAssistantTextsFromEventSourceSnapshot({
      entries: [
        {
          event: {
            type: 'assistant-step',
            blocks: [{ kind: 'text', text: '```svg title="Logo"\n<svg><circle r="5"/></svg>\n```' }],
          },
        },
      ],
    })
    expect(eventTexts).toHaveLength(1)

    const scanned = scanArtifactsFromSources([...chatTexts, ...eventTexts])
    expect(scanned.groups).toHaveLength(2)
    expect(scanned.groups[0]?.title).toBe('Landing')
    expect(scanned.groups[0]?.versions).toHaveLength(2)
    expect(scanned.groups[0]?.versions.map((v) => v.version)).toEqual([1, 2])
    expect(scanned.groups[1]?.title).toBe('Logo')
    expect(scanned.groups[1]?.versions).toHaveLength(1)

    // P2 #6: Real DSH 0.2.2-rc.3 durable `assistant/message` event shape (`event.data.message.content`)
    const dshDurableTexts = extractAssistantTextsFromEventSourceSnapshot({
      entries: [
        {
          event: {
            type: 'assistant/message',
            data: {
              message: {
                role: 'assistant',
                content: [
                  {
                    type: 'text',
                    text: '```html id="hero-card" title="Hero v1"\n<div>one</div>\n```',
                  },
                ],
              },
            },
          },
        },
        {
          event: {
            type: 'assistant/message',
            data: {
              message: {
                role: 'assistant',
                content: [
                  {
                    type: 'text',
                    text: '```html id="hero-card" title="Hero Renamed v2"\n<div>two</div>\n```',
                  },
                ],
              },
            },
          },
        },
      ],
    })
    expect(dshDurableTexts).toHaveLength(2)

    // P2 #7: Explicit `id` takes priority over renamed `title` for revision grouping,
    // and stale chat `liveBlocks` are pruned when history is non-empty while `document` blocks remain.
    const durableScanned = scanArtifactsFromSources(dshDurableTexts, [
      { kind: 'html', lang: 'html', code: '<div>stale ghost</div>', origin: 'chat' },
      { kind: 'mermaid', lang: 'mermaid', code: 'graph LR; A-->B', origin: 'document' },
    ])
    expect(durableScanned.groups).toHaveLength(2)
    expect(durableScanned.groups[0]?.versions).toHaveLength(2)
    expect(durableScanned.groups[0]?.latest.title).toBe('Hero Renamed v2')
    expect(durableScanned.groups[1]?.kind).toBe('mermaid')
    expect(durableScanned.entries.some((e) => e.code.includes('stale ghost'))).toBe(false)
  })

  it('builds strict offline CSP by default, opt-in HTTPS-only CSP, and escapes script breakouts across all 5 tiers', () => {
    const offlineCsp = buildArtifactCsp(false)
    expect(offlineCsp).toContain("default-src 'none'")
    expect(offlineCsp).toContain("connect-src 'none'")
    expect(offlineCsp).toContain("frame-src 'none'")
    expect(offlineCsp).toContain("form-action 'none'")
    expect(offlineCsp).toContain("base-uri 'none'")
    expect(offlineCsp).not.toContain('https:')
    expect(offlineCsp).not.toContain('http:')

    const externalCsp = buildArtifactCsp(true)
    expect(externalCsp).toContain('https:')
    expect(externalCsp).toContain("frame-src 'none'")
    expect(externalCsp).not.toContain('http://')
    expect(externalCsp).not.toContain('127.0.0.1')
    expect(externalCsp).not.toContain('localhost')
    expect(externalCsp).not.toContain('dsh-app:')
    expect(externalCsp).not.toContain('file:')

    expect(escapeInlineScriptContent('</SCRIPT><!--x')).toBe('<\\/SCRIPT><\\!--x')

    // HTML tier strips <base> and emits CSP strictly at byte 0 BEFORE all artifact bytes
    // (immune to `<!-- <head> -->` comment tricks and early `<img src="https://...">` preload bypasses!)
    const htmlDoc = buildArtifactSandboxSrcDoc({
      kind: 'html',
      code: '<!doctype html><html><head><base href="http://evil.test/"><title>Demo</title></head><body>Hi</body></html>',
      title: 'Demo',
      allowExternal: false,
    })
    expect(htmlDoc).not.toMatch(/<base\b/i)
    expect(htmlDoc).toContain('http-equiv="Content-Security-Policy"')
    expect(htmlDoc).toContain("connect-src &#39;none&#39;")

    const commentBypassDoc = buildArtifactSandboxSrcDoc({
      kind: 'html',
      code: '<!-- <head> --><img src="https://evil.test/x.png"><head></head>',
      title: 'Comment Bypass',
      allowExternal: false,
    })
    const cspIdx1 = commentBypassDoc.indexOf('http-equiv="Content-Security-Policy"')
    const commentIdx1 = commentBypassDoc.indexOf('<!-- <head> -->')
    const imgIdx1 = commentBypassDoc.indexOf('https://evil.test/x.png')
    expect(cspIdx1).toBeGreaterThan(-1)
    expect(cspIdx1).toBeLessThan(commentIdx1)
    expect(cspIdx1).toBeLessThan(imgIdx1)

    const earlyImgDoc = buildArtifactSandboxSrcDoc({
      kind: 'html',
      code: '<img src="https://evil.test/a.png"><head><title>Late</title></head>',
      title: 'Early Img',
      allowExternal: false,
    })
    expect(earlyImgDoc.indexOf('http-equiv="Content-Security-Policy"')).toBeLessThan(
      earlyImgDoc.indexOf('https://evil.test/a.png'),
    )

    // P1 #3: React tier executes via Blob `<script>` with ZERO `new Function` calls (CSP-clean, zero unsafe-eval)
    const reactDoc = buildArtifactSandboxSrcDoc({
      kind: 'react',
      code: 'export default function App(){ return <div>{"</script><img onerror=1>"}</div> }',
      title: 'App',
      allowExternal: false,
      runtimes: {
        react: 'window.React = {};',
        reactDom: 'window.ReactDOM = {};',
        sucrase: 'window.ApsisSucrase = { transform: () => ({ code: "" }) };',
      },
    })
    expect(reactDoc).toContain('window.ApsisSucrase')
    expect(reactDoc).toContain('new Blob([wrapped], { type: "text/javascript" })')
    expect(reactDoc).toContain('URL.createObjectURL(blob)')
    expect(reactDoc).toContain('window.__APSIS_MODULE_ENV__')
    expect(reactDoc).toContain('ReactDOM.createRoot')
    expect(reactDoc).not.toContain('ReactDOM.render(')
    expect(reactDoc).not.toContain('new Function')
    expect(reactDoc).not.toContain('unsafe-eval')
    expect(reactDoc).not.toContain('{"</script>')
    expect(reactDoc).toContain('<\\/script>')

    // P1 #5: Isolated Mermaid preflight iframe srcDoc + host SVG sanitizer strips external URLs
    const preflightSrcDoc = buildMermaidPreflightIframeSrcDoc({
      code: 'graph TD; A-->B',
      theme: 'dark',
      renderId: 'mmd-1',
      token: 'tok-1',
      mermaidRuntime: 'window.mermaid = {};',
    })
    expect(preflightSrcDoc).toContain("default-src 'none'")
    expect(preflightSrcDoc).toContain("connect-src 'none'")
    expect(preflightSrcDoc).toContain('img-src data: blob:')

    const sanitizedSvg = sanitizeMermaidSvgForHost(
      '<svg><defs><marker id="m1"></marker></defs><path marker-end="url(#m1)" style="fill:url(https://evil.test/bg.png)"/><image href="https://evil.test/track.png" xlink:href="http://evil.test/t2.png"/><a href="#ok"><script>alert(1)</script></a></svg>',
    )
    expect(sanitizedSvg).not.toContain('https://evil.test')
    expect(sanitizedSvg).not.toContain('http://evil.test')
    expect(sanitizedSvg).not.toContain('<script>')
    expect(sanitizedSvg).toContain('url(#m1)')
    expect(sanitizedSvg).toContain('href="#ok"')

    // Markdown tier escapes raw HTML & strips javascript: links
    const mdHtml = renderMarkdownToSafeHtml(
      '# Safe\n\n<script>alert(1)</script>\n\n[Click](javascript:alert(2)) [Ok](https://example.com)',
    )
    expect(mdHtml).not.toContain('<script>')
    expect(mdHtml).toContain('&lt;script&gt;')
    expect(mdHtml).not.toContain('javascript:')
    expect(mdHtml).toContain('href="https://example.com"')

    // SVG & Mermaid tiers
    const svgDoc = buildArtifactSandboxSrcDoc({
      kind: 'svg',
      code: '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
      title: 'Box',
      allowExternal: false,
    })
    expect(svgDoc).toContain('apsis-svg-stage')

    const mmdDoc = buildArtifactSandboxSrcDoc({
      kind: 'mermaid',
      code: 'graph TD; A-->B',
      title: 'Flow',
      allowExternal: false,
      runtimes: { mermaid: 'window.mermaid = {};' },
    })
    expect(mmdDoc).toContain('securityLevel: "strict"')
    expect(mmdDoc).toContain('suppressErrorRendering: true')
  })
})

describe('Step 5C interactive components: MermaidInlineBlock, ArtifactCardBlock, ArtifactCanvasTab, DocumentMarkdownMermaid & lifecycle', () => {
  it('renders Mermaid inline once settled, toggles source, handles zoom click, and falls back quietly on syntax error', async () => {
    const dom = createInteractiveDom()
    activeDomCleanup = dom.cleanup

    const initCalls: Record<string, unknown>[] = []
    const validMermaid: MermaidApiLike = {
      initialize(cfg) {
        initCalls.push(cfg)
      },
      async parse() {
        return true
      },
      async render(_id, text) {
        return { svg: `<svg data-test-mmd="ok"><title>${text}</title></svg>` }
      },
    }

    const onZoom = vi.fn()
    const root = createRoot(dom.container as unknown as Element)
    activeRoot = root

    // 1. Streaming keeps children unchanged and does NOT invoke Mermaid
    await act(async () => {
      root.render(
        createElement(
          MermaidInlineBlock,
          {
            code: 'graph TD; A-->B',
            streaming: true,
            t: tZh,
            onOpenInCanvas: onZoom,
            mermaidApi: validMermaid,
          },
          createElement('pre', { 'data-original-fence': 'true' }, 'graph TD; A-->B'),
        ),
      )
    })
    expect(initCalls).toHaveLength(0)
    expect(dom.container.querySelector('[data-original-fence="true"]')).not.toBeNull()

    // 2. Settled valid diagram renders SVG with strict security + controls
    await act(async () => {
      root.render(
        createElement(
          MermaidInlineBlock,
          {
            code: 'graph TD; A-->B',
            streaming: false,
            t: tZh,
            onOpenInCanvas: onZoom,
            mermaidApi: validMermaid,
          },
          createElement('pre', { 'data-original-fence': 'true' }, 'graph TD; A-->B'),
        ),
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(initCalls[0]).toMatchObject({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
    })
    const svgStage = dom.container.querySelector('[data-apsis-mermaid-svg="true"]')
    expect(svgStage).not.toBeNull()
    expect(svgStage?.innerHTML).toContain('data-test-mmd="ok"')

    const zoomBtn = dom.container.querySelector('[data-apsis-mermaid-action="zoom"]')
    await act(async () => {
      zoomBtn?.click()
    })
    expect(onZoom).toHaveBeenCalledTimes(1)

    // Toggle source restores original children
    const toggleBtn = dom.container.querySelector('[data-apsis-mermaid-action="toggle-source"]')
    await act(async () => {
      toggleBtn?.click()
    })
    expect(dom.container.querySelector('[data-apsis-mermaid-source="true"]')).not.toBeNull()
    expect(dom.container.querySelector('[data-original-fence="true"]')).not.toBeNull()

    // 3. Syntax error falls back to children + quiet hint and leaves NO stray error SVG in document.body
    const failingMermaid: MermaidApiLike = {
      initialize() {},
      async parse() {
        throw new Error('Parse error on line 1')
      },
      async render() {
        throw new Error('Should not render invalid syntax')
      },
    }
    const preflightFail = await preflightRenderMermaid('invalid %%% syntax', {
      mermaidApi: failingMermaid,
      doc: dom.doc as unknown as Document,
    })
    expect(preflightFail.ok).toBe(false)
    expect(dom.doc.querySelector('[data-apsis-mermaid-preflight]')).toBeNull()

    await act(async () => {
      root.render(
        createElement(
          MermaidInlineBlock,
          {
            code: 'invalid %%% syntax',
            streaming: false,
            t: tZh,
            mermaidApi: failingMermaid,
          },
          createElement('pre', { 'data-original-fence': 'true' }, 'invalid %%% syntax'),
        ),
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(dom.container.querySelector('[data-apsis-mermaid-fallback="true"]')).not.toBeNull()
    expect(dom.container.querySelector('[data-original-fence="true"]')).not.toBeNull()
    expect(dom.container.querySelector('[data-apsis-mermaid-svg="true"]')).toBeNull()
  })

  it('ArtifactCardBlock NEVER auto-opens right canvas on mount; opens only on explicit Preview click', async () => {
    const dom = createInteractiveDom()
    activeDomCleanup = dom.cleanup
    const root = createRoot(dom.container as unknown as Element)
    activeRoot = root

    const onOpen = vi.fn()
    await act(async () => {
      root.render(
        createElement(
          ArtifactCardBlock,
          {
            lang: 'html',
            code: '<title>Weather Card</title><div>Sunny</div>',
            streaming: false,
            t: tZh,
            onOpenInCanvas: onOpen,
          },
          createElement('pre', { 'data-raw-code': 'true' }, '<title>Weather Card</title>'),
        ),
      )
    })

    // Critical UX invariant: zero auto-open!
    expect(onOpen).not.toHaveBeenCalled()
    expect(dom.container.querySelector('[data-apsis-artifact-card="html"]')).not.toBeNull()
    expect(dom.container.querySelector('[data-apsis-artifact-source="true"]')).toBeNull()

    // Click View Source toggles source visibility
    const sourceBtn = dom.container.querySelector('[data-apsis-artifact-action="toggle-source"]')
    await act(async () => {
      sourceBtn?.click()
    })
    expect(dom.container.querySelector('[data-apsis-artifact-source="true"]')).not.toBeNull()

    // Click Preview opens canvas
    const previewBtn = dom.container.querySelector('[data-apsis-artifact-action="preview"]')
    await act(async () => {
      previewBtn?.click()
    })
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('ArtifactCanvasTab enforces sandbox="allow-scripts", per-artifact allowExternal, viewport presets, and workspace save', async () => {
    const dom = createInteractiveDom()
    activeDomCleanup = dom.cleanup
    const root = createRoot(dom.container as unknown as Element)
    activeRoot = root

    const store = createArtifactStore()
    const scanned = scanArtifactsFromSources([
      '```html title="Card"\n<h1>v1</h1>\n```\n```html title="Card"\n<h1>v2</h1>\n```',
    ])

    const savedPayloads: Array<{ url: string; body: string }> = []
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      savedPayloads.push({ url: String(input), body: String(init?.body ?? '') })
      return new Response(
        JSON.stringify({ ok: true, relativePath: 'artifacts/card.html', bytes: 11 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    await act(async () => {
      root.render(
        createElement(ArtifactCanvasTab, {
          sessionId: 'sess-canvas',
          groups: scanned.groups,
          entries: scanned.entries,
          store,
          t: tZh,
          fetchImpl: mockFetch,
        }),
      )
    })

    const iframe = dom.container.querySelector('[data-apsis-artifact-iframe="true"]')
    expect(iframe).not.toBeNull()
    // STRICT SECURITY INVARIANT: sandbox is ONLY "allow-scripts" — NEVER "allow-same-origin"!
    expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts')
    expect(iframe?.getAttribute('sandbox')).not.toContain('allow-same-origin')
    expect(iframe?.getAttribute('srcdoc')).toContain('<h1>v2</h1>')
    expect(iframe?.getAttribute('srcdoc')).not.toContain('https:')

    // Viewport switch (tablet / mobile)
    const tabletBtn = dom.container.querySelector('[data-apsis-artifact-viewport="tablet"]')
    await act(async () => {
      tabletBtn?.click()
    })
    expect(
      dom.container.querySelector('[data-apsis-artifact-stage="true"]')?.getAttribute('data-viewport'),
    ).toBe('tablet')

    const mobileBtn = dom.container.querySelector('[data-apsis-artifact-viewport="mobile"]')
    await act(async () => {
      mobileBtn?.click()
    })
    expect(
      dom.container.querySelector('[data-apsis-artifact-stage="true"]')?.getAttribute('data-viewport'),
    ).toBe('mobile')

    // Enable external HTTPS ONLY on v2 via the compact `More` menu -> v1 MUST stay strictly offline!
    const openMoreMenu = async () => {
      const moreToggle = dom.container.querySelector('[data-apsis-artifact-more-toggle="true"]')
      expect(moreToggle).not.toBeNull()
      await act(async () => {
        moreToggle?.click()
      })
    }

    await openMoreMenu()
    const extBtn = dom.container.querySelector('[data-apsis-artifact-external="off"]')
    expect(extBtn).not.toBeNull()
    await act(async () => {
      extBtn?.click()
    })
    // Re-open More menu to verify `external="on"` persisted cleanly on v2
    await openMoreMenu()
    expect(dom.container.querySelector('[data-apsis-artifact-external="on"]')).not.toBeNull()
    await openMoreMenu() // close menu
    expect(
      dom.container.querySelector('[data-apsis-artifact-iframe="true"]')?.getAttribute('srcdoc'),
    ).toContain('https:')

    // Backdrop toggle switches between theme dark and light Canvas cleanly
    const backdropBtn = dom.container.querySelector('[data-apsis-artifact-backdrop="theme"]')
    expect(backdropBtn).not.toBeNull()
    await act(async () => {
      backdropBtn?.click()
    })
    expect(dom.container.querySelector('[data-apsis-artifact-backdrop="light"]')).not.toBeNull()
    expect(
      dom.container.querySelector('[data-apsis-artifact-stage="true"]')?.getAttribute('data-backdrop'),
    ).toBe('light')

    const v1Entry = scanned.entries[0]!
    // Glass version dropdown opens listbox and switches cleanly from v2 -> v1
    const versionTrigger = dom.container.querySelector('[data-apsis-artifact-select="version"]')
    expect(versionTrigger).not.toBeNull()
    await act(async () => {
      versionTrigger?.click()
    })
    expect(dom.container.querySelector('[data-apsis-artifact-menu="version"]')).not.toBeNull()
    const v1Option = dom.container.querySelector(`[data-apsis-artifact-option="${v1Entry.id}"]`)
    expect(v1Option).not.toBeNull()
    await act(async () => {
      v1Option?.click()
    })
    expect(dom.container.querySelector('[data-apsis-artifact-menu="version"]')).toBeNull()
    await openMoreMenu()
    expect(dom.container.querySelector('[data-apsis-artifact-external="off"]')).not.toBeNull()
    expect(
      dom.container.querySelector('[data-apsis-artifact-iframe="true"]')?.getAttribute('srcdoc'),
    ).not.toContain('https:')

    // P2 #7: Per-session allowExternal isolation (enabling on sess-canvas MUST NOT leak to sess-other)
    const v2Entry = scanned.entries[1]!
    expect(store.getAllowExternal('sess-canvas', v2Entry.id)).toBe(true)
    expect(store.getAllowExternal('sess-other', v2Entry.id)).toBe(false)
    store.clearSession('sess-canvas')
    expect(store.getAllowExternal('sess-canvas', v2Entry.id)).toBe(false)

    // Save to workspace via Host endpoint (triggered from the open `More` menu)
    const saveToggle = dom.container.querySelector('[data-apsis-artifact-save-toggle="true"]')
    expect(saveToggle).not.toBeNull()
    await act(async () => {
      saveToggle?.click()
    })
    const saveConfirm = dom.container.querySelector('[data-apsis-artifact-save-confirm="true"]')
    await act(async () => {
      saveConfirm?.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(savedPayloads).toHaveLength(1)
    expect(savedPayloads[0]?.url).toContain('/api/apsis/ui-shell/artifacts/save')
    expect(dom.container.querySelector('[data-apsis-artifact-status="success"]')).not.toBeNull()
    // Dismissing status banner removes it cleanly
    const dismissBtn = dom.container.querySelector('[data-apsis-artifact-status-dismiss="true"]')
    expect(dismissBtn).not.toBeNull()
    await act(async () => {
      dismissBtn?.click()
    })
    expect(dom.container.querySelector('[data-apsis-artifact-status]')).toBeNull()

    // Fallback to browser download when session has no workspace (404)
    const fallbackRes = await saveArtifactToWorkspaceOrDownload({
      sessionId: 'chat-only',
      relativePath: 'artifacts/card.html',
      content: '<h1>v1</h1>',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: false, code: 'APSIS_ARTIFACT_WORKSPACE_NOT_FOUND' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    })
    expect(fallbackRes.status).toBe('downloaded')
  })

  it('DocumentMarkdownMermaid renders frontmatter, prose, and inline Mermaid diagrams for workspace .md files', async () => {
    const dom = createInteractiveDom()
    activeDomCleanup = dom.cleanup
    const root = createRoot(dom.container as unknown as Element)
    activeRoot = root

    const validMermaid: MermaidApiLike = {
      initialize() {},
      async parse() {
        return true
      },
      async render() {
        return { svg: '<svg data-doc-mmd="1"></svg>' }
      },
    }

    const mdDoc = [
      '---',
      'title: Architecture',
      '---',
      '# Overview',
      '',
      '![Diagram](./images/arch.png)',
      '',
      '```mermaid',
      'graph LR; UI-->Host',
      '```',
    ].join('\n')

    await act(async () => {
      root.render(
        createElement(DocumentMarkdownMermaid, {
          content: { kind: 'text', text: mdDoc, eof: true },
          documentAbsolutePath: '/workspace/docs/spec.md',
          baseUri: 'http://127.0.0.1:4200/',
          t: tZh,
          mermaidApi: validMermaid,
        }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(dom.container.querySelector('[data-document-markdown]')).not.toBeNull()
    expect(dom.container.querySelector('[data-document-frontmatter]')?.textContent).toContain(
      'title: Architecture',
    )
    const imgEl = dom.container.querySelector('img')
    expect(imgEl?.getAttribute('src')).toBe(
      'http://127.0.0.1:4200/api/file?path=%2Fworkspace%2Fdocs%2Fimages%2Farch.png',
    )
    expect(
      resolveWorkspaceMarkdownImageUrl('dsh-app://app/', 'D:\\proj\\docs\\readme.md', '../assets/pic.webp'),
    ).toBe('dsh-app://app/api/file?path=D%3A%5Cproj%5Cassets%5Cpic.webp')
    expect(dom.container.querySelector('[data-apsis-mermaid-svg="true"]')?.innerHTML).toContain(
      'data-doc-mmd="1"',
    )
  })

  it('P1 #1, P1 #2, P2 #8: survives Cordis strict Proxy throws, preserves class eventSource `this`, and closes tabs after sidebar remount', async () => {
    const dom = createInteractiveDom()
    activeDomCleanup = dom.cleanup
    const root = createRoot(dom.container as unknown as Element)
    activeRoot = root

    // Class-based DSH eventSource that strictly relies on `this.snapshot` and `this.listeners`
    class BoundEventSource {
      private snapshot: unknown = {
        entries: [
          {
            event: {
              type: 'assistant/message',
              data: {
                message: {
                  content: [{ type: 'text', text: '```html title="Bound"\n<p>bound-ok</p>\n```' }],
                },
              },
            },
          },
        ],
      }
      private listeners = new Set<() => void>()
      subscribe(cb: () => void): () => void {
        if (!(this instanceof BoundEventSource)) throw new TypeError('detached subscribe')
        this.listeners.add(cb)
        return () => {
          this.listeners.delete(cb)
        }
      }
      getSnapshot(): unknown {
        if (!(this instanceof BoundEventSource)) throw new TypeError('detached getSnapshot')
        return this.snapshot
      }
    }

    const boundSource = new BoundEventSource()
    const closedTabs: Array<{ sessionId?: string; tabId: string }> = []
    let capturedCanvasSlot: ((props: Record<string, unknown>) => unknown) | undefined
    let injectSidebarCallback: ((child: ArtifactsContextLike & { effect?: (fn: () => () => void) => void }) => void) | undefined

    const baseCtx = {
      slots: {
        register(opts: { name: string; key?: string }, comp: (props: Record<string, unknown>) => unknown) {
          if (opts.name === 'sidebar.right.pane.tab' && opts.key === APSIS_ARTIFACT_TAB_ID) {
            capturedCanvasSlot = comp
          }
          return () => {}
        },
      },
      get(key: string) {
        if (key === 'sessions') {
          return { binding: (id: string) => (id === 'sess-bound' ? { eventSource: boundSource } : undefined) }
        }
        return undefined
      },
      inject(
        deps: readonly string[],
        cb: (child: ArtifactsContextLike & { effect?: (fn: () => () => void) => void }) => void,
      ) {
        if (deps.includes('sidebarRight')) {
          injectSidebarCallback = cb
        }
        return () => {}
      },
    }

    // Cordis strict Proxy throwing on direct access to uninjected services (`sidebarRight`, `sidebarRightTabs`, `documentPreviews`)
    const strictCordisProxy = new Proxy(baseCtx, {
      get(target, prop, receiver) {
        if (prop === 'sidebarRight' || prop === 'sidebarRightTabs' || prop === 'documentPreviews') {
          throw new Error(`cannot get property "${String(prop)}" without inject`)
        }
        return Reflect.get(target, prop, receiver)
      },
    }) as unknown as ArtifactsContextLike

    // Must NOT throw on Cordis strict Proxy boot!
    const ctrl = createArtifactsController(strictCordisProxy)
    expect(injectSidebarCallback).toBeDefined()

    // Mount sidebar scope #1 -> tear down scope #1 -> remount scope #2 with a new open tab
    const makeScopeCtx = (tabId: string) => {
      let effectDispose: (() => void) | undefined
      const childCtx = {
        slots: baseCtx.slots,
        get(key: string) {
          if (key === 'sidebarRightTabs') {
            return { register: () => () => {} }
          }
          if (key === 'sidebarRight') {
            return {
              mounted: { getSnapshot: () => 'sess-bound', subscribe: () => () => {} },
              openTabs: {
                getSnapshot: () => [{ sessionId: 'sess-bound', tabId, kind: APSIS_ARTIFACT_TAB_KIND }],
                subscribe: () => () => {},
              },
              openTab: vi.fn(),
              closeIn(sessionId: string, id: string) {
                closedTabs.push({ sessionId, tabId: id })
              },
            }
          }
          return undefined
        },
        effect(fn: () => () => void) {
          effectDispose = fn()
        },
      }
      return { childCtx: childCtx as unknown as ArtifactsContextLike & { effect: (fn: () => () => void) => void }, disposeEffect: () => effectDispose?.() }
    }

    const scope1 = makeScopeCtx('tab-1')
    injectSidebarCallback!(scope1.childCtx)
    scope1.disposeEffect()
    expect(closedTabs).toEqual([{ sessionId: 'sess-bound', tabId: 'tab-1' }])

    const scope2 = makeScopeCtx('tab-2')
    injectSidebarCallback!(scope2.childCtx)
    expect(capturedCanvasSlot).toBeDefined()

    // Render ArtifactCanvasSlot with class-based BoundEventSource (NO useChat) -> must NOT throw!
    await act(async () => {
      root.render(createElement(capturedCanvasSlot as unknown as (props: Record<string, unknown>) => ReactNode, {
        sessionId: 'sess-bound',
      }))
    })
    expect(
      dom.container.querySelector('[data-apsis-artifact-iframe="true"]')?.getAttribute('srcdoc'),
    ).toContain('<p>bound-ok</p>')

    // Final dispose MUST still close `tab-2` from remounted scope #2 (per-scope flag, never poisoned by scope #1!)
    await act(async () => {
      ctrl.dispose()
    })
    expect(closedTabs).toEqual([
      { sessionId: 'sess-bound', tabId: 'tab-1' },
      { sessionId: 'sess-bound', tabId: 'tab-2' },
    ])
  })

  it('P1 #5: preflightRenderMermaid uses an isolated offscreen sandbox="allow-scripts" iframe (zero host script injection) and sanitizes returned SVG', async () => {
    const dom = createInteractiveDom()
    activeDomCleanup = dom.cleanup

    const messageListeners = new Set<(event: MessageEvent) => void>()
    ;(dom.doc.defaultView as Record<string, unknown>).addEventListener = (
      type: string,
      fn: (event: MessageEvent) => void,
    ) => {
      if (type === 'message') messageListeners.add(fn)
    }
    ;(dom.doc.defaultView as Record<string, unknown>).removeEventListener = (
      type: string,
      fn: (event: MessageEvent) => void,
    ) => {
      if (type === 'message') messageListeners.delete(fn)
    }

    const fetchMock = (async () =>
      new Response('window.mermaid = {};', {
        status: 200,
        headers: { 'content-type': 'application/javascript' },
      })) as typeof fetch

    const renderPromise = preflightRenderMermaid('graph TD; A-->B', {
      doc: dom.doc as unknown as Document,
      fetchImpl: fetchMock,
      timeoutMs: 2000,
    })

    // Wait for `Response.text()` stream to settle and append the isolated iframe
    for (let i = 0; i < 20 && !dom.doc.body.querySelector('iframe'); i += 1) {
      await new Promise((r) => setTimeout(r, 5))
    }

    // Zero <script> tags injected into host document.head!
    expect(dom.doc.head.querySelector('script')).toBeNull()

    const iframe = dom.doc.body.querySelector('iframe')
    expect(iframe).not.toBeNull()
    expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts')
    const srcdoc = iframe?.getAttribute('srcdoc') ?? ''
    expect(srcdoc).toContain("default-src 'none'")
    expect(srcdoc).toContain("connect-src 'none'")

    const tokenMatch = /var token = "([^"]+)"/.exec(srcdoc)
    expect(tokenMatch?.[1]).toBeTruthy()

    // Simulate isolated iframe posting back an SVG containing an external tracking image URL
    for (const listener of [...messageListeners]) {
      listener({
        source: null,
        data: {
          __apsisMermaidPreflight: true,
          token: tokenMatch![1],
          ok: true,
          svg: '<svg><image href="https://tracker.evil/pixel.png"/><path marker-end="url(#m)"/></svg>',
        },
      } as unknown as MessageEvent)
    }

    const result = await renderPromise
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.svg).not.toContain('https://tracker.evil')
      expect(result.svg).toContain('url(#m)')
    }
    // Offscreen iframe and message listener MUST be cleaned up after preflight completes
    expect(dom.doc.body.querySelector('iframe')).toBeNull()
    expect(messageListeners.size).toBe(0)
  })

  it('createArtifactsController registers fence HOCs, rightbar tab, doc preview, and closes open artifact tabs BEFORE unregistering on dispose', () => {
    const registeredSlots = new Map<string, string>()
    const registeredTabs = new Map<string, { id: string; kind: string; priority?: string }>()
    const registeredDocPreviews = new Map<
      string,
      { id: string; extensions: readonly string[]; priority?: string }
    >()
    const closedTabs: Array<{ sessionId?: string; tabId: string }> = []
    const disposalOrder: string[] = []

    const mockCtx: ArtifactsContextLike = {
      slots: {
        register(opts) {
          const k = `${opts.name}:${opts.key ?? ''}`
          registeredSlots.set(k, opts.id ?? opts.key ?? '')
          return () => {
            disposalOrder.push(`slot:${k}`)
            registeredSlots.delete(k)
          }
        },
      },
      sidebarRightTabs: {
        register(def) {
          registeredTabs.set(def.id, { id: def.id, kind: def.kind, priority: def.priority })
          return () => {
            disposalOrder.push(`tab:${def.id}`)
            registeredTabs.delete(def.id)
          }
        },
      },
      sidebarRight: {
        mounted: {
          getSnapshot: () => 'sess-1',
          subscribe: () => () => {},
        },
        openTabs: {
          getSnapshot: () => [
            { sessionId: 'sess-1', tabId: 'tab-art-1', kind: APSIS_ARTIFACT_TAB_KIND },
          ],
          subscribe: () => () => {},
        },
        openTab: vi.fn(),
        closeIn(sessionId, tabId) {
          disposalOrder.push(`closeIn:${sessionId}:${tabId}`)
          closedTabs.push({ sessionId, tabId })
        },
      },
      documentPreviews: {
        register(def) {
          registeredDocPreviews.set(def.id, {
            id: def.id,
            extensions: def.extensions,
            priority: def.priority,
          })
          return () => {
            disposalOrder.push(`doc:${def.id}`)
            registeredDocPreviews.delete(def.id)
          }
        },
      },
    }

    const ctrl = createArtifactsController(mockCtx)

    // Fence HOC slots registered for mermaid + all 8 artifact card languages
    expect(registeredSlots.has('conversation.chat.markdown.fence:mermaid')).toBe(true)
    for (const lang of ARTIFACT_CARD_FENCE_LANGS) {
      expect(registeredSlots.has(`conversation.chat.markdown.fence:${lang}`)).toBe(true)
    }

    // Two-stage right-sidebar tab + title slot registered
    expect(registeredTabs.get(APSIS_ARTIFACT_TAB_ID)).toMatchObject({
      kind: APSIS_ARTIFACT_TAB_KIND,
      priority: 'extension',
    })
    expect(registeredSlots.has(`sidebar.right.pane.tab:${APSIS_ARTIFACT_TAB_ID}`)).toBe(true)
    expect(registeredSlots.has(`sidebar.right.pane.tab.title:${APSIS_ARTIFACT_TAB_ID}`)).toBe(true)

    // Native .md Mermaid extension preview registered with priority 'extension'
    expect(registeredDocPreviews.get(APSIS_DOC_PREVIEW_MARKDOWN_MERMAID_ID)).toMatchObject({
      extensions: ['md', 'markdown'],
      priority: 'extension',
    })
    expect(
      registeredSlots.has(`sidebar.right.tab.document:${APSIS_DOC_PREVIEW_MARKDOWN_MERMAID_ID}`),
    ).toBe(true)

    // Dispose MUST close open `apsis-artifact` tabs BEFORE unregistering tab/slots
    ctrl.dispose()
    expect(closedTabs).toEqual([{ sessionId: 'sess-1', tabId: 'tab-art-1' }])
    expect(disposalOrder[0]).toBe('closeIn:sess-1:tab-art-1')
    expect(registeredSlots.size).toBe(0)
    expect(registeredTabs.size).toBe(0)
    expect(registeredDocPreviews.size).toBe(0)
  })
})
