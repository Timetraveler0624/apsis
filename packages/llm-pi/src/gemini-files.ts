import { createHash } from 'node:crypto'
import { readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { mediaMime, validMediaRef, type MediaRef } from '@apsis-ai/core-infra/media'
import { assertPathInsideDir, writeJsonAtomic } from './fs-atomic.js'

const ORIGIN = 'https://generativelanguage.googleapis.com'
export const FILE_TTL = 42 * 60 * 60 * 1000

/** Files API accepts Developer API keys only. Vertex, OAuth and compatible relays have no implicit fallback. */
export function directGemini(url: string): boolean {
  return url === ORIGIN || url === ORIGIN + '/' || /^https:\/\/generativelanguage\.googleapis\.com\/v1(?:beta|alpha)?\/?$/.test(url)
}

function safeFileUri(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(ORIGIN + '/v1beta/files/')
    && /^[a-zA-Z0-9_-]+$/.test(value.slice(ORIGIN.length + '/v1beta/files/'.length))
}

class FilesError extends Error {
  constructor(readonly status: number) { super('Gemini Files API returned ' + status) }
}

type FileInfo = { uri?: string; name?: string; state?: string }
type GeminiUpload = {
  ref: MediaRef
  apiKey: string
  baseUrl: string
  signal: AbortSignal
  read: (signal: AbortSignal) => AsyncIterable<Uint8Array>
  cacheDir?: string
}

function cacheFile({ ref, apiKey, cacheDir }: GeminiUpload) {
  const fingerprint = createHash('sha256').update(apiKey).digest('hex')
  const key = createHash('sha256').update([ref.attachmentId, fingerprint, ORIGIN].join('\n')).digest('hex')
  const root = cacheDir ?? dshHomePath('cache', 'gemini-files')
  return assertPathInsideDir(join(root, key + '.json'), cacheDir ?? dshHomePath(), 'Gemini file cache')
}

/** Do not evict a replacement published by another request after this one started. */
export async function forgetGeminiFile(input: GeminiUpload, uri: string) {
  const path = cacheFile(input)
  try {
    const cached = JSON.parse(await readFile(path, 'utf8')) as { uri: string }
    if (cached.uri === uri) await unlink(path)
  } catch { /* Expiry and eviction are best effort. */ }
}

export async function geminiFile(input: GeminiUpload, refresh = false): Promise<string> {
  const { ref, apiKey, baseUrl } = input
  if (!directGemini(baseUrl) || !apiKey || !validMediaRef(ref)) throw new Error('Unavailable Files API route')
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(180_000)])
  signal.throwIfAborted()
  const path = cacheFile(input)
  if (!refresh) {
    try {
      const cached = JSON.parse(await readFile(path, { encoding: 'utf8', signal })) as { at: number; uri: string }
      const age = Date.now() - cached.at
      if (age >= 0 && age < FILE_TTL && safeFileUri(cached.uri)) return cached.uri
    } catch { signal.throwIfAborted() }
  }
  await unlink(path).catch(() => {})
  const mime = mediaMime(ref.name)!
  const request = async (url: string, init: RequestInit) => {
    const target = new URL(url)
    if (target.origin !== ORIGIN || target.username || target.password) throw new Error('Unexpected Files API origin')
    const response = await fetch(target, { ...init, signal, redirect: 'error' })
    if (!response.ok) {
      await response.body?.cancel()
      throw new FilesError(response.status)
    }
    return response
  }
  const keyHeader = { 'x-goog-api-key': apiKey }
  const upload = async () => {
    const chunks = input.read(signal)[Symbol.asyncIterator]()
    try {
      // readMedia verifies the header before yielding. Do not even send the file
      // name to a remote service when a previously recorded object is missing or invalid.
      const head = await chunks.next()
      if (head.done) throw new Error('Empty media')
      async function* body() {
        yield head.value
        for (;;) {
          const chunk = await chunks.next()
          if (chunk.done) break
          yield chunk.value
        }
      }
      return await transfer(body())
    } finally {
      await chunks.return?.()
    }
  }
  const transfer = async (data: AsyncIterable<Uint8Array>) => {
    const start = await request(ORIGIN + '/upload/v1beta/files', {
      method: 'POST',
      headers: {
        ...keyHeader, 'Content-Type': 'application/json', 'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start', 'X-Goog-Upload-Header-Content-Length': String(ref.bytes),
        'X-Goog-Upload-Header-Content-Type': mime,
      },
      body: JSON.stringify({ file: { display_name: ref.name } }),
    })
    const url = start.headers.get('x-goog-upload-url')
    await start.body?.cancel()
    if (!url || !url.startsWith(ORIGIN + '/upload/')) throw new Error('Invalid resumable upload URL')
    const body = Readable.toWeb(Readable.from(data, { objectMode: false, signal }), {
      strategy: { highWaterMark: 64 * 1024, size: chunk => chunk.byteLength },
    })
    const finished = await request(url, {
      method: 'POST', duplex: 'half', body,
      headers: {
        'Content-Length': String(ref.bytes), 'Content-Type': mime,
        'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize',
      },
    } as RequestInit)
    let file = (await finished.json() as { file: FileInfo }).file
    const uri = file.uri ?? ORIGIN + '/v1beta/' + file.name
    if (!safeFileUri(uri)) throw new Error('Invalid file URI')
    for (let delay = 500; file.state === 'PROCESSING' || !file.state; delay = Math.min(delay * 2, 4_000)) {
      await sleep(delay, undefined, { signal })
      file = await (await request(uri, { headers: keyHeader })).json() as FileInfo
    }
    if (file.state !== 'ACTIVE' || (file.uri && file.uri !== uri)) throw new Error('Media processing failed')
    signal.throwIfAborted()
    await writeJsonAtomic(path, { at: Date.now(), uri }, { shouldCommit: () => !signal.aborted }).catch(() => {})
    return uri
  }
  try {
    return await upload()
  } catch (error) {
    if (!refresh && error instanceof FilesError && [403, 404].includes(error.status)) {
      signal.throwIfAborted()
      return upload()
    }
    throw error
  }
}
