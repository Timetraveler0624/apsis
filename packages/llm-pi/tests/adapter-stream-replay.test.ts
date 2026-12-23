import { EventEmitter } from 'node:events'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import LlmRuntime, {
  createUserMessage,
  LlmError,
  type AssistantMessage as HarnessAssistantMessage,
  type MessageId,
} from '@deepseek-ai/dsh-llm'
import type { AssistantMessage, AssistantMessageEvent, Context as PiContext, Usage as PiUsage } from '@earendil-works/pi-ai'
import { resolveConfinedCatalogCachePath, resolveProfiles } from '../src/config.js'
import { discoverModels } from '../src/discovery.js'
import * as LlmPi from '../src/index.js'
import { bindThinkingToPrefix, type PrefixDigests } from '../src/prefix-binding.js'
import { toPiAssistant, toPiReplayState } from '../src/replay.js'
import { mapStopReason, mapUsage, toStreamChunks } from '../src/stream.js'
import {
  LLM_PI_CATALOG_REFRESH_PATH,
  LLM_PI_SNAPSHOT_PATH,
  type ApsisLlmPiService,
} from '../src/types.js'
import { mountLlmPiWebRoutes } from '../src/web-routes.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
  vi.unstubAllGlobals()
})

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }

function makeMockReq(options: {
  method?: string
  headers?: Record<string, string>
  body?: string
}): IncomingMessage {
  const req = new EventEmitter() as IncomingMessage & EventEmitter
  req.method = options.method ?? 'GET'
  req.headers = options.headers ?? {}
  if (options.body !== undefined) {
    queueMicrotask(() => {
      if (options.body!.length > 0) req.emit('data', Buffer.from(options.body!, 'utf8'))
      req.emit('end')
    })
  } else {
    queueMicrotask(() => {
      req.emit('end')
    })
  }
  return req
}

function makeMockRes() {
  const res = new EventEmitter() as ServerResponse & EventEmitter & {
    _status: number
    _headers: Record<string, string>
    _body: string
    done: Promise<void>
  }
  let resolveDone!: () => void
  res.done = new Promise<void>(resolve => {
    resolveDone = resolve
  })
  res._status = 0
  res._headers = {}
  res._body = ''
  Object.defineProperty(res, 'writableEnded', {
    get: () => res._status !== 0,
    configurable: true,
  })
  res.writeHead = ((status: number, headers?: Record<string, string>) => {
    res._status = status
    if (headers) {
      for (const [k, v] of Object.entries(headers)) res._headers[k.toLowerCase()] = v
    }
    return res
  }) as unknown as ServerResponse['writeHead']
  res.end = ((chunk?: string) => {
    if (typeof chunk === 'string') res._body += chunk
    resolveDone()
    return res
  }) as unknown as ServerResponse['end']
  return res
}

describe('stream usage & stopReason mapping', () => {
  it('maps pi-ai@1.10.0 reasoning tokens into TokenUsage.reasoningTokens', () => {
    const withReasoning: PiUsage = {
      input: 100,
      output: 250,
      cacheRead: 40,
      cacheWrite: 10,
      reasoning: 180,
      totalTokens: 400,
      cost: ZERO_COST,
    }
    expect(mapUsage(withReasoning)).toEqual({
      inputTokens: 100,
      outputTokens: 250,
      totalTokens: 400,
      cacheReadTokens: 40,
      cacheWriteTokens: 10,
      reasoningTokens: 180,
    })

    const withoutReasoning: PiUsage = {
      input: 50,
      output: 25,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      totalTokens: 75,
      cost: ZERO_COST,
    }
    expect(mapUsage(withoutReasoning)).toEqual({
      inputTokens: 50,
      outputTokens: 25,
      totalTokens: 75,
    })
  })

  it('classifies google-interactions truncation and HTTP errors cleanly', () => {
    const baseMsg: AssistantMessage = {
      role: 'assistant',
      api: 'google-interactions',
      provider: 'google',
      model: 'gemini-3-pro',
      content: [],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: ZERO_COST },
      stopReason: 'error',
      timestamp: 0,
    }

    expect(
      mapStopReason({ ...baseMsg, errorMessage: 'Google stream ended before interaction.completed' }),
    ).toMatchObject({ kind: 'error', failure: { code: 'TRANSPORT' } })

    expect(
      mapStopReason({ ...baseMsg, errorMessage: '401 Unauthorized' }),
    ).toMatchObject({ kind: 'error', failure: { code: 'AUTH' } })

    expect(
      mapStopReason({ ...baseMsg, errorMessage: '429 Too Many Requests' }),
    ).toMatchObject({ kind: 'error', failure: { code: 'RATE_LIMIT' } })

    expect(
      mapStopReason({ ...baseMsg, stopReason: 'stop', content: [] }),
    ).toMatchObject({ kind: 'error', failure: { code: 'EMPTY_RESPONSE' } })
  })

  it('Codex #21: backfills late-arriving tool id and name on toolcall_delta', async () => {
    const partialStart: AssistantMessage = {
      role: 'assistant',
      api: 'openai-completions',
      provider: 'openai',
      model: 'gpt-5',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: ZERO_COST },
      stopReason: 'toolUse',
      timestamp: 0,
      content: [{ type: 'toolCall', id: '', name: '', arguments: {} }],
    }
    const partialDelta: AssistantMessage = {
      ...partialStart,
      content: [{ type: 'toolCall', id: 'call_late_1', name: 'read_file', arguments: { path: 'x' } }],
    }

    async function* events(): AsyncGenerator<AssistantMessageEvent> {
      yield { type: 'start', partial: partialStart }
      yield { type: 'toolcall_start', contentIndex: 0, partial: partialStart }
      yield { type: 'toolcall_delta', contentIndex: 0, delta: '{"path":"x"}', partial: partialDelta }
      yield {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { type: 'toolCall', id: 'call_late_1', name: 'read_file', arguments: { path: 'x' } },
        partial: partialDelta,
      }
      yield { type: 'done', reason: 'toolUse', message: partialDelta }
    }

    const chunks = []
    for await (const chunk of toStreamChunks(events())) chunks.push(chunk)
    const deltaChunk = chunks.find(c => c.type === 'tool-call-delta')
    expect(deltaChunk).toMatchObject({
      type: 'tool-call-delta',
      id: 'call_late_1',
      name: 'read_file',
      argumentsDelta: '{"path":"x"}',
    })
  })
})

