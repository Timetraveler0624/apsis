import { Context } from '@deepseek-ai/cordis'
import Lsp, { LspError, LspProviderId, type LspProvider } from '@deepseek-ai/dsh-lsp'
import * as LspStdioPlugin from '@deepseek-ai/dsh-lsp-stdio'
import {
  SubprocessExecutableNotFoundError,
  type SubprocessHandle,
  type SubprocessSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { afterEach, describe, expect, it, vi } from 'vitest'
import LspAutoPlugin, {
  BUILTIN_LSP_CATALOG,
  CORDIS_INSPECT_PROVIDER_ID,
  DEFAULT_PROBE_TIMEOUT_MS,
  MAX_TIMER_DELAY_MS,
  apply as applyLspAuto,
  collectManualLspExtensions,
  inject as lspAutoInject,
  name as lspAutoName,
  type ApsisLspAutoSnapshot,
} from '../src/lsp-auto.js'

interface FakeSubprocessOptions {
  readonly binaries?: Readonly<Record<string, string>>
  readonly resolveImpl?: (
    command: string,
    env?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ) => Promise<string>
}

interface TestHarness {
  readonly ctx: Context
  readonly resolvedCalls: string[]
  readonly observedSignals: AbortSignal[]
  readonly spawnCalls: SubprocessSpawnSpec[]
  readonly loggerError: ReturnType<typeof vi.fn>
  readonly loggerWarn: ReturnType<typeof vi.fn>
  dispose(): Promise<void>
}

function createFakeFs() {
  return {
    async resolve(path: string) {
      return { targetKey: path, path }
    },
    async stat() {
      return { type: 'directory' as const, size: 0 }
    },
    contains() {
      return true
    },
    processPath(target: { path: string }) {
      return target.path
    },
    fileUrl(target: { path: string }) {
      return `file://${target.path.startsWith('/') ? '' : '/'}${target.path}`
    },
    async streamText() {
      async function* gen() {
        yield 'export const x = 1\n'
      }
      return gen()
    },
  }
}

async function createTestHarness(options: FakeSubprocessOptions = {}): Promise<TestHarness> {
  const ctx = new Context()
  const loggerError = vi.fn()
  const loggerWarn = vi.fn()

  // Capture every structured error/warn record emitted by any fiber on this Context.
  ctx.logger.exporter({
    export(message) {
      if (message.type === 'error') loggerError(message)
      if (message.type === 'warn') loggerWarn(message)
    },
  })

  const resolvedCalls: string[] = []
  const observedSignals: AbortSignal[] = []
  const spawnCalls: SubprocessSpawnSpec[] = []
  const binaries = options.binaries ?? {}
  const resolvedValues = new Set(Object.values(binaries))

  const fakeSubprocess = {
    async resolveExecutable(
      command: string,
      env?: Readonly<Record<string, string>>,
      signal?: AbortSignal,
    ): Promise<string> {
      resolvedCalls.push(command)
      if (signal) observedSignals.push(signal)
      signal?.throwIfAborted()
      if (options.resolveImpl) {
        return options.resolveImpl(command, env, signal)
      }
      if (Object.hasOwn(binaries, command)) {
        return binaries[command]!
      }
      if (resolvedValues.has(command)) {
        return command
      }
      throw new SubprocessExecutableNotFoundError(`mock: "${command}" was not found on PATH`)
    },
    spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
      spawnCalls.push(spec)
      throw new Error(`unexpected spawn in unit test for ${spec.argv.join(' ')}`)
    },
    async terminalEnvironment() {
      return { platform: 'posix' as const }
    },
    async spawnTerminal() {
      throw new Error('not implemented in unit test')
    },
  }

  ctx.provide('fs', createFakeFs() as never)
  ctx.provide('subprocess', fakeSubprocess as never)
  await ctx.plugin(Lsp)

  return {
    ctx,
    resolvedCalls,
    observedSignals,
    spawnCalls,
    loggerError,
    loggerWarn,
    dispose: async () => {
      await ctx.fiber.dispose()
    },
  }
}

function serverOf(snapshot: ApsisLspAutoSnapshot, id: string) {
  const found = snapshot.servers.find(server => server.id === id)
  if (!found) throw new Error(`missing server record "${id}"`)
  return found
}

