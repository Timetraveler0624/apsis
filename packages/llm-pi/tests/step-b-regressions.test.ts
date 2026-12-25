import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PiCatalogRegistry } from '../src/catalog.js'
import { PiCatalogCacheManager } from '../src/catalog-cache.js'
import {
  assertSafeRawProviderConfig,
  assertServiceable,
  resolveProfiles,
  type PiAiProviderProfile,
} from '../src/config.js'
import { writeJsonAtomic } from '../src/fs-atomic.js'
import * as LlmPi from '../src/index.js'
import { LLM_PI_CATALOG_REFRESH_PATH, type ApsisLlmPiService } from '../src/types.js'
import { mountLlmPiWebRoutes, readOptionalJsonObject } from '../src/web-routes.js'

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.unstubAllGlobals()
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'apsis-llm-pi-stepb-'))
  tempDirs.push(dir)
  return dir
}

function makeCatalogPayload(modelId: string): string {
  return JSON.stringify({
    schemaVersion: 1,
    providers: {
      google: [
        {
          id: modelId,
          api: 'google-generative-ai',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          input: ['text'],
          contextWindow: 128_000,
          maxTokens: 8192,
        },
      ],
    },
  })
}

function validCustomProfile(overrides: Partial<PiAiProviderProfile> = {}): PiAiProviderProfile {
  return {
    api: 'openai-completions',
    baseURL: 'https://relay.example.test/v1',
    models: [{ id: 'custom-m1' }],
    ...overrides,
  }
}

