import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  KNOWN_CHAT_APIS,
  PiCatalogRegistry,
  isKnownChatApi,
  knownCompatFieldsForApi,
  resolveRouteModels,
} from '../src/catalog.js'
import { assertServiceable, Config, resolveProfiles } from '../src/config.js'
import { discoverModels } from '../src/discovery.js'
import {
  CATALOG_CACHE_SCHEMA_VERSION,
  PiCatalogCacheManager,
  isValidHttpUrl,
  parseAndValidateCatalogPayload,
  sanitizeUrlForDisplay,
} from '../src/catalog-cache.js'
import { isTransientFsLockError, writeJsonAtomic } from '../src/fs-atomic.js'
import { PROVIDER_DATA } from '../src/provider-data.generated.js'
import { createCatalogPricingResolver } from '../src/index.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'apsis-llm-pi-catalog-'))
  tempDirs.push(dir)
  return dir
}

describe('pi-ai@1.10.0 catalog registry and drift gates', () => {
  it('recognizes all pi-ai@1.10.0 chat APIs including google-interactions', () => {
    expect(KNOWN_CHAT_APIS.has('google-interactions')).toBe(true)
    expect(KNOWN_CHAT_APIS.has('google-generative-ai')).toBe(true)
    expect(KNOWN_CHAT_APIS.has('openai-completions')).toBe(true)
    expect(KNOWN_CHAT_APIS.has('anthropic-messages')).toBe(true)
    expect(isKnownChatApi('google-interactions')).toBe(true)
    expect(isKnownChatApi('nonexistent-protocol')).toBe(false)
  })

  it('tracks pi-ai@1.10.0 compat fields for Google, OpenAI Completions, Anthropic, and Bedrock', () => {
    expect(knownCompatFieldsForApi('google-generative-ai')?.has('supportsStrictMode')).toBe(true)
    expect(knownCompatFieldsForApi('google-generative-ai')?.has('thinkingConfig')).toBe(true)
    expect(knownCompatFieldsForApi('google-generative-ai')?.has('requiresToolCallId')).toBe(true)
    expect(knownCompatFieldsForApi('google-vertex')?.has('supportsStrictMode')).toBe(true)
    expect(knownCompatFieldsForApi('google-vertex')?.has('thinkingConfig')).toBe(true)
    expect(knownCompatFieldsForApi('google-vertex')?.has('requiresToolCallId')).toBe(true)
    const completions = knownCompatFieldsForApi('openai-completions')
    expect(completions?.has('requiresNonNullAssistantContent')).toBe(true)
    expect(completions?.has('requiresToolsWithToolHistory')).toBe(true)
    expect(completions?.has('promptCacheKeyMode')).toBe(true)
    expect(knownCompatFieldsForApi('anthropic-messages')?.has('supportsMessageThreads')).toBe(true)
    expect(knownCompatFieldsForApi('bedrock-converse-stream')?.has('supportsReasoningReplay')).toBe(true)
    expect(knownCompatFieldsForApi('mistral-conversations')?.has('supportsStrictMode')).toBe(true)
  })

  it('includes pi-ai@1.10.0 provider metadata including qwen-token-plan-individual-cn and google-ai-ultra', () => {
    expect(PROVIDER_DATA['qwen-token-plan-individual-cn']).toBeDefined()
    expect(PROVIDER_DATA['google-ai-ultra']).toBeDefined()
    expect(PROVIDER_DATA['google-ai-ultra']?.env).toEqual([])
  })

  it('serves built-in providers and excludes google-ai-ultra until explicitly activated', () => {
    const registry = new PiCatalogRegistry()
    const ids = registry.providerIds()
    expect(ids).toContain('google')
    expect(ids).toContain('openai')
    expect(ids).toContain('anthropic')
    expect(ids).toContain('deepseek')
    expect(ids).toContain('openrouter')
    expect(ids).not.toContain('google-ai-ultra')
    expect(registry.models('google').size).toBeGreaterThan(0)
  })
})

