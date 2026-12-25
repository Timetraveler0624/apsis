import type { ApsisAllowedAvatarMimeType } from '../chat/apsis-stores.js'
import type { ApsisShellLocaleKey } from '../i18n.js'
import { isAvatarUrlLike, isSafeLocalAvatarSrc } from '../shared/avatar-utils.js'

export { isSafeLocalAvatarSrc }

// ---------------------------------------------------------------------------
// Constants & Calm Agent Accent Presets
// ---------------------------------------------------------------------------

export const ALLOWED_AVATAR_MIME_TYPES: readonly ApsisAllowedAvatarMimeType[] = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/webp',
])

export const AVATAR_ACCEPT_ATTRIBUTE = 'image/png,image/jpeg,image/webp'

/** Target square avatar edge length in pixels after center-crop & downscale. */
export const AVATAR_TARGET_SIZE = 256

/** Allowed inclusive bounds for explicit `targetSize` output dimension (32..512 px). */
export const MIN_AVATAR_TARGET_SIZE = 32
export const MAX_AVATAR_TARGET_SIZE = 512

/** Maximum accepted source image width/height (8192 px) and total pixel area (25 MP) before decode. */
export const MAX_AVATAR_SOURCE_DIMENSION = 8192
export const MAX_AVATAR_SOURCE_PIXELS = 25_000_000

/** Initial header slice read before decode for PNG/JPEG/WebP dimension preflight (64 KiB). */
const AVATAR_HEADER_PREFLIGHT_BYTES = 64 * 1024

/** Maximum raw local image file size accepted before decoding (10 MiB). */
export const MAX_AVATAR_INPUT_BYTES = 10 * 1024 * 1024

/** Backend decoded byte ceiling for `POST /api/apsis/agents/avatars` (300 KiB). */
export const MAX_AVATAR_DECODED_BYTES = 300 * 1024

export interface AgentAccentPreset {
  readonly id: string
  readonly hex: string
  readonly tokenVar: string
  readonly labelKey: ApsisShellLocaleKey
}

/**
 * 8 calm accent presets aligned with `--apsis-agent-accent-1`..`8` in `tokens.css`.
 * Hex literals are backend `#RRGGBB` data presets persisted to `profiles.json`.
 */
export const AGENT_ACCENT_PRESETS: readonly AgentAccentPreset[] = Object.freeze([
  Object.freeze({
    id: 'champagne',
    hex: '#D2C5AC', // apsis-token-allow: backend agent-profile accentColor #RRGGBB data preset
    tokenVar: '--apsis-agent-accent-1',
    labelKey: 'agentProfile.accent.champagne',
  }),
  Object.freeze({
    id: 'nord-ice',
    hex: '#88C0D0', // apsis-token-allow: backend agent-profile accentColor #RRGGBB data preset
    tokenVar: '--apsis-agent-accent-2',
    labelKey: 'agentProfile.accent.nordIce',
  }),
  Object.freeze({
    id: 'sage',
    hex: '#97B38B', // apsis-token-allow: backend agent-profile accentColor #RRGGBB data preset
    tokenVar: '--apsis-agent-accent-3',
    labelKey: 'agentProfile.accent.sage',
  }),
  Object.freeze({
    id: 'amber',
    hex: '#D4A96A', // apsis-token-allow: backend agent-profile accentColor #RRGGBB data preset
    tokenVar: '--apsis-agent-accent-4',
    labelKey: 'agentProfile.accent.amber',
  }),
  Object.freeze({
    id: 'rose-dusk',
    hex: '#C98899', // apsis-token-allow: backend agent-profile accentColor #RRGGBB data preset
    tokenVar: '--apsis-agent-accent-5',
    labelKey: 'agentProfile.accent.roseDusk',
  }),
  Object.freeze({
    id: 'violet-mist',
    hex: '#A393CC', // apsis-token-allow: backend agent-profile accentColor #RRGGBB data preset
    tokenVar: '--apsis-agent-accent-6',
    labelKey: 'agentProfile.accent.violetMist',
  }),
  Object.freeze({
    id: 'teal-mist',
    hex: '#6FA8A6', // apsis-token-allow: backend agent-profile accentColor #RRGGBB data preset
    tokenVar: '--apsis-agent-accent-7',
    labelKey: 'agentProfile.accent.tealMist',
  }),
  Object.freeze({
    id: 'slate-silver',
    hex: '#99A9BC', // apsis-token-allow: backend agent-profile accentColor #RRGGBB data preset
    tokenVar: '--apsis-agent-accent-8',
    labelKey: 'agentProfile.accent.slateSilver',
  }),
])

