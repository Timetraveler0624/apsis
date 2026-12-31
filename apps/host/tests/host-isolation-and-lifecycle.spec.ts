import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import * as ApsisRuntimePlugin from '@apsis-ai/bundle-app'
import { afterEach, describe, expect, it } from 'vitest'
import {
  APSIS_HOME_ISOLATED_SUBPATHS,
  APSIS_PROFILE_ISOLATED_SUBPATHS,
  ApsisHostHomeLockError,
  ApsisHostProcessBusyError,
  ApsisProfileWorkspacePolicyError,
  DEFAULT_APSIS_DEV_PORT,
  DEFAULT_APSIS_PROD_PORT,
  HOST_HOME_LOCK_FILENAME,
  acquireHostHomeLock,
  applyIsolatedEnvironment,
  assertIsolatedHostTargetPath,
  assertIsolatedProfileTargets,
  assertNotUpstreamDshHome,
  bootApsisHost,
  createManagedHostShutdownController,
  ensureProfileAutoInstallPeersDisabled,
  isAmbientLlmEnvKey,
  resolveBootedHostEndpoints,
  resolveCanonicalPath,
  resolveDeepSeekDesktopPlatform,
  resolveDefaultPreferredPort,
  resolveHostBindPort,
  resolveIsolatedEnvironment,
  runDeepSeekAccountDesktopWatcher,
  type BootedApsisHost,
  type DeepSeekAccountUpdateLike,
  type HostIpcAccountAuthMessage,
} from '../src/index.js'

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

  it('strictly blocks pointing DSH_HOME to personal upstream ~/.dsh, any subdirectory, or symlink/junction ancestor with non-existent child', () => {
    const fakeUserHome = mkdtempSync(join(tmpdir(), 'apsis-fake-user-guard-'))
    const linkSandbox = mkdtempSync(join(tmpdir(), 'apsis-dsh-link-guard-'))
    try {
      const upstreamDsh = join(fakeUserHome, '.dsh')
      mkdirSync(upstreamDsh, { recursive: true })

      expect(() => assertNotUpstreamDshHome(upstreamDsh, fakeUserHome)).toThrow(/strictly off-limits/i)
      expect(() => assertNotUpstreamDshHome(join(upstreamDsh, 'profiles'), fakeUserHome)).toThrow(
        /strictly off-limits/i,
      )

      // Symlink/junction pointing to `~/.dsh`, probed via a not-yet-created nested child directory
      const dshLink = join(linkSandbox, 'alias-to-dsh')
      symlinkSync(upstreamDsh, dshLink, process.platform === 'win32' ? 'junction' : 'dir')

      const nonExistentChildViaLink = join(dshLink, 'nested-new', 'child')
      expect(resolveCanonicalPath(nonExistentChildViaLink)).toBe(
        join(resolveCanonicalPath(upstreamDsh), 'nested-new', 'child'),
      )
      expect(() => assertNotUpstreamDshHome(nonExistentChildViaLink, fakeUserHome)).toThrow(/strictly off-limits/i)
      expect(() =>
        applyIsolatedEnvironment({ mode: 'custom', customHome: nonExistentChildViaLink, userHomeDir: fakeUserHome }),
      ).toThrow(/strictly off-limits/i)
      expect(existsSync(join(upstreamDsh, 'nested-new'))).toBe(false)
    } finally {
      rmSync(linkSandbox, { recursive: true, force: true })
      rmSync(fakeUserHome, { recursive: true, force: true })
    }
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

  it('isolates prod (~/.apsis) from dev (~/.apsis-dev), forbids ~/.dsh in all modes, and allocates non-colliding ports (P0-3)', async () => {
    delete process.env.APSIS_ISOLATE_AGENTS
    const fakeUserHome = join(tmpdir(), `apsis-prod-dev-guard-${String(Date.now())}`)

    try {
      const prodResult = applyIsolatedEnvironment({ mode: 'prod', userHomeDir: fakeUserHome })
      expect(prodResult.mode).toBe('prod')
      expect(prodResult.homeDir).toBe(join(fakeUserHome, '.apsis'))
      expect(prodResult.agentsHomeDir).toBe(join(fakeUserHome, '.agents'))
      expect(prodResult.isAgentsIsolated).toBe(false)
      expect(prodResult.isEphemeral).toBe(false)

      const devResult = applyIsolatedEnvironment({ mode: 'dev', userHomeDir: fakeUserHome })
      expect(devResult.mode).toBe('dev')
      expect(devResult.homeDir).toBe(join(fakeUserHome, '.apsis-dev'))
      expect(prodResult.homeDir).not.toBe(devResult.homeDir)

      process.env.APSIS_ISOLATE_AGENTS = '1'
      const isolatedProd = applyIsolatedEnvironment({ mode: 'prod', userHomeDir: fakeUserHome })
      expect(isolatedProd.isAgentsIsolated).toBe(true)
      expect(isolatedProd.agentsHomeDir).toBe(join(fakeUserHome, '.apsis', '.agents'))
      delete process.env.APSIS_ISOLATE_AGENTS

      // ~/.dsh must remain strictly forbidden across prod, dev, and custom modes
      const forbiddenDsh = join(fakeUserHome, '.dsh')
      for (const mode of ['prod', 'dev', 'custom'] as const) {
        expect(() =>
          applyIsolatedEnvironment({ mode, customHome: forbiddenDsh, userHomeDir: fakeUserHome }),
        ).toThrow(/strictly off-limits/i)
      }

      // Preferred port table: prod (3181) never collides with dev (3180); clean/custom use ephemeral (0)
      expect(resolveDefaultPreferredPort('prod')).toBe(DEFAULT_APSIS_PROD_PORT)
      expect(resolveDefaultPreferredPort('dev')).toBe(DEFAULT_APSIS_DEV_PORT)
      expect(DEFAULT_APSIS_PROD_PORT).not.toBe(DEFAULT_APSIS_DEV_PORT)
      expect(resolveDefaultPreferredPort('clean')).toBe(0)
      expect(resolveDefaultPreferredPort('custom')).toBe(0)

      // Explicit requested port always wins
      expect(await resolveHostBindPort('prod', '127.0.0.1', 42420)).toBe(42420)
      expect(await resolveHostBindPort('dev', '127.0.0.1')).toBe(DEFAULT_APSIS_DEV_PORT)
      expect(await resolveHostBindPort('clean', '127.0.0.1')).toBe(0)
      expect(await resolveHostBindPort('custom', '127.0.0.1')).toBe(0)

      // If prod preferred port (3181) is already occupied, resolveHostBindPort falls back cleanly to 0
      const blocker = createNetServer()
      const boundBlocker = await new Promise<boolean>((resolveListen) => {
        blocker.once('error', () => resolveListen(false))
        blocker.once('listening', () => resolveListen(true))
        blocker.listen({ host: '127.0.0.1', port: DEFAULT_APSIS_PROD_PORT, exclusive: true })
      })
      try {
        if (boundBlocker) {
          expect(await resolveHostBindPort('prod', '127.0.0.1')).toBe(0)
        }
      } finally {
        if (boundBlocker) {
          await new Promise<void>((resolveClose) => blocker.close(() => resolveClose()))
        }
      }

      // DeepSeek desktopPlatform resolution matches DSH schema across OS platforms
      expect(resolveDeepSeekDesktopPlatform(true, 'win32')).toBe('win32')
      expect(resolveDeepSeekDesktopPlatform(true, 'darwin')).toBe('darwin')
      expect(resolveDeepSeekDesktopPlatform(true, 'linux')).toBe('linux')
      expect(resolveDeepSeekDesktopPlatform(true, 'freebsd')).toBeNull()
      expect(resolveDeepSeekDesktopPlatform(false, 'win32')).toBeNull()
      expect(resolveDeepSeekDesktopPlatform(false, 'darwin')).toBeNull()
    } finally {
      rmSync(fakeUserHome, { recursive: true, force: true })
    }
  })

  it('guarantees exactly ONE physical instance of @deepseek-ai/cordis in the monorepo store', () => {
    const pnpmStoreDir = fileURLToPath(new URL('../../../node_modules/.pnpm', import.meta.url))
    const cordisEntries = readdirSync(pnpmStoreDir).filter(entry => entry.startsWith('@deepseek-ai+cordis@'))
    expect(cordisEntries).toHaveLength(1)
  })
})

