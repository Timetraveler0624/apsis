import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, '..', '..', '..')

interface ApsisPackageContract {
  readonly dirName: string
  readonly pkgName: string
  readonly expectedNs: string
  readonly minFieldCount: number
}

const PACKAGES: readonly ApsisPackageContract[] = [
  {
    dirName: 'core-infra',
    pkgName: '@apsis-ai/core-infra',
    expectedNs: 'apsis.coreInfra',
    minFieldCount: 6,
  },
  {
    dirName: 'memory',
    pkgName: '@apsis-ai/memory',
    expectedNs: 'apsis.memory',
    minFieldCount: 11,
  },
  {
    dirName: 'agent-profile',
    pkgName: '@apsis-ai/agent-profile',
    expectedNs: 'apsis.agentProfile',
    minFieldCount: 3,
  },
  {
    dirName: 'web-providers',
    pkgName: '@apsis-ai/web-providers',
    expectedNs: 'apsis.webProviders',
    minFieldCount: 34,
  },
  {
    dirName: 'group-chat',
    pkgName: '@apsis-ai/group-chat',
    expectedNs: 'apsis.groupChat',
    minFieldCount: 5,
  },
  {
    dirName: 'triggers',
    pkgName: '@apsis-ai/triggers',
    expectedNs: 'apsis.triggers',
    minFieldCount: 4,
  },
  {
    dirName: 'btw',
    pkgName: '@apsis-ai/btw',
    expectedNs: 'apsis.btw',
    minFieldCount: 2,
  },
  {
    dirName: 'browser',
    pkgName: '@apsis-ai/browser',
    expectedNs: 'apsis.browser',
    minFieldCount: 7,
  },
] as const

interface SchemaNodeLike {
  readonly type?: string
  readonly meta?: {
    readonly hidden?: boolean
    readonly apsisUi?: {
      readonly group?: string
      readonly order?: number
      readonly advanced?: boolean
      readonly i18nKey?: string
    }
  }
  readonly dict?: Record<string, SchemaNodeLike>
  readonly inner?: SchemaNodeLike
  readonly list?: readonly SchemaNodeLike[]
}

interface DiscoveredUiField {
  readonly path: string
  readonly fieldName: string
  readonly i18nKey: string
}

function isSchemaNodeLike(value: unknown): value is SchemaNodeLike {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
}

function collectApsisUiFields(
  schema: SchemaNodeLike | undefined,
  prefix = '',
): {
  readonly uiFields: DiscoveredUiField[]
  readonly visibleTopLevelWithoutUi: string[]
} {
  const uiFields: DiscoveredUiField[] = []
  const visibleTopLevelWithoutUi: string[] = []

  const walk = (node: SchemaNodeLike | undefined, path: string, fieldName: string, isTopLevel: boolean): void => {
    if (!isSchemaNodeLike(node)) return
    const meta = node.meta
    const apsisUi = meta?.apsisUi

    if (apsisUi && typeof apsisUi === 'object' && typeof apsisUi.i18nKey === 'string') {
      uiFields.push({ path, fieldName, i18nKey: apsisUi.i18nKey })
    } else if (isTopLevel && meta?.hidden !== true) {
      visibleTopLevelWithoutUi.push(fieldName)
    }

    if (node.dict && typeof node.dict === 'object') {
      for (const [key, child] of Object.entries(node.dict)) {
        const childPath = path ? `${path}.${key}` : key
        walk(child, childPath, key, path === '')
      }
    }
    if (isSchemaNodeLike(node.inner)) {
      walk(node.inner, path, fieldName, false)
    }
    if (Array.isArray(node.list)) {
      for (const item of node.list) {
        walk(item, path, fieldName, false)
      }
    }
  }

  walk(schema, prefix, prefix, false)
  return { uiFields, visibleTopLevelWithoutUi }
}

interface CapturedClientBundle {
  readonly bundleId: string
  readonly exportedNs: string | undefined
  readonly exportedDicts: Record<string, Record<string, string>> | undefined
  readonly registeredNs: string | undefined
  readonly registeredDicts: Record<string, Record<string, string>> | undefined
}