/** Calm default partner accent color (`#88C0D0`, nord-ice) inside the 8-color palette. */
export const DEFAULT_AGENT_ACCENT_HEX: string = AGENT_ACCENT_PRESETS[1]!.hex

const PRESET_ICON_PREFIX = 'icon:'

function firstGrapheme(text: string): string {
  const IntlWithSegmenter = Intl as unknown as {
    Segmenter?: new (
      locales?: string,
      options?: { granularity?: 'grapheme' },
    ) => { segment(input: string): Iterable<{ segment: string }> }
  }
  if (typeof IntlWithSegmenter.Segmenter === 'function') {
    const seg = new IntlWithSegmenter.Segmenter(undefined, { granularity: 'grapheme' })
    for (const part of seg.segment(text)) {
      if (part.segment) return part.segment
    }
  }
  return Array.from(text)[0] ?? ''
}

/**
 * Computes a unified single-character avatar fallback initial:
 * first CJK/emoji grapheme cluster or uppercase first Latin character (never 2+ chars).
 */
export function computeAvatarInitial(
  displayName?: string,
  fallback?: string,
  rawAvatar?: string,
): string {
  const trimmedAvatar = typeof rawAvatar === 'string' ? rawAvatar.trim() : ''
  const nonImageAvatar =
    trimmedAvatar &&
    !isAvatarUrlLike(trimmedAvatar) &&
    !trimmedAvatar.startsWith(PRESET_ICON_PREFIX)
      ? trimmedAvatar
      : ''
  for (const candidate of [nonImageAvatar, displayName ?? '', fallback ?? '']) {
    const trimmed = candidate.trim()
    if (!trimmed) continue
    const first = firstGrapheme(trimmed)
    if (!first) continue
    return /^[a-z]$/.test(first) ? first.toUpperCase() : first
  }
  return '·'
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/

/**
 * Validates strict `#RRGGBB` format accepted by `@apsis-ai/agent-profile`.
 */
export function isValidHexColor(value: string): boolean {
  if (typeof value !== 'string') return false
  return HEX_COLOR_RE.test(value.trim())
}

/**
 * Normalizes a valid `#RRGGBB` string to uppercase, or returns `null` if invalid.
 */
export function normalizeHexColor(value: string): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toUpperCase() : null
}

// ---------------------------------------------------------------------------
// Avatar Validation, Center-Crop Geometry & Base64 Budget Utilities
// ---------------------------------------------------------------------------

export type AvatarValidationErrorCode =
  | 'unsupported_type'
  | 'file_too_large'
  | 'empty_file'
  | 'invalid_dimensions'
  | 'output_too_large'
  | 'canvas_unavailable'
  | 'decode_failed'

export class AvatarProcessingError extends Error {
  readonly code: AvatarValidationErrorCode

  constructor(code: AvatarValidationErrorCode, message: string) {
    super(message)
    this.name = 'AvatarProcessingError'
    this.code = code
  }
}

export interface AvatarFileLike {
  readonly name?: string
  readonly type: string
  readonly size: number
}

export type AvatarFileValidationResult =
  | { readonly ok: true; readonly mimeType: ApsisAllowedAvatarMimeType }
  | {
      readonly ok: false
      readonly code: 'unsupported_type' | 'file_too_large' | 'empty_file'
      readonly message: string
    }

