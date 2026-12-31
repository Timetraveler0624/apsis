import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import manifest from '../package.json' with { type: 'json' }

vi.mock('@deepseek-ai/dsh-client-store', () => ({
  createSnapshotStore: <T,>(initial: T) => {
    let current = initial
    const listeners = new Set<() => void>()
    return {
      getSnapshot: () => current,
      set: (next: T) => {
        current = next
        for (const l of [...listeners]) l()
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
  },
}))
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
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { WebRuntime, type WebFetchProvider } from '@deepseek-ai/dsh-web'
import CoreInfraPlugin from '@apsis-ai/core-infra'
import {
  APSIS_AUTO_PROVIDER_ID,
  Config,
  WEB_GROUNDING_LEDGER_CATEGORY,
  createApsisWebProvidersPlugin,
} from '../src/index.js'
import { APSIS_WEB_USER_AGENT, redactSecrets } from '../src/http.js'
import { MAX_CLAUDE_MAX_USES } from '../src/providers/model-grounding.js'
import * as WebProvidersClientPlugin from '../src/client/index.js'
import type { ApsisWebProvidersSnapshot } from '../src/types.js'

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

function fakeLoader(entries: Array<{ name: string; config: unknown }>) {
  return {
    entries: () =>
      entries.map(e => ({
        options: { name: e.name, id: e.name },
        fiber: { state: 2, effectiveConfig: e.config },
      })),
  }
}

const volatile = <T,>(value: T) => ({ get: () => value })

async function flushTicks(ms = 40): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms))
}

