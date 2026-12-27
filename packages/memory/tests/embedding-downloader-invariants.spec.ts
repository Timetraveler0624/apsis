import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'

interface FaultState {
  failWriteOnSecondChunk: boolean
  asyncOpenDelayMs: number
  failMetaTmpWrite: boolean
}

const fault: FaultState = {
  failWriteOnSecondChunk: false,
  asyncOpenDelayMs: 0,
  failMetaTmpWrite: false,
}

vi.mock('node:fs', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs')>()
  return {
    ...real,
    createWriteStream: (filePath: Parameters<typeof real.createWriteStream>[0], opts?: Parameters<typeof real.createWriteStream>[1]) => {
      if (!fault.failWriteOnSecondChunk && fault.asyncOpenDelayMs === 0) {
        return real.createWriteStream(filePath, opts)
      }
      const target = String(filePath)
      const flags = typeof opts === 'object' && opts && 'flags' in opts ? String(opts.flags ?? 'w') : 'w'
      let chunksSeen = 0
      let closedFlag = false
      let opened = false
      const fake = new Writable({
        emitClose: true,
        autoDestroy: true,
        construct(cb) {
          if (fault.asyncOpenDelayMs > 0) {
            setTimeout(() => {
              if (!fake.destroyed) {
                opened = true
                if (flags !== 'a' || !real.existsSync(target)) {
                  real.writeFileSync(target, Buffer.alloc(0))
                }
              }
              cb()
            }, fault.asyncOpenDelayMs)
            return
          }
          opened = true
          if (flags !== 'a' || !real.existsSync(target)) {
            real.writeFileSync(target, Buffer.alloc(0))
          }
          cb()
        },
        write(chunk: Buffer, _enc, cb) {
          chunksSeen += 1
          if (fault.failWriteOnSecondChunk && chunksSeen >= 2) {
            setImmediate(() => {
              const err = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
              cb(err)
            })
            return
          }
          if (opened) real.appendFileSync(target, chunk)
          cb()
        },
        destroy(err, cb) {
          // Simulate delayed async FD closure so waitForWriteStreamClose MUST await `close`, not `destroyed`.
          setTimeout(() => {
            closedFlag = true
            cb(err)
          }, 25)
        },
      })
      fake.on('close', () => { closedFlag = true })
      Object.defineProperty(fake, 'closed', { get: () => closedFlag })
      return fake as unknown as ReturnType<typeof real.createWriteStream>
    },
    writeFileSync: ((filePath: Parameters<typeof real.writeFileSync>[0], data: Parameters<typeof real.writeFileSync>[1], opts?: Parameters<typeof real.writeFileSync>[2]) => {
      if (fault.failMetaTmpWrite && String(filePath).includes('.part.meta.json.')) {
        throw Object.assign(new Error('ENOSPC writing sidecar'), { code: 'ENOSPC' })
      }
      return real.writeFileSync(filePath, data, opts)
    }) as typeof real.writeFileSync,
  }
})

import {
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  DEFAULT_MEMORY_EMBEDDING_CONFIG,
  downloadModelFileWithEndpointFailover,
  resolveLocalModelDir,
  WorkerEmbeddingEngine,
} from '../src/embedding/index.js'

const tempDirs: string[] = []
const servers: Server[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'apsis-emb-inv-'))
  tempDirs.push(dir)
  return dir
}

async function listen(server: Server): Promise<string> {
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP port')
  return `http://127.0.0.1:${String(addr.port)}`
}