const SVG_EXT_RE = /\.svgz?$/i
const ALLOWED_EXT_TO_MIME: Readonly<Record<string, ApsisAllowedAvatarMimeType>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
}

function isAllowedAvatarMime(raw: string): raw is ApsisAllowedAvatarMimeType {
  return raw === 'image/png' || raw === 'image/jpeg' || raw === 'image/webp'
}

/**
 * Client-side preflight validation for local avatar files.
 * Strictly allows PNG/JPEG/WebP only and explicitly rejects SVG, GIF, empty, and oversized files.
 */
export function validateAvatarFile(
  file: AvatarFileLike,
  maxInputBytes: number = MAX_AVATAR_INPUT_BYTES,
): AvatarFileValidationResult {
  const fileName = typeof file.name === 'string' ? file.name.trim() : ''
  const normalizedMime = typeof file.type === 'string' ? file.type.trim().toLowerCase() : ''

  if (normalizedMime === 'image/svg+xml' || normalizedMime.includes('svg') || SVG_EXT_RE.test(fileName)) {
    return {
      ok: false,
      code: 'unsupported_type',
      message: 'SVG images are not allowed for avatars; use PNG, JPEG, or WebP.',
    }
  }

  let resolvedMime: ApsisAllowedAvatarMimeType | null = null
  if (normalizedMime) {
    if (!isAllowedAvatarMime(normalizedMime)) {
      return {
        ok: false,
        code: 'unsupported_type',
        message: `Unsupported image type "${normalizedMime}": only PNG, JPEG, and WebP are allowed.`,
      }
    }
    resolvedMime = normalizedMime
  } else if (fileName) {
    const extMatch = /\.([a-z0-9]+)$/i.exec(fileName)
    const ext = extMatch?.[1]?.toLowerCase() ?? ''
    resolvedMime = ALLOWED_EXT_TO_MIME[ext] ?? null
  }

  if (!resolvedMime) {
    return {
      ok: false,
      code: 'unsupported_type',
      message: 'Unsupported image type: only PNG, JPEG, and WebP are allowed.',
    }
  }

  if (!Number.isFinite(file.size) || file.size <= 0) {
    return {
      ok: false,
      code: 'empty_file',
      message: 'Selected avatar file is empty.',
    }
  }

  if (file.size > maxInputBytes) {
    return {
      ok: false,
      code: 'file_too_large',
      message: `Selected image exceeds maximum input size (${String(Math.round(maxInputBytes / (1024 * 1024)))} MiB).`,
    }
  }

  return { ok: true, mimeType: resolvedMime }
}

export interface SquareCropRect {
  readonly sx: number
  readonly sy: number
  readonly sw: number
  readonly sh: number
  readonly targetSize: number
}

export interface ParsedImageDimensions {
  readonly width: number
  readonly height: number
  readonly mimeType: ApsisAllowedAvatarMimeType
}

/**
 * Validates explicit `targetSize` as an integer within `[MIN_AVATAR_TARGET_SIZE, MAX_AVATAR_TARGET_SIZE]`.
 * Defaults to `AVATAR_TARGET_SIZE` (256) when omitted.
 */
export function validateAvatarTargetSize(targetSize?: number): number {
  if (targetSize === undefined) return AVATAR_TARGET_SIZE
  if (
    typeof targetSize !== 'number' ||
    !Number.isInteger(targetSize) ||
    targetSize < MIN_AVATAR_TARGET_SIZE ||
    targetSize > MAX_AVATAR_TARGET_SIZE
  ) {
    throw new AvatarProcessingError(
      'invalid_dimensions',
      `Invalid avatar targetSize (${String(targetSize)}): expected an integer between ${String(MIN_AVATAR_TARGET_SIZE)} and ${String(MAX_AVATAR_TARGET_SIZE)}.`,
    )
  }
  return targetSize
}

