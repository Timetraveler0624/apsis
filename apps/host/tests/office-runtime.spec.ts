import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { crc32 } from 'node:zlib'
import { Context, type Plugin } from '@deepseek-ai/cordis'
import { composeEntries, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootApsisHost } from '../src/index.js'

const requireFromHost = createRequire(import.meta.url)
const dshBasePatchPath = requireFromHost.resolve('@deepseek-ai/dsh-base/cordis.patch.yml')
const dshWebAppPatchPath = requireFromHost.resolve('@deepseek-ai/dsh-web-app/cordis.patch.yml')
const dshWebAppCuaPatchPath = requireFromHost.resolve('@deepseek-ai/dsh-web-app/cua.patch.yml')
const apsisBundlePatchPath = requireFromHost.resolve('@apsis-ai/bundle-app/cordis.patch.yml')

const requireFromWebApp = createRequire(requireFromHost.resolve('@deepseek-ai/dsh-web-app/package.json'))
const loaderModuleUrl = pathToFileURL(requireFromWebApp.resolve('@deepseek-ai/cordis-plugin-loader')).href
const documentPreviewDir = dirname(
  requireFromWebApp.resolve('@deepseek-ai/dsh-client-ui-sidebar-documentpreview/package.json'),
)

interface LoaderEntryView {
  readonly disabled: boolean
  readonly fiber?: {
    readonly effectiveConfig?: Record<string, unknown>
    await(): Promise<unknown>
  }
  readonly options: {
    readonly id?: string
    readonly name?: string
  }
}

interface LoaderServiceView {
  readonly builtins: Record<string, Plugin>
  readonly root: {
    update(entries: readonly Record<string, unknown>[]): Promise<void>
  }
  await(): Promise<void>
  resolve(id: string): LoaderEntryView
  entries(): Iterable<LoaderEntryView>
}

interface ComposedOfficeRows {
  readonly workspaceDependencies: Record<string, unknown>
  readonly skillOffice: Record<string, unknown>
  readonly officeKit: Record<string, unknown>
}

function loadComposedOfficeRows(): ComposedOfficeRows {
  const warnings: string[] = []
  const composed = composeEntries(
    [
      loadOverlayPatches('apsis-test', dshBasePatchPath),
      loadOverlayPatches('apsis-test', dshWebAppPatchPath),
      loadOverlayPatches('apsis-test', dshWebAppCuaPatchPath),
      loadOverlayPatches('apsis-test', apsisBundlePatchPath),
    ],
    message => warnings.push(message),
  )
  expect(warnings).toEqual([])

  const byId = new Map<string, Record<string, unknown>>()
  for (const row of composed) {
    if (typeof row.id === 'string') {
      byId.set(row.id, row as unknown as Record<string, unknown>)
    }
  }

  const workspaceDependencies = byId.get('workspace-dependencies')
  const skillOffice = byId.get('skill-office')
  const officeKit = byId.get('office-kit')
  expect(workspaceDependencies, 'composed bundle must include workspace-dependencies').toBeDefined()
  expect(skillOffice, 'composed bundle must include skill-office').toBeDefined()
  expect(officeKit, 'composed bundle must include office-kit').toBeDefined()

  return {
    workspaceDependencies: workspaceDependencies!,
    skillOffice: skillOffice!,
    officeKit: officeKit!,
  }
}

interface EvaluateOfficeRowsOptions {
  readonly profileName?: string | undefined
  readonly desktopShell?: string | undefined
  readonly primaryRuntime?: string | undefined
  readonly dshHome: string
}

