/** Shared, browser-safe policy. A suffix selects a decoder, never grants read access. */
export const MEDIA_LIMIT = 100 * 1024 * 1024
export const MEDIA_INLINE_LIMIT = 18 * 1024 * 1024
export const MEDIA_HEADER_BYTES = 12
export const MEDIA_PATH = '/api/apsis/media'
export const MEDIA_CAPABILITIES_PATH = '/api/apsis/media-capabilities'
export const GROUP_MEDIA_UPLOAD_PATH = '/api/apsis/groups/media-upload'

export interface MediaCapabilities {
  audio: boolean
  video: boolean
  supportsLargeFileApi: boolean
  audioFormats?: readonly string[]
}

export const NO_MEDIA: MediaCapabilities = Object.freeze({
  audio: false, video: false, supportsLargeFileApi: false,
})

const mimeByExtension = {
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg',
  flac: 'audio/flac', aac: 'audio/aac', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
} as const

export type MediaFormat = keyof typeof mimeByExtension

export function mediaFormat(name: string): MediaFormat | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase()
  return ext && Object.hasOwn(mimeByExtension, ext) ? ext as MediaFormat : undefined
}

export function mediaMime(name: string): string | undefined {
  const format = mediaFormat(name)
  return format && mimeByExtension[format]
}

/** Route-level format support, shared by composer hints, room projection and wire encoding. */
export function supportsMedia(route: MediaCapabilities, name: string): boolean {
  const format = mediaFormat(name)
  if (!format) return false
  return mimeByExtension[format].startsWith('video/') ? route.video
    : route.audio && (!route.audioFormats || route.audioFormats.includes(format))
}

export function mediaCandidate(name: string, type = ''): boolean {
  return !!mediaFormat(name) || /^(audio|video)\//i.test(type) ||
    /\.(avi|mkv|wmv|flv|m4v|mpg|mpeg|3gp|m2ts|vob|ogv|rmvb|opus|oga|aiff?|wma|amr|alac|mka|mid|midi|weba)$/i.test(name)
}

/** The canonical MIME for both audio/mp4 and audio/x-m4a is audio/mp4. */
export function sniffMedia(name: string, head: Uint8Array): string | undefined {
  const tag = (offset: number, value: string) =>
    [...value].every((c, i) => head[offset + i] === c.charCodeAt(0))
  const format = mediaFormat(name)
  const sync = head[0] === 0xff ? head[1] ?? 0 : 0
  let valid = false
  switch (format) {
    case 'mp3':
      valid = tag(0, 'ID3') || ((sync & 0xe6) === 0xe2 && (sync & 0x18) !== 0x08)
      break
    case 'wav': valid = tag(0, 'RIFF') && tag(8, 'WAVE'); break
    case 'flac': valid = tag(0, 'fLaC'); break
    case 'ogg': valid = tag(0, 'OggS'); break
    case 'aac': valid = (sync & 0xf6) === 0xf0; break
    case 'webm': valid = tag(0, '\x1a\x45\xdf\xa3'); break
    case 'mp4':
    case 'mov':
    case 'm4a':
      // ISO BMFF shares ftyp across audio, video and still-image containers.
      valid = tag(4, 'ftyp') && !['avif', 'avis', 'mif1', 'heic', 'heix'].some(b => tag(8, b))
        && (!tag(8, 'qt  ') || format === 'mov') && (!tag(8, 'M4A ') || format === 'm4a')
      break
  }
  return valid && format ? mimeByExtension[format] : undefined
}

export interface MediaRef {
  readonly attachmentId: string
  readonly name: string
  readonly bytes: number
}

export function validMediaRef(ref: MediaRef): boolean {
  return /^sha256:[a-f0-9]{64}$/.test(ref.attachmentId) && !!mediaFormat(ref.name)
    && !/[\\/:\x00-\x1f]/.test(ref.name) && Number.isSafeInteger(ref.bytes)
    && ref.bytes > 0 && ref.bytes <= MEDIA_LIMIT
}

export function mediaLabel(ref: MediaRef): string {
  return `[File ${JSON.stringify(ref.name)} (${ref.bytes} bytes, ${mediaMime(ref.name)}, ${ref.attachmentId.slice(0, 15)})]`
}

/** Only references from recorded human messages. Never interpret text, filenames or tool output as paths. */
export function sessionMedia(events: readonly unknown[]): MediaRef[] {
  const refs: MediaRef[] = []
  for (const event of events) {
    const ev = event as { type?: string; data?: { source?: { kind?: string }; content?: unknown[] } }
    if (ev?.type !== 'user/message' || ev.data?.source?.kind !== 'user' || !Array.isArray(ev.data.content)) continue
    for (const item of ev.data.content) {
      const block = item as { type?: string; attachment?: MediaRef }
      if (block?.type === 'file' && block.attachment && validMediaRef(block.attachment)) refs.push(block.attachment)
    }
  }
  return refs
}
