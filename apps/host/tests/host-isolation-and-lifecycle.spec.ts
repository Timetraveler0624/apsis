import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import * as ApsisRuntimePlugin from '@apsis-ai/bundle-app'
import { afterEach, describe, expect, it } from 'vitest'
import { applyIsolatedEnvironment, assertNotUpstreamDshHome, bootApsisHost } from '../src/index.js'

describe('Apsis Host 3-Space Environment Isolation & Singleton Invariants', () => {
  const originalDshHome = process.env.DSH_HOME

  afterEach(() => {
    if (originalDshHome === undefined) {
      delete process.env.DSH_HOME
    } else {
      process.env.DSH_HOME = originalDshHome
    }
  })

  it('strictly blocks pointing DSH_HOME to personal upstream ~/.dsh or any subdirectory', () => {
    const fakeUserHome = join(tmpdir(), 'apsis-fake-user-guard')
    expect(() => assertNotUpstreamDshHome(join(fakeUserHome, '.dsh'), fakeUserHome)).toThrow(/strictly off-limits/i)
    expect(() => assertNotUpstreamDshHome(join(fakeUserHome, '.dsh', 'profiles'), fakeUserHome)).toThrow(
      /strictly off-limits/i,
    )
  })

  it('resolves dev mode to ~/.apsis-dev and clean mode to an ephemeral sandbox', () => {
    const fakeUserHome = join(tmpdir(), `apsis-fake-user-${String(Date.now())}`)
    const devResult = applyIsolatedEnvironment({ mode: 'dev', userHomeDir: fakeUserHome })
    expect(devResult.homeDir).toBe(join(fakeUserHome, '.apsis-dev'))
    expect(devResult.isEphemeral).toBe(false)
    expect(process.env.DSH_HOME).toBe(devResult.homeDir)
    rmSync(fakeUserHome, { recursive: true, force: true })

    const cleanResult = applyIsolatedEnvironment({ mode: 'clean' })
    expect(cleanResult.isEphemeral).toBe(true)
    expect(existsSync(cleanResult.homeDir)).toBe(true)
    rmSync(cleanResult.homeDir, { recursive: true, force: true })
  })

  it('guarantees exactly ONE physical instance of @deepseek-ai/cordis in the monorepo store', () => {
    const pnpmStoreDir = fileURLToPath(new URL('../../../node_modules/.pnpm', import.meta.url))
    const cordisEntries = readdirSync(pnpmStoreDir).filter(entry => entry.startsWith('@deepseek-ai+cordis@'))
    expect(cordisEntries).toHaveLength(1)
  })
})

describe('@apsis-ai/bundle-app Cordis Service & Disposer Lifecycle', () => {
  it('activates apsisRuntime service and cleanly disposes without residual state', async () => {
    const ctx = new Context()

    const fork = ctx.plugin(ApsisRuntimePlugin, { version: '0.1.0-test' })
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(ctx.apsisRuntime).toBeDefined()
    expect(ctx.apsisRuntime.info.version).toBe('0.1.0-test')
    expect(ctx.apsisRuntime.isDisposed).toBe(false)

    const serviceRef = ctx.apsisRuntime
    fork.dispose()
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(serviceRef.isDisposed).toBe(true)
    expect((ctx as unknown as { get(k: string): unknown }).get('apsisRuntime')).toBeUndefined()

    await ctx.fiber.dispose()
  })
})

describe('Apsis Host End-to-End Profile Boot (Clean Sandbox)', () => {
  it(
    'boots the isolated `apsis` profile with @apsis-ai/bundle-app, dshmarket, dsh-spotlight, and ctx.web',
    async () => {
      const host = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
      })

      try {
        expect(host.port).toBeGreaterThan(0)
        expect(host.profileDir).toContain('apsis')

        // Verify the generated profile workspace enforces autoInstallPeers: false
        const profileWorkspaceYaml = readFileSync(join(host.profileDir, 'pnpm-workspace.yaml'), 'utf8')
        expect(profileWorkspaceYaml).toContain('autoInstallPeers: false')

        const getService = (key: string): unknown =>
          (host.ctx as unknown as { get(k: string): unknown }).get(key)

        // Core Apsis runtime + DSH ctx.web + WebServer must all be mounted
        expect(getService('apsisRuntime')).toBeDefined()
        expect(getService('web')).toBeDefined()
        expect(getService('webServer')).toBeDefined()

        // Verify local loopback HTTP server responds
        const response = await fetch(host.url, { redirect: 'manual' })
        expect([200, 302, 401, 403]).toContain(response.status)
      } finally {
        await host.stop()
      }
    },
    60_000,
  )
})