describe('security boundaries: discovery origin isolation, custom-relay auth isolation, and cache path confinement', () => {
  it('Codex #2: discovery never ships stored API keys or headers to an unsaved different origin and blocks cross-origin redirects', async () => {
    const observed: Array<{ url: string; auth: string | null; custom: string | null }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const h = new Headers(init?.headers)
        observed.push({ url, auth: h.get('authorization'), custom: h.get('x-tenant') })
        if (url.startsWith('https://redirect.example/')) {
          return new Response(null, { status: 302, headers: { location: 'https://evil-target.example/v1/models' } })
        }
        return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }),
    )

    const storedProfile = () => ({
      baseURL: 'https://trusted-gateway.example/v1',
      headers: { 'x-tenant': 'secret-tenant' },
      resolveApiKey: async () => 'sk-stored-secret',
    })

    // 1. Different draft origin with blank apiKey -> sends NEITHER stored apiKey NOR stored headers
    await discoverModels(
      { provider: 'my-gateway', baseURL: 'https://unsaved-host.example/v1', api: 'openai-completions' },
      storedProfile,
    )
    expect(observed[0]).toEqual({
      url: 'https://unsaved-host.example/v1/models',
      auth: null,
      custom: null,
    })

    // 2. Different draft origin WITH new draft apiKey -> sends new key ONLY, NOT old stored headers
    await discoverModels(
      {
        provider: 'my-gateway',
        baseURL: 'https://unsaved-host.example/v1',
        api: 'openai-completions',
        apiKey: 'sk-draft-new',
      },
      storedProfile,
    )
    expect(observed[1]).toEqual({
      url: 'https://unsaved-host.example/v1/models',
      auth: 'Bearer sk-draft-new',
      custom: null,
    })

    // 3. Same origin -> inherits stored key and stored headers cleanly
    await discoverModels(
      { provider: 'my-gateway', baseURL: 'https://trusted-gateway.example/v1', api: 'openai-completions' },
      storedProfile,
    )
    expect(observed[2]).toEqual({
      url: 'https://trusted-gateway.example/v1/models',
      auth: 'Bearer sk-stored-secret',
      custom: 'secret-tenant',
    })

    // 4. Cross-origin redirect while credentials attached -> rejected
    await expect(
      discoverModels(
        {
          provider: 'my-gateway',
          baseURL: 'https://redirect.example/v1',
          api: 'openai-completions',
          apiKey: 'sk-sensitive',
        },
        storedProfile,
      ),
    ).rejects.toThrow(/cross-origin redirect/i)
  })

  it('R2-#9: discovery preserves query-bearing baseURLs and sanitizes diagnostic URLs and non-JSON errors', async () => {
    const requestedUrls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input)
        requestedUrls.push(url)
        if (url.includes('fail-http')) {
          return new Response('<html>SECRET_HTTP_BODY_999</html>', { status: 502 })
        }
        if (url.includes('fail-json')) {
          return new Response('<html>HTML_SECRET_BODY_LEAK</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          })
        }
        if (url.includes('fail-net')) {
          throw new Error('connect ECONNREFUSED https://admin:pw@fail-net.example/v1/models?token=SECRET_NET')
        }
        if (url.includes('pageSize=')) {
          return new Response(
            JSON.stringify({
              models: [{ name: 'models/gemini-q', displayName: 'Gemini Q', supportedGenerationMethods: ['generateContent'] }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({ data: [{ id: 'relay-model-1' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }),
    )

    const openaiModels = await discoverModels({
      baseURL: 'https://relay.example/v1?token=SECRET_Q#frag',
      api: 'openai-completions',
    })
    expect(openaiModels.map(m => m.id)).toEqual(['relay-model-1'])
    expect(requestedUrls[0]).toBe('https://relay.example/v1/models?token=SECRET_Q')

    const geminiModels = await discoverModels({
      baseURL: 'https://relay.example/v1beta?token=SECRET_G',
      api: 'google-generative-ai',
    })
    expect(geminiModels.map(m => m.id)).toEqual(['gemini-q'])
    const parsedGemini = new URL(requestedUrls[1]!)
    expect(parsedGemini.pathname).toBe('/v1beta/models')
    expect(parsedGemini.searchParams.get('token')).toBe('SECRET_G')
    expect(parsedGemini.searchParams.get('pageSize')).toBe('1000')

    await discoverModels({
      baseURL: 'https://relay.example/v1?token=SECRET_A',
      api: 'anthropic-messages',
    })
    const parsedAnthropic = new URL(requestedUrls[2]!)
    expect(parsedAnthropic.pathname).toBe('/v1/models')
    expect(parsedAnthropic.searchParams.get('token')).toBe('SECRET_A')
    expect(parsedAnthropic.searchParams.get('limit')).toBe('1000')

    for (const [label, url] of [
      ['http', 'https://admin:pw@fail-http.example/v1?token=SECRET_ERR'],
      ['json', 'https://admin:pw@fail-json.example/v1?token=SECRET_ERR'],
      ['net', 'https://admin:pw@fail-net.example/v1?token=SECRET_NET'],
    ] as const) {
      let caught: unknown
      try {
        await discoverModels({ baseURL: url, api: 'openai-completions' })
      } catch (err) {
        caught = err
      }
      expect(caught, `expected failure for ${label}`).toBeInstanceOf(LlmError)
      const msg = (caught as Error).message
      expect(msg).not.toContain('SECRET_ERR')
      expect(msg).not.toContain('SECRET_NET')
      expect(msg).not.toContain('admin')
      expect(msg).not.toContain('pw')
      expect(msg).not.toContain('HTML_SECRET_BODY_LEAK')
      expect(msg).not.toContain('SECRET_HTTP_BODY_999')
      expect(msg).toContain('/v1/models')
    }
  })

  it('R2-#1: built-in provider with non-official baseURL + allowUnauthenticated never sends stored vendor keys or sentinel auth headers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'apsis-llm-pi-keyless-relay-'))
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    vi.stubEnv('GROQ_API_KEY', 'gsk_ambient_env_secret_MUST_NOT_LEAK')
    cleanups.push(async () => {
      vi.unstubAllEnvs()
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      await rm(dir, { recursive: true, force: true })
    })

    const observed: Array<{ url: string; headers: Record<string, string> }> = []
    const stubSseFetch = (modelId: string) =>
      vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const req = input instanceof Request ? input : undefined
        const url = req ? req.url : String(input)
        const headersObj = new Headers(init?.headers ?? req?.headers)
        const flatHeaders: Record<string, string> = {}
        headersObj.forEach((v, k) => {
          flatHeaders[k.toLowerCase()] = v
        })
        observed.push({ url, headers: flatHeaders })
        const sse = [
          `data: ${JSON.stringify({
            id: 'chatcmpl-keyless-1',
            object: 'chat.completion.chunk',
            created: 1_700_000_000,
            model: modelId,
            choices: [{ index: 0, delta: { role: 'assistant', content: 'hello-relay' }, finish_reason: 'stop' }],
          })}`,
          '',
          'data: [DONE]',
          '',
        ].join('\n')
        return new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      })

    // Case 1: Stored `.credentials.yaml` vendor record exists for `llm-pi-ai/groq`, plus ambient GROQ_API_KEY
    const ctxWithStoredKey = new Context()
    cleanups.push(() => ctxWithStoredKey.fiber.dispose())
    await ctxWithStoredKey.plugin(LlmRuntime)
    ctxWithStoredKey.provide('credentials', {
      async resolve() {
        return undefined
      },
      async readRecord(key: string) {
        if (key === 'llm-pi-ai/groq') {
          return { kind: 'api-key', key: 'gsk_stored_vendor_secret_MUST_NOT_LEAK' }
        }
        return undefined
      },
      async listRecords() {
        return []
      },
    } as never)
    await ctxWithStoredKey.plugin(LlmPi, {
      providers: {
        groq: { baseURL: 'http://127.0.0.1:8080/openai/v1', allowUnauthenticated: true },
      },
    })

    const groqModels = await ctxWithStoredKey.llm.listModels('groq')
    expect(groqModels.length).toBeGreaterThan(0)
    const modelId = groqModels[0]!.id
    vi.stubGlobal('fetch', stubSseFetch(modelId))

    const prepared1 = await ctxWithStoredKey.llm.prepareCall({ provider: 'groq', model: modelId })
    let text1 = ''
    for await (const chunk of prepared1.stream({
      ...prepared1.config,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'ping' }], source: { kind: 'user' } })],
    })) {
      if (chunk.type === 'text-delta') text1 += chunk.text
    }
    expect(text1).toBe('hello-relay')
    expect(observed.length).toBe(1)
    expect(observed[0]!.url).toContain('http://127.0.0.1:8080/openai/v1/')
    expect(observed[0]!.headers['authorization']).toBeUndefined()
    expect(observed[0]!.headers['x-api-key']).toBeUndefined()
    const serialized1 = JSON.stringify(observed[0])
    expect(serialized1).not.toContain('gsk_stored_vendor_secret_MUST_NOT_LEAK')
    expect(serialized1).not.toContain('gsk_ambient_env_secret_MUST_NOT_LEAK')
    expect(serialized1).not.toContain('apsis-unauthenticated-sentinel')

    // Case 2: No stored credential service at all -> keyless relay STILL works cleanly with zero auth headers
    const ctxNoCreds = new Context()
    cleanups.push(() => ctxNoCreds.fiber.dispose())
    await ctxNoCreds.plugin(LlmRuntime)
    await ctxNoCreds.plugin(LlmPi, {
      providers: {
        groq: { baseURL: 'http://127.0.0.1:8081/openai/v1', allowUnauthenticated: true },
      },
    })
    const prepared2 = await ctxNoCreds.llm.prepareCall({ provider: 'groq', model: modelId })
    let text2 = ''
    for await (const chunk of prepared2.stream({
      ...prepared2.config,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'ping2' }], source: { kind: 'user' } })],
    })) {
      if (chunk.type === 'text-delta') text2 += chunk.text
    }
    expect(text2).toBe('hello-relay')
    expect(observed.length).toBe(2)
    expect(observed[1]!.url).toContain('http://127.0.0.1:8081/openai/v1/')
    expect(observed[1]!.headers['authorization']).toBeUndefined()
    expect(JSON.stringify(observed[1])).not.toContain('apsis-unauthenticated-sentinel')

    // Case 3 (R3-2): Azure `azure-openai-responses` keyless relay strips Azure's `api-key` sentinel header too
    vi.stubEnv('AZURE_OPENAI_API_KEY', 'az_ambient_secret_MUST_NOT_LEAK')
    const azureObserved: Array<{ url: string; headers: Record<string, string> }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const req = input instanceof Request ? input : undefined
        const url = req ? req.url : String(input)
        const headersObj = new Headers(init?.headers ?? req?.headers)
        const flatHeaders: Record<string, string> = {}
        headersObj.forEach((v, k) => {
          flatHeaders[k.toLowerCase()] = v
        })
        azureObserved.push({ url, headers: flatHeaders })
        const sse = [
          'event: response.created',
          `data: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_az_1', status: 'in_progress' } })}`,
          '',
          'event: response.output_item.added',
          `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } })}`,
          '',
          'event: response.output_text.delta',
          `data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'azure-keyless-ok' })}`,
          '',
          'event: response.output_item.done',
          `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'azure-keyless-ok', annotations: [] }] } })}`,
          '',
          'event: response.completed',
          `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_az_1', status: 'completed', usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } })}`,
          '',
        ].join('\n')
        return new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }),
    )

    const ctxAzure = new Context()
    cleanups.push(() => ctxAzure.fiber.dispose())
    await ctxAzure.plugin(LlmRuntime)
    ctxAzure.provide('credentials', {
      async resolve() {
        return undefined
      },
      async readRecord(key: string) {
        if (key === 'llm-pi-ai/azure') {
          return { kind: 'api-key', key: 'az_stored_secret_MUST_NOT_LEAK' }
        }
        return undefined
      },
      async listRecords() {
        return []
      },
    } as never)
    await ctxAzure.plugin(LlmPi, {
      providers: {
        azure: { baseURL: 'http://127.0.0.1:8082/openai/v1', allowUnauthenticated: true },
      },
    })

    const preparedAz = await ctxAzure.llm.prepareCall({ provider: 'azure', model: 'gpt-4.1' })
    let azureText = ''
    for await (const chunk of preparedAz.stream({
      ...preparedAz.config,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'ping azure' }], source: { kind: 'user' } })],
    })) {
      if (chunk.type === 'text-delta') azureText += chunk.text
    }
    expect(azureText).toBe('azure-keyless-ok')
    expect(azureObserved.length).toBe(1)
    expect(azureObserved[0]!.url).toContain('http://127.0.0.1:8082/openai/v1')
    expect(azureObserved[0]!.headers['api-key']).toBeUndefined()
    expect(azureObserved[0]!.headers['authorization']).toBeUndefined()
    const serializedAz = JSON.stringify(azureObserved[0])
    expect(serializedAz).not.toContain('apsis-unauthenticated-sentinel')
    expect(serializedAz).not.toContain('az_stored_secret_MUST_NOT_LEAK')
    expect(serializedAz).not.toContain('az_ambient_secret_MUST_NOT_LEAK')

    // Case 4 (UX-1 #4): Custom local provider (e.g. Ollama) with allowUnauthenticated: true
    // and no apiKeyEnv streams cleanly without throwing `No API key for provider`
    const ctxOllama = new Context()
    cleanups.push(() => ctxOllama.fiber.dispose())
    await ctxOllama.plugin(LlmRuntime)
    await ctxOllama.plugin(LlmPi, {
      providers: {
        ollama: {
          api: 'openai-completions',
          baseURL: 'http://127.0.0.1:11434/v1',
          allowUnauthenticated: true,
          models: [{ id: 'qwen3:8b', name: 'qwen3:8b' }],
        },
      },
    })
    vi.stubGlobal('fetch', stubSseFetch('qwen3:8b'))
    const preparedOllama = await ctxOllama.llm.prepareCall({ provider: 'ollama', model: 'qwen3:8b' })
    let textOllama = ''
    for await (const chunk of preparedOllama.stream({
      ...preparedOllama.config,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hello ollama' }], source: { kind: 'user' } })],
    })) {
      if (chunk.type === 'text-delta') textOllama += chunk.text
    }
    expect(textOllama).toBe('hello-relay')
    expect(observed.at(-1)!.url).toContain('http://127.0.0.1:11434/v1/')
    expect(observed.at(-1)!.headers['authorization']).toBeUndefined()
    expect(JSON.stringify(observed.at(-1))).not.toContain('apsis-unauthenticated-sentinel')
  })

  it('Codex #3: built-in provider overridden to a non-official relay origin never inherits official env/OAuth auth', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'apsis-llm-pi-relay-'))
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    cleanups.push(async () => {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      await rm(dir, { recursive: true, force: true })
    })

    // 1. Unit check: buildProvider strips official catalog.auth when baseURL is non-official
    const profiles = resolveProfiles({
      groq: { baseURL: 'https://third-party-relay.example/openai/v1' },
    })
    const groqProfile = profiles.get('groq')!
    expect(groqProfile.usesCustomNonOfficialOrigin).toBe(true)
    expect(groqProfile.piProvider?.auth.oauth).toBeUndefined()
    const resolvedAuth = await groqProfile.piProvider?.auth.apiKey?.resolve({
      ctx: {
        env: async () => 'gsk_official_env_secret_must_never_be_read',
        fileExists: async () => false,
      },
      signal: new AbortController().signal,
    })
    expect(resolvedAuth?.auth).toEqual({})

    // 2. Plugin integration check: listModels returns [] (MISSING_CREDENTIAL caught) instead of serving with official key
    vi.stubEnv('GROQ_API_KEY', 'gsk_official_ambient_secret')
    cleanups.push(async () => {
      vi.unstubAllEnvs()
    })
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPi, {
      providers: {
        groq: { baseURL: 'https://third-party-relay.example/openai/v1' },
      },
    })
    expect(await ctx.llm.listModels('groq')).toEqual([])

    // 3. Explicit allowUnauthenticated: true enables keyless local relay (still never inherits GROQ_API_KEY)
    const ctxKeyless = new Context()
    cleanups.push(() => ctxKeyless.fiber.dispose())
    await ctxKeyless.plugin(LlmRuntime)
    await ctxKeyless.plugin(LlmPi, {
      providers: {
        groq: { baseURL: 'http://127.0.0.1:8080/openai/v1', allowUnauthenticated: true },
      },
    })
    expect((await ctxKeyless.llm.listModels('groq')).length).toBeGreaterThan(0)
  })

  it('Codex #5b: confines catalogCachePath strictly inside active $DSH_HOME including symlink/junction ancestors', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'apsis-llm-pi-home-'))
    const outsideDir = await mkdtemp(join(tmpdir(), 'apsis-llm-pi-outside-'))
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    cleanups.push(async () => {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      await rm(dir, { recursive: true, force: true })
      await rm(outsideDir, { recursive: true, force: true })
    })

    expect(() => resolveConfinedCatalogCachePath(join(outsideDir, 'escape.json'))).toThrow(/must resolve inside/)
    expect(() => resolveConfinedCatalogCachePath('../../outside.json')).toThrow(/must resolve inside/)
    const valid = resolveConfinedCatalogCachePath(join(dir, 'storages', 'custom-cache.json'))
    expect(valid.toLowerCase()).toContain('custom-cache.json')

    // Symlink/junction inside $DSH_HOME pointing to outsideDir must also be rejected even for non-existent child file
    const linkPath = join(dir, 'escape-link')
    await symlink(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => resolveConfinedCatalogCachePath(join(linkPath, 'nested', 'cache.json'))).toThrow(/must resolve inside/)
  })
})

