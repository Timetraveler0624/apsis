import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { FileAttachmentRef, AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { AssistantMessageEvent } from '@earendil-works/pi-ai'
import {
  MEDIA_HEADER_BYTES, MEDIA_INLINE_LIMIT, NO_MEDIA, mediaFormat, mediaLabel, mediaMime, sessionMedia,
  sniffMedia, supportsMedia, validMediaRef, type MediaCapabilities,
} from '@apsis-ai/core-infra/media'
import { directGemini, forgetGeminiFile, geminiFile } from './gemini-files.js'

type Route = {
  api: string; id: string; provider: string; baseUrl: string
  mediaInput?: readonly string[]
  input?: readonly string[]
}

export function routeMedia(model: Route): MediaCapabilities {
  const id = model.id.toLowerCase().split('/').at(-1)!.split(':')[0]!
  const google = model.api === 'google-generative-ai' || model.api === 'google-vertex'
  const compat = model.api === 'openai-completions' || model.api === 'openai-responses'
  if ((!google && !compat) || /^(?:deepseek|claude|anthropic)(?:[-./]|$)/i.test(id)
    || /^(?:deepseek|anthropic)$/i.test(model.provider)) return NO_MEDIA
  const gemini = /^gemini-(?:1\.5|[2-9](?:\.\d+)?|flash|pro-latest)(?:-|$)/.test(id)
    && !/(?:image|tts|embedding|robotics|computer-use|live|text-only|audio-preview)/.test(id)
  if (gemini) return {
    audio: true, video: true,
    supportsLargeFileApi: model.api === 'google-generative-ai' && directGemini(model.baseUrl)
      && !/^(?:openrouter|google-ai-ultra)$/i.test(model.provider),
  }
  const declared = model.mediaInput ?? model.input
  return compat && (declared?.includes('audio') || /^gpt-(?:4o(?:-mini)?-audio|audio)(?:-|$)/.test(id))
    ? { audio: true, video: false, audioFormats: ['wav', 'mp3'], supportsLargeFileApi: false }
    : NO_MEDIA
}

// DSH projects FileBlocks unconditionally after llm/stream, even for a prepared, frozen call.
// Preserve provenance across iterator pulls, without mutating the request or any upstream service.
const originals = new AsyncLocalStorage<GenerateOptions>()
export function captureMedia(options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
  if (!options.sessionId || options.purpose !== undefined || !options.messages.some(m =>
    m.role === 'user' && m.content.some(b => b.type === 'file' && validMediaRef(b.attachment)))) return next()
  const stream = next()
  return {
    async *[Symbol.asyncIterator]() {
      const iterator = stream[Symbol.asyncIterator]()
      try {
        while (true) {
          const chunk = await originals.run(options, () => iterator.next())
          if (chunk.done) return
          yield chunk.value
        }
      } finally {
        await iterator.return?.()
      }
    },
  }
}

export interface MediaSource {
  events(id: string): readonly unknown[] | undefined
  handle(ref: FileAttachmentRef): string
  store(): Pick<AttachmentStore, 'readFileStream'> | undefined
  key(): Promise<string | undefined>
  signal: AbortSignal
  cacheDir?: string
}

async function* readMedia(store: Pick<AttachmentStore, 'readFileStream'>, ref: FileAttachmentRef, signal: AbortSignal) {
  // Do not release even a partial header to a remote upload until its type has been checked.
  const head = Buffer.alloc(Math.min(MEDIA_HEADER_BYTES, ref.bytes))
  let bytes = 0
  for await (const chunk of store.readFileStream(ref, signal)) {
    signal.throwIfAborted()
    if (bytes + chunk.length > ref.bytes) throw new Error('Media size mismatch')
    const take = Math.max(0, Math.min(head.length - bytes, chunk.length))
    if (take) {
      head.set(chunk.subarray(0, take), bytes)
      if (bytes + take === head.length) {
        if (!sniffMedia(ref.name, head)) throw new Error('Invalid media signature')
        yield head
      }
    }
    if (chunk.length > take) yield chunk.subarray(take)
    bytes += chunk.length
  }
  if (bytes !== ref.bytes) throw new Error('Incomplete attachment')
}

type Slot = {
  marker: string
  label: string
  part: object
  reload?: () => Promise<object>
  forget?: () => Promise<void>
}
type WirePart = { text?: string; type?: string }
type WireMessage = { role?: string; parts?: WirePart[]; content?: WirePart[] | string }

function inline(model: Route, ref: FileAttachmentRef, data: string): object {
  const mimeType = mediaMime(ref.name)!
  if (model.api.startsWith('google-')) return { inlineData: { mimeType, data } }
  if (mimeType.startsWith('audio/')) return { type: 'input_audio', input_audio: { data, format: mediaFormat(ref.name) } }
  const url = `data:${mimeType};base64,${data}`
  return model.api === 'openai-responses'
    ? { type: 'input_video', video_url: url }
    : { type: 'video_url', video_url: { url } }
}

/** Only replace ephemeral markers minted for validated FileBlocks in this request. */
function inject(payload: unknown, slots: readonly Slot[]) {
  const wire = payload as { messages?: WireMessage[]; input?: WireMessage[]; contents?: WireMessage[] }
  const rows = wire.contents ?? wire.messages ?? wire.input
  if (!Array.isArray(rows)) return payload
  const pending = new Map(slots.map(slot => [slot.marker, slot]))
  const parts = (part: WirePart): object[] => {
    const slot = part.text && pending.get(part.text)
    if (!slot) return [part]
    pending.delete(slot.marker)
    return [{ ...part, text: slot.label }, slot.part]
  }
  for (const row of rows) {
    if (row.role !== 'user') continue
    if (row.parts) row.parts = row.parts.flatMap(parts)
    else if (Array.isArray(row.content)) row.content = row.content.flatMap(parts)
    else if (typeof row.content === 'string' && pending.has(row.content)) {
      row.content = parts({ type: wire.input ? 'input_text' : 'text', text: row.content })
    }
  }
  if (pending.size) throw new Error('Media projection lost its user message')
  return payload
}

export const MAX_MEDIA = 4
const RECENT_USER_TURNS = 6

export async function prepareMedia(options: GenerateOptions, model: Route, source: MediaSource) {
  const original = originals.getStore() ?? options
  const slots: Slot[] = []
  const caps = routeMedia(model)
  const result = {
    options,
    slots,
    inject: (payload: unknown) => inject(payload, slots),
  }
  if (!options.sessionId || options.purpose !== undefined || original.purpose !== undefined ||
    options.sessionId !== original.sessionId || options.provider !== original.provider ||
    options.model !== original.model || original.messages.length !== options.messages.length) return result
  const messages = [...options.messages]
  let recent = 0
  let attempts = 0
  let remaining = MEDIA_INLINE_LIMIT
  let owned: ReturnType<typeof sessionMedia> | undefined
  for (let i = original.messages.length - 1; i >= 0; --i) {
    const before = original.messages[i]!
    const row = messages[i]!
    if (before.role !== 'user' || row.role !== 'user' || before.source?.kind !== 'user') continue
    recent++
    for (let j = before.content.length - 1; j >= 0; --j) {
      const block = before.content[j]!
      if (block.type !== 'file' || !validMediaRef(block.attachment)) continue
      const ref = block.attachment
      const current = row.content[j]
      const fallback = source.handle(ref)
      if (current?.type !== 'file' && !(current?.type === 'text' && current.text === fallback)) continue
      const mimeType = mediaMime(ref.name)!
      const supported = supportsMedia(caps, ref.name)
      const label = mediaLabel(ref)
      const large = ref.bytes > remaining
      const offload = recent > RECENT_USER_TURNS || attempts >= MAX_MEDIA ||
        (large && ref.bytes <= MEDIA_INLINE_LIMIT && recent > 1)
      let text = offload ? label : fallback
      if (!offload && supported && (!large || caps.supportsLargeFileApi)) {
        owned ??= sessionMedia(source.events(options.sessionId) ?? [])
        const match = owned.find(v => v.attachmentId === ref.attachmentId && v.name === ref.name && v.bytes === ref.bytes)
        const store = match && source.store()
        if (store) {
          attempts++
          const marker = 'apsis-media-' + randomUUID()
          try {
            source.signal.throwIfAborted()
            if (large) {
              const apiKey = await source.key()
              if (apiKey) {
                const upload = {
                  apiKey, baseUrl: model.baseUrl, ref, signal: source.signal, cacheDir: source.cacheDir,
                  read: (signal: AbortSignal) => readMedia(store, ref, signal),
                }
                let fileUri = await geminiFile(upload)
                slots.push({
                  marker, label, part: { fileData: { mimeType, fileUri } },
                  forget: () => forgetGeminiFile(upload, fileUri),
                  reload: async () => {
                    fileUri = await geminiFile(upload, true)
                    return { fileData: { mimeType, fileUri } }
                  },
                })
                text = marker
              }
            } else {
              const bytes = Buffer.allocUnsafe(ref.bytes)
              let offset = 0
              for await (const chunk of readMedia(store, ref, source.signal)) {
                bytes.set(chunk, offset)
                offset += chunk.length
              }
              slots.push({ marker, label, part: inline(model, ref, bytes.toString('base64')) })
              remaining -= ref.bytes
              text = marker
            }
          } catch {
            // Corrupt, unavailable or expired files keep the native handle. Cancellation must propagate.
            source.signal.throwIfAborted()
          }
        }
      }
      const content = [...messages[i]!.content]
      content[j] = { type: 'text', text }
      messages[i] = { ...row, content }
      result.options = { ...options, messages }
    }
  }
  return result
}

/** pi-ai surfaces HTTP errors as terminal events. Never replay a stream that already emitted content. */
export async function* withFileRetry(
  start: () => AsyncIterable<AssistantMessageEvent>, slots: readonly Slot[], status: () => number | undefined,
): AsyncGenerator<AssistantMessageEvent> {
  let retry = slots.some(slot => slot.reload)
  for (;;) {
    let again = false
    for await (const event of start()) {
      if (event.type === 'error' && ([403, 404].includes(status() ?? 0) ||
        /\b(?:403|404|NOT_FOUND|PERMISSION_DENIED)\b/.test(event.error.errorMessage ?? ''))) {
        await Promise.all(slots.map(slot => slot.forget?.()))
        if (!retry) { yield event; return }
        for (const slot of slots) if (slot.reload) slot.part = await slot.reload()
        again = true
        retry = false
        break
      }
      if (event.type !== 'start') retry = false
      yield event
    }
    if (!again) return
  }
}