/**
 * Rejects empty, non-finite, or oversized image dimensions (`> 8192px` edge or `> 25 MP` total pixels)
 * to prevent image-bomb memory spikes during browser decoding and canvas rasterization.
 */
export function assertSafeAvatarDimensions(width: number, height: number): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new AvatarProcessingError(
      'invalid_dimensions',
      `Invalid image dimensions (${String(width)}x${String(height)}).`,
    )
  }
  if (width > MAX_AVATAR_SOURCE_DIMENSION || height > MAX_AVATAR_SOURCE_DIMENSION) {
    throw new AvatarProcessingError(
      'invalid_dimensions',
      `Image dimensions (${String(width)}x${String(height)}) exceed the ${String(MAX_AVATAR_SOURCE_DIMENSION)}px maximum edge limit.`,
    )
  }
  if (width * height > MAX_AVATAR_SOURCE_PIXELS) {
    throw new AvatarProcessingError(
      'invalid_dimensions',
      `Image pixel count (${String(width)}x${String(height)}) exceeds the ${String(MAX_AVATAR_SOURCE_PIXELS / 1_000_000)} MP limit.`,
    )
  }
}

function matchAscii4(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset + 4 > bytes.length) return false
  return (
    bytes[offset] === text.charCodeAt(0) &&
    bytes[offset + 1] === text.charCodeAt(1) &&
    bytes[offset + 2] === text.charCodeAt(2) &&
    bytes[offset + 3] === text.charCodeAt(3)
  )
}

function parsePngDimensions(bytes: Uint8Array): ParsedImageDimensions | null {
  if (bytes.length < 24) return null
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null
  }
  if (!matchAscii4(bytes, 12, 'IHDR')) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const width = view.getUint32(16, false)
  const height = view.getUint32(20, false)
  return { width, height, mimeType: 'image/png' }
}

function parseJpegDimensions(bytes: Uint8Array): ParsedImageDimensions | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 2
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return null
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1
    }
    if (offset >= bytes.length) return null
    const marker = bytes[offset]!
    offset += 1

    // Standalone markers without a 2-byte length field
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue
    }
    // EOI or SOS (compressed entropy stream follows)
    if (marker === 0xd9 || marker === 0xda) {
      return null
    }
    if (offset + 2 > bytes.length) return null
    const segmentLength = view.getUint16(offset, false)
    if (segmentLength < 2) return null

    // SOF0..SOF15 (excluding DHT=0xC4, JPG=0xC8, DAC=0xCC)
    const isSofMarker =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    if (isSofMarker) {
      if (segmentLength < 7 || offset + 7 > bytes.length) return null
      const height = view.getUint16(offset + 3, false)
      const width = view.getUint16(offset + 5, false)
      return { width, height, mimeType: 'image/jpeg' }
    }
    offset += segmentLength
  }
  return null
}

function parseWebpDimensions(bytes: Uint8Array): ParsedImageDimensions | null {
  if (bytes.length < 20) return null
  if (!matchAscii4(bytes, 0, 'RIFF') || !matchAscii4(bytes, 8, 'WEBP')) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const chunkSize = view.getUint32(offset + 4, true)
    const payload = offset + 8
    if (matchAscii4(bytes, offset, 'VP8X')) {
      if (chunkSize >= 10 && payload + 10 <= bytes.length) {
        const width =
          1 + (bytes[payload + 4]! | (bytes[payload + 5]! << 8) | (bytes[payload + 6]! << 16))
        const height =
          1 + (bytes[payload + 7]! | (bytes[payload + 8]! << 8) | (bytes[payload + 9]! << 16))
        return { width, height, mimeType: 'image/webp' }
      }
      return null
    }
    if (matchAscii4(bytes, offset, 'VP8L')) {
      if (chunkSize >= 5 && payload + 5 <= bytes.length && bytes[payload] === 0x2f) {
        const bits = view.getUint32(payload + 1, true)
        const width = (bits & 0x3fff) + 1
        const height = ((bits >>> 14) & 0x3fff) + 1
        return { width, height, mimeType: 'image/webp' }
      }
      return null
    }
    if (matchAscii4(bytes, offset, 'VP8 ')) {
      if (
        chunkSize >= 10 &&
        payload + 10 <= bytes.length &&
        (bytes[payload]! & 0x01) === 0 &&
        bytes[payload + 3] === 0x9d &&
        bytes[payload + 4] === 0x01 &&
        bytes[payload + 5] === 0x2a
      ) {
        const width = view.getUint16(payload + 6, true) & 0x3fff
        const height = view.getUint16(payload + 8, true) & 0x3fff
        return { width, height, mimeType: 'image/webp' }
      }
      return null
    }
    const nextOffset = payload + chunkSize + (chunkSize & 1)
    if (nextOffset <= offset) return null
    offset = nextOffset
  }
  return null
}