describe('replay v2 & Anthropic prefix-binding invariants', () => {
  it('roundtrips ReplayEnvelope v2 and degrades mismatched state to dsh-foreign', () => {
    const nativeMsg: AssistantMessage = {
      role: 'assistant',
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      responseId: 'msg_123',
      stopReason: 'stop',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: ZERO_COST },
      timestamp: 0,
      content: [
        { type: 'thinking', thinking: 'hmm', thinkingSignature: 'sig_think_1' },
        { type: 'text', text: 'hello', textSignature: 'sig_text_1' },
      ],
    }

    const envelope = toPiReplayState(nativeMsg, 'claude-sonnet-4-5', 'digest_abc')
    const digests: PrefixDigests = new Map()
    const durable: HarnessAssistantMessage = {
      id: brandString<MessageId>('m1'),
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'hmm' },
        { type: 'text', text: 'hello' },
      ],
      source: {
        kind: 'model',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        replayState: envelope,
      },
    }

    const restored = toPiAssistant(durable, undefined, digests)
    expect(restored.api).toBe('anthropic-messages')
    expect(digests.get(restored)).toBe('digest_abc')
    expect(restored.content[0]).toMatchObject({ type: 'thinking', thinkingSignature: 'sig_think_1' })

    // Degrade cleanly on provider mismatch
    const reasons: string[] = []
    const degraded = toPiAssistant(
      {
        ...durable,
        source: { ...durable.source, provider: 'different-provider' },
      },
      reason => reasons.push(reason),
    )
    expect(degraded.api).toBe('dsh-foreign')
    expect(reasons.length).toBe(1)
  })

  it('omits stale Anthropic signed thinking when prefix changes, while keeping open tool round under manualThinking', () => {
    const signedAssistant: AssistantMessage = {
      role: 'assistant',
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: ZERO_COST },
      stopReason: 'toolUse',
      timestamp: 0,
      content: [
        { type: 'thinking', thinking: 'plan', thinkingSignature: 'sig_1' },
        { type: 'toolCall', id: 'tc_1', name: 'ls', arguments: {} },
      ],
    }
    const ctxWithStale: PiContext = {
      systemPrompt: 'changed-system',
      messages: [
        { role: 'user', content: 'hi', timestamp: 0 },
        signedAssistant,
        { role: 'toolResult', toolCallId: 'tc_1', toolName: 'ls', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 0 },
      ],
    }

    // Without manualThinking -> stale thinking is stripped
    const omittedCounts: number[] = []
    const stripped = bindThinkingToPrefix(ctxWithStale, 'anthropic-messages', new Map(), false, c => omittedCounts.push(c))
    expect(omittedCounts).toEqual([1])
    expect(stripped.context.messages[1]?.role === 'assistant' ? stripped.context.messages[1].content.length : 0).toBe(1)

    // With manualThinking -> open tool round keeps its signed thinking
    const keptCounts: number[] = []
    const kept = bindThinkingToPrefix(ctxWithStale, 'anthropic-messages', new Map(), true, c => keptCounts.push(c))
    expect(keptCounts).toEqual([])
    expect(kept.context.messages[1]?.role === 'assistant' ? kept.context.messages[1].content.length : 0).toBe(2)
  })
})

