import { GroupChatError, type GroupSendAttachmentInput } from './types.js'
import type { FileBlock } from '@deepseek-ai/dsh-llm'
import { mediaCandidate } from '@apsis-ai/core-infra/media'

export const MAX_ATTACHMENTS_PER_MESSAGE = 4
export const MAX_IMAGE_ATTACHMENT_BYTES = 4 * 1024 * 1024
export const MAX_FILE_ATTACHMENT_BYTES = 512 * 1024

export type AllowedGroupImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp'

const ALLOWED_IMAGE_MIMES = new Set<AllowedGroupImageMimeType>([
  'image/png',
  'image/jpeg',
  'image/webp',
])

const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

export interface ValidatedGroupImageAttachment {
  readonly kind: 'image'
  readonly name: string
  readonly mimeType: AllowedGroupImageMimeType
  readonly bytes: Buffer
}

export interface ValidatedGroupFileAttachment {
  readonly kind: 'file'
  readonly name: string
  readonly mimeType: string
  readonly bytes: Buffer
}

export type ValidatedGroupAttachment =
  | { readonly kind: 'media'; readonly ref: FileBlock['attachment'] }
  | ValidatedGroupImageAttachment
  | ValidatedGroupFileAttachment

/** Detect PNG / JPEG / WebP strictly from leading magic bytes; rejects SVG, HTML, GIF, and unknown data. */
export function detectAllowedImageMagicBytes(buf: Buffer): AllowedGroupImageMimeType | null {
  if (
    buf.byteLength >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    buf.byteLength >= 12 &&
    buf[0] === 0x52 && // R
    buf[1] === 0x49 && // I
    buf[2] === 0x46 && // F
    buf[3] === 0x46 && // F
    buf[8] === 0x57 && // W
    buf[9] === 0x45 && // E
    buf[10] === 0x42 && // B
    buf[11] === 0x50 // P
  ) {
    return 'image/webp'
  }
  return null
}

/** Normalize an attachment display filename, stripping path separators and control characters. */
export function sanitizeAttachmentFilename(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const stripped = raw
    .replace(/[\r\n\t\0]/g, ' ')
    .replace(/^.*[/\\]/, '')
    .trim()
    .slice(0, 120)
  if (!stripped || stripped === '.' || stripped === '..') {
    return fallback
  }
  return stripped
}

