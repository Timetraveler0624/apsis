import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  LlmAdapter,
  LlmRuntime,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import {
  createTestSession,
  PersistedSessionDataService,
  pluginRecordOf,
  SessionStore,
} from './_dsh-session-helper.js'
import CoreInfraPlugin from '@apsis-ai/core-infra'
import AgentProfilePlugin, { AGENT_PROFILE_USER_AVATARS_PATH } from '@apsis-ai/agent-profile'
import GroupChatPlugin, {
  GROUP_CHAT_ACTIONS_PATH,
  GROUP_CHAT_SNAPSHOT_PATH,
  buildGroupStageInstructions,
  projectMessagesForSpeaker,
  type GroupMemberInfo,
  type GroupSessionView,
  type ProjectedSpeakerRequest,
} from '../src/index.js'

const tempDirs: string[] = []
let savedDshHome: string | undefined

function makeTempDir(prefix = 'apsis-group-up-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makePngBytes(extra = 16): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(extra, 0x42),
  ])
}

class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(
    private readonly replyFn: (options: GenerateOptions, idx: number) => string = (_o, idx) =>
      `Reply #${String(idx + 1)}`,
  ) {
    super()
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const idx = this.requests.length
    this.requests.push(options)
    const text = this.replyFn(options, idx)
    yield { type: 'text-delta', text }
    yield {
      type: 'finish',
      reason: { kind: 'stop' },
      usage: { inputTokens: 60, outputTokens: 15 },
    }
  }
}

interface TestRoute {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly handler: (req: IncomingMessage, res: ServerResponse) => void
}

