import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

interface Deferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

const trace: string[] = []
const createGates = new Map<string, Deferred<void>>()
let runBStarted!: Deferred<void>
let allowRunBFinish!: Deferred<void>
let releasedBWhileRunning = false

vi.mock('@huggingface/tokenizers', () => ({
  Tokenizer: class FakeTokenizer {
    encode() {
      return { ids: [1, 2], attention_mask: [1, 1], token_type_ids: [0, 0] }
    }
  },
}))

vi.mock('onnxruntime-node', () => ({
  Tensor: class FakeTensor {
    constructor(public type: string, public data: unknown, public dims: number[]) {}
  },
  InferenceSession: {
    create: async (modelPath: string) => {
      const label = modelPath.includes('model-a') ? 'A' : 'B'
      trace.push(`init:${label}`)
      const gate = createGates.get(label)
      if (gate) await gate.promise
      let inUse = false
      return {
        inputNames: ['input_ids', 'attention_mask', 'token_type_ids'],
        outputNames: ['last_hidden_state'],
        async run() {
          inUse = true
          trace.push(`run-start:${label}`)
          if (label === 'B') {
            runBStarted.resolve()
            await allowRunBFinish.promise
          }
          inUse = false
          trace.push(`run-end:${label}`)
          const val = label === 'A' ? 1 : 2
          return {
            last_hidden_state: {
              dims: [1, 2, 4],
              data: new Float32Array([val, 0, 0, 0, val, 0, 0, 0]),
            },
          }
        },
        async release() {
          if (label === 'B' && inUse) {
            releasedBWhileRunning = true
          }
          trace.push(`release:${label}:inUse=${String(inUse)}`)
        },
      }
    },
  },
}))

import {
  DEFAULT_MEMORY_EMBEDDING_CONFIG,
  resolveLocalModelDir,
  WorkerEmbeddingEngine,
} from '../src/embedding/index.js'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'apsis-emb-stale-init-'))
  tempDirs.push(dir)
  return dir
}

function seedCachedModel(cacheRoot: string, modelId: string): void {
  const modelDir = resolveLocalModelDir(cacheRoot, modelId)
  mkdirSync(join(modelDir, 'onnx'), { recursive: true })
  writeFileSync(join(modelDir, 'tokenizer.json'), '{}', 'utf8')
  writeFileSync(join(modelDir, 'tokenizer_config.json'), '{}', 'utf8')
  writeFileSync(join(modelDir, 'onnx', 'model_quantized.onnx'), Buffer.alloc(128, 0x11))
}

afterEach(() => {
  trace.length = 0
  createGates.clear()
  releasedBWhileRunning = false
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('WorkerEmbeddingEngine stale native ONNX init guard (D3-R3-04)', () => {
  it('never lets a superseded slow ONNX InferenceSession.create overwrite a newer runtime or release an active session', async () => {
    const dir = makeTempDir()
    const modelA = 'test-org/model-a'
    const modelB = 'test-org/model-b'
    seedCachedModel(dir, modelA)
    seedCachedModel(dir, modelB)

    const gateA = deferred<void>()
    const gateB = deferred<void>()
    createGates.set('A', gateA)
    createGates.set('B', gateB)
    runBStarted = deferred<void>()
    allowRunBFinish = deferred<void>()

    const engine = new WorkerEmbeddingEngine(dir)
    const cfgA = { ...DEFAULT_MEMORY_EMBEDDING_CONFIG, localModel: modelA }
    const cfgB = { ...DEFAULT_MEMORY_EMBEDDING_CONFIG, localModel: modelB }

    // Start warming up A (blocks inside InferenceSession.create)
    engine.warmupIfCached(cfgA)
    await new Promise(r => setTimeout(r, 20))
    expect(trace).toEqual(['init:A'])

    // Switch to B and finish B while A is still initializing
    const runBPromise = engine.embedBatch(['hello B'], cfgB, { allowDownloadWait: true })
    await new Promise(r => setTimeout(r, 20))
    gateB.resolve()
    await runBStarted.promise

    // Now let stale A finish InferenceSession.create while B is actively running session.run()!
    gateA.resolve()
    await new Promise(r => setTimeout(r, 20))

    // Stale A MUST release ONLY itself and MUST NOT touch or release active B.
    expect(releasedBWhileRunning).toBe(false)
    expect(trace).toContain('release:A:inUse=false')
    expect(trace.some(e => e.startsWith('release:B'))).toBe(false)

    // Finish B and confirm engine still serves B (never overwritten by stale A).
    allowRunBFinish.resolve()
    const resB = await runBPromise
    expect(resB?.modelKey).toContain('model-b')

    const secondB = await engine.embedBatch(['second B'], cfgB, { allowDownloadWait: true })
    expect(secondB?.modelKey).toContain('model-b')
    expect(trace.filter(e => e === 'init:B')).toHaveLength(1)

    await engine.dispose()
    expect(trace).toContain('release:B:inUse=false')
  })
})