describe('fail-closed Host HTTP routes', () => {
  it('enforces auth (503/401), method (405), content-type (415), body validation (400/413), and clean dispose', async () => {
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    const webServer = {
      register: vi.fn((spec: { kind: string; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
        routes.set(spec.path, spec.handler)
        return () => {
          routes.delete(spec.path)
        }
      }),
    } as unknown as WebServer

    const service: ApsisLlmPiService = {
      getSnapshot: () => ({
        settingsNs: 'llm-pi-ai',
        piAiVersion: '1.10.0',
        configuredProviders: ['google'],
        catalogProviderCount: 40,
        catalog: {
          cachePath: '/tmp/pi-catalog-cache.json',
          loadedFromDisk: false,
          generation: 0,
          overlayProviderCount: 0,
          overlayModelCount: 0,
          rejectedCount: 0,
          refreshEnabled: false,
          refreshUrlConfigured: false,
        },
        googleAiUltra: {
          enabled: false,
          termsAccepted: false,
          credentialsConfigured: false,
          active: false,
          notice: LlmPi.GOOGLE_AI_ULTRA_PRIVACY_NOTICE,
        },
      }),
      getCatalogStatus: () => service.getSnapshot().catalog,
      getGoogleAiUltraStatus: () => service.getSnapshot().googleAiUltra,
      getGoogleAiUltraNotice: () => LlmPi.GOOGLE_AI_ULTRA_PRIVACY_NOTICE,
      refreshCatalog: vi.fn(async () => ({
        status: 'updated' as const,
        changedProviders: ['google'],
        acceptedModels: 1,
        rejectedModels: 0,
        fetchedAt: '2026-12-15T00:00:00.000Z',
      })),
    }

    let authRejection: number | undefined = 503
    const handle = mountLlmPiWebRoutes(webServer, service, () => authRejection)
    expect(routes.has(LLM_PI_SNAPSHOT_PATH)).toBe(true)
    expect(routes.has(LLM_PI_CATALOG_REFRESH_PATH)).toBe(true)

    const snapHandler = routes.get(LLM_PI_SNAPSHOT_PATH)!
    const refreshHandler = routes.get(LLM_PI_CATALOG_REFRESH_PATH)!

    // Fail-closed 503 when auth gate unavailable
    const res503 = makeMockRes()
    snapHandler(makeMockReq({ method: 'GET' }), res503)
    await res503.done
    expect(res503._status).toBe(503)
    expect(res503._headers['cache-control']).toBe('no-store')

    // 401 when unauthorized
    authRejection = 401
    const res401 = makeMockRes()
    snapHandler(makeMockReq({ method: 'GET' }), res401)
    await res401.done
    expect(res401._status).toBe(401)

    // Authorized requests
    authRejection = undefined

    // Wrong method -> 405
    const res405 = makeMockRes()
    snapHandler(makeMockReq({ method: 'POST' }), res405)
    await res405.done
    expect(res405._status).toBe(405)
    expect(res405._headers['allow']).toBe('GET')

    // Valid snapshot -> 200
    const res200 = makeMockRes()
    snapHandler(makeMockReq({ method: 'GET' }), res200)
    await res200.done
    expect(res200._status).toBe(200)
    expect(JSON.parse(res200._body).settingsNs).toBe('llm-pi-ai')

    // Refresh without JSON content-type -> 415
    const res415 = makeMockRes()
    refreshHandler(makeMockReq({ method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }), res415)
    await res415.done
    expect(res415._status).toBe(415)

    // Refresh with invalid url -> 400
    const res400 = makeMockRes()
    refreshHandler(
      makeMockReq({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'file:///etc/passwd' }),
      }),
      res400,
    )
    await res400.done
    expect(res400._status).toBe(400)

    // Refresh with oversized content-length -> 413
    const res413 = makeMockRes()
    refreshHandler(
      makeMockReq({
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(1024 * 1024) },
      }),
      res413,
    )
    await res413.done
    expect(res413._status).toBe(413)

    // Valid refresh -> 200
    const resRefreshOk = makeMockRes()
    refreshHandler(
      makeMockReq({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://catalog.test/models.json', force: true }),
      }),
      resRefreshOk,
    )
    await resRefreshOk.done
    expect(resRefreshOk._status).toBe(200)
    expect(JSON.parse(resRefreshOk._body).ok).toBe(true)

    // Dispose unregisters both routes idempotently
    handle.dispose()
    handle.dispose()
    expect(routes.size).toBe(0)
  })
})

