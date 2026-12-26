import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { resolveDesktopIconsDir } from '../src/icon.js'
import { resolveDesktopRuntime } from '../src/packaged-runtime.js'

describe('Desktop Host runtime', () => {
  const resourcesPath = resolve('Program Files', 'Apsis', 'resources')
  const execPath = resolve('Program Files', 'Apsis', 'Apsis')
  const packaged = { isPackaged: true, resourcesPath, execPath, nodeVersion: '24.22.3', env: {} }
  const worker = join(resourcesPath, 'app.asar', 'host', 'lib', 'ipc-worker.js')

  it('runs the archived worker with the embedded interpreter without probing PATH', () => {
    const verifyNode = vi.fn()
    const runtime = resolveDesktopRuntime({ ...packaged, verifyNode })
    expect(verifyNode).not.toHaveBeenCalled()
    expect(runtime).toEqual({
      hostRuntimeKind: 'embedded-electron',
      hostWorkerPath: worker,
      command: execPath,
      childEnv: { ELECTRON_RUN_AS_NODE: '1', APSIS_DESKTOP_SHELL: '1' },
      args: [
        '--expose-internals', worker, '--pnpm-entry', join(resourcesPath, 'runtime', 'pnpm', 'bin', 'pnpm.mjs'),
        '--node-bin-dir', join(resourcesPath, 'runtime', 'bin'),
      ],
    })
  })

  it('ignores dev-only bundled pnpm env overrides in packaged mode (P2-04)', () => {
    const verifyNode = vi.fn()
    const runtime = resolveDesktopRuntime({
      ...packaged,
      verifyNode,
      env: {
        APSIS_BUNDLED_PNPM_ENTRY: resolve('bogus', 'pnpm.mjs'),
        APSIS_BUNDLED_NODE_BIN_DIR: resolve('bogus', 'bin'),
      },
    })
    expect(runtime.args).toEqual([
      '--expose-internals', worker, '--pnpm-entry', join(resourcesPath, 'runtime', 'pnpm', 'bin', 'pnpm.mjs'),
      '--node-bin-dir', join(resourcesPath, 'runtime', 'bin'),
    ])
  })

  it('rejects unsupported embedded versions', () => {
    expect(() => resolveDesktopRuntime({ ...packaged, nodeVersion: '24.22.2' })).toThrow(/Embedded Node/)
  })

  it('limits external Node overrides to unpackaged workers that can run without ASAR support', () => {
    const env = { APSIS_NODE_BINARY: 'my-node', APSIS_USE_EMBEDDED_NODE: '1', ELECTRON_RUN_AS_NODE: '1' }
    const verifyNode = vi.fn()
    const installed = resolveDesktopRuntime({ ...packaged, verifyNode, env: { ...env, ELECTRON_NO_ASAR: '1' } })
    expect(installed.command).toBe(execPath)
    expect(installed.childEnv).toEqual({ ELECTRON_RUN_AS_NODE: '1', APSIS_DESKTOP_SHELL: '1' })
    expect(verifyNode).not.toHaveBeenCalled()
    const runtime = resolveDesktopRuntime({ ...packaged, isPackaged: false, verifyNode, env })
    expect(verifyNode).toHaveBeenCalledWith('my-node', runtime.childEnv)
    expect(runtime.childEnv.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(env.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(runtime.hostRuntimeKind).toBe('system-node')
    expect(runtime.hostWorkerPath).not.toContain('app.asar')
    expect(() => resolveDesktopRuntime({ ...packaged, isPackaged: false, env: { APSIS_NODE_BINARY: join(resourcesPath, 'missing') } }))
      .toThrow(/Could not execute/)
  })

  it('defaults to node and supports an opt-in embedded dev interpreter with custom paths', () => {
    const verifyNode = vi.fn()
    const dev = { ...packaged, isPackaged: false, verifyNode }
    const normal = resolveDesktopRuntime(dev)
    expect(normal.command).toBe('node')
    expect(normal.args).not.toContain('--pnpm-entry')
    expect(normal.args).not.toContain('--expose-internals')
    const override = resolveDesktopRuntime({
      ...dev,
      env: { APSIS_USE_EMBEDDED_NODE: '1', APSIS_BUNDLED_PNPM_ENTRY: resolve('pnpm.mjs'), APSIS_BUNDLED_NODE_BIN_DIR: resolve('bin') },
    })
    expect(verifyNode).toHaveBeenCalledTimes(1)
    expect(override.args[0]).toBe('--expose-internals')
    expect(override.args.slice(-4)).toEqual(['--pnpm-entry', resolve('pnpm.mjs'), '--node-bin-dir', resolve('bin')])
    expect(override.hostWorkerPath).toBe(normal.hostWorkerPath)
  })

  it('always uses real files even when the virtual ASAR path exists', () => {
    const resources = mkdtempSync(join(tmpdir(), 'apsis-icons-'))
    try {
      const lib = join(resources, 'app.asar', 'lib')
      const unpacked = join(resources, 'app.asar.unpacked', 'assets', 'icons')
      mkdirSync(join(resources, 'app.asar', 'assets', 'icons'), { recursive: true })
      mkdirSync(join(resources, 'icons'))
      expect(resolveDesktopIconsDir(lib)).toBe(join(resources, 'icons'))
      mkdirSync(unpacked, { recursive: true })
      expect(resolveDesktopIconsDir(lib)).toBe(unpacked)
    } finally {
      rmSync(resources, { recursive: true, force: true })
    }
  })
})
