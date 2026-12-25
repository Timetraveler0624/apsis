import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as BrowserPlugin from '../src/index.js'
import { BROWSER_API_PATHS, BROWSER_LOCALE_NS, Config, mountBrowserWebRoutes } from '../src/index.js'
import * as BrowserToolsPlugin from '../src/tools.js'
import { createBrowserToolDefinition } from '../src/tools.js'
import type { BrowserServiceApi, BrowserToolExecutionContext } from '../src/types.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'apsis-browser-plugin-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      // Ignore Windows cleanup race
    }
  }
})

function createMockWebServer(port = 3180) {
  const routes: WebRoute[] = []
  const webServer = {
    port,
    getOrigin: () => `http://127.0.0.1:${String(port)}`,
    register(route: WebRoute) {
      routes.push(route)
      return () => {
        const idx = routes.indexOf(route)
        if (idx >= 0) routes.splice(idx, 1)
      }
    },
  } as unknown as WebServer

  const dispatch = async (options: {
    readonly method: string
    readonly url: string
    readonly headers?: Record<string, string>
    readonly body?: string
    readonly closeStreamAfterFirstChunk?: boolean
  }): Promise<{ readonly status: number; readonly body: string; readonly json?: Record<string, unknown> }> => {
    const pathname = new URL(options.url, 'http://127.0.0.1').pathname
    const matched = routes.find(r => r.kind === 'exact' && pathname === r.path)
    if (!matched) {
      return { status: 404, body: '{"error":"Not found"}', json: { error: 'Not found' } }
    }

    const req = Object.assign(new EventEmitter(), {
      method: options.method,
      url: options.url,
      headers: options.headers ?? {},
      socket: { remoteAddress: '127.0.0.1', destroyed: false },
    }) as unknown as IncomingMessage

    let statusCode = 200
    let rawBody = ''
    let resolveDone: () => void = () => {}
    const donePromise = new Promise<void>(r => {
      resolveDone = r
    })

    const resEmitter = new EventEmitter()
    const res = Object.assign(resEmitter, {
      statusCode: 200,
      writableEnded: false,
      destroyed: false,
      writeHead(code: number) {
        statusCode = code
        return res
      },
      setHeader() {
        return res
      },
      flushHeaders() {
        return res
      },
      write(chunk: string | Buffer) {
        rawBody += String(chunk)
        if (options.closeStreamAfterFirstChunk) {
          ;(req as unknown as EventEmitter).emit('close')
          res.writableEnded = true
          resolveDone()
        }
        return true
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) rawBody += String(chunk)
        res.writableEnded = true
        resolveDone()
        return res
      },
    }) as unknown as ServerResponse

    const handlerPromise = Promise.resolve(matched.handler(req, res))
    queueMicrotask(() => {
      if (options.body !== undefined) {
        ;(req as unknown as EventEmitter).emit('data', Buffer.from(options.body, 'utf8'))
      }
      ;(req as unknown as EventEmitter).emit('end')
    })

    await Promise.all([handlerPromise, donePromise])
    let parsedJson: Record<string, unknown> | undefined
    if (rawBody.trim().startsWith('{')) {
      try {
        parsedJson = JSON.parse(rawBody) as Record<string, unknown>
      } catch {
        // SSE or non-JSON
      }
    }
    return { status: statusCode, body: rawBody, ...(parsedJson ? { json: parsedJson } : {}) }
  }

  return { webServer, routes, dispatch }
}

