import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bootApsisHost } from '../src/boot.js'
import {
  assertIsolatedPackagedDshCliHome,
  isDirectDshCliEntry,
  resolvePackagedDshCliSupportDir,
} from '../src/dsh-cli-entry.js'
import { parseWorkerOptions } from '../src/ipc-worker.js'

describe('Desktop package manager', () => {
  const entry = resolve('runtime with spaces', 'pnpm', 'bin', 'pnpm.mjs')
  const bin = resolve('runtime with spaces', 'bin')

  it.each(['--pnpm-entry', '--node-bin-dir'])('rejects invalid %s even without the other flag', flag => {
    for (const args of [[flag], [`${flag}=`], [flag, '   '], [flag, '../local']]) {
      expect(() => parseWorkerOptions(args)).toThrow(`${flag} requires a non-empty absolute path`)
    }
  })

  it('rejects --node-bin-dir when --pnpm-entry is omitted', () => {
    expect(() => parseWorkerOptions(['--node-bin-dir', bin])).toThrow('--node-bin-dir requires --pnpm-entry')
  })

  it('leaves ordinary CLI boots and the inherited PATH alone', () => {
    expect(parseWorkerOptions([]).packageManager).toBeUndefined()
    expect(parseWorkerOptions(['--pnpm-entry', entry]).packageManager?.env.PATH).toBe(process.env.PATH ?? '')
  })

  it('resolves the sibling runtime directory for packaged dsh-cli-entry', () => {
    const hostLibDir = resolve('Program Files', 'Apsis', 'resources', 'host', 'lib')
    expect(resolvePackagedDshCliSupportDir(hostLibDir)).toBe(
      join(resolve('Program Files', 'Apsis', 'resources'), 'runtime'),
    )
  })

  it('recognizes direct dsh-cli-entry invocation through a symlink or Windows junction (D1-R2-02)', () => {
    const root = mkdtempSync(join(tmpdir(), 'apsis-dsh-cli-entry-'))
    try {
      const realDir = join(root, 'real')
      const linkDir = join(root, 'link')
      mkdirSync(realDir)
      const realEntry = join(realDir, 'dsh-cli-entry.js')
      writeFileSync(realEntry, '')
      symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
      const linkedEntry = join(linkDir, 'dsh-cli-entry.js')
      expect(isDirectDshCliEntry(linkedEntry, realEntry)).toBe(true)
      expect(isDirectDshCliEntry(join(root, 'other.js'), realEntry)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('enforces isolated DSH_HOME for stateful packaged dsh CLI commands while keeping stateless probes working (D1-R3-01)', () => {
    const fakeUserHome = mkdtempSync(join(tmpdir(), 'apsis-dsh-cli-home-'))
    try {
      const upstream = join(fakeUserHome, '.dsh')
      const isolated = join(fakeUserHome, '.apsis')
      const linkToUpstream = join(fakeUserHome, 'alias-dsh')
      mkdirSync(upstream)
      symlinkSync(upstream, linkToUpstream, process.platform === 'win32' ? 'junction' : 'dir')

      // Stateless probes are allowed without DSH_HOME
      for (const probe of [[], ['--version'], ['-V'], ['--help'], ['-h'], ['plugin', '--help']]) {
        expect(() => assertIsolatedPackagedDshCliHome(probe, {}, fakeUserHome)).not.toThrow()
      }

      // Stateful commands fail closed when DSH_HOME is missing, blank, upstream, tilde-upstream, or junction-to-upstream
      const cmd = ['plugin', '--profile', 'apsis', 'list']
      expect(() => assertIsolatedPackagedDshCliHome(cmd, {}, fakeUserHome)).toThrow(/explicit isolated DSH_HOME/)
      expect(() => assertIsolatedPackagedDshCliHome(cmd, { DSH_HOME: '   ' }, fakeUserHome)).toThrow(/explicit isolated DSH_HOME/)
      expect(() => assertIsolatedPackagedDshCliHome(cmd, { DSH_HOME: upstream }, fakeUserHome)).toThrow(/strictly off-limits/)
      expect(() => assertIsolatedPackagedDshCliHome(cmd, { DSH_HOME: '~/.dsh' }, fakeUserHome)).toThrow(/strictly off-limits/)
      expect(() => assertIsolatedPackagedDshCliHome(cmd, { DSH_HOME: linkToUpstream }, fakeUserHome)).toThrow(/strictly off-limits/)

      // Isolated Apsis home passes cleanly
      expect(() => assertIsolatedPackagedDshCliHome(cmd, { DSH_HOME: isolated }, fakeUserHome)).not.toThrow()
    } finally {
      rmSync(fakeUserHome, { recursive: true, force: true })
    }
  })

  it('forwards the exact worker invocation into the live DSH profile', async () => {
    const options = parseWorkerOptions(['--mode=clean', '--pnpm-entry', entry, '--node-bin-dir', bin])
    expect(options.packageManager).toEqual({
      command: process.execPath,
      args: ['--expose-internals', entry],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        APSIS_DESKTOP_NODE_EXECUTABLE: process.execPath,
        DSH_DESKTOP_NODE_EXECUTABLE: process.execPath,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      },
    })
    const host = await bootApsisHost({ ...options, port: 0, openBrowser: false })
    try {
      expect(host.ctx.get('profileContext')?.packageManager).toEqual(options.packageManager)
    } finally {
      await host.stop()
    }
  }, 60_000)
})
