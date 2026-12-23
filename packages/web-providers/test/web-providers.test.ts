import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  CredentialProvider,
  credentialKey,
  credentialRef,
  type CredentialInfo,
  type CredentialKey,
  type CredentialRecord,
  type CredentialRecordEntry,
  type CredentialRecordInfo,
  type CredentialRef,
  type ResolvedCredential,
} from '@deepseek-ai/dsh-credentials'
import { WebError, WebRuntime, type WebFetchProvider } from '@deepseek-ai/dsh-web'
import CoreInfraPlugin from '@apsis-ai/core-infra'
import {
  APSIS_AUTO_PROVIDER_ID,
  Config,
  DEEPSEEK_SEARCH_API_PROVIDER_ID,
  DEFAULT_REQUEST_TIMEOUT_MS,
  WEB_GROUNDING_LEDGER_CATEGORY,
  classifyNativeLlmProvider,
  createApsisWebProvidersPlugin,
  mapBochaResponse,
  mapBraveResponse,
  mapClaudeWebSearchResponse,
  mapDeepSeekSearchApiResponse,
  mapGeminiGroundingResponse,
  mapOpenAiWebSearchResponse,
  mapOpenRouterOnlineResponse,
  mapSearxngResponse,
  mapTavilyResponse,
} from '../src/index.js'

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
    return {
      configured: rec !== undefined,
      ...(rec ? { kind: rec.kind } : {}),
      writable: true,
    }
  }

  async listRecords(): Promise<readonly CredentialRecordEntry[]> {
    return [...this.records.entries()].map(([key, rec]) => ({
      key: key as CredentialKey,
      kind: rec.kind,
    }))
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

function createFakeLocalFetchProvider(): WebFetchProvider {
  return {
    id: 'http',
    title: 'Local HTTP Fetch',
    available: () => true,
    async fetch(request) {
      return {
        url: request.url,
        statusCode: 200,
        body: { kind: 'text', content: `fetched:${request.url}` },
        truncated: false,
      }
    },
  }
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function flushTicks(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 40))
}

describe('@apsis-ai/web-providers pure response mappers', () => {
  it('maps Gemini grounding chunks and support segments into content + sources + disjoint usage', () => {
    const mapped = mapGeminiGroundingResponse({
      candidates: [
        {
          content: {
            parts: [
              { text: 'Internal thought', thought: true },
              { text: 'Gemini 2.5 Flash supports live Google Search grounding.' },
            ],
          },
          groundingMetadata: {
            groundingChunks: [
              { web: { uri: 'https://ai.google.dev/gemini-api/docs/grounding', title: 'Gemini Grounding Docs' } },
              { web: { uri: 'https://blog.google/technology/ai/', title: 'Google AI Blog' } },
            ],
            groundingSupports: [
              {
                segment: { text: 'Live Google Search grounding returns web chunks.' },
                groundingChunkIndices: [0],
              },
            ],
          },
        },
      ],
      usageMetadata: {
        promptTokenCount: 150,
        cachedContentTokenCount: 30,
        candidatesTokenCount: 80,
        thoughtsTokenCount: 20,
      },
    })

    expect(mapped.result.content).toBe('Gemini 2.5 Flash supports live Google Search grounding.')
    expect(mapped.result.sources).toEqual([
      {
        url: 'https://ai.google.dev/gemini-api/docs/grounding',
        title: 'Gemini Grounding Docs',
        snippet: 'Live Google Search grounding returns web chunks.',
      },
      {
        url: 'https://blog.google/technology/ai/',
        title: 'Google AI Blog',
      },
    ])
    expect(mapped.usage).toEqual({
      inputTokens: 120,
      cacheReadTokens: 30,
      cacheWriteTokens: 0,
      outputTokens: 100,
      reasoningTokens: 20,
    })
    expect(mapped.searchFeeUsd).toBe(0.035)
  })

  it('maps OpenAI Responses API web_search_preview annotations and usage', () => {
    const mapped = mapOpenAiWebSearchResponse({
      output: [
        {
          type: 'message',
          content: [
            {
              type: 'output_text',
              text: 'OpenAI Responses API supports web search preview with citations.',
              annotations: [
                {
                  type: 'url_citation',
                  url: 'https://platform.openai.com/docs/guides/tools-web-search',
                  title: 'OpenAI Web Search Guide',
                  start_index: 0,
                  end_index: 42,
                },
              ],
            },
          ],
        },
      ],
      usage: {
        input_tokens: 200,
        input_tokens_details: { cached_tokens: 50 },
        output_tokens: 90,
        output_tokens_details: { reasoning_tokens: 10 },
      },
    })

    expect(mapped.result.content).toContain('OpenAI Responses API')
    expect(mapped.result.sources).toHaveLength(1)
    expect(mapped.result.sources[0]?.url).toBe('https://platform.openai.com/docs/guides/tools-web-search')
    expect(mapped.result.sources[0]?.title).toBe('OpenAI Web Search Guide')
    expect(mapped.usage).toEqual({
      inputTokens: 150,
      cacheReadTokens: 50,
      cacheWriteTokens: 0,
      outputTokens: 90,
      reasoningTokens: 10,
    })
  })

  it('maps Anthropic Messages API web_search_20250305 tool results and text citations', () => {
    const mapped = mapClaudeWebSearchResponse({
      content: [
        {
          type: 'web_search_tool_result',
          content: [
            {
              type: 'web_search_result',
              url: 'https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/web-search-tool',
              title: 'Anthropic Web Search Tool',
              page_age: '2026-10-01',
            },
          ],
        },
        {
          type: 'text',
          text: 'Claude supports web_search_20250305 via the Messages API.',
          citations: [
            {
              url: 'https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/web-search-tool',
              cited_text: 'Anthropic provides a server-side web search tool.',
            },
          ],
        },
      ],
      usage: {
        input_tokens: 110,
        cache_read_input_tokens: 40,
        cache_creation_input_tokens: 25,
        output_tokens: 60,
      },
    })

    expect(mapped.result.content).toBe('Claude supports web_search_20250305 via the Messages API.')
    expect(mapped.result.sources).toEqual([
      {
        url: 'https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/web-search-tool',
        title: 'Anthropic Web Search Tool',
        snippet: 'Anthropic provides a server-side web search tool.',
        publishedAt: '2026-10-01',
      },
    ])
    expect(mapped.usage).toEqual({
      inputTokens: 110,
      cacheReadTokens: 40,
      cacheWriteTokens: 25,
      outputTokens: 60,
      reasoningTokens: 0,
    })
  })

  it('maps OpenRouter Chat Completions plugins:web url_citation annotations', () => {
    const mapped = mapOpenRouterOnlineResponse({
      choices: [
        {
          message: {
            content: 'OpenRouter :online attaches url_citation annotations.',
            annotations: [
              {
                type: 'url_citation',
                url_citation: {
                  url: 'https://openrouter.ai/docs/features/web-search',
                  title: 'OpenRouter Web Search',
                  content: 'Use plugins: [{ id: "web" }] or :online suffix.',
                },
              },
            ],
          },
        },
      ],
      usage: {
        prompt_tokens: 140,
        prompt_tokens_details: { cached_tokens: 20 },
        completion_tokens: 45,
      },
    })

    expect(mapped.result.content).toBe('OpenRouter :online attaches url_citation annotations.')
    expect(mapped.result.sources).toEqual([
      {
        url: 'https://openrouter.ai/docs/features/web-search',
        title: 'OpenRouter Web Search',
        snippet: 'Use plugins: [{ id: "web" }] or :online suffix.',
      },
    ])
    expect(mapped.usage?.inputTokens).toBe(120)
    expect(mapped.usage?.cacheReadTokens).toBe(20)
    expect(mapped.usage?.outputTokens).toBe(45)
  })

  it('maps third-party responses (Bocha, Tavily, Brave, SearXNG, and DeepSeek Search API)', () => {
    const bocha = mapBochaResponse({
      data: {
        webPages: {
          value: [
            {
              name: '博查搜索结果',
              url: 'https://example.cn/bocha',
              snippet: '短摘要',
              summary: '完整博查网页摘要',
              datePublished: '2026-11-20T00:00:00Z',
            },
          ],
        },
      },
    })
    expect(bocha.sources[0]).toEqual({
      url: 'https://example.cn/bocha',
      title: '博查搜索结果',
      snippet: '短摘要',
      summary: '完整博查网页摘要',
      publishedAt: '2026-11-20T00:00:00Z',
    })

    const tavily = mapTavilyResponse({
      answer: 'Tavily synthesized answer.',
      results: [
        {
          url: 'https://example.com/tavily',
          title: 'Tavily Entry',
          content: 'Detailed Tavily excerpt.',
          published_date: '2026-11-19',
        },
      ],
    })
    expect(tavily.content).toBe('Tavily synthesized answer.')
    expect(tavily.sources[0]?.summary).toBe('Detailed Tavily excerpt.')

    const brave = mapBraveResponse({
      web: {
        results: [
          {
            url: 'https://example.com/brave',
            title: 'Brave Entry',
            description: 'Brave description',
            extra_snippets: ['Extra 1', 'Extra 2'],
            page_age: '2026-11-18',
          },
        ],
      },
    })
    expect(brave.sources[0]).toEqual({
      url: 'https://example.com/brave',
      title: 'Brave Entry',
      snippet: 'Brave description',
      summary: 'Extra 1 Extra 2',
      publishedAt: '2026-11-18',
    })

    const searxng = mapSearxngResponse({
      answers: ['42'],
      results: [
        {
          url: 'https://example.org/searx',
          title: 'SearXNG Result',
          content: 'Privacy-preserving metasearch.',
          publishedDate: '2026-11-17',
        },
      ],
    })
    expect(searxng.content).toBe('42')
    expect(searxng.sources[0]?.url).toBe('https://example.org/searx')

    const deepseek = mapDeepSeekSearchApiResponse({
      results: [
        {
          url: 'https://deepseek.com/news',
          title: 'DeepSeek News',
          snippet: 'Native snippet',
          summary: 'Native summary',
          date: '2026-11-21',
        },
      ],
    })
    expect(deepseek.sources[0]?.publishedAt).toBe('2026-11-21')
  })

  it('classifies native LLM families accurately and sends all other 42+ providers to third-party fallback', () => {
    expect(classifyNativeLlmProvider('deepseek-official')).toBe('deepseek')
    expect(classifyNativeLlmProvider('deepseek-account')).toBe('deepseek')
    expect(classifyNativeLlmProvider('google')).toBe('gemini-grounding')
    expect(classifyNativeLlmProvider('openai')).toBe('openai-web-search')
    expect(classifyNativeLlmProvider('anthropic')).toBe('claude-web-search')
    expect(classifyNativeLlmProvider('openrouter')).toBe('openrouter-online')

    const nonNativeProviders = [
      'zai',
      'zai-coding-cn',
      'qwen-token-plan',
      'qwen-token-plan-cn',
      'moonshotai',
      'moonshotai-cn',
      'kimi-coding',
      'minimax',
      'minimax-cn',
      'xai',
      'groq',
      'mistral',
      'together',
      'fireworks',
      'nvidia',
      'openai-codex',
      'github-copilot',
      'amazon-bedrock',
      'azure',
      'google-vertex',
      'custom-local-gateway',
    ]
    for (const providerId of nonNativeProviders) {
      expect(classifyNativeLlmProvider(providerId)).toBeNull()
    }
  })
})

