import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-store', () => ({
  createSnapshotStore<T>(initial: T) {
    let current = initial
    const listeners = new Set<() => void>()
    return {
      get: () => current,
      getSnapshot: () => current,
      set: (next: T) => {
        current = next
        for (const fn of listeners) fn()
      },
      subscribe: (fn: () => void) => {
        listeners.add(fn)
        return () => {
          listeners.delete(fn)
        }
      },
    }
  },
}))

import { Context, Service } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import {
  LlmAdapter,
  LlmError,
  LlmRuntime,
  createAssistantMessage,
  createUserMessage,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import {
  appendPluginRecord,
  createStoreSession,
  createTestSession,
  makeMockSessionHeader,
  PersistedSessionDataService,
  pluginRecordOf,
  SessionStore,
  ZERO_OFFSET,
} from './_dsh-session-helper.js'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import CoreInfraPlugin from '@apsis-ai/core-infra'
import AgentProfilePlugin from '@apsis-ai/agent-profile'
import MemoryPlugin from '@apsis-ai/memory'
import GroupChatPlugin, {
  GROUP_CHAT_ACTIONS_PATH,
  GROUP_CHAT_ATTACHMENTS_PATH,
  GROUP_CHAT_SNAPSHOT_PATH,
  GROUP_CHAT_STREAM_PATH,
  MAX_SEND_MESSAGE_BODY_BYTES,
  buildNeutralGroupTranscript,
  formatCompactionTimelineText,
  formatErrorMessage,
  formatRecallBadgeSummary,
  projectMessagesForSpeaker,
  type GroupRoomStreamEvent,
  type ProjectedSpeakerRequest,
} from '../src/index.js'
import { sanitizeCheckpointTextForHiddenIdentity } from '../src/projection.js'
import GroupChatClientPlugin, {
  localeEn,
  localeZh,
  type ApsisGroupChatClientService,
  type GroupRoomStreamError,
} from '../src/client/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../..')
const basePkgPath = realpathSync(
  join(repoRoot, 'packages/bundle-app/node_modules/@deepseek-ai/dsh-base/package.json'),
)
const baseReq = createRequire(basePkgPath)
const imp = (spec: string) => import(pathToFileURL(spec).href)

const AgentLoop = (await imp(baseReq.resolve('@deepseek-ai/dsh-agent-loop'))).default
const SystemPrompt = (await imp(baseReq.resolve('@deepseek-ai/dsh-system-prompt'))).default
const ToolRuntime = (await imp(baseReq.resolve('@deepseek-ai/dsh-tools'))).default
const NativeToolRegistry = await imp(baseReq.resolve('@deepseek-ai/dsh-tool-registry-native'))
const Projections = (await imp(baseReq.resolve('@deepseek-ai/dsh-session-projection'))).default
const JsonlPersistence = await imp(baseReq.resolve('@deepseek-ai/dsh-session-persistence-jsonl'))
const LocalAttachmentStore = (await imp(baseReq.resolve('@deepseek-ai/dsh-attachment-local'))).default
const FsLocal = (await imp(baseReq.resolve('@deepseek-ai/dsh-fs-local'))).default
const WorkingDirectoryService = (await imp(baseReq.resolve('@deepseek-ai/dsh-working-directory'))).default
const LocalFileReferenceService = (
  await imp(baseReq.resolve('@deepseek-ai/dsh-file-reference-local'))
).default

const VALID_1X1_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const tempDirs: string[] = []
let savedDshHome: string | undefined

function makeTempDir(prefix = 'apsis-group-ux5-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for ${label}`)
    }
    await sleep(10)
  }
}

/** Build a spec-valid 1×1 PNG whose byte length is at least `minBytes` using a valid CRC32 tEXt chunk. */
function buildPaddedValidPng(minBytes: number): Buffer {
  const base = Buffer.from(VALID_1X1_PNG_BASE64, 'base64')
  // PNG always ends with a 12-byte IEND chunk (4-byte length 0 + 'IEND' + 4-byte CRC).
  const head = base.subarray(0, base.byteLength - 12)
  const iend = base.subarray(base.byteLength - 12)
  const payloadLen = Math.max(16, minBytes - base.byteLength - 12)
  const chunkType = Buffer.from('tEXt', 'ascii')
  const keyPrefix = Buffer.from('Comment\0', 'ascii')
  const filler = Buffer.alloc(Math.max(1, payloadLen - keyPrefix.byteLength), 0x41) // 'A'
  const chunkData = Buffer.concat([keyPrefix, filler])

  // Standard IEEE 802.3 CRC32 over chunkType + chunkData
  let crc = 0xffffffff
  const crcInput = Buffer.concat([chunkType, chunkData])
  for (let i = 0; i < crcInput.byteLength; i += 1) {
    crc ^= crcInput[i]!
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  crc = (crc ^ 0xffffffff) >>> 0

  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(chunkData.byteLength, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc, 0)

  return Buffer.concat([head, lenBuf, chunkType, chunkData, crcBuf, iend])
}

type RegisteredRoute = {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly handler: (req: IncomingMessage, res: ServerResponse) => void
}

function createMockWebServer() {
  const exact = new Map<string, RegisteredRoute>()
  const prefixes = new Map<string, RegisteredRoute>()

  const matchRoute = (rawUrl: string): RegisteredRoute | undefined => {
    const pathname = new URL(rawUrl, 'http://127.0.0.1').pathname
    const hit = exact.get(pathname)
    if (hit) return hit
    let best: RegisteredRoute | undefined
    for (const [prefix, route] of prefixes) {
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue
      if (!best || prefix.length > best.path.length) best = route
    }
    return best
  }

  const webServer = {
    register(route: RegisteredRoute) {
      const table = route.kind === 'exact' ? exact : prefixes
      table.set(route.path, route)
      return () => {
        table.delete(route.path)
      }
    },
  } as unknown as WebServer

  const invoke = async (input: {
    method: string
    url: string
    headers?: Record<string, string>
    body?: string | Buffer
  }) => {
    const route = matchRoute(input.url)
    if (!route) throw new Error(`Route not registered for ${input.url}`)
    const req = new EventEmitter() as IncomingMessage
    req.method = input.method
    req.url = input.url
    req.headers = Object.fromEntries(
      Object.entries(input.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    )

    let statusCode = 200
    const resHeaders: Record<string, string> = {}
    const chunks: Buffer[] = []
    let resolveEnd: () => void = () => {}
    const ended = new Promise<void>(r => {
      resolveEnd = r
    })
    const resEmitter = new EventEmitter()
    const res = Object.assign(resEmitter, {
      writableEnded: false,
      destroyed: false,
      writeHead(code: number, headers?: Record<string, string | number>) {
        statusCode = code
        if (headers) {
          for (const [k, v] of Object.entries(headers)) {
            resHeaders[k.toLowerCase()] = String(v)
          }
        }
        return this
      },
      setHeader(name: string, val: string | number) {
        resHeaders[name.toLowerCase()] = String(val)
        return this
      },
      write(chunk: string | Buffer) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'))
        return true
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'))
        }
        ;(this as { writableEnded: boolean }).writableEnded = true
        resolveEnd()
        resEmitter.emit('close')
        return this
      },
    }) as unknown as ServerResponse

    route.handler(req, res)
    if (input.body !== undefined) {
      req.emit('data', Buffer.isBuffer(input.body) ? input.body : Buffer.from(input.body, 'utf8'))
    }
    req.emit('end')
    await ended

    const rawBytes = Buffer.concat(chunks)
    const rawBody = rawBytes.toString('utf8')
    let parsed: unknown = rawBody
    try {
      parsed = JSON.parse(rawBody)
    } catch {
      // Binary or plain text
    }
    return { status: statusCode, headers: resHeaders, body: parsed, rawBody, rawBytes }
  }

  const openSse = (input: { url: string; headers?: Record<string, string> }) => {
    const route = matchRoute(input.url)
    if (!route) throw new Error(`Route not registered for ${input.url}`)
    const req = new EventEmitter() as IncomingMessage
    req.method = 'GET'
    req.url = input.url
    req.headers = Object.fromEntries(
      Object.entries(input.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    )
    const events: GroupRoomStreamEvent[] = []
    let buffer = ''
    const resEmitter = new EventEmitter()
    const res = Object.assign(resEmitter, {
      writableEnded: false,
      destroyed: false,
      writableLength: 0,
      writeHead() {
        return this
      },
      flushHeaders() {},
      write(chunk: string | Buffer) {
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        buffer += text
        let idx = buffer.indexOf('\n\n')
        while (idx !== -1) {
          const frame = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 2)
          for (const line of frame.split('\n')) {
            if (line.startsWith('data: ')) {
              try {
                events.push(JSON.parse(line.slice(6)) as GroupRoomStreamEvent)
              } catch {
                // ignore malformed frame
              }
            }
          }
          idx = buffer.indexOf('\n\n')
        }
        return true
      },
      end() {
        ;(this as { writableEnded: boolean }).writableEnded = true
        resEmitter.emit('close')
        return this
      },
    }) as unknown as ServerResponse

    route.handler(req, res)
    return {
      events,
      close() {
        req.emit('close')
      },
    }
  }

  return { webServer, invoke, openSse }
}

beforeEach(() => {
  savedDshHome = process.env['DSH_HOME']
  process.env['DSH_HOME'] = makeTempDir('apsis-ux5-home-')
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
      // Ignore Windows handle settle contention
    }
  }
})

describe('UX-5 Backend Regressions (P0-1 + Tasks 2–7)', () => {
  it('P0-1: isolates per-room agent.ctx scopes so creating 3+ rooms with LocalFileReferenceService never collides on context:file-reference and all rooms send messages with 200', async () => {
    const root = makeTempDir('apsis-ux5-p01-')
    const http = createMockWebServer()
    const ctx = new Context()
    await ctx.plugin(FsLocal)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(Projections)
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, {})
    await ctx.plugin(WorkingDirectoryService, { defaultDirectory: root })
    await ctx.plugin(LocalFileReferenceService)
    await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions'), compression: 'none' })
    ctx.provide('webServer' as never, http.webServer)
    ctx.provide('connection' as never, { requestRejection: () => undefined })

    class SimpleReplyAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: model })
      }
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        const text = `Reply from ${options.model}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new SimpleReplyAdapter()))
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only', defaultMaxRelayHops: 2 })
    await sleep(100)

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'liora',
        displayName: '洛洛',
        bio: 'Architect',
        primaryModel: { provider: 'mock', model: 'liora-m' },
        initialPersonaContent: 'You are Liora.',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'clair',
        displayName: '澄澄',
        bio: 'Reviewer',
        primaryModel: { provider: 'mock', model: 'clair-m' },
        initialPersonaContent: 'You are Clair.',
      })

      const createRoomViaHttp = async (title: string): Promise<string> => {
        const res = await http.invoke({
          method: 'POST',
          url: GROUP_CHAT_ACTIONS_PATH,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action: 'create_group',
            title,
            memberAgentIds: ['liora', 'clair'],
            routingMode: 'mention_only',
          }),
        })
        expect(res.status).toBe(200)
        return (res.body as { result: { sessionId: string } }).result.sessionId
      }

      // Verify `LocalFileReferenceService` is genuinely active before creating rooms!
      expect((ctx as unknown as { get(k: string): unknown }).get('fileReferences')).toBeDefined()

      const room1 = await createRoomViaHttp('Room 1')
      const room2 = await createRoomViaHttp('Room 2')
      const room3 = await createRoomViaHttp('Room 3')
      await sleep(80)

      // Snapshot must have ZERO init errors (specifically no duplicate `context:file-reference`)
      const snap = ctx.apsisGroupChat.getSnapshot()
      expect(snap.lastError).toBeNull()
      expect(snap.groups.length).toBe(3)

      // Global systemPrompt layer MUST NOT be polluted by per-room `context:file-reference`
      const sysPromptSvc = (
        ctx as unknown as {
          systemPrompt: {
            layers: {
              global: { sections: { has(k: string): boolean } }
              peek(scope: object | undefined): { sections: { has(k: string): boolean } } | undefined
            }
          }
        }
      ).systemPrompt
      expect(sysPromptSvc.layers.global.sections.has('context:file-reference')).toBe(false)

      const waitForNonEmptyAssistantText = async (
        sid: string,
        expectedSubstring: string,
        label: string,
      ): Promise<void> => {
        await waitUntil(() => {
          const s = ctx.sessions.get(sid as SessionId)
          if (!s) return false
          return s.snapshotEvents().some(e => {
            if (e.type !== 'assistant/message') return false
            const text = e.data.message.content
              .filter(b => b.type === 'text')
              .map(b => b.text)
              .join('\n')
              .trim()
            return text.includes(expectedSubstring)
          })
        }, label)
      }

      // Sending messages via HTTP to Room 1, Room 2, and Room 3 must all return 200 and produce real non-empty replies
      for (const [label, sid] of [
        ['Room 1', room1],
        ['Room 2', room2],
        ['Room 3', room3],
      ] as const) {
        const sendRes = await http.invoke({
          method: 'POST',
          url: GROUP_CHAT_ACTIONS_PATH,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action: 'send_message',
            sessionId: sid,
            text: `@liora hello in ${label}`,
          }),
        })
        expect(sendRes.status).toBe(200)
        expect((sendRes.body as { ok: boolean }).ok).toBe(true)

        await waitForNonEmptyAssistantText(sid, 'Reply from liora-m', `non-empty reply in ${label}`)
      }

      expect(ctx.apsisGroupChat.getSnapshot().lastError).toBeNull()

      // Deleting Room 2 MUST dispose its own scope directly during `delete_group` (WITHOUT manually calling disposeScope!)
      const agent2 = ctx.agents.get(room2 as SessionId)
      expect(agent2).toBeDefined()
      expect(sysPromptSvc.layers.peek(agent2)?.sections.has('context:file-reference')).toBe(true)

      const delRes = await http.invoke({
        method: 'POST',
        url: GROUP_CHAT_ACTIONS_PATH,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'delete_group', sessionId: room2 }),
      })
      expect(delRes.status).toBe(200)
      // Verify `delete_group` itself released Room 2's scoped prompt layer and detached the agent
      expect(ctx.agents.get(room2 as SessionId)).toBeUndefined()
      expect(sysPromptSvc.layers.peek(agent2)).toBeUndefined()

      const room4 = await createRoomViaHttp('Room 4')
      await sleep(60)
      const send4 = await http.invoke({
        method: 'POST',
        url: GROUP_CHAT_ACTIONS_PATH,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'send_message',
          sessionId: room4,
          text: '@clair room 4 alive',
        }),
      })
      expect(send4.status).toBe(200)
      await waitForNonEmptyAssistantText(room4, 'Reply from clair-m', 'non-empty reply in Room 4')

      // Verify init-failure rollback cleanly disposes the FAILED AGENT'S OWN scope (not just global layer)
      let failNextCreated = true
      let failedAgent5: object | undefined
      const unsubFail = ctx.on('agent/created', ({ agent }) => {
        if (failNextCreated && agent.session.header.agentPreset === 'apsis-chat') {
          failNextCreated = false
          failedAgent5 = agent
          throw new Error('simulated agent/created boom')
        }
      })
      const room5 = await createRoomViaHttp('Room 5 Init Fail')
      await waitUntil(() => failedAgent5 !== undefined && ctx.agents.get(room5 as SessionId) === undefined, 'Room 5 init failure cleanup')
      unsubFail()
      expect(failedAgent5).toBeDefined()
      expect(ctx.agents.get(room5 as SessionId)).toBeUndefined()
      expect(sysPromptSvc.layers.peek(failedAgent5)).toBeUndefined()
      expect(sysPromptSvc.layers.global.sections.has('context:file-reference')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('Task 2: accepts 2 × 2.5 MiB valid PNG images on send_message (no 413) while rejecting >24 MiB payloads with 413 APSIS_HTTP_PAYLOAD_TOO_LARGE', async () => {
    const root = makeTempDir('apsis-ux5-att-')
    const http = createMockWebServer()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(LocalAttachmentStore, { root: join(root, 'attachments') })
    ctx.provide('webServer' as never, http.webServer)
    ctx.provide('connection' as never, { requestRejection: () => undefined })

    class VisionAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          inputModalities: ['text', 'image'],
        })
      }
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Saw both large images!' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Saw both large images!' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new VisionAdapter()))
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only', defaultMaxRelayHops: 1 })
    await sleep(80)

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'liora',
        displayName: '洛洛',
        bio: 'Vision',
        primaryModel: { provider: 'mock', model: 'vision-m' },
        initialPersonaContent: 'You are Liora.',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'clair',
        displayName: '澄澄',
        bio: 'Reviewer',
        primaryModel: { provider: 'mock', model: 'vision-m' },
        initialPersonaContent: 'You are Clair.',
      })

      const room = await ctx.apsisGroupChat.createGroupSession({
        title: 'Large Image Room',
        memberAgentIds: ['liora', 'clair'],
        routingMode: 'mention_only',
      })

      expect(MAX_SEND_MESSAGE_BODY_BYTES).toBe(24 * 1024 * 1024)

      const img1 = buildPaddedValidPng(Math.floor(2.5 * 1024 * 1024))
      const img2 = buildPaddedValidPng(Math.floor(2.5 * 1024 * 1024))
      const payloadJson = JSON.stringify({
        action: 'send_message',
        sessionId: room.sessionId,
        text: '@liora check these two 2.5 MiB images',
        attachments: [
          {
            kind: 'image',
            name: 'shot-1.png',
            mimeType: 'image/png',
            dataBase64: img1.toString('base64'),
          },
          {
            kind: 'image',
            name: 'shot-2.png',
            mimeType: 'image/png',
            dataBase64: img2.toString('base64'),
          },
        ],
      })
      // Confirm total body exceeds the old 6 MiB ceiling!
      expect(Buffer.byteLength(payloadJson, 'utf8')).toBeGreaterThan(6.5 * 1024 * 1024)

      const sendOk = await http.invoke({
        method: 'POST',
        url: GROUP_CHAT_ACTIONS_PATH,
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payloadJson, 'utf8')),
        },
        body: payloadJson,
      })
      expect(sendOk.status).toBe(200)
      expect((sendOk.body as { ok: boolean }).ok).toBe(true)

      await waitUntil(() => {
        const s = ctx.sessions.get(room.sessionId as SessionId)
        return Boolean(s?.snapshotEvents().some(e => e.type === 'assistant/message'))
      }, 'reply after 2×2.5MiB images')

      const page = await ctx.apsisGroupChat.getGroupMessages(room.sessionId)
      const userMsg = page.messages.find(m => m.role === 'user')
      expect(userMsg?.attachments).toHaveLength(2)

      // Oversized >24 MiB request (via content-length) MUST return 413 APSIS_HTTP_PAYLOAD_TOO_LARGE
      const tooLargeByHeader = await http.invoke({
        method: 'POST',
        url: GROUP_CHAT_ACTIONS_PATH,
        headers: {
          'content-type': 'application/json',
          'content-length': String(MAX_SEND_MESSAGE_BODY_BYTES + 1024),
        },
        body: '{}',
      })
      expect(tooLargeByHeader.status).toBe(413)
      expect((tooLargeByHeader.body as { code?: string }).code).toBe('APSIS_HTTP_PAYLOAD_TOO_LARGE')

      // Oversized >24 MiB request (streamed without content-length) MUST return 413 APSIS_HTTP_PAYLOAD_TOO_LARGE
      const oversizedStreamBody = Buffer.alloc(MAX_SEND_MESSAGE_BODY_BYTES + 128, 0x20)
      const tooLargeStream = await http.invoke({
        method: 'POST',
        url: GROUP_CHAT_ACTIONS_PATH,
        headers: { 'content-type': 'application/json' },
        body: oversizedStreamBody,
      })
      expect(tooLargeStream.status).toBe(413)
      expect((tooLargeStream.body as { code?: string }).code).toBe('APSIS_HTTP_PAYLOAD_TOO_LARGE')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('Task 3: removes hardcoded English compaction prefix from storage, SSE push, and history reads while normalizing legacy records', async () => {
    const root = makeTempDir('apsis-ux5-compact-')
    const http = createMockWebServer()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    ctx.provide('webServer' as never, http.webServer)
    ctx.provide('connection' as never, { requestRejection: () => undefined })

    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
    await sleep(60)

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'liora',
        displayName: '洛洛',
        bio: 'A',
        primaryModel: { provider: 'mock', model: 'm' },
        initialPersonaContent: 'Liora',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'clair',
        displayName: '澄澄',
        bio: 'B',
        primaryModel: { provider: 'mock', model: 'm' },
        initialPersonaContent: 'Clair',
      })

      const room = await ctx.apsisGroupChat.createGroupSession({
        title: 'Compaction Clean Room',
        memberAgentIds: ['liora', 'clair'],
      })
      const session = ctx.sessions.get(room.sessionId as SessionId)!
      for (let i = 1; i <= 5; i += 1) {
        session.append(
          'user/message',
          createUserMessage({
            content: [{ type: 'text', text: `第 ${String(i)} 条公开讨论` }],
            source: { kind: 'user' },
          }),
          { surfaceOp: 'append' },
        )
      }

      const sse = http.openSse({
        url: `${GROUP_CHAT_STREAM_PATH}?sessionId=${encodeURIComponent(room.sessionId)}`,
      })

      const res = await ctx.apsisGroupChat.compactGroupSession(room.sessionId, {
        keepRecentMessages: 1,
        customSummarize: async () => '<summary>\n- 双方确认了简洁纪要方案。\n</summary>',
      })
      expect(res.compacted).toBe(true)

      // Stored checkpoint event MUST exist and MUST NOT include hardcoded English prose prefix
      const checkpointEv = session
        .snapshotEvents()
        .find(
          e =>
            e.type === 'user/message' &&
            (e.data.source as { kind?: string } | undefined)?.kind === 'compact-checkpoint',
        )
      expect(checkpointEv).toBeDefined()
      const storedText =
        checkpointEv && checkpointEv.type === 'user/message'
          ? checkpointEv.data.content
              .filter(b => b.type === 'text')
              .map(b => b.text)
              .join('\n')
          : ''
      expect(storedText).toContain('双方确认了简洁纪要方案')
      expect(storedText).not.toContain('Neutral third-party summary of earlier group conversation:')

      // SSE compacted event and get_messages MUST match cleanly without prefix or <summary> wrapper
      const compactedEvt = sse.events.find(e => e.type === 'compacted')
      expect(compactedEvt).toBeDefined()
      if (compactedEvt && compactedEvt.type === 'compacted') {
        expect(compactedEvt.message.text).toBe('- 双方确认了简洁纪要方案。')
        expect(compactedEvt.message.text).not.toContain('Neutral third-party summary')
        expect(compactedEvt.message.text).not.toContain('<summary>')
      }

      const historyPage = await ctx.apsisGroupChat.getGroupMessages(room.sessionId)
      const compMsg = historyPage.messages.find(m => m.role === 'compaction')
      expect(compMsg?.text).toBe('- 双方确认了简洁纪要方案。')

      // Legacy compatibility: old checkpoint text with English prefix + <summary> tags normalizes cleanly
      expect(
        formatCompactionTimelineText(
          'Neutral third-party summary of earlier group conversation:\n\n<summary>\n- 旧版纪要条目\n</summary>',
        ),
      ).toBe('- 旧版纪要条目')

      sse.close()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('Task 4 & 5: emits structured speaker failure without fake text or interrupted flag, supports authenticated retry_speaker (live, busy 409, cold auto-wake), and attaches readable redacted recall summaries', async () => {
    const root = makeTempDir('apsis-ux5-retry-')
    const persistenceRoot = join(root, 'sessions')
    const dshHome = join(root, 'dsh')
    const memoryRootDir = join(dshHome, 'memory')
    const externalIndexRootDir = join(dshHome, 'cache', 'memory-index')
    const externalTraceLogFile = join(dshHome, 'logs', 'memory-trace.jsonl')

    let failBoom = true
    let slowRetryMs = 0
    const capturedRetryRequests: GenerateOptions[] = []

    const bootHost = async () => {
      const http = createMockWebServer()
      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(Projections)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop, {})
      await ctx.plugin(JsonlPersistence, { root: persistenceRoot, compression: 'none' })
      ctx.provide('webServer' as never, http.webServer)
      ctx.provide('connection' as never, {
        requestRejection: (req: IncomingMessage) =>
          req.headers['x-reject-auth'] === '1' ? 401 : undefined,
      })

      class RetryableAdapter extends LlmAdapter {
        override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
          return Promise.resolve({ provider, id: model, name: model })
        }
        override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          capturedRetryRequests.push(options)
          if (slowRetryMs > 0) {
            await new Promise<void>(resolveWait => {
              const t = setTimeout(resolveWait, slowRetryMs)
              options.signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(t)
                  resolveWait()
                },
                { once: true },
              )
            })
            if (options.signal?.aborted) {
              throw Object.assign(new Error('aborted'), { name: 'AbortError' })
            }
          }
          if (options.model === 'boom-m' && failBoom) {
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: { code: 'PROVIDER_DOWN', message: 'Upstream 503 temporary outage' },
              },
            }
            return
          }
          const text =
            options.model === 'boom-m'
              ? '洛洛重试成功，继续刚才的架构讨论！'
              : '澄澄已正常回复。'
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.effect(() => ctx.llm.registerAdapter(['mock'], new RetryableAdapter()))
      ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
      ctx.plugin(MemoryPlugin, {
        memoryRootDir,
        externalIndexRootDir,
        externalTraceLogFile,
        embedding: { mode: 'disabled' },
        sharePublicFacts: true,
      })
      ctx.plugin(AgentProfilePlugin, { dshHomeDir: dshHome })
      ctx.plugin(GroupChatPlugin, {
        defaultRoutingMode: 'mention_only',
        defaultMaxRelayHops: 2,
        enablePerTurnMemoryRecall: true,
      })
      await sleep(100)
      return { ctx, http }
    }

    let coldRoomId = ''
    let coldFailedMsgId = ''

    // --- Phase 1: Live room failure -> structured error -> live retry -> busy guard -> seed cold room failure ---
    const host1 = await bootHost()
    try {
      host1.ctx.apsisAgentProfile.createProfile({
        agentId: 'boom',
        displayName: '洛洛',
        bio: 'Architect',
        primaryModel: { provider: 'mock', model: 'boom-m' },
        initialPersonaContent: 'You are Liora.',
      })
      host1.ctx.apsisAgentProfile.createProfile({
        agentId: 'ok',
        displayName: '澄澄',
        bio: 'Reviewer',
        primaryModel: { provider: 'mock', model: 'ok-m' },
        initialPersonaContent: 'You are Clair.',
      })

      // Seed private memory note for `boom` (Task 5 readable summary hydrated ONLY on authenticated UI reads)
      const noteCreated = await host1.ctx.apsisMemory.addQuickNote(
        '星回客厅重试协议关键备忘：保持原轮次上下文与零重复人类消息。',
        'boom',
      )
      await host1.ctx.apsisMemory.reconcileAgentIndex('boom', true)

      // Verify summary sanitization & secret redaction helper directly
      const sanitized = formatRecallBadgeSummary(
        '<private>  用户偏好使用   sk-1234567890abcdefghijklmnop   作为示例，另外记住这段非常非常长的描述会被整齐截断在八十字符以内确保前端展示清爽无换行  </private>',
      )
      expect(sanitized).toBeDefined()
      expect(sanitized!).not.toContain('sk-1234567890')
      expect(sanitized!).toContain('[redacted]')
      expect(sanitized!).not.toContain('<private>')
      expect(Array.from(sanitized!).length).toBeLessThanOrEqual(80)

      const room = await host1.ctx.apsisGroupChat.createGroupSession({
        title: 'Retry & Recall Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
      })
      const sse = host1.http.openSse({
        url: `${GROUP_CHAT_STREAM_PATH}?sessionId=${encodeURIComponent(room.sessionId)}`,
      })

      const turn1 = await host1.ctx.apsisGroupChat.sendGroupMessage(
        room.sessionId,
        '@boom @ok 讨论星回客厅重试协议关键备忘',
      )
      expect(turn1.spokenAgentIds).toEqual(['ok'])

      // Verify SSE stream_end on error did NOT mark interrupted: true
      const boomStreamEnd = sse.events.find(e => e.type === 'stream_end' && e.agentId === 'boom')
      expect(boomStreamEnd).toBeDefined()
      if (boomStreamEnd && boomStreamEnd.type === 'stream_end') {
        expect(boomStreamEnd.interrupted).toBeUndefined()
      }

      // Verify committed failed message has empty text, NO interrupted flag, and structured speaker.error
      const failedCommitted = sse.events.find(
        e => e.type === 'message_committed' && e.message.speaker?.agentId === 'boom',
      )
      expect(failedCommitted).toBeDefined()
      if (failedCommitted && failedCommitted.type === 'message_committed') {
        expect(failedCommitted.message.text).toBe('')
        expect(failedCommitted.message.interrupted).toBeUndefined()
        expect(failedCommitted.message.speaker?.error).toEqual({
          code: 'PROVIDER_DOWN',
          message: 'Upstream 503 temporary outage',
        })
      }

      const pageBeforeRetry = await host1.ctx.apsisGroupChat.getGroupMessages(room.sessionId)
      const failedMsg = pageBeforeRetry.messages.find(m => m.speaker?.agentId === 'boom')!
      expect(failedMsg.text).toBe('')
      expect(failedMsg.interrupted).toBeUndefined()
      expect(failedMsg.speaker?.error?.code).toBe('PROVIDER_DOWN')

      const okMsg = pageBeforeRetry.messages.find(m => m.speaker?.agentId === 'ok')!
      expect(okMsg.text).toBe('澄澄已正常回复。')

      // Unauthenticated retry_speaker MUST be rejected with 401
      const unauthRetry = await host1.http.invoke({
        method: 'POST',
        url: GROUP_CHAT_ACTIONS_PATH,
        headers: { 'content-type': 'application/json', 'x-reject-auth': '1' },
        body: JSON.stringify({
          action: 'retry_speaker',
          sessionId: room.sessionId,
          messageId: failedMsg.id,
        }),
      })
      expect(unauthRetry.status).toBe(401)

      // Retrying a non-failed message MUST be rejected with 400
      const badRetry = await host1.http.invoke({
        method: 'POST',
        url: GROUP_CHAT_ACTIONS_PATH,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'retry_speaker',
          sessionId: room.sessionId,
          messageId: okMsg.id,
        }),
      })
      expect(badRetry.status).toBe(400)
      expect((badRetry.body as { code?: string }).code).toBe('APSIS_GROUP_BAD_REQUEST')

      // Flip boom to succeed & make it slow enough to test 409 APSIS_GROUP_BUSY re-entrancy guard
      failBoom = false
      slowRetryMs = 150
      const userCountBeforeRetry = pageBeforeRetry.messages.filter(m => m.role === 'user').length
      const reqCountBeforeRetry = capturedRetryRequests.length

      const retry1 = await host1.http.invoke({
        method: 'POST',
        url: GROUP_CHAT_ACTIONS_PATH,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'retry_speaker',
          sessionId: room.sessionId,
          messageId: failedMsg.id,
        }),
      })
      expect(retry1.status).toBe(200)
      expect((retry1.body as { ok: boolean; result: Record<string, unknown> }).result).toMatchObject({
        accepted: true,
        sessionId: room.sessionId,
        agentId: 'boom',
        retryOfMessageId: failedMsg.id,
        mode: 'agent',
      })

      // Immediate concurrent duplicate retry MUST be rejected with 409 APSIS_GROUP_BUSY
      const duplicateRetry = await host1.http.invoke({
        method: 'POST',
        url: GROUP_CHAT_ACTIONS_PATH,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'retry_speaker',
          sessionId: room.sessionId,
          messageId: failedMsg.id,
        }),
      })
      expect(duplicateRetry.status).toBe(409)
      expect((duplicateRetry.body as { code?: string }).code).toBe('APSIS_GROUP_BUSY')

      await waitUntil(() => {
        const s = host1.ctx.apsisGroupChat.getGroupSpeakers(room.sessionId)
        return Object.values(s).some(
          a => a.agentId === 'boom' && a.retryOfMessageId === failedMsg.id && !a.error,
        )
      }, 'retried boom reply committed')
      slowRetryMs = 0

      // Verify zero duplicate user message, original turn context preserved, and readable recall summary hydrated ONLY on UI paths!
      const pageAfterRetry = await host1.ctx.apsisGroupChat.getGroupMessages(room.sessionId)
      expect(pageAfterRetry.messages.filter(m => m.role === 'user').length).toBe(userCountBeforeRetry)
      const retriedMsg = pageAfterRetry.messages.find(
        m => m.speaker?.agentId === 'boom' && m.speaker?.retryOfMessageId === failedMsg.id,
      )
      expect(retriedMsg).toBeDefined()
      expect(retriedMsg!.text).toBe('洛洛重试成功，继续刚才的架构讨论！')
      expect(retriedMsg!.interrupted).toBeUndefined()
      expect(retriedMsg!.speaker?.recallSummary?.length).toBeGreaterThanOrEqual(1)
      expect(retriedMsg!.speaker?.recallSummary?.[0]?.summary).toContain('星回客厅重试协议关键备忘')

      // Verify SSE `message_committed` ALSO carried runtime-hydrated summary for authenticated UI
      const retriedSse = sse.events.find(
        e =>
          e.type === 'message_committed' &&
          e.message.id === retriedMsg!.id,
      )
      expect(retriedSse).toBeDefined()
      if (retriedSse && retriedSse.type === 'message_committed') {
        expect(retriedSse.message.speaker?.recallSummary?.[0]?.summary).toContain(
          '星回客厅重试协议关键备忘',
        )
      }

      // A-P1-01: Verify shared session JSONL & public `getSnapshot()` / `getGroupSpeakers()` contain
      // ZERO private recall `summary` text (attribution metadata `itemId`/`sinceDate`/`sourceKind` ONLY)!
      const snapAfterRetry = host1.ctx.apsisGroupChat.getSnapshot()
      const roomViewAfterRetry = snapAfterRetry.groups.find(g => g.sessionId === room.sessionId)!
      const snapAttr = roomViewAfterRetry.speakerByMessageId[retriedMsg!.id]!
      expect(snapAttr.recallSummary?.length).toBeGreaterThanOrEqual(1)
      expect(snapAttr.recallSummary?.[0]?.itemId).toBe(noteCreated.itemId)
      expect(snapAttr.recallSummary?.[0]?.summary).toBeUndefined()
      expect(JSON.stringify(snapAfterRetry)).not.toContain('保持原轮次上下文与零重复人类消息')

      const liveSessionForLogCheck = host1.ctx.sessions.get(room.sessionId as SessionId)!
      const speakerRecords = liveSessionForLogCheck
        .snapshotEvents()
        .map(e => pluginRecordOf(e))
        .filter(
          (r): r is NonNullable<ReturnType<typeof pluginRecordOf>> =>
            r !== undefined && r.type === 'plugin:apsis-group-chat/turn-speaker',
        )
      expect(speakerRecords.length).toBeGreaterThanOrEqual(2)
      expect(
        speakerRecords.some(
          r => (r.data as { readonly messageId?: string } | undefined)?.messageId === retriedMsg!.id,
        ),
      ).toBe(true)
      expect(JSON.stringify(speakerRecords)).not.toContain('保持原轮次上下文与零重复人类消息')
      expect(JSON.stringify(speakerRecords)).not.toContain('"summary"')

      // Flush and inspect raw JSONL file on disk to prove private recall text never hit shared storage
      const persistenceSvc = (
        host1.ctx as unknown as {
          get(k: 'sessionPersistence'): {
            stat(id: SessionId): Promise<{ location?: { path: string } } | undefined>
          }
        }
      ).get('sessionPersistence')
      const logStat = await persistenceSvc.stat(room.sessionId as SessionId)
      if (logStat?.location?.path) {
        const rawJsonl = readFileSync(logStat.location.path, 'utf8')
        expect(rawJsonl).not.toContain('保持原轮次上下文与零重复人类消息')
        expect(rawJsonl).not.toContain('"summary"')
      }

      // A-P1-01: After forgetting the private memory item, `get_messages` cleanly omits `summary` (falls back to itemId)
      await host1.ctx.apsisMemory.forgetItem(noteCreated.itemId, { agentId: 'boom' })
      const pageAfterForget = await host1.ctx.apsisGroupChat.getGroupMessages(room.sessionId)
      const retriedAfterForget = pageAfterForget.messages.find(m => m.id === retriedMsg!.id)!
      expect(retriedAfterForget.speaker?.recallSummary?.[0]?.itemId).toBe(noteCreated.itemId)
      expect(retriedAfterForget.speaker?.recallSummary?.[0]?.summary).toBeUndefined()

      // Verify projected request for retried boom included the original user message AND excluded failed placeholder
      const retryReq = capturedRetryRequests[reqCountBeforeRetry]!
      const retryReqJson = JSON.stringify(retryReq.messages)
      expect(retryReqJson).toContain('讨论星回客厅重试协议关键备忘')
      expect(retryReqJson).not.toContain('failed to reply')

      // Verify legacy persisted failed placeholder + interrupted:true normalizes cleanly on read
      const liveSession = host1.ctx.sessions.get(room.sessionId as SessionId)!
      const legacyFailedMsg = createAssistantMessage({
        content: [{ type: 'text', text: '[洛洛 (@boom) failed to reply (OLD_ERR): old crash]' }],
        source: { provider: 'mock', model: 'boom-m' },
      })
      liveSession.append(
        'assistant/message',
        { turn: 99, step: 1, message: legacyFailedMsg, interrupted: true, stream: [] },
        { surfaceOp: 'append' },
      )
      appendPluginRecord(liveSession, 'plugin:apsis-group-chat/turn-speaker', {
        turn: 99,
        messageId: String(legacyFailedMsg.id),
        agentId: 'boom',
        displayName: '洛洛',
        relayHop: 1,
        error: { code: 'OLD_ERR', message: 'old crash' },
      })
      const legacyPage = await host1.ctx.apsisGroupChat.getGroupMessages(room.sessionId)
      const normalizedLegacy = legacyPage.messages.find(m => m.id === String(legacyFailedMsg.id))
      expect(normalizedLegacy?.text).toBe('')
      expect(normalizedLegacy?.interrupted).toBeUndefined()
      expect(normalizedLegacy?.speaker?.error?.code).toBe('OLD_ERR')

      // Seed a second room with a persisted failed message for Phase 2 cold-room auto-wake test
      failBoom = true
      const coldRoom = await host1.ctx.apsisGroupChat.createGroupSession({
        title: 'Cold Retry Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
      })
      coldRoomId = coldRoom.sessionId
      await expect(
        host1.ctx.apsisGroupChat.sendGroupMessage(coldRoomId, '@boom 冷房重试原始问题'),
      ).rejects.toThrow()
      const coldSpeakers = host1.ctx.apsisGroupChat.getGroupSpeakers(coldRoomId)
      coldFailedMsgId = Object.values(coldSpeakers).find(s => s.agentId === 'boom' && s.error)!.messageId

      sse.close()
    } finally {
      await host1.ctx.fiber.dispose()
    }

    // --- Phase 2: Fresh Host process -> cold `indexed` room auto-wakes on HTTP `retry_speaker` ---
    failBoom = false
    const host2 = await bootHost()
    try {
      await host2.ctx.apsisGroupChat.refreshPersistedGroups()
      expect(host2.ctx.apsisGroupChat.getGroup(coldRoomId)?.state).toBe('indexed')

      const coldRetry = await host2.http.invoke({
        method: 'POST',
        url: GROUP_CHAT_ACTIONS_PATH,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'retry_speaker',
          sessionId: coldRoomId,
          messageId: coldFailedMsgId,
        }),
      })
      expect(coldRetry.status).toBe(200)
      expect(host2.ctx.apsisGroupChat.getGroup(coldRoomId)?.state).toBe('loaded')

      await waitUntil(() => {
        const s = host2.ctx.apsisGroupChat.getGroupSpeakers(coldRoomId)
        return Object.values(s).some(
          a => a.agentId === 'boom' && a.retryOfMessageId === coldFailedMsgId && !a.error,
        )
      }, 'cold room retried reply')

      const coldPage = await host2.ctx.apsisGroupChat.getGroupMessages(coldRoomId)
      const retriedCold = coldPage.messages.find(
        m => m.speaker?.retryOfMessageId === coldFailedMsgId && !m.speaker.error,
      )
      expect(retriedCold?.text).toBe('洛洛重试成功，继续刚才的架构讨论！')

      // Unknown room returns 404
      const missingRoomRetry = await host2.http.invoke({
        method: 'POST',
        url: GROUP_CHAT_ACTIONS_PATH,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'retry_speaker',
          sessionId: 'nonexistent-room-id',
        }),
      })
      expect(missingRoomRetry.status).toBe(404)
      expect((missingRoomRetry.body as { code?: string }).code).toBe('APSIS_GROUP_NOT_FOUND')
    } finally {
      await host2.ctx.fiber.dispose()
    }
  })

  it('Task 6: normalizes bare DOM EventSource.onerror into typed GroupRoomStreamError instances and exposes client.retrySpeaker', async () => {
    const origFetch = globalThis.fetch
    const origEventSource = (globalThis as { EventSource?: unknown }).EventSource
    const fetchCalls: Array<{ url: string; body?: unknown }> = []

    const fakeFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const urlStr = String(url)
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      fetchCalls.push({ url: urlStr, body: parsedBody })
      if (urlStr === GROUP_CHAT_SNAPSHOT_PATH) {
        return new Response(
          JSON.stringify({
            revision: 1,
            defaultRoutingMode: 'mention_and_judge',
            defaultMaxRelayHops: 3,
            humanDisplayName: 'User',
            interruptActiveStreamOnUserMessage: true,
            enablePerTurnMemoryRecall: true,
            sharePublicFactsInGroup: true,
            memoryConnected: false,
            groups: [],
            lastError: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            accepted: true,
            sessionId: parsedBody?.sessionId ?? 's1',
            turn: 2,
            agentId: 'liora',
            retryOfMessageId: parsedBody?.messageId,
            mode: 'agent',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    class FakeEventSource {
      static instances: FakeEventSource[] = []
      readonly url: string
      readyState = 0
      closed = false
      onmessage: ((ev: MessageEvent) => void) | null = null
      onerror: ((ev: Event) => void) | null = null
      constructor(url: string) {
        this.url = url
        FakeEventSource.instances.push(this)
      }
      close(): void {
        this.closed = true
        this.readyState = 2
      }
    }

    ;(globalThis as { fetch: unknown }).fetch = fakeFetch
    ;(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource

    const ctx = new Context()
    try {
      ctx.provide('slots' as never, {
        provideRoot: () => () => {},
        inject: () => () => {},
        register: () => () => {},
      })
      ctx.provide('locale' as never, {
        register: () => () => {},
        bind: () => (k: string) => k,
      })
      ctx.provide('configForms' as never, {
        get: () => ({
          subscribe: () => () => {},
          getSnapshot: () => ({ value: {}, dirty: false, saving: false }),
          set: () => {},
          save: async () => {},
        }),
      })
      ctx.plugin(GroupChatClientPlugin)
      await sleep(30)

      const client = (
        ctx as unknown as { get(k: 'apsisGroupChatClient'): ApsisGroupChatClientService }
      ).get('apsisGroupChatClient')

      const errors: GroupRoomStreamError[] = []
      const receivedEvents: GroupRoomStreamEvent[] = []
      const unsub = client.subscribeRoomStream('s1', ev => receivedEvents.push(ev), {
        onError: err => errors.push(err),
      })
      const es = FakeEventSource.instances[0]!

      // 0) R2-B-P2-05: Correlated retry error frame passes `agentId` & `retryOfMessageId` cleanly through client stream
      es.onmessage?.({
        data: JSON.stringify({
          type: 'error',
          sessionId: 's1',
          code: 'APSIS_GROUP_RETRY_CANCELLED',
          message: 'Retry cancelled',
          agentId: 'liora',
          retryOfMessageId: 'm_fail_1',
        }),
      } as MessageEvent)
      expect(receivedEvents).toEqual([
        {
          type: 'error',
          sessionId: 's1',
          code: 'APSIS_GROUP_RETRY_CANCELLED',
          message: 'Retry cancelled',
          agentId: 'liora',
          retryOfMessageId: 'm_fail_1',
        },
      ])

      // 1) Transient disconnect (readyState === 0 CONNECTING) with bare DOM Event (NOT instanceof Error)
      const rawDomEvt1 = { type: 'error' } as Event
      es.readyState = 0
      es.onerror?.(rawDomEvt1)

      // 2) Permanent close (readyState === 2 CLOSED) with bare DOM Event
      const rawDomEvt2 = { type: 'error' } as Event
      es.readyState = 2
      es.onerror?.(rawDomEvt2)

      expect(errors).toHaveLength(2)
      expect(errors[0]).toBeInstanceOf(Error)
      expect(errors[0]!.name).toBe('GroupRoomStreamError')
      expect(errors[0]!.code).toBe('APSIS_GROUP_STREAM_DISCONNECTED')
      expect(errors[0]!.sessionId).toBe('s1')
      expect(errors[0]!.readyState).toBe(0)
      expect(errors[0]!.cause).toBe(rawDomEvt1)

      expect(errors[1]).toBeInstanceOf(Error)
      expect(errors[1]!.name).toBe('GroupRoomStreamError')
      expect(errors[1]!.code).toBe('APSIS_GROUP_STREAM_CLOSED')
      expect(errors[1]!.sessionId).toBe('s1')
      expect(errors[1]!.readyState).toBe(2)
      expect(errors[1]!.cause).toBe(rawDomEvt2)

      unsub()

      // Verify both retrySpeaker overloads
      const r1 = await client.retrySpeaker({ sessionId: 's1', messageId: 'm_fail_1' })
      expect(r1.accepted).toBe(true)
      expect(r1.retryOfMessageId).toBe('m_fail_1')

      const r2 = await client.retrySpeaker('s1', { agentId: 'liora' })
      expect(r2.accepted).toBe(true)

      const retryCalls = fetchCalls.filter(
        c => c.url === GROUP_CHAT_ACTIONS_PATH && (c.body as { action?: string })?.action === 'retry_speaker',
      )
      expect(retryCalls).toHaveLength(2)
      expect(retryCalls[0]!.body).toEqual({
        action: 'retry_speaker',
        sessionId: 's1',
        messageId: 'm_fail_1',
      })
      expect(retryCalls[1]!.body).toEqual({
        action: 'retry_speaker',
        sessionId: 's1',
        agentId: 'liora',
      })
    } finally {
      await ctx.fiber.dispose().catch(() => {})
      ;(globalThis as { fetch: unknown }).fetch = origFetch
      ;(globalThis as { EventSource?: unknown }).EventSource = origEventSource
    }
  })

  it('Task 7: keeps zh/en locale dictionaries 1:1 symmetric and free of internal engineering jargon', () => {
    const zhKeys = Object.keys(localeZh).sort()
    const enKeys = Object.keys(localeEn).sort()
    expect(zhKeys).toEqual(enKeys)

    const zhJson = JSON.parse(
      readFileSync(resolve(here, '../locale/zh.json'), 'utf8'),
    ) as Record<string, unknown>
    const enJson = JSON.parse(
      readFileSync(resolve(here, '../locale/en.json'), 'utf8'),
    ) as Record<string, unknown>

    const allCopy = [
      ...Object.values(localeZh),
      ...Object.values(localeEn),
      JSON.stringify(zhJson),
      JSON.stringify(enJson),
    ].join('\n')

    const forbiddenJargon = [
      '纯函数',
      'maxRelayHops',
      'Phase 4',
      '松耦合',
      '零跨人泄露',
      'shared/facts.md',
      'loose coupling',
      'zero cross-agent',
    ]
    for (const term of forbiddenJargon) {
      expect(allCopy).not.toContain(term)
    }
  })

  it('A-P1-02: native ReactLoopAgent resumed room keeps strictly monotonic turns across send -> retry -> send (S1 E1 -> S2 E2 -> S3 E3)', async () => {
    const root = makeTempDir('apsis-ux5-native-resume-')
    const persistenceRoot = join(root, 'sessions')
    const dshHome = join(root, 'dsh')
    let failBoom = true

    const boot = async () => {
      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(Projections)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop, {})
      await ctx.plugin(JsonlPersistence, { root: persistenceRoot, compression: 'none' })

      class NativeResumeAdapter extends LlmAdapter {
        override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
          return Promise.resolve({ provider, id: model, name: model })
        }
        override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          if (options.model === 'boom-m' && failBoom) {
            yield {
              type: 'finish',
              reason: { kind: 'error', failure: { code: 'TEMP_503', message: 'boom down' } },
            }
            return
          }
          const text = `OK from ${options.model}`
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.effect(() => ctx.llm.registerAdapter(['mock'], new NativeResumeAdapter()))
      ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
      ctx.plugin(AgentProfilePlugin, { dshHomeDir: dshHome })
      ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only', defaultMaxRelayHops: 2 })
      await sleep(80)
      return ctx
    }

    let sid = ''
    let failedMsgId = ''

    const ctx1 = await boot()
    try {
      ctx1.apsisAgentProfile.createProfile({
        agentId: 'boom',
        displayName: '洛洛',
        bio: 'A',
        primaryModel: { provider: 'mock', model: 'boom-m' },
        initialPersonaContent: 'Liora',
      })
      ctx1.apsisAgentProfile.createProfile({
        agentId: 'ok',
        displayName: '澄澄',
        bio: 'B',
        primaryModel: { provider: 'mock', model: 'ok-m' },
        initialPersonaContent: 'Clair',
      })
      const room = await ctx1.apsisGroupChat.createGroupSession({
        title: 'Native Resume Retry Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
      })
      sid = room.sessionId

      // Turn 1: boom fails, ok replies -> S1 E1
      const t1 = await ctx1.apsisGroupChat.sendGroupMessage(sid, '@boom @ok Turn 1 question')
      expect(t1.turn).toBe(1)
      expect(t1.spokenAgentIds).toEqual(['ok'])
      const speakers1 = ctx1.apsisGroupChat.getGroupSpeakers(sid)
      failedMsgId = Object.values(speakers1).find(s => s.agentId === 'boom' && s.error)!.messageId
    } finally {
      await ctx1.fiber.dispose()
    }

    // Boot 2: resume room NATIVELY as a DSH `ReactLoopAgent`
    failBoom = false
    const ctx2 = await boot()
    try {
      const resumed = await ctx2.agents.resume({
        resumeSessionId: sid as SessionId,
        agentOptions: { provider: 'mock', model: 'ok-m' },
      })
      expect(resumed.agent.id).toBe(sid)

      // Turn 2: retry `boom` through native `ReactLoopAgent` -> S2 E2
      const retryRes = await ctx2.apsisGroupChat.retryGroupSpeaker(sid, { messageId: failedMsgId })
      expect(retryRes.turn).toBe(2)
      expect(retryRes.spokenAgentIds).toEqual(['boom'])

      // Turn 3: normal human message on the SAME native `ReactLoopAgent` -> MUST open S3 E3 (never duplicate turn 2!)
      const t3 = await ctx2.apsisGroupChat.sendGroupMessage(sid, '@ok Turn 3 follow-up')
      expect(t3.turn).toBe(3)
      expect(t3.spokenAgentIds).toEqual(['ok'])

      const session2 = ctx2.sessions.get(sid as SessionId)!
      const turnBoundaries = session2
        .snapshotEvents()
        .filter(e => e.type === 'turn/start' || e.type === 'turn/end')
        .map(e => `${e.type === 'turn/start' ? 'S' : 'E'}${String(e.data.turn)}`)
      expect(turnBoundaries).toEqual(['S1', 'E1', 'S2', 'E2', 'S3', 'E3'])
    } finally {
      await ctx2.fiber.dispose()
    }
  })

  it('A-P1-03: direct agentless mode shares turnQueueTail so retry and concurrent send_message serialize strictly (S1 E1 S2 E2 S3 E3)', async () => {
    const root = makeTempDir('apsis-ux5-direct-serial-')
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)

    let failBoom = true
    let releaseRetryStream!: () => void
    let retryStreamStarted!: () => void
    const retryStartedP = new Promise<void>(r => {
      retryStreamStarted = r
    })
    const retryHoldP = new Promise<void>(r => {
      releaseRetryStream = r
    })

    class DirectSerialAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: model })
      }
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (options.model === 'boom-m' && failBoom) {
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { code: 'ERR', message: 'boom down' } },
          }
          return
        }
        if (options.model === 'boom-m') {
          retryStreamStarted()
          await retryHoldP
        }
        const text = `Direct reply from ${options.model}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new DirectSerialAdapter()))
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    // No AgentRegistry -> pure `direct` mode; disable active-stream abort so Turn 2 finishes naturally before Turn 3 opens
    ctx.plugin(GroupChatPlugin, {
      defaultRoutingMode: 'mention_only',
      defaultMaxRelayHops: 2,
      interruptActiveStreamOnUserMessage: false,
    })
    await sleep(60)

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'boom',
        displayName: '洛洛',
        bio: 'A',
        primaryModel: { provider: 'mock', model: 'boom-m' },
        initialPersonaContent: 'Liora',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'ok',
        displayName: '澄澄',
        bio: 'B',
        primaryModel: { provider: 'mock', model: 'ok-m' },
        initialPersonaContent: 'Clair',
      })

      const room = await ctx.apsisGroupChat.createGroupSession({
        title: 'Direct Mode Serial Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
      })
      await expect(ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '@boom first fail')).rejects.toThrow()
      const failedId = Object.values(ctx.apsisGroupChat.getGroupSpeakers(room.sessionId)).find(
        s => s.agentId === 'boom' && s.error,
      )!.messageId

      failBoom = false
      const retryReceipt = await ctx.apsisGroupChat.enqueueRetryGroupSpeaker(room.sessionId, {
        messageId: failedId,
      })
      expect(retryReceipt.mode).toBe('direct')
      await retryStartedP

      // Enqueue a normal human message WHILE the direct retry is still streaming
      const sendReceipt = ctx.apsisGroupChat.enqueueGroupMessage(room.sessionId, '@ok queued behind retry')
      expect(sendReceipt.mode).toBe('direct')
      await sleep(30)

      // Release the slow retry -> Turn 2 MUST close BEFORE Turn 3 opens!
      releaseRetryStream()

      const session = ctx.sessions.get(room.sessionId as SessionId)!
      await waitUntil(() => {
        const ends = session.snapshotEvents().filter(e => e.type === 'turn/end')
        return ends.length >= 3
      }, '3 serialized turns in direct mode')

      const seq = session
        .snapshotEvents()
        .filter(e => e.type === 'turn/start' || e.type === 'turn/end')
        .map(e => `${e.type === 'turn/start' ? 'S' : 'E'}${String(e.data.turn)}`)
      expect(seq).toEqual(['S1', 'E1', 'S2', 'E2', 'S3', 'E3'])
    } finally {
      releaseRetryStream()
      await ctx.fiber.dispose()
    }
  })

  it('A-P1-04: reconstructs original turn context across later turns + compaction (preserving prompt, attachment, historical persona) and returns 409 when unrecoverable', async () => {
    const root = makeTempDir('apsis-ux5-retry-ctx-')
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(LocalAttachmentStore, { root: join(root, 'attachments') })

    let failBoom = true
    const capturedRequests: GenerateOptions[] = []
    class ContextCaptureAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          inputModalities: ['text', 'image'],
        })
      }
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        capturedRequests.push(options)
        if (options.model === 'boom-m' && failBoom) {
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { code: 'TEMP_FAIL', message: 'boom failed' } },
          }
          return
        }
        const text = `Recovered reply from ${options.model}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new ContextCaptureAdapter()))
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only', defaultMaxRelayHops: 2 })
    await sleep(60)

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'boom',
        displayName: '洛洛',
        bio: 'A',
        primaryModel: { provider: 'mock', model: 'boom-m' },
        initialPersonaContent: 'Liora',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'ok',
        displayName: '澄澄',
        bio: 'B',
        primaryModel: { provider: 'mock', model: 'ok-m' },
        initialPersonaContent: 'Clair',
      })
      const p1 = ctx.apsisAgentProfile.createUserPersona({
        personaId: 'persona-turn1',
        displayName: '团子一号',
        bio: 'Turn 1 bio',
      })
      const p2 = ctx.apsisAgentProfile.createUserPersona({
        personaId: 'persona-turn2',
        displayName: '团子二号',
        bio: 'Turn 2 bio',
      })

      const room = await ctx.apsisGroupChat.createGroupSession({
        title: 'Retry Boundary Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
        userPersonaId: p1.personaId,
      })

      // Turn 1: original prompt + PNG attachment under Persona 1 (`团子一号`) -> boom fails!
      const t1 = await ctx.apsisGroupChat.sendGroupMessage(
        room.sessionId,
        '@boom @ok ORIGINAL_TURN1_PROMPT_ALPHA',
        {
          attachments: [
            {
              kind: 'image',
              name: 'turn1-diagram.png',
              mimeType: 'image/png',
              dataBase64: VALID_1X1_PNG_BASE64,
            },
          ],
        },
      )
      expect(t1.spokenAgentIds).toEqual(['ok'])
      const failedTurn1Id = Object.values(ctx.apsisGroupChat.getGroupSpeakers(room.sessionId)).find(
        s => s.agentId === 'boom' && s.error,
      )!.messageId

      // Switch persona to Persona 2 (`团子二号`), run subsequent Turn 2 + Turn 3 + neutral compaction!
      ctx.apsisGroupChat.updateGroupRoster(room.sessionId, { userPersonaId: p2.personaId })
      await ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '@ok LATER_TURN2_SECRET_NOISE')
      await ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '@ok LATER_TURN3_EXTRA_NOISE')

      const compactRes = await ctx.apsisGroupChat.compactGroupSession(room.sessionId, {
        keepRecentMessages: 1,
        customSummarize: async () => '- LATER_COMPACTION_SUMMARY_MARKER',
      })
      expect(compactRes.compacted).toBe(true)

      // Retry Turn 1's failed reply once more while still failing (creating a chained `retryOfMessageId`)
      const reqCountBeforeChain = capturedRequests.length
      await expect(
        ctx.apsisGroupChat.retryGroupSpeaker(room.sessionId, { messageId: failedTurn1Id }),
      ).rejects.toThrow()
      const chainedFailedId = Object.values(ctx.apsisGroupChat.getGroupSpeakers(room.sessionId)).find(
        s => s.agentId === 'boom' && s.retryOfMessageId === failedTurn1Id && s.error,
      )!.messageId
      expect(capturedRequests.length).toBe(reqCountBeforeChain + 1)

      // Now flip boom to succeed and retry the CHAINED failed message -> must trace back to Turn 1!
      failBoom = false
      const reqCountBeforeSuccess = capturedRequests.length
      const retrySuccess = await ctx.apsisGroupChat.retryGroupSpeaker(room.sessionId, {
        messageId: chainedFailedId,
      })
      expect(retrySuccess.spokenAgentIds).toEqual(['boom'])

      const retryReq = capturedRequests[reqCountBeforeSuccess]!
      const retryReqStr = JSON.stringify(retryReq.messages)
      // Must retain original Turn 1 prompt, image attachment, and Turn 1 historical human persona
      expect(retryReqStr).toContain('ORIGINAL_TURN1_PROMPT_ALPHA')
      expect(retryReqStr).toContain('团子一号')
      const hasImageBlock = retryReq.messages.some(m => m.content.some(b => b.type === 'image'))
      expect(hasImageBlock).toBe(true)
      // Must completely isolate Turn 2, Turn 3, and the subsequent compaction!
      expect(retryReqStr).not.toContain('LATER_TURN2_SECRET_NOISE')
      expect(retryReqStr).not.toContain('LATER_TURN3_EXTRA_NOISE')
      expect(retryReqStr).not.toContain('LATER_COMPACTION_SUMMARY_MARKER')
      expect(retryReqStr).not.toContain('团子二号')
      // R2-P1-01: System prompt MUST also use Turn 1 historical identity and NEVER leak Persona 2's name or bio!
      expect(retryReq.system).toContain('团子一号')
      expect(retryReq.system).toContain('Turn 1 bio')
      expect(retryReq.system).not.toContain('团子二号')
      expect(retryReq.system).not.toContain('Turn 2 bio')

      // R2-P1-01 (no historical bio case): Room initially had NO explicit bio or persona, then switched
      // to Persona 2 (`团子二号` + `Turn 2 bio`); retrying Turn 1 MUST NOT inject Persona 2's name or bio into system prompt!
      failBoom = true
      const noBioRoom = await ctx.apsisGroupChat.createGroupSession({
        title: 'No Historical Bio Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
      })
      await expect(
        ctx.apsisGroupChat.sendGroupMessage(noBioRoom.sessionId, '@boom NO_BIO_TURN1_PROMPT'),
      ).rejects.toThrow()
      const noBioFailedId = Object.values(ctx.apsisGroupChat.getGroupSpeakers(noBioRoom.sessionId)).find(
        s => s.agentId === 'boom' && s.error,
      )!.messageId

      ctx.apsisGroupChat.updateGroupRoster(noBioRoom.sessionId, { userPersonaId: p2.personaId })
      await ctx.apsisGroupChat.sendGroupMessage(noBioRoom.sessionId, '@ok AFTER_SWITCH_TURN2')

      failBoom = false
      const reqCountBeforeNoBioRetry = capturedRequests.length
      const noBioRetry = await ctx.apsisGroupChat.retryGroupSpeaker(noBioRoom.sessionId, {
        messageId: noBioFailedId,
      })
      expect(noBioRetry.spokenAgentIds).toEqual(['boom'])
      const noBioRetryReq = capturedRequests[reqCountBeforeNoBioRetry]!
      expect(noBioRetryReq.system).not.toContain('团子二号')
      expect(noBioRetryReq.system).not.toContain('Turn 2 bio')
      expect(JSON.stringify(noBioRetryReq.messages)).toContain('NO_BIO_TURN1_PROMPT')
      expect(JSON.stringify(noBioRetryReq.messages)).not.toContain('AFTER_SWITCH_TURN2')

      // R2-P2-03: Broken parent link or cyclic `retryOfMessageId` chain MUST reject with 409 APSIS_GROUP_RETRY_UNAVAILABLE
      const brokenChainRoom = await ctx.apsisGroupChat.createGroupSession({
        title: 'Broken Chain Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
      })
      const brokenSession = ctx.sessions.get(brokenChainRoom.sessionId as SessionId)!
      brokenSession.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: '@boom dummy latest prompt' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      const brokenParentMsg = createAssistantMessage({
        content: [],
        source: { provider: 'mock', model: 'boom-m' },
      })
      brokenSession.append(
        'assistant/message',
        { turn: 2, step: 1, message: brokenParentMsg, stream: [] },
        { surfaceOp: 'append' },
      )
      appendPluginRecord(brokenSession, 'plugin:apsis-group-chat/turn-speaker', {
        turn: 2,
        messageId: String(brokenParentMsg.id),
        agentId: 'boom',
        displayName: '洛洛',
        relayHop: 1,
        retryOfMessageId: 'missing-original-msg-id',
        error: { code: 'ERR', message: 'boom' },
      })
      await expect(
        ctx.apsisGroupChat.retryGroupSpeaker(brokenChainRoom.sessionId, {
          messageId: String(brokenParentMsg.id),
        }),
      ).rejects.toMatchObject({
        code: 'APSIS_GROUP_RETRY_UNAVAILABLE',
        statusCode: 409,
      })

      const cycA = createAssistantMessage({
        content: [],
        source: { provider: 'mock', model: 'boom-m' },
      })
      const cycB = createAssistantMessage({
        content: [],
        source: { provider: 'mock', model: 'boom-m' },
      })
      brokenSession.append(
        'assistant/message',
        { turn: 3, step: 1, message: cycA, stream: [] },
        { surfaceOp: 'append' },
      )
      brokenSession.append(
        'assistant/message',
        { turn: 4, step: 1, message: cycB, stream: [] },
        { surfaceOp: 'append' },
      )
      appendPluginRecord(brokenSession, 'plugin:apsis-group-chat/turn-speaker', {
        turn: 3,
        messageId: String(cycA.id),
        agentId: 'boom',
        displayName: '洛洛',
        relayHop: 1,
        retryOfMessageId: String(cycB.id),
        error: { code: 'ERR', message: 'cycle a' },
      })
      appendPluginRecord(brokenSession, 'plugin:apsis-group-chat/turn-speaker', {
        turn: 4,
        messageId: String(cycB.id),
        agentId: 'boom',
        displayName: '洛洛',
        relayHop: 1,
        retryOfMessageId: String(cycA.id),
        error: { code: 'ERR', message: 'cycle b' },
      })
      await expect(
        ctx.apsisGroupChat.retryGroupSpeaker(brokenChainRoom.sessionId, {
          messageId: String(cycA.id),
        }),
      ).rejects.toMatchObject({
        code: 'APSIS_GROUP_RETRY_UNAVAILABLE',
        statusCode: 409,
      })

      // Unrecoverable boundary: room whose only history before the failed reply is a checkpoint with no surviving public prompt -> 409 APSIS_GROUP_RETRY_UNAVAILABLE
      const prunedRoom = await ctx.apsisGroupChat.createGroupSession({
        title: 'Pruned Boundary Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
      })
      const prunedSession = ctx.sessions.get(prunedRoom.sessionId as SessionId)!
      const orphanFailedMsg = createAssistantMessage({
        content: [],
        source: { provider: 'mock', model: 'boom-m' },
      })
      prunedSession.append(
        'assistant/message',
        { turn: 1, step: 1, message: orphanFailedMsg, stream: [] },
        { surfaceOp: 'append' },
      )
      appendPluginRecord(prunedSession, 'plugin:apsis-group-chat/turn-speaker', {
        turn: 1,
        messageId: String(orphanFailedMsg.id),
        agentId: 'boom',
        displayName: '洛洛',
        relayHop: 1,
        error: { code: 'ERR', message: 'boom' },
      })
      await expect(
        ctx.apsisGroupChat.retryGroupSpeaker(prunedRoom.sessionId, {
          messageId: String(orphanFailedMsg.id),
        }),
      ).rejects.toMatchObject({
        code: 'APSIS_GROUP_RETRY_UNAVAILABLE',
        statusCode: 409,
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('A-P1-05 & A-P1-06: releases busy state on early-exit retry errors and rejects deleted partner profiles with 400 (0 LLM/memory calls)', async () => {
    const root = makeTempDir('apsis-ux5-early-del-')
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(Projections)
    await ctx.plugin(AgentRegistry)

    let llmCalls = 0
    let failBoom = true
    class GuardAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: model })
      }
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        llmCalls += 1
        if (options.model === 'boom-m' && failBoom) {
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { code: 'ERR', message: 'boom failed' } },
          }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Recovered' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Recovered' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new GuardAdapter()))

    const memorySearchAgents: string[] = []
    ctx.provide('apsisMemory' as never, {
      isDisposed: false,
      isMemoryEnabled: () => true,
      isSharePublicFactsEnabled: () => false,
      getSessionMode: () => 'readonly',
      setSessionMode: () => {},
      buildFrozenMemoryForAgent: (agentId: string) => {
        memorySearchAgents.push(`frozen:${agentId}`)
        return ''
      },
      searchMemory: async (opts: { agentId?: string }) => {
        if (opts.agentId) memorySearchAgents.push(`search:${opts.agentId}`)
        return { hits: [] }
      },
    })

    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, {
      defaultRoutingMode: 'mention_only',
      defaultMaxRelayHops: 2,
      enablePerTurnMemoryRecall: true,
    })
    await sleep(60)

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'boom',
        displayName: '洛洛',
        bio: 'A',
        primaryModel: { provider: 'mock', model: 'boom-m' },
        initialPersonaContent: 'Liora',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'ok',
        displayName: '澄澄',
        bio: 'B',
        primaryModel: { provider: 'mock', model: 'ok-m' },
        initialPersonaContent: 'Clair',
      })

      const room = await ctx.apsisGroupChat.createGroupSession({
        title: 'Guard Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
      })
      await expect(ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '@boom trigger fail')).rejects.toThrow()
      const failedId = Object.values(ctx.apsisGroupChat.getGroupSpeakers(room.sessionId)).find(
        s => s.agentId === 'boom' && s.error,
      )!.messageId

      // 1) A-P1-05: Clear boom's model so retry exits early on `!route` (no model available)
      ctx.apsisAgentProfile.updateProfile('boom', { primaryModel: null })
      await expect(
        ctx.apsisGroupChat.retryGroupSpeaker(room.sessionId, { messageId: failedId }),
      ).rejects.toThrow(/No provider\/model available/)

      // Room MUST NOT stay stuck busy (409); restoring model & retrying must succeed cleanly!
      expect(ctx.apsisGroupChat.getRelayState(room.sessionId).phase).toBe('idle')
      ctx.apsisAgentProfile.updateProfile('boom', {
        primaryModel: { provider: 'mock', model: 'boom-m' },
      })
      failBoom = false
      const recovered = await ctx.apsisGroupChat.retryGroupSpeaker(room.sessionId, {
        messageId: failedId,
      })
      expect(recovered.spokenAgentIds).toEqual(['boom'])

      // 2) A-P1-06: Delete `boom` profile while it remains in room's historical memberAgentIds
      ctx.apsisAgentProfile.deleteProfile('boom')
      const llmBeforeDeletedRetry = llmCalls
      const memBeforeDeletedRetry = memorySearchAgents.length

      await expect(
        ctx.apsisGroupChat.retryGroupSpeaker(room.sessionId, { messageId: failedId }),
      ).rejects.toMatchObject({
        code: 'APSIS_GROUP_BAD_REQUEST',
        statusCode: 400,
      })
      // Must NOT fall back to default model or query deleted partner's private memory!
      expect(llmCalls).toBe(llmBeforeDeletedRetry)
      expect(memorySearchAgents.length).toBe(memBeforeDeletedRetry)
      expect(ctx.apsisGroupChat.getRelayState(room.sessionId).phase).toBe('idle')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('A-P2-01, A-P2-02 & A-P2-03: drains async init on delete, rolls back cold init write handles & clears stale init errors, avoids [object Object] cancel strings, and interrupts GroupSessionAgent retry on human input', async () => {
    const root = makeTempDir('apsis-ux5-p2-suite-')
    const persistenceRoot = join(root, 'sessions')
    const dshHome = join(root, 'dsh')

    // Verify cancel-cause object formatting directly (never "[object Object]")
    expect(formatErrorMessage({ kind: 'user' })).toBe('Operation cancelled (user)')
    expect(formatErrorMessage({ kind: 'disposed' })).toBe('Operation cancelled (disposed)')

    let failBoom = true
    let slowBoomMs = 0
    let retryStreamAborted = false
    let retryStreamEntered: (() => void) | null = null

    const boot = async () => {
      const ctx = new Context()
      await ctx.plugin(FsLocal)
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(Projections)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(WorkingDirectoryService, { defaultDirectory: root })
      await ctx.plugin(LocalFileReferenceService)
      await ctx.plugin(JsonlPersistence, { root: persistenceRoot, compression: 'none' })

      class InterruptibleAdapter extends LlmAdapter {
        override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
          return Promise.resolve({ provider, id: model, name: model })
        }
        override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          if (options.model === 'boom-m' && failBoom) {
            yield {
              type: 'finish',
              reason: { kind: 'error', failure: { code: 'ERR', message: 'boom err' } },
            }
            return
          }
          if (options.model === 'boom-m' && slowBoomMs > 0) {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text: 'Slow partial...' }
            retryStreamEntered?.()
            await new Promise<void>(resolveWait => {
              const t = setTimeout(resolveWait, slowBoomMs)
              options.signal?.addEventListener(
                'abort',
                () => {
                  retryStreamAborted = true
                  clearTimeout(t)
                  resolveWait()
                },
                { once: true },
              )
            })
            if (options.signal?.aborted) {
              throw Object.assign(new Error('aborted'), { name: 'AbortError' })
            }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Slow partial...' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          const text = `Reply from ${options.model}`
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.effect(() => ctx.llm.registerAdapter(['mock'], new InterruptibleAdapter()))
      ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
      ctx.plugin(AgentProfilePlugin, { dshHomeDir: dshHome })
      ctx.plugin(GroupChatPlugin, {
        defaultRoutingMode: 'mention_only',
        defaultMaxRelayHops: 2,
        interruptActiveStreamOnUserMessage: true,
      })
      await sleep(80)
      return ctx
    }

    let coldRoomId = ''
    const ctx1 = await boot()
    try {
      ctx1.apsisAgentProfile.createProfile({
        agentId: 'boom',
        displayName: '洛洛',
        bio: 'A',
        primaryModel: { provider: 'mock', model: 'boom-m' },
        initialPersonaContent: 'Liora',
      })
      ctx1.apsisAgentProfile.createProfile({
        agentId: 'ok',
        displayName: '澄澄',
        bio: 'B',
        primaryModel: { provider: 'mock', model: 'ok-m' },
        initialPersonaContent: 'Clair',
      })

      // 1) A-P2-01: Delete room while async `agent/created` is in flight -> waits for init to unwind BEFORE disposing scope
      let initEntered!: () => void
      const initEnteredP = new Promise<void>(r => {
        initEntered = r
      })
      let listenerObservedDisposedScope = false
      let slowInitAgent: object | undefined
      const sysPrompt1 = (
        ctx1 as unknown as {
          systemPrompt: {
            layers: { peek(scope: object | undefined): { sections: { has(k: string): boolean } } | undefined }
          }
        }
      ).systemPrompt
      const unsubSlowInit = ctx1.on('agent/created', async ({ agent, signal }) => {
        if (slowInitAgent !== undefined) return
        slowInitAgent = agent
        initEntered()
        await new Promise<void>(resolveWait => {
          const timer = setTimeout(resolveWait, 150)
          signal?.addEventListener(
            'abort',
            () => {
              // Brief async yield before exiting; scope MUST still be live while listener runs!
              setTimeout(() => {
                clearTimeout(timer)
                resolveWait()
              }, 20)
            },
            { once: true },
          )
        })
        if (sysPrompt1.layers.peek(agent) === undefined) {
          listenerObservedDisposedScope = true
        }
      })

      const deletingInitRoom = await ctx1.apsisGroupChat.createGroupSession({
        title: 'Deleting While Init',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
      })
      await initEnteredP
      const delRes = await ctx1.apsisGroupChat.deleteGroupSession(deletingInitRoom.sessionId)
      unsubSlowInit()
      expect(delRes.deleted).toBe(true)
      expect(listenerObservedDisposedScope).toBe(false)
      expect(sysPrompt1.layers.peek(slowInitAgent)).toBeUndefined()
      expect(ctx1.apsisGroupChat.getSnapshot().lastError).toBeNull()

      // 2) A-P2-03: GroupSessionAgent retry honors immediate human-interruption brake!
      const brakeRoom = await ctx1.apsisGroupChat.createGroupSession({
        title: 'Brake Retry Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
      })
      await expect(ctx1.apsisGroupChat.sendGroupMessage(brakeRoom.sessionId, '@boom fail first')).rejects.toThrow()
      const failedBrakeId = Object.values(ctx1.apsisGroupChat.getGroupSpeakers(brakeRoom.sessionId)).find(
        s => s.agentId === 'boom' && s.error,
      )!.messageId

      failBoom = false
      slowBoomMs = 2500
      retryStreamAborted = false
      const enteredRetryP = new Promise<void>(r => {
        retryStreamEntered = r
      })
      const startMs = Date.now()
      const retryPromise = ctx1.apsisGroupChat.retryGroupSpeaker(brakeRoom.sessionId, {
        messageId: failedBrakeId,
      })
      await enteredRetryP

      // Send a new human message while retry is streaming -> MUST abort retry promptly & reply on Turn 3!
      const interruptSendPromise = ctx1.apsisGroupChat.sendGroupMessage(
        brakeRoom.sessionId,
        '@ok urgent interruption',
      )
      const [retryRes, interruptRes] = await Promise.all([retryPromise, interruptSendPromise])
      const elapsedMs = Date.now() - startMs

      expect(retryStreamAborted).toBe(true)
      expect(retryRes.interrupted).toBe(true)
      expect(elapsedMs).toBeLessThan(1500)
      expect(interruptRes.spokenAgentIds).toEqual(['ok'])
      expect(ctx1.apsisGroupChat.getSnapshot().lastError?.message ?? '').not.toContain('[object Object]')

      // 3) Seed a room for Phase 2 cold-room open failure rollback (`A-P2-02`)
      slowBoomMs = 0
      const coldSeed = await ctx1.apsisGroupChat.createGroupSession({
        title: 'Cold Open Rollback Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
      })
      coldRoomId = coldSeed.sessionId
      await ctx1.apsisGroupChat.sendGroupMessage(coldRoomId, '@ok seed persisted turn')
    } finally {
      await ctx1.fiber.dispose()
    }

    // Boot 2: Cold room `openGroupSession` fails on `agent/created` -> MUST close write handle & roll back to `indexed`,
    // then next `openGroupSession` succeeds cleanly and clears stale init error!
    const ctx2 = await boot()
    try {
      await ctx2.apsisGroupChat.refreshPersistedGroups()
      expect(ctx2.apsisGroupChat.getGroup(coldRoomId)?.state).toBe('indexed')

      let failOnce = true
      const unsubOnce = ctx2.on('agent/created', () => {
        if (failOnce) {
          failOnce = false
          throw new Error('transient cold open failure')
        }
      })
      await expect(ctx2.apsisGroupChat.openGroupSession(coldRoomId)).rejects.toThrow(
        /transient cold open failure/,
      )
      unsubOnce()

      // Must have rolled back cleanly to `indexed` with no live session/agent or stranded write handle!
      expect(ctx2.sessions.get(coldRoomId as SessionId)).toBeUndefined()
      expect(ctx2.agents.get(coldRoomId as SessionId)).toBeUndefined()
      expect(ctx2.apsisGroupChat.getGroup(coldRoomId)?.state).toBe('indexed')

      // Re-opening immediately MUST acquire the write handle cleanly without SessionAlreadyOwnedError!
      const reopened = await ctx2.apsisGroupChat.openGroupSession(coldRoomId)
      expect(reopened.state).toBe('loaded')
      const followUp = await ctx2.apsisGroupChat.sendGroupMessage(coldRoomId, '@ok reopened and working')
      expect(followUp.spokenAgentIds).toEqual(['ok'])
    } finally {
      await ctx2.fiber.dispose()
    }
  })

  it('R2-P1-02 & R2-P2-04: native ReactLoopAgent wakes queued human messages after a failing retry AND recovers busy lock if turn/start fails before inbox claim', async () => {
    const root = makeTempDir('apsis-ux5-r2-native-')
    const persistenceRoot = join(root, 'sessions')
    const dshHome = join(root, 'dsh')
    let failBoom = true
    let holdBoomMs = 0

    const boot = async () => {
      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(Projections)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop, {})
      await ctx.plugin(JsonlPersistence, { root: persistenceRoot, compression: 'none' })

      class FlakyNativeAdapter extends LlmAdapter {
        override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
          return Promise.resolve({ provider, id: model, name: model })
        }
        override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          if (options.model === 'boom-m' && holdBoomMs > 0) {
            await sleep(holdBoomMs)
          }
          if (options.model === 'boom-m' && failBoom) {
            yield {
              type: 'finish',
              reason: { kind: 'error', failure: { code: 'BOOM_AGAIN', message: 'boom still down' } },
            }
            return
          }
          const text = `Native reply from ${options.model}`
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.effect(() => ctx.llm.registerAdapter(['mock'], new FlakyNativeAdapter()))
      ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
      ctx.plugin(AgentProfilePlugin, { dshHomeDir: dshHome })
      ctx.plugin(GroupChatPlugin, {
        defaultRoutingMode: 'mention_only',
        defaultMaxRelayHops: 2,
        interruptActiveStreamOnUserMessage: false,
      })
      await sleep(80)
      return ctx
    }

    let sid = ''
    let failedMsgId = ''
    const ctx1 = await boot()
    try {
      ctx1.apsisAgentProfile.createProfile({
        agentId: 'boom',
        displayName: '洛洛',
        bio: 'A',
        primaryModel: { provider: 'mock', model: 'boom-m' },
        initialPersonaContent: 'Liora',
      })
      ctx1.apsisAgentProfile.createProfile({
        agentId: 'ok',
        displayName: '澄澄',
        bio: 'B',
        primaryModel: { provider: 'mock', model: 'ok-m' },
        initialPersonaContent: 'Clair',
      })
      const room = await ctx1.apsisGroupChat.createGroupSession({
        title: 'Native R2 Recovery Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
      })
      sid = room.sessionId
      const t1 = await ctx1.apsisGroupChat.sendGroupMessage(sid, '@boom @ok Turn 1 initial')
      expect(t1.spokenAgentIds).toEqual(['ok'])
      failedMsgId = Object.values(ctx1.apsisGroupChat.getGroupSpeakers(sid)).find(
        s => s.agentId === 'boom' && s.error,
      )!.messageId
    } finally {
      await ctx1.fiber.dispose()
    }

    // Boot 2: resume natively via `ReactLoopAgent`
    const ctx2 = await boot()
    try {
      const resumed = await ctx2.agents.resume({
        resumeSessionId: sid as SessionId,
        agentOptions: { provider: 'mock', model: 'ok-m' },
      })
      const session2 = ctx2.sessions.get(sid as SessionId)!

      // 1) R2-P1-02: Retry FAILS AGAIN while a new human message is queued behind it -> MUST wake queued human message!
      failBoom = true
      holdBoomMs = 80
      const failingRetryP = ctx2.apsisGroupChat.retryGroupSpeaker(sid, { messageId: failedMsgId })
      await sleep(15)
      const queuedHumanP = ctx2.apsisGroupChat.sendGroupMessage(sid, '@ok Wake after failing retry')

      await expect(failingRetryP).rejects.toThrow(/boom still down/)
      const humanRes = await queuedHumanP
      expect(humanRes.turn).toBe(3)
      expect(humanRes.spokenAgentIds).toEqual(['ok'])
      expect(resumed.agent.inbox.nextTurn).toHaveLength(0)

      // 2) R2-P2-04: Simulate `turn/start` failing BEFORE `inbox.claim()` -> MUST clean up marker & release busy lock!
      holdBoomMs = 0
      failBoom = false
      const origAppend = session2.append.bind(session2)
      let failNextTurnStart = true
      ;(session2 as { append: typeof session2.append }).append = ((type: unknown, ...rest: unknown[]) => {
        if (failNextTurnStart && type === 'turn/start') {
          failNextTurnStart = false
          throw new Error('simulated turn/start write failure')
        }
        return (origAppend as (...args: unknown[]) => unknown)(type, ...rest)
      }) as typeof session2.append

      await expect(
        ctx2.apsisGroupChat.retryGroupSpeaker(sid, { messageId: failedMsgId }),
      ).rejects.toThrow(/simulated turn\/start write failure/)

      // No leftover marker in inbox and NOT permanently stuck with 409 APSIS_GROUP_BUSY!
      expect(resumed.agent.inbox.nextTurn).toHaveLength(0)
      const recovered = await ctx2.apsisGroupChat.retryGroupSpeaker(sid, { messageId: failedMsgId })
      expect(recovered.spokenAgentIds).toEqual(['boom'])
    } finally {
      await ctx2.fiber.dispose()
    }
  })

  it('R2-P2-01 & R2-P2-02: delete_group aborts in-flight cold open without wait cycle AND timeout teardown defers scope disposal until announceSettled', async () => {
    const root = makeTempDir('apsis-ux5-r2-scope-')
    const persistenceRoot = join(root, 'sessions')
    const dshHome = join(root, 'dsh')

    const boot = async (shutdownDrainTimeoutMs?: number) => {
      const ctx = new Context()
      await ctx.plugin(FsLocal)
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(Projections)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(WorkingDirectoryService, { defaultDirectory: root })
      await ctx.plugin(LocalFileReferenceService)
      await ctx.plugin(JsonlPersistence, { root: persistenceRoot, compression: 'none' })

      class SimpleAdapter extends LlmAdapter {
        override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
          return Promise.resolve({ provider, id: model, name: model })
        }
        override async *stream(): AsyncIterable<StreamChunk> {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: 'ok' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.effect(() => ctx.llm.registerAdapter(['mock'], new SimpleAdapter()))
      ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
      ctx.plugin(AgentProfilePlugin, { dshHomeDir: dshHome })
      ctx.plugin(GroupChatPlugin, {
        defaultRoutingMode: 'mention_only',
        ...(shutdownDrainTimeoutMs !== undefined
          ? ({ shutdownDrainTimeoutMs } as Record<string, unknown>)
          : {}),
      })
      await sleep(80)
      return ctx
    }

    let coldSid = ''
    const ctx1 = await boot()
    try {
      ctx1.apsisAgentProfile.createProfile({
        agentId: 'liora',
        displayName: '洛洛',
        bio: 'A',
        primaryModel: { provider: 'mock', model: 'm' },
        initialPersonaContent: 'Liora',
      })
      ctx1.apsisAgentProfile.createProfile({
        agentId: 'clair',
        displayName: '澄澄',
        bio: 'B',
        primaryModel: { provider: 'mock', model: 'm' },
        initialPersonaContent: 'Clair',
      })
      const room = await ctx1.apsisGroupChat.createGroupSession({
        title: 'Cold Delete Cycle Room',
        memberAgentIds: ['liora', 'clair'],
      })
      coldSid = room.sessionId
      await ctx1.apsisGroupChat.sendGroupMessage(coldSid, '@liora seed')
    } finally {
      await ctx1.fiber.dispose()
    }

    // Boot 2: R2-P2-01 (cold open listener waits ONLY on `signal` abort -> `delete_group` must abort it immediately!)
    const ctx2 = await boot(60)
    try {
      await ctx2.apsisGroupChat.refreshPersistedGroups()
      expect(ctx2.apsisGroupChat.getGroup(coldSid)?.state).toBe('indexed')

      let coldInitEntered!: () => void
      const coldInitEnteredP = new Promise<void>(r => {
        coldInitEntered = r
      })
      let coldSignalAborted = false
      const unsubColdHook = ctx2.on('agent/created', async ({ agent, signal }) => {
        if (String(agent.id).replace(/^s_/, '') !== coldSid) return
        coldInitEntered()
        // Intentionally blocks indefinitely UNLESS `signal` aborts!
        await new Promise<void>(resolveWait => {
          if (signal?.aborted) {
            coldSignalAborted = true
            resolveWait()
            return
          }
          signal?.addEventListener(
            'abort',
            () => {
              coldSignalAborted = true
              resolveWait()
            },
            { once: true },
          )
        })
      })

      const openOutcomeP = ctx2.apsisGroupChat
        .openGroupSession(coldSid)
        .then(() => null, err => err)
      await coldInitEnteredP

      const delStart = Date.now()
      const delRes = await ctx2.apsisGroupChat.deleteGroupSession(coldSid)
      const delElapsed = Date.now() - delStart
      unsubColdHook()

      expect(await openOutcomeP).toBeTruthy()
      expect(coldSignalAborted).toBe(true)
      expect(delRes.deleted).toBe(true)
      expect(delElapsed).toBeLessThan(1000)

      // R2-P2-02: Slow `agent/created` listener outlives 60ms drain timeout and registers an effect on `agent.ctx`
      // AFTER `delete_group` already returned -> scope MUST stay alive until listener exits, THEN auto-dispose!
      const sysPrompt2 = (
        ctx2 as unknown as {
          systemPrompt: {
            layers: { peek(scope: object | undefined): { sections: { has(k: string): boolean } } | undefined }
          }
        }
      ).systemPrompt

      let slowListenerEntered!: () => void
      const slowListenerEnteredP = new Promise<void>(r => {
        slowListenerEntered = r
      })
      let releaseSlowListener!: () => void
      const slowListenerGate = new Promise<void>(r => {
        releaseSlowListener = r
      })
      let slowAgentRef: { ctx: Context } | undefined
      let effectCreationError: unknown = null
      let slowListenerFinished = false

      const unsubSlowTimeout = ctx2.on('agent/created', async ({ agent }) => {
        if (slowAgentRef !== undefined) return
        slowAgentRef = agent as unknown as { ctx: Context }
        slowListenerEntered()
        await slowListenerGate
        try {
          agent.ctx.effect(() => () => {})
        } catch (err) {
          effectCreationError = err
        } finally {
          slowListenerFinished = true
        }
      })

      const slowRoom = await ctx2.apsisGroupChat.createGroupSession({
        title: 'Slow Timeout Scope Room',
        memberAgentIds: ['liora', 'clair'],
      })
      await slowListenerEnteredP

      // Delete returns promptly after the 60ms drain timeout (409 while DSH `announcing` defers detach)
      // while the slow listener is STILL paused on gate — and MUST NOT prematurely dispose scope!
      const delSlowStart = Date.now()
      await expect(ctx2.apsisGroupChat.deleteGroupSession(slowRoom.sessionId)).rejects.toMatchObject({
        code: 'APSIS_GROUP_BUSY',
        statusCode: 409,
      })
      expect(Date.now() - delSlowStart).toBeLessThan(800)
      expect(slowListenerFinished).toBe(false)

      // Now let the slow listener resume and create a scoped effect -> MUST NOT throw inactive context!
      releaseSlowListener()
      await waitUntil(() => slowListenerFinished, 'slow listener finished cleanly')
      unsubSlowTimeout()
      expect(effectCreationError).toBeNull()

      // Immediately after `announceSettled` resolves, the deferred scope disposal & detach MUST complete!
      await waitUntil(
        () =>
          sysPrompt2.layers.peek(slowAgentRef) === undefined &&
          ctx2.agents.get(slowRoom.sessionId as SessionId) === undefined,
        'deferred scope disposed and agent detached after announceSettled',
      )

      // Retrying delete now succeeds cleanly with `{ deleted: true }`!
      const delSlowRetry = await ctx2.apsisGroupChat.deleteGroupSession(slowRoom.sessionId)
      expect(delSlowRetry.deleted).toBe(true)
    } finally {
      await ctx2.fiber.dispose()
    }
  })

  it('R2-P2-05, R2-P2-06 & R2-B-P2-05: reserves GroupSessionAgent retry receipt turn, hydrates recall lazily per page & SSE subscriber, and emits correlated SSE error on pre-commit retry failure/cancel', async () => {
    const root = makeTempDir('apsis-ux5-r2-signals-')
    const http = createMockWebServer()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(Projections)
    await ctx.plugin(AgentRegistry)
    ctx.provide('webServer' as never, http.webServer)
    ctx.provide('connection' as never, { requestRejection: () => undefined })

    let failBoom = true
    let holdBoomMs = 0
    let resolveModelDelayMs = 0
    let modelGate: Promise<void> | null = null

    class SignalAdapter extends LlmAdapter {
      override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        if (resolveModelDelayMs > 0) await sleep(resolveModelDelayMs)
        return { provider, id: model, name: model }
      }
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (modelGate) {
          await Promise.race([
            modelGate,
            new Promise<void>(r => {
              if (options.signal?.aborted) {
                r()
                return
              }
              options.signal?.addEventListener('abort', () => r(), { once: true })
            }),
          ])
        }
        if (options.signal?.aborted) {
          throw Object.assign(new Error('aborted'), { name: 'AbortError' })
        }
        if (options.model === 'boom-m' && holdBoomMs > 0) {
          await new Promise<void>(r => {
            const t = setTimeout(r, holdBoomMs)
            options.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(t)
                r()
              },
              { once: true },
            )
          })
          if (options.signal?.aborted) {
            throw Object.assign(new Error('aborted'), { name: 'AbortError' })
          }
        }
        if (options.model === 'boom-m' && failBoom) {
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { code: 'BOOM_ERR', message: 'boom fail' } },
          }
          return
        }
        const text = `Signal reply from ${options.model}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new SignalAdapter()))

    // Spy memory provider for R2-P2-06 pagination + zero-subscriber skip verification
    const listMemoryCalls: Array<{ agentId?: string; scope?: string; offset?: number }> = []
    ctx.provide('apsisMemory' as never, {
      isDisposed: false,
      isMemoryEnabled: () => true,
      isSharePublicFactsEnabled: () => false,
      getSessionMode: () => 'readonly',
      setSessionMode: () => {},
      buildFrozenMemoryForAgent: () => '',
      searchMemory: async (opts: { agentId?: string }) => ({
        hits:
          opts.agentId === 'ok'
            ? [{ itemId: 'item-target-1', textPreview: 'Targeted summary for ok', sourceKind: 'memory' }]
            : [],
      }),
      listMemoryItems: (opts?: { agentId?: string; scope?: string; offset?: number }) => {
        listMemoryCalls.push({
          ...(opts?.agentId ? { agentId: opts.agentId } : {}),
          ...(opts?.scope ? { scope: opts.scope } : {}),
          ...(opts?.offset !== undefined ? { offset: opts.offset } : {}),
        })
        if (opts?.agentId === 'ok' && (opts.offset ?? 0) === 0) {
          return {
            items: [{ itemId: 'item-target-1', text: 'Targeted summary for ok' }],
            total: 500,
            hasMore: true, // More pages exist, MUST stop early once `item-target-1` is found!
          }
        }
        return { items: [], total: 0, hasMore: false }
      },
    })

    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, {
      defaultRoutingMode: 'mention_only',
      defaultMaxRelayHops: 2,
      enablePerTurnMemoryRecall: true,
      interruptActiveStreamOnUserMessage: false,
    })
    await sleep(80)

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'boom',
        displayName: '洛洛',
        bio: 'A',
        primaryModel: { provider: 'mock', model: 'boom-m' },
        initialPersonaContent: 'Liora',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'ok',
        displayName: '澄澄',
        bio: 'B',
        primaryModel: { provider: 'mock', model: 'ok-m' },
        initialPersonaContent: 'Clair',
      })

      // 1) R2-P2-06: Zero `listMemoryItems` scans on `message_committed` when room has NO SSE subscribers!
      const room = await ctx.apsisGroupChat.createGroupSession({
        title: 'R2 Signal & Hydration Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
      })
      listMemoryCalls.length = 0
      const t1 = await ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '@boom @ok Turn 1 with recall')
      expect(t1.spokenAgentIds).toEqual(['ok'])
      expect(listMemoryCalls).toHaveLength(0)

      // Inject an older recalled message for `agent-old` OUTSIDE `limit: 2` page and verify page-only + early-stop hydration
      const session = ctx.sessions.get(room.sessionId as SessionId)!
      const oldAttrOnlyMsg = createAssistantMessage({
        content: [{ type: 'text', text: 'extra filler' }],
        source: { provider: 'mock', model: 'ok-m' },
      })
      // Note: existing Turn 1 already has user + failed boom + ok (with `item-target-1`).
      // Let's also record a fake badge on the failed boom message at an earlier seq? Instead query `limit: 1` (only `ok`'s latest reply!)
      const page1 = await ctx.apsisGroupChat.getGroupMessages(room.sessionId, { limit: 1 })
      expect(page1.messages).toHaveLength(1)
      expect(page1.messages[0]!.speaker?.recallSummary?.[0]?.summary).toBe('Targeted summary for ok')
      // Stopped after page 0 (`offset: 0`) even though `hasMore: true`, and NEVER scanned `boom`!
      expect(listMemoryCalls).toEqual([{ agentId: 'ok', scope: 'agent', offset: 0 }])

      // Querying a page with NO recall badges (`beforeSeq` before `ok`'s message) MUST perform 0 scans!
      listMemoryCalls.length = 0
      const pageNoRecall = await ctx.apsisGroupChat.getGroupMessages(room.sessionId, {
        beforeSeq: page1.messages[0]!.seq,
        limit: 1,
      })
      expect(pageNoRecall.messages).toHaveLength(1)
      expect(listMemoryCalls).toHaveLength(0)
      void oldAttrOnlyMsg

      // 2) R2-P2-05: GroupSessionAgent concurrent retry + immediate send receipts MUST be 2 and 3 (matching log turns)!
      const failedId = Object.values(ctx.apsisGroupChat.getGroupSpeakers(room.sessionId)).find(
        s => s.agentId === 'boom' && s.error,
      )!.messageId

      failBoom = false
      holdBoomMs = 80
      const retryReceipt = await ctx.apsisGroupChat.enqueueRetryGroupSpeaker(room.sessionId, {
        messageId: failedId,
      })
      // Immediately enqueue a human message BEFORE retry finishes (even before `turn/start 2` if still warming up)
      const sendReceipt = ctx.apsisGroupChat.enqueueGroupMessage(room.sessionId, '@ok Turn 3 queued')
      expect(retryReceipt.turn).toBe(2)
      expect(sendReceipt.turn).toBe(3)

      await waitUntil(
        () => session.snapshotEvents().filter(e => e.type === 'turn/end').length >= 3,
        'turns 1, 2, 3 settled on GroupSessionAgent',
      )
      const seq = session
        .snapshotEvents()
        .filter(e => e.type === 'turn/start' || e.type === 'turn/end')
        .map(e => `${e.type === 'turn/start' ? 'S' : 'E'}${String(e.data.turn)}`)
      expect(seq).toEqual(['S1', 'E1', 'S2', 'E2', 'S3', 'E3'])

      // 3) R2-B-P2-05: Correlated SSE `error` event with `agentId` + `retryOfMessageId` on pre-commit cancel & pre-commit failure!
      const sse = http.openSse({
        url: `${GROUP_CHAT_STREAM_PATH}?sessionId=${encodeURIComponent(room.sessionId)}`,
      })
      let releaseModelGate!: () => void
      modelGate = new Promise<void>(r => {
        releaseModelGate = r
      })
      holdBoomMs = 0

      // 3a) Pre-commit cancellation (`stop_relay` before model emits any block)
      const cancelRetryRes = await http.invoke({
        method: 'POST',
        url: GROUP_CHAT_ACTIONS_PATH,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'retry_speaker',
          sessionId: room.sessionId,
          messageId: failedId,
        }),
      })
      expect(cancelRetryRes.status).toBe(200)
      await sleep(25)
      ctx.apsisGroupChat.stopGroupRelay(room.sessionId, { abortActiveStream: true })
      releaseModelGate()

      await waitUntil(
        () =>
          sse.events.some(
            e =>
              e.type === 'error' &&
              e.retryOfMessageId === failedId &&
              e.agentId === 'boom' &&
              e.code === 'APSIS_GROUP_RETRY_CANCELLED',
          ),
        'correlated SSE error on pre-commit retry cancel',
      )

      // 3b) Pre-commit profile deletion after `accepted: true` (delay `resolveModel` via vision probe / slow readiness)
      modelGate = null
      resolveModelDelayMs = 80
      // Trigger a fresh vision probe so `waitForVisionProbe` holds retry briefly after admission
      ctx.apsisAgentProfile.updateProfile('boom', {
        primaryModel: { provider: 'mock', model: 'boom-v2' },
      })
      const sseCountBeforeDelFail = sse.events.length
      const delFailRetry = await http.invoke({
        method: 'POST',
        url: GROUP_CHAT_ACTIONS_PATH,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'retry_speaker',
          sessionId: room.sessionId,
          messageId: failedId,
        }),
      })
      expect(delFailRetry.status).toBe(200)
      // Delete `boom` profile BEFORE `waitForVisionProbe` resolves!
      ctx.apsisAgentProfile.deleteProfile('boom')

      await waitUntil(
        () =>
          sse.events
            .slice(sseCountBeforeDelFail)
            .some(
              e =>
                e.type === 'error' &&
                e.retryOfMessageId === failedId &&
                e.agentId === 'boom' &&
                e.code === 'APSIS_GROUP_BAD_REQUEST',
            ),
        'correlated SSE error on pre-commit deleted-profile failure',
      )

      // 3c) Verify active SSE subscriber DOES hydrate `message_committed` recall summary
      listMemoryCalls.length = 0
      resolveModelDelayMs = 0
      const sseCountBeforeOk = sse.events.length
      await ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '@ok live SSE recall check')
      const liveCommitted = sse.events
        .slice(sseCountBeforeOk)
        .find(e => e.type === 'message_committed' && e.message.speaker?.agentId === 'ok')
      expect(liveCommitted).toBeDefined()
      if (liveCommitted && liveCommitted.type === 'message_committed') {
        expect(liveCommitted.message.speaker?.recallSummary?.[0]?.summary).toBe(
          'Targeted summary for ok',
        )
      }
      expect(listMemoryCalls).toEqual([{ agentId: 'ok', scope: 'agent', offset: 0 }])

      sse.close()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('R3-P1-01: freezes effectiveHumanIdentity on turn-speaker across in-place persona bio edits, mid-flight hideHumanIdentity toggles, and legacy records without live persona fallback', async () => {
    const root = makeTempDir('apsis-ux5-r3-identity-')
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)

    let failBoom = true
    let holdFirstBoomGate: Promise<void> | null = null
    let onFirstBoomEntered: (() => void) | null = null
    const capturedRequests: GenerateOptions[] = []

    class FrozenIdentityAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: model })
      }
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        capturedRequests.push(options)
        if (options.model === 'boom-m' && holdFirstBoomGate) {
          onFirstBoomEntered?.()
          await holdFirstBoomGate
        }
        if (options.model === 'boom-m' && failBoom) {
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { code: 'BOOM_TEMP', message: 'boom failed' } },
          }
          return
        }
        const text = `Reply from ${options.model}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new FrozenIdentityAdapter()))
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only', defaultMaxRelayHops: 2 })
    await sleep(60)

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'boom',
        displayName: '洛洛',
        bio: 'A',
        primaryModel: { provider: 'mock', model: 'boom-m' },
        initialPersonaContent: 'Liora',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'ok',
        displayName: '澄澄',
        bio: 'B',
        primaryModel: { provider: 'mock', model: 'ok-m' },
        initialPersonaContent: 'Clair',
      })

      // Scenario 1: Same user persona initially has NO bio -> Turn 1 fails -> mutate SAME persona in-place
      // to add bio & rename -> retry MUST preserve original frozen identity (no mutated bio leak!).
      const mutablePersona = ctx.apsisAgentProfile.createUserPersona({
        personaId: 'persona-mutable',
        displayName: '初见团子',
        bio: '',
      })
      const room1 = await ctx.apsisGroupChat.createGroupSession({
        title: 'In-Place Persona Mutation Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
        userPersonaId: mutablePersona.personaId,
      })

      const reqIdxBeforeT1 = capturedRequests.length
      await expect(
        ctx.apsisGroupChat.sendGroupMessage(room1.sessionId, '@boom R3_MUTABLE_BIO_TURN1'),
      ).rejects.toThrow()
      const origReq1 = capturedRequests[reqIdxBeforeT1]!
      expect(origReq1.system).toContain('初见团子')
      expect(origReq1.system).not.toContain('LATER_ADDED_SECRET_BIO')

      const failedId1 = Object.values(ctx.apsisGroupChat.getGroupSpeakers(room1.sessionId)).find(
        s => s.agentId === 'boom' && s.error,
      )!.messageId

      // Mutate the SAME user persona in-place after Turn 1 failed
      ctx.apsisAgentProfile.updateUserPersona(mutablePersona.personaId, {
        displayName: '改名后团子',
        bio: 'LATER_ADDED_SECRET_BIO',
      })

      failBoom = false
      const reqIdxBeforeRetry1 = capturedRequests.length
      const retry1 = await ctx.apsisGroupChat.retryGroupSpeaker(room1.sessionId, {
        messageId: failedId1,
      })
      expect(retry1.spokenAgentIds).toEqual(['boom'])
      const retryReq1 = capturedRequests[reqIdxBeforeRetry1]!
      expect(retryReq1.system).toContain('初见团子')
      expect(retryReq1.system).not.toContain('改名后团子')
      expect(retryReq1.system).not.toContain('LATER_ADDED_SECRET_BIO')

      // Scenario 2: Request sent with `hideHumanIdentity: true` -> WHILE request is in flight, disable
      // `hideHumanIdentity` (`false`, written BEFORE `rootFailedSeq`!) -> request fails -> re-enable
      // `hideHumanIdentity: true` (and also verify after flipping to `false`) -> retry MUST strictly
      // keep the original request's frozen `hideHumanIdentity: true` state!
      const secretPersona = ctx.apsisAgentProfile.createUserPersona({
        personaId: 'persona-hidden',
        displayName: '隐身团子',
        bio: 'HIDDEN_PERSONA_SECRET_BIO',
      })
      const room2 = await ctx.apsisGroupChat.createGroupSession({
        title: 'Mid-Flight Hide Toggle Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
        hideHumanIdentity: true,
        userPersonaId: secretPersona.personaId,
      })

      failBoom = true
      let releaseBoomGate!: () => void
      let enteredBoomStream!: () => void
      const enteredBoomStreamP = new Promise<void>(r => {
        enteredBoomStream = r
      })
      holdFirstBoomGate = new Promise<void>(r => {
        releaseBoomGate = r
      })
      onFirstBoomEntered = enteredBoomStream

      const reqIdxBeforeT2 = capturedRequests.length
      const sendT2P = ctx.apsisGroupChat.sendGroupMessage(
        room2.sessionId,
        '@boom R3_HIDE_IDENTITY_MIDFLIGHT',
      )
      await enteredBoomStreamP
      // Flip `hideHumanIdentity` to `false` AFTER request was sent and BEFORE failure commits!
      ctx.apsisGroupChat.updateGroupRoster(room2.sessionId, { hideHumanIdentity: false })
      releaseBoomGate()
      holdFirstBoomGate = null
      onFirstBoomEntered = null

      await expect(sendT2P).rejects.toThrow()
      const origReq2 = capturedRequests[reqIdxBeforeT2]!
      expect(origReq2.system).toContain(
        'Speaker labels do NOT identify which participants are human or AI.',
      )
      expect(origReq2.system).not.toContain('(human)')

      const failedId2 = Object.values(ctx.apsisGroupChat.getGroupSpeakers(room2.sessionId)).find(
        s => s.agentId === 'boom' && s.error,
      )!.messageId

      // Re-enable `hideHumanIdentity: true` after failure and retry -> MUST preserve original frozen state!
      ctx.apsisGroupChat.updateGroupRoster(room2.sessionId, { hideHumanIdentity: true })
      failBoom = false
      const reqIdxBeforeRetry2a = capturedRequests.length
      const retry2a = await ctx.apsisGroupChat.retryGroupSpeaker(room2.sessionId, {
        messageId: failedId2,
      })
      expect(retry2a.spokenAgentIds).toEqual(['boom'])
      const retryReq2a = capturedRequests[reqIdxBeforeRetry2a]!
      expect(retryReq2a.system).toBe(origReq2.system)
      expect(retryReq2a.system).toContain(
        'Speaker labels do NOT identify which participants are human or AI.',
      )
      expect(retryReq2a.system).not.toContain('(human)')

      // Also verify retrying while live room has `hideHumanIdentity: false` STILL preserves frozen `true`!
      ctx.apsisGroupChat.updateGroupRoster(room2.sessionId, { hideHumanIdentity: false })
      const reqIdxBeforeRetry2b = capturedRequests.length
      const retry2b = await ctx.apsisGroupChat.retryGroupSpeaker(room2.sessionId, {
        messageId: failedId2,
      })
      expect(retry2b.spokenAgentIds).toEqual(['boom'])
      const retryReq2b = capturedRequests[reqIdxBeforeRetry2b]!
      expect(retryReq2b.system).toBe(origReq2.system)

      // Scenario 3: Legacy record (no `effectiveHumanIdentity` on `turn-speaker`) MUST reconstruct
      // strictly from `<= triggerSeq` room settings and NEVER read live `getUserPersona().bio`!
      const legacyPersona = ctx.apsisAgentProfile.createUserPersona({
        personaId: 'persona-legacy',
        displayName: '旧版团子',
        bio: 'LEGACY_MUTATED_LIVE_BIO_SHOULD_NOT_LEAK',
      })
      const room3 = await ctx.apsisGroupChat.createGroupSession({
        title: 'Legacy Fallback Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
        userPersonaId: legacyPersona.personaId,
      })
      const session3 = ctx.sessions.get(room3.sessionId as SessionId)!
      session3.append('turn/start', { turn: 1 })
      const legacyUserMsg = createUserMessage({
        content: [{ type: 'text', text: '@boom LEGACY_PROMPT_WITHOUT_SNAPSHOT' }],
        source: { kind: 'user' },
      })
      session3.append('user/message', legacyUserMsg, { surfaceOp: 'append' })
      appendPluginRecord(session3, 'plugin:apsis-group-chat/human-speaker', {
        messageId: String(legacyUserMsg.id),
        displayName: '旧版团子',
        personaId: legacyPersona.personaId,
        recordedAt: new Date().toISOString(),
      })
      // Mid-flight roster update AFTER user message & BEFORE failed reply MUST NOT affect legacy <= triggerSeq fallback
      ctx.apsisGroupChat.updateGroupRoster(room3.sessionId, {
        humanBio: 'POST_TRIGGER_BIO_MUST_NOT_LEAK',
      })
      const legacyFailedMsg = createAssistantMessage({
        content: [],
        source: { provider: 'mock', model: 'boom-m' },
      })
      session3.append(
        'assistant/message',
        { turn: 1, step: 1, message: legacyFailedMsg, stream: [] },
        { surfaceOp: 'append' },
      )
      appendPluginRecord(session3, 'plugin:apsis-group-chat/turn-speaker', {
        turn: 1,
        messageId: String(legacyFailedMsg.id),
        agentId: 'boom',
        displayName: '洛洛',
        relayHop: 1,
        error: { code: 'OLD_ERR', message: 'legacy fail' },
      })
      session3.append('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'legacy fail', code: 'OLD_ERR' } } })

      const reqIdxBeforeLegacyRetry = capturedRequests.length
      const legacyRetry = await ctx.apsisGroupChat.retryGroupSpeaker(room3.sessionId, {
        messageId: String(legacyFailedMsg.id),
      })
      expect(legacyRetry.spokenAgentIds).toEqual(['boom'])
      const legacyRetryReq = capturedRequests[reqIdxBeforeLegacyRetry]!
      expect(legacyRetryReq.system).toContain('旧版团子')
      expect(legacyRetryReq.system).not.toContain('LEGACY_MUTATED_LIVE_BIO_SHOULD_NOT_LEAK')
      expect(legacyRetryReq.system).not.toContain('POST_TRIGGER_BIO_MUST_NOT_LEAK')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('R3-P2-01: aborts cold-open vision probe promptly and prevents tearingDownOwnedAgents from hanging delete_group', async () => {
    const root = makeTempDir('apsis-ux5-r3-teardown-')
    const sessionsDir = join(root, 'sessions')
    const dshHome = join(root, 'dsh')

    // --- Part A (R3-P2-01 #1): Cold open blocked inside slow `resolveModelInfo` (`probeGroupVisionModels`) ---
    let coldVisionSid = ''
    let coldAnnounceSid = ''
    const ctxSeed = new Context()
    await ctxSeed.plugin(LlmRuntime)
    await ctxSeed.plugin(SessionStore)
    await ctxSeed.plugin(PersistedSessionDataService)
    await ctxSeed.plugin(Projections)
    await ctxSeed.plugin(AgentRegistry)
    await ctxSeed.plugin(JsonlPersistence, { root: sessionsDir, compression: 'none' })
    class SeedAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: model })
      }
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'seeded' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'seeded' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctxSeed.effect(() => ctxSeed.llm.registerAdapter(['mock'], new SeedAdapter()))
    ctxSeed.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctxSeed.plugin(AgentProfilePlugin, { dshHomeDir: dshHome })
    ctxSeed.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only', defaultMaxRelayHops: 2 })
    await sleep(80)
    try {
      ctxSeed.apsisAgentProfile.createProfile({
        agentId: 'liora',
        displayName: '洛洛',
        bio: 'A',
        primaryModel: { provider: 'mock', model: 'slow-vision-m' },
        initialPersonaContent: 'Liora',
      })
      ctxSeed.apsisAgentProfile.createProfile({
        agentId: 'clair',
        displayName: '澄澄',
        bio: 'B',
        primaryModel: { provider: 'mock', model: 'clair-m' },
        initialPersonaContent: 'Clair',
      })
      const r1 = await ctxSeed.apsisGroupChat.createGroupSession({
        title: 'Cold Vision Probe Room',
        memberAgentIds: ['liora', 'clair'],
      })
      coldVisionSid = r1.sessionId
      await ctxSeed.apsisGroupChat.sendGroupMessage(coldVisionSid, '@liora seed 1')

      const r2 = await ctxSeed.apsisGroupChat.createGroupSession({
        title: 'Cold Slow Announce Room',
        memberAgentIds: ['liora', 'clair'],
      })
      coldAnnounceSid = r2.sessionId
      await ctxSeed.apsisGroupChat.sendGroupMessage(coldAnnounceSid, '@liora seed 2')
    } finally {
      await ctxSeed.fiber.dispose()
    }

    // Boot 2: `resolveModel` intentionally hangs (ignoring signal!) to verify `probeGroupVisionModels` honors `openAbort.signal`
    const ctx2 = new Context()
    await ctx2.plugin(LlmRuntime)
    await ctx2.plugin(SessionStore)
    await ctx2.plugin(PersistedSessionDataService)
    await ctx2.plugin(Projections)
    await ctx2.plugin(AgentRegistry)
    await ctx2.plugin(JsonlPersistence, { root: sessionsDir, compression: 'none' })
    let visionProbeStarted!: () => void
    const visionProbeStartedP = new Promise<void>(r => {
      visionProbeStarted = r
    })
    let releaseVisionProbe!: () => void
    const visionProbeGate = new Promise<void>(r => {
      releaseVisionProbe = r
    })
    let stallVisionModel = true

    class HangingVisionAdapter extends LlmAdapter {
      override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        if (stallVisionModel && model === 'slow-vision-m') {
          visionProbeStarted()
          await visionProbeGate
        }
        return { provider, id: model, name: model, inputModalities: ['text', 'image'] }
      }
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx2.effect(() => ctx2.llm.registerAdapter(['mock'], new HangingVisionAdapter()))
    ctx2.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx2.plugin(AgentProfilePlugin, { dshHomeDir: dshHome })
    ctx2.plugin(GroupChatPlugin, {
      defaultRoutingMode: 'mention_only',
      defaultMaxRelayHops: 2,
      shutdownDrainTimeoutMs: 60,
    } as Record<string, unknown>)
    await sleep(80)

    try {
      await ctx2.apsisGroupChat.refreshPersistedGroups()
      expect(ctx2.apsisGroupChat.getGroup(coldVisionSid)?.state).toBe('indexed')

      const openVisionP = ctx2.apsisGroupChat.openGroupSession(coldVisionSid)
      openVisionP.catch(() => {})
      await visionProbeStartedP

      // Concurrent `delete_group` MUST abort `probeGroupVisionModels` immediately and delete cleanly!
      const delVisionStart = Date.now()
      const delVisionRes = await ctx2.apsisGroupChat.deleteGroupSession(coldVisionSid)
      expect(delVisionRes).toEqual({ deleted: true, sessionId: coldVisionSid })
      expect(Date.now() - delVisionStart).toBeLessThan(800)
      await expect(openVisionP).rejects.toThrow()
      releaseVisionProbe()

      // --- Part B (R3-P2-01 #2): Cold open with slow `agent/created` + repeated `delete_group` MUST NOT hang in `extAgent.whenIdle()` ---
      stallVisionModel = false
      let slowAnnounceEntered!: () => void
      const slowAnnounceEnteredP = new Promise<void>(r => {
        slowAnnounceEntered = r
      })
      let releaseSlowAnnounce!: () => void
      const slowAnnounceGate = new Promise<void>(r => {
        releaseSlowAnnounce = r
      })
      const unsubColdAnnounce = ctx2.on('agent/created', async ({ agent }) => {
        if (String(agent.id).replace(/^s_/, '') !== coldAnnounceSid) return
        slowAnnounceEntered()
        await slowAnnounceGate
      })

      const openAnnounceP = ctx2.apsisGroupChat.openGroupSession(coldAnnounceSid)
      openAnnounceP.catch(() => {})
      await slowAnnounceEnteredP

      // First `delete_group` during cold open hits drain timeout (60ms) -> MUST return 409 promptly (never hang in `extAgent.whenIdle()`)
      const del1Start = Date.now()
      await expect(ctx2.apsisGroupChat.deleteGroupSession(coldAnnounceSid)).rejects.toMatchObject({
        code: 'APSIS_GROUP_BUSY',
        statusCode: 409,
      })
      expect(Date.now() - del1Start).toBeLessThan(800)
      await expect(openAnnounceP).rejects.toThrow()

      // Second `delete_group` while slow `agent/created` is STILL paused -> MUST return 409 promptly!
      const del2Start = Date.now()
      await expect(ctx2.apsisGroupChat.deleteGroupSession(coldAnnounceSid)).rejects.toMatchObject({
        code: 'APSIS_GROUP_BUSY',
        statusCode: 409,
      })
      expect(Date.now() - del2Start).toBeLessThan(500)

      // Release slow listener -> DSH completes deferred detach -> third `delete_group` succeeds!
      releaseSlowAnnounce()
      unsubColdAnnounce()
      await waitUntil(
        () => ctx2.agents.get(coldAnnounceSid as SessionId) === undefined,
        'deferred detach completes after slow cold-open announce finishes',
      )
      const del3Res = await ctx2.apsisGroupChat.deleteGroupSession(coldAnnounceSid)
      expect(del3Res).toEqual({ deleted: true, sessionId: coldAnnounceSid })
    } finally {
      releaseVisionProbe()
      await ctx2.fiber.dispose()
    }
  })

  it('R3-P2-02: guards scope.rawDispose behind announceSettled on plugin & root Context unmount', async () => {
    const root = makeTempDir('apsis-ux5-r3-unmount-')
    // --- Part C (R3-P2-02): Plugin unmount AND root Context unmount MUST keep scope alive until `announceSettled` ---
    for (const mode of ['plugin', 'root'] as const) {
      const ctxUnmount = new Context()
      await ctxUnmount.plugin(LlmRuntime)
      await ctxUnmount.plugin(SessionStore)
        await ctxUnmount.plugin(PersistedSessionDataService)
      await ctxUnmount.plugin(Projections)
      await ctxUnmount.plugin(SystemPrompt, {})
      await ctxUnmount.plugin(AgentRegistry)
      ctxUnmount.effect(() =>
        ctxUnmount.llm.registerAdapter(
          ['mock'],
          new (class extends LlmAdapter {
            override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
              return Promise.resolve({ provider, id: model, name: model })
            }
            override async *stream(): AsyncIterable<StreamChunk> {
              yield { type: 'finish', reason: { kind: 'stop' } }
            }
          })(),
        ),
      )
      ctxUnmount.plugin(CoreInfraPlugin, { storageDir: join(root, `infra-${mode}`) })
      ctxUnmount.plugin(AgentProfilePlugin, { dshHomeDir: join(root, `dsh-${mode}`) })
      const groupFiber = ctxUnmount.plugin(GroupChatPlugin, {
        defaultRoutingMode: 'mention_only',
        defaultMaxRelayHops: 2,
        shutdownDrainTimeoutMs: 60,
      } as Record<string, unknown>)
      await sleep(80)

      let listenerEntered!: () => void
      const listenerEnteredP = new Promise<void>(r => {
        listenerEntered = r
      })
      let releaseListener!: () => void
      const listenerGate = new Promise<void>(r => {
        releaseListener = r
      })
      let effectError: unknown = null
      let listenerDone = false
      let scopedEffectDisposed = false

      const unsub = ctxUnmount.on('agent/created', async ({ agent }) => {
        listenerEntered()
        await listenerGate
        try {
          agent.ctx.effect(() => () => {
            scopedEffectDisposed = true
          })
        } catch (err) {
          effectError = err
        } finally {
          listenerDone = true
        }
      })

      try {
        ctxUnmount.apsisAgentProfile.createProfile({
          agentId: 'liora',
          displayName: '洛洛',
          bio: 'A',
          primaryModel: { provider: 'mock', model: 'm1' },
          initialPersonaContent: 'Liora',
        })
        ctxUnmount.apsisAgentProfile.createProfile({
          agentId: 'clair',
          displayName: '澄澄',
          bio: 'B',
          primaryModel: { provider: 'mock', model: 'm2' },
          initialPersonaContent: 'Clair',
        })
        await ctxUnmount.apsisGroupChat.createGroupSession({
          title: `Unmount Scope Guard (${mode})`,
          memberAgentIds: ['liora', 'clair'],
        })
        await listenerEnteredP

        // Dispose plugin fiber or root Context while `agent/created` listener is STILL paused!
        const disposeStart = Date.now()
        if (mode === 'plugin') {
          await groupFiber.dispose()
        } else {
          await ctxUnmount.fiber.dispose()
        }
        expect(Date.now() - disposeStart).toBeLessThan(800)
        expect(listenerDone).toBe(false)

        // Resume listener AFTER unmount returned -> `agent.ctx.effect` MUST NOT throw `INACTIVE_EFFECT`!
        releaseListener()
        await waitUntil(() => listenerDone, `slow listener finished after ${mode} unmount`)
        expect(effectError).toBeNull()

        // Immediately after `announceSettled` resolves, deferred `scope.dispose()` MUST run and clean up the effect!
        await waitUntil(
          () => scopedEffectDisposed,
          `deferred scope disposal cleaned up effect after ${mode} unmount`,
        )
      } finally {
        releaseListener()
        unsub()
        if (mode === 'plugin') {
          await ctxUnmount.fiber.dispose()
        }
      }
    }
  })

  it('R3-P2-03: records triggerMessageId on targeted retry_speaker({ agentId }) so re-retrying failed targeted retries succeeds while corrupted missing-turn/start history fails closed with 409', async () => {
    const root = makeTempDir('apsis-ux5-r3-targeted-')
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)

    let failBoom = true
    const capturedRequests: GenerateOptions[] = []

    class TargetedRetryAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: model })
      }
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        capturedRequests.push(options)
        if (options.model === 'boom-m' && failBoom) {
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { code: 'TARGETED_ERR', message: 'boom down' } },
          }
          return
        }
        const text = `Targeted reply from ${options.model}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new TargetedRetryAdapter()))
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only', defaultMaxRelayHops: 2 })
    await sleep(60)

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'boom',
        displayName: '洛洛',
        bio: 'A',
        primaryModel: { provider: 'mock', model: 'boom-m' },
        initialPersonaContent: 'Liora',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'ok',
        displayName: '澄澄',
        bio: 'B',
        primaryModel: { provider: 'mock', model: 'ok-m' },
        initialPersonaContent: 'Clair',
      })

      // 1) Legitimate targeted `retry_speaker({ agentId: 'boom' })` (no prior failed message for `boom`)
      const room = await ctx.apsisGroupChat.createGroupSession({
        title: 'Targeted Retry Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
      })
      const t1 = await ctx.apsisGroupChat.sendGroupMessage(
        room.sessionId,
        '@ok TARGETED_TRIGGER_PROMPT_42',
      )
      expect(t1.spokenAgentIds).toEqual(['ok'])

      const session = ctx.sessions.get(room.sessionId as SessionId)!
      const turn1UserMsgId = String(
        session.snapshotEvents().find(e => e.type === 'user/message')!.data.id,
      )

      // Targeted retry for `boom` fails -> `turn-speaker` MUST record `triggerMessageId: turn1UserMsgId`
      await expect(
        ctx.apsisGroupChat.retryGroupSpeaker(room.sessionId, { agentId: 'boom' }),
      ).rejects.toThrow()

      const boomFailedSpeaker = Object.values(
        ctx.apsisGroupChat.getGroupSpeakers(room.sessionId),
      ).find(s => s.agentId === 'boom' && s.error)!
      expect(boomFailedSpeaker).toBeDefined()

      const boomTurnSpeakerEnv = session
        .snapshotEvents()
        .map(e => pluginRecordOf(e))
        .filter(r => r && r.type === 'plugin:apsis-group-chat/turn-speaker')
        .map(r => r!.data as { messageId?: string; triggerMessageId?: string })
        .find(d => d?.messageId === boomFailedSpeaker.messageId)
      expect(boomTurnSpeakerEnv?.triggerMessageId).toBe(turn1UserMsgId)

      // Now flip `boom` to succeed and re-retry BOTH by `{ messageId }` and by `{ agentId }` -> MUST succeed (NOT false 409!)
      failBoom = false
      const reqIdxBeforeMsgRetry = capturedRequests.length
      const retriedById = await ctx.apsisGroupChat.retryGroupSpeaker(room.sessionId, {
        messageId: boomFailedSpeaker.messageId,
      })
      expect(retriedById.spokenAgentIds).toEqual(['boom'])
      expect(JSON.stringify(capturedRequests[reqIdxBeforeMsgRetry]!.messages)).toContain(
        'TARGETED_TRIGGER_PROMPT_42',
      )

      const reqIdxBeforeAgentRetry = capturedRequests.length
      const retriedByAgent = await ctx.apsisGroupChat.retryGroupSpeaker(room.sessionId, {
        agentId: 'boom',
      })
      expect(retriedByAgent.spokenAgentIds).toEqual(['boom'])
      expect(JSON.stringify(capturedRequests[reqIdxBeforeAgentRetry]!.messages)).toContain(
        'TARGETED_TRIGGER_PROMPT_42',
      )

      // 2) Corrupted history: missing `turn/start` for `rootFailedTurn` AND no `triggerMessageId`
      //    MUST fail closed with `409 APSIS_GROUP_RETRY_UNAVAILABLE` instead of falling back to an unrelated earlier prompt!
      const corruptRoom = await ctx.apsisGroupChat.createGroupSession({
        title: 'Corrupted Missing TurnStart Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
      })
      const corruptSession = ctx.sessions.get(corruptRoom.sessionId as SessionId)!
      corruptSession.append('turn/start', { turn: 1 })
      corruptSession.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: '@ok UNRELATED_EARLIER_TURN1_PROMPT' }],
          source: { kind: 'user' },
        }),
        { surfaceOp: 'append' },
      )
      corruptSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      // Corrupted turn 2: NO `turn/start 2`, NO `user/message`, NO `triggerMessageId`
      const corruptFailedMsg = createAssistantMessage({
        content: [],
        source: { provider: 'mock', model: 'boom-m' },
      })
      corruptSession.append(
        'assistant/message',
        { turn: 2, step: 1, message: corruptFailedMsg, stream: [] },
        { surfaceOp: 'append' },
      )
      appendPluginRecord(corruptSession, 'plugin:apsis-group-chat/turn-speaker', {
        turn: 2,
        messageId: String(corruptFailedMsg.id),
        agentId: 'boom',
        displayName: '洛洛',
        relayHop: 1,
        error: { code: 'CORRUPT_ERR', message: 'orphaned fail' },
      })

      await expect(
        ctx.apsisGroupChat.retryGroupSpeaker(corruptRoom.sessionId, {
          messageId: String(corruptFailedMsg.id),
        }),
      ).rejects.toMatchObject({
        code: 'APSIS_GROUP_RETRY_UNAVAILABLE',
        statusCode: 409,
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('R3-P2-05: exposes authoritative pendingRetryMessageIds across snapshots, SSE handshake, incremental relay_phase, and clears on success, error, and pre-commit cancel', async () => {
    const root = makeTempDir('apsis-ux5-r3-pending-retry-')
    const http = createMockWebServer()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(Projections)
    await ctx.plugin(AgentRegistry)
    ctx.provide('webServer' as never, http.webServer)
    ctx.provide('connection' as never, { requestRejection: () => undefined })

    let failBoom = true
    let resolveModelGate: Promise<void> | null = null
    let streamGate: Promise<void> | null = null

    class PendingRetryAdapter extends LlmAdapter {
      override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        if (resolveModelGate && model.startsWith('boom-')) {
          await resolveModelGate
        }
        return { provider, id: model, name: model }
      }
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (streamGate && options.model.startsWith('boom-')) {
          await Promise.race([
            streamGate,
            new Promise<void>(r => {
              if (options.signal?.aborted) {
                r()
                return
              }
              options.signal?.addEventListener('abort', () => r(), { once: true })
            }),
          ])
        }
        if (options.signal?.aborted) {
          throw Object.assign(new Error('aborted'), { name: 'AbortError' })
        }
        if (options.model.startsWith('boom-') && failBoom) {
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { code: 'BOOM_ERR', message: 'still down' } },
          }
          return
        }
        const text = `Recovered reply from ${options.model}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new PendingRetryAdapter()))
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only', defaultMaxRelayHops: 2 })
    await sleep(80)

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'boom',
        displayName: '洛洛',
        bio: 'A',
        primaryModel: { provider: 'mock', model: 'boom-1' },
        initialPersonaContent: 'Liora',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'ok',
        displayName: '澄澄',
        bio: 'B',
        primaryModel: { provider: 'mock', model: 'ok-1' },
        initialPersonaContent: 'Clair',
      })

      const room = await ctx.apsisGroupChat.createGroupSession({
        title: 'Pending Retry Visibility Room',
        memberAgentIds: ['boom', 'ok'],
        routingMode: 'mention_only',
      })

      // Idle snapshot + SSE handshake MUST explicitly carry `pendingRetryMessageIds: []`
      const initialSnap = ctx.apsisGroupChat.getSnapshot()
      expect(initialSnap.groups[0]?.relay.pendingRetryMessageIds).toEqual([])

      const sse = http.openSse({
        url: `${GROUP_CHAT_STREAM_PATH}?sessionId=${encodeURIComponent(room.sessionId)}`,
      })
      expect(sse.events[0]?.type).toBe('relay_phase')
      if (sse.events[0]?.type === 'relay_phase') {
        expect(sse.events[0].relay.pendingRetryMessageIds).toEqual([])
      }

      // Create an initial failed message for `boom`
      await expect(
        ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '@boom trigger fail'),
      ).rejects.toThrow()
      const failedId = Object.values(ctx.apsisGroupChat.getGroupSpeakers(room.sessionId)).find(
        s => s.agentId === 'boom' && s.error,
      )!.messageId

      // 1) Hold retry in pre-start (`waitForVisionProbe`) so `phase === 'idle'` when HTTP `accepted: true` returns!
      let releaseVisionGate!: () => void
      resolveModelGate = new Promise<void>(r => {
        releaseVisionGate = r
      })
      // Switch model to start an uncached vision probe that holds `waitForVisionProbe`
      ctx.apsisAgentProfile.updateProfile('boom', {
        primaryModel: { provider: 'mock', model: 'boom-2' },
      })

      failBoom = false
      const sseCountBeforeSuccessRetry = sse.events.length
      const httpRetry1 = await http.invoke({
        method: 'POST',
        url: GROUP_CHAT_ACTIONS_PATH,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'retry_speaker',
          sessionId: room.sessionId,
          messageId: failedId,
        }),
      })
      expect(httpRetry1.status).toBe(200)

      // Immediately upon `{ accepted: true }` (even while `phase === 'idle'`!), snapshot AND SSE MUST show `[failedId]`!
      const midSnap = ctx.apsisGroupChat.getSnapshot().groups.find(g => g.sessionId === room.sessionId)!
      expect(midSnap.relay.phase).toBe('idle')
      expect(midSnap.relay.pendingRetryMessageIds).toEqual([failedId])
      expect(
        sse.events
          .slice(sseCountBeforeSuccessRetry)
          .some(
            e =>
              e.type === 'relay_phase' &&
              e.relay.pendingRetryMessageIds?.includes(failedId) === true,
          ),
      ).toBe(true)

      // Fresh reconnecting SSE tab mid-retry MUST receive `[failedId]` in its initial handshake!
      const sseReconnect = http.openSse({
        url: `${GROUP_CHAT_STREAM_PATH}?sessionId=${encodeURIComponent(room.sessionId)}`,
      })
      expect(sseReconnect.events[0]?.type).toBe('relay_phase')
      if (sseReconnect.events[0]?.type === 'relay_phase') {
        expect(sseReconnect.events[0].relay.pendingRetryMessageIds).toEqual([failedId])
      }
      sseReconnect.close()

      // Release vision gate -> retry succeeds -> `pendingRetryMessageIds` MUST clear back to `[]` with authoritative `relay_phase`!
      releaseVisionGate()
      resolveModelGate = null
      await waitUntil(() => {
        const snap = ctx.apsisGroupChat.getSnapshot().groups.find(g => g.sessionId === room.sessionId)!
        return snap.relay.phase === 'idle' && snap.relay.pendingRetryMessageIds?.length === 0
      }, 'pendingRetryMessageIds cleared after successful retry')

      const committedEv = sse.events
        .slice(sseCountBeforeSuccessRetry)
        .find(e => e.type === 'message_committed' && e.message.speaker?.retryOfMessageId === failedId)
      expect(committedEv).toBeDefined()
      if (committedEv && committedEv.type === 'message_committed') {
        expect(Array.isArray(committedEv.relay.pendingRetryMessageIds)).toBe(true)
      }
      const lastPhaseAfterSuccess = [...sse.events]
        .reverse()
        .find(e => e.type === 'relay_phase')
      expect(lastPhaseAfterSuccess?.type).toBe('relay_phase')
      if (lastPhaseAfterSuccess && lastPhaseAfterSuccess.type === 'relay_phase') {
        expect(lastPhaseAfterSuccess.relay.phase).toBe('idle')
        expect(lastPhaseAfterSuccess.relay.pendingRetryMessageIds).toEqual([])
      }

      // 2) Execution failure MUST also clear `pendingRetryMessageIds` back to `[]`!
      failBoom = true
      const sseCountBeforeFailRetry = sse.events.length
      const httpRetryFail = await http.invoke({
        method: 'POST',
        url: GROUP_CHAT_ACTIONS_PATH,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'retry_speaker',
          sessionId: room.sessionId,
          messageId: failedId,
        }),
      })
      expect(httpRetryFail.status).toBe(200)
      await waitUntil(
        () =>
          sse.events
            .slice(sseCountBeforeFailRetry)
            .some(
              e =>
                e.type === 'relay_phase' &&
                e.relay.phase === 'idle' &&
                e.relay.pendingRetryMessageIds?.length === 0,
            ),
        'pendingRetryMessageIds cleared after execution failure',
      )
      expect(
        ctx.apsisGroupChat.getSnapshot().groups.find(g => g.sessionId === room.sessionId)?.relay
          .pendingRetryMessageIds,
      ).toEqual([])

      // 3) Pre-commit cancel (`stop_relay`) MUST emit correlated error AND clear `pendingRetryMessageIds` to `[]`!
      failBoom = false
      let releaseStreamGate!: () => void
      streamGate = new Promise<void>(r => {
        releaseStreamGate = r
      })
      const sseCountBeforeCancelRetry = sse.events.length
      const httpRetryCancel = await http.invoke({
        method: 'POST',
        url: GROUP_CHAT_ACTIONS_PATH,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'retry_speaker',
          sessionId: room.sessionId,
          messageId: failedId,
        }),
      })
      expect(httpRetryCancel.status).toBe(200)
      expect(
        ctx.apsisGroupChat.getSnapshot().groups.find(g => g.sessionId === room.sessionId)?.relay
          .pendingRetryMessageIds,
      ).toEqual([failedId])

      await sleep(20)
      ctx.apsisGroupChat.stopGroupRelay(room.sessionId, { abortActiveStream: true })
      releaseStreamGate()
      streamGate = null

      await waitUntil(
        () =>
          sse.events
            .slice(sseCountBeforeCancelRetry)
            .some(
              e =>
                e.type === 'error' &&
                e.retryOfMessageId === failedId &&
                e.code === 'APSIS_GROUP_RETRY_CANCELLED',
            ) &&
          ctx.apsisGroupChat.getSnapshot().groups.find(g => g.sessionId === room.sessionId)?.relay
            .pendingRetryMessageIds?.length === 0,
        'pendingRetryMessageIds cleared after pre-commit retry cancel',
      )
      const finalPhaseAfterCancel = [...sse.events]
        .reverse()
        .find(e => e.type === 'relay_phase')
      if (finalPhaseAfterCancel && finalPhaseAfterCancel.type === 'relay_phase') {
        expect(finalPhaseAfterCancel.relay.pendingRetryMessageIds).toEqual([])
      }

      sse.close()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('R4-A-P1-01 & R4-A-P3-01: blocks open/send/retry with 409 while retiring agent detaches, recovers cleanly after detach with zero dropped messages, and purges unpersisted in-memory room after timed-out delete', async () => {
    const root = makeTempDir('apsis-ux5-r4-retiring-')
    const sessionsDir = join(root, 'sessions')
    const dshHome = join(root, 'dsh')

    // --- Part A (R4-A-P1-01): Cold room timed-out delete (409) -> immediate reopen/send/retry blocked with 409 -> recovers after detach ---
    let coldSid = ''
    const ctxSeed = new Context()
    await ctxSeed.plugin(LlmRuntime)
    await ctxSeed.plugin(SessionStore)
    await ctxSeed.plugin(PersistedSessionDataService)
    await ctxSeed.plugin(Projections)
    await ctxSeed.plugin(AgentRegistry)
    await ctxSeed.plugin(JsonlPersistence, { root: sessionsDir, compression: 'none' })
    class R4Adapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: model })
      }
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        const text = `R4 reply from ${options.model}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctxSeed.effect(() => ctxSeed.llm.registerAdapter(['mock'], new R4Adapter()))
    ctxSeed.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctxSeed.plugin(AgentProfilePlugin, { dshHomeDir: dshHome })
    ctxSeed.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only', defaultMaxRelayHops: 2 })
    await sleep(80)
    try {
      ctxSeed.apsisAgentProfile.createProfile({
        agentId: 'liora',
        displayName: '洛洛',
        bio: 'A',
        primaryModel: { provider: 'mock', model: 'liora-m' },
        initialPersonaContent: 'Liora',
      })
      ctxSeed.apsisAgentProfile.createProfile({
        agentId: 'clair',
        displayName: '澄澄',
        bio: 'B',
        primaryModel: { provider: 'mock', model: 'clair-m' },
        initialPersonaContent: 'Clair',
      })
      const r = await ctxSeed.apsisGroupChat.createGroupSession({
        title: 'R4 Retiring Guard Room',
        memberAgentIds: ['liora', 'clair'],
      })
      coldSid = r.sessionId
      await ctxSeed.apsisGroupChat.sendGroupMessage(coldSid, '@liora initial seed')
    } finally {
      await ctxSeed.fiber.dispose()
    }

    const ctx2 = new Context()
    await ctx2.plugin(LlmRuntime)
    await ctx2.plugin(SessionStore)
    await ctx2.plugin(PersistedSessionDataService)
    await ctx2.plugin(Projections)
    await ctx2.plugin(AgentRegistry)
    await ctx2.plugin(JsonlPersistence, { root: sessionsDir, compression: 'none' })
    ctx2.effect(() => ctx2.llm.registerAdapter(['mock'], new R4Adapter()))
    ctx2.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx2.plugin(AgentProfilePlugin, { dshHomeDir: dshHome })
    ctx2.plugin(GroupChatPlugin, {
      defaultRoutingMode: 'mention_only',
      defaultMaxRelayHops: 2,
      shutdownDrainTimeoutMs: 60,
    } as Record<string, unknown>)
    await sleep(80)

    let releaseSlowAnnounce!: () => void
    const slowAnnounceGate = new Promise<void>(r => {
      releaseSlowAnnounce = r
    })
    let slowAnnounceEntered!: () => void
    const slowAnnounceEnteredP = new Promise<void>(r => {
      slowAnnounceEntered = r
    })
    let holdAnnounce = true
    const unsubSlow = ctx2.on('agent/created', async ({ agent }) => {
      if (!holdAnnounce || String(agent.id).replace(/^s_/, '') !== coldSid) return
      slowAnnounceEntered()
      await slowAnnounceGate
    })

    try {
      await ctx2.apsisGroupChat.refreshPersistedGroups()
      expect(ctx2.apsisGroupChat.getGroup(coldSid)?.state).toBe('indexed')

      const openP = ctx2.apsisGroupChat.openGroupSession(coldSid)
      openP.catch(() => {})
      await slowAnnounceEnteredP

      // Timed-out delete returns 409 while retiring agent remains in DSH AgentRegistry (`announcing === true`)
      await expect(ctx2.apsisGroupChat.deleteGroupSession(coldSid)).rejects.toMatchObject({
        code: 'APSIS_GROUP_BUSY',
        statusCode: 409,
      })
      await expect(openP).rejects.toThrow()

      // Immediately attempting to reopen, send, or retry while retiring agent is still detaching MUST reject with 409 (never 200 drop!)
      await expect(ctx2.apsisGroupChat.openGroupSession(coldSid)).rejects.toMatchObject({
        code: 'APSIS_GROUP_BUSY',
        statusCode: 409,
      })
      await expect(
        ctx2.apsisGroupChat.sendGroupMessage(coldSid, '@liora blocked while retiring'),
      ).rejects.toMatchObject({
        code: 'APSIS_GROUP_BUSY',
        statusCode: 409,
      })
      expect(() =>
        ctx2.apsisGroupChat.enqueueGroupMessage(coldSid, '@liora blocked sync enqueue'),
      ).toThrow(/finishing shutdown|retiring/i)
      await expect(
        ctx2.apsisGroupChat.enqueueGroupMessageAsync(coldSid, {
          text: '@liora blocked async enqueue',
        }),
      ).rejects.toMatchObject({
        code: 'APSIS_GROUP_BUSY',
        statusCode: 409,
      })
      await expect(
        ctx2.apsisGroupChat.retryGroupSpeaker(coldSid, { agentId: 'liora' }),
      ).rejects.toMatchObject({
        code: 'APSIS_GROUP_BUSY',
        statusCode: 409,
      })
      await expect(
        ctx2.apsisGroupChat.enqueueRetryGroupSpeaker(coldSid, { agentId: 'liora' }),
      ).rejects.toMatchObject({
        code: 'APSIS_GROUP_BUSY',
        statusCode: 409,
      })

      // Direct followup into the retiring `GroupSessionAgent` MUST throw 409 instead of silently dropping!
      const retiringAgent = ctx2.agents.get(coldSid as SessionId)!
      expect(retiringAgent).toBeDefined()
      expect(() =>
        retiringAgent.followup(
          createUserMessage({
            content: [{ type: 'text', text: '@liora direct retiring followup' }],
            source: { kind: 'user' },
          }),
        ),
      ).toThrow(/shutting down/i)

      // Once retiring agent finishes deferred detach, reopening AND sending succeed with zero dropped messages!
      holdAnnounce = false
      releaseSlowAnnounce()
      unsubSlow()
      await waitUntil(
        () => ctx2.agents.get(coldSid as SessionId) === undefined,
        'retiring agent detached after announceSettled',
      )

      const reopened = await ctx2.apsisGroupChat.openGroupSession(coldSid)
      expect(reopened.state).toBe('loaded')

      const postRecoverSend = await ctx2.apsisGroupChat.sendGroupMessage(
        coldSid,
        '@liora post-teardown recovery message',
      )
      expect(postRecoverSend.spokenAgentIds).toEqual(['liora'])
      const msgsAfter = await ctx2.apsisGroupChat.getGroupMessages(coldSid)
      expect(msgsAfter.messages.some(m => m.text.includes('post-teardown recovery message'))).toBe(true)
      expect(msgsAfter.messages.some(m => m.text === 'R4 reply from liora-m')).toBe(true)
    } finally {
      holdAnnounce = false
      releaseSlowAnnounce()
      unsubSlow()
      await ctx2.fiber.dispose()
    }

    // --- Part B (R4-A-P3-01): Pure in-memory room (NO sessionPersistence) timed-out delete cleans up after detach ---
    const httpMem = createMockWebServer()
    const ctxMem = new Context()
    await ctxMem.plugin(LlmRuntime)
    await ctxMem.plugin(SessionStore)
    await ctxMem.plugin(PersistedSessionDataService)
    await ctxMem.plugin(Projections)
    await ctxMem.plugin(AgentRegistry)
    ctxMem.provide('webServer' as never, httpMem.webServer)
    ctxMem.provide('connection' as never, { requestRejection: () => undefined })
    ctxMem.effect(() => ctxMem.llm.registerAdapter(['mock'], new R4Adapter()))
    ctxMem.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra-mem') })
    ctxMem.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh-mem') })
    ctxMem.plugin(GroupChatPlugin, {
      defaultRoutingMode: 'mention_only',
      defaultMaxRelayHops: 2,
      shutdownDrainTimeoutMs: 60,
    } as Record<string, unknown>)
    await sleep(80)

    let releaseMemAnnounce!: () => void
    const memAnnounceGate = new Promise<void>(r => {
      releaseMemAnnounce = r
    })
    let memAnnounceEntered!: () => void
    const memAnnounceEnteredP = new Promise<void>(r => {
      memAnnounceEntered = r
    })
    const unsubMem = ctxMem.on('agent/created', async () => {
      memAnnounceEntered()
      await memAnnounceGate
    })

    try {
      ctxMem.apsisAgentProfile.createProfile({
        agentId: 'liora',
        displayName: '洛洛',
        bio: 'A',
        primaryModel: { provider: 'mock', model: 'liora-m' },
        initialPersonaContent: 'Liora',
      })
      ctxMem.apsisAgentProfile.createProfile({
        agentId: 'clair',
        displayName: '澄澄',
        bio: 'B',
        primaryModel: { provider: 'mock', model: 'clair-m' },
        initialPersonaContent: 'Clair',
      })

      const memRoom = await ctxMem.apsisGroupChat.createGroupSession({
        title: 'In-Memory Timed-Out Delete Room',
        memberAgentIds: ['liora', 'clair'],
      })
      await memAnnounceEnteredP

      const sseMem = httpMem.openSse({
        url: `${GROUP_CHAT_STREAM_PATH}?sessionId=${encodeURIComponent(memRoom.sessionId)}`,
      })

      // First delete times out -> 409 APSIS_GROUP_BUSY; MUST NOT mislabel unpersisted room as `indexed`!
      await expect(ctxMem.apsisGroupChat.deleteGroupSession(memRoom.sessionId)).rejects.toMatchObject({
        code: 'APSIS_GROUP_BUSY',
        statusCode: 409,
      })
      expect(ctxMem.apsisGroupChat.getGroup(memRoom.sessionId)?.state).not.toBe('indexed')

      // Retrying delete while retiring agent is still paused MUST still return 409 (NEVER 503 persistence unavailable!)
      await expect(ctxMem.apsisGroupChat.deleteGroupSession(memRoom.sessionId)).rejects.toMatchObject({
        code: 'APSIS_GROUP_BUSY',
        statusCode: 409,
      })

      // Releasing slow listener lets DSH emit `agent/disposed` -> never-persisted in-memory record auto-purges cleanly!
      releaseMemAnnounce()
      unsubMem()
      await waitUntil(
        () => ctxMem.apsisGroupChat.getGroup(memRoom.sessionId) === undefined,
        'unpersisted in-memory room purged after retiring agent detached',
      )
      expect(ctxMem.apsisGroupChat.getSnapshot().groups).toHaveLength(0)
      expect(sseMem.events.some(e => e.type === 'room_deleted')).toBe(true)
      sseMem.close()
    } finally {
      releaseMemAnnounce()
      unsubMem()
      await ctxMem.fiber.dispose()
    }
  })

  it('R5-B-P1-01: exposes indexReady=false while persisted cold-room scan is pending or failed, flips to indexReady=true with snapshot push upon completion, and defaults to indexReady=true without persistence', async () => {
    const root = makeTempDir('apsis-ux5-r5-index-ready-')

    // 1) Pure in-memory mode (no sessionPersistence / sessionQuery) -> immediately `indexReady: true`
    const ctxMem = new Context()
    await ctxMem.plugin(LlmRuntime)
    await ctxMem.plugin(SessionStore)
    await ctxMem.plugin(PersistedSessionDataService)
    ctxMem.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra-mem') })
    ctxMem.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh-mem') })
    ctxMem.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only', defaultMaxRelayHops: 2 })
    await sleep(60)
    try {
      expect(ctxMem.apsisGroupChat.getSnapshot().indexReady).toBe(true)
    } finally {
      await ctxMem.fiber.dispose()
    }

    // 2) Persisted mode with slow initial scan + failure -> `indexReady: false` until a full scan succeeds!
    let releaseFirstList!: () => void
    const firstListGate = new Promise<void>(r => {
      releaseFirstList = r
    })
    let listCallCount = 0
    let shouldFailList = false

    const ctxPersist = new Context()
    await ctxPersist.plugin(LlmRuntime)
    await ctxPersist.plugin(SessionStore)
    await ctxPersist.plugin(PersistedSessionDataService)
    ctxPersist.provide('sessionPersistence' as never, {
      list: async () => {
        listCallCount += 1
        if (listCallCount === 1) {
          await firstListGate
        }
        if (shouldFailList) {
          throw new Error('disk list failure')
        }
        return []
      },
      open: async () => {
        throw Object.assign(new Error('not found'), { name: 'SessionPersistenceNotFoundError' })
      },
      create: async () => {
        throw new Error('unused')
      },
    })
    ctxPersist.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra-p') })
    ctxPersist.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh-p') })
    ctxPersist.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only', defaultMaxRelayHops: 2 })
    await sleep(60)

    const observedReadyStates: Array<boolean | undefined> = []
    const unsub = ctxPersist.apsisGroupChat.subscribe(snap => {
      observedReadyStates.push(snap.indexReady)
    })
    try {
      // While initial persistence scan is still blocked on `firstListGate`, `indexReady` MUST be `false`!
      expect(ctxPersist.apsisGroupChat.getSnapshot().indexReady).toBe(false)

      // Fail the initial scan -> `indexReady` MUST remain `false`!
      shouldFailList = true
      releaseFirstList()
      await sleep(50)
      expect(ctxPersist.apsisGroupChat.getSnapshot().indexReady).toBe(false)

      // Now allow a full clean scan (even with 0 persisted rooms!) -> MUST flip to `indexReady: true` AND push snapshot!
      shouldFailList = false
      await ctxPersist.apsisGroupChat.refreshPersistedGroups()
      expect(ctxPersist.apsisGroupChat.getSnapshot().indexReady).toBe(true)
      expect(observedReadyStates).toContain(true)
    } finally {
      releaseFirstList()
      unsub()
      await ctxPersist.fiber.dispose()
    }
  })

  it('R5-A-P2-01: rejects stale/detached Session handles and guards synchronous enqueueGroupMessage against disposed, deleting, and retiring-agent states without resurrecting deleted rooms', async () => {
    const root = makeTempDir('apsis-ux5-r5-stale-session-')
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(Projections)
    await ctx.plugin(AgentRegistry)

    class R5Adapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: model })
      }
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new R5Adapter()))
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    const groupFiber = ctx.plugin(GroupChatPlugin, {
      defaultRoutingMode: 'mention_only',
      defaultMaxRelayHops: 2,
      shutdownDrainTimeoutMs: 60,
    } as Record<string, unknown>)
    await sleep(80)

    let releaseSlow!: () => void
    const slowGate = new Promise<void>(r => {
      releaseSlow = r
    })
    let slowEntered!: () => void
    const slowEnteredP = new Promise<void>(r => {
      slowEntered = r
    })
    let holdSlowRoom = false
    const unsubSlow = ctx.on('agent/created', async () => {
      if (!holdSlowRoom) return
      slowEntered()
      await slowGate
    })

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'liora',
        displayName: '洛洛',
        bio: 'A',
        primaryModel: { provider: 'mock', model: 'm1' },
        initialPersonaContent: 'Liora',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'clair',
        displayName: '澄澄',
        bio: 'B',
        primaryModel: { provider: 'mock', model: 'm2' },
        initialPersonaContent: 'Clair',
      })

      // 1) Deleted in-memory room: holding onto old `Session` reference MUST NOT resurrect it or allow enqueue/send!
      const r1 = await ctx.apsisGroupChat.createGroupSession({
        title: 'Stale Session Guard Room',
        memberAgentIds: ['liora', 'clair'],
      })
      const staleSession = ctx.sessions.get(r1.sessionId as SessionId)!
      expect(staleSession).toBeDefined()
      await ctx.apsisGroupChat.deleteGroupSession(r1.sessionId)
      expect(ctx.apsisGroupChat.getGroup(r1.sessionId)).toBeUndefined()

      expect(ctx.apsisGroupChat.isGroupSession(staleSession)).toBe(false)
      expect(ctx.apsisGroupChat.getGroup(staleSession)).toBeUndefined()
      expect(() =>
        ctx.apsisGroupChat.enqueueGroupMessage(staleSession, '@liora stale sync enqueue'),
      ).toThrow(/not found/i)
      await expect(
        ctx.apsisGroupChat.sendGroupMessage(staleSession, '@liora stale send'),
      ).rejects.toMatchObject({ code: 'APSIS_GROUP_NOT_FOUND', statusCode: 404 })
      await expect(
        ctx.apsisGroupChat.enqueueGroupMessageAsync(staleSession, { text: '@liora stale async' }),
      ).rejects.toMatchObject({ code: 'APSIS_GROUP_NOT_FOUND', statusCode: 404 })
      // Must NOT have resurrected the deleted room in `groupsBySessionId`!
      expect(ctx.apsisGroupChat.getGroup(r1.sessionId)).toBeUndefined()
      expect(ctx.apsisGroupChat.getSnapshot().groups).toHaveLength(0)

      // 2) Timed-out delete on pure in-memory room: passing stale `Session` while retiring agent is still
      //    detaching MUST throw 409 APSIS_GROUP_BUSY and NEVER resurrect or drop messages!
      holdSlowRoom = true
      const r2 = await ctx.apsisGroupChat.createGroupSession({
        title: 'Retiring Sync Enqueue Room',
        memberAgentIds: ['liora', 'clair'],
      })
      const r2Session = ctx.sessions.get(r2.sessionId as SessionId)!
      await slowEnteredP

      await expect(ctx.apsisGroupChat.deleteGroupSession(r2.sessionId)).rejects.toMatchObject({
        code: 'APSIS_GROUP_BUSY',
        statusCode: 409,
      })
      expect(() =>
        ctx.apsisGroupChat.enqueueGroupMessage(r2Session, '@liora stale retiring enqueue'),
      ).toThrow(/finishing shutdown|retiring/i)
      await expect(
        ctx.apsisGroupChat.sendGroupMessage(r2Session, '@liora stale retiring send'),
      ).rejects.toMatchObject({ code: 'APSIS_GROUP_BUSY', statusCode: 409 })

      holdSlowRoom = false
      releaseSlow()
      unsubSlow()
      await waitUntil(
        () => ctx.apsisGroupChat.getGroup(r2.sessionId) === undefined,
        'r2 auto-cleaned after retiring agent detached',
      )

      // 3) Synchronous `enqueueGroupMessage` on disposed service MUST throw 503 APSIS_GROUP_DISPOSED!
      const r3 = await ctx.apsisGroupChat.createGroupSession({
        title: 'Disposed Sync Enqueue Room',
        memberAgentIds: ['liora', 'clair'],
      })
      const svcRef = ctx.apsisGroupChat
      await groupFiber.dispose()
      expect(() => svcRef.enqueueGroupMessage(r3.sessionId, '@liora after dispose')).toThrow(
        /disposed/i,
      )
    } finally {
      holdSlowRoom = false
      releaseSlow()
      unsubSlow()
      await ctx.fiber.dispose()
    }
  })

  it('Batch 1 · P0 indexReady: unwraps Cordis 4 Service proxies so indexReady flips to true and stays true with real Service subclasses and JsonlPersistence', async () => {
    const root = makeTempDir('apsis-ux5-b1-cordis-svc-')

    // 1) Real Cordis 4 `Service` subclass where `ctx.get('sessionPersistence') === ctx.get('sessionPersistence')` is FALSE!
    let releaseScan!: () => void
    const scanGate = new Promise<void>(r => {
      releaseScan = r
    })
    let listCalls = 0
    class MockCordisPersistenceService extends Service {
      constructor(ctx: Context) {
        super(ctx, 'sessionPersistence', true)
      }
      async list() {
        listCalls += 1
        if (listCalls === 1) {
          await scanGate
        }
        return []
      }
      async open() {
        throw Object.assign(new Error('not found'), { name: 'SessionPersistenceNotFoundError' })
      }
      async create() {
        throw new Error('unused')
      }
    }

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    const persistFiber = ctx.plugin(MockCordisPersistenceService)
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
    await sleep(60)

    try {
      // Prove the Cordis 4 proxy trap is genuinely active in this test
      const p1 = (ctx as unknown as { get(k: string): unknown }).get('sessionPersistence')
      const p2 = (ctx as unknown as { get(k: string): unknown }).get('sessionPersistence')
      expect(p1).toBeDefined()
      expect(p1 === p2).toBe(false)

      // Still scanning -> indexReady MUST be false
      expect(ctx.apsisGroupChat.getSnapshot().indexReady).toBe(false)

      // Complete initial scan -> indexReady MUST flip to true and STAY true across repeated calls!
      releaseScan()
      await waitUntil(() => ctx.apsisGroupChat.getSnapshot().indexReady === true, 'Cordis Service indexReady === true')
      expect(ctx.apsisGroupChat.getSnapshot().indexReady).toBe(true)
      expect(ctx.apsisGroupChat.getSnapshot().indexReady).toBe(true)

      // Unmounting sessionPersistence leaves no persistence source -> indexReady stays true cleanly
      await persistFiber.dispose()
      await sleep(30)
      expect(ctx.apsisGroupChat.getSnapshot().indexReady).toBe(true)
    } finally {
      releaseScan()
      await ctx.fiber.dispose()
    }

    // 2) Real DSH `JsonlPersistence` plugin -> indexReady MUST converge to true!
    const ctxReal = new Context()
    await ctxReal.plugin(LlmRuntime)
    await ctxReal.plugin(SessionStore)
    await ctxReal.plugin(PersistedSessionDataService)
    await ctxReal.plugin(JsonlPersistence, { root: join(root, 'real-sessions'), compression: 'none' })
    ctxReal.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra2') })
    ctxReal.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh2') })
    ctxReal.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
    try {
      await waitUntil(
        () => ctxReal.apsisGroupChat?.getSnapshot().indexReady === true,
        'Real JsonlPersistence indexReady === true',
      )
      expect(ctxReal.apsisGroupChat.getSnapshot().indexReady).toBe(true)
    } finally {
      await ctxReal.fiber.dispose()
    }
  })

  it('Batch 1 · Routing Redesign: enforces all-members order (round_robin), single-shot contextual judge with scenario, explicit @ override, ignores legacy maxRelayHops, and blocks AI @mentions', async () => {
    const root = makeTempDir('apsis-ux5-b1-routing-')
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'round_robin', defaultMaxRelayHops: 1 })
    await sleep(60)

    const capturedSystemByModel = new Map<string, string[]>()
    class FourGirlsAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: model })
      }
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        const list = capturedSystemByModel.get(options.model) ?? []
        list.push(options.system ?? '')
        capturedSystemByModel.set(options.model, list)
        // Deliberately include @mentions of every other member in AI output to verify AI @ NEVER triggers peers!
        const text = `Reply from ${options.model} quoting @dafeiyu @jiqimiao @daxiaojie @fangyulong @all`
        yield { type: 'text-delta', text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new FourGirlsAdapter()))

    try {
      for (const [id, name] of [
        ['dafeiyu', '大肥鱼'],
        ['jiqimiao', '极其喵'],
        ['daxiaojie', '大小姐'],
        ['fangyulong', '防御龙'],
      ] as const) {
        ctx.apsisAgentProfile.createProfile({
          agentId: id,
          displayName: name,
          bio: `${name} bio`,
          primaryModel: { provider: 'mock', model: `${id}-m` },
          initialPersonaContent: `You are ${name}.`,
        })
      }

      const longScenario = `你们5位当中有一位是人类假扮的，请结合线索推理并讨论。${'背景补充说明。'.repeat(120)}`
      expect(longScenario.length).toBeGreaterThan(800)

      // Even with legacy maxRelayHops=1, all 4 members MUST speak once in exact roster order under round_robin (全员回复)
      const room = await ctx.apsisGroupChat.createGroupSession({
        title: 'AI娘测试局',
        topic: longScenario,
        memberAgentIds: ['dafeiyu', 'jiqimiao', 'daxiaojie', 'fangyulong'],
        routingMode: 'round_robin',
        maxRelayHops: 1,
      })

      const t1 = await ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '大家好，自我介绍一下吧')
      expect(t1.spokenAgentIds).toEqual(['dafeiyu', 'jiqimiao', 'daxiaojie', 'fangyulong'])
      // Every speaker received the full unlimited scenario setting in their system prompt!
      for (const id of ['dafeiyu', 'jiqimiao', 'daxiaojie', 'fangyulong']) {
        const sys = capturedSystemByModel.get(`${id}-m`)?.[0] ?? ''
        expect(sys).toContain('<room-scenario>')
        expect(sys).toContain(longScenario)
      }

      // Reorder members -> 全员回复 follows the updated order!
      ctx.apsisGroupChat.updateGroupRoster(room.sessionId, {
        memberAgentIds: ['fangyulong', 'daxiaojie', 'jiqimiao', 'dafeiyu'],
      })
      const t2 = await ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '换个顺序再说一句')
      expect(t2.spokenAgentIds).toEqual(['fangyulong', 'daxiaojie', 'jiqimiao', 'dafeiyu'])

      // Explicit @mention inside 全员回复 overrides to ONLY the mentioned member (and AI @quotes do NOT wake others!)
      const t3 = await ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '@dafeiyu 只听你说一句')
      expect(t3.spokenAgentIds).toEqual(['dafeiyu'])

      // Switch to 指定发言 (mention_only): @all wakes all 4 despite legacy maxRelayHops=1, single @ wakes 1, bare text wakes 0
      ctx.apsisGroupChat.updateGroupRoster(room.sessionId, { routingMode: 'mention_only' })
      const t4Silent = await ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '没人被点名')
      expect(t4Silent.spokenAgentIds).toEqual([])
      const t5All = await ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '@全体 报数')
      expect(t5All.spokenAgentIds).toEqual(['fangyulong', 'daxiaojie', 'jiqimiao', 'dafeiyu'])
      const t6One = await ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '@极其喵 单独回答')
      expect(t6One.spokenAgentIds).toEqual(['jiqimiao'])

      // Switch to 情境发言 (mention_and_judge) with hideHumanIdentity=true:
      // Judge receives Room Scenario + sanitized transcript (zero `(@id)` leaks), is invoked strictly ONCE, and AI @ never wakes peers!
      ctx.apsisGroupChat.updateGroupRoster(room.sessionId, {
        routingMode: 'mention_and_judge',
        hideHumanIdentity: true,
      })
      const judgeInputs: Array<{ system: string; prompt: string }> = []
      const t7 = await ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '谁觉得刚才谁最可疑？', {
        customJudgeInvoker: async input => {
          judgeInputs.push({ system: input.system, prompt: input.prompt })
          return '{"speakers":["jiqimiao","fangyulong"],"reason":"most relevant"}'
        },
      })
      expect(judgeInputs).toHaveLength(1)
      expect(t7.spokenAgentIds).toEqual(['jiqimiao', 'fangyulong'])
      expect(judgeInputs[0]!.prompt).toContain('### Room Scenario')
      expect(judgeInputs[0]!.prompt).toContain('你们5位当中有一位是人类假扮的')
      // Under hideHumanIdentity=true, recent conversation passed to judge MUST NOT leak `(@agentId)` tags!
      const recentSection = judgeInputs[0]!.prompt.split('### Recent Conversation')[1] ?? ''
      expect(recentSection).not.toContain('(@dafeiyu)')
      expect(recentSection).not.toContain('(@jiqimiao)')
      expect(recentSection).not.toContain('[Assistant]')
      // And hidden-identity stage instructions allow scenario-driven deduction
      const jiqimiaoLatestSys = capturedSystemByModel.get('jiqimiao-m')?.at(-1) ?? ''
      expect(jiqimiaoLatestSys).toContain('Unless the room scenario explicitly asks')
      expect(jiqimiaoLatestSys).toContain('<room-scenario>')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('Batch 1 · ContextUsage & Historical Scenario Replay: reports tightest member contextWindow, updates live across sends/compaction, and replays historical topic on retry', async () => {
    const root = makeTempDir('apsis-ux5-b1-ctx-')
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
    await sleep(60)

    let failClairOnce = true
    const clairSystems: string[] = []
    class ContextAwareAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        const cw = model === 'small-64k' ? 64_000 : 128_000
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          context: { contextWindow: cw },
        })
      }
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (options.model === 'small-64k') {
          clairSystems.push(options.system ?? '')
          if (failClairOnce) {
            failClairOnce = false
            throw LlmError.fromFailure({
              code: 'UPSTREAM_503',
              message: 'temporary blip',
              retryable: true,
            })
          }
        }
        yield { type: 'text-delta', text: '收到，这是一段用来撑开上下文估算的正常中文回复内容。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new ContextAwareAdapter()))

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'liora',
        displayName: '洛洛',
        bio: 'Designer',
        primaryModel: { provider: 'mock', model: 'big-128k' },
        initialPersonaContent: 'You are Liora.',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'clair',
        displayName: '澄澄',
        bio: 'Reviewer',
        primaryModel: { provider: 'mock', model: 'small-64k' },
        initialPersonaContent: 'You are Clair.',
      })

      const room = await ctx.apsisGroupChat.createGroupSession({
        title: 'Context Vial Room',
        topic: '初始情景设定 V1：请务必记住暗号星回一号',
        memberAgentIds: ['liora', 'clair'],
        routingMode: 'mention_only',
      })

      await waitUntil(
        () => ctx.apsisGroupChat.getGroup(room.sessionId)?.contextUsage?.contextWindow === 64_000,
        'contextWindow probed to tightest member 64000',
      )

      const snap0 = ctx.apsisGroupChat.getSnapshot()
      expect(typeof snap0.autoCompactionThresholdRatio).toBe('number')
      const usage0 = ctx.apsisGroupChat.getGroup(room.sessionId)!.contextUsage!
      expect(usage0.contextWindow).toBe(64_000)
      expect(usage0.systemTokens).toBeGreaterThan(200)
      expect(usage0.canCompact).toBe(false)

      // Trigger a failed reply from Clair under Topic V1, then edit topic to V2 and retry Clair
      await expect(ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '@clair 测试失败重放')).rejects.toThrow()
      const failedEntry = Object.values(ctx.apsisGroupChat.getGroup(room.sessionId)!.speakerByMessageId).find(
        s => s.agentId === 'clair' && s.error,
      )
      expect(failedEntry).toBeDefined()
      expect(failedEntry!.error!.code).toBe('UPSTREAM_503')
      expect(failedEntry!.error!.message).toContain('temporary blip')

      ctx.apsisGroupChat.updateGroupRoster(room.sessionId, {
        topic: '后续新情景 V2：不应混入旧失败重放',
      })
      await ctx.apsisGroupChat.retryGroupSpeaker(room.sessionId, { messageId: failedEntry!.messageId })
      expect(clairSystems).toHaveLength(2)
      expect(clairSystems[1]).toContain('初始情景设定 V1：请务必记住暗号星回一号')
      expect(clairSystems[1]).not.toContain('后续新情景 V2')

      // Send several turns so surfaceMessageCount > 5 and canCompact flips true, then compact
      for (let i = 0; i < 4; i += 1) {
        await ctx.apsisGroupChat.sendGroupMessage(
          room.sessionId,
          `@liora 第 ${String(i + 1)} 轮长消息内容：${'重复文本填充上下文水位。'.repeat(12)}`,
        )
      }
      const usageBeforeCompact = ctx.apsisGroupChat.getGroup(room.sessionId)!.contextUsage!
      expect(usageBeforeCompact.canCompact).toBe(true)
      expect(usageBeforeCompact.messageTokens).toBeGreaterThan(usage0.messageTokens)

      const compactRes = await ctx.apsisGroupChat.compactGroupSession(room.sessionId, {
        keepRecentMessages: 2,
        customSummarize: async () => '<summary>\n- 简短纪要\n</summary>',
      })
      expect(compactRes.compacted).toBe(true)
      const usageAfterCompact = ctx.apsisGroupChat.getGroup(room.sessionId)!.contextUsage!
      expect(usageAfterCompact.messageTokens).toBeLessThan(usageBeforeCompact.messageTokens)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('isolates persistence generations across A->B->C swaps, never deletes new source single-chat, and pushes indexReady on failed-source unmount (P0-01/P1-01/P1-02)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apsis-ux5-source-gen-'))
    tempDirs.push(root)

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin)
    await sleep(60)

    const sharedId = 'shared-collision-sid' as SessionId
    const now = Date.now()
    // Build real DSH plugin-record events using createTestSession + appendPluginRecord so event shapes match runtime 1:1
    const buildRealSessionEvents = (
      id: string,
      populate: (s: Session) => void,
    ) => {
      const s = createTestSession(id as SessionId)
      populate(s)
      return s.snapshotEvents()
    }
    const groupEvents = buildRealSessionEvents(sharedId, s => {
      appendPluginRecord(s, 'plugin:apsis-group-chat/session', {
        groupId: 'grp-a',
        title: 'Source A Group',
        topic: 'From A',
        memberAgentIds: ['a1', 'a2'],
        routingMode: 'mention_and_judge',
        createdAt: new Date(now).toISOString(),
      })
    })
    const singleChatEvents = buildRealSessionEvents(sharedId, s => {
      s.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'Normal 1v1 chat in Source B' }] }),
        { surfaceOp: 'append' },
      )
    })
    const cGroupEvents = buildRealSessionEvents('room-c', s => {
      appendPluginRecord(s, 'plugin:apsis-group-chat/session', {
        groupId: 'grp-c',
        title: 'Source C Group',
        topic: 'From C',
        memberAgentIds: ['a1'],
        routingMode: 'mention_only',
        createdAt: new Date(now).toISOString(),
      })
    })

    let releaseARead!: () => void
    const aReadPaused = new Promise<void>(r => {
      releaseARead = r
    })
    let aOpenStarted!: () => void
    const aOpenEntered = new Promise<void>(r => {
      aOpenStarted = r
    })
    let bDeleteCalls = 0

    class MockPersistenceService extends Service {
      constructor(
        owner: Context,
        private readonly impl: {
          list: () => Promise<readonly { header: { id: SessionId; createdAt: number }; revision: string }[]>
          open: (id: SessionId) => Promise<{
            id: SessionId
            header: { id: SessionId; createdAt: number }
            read: () => Promise<{ events: readonly unknown[] }>
            close: () => Promise<void>
          }>
          delete?: (id: SessionId) => Promise<void>
        },
      ) {
        super(owner, 'sessionPersistence', true)
      }
      list() {
        return this.impl.list()
      }
      async open(id: SessionId) {
        const h = await this.impl.open(id)
        return {
          ...h,
          header: makeMockSessionHeader(h.header.id, h.header),
          inheritedEventCount: ZERO_OFFSET,
        }
      }
      delete(id: SessionId) {
        return this.impl.delete ? this.impl.delete(id) : Promise.resolve()
      }
    }

    try {
      ctx.apsisAgentProfile.createProfile({ agentId: 'a1', displayName: 'Alpha' })
      ctx.apsisAgentProfile.createProfile({ agentId: 'a2', displayName: 'Beta' })

      // 1) P0-01: Mount A (group X paused mid-read), swap to B (same ID is single chat, same revision!)
      const forkA = ctx.plugin(
        class SourceA extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: sharedId, createdAt: now }, revision: 'rev-1' }],
              open: async id => {
                aOpenStarted()
                await aReadPaused
                return {
                  id,
                  header: { id, createdAt: now },
                  read: async () => ({ events: groupEvents }),
                  close: async () => {},
                }
              },
            })
          }
        },
      )
      await aOpenEntered
      await forkA.dispose()

      const forkB = ctx.plugin(
        class SourceB extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: sharedId, createdAt: now }, revision: 'rev-1' }],
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: singleChatEvents }),
                close: async () => {},
              }),
              delete: async () => {
                bDeleteCalls += 1
                throw new Error('SHOULD_NEVER_DELETE_SOURCE_B_SINGLE_CHAT')
              },
            })
          }
        },
      )

      await forkB

      // Release stale A scan while B is active
      releaseARead()
      await ctx.apsisGroupChat.refreshPersistedGroups()

      const snapB = ctx.apsisGroupChat.getSnapshot()
      expect(snapB.indexReady).toBe(true)
      expect(snapB.persistenceConnected).toBe(true)
      expect(snapB.groups.find(g => g.sessionId === sharedId)).toBeUndefined()
      await expect(ctx.apsisGroupChat.deleteGroupSession(sharedId)).rejects.toMatchObject({
        code: 'APSIS_GROUP_NOT_FOUND',
      })
      expect(bDeleteCalls).toBe(0)

      // 2) P1-02 + R2-P1-04: Unmounting B leaves a zero-source gap where in-flight refresh settles
      // promptly with `persistenceConnected=false, indexReady=true`, and mounting blocked Source C
      // keeps early `refreshPersistedGroups()` waiting until C completes.
      let releaseCList!: () => void
      const cListGate = new Promise<void>(r => {
        releaseCList = r
      })
      let cListStarted!: () => void
      const cListEntered = new Promise<void>(r => {
        cListStarted = r
      })
      const refreshBeforeUnmount = ctx.apsisGroupChat.refreshPersistedGroups()
      await forkB.dispose()
      await refreshBeforeUnmount
      expect(ctx.apsisGroupChat.getSnapshot()).toMatchObject({
        indexReady: true,
        persistenceConnected: false,
      })

      const forkC = ctx.plugin(
        class SourceC extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => {
                cListStarted()
                await cListGate
                return [{ header: { id: 'room-c' as SessionId, createdAt: now }, revision: 'rev-c1' }]
              },
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: cGroupEvents }),
                close: async () => {},
              }),
            })
          }
        },
      )
      await cListEntered
      const earlyRefresh = ctx.apsisGroupChat.refreshPersistedGroups()
      let earlyResolved = false
      void earlyRefresh.then(() => {
        earlyResolved = true
      })
      await sleep(30)
      expect(earlyResolved).toBe(false)
      releaseCList()
      await earlyRefresh
      expect(ctx.apsisGroupChat.getSnapshot()).toMatchObject({
        indexReady: true,
        persistenceConnected: true,
      })
      expect(ctx.apsisGroupChat.getSnapshot().groups.map(g => g.sessionId)).toEqual(['room-c'])
      await forkC.dispose()
      await sleep(20)

      // 3) P1-01: First scan fails on Source D -> unmount D -> subscriber MUST receive indexReady: true
      const seenReadyValues: boolean[] = []
      const unsub = ctx.apsisGroupChat.subscribe(snap => {
        seenReadyValues.push(snap.indexReady)
      })
      try {
        const forkD = ctx.plugin(
          class SourceDFailing extends MockPersistenceService {
            constructor(owner: Context) {
              super(owner, {
                list: async () => {
                  throw new Error('disk offline')
                },
                open: async () => {
                  throw new Error('disk offline')
                },
              })
            }
          },
        )
        await sleep(40)
        expect(ctx.apsisGroupChat.getSnapshot().indexReady).toBe(false)
        expect(seenReadyValues).toContain(false)

        await forkD.dispose()
        await waitUntil(
          () => seenReadyValues[seenReadyValues.length - 1] === true,
          'subscriber received indexReady=true after failed source unmounted',
        )
        expect(ctx.apsisGroupChat.getSnapshot().indexReady).toBe(true)
      } finally {
        unsub()
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('enforces 1..N judge fallback, hidden-identity judge neutrality, full scenario, and attachment-only transcript (P1-03/P1-04/P2-01/P2-04)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apsis-ux5-judge-hardening-'))
    tempDirs.push(root)

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_and_judge' })
    await sleep(60)

    class SimpleAdapter extends LlmAdapter {
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'text-delta', text: '收到。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new SimpleAdapter()))

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'alpha',
        displayName: 'Alpha',
        bio: 'Analyst',
        primaryModel: { provider: 'mock', model: 'm1' },
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'beta',
        displayName: 'Beta',
        bio: 'Artist',
        primaryModel: { provider: 'mock', model: 'm1' },
      })
      const longTailMarker = 'TAIL_RULE_MUST_NOT_BE_CLIPPED_9999'
      const longScenario = `${'规则前置说明。'.repeat(1300)}\n${longTailMarker}`
      expect(longScenario.length).toBeGreaterThan(8500)

      const room = await ctx.apsisGroupChat.createGroupSession({
        title: 'Judge Hardening',
        topic: longScenario,
        memberAgentIds: ['alpha', 'beta'],
        routingMode: 'mention_and_judge',
        hideHumanIdentity: true,
      })

      // P1-03: Empty array, empty object, and unknown member all deterministically fall back to [alpha]
      for (const badJudgeReply of ['{"speakers":[]}', '{}', '{"speakers":["nonexistent"]}']) {
        const res = await ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '大家好', {
          customJudgeInvoker: async () => badJudgeReply,
        })
        expect(res.spokenAgentIds).toEqual(['alpha'])
      }

      // P1-04 + P2-01 + P2-04: Attachment-only user message under hideHumanIdentity sees neutral prompt, full >8000-char scenario, and attachment placeholder
      const clueFilePath = join(root, 'clues.txt')
      writeFileSync(clueFilePath, 'secret clue inside attachment', 'utf8')
      ctx.provide('attachments' as never, {
        saveFile: async (input: { readonly data: Uint8Array; readonly name?: string }) => ({
          attachmentId: 'sha256:clues-attach-1',
          name: input.name ?? 'clues.txt',
          mediaType: 'text/plain',
          bytes: input.data.byteLength,
        }),
        fileHostPath: () => clueFilePath,
      })
      const capturedJudge: Array<{ system: string; prompt: string }> = []
      await ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '', {
        attachments: [
          {
            kind: 'file',
            name: 'clues.txt',
            mediaType: 'text/plain',
            dataBase64: Buffer.from('secret clue inside attachment', 'utf8').toString('base64'),
          },
        ],
        customJudgeInvoker: async req => {
          capturedJudge.push({ system: req.system, prompt: req.prompt })
          return '{"speakers":["beta"]}'
        },
      })
      expect(capturedJudge).toHaveLength(1)
      expect(capturedJudge[0]!.system).not.toMatch(/\buser\b|\bhuman\b|\bAI\b/i)
      expect(capturedJudge[0]!.prompt).toContain('### Candidate Participants')
      expect(capturedJudge[0]!.prompt).toContain(longTailMarker)
      expect(capturedJudge[0]!.prompt).toContain('[File: clues.txt]')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('hardens context usage caches, global default switch, stale probes, inline file tokens, and mid-turn prune remaining hops (P2-02/03/05/06/07/08)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apsis-ux5-ctx-hardening-'))
    tempDirs.push(root)

    let currentDefaultModel = 'default-64k'
    let slow64kResolve: ((info: LlmResolvedModelInfo) => void) | null = null
    let slow64kArmed = false

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: currentDefaultModel }),
      saveSelection: async () => {},
    } as never)

    const inlineFilePath = join(root, 'large-notes.txt')
    const inlineTextBody = '这是一段用于测试文本附件完整展开估算的中文材料。'.repeat(190)
    writeFileSync(inlineFilePath, inlineTextBody, 'utf8')
    const inlineBytes = Buffer.byteLength(inlineTextBody, 'utf8')
    expect(inlineBytes).toBeLessThan(16 * 1024)
    ctx.provide('attachments' as never, {
      fileHostPath: () => inlineFilePath,
    })

    ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'round_robin' })
    await sleep(60)

    let releaseFirstSpeaker!: () => void
    const firstSpeakerGate = new Promise<void>(r => {
      releaseFirstSpeaker = r
    })
    let firstSpeakerEntered!: () => void
    const firstSpeakerStarted = new Promise<void>(r => {
      firstSpeakerEntered = r
    })
    let gateSpeakerA = false
    let capturedRetrySystem = ''

    class ContextHardeningAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        if (model === 'race-model') {
          if (slow64kArmed) {
            slow64kArmed = false
            return new Promise<LlmResolvedModelInfo>(resolve => {
              slow64kResolve = resolve
            })
          }
          return Promise.resolve({
            provider,
            id: model,
            name: model,
            context: { contextWindow: 8_000 },
          })
        }
        const cw =
          model === 'default-64k' ? 64_000 : model === 'default-8k' ? 8_000 : 128_000
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          context: { contextWindow: cw },
        })
      }

      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (gateSpeakerA && options.system?.includes('LONG_PERSONA_MARKER')) {
          gateSpeakerA = false
          firstSpeakerEntered()
          await firstSpeakerGate
        }
        if (options.system?.includes('LEGACY_STEP_START_TOPIC')) {
          capturedRetrySystem = options.system
        }
        yield { type: 'text-delta', text: '短回复。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new ContextHardeningAdapter()))

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'longp',
        displayName: 'LongPersona',
        primaryModel: { provider: 'mock', model: 'fixed-128k' },
        initialPersonaContent: `LONG_PERSONA_MARKER ${'超长人设设定段落内容。'.repeat(700)}`,
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'shortp',
        displayName: 'ShortPersona',
        initialPersonaContent: 'Short.',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'thirdp',
        displayName: 'ThirdPersona',
        primaryModel: { provider: 'mock', model: 'fixed-128k' },
        initialPersonaContent: 'Third.',
      })

      const room = await ctx.apsisGroupChat.createGroupSession({
        title: 'Context Hardening',
        topic: '初始场景',
        memberAgentIds: ['longp', 'shortp', 'thirdp'],
        routingMode: 'round_robin',
      })

      // P2-05: Initial global default (64k) probed; switching global default to 8k re-probes immediately
      await waitUntil(
        () => ctx.apsisGroupChat.getGroup(room.sessionId)?.contextUsage?.contextWindow === 64_000,
        'initial global default 64k window',
      )
      currentDefaultModel = 'default-8k'
      ctx.emit('loader/volatile-update' as never)
      await waitUntil(
        () => ctx.apsisGroupChat.getGroup(room.sessionId)?.contextUsage?.contextWindow === 8_000,
        'switched global default 8k window',
      )

      // P2-03 + P2-07: Mid-turn remove queued member shrinks remainingRelayHops; short speaker after long speaker keeps max systemTokens, and removing long speaker drops it
      gateSpeakerA = true
      const turnPromise = ctx.apsisGroupChat.sendGroupMessage(room.sessionId, '全员说一句')
      await firstSpeakerStarted
      expect(ctx.apsisGroupChat.getGroup(room.sessionId)!.relay.remainingRelayHops).toBe(2)
      ctx.apsisGroupChat.updateGroupRoster(room.sessionId, {
        memberAgentIds: ['longp', 'shortp'],
      })
      expect(ctx.apsisGroupChat.getGroup(room.sessionId)!.relay.remainingRelayHops).toBe(1)
      releaseFirstSpeaker()
      await turnPromise

      const usageBothSpoke = ctx.apsisGroupChat.getGroup(room.sessionId)!.contextUsage!
      expect(usageBothSpoke.systemTokens).toBeGreaterThan(3000)

      ctx.apsisGroupChat.updateGroupRoster(room.sessionId, {
        memberAgentIds: ['shortp', 'thirdp'],
      })
      const usageAfterRemovingLong = ctx.apsisGroupChat.getGroup(room.sessionId)!.contextUsage!
      expect(usageAfterRemovingLong.systemTokens).toBeLessThan(1200)

      // P2-08: Inline UTF-8 text attachment reports realistic expanded tokens (> 2000, not 48)
      const beforeFileTokens = ctx.apsisGroupChat.getGroup(room.sessionId)!.contextUsage!.messageTokens
      const liveSession = ctx.sessions.get(room.sessionId as SessionId)!
      liveSession.append(
        'user/message',
        createUserMessage({
          content: [
            {
              type: 'file',
              attachment: {
                attachmentId: 'sha256:inline-notes-1',
                name: 'large-notes.txt',
                mediaType: 'text/plain',
                bytes: inlineBytes,
              },
            },
          ],
          source: { kind: 'user' },
        }),
        { surfaceOp: 'append' },
      )
      const afterFileTokens = ctx.apsisGroupChat.getGroup(room.sessionId)!.contextUsage!.messageTokens
      expect(afterFileTokens - beforeFileTokens).toBeGreaterThan(2000)

      // P2-06: Delayed stale probe (96k) cannot overwrite newer probe (8k)
      slow64kArmed = true
      ctx.apsisAgentProfile.updateProfile('thirdp', {
        primaryModel: { provider: 'mock', model: 'race-model' },
      })
      await sleep(20)
      expect(slow64kResolve).not.toBeNull()
      // Trigger a second probe for the same room (resolves immediately with 8_000)
      ctx.apsisGroupChat.updateGroupRoster(room.sessionId, { title: 'Context Hardening v2' })
      await waitUntil(
        () => ctx.apsisGroupChat.getGroup(room.sessionId)?.contextUsage?.contextWindow === 8_000,
        'newer 8k probe settled',
      )
      // Now resolve the delayed stale probe with 96_000 -> must be ignored!
      slow64kResolve!({
        provider: 'mock',
        id: 'race-model',
        name: 'race-model',
        context: { contextWindow: 96_000 },
      })
      await sleep(30)
      ctx.apsisGroupChat.updateGroupRoster(room.sessionId, {
        memberAgentIds: ['thirdp', 'longp'],
      })
      expect(ctx.apsisGroupChat.getGroup(room.sessionId)!.contextUsage!.contextWindow).toBe(8_000)

      // P2-02: Legacy failed record (missing effectiveTopic) freezes topic at matching step/start, not post-start edit
      const legacyRoom = await ctx.apsisGroupChat.createGroupSession({
        title: 'Legacy Retry Room',
        topic: 'LEGACY_STEP_START_TOPIC',
        memberAgentIds: ['longp', 'shortp'],
        routingMode: 'mention_only',
      })
      const legacySession = ctx.sessions.get(legacyRoom.sessionId as SessionId)!
      const userMsg = createUserMessage({ content: [{ type: 'text', text: '@longp 请回答' }], source: { kind: 'user' } })
      legacySession.append('turn/start', { turn: 1 })
      legacySession.append('user/message', userMsg, { surfaceOp: 'append' })
      legacySession.append('step/start', { turn: 1, step: 1 })
      // User edits topic AFTER step/start and BEFORE failed assistant/message lands
      appendPluginRecord(legacySession, 'plugin:apsis-group-chat/roster-updated', {
        topic: 'POST_START_EDITED_TOPIC',
        updatedAt: new Date().toISOString(),
      })
      const failedMsg = createAssistantMessage({ content: [{ type: 'text', text: '' }] })
      legacySession.append(
        'assistant/message',
        { turn: 1, step: 1, message: failedMsg },
        { surfaceOp: 'append' },
      )
      appendPluginRecord(legacySession, 'plugin:apsis-group-chat/turn-speaker', {
        turn: 1,
        messageId: String(failedMsg.id),
        agentId: 'longp',
        displayName: 'LongPersona',
        relayHop: 1,
        triggerMessageId: String(userMsg.id),
        error: { code: 'LEGACY_ERR', message: 'failed before effectiveTopic existed' },
      })
      legacySession.append('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'err' } } })

      await ctx.apsisGroupChat.retryGroupSpeaker(legacyRoom.sessionId, {
        messageId: String(failedMsg.id),
      })
      expect(capturedRetrySystem).toContain('LEGACY_STEP_START_TOPIC')
      expect(capturedRetrySystem).not.toContain('POST_START_EDITED_TOPIC')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('R2-P0-01/P0-02/P1-01/P1-02/P1-04: seals openGroupSession, authoritative delete verification, slow same-source scans, close-race reads, and persistenceConnected transitions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apsis-ux5-r2-isolation-'))
    tempDirs.push(root)

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
    await sleep(60)

    class R2Adapter extends LlmAdapter {
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new R2Adapter()))

    let cascadeDeleteCalls = 0
    ctx.provide('apsisMemory' as never, {
      isDisposed: false,
      isMemoryEnabled: () => false,
      deleteSessionCascade: async () => {
        cascadeDeleteCalls += 1
      },
    })

    const makeEvents = (
      id: string,
      opts: { readonly isGroup: boolean; readonly topic?: string; readonly userText: string },
    ) => {
      const store = createTestSession(id as SessionId, undefined, { agentPreset: 'apsis-chat' })
      if (opts.isGroup) {
        appendPluginRecord(store, 'plugin:apsis-group-chat/session', {
          groupId: `grp_${id}`,
          title: `Room ${id}`,
          topic: opts.topic ?? 'topic-A',
          memberAgentIds: ['alpha', 'beta'],
          maxRelayHops: 2,
          routingMode: 'mention_only',
          memoryMode: 'readonly',
          hideHumanIdentity: false,
        })
      }
      store.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: opts.userText }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      return store.snapshotEvents()
    }

    class MockPersistenceService extends Service {
      constructor(
        owner: Context,
        private readonly impl: {
          list: () => Promise<
            readonly {
              readonly header: { readonly id: SessionId; readonly createdAt: number }
              readonly revision?: string
            }[]
          >
          open: (
            id: SessionId,
            mode?: 'read' | 'write',
          ) => Promise<{
            readonly id: SessionId
            readonly header: { readonly id: SessionId; readonly createdAt: number }
            read: (offset?: number) => Promise<{ readonly events: readonly unknown[] }>
            append: (events: readonly unknown[]) => Promise<void>
            flush: () => Promise<void>
            close: () => Promise<void>
          }>
          delete?: (id: SessionId) => Promise<void>
        },
      ) {
        super(owner, 'sessionPersistence', true)
      }
      list() {
        return this.impl.list()
      }
      async create(header: Session['header']) {
        return {
          id: header.id,
          header,
          inheritedEventCount: ZERO_OFFSET,
          read: async () => ({ events: [] }),
          append: async () => {},
          flush: async () => {},
          close: async () => {},
        }
      }
      async open(id: SessionId, mode?: 'read' | 'write') {
        const h = await this.impl.open(id, mode)
        return {
          ...h,
          header: makeMockSessionHeader(h.header.id, h.header as Partial<Session['header']>),
          inheritedEventCount: ZERO_OFFSET,
        }
      }
      delete(id: SessionId) {
        return this.impl.delete ? this.impl.delete(id) : Promise.resolve()
      }
    }

    class MockSessionQueryService extends Service {
      constructor(
        owner: Context,
        private readonly impl: {
          observeSession: (
            id: SessionId,
          ) => Promise<{
            readonly header: { readonly id: SessionId; readonly createdAt: number }
            readonly events: readonly unknown[]
            [Symbol.dispose]?: () => void
          }>
        },
      ) {
        super(owner, 'sessionQuery', true)
      }
      observeSession(id: SessionId) {
        return this.impl.observeSession(id)
      }
    }

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'alpha',
        displayName: 'Alpha',
        bio: 'Analyst',
        primaryModel: { provider: 'mock', model: 'm1' },
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'beta',
        displayName: 'Beta',
        bio: 'Designer',
        primaryModel: { provider: 'mock', model: 'm1' },
      })

      const now = Date.now()
      const sharedId = 'r2-shared-sid'
      const groupAEvents = makeEvents(sharedId, { isGroup: true, topic: 'topic-A', userText: 'message in A' })
      const singleBEvents = makeEvents(sharedId, { isGroup: false, userText: 'single chat in B' })

      // 1) R2-P0-01 Part A: openGroupSession paused on A's write handle read() across A -> B (single chat)
      let aWriteReadEntered!: () => void
      const aWriteReadHit = new Promise<void>(r => {
        aWriteReadEntered = r
      })
      let releaseAWriteRead!: () => void
      const aWriteReadGate = new Promise<void>(r => {
        releaseAWriteRead = r
      })

      const forkA = ctx.plugin(
        class SourceA extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: sharedId as SessionId, createdAt: now }, revision: 'a1' }],
              open: async (id, mode) => ({
                id,
                header: { id, createdAt: now },
                read: async () => {
                  if (mode === 'write') {
                    aWriteReadEntered()
                    await aWriteReadGate
                  }
                  return { events: groupAEvents }
                },
                append: async () => {},
                flush: async () => {},
                close: async () => {},
              }),
            })
          }
        },
      )
      await forkA
      await ctx.apsisGroupChat.refreshPersistedGroups()
      expect(ctx.apsisGroupChat.getSnapshot().groups.some(g => g.sessionId === sharedId)).toBe(true)

      const staleOpenA = ctx.apsisGroupChat.openGroupSession(sharedId)
      staleOpenA.catch(() => {})
      await aWriteReadHit

      // R2-P1-04: Capture subscriber sequence across A unmount -> B mount -> B ready
      const transitionLog: Array<{ indexReady?: boolean; persistenceConnected?: boolean; count: number }> = []
      const unsubTransitions = ctx.apsisGroupChat.subscribe(snap => {
        transitionLog.push({
          indexReady: snap.indexReady,
          persistenceConnected: snap.persistenceConnected,
          count: snap.groups.length,
        })
      })

      let bDeleteCalls = 0
      await forkA.dispose()
      await sleep(15)
      expect(ctx.apsisGroupChat.getSnapshot()).toMatchObject({
        indexReady: true,
        persistenceConnected: false,
      })

      const forkB = ctx.plugin(
        class SourceB extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: sharedId as SessionId, createdAt: now }, revision: 'b1' }],
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: singleBEvents }),
                append: async () => {},
                flush: async () => {},
                close: async () => {},
              }),
              delete: async () => {
                bDeleteCalls += 1
              },
            })
          }
        },
      )
      await forkB
      await ctx.apsisGroupChat.refreshPersistedGroups()
      unsubTransitions()
      expect(transitionLog.some(t => t.indexReady === true && t.persistenceConnected === false)).toBe(true)
      expect(transitionLog.some(t => t.indexReady === true && t.persistenceConnected === true)).toBe(true)

      // Calling openGroupSession on B MUST NOT coalesce onto A's pending open — rejects 404 immediately!
      await expect(ctx.apsisGroupChat.openGroupSession(sharedId)).rejects.toMatchObject({
        code: 'APSIS_GROUP_NOT_FOUND',
        statusCode: 404,
      })
      // Releasing A's paused read MUST reject 503 and NEVER resurrect A or allow deleting B!
      releaseAWriteRead()
      await expect(staleOpenA).rejects.toMatchObject({
        code: 'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
        statusCode: 503,
      })
      await expect(ctx.apsisGroupChat.deleteGroupSession(sharedId)).rejects.toMatchObject({
        code: 'APSIS_GROUP_NOT_FOUND',
        statusCode: 404,
      })
      expect(bDeleteCalls).toBe(0)
      expect(cascadeDeleteCalls).toBe(0)
      await forkB.dispose()
      await sleep(15)

      // 2) R2-P0-01 Part B: Delayed A open() NotFound MUST NOT delete B's newly indexed group chat
      let aNotFoundEntered!: () => void
      const aNotFoundHit = new Promise<void>(r => {
        aNotFoundEntered = r
      })
      let releaseANotFound!: () => void
      const aNotFoundGate = new Promise<void>(r => {
        releaseANotFound = r
      })
      const forkANf = ctx.plugin(
        class SourceANf extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: sharedId as SessionId, createdAt: now }, revision: 'anf1' }],
              open: async (id, mode) => {
                if (mode === 'write') {
                  aNotFoundEntered()
                  await aNotFoundGate
                  throw Object.assign(new Error('not found'), { name: 'SessionPersistenceNotFoundError' })
                }
                return {
                  id,
                  header: { id, createdAt: now },
                  read: async () => ({ events: groupAEvents }),
                  append: async () => {},
                  flush: async () => {},
                  close: async () => {},
                }
              },
            })
          }
        },
      )
      await forkANf
      await ctx.apsisGroupChat.refreshPersistedGroups()
      const pendingNfOpen = ctx.apsisGroupChat.openGroupSession(sharedId)
      pendingNfOpen.catch(() => {})
      await aNotFoundHit
      await forkANf.dispose()
      await sleep(15)

      const forkBGroup = ctx.plugin(
        class SourceBGroup extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: sharedId as SessionId, createdAt: now }, revision: 'bg1' }],
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: groupAEvents }),
                append: async () => {},
                flush: async () => {},
                close: async () => {},
              }),
            })
          }
        },
      )
      await forkBGroup
      await ctx.apsisGroupChat.refreshPersistedGroups()
      expect(ctx.apsisGroupChat.getSnapshot().groups.some(g => g.sessionId === sharedId)).toBe(true)

      // R3-P2-03: Unmounting Source A aborts pendingNfOpen immediately with 503 (never hanging),
      // and releasing A's delayed NotFound afterwards STILL leaves B's group intact!
      await expect(pendingNfOpen).rejects.toMatchObject({
        code: 'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
        statusCode: 503,
      })
      releaseANotFound()
      await sleep(15)
      expect(ctx.apsisGroupChat.getSnapshot().groups.some(g => g.sessionId === sharedId)).toBe(true)

      // 3) R2-P0-02 Scenario 1: Live session from A stays in SessionStore across switch to B (single chat) -> delete MUST refuse without touching B or memory!
      const liveCollisionSid = 'r2-live-collision-sid'
      const liveCollisionGroupEvents = makeEvents(liveCollisionSid, {
        isGroup: true,
        topic: 'topic-live-A',
        userText: 'live message in A',
      })
      const liveCollisionSingleEvents = makeEvents(liveCollisionSid, {
        isGroup: false,
        userText: 'single chat in B',
      })
      await forkBGroup.dispose()
      await sleep(15)
      const forkLiveA = ctx.plugin(
        class SourceLiveA extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [
                { header: { id: liveCollisionSid as SessionId, createdAt: now }, revision: 'la1' },
              ],
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: liveCollisionGroupEvents }),
                append: async () => {},
                flush: async () => {},
                close: async () => {},
              }),
            })
          }
        },
      )
      await forkLiveA
      await ctx.apsisGroupChat.refreshPersistedGroups()
      await ctx.apsisGroupChat.openGroupSession(liveCollisionSid)
      // Unmount A while keeping the live session in SessionStore (note: composite lifecycle detaches on fork dispose
      // when using real persistence, so simulate an external live session in SessionStore matching 汐汐's repro!)
      await forkLiveA.dispose()
      await sleep(15)
      if (!ctx.sessions.get(liveCollisionSid as SessionId)) {
        const externalLive = await createStoreSession(ctx, liveCollisionSid as SessionId, {
          seed: liveCollisionGroupEvents as never,
          meta: { agentPreset: 'apsis-chat' },
        })
        expect(ctx.apsisGroupChat.getGroup(externalLive.id)).toBeDefined()
      }
      let bLiveCollisionDeleteCalls = 0
      const forkBSingle = ctx.plugin(
        class SourceBSingle extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [
                { header: { id: liveCollisionSid as SessionId, createdAt: now }, revision: 'bs1' },
              ],
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: liveCollisionSingleEvents }),
                append: async () => {},
                flush: async () => {},
                close: async () => {},
              }),
              delete: async () => {
                bLiveCollisionDeleteCalls += 1
              },
            })
          }
        },
      )
      await forkBSingle
      await ctx.apsisGroupChat.refreshPersistedGroups()
      await expect(ctx.apsisGroupChat.deleteGroupSession(liveCollisionSid)).rejects.toMatchObject({
        code: 'APSIS_GROUP_NOT_FOUND',
        statusCode: 404,
      })
      expect(bLiveCollisionDeleteCalls).toBe(0)
      expect(cascadeDeleteCalls).toBe(0)
      await forkBSingle.dispose()
      await sleep(15)

      // 4) R2-P0-02 Scenario 2: Stale sessionQuery fallback across query swap MUST NOT cache A as B's group
      let qObserveEntered!: () => void
      const qObserveHit = new Promise<void>(r => {
        qObserveEntered = r
      })
      let releaseQObserve!: () => void
      const qObserveGate = new Promise<void>(r => {
        releaseQObserve = r
      })
      let bQueryFallbackDeletes = 0
      let failBDirectOpen = true
      const forkQ1 = ctx.plugin(
        class QueryA extends MockSessionQueryService {
          constructor(owner: Context) {
            super(owner, {
              observeSession: async id => {
                qObserveEntered()
                await qObserveGate
                return { header: { id, createdAt: now }, events: groupAEvents }
              },
            })
          }
        },
      )
      const forkBQuery = ctx.plugin(
        class SourceBQuery extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: sharedId as SessionId, createdAt: now }, revision: 'bq1' }],
              open: async id => {
                if (failBDirectOpen) throw new Error('EIO temporary')
                return {
                  id,
                  header: { id, createdAt: now },
                  read: async () => ({ events: singleBEvents }),
                  append: async () => {},
                  flush: async () => {},
                  close: async () => {},
                }
              },
              delete: async () => {
                bQueryFallbackDeletes += 1
              },
            })
          }
        },
      )
      await qObserveHit
      await forkQ1.dispose()
      const forkQ2 = ctx.plugin(
        class QueryB extends MockSessionQueryService {
          constructor(owner: Context) {
            super(owner, {
              observeSession: async id => ({ header: { id, createdAt: now }, events: singleBEvents }),
            })
          }
        },
      )
      await forkQ2
      releaseQObserve()
      await sleep(30)
      failBDirectOpen = false
      await ctx.apsisGroupChat.refreshPersistedGroups()
      expect(ctx.apsisGroupChat.getSnapshot().groups.some(g => g.sessionId === sharedId)).toBe(false)
      await expect(ctx.apsisGroupChat.deleteGroupSession(sharedId)).rejects.toMatchObject({
        code: 'APSIS_GROUP_NOT_FOUND',
        statusCode: 404,
      })
      expect(bQueryFallbackDeletes).toBe(0)
      await forkQ2.dispose()
      await forkBQuery.dispose()
      await sleep(15)

      // 5) R2-P0-02 Scenario 3: Same persistence revises SID from group -> single chat with transient read failure
      let rev3 = 'rev-group-1'
      let failRev3Read = false
      let rev3Events = groupAEvents
      let rev3Deletes = 0
      const forkRev3 = ctx.plugin(
        class SourceRev3 extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: sharedId as SessionId, createdAt: now }, revision: rev3 }],
              open: async id => {
                if (failRev3Read) throw new Error('transient EIO')
                return {
                  id,
                  header: { id, createdAt: now },
                  read: async () => ({ events: rev3Events }),
                  append: async () => {},
                  flush: async () => {},
                  close: async () => {},
                }
              },
              delete: async () => {
                rev3Deletes += 1
              },
            })
          }
        },
      )
      await forkRev3
      await ctx.apsisGroupChat.refreshPersistedGroups()
      expect(ctx.apsisGroupChat.getSnapshot().indexReady).toBe(true)
      expect(ctx.apsisGroupChat.getSnapshot().groups.some(g => g.sessionId === sharedId)).toBe(true)

      rev3 = 'rev-single-2'
      rev3Events = singleBEvents
      failRev3Read = true
      await ctx.apsisGroupChat.refreshPersistedGroups()
      expect(ctx.apsisGroupChat.getSnapshot().indexReady).toBe(false)
      await expect(ctx.apsisGroupChat.deleteGroupSession(sharedId)).rejects.toMatchObject({
        code: 'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
        statusCode: 503,
      })
      expect(rev3Deletes).toBe(0)

      failRev3Read = false
      await expect(ctx.apsisGroupChat.deleteGroupSession(sharedId)).rejects.toMatchObject({
        code: 'APSIS_GROUP_NOT_FOUND',
        statusCode: 404,
      })
      expect(rev3Deletes).toBe(0)
      expect(cascadeDeleteCalls).toBe(0)
      await forkRev3.dispose()
      await sleep(15)

      // 6) R2-P1-01: Same-source slow scan paused in handle.close() MUST NOT overwrite live room settings
      const slowScanSid = 'r2-slow-scan-sid'
      const slowScanEvents = makeEvents(slowScanSid, {
        isGroup: true,
        topic: 'topic-A',
        userText: 'message in slow scan',
      })
      let pauseNextScanClose = true
      let scanCloseEntered!: () => void
      const scanCloseHit = new Promise<void>(r => {
        scanCloseEntered = r
      })
      let releaseScanClose!: () => void
      const scanCloseGate = new Promise<void>(r => {
        releaseScanClose = r
      })
      const capturedSystems: string[] = []
      const unsubReq = ctx.apsisGroupChat.onSpeakerRequest(info => {
        capturedSystems.push(info.request.system)
      })
      const forkSlowScan = ctx.plugin(
        class SourceSlowScan extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: slowScanSid as SessionId, createdAt: now }, revision: 's1' }],
              open: async (id, mode) => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: slowScanEvents }),
                append: async () => {},
                flush: async () => {},
                close: async () => {
                  if (mode === 'read' && pauseNextScanClose) {
                    pauseNextScanClose = false
                    scanCloseEntered()
                    await scanCloseGate
                  }
                },
              }),
            })
          }
        },
      )
      await scanCloseHit
      await ctx.apsisGroupChat.openGroupSession(slowScanSid)
      ctx.apsisGroupChat.updateGroupRoster(slowScanSid, {
        topic: 'new-live-scenario',
        hideHumanIdentity: true,
      })
      releaseScanClose()
      await sleep(30)
      const liveAfterScan = ctx.apsisGroupChat.getGroup(slowScanSid)!
      expect(liveAfterScan.topic).toBe('new-live-scenario')
      expect(liveAfterScan.hideHumanIdentity).toBe(true)
      await ctx.apsisGroupChat.sendGroupMessage(slowScanSid, '@alpha verify settings')
      unsubReq()
      expect(capturedSystems[capturedSystems.length - 1]).toContain('new-live-scenario')
      expect(capturedSystems[capturedSystems.length - 1]).not.toContain('human user')
      await forkSlowScan.dispose()
      await sleep(15)

      // 7) R2-P1-02: Cold getGroupMessages paused in handle.close() across A -> B (single chat) MUST NOT return A's messages
      let pauseMsgClose = false
      let msgCloseEntered!: () => void
      const msgCloseHit = new Promise<void>(r => {
        msgCloseEntered = r
      })
      let releaseMsgClose!: () => void
      const msgCloseGate = new Promise<void>(r => {
        releaseMsgClose = r
      })
      const forkMsgA = ctx.plugin(
        class SourceMsgA extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: sharedId as SessionId, createdAt: now }, revision: 'ma1' }],
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: groupAEvents }),
                append: async () => {},
                flush: async () => {},
                close: async () => {
                  if (pauseMsgClose) {
                    pauseMsgClose = false
                    msgCloseEntered()
                    await msgCloseGate
                  }
                },
              }),
            })
          }
        },
      )
      await forkMsgA
      await ctx.apsisGroupChat.refreshPersistedGroups()
      pauseMsgClose = true
      const pendingGetMsg = ctx.apsisGroupChat.getGroupMessages(sharedId)
      pendingGetMsg.catch(() => {})
      await msgCloseHit

      await forkMsgA.dispose()
      const forkMsgB = ctx.plugin(
        class SourceMsgB extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: sharedId as SessionId, createdAt: now }, revision: 'mb1' }],
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: singleBEvents }),
                append: async () => {},
                flush: async () => {},
                close: async () => {},
              }),
            })
          }
        },
      )
      await forkMsgB
      await ctx.apsisGroupChat.refreshPersistedGroups()
      releaseMsgClose()
      await expect(pendingGetMsg).rejects.toMatchObject({
        code: 'APSIS_GROUP_NOT_FOUND',
        statusCode: 404,
      })
      await forkMsgB.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('R2-P1-03/P2-01/P2-02: neutralizes default User placeholder under hideHumanIdentity, guards concurrent speaker resolveModelInfo races, and invalidates systemTokens immediately on bio/hide edits', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apsis-ux5-r2-prompts-ctx-'))
    tempDirs.push(root)

    let room1ResolveSlow: ((info: LlmResolvedModelInfo) => void) | null = null
    let armConcurrentRace = false
    let raceCallIndex = 0

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_and_judge' })
    await sleep(60)

    class R2PromptCtxAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        if (model === 'concurrent-speaker-race' && armConcurrentRace) {
          raceCallIndex += 1
          if (raceCallIndex === 1) {
            return new Promise<LlmResolvedModelInfo>(resolve => {
              room1ResolveSlow = resolve
            })
          }
          return Promise.resolve({
            provider,
            id: model,
            name: model,
            context: { contextWindow: 8_192 },
          })
        }
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          context: { contextWindow: 32_000 },
        })
      }

      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'text-delta', text: '收到。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new R2PromptCtxAdapter()))

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'alpha',
        displayName: 'Alpha',
        bio: 'Analyst',
        primaryModel: { provider: 'mock', model: 'm-steady' },
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'beta',
        displayName: 'Beta',
        bio: 'Writer',
        primaryModel: { provider: 'mock', model: 'm-steady' },
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'racer',
        displayName: 'Racer',
        bio: 'Runner',
        primaryModel: { provider: 'mock', model: 'concurrent-speaker-race' },
      })

      // 1) R2-P1-03: Default humanDisplayName ("User") under hideHumanIdentity maps to neutral peer alias across Judge & speaker prompts
      const hiddenRoom = await ctx.apsisGroupChat.createGroupSession({
        title: 'Hidden Default Alias',
        memberAgentIds: ['alpha', 'beta'],
        routingMode: 'mention_and_judge',
        hideHumanIdentity: true,
      })
      const capturedJudgePrompts: string[] = []
      const capturedSpeakerRequests: ProjectedSpeakerRequest[] = []
      const unsubSpeaker = ctx.apsisGroupChat.onSpeakerRequest(info => {
        if (info.sessionId === hiddenRoom.sessionId) {
          capturedSpeakerRequests.push(info.request)
        }
      })
      await ctx.apsisGroupChat.sendGroupMessage(hiddenRoom.sessionId, 'hello peers', {
        customJudgeInvoker: async req => {
          capturedJudgePrompts.push(req.prompt)
          return '{"speakers":["alpha"]}'
        },
      })
      unsubSpeaker()

      expect(capturedJudgePrompts[0]).toContain('[Alex]: hello peers')
      expect(capturedJudgePrompts[0]).not.toContain('[User]')
      expect(capturedSpeakerRequests[0]!.system).toContain('- Alex')
      expect(capturedSpeakerRequests[0]!.system).not.toContain('- User')
      const speakerMsgText = capturedSpeakerRequests[0]!.messages
        .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
        .join('\n')
      expect(speakerMsgText).toContain('[Alex]: hello peers')
      expect(speakerMsgText).not.toContain('[User]')

      // Collision safety: when roster already has a member named "Alex", neutral alias shifts to "Quinn"
      const collisionProjected = projectMessagesForSpeaker({
        speaker: { agentId: 'a1', displayName: 'Alex', provider: 'mock', model: 'm1' },
        roster: [{ agentId: 'a1', displayName: 'Alex', bio: '', accentColor: '#111' }],
        speakerPersonaPrompt: 'You are Alex.',
        historyMessages: [
          createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }),
        ],
        speakerByMessageId: new Map(),
        humanDisplayName: 'User',
        hideHumanIdentity: true,
        groupId: 'grp-collision',
      })
      expect(collisionProjected.system).toContain('- Quinn')
      expect(collisionProjected.system).not.toContain('- User')

      // 2) R2-P2-02: Clearing long humanBio + enabling hideHumanIdentity IMMEDIATELY drops systemTokens
      const bioRoom = await ctx.apsisGroupChat.createGroupSession({
        title: 'Bio Invalidation Room',
        memberAgentIds: ['alpha', 'beta'],
        routingMode: 'round_robin',
        hideHumanIdentity: false,
        humanBio: '超长个人简介说明文字。'.repeat(220),
      })
      await ctx.apsisGroupChat.sendGroupMessage(bioRoom.sessionId, '先聊一轮')
      const highTokens = ctx.apsisGroupChat.getGroup(bioRoom.sessionId)!.contextUsage!.systemTokens
      expect(highTokens).toBeGreaterThan(1_500)

      ctx.apsisGroupChat.updateGroupRoster(bioRoom.sessionId, {
        humanBio: '',
        hideHumanIdentity: true,
      })
      const droppedTokens = ctx.apsisGroupChat.getGroup(bioRoom.sessionId)!.contextUsage!.systemTokens
      expect(droppedTokens).toBeLessThan(highTokens - 1_000)

      // 3) R2-P2-01: Concurrent 2-room speaker resolveModelInfo race cannot regress 8192 back to 48000
      const raceRoom1 = await ctx.apsisGroupChat.createGroupSession({
        title: 'Race Room 1',
        memberAgentIds: ['racer', 'alpha'],
        routingMode: 'mention_only',
      })
      const raceRoom2 = await ctx.apsisGroupChat.createGroupSession({
        title: 'Race Room 2',
        memberAgentIds: ['racer', 'alpha'],
        routingMode: 'mention_only',
      })
      // Wait for initial creation probes (if any) to settle, then arm speaker-turn race cleanly
      await sleep(30)
      armConcurrentRace = true
      raceCallIndex = 0
      room1ResolveSlow = null

      const send1 = ctx.apsisGroupChat.sendGroupMessage(raceRoom1.sessionId, '@racer turn 1')
      await waitUntil(() => room1ResolveSlow !== null, 'room 1 speaker resolveModelInfo paused')
      await ctx.apsisGroupChat.sendGroupMessage(raceRoom2.sessionId, '@racer turn 2')
      expect(ctx.apsisGroupChat.getGroup(raceRoom2.sessionId)!.contextUsage!.contextWindow).toBe(
        8_192,
      )
      // Now resolve Room 1's older slow resolveModelInfo with 48_000 -> MUST NOT overwrite 8_192!
      room1ResolveSlow!({
        provider: 'mock',
        id: 'concurrent-speaker-race',
        name: 'concurrent-speaker-race',
        context: { contextWindow: 48_000 },
      })
      await send1
      expect(ctx.apsisGroupChat.getGroup(raceRoom1.sessionId)!.contextUsage!.contextWindow).toBe(
        8_192,
      )
      expect(ctx.apsisGroupChat.getGroup(raceRoom2.sessionId)!.contextUsage!.contextWindow).toBe(
        8_192,
      )
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('R3-P0-01/P0-02/P0-03/P1-01/P1-02/P1-04/P2-02/P2-03: enforces live-session privacy isolation, groupId delete proof, entry-frozen source, query-engine readiness, query swap wakeup, concurrent delete coalescing, and abortable open', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apsis-ux5-r3-hardening-'))
    tempDirs.push(root)

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
    await sleep(60)

    const seenLlmPrompts: string[] = []
    class R3Adapter extends LlmAdapter {
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        seenLlmPrompts.push(JSON.stringify(options.messages))
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new R3Adapter()))

    let cascadeDeleteCalls = 0
    let cascadeHook: (() => Promise<void>) | null = null
    ctx.provide('apsisMemory' as never, {
      isDisposed: false,
      isMemoryEnabled: () => false,
      deleteSessionCascade: async () => {
        cascadeDeleteCalls += 1
        if (cascadeHook) await cascadeHook()
      },
    })

    const makeEvents = (
      id: string,
      opts: {
        readonly isGroup: boolean
        readonly groupId?: string
        readonly userText: string
        readonly fileAttachmentId?: string
      },
    ) => {
      const store = createTestSession(id as SessionId, undefined, { agentPreset: 'apsis-chat' })
      if (opts.isGroup) {
        appendPluginRecord(store, 'plugin:apsis-group-chat/session', {
          groupId: opts.groupId ?? `grp_${id}`,
          title: `Room ${opts.groupId ?? id}`,
          topic: 'scenario',
          memberAgentIds: ['alpha', 'beta'],
          maxRelayHops: 2,
          routingMode: 'mention_only',
          memoryMode: 'readonly',
          hideHumanIdentity: false,
        })
      }
      const blocks: Array<Record<string, unknown>> = [{ type: 'text', text: opts.userText }]
      if (opts.fileAttachmentId) {
        blocks.push({
          type: 'file',
          attachment: {
            attachmentId: opts.fileAttachmentId,
            name: 'secret.txt',
            mediaType: 'text/plain',
            bytes: 12,
          },
        })
      }
      store.append(
        'user/message',
        createUserMessage({ content: blocks as never, source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      return store.snapshotEvents()
    }

    class MockPersistenceService extends Service {
      constructor(
        owner: Context,
        private readonly impl: {
          list: () => Promise<
            readonly {
              readonly header: { readonly id: SessionId; readonly createdAt: number }
              readonly revision?: string
            }[]
          >
          open: (
            id: SessionId,
            mode?: 'read' | 'write',
          ) => Promise<{
            readonly id: SessionId
            readonly header: { readonly id: SessionId; readonly createdAt: number }
            read: (offset?: number) => Promise<{ readonly events: readonly unknown[] }>
            append: (events: readonly unknown[]) => Promise<void>
            flush: () => Promise<void>
            close: () => Promise<void>
          }>
          delete?: (id: SessionId) => Promise<void>
        },
      ) {
        super(owner, 'sessionPersistence', true)
      }
      list() {
        return this.impl.list()
      }
      async create(header: Session['header']) {
        return {
          id: header.id,
          header,
          inheritedEventCount: ZERO_OFFSET,
          read: async () => ({ events: [] }),
          append: async () => {},
          flush: async () => {},
          close: async () => {},
        }
      }
      async open(id: SessionId, mode?: 'read' | 'write') {
        const h = await this.impl.open(id, mode)
        return {
          ...h,
          header: makeMockSessionHeader(h.header.id, h.header as Partial<Session['header']>),
          inheritedEventCount: ZERO_OFFSET,
        }
      }
      delete(id: SessionId) {
        return this.impl.delete ? this.impl.delete(id) : Promise.resolve()
      }
    }

    class MockSessionQueryService extends Service {
      constructor(
        owner: Context,
        private readonly impl: {
          listSessions?: () => Promise<
            readonly { readonly id?: SessionId; readonly header: { readonly id: SessionId; readonly createdAt: number } }[]
          >
          observeSession: (
            id: SessionId,
          ) => Promise<{
            readonly header: { readonly id: SessionId; readonly createdAt: number }
            readonly events: readonly unknown[]
            [Symbol.dispose]?: () => void
          }>
        },
      ) {
        super(owner, 'sessionQuery', true)
      }
      listSessions() {
        return this.impl.listSessions ? this.impl.listSessions() : Promise.resolve([])
      }
      observeSession(id: SessionId) {
        return this.impl.observeSession(id)
      }
    }

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'alpha',
        displayName: 'Alpha',
        bio: 'Analyst',
        primaryModel: { provider: 'mock', model: 'm1' },
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'beta',
        displayName: 'Beta',
        bio: 'Designer',
        primaryModel: { provider: 'mock', model: 'm1' },
      })
      const now = Date.now()

      // 1) R3-P0-01: Stale cold group cache MUST NEVER hijack a real live ordinary single-chat Session
      const p01Sid = 'r3-p01-ordinary-sid'
      const p01GroupEvents = makeEvents(p01Sid, {
        isGroup: true,
        groupId: 'grp_old_a',
        userText: 'old group message',
      })
      const p01OrdinaryEvents = makeEvents(p01Sid, {
        isGroup: false,
        userText: 'PRIVATE_SINGLE_CHAT_SECRET_42',
      })
      let p01Rev = 'rev-group'
      let p01Events = p01GroupEvents
      const forkP01 = ctx.plugin(
        class SourceP01 extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: p01Sid as SessionId, createdAt: now }, revision: p01Rev }],
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: p01Events }),
                append: async () => {},
                flush: async () => {},
                close: async () => {},
              }),
            })
          }
        },
      )
      await forkP01
      await ctx.apsisGroupChat.refreshPersistedGroups()
      expect(ctx.apsisGroupChat.getSnapshot().groups.some(g => g.sessionId === p01Sid)).toBe(true)

      // Disk turns into ordinary single chat AND live single-chat Session enters SessionStore
      p01Rev = 'rev-ordinary'
      p01Events = p01OrdinaryEvents
      const liveOrdinary = await createStoreSession(ctx, p01Sid as SessionId, {
        seed: p01OrdinaryEvents as never,
        meta: { agentPreset: 'apsis-chat' },
      })
      await ctx.apsisGroupChat.refreshPersistedGroups()

      // Every single group operation MUST reject 404, zero LLM leak, and ordinary live session stays intact!
      await expect(ctx.apsisGroupChat.getGroupMessages(p01Sid)).rejects.toMatchObject({ statusCode: 404 })
      await expect(ctx.apsisGroupChat.openGroupSession(p01Sid)).rejects.toMatchObject({ statusCode: 404 })
      await expect(ctx.apsisGroupChat.sendGroupMessage(p01Sid, '@alpha hi')).rejects.toMatchObject({
        statusCode: 404,
      })
      await expect(ctx.apsisGroupChat.deleteGroupSession(p01Sid)).rejects.toMatchObject({
        statusCode: 404,
      })
      expect(seenLlmPrompts.join('\n')).not.toContain('PRIVATE_SINGLE_CHAT_SECRET_42')
      expect(ctx.sessions.get(p01Sid as SessionId)).toBe(liveOrdinary)
      await forkP01.dispose()
      await sleep(15)

      // 2) R3-P0-02: Delete MUST verify matching `groupId`, never deleting a different group C sharing the same SID!
      const p02Sid = 'r3-p02-groupid-sid'
      const p02GroupA = makeEvents(p02Sid, { isGroup: true, groupId: 'grp_A', userText: 'msg A' })
      const p02GroupC = makeEvents(p02Sid, { isGroup: true, groupId: 'grp_C', userText: 'msg C' })
      await createStoreSession(ctx, p02Sid as SessionId, { seed: p02GroupA as never })
      expect(ctx.apsisGroupChat.getGroup(p02Sid)?.groupId).toBe('grp_A')

      let p02DeleteCalls = 0
      const forkP02 = ctx.plugin(
        class SourceP02C extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: p02Sid as SessionId, createdAt: now }, revision: 'c1' }],
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: p02GroupC }),
                append: async () => {},
                flush: async () => {},
                close: async () => {},
              }),
              delete: async () => {
                p02DeleteCalls += 1
              },
            })
          }
        },
      )
      await forkP02
      await ctx.apsisGroupChat.refreshPersistedGroups()
      const cascadeBeforeP02 = cascadeDeleteCalls
      await expect(ctx.apsisGroupChat.deleteGroupSession(p02Sid)).rejects.toMatchObject({
        code: 'APSIS_GROUP_NOT_FOUND',
        statusCode: 404,
      })
      expect(p02DeleteCalls).toBe(0)
      expect(cascadeDeleteCalls).toBe(cascadeBeforeP02)
      await forkP02.dispose()
      await sleep(15)

      // 3) R3-P0-03 Path B: Pure in-memory delete (source=undefined) refuses cascade if Source B mounts mid-teardown
      const p03Room = await ctx.apsisGroupChat.createGroupSession({
        title: 'Pure Mem P03',
        memberAgentIds: ['alpha', 'beta'],
        routingMode: 'mention_only',
      })
      const p03Sid = p03Room.sessionId
      const p03SingleOnB = makeEvents(p03Sid, { isGroup: false, userText: 'single on B' })
      let forkP03B: ReturnType<typeof ctx.plugin> | null = null
      let p03BDeletes = 0
      const cascadeBeforeP03 = cascadeDeleteCalls
      // Mount Source B synchronously right as session/disposed fires during teardown
      const unsubDisposedHook = ctx.on('session/disposed', s => {
        if (String(s.id).replace(/^s_/, '') === p03Sid && !forkP03B) {
          forkP03B = ctx.plugin(
            class SourceP03B extends MockPersistenceService {
              constructor(owner: Context) {
                super(owner, {
                  list: async () => [{ header: { id: p03Sid as SessionId, createdAt: now }, revision: 'b1' }],
                  open: async id => ({
                    id,
                    header: { id, createdAt: now },
                    read: async () => ({ events: p03SingleOnB }),
                    append: async () => {},
                    flush: async () => {},
                    close: async () => {},
                  }),
                  delete: async () => {
                    p03BDeletes += 1
                  },
                })
              }
            },
          )
        }
      })
      await expect(ctx.apsisGroupChat.deleteGroupSession(p03Sid)).rejects.toMatchObject({
        code: 'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
        statusCode: 503,
      })
      unsubDisposedHook()
      expect(cascadeDeleteCalls).toBe(cascadeBeforeP03)
      expect(p03BDeletes).toBe(0)
      if (forkP03B) {
        await (forkP03B as { dispose(): Promise<void> }).dispose()
        await sleep(15)
      }

      // 4) R3-P1-01 + R3-P2-02: QueryEngine (`header.id` without top-level `item.id`) alive during persistence
      // unmount MUST keep `persistenceConnected=false`, AND first cold read failure MUST keep `indexReady=false`!
      const p11Sid = 'r3-p11-query-sid'
      const p11GroupEvents = makeEvents(p11Sid, { isGroup: true, groupId: 'grp_p11', userText: 'hi p11' })
      let queryReturnsRooms = true
      const forkLiveQuery = ctx.plugin(
        class RealShapeQuery extends MockSessionQueryService {
          constructor(owner: Context) {
            super(owner, {
              // R3-P2-02: Real DSH SessionRecord shape (`header.id` only, NO top-level `id`)!
              listSessions: async () =>
                queryReturnsRooms ? [{ header: { id: p11Sid as SessionId, createdAt: now } }] : [],
              observeSession: async id => ({
                header: { id, createdAt: now },
                events: p11GroupEvents,
              }),
            })
          }
        },
      )
      await forkLiveQuery
      await ctx.apsisGroupChat.refreshPersistedGroups()
      // Query-only finds room via `header.id`, AND reports `persistenceConnected: false`!
      expect(ctx.apsisGroupChat.getSnapshot()).toMatchObject({
        indexReady: true,
        persistenceConnected: false,
      })
      expect(ctx.apsisGroupChat.getSnapshot().groups.some(g => g.sessionId === p11Sid)).toBe(true)

      // Now mount persistence, verify `persistenceConnected: true`, then unmount persistence while QueryEngine returns []!
      queryReturnsRooms = false
      let failP11FirstRead = false
      const forkP11Persist = ctx.plugin(
        class PersistP11 extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: p11Sid as SessionId, createdAt: now }, revision: 'p1' }],
              open: async id => {
                if (failP11FirstRead) throw new Error('transient EIO on fresh mount')
                return {
                  id,
                  header: { id, createdAt: now },
                  read: async () => ({ events: p11GroupEvents }),
                  append: async () => {},
                  flush: async () => {},
                  close: async () => {},
                }
              },
            })
          }
        },
      )
      await forkP11Persist
      await ctx.apsisGroupChat.refreshPersistedGroups()
      expect(ctx.apsisGroupChat.getSnapshot()).toMatchObject({
        indexReady: true,
        persistenceConnected: true,
      })

      const gapSnaps: Array<{ indexReady?: boolean; persistenceConnected?: boolean; count: number }> = []
      const unsubGap = ctx.apsisGroupChat.subscribe(s => {
        gapSnaps.push({
          indexReady: s.indexReady,
          persistenceConnected: s.persistenceConnected,
          count: s.groups.length,
        })
      })
      await forkP11Persist.dispose()
      await ctx.apsisGroupChat.refreshPersistedGroups()
      unsubGap()
      // MUST NEVER emit `{ indexReady: true, persistenceConnected: true, count: 0 }` during persistence unmount!
      expect(
        gapSnaps.some(s => s.indexReady === true && s.persistenceConnected === true && s.count === 0),
      ).toBe(false)
      expect(ctx.apsisGroupChat.getSnapshot()).toMatchObject({
        indexReady: true,
        persistenceConnected: false,
      })

      // Fresh mount where cold read fails transiently MUST keep `indexReady: false`!
      failP11FirstRead = true
      const forkP11Fail = ctx.plugin(
        class PersistP11Fail extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: p11Sid as SessionId, createdAt: now }, revision: 'p2' }],
              open: async () => {
                throw new Error('transient read error')
              },
            })
          }
        },
      )
      await forkP11Fail
      await ctx.apsisGroupChat.refreshPersistedGroups()
      expect(ctx.apsisGroupChat.getSnapshot()).toMatchObject({
        indexReady: false,
        persistenceConnected: true,
      })
      await forkP11Fail.dispose()
      await forkLiveQuery.dispose()
      await sleep(15)

      // 5) R3-P1-02: Query swap wakes scan waiting on stalled Q1 fallback!
      const p12Sid = 'r3-p12-qswap-sid'
      const p12Events = makeEvents(p12Sid, { isGroup: true, groupId: 'grp_p12', userText: 'qswap' })
      let failP12Primary = true
      let q1Entered!: () => void
      const q1Hit = new Promise<void>(r => {
        q1Entered = r
      })
      let releaseQ1!: () => void
      const q1Gate = new Promise<void>(r => {
        releaseQ1 = r
      })
      const forkQ1 = ctx.plugin(
        class Q1Stalled extends MockSessionQueryService {
          constructor(owner: Context) {
            super(owner, {
              observeSession: async id => {
                q1Entered()
                await q1Gate
                return { header: { id, createdAt: now }, events: p12Events }
              },
            })
          }
        },
      )
      await forkQ1
      const forkP12 = ctx.plugin(
        class P12Primary extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: p12Sid as SessionId, createdAt: now }, revision: 'q1' }],
              open: async id => {
                if (failP12Primary) throw new Error('primary transient EIO')
                return {
                  id,
                  header: { id, createdAt: now },
                  read: async () => ({ events: p12Events }),
                  append: async () => {},
                  flush: async () => {},
                  close: async () => {},
                }
              },
            })
          }
        },
      )
      await q1Hit
      // Swap Q1 -> Q2 and recover primary persistence WITHOUT ever releasing Q1!
      failP12Primary = false
      await forkQ1.dispose()
      const forkQ2 = ctx.plugin(
        class Q2Fresh extends MockSessionQueryService {
          constructor(owner: Context) {
            super(owner, {
              observeSession: async id => ({ header: { id, createdAt: now }, events: p12Events }),
            })
          }
        },
      )
      await forkQ2
      // Must resolve promptly without waiting for Q1!
      await Promise.race([
        ctx.apsisGroupChat.refreshPersistedGroups(),
        sleep(500).then(() => {
          throw new Error('refreshPersistedGroups hung waiting on superseded Q1 fallback')
        }),
      ])
      expect(ctx.apsisGroupChat.getSnapshot().groups.some(g => g.sessionId === p12Sid)).toBe(true)
      releaseQ1()
      await forkQ2.dispose()
      await forkP12.dispose()
      await sleep(15)

      // 6) R3-P1-04: Concurrent deleteGroupSession coalesces cleanly (1 cascade, 1 persistence delete, no ghost resurrection)
      const p14Sid = 'r3-p14-concurrent-del'
      const p14Events = makeEvents(p14Sid, { isGroup: true, groupId: 'grp_p14', userText: 'del me' })
      let p14Deletes = 0
      let p14Deleted = false
      const forkP14 = ctx.plugin(
        class P14Delete extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () =>
                p14Deleted ? [] : [{ header: { id: p14Sid as SessionId, createdAt: now }, revision: 'd1' }],
              open: async id => {
                if (p14Deleted) {
                  throw Object.assign(new Error('not found'), { name: 'SessionPersistenceNotFoundError' })
                }
                return {
                  id,
                  header: { id, createdAt: now },
                  read: async () => ({ events: p14Events }),
                  append: async () => {},
                  flush: async () => {},
                  close: async () => {},
                }
              },
              delete: async () => {
                p14Deletes += 1
                p14Deleted = true
              },
            })
          }
        },
      )
      await forkP14
      await ctx.apsisGroupChat.refreshPersistedGroups()
      const cascadeBeforeP14 = cascadeDeleteCalls
      cascadeHook = () => sleep(25)
      const [delA, delB] = await Promise.all([
        ctx.apsisGroupChat.deleteGroupSession(p14Sid),
        ctx.apsisGroupChat.deleteGroupSession(p14Sid),
      ])
      cascadeHook = null
      expect(delA).toEqual({ deleted: true, sessionId: p14Sid })
      expect(delB).toEqual({ deleted: true, sessionId: p14Sid })
      expect(cascadeDeleteCalls - cascadeBeforeP14).toBe(1)
      expect(p14Deletes).toBe(1)
      expect(ctx.apsisGroupChat.getSnapshot().groups.some(g => g.sessionId === p14Sid)).toBe(false)
      await forkP14.dispose()
      await sleep(15)

      // 7) R3-P0-03 Path A: Delete entering while Source A scan is paused rejects 503 if Source A swaps to Source B
      const p03aSid = 'r3-p03-patha-sid'
      const p03aEventsA = makeEvents(p03aSid, { isGroup: true, groupId: 'grp_p03a', userText: 'from A' })
      const p03aEventsB = makeEvents(p03aSid, { isGroup: true, groupId: 'grp_p03a', userText: 'from B' })
      let p03aListHit!: () => void
      const p03aListStarted = new Promise<void>(r => {
        p03aListHit = r
      })
      let releaseP03aList!: () => void
      const p03aListGate = new Promise<void>(r => {
        releaseP03aList = r
      })
      const forkP03aA = ctx.plugin(
        class SourceP03aA extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => {
                p03aListHit()
                await p03aListGate
                return [{ header: { id: p03aSid as SessionId, createdAt: now }, revision: 'a1' }]
              },
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: p03aEventsA }),
                append: async () => {},
                flush: async () => {},
                close: async () => {},
              }),
            })
          }
        },
      )
      await p03aListStarted
      const delPathAPromise = ctx.apsisGroupChat.deleteGroupSession(p03aSid)
      delPathAPromise.catch(() => {})
      await sleep(10)
      let p03aBDeletes = 0
      const cascadeBeforeP03a = cascadeDeleteCalls
      await forkP03aA.dispose()
      const forkP03aB = ctx.plugin(
        class SourceP03aB extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: p03aSid as SessionId, createdAt: now }, revision: 'b1' }],
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: p03aEventsB }),
                append: async () => {},
                flush: async () => {},
                close: async () => {},
              }),
              delete: async () => {
                p03aBDeletes += 1
              },
            })
          }
        },
      )
      await forkP03aB
      releaseP03aList()
      await expect(delPathAPromise).rejects.toMatchObject({
        code: 'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
        statusCode: 503,
      })
      expect(p03aBDeletes).toBe(0)
      expect(cascadeDeleteCalls).toBe(cascadeBeforeP03a)
      await forkP03aB.dispose()
      await sleep(15)

      // 8) R3-P2-03: Aborted openGroupSession auto-closes late-resolving persistence.open handle (0 handle leaks)
      const p23Sid = 'r3-p23-open-leak-sid'
      const p23Events = makeEvents(p23Sid, { isGroup: true, groupId: 'grp_p23', userText: 'hi p23' })
      let p23OpenWriteHit!: () => void
      const p23OpenWriteStarted = new Promise<void>(r => {
        p23OpenWriteHit = r
      })
      let releaseP23OpenWrite!: () => void
      const p23OpenWriteGate = new Promise<void>(r => {
        releaseP23OpenWrite = r
      })
      let p23LateHandleClosed = 0
      const forkP23 = ctx.plugin(
        class PersistP23 extends MockPersistenceService {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: p23Sid as SessionId, createdAt: now }, revision: 'p23' }],
              open: async (id, mode) => {
                if (mode === 'write') {
                  p23OpenWriteHit()
                  await p23OpenWriteGate
                  return {
                    id,
                    header: { id, createdAt: now },
                    read: async () => ({ events: p23Events }),
                    append: async () => {},
                    flush: async () => {},
                    close: async () => {
                      p23LateHandleClosed += 1
                    },
                  }
                }
                return {
                  id,
                  header: { id, createdAt: now },
                  read: async () => ({ events: p23Events }),
                  append: async () => {},
                  flush: async () => {},
                  close: async () => {},
                }
              },
            })
          }
        },
      )
      await forkP23
      await ctx.apsisGroupChat.refreshPersistedGroups()
      const p23OpenPromise = ctx.apsisGroupChat.openGroupSession(p23Sid)
      p23OpenPromise.catch(() => {})
      await p23OpenWriteStarted
      await forkP23.dispose()
      await expect(p23OpenPromise).rejects.toMatchObject({
        code: 'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
        statusCode: 503,
      })
      releaseP23OpenWrite()
      await sleep(25)
      expect(p23LateHandleClosed).toBe(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('R3-P1-03 & R3-P2-01: sanitizes legacy human user (User) & [You] checkpoints uniformly across Judge, Speaker, and Re-compaction, and generates collision-free neutral aliases beyond 6 names', () => {
    const checkpointMsg = createUserMessage({
      content: [
        {
          type: 'text',
          text: [
            'The human user (User) recorded a note.',
            '[User]: Initial clue.',
            '[You]: Follow-up note.',
            '[你]: 中文补充。',
          ].join('\n'),
        },
      ],
      source: { kind: 'compact-checkpoint', compactionId: 'cmp_r3_p103' } as never,
    })
    const roster = [
      { agentId: 'a', displayName: 'Alpha', bio: '', accentColor: '#111' },
      { agentId: 'b', displayName: 'Beta', bio: '', accentColor: '#222' },
    ]
    const speakerProjected = projectMessagesForSpeaker({
      speaker: { agentId: 'a', displayName: 'Alpha', provider: 'mock', model: 'm1' },
      roster,
      speakerPersonaPrompt: 'You are Alpha.',
      historyMessages: [checkpointMsg],
      speakerByMessageId: new Map(),
      humanDisplayName: 'User',
      hideHumanIdentity: true,
      groupId: 'grp_r3_p103',
    })
    const speakerText = speakerProjected.messages
      .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
      .join('\n')
    expect(speakerText).toContain('Alex recorded a note.')
    expect(speakerText).toContain('[Alex]: Initial clue.')
    expect(speakerText).toContain('[Alex]: Follow-up note.')
    expect(speakerText).toContain('[Alex]: 中文补充。')
    expect(speakerText).not.toMatch(/human user|\(User\)|\[User\]|\[You\]|\[你\]/i)

    const recompacted = buildNeutralGroupTranscript([checkpointMsg], new Map(), 'User', {
      hideHumanIdentity: true,
      roster,
    })
    expect(recompacted.text).toContain('Alex recorded a note.')
    expect(recompacted.text).toContain('[Alex]: Initial clue.')
    expect(recompacted.text).toContain('[Alex]: Follow-up note.')
    expect(recompacted.text).not.toMatch(/human user|\(User\)|\[User\]|\[You\]|\[你\]/i)

    // R3-P2-01: When Alex, Quinn, River, Morgan, Taylor, Member are ALL occupied by roster members,
    // neutral alias shifts cleanly to `Member 1` with zero duplicate names!
    const crowdedRoster = ['Alex', 'Quinn', 'River', 'Morgan', 'Taylor', 'Member'].map((name, i) => ({
      agentId: `m${String(i)}`,
      displayName: name,
      bio: '',
      accentColor: '#111',
    }))
    const crowdedProjected = projectMessagesForSpeaker({
      speaker: { agentId: 'm0', displayName: 'Alex', provider: 'mock', model: 'm1' },
      roster: crowdedRoster,
      speakerPersonaPrompt: 'You are Alex.',
      historyMessages: [
        createUserMessage({ content: [{ type: 'text', text: 'ping' }], source: { kind: 'user' } }),
      ],
      speakerByMessageId: new Map(),
      humanDisplayName: 'User',
      hideHumanIdentity: true,
      groupId: 'grp_crowded',
    })
    expect(crowdedProjected.system).toContain('- Member 1')
    const memberLineMatches = crowdedProjected.system.match(/^- Member$/gm) ?? []
    expect(memberLineMatches).toHaveLength(1)

    // R4-P1-07: Full identity phrases with `Human` / `人类` placeholders MUST be replaced BEFORE
    // stripping standalone `(human)` / `(人类)` annotations across Speaker, Judge sanitizer, and Re-compaction!
    const humanPlaceholderCheckpoint = createUserMessage({
      content: [
        {
          type: 'text',
          text: [
            'The human user (Human) recorded a note.',
            'The human (人类) voted.',
            'Alpha (AI) agreed with Bob (human).',
          ].join('\n'),
        },
      ],
      source: { kind: 'compact-checkpoint', compactionId: 'cmp_r4_p107' } as never,
    })
    const speakerHumanProjected = projectMessagesForSpeaker({
      speaker: { agentId: 'a', displayName: 'Alpha', provider: 'mock', model: 'm1' },
      roster,
      speakerPersonaPrompt: 'You are Alpha.',
      historyMessages: [humanPlaceholderCheckpoint],
      speakerByMessageId: new Map(),
      humanDisplayName: 'Human',
      hideHumanIdentity: true,
      groupId: 'grp_r4_p107',
    })
    const speakerHumanText = speakerHumanProjected.messages
      .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
      .join('\n')
    expect(speakerHumanText).toContain('Alex recorded a note.')
    expect(speakerHumanText).toContain('Alex voted.')
    expect(speakerHumanText).toContain('Alpha agreed with Bob.')
    expect(speakerHumanText).not.toMatch(/The human/i)

    const recompactHuman = buildNeutralGroupTranscript([humanPlaceholderCheckpoint], new Map(), 'Human', {
      hideHumanIdentity: true,
      roster,
    })
    expect(recompactHuman.text).toContain('Alex recorded a note.')
    expect(recompactHuman.text).toContain('Alex voted.')
    expect(recompactHuman.text).not.toMatch(/The human/i)

    const directSanitized = sanitizeCheckpointTextForHiddenIdentity(
      'The human user (Human) recorded a note.\nThe human (人类) voted.',
      { humanDisplayName: 'Human', roster },
    )
    expect(directSanitized).toBe('Alex recorded a note.\nAlex voted.')
  })

  it('R4-P0-01/P0-02/P0-03, R4-P1-01..P1-06 & R4-P2-01/P2-02: seals stale Session handles, mid-delete ordinary takeover, cross-groupId fallback, post-delete swap, waiter wakeup, revision invalidation, fast-open re-verify, atomic rescan, and microtask handle close', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apsis-group-r4-'))
    tempDirs.push(root)

    let modelInfoHook: (() => Promise<void>) | null = null
    class R4MockLlmAdapter extends LlmAdapter {
      readonly provider = 'mock'
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
      override async resolveModel(provider: string, modelId: string): Promise<LlmResolvedModelInfo> {
        if (modelInfoHook) await modelInfoHook()
        return {
          id: modelId,
          provider,
          name: modelId,
          contextWindow: 64_000,
          inputModalities: ['text'],
        } as LlmResolvedModelInfo
      }
    }

    interface MockPersistImpl {
      list: () => Promise<readonly { header: { id: SessionId; createdAt: number; origin?: string }; revision?: string }[]>
      open: (
        id: SessionId,
        mode?: 'read' | 'write',
      ) => Promise<{
        id: SessionId
        header: { id: SessionId; createdAt: number; origin?: string }
        read: (offset?: number) => Promise<{ events: readonly unknown[] }>
        append: (event: unknown) => Promise<void>
        flush: () => Promise<void>
        close: () => Promise<void>
      }>
      delete?: (id: SessionId) => Promise<void>
    }
    class MockPersistSvc extends Service {
      private readonly impl: MockPersistImpl
      constructor(owner: Context, impl: MockPersistImpl) {
        super(owner, 'sessionPersistence', true)
        this.impl = impl
      }
      list() {
        return this.impl.list()
      }
      async create(header: Session['header']) {
        return {
          id: header.id,
          header,
          inheritedEventCount: ZERO_OFFSET,
          read: async () => ({ events: [] }),
          append: async () => {},
          flush: async () => {},
          close: async () => {},
        }
      }
      async open(id: SessionId, mode?: 'read' | 'write') {
        const h = await this.impl.open(id, mode)
        return {
          ...h,
          header: makeMockSessionHeader(h.header.id, h.header as Partial<Session['header']>),
          inheritedEventCount: ZERO_OFFSET,
        }
      }
      delete(id: SessionId) {
        return this.impl.delete ? this.impl.delete(id) : Promise.resolve()
      }
    }
    class MockQuerySvc extends Service {
      private readonly impl: {
        listSessions?: () => Promise<readonly { header: { id: SessionId; createdAt: number; origin?: string } }[]>
        observeSession?: (
          id: SessionId,
        ) => Promise<{
          header: { id: SessionId; createdAt: number; origin?: string }
          events: readonly unknown[]
          [Symbol.dispose]?: () => void
        }>
        searchSessions?: () => Promise<unknown>
      }
      constructor(
        owner: Context,
        impl: {
          listSessions?: () => Promise<readonly { header: { id: SessionId; createdAt: number; origin?: string } }[]>
          observeSession?: (
            id: SessionId,
          ) => Promise<{
            header: { id: SessionId; createdAt: number; origin?: string }
            events: readonly unknown[]
            [Symbol.dispose]?: () => void
          }>
          searchSessions?: () => Promise<unknown>
        },
      ) {
        super(owner, 'sessionQuery', true)
        this.impl = impl
      }
      listSessions() {
        return this.impl.listSessions ? this.impl.listSessions() : Promise.resolve([])
      }
      observeSession(id: SessionId) {
        if (!this.impl.observeSession) return Promise.reject(new Error('not supported'))
        return this.impl.observeSession(id)
      }
      searchSessions() {
        return this.impl.searchSessions ? this.impl.searchSessions() : Promise.resolve([])
      }
    }

    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(Projections)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(LlmRuntime)
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new R4MockLlmAdapter()))
    await ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    await ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })

    let cascadeCalls = 0
    let lastCascadeForbidLive: boolean | undefined
    ctx.provide('apsisMemory' as never, {
      isDisposed: false,
      deleteSessionCascade: async (_sid: string, opts?: { readonly forbidLive?: boolean }) => {
        cascadeCalls += 1
        lastCascadeForbidLive = opts?.forbidLive
        if (opts?.forbidLive === true && ctx.sessions.get(_sid as SessionId)) {
          throw new Error('live session cannot be cascade-deleted')
        }
        return { deleted: true }
      },
    } as never)

    const attBytes = Buffer.from(VALID_1X1_PNG_BASE64, 'base64')
    ctx.provide('attachments' as never, {
      readImage: async () => ({ data: new Uint8Array(attBytes), mediaType: 'image/png' }),
    } as never)

    const http = createMockWebServer()
    ctx.provide('webServer' as never, http.webServer)
    ctx.provide('connection' as never, { requestRejection: () => undefined })

    await ctx.plugin(GroupChatPlugin, {
      enableWebRoutes: true,
      enableRealtimeStream: true,
      autoStartPersistedScan: false,
    })

    const invokeAttachmentHttp = async (sessionId: string, attachmentId: string): Promise<number> => {
      const res = await http.invoke({
        method: 'GET',
        url: `${GROUP_CHAT_ATTACHMENTS_PATH}/${encodeURIComponent(sessionId)}/${encodeURIComponent(attachmentId)}`,
      })
      return res.status
    }

    const now = Date.now()
    const makeGroupEvents = (
      sid: string,
      groupId: string,
      userText: string,
      attachmentId?: string,
    ): readonly unknown[] => {
      const store = createTestSession(sid as SessionId, undefined, { agentPreset: 'apsis-chat' })
      appendPluginRecord(store, 'plugin:apsis-group-chat/session', {
        groupId,
        title: `Group ${groupId}`,
        topic: '',
        memberAgentIds: ['alpha', 'beta'],
        routingMode: 'mention_only',
        maxRelayHops: 3,
        memoryMode: 'readonly',
        hideHumanIdentity: false,
      })
      const content: unknown[] = [{ type: 'text', text: userText }]
      if (attachmentId) {
        content.push({
          type: 'image',
          attachment: {
            attachmentId,
            mediaType: 'image/png',
            bytes: attBytes.byteLength,
            name: 'secret.png',
          },
        })
      }
      store.append(
        'user/message',
        createUserMessage({ content: content as never, source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      return store.snapshotEvents()
    }
    const makeOrdinaryEvents = (text: string, sid = 'ordinary-tmp'): readonly unknown[] => {
      const store = createTestSession(sid as SessionId, undefined, { agentPreset: 'apsis-chat' })
      store.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      return store.snapshotEvents()
    }

    const removeLiveSession = (id: string): void => {
      const s = ctx.sessions.get(id as SessionId)
      if (!s) return
      const storeAny = ctx.sessions as unknown as {
        liveEntryFor?: (session: unknown) => unknown
        detachEntered?: (entry: unknown) => void
      }
      if (storeAny.liveEntryFor && storeAny.detachEntered) {
        storeAny.detachEntered(storeAny.liveEntryFor(s))
      }
    }

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'alpha',
        displayName: 'Alpha',
        primaryModel: { provider: 'mock', model: 'm1' },
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'beta',
        displayName: 'Beta',
        primaryModel: { provider: 'mock', model: 'm1' },
      })

      // 1) R4-P0-01: Stale `Session` object `old` from Source A CANNOT read, open, retry, stop, or delete C!
      const p01Sid = 'r4-p01-shared-sid'
      const eventsA = makeGroupEvents(p01Sid, 'grp_A', 'secret from A')
      const eventsC = makeGroupEvents(p01Sid, 'grp_C', 'secret from C')
      const forkP01A = ctx.plugin(
        class P01A extends MockPersistSvc {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: p01Sid as SessionId, createdAt: now }, revision: 'a1' }],
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: eventsA }),
                append: async () => {},
                flush: async () => {},
                close: async () => {},
              }),
            })
          }
        },
      )
      await forkP01A
      await ctx.apsisGroupChat.refreshPersistedGroups()
      await ctx.apsisGroupChat.openGroupSession(p01Sid)
      const oldSessionHandle = ctx.sessions.get(p01Sid as SessionId)!
      expect(oldSessionHandle).toBeDefined()
      // Detach A & unmount Source A, then mount Source C with the same SID
      removeLiveSession(p01Sid)
      await forkP01A.dispose()
      let p01CDeletes = 0
      const forkP01C = ctx.plugin(
        class P01C extends MockPersistSvc {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: p01Sid as SessionId, createdAt: now }, revision: 'c1' }],
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: eventsC }),
                append: async () => {},
                flush: async () => {},
                close: async () => {},
              }),
              delete: async () => {
                p01CDeletes += 1
              },
            })
          }
        },
      )
      await forkP01C
      await ctx.apsisGroupChat.refreshPersistedGroups()
      const cascadeBeforeP01 = cascadeCalls
      expect(ctx.apsisGroupChat.getGroup(oldSessionHandle)).toBeUndefined()
      await expect(ctx.apsisGroupChat.getGroupMessages(oldSessionHandle)).rejects.toMatchObject({ statusCode: 404 })
      await expect(ctx.apsisGroupChat.openGroupSession(oldSessionHandle)).rejects.toMatchObject({ statusCode: 404 })
      await expect(ctx.apsisGroupChat.deleteGroupSession(oldSessionHandle)).rejects.toMatchObject({ statusCode: 404 })
      await expect(ctx.apsisGroupChat.retryGroupSpeaker(oldSessionHandle)).rejects.toMatchObject({ statusCode: 404 })
      expect(ctx.apsisGroupChat.stopGroupRelay(oldSessionHandle)).toBe(false)
      expect(ctx.apsisGroupChat.getRelayState(oldSessionHandle).phase).toBe('idle')
      expect(p01CDeletes).toBe(0)
      expect(cascadeCalls).toBe(cascadeBeforeP01)
      await forkP01C.dispose()
      await sleep(10)

      // 2) R4-P0-02: Ordinary single chat restored during `preVerify` OR `postVerify` `handle.close()` is NEVER torn down or deleted!
      for (const phase of ['pre', 'post'] as const) {
        const p02Sid = `r4-p02-${phase}-sid`
        let diskEvents: readonly unknown[] = makeGroupEvents(p02Sid, `grp_${phase}`, 'group msg')
        let openReadCount = 0
        let closeHit!: () => void
        const closeStarted = new Promise<void>(r => {
          closeHit = r
        })
        let releaseClose!: () => void
        const closeGate = new Promise<void>(r => {
          releaseClose = r
        })
        let p02Deletes = 0
        const forkP02 = ctx.plugin(
          class P02Src extends MockPersistSvc {
            constructor(owner: Context) {
              super(owner, {
                list: async () => [{ header: { id: p02Sid as SessionId, createdAt: now }, revision: 'v1' }],
                open: async (id, mode) => {
                  const snapshotEvents = diskEvents
                  const isTargetVerify =
                    mode === 'read' &&
                    ((phase === 'pre' && openReadCount === 1) || (phase === 'post' && openReadCount === 2))
                  if (mode === 'read') openReadCount += 1
                  return {
                    id,
                    header: { id, createdAt: now },
                    read: async () => ({ events: snapshotEvents }),
                    append: async () => {},
                    flush: async () => {},
                    close: async () => {
                      if (isTargetVerify) {
                        closeHit()
                        await closeGate
                      }
                    },
                  }
                },
                delete: async () => {
                  p02Deletes += 1
                },
              })
            }
          },
        )
        await forkP02
        await ctx.apsisGroupChat.refreshPersistedGroups() // openReadCount becomes 1
        const cascadeBefore = cascadeCalls
        const delPromise = ctx.apsisGroupChat.deleteGroupSession(p02Sid)
        delPromise.catch(() => {})
        await closeStarted
        // Swap disk to ordinary single chat AND enter live ordinary Session + mock Agent while `handle.close()` is paused!
        diskEvents = makeOrdinaryEvents('PRIVATE_ORDINARY_CHAT')
        const ordinarySession = await createStoreSession(ctx, p02Sid as SessionId, {
          seed: diskEvents as never,
          meta: { agentPreset: 'apsis-chat' },
        })
        let ordinaryAgentCancelled = 0
        let ordinaryAgentDisposed = 0
        const ordinaryAgent = {
          id: p02Sid as SessionId,
          session: ordinarySession,
          status: 'idle',
          inbox: { nextTurn: [], nextStep: [], clear: () => {} },
          cancel: () => {
            ordinaryAgentCancelled += 1
          },
          whenIdle: async () => {},
          dispose: async () => {
            ordinaryAgentDisposed += 1
          },
        }
        const detachAgent = (
          ctx.agents as unknown as { enter: (a: unknown) => () => void }
        ).enter(ordinaryAgent)
        releaseClose()
        await expect(delPromise).rejects.toMatchObject({ statusCode: 404 })
        expect(ordinaryAgentCancelled).toBe(0)
        expect(ordinaryAgentDisposed).toBe(0)
        expect(ctx.sessions.get(p02Sid as SessionId)).toBe(ordinarySession)
        expect(ctx.agents.get(p02Sid as SessionId)).toBe(ordinaryAgent as never)
        expect(p02Deletes).toBe(0)
        expect(cascadeCalls).toBe(cascadeBefore)
        detachAgent()
        removeLiveSession(p02Sid)
        await forkP02.dispose()
        await sleep(10)
      }

      // 3) R4-P0-03: Cross-groupId query fallback MUST reject messages AND fail-closed HTTP 404 attachments!
      const p03Sid = 'r4-p03-cross-gid'
      const p03PrimaryC = makeGroupEvents(p03Sid, 'grp_C', 'primary C text')
      const p03QueryA = makeGroupEvents(p03Sid, 'grp_A', 'query A text', 'att_only_in_A')
      let failP03Primary = false
      const forkP03Query = ctx.plugin(
        class P03Query extends MockQuerySvc {
          constructor(owner: Context) {
            super(owner, {
              observeSession: async id => ({
                header: { id, createdAt: now },
                events: p03QueryA,
              }),
            })
          }
        },
      )
      await forkP03Query
      const forkP03Primary = ctx.plugin(
        class P03Primary extends MockPersistSvc {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: p03Sid as SessionId, createdAt: now }, revision: 'c1' }],
              open: async id => {
                if (failP03Primary) throw new Error('EIO primary down')
                return {
                  id,
                  header: { id, createdAt: now },
                  read: async () => ({ events: p03PrimaryC }),
                  append: async () => {},
                  flush: async () => {},
                  close: async () => {},
                }
              },
            })
          }
        },
      )
      await forkP03Primary
      await ctx.apsisGroupChat.refreshPersistedGroups()
      expect(ctx.apsisGroupChat.getGroup(p03Sid)?.groupId).toBe('grp_C')
      expect(await invokeAttachmentHttp(p03Sid, 'att_only_in_A')).toBe(404)
      failP03Primary = true
      await expect(ctx.apsisGroupChat.getGroupMessages(p03Sid)).rejects.toMatchObject({ statusCode: 404 })
      expect(await invokeAttachmentHttp(p03Sid, 'att_only_in_A')).toBe(404)
      expect(ctx.apsisGroupChat.getGroup(p03Sid)?.groupId).toBe('grp_C')
      await forkP03Primary.dispose()
      await forkP03Query.dispose()
      await sleep(10)

      // 4) R4-P1-01: Old source delete finishing AFTER swap to Source C MUST NOT clobber C's live write handle!
      const p11Sid = 'r4-p11-post-delete-swap'
      const p11EventsA = makeGroupEvents(p11Sid, 'grp_A', 'A')
      const p11EventsC = makeGroupEvents(p11Sid, 'grp_C', 'C')
      let delAHit!: () => void
      const delAStarted = new Promise<void>(r => {
        delAHit = r
      })
      let releaseDelA!: () => void
      const delAGate = new Promise<void>(r => {
        releaseDelA = r
      })
      const forkP11A = ctx.plugin(
        class P11A extends MockPersistSvc {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: p11Sid as SessionId, createdAt: now }, revision: 'a1' }],
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: p11EventsA }),
                append: async () => {},
                flush: async () => {},
                close: async () => {},
              }),
              delete: async () => {
                delAHit()
                await delAGate
              },
            })
          }
        },
      )
      await forkP11A
      await ctx.apsisGroupChat.refreshPersistedGroups()
      const delP11APromise = ctx.apsisGroupChat.deleteGroupSession(p11Sid)
      await delAStarted
      expect(lastCascadeForbidLive).toBe(true)
      await forkP11A.dispose()
      let cWriteHandleClosed = 0
      const forkP11C = ctx.plugin(
        class P11C extends MockPersistSvc {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: p11Sid as SessionId, createdAt: now }, revision: 'c1' }],
              open: async (id, mode) => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: p11EventsC }),
                append: async () => {},
                flush: async () => {},
                close: async () => {
                  if (mode === 'write') cWriteHandleClosed += 1
                },
              }),
            })
          }
        },
      )
      await forkP11C
      await ctx.apsisGroupChat.refreshPersistedGroups()
      await ctx.apsisGroupChat.openGroupSession(p11Sid)
      releaseDelA()
      await expect(delP11APromise).resolves.toEqual({ deleted: true, sessionId: p11Sid })
      // C MUST still be loaded and its write handle MUST still be tracked and closed on delete!
      expect(ctx.apsisGroupChat.getGroup(p11Sid)?.groupId).toBe('grp_C')
      await ctx.apsisGroupChat.deleteGroupSession(p11Sid)
      expect(cWriteHandleClosed).toBe(1)
      await forkP11C.dispose()
      await sleep(10)

      // 5) R4-P1-02: Mounting an independent query while A's `list()` is hung MUST NOT drop A's scan waiter on A -> C swap!
      const p12Sid = 'r4-p12-waiter-wakeup'
      const p12EventsC = makeGroupEvents(p12Sid, 'grp_C', 'C')
      let p12ListHit!: () => void
      const p12ListStarted = new Promise<void>(r => {
        p12ListHit = r
      })
      let releaseP12List!: () => void
      const p12ListGate = new Promise<void>(r => {
        releaseP12List = r
      })
      const forkP12A = ctx.plugin(
        class P12A extends MockPersistSvc {
          constructor(owner: Context) {
            super(owner, {
              list: async () => {
                p12ListHit()
                await p12ListGate
                return []
              },
              open: async () => {
                throw new Error('unused')
              },
            })
          }
        },
      )
      await forkP12A
      const delP12A = ctx.apsisGroupChat.deleteGroupSession(p12Sid)
      delP12A.catch(() => {})
      await p12ListStarted
      // Mount independent query BEFORE swapping A -> C (previously cleared `sourceChangedWaiters`!)
      const forkP12Q = ctx.plugin(
        class P12Q extends MockQuerySvc {
          constructor(owner: Context) {
            super(owner, {})
          }
        },
      )
      await forkP12Q
      await forkP12A.dispose()
      const forkP12C = ctx.plugin(
        class P12C extends MockPersistSvc {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: p12Sid as SessionId, createdAt: now }, revision: 'c1' }],
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: p12EventsC }),
                append: async () => {},
                flush: async () => {},
                close: async () => {},
              }),
            })
          }
        },
      )
      await forkP12C
      // Old delete MUST reject promptly with 503 WITHOUT releasing `p12ListGate`!
      await Promise.race([
        expect(delP12A).rejects.toMatchObject({ statusCode: 503 }),
        sleep(400).then(() => {
          throw new Error('R4-P1-02: old delete hung after independent query mount!')
        }),
      ])
      await ctx.apsisGroupChat.refreshPersistedGroups()
      await expect(ctx.apsisGroupChat.deleteGroupSession(p12Sid)).resolves.toEqual({
        deleted: true,
        sessionId: p12Sid,
      })
      releaseP12List()
      await forkP12C.dispose()
      await forkP12Q.dispose()
      await sleep(10)

      // 6) R4-P1-03: Same-source revision change invalidates live room verification & never resurrects `A:indexed` on `not_group`!
      const p13Sid = 'r4-p13-rev-swap'
      let p13Rev = 'rev-1'
      let p13DiskEvents: readonly unknown[] = makeGroupEvents(p13Sid, 'grp_A', 'A')
      const forkP13 = ctx.plugin(
        class P13Src extends MockPersistSvc {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: p13Sid as SessionId, createdAt: now }, revision: p13Rev }],
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: p13DiskEvents }),
                append: async () => {},
                flush: async () => {},
                close: async () => {},
              }),
            })
          }
        },
      )
      await forkP13
      await ctx.apsisGroupChat.refreshPersistedGroups()
      await ctx.apsisGroupChat.openGroupSession(p13Sid)
      // Replace disk with C and bump revision while A is live
      p13Rev = 'rev-2'
      p13DiskEvents = makeGroupEvents(p13Sid, 'grp_C', 'C')
      await ctx.apsisGroupChat.refreshPersistedGroups()
      await expect(ctx.apsisGroupChat.deleteGroupSession(p13Sid)).rejects.toMatchObject({ statusCode: 404 })
      // Live A was NOT closed before preVerify rejected it!
      expect(ctx.sessions.get(p13Sid as SessionId)).toBeDefined()
      removeLiveSession(p13Sid)
      await forkP13.dispose()
      await sleep(10)

      // 7) R4-P1-04: Live fast-path `openGroupSession` re-verifies identity after async `modelInfo` probe!
      ctx.apsisAgentProfile.createProfile({
        agentId: 'gamma',
        displayName: 'Gamma',
        primaryModel: { provider: 'mock', model: 'm-fast-open-uncached' },
      })
      let probeHit!: () => void
      const probeStarted = new Promise<void>(r => {
        probeHit = r
      })
      let releaseProbe!: () => void
      const probeGate = new Promise<void>(r => {
        releaseProbe = r
      })
      const p14Room = await ctx.apsisGroupChat.createGroupSession({
        title: 'Fast Open Room',
        memberAgentIds: ['alpha', 'beta'],
        routingMode: 'mention_only',
      })
      const p14Sid = p14Room.sessionId
      modelInfoHook = async () => {
        probeHit()
        await probeGate
      }
      ctx.apsisGroupChat.updateGroupRoster(p14Sid, { memberAgentIds: ['alpha', 'gamma'] })
      const fastOpenPromise = ctx.apsisGroupChat.openGroupSession(p14Sid)
      fastOpenPromise.catch(() => {})
      await probeStarted
      // Replace live group session with an ordinary 4200-char single chat during probe!
      removeLiveSession(p14Sid)
      const longOrdinary = await createStoreSession(ctx, p14Sid as SessionId, {
        seed: makeOrdinaryEvents('X'.repeat(4200)) as never,
      })
      modelInfoHook = null
      releaseProbe()
      await expect(fastOpenPromise).rejects.toMatchObject({ statusCode: 404 })
      expect(ctx.sessions.get(p14Sid as SessionId)).toBe(longOrdinary)
      removeLiveSession(p14Sid)

      // 8) R4-P1-05 + R4-P1-06 + R4-P2-01:
      // 8a) Primary EIO + query fallback claiming `subagent` MUST keep `indexReady: false`!
      const p15Sid = 'r4-p15-subagent-fallback'
      const forkP15Q = ctx.plugin(
        class P15SubQ extends MockQuerySvc {
          constructor(owner: Context) {
            super(owner, {
              observeSession: async id => ({
                header: { id, createdAt: now, origin: 'subagent' },
                events: [],
              }),
            })
          }
        },
      )
      await forkP15Q
      const forkP15P = ctx.plugin(
        class P15FailP extends MockPersistSvc {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: p15Sid as SessionId, createdAt: now }, revision: 'r1' }],
              open: async () => {
                throw new Error('EIO primary')
              },
            })
          }
        },
      )
      await forkP15P
      await ctx.apsisGroupChat.refreshPersistedGroups()
      expect(ctx.apsisGroupChat.getSnapshot()).toMatchObject({
        indexReady: false,
        persistenceConnected: true,
      })
      await forkP15P.dispose()
      await forkP15Q.dispose()
      await sleep(10)

      // 8a-2) R4-P1-05 Path 1: Same-source rescan where A hits primary EIO while D hangs MUST NOT
      // emit `{ indexReady: true, persistenceConnected: true }` missing A while D is pending!
      const p15aSid = 'r4-p15a-room'
      const p15dSid = 'r4-p15d-hang'
      const p15aEvents = makeGroupEvents(p15aSid, 'grp_p15a', 'room A')
      const p15dEvents = makeGroupEvents(p15dSid, 'grp_p15d', 'room D')
      let failP15a = false
      let hangP15d = false
      let p15dHit!: () => void
      const p15dStarted = new Promise<void>(r => {
        p15dHit = r
      })
      let releaseP15d!: () => void
      const p15dGate = new Promise<void>(r => {
        releaseP15d = r
      })
      let p15aRev = 'v1'
      let p15dRev = 'v1'
      const forkP15Rescan = ctx.plugin(
        class P15Rescan extends MockPersistSvc {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [
                { header: { id: p15aSid as SessionId, createdAt: now }, revision: p15aRev },
                { header: { id: p15dSid as SessionId, createdAt: now }, revision: p15dRev },
              ],
              open: async id => {
                const norm = String(id).replace(/^s_/, '')
                if (norm === p15aSid) {
                  if (failP15a) throw new Error('EIO on rescan A')
                  return {
                    id,
                    header: { id, createdAt: now },
                    read: async () => ({ events: p15aEvents }),
                    append: async () => {},
                    flush: async () => {},
                    close: async () => {},
                  }
                }
                if (hangP15d) {
                  p15dHit()
                  await p15dGate
                }
                return {
                  id,
                  header: { id, createdAt: now },
                  read: async () => ({ events: p15dEvents }),
                  append: async () => {},
                  flush: async () => {},
                  close: async () => {},
                }
              },
            })
          }
        },
      )
      await forkP15Rescan
      await ctx.apsisGroupChat.refreshPersistedGroups()
      expect(ctx.apsisGroupChat.getSnapshot()).toMatchObject({
        indexReady: true,
        persistenceConnected: true,
      })
      // Rescan: A fails primary read (rev bumped) and D hangs -> snapshot MUST immediately flip `indexReady: false`!
      p15aRev = 'v2'
      p15dRev = 'v2'
      failP15a = true
      hangP15d = true
      const rescanPromise = ctx.apsisGroupChat.refreshPersistedGroups()
      await p15dStarted
      expect(ctx.apsisGroupChat.getSnapshot()).toMatchObject({
        indexReady: false,
        persistenceConnected: true,
      })
      releaseP15d()
      await rescanPromise
      expect(ctx.apsisGroupChat.getSnapshot()).toMatchObject({
        indexReady: false,
        persistenceConnected: true,
      })
      await forkP15Rescan.dispose()
      await sleep(10)

      // 8b) R4-P1-06: Failed physical delete with concurrent scan MUST NEVER emit `{ indexReady: true, persistenceConnected: true, groups: [] }`!
      const p16Sid = 'r4-p16-uncommitted-del'
      const p16Events = makeGroupEvents(p16Sid, 'grp_p16', 'keep my draft')
      let p16DelHit!: () => void
      const p16DelStarted = new Promise<void>(r => {
        p16DelHit = r
      })
      let releaseP16Del!: () => void
      const p16DelGate = new Promise<void>(r => {
        releaseP16Del = r
      })
      const forkP16 = ctx.plugin(
        class P16Src extends MockPersistSvc {
          constructor(owner: Context) {
            super(owner, {
              list: async () => [{ header: { id: p16Sid as SessionId, createdAt: now }, revision: 'p16' }],
              open: async id => ({
                id,
                header: { id, createdAt: now },
                read: async () => ({ events: p16Events }),
                append: async () => {},
                flush: async () => {},
                close: async () => {},
              }),
              delete: async () => {
                p16DelHit()
                await p16DelGate
                throw new Error('EBUSY delete failed')
              },
            })
          }
        },
      )
      await forkP16
      await ctx.apsisGroupChat.refreshPersistedGroups()
      const observedP16Snaps: Array<{ indexReady?: boolean; persistenceConnected?: boolean; hasRoom: boolean }> = []
      const unsubP16 = ctx.apsisGroupChat.subscribe(s => {
        observedP16Snaps.push({
          indexReady: s.indexReady,
          persistenceConnected: s.persistenceConnected,
          hasRoom: s.groups.some(g => g.sessionId === p16Sid),
        })
      })
      const failDelP16 = ctx.apsisGroupChat.deleteGroupSession(p16Sid)
      failDelP16.catch(() => {})
      await p16DelStarted
      await ctx.apsisGroupChat.refreshPersistedGroups()
      releaseP16Del()
      await expect(failDelP16).rejects.toThrow(/EBUSY/)
      unsubP16()
      expect(
        observedP16Snaps.some(
          s => s.indexReady === true && s.persistenceConnected === true && !s.hasRoom,
        ),
      ).toBe(false)
      expect(ctx.apsisGroupChat.getSnapshot().groups.some(g => g.sessionId === p16Sid)).toBe(true)

      // 8c) R4-P2-01: Ordinary live Session shadowing cold room A invalidates revision so A re-indexes after ordinary exits!
      const shadowOrdinary = await createStoreSession(ctx, p16Sid as SessionId, {
        seed: makeOrdinaryEvents('ordinary shadow') as never,
      })
      expect(ctx.apsisGroupChat.getGroup(p16Sid)).toBeUndefined()
      removeLiveSession(String(shadowOrdinary.id))
      await ctx.apsisGroupChat.refreshPersistedGroups()
      expect(ctx.apsisGroupChat.getSnapshot().groups.some(g => g.sessionId === p16Sid)).toBe(true)
      await forkP16.dispose()
      await sleep(10)

      // 9) R4-P2-02: Aborted `openGroupSession` closes late write handle delivered on microtasks 0, 1, 2, 3, 4, 5!
      for (let microtaskDelay = 0; microtaskDelay <= 5; microtaskDelay += 1) {
        const p22Sid = `r4-p22-mt-${String(microtaskDelay)}`
        const p22Events = makeGroupEvents(p22Sid, `grp_mt_${String(microtaskDelay)}`, 'mt')
        let openWriteHit!: () => void
        const openWriteStarted = new Promise<void>(r => {
          openWriteHit = r
        })
        let resolveWriteHandle!: (h: {
          id: SessionId
          header: { id: SessionId; createdAt: number }
          read: () => Promise<{ events: readonly unknown[] }>
          append: () => Promise<void>
          flush: () => Promise<void>
          close: () => Promise<void>
        }) => void
        let closedCount = 0
        const forkP22 = ctx.plugin(
          class P22Src extends MockPersistSvc {
            constructor(owner: Context) {
              super(owner, {
                list: async () => [{ header: { id: p22Sid as SessionId, createdAt: now }, revision: 'm1' }],
                open: async (id, mode) => {
                  if (mode === 'write') {
                    openWriteHit()
                    return await new Promise(res => {
                      resolveWriteHandle = res
                    })
                  }
                  return {
                    id,
                    header: { id, createdAt: now },
                    read: async () => ({ events: p22Events }),
                    append: async () => {},
                    flush: async () => {},
                    close: async () => {},
                  }
                },
              })
            }
          },
        )
        await forkP22
        await ctx.apsisGroupChat.refreshPersistedGroups()
        const openP = ctx.apsisGroupChat.openGroupSession(p22Sid)
        openP.catch(() => {})
        await openWriteStarted
        // Trigger unmount abort and resolve the write handle after `microtaskDelay` chained microtasks!
        const disposeP = forkP22.dispose()
        let chain = Promise.resolve()
        for (let i = 0; i < microtaskDelay; i += 1) {
          chain = chain.then(() => {})
        }
        void chain.then(() => {
          resolveWriteHandle({
            id: p22Sid as SessionId,
            header: { id: p22Sid as SessionId, createdAt: now },
            read: async () => ({ events: p22Events }),
            append: async () => {},
            flush: async () => {},
            close: async () => {
              closedCount += 1
            },
          })
        })
        await disposeP
        await expect(openP).rejects.toMatchObject({ statusCode: 503 })
        await sleep(15)
        expect(closedCount).toBe(1)
      }
    } finally {
      modelInfoHook = null
      await ctx.fiber.dispose()
    }
  })

  it('P0-REGRESSION: outer dsh-time-context-style agent/pre-step middleware cannot trigger native ReactLoopAgent step or mid-log system/message on a resumed group room (V4 restart safe)', async () => {
    const root = makeTempDir('apsis-ux5-time-context-v4-')
    const sessionsDir = join(root, 'sessions')
    const dshHomeDir = join(root, 'dsh')
    const infraDir = join(root, 'infra')
    let nativeSingleChatLlmCalls = 0
    let groupAlphaLlmCalls = 0

    const boot = async (mountOuterTimeContext: boolean) => {
      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(Projections)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolRegistry)
      await ctx.plugin(JsonlPersistence, { root: sessionsDir })
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop, {})

      class TrackingAdapter extends LlmAdapter {
        override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
          return Promise.resolve({ provider, id: model, name: model })
        }
        override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          const payloadText = JSON.stringify({
            system: (options as { system?: unknown }).system ?? null,
            messages: options.messages,
          })
          const isGroupCall = payloadText.includes('You are Alpha.')
          if (isGroupCall) {
            groupAlphaLlmCalls += 1
          } else {
            nativeSingleChatLlmCalls += 1
          }
          const reply = isGroupCall ? 'Alpha group reply.' : 'ROGUE NATIVE SINGLE-CHAT REPLY'
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: reply }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }

      ctx.effect(() => ctx.llm.registerAdapter(['mock'], new TrackingAdapter()))
      await ctx.plugin(CoreInfraPlugin, { storageDir: infraDir })
      await ctx.plugin(AgentProfilePlugin, { dshHomeDir })
      await ctx.plugin(GroupChatPlugin, {
        defaultRoutingMode: 'mention_only',
        defaultMaxRelayHops: 2,
      })

      if (mountOuterTimeContext) {
        // Faithfully mirrors `@deepseek-ai/dsh-time-context`: registered AFTER `group-chat` with
        // `{ prepend: true }` so it wraps `group-chat`, short-circuiting ONLY on `decision.kind === 'reject'`
        // and otherwise appending a `time-context` user message onto `decision.messages`.
        ctx.on(
          'agent/pre-step',
          async (_payload, next) => {
            const decision = await next()
            if (decision.kind === 'reject') return decision
            return {
              ...decision,
              messages: [
                ...decision.messages,
                createUserMessage({
                  content: [{ type: 'text', text: 'Time sampled while preparing turn' }],
                  source: {
                    kind: 'time-context',
                    form: 'snapshot',
                    sections: [{ name: 'time-context', text: 'Time sampled' }],
                  } as never,
                }),
              ],
            }
          },
          { prepend: true },
        )
      }

      return ctx
    }

    let sid = ''
    // Boot 1: create room and complete Turn 1 cleanly
    const ctx1 = await boot(false)
    try {
      await ctx1.apsisAgentProfile.createProfile({
        agentId: 'alpha',
        displayName: 'Alpha',
        initialPersonaContent: 'You are Alpha.',
        primaryModel: { provider: 'mock', model: 'alpha-m' },
      })
      await ctx1.apsisAgentProfile.createProfile({
        agentId: 'beta',
        displayName: 'Beta',
        initialPersonaContent: 'You are Beta.',
        primaryModel: { provider: 'mock', model: 'beta-m' },
      })
      const room = await ctx1.apsisGroupChat.createGroupSession({
        title: 'Time-Context Guard Room',
        memberAgentIds: ['alpha', 'beta'],
        routingMode: 'mention_only',
      })
      sid = room.sessionId
      const t1 = await ctx1.apsisGroupChat.sendGroupMessage(sid, '@alpha Hello turn 1')
      expect(t1.spokenAgentIds).toEqual(['alpha'])
    } finally {
      await ctx1.fiber.dispose()
    }

    // Boot 2: resume room NATIVELY as `ReactLoopAgent` with outer `time-context` middleware active
    const ctx2 = await boot(true)
    try {
      const resumed = await ctx2.agents.resume({
        resumeSessionId: sid as SessionId,
        agentOptions: { provider: 'mock', model: 'alpha-m' },
      })
      try {
        // Turn 2: mention_only with NO @mention (0 speakers — exact trigger of the prod vanishing-room bug!)
        const t2 = await ctx2.apsisGroupChat.sendGroupMessage(sid, 'No mention here!')
        expect(t2.spokenAgentIds).toEqual([])

        // Turn 3: mention_only WITH @alpha (1 speaker)
        const t3 = await ctx2.apsisGroupChat.sendGroupMessage(sid, '@alpha Still alive?')
        expect(t3.spokenAgentIds).toEqual(['alpha'])

        const events = resumed.agent.session.snapshotEvents()
        expect(events.some(e => e.type === 'system/message')).toBe(false)
        expect(
          events.some(
            e =>
              e.type === 'user/message' &&
              (e.data.source as { kind?: string } | undefined)?.kind === 'time-context',
          ),
        ).toBe(false)
        expect(groupAlphaLlmCalls).toBe(2)
        expect(nativeSingleChatLlmCalls).toBe(0)
      } finally {
        await resumed.dispose()
      }
    } finally {
      await ctx2.fiber.dispose()
    }

    // Boot 3: fresh restart MUST pass full DSH V4 `JsonlPersistence` validation and re-index the room!
    const ctx3 = await boot(true)
    try {
      await ctx3.apsisGroupChat.refreshPersistedGroups()
      const snap = ctx3.apsisGroupChat.getSnapshot()
      expect(snap.indexReady).toBe(true)
      const indexed = snap.groups.find(g => g.sessionId === sid)
      expect(indexed).toBeDefined()
      expect(indexed?.title).toBe('Time-Context Guard Room')
    } finally {
      await ctx3.fiber.dispose()
    }
  })

  it('UX-7.4: re-probes fallback rooms and broadcasts snapshot when agent-default-model changes via cross-fiber app-boot/config-reload', async () => {
    const root = makeTempDir('apsis-ux74-default-reload-')
    const ctx = new Context()
    let currentDefault = { provider: 'mock', model: 'default-v1' }
    const probedModels: string[] = []

    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    ctx.provide('agentDefaultModel' as never, {
      currentSelection: () => currentDefault,
    })

    class DynamicDefaultAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        probedModels.push(`${provider}/${model}`)
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          contextWindow: model === 'default-v2' ? 256_000 : 128_000,
        })
      }
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['mock'], new DynamicDefaultAdapter()))
    ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra') })
    ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(root, 'dsh') })
    ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
    await sleep(60)

    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'fallback-partner-1',
        displayName: 'Fallback Partner 1',
        bio: 'Uses global default model',
        initialPersonaContent: 'You follow the global default model.',
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'fallback-partner-2',
        displayName: 'Fallback Partner 2',
        bio: 'Also uses global default model',
        initialPersonaContent: 'You also follow the global default model.',
      })
      await ctx.apsisGroupChat.createGroupSession({
        title: 'Global Default Sync Room',
        memberAgentIds: ['fallback-partner-1', 'fallback-partner-2'],
        routingMode: 'mention_only',
      })

      let changeCount = 0
      const unsub = ctx.apsisGroupChat.subscribe(() => {
        changeCount += 1
      })
      const revBefore = ctx.apsisGroupChat.getSnapshot().revision

      currentDefault = { provider: 'mock', model: 'default-v2' }
      ;(ctx as unknown as { emit(event: string): void }).emit('app-boot/config-reload')

      await waitUntil(
        () => probedModels.includes('mock/default-v2') && changeCount >= 1,
        'group-chat re-probe on cross-fiber app-boot/config-reload',
      )
      expect(ctx.apsisGroupChat.getSnapshot().revision).toBeGreaterThan(revBefore)
      expect(probedModels).toContain('mock/default-v2')
      unsub()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('DSH 0.3.0 SessionData: repairs interrupted cold turns before announce, closes write lock on TOCTOU validation failure, and maps SESSION_DATA_SERVICE_UNAVAILABLE to 503', async () => {
    const root = makeTempDir('apsis-group-dsh030-')
    const jsonlDir = join(root, 'sessions')
    const dshHome = join(root, 'dsh')

    class SimpleAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: model })
      }
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'text-delta', text: '恢复后的新回复。' }
        yield { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 10, outputTokens: 5 } }
      }
    }

    // 1) Interrupted cold turn recovery via `ctx.sessionData.open` -> `prepare` -> `data.flush` -> `enter` -> `announce`
    let interruptedSid = ''
    {
      const ctx1 = new Context()
      await ctx1.plugin(LlmRuntime)
      await ctx1.plugin(SessionStore)
      await ctx1.plugin(PersistedSessionDataService)
      await ctx1.plugin(Projections)
      await ctx1.plugin(JsonlPersistence, { root: jsonlDir, compression: 'none' })
      ctx1.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra1') })
      ctx1.plugin(AgentProfilePlugin, { dshHomeDir: dshHome })
      ctx1.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
      await sleep(60)
      try {
        ctx1.llm.registerAdapter(['mock'], new SimpleAdapter())
        ctx1.apsisAgentProfile.createProfile({
          agentId: 'alpha',
          displayName: 'Alpha',
          bio: 'A',
          primaryModel: { provider: 'mock', model: 'm1' },
        })
        ctx1.apsisAgentProfile.createProfile({
          agentId: 'beta',
          displayName: 'Beta',
          bio: 'B',
          primaryModel: { provider: 'mock', model: 'm1' },
        })
        const created = await ctx1.apsisGroupChat.createGroupSession({
          title: 'Interrupted Turn Room',
          memberAgentIds: ['alpha', 'beta'],
          routingMode: 'mention_only',
        })
        interruptedSid = created.sessionId
        const sess = ctx1.sessions.get(interruptedSid as SessionId)!
        // Simulate crash mid-turn: turn/start 1 + user/message WITHOUT turn/end 1
        sess.append('turn/start', { turn: 1 })
        sess.append(
          'user/message',
          createUserMessage({ content: [{ type: 'text', text: '@alpha crashed turn' }], source: { kind: 'user' } }),
          { surfaceOp: 'append' },
        )
        await (ctx1.sessions as unknown as { flush(s: Session): Promise<boolean> }).flush(sess)
      } finally {
        await ctx1.fiber.dispose()
      }
    }

    // Reopen on fresh host: openGroupSession repairs Turn 1 as `interrupted` before announce, then Turn 2 runs cleanly!
    {
      const ctx2 = new Context()
      await ctx2.plugin(LlmRuntime)
      await ctx2.plugin(SessionStore)
      await ctx2.plugin(PersistedSessionDataService)
      await ctx2.plugin(Projections)
      await ctx2.plugin(JsonlPersistence, { root: jsonlDir, compression: 'none' })
      ctx2.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra2') })
      ctx2.plugin(AgentProfilePlugin, { dshHomeDir: dshHome })
      ctx2.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
      await sleep(60)
      try {
        ctx2.llm.registerAdapter(['mock'], new SimpleAdapter())
        const opened = await ctx2.apsisGroupChat.openGroupSession(interruptedSid)
        expect(opened.state).toBe('loaded')
        const liveSess = ctx2.sessions.get(interruptedSid as SessionId)!
        const repairedEnds = liveSess
          .snapshotEvents()
          .filter(e => e.type === 'turn/end')
          .map(e => [(e.data as { turn?: number }).turn, (e.data as { reason?: { kind?: string } }).reason?.kind])
        expect(repairedEnds).toEqual([[1, 'interrupted']])

        const turn2 = await ctx2.apsisGroupChat.sendGroupMessage(interruptedSid, '@alpha after repair')
        expect(turn2.turn).toBe(2)
        expect(turn2.spokenAgentIds).toEqual(['alpha'])
      } finally {
        await ctx2.fiber.dispose()
      }
    }

    // 2) P1-03: TOCTOU write-open validation failure (swapped to interrupted ordinary session OR
    //    swapped to a DIFFERENT group B with interrupted turn) MUST perform ZERO `append()` writes,
    //    immediately close the write lock, and return 404!
    // 3) Reloaded/expired `SessionDataService` (`SESSION_DATA_SERVICE_UNAVAILABLE`) maps to 503 on create & open
    {
      const ctx3 = new Context()
      await ctx3.plugin(LlmRuntime)
      await ctx3.plugin(SessionStore)
      await ctx3.plugin(PersistedSessionDataService)
      const toctouSid = 'toctou-non-group-sid' as SessionId
      const now = Date.now()
      const validGroupEvents = createTestSession(toctouSid, undefined, { agentPreset: 'apsis-chat' })
      appendPluginRecord(validGroupEvents, 'plugin:apsis-group-chat/session', {
        groupId: 'grp_toctou_A',
        title: 'TOCTOU Room A',
        memberAgentIds: ['alpha', 'beta'],
        maxRelayHops: 2,
        routingMode: 'mention_only',
        memoryMode: 'readonly',
      })
      const groupASnapshot = validGroupEvents.snapshotEvents()

      // Ordinary solo session with an INTERRUPTED turn (turn/start 1 without turn/end 1!)
      const ordinarySess = createTestSession(toctouSid, undefined, { agentPreset: 'apsis-chat' })
      ordinarySess.append('turn/start', { turn: 1 })
      ordinarySess.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'became ordinary mid-turn' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      const ordinaryInterruptedSnapshot = ordinarySess.snapshotEvents()

      // Replacement Group B with a DIFFERENT `groupId` AND an interrupted turn!
      const groupBSess = createTestSession(toctouSid, undefined, { agentPreset: 'apsis-chat' })
      appendPluginRecord(groupBSess, 'plugin:apsis-group-chat/session', {
        groupId: 'grp_toctou_B',
        title: 'TOCTOU Room B',
        memberAgentIds: ['alpha', 'beta'],
        maxRelayHops: 2,
        routingMode: 'mention_only',
        memoryMode: 'readonly',
      })
      groupBSess.append('turn/start', { turn: 1 })
      groupBSess.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'group B mid-turn' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      const groupBInterruptedSnapshot = groupBSess.snapshotEvents()

      let writeCloseCount = 0
      let failUnavailable = false
      let writeSwapMode: 'ordinary' | 'group_b' = 'ordinary'
      const recordedWriteAppends: unknown[][] = []
      ctx3.provide('sessionPersistence' as never, {
        async list() {
          return [{ header: makeMockSessionHeader(toctouSid, { createdAt: now }), revision: 'r1' }]
        },
        async create() {
          throw Object.assign(new Error('expired'), { code: 'SESSION_DATA_SERVICE_UNAVAILABLE' })
        },
        async open(id: SessionId, access: 'read' | 'write') {
          if (failUnavailable) {
            throw Object.assign(new Error('expired'), { code: 'SESSION_DATA_SERVICE_UNAVAILABLE' })
          }
          // Read preflight sees Group A; write open observes TOCTOU swap to interrupted ordinary session or Group B!
          return {
            id,
            header: makeMockSessionHeader(id, { createdAt: now }),
            inheritedEventCount: ZERO_OFFSET,
            async read() {
              if (access === 'read') return { events: groupASnapshot }
              return {
                events:
                  writeSwapMode === 'ordinary'
                    ? ordinaryInterruptedSnapshot
                    : groupBInterruptedSnapshot,
              }
            },
            async append(batch: readonly unknown[]) {
              recordedWriteAppends.push([...batch])
            },
            async flush() {},
            async close() {
              if (access === 'write') writeCloseCount += 1
            },
          }
        },
      })
      ctx3.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra3') })
      ctx3.plugin(AgentProfilePlugin, { dshHomeDir: dshHome })
      ctx3.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
      await sleep(60)
      try {
        // 2a) Swapped to interrupted ordinary session -> 404, write handle closed, ZERO `turn/end` writes!
        writeSwapMode = 'ordinary'
        await expect(ctx3.apsisGroupChat.openGroupSession(toctouSid)).rejects.toMatchObject({
          code: 'APSIS_GROUP_NOT_FOUND',
          statusCode: 404,
        })
        expect(writeCloseCount).toBe(1)
        expect(recordedWriteAppends).toHaveLength(0)
        expect(ctx3.sessions.get(toctouSid)).toBeUndefined()

        // 2b) Swapped to replaced Group B (`grp_toctou_B` !== `grp_toctou_A`) -> 404, write handle closed, ZERO writes!
        writeSwapMode = 'group_b'
        await expect(ctx3.apsisGroupChat.openGroupSession(toctouSid)).rejects.toMatchObject({
          code: 'APSIS_GROUP_NOT_FOUND',
          statusCode: 404,
        })
        expect(writeCloseCount).toBe(2)
        expect(recordedWriteAppends).toHaveLength(0)
        expect(ctx3.sessions.get(toctouSid)).toBeUndefined()

        // 3) SESSION_DATA_SERVICE_UNAVAILABLE -> structured 503 APSIS_GROUP_PERSISTENCE_UNAVAILABLE on create & open
        await expect(
          ctx3.apsisGroupChat.createGroupSession({ memberAgentIds: ['alpha', 'beta'] }),
        ).rejects.toMatchObject({
          code: 'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
          statusCode: 503,
        })
        failUnavailable = true
        await expect(ctx3.apsisGroupChat.openGroupSession(toctouSid)).rejects.toMatchObject({
          code: 'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
          statusCode: 503,
        })
      } finally {
        await ctx3.fiber.dispose()
      }
    }
  })

  it('Codex Review R1 (P1-01/P1-02/P1-04/P1-06/P2-01/P2-03): closes SSE on peer.signal abort, fail-closes writer lock without sessionData, guards create-vs-delete race, isolates out-of-order hook unload, rejects hot-reloaded sessionData, and excludes origin:side forks', async () => {
    const root = makeTempDir('apsis-codex-r1-')
    const dshHome = join(root, 'dsh')

    class SimpleAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string) {
        return Promise.resolve({ provider, id: model, name: model })
      }
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Single-agent side reply.' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Single-agent side reply.' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    // ------------------------------------------------------------------
    // 1) P1-01: SSE room stream uses unwrapped `connection.admit()` and immediately
    //    unsubscribes + ends response when `peer.signal` aborts (zero listener leaks)
    // ------------------------------------------------------------------
    {
      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      ctx.effect(() => ctx.llm.registerAdapter(['mock'], new SimpleAdapter()))
      await ctx.plugin(SessionStore)
      await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(AgentRegistry)

      const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
      ctx.provide('webServer' as never, {
        register(route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
          routes.set(route.path, route.handler)
          return () => {
            routes.delete(route.path)
          }
        },
      })

      // Cordis-style proxy that throws if `admit()` is invoked on the proxy without unwrapping `cordis.original`!
      const ac1 = new AbortController()
      const ac2 = new AbortController()
      let currentAc = ac1
      let currentKind: string = 'owner'
      let removedAbortListeners = 0
      const makeTrackedSignal = (ac: AbortController) => ({
        get aborted() {
          return ac.signal.aborted
        },
        addEventListener(type: 'abort', fn: () => void, opts?: { once?: boolean }) {
          ac.signal.addEventListener(type, fn, opts)
        },
        removeEventListener(type: 'abort', fn: () => void) {
          removedAbortListeners += 1
          ac.signal.removeEventListener(type, fn)
        },
      })
      const rawConnection = {
        authentication: 'internal-secret',
        admit(this: { authentication?: string }) {
          if (this.authentication !== 'internal-secret') {
            throw new Error('Cordis proxy was not unwrapped before calling connection.admit()')
          }
          return {
            peer: {
              principal: { kind: currentKind },
              signal: makeTrackedSignal(currentAc),
            },
          }
        },
      }
      const proxiedConnection = new Proxy(rawConnection, {
        get(target, prop, receiver) {
          if (prop === Symbol.for('cordis.original')) return target
          if (prop === 'authentication') {
            throw new Error('uninjected connection.authentication on proxy')
          }
          return Reflect.get(target, prop, receiver)
        },
      })
      ctx.provide('connection' as never, proxiedConnection)
      await ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra-p101') })
      await ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(dshHome, 'p101') })
      await ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
      await sleep(50)

      try {
        ctx.apsisAgentProfile.createProfile({
          agentId: 'alpha',
          displayName: 'Alpha',
          primaryModel: { provider: 'mock', model: 'm1' },
        })
        ctx.apsisAgentProfile.createProfile({
          agentId: 'beta',
          displayName: 'Beta',
          primaryModel: { provider: 'mock', model: 'm1' },
        })
        const room = await ctx.apsisGroupChat.createGroupSession({
          memberAgentIds: ['alpha', 'beta'],
          title: 'SSE Revoke Room',
        })
        const streamHandler = routes.get(GROUP_CHAT_STREAM_PATH)!
        expect(streamHandler).toBeTypeOf('function')

        const openSse = () => {
          const req = new EventEmitter() as IncomingMessage
          req.method = 'GET'
          req.url = `${GROUP_CHAT_STREAM_PATH}?sessionId=${encodeURIComponent(room.sessionId)}`
          req.headers = {}
          const chunks: string[] = []
          let status = 200
          let ended = false
          const emitter = new EventEmitter()
          const res = Object.assign(emitter, {
            writableEnded: false,
            destroyed: false,
            writeHead(code: number) {
              status = code
              return this
            },
            flushHeaders() {
              return this
            },
            write(chunk: string | Buffer) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))
              return true
            },
            end(chunk?: string | Buffer) {
              if (chunk !== undefined) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))
              }
              ended = true
              ;(this as { writableEnded: boolean }).writableEnded = true
              emitter.emit('close')
              return this
            },
          }) as unknown as ServerResponse
          streamHandler(req, res)
          return {
            req,
            res: emitter,
            getStatus: () => status,
            getChunks: () => chunks,
            isEnded: () => ended,
          }
        }

        // Open client 1 -> admitted via unwrapped `admit()`, receives initial relay_phase
        const c1 = openSse()
        expect(c1.getStatus()).toBe(200)
        expect(c1.isEnded()).toBe(false)
        expect(c1.getChunks().join('')).toContain('relay_phase')

        // Revoke login (`ac1.abort()`) -> stream ends immediately and stops receiving room events!
        const chunksAtAbort = c1.getChunks().length
        ac1.abort()
        expect(c1.isEnded()).toBe(true)
        await ctx.apsisGroupChat.updateGroupRoster(room.sessionId, { title: 'After Revoke' })
        expect(c1.getChunks().length).toBe(chunksAtAbort)

        // Already-aborted peer -> rejected 401 before streaming
        const cRejected = openSse()
        expect(cRejected.getStatus()).toBe(401)
        expect(cRejected.isEnded()).toBe(true)

        // Non-owner principal -> rejected 403
        currentAc = ac2
        currentKind = 'guest'
        const cForbidden = openSse()
        expect(cForbidden.getStatus()).toBe(403)

        // Client 2 closes normally BEFORE peer aborts -> abort listener detached cleanly (no leak)
        currentKind = 'owner'
        const c2 = openSse()
        expect(c2.getStatus()).toBe(200)
        const removedBeforeClose = removedAbortListeners
        c2.req.emit('close')
        expect(removedAbortListeners).toBeGreaterThan(removedBeforeClose)
      } finally {
        await ctx.fiber.dispose()
      }
    }

    // ------------------------------------------------------------------
    // 2) P1-02: Missing `sessionData` MUST NEVER bypass active write-lock check on delete
    // ------------------------------------------------------------------
    {
      const jsonlDir = join(root, 'p102-jsonl')
      // Seed a durable persisted group room first
      let targetSid = ''
      let persistedFilePath = ''
      {
        const seedCtx = new Context()
        await seedCtx.plugin(LlmRuntime)
        await seedCtx.plugin(SessionStore)
        await seedCtx.plugin(PersistedSessionDataService)
        await seedCtx.plugin(Projections)
        await seedCtx.plugin(JsonlPersistence, { root: jsonlDir })
        await seedCtx.plugin(AgentRegistry)
        await seedCtx.plugin(AgentProfilePlugin, { dshHomeDir: join(dshHome, 'p102') })
        await seedCtx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
        await sleep(50)
        try {
          seedCtx.apsisAgentProfile.createProfile({
            agentId: 'alpha',
            displayName: 'Alpha',
            primaryModel: { provider: 'mock', model: 'm1' },
          })
          seedCtx.apsisAgentProfile.createProfile({
            agentId: 'beta',
            displayName: 'Beta',
            primaryModel: { provider: 'mock', model: 'm1' },
          })
          const created = await seedCtx.apsisGroupChat.createGroupSession({
            memberAgentIds: ['alpha', 'beta'],
            title: 'P102 Locked Room',
          })
          targetSid = created.sessionId
          const st = await (
            seedCtx as unknown as {
              sessionPersistence: { stat(id: string): Promise<{ location?: { path: string } } | undefined> }
            }
          ).sessionPersistence.stat(targetSid)
          persistedFilePath = st?.location?.path ?? ''
          expect(persistedFilePath && existsSync(persistedFilePath)).toBe(true)
        } finally {
          await seedCtx.fiber.dispose()
        }
      }

      // 2a) Boot WITHOUT `PersistedSessionDataService`, hold real write lock on `JsonlPersistence`:
      //     `deleteGroupSession` MUST check bound persistence write lock -> 409 BUSY, file intact!
      {
        const ctxNoData = new Context()
        await ctxNoData.plugin(LlmRuntime)
        await ctxNoData.plugin(SessionStore)
        await ctxNoData.plugin(Projections)
        await ctxNoData.plugin(JsonlPersistence, { root: jsonlDir })
        await ctxNoData.plugin(AgentRegistry)
        await ctxNoData.plugin(AgentProfilePlugin, { dshHomeDir: join(dshHome, 'p102') })
        await ctxNoData.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
        await sleep(50)
        try {
          await ctxNoData.apsisGroupChat.refreshPersistedGroups()
          expect(ctxNoData.apsisGroupChat.getGroup(targetSid)).toBeDefined()
          const persist = (
            ctxNoData as unknown as {
              sessionPersistence: { open(id: string, access: 'write'): Promise<{ close(): Promise<void> }> }
            }
          ).sessionPersistence
          const activeWriter = await persist.open(targetSid, 'write')
          try {
            await expect(ctxNoData.apsisGroupChat.deleteGroupSession(targetSid)).rejects.toMatchObject({
              code: 'APSIS_GROUP_BUSY',
              statusCode: 409,
            })
            expect(existsSync(persistedFilePath)).toBe(true)
          } finally {
            await activeWriter.close()
          }
        } finally {
          await ctxNoData.fiber.dispose()
        }
      }

      // 2b) Boot WITHOUT `sessionData` AND persistence lacking BOTH `delete` and `open` (stat-only):
      //     `deleteGroupSession` MUST fail closed with 503 and preserve the file on disk!
      {
        const fakeFile = join(root, 'p102-stat-only.jsonl')
        writeFileSync(fakeFile, '{"test":true}\n', 'utf8')
        const ctxStatOnly = new Context()
        await ctxStatOnly.plugin(LlmRuntime)
        await ctxStatOnly.plugin(SessionStore)
        await ctxStatOnly.plugin(AgentRegistry)
        const statSid = 'p102-stat-only-sid' as SessionId
        const groupSeed = createTestSession(statSid, undefined, { agentPreset: 'apsis-chat' })
        appendPluginRecord(groupSeed, 'plugin:apsis-group-chat/session', {
          groupId: 'grp_stat_only',
          title: 'Stat Only Room',
          memberAgentIds: ['alpha', 'beta'],
          maxRelayHops: 2,
          routingMode: 'mention_only',
        })
        ctxStatOnly.provide('sessionPersistence' as never, {
          async list() {
            return [{ header: makeMockSessionHeader(statSid), revision: 'r1' }]
          },
          async stat() {
            return { location: { kind: 'file', path: fakeFile } }
          },
        })
        await ctxStatOnly.plugin(AgentProfilePlugin, { dshHomeDir: join(dshHome, 'p102') })
        await ctxStatOnly.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
        await sleep(50)
        try {
          const liveSess = await createStoreSession(ctxStatOnly, statSid, {
            seed: groupSeed.snapshotEvents() as never,
            meta: { agentPreset: 'apsis-chat' },
          })
          expect(ctxStatOnly.sessions.get(statSid)).toBe(liveSess)
          await expect(ctxStatOnly.apsisGroupChat.deleteGroupSession(statSid)).rejects.toMatchObject({
            code: 'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
            statusCode: 503,
          })
          expect(existsSync(fakeFile)).toBe(true)
        } finally {
          await ctxStatOnly.fiber.dispose()
        }
      }
    }

    // ------------------------------------------------------------------
    // 3) P1-04: Concurrent `createGroupSession` + delete / external detach during flush
    //    NEVER leaves an orphaned `GroupSessionAgent` without a live `Session`!
    // ------------------------------------------------------------------
    {
      const jsonlDir = join(root, 'p104-jsonl')
      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
      await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(Projections)
      await ctx.plugin(JsonlPersistence, { root: jsonlDir })
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(dshHome, 'p104') })
      await ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
      await sleep(50)
      try {
        ctx.apsisAgentProfile.createProfile({
          agentId: 'alpha',
          displayName: 'Alpha',
          primaryModel: { provider: 'mock', model: 'm1' },
        })
        ctx.apsisAgentProfile.createProfile({
          agentId: 'beta',
          displayName: 'Beta',
          primaryModel: { provider: 'mock', model: 'm1' },
        })

        // 3a) External `deleteGroupSession(sid)` racing mid-flush is rejected with 409 BUSY;
        //     `createGroupSession` completes cleanly with BOTH live Session AND live Agent!
        let creatingSidA = ''
        let hitFlushA!: () => void
        const flushPausedA = new Promise<void>(r => {
          hitFlushA = r
        })
        let releaseFlushA!: () => void
        const flushGateA = new Promise<void>(r => {
          releaseFlushA = r
        })
        let pausedOnceA = false
        const unsubCreatedA = ctx.on('session/created', s => {
          if (!creatingSidA) creatingSidA = String(s.id)
        })
        const unsubFlushA = ctx.on('session/flush', async () => {
          if (!pausedOnceA) {
            pausedOnceA = true
            hitFlushA()
            await flushGateA
          }
        })
        const createPromiseA = ctx.apsisGroupChat.createGroupSession({
          memberAgentIds: ['alpha', 'beta'],
          title: 'Race A',
        })
        await flushPausedA
        expect(creatingSidA).toBeTruthy()
        // Half-created room is NOT prematurely exposed in listGroups & cannot be torn apart by delete
        expect(ctx.apsisGroupChat.listGroups().some(g => g.sessionId === creatingSidA)).toBe(false)
        await expect(ctx.apsisGroupChat.deleteGroupSession(creatingSidA)).rejects.toMatchObject({
          code: 'APSIS_GROUP_BUSY',
          statusCode: 409,
        })
        releaseFlushA()
        unsubFlushA()
        unsubCreatedA()
        const roomA = await createPromiseA
        expect(ctx.sessions.get(roomA.sessionId as SessionId)).toBeDefined()
        expect(ctx.agents.get(roomA.sessionId as SessionId)).toBeDefined()

        // 3b) Even if an external force detaches the live session mid-flush, `createGroupSession`
        //     aborts after flush and registers ZERO orphaned Agents!
        let creatingSidB = ''
        let detachCreatingSessionB: (() => void) | undefined
        let hitFlushB!: () => void
        const flushPausedB = new Promise<void>(r => {
          hitFlushB = r
        })
        let releaseFlushB!: () => void
        const flushGateB = new Promise<void>(r => {
          releaseFlushB = r
        })
        let pausedOnceB = false
        const rawSessionsForDetach = (
          (ctx.sessions as unknown as Record<PropertyKey, unknown>)[Symbol.for('cordis.original')] ??
          ctx.sessions
        ) as { enter: (s: Session) => () => void }
        const enterSpy = vi.spyOn(rawSessionsForDetach, 'enter')
        const unsubCreatedB = ctx.on('session/created', s => {
          if (String(s.id) !== roomA.sessionId && !creatingSidB) {
            creatingSidB = String(s.id)
            const lastRes = enterSpy.mock.results.at(-1)
            if (lastRes?.type === 'return' && typeof lastRes.value === 'function') {
              detachCreatingSessionB = lastRes.value as () => void
            }
          }
        })
        const unsubFlushB = ctx.on('session/flush', async () => {
          if (!pausedOnceB) {
            pausedOnceB = true
            hitFlushB()
            await flushGateB
          }
        })
        const createPromiseB = ctx.apsisGroupChat.createGroupSession({
          memberAgentIds: ['alpha', 'beta'],
          title: 'Race B Detached',
        })
        await flushPausedB
        expect(creatingSidB).toBeTruthy()
        expect(detachCreatingSessionB).toBeTypeOf('function')
        detachCreatingSessionB!()
        enterSpy.mockRestore()
        releaseFlushB()
        unsubFlushB()
        unsubCreatedB()
        await expect(createPromiseB).rejects.toMatchObject({
          code: 'APSIS_GROUP_NOT_FOUND',
          statusCode: 404,
        })
        expect(ctx.sessions.get(creatingSidB as SessionId)).toBeUndefined()
        expect(ctx.agents.get(creatingSidB as SessionId)).toBeUndefined()
        expect(ctx.apsisGroupChat.getGroup(creatingSidB)).toBeUndefined()
      } finally {
        await ctx.fiber.dispose()
      }
    }

    // ------------------------------------------------------------------
    // 4) P1-06: Out-of-order hot-unload of `MemoryPlugin` & `GroupChatPlugin` in BOTH orders
    //    never clobbers the remaining plugin's `agents.*` / `sessions.enter` interceptors!
    // ------------------------------------------------------------------
    {
      const hookSym = Symbol.for('apsis.lifecycle.methodHookChain.v1')
      // Order A: Memory loads 1st, GroupChat loads 2nd -> Memory unloads 1st -> GroupChat hooks survive!
      {
        const ctxA = new Context()
        await ctxA.plugin(LlmRuntime)
        ctxA.effect(() => ctxA.llm.registerAdapter(['mock'], new SimpleAdapter()))
        await ctxA.plugin(SessionStore)
        await ctxA.plugin(PersistedSessionDataService)
        await ctxA.plugin(Projections)
        await ctxA.plugin(SystemPrompt, {})
        await ctxA.plugin(ToolRuntime)
        await ctxA.plugin(NativeToolRegistry)
        await ctxA.plugin(AgentRegistry)
        await ctxA.plugin(AgentLoop, {})
        await ctxA.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra-p106a') })
        await ctxA.plugin(AgentProfilePlugin, { dshHomeDir: join(dshHome, 'p106a') })
        const memFork = ctxA.plugin(MemoryPlugin, {
          storageDir: join(root, 'mem-p106a'),
          enableBackgroundDreaming: false,
          enableIndexWorker: false,
        })
        await memFork
        const gcFork = ctxA.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
        await gcFork
        await sleep(50)
        try {
          ctxA.apsisAgentProfile.createProfile({
            agentId: 'alpha',
            displayName: 'Alpha',
            primaryModel: { provider: 'mock', model: 'm1' },
          })
          ctxA.apsisAgentProfile.createProfile({
            agentId: 'beta',
            displayName: 'Beta',
            primaryModel: { provider: 'mock', model: 'm1' },
          })
          // Hot-unload Memory FIRST while GroupChat stays mounted
          await memFork.dispose()
          await sleep(20)

          // Create a native ReactLoopAgent group session AFTER Memory unloaded -> GroupChat hook MUST capture its disposer!
          const created = await ctxA.agents.create({
            sessionId: 'p106a-native-room' as SessionId,
            agentOptions: { provider: 'mock', model: 'm1' },
          })
          appendPluginRecord(created.agent.session, 'plugin:apsis-group-chat/session', {
            groupId: 'grp_p106a',
            title: 'Surviving Hook Room',
            memberAgentIds: ['alpha', 'beta'],
            maxRelayHops: 2,
            routingMode: 'mention_only',
          })
          await ctxA.apsisGroupChat.deleteGroupSession('p106a-native-room')
          expect(ctxA.agents.get('p106a-native-room' as SessionId)).toBeUndefined()
          expect(ctxA.sessions.get('p106a-native-room' as SessionId)).toBeUndefined()

          // Unload GroupChat -> shared hook symbol cleanly removed from raw services!
          await gcFork.dispose()
          const rawAgents = (
            (ctxA.agents as unknown as Record<PropertyKey, unknown>)[Symbol.for('cordis.original')] ??
            ctxA.agents
          ) as Record<PropertyKey, unknown>
          expect(rawAgents[hookSym]).toBeUndefined()
        } finally {
          await ctxA.fiber.dispose()
        }
      }

      // Order B: GroupChat loads 1st, Memory loads 2nd -> GroupChat unloads 1st -> Memory hooks survive!
      {
        const ctxB = new Context()
        await ctxB.plugin(LlmRuntime)
        ctxB.effect(() => ctxB.llm.registerAdapter(['mock'], new SimpleAdapter()))
        await ctxB.plugin(SessionStore)
        await ctxB.plugin(PersistedSessionDataService)
        await ctxB.plugin(Projections)
        await ctxB.plugin(SystemPrompt, {})
        await ctxB.plugin(ToolRuntime)
        await ctxB.plugin(NativeToolRegistry)
        await ctxB.plugin(AgentRegistry)
        await ctxB.plugin(AgentLoop, {})
        await ctxB.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra-p106b') })
        await ctxB.plugin(AgentProfilePlugin, { dshHomeDir: join(dshHome, 'p106b') })
        const gcFork = ctxB.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
        await gcFork
        const memFork = ctxB.plugin(MemoryPlugin, {
          storageDir: join(root, 'mem-p106b'),
          enableBackgroundDreaming: false,
          enableIndexWorker: false,
        })
        await memFork
        await sleep(50)
        try {
          // Hot-unload GroupChat FIRST while Memory stays mounted
          await gcFork.dispose()
          await sleep(20)

          // Create via `createFromData` AFTER GroupChat unloaded -> Memory hook MUST still capture handle.dispose!
          const data = await ctxB.sessionData.create('p106b-mem-sess' as SessionId, { cwd: root })
          await ctxB.agents.createFromData(data, {
            mode: 'create',
            agentOptions: { provider: 'mock', model: 'm1' },
          })
          expect(ctxB.agents.get('p106b-mem-sess' as SessionId)).toBeDefined()
          await ctxB.apsisMemory.deleteSessionCascade('p106b-mem-sess')
          expect(ctxB.agents.get('p106b-mem-sess' as SessionId)).toBeUndefined()
          expect(ctxB.sessions.get('p106b-mem-sess' as SessionId)).toBeUndefined()

          await memFork.dispose()
          const rawAgents = (
            (ctxB.agents as unknown as Record<PropertyKey, unknown>)[Symbol.for('cordis.original')] ??
            ctxB.agents
          ) as Record<PropertyKey, unknown>
          expect(rawAgents[hookSym]).toBeUndefined()
        } finally {
          await ctxB.fiber.dispose()
        }
      }
    }

    // ------------------------------------------------------------------
    // 5) P2-01: `SessionDataService` hot-reload mid-create AND mid-cold-open immediately
    //    closes acquired handles/data and fails closed with 503!
    // ------------------------------------------------------------------
    {
      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
      await ctx.plugin(AgentRegistry)
      const sdFork1 = ctx.plugin(PersistedSessionDataService)
      await sdFork1

      const p201Sid = 'p201-reload-open-sid' as SessionId
      const p201Seed = createTestSession(p201Sid, undefined, { agentPreset: 'apsis-chat' })
      appendPluginRecord(p201Seed, 'plugin:apsis-group-chat/session', {
        groupId: 'grp_p201',
        title: 'P201 Reload Room',
        memberAgentIds: ['alpha', 'beta'],
        maxRelayHops: 2,
        routingMode: 'mention_only',
      })
      const p201Events = p201Seed.snapshotEvents()

      let pauseCreate = false
      let hitCreate!: () => void
      let releaseCreate!: () => void
      let createPaused = new Promise<void>(r => {
        hitCreate = r
      })
      let createGate = new Promise<void>(r => {
        releaseCreate = r
      })
      let createCloseCount = 0

      let pauseWriteOpen = false
      let hitWriteOpen!: () => void
      let releaseWriteOpen!: () => void
      let writeOpenPaused = new Promise<void>(r => {
        hitWriteOpen = r
      })
      let writeOpenGate = new Promise<void>(r => {
        releaseWriteOpen = r
      })
      let openWriteCloseCount = 0

      ctx.provide('sessionPersistence' as never, {
        async list() {
          return [{ header: makeMockSessionHeader(p201Sid), revision: 'r1' }]
        },
        async create(header: { id: SessionId }) {
          if (pauseCreate) {
            hitCreate()
            await createGate
          }
          return {
            id: header.id,
            header,
            inheritedEventCount: ZERO_OFFSET,
            async read() {
              return { events: [] }
            },
            async append() {},
            async flush() {},
            async close() {
              createCloseCount += 1
            },
          }
        },
        async open(id: SessionId, access: 'read' | 'write') {
          if (access === 'write' && pauseWriteOpen) {
            hitWriteOpen()
            await writeOpenGate
          }
          return {
            id,
            header: makeMockSessionHeader(id),
            inheritedEventCount: ZERO_OFFSET,
            async read() {
              return { events: p201Events }
            },
            async append() {},
            async flush() {},
            async close() {
              if (access === 'write') openWriteCloseCount += 1
            },
          }
        },
      })
      await ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(dshHome, 'p201') })
      await ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
      await sleep(50)
      try {
        ctx.apsisAgentProfile.createProfile({
          agentId: 'alpha',
          displayName: 'Alpha',
          primaryModel: { provider: 'mock', model: 'm1' },
        })
        ctx.apsisAgentProfile.createProfile({
          agentId: 'beta',
          displayName: 'Beta',
          primaryModel: { provider: 'mock', model: 'm1' },
        })

        // 5a) Hot-reload `SessionDataService` while `createGroupSession` awaits `sessionData.create()`
        pauseCreate = true
        const createP = ctx.apsisGroupChat.createGroupSession({
          memberAgentIds: ['alpha', 'beta'],
          title: 'Stale Create',
        })
        await createPaused
        await sdFork1.dispose()
        const sdFork2 = ctx.plugin(PersistedSessionDataService)
        await sdFork2
        releaseCreate()
        await expect(createP).rejects.toMatchObject({
          code: 'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
          statusCode: 503,
        })
        expect(createCloseCount).toBe(1)
        expect(ctx.sessions.list()).toHaveLength(0)

        // 5b) Hot-reload `SessionDataService` while cold `openGroupSession` awaits write open
        pauseCreate = false
        pauseWriteOpen = true
        const openP = ctx.apsisGroupChat.openGroupSession(p201Sid)
        await writeOpenPaused
        await sdFork2.dispose()
        const sdFork3 = ctx.plugin(PersistedSessionDataService)
        await sdFork3
        releaseWriteOpen()
        await expect(openP).rejects.toMatchObject({
          code: 'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
          statusCode: 503,
        })
        expect(openWriteCloseCount).toBe(1)
        expect(ctx.sessions.get(p201Sid)).toBeUndefined()
      } finally {
        await ctx.fiber.dispose()
      }
    }

    // ------------------------------------------------------------------
    // 6) P2-03: Native `origin: 'side'` forks inheriting a group envelope are excluded across
    //    live, cold, `listGroups`, `openGroupSession`, `deleteGroupSession`, and `agent/pre-step`!
    // ------------------------------------------------------------------
    {
      const jsonlDir = join(root, 'p203-jsonl')
      const liveSideSid = 'p203-live-side-fork' as SessionId
      const coldSideSid = 'p203-cold-side-fork' as SessionId

      // Seed a persisted `origin: 'side'` session carrying an inherited `plugin:apsis-group-chat/session` event
      {
        const seedCtx = new Context()
        await seedCtx.plugin(LlmRuntime)
        await seedCtx.plugin(SessionStore)
        await seedCtx.plugin(PersistedSessionDataService)
        await seedCtx.plugin(Projections)
        await seedCtx.plugin(JsonlPersistence, { root: jsonlDir })
        await sleep(30)
        try {
          const coldSide = await createStoreSession(seedCtx, coldSideSid, {
            meta: { origin: 'side', agentPreset: 'apsis-chat' },
          })
          appendPluginRecord(coldSide, 'plugin:apsis-group-chat/session', {
            groupId: 'grp_parent_inherited',
            title: 'Parent Group Inherited In Side Fork',
            memberAgentIds: ['alpha', 'beta'],
            maxRelayHops: 2,
            routingMode: 'mention_only',
          })
          await (seedCtx.sessions as unknown as { flush(s: Session): Promise<boolean> }).flush(
            coldSide,
          )
        } finally {
          await seedCtx.fiber.dispose()
        }
      }

      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      ctx.effect(() => ctx.llm.registerAdapter(['mock'], new SimpleAdapter()))
      await ctx.plugin(SessionStore)
      await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(Projections)
      await ctx.plugin(JsonlPersistence, { root: jsonlDir })
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop, {})
      await ctx.plugin(CoreInfraPlugin, { storageDir: join(root, 'infra-p203') })
      await ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(dshHome, 'p203') })
      await ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
      await sleep(50)
      try {
        ctx.apsisAgentProfile.createProfile({
          agentId: 'alpha',
          displayName: 'Alpha',
          primaryModel: { provider: 'mock', model: 'm1' },
        })
        ctx.apsisAgentProfile.createProfile({
          agentId: 'beta',
          displayName: 'Beta',
          primaryModel: { provider: 'mock', model: 'm1' },
        })

        // Cold `origin: 'side'` fork MUST NOT appear in `listGroups()`, and open/delete MUST reject 404!
        await ctx.apsisGroupChat.refreshPersistedGroups()
        expect(ctx.apsisGroupChat.listGroups().some(g => g.sessionId === coldSideSid)).toBe(false)
        expect(ctx.apsisGroupChat.getGroup(coldSideSid)).toBeUndefined()
        await expect(ctx.apsisGroupChat.openGroupSession(coldSideSid)).rejects.toMatchObject({
          code: 'APSIS_GROUP_NOT_FOUND',
          statusCode: 404,
        })
        await expect(ctx.apsisGroupChat.deleteGroupSession(coldSideSid)).rejects.toMatchObject({
          code: 'APSIS_GROUP_NOT_FOUND',
          statusCode: 404,
        })
        // Persisted cold side session MUST still exist untouched!
        const persistedIds = (
          await (
            ctx as unknown as {
              sessionPersistence: { list(): Promise<readonly { header: { id: string } }[]> }
            }
          ).sessionPersistence.list()
        ).map(s => String(s.header.id))
        expect(persistedIds).toContain(coldSideSid)

        // Live `origin: 'side'` fork carrying inherited group envelope:
        const sideData = await ctx.sessionData.create(liveSideSid, {
          origin: 'side',
          agentPreset: 'apsis-chat',
          cwd: root,
        })
        const { agent: sideAgent } = await ctx.agents.createFromData(sideData, {
          mode: 'create',
          agentOptions: { provider: 'mock', model: 'm1' },
        })
        appendPluginRecord(sideAgent.session, 'plugin:apsis-group-chat/session', {
          groupId: 'grp_parent_live_side',
          title: 'Live Side Fork',
          memberAgentIds: ['alpha', 'beta'],
          maxRelayHops: 2,
          routingMode: 'mention_only',
        })

        // Excluded from live `listGroups`, `getGroup`, `openGroupSession`, `deleteGroupSession`
        expect(ctx.apsisGroupChat.listGroups().some(g => g.sessionId === liveSideSid)).toBe(false)
        expect(ctx.apsisGroupChat.getGroup(liveSideSid)).toBeUndefined()
        await expect(ctx.apsisGroupChat.openGroupSession(liveSideSid)).rejects.toMatchObject({
          code: 'APSIS_GROUP_NOT_FOUND',
          statusCode: 404,
        })
        await expect(ctx.apsisGroupChat.deleteGroupSession(liveSideSid)).rejects.toMatchObject({
          code: 'APSIS_GROUP_NOT_FOUND',
          statusCode: 404,
        })
        expect(ctx.sessions.get(liveSideSid)).toBe(sideAgent.session)

        // `agent/pre-step` MUST pass through to native single-agent loop (NOT hijacked by group-chat!)
        sideAgent.followup(
          createUserMessage({
            content: [{ type: 'text', text: 'Quick /btw side question' }],
            source: { kind: 'user' },
          }),
        )
        await sideAgent.whenIdle()
        const assistantReplies = sideAgent.session
          .snapshotEvents()
          .filter(e => e.type === 'assistant/message')
        expect(assistantReplies.length).toBeGreaterThanOrEqual(1)
        const replyText = assistantReplies
          .flatMap(e => e.data.message.content)
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map(b => b.text)
          .join('\n')
        expect(replyText).toContain('Single-agent side reply.')
        // Zero group turn-speaker attributions emitted onto the side session!
        const groupSpeakerRecs = sideAgent.session
          .snapshotEvents()
          .filter(e => pluginRecordOf(e)?.type === 'plugin:apsis-group-chat/turn-speaker')
        expect(groupSpeakerRecs).toHaveLength(0)
      } finally {
        await ctx.fiber.dispose()
      }
    }
  })

  it('R2-P1-01: ensureNoActivePersistenceWriter fails closed with 503 on EIO/EACCES write-probe errors and still allows ENOENT deletion', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apsis-group-r2-p101-'))
    const dshHome = join(root, 'dsh-home')
    mkdirSync(dshHome, { recursive: true })
    const ZERO_OFFSET = 0 as unknown as import('@deepseek-ai/dsh-agent-loop').SessionLogOffset
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(PersistedSessionDataService)

    const sid = 'r2-p101-eio-room' as SessionId
    const fakeFilePath = join(root, 'r2-p101-room.jsonl')
    writeFileSync(fakeFilePath, '{"seed":true}\n', 'utf8')

    const seed = createTestSession(sid, undefined, { agentPreset: 'apsis-chat' })
    appendPluginRecord(seed, 'plugin:apsis-group-chat/session', {
      groupId: 'grp_r2_p101',
      title: 'R2-P1-01 Room',
      memberAgentIds: ['alpha', 'beta'],
      maxRelayHops: 2,
      routingMode: 'mention_only',
    })
    const roomEvents = seed.snapshotEvents()

    let writeProbeMode: 'eio' | 'eacces' | 'enoent' = 'eio'
    ctx.provide('sessionPersistence' as never, {
      async list() {
        return [{ header: makeMockSessionHeader(sid), revision: 'r1' }]
      },
      async stat(id: SessionId) {
        return {
          header: makeMockSessionHeader(id),
          location: { kind: 'file', path: fakeFilePath },
        }
      },
      async open(id: SessionId, access: 'read' | 'write') {
        if (access === 'write') {
          if (writeProbeMode === 'eio') {
            throw Object.assign(new Error('disk read/write failure'), { code: 'EIO' })
          }
          if (writeProbeMode === 'eacces') {
            throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
          }
          throw Object.assign(new Error('no such file'), { code: 'ENOENT' })
        }
        return {
          id,
          header: makeMockSessionHeader(id),
          inheritedEventCount: ZERO_OFFSET,
          async read() {
            return { events: roomEvents }
          },
          async append() {},
          async flush() {},
          async close() {},
        }
      },
    })
    await ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(dshHome, 'r2-p101') })
    await ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
    await sleep(50)
    try {
      await ctx.apsisGroupChat.refreshPersistedGroups()
      expect(ctx.apsisGroupChat.getGroup(sid)?.groupId).toBe('grp_r2_p101')

      writeProbeMode = 'eio'
      await expect(ctx.apsisGroupChat.deleteGroupSession(sid)).rejects.toMatchObject({
        code: 'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
        statusCode: 503,
      })
      expect(existsSync(fakeFilePath)).toBe(true)

      writeProbeMode = 'eacces'
      await expect(ctx.apsisGroupChat.deleteGroupSession(sid)).rejects.toMatchObject({
        code: 'APSIS_GROUP_PERSISTENCE_UNAVAILABLE',
        statusCode: 503,
      })
      expect(existsSync(fakeFilePath)).toBe(true)

      // ENOENT on write probe is still treated as absent writer and allows physical cleanup
      writeProbeMode = 'enoent'
      const delRes = await ctx.apsisGroupChat.deleteGroupSession(sid)
      expect(delRes.deleted).toBe(true)
      expect(existsSync(fakeFilePath)).toBe(false)
    } finally {
      await ctx.fiber.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('R2-P1-04: unloading SessionStore mid-createGroupSession does not throw TypeError during cleanupUncommittedPersistedArtifact', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apsis-group-r2-p104-'))
    const dshHome = join(root, 'dsh-home')
    mkdirSync(dshHome, { recursive: true })
    const ZERO_OFFSET = 0 as unknown as import('@deepseek-ai/dsh-agent-loop').SessionLogOffset
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const sessionsFork = ctx.plugin(SessionStore)
    await sessionsFork
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(PersistedSessionDataService)

    let hitCreate!: () => void
    let releaseCreate!: () => void
    const createPaused = new Promise<void>(r => {
      hitCreate = r
    })
    const createGate = new Promise<void>(r => {
      releaseCreate = r
    })
    const deletedIds: string[] = []

    ctx.provide('sessionPersistence' as never, {
      async list() {
        return []
      },
      async create(header: { id: SessionId }) {
        hitCreate()
        await createGate
        return {
          id: header.id,
          header,
          inheritedEventCount: ZERO_OFFSET,
          async read() {
            return { events: [] }
          },
          async append() {},
          async flush() {},
          async close() {},
        }
      },
      async delete(id: SessionId) {
        deletedIds.push(String(id))
      },
      async open() {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      },
    })
    await ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(dshHome, 'r2-p104') })
    await ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
    await sleep(50)
    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'alpha',
        displayName: 'Alpha',
        primaryModel: { provider: 'mock', model: 'm1' },
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'beta',
        displayName: 'Beta',
        primaryModel: { provider: 'mock', model: 'm1' },
      })

      const createP = ctx.apsisGroupChat.createGroupSession({
        memberAgentIds: ['alpha', 'beta'],
        title: 'SessionStore Unload Mid-Create',
      })
      await createPaused
      // Unload `SessionStore` before `sessionData.create` returns!
      await sessionsFork.dispose()
      releaseCreate()

      let caught: unknown
      try {
        await createP
      } catch (err) {
        caught = err
      }
      expect(caught).not.toBeInstanceOf(TypeError)
      expect(caught).toMatchObject({
        code: 'APSIS_GROUP_DISPOSED',
        statusCode: 503,
      })
      expect(deletedIds).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('R2-P1-05: buildGroupRecordFromEvents rejects malformed envelopes lacking non-empty groupId or valid memberAgentIds', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apsis-group-r2-p105-'))
    const dshHome = join(root, 'dsh-home')
    mkdirSync(dshHome, { recursive: true })
    const ZERO_OFFSET = 0 as unknown as import('@deepseek-ai/dsh-agent-loop').SessionLogOffset
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(PersistedSessionDataService)

    const missingGroupIdSid = 'r2-p105-missing-gid' as SessionId
    const blankGroupIdSid = 'r2-p105-blank-gid' as SessionId
    const badMembersSid = 'r2-p105-bad-members' as SessionId
    const emptyMembersSid = 'r2-p105-empty-members' as SessionId

    const makeMalformedEvents = (sid: SessionId, data: unknown) => {
      const s = createTestSession(sid, undefined, { agentPreset: 'apsis-chat' })
      appendPluginRecord(s, 'plugin:apsis-group-chat/session', data as Record<string, unknown>)
      return s.snapshotEvents()
    }
    const eventsBySid = new Map<string, readonly import('@deepseek-ai/dsh-agent-loop').SessionEvent[]>([
      [missingGroupIdSid, makeMalformedEvents(missingGroupIdSid, { title: 'No Gid', memberAgentIds: ['alpha', 'beta'] })],
      [blankGroupIdSid, makeMalformedEvents(blankGroupIdSid, { groupId: '   ', title: 'Blank Gid', memberAgentIds: ['alpha', 'beta'] })],
      [badMembersSid, makeMalformedEvents(badMembersSid, { groupId: 'grp_bad_m', title: 'Bad Members', memberAgentIds: 'alpha,beta' })],
      [emptyMembersSid, makeMalformedEvents(emptyMembersSid, { groupId: 'grp_empty_m', title: 'Empty Members', memberAgentIds: [] })],
    ])

    ctx.provide('sessionPersistence' as never, {
      async list() {
        return [...eventsBySid.keys()].map(id => ({
          header: makeMockSessionHeader(id as SessionId),
          revision: 'r1',
        }))
      },
      async open(id: SessionId) {
        const evs = eventsBySid.get(String(id))
        if (!evs) throw Object.assign(new Error('not found'), { code: 'ENOENT' })
        return {
          id,
          header: makeMockSessionHeader(id),
          inheritedEventCount: ZERO_OFFSET,
          async read() {
            return { events: evs }
          },
          async append() {},
          async flush() {},
          async close() {},
        }
      },
    })
    await ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(dshHome, 'r2-p105') })
    await ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
    await sleep(50)
    try {
      await ctx.apsisGroupChat.refreshPersistedGroups()
      expect(ctx.apsisGroupChat.listGroups()).toHaveLength(0)

      for (const badSid of eventsBySid.keys()) {
        expect(ctx.apsisGroupChat.getGroup(badSid)).toBeUndefined()
        await expect(ctx.apsisGroupChat.openGroupSession(badSid)).rejects.toMatchObject({
          code: 'APSIS_GROUP_NOT_FOUND',
          statusCode: 404,
        })
      }
    } finally {
      await ctx.fiber.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('R2-P2-01: concurrent cold index scan skips creatingSessionIds and creation rollback prevents room resurrection', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apsis-group-r2-p201-'))
    const dshHome = join(root, 'dsh-home')
    mkdirSync(dshHome, { recursive: true })
    const ZERO_OFFSET = 0 as unknown as import('@deepseek-ai/dsh-agent-loop').SessionLogOffset
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(PersistedSessionDataService)

    const storedSessions = new Map<
      string,
      {
        header: ReturnType<typeof makeMockSessionHeader>
        events: import('@deepseek-ai/dsh-agent-loop').SessionEvent[]
        revision: number
      }
    >()
    let failFlushOnce = true
    let hitDelete!: () => void
    let releaseDelete!: () => void
    const deletePaused = new Promise<void>(r => {
      hitDelete = r
    })
    const deleteGate = new Promise<void>(r => {
      releaseDelete = r
    })

    ctx.provide('sessionPersistence' as never, {
      async list() {
        return [...storedSessions.values()].map(s => ({
          header: s.header,
          revision: `r${s.revision}`,
        }))
      },
      async create(header: ReturnType<typeof makeMockSessionHeader>) {
        const sid = String(header.id)
        const entry = { header, events: [] as import('@deepseek-ai/dsh-agent-loop').SessionEvent[], revision: 1 }
        storedSessions.set(sid, entry)
        return {
          id: header.id,
          header,
          inheritedEventCount: ZERO_OFFSET,
          async read() {
            return { events: [...entry.events] }
          },
          async append(evs: readonly import('@deepseek-ai/dsh-agent-loop').SessionEvent[]) {
            entry.events.push(...evs)
            entry.revision += 1
          },
          async flush() {},
          async close() {},
        }
      },
      async open(id: SessionId) {
        const entry = storedSessions.get(String(id))
        if (!entry) throw Object.assign(new Error('not found'), { code: 'ENOENT' })
        return {
          id,
          header: entry.header,
          inheritedEventCount: ZERO_OFFSET,
          async read() {
            return { events: [...entry.events] }
          },
          async append() {},
          async flush() {},
          async close() {},
        }
      },
      async delete(id: SessionId) {
        hitDelete()
        await deleteGate
        storedSessions.delete(String(id))
      },
    })
    await ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(dshHome, 'r2-p201') })
    await ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
    await sleep(50)
    // Mirror `JsonlPersistence`'s live `session/event` sink so appended events land in `storedSessions`
    const unsubPersistSink = ctx.on('session/event', (session, ev) => {
      const entry = storedSessions.get(String(session.id))
      if (entry) {
        entry.events.push(ev)
        entry.revision += 1
      }
    })
    const unsubFlushFault = ctx.on('session/flush', async () => {
      const hasEnvelopeOnDisk = [...storedSessions.values()].some(entry =>
        entry.events.some(ev => pluginRecordOf(ev)?.type === 'plugin:apsis-group-chat/session'),
      )
      // Fail the durability flush right AFTER the group envelope has been appended to storage
      // so the uncommitted envelope is visible on disk while rollback runs!
      if (failFlushOnce && hasEnvelopeOnDisk) {
        failFlushOnce = false
        throw Object.assign(new Error('simulated flush failure'), { code: 'EIO' })
      }
    })
    try {
      ctx.apsisAgentProfile.createProfile({
        agentId: 'alpha',
        displayName: 'Alpha',
        primaryModel: { provider: 'mock', model: 'm1' },
      })
      ctx.apsisAgentProfile.createProfile({
        agentId: 'beta',
        displayName: 'Beta',
        primaryModel: { provider: 'mock', model: 'm1' },
      })

      const createP = ctx.apsisGroupChat.createGroupSession({
        memberAgentIds: ['alpha', 'beta'],
        title: 'Rollback Race Room',
      })

      // Pause right inside `cleanupUncommittedPersistedArtifact` -> live session is already detached,
      // uncommitted JSONL with group envelope is STILL in `storedSessions`!
      await deletePaused
      expect(storedSessions.size).toBe(1)

      // Run a concurrent cold index scan during rollback!
      await ctx.apsisGroupChat.refreshPersistedGroups()
      // Scan MUST skip the `creatingSessionIds` room and NOT index it!
      expect(ctx.apsisGroupChat.listGroups()).toHaveLength(0)

      // Finish rollback cleanup
      releaseDelete()
      await expect(createP).rejects.toThrow(/simulated flush failure/)
      expect(storedSessions.size).toBe(0)
      expect(ctx.apsisGroupChat.listGroups()).toHaveLength(0)
    } finally {
      unsubFlushFault()
      unsubPersistSink()
      await ctx.fiber.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('R2-P2-04: openGroupSession evicts stale cached room index and notifies subscribers when SID is side or subagent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apsis-group-r2-p204-'))
    const dshHome = join(root, 'dsh-home')
    mkdirSync(dshHome, { recursive: true })
    const ZERO_OFFSET = 0 as unknown as import('@deepseek-ai/dsh-agent-loop').SessionLogOffset
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(PersistedSessionDataService)

    const sideSid = 'r2-p204-side-sid' as SessionId
    const subagentWriteSid = 'r2-p204-subagent-write-sid' as SessionId

    const makeGroupEvents = (sid: SessionId, groupId: string) => {
      const s = createTestSession(sid, undefined, { agentPreset: 'apsis-chat' })
      appendPluginRecord(s, 'plugin:apsis-group-chat/session', {
        groupId,
        title: `Room ${groupId}`,
        memberAgentIds: ['alpha', 'beta'],
        maxRelayHops: 2,
        routingMode: 'mention_only',
      })
      return s.snapshotEvents()
    }

    const sideEvents = makeGroupEvents(sideSid, 'grp_r2_p204_side')
    const subEvents = makeGroupEvents(subagentWriteSid, 'grp_r2_p204_sub')
    let sideOriginOnDisk: 'foreground' | 'side' = 'foreground'
    let subWriteOriginOnDisk: 'foreground' | 'subagent' = 'foreground'

    ctx.provide('sessionPersistence' as never, {
      async list() {
        return [
          { header: makeMockSessionHeader(sideSid), revision: 'r1' },
          { header: makeMockSessionHeader(subagentWriteSid), revision: 'r1' },
        ]
      },
      async open(id: SessionId, access: 'read' | 'write') {
        const sidStr = String(id)
        if (sidStr === sideSid) {
          const header = {
            ...makeMockSessionHeader(id),
            ...(sideOriginOnDisk === 'side' ? { origin: 'side' as const } : {}),
          }
          return {
            id,
            header,
            inheritedEventCount: ZERO_OFFSET,
            async read() {
              return { events: sideEvents }
            },
            async append() {},
            async flush() {},
            async close() {},
          }
        }
        if (sidStr === subagentWriteSid) {
          // Simulate origin flipping to `subagent` right between preflight read and write-lock open!
          const useSubagent = access === 'write' && subWriteOriginOnDisk === 'subagent'
          const header = {
            ...makeMockSessionHeader(id),
            ...(useSubagent ? { origin: 'subagent' as const } : {}),
          }
          return {
            id,
            header,
            inheritedEventCount: ZERO_OFFSET,
            async read() {
              return { events: subEvents }
            },
            async append() {},
            async flush() {},
            async close() {},
          }
        }
        throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      },
    })
    await ctx.plugin(AgentProfilePlugin, { dshHomeDir: join(dshHome, 'r2-p204') })
    await ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
    await sleep(50)
    try {
      await ctx.apsisGroupChat.refreshPersistedGroups()
      expect(ctx.apsisGroupChat.listGroups().map(g => g.sessionId).sort()).toEqual([
        sideSid,
        subagentWriteSid,
      ])

      let changeCount = 0
      const unsub = ctx.apsisGroupChat.subscribe(() => {
        changeCount += 1
      })

      // 5a) Preflight read discovers `origin: 'side'` -> 404, stale index evicted, change emitted
      sideOriginOnDisk = 'side'
      await expect(ctx.apsisGroupChat.openGroupSession(sideSid)).rejects.toMatchObject({
        code: 'APSIS_GROUP_NOT_FOUND',
        statusCode: 404,
      })
      expect(ctx.apsisGroupChat.getGroup(sideSid)).toBeUndefined()
      expect(ctx.apsisGroupChat.listGroups().map(g => g.sessionId)).toEqual([subagentWriteSid])
      expect(changeCount).toBeGreaterThanOrEqual(1)

      // 5b) Write-lock open discovers `origin: 'subagent'` -> 404, stale index evicted, change emitted
      const changesBeforeSub = changeCount
      subWriteOriginOnDisk = 'subagent'
      await expect(ctx.apsisGroupChat.openGroupSession(subagentWriteSid)).rejects.toMatchObject({
        code: 'APSIS_GROUP_NOT_FOUND',
        statusCode: 404,
      })
      expect(ctx.apsisGroupChat.getGroup(subagentWriteSid)).toBeUndefined()
      expect(ctx.apsisGroupChat.listGroups()).toHaveLength(0)
      expect(changeCount).toBeGreaterThan(changesBeforeSub)

      unsub()
    } finally {
      await ctx.fiber.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('DSH 0.3.0 CUA compatibility: GroupSessionAgent.ctx exposes optional tools & systemPrompt to agent/created listeners on create and cold open', async () => {
    const { createScope } = await import('@deepseek-ai/dsh-scope')
    const root = mkdtempSync(join(tmpdir(), 'apsis-group-cua-compat-'))
    const dshHome = join(root, 'dsh-home')
    mkdirSync(dshHome, { recursive: true })
    const sessionsDir = join(root, 'sessions')
    mkdirSync(sessionsDir, { recursive: true })

    const bootStack = async () => {
      const ctx = new Context()
      await ctx.plugin(FsLocal)
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
      await ctx.plugin(JsonlPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(Projections)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop, {})
      await ctx.plugin(AgentProfilePlugin, { dshHomeDir: dshHome })

      // Mirror `@deepseek-ai/dsh-cua`'s `agent/created` listener: create a child scope under
      // `agent.ctx` and touch `scope.ctx.tools` & `scope.ctx.systemPrompt` directly (Cordis 4.2.1
      // throws `cannot get property "tools" without inject` if `agent.ctx` omits them).
      let listenerMounted = false
      let registeredCount = 0
      let cleanedCount = 0
      const listenerErrors: unknown[] = []
      await ctx.inject(['tools', 'agents', 'systemPrompt'], base => {
        listenerMounted = true
        base.on('agent/created', ({ agent }) => {
          try {
            const scope = createScope(agent.ctx, agent)
            const removeTool = scope.ctx.tools.register({
              name: 'mock_cua_compat_probe',
              description: 'Simulated CUA tool registration on agent/created',
              parameters: { type: 'object', properties: {} },
              output: {
                schema: { type: 'object', properties: {} },
                render: () => 'ok',
              },
              async execute() {
                return {}
              },
            })
            const removePrompt = scope.ctx.systemPrompt.section({
              name: 'mock_cua_compat_prompt',
              order: 500,
              text: () => 'mock cua guidance',
            })
            registeredCount += 1
            scope.ctx.effect(() => () => {
              removePrompt()
              removeTool()
              cleanedCount += 1
            })
          } catch (err) {
            listenerErrors.push(err)
            throw err
          }
        })
      })

      await ctx.plugin(GroupChatPlugin, { defaultRoutingMode: 'mention_only' })
      await sleep(50)
      expect(listenerMounted).toBe(true)
      return {
        ctx,
        getCounts: () => ({ registeredCount, cleanedCount, listenerErrors }),
      }
    }

    // 1. Fresh room creation with CUA-like `agent/created` listener active
    const first = await bootStack()
    let createdSid: string
    try {
      first.ctx.apsisAgentProfile.createProfile({
        agentId: 'alpha',
        displayName: 'Alpha',
        bio: 'Member A',
        initialPersonaContent: 'Test persona A',
      })
      first.ctx.apsisAgentProfile.createProfile({
        agentId: 'beta',
        displayName: 'Beta',
        bio: 'Member B',
        initialPersonaContent: 'Test persona B',
      })
      const created = await first.ctx.apsisGroupChat.createGroupSession({
        title: 'CUA Compat Group',
        memberAgentIds: ['alpha', 'beta'],
      })
      createdSid = created.sessionId
      expect(created.state).toBe('loaded')
      await waitUntil(
        () => first.getCounts().registeredCount === 1 || first.getCounts().listenerErrors.length > 0,
        'createGroupSession agent/created registration',
      )
      expect(first.getCounts().listenerErrors).toEqual([])
      expect(first.getCounts().registeredCount).toBe(1)
    } finally {
      await first.ctx.fiber.dispose()
    }
    expect(first.getCounts().cleanedCount).toBe(1)

    // 2. Cold restart & reopen persisted room with the same CUA-like listener active
    const second = await bootStack()
    try {
      await second.ctx.apsisGroupChat.refreshPersistedGroups()
      const reopened = await second.ctx.apsisGroupChat.openGroupSession(createdSid!)
      expect(reopened.sessionId).toBe(createdSid!)
      expect(reopened.title).toBe('CUA Compat Group')
      expect(reopened.state).toBe('loaded')
      expect(second.getCounts().listenerErrors).toEqual([])
      expect(second.getCounts().registeredCount).toBe(1)
    } finally {
      await second.ctx.fiber.dispose()
      rmSync(root, { recursive: true, force: true })
    }
    expect(second.getCounts().cleanedCount).toBe(1)
  })
})
