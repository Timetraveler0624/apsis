import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import {
  APSIS_QUICK_CHAT_WORKSPACE_ROUTE_PATH,
  QUICK_CHAT_WORKSPACE_LEAF,
  QuickChatPathBoundaryError,
  ensureContainedQuickChatWorkspaceDir,
  mountQuickChatWorkspaceWebRoute,
  resolveQuickChatWorkspaceDir,
} from '../src/index.js'
import { ApsisContextFallbackRow } from '../src/client/chat/MemoryRecallNode.js'
import { ApsisWindowSillHome } from '../src/client/home/ApsisWindowSillHome.js'
import { createShellTranslator } from '../src/client/i18n.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

interface CapturedResponse {
  statusCode: number
  headers: Record<string, string>
  json: Record<string, unknown> | null
}

async function invokeHandler(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
  method = 'POST',
): Promise<CapturedResponse> {
  const req = new EventEmitter() as IncomingMessage & { method: string; destroyed: boolean }
  req.method = method
  req.destroyed = false

  let statusCode = 200
  let headers: Record<string, string> = {}
  const chunks: Buffer[] = []
  let resolveEnd: () => void = () => {}
  const ended = new Promise<void>(r => {
    resolveEnd = r
  })

  const res = {
    writableEnded: false,
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code
      headers = Object.fromEntries(
        Object.entries(hdrs ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
      )
      return res
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'))
      }
      res.writableEnded = true
      resolveEnd()
      return res
    },
  } as unknown as ServerResponse

  await handler(req, res)
  await ended
  const body = Buffer.concat(chunks).toString('utf8')
  return {
    statusCode,
    headers,
    json: body ? (JSON.parse(body) as Record<string, unknown>) : null,
  }
}