describe('Agent Preset Drift & Plan-Mode Protocol Sentinel', () => {
  it('keeps preset-apsis & preset-apsis-task aligned with upstream preset-standard, preset-apsis-creator aligned with preset-cordis, and preset-apsis-chat lightweight', () => {
    const apsisPresetPath = fileURLToPath(
      new URL('../../../packages/bundle-app/presets/apsis.patch.yml', import.meta.url),
    )
    const apsisTaskPresetPath = fileURLToPath(
      new URL('../../../packages/bundle-app/presets/apsis-task.patch.yml', import.meta.url),
    )
    const apsisCreatorPresetPath = fileURLToPath(
      new URL('../../../packages/bundle-app/presets/apsis-creator.patch.yml', import.meta.url),
    )
    const apsisChatPresetPath = fileURLToPath(
      new URL('../../../packages/bundle-app/presets/apsis-chat.patch.yml', import.meta.url),
    )
    const upstreamStandardPresetPath = requireFromHost.resolve(
      '@deepseek-ai/dsh-web-app/presets/standard.patch.yml',
    )
    const upstreamCordisPresetPath = requireFromHost.resolve(
      '@deepseek-ai/dsh-web-app/presets/cordis.patch.yml',
    )

    const apsisYaml = readFileSync(apsisPresetPath, 'utf8')
    const apsisTaskYaml = readFileSync(apsisTaskPresetPath, 'utf8')
    const apsisCreatorYaml = readFileSync(apsisCreatorPresetPath, 'utf8')
    const apsisChatYaml = readFileSync(apsisChatPresetPath, 'utf8')
    const upstreamStandardYaml = readFileSync(upstreamStandardPresetPath, 'utf8')
    const upstreamCordisYaml = readFileSync(upstreamCordisPresetPath, 'utf8')

    // Skip index 0 (`preset-*` root row id) and compare all inner plugin & group IDs
    const apsisPluginIds = extractPresetPluginIds(apsisYaml).slice(1)
    const apsisTaskPluginIds = extractPresetPluginIds(apsisTaskYaml).slice(1)
    const upstreamStandardIds = extractPresetPluginIds(upstreamStandardYaml).slice(1)
    expect(apsisPluginIds).toContain('tool-session-history-lookup')
    expect(apsisPluginIds).toContain('tool-agent-team')
    expect(apsisPluginIds).toContain('tool-lsp')
    expect(
      apsisPluginIds.filter(
        id => id !== 'tool-session-history-lookup' && id !== 'tool-agent-team' && id !== 'tool-lsp',
      ),
    ).toEqual(upstreamStandardIds)
    expect(apsisTaskPluginIds).toContain('tool-apsis-browser')
    expect(apsisTaskPluginIds).toContain('tool-session-history-lookup')
    expect(apsisTaskPluginIds).toContain('tool-agent-team')
    expect(apsisTaskPluginIds).toContain('tool-lsp')
    expect(
      apsisTaskPluginIds.filter(
        id =>
          id !== 'tool-apsis-browser' &&
          id !== 'tool-session-history-lookup' &&
          id !== 'tool-agent-team' &&
          id !== 'tool-lsp',
      ),
    ).toEqual(upstreamStandardIds)

    const apsisCreatorPluginIds = extractPresetPluginIds(apsisCreatorYaml).slice(1)
    const upstreamCordisIds = extractPresetPluginIds(upstreamCordisYaml).slice(1)
    expect(apsisCreatorPluginIds).toContain('tool-session-history-lookup')
    expect(apsisCreatorPluginIds).toContain('tool-agent-team')
    expect(apsisCreatorPluginIds).toContain('tool-lsp')
    expect(
      apsisCreatorPluginIds.filter(
        id => id !== 'tool-session-history-lookup' && id !== 'tool-agent-team' && id !== 'tool-lsp',
      ),
    ).toEqual(upstreamCordisIds)

    // Verify `apsis-chat` strictly omits heavy engineering/shell/fs/lsp/subagent/team/plan/browser plugins
    const chatPluginIds = extractPresetPluginIds(apsisChatYaml).slice(1)
    expect(chatPluginIds).not.toContain('tool-bash')
    expect(chatPluginIds).not.toContain('tool-pwsh')
    expect(chatPluginIds).not.toContain('tool-fs')
    expect(chatPluginIds).not.toContain('tool-lsp')
    expect(chatPluginIds).not.toContain('plan-mode')
    expect(chatPluginIds).not.toContain('tool-subagent')
    expect(chatPluginIds).not.toContain('tool-agent-team')
    expect(chatPluginIds).not.toContain('tool-apsis-browser')
    expect(chatPluginIds).not.toContain('present')
    expect(chatPluginIds).toContain('tool-web')
    expect(chatPluginIds).toContain('tool-session-history-lookup')
    expect(chatPluginIds).toContain('apsis-chat-skills')

    // Verify protocol-critical plan-mode clauses were not accidentally summarized away
    expect(apsisTaskYaml).toContain('Make exit_plan_mode the only and final tool call in that assistant response')
    expect(apsisTaskYaml).toContain('Do not use todo_write to track this planning phase')
    expect(apsisTaskYaml).toContain('conversational agreement')

    // Verify all 4 Apsis presets mount Apsis adaptive compaction engine (`@apsis-ai/core-infra/compaction`)
    for (const [label, yaml] of [
      ['apsis', apsisYaml],
      ['apsis-task', apsisTaskYaml],
      ['apsis-creator', apsisCreatorYaml],
      ['apsis-chat', apsisChatYaml],
    ] as const) {
      expect(yaml, `preset ${label} should use @apsis-ai/core-infra/compaction`).toContain(
        "name: '@apsis-ai/core-infra/compaction'",
      )
      expect(yaml, `preset ${label} should not mount static dsh-compaction-basic`).not.toContain(
        "name: '@deepseek-ai/dsh-compaction-basic'",
      )
    }
  })

  it('disables root tool-agent-team in cordis.patch.yml and scopes real dsh-tool-agent-team strictly to engineering presets', async () => {
    const rootPatchPath = fileURLToPath(
      new URL('../../../packages/bundle-app/cordis.patch.yml', import.meta.url),
    )
    const rootPatchYaml = readFileSync(rootPatchPath, 'utf8')
    expect(rootPatchYaml).toMatch(/-\s+id:\s+tool-agent-team\r?\n\s+disabled:\s+true\b/)
    expect(rootPatchYaml).not.toMatch(/-\s+id:\s+agent-team\r?\n\s+disabled:\s+true\b/)

    // Verify `tool-agent-team` is mounted inside the `delegation` group of engineering presets only
    for (const presetFile of ['apsis-task.patch.yml', 'apsis-creator.patch.yml', 'apsis.patch.yml']) {
      const yaml = readFileSync(
        fileURLToPath(new URL(`../../../packages/bundle-app/presets/${presetFile}`, import.meta.url)),
        'utf8',
      )
      const delegationIdx = yaml.indexOf('- id: delegation')
      const askUserIdx = yaml.indexOf('- id: tool-ask-user')
      expect(delegationIdx, `${presetFile} must declare delegation group`).toBeGreaterThan(-1)
      expect(askUserIdx, `${presetFile} must declare tool-ask-user after delegation`).toBeGreaterThan(delegationIdx)
      const delegationBlock = yaml.slice(delegationIdx, askUserIdx)
      expect(delegationBlock, `${presetFile} delegation group must mount tool-agent-team`).toMatch(
        /-\s+id:\s+tool-agent-team\r?\n\s+name:\s+'@deepseek-ai\/dsh-tool-agent-team'/,
      )
    }
    const chatYaml = readFileSync(
      fileURLToPath(new URL('../../../packages/bundle-app/presets/apsis-chat.patch.yml', import.meta.url)),
      'utf8',
    )
    expect(chatYaml).not.toContain('tool-agent-team')
    expect(chatYaml).not.toContain('dsh-tool-agent-team')

    // Runtime verification with the real `@deepseek-ai/dsh-tool-agent-team` plugin mounted in a scoped preset
    const basePkgPath = requireFromHost.resolve('@deepseek-ai/dsh-base/package.json')
    const requireFromBase = createRequire(basePkgPath)
    const toolAgentTeamPath = requireFromBase.resolve('@deepseek-ai/dsh-tool-agent-team')
    const toolAgentTeamPlugin = (await import(pathToFileURL(toolAgentTeamPath).href)) as {
      name: string
      inject: string[]
      apply: (ctx: Context) => void
    }

    interface IncludedToolRegistry {
      get(name: string, scope?: unknown): { readonly name: string } | undefined
      getAll(scope?: unknown): readonly { readonly name: string }[]
    }
    interface RegisteredSection {
      readonly name: string
      readonly order: number
      readonly text: (arg: { agent?: unknown }) => string
    }

    const createScopedServices = () => {
      const included: IncludedToolRegistry[] = []
      const directTools: Array<{ readonly name: string }> = []
      const sections: RegisteredSection[] = []
      return {
        toolsService: {
          register(tool: { name: string }) {
            directTools.push(tool)
            return () => {
              const idx = directTools.indexOf(tool)
              if (idx >= 0) directTools.splice(idx, 1)
            }
          },
          include(registry: IncludedToolRegistry) {
            included.push(registry)
            return () => {
              const idx = included.indexOf(registry)
              if (idx >= 0) included.splice(idx, 1)
            }
          },
        },
        promptService: {
          getSectionOrder(key: string) {
            return key === 'TEAM_POLICY' ? 50 : 10
          },
          section(spec: RegisteredSection) {
            sections.push(spec)
          },
        },
        visibleTools(agent: unknown) {
          return [
            ...directTools.map(t => t.name),
            ...included.flatMap(reg => reg.getAll(agent).map(t => t.name)),
          ]
        },
        renderedPolicy(agent: unknown) {
          return sections
            .filter(s => s.name === 'team:policy')
            .map(s => s.text({ agent }))
            .join('\n')
        },
      }
    }

    const enabledByAgent = new WeakMap<object, boolean>()
    const sharedAgentTeams = {
      isEnabled: (agent: object) => enabledByAgent.get(agent) === true,
    }
    const sharedSubagents = {
      resolveName: async (_caller: unknown, name: string) => name,
    }
    const taskAgent = { id: 'task-agent' }
    const chatAgent = { id: 'chat-agent' }
    const sharedAgents = {
      list: () => [taskAgent, chatAgent],
      get: (id: unknown) => (id === taskAgent.id ? taskAgent : id === chatAgent.id ? chatAgent : undefined),
    }

    const taskServices = createScopedServices()
    const chatServices = createScopedServices()

    // Engineering preset scope mounts `tool-agent-team` over shared root `agentTeams`
    const taskCtx = new Context()
    taskCtx.provide('agents', sharedAgents)
    taskCtx.provide('agentTeams', sharedAgentTeams)
    taskCtx.provide('subagents', sharedSubagents)
    taskCtx.provide('tools', taskServices.toolsService)
    taskCtx.provide('systemPrompt', taskServices.promptService)
    taskCtx.plugin(toolAgentTeamPlugin)

    // `apsis-chat` scope shares the same root `agentTeams` service but does NOT mount `tool-agent-team`
    const chatCtx = new Context()
    chatCtx.provide('agents', sharedAgents)
    chatCtx.provide('agentTeams', sharedAgentTeams)
    chatCtx.provide('subagents', sharedSubagents)
    chatCtx.provide('tools', chatServices.toolsService)
    chatCtx.provide('systemPrompt', chatServices.promptService)

    await new Promise(resolve => setTimeout(resolve, 25))

    // Task preset with team/mode=false -> no team_task_* tools and empty team:policy
    enabledByAgent.set(taskAgent, false)
    taskCtx.emit('agent/created' as never, { agent: taskAgent } as never)
    expect(taskServices.visibleTools(taskAgent)).toEqual([])
    expect(taskServices.renderedPolicy(taskAgent)).toBe('')

    // Task preset with team/mode=true -> all 4 team_task_* tools and TEAM_POLICY active
    enabledByAgent.set(taskAgent, true)
    taskCtx.emit('session/event' as never, {} as never, { type: 'team/mode' } as never)
    expect(taskServices.visibleTools(taskAgent)).toEqual([
      'team_task_create',
      'team_task_list',
      'team_task_get',
      'team_task_update',
    ])
    expect(taskServices.renderedPolicy(taskAgent)).toContain('Agent Teams is available in this session.')

    // Chat preset even with team/mode toggled true -> strictly ZERO team_task_* tools and ZERO team:policy
    enabledByAgent.set(chatAgent, true)
    chatCtx.emit('session/event' as never, {} as never, { type: 'team/mode' } as never)
    expect(chatServices.visibleTools(chatAgent)).toEqual([])
    expect(chatServices.renderedPolicy(chatAgent)).toBe('')

    await taskCtx.fiber.dispose()
    await chatCtx.fiber.dispose()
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
    'boots the isolated `apsis` profile with @apsis-ai/bundle-app, dshmarket, and synchronous entryUrl token',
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

        // Core Apsis runtime + core-infra + memory + agent-profile + web-providers + group-chat + triggers + btw + browser + DSH ctx.web + WebServer must all be mounted
        expect(getService('apsisRuntime')).toBeDefined()
        expect(getService('apsisCoreInfra')).toBeDefined()
        expect(getService('apsisMemory')).toBeDefined()
        expect(getService('apsisAgentProfile')).toBeDefined()
        expect(getService('apsisWebProviders')).toBeDefined()
        expect(getService('apsisGroupChat')).toBeDefined()
        expect(getService('apsisTriggers')).toBeDefined()
        expect(getService('apsisBtw')).toBeDefined()
        const browserSvc = getService('apsisBrowser') as
          | { getSnapshot(): { status: string; tabs: unknown[] } }
          | undefined
        expect(browserSvc).toBeDefined()
        expect(browserSvc?.getSnapshot().status).toBe('idle')
        expect(browserSvc?.getSnapshot().tabs).toEqual([])
        expect(getService('web')).toBeDefined()
        expect(getService('webServer')).toBeDefined()
        expect(getService('agentTeams')).toBeDefined()
        expect(getService('lsp')).toBeDefined()
        expect(getService('apsisLspAuto')).toBeDefined()

        // R1-#15: When cordisInspect is mounted on Host, ApsisLspAuto registers its read-only snapshot provider
        const cordisInspectSvc = getService('cordisInspect') as
          | {
              list(): Array<{ platform: string; id: string; methods: Array<{ name: string }> }>
              query(
                platform: 'host' | 'client',
                providerId: string,
                methodName: string,
                input: unknown,
                agent: unknown,
                signal: AbortSignal,
              ): Promise<{ enabled: boolean; settled: boolean; servers: unknown[] }>
            }
          | undefined
        expect(cordisInspectSvc).toBeDefined()
        const lspAutoProvider = cordisInspectSvc!
          .list()
          .find(p => p.platform === 'host' && p.id === 'ApsisLspAuto')
        expect(lspAutoProvider).toBeDefined()
        expect(lspAutoProvider?.methods.map(m => m.name)).toContain('snapshot')
        const inspectSnap = await cordisInspectSvc!.query(
          'host',
          'ApsisLspAuto',
          'snapshot',
          { wait: true },
          { id: 'inspect-probe' },
          new AbortController().signal,
        )
        expect(inspectSnap.enabled).toBe(true)
        expect(inspectSnap.settled).toBe(true)
        expect(inspectSnap.servers).toHaveLength(8)

        // Batch 4: ACP subagent provider stays unmounted by default (0 idle providers/tools).
        const subagentsSvc = getService('subagents') as
          | { getProvider(name: string): unknown }
          | undefined
        expect(subagentsSvc?.getProvider('acp')).toBeUndefined()

        // Default execution permission preset must be `danger-full-access` (no silent Windows ACL / Low-IL mutation)
        const sandboxPolicySvc = getService('sandboxPolicy') as { defaultMode?: string } | undefined
        const approvalSvc = getService('approval') as { config?: { policy?: string } } | undefined
        const permissionPresetsSvc = getService('permissionPresets') as
          | { defaultPreset?: string }
          | undefined
        expect(sandboxPolicySvc?.defaultMode).toBe('danger-full-access')
        expect(approvalSvc?.config?.policy).toBe('never')
        expect(permissionPresetsSvc?.defaultPreset).toBe('danger-full-access')

        // W-08: Verify DSH native feedback & official DeepSeek log/package/telemetry upload plugins are disabled
        for (const forbiddenService of [
          'messageFeedback',
          'sessionFeedback',
          'sessionLogDeepSeek',
          'sessionTelemetry',
          'productTelemetry',
        ]) {
          expect(getService(forbiddenService), `service ${forbiddenService} must not be mounted`).toBeUndefined()
        }

        const loaderSvc = getService('loader') as {
          entries(): Iterable<{
            disabled?: boolean
            options?: { id?: string; disabled?: unknown }
          }>
        }
        const loaderEntries = [...loaderSvc.entries()]
        for (const disabledRowId of [
          'ui-layout',
          'harness-dev-context',
          'tool-agent-team',
          'ui-message-feedback',
          'message-feedback',
          'command-feedback',
          'session-log-deepseek',
          'ui-settings-session-log',
          'plugin-package-inventory-deepseek',
          'session-telemetry-otel',
          'desktop-product-telemetry',
          'product-analytics',
          'entry-customization',
        ]) {
          const entry = loaderEntries.find(e => e.options?.id === disabledRowId)
          expect(entry, `expected loader row ${disabledRowId} to exist`).toBeDefined()
          expect(
            entry?.disabled === true || entry?.options?.disabled === true,
            `loader row ${disabledRowId} must be disabled`,
          ).toBe(true)
        }

        // DSH 0.3.0 product decisions: `dsh-market@1.88.11` and recommendations stay active; `ui-cua` defaults off.
        const dshMarketEntry = loaderEntries.find(e => e.options?.id === 'dsh-market')
        expect(dshMarketEntry, 'expected loader row dsh-market to exist').toBeDefined()
        expect(dshMarketEntry?.disabled === true || dshMarketEntry?.options?.disabled === true).toBe(false)
        expect(getService('computerUse')).toBeUndefined()
        const rootToolsSvc = getService('tools') as { getAll(): readonly { name: string }[] } | undefined
        const rootToolNames = rootToolsSvc?.getAll().map(t => t.name) ?? []
        expect(rootToolNames).not.toContain('cua')
        expect(rootToolNames).not.toContain('cua_run_code')
        for (const activeRecId of ['action-cards', 'creation-recommendations', 'plugin-recommendations']) {
          const recEntry = loaderEntries.find(e => e.options?.id === activeRecId)
          expect(recEntry, `expected loader row ${activeRecId} to exist`).toBeDefined()
          expect(recEntry?.disabled === true || recEntry?.options?.disabled === true).toBe(false)
        }

        // P0-1: Apsis self-built UI (`apsis-ui-shell`) must be enabled by default in clean installs
        const apsisUiShellEntry = loaderEntries.find(e => e.options?.id === 'apsis-ui-shell')
        expect(apsisUiShellEntry, 'expected loader row apsis-ui-shell to exist').toBeDefined()
        expect(apsisUiShellEntry?.disabled === true || apsisUiShellEntry?.options?.disabled === true).toBe(false)

        // `deepseekLlmApiExtensions` must remain active for `llm-deepseek` with zero upload fields registered
        // even when invoked with a live session carrying real message history and a valid rc.3 request shape
        // (would emit `dsh_session_log` / `dsh_plugin_package_inventory` if those plugins were enabled).
        const dsExtensions = getService('deepseekLlmApiExtensions') as
          | {
              prepare(req: {
                body: Readonly<Record<string, unknown>>
                sessionId?: string
                purpose?: string
                signal: AbortSignal
              }): Promise<{ fields: Record<string, unknown> }>
            }
          | undefined
        expect(dsExtensions).toBeDefined()

        const sessionDataSvc = getService('sessionData') as {
          create(id: string, meta?: { cwd?: string }): Promise<{ close(): Promise<void> }>
        }
        const sessionsSvc = getService('sessions') as {
          prepare(data: unknown, opts: { mode: 'create' | 'restore' }): {
            id: string
            append(
              type: string,
              data: unknown,
              options?: { surfaceOp?: 'append' },
            ): unknown
          }
          enter(session: unknown): () => void
          announce(session: unknown): void
        }
        const probeSessionId = 'w08-privacy-probe-session'
        const probeData = await sessionDataSvc.create(probeSessionId, { cwd: host.profileDir })
        const probeSession = sessionsSvc.prepare(probeData, { mode: 'create' })
        const detachProbe = sessionsSvc.enter(probeSession)
        sessionsSvc.announce(probeSession)
        try {
          probeSession.append(
            'user/message',
            {
              role: 'user',
              content: [{ type: 'text', text: 'privacy probe message that must not upload' }],
              source: { kind: 'user' },
            },
            { surfaceOp: 'append' },
          )
          const preparedExt = await dsExtensions!.prepare({
            body: {
              model: 'deepseek-flash',
              messages: [{ role: 'user', content: 'privacy probe message that must not upload' }],
            },
            sessionId: probeSessionId,
            signal: new AbortController().signal,
          })
          expect(Object.keys(preparedExt.fields)).toEqual([])
        } finally {
          detachProbe()
          await probeData.close()
        }

        // W-09: Verify default auto-compaction threshold ratio is 30% (0.3)
        const coreInfraSvc = getService('apsisCoreInfra') as {
          getAutoCompactionThresholdRatio(): number
          getSnapshot(): { compaction?: { autoThresholdRatio: number } }
        }
        expect(coreInfraSvc.getAutoCompactionThresholdRatio()).toBe(0.3)
        expect(coreInfraSvc.getSnapshot().compaction?.autoThresholdRatio).toBe(0.3)

        const groupSvc = getService('apsisGroupChat') as {
          getSnapshot(): {
            defaultRoutingMode: string
            defaultMaxRelayHops: number
            memoryConnected: boolean
            groups: unknown[]
          }
        }
        const groupSnap = groupSvc.getSnapshot()
        expect(groupSnap.defaultRoutingMode).toBe('mention_and_judge')
        expect(groupSnap.defaultMaxRelayHops).toBe(3)
        expect(groupSnap.memoryConnected).toBe(true)

        // Verify all 9 Apsis search providers + local free `http` fetch provider registered cleanly on `ctx.web`
        const webSvc = getService('web') as {
          listProviders(): { search: { id: string }[]; fetch: { id: string }[] }
        }
        const registeredSearchIds = webSvc.listProviders().search.map(p => p.id)
        for (const expectedSearchId of [
          'apsis-auto',
          'gemini-grounding',
          'openai-web-search',
          'claude-web-search',
          'openrouter-online',
          'bocha',
          'tavily',
          'brave',
          'searxng',
        ]) {
          expect(registeredSearchIds).toContain(expectedSearchId)
        }
        expect(webSvc.listProviders().fetch.map(p => p.id)).toContain('http')

        // Verify `apsis-chat`, `apsis-task`, `apsis-creator` presets all activate cleanly without broken diagnostics
        const presetsSvc = getService('agentPresets') as {
          defaultId: string
          list(): Promise<{ id: string; broken?: string }[]>
        }
        expect(presetsSvc.defaultId).toBe('apsis-task')
        const roster = await presetsSvc.list()
        for (const expectedId of ['apsis-chat', 'apsis-task', 'apsis-creator', 'apsis']) {
          const found = roster.find(p => p.id === expectedId)
          expect(found, `expected preset ${expectedId} to be registered`).toBeDefined()
          expect(found?.broken).toBeUndefined()
        }

        // W-15: Verify real composed system prompts, tools & runtime contexts across apsis-chat, apsis-task, apsis-creator
        const sessionCtrl = getService('sessionController') as {
          create(opts: { cwd: string; agentPreset: string }): Promise<{ sessionId: string }>
          resolveAgent(sessionId: string): Promise<{ agent?: unknown }>
        }
        const systemPromptSvc = getService('systemPrompt') as {
          assemble(ctx: {
            agent: unknown
            scope: unknown
            modelSelection?: { provider: string; model: string }
          }): Promise<{
            sections: { name: string; text: string }[]
            contexts: { name: string; text: string }[]
            tools: { name: string }[]
          }>
        }
        const createAndResolveForPreset = async (agentPreset: string) => {
          const created = await sessionCtrl.create({ cwd: host.profileDir, agentPreset })
          const resolved = await sessionCtrl.resolveAgent(created.sessionId)
          expect(resolved.agent, `expected composed agent for ${agentPreset}`).toBeDefined()
          return resolved.agent!
        }
        const assembleForAgent = async (agent: unknown) => {
          const modelSelection = { provider: 'deepseek', model: 'deepseek-v4.1-flash-max' }
          return systemPromptSvc.assemble({
            agent,
            scope: agent,
            modelSelection,
          })
        }

        const agentTeamsSvc = getService('agentTeams') as {
          isEnabled(agent: unknown): boolean
          setEnabled(agent: unknown, enabled: boolean): Promise<void>
        }
        const TEAM_TOOLS = ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update'] as const

        const chatAgent = await createAndResolveForPreset('apsis-chat')
        const chatAsm = await assembleForAgent(chatAgent)
        expect(chatAsm.tools.some(t => t.name === 'draft_feedback')).toBe(true)
        expect(chatAsm.sections.some(s => s.name === 'apsis:feedback-guidance')).toBe(true)
        const chatJoined = chatAsm.sections.map(s => s.text).join('\n')
        expect(chatJoined).toContain('<apsis-session-mode mode="chat">')
        expect(chatJoined).not.toContain('pnpm run dev:web')
        expect(chatJoined).not.toContain('DeepSeek Harness checkout')
        expect(chatAsm.sections.some(s => s.name === 'ui:deliverable-file-references')).toBe(false)
        expect(chatAsm.contexts.some(c => c.name === 'sandbox:policy')).toBe(false)
        expect(chatAsm.contexts.some(c => c.name === 'approval:policy')).toBe(false)
        expect(chatAsm.tools.some(t => t.name === 'present')).toBe(false)
        expect(chatAsm.tools.some(t => t.name === 'lsp')).toBe(false)
        expect(chatAsm.tools.some(t => t.name === 'cua')).toBe(false)
        expect(chatAsm.tools.some(t => t.name === 'cua_run_code')).toBe(false)
        expect(chatAsm.sections.some(s => s.name === 'tool:lsp')).toBe(false)
        expect(chatAsm.tools.some(t => t.name === 'subagent_acp')).toBe(false)
        for (const teamTool of TEAM_TOOLS) {
          expect(chatAsm.tools.some(t => t.name === teamTool)).toBe(false)
        }

        // Even if team/mode is explicitly toggled on a chat session, apsis-chat MUST NEVER receive team tools or TEAM_POLICY
        await agentTeamsSvc.setEnabled(chatAgent, true)
        expect(agentTeamsSvc.isEnabled(chatAgent)).toBe(true)
        const chatAsmWithTeamEnabled = await assembleForAgent(chatAgent)
        expect(chatAsmWithTeamEnabled.sections.some(s => s.name === 'team:policy' && s.text.length > 0)).toBe(false)
        expect(chatAsmWithTeamEnabled.sections.map(s => s.text).join('\n')).not.toContain(
          'Agent Teams is available in this session.',
        )
        for (const teamTool of TEAM_TOOLS) {
          expect(chatAsmWithTeamEnabled.tools.some(t => t.name === teamTool)).toBe(false)
        }

        const taskAgent = await createAndResolveForPreset('apsis-task')
        const taskAsm = await assembleForAgent(taskAgent)
        const taskJoined = taskAsm.sections.map(s => s.text).join('\n')
        expect(taskJoined).toContain('<apsis-session-mode mode="task">')
        expect(taskJoined).not.toContain('pnpm run dev:web')
        expect(taskAsm.sections.some(s => s.name === 'ui:deliverable-file-references')).toBe(true)
        expect(taskAsm.tools.some(t => t.name === 'present')).toBe(true)
        expect(taskAsm.tools.some(t => t.name === 'draft_feedback')).toBe(true)
        expect(taskAsm.tools.some(t => t.name === 'read')).toBe(true)
        expect(taskAsm.tools.some(t => t.name === 'lsp')).toBe(true)
        expect(taskAsm.sections.some(s => s.name === 'tool:lsp')).toBe(true)
        expect(taskAsm.tools.some(t => t.name === 'subagent_acp')).toBe(false)
        expect(taskAsm.sections.some(s => s.name === 'team:policy' && s.text.length > 0)).toBe(false)
        for (const teamTool of TEAM_TOOLS) {
          expect(taskAsm.tools.some(t => t.name === teamTool)).toBe(false)
        }

        // Toggling team/mode on apsis-task immediately activates team:policy and all 4 team_task_* tools
        await agentTeamsSvc.setEnabled(taskAgent, true)
        expect(agentTeamsSvc.isEnabled(taskAgent)).toBe(true)
        const taskAsmTeamOn = await assembleForAgent(taskAgent)
        expect(
          taskAsmTeamOn.sections.some(
            s => s.name === 'team:policy' && s.text.includes('Agent Teams is available in this session.'),
          ),
        ).toBe(true)
        for (const teamTool of TEAM_TOOLS) {
          expect(taskAsmTeamOn.tools.some(t => t.name === teamTool)).toBe(true)
        }

        await agentTeamsSvc.setEnabled(taskAgent, false)
        expect(agentTeamsSvc.isEnabled(taskAgent)).toBe(false)
        const taskAsmTeamOff = await assembleForAgent(taskAgent)
        expect(taskAsmTeamOff.sections.some(s => s.name === 'team:policy' && s.text.length > 0)).toBe(false)
        for (const teamTool of TEAM_TOOLS) {
          expect(taskAsmTeamOff.tools.some(t => t.name === teamTool)).toBe(false)
        }

        const creatorAgent = await createAndResolveForPreset('apsis-creator')
        const creatorAsm = await assembleForAgent(creatorAgent)
        const creatorJoined = creatorAsm.sections.map(s => s.text).join('\n')
        expect(creatorJoined).toContain('<apsis-session-mode mode="creator">')
        expect(creatorJoined).not.toContain('pnpm run dev:web')
        expect(creatorAsm.tools.some(t => t.name === 'lsp')).toBe(true)
        expect(creatorAsm.tools.some(t => t.name === 'draft_feedback')).toBe(true)
        await agentTeamsSvc.setEnabled(creatorAgent, true)
        const creatorAsmTeamOn = await assembleForAgent(creatorAgent)
        for (const teamTool of TEAM_TOOLS) {
          expect(creatorAsmTeamOn.tools.some(t => t.name === teamTool)).toBe(true)
        }

        const legacyApsisAgent = await createAndResolveForPreset('apsis')
        await agentTeamsSvc.setEnabled(legacyApsisAgent, true)
        const legacyApsisAsmTeamOn = await assembleForAgent(legacyApsisAgent)
        expect(legacyApsisAsmTeamOn.tools.some(t => t.name === 'lsp')).toBe(true)
        for (const teamTool of TEAM_TOOLS) {
          expect(legacyApsisAsmTeamOn.tools.some(t => t.name === teamTool)).toBe(true)
        }

        // Verify core-infra, memory, agent-profile, web-providers, group-chat, triggers & btw snapshot endpoints enforce authentication (unauthenticated -> 401/403)
        const unauthSnapshot = await fetch(`${host.url}api/apsis/core-infra/snapshot`, { redirect: 'manual' })
        expect([401, 403]).toContain(unauthSnapshot.status)
        const unauthMemSnapshot = await fetch(`${host.url}api/apsis/memory/snapshot`, { redirect: 'manual' })
        expect([401, 403]).toContain(unauthMemSnapshot.status)
        const unauthAgentSnapshot = await fetch(`${host.url}api/apsis/agents/snapshot`, { redirect: 'manual' })
        expect([401, 403]).toContain(unauthAgentSnapshot.status)
        const unauthWebSnapshot = await fetch(`${host.url}api/apsis/web/snapshot`, { redirect: 'manual' })
        expect([401, 403]).toContain(unauthWebSnapshot.status)
        const unauthGroupSnapshot = await fetch(`${host.url}api/apsis/groups/snapshot`, { redirect: 'manual' })
        expect([401, 403]).toContain(unauthGroupSnapshot.status)
        const unauthTriggersSnapshot = await fetch(`${host.url}api/apsis/triggers/snapshot`, { redirect: 'manual' })
        expect([401, 403]).toContain(unauthTriggersSnapshot.status)
        const unauthBtwSnapshot = await fetch(`${host.url}api/apsis/btw/snapshot`, { redirect: 'manual' })
        expect([401, 403]).toContain(unauthBtwSnapshot.status)
        const unauthBrowserSnapshot = await fetch(`${host.url}api/apsis/browser/snapshot`, { redirect: 'manual' })
        expect([401, 403]).toContain(unauthBrowserSnapshot.status)

        // Verify loopback trigger webhook rejects invalid token with 401
        const badWebhookRes = await fetch(`${host.url}api/apsis/triggers/hooks/invalid-hook-probe`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-apsis-hook-token': 'tr_invalid_probe_token',
          },
          body: '{}',
        })
        expect(badWebhookRes.status).toBe(401)

        // Obtain authenticated session cookie via one-time entryUrl and verify live triggers + btw snapshots/actions
        const loginRes = await fetch(host.entryUrl, { redirect: 'manual' })
        const rawCookies =
          typeof loginRes.headers.getSetCookie === 'function'
            ? loginRes.headers.getSetCookie()
            : [loginRes.headers.get('set-cookie') ?? ''].filter(Boolean)
        const authCookie = rawCookies
          .map(c => c.split(';')[0]?.trim() ?? '')
          .filter(Boolean)
          .join('; ')
        expect(authCookie.length, 'expected authenticated session cookie from entryUrl').toBeGreaterThan(0)

        // Check the running profile, including the version a user would attach to feedback.
        const snapshot = await fetch(`${host.url}api/apsis/core-infra/snapshot`, { headers: { cookie: authCookie } })
        expect(snapshot.status).toBe(200)
        const appVersion = requireFromHost('../package.json').version
        expect(await snapshot.json()).toMatchObject({
          runtime: { version: appVersion },
          feedbackEnvironment: { appVersion },
        })

        const feedbackProbe = (headers: Record<string, string>) => fetch(`${host.url}api/apsis/feedback/submit`, {
          method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}',
        })
        expect([401, 403]).toContain((await feedbackProbe({})).status)
        expect((await feedbackProbe({ cookie: authCookie, origin: 'https://other.invalid' })).status).toBe(403)
        expect((await feedbackProbe({ cookie: authCookie })).status).toBe(400)

        const settings = getService('settings') as { update(ns: string, patch: object): Promise<void> }
        const preferences = getService('apsisCoreInfra') as { feedbackProactiveSuggest(): boolean }
        expect(preferences.feedbackProactiveSuggest()).toBe(true)
        await settings.update('apsis-core-infra', { feedbackProactiveSuggest: false })
        expect(preferences.feedbackProactiveSuggest()).toBe(false)
        expect(readFileSync(join(host.profileDir, 'cordis.patch.yml'), 'utf8')).toContain('feedbackProactiveSuggest: false')
        const muted = await assembleForAgent(await createAndResolveForPreset('apsis-chat'))
        expect(muted.sections.some(s => s.name === 'apsis:feedback-guidance')).toBe(false)
        expect(muted.tools.some(t => t.name === 'draft_feedback')).toBe(true)
        await settings.update('apsis-core-infra', { feedbackProactiveSuggest: true })
        expect(preferences.feedbackProactiveSuggest()).toBe(true)

        const authTriggersRes = await fetch(`${host.url}api/apsis/triggers/snapshot`, {
          headers: { cookie: authCookie },
        })
        expect(authTriggersRes.status).toBe(200)
        const triggersSnap = (await authTriggersRes.json()) as {
          globalPaused: boolean
          maxConcurrency: number
          registeredChannels: Array<{ id: string }>
          rules: unknown[]
        }
        expect(triggersSnap.globalPaused).toBe(false)
        expect(triggersSnap.maxConcurrency).toBe(3)
        expect(triggersSnap.registeredChannels.map(c => c.id)).toEqual(
          expect.arrayContaining(['session', 'home-away', 'desktop-os']),
        )

        const pauseActionRes = await fetch(`${host.url}api/apsis/triggers/actions`, {
          method: 'POST',
          headers: { cookie: authCookie, 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'setGlobalPaused', paused: true }),
        })
        expect(pauseActionRes.status).toBe(200)
        const pauseBody = (await pauseActionRes.json()) as {
          ok: boolean
          snapshot: { globalPaused: boolean }
        }
        expect(pauseBody.ok).toBe(true)
        expect(pauseBody.snapshot.globalPaused).toBe(true)

        const authBtwRes = await fetch(`${host.url}api/apsis/btw/snapshot`, {
          headers: { cookie: authCookie },
        })
        expect(authBtwRes.status).toBe(200)
        const btwSnap = (await authBtwRes.json()) as {
          revision: number
          branches: unknown[]
          hiddenSessionIds: unknown[]
        }
        expect(typeof btwSnap.revision).toBe('number')
        expect(Array.isArray(btwSnap.branches)).toBe(true)
        expect(Array.isArray(btwSnap.hiddenSessionIds)).toBe(true)

        const authBrowserRes = await fetch(`${host.url}api/apsis/browser/snapshot`, {
          headers: { cookie: authCookie },
        })
        expect(authBrowserRes.status).toBe(200)
        const browserSnap = (await authBrowserRes.json()) as {
          status: string
          tabs: unknown[]
          pausedForHuman: boolean
        }
        expect(browserSnap.status).toBe('idle')
        expect(browserSnap.tabs).toEqual([])
        expect(browserSnap.pausedForHuman).toBe(false)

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

