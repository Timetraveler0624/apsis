import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { MEDIA_LIMIT, MEDIA_PATH, sniffMedia } from '../src/media.js'
import { mountMediaRoutes, validatedFileChunks } from '../src/media-http.js'
import { resolveConnectionRequestAdmission } from '../src/http-action.js'

const wav = Buffer.from('RIFF1234WAVEaudio-bytes')
describe('streaming media intake', () => {
  it.each([
    ['mp3', 'ID3', 'audio/mpeg'], ['mp3', '\xff\xfb', 'audio/mpeg'],
    ['wav', 'RIFF1234WAVE', 'audio/wav'], ['flac', 'fLaC', 'audio/flac'],
    ['ogg', 'OggS', 'audio/ogg'], ['aac', '\xff\xf1', 'audio/aac'],
    ['m4a', '0000ftypM4A ', 'audio/mp4'], ['mp4', '0000ftypisom', 'video/mp4'],
    ['mov', '0000ftypqt  ', 'video/quicktime'], ['webm', '\x1a\x45\xdf\xa3', 'video/webm'],
  ])('accepts matching signatures for %s, including split headers', async (ext, data, mime) => {
    const bytes = Buffer.from(data + 'payload', 'latin1')
    const name = 'test.' + ext!.toUpperCase()
    expect(sniffMedia(name, bytes)).toBe(mime)
    expect(sniffMedia(name, Buffer.from('<html>'))).toBeUndefined()
    const parts = await Array.fromAsync(validatedFileChunks(name, (async function* () {
      for (const byte of bytes) yield Uint8Array.of(byte)
    })()))
    expect(Buffer.concat(parts)).toEqual(bytes)
  })

  it('enforces 100 MiB on chunked bodies without trusting a length or extension', async () => {
    const chunk = Buffer.alloc(1024 * 1024)
    wav.copy(chunk)
    async function consume(extra: boolean) {
      let size = 0
      for await (const b of validatedFileChunks('a.wav', (async function* () {
        for (let i = 0; i < 100; i++) yield chunk
        if (extra) yield Uint8Array.of(0)
      })())) size += b.length
      return size
    }
    expect(await consume(false)).toBe(MEDIA_LIMIT)
    await expect(consume(true)).rejects.toThrow('MEDIA_TOO_LARGE')
    expect(sniffMedia('x.mp3', Buffer.from([255, 241]))).toBeUndefined()
    expect(sniffMedia('x.mp4', Buffer.from('1234ftypavif'))).toBeUndefined()
    expect(sniffMedia('x.mp4', wav)).toBeUndefined()
    expect(sniffMedia('x.html', wav)).toBeUndefined()
  })

  it('only serves committed owner media, honors seeks and unregisters on disposal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'media-route-'))
    const path = join(dir, 'sample.wav')
    const id = 'sha256:' + createHash('sha256').update(wav).digest('hex')
    const ref = { attachmentId: id, bytes: wav.length, name: 'sample.wav' }
    const events: unknown[] = []
    const live = { id: 'one', snapshotEvents: () => events }
    const close = vi.fn(async () => {})
    const hostPath = vi.fn(() => path)
    const services = {
      sessions: { get: (sid: string) => sid === 'one' ? live : undefined },
      sessionPersistence: {
        open: async (sid: string) => sid === 'cold' ? { id: sid, read: async () => ({ events }), close } : undefined,
      },
      attachments: { fileHostPath: hostPath },
      fileUploads: { async uploadStream({ data }: { data: AsyncIterable<Buffer> }) {
        await writeFile(path, data)
        return { receiptId: 'receipt', file: ref }
      } },
    }
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    const register = (r: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
      routes.set(r.path, r.handler)
      return () => routes.delete(r.path)
    }
    const conn = { admit: vi.fn((req: IncomingMessage) => req.headers.authorization
      ? { peer: { principal: { kind: req.headers.authorization }, signal: new AbortController().signal } }
      : { rejection: 401 }) }
    const media = mountMediaRoutes({ register } as never, req => resolveConnectionRequestAdmission(conn, req),
      (key => services[key as keyof typeof services]) as never)
    const server = createServer((req, res) => {
      const handler = routes.get(req.url!.split('?')[0]!)
      if (handler) handler(req, res)
      else void media.upload(req, res, async () => { res.writeHead(404).end() })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port
    const url = origin + MEDIA_PATH + '?sessionId=one&attachmentId=' + encodeURIComponent(id)
    const headers = { authorization: 'owner' }
    const get = (target = url, range?: string) => fetch(target, { headers: { ...headers, ...(range ? { range } : {}) } })
    const post = (body: Buffer) => fetch(origin + '/api/session/uploadFileBinary?sessionId=one&name=sample.wav', {
      method: 'POST', body, headers: { ...headers, 'content-type': 'application/octet-stream' },
    }).then(r => r.json())
    try {
      expect((await fetch(url)).status).toBe(401)
      expect((await fetch(url, { headers: { authorization: 'guest' } })).status).toBe(403)
      expect(await post(Buffer.from('<html>'))).toMatchObject({ ok: false, error: { details: { reason: 'MEDIA_UNSUPPORTED' } } })
      expect(await post(wav)).toMatchObject({ ok: true, value: { receiptId: 'receipt' } })
      expect((await get()).status).toBe(404)
      events.push({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'file', attachment: ref }] } })
      expect((await get(url.replace('one', 'two'))).status).toBe(404)
      expect((await get(url.replace('one', '..%2Fsecret'))).status).toBe(404)
      expect((await get(url + 'bad')).status).toBe(404)
      expect(hostPath).not.toHaveBeenCalled()
      const response = await get(url, 'bytes=8-11')
      expect(response.status).toBe(206)
      expect(response.headers.get('content-range')).toBe('bytes 8-11/' + wav.length)
      expect(response.headers.get('content-type')).toBe('audio/wav')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.headers.get('accept-ranges')).toBe('bytes')
      expect(await response.text()).toBe('WAVE')
      expect(await (await get(url.replace('one', 'cold'), 'bytes=8-11')).text()).toBe('WAVE')
      expect(close).toHaveBeenCalledOnce()
      expect(await (await get(url, 'bytes=-5')).text()).toBe('bytes')
      expect(await (await get(url, 'bytes=12-')).text()).toBe('audio-bytes')
      for (const range of ['bytes=100-', 'bytes=2-1', 'bytes=-0', 'bytes=0-1,3-4', 'bytes=a-b']) {
        const invalid = await get(url, range)
        expect(invalid.status).toBe(416)
        expect(invalid.headers.get('content-range')).toBe('bytes */' + wav.length)
      }
      const head = await fetch(url, { method: 'HEAD', headers })
      expect(head.status).toBe(200)
      expect(head.headers.get('content-length')).toBe(String(wav.length))
      expect(await (await get()).text()).toBe(wav.toString())
      await writeFile(path, Buffer.alloc(wav.length))
      expect((await get()).status).toBe(404)
      media.dispose()
      expect((await get()).status).toBe(404)
      expect(routes.size).toBe(0)
    } finally {
      server.closeAllConnections()
      server.close()
      await rm(dir, { force: true, recursive: true })
    }
  })

  it('rejects cold media when a same-ID live session replaces it and forwards AbortSignal with single handle close', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'media-race-'))
    const path = join(dir, 'sample.wav')
    await writeFile(path, wav)
    const id = 'sha256:' + createHash('sha256').update(wav).digest('hex')
    const ref = { attachmentId: id, bytes: wav.length, name: 'sample.wav' }
    const coldEvents = [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'file', attachment: ref }] } }]
    let liveReplacement: { id: string; snapshotEvents: () => unknown[] } | undefined
    const seenSignals: (AbortSignal | undefined)[] = []
    const close = vi.fn(async () => {})
    let swapPersistenceDuringRead = false
    let activePersistence: Record<string, unknown> = {
      open: async (sid: string, _mode: string, opts?: { signal?: AbortSignal }) => {
        seenSignals.push(opts?.signal)
        if (sid !== 'swap' && sid !== 'hotswap') return undefined
        return {
          id: sid,
          read: async (_from: number, _limit: unknown, readOpts?: { signal?: AbortSignal }) => {
            seenSignals.push(readOpts?.signal)
            if (sid === 'swap') {
              // Simulate a same-ID live session without the attachment taking over mid-read.
              liveReplacement = { id: 'swap', snapshotEvents: () => [] }
            }
            if (sid === 'hotswap' && swapPersistenceDuringRead) {
              // Simulate `sessionPersistence` service being hot-swapped mid-cold-read.
              activePersistence = { open: async () => undefined }
            }
            return { events: coldEvents }
          },
          close,
        }
      },
    }
    const services = {
      sessions: { get: (sid: string) => (sid === 'swap' ? liveReplacement : undefined) },
      get sessionPersistence() {
        return activePersistence
      },
      attachments: { fileHostPath: () => path },
    }
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    const register = (r: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
      routes.set(r.path, r.handler)
      return () => routes.delete(r.path)
    }
    const conn = { admit: () => ({ peer: { principal: { kind: 'owner' }, signal: new AbortController().signal } }) }
    const media = mountMediaRoutes({ register } as never, req => resolveConnectionRequestAdmission(conn, req),
      (key => services[key as keyof typeof services]) as never)
    const server = createServer((req, res) => {
      const handler = routes.get(req.url!.split('?')[0]!)
      if (handler) handler(req, res)
      else res.writeHead(404).end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port
    const url = origin + MEDIA_PATH + '?sessionId=swap&attachmentId=' + encodeURIComponent(id)
    try {
      // Replaced mid-read -> MUST return 404 immediately and pass `{ signal }` into open & read with 1 close.
      expect((await fetch(url)).status).toBe(404)
      expect(seenSignals).toHaveLength(2)
      expect(seenSignals[0]).toBeInstanceOf(AbortSignal)
      expect(seenSignals[1]).toBeInstanceOf(AbortSignal)
      expect(close).toHaveBeenCalledTimes(1)
      // Subsequent Range request against the same ID MUST stay 404 (no stale cold cache reuse).
      expect((await fetch(url, { headers: { range: 'bytes=0-3' } })).status).toBe(404)
      // Hot-swapping `sessionPersistence` during cold read MUST fail closed with 404 (never 206).
      swapPersistenceDuringRead = true
      const swapUrl = origin + MEDIA_PATH + '?sessionId=hotswap&attachmentId=' + encodeURIComponent(id)
      expect((await fetch(swapUrl, { headers: { range: 'bytes=0-3' } })).status).toBe(404)
    } finally {
      media.dispose()
      server.closeAllConnections()
      server.close()
      await rm(dir, { force: true, recursive: true })
    }
  })

  it('serves cold media with 206 through real Cordis Service proxies via stable identity and returns 404 on replacement', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'media-cordis-'))
    const path = join(dir, 'sample.wav')
    await writeFile(path, wav)
    const id = 'sha256:' + createHash('sha256').update(wav).digest('hex')
    const ref = { attachmentId: id, bytes: wav.length, name: 'sample.wav' }
    const coldEvents = [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'file', attachment: ref }] } }]

    let onReadHook: (() => Promise<void>) | undefined
    class FakePersistence extends Service {
      readonly identity = Symbol('sessionPersistence')
      constructor(ctx: Context) {
        super(ctx, 'sessionPersistence' as never, true)
      }
      async open(sid: string) {
        return {
          id: sid,
          read: async () => {
            if (onReadHook) await onReadHook()
            return { events: coldEvents }
          },
          close: async () => {},
        }
      }
    }

    const root = new Context()
    const fork1 = root.plugin(FakePersistence)
    await fork1
    // Confirm real Cordis returns fresh proxy wrappers across `get()` calls while `identity` stays stable.
    expect(root.get('sessionPersistence' as never)).not.toBe(root.get('sessionPersistence' as never))
    expect((root.get('sessionPersistence' as never) as { identity: symbol }).identity)
      .toBe((root.get('sessionPersistence' as never) as { identity: symbol }).identity)

    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
    const register = (r: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
      routes.set(r.path, r.handler)
      return () => routes.delete(r.path)
    }
    const conn = { admit: () => ({ peer: { principal: { kind: 'owner' }, signal: new AbortController().signal } }) }
    const media = mountMediaRoutes(
      { register } as never,
      req => resolveConnectionRequestAdmission(conn, req),
      (key => {
        if (key === 'sessionPersistence') return root.get('sessionPersistence' as never)
        if (key === 'attachments') return { fileHostPath: () => path }
        return undefined
      }) as never,
    )
    const server = createServer((req, res) => {
      const handler = routes.get(req.url!.split('?')[0]!)
      if (handler) handler(req, res)
      else res.writeHead(404).end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port
    const url = origin + MEDIA_PATH + '?sessionId=cold-real&attachmentId=' + encodeURIComponent(id)
    try {
      // Normal cold playback under real Cordis proxies MUST succeed with 206!
      const okRes = await fetch(url, { headers: { range: 'bytes=8-11' } })
      expect(okRes.status).toBe(206)
      expect(await okRes.text()).toBe('WAVE')

      // Replacing the persistence service mid-read changes `identity` -> MUST fail closed with 404!
      onReadHook = async () => {
        await fork1.dispose()
        await root.plugin(FakePersistence)
      }
      const swappedRes = await fetch(url, { headers: { range: 'bytes=8-11' } })
      expect(swappedRes.status).toBe(404)

      // Cold log WITHOUT attachment -> briefly activated live session WITH attachment -> detached before
      // `stillBound()` check -> MUST fail closed with 404 (boundLive tracks the activated session)!
      let ephemeralLive: { id: string; snapshotEvents: () => unknown[] } | undefined
      let detachOnHostPath = false
      const liveEphemeralRoutes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>()
      const media2 = mountMediaRoutes(
        {
          register(r: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
            liveEphemeralRoutes.set(r.path, r.handler)
            return () => liveEphemeralRoutes.delete(r.path)
          },
        } as never,
        req => resolveConnectionRequestAdmission(conn, req),
        (key => {
          if (key === 'sessions') return { get: (sid: string) => (sid === 'ephemeral' ? ephemeralLive : undefined) }
          if (key === 'sessionPersistence') {
            return {
              identity: Symbol('empty-cold'),
              open: async (sid: string) => ({
                id: sid,
                read: async () => {
                  // Cold log has NO attachment; a live session carrying it appears mid-read, then detaches!
                  ephemeralLive = { id: sid, snapshotEvents: () => coldEvents }
                  detachOnHostPath = true
                  return { events: [] }
                },
                close: async () => {},
              }),
            }
          }
          if (key === 'attachments') {
            return {
              fileHostPath: () => {
                if (detachOnHostPath) ephemeralLive = undefined
                return path
              },
            }
          }
          return undefined
        }) as never,
      )
      const server2 = createServer((req, res) => {
        const h = liveEphemeralRoutes.get(req.url!.split('?')[0]!)
        if (h) h(req, res)
        else res.writeHead(404).end()
      })
      await new Promise<void>(resolve => server2.listen(0, '127.0.0.1', resolve))
      const origin2 = 'http://127.0.0.1:' + (server2.address() as { port: number }).port
      try {
        const res2 = await fetch(
          origin2 + MEDIA_PATH + '?sessionId=ephemeral&attachmentId=' + encodeURIComponent(id),
          { headers: { range: 'bytes=8-11' } },
        )
        expect(res2.status).toBe(404)
      } finally {
        media2.dispose()
        server2.closeAllConnections()
        server2.close()
      }
    } finally {
      media.dispose()
      server.closeAllConnections()
      server.close()
      await root.fiber.dispose()
      await rm(dir, { force: true, recursive: true })
    }
  })
})