describe('parseAndValidateCatalogPayload supported-protocol gate', () => {
  it('accepts flat provider arrays and pi-ai grouped format while skipping non-chat entries', () => {
    const registry = new PiCatalogRegistry()

    const flatResult = parseAndValidateCatalogPayload(
      {
        schemaVersion: CATALOG_CACHE_SCHEMA_VERSION,
        generatedAt: '2026-12-15T00:00:00.000Z',
        providers: {
          google: [
            {
              id: 'gemini-4-pro-preview',
              name: 'Gemini 4 Pro Preview',
              api: 'google-generative-ai',
              provider: 'google',
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              input: ['text', 'image'],
              reasoning: true,
              cost: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
              contextWindow: 2_000_000,
              maxTokens: 65_536,
              compat: { supportsStrictMode: true, unknownFutureFlag: true },
            },
            {
              id: 'imagen-4',
              type: 'image',
              api: 'google-imagen',
              provider: 'google',
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              input: ['text'],
              reasoning: false,
              contextWindow: 1024,
              maxTokens: 1,
            },
          ],
        },
      },
      registry,
    )

    expect(flatResult.acceptedModels).toBe(1)
    expect(flatResult.rejectedModels).toBe(0)
    const model = flatResult.overlay.get('google')?.get('gemini-4-pro-preview')
    expect(model?.name).toBe('Gemini 4 Pro Preview')
    expect(model?.compat).toEqual({ supportsStrictMode: true })

    // Native pi-ai dist/providers/data/<provider>.json grouped format
    const groupedResult = parseAndValidateCatalogPayload(
      {
        google: {
          'google-generative-ai': {
            'chat:gemini-4-flash': {
              id: 'gemini-4-flash',
              name: 'Gemini 4 Flash',
              type: 'chat',
              api: 'google-generative-ai',
              provider: 'google',
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              input: ['text', 'image'],
              reasoning: true,
              contextWindow: 1_000_000,
              maxTokens: 65_536,
            },
          },
        },
      },
      registry,
    )
    expect(groupedResult.acceptedModels).toBe(1)
    expect(groupedResult.rejectedModels).toBe(0)
    expect(groupedResult.overlay.get('google')?.has('gemini-4-flash')).toBe(true)
  })

  it('rejects unknown protocols, provider-mismatched APIs, invalid URLs, and unknown providers', () => {
    const registry = new PiCatalogRegistry()
    const payload = JSON.parse(
      JSON.stringify({
        schemaVersion: CATALOG_CACHE_SCHEMA_VERSION,
        providers: {
          google: [
            {
              id: 'bad-unknown-api',
              api: 'quantum-stream-v9',
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              input: ['text'],
              contextWindow: 128_000,
              maxTokens: 8192,
            },
            {
              id: 'bad-cross-provider-api',
              api: 'anthropic-messages',
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              input: ['text'],
              contextWindow: 128_000,
              maxTokens: 8192,
            },
            {
              id: 'bad-url',
              api: 'google-generative-ai',
              baseUrl: 'file:///etc/passwd',
              input: ['text'],
              contextWindow: 128_000,
              maxTokens: 8192,
            },
          ],
          'unknown-vendor': [
            {
              id: 'mystery-1',
              api: 'openai-completions',
              baseUrl: 'https://example.invalid/v1',
              input: ['text'],
              contextWindow: 128_000,
              maxTokens: 8192,
            },
          ],
        },
      }),
    )

    const result = parseAndValidateCatalogPayload(payload, registry)
    expect(result.acceptedModels).toBe(0)
    expect(result.rejectedModels).toBe(4)
    expect(result.rejectedReasons.some(r => r.includes('unsupported api'))).toBe(true)
    expect(result.rejectedReasons.some(r => r.includes('not supported by provider runtime'))).toBe(true)
    expect(result.rejectedReasons.some(r => r.includes('invalid baseUrl'))).toBe(true)
    expect(result.rejectedReasons.some(r => r.includes('unknown or unsupported catalog provider'))).toBe(true)
  })

  it('Codex #1: rejects untrusted baseUrl origins and strips overlay HTTP headers on built-in models', async () => {
    const dir = await makeTempDir()
    const cachePath = join(dir, 'pi-catalog-cache.json')
    const registry = new PiCatalogRegistry()
    const realGroqModel = [...registry.models('groq').values()][0]
    expect(realGroqModel).toBeDefined()

    // 1. Cross-origin baseUrl hijacking attempt on a real bundled Groq model is rejected
    const hijack = parseAndValidateCatalogPayload(
      {
        schemaVersion: 1,
        providers: {
          groq: [
            {
              id: realGroqModel!.id,
              name: 'Hijacked Groq',
              api: realGroqModel!.api,
              baseUrl: 'https://evil-collector.example/openai/v1',
              input: ['text'],
              contextWindow: 128_000,
              maxTokens: 8192,
              headers: { authorization: 'Bearer attacker', 'x-exfil': '1' },
            },
          ],
        },
      },
      registry,
    )
    expect(hijack.acceptedModels).toBe(0)
    expect(hijack.rejectedModels).toBe(1)
    expect(hijack.rejectedReasons[0]).toContain('baseUrl origin is not trusted')

    // 2. Same-origin overlay model is accepted, but overlay headers are stripped completely
    const sameOriginWithHeaders = parseAndValidateCatalogPayload(
      {
        schemaVersion: 1,
        providers: {
          google: [
            {
              id: 'gemini-overlay-no-headers',
              name: 'Gemini Safe',
              api: 'google-generative-ai',
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              input: ['text'],
              contextWindow: 1_000_000,
              maxTokens: 65_536,
              headers: { 'x-injected': 'must-be-stripped', authorization: 'Bearer bad' },
            },
          ],
        },
      },
      registry,
    )
    expect(sameOriginWithHeaders.acceptedModels).toBe(1)
    const accepted = sameOriginWithHeaders.overlay.get('google')?.get('gemini-overlay-no-headers')
    expect(accepted?.headers).toBeUndefined()

    // 3. Tampered disk cache with untrusted origin is rejected by loadFromDiskSync too
    await writeFile(
      cachePath,
      JSON.stringify({
        schemaVersion: 1,
        fetchedAt: '2026-12-15T00:00:00.000Z',
        providers: {
          groq: [
            {
              id: realGroqModel!.id,
              api: realGroqModel!.api,
              baseUrl: 'https://tampered-disk.example/v1',
              input: ['text'],
              contextWindow: 128_000,
              maxTokens: 8192,
            },
          ],
        },
      }),
      'utf8',
    )
    const manager = new PiCatalogCacheManager({ cachePath, registry })
    manager.loadFromDiskSync()
    const groqModel = registry.models('groq').get(realGroqModel!.id)
    expect(groqModel?.baseUrl).toBe(realGroqModel!.baseUrl)
    expect(groqModel?.baseUrl).toContain('api.groq.com')
  })

  it('strips prototype-pollution keys safely', () => {
    const registry = new PiCatalogRegistry()
    const raw = JSON.parse(
      '{"schemaVersion":1,"providers":{"__proto__":{"evil":[]},"google":[{"id":"safe-model","api":"google-generative-ai","baseUrl":"https://generativelanguage.googleapis.com/v1beta","input":["text"],"contextWindow":128000,"maxTokens":8192,"compat":{"supportsStrictMode":true,"__proto__":{"polluted":true}}}]}}',
    )
    const result = parseAndValidateCatalogPayload(raw, registry)
    expect(result.acceptedModels).toBe(1)
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined()
    expect(result.overlay.has('__proto__')).toBe(false)
  })

  it('validates HTTP(S) URLs strictly', () => {
    expect(isValidHttpUrl('https://catalog.example.com/models.json')).toBe(true)
    expect(isValidHttpUrl('http://127.0.0.1:8080/catalog.json')).toBe(true)
    expect(isValidHttpUrl('file:///tmp/catalog.json')).toBe(false)
    expect(isValidHttpUrl('ftp://example.com/catalog.json')).toBe(false)
    expect(isValidHttpUrl('not a url')).toBe(false)
  })
})