/**
 * Parses raster dimensions directly from PNG (`IHDR`), JPEG (`SOF0..SOF15`), or WebP (`VP8`/`VP8L`/`VP8X`)
 * binary headers without invoking browser image decoding.
 */
export function parseImageDimensionsFromBytes(bytes: Uint8Array): ParsedImageDimensions | null {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return null
  return parsePngDimensions(bytes) ?? parseJpegDimensions(bytes) ?? parseWebpDimensions(bytes)
}

/**
 * Computes the centered square source crop rectangle for scaling an image to `targetSize x targetSize`.
 */
export function computeCenterSquareCrop(
  width: number,
  height: number,
  targetSize: number = AVATAR_TARGET_SIZE,
): SquareCropRect {
  assertSafeAvatarDimensions(width, height)
  const safeTarget = validateAvatarTargetSize(targetSize)
  const side = Math.min(width, height)
  const sx = Math.floor((width - side) / 2)
  const sy = Math.floor((height - side) / 2)
  return {
    sx,
    sy,
    sw: side,
    sh: side,
    targetSize: safeTarget,
  }
}

/**
 * Computes the exact decoded byte length of a base64 payload (browser-safe, no Node `Buffer`).
 */
export function estimateBase64DecodedBytes(dataBase64: string): number {
  const compact = dataBase64.replace(/[\r\n\t ]+/g, '')
  if (!compact || compact.length % 4 !== 0) return 0
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0
  return Math.max(0, (compact.length / 4) * 3 - padding)
}

const IMAGE_DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i

/**
 * Parses a canvas `data:image/<png|jpeg|webp>;base64,...` URI and extracts the actual emitted MIME type
 * (so a browser falling back from WebP to PNG never causes a MIME/magic-bytes mismatch on upload).
 */
export function parseImageDataUrl(dataUrl: string): {
  readonly mimeType: ApsisAllowedAvatarMimeType
  readonly dataBase64: string
} | null {
  if (typeof dataUrl !== 'string') return null
  const match = IMAGE_DATA_URL_RE.exec(dataUrl.trim())
  if (!match) return null
  const mimeRaw = match[1]?.toLowerCase() ?? ''
  const dataBase64 = (match[2] ?? '').replace(/[\r\n\t ]+/g, '')
  if (!isAllowedAvatarMime(mimeRaw) || !dataBase64) return null
  return { mimeType: mimeRaw, dataBase64 }
}

// ---------------------------------------------------------------------------
// Canvas Square Center-Crop, 256x256 Downscale & < 300 KiB Base64 Encoder
// ---------------------------------------------------------------------------

export interface AvatarImageSourceLike {
  readonly width: number
  readonly height: number
  readonly source: CanvasImageSource
  close?(): void
}