describe('Step B Regressions · @apsis-ai/web-providers (D3-04, W01–W08, D3-16, D3-17, C03)', () => {
  const tempDirs: string[] = []
  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-web-stepb-'))
    tempDirs.push(dir)
    return dir
  }

  const savedEnv: Record<string, string | undefined> = {}
  const watchedEnv = [
    'DSH_HOME',
    'DEEPSEEK_API_KEY',
    'GEMINI_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'OPENROUTER_API_KEY',
    'BOCHA_API_KEY',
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
    vi.restoreAllMocks()
    for (const k of watchedEnv) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('[D3-04] normalizes Route-A headers case-insensitively, blocks legacy Claude OAuth headers, and redacts sensitive headers case-insensitively', async () => {
    const capturedHeaders: Record<string, Record<string, string>> = {}
    const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      const rawHeaders = (init?.headers ?? {}) as Record<string, string>
      capturedHeaders[url] = { ...rawHeaders }

      if (url.includes('api.anthropic.com')) {
        return makeJsonResponse({
          content: [
            {
              type: 'web_search_tool_result',
              content: [{ type: 'web_search_result', url: 'https://ant.example/clean', title: 'Clean' }],
            },
            { type: 'text', text: 'Clean Claude response' },
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
        })
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        return makeJsonResponse({
          candidates: [
            {
              content: { parts: [{ text: 'Clean Gemini response' }] },
              groundingMetadata: {
                groundingChunks: [{ web: { uri: 'https://gem.example/clean', title: 'Gem' } }],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
        })
      }
      if (url.includes('api.openai.com')) {
        // Echo an uppercase auth header in error body to verify case-insensitive redaction
        return makeJsonResponse(
          {
            error: {
              message:
                'Rejected AUTHORIZATION: Bearer sk-oai-stale-9999 and X-Custom-Secret: myCustomSecretVal1234',
            },
          },
          401,
        )
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    creds.seedRef('ANTHROPIC_API_KEY', 'sk-ant-api03-authoritative')
    creds.seedRef('GEMINI_API_KEY', 'AIzaAuthoritativeGeminiKey123456')
    creds.seedRef('OPENAI_API_KEY', 'sk-oai-authoritative-1234567890')

    ctx.provide(
      'loader',
      fakeLoader([
        {
          name: '@apsis-ai/llm-pi',
          config: {
            providers: volatile({
              anthropic: {
                headers: {
                  Authorization: 'Bearer sk-ant-oat01-LEAKED-OAUTH-TOKEN',
                  'X-API-Key': 'sk-ant-stale-collision',
                  'X-OAuth-Legacy': 'sk-ant-oat01-CUSTOM-HEADER',
                  'Anthropic-Beta': 'oauth-2025-04-20, web-search-2025-03-05',
                  'X-Tenant': 'safe-tenant',
                },
              },
              google: {
                headers: {
                  'X-Goog-Api-Key': 'AIzaStaleCollisionKey1234567890',
                  Authorization: 'Bearer google-stale-bearer',
                  'X-Trace': 'ok',
                },
              },
              openai: {
                headers: {
                  Authorization: 'Bearer sk-oai-stale-9999',
                  'X-Custom-Secret': 'myCustomSecretVal1234',
                },
              },
            }),
          },
        },
      ]) as never,
    )

    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
      claudeModel: 'claude-sonnet-5',
      geminiModel: 'gemini-4-neon',
      openaiModel: 'gpt-5-mini',
    })
    await flushTicks()

    // 1. Claude: ZERO Authorization / OAuth headers / duplicate X-API-Key, oauth beta stripped, safe x-tenant preserved
    await ctx.apsisWebProviders.testSearch({ providerId: 'claude-web-search', query: 'claude header check' })
    const claudeUrl = Object.keys(capturedHeaders).find(u => u.includes('api.anthropic.com'))!
    const claudeHdrs = capturedHeaders[claudeUrl]!
    const claudeKeysLower = Object.keys(claudeHdrs).map(k => k.toLowerCase())
    expect(claudeKeysLower.filter(k => k === 'x-api-key')).toHaveLength(1)
    expect(claudeKeysLower).not.toContain('authorization')
    expect(claudeKeysLower).not.toContain('x-oauth-legacy')
    expect(claudeHdrs['x-api-key']).toBe('sk-ant-api03-authoritative')
    expect(claudeHdrs['anthropic-beta']).toBe('web-search-2025-03-05')
    expect(claudeHdrs['x-tenant']).toBe('safe-tenant')
    expect(JSON.stringify(claudeHdrs)).not.toContain('sk-ant-oat01')

    // 2. Gemini: ZERO duplicate X-Goog-Api-Key or Authorization
    await ctx.apsisWebProviders.testSearch({ providerId: 'gemini-grounding', query: 'gemini header check' })
    const gemUrl = Object.keys(capturedHeaders).find(u => u.includes('generativelanguage.googleapis.com'))!
    const gemHdrs = capturedHeaders[gemUrl]!
    expect(Object.keys(gemHdrs).filter(k => k.toLowerCase() === 'x-goog-api-key')).toHaveLength(1)
    expect(Object.keys(gemHdrs).map(k => k.toLowerCase())).not.toContain('authorization')
    expect(gemHdrs['x-goog-api-key']).toBe('AIzaAuthoritativeGeminiKey123456')
    expect(gemHdrs['x-trace']).toBe('ok')

    // 3. OpenAI: ZERO duplicate Authorization, and error redaction scrubs both uppercase auth and custom secret header
    let caughtMsg = ''
    try {
      await ctx.apsisWebProviders.testSearch({ providerId: 'openai-web-search', query: 'oai header check' })
    } catch (err) {
      caughtMsg = err instanceof Error ? err.message : String(err)
    }
    expect(caughtMsg).toContain('HTTP 401')
    expect(caughtMsg).not.toContain('sk-oai-stale-9999')
    expect(caughtMsg).not.toContain('myCustomSecretVal1234')
    expect(caughtMsg).toContain('[REDACTED]')

    // Also verify case-insensitive redactSecrets directly
    const redacted = redactSecrets('Failed with X-API-Key: mySecretKey9876 and AUTHORIZATION: Bearer tok_ABCDEF123456')
    expect(redacted).not.toContain('mySecretKey9876')
    expect(redacted).not.toContain('tok_ABCDEF123456')

    await ctx.fiber.dispose()
  })

  it('[W01] uses public resolveRequestCredential and aborts queued DeepSeek account test search immediately upon sign-out without affecting API-key search', async () => {
    let dispatchedQueries: string[] = []
    const fetchSpy = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string }
      dispatchedQueries.push(body.query ?? '')
      return makeJsonResponse({
        results: [{ url: `https://ds.example/${encodeURIComponent(body.query ?? 'q')}`, title: 'Hit' }],
      })
    })

    let signOutCtrl = new AbortController()
    let currentToken: string | null = 'acct-token-1'
    const resolveRequestCredentialSpy = vi.fn(async () => {
      if (!currentToken) return undefined
      return {
        headers: { 'x-dsh-auth-token': currentToken },
        credentialHeaders: { 'x-dsh-auth-token': currentToken },
        reject: async () => {},
        revoked: signOutCtrl.signal,
      }
    })

    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    ctx.provide('deepseekAccount', { resolveRequestCredential: resolveRequestCredentialSpy } as never)
    ctx.provide(
      'loader',
      fakeLoader([
        {
          name: '@deepseek-ai/dsh-web-deepseek-api',
          config: { searchRequestsPerSecond: volatile(1) },
        },
      ]) as never,
    )

    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }))
    await flushTicks()

    // Request 1 takes the single 1 req/s slot; Request 2 queues behind it
    const p1 = ctx.apsisWebProviders.testSearch({
      providerId: 'apsis-auto',
      llmProvider: 'deepseek-account',
      query: 'first-slot',
    })
    await p1
    expect(dispatchedQueries).toEqual(['first-slot'])
    expect(resolveRequestCredentialSpy).toHaveBeenCalled()

    const p2 = ctx.apsisWebProviders.testSearch({
      providerId: 'apsis-auto',
      llmProvider: 'deepseek-account',
      query: 'queued-after-signout',
    })
    await flushTicks(20)
    // Sign out while p2 is still queued waiting for rate-limit slot
    currentToken = null
    signOutCtrl.abort(new Error('signed-out'))

    await expect(p2).rejects.toThrow(/signed out/i)
    // Queued second request MUST NEVER reach transport!
    expect(dispatchedQueries).toEqual(['first-slot'])

    // Signing into a new account works with fresh revoked signal
    signOutCtrl = new AbortController()
    currentToken = 'acct-token-2'
    creds.seedRef('DEEPSEEK_API_KEY', 'sk-independent-key')

    // Independent API-key search works even if account signs out again
    signOutCtrl.abort(new Error('signed-out-again'))
    currentToken = null
    const apiKeyRes = await ctx.apsisWebProviders.testSearch({
      providerId: 'deepseek-search-api',
      query: 'independent-api-key',
    })
    expect(apiKeyRes.sourceCount).toBe(1)

    await ctx.fiber.dispose()
  })

  it('[W02] cancels Claude pause_turn continuation when web-providers plugin hot-unloads and preserves completed turn 1 usage', async () => {
    let claudeCalls = 0
    let releaseTurn1: (() => void) | null = null

    const fetchSpy = vi.fn<typeof fetch>(async () => {
      claudeCalls += 1
      if (claudeCalls === 1) {
        await new Promise<void>(resolve => {
          releaseTurn1 = resolve
        })
        return makeJsonResponse({
          stop_reason: 'pause_turn',
          content: [
            {
              type: 'web_search_tool_result',
              content: [{ type: 'web_search_result', url: 'https://ant.example/t1', title: 'T1' }],
            },
          ],
          usage: { input_tokens: 45, output_tokens: 20, server_tool_use: { web_search_requests: 1 } },
        })
      }
      throw new Error('Turn 2 MUST NOT be dispatched after plugin hot-unload!')
    })

    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    creds.seedRef('ANTHROPIC_API_KEY', 'sk-ant-api03-hotunload')
    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(CoreInfraPlugin, { version: '0.1.0-test', storageDir: makeTempDir() })
    const webFork = ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
      claudeModel: 'claude-sonnet-5',
    })
    await flushTicks()

    const pending = ctx.web.search({ query: 'multi-turn unload', llmProvider: 'anthropic' })
    await flushTicks(20)
    expect(claudeCalls).toBe(1)

    // Hot-unload web-providers while turn 1 is still in flight, then let turn 1 resolve with pause_turn
    await webFork.dispose()
    expect(ctx.web.listProviders().search).toHaveLength(0)
    releaseTurn1?.()

    await expect(pending).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    expect(claudeCalls).toBe(1) // ZERO second request fired!

    // Completed turn 1 usage MUST still be recorded in foreground ledger!
    const bucket = ctx.apsisCoreInfra.ledger.getSnapshot().byCategory[WEB_GROUNDING_LEDGER_CATEGORY]
    expect(bucket?.totalInputTokens).toBe(45)
    expect(bucket?.outputTokens).toBe(20)

    await ctx.fiber.dispose()
  })

  it('[W03 & W04] marks removed search/fetch providers unhealthy and passes request.llmProvider through public ctx.web.search', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url.includes('generativelanguage.googleapis.com')) {
        return makeJsonResponse({
          candidates: [
            {
              content: { parts: [{ text: 'Gemini via public ctx.web.search' }] },
              groundingMetadata: {
                groundingChunks: [{ web: { uri: 'https://gem.example/w04', title: 'W04' } }],
              },
            },
          ],
        })
      }
      throw new Error(`Unexpected fallback fetch URL: ${url}`)
    })

    // W03: removed search & fetch providers must NOT report active/healthy when other providers exist
    {
      const ctx = new Context()
      new MemoryCredentialProvider(ctx)
      ctx.plugin(WebRuntime, { searchProvider: 'removed-search-id', fetchProvider: 'removed-fetch-id' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }))
      await flushTicks()

      const httpFetch: WebFetchProvider = {
        id: 'http',
        available: () => true,
        async fetch(req) {
          return { url: req.url, statusCode: 200, body: { kind: 'text', content: 'ok' }, truncated: false }
        },
      }
      ctx.web.registerFetchProvider(httpFetch)

      const snap = await ctx.apsisWebProviders.refreshSnapshot()
      expect(snap.currentRoute.resolvedProviderId).toBeNull()
      expect(snap.currentRoute.kind).toBe('unconfigured')
      expect(snap.fetchHealthy).toBe(false)
      await expect(ctx.web.search({ query: 'x' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_CONFIGURED_MISSING' })
      await ctx.fiber.dispose()
    }

    // W04: public ctx.web.search({ query, llmProvider: 'google' }) honors explicit request.llmProvider (no ambient session)
    {
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('GEMINI_API_KEY', 'AIzaW04Key12345678901234567890')
      creds.seedRef('BOCHA_API_KEY', 'bocha-should-not-win')
      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
        geminiModel: 'gemini-4-neon',
      })
      await flushTicks()

      const res = await ctx.web.search({ query: 'w04 route check', llmProvider: 'google' })
      expect(res.sources[0]?.url).toBe('https://gem.example/w04')
      expect(ctx.apsisWebProviders.getSnapshot().lastSearch?.resolvedProviderId).toBe('gemini-grounding')
      expect(ctx.apsisWebProviders.getSnapshot().lastSearch?.llmProvider).toBe('google')
      await ctx.fiber.dispose()
    }
  })

  it('[W05, W06, W07] redacts credentials from recent query previews, preserves billed usage on Gemini abort & Claude tool error, and bounds Gemini redirect concurrency', async () => {
    // 1. W05: queryPreview redacts embedded tokens BEFORE truncation
    {
      const fetchSpy = vi.fn<typeof fetch>(async () =>
        makeJsonResponse({
          data: { webPages: { value: [{ url: 'https://ok.example/1', name: 'OK', snippet: 'OK' }] } },
        }),
      )
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('BOCHA_API_KEY', 'bocha-k')
      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }))
      await flushTicks()

      const syntheticSecret = 'sk-proj-SYNTHETIC9876543210SECRET'
      await ctx.web.search({
        query: `debug error with ${syntheticSecret} and https://alice:pass999@host.example/p?api_key=tok12345`,
      })
      const snap = ctx.apsisWebProviders.getSnapshot()
      expect(snap.lastSearch?.queryPreview).not.toContain(syntheticSecret)
      expect(snap.lastSearch?.queryPreview).not.toContain('pass999')
      expect(snap.lastSearch?.queryPreview).not.toContain('tok12345')
      expect(snap.lastSearch?.queryPreview).toContain('[REDACTED]')
      expect(JSON.stringify(snap.recentSearches)).not.toContain(syntheticSecret)
      await ctx.fiber.dispose()
    }

    // 2. W06: Gemini abort during redirect unwrapping & Claude web_search_tool_result_error both record confirmed usage ONCE
    {
      const ac = new AbortController()
      const fetchSpy = vi.fn<typeof fetch>(async input => {
        const url = String(input)
        if (url.includes('generativelanguage.googleapis.com')) {
          return makeJsonResponse({
            candidates: [
              {
                content: { parts: [{ text: 'Grounded.' }] },
                groundingMetadata: {
                  groundingChunks: [
                    { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/slow-1', title: 'Slow' } },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 15 },
          })
        }
        if (url.startsWith('https://vertexaisearch.cloud.google.com/grounding-api-redirect/')) {
          ac.abort(new Error('cancel-during-deref'))
          throw new DOMException('Aborted', 'AbortError')
        }
        if (url.includes('api.anthropic.com/v1/messages')) {
          return makeJsonResponse({
            content: [
              {
                type: 'web_search_tool_result',
                content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' },
              },
            ],
            usage: { input_tokens: 31, output_tokens: 15, server_tool_use: { web_search_requests: 1 } },
          })
        }
        throw new Error(`Unexpected URL: ${url}`)
      })

      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('GEMINI_API_KEY', 'AIzaW06Key12345678901234567890')
      creds.seedRef('ANTHROPIC_API_KEY', 'sk-ant-api03-w06-valid')
      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(CoreInfraPlugin, { version: '0.1.0-test', storageDir: makeTempDir() })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
        geminiModel: 'gemini-4-neon',
        claudeModel: 'claude-sonnet-5',
      })
      await flushTicks()

      await expect(
        ctx.apsisWebProviders.testSearch({
          providerId: 'gemini-grounding',
          query: 'abort deref usage check',
          signal: ac.signal,
        }),
      ).rejects.toMatchObject({ code: 'WEB_ABORTED' })

      await expect(
        ctx.apsisWebProviders.testSearch({
          providerId: 'claude-web-search',
          query: 'tool error usage check',
        }),
      ).rejects.toThrow(/web_search_tool_result_error/i)

      const bucket = ctx.apsisCoreInfra.ledger.getSnapshot().byCategory[WEB_GROUNDING_LEDGER_CATEGORY]
      expect(bucket?.callCount).toBe(2)
      expect(bucket?.totalInputTokens).toBe(62)
      expect(bucket?.outputTokens).toBe(30)
      expect(bucket?.abortedCount).toBe(1)
      expect(bucket?.errorCount).toBe(1)
      await ctx.fiber.dispose()
    }

    // 3. W07: Gemini redirect unwrapping caps concurrency & candidate count and refills duplicates up to targetCount
    {
      let inFlight = 0
      let maxInFlight = 0
      let totalRedirectProbes = 0
      const fetchSpy = vi.fn<typeof fetch>(async input => {
        const url = String(input)
        if (url.includes('generativelanguage.googleapis.com')) {
          const chunks = Array.from({ length: 31 }, (_, i) => ({
            web: {
              uri: `https://vertexaisearch.cloud.google.com/grounding-api-redirect/tok-${String(i)}`,
              title: `T${String(i)}`,
            },
          }))
          return makeJsonResponse({
            candidates: [
              {
                content: { parts: [{ text: '31 links' }] },
                groundingMetadata: { groundingChunks: chunks },
              },
            ],
          })
        }
        if (url.startsWith('https://vertexaisearch.cloud.google.com/grounding-api-redirect/')) {
          inFlight += 1
          totalRedirectProbes += 1
          if (inFlight > maxInFlight) maxInFlight = inFlight
          await new Promise(r => setTimeout(r, 15))
          inFlight -= 1
          // Make tok-0 and tok-1 collide on the SAME landing URL so worker must refill with tok-3 to reach 3 unique URLs!
          const suffix = url.split('tok-')[1] ?? '0'
          const landing =
            suffix === '0' || suffix === '1'
              ? 'https://example.org/shared-article'
              : `https://example.org/article-${suffix}`
          return new Response(null, { status: 302, headers: { location: landing } })
        }
        throw new Error(`Unexpected URL: ${url}`)
      })

      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('GEMINI_API_KEY', 'AIzaW07Key12345678901234567890')
      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
        geminiModel: 'gemini-4-neon',
      })
      await flushTicks()

      const res = await ctx.web.search({ query: 'many redirects', llmProvider: 'google', maxResults: 3 })
      expect(maxInFlight).toBeLessThanOrEqual(4)
      expect(totalRedirectProbes).toBeLessThanOrEqual(6) // Never fires all 31!
      expect(res.sources).toHaveLength(3)
      expect(new Set(res.sources.map(s => s.url)).size).toBe(3)
      await ctx.fiber.dispose()
    }
  })

  it('[D3-16, D3-17, W08, U23] handles invalid braveBaseURL cleanly, unifies claudeMaxUses ceiling, uses neutral UA/default query, and avoids retired budget card copy', async () => {
    // W08: User-Agent has no upstream deepseek-ai GitHub link
    expect(APSIS_WEB_USER_AGENT).not.toContain('deepseek-ai')
    expect(APSIS_WEB_USER_AGENT).toBe('apsis-web-providers/' + manifest.version)

    // D3-17: claudeMaxUses ceiling unified across Config schema and model-grounding runtime
    expect(MAX_CLAUDE_MAX_USES).toBe(10)
    expect(() => Config({ claudeMaxUses: 11 })).toThrow()

    // D3-16: invalid braveBaseURL throws WEB_PROVIDER_MISCONFIGURED inside try/catch (not bare TypeError)
    const capturedQueries: string[] = []
    const fetchSpy = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string }
      if (body.query) capturedQueries.push(body.query)
      return makeJsonResponse({
        data: { webPages: { value: [{ url: 'https://bocha.example/w08', name: 'Apsis' }] } },
      })
    })
    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    creds.seedRef('BRAVE_API_KEY', 'brave-secret-key')
    creds.seedRef('BOCHA_API_KEY', 'bocha-secret-key')
    creds.seedRef('GEMINI_API_KEY', 'AIzaBudgetKey12345678901234567890')
    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(CoreInfraPlugin, {
      version: '0.1.0-test',
      storageDir: makeTempDir(),
      dailyForegroundTokenBudget: 1,
    })
    ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
      braveBaseURL: 'not a valid url',
      geminiModel: 'gemini-4-neon',
    })
    await flushTicks()

    await expect(ctx.apsisWebProviders.testSearch({ providerId: 'brave', query: 'q' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_MISCONFIGURED',
    })
    expect(ctx.apsisWebProviders.getSnapshot().lastError?.where).toBe('web:brave')

    // W08: default testSearch query is neutral ('Apsis') without upstream brand phrase
    await ctx.apsisWebProviders.testSearch({ providerId: 'bocha' })
    expect(capturedQueries.at(-1)).toBe('Apsis')

    // U23: foreground budget exceeded message references apsis-core-infra config cleanly
    ctx.apsisCoreInfra.ledger.record({
      category: WEB_GROUNDING_LEDGER_CATEGORY,
      budgetClass: 'foreground',
      slot: 'custom',
      provider: 'google',
      model: 'gemini-4-neon',
      durationMs: 10,
      status: 'ok',
      usage: { inputTokens: 10, outputTokens: 10 },
    })
    await expect(
      ctx.apsisWebProviders.testSearch({ providerId: 'gemini-grounding', query: 'budget check' }),
    ).rejects.toThrow(/dailyForegroundTokenBudget.*apsis-core-infra/i)

    await ctx.fiber.dispose()
  })

  it('[C03] invalidates prior standalone direct snapshot fetch when binding shared core-infra SSE stream so late rev-1 never overwrites rev-10', async () => {
    let resolveDirectFetch: ((resp: Response) => void) | null = null
    const fetchSpy = vi.fn<typeof fetch>(async () => {
      return new Promise<Response>(resolve => {
        resolveDirectFetch = resolve
      })
    })
    vi.stubGlobal('fetch', fetchSpy)

    const ctx = new Context()
    ctx.provide('locale' as never, {
      register: () => () => {},
      bind: () => (k: string) => k,
    } as never)
    ctx.provide('slots' as never, {
      provideRoot: () => {},
      inject: () => () => {},
      register: () => () => {},
    } as never)
    ctx.provide('configForms' as never, {
      get: () => ({
        subscribe: () => () => {},
        getSnapshot: () => ({ value: {} }),
        set: async () => true,
      }),
    } as never)

    // 1. Mount web-providers client BEFORE apsisCoreInfraClient -> triggers standalone direct fetch
    const clientFork = ctx.plugin(WebProvidersClientPlugin)
    await flushTicks(10)
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    // 2. Mount shared apsisCoreInfraClient and push rev-10 snapshot BEFORE direct fetch resolves
    const sharedTopicStore = createSnapshotStore<ApsisWebProvidersSnapshot | null>({
      revision: 10,
      enableWebSearch: true,
      preferNativeModelSearch: true,
      allowDeepSeekCrossModelSearch: true,
      deepseekApiKeyConfigured: true,
      fallbackThirdPartyProvider: 'auto',
      activeWebSearchProvider: 'apsis-auto',
      activeWebFetchProvider: 'http',
      fetchHealthy: true,
      providers: [],
      currentRoute: { requestedProvider: 'apsis-auto', resolvedProviderId: 'bocha', kind: 'third-party', reason: 'v10' },
      lastSearch: null,
      recentSearches: [],
      lastError: null,
    })
    ctx.provide('apsisCoreInfraClient' as never, {
      topicStore: () => sharedTopicStore,
      refresh: async () => {},
    } as never)
    await flushTicks(15)
    expect(ctx.apsisWebProvidersClient.store.getSnapshot()?.revision).toBe(10)

    // 3. Now release stale direct fetch returning rev-1 -> MUST NOT overwrite rev-10!
    resolveDirectFetch?.(
      makeJsonResponse({
        revision: 1,
        enableWebSearch: false,
        preferNativeModelSearch: false,
        allowDeepSeekCrossModelSearch: false,
        deepseekApiKeyConfigured: false,
        fallbackThirdPartyProvider: 'auto',
        activeWebSearchProvider: 'apsis-auto',
        activeWebFetchProvider: 'http',
        fetchHealthy: false,
        providers: [],
        currentRoute: { requestedProvider: 'apsis-auto', resolvedProviderId: null, kind: 'unconfigured', reason: 'stale-v1' },
        lastSearch: null,
        recentSearches: [],
        lastError: null,
      }),
    )
    await flushTicks(20)
    expect(ctx.apsisWebProvidersClient.store.getSnapshot()?.revision).toBe(10)
    expect(ctx.apsisWebProvidersClient.store.getSnapshot()?.currentRoute.reason).toBe('v10')

    await clientFork.dispose()
    await ctx.fiber.dispose()
  })

  it('[P2 D3-04] strips URL userinfo on Route-A model grounding without injecting dual Authorization Basic headers while keeping SearXNG Basic auth intact', async () => {
    const captured: Array<{ url: string; headers: Record<string, string> }> = []
    const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      const headers = { ...((init?.headers ?? {}) as Record<string, string>) }
      captured.push({ url, headers })

      if (url.includes('claude-relay.example')) {
        return makeJsonResponse({
          content: [
            {
              type: 'web_search_tool_result',
              content: [{ type: 'web_search_result', url: 'https://ant.example/userinfo', title: 'OK' }],
            },
            { type: 'text', text: 'Claude relay ok' },
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
        })
      }
      if (url.includes('gemini-relay.example')) {
        return makeJsonResponse({
          candidates: [
            {
              content: { parts: [{ text: 'Gemini relay ok' }] },
              groundingMetadata: {
                groundingChunks: [{ web: { uri: 'https://gem.example/userinfo', title: 'Gem' } }],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
        })
      }
      if (url.includes('searx-basic.example')) {
        return makeJsonResponse({
          results: [{ url: 'https://searx.example/hit', title: 'SearXNG Hit', content: 'ok' }],
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    creds.seedRef('CUSTOM_CLAUDE_KEY', 'sk-ant-api03-relay-key-123456')
    creds.seedRef('CUSTOM_GEMINI_KEY', 'AIzaRelayGeminiKey12345678901234')

    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
      claudeBaseURL: 'https://proxyuser:proxypass99@claude-relay.example/v1',
      claudeApiKeyEnv: 'CUSTOM_CLAUDE_KEY',
      claudeModel: 'claude-sonnet-5',
      geminiBaseURL: 'https://guser:gpass88@gemini-relay.example/v1beta',
      geminiApiKeyEnv: 'CUSTOM_GEMINI_KEY',
      geminiModel: 'gemini-4-neon',
      searxngBaseURL: 'https://searxuser:searxpass77@searx-basic.example',
    })
    await flushTicks()

    // 1. Claude route: URL userinfo stripped, ONLY x-api-key sent, ZERO Authorization Basic header!
    await ctx.apsisWebProviders.testSearch({ providerId: 'claude-web-search', query: 'claude userinfo' })
    const claudeReq = captured.find(c => c.url.includes('claude-relay.example'))!
    expect(claudeReq.url).toBe('https://claude-relay.example/v1/messages')
    expect(claudeReq.url).not.toContain('proxyuser')
    expect(claudeReq.url).not.toContain('proxypass99')
    expect(claudeReq.headers['x-api-key']).toBe('sk-ant-api03-relay-key-123456')
    expect(Object.keys(claudeReq.headers).map(k => k.toLowerCase())).not.toContain('authorization')

    // 2. Gemini route: URL userinfo stripped, ONLY x-goog-api-key sent, ZERO Authorization Basic header!
    await ctx.apsisWebProviders.testSearch({ providerId: 'gemini-grounding', query: 'gemini userinfo' })
    const gemReq = captured.find(c => c.url.includes('gemini-relay.example'))!
    expect(gemReq.url).not.toContain('guser')
    expect(gemReq.url).not.toContain('gpass88')
    expect(gemReq.headers['x-goog-api-key']).toBe('AIzaRelayGeminiKey12345678901234')
    expect(Object.keys(gemReq.headers).map(k => k.toLowerCase())).not.toContain('authorization')

    // 3. SearXNG third-party search STILL converts URL userinfo into Authorization: Basic!
    await ctx.apsisWebProviders.testSearch({ providerId: 'searxng', query: 'searx userinfo' })
    const searxReq = captured.find(c => c.url.includes('searx-basic.example'))!
    expect(searxReq.url).not.toContain('searxuser')
    expect(searxReq.url).not.toContain('searxpass77')
    expect(searxReq.headers.authorization).toBe(
      `Basic ${Buffer.from('searxuser:searxpass77', 'utf8').toString('base64')}`,
    )

    await ctx.fiber.dispose()
  })
})