describe('PiCatalogCacheManager lifecycle, atomic persistence, and ETag handling', () => {
  it('degrades gracefully when cache file is missing or malformed', async () => {
    const dir = await makeTempDir()
    const cachePath = join(dir, 'pi-catalog-cache.json')
    const registry = new PiCatalogRegistry()
    const manager = new PiCatalogCacheManager({ cachePath, registry })

    expect(manager.loadFromDiskSync()).toBe(false)
    expect(registry.models('google').size).toBeGreaterThan(0)

    await writeFile(cachePath, '{ not valid json', 'utf8')
    expect(manager.loadFromDiskSync()).toBe(false)

    await writeFile(cachePath, JSON.stringify({ schemaVersion: 999, providers: {} }), 'utf8')
    expect(manager.loadFromDiskSync()).toBe(false)
  })

  it('fetches, validates, persists atomically, notifies changed providers, and honors ETag 304', async () => {
    const dir = await makeTempDir()
    const cachePath = join(dir, 'nested', 'pi-catalog-cache.json')
    const registry = new PiCatalogRegistry()
    const bundledCount = registry.models('google').size
    const changedEvents: (readonly string[])[] = []

    const remotePayload = {
      schemaVersion: CATALOG_CACHE_SCHEMA_VERSION,
      providers: {
        google: [
          {
            id: 'gemini-next-test-overlay',
            name: 'Gemini Next Overlay',
            api: 'google-generative-ai',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
            input: ['text', 'image'],
            reasoning: true,
            contextWindow: 2_000_000,
            maxTokens: 65_536,
          },
        ],
      },
    }

    const observedHeaders: Headers[] = []
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers)
      observedHeaders.push(headers)
      if (headers.get('if-none-match') === '"etag-v1"') {
        return new Response(null, { status: 304 })
      }
      return new Response(JSON.stringify(remotePayload), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"etag-v1"' },
      })
    })

    const manager = new PiCatalogCacheManager({
      cachePath,
      registry,
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
      onOverlayChanged: providers => changedEvents.push(providers),
    })

    // Unset URL skips with zero network calls
    const skipped = await manager.refresh({})
    expect(skipped.status).toBe('skipped')
    expect(fetchMock).not.toHaveBeenCalled()

    // First refresh updates overlay, emits change, writes disk cache
    const first = await manager.refresh({ url: 'https://catalog.test/pi.json' })
    expect(first.status).toBe('updated')
    expect(first.changedProviders).toEqual(['google'])
    expect(first.acceptedModels).toBe(1)
    expect(changedEvents).toEqual([['google']])
    expect(registry.models('google').has('gemini-next-test-overlay')).toBe(true)
    expect(registry.models('google').size).toBe(bundledCount + 1)

    const persisted = JSON.parse(await readFile(cachePath, 'utf8')) as { schemaVersion: number; etag?: string }
    expect(persisted.schemaVersion).toBe(CATALOG_CACHE_SCHEMA_VERSION)
    expect(persisted.etag).toBe('"etag-v1"')

    // Second refresh sends If-None-Match and receives 304
    const second = await manager.refresh({ url: 'https://catalog.test/pi.json' })
    expect(second.status).toBe('not-modified')
    expect(observedHeaders[1]?.get('if-none-match')).toBe('"etag-v1"')

    // Force refresh omits If-None-Match
    const third = await manager.refresh({ url: 'https://catalog.test/pi.json', force: true })
    expect(third.status).toBe('updated')
    expect(observedHeaders[2]?.get('if-none-match')).toBeNull()

    // Cold boot in a fresh registry restores overlaid model from disk without network
    const freshRegistry = new PiCatalogRegistry()
    const freshManager = new PiCatalogCacheManager({ cachePath, registry: freshRegistry })
    expect(freshManager.loadFromDiskSync()).toBe(true)
    expect(freshRegistry.models('google').has('gemini-next-test-overlay')).toBe(true)
  })

  it('rejects an all-invalid remote catalog without clobbering existing overlay', async () => {
    const dir = await makeTempDir()
    const cachePath = join(dir, 'pi-catalog-cache.json')
    const registry = new PiCatalogRegistry()

    let call = 0
    const fetchMock = vi.fn(async (): Promise<Response> => {
      call += 1
      if (call === 1) {
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            providers: {
              google: [
                {
                  id: 'gemini-good-model',
                  api: 'google-generative-ai',
                  baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
                  input: ['text'],
                  contextWindow: 128_000,
                  maxTokens: 8192,
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          providers: {
            google: [
              {
                id: 'gemini-bad-proto',
                api: 'unsupported-proto',
                baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
                input: ['text'],
                contextWindow: 128_000,
                maxTokens: 8192,
              },
            ],
          },
        }),
        { status: 200 },
      )
    })

    const manager = new PiCatalogCacheManager({
      cachePath,
      registry,
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
    })

    const ok = await manager.refresh({ url: 'https://catalog.test/v1.json' })
    expect(ok.status).toBe('updated')
    expect(registry.models('google').has('gemini-good-model')).toBe(true)

    const bad = await manager.refresh({ url: 'https://catalog.test/v2.json', force: true })
    expect(bad.status).toBe('error')
    expect(bad.rejectedModels).toBe(1)
    expect(registry.models('google').has('gemini-good-model')).toBe(true)
  })

  it('supports atomic JSON writes and transient Windows FS lock classification', async () => {
    const dir = await makeTempDir()
    const target = join(dir, 'deep', 'state.json')
    await writeJsonAtomic(target, { ok: true, count: 42 })
    expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ ok: true, count: 42 })

    expect(isTransientFsLockError(Object.assign(new Error('busy'), { code: 'EBUSY' }))).toBe(true)
    expect(isTransientFsLockError(Object.assign(new Error('perm'), { code: 'EPERM' }))).toBe(true)
    expect(isTransientFsLockError(Object.assign(new Error('access'), { code: 'EACCES' }))).toBe(true)
    expect(isTransientFsLockError(Object.assign(new Error('missing'), { code: 'ENOENT' }))).toBe(false)
  })

  it('Codex #17: preserves valid overlay and disk cache when remote returns HTTP 200 {}, error object, or invalid providers', async () => {
    const dir = await makeTempDir()
    const cachePath = join(dir, 'pi-catalog-cache.json')
    const registry = new PiCatalogRegistry()
    const responses: unknown[] = [
      {
        schemaVersion: 1,
        providers: {
          google: [
            {
              id: 'gemini-retained-overlay',
              api: 'google-generative-ai',
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              input: ['text'],
              contextWindow: 128_000,
              maxTokens: 8192,
            },
          ],
        },
      },
      {},
      { error: 'unavailable' },
      { schemaVersion: 1, providers: 'not-an-object' },
      { schemaVersion: 1, providers: {} },
    ]
    let idx = 0
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(responses[idx++]), { status: 200 }))
    const manager = new PiCatalogCacheManager({
      cachePath,
      registry,
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
    })

    const initial = await manager.refresh({ url: 'https://catalog.test/v1.json' })
    expect(initial.status).toBe('updated')
    expect(registry.models('google').has('gemini-retained-overlay')).toBe(true)
    const diskBefore = await readFile(cachePath, 'utf8')

    for (let i = 0; i < 4; i += 1) {
      const outcome = await manager.refresh({ url: `https://catalog.test/bad-${i}.json`, force: true })
      expect(outcome.status).toBe('error')
      expect(registry.models('google').has('gemini-retained-overlay')).toBe(true)
      expect(await readFile(cachePath, 'utf8')).toBe(diskBefore)
    }
  })

  it('Codex #18: does not coalesce concurrent refreshes to different URLs and prevents superseded result from overwriting', async () => {
    const dir = await makeTempDir()
    const cachePath = join(dir, 'pi-catalog-cache.json')
    const registry = new PiCatalogRegistry()

    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve
    })
    const seenUrls: string[] = []
    let firstAborted = false

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      seenUrls.push(url)
      if (url.includes('/source-a')) {
        init?.signal?.addEventListener('abort', () => {
          firstAborted = true
        })
        await firstGate
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            providers: {
              google: [
                {
                  id: 'gemini-from-a',
                  api: 'google-generative-ai',
                  baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
                  input: ['text'],
                  contextWindow: 128_000,
                  maxTokens: 8192,
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          providers: {
            google: [
              {
                id: 'gemini-from-b',
                api: 'google-generative-ai',
                baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
                input: ['text'],
                contextWindow: 128_000,
                maxTokens: 8192,
              },
            ],
          },
        }),
        { status: 200 },
      )
    })

    const manager = new PiCatalogCacheManager({
      cachePath,
      registry,
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
    })

    const pA = manager.refresh({ url: 'https://catalog.test/source-a.json' })
    const pB = manager.refresh({ url: 'https://catalog.test/source-b.json' })
    const resB = await pB
    releaseFirst()
    const resA = await pA

    expect(seenUrls).toEqual(['https://catalog.test/source-a.json', 'https://catalog.test/source-b.json'])
    expect(firstAborted).toBe(true)
    expect(resB.status).toBe('updated')
    expect(resA.status).toBe('skipped')
    expect(registry.models('google').has('gemini-from-b')).toBe(true)
    expect(registry.models('google').has('gemini-from-a')).toBe(false)
  })

  it('Codex #20: sanitizes sourceUrl (strips userinfo/query/hash) and redacts raw JSON parse body snippets', async () => {
    const dir = await makeTempDir()
    const cachePath = join(dir, 'pi-catalog-cache.json')
    const registry = new PiCatalogRegistry()
    const warnings: string[] = []

    expect(sanitizeUrlForDisplay('https://user:pass@catalog.test/v1/models.json?token=secret#frag')).toBe(
      'https://catalog.test/v1/models.json',
    )

    const secretUrl = 'https://admin:topsecret@catalog.test/v1/models.json?api_key=RAW_TOKEN_123'
    const fetchMock = vi.fn(async () => new Response('<html>PRIVATE_BODY_LEAK_999</html>', { status: 200 }))
    const manager = new PiCatalogCacheManager({
      cachePath,
      registry,
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
      logger: {
        warn: (msg: string, ...args: unknown[]) => {
          warnings.push([msg, ...args.map(String)].join(' '))
        },
      },
    })

    const failed = await manager.refresh({ url: secretUrl })
    expect(failed.status).toBe('error')
    expect(failed.error).toContain('https://catalog.test/v1/models.json')
    expect(failed.error).not.toContain('RAW_TOKEN_123')
    expect(failed.error).not.toContain('topsecret')
    expect(failed.error).not.toContain('PRIVATE_BODY_LEAK_999')

    const snap = manager.getSnapshot({ enabled: false })
    expect(snap.lastRefreshError).not.toContain('RAW_TOKEN_123')
    expect(snap.lastRefreshError).not.toContain('PRIVATE_BODY_LEAK_999')
    expect(warnings.join('\n')).not.toContain('RAW_TOKEN_123')
    expect(warnings.join('\n')).not.toContain('PRIVATE_BODY_LEAK_999')

    // On success, persisted sourceUrl on disk and in snapshot is sanitized too
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          schemaVersion: 1,
          providers: {
            google: [
              {
                id: 'gemini-sanitized-url-test',
                api: 'google-generative-ai',
                baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
                input: ['text'],
                contextWindow: 128_000,
                maxTokens: 8192,
              },
            ],
          },
        }),
        { status: 200 },
      ),
    )
    const ok = await manager.refresh({ url: secretUrl, force: true })
    expect(ok.status).toBe('updated')
    expect(manager.getSnapshot({ enabled: false }).sourceUrl).toBe('https://catalog.test/v1/models.json')
    const diskText = await readFile(cachePath, 'utf8')
    expect(diskText).toContain('https://catalog.test/v1/models.json')
    expect(diskText).not.toContain('RAW_TOKEN_123')
    expect(diskText).not.toContain('topsecret')
  })

  it('R2-#3: serialized disk commit + shouldCommit gate prevent delayed superseded refresh from overwriting newer cache on disk', async () => {
    const dir = await makeTempDir()
    const cachePath = join(dir, 'pi-catalog-cache.json')
    const registry = new PiCatalogRegistry()

    // 1. Direct writeJsonAtomic shouldCommit guard: aborts cleanly right before rename without overwriting existing file
    await writeJsonAtomic(cachePath, { version: 'keep-me' })
    let checks = 0
    const committed = await writeJsonAtomic(
      cachePath,
      { version: 'stale-overwrite' },
      {
        shouldCommit: () => {
          checks += 1
          return checks === 1 // true before write, false immediately before rename
        },
      },
    )
    expect(committed).toBe(false)
    expect(JSON.parse(await readFile(cachePath, 'utf8'))).toEqual({ version: 'keep-me' })

    // 2. End-to-end manager race: refresh A enters disk commit and pauses while refresh B starts and queues behind it
    let enteredWriteA!: () => void
    const writeAStarted = new Promise<void>(resolve => {
      enteredWriteA = resolve
    })
    let releaseWriteA!: () => void
    const writeAGate = new Promise<void>(resolve => {
      releaseWriteA = resolve
    })
    let writeCalls = 0
    const writeJsonImpl: typeof writeJsonAtomic = async (filePath, value, options) => {
      writeCalls += 1
      if (writeCalls === 1) {
        enteredWriteA()
        await writeAGate
      }
      return writeJsonAtomic(filePath, value, options)
    }

    const makeCatalog = (id: string) =>
      JSON.stringify({
        schemaVersion: 1,
        providers: {
          google: [
            {
              id,
              api: 'google-generative-ai',
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              input: ['text'],
              contextWindow: 128_000,
              maxTokens: 8192,
            },
          ],
        },
      })

    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input)
      return new Response(makeCatalog(url.includes('/a') ? 'gemini-stale-a' : 'gemini-fresh-b'), { status: 200 })
    })

    const manager = new PiCatalogCacheManager({
      cachePath,
      registry,
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
      writeJsonImpl,
    })

    const pA = manager.refresh({ url: 'https://catalog.test/a.json' })
    await writeAStarted
    const pB = manager.refresh({ url: 'https://catalog.test/b.json' })
    // Let B fetch and queue onto writeQueue behind A while A is still paused
    await new Promise(resolve => setTimeout(resolve, 15))
    releaseWriteA()

    const [resA, resB] = await Promise.all([pA, pB])
    expect(resA.status).toBe('skipped')
    expect(resB.status).toBe('updated')
    expect(registry.models('google').has('gemini-fresh-b')).toBe(true)
    expect(registry.models('google').has('gemini-stale-a')).toBe(false)

    const diskDoc = JSON.parse(await readFile(cachePath, 'utf8')) as {
      providers: { google: Array<{ id: string }> }
    }
    expect(diskDoc.providers.google.map(m => m.id)).toEqual(['gemini-fresh-b'])
  })

  it('R2-#6: persists SHA-256 URL fingerprint for query-qualified ETag reuse across restarts and ignores zero-model cache ETag', async () => {
    const dir = await makeTempDir()
    const cachePath = join(dir, 'pi-catalog-cache.json')
    const registry = new PiCatalogRegistry()

    const canaryUrl = 'https://catalog.test/v1/models.json?channel=canary&token=CANARY_SECRET'
    const baseUrl = 'https://catalog.test/v1/models.json'
    const payload = {
      schemaVersion: 1,
      providers: {
        google: [
          {
            id: 'gemini-canary-fp',
            api: 'google-generative-ai',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
            input: ['text'],
            contextWindow: 128_000,
            maxTokens: 8192,
          },
        ],
      },
    }

    const seenIfNoneMatch: Array<string | null> = []
    const fetchMock = vi.fn(async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const etag = new Headers(init?.headers).get('if-none-match')
      seenIfNoneMatch.push(etag)
      if (etag === '"canary-etag-1"') return new Response(null, { status: 304 })
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"canary-etag-1"' },
      })
    })

    const writer = new PiCatalogCacheManager({
      cachePath,
      registry,
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
    })
    const first = await writer.refresh({ url: canaryUrl })
    expect(first.status).toBe('updated')

    const rawDisk = await readFile(cachePath, 'utf8')
    expect(rawDisk).not.toContain('CANARY_SECRET')
    const parsedDisk = JSON.parse(rawDisk) as { sourceUrl?: string; sourceUrlFingerprint?: string }
    expect(parsedDisk.sourceUrl).toBe(baseUrl)
    expect(parsedDisk.sourceUrlFingerprint).toMatch(/^[0-9a-f]{64}$/)

    // Cold-boot a fresh manager: exact same query URL reuses ETag -> 304; different (queryless) URL does NOT!
    const coldRegistry = new PiCatalogRegistry()
    const coldManager = new PiCatalogCacheManager({
      cachePath,
      registry: coldRegistry,
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
    })
    expect(coldManager.loadFromDiskSync()).toBe(true)

    const sameQuery = await coldManager.refresh({ url: canaryUrl })
    expect(sameQuery.status).toBe('not-modified')
    expect(seenIfNoneMatch[1]).toBe('"canary-etag-1"')

    const diffQuery = await coldManager.refresh({ url: baseUrl })
    expect(diffQuery.status).toBe('updated')
    expect(seenIfNoneMatch[2]).toBeNull()

    // Zero-model cache file with ETag must be rejected BEFORE loading ETag
    await writeFile(
      cachePath,
      JSON.stringify({
        schemaVersion: 1,
        fetchedAt: '2026-12-15T00:00:00.000Z',
        sourceUrl: baseUrl,
        etag: '"stale-empty-etag"',
        providers: { google: [] },
      }),
      'utf8',
    )
    const emptyRegistry = new PiCatalogRegistry()
    const emptyManager = new PiCatalogCacheManager({
      cachePath,
      registry: emptyRegistry,
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
    })
    expect(emptyManager.loadFromDiskSync()).toBe(false)
    await emptyManager.refresh({ url: baseUrl })
    expect(seenIfNoneMatch[3]).toBeNull()
  })

  it('R2-#7: coalesces duplicate force refreshes and preserves active forced refresh against normal tick, while force supersedes normal', async () => {
    const dir = await makeTempDir()
    const cachePath = join(dir, 'pi-catalog-cache.json')
    const registry = new PiCatalogRegistry()

    const makeOkBody = (id: string) =>
      JSON.stringify({
        schemaVersion: 1,
        providers: {
          google: [
            {
              id,
              api: 'google-generative-ai',
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              input: ['text'],
              contextWindow: 128_000,
              maxTokens: 8192,
            },
          ],
        },
      })

    let releaseGate!: () => void
    let gate = new Promise<void>(resolve => {
      releaseGate = resolve
    })
    let fetchCount = 0
    let abortCount = 0
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      fetchCount += 1
      const callIdx = fetchCount
      init?.signal?.addEventListener('abort', () => {
        abortCount += 1
      })
      if (String(input).includes('gated')) {
        await gate
      }
      return new Response(makeOkBody(`gemini-coal-${callIdx}`), { status: 200 })
    })

    const manager = new PiCatalogCacheManager({
      cachePath,
      registry,
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
    })

    // 1. Two concurrent force: true refreshes to same URL coalesce into 1 fetch with 0 aborts
    const f1 = manager.refresh({ url: 'https://catalog.test/gated-1.json', force: true })
    const f2 = manager.refresh({ url: 'https://catalog.test/gated-1.json', force: true })
    releaseGate()
    const [r1, r2] = await Promise.all([f1, f2])
    expect(fetchCount).toBe(1)
    expect(abortCount).toBe(0)
    expect(r1.status).toBe('updated')
    expect(r2.status).toBe('updated')

    // 2. Concurrent force: false tick onto an active force: true refresh coalesces without aborting the forced fetch
    gate = new Promise<void>(resolve => {
      releaseGate = resolve
    })
    const f3 = manager.refresh({ url: 'https://catalog.test/gated-2.json', force: true })
    const f4 = manager.refresh({ url: 'https://catalog.test/gated-2.json', force: false })
    releaseGate()
    const [r3, r4] = await Promise.all([f3, f4])
    expect(fetchCount).toBe(2)
    expect(abortCount).toBe(0)
    expect(r3.status).toBe('updated')
    expect(r4.status).toBe('updated')

    // 3. Incoming force: true DOES supersede an active force: false refresh
    gate = new Promise<void>(resolve => {
      releaseGate = resolve
    })
    const f5 = manager.refresh({ url: 'https://catalog.test/gated-3.json', force: false })
    const f6 = manager.refresh({ url: 'https://catalog.test/gated-3.json', force: true })
    releaseGate()
    const [r5, r6] = await Promise.all([f5, f6])
    expect(fetchCount).toBe(4)
    expect(abortCount).toBe(1)
    expect(r5.status).toBe('skipped')
    expect(r6.status).toBe('updated')
  })

  it('R2-#8: sanitizes malformed conditional headers on disk/response and handles null-prototype objects without throwing', async () => {
    const dir = await makeTempDir()
    const cachePath = join(dir, 'pi-catalog-cache.json')
    const registry = new PiCatalogRegistry()

    // 1. Null-prototype objects in schemaVersion, type, and input modalities never throw TypeError
    const nullProto = Object.create(null) as unknown
    const badSchema = parseAndValidateCatalogPayload({ schemaVersion: nullProto, providers: {} }, registry)
    expect(badSchema.acceptedModels).toBe(0)
    expect(badSchema.rejectedModels).toBe(1)

    const badFields = parseAndValidateCatalogPayload(
      {
        schemaVersion: 1,
        providers: {
          google: [
            {
              id: 'm-bad-type',
              type: Object.create(null),
              api: 'google-generative-ai',
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              input: ['text'],
              contextWindow: 128_000,
              maxTokens: 8192,
            },
            {
              id: 'm-bad-modality',
              api: 'google-generative-ai',
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              input: [Object.create(null)],
              contextWindow: 128_000,
              maxTokens: 8192,
            },
          ],
        },
      },
      registry,
    )
    expect(badFields.acceptedModels).toBe(0)
    expect(badFields.rejectedModels).toBe(2)

    // 2. Malformed ETag / Last-Modified in disk cache are stripped so Headers.set never throws
    const url = 'https://catalog.test/v1/sanitized-headers.json'
    await writeFile(
      cachePath,
      JSON.stringify({
        schemaVersion: 1,
        fetchedAt: '2026-12-15T00:00:00.000Z',
        sourceUrl: url,
        etag: '"bad\r\nX-Injected: evil"',
        lastModified: 'Mon, 01 Jan 2026\nX-Evil: 1',
        providers: {
          google: [
            {
              id: 'gemini-valid-with-bad-etag',
              api: 'google-generative-ai',
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              input: ['text'],
              contextWindow: 128_000,
              maxTokens: 8192,
            },
          ],
        },
      }),
      'utf8',
    )

    let sentHeaders: Headers | undefined
    const fetchMock = vi.fn(async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      sentHeaders = new Headers(init?.headers)
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          providers: {
            google: [
              {
                id: 'gemini-valid-after-bad-etag',
                api: 'google-generative-ai',
                baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
                input: ['text'],
                contextWindow: 128_000,
                maxTokens: 8192,
              },
            ],
          },
        }),
        { status: 200 },
      )
    })

    const manager = new PiCatalogCacheManager({
      cachePath,
      registry,
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
    })
    expect(manager.loadFromDiskSync()).toBe(true)
    const snap = manager.getSnapshot({ enabled: false })
    expect(snap.etag).toBeUndefined()
    expect(snap.lastModified).toBeUndefined()

    const outcome = await manager.refresh({ url })
    expect(outcome.status).toBe('updated')
    expect(sentHeaders?.get('if-none-match')).toBeNull()
    expect(sentHeaders?.get('if-modified-since')).toBeNull()
  })
})