describe('@apsis-ai/core-infra/lsp-auto', () => {
  const harnesses: TestHarness[] = []
  const track = (harness: TestHarness): TestHarness => {
    harnesses.push(harness)
    return harness
  }

  afterEach(async () => {
    while (harnesses.length > 0) {
      await harnesses.pop()!.dispose()
    }
  })

  it('exports non-overlapping 8-language catalog and preserves Cordis inject metadata on both default and namespace exports', async () => {
    expect(lspAutoName).toBe('apsis-lsp-auto')
    expect(lspAutoInject).toEqual(['fs', 'lsp', 'subprocess'])
    expect(LspAutoPlugin.name).toBe('apsis-lsp-auto')
    expect(LspAutoPlugin.inject).toEqual(['fs', 'lsp', 'subprocess'])
    expect(DEFAULT_PROBE_TIMEOUT_MS).toBe(5_000)

    expect(BUILTIN_LSP_CATALOG.map(g => g.id)).toEqual([
      'typescript',
      'python',
      'rust',
      'go',
      'cpp',
      'lua',
      'java',
      'zig',
    ])

    const seenExtensions = new Set<string>()
    for (const group of BUILTIN_LSP_CATALOG) {
      expect(group.providerId).toBe(`apsis-auto-${group.id}`)
      expect(group.candidates.length).toBeGreaterThan(0)
      for (const ext of Object.keys(group.extensionToLanguage)) {
        expect(seenExtensions.has(ext), `duplicate extension ${ext}`).toBe(false)
        seenExtensions.add(ext)
      }
    }

    // Verify Cordis actually enforces `inject`: mounting before `lsp` stays pending until `lsp` arrives.
    const ctx = new Context()
    ctx.provide('fs', createFakeFs() as never)
    ctx.provide('subprocess', {
      async resolveExecutable(cmd: string) {
        throw new SubprocessExecutableNotFoundError(`missing ${cmd}`)
      },
      spawn() {
        throw new Error('unused')
      },
      async terminalEnvironment() {
        return { platform: 'posix' as const }
      },
      async spawnTerminal() {
        throw new Error('unused')
      },
    } as never)

    const fork = ctx.plugin(LspAutoPlugin)
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(ctx.get('apsisLspAuto')).toBeUndefined()

    await ctx.plugin(Lsp)
    await fork
    const service = ctx.get('apsisLspAuto')
    expect(service).toBeDefined()
    const snap = await service!.ready()
    expect(snap.settled).toBe(true)
    expect(snap.activeCount).toBe(0)
    await ctx.fiber.dispose()
  })

  it('handles empty PATH cleanly with 0 active servers, 0 errors/warnings, and non-blocking startup', async () => {
    const harness = track(await createTestHarness())
    await harness.ctx.plugin(LspAutoPlugin)

    const service = harness.ctx.get('apsisLspAuto')
    expect(service).toBeDefined()
    expect(service!.isDisposed).toBe(false)

    const snap = await service!.ready()
    expect(snap.enabled).toBe(true)
    expect(snap.settled).toBe(true)
    expect(snap.activeCount).toBe(0)
    expect(snap.servers).toHaveLength(8)
    for (const server of snap.servers) {
      expect(server.status).toBe('not-found')
    }

    expect(harness.spawnCalls).toHaveLength(0)
    expect(harness.loggerError).not.toHaveBeenCalled()
    expect(harness.loggerWarn).not.toHaveBeenCalled()

    await expect(
      harness.ctx.lsp.query({
        operation: 'hover',
        filePath: '/workspace/index.ts',
        position: { line: 0, character: 0 },
        workspaceRoot: '/workspace',
      }),
    ).rejects.toMatchObject({ code: 'LSP_UNAVAILABLE' })
  })

  it('selects highest-priority candidate within typescript and python groups and stays strictly lazy', async () => {
    const harness = track(
      await createTestHarness({
        binaries: {
          vtsls: '/opt/bin/vtsls',
          'typescript-language-server': '/opt/bin/typescript-language-server',
          'basedpyright-langserver': '/opt/bin/basedpyright-langserver',
          'pyright-langserver': '/opt/bin/pyright-langserver',
          pylsp: '/opt/bin/pylsp',
        },
      }),
    )

    await harness.ctx.plugin(LspAutoPlugin)
    const snap = await harness.ctx.apsisLspAuto.ready()

    expect(snap.activeCount).toBe(2)
    expect(serverOf(snap, 'typescript')).toMatchObject({
      status: 'active',
      command: 'vtsls',
      executable: '/opt/bin/vtsls',
      args: ['--stdio'],
    })
    expect(serverOf(snap, 'python')).toMatchObject({
      status: 'active',
      command: 'basedpyright-langserver',
      executable: '/opt/bin/basedpyright-langserver',
      args: ['--stdio'],
    })

    // Lower-priority candidates must never be probed once higher-priority candidate matched.
    expect(harness.resolvedCalls).not.toContain('typescript-language-server')
    expect(harness.resolvedCalls).not.toContain('pyright-langserver')
    expect(harness.resolvedCalls).not.toContain('pylsp')

    // Short-circuited in guarded child context: dsh-lsp-stdio must NOT perform a redundant
    // second resolveExecutable lookup for the already-resolved absolute path.
    expect(harness.resolvedCalls.filter(c => c === 'vtsls')).toHaveLength(1)
    expect(harness.resolvedCalls).not.toContain('/opt/bin/vtsls')
    expect(harness.resolvedCalls.filter(c => c === 'basedpyright-langserver')).toHaveLength(1)
    expect(harness.resolvedCalls).not.toContain('/opt/bin/basedpyright-langserver')

    // Strictly lazy: zero language servers spawned until first query.
    expect(harness.spawnCalls).toHaveLength(0)
    expect(harness.loggerError).not.toHaveBeenCalled()
    expect(harness.loggerWarn).not.toHaveBeenCalled()
  })

  it('falls back to secondary candidates when higher-priority candidates are missing', async () => {
    const harness = track(
      await createTestHarness({
        binaries: {
          'typescript-language-server': '/usr/local/bin/typescript-language-server',
          'pyright-langserver': '/usr/local/bin/pyright-langserver',
          pylsp: '/usr/local/bin/pylsp',
        },
      }),
    )

    await harness.ctx.plugin(LspAutoPlugin)
    const snap = await harness.ctx.apsisLspAuto.ready()

    expect(snap.activeCount).toBe(2)
    expect(serverOf(snap, 'typescript')).toMatchObject({
      status: 'active',
      command: 'typescript-language-server',
      executable: '/usr/local/bin/typescript-language-server',
      args: ['--stdio'],
    })
    expect(serverOf(snap, 'python')).toMatchObject({
      status: 'active',
      command: 'pyright-langserver',
      executable: '/usr/local/bin/pyright-langserver',
      args: ['--stdio'],
    })
    expect(harness.resolvedCalls).not.toContain('pylsp')
  })

  it('honors enabled: false with zero probes and case-insensitive disabledServers by group id or provider id', async () => {
    const disabledAll = track(
      await createTestHarness({
        binaries: {
          vtsls: '/opt/bin/vtsls',
          gopls: '/opt/bin/gopls',
        },
      }),
    )
    await disabledAll.ctx.plugin(LspAutoPlugin, { enabled: false })
    const offSnap = await disabledAll.ctx.apsisLspAuto.ready()
    expect(offSnap.enabled).toBe(false)
    expect(offSnap.settled).toBe(true)
    expect(offSnap.activeCount).toBe(0)
    expect(offSnap.servers.every(s => s.status === 'disabled')).toBe(true)
    expect(disabledAll.resolvedCalls).toHaveLength(0)

    const partial = track(
      await createTestHarness({
        binaries: {
          vtsls: '/opt/bin/vtsls',
          'basedpyright-langserver': '/opt/bin/basedpyright-langserver',
          gopls: '/opt/bin/gopls',
        },
      }),
    )
    await partial.ctx.plugin(LspAutoPlugin, {
      disabledServers: ['  TypeScript  ', 'APSIS-AUTO-PYTHON', '  '],
    })
    const partialSnap = await partial.ctx.apsisLspAuto.ready()

    expect(serverOf(partialSnap, 'typescript').status).toBe('disabled')
    expect(serverOf(partialSnap, 'python').status).toBe('disabled')
    expect(serverOf(partialSnap, 'go')).toMatchObject({
      status: 'active',
      command: 'gopls',
      executable: '/opt/bin/gopls',
      args: [],
    })
    expect(partialSnap.activeCount).toBe(1)
    expect(partial.resolvedCalls).not.toContain('vtsls')
    expect(partial.resolvedCalls).not.toContain('basedpyright-langserver')
    expect(partial.loggerError).not.toHaveBeenCalled()
    expect(partial.loggerWarn).not.toHaveBeenCalled()
  })

  it('isolates per-server LSP_CONFLICT silently while keeping non-conflicting servers active and manual providers intact', async () => {
    const harness = track(
      await createTestHarness({
        binaries: {
          vtsls: '/opt/bin/vtsls',
          'basedpyright-langserver': '/opt/bin/basedpyright-langserver',
        },
      }),
    )

    const manualProvider: LspProvider = {
      id: LspProviderId('user-manual-ts'),
      extensionToLanguage: { '.ts': 'typescript' },
      async query() {
        return {
          kind: 'hover',
          hover: { contents: 'from manual ts provider' },
        }
      },
    }
    const disposeManual = harness.ctx.lsp.registerProvider(manualProvider)

    const unhandledRejections: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandledRejections.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      const fork = harness.ctx.plugin(LspAutoPlugin)
      await fork
      const snap = await harness.ctx.apsisLspAuto.ready()

      expect(snap.settled).toBe(true)
      expect(snap.activeCount).toBe(1)
      expect(serverOf(snap, 'typescript')).toMatchObject({
        status: 'conflict',
        command: 'vtsls',
        executable: '/opt/bin/vtsls',
      })
      expect(serverOf(snap, 'typescript').reason).toContain('.ts')

      expect(serverOf(snap, 'python')).toMatchObject({
        status: 'active',
        command: 'basedpyright-langserver',
        executable: '/opt/bin/basedpyright-langserver',
      })

      expect(harness.loggerError).not.toHaveBeenCalled()
      expect(harness.loggerWarn).not.toHaveBeenCalled()

      // Manual `.ts` provider continues serving untouched.
      const tsHover = await harness.ctx.lsp.query({
        operation: 'hover',
        filePath: '/workspace/app.ts',
        position: { line: 0, character: 0 },
        workspaceRoot: '/workspace',
      })
      expect(tsHover).toEqual({
        kind: 'hover',
        hover: { contents: 'from manual ts provider' },
      })

      // Auto-detected `.py` route is genuinely registered on `ctx.lsp` (throws LSP_CONFLICT if re-registered).
      expect(() =>
        harness.ctx.lsp.registerProvider({
          id: LspProviderId('probe-py-collision'),
          extensionToLanguage: { '.py': 'python' },
          async query() {
            return { kind: 'hover', hover: null }
          },
        }),
      ).toThrow(LspError)

      // Disposing apsis-lsp-auto releases `.py` cleanly while preserving manual `.ts`.
      await fork.dispose()
      expect(harness.ctx.get('apsisLspAuto')).toBeUndefined()

      const disposeAfterUnload = harness.ctx.lsp.registerProvider({
        id: LspProviderId('post-unload-py'),
        extensionToLanguage: { '.py': 'python' },
        async query() {
          return { kind: 'hover', hover: { contents: 'replacement py' } }
        },
      })
      disposeAfterUnload()

      const tsHoverStillWorks = await harness.ctx.lsp.query({
        operation: 'hover',
        filePath: '/workspace/app.ts',
        position: { line: 0, character: 0 },
        workspaceRoot: '/workspace',
      })
      expect(tsHoverStillWorks).toEqual({
        kind: 'hover',
        hover: { contents: 'from manual ts provider' },
      })

      await new Promise(resolve => setTimeout(resolve, 20))
      expect(unhandledRejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      disposeManual()
    }
  })

  it('records timeout cleanly without error noise when a probe exceeds probeTimeoutMs while letting sibling groups activate', async () => {
    const hungSignals: AbortSignal[] = []
    const harness = track(
      await createTestHarness({
        resolveImpl: (command, _env, signal) => {
          if (command === 'vtsls') {
            if (signal) hungSignals.push(signal)
            // Never resolves on its own — verifies both AbortSignal cancellation and timeout bounding.
            return new Promise<string>(() => {})
          }
          if (command === 'gopls' || command === '/opt/bin/gopls') {
            return Promise.resolve('/opt/bin/gopls')
          }
          return Promise.reject(new SubprocessExecutableNotFoundError(`missing ${command}`))
        },
      }),
    )

    const start = Date.now()
    await harness.ctx.plugin(LspAutoPlugin, { probeTimeoutMs: 45 })
    const snap = await harness.ctx.apsisLspAuto.ready()
    const elapsedMs = Date.now() - start

    expect(elapsedMs).toBeLessThan(1_500)
    expect(snap.settled).toBe(true)
    expect(serverOf(snap, 'typescript').status).toBe('timeout')
    expect(serverOf(snap, 'go')).toMatchObject({
      status: 'active',
      command: 'gopls',
      executable: '/opt/bin/gopls',
    })
    expect(snap.activeCount).toBe(1)
    expect(hungSignals).toHaveLength(1)
    expect(hungSignals[0]!.aborted).toBe(true)
    expect(harness.loggerError).not.toHaveBeenCalled()
    expect(harness.loggerWarn).not.toHaveBeenCalled()
  })

  it('aborts in-flight probes cleanly on mid-probe disposal without blocking or registering leaked routes', async () => {
    let probesStarted = 0
    let resolveStarted!: () => void
    const startedPromise = new Promise<void>(resolve => {
      resolveStarted = resolve
    })

    const harness = track(
      await createTestHarness({
        resolveImpl: (_command, _env, signal) => {
          probesStarted += 1
          if (probesStarted >= 8) resolveStarted()
          return new Promise<string>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
        },
      }),
    )

    const fork = harness.ctx.plugin(LspAutoPlugin, { probeTimeoutMs: 30_000 })
    await fork
    const service = harness.ctx.apsisLspAuto
    expect(service.getSnapshot().settled).toBe(false)

    await startedPromise
    expect(harness.observedSignals.length).toBeGreaterThanOrEqual(8)
    expect(harness.observedSignals.every(sig => !sig.aborted)).toBe(true)

    const disposeStart = Date.now()
    await fork.dispose()
    expect(Date.now() - disposeStart).toBeLessThan(1_000)

    expect(service.isDisposed).toBe(true)
    expect(harness.ctx.get('apsisLspAuto')).toBeUndefined()
    expect(harness.observedSignals.every(sig => sig.aborted)).toBe(true)

    const finalSnap = await service.ready()
    expect(finalSnap.activeCount).toBe(0)
    expect(harness.loggerError).not.toHaveBeenCalled()
    expect(harness.loggerWarn).not.toHaveBeenCalled()
  })

  it('rejects invalid probeTimeoutMs fail-loud via both Cordis plugin mount and direct apply()', async () => {
    const harness = track(await createTestHarness())

    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_TIMER_DELAY_MS + 1]) {
      await expect(
        harness.ctx.plugin(LspAutoPlugin, { probeTimeoutMs: invalid }),
        `expected probeTimeoutMs=${String(invalid)} to fail loud`,
      ).rejects.toThrow()

      expect(
        () => applyLspAuto(harness.ctx, { probeTimeoutMs: invalid }),
        `expected direct apply(probeTimeoutMs=${String(invalid)}) to throw`,
      ).toThrow(/probeTimeoutMs/)
    }
  })

  it('bounds probeTimeoutMs across child mount and prevents late provider registration after timeout or mid-mount disposal (R1-#8)', async () => {
    // (a) A non-cooperative resolveExecutable that ignores AbortSignal and resolves LATE after probeTimeoutMs
    let releaseLateVtsls!: (path: string) => void
    const lateHarness = track(
      await createTestHarness({
        resolveImpl: command => {
          if (command === 'vtsls') {
            return new Promise<string>(resolve => {
              releaseLateVtsls = resolve
            })
          }
          if (command === 'gopls') return Promise.resolve('/opt/bin/gopls')
          return Promise.reject(new SubprocessExecutableNotFoundError(`missing ${command}`))
        },
      }),
    )

    await lateHarness.ctx.plugin(LspAutoPlugin, { probeTimeoutMs: 35 })
    const timedOutSnap = await lateHarness.ctx.apsisLspAuto.ready()
    expect(serverOf(timedOutSnap, 'typescript').status).toBe('timeout')
    expect(serverOf(timedOutSnap, 'go').status).toBe('active')

    // Even if the abandoned lookup resolves later, it must NEVER register `.ts` on ctx.lsp.
    releaseLateVtsls('/opt/bin/vtsls')
    await new Promise(resolve => setTimeout(resolve, 30))
    await expect(
      lateHarness.ctx.lsp.query({
        operation: 'hover',
        filePath: '/workspace/late.ts',
        position: { line: 0, character: 0 },
        workspaceRoot: '/workspace',
      }),
    ).rejects.toMatchObject({ code: 'LSP_UNAVAILABLE' })
    expect(lateHarness.loggerError).not.toHaveBeenCalled()
    expect(lateHarness.loggerWarn).not.toHaveBeenCalled()

    // (b) Disposal mid-mount / with a hanging lookup that ignores AbortSignal must NOT deadlock or leak routes
    let resolveHanging!: (path: string) => void
    const disposeHarness = track(
      await createTestHarness({
        resolveImpl: command => {
          if (command === 'vtsls') {
            return new Promise<string>(resolve => {
              resolveHanging = resolve
            })
          }
          return Promise.reject(new SubprocessExecutableNotFoundError(`missing ${command}`))
        },
      }),
    )

    const fork = disposeHarness.ctx.plugin(LspAutoPlugin, { probeTimeoutMs: 10_000 })
    await fork
    await new Promise(resolve => setTimeout(resolve, 15))

    const startDispose = Date.now()
    await fork.dispose()
    expect(Date.now() - startDispose).toBeLessThan(1_000)

    // Late resolution after disposal must be ignored with zero routes leaked.
    resolveHanging('/opt/bin/vtsls')
    await new Promise(resolve => setTimeout(resolve, 30))
    await expect(
      disposeHarness.ctx.lsp.query({
        operation: 'hover',
        filePath: '/workspace/disposed.ts',
        position: { line: 0, character: 0 },
        workspaceRoot: '/workspace',
      }),
    ).rejects.toMatchObject({ code: 'LSP_UNAVAILABLE' })
    expect(disposeHarness.loggerError).not.toHaveBeenCalled()
    expect(disposeHarness.loggerWarn).not.toHaveBeenCalled()
  })

  it('waits for initial loader settlement so boot-time manual LSP wins, and releases extensions cleanly when reloaded with disabledServers (R1-#9)', async () => {
    // (a) Boot-order precedence: apsis-lsp-auto finishes sync apply() BEFORE a sibling manual LSP finishes async startup
    const bootHarness = track(
      await createTestHarness({
        binaries: {
          vtsls: '/opt/bin/vtsls',
          'basedpyright-langserver': '/opt/bin/basedpyright-langserver',
        },
      }),
    )

    let settleLoader!: () => void
    const loaderSettled = new Promise<void>(resolve => {
      settleLoader = resolve
    })
    bootHarness.ctx.provide('loader' as never, {
      await: () => loaderSettled,
    } as never)

    const bootFork = bootHarness.ctx.plugin(LspAutoPlugin)
    // Must not block plugin startup even while loader is still settling!
    await bootFork
    expect(bootHarness.ctx.apsisLspAuto.getSnapshot().settled).toBe(false)

    // Simulate a sibling manual dsh-lsp-stdio entry finishing registration before loader settles.
    const disposeManualBoot = bootHarness.ctx.lsp.registerProvider({
      id: LspProviderId('manual-boot-ts'),
      extensionToLanguage: { '.ts': 'typescript' },
      async query() {
        return { kind: 'hover', hover: { contents: 'manual boot ts' } }
      },
    })
    settleLoader()

    const bootSnap = await bootHarness.ctx.apsisLspAuto.ready()
    expect(bootSnap.settled).toBe(true)
    expect(serverOf(bootSnap, 'typescript').status).toBe('conflict')
    expect(serverOf(bootSnap, 'python').status).toBe('active')
    const bootHover = await bootHarness.ctx.lsp.query({
      operation: 'hover',
      filePath: '/workspace/boot.ts',
      position: { line: 0, character: 0 },
      workspaceRoot: '/workspace',
    })
    expect(bootHover).toEqual({ kind: 'hover', hover: { contents: 'manual boot ts' } })
    expect(bootHarness.loggerError).not.toHaveBeenCalled()
    expect(bootHarness.loggerWarn).not.toHaveBeenCalled()
    disposeManualBoot()

    // (b) Live HMR override flow: auto active first, then reloaded with disabledServers -> manual registers cleanly
    const hmrHarness = track(
      await createTestHarness({
        binaries: {
          vtsls: '/opt/bin/vtsls',
          'basedpyright-langserver': '/opt/bin/basedpyright-langserver',
        },
      }),
    )
    const hmrFork = hmrHarness.ctx.plugin(LspAutoPlugin)
    await hmrFork
    const initialSnap = await hmrHarness.ctx.apsisLspAuto.ready()
    expect(serverOf(initialSnap, 'typescript').status).toBe('active')
    expect(serverOf(initialSnap, 'python').status).toBe('active')

    await hmrFork.update({ disabledServers: ['typescript'] })
    const reloadedSnap = await hmrHarness.ctx.apsisLspAuto.ready()
    expect(serverOf(reloadedSnap, 'typescript').status).toBe('disabled')
    expect(serverOf(reloadedSnap, 'python').status).toBe('active')

    // Manual `.ts` provider can now register with zero conflict.
    const disposeManualAfterDisable = hmrHarness.ctx.lsp.registerProvider({
      id: LspProviderId('manual-hmr-ts'),
      extensionToLanguage: { '.ts': 'typescript' },
      async query() {
        return { kind: 'hover', hover: { contents: 'manual hmr ts' } }
      },
    })
    const hmrHover = await hmrHarness.ctx.lsp.query({
      operation: 'hover',
      filePath: '/workspace/hmr.ts',
      position: { line: 0, character: 0 },
      workspaceRoot: '/workspace',
    })
    expect(hmrHover).toEqual({ kind: 'hover', hover: { contents: 'manual hmr ts' } })
    disposeManualAfterDisable()
    expect(hmrHarness.loggerError).not.toHaveBeenCalled()
    expect(hmrHarness.loggerWarn).not.toHaveBeenCalled()
  })

  it('registers optional read-only ApsisLspAuto provider on cordisInspect when available and unregisters on disposal (R1-#15)', async () => {
    const harness = track(
      await createTestHarness({
        binaries: {
          gopls: '/opt/bin/gopls',
        },
      }),
    )

    interface RegisteredInspectProvider {
      readonly manifest: {
        readonly id: string
        readonly description: string
        readonly methods: ReadonlyArray<{
          readonly name: string
          readonly description: string
          readonly inputSchema: Record<string, unknown>
          readonly outputSchema: Record<string, unknown>
        }>
      }
      query(method: string, input?: unknown, context?: { signal?: AbortSignal }): Promise<unknown>
    }

    const providers = new Map<string, RegisteredInspectProvider>()
    harness.ctx.provide('cordisInspect' as never, {
      register(provider: RegisteredInspectProvider) {
        if (providers.has(provider.manifest.id)) {
          throw new Error(`duplicate inspect provider ${provider.manifest.id}`)
        }
        providers.set(provider.manifest.id, provider)
        return () => {
          if (providers.get(provider.manifest.id) === provider) {
            providers.delete(provider.manifest.id)
          }
        }
      },
    } as never)

    const fork = harness.ctx.plugin(LspAutoPlugin)
    await fork
    await new Promise(resolve => setTimeout(resolve, 20))

    const registered = providers.get(CORDIS_INSPECT_PROVIDER_ID)
    expect(registered).toBeDefined()
    expect(registered!.manifest.id).toBe('ApsisLspAuto')
    expect(registered!.manifest.methods).toHaveLength(1)
    expect(registered!.manifest.methods[0]!.name).toBe('snapshot')
    expect(registered!.manifest.methods[0]!.inputSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {
        wait: { type: 'boolean' },
      },
    })

    const settledSnap = (await registered!.query('snapshot', { wait: true })) as ApsisLspAutoSnapshot
    expect(settledSnap.settled).toBe(true)
    expect(settledSnap.activeCount).toBe(1)
    expect(serverOf(settledSnap, 'go').status).toBe('active')

    const immediateSnap = (await registered!.query('snapshot', {})) as ApsisLspAutoSnapshot
    expect(immediateSnap.activeCount).toBe(1)

    await expect(registered!.query('unknownMethod', {})).rejects.toThrow(/unknown ApsisLspAuto inspect method/)

    await fork.dispose()
    expect(providers.has(CORDIS_INSPECT_PROVIDER_ID)).toBe(false)
    expect(harness.loggerError).not.toHaveBeenCalled()
    expect(harness.loggerWarn).not.toHaveBeenCalled()
  })

  it('cancels probes immediately when parent fiber enters disposal/unload before dependent teardown waits (R2-#12)', async () => {
    let releaseHanging!: (path: string) => void
    const harness = track(
      await createTestHarness({
        resolveImpl: command => {
          if (command === 'vtsls') {
            return new Promise<string>(resolve => {
              releaseHanging = resolve
            })
          }
          return Promise.reject(new SubprocessExecutableNotFoundError(`missing ${command}`))
        },
      }),
    )

    const fork = harness.ctx.plugin(LspAutoPlugin, { probeTimeoutMs: 500 })
    await fork

    let dependentTeardownCompleted = false
    const dependentFork = harness.ctx.plugin({
      name: 'dependent-awaits-ready',
      inject: ['apsisLspAuto'],
      apply(depCtx) {
        depCtx.effect(() => async () => {
          await depCtx.apsisLspAuto.ready()
          dependentTeardownCompleted = true
        })
      },
    })
    await dependentFork
    await new Promise(resolve => setTimeout(resolve, 15))

    // Disposing apsis-lsp-auto forces Cordis to unload dependentFork BEFORE running
    // apsis-lsp-auto's own ctx.effect teardown. The immediate `internal/plugin` listener
    // must abort the 500ms probe immediately so disposal finishes well under 150ms.
    const disposeStart = Date.now()
    await fork.dispose()
    const disposeElapsedMs = Date.now() - disposeStart

    expect(dependentTeardownCompleted).toBe(true)
    expect(disposeElapsedMs).toBeLessThan(150)

    // Even if the hanging lookup resolves after `uid === null`, no route may be registered.
    releaseHanging('/opt/bin/vtsls')
    await new Promise(resolve => setTimeout(resolve, 25))
    await expect(
      harness.ctx.lsp.query({
        operation: 'hover',
        filePath: '/workspace/after-uid-null.ts',
        position: { line: 0, character: 0 },
        workspaceRoot: '/workspace',
      }),
    ).rejects.toMatchObject({ code: 'LSP_UNAVAILABLE' })

    expect(harness.loggerError).not.toHaveBeenCalled()
    expect(harness.loggerWarn).not.toHaveBeenCalled()
  })

  it('deterministically reserves extensions for slow manual dsh-lsp-stdio entries via loader.entries even past probeTimeoutMs and supports clean live override (R2-#13)', async () => {
    // Test A: probeTimeoutMs = 25ms vs real manual `@deepseek-ai/dsh-lsp-stdio` taking 130ms to resolve `.ts`
    const harnessA = track(
      await createTestHarness({
        resolveImpl: async command => {
          if (command === 'custom-ts-lsp' || command === '/opt/custom/custom-ts-lsp') {
            await new Promise(resolve => setTimeout(resolve, 130))
            return '/opt/custom/custom-ts-lsp'
          }
          if (command === 'vtsls') return '/opt/bin/vtsls'
          if (command === 'basedpyright-langserver') return '/opt/bin/basedpyright-langserver'
          throw new SubprocessExecutableNotFoundError(`missing ${command}`)
        },
      }),
    )

    const manualConfig = {
      servers: {
        'user-ts': {
          command: 'custom-ts-lsp',
          args: ['--stdio'],
          // Dotless uppercase extension verifies normalization matches `@deepseek-ai/dsh-lsp`.
          extensionToLanguage: { TS: 'typescript' },
        },
      },
    }
    const disabledPyConfig = {
      servers: {
        'disabled-py': {
          command: 'disabled-py-lsp',
          extensionToLanguage: { '.py': 'python' },
        },
      },
    }

    const manualFiber = harnessA.ctx.plugin(LspStdioPlugin, manualConfig)
    const loaderEntries = [
      {
        disabled: false,
        options: {
          id: 'manual-ts-lsp',
          name: '@deepseek-ai/dsh-lsp-stdio',
          config: manualConfig,
        },
        fiber: manualFiber,
      },
      {
        disabled: true,
        options: {
          id: 'disabled-py-lsp',
          name: '@deepseek-ai/dsh-lsp-stdio',
          disabled: true,
          config: disabledPyConfig,
        },
      },
    ]
    harnessA.ctx.provide('loader' as never, {
      entries: () => loaderEntries,
    } as never)

    // Verify helper extracts only non-disabled normalized extensions.
    const reserved = collectManualLspExtensions(harnessA.ctx)
    expect(reserved.get('.ts')).toBe('manual-ts-lsp:user-ts')
    expect(reserved.has('.py')).toBe(false)

    const autoForkA = harnessA.ctx.plugin(LspAutoPlugin, { probeTimeoutMs: 25 })
    await autoForkA

    // Auto-detection finishes after 25ms wait timeout (BEFORE 130ms manual lookup completes)
    // and deterministically skips `.ts` as `conflict` while activating `.py`.
    const autoSnapA = await harnessA.ctx.apsisLspAuto.ready()
    expect(autoSnapA.settled).toBe(true)
    expect(serverOf(autoSnapA, 'typescript').status).toBe('conflict')
    expect(serverOf(autoSnapA, 'typescript').reason).toContain('@deepseek-ai/dsh-lsp-stdio')
    expect(serverOf(autoSnapA, 'typescript').reason).toContain('.ts')
    expect(serverOf(autoSnapA, 'python')).toMatchObject({
      status: 'active',
      command: 'basedpyright-langserver',
    })

    // Manual real `@deepseek-ai/dsh-lsp-stdio` finishes at ~130ms with ZERO LSP_CONFLICT!
    await expect(manualFiber).resolves.toBeDefined()

    // Disposing autoForkA leaves the manual `.ts` registration intact on `ctx.lsp`.
    await autoForkA.dispose()
    expect(() =>
      harnessA.ctx.lsp.registerProvider({
        id: LspProviderId('probe-manual-ts-still-owned'),
        extensionToLanguage: { '.ts': 'typescript' },
        async query() {
          return { kind: 'hover', hover: null }
        },
      }),
    ).toThrow(LspError)
    expect(harnessA.loggerError).not.toHaveBeenCalled()
    expect(harnessA.loggerWarn).not.toHaveBeenCalled()

    // Test B: Live override workflow — auto activates first, disables `typescript`, then real dsh-lsp-stdio mounts cleanly
    const harnessB = track(
      await createTestHarness({
        binaries: {
          vtsls: '/opt/bin/vtsls',
          'basedpyright-langserver': '/opt/bin/basedpyright-langserver',
          'custom-ts-lsp': '/opt/custom/custom-ts-lsp',
        },
      }),
    )

    const autoForkB = harnessB.ctx.plugin(LspAutoPlugin)
    await autoForkB
    const beforeSnap = await harnessB.ctx.apsisLspAuto.ready()
    expect(serverOf(beforeSnap, 'typescript').status).toBe('active')
    expect(serverOf(beforeSnap, 'python').status).toBe('active')

    await autoForkB.update({ disabledServers: ['typescript'] })
    const disabledSnap = await harnessB.ctx.apsisLspAuto.ready()
    expect(serverOf(disabledSnap, 'typescript').status).toBe('disabled')
    expect(serverOf(disabledSnap, 'python').status).toBe('active')

    const manualAfterDisable = harnessB.ctx.plugin(LspStdioPlugin, {
      servers: {
        'live-manual-ts': {
          command: 'custom-ts-lsp',
          args: ['--stdio'],
          extensionToLanguage: { '.ts': 'typescript' },
        },
      },
    })
    await expect(manualAfterDisable).resolves.toBeDefined()
    expect(harnessB.loggerError).not.toHaveBeenCalled()
    expect(harnessB.loggerWarn).not.toHaveBeenCalled()
  })

  it('honors disabled parent groups and evaluates nested dynamic extensionToLanguage entries without reserving .__jsexpr (R3-#13)', async () => {
    // Case A: A disabled parent group (`groupEntry.disabled === false` per Cordis Entry getter,
    // `options.disabled === true`) containing a manual `.ts` child MUST NOT suppress auto-detection.
    const harnessDisabledGroup = track(
      await createTestHarness({
        binaries: {
          vtsls: '/opt/bin/vtsls',
        },
      }),
    )

    const nestedDisabledChildOptions = {
      id: 'nested-manual-ts',
      name: '@deepseek-ai/dsh-lsp-stdio',
      config: {
        servers: {
          'user-ts': {
            command: 'custom-ts-lsp',
            args: ['--stdio'],
            extensionToLanguage: { '.ts': 'typescript' },
          },
        },
      },
    }
    const disabledParentGroupEntry = {
      // Mirrors Cordis 4.1 `Entry.prototype.disabled` which always returns `false` for groups!
      disabled: false,
      options: {
        id: 'disabled-lsp-group',
        name: 'cordis:group',
        group: true,
        disabled: true,
        config: [nestedDisabledChildOptions],
      },
      subgroup: {
        data: [nestedDisabledChildOptions],
      },
    }
    const disabledChildEntry = {
      disabled: true,
      options: nestedDisabledChildOptions,
      parent: { ctx: { fiber: { entry: disabledParentGroupEntry } } },
    }
    harnessDisabledGroup.ctx.provide('loader' as never, {
      entries: () => [disabledParentGroupEntry, disabledChildEntry],
    } as never)

    const reservedDisabled = collectManualLspExtensions(harnessDisabledGroup.ctx)
    expect(reservedDisabled.size).toBe(0)

    const autoDisabledGroupFork = harnessDisabledGroup.ctx.plugin(LspAutoPlugin, {
      probeTimeoutMs: 50,
    })
    await autoDisabledGroupFork
    const snapDisabledGroup = await harnessDisabledGroup.ctx.apsisLspAuto.ready()
    expect(serverOf(snapDisabledGroup, 'typescript')).toMatchObject({
      status: 'active',
      command: 'vtsls',
    })

    // Case B: An active nested group containing a manual `@deepseek-ai/dsh-lsp-stdio` child with
    // dynamic `!!js` `extensionToLanguage` (`{ __jsExpr: ... }`) and slow 130ms resolution vs
    // 25ms probe budget MUST reserve `.ts` (never `.__jsexpr`) so manual wins with zero LSP_CONFLICT.
    const harnessDynamicNested = track(
      await createTestHarness({
        resolveImpl: async command => {
          if (command === 'slow-dynamic-ts-lsp' || command === '/opt/custom/slow-dynamic-ts-lsp') {
            await new Promise(resolve => setTimeout(resolve, 130))
            return '/opt/custom/slow-dynamic-ts-lsp'
          }
          if (command === 'vtsls') return '/opt/bin/vtsls'
          if (command === 'basedpyright-langserver') return '/opt/bin/basedpyright-langserver'
          throw new SubprocessExecutableNotFoundError(`missing ${command}`)
        },
      }),
    )

    const evaluatedDynamicConfig = {
      servers: {
        'dynamic-ts': {
          command: 'slow-dynamic-ts-lsp',
          args: ['--stdio'],
          extensionToLanguage: { '.ts': 'typescript' },
        },
      },
    }
    const rawDynamicChildOptions = {
      id: 'nested-dynamic-ts',
      name: '@deepseek-ai/dsh-lsp-stdio',
      config: {
        servers: {
          'dynamic-ts': {
            command: 'slow-dynamic-ts-lsp',
            args: ['--stdio'],
            extensionToLanguage: { __jsExpr: "({ '.ts': 'typescript' })" },
          },
        },
      },
    }
    const manualDynamicFiber = harnessDynamicNested.ctx.plugin(LspStdioPlugin, evaluatedDynamicConfig)
    const activeParentGroupEntry = {
      disabled: false,
      options: {
        id: 'active-lsp-group',
        name: 'cordis:group',
        group: true,
        config: [rawDynamicChildOptions],
      },
      subgroup: {
        data: [rawDynamicChildOptions],
      },
    }
    const activeDynamicChildEntry = {
      disabled: false,
      options: rawDynamicChildOptions,
      parent: { ctx: { fiber: { entry: activeParentGroupEntry } } },
      evaluate: (expr: string) => {
        if (expr === "({ '.ts': 'typescript' })") return { '.ts': 'typescript' }
        throw new Error(`unexpected expr: ${expr}`)
      },
      fiber: manualDynamicFiber,
    }
    harnessDynamicNested.ctx.provide('loader' as never, {
      // Parent group comes BEFORE child entry, matching real Cordis EntryTree.entries() order!
      entries: () => [activeParentGroupEntry, activeDynamicChildEntry],
    } as never)

    const reservedDynamic = collectManualLspExtensions(harnessDynamicNested.ctx)
    expect(reservedDynamic.has('.__jsexpr')).toBe(false)
    expect(reservedDynamic.get('.ts')).toBe('nested-dynamic-ts:dynamic-ts')

    // Also verify raw-expression evaluation when `fiber` is not yet attached (`fiber: undefined`).
    const evalOnlyEntry = {
      disabled: false,
      options: rawDynamicChildOptions,
      parent: { ctx: { fiber: { entry: activeParentGroupEntry } } },
      evaluate: activeDynamicChildEntry.evaluate,
    }
    const evalOnlyCtx = track(await createTestHarness())
    evalOnlyCtx.ctx.provide('loader' as never, {
      entries: () => [activeParentGroupEntry, evalOnlyEntry],
    } as never)
    const reservedEvalOnly = collectManualLspExtensions(evalOnlyCtx.ctx)
    expect(reservedEvalOnly.has('.__jsexpr')).toBe(false)
    expect(reservedEvalOnly.get('.ts')).toBe('nested-dynamic-ts:dynamic-ts')

    const autoDynamicFork = harnessDynamicNested.ctx.plugin(LspAutoPlugin, { probeTimeoutMs: 25 })
    await autoDynamicFork
    const snapDynamic = await harnessDynamicNested.ctx.apsisLspAuto.ready()
    expect(serverOf(snapDynamic, 'typescript').status).toBe('conflict')
    expect(serverOf(snapDynamic, 'typescript').reason).toContain('.ts')
    expect(serverOf(snapDynamic, 'python').status).toBe('active')

    await expect(manualDynamicFiber).resolves.toBeDefined()
    expect(harnessDynamicNested.loggerError).not.toHaveBeenCalled()
    expect(harnessDynamicNested.loggerWarn).not.toHaveBeenCalled()
  })

  it('uses mounted effectiveConfig exclusively without re-evaluating raw options and reserves manual providerIds (R4-#12 & R4-#13)', async () => {
    // R4-#12: When a mounted manual fiber already has `effectiveConfig`, raw options MUST NOT be
    // re-evaluated (so a non-idempotent expression resolving to `.ts` at mount and `.py` on a
    // second call must NOT spuriously suppress Python auto-detection).
    const harnessNoReeval = track(
      await createTestHarness({
        binaries: {
          vtsls: '/opt/bin/vtsls',
          'basedpyright-langserver': '/opt/bin/basedpyright-langserver',
          'manual-ts-only': '/opt/custom/manual-ts-only',
        },
      }),
    )

    const mountedConfig = {
      servers: {
        'manual-ts-only': {
          command: 'manual-ts-only',
          extensionToLanguage: { '.ts': 'typescript' },
        },
      },
    }
    const mountedFiber = harnessNoReeval.ctx.plugin(LspStdioPlugin, mountedConfig)
    let evalCalls = 0
    const entryWithMountedFiber = {
      disabled: false,
      options: {
        id: 'manual-once',
        name: '@deepseek-ai/dsh-lsp-stdio',
        config: {
          servers: {
            'manual-ts-only': {
              command: 'manual-ts-only',
              extensionToLanguage: { __jsExpr: "({ '.py': 'python' })" },
            },
          },
        },
      },
      evaluate: () => {
        evalCalls += 1
        return { '.py': 'python' }
      },
      fiber: mountedFiber,
    }
    harnessNoReeval.ctx.provide('loader' as never, {
      entries: () => [entryWithMountedFiber],
    } as never)

    const autoNoReeval = harnessNoReeval.ctx.plugin(LspAutoPlugin, { probeTimeoutMs: 50 })
    await autoNoReeval
    const snapNoReeval = await harnessNoReeval.ctx.apsisLspAuto.ready()
    expect(evalCalls).toBe(0)
    expect(serverOf(snapNoReeval, 'typescript').status).toBe('conflict')
    expect(serverOf(snapNoReeval, 'python')).toMatchObject({
      status: 'active',
      command: 'basedpyright-langserver',
    })
    await expect(mountedFiber).resolves.toBeDefined()

    // R4-#13: A slow manual provider named `apsis-auto-typescript` mapping ONLY `.vue` must reserve
    // providerId `apsis-auto-typescript` so automatic TypeScript yields instead of causing LSP_CONFLICT.
    const harnessProviderId = track(
      await createTestHarness({
        resolveImpl: async command => {
          if (command === 'slow-vue-lsp' || command === '/opt/custom/slow-vue-lsp') {
            await new Promise(resolve => setTimeout(resolve, 130))
            return '/opt/custom/slow-vue-lsp'
          }
          if (command === 'vtsls') return '/opt/bin/vtsls'
          if (command === 'basedpyright-langserver') return '/opt/bin/basedpyright-langserver'
          throw new SubprocessExecutableNotFoundError(`missing ${command}`)
        },
      }),
    )
    const vueConfig = {
      servers: {
        'apsis-auto-typescript': {
          command: 'slow-vue-lsp',
          extensionToLanguage: { '.vue': 'vue' },
        },
      },
    }
    const slowVueFiber = harnessProviderId.ctx.plugin(LspStdioPlugin, vueConfig)
    harnessProviderId.ctx.provide('loader' as never, {
      entries: () => [
        {
          disabled: false,
          options: {
            id: 'manual-vue-collision',
            name: '@deepseek-ai/dsh-lsp-stdio',
            config: vueConfig,
          },
          fiber: slowVueFiber,
        },
      ],
    } as never)

    const autoProviderId = harnessProviderId.ctx.plugin(LspAutoPlugin, { probeTimeoutMs: 25 })
    await autoProviderId
    const snapProviderId = await harnessProviderId.ctx.apsisLspAuto.ready()
    expect(serverOf(snapProviderId, 'typescript').status).toBe('conflict')
    expect(serverOf(snapProviderId, 'typescript').reason).toContain('apsis-auto-typescript')
    expect(serverOf(snapProviderId, 'python').status).toBe('active')
    await expect(slowVueFiber).resolves.toBeDefined()
    expect(harnessProviderId.loggerError).not.toHaveBeenCalled()
    expect(harnessProviderId.loggerWarn).not.toHaveBeenCalled()
  })
})
