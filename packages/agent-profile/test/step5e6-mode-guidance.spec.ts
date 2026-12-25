import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createSystemMessage, createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import {
  checkSessionLog,
  SESSION_FORMAT_VERSION,
  SessionId,
  type SessionEvent,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { appendPluginRecord, pluginRecordOf, Session } from '@deepseek-ai/dsh-session-store'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  PERSONA_PREFIX_SECTION,
  SystemPrompt,
  renderContextSections,
  renderPrompt,
} from '@deepseek-ai/dsh-system-prompt'
import { afterEach, describe, expect, it } from 'vitest'
import * as AgentProfilePlugin from '../src/index.js'
import { mountSystemPromptDeps } from './_dsh-test-setup.js'
import {
  APSIS_CHAT_ALLOWED_TOOL_NAMES,
  MODE_GUIDANCE_VERSION,
  renderModeGuidancePrompt,
  stripPresentDeliverableGuidance,
  summarizeSessionForTaskHandoff,
} from '../src/index.js'

const tempDirs: string[] = []
const sharedTestSessionData = new MemorySessionDataService(new Context())

function makeTempDir(prefix = 'apsis-5e6-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function createMockSessionAndAgent(options: {
  readonly id: string
  readonly cwd: string
  readonly origin?: 'subagent' | 'user'
  readonly parentSession?: string
  readonly presetId?: string
}) {
  const sid = SessionId(options.id)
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
          ...(options.presetId ? { agentPreset: options.presetId } : {}),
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

  const agent = {
    id: session.id,
    session,
    ctx: undefined,
  }

  return {
    session,
    agent,
    get events(): readonly SessionEvent[] {
      return session.snapshotEvents()
    },
    startTurn(turn = 1) {
      session.append('turn/start', { turn })
    },
    appendSystemMessage(text: string, turn = 1, step = 1) {
      session.append(
        'system/message',
        { turn, step, message: createSystemMessage(text) },
        { surfaceOp: 'append' },
      )
    },
    deriveSystemTexts(): string[] {
      return session
        .deriveMessages()
        .filter(m => m.role === 'system')
        .map(m =>
          m.content
            .filter(b => b.type === 'text')
            .map(b => b.text)
            .join('\n'),
        )
    },
  }
}

