import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
// @ts-expect-error ESM script helper without .d.ts
import { buildClientBundle } from '../../../scripts/normalize-client-banner.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '../../..')

interface FakeStyleEl {
  tagName: 'STYLE'
  attrs: Record<string, string>
  textContent: string
  parent: FakeHead | null
  setAttribute(name: string, value: string): void
  getAttribute(name: string): string | undefined
  remove(): void
}

interface FakeHead {
  children: FakeStyleEl[]
  readonly firstChild: FakeStyleEl | null
  insertBefore(el: FakeStyleEl, ref: FakeStyleEl | null): void
  appendChild(el: FakeStyleEl): void
}

function createFakeDocument(): { doc: Document; head: FakeHead } {
  const head: FakeHead = {
    children: [],
    get firstChild() {
      return this.children[0] ?? null
    },
    insertBefore(el, ref) {
      el.parent = this
      if (ref === null) {
        this.children.push(el)
        return
      }
      const idx = this.children.indexOf(ref)
      if (idx === -1) this.children.push(el)
      else this.children.splice(idx, 0, el)
    },
    appendChild(el) {
      el.parent = this
      this.children.push(el)
    },
  }

  const createStyleEl = (): FakeStyleEl => {
    const el: FakeStyleEl = {
      tagName: 'STYLE',
      attrs: {},
      textContent: '',
      parent: null,
      setAttribute(name, value) {
        this.attrs[name] = value
      },
      getAttribute(name) {
        return this.attrs[name]
      },
      remove() {
        if (!this.parent) return
        const idx = this.parent.children.indexOf(this)
        if (idx !== -1) this.parent.children.splice(idx, 1)
        this.parent = null
      },
    }
    return el
  }

  // Seed one pre-existing host stylesheet to test prepend ordering!
  const hostStyle = createStyleEl()
  hostStyle.setAttribute('data-host-existing', 'true')
  hostStyle.textContent = 'body { color: white; }'
  head.appendChild(hostStyle)

  const doc = {
    head,
    createElement(tag: string) {
      if (tag.toLowerCase() !== 'style') throw new Error(`Unexpected tag ${tag}`)
      return createStyleEl()
    },
  } as unknown as Document

  return { doc, head }
}

