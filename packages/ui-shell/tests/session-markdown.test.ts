import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import {
  APSIS_SESSION_MARKDOWN_ROUTE_PATH,
  extractBoundAgentIdFromEvents,
  formatApsisSessionMarkdown,
  mountSessionMarkdownWebRoute,
  resolveSessionAssistantName,
} from '../src/session-markdown.js'

function createMockWebServer() {
  const routes = new Map<
    string,
    (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
  >()

  const webServer = {
    register(route: {
      readonly kind: string
      readonly path: string
      readonly handler?: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
    }) {
      if (route.handler) routes.set(route.path, route.handler)
      return () => {
        routes.delete(route.path)
      }
    },
  } as unknown as WebServer

  async function invoke(
    pathAndQuery: string,
    options?: { readonly method?: string; readonly headers?: Record<string, string> },
  ): Promise<{
    readonly status: number
    readonly headers: Record<string, string>
    readonly body: string
  }> {
    const pathname = pathAndQuery.split('?')[0] ?? pathAndQuery
    const handler = routes.get(pathname)
    if (!handler) {
      return { status: 404, headers: {}, body: 'Not Found' }
    }

    const req = Object.assign(new EventEmitter(), {
      method: options?.method ?? 'GET',
      url: pathAndQuery,
      headers: options?.headers ?? {},
      destroyed: false,
    }) as unknown as IncomingMessage

    let status = 200
    let headers: Record<string, string> = {}
    const chunks: Buffer[] = []
    let ended = false

    const res = {
      get writableEnded() {
        return ended
      },
      writeHead(code: number, hdrs?: Record<string, string>) {
        status = code
        if (hdrs) {
          headers = Object.fromEntries(
            Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), String(v)]),
          )
        }
        return this
      },
      end(chunk?: Buffer | string) {
        if (chunk !== undefined) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
        }
        ended = true
        return this
      },
    } as unknown as ServerResponse

    await handler(req, res)
    return {
      status,
      headers,
      body: Buffer.concat(chunks).toString('utf8'),
    }
  }

  return { webServer, routes, invoke }
}