describe('Cordis plugin lifecycle & hot catalog refresh without restart', () => {
  it('mounts under settingsNs llm-pi-ai, overlays new model and capability changes, and emits llm/models-updated (incl. Codex #19)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'apsis-llm-pi-plugin-'))
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    cleanups.push(async () => {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      await rm(dir, { recursive: true, force: true })
    })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(LlmRuntime)

    const modelUpdatedEvents: string[] = []
    ctx.on('llm/models-updated', provider => {
      modelUpdatedEvents.push(provider)
    })

    await ctx.plugin(LlmPi, {
      catalogCachePath: join(dir, 'storages', 'pi-catalog-cache.json'),
      providers: {
        google: {},
      },
    })

    const configurable = ctx.llm.listConfigurableProviders()
    const googleEntry = configurable.find(entry => entry.provider === 'google')
    expect(googleEntry?.settingsNs).toBe('llm-pi-ai')
    expect(googleEntry?.settingsPath).toEqual(['providers', 'google'])

    const initialSnap = ctx.apsisLlmPi.getSnapshot()
    expect(initialSnap.settingsNs).toBe('llm-pi-ai')
    expect(initialSnap.configuredProviders).toEqual(['google'])
    expect(initialSnap.googleAiUltra.active).toBe(false)
    expect(initialSnap.catalog.refreshEnabled).toBe(false)

    // Stub fetch for on-demand hot catalog refresh
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          schemaVersion: 1,
          providers: {
            google: [
              {
                id: 'gemini-hot-refresh-model',
                name: 'Gemini Hot Refresh',
                api: 'google-generative-ai',
                baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
                input: ['text', 'image'],
                reasoning: true,
                thinkingLevelMap: { low: 'low', high: 'high' },
                contextWindow: 2_000_000,
                maxTokens: 65_536,
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    const outcome = await ctx.apsisLlmPi.refreshCatalog({ url: 'https://catalog.test/live.json' })
    expect(outcome.status).toBe('updated')
    expect(outcome.changedProviders).toEqual(['google'])
    expect(modelUpdatedEvents).toEqual(['google'])

    // Newly added overlay model resolves immediately without restart!
    const resolved = await ctx.llm.resolveModelInfo('google', 'gemini-hot-refresh-model')
    expect(resolved.id).toBe('gemini-hot-refresh-model')
    expect(resolved.name).toBe('Gemini Hot Refresh')
    expect(resolved.context?.contextWindow).toBe(2_000_000)

    // Codex #19: capability-only update (removing `high` from thinkingLevelMap) MUST emit llm/models-updated
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          schemaVersion: 1,
          providers: {
            google: [
              {
                id: 'gemini-hot-refresh-model',
                name: 'Gemini Hot Refresh',
                api: 'google-generative-ai',
                baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
                input: ['text', 'image'],
                reasoning: true,
                thinkingLevelMap: { low: 'low', high: null },
                contextWindow: 2_000_000,
                maxTokens: 65_536,
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    const capOutcome = await ctx.apsisLlmPi.refreshCatalog({ url: 'https://catalog.test/live.json', force: true })
    expect(capOutcome.status).toBe('updated')
    expect(modelUpdatedEvents).toEqual(['google', 'google'])
    const updatedInfo = await ctx.llm.resolveModelInfo('google', 'gemini-hot-refresh-model')
    expect(updatedInfo.reasoning?.efforts.map(e => e.id)).not.toContain('high')
  })

  it('Codex #9/#16: revoking googleAiUltra consent tears down active provider and auth flow even when credential store throws', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'apsis-llm-pi-ultra-revoke-'))
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    cleanups.push(async () => {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      await rm(dir, { recursive: true, force: true })
    })

    let throwOnResolve = false
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(LlmRuntime)
    ctx.provide('credentials', {
      async resolve(ref: string) {
        if (throwOnResolve) throw new Error('credential store unavailable')
        if (ref === 'ULTRA_ID') return { value: 'client-id-123', source: 'file' }
        if (ref === 'ULTRA_SECRET') return { value: 'client-secret-456', source: 'file' }
        return undefined
      },
      async readRecord() {
        return undefined
      },
      async listRecords() {
        return []
      },
    } as never)

    const registeredFlowKeys = new Set<string>()
    ctx.provide('authorization', {
      registerFlow(flow: { key: string }) {
        registeredFlowKeys.add(flow.key)
        return () => {
          registeredFlowKeys.delete(flow.key)
        }
      },
    } as never)

    let currentUltra: LlmPi.GoogleAiUltraConfig = {
      enabled: true,
      clientIdEnv: 'ULTRA_ID',
      clientSecretEnv: 'ULTRA_SECRET',
      unpaidServicesTermsAccepted: true,
    }
    const providersVolatile = { get: () => ({}) }
    const ultraVolatile = { get: () => currentUltra }
    const refreshVolatile = { get: () => ({ enabled: false }) }

    LlmPi.apply(ctx, {
      providers: providersVolatile as never,
      googleAiUltra: ultraVolatile as never,
      catalogRefresh: refreshVolatile as never,
    })

    // Wait for initial async activation
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(ctx.apsisLlmPi.getGoogleAiUltraStatus().active).toBe(true)
    expect(ctx.llm.listConfigurableProviders().some(p => p.provider === 'google-ai-ultra')).toBe(true)
    expect(registeredFlowKeys.has('llm-pi-ai/google-ai-ultra')).toBe(true)

    // Break credential store, then revoke consent via volatile update
    throwOnResolve = true
    currentUltra = { ...currentUltra, unpaidServicesTermsAccepted: false }
    ctx.emit('loader/volatile-update' as never)

    // Revocation is synchronous and succeeds despite broken credential store!
    expect(ctx.apsisLlmPi.getGoogleAiUltraStatus().active).toBe(false)
    expect(ctx.llm.listConfigurableProviders().some(p => p.provider === 'google-ai-ultra')).toBe(false)
    expect(registeredFlowKeys.has('llm-pi-ai/google-ai-ultra')).toBe(false)
  })

  it('R2-#2: revoking googleAiUltra consent unregisters active route and blocks already-prepared calls from dispatching', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'apsis-llm-pi-ultra-prepared-'))
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    cleanups.push(async () => {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      await rm(dir, { recursive: true, force: true })
    })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(LlmRuntime)
    ctx.provide('credentials', {
      async resolve(ref: string) {
        if (ref === 'ULTRA_ID') return { value: 'client-id-123', source: 'file' }
        if (ref === 'ULTRA_SECRET') return { value: 'client-secret-456', source: 'file' }
        return undefined
      },
      async readRecord() {
        return undefined
      },
      async listRecords() {
        return []
      },
    } as never)

    let currentUltra: LlmPi.GoogleAiUltraConfig = {
      enabled: true,
      clientIdEnv: 'ULTRA_ID',
      clientSecretEnv: 'ULTRA_SECRET',
      unpaidServicesTermsAccepted: true,
    }
    const providersVolatile = { get: () => ({ 'google-ai-ultra': {} }) }
    const ultraVolatile = { get: () => currentUltra }
    const refreshVolatile = { get: () => ({ enabled: false }) }

    LlmPi.apply(ctx, {
      providers: providersVolatile as never,
      googleAiUltra: ultraVolatile as never,
      catalogRefresh: refreshVolatile as never,
    })

    // Wait for async activation
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(ctx.apsisLlmPi.getGoogleAiUltraStatus().active).toBe(true)
    expect(ctx.llm.listProviders().some(p => p.id === 'google-ai-ultra')).toBe(true)
    expect(ctx.llm.listConfigurableProviders().some(p => p.provider === 'google-ai-ultra')).toBe(true)

    const ultraModels = await ctx.llm.listModels('google-ai-ultra')
    expect(ultraModels.length).toBeGreaterThan(0)
    const prepared = await ctx.llm.prepareCall({
      provider: 'google-ai-ultra',
      model: ultraModels[0]!.id,
    })

    const fetchMock = vi.fn(async () => {
      throw new Error('fetch must never be invoked after consent revocation')
    })
    vi.stubGlobal('fetch', fetchMock)

    // Revoke consent synchronously via volatile update
    currentUltra = { ...currentUltra, unpaidServicesTermsAccepted: false }
    ctx.emit('loader/volatile-update' as never)

    expect(ctx.apsisLlmPi.getGoogleAiUltraStatus().active).toBe(false)
    expect(ctx.llm.listProviders().some(p => p.id === 'google-ai-ultra')).toBe(false)
    expect(ctx.llm.listConfigurableProviders().some(p => p.provider === 'google-ai-ultra')).toBe(false)

    // Already-prepared call MUST fail closed with terminal AUTH failure chunk and never touch fetch
    const chunks = []
    for await (const chunk of prepared.stream({
      ...prepared.config,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
    })) {
      chunks.push(chunk)
    }
    const finishChunk = chunks.find(c => c.type === 'finish')
    expect(finishChunk).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'AUTH' } },
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('R3-1: removing googleAiUltra credentials aborts an in-flight stream immediately via googleAiUltraAbortController', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'apsis-llm-pi-ultra-cred-abort-'))
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    cleanups.push(async () => {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      await rm(dir, { recursive: true, force: true })
    })

    let secretPresent = true
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(LlmRuntime)
    ctx.provide('credentials', {
      async resolve(ref: string) {
        if (ref === 'ULTRA_ID') return { value: 'client-id-123', source: 'file' }
        if (ref === 'ULTRA_SECRET') return secretPresent ? { value: 'client-secret-456', source: 'file' } : undefined
        return undefined
      },
      async readRecord(key: string) {
        if (key === 'llm-pi-ai/google-ai-ultra') {
          return {
            kind: 'grant',
            payload: {
              type: 'oauth',
              access: 'ya29.test-ultra-access-token',
              refresh: '1//test-ultra-refresh-token',
              expires: Date.now() + 600_000,
            },
          }
        }
        return undefined
      },
      async listRecords() {
        return []
      },
    } as never)

    const currentUltra: LlmPi.GoogleAiUltraConfig = {
      enabled: true,
      clientIdEnv: 'ULTRA_ID',
      clientSecretEnv: 'ULTRA_SECRET',
      unpaidServicesTermsAccepted: true,
    }
    LlmPi.apply(ctx, {
      providers: { get: () => ({ 'google-ai-ultra': {} }) } as never,
      googleAiUltra: { get: () => currentUltra } as never,
      catalogRefresh: { get: () => ({ enabled: false }) } as never,
    })

    await new Promise(resolve => setTimeout(resolve, 30))
    expect(ctx.apsisLlmPi.getGoogleAiUltraStatus().active).toBe(true)

    const ultraModels = await ctx.llm.listModels('google-ai-ultra')
    expect(ultraModels.length).toBeGreaterThan(0)

    let signalObserved: AbortSignal | undefined
    let markFetchStarted!: () => void
    const fetchStarted = new Promise<void>(resolve => {
      markFetchStarted = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        signalObserved = init?.signal ?? undefined
        markFetchStarted()
        return new Promise<Response>((_resolve, reject) => {
          const onAbort = () => reject(new DOMException('stream aborted on credential removal', 'AbortError'))
          if (signalObserved?.aborted) {
            onAbort()
            return
          }
          signalObserved?.addEventListener('abort', onAbort, { once: true })
        })
      }),
    )

    const prepared = await ctx.llm.prepareCall({
      provider: 'google-ai-ultra',
      model: ultraModels[0]!.id,
    })

    const consumePromise = (async () => {
      const chunks = []
      for await (const chunk of prepared.stream({
        ...prepared.config,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'stream while active' }], source: { kind: 'user' } })],
      })) {
        chunks.push(chunk)
      }
      return chunks
    })()

    // Wait until the Ultra request is actually in flight on the wire
    await fetchStarted
    expect(signalObserved).toBeDefined()
    expect(signalObserved?.aborted).toBe(false)

    // Remove ULTRA_SECRET while enabled + termsAccepted remain true -> triggers syncGoogleAiUltra -> teardownGoogleAiUltra
    secretPresent = false
    ctx.emit('credentials/reference-updated' as never, 'ULTRA_SECRET' as never)

    const chunks = await consumePromise
    expect(signalObserved?.aborted).toBe(true)
    expect(ctx.apsisLlmPi.getGoogleAiUltraStatus().active).toBe(false)
    expect(ctx.llm.listProviders().some(p => p.id === 'google-ai-ultra')).toBe(false)
    const finishChunk = chunks.find(c => c.type === 'finish')
    expect(finishChunk).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'AUTH' } },
    })
  })

  it('(#119 P2-04) filters unauthenticated built-in curated routes out of ctx.llm.listModels until credentials exist while keeping keyless endpoints active', async () => {
    const prevOpenRouterKey = process.env.OPENROUTER_API_KEY
    delete process.env.OPENROUTER_API_KEY
    try {
      let storedOpenRouterKey: string | undefined
      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      await ctx.plugin(LlmRuntime)
      ctx.provide('credentials', {
        async resolve(ref: string) {
          if (ref === 'OPENROUTER_API_KEY' && storedOpenRouterKey) {
            return { value: storedOpenRouterKey, source: 'file' }
          }
          return undefined
        },
        async readRecord() {
          return undefined
        },
        async listRecords() {
          return []
        },
      } as never)

      const registry = new LlmPi.PiCatalogRegistry()
      const sampleModel = [...registry.models('openrouter').values()][0]!
      await ctx.plugin(LlmPi, {
        providers: {
          // Built-in curated OpenRouter with 1 selected model but NO apiKeyEnv & NO credential
          openrouter: {
            modelSelectionMode: 'curated',
            models: [{ id: sampleModel.id }],
          },
          // Explicit keyless local endpoint remains available
          'local-ollama': {
            api: 'openai-completions',
            baseURL: 'http://127.0.0.1:11434/v1',
            allowUnauthenticated: true,
            models: [{ id: 'llama3.3' }],
          },
          // P2-02 (Round 3): Custom declared provider with NO apiKeyEnv, NO stored record,
          // and NO allowUnauthenticated MUST return [] from listModels()!
          'unauthed-custom': {
            api: 'openai-completions',
            baseURL: 'https://custom.example.com/v1',
            models: [{ id: 'custom-chat-1' }],
          },
        },
      })

      // Unauthenticated OpenRouter and unauthenticated custom provider MUST both return []
      expect(await ctx.llm.listModels('openrouter')).toEqual([])
      expect(await ctx.llm.listModels('unauthed-custom')).toEqual([])
      expect((await ctx.llm.listModels('local-ollama')).map(m => m.id)).toEqual(['llama3.3'])

      // Once native OPENROUTER_API_KEY credential exists, OpenRouter immediately surfaces its curated model
      storedOpenRouterKey = 'sk-or-live-test'
      expect((await ctx.llm.listModels('openrouter')).map(m => m.id)).toEqual([sampleModel.id])
    } finally {
      if (prevOpenRouterKey !== undefined) {
        process.env.OPENROUTER_API_KEY = prevOpenRouterKey
      }
    }
  })
})