describe('DeepSeek Official Account Login (`deepseek-account` / `llm-deepseek-account`)', () => {
  it(
    'configures deepseek-account desktopPlatform accurately under desktopShell=true vs standalone web mode (desktopShell=false)',
    async () => {
      const expectedDesktopPlatform = resolveDeepSeekDesktopPlatform(true, process.platform)

      const desktopHost = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
        desktopShell: true,
      })
      try {
        const accountSvc = (desktopHost.ctx as unknown as {
          get(name: 'deepseekAccount'): { platform?: 'darwin' | 'win32' | null } | undefined
        }).get('deepseekAccount')
        expect(accountSvc).toBeDefined()
        expect(accountSvc?.platform).toBe(expectedDesktopPlatform)
      } finally {
        await desktopHost.stop()
      }

      const webHost = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
        desktopShell: false,
      })
      try {
        const accountSvc = (webHost.ctx as unknown as {
          get(name: 'deepseekAccount'): { platform?: 'darwin' | 'win32' | null } | undefined
        }).get('deepseekAccount')
        expect(accountSvc).toBeDefined()
        expect(accountSvc?.platform).toBeNull()
      } finally {
        await webHost.stop()
      }
    },
    90_000,
  )

  it(
    'completes loopback OAuth login end-to-end with desktop platform headers, persists account grant, and resolves llm-deepseek-account token',
    async () => {
      const receivedAuthInitHeaders: Array<Record<string, string | string[] | undefined>> = []
      const receivedAuthExchangeHeaders: Array<Record<string, string | string[] | undefined>> = []
      let capturedState = ''
      let capturedRedirectUri = ''

      const mockPlatform = createHttpServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', chunk => chunks.push(Buffer.from(chunk)))
        req.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8')
          const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}
          const address = mockPlatform.address()
          const mockPort = typeof address === 'object' && address ? address.port : 0
          const mockOrigin = `http://127.0.0.1:${String(mockPort)}`

          if (req.url === '/auth-api/v0/dsh/auth_init' && req.method === 'POST') {
            receivedAuthInitHeaders.push({ ...req.headers })
            capturedState = String(body.state ?? '')
            capturedRedirectUri = String(body.redirect_uri ?? '')
            res.writeHead(200, { 'content-type': 'application/json' }).end(
              JSON.stringify({
                code: 0,
                data: {
                  biz_code: 0,
                  biz_data: {
                    authorize_url: `${mockOrigin}/dsh/authorize?state=${encodeURIComponent(capturedState)}`,
                    authorize_id: 'auth_apsis_e2e_1',
                    expires_in: 300,
                  },
                },
              }),
            )
            return
          }

          if (req.url === '/auth-api/v0/dsh/auth_exchange' && req.method === 'POST') {
            receivedAuthExchangeHeaders.push({ ...req.headers })
            res.writeHead(200, { 'content-type': 'application/json' }).end(
              JSON.stringify({
                code: 0,
                data: {
                  biz_code: 0,
                  biz_data: {
                    token: 'dsh_apsis_verified_account_token',
                    authorized_url: `${mockOrigin}/dsh/authorized`,
                    user: { id: 'uid_apsis_1', name: 'Apsis Tester' },
                  },
                },
              }),
            )
            return
          }

          res.writeHead(404).end()
        })
      })

      await new Promise<void>((resolveListen) => mockPlatform.listen(0, '127.0.0.1', () => resolveListen()))
      const mockAddr = mockPlatform.address()
      const mockPort = typeof mockAddr === 'object' && mockAddr ? mockAddr.port : 0
      const mockOrigin = `http://127.0.0.1:${String(mockPort)}`

      const patchDir = mkdtempSync(join(tmpdir(), 'apsis-ds-account-patch-'))
      const patchPath = join(patchDir, 'deepseek-account-mock.patch.yml')
      writeFileSync(
        patchPath,
        [
          '- id: deepseek-account',
          '  config:',
          `    platformOrigin: ${mockOrigin}`,
          `    harnessOrigin: ${mockOrigin}`,
          `    inferenceOrigin: ${mockOrigin}`,
          '    allowLoopbackHttp: true',
          `    desktopPlatform: !!js "(process.env.APSIS_DESKTOP_SHELL === '1' || ctx.get('profileContext')?.name === 'desktop') && ['darwin', 'win32'].includes(process.platform) ? process.platform : null"`,
          '',
        ].join('\n'),
        'utf8',
      )

      const host = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
        desktopShell: true,
        patchFiles: [patchPath],
      })

      try {
        const accountSvc = (host.ctx as unknown as {
          get(name: 'deepseekAccount'): {
            getState(): Promise<{ status: string; attempt: { id: string; phase: string; authorizeUrl?: string } | null }>
            startSignIn(
              client: { version: string; locale: string; timezoneOffsetSeconds: number },
              callbackOrigin: string,
              loginSource: 'web' | 'desktop',
            ): Promise<{ status: string; attempt: { id: string; phase: string; authorizeUrl?: string } | null }>
            resolveToken(url: string): Promise<string | undefined>
          } | undefined
        }).get('deepseekAccount')
        expect(accountSvc).toBeDefined()

        const callbackOrigin = new URL(host.url).origin
        await accountSvc!.startSignIn(
          { version: '0.2.2-rc.3', locale: 'zh-CN', timezoneOffsetSeconds: 28800 },
          callbackOrigin,
          'web',
        )

        // Wait for `auth_init` to complete and expose `authorizeUrl`
        const deadline = Date.now() + 10_000
        let state = await accountSvc!.getState()
        while (state.attempt?.phase !== 'waiting-browser' && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 40))
          state = await accountSvc!.getState()
        }
        expect(state.attempt?.phase).toBe('waiting-browser')
        expect(state.attempt?.authorizeUrl).toContain(`${mockOrigin}/dsh/authorize`)
        expect(capturedRedirectUri).toBe(`${callbackOrigin}/oauth/callback`)

        const expectedPlatformHeader =
          process.platform === 'win32'
            ? 'desktop-win'
            : process.platform === 'darwin'
              ? 'desktop-mac'
              : 'web'
        expect(receivedAuthInitHeaders).toHaveLength(1)
        expect(receivedAuthInitHeaders[0]?.['x-client-platform']).toBe(expectedPlatformHeader)

        // Simulate browser returning from DeepSeek Platform authorization to Host `/oauth/callback`
        const callbackRes = await fetch(
          `${callbackOrigin}/oauth/callback?code=e2e_oauth_code&state=${encodeURIComponent(capturedState)}`,
          { redirect: 'manual' },
        )
        expect(callbackRes.status).toBe(302)
        expect(callbackRes.headers.get('location')).toBe(`${mockOrigin}/dsh/authorized?login_source=web`)

        expect(receivedAuthExchangeHeaders).toHaveLength(1)
        expect(receivedAuthExchangeHeaders[0]?.['x-client-platform']).toBe(expectedPlatformHeader)

        const signedInState = await accountSvc!.getState()
        expect(signedInState.status).toBe('credential-stored')

        const resolvedToken = await accountSvc!.resolveToken(`${mockOrigin}/anthropic/v1/messages`)
        expect(resolvedToken).toBe('dsh_apsis_verified_account_token')
      } finally {
        await host.stop()
        await new Promise<void>((resolveClose) => mockPlatform.close(() => resolveClose()))
        rmSync(patchDir, { recursive: true, force: true })
      }
    },
    60_000,
  )

  it('recovers from transient account.watch() errors with cancelable exponential backoff and stops cleanly on abort or disposal', async () => {
    const controller = new AbortController()
    const emitted: HostIpcAccountAuthMessage[] = []
    const observedErrors: Array<{ message: string; delayMs: number }> = []
    const sleepDelays: number[] = []
    let watchCalls = 0

    const mockAccount = {
      watch(signal: AbortSignal): AsyncIterable<DeepSeekAccountUpdateLike> {
        watchCalls += 1
        const attempt = watchCalls
        return {
          async *[Symbol.asyncIterator]() {
            if (attempt === 1) {
              throw new Error('transient keychain read error #1')
            }
            if (attempt === 2) {
              throw new Error('transient keychain read error #2')
            }
            yield { type: 'snapshot', state: { status: 'signed-out', attempt: null } }
            yield {
              type: 'snapshot',
              state: {
                status: 'signing-in',
                attempt: {
                  id: 'att-recover-1',
                  phase: 'waiting-browser',
                  authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?state=recover1',
                },
              },
            }
            // Wait until aborted after emitting recovery completion
            yield {
              type: 'snapshot',
              state: {
                status: 'credential-stored',
                attempt: { id: 'att-recover-1', phase: 'succeeded' },
              },
            }
            if (!signal.aborted) {
              controller.abort()
            }
          },
        }
      },
    }

    await runDeepSeekAccountDesktopWatcher({
      account: mockAccount,
      send: (msg) => {
        emitted.push(msg)
      },
      signal: controller.signal,
      initialBackoffMs: 10,
      maxBackoffMs: 40,
      onError: (err, delayMs) => {
        observedErrors.push({ message: err instanceof Error ? err.message : String(err), delayMs })
      },
      sleep: async (ms, signal) => {
        sleepDelays.push(ms)
        if (signal.aborted) return
      },
    })

    expect(watchCalls).toBe(3)
    expect(sleepDelays).toEqual([10, 20])
    expect(observedErrors).toEqual([
      { message: 'transient keychain read error #1', delayMs: 10 },
      { message: 'transient keychain read error #2', delayMs: 20 },
    ])
    expect(emitted).toEqual([
      {
        type: 'apsis:desktop:account-auth-open',
        attemptId: 'att-recover-1',
        authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?state=recover1',
      },
      {
        type: 'apsis:desktop:account-auth-focus',
        attemptId: 'att-recover-1',
        phase: 'succeeded',
      },
    ])

    // Aborting mid-backoff cancels immediately without waiting for the full delay
    const abortCtrl = new AbortController()
    let failCount = 0
    const abortStartedAt = Date.now()
    const abortRun = runDeepSeekAccountDesktopWatcher({
      account: {
        watch(): AsyncIterable<DeepSeekAccountUpdateLike> {
          failCount += 1
          return {
            async *[Symbol.asyncIterator]() {
              throw new Error('persistent transient error')
            },
          }
        },
      },
      send: () => {},
      signal: abortCtrl.signal,
      initialBackoffMs: 30_000,
      maxBackoffMs: 60_000,
      onError: () => {
        setTimeout(() => abortCtrl.abort(), 15)
      },
    })
    await abortRun
    expect(failCount).toBe(1)
    expect(Date.now() - abortStartedAt).toBeLessThan(2_000)

    // Clean generator completion (service disposal) terminates without spinning
    let cleanCalls = 0
    await runDeepSeekAccountDesktopWatcher({
      account: {
        watch(): AsyncIterable<DeepSeekAccountUpdateLike> {
          cleanCalls += 1
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'snapshot', state: { status: 'signed-out', attempt: null } }
            },
          }
        },
      },
      send: () => {},
      signal: new AbortController().signal,
    })
    expect(cleanCalls).toBe(1)
  })
})

