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
    expect(apsisPluginIds).toEqual(upstreamStandardIds)
    expect(apsisTaskPluginIds).toContain('tool-apsis-browser')
    expect(apsisTaskPluginIds.filter(id => id !== 'tool-apsis-browser')).toEqual(upstreamStandardIds)

    const apsisCreatorPluginIds = extractPresetPluginIds(apsisCreatorYaml).slice(1)
    const upstreamCordisIds = extractPresetPluginIds(upstreamCordisYaml).slice(1)
    expect(apsisCreatorPluginIds).toEqual(upstreamCordisIds)

    // Verify `apsis-chat` strictly omits heavy engineering/shell/fs/subagent/plan/browser plugins
    const chatPluginIds = extractPresetPluginIds(apsisChatYaml).slice(1)
    expect(chatPluginIds).not.toContain('tool-bash')
    expect(chatPluginIds).not.toContain('tool-pwsh')
    expect(chatPluginIds).not.toContain('tool-fs')
    expect(chatPluginIds).not.toContain('plan-mode')
    expect(chatPluginIds).not.toContain('tool-subagent')
    expect(chatPluginIds).not.toContain('tool-apsis-browser')
    expect(chatPluginIds).not.toContain('present')
    expect(chatPluginIds).toContain('tool-web')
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
          'harness-dev-context',
          'ui-message-feedback',
          'message-feedback',
          'command-feedback',
          'session-log-deepseek',
          'ui-settings-session-log',
          'plugin-package-inventory-deepseek',
          'session-telemetry-otel',
          'desktop-product-telemetry',
          'product-analytics',
        ]) {
          const entry = loaderEntries.find(e => e.options?.id === disabledRowId)
          expect(entry, `expected loader row ${disabledRowId} to exist`).toBeDefined()
          expect(
            entry?.disabled === true || entry?.options?.disabled === true,
            `loader row ${disabledRowId} must be disabled`,
          ).toBe(true)
        }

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

        const sessionsSvc = getService('sessions') as {
          create(id: string, meta?: { cwd?: string }): {
            id: string
            append(
              type: string,
              data: unknown,
              options?: { surfaceOp?: 'append' },
            ): unknown
          }
        }
        const probeSessionId = 'w08-privacy-probe-session'
        const probeSession = sessionsSvc.create(probeSessionId, { cwd: host.profileDir })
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
        const assembleForPreset = async (agentPreset: string) => {
          const created = await sessionCtrl.create({ cwd: host.profileDir, agentPreset })
          const resolved = await sessionCtrl.resolveAgent(created.sessionId)
          expect(resolved.agent, `expected composed agent for ${agentPreset}`).toBeDefined()
          return systemPromptSvc.assemble({
            agent: resolved.agent,
            scope: resolved.agent,
            modelSelection: { provider: 'deepseek', model: 'deepseek-v4.1-flash-max' },
          })
        }

        const chatAsm = await assembleForPreset('apsis-chat')
        const chatJoined = chatAsm.sections.map(s => s.text).join('\n')
        expect(chatJoined).toContain('<apsis-session-mode mode="chat">')
        expect(chatJoined).not.toContain('pnpm run dev:web')
        expect(chatJoined).not.toContain('DeepSeek Harness checkout')
        expect(chatAsm.sections.some(s => s.name === 'ui:deliverable-file-references')).toBe(false)
        expect(chatAsm.contexts.some(c => c.name === 'sandbox:policy')).toBe(false)
        expect(chatAsm.contexts.some(c => c.name === 'approval:policy')).toBe(false)
        expect(chatAsm.tools.some(t => t.name === 'present')).toBe(false)

        const taskAsm = await assembleForPreset('apsis-task')
        const taskJoined = taskAsm.sections.map(s => s.text).join('\n')
        expect(taskJoined).toContain('<apsis-session-mode mode="task">')
        expect(taskJoined).not.toContain('pnpm run dev:web')
        expect(taskAsm.sections.some(s => s.name === 'ui:deliverable-file-references')).toBe(true)
        expect(taskAsm.tools.some(t => t.name === 'present')).toBe(true)
        expect(taskAsm.tools.some(t => t.name === 'read')).toBe(true)

        const creatorAsm = await assembleForPreset('apsis-creator')
        const creatorJoined = creatorAsm.sections.map(s => s.text).join('\n')
        expect(creatorJoined).toContain('<apsis-session-mode mode="creator">')
        expect(creatorJoined).not.toContain('pnpm run dev:web')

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
