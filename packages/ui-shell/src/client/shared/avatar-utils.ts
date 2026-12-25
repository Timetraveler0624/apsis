/**
 * Shared zero-egress avatar URL validator for Apsis UI Shell.
 *
 * Strictly permits ONLY:
 *   1. Same-origin single-slash relative paths (`/api/apsis/...`), rejecting protocol-relative
 *      `//`, backslashes, ASCII control characters, and `..` path traversal segments.
 *   2. Base64-encoded raster data URIs limited to `image/png`, `image/jpeg`, `image/jpg`,
 *      or `image/webp` (explicitly forbidding `image/svg+xml`, `http://`, `https://`,
 *      `javascript:`, `blob:`, etc.).
 */

const SAFE_AVATAR_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=\s]+$/i
const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/
const UNSAFE_OR_URL_LIKE_AVATAR_RE = /^(?:https?:\/\/|\/\/|data:|blob:|file:|javascript:|vbscript:)/i

export function isSafeAvatarUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed || ASCII_CONTROL_RE.test(trimmed)) return false

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.includes('\\')) return false
    const pathOnly = trimmed.split(/[?#]/, 1)[0] ?? trimmed
    for (const seg of pathOnly.split('/')) {
      if (seg === '..') return false
      try {
        const decoded = decodeURIComponent(seg)
        if (decoded === '..' || decoded.includes('\\') || decoded.includes('/')) {
          return false
        }
      } catch {
        return false
      }
    }
    return true
  }

  return SAFE_AVATAR_DATA_URL_RE.test(trimmed)
}

/** Alias kept for clarity across page components. */
export const isSafeLocalAvatarSrc = isSafeAvatarUrl

/**
 * Returns the trimmed avatar URL when it passes `isSafeAvatarUrl`, otherwise `null`.
 */
export function sanitizeAvatarUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return isSafeAvatarUrl(trimmed) ? trimmed : null
}

/**
 * Detects strings that look like URLs/URIs (safe or blocked) so avatar-initial fallback helpers
 * never treat an unsafe URL string such as `https://...` as a visible emoji/glyph initial.
 */
export function isAvatarUrlLike(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed) return false
  return isSafeAvatarUrl(trimmed) || trimmed.startsWith('/') || UNSAFE_OR_URL_LIKE_AVATAR_RE.test(trimmed)
}
