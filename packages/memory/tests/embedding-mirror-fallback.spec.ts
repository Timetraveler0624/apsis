import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_HF_ENDPOINT,
  DEFAULT_HF_MIRROR_ENDPOINT,
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  DEFAULT_MEMORY_EMBEDDING_CONFIG,
  downloadModelFileWithEndpointFailover,
  resolveHfCandidateEndpoints,
  resolveLocalModelDir,
  WorkerEmbeddingEngine,
} from '../src/embedding/index.js'

const tempDirs: string[] = []
const servers: Server[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'apsis-emb-mirror-'))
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
  for (const s of servers.splice(0)) {
    await new Promise<void>(resolve => s.close(() => resolve()))
  }
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

describe('HuggingFace mirror resolution for China mainland proxy-free resilience', () => {
  it('pairs default HuggingFace endpoint with hf-mirror and prefers mirror first on Chinese locales', () => {
    expect(resolveHfCandidateEndpoints(DEFAULT_HF_ENDPOINT, { locale: 'zh-CN', env: {} })).toEqual([
      DEFAULT_HF_MIRROR_ENDPOINT,
      DEFAULT_HF_ENDPOINT,
    ])
    expect(resolveHfCandidateEndpoints('https://HuggingFace.co/', { locale: 'zh_SG', env: {} })).toEqual([
      DEFAULT_HF_MIRROR_ENDPOINT,
      DEFAULT_HF_ENDPOINT,
    ])
    expect(resolveHfCandidateEndpoints(DEFAULT_HF_ENDPOINT, { locale: 'en-US', env: {} })).toEqual([
      DEFAULT_HF_ENDPOINT,
      DEFAULT_HF_MIRROR_ENDPOINT,
    ])
    expect(
      resolveHfCandidateEndpoints(DEFAULT_HF_ENDPOINT, {
        locale: 'en-US',
        env: { HF_ENDPOINT: 'https://custom-env-mirror.example/' },
      }),
    ).toEqual([
      'https://custom-env-mirror.example',
      DEFAULT_HF_ENDPOINT,
      DEFAULT_HF_MIRROR_ENDPOINT,
    ])
  })

  it('honors explicit non-default user endpoints exclusively without spilling over to third-party mirrors', () => {
    expect(
      resolveHfCandidateEndpoints('https://intranet-hf.local/models', { locale: 'zh-CN', env: {} }),
    ).toEqual(['https://intranet-hf.local/models'])
    expect(
      resolveHfCandidateEndpoints(DEFAULT_HF_MIRROR_ENDPOINT, { locale: 'en-US', env: {} }),
    ).toEqual([DEFAULT_HF_MIRROR_ENDPOINT])
  })

  it('fails over cleanly when primary endpoint times out on headers or serves HTML gateway / 502 and resets stale .part', async () => {
    const dir = makeTempDir()
    const seenPrimary: string[] = []
    const seenMirror: string[] = []

    const hangingPrimary = await listen(
      createServer((req, res) => {
        seenPrimary.push(req.url ?? '')
        if (req.url?.endsWith('tokenizer.json')) {
          // Hang forever without sending headers to exercise fast header timeout failover.
          return
        }
        // Return captive-portal HTML for the second file to verify HTML interception triggers failover.
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><body>blocked</body></html>')
      }),
    )

    const healthyMirror = await listen(
      createServer((req, res) => {
        seenMirror.push(req.url ?? '')
        if (req.url?.endsWith('.json')) {
          const body = JSON.stringify({ ok: true, file: req.url })
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(body)),
          })
          res.end(body)
          return
        }
        const onnxBytes = Buffer.alloc(128, 0x2a)
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(onnxBytes.length),
        })
        res.end(onnxBytes)
      }),
    )

    const tokenizerDest = join(dir, 'tokenizer.json')
    // Plant a bogus partial file from an earlier failed attempt on primary to prove failover discards it.
    writeFileSync(`${tokenizerDest}.part`, 'CORRUPT_PREFIX', 'utf8')

    const activeIdx = await downloadModelFileWithEndpointFailover(
      [hangingPrimary, healthyMirror],
      DEFAULT_LOCAL_EMBEDDING_MODEL,
      'tokenizer.json',
      tokenizerDest,
      { headerTimeoutMs: 120, timeoutMs: 2_000 },
    )
    expect(activeIdx).toBe(1)
    expect(seenPrimary).toHaveLength(1)
    expect(seenMirror).toHaveLength(1)
    expect(JSON.parse(readFileSync(tokenizerDest, 'utf8'))).toMatchObject({ ok: true })

    // Subsequent files start from the verified healthy endpoint (`activeIdx === 1`) without re-hitting primary.
    const onnxDest = join(dir, 'onnx', 'model_quantized.onnx')
    const secondIdx = await downloadModelFileWithEndpointFailover(
      [hangingPrimary, healthyMirror],
      DEFAULT_LOCAL_EMBEDDING_MODEL,
      'onnx/model_quantized.onnx',
      onnxDest,
      { startIndex: activeIdx, headerTimeoutMs: 120, timeoutMs: 2_000 },
    )
    expect(secondIdx).toBe(1)
    expect(seenPrimary).toHaveLength(1)
    expect(seenMirror).toHaveLength(2)
    expect(readFileSync(onnxDest).length).toBe(128)
  })

  it('throws cleanly when every endpoint is unreachable so callers degrade silently to FTS5', async () => {
    const dir = makeTempDir()
    const badA = await listen(createServer((_req, res) => { res.writeHead(502).end('bad gateway') }))
    const badB = await listen(createServer((_req, res) => { res.writeHead(503).end('unavailable') }))

    await expect(
      downloadModelFileWithEndpointFailover(
        [badA, badB],
        DEFAULT_LOCAL_EMBEDDING_MODEL,
        'tokenizer.json',
        join(dir, 'tokenizer.json'),
        { headerTimeoutMs: 200, timeoutMs: 1_000 },
      ),
    ).rejects.toThrow(/HTTP 503/)
  })

  it('never splices partial bytes across distinct sources across rounds or endpoint order changes (D3-R1-02)', async () => {
    const dir = makeTempDir()
    const payloadA = Buffer.alloc(100, 0x41) // 'AAAA...'
    const payloadB = Buffer.alloc(100, 0x42) // 'BBBB...'
    let allowA = false
    const rangesSeenByA: Array<string | undefined> = []

    const serverA = await listen(
      createServer((req, res) => {
        rangesSeenByA.push(req.headers.range)
        if (!allowA) {
          res.writeHead(503).end('primary temporarily unavailable')
          return
        }
        const range = req.headers.range
        if (range && /^bytes=(\d+)-$/.test(range)) {
          const start = Number(range.slice(6, -1))
          const slice = payloadA.subarray(start)
          res.writeHead(206, {
            'content-type': 'application/octet-stream',
            'content-length': String(slice.length),
            'content-range': `bytes ${String(start)}-${String(payloadA.length - 1)}/${String(payloadA.length)}`,
            etag: '"etag-a-v1"',
          })
          res.end(slice)
          return
        }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(payloadA.length),
          etag: '"etag-a-v1"',
        })
        res.end(payloadA)
      }),
    )

    const serverB = await listen(
      createServer((_req, res) => {
        // Flush 40 of 100 bytes then end early (Content-Length mismatch) so B leaves a 40B `.part`.
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(payloadB.length),
          etag: '"etag-b-v1"',
        })
        res.flushHeaders()
        res.write(payloadB.subarray(0, 40))
        setTimeout(() => res.socket?.destroy(), 30)
      }),
    )

    const dest = join(dir, 'onnx', 'model_quantized.onnx')

    // Round 1: A returns 503; B writes 40 bytes and drops.
    await expect(
      downloadModelFileWithEndpointFailover(
        [serverA, serverB],
        DEFAULT_LOCAL_EMBEDDING_MODEL,
        'onnx/model_quantized.onnx',
        dest,
        { headerTimeoutMs: 500, timeoutMs: 2_000 },
      ),
    ).rejects.toThrow()
    expect(statSync(`${dest}.part`).size).toBe(40)

    // Round 2: A recovers. Must discard B's 40-byte partial and fetch full 100 bytes from byte 0.
    allowA = true
    const idx = await downloadModelFileWithEndpointFailover(
      [serverA, serverB],
      DEFAULT_LOCAL_EMBEDDING_MODEL,
      'onnx/model_quantized.onnx',
      dest,
      { headerTimeoutMs: 500, timeoutMs: 2_000 },
    )
    expect(idx).toBe(0)
    expect(rangesSeenByA).toEqual([undefined, undefined])
    expect(readFileSync(dest).equals(payloadA)).toBe(true)
    expect(existsSync(`${dest}.part.meta.json`)).toBe(false)
  })

  it('refuses to append if a stale .part cannot be removed (D3-R1-02)', async () => {
    const dir = makeTempDir()
    const dest = join(dir, 'tokenizer.json')
    // Plant a non-empty directory at `${dest}.part` so `rmSync(partPath, { force: true })` (non-recursive) fails.
    mkdirSync(`${dest}.part`, { recursive: true })
    writeFileSync(join(`${dest}.part`, 'blocker'), 'x', 'utf8')
    const healthy = await listen(
      createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '2' })
        res.end('{}')
      }),
    )
    await expect(
      downloadModelFileWithEndpointFailover(
        [healthy],
        DEFAULT_LOCAL_EMBEDDING_MODEL,
        'tokenizer.json',
        dest,
        { headerTimeoutMs: 500, timeoutMs: 2_000 },
      ),
    ).rejects.toThrow()
  })

  it('cancels an in-flight download when hfEndpoint changes and isolates per-endpoint backoff (D3-R1-09)', async () => {
    const dir = makeTempDir()
    let slowAborted = false
    let releaseSlow!: () => void
    let markSlowReceived!: () => void
    const slowReceived = new Promise<void>(resolve => { markSlowReceived = resolve })
    const slowPrimary = await listen(
      createServer((req, res) => {
        markSlowReceived()
        req.on('close', () => { slowAborted = true })
        releaseSlow = () => {
          if (!res.writableEnded) res.writeHead(503).end('slow failed')
        }
      }),
    )
    const fastCustom = await listen(
      createServer((_req, res) => {
        res.writeHead(502).end('custom endpoint failed')
      }),
    )
    const engine = new WorkerEmbeddingEngine(dir)
    const modelId = 'test-org/switch-endpoint-model'
    const firstCfg = { ...DEFAULT_MEMORY_EMBEDDING_CONFIG, localModel: modelId, hfEndpoint: slowPrimary }
    const secondCfg = { ...DEFAULT_MEMORY_EMBEDDING_CONFIG, localModel: modelId, hfEndpoint: fastCustom }

    // Kick off non-blocking background download on slowPrimary and wait until the HTTP request hits server.
    await engine.embedBatch(['hello'], firstCfg, { allowDownloadWait: false })
    expect(engine.getRuntimeStatus(firstCfg).state).toBe('downloading')
    await slowReceived

    // Before slowPrimary settles, switch to fastCustom: must cancel slowPrimary and not inherit its state.
    await expect(engine.embedBatch(['hello'], secondCfg, { allowDownloadWait: true })).rejects.toThrow(/HTTP 502/)
    releaseSlow?.()
    await new Promise(r => setTimeout(r, 50))
    expect(slowAborted).toBe(true)
    expect(engine.getRuntimeStatus(secondCfg).state).toBe('failed')
    // Switching back to a third clean endpoint must NOT inherit fastCustom's persisted backoff failure.
    const cleanThirdCfg = { ...DEFAULT_MEMORY_EMBEDDING_CONFIG, localModel: modelId, hfEndpoint: 'https://fresh-clean.invalid' }
    expect(engine.getRuntimeStatus(cleanThirdCfg).state).toBe('idle')
    await engine.dispose()
  })

  it('does not record shared download backoff when lock ownership is lost to another worker (D3-R1-10 & D3-R2-02)', async () => {
    const dir = makeTempDir()
    const modelId = 'test-org/lock-loss-model'
    const modelDir = resolveLocalModelDir(dir, modelId)
    const lockPath = join(modelDir, '.download.lock')
    const backoffPath = join(modelDir, '.download-backoff.json')
    const partPath = join(modelDir, 'tokenizer.json.part')
    const metaPath = join(modelDir, 'tokenizer.json.part.meta.json')

    const server = await listen(
      createServer((_req, res) => {
        // Steal the lock AND plant the new worker's sentinel `.part` + `.part.meta.json` while old request is in flight.
        writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: 'other-worker-token', startedAt: Date.now() }), 'utf8')
        writeFileSync(partPath, 'NEW_OWNER_PART_SENTINEL', 'utf8')
        writeFileSync(metaPath, JSON.stringify({ url: 'https://new-owner.invalid/tokenizer.json', etag: '"new"' }), 'utf8')
        const body = JSON.stringify({ stolen: true })
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(body.length) })
        res.end(body)
      }),
    )

    const engine = new WorkerEmbeddingEngine(dir)
    const cfg = { ...DEFAULT_MEMORY_EMBEDDING_CONFIG, localModel: modelId, hfEndpoint: server }
    await expect(engine.embedBatch(['hello'], cfg, { allowDownloadWait: true })).rejects.toThrow(/lock ownership lost/i)
    expect(existsSync(backoffPath)).toBe(false)
    expect(engine.getRuntimeStatus(cfg).state).toBe('idle')
    // Old worker MUST NOT delete or overwrite the new lock holder's `.part` or `.part.meta.json`.
    expect(readFileSync(partPath, 'utf8')).toBe('NEW_OWNER_PART_SENTINEL')
    expect(JSON.parse(readFileSync(metaPath, 'utf8'))).toMatchObject({ etag: '"new"' })
    await engine.dispose()
  })

  it('rejects partial 206 promotion, mismatched Content-Range start, and validator-less Range resume (D3-R2-01)', async () => {
    const dir = makeTempDir()
    const payload = Buffer.alloc(100, 0x55)

    // 1) Partial 206 (`bytes 40-79/100`) must NEVER promote an 80-byte file as a 100-byte ONNX artifact.
    let hitsPartial = 0
    const partial206Server = await listen(
      createServer((req, res) => {
        hitsPartial += 1
        if (!req.headers.range) {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(payload.length),
            etag: '"v1"',
          })
          res.flushHeaders()
          res.write(payload.subarray(0, 40))
          setTimeout(() => res.socket?.destroy(), 30)
          return
        }
        const chunk = payload.subarray(40, 80)
        res.writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-length': String(chunk.length),
          'content-range': 'bytes 40-79/100',
          etag: '"v1"',
        })
        res.end(chunk)
      }),
    )
    const dest1 = join(dir, 'onnx', 'partial.onnx')
    await expect(
      downloadModelFileWithEndpointFailover([partial206Server], DEFAULT_LOCAL_EMBEDDING_MODEL, 'onnx/partial.onnx', dest1, {
        headerTimeoutMs: 500,
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow()
    expect(statSync(`${dest1}.part`).size).toBe(40)
    await expect(
      downloadModelFileWithEndpointFailover([partial206Server], DEFAULT_LOCAL_EMBEDDING_MODEL, 'onnx/partial.onnx', dest1, {
        headerTimeoutMs: 500,
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow(/Incomplete download/i)
    expect(hitsPartial).toBe(2)
    expect(existsSync(dest1)).toBe(false)

    // 2) Wrong Content-Range start (`bytes 0-59/100` for `Range: bytes=40-`) restarts cleanly from byte 0 instead of splicing.
    let wrongStartHits = 0
    const wrongStartServer = await listen(
      createServer((req, res) => {
        wrongStartHits += 1
        if (wrongStartHits === 1) {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(payload.length),
            etag: '"v2"',
          })
          res.flushHeaders()
          res.write(payload.subarray(0, 40))
          setTimeout(() => res.socket?.destroy(), 30)
          return
        }
        if (req.headers.range) {
          res.writeHead(206, {
            'content-type': 'application/octet-stream',
            'content-length': '60',
            'content-range': 'bytes 0-59/100',
            etag: '"v2"',
          })
          res.end(payload.subarray(0, 60))
          return
        }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(payload.length),
          etag: '"v2"',
        })
        res.end(payload)
      }),
    )
    const dest2 = join(dir, 'onnx', 'restart.onnx')
    await expect(
      downloadModelFileWithEndpointFailover([wrongStartServer], DEFAULT_LOCAL_EMBEDDING_MODEL, 'onnx/restart.onnx', dest2, {
        headerTimeoutMs: 500,
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow()
    expect(statSync(`${dest2}.part`).size).toBe(40)
    await downloadModelFileWithEndpointFailover([wrongStartServer], DEFAULT_LOCAL_EMBEDDING_MODEL, 'onnx/restart.onnx', dest2, {
      headerTimeoutMs: 500,
      timeoutMs: 2_000,
    })
    expect(wrongStartHits).toBe(3)
    expect(readFileSync(dest2).equals(payload)).toBe(true)

    // 3) No ETag/Last-Modified validator -> must NEVER send Range header on retry.
    const seenRanges: Array<string | undefined> = []
    let noValHits = 0
    const noValidatorServer = await listen(
      createServer((req, res) => {
        noValHits += 1
        seenRanges.push(req.headers.range)
        if (noValHits === 1) {
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(payload.length) })
          res.flushHeaders()
          res.write(payload.subarray(0, 40))
          setTimeout(() => res.socket?.destroy(), 30)
          return
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(payload.length) })
        res.end(payload)
      }),
    )
    const dest3 = join(dir, 'onnx', 'no-validator.onnx')
    await expect(
      downloadModelFileWithEndpointFailover([noValidatorServer], DEFAULT_LOCAL_EMBEDDING_MODEL, 'onnx/no-validator.onnx', dest3, {
        headerTimeoutMs: 500,
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow()
    expect(statSync(`${dest3}.part`).size).toBe(40)
    await downloadModelFileWithEndpointFailover([noValidatorServer], DEFAULT_LOCAL_EMBEDDING_MODEL, 'onnx/no-validator.onnx', dest3, {
      headerTimeoutMs: 500,
      timeoutMs: 2_000,
    })
    expect(seenRanges).toEqual([undefined, undefined])
    expect(readFileSync(dest3).equals(payload)).toBe(true)
  })

  it('aborts superseded download in warmupIfCached, hands off lock cleanly on non-blocking endpoint switch, and preserves URL path case (D3-R2-05)', async () => {
    const dir = makeTempDir()
    let slowAborted = false
    let markSlowHit!: () => void
    const slowHit = new Promise<void>(resolve => { markSlowHit = resolve })
    const slowServer = await listen(
      createServer((req, res) => {
        markSlowHit()
        req.on('close', () => { slowAborted = true })
        void res
      }),
    )

    let secondHitCount = 0
    let markSecondHit!: () => void
    const secondHit = new Promise<void>(resolve => { markSecondHit = resolve })
    const secondServer = await listen(
      createServer((_req, res) => {
        secondHitCount += 1
        markSecondHit()
        res.writeHead(502).end('second failed')
      }),
    )

    const engine = new WorkerEmbeddingEngine(dir)
    const modelId = 'test-org/nonblocking-switch-model'
    const cfgA = { ...DEFAULT_MEMORY_EMBEDDING_CONFIG, localModel: modelId, hfEndpoint: `${slowServer}/Models` }
    const cfgB = { ...DEFAULT_MEMORY_EMBEDDING_CONFIG, localModel: modelId, hfEndpoint: `${secondServer}/models` }
    const cfgUpper = { ...DEFAULT_MEMORY_EMBEDDING_CONFIG, localModel: modelId, hfEndpoint: `${secondServer}/Models` }

    // Start non-blocking download on cfgA, then switch non-blocking to cfgB:
    // cfgB must wait for cfgA's cancelled task to release `.download.lock` and actually hit secondServer!
    await engine.embedBatch(['hi'], cfgA, { allowDownloadWait: false })
    await slowHit
    await engine.embedBatch(['hi'], cfgB, { allowDownloadWait: false })
    await secondHit
    expect(slowAborted).toBe(true)
    expect(secondHitCount).toBeGreaterThanOrEqual(1)
    await new Promise(r => setTimeout(r, 40))

    // Path case sensitivity: `/models` failed on secondServer, while `/Models` is a distinct endpoint key.
    expect(engine.getRuntimeStatus(cfgB).state).toBe('failed')
    expect(engine.getRuntimeStatus(cfgUpper).state).toBe('idle')

    // warmupIfCached must also cancel a superseded in-flight download even when model files are not yet cached.
    let warmupSlowAborted = false
    let markWarmupHit!: () => void
    const warmupHit = new Promise<void>(resolve => { markWarmupHit = resolve })
    const warmupSlowServer = await listen(
      createServer((req, res) => {
        markWarmupHit()
        req.on('close', () => { warmupSlowAborted = true })
        void res
      }),
    )
    const cfgWarmA = { ...DEFAULT_MEMORY_EMBEDDING_CONFIG, localModel: modelId, hfEndpoint: warmupSlowServer }
    const cfgWarmB = { ...DEFAULT_MEMORY_EMBEDDING_CONFIG, localModel: modelId, hfEndpoint: 'https://other-clean.invalid' }
    await engine.embedBatch(['hi'], cfgWarmA, { allowDownloadWait: false })
    await warmupHit
    engine.warmupIfCached(cfgWarmB)
    await new Promise(r => setTimeout(r, 40))
    expect(warmupSlowAborted).toBe(true)
    await engine.dispose()
  })

  it('rejects weak ETag and Last-Modified-only Range resume, restarts cleanly on 206 Content-Length conflict, and enforces zero-write-after-cancel / lock-token staging isolation (D3-R3-01/02/03)', async () => {
    const dir = makeTempDir()
    const payloadV1 = Buffer.alloc(100, 0x41)
    const payloadV2 = Buffer.alloc(100, 0x42)

    // D3-R3-01: Weak ETag `W/"rev"` must NEVER be sent in `Range`/`If-Range` and never splice V1+V2.
    const weakRanges: Array<string | undefined> = []
    let weakHit = 0
    const weakEtagServer = await listen(
      createServer((req, res) => {
        weakHit += 1
        weakRanges.push(req.headers.range)
        if (weakHit === 1) {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(payloadV1.length),
            etag: 'W/"rev"',
            'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
          })
          res.flushHeaders()
          res.write(payloadV1.subarray(0, 40))
          setTimeout(() => res.socket?.destroy(), 30)
          return
        }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(payloadV2.length),
          etag: 'W/"rev"',
          'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
        })
        res.end(payloadV2)
      }),
    )
    const destWeak = join(dir, 'onnx', 'weak-etag.onnx')
    await expect(
      downloadModelFileWithEndpointFailover([weakEtagServer], DEFAULT_LOCAL_EMBEDDING_MODEL, 'onnx/weak-etag.onnx', destWeak, {
        headerTimeoutMs: 500,
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow()
    expect(statSync(`${destWeak}.part`).size).toBe(40)
    await downloadModelFileWithEndpointFailover([weakEtagServer], DEFAULT_LOCAL_EMBEDDING_MODEL, 'onnx/weak-etag.onnx', destWeak, {
      headerTimeoutMs: 500,
      timeoutMs: 2_000,
    })
    expect(weakRanges).toEqual([undefined, undefined])
    expect(readFileSync(destWeak).equals(payloadV2)).toBe(true)

    // D3-R3-02: Single source returning 206 with mismatched Content-Length vs Content-Range span restarts cleanly from byte 0.
    let conflictHits = 0
    const lengthConflictServer = await listen(
      createServer((req, res) => {
        conflictHits += 1
        if (conflictHits === 1) {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(payloadV1.length),
            etag: '"strong-v1"',
          })
          res.flushHeaders()
          res.write(payloadV1.subarray(0, 40))
          setTimeout(() => res.socket?.destroy(), 30)
          return
        }
        if (req.headers.range) {
          res.writeHead(206, {
            'content-type': 'application/octet-stream',
            'content-length': '61', // Conflicts with bytes 40-99/100 (60 bytes)
            'content-range': 'bytes 40-99/100',
            etag: '"strong-v1"',
          })
          res.end(payloadV1.subarray(40))
          return
        }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(payloadV1.length),
          etag: '"strong-v1"',
        })
        res.end(payloadV1)
      }),
    )
    const destConflict = join(dir, 'onnx', 'conflict.onnx')
    await expect(
      downloadModelFileWithEndpointFailover([lengthConflictServer], DEFAULT_LOCAL_EMBEDDING_MODEL, 'onnx/conflict.onnx', destConflict, {
        headerTimeoutMs: 500,
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow()
    await downloadModelFileWithEndpointFailover([lengthConflictServer], DEFAULT_LOCAL_EMBEDDING_MODEL, 'onnx/conflict.onnx', destConflict, {
      headerTimeoutMs: 500,
      timeoutMs: 2_000,
    })
    expect(conflictHits).toBe(3)
    expect(readFileSync(destConflict).equals(payloadV1)).toBe(true)

    // D3-R3-03a: Synchronous cancel inside initial onFileProgress creates zero `.part`/`.tmp` files.
    const abortCtrl = new AbortController()
    const cleanServer = await listen(
      createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(payloadV1.length) })
        res.end(payloadV1)
      }),
    )
    const destCancelInit = join(dir, 'onnx', 'cancel-init.onnx')
    await expect(
      downloadModelFileWithEndpointFailover([cleanServer], DEFAULT_LOCAL_EMBEDDING_MODEL, 'onnx/cancel-init.onnx', destCancelInit, {
        headerTimeoutMs: 500,
        timeoutMs: 2_000,
        signal: abortCtrl.signal,
        onFileProgress: () => abortCtrl.abort(new Error('cancelled-in-initial-progress')),
      }),
    ).rejects.toThrow(/cancelled-in-initial-progress/)
    expect(existsSync(`${destCancelInit}.part`)).toBe(false)
    expect(existsSync(destCancelInit)).toBe(false)

    // D3-R3-03b: Mid-stream lock theft within <50ms leaves new owner's `.part` + `.part.meta.json` 100% untouched.
    const modelId = 'test-org/midstream-lock-isolation'
    const modelDir = resolveLocalModelDir(dir, modelId)
    const lockPath = join(modelDir, '.download.lock')
    const partPath = join(modelDir, 'tokenizer.json.part')
    const metaPath = join(modelDir, 'tokenizer.json.part.meta.json')
    const twoChunkJson = JSON.stringify({ ok: true, pad: 'x'.repeat(80) })
    const midStreamServer = await listen(
      createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(twoChunkJson.length) })
        res.flushHeaders()
        res.write(twoChunkJson.slice(0, 30), () => {
          // Steal lock and plant new worker's sentinel 20ms later (well inside 500ms lock poll interval!)
          setTimeout(() => {
            writeFileSync(lockPath, JSON.stringify({ pid: 888888, token: 'new-owner', startedAt: Date.now() }), 'utf8')
            writeFileSync(partPath, 'NEW_OWNER_MIDSTREAM_SENTINEL', 'utf8')
            writeFileSync(metaPath, JSON.stringify({ url: 'https://new.invalid/t.json', etag: '"new"' }), 'utf8')
            res.end(twoChunkJson.slice(30))
          }, 20)
        })
      }),
    )
    const engine = new WorkerEmbeddingEngine(dir)
    const cfgLock = { ...DEFAULT_MEMORY_EMBEDDING_CONFIG, localModel: modelId, hfEndpoint: midStreamServer }
    await expect(engine.embedBatch(['hi'], cfgLock, { allowDownloadWait: true })).rejects.toThrow(/lock ownership lost/i)
    expect(readFileSync(partPath, 'utf8')).toBe('NEW_OWNER_MIDSTREAM_SENTINEL')
    expect(JSON.parse(readFileSync(metaPath, 'utf8'))).toMatchObject({ etag: '"new"' })
    await engine.dispose()
  })

  it('retains retiring download promise across warmupIfCached so subsequent non-blocking endpoint switch takes over lock cleanly (D3-R3-04)', async () => {
    const dir = makeTempDir()
    let markSlowHit!: () => void
    const slowHit = new Promise<void>(resolve => { markSlowHit = resolve })
    const slowServer = await listen(
      createServer((req, res) => {
        markSlowHit()
        // Keep connection open briefly on abort so lock release takes ~60ms
        req.on('close', () => {
          setTimeout(() => { if (!res.writableEnded) res.end() }, 60)
        })
      }),
    )

    let hitB = 0
    let markHitB!: () => void
    const serverBHit = new Promise<void>(resolve => { markHitB = resolve })
    const serverB = await listen(
      createServer((_req, res) => {
        hitB += 1
        markHitB()
        res.writeHead(502).end('b-failed')
      }),
    )

    const engine = new WorkerEmbeddingEngine(dir)
    const modelId = 'test-org/warmup-handoff-model'
    const cfgA = { ...DEFAULT_MEMORY_EMBEDDING_CONFIG, localModel: modelId, hfEndpoint: slowServer }
    const cfgB = { ...DEFAULT_MEMORY_EMBEDDING_CONFIG, localModel: modelId, hfEndpoint: serverB }

    await engine.embedBatch(['hi'], cfgA, { allowDownloadWait: false })
    await slowHit
    // Realistic `configure_embedding -> warmupIfCached(B)` path clears loadingPromise before embedBatch(B) runs!
    engine.warmupIfCached(cfgB)
    await new Promise(r => setTimeout(r, 5))
    await engine.embedBatch(['hi'], cfgB, { allowDownloadWait: false })
    await serverBHit
    expect(hitB).toBeGreaterThanOrEqual(1)
    await engine.dispose()
  })
})