describe('quick-chat workspace route & UX-0 no-workspace / context label polish', () => {
  it('resolves quick-chat workspace strictly under DSH_HOME -> profileDir -> ~/.apsis (never ~/.dsh)', () => {
    const customDshHome = join(tmpdir(), 'apsis-test-dsh-home')
    const customProfile = join(tmpdir(), 'apsis-test-profile')

    expect(
      resolveQuickChatWorkspaceDir({
        profileDir: customProfile,
        env: { DSH_HOME: customDshHome },
      }),
    ).toBe(join(resolve(customDshHome), 'workspaces', QUICK_CHAT_WORKSPACE_LEAF))

    expect(
      resolveQuickChatWorkspaceDir({
        profileDir: customProfile,
        env: {},
      }),
    ).toBe(join(resolve(customProfile), 'workspaces', QUICK_CHAT_WORKSPACE_LEAF))

    const fallback = resolveQuickChatWorkspaceDir({ env: {} })
    expect(fallback).toContain('.apsis')
    expect(fallback).not.toContain('.dsh')
    expect(fallback.endsWith(join('workspaces', QUICK_CHAT_WORKSPACE_LEAF))).toBe(true)
  })

  it('enforces fail-closed auth, POST-only method check, and idempotent directory creation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apsis-quick-chat-route-'))
    tempDirs.push(root)

    let registeredRoute: WebRoute | null = null
    const mockWebServer = {
      register(route: WebRoute) {
        registeredRoute = route
        return () => {
          registeredRoute = null
        }
      },
    } as unknown as WebServer

    let authResult: number | undefined = 401
    const dispose = mountQuickChatWorkspaceWebRoute({
      webServer: mockWebServer,
      rejectUnauthorized: () => authResult,
      env: { DSH_HOME: root },
    })

    expect(registeredRoute).not.toBeNull()
    expect(registeredRoute!.kind).toBe('exact')
    expect(registeredRoute!.path).toBe(APSIS_QUICK_CHAT_WORKSPACE_ROUTE_PATH)
    const handler = (registeredRoute as Extract<WebRoute, { kind: 'exact' }>).handler

    // Unauthorized request must fail closed without creating the directory
    const unauth = await invokeHandler(handler, 'POST')
    expect(unauth.statusCode).toBe(401)
    expect(unauth.json?.ok).toBe(false)
    expect(existsSync(join(root, 'workspaces', QUICK_CHAT_WORKSPACE_LEAF))).toBe(false)

    // Non-POST request rejected with 405
    authResult = undefined
    const getResp = await invokeHandler(handler, 'GET')
    expect(getResp.statusCode).toBe(405)
    expect(getResp.headers.allow).toBe('POST')

    // Valid POST creates the directory and returns canonical path with no-store headers
    const ok1 = await invokeHandler(handler, 'POST')
    expect(ok1.statusCode).toBe(200)
    expect(ok1.headers['cache-control']).toBe('no-store')
    expect(ok1.headers['x-content-type-options']).toBe('nosniff')
    expect(ok1.json?.ok).toBe(true)
    const expectedPath = realpathSync(join(root, 'workspaces', QUICK_CHAT_WORKSPACE_LEAF))
    expect(ok1.json?.path).toBe(expectedPath)
    expect(existsSync(expectedPath)).toBe(true)

    // Second POST is idempotent
    const ok2 = await invokeHandler(handler, 'POST')
    expect(ok2.statusCode).toBe(200)
    expect(ok2.json?.path).toBe(expectedPath)

    dispose()
    expect(registeredRoute).toBeNull()
  })

  it('rejects symlink/junction escapes and non-directory segments with 403 (P1-01)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apsis-quick-chat-escape-'))
    const outside = mkdtempSync(join(tmpdir(), 'apsis-quick-chat-outside-'))
    tempDirs.push(root, outside)

    // Case 1: `workspaces` is a file instead of a real directory
    writeFileSync(join(root, 'workspaces'), 'not-a-dir', 'utf8')
    await expect(
      ensureContainedQuickChatWorkspaceDir({ env: { DSH_HOME: root } }),
    ).rejects.toThrow(QuickChatPathBoundaryError)

    // Case 2: `workspaces` is a junction/symlink pointing outside the profile root
    const root2 = mkdtempSync(join(tmpdir(), 'apsis-quick-chat-link-'))
    tempDirs.push(root2)
    symlinkSync(outside, join(root2, 'workspaces'), process.platform === 'win32' ? 'junction' : 'dir')

    let registeredRoute: WebRoute | null = null
    const mockWebServer = {
      register(route: WebRoute) {
        registeredRoute = route
        return () => {
          registeredRoute = null
        }
      },
    } as unknown as WebServer

    const dispose = mountQuickChatWorkspaceWebRoute({
      webServer: mockWebServer,
      rejectUnauthorized: () => undefined,
      env: { DSH_HOME: root2 },
    })
    const handler = (registeredRoute as Extract<WebRoute, { kind: 'exact' }>).handler
    const resp = await invokeHandler(handler, 'POST')
    expect(resp.statusCode).toBe(403)
    expect(resp.json?.ok).toBe(false)
    // Must NEVER create `apsis-chat` inside the outside directory
    expect(existsSync(join(outside, QUICK_CHAT_WORKSPACE_LEAF))).toBe(false)
    dispose()

    // Case 3: `workspaces` is real, but `workspaces/apsis-chat` is a junction pointing outside
    const root3 = mkdtempSync(join(tmpdir(), 'apsis-quick-chat-leaf-link-'))
    tempDirs.push(root3)
    mkdirSync(join(root3, 'workspaces'), { recursive: true })
    symlinkSync(
      outside,
      join(root3, 'workspaces', QUICK_CHAT_WORKSPACE_LEAF),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    await expect(
      ensureContainedQuickChatWorkspaceDir({ env: { DSH_HOME: root3 } }),
    ).rejects.toThrow(QuickChatPathBoundaryError)
  })

  it('renders the calm 2-choice no-workspace guide on ApsisWindowSillHome only when requested', () => {
    const tZh = createShellTranslator('zh')
    const htmlGuide = renderToStaticMarkup(
      createElement(ApsisWindowSillHome, {
        variant: 'framed',
        characters: [],
        noWorkspaceEmptyState: true,
        onQuickStartChat: () => {},
        onPickWorkspaceFolder: () => {},
        t: tZh,
      }),
    )
    expect(htmlGuide).toContain('data-apsis-empty-workspace-guide="true"')
    expect(htmlGuide).toContain('data-apsis-quick-start-chat="true"')
    expect(htmlGuide).toContain('data-apsis-pick-workspace="true"')
    expect(htmlGuide).toContain('直接开始对话')
    expect(htmlGuide).toContain('选择文件夹')

    const htmlNormal = renderToStaticMarkup(
      createElement(ApsisWindowSillHome, {
        variant: 'framed',
        characters: [],
        noWorkspaceEmptyState: false,
        t: tZh,
      }),
    )
    expect(htmlNormal).not.toContain('data-apsis-empty-workspace-guide="true"')
  })

  it('humanizes raw technical context identifiers in ApsisContextFallbackRow while preserving custom labels', () => {
    const tZh = createShellTranslator('zh')
    const tEn = createShellTranslator('en')

    const zhTimeHtml = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          source: { kind: 'time-context', form: 'snapshot' },
          content: [{ type: 'text', text: '2026-12-14' }],
        },
        t: tZh,
      }),
    )
    expect(zhTimeHtml).toContain('时间上下文')

    const zhRuntimeHtml = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          source: { kind: 'runtime-context', form: 'snapshot' },
          content: [{ type: 'text', text: 'node 24' }],
        },
        t: tZh,
      }),
    )
    expect(zhRuntimeHtml).toContain('运行环境')

    const enRuntimeHtml = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          source: { kind: 'runtime-context', form: 'snapshot' },
          content: [{ type: 'text', text: 'node 24' }],
        },
        t: tEn,
      }),
    )
    expect(enRuntimeHtml).toContain('Runtime context')

    const customHtml = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        data: {
          source: { kind: 'my-custom-context', form: 'snapshot' },
          content: [{ type: 'text', text: 'hello' }],
        },
        t: tZh,
      }),
    )
    expect(customHtml).toContain('my-custom-context')

    const snapshotHtml = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        defaultOpen: true,
        data: {
          source: {
            kind: 'time-context',
            form: 'snapshot',
            sections: [{ name: 'time-context', text: '2026-12-14T23:30+08:00' }],
          },
        },
        t: tZh,
      }),
    )
    expect(snapshotHtml).toContain('时间上下文')
    expect(snapshotHtml).not.toContain('>time-context<')

    const cwdSnapshotHtml = renderToStaticMarkup(
      createElement(ApsisContextFallbackRow, {
        defaultOpen: true,
        data: {
          source: {
            kind: 'runtime-context',
            form: 'snapshot',
            sections: [{ name: 'working-directory:current', text: 'D:\\downloads' }],
          },
        },
        t: tZh,
      }),
    )
    expect(cwdSnapshotHtml).toContain('当前工作目录')
    expect(cwdSnapshotHtml).not.toContain('working-directory:current')
  })
})