export interface AvatarCanvasContextLike {
  imageSmoothingEnabled?: boolean
  imageSmoothingQuality?: ImageSmoothingQuality
  clearRect(x: number, y: number, w: number, h: number): void
  drawImage(
    image: CanvasImageSource,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void
}

export interface AvatarCanvasLike {
  width: number
  height: number
  getContext(contextId: '2d'): AvatarCanvasContextLike | null
  toDataURL(type?: string, quality?: number): string
}

export interface PreparedAvatarPayload {
  readonly mimeType: ApsisAllowedAvatarMimeType
  readonly dataBase64: string
  readonly byteLength: number
  readonly width: number
  readonly height: number
  readonly dataUrl: string
}

export interface PrepareAvatarOptions {
  readonly targetSize?: number
  readonly maxInputBytes?: number
  readonly maxDecodedBytes?: number
  readonly createCanvas?: (width: number, height: number) => AvatarCanvasLike
  readonly decodeImage?: (file: Blob) => Promise<AvatarImageSourceLike>
}

function defaultCreateCanvas(width: number, height: number): AvatarCanvasLike {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    throw new AvatarProcessingError(
      'canvas_unavailable',
      'HTMLCanvasElement is unavailable in this environment.',
    )
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return canvas
}

async function defaultDecodeImage(file: Blob): Promise<AvatarImageSourceLike> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file)
    return {
      width: bitmap.width,
      height: bitmap.height,
      source: bitmap,
      close: () => {
        try {
          bitmap.close()
        } catch {
          // Ignore close errors.
        }
      },
    }
  }

  if (typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new AvatarProcessingError('decode_failed', 'Browser image decoding API is unavailable.')
  }

  const objectUrl = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new AvatarProcessingError('decode_failed', 'Failed to decode avatar image.'))
      el.src = objectUrl
    })
    return {
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      source: img,
    }
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

interface EncodeCandidate {
  readonly mimeType: ApsisAllowedAvatarMimeType
  readonly quality?: number
}

function buildEncodeCandidates(inputMime: ApsisAllowedAvatarMimeType): readonly EncodeCandidate[] {
  const candidates: EncodeCandidate[] = []
  if (inputMime === 'image/png') {
    candidates.push({ mimeType: 'image/png' })
  } else if (inputMime === 'image/webp') {
    candidates.push(
      { mimeType: 'image/webp', quality: 0.9 },
      { mimeType: 'image/webp', quality: 0.78 },
    )
  } else {
    candidates.push(
      { mimeType: 'image/jpeg', quality: 0.9 },
      { mimeType: 'image/jpeg', quality: 0.78 },
    )
  }

  // Fallback ladder ensuring output fits strictly under 300 KiB decoded.
  candidates.push(
    { mimeType: 'image/webp', quality: 0.82 },
    { mimeType: 'image/webp', quality: 0.68 },
    { mimeType: 'image/webp', quality: 0.52 },
    { mimeType: 'image/jpeg', quality: 0.82 },
    { mimeType: 'image/jpeg', quality: 0.68 },
    { mimeType: 'image/jpeg', quality: 0.52 },
    { mimeType: 'image/jpeg', quality: 0.38 },
  )
  return candidates
}

async function readBlobSliceBytes(file: Blob, maxBytes?: number): Promise<Uint8Array | null> {
  try {
    if (maxBytes !== undefined && typeof file.slice === 'function') {
      const sliced = file.slice(0, maxBytes)
      if (typeof sliced.arrayBuffer === 'function') {
        return new Uint8Array(await sliced.arrayBuffer())
      }
    }
    if (typeof file.arrayBuffer === 'function') {
      return new Uint8Array(await file.arrayBuffer())
    }
  } catch {
    return null
  }
  return null
}

/**
 * Validates a local raster image file (PNG/JPEG/WebP only), inspects binary headers for pixel bounds
 * before browser decoding, center-crops it to a square, scales it to `targetSize x targetSize` (default `256x256`)
 * on an `HTMLCanvasElement`, and encodes a `{ mimeType, dataBase64 }` payload guaranteed to stay strictly
 * below `300 KiB` decoded for `POST /api/apsis/agents/avatars`.
 */
