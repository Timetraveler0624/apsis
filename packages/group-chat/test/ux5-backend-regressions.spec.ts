import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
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

import { Context } from '@deepseek-ai/cordis'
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
import {
  SessionStore,
  appendPluginRecord,
  pluginRecordOf,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import CoreInfraPlugin from '@apsis-ai/core-infra'
import AgentProfilePlugin from '@apsis-ai/agent-profile'
import MemoryPlugin from '@apsis-ai/memory'
import GroupChatPlugin, {
  GROUP_CHAT_ACTIONS_PATH,
  GROUP_CHAT_SNAPSHOT_PATH,
  GROUP_CHAT_STREAM_PATH,
  MAX_SEND_MESSAGE_BODY_BYTES,
  formatCompactionTimelineText,
  formatErrorMessage,
  formatRecallBadgeSummary,
  type GroupRoomStreamEvent,
} from '../src/index.js'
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
const NativeToolExecutor = await imp(baseReq.resolve('@deepseek-ai/dsh-tool-executor-native'))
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
    await ctx.plugin(Projections)
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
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

      const room = ctx.apsisGroupChat.createGroupSession({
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

      const room = ctx.apsisGroupChat.createGroupSession({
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
      await ctx.plugin(Projections)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolExecutor)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop, { agents: [] })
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

      const room = host1.ctx.apsisGroupChat.createGroupSession({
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
      const coldRoom = host1.ctx.apsisGroupChat.createGroupSession({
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
      await ctx.plugin(Projections)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolExecutor)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop, { agents: [] })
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
      const room = ctx1.apsisGroupChat.createGroupSession({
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

      const room = ctx.apsisGroupChat.createGroupSession({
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

      const room = ctx.apsisGroupChat.createGroupSession({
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
      const noBioRoom = ctx.apsisGroupChat.createGroupSession({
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
      const brokenChainRoom = ctx.apsisGroupChat.createGroupSession({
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
      const prunedRoom = ctx.apsisGroupChat.createGroupSession({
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

      const room = ctx.apsisGroupChat.createGroupSession({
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
      await ctx.plugin(Projections)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolExecutor)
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

      const deletingInitRoom = ctx1.apsisGroupChat.createGroupSession({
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
      const brakeRoom = ctx1.apsisGroupChat.createGroupSession({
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
      const coldSeed = ctx1.apsisGroupChat.createGroupSession({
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
      await ctx.plugin(Projections)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolExecutor)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop, { agents: [] })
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
      const room = ctx1.apsisGroupChat.createGroupSession({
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
      await ctx.plugin(Projections)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolExecutor)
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
      const room = ctx1.apsisGroupChat.createGroupSession({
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

      const slowRoom = ctx2.apsisGroupChat.createGroupSession({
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
      const room = ctx.apsisGroupChat.createGroupSession({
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
      const room1 = ctx.apsisGroupChat.createGroupSession({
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
      const room2 = ctx.apsisGroupChat.createGroupSession({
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
      const room3 = ctx.apsisGroupChat.createGroupSession({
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
      const r1 = ctxSeed.apsisGroupChat.createGroupSession({
        title: 'Cold Vision Probe Room',
        memberAgentIds: ['liora', 'clair'],
      })
      coldVisionSid = r1.sessionId
      await ctxSeed.apsisGroupChat.sendGroupMessage(coldVisionSid, '@liora seed 1')

      const r2 = ctxSeed.apsisGroupChat.createGroupSession({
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
        ctxUnmount.apsisGroupChat.createGroupSession({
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
      const room = ctx.apsisGroupChat.createGroupSession({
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
      const corruptRoom = ctx.apsisGroupChat.createGroupSession({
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

      const room = ctx.apsisGroupChat.createGroupSession({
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
      const r = ctxSeed.apsisGroupChat.createGroupSession({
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

      const memRoom = ctxMem.apsisGroupChat.createGroupSession({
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
      const r1 = ctx.apsisGroupChat.createGroupSession({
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
      const r2 = ctx.apsisGroupChat.createGroupSession({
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
      const r3 = ctx.apsisGroupChat.createGroupSession({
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
})
