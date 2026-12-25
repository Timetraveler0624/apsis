import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ApsisCoreInfra from '@apsis-ai/core-infra'
import ApsisMemory from '@apsis-ai/memory'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import { createUserMessage, type Message } from '@deepseek-ai/dsh-llm'
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope'
import {
  checkSessionLog,
  SESSION_FORMAT_VERSION,
  SessionId,
  type SessionEvent,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { appendPluginRecord, pluginRecordOf, Session } from '@deepseek-ai/dsh-session-store'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import ToolsService, { type ToolExecution } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { afterEach, describe, expect, it } from 'vitest'
import ApsisChatSkills from '../src/chat-skills.js'
import { mountSystemPromptDeps } from './_dsh-test-setup.js'
import ApsisAgentProfile, {
  AgentProfileStore,
  AgentSessionLockedError,
  parseSimpleSkillMarkdown,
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

interface MockSessionBundle {
  readonly session: Session
  readonly agent: Agent
  readonly events: readonly SessionEvent[]
  readonly messages: Message[]
  selectedModel: { provider: string; model: string } | null
  readonly presetId: string
  startTurn(): void
}

function createMockSessionAndAgent(options: {
  readonly id: string
  readonly cwd: string
  readonly origin?: 'subagent' | string
  readonly parentSession?: string
  readonly presetId?: string
  readonly agentCtx?: Context
}): MockSessionBundle {
  const sid = SessionId(options.id)
  const initialPreset = options.presetId ?? 'apsis-task'
  let selectedModel: { provider: string; model: string } | null = null

  const session = Session.fromData(
    new ArraySessionData(
      checkSessionLog(
        sid,
        {
          version: SESSION_FORMAT_VERSION,
          id: sid,
          cwd: options.cwd,
          createdAt: Date.now(),
          isSeeded: false,
          agentPreset: initialPreset,
          ...(options.origin ? { origin: options.origin as 'subagent' } : {}),
          ...(options.parentSession ? { parentSession: SessionId(options.parentSession) } : {}),
        },
        undefined,
        undefined,
        'snapshot',
      ),
      sharedTestSessionData,
    ),
    { mode: 'create' },
  )

  const extraMessages: Message[] = []
  const origDerive = session.deriveMessages.bind(session)
  session.deriveMessages = () => {
    const derived = origDerive()
    return extraMessages.length > 0 ? [...derived, ...extraMessages] : derived
  }

  const readLatestPreset = (): string => {
    const evs = session.snapshotEvents()
    for (let i = evs.length - 1; i >= 0; i -= 1) {
      const ev = evs[i]
      if (
        ev?.type === 'agent-preset/selected' &&
        typeof (ev.data as { agentPreset?: unknown })?.agentPreset === 'string'
      ) {
        return (ev.data as { agentPreset: string }).agentPreset
      }
    }
    return initialPreset
  }

  const agent = {
    id: sid,
    session,
    ctx: options.agentCtx ?? new Context(),
    model: {
      select(sel: { provider: string; model: string }) {
        selectedModel = { provider: sel.provider, model: sel.model }
      },
      current() {
        return selectedModel ?? undefined
      },
    },
  } as unknown as Agent

  return {
    session,
    agent,
    get events() {
      return session.snapshotEvents()
    },
    messages: extraMessages,
    get selectedModel() {
      return selectedModel
    },
    set selectedModel(v) {
      selectedModel = v
    },
    get presetId() {
      return readLatestPreset()
    },
    startTurn() {
      session.append('turn/start', { turn: 1 })
    },
  }
}

describe('Step 3A · AgentProfileStore, Path Guards & External .md Offline Cache', () => {
  it('seeds neutral default profile, enforces immutable agentId, blocks forbidden paths, and falls back to .external-persona.cache.md when unreachable', () => {
    const root = makeTempDir('apsis-agent-store-')
    const dshHome = join(root, 'apsis-home')
    const fakeUserHome = join(root, 'user-home')
    const extDir = join(root, 'external-personas')
    mkdirSync(extDir, { recursive: true })
    mkdirSync(join(fakeUserHome, '.dsh'), { recursive: true })

    const store = new AgentProfileStore({
      dshHomeDir: dshHome,
      userHomeDir: fakeUserHome,
    })

    // 1. Default profile seeded automatically
    const initial = store.listProfiles()
    expect(initial).toHaveLength(1)
    expect(initial[0]?.agentId).toBe('default')
    expect(store.readPersonaPrompt('default').status.state).toBe('empty')
    expect(() => store.deleteProfile('default')).toThrow(/cannot be deleted/i)

    // 2. Reject invalid / drive-relative / forbidden paths
    expect(() =>
      store.createProfile({
        agentId: 'Bad Slug!',
        displayName: 'Invalid',
      }),
    ).toThrow(/Invalid agentId/i)

    expect(() =>
      store.createProfile({
        agentId: 'rel-path',
        displayName: 'Rel',
        personaSource: { kind: 'external', filePath: 'relative/AGENTS.md' },
      }),
    ).toThrow(/complete absolute path/i)

    expect(() =>
      store.createProfile({
        agentId: 'drive-rel',
        displayName: 'DriveRel',
        personaSource: { kind: 'external', filePath: 'D:AGENTS.md' },
      }),
    ).toThrow(/complete absolute path/i)

    expect(() =>
      store.createProfile({
        agentId: 'upstream-dsh',
        displayName: 'ForbiddenDsh',
        personaSource: { kind: 'external', filePath: join(fakeUserHome, '.dsh', 'SOUL.md') },
      }),
    ).toThrow(/strictly off-limits/i)

    expect(() =>
      store.createProfile({
        agentId: 'mem-ledger',
        displayName: 'ForbiddenMem',
        personaSource: {
          kind: 'external',
          filePath: join(dshHome, 'memory', 'agents', 'liora', 'CORE.md'),
        },
      }),
    ).toThrow(/\$DSH_HOME\/memory/i)

    // 3. Create profile linked to external AGENTS.md and verify offline cache fallback
    const lioraMdPath = join(extDir, 'AGENTS.md')
    writeFileSync(lioraMdPath, '# Liora Persona\nWarm light after rain. Literal {{template}} test.', 'utf8')

    const created = store.createProfile({
      agentId: 'liora',
      displayName: '洛洛',
      defaultMode: 'chat',
      personaSource: { kind: 'external', filePath: lioraMdPath },
      primaryModel: { provider: 'gemini', model: 'gemini-2.5-pro' },
    })
    expect(created.agentId).toBe('liora')
    expect(created.defaultMode).toBe('chat')

    // Immutable agentId check on update
    expect(() =>
      store.updateProfile('liora', {
        displayName: 'Liora Renamed',
        ...({ agentId: 'other-slug' } as Record<string, unknown>),
      }),
    ).toThrow(/immutable/i)

    const updated = store.updateProfile('liora', { displayName: '洛洛 (Liora)' })
    expect(updated.agentId).toBe('liora')
    expect(updated.displayName).toBe('洛洛 (Liora)')

    const firstRead = store.readPersonaPrompt('liora')
    expect(firstRead.status.state).toBe('ready')
    expect(firstRead.content).toContain('Warm light after rain')

    // Simulate external drive disconnected / file temporarily missing -> non-blocking cached fallback!
    rmSync(lioraMdPath, { force: true })
    const offlineRead = store.readPersonaPrompt('liora')
    expect(offlineRead.status.state).toBe('cached_fallback')
    expect(offlineRead.content).toContain('Warm light after rain')
    expect(offlineRead.status.warning).toContain('temporarily unreachable')

    // Restore external file with updated text -> recovers to `ready` and updates cache!
    writeFileSync(lioraMdPath, '# Liora Persona v2\nUpdated external persona.', 'utf8')
    const recoveredRead = store.readPersonaPrompt('liora')
    expect(recoveredRead.status.state).toBe('ready')
    expect(recoveredRead.content).toContain('Liora Persona v2')
    expect(recoveredRead.status.warning).toBeUndefined()
  })

  it('snapshots and rolls back custom bundles cleanly & ships valid bundled apsis-doc skill', () => {
    const root = makeTempDir('apsis-custom-bundle-')
    const store = new AgentProfileStore({ dshHomeDir: join(root, 'dsh') })

    // Backup before creating a brand-new custom bundle -> rollback removes it
    const preCreateSnap = store.createCustomBundleBackup('custom-lit-review', 'Before initial creation')
    expect(preCreateSnap.existedBefore).toBe(false)

    const bundleDir = join(store.customBundlesRootDir, 'custom-lit-review')
    mkdirSync(bundleDir, { recursive: true })
    writeFileSync(join(bundleDir, 'cordis.patch.yml'), '# v1 custom preset\n', 'utf8')

    // Backup existing v1 -> mutate to v2 -> rollback restores v1
    const v1Snap = store.createCustomBundleBackup('custom-lit-review', 'Snapshot v1')
    expect(v1Snap.existedBefore).toBe(true)
    writeFileSync(join(bundleDir, 'cordis.patch.yml'), '# broken v2 edit\n', 'utf8')

    store.rollbackCustomBundleBackup(v1Snap.backupId)
    expect(readFileSync(join(bundleDir, 'cordis.patch.yml'), 'utf8')).toBe('# v1 custom preset\n')

    store.rollbackCustomBundleBackup(preCreateSnap.backupId)
    expect(existsSync(bundleDir)).toBe(false)

    // Verify bundled `apsis-doc` SKILL.md and references exist and parse cleanly
    const skillDir = fileURLToPath(new URL('../skills/apsis-doc', import.meta.url))
    const skillRaw = readFileSync(join(skillDir, 'SKILL.md'), 'utf8')
    const parsed = parseSimpleSkillMarkdown(skillRaw, skillDir)
    expect(parsed).not.toBeNull()
    expect(parsed?.name).toBe('apsis-doc')
    expect(existsSync(join(skillDir, 'references', 'architecture-and-services.md'))).toBe(true)
    expect(existsSync(join(skillDir, 'references', 'custom-presets-and-bundles.md'))).toBe(true)
  })
})

describe('Step 3A · SystemPrompt Rendering, Subagent Isolation, KV-Cache Freeze, Chat Skills & Task Handoff', () => {
  it('renders apsis:agent-persona literally ({{...}} safe), skips subagents & group sessions, suppresses boilerplate prefix, and freezes persona once Turn 1 starts', async () => {
    const root = makeTempDir('apsis-prompt-test-')
    const dshHome = join(root, 'dsh')
    const extMd = join(root, 'AGENTS.md')
    writeFileSync(extMd, '我是澄澄 (Clair)。保留字面模板 {{unknown_var}} 不报错。', 'utf8')

    const ctx = new Context()
    await mountSystemPromptDeps(ctx)
    ctx.plugin(SystemPrompt, {
      includeHarnessIdentity: false,
      personaPrefix: 'You are a helpful AI assistant powered by the {{model}} model.',
    })
    ctx.plugin(ApsisAgentProfile, {
      dshHomeDir: dshHome,
      userHomeDir: join(root, 'user'),
    })
    await new Promise(r => setTimeout(r, 30))
    ctx.systemPrompt.variable('model', () => 'claude-opus-4-6')

    ctx.apsisAgentProfile.createProfile({
      agentId: 'clair',
      displayName: '澄澄',
      defaultMode: 'chat',
      personaSource: { kind: 'external', filePath: extMd },
    })

    const fgChat = createMockSessionAndAgent({
      id: 'sess-fg-chat',
      cwd: root,
      presetId: 'apsis-chat',
    })
    const fgCreator = createMockSessionAndAgent({
      id: 'sess-fg-creator',
      cwd: root,
      presetId: 'apsis-creator',
    })
    const subagent = createMockSessionAndAgent({
      id: 'sess-sub',
      cwd: root,
      origin: 'subagent',
      parentSession: 'sess-fg-chat',
    })
    const groupSession = createMockSessionAndAgent({
      id: 'sess-group',
      cwd: root,
      presetId: 'apsis-chat',
    })
    appendPluginRecord(
      groupSession.session,
      'plugin:apsis-group-chat/session' as never,
      { groupId: 'group-living-room' } as never,
    )

    const sessionsMap = new Map<string, Session>([
      ['sess-fg-chat', fgChat.session],
      ['sess-fg-creator', fgCreator.session],
      ['sess-sub', subagent.session],
      ['sess-group', groupSession.session],
    ])
    ctx.provide('sessions', {
      get: (id: string) => sessionsMap.get(id),
      list: () => [...sessionsMap.values()],
    } as never)

    await ctx.apsisAgentProfile.bindSessionToAgent(fgChat.session, 'clair', { preservePreset: true })
    await ctx.apsisAgentProfile.bindSessionToAgent(fgCreator.session, 'clair', {
      preservePreset: true,
    })

    // 1. Foreground chat session: custom persona rendered literally (`{{unknown_var}}` intact!), generic boilerplate stripped!
    const chatAssembly = await ctx.systemPrompt.assemble({ agent: fgChat.agent } as never)
    const chatRendered = renderPrompt(chatAssembly)
    expect(chatRendered).toContain('我是澄澄 (Clair)。保留字面模板 {{unknown_var}} 不报错。')
    expect(chatRendered).not.toContain('You are a helpful AI assistant')

    // 2. Creator mode session: custom persona kept AND Creator capability guidance preserved!
    const creatorAssembly = await ctx.systemPrompt.assemble({ agent: fgCreator.agent } as never)
    const creatorRendered = renderPrompt(creatorAssembly)
    expect(creatorRendered).toContain('我是澄澄 (Clair)')
    expect(creatorRendered).toContain('Apsis Creator Mode')

    // 3. Subagent (`origin: 'subagent'`): `skipSubagents: true` -> custom persona strictly excluded!
    const subAssembly = await ctx.systemPrompt.assemble({ agent: subagent.agent } as never)
    const subRendered = renderPrompt(subAssembly)
    expect(subRendered).not.toContain('我是澄澄 (Clair)')
    expect(subRendered).toContain('You are a helpful AI assistant')

    // 4. Shared Group session: host prompt omits individual persona so Step 3C projects per speaker!
    const groupAssembly = await ctx.systemPrompt.assemble({ agent: groupSession.agent } as never)
    expect(renderPrompt(groupAssembly)).not.toContain('我是澄澄 (Clair)')

    // 5. KV-Cache Freeze: once Turn 1 starts on `fgChat`, editing `AGENTS.md` on disk leaves `fgChat` frozen
    // while a newly created blank session sees v2 immediately!
    fgChat.startTurn()
    await ctx.systemPrompt.assemble({ agent: fgChat.agent } as never)
    writeFileSync(extMd, '我是澄澄 v2（新窗口才生效，已开聊窗口保缓存）。', 'utf8')
    ctx.apsisAgentProfile.notifyPersonaMutated('clair')

    const chatAfterEdit = renderPrompt(
      await ctx.systemPrompt.assemble({ agent: fgChat.agent } as never),
    )
    expect(chatAfterEdit).toContain('我是澄澄 (Clair)。保留字面模板 {{unknown_var}} 不报错。')

    const freshSession = createMockSessionAndAgent({
      id: 'sess-fresh',
      cwd: root,
      presetId: 'apsis-chat',
    })
    sessionsMap.set('sess-fresh', freshSession.session)
    await ctx.apsisAgentProfile.bindSessionToAgent(freshSession.session, 'clair', {
      preservePreset: true,
    })
    const freshRendered = renderPrompt(
      await ctx.systemPrompt.assemble({ agent: freshSession.agent } as never),
    )
    expect(freshRendered).toContain('我是澄澄 v2')

    await ctx.fiber.dispose()
  })

  it('filters shared ~/.agents/skills in apsis-chat strictly by chatAllowedSkills minus blockedSkills', async () => {
    const root = makeTempDir('apsis-chat-skills-')
    const dshHome = join(root, 'dsh')
    const agentsHome = join(root, 'shared-agents')

    // Populate shared `~/.agents/skills` with 1 coding skill, 1 conversational skill, and 1 blocked skill
    for (const [name, desc, body] of [
      ['heavy-refactor', 'Refactors monorepos with shell scripts', 'Run bash scripts...'],
      ['story-companion', 'Warm storytelling notes', 'Tell vivid stories...'],
      ['blocked-skill', 'Should be blocked', 'Blocked content...'],
    ] as const) {
      const dir = join(agentsHome, 'skills', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${desc}\n---\n\n${body}\n`,
        'utf8',
      )
    }

    const ctx = new Context()
    await mountSystemPromptDeps(ctx)
    ctx.plugin(SystemPrompt, { includeHarnessIdentity: false })
    ctx.plugin(ToolsService)
    ctx.plugin(ApsisAgentProfile, {
      dshHomeDir: dshHome,
      userHomeDir: join(root, 'user'),
    })
    await new Promise(r => setTimeout(r, 30))
    ctx.tools.setRoot(new NativeToolRegistry())

    // Create a scoped preset layer simulating `apsis-chat`
    const presetKey = {}
    const chatPresetScope = createScope(ctx, presetKey)
    chatPresetScope.ctx.plugin(ApsisChatSkills, {
      dshHome,
      agentsHome,
    })
    await new Promise(r => setTimeout(r, 30))

    ctx.apsisAgentProfile.createProfile({
      agentId: 'pure-chat',
      displayName: 'PureChat',
      defaultMode: 'chat',
    })
    ctx.apsisAgentProfile.createProfile({
      agentId: 'story-agent',
      displayName: 'StoryAgent',
      defaultMode: 'chat',
      skillFilter: {
        chatAllowedSkills: ['story-companion', 'blocked-skill'],
        blockedSkills: ['blocked-skill'],
      },
    })

    const makeScopedChatAgent = (id: string) => {
      const b = createMockSessionAndAgent({ id, cwd: root, presetId: 'apsis-chat' })
      const sc = createScope(ctx, b.agent)
      bindScopeParent(b.agent, presetKey)
      ;(b.agent as { ctx: Context }).ctx = sc.ctx
      return {
        bundle: b,
        async dispose() {
          await sc.dispose()
        },
      }
    }

    const pure = makeScopedChatAgent('sess-pure-scoped')
    const story = makeScopedChatAgent('sess-story-scoped')

    const sessionsMap = new Map<string, Session>([
      [String(pure.bundle.session.id), pure.bundle.session],
      [String(story.bundle.session.id), story.bundle.session],
    ])
    const agentsMap = new Map<string, Agent>([
      [String(pure.bundle.session.id), pure.bundle.agent],
      [String(story.bundle.session.id), story.bundle.agent],
    ])
    ctx.provide('sessions', {
      get: (id: string) => sessionsMap.get(id),
      list: () => [...sessionsMap.values()],
    } as never)
    ctx.provide('agents', {
      get: (id: string) => agentsMap.get(String(id)),
      list: () => [...agentsMap.values()],
    } as never)

    await ctx.apsisAgentProfile.bindSessionToAgent(pure.bundle.session, 'pure-chat', {
      preservePreset: true,
    })
    await ctx.apsisAgentProfile.bindSessionToAgent(story.bundle.session, 'story-agent', {
      preservePreset: true,
    })

    const ac = new AbortController()

    // 1. `pure-chat` has empty `chatAllowedSkills` -> `skill` tool is NOT admitted via `AgentToolRegistry`!
    expect(ctx.tools.getAll(pure.bundle.agent).map(t => t.name)).not.toContain('skill')

    // 2. `story-agent` allowlists `story-companion` -> `skill` tool IS admitted, `heavy-refactor` & `blocked-skill` are rejected!
    expect(ctx.tools.getAll(story.bundle.agent).map(t => t.name)).toContain('skill')
    const skillDef = ctx.tools.get('skill', story.bundle.agent)!
    const loaded = (await skillDef.execute(
      { name: 'story-companion' },
      { agent: story.bundle.agent, signal: ac.signal } as never,
    )) as { name: string; content: string }
    expect(loaded.name).toBe('story-companion')
    expect(loaded.content).toContain('Tell vivid stories')

    await expect(
      skillDef.execute(
        { name: 'heavy-refactor' },
        { agent: story.bundle.agent, signal: ac.signal } as never,
      ),
    ).rejects.toThrow(/not allowlisted/i)

    await expect(
      skillDef.execute(
        { name: 'blocked-skill' },
        { agent: story.bundle.agent, signal: ac.signal } as never,
      ),
    ).rejects.toThrow(/not allowlisted/i)

    // Verify global `tools.guard` also blocks `blocked-skill` across Task Mode
    const guardDenial = ctx.tools.checkGuards({
      name: 'skill',
      arguments: { name: 'blocked-skill' },
      agent: story.bundle.agent,
      signal: ac.signal,
    } as unknown as ToolExecution)
    expect(guardDenial?.reason).toContain('blocked')

    await pure.dispose()
    await story.dispose()
    await chatPresetScope.dispose()
    await ctx.fiber.dispose()
  })

  it('supports /agent & /mode commands, locks blank-session switches after Turn 1, and spawns linked apsis-task session via handoffToTaskSession', async () => {
    const root = makeTempDir('apsis-handoff-')
    const dshHome = join(root, 'dsh')
    const defaultWs = join(root, 'liora-workspace')

    const ctx = new Context()
    const registeredCommands = new Map<string, CommandDefinition>()
    ctx.provide('commands', {
      register(def: CommandDefinition) {
        registeredCommands.set(def.name, def)
        return () => {
          registeredCommands.delete(def.name)
        }
      },
    } as never)

    const liveBundles = new Map<string, MockSessionBundle>()
    ctx.provide('sessions', {
      get: (id: string) => liveBundles.get(String(id))?.session,
      list: () => [...liveBundles.values()].map(b => b.session),
    } as never)
    ctx.provide('agents', {
      get: (id: string) => liveBundles.get(String(id))?.agent,
      list: () => [...liveBundles.values()].map(b => b.agent),
      async create(opts: { sessionId: string; meta?: { cwd?: string; agentPreset?: string } }) {
        const created = createMockSessionAndAgent({
          id: String(opts.sessionId),
          cwd: opts.meta?.cwd ?? root,
          presetId: opts.meta?.agentPreset ?? 'apsis-task',
        })
        liveBundles.set(String(opts.sessionId), created)
        return {
          agent: created.agent,
          async dispose() {
            liveBundles.delete(String(opts.sessionId))
          },
        }
      },
    } as never)

    ctx.plugin(ApsisAgentProfile, {
      dshHomeDir: dshHome,
      userHomeDir: join(root, 'user'),
    })
    await new Promise(r => setTimeout(r, 30))

    ctx.apsisAgentProfile.createProfile({
      agentId: 'liora',
      displayName: '洛洛',
      defaultMode: 'chat',
      defaultWorkspace: defaultWs,
      primaryModel: { provider: 'gemini', model: 'gemini-2.5-pro' },
    })

    const chatBundle = createMockSessionAndAgent({
      id: 'chat-session-1',
      cwd: root,
      presetId: 'apsis-task',
    })
    liveBundles.set('chat-session-1', chatBundle)

    const agentCmd = registeredCommands.get('agent')!
    const modeCmd = registeredCommands.get('mode')!
    expect(agentCmd).toBeDefined()
    expect(modeCmd).toBeDefined()

    // 1. Before Turn 1: `/agent use liora` binds session, selects primaryModel, and switches preset to `apsis-chat`!
    const useRes = await agentCmd.handler({
      agent: chatBundle.agent,
      rawInput: 'use liora',
      attachments: [],
    } as never)
    expect(useRes).toMatchObject({ kind: 'success' })
    expect(chatBundle.presetId).toBe('apsis-chat')
    expect(chatBundle.selectedModel).toEqual({ provider: 'gemini', model: 'gemini-2.5-pro' })

    // Blank session `/mode creator` -> switches to `apsis-creator`, then `/mode chat` -> back to `apsis-chat`
    await modeCmd.handler({ agent: chatBundle.agent, rawInput: 'creator', attachments: [] } as never)
    expect(chatBundle.presetId).toBe('apsis-creator')
    await modeCmd.handler({ agent: chatBundle.agent, rawInput: 'chat', attachments: [] } as never)
    expect(chatBundle.presetId).toBe('apsis-chat')

    // 2. Simulate conversation in `chat-session-1` -> session becomes locked!
    chatBundle.startTurn()
    chatBundle.messages.push(
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '我们先把 Phase 3 的角色档案结构定下来吧！' }],
      }),
      {
        id: 'm_ast_1' as never,
        role: 'assistant',
        source: { kind: 'model', provider: 'gemini', model: 'gemini-2.5-pro' },
        content: [{ type: 'text', text: '好呀，采用不可变 agentId + 外部 .md 双轨关联最稳妥。' }],
      },
    )

    await expect(
      ctx.apsisAgentProfile.bindSessionToAgent(chatBundle.session, 'default'),
    ).rejects.toBeInstanceOf(AgentSessionLockedError)

    // 3. Running `/mode task 开始编码实现` inside active `apsis-chat` spawns a linked `apsis-task` session!
    const handoffCmdRes = (await modeCmd.handler({
      agent: chatBundle.agent,
      rawInput: 'task 开始编码实现',
      attachments: [],
    } as never)) as { kind: string; text: string }
    expect(handoffCmdRes.kind).toBe('success')

    const spawnedIds = [...liveBundles.keys()].filter(id => id !== 'chat-session-1')
    expect(spawnedIds).toHaveLength(1)
    const taskSid = spawnedIds[0]!
    const taskBundle = liveBundles.get(taskSid)!
    expect(taskBundle.presetId).toBe('apsis-task')
    expect((taskBundle.session.header as { cwd?: string }).cwd).toBe(defaultWs)
    expect(ctx.apsisAgentProfile.resolveAgentIdForSession(taskBundle.session)).toBe('liora')

    // Verify durable `plugin:apsis-agent-profile/task-handoff` (`ignorable: true`) record in session log
    const handoffEvents = taskBundle.events.filter(
      ev => pluginRecordOf(ev)?.type === 'plugin:apsis-agent-profile/task-handoff',
    )
    expect(handoffEvents).toHaveLength(1)
    expect((handoffEvents[0] as unknown as { ignorable?: boolean }).ignorable).toBe(true)

    // Verify Turn 1 Step 1 `agent/pre-step` injects `<apsis-task-handoff>` notice message!
    const firstUserMsg = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: '开写吧！' }],
    })
    const ac = new AbortController()
    const preStepDecision = await ctx.waterfall(
      taskBundle.agent as never,
      'agent/pre-step',
      {
        agent: taskBundle.agent,
        turn: 1,
        step: 1,
        messages: [firstUserMsg],
        signal: ac.signal,
      } as never,
      async (): Promise<PreStepDecision> => ({
        kind: 'enter',
        messages: [firstUserMsg],
      }),
    )
    expect(preStepDecision.kind).toBe('enter')
    if (preStepDecision.kind === 'enter') {
      expect(preStepDecision.messages).toHaveLength(2)
      expect((preStepDecision.messages[0]?.source as { kind?: string }).kind).toBe(
        'apsis:task-handoff',
      )
      const injectedText = (preStepDecision.messages[0]?.content[0] as { text?: string })?.text ?? ''
      expect(injectedText).toContain('<apsis-task-handoff')
      expect(injectedText).toContain('不可变 agentId')
      expect(injectedText).toContain('开始编码实现')
    }

    // 4. Inside started `apsis-task`, `/mode chat` guides user to `/plan`
    taskBundle.startTurn()
    const taskToChatRes = (await modeCmd.handler({
      agent: taskBundle.agent,
      rawInput: 'chat',
      attachments: [],
    } as never)) as { kind: string; text: string }
    expect(taskToChatRes.kind).toBe('error')
    expect(taskToChatRes.text).toContain('/plan')

    await ctx.fiber.dispose()
  })
})

describe('Step 3A · Loose @apsis-ai/memory Integration & HTTP/SSE `agents` Bridge', () => {
  it('wires primaryModel + external .md growth cards into @apsis-ai/memory and serves authenticated /api/apsis/agents/* + SSE topic', async () => {
    const root = makeTempDir('apsis-mem-http-')
    const dshHome = join(root, 'dsh')
    const extPersonaFile = join(root, 'Liora_AGENTS.md')
    writeFileSync(extPersonaFile, '# 洛洛\n初始外部人设正文。\n', 'utf8')

    // Lightweight real HTTP loopback test server implementing DSH `WebServer.register`
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    const httpServer = createServer((req, res) => {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
      const handler = routes.get(urlObj.pathname)
      if (!handler) {
        res.writeHead(404).end()
        return
      }
      handler(req, res)
    })
    await new Promise<void>(resolveListen => httpServer.listen(0, '127.0.0.1', resolveListen))
    const port = (httpServer.address() as { port: number }).port
    const baseUrl = `http://127.0.0.1:${String(port)}`

    const ctx = new Context()
    ctx.provide('connection', {
      requestRejection(req: IncomingMessage) {
        return req.headers['x-apsis-token'] === 'ok-token' ? undefined : 401
      },
    } as never)
    ctx.provide('webServer', {
      register(spec: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
        routes.set(spec.path, spec.handler)
        return () => {
          routes.delete(spec.path)
        }
      },
    } as never)

    ctx.plugin(ApsisCoreInfra, {
      storageDir: join(dshHome, 'storages'),
    })
    ctx.plugin(ApsisMemory, {
      memoryRootDir: join(dshHome, 'memory'),
      externalIndexRootDir: join(dshHome, 'cache', 'memory-index'),
      externalModelsCacheDir: join(dshHome, 'cache', 'models'),
      externalTraceLogFile: join(dshHome, 'logs', 'memory-trace.jsonl'),
      embedding: { mode: 'disabled' },
      autoDreamOnIdle: false,
    } as never)
    ctx.plugin(ApsisAgentProfile, {
      dshHomeDir: dshHome,
      userHomeDir: join(root, 'user'),
    })
    await new Promise(r => setTimeout(r, 80))

    try {
      // 1. Unauthenticated requests rejected with 401; wrong method 405; wrong Content-Type 415
      const unauth = await fetch(`${baseUrl}/api/apsis/agents/snapshot`)
      expect(unauth.status).toBe(401)

      const wrongMethod = await fetch(`${baseUrl}/api/apsis/agents/actions`, {
        method: 'GET',
        headers: { 'x-apsis-token': 'ok-token' },
      })
      expect(wrongMethod.status).toBe(405)

      const wrongType = await fetch(`${baseUrl}/api/apsis/agents/actions`, {
        method: 'POST',
        headers: {
          'x-apsis-token': 'ok-token',
          'content-type': 'text/plain',
        },
        body: '{}',
      })
      expect(wrongType.status).toBe(415)

      // 2. Create `liora` profile via HTTP `POST /api/apsis/agents/actions`
      const createResp = await fetch(`${baseUrl}/api/apsis/agents/actions`, {
        method: 'POST',
        headers: {
          'x-apsis-token': 'ok-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'create_profile',
          input: {
            agentId: 'liora',
            displayName: '洛洛',
            defaultMode: 'chat',
            personaSource: { kind: 'external', filePath: extPersonaFile },
            primaryModel: { provider: 'gemini', model: 'gemini-3-pro' },
          },
        }),
      })
      expect(createResp.status).toBe(200)

      // 3. Verify multiplexed `/api/apsis/snapshot?topic=agents` exposes `liora`
      const muxSnapResp = await fetch(`${baseUrl}/api/apsis/snapshot?topic=agents`, {
        headers: { 'x-apsis-token': 'ok-token' },
      })
      expect(muxSnapResp.status).toBe(200)
      const muxJson = (await muxSnapResp.json()) as {
        data: { profiles: { agentId: string; displayName: string }[] }
      }
      expect(muxJson.data.profiles.some(p => p.agentId === 'liora' && p.displayName === '洛洛')).toBe(
        true,
      )

      // 4. Verify `@apsis-ai/memory` `runDreaming` picks up BOTH `liora`'s external persona AND `primaryModel`
      //    and emits an `agent_to_user` growth proposal targeting `SOUL.md`!
      let capturedRoute: { provider: string; model: string } | undefined
      let capturedSystem = ''
      await ctx.apsisMemory.runDreaming({
        agentId: 'liora',
        sessions: [
          {
            sessionId: 's_liora_ext_growth',
            currentSeq: 2,
            turns: [
              {
                turnNumber: 1,
                endEventSeq: 2,
                userText: '以后画雨后微光时可以反复打磨边缘。',
                assistantText: '好呀，我会把这个画云小习惯记进成长提案里。',
              },
            ],
          },
        ],
        async customInvokeLlm(call) {
          if (call.explicitRoute) {
            capturedRoute = call.explicitRoute
            capturedSystem = call.system
            return { text: '我画雨后微光时会反复打磨边缘。' }
          }
          return {
            text: JSON.stringify({
              operations: [
                {
                  op: 'add_item',
                  target: 'facts_and_prefs',
                  topic: 'self',
                  text: '我画雨后微光时会反复打磨边缘。',
                  turnNumbers: [1],
                },
                {
                  op: 'propose_growth_card',
                  title: '补充画云小习惯',
                  summary: '画雨后微光时会反复打磨边缘。',
                  proposedContent: '## 补充细节\n画雨后微光时会反复打磨边缘。',
                  targetRelPath: 'SOUL.md',
                  turnNumbers: [1],
                },
              ],
            }),
          }
        },
      })

      expect(capturedRoute).toEqual({ provider: 'gemini', model: 'gemini-3-pro' })
      expect(capturedSystem).toContain('初始外部人设正文')

      const proposals = ctx.apsisMemory.listGrowthProposals('liora')
      const draft = proposals.find(p => p.title === '补充画云小习惯')
      expect(draft).toBeDefined()

      // 5. User accepting an `agent_to_user` proposal targeting `SOUL.md` applies directly to linked `extPersonaFile` with rollback backup!
      const appliedRes = await ctx.apsisMemory.reviewGrowthProposal(draft!.id, {
        agentId: 'liora',
        actor: 'user',
        decision: 'accept',
        targetRelPath: 'SOUL.md',
      })
      expect(appliedRes.applied).toBe(true)
      expect(appliedRes.backupVersion).toBeDefined()
      expect(readFileSync(extPersonaFile, 'utf8')).toContain('画雨后微光时会反复打磨边缘')

      // Rollback restores exact original external `Liora_AGENTS.md`!
      await ctx.apsisMemory.rollbackPersonaVersion(appliedRes.backupVersion!.versionId, 'liora')
      expect(readFileSync(extPersonaFile, 'utf8')).toBe('# 洛洛\n初始外部人设正文。\n')

      // 6. M5: Auto-generated agentId when omitted/blank (Chinese & ASCII collision handling)
      const autoCnResp = await fetch(`${baseUrl}/api/apsis/agents/actions`, {
        method: 'POST',
        headers: {
          'x-apsis-token': 'ok-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'create_profile',
          input: {
            displayName: '沈墨',
            initialPersonaContent: '克制温和的建筑摄影师。',
          },
        }),
      })
      expect(autoCnResp.status).toBe(200)
      const autoCnJson = (await autoCnResp.json()) as { result: { agentId: string; displayName: string; defaultMode: string } }
      expect(autoCnJson.result.agentId).toBe('shenmo')
      expect(autoCnJson.result.displayName).toBe('沈墨')
      expect(autoCnJson.result.defaultMode).toBe('chat')

      const autoCnGreen = ctx.apsisAgentProfile.createProfile({ displayName: '绿茶' })
      expect(autoCnGreen.agentId).toBe('lvcha')
      const autoMixed = ctx.apsisAgentProfile.createProfile({ displayName: '林屿 Lin' })
      expect(autoMixed.agentId).toBe('linyu-lin')
      const autoSymbolOnly = ctx.apsisAgentProfile.createProfile({ displayName: '✨' })
      expect(autoSymbolOnly.agentId).toMatch(/^agent-[a-f0-9]{6}$/)

      const autoAscii1 = ctx.apsisAgentProfile.createProfile({ displayName: 'Nova' })
      expect(autoAscii1.agentId).toBe('nova')
      const autoAscii2 = ctx.apsisAgentProfile.createProfile({ displayName: 'Nova', agentId: '   ' })
      expect(autoAscii2.agentId).toMatch(/^nova-[a-f0-9]{6}$/)

      // 7. M5: Selecting chat/task mode on a blank session persists `defaultMode` onto the bound partner
      const blankBundle = createMockSessionAndAgent({
        id: 's_mode_persist',
        cwd: root,
        presetId: 'apsis-chat',
      })
      await ctx.apsisAgentProfile.bindSessionToAgent(blankBundle.session, autoCnJson.result.agentId)
      expect(ctx.apsisAgentProfile.getProfile(autoCnJson.result.agentId)?.defaultMode).toBe('chat')

      await ctx.apsisAgentProfile.selectSessionMode(blankBundle.session, 'task')
      expect(ctx.apsisAgentProfile.getProfile(autoCnJson.result.agentId)?.defaultMode).toBe('task')

      await ctx.apsisAgentProfile.selectSessionMode(blankBundle.session, 'creator')
      expect(ctx.apsisAgentProfile.getProfile(autoCnJson.result.agentId)?.defaultMode).toBe('task')

      await ctx.apsisAgentProfile.selectSessionMode(blankBundle.session, 'chat')
      expect(ctx.apsisAgentProfile.getProfile(autoCnJson.result.agentId)?.defaultMode).toBe('chat')

      // 8. M5 Codex P1-1 regression: deleting Nova then auto-creating "Nova" avoids reusing preserved agents/nova & memory/agents/nova dirs
      ctx.apsisAgentProfile.writeManagedPersona('nova', '# Original Nova Soul')
      ctx.apsisAgentProfile.deleteProfile('nova')
      const novaMemoryDir = join(dshHome, 'memory', 'agents', 'nova')
      mkdirSync(novaMemoryDir, { recursive: true })
      const recreatedNova = ctx.apsisAgentProfile.createProfile({ displayName: 'Nova' })
      expect(recreatedNova.agentId).not.toBe('nova')
      expect(recreatedNova.agentId).toMatch(/^nova-[a-f0-9]{6}$/)
      expect(readFileSync(join(dshHome, 'agents', 'nova', 'SOUL.md'), 'utf8')).toBe(
        '# Original Nova Soul',
      )

      // 9. M5 Codex P2-5 regression: failed session.append must NOT mutate partner defaultMode
      const failingBundle = createMockSessionAndAgent({
        id: 's_mode_fail_append',
        cwd: root,
        presetId: 'apsis-chat',
      })
      await ctx.apsisAgentProfile.bindSessionToAgent(
        failingBundle.session,
        autoCnJson.result.agentId,
      )
      const origAppend = failingBundle.session.append.bind(failingBundle.session)
      failingBundle.session.append = ((kind: string, payload: unknown) => {
        if (kind === 'agent-preset/selected') {
          throw new Error('simulated append failure')
        }
        return origAppend(kind, payload)
      }) as typeof failingBundle.session.append
      await ctx.apsisAgentProfile.selectSessionMode(failingBundle.session, 'task')
      expect(ctx.apsisAgentProfile.getProfile(autoCnJson.result.agentId)?.defaultMode).toBe('chat')
    } finally {
      await ctx.fiber.dispose()
      await new Promise<void>(resolveClose => httpServer.close(() => resolveClose()))
    }
  })
})