describe('normalize-client-banner.mjs CSS Modules & lifecycle-managed styles', () => {
  it('compiles .module.css, .css?prepend, .css, and .css?inline without top-level DOM side effects and disposes with zero residue', async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), 'apsis-banner-css-test-'))
    try {
      mkdirSync(join(fixtureDir, 'src', 'client'), { recursive: true })
      writeFileSync(
        join(fixtureDir, 'package.json'),
        JSON.stringify({ name: '@apsis-ai/test-css-fixture', type: 'module' }, null, 2),
        'utf8',
      )
      writeFileSync(
        join(fixtureDir, 'src', 'client', 'tokens.css'),
        '@layer apsis-base, plugins, apsis-overrides;\n@layer apsis-base { :root { --apsis-test: #2e3440; } }\n',
        'utf8',
      )
      writeFileSync(
        join(fixtureDir, 'src', 'client', 'global.css'),
        '.apsis-global { display: flex; }\n',
        'utf8',
      )
      writeFileSync(
        join(fixtureDir, 'src', 'client', 'Box.module.css'),
        '.card { border-radius: 16px; }\n.title { font-weight: 500; }\n',
        'utf8',
      )
      writeFileSync(
        join(fixtureDir, 'src', 'client', 'raw.css'),
        '.inline-only { opacity: 0.5; }\n',
        'utf8',
      )
      writeFileSync(
        join(fixtureDir, 'src', 'client', 'index.ts'),
        [
          "import './tokens.css?prepend'",
          "import './global.css'",
          "import styles from './Box.module.css'",
          "import rawCss from './raw.css?inline'",
          "import { apsisStyles, mountApsisStyles } from 'virtual:apsis-styles'",
          'export { apsisStyles, mountApsisStyles, rawCss, styles }',
          '',
        ].join('\n'),
        'utf8',
      )

      const built = await buildClientBundle({ pkgDir: fixtureDir })
      const bundleCode = readFileSync(built.outPath, 'utf8')
      expect(bundleCode).toContain('window.__ModuleLoader__.load')

      // Execute the bundle in a VM with a spy document to prove ZERO top-level DOM writes occur on materialization
      const { doc, head } = createFakeDocument()
      let loadedRegistration: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> } | undefined
      const sandbox = {
        window: {
          __ModuleLoader__: {
            load(reg: typeof loadedRegistration) {
              loadedRegistration = reg
            },
          },
        },
        document: doc,
      }
      vm.runInNewContext(bundleCode, sandbox)
      expect(loadedRegistration?.id).toBe('@apsis-ai/test-css-fixture')

      const exportsObj = loadedRegistration!.factory(() => {
        throw new Error('Unexpected external require')
      }) as {
        styles: Record<string, string>
        rawCss: string
        apsisStyles: readonly { id: string; css: string; prepend: boolean }[]
        mountApsisStyles: (d?: Document) => () => void
      }

      // 1. Materialization must NOT touch document.head!
      expect(head.children).toHaveLength(1)
      expect(head.children[0]!.getAttribute('data-host-existing')).toBe('true')

      // 2. CSS Modules hashed class map + inline CSS string
      expect(exportsObj.styles.card).toMatch(/_card$/)
      expect(exportsObj.styles.title).toMatch(/_title$/)
      expect(exportsObj.rawCss).toContain('.inline-only')
      expect(exportsObj.rawCss).toContain('opacity:.5')

      // 3. Registered stylesheets include prepend + global + module (NOT inline)
      expect(exportsObj.apsisStyles.map(s => s.id)).toEqual([
        '@apsis-ai/test-css-fixture/src/client/tokens.css',
        '@apsis-ai/test-css-fixture/src/client/global.css',
        '@apsis-ai/test-css-fixture/src/client/Box.module.css',
      ])
      expect(exportsObj.apsisStyles[0]!.prepend).toBe(true)
      expect(exportsObj.apsisStyles[1]!.prepend).toBe(false)
      expect(exportsObj.apsisStyles[2]!.prepend).toBe(false)

      // 4. mountApsisStyles prepends tokens.css BEFORE host style, appends others AFTER host style
      const dispose = exportsObj.mountApsisStyles(doc)
      expect(head.children).toHaveLength(4)
      expect(head.children[0]!.getAttribute('data-apsis-style')).toBe('@apsis-ai/test-css-fixture/src/client/tokens.css')
      // lightningcss preserves exact cascade layer order: apsis-base < plugins < apsis-overrides
      const prependedCss = head.children[0]!.textContent
      const idxBase = prependedCss.indexOf('apsis-base')
      const idxPlugins = prependedCss.indexOf('plugins')
      const idxOverrides = prependedCss.indexOf('apsis-overrides')
      expect(idxBase).toBeGreaterThanOrEqual(0)
      expect(idxPlugins).toBeGreaterThan(idxBase)
      expect(idxOverrides).toBeGreaterThan(idxPlugins)
      expect(head.children[1]!.getAttribute('data-host-existing')).toBe('true')
      expect(head.children[2]!.getAttribute('data-apsis-style')).toBe('@apsis-ai/test-css-fixture/src/client/global.css')
      expect(head.children[3]!.getAttribute('data-apsis-style')).toBe('@apsis-ai/test-css-fixture/src/client/Box.module.css')
      expect(head.children[3]!.textContent).toContain(`.${exportsObj.styles.card}`)

      // 5. Disposing removes EVERY mounted <style> and leaves pre-existing host style intact (zero residue)
      dispose()
      dispose() // idempotent
      expect(head.children).toHaveLength(1)
      expect(head.children[0]!.getAttribute('data-host-existing')).toBe('true')
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true })
    }
  }, 30_000)

  it('keeps .css?tail anchored at the very end of document.head after dynamic DSH DocumentStyles injection and disconnects cleanly on dispose()', async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), 'apsis-banner-tail-test-'))
    try {
      mkdirSync(join(fixtureDir, 'src', 'client'), { recursive: true })
      writeFileSync(
        join(fixtureDir, 'package.json'),
        JSON.stringify({ name: '@apsis-ai/test-tail-fixture', type: 'module' }, null, 2),
        'utf8',
      )
      writeFileSync(
        join(fixtureDir, 'src', 'client', 'tokens.css'),
        '@layer apsis-base, plugins, apsis-overrides;\n@layer apsis-base { :root { --apsis-test: #2e3440; } }\n',
        'utf8',
      )
      writeFileSync(
        join(fixtureDir, 'src', 'client', 'base.css'),
        '.apsis-base { display: block; }\n',
        'utf8',
      )
      writeFileSync(
        join(fixtureDir, 'src', 'client', 'host-overrides.css'),
        '[data-apsis-root-shell] .md-code-block { background: var(--apsis-code-block-fill); }\n',
        'utf8',
      )
      writeFileSync(
        join(fixtureDir, 'src', 'client', 'index.ts'),
        [
          "import './tokens.css?prepend'",
          "import './base.css'",
          "import './host-overrides.css?tail'",
          "import { apsisStyles, mountApsisStyles } from 'virtual:apsis-styles'",
          'export { apsisStyles, mountApsisStyles }',
          '',
        ].join('\n'),
        'utf8',
      )

      const built = await buildClientBundle({ pkgDir: fixtureDir })
      const bundleCode = readFileSync(built.outPath, 'utf8')

      interface TailFakeStyleEl {
        tagName: 'STYLE'
        attrs: Record<string, string>
        textContent: string
        parentNode: TailFakeHead | null
        readonly isConnected: boolean
        readonly previousElementSibling: TailFakeStyleEl | null
        setAttribute(name: string, value: string): void
        getAttribute(name: string): string | undefined
        remove(): void
      }

      interface TailFakeHead {
        children: TailFakeStyleEl[]
        readonly firstChild: TailFakeStyleEl | null
        readonly lastElementChild: TailFakeStyleEl | null
        insertBefore(el: TailFakeStyleEl, ref: TailFakeStyleEl | null): void
        appendChild(el: TailFakeStyleEl): void
      }

      const activeObservers = new Set<{
        target: TailFakeHead
        callback: () => void
        disconnected: boolean
      }>()
      let totalObserversCreated = 0
      let totalDisconnectCalls = 0
      let totalCallbackInvocations = 0

      class FakeMutationObserver {
        private readonly cb: () => void
        private entry: { target: TailFakeHead; callback: () => void; disconnected: boolean } | null = null
        constructor(cb: () => void) {
          this.cb = cb
          totalObserversCreated += 1
        }
        observe(target: TailFakeHead): void {
          this.entry = { target, callback: this.cb, disconnected: false }
          activeObservers.add(this.entry)
        }
        disconnect(): void {
          totalDisconnectCalls += 1
          if (this.entry) {
            this.entry.disconnected = true
            activeObservers.delete(this.entry)
            this.entry = null
          }
        }
      }

      const notifyHeadMutation = (target: TailFakeHead): void => {
        for (const obs of [...activeObservers]) {
          if (!obs.disconnected && obs.target === target) {
            totalCallbackInvocations += 1
            obs.callback()
          }
        }
      }

      const head: TailFakeHead = {
        children: [],
        get firstChild() {
          return this.children[0] ?? null
        },
        get lastElementChild() {
          return this.children[this.children.length - 1] ?? null
        },
        insertBefore(el, ref) {
          const prevIdx = this.children.indexOf(el)
          if (prevIdx !== -1) this.children.splice(prevIdx, 1)
          el.parentNode = this
          if (ref === null) {
            this.children.push(el)
          } else {
            const idx = this.children.indexOf(ref)
            if (idx === -1) this.children.push(el)
            else this.children.splice(idx, 0, el)
          }
          notifyHeadMutation(this)
        },
        appendChild(el) {
          const prevIdx = this.children.indexOf(el)
          if (prevIdx !== -1) this.children.splice(prevIdx, 1)
          el.parentNode = this
          this.children.push(el)
          notifyHeadMutation(this)
        },
      }

      const createStyleEl = (): TailFakeStyleEl => {
        const el: TailFakeStyleEl = {
          tagName: 'STYLE',
          attrs: {},
          textContent: '',
          parentNode: null,
          get isConnected() {
            return this.parentNode === head
          },
          get previousElementSibling() {
            if (!this.parentNode) return null
            const idx = this.parentNode.children.indexOf(this)
            return idx > 0 ? (this.parentNode.children[idx - 1] ?? null) : null
          },
          setAttribute(name, value) {
            this.attrs[name] = value
          },
          getAttribute(name) {
            return this.attrs[name]
          },
          remove() {
            if (!this.parentNode) return
            const p = this.parentNode
            const idx = p.children.indexOf(this)
            if (idx !== -1) p.children.splice(idx, 1)
            this.parentNode = null
            notifyHeadMutation(p)
          },
        }
        return el
      }

      const existingHostStyle = createStyleEl()
      existingHostStyle.setAttribute('data-host-existing', 'true')
      head.appendChild(existingHostStyle)

      const doc = {
        head,
        createElement(tag: string) {
          if (tag.toLowerCase() !== 'style') throw new Error(`Unexpected tag ${tag}`)
          return createStyleEl()
        },
      } as unknown as Document

      let loadedRegistration: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> } | undefined
      vm.runInNewContext(bundleCode, {
        window: {
          __ModuleLoader__: {
            load(reg: typeof loadedRegistration) {
              loadedRegistration = reg
            },
          },
        },
        document: doc,
        MutationObserver: FakeMutationObserver,
      })

      const exportsObj = loadedRegistration!.factory(() => {
        throw new Error('Unexpected external require')
      }) as {
        apsisStyles: readonly { id: string; css: string; prepend: boolean; tail: boolean }[]
        mountApsisStyles: (d?: Document) => () => void
      }

      // 1. Metadata accurately records prepend / normal / tail placement
      expect(exportsObj.apsisStyles.map(s => ({ id: s.id, prepend: s.prepend, tail: s.tail }))).toEqual([
        { id: '@apsis-ai/test-tail-fixture/src/client/tokens.css', prepend: true, tail: false },
        { id: '@apsis-ai/test-tail-fixture/src/client/base.css', prepend: false, tail: false },
        { id: '@apsis-ai/test-tail-fixture/src/client/host-overrides.css', prepend: false, tail: true },
      ])

      // 2. mountApsisStyles places prepend first and tail last with data-apsis-style-placement="tail"
      const dispose = exportsObj.mountApsisStyles(doc)
      expect(totalObserversCreated).toBe(1)
      expect(activeObservers.size).toBe(1)
      expect(head.children.map(el => el.getAttribute('data-apsis-style') ?? el.getAttribute('data-host-existing'))).toEqual([
        '@apsis-ai/test-tail-fixture/src/client/tokens.css',
        'true',
        '@apsis-ai/test-tail-fixture/src/client/base.css',
        '@apsis-ai/test-tail-fixture/src/client/host-overrides.css',
      ])
      expect(head.lastElementChild?.getAttribute('data-apsis-style-placement')).toBe('tail')

      // 3. Dynamically append upstream DSH 0.3.0 DocumentStyles AFTER mountApsisStyles()
      const dshChatStyle = createStyleEl()
      dshChatStyle.setAttribute('data-plugin', '@deepseek-ai/dsh-client-ui-chat')
      dshChatStyle.textContent = '.codeBlock.md-code-block { background: black; }'
      head.appendChild(dshChatStyle)

      const dshConvStyle = createStyleEl()
      dshConvStyle.setAttribute('data-plugin', '@deepseek-ai/dsh-client-ui-conversation')
      dshConvStyle.textContent = '[data-composer-card] { background: gray; }'
      head.appendChild(dshConvStyle)

      // Tail stylesheet MUST automatically stay strictly at the end of document.head after all DSH plugin styles!
      expect(head.children.map(el => el.getAttribute('data-apsis-style') ?? el.getAttribute('data-plugin') ?? el.getAttribute('data-host-existing'))).toEqual([
        '@apsis-ai/test-tail-fixture/src/client/tokens.css',
        'true',
        '@apsis-ai/test-tail-fixture/src/client/base.css',
        '@deepseek-ai/dsh-client-ui-chat',
        '@deepseek-ai/dsh-client-ui-conversation',
        '@apsis-ai/test-tail-fixture/src/client/host-overrides.css',
      ])
      expect(head.lastElementChild?.getAttribute('data-apsis-style')).toBe(
        '@apsis-ai/test-tail-fixture/src/client/host-overrides.css',
      )

      // 4. dispose() disconnects MutationObserver, removes ALL Apsis <style> elements, and leaves zero residue
      dispose()
      dispose() // idempotent
      expect(totalDisconnectCalls).toBe(1)
      expect(activeObservers.size).toBe(0)
      expect(head.children.map(el => el.getAttribute('data-plugin') ?? el.getAttribute('data-host-existing'))).toEqual([
        'true',
        '@deepseek-ai/dsh-client-ui-chat',
        '@deepseek-ai/dsh-client-ui-conversation',
      ])

      const callbacksAtDispose = totalCallbackInvocations
      const latePluginStyle = createStyleEl()
      latePluginStyle.setAttribute('data-plugin', '@deepseek-ai/dsh-client-ui-session-panel')
      head.appendChild(latePluginStyle)
      expect(totalCallbackInvocations).toBe(callbacksAtDispose)
      expect(head.children.some(el => el.getAttribute('data-apsis-style') !== undefined)).toBe(false)
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true })
    }
  }, 30_000)

  it('coordinates overlapping .css?tail mounts via a single per-Document MutationObserver with zero ping-pong loop (P2-05)', async () => {
    const fixtureDirA = mkdtempSync(join(tmpdir(), 'apsis-banner-tail-a-'))
    const fixtureDirB = mkdtempSync(join(tmpdir(), 'apsis-banner-tail-b-'))
    try {
      for (const [dir, pkgName, tailFile] of [
        [fixtureDirA, '@apsis-ai/test-tail-a', 'tail-a.css'],
        [fixtureDirB, '@apsis-ai/test-tail-b', 'tail-b.css'],
      ] as const) {
        mkdirSync(join(dir, 'src', 'client'), { recursive: true })
        writeFileSync(
          join(dir, 'package.json'),
          JSON.stringify({ name: pkgName, type: 'module' }, null, 2),
          'utf8',
        )
        writeFileSync(join(dir, 'src', 'client', 'base.css'), '.base { display: block; }\n', 'utf8')
        writeFileSync(join(dir, 'src', 'client', tailFile), `.${pkgName.replace(/[^a-z]/g, '')} { color: red; }\n`, 'utf8')
        writeFileSync(
          join(dir, 'src', 'client', 'index.ts'),
          [
            "import './base.css'",
            `import './${tailFile}?tail'`,
            "import { mountApsisStyles } from 'virtual:apsis-styles'",
            'export { mountApsisStyles }',
            '',
          ].join('\n'),
          'utf8',
        )
      }

      const [builtA, builtB] = await Promise.all([
        buildClientBundle({ pkgDir: fixtureDirA }),
        buildClientBundle({ pkgDir: fixtureDirB }),
      ])
      const codeA = readFileSync(builtA.outPath, 'utf8')
      const codeB = readFileSync(builtB.outPath, 'utf8')

      interface AsyncTailEl {
        tagName: 'STYLE'
        attrs: Record<string, string>
        textContent: string
        parentNode: AsyncTailHead | null
        readonly isConnected: boolean
        readonly previousElementSibling: AsyncTailEl | null
        setAttribute(name: string, value: string): void
        getAttribute(name: string): string | undefined
        remove(): void
      }

      interface AsyncTailHead {
        children: AsyncTailEl[]
        readonly firstChild: AsyncTailEl | null
        readonly lastElementChild: AsyncTailEl | null
        insertBefore(el: AsyncTailEl, ref: AsyncTailEl | null): void
        appendChild(el: AsyncTailEl): void
      }

      const activeObservers = new Set<{
        target: AsyncTailHead
        callback: () => void
        pending: boolean
        disconnected: boolean
      }>()
      let totalObserversCreated = 0
      let totalDisconnectCalls = 0
      let totalCallbackInvocations = 0
      let totalHeadMutations = 0
      const pendingMicrotasks: Array<() => void> = []

      const drainMicrotasks = (maxTicks = 50): number => {
        let ticks = 0
        while (pendingMicrotasks.length > 0) {
          ticks += 1
          if (ticks > maxTicks) {
            throw new Error(`Infinite MutationObserver ping-pong detected after ${String(maxTicks)} ticks`)
          }
          const task = pendingMicrotasks.shift()!
          task()
        }
        return ticks
      }

      // Async microtask MutationObserver matching real browser scheduling (reproduces old ping-pong loop!)
      class AsyncFakeMutationObserver {
        private readonly cb: () => void
        private entry: { target: AsyncTailHead; callback: () => void; pending: boolean; disconnected: boolean } | null = null
        constructor(cb: () => void) {
          this.cb = cb
          totalObserversCreated += 1
        }
        observe(target: AsyncTailHead): void {
          this.entry = { target, callback: this.cb, pending: false, disconnected: false }
          activeObservers.add(this.entry)
        }
        takeRecords(): unknown[] {
          if (this.entry) this.entry.pending = false
          return []
        }
        disconnect(): void {
          totalDisconnectCalls += 1
          if (this.entry) {
            this.entry.disconnected = true
            this.entry.pending = false
            activeObservers.delete(this.entry)
            this.entry = null
          }
        }
      }

      const scheduleMutation = (target: AsyncTailHead): void => {
        totalHeadMutations += 1
        for (const obs of [...activeObservers]) {
          if (obs.disconnected || obs.target !== target) continue
          if (obs.pending) continue
          obs.pending = true
          pendingMicrotasks.push(() => {
            if (obs.disconnected || !obs.pending) return
            obs.pending = false
            totalCallbackInvocations += 1
            obs.callback()
          })
        }
      }

      const head: AsyncTailHead = {
        children: [],
        get firstChild() {
          return this.children[0] ?? null
        },
        get lastElementChild() {
          return this.children[this.children.length - 1] ?? null
        },
        insertBefore(el, ref) {
          const prevIdx = this.children.indexOf(el)
          if (prevIdx !== -1) this.children.splice(prevIdx, 1)
          el.parentNode = this
          if (ref === null) this.children.push(el)
          else {
            const idx = this.children.indexOf(ref)
            if (idx === -1) this.children.push(el)
            else this.children.splice(idx, 0, el)
          }
          scheduleMutation(this)
        },
        appendChild(el) {
          const prevIdx = this.children.indexOf(el)
          if (prevIdx !== -1) this.children.splice(prevIdx, 1)
          el.parentNode = this
          this.children.push(el)
          scheduleMutation(this)
        },
      }

      const createStyleEl = (): AsyncTailEl => {
        const el: AsyncTailEl = {
          tagName: 'STYLE',
          attrs: {},
          textContent: '',
          parentNode: null,
          get isConnected() {
            return this.parentNode === head
          },
          get previousElementSibling() {
            if (!this.parentNode) return null
            const idx = this.parentNode.children.indexOf(this)
            return idx > 0 ? (this.parentNode.children[idx - 1] ?? null) : null
          },
          setAttribute(name, value) {
            this.attrs[name] = value
          },
          getAttribute(name) {
            return this.attrs[name]
          },
          remove() {
            if (!this.parentNode) return
            const p = this.parentNode
            const idx = p.children.indexOf(this)
            if (idx !== -1) p.children.splice(idx, 1)
            this.parentNode = null
            scheduleMutation(p)
          },
        }
        return el
      }

      const doc = {
        head,
        createElement(tag: string) {
          if (tag.toLowerCase() !== 'style') throw new Error(`Unexpected tag ${tag}`)
          return createStyleEl()
        },
      } as unknown as Document

      const loadBundle = (bundleCode: string): { mountApsisStyles: (d?: Document) => () => void } => {
        let reg: { factory: (req: (id: string) => unknown) => Record<string, unknown> } | undefined
        vm.runInNewContext(bundleCode, {
          window: {
            __ModuleLoader__: {
              load(r: typeof reg) {
                reg = r
              },
            },
          },
          document: doc,
          MutationObserver: AsyncFakeMutationObserver,
        })
        return reg!.factory(() => {
          throw new Error('Unexpected external require')
        }) as { mountApsisStyles: (d?: Document) => () => void }
      }

      // Separate VM contexts share the exact same targetDoc & Symbol.for('apsis.styles.tailCoordinator')
      const bundleA = loadBundle(codeA)
      const bundleB = loadBundle(codeB)

      // 1. Overlapping mount of bundleA + bundleB + a second instance of bundleA
      const disposeA1 = bundleA.mountApsisStyles(doc)
      const disposeB1 = bundleB.mountApsisStyles(doc)
      const disposeA2 = bundleA.mountApsisStyles(doc)

      expect(totalObserversCreated).toBe(1)
      expect(activeObservers.size).toBe(1)
      expect((doc as unknown as Record<symbol, unknown>)[Symbol.for('apsis.styles.tailCoordinator')]).toBeDefined()

      // Draining async microtasks MUST terminate cleanly with zero ping-pong loop!
      drainMicrotasks()
      const ids = () => head.children.map(el => el.getAttribute('data-apsis-style') ?? el.getAttribute('data-plugin'))
      expect(ids()).toEqual([
        '@apsis-ai/test-tail-a/src/client/base.css',
        '@apsis-ai/test-tail-b/src/client/base.css',
        '@apsis-ai/test-tail-a/src/client/base.css',
        '@apsis-ai/test-tail-a/src/client/tail-a.css',
        '@apsis-ai/test-tail-b/src/client/tail-b.css',
        '@apsis-ai/test-tail-a/src/client/tail-a.css',
      ])

      // 2. Dynamic DSH plugin stylesheet triggers a single bounded reorder keeping all active tails in registration order
      const mutationsBeforeDsh = totalHeadMutations
      const dshStyle = createStyleEl()
      dshStyle.setAttribute('data-plugin', '@deepseek-ai/dsh-client-ui-chat')
      head.appendChild(dshStyle)
      const ticksAfterDsh = drainMicrotasks()
      expect(ticksAfterDsh).toBeLessThanOrEqual(2)
      expect(totalHeadMutations - mutationsBeforeDsh).toBe(4) // 1 append + 3 active tail moves, zero ping-pong!
      expect(ids()).toEqual([
        '@apsis-ai/test-tail-a/src/client/base.css',
        '@apsis-ai/test-tail-b/src/client/base.css',
        '@apsis-ai/test-tail-a/src/client/base.css',
        '@deepseek-ai/dsh-client-ui-chat',
        '@apsis-ai/test-tail-a/src/client/tail-a.css',
        '@apsis-ai/test-tail-b/src/client/tail-b.css',
        '@apsis-ai/test-tail-a/src/client/tail-a.css',
      ])

      // 3. Disposing first two mounts keeps the single observer active for the remaining mount
      disposeA1()
      disposeA2()
      drainMicrotasks()
      expect(totalDisconnectCalls).toBe(0)
      expect(activeObservers.size).toBe(1)

      const dshStyle2 = createStyleEl()
      dshStyle2.setAttribute('data-plugin', '@deepseek-ai/dsh-client-ui-conversation')
      head.appendChild(dshStyle2)
      drainMicrotasks()
      expect(ids()).toEqual([
        '@apsis-ai/test-tail-b/src/client/base.css',
        '@deepseek-ai/dsh-client-ui-chat',
        '@deepseek-ai/dsh-client-ui-conversation',
        '@apsis-ai/test-tail-b/src/client/tail-b.css',
      ])

      // 4. Disposing the final active mount disconnects the shared observer and deletes the Symbol coordinator
      disposeB1()
      disposeB1() // idempotent
      drainMicrotasks()
      expect(totalDisconnectCalls).toBe(1)
      expect(activeObservers.size).toBe(0)
      expect((doc as unknown as Record<symbol, unknown>)[Symbol.for('apsis.styles.tailCoordinator')]).toBeUndefined()
      expect(ids()).toEqual([
        '@deepseek-ai/dsh-client-ui-chat',
        '@deepseek-ai/dsh-client-ui-conversation',
      ])

      const callbacksAfterAllDisposed = totalCallbackInvocations
      const lateStyle = createStyleEl()
      lateStyle.setAttribute('data-plugin', '@deepseek-ai/dsh-late')
      head.appendChild(lateStyle)
      drainMicrotasks()
      expect(totalCallbackInvocations).toBe(callbacksAfterAllDisposed)
    } finally {
      rmSync(fixtureDirA, { recursive: true, force: true })
      rmSync(fixtureDirB, { recursive: true, force: true })
    }
  }, 30_000)

  it('compiles the real migrated src/styles/tokens.css cleanly via ?prepend preserving color-mix and layer order', async () => {
    const tokensPath = join(repoRoot, 'packages', 'ui-shell', 'src', 'styles', 'tokens.css')
    expect(existsSync(tokensPath)).toBe(true)

    const fixtureDir = mkdtempSync(join(tmpdir(), 'apsis-tokens-compile-test-'))
    try {
      mkdirSync(join(fixtureDir, 'src', 'client'), { recursive: true })
      writeFileSync(
        join(fixtureDir, 'package.json'),
        JSON.stringify({ name: '@apsis-ai/test-tokens-fixture', type: 'module' }, null, 2),
        'utf8',
      )
      writeFileSync(
        join(fixtureDir, 'src', 'client', 'tokens.css'),
        readFileSync(tokensPath, 'utf8'),
        'utf8',
      )
      writeFileSync(
        join(fixtureDir, 'src', 'client', 'index.ts'),
        [
          "import './tokens.css?prepend'",
          "import { apsisStyles } from 'virtual:apsis-styles'",
          'export { apsisStyles }',
          '',
        ].join('\n'),
        'utf8',
      )

      const built = await buildClientBundle({ pkgDir: fixtureDir })
      const bundleCode = readFileSync(built.outPath, 'utf8')
      let reg: { factory: (req: (id: string) => unknown) => Record<string, unknown> } | undefined
      vm.runInNewContext(bundleCode, {
        window: {
          __ModuleLoader__: {
            load(r: typeof reg) {
              reg = r
            },
          },
        },
      })
      const exportsObj = reg!.factory(() => {
        throw new Error('Unexpected external require')
      }) as { apsisStyles: readonly { id: string; css: string; prepend: boolean }[] }

      expect(exportsObj.apsisStyles).toHaveLength(1)
      const entry = exportsObj.apsisStyles[0]!
      expect(entry.prepend).toBe(true)
      expect(entry.css).toContain('color-mix(in srgb')
      expect(entry.css).toContain('--apsis-p-base:#2e3440')
      expect(entry.css).toContain('[data-apsis-theme=graphite]')
      expect(entry.css).toContain('prefers-reduced-motion:reduce')
      expect(entry.css.indexOf('apsis-base')).toBeLessThan(entry.css.indexOf('plugins'))
      expect(entry.css.indexOf('plugins')).toBeLessThan(entry.css.indexOf('apsis-overrides'))
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true })
    }
  }, 30_000)

  it('keeps @apsis-ai/ui-shell and @apsis-ai/core-infra client bundles valid', async () => {
    const uiShellDir = join(repoRoot, 'packages', 'ui-shell')
    const uiBuilt = await buildClientBundle({ pkgDir: uiShellDir })
    expect(existsSync(uiBuilt.outPath)).toBe(true)
    const uiCode = readFileSync(uiBuilt.outPath, 'utf8')
    expect(uiCode).toContain('window.__ModuleLoader__.load')
    expect(uiCode).toContain('"@apsis-ai/ui-shell"')
    expect(uiCode).toContain('"@apsis-ai/ui-shell/src/client/theme/host-overrides.css"')
    expect(uiCode).toMatch(/"@apsis-ai\/ui-shell\/src\/client\/theme\/host-overrides\.css"[\s\S]*?tail:\s*true/)

    // Regression check: build core-infra into a temp output path so we never collide with concurrent core-infra builds
    const tempCoreOut = join(tmpdir(), `apsis-core-infra-regression-${Date.now()}.js`)
    try {
      const coreBuilt = await buildClientBundle({
        pkgDir: join(repoRoot, 'packages', 'core-infra'),
        out: tempCoreOut,
      })
      expect(existsSync(coreBuilt.outPath)).toBe(true)
      const coreCode = readFileSync(coreBuilt.outPath, 'utf8')
      expect(coreCode).toContain('window.__ModuleLoader__.load')
      expect(coreCode).toContain('"@apsis-ai/core-infra"')
    } finally {
      rmSync(tempCoreOut, { force: true })
    }
  }, 30_000)
})