function loadClientBundleAndCaptureLocales(clientBundlePath: string): CapturedClientBundle {
  const source = readFileSync(clientBundlePath, 'utf8')

  let loadedId = ''
  let loadedFactory: ((req: (id: string) => unknown) => Record<string, unknown>) | undefined

  const sandbox: Record<string, unknown> = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    fetch: async () => ({
      ok: false,
      status: 503,
      json: async () => ({}),
    }),
    window: {
      __ModuleLoader__: {
        load(entry: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
          loadedId = entry.id
          loadedFactory = entry.factory
        },
      },
    },
  }

  vm.runInNewContext(source, sandbox, { filename: clientBundlePath })

  if (!loadedFactory) {
    throw new Error(`Client bundle did not register via window.__ModuleLoader__.load: ${clientBundlePath}`)
  }

  const reactStub = {
    default: {
      Fragment: Symbol.for('react.fragment'),
      createElement: () => null,
      useState: <T,>(initial: T) => [initial, () => undefined],
      useEffect: () => undefined,
      useSyncExternalStore: <T,>(_sub: () => () => void, snap: () => T) => snap(),
    },
    Fragment: Symbol.for('react.fragment'),
    createElement: () => null,
    useState: <T,>(initial: T) => [initial, () => undefined],
    useEffect: () => undefined,
    useSyncExternalStore: <T,>(_sub: () => () => void, snap: () => T) => snap(),
  }

  const jsxStub = {
    Fragment: Symbol.for('react.fragment'),
    jsx: () => null,
    jsxs: () => null,
  }

  const storeStub = {
    createSnapshotStore<T>(initial: T) {
      let current = initial
      const listeners = new Set<() => void>()
      return {
        getSnapshot: () => current,
        set(next: T) {
          current = next
          for (const listener of listeners) listener()
        },
        subscribe(listener: () => void) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
      }
    },
  }

  const mockRequire = (specifier: string): unknown => {
    if (specifier === 'react') return reactStub
    if (specifier === 'react/jsx-runtime') return jsxStub
    if (specifier === '@deepseek-ai/dsh-client-store') return storeStub
    return {}
  }

  const exportsObj = loadedFactory(mockRequire)
  const applyFn = (exportsObj.apply ??
    (exportsObj.default as { apply?: (ctx: unknown) => unknown } | undefined)?.apply) as
    | ((ctx: unknown) => (() => void) | void)
    | undefined

  if (typeof applyFn !== 'function') {
    throw new Error(`Client bundle ${loadedId} does not export an apply() function`)
  }

  let registeredNs: string | undefined
  let registeredDicts: Record<string, Record<string, string>> | undefined
  const effectDisposers: (() => void)[] = []

  const mockCtx = {
    get: () => undefined,
    provide: () => undefined,
    inject: () => undefined,
    effect(fn: () => (() => void) | void) {
      const cleanup = fn()
      if (typeof cleanup === 'function') effectDisposers.push(cleanup)
      return () => {
        if (typeof cleanup === 'function') cleanup()
      }
    },
    slots: {
      provideRoot: () => undefined,
      inject: () => () => undefined,
      register: () => () => undefined,
    },
    locale: {
      register(ns: string, dicts: Record<string, Record<string, string>>) {
        registeredNs = ns
        registeredDicts = dicts
        return () => undefined
      },
      bind(ns: string) {
        return (key: string) => registeredDicts?.en?.[key] ?? `${ns}:${key}`
      },
    },
    configForms: {
      get: () => ({
        subscribe: () => () => undefined,
        getSnapshot: () => ({ value: {} }),
        set: async () => undefined,
      }),
    },
    remote: {},
  }

  const pluginDispose = applyFn(mockCtx)
  try {
    return {
      bundleId: loadedId,
      exportedNs: typeof exportsObj.LOCALE_NS === 'string' ? exportsObj.LOCALE_NS : undefined,
      exportedDicts: exportsObj.LOCALE_DICTS as Record<string, Record<string, string>> | undefined,
      registeredNs,
      registeredDicts,
    }
  } finally {
    if (typeof pluginDispose === 'function') pluginDispose()
    for (const dispose of effectDisposers.reverse()) dispose()
  }
}

