/** Browser-safe contract. No Node, Host or transport imports. */
export const FEEDBACK_CATEGORIES = ['bug', 'feature', 'ux', 'other'] as const
export const FEEDBACK_SOURCES = ['slash', 'error-card', 'settings', 'assistant-draft'] as const
export const FEEDBACK_LIMITS = { title: 120, description: 6000, contact: 200 } as const
export const FEEDBACK_SUBMIT_PATH = '/api/apsis/feedback/submit'

export interface FeedbackDraft {
  category: (typeof FEEDBACK_CATEGORIES)[number]
  title: string
  description: string
}

export interface AssistantDraft extends FeedbackDraft {
  id: string
  sessionId: string
  expiresAt: number
}

export interface FeedbackEnvironment {
  appVersion: string
  platform: 'win32' | 'darwin' | 'linux'
  arch: string
}

export const OPTIONAL_DIAGNOSTICS = {
  preset: 128, modelProvider: 128, modelId: 256,
  errorCategory: 64, errorCode: 128, errorSummary: 512,
} as const

export interface FeedbackDiagnostics extends FeedbackEnvironment,
  Partial<Record<keyof typeof OPTIONAL_DIAGNOSTICS, string>> {
  locale: 'zh' | 'en'
  uiMode: 'apsis' | 'native'
}

export interface FeedbackReport extends FeedbackDraft {
  source: (typeof FEEDBACK_SOURCES)[number]
  contact?: string
  includeDiagnostics: boolean
  diagnostics?: FeedbackDiagnostics
}

export function sanitizeApsisDiagnosticText(raw: string): string {
  return raw.replace(/\bdsh\s+web\b/gi, 'Apsis').replace(/\bdsh\b/gi, 'Apsis')
}

export interface LocalIdentity {
  home?: string
  username?: string
}

/** Per-Host substring match hints for offline previews. Never include these in a report.
 * These checksums are for comparison only. The Host always masks again using the real values. */
type MatchHint = readonly [size: number, checksum: number]
export interface FeedbackRedactionHints {
  seed: number
  home?: MatchHint
  username?: MatchHint
}

function checksum(value: string, seed: number): number {
  let hash = seed
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619)
  return hash >>> 0
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[\\/]+/g, '/')
}

const GENERIC_USERNAMES = new Set([
  'pc', 'user', 'users', 'admin', 'administrator', 'root', 'guest', 'owner',
  'desktop', 'laptop', 'default', 'home', 'work', 'dev', 'test', 'mac', 'local', 'system',
])

export function shouldRedactBareUsername(username?: string): boolean {
  const trimmed = username?.trim()
  return !!trimmed && trimmed.length >= 3 && !GENERIC_USERNAMES.has(trimmed.toLowerCase())
}

export function feedbackRedactionHints(identity: LocalIdentity, seed: number): FeedbackRedactionHints {
  const hint = (raw?: string): MatchHint | undefined => {
    if (!raw) return undefined
    const value = normalize(raw)
    return [value.length, checksum(value, seed)]
  }
  return {
    seed,
    home: hint(identity.home),
    username: shouldRedactBareUsername(identity.username) ? hint(identity.username) : undefined,
  }
}

function matchedIdentity(text: string, hints: FeedbackRedactionHints): LocalIdentity {
  const value = normalize(text)
  function find(hint?: MatchHint): string | undefined {
    if (!hint) return
    const [size, expected] = hint
    for (let i = 0; i + size <= value.length; i++) {
      if (i && /[\p{L}\p{N}_]/u.test(value[i - 1]!)) continue
      const candidate = value.slice(i, i + size)
      if (checksum(candidate, hints.seed) === expected) return candidate
    }
  }
  return { home: find(hints.home), username: find(hints.username) }
}

type RedactionContext = LocalIdentity | FeedbackRedactionHints

function literal(value: string): string {
  return value.replace(/[.*+?^$()|[\]\\]/g, '\\$&')
}