describe('Step 5E-1a — W-18 Apsis clean readable Markdown exporter', () => {
  it('formats Chinese transcripts with clean turn headings, one-line tool summary, multimodal notes, and zero raw tool dumps or local paths', () => {
    const events = [
      { seq: 1, type: 'session/title', data: { title: '图片可见性确认' } },
      { seq: 2, type: 'turn/start', data: {} },
      {
        seq: 3,
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          source: { kind: 'apsis:memory-recall' },
          content: [{ type: 'text', text: '[INTERNAL MEMORY PROMPT — MUST NOT APPEAR]' }],
        },
      },
      {
        seq: 3.1,
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          source: { kind: 'apsis:btw-context', form: 'notice', summary: 'Side question branch (/btw)' },
          content: [{ type: 'text', text: '<apsis-btw-branch>MUST NOT APPEAR</apsis-btw-branch>' }],
        },
      },
      {
        seq: 3.2,
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          source: { kind: 'apsis:btw-promoted', form: 'notice', summary: 'Promoted to standalone session' },
          content: [{ type: 'text', text: '<apsis-btw-promoted>MUST NOT APPEAR</apsis-btw-promoted>' }],
        },
      },
      {
        seq: 4,
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          source: { kind: 'user' },
          content: [
            {
              type: 'image',
              attachment: {
                attachmentId: 'sha256:img1',
                name: 'screenshot.png',
                mediaType: 'image/png',
                width: 330,
                height: 244,
                bytes: 42000,
              },
            },
            {
              type: 'file',
              attachment: {
                attachmentId: 'sha256:aud1',
                name: 'voice-memo.mp3',
                mediaType: 'audio/mpeg',
                durationSec: 15,
              },
            },
            {
              type: 'file',
              attachment: {
                attachmentId: 'sha256:vid1',
                name: 'clip.mp4',
                mediaType: 'video/mp4',
                width: 1280,
                height: 720,
                durationSec: 65,
              },
            },
            {
              type: 'file',
              attachment: {
                attachmentId: 'sha256:pdf1',
                name: 'notes.pdf',
                mediaType: 'application/pdf',
                bytes: 49152,
              },
            },
            { type: 'text', text: '帮我看看这张图和附件里写着什么？' },
          ],
        },
      },
      {
        seq: 5,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          message: {
            content: [
              { type: 'thinking', text: 'SECRET CHAIN OF THOUGHT' },
              { type: 'text', text: '我先调一下工具检查图片。' },
              { type: 'tool-call', id: 'c1', name: 'read_image' },
            ],
          },
        },
      },
      { seq: 6, type: 'tool/call', data: { callId: 'c1', name: 'read_image', arguments: '{"path":"C:\\\\Users\\\\secret\\\\img.png"}' } },
      {
        seq: 7,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          message: {
            toolCallId: 'c1',
            content: [{ type: 'text', text: 'MASSIVE RAW BASE64 OR FILE DUMP 99999 LINES' }],
          },
        },
      },
      { seq: 8, type: 'tool/call', data: { callId: 'c2', name: 'pwsh', arguments: '{"cmd":"dir"}' } },
      { seq: 9, type: 'tool/call', data: { callId: 'c3', name: 'pwsh', arguments: '{"cmd":"git status"}' } },
      { seq: 10, type: 'tool/call', data: { callId: 'c4', name: 'skill', arguments: '{"name":"tuanzi"}' } },
      {
        seq: 11,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          message: {
            content: [
              { type: 'text', text: '看清楚了，图里是界面截图，我还顺手生成了对比图：' },
              {
                type: 'image',
                attachment: {
                  attachmentId: 'sha256:ai-img',
                  name: 'annotated.png',
                  mediaType: 'image/png',
                  width: 800,
                  height: 600,
                },
              },
            ],
          },
        },
      },
      { seq: 12, type: 'turn/end', data: {} },
    ]

    const md = formatApsisSessionMarkdown(events, {
      lang: 'zh',
      assistantName: '洛洛',
      exportedAt: new Date(2026, 11, 8, 14, 25),
    })

    expect(md).toContain('# 图片可见性确认')
    expect(md).toContain('*导出于 2026-12-08 14:25 · 伙伴：洛洛*')
    expect(md).toContain('---\n\n## 你\n\n')
    expect(md).toContain('*[图片：screenshot.png · 330×244]*')
    expect(md).toContain('*[音频：voice-memo.mp3 · 0:15]*')
    expect(md).toContain('*[视频：clip.mp4 · 1280×720 · 1:05]*')
    expect(md).toContain('*[文件：notes.pdf · 48 KB]*')
    expect(md).toContain('帮我看看这张图和附件里写着什么？')
    expect(md).toContain('## 洛洛\n\n*本轮调用了 4 次工具：read_image、pwsh ×2、skill*\n\n看清楚了，图里是界面截图，我还顺手生成了对比图：')
    expect(md).toContain('*[图片：annotated.png · 800×600]*')

    // Strictly excludes local path, internal prompts, thinking, raw tool JSON args & tool outputs
    expect(md).not.toContain('Session file:')
    expect(md).not.toContain('INTERNAL MEMORY PROMPT')
    expect(md).not.toContain('SECRET CHAIN OF THOUGHT')
    expect(md).not.toContain('MASSIVE RAW BASE64')
    expect(md).not.toContain('C:\\Users\\secret')
    expect(md).not.toContain('<details>')
    expect(md).not.toContain('> 帮我看看')
    expect(md).not.toContain('我先调一下工具检查图片。')
  })

  it('formats English transcripts, skips superseded regenerated turns, closes unfinished code fences, and falls back when aborted mid-tool-loop', () => {
    const events = [
      { seq: 1, type: 'session/title', data: { title: 'Shader Debug' } },
      { seq: 2, type: 'turn/start', data: {} },
      {
        seq: 3,
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Check this code:\n```ts\nconst x = 1' }],
        },
      },
      {
        seq: 4,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: { message: { content: [{ type: 'text', text: 'OLD SUPERSEDED DRAFT' }] } },
      },
      { seq: 5, type: 'turn/end', data: {} },
      {
        seq: 6,
        type: 'plugin:apsis-agent-profile/turn-versions',
        ignorable: true,
        data: { version: 1, replacedAt: '2026-12-08T06:00:00Z', startSeq: 4, endSeq: 4, assistantText: 'OLD SUPERSEDED DRAFT' },
      },
      { seq: 7, type: 'turn/start', data: {} },
      {
        seq: 8,
        type: 'user/message',
        surfaceOp: 'append',
        data: { source: { kind: 'apsis:regenerate-sentinel' }, content: [{ type: 'text', text: 'sentinel' }] },
      },
      { seq: 9, type: 'tool/call', data: { callId: 't1', name: 'read_file', arguments: '{}' } },
      {
        seq: 10,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: { message: { content: [{ type: 'text', text: 'REGENERATED CLEAN ANSWER' }] } },
      },
      { seq: 11, type: 'turn/end', data: {} },
      // Aborted mid-tool-loop turn with only intermediate narration
      { seq: 12, type: 'turn/start', data: {} },
      {
        seq: 13,
        type: 'user/message',
        surfaceOp: 'append',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run checks' }] },
      },
      {
        seq: 14,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          message: {
            content: [
              { type: 'text', text: 'Starting test runner now.' },
              { type: 'tool-call', id: 't2', name: 'pwsh' },
            ],
          },
        },
      },
      { seq: 15, type: 'tool/call', data: { callId: 't2', name: 'pwsh', arguments: '{}' } },
      { seq: 16, type: 'turn/end', data: {} },
    ]

    const md = formatApsisSessionMarkdown(events, {
      lang: 'en',
      assistantName: 'Liora',
      exportedAt: new Date(2026, 11, 8, 9, 5),
    })

    expect(md).toContain('# Shader Debug')
    expect(md).toContain('*Exported 2026-12-08 09:05 · Partner: Liora*')
    expect(md).toContain('## You\n\nCheck this code:\n```ts\nconst x = 1\n```')
    expect(md).not.toContain('OLD SUPERSEDED DRAFT')
    expect(md).not.toContain('sentinel')
    expect(md).toContain('## Liora\n\n*Used tool: read_file*\n\nREGENERATED CLEAN ANSWER')
    expect(md).toContain('## You\n\nRun checks\n\n## Liora\n\n*Used tool: pwsh*\n\nStarting test runner now.')
  })

  it('extracts bound agentId and resolves partner displayName cleanly', () => {
    const events = [
      { seq: 1, type: 'plugin:apsis-memory/agent-binding', ignorable: true, data: { agentId: 'fallback' } },
      { seq: 2, type: 'plugin:apsis-agent-profile/binding', ignorable: true, data: { agentId: 'liora' } },
    ]
    expect(extractBoundAgentIdFromEvents(events)).toBe('liora')

    const ctx = {
      get(key: string) {
        if (key === 'apsisAgentProfile') {
          return {
            resolveAgentIdForSession: () => 'default',
            getProfile: (id: string) =>
              id === 'liora' ? { displayName: '洛洛' } : { displayName: 'Assistant' },
          }
        }
        return undefined
      },
    }
    expect(resolveSessionAssistantName(ctx, 's_1', events, 'zh')).toBe('洛洛')
    expect(resolveSessionAssistantName(ctx, 's_2', [], 'en')).toBe('Assistant')
  })

  it('mounts authenticated GET/HEAD /api/apsis/ui-shell/session.markdown route and unregisters to 404 on dispose', async () => {
    const server = createMockWebServer()
    let rejectedStatus: number | undefined
    const readSession = vi.fn(async (sessionId: string) => {
      if (sessionId === 's_missing') {
        const err = new Error('not found') as Error & { code: string }
        err.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
        throw err
      }
      return {
        events: [
          { seq: 1, type: 'session/title', data: { title: 'Clean Route Test' } },
          { seq: 2, type: 'plugin:apsis-agent-profile/binding', ignorable: true, data: { agentId: 'liora' } },
          { seq: 3, type: 'turn/start', data: {} },
          {
            seq: 4,
            type: 'user/message',
            surfaceOp: 'append',
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Hi' }] },
          },
          {
            seq: 5,
            type: 'assistant/message',
            surfaceOp: 'append',
            data: { message: { content: [{ type: 'text', text: 'Hello!' }] } },
          },
          { seq: 6, type: 'turn/end', data: {} },
        ],
      }
    })

    const dispose = mountSessionMarkdownWebRoute({
      webServer: server.webServer,
      rejectUnauthorized: () => rejectedStatus,
      lookupContext: {
        get(key: string) {
          if (key === 'sessionQuery') return { readSession }
          if (key === 'apsisAgentProfile') {
            return {
              getProfile: (id: string) => (id === 'liora' ? { displayName: 'Liora' } : undefined),
            }
          }
          return undefined
        },
      },
      now: () => new Date(2026, 11, 8, 14, 30),
    })

    // 1. Auth rejection
    rejectedStatus = 401
    expect((await server.invoke(`${APSIS_SESSION_MARKDOWN_ROUTE_PATH}?sessionId=s_1`)).status).toBe(401)
    rejectedStatus = undefined

    // 2. Method guard & query validation
    expect(
      (await server.invoke(`${APSIS_SESSION_MARKDOWN_ROUTE_PATH}?sessionId=s_1`, { method: 'POST' })).status,
    ).toBe(405)
    expect((await server.invoke(APSIS_SESSION_MARKDOWN_ROUTE_PATH)).status).toBe(400)
    expect((await server.invoke(`${APSIS_SESSION_MARKDOWN_ROUTE_PATH}?sessionId=../evil`)).status).toBe(400)

    // 3. Not found
    expect((await server.invoke(`${APSIS_SESSION_MARKDOWN_ROUTE_PATH}?sessionId=s_missing`)).status).toBe(404)

    // 4. GET & HEAD happy paths
    const res = await server.invoke(`${APSIS_SESSION_MARKDOWN_ROUTE_PATH}?sessionId=s_1&lang=en`)
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('text/markdown; charset=utf-8')
    expect(res.body).toContain('# Clean Route Test')
    expect(res.body).toContain('*Exported 2026-12-08 14:30 · Partner: Liora*')
    expect(res.body).toContain('## You\n\nHi\n\n## Liora\n\nHello!')

    const headRes = await server.invoke(`${APSIS_SESSION_MARKDOWN_ROUTE_PATH}?sessionId=s_1&lang=zh`, {
      method: 'HEAD',
    })
    expect(headRes.status).toBe(200)
    expect(headRes.body).toBe('')

    // 5. Hot-disable dispose -> 404
    dispose()
    expect((await server.invoke(`${APSIS_SESSION_MARKDOWN_ROUTE_PATH}?sessionId=s_1`)).status).toBe(404)
  })
})
