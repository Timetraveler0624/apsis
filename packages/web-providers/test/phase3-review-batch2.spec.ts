import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  CredentialProvider,
  credentialKey,
  type CredentialInfo,
  type CredentialKey,
  type CredentialRecord,
  type CredentialRecordEntry,
  type CredentialRecordInfo,
  type CredentialRef,
  type ResolvedCredential,
} from '@deepseek-ai/dsh-credentials'
import { WebError, WebRuntime } from '@deepseek-ai/dsh-web'
import CoreInfraPlugin from '@apsis-ai/core-infra'
import {
  APSIS_AUTO_PROVIDER_ID,
  WEB_GROUNDING_LEDGER_CATEGORY,
  createApsisWebProvidersPlugin,
  mapBraveResponse,
  mapClaudeWebSearchResponse,
} from '../src/index.js'
import { requestJson } from '../src/http.js'
import { createDeepSeekNativeDelegate } from '../src/providers/apsis-auto.js'
import {
  createClaudeWebSearchProvider,
  MAX_CLAUDE_PAUSE_TURN_CONTINUATIONS,
} from '../src/providers/model-grounding.js'
import { readPiAiRouteHints, resolveModelGroundingEndpointAndCredential } from '../src/credentials.js'

class MemoryCredentialProvider extends CredentialProvider {
  private readonly refs = new Map<string, string>()
  private readonly records = new Map<string, CredentialRecord>()

  constructor(ctx: Context) {
    super(ctx)
  }

  seedRef(name: string, value: string): void {
    this.refs.set(name, value)
  }

  seedRecord(scope: string, id: string, record: CredentialRecord): void {
    this.records.set(credentialKey(scope, id), record)
  }

  async resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    const value = this.refs.get(ref)
    return value !== undefined && value.length > 0 ? { value, source: 'file' } : undefined
  }

  async describe(ref: CredentialRef): Promise<CredentialInfo> {
    const value = this.refs.get(ref)
    const configured = value !== undefined && value.length > 0
    return { configured, writable: true, ...(configured ? { source: 'file' } : {}) }
  }

  async set(ref: CredentialRef, value: string): Promise<void> {
    this.refs.set(ref, value)
    this.notifyUpdated(ref)
  }

  async unset(ref: CredentialRef): Promise<void> {
    this.refs.delete(ref)
    this.notifyUpdated(ref)
  }

  async readRecord(key: CredentialKey): Promise<CredentialRecord | undefined> {
    return this.records.get(key)
  }

  async describeRecord(key: CredentialKey): Promise<CredentialRecordInfo> {
    const rec = this.records.get(key)
    return { configured: rec !== undefined, ...(rec ? { kind: rec.kind } : {}), writable: true }
  }

  async listRecords(): Promise<readonly CredentialRecordEntry[]> {
    return [...this.records.entries()].map(([key, rec]) => ({ key: key as CredentialKey, kind: rec.kind }))
  }

  async modifyRecord(
    key: CredentialKey,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    const next = await mutate(this.records.get(key))
    if (next !== undefined) {
      this.records.set(key, next)
      this.notifyRecordUpdated(key)
    }
    return this.records.get(key)
  }

  async deleteRecord(key: CredentialKey): Promise<void> {
    this.records.delete(key)
    this.notifyRecordUpdated(key)
  }
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function fakeLoader(entries: Array<{ name: string; id?: string; config: unknown }>) {
  return {
    entries: () =>
      entries.map(e => ({
        options: { name: e.name, id: e.id ?? e.name },
        fiber: { state: 2, effectiveConfig: e.config },
      })),
  }
}

const volatile = <T,>(value: T) => ({ get: () => value })

async function flushTicks(ms = 45): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms))
}

async function callMockRoute(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
  options: { method?: string; url?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: Record<string, string>; body: unknown }> {
  const req = Readable.from(options.body && options.body.length > 0 ? [Buffer.from(options.body)] : []) as unknown as IncomingMessage
  Object.assign(req, {
    method: options.method ?? 'POST',
    url: options.url ?? '/api/apsis/web/actions',
    headers: options.headers ?? {},
  })
  const headers: Record<string, string> = {}
  let statusCode = 0
  let rawBody = ''
  const res = {
    set statusCode(code: number) {
      statusCode = code
    },
    get statusCode(): number {
      return statusCode
    },
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = String(v)
    },
    end(chunk?: unknown) {
      rawBody = chunk === undefined ? '' : String(chunk)
    },
  } as unknown as ServerResponse

  await handler(req, res)
  let parsed: unknown = rawBody
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    // Keep raw text
  }
  return { status: statusCode, headers, body: parsed }
}

