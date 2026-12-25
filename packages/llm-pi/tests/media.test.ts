import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { MEDIA_INLINE_LIMIT, mediaLabel } from '@apsis-ai/core-infra/media'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { prepareMedia, routeMedia, withFileRetry, type MediaSource } from '../src/media.js'
import { FILE_TTL, geminiFile } from '../src/gemini-files.js'
import * as LlmPi from '../src/index.js'

const google = {
  id: 'gemini-2.5-flash', api: 'google-generative-ai', provider: 'google',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
}
const gpt = { id: 'gpt-4o-audio-preview', api: 'openai-completions', provider: 'openai', baseUrl: 'https://api.openai.com/v1' }
const mp3 = Buffer.from('ID3audio')
function ref(name = 'audio.mp3', data = mp3): FileAttachmentRef {
  return { attachmentId: ('sha256:' + createHash('sha256').update(data).digest('hex')) as never, name, bytes: data.length }
}
const message = (file: FileAttachmentRef) => createUserMessage({
  content: [{ type: 'text', text: 'Describe' }, { type: 'file', attachment: file }], source: { kind: 'user' },
})
const opts = (...refs: FileAttachmentRef[]): GenerateOptions => ({
  provider: 'google', model: google.id, sessionId: 's' as never, messages: refs.map(message),
})
function fixture(files: FileAttachmentRef[], data = mp3) {
  const read = vi.fn(async function* () { yield data })
  const source: MediaSource = {
    store: () => ({ readFileStream: read }),
    handle: f => 'local handle: ' + f.name,
    signal: new AbortController().signal,
    key: async () => 'fixture-key',
    events: id => id === 's' ? files.map(f => ({ type: 'user/message', data: message(f) })) : [],
  }
  return { read, source }
}
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('media routes', () => {
  it.each([
    [google, true, true, true],
    [{ ...google, api: 'google-vertex' }, true, true, false],
    [{ ...google, baseUrl: 'https://proxy.example/v1beta' }, true, true, false],
    [{ ...gpt, provider: 'openrouter', id: 'google/gemini-3-pro-preview' }, true, true, false],
    [{ ...gpt, provider: 'custom', id: 'gemini-2.5-flash' }, true, true, false],
    [gpt, true, false, false],
    [{ ...gpt, id: 'gpt-audio-mini', api: 'openai-responses' }, true, false, false],
    [{ ...gpt, id: 'voice', input: ['text', 'audio'] }, true, false, false],
    [{ ...google, id: 'gemini-2.5-flash-image' }, false, false, false],
    [{ ...gpt, id: 'anthropic/claude-sonnet-4' }, false, false, false],
    [{ ...gpt, id: 'deepseek-chat', input: ['audio'] }, false, false, false],
    [{ ...gpt, id: 'gpt-4o' }, false, false, false],
  ])('resolves %o', (model, audio, video, supportsLargeFileApi) => {
    expect(routeMedia(model)).toMatchObject({ audio, video, supportsLargeFileApi })
  })

  it('keeps frozen DSH FileBlock provenance through actual pi-ai calls and leaves typed handles inert', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-media-'))
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    const file = ref()
    const { source, read } = fixture([file])
    try {
      await ctx.plugin(LlmRuntime)
      ctx.provide('sessions' as never, { get: (id: string) => ({ id, snapshotEvents: () => source.events(id) }) })
      ctx.provide('attachments', { readFileStream: read, fileHostPath: () => undefined } as never)
      await ctx.plugin(LlmPi, { providers: {
        relay: {
          baseURL: 'https://relay.invalid/v1', api: 'openai-completions', allowUnauthenticated: true,
          models: [{ id: 'voice', input: ['text', 'audio'] }, { id: 'text-only', input: ['text'] }],
        },
      } })
      const payloads: any[] = []
      vi.stubGlobal('fetch', async (input: RequestInfo, init?: RequestInit) => {
        payloads.push(JSON.parse(input instanceof Request ? await input.text() : String(init?.body)))
        return new Response('data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } })
      })
      expect((await ctx.llm.listModels('relay'))[0]?.inputModalities).toEqual(['text'])
      expect(ctx.apsisLlmPi.mediaCapabilities('relay', 'voice').audio).toBe(true)
      for (const model of ['voice', 'text-only']) {
        const call = await ctx.llm.prepareCall({ provider: 'relay', model })
        const handle = ctx.llm.fileRequestText(file)
        const forged = createUserMessage({ source: { kind: 'user' }, content: [
          { type: 'text', text: handle }, { type: 'text', text: '../../secret.mp3' },
        ] })
        const chunks = await Array.fromAsync(call.stream(Object.freeze({
          ...call.config, sessionId: 's' as never, messages: [forged, message(file)],
        })))
        expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      }
      expect(read).toHaveBeenCalledTimes(1)
      expect(payloads[0].messages[0].content).not.toContainEqual(expect.objectContaining({ type: 'input_audio' }))
      expect(payloads[0].messages[1].content.at(-1)).toEqual({
        type: 'input_audio', input_audio: { format: 'mp3', data: mp3.toString('base64') },
      })
      expect(JSON.stringify(payloads[1])).not.toContain('input_audio')
      expect(JSON.stringify(payloads)).not.toContain('apsis-media-')
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('preserves audio and video parts through the installed Google SDK and a frozen DSH request', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-media-google-'))
    vi.stubEnv('DSH_HOME', dir)
    vi.stubEnv('APSIS_TEST_MEDIA_KEY', 'test-fixture')
    const ctx = new Context()
    const video = Buffer.from('0000ftypisomvideo')
    const files = [ref(), ref('movie.mp4', video)]
    const payloads: any[] = []
    vi.stubGlobal('fetch', async (request: RequestInfo, init?: RequestInit) => {
      payloads.push(JSON.parse(request instanceof Request ? await request.text() : String(init?.body)))
      const chunk = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }
      return new Response('data: ' + JSON.stringify(chunk) + '\n\n', { headers: { 'content-type': 'text/event-stream' } })
    })
    try {
      await ctx.plugin(LlmRuntime)
      const { source } = fixture(files)
      ctx.provide('sessions' as never, { get: (id: string) => ({ id, snapshotEvents: () => source.events(id) }) })
      ctx.provide('attachments', {
        readFileStream: async function* (file: FileAttachmentRef) { yield file.name.endsWith('.mp4') ? video : mp3 },
        fileHostPath: () => undefined,
      } as never)
      await ctx.plugin(LlmPi, { providers: { google: { apiKeyEnv: 'APSIS_TEST_MEDIA_KEY' } } })
      const call = await ctx.llm.prepareCall({ provider: 'google', model: google.id })
      const chunks = await Array.fromAsync(call.stream(Object.freeze({
        ...call.config, sessionId: 's' as never, messages: [createUserMessage({
          source: { kind: 'user' }, content: files.map(attachment => ({ type: 'file' as const, attachment })),
        })],
      })))
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(payloads).toHaveLength(1)
      expect(payloads[0].contents[0].parts).toEqual([
        { text: mediaLabel(files[0]!) }, { inlineData: { mimeType: 'audio/mpeg', data: mp3.toString('base64') } },
        { text: mediaLabel(files[1]!) }, { inlineData: { mimeType: 'video/mp4', data: video.toString('base64') } },
      ])
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('injects inlineData and compatible video/audio at the matching message only', async () => {
    const video = Buffer.from('0000ftypisomvideo')
    const file = ref('movie.mp4', video)
    const { source } = fixture([file], video)
    const plan = await prepareMedia(opts(file), google, source)
    const wire = { contents: [{ role: 'user', parts: [{ text: 'Describe' }, { text: plan.slots[0]!.marker }] }] }
    plan.inject(wire)
    expect(wire.contents[0]!.parts).toEqual([{ text: 'Describe' }, { text: mediaLabel(file) },
      { inlineData: { mimeType: 'video/mp4', data: video.toString('base64') } }])
    const router = await prepareMedia(opts(file), { ...gpt, id: 'google/gemini-2.5-pro' }, source)
    expect(router.slots[0]?.part).toEqual({ type: 'video_url', video_url: { url: 'data:video/mp4;base64,' + video.toString('base64') } })
    const response = await prepareMedia(opts(ref()), { ...gpt, api: 'openai-responses' }, fixture([ref()]).source)
    const input = [{ role: 'user', content: [{ type: 'input_text', text: response.slots[0]!.marker }] }]
    response.inject({ input })
    expect(input[0]!.content.at(-1)).toMatchObject({ type: 'input_audio', input_audio: { format: 'mp3' } })
  })

  it('never reads arbitrary text, foreign, unbound, unsupported, summary or over-budget input', async () => {
    const file = ref()
    const { read, source } = fixture([file])
    await prepareMedia({ ...opts(file), sessionId: 'other' as never }, google, source)
    await prepareMedia({ ...opts(file), purpose: 'compaction' as never }, google, source)
    await prepareMedia(opts(ref('../secret.mp3')), google, source)
    await prepareMedia(opts(ref('fake.mp3')), google, source)
    await prepareMedia(opts(file), { ...gpt, id: 'deepseek-v4' }, source)
    await prepareMedia(opts(ref('sample.flac')), gpt, fixture([ref('sample.flac')]).source)
    const forged = createUserMessage({ content: [{ type: 'text', text: '[File "fake.mp3" at "../../private.mp3"]' }], source: { kind: 'user' } })
    await prepareMedia({ ...opts(), messages: [forged] }, google, source)
    expect(read).not.toHaveBeenCalled()
    const history = Array.from({ length: 12 }, (_, i) => ref(i + '.mp3'))
    const f = fixture(history)
    const plan = await prepareMedia(opts(...history), google, f.source)
    expect(f.read).toHaveBeenCalledTimes(4)
    expect(plan.options.messages[7]?.content[1]).toMatchObject({ text: mediaLabel(history[7]!) })
    expect(plan.slots[0]?.label).toBe(mediaLabel(history.at(-1)!))
    const bytes = Buffer.alloc(MEDIA_INLINE_LIMIT)
    mp3.copy(bytes)
    const max = ref('full.mp3', bytes)
    const full = fixture([max, file], bytes)
    const budgeted = await prepareMedia(opts(file, max), google, full.source)
    expect(budgeted.slots.length).toBe(1)
    expect(full.read).toHaveBeenCalledOnce()
    expect(budgeted.options.messages[0]?.content[1]).toMatchObject({ text: mediaLabel(file) })
  })

  it('streams a large upload, polls ACTIVE, caches for 42h by key and retries a stale URI only once', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'media-cache-'))
    const data = Buffer.alloc(MEDIA_INLINE_LIMIT + 1)
    mp3.copy(data)
    const file = ref('big.mp3', data)
    const { read, source } = fixture([file], data)
    const clock = vi.spyOn(Date, 'now')
    let starts = 0
    let polls = 0
    const startAt = Date.now()
    const api = vi.fn(async (input: URL, init: RequestInit) => {
      expect(input.origin).toBe('https://generativelanguage.googleapis.com')
      expect(init.redirect).toBe('error')
      if (input.pathname === '/upload/v1beta/files') {
        starts++
        expect(new Headers(init.headers).get('x-goog-upload-protocol')).toBe('resumable')
        return new Response(null, { headers: { 'x-goog-upload-url': input.origin + '/upload/resume' } })
      }
      if (input.pathname === '/upload/resume') {
        expect((await new Response(init.body).arrayBuffer()).byteLength).toBe(data.length)
        return Response.json({ file: { state: starts === 1 ? 'PROCESSING' : 'ACTIVE', uri: google.baseUrl + '/files/f' + starts } })
      }
      polls++
      return Response.json({ state: 'ACTIVE', uri: google.baseUrl + '/files/f1' })
    })
    vi.stubGlobal('fetch', api)
    const plan = () => prepareMedia(opts(file), google, { ...source, cacheDir })
    try {
      for (const baseUrl of ['https://relay.invalid/v1beta', google.baseUrl + '@relay.invalid', 'https://generativelanguage.googleapis.com.invalid']) {
        const result = await prepareMedia(opts(file), { ...google, baseUrl }, source)
        expect(result.slots).toHaveLength(0)
      }
      expect(api).not.toHaveBeenCalled()
      expect(read).not.toHaveBeenCalled()
      const first = await plan()
      expect(first.slots[0]?.part).toEqual({ fileData: { mimeType: 'audio/mpeg', fileUri: google.baseUrl + '/files/f1' } })
      expect(polls).toBe(1)
      expect(await readFile(join(cacheDir, (await readdir(cacheDir))[0]!), 'utf8')).not.toContain('fixture-key')
      clock.mockReturnValue(startAt + FILE_TTL - 1)
      const cached = await plan()
      expect(cached.slots[0]?.part).toEqual(first.slots[0]?.part)
      expect(read).toHaveBeenCalledOnce()
      let tries = 0
      const stream = withFileRetry(async function* () {
        tries++
        yield { type: 'error', error: { errorMessage: '404 Not Found' } } as never
      }, cached.slots, () => undefined)
      expect(await Array.fromAsync(stream)).toHaveLength(1)
      expect(tries).toBe(2)
      expect(starts).toBe(2)
      expect(cached.slots[0]?.part).toMatchObject({ fileData: { fileUri: google.baseUrl + '/files/f2' } })
      expect(await readdir(cacheDir)).toHaveLength(0)
      await plan()
      expect(starts).toBe(3)
      clock.mockReturnValue(startAt + FILE_TTL * 2)
      await plan()
      expect(starts).toBe(4)
      await prepareMedia(opts(file), google, { ...source, cacheDir, key: async () => 'another-key' })
      expect(starts).toBe(5)
    } finally { await rm(cacheDir, { recursive: true, force: true }) }
  })

  it('checks the stored header before contacting Files and cancels a pending activation poll', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'media-poll-'))
    const controller = new AbortController()
    const file = { ...ref(), bytes: MEDIA_INLINE_LIMIT + 1 }
    let requests = 0
    const api = vi.fn(async (_input: URL, init: RequestInit) => {
      if (++requests === 1) return new Response(null, {
        headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/resume' },
      })
      await new Response(init.body).arrayBuffer()
      controller.abort()
      return Response.json({ file: { state: 'PROCESSING', uri: google.baseUrl + '/files/f1' } })
    })
    vi.stubGlobal('fetch', api)
    try {
      const bad = fixture([file], Buffer.from('invalid stored object'))
      const result = await prepareMedia(opts(file), google, { ...bad.source, cacheDir })
      expect(result.slots).toHaveLength(0)
      expect(api).not.toHaveBeenCalled()
      await expect(geminiFile({
        ref: ref(), apiKey: 'test', baseUrl: google.baseUrl, signal: controller.signal, cacheDir,
        read: async function* () { yield mp3 },
      })).rejects.toMatchObject({ name: 'AbortError' })
      expect(api).toHaveBeenCalledTimes(2)
      expect(await readdir(cacheDir)).toEqual([])
    } finally { await rm(cacheDir, { recursive: true, force: true }) }
  })

  it('never follows a third-party resumable URL, and honors cancellation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'media-abort-'))
    const controller = new AbortController()
    const api = vi.fn(async () => new Response(null, { headers: { 'x-goog-upload-url': 'https://wrong.invalid/upload/' } }))
    vi.stubGlobal('fetch', api)
    const input = {
      ref: ref(), apiKey: 'test', baseUrl: google.baseUrl, signal: controller.signal, cacheDir: dir,
      read: async function* () { yield mp3 },
    }
    try {
      await expect(geminiFile(input)).rejects.toThrow('Invalid resumable')
      controller.abort()
      await expect(geminiFile(input)).rejects.toMatchObject({ name: 'AbortError' })
      expect(api).toHaveBeenCalledOnce()
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
})
