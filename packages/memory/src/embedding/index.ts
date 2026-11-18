import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { MemoryEmbeddingConfig } from '../types.js'

export const DEFAULT_LOCAL_EMBEDDING_MODEL = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2'
export const DEFAULT_HF_ENDPOINT = 'https://huggingface.co'

export const DEFAULT_MEMORY_EMBEDDING_CONFIG: MemoryEmbeddingConfig = Object.freeze({
  mode: 'local',
  localModel: DEFAULT_LOCAL_EMBEDDING_MODEL,
  hfEndpoint: DEFAULT_HF_ENDPOINT,
  apiBaseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  apiModel: 'text-embedding-3-small',
})

export interface EmbeddingUsageMeta {
  readonly provider: string
  readonly model: string
  readonly promptTokens: number
  readonly durationMs: number
}

export interface EmbedBatchResult {
  readonly modelKey: string
  readonly dim: number
  readonly vectors: readonly Float32Array[]
  /** Populated only when a paid/remote HTTP API provider was called (for `core-infra` ledger). */
  readonly apiUsage?: EmbeddingUsageMeta
}

export function normalizeEmbeddingConfig(
  raw?: Partial<MemoryEmbeddingConfig> | null,
): MemoryEmbeddingConfig {
  const mode = raw?.mode ?? 'local'
  return {
    mode:
      mode === 'local' || mode === 'openai_compatible' || mode === 'gemini' || mode === 'disabled'
        ? mode
        : 'local',
    localModel: (raw?.localModel ?? '').trim() || DEFAULT_LOCAL_EMBEDDING_MODEL,
    hfEndpoint: ((raw?.hfEndpoint ?? '').trim() || DEFAULT_HF_ENDPOINT).replace(/\/+$/, ''),
    apiBaseUrl: ((raw?.apiBaseUrl ?? '').trim() || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    apiKey: (raw?.apiKey ?? '').trim(),
    apiModel: (raw?.apiModel ?? '').trim() || 'text-embedding-3-small',
  }
}

export function computeEmbeddingModelKey(cfg: MemoryEmbeddingConfig): string {
  switch (cfg.mode) {
    case 'disabled':
      return ''
    case 'local':
      return `local:${cfg.localModel}`
    case 'openai_compatible':
      return `openai:${cfg.apiBaseUrl}:${cfg.apiModel}`
    case 'gemini':
      return `gemini:${cfg.apiModel || 'gemini-embedding-001'}`
  }
}

export function l2NormalizeInPlace(vec: Float32Array): Float32Array {
  let normSq = 0
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i]!
    normSq += v * v
  }
  if (normSq > 0) {
    const inv = 1 / Math.sqrt(normSq)
    for (let i = 0; i < vec.length; i += 1) {
      vec[i]! *= inv
    }
  }
  return vec
}

export function dotProductNormalized(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < len; i += 1) {
    sum += a[i]! * b[i]!
  }
  return sum
}

export function float32ToBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength)
}

export function blobToFloat32(blob: Uint8Array): Float32Array {
  if (blob.byteOffset % 4 === 0) {
    return new Float32Array(blob.buffer, blob.byteOffset, Math.floor(blob.byteLength / 4))
  }
  const copy = new Uint8Array(blob.byteLength)
  copy.set(blob)
  return new Float32Array(copy.buffer)
}

function sanitizeModelSlugForPath(modelId: string): string {
  return modelId.replace(/[^A-Za-z0-9._-]+/g, '--').replace(/^-+|-+$/g, '') || 'default-model'
}

const REQUIRED_LOCAL_ONNX_FILES = [
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/model_quantized.onnx',
] as const

export function resolveLocalModelDir(modelsCacheRootDir: string, modelId: string): string {
  return join(modelsCacheRootDir, sanitizeModelSlugForPath(modelId))
}

export function areLocalModelFilesCached(modelsCacheRootDir: string, modelId: string): boolean {
  const dir = resolveLocalModelDir(modelsCacheRootDir, modelId)
  return REQUIRED_LOCAL_ONNX_FILES.every(rel => existsSync(join(dir, rel)))
}