describe('Step 5E-6: Orthogonal Mode Guidance, Noise Cleanup, Freezing & Subagent Isolation', () => {
  it('freezes both enabled and silent feedback guidance, including after record hydration', async () => {
    const root = makeTempDir()
    const ctx = new Context()
    let enabled = true
    await mountSystemPromptDeps(ctx)
    ctx.provide('apsisCoreInfra', {
      feedbackProactiveSuggest: () => enabled,
      registerStreamTopic: () => () => {},
      publishStreamTopic: () => {},
    } as never)
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false })
    const config = { dshHomeDir: join(root, 'dsh'), userHomeDir: root }
    const plugin = ctx.plugin(AgentProfilePlugin, config)
    await plugin
    const make = (id: string) => createMockSessionAndAgent({ id, cwd: root, presetId: 'apsis-chat' })
    const first = make('feedback-first')
    const silent = make('feedback-silent')
    const prompt = async ({ agent }: typeof first) => renderPrompt(await ctx.systemPrompt.assemble({ agent, scope: agent } as never))
    const guidance = AgentProfilePlugin.FEEDBACK_GUIDANCE
    try {
      first.startTurn()
      expect(await prompt(first)).toContain(guidance)
      expect(await prompt(silent)).toContain(guidance) // previewing a blank session does not freeze it
      enabled = false
      silent.startTurn()
      expect(await prompt(silent)).not.toContain('feedback-guidance')
      expect(await prompt(first)).toContain(guidance)
      enabled = true
      expect(await prompt(silent)).not.toContain('feedback-guidance')
      expect(await prompt(make('feedback-enabled-again'))).toContain(guidance)
      for (const session of [first, silent]) {
        const frozen = session.events.filter(e => pluginRecordOf(e)?.type === 'plugin:apsis-agent-profile/frozen-mode-guidance')
        expect(frozen).toHaveLength(1)
        expect(frozen[0]?.ignorable).toBe(true)
      }
      await plugin.dispose()
      await ctx.plugin(AgentProfilePlugin, config)
      expect(await prompt(silent)).not.toContain('feedback-guidance')
      enabled = false
      expect(await prompt(first)).toContain(guidance)
      expect(AgentProfilePlugin.stripSubagentForegroundBlocks('base\n' + guidance)).toBe('base')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('excludes `present` from APSIS_CHAT_ALLOWED_TOOL_NAMES and trims present guidance cleanly', () => {
    expect(APSIS_CHAT_ALLOWED_TOOL_NAMES.has('present')).toBe(false)
    expect(APSIS_CHAT_ALLOWED_TOOL_NAMES.has('ask_user_question')).toBe(true)
    expect(APSIS_CHAT_ALLOWED_TOOL_NAMES.has('session_history_lookup')).toBe(true)
    expect(APSIS_CHAT_ALLOWED_TOOL_NAMES.has('draft_feedback')).toBe(true)

    const sample =
      'Prefer showing the primary results within your final response alongside a brief explanation. ' +
      'Do not call present just to list edited source files, or run commands to check whether a diff view will appear. ' +
      'Use present to publish complete deliverables, including images, Office documents, spreadsheets, and slide decks, when separate access helps the user. ' +
      'Hosts that support file cards can show the presented file with preview and open actions. ' +
      'Avoid repeating results already shown inline unless the separate card adds useful access. ' +
      'Outside commands, configuration expressions, and code blocks, link every mention of an existing file to its full path; append #L24.'

    const trimmed = stripPresentDeliverableGuidance(sample)
    expect(trimmed).toContain('Prefer showing the primary results')
    expect(trimmed).toContain('append #L24')
    expect(trimmed).not.toContain('call present')
    expect(trimmed).not.toContain('Use present')
    expect(trimmed).not.toContain('presented file')
    expect(trimmed).not.toContain('separate card')
  })

  it('injects orthogonal apsis:mode-guidance at order 200 for Chat/Task/Creator with and without SOUL.md, and strips only exact Apsis boilerplate', async () => {
    const root = makeTempDir()
    const dshHome = join(root, 'dsh')
    const ctx = new Context()
    await mountSystemPromptDeps(ctx)

    ctx.plugin(SystemPrompt, {
      includeHarnessIdentity: false,
      personaPrefix:
        'You are a capable, honest AI assistant in Apsis, powered by the {{model}} model.',
    })
    ctx.plugin(AgentProfilePlugin, {
      dshHomeDir: dshHome,
      userHomeDir: root,
    })
    await new Promise(resolve => setTimeout(resolve, 40))

    ctx.systemPrompt.variable('model', () => 'deepseek-v4.1-flash-max')

    const defaultChat = createMockSessionAndAgent({
      id: 'sess-default-chat',
      cwd: root,
      presetId: 'apsis-chat',
    })
    const customTask = createMockSessionAndAgent({
      id: 'sess-custom-task',
      cwd: root,
      presetId: 'apsis-task',
    })
    const customCreator = createMockSessionAndAgent({
      id: 'sess-custom-creator',
      cwd: root,
      presetId: 'apsis-creator',
    })
    const customUserPreset = createMockSessionAndAgent({
      id: 'sess-user-preset',
      cwd: root,
      presetId: 'my-custom-preset',
    })
    const subagent = createMockSessionAndAgent({
      id: 'sess-sub',
      cwd: root,
      origin: 'subagent',
      presetId: 'apsis-task',
    })
    const groupSession = createMockSessionAndAgent({
      id: 'sess-group',
      cwd: root,
      presetId: 'apsis-chat',
    })
    appendPluginRecord(
      groupSession.session,
      'plugin:apsis-group-chat/session' as never,
      { groupId: 'grp-1' } as never,
    )

    const sessionsMap = new Map<string, Session>([
      ['sess-default-chat', defaultChat.session],
      ['sess-custom-task', customTask.session],
      ['sess-custom-creator', customCreator.session],
      ['sess-user-preset', customUserPreset.session],
      ['sess-sub', subagent.session],
      ['sess-group', groupSession.session],
    ])
    ctx.provide('sessions', {
      get: (id: string) => sessionsMap.get(id),
      list: () => [...sessionsMap.values()],
    } as never)

    // Default agent (no SOUL.md): keeps Apsis default fallback prefix AND gets orthogonal mode guidance
    const defaultChatAssembly = await ctx.systemPrompt.assemble({
      agent: defaultChat.agent,
      scope: defaultChat.agent,
    } as never)
    const defaultChatPrompt = renderPrompt(defaultChatAssembly)
    expect(defaultChatPrompt).toContain(
      'You are a capable, honest AI assistant in Apsis, powered by the deepseek-v4.1-flash-max model.',
    )
    expect(defaultChatPrompt).toContain('<apsis-session-mode mode="chat">')
    expect(defaultChatPrompt).toContain('open a new Task Mode session or hand off this conversation')
    expect(defaultChatPrompt).not.toContain('switch to Task Mode')

    // Custom agent with SOUL.md + User Persona: exact boilerplate stripped, ordering 100 -> 150 -> 200!
    ctx.apsisAgentProfile.createProfile({
      agentId: 'nova',
      displayName: 'Nova',
    })
    ctx.apsisAgentProfile.writeManagedPersona(
      'nova',
      'I am Nova. Keep {{literal}} untouched.',
    )
    ctx.apsisAgentProfile.createUserPersona({
      personaId: 'owner',
      displayName: 'Alex',
      bio: 'Prefers concise answers.',
    })
    ctx.apsisAgentProfile.setActiveUserPersona('owner')

    await ctx.apsisAgentProfile.bindSessionToAgent(customTask.session, 'nova', {
      preservePreset: true,
    })
    await ctx.apsisAgentProfile.bindSessionToAgent(customCreator.session, 'nova', {
      preservePreset: true,
    })

    const taskAssembly = await ctx.systemPrompt.assemble({
      agent: customTask.agent,
      scope: customTask.agent,
    } as never)
    const taskPrompt = renderPrompt(taskAssembly)
    expect(taskPrompt).toContain('I am Nova. Keep {{literal}} untouched.')
    expect(taskPrompt).not.toContain('You are a capable, honest AI assistant in Apsis')
    expect(taskPrompt).toContain('<apsis-session-mode mode="task">')
    expect(taskPrompt).toContain('schedule_*')
    expect(taskPrompt).toContain('target: "new"')
    expect(taskPrompt).toContain('trigger_*')

    const personaIdx = taskAssembly.sections.findIndex(s => s.name === 'apsis:agent-persona')
    const userIdx = taskAssembly.sections.findIndex(s => s.name === 'apsis:user-profile')
    const modeIdx = taskAssembly.sections.findIndex(s => s.name === 'apsis:mode-guidance')
    expect(personaIdx).toBeGreaterThanOrEqual(0)
    expect(userIdx).toBeGreaterThan(personaIdx)
    expect(modeIdx).toBeGreaterThan(userIdx)

    // Creator mode with SOUL.md: orthogonal creator guidance preserved, boilerplate stripped
    const creatorAssembly = await ctx.systemPrompt.assemble({
      agent: customCreator.agent,
      scope: customCreator.agent,
    } as never)
    const creatorPrompt = renderPrompt(creatorAssembly)
    expect(creatorPrompt).toContain('I am Nova.')
    expect(creatorPrompt).toContain('<apsis-session-mode mode="creator">')
    expect(creatorPrompt).toContain('target: "new"')
    expect(creatorPrompt).toContain('apsis-doc')
    expect(creatorPrompt).toContain('dsh-doc')

    // Unknown custom preset, subagent, and group sessions omit apsis:mode-guidance
    for (const { agent } of [subagent, groupSession]) {
      const assembled = await ctx.systemPrompt.assemble({ agent, scope: agent } as never)
      expect(renderPrompt(assembled)).not.toContain('feedback-guidance')
    }
    expect(
      renderPrompt(
        await ctx.systemPrompt.assemble({
          agent: customUserPreset.agent,
          scope: customUserPreset.agent,
        } as never),
      ),
    ).not.toContain('<apsis-session-mode')
    expect(
      renderPrompt(
        await ctx.systemPrompt.assemble({
          agent: subagent.agent,
          scope: subagent.agent,
        } as never),
      ),
    ).not.toContain('<apsis-session-mode')
    expect(
      renderPrompt(
        await ctx.systemPrompt.assemble({
          agent: groupSession.agent,
          scope: groupSession.agent,
        } as never),
      ),
    ).not.toContain('<apsis-session-mode')

    // Custom deployment personaPrefix is NEVER stripped even when SOUL.md is active
    const customPrefixCtx = new Context()
    await mountSystemPromptDeps(customPrefixCtx)
    customPrefixCtx.plugin(SystemPrompt, {
      includeHarnessIdentity: false,
      personaPrefix: 'Custom deployment header for {{model}}.',
    })
    customPrefixCtx.plugin(AgentProfilePlugin, {
      dshHomeDir: dshHome,
      userHomeDir: root,
    })
    await new Promise(resolve => setTimeout(resolve, 40))
    customPrefixCtx.systemPrompt.variable('model', () => 'test-model')
    const customPrefixSession = createMockSessionAndAgent({
      id: 'sess-custom-prefix',
      cwd: root,
      presetId: 'apsis-task',
    })
    customPrefixCtx.provide('sessions', {
      get: (id: string) => (id === 'sess-custom-prefix' ? customPrefixSession.session : undefined),
      list: () => [customPrefixSession.session],
    } as never)
    await customPrefixCtx.apsisAgentProfile.bindSessionToAgent(
      customPrefixSession.session,
      'nova',
      { preservePreset: true },
    )
    const customPrefixPrompt = renderPrompt(
      await customPrefixCtx.systemPrompt.assemble({
        agent: customPrefixSession.agent,
        scope: customPrefixSession.agent,
      } as never),
    )
    expect(customPrefixPrompt).toContain('Custom deployment header for test-model.')
    expect(customPrefixPrompt).toContain('I am Nova.')

    // `complete: true` section takes precedence cleanly
    const disposeComplete = customPrefixCtx.systemPrompt.section({
      name: PERSONA_PREFIX_SECTION + ':override',
      order: 1,
      text: 'Complete prompt override only.',
      complete: true,
    })
    const completePrompt = renderPrompt(
      await customPrefixCtx.systemPrompt.assemble({
        agent: customPrefixSession.agent,
        scope: customPrefixSession.agent,
      } as never),
    )
    expect(completePrompt).toBe('Complete prompt override only.')
    disposeComplete()

    await customPrefixCtx.fiber.dispose()
    await ctx.fiber.dispose()
  })

  it('freezes apsis:mode-guidance durably, preserves legacy pre-5E-6 sessions, and inherits exact frozen bytes on fork', async () => {
    const root = makeTempDir()
    const dshHome = join(root, 'dsh')
    const ctx = new Context()
    await mountSystemPromptDeps(ctx)

    ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, personaPrefix: '' })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: dshHome, userHomeDir: root })
    await new Promise(resolve => setTimeout(resolve, 40))

    // 1. Brand-new session: updates before Turn 1, freezes on Turn 1
    const fresh = createMockSessionAndAgent({
      id: 'sess-fresh-mode',
      cwd: root,
      presetId: 'apsis-chat',
    })
    const sessionsMap = new Map<string, Session>([['sess-fresh-mode', fresh.session]])
    ctx.provide('sessions', {
      get: (id: string) => sessionsMap.get(id),
      list: () => [...sessionsMap.values()],
    } as never)

    expect(
      renderPrompt(await ctx.systemPrompt.assemble({ agent: fresh.agent } as never)),
    ).toContain('<apsis-session-mode mode="chat">')

    await ctx.apsisAgentProfile.selectSessionMode(fresh.session, 'task')
    expect(
      renderPrompt(await ctx.systemPrompt.assemble({ agent: fresh.agent } as never)),
    ).toContain('<apsis-session-mode mode="task">')

    fresh.startTurn(1)
    const turn1Prompt = renderPrompt(
      await ctx.systemPrompt.assemble({ agent: fresh.agent } as never),
    )
    expect(turn1Prompt).toContain('<apsis-session-mode mode="task">')
    const freezeEv = fresh.events.find(
      ev => pluginRecordOf(ev)?.type === 'plugin:apsis-agent-profile/frozen-mode-guidance',
    )
    expect(freezeEv).toBeDefined()
    expect(pluginRecordOf(freezeEv!)?.data).toMatchObject({
      version: MODE_GUIDANCE_VERSION,
      presetId: 'apsis-task',
      text: renderModeGuidancePrompt('apsis-task'),
    })

    // 2. Cold-resumed post-5E-6 session replays exact persisted bytes (simulating future prompt version bump)
    const coldResumed = createMockSessionAndAgent({
      id: 'sess-cold-v0',
      cwd: root,
      presetId: 'apsis-task',
    })
    appendPluginRecord(coldResumed.session, 'plugin:apsis-agent-profile/frozen-mode-guidance', {
      version: 0,
      presetId: 'apsis-task',
      sha256: 'abc',
      text: '<apsis-session-mode mode="task">\nPinned historical v0 text.\n</apsis-session-mode>',
      frozenAt: new Date().toISOString(),
    })
    coldResumed.startTurn(1)
    coldResumed.appendSystemMessage('prev sys')
    sessionsMap.set('sess-cold-v0', coldResumed.session)

    const coldPrompt = renderPrompt(
      await ctx.systemPrompt.assemble({ agent: coldResumed.agent } as never),
    )
    expect(coldPrompt).toContain('Pinned historical v0 text.')

    // Fork inherits exact pinned v0 text
    const forkedChild = createMockSessionAndAgent({
      id: 'sess-cold-fork',
      cwd: root,
      parentSession: 'sess-cold-v0',
      presetId: 'apsis-task',
    })
    sessionsMap.set('sess-cold-fork', forkedChild.session)
    const forkPrompt = renderPrompt(
      await ctx.systemPrompt.assemble({ agent: forkedChild.agent } as never),
    )
    expect(forkPrompt).toContain('Pinned historical v0 text.')

    // 3. Legacy pre-5E-6 session (already has system/message, no frozen-mode-guidance) freezes ""
    const legacy = createMockSessionAndAgent({
      id: 'sess-legacy',
      cwd: root,
      presetId: 'apsis-task',
    })
    legacy.startTurn(1)
    legacy.appendSystemMessage('Legacy system prompt before 5E-6.')
    sessionsMap.set('sess-legacy', legacy.session)

    const legacyPrompt = renderPrompt(
      await ctx.systemPrompt.assemble({ agent: legacy.agent } as never),
    )
    expect(legacyPrompt).not.toContain('<apsis-session-mode')

    const legacyFork = createMockSessionAndAgent({
      id: 'sess-legacy-fork',
      cwd: root,
      parentSession: 'sess-legacy',
      presetId: 'apsis-task',
    })
    sessionsMap.set('sess-legacy-fork', legacyFork.session)
    expect(
      renderPrompt(await ctx.systemPrompt.assemble({ agent: legacyFork.agent } as never)),
    ).not.toContain('<apsis-session-mode')

    await ctx.fiber.dispose()
  })

  it('filters sandbox:policy/approval:policy on foreground apsis-chat and filters/trims ui:deliverable-file-references by step-visible tools even without SOUL.md', async () => {
    const root = makeTempDir()
    const dshHome = join(root, 'dsh')
    const ctx = new Context()
    await mountSystemPromptDeps(ctx)

    ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, personaPrefix: '' })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: dshHome, userHomeDir: root })
    await new Promise(resolve => setTimeout(resolve, 40))

    // Register runtime contexts and deliverable-file-references matching upstream DSH names
    ctx.systemPrompt.context({
      name: 'working-directory:current',
      order: 100,
      text: 'Current working directory: /tmp',
      required: true,
    })
    ctx.systemPrompt.context({
      name: 'sandbox:policy',
      order: 110,
      text: 'Sandbox mode: danger-full-access',
    })
    ctx.systemPrompt.context({
      name: 'approval:policy',
      order: 115,
      text: 'Approval policy: never',
    })
    ctx.systemPrompt.context({
      name: 'subagent:delegation',
      order: 120,
      text: 'Subagent delegation guidance.',
    })
    ctx.systemPrompt.section({
      name: 'ui:deliverable-file-references',
      order: 9000,
      text:
        'Prefer showing the primary results within your final response alongside a brief explanation. ' +
        'Do not call present just to list edited source files. ' +
        'Use present to publish complete deliverables. ' +
        'Hosts that support file cards can show the presented file with preview and open actions. ' +
        'Avoid repeating results already shown inline unless the separate card adds useful access. ' +
        'Outside commands, link every mention of an existing file with #L24.',
    })

    const chatAgent = createMockSessionAndAgent({
      id: 'sess-chat-clean',
      cwd: root,
      presetId: 'apsis-chat',
    })
    const taskReadOnlyAgent = createMockSessionAndAgent({
      id: 'sess-task-read-only',
      cwd: root,
      presetId: 'apsis-task',
    })
    const taskFullAgent = createMockSessionAndAgent({
      id: 'sess-task-full',
      cwd: root,
      presetId: 'apsis-task',
    })
    const subChatAgent = createMockSessionAndAgent({
      id: 'sess-sub-chat',
      cwd: root,
      origin: 'subagent',
      presetId: 'apsis-chat',
    })

    const visibleToolsByScope = new Map<unknown, ReadonlySet<string>>([
      [chatAgent.agent, new Set(['web_search', 'ask_user_question'])],
      [subChatAgent.agent, new Set(['web_search'])],
      [taskReadOnlyAgent.agent, new Set(['read', 'grep'])],
      [taskFullAgent.agent, new Set(['read', 'present', 'grep'])],
    ])
    ctx.provide('tools', {
      get: (name: string, scope?: unknown) => {
        const set = visibleToolsByScope.get(scope)
        return set?.has(name) ? { name } : undefined
      },
    } as never)

    // 1. Foreground apsis-chat (no SOUL.md!): drops sandbox:policy, approval:policy, and ui:deliverable-file-references
    const chatAssembly = await ctx.systemPrompt.assemble({
      agent: chatAgent.agent,
      scope: chatAgent.agent,
    } as never)
    const chatContextNames = renderContextSections(chatAssembly).map(c => c.name)
    expect(chatContextNames).toContain('working-directory:current')
    expect(chatContextNames).not.toContain('sandbox:policy')
    expect(chatContextNames).not.toContain('approval:policy')
    expect(chatAssembly.sections.some(s => s.name === 'ui:deliverable-file-references')).toBe(false)

    // 2. Subagent on apsis-chat keeps subagent:delegation, still drops inapplicable deliverable-file-references
    const subAssembly = await ctx.systemPrompt.assemble({
      agent: subChatAgent.agent,
      scope: subChatAgent.agent,
    } as never)
    expect(renderContextSections(subAssembly).map(c => c.name)).toContain('subagent:delegation')
    expect(subAssembly.sections.some(s => s.name === 'ui:deliverable-file-references')).toBe(false)

    // 3. Task with `read` only (no `present`): keeps line-link guidance, trims `present` sentences
    const readOnlyAssembly = await ctx.systemPrompt.assemble({
      agent: taskReadOnlyAgent.agent,
      scope: taskReadOnlyAgent.agent,
    } as never)
    const readOnlyDeliv = readOnlyAssembly.sections.find(
      s => s.name === 'ui:deliverable-file-references',
    )
    expect(readOnlyDeliv).toBeDefined()
    expect(readOnlyDeliv?.text).toContain('#L24')
    expect(readOnlyDeliv?.text).not.toContain('present')
    expect(renderContextSections(readOnlyAssembly).map(c => c.name)).toEqual(
      expect.arrayContaining(['sandbox:policy', 'approval:policy']),
    )

    // 4. Task with `read` + `present` (and verifying `toolStep` override is honored):
    const fullAssembly = await ctx.systemPrompt.assemble({
      agent: taskFullAgent.agent,
      scope: taskFullAgent.agent,
    } as never)
    const fullDeliv = fullAssembly.sections.find(s => s.name === 'ui:deliverable-file-references')
    expect(fullDeliv?.text).toContain('Use present to publish')
    expect(fullDeliv?.text).toContain('#L24')

    const restrictedStepAssembly = await ctx.systemPrompt.assemble({
      agent: taskFullAgent.agent,
      scope: taskFullAgent.agent,
      toolStep: { agent: taskFullAgent.agent, declarations: [{ name: 'read' }] },
    } as never)
    const restrictedDeliv = restrictedStepAssembly.sections.find(
      s => s.name === 'ui:deliverable-file-references',
    )
    expect(restrictedDeliv?.text).toContain('#L24')
    expect(restrictedDeliv?.text).not.toContain('present')

    await ctx.fiber.dispose()
  })

  it('strips inherited <apsis-session-mode>, <user-profile>, and /btw notices on forked subagents without touching parent', async () => {
    const root = makeTempDir()
    const dshHome = join(root, 'dsh')
    const ctx = new Context()
    await mountSystemPromptDeps(ctx)

    ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, personaPrefix: '' })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: dshHome, userHomeDir: root })
    await new Promise(resolve => setTimeout(resolve, 40))

    const parent = createMockSessionAndAgent({
      id: 'sess-parent-fork',
      cwd: root,
      presetId: 'apsis-task',
    })
    const inheritedSys = [
      'Base prompt.',
      '<user-profile>\nName: Owner\n</user-profile>',
      renderModeGuidancePrompt('apsis-task'),
      'Tool guidance.',
    ].join('\n\n')
    parent.appendSystemMessage(inheritedSys)

    const sub = createMockSessionAndAgent({
      id: 'sess-child-sub',
      cwd: root,
      origin: 'subagent',
      parentSession: 'sess-parent-fork',
      presetId: 'apsis-task',
    })
    sub.appendSystemMessage(inheritedSys)

    const sessionsMap = new Map<string, Session>([
      ['sess-parent-fork', parent.session],
      ['sess-child-sub', sub.session],
    ])
    ctx.provide('sessions', {
      get: (id: string) => sessionsMap.get(id),
      list: () => [...sessionsMap.values()],
    } as never)

    // 1) agent/pre-step strips both <user-profile> and <apsis-session-mode> from subagent surface
    const preDecision = await ctx.waterfall(
      'agent/pre-step' as never,
      { agent: sub.agent, turn: 1, step: 1, messages: [] } as never,
      async () => ({ kind: 'enter', messages: [] }),
    )
    expect((preDecision as { startsRequestSeries?: boolean }).startsRequestSeries).toBe(true)
    const subTexts = sub.deriveSystemTexts().join('\n')
    expect(subTexts).toContain('Base prompt.')
    expect(subTexts).toContain('Tool guidance.')
    expect(subTexts).not.toContain('<user-profile>')
    expect(subTexts).not.toContain('<apsis-session-mode')
    // Parent untouched
    expect(parent.deriveSystemTexts().join('\n')).toContain('<apsis-session-mode mode="task">')

    // 2) Defense-in-depth llm/stream guard strips <apsis-session-mode> & /btw user notices (frozen options)
    let capturedOptions: GenerateOptions | undefined
    ctx.provide('llm', {
      stream(opts: GenerateOptions) {
        return ctx.waterfall('llm/stream' as never, opts as never, () => {
          capturedOptions = opts
          return 'stream-ok'
        })
      },
    } as never)

    const frozenReq = Object.freeze({
      sessionId: 'sess-child-sub',
      system: inheritedSys,
      messages: [
        createSystemMessage(inheritedSys),
        createUserMessage({
          content: [{ type: 'text', text: '<apsis-btw-branch>Side</apsis-btw-branch>' }],
          source: { kind: 'apsis:btw-context', form: 'notice', summary: 'Side' } as never,
        }),
        createUserMessage({
          content: [{ type: 'text', text: 'Real delegated prompt' }],
          source: { kind: 'user' },
        }),
      ],
    }) as unknown as GenerateOptions

    const streamRes = await (ctx.get('llm') as { stream(o: GenerateOptions): unknown }).stream(
      frozenReq,
    )
    expect(streamRes).toBe('stream-ok')
    expect(capturedOptions?.system).not.toContain('<apsis-session-mode')
    expect(capturedOptions?.system).not.toContain('<user-profile>')
    expect(capturedOptions?.messages).toHaveLength(2)
    expect(
      capturedOptions?.messages?.some(
        m => (m.source as { kind?: string } | undefined)?.kind === 'apsis:btw-context',
      ),
    ).toBe(false)
    const sysMsgText = capturedOptions?.messages?.[0]?.content
      ?.filter(b => b.type === 'text')
      .map(b => b.text)
      .join('\n')
    expect(sysMsgText).not.toContain('<apsis-session-mode')

    // 3) Partially non-writable GenerateOptions (read-only `messages` prop) MUST clone/re-dispatch cleanly
    const partialReadonlyReq: Record<string, unknown> = {
      sessionId: 'sess-child-sub',
      system: 'Clean subagent system',
    }
    Object.defineProperty(partialReadonlyReq, 'messages', {
      value: [
        createUserMessage({
          content: [{ type: 'text', text: '<apsis-btw-branch>Side</apsis-btw-branch>' }],
          source: { kind: 'apsis:btw-context', form: 'notice', summary: 'Side' } as never,
        }),
        createUserMessage({
          content: [{ type: 'text', text: 'Delegated work' }],
          source: { kind: 'user' },
        }),
      ],
      writable: false,
      enumerable: true,
      configurable: false,
    })
    capturedOptions = undefined
    const roRes = await (ctx.get('llm') as { stream(o: GenerateOptions): unknown }).stream(
      partialReadonlyReq as unknown as GenerateOptions,
    )
    expect(roRes).toBe('stream-ok')
    expect(capturedOptions?.messages).toHaveLength(1)

    await ctx.fiber.dispose()
  })

  it('uses generalized Task Mode, language-neutral wording, and preserves latest compacted checkpoint in task handoff', async () => {
    let capturedSystem = ''
    let capturedPrompt = ''
    const fakeCtx = {
      get(key: string) {
        if (key !== 'apsisCoreInfra') return undefined
        return {
          resolveModelSlot: () => ({ provider: 'mock', model: 'mock-fast' }),
          invokeAuxiliaryModel: async (req: { system: string; prompt: string }) => {
            capturedSystem = req.system
            capturedPrompt = req.prompt
            return { text: '- Continue CSV export task' }
          },
        }
      },
    } as unknown as Context

    const out = await summarizeSessionForTaskHandoff({
      ctx: fakeCtx,
      agentId: 'default',
      messages: [
        createUserMessage({
          content: [
            {
              type: 'text',
              text: '<compacted-summary>## Key Facts\n- Deliverable must be exported as UTF-8 CSV.</compacted-summary>',
            },
          ],
          source: { kind: 'compact-checkpoint', compactionId: 'c-1' } as never,
        }),
        createUserMessage({
          content: [{ type: 'text', text: 'Please proceed.' }],
          source: { kind: 'user' },
        }),
      ],
    })
    expect(out).toBe('- Continue CSV export task')
    expect(capturedSystem).toContain('Task Mode session')
    expect(capturedSystem).not.toContain('Task Mode coding session')
    expect(capturedSystem).toContain('same language and script')
    expect(capturedSystem).toContain('never translate')
    expect(capturedPrompt).toContain('Prior Context (Compacted)')
    expect(capturedPrompt).toContain('Deliverable must be exported as UTF-8 CSV.')
    expect(capturedPrompt).toContain('Please proceed.')
  })
})