/** Strictly decode a base64 payload with pre-allocation byte ceiling enforcement. */
export function decodeStrictBase64Attachment(
  rawBase64: unknown,
  maxBytes: number,
  label: string,
): Buffer {
  if (typeof rawBase64 !== 'string') {
    throw new GroupChatError(
      `Invalid ${label}: dataBase64 must be a base64 string.`,
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  const compact = rawBase64.replace(/[\r\n\t ]+/g, '')
  if (!compact) {
    throw new GroupChatError(
      `Invalid ${label}: dataBase64 cannot be empty.`,
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new GroupChatError(
      `Invalid ${label}: dataBase64 is not valid base64.`,
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0
  const estimatedBytes = (compact.length / 4) * 3 - padding
  if (estimatedBytes <= 0) {
    throw new GroupChatError(
      `Invalid ${label}: decoded payload is empty.`,
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  if (estimatedBytes > maxBytes) {
    throw new GroupChatError(
      `${label} exceeds the maximum allowed decoded size of ${String(maxBytes)} bytes.`,
      'APSIS_GROUP_ATTACHMENT_TOO_LARGE',
      400,
    )
  }
  const buf = Buffer.from(compact, 'base64')
  if (buf.byteLength === 0) {
    throw new GroupChatError(
      `Invalid ${label}: decoded payload is empty.`,
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  if (buf.byteLength > maxBytes) {
    throw new GroupChatError(
      `${label} exceeds the maximum allowed decoded size of ${String(maxBytes)} bytes.`,
      'APSIS_GROUP_ATTACHMENT_TOO_LARGE',
      400,
    )
  }
  return buf
}

/**
 * Validate and decode an entire `send_message` attachment batch atomically before any persistence write.
 * - Maximum 4 attachments per message
 * - `kind: 'image'`: <= 4 MiB decoded, strictly PNG / JPEG / WebP magic bytes matching declared MIME
 * - `kind: 'file'`: <= 512 KiB decoded, valid UTF-8 text with zero NUL bytes
 */
export function validateGroupSendAttachments(
  rawAttachments: readonly GroupSendAttachmentInput[] | undefined,
  resolveMedia?: (receipt: string) => FileBlock['attachment'] | undefined,
): ValidatedGroupAttachment[] {
  if (rawAttachments === undefined || rawAttachments.length === 0) {
    return []
  }
  if (!Array.isArray(rawAttachments)) {
    throw new GroupChatError(
      'Invalid "attachments": expected an array.',
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }
  if (rawAttachments.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new GroupChatError(
      `Too many attachments (${String(rawAttachments.length)}): maximum ${String(MAX_ATTACHMENTS_PER_MESSAGE)} attachments per message.`,
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }

  const out: ValidatedGroupAttachment[] = []
  for (let i = 0; i < rawAttachments.length; i += 1) {
    const item = rawAttachments[i]
    if (!item || typeof item !== 'object') {
      throw new GroupChatError(
        `Invalid attachment[${String(i)}]: expected an object.`,
        'APSIS_GROUP_BAD_REQUEST',
        400,
      )
    }

    if (item.kind === 'media') {
      const ref = typeof item.receiptId === 'string' && resolveMedia?.(item.receiptId)
      if (!ref) throw new GroupChatError('Invalid or expired media receipt.', 'APSIS_GROUP_BAD_REQUEST', 400)
      out.push({ kind: 'media', ref })
      continue
    }
    if (item.kind === 'image') {
      const declaredMime =
        typeof item.mimeType === 'string' ? item.mimeType.trim().toLowerCase() : ''
      if (!ALLOWED_IMAGE_MIMES.has(declaredMime as AllowedGroupImageMimeType)) {
        throw new GroupChatError(
          `Unsupported image mimeType "${declaredMime}": only image/png, image/jpeg, and image/webp are allowed.`,
          'APSIS_GROUP_BAD_REQUEST',
          400,
        )
      }
      const bytes = decodeStrictBase64Attachment(
        item.dataBase64,
        MAX_IMAGE_ATTACHMENT_BYTES,
        `image attachment "${item.name || String(i)}"`,
      )
      const detectedMime = detectAllowedImageMagicBytes(bytes)
      if (!detectedMime) {
        throw new GroupChatError(
          `Invalid image attachment "${item.name || String(i)}": magic bytes do not match PNG, JPEG, or WebP.`,
          'APSIS_GROUP_BAD_REQUEST',
          400,
        )
      }
      if (detectedMime !== declaredMime) {
        throw new GroupChatError(
          `Image attachment "${item.name || String(i)}" magic bytes (${detectedMime}) do not match declared mimeType "${declaredMime}".`,
          'APSIS_GROUP_BAD_REQUEST',
          400,
        )
      }
      const fallbackExt =
        detectedMime === 'image/png' ? 'png' : detectedMime === 'image/jpeg' ? 'jpg' : 'webp'
      const name = sanitizeAttachmentFilename(item.name, `image-${String(i + 1)}.${fallbackExt}`)
      out.push({
        kind: 'image',
        name,
        mimeType: detectedMime,
        bytes,
      })
      continue
    }

    if (item.kind === 'file') {
      if (mediaCandidate(sanitizeAttachmentFilename(item.name, ''), item.mimeType)) {
        throw new GroupChatError('Media requires a streamed upload.', 'APSIS_GROUP_BAD_REQUEST', 400)
      }
      const bytes = decodeStrictBase64Attachment(
        item.dataBase64,
        MAX_FILE_ATTACHMENT_BYTES,
        `file attachment "${item.name || String(i)}"`,
      )
      if (bytes.includes(0)) {
        throw new GroupChatError(
          `Invalid text file attachment "${item.name || String(i)}": binary NUL bytes are not allowed.`,
          'APSIS_GROUP_BAD_REQUEST',
          400,
        )
      }
      try {
        STRICT_UTF8_DECODER.decode(bytes)
      } catch {
        throw new GroupChatError(
          `Invalid text file attachment "${item.name || String(i)}": file must be valid UTF-8 text.`,
          'APSIS_GROUP_BAD_REQUEST',
          400,
        )
      }
      const name = sanitizeAttachmentFilename(item.name, `file-${String(i + 1)}.txt`)
      const mimeType =
        typeof item.mimeType === 'string' && item.mimeType.trim().length > 0
          ? item.mimeType.trim().toLowerCase()
          : 'text/plain'
      out.push({
        kind: 'file',
        name,
        mimeType,
        bytes,
      })
      continue
    }

    throw new GroupChatError(
      `Unsupported attachment kind "${String((item as { kind?: unknown }).kind)}": expected "image" or "file".`,
      'APSIS_GROUP_BAD_REQUEST',
      400,
    )
  }

  return out
}