async function downloadFileAtomic(url: string, destPath: string, timeoutMs = 180_000): Promise<void> {
  if (existsSync(destPath)) return
  mkdirSync(dirname(destPath), { recursive: true })

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  timer.unref?.()

  const tmpPath = `${destPath}.${String(process.pid)}.${String(Date.now())}.tmp`
  try {
    const res = await fetch(url, { signal: ctrl.signal })
    if (!res.ok) {
      throw new Error(`HTTP ${String(res.status)} downloading ${url}`)
    }
    const buf = Buffer.from(await res.arrayBuffer())
    writeFileSync(tmpPath, buf)
    renameSync(tmpPath, destPath)
  } catch (err) {
    try {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true })
    } catch {
      // Ignore cleanup error
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

interface LoadedOnnxRuntime {
  readonly modelId: string
  readonly encodeOne: (text: string) => Promise<Float32Array>
}

/**
 * Worker-resident Dual-Mode Embedding Engine:
 * - Lazily loads `onnxruntime-node` + `@huggingface/tokenizers` strictly inside `worker_thread`
 *   so Host main thread pays zero memory/CPU overhead;
 * - Never blocks foreground `800ms` recall if the local 129MB ONNX model is not downloaded yet
 *   (warms up asynchronously while FTS5 serves immediately);
 * - Supports seamless runtime switching between `'local'`, `'openai_compatible'` (OpenAI / Ollama),
 *   `'gemini'`, and `'disabled'`.
 */
export class WorkerEmbeddingEngine {
  private loadedLocal: LoadedOnnxRuntime | null = null
  private loadingPromise: Promise<LoadedOnnxRuntime | null> | null = null
  private loadingModelKey = ''

  constructor(private readonly modelsCacheRootDir: string) {}

  private async ensureLocalLoaded(
    cfg: MemoryEmbeddingConfig,
    allowDownloadWait: boolean,
  ): Promise<LoadedOnnxRuntime | null> {
    const key = `local:${cfg.localModel}`
    if (this.loadedLocal && this.loadedLocal.modelId === cfg.localModel) {
      return this.loadedLocal
    }

    const alreadyCached = areLocalModelFilesCached(this.modelsCacheRootDir, cfg.localModel)
    if (!alreadyCached && !allowDownloadWait) {
      // Kick off non-blocking background download so future turns get vectors without stalling this turn;
      // always clear `loadingPromise` upon completion/failure so transient HTTP errors can retry cleanly!
      if (!this.loadingPromise || this.loadingModelKey !== key) {
        this.loadingModelKey = key
        this.loadingPromise = this.loadLocalInternal(cfg)
          .catch(() => null)
          .finally(() => {
            if (this.loadingModelKey === key) {
              this.loadingPromise = null
            }
          })
      }
      return null
    }

    if (this.loadingPromise && this.loadingModelKey === key) {
      return this.loadingPromise
    }

    this.loadingModelKey = key
    this.loadingPromise = this.loadLocalInternal(cfg).finally(() => {
      if (this.loadingModelKey === key) {
        this.loadingPromise = null
      }
    })
    return this.loadingPromise
  }

  private async loadLocalInternal(cfg: MemoryEmbeddingConfig): Promise<LoadedOnnxRuntime | null> {
    const modelDir = resolveLocalModelDir(this.modelsCacheRootDir, cfg.localModel)
    const baseUrl = `${cfg.hfEndpoint}/${cfg.localModel}/resolve/main`

    for (const rel of REQUIRED_LOCAL_ONNX_FILES) {
      const target = join(modelDir, rel)
      if (!existsSync(target)) {
        await downloadFileAtomic(`${baseUrl}/${rel}`, target)
      }
    }

    const ort = await import('onnxruntime-node')
    const { Tokenizer } = await import('@huggingface/tokenizers')

    const tokenizerJson = JSON.parse(readFileSync(join(modelDir, 'tokenizer.json'), 'utf8')) as Record<
      string,
      unknown
    >
    const tokenizerCfg = JSON.parse(
      readFileSync(join(modelDir, 'tokenizer_config.json'), 'utf8'),
    ) as Record<string, unknown>
    const tokenizer = new Tokenizer(tokenizerJson, tokenizerCfg)

    const session = await ort.InferenceSession.create(join(modelDir, 'onnx/model_quantized.onnx'), {
      executionProviders: ['cpu'],
      intraOpNumThreads: 2,
    })

    const hasTokenTypeIds = session.inputNames.includes('token_type_ids')
    const primaryOutName = session.outputNames[0]!

    const encodeOne = async (text: string): Promise<Float32Array> => {
      const enc = tokenizer.encode(text, { return_token_type_ids: true })
      const seqLen = Math.max(1, Math.min(enc.ids.length, 256))
      const ids = BigInt64Array.from(enc.ids.slice(0, seqLen).map(BigInt))
      const mask = BigInt64Array.from(enc.attention_mask.slice(0, seqLen).map(BigInt))

      const feeds: Record<string, import('onnxruntime-node').Tensor> = {
        input_ids: new ort.Tensor('int64', ids, [1, seqLen]),
        attention_mask: new ort.Tensor('int64', mask, [1, seqLen]),
      }
      if (hasTokenTypeIds) {
        const typeIds = BigInt64Array.from(
          (enc.token_type_ids ?? new Array<number>(seqLen).fill(0)).slice(0, seqLen).map(BigInt),
        )
        feeds.token_type_ids = new ort.Tensor('int64', typeIds, [1, seqLen])
      }

      const output = await session.run(feeds)
      const lastHidden = output[primaryOutName]
      if (!lastHidden) {
        throw new Error(`Missing ONNX output "${primaryOutName}"`)
      }

      const hiddenDim = Number(lastHidden.dims[2] ?? 384)
      const data = lastHidden.data as Float32Array
      const pooled = new Float32Array(hiddenDim)
      let maskSum = 0

      for (let t = 0; t < seqLen; t += 1) {
        const m = enc.attention_mask[t] ?? 0
        if (m === 0) continue
        maskSum += m
        const rowOffset = t * hiddenDim
        for (let d = 0; d < hiddenDim; d += 1) {
          pooled[d]! += (data[rowOffset + d] ?? 0) * m
        }
      }

      const denom = maskSum > 0 ? maskSum : 1
      for (let d = 0; d < hiddenDim; d += 1) {
        pooled[d]! /= denom
      }
      return l2NormalizeInPlace(pooled)
    }

    const loaded: LoadedOnnxRuntime = {
      modelId: cfg.localModel,
      encodeOne,
    }
    this.loadedLocal = loaded
    return loaded
  }

  async embedBatch(
    texts: readonly string[],
    rawConfig: MemoryEmbeddingConfig,
    options?: { readonly allowDownloadWait?: boolean; readonly timeoutMs?: number },
  ): Promise<EmbedBatchResult | null> {
    const cfg = normalizeEmbeddingConfig(rawConfig)
    const modelKey = computeEmbeddingModelKey(cfg)
    if (!modelKey || texts.length === 0) return null

    if (cfg.mode === 'local') {
      const runtime = await this.ensureLocalLoaded(cfg, options?.allowDownloadWait ?? false)
      if (!runtime) return null

      const vectors: Float32Array[] = []
      for (const t of texts) {
        vectors.push(await runtime.encodeOne(t))
      }
      return {
        modelKey,
        dim: vectors[0]?.length ?? 384,
        vectors,
      }
    }

    if (cfg.mode === 'openai_compatible') {
      return this.embedOpenAiCompatible(texts, cfg, modelKey, options?.timeoutMs ?? 8_000)
    }

    if (cfg.mode === 'gemini') {
      return this.embedGemini(texts, cfg, modelKey, options?.timeoutMs ?? 8_000)
    }

    return null
  }

  private async embedOpenAiCompatible(
    texts: readonly string[],
    cfg: MemoryEmbeddingConfig,
    modelKey: string,
    timeoutMs: number,
  ): Promise<EmbedBatchResult | null> {
    const startedAt = Date.now()
    const apiKey = cfg.apiKey || process.env.OPENAI_API_KEY || ''
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    }
    if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`
    }

    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    timer.unref?.()

    try {
      const res = await fetch(`${cfg.apiBaseUrl}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: cfg.apiModel,
          input: texts,
        }),
        signal: ctrl.signal,
      })
      if (!res.ok) return null

      const json = (await res.json()) as {
        data?: { embedding?: number[]; index?: number }[]
        usage?: { prompt_tokens?: number; total_tokens?: number }
      }
      if (!Array.isArray(json.data) || json.data.length !== texts.length) return null

      const sorted = [...json.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      const vectors = sorted.map(item => l2NormalizeInPlace(Float32Array.from(item.embedding ?? [])))
      const dim = vectors[0]?.length ?? 0
      if (dim === 0) return null

      const estTokens = texts.reduce((acc, s) => acc + Math.max(1, Math.ceil(s.length / 2.5)), 0)
      const promptTokens = Number(json.usage?.total_tokens ?? json.usage?.prompt_tokens ?? estTokens)

      return {
        modelKey,
        dim,
        vectors,
        apiUsage: {
          provider: cfg.apiBaseUrl.includes('11434') ? 'ollama' : 'openai-compatible',
          model: cfg.apiModel,
          promptTokens,
          durationMs: Date.now() - startedAt,
        },
      }
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  private async embedGemini(
    texts: readonly string[],
    cfg: MemoryEmbeddingConfig,
    modelKey: string,
    timeoutMs: number,
  ): Promise<EmbedBatchResult | null> {
    const startedAt = Date.now()
    const apiKey = cfg.apiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || ''
    if (!apiKey) return null

    const modelName = (cfg.apiModel || 'gemini-embedding-001').replace(/^models\//, '')
    const endpoint =
      cfg.apiBaseUrl && !cfg.apiBaseUrl.includes('api.openai.com')
        ? cfg.apiBaseUrl
        : 'https://generativelanguage.googleapis.com/v1beta'

    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    timer.unref?.()

    try {
      const requests = texts.map(t => ({
        model: `models/${modelName}`,
        content: { parts: [{ text: t }] },
      }))

      const res = await fetch(`${endpoint}/models/${modelName}:batchEmbedContents`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({ requests }),
        signal: ctrl.signal,
      })
      if (!res.ok) return null

      const json = (await res.json()) as {
        embeddings?: { values?: number[] }[]
      }
      if (!Array.isArray(json.embeddings) || json.embeddings.length !== texts.length) return null

      const vectors = json.embeddings.map(e => l2NormalizeInPlace(Float32Array.from(e.values ?? [])))
      const dim = vectors[0]?.length ?? 0
      if (dim === 0) return null

      const estTokens = texts.reduce((acc, s) => acc + Math.max(1, Math.ceil(s.length / 2.5)), 0)
      return {
        modelKey,
        dim,
        vectors,
        apiUsage: {
          provider: 'google-gemini',
          model: modelName,
          promptTokens: estTokens,
          durationMs: Date.now() - startedAt,
        },
      }
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }
}