export async function prepareAvatarUploadPayload(
  file: Blob & AvatarFileLike,
  options: PrepareAvatarOptions = {},
): Promise<PreparedAvatarPayload> {
  const maxInputBytes = options.maxInputBytes ?? MAX_AVATAR_INPUT_BYTES
  const maxDecodedBytes = options.maxDecodedBytes ?? MAX_AVATAR_DECODED_BYTES
  const targetSize = validateAvatarTargetSize(options.targetSize)

  const validation = validateAvatarFile(file, maxInputBytes)
  if (!validation.ok) {
    throw new AvatarProcessingError(validation.code, validation.message)
  }

  // Pre-decode binary header pixel bounds check (rejects >8192px edge or >25 MP before browser decode)
  const headBytes = await readBlobSliceBytes(file, AVATAR_HEADER_PREFLIGHT_BYTES)
  if (headBytes && headBytes.length > 0) {
    let headerDims = parseImageDimensionsFromBytes(headBytes)
    if (
      !headerDims &&
      validation.mimeType === 'image/jpeg' &&
      file.size > headBytes.byteLength &&
      typeof file.arrayBuffer === 'function'
    ) {
      const fullBytes = await readBlobSliceBytes(file)
      if (fullBytes && fullBytes.length > 0) {
        headerDims = parseImageDimensionsFromBytes(fullBytes)
      }
    }
    if (headerDims) {
      assertSafeAvatarDimensions(headerDims.width, headerDims.height)
    }
  }

  const decodeImage = options.decodeImage ?? defaultDecodeImage
  const createCanvas = options.createCanvas ?? defaultCreateCanvas

  let decoded: AvatarImageSourceLike
  try {
    decoded = await decodeImage(file)
  } catch (err) {
    if (err instanceof AvatarProcessingError) throw err
    throw new AvatarProcessingError(
      'decode_failed',
      err instanceof Error ? err.message : 'Failed to decode avatar image.',
    )
  }

  try {
    assertSafeAvatarDimensions(decoded.width, decoded.height)
    const crop = computeCenterSquareCrop(decoded.width, decoded.height, targetSize)
    const canvas = createCanvas(crop.targetSize, crop.targetSize)
    canvas.width = crop.targetSize
    canvas.height = crop.targetSize
    const ctx2d = canvas.getContext('2d')
    if (!ctx2d) {
      throw new AvatarProcessingError('canvas_unavailable', '2D canvas context is unavailable.')
    }

    ctx2d.imageSmoothingEnabled = true
    ctx2d.imageSmoothingQuality = 'high'
    ctx2d.clearRect(0, 0, crop.targetSize, crop.targetSize)
    ctx2d.drawImage(
      decoded.source,
      crop.sx,
      crop.sy,
      crop.sw,
      crop.sh,
      0,
      0,
      crop.targetSize,
      crop.targetSize,
    )

    const candidates = buildEncodeCandidates(validation.mimeType)
    const triedSignatures = new Set<string>()

    for (const candidate of candidates) {
      const sig = `${candidate.mimeType}:${String(candidate.quality ?? '')}`
      if (triedSignatures.has(sig)) continue
      triedSignatures.add(sig)

      const dataUrl =
        candidate.quality === undefined
          ? canvas.toDataURL(candidate.mimeType)
          : canvas.toDataURL(candidate.mimeType, candidate.quality)
      const parsed = parseImageDataUrl(dataUrl)
      if (!parsed) continue

      const byteLength = estimateBase64DecodedBytes(parsed.dataBase64)
      if (byteLength > 0 && byteLength < maxDecodedBytes) {
        return {
          mimeType: parsed.mimeType,
          dataBase64: parsed.dataBase64,
          byteLength,
          width: crop.targetSize,
          height: crop.targetSize,
          dataUrl: `data:${parsed.mimeType};base64,${parsed.dataBase64}`,
        }
      }
    }

    throw new AvatarProcessingError(
      'output_too_large',
      `Encoded avatar exceeds the ${String(Math.floor(maxDecodedBytes / 1024))} KiB upload limit.`,
    )
  } finally {
    decoded.close?.()
  }
}
