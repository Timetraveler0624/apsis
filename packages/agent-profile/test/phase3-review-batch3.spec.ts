import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import ApsisMemory, { assertSafeAgentSlug as assertMemorySlug, resolveSafeTargetPersonaFile } from '@apsis-ai/memory'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope'
import {
  checkSessionLog,
  SESSION_FORMAT_VERSION,
  SessionId,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import SessionStore, { appendPluginRecord, pluginRecordOf, Session } from '@deepseek-ai/dsh-session-store'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import ToolsService, { defineTool } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import * as NativeToolRegistryPlugin from '@deepseek-ai/dsh-tool-registry-native'
import { afterEach, describe, expect, it } from 'vitest'
import ApsisChatSkills, { APSIS_CHAT_ALLOWED_TOOL_NAMES } from '../src/chat-skills.js'
import { mountSystemPromptDeps } from './_dsh-test-setup.js'
import ApsisAgentProfile, {
  AgentProfileError,
  AgentProfileStore,
  DEFAULT_TASK_HANDOFF_SUMMARY_TIMEOUT_MS,
  MAX_PERSONA_BYTES,
  summarizeSessionForTaskHandoff,
  validateDefaultWorkspacePath,
  validateExternalPersonaFilePath,
} from '../src/index.js'

const tempDirs: string[] = []
const sharedTestSessionData = new MemorySessionDataService(new Context())

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeMockSession(
  id: string,
  cwd: string,
  opts: { started?: boolean; parent?: string; presetId?: string } = {},
): Session {
  const sid = SessionId(id)
  const s = Session.fromData(
    new ArraySessionData(
      checkSessionLog(
        sid,
        {
          version: SESSION_FORMAT_VERSION,
          id: sid,
          cwd,
          createdAt: Date.now(),
          isSeeded: false,
          agentPreset: opts.presetId ?? 'apsis-chat',
          ...(opts.parent ? { parentSession: SessionId(opts.parent) } : {}),
        },
        undefined,
        undefined,
        'snapshot',
      ),
      sharedTestSessionData,
    ),
    { mode: 'create' },
  )
  if (opts.started) {
    s.append('turn/start', { turn: 1 })
  }
  return s
}

describe('Phase 3 Review · Batch 3 (@apsis-ai/agent-profile + memory linkage)', () => {
  it('P3-P0-03: quarantines corrupt profiles.json without overwriting, enforces read-only on future schemaVersion, and preserves unknown fields', () => {
    for (const [label, mutate] of [
      ['trailing-comma', (txt: string) => txt.replace(/\n\s*\]\s*\n\}\s*$/, ',\n  ]\n}\n')],
      ['truncated', (txt: string) => txt.slice(0, Math.floor(txt.length / 2))],
      [
        'profiles-not-array',
        () => JSON.stringify({ schemaVersion: 1, activeAgentId: 'celia', profiles: {} }),
      ],
    ] as const) {
      const root = makeTempDir(`apsis-b3-p03-${label}-`)
      const dshHome = join(root, 'dsh')
      const s1 = new AgentProfileStore({ dshHomeDir: dshHome, userHomeDir: join(root, 'home') })
      s1.createProfile({ agentId: 'celia', displayName: 'Celia' })
      s1.createProfile({ agentId: 'lyra', displayName: 'Lyra' })
      s1.setActiveAgentId('celia')

      const origText = readFileSync(s1.profilesFilePath, 'utf8')
      writeFileSync(s1.profilesFilePath, mutate(origText), 'utf8')

      const s2 = new AgentProfileStore({ dshHomeDir: dshHome, userHomeDir: join(root, 'home') })
      expect(s2.isReadOnlyDegraded()).toBe(true)
      expect(s2.getLastStoreError()).toBeTruthy()
      // Corrupt original moved to `profiles.json.corrupt-*` and NOT overwritten with `[default]`
      expect(existsSync(s1.profilesFilePath)).toBe(false)
      const corruptBackups = readdirSync(join(dshHome, 'agents')).filter(n =>
        n.startsWith('profiles.json.corrupt-'),
      )
      expect(corruptBackups).toHaveLength(1)
      expect(() => s2.createProfile({ agentId: 'extra', displayName: 'Extra' })).toThrow(
        /read-only degraded mode/i,
      )
      expect(existsSync(s1.profilesFilePath)).toBe(false)
    }

    // Future schemaVersion > 1: read-only, untouched on disk, unknown fields preserved
    const rootV2 = makeTempDir('apsis-b3-p03-v2-')
    const dshV2 = join(rootV2, 'dsh')
    const sv1 = new AgentProfileStore({ dshHomeDir: dshV2, userHomeDir: join(rootV2, 'home') })
    sv1.createProfile({ agentId: 'lyra', displayName: 'Lyra' })
    const rawObj = JSON.parse(readFileSync(sv1.profilesFilePath, 'utf8')) as {
      schemaVersion: number
      topFuture?: string
      profiles: Record<string, unknown>[]
    }
    rawObj.schemaVersion = 2
    rawObj.topFuture = 'keep-me'
    rawObj.profiles = rawObj.profiles.map(p => ({ ...p, futureField: 'v2-meta' }))
    writeFileSync(sv1.profilesFilePath, JSON.stringify(rawObj, null, 2), 'utf8')

    const sv2 = new AgentProfileStore({ dshHomeDir: dshV2, userHomeDir: join(rootV2, 'home') })
    expect(sv2.isReadOnlyDegraded()).toBe(true)
    expect(sv2.listProfiles().map(p => p.agentId)).toEqual(['default', 'lyra'])
    expect(() => sv2.updateProfile('lyra', { bio: 'should fail' })).toThrow(
      /read-only degraded mode/i,
    )
    const afterV2 = JSON.parse(readFileSync(sv1.profilesFilePath, 'utf8')) as typeof rawObj
    expect(afterV2.schemaVersion).toBe(2)
    expect(afterV2.topFuture).toBe('keep-me')
    expect(afterV2.profiles.every(p => p.futureField === 'v2-meta')).toBe(true)

    // Schema v1 preserves unknown top-level & profile fields across writes
    rawObj.schemaVersion = 1
    writeFileSync(sv1.profilesFilePath, JSON.stringify(rawObj, null, 2), 'utf8')
    const sv1Reloaded = new AgentProfileStore({
      dshHomeDir: dshV2,
      userHomeDir: join(rootV2, 'home'),
    })
    expect(sv1Reloaded.isReadOnlyDegraded()).toBe(false)
    sv1Reloaded.updateProfile('lyra', { bio: 'updated bio' })
    const afterWrite = JSON.parse(readFileSync(sv1.profilesFilePath, 'utf8')) as typeof rawObj
    expect(afterWrite.topFuture).toBe('keep-me')
    expect(afterWrite.profiles.find(p => p.agentId === 'lyra')?.futureField).toBe('v2-meta')
  })

  it('A-P1-01 / A-P1-02 / A-P2-02: blocks device/trailing-dot/loopback-UNC/default-UNC paths, caps persona at 64 KiB, and never blocks event loop on UNC when enabled', () => {
    const root = makeTempDir('apsis-b3-path-')
    const dshHome = join(root, 'dsh')
    const home = join(root, 'home')
    const upstreamDsh = join(home, '.dsh')
    const memCore = join(dshHome, 'memory', 'agents', 'lyra', 'CORE.md')
    mkdirSync(upstreamDsh, { recursive: true })
    mkdirSync(join(dshHome, 'memory', 'agents', 'lyra'), { recursive: true })
    writeFileSync(join(upstreamDsh, 'secret.md'), 'SECRET', 'utf8')
    writeFileSync(memCore, 'LYRA-CORE', 'utf8')

    // Device prefixes, trailing dot/space, loopback/admin UNC, default UNC all blocked
    for (const badPath of [
      `\\\\?\\${join(upstreamDsh, 'secret.md')}`,
      `\\\\.\\${join(upstreamDsh, 'secret.md')}`,
      `\\\\?\\${memCore}`,
      `${upstreamDsh}.\\secret.md`,
      `${upstreamDsh} \\secret.md`,
      `\\\\localhost\\C$\\secret.md`,
      `\\\\10.255.255.1\\apsis-share\\persona.md`,
    ]) {
      expect(() => validateExternalPersonaFilePath(badPath, dshHome, home)).toThrow(
        AgentProfileError,
      )
    }

    // defaultWorkspace rejects device prefix & trailing dot
    expect(() => validateDefaultWorkspacePath(`\\\\?\\${join(upstreamDsh, 'ws')}`, home)).toThrow(
      AgentProfileError,
    )
    expect(() => validateDefaultWorkspacePath(`${upstreamDsh}.\\ws`, home)).toThrow(
      AgentProfileError,
    )

    // Loopback/admin UNC stays blocked even when allowUncPaths=true
    expect(() =>
      validateExternalPersonaFilePath('\\\\localhost\\C$\\persona.md', dshHome, home, {
        allowUncPaths: true,
      }),
    ).toThrow(/loopback or an administrative share/i)

    // Memory's resolveSafeTargetPersonaFile also blocks device paths, UNC, and cross-agent CORE.md
    const celiaPaths = {
      agentId: 'celia',
      agentDir: join(dshHome, 'memory', 'agents', 'celia'),
    } as Parameters<typeof resolveSafeTargetPersonaFile>[0]
    expect(() =>
      resolveSafeTargetPersonaFile(celiaPaths, 'SOUL.md', `\\\\?\\${memCore}`, {
        memoryRootDir: join(dshHome, 'memory'),
        userHomeDir: home,
      }),
    ).toThrow(/Refusing unsafe explicit persona target/i)
    expect(() =>
      resolveSafeTargetPersonaFile(celiaPaths, 'SOUL.md', memCore, {
        memoryRootDir: join(dshHome, 'memory'),
        userHomeDir: home,
      }),
    ).toThrow(/Refusing unsafe explicit persona target/i)

    // 64 KiB cap with multibyte UTF-8 safety (no U+FFFD replacement char)
    const bigFile = join(root, 'big-utf8.md')
    writeFileSync(bigFile, '洛'.repeat(40_000), 'utf8') // 120,000 bytes
    const store = new AgentProfileStore({ dshHomeDir: dshHome, userHomeDir: home })
    store.createProfile({
      agentId: 'big',
      displayName: 'Big',
      personaSource: { kind: 'external', filePath: bigFile },
    })
    const bigRead = store.readPersonaPrompt('big')
    expect(Buffer.byteLength(bigRead.content, 'utf8')).toBeLessThanOrEqual(MAX_PERSONA_BYTES)
    expect(bigRead.content).not.toContain('\uFFFD')
    expect(bigRead.status.warning).toContain('64 KiB')

    // Explicit UNC toggle (Windows SMB paths only): reading unreachable UNC never blocks event loop synchronously
    if (process.platform === 'win32') {
      const uncStore = new AgentProfileStore({
        dshHomeDir: join(root, 'dsh-unc'),
        userHomeDir: home,
        getAllowUncExternalPersona: () => true,
      })
      const t0 = Date.now()
      uncStore.createProfile({
        agentId: 'unc-test',
        displayName: 'UNC',
        personaSource: { kind: 'external', filePath: '\\\\127.0.0.2\\nonexistent\\persona.md' },
      })
      const uncRead = uncStore.readPersonaPrompt('unc-test')
      const elapsedMs = Date.now() - t0
      expect(elapsedMs).toBeLessThan(500)
      expect(uncRead.status.state).toBe('missing_empty')
    }
  })

  it('A-P1-03 / A-P2-01: rejects cold/phantom binds, persists binding on default turn/start, and preserves frozen persona across fork & agent recreation', async () => {
    const root = makeTempDir('apsis-b3-freeze-')
    const dshHome = join(root, 'dsh')
    const userHome = join(root, 'home')
    mkdirSync(userHome, { recursive: true })

    const live = new Map<string, Session>()
    const boot = async () => {
      const ctx = new Context()
      await mountSystemPromptDeps(ctx)
      ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, personaPrefix: '' })
      ctx.provide('sessions', {
        get: (id: string) => live.get(String(id)),
        list: () => [...live.values()],
      } as never)
      ctx.plugin(ApsisAgentProfile, { dshHomeDir: dshHome, userHomeDir: userHome })
      await new Promise(r => setTimeout(r, 30))
      return ctx
    }

    let ctx = await boot()
    ctx.apsisAgentProfile.writeManagedPersona('default', 'PERSONA=default-v1')
    ctx.apsisAgentProfile.createProfile({
      agentId: 'celia',
      displayName: 'Celia',
      initialPersonaContent: 'PERSONA=celia-v1',
    })

    // Cold / phantom session rejected with 404
    await expect(
      ctx.apsisAgentProfile.bindSessionToAgent('not-live-session', 'celia'),
    ).rejects.toMatchObject({ code: 'APSIS_AGENT_NOT_FOUND', statusCode: 404 })

    // Passive default session persists binding & frozen persona once started -> survives active switch & restart
    const passive = makeMockSession('sess-passive', root)
    live.set('sess-passive', passive)
    ctx.emit('agent/created', { agent: { id: passive.id, session: passive, ctx } as never })
    passive.append('turn/start', { turn: 1 })
    const before = renderPrompt(
      await ctx.systemPrompt.assemble({ agent: { id: passive.id, session: passive, ctx } } as never),
    )
    expect(before).toContain('PERSONA=default-v1')

    ctx.apsisAgentProfile.setActiveAgentId('celia')
    await ctx.fiber.dispose()

    ctx = await boot()
    ctx.emit('agent/created', { agent: { id: passive.id, session: passive, ctx } as never })
    const after = renderPrompt(
      await ctx.systemPrompt.assemble({ agent: { id: passive.id, session: passive, ctx } } as never),
    )
    expect(after).toContain('PERSONA=default-v1')
    expect(ctx.apsisAgentProfile.resolveAgentIdForSession(passive)).toBe('default')

    // Fork & agent recreation keep frozen v1 persona after editing to v2
    const parent = makeMockSession('sess-parent', root)
    live.set('sess-parent', parent)
    await ctx.apsisAgentProfile.bindSessionToAgent(parent, 'celia', { preservePreset: true })
    parent.append('turn/start', { turn: 1 })
    const pV1 = renderPrompt(
      await ctx.systemPrompt.assemble({ agent: { id: parent.id, session: parent, ctx } } as never),
    )
    expect(pV1).toContain('PERSONA=celia-v1')

    ctx.apsisAgentProfile.writeManagedPersona('celia', 'PERSONA=celia-v2')

    const fork = makeMockSession('sess-fork', root, { started: true, parent: 'sess-parent' })
    live.set('sess-fork', fork)
    const forkRendered = renderPrompt(
      await ctx.systemPrompt.assemble({ agent: { id: fork.id, session: fork, ctx } } as never),
    )
    expect(forkRendered).toContain('PERSONA=celia-v1')

    ctx.emit('agent/disposed', { agent: { id: parent.id, session: parent, ctx } as never })
    ctx.emit('agent/created', { agent: { id: parent.id, session: parent, ctx } as never })
    const recreatedRendered = renderPrompt(
      await ctx.systemPrompt.assemble({ agent: { id: parent.id, session: parent, ctx } } as never),
    )
    expect(recreatedRendered).toContain('PERSONA=celia-v1')

    await ctx.fiber.dispose()
  })

  it('A-P1-04 / A-P2-07 / A-P2-08: filters blockedSkills at ctx.skills source, freezes chatAllowedSkills per session, and restricts apsis-chat global/MCP tools', async () => {
    const root = makeTempDir('apsis-b3-skills-')
    const dshHome = join(root, 'dsh')
    const agentsHome = join(root, 'agents')
    mkdirSync(join(agentsHome, 'skills', 'story-helper'), { recursive: true })
    writeFileSync(
      join(agentsHome, 'skills', 'story-helper', 'SKILL.md'),
      '---\nname: story-helper\ndescription: Storytelling helper\n---\nBody\n',
      'utf8',
    )

    const ctx = new Context()
    await mountSystemPromptDeps(ctx)
    await ctx.plugin(SessionStore)
    ctx.plugin(SystemPrompt, { includeHarnessIdentity: false })
    ctx.plugin(ToolsService)

    const rawSkills = [
      {
        name: 'heavy-refactor',
        description: 'Heavy',
        invocation: { modelInvocable: true, userInvocable: true },
      },
      {
        name: 'office',
        description: 'Office',
        invocation: { modelInvocable: true, userInvocable: true },
      },
    ]
    const skillsProvider = {
      snapshot: async () => ({ skills: rawSkills, complete: true }),
      list: async () => rawSkills,
      get: async (n: string) => rawSkills.find(s => s.name === n),
    }
    ctx.provide('skills', skillsProvider as never)

    ctx.plugin(ApsisAgentProfile, { dshHomeDir: dshHome, userHomeDir: join(root, 'home') })
    await new Promise(r => setTimeout(r, 30))

    // Register global allowed + disallowed tools (working_directory, mcp tool, memory_search)
    const dummyTool = (name: string) =>
      defineTool({
        name,
        description: name,
        parameters: {},
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
        execute: async () => 'ok',
      })
    ctx.tools.register(dummyTool('memory_search'))
    ctx.tools.register(dummyTool('working_directory'))
    ctx.tools.register(dummyTool('mcp_github_list_issues'))
    ctx.tools.setRoot(new NativeToolRegistry())

    // Mount apsis-chat scope with preset-scoped tool-registry-native allowlist + ApsisChatSkills + web_search
    const presetKey = {}
    const presetScope = createScope(ctx, presetKey)
    presetScope.ctx.plugin(NativeToolRegistryPlugin, {
      allow: [...APSIS_CHAT_ALLOWED_TOOL_NAMES],
    })
    presetScope.ctx.plugin({
      name: 'mock-preset-web',
      inject: ['tools'],
      apply(c) {
        c.tools.register(dummyTool('web_search'))
      },
    })
    presetScope.ctx.plugin(ApsisChatSkills, { dshHome, agentsHome })
    await new Promise(r => setTimeout(r, 30))

    // Also register a LATE-arriving MCP tool AFTER apsis-chat mounted
    ctx.tools.register(dummyTool('mcp_late_calendar_tool'))

    ctx.apsisAgentProfile.createProfile({
      agentId: 'chatty',
      displayName: 'Chatty',
      defaultMode: 'chat',
      skillFilter: {
        chatAllowedSkills: ['story-helper'],
        blockedSkills: ['heavy-refactor'],
      },
    })

    const session = await createLiveSession(ctx, {
      id: SessionId('sess-chatty'),
      meta: { cwd: root, agentPreset: 'apsis-chat' },
    })
    const agent = { id: session.id, session, ctx: undefined as unknown as Context } as unknown as Agent
    const agentScope = createScope(ctx, agent)
    bindScopeParent(agent, presetKey)
    ;(agent as { ctx: Context }).ctx = agentScope.ctx
    ctx.provide('agents', {
      get: (id: SessionId) => (String(id) === String(session.id) ? agent : undefined),
      list: () => [agent],
    } as never)

    await ctx.apsisAgentProfile.bindSessionToAgent(session, 'chatty', { preservePreset: true })

    // A-P1-04: ctx.skills filters blockedSkills at the source for this agent scope
    const snap = await (ctx.get('skills') as typeof skillsProvider).snapshot({ scope: agent } as never)
    expect(snap.skills.map(s => s.name)).toEqual(['office'])
    expect(await (ctx.get('skills') as typeof skillsProvider).get('heavy-refactor', { scope: agent } as never)).toBeUndefined()

    // A-P2-08: apsis-chat sees ONLY allowlisted global + preset tools (no working_directory, no MCP tools!)
    session.append('turn/start', { turn: 1 })
    const visibleNames1 = ctx.tools.getAll(agent).map(t => t.name).sort()
    expect(visibleNames1).toEqual(['memory_search', 'skill', 'web_search'])
    expect(visibleNames1).not.toContain('working_directory')
    expect(visibleNames1).not.toContain('mcp_github_list_issues')
    expect(visibleNames1).not.toContain('mcp_late_calendar_tool')

    // A-P2-07: mutating chatAllowedSkills AFTER session started does NOT drop `skill` mid-session!
    ctx.apsisAgentProfile.updateProfile('chatty', { skillFilter: { chatAllowedSkills: [] } })
    expect(ctx.tools.getAll(agent).map(t => t.name)).toContain('skill')

    await agentScope.dispose()
    await presetScope.dispose()
    await ctx.fiber.dispose()
  })

  it('A-P1-05 / A-P2-09: rejects unknown/deleted agentId in strict persona resolution and requires re-confirmation when external persona target changes', async () => {
    const root = makeTempDir('apsis-b3-growth-')
    const dshHome = join(root, 'dsh')
    const fileA = join(root, 'AGENTS_A.md')
    const fileB = join(root, 'AGENTS_B.md')
    writeFileSync(fileA, '# Persona A\n', 'utf8')
    writeFileSync(fileB, '# Persona B\n', 'utf8')

    const ctx = new Context()
    ctx.plugin(ApsisCoreInfra, { storageDir: join(dshHome, 'storages') })
    ctx.plugin(ApsisMemory, {
      memoryRootDir: join(dshHome, 'memory'),
      externalIndexRootDir: join(dshHome, 'cache', 'memory-index'),
      externalModelsCacheDir: join(dshHome, 'cache', 'models'),
      externalTraceLogFile: join(dshHome, 'logs', 'memory-trace.jsonl'),
      embedding: { mode: 'disabled' },
      autoDreamOnIdle: false,
    } as never)
    ctx.plugin(ApsisAgentProfile, { dshHomeDir: dshHome, userHomeDir: join(root, 'home') })
    await new Promise(r => setTimeout(r, 80))

    try {
      const ap = ctx.apsisAgentProfile
      const mem = ctx.apsisMemory

      // A-P1-05: strict resolution throws 404 for unknown agentId; deleted agent cannot write into default/SOUL.md
      ap.writeManagedPersona('default', 'DEFAULT-SOUL-ONLY')
      expect(() => ap.resolvePersonaTargetFilePath('unknown-agent')).toThrow(/not found/i)
      expect(() => ap.readPersonaPrompt('unknown-agent')).toThrow(/not found/i)
      expect(ap.readPersonaPromptExact('unknown-agent')).toBeUndefined()

      ap.createProfile({
        agentId: 'ghost',
        displayName: 'Ghost',
        initialPersonaContent: 'GHOST-SOUL',
      })
      const ghostProposalFile = join(
        dshHome,
        'memory',
        'agents',
        'ghost',
        'inbox',
        'growth_proposals.md',
      )
      mkdirSync(dirname(ghostProposalFile), { recursive: true })
      writeFileSync(
        ghostProposalFile,
        [
          '# Growth Proposals',
          '',
          '## [pending] `gp_ghost_1` · ghost update',
          '<!-- proposal direction:agent_to_user created_at:2026-12-13T00:00:00.000Z agent_approved:true user_approved:false target:SOUL.md -->',
          '',
          'ghost update',
          '',
          '### Proposed Content',
          '```markdown',
          'GHOST-ONLY-LINE',
          '```',
          '',
        ].join('\n'),
        'utf8',
      )
      ap.deleteProfile('ghost')

      await expect(
        mem.reviewGrowthProposal('gp_ghost_1', {
          agentId: 'ghost',
          actor: 'user',
          decision: 'accept',
          targetRelPath: 'SOUL.md',
        }),
      ).rejects.toMatchObject({ statusCode: 400 })
      expect(readFileSync(ap.store.managedSoulPathFor('default'), 'utf8')).not.toContain(
        'GHOST-ONLY-LINE',
      )

      // A-P2-09: growth proposal locks fileA at creation; relinking agent to fileB forces re-confirmation!
      ap.createProfile({
        agentId: 'lyra',
        displayName: 'Lyra',
        personaSource: { kind: 'external', filePath: fileA },
      })
      const lyraProposalFile = join(
        dshHome,
        'memory',
        'agents',
        'lyra',
        'inbox',
        'growth_proposals.md',
      )
      mkdirSync(dirname(lyraProposalFile), { recursive: true })
      writeFileSync(
        lyraProposalFile,
        [
          '# Growth Proposals',
          '',
          '## [pending] `gp_lyra_retarget` · retarget guard test',
          `<!-- proposal direction:agent_to_user created_at:2026-12-13T00:00:00.000Z agent_approved:true user_approved:false target:SOUL.md target_file:${encodeURIComponent(fileA)} -->`,
          '',
          'retarget guard test',
          '',
          '### Proposed Content',
          '```markdown',
          'NEW-GROWTH-DETAIL',
          '```',
          '',
        ].join('\n'),
        'utf8',
      )
      const draft = mem.listGrowthProposals('lyra').find(p => p.id === 'gp_lyra_retarget')!
      expect(draft.resolvedTargetFilePath).toBe(fileA)

      // Relink lyra from fileA to fileB before user finalizes acceptance!
      ap.linkExternalPersona('lyra', fileB)

      const retargetRes = await mem.reviewGrowthProposal(draft.id, {
        agentId: 'lyra',
        actor: 'user',
        decision: 'accept',
        targetRelPath: 'SOUL.md',
      })
      // Counterparty (agent) approval must be invalidated so fileB is NOT mutated without re-approval!
      expect(retargetRes.applied).toBe(false)
      expect(retargetRes.proposal.status).toBe('pending')
      expect(retargetRes.proposal.userApproved).toBe(true)
      expect(retargetRes.proposal.agentApproved).toBe(false)
      expect(readFileSync(fileB, 'utf8')).not.toContain('NEW-GROWTH-DETAIL')

      // Once agent re-approves for fileB, it applies cleanly to fileB
      const finalRes = await mem.reviewGrowthProposal(draft.id, {
        agentId: 'lyra',
        actor: 'agent',
        decision: 'accept',
        targetRelPath: 'SOUL.md',
      })
      expect(finalRes.applied).toBe(true)
      expect(readFileSync(fileB, 'utf8')).toContain('NEW-GROWTH-DETAIL')
      expect(readFileSync(fileA, 'utf8')).not.toContain('NEW-GROWTH-DETAIL')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('A-P2-05 / A-P2-06: handoff inherits incognito/readonly/disabled memory mode and uses foreground budget with >=15s timeout', async () => {
    const root = makeTempDir('apsis-b3-handoff-mem-')
    const dshHome = join(root, 'dsh')
    const liveSessions = new Map<string, Session>()
    const liveAgents = new Map<string, Agent>()

    const ctx = new Context()
    ctx.provide('sessions', {
      get: (id: string) => liveSessions.get(String(id)),
      list: () => [...liveSessions.values()],
    } as never)
    ctx.provide('agents', {
      get: (id: string) => liveAgents.get(String(id)),
      list: () => [...liveAgents.values()],
      async create(opts: { sessionId: string; meta?: { cwd?: string; agentPreset?: string } }) {
        const s = makeMockSession(String(opts.sessionId), opts.meta?.cwd ?? root, {
          presetId: opts.meta?.agentPreset ?? 'apsis-task',
        })
        const a = { id: s.id, session: s, ctx } as unknown as Agent
        liveSessions.set(String(s.id), s)
        liveAgents.set(String(s.id), a)
        return { agent: a, async dispose() {} }
      },
    } as never)

    ctx.plugin(ApsisCoreInfra, { storageDir: join(dshHome, 'storages') })
    const memConfig = {
      enabled: true,
      memoryRootDir: join(dshHome, 'memory'),
      externalIndexRootDir: join(dshHome, 'cache', 'memory-index'),
      externalModelsCacheDir: join(dshHome, 'cache', 'models'),
      externalTraceLogFile: join(dshHome, 'logs', 'memory-trace.jsonl'),
      embedding: { mode: 'disabled' as const },
      autoDreamOnIdle: false,
    }
    const memFork = ctx.plugin(ApsisMemory, memConfig as never)
    ctx.plugin(ApsisAgentProfile, { dshHomeDir: dshHome, userHomeDir: join(root, 'home') })
    await new Promise(r => setTimeout(r, 80))

    try {
      // 1. Incognito chat -> task handoff MUST remain incognito
      const incog = makeMockSession('chat-incog', root)
      liveSessions.set('chat-incog', incog)
      ctx.apsisMemory.setSessionMode(incog, 'incognito')
      incog.append('turn/start', { turn: 1 })
      const handoffIncog = await ctx.apsisAgentProfile.handoffToTaskSession({
        fromSessionId: 'chat-incog',
        summary: 'Private chat summary',
        useAuxiliaryLlm: false,
      })
      expect(ctx.apsisMemory.getSessionMode(handoffIncog.taskSessionId)).toBe('incognito')

      // 2. Readonly chat -> task handoff MUST remain readonly
      const ro = makeMockSession('chat-ro', root)
      liveSessions.set('chat-ro', ro)
      ctx.apsisMemory.setSessionMode(ro, 'readonly')
      ro.append('turn/start', { turn: 1 })
      const handoffRo = await ctx.apsisAgentProfile.handoffToTaskSession({
        fromSessionId: 'chat-ro',
        summary: 'Readonly chat summary',
        useAuxiliaryLlm: false,
      })
      expect(ctx.apsisMemory.getSessionMode(handoffRo.taskSessionId)).toBe('readonly')

      // 3. Chat conducted while memory is disabled -> task handoff MUST be readonly (never write even after re-enabling!)
      memFork.update({ ...memConfig, enabled: false } as never)
      await new Promise(r => setTimeout(r, 60))
      const dis = makeMockSession('chat-disabled', root)
      liveSessions.set('chat-disabled', dis)
      dis.append('turn/start', { turn: 1 })
      appendPluginRecord(dis, 'plugin:apsis-memory/disabled-window' as never, {
        startSeq: 1,
        endSeq: 2,
      } as never)
      const handoffDis = await ctx.apsisAgentProfile.handoffToTaskSession({
        fromSessionId: 'chat-disabled',
        summary: 'Disabled memory chat summary',
        useAuxiliaryLlm: false,
      })
      memFork.update({ ...memConfig, enabled: true } as never)
      await new Promise(r => setTimeout(r, 60))
      expect(ctx.apsisMemory.getSessionMode(handoffDis.taskSessionId)).toBe('readonly')

      // 4. A-P2-06: summarizeSessionForTaskHandoff uses `foreground` budgetClass & `>= 15_000ms` timeout
      expect(DEFAULT_TASK_HANDOFF_SUMMARY_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000)
      let capturedInput: Record<string, unknown> | undefined
      const fakeCtx = {
        get(k: string) {
          if (k !== 'apsisCoreInfra') return undefined
          return {
            resolveModelSlot: () => ({ provider: 'mock', model: 'mock-judge', source: 'explicit' }),
            async invokeAuxiliaryModel(inp: Record<string, unknown>) {
              capturedInput = inp
              return { text: '- Bullet summary', usage: { inputTokens: 10, outputTokens: 10 } }
            },
          }
        },
      } as unknown as Context
      const sum = await summarizeSessionForTaskHandoff({
        ctx: fakeCtx,
        agentId: 'default',
        messages: [
          createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Let us design Batch 3.' }],
          }),
        ],
      })
      expect(sum).toContain('Bullet summary')
      expect(capturedInput?.category).toBe('agent:handoff')
      expect(capturedInput?.budgetClass).toBe('foreground')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('A-P2-03 / A-P2-04 / P3s: reserved slugs, delete-recreate cleanup, volatile defaultAgentId, /agent use isolation, unlink cache cleanup, AGENTS.md overlap warning, and apsis-doc accuracy', async () => {
    const root = makeTempDir('apsis-b3-p3-')
    const dshHome = join(root, 'dsh')
    const home = join(root, 'home')

    // Windows reserved device names rejected in both agent-profile and memory
    for (const badSlug of ['con', 'prn', 'aux', 'nul', 'com1', 'lpt1']) {
      expect(() => assertMemorySlug(badSlug)).toThrow(/reserved device name/i)
    }

    // Volatile defaultAgentId live read
    const liveSessions = new Map<string, Session>()
    const registeredCommands = new Map<string, CommandDefinition>()
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()

    const ctx = new Context()
    ctx.provide('sessions', {
      get: (id: string) => liveSessions.get(String(id)),
      list: () => [...liveSessions.values()],
    } as never)
    ctx.provide('commands', {
      register(def: CommandDefinition) {
        registeredCommands.set(def.name, def)
        return () => registeredCommands.delete(def.name)
      },
    } as never)
    ctx.provide('connection', {
      requestRejection: (req: IncomingMessage) => (req.headers['x-t'] === 'ok' ? undefined : 401),
    } as never)
    ctx.provide('webServer', {
      register(spec: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
        routes.set(spec.path, spec.handler)
        return () => routes.delete(spec.path)
      },
    } as never)

    // Simulate real Cordis loader `Volatile<string>` cell for `defaultAgentId` (in-place updates without plugin reload)
    let volatileDefaultId = 'default'
    ctx.plugin(
      {
        name: 'apsis-agent-profile-volatile-harness',
        apply(childCtx) {
          ApsisAgentProfile.apply(childCtx, {
            dshHomeDir: dshHome,
            userHomeDir: home,
            defaultAgentId: { get: () => volatileDefaultId } as never,
          })
        },
      },
      {},
    )
    await new Promise(r => setTimeout(r, 30))

    try {
      const ap = ctx.apsisAgentProfile
      expect(ap.getDefaultAgentId()).toBe('default')

      // Create workspace with AGENTS.md matching external persona -> emits overlap warning!
      const ws = join(root, 'lyra-home')
      mkdirSync(ws, { recursive: true })
      const wsAgentsMd = join(ws, 'AGENTS.md')
      writeFileSync(wsAgentsMd, '# Lyra workspace AGENTS.md\n', 'utf8')
      ap.createProfile({
        agentId: 'lyra',
        displayName: 'Lyra',
        defaultWorkspace: ws,
        personaSource: { kind: 'external', filePath: wsAgentsMd },
      })
      const overlapRead = ap.readPersonaPrompt('lyra')
      expect(overlapRead.status.warning).toMatch(/overlaps workspace AGENTS\.md/i)

      // Volatile defaultAgentId updates live in-place without plugin reload!
      volatileDefaultId = 'lyra'
      expect(ap.getDefaultAgentId()).toBe('lyra')
      volatileDefaultId = 'default'

      // unlinkExternalPersona removes stale `.external-persona.cache.md` & `.meta.json`
      const cacheFile = join(dshHome, 'agents', 'lyra', '.external-persona.cache.md')
      const metaFile = join(dshHome, 'agents', 'lyra', '.external-persona.meta.json')
      expect(existsSync(cacheFile)).toBe(true)
      ap.unlinkExternalPersona('lyra', true)
      expect(existsSync(cacheFile)).toBe(false)
      expect(existsSync(metaFile)).toBe(false)

      // `/agent use` binds ONLY current blank session and does NOT mutate global activeAgentId!
      expect(ap.getActiveAgentId()).toBe('default')
      const blank = makeMockSession('sess-use-cmd', root)
      liveSessions.set('sess-use-cmd', blank)
      const agentCmd = registeredCommands.get('agent')!
      const useRes = await agentCmd.handler({
        agent: { id: blank.id, session: blank, ctx } as never,
        rawInput: 'use lyra',
        attachments: [],
      } as never)
      expect(useRes).toMatchObject({ kind: 'success' })
      expect(ap.resolveAgentIdForSession(blank)).toBe('lyra')
      expect(ap.getActiveAgentId()).toBe('default')

      // Delete & recreate same agentId overwrites old SOUL.md cleanly (`A-P2-03`)
      ap.createProfile({
        agentId: 'phoenix',
        displayName: 'Phoenix',
        initialPersonaContent: 'OLD-v1',
      })
      ap.deleteProfile('phoenix')
      ap.createProfile({
        agentId: 'phoenix',
        displayName: 'Phoenix 2',
        initialPersonaContent: 'FRESH-v2',
      })
      expect(ap.readPersonaPrompt('phoenix').content).toBe('FRESH-v2')

      // HTTP gateway: DELETE /snapshot -> 405, malformed payloads -> 400 (zero 500 leaks)
      const server = createServer((req, res) => {
        const h = routes.get(new URL(req.url ?? '/', 'http://127.0.0.1').pathname)
        if (!h) {
          res.writeHead(404).end()
          return
        }
        h(req, res)
      })
      await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
      const base = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`
      try {
        const delSnap = await fetch(`${base}/api/apsis/agents/snapshot`, {
          method: 'DELETE',
          headers: { 'x-t': 'ok' },
        })
        expect(delSnap.status).toBe(405)

        const badInput = await fetch(`${base}/api/apsis/agents/actions`, {
          method: 'POST',
          headers: { 'x-t': 'ok', 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'create_profile', input: null }),
        })
        expect(badInput.status).toBe(400)
      } finally {
        await new Promise<void>(r => server.close(() => r()))
      }

      // apsis-doc accuracy check (P3)
      const skillDir = fileURLToPath(new URL('../skills/apsis-doc', import.meta.url))
      const skillMd = readFileSync(join(skillDir, 'SKILL.md'), 'utf8')
      const customRef = readFileSync(
        join(skillDir, 'references', 'custom-presets-and-bundles.md'),
        'utf8',
      )
      expect(customRef).not.toContain('disable_bundle')
      expect(customRef).toContain('set_bundle')
      expect(customRef).not.toContain('rollback_custom_bundle')
      expect(skillMd).not.toContain('backup_custom_bundle')
      expect(skillMd).toContain('cordis_inspect')
      expect(skillMd).toContain('plugin_manager')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('P3R2-P1-04: keeps read-only protection across restarts after corrupt profiles.json quarantine and preserves SOUL.md until restored', () => {
    const root = makeTempDir('apsis-r2-p104-')
    const opts = { dshHomeDir: join(root, 'dsh'), userHomeDir: join(root, 'home') }
    const store = new AgentProfileStore(opts)
    store.createProfile({
      agentId: 'alpha',
      displayName: 'Alpha',
      initialPersonaContent: 'Original Alpha SOUL.',
    })
    const validRaw = readFileSync(store.profilesFilePath, 'utf8')
    writeFileSync(store.profilesFilePath, validRaw.slice(0, -4), 'utf8')

    // First boot quarantines corrupt file & enters read-only
    const quarantined = new AgentProfileStore(opts)
    expect(quarantined.isReadOnlyDegraded()).toBe(true)

    // Restarted store MUST stay read-only while quarantine backup exists and profiles.json is missing
    const restarted = new AgentProfileStore(opts)
    expect(restarted.isReadOnlyDegraded()).toBe(true)
    expect(existsSync(store.profilesFilePath)).toBe(false)
    expect(() =>
      restarted.createProfile({
        agentId: 'alpha',
        displayName: 'Alpha Overwrite',
        initialPersonaContent: 'WIPED',
      }),
    ).toThrow(/read-only/i)
    expect(readFileSync(store.managedSoulPathFor('alpha'), 'utf8')).toBe('Original Alpha SOUL.')

    // Restoring valid profiles.json automatically exits read-only degraded mode
    writeFileSync(store.profilesFilePath, validRaw, 'utf8')
    expect(restarted.listProfiles().some(p => p.agentId === 'alpha')).toBe(true)
    expect(restarted.isReadOnlyDegraded()).toBe(false)
    expect(restarted.updateProfile('alpha', { bio: 'Restored cleanly' }).bio).toBe('Restored cleanly')
  })

  it('P3R2-P1-05: enters read-only degraded mode when a single registry entry is corrupt or duplicated so recoverable metadata is never silently dropped', () => {
    const root = makeTempDir('apsis-r2-p105-')
    const opts = { dshHomeDir: join(root, 'dsh'), userHomeDir: join(root, 'home') }
    const store = new AgentProfileStore(opts)
    store.createProfile({ agentId: 'alpha', displayName: 'Alpha' })
    store.createProfile({ agentId: 'beta', displayName: 'Beta', bio: 'Preserve this metadata.' })

    const damaged = JSON.parse(readFileSync(store.profilesFilePath, 'utf8')) as {
      profiles: Array<Record<string, unknown>>
    }
    delete damaged.profiles.find(p => p.agentId === 'beta')!.agentId
    writeFileSync(store.profilesFilePath, JSON.stringify(damaged), 'utf8')

    const reloaded = new AgentProfileStore(opts)
    expect(reloaded.isReadOnlyDegraded()).toBe(true)
    expect(reloaded.getProfile('alpha')?.displayName).toBe('Alpha')
    expect(() => reloaded.updateProfile('alpha', { bio: 'Edit while damaged' })).toThrow(/read-only/i)
    expect(readFileSync(store.profilesFilePath, 'utf8')).toContain('Preserve this metadata.')
  })

  it('P3R2-P1-06: prevents stale async external persona refreshes from overwriting cache after relink/unlink and validates disk cache sourceFilePath', async () => {
    const root = makeTempDir('apsis-r2-p106-')
    const store = new AgentProfileStore({ dshHomeDir: join(root, 'dsh'), userHomeDir: join(root, 'home') })
    const first = join(root, 'first.md')
    const second = join(root, 'second.md')
    writeFileSync(first, 'First persona.', 'utf8')
    writeFileSync(second, 'Second persona.', 'utf8')

    store.createProfile({
      agentId: 'alpha',
      displayName: 'Alpha',
      personaSource: { kind: 'external', filePath: first },
    })

    // 1. Relink while async refresh of `first.md` is in flight
    const pendingRelink = store.refreshExternalPersonaAsync('alpha')
    const linked = store.linkExternalPersona('alpha', second)
    expect(linked.content).toBe('Second persona.')
    await pendingRelink

    const metaPath = join(store.agentDirFor('alpha'), '.external-persona.meta.json')
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { sourceFilePath: string }
    expect(meta.sourceFilePath).toBe(second)
    expect(store.readPersonaPromptForSession('alpha', { preferCache: true }).content).toBe('Second persona.')

    // 2. Unlink while async refresh of `second.md` is in flight
    const pendingUnlink = store.refreshExternalPersonaAsync('alpha')
    store.unlinkExternalPersona('alpha', true)
    await pendingUnlink
    expect(existsSync(metaPath)).toBe(false)
    expect(store.readPersonaPromptForSession('alpha', { preferCache: true }).content).toBe('Second persona.')

    // 3. Stale disk cache with mismatched sourceFilePath is ignored by preferCache & fallback
    store.linkExternalPersona('alpha', second)
    writeFileSync(join(store.agentDirFor('alpha'), '.external-persona.cache.md'), 'STALE FIRST', 'utf8')
    writeFileSync(
      metaPath,
      JSON.stringify({ sourceFilePath: first, sha256: 'x', mtimeMs: 1, size: 11, syncedAt: new Date().toISOString() }),
      'utf8',
    )
    store.invalidateExternalPersonaCache('alpha')
    expect(store.readPersonaPromptForSession('alpha', { preferCache: true }).content).toBe('Second persona.')
  })

  it('P3R2-P1-07: handoffToTaskSession rollback removes empty created directories but preserves concurrent files written inside ancestor dirs', async () => {
    const root = makeTempDir('apsis-r2-p107-')
    const ctx = new Context()
    const live = new Map<string, Session>()
    ctx.provide('sessions', {
      get: (id: string) => live.get(String(id)),
      list: () => [...live.values()],
    } as never)
    ctx.plugin(ApsisAgentProfile, { dshHomeDir: join(root, 'dsh'), userHomeDir: join(root, 'home') })
    await new Promise(r => setTimeout(r, 30))

    try {
      const source = makeMockSession('src-rollback', root)
      live.set('src-rollback', source)
      let onCreate: () => Promise<never> = async () => {
        throw new Error('boom-empty')
      }
      ctx.provide('sessionController', {
        create: async () => onCreate(),
      } as never)

      // Case A: empty nested directory is cleaned up completely on failure
      const emptyTop = join(root, 'empty-ws')
      const emptyLeaf = join(emptyTop, 'task')
      await expect(
        ctx.apsisAgentProfile.handoffToTaskSession({
          fromSessionId: 'src-rollback',
          cwd: emptyLeaf,
          summary: 'S',
          useAuxiliaryLlm: false,
        }),
      ).rejects.toThrow('boom-empty')
      expect(existsSync(emptyLeaf)).toBe(false)
      expect(existsSync(emptyTop)).toBe(false)

      // Case B: independent file written into newly created ancestor dir is preserved, while empty leaf is still removed
      const sharedTop = join(root, 'shared-ws')
      const sharedLeaf = join(sharedTop, 'task')
      const independentFile = join(sharedTop, 'notes.txt')
      onCreate = async () => {
        writeFileSync(independentFile, 'keep me', 'utf8')
        throw new Error('boom-shared')
      }
      await expect(
        ctx.apsisAgentProfile.handoffToTaskSession({
          fromSessionId: 'src-rollback',
          cwd: sharedLeaf,
          summary: 'S',
          useAuxiliaryLlm: false,
        }),
      ).rejects.toThrow('boom-shared')
      expect(existsSync(sharedLeaf)).toBe(false)
      expect(existsSync(independentFile)).toBe(true)
      expect(readFileSync(independentFile, 'utf8')).toBe('keep me')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('P3R2-P2-02: cold handoffToTaskSession reconstructs effective surface messages (including assistant replies & replacements) identically to live sessions', async () => {
    const root = makeTempDir('apsis-r2-p202-')
    const ctx = new Context()
    const live = new Map<string, Session>()
    let createdCounter = 0
    ctx.provide('sessions', {
      get: (id: string) => live.get(String(id)),
      list: () => [...live.values()],
    } as never)
    ctx.provide('sessionController', {
      create: async (opts: { cwd?: string }) => {
        createdCounter += 1
        const sid = `task-out-${String(createdCounter)}`
        const s = makeMockSession(sid, opts.cwd ?? root, { presetId: 'apsis-task' })
        live.set(sid, s)
        return { sessionId: sid }
      },
    } as never)

    const source = Session.fromData(
      new ArraySessionData(
        checkSessionLog(
          'cold-src' as SessionId,
          {
            version: SESSION_FORMAT_VERSION,
            id: 'cold-src' as SessionId,
            createdAt: Date.now(),
            cwd: root,
            isSeeded: false,
          },
          [],
          undefined,
          'snapshot',
        ),
        sharedTestSessionData,
      ),
      { mode: 'create' },
    )
    source.append('turn/start', { turn: 1 })
    const u1 = source.append(
      'user/message',
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Draft question' }] }),
      { surfaceOp: 'append' },
    )
    // Replace u1 to ensure surface replacement is respected in cold handoff too
    source.append(
      'user/message',
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'What is the final plan?' }] }),
      { surfaceOp: { op: 'replace', startSeq: u1.seq, endSeq: u1.seq }, sourceEventSeqs: [u1.seq] },
    )
    source.append('step/start', { turn: 1, step: 1 })
    source.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          source: { kind: 'model', provider: 'mock', model: 'm' },
          content: [{ type: 'text', text: 'Ship Batch A then Batch B.' }],
        }),
        stream: [],
      },
      { surfaceOp: 'append' },
    )
    source.append('step/end', { turn: 1, step: 1 })
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const coldEvents = source.snapshotEvents()
    const coldHeader = source.header
    ctx.provide('sessionQuery', {
      observeSession: async (id: string) => {
        if (String(id) !== 'cold-src') throw new Error('not found')
        return { header: coldHeader, events: coldEvents, [Symbol.dispose]() {} }
      },
    } as never)

    ctx.plugin(ApsisAgentProfile, { dshHomeDir: join(root, 'dsh'), userHomeDir: join(root, 'home') })
    await new Promise(r => setTimeout(r, 30))

    try {
      live.set('cold-src', source)
      const liveHandoff = await ctx.apsisAgentProfile.handoffToTaskSession({
        fromSessionId: 'cold-src',
        cwd: root,
        useAuxiliaryLlm: false,
      })
      live.delete('cold-src')
      const coldHandoff = await ctx.apsisAgentProfile.handoffToTaskSession({
        fromSessionId: 'cold-src',
        cwd: root,
        useAuxiliaryLlm: false,
      })

      expect(liveHandoff.summary).toContain('What is the final plan?')
      expect(liveHandoff.summary).toContain('Ship Batch A then Batch B.')
      expect(liveHandoff.summary).not.toContain('Draft question')
      expect(coldHandoff.summary).toBe(liveHandoff.summary)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('P3R3-P1-03: rejected unlinkExternalPersona and writeManagedPersona in readonly recovery preserve local SOUL.md and external cache intact', () => {
    const root = makeTempDir('apsis-r3-readonly-unlink-')
    const options = { dshHomeDir: join(root, 'dsh'), userHomeDir: join(root, 'home') }
    const extSource = join(root, 'external.md')
    writeFileSync(extSource, 'Linked text.', 'utf8')

    const initial = new AgentProfileStore(options)
    initial.createProfile({
      agentId: 'alpha',
      displayName: 'Alpha',
      initialPersonaContent: 'Original local draft.',
    })
    initial.linkExternalPersona('alpha', extSource)

    // Introduce a corrupt/partial row into profiles.json so next boot enters read-only degraded mode
    const rawEnvelope = JSON.parse(readFileSync(initial.profilesFilePath, 'utf8')) as {
      profiles: unknown[]
    }
    rawEnvelope.profiles.push({ displayName: 'Partially recovered row' })
    writeFileSync(initial.profilesFilePath, JSON.stringify(rawEnvelope), 'utf8')

    const store = new AgentProfileStore(options)
    expect(store.isReadOnlyDegraded()).toBe(true)

    const soulPath = store.managedSoulPathFor('alpha')
    const cachePath = join(store.agentDirFor('alpha'), '.external-persona.cache.md')
    const metaPath = join(store.agentDirFor('alpha'), '.external-persona.meta.json')

    const beforeRegistry = readFileSync(store.profilesFilePath, 'utf8')
    const beforeSoul = readFileSync(soulPath, 'utf8')
    const beforeCache = readFileSync(cachePath, 'utf8')
    const beforeMeta = readFileSync(metaPath, 'utf8')

    expect(beforeSoul).toBe('Original local draft.')

    expect(() => store.unlinkExternalPersona('alpha', true)).toThrowError(
      expect.objectContaining({ code: 'APSIS_AGENT_READONLY_STORAGE' }),
    )
    expect(() => store.writeManagedPersona('alpha', 'Overwritten draft')).toThrowError(
      expect.objectContaining({ code: 'APSIS_AGENT_READONLY_STORAGE' }),
    )
    expect(() => store.linkExternalPersona('alpha', extSource)).toThrowError(
      expect.objectContaining({ code: 'APSIS_AGENT_READONLY_STORAGE' }),
    )

    expect(readFileSync(store.profilesFilePath, 'utf8')).toBe(beforeRegistry)
    expect(readFileSync(soulPath, 'utf8')).toBe(beforeSoul)
    expect(readFileSync(cachePath, 'utf8')).toBe(beforeCache)
    expect(readFileSync(metaPath, 'utf8')).toBe(beforeMeta)
    expect(store.getProfile('alpha')?.personaSource.kind).toBe('external')
  })

  it('P3R4-P1-02: failed registry commit during unlink, writeManagedPersona, or relink preserves offline external cache and local draft', () => {
    const root = makeTempDir('apsis-r4-commit-fail-')
    for (const action of ['unlink', 'write_managed', 'relink'] as const) {
      const dir = join(root, action)
      mkdirSync(dir, { recursive: true })
      const options = { dshHomeDir: join(dir, 'dsh'), userHomeDir: join(dir, 'home') }
      const source = join(dir, 'external.md')
      const nextSource = join(dir, 'alternative.md')
      writeFileSync(source, 'Last saved external persona.', 'utf8')
      writeFileSync(nextSource, 'Alternative external persona.', 'utf8')

      const store = new AgentProfileStore(options)
      store.createProfile({
        agentId: 'alpha',
        displayName: 'Alpha',
        initialPersonaContent: 'Local draft.',
      })
      store.linkExternalPersona('alpha', source)
      const cachePath = join(store.agentDirFor('alpha'), '.external-persona.cache.md')
      const metaPath = join(store.agentDirFor('alpha'), '.external-persona.meta.json')
      const beforeRegistry = readFileSync(store.profilesFilePath, 'utf8')
      expect(readFileSync(cachePath, 'utf8')).toBe('Last saved external persona.')
      expect(existsSync(metaPath)).toBe(true)

      // Move source offline and verify a fresh store falls back to the cached copy
      renameSync(source, join(dir, 'offline.md'))
      expect(new AgentProfileStore(options).readPersonaPrompt('alpha').content).toBe(
        'Last saved external persona.',
      )

      const storeInternal = store as unknown as { persistState: (...args: unknown[]) => void }
      const originalPersist = storeInternal.persistState
      storeInternal.persistState = () => {
        throw Object.assign(new Error('simulated EIO'), { code: 'EIO' })
      }
      try {
        if (action === 'unlink') {
          expect(() => store.unlinkExternalPersona('alpha', true)).toThrowError(/simulated EIO/)
        } else if (action === 'write_managed') {
          expect(() => store.writeManagedPersona('alpha', 'New local body.')).toThrowError(
            /simulated EIO/,
          )
        } else {
          expect(() => store.linkExternalPersona('alpha', nextSource)).toThrowError(/simulated EIO/)
        }
      } finally {
        storeInternal.persistState = originalPersist
      }

      expect(readFileSync(store.profilesFilePath, 'utf8')).toBe(beforeRegistry)
      expect(readFileSync(store.managedSoulPathFor('alpha'), 'utf8')).toBe('Local draft.')
      expect(existsSync(cachePath)).toBe(true)
      expect(existsSync(metaPath)).toBe(true)

      const reopened = new AgentProfileStore(options)
      const readAfter = reopened.readPersonaPrompt('alpha')
      expect(reopened.getProfile('alpha')?.personaSource.kind).toBe('external')
      expect(readAfter.content).toBe('Last saved external persona.')
      expect(readAfter.status.state).toBe('cached_fallback')
    }
  })
})