describe('@apsis-ai/browser Cordis plugin, fail-closed routes & compact preset tool', () => {
  it('declares exact 7 visible Config fields with apsisUi i18nKey parity', () => {
    const dict = (
      Config as unknown as {
        dict: Record<string, { meta?: { hidden?: boolean; apsisUi?: { i18nKey?: string; group?: string } } }>
      }
    ).dict

    const visibleKeys = Object.entries(dict)
      .filter(([, node]) => !node.meta?.hidden)
      .map(([k]) => k)

    expect(visibleKeys.sort()).toEqual([
      'customCdpUrl',
      'defaultHeadless',
      'enabled',
      'executablePath',
      'idleTimeoutMinutes',
      'viewportHeight',
      'viewportWidth',
    ])

    for (const field of visibleKeys) {
      expect(dict[field]?.meta?.apsisUi?.group).toBe('browser')
      expect(dict[field]?.meta?.apsisUi?.i18nKey).toBe(`${BROWSER_LOCALE_NS}.fields.${field}`)
    }
  })

  it('mounts fail-closed auth-gated HTTP/SSE routes (401 unauth -> 200 auth), enforces owner-only peer admission, and reacts to volatile enabled updates', async () => {
    const homeDir = makeTempDir()
    const ctx = new Context()
    const { webServer, routes, dispatch } = createMockWebServer(3180)
    let authMode: 'unauth' | 'guest' | 'owner' = 'unauth'
    let enabledFlag = true
    const peerController = new AbortController()

    ctx.provide('webServer' as never, webServer as never)
    ctx.provide('connection' as never, {
      admit: () => {
        if (authMode === 'unauth') return { rejection: 401 }
        if (authMode === 'guest') {
          return { peer: { signal: peerController.signal, principal: { kind: 'guest' } } }
        }
        return { peer: { signal: peerController.signal, principal: { kind: 'owner' } } }
      },
    } as never)

    const fork = ctx.plugin(child => {
      BrowserPlugin.apply(child, {
        dshHome: homeDir,
        enabled: { get: () => enabledFlag } as never,
      })
    })
    try {
      await new Promise(r => setTimeout(r, 25))
      expect(ctx.apsisBrowser).toBeDefined()
      expect(ctx.apsisBrowser.getSnapshot().status).toBe('idle')
      expect(routes).toHaveLength(4)

      // All 4 routes fail closed with 401 when unauthenticated
      for (const routeCheck of [
        { method: 'GET', url: BROWSER_API_PATHS.snapshot },
        { method: 'GET', url: BROWSER_API_PATHS.frame },
        { method: 'GET', url: BROWSER_API_PATHS.stream },
        {
          method: 'POST',
          url: BROWSER_API_PATHS.actions,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'close' }),
        },
      ]) {
        const res = await dispatch(routeCheck)
        expect(res.status, `unauth ${routeCheck.url} must return 401`).toBe(401)
      }

      // Non-owner peer gets 403
      authMode = 'guest'
      expect((await dispatch({ method: 'GET', url: BROWSER_API_PATHS.snapshot })).status).toBe(403)

      // Owner requests succeed
      authMode = 'owner'
      const snapRes = await dispatch({ method: 'GET', url: BROWSER_API_PATHS.snapshot })
      expect(snapRes.status).toBe(200)
      expect(snapRes.json?.status).toBe('idle')

      const frameRes = await dispatch({ method: 'GET', url: BROWSER_API_PATHS.frame })
      expect(frameRes.status).toBe(204)

      // Wrong content-type -> 415; unknown action -> 400; valid close -> 200
      expect(
        (await dispatch({ method: 'POST', url: BROWSER_API_PATHS.actions, body: '{}' })).status,
      ).toBe(415)
      expect(
        (
          await dispatch({
            method: 'POST',
            url: BROWSER_API_PATHS.actions,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'bogus' }),
          })
        ).status,
      ).toBe(400)
      const closeRes = await dispatch({
        method: 'POST',
        url: BROWSER_API_PATHS.actions,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'close' }),
      })
      expect(closeRes.status).toBe(200)
      expect(closeRes.json?.ok).toBe(true)

      // SSE stream delivers initial snapshot envelope and unsubscribes on close
      const streamRes = await dispatch({
        method: 'GET',
        url: BROWSER_API_PATHS.stream,
        closeStreamAfterFirstChunk: true,
      })
      expect(streamRes.status).toBe(200)
      expect(streamRes.body).toContain('"type":"snapshot"')
      expect(streamRes.body).toContain('"status":"idle"')

      // Volatile `enabled: false` triggers immediate snapshot update & blocks tool launch
      enabledFlag = false
      ctx.emit('loader/volatile-update' as never)
      expect(ctx.apsisBrowser.getSnapshot().enabled).toBe(false)
      const disabledCall = await ctx.apsisBrowser.executeToolAction({
        action: 'open',
        url: 'https://example.com',
      })
      expect(disabledCall.ok).toBe(false)
      expect(disabledCall.error).toMatch(/disabled/i)
      enabledFlag = true
      ctx.emit('loader/volatile-update' as never)

      // Apsis loopback port (3180 from mock webServer) is dynamically blocked!
      const blockedSelf = await ctx.apsisBrowser.executeToolAction({
        action: 'open',
        url: 'http://127.0.0.1:3180/api/apsis/browser/snapshot',
      })
      expect(blockedSelf.ok).toBe(false)
      expect(blockedSelf.error).toMatch(/3180/)
    } finally {
      await fork.dispose()
      expect(routes).toHaveLength(0)
      await ctx.fiber.dispose()
    }
  })

  it('terminates active SSE stream immediately on revoked peer.signal abort and coalesces frames under socket backpressure', () => {
    const { webServer, routes } = createMockWebServer(3181)
    let streamListener: ((ev: { type: 'snapshot'; data: unknown } | { type: 'frame'; data: unknown }) => void) | null = null
    let unsubCount = 0

    const fakeService = {
      getSnapshot: () => ({ status: 'running', enabled: true }),
      getLatestFrame: () => null,
      subscribeStream: (fn: (ev: { type: 'snapshot'; data: unknown } | { type: 'frame'; data: unknown }) => void) => {
        streamListener = fn
        fn({ type: 'snapshot', data: { status: 'running', enabled: true } })
        return () => {
          unsubCount += 1
          streamListener = null
        }
      },
      executeUiAction: async () => ({ ok: true }),
      executeToolAction: async () => ({ ok: true }),
      testRemoteCdp: async () => ({ ok: true }),
      closeBrowser: async () => {},
    } as unknown as BrowserServiceApi

    const peerAbort = new AbortController()
    const bridge = mountBrowserWebRoutes({
      webServer,
      service: fakeService,
      admitRequest: () => ({
        ok: true,
        peer: { signal: peerAbort.signal, principal: { kind: 'owner' } },
      }),
    })

    try {
      const streamRoute = routes.find(r => r.path === BROWSER_API_PATHS.stream)!
      expect(streamRoute).toBeDefined()

      // 1. Backpressure coalescing test: return false on write -> drop intermediate frames -> flush ONLY newest on drain
      const chunks: string[] = []
      let returnFalseOnWrite = true
      const req1 = Object.assign(new EventEmitter(), {
        method: 'GET',
        url: BROWSER_API_PATHS.stream,
        headers: {},
        socket: { destroyed: false },
      }) as unknown as IncomingMessage
      const res1Emitter = new EventEmitter()
      const res1 = Object.assign(res1Emitter, {
        writableEnded: false,
        destroyed: false,
        writeHead: () => res1,
        flushHeaders: () => res1,
        write: (c: string | Buffer) => {
          chunks.push(String(c))
          return !returnFalseOnWrite
        },
        end: () => {
          res1.writableEnded = true
          return res1
        },
      }) as unknown as ServerResponse

      void streamRoute.handler(req1, res1)
      expect(chunks).toHaveLength(1) // Initial snapshot returned false -> now draining!

      // Emit 3 frames while draining: seq 1 & seq 2 MUST be coalesced away, leaving ONLY seq 3!
      streamListener?.({ type: 'frame', data: { seq: 1, data: 'f1' } })
      streamListener?.({ type: 'frame', data: { seq: 2, data: 'f2' } })
      streamListener?.({ type: 'frame', data: { seq: 3, data: 'f3' } })
      expect(chunks).toHaveLength(1) // Still paused awaiting drain

      // Socket drains -> flushes ONLY seq 3!
      returnFalseOnWrite = false
      res1Emitter.emit('drain')
      expect(chunks).toHaveLength(2)
      expect(chunks[1]).toContain('"seq":3')
      expect(chunks.join('')).not.toContain('"seq":1')
      expect(chunks.join('')).not.toContain('"seq":2')

      // 2. Peer revocation test: aborting peer.signal immediately ends SSE response and unsubscribes!
      expect(unsubCount).toBe(0)
      expect(res1.writableEnded).toBe(false)
      peerAbort.abort()
      expect(unsubCount).toBe(1)
      expect(res1.writableEnded).toBe(true)
    } finally {
      bridge.dispose()
    }
  })

  it('keeps @apsis-ai/browser/tools loosely coupled, unregisters the tool on volatile disable and re-registers on enable, forwards workspace/session context, and attaches native screenshot image without Base64 text bloat', async () => {
    const tempDir = makeTempDir('apsis-browser-tools-')
    const shotFile = join(tempDir, 'shot-1.jpg')
    const shotBytes = Buffer.from('fake-jpeg-binary')
    writeFileSync(shotFile, shotBytes)

    const ctx = new Context()
    let browserEnabled = true
    const registeredTools = new Map<
      string,
      {
        readonly def: ReturnType<typeof createBrowserToolDefinition>
      }
    >()
    const registerArgCounts: number[] = []

    ctx.provide('tools' as never, {
      register(tool: ReturnType<typeof createBrowserToolDefinition>, ...rest: unknown[]) {
        registerArgCounts.push(1 + rest.length)
        if (registeredTools.has(tool.name)) throw new Error(`duplicate tool ${tool.name}`)
        registeredTools.set(tool.name, { def: tool })
        return () => registeredTools.delete(tool.name)
      },
    } as never)

    // Provide mock workingDirectory, fs, attachments, and llm services
    let modelModalities: readonly string[] = ['text', 'image']
    const saveImagesSpy = vi.fn(async (inputs: readonly { data: Uint8Array; mediaType: string; name?: string }[]) =>
      inputs.map(inp => ({
        attachmentId: 'att-shot-1',
        mediaType: inp.mediaType as 'image/jpeg',
        bytes: inp.data.byteLength,
        width: 1280,
        height: 800,
      })),
    )
    ctx.provide('workingDirectory' as never, {
      get: () => join(tempDir, 'sub'),
    } as never)
    ctx.provide('fs' as never, {
      resolve: async (raw: string, opts: { cwd: string }) => ({ displayPath: raw, resolved: join(opts.cwd, raw) }),
      stat: async () => ({ type: 'file' }),
      readByteRange: async () => new Uint8Array([1]),
      processPath: (t: { resolved: string }) => t.resolved,
    } as never)
    ctx.provide('attachments' as never, {
      saveImages: saveImagesSpy,
    } as never)
    ctx.provide('llm' as never, {
      resolveModelInfo: async () => ({ inputModalities: modelModalities }),
    } as never)

    // 1. Mount @apsis-ai/browser/tools WITHOUT apsisBrowser -> MUST NOT throw, MUST register 0 tools!
    const toolsFork = ctx.plugin(BrowserToolsPlugin)
    await new Promise(r => setTimeout(r, 20))
    expect(registeredTools.size).toBe(0)

    // 2. Provide apsisBrowser dynamically -> `browser` tool registers immediately (no `when` option in DSH 0.3.0)
    const capturedExecContexts: Array<BrowserToolExecutionContext | undefined> = []
    const executeSpy = vi.fn(async (input, _signal, execContext?: BrowserToolExecutionContext) => {
      capturedExecContexts.push(execContext)
      if (input.action === 'screenshot') {
        return {
          ok: true,
          action: 'screenshot' as const,
          url: 'https://example.com',
          title: 'Example',
          tabCount: 1,
          mode: 'headless' as const,
          summary: `Captured JPEG screenshot (${String(shotBytes.byteLength)} bytes) saved to ${shotFile}.`,
          screenshotPath: shotFile,
          screenshotMime: 'image/jpeg' as const,
          screenshotBytes: shotBytes.byteLength,
        }
      }
      return {
        ok: true,
        action: input.action,
        url: input.url ?? 'about:blank',
        title: 'Stub',
        tabCount: 1,
        mode: 'headless' as const,
        summary: `Executed ${input.action}`,
      }
    })
    const enabledListeners = new Set<(enabled: boolean) => void>()
    const setBrowserEnabled = (next: boolean): void => {
      if (browserEnabled === next) return
      browserEnabled = next
      for (const listener of enabledListeners) listener(next)
    }
    const fakeService = {
      getSnapshot: () => ({ enabled: browserEnabled }),
      subscribeEnabled: (listener: (enabled: boolean) => void) => {
        enabledListeners.add(listener)
        return () => enabledListeners.delete(listener)
      },
      executeToolAction: executeSpy,
    } as unknown as BrowserServiceApi

    const browserFork = ctx.plugin(child => {
      child.provide('apsisBrowser' as never, fakeService as never)
    })

    try {
      await new Promise(r => setTimeout(r, 20))
      expect(registeredTools.size).toBe(1)
      expect(registerArgCounts.every(n => n === 1)).toBe(true)

      // Volatile disable unregisters the tool completely; re-enable registers it again exactly once.
      setBrowserEnabled(false)
      expect(registeredTools.size).toBe(0)
      setBrowserEnabled(false)
      expect(registeredTools.size).toBe(0)
      setBrowserEnabled(true)
      expect(registeredTools.size).toBe(1)
      setBrowserEnabled(true)
      expect(registeredTools.size).toBe(1)
      const entry = registeredTools.get('browser')!

      // Verify compact schema character budget (description + compiled parameters JSON <= 550 chars!)
      const def = createBrowserToolDefinition(fakeService, ctx)
      const schemaPayloadLen =
        def.description.length + JSON.stringify(def.parameters).length
      expect(schemaPayloadLen).toBeLessThanOrEqual(550)

      const mockExec = {
        signal: new AbortController().signal,
        agent: {
          id: 'agent-1',
          options: { provider: 'openai', model: 'gpt-vision' },
          session: {
            id: 'sess-42',
            header: { cwd: tempDir },
          },
        },
      }

      // Dispatch nested `params` AND verify sessionId + workingDirectory + workspaceRoot + resolveReadableFile forwarded!
      const resNestedRaw = await entry.def.execute(
        { action: 'open', params: { url: 'https://example.com' } },
        mockExec as never,
      )
      expect(typeof resNestedRaw).toBe('string')
      const resNested = JSON.parse(resNestedRaw as string) as { ok: boolean; url: string }
      expect(resNested.ok).toBe(true)
      expect(resNested.url).toBe('https://example.com')

      const forwardedCtx = capturedExecContexts[0]
      expect(forwardedCtx?.sessionId).toBe('sess-42')
      expect(forwardedCtx?.workingDirectory).toBe(join(tempDir, 'sub'))
      expect(forwardedCtx?.workspaceRoot).toBe(tempDir)
      expect(typeof forwardedCtx?.resolveReadableFile).toBe('function')

      // Screenshot on multimodal model stores native image attachment & emits text + image blocks with ZERO base64 text!
      const shotVal = await entry.def.execute({ action: 'screenshot' }, mockExec as never)
      expect(typeof shotVal).toBe('object')
      expect(saveImagesSpy).toHaveBeenCalledTimes(1)
      const rendered = entry.def.output.render({ action: 'screenshot' }, shotVal as never)
      expect(rendered).toHaveLength(2)
      expect(rendered[0]?.type).toBe('text')
      expect((rendered[0] as { text: string }).text).not.toContain('screenshotBase64')
      expect((rendered[0] as { text: string }).text).toContain('screenshotPath')
      expect(rendered[1]).toMatchObject({
        type: 'image',
        attachment: { attachmentId: 'att-shot-1', mediaType: 'image/jpeg' },
      })

      // Screenshot on text-only model omits image block cleanly (no LLM multimodal crash!)
      modelModalities = ['text']
      const textOnlyShot = await entry.def.execute({ action: 'screenshot' }, mockExec as never)
      expect(typeof textOnlyShot).toBe('string')
      expect(saveImagesSpy).toHaveBeenCalledTimes(1) // Not called again

      // Disposing apsisBrowser automatically unregisters the tool without breaking toolsFork!
      await browserFork.dispose()
      await new Promise(r => setTimeout(r, 20))
      expect(registeredTools.size).toBe(0)
    } finally {
      await toolsFork.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('[P2-02] hot-toggles browser tool via apsisBrowser.subscribeEnabled when loader/volatile-update fires ONLY on the browser plugin fiber (zero global emit, zero subscribeStream screencast)', async () => {
    const homeDir = makeTempDir('apsis-browser-fiber-toggle-')
    const ctx = new Context()
    let enabledFlag = true
    let viewportWidthFlag = 1280
    let registerCalls = 0
    const registeredTools = new Map<string, ReturnType<typeof createBrowserToolDefinition>>()

    ctx.provide('tools' as never, {
      register(tool: ReturnType<typeof createBrowserToolDefinition>) {
        registerCalls += 1
        if (registeredTools.has(tool.name)) throw new Error(`duplicate tool ${tool.name}`)
        registeredTools.set(tool.name, tool)
        return () => registeredTools.delete(tool.name)
      },
    } as never)

    // Mount real BrowserPlugin and real BrowserToolsPlugin on two separate sibling fibers
    const browserFork = ctx.plugin(child => {
      BrowserPlugin.apply(child, {
        dshHome: homeDir,
        enabled: { get: () => enabledFlag } as never,
        viewportWidth: { get: () => viewportWidthFlag } as never,
      })
    })
    const toolsFork = ctx.plugin(BrowserToolsPlugin)

    // Replicate exact `@deepseek-ai/cordis-plugin-loader` fiber-scoped volatile-update dispatch
    const browserFiber = browserFork.ctx.fiber
    const emitBrowserFiberVolatileUpdate = (paths: readonly (readonly string[])[]): void => {
      const self = Object.create(browserFiber.ctx) as Record<symbol, unknown>
      self[Context.filter] = (owner: Context) => owner.fiber === browserFiber
      ;(browserFiber.ctx as unknown as { emit(thisArg: unknown, event: string, p: unknown): void }).emit(
        self,
        'loader/volatile-update',
        paths,
      )
    }

    let toolsFiberVolatileHits = 0
    const offToolsProbe = toolsFork.ctx.on('loader/volatile-update' as never, () => {
      toolsFiberVolatileHits += 1
    })

    try {
      await new Promise(r => setTimeout(r, 25))
      expect(ctx.apsisBrowser).toBeDefined()
      expect(registeredTools.size).toBe(1)
      expect(registerCalls).toBe(1)

      const subscribeStreamSpy = vi.spyOn(ctx.apsisBrowser, 'subscribeStream')
      const enabledTransitions: boolean[] = []
      const offEnabledObserver = ctx.apsisBrowser.subscribeEnabled(next => {
        enabledTransitions.push(next)
      })

      try {
        // 1. Non-enabled volatile update on browser fiber does NOT fire enabled listeners or re-register tool
        viewportWidthFlag = 1440
        emitBrowserFiberVolatileUpdate([['viewportWidth']])
        expect(enabledTransitions).toEqual([])
        expect(registeredTools.size).toBe(1)
        expect(registerCalls).toBe(1)

        // 2. Flip `enabled` -> false and emit ONLY on browserFork fiber (NOT root ctx, NOT toolsFork!)
        enabledFlag = false
        emitBrowserFiberVolatileUpdate([['enabled']])
        expect(registeredTools.size).toBe(0)
        expect(enabledTransitions).toEqual([false])

        // 3. Repeated false emit is idempotent
        emitBrowserFiberVolatileUpdate([['enabled']])
        expect(registeredTools.size).toBe(0)
        expect(enabledTransitions).toEqual([false])

        // 4. Flip `enabled` -> true and emit ONLY on browserFork fiber -> tool re-registers immediately
        enabledFlag = true
        emitBrowserFiberVolatileUpdate([['enabled']])
        expect(registeredTools.size).toBe(1)
        expect(registerCalls).toBe(2)
        expect(enabledTransitions).toEqual([false, true])

        // 5. Confirm zero leak to sibling tools fiber & zero screencast stream subscription
        expect(toolsFiberVolatileHits).toBe(0)
        expect(subscribeStreamSpy).not.toHaveBeenCalled()
      } finally {
        offEnabledObserver()
        subscribeStreamSpy.mockRestore()
      }
    } finally {
      offToolsProbe()
      await toolsFork.dispose()
      await browserFork.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('[R2-P2-06] unsubscribes enabled listener immediately when initial tool registration throws (no leaked listener on duplicate tool conflict)', async () => {
    const ctx = new Context()
    let registerAttempts = 0
    const enabledListeners = new Set<(enabled: boolean) => void>()
    let subscribeCalls = 0
    let unsubscribeCalls = 0
    let browserEnabled = true

    let capturedError: unknown
    const origRegisterError = new Error('duplicate tool browser')
    ctx.provide('tools' as never, {
      register() {
        registerAttempts += 1
        capturedError = origRegisterError
        throw origRegisterError
      },
    } as never)

    const fakeService = {
      getSnapshot: () => ({ enabled: browserEnabled }),
      subscribeEnabled: (listener: (enabled: boolean) => void) => {
        subscribeCalls += 1
        enabledListeners.add(listener)
        return () => {
          unsubscribeCalls += 1
          enabledListeners.delete(listener)
        }
      },
    } as unknown as BrowserServiceApi
    ctx.provide('apsisBrowser' as never, fakeService as never)

    const toolsFork = ctx.plugin(BrowserToolsPlugin)
    try {
      await new Promise(r => setTimeout(r, 25))
      expect(capturedError).toBe(origRegisterError)
      expect(registerAttempts).toBe(1)
      expect(subscribeCalls).toBe(1)
      expect(unsubscribeCalls).toBe(1)
      expect(enabledListeners.size).toBe(0)

      // Subsequent enabled state toggles MUST NOT invoke any leaked listener or re-attempt registration
      browserEnabled = false
      for (const listener of [...enabledListeners]) listener(false)
      browserEnabled = true
      for (const listener of [...enabledListeners]) listener(true)
      expect(registerAttempts).toBe(1)
    } finally {
      await toolsFork.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('[B03] strips credentialed CDP URLs (userinfo, path, query token, fragment) from serialized browser tool JSON output', async () => {
    const ctx = new Context()
    const leakyError =
      'Failed connecting to ws://admin:superpass@127.0.0.1:9222/devtools/browser/abc123?token=SECRET_TOOL_TOKEN#frag (HTTP 401)'
    const fakeService = {
      getSnapshot: () => ({ enabled: true }),
      executeToolAction: vi.fn(async () => ({
        ok: false,
        action: 'open' as const,
        url: 'about:blank',
        title: '',
        tabCount: 0,
        mode: 'remote_cdp' as const,
        summary: `Error: ${leakyError}`,
        error: leakyError,
      })),
    } as unknown as BrowserServiceApi

    const def = createBrowserToolDefinition(fakeService, ctx)
    const rawResult = await def.execute(
      { action: 'open', url: 'https://example.com' },
      { signal: new AbortController().signal } as never,
    )
    expect(typeof rawResult).toBe('string')
    const serialized = rawResult as string
    expect(serialized).not.toContain('SECRET_TOOL_TOKEN')
    expect(serialized).not.toContain('superpass')
    expect(serialized).not.toContain('admin:')
    expect(serialized).not.toContain('/devtools/browser/abc123')
    expect(serialized).not.toContain('#frag')
    expect(serialized).toContain('ws://127.0.0.1:9222')
    await ctx.fiber.dispose()
  })
})
