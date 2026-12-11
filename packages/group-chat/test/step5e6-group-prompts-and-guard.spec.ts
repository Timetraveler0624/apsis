import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  SESSION_FORMAT_VERSION,
  Session,
  SessionId,
} from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import ApsisGroupChat, {
  buildNeutralCompactionPrompt,
  projectMessagesForSpeaker,
} from '../src/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'apsis-group-5e6-'): string {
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

describe('Step 5E-6: Group Chat Prompt Alignment & Frozen Compaction Side-Channel Guard', () => {
  it('uses neutral "other AI participants" wording and accurate attachment-compatible room etiquette in both normal and hideHumanIdentity modes', () => {
    const roster = [
      { agentId: 'alpha', displayName: 'Alpha', bio: 'Systems engineer', enabled: true },
      { agentId: 'beta', displayName: 'Beta', bio: 'Visual artist', enabled: true },
    ]
    const speaker = {
      agentId: 'alpha',
      displayName: 'Alpha',
      provider: 'deepseek',
      model: 'deepseek-v4.1-flash-max',
    }

    const normal = projectMessagesForSpeaker({
      speaker,
      roster,
      speakerPersonaPrompt: 'You are Alpha.',
      historyMessages: [],
      speakerByMessageId: new Map(),
      humanDisplayName: 'Alex',
      hideHumanIdentity: false,
    })
    expect(normal.system).toContain('other AI participants')
    expect(normal.system).not.toContain('other AI companions')
    expect(normal.system).toContain(
      'conversation-only room without local file, terminal, or workspace editing tools',
    )
    expect(normal.system).not.toContain('text-only conversation room')
    expect(normal.system).toContain('Speak naturally and concisely')

    const hidden = projectMessagesForSpeaker({
      speaker,
      roster,
      speakerPersonaPrompt: 'You are Alpha.',
      historyMessages: [],
      speakerByMessageId: new Map(),
      humanDisplayName: 'Alex',
      hideHumanIdentity: true,
      groupId: 'grp-hidden',
    })
    expect(hidden.system).toContain(
      'conversation-only room without local file, terminal, or workspace editing tools',
    )
    expect(hidden.system).not.toContain('text-only conversation room')
    expect(hidden.system).toContain('Speak naturally and concisely')
    expect(hidden.system).not.toContain('other AI companions')
  })

  it('uses dynamic roster examples and language-preservation rule in buildNeutralCompactionPrompt', () => {
    const prompt = buildNeutralCompactionPrompt('[Alex]: 你好\n[Alpha (@alpha)]: 嗨', [
      'Alex',
      'Alpha (@alpha)',
      'Beta (@beta)',
    ])
    expect(prompt.system).toContain('same language and script as the public transcript')
    expect(prompt.system).toContain('Never translate')
    expect(prompt.system).toContain('"Alex", "Alpha (@alpha)", "Beta (@beta)"')
    expect(prompt.system).not.toContain('"Charlie')
  })

  it('handles frozen compaction GenerateOptions by cloning/re-dispatching neutral transcript and fails closed on rewrite errors', async () => {
    const dir = makeTempDir()
    const ctx = new Context()
    const sessions = new Map<string, Session>()
    const forwardedRequests: GenerateOptions[] = []

    ctx.provide('sessions', {
      get: (id: SessionId) => sessions.get(String(id)),
      list: () => [...sessions.values()],
      create: (id: SessionId, meta?: { cwd?: string }) => {
        const s = Session.create(id, undefined, {
          version: SESSION_FORMAT_VERSION,
          id,
          createdAt: Date.now(),
          isSeeded: false,
          ...(meta?.cwd ? { cwd: meta.cwd } : {}),
        })
        sessions.set(String(id), s)
        return s
      },
    } as unknown as Context['sessions'])

    ctx.provide('apsisAgentProfile' as never, {
      listProfiles: () => [
        { agentId: 'alpha', displayName: 'Alpha', bio: '', defaultMode: 'chat' },
        { agentId: 'beta', displayName: 'Beta', bio: '', defaultMode: 'chat' },
      ],
      getProfile: (id: string) => ({ agentId: id, displayName: id, bio: '' }),
      readPersonaPrompt: () => ({ content: '' }),
      getActiveUserPersona: () => undefined,
    } as never)

    ctx.provide('llm', {
      stream(opts: GenerateOptions) {
        return ctx.waterfall('llm/stream' as never, opts as never, async function* (): AsyncGenerator<StreamChunk> {
          forwardedRequests.push(opts)
          yield { type: 'text-delta', text: 'Neutral summary' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })
      },
    } as never)

    ctx.plugin(ApsisGroupChat, { dshHomeDir: dir })
    await new Promise(resolve => setTimeout(resolve, 40))

    const created = await ctx.apsisGroupChat.createGroupSession({
      title: 'Frozen Compaction Room',
      memberAgentIds: ['alpha', 'beta'],
    })

    // 1. Frozen options MUST be cloned and stripped of private memory recalls (never passed raw!)
    const frozenOptions = Object.freeze({
      provider: 'deepseek',
      model: 'deepseek-v4.1-flash-max',
      sessionId: created.sessionId as SessionId,
      purpose: 'compaction',
      system: 'Raw private system prompt',
      messages: [
        createUserMessage({
          content: [{ type: 'text', text: 'TOP_SECRET_PRIVATE_RECALL' }],
          source: { kind: 'apsis:memory-recall', visibleTo: 'alpha' } as never,
        }),
        createUserMessage({
          content: [{ type: 'text', text: 'Public hello from human' }],
          source: { kind: 'user' },
        }),
      ],
    }) as unknown as GenerateOptions

    const chunks: StreamChunk[] = []
    for await (const c of (ctx.get('llm') as { stream(o: GenerateOptions): AsyncIterable<StreamChunk> }).stream(frozenOptions)) {
      chunks.push(c)
    }
    expect(chunks.length).toBeGreaterThan(0)
    expect(forwardedRequests).toHaveLength(1)
    const delivered = forwardedRequests[0]!
    expect(delivered.system).toContain('strictly neutral third-party meeting recorder')
    const deliveredBody = delivered.messages
      .flatMap(m => m.content)
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('\n')
    expect(deliveredBody).toContain('Public hello from human')
    expect(deliveredBody).not.toContain('TOP_SECRET_PRIVATE_RECALL')

    // 2. Sealed GenerateOptions without an existing `system` property MUST clone/re-dispatch cleanly
    const sealedOptions = Object.seal({
      provider: 'deepseek',
      model: 'deepseek-v4.1-flash-max',
      sessionId: created.sessionId as SessionId,
      purpose: 'compaction',
      messages: [
        createUserMessage({
          content: [{ type: 'text', text: 'Sealed public hello' }],
          source: { kind: 'user' },
        }),
      ],
    }) as unknown as GenerateOptions

    for await (const _c of (ctx.get('llm') as { stream(o: GenerateOptions): AsyncIterable<StreamChunk> }).stream(sealedOptions)) {
      // drain
    }
    expect(forwardedRequests).toHaveLength(2)
    expect(forwardedRequests[1]!.system).toContain('strictly neutral third-party meeting recorder')

    // 3. Malformed non-array messages MUST fail closed (never forward un-neutralized request)
    const malformedOptions = Object.freeze({
      provider: 'deepseek',
      model: 'deepseek-v4.1-flash-max',
      sessionId: created.sessionId as SessionId,
      purpose: 'compaction',
      messages: null,
    }) as unknown as GenerateOptions
    expect(() =>
      (ctx.get('llm') as { stream(o: GenerateOptions): unknown }).stream(malformedOptions),
    ).toThrow(/rejected non-array message payload/i)
    expect(forwardedRequests).toHaveLength(2)

    await ctx.fiber.dispose()
  })
})