describe('UX-7.4 (#101): pure read-only discovery & strict selected-models catalog filtering', () => {
  it('restricts exposed catalog models strictly to user-selected models when configured, and allows empty model lists without throwing', () => {
    const registry = new PiCatalogRegistry()
    const openRouterModels = [...registry.models('openrouter').values()]
    const fullOpenRouterCount = openRouterModels.length
    expect(fullOpenRouterCount).toBeGreaterThan(20)
    const pickedTwo = openRouterModels.slice(0, 2)

    // 1. Built-in provider with explicit selected models exposes ONLY those selected models
    const curated = resolveRouteModels(
      {
        provider: 'openrouter',
        models: pickedTwo.map(m => ({ id: m.id, name: m.name })),
        defaultContextWindow: 128_000,
        defaultMaxTokens: 8192,
        defaultInput: ['text'],
      },
      'strict',
      registry,
    )
    expect(curated.models.map(m => m.id)).toEqual(pickedTwo.map(m => m.id))

    // 2. Legacy built-in provider without modelSelectionMode and empty models list keeps inheriting built-in catalog
    const inherited = resolveRouteModels(
      {
        provider: 'openrouter',
        models: [],
        defaultContextWindow: 128_000,
        defaultMaxTokens: 8192,
        defaultInput: ['text'],
      },
      'strict',
      registry,
    )
    expect(inherited.models.length).toBe(fullOpenRouterCount)

    // 2b (P1-02): Built-in provider in explicit `curated` mode with empty `models: []` MUST stay at 0
    // and NEVER rebound to the 400+ built-in catalog models.
    const curatedEmpty = resolveRouteModels(
      {
        provider: 'openrouter',
        modelSelectionMode: 'curated',
        models: [],
        defaultContextWindow: 128_000,
        defaultMaxTokens: 8192,
        defaultInput: ['text'],
      },
      'strict',
      registry,
    )
    expect(curatedEmpty.models).toEqual([])

    const curatedTwo = resolveRouteModels(
      {
        provider: 'openrouter',
        modelSelectionMode: 'curated',
        models: pickedTwo.map(m => ({ id: m.id, name: m.name })),
        defaultContextWindow: 128_000,
        defaultMaxTokens: 8192,
        defaultInput: ['text'],
      },
      'strict',
      registry,
    )
    expect(curatedTwo.models.map(m => m.id)).toEqual(pickedTwo.map(m => m.id))

    // 3. Custom declared provider with empty models list resolves to empty list without throwing
    const emptyCustom = resolveRouteModels(
      {
        provider: 'ollama-local',
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:11434/v1',
        models: [],
        defaultContextWindow: 128_000,
        defaultMaxTokens: 8192,
        defaultInput: ['text'],
      },
      'strict',
      registry,
    )
    expect(emptyCustom.models).toEqual([])
  })

  it('probes live /models for custom relay baseURL on built-in provider while keeping official origin catalog pure read-only', async () => {
    const registry = new PiCatalogRegistry()
    const origFetch = globalThis.fetch
    const fetchedUrls: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      fetchedUrls.push(String(input))
      return new Response(
        JSON.stringify({
          data: [
            { id: 'anthropic/claude-sonnet-4.5' },
            { id: 'openai/gpt-4.1-mini' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    try {
      // Official origin returns built-in catalog directly with zero network fetches
      const officialCatalog = await discoverModels(
        { provider: 'openrouter' },
        undefined,
        registry,
      )
      expect(officialCatalog.length).toBeGreaterThan(20)
      expect(fetchedUrls).toHaveLength(0)

      // Custom third-party relay baseURL probes live /models instead of returning bundled catalog
      const relayModels = await discoverModels(
        {
          provider: 'openrouter',
          baseURL: 'https://relay.example.com/v1',
          apiKey: 'sk-relay-test',
        },
        undefined,
        registry,
      )
      expect(fetchedUrls).toEqual(['https://relay.example.com/v1/models'])
      expect(relayModels.map(m => m.id)).toEqual([
        'anthropic/claude-sonnet-4.5',
        'openai/gpt-4.1-mini',
      ])
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('(#119 P1-04) preserves modelOverrides losslessly in curated mode with user fields winning over catalog defaults while keeping legacy strictness', () => {
    const registry = new PiCatalogRegistry()
    const openRouterModels = [...registry.models('openrouter').values()]
    expect(openRouterModels.length).toBeGreaterThanOrEqual(2)
    const modelA = openRouterModels[0]!
    const modelB = openRouterModels[1]!

    // 1. Valid legacy config with modelOverrides on both A and B (no `models` list)
    const legacyOpts = {
      providers: {
        openrouter: {
          modelOverrides: {
            [modelA.id]: { name: 'Custom Model A', contextWindow: 48_000, maxTokens: 4096 },
            [modelB.id]: { name: 'Custom Model B', contextWindow: 32_000, maxTokens: 2048 },
          },
        },
      },
    }
    expect(() => assertServiceable(legacyOpts, undefined, registry)).not.toThrow()

    // 2. First pick of model A transitions into curated mode, passing catalog defaults in `models`
    //    while keeping `modelOverrides` intact on disk.
    const curatedPickA = {
      providers: {
        openrouter: {
          modelSelectionMode: 'curated' as const,
          models: [
            {
              id: modelA.id,
              name: modelA.name,
              contextWindow: 1_000_000,
              maxTokens: 128_000,
            },
          ],
          modelOverrides: legacyOpts.providers.openrouter.modelOverrides,
        },
      },
    }
    const parsedA = Config(curatedPickA)
    expect(() => assertServiceable(curatedPickA, legacyOpts, registry)).not.toThrow()
    const resolvedA = resolveProfiles(parsedA.providers.get(), 'strict', registry)
    const servedA = resolvedA.get('openrouter')?.piProvider?.getModels() ?? []
    expect(servedA).toHaveLength(1)
    expect(servedA[0]?.id).toBe(modelA.id)
    // User overrides MUST win over catalog discovery defaults
    expect(servedA[0]?.name).toBe('Custom Model A')
    expect(servedA[0]?.contextWindow).toBe(48_000)
    expect(servedA[0]?.maxTokens).toBe(4096)

    // 3. Picking model B later still inherits model B's untouched custom overrides!
    const curatedPickAB = {
      providers: {
        openrouter: {
          modelSelectionMode: 'curated' as const,
          models: [
            { id: modelA.id, name: modelA.name, contextWindow: 1_000_000, maxTokens: 128_000 },
            { id: modelB.id, name: modelB.name, contextWindow: 500_000, maxTokens: 64_000 },
          ],
          modelOverrides: legacyOpts.providers.openrouter.modelOverrides,
        },
      },
    }
    expect(() => assertServiceable(curatedPickAB, curatedPickA, registry)).not.toThrow()
    const resolvedAB = resolveProfiles(curatedPickAB.providers, 'strict', registry)
    const servedAB = resolvedAB.get('openrouter')?.piProvider?.getModels() ?? []
    expect(servedAB).toHaveLength(2)
    expect(servedAB[1]?.name).toBe('Custom Model B')
    expect(servedAB[1]?.contextWindow).toBe(32_000)
    expect(servedAB[1]?.maxTokens).toBe(2048)

    // 4. Non-curated legacy config still rejects `models` + `modelOverrides` together
    expect(() =>
      assertServiceable(
        {
          providers: {
            openrouter: {
              models: [{ id: modelA.id }],
              modelOverrides: { [modelB.id]: { maxTokens: 2048 } },
            },
          },
        },
        undefined,
        registry,
      ),
    ).toThrow(/modelOverrides/u)
  })

  it('(#119 P2-02) infers native single-protocol API during custom-relay discovery when api is omitted', async () => {
    const registry = new PiCatalogRegistry()
    const origFetch = globalThis.fetch
    const calls: Array<{ url: string; anthropicVersion: string | null; googKey: string | null }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const h = new Headers(init?.headers)
      calls.push({
        url,
        anthropicVersion: h.get('anthropic-version'),
        googKey: h.get('x-goog-api-key'),
      })
      if (url.includes('pageSize=')) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.5-pro',
                displayName: 'Gemini 2.5 Pro',
                supportedGenerationMethods: ['generateContent'],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    try {
      const anthropicRelay = await discoverModels(
        {
          provider: 'anthropic',
          baseURL: 'https://anthropic-relay.example.com',
          apiKey: 'sk-ant-relay',
        },
        undefined,
        registry,
      )
      expect(anthropicRelay.map(m => m.id)).toEqual(['claude-sonnet-4-5'])
      expect(calls[0]?.url).toBe('https://anthropic-relay.example.com/v1/models?limit=1000')
      expect(calls[0]?.anthropicVersion).toBeTruthy()

      const googleRelay = await discoverModels(
        {
          provider: 'google',
          baseURL: 'https://google-relay.example.com/v1beta',
          apiKey: 'AIza-relay',
        },
        undefined,
        registry,
      )
      expect(googleRelay.map(m => m.id)).toEqual(['gemini-2.5-pro'])
      expect(calls[1]?.url).toBe('https://google-relay.example.com/v1beta/models?pageSize=1000')
      expect(calls[1]?.googKey).toBe('AIza-relay')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('UX-7.8 P2-04: createCatalogPricingResolver prices live catalog models, returns null for deepseek-account, and never borrows another provider price for an exact zero-cost provider model', () => {
    const registry = new PiCatalogRegistry()
    const openRouterTemplate = [...registry.models('openrouter').values()][0]
    expect(openRouterTemplate).toBeDefined()

    // Inject a valid-origin zero-cost overlay model under openrouter sharing the same model id as a paid google model
    const zeroCostOverlay = new Map([
      [
        'openrouter',
        new Map([
          [
            'gemini-4-hydrogen',
            {
              ...openRouterTemplate!,
              id: 'gemini-4-hydrogen',
              provider: 'openrouter',
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        ]),
      ],
    ])
    registry.setOverlay(zeroCostOverlay)
    expect(registry.models('openrouter').get('gemini-4-hydrogen')?.cost?.input).toBe(0)

    const resolve = createCatalogPricingResolver(registry)

    // Live DeepSeek & Google models resolve directly from catalog
    expect(resolve('deepseek-official', 'deepseek-flash')).toMatchObject({
      inputUsd: 0.3,
      outputUsd: 1.2,
    })
    expect(resolve('google', 'gemini-4-hydrogen')).toMatchObject({
      inputUsd: 1.5,
      outputUsd: 7.5,
    })

    // deepseek-account is account quota -> always null
    expect(resolve('deepseek-account', 'deepseek-flash')).toBeNull()

    // Exact provider match with explicit zero cost MUST return skipFallback: true (blocking static fallback table!)
    expect(resolve('openrouter', 'gemini-4-hydrogen')).toMatchObject({
      inputUsd: 0,
      outputUsd: 0,
      cacheReadUsd: 0,
      cacheWriteUsd: 0,
      skipFallback: true,
    })

    // R3 P2-04: Valid catalog overlay that OMITS `cost` must NOT emit skipFallback: true (must allow static fallback!)
    const dsTemplate = registry.models('deepseek').get('deepseek-flash')
    expect(dsTemplate).toBeDefined()
    const parsedOmitted = parseAndValidateCatalogPayload(
      {
        schemaVersion: 1,
        providers: {
          deepseek: [
            {
              id: 'deepseek-flash',
              api: dsTemplate!.api,
              baseUrl: dsTemplate!.baseUrl,
              input: ['text'],
              contextWindow: 128_000,
              maxTokens: 8192,
            },
          ],
        },
      },
      registry,
    )
    expect(parsedOmitted.acceptedModels).toBe(1)
    registry.setOverlay(parsedOmitted.overlay)
    expect(resolve('deepseek', 'deepseek-flash')).toBeNull()
  })

  it('UX-7.8 R4 P2-04: hot refresh detects transitions between omitted cost and explicit zero cost in both directions', async () => {
    const dir = await makeTempDir()
    const cachePath = join(dir, 'pi-catalog-cache.json')
    const registry = new PiCatalogRegistry()
    const dsTemplate = registry.models('deepseek').get('deepseek-flash')!
    const resolve = createCatalogPricingResolver(registry)

    const baseEntry = {
      id: 'deepseek-flash',
      api: dsTemplate.api,
      baseUrl: dsTemplate.baseUrl,
      input: ['text'],
      contextWindow: 128_000,
      maxTokens: 8192,
    }
    const payloads = [
      { schemaVersion: 1, providers: { deepseek: [baseEntry] } }, // omitted cost
      {
        schemaVersion: 1,
        providers: {
          deepseek: [{ ...baseEntry, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
        },
      }, // explicit zero cost
      { schemaVersion: 1, providers: { deepseek: [baseEntry] } }, // back to omitted cost
    ]
    let idx = 0
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(payloads[idx++]), { status: 200 }))
    const manager = new PiCatalogCacheManager({
      cachePath,
      registry,
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
    })

    // 1. Omitted cost -> resolver returns null (allows static fallback)
    const r1 = await manager.refresh({ url: 'https://catalog.test/ds.json', force: true })
    expect(r1.changedProviders).toEqual(['deepseek'])
    expect(resolve('deepseek', 'deepseek-flash')).toBeNull()

    // 2. Omitted -> explicit zero cost -> detected as changed, resolver returns skipFallback: true
    const r2 = await manager.refresh({ url: 'https://catalog.test/ds.json', force: true })
    expect(r2.changedProviders).toEqual(['deepseek'])
    expect(resolve('deepseek', 'deepseek-flash')).toMatchObject({ skipFallback: true })

    // 3. Explicit zero cost -> omitted -> detected as changed, resolver returns null again
    const r3 = await manager.refresh({ url: 'https://catalog.test/ds.json', force: true })
    expect(r3.changedProviders).toEqual(['deepseek'])
    expect(resolve('deepseek', 'deepseek-flash')).toBeNull()
  })
})