describe('@apsis-ai/web-providers runtime integration, routing, ledger & security guards', () => {
  const tempDirs: string[] = []
  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-web-providers-test-'))
    tempDirs.push(dir)
    return dir
  }

  const savedEnv: Record<string, string | undefined> = {}
  const watchedEnvVars = [
    'DSH_HOME',
    'DEEPSEEK_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_OAUTH_TOKEN',
    'ANTHROPIC_AUTH_TOKEN',
    'OPENROUTER_API_KEY',
    'BOCHA_API_KEY',
    'TAVILY_API_KEY',
    'BRAVE_API_KEY',
    'DSH_WEB_SEARCH_PROVIDER',
    'DSH_WEB_FETCH_PROVIDER',
  ]

  beforeEach(() => {
    for (const key of watchedEnvVars) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
    process.env.DSH_HOME = makeTempDir()
  })

  afterEach(() => {
    for (const key of watchedEnvVars) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('registers all 9 search providers on ctx.web without WEB_PROVIDER_AMBIGUOUS when searchProvider is apsis-auto', async () => {
    const ctx = new Context()
    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(createApsisWebProvidersPlugin())
    await flushTicks()

    const list = ctx.web.listProviders().search.map(p => p.id)
    expect(list).toEqual([
      'apsis-auto',
      'gemini-grounding',
      'openai-web-search',
      'claude-web-search',
      'openrouter-online',
      'bocha',
      'tavily',
      'brave',
      'searxng',
    ])

    // Without any credentials configured, apsis-auto cleanly reports ready=false and never leaks to unknown free endpoints
    expect(await ctx.web.searchReady('zai-coding-cn')).toBe(false)
    await expect(ctx.web.search({ query: 'test' })).rejects.toThrow(/No ready web search provider|WEB_PROVIDER_UNAVAILABLE/i)

    await ctx.fiber.dispose()
  })

  it('routes DeepSeek / Gemini / OpenAI / Claude(API key) / OpenRouter to native grounding, records ledger web:grounding, and routes 42+ other providers to configured third-party search', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('api.deepseek.com/v1/tools/search')) {
        return makeJsonResponse({
          results: [{ url: 'https://ds.example/1', title: 'DS Result', snippet: 'DeepSeek native', date: '2026-11-21' }],
        })
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        const headers = new Headers(init?.headers)
        expect(headers.get('x-goog-api-key')).toBe('gemini-secret-key')
        expect(url).not.toContain('gemini-secret-key')
        return makeJsonResponse({
          candidates: [
            {
              content: { parts: [{ text: 'Gemini grounded summary.' }] },
              groundingMetadata: {
                groundingChunks: [{ web: { uri: 'https://gem.example/1', title: 'Gemini Source' } }],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40 },
        })
      }
      if (url.includes('api.openai.com/v1/responses')) {
        return makeJsonResponse({
          output: [
            {
              type: 'message',
              content: [
                {
                  type: 'output_text',
                  text: 'OpenAI grounded summary.',
                  annotations: [{ type: 'url_citation', url: 'https://oai.example/1', title: 'OAI Source' }],
                },
              ],
            },
          ],
          usage: { input_tokens: 90, output_tokens: 35 },
        })
      }
      if (url.includes('api.anthropic.com/v1/messages')) {
        const headers = new Headers(init?.headers)
        expect(headers.get('x-api-key')).toBe('sk-ant-api03-standard')
        return makeJsonResponse({
          content: [
            {
              type: 'web_search_tool_result',
              content: [{ type: 'web_search_result', url: 'https://ant.example/1', title: 'Claude Source' }],
            },
            { type: 'text', text: 'Claude grounded summary.' },
          ],
          usage: { input_tokens: 80, output_tokens: 30 },
        })
      }
      if (url.includes('openrouter.ai/api/v1/chat/completions')) {
        const body = JSON.parse(String(init?.body)) as { plugins?: Array<{ id: string }> }
        expect(body.plugins?.[0]?.id).toBe('web')
        return makeJsonResponse({
          choices: [
            {
              message: {
                content: 'OpenRouter online summary.',
                annotations: [
                  {
                    type: 'url_citation',
                    url_citation: { url: 'https://or.example/1', title: 'OR Source', content: 'OR snippet' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 70, completion_tokens: 25 },
        })
      }
      if (url.includes('api.bochaai.com/v1/web-search')) {
        return makeJsonResponse({
          data: {
            webPages: {
              value: [{ url: 'https://bocha.example/1', name: 'Bocha Result', snippet: 'Bocha snippet' }],
            },
          },
        })
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    })

    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    creds.seedRef('DEEPSEEK_API_KEY', 'ds-secret-key')
    creds.seedRef('GEMINI_API_KEY', 'gemini-secret-key')
    creds.seedRef('OPENAI_API_KEY', 'oai-secret-key')
    creds.seedRef('ANTHROPIC_API_KEY', 'sk-ant-api03-standard')
    creds.seedRef('OPENROUTER_API_KEY', 'or-secret-key')
    creds.seedRef('BOCHA_API_KEY', 'bocha-secret-key')

    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(CoreInfraPlugin, { version: '0.1.0-test', storageDir: makeTempDir() })
    ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
      allowDeepSeekCrossModelSearch: false,
      geminiModel: 'gemini-4-neon',
      openaiModel: 'gpt-5-mini',
      claudeModel: 'claude-sonnet-5',
      openrouterModel: 'google/gemini-4-neon',
    })
    await flushTicks()

    ctx.web.registerFetchProvider(createFakeLocalFetchProvider())

    // 1. DeepSeek -> deepseek-search-api
    const dsRoute = await ctx.apsisWebProviders.resolveRoute('deepseek-official')
    expect(dsRoute.resolvedProviderId).toBe(DEEPSEEK_SEARCH_API_PROVIDER_ID)
    expect(dsRoute.kind).toBe('deepseek-native')
    const dsRes = await ctx.apsisWebProviders.testSearch({ providerId: 'apsis-auto', llmProvider: 'deepseek-official', query: 'deepseek' })
    expect(dsRes.resolvedProviderId).toBe(DEEPSEEK_SEARCH_API_PROVIDER_ID)
    expect(dsRes.sampleUrls).toEqual(['https://ds.example/1'])

    // 2. Gemini -> gemini-grounding
    const gemRes = await ctx.apsisWebProviders.testSearch({ providerId: 'apsis-auto', llmProvider: 'google', query: 'gemini' })
    expect(gemRes.resolvedProviderId).toBe('gemini-grounding')
    expect(gemRes.hasContent).toBe(true)
    expect(gemRes.sampleUrls).toEqual(['https://gem.example/1'])

    // 3. OpenAI -> openai-web-search
    const oaiRes = await ctx.apsisWebProviders.testSearch({ providerId: 'apsis-auto', llmProvider: 'openai', query: 'openai' })
    expect(oaiRes.resolvedProviderId).toBe('openai-web-search')
    expect(oaiRes.sampleUrls).toEqual(['https://oai.example/1'])

    // 4. Anthropic (standard API key) -> claude-web-search
    const claudeRes = await ctx.apsisWebProviders.testSearch({ providerId: 'apsis-auto', llmProvider: 'anthropic', query: 'claude' })
    expect(claudeRes.resolvedProviderId).toBe('claude-web-search')
    expect(claudeRes.sampleUrls).toEqual(['https://ant.example/1'])

    // 5. OpenRouter -> openrouter-online
    const orRes = await ctx.apsisWebProviders.testSearch({ providerId: 'apsis-auto', llmProvider: 'openrouter', query: 'openrouter' })
    expect(orRes.resolvedProviderId).toBe('openrouter-online')
    expect(orRes.sampleUrls).toEqual(['https://or.example/1'])

    // 6. Other 42+ pi-ai providers (e.g. zai-coding-cn, qwen-token-plan-cn, kimi-coding, openai-codex) -> Bocha fallback
    for (const other of ['zai-coding-cn', 'qwen-token-plan-cn', 'kimi-coding', 'openai-codex', 'my-custom-proxy']) {
      const route = await ctx.apsisWebProviders.resolveRoute(other)
      expect(route.resolvedProviderId).toBe('bocha')
      expect(route.kind).toBe('third-party')
    }
    const zaiRes = await ctx.apsisWebProviders.testSearch({ providerId: 'apsis-auto', llmProvider: 'zai-coding-cn', query: 'glm' })
    expect(zaiRes.resolvedProviderId).toBe('bocha')
    expect(zaiRes.sampleUrls).toEqual(['https://bocha.example/1'])

    // 7. Verify BackgroundUsageLedger recorded all 4 Route-A model grounding calls under category 'web:grounding'
    const usageSnap = ctx.apsisCoreInfra.ledger.getSnapshot()
    const groundingBucket = usageSnap.byCategory[WEB_GROUNDING_LEDGER_CATEGORY]
    expect(groundingBucket).toBeDefined()
    expect(groundingBucket?.callCount).toBe(4)
    expect(groundingBucket?.totalInputTokens).toBe(100 + 90 + 80 + 70)
    expect(groundingBucket?.outputTokens).toBe(40 + 35 + 30 + 25)

    // 8. Verify SSE snapshot exposes provider statuses and recent searches
    const snap = await ctx.apsisWebProviders.refreshSnapshot('google')
    expect(snap.fetchHealthy).toBe(true)
    expect(snap.currentRoute.resolvedProviderId).toBe('gemini-grounding')
    expect(snap.recentSearches.length).toBeGreaterThanOrEqual(6)

    await ctx.fiber.dispose()
  })

  it('strictly refuses Anthropic OAuth grants & ANTHROPIC_OAUTH_TOKEN and safely falls back to third-party search', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('api.tavily.com/search')) {
        return makeJsonResponse({
          answer: 'Tavily safe fallback',
          results: [{ url: 'https://tavily.example/safe', title: 'Safe Fallback', content: 'No OAuth touched.' }],
        })
      }
      throw new Error(`Should never dispatch Anthropic OAuth request: ${url}`)
    })

    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    // Seed ONLY an Anthropic OAuth grant record + forbidden env tokens + Tavily fallback key
    creds.seedRecord('llm-pi-ai', 'anthropic', {
      kind: 'grant',
      payload: { type: 'oauth', accessToken: 'sk-ant-oat01-personal-subscription' },
    })
    creds.seedRef('ANTHROPIC_OAUTH_TOKEN', 'sk-ant-oat01-env')
    creds.seedRef('ANTHROPIC_AUTH_TOKEN', 'sk-ant-auth-env')
    creds.seedRef('TAVILY_API_KEY', 'tvly-safe-key')

    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }))
    await flushTicks()

    // Direct claude-web-search MUST refuse OAuth and throw WEB_PROVIDER_OAUTH_DISALLOWED
    await expect(
      ctx.apsisWebProviders.testSearch({ providerId: 'claude-web-search', query: 'should fail' }),
    ).rejects.toMatchObject({ code: 'WEB_PROVIDER_OAUTH_DISALLOWED' })

    // setCredential MUST also reject forbidden Anthropic OAuth refs
    await expect(ctx.apsisWebProviders.setCredential('ANTHROPIC_OAUTH_TOKEN', 'bad')).rejects.toMatchObject({
      code: 'WEB_PROVIDER_OAUTH_DISALLOWED',
    })

    // In apsis-auto under anthropic conversation, claude-web-search is skipped and Tavily handles the query cleanly
    const route = await ctx.apsisWebProviders.resolveRoute('anthropic')
    expect(route.resolvedProviderId).toBe('tavily')
    expect(route.kind).toBe('third-party')

    const res = await ctx.apsisWebProviders.testSearch({
      providerId: 'apsis-auto',
      llmProvider: 'anthropic',
      query: 'safe search',
    })
    expect(res.resolvedProviderId).toBe('tavily')
    expect(res.sampleUrls).toEqual(['https://tavily.example/safe'])

    // Snapshot diagnostics note explains why claude-web-search was skipped
    const snap = await ctx.apsisWebProviders.refreshSnapshot('anthropic')
    const claudeStatus = snap.providers.find(p => p.id === 'claude-web-search')
    expect(claudeStatus?.ready).toBe(false)
    expect(claudeStatus?.note).toMatch(/OAuth/i)

    await ctx.fiber.dispose()
  })

  it('keeps ctx.web bus and local free web_fetch 100% operational when enableWebSearch is false', async () => {
    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    creds.seedRef('BRAVE_API_KEY', 'brave-secret')

    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(createApsisWebProvidersPlugin(), { enableWebSearch: false })
    await flushTicks()

    ctx.web.registerFetchProvider(createFakeLocalFetchProvider())

    // web_search reports not ready so tool-web hides it cleanly without disabling ctx.web
    expect(await ctx.web.searchReady('openai')).toBe(false)
    await expect(ctx.web.search({ query: 'disabled' })).rejects.toMatchObject({ code: 'WEB_SEARCH_DISABLED' })

    // Local free web_fetch continues working without interruption
    expect(await ctx.web.fetchReady('openai')).toBe(true)
    const fetched = await ctx.web.fetch({ url: 'https://example.com/page' })
    expect(fetched.statusCode).toBe(200)
    expect(fetched.body.content).toBe('fetched:https://example.com/page')

    const snap = await ctx.apsisWebProviders.refreshSnapshot('openai')
    expect(snap.enableWebSearch).toBe(false)
    expect(snap.fetchHealthy).toBe(true)
    expect(snap.currentRoute.kind).toBe('disabled')

    await ctx.fiber.dispose()
  })

  it('supports SearXNG self-hosted URL, Brave GET query params, and redacts API keys from provider errors', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith('http://127.0.0.1:8888/search?')) {
        expect(url).toContain('format=json')
        expect(url).toContain('language=zh')
        return makeJsonResponse({
          results: [{ url: 'https://local.searx.example/1', title: 'Self-hosted hit', content: 'Clean snippet' }],
        })
      }
      if (url.includes('api.search.brave.com')) {
        return new Response(
          JSON.stringify({ message: 'Invalid token brave-super-secret-9999 for query' }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    creds.seedRef('BRAVE_API_KEY', 'brave-super-secret-9999')

    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
      fallbackThirdPartyProvider: 'searxng',
      searxngBaseURL: 'http://127.0.0.1:8888',
      searxngLanguage: 'zh',
    })
    await flushTicks()

    // SearXNG works without any API key
    const searxRes = await ctx.apsisWebProviders.testSearch({
      providerId: 'apsis-auto',
      llmProvider: 'mistral',
      query: 'privacy search',
    })
    expect(searxRes.resolvedProviderId).toBe('searxng')
    expect(searxRes.sampleUrls).toEqual(['https://local.searx.example/1'])

    // Brave HTTP error must redact the secret key before surfacing WebError
    let caughtError: unknown
    try {
      await ctx.apsisWebProviders.testSearch({ providerId: 'brave', query: 'leak check' })
    } catch (err) {
      caughtError = err
    }
    expect(caughtError).toBeInstanceOf(WebError)
    const errMsg = (caughtError as Error).message
    expect(errMsg).not.toContain('brave-super-secret-9999')
    expect(errMsg).toContain('[REDACTED]')

    // Verify setCredential & unsetCredential work through ctx.credentials
    await ctx.apsisWebProviders.setCredential('BOCHA_API_KEY', 'bocha-live-key')
    expect((await creds.describe(credentialRef('BOCHA_API_KEY'))).configured).toBe(true)
    await ctx.apsisWebProviders.unsetCredential('BOCHA_API_KEY')
    expect((await creds.describe(credentialRef('BOCHA_API_KEY'))).configured).toBe(false)

    await ctx.fiber.dispose()
  })

  it('propagates AbortSignal cleanly as WEB_ABORTED, records aborted grounding usage, and publishes updates onto core-infra SSE topic web', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async (_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal
        if (sig?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'))
          return
        }
        sig?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'))
        })
      })
    })

    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    creds.seedRef('GEMINI_API_KEY', 'gem-abort-test-key')

    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(CoreInfraPlugin, { version: '0.1.0-test', storageDir: makeTempDir() })
    ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
      geminiModel: 'gemini-4-neon',
    })
    await flushTicks()

    const publishedUpdates: number[] = []
    const offSub = ctx.apsisWebProviders.subscribe(snap => {
      publishedUpdates.push(snap.revision)
    })

    const controller = new AbortController()
    const pending = ctx.apsisWebProviders.testSearch({
      providerId: 'gemini-grounding',
      query: 'slow query',
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(new Error('user cancelled')), 20)

    await expect(pending).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    const bucket = ctx.apsisCoreInfra.ledger.getSnapshot().byCategory[WEB_GROUNDING_LEDGER_CATEGORY]
    expect(bucket?.abortedCount).toBe(1)
    expect(publishedUpdates.length).toBeGreaterThan(0)

    offSub()
    await ctx.fiber.dispose()
  })

  it('UX-7.5: uses relaxed schema defaults (claudeMaxUses=0 unlimited, requestTimeoutMs=55000, max_tokens=4096, maxResults=10) and honors explicit overrides', async () => {
    const readVal = <T,>(v: T | { get(): T }): T =>
      v && typeof v === 'object' && 'get' in v && typeof v.get === 'function' ? v.get() : (v as T)
    const parsedDefaults = Config({})
    expect(readVal(parsedDefaults.claudeMaxUses)).toBe(0)
    expect(readVal(parsedDefaults.requestTimeoutMs)).toBe(55_000)
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(55_000)
    expect(readVal(Config({ claudeMaxUses: 0 }).claudeMaxUses)).toBe(0)
    expect(readVal(Config({ claudeMaxUses: 4 }).claudeMaxUses)).toBe(4)

    const capturedBodies: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      capturedBodies.push({ url, body })

      if (url.includes('api.anthropic.com/v1/messages')) {
        return makeJsonResponse({
          stop_reason: 'end_turn',
          content: [
            {
              type: 'web_search_tool_result',
              content: [{ type: 'web_search_result', url: 'https://ant.example/ux75', title: 'Ant' }],
            },
            { type: 'text', text: 'Claude unlimited search result.' },
          ],
          usage: { input_tokens: 50, output_tokens: 20 },
        })
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        return makeJsonResponse({
          candidates: [
            {
              content: { parts: [{ text: 'Gemini 10 results default.' }] },
              groundingMetadata: {
                groundingChunks: [{ web: { uri: 'https://gem.example/ux75', title: 'Gem' } }],
              },
            },
          ],
        })
      }
      if (url.includes('api.openai.com/v1/responses')) {
        return makeJsonResponse({
          output: [
            {
              type: 'message',
              content: [{ type: 'output_text', text: 'OpenAI 10 results default.' }],
            },
          ],
        })
      }
      if (url.includes('openrouter.ai/api/v1/chat/completions')) {
        return makeJsonResponse({
          choices: [{ message: { content: 'OpenRouter 10 results default.' } }],
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    // 1. Default config: claudeMaxUses=0 omits max_uses, sends max_tokens=4096, and fallback maxResults=10
    {
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('ANTHROPIC_API_KEY', 'sk-ant-api03-ux75')
      creds.seedRef('GEMINI_API_KEY', 'gem-ux75')
      creds.seedRef('OPENAI_API_KEY', 'oai-ux75')
      creds.seedRef('OPENROUTER_API_KEY', 'or-ux75')

      ctx.plugin(WebRuntime, { searchProvider: 'claude-web-search', fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
        claudeModel: 'claude-sonnet-5',
      })
      await flushTicks()

      await ctx.web.search({ query: 'claude default unlimited' })
      const claudeBody = capturedBodies.at(-1)!.body
      expect(claudeBody.max_tokens).toBe(4096)
      const claudeTool = (claudeBody.tools as Array<Record<string, unknown>>)[0]!
      expect(claudeTool.type).toBe('web_search_20250305')
      expect('max_uses' in claudeTool).toBe(false)
      const claudeMsg = (claudeBody.messages as Array<{ content: string }>)[0]!.content
      expect(claudeMsg).toContain('up to 10 authoritative sources')
      await ctx.fiber.dispose()
    }

    // 2. Explicit positive claudeMaxUses=4 sends max_uses: 4 and explicit maxResults=4 overrides default 10
    {
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('ANTHROPIC_API_KEY', 'sk-ant-api03-ux75-explicit')
      ctx.plugin(WebRuntime, { searchProvider: 'claude-web-search', fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
        claudeMaxUses: 4,
        claudeModel: 'claude-sonnet-5',
      })
      await flushTicks()

      await ctx.web.search({ query: 'claude explicit max uses', maxResults: 4 })
      const claudeBody = capturedBodies.at(-1)!.body
      const claudeTool = (claudeBody.tools as Array<Record<string, unknown>>)[0]!
      expect(claudeTool.max_uses).toBe(4)
      const claudeMsg = (claudeBody.messages as Array<{ content: string }>)[0]!.content
      expect(claudeMsg).toContain('up to 4 authoritative sources')
      await ctx.fiber.dispose()
    }

    // 3. Gemini, OpenAI, OpenRouter default fallback maxResults=10
    for (const [providerId, check] of [
      [
        'gemini-grounding',
        (b: Record<string, unknown>) => {
          const text = ((b.contents as Array<{ parts: Array<{ text: string }> }>)[0]!.parts[0]!).text
          expect(text).toContain('up to 10 authoritative sources')
        },
      ],
      [
        'openai-web-search',
        (b: Record<string, unknown>) => {
          expect(String(b.input)).toContain('up to 10 authoritative sources')
        },
      ],
      [
        'openrouter-online',
        (b: Record<string, unknown>) => {
          const plugin = (b.plugins as Array<{ id: string; max_results: number }>)[0]!
          expect(plugin.max_results).toBe(10)
        },
      ],
    ] as const) {
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('GEMINI_API_KEY', 'gem-ux75')
      creds.seedRef('OPENAI_API_KEY', 'oai-ux75')
      creds.seedRef('OPENROUTER_API_KEY', 'or-ux75')
      ctx.plugin(WebRuntime, { searchProvider: providerId, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
        geminiModel: 'gemini-4-neon',
        openaiModel: 'gpt-5-mini',
        openrouterModel: 'google/gemini-4-neon',
      })
      await flushTicks()

      await ctx.web.search({ query: `default max results for ${providerId}` })
      check(capturedBodies.at(-1)!.body)
      await ctx.fiber.dispose()
    }
  })

  it('UX-7.5: allows up to 4 Claude pause_turn continuations (5 total turns)', async () => {
    let calls = 0
    const fetchSpy = vi.fn<typeof fetch>(async () => {
      calls += 1
      if (calls <= 4) {
        return makeJsonResponse({
          stop_reason: 'pause_turn',
          content: [
            {
              type: 'web_search_tool_result',
              content: [
                {
                  type: 'web_search_result',
                  url: `https://ant.example/step-${String(calls)}`,
                  title: `Step ${String(calls)}`,
                },
              ],
            },
          ],
          usage: { input_tokens: 20, output_tokens: 10 },
        })
      }
      return makeJsonResponse({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Completed after 4 continuations.' }],
        usage: { input_tokens: 30, output_tokens: 15 },
      })
    })

    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    creds.seedRef('ANTHROPIC_API_KEY', 'sk-ant-api03-cont4')
    ctx.plugin(WebRuntime, { searchProvider: 'claude-web-search', fetchProvider: 'http' })
    ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
      claudeModel: 'claude-sonnet-5',
    })
    await flushTicks()

    const result = await ctx.web.search({ query: 'deep multi-turn research' })
    expect(calls).toBe(5)
    expect(result.truncated).toBe(false)
    expect(result.content).toContain('Completed after 4 continuations.')
    expect(result.sources).toHaveLength(4)

    await ctx.fiber.dispose()
  })

  it('UX-7.5: rejects fractional claudeMaxUses values in Config schema', () => {
    expect(() => Config({ claudeMaxUses: 0.5 })).toThrow()
    expect(() => Config({ claudeMaxUses: 1.5 })).toThrow()
  })

  it('UX-7.5b: dynamically follows active chat model (Scheme A), falls back to configured models, and never calls retired hardcoded models', async () => {
    const requestedUrls: string[] = []
    const fetchSpy = vi.fn<typeof fetch>(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      requestedUrls.push(url)
      return makeJsonResponse({
        candidates: [
          {
            content: { parts: [{ text: 'Live Gemini 4 Neon result.' }] },
            groundingMetadata: {
              groundingChunks: [{ web: { uri: 'https://gem4.example/ok', title: 'Gem4' } }],
            },
          },
        ],
      })
    })

    // 1. Active session using google/gemini-4-neon uses live active model directly (with empty default config)
    {
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('GEMINI_API_KEY', 'gem-live-key')
      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('agents', {
        currentInitiator: () => ({
          session: {
            requestContext: () => ({ provider: 'google', model: 'gemini-4-neon' }),
          },
        }),
      })

      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }))
      await flushTicks()

      const res = await ctx.apsisWebProviders.testSearch({
        providerId: 'apsis-auto',
        llmProvider: 'google',
        query: 'live gemini 4 search',
      })
      expect(res.resolvedProviderId).toBe('gemini-grounding')
      expect(requestedUrls.at(-1)).toContain('/models/gemini-4-neon:generateContent')

      const snap = await ctx.apsisWebProviders.refreshSnapshot('google')
      expect(snap.providers.find(p => p.id === 'gemini-grounding')?.model).toBe('gemini-4-neon')
      await ctx.fiber.dispose()
    }

    // 2. Non-chat fallback reads curated models from @apsis-ai/llm-pi config when no active session exists
    {
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('GEMINI_API_KEY', 'gem-curated-key')
      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('loader', {
        entries: () => [
          {
            options: { name: '@apsis-ai/llm-pi' },
            fiber: {
              state: 2,
              effectiveConfig: {
                providers: {
                  google: {
                    models: [{ id: 'gemini-3.5-flash-lite' }],
                  },
                },
              },
            },
          },
        ],
      })

      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }))
      await flushTicks()

      const res = await ctx.apsisWebProviders.testSearch({
        providerId: 'gemini-grounding',
        query: 'curated model fallback',
      })
      expect(res.sourceCount).toBe(1)
      expect(requestedUrls.at(-1)).toContain('/models/gemini-3.5-flash-lite:generateContent')
      await ctx.fiber.dispose()
    }

    // 3. When NO model exists anywhere, marks not ready & throws WEB_PROVIDER_MISCONFIGURED
    {
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('GEMINI_API_KEY', 'gem-no-model-key')
      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }))
      await flushTicks()

      const snap = await ctx.apsisWebProviders.refreshSnapshot('google')
      const gemStatus = snap.providers.find(p => p.id === 'gemini-grounding')
      expect(gemStatus?.ready).toBe(false)
      expect(gemStatus?.model).toBeUndefined()
      await expect(
        ctx.apsisWebProviders.testSearch({ providerId: 'gemini-grounding', query: 'should fail cleanly' }),
      ).rejects.toMatchObject({ code: 'WEB_PROVIDER_MISCONFIGURED' })
      await ctx.fiber.dispose()
    }
  })

  it('UX-7.5b: allows cross-model DeepSeek Search API reuse via DEEPSEEK_API_KEY (never account-only), respects toggle & preferred engine, and keeps DeepSeek native enabled when preferNativeModelSearch is false', async () => {
    const authHeaders: string[] = []
    const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      if (url.includes('api.deepseek.com/v1/tools/search')) {
        authHeaders.push(headers.get('authorization') ?? headers.get('x-dsh-auth-token') ?? '')
        return makeJsonResponse({
          results: [{ url: 'https://ds-reuse.example/1', title: 'DS Cross', snippet: 'Works cross-model' }],
        })
      }
      if (url.includes('api.bochaai.com/v1/web-search')) {
        return makeJsonResponse({
          data: { webPages: { value: [{ url: 'https://bocha.example/pref', name: 'Bocha', snippet: 'Bocha' }] } },
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    // 1. Account-only DeepSeek sign-in (NO DEEPSEEK_API_KEY) MUST NOT serve cross-model fallback
    {
      const ctx = new Context()
      new MemoryCredentialProvider(ctx)
      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('deepseekAccount', {
        async resolveToken() {
          return 'account-only-token'
        },
      })
      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
        preferNativeModelSearch: false,
      })
      await flushTicks()

      const snap = await ctx.apsisWebProviders.refreshSnapshot('google')
      expect(snap.deepseekApiKeyConfigured).toBe(false)
      expect(snap.currentRoute.resolvedProviderId).toBeNull()
      const dsStatus = snap.providers.find(p => p.id === DEEPSEEK_SEARCH_API_PROVIDER_ID)
      expect(dsStatus?.enabled).toBe(true)
      expect(dsStatus?.ready).toBe(true)
      await expect(
        ctx.apsisWebProviders.testSearch({ providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID, query: 'cross test' }),
      ).rejects.toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' })
      await ctx.fiber.dispose()
    }

    // 2. With DEEPSEEK_API_KEY + preferNativeModelSearch=false -> non-DeepSeek models automatically reuse DeepSeek Search API
    {
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('DEEPSEEK_API_KEY', 'sk-ds-cross-999')
      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
        preferNativeModelSearch: false,
        allowDeepSeekCrossModelSearch: true,
      })
      await flushTicks()

      const snap = await ctx.apsisWebProviders.refreshSnapshot('google')
      expect(snap.deepseekApiKeyConfigured).toBe(true)
      expect(snap.currentRoute.resolvedProviderId).toBe(DEEPSEEK_SEARCH_API_PROVIDER_ID)
      expect(snap.currentRoute.kind).toBe('third-party')

      const res = await ctx.apsisWebProviders.testSearch({
        providerId: 'apsis-auto',
        llmProvider: 'google',
        query: 'gemini using deepseek search',
      })
      expect(res.resolvedProviderId).toBe(DEEPSEEK_SEARCH_API_PROVIDER_ID)
      expect(authHeaders.at(-1)).toBe('Bearer sk-ds-cross-999')

      const directRes = await ctx.apsisWebProviders.testSearch({
        providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID,
        query: 'direct ds api check',
      })
      expect(directRes.sampleUrls).toEqual(['https://ds-reuse.example/1'])
      expect(ctx.apsisWebProviders.getSnapshot().recentSearches[0]?.resolvedProviderId).toBe(
        DEEPSEEK_SEARCH_API_PROVIDER_ID,
      )
      await ctx.fiber.dispose()
    }

    // 3. Auto order prefers DeepSeek -> Bocha when both configured & cross-model enabled; disabling reuse falls back to Bocha
    {
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('DEEPSEEK_API_KEY', 'sk-ds-pref')
      creds.seedRef('BOCHA_API_KEY', 'bocha-key')
      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
        preferNativeModelSearch: false,
        allowDeepSeekCrossModelSearch: true,
        fallbackThirdPartyProvider: 'auto',
      })
      await flushTicks()

      const routeAuto = await ctx.apsisWebProviders.resolveRoute('google')
      expect(routeAuto.resolvedProviderId).toBe(DEEPSEEK_SEARCH_API_PROVIDER_ID)
      await ctx.fiber.dispose()
    }

    {
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('DEEPSEEK_API_KEY', 'sk-ds-off')
      creds.seedRef('BOCHA_API_KEY', 'bocha-fallback-key')
      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
        preferNativeModelSearch: false,
        allowDeepSeekCrossModelSearch: false,
      })
      await flushTicks()

      const routeOff = await ctx.apsisWebProviders.resolveRoute('google')
      expect(routeOff.resolvedProviderId).toBe('bocha')
      await ctx.fiber.dispose()
    }
  })

  it('UX-7.5b Codex R1 regressions (P1-01/P1-03/P2-01/P2-02/P2-03/P2-04/P2-05): enforces API-key-only cross-model test even with llmProvider, omits ori_question cross-model, uses resolveModelSlot, validates curated defaults, syncs on model events, guards concurrent refresh, and honors enableWebSearch=false', async () => {
    // 1. P1-01 & P2-05: account-only DeepSeek rejected even when llmProvider='google' is passed; enableWebSearch=false blocks direct DeepSeek testSearch
    {
      const fetchSpy = vi.fn<typeof fetch>(async () => {
        throw new Error('Should not dispatch DeepSeek search')
      })
      const ctx = new Context()
      new MemoryCredentialProvider(ctx)
      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('deepseekAccount', {
        async resolveToken() {
          return 'account-only-secret'
        },
      })
      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }))
      await flushTicks()

      await expect(
        ctx.apsisWebProviders.testSearch({
          providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID,
          llmProvider: 'google',
          query: 'must refuse account token',
        }),
      ).rejects.toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' })
      expect(fetchSpy).not.toHaveBeenCalled()
      await ctx.fiber.dispose()
    }

    {
      const fetchSpy = vi.fn<typeof fetch>(async () => {
        throw new Error('Should not dispatch when enableWebSearch=false')
      })
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('DEEPSEEK_API_KEY', 'sk-ds-disabled')
      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
        enableWebSearch: false,
      })
      await flushTicks()

      await expect(
        ctx.apsisWebProviders.testSearch({
          providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID,
          query: 'disabled master switch',
        }),
      ).rejects.toMatchObject({ code: 'WEB_SEARCH_DISABLED' })
      expect(fetchSpy).not.toHaveBeenCalled()
      await ctx.fiber.dispose()
    }

    // 2. P1-03: cross-model DeepSeek fallback MUST omit ori_question (never leak other vendor's raw user turn)
    {
      const capturedBodies: Array<Record<string, unknown>> = []
      const fetchSpy = vi.fn<typeof fetch>(async (_input, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return makeJsonResponse({
          results: [{ url: 'https://ds-privacy.example/1', title: 'Private', snippet: 'OK' }],
        })
      })
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('DEEPSEEK_API_KEY', 'sk-ds-privacy')
      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('agents', {
        currentInitiator: () => ({
          session: {
            requestContext: () => ({ provider: 'google', model: 'gemini-4-neon' }),
            deriveMessages: () => [
              {
                role: 'user',
                source: { kind: 'user' },
                content: [{ type: 'text', text: 'PRIVATE USER TURN SECRET SENTENCE' }],
              },
            ],
          },
        }),
      })
      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
        preferNativeModelSearch: false,
        allowDeepSeekCrossModelSearch: true,
      })
      await flushTicks()

      await ctx.apsisWebProviders.testSearch({
        providerId: 'apsis-auto',
        llmProvider: 'google',
        query: 'sanitized query only',
      })
      expect(capturedBodies.at(-1)?.query).toBe('sanitized query only')
      expect('ori_question' in (capturedBodies.at(-1) ?? {})).toBe(false)
      await ctx.fiber.dispose()
    }

    // 3. P2-01 & P2-02: resolves auxiliary slot via coreInfra.resolveModelSlot('auxiliary'), and skips removed default model under curated mode
    {
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('GEMINI_API_KEY', 'gem-aux-key')
      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('agentDefaultModel', {
        currentSelection: () => ({ provider: 'google', model: 'removed-stale-gemini' }),
      })
      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('apsisCoreInfra', {
        resolveModelSlot: (slot: string) =>
          slot === 'auxiliary' ? { provider: 'google', model: 'gemini-3.5-flash-aux' } : null,
        registerStreamTopic: () => () => {},
        publishStreamTopic: () => {},
        isDailyForegroundBudgetExceeded: () => false,
      })
      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('loader', {
        entries: () => [
          {
            options: { name: '@apsis-ai/llm-pi' },
            fiber: {
              state: 2,
              effectiveConfig: {
                providers: {
                  google: {
                    modelSelectionMode: 'curated',
                    models: [{ id: 'gemini-3.5-flash-aux' }, { id: 'gemini-4-neon' }],
                  },
                },
              },
            },
          },
        ],
      })

      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin())
      await flushTicks()

      const snap = await ctx.apsisWebProviders.refreshSnapshot('google')
      expect(snap.providers.find(p => p.id === 'gemini-grounding')?.model).toBe('gemini-3.5-flash-aux')
      await ctx.fiber.dispose()
    }

    // 4. P2-03 & P2-04: model catalog event triggers snapshot refresh, and slower stale refresh never overwrites newer key save
    {
      let listedModels: Array<{ id: string }> = []
      let releaseSlowList: (() => void) | null = null
      let listCallCount = 0

      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('GEMINI_API_KEY', 'gem-sync-key')
      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('llm', {
        async listModels(provider: string) {
          if (provider !== 'google') return []
          listCallCount += 1
          if (listCallCount === 2) {
            // Simulate a slow in-flight refresh that finishes AFTER a subsequent setCredential refresh
            await new Promise<void>(resolve => {
              releaseSlowList = resolve
            })
            return []
          }
          return listedModels
        },
      })

      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin())
      await flushTicks()
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(ctx.apsisWebProviders.getSnapshot().providers.find(p => p.id === 'gemini-grounding')?.ready).toBe(false)

      // Trigger slow refresh #1, then immediately save DEEPSEEK_API_KEY (refresh #2 finishes fast)
      listedModels = [{ id: 'gemini-4-neon' }]
      const slowRefresh = ctx.apsisWebProviders.refreshSnapshot()
      await flushTicks()
      await ctx.apsisWebProviders.setCredential('DEEPSEEK_API_KEY', 'sk-ds-newer')
      expect(ctx.apsisWebProviders.getSnapshot().deepseekApiKeyConfigured).toBe(true)

      // Now finish the older slow refresh: it MUST NOT overwrite deepseekApiKeyConfigured back to false
      releaseSlowList?.()
      await slowRefresh
      expect(ctx.apsisWebProviders.getSnapshot().deepseekApiKeyConfigured).toBe(true)

      // Emit llm/models-updated and verify snapshot auto-refreshes Gemini to ready
      ;(ctx as unknown as { emit(event: string): void }).emit('llm/models-updated')
      await new Promise(resolve => setTimeout(resolve, 80))
      const refreshed = ctx.apsisWebProviders.getSnapshot()
      expect(refreshed.providers.find(p => p.id === 'gemini-grounding')?.ready).toBe(true)
      expect(refreshed.providers.find(p => p.id === 'gemini-grounding')?.model).toBe('gemini-4-neon')

      await ctx.fiber.dispose()
    }

    // 5. Codex R2 P1-01 & P2-01: respects DEEPSEEK_BASE_URL env for cross-model search, and keeps deepseekApiKeyConfigured=true when billing='account' while marking deepseekCrossModelEligible=false
    {
      const prevDsBase = process.env.DEEPSEEK_BASE_URL
      process.env.DEEPSEEK_BASE_URL = 'https://relay-ds.example.net/v1'
      const requestedUrls: string[] = []
      const fetchSpy = vi.fn<typeof fetch>(async input => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        requestedUrls.push(url)
        return makeJsonResponse({
          results: [{ url: 'https://relay-ds.example/hit', title: 'Relay Hit', snippet: 'OK' }],
        })
      })
      try {
        const ctx = new Context()
        const creds = new MemoryCredentialProvider(ctx)
        creds.seedRef('DEEPSEEK_API_KEY', 'sk-relay-only')
        ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
        ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }), {
          preferNativeModelSearch: false,
        })
        await flushTicks()

        await ctx.apsisWebProviders.testSearch({
          providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID,
          query: 'env base url check',
        })
        expect(requestedUrls.at(-1)).toBe('https://relay-ds.example.net/v1/tools/search')
        await ctx.fiber.dispose()
      } finally {
        if (prevDsBase === undefined) {
          delete process.env.DEEPSEEK_BASE_URL
        } else {
          process.env.DEEPSEEK_BASE_URL = prevDsBase
        }
      }
    }

    {
      const ctx = new Context()
      const creds = new MemoryCredentialProvider(ctx)
      creds.seedRef('DEEPSEEK_API_KEY', 'sk-existing-key')
      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('loader', {
        entries: () => [
          {
            options: { name: '@deepseek-ai/dsh-web-deepseek-api' },
            fiber: {
              state: 2,
              effectiveConfig: {
                searchBilling: 'account',
              },
            },
          },
        ],
      })
      ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
      ctx.plugin(createApsisWebProvidersPlugin())
      await flushTicks()

      const snap = await ctx.apsisWebProviders.refreshSnapshot('google')
      expect(snap.deepseekApiKeyConfigured).toBe(true)
      expect(snap.deepseekCrossModelEligible).toBe(false)
      expect(snap.currentRoute.resolvedProviderId).toBeNull()
      await ctx.fiber.dispose()
    }
  })

  it('UX-7.5c: unwraps Google vertexaisearch grounding-api-redirect URLs to real landing URLs without leaking API keys, deduplicates targets, falls back on 405/errors, and blocks private-network targets', async () => {
    const redirectCalls: Array<{ url: string; method: string; hasGoogleKey: boolean; redirect?: string }> = []
    const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      const headers = new Headers(init?.headers)

      if (url.includes('generativelanguage.googleapis.com')) {
        return makeJsonResponse({
          candidates: [
            {
              content: { parts: [{ text: 'APOD & Xinhua live results.' }] },
              groundingMetadata: {
                groundingChunks: [
                  { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/token-apod-1', title: 'nasa.gov' } },
                  { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/token-apod-dup', title: 'nasa.gov' } },
                  { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/token-xinhua-405', title: 'xinhuanet.com' } },
                  { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/token-ssrf-loopback', title: 'bad.example' } },
                  { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/token-network-fail', title: 'flaky.example' } },
                  { web: { uri: 'https://example.org/direct-article', title: 'Direct' } },
                ],
              },
            },
          ],
        })
      }

      if (url.startsWith('https://vertexaisearch.cloud.google.com/grounding-api-redirect/')) {
        redirectCalls.push({
          url,
          method,
          hasGoogleKey: headers.has('x-goog-api-key'),
          ...(init?.redirect !== undefined ? { redirect: init.redirect } : {}),
        })
        if (url.endsWith('token-apod-1') || url.endsWith('token-apod-dup')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://apod.nasa.gov/apod/ap261223.html' },
          })
        }
        if (url.endsWith('token-xinhua-405')) {
          if (method === 'HEAD') return new Response(null, { status: 405 })
          return new Response(null, {
            status: 302,
            headers: { location: 'https://www.xinhuanet.com/20261201/story.html' },
          })
        }
        if (url.endsWith('token-ssrf-loopback')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'http://127.0.0.1:8080/internal-admin' },
          })
        }
        if (url.endsWith('token-network-fail')) {
          throw new Error('simulated timeout')
        }
      }

      throw new Error(`Unexpected fetch URL: ${url}`)
    })

    const ctx = new Context()
    const creds = new MemoryCredentialProvider(ctx)
    creds.seedRef('GEMINI_API_KEY', 'gem-secret-do-not-send-to-redirect')
    ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('agents', {
      currentInitiator: () => ({
        session: {
          requestContext: () => ({ provider: 'google', model: 'gemini-4-neon' }),
        },
      }),
    })

    ctx.plugin(WebRuntime, { searchProvider: APSIS_AUTO_PROVIDER_ID, fetchProvider: 'http' })
    ctx.plugin(createApsisWebProvidersPlugin({ fetchImpl: fetchSpy }))
    await flushTicks()

    const result = await ctx.web.search({ query: 'NASA APOD 2026-12-23' })
    const urls = result.sources.map(s => s.url)

    // 1. Both APOD tokens resolved & deduplicated into one clean landing URL
    expect(urls).toContain('https://apod.nasa.gov/apod/ap261223.html')
    expect(urls.filter(u => u === 'https://apod.nasa.gov/apod/ap261223.html')).toHaveLength(1)
    // 2. HEAD 405 cleanly fell back to GET manual redirect
    expect(urls).toContain('https://www.xinhuanet.com/20261201/story.html')
    // 3. Private-network target rejected; keeps original Google redirect URL
    expect(urls).not.toContain('http://127.0.0.1:8080/internal-admin')
    expect(urls).toContain('https://vertexaisearch.cloud.google.com/grounding-api-redirect/token-ssrf-loopback')
    // 4. Network error gracefully falls back to original URL without failing search
    expect(urls).toContain('https://vertexaisearch.cloud.google.com/grounding-api-redirect/token-network-fail')
    // 5. Direct non-redirect URL untouched (never probed)
    expect(urls).toContain('https://example.org/direct-article')
    expect(redirectCalls.every(c => !c.hasGoogleKey && c.redirect === 'manual')).toBe(true)
    expect(redirectCalls.some(c => c.url.includes('example.org'))).toBe(false)

    await ctx.fiber.dispose()
  })
})