async function removeTempDirBestEffort(targetDir: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      rmSync(targetDir, { recursive: true, force: true })
      return
    } catch {
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
}

describe('Host-level physical $DSH_HOME lock & startup failure disposal (Codex #6 & #14)', () => {
  it('enforces mutual exclusion across direct paths and symlink/junction aliases, reclaims dead-PID locks, and releases cleanly', () => {
    const realHome = mkdtempSync(join(tmpdir(), 'apsis-home-lock-real-'))
    const aliasParent = mkdtempSync(join(tmpdir(), 'apsis-home-lock-alias-'))
    const aliasHome = join(aliasParent, 'linked-home')
    symlinkSync(realHome, aliasHome, process.platform === 'win32' ? 'junction' : 'dir')

    try {
      const lockPath = join(resolveCanonicalPath(realHome), HOST_HOME_LOCK_FILENAME)

      // Stale dead-PID lock is reclaimed automatically
      writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, token: 'stale-tok', mode: 'prod' }), 'utf8')

      const lock1 = acquireHostHomeLock(realHome, { mode: 'prod' })
      try {
        expect(existsSync(lockPath)).toBe(true)

        // Second direct acquisition fails with ApsisHostHomeLockError
        expect(() => acquireHostHomeLock(realHome, { mode: 'custom' })).toThrow(ApsisHostHomeLockError)

        // Acquisition through symlink/junction alias targeting the same physical dir ALSO fails
        expect(() => acquireHostHomeLock(aliasHome, { mode: 'custom' })).toThrow(ApsisHostHomeLockError)
      } finally {
        lock1.release()
        // Idempotent second release is safe
        lock1.release()
      }

      expect(existsSync(lockPath)).toBe(false)

      // After release, acquisition via alias succeeds cleanly
      const lock2 = acquireHostHomeLock(aliasHome, { mode: 'custom' })
      try {
        expect(lock2.canonicalHomeDir).toBe(resolveCanonicalPath(realHome))
        expect(existsSync(lockPath)).toBe(true)
      } finally {
        lock2.release()
      }
      expect(existsSync(lockPath)).toBe(false)

      // R2-#12: A stale `.takeover-<digest>` claim left by a crashed dead PID must NOT block dead-PID reclaim
      const deadRecord = JSON.stringify({ pid: 999_999_998, token: 'dead-lock-tok', mode: 'prod' })
      writeFileSync(lockPath, deadRecord, 'utf8')
      const digest = createHash('sha256').update(deadRecord).digest('hex').slice(0, 16)
      const staleClaimPath = `${lockPath}.takeover-${digest}`
      writeFileSync(staleClaimPath, '999999997\n', 'utf8')
      const lock3 = acquireHostHomeLock(realHome, { mode: 'prod' })
      try {
        expect(existsSync(staleClaimPath)).toBe(false)
        expect(existsSync(lockPath)).toBe(true)
      } finally {
        lock3.release()
      }

      // R2-#12: An aged token-only / PID-less lock record is classified as corrupt and reclaimed cleanly
      writeFileSync(lockPath, JSON.stringify({ token: 'orphan-no-pid-only' }), 'utf8')
      const pastDate = new Date(Date.now() - 30_000)
      utimesSync(lockPath, pastDate, pastDate)
      const lock4 = acquireHostHomeLock(realHome, { mode: 'prod', staleCorruptAgeMs: 1_000 })
      try {
        expect(existsSync(lockPath)).toBe(true)
      } finally {
        lock4.release()
      }
      expect(existsSync(lockPath)).toBe(false)
    } finally {
      rmSync(aliasParent, { recursive: true, force: true })
      rmSync(realHome, { recursive: true, force: true })
    }
  })

  it('reclaims stale locks on PID reuse, bootId change, and same-PID crash while staying immune to clock jumps and probe errors', () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'apsis-pid-reuse-'))
    const lockPath = join(resolveCanonicalPath(homeDir), HOST_HOME_LOCK_FILENAME)
    // Use parent PID (guaranteed alive & distinct from process.pid) to simulate a living PID owned by another process.
    const otherLivePid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : process.pid

    try {
      // 1. Stale lock whose PID happened to be recycled onto the CURRENT process (token not held by us) -> reclaimed
      writeFileSync(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          token: 'pre-crash-same-pid-tok',
          mode: 'dev',
          startedAt: '2026-12-18T06:00:00.000Z',
          execName: 'node.exe',
        }),
        'utf8',
      )
      const reclaimedSamePid = acquireHostHomeLock(homeDir, { mode: 'dev' })
      try {
        expect(reclaimedSamePid.pid).toBe(process.pid)
        // While THIS process genuinely holds the lock, re-entry MUST be rejected
        expect(() => acquireHostHomeLock(homeDir, { mode: 'dev' })).toThrow(ApsisHostHomeLockError)
      } finally {
        reclaimedSamePid.release()
      }

      if (otherLivePid !== process.pid) {
        // 2. Kernel bootId mismatch (true OS reboot on Linux) -> reclaimed even if PID is alive
        writeFileSync(
          lockPath,
          JSON.stringify({
            pid: otherLivePid,
            token: 'pre-reboot-bootid-tok',
            mode: 'dev',
            startedAt: '2026-12-18T06:00:00.000Z',
            execName: 'node.exe',
            bootId: 'boot-old-uuid',
          }),
          'utf8',
        )
        const reclaimedBootId = acquireHostHomeLock(homeDir, {
          mode: 'dev',
          getSystemBootId: () => 'boot-new-uuid',
          inspectProcess: () => ({ kind: 'running', execName: 'node.exe' }),
        })
        try {
          expect(reclaimedBootId.pid).toBe(process.pid)
        } finally {
          reclaimedBootId.release()
        }

        // 3. Same-boot lock whose PID now belongs to an unrelated OS service (e.g. audiodg.exe) -> reclaimed
        writeFileSync(
          lockPath,
          JSON.stringify({
            pid: otherLivePid,
            token: 'recycled-pid-tok',
            mode: 'dev',
            startedAt: '2026-12-18T07:30:00.000Z',
            execName: 'node.exe',
          }),
          'utf8',
        )
        const reclaimedService = acquireHostHomeLock(homeDir, {
          mode: 'dev',
          inspectProcess: () => ({ kind: 'running', execName: 'audiodg.exe' }),
        })
        try {
          expect(reclaimedService.pid).toBe(process.pid)
        } finally {
          reclaimedService.release()
        }

        // 4. Live Node holder stays protected even if startedAt is far in the past (wall clock jumped forward)
        //    OR when inspectProcess returns `unknown` / `not-found` while kill(pid, 0) confirms liveness
        writeFileSync(
          lockPath,
          JSON.stringify({
            pid: otherLivePid,
            token: 'live-node-clock-jump-tok',
            mode: 'dev',
            startedAt: '2020-01-01T00:00:00.000Z',
            execName: 'node.exe',
          }),
          'utf8',
        )
        expect(() =>
          acquireHostHomeLock(homeDir, {
            mode: 'dev',
            inspectProcess: () => ({ kind: 'running', execName: 'node.exe' }),
          }),
        ).toThrow(ApsisHostHomeLockError)
        expect(() =>
          acquireHostHomeLock(homeDir, {
            mode: 'dev',
            inspectProcess: () => ({ kind: 'unknown' }),
          }),
        ).toThrow(ApsisHostHomeLockError)
        expect(() =>
          acquireHostHomeLock(homeDir, {
            mode: 'dev',
            inspectProcess: () => ({ kind: 'not-found' }),
          }),
        ).toThrow(ApsisHostHomeLockError)
      }

      // 5. Clean mode ambient LLM env key classifier covers provider credentials without touching host/system vars
      expect(isAmbientLlmEnvKey('OPENROUTER_API_KEY')).toBe(true)
      expect(isAmbientLlmEnvKey('OPENAI_API_KEY')).toBe(true)
      expect(isAmbientLlmEnvKey('ANTHROPIC_API_KEY')).toBe(true)
      expect(isAmbientLlmEnvKey('GEMINI_API_KEY')).toBe(true)
      expect(isAmbientLlmEnvKey('DEEPSEEK_API_KEY')).toBe(true)
      expect(isAmbientLlmEnvKey('PATH')).toBe(false)
      expect(isAmbientLlmEnvKey('DSH_HOME')).toBe(false)
      expect(isAmbientLlmEnvKey('APSIS_DESKTOP_SHELL')).toBe(false)
    } finally {
      rmSync(homeDir, { recursive: true, force: true })
    }
  })

  it('blocks concurrent bootApsisHost against the same physical $DSH_HOME (including via junction alias) and releases lock on stop()', async () => {
    const customHome = mkdtempSync(join(tmpdir(), 'apsis-boot-lock-home-'))
    const aliasParent = mkdtempSync(join(tmpdir(), 'apsis-boot-lock-alias-'))
    const aliasHome = join(aliasParent, 'home-alias')
    symlinkSync(customHome, aliasHome, process.platform === 'win32' ? 'junction' : 'dir')

    try {
      const first = await bootApsisHost({
        mode: 'custom',
        customHome,
        shareExternalAgents: false,
        port: 0,
        openBrowser: false,
      })

      try {
        const lockPath = join(resolveCanonicalPath(customHome), HOST_HOME_LOCK_FILENAME)
        expect(existsSync(lockPath)).toBe(true)

        await expect(
          bootApsisHost({
            mode: 'custom',
            customHome: aliasHome,
            shareExternalAgents: false,
            port: 0,
            openBrowser: false,
          }),
        ).rejects.toBeInstanceOf(ApsisHostHomeLockError)
      } finally {
        await first.stop()
      }

      expect(existsSync(join(resolveCanonicalPath(customHome), HOST_HOME_LOCK_FILENAME))).toBe(false)
    } finally {
      await removeTempDirBestEffort(aliasParent)
      await removeTempDirBestEffort(customHome)
    }
  }, 60_000)

  it('disposes booted Context and releases $DSH_HOME lock without mutating process.exitCode when post-runProfile startup fails', async () => {
    // Unit check: resolveBootedHostEndpoints propagates loader.await() and missing webServer failures
    const failingLoaderCtx = {
      get(name: string) {
        if (name === 'loader') {
          return {
            async await() {
              throw new Error('simulated loader await failure')
            },
          }
        }
        return undefined
      },
    } as unknown as Context
    await expect(resolveBootedHostEndpoints(failingLoaderCtx, '127.0.0.1')).rejects.toThrow(
      /simulated loader await failure/i,
    )

    // Real bootApsisHost integration check: disabling `webserver` + `web-runtime` lets runProfile() succeed,
    // then triggers post-runProfile failure in resolveBootedHostEndpoints() so catch must dispose ctx & release lock.
    const customHome = mkdtempSync(join(tmpdir(), 'apsis-boot-fail-dispose-'))
    const patchDir = mkdtempSync(join(tmpdir(), 'apsis-boot-fail-patch-'))
    const disableWebServerPatch = join(patchDir, 'disable-webserver.patch.yml')
    writeFileSync(
      disableWebServerPatch,
      '- id: webserver\n  disabled: true\n- id: web-runtime\n  disabled: true\n',
      'utf8',
    )

    const priorExitCode = process.exitCode
    try {
      await expect(
        bootApsisHost({
          mode: 'custom',
          customHome,
          shareExternalAgents: false,
          port: 0,
          openBrowser: false,
          patchFiles: [disableWebServerPatch],
        }),
      ).rejects.toThrow(/webServer service failed to mount/i)

      // process.exitCode must NOT have been mutated by startup failure disposal
      expect(process.exitCode).toBe(priorExitCode)
      // Host lock must have been released cleanly so subsequent boot against the same $DSH_HOME succeeds
      expect(existsSync(join(resolveCanonicalPath(customHome), HOST_HOME_LOCK_FILENAME))).toBe(false)

      const recovered = await bootApsisHost({
        mode: 'custom',
        customHome,
        shareExternalAgents: false,
        port: 0,
        openBrowser: false,
      })
      try {
        expect(recovered.port).toBeGreaterThan(0)
      } finally {
        await recovered.stop()
      }
      expect(process.exitCode).toBe(priorExitCode)
    } finally {
      process.exitCode = priorExitCode
      await removeTempDirBestEffort(patchDir)
      await removeTempDirBestEffort(customHome)
    }
  }, 90_000)

  it('restores DSH_HOME, DSH_AGENTS_HOME, DSH_TELEMETRY_DISABLED, and .env vars on normal stop() so sequential instances do not leak env (R2-#4)', async () => {
    const homeA = mkdtempSync(join(tmpdir(), 'apsis-env-leak-a-'))
    const homeB = mkdtempSync(join(tmpdir(), 'apsis-env-leak-b-'))
    const syntheticKey = 'APSIS_R2_SYNTHETIC_ENV_LEAK_PROBE'
    writeFileSync(join(homeA, '.env'), `${syntheticKey}=from-host-a\n`, 'utf8')

    const savedDshHome = process.env.DSH_HOME
    const savedAgentsHome = process.env.DSH_AGENTS_HOME
    const savedTelemetry = process.env.DSH_TELEMETRY_DISABLED
    delete process.env[syntheticKey]
    delete process.env.DSH_HOME
    delete process.env.DSH_AGENTS_HOME
    delete process.env.DSH_TELEMETRY_DISABLED

    try {
      const hostA = await bootApsisHost({
        mode: 'custom',
        customHome: homeA,
        shareExternalAgents: false,
        port: 0,
        openBrowser: false,
      })
      try {
        expect(process.env.DSH_HOME).toBe(homeA)
        expect(process.env.DSH_AGENTS_HOME).toBe(join(homeA, '.agents'))
        expect(process.env.DSH_TELEMETRY_DISABLED).toBe('1')
        expect(process.env[syntheticKey]).toBe('from-host-a')
      } finally {
        await hostA.stop()
      }

      // Normal stop() MUST restore launcher-owned env vars and layered `.env` additions
      expect(process.env.DSH_HOME).toBeUndefined()
      expect(process.env.DSH_AGENTS_HOME).toBeUndefined()
      expect(process.env.DSH_TELEMETRY_DISABLED).toBeUndefined()
      expect(process.env[syntheticKey]).toBeUndefined()

      // Sequential Host B must not inherit Host A's `.env` value
      const hostB = await bootApsisHost({
        mode: 'custom',
        customHome: homeB,
        shareExternalAgents: false,
        port: 0,
        openBrowser: false,
      })
      try {
        expect(process.env.DSH_HOME).toBe(homeB)
        expect(process.env[syntheticKey]).toBeUndefined()
      } finally {
        await hostB.stop()
      }
      expect(process.env.DSH_HOME).toBeUndefined()
    } finally {
      delete process.env[syntheticKey]
      if (savedDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = savedDshHome
      if (savedAgentsHome === undefined) delete process.env.DSH_AGENTS_HOME
      else process.env.DSH_AGENTS_HOME = savedAgentsHome
      if (savedTelemetry === undefined) delete process.env.DSH_TELEMETRY_DISABLED
      else process.env.DSH_TELEMETRY_DISABLED = savedTelemetry
      await removeTempDirBestEffort(homeA)
      await removeTempDirBestEffort(homeB)
    }
  }, 90_000)

  it('rejects empty --home= in Host CLI / resolveIsolatedEnvironment and bare --port / --home in ipc-worker (R2-#15)', () => {
    expect(() => resolveIsolatedEnvironment({ mode: 'prod', customHome: '' })).toThrow(/non-empty path/i)
    expect(() => resolveIsolatedEnvironment({ mode: 'dev', customHome: '   ' })).toThrow(/non-empty path/i)

    const tsxLoaderUrl = pathToFileURL(requireFromHost.resolve('tsx')).href
    const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
    const ipcWorkerPath = fileURLToPath(new URL('../src/ipc-worker.ts', import.meta.url))

    const cliEmptyHome = spawnSync(
      process.execPath,
      ['--import', tsxLoaderUrl, cliPath, '--mode', 'prod', '--home='],
      { encoding: 'utf8', timeout: 15_000, windowsHide: true },
    )
    expect(cliEmptyHome.status).not.toBe(0)
    expect(`${cliEmptyHome.stdout}\n${cliEmptyHome.stderr}`).toMatch(/Missing value for --home/i)

    const workerBarePort = spawnSync(
      process.execPath,
      ['--import', tsxLoaderUrl, ipcWorkerPath, '--mode', 'clean', '--port'],
      { encoding: 'utf8', timeout: 15_000, windowsHide: true },
    )
    expect(workerBarePort.status).not.toBe(0)
    expect(`${workerBarePort.stdout}\n${workerBarePort.stderr}`).toMatch(/Missing value for --port/i)

    const workerBareHome = spawnSync(
      process.execPath,
      ['--import', tsxLoaderUrl, ipcWorkerPath, '--mode', 'custom', '--home'],
      { encoding: 'utf8', timeout: 15_000, windowsHide: true },
    )
    expect(workerBareHome.status).not.toBe(0)
    expect(`${workerBareHome.stdout}\n${workerBareHome.stderr}`).toMatch(/Missing value for --home/i)
  }, 30_000)

  it('[H04] blocks symlink/junction escapes on derived agentsHomeDir and profileDir before creation or migration', () => {
    const fakeUserHome = mkdtempSync(join(tmpdir(), 'apsis-h04-user-'))
    const outsideRoot = mkdtempSync(join(tmpdir(), 'apsis-h04-outside-'))
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    try {
      const upstreamDsh = join(fakeUserHome, '.dsh')
      mkdirSync(upstreamDsh, { recursive: true })

      // 1. Shared `~/.agents` symlinked/junctioned into `~/.dsh` -> rejected by resolveIsolatedEnvironment
      const sharedAgents = join(fakeUserHome, '.agents')
      symlinkSync(upstreamDsh, sharedAgents, linkType)
      expect(() =>
        resolveIsolatedEnvironment({
          mode: 'dev',
          userHomeDir: fakeUserHome,
          shareExternalAgents: true,
        }),
      ).toThrow(/strictly off-limits/i)

      // 2. Isolated `<homeDir>/.agents` escaping into `~/.dsh` or outside host root -> rejected
      const customHome = join(fakeUserHome, 'custom-home')
      mkdirSync(customHome, { recursive: true })
      const isolatedAgents = join(customHome, '.agents')
      symlinkSync(outsideRoot, isolatedAgents, linkType)
      expect(() =>
        resolveIsolatedEnvironment({
          mode: 'custom',
          customHome,
          userHomeDir: fakeUserHome,
          shareExternalAgents: false,
        }),
      ).toThrow(/escapes isolated host root/i)

      // 3. Profile directory symlinked into `~/.dsh` or outside host root -> rejected by assertIsolatedHostTargetPath
      const profilesDir = join(customHome, 'profiles')
      mkdirSync(profilesDir, { recursive: true })
      const dshProfileLink = join(profilesDir, 'apsis')
      symlinkSync(upstreamDsh, dshProfileLink, linkType)
      expect(() =>
        assertIsolatedHostTargetPath({
          targetPath: dshProfileLink,
          label: 'profile directory',
          userHomeDir: fakeUserHome,
          mustStayWithinDir: customHome,
        }),
      ).toThrow(/strictly off-limits/i)

      // 4. Virtual resolver: fails closed on canonical resolution failure and allows clean isolated/shared targets
      const virtualUserHome = '/virtual/home/user'
      const virtualHostRoot = '/virtual/home/user/.apsis-dev'
      expect(
        assertIsolatedHostTargetPath({
          targetPath: '/virtual/home/user/.agents',
          label: 'DSH_AGENTS_HOME',
          userHomeDir: virtualUserHome,
          platform: 'linux',
          resolveCanonical: (p) => p,
        }),
      ).toBe('/virtual/home/user/.agents')

      expect(() =>
        assertIsolatedHostTargetPath({
          targetPath: '/virtual/home/user/.apsis-dev/profiles/apsis',
          label: 'profile directory',
          userHomeDir: virtualUserHome,
          platform: 'linux',
          mustStayWithinDir: virtualHostRoot,
          resolveCanonical: (p) => (p.endsWith('/apsis') ? '/virtual/outside/escaped' : p),
        }),
      ).toThrow(/escapes isolated host root/i)

      expect(() =>
        assertIsolatedHostTargetPath({
          targetPath: '/virtual/home/user/.apsis-dev/profiles/apsis',
          label: 'profile directory',
          userHomeDir: virtualUserHome,
          platform: 'linux',
          mustStayWithinDir: virtualHostRoot,
          resolveCanonical: () => {
            throw new Error('ELOOP symlink cycle')
          },
        }),
      ).toThrow(/ELOOP/)

      // 5. Logical containment check rejects logically outside paths even if canonical target is inside root
      expect(() =>
        assertIsolatedHostTargetPath({
          targetPath: '/virtual/outside-alias/package.json',
          label: 'profile package.json',
          userHomeDir: virtualUserHome,
          platform: 'linux',
          mustStayWithinDir: virtualHostRoot,
          resolveCanonical: (p) =>
            p.endsWith('/package.json') ? `${virtualHostRoot}/profiles/apsis/package.json` : p,
        }),
      ).toThrow(/logical path escapes isolated host root/i)

      // 6. Pre-initProfile full target guard checks EVERY profile & home child target (including unmaterialized/dangling links)
      const virtualProfileDir = `${virtualHostRoot}/profiles/apsis`
      expect(APSIS_PROFILE_ISOLATED_SUBPATHS).toEqual(
        expect.arrayContaining(['package.json', 'pnpm-workspace.yaml', 'cordis.patch.yml', '.npmrc']),
      )
      expect(APSIS_HOME_ISOLATED_SUBPATHS).toEqual(
        expect.arrayContaining(['cordis.patch.yml', '.env']),
      )

      for (const subpath of APSIS_PROFILE_ISOLATED_SUBPATHS) {
        // Redirecting any profile child into ~/.dsh MUST fail before initProfile()
        expect(() =>
          assertIsolatedProfileTargets(virtualProfileDir, virtualHostRoot, {
            userHomeDir: virtualUserHome,
            platform: 'linux',
            resolveCanonical: (p) =>
              p === `${virtualProfileDir}/${subpath}` ? `${virtualUserHome}/.dsh/${subpath}` : p,
          }),
        ).toThrow(/strictly off-limits/i)

        // Redirecting any profile child outside isolated host root MUST fail before initProfile()
        expect(() =>
          assertIsolatedProfileTargets(virtualProfileDir, virtualHostRoot, {
            userHomeDir: virtualUserHome,
            platform: 'linux',
            resolveCanonical: (p) =>
              p === `${virtualProfileDir}/${subpath}` ? `/virtual/outside/${subpath}` : p,
          }),
        ).toThrow(/escapes isolated host root/i)
      }

      for (const subpath of APSIS_HOME_ISOLATED_SUBPATHS) {
        expect(() =>
          assertIsolatedProfileTargets(virtualProfileDir, virtualHostRoot, {
            userHomeDir: virtualUserHome,
            platform: 'linux',
            resolveCanonical: (p) =>
              p === `${virtualHostRoot}/${subpath}` ? `${virtualUserHome}/.dsh/${subpath}` : p,
          }),
        ).toThrow(/strictly off-limits/i)
      }

      // Clean profile & home subpaths pass without error
      expect(() =>
        assertIsolatedProfileTargets(virtualProfileDir, virtualHostRoot, {
          userHomeDir: virtualUserHome,
          platform: 'linux',
          resolveCanonical: (p) => p,
        }),
      ).not.toThrow()
    } finally {
      rmSync(fakeUserHome, { recursive: true, force: true })
      rmSync(outsideRoot, { recursive: true, force: true })
    }
  })

  it('[H04] bootApsisHost rejects escaping profile child junction BEFORE initProfile creates any profile files', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'apsis-h04-boot-'))
    const outsideTarget = mkdtempSync(join(tmpdir(), 'apsis-h04-outside-target-'))
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    try {
      const profileDir = join(sandbox, 'profiles', 'apsis')
      mkdirSync(profileDir, { recursive: true })
      // Plant an escaping junction at `node_modules` inside `profiles/apsis` before boot
      symlinkSync(outsideTarget, join(profileDir, 'node_modules'), linkType)

      await expect(
        bootApsisHost({
          mode: 'custom',
          customHome: sandbox,
          shareExternalAgents: false,
          port: 0,
          openBrowser: false,
        }),
      ).rejects.toThrow(/escapes isolated host root/i)

      // Prove rejection occurred BEFORE upstream initProfile() could write package.json / pnpm-workspace.yaml / cordis.patch.yml
      expect(existsSync(join(profileDir, 'package.json'))).toBe(false)
      expect(existsSync(join(profileDir, 'pnpm-workspace.yaml'))).toBe(false)
      expect(existsSync(join(profileDir, 'cordis.patch.yml'))).toBe(false)
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
      rmSync(outsideTarget, { recursive: true, force: true })
    }
  })

  it('[H03] verifies and safely migrates existing profile pnpm-workspace.yaml autoInstallPeers: false while rejecting conflicts', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'apsis-h03-policy-'))
    try {
      const profileDir = join(sandbox, 'profiles', 'apsis')
      mkdirSync(profileDir, { recursive: true })
      const wsPath = join(profileDir, 'pnpm-workspace.yaml')

      // 1. Missing `autoInstallPeers` migrates in-place while preserving comments and other keys
      writeFileSync(
        wsPath,
        '# User profile workspace comment\npackages:\n  - .\nnodeLinker: hoisted\n',
        'utf8',
      )
      const migrated = ensureProfileAutoInstallPeersDisabled(profileDir, {
        mustStayWithinDir: sandbox,
      })
      expect(migrated.status).toBe('migrated')
      const afterMigrate = readFileSync(wsPath, 'utf8')
      expect(afterMigrate).toContain('# User profile workspace comment')
      expect(afterMigrate).toContain('nodeLinker: hoisted')
      expect(afterMigrate).toContain('autoInstallPeers: false')

      // 2. Subsequent check is a clean no-op (`status: 'ok'`)
      const verified = ensureProfileAutoInstallPeersDisabled(profileDir, {
        mustStayWithinDir: sandbox,
      })
      expect(verified.status).toBe('ok')

      // 3. Explicit `autoInstallPeers: true` throws ApsisProfileWorkspacePolicyError
      writeFileSync(
        wsPath,
        'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: true\n',
        'utf8',
      )
      expect(() =>
        ensureProfileAutoInstallPeersDisabled(profileDir, { mustStayWithinDir: sandbox }),
      ).toThrow(ApsisProfileWorkspacePolicyError)

      // 4. Malformed YAML throws ApsisProfileWorkspacePolicyError without overwriting user file
      writeFileSync(wsPath, 'packages:\n  - [\nbroken', 'utf8')
      expect(() =>
        ensureProfileAutoInstallPeersDisabled(profileDir, { mustStayWithinDir: sandbox }),
      ).toThrow(ApsisProfileWorkspacePolicyError)
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  })

  it('[H02] enforces process-level single-instance mutex preventing overlapping multi-home bootApsisHost env corruption', async () => {
    const homeA = mkdtempSync(join(tmpdir(), 'apsis-h02-home-a-'))
    const homeB = mkdtempSync(join(tmpdir(), 'apsis-h02-home-b-'))
    try {
      const hostA = await bootApsisHost({
        mode: 'custom',
        customHome: homeA,
        shareExternalAgents: false,
        port: 0,
        openBrowser: false,
      })
      try {
        expect(process.env.DSH_HOME).toBe(homeA)

        // Overlapping boot targeting a DIFFERENT home MUST reject with ApsisHostProcessBusyError without touching process.env
        await expect(
          bootApsisHost({
            mode: 'custom',
            customHome: homeB,
            shareExternalAgents: false,
            port: 0,
            openBrowser: false,
          }),
        ).rejects.toBeInstanceOf(ApsisHostProcessBusyError)

        // Host A's environment and Home B's directory remain completely untouched
        expect(process.env.DSH_HOME).toBe(homeA)
        expect(existsSync(join(homeB, HOST_HOME_LOCK_FILENAME))).toBe(false)
      } finally {
        await hostA.stop()
      }

      // After Host A stops cleanly, Host B can boot without interference
      const hostB = await bootApsisHost({
        mode: 'custom',
        customHome: homeB,
        shareExternalAgents: false,
        port: 0,
        openBrowser: false,
      })
      try {
        expect(process.env.DSH_HOME).toBe(homeB)
      } finally {
        await hostB.stop()
      }
    } finally {
      await removeTempDirBestEffort(homeA)
      await removeTempDirBestEffort(homeB)
    }
  }, 90_000)

  it('[D1-03/D1-04/D1-07] drains startup-window shutdown signals cleanly without unhandled rejections and runs compiled lib/ipc-worker.js on plain Node', async () => {
    // 1. Startup-window signal race: shutdown requested BEFORE bootPromise settles waits and calls stop()
    let resolveBoot!: (host: BootedApsisHost) => void
    const bootDeferred = new Promise<BootedApsisHost>((r) => {
      resolveBoot = r
    })
    let stopCalled = 0
    let exitCodes: number[] = []
    const ctrl = createManagedHostShutdownController({
      onAfterStop: (code) => {
        exitCodes.push(code)
      },
    })
    ctrl.setBootPromise(bootDeferred)

    const shutdownPending = ctrl.requestShutdown('SIGTERM')
    expect(ctrl.isShutdownRequested()).toBe(true)
    expect(stopCalled).toBe(0)

    resolveBoot({
      stop: async () => {
        stopCalled += 1
      },
    } as unknown as BootedApsisHost)

    const code = await shutdownPending
    expect(code).toBe(0)
    expect(stopCalled).toBe(1)
    expect(exitCodes).toEqual([0])

    // 2. Failing stop() is caught cleanly and reports exitCode = 1 (zero unhandled rejection)
    const stopErrors: unknown[] = []
    const failExitCodes: number[] = []
    const failCtrl = createManagedHostShutdownController({
      onStopError: (err) => stopErrors.push(err),
      onAfterStop: (c) => {
        failExitCodes.push(c)
      },
    })
    failCtrl.setHostInstance({
      stop: async () => {
        throw new Error('simulated dispose failure')
      },
    } as unknown as BootedApsisHost)
    expect(await failCtrl.requestShutdown('SIGINT')).toBe(1)
    expect(stopErrors).toHaveLength(1)
    expect(failExitCodes).toEqual([1])

    // 3. Real compiled `lib/ipc-worker.js` runs directly via plain Node (no `--import tsx`!) and shuts down cleanly on IPC shutdown
    const compiledWorkerPath = fileURLToPath(new URL('../lib/ipc-worker.js', import.meta.url))
    expect(existsSync(compiledWorkerPath)).toBe(true)
    const child = spawn(process.execPath, [compiledWorkerPath, '--mode', 'clean', '--port', '0'], {
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    })

    const ready = await new Promise<{ pid: number; homeDir: string }>((resolveReady, rejectReady) => {
      let stderr = ''
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => {
        stderr += chunk
      })
      child.on('message', (msg: unknown) => {
        if (typeof msg === 'object' && msg !== null && (msg as { type?: string }).type === 'ready') {
          resolveReady(msg as { pid: number; homeDir: string })
        } else if (typeof msg === 'object' && msg !== null && (msg as { type?: string }).type === 'fatal') {
          rejectReady(new Error(String((msg as { message?: string }).message)))
        }
      })
      child.once('exit', (exitCode, signal) => {
        rejectReady(new Error(`Compiled worker exited early (${String(exitCode)}, ${String(signal)}): ${stderr}`))
      })
    })

    expect(ready.pid).toBe(child.pid)
    expect(existsSync(ready.homeDir)).toBe(true)

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
      child.once('exit', (exitCode, signal) => resolveExit({ code: exitCode, signal }))
    })
    child.send({ type: 'shutdown' })
    const exitInfo = await exitPromise
    expect(exitInfo.code).toBe(0)
    await new Promise((r) => setTimeout(r, 200))
    expect(existsSync(ready.homeDir)).toBe(false)
  }, 60_000)
})