afterEach(async () => {
  fault.failWriteOnSecondChunk = false
  fault.asyncOpenDelayMs = 0
  fault.failMetaTmpWrite = false
  for (const s of servers.splice(0)) {
    await new Promise<void>(resolve => s.close(() => resolve()))
  }
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

describe('Embedding downloader R4 invariants (D3-R4-01..04)', () => {
  it('never promotes truncated output on ENOSPC during stream end without Content-Length and awaits real FD close on abort (D3-R4-01)', async () => {
    const dir = makeTempDir()

    // 1) HTTP 200 without Content-Length (chunked), 100B + 200B where 2nd write hits ENOSPC:
    fault.failWriteOnSecondChunk = true
    const chunkedServer = await listen(
      createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.flushHeaders()
        res.write(Buffer.alloc(100, 0x31), () => {
          setTimeout(() => {
            res.end(Buffer.alloc(200, 0x32))
          }, 15)
        })
      }),
    )
    const destEnospc = join(dir, 'onnx', 'enospc.onnx')
    await expect(
      downloadModelFileWithEndpointFailover([chunkedServer], DEFAULT_LOCAL_EMBEDDING_MODEL, 'onnx/enospc.onnx', destEnospc, {
        headerTimeoutMs: 500,
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow(/ENOSPC/)
    expect(existsSync(destEnospc)).toBe(false)

    // 2) Abort during first chunk progress callback while WriteStream open/close is async: no stray `.tmp` left behind!
    fault.failWriteOnSecondChunk = false
    fault.asyncOpenDelayMs = 20
    const abortCtrl = new AbortController()
    const simpleServer = await listen(
      createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '120' })
        res.end(Buffer.alloc(120, 0x33))
      }),
    )
    const destAbort = join(dir, 'onnx', 'abort-close.onnx')
    await expect(
      downloadModelFileWithEndpointFailover([simpleServer], DEFAULT_LOCAL_EMBEDDING_MODEL, 'onnx/abort-close.onnx', destAbort, {
        headerTimeoutMs: 500,
        timeoutMs: 2_000,
        signal: abortCtrl.signal,
        onFileProgress: down => {
          if (down > 0) abortCtrl.abort(new Error('cancel-first-chunk'))
        },
      }),
    ).rejects.toThrow(/cancel-first-chunk/)
    await new Promise(r => setTimeout(r, 40))
    const onnxEntries = (await import('node:fs')).readdirSync(join(dir, 'onnx'))
    expect(onnxEntries.filter(n => n.startsWith('abort-close.onnx'))).toEqual([])
  })

  it('invalidates stale strong-ETag sidecar BEFORE replacing shared .part so sidecar write failure can never splice B+A (D3-R4-02)', async () => {
    const dir = makeTempDir()
    const payloadA = Buffer.alloc(100, 0x41) // 'AAAA...'
    const payloadB = Buffer.alloc(100, 0x42) // 'BBBB...'
    let mode: 'B-drop' | 'A-full-or-range' = 'B-drop'
    const rangesSeenInRound2: Array<string | undefined> = []

    const server = await listen(
      createServer((req, res) => {
        if (mode === 'B-drop') {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(payloadB.length),
            etag: '"B"',
          })
          res.flushHeaders()
          res.write(payloadB.subarray(0, 32))
          setTimeout(() => res.socket?.destroy(), 30)
          return
        }
        rangesSeenInRound2.push(req.headers.range)
        if (req.headers.range && req.headers['if-range'] === '"A"') {
          const start = Number(/^bytes=(\d+)-$/.exec(req.headers.range)?.[1] ?? 0)
          const slice = payloadA.subarray(start)
          res.writeHead(206, {
            'content-type': 'application/octet-stream',
            'content-length': String(slice.length),
            'content-range': `bytes ${String(start)}-${String(payloadA.length - 1)}/${String(payloadA.length)}`,
            etag: '"A"',
          })
          res.end(slice)
          return
        }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(payloadA.length),
          etag: '"A"',
        })
        res.end(payloadA)
      }),
    )

    const dest = join(dir, 'onnx', 'sidecar-atomic.onnx')
    mkdirSync(join(dir, 'onnx'), { recursive: true })
    // Seed old `.part` (40B of A) + old sidecar with strong ETag "A"
    writeFileSync(`${dest}.part`, payloadA.subarray(0, 40))
    writeFileSync(
      `${dest}.part.meta.json`,
      JSON.stringify({
        url: `${server}/${DEFAULT_LOCAL_EMBEDDING_MODEL}/resolve/main/onnx/sidecar-atomic.onnx`,
        etag: '"A"',
      }),
      'utf8',
    )

    // Round 1: server serves 200 ETag "B" (32B then drops), AND sidecar write fails with ENOSPC!
    fault.failMetaTmpWrite = true
    await expect(
      downloadModelFileWithEndpointFailover([server], DEFAULT_LOCAL_EMBEDDING_MODEL, 'onnx/sidecar-atomic.onnx', dest, {
        headerTimeoutMs: 500,
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow()
    // Old sidecar `"A"` MUST be invalidated so `.part` (32B of B) is unresumable!
    expect(existsSync(`${dest}.part.meta.json`)).toBe(false)

    // Round 2: server serves A again -> must issue a full GET (NO Range) and produce 100% pure A!
    fault.failMetaTmpWrite = false
    mode = 'A-full-or-range'
    await downloadModelFileWithEndpointFailover([server], DEFAULT_LOCAL_EMBEDDING_MODEL, 'onnx/sidecar-atomic.onnx', dest, {
      headerTimeoutMs: 500,
      timeoutMs: 2_000,
    })
    expect(rangesSeenInRound2).toEqual([undefined])
    expect(readFileSync(dest).equals(payloadA)).toBe(true)
  })

  it('restarts cleanly from byte 0 on HTTP 206 with explicit Content-Length: 0 (D3-R4-03)', async () => {
    const dir = makeTempDir()
    const payload = Buffer.alloc(100, 0x5a)
    const seenRanges: Array<string | undefined> = []

    const server = await listen(
      createServer((req, res) => {
        seenRanges.push(req.headers.range)
        if (req.headers.range) {
          res.writeHead(206, {
            'content-type': 'application/octet-stream',
            'content-range': 'bytes 40-99/100',
            'content-length': '0',
            etag: '"rev"',
          })
          res.end()
          return
        }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(payload.length),
          etag: '"rev"',
        })
        res.end(payload)
      }),
    )

    const dest = join(dir, 'onnx', 'zero-len-206.onnx')
    mkdirSync(join(dir, 'onnx'), { recursive: true })
    writeFileSync(`${dest}.part`, payload.subarray(0, 40))
    writeFileSync(
      `${dest}.part.meta.json`,
      JSON.stringify({
        url: `${server}/${DEFAULT_LOCAL_EMBEDDING_MODEL}/resolve/main/onnx/zero-len-206.onnx`,
        etag: '"rev"',
      }),
      'utf8',
    )

    await downloadModelFileWithEndpointFailover([server], DEFAULT_LOCAL_EMBEDDING_MODEL, 'onnx/zero-len-206.onnx', dest, {
      headerTimeoutMs: 500,
      timeoutMs: 2_000,
    })
    expect(seenRanges).toEqual(['bytes=40-', undefined])
    expect(readFileSync(dest).equals(payload)).toBe(true)
  })

  it('reclaims expired lock owner private .tmp files for known model assets without touching unrelated files (D3-R4-04)', async () => {
    const dir = makeTempDir()
    const modelId = 'test-org/stale-tmp-reclaim'
    const modelDir = resolveLocalModelDir(dir, modelId)
    const lockPath = join(modelDir, '.download.lock')
    const staleToken = 'dead-worker-token-123'
    const staleOnnxTmp = join(modelDir, 'onnx', `model_quantized.onnx.${staleToken}.tmp`)
    const staleMetaTmp = join(modelDir, `tokenizer.json.part.meta.json.${staleToken}.tmp`)
    const unrelatedFile = join(modelDir, 'custom-user-note.tmp')

    mkdirSync(join(modelDir, 'onnx'), { recursive: true })
    writeFileSync(staleOnnxTmp, Buffer.alloc(128, 0xaa))
    writeFileSync(staleMetaTmp, '{}', 'utf8')
    writeFileSync(unrelatedFile, 'keep-me', 'utf8')
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: staleToken, startedAt: Date.now() - 20 * 60_000 }), 'utf8')
    const past = new Date(Date.now() - 20 * 60_000)
    utimesSync(lockPath, past, past)

    const server = await listen(
      createServer((_req, res) => {
        res.writeHead(503).end('unavailable')
      }),
    )

    const engine = new WorkerEmbeddingEngine(dir)
    const cfg = { ...DEFAULT_MEMORY_EMBEDDING_CONFIG, localModel: modelId, hfEndpoint: server }
    await expect(engine.embedBatch(['hi'], cfg, { allowDownloadWait: true })).rejects.toThrow(/HTTP 503/)
    expect(existsSync(staleOnnxTmp)).toBe(false)
    expect(existsSync(staleMetaTmp)).toBe(false)
    expect(existsSync(unrelatedFile)).toBe(true)
    await engine.dispose()
  })
})