describe('Cross-Package Bilingual i18n Contract (C-P2-01)', () => {
  it('registers every Config apsisUi.i18nKey (label + hint) in both zh and en across all 8 packages', async () => {
    let totalUiFieldsVerified = 0

    for (const pkg of PACKAGES) {
      const pkgDir = join(REPO_ROOT, 'packages', pkg.dirName)
      const backendEntryUrl = pathToFileURL(join(pkgDir, 'lib', 'index.js')).href
      const clientBundlePath = join(pkgDir, 'lib', 'client.browser.js')

      const backendMod = (await import(backendEntryUrl)) as { Config?: SchemaNodeLike }
      expect(backendMod.Config, `${pkg.pkgName} must export Config schema`).toBeDefined()

      const { uiFields, visibleTopLevelWithoutUi } = collectApsisUiFields(backendMod.Config)
      expect(
        visibleTopLevelWithoutUi,
        `${pkg.pkgName} has non-hidden Config fields missing apsisUi metadata: ${visibleTopLevelWithoutUi.join(', ')}`,
      ).toEqual([])
      expect(
        uiFields.length,
        `${pkg.pkgName} expected at least ${pkg.minFieldCount} apsisUi fields`,
      ).toBeGreaterThanOrEqual(pkg.minFieldCount)

      const captured = loadClientBundleAndCaptureLocales(clientBundlePath)
      expect(captured.bundleId).toBe(pkg.pkgName)
      expect(captured.exportedNs).toBe(pkg.expectedNs)
      expect(captured.registeredNs).toBe(pkg.expectedNs)
      expect(captured.registeredDicts, `${pkg.pkgName} must call ctx.locale.register`).toBeDefined()

      const zh = captured.registeredDicts?.zh
      const en = captured.registeredDicts?.en
      expect(zh, `${pkg.pkgName} missing zh dictionary`).toBeDefined()
      expect(en, `${pkg.pkgName} missing en dictionary`).toBeDefined()
      if (!zh || !en) continue

      // Verify runtime-registered dictionaries match exported LOCALE_DICTS
      expect(captured.exportedDicts?.zh).toEqual(zh)
      expect(captured.exportedDicts?.en).toEqual(en)

      // Strict bilingual key symmetry across the entire namespace
      const zhKeys = Object.keys(zh).sort()
      const enKeys = Object.keys(en).sort()
      expect(zhKeys, `${pkg.pkgName} zh/en locale key mismatch`).toEqual(enKeys)

      for (const key of zhKeys) {
        expect(zh[key]?.trim().length, `${pkg.pkgName} zh["${key}"] must be non-empty`).toBeGreaterThan(0)
        expect(en[key]?.trim().length, `${pkg.pkgName} en["${key}"] must be non-empty`).toBeGreaterThan(0)
      }

      // Every Config apsisUi.i18nKey must resolve both `fields.<name>` and `fields.<name>.hint`
      // under `dsh-client-locale` flat key lookup (`dicts[locale][relKey]`).
      const expectedPrefix = `${pkg.expectedNs}.`
      const expectedFieldKeys = new Set<string>()
      for (const field of uiFields) {
        expect(
          field.i18nKey,
          `${pkg.pkgName} field "${field.path}" i18nKey must match "${pkg.expectedNs}.fields.${field.fieldName}"`,
        ).toBe(`${pkg.expectedNs}.fields.${field.fieldName}`)

        const relKey = field.i18nKey.slice(expectedPrefix.length)
        const hintKey = `${relKey}.hint`
        expectedFieldKeys.add(relKey)
        expectedFieldKeys.add(hintKey)

        for (const [localeId, dict] of [
          ['zh', zh],
          ['en', en],
        ] as const) {
          const label = dict[relKey]
          const hint = dict[hintKey]
          expect(
            typeof label === 'string' && label.trim().length > 0 && label !== relKey,
            `${pkg.pkgName} [${localeId}] missing or invalid label for "${field.i18nKey}" (relKey="${relKey}")`,
          ).toBe(true)
          expect(
            typeof hint === 'string' && hint.trim().length > 0 && hint !== hintKey,
            `${pkg.pkgName} [${localeId}] missing or invalid hint for "${field.i18nKey}.hint" (hintKey="${hintKey}")`,
          ).toBe(true)
        }
      }

      // Reverse bijection: no orphan `fields.*` keys in client dictionaries that do not exist in Config
      const registeredFieldKeys = zhKeys.filter(k => k.startsWith('fields.'))
      expect(
        registeredFieldKeys,
        `${pkg.pkgName} client dictionary fields.* keys must match Config apsisUi fields 1-to-1`,
      ).toEqual([...expectedFieldKeys].sort())

      // Also verify package manifest locale/{zh,en}.json metadata remains intact
      for (const localeFile of ['zh.json', 'en.json'] as const) {
        const metaDoc = JSON.parse(readFileSync(join(pkgDir, 'locale', localeFile), 'utf8')) as {
          meta?: { title?: string; description?: string }
        }
        expect(metaDoc.meta?.title?.trim().length, `${pkg.pkgName} locale/${localeFile} meta.title`).toBeGreaterThan(0)
        expect(
          metaDoc.meta?.description?.trim().length,
          `${pkg.pkgName} locale/${localeFile} meta.description`,
        ).toBeGreaterThan(0)
      }

      totalUiFieldsVerified += uiFields.length
    }

    expect(totalUiFieldsVerified).toBe(73)
  })
})