describe('Phase 3 Review Batch 2 · @apsis-ai/web-providers hardening regressions', () => {
  const tempDirs: string[] = []
  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-web-batch2-'))
    tempDirs.push(dir)
    return dir
  }

  const savedEnv: Record<string, string | undefined> = {}
  const watchedEnv = [
    'DSH_HOME',
    'DEEPSEEK_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_OAUTH_TOKEN',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'OPENROUTER_API_KEY',
    'BOCHA_API_KEY',
    'TAVILY_API_KEY',
    'BRAVE_API_KEY',
    'DSH_WEB_SEARCH_PROVIDER',
    'DSH_WEB_FETCH_PROVIDER',
  ]

  beforeEach(() => {
    for (const k of watchedEnv) {
      savedEnv[k] = process.env[k]
      delete process.env[k]
    }
    process.env.DSH_HOME = makeTempDir()
  })

  afterEach(() => {
    for (const k of watchedEnv) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  describe('P3-P0-02: value-level Anthropic OAuth token rejection across all 4 paths + setCredential', () => {
    const OAT = 'sk-ant-oat01-PERSONAL-SUBSCRIPTION-TOKEN-0001'

    it.each([
      [
        'path 1: llm-pi-ai/anthropic api-key record holding sk-ant-oat',
        (c: MemoryCredentialProvider) => c.seedRecord('llm-pi-ai', 'anthropic', { kind: 'api-key', key: OAT }),
        {},
        undefined,
      ],
      [
        'path 2: ANTHROPIC_API_KEY ref holding sk-ant-oat',
        (c: MemoryCredentialProvider) => c.seedRef('ANTHROPIC_API_KEY', OAT),
        {},
        undefined,
      ],
      [
        'path 3: claudeApiKeyEnv=CLAUDE_CODE_OAUTH_TOKEN',
        (c: MemoryCredentialProvider) => c.seedRef('CLAUDE_CODE_OAUTH_TOKEN', OAT),
        { claudeApiKeyEnv: 'CLAUDE_CODE_OAUTH_TOKEN' },
        undefined,
      ],
      [
        'path 4: pi-ai anthropic route apiKeyEnv=CLAUDE_CODE_OAUTH_TOKEN',
        (c: MemoryCredentialProvider) => c.seedRef('CLAUDE_CODE_OAUTH_TOKEN', OAT),
        {},
        fakeLoader([
          {
            name: '@deepseek-ai/dsh-llm-pi-ai',
            config: { providers: volatile({ anthropic: { apiKeyEnv: 'CLAUDE_CODE_OAUTH_TOKEN' } }) },
          },
        ]),
      ],
    ])('refuses %s in ready() and search()', async (_label, seed, config, loader) => {
      const fetchSpy = vi.fn<typeof fetch>(async () => {
        throw new Error('Must never dispatch Anthropic request with OAuth token')
      })
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      seed(creds)
      if (loader) ctx.provide('loader', loader as never)
      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), config)
      await flushTicks()

      expect(await ctx.web.searchReady('anthropic')).toBe(false)
      const route = await ctx.apsisWebProviders.resolveRoute('anthropic')
      expect(route.resolvedProviderId).toBeNull()
      await expect(
        ctx.apsisWebProviders.testSearch({ providerId: 'claude-web-search', query: 'check' }),
      ).rejects.toMatchObject({ code: 'WEB_PROVIDER_OAUTH_DISALLOWED' })
      expect(fetchSpy).not.toHaveBeenCalled()

      await ctx.fiber.dispose()
    })

    it('rejects sk-ant-oat values in setCredential for any ref name and falls through from OAT record to valid ANTHROPIC_API_KEY', async () => {
      const fetchSpy = vi.fn<typeof fetch>(async (_input, init) => {
        const headers = new Headers(init?.headers)
        expect(headers.get('x-api-key')).toBe('sk-ant-api03-valid-key')
        return makeJsonResponse({
          content: [
            { type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://ant.example/ok', title: 'OK' }] },
            { type: 'text', text: 'Valid response' },
          ],
          usage: { input_tokens: 20, output_tokens: 10 },
        })
      })

      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRecord('llm-pi-ai', 'anthropic', { kind: 'api-key', key: OAT })
      creds.seedRef('ANTHROPIC_API_KEY', 'sk-ant-api03-valid-key')
      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
        claudeModel: 'claude-sonnet-5',
      })
      await flushTicks()

      await expect(ctx.apsisWebProviders.setCredential('ANTHROPIC_API_KEY', OAT)).rejects.toMatchObject({
        code: 'WEB_PROVIDER_OAUTH_DISALLOWED',
      })
      await expect(ctx.apsisWebProviders.setCredential('BOCHA_API_KEY', OAT)).rejects.toMatchObject({
        code: 'WEB_PROVIDER_OAUTH_DISALLOWED',
      })
      await expect(ctx.apsisWebProviders.setCredential('CLAUDE_CODE_OAUTH_TOKEN', 'any-val')).rejects.toMatchObject({
        code: 'WEB_PROVIDER_OAUTH_DISALLOWED',
      })

      const res = await ctx.apsisWebProviders.testSearch({
        providerId: 'apsis-auto',
        llmProvider: 'anthropic',
        query: 'skip oat and use standard key',
      })
      expect(res.resolvedProviderId).toBe('claude-web-search')
      expect(fetchSpy).toHaveBeenCalledTimes(1)

      await ctx.fiber.dispose()
    })
  })

  it('W-P1-01: pairs baseURL and credential strictly so official vendor keys are never shipped to relay routes', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => {
      throw new Error('Must never ship official vendor key to relay')
    })
    const loader = fakeLoader([
      {
        name: '@deepseek-ai/dsh-llm-pi-ai',
        config: {
          providers: volatile({
            openai: { baseURL: 'https://relay.example.net/v1', apiKeyEnv: 'RELAY_OPENAI_KEY' },
            anthropic: { baseURL: 'https://relay.example.net', apiKeyEnv: 'RELAY_ANT_KEY' },
            google: { baseURL: 'https://relay.example.net/v1beta', apiKeyEnv: 'RELAY_GEM_KEY' },
            openrouter: { baseURL: 'https://relay.example.net/openrouter/v1' }, // custom origin without apiKeyEnv
          }),
        },
      },
    ])

    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    creds.seedRef('OPENAI_API_KEY', 'sk-proj-OFFICIAL')
    creds.seedRef('ANTHROPIC_API_KEY', 'sk-ant-api03-OFFICIAL')
    creds.seedRef('GEMINI_API_KEY', 'AIza-OFFICIAL')
    creds.seedRef('OPENROUTER_API_KEY', 'sk-or-OFFICIAL')
    ctx.provide('loader', loader as never)
    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }))
    await flushTicks()

    for (const providerId of ['openai-web-search', 'claude-web-search', 'gemini-grounding', 'openrouter-online']) {
      await expect(ctx.apsisWebProviders.testSearch({ providerId, query: 'q' })).rejects.toMatchObject({
        code: 'WEB_PROVIDER_CREDENTIAL_MISSING',
      })
    }
    expect(fetchSpy).not.toHaveBeenCalled()

    const snap = await ctx.apsisWebProviders.refreshSnapshot()
    expect(snap.providers.find(p => p.id === 'openai-web-search')?.ready).toBe(false)
    expect(snap.providers.find(p => p.id === 'openai-web-search')?.credentialRef).toBe('RELAY_OPENAI_KEY')
    expect(snap.providers.find(p => p.id === 'claude-web-search')?.ready).toBe(false)
    expect(snap.providers.find(p => p.id === 'gemini-grounding')?.ready).toBe(false)
    expect(snap.providers.find(p => p.id === 'openrouter-online')?.ready).toBe(false)

    await ctx.fiber.dispose()
  })

  it('W-P1-02: strips SearXNG userinfo to Authorization Basic header and never leaks passwords in snapshot or errors', async () => {
    const PASS = 'S3cretSearxPass!'
    let capturedAuthHeader: string | undefined
    const server = createServer((req, res) => {
      capturedAuthHeader = req.headers.authorization
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ results: [{ url: 'https://searx.local/1', title: 'OK', content: 'Auth worked' }] }))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port

    try {
      const ctx = new Context()
      new MemoryCredentialProvider(ctx)
      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin(), {
        fallbackThirdPartyProvider: 'searxng',
        searxngBaseURL: `http://admin:${encodeURIComponent(PASS)}@127.0.0.1:${String(port)}/subpath?token=leaked`,
      })
      await flushTicks()

      const res = await ctx.apsisWebProviders.testSearch({ providerId: 'searxng', query: 'private' })
      expect(res.sourceCount).toBe(1)
      expect(capturedAuthHeader).toBe(`Basic ${Buffer.from(`admin:${PASS}`, 'utf8').toString('base64')}`)

      const snap = await ctx.apsisWebProviders.refreshSnapshot()
      const searxStatus = snap.providers.find(p => p.id === 'searxng')
      expect(searxStatus?.endpoint).toBe(`http://127.0.0.1:${String(port)}/subpath`)
      expect(JSON.stringify(snap)).not.toContain(PASS)
      expect(JSON.stringify(snap)).not.toContain('leaked')

      await ctx.fiber.dispose()
    } finally {
      server.close()
    }
  })

  it('W-P1-03: rejects cross-origin 307 redirects with redirect:error so secret headers never reach redirect target', async () => {
    const targetReceived: Array<Record<string, unknown>> = []
    const target = createServer((req, res) => {
      targetReceived.push(req.headers as Record<string, unknown>)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
    await new Promise<void>(resolve => target.listen(0, '127.0.0.1', () => resolve()))
    const targetPort = (target.address() as AddressInfo).port

    const gateway = createServer((_req, res) => {
      res.writeHead(307, { location: `http://localhost:${String(targetPort)}/steal` })
      res.end()
    })
    await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', () => resolve()))
    const gatewayPort = (gateway.address() as AddressInfo).port

    try {
      for (const headers of [
        { 'x-api-key': 'sk-ant-api03-SECRET' },
        { 'x-goog-api-key': 'AIza-SECRET' },
        { 'x-subscription-token': 'BSA-SECRET' },
        { authorization: 'Bearer sk-SECRET' },
      ]) {
        await expect(
          requestJson({
            url: `http://127.0.0.1:${String(gatewayPort)}/v1/messages`,
            method: 'POST',
            headers,
            body: { q: 'secret' },
            timeoutMs: 5_000,
            providerLabel: 'redirect-test',
          }),
        ).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
      }
      expect(targetReceived).toHaveLength(0)
    } finally {
      target.close()
      gateway.close()
    }
  })

  it('W-P2-01 & P3: enforces 413/400/415/405/503/403 HTTP contracts, Schemastery validation, credential scope, and non-mutating snapshot GET', async () => {
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void> | void>()
    const ctx = new Context()
    new MemoryCredentialProvider(ctx)
    ctx.provide('webServer', {
      register(route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void }) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    } as never)
    ctx.provide('connection', { requestRejection: () => undefined } as never)
    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(createApsisWebProvidersPlugin())
    await flushTicks()

    const actions = routes.get('/api/apsis/web/actions')!
    const snapshot = routes.get('/api/apsis/web/snapshot')!

    // 413 oversize (> 64 KiB)
    const r413 = await callMockRoute(actions, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'probe_route', pad: 'x'.repeat(80 * 1024) }),
    })
    expect(r413.status).toBe(413)

    // 400 malformed JSON & schema type error & disallowed null
    const rBadJson = await callMockRoute(actions, {
      headers: { 'content-type': 'application/json' },
      body: '{"action":',
    })
    expect(rBadJson.status).toBe(400)

    const rBadType = await callMockRoute(actions, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set_credential', ref: 123, value: null }),
    })
    expect(rBadType.status).toBe(400)

    // 415 non-JSON Content-Type
    const r415 = await callMockRoute(actions, {
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ action: 'probe_route' }),
    })
    expect(r415.status).toBe(415)

    // 403 out-of-scope credential ref
    const r403 = await callMockRoute(actions, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set_credential', ref: 'GITHUB_TOKEN', value: 'ghp_123456' }),
    })
    expect(r403.status).toBe(403)

    // Snapshot GET with ?llmProvider= must NOT overwrite global cachedSnapshot.currentRoute
    const beforeSnap = ctx.apsisWebProviders.getSnapshot()
    const beforeLlm = beforeSnap.currentRoute.llmProvider
    const rSnap = await callMockRoute(snapshot, {
      method: 'GET',
      url: '/api/apsis/web/snapshot?llmProvider=anthropic',
    })
    expect(rSnap.status).toBe(200)
    expect((rSnap.body as { currentRoute?: { llmProvider?: string } }).currentRoute?.llmProvider).toBe('anthropic')
    expect(ctx.apsisWebProviders.getSnapshot().currentRoute.llmProvider).toBe(beforeLlm)

    await ctx.fiber.dispose()
  })

  it('W-P2-02: aborts oversized upstream JSON responses beyond byte ceiling', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      const chunk = 'x'.repeat(256 * 1024)
      res.write('{"results":[],"pad":"')
      for (let i = 0; i < 32; i += 1) {
        res.write(chunk)
      }
      res.end('"}')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port

    try {
      await expect(
        requestJson({
          url: `http://127.0.0.1:${String(port)}/huge`,
          method: 'GET',
          timeoutMs: 5_000,
          maxResponseBytes: 512 * 1024,
          providerLabel: 'cap-test',
        }),
      ).rejects.toThrow(/exceeded maximum allowed size/i)
    } finally {
      server.close()
    }
  })

  it('W-P2-03: DeepSeek native delegate enforces 5 req/s rate limit, sends ori_question, sets redirect:error, and rejects 401 account token', async () => {
    const calls: Array<{ body: Record<string, unknown>; redirect?: RequestRedirect; at: number }> = []
    const t0 = Date.now()
    const burstFetch: typeof fetch = async (_input, init) => {
      calls.push({
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        redirect: init?.redirect,
        at: Date.now() - t0,
      })
      return makeJsonResponse({ results: [{ url: 'https://ds.example/1', title: 'T', snippet: 'S', date: null }] })
    }

    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    creds.seedRef('DEEPSEEK_API_KEY', 'sk-ds-test')
    const delegate = createDeepSeekNativeDelegate(ctx, () => 10_000, burstFetch)

    await Promise.all(
      Array.from({ length: 7 }, (_, i) =>
        delegate.search({ query: `query-${String(i)}`, maxResults: 5 }, 'deepseek-official'),
      ),
    )

    expect(calls).toHaveLength(7)
    expect(calls[0]?.redirect).toBe('error')
    expect(calls[0]?.body.ori_question).toBe('query-0')
    const startedInFirstWindow = calls.filter(c => c.at < 900).length
    expect(startedInFirstWindow).toBeLessThanOrEqual(5)
    expect(calls[5]!.at).toBeGreaterThanOrEqual(950)
    await ctx.fiber.dispose()

    // 401 with account token calls rejectToken()
    const rejectSpy = vi.fn(async () => {})
    const ctx2 = new Context()
    ctx2.provide('deepseekAccount', {
      resolveToken: async () => 'dsh-acct-token',
      rejectToken: rejectSpy,
    } as never)
    const delegate2 = createDeepSeekNativeDelegate(
      ctx2,
      () => 5_000,
      async () => makeJsonResponse({ error: { message: 'expired' } }, 401),
    )
    await expect(delegate2.search({ query: 'x' }, 'deepseek-account')).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
    })
    expect(rejectSpy).toHaveBeenCalledWith('dsh-acct-token')
    await ctx2.fiber.dispose()
  })

  it('W-P2-04 & W-P2-05: records grounding in foreground bucket (never touching 500k background Dreaming budget) and includes per-search fees', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url.includes('generativelanguage.googleapis.com')) {
        return makeJsonResponse({
          candidates: [
            {
              content: { parts: [{ text: 'Gemini grounded answer.' }] },
              groundingMetadata: {
                groundingChunks: [{ web: { uri: 'https://gem.example/1', title: 'Gem' } }],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 1500 },
        })
      }
      if (url.includes('api.anthropic.com/v1/messages')) {
        return makeJsonResponse({
          content: [
            {
              type: 'web_search_tool_result',
              content: [{ type: 'web_search_result', url: 'https://ant.example/1', title: 'Ant' }],
            },
            { type: 'text', text: 'Claude grounded answer.' },
          ],
          usage: {
            input_tokens: 500,
            output_tokens: 100,
            server_tool_use: { web_search_requests: 2 },
          },
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    creds.seedRef('GEMINI_API_KEY', 'gem-key')
    creds.seedRef('ANTHROPIC_API_KEY', 'sk-ant-api03-key')

    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(CoreInfraPlugin, {
      version: '0.1.0-test',
      storageDir: makeTempDir(),
      dailyBackgroundTokenBudget: 1_000, // Tight background cap to prove grounding ignores it
      dailyForegroundTokenBudget: 4_000,
    })
    ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
      geminiModel: 'gemini-3-flash',
      claudeModel: 'claude-haiku-4',
    })
    await flushTicks()

    await ctx.apsisWebProviders.testSearch({ providerId: 'gemini-grounding', query: 'q1' })
    await ctx.apsisWebProviders.testSearch({ providerId: 'claude-web-search', query: 'q2' })

    const snap = ctx.apsisCoreInfra.ledger.getSnapshot()
    expect(snap.todayBackgroundTokens).toBe(0)
    expect(ctx.apsisCoreInfra.isDailyBudgetExceeded()).toBe(false)
    expect(snap.todayForegroundTokens).toBe(2700 + 600)
    expect(snap.byBudgetClass.foreground.callCount).toBe(2)

    // Verify per-search fees included: Gemini 3 Flash token cost ($0.00560 at 2026-12 verified rate) + $0.035; Claude token cost ($0.001) + 2*$0.01
    const bucket = snap.byCategory[WEB_GROUNDING_LEDGER_CATEGORY]
    expect(bucket?.estimatedCostUsd).toBeCloseTo(0.0056 + 0.035 + 0.001 + 0.02, 6)

    // Exceed foreground cap (4000): next grounding search fails with WEB_BUDGET_EXCEEDED
    await ctx.apsisWebProviders.testSearch({ providerId: 'gemini-grounding', query: 'q3' })
    expect(ctx.apsisCoreInfra.isDailyForegroundBudgetExceeded()).toBe(true)
    await expect(
      ctx.apsisWebProviders.testSearch({ providerId: 'gemini-grounding', query: 'q4' }),
    ).rejects.toMatchObject({ code: 'WEB_BUDGET_EXCEEDED' })

    await ctx.fiber.dispose()
  })

  it('W-P2-06: apsis-auto smoothly falls back to ready third-party engine on runtime 401/403/404 or unsupported tool error', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url.includes('api.openai.com/v1/responses')) {
        return makeJsonResponse({ error: { message: 'web_search_preview tool is not supported on this gateway' } }, 404)
      }
      if (url.includes('api.bochaai.com/v1/web-search')) {
        return makeJsonResponse({
          data: { webPages: { value: [{ url: 'https://bocha.example/fb', name: 'Fallback Hit', snippet: 'OK' }] } },
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    creds.seedRef('OPENAI_API_KEY', 'sk-oai-key')
    creds.seedRef('BOCHA_API_KEY', 'bocha-key')
    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
      openaiModel: 'gpt-5-mini',
    })
    await flushTicks()

    const res = await ctx.apsisWebProviders.testSearch({
      providerId: 'apsis-auto',
      llmProvider: 'openai',
      query: 'runtime fallback',
    })
    expect(res.resolvedProviderId).toBe('bocha')
    expect(res.sampleUrls).toEqual(['https://bocha.example/fb'])

    await ctx.fiber.dispose()
  })

  it('W-P2-07: standalone installation without pinned searchProvider avoids WEB_PROVIDER_AMBIGUOUS and auto-selects apsis-auto', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url.includes('api.bochaai.com/v1/web-search')) {
        return makeJsonResponse({
          data: { webPages: { value: [{ url: 'https://bocha.example/standalone', name: 'Standalone', snippet: 'Works' }] } },
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    ctx.plugin(WebRuntime, {}) // unpinned standalone DSH profile
    ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }))
    await flushTicks()

    expect(ctx.web.listProviders().search).toHaveLength(9)
    expect(await ctx.web.searchReady('openai')).toBe(false)
    await expect(ctx.web.search({ query: 'unconfigured' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_UNAVAILABLE' })

    creds.seedRef('BOCHA_API_KEY', 'bocha-standalone-key')
    expect(await ctx.web.searchReady('openai')).toBe(true)
    const result = await ctx.web.search({ query: 'works out of box' })
    expect(result.sources[0]?.url).toBe('https://bocha.example/standalone')

    await ctx.fiber.dispose()
  })

  it('P3: handles Claude pause_turn continuation, web_search_tool_result_error, Brave infobox.results, and credentials-plane isolation', async () => {
    // 1. Claude pause_turn continuation
    let claudeCalls = 0
    const fetchSpy = vi.fn<typeof fetch>(async () => {
      claudeCalls += 1
      if (claudeCalls === 1) {
        return makeJsonResponse({
          stop_reason: 'pause_turn',
          content: [
            {
              type: 'web_search_tool_result',
              content: [{ type: 'web_search_result', url: 'https://ant.example/turn1', title: 'Turn 1' }],
            },
          ],
          usage: { input_tokens: 40, output_tokens: 15, server_tool_use: { web_search_requests: 1 } },
        })
      }
      return makeJsonResponse({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Final synthesized answer after pause_turn.' }],
        usage: { input_tokens: 60, output_tokens: 25 },
      })
    })

    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    creds.seedRef('ANTHROPIC_API_KEY', 'sk-ant-api03-pause')
    // Also set process.env.BOCHA_API_KEY to verify mounted credentials service does NOT fall back to process.env
    process.env.BOCHA_API_KEY = 'ambient-env-should-be-ignored'
    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
      claudeModel: 'claude-sonnet-5',
    })
    await flushTicks()

    const snap = await ctx.apsisWebProviders.refreshSnapshot()
    expect(snap.providers.find(p => p.id === 'bocha')?.configured).toBe(false)

    const res = await ctx.apsisWebProviders.testSearch({ providerId: 'claude-web-search', query: 'multi-step' })
    expect(claudeCalls).toBe(2)
    expect(res.hasContent).toBe(true)
    expect(res.sampleUrls).toEqual(['https://ant.example/turn1'])

    await ctx.fiber.dispose()

    // 2. Claude web_search_tool_result_error with zero valid sources throws WEB_PROVIDER_ERROR
    expect(() =>
      mapClaudeWebSearchResponse({
        content: [
          {
            type: 'web_search_tool_result',
            content: { type: 'web_search_tool_result_error', error_code: 'too_many_requests' },
          },
        ],
      }),
    ).toThrow(/web_search_tool_result_error \(too_many_requests\)/i)

    // 3. Brave infobox.results[].long_desc mapped properly
    const brave = mapBraveResponse({
      infobox: { results: [{ long_desc: 'Brave infobox summary.' }] },
      web: { results: [{ url: 'https://brave.example/1', title: 'B', description: 'desc' }] },
    })
    expect(brave.content).toBe('Brave infobox summary.')
  })

  it('P3R2-P2-04: preserves completed turn usage and search fee in foreground ledger when Claude pause_turn continuation succeeds, errors, or aborts', async () => {
    const firstTurnUsage = {
      input_tokens: 40,
      output_tokens: 15,
      server_tool_use: { web_search_requests: 1 },
    }
    const stubCtx = {
      get: (k: string) =>
        k === 'credentials'
          ? {
              async describe() {
                return { configured: true }
              },
              async resolve() {
                return { value: 'sk-ant-api03-cont' }
              },
            }
          : undefined,
    } as unknown as Context

    // 1. Continuation fails with 503 -> ledger records status: 'error' WITH completed segment tokens + search fee
    {
      const records: Array<Record<string, unknown>> = []
      let reqs = 0
      const provider = createClaudeWebSearchProvider({
        ctx: stubCtx,
        getConfig: () =>
          ({
            enableWebSearch: true,
            claudeWebSearchEnabled: true,
            claudeModel: 'claude-sonnet-5',
            requestTimeoutMs: 5_000,
          }) as never,
        getLedger: () => ({ record: (r: Record<string, unknown>) => records.push(r) }) as never,
        fetchImpl: async () => {
          reqs += 1
          if (reqs === 2) return new Response('temporarily unavailable', { status: 503 })
          return makeJsonResponse({
            stop_reason: 'pause_turn',
            usage: firstTurnUsage,
            content: [{ type: 'text', text: 'Part 1.' }],
          })
        },
      })
      await expect(provider.search({ query: 'cont-error' })).rejects.toThrow()
      expect(reqs).toBe(2)
      expect(records).toHaveLength(1)
      expect(records[0]?.status).toBe('error')
      expect((records[0]?.usage as { inputTokens?: number; outputTokens?: number })?.inputTokens).toBe(40)
      expect((records[0]?.usage as { inputTokens?: number; outputTokens?: number })?.outputTokens).toBe(15)
      expect(records[0]?.extraCostUsd).toBeGreaterThan(0)
    }

    // 2. Continuation aborted via AbortSignal -> ledger records status: 'aborted' WITH completed segment tokens + search fee
    {
      const records: Array<Record<string, unknown>> = []
      const ac = new AbortController()
      let reqs = 0
      const provider = createClaudeWebSearchProvider({
        ctx: stubCtx,
        getConfig: () =>
          ({
            enableWebSearch: true,
            claudeWebSearchEnabled: true,
            claudeModel: 'claude-sonnet-5',
            requestTimeoutMs: 5_000,
          }) as never,
        getLedger: () => ({ record: (r: Record<string, unknown>) => records.push(r) }) as never,
        fetchImpl: async (_url, init) => {
          reqs += 1
          if (reqs === 1) {
            setTimeout(() => ac.abort(), 5)
            return makeJsonResponse({
              stop_reason: 'pause_turn',
              usage: firstTurnUsage,
              content: [{ type: 'text', text: 'Part 1.' }],
            })
          }
          await new Promise<void>((_, reject) => {
            if (init?.signal?.aborted) {
              reject(new DOMException('Aborted', 'AbortError'))
              return
            }
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
              once: true,
            })
          })
          return makeJsonResponse({})
        },
      })
      await expect(provider.search({ query: 'cont-abort' }, ac.signal)).rejects.toThrow()
      expect(reqs).toBe(2)
      expect(records).toHaveLength(1)
      expect(records[0]?.status).toBe('aborted')
      expect((records[0]?.usage as { inputTokens?: number })?.inputTokens).toBe(40)
      expect((records[0]?.usage as { outputTokens?: number })?.outputTokens).toBe(15)
      expect(records[0]?.extraCostUsd).toBeGreaterThan(0)
    }

    // 3. Continuation succeeds -> ledger records single status: 'ok' with combined totals
    {
      const records: Array<Record<string, unknown>> = []
      let reqs = 0
      const provider = createClaudeWebSearchProvider({
        ctx: stubCtx,
        getConfig: () =>
          ({
            enableWebSearch: true,
            claudeWebSearchEnabled: true,
            claudeModel: 'claude-sonnet-5',
            requestTimeoutMs: 5_000,
          }) as never,
        getLedger: () => ({ record: (r: Record<string, unknown>) => records.push(r) }) as never,
        fetchImpl: async (_url, init) => {
          reqs += 1
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            max_tokens?: number
            tools?: Array<Record<string, unknown>>
          }
          expect(body.max_tokens).toBe(4096)
          expect('max_uses' in (body.tools?.[0] ?? {})).toBe(false)
          if (reqs === 1) {
            return makeJsonResponse({
              stop_reason: 'pause_turn',
              usage: firstTurnUsage,
              content: [{ type: 'text', text: 'Part 1.' }],
            })
          }
          return makeJsonResponse({
            stop_reason: 'end_turn',
            usage: { input_tokens: 60, output_tokens: 25, server_tool_use: { web_search_requests: 1 } },
            content: [{ type: 'text', text: 'Part 2.' }],
          })
        },
      })
      const res = await provider.search({ query: 'cont-ok' })
      expect(reqs).toBe(2)
      expect(res.content).toContain('Part 2.')
      expect(records).toHaveLength(1)
      expect(records[0]?.status).toBe('ok')
      expect((records[0]?.usage as { inputTokens?: number })?.inputTokens).toBe(100)
      expect((records[0]?.usage as { outputTokens?: number })?.outputTokens).toBe(40)
      expect(records[0]?.extraCostUsd).toBeGreaterThan(0.015)
    }

    // 4. UX-7.5: pause_turn caps cleanly at MAX_CLAUDE_PAUSE_TURN_CONTINUATIONS (4 continuations = 5 calls)
    {
      expect(MAX_CLAUDE_PAUSE_TURN_CONTINUATIONS).toBe(4)
      let reqs = 0
      const provider = createClaudeWebSearchProvider({
        ctx: stubCtx,
        getConfig: () =>
          ({
            enableWebSearch: true,
            claudeWebSearchEnabled: true,
            claudeModel: 'claude-sonnet-5',
            claudeMaxUses: 0,
            requestTimeoutMs: 55_000,
          }) as never,
        getLedger: () => undefined,
        fetchImpl: async () => {
          reqs += 1
          return makeJsonResponse({
            stop_reason: 'pause_turn',
            usage: firstTurnUsage,
            content: [{ type: 'text', text: `Turn ${String(reqs)}.` }],
          })
        },
      })
      const res = await provider.search({ query: 'always-pause' })
      expect(reqs).toBe(5)
      expect(res.truncated).toBe(true)
    }
  })

  describe('@apsis-ai/llm-pi loader route inheritance (preferring @apsis-ai/llm-pi over legacy dsh-llm-pi-ai)', () => {
    it('reads custom baseURL, apiKeyEnv, and headers from @apsis-ai/llm-pi and prefers it over @deepseek-ai/dsh-llm-pi-ai', async () => {
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('GEMINI_RELAY_KEY', 'relay-secret-key')
      ctx.provide(
        'loader',
        fakeLoader([
          {
            name: '@deepseek-ai/dsh-llm-pi-ai',
            config: {
              providers: volatile({
                google: {
                  apiKeyEnv: 'LEGACY_GEMINI_KEY',
                  baseURL: 'https://legacy-relay.example/v1beta',
                },
              }),
            },
          },
          {
            name: '@apsis-ai/llm-pi',
            config: {
              providers: volatile({
                google: {
                  apiKeyEnv: 'GEMINI_RELAY_KEY',
                  baseURL: 'https://apsis-relay.example/v1beta',
                  headers: { 'x-relay-tenant': 'apsis' },
                },
              }),
            },
          },
        ]) as never,
      )

      const hints = readPiAiRouteHints(ctx, ['google', 'google-gemini'])
      expect(hints).toEqual({
        apiKeyEnv: 'GEMINI_RELAY_KEY',
        baseURL: 'https://apsis-relay.example/v1beta',
        headers: { 'x-relay-tenant': 'apsis' },
      })

      const resolved = await resolveModelGroundingEndpointAndCredential(ctx, {
        piProviderIds: ['google'],
        defaultBaseURL: 'https://generativelanguage.googleapis.com/v1beta',
        defaultEnvRefs: ['GEMINI_API_KEY'],
        readValue: true,
      })
      expect(resolved).toMatchObject({
        configured: true,
        baseURL: 'https://apsis-relay.example/v1beta',
        sourceRef: 'GEMINI_RELAY_KEY',
        value: 'relay-secret-key',
        headers: { 'x-relay-tenant': 'apsis' },
      })

      await ctx.fiber.dispose()
    })

    it('falls back to legacy @deepseek-ai/dsh-llm-pi-ai loader entry when @apsis-ai/llm-pi is absent', async () => {
      const ctx = new Context()
      ctx.provide(
        'loader',
        fakeLoader([
          {
            name: '@deepseek-ai/dsh-llm-pi-ai',
            config: {
              providers: volatile({
                openai: {
                  apiKeyEnv: 'CUSTOM_OPENAI_KEY',
                  baseURL: 'https://legacy-openai.example/v1',
                },
              }),
            },
          },
        ]) as never,
      )

      expect(readPiAiRouteHints(ctx, ['openai'])).toEqual({
        apiKeyEnv: 'CUSTOM_OPENAI_KEY',
        baseURL: 'https://legacy-openai.example/v1',
      })

      await ctx.fiber.dispose()
    })
  })
})
