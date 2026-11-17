import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import * as ApsisRuntimePlugin from '@apsis-ai/bundle-app'
import { afterEach, describe, expect, it } from 'vitest'
import { applyIsolatedEnvironment, assertNotUpstreamDshHome, bootApsisHost } from '../src/index.js'

const requireFromHost = createRequire(import.meta.url)

function extractPresetPluginIds(yamlText: string): string[] {
  const ids: string[] = []
  const lines = yamlText.split(/\r?\n/)
  for (const line of lines) {
    const match = /^\s*-\s+id:\s+([a-zA-Z0-9_-]+)\s*$/.exec(line)
    if (match?.[1]) {
      ids.push(match[1])
    }
  }
  return ids
}

describe('Apsis Host Dual-Root Environment Isolation & Singleton Invariants', () => {
  const originalDshHome = process.env.DSH_HOME
  const originalAgentsHome = process.env.DSH_AGENTS_HOME
  const originalIsolateFlag = process.env.APSIS_ISOLATE_AGENTS

  afterEach(() => {
    if (originalDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalDshHome

    if (originalAgentsHome === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = originalAgentsHome

    if (originalIsolateFlag === undefined) delete process.env.APSIS_ISOLATE_AGENTS
    else process.env.APSIS_ISOLATE_AGENTS = originalIsolateFlag
  })

  it('strictly blocks pointing DSH_HOME to personal upstream ~/.dsh or any subdirectory', () => {
    const fakeUserHome = join(tmpdir(), 'apsis-fake-user-guard')
    expect(() => assertNotUpstreamDshHome(join(fakeUserHome, '.dsh'), fakeUserHome)).toThrow(/strictly off-limits/i)
    expect(() => assertNotUpstreamDshHome(join(fakeUserHome, '.dsh', 'profiles'), fakeUserHome)).toThrow(
      /strictly off-limits/i,
    )
  })

  it('shares ~/.agents in dev mode by default while strictly isolating DSH_AGENTS_HOME in clean sandbox mode', () => {
    delete process.env.APSIS_ISOLATE_AGENTS
    const fakeUserHome = join(tmpdir(), `apsis-fake-user-${String(Date.now())}`)

    const devResult = applyIsolatedEnvironment({ mode: 'dev', userHomeDir: fakeUserHome })
    expect(devResult.homeDir).toBe(join(fakeUserHome, '.apsis-dev'))
    expect(devResult.agentsHomeDir).toBe(join(fakeUserHome, '.agents'))
    expect(devResult.isAgentsIsolated).toBe(false)
    expect(devResult.isEphemeral).toBe(false)
    expect(process.env.DSH_HOME).toBe(devResult.homeDir)
    expect(process.env.DSH_AGENTS_HOME).toBe(devResult.agentsHomeDir)

    const isolatedDevResult = applyIsolatedEnvironment({
      mode: 'dev',
      userHomeDir: fakeUserHome,
      shareExternalAgents: false,
    })
    expect(isolatedDevResult.agentsHomeDir).toBe(join(fakeUserHome, '.apsis-dev', '.agents'))
    expect(isolatedDevResult.isAgentsIsolated).toBe(true)
    rmSync(fakeUserHome, { recursive: true, force: true })

    // Clean sandbox must ALWAYS isolate DSH_AGENTS_HOME into its ephemeral directory
    const cleanResult = applyIsolatedEnvironment({ mode: 'clean' })
    expect(cleanResult.isEphemeral).toBe(true)
    expect(cleanResult.isAgentsIsolated).toBe(true)
    expect(cleanResult.agentsHomeDir).toBe(join(cleanResult.homeDir, '.agents'))
    expect(existsSync(cleanResult.homeDir)).toBe(true)
    expect(existsSync(cleanResult.agentsHomeDir)).toBe(true)
    rmSync(cleanResult.homeDir, { recursive: true, force: true })
  })

  it('guarantees exactly ONE physical instance of @deepseek-ai/cordis in the monorepo store', () => {
    const pnpmStoreDir = fileURLToPath(new URL('../../../node_modules/.pnpm', import.meta.url))
    const cordisEntries = readdirSync(pnpmStoreDir).filter(entry => entry.startsWith('@deepseek-ai+cordis@'))
    expect(cordisEntries).toHaveLength(1)
  })
})

describe('Agent Preset Drift & Plan-Mode Protocol Sentinel', () => {
  it('keeps preset-apsis plugin roster aligned with upstream preset-standard and preserves full plan-mode protocol', () => {
    const apsisPresetPath = fileURLToPath(
      new URL('../../../packages/bundle-app/presets/apsis.patch.yml', import.meta.url),
    )
    const upstreamStandardPresetPath = requireFromHost.resolve(
      '@deepseek-ai/dsh-web-app/presets/standard.patch.yml',
    )

    const apsisYaml = readFileSync(apsisPresetPath, 'utf8')
    const upstreamYaml = readFileSync(upstreamStandardPresetPath, 'utf8')

    // Skip index 0 (`preset-apsis` vs `preset-standard` root row id) and compare all inner plugin & group IDs
    const apsisPluginIds = extractPresetPluginIds(apsisYaml).slice(1)
    const upstreamPluginIds = extractPresetPluginIds(upstreamYaml).slice(1)
    expect(apsisPluginIds).toEqual(upstreamPluginIds)

    // Verify protocol-critical plan-mode clauses were not accidentally summarized away
    expect(apsisYaml).toContain('Make exit_plan_mode the only and final tool call in that assistant response')
    expect(apsisYaml).toContain('Do not use todo_write to track this planning phase')
    expect(apsisYaml).toContain('conversational agreement')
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
    'boots the isolated `apsis` profile with @apsis-ai/bundle-app, dshmarket, dsh-spotlight, and synchronous entryUrl token',
    async () => {
      const host = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
      })

      try {
        expect(host.port).toBeGreaterThan(0)
        expect(host.profileDir).toContain('apsis')
        expect(host.agentsHomeDir).toBe(join(host.homeDir, '.agents'))
        expect(host.entryUrl).toContain('token=')

        // Verify the generated profile workspace enforces autoInstallPeers: false
        const profileWorkspaceYaml = readFileSync(join(host.profileDir, 'pnpm-workspace.yaml'), 'utf8')
        expect(profileWorkspaceYaml).toContain('autoInstallPeers: false')

        const getService = (key: string): unknown =>
          (host.ctx as unknown as { get(k: string): unknown }).get(key)

        // Core Apsis runtime + core-infra + memory + DSH ctx.web + WebServer must all be mounted
        expect(getService('apsisRuntime')).toBeDefined()
        expect(getService('apsisCoreInfra')).toBeDefined()
        expect(getService('apsisMemory')).toBeDefined()
        expect(getService('web')).toBeDefined()
        expect(getService('webServer')).toBeDefined()

        // Verify core-infra & memory snapshot endpoints enforce authentication (unauthenticated -> 401/403)
        const unauthSnapshot = await fetch(`${host.url}api/apsis/core-infra/snapshot`, { redirect: 'manual' })
        expect([401, 403]).toContain(unauthSnapshot.status)
        const unauthMemSnapshot = await fetch(`${host.url}api/apsis/memory/snapshot`, { redirect: 'manual' })
        expect([401, 403]).toContain(unauthMemSnapshot.status)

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