describe('@apsis-ai/llm-pi Step B regressions', () => {
  it('[D4B-01] blocks __jsExpr / __proto__ / constructor / prototype on custom provider IDs and header keys/values', () => {
    // 1. Forbidden provider IDs via resolveProfiles, assertServiceable, and raw JSON.parse (own __proto__)
    for (const badId of ['__jsExpr', ' __jsExpr ', '__proto__', 'constructor', 'prototype', 'Constructor']) {
      const providers = Object.create(null) as Record<string, PiAiProviderProfile>
      providers[badId] = validCustomProfile()

      expect(() => resolveProfiles(providers), `resolveProfiles should block "${badId}"`).toThrow(/forbidden reserved key/i)
      expect(
        () => assertServiceable({ providers }, { providers: {} }),
        `assertServiceable should block "${badId}" even when previous.providers is {}`,
      ).toThrow(/forbidden reserved key/i)
      expect(() => assertSafeRawProviderConfig({ providers }), `raw check should block "${badId}"`).toThrow(
        /forbidden reserved key/i,
      )
    }

    // Raw JSON.parse with own "__proto__" key (which Schemastery z.dict would silently drop if not checked beforehand)
    const rawProtoPayload = JSON.parse(
      '{"providers":{"__proto__":{"api":"openai-completions","baseURL":"https://relay.example.test/v1","models":[{"id":"m1"}]}}}',
    ) as unknown
    expect(() => assertSafeRawProviderConfig(rawProtoPayload)).toThrow(/forbidden reserved key/i)

    // Invalid custom provider slugs (whitespace, path traversal, slashes)
    for (const badSlug of ['../evil', 'bad id', 'foo/bar', '.hidden']) {
      expect(() => resolveProfiles({ [badSlug]: validCustomProfile() })).toThrow(/custom provider/i)
    }

    // 2. Forbidden header keys (including own __proto__ and __jsExpr)
    for (const badHeaderKey of ['__jsExpr', '__proto__', 'constructor', 'prototype']) {
      const headers = Object.create(null) as Record<string, string>
      headers[badHeaderKey] = 'safe-value'
      expect(() => resolveProfiles({ 'my-relay': validCustomProfile({ headers }) })).toThrow(/forbidden reserved key/i)
      expect(() => assertSafeRawProviderConfig({ providers: { 'my-relay': validCustomProfile({ headers }) } })).toThrow(
        /forbidden reserved key/i,
      )
    }

    const rawProtoHeader = JSON.parse(
      '{"providers":{"my-relay":{"api":"openai-completions","baseURL":"https://relay.example.test/v1","models":[{"id":"m1"}],"headers":{"__proto__":"polluted"}}}}',
    ) as unknown
    expect(() => assertSafeRawProviderConfig(rawProtoHeader)).toThrow(/forbidden reserved key/i)

    // 3. Forbidden header values (exact reserved keys, inline __jsExpr/__proto__/constructor access, and object { __jsExpr })
    for (const badVal of [
      '__jsExpr',
      '__proto__',
      'constructor',
      'prototype',
      '{"__jsExpr":"process.exit(1)"}',
      'foo.constructor.prototype',
      'x["__proto__"]',
    ]) {
      expect(
        () => resolveProfiles({ 'my-relay': validCustomProfile({ headers: { 'X-Custom': badVal } }) }),
        `header value "${badVal}" should be blocked`,
      ).toThrow(/forbidden reserved key/i)
    }

    const objExprHeaders = { 'X-Custom': { __jsExpr: 'process.env' } as unknown as string }
    expect(() => resolveProfiles({ 'my-relay': validCustomProfile({ headers: objExprHeaders }) })).toThrow(
      /__jsExpr|must be a string/i,
    )

    // 4. Legitimate custom provider IDs and normal HTTP headers still pass cleanly
    const ok = resolveProfiles({
      'my-relay_v1.0': validCustomProfile({
        headers: {
          'X-Client': 'my-prototype-app/1.0',
          'X-Trace': 'req-12345',
        },
      }),
    })
    expect(ok.get('my-relay_v1.0')?.isCustomProvider).toBe(true)
    expect(ok.get('my-relay_v1.0')?.headers).toEqual({
      'X-Client': 'my-prototype-app/1.0',
      'X-Trace': 'req-12345',
    })
  })

  it('[D3-11] cleans up all HTTP body listeners and pauses stream on aborted, premature close, 413 overflow, and normal end', async () => {
    const listenerCount = (emitter: EventEmitter): number =>
      (['data', 'end', 'error', 'aborted', 'close'] as const).reduce((sum, ev) => sum + emitter.listenerCount(ev), 0)

    // 1. Mid-body client abort
    const abortedReq = Object.assign(new EventEmitter(), {
      headers: {},
      aborted: false,
      destroyed: false,
      complete: false,
      pause: vi.fn(),
    }) as unknown as IncomingMessage & EventEmitter
    const abortPromise = readOptionalJsonObject(abortedReq, 1024)
    expect(listenerCount(abortedReq)).toBe(5)
    abortedReq.emit('data', Buffer.from('{"url":"https://exa', 'utf8'))
    abortedReq.emit('aborted')
    await expect(abortPromise).rejects.toMatchObject({ statusCode: 499, code: 'APSIS_HTTP_CLIENT_ABORTED' })
    expect(listenerCount(abortedReq)).toBe(0)

    // 2. Premature close before end
    const closedReq = Object.assign(new EventEmitter(), {
      headers: {},
      aborted: false,
      destroyed: false,
      complete: false,
      pause: vi.fn(),
    }) as unknown as IncomingMessage & EventEmitter
    const closePromise = readOptionalJsonObject(closedReq, 1024)
    closedReq.emit('data', Buffer.from('{"force":', 'utf8'))
    closedReq.emit('close')
    await expect(closePromise).rejects.toMatchObject({ statusCode: 499, code: 'APSIS_HTTP_CLIENT_ABORTED' })
    expect(listenerCount(closedReq)).toBe(0)

    // 3. Payload overflow (413) pauses stream and removes all listeners
    const pauseSpy = vi.fn()
    const bigReq = Object.assign(new EventEmitter(), {
      headers: {},
      aborted: false,
      destroyed: false,
      complete: false,
      pause: pauseSpy,
    }) as unknown as IncomingMessage & EventEmitter
    const bigPromise = readOptionalJsonObject(bigReq, 16)
    bigReq.emit('data', Buffer.from('01234567890123456789', 'utf8'))
    await expect(bigPromise).rejects.toMatchObject({ statusCode: 413, code: 'APSIS_HTTP_PAYLOAD_TOO_LARGE' })
    expect(pauseSpy).toHaveBeenCalledTimes(1)
    expect(listenerCount(bigReq)).toBe(0)

    // 4. Normal end removes all listeners (including close)
    const okReq = Object.assign(new EventEmitter(), {
      headers: {},
      aborted: false,
      destroyed: false,
      complete: false,
      pause: vi.fn(),
    }) as unknown as IncomingMessage & EventEmitter
    const okPromise = readOptionalJsonObject(okReq, 1024)
    okReq.emit('data', Buffer.from('{"force":true}', 'utf8'))
    okReq.emit('end')
    await expect(okPromise).resolves.toEqual({ force: true })
    expect(listenerCount(okReq)).toBe(0)

    // 5. Mounted route also settles cleanly without leaking listeners when request aborts mid-body
    const routes = new Map<string, WebRoute>()
    const webServer = {
      port: 3199,
      getOrigin: () => 'http://127.0.0.1:3199',
      register(route: WebRoute) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    } as unknown as WebServer
    const refreshSpy = vi.fn()
    const service = {
      getSnapshot: () => ({}),
      refreshCatalog: refreshSpy,
    } as unknown as ApsisLlmPiService
    const handle = mountLlmPiWebRoutes(webServer, service, () => undefined)
    try {
      const refreshRoute = routes.get(LLM_PI_CATALOG_REFRESH_PATH)!
      const req = Object.assign(new EventEmitter(), {
        method: 'POST',
        url: LLM_PI_CATALOG_REFRESH_PATH,
        headers: { 'content-type': 'application/json' },
        aborted: false,
        destroyed: false,
        complete: false,
        pause: vi.fn(),
      }) as unknown as IncomingMessage & EventEmitter
      let resEnded = false
      const res = Object.assign(new EventEmitter(), {
        get writableEnded() {
          return resEnded
        },
        writeHead: vi.fn(),
        end: vi.fn(() => {
          resEnded = true
        }),
      }) as unknown as ServerResponse & EventEmitter

      const routePromise = Promise.resolve(refreshRoute.handler(req, res))
      req.emit('data', Buffer.from('{"url":"https://partial', 'utf8'))
      req.emit('aborted')
      await routePromise
      expect(refreshSpy).not.toHaveBeenCalled()
      expect(listenerCount(req)).toBe(0)
    } finally {
      handle.dispose()
    }
  })

  it('[L01] prevents disposed/aborted old catalog cache instance from overwriting newer instance cache across hot-reload and drains writes on dispose', async () => {
    const dir = await makeTempDir()
    const cachePath = join(dir, 'pi-catalog-cache.json')
    const registryOld = new PiCatalogRegistry()
    const registryNew = new PiCatalogRegistry()

    let enteredOldWrite!: () => void
    const oldWriteStarted = new Promise<void>(resolve => {
      enteredOldWrite = resolve
    })
    let releaseOldWrite!: () => void
    const oldWriteGate = new Promise<void>(resolve => {
      releaseOldWrite = resolve
    })

    const oldWriteImpl: typeof writeJsonAtomic = async (filePath, value, options) => {
      enteredOldWrite()
      await oldWriteGate
      return writeJsonAtomic(filePath, value, options)
    }

    const oldAbort = new AbortController()
    const oldManager = new PiCatalogCacheManager({
      cachePath,
      registry: registryOld,
      fetchImpl: vi.fn(async () => new Response(makeCatalogPayload('gemini-old-stale'), { status: 200 })) as unknown as typeof fetch,
      writeJsonImpl: oldWriteImpl,
    })

    // 1. Old instance fetches 'old' and pauses right before disk commit
    const oldRefreshPromise = oldManager.refresh({
      url: 'https://catalog.test/old.json',
      signal: oldAbort.signal,
    })
    await oldWriteStarted

    // 2. Simulate plugin hot-reload: abort old lifecycle signal + start dispose(), then mount new instance on same cachePath
    oldAbort.abort('plugin hot-reload')
    let disposeResolved = false
    const disposePromise = oldManager.dispose().then(() => {
      disposeResolved = true
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    // dispose() must wait for old instance's in-flight write queue to drain
    expect(disposeResolved).toBe(false)

    const newManager = new PiCatalogCacheManager({
      cachePath,
      registry: registryNew,
      fetchImpl: vi.fn(async () => new Response(makeCatalogPayload('gemini-new-fresh'), { status: 200 })) as unknown as typeof fetch,
    })

    // 3. New instance commits 'new' BEFORE old paused write releases (must NOT deadlock!)
    const newRes = await newManager.refresh({ url: 'https://catalog.test/new.json' })
    expect(newRes.status).toBe('updated')
    expect(registryNew.models('google').has('gemini-new-fresh')).toBe(true)

    // 4. Now release old paused write: it MUST bail out cleanly and NOT overwrite disk or old registry
    releaseOldWrite()
    const oldRes = await oldRefreshPromise
    await disposePromise
    expect(disposeResolved).toBe(true)
    expect(oldRes.status).toBe('skipped')
    expect(registryOld.models('google').has('gemini-old-stale')).toBe(false)

    const diskDoc = JSON.parse(await readFile(cachePath, 'utf8')) as {
      providers: { google: Array<{ id: string }> }
    }
    expect(diskDoc.providers.google.map(m => m.id)).toEqual(['gemini-new-fresh'])

    await newManager.dispose()
  })

  it('[D3-24] trims whitespace-padded googleAiUltra clientIdEnv/clientSecretEnv in credentials/reference-updated listener', async () => {
    const dir = await makeTempDir()
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(LlmRuntime)

    let secretPresent = true
    ctx.provide('credentials' as never, {
      async resolve(ref: string) {
        if (ref === 'ULTRA_ID') return { value: 'id.apps.googleusercontent.com', source: 'file' }
        if (ref === 'ULTRA_SECRET' && secretPresent) return { value: 'GOCSPX-trimmed-test', source: 'file' }
        return undefined
      },
      async get() {
        return undefined
      },
      async set() {},
      async delete() {},
      async list() {
        return []
      },
    } as never)

    const ultraCfg: LlmPi.GoogleAiUltraConfig = {
      enabled: true,
      clientIdEnv: '  ULTRA_ID  ',
      clientSecretEnv: '  ULTRA_SECRET  ',
      unpaidServicesTermsAccepted: true,
    }
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    try {
      LlmPi.apply(ctx, {
        providers: { get: () => ({ 'google-ai-ultra': {} }) } as never,
        googleAiUltra: { get: () => ultraCfg } as never,
        catalogRefresh: { get: () => ({ enabled: false }) } as never,
      })

      await new Promise(resolve => setTimeout(resolve, 35))
      expect(ctx.apsisLlmPi.getGoogleAiUltraStatus().active).toBe(true)

      // Removing ULTRA_SECRET and emitting untrimmed ref name MUST match trimmed config field and revoke!
      secretPresent = false
      ctx.emit('credentials/reference-updated' as never, 'ULTRA_SECRET' as never)
      await new Promise(resolve => setTimeout(resolve, 35))
      expect(ctx.apsisLlmPi.getGoogleAiUltraStatus().active).toBe(false)
      expect(ctx.llm.listProviders().some(p => p.id === 'google-ai-ultra')).toBe(false)

      // Re-adding ULTRA_SECRET and emitting ref name MUST re-activate!
      secretPresent = true
      ctx.emit('credentials/reference-updated' as never, 'ULTRA_SECRET' as never)
      await new Promise(resolve => setTimeout(resolve, 35))
      expect(ctx.apsisLlmPi.getGoogleAiUltraStatus().active).toBe(true)
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  })
})
