/**
 * Deterministic secret & credential scrubber (`Spec §4.2.2`).
 * Applied both BEFORE sending conversation logs to the Dreaming LLM AND BEFORE persisting
 * any memory item, journal paragraph, or growth card to plain-text Markdown on disk.
 */

export interface SanitizeResult {
  readonly sanitizedText: string
  readonly redactionCount: number
}

const SECRET_PATTERNS: readonly { readonly name: string; readonly re: RegExp; readonly replace: string }[] = [
  {
    name: 'pem_private_key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: '[REDACTED_PRIVATE_KEY]',
  },
  {
    name: 'openai_or_sk_key',
    re: /\bsk-(?:proj-|ant-|or-v1-)?[A-Za-z0-9_-]{16,}\b/g,
    replace: '[REDACTED_API_KEY]',
  },
  {
    name: 'google_api_key',
    re: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replace: '[REDACTED_API_KEY]',
  },
  {
    name: 'github_token',
    re: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replace: '[REDACTED_TOKEN]',
  },
  {
    name: 'slack_token',
    re: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
    replace: '[REDACTED_TOKEN]',
  },
  {
    name: 'aws_access_key',
    re: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: '[REDACTED_AWS_KEY]',
  },
  {
    name: 'bearer_jwt_or_token',
    re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/gi,
    replace: 'Bearer [REDACTED_TOKEN]',
  },
  {
    name: 'jwt_three_part',
    re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: '[REDACTED_JWT]',
  },
  {
    name: 'db_connection_url',
    re: /\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss):\/\/([^:\s/@]+):([^@\s/]+)@/gi,
    replace: '$1://$2:[REDACTED_PASSWORD]@',
  },
  {
    name: 'generic_api_key_assignment',
    re: /\b(api[_-]?key|access[_-]?token|client[_-]?secret|secret[_-]?key)\s*([:=])\s*['"]?([A-Za-z0-9._~+/=-]{16,})['"]?/gi,
    replace: '$1$2[REDACTED_SECRET]',
  },
]

export function sanitizeSecrets(input: string): SanitizeResult {
  if (!input) {
    return { sanitizedText: input, redactionCount: 0 }
  }

  let out = input
  let redactionCount = 0

  for (const rule of SECRET_PATTERNS) {
    out = out.replace(rule.re, (...args) => {
      redactionCount += 1
      if (rule.name === 'db_connection_url') {
        return `${String(args[1])}://${String(args[2])}:[REDACTED_PASSWORD]@`
      }
      if (rule.name === 'generic_api_key_assignment') {
        return `${String(args[1])}${String(args[2])}[REDACTED_SECRET]`
      }
      return rule.replace
    })
  }

  return { sanitizedText: out, redactionCount }
}