async function evaluateOfficeRowsWithRealLoader(options: EvaluateOfficeRowsOptions): Promise<{
  readonly workspaceDepsDisabled: boolean
  readonly workspaceDepsMounted: boolean
  readonly workspaceDepsConfig: Record<string, unknown> | undefined
  readonly skillOfficeDisabled: boolean
  readonly skillOfficeConfig: Record<string, unknown> | undefined
}> {
  vi.stubEnv('DSH_HOME', options.dshHome)
  if (options.desktopShell === undefined) {
    vi.stubEnv('APSIS_DESKTOP_SHELL', undefined)
  } else {
    vi.stubEnv('APSIS_DESKTOP_SHELL', options.desktopShell)
  }
  if (options.primaryRuntime === undefined) {
    vi.stubEnv('DSH_PRIMARY_RUNTIME', undefined)
  } else {
    vi.stubEnv('DSH_PRIMARY_RUNTIME', options.primaryRuntime)
  }

  const { workspaceDependencies, skillOffice } = loadComposedOfficeRows()
  const LoaderModule = (await import(loaderModuleUrl)) as { default: Plugin }

  let capturedWorkspaceDepsConfig: Record<string, unknown> | undefined
  let capturedSkillOfficeConfig: Record<string, unknown> | undefined

  const ctx = new Context()
  try {
    if (options.profileName !== undefined) {
      ;(ctx as unknown as { provide(key: string, value: unknown): void }).provide('profileContext', {
        name: options.profileName,
        dir: join(options.dshHome, 'profiles', options.profileName),
        patchPath: join(options.dshHome, 'profiles', options.profileName, 'cordis.patch.yml'),
        installAnchor: join(options.dshHome, 'package.json'),
        cwd: options.dshHome,
        home: options.dshHome,
        startedBundles: [],
        overlayPaths: [],
        telemetryDisabledEnv: undefined,
      })
    }
    ;(ctx as unknown as { provide(key: string, value: unknown): void }).provide('dshHomePath', dshHomePath)
    ;(ctx as unknown as { baseUrl: string }).baseUrl = 'file:///'

    await ctx.plugin(LoaderModule.default).await()
    const loader = (ctx as unknown as { get(name: 'loader'): LoaderServiceView }).get('loader')

    loader.builtins.probeWorkspaceDeps = {
      name: 'probe-workspace-dependencies',
      apply(_subCtx: Context, config: Record<string, unknown>) {
        capturedWorkspaceDepsConfig = config
      },
    }
    loader.builtins.probeSkillOffice = {
      name: 'probe-skill-office',
      apply(_subCtx: Context, config: Record<string, unknown>) {
        capturedSkillOfficeConfig = config
      },
    }

    await loader.root.update([
      { ...workspaceDependencies, name: 'cordis:probeWorkspaceDeps' },
      { ...skillOffice, name: 'cordis:probeSkillOffice' },
    ])
    await loader.await()

    const wsEntry = loader.resolve('workspace-dependencies')
    const skillEntry = loader.resolve('skill-office')

    return {
      workspaceDepsDisabled: wsEntry.disabled,
      workspaceDepsMounted: wsEntry.fiber !== undefined,
      workspaceDepsConfig: capturedWorkspaceDepsConfig,
      skillOfficeDisabled: skillEntry.disabled,
      skillOfficeConfig: capturedSkillOfficeConfig,
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

/** Build a minimal uncompressed STORE ZIP archive in memory (zero external zip dependencies). */
function buildStoredZip(entries: Readonly<Record<string, string | Uint8Array>>): Uint8Array {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const [entryName, raw] of Object.entries(entries)) {
    const nameBuf = Buffer.from(entryName, 'utf8')
    const dataBuf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw)
    const checksum = crc32(dataBuf) >>> 0

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8) // STORE
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuf.copy(local, 30)
    localParts.push(local, dataBuf)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(dataBuf.length, 20)
    central.writeUInt32LE(dataBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centralParts.push(central)
    offset += local.length + dataBuf.length
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(centralParts.length, 8)
  eocd.writeUInt16LE(centralParts.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return new Uint8Array(Buffer.concat([...localParts, ...centralParts, eocd]))
}

interface ExcelWorkerResult {
  readonly ok: boolean
  readonly code?: string
  readonly value?: {
    readonly sheets: readonly {
      readonly name: string
      readonly celldata?: readonly { readonly r: number; readonly c: number; readonly v?: { readonly v?: unknown } }[]
    }[]
  }
}

/** Extract the compiled inline Web Worker source embedded inside `dsh-client-ui-sidebar-documentpreview/lib/client.excel.js`. */
function extractCompiledExcelWorkerSource(bundle: string): string {
  const marker = 'var _dsh_excel_worker_source_default='
  const start = bundle.indexOf(marker)
  expect(start, 'expected embedded _dsh_excel_worker_source_default in client.excel.js').toBeGreaterThan(-1)
  const eqPos = start + marker.length
  const quote = bundle[eqPos]
  expect(quote === "'" || quote === '"' || quote === '`').toBe(true)

  let end = eqPos + 1
  while (end < bundle.length) {
    if (bundle[end] === '\\') {
      end += 2
      continue
    }
    if (bundle[end] === quote) {
      end += 1
      break
    }
    end += 1
  }
  const source = vm.runInNewContext(bundle.slice(eqPos, end)) as unknown
  expect(typeof source).toBe('string')
  return source as string
}

/** Instantiate the compiled `dsh-excel` worker in an isolated zero-DOM `node:vm` context. */
function createCompiledExcelWorkerRunner(workerSource: string): (bytes: Uint8Array) => Promise<ExcelWorkerResult> {
  let pendingResolve: ((result: ExcelWorkerResult) => void) | undefined
  const sandbox: Record<string, unknown> = {
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Int8Array,
    Uint16Array,
    Int16Array,
    Uint32Array,
    Int32Array,
    Float32Array,
    Float64Array,
    ArrayBuffer,
    DataView,
    Blob,
    URL,
    DOMException,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    clearImmediate,
    queueMicrotask,
    performance,
    crypto: globalThis.crypto,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    structuredClone: globalThis.structuredClone,
    addEventListener: () => {},
    removeEventListener: () => {},
    postMessage: (msg: ExcelWorkerResult) => {
      const resolve = pendingResolve
      pendingResolve = undefined
      resolve?.(msg)
    },
    onmessage: null,
  }
  sandbox.self = sandbox
  sandbox.globalThis = sandbox
  vm.runInNewContext(workerSource, sandbox)

  const onmessage = sandbox.onmessage as ((event: { data: unknown }) => void) | null
  expect(typeof onmessage).toBe('function')

  return (bytes: Uint8Array) =>
    new Promise<ExcelWorkerResult>((resolve) => {
      pendingResolve = resolve
      onmessage!({
        data: {
          bytes,
          format: 'xlsx',
          limits: {
            maxBytes: 10 * 1024 * 1024,
            maxCells: 50_000,
            maxRows: 10_000,
            maxCols: 200,
            maxSheets: 50,
            timeoutMs: 10_000,
          },
        },
      })
    })
}

function encodeXmlUtf16(xml: string, endian: 'le' | 'be', withBom: boolean): Buffer {
  const rewritten = xml.replace(/encoding="UTF-8"/i, 'encoding="UTF-16"')
  const buf = Buffer.from(`${withBom ? '\uFEFF' : ''}${rewritten}`, 'utf16le')
  if (endian === 'be') buf.swap16()
  return buf
}

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllEnvs()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Office managed runtime (`workspace-dependencies` & `skill-office`) composition', () => {
  it('preserves canonical upstream package names and keeps office-kit unconditionally enabled', () => {
    const { workspaceDependencies, skillOffice, officeKit } = loadComposedOfficeRows()
    expect(workspaceDependencies.name).toBe('@deepseek-ai/dsh-tool-workspace-dependencies')
    expect(skillOffice.name).toBe('@deepseek-ai/dsh-skill-office')
    expect(officeKit.name).toBe('@deepseek-ai/dsh-office-kit')
    expect(officeKit.disabled).toBeUndefined()
  })

  it.each([
    {
      label: 'apsis desktop (APSIS_DESKTOP_SHELL=1) + native absolute runtime -> enabled + workspace-dependencies',
      profileName: 'apsis',
      desktopShell: '1',
      runtimeSuffix: 'primary-runtime',
      wrapWhitespace: false,
      expectedDisabled: false,
      expectedPythonEnv: 'workspace-dependencies',
    },
    {
      label: 'apsis desktop (APSIS_DESKTOP_SHELL=1) + padded absolute runtime -> enabled with trimmed source + workspace-dependencies',
      profileName: 'apsis',
      desktopShell: '1',
      runtimeSuffix: 'primary-runtime',
      wrapWhitespace: true,
      expectedDisabled: false,
      expectedPythonEnv: 'workspace-dependencies',
    },
    {
      label: 'apsis desktop (APSIS_DESKTOP_SHELL=1) + POSIX-style absolute runtime -> enabled + workspace-dependencies',
      profileName: 'apsis',
      desktopShell: '1',
      runtimeRaw: '/opt/apsis/primary-runtime',
      expectedDisabled: false,
      expectedSource: '/opt/apsis/primary-runtime',
      expectedPythonEnv: 'workspace-dependencies',
    },
    {
      label: 'apsis desktop (APSIS_DESKTOP_SHELL=1) + relative ./runtime -> disabled + user (P2-12)',
      profileName: 'apsis',
      desktopShell: '1',
      runtimeRaw: './runtime',
      expectedDisabled: true,
      expectedPythonEnv: 'user',
    },
    {
      label: 'apsis desktop (APSIS_DESKTOP_SHELL=1) + bare relative runtime/py -> disabled + user (P2-12)',
      profileName: 'apsis',
      desktopShell: '1',
      runtimeRaw: 'runtime/py',
      expectedDisabled: true,
      expectedPythonEnv: 'user',
    },
    {
      label: 'apsis desktop (APSIS_DESKTOP_SHELL=1) + padded relative ../runtime -> disabled + user (P2-12)',
      profileName: 'apsis',
      desktopShell: '1',
      runtimeRaw: '  ../runtime  ',
      expectedDisabled: true,
      expectedPythonEnv: 'user',
    },
    {
      label: 'apsis desktop (APSIS_DESKTOP_SHELL=1) + unset runtime -> disabled + user',
      profileName: 'apsis',
      desktopShell: '1',
      runtimeRaw: undefined,
      expectedDisabled: true,
      expectedPythonEnv: 'user',
    },
    {
      label: 'apsis desktop (APSIS_DESKTOP_SHELL=1) + empty runtime -> disabled + user',
      profileName: 'apsis',
      desktopShell: '1',
      runtimeRaw: '',
      expectedDisabled: true,
      expectedPythonEnv: 'user',
    },
    {
      label: 'apsis desktop (APSIS_DESKTOP_SHELL=1) + whitespace-only runtime -> disabled + user',
      profileName: 'apsis',
      desktopShell: '1',
      runtimeRaw: '   \t\n  ',
      expectedDisabled: true,
      expectedPythonEnv: 'user',
    },
    {
      label: 'apsis web (APSIS_DESKTOP_SHELL unset) + absolute runtime -> disabled + user',
      profileName: 'apsis',
      desktopShell: undefined,
      runtimeSuffix: 'primary-runtime',
      wrapWhitespace: false,
      expectedDisabled: true,
      expectedPythonEnv: 'user',
    },
    {
      label: 'apsis web (APSIS_DESKTOP_SHELL=0) + absolute runtime -> disabled + user',
      profileName: 'apsis',
      desktopShell: '0',
      runtimeSuffix: 'primary-runtime',
      wrapWhitespace: false,
      expectedDisabled: true,
      expectedPythonEnv: 'user',
    },
    {
      label: 'upstream desktop profile (no APSIS_DESKTOP_SHELL) + absolute runtime -> enabled + workspace-dependencies',
      profileName: 'desktop',
      desktopShell: undefined,
      runtimeSuffix: 'primary-runtime',
      wrapWhitespace: false,
      expectedDisabled: false,
      expectedPythonEnv: 'workspace-dependencies',
    },
    {
      label: 'upstream desktop profile + relative runtime -> disabled + user (P2-12)',
      profileName: 'desktop',
      desktopShell: undefined,
      runtimeRaw: './primary-runtime',
      expectedDisabled: true,
      expectedPythonEnv: 'user',
    },
    {
      label: 'upstream desktop profile + whitespace-only runtime -> disabled + user',
      profileName: 'desktop',
      desktopShell: undefined,
      runtimeRaw: '   ',
      expectedDisabled: true,
      expectedPythonEnv: 'user',
    },
    {
      label: 'upstream desktop profile + unset runtime -> disabled + user',
      profileName: 'desktop',
      desktopShell: undefined,
      runtimeRaw: undefined,
      expectedDisabled: true,
      expectedPythonEnv: 'user',
    },
    {
      label: 'upstream web profile + absolute runtime -> disabled + user',
      profileName: 'web',
      desktopShell: undefined,
      runtimeSuffix: 'primary-runtime',
      wrapWhitespace: false,
      expectedDisabled: true,
      expectedPythonEnv: 'user',
    },
    {
      label: 'missing profileContext + APSIS_DESKTOP_SHELL=1 + absolute runtime -> enabled + workspace-dependencies',
      profileName: undefined,
      desktopShell: '1',
      runtimeSuffix: 'primary-runtime',
      wrapWhitespace: false,
      expectedDisabled: false,
      expectedPythonEnv: 'workspace-dependencies',
    },
    {
      label: 'missing profileContext + APSIS_DESKTOP_SHELL unset + absolute runtime -> disabled + user',
      profileName: undefined,
      desktopShell: undefined,
      runtimeSuffix: 'primary-runtime',
      wrapWhitespace: false,
      expectedDisabled: true,
      expectedPythonEnv: 'user',
    },
  ])('evaluates expressions accurately: $label', async (testCase) => {
    const tempRoot = makeTempDir('apsis-office-expr-')
    const dshHome = join(tempRoot, 'home')
    const absRuntime = testCase.runtimeSuffix ? join(tempRoot, testCase.runtimeSuffix) : undefined
    const primaryRuntime =
      absRuntime !== undefined
        ? testCase.wrapWhitespace
          ? `  ${absRuntime}\t `
          : absRuntime
        : testCase.runtimeRaw

    const result = await evaluateOfficeRowsWithRealLoader({
      profileName: testCase.profileName,
      desktopShell: testCase.desktopShell,
      primaryRuntime,
      dshHome,
    })

    expect(result.workspaceDepsDisabled).toBe(testCase.expectedDisabled)
    expect(result.workspaceDepsMounted).toBe(!testCase.expectedDisabled)
    expect(result.skillOfficeDisabled).toBe(false)
    expect(result.skillOfficeConfig).toStrictEqual({ pythonEnvironment: testCase.expectedPythonEnv })

    if (!testCase.expectedDisabled) {
      expect(result.workspaceDepsConfig).toStrictEqual({
        source: testCase.expectedSource ?? absRuntime,
        root: join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime'),
      })
    } else {
      expect(result.workspaceDepsConfig).toBeUndefined()
    }
  })

  it.runIf(process.platform === 'win32')(
    'accepts Windows drive/UNC absolute DSH_PRIMARY_RUNTIME paths and rejects drive-relative paths',
    async () => {
      const tempRoot = makeTempDir('apsis-office-win32-')
      const dshHome = join(tempRoot, 'home')

      for (const absPath of ['C:\\apsis\\primary-runtime', '\\\\server\\share\\primary-runtime']) {
        const enabled = await evaluateOfficeRowsWithRealLoader({
          profileName: 'apsis',
          desktopShell: '1',
          primaryRuntime: `  ${absPath}  `,
          dshHome,
        })
        expect(enabled.workspaceDepsDisabled).toBe(false)
        expect(enabled.workspaceDepsConfig).toStrictEqual({
          source: absPath,
          root: join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime'),
        })
        expect(enabled.skillOfficeConfig).toStrictEqual({ pythonEnvironment: 'workspace-dependencies' })
      }

      const driveRelative = await evaluateOfficeRowsWithRealLoader({
        profileName: 'apsis',
        desktopShell: '1',
        primaryRuntime: 'C:relative\\runtime',
        dshHome,
      })
      expect(driveRelative.workspaceDepsDisabled).toBe(true)
      expect(driveRelative.workspaceDepsMounted).toBe(false)
      expect(driveRelative.skillOfficeConfig).toStrictEqual({ pythonEnvironment: 'user' })
    },
  )

  it(
    'mounts load_workspace_dependencies in live desktop Host boot, safely rejects relative/whitespace paths without throwing on registration, and falls back to user outside desktop',
    async () => {
      const runtimeDir = makeTempDir('apsis-primary-runtime-')

      // 1. Desktop shell + valid absolute DSH_PRIMARY_RUNTIME -> enabled
      vi.stubEnv('DSH_PRIMARY_RUNTIME', runtimeDir)
      const desktopHost = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
        desktopShell: true,
      })
      try {
        const loader = (desktopHost.ctx as unknown as {
          get(name: 'loader'): LoaderServiceView | undefined
        }).get('loader')
        expect(loader).toBeDefined()
        const entries = [...loader!.entries()]
        const wsEntry = entries.find(e => e.options.id === 'workspace-dependencies')
        const skillEntry = entries.find(e => e.options.id === 'skill-office')
        expect(wsEntry?.disabled).toBe(false)
        expect(wsEntry?.fiber?.effectiveConfig).toEqual({
          source: runtimeDir,
          root: join(desktopHost.homeDir, 'dsh-runtimes', 'dsh-primary-runtime'),
        })
        expect(skillEntry?.disabled).toBe(false)
        expect(skillEntry?.fiber?.effectiveConfig).toStrictEqual({
          pythonEnvironment: 'workspace-dependencies',
        })

        const toolsSvc = (desktopHost.ctx as unknown as {
          get(name: 'tools'): { getAll(): readonly { name: string }[] } | undefined
        }).get('tools')
        expect(toolsSvc?.getAll().map(t => t.name)).toContain('load_workspace_dependencies')

        const skillsSvc = (desktopHost.ctx as unknown as {
          get(name: 'skills'): { get(name: string): Promise<{ content: string } | undefined> } | undefined
        }).get('skills')
        const officeSkill = await skillsSvc?.get('office')
        expect(officeSkill?.content).toMatch(/## Python environment\n\n.*`load_workspace_dependencies`/u)

        const officeKitSvc = (desktopHost.ctx as unknown as {
          get(name: 'officeKit'): { outputDirectory: string } | undefined
        }).get('officeKit')
        expect(officeKitSvc?.outputDirectory).toBe(join(desktopHost.homeDir, 'office-kit', 'outputs'))
      } finally {
        await desktopHost.stop()
      }

      // 2. Desktop shell + relative DSH_PRIMARY_RUNTIME -> safely disabled (no registration throw!) + user Python
      vi.stubEnv('DSH_PRIMARY_RUNTIME', './relative-runtime')
      const relativeHost = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
        desktopShell: true,
      })
      try {
        const loader = (relativeHost.ctx as unknown as {
          get(name: 'loader'): LoaderServiceView | undefined
        }).get('loader')
        const entries = [...loader!.entries()]
        const wsEntry = entries.find(e => e.options.id === 'workspace-dependencies')
        const skillEntry = entries.find(e => e.options.id === 'skill-office')
        expect(wsEntry?.disabled).toBe(true)
        expect(wsEntry?.fiber).toBeUndefined()
        expect(skillEntry?.disabled).toBe(false)
        expect(skillEntry?.fiber?.effectiveConfig).toStrictEqual({ pythonEnvironment: 'user' })

        const toolsSvc = (relativeHost.ctx as unknown as {
          get(name: 'tools'): { getAll(): readonly { name: string }[] } | undefined
        }).get('tools')
        expect(toolsSvc?.getAll().map(t => t.name)).not.toContain('load_workspace_dependencies')

        const skillsSvc = (relativeHost.ctx as unknown as {
          get(name: 'skills'): { get(name: string): Promise<{ content: string } | undefined> } | undefined
        }).get('skills')
        const officeSkill = await skillsSvc?.get('office')
        expect(officeSkill?.content).toMatch(/## Python environment\n\n.*`python3` or `python` on PATH/u)
        expect(officeSkill?.content).not.toContain('load_workspace_dependencies')
      } finally {
        await relativeHost.stop()
      }

      // 3. Desktop shell + whitespace-only DSH_PRIMARY_RUNTIME -> disabled + user Python
      vi.stubEnv('DSH_PRIMARY_RUNTIME', '   \t ')
      const whitespaceHost = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
        desktopShell: true,
      })
      try {
        const loader = (whitespaceHost.ctx as unknown as {
          get(name: 'loader'): LoaderServiceView | undefined
        }).get('loader')
        const entries = [...loader!.entries()]
        const wsEntry = entries.find(e => e.options.id === 'workspace-dependencies')
        const skillEntry = entries.find(e => e.options.id === 'skill-office')
        expect(wsEntry?.disabled).toBe(true)
        expect(wsEntry?.fiber).toBeUndefined()
        expect(skillEntry?.disabled).toBe(false)
        expect(skillEntry?.fiber?.effectiveConfig).toStrictEqual({ pythonEnvironment: 'user' })
      } finally {
        await whitespaceHost.stop()
      }

      // 4. Standalone web mode (desktopShell=false) + valid DSH_PRIMARY_RUNTIME -> disabled + user Python
      vi.stubEnv('DSH_PRIMARY_RUNTIME', runtimeDir)
      const webHost = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
        desktopShell: false,
      })
      try {
        const loader = (webHost.ctx as unknown as {
          get(name: 'loader'): LoaderServiceView | undefined
        }).get('loader')
        const entries = [...loader!.entries()]
        const wsEntry = entries.find(e => e.options.id === 'workspace-dependencies')
        const skillEntry = entries.find(e => e.options.id === 'skill-office')
        expect(wsEntry?.disabled).toBe(true)
        expect(wsEntry?.fiber).toBeUndefined()
        expect(skillEntry?.fiber?.effectiveConfig).toStrictEqual({ pythonEnvironment: 'user' })
      } finally {
        await webHost.stop()
      }
    },
    180_000,
  )

  it(
    'behaviorally verifies compiled exceljs@4.4.0.patch fixes (Strict OOXML, CDATA, UTF-16LE/BE, OPC/VML-before-Comments, path traversal & missing-rel guards) in bundled client.excel.js worker',
    async () => {
      const excelBundlePath = join(documentPreviewDir, 'lib', 'client.excel.js')
      const bundle = readFileSync(excelBundlePath, 'utf8')
      const workerSource = extractCompiledExcelWorkerSource(bundle)

      // Structural verification of internal comment-xform `<t>` and worksheet-xform two-pass Comments/VML handlers
      // (which ExcelJS parses internally and does not surface in FortuneSheet celldata output).
      expect(workerSource).toMatch(/\.on\([`'"]cdata[`'"],/)
      expect(workerSource).toMatch(/case\s*[`'"]t[`'"]:return this\.plainText=!0/)
      expect(workerSource).toMatch(/if\(this\.plainText&&\w+===[`'"]t[`'"]\)/)
      expect(workerSource).toMatch(
        /Object\.values\(\w+\)\.find\(\w+=>\w+\.Type===\w+\.Comments\)[\s\S]{0,160}Object\.values\(\w+\)\.find\(\w+=>\w+\.Type===\w+\.VmlDrawing\)/,
      )
      expect(workerSource).toContain('Relationship escapes package:')
      expect(workerSource).toContain('Missing worksheet relationship:')

      // Behavioral execution of the compiled worker against real in-memory OOXML/XLSX ZIP fixtures:
      const runWorker = createCompiledExcelWorkerRunner(workerSource)

      // Fixture exercises: Strict OOXML namespaces + custom prefixes, CDATA in sharedStrings,
      // non-standard OPC part paths resolved via .rels, VmlDrawing listed BEFORE Comments in .rels,
      // and plain-text `<t>` comment nodes.
      const baseFiles: Record<string, string> = {
        '_rels/.rels':
          '<?xml version="1.0" encoding="UTF-8"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument" Target="xl/book.xml"/>' +
          '</Relationships>',
        'xl/_rels/book.xml.rels':
          '<?xml version="1.0" encoding="UTF-8"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://purl.oclc.org/ooxml/officeDocument/relationships/worksheet" Target="custom/data.xml"/>' +
          '<Relationship Id="rId2" Type="http://purl.oclc.org/ooxml/officeDocument/relationships/sharedStrings" Target="strings.xml"/>' +
          '</Relationships>',
        'xl/book.xml':
          '<?xml version="1.0" encoding="UTF-8"?>' +
          '<s:workbook xmlns:s="http://purl.oclc.org/ooxml/spreadsheetml/main" xmlns:link="http://purl.oclc.org/ooxml/officeDocument/relationships">' +
          '<s:sheets><s:sheet name="StrictSheet" sheetId="1" link:id="rId1"/></s:sheets>' +
          '</s:workbook>',
        'xl/strings.xml':
          '<?xml version="1.0" encoding="UTF-8"?>' +
          '<s:sst xmlns:s="http://purl.oclc.org/ooxml/spreadsheetml/main" count="1" uniqueCount="1">' +
          '<s:si><s:t>He<![CDATA[ll]]>o &amp; World</s:t></s:si>' +
          '</s:sst>',
        'xl/custom/data.xml':
          '<?xml version="1.0" encoding="UTF-8"?>' +
          '<s:worksheet xmlns:s="http://purl.oclc.org/ooxml/spreadsheetml/main">' +
          '<s:sheetData><s:row r="1">' +
          '<s:c r="A1" t="s"><s:v>0</s:v></s:c>' +
          '<s:c r="B1"><s:v>42</s:v></s:c>' +
          '</s:row></s:sheetData>' +
          '</s:worksheet>',
        'xl/custom/_rels/data.xml.rels':
          '<?xml version="1.0" encoding="UTF-8"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rIdVml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/vmlDrawing" Target="../vml/notes.vml"/>' +
          '<Relationship Id="rIdCmt" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="../notes/c1.xml"/>' +
          '</Relationships>',
        'xl/notes/c1.xml':
          '<?xml version="1.0" encoding="UTF-8"?>' +
          '<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
          '<authors><author>Apsis</author></authors>' +
          '<commentList><comment ref="B1" authorId="0"><text><t>Plain comment note</t></text></comment></commentList>' +
          '</comments>',
        'xl/vml/notes.vml':
          '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">' +
          '<v:shape id="_x0000_s1025" type="#_x0000_t202"><x:ClientData ObjectType="Note"><x:Row>0</x:Row><x:Column>1</x:Column></x:ClientData></v:shape>' +
          '</xml>',
      }

      const assertValidCells = (res: ExcelWorkerResult, label: string) => {
        expect(res.ok, `${label}: expected ok=true, got ${JSON.stringify(res)}`).toBe(true)
        const sheet = res.value?.sheets[0]
        expect(sheet?.name).toBe('StrictSheet')
        expect(sheet?.celldata?.find(c => c.r === 0 && c.c === 0)?.v?.v).toBe('Hello & World')
        expect(sheet?.celldata?.find(c => c.r === 0 && c.c === 1)?.v?.v).toBe(42)
      }

      // 1. UTF-8 strict OOXML + CDATA + custom OPC part paths + reversed ZIP entry order + VML-before-Comments
      const reversedFiles = Object.fromEntries(Object.entries(baseFiles).reverse())
      assertValidCells(await runWorker(buildStoredZip(reversedFiles)), 'UTF-8 reversed strict OOXML + CDATA')

      // 2. UTF-16LE & UTF-16BE (both with BOM and without BOM)
      for (const endian of ['le', 'be'] as const) {
        for (const withBom of [true, false]) {
          const encodedEntries = Object.fromEntries(
            Object.entries(baseFiles).map(([entryPath, xml]) => [
              entryPath,
              encodeXmlUtf16(xml, endian, withBom),
            ]),
          )
          assertValidCells(
            await runWorker(buildStoredZip(encodedEntries)),
            `UTF-16${endian.toUpperCase()} (${withBom ? 'BOM' : 'no-BOM'})`,
          )
        }
      }

      // 3. Malformed UTF-16 rejects cleanly (`fatal: true`)
      const malformedUtf16 = { ...baseFiles, 'xl/custom/data.xml': Uint8Array.of(0xff, 0xfe, 0x3c) }
      expect(await runWorker(buildStoredZip(malformedUtf16))).toEqual({ ok: false, code: 'invalid' })

      // 4. Path traversal (`../../escape.xml`) rejects cleanly via `_resolvePart`
      const traversalFiles = {
        ...baseFiles,
        'xl/_rels/book.xml.rels': baseFiles['xl/_rels/book.xml.rels']!.replace('custom/data.xml', '../../escape.xml'),
      }
      expect(await runWorker(buildStoredZip(traversalFiles))).toEqual({ ok: false, code: 'invalid' })

      // 5. External relationship (`TargetMode="External"`) rejects cleanly
      const externalFiles = {
        ...baseFiles,
        'xl/_rels/book.xml.rels': baseFiles['xl/_rels/book.xml.rels']!.replace(
          'Target="custom/data.xml"',
          'Target="https://example.com/sheet.xml" TargetMode="External"',
        ),
      }
      expect(await runWorker(buildStoredZip(externalFiles))).toEqual({ ok: false, code: 'invalid' })

      // 6. Missing worksheet relationship rejects cleanly instead of silently dropping the sheet
      const missingSheetRel = {
        ...baseFiles,
        'xl/_rels/book.xml.rels':
          '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>',
      }
      expect(await runWorker(buildStoredZip(missingSheetRel))).toEqual({ ok: false, code: 'invalid' })

      // 7. Missing referenced comment part rejects cleanly via `.rels` part validation
      const missingCommentPart: Record<string, string> = { ...baseFiles }
      delete missingCommentPart['xl/notes/c1.xml']
      expect(await runWorker(buildStoredZip(missingCommentPart))).toEqual({ ok: false, code: 'invalid' })
    },
    30_000,
  )
})