async function createGroupHarness(options?: {
  readonly dshHome?: string
  readonly humanDisplayName?: string
  readonly replyFn?: (options: GenerateOptions, idx: number) => string
}) {
  const root = makeTempDir('apsis-group-up-harness-')
  const dshHome = options?.dshHome ?? join(root, 'dsh')
  const userHome = join(root, 'home')
  const token = 'lounge-persona-token'

  const exact = new Map<string, TestRoute>()
  const prefixes = new Map<string, TestRoute>()
  const matchRoute = (pathname: string): TestRoute | undefined => {
    const direct = exact.get(pathname)
    if (direct) return direct
    let best: TestRoute | undefined
    for (const [prefix, route] of prefixes) {
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue
      if (!best || prefix.length > best.path.length) best = route
    }
    return best
  }

  const httpServer = createServer((req, res) => {
    const rawUrl = req.url ?? '/'
    const qIdx = rawUrl.indexOf('?')
    const rawPathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
    const route = matchRoute(rawPathname)
    if (!route) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'Not found' }))
      return
    }
    route.handler(req, res)
  })
  await new Promise<void>(r => httpServer.listen(0, '127.0.0.1', r))
  const port = (httpServer.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${String(port)}`

  const ctx = new Context()
  ctx.plugin(SessionStore)
  ctx.plugin(PersistedSessionDataService)
  ctx.plugin(LlmRuntime)
  ctx.provide('connection', {
    requestRejection(req: IncomingMessage) {
      return req.headers['x-apsis-token'] === token ? undefined : 401
    },
  } as never)
  ctx.provide('webServer', {
    register(spec: TestRoute) {
      const table = spec.kind === 'prefix' ? prefixes : exact
      table.set(spec.path, spec)
      return () => {
        table.delete(spec.path)
      }
    },
  } as never)
  ctx.plugin(CoreInfraPlugin, { storageDir: join(dshHome, 'storages') })
  ctx.plugin(AgentProfilePlugin, { dshHomeDir: dshHome, userHomeDir: userHome })
  ctx.plugin(GroupChatPlugin, {
    humanDisplayName: options?.humanDisplayName ?? 'User',
    enablePerTurnMemoryRecall: false,
  })
  await new Promise(r => setTimeout(r, 60))

  const adapter = new ScriptedAdapter(options?.replyFn)
  ctx.llm.registerAdapter(['mock'], adapter)

  ctx.apsisAgentProfile.createProfile({
    agentId: 'liora',
    displayName: 'Liora',
    bio: 'Visual designer & systems companion',
    primaryModel: { provider: 'mock', model: 'm1' },
    initialPersonaContent: 'You are Liora.',
  })
  ctx.apsisAgentProfile.createProfile({
    agentId: 'clair',
    displayName: 'Clair',
    bio: 'Formal logic & architecture reviewer',
    primaryModel: { provider: 'mock', model: 'm1' },
    initialPersonaContent: 'You are Clair.',
  })

  const capturedSpeakerRequests: Array<{
    readonly sessionId: string
    readonly speaker: GroupMemberInfo
    readonly request: ProjectedSpeakerRequest
  }> = []
  const unsubObs = ctx.apsisGroupChat.onSpeakerRequest(info => {
    capturedSpeakerRequests.push({
      sessionId: info.sessionId,
      speaker: info.speaker,
      request: info.request,
    })
  })

  return {
    root,
    dshHome,
    ctx,
    adapter,
    token,
    baseUrl,
    capturedSpeakerRequests,
    async postGroupAction<R = unknown>(body: unknown): Promise<{ status: number; json: { ok: boolean; result?: R; error?: string; code?: string } }> {
      const resp = await fetch(`${baseUrl}${GROUP_CHAT_ACTIONS_PATH}`, {
        method: 'POST',
        headers: {
          'x-apsis-token': token,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      const json = (await resp.json()) as { ok: boolean; result?: R; error?: string; code?: string }
      return { status: resp.status, json }
    },
    async getGroupSnapshot() {
      const resp = await fetch(`${baseUrl}${GROUP_CHAT_SNAPSHOT_PATH}`, {
        headers: { 'x-apsis-token': token },
      })
      return (await resp.json()) as { groups: GroupSessionView[] }
    },
    async close() {
      unsubObs()
      await ctx.fiber.dispose()
      await new Promise<void>(r => httpServer.close(() => r()))
    },
  }
}

beforeEach(() => {
  savedDshHome = process.env['DSH_HOME']
  process.env['DSH_HOME'] = makeTempDir('apsis-group-up-dsh-')
})

afterEach(() => {
  if (savedDshHome === undefined) {
    delete process.env['DSH_HOME']
  } else {
    process.env['DSH_HOME'] = savedDshHome
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore Windows cleanup contention
    }
  }
})

describe('Multi-Set User Personas Lounge Integration (@apsis-ai/group-chat)', () => {
  it('1. Global default persona inheritance, live reactive sync on switch/edit, and non-hidden room participant bio display', async () => {
    const h = await createGroupHarness({ humanDisplayName: 'FallbackUser' })
    try {
      // Create room with NO userPersonaId override and NO global active persona
      const room = await h.ctx.apsisGroupChat.createGroupSession({
        title: 'Design Lounge',
        memberAgentIds: ['liora', 'clair'],
        routingMode: 'mention_and_judge',
      })
      expect(room.effectiveHumanDisplayName).toBe('FallbackUser')
      expect(room.effectiveHumanBio).toBeUndefined()
      expect(room.effectiveHumanAvatar).toBeUndefined()
      expect(room.resolvedUserPersonaId).toBeNull()
      expect(room.userPersonaMissing).toBe(false)

      // Create & activate global user persona with avatar + bio
      h.ctx.apsisAgentProfile.createUserPersona({
        personaId: 'founder',
        displayName: 'Tuanzi',
        bio: 'Product architect & nocturnal builder',
      })
      const av = h.ctx.apsisAgentProfile.uploadUserAvatar({
        personaId: 'founder',
        mimeType: 'image/png',
        dataBase64: makePngBytes().toString('base64'),
      })
      expect(av.avatar).toContain(`${AGENT_PROFILE_USER_AVATARS_PATH}/founder/`)

      let groupSnapNotified = false
      const unsubGroups = h.ctx.apsisGroupChat.subscribe(snap => {
        const g = snap.groups.find(x => x.sessionId === room.sessionId)
        if (g?.resolvedUserPersonaId === 'founder') {
          groupSnapNotified = true
        }
      })

      h.ctx.apsisAgentProfile.setActiveUserPersona('founder')
      unsubGroups()

      expect(groupSnapNotified).toBe(true)
      const updatedView = h.ctx.apsisGroupChat.getGroup(room.sessionId)!
      expect(updatedView.effectiveHumanDisplayName).toBe('Tuanzi')
      expect(updatedView.effectiveHumanBio).toBe('Product architect & nocturnal builder')
      expect(updatedView.effectiveHumanAvatar).toBe(av.avatar)
      expect(updatedView.resolvedUserPersonaId).toBe('founder')
      expect(updatedView.userPersonaMissing).toBe(false)

      // Send a message -> judge router AND speaker projection see Tuanzi + bio in regular (non-hidden) group room!
      const judgePrompts: string[] = []
      await h.ctx.apsisGroupChat.sendGroupMessage(room.sessionId, 'Hi team!', {
        customJudgeInvoker: async input => {
          judgePrompts.push(input.prompt)
          return '{"speakers":["liora"]}'
        },
      })

      expect(h.capturedSpeakerRequests.length).toBe(1)
      const req = h.capturedSpeakerRequests[0]!.request
      expect(req.system).toContain('human user (Tuanzi)')
      expect(req.system).toContain('- Tuanzi — Product architect & nocturnal builder')
      expect(req.system).toContain('- Liora (@liora) (YOU) — Visual designer & systems companion')
      const joinedUserText = req.messages
        .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
        .join('\n')
      expect(joinedUserText).toContain('[Tuanzi]: Hi team!')
      expect(judgePrompts.some(p => p.includes('[Tuanzi]: Hi team!'))).toBe(true)
    } finally {
      await h.close()
    }
  })

  it('2. Per-room userPersonaId & humanBio override, clearing back to global default via null over HTTP, and persistence across unrelated updates', async () => {
    const h = await createGroupHarness({ humanDisplayName: 'DefaultUser' })
    try {
      h.ctx.apsisAgentProfile.createUserPersona({
        personaId: 'global-me',
        displayName: 'Global Me',
        bio: 'Global persona bio',
      })
      h.ctx.apsisAgentProfile.createUserPersona({
        personaId: 'work-me',
        displayName: 'Work Me',
        bio: 'Work persona bio',
      })
      h.ctx.apsisAgentProfile.setActiveUserPersona('global-me')

      // Create room over HTTP with explicit per-room userPersonaId + humanBio override
      const createRes = await h.postGroupAction<GroupSessionView>({
        action: 'create_group',
        title: 'Work Sync',
        memberAgentIds: ['liora', 'clair'],
        routingMode: 'mention_only',
        userPersonaId: 'work-me',
        humanBio: 'Custom room bio override',
      })
      expect(createRes.status).toBe(200)
      const created = createRes.json.result!
      expect(created.userPersonaId).toBe('work-me')
      expect(created.humanBio).toBe('Custom room bio override')
      expect(created.effectiveHumanDisplayName).toBe('Work Me')
      expect(created.effectiveHumanBio).toBe('Custom room bio override')
      expect(created.resolvedUserPersonaId).toBe('work-me')
      expect(created.userPersonaMissing).toBe(false)

      // Clear ONLY humanBio via null -> falls back to work-me's persona bio
      const clearBioRes = await h.postGroupAction<GroupSessionView>({
        action: 'update_roster',
        sessionId: created.sessionId,
        humanBio: null,
      })
      expect(clearBioRes.status).toBe(200)
      expect(clearBioRes.json.result!.humanBio).toBeUndefined()
      expect(clearBioRes.json.result!.effectiveHumanDisplayName).toBe('Work Me')
      expect(clearBioRes.json.result!.effectiveHumanBio).toBe('Work persona bio')
      expect(clearBioRes.json.result!.resolvedUserPersonaId).toBe('work-me')

      // Clear userPersonaId via null -> inherits global default persona!
      const clearPersonaRes = await h.postGroupAction<GroupSessionView>({
        action: 'update_roster',
        sessionId: created.sessionId,
        userPersonaId: null,
      })
      expect(clearPersonaRes.status).toBe(200)
      expect(clearPersonaRes.json.result!.userPersonaId).toBeUndefined()
      expect(clearPersonaRes.json.result!.effectiveHumanDisplayName).toBe('Global Me')
      expect(clearPersonaRes.json.result!.effectiveHumanBio).toBe('Global persona bio')
      expect(clearPersonaRes.json.result!.resolvedUserPersonaId).toBe('global-me')

      // Subsequent unrelated title update must NOT resurrect previously cleared userPersonaId!
      const titleRes = await h.postGroupAction<GroupSessionView>({
        action: 'update_roster',
        sessionId: created.sessionId,
        title: 'Renamed Work Sync',
      })
      expect(titleRes.status).toBe(200)
      expect(titleRes.json.result!.userPersonaId).toBeUndefined()
      expect(titleRes.json.result!.effectiveHumanDisplayName).toBe('Global Me')

      // Verify persisted event log records the cleared overrides cleanly on every roster-updated envelope
      const session = h.ctx.sessions.get(created.sessionId as never)!
      const rosterUpdatedRecs = session
        .snapshotEvents()
        .map(pluginRecordOf)
        .filter(rec => rec?.type === 'plugin:apsis-group-chat/roster-updated')
      expect(rosterUpdatedRecs.length).toBe(3)
      expect(rosterUpdatedRecs[2]?.data).toMatchObject({
        title: 'Renamed Work Sync',
        humanBio: '',
        userPersonaId: '',
      })

      // Sending a message uses inherited Global Me
      await h.ctx.apsisGroupChat.sendGroupMessage(created.sessionId, '@liora Check identity')
      expect(h.capturedSpeakerRequests[0]!.request.system).toContain('- Global Me — Global persona bio')
    } finally {
      await h.close()
    }
  })

  it('3. Deleted user persona triggers graceful fallback (userPersonaMissing: true) with zero crash during view & turn execution', async () => {
    const h = await createGroupHarness({ humanDisplayName: 'SafeFallback' })
    try {
      h.ctx.apsisAgentProfile.createUserPersona({
        personaId: 'ephemeral',
        displayName: 'Ephemeral Persona',
        bio: 'Temporary identity',
      })

      const room = await h.ctx.apsisGroupChat.createGroupSession({
        title: 'Fallback Room',
        memberAgentIds: ['liora', 'clair'],
        routingMode: 'mention_only',
        userPersonaId: 'ephemeral',
      })
      expect(room.effectiveHumanDisplayName).toBe('Ephemeral Persona')
      expect(room.userPersonaMissing).toBe(false)

      // Delete the bound persona
      h.ctx.apsisAgentProfile.deleteUserPersona('ephemeral')

      const afterDelete = h.ctx.apsisGroupChat.getGroup(room.sessionId)!
      expect(afterDelete.userPersonaId).toBe('ephemeral')
      expect(afterDelete.effectiveHumanDisplayName).toBe('SafeFallback')
      expect(afterDelete.effectiveHumanBio).toBeUndefined()
      expect(afterDelete.effectiveHumanAvatar).toBeUndefined()
      expect(afterDelete.resolvedUserPersonaId).toBeNull()
      expect(afterDelete.userPersonaMissing).toBe(true)

      // Sending a turn still succeeds cleanly using fallback displayName!
      const res = await h.ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '@liora Still works?')
      expect(res.spokenAgentIds).toEqual(['liora'])
      expect(h.capturedSpeakerRequests[0]!.request.system).toContain('human user (SafeFallback)')
    } finally {
      await h.close()
    }
  })

  it('4. hideHumanIdentity equal-peer card symmetry (bio present vs bio absent) and non-hidden bio display', async () => {
    const roster: GroupMemberInfo[] = [
      { agentId: 'liora', displayName: 'Liora', bio: 'AI Designer Bio', accentColor: '#6E8EF5' },
      { agentId: 'clair', displayName: 'Clair', bio: 'AI Reviewer Bio', accentColor: '#D98A6C' },
    ]

    // Pure stage instructions: hideHumanIdentity === false WITH bio vs WITHOUT bio
    const regularWithBio = buildGroupStageInstructions(roster[0]!, roster, 'Alex', {
      hideHumanIdentity: false,
      humanBio: 'Night owl engineer',
    })
    expect(regularWithBio).toContain('- Alex — Night owl engineer')
    expect(regularWithBio).toContain('- Liora (@liora) (YOU) — AI Designer Bio')

    const regularNoBio = buildGroupStageInstructions(roster[0]!, roster, 'Alex', {
      hideHumanIdentity: false,
      humanBio: '',
    })
    expect(regularNoBio).toContain('- Alex\n')
    expect(regularNoBio).not.toContain('- Alex —')

    // End-to-end hideHumanIdentity === true with resolved User Persona bio vs bio-less User Persona
    const h = await createGroupHarness({ humanDisplayName: 'User' })
    try {
      h.ctx.apsisAgentProfile.createUserPersona({
        personaId: 'with-bio',
        displayName: 'Morgan',
        bio: 'Acoustic guitarist',
      })
      h.ctx.apsisAgentProfile.createUserPersona({
        personaId: 'no-bio',
        displayName: 'Sam',
        bio: '',
      })

      const hiddenWithBioRoom = await h.ctx.apsisGroupChat.createGroupSession({
        title: 'Symmetric Bio Room',
        memberAgentIds: ['liora', 'clair'],
        routingMode: 'mention_only',
        hideHumanIdentity: true,
        userPersonaId: 'with-bio',
      })
      await h.ctx.apsisGroupChat.sendGroupMessage(hiddenWithBioRoom.sessionId, '@liora Hello peers!')

      const sysWithBio = h.capturedSpeakerRequests[0]!.request.system
      expect(sysWithBio).toContain('- Morgan — Acoustic guitarist')
      expect(sysWithBio).toContain('- Liora (YOU) — Visual designer & systems companion')
      expect(sysWithBio).toContain('- Clair — Formal logic & architecture reviewer')
      expect(sysWithBio).not.toContain('(@liora)')
      expect(sysWithBio).not.toContain('human user')

      // Switch room to bio-less user persona -> BOTH human and AI bios omitted for equal symmetry!
      h.ctx.apsisGroupChat.updateGroupRoster(hiddenWithBioRoom.sessionId, {
        userPersonaId: 'no-bio',
      })
      await h.ctx.apsisGroupChat.sendGroupMessage(hiddenWithBioRoom.sessionId, '@clair Thoughts?')

      const sysNoBio = h.capturedSpeakerRequests[1]!.request.system
      expect(sysNoBio).toContain('- Sam')
      expect(sysNoBio).not.toContain('Visual designer & systems companion')
      expect(sysNoBio).not.toContain('Formal logic & architecture reviewer')
      expect(sysNoBio).not.toContain('(@clair)')
    } finally {
      await h.close()
    }
  })

  it('5. Compaction participant naming uses resolved User Persona displayName in manual compactGroupSession AND llm/stream compaction guard', async () => {
    const h = await createGroupHarness({ humanDisplayName: 'ConfigFallback' })
    try {
      h.ctx.apsisAgentProfile.createUserPersona({
        personaId: 'captain',
        displayName: 'Captain Nova',
        bio: 'Starship navigator',
      })
      h.ctx.apsisAgentProfile.setActiveUserPersona('captain')

      const room = await h.ctx.apsisGroupChat.createGroupSession({
        title: 'Bridge Compaction',
        memberAgentIds: ['liora', 'clair'],
        routingMode: 'mention_only',
      })

      await h.ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '@liora Plot course to Vega.')
      await h.ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '@clair Confirm fuel reserves.')
      await h.ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '@liora Engage warp.')

      // 1) Manual compactGroupSession
      let capturedCompactSystem = ''
      let capturedCompactPrompt = ''
      const compactRes = await h.ctx.apsisGroupChat.compactGroupSession(room.sessionId, {
        keepRecentMessages: 1,
        customSummarize: async input => {
          capturedCompactSystem = input.system
          capturedCompactPrompt = input.prompt
          return '<summary>\n- Captain Nova coordinated the Vega course with Liora (@liora) and Clair (@clair).\n</summary>'
        },
      })
      expect(compactRes.compacted).toBe(true)
      expect(capturedCompactSystem).toContain('Captain Nova')
      expect(capturedCompactSystem).not.toContain('ConfigFallback')
      expect(capturedCompactPrompt).toContain('[Captain Nova]: @liora Plot course to Vega.')
      expect(capturedCompactPrompt).not.toContain('[ConfigFallback]:')

      // 2) Host `llm/stream` side-channel compaction guard
      const streamOpts: GenerateOptions = {
        provider: 'mock',
        model: 'm1',
        sessionId: room.sessionId as never,
        purpose: 'compaction',
        messages: [
          createUserMessage({
            content: [{ type: 'text', text: 'Direct side-channel message' }],
            source: { kind: 'user' },
          }),
        ],
      }
      const stream = h.ctx.llm.stream(streamOpts)
      for await (const _chunk of stream) {
        // drain
      }
      const serialized = JSON.stringify(streamOpts)
      expect(serialized).toContain('Captain Nova')
      expect(serialized).not.toContain('ConfigFallback')
    } finally {
      await h.close()
    }
  })

  it('6. projectMessagesForSpeaker shows humanBio in non-hidden rooms cleanly', () => {
    const roster: GroupMemberInfo[] = [
      { agentId: 'liora', displayName: 'Liora', bio: 'Designer', accentColor: '#6E8EF5' },
    ]
    const projected = projectMessagesForSpeaker({
      speaker: { agentId: 'liora', displayName: 'Liora', provider: 'mock', model: 'm1' },
      roster,
      speakerPersonaPrompt: 'You are Liora.',
      historyMessages: [
        createUserMessage({ content: [{ type: 'text', text: 'Hi!' }], source: { kind: 'user' } }),
      ],
      speakerByMessageId: new Map(),
      humanDisplayName: 'Kai',
      humanBio: 'Tea enthusiast',
      hideHumanIdentity: false,
    })
    expect(projected.system).toContain('- Kai — Tea enthusiast')
    expect(projected.system).toContain('human user (Kai)')
  })

  it('7. P1-14: Switching user personas preserves historical per-message human attribution across projection, router, timeline, compaction, and cold reload', async () => {
    const h = await createGroupHarness({ humanDisplayName: 'LegacyFallback' })
    try {
      h.ctx.apsisAgentProfile.createUserPersona({
        personaId: 'persona-a',
        displayName: 'Alice (Day)',
        bio: 'Morning planner',
      })
      h.ctx.apsisAgentProfile.createUserPersona({
        personaId: 'persona-b',
        displayName: 'Bob (Night)',
        bio: 'Midnight debugger',
      })
      h.ctx.apsisAgentProfile.setActiveUserPersona('persona-a')

      const room = await h.ctx.apsisGroupChat.createGroupSession({
        title: 'Persona Switch Lounge',
        memberAgentIds: ['liora', 'clair'],
        routingMode: 'mention_and_judge',
      })

      // Turn 1 sent as Persona A
      const judgePrompts: string[] = []
      await h.ctx.apsisGroupChat.sendGroupMessage(room.sessionId, 'Turn one from Alice.', {
        customJudgeInvoker: async input => {
          judgePrompts.push(input.prompt)
          return '{"speakers":["liora"]}'
        },
      })

      // Switch room (and global) to Persona B
      h.ctx.apsisAgentProfile.setActiveUserPersona('persona-b')
      h.ctx.apsisGroupChat.updateGroupRoster(room.sessionId, { userPersonaId: 'persona-b' })

      // Turn 2 sent as Persona B
      await h.ctx.apsisGroupChat.sendGroupMessage(room.sessionId, 'Turn two from Bob.', {
        customJudgeInvoker: async input => {
          judgePrompts.push(input.prompt)
          return '{"speakers":["clair"]}'
        },
      })

      // 1) Verify durable ignorable `plugin:apsis-group-chat/human-speaker` events
      const liveSession = h.ctx.sessions.get(room.sessionId as never)!
      const humanSpeakerRecs = liveSession
        .snapshotEvents()
        .map(pluginRecordOf)
        .filter(r => r?.type === 'plugin:apsis-group-chat/human-speaker')
      expect(humanSpeakerRecs.length).toBe(2)
      expect(humanSpeakerRecs[0]?.data).toMatchObject({
        displayName: 'Alice (Day)',
        personaId: 'persona-a',
      })
      expect(humanSpeakerRecs[1]?.data).toMatchObject({
        displayName: 'Bob (Night)',
        personaId: 'persona-b',
      })

      // 2) Turn 2 projection MUST attribute Turn 1 to Alice (Day) and Turn 2 to Bob (Night)
      expect(h.capturedSpeakerRequests.length).toBe(2)
      const turn2Req = h.capturedSpeakerRequests[1]!.request
      expect(turn2Req.system).toContain('Alice (Day)')
      const turn2ProjectedText = turn2Req.messages
        .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
        .join('\n')
      expect(turn2ProjectedText).toContain('[Alice (Day)]: Turn one from Alice.')
      expect(turn2ProjectedText).toContain('[Bob (Night)]: Turn two from Bob.')
      expect(turn2ProjectedText).not.toContain('[Bob (Night)]: Turn one from Alice.')

      // Judge router transcript on Turn 2 ALSO preserves historical attribution
      const lastJudgePrompt = judgePrompts.at(-1) ?? ''
      expect(lastJudgePrompt).toContain('[Alice (Day)]: Turn one from Alice.')
      expect(lastJudgePrompt).toContain('[Bob (Night)]: Turn two from Bob.')

      // 3) Timeline `getGroupMessages` exposes per-message `senderDisplayName`
      const page = await h.ctx.apsisGroupChat.getGroupMessages(room.sessionId)
      const userMsgs = page.messages.filter(m => m.role === 'user')
      expect(userMsgs.length).toBe(2)
      expect(userMsgs[0]?.senderDisplayName).toBe('Alice (Day)')
      expect(userMsgs[1]?.senderDisplayName).toBe('Bob (Night)')

      // 4) Host `llm/stream` side-channel compaction guard preserves both historical names AND includes both in participants
      const rawMessages = liveSession.deriveMessages()
      const legacyMsg = createUserMessage({
        content: [{ type: 'text', text: 'Legacy message without human-speaker event' }],
        source: { kind: 'user' },
      })
      const sideChannelOpts: GenerateOptions = {
        provider: 'mock',
        model: 'm1',
        sessionId: room.sessionId as never,
        purpose: 'compaction',
        messages: [...rawMessages, legacyMsg],
      }
      for await (const _chunk of h.ctx.llm.stream(sideChannelOpts)) {
        // drain
      }
      expect(sideChannelOpts.system).toContain('Alice (Day)')
      expect(sideChannelOpts.system).toContain('Bob (Night)')
      const sideChannelPrompt = sideChannelOpts.messages
        .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
        .join('\n')
      expect(sideChannelPrompt).toContain('[Alice (Day)]: Turn one from Alice.')
      expect(sideChannelPrompt).toContain('[Bob (Night)]: Turn two from Bob.')
      // Legacy message without recorded human-speaker falls back to current active persona
      expect(sideChannelPrompt).toContain('[Bob (Night)]: Legacy message without human-speaker event')

      // 5) Manual `compactGroupSession` preserves Turn 1 as Alice (Day), Turn 2 as Bob (Night), and lists both in participants!
      let capturedCompactSystem = ''
      let capturedCompactPrompt = ''
      const compactRes = await h.ctx.apsisGroupChat.compactGroupSession(room.sessionId, {
        keepRecentMessages: 1,
        customSummarize: async input => {
          capturedCompactSystem = input.system
          capturedCompactPrompt = input.prompt
          return '<summary>\n- Alice (Day) and Bob (Night) spoke with Liora (@liora) and Clair (@clair).\n</summary>'
        },
      })
      expect(compactRes.compacted).toBe(true)
      expect(capturedCompactSystem).toContain('Alice (Day)')
      expect(capturedCompactSystem).toContain('Bob (Night)')
      expect(capturedCompactPrompt).toContain('[Alice (Day)]: Turn one from Alice.')
      expect(capturedCompactPrompt).toContain('[Bob (Night)]: Turn two from Bob.')
      expect(capturedCompactPrompt).not.toContain('[Bob (Night)]: Turn one from Alice.')

      // 6) Cold reload rehydration from persisted events preserves per-message humanSpeakerByMessageId
      const snapshotEvents = structuredClone(liveSession.snapshotEvents())
      const reloadedSid = SessionId('reloaded-persona-room')
      const reloadedSession = createTestSession(reloadedSid, snapshotEvents, {
        version: SESSION_FORMAT_VERSION,
        id: reloadedSid,
        cwd: h.root,
        createdAt: Date.now(),
        isSeeded: false,
        agentPreset: 'apsis-chat',
      })
      const detach = h.ctx.sessions.enter(reloadedSession)
      h.ctx.sessions.announce(reloadedSession)
      try {
        const reloadedPage = await h.ctx.apsisGroupChat.getGroupMessages(reloadedSid)
        const reloadedUserMsgs = reloadedPage.messages.filter(m => m.role === 'user')
        expect(reloadedUserMsgs.length).toBe(2)
        expect(reloadedUserMsgs[0]?.senderDisplayName).toBe('Alice (Day)')
        expect(reloadedUserMsgs[1]?.senderDisplayName).toBe('Bob (Night)')
      } finally {
        detach()
      }
    } finally {
      await h.close()
    }
  })
})