/** Mask before clipping so a partial key cannot survive a length limit. */
export function redactFeedback(
  text: string,
  context?: RedactionContext,
  opts?: { readonly skipBareUsername?: boolean },
): string {
  const local = context && 'seed' in context ? matchedIdentity(text, context) : context
  let clean = text
    .replace(/(\b[a-z][\w+.-]*:\/\/)[^\s/?#]+@/gi, '$1[REDACTED]@')
    .replace(/(\bBearer\s+)[^\s,;"'<>]+/gi, '$1[REDACTED]')
    .replace(/([?&]key=)[^&#\s"'<>;,]+/gi, '$1[REDACTED]')
    .replace(
      /((?:\b|_)(?:(?:api|access|secret|private|auth|signing)[_-]?key|(?:access[_-]?|refresh[_-]?)?token|password|secret)["']?\s*[:=]\s*)(["'])(?:(?:\\.|(?!\2)(?!\r?\n(?:(?!\2)[^\r\n])*(?:\b|_)(?:(?:api|access|secret|private|auth|signing)[_-]?key|(?:access[_-]?|refresh[_-]?)?token|password|secret)["']?\s*[:=])[^\\])*(\2)|[^\r\n]*)/gi,
      (_match, prefix: string, quote: string, close?: string) => `${prefix}${quote}[REDACTED]${close ?? ''}`,
    )
    .replace(/((?:\b|_)(?:(?:api|access|secret|private|auth|signing)[_-]?key|(?:access[_-]?|refresh[_-]?)?token|password|secret)["']?\s*[:=]\s*)[^&#\s"'<>;,]+/gi, '$1[REDACTED]')
    .replace(/(?<![a-z0-9])(?:sk-(?:ant-|or-)?|gh[pousr]_|github_pat_|AIza|xox[baprs]-)[\w.+/=-]+/gi, '[REDACTED]')
  if (local?.home && local.home.length > 1) {
    const home = local.home.split(/[\\/]/).map(literal).join('[\\\\/]+')
    clean = clean.replace(new RegExp(home + '(?=[\\\\/\\s"\\x27,;:!?)]|$)', 'gi'), '<HOME>')
  }
  clean = clean.replace(/(?:[a-z]:[\\/]+users|\/(?:users|home))[\\/]+[^\\/\r\n"<>?*|:]+(?=[\\/])/gi, '<HOME>')
    .replace(/(?:[a-z]:[\\/]+users|\/(?:users|home))[\\/]+[^\s\\/"<>?*|:]+/gi, '<HOME>')
  if (!opts?.skipBareUsername && local?.username && shouldRedactBareUsername(local.username)) {
    const name = literal(local.username)
    clean = clean.replace(new RegExp('(?<![\\p{L}\\p{N}_<])' + name + '(?![\\p{L}\\p{N}_>])', 'giu'), '<USER>')
  }
  return clean
}

export function clipFeedback(value: string, limit: number): string {
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
}

export function cleanDraft(draft: FeedbackDraft, local?: RedactionContext): FeedbackDraft {
  return {
    category: draft.category,
    title: clipFeedback(redactFeedback(draft.title.trim(), local), FEEDBACK_LIMITS.title),
    description: clipFeedback(redactFeedback(draft.description.trim(), local), FEEDBACK_LIMITS.description),
  }
}

/** Rebuild the wire object by allowlist even for typed callers. Never spread a live store. */
export function cleanReport(input: FeedbackReport, local?: RedactionContext): FeedbackReport {
  const contact = clipFeedback(
    redactFeedback(input.contact?.trim() ?? '', local, { skipBareUsername: true }),
    FEEDBACK_LIMITS.contact,
  )
  const result: FeedbackReport = {
    ...cleanDraft(input, local),
    ...(contact ? { contact } : {}),
    includeDiagnostics: input.includeDiagnostics,
    source: input.source,
  }
  const d = input.diagnostics
  if (input.includeDiagnostics && d) {
    const diagnostics: FeedbackDiagnostics = {
      appVersion: redactFeedback(d.appVersion, local),
      platform: d.platform,
      arch: redactFeedback(d.arch, local),
      locale: d.locale,
      uiMode: d.uiMode,
    }
    for (const key of Object.keys(OPTIONAL_DIAGNOSTICS) as (keyof typeof OPTIONAL_DIAGNOSTICS)[]) {
      const value = d[key]?.trim()
      if (value) {
        const text = redactFeedback(value, local)
        diagnostics[key] = clipFeedback(key === 'errorSummary' ? sanitizeApsisDiagnosticText(text) : text, OPTIONAL_DIAGNOSTICS[key])
      }
    }
    result.diagnostics = diagnostics
  }
  return result
}

export function hasOnlyKeys(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => allowed.includes(key))
}

function isText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && !!value.trim()
}

export function validDraft(value: Record<string, unknown>): boolean {
  return FEEDBACK_CATEGORIES.some(category => value.category === category)
    && isText(value.title, FEEDBACK_LIMITS.title) && isText(value.description, FEEDBACK_LIMITS.description)
}

export function validReport(value: unknown): value is FeedbackReport {
  if (!hasOnlyKeys(value, ['category', 'title', 'description', 'contact', 'includeDiagnostics', 'diagnostics', 'source'])
    || !validDraft(value) || !FEEDBACK_SOURCES.some(source => source === value.source)
    || typeof value.includeDiagnostics !== 'boolean'
    || (value.contact !== undefined && (typeof value.contact !== 'string' || value.contact.length > FEEDBACK_LIMITS.contact))) return false
  // A declined diagnostics object is discarded unconditionally, even if stale or malformed.
  if (!value.includeDiagnostics) return true
  const d = value.diagnostics
  return hasOnlyKeys(d, ['appVersion', 'platform', 'arch', 'locale', 'uiMode', ...Object.keys(OPTIONAL_DIAGNOSTICS)])
    && isText(d.appVersion, 64) && isText(d.arch, 32)
    && (d.platform === 'win32' || d.platform === 'darwin' || d.platform === 'linux')
    && (d.locale === 'zh' || d.locale === 'en') && (d.uiMode === 'apsis' || d.uiMode === 'native')
    && Object.entries(OPTIONAL_DIAGNOSTICS).every(([key, limit]) => d[key] === undefined || isText(d[key], limit))
}
