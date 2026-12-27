#!/usr/bin/env node
/**
 * Zero-idle-cost on-demand configuration helper for Apsis (`$DSH_HOME/profiles/apsis/cordis.patch.yml`).
 *
 * Architecture:
 * - Parses AST with `yaml` (`schema: 'failsafe'`) so existing comments, formatting, unrelated rows,
 *   untouched scalars (e.g. `-.5`), and Cordis `!!js` scalar tags are preserved faithfully.
 * - Evaluates & verifies EVERY read and serialized write through exact installed `js-yaml`
 *   `JSON_SCHEMA.extend(JsExpr)` (identical to `@deepseek-ai/dsh-app-boot` / `@deepseek-ai/cordis-plugin-include`).
 * - Rejects `%YAML` non-1.2 directives, YAML alias nodes, unknown tags, empty `!!js`, merge keys `<<`,
 *   non-scalar/tagged mapping keys, duplicate normalized keys, non-null/non-array `insert`,
 *   duplicate managed IDs, and forbidden keys (`__proto__`, `__jsExpr`).
 * - Strictly refuses upstream `~/.dsh` (fail-closed, pinned canonical `profileDir` revalidated throughout
 *   locking), symlinks, and multiply hard-linked files (`nlink > 1`) with cross-platform `bigint`
 *   `{ dev, ino }` identity verification.
 * - Composes `[profile, home]` layers together in exact `dsh-app-boot` order (rebuilding reachable active
 *   group descendants with inherited `disabled` state) so mutations fail closed on home/group conflicts
 *   and validation/listings reflect true runtime state.
 * - Coordinates writes with DSH Settings / `plugin-manager` via `package.json.lock` with atomic identity
 *   capture, full-buffer PID write + error cleanup, ownership-verified unlock, atomic `.bak` backup,
 *   and full-document post-serialize runtime verification (with folded-scalar auto-repair).
 * - Recursively redacts raw secrets, URL credentials (all RFC 3986 schemes including apostrophes),
 *   multiline secret/header CLI args, `!!js` expressions, malformed templates, and YAML parse/tag errors
 *   across ALL returned responses and diagnostics.
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, posix as posixPath, resolve, win32 as win32Path } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import jsYaml from 'js-yaml'
import { isAlias, isMap, isScalar, isSeq, Pair, parseDocument, Scalar, YAMLMap, YAMLSeq } from 'yaml'

// ---------------------------------------------------------------------------
// Constants & Upstream-Mirrored Validation Contracts
// ---------------------------------------------------------------------------

export const JS_TAG_URI = 'tag:yaml.org,2002:js'

/** Internal non-spoofable marker for parsed YAML `!!js` scalar AST/runtime nodes. */
export const JS_TAG_SYMBOL = Symbol('apsis.jsTag')

export const JS_CUSTOM_TAG = Object.freeze({
  tag: JS_TAG_URI,
  resolve(value) {
    return value
  },
})

export const MCP_MANAGER_PACKAGE = '@deepseek-ai/dsh-mcp-manager'
export const LSP_AUTO_PACKAGE = '@apsis-ai/core-infra/lsp-auto'
export const SUBAGENT_ACP_PACKAGE = '@deepseek-ai/dsh-subagent-acp'
export const TOOL_SUBAGENT_PACKAGE = '@deepseek-ai/dsh-tool-subagent'

export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/
export const MCP_CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
export const ACP_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/
export const ACP_TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
export const MAX_TIMER_DELAY_MS = 2_147_483_647

/**
 * R3-#16: Aligned with `packages/ui-shell/src/client/settings/mcp-adapter.ts` and upstream `dsh-mcp-manager`.
 */
export const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', '__jsExpr'])

export const RESERVED_SUBAGENT_PROVIDERS = new Set(['spawn', 'fork', 'codex', 'claude-code'])

/**
 * R3-#14: Exhaustive inventory of shipped global, preset, and optional DSH/Apsis tools.
 */
export const RESERVED_TOOL_NAMES = new Set([
  'apply_patch',
  'ask_user_question',
  'bash',
  'browser',
  'cordis_inspect',
  'cordis_inspect_list',
  'cordis_inspect_query',
  'create_goal',
  'create_worktree',
  'document_convert',
  'document_recalculate',
  'document_render',
  'edit',
  'edit_file',
  'enter_plan_mode',
  'enter_worktree',
  'exit_plan_mode',
  'exit_worktree',
  'get_goal',
  'glob',
  'goal',
  'grep',
  'interrupt_agent',
  'job_kill',
  'job_list',
  'job_output',
  'jobs',
  'list_agents',
  'list_host',
  'list_mcp_resource_templates',
  'list_mcp_resources',
  'list_subagent_models',
  'load_workspace_dependencies',
  'lsp',
  'memory_read_origin',
  'memory_remember',
  'memory_search',
  'office',
  'plan',
  'plugin_manager',
  'plugin_market',
  'present',
  'pwsh',
  'ralph',
  'read',
  'read_file',
  'read_image',
  'read_mcp_resource',
  'run_code',
  'run_workflow',
  'schedule',
  'schedule_create',
  'schedule_edit',
  'schedule_list',
  'schedule_view',
  'send_message',
  'session_event_read',
  'session_event_search',
  'session_event_trace',
  'session_history_lookup',
  'draft_feedback',
  'session_search',
  'session_send_message',
  'session_trace',
  'skill',
  'str_replace_editor',
  'subagent',
  'subagent_claude_code',
  'subagent_codex',
  'subagent_fork',
  'subagent_list',
  'subagent_send',
  'subagent_wait',
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
  'terminal_close',
  'terminal_list',
  'terminal_open',
  'terminal_read',
  'terminal_send',
  'terminal_signal',
  'timeline_pull',
  'timeline_read',
  'timeline_reply',
  'timeline_tasks',
  'timeline_tree',
  'todo_write',
  'trigger_control',
  'trigger_create',
  'trigger_delete',
  'trigger_list',
  'trigger_logs',
  'trigger_run',
  'trigger_run_now',
  'trigger_update',
  'trigger_write_probe',
  'update_goal',
  'user_terminal_list',
  'user_terminal_read',
  'wait_agent',
  'web_fetch',
  'web_search',
  'workflow',
  'working_directory',
  'write',
  'write_file',
])

export const KNOWN_LSP_AUTO_GROUPS = Object.freeze([
  'typescript',
  'python',
  'rust',
  'go',
  'cpp',
  'lua',
  'java',
  'zig',
])

const KNOWN_LSP_AUTO_GROUP_SET = new Set(KNOWN_LSP_AUTO_GROUPS)
const KNOWN_LSP_AUTO_PROVIDER_PREFIX = 'apsis-auto-'

const TEMPLATE_TOKEN_RE = /\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}/g
const TEMPLATE_TOKEN_EXACT_RE = /^\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}$/
const TEMPLATE_SUSPECT_RE = /\$\{[^}]*\}/g
const TEMPLATE_PORT_TOKEN_RE = /:(\$\{credential:[A-Za-z_][A-Za-z0-9_]*\})(?=[/?#\\]|$)/g
const TEMPLATE_LEADING_TOKEN_RE = /^(\$\{credential:[A-Za-z_][A-Za-z0-9_]*\})(?=[/?#:\\]|$)/
const STATIC_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/
const HTTP_SCHEME_PREFIX_RE = /^https?:\/\//i
const UNCLOSED_CREDENTIAL_PREFIX = '${credential:'

const SENSITIVE_HEADER_KEY_RE = /^(?:authorization|proxy-authorization|cookie|set-cookie)$|(?:api[-_]?key|token|secret|password|auth)/i
const SENSITIVE_ENV_KEY_RE = /KEY|PASSWORD|SECRET|TOKEN|AUTH|COOKIE|CREDENTIAL/i
const SENSITIVE_QUERY_PARAM_RE = /(?:^|[-_])(?:token|key|secret|auth|authorization|password|passwd|pwd|sig|signature|apikey|bearer|session|cookie|jwt|credential)$/i
const SECRET_ARG_FLAG_ASSIGN_RE = /^(--?(?:[a-z0-9_-]*(?:token|key|secret|password|passwd|pwd|bearer|cookie|credential)|auth[a-z0-9_-]*))=([\s\S]+)$/i
const SECRET_ARG_FLAG_EXACT_RE = /^(--?(?:[a-z0-9_-]*(?:token|key|secret|password|passwd|pwd|bearer|cookie|credential)|auth[a-z0-9_-]*)|-p)$/i
const HEADER_ARG_FLAG_ASSIGN_RE = /^(--?(?:[a-z0-9_-]*header[a-z0-9_-]*)|-H)=([\s\S]+)$/i
const HEADER_ARG_FLAG_EXACT_RE = /^(?:--?[a-z0-9_-]*header[a-z0-9_-]*|-H)$/i
const EMBEDDED_HEADER_LINE_RE = /^([A-Za-z0-9_-]+)\s*([:=])\s*([\s\S]*)$/
const SECRET_VALUE_PREFIX_RE = /^(?:(?:Bearer|Basic|Token)\s+\S+|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})/i
// R4-#5: Allow RFC 3986 userinfo characters including apostrophe `'` so `postgres://user:ex'ample@host` redacts completely.
const INLINE_URL_RE = /(?<![A-Za-z0-9])(?:https?|wss?):\/\/[^\s"<>`]+/giu
const GENERIC_SCHEME_URL_RE = /(?<![A-Za-z0-9])[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"<>`]+/gu
const GENERIC_SCHEME_USERINFO_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s"<>`@\r\n]+)@/u
const INLINE_AUTH_SCHEME_RE = /\b(Bearer|Basic|Token)\s+(?!\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}(?:[\s"'<>`)\]},;]|$))[^\s"'<>`)\]},;]+/giu
const INLINE_RAW_SECRET_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g

const RECONNECT_ALLOWED_KEYS = new Set(['enabled', 'initialDelayMs', 'maxDelayMs', 'maxAttempts'])
const MCP_TOOL_LOADING_VALUES = new Set(['eager', 'on-demand'])
const MCP_OAUTH_ALLOWED_KEYS = new Set([
  'credentialKey',
  'clientId',
  'scope',
  'requestTimeoutMs',
  'authorizationTimeoutMs',
])
const MAX_DANGLING_SYMLINK_HOPS = 40

const DEFAULT_LOCK_WAIT_MS = 10_000
const LOCK_RETRY_INITIAL_MS = 10
const LOCK_RETRY_MAX_MS = 200
const WINDOWS_TRANSIENT_RENAME_ERRORS = new Set(['EACCES', 'EBUSY', 'EPERM'])
const WINDOWS_RENAME_RETRY_INITIAL_MS = 20
const WINDOWS_RENAME_RETRY_MAX_MS = 200
const WINDOWS_RENAME_RETRY_LIMIT = 8

const REDACTED_JS_EXPR = '[js-expression:redacted]'

// ---------------------------------------------------------------------------
// Prototype-Safe Record Helpers & Exact DSH `js-yaml` Schema (R3-#7, R3-#16)
// ---------------------------------------------------------------------------

function createNullProto() {
  return Object.create(null)
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

export function isForbiddenObjectKey(key) {
  if (typeof key !== 'string') return true
  return FORBIDDEN_OBJECT_KEYS.has(key) || FORBIDDEN_OBJECT_KEYS.has(key.trim())
}

function setSafeProp(target, key, value, where = 'object') {
  if (isForbiddenObjectKey(key)) {
    throw new Error(`${where}: forbidden key "${String(key)}" is not allowed`)
  }
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}

function isJsTagMarker(value) {
  return typeof value === 'object' && value !== null && value[JS_TAG_SYMBOL] === true
}

function makeJsTagMarker(expr) {
  const marker = createNullProto()
  Object.defineProperty(marker, JS_TAG_SYMBOL, {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false,
  })
  Object.defineProperty(marker, 'expr', {
    value: String(expr ?? ''),
    enumerable: true,
    configurable: false,
    writable: false,
  })
  return marker
}

function isPlainRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !isJsTagMarker(value)
}

function assertNoForbiddenOwnKeys(obj, where) {
  if (!isPlainRecord(obj)) return
  for (const key of Object.keys(obj)) {
    if (isForbiddenObjectKey(key)) {
      throw new Error(`${where}: forbidden key "${key}" is not allowed`)
    }
  }
  for (const forbidden of FORBIDDEN_OBJECT_KEYS) {
    if (hasOwn(obj, forbidden)) {
      throw new Error(`${where}: forbidden key "${forbidden}" is not allowed`)
    }
  }
}

const JS_EXPR_TYPE = new jsYaml.Type(JS_TAG_URI, {
  kind: 'scalar',
  resolve(data) {
    return typeof data === 'string'
  },
  construct(data) {
    return makeJsTagMarker(data)
  },
  predicate(data) {
    return isJsTagMarker(data)
  },
  represent(data) {
    return data.expr
  },
})

export const ENTRY_LIST_SCHEMA = jsYaml.JSON_SCHEMA.extend(JS_EXPR_TYPE)

function cloneRuntimeValueNullProto(value) {
  if (isJsTagMarker(value)) return makeJsTagMarker(value.expr)
  if (Array.isArray(value)) return value.map(cloneRuntimeValueNullProto)
  if (isPlainRecord(value)) {
    const out = createNullProto()
    for (const k of Object.keys(value)) {
      if (isForbiddenObjectKey(k)) {
        throw new Error(`yaml: forbidden key "${k.trim()}" is not allowed`)
      }
      setSafeProp(out, k, cloneRuntimeValueNullProto(value[k]), 'yaml')
    }
    return out
  }
  return value
}

function strictRuntimeEqual(a, b) {
  if (Object.is(a, b)) return true
  if (isJsTagMarker(a) || isJsTagMarker(b)) {
    return isJsTagMarker(a) && isJsTagMarker(b) && a.expr === b.expr
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!strictRuntimeEqual(a[i], b[i])) return false
    }
    return true
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    if (ka.length !== kb.length) return false
    for (const k of ka) {
      if (!hasOwn(b, k) || !strictRuntimeEqual(a[k], b[k])) return false
    }
    return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Shared Secret Redaction & Zero-Leak Diagnostics (R1-#3, R2-#4, R3-#3, R4-#4, R4-#5)
// ---------------------------------------------------------------------------

function hasNonTemplateSecretText(value) {
  if (typeof value !== 'string') return false
  const stripped = value.replace(TEMPLATE_TOKEN_RE, '').trim()
  if (stripped === '') return false
  if (/^(?:Bearer|Basic|Token)$/i.test(stripped)) return false
  return true
}

function looksLikePlaintextHeaderSecret(key, value) {
  if (typeof value !== 'string' || value.trim() === '') return false
  if (!hasNonTemplateSecretText(value)) return false
  return SENSITIVE_HEADER_KEY_RE.test(key) || SECRET_VALUE_PREFIX_RE.test(value.trim())
}

function looksLikePlaintextEnvSecret(key, value) {
  if (typeof value !== 'string' || value.trim() === '') return false
  if (!hasNonTemplateSecretText(value)) return false
  return SENSITIVE_ENV_KEY_RE.test(key) || SECRET_VALUE_PREFIX_RE.test(value.trim())
}

function sanitizeAnySchemeUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl === '') return rawUrl
  if (/^(?:https?|wss?):\/\//i.test(rawUrl)) {
    return sanitizeUrlForOutput(rawUrl)
  }
  let out = rawUrl.replace(GENERIC_SCHEME_USERINFO_RE, (full, scheme, userinfo) =>
    hasNonTemplateSecretText(userinfo) ? `${scheme}[redacted]@` : full,
  )
  out = out.replace(/([?&#])([^=&#]+)=([^&#]*)/g, (full, sep, k, v) => {
    if ((SENSITIVE_QUERY_PARAM_RE.test(k) || SECRET_VALUE_PREFIX_RE.test(v)) && hasNonTemplateSecretText(v)) {
      return `${sep}${k}=[redacted]`
    }
    return full
  })
  return out
}

export function sanitizeUrlForOutput(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl === '') return rawUrl
  if (TEMPLATE_TOKEN_EXACT_RE.test(rawUrl.trim())) return rawUrl.trim()

  const savedTemplates = []
  const portReplacements = new Map()
  let nextPortSentinel = 65_400

  let prepared = rawUrl.replace(TEMPLATE_PORT_TOKEN_RE, (_full, token) => {
    const sentinelPort = String(nextPortSentinel++)
    portReplacements.set(sentinelPort, token)
    return `:${sentinelPort}`
  })

  prepared = prepared.replace(TEMPLATE_TOKEN_RE, (token) => {
    const idx = savedTemplates.length
    savedTemplates.push(token)
    return `credtpl${idx}placeholder`
  })

  const restore = (text) => {
    let out = text.replace(/credtpl(\d+)placeholder/gi, (_m, idxStr) => savedTemplates[Number(idxStr)] ?? '')
    for (const [sentinelPort, token] of portReplacements.entries()) {
      out = out.replace(new RegExp(`:${sentinelPort}(?=[/?#\\\\]|$)`, 'g'), `:${token}`)
    }
    return out
  }

  const hasNonPlaceholderText = (text) =>
    text.replace(/credtpl\d+placeholder/gi, '').trim() !== ''

  const safeDecode = (s) => {
    try {
      return decodeURIComponent(s)
    } catch {
      return s
    }
  }

  try {
    const parsed = new URL(prepared)
    let modified = false

    if (parsed.username || parsed.password) {
      const userHasRaw = hasNonPlaceholderText(safeDecode(parsed.username))
      const passHasRaw = hasNonPlaceholderText(safeDecode(parsed.password))
      if (userHasRaw || passHasRaw) {
        parsed.username = ''
        parsed.password = ''
        modified = true
      }
    }

    if (parsed.search) {
      const nextParams = new URLSearchParams()
      let searchModified = false
      for (const [k, v] of parsed.searchParams.entries()) {
        const sensitiveParam =
          SENSITIVE_QUERY_PARAM_RE.test(k) || SECRET_VALUE_PREFIX_RE.test(v.trim())
        if (sensitiveParam && hasNonPlaceholderText(v)) {
          nextParams.append(k, '[redacted]')
          searchModified = true
        } else {
          nextParams.append(k, v)
        }
      }
      if (searchModified) {
        const serialized = nextParams.toString().replace(/%5Bredacted%5D/gi, '[redacted]')
        parsed.search = serialized ? `?${serialized}` : ''
        modified = true
      }
    }

    if (parsed.hash && parsed.hash.length > 1) {
      const nextHash = parsed.hash.replace(/([#&?])([^=&#]+)=([^&#]*)/g, (full, sep, k, v) => {
        if ((SENSITIVE_QUERY_PARAM_RE.test(k) || SECRET_VALUE_PREFIX_RE.test(v)) && hasNonTemplateSecretText(v) && hasNonPlaceholderText(v)) {
          modified = true
          return `${sep}${k}=[redacted]`
        }
        return full
      })
      if (nextHash !== parsed.hash) {
        parsed.hash = nextHash
      }
    }

    if (modified) {
      return restore(parsed.toString()).replace(/%5Bredacted%5D/gi, '[redacted]')
    }
    return rawUrl
  } catch {
    let out = prepared.replace(
      /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#\\@\s]+)@/u,
      (full, scheme, userinfo) => (hasNonPlaceholderText(userinfo) ? `${scheme}[redacted]@` : full),
    )
    out = out.replace(/([?&#])([^=&#]+)=([^&#]*)/g, (full, sep, k, v) => {
      if ((SENSITIVE_QUERY_PARAM_RE.test(k) || SECRET_VALUE_PREFIX_RE.test(v)) && hasNonPlaceholderText(v)) {
        return `${sep}${k}=[redacted]`
      }
      return full
    })
    return restore(out)
  }
}

/**
 * R4-#5: Inspect header payload (trimming leading whitespace, splitting on `\r?\n` to inspect EVERY line).
 * If ANY line has a sensitive header name, secret-shaped value, `!!js`, or malformed/ambiguous header syntax,
 * redact conservatively (`HeaderName: [redacted]` for clean single-line headers, `[redacted]` for multiline/ambiguous).
 */
function redactHeaderArgValue(rawHeaderValue) {
  if (/^\s*!!js(?:\s|$)/i.test(rawHeaderValue)) return '[redacted]'
  const lines = rawHeaderValue.split(/\r?\n/)
  const nonEmptyLines = lines.map(l => l.trim()).filter(l => l.length > 0)
  if (nonEmptyLines.length === 0) return rawHeaderValue

  if (lines.length > 1) {
    for (const line of nonEmptyLines) {
      if (/^\s*!!js(?:\s|$)/i.test(line)) return '[redacted]'
      const m = EMBEDDED_HEADER_LINE_RE.exec(line)
      if (!m) return '[redacted]'
      const hdrName = m[1]
      const hdrVal = m[3]
      if (
        SENSITIVE_HEADER_KEY_RE.test(hdrName) ||
        looksLikePlaintextHeaderSecret(hdrName, hdrVal) ||
        SECRET_VALUE_PREFIX_RE.test(hdrVal.trim())
      ) {
        return '[redacted]'
      }
    }
    return lines.map(l => sanitizeDiagnosticText(l)).join('\n')
  }

  const trimmed = nonEmptyLines[0]
  const m = EMBEDDED_HEADER_LINE_RE.exec(trimmed)
  if (!m) return '[redacted]'
  const hdrName = m[1]
  const sep = m[2]
  const hdrVal = m[3]
  if (looksLikePlaintextHeaderSecret(hdrName, hdrVal)) {
    return `${hdrName}${sep === ':' ? ': ' : '='}[redacted]`
  }
  if (SENSITIVE_HEADER_KEY_RE.test(hdrName) && hasNonTemplateSecretText(hdrVal)) {
    return `${hdrName}${sep === ':' ? ': ' : '='}[redacted]`
  }
  return `${hdrName}${sep === ':' ? ': ' : '='}${sanitizeDiagnosticText(hdrVal)}`
}

function redactStandaloneHeaderIfSensitive(arg) {
  const lines = arg.split(/\r?\n/)
  const trimmedFirst = lines[0]?.trim() ?? ''
  const firstMatch = EMBEDDED_HEADER_LINE_RE.exec(trimmedFirst)
  if (!firstMatch) return null
  if (lines.length > 1) {
    for (const rawLine of lines) {
      const t = rawLine.trim()
      if (!t) continue
      const lm = EMBEDDED_HEADER_LINE_RE.exec(t)
      if (!lm || SENSITIVE_HEADER_KEY_RE.test(lm[1]) || looksLikePlaintextHeaderSecret(lm[1], lm[3])) {
        return '[redacted]'
      }
    }
    return null
  }
  const hdrName = firstMatch[1]
  const sep = firstMatch[2]
  const hdrVal = firstMatch[3]
  if (looksLikePlaintextHeaderSecret(hdrName, hdrVal)) {
    return `${hdrName}${sep === ':' ? ': ' : '='}[redacted]`
  }
  return null
}

function replaceUrlsInText(text) {
  let out = text.replace(INLINE_URL_RE, (matched, offset, full) => {
    const precededBySingleQuote = offset > 0 && full[offset - 1] === "'"
    if (precededBySingleQuote && matched.endsWith("'")) {
      return `${sanitizeUrlForOutput(matched.slice(0, -1))}'`
    }
    return sanitizeUrlForOutput(matched)
  })
  out = out.replace(GENERIC_SCHEME_URL_RE, (matched, offset, full) => {
    const precededBySingleQuote = offset > 0 && full[offset - 1] === "'"
    if (precededBySingleQuote && matched.endsWith("'")) {
      return `${sanitizeAnySchemeUrl(matched.slice(0, -1))}'`
    }
    return sanitizeAnySchemeUrl(matched)
  })
  return out
}

export function sanitizeArgForOutput(arg) {
  if (isJsTagMarker(arg)) return REDACTED_JS_EXPR
  if (typeof arg !== 'string') return arg
  if (/^\s*!!js(?:\s|$)/i.test(arg)) return '[redacted]'

  const headerAssignMatch = HEADER_ARG_FLAG_ASSIGN_RE.exec(arg)
  if (headerAssignMatch) {
    const flag = headerAssignMatch[1]
    const rhs = headerAssignMatch[2]
    return `${flag}=${redactHeaderArgValue(rhs)}`
  }

  const assignMatch = SECRET_ARG_FLAG_ASSIGN_RE.exec(arg)
  if (assignMatch) {
    const flag = assignMatch[1]
    const value = assignMatch[2]
    if (hasNonTemplateSecretText(value)) {
      return `${flag}=[redacted]`
    }
    return arg
  }

  const standaloneHeader = redactStandaloneHeaderIfSensitive(arg)
  if (standaloneHeader !== null) {
    return standaloneHeader
  }

  let out = replaceUrlsInText(arg)
  if (SECRET_VALUE_PREFIX_RE.test(out.trim()) && hasNonTemplateSecretText(out)) {
    return '[redacted]'
  }
  out = out.replace(INLINE_AUTH_SCHEME_RE, '$1 [redacted]')
  out = out.replace(INLINE_RAW_SECRET_RE, '[redacted]')
  return out
}

export function sanitizeArgsArrayForOutput(args) {
  if (!Array.isArray(args)) return []
  const out = []
  let redactNextMode = null // 'secret' | 'header' | null
  for (const item of args) {
    if (isJsTagMarker(item)) {
      out.push(REDACTED_JS_EXPR)
      redactNextMode = null
      continue
    }
    if (typeof item !== 'string') {
      out.push(sanitizeOutputValue(item))
      redactNextMode = null
      continue
    }
    if (redactNextMode === 'secret') {
      redactNextMode = null
      out.push(hasNonTemplateSecretText(item) ? '[redacted]' : item)
      continue
    }
    if (redactNextMode === 'header') {
      redactNextMode = null
      out.push(redactHeaderArgValue(item))
      continue
    }
    if (SECRET_ARG_FLAG_EXACT_RE.test(item)) {
      redactNextMode = 'secret'
      out.push(item)
      continue
    }
    if (HEADER_ARG_FLAG_EXACT_RE.test(item)) {
      redactNextMode = 'header'
      out.push(item)
      continue
    }
    out.push(sanitizeArgForOutput(item))
  }
  return out
}

export function sanitizeRecordForOutput(record, kind) {
  const out = createNullProto()
  if (!isPlainRecord(record)) return out
  for (const k of Object.keys(record)) {
    if (isForbiddenObjectKey(k)) continue
    const v = record[k]
    if (isJsTagMarker(v)) {
      setSafeProp(out, k, REDACTED_JS_EXPR, 'sanitizeRecordForOutput')
      continue
    }
    if (typeof v !== 'string') {
      setSafeProp(out, k, sanitizeOutputValue(v, k, kind), 'sanitizeRecordForOutput')
      continue
    }
    const sensitive = kind === 'header'
      ? looksLikePlaintextHeaderSecret(k, v)
      : looksLikePlaintextEnvSecret(k, v)
    if (sensitive || /^\s*!!js(?:\s|$)/i.test(v)) {
      setSafeProp(out, k, '[redacted]', 'sanitizeRecordForOutput')
    } else {
      setSafeProp(out, k, sanitizeDiagnosticText(v), 'sanitizeRecordForOutput')
    }
  }
  return out
}

/**
 * R3-#3 & R4-#4: Single recursive output sanitizer applied to EVERY returned response object, preview, and listing.
 */
export function sanitizeOutputValue(value, keyHint = '', recordKind = 'generic') {
  if (isJsTagMarker(value)) return REDACTED_JS_EXPR
  if (value === null || value === undefined) return value
  if (typeof value === 'string') {
    if (/^\s*!!js(?:\s|$)/i.test(value)) return '[redacted]'
    if (recordKind === 'header' && looksLikePlaintextHeaderSecret(keyHint, value)) return '[redacted]'
    if (recordKind === 'env' && looksLikePlaintextEnvSecret(keyHint, value)) return '[redacted]'
    if (keyHint === 'url') return sanitizeUrlForOutput(value)
    return sanitizeDiagnosticText(value)
  }
  if (Array.isArray(value)) {
    if (keyHint === 'args') return sanitizeArgsArrayForOutput(value)
    return value.map(item => sanitizeOutputValue(item, '', recordKind))
  }
  if (isPlainRecord(value)) {
    const out = {}
    for (const k of Object.keys(value)) {
      if (isForbiddenObjectKey(k)) continue
      const nextKind = k === 'headers' ? 'header' : (k === 'env' ? 'env' : recordKind)
      Object.defineProperty(out, k, {
        value: sanitizeOutputValue(value[k], k, nextKind),
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return out
  }
  return value
}

export function sanitizeDiagnosticText(raw) {
  if (typeof raw !== 'string' || raw === '') return raw
  if (/^\s*!!js(?:\s|$)/i.test(raw)) return REDACTED_JS_EXPR
  let out = replaceUrlsInText(raw)
  out = out.replace(INLINE_AUTH_SCHEME_RE, '$1 [redacted]')
  out = out.replace(INLINE_RAW_SECRET_RE, '[redacted]')
  out = out.replace(/(?:^|\s)!!js\s+[\s\S]+$/i, ` ${REDACTED_JS_EXPR}`)
  return out
}

function formatYamlErrorWithoutSource(err, kind = 'syntax error') {
  const rawCode = err && typeof err.code === 'string' && /^[A-Z0-9_]{2,64}$/.test(err.code)
    ? err.code
    : 'YAML_ERROR'
  const line = err?.linePos?.[0]?.line
  const col = err?.linePos?.[0]?.col
  const loc = Number.isInteger(line) && Number.isInteger(col) ? ` at line ${line}, column ${col}` : ''
  return `YAML ${kind} (${rawCode})${loc}`
}

function formatJsYamlErrorSafely(err) {
  const reason = typeof err?.reason === 'string' ? err.reason : ''
  let category = 'invalid YAML syntax'
  if (/duplicated mapping key/i.test(reason)) {
    category = 'duplicate mapping key'
  } else if (/cannot resolve a node with !<tag:yaml\.org,2002:js>/i.test(reason)) {
    category = `invalid "${JS_TAG_URI}" scalar expression (expression string required)`
  } else if (/unknown tag/i.test(reason)) {
    category = 'unsupported YAML tag'
  } else if (/unidentified alias/i.test(reason)) {
    category = 'unresolved YAML alias'
  } else if (/unsupported YAML version/i.test(reason)) {
    category = 'unsupported YAML version directive'
  }
  const rawLine = err?.mark?.line
  const rawCol = err?.mark?.column
  const loc = Number.isInteger(rawLine) && Number.isInteger(rawCol)
    ? ` at line ${rawLine + 1}, column ${rawCol + 1}`
    : ''
  return `YAML parse error: ${category}${loc}`
}

// ---------------------------------------------------------------------------
// Path Canonicalization, Hard `~/.dsh` Guard & Cross-Platform Identity Checks (R3-#1, R4-#8)
// ---------------------------------------------------------------------------

function stripNativeExtendedPrefix(nativePath) {
  if (/^\\\\\?\\UNC\\/i.test(nativePath)) {
    return `\\\\${nativePath.slice(8)}`
  }
  if (/^\\\\\?\\[a-zA-Z]:\\/.test(nativePath)) {
    return nativePath.slice(4)
  }
  return nativePath
}

function realpathNative(targetPath) {
  const raw = typeof realpathSync.native === 'function'
    ? realpathSync.native(targetPath)
    : realpathSync(targetPath)
  return stripNativeExtendedPrefix(raw)
}

function pathModuleFor(platform) {
  return platform === 'win32' ? win32Path : posixPath
}

function expandLeadingTildeForPlatform(rawPath, userHomeDir, platform) {
  const pathApi = pathModuleFor(platform)
  if (rawPath === '~') return userHomeDir
  if (rawPath.startsWith('~/') || (platform === 'win32' && rawPath.startsWith('~\\'))) {
    return pathApi.join(userHomeDir, rawPath.slice(2))
  }
  return rawPath
}

function stripTrailingSeparatorsForPlatform(resolvedPath, platform) {
  if (platform === 'win32') {
    if (/^[a-zA-Z]:[\\/]+$/.test(resolvedPath)) {
      return `${resolvedPath.slice(0, 2)}\\`
    }
    return resolvedPath.replace(/[\\/]+$/, '')
  }
  if (resolvedPath === '/') return '/'
  return resolvedPath.replace(/\/+$/, '')
}

function normalizePathForComparison(resolvedPath, platform) {
  const stripped = stripTrailingSeparatorsForPlatform(resolvedPath, platform)
  return platform === 'win32' || platform === 'darwin' ? stripped.toLowerCase() : stripped
}

function isSameOrSubpath(candidate, base, sep) {
  return candidate === base || candidate.startsWith(`${base}${sep}`)
}

export function isUpstreamDshPathLogical(
  candidatePath,
  userHomeDir = homedir(),
  platform = process.platform,
) {
  if (typeof candidatePath !== 'string' || candidatePath.trim() === '') {
    throw new Error('Target DSH_HOME must be a non-empty directory path.')
  }
  const pathApi = pathModuleFor(platform)
  const expanded = expandLeadingTildeForPlatform(candidatePath.trim(), userHomeDir, platform)
  const upstreamDshHome = pathApi.join(userHomeDir, '.dsh')
  const logicalCandidate = normalizePathForComparison(pathApi.resolve(expanded), platform)
  const logicalUpstream = normalizePathForComparison(pathApi.resolve(upstreamDshHome), platform)
  return isSameOrSubpath(logicalCandidate, logicalUpstream, pathApi.sep)
}

export function resolveCanonicalPath(targetPath) {
  let current = resolve(targetPath)
  const tailSegments = []
  let symlinkHops = 0

  while (true) {
    try {
      const real = realpathNative(current)
      return tailSegments.length > 0 ? join(real, ...tailSegments.reverse()) : real
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : undefined
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new Error(
          `Failed to canonicalize path "${targetPath}" (${String(code ?? 'UNKNOWN')})`,
        )
      }

      let isLink = false
      try {
        isLink = lstatSync(current).isSymbolicLink()
      } catch (lstatError) {
        const lcode = lstatError && typeof lstatError === 'object' ? lstatError.code : undefined
        if (lcode !== 'ENOENT' && lcode !== 'ENOTDIR') {
          throw new Error(
            `Failed to inspect path "${current}" (${String(lcode ?? 'UNKNOWN')})`,
          )
        }
      }

      if (isLink) {
        if (symlinkHops >= MAX_DANGLING_SYMLINK_HOPS) {
          throw new Error(`Refusing path "${targetPath}": exceeded maximum symlink hops (${MAX_DANGLING_SYMLINK_HOPS})`)
        }
        const linkTarget = readlinkSync(current)
        current = resolve(dirname(current), linkTarget)
        symlinkHops += 1
        continue
      }

      const parent = dirname(current)
      if (parent === current) {
        return tailSegments.length > 0 ? join(current, ...tailSegments.reverse()) : current
      }
      tailSegments.push(basename(current))
      current = parent
    }
  }
}

export function assertNotUpstreamDshHome(
  candidateHome,
  userHomeDir = homedir(),
  platform = process.platform,
) {
  if (typeof candidateHome !== 'string' || candidateHome.trim() === '') {
    throw new Error('Target DSH_HOME must be a non-empty directory path.')
  }
  const pathApi = pathModuleFor(platform)
  const expanded = expandLeadingTildeForPlatform(candidateHome.trim(), userHomeDir, platform)
  const upstreamDshHome = pathApi.join(userHomeDir, '.dsh')

  if (isUpstreamDshPathLogical(candidateHome, userHomeDir, platform)) {
    throw new Error(
      `Refusing to access "${candidateHome}": upstream "~/.dsh" is strictly off-limits. ` +
        `Use an isolated Apsis home (e.g. ~/.apsis or ~/.apsis-dev) via DSH_HOME or --home.`,
    )
  }

  if (platform === process.platform) {
    const logicalUpstream = normalizePathForComparison(resolve(upstreamDshHome), platform)
    const canonicalCandidate = normalizePathForComparison(resolveCanonicalPath(expanded), platform)
    const canonicalUpstream = normalizePathForComparison(resolveCanonicalPath(upstreamDshHome), platform)
    const sep = pathApi.sep
    if (
      isSameOrSubpath(canonicalCandidate, canonicalUpstream, sep) ||
      isSameOrSubpath(canonicalCandidate, logicalUpstream, sep)
    ) {
      throw new Error(
        `Refusing to access "${candidateHome}": upstream "~/.dsh" is strictly off-limits. ` +
          `Use an isolated Apsis home (e.g. ~/.apsis or ~/.apsis-dev) via DSH_HOME or --home.`,
      )
    }
  }
}

function assertExistingPathNotDangerousSymlink(targetPath, label, userHomeDir, platform) {
  if (platform !== process.platform) return
  let stat
  try {
    stat = lstatSync(targetPath)
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined
    if (code === 'ENOENT' || code === 'ENOTDIR') return
    throw new Error(`Failed to inspect ${label} "${targetPath}" (${String(code ?? 'UNKNOWN')})`)
  }
  if (stat.isSymbolicLink()) {
    const linkTarget = readlinkSync(targetPath)
    const resolvedTarget = resolve(dirname(targetPath), linkTarget)
    assertNotUpstreamDshHome(resolvedTarget, userHomeDir, platform)
    assertNotUpstreamDshHome(targetPath, userHomeDir, platform)
    if (label === 'backupPath' || label === 'lockPath' || label === 'patchPath' || label === 'homePatchPath') {
      throw new Error(
        `Refusing to access ${label} "${targetPath}": symlinks are not permitted at managed profile files.`,
      )
    }
  }
}

export function resolveTargetPaths(options = {}) {
  const rawHome = options.homeDir ?? process.env.DSH_HOME
  if (typeof rawHome !== 'string' || rawHome.trim() === '') {
    throw new Error(
      'No target DSH_HOME specified. Run inside an Apsis session (where DSH_HOME is set) or pass --home <dir> (for example ~/.apsis or ~/.apsis-dev).',
    )
  }
  const userHomeDir = options.userHomeDir ?? homedir()
  const platform = options.platform ?? process.platform
  const pathApi = pathModuleFor(platform)
  const expandedHome = expandLeadingTildeForPlatform(rawHome.trim(), userHomeDir, platform)

  assertNotUpstreamDshHome(expandedHome, userHomeDir, platform)

  const homeDir = pathApi.resolve(expandedHome)
  const homePatchPath = pathApi.join(homeDir, 'cordis.patch.yml')
  const profileDir = pathApi.join(homeDir, 'profiles', 'apsis')
  const patchPath = pathApi.join(profileDir, 'cordis.patch.yml')
  const backupPath = pathApi.join(profileDir, 'cordis.patch.yml.bak')
  const lockTargetPath = pathApi.join(profileDir, 'package.json')
  const lockPath = `${lockTargetPath}.lock`

  for (const [label, candidate] of [
    ['homeDir', homeDir],
    ['homePatchPath', homePatchPath],
    ['profileDir', profileDir],
    ['patchPath', patchPath],
    ['backupPath', backupPath],
    ['lockPath', lockPath],
  ]) {
    assertNotUpstreamDshHome(candidate, userHomeDir, platform)
    assertExistingPathNotDangerousSymlink(candidate, label, userHomeDir, platform)
  }

  return {
    homeDir,
    homePatchPath,
    profileDir,
    patchPath,
    backupPath,
    lockTargetPath,
    lockPath,
    userHomeDir,
    platform,
  }
}

function readManagedFileSafely(filePath, label, userHomeDir, platform) {
  assertNotUpstreamDshHome(filePath, userHomeDir, platform)
  let lst
  try {
    lst = lstatSync(filePath, { bigint: true })
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined
    if (code === 'ENOENT') {
      return { exists: false, text: '', rawBytes: null }
    }
    throw new Error(`Failed to stat ${label} "${filePath}" (${String(code ?? 'UNKNOWN')})`)
  }
  if (lst.isSymbolicLink()) {
    throw new Error(`Refusing to read ${label} "${filePath}": symlinks are not permitted at managed profile files.`)
  }
  if (!lst.isFile()) {
    throw new Error(`Refusing to read ${label} "${filePath}": expected a regular file.`)
  }
  if (lst.nlink > 1n) {
    throw new Error(
      `Refusing to read ${label} "${filePath}": multiply hard-linked files (nlink=${String(lst.nlink)}) are not permitted.`,
    )
  }
  if (lst.ino === 0n) {
    throw new Error(`Refusing to read ${label} "${filePath}": unable to verify file identity (ino=0).`)
  }

  const openFlags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
  const fd = openSync(filePath, openFlags)
  try {
    const fst = fstatSync(fd, { bigint: true })
    if (!fst.isFile()) {
      throw new Error(`Refusing to read ${label} "${filePath}": target changed to a non-regular file.`)
    }
    if (fst.nlink > 1n) {
      throw new Error(`Refusing to read ${label} "${filePath}": target is multiply hard-linked (nlink=${String(fst.nlink)}).`)
    }
    if (fst.ino === 0n || fst.dev !== lst.dev || fst.ino !== lst.ino) {
      throw new Error(`Refusing to read ${label} "${filePath}": file identity changed concurrently during read.`)
    }
    const rawBytes = readFileSync(fd)
    return { exists: true, text: rawBytes.toString('utf8'), rawBytes, identity: { dev: fst.dev, ino: fst.ino } }
  } finally {
    closeSync(fd)
  }
}

// ---------------------------------------------------------------------------
// Shared Profile Write Lock, Canonical Dir Pinning & Atomic PID Write (R3-#2, R4-#8, R4-#9)
// Wire-compatible with `@deepseek-ai/dsh-atomic-write`'s `withFileLock`
// ---------------------------------------------------------------------------

function isTransientWindowsRenameError(error) {
  if (process.platform !== 'win32') return false
  const code = error && typeof error === 'object' ? error.code : undefined
  return typeof code === 'string' && WINDOWS_TRANSIENT_RENAME_ERRORS.has(code)
}

async function renameAtomicWithRetry(tempPath, targetPath) {
  let delay = WINDOWS_RENAME_RETRY_INITIAL_MS
  for (let retries = 0; ; retries += 1) {
    try {
      await rename(tempPath, targetPath)
      return
    } catch (error) {
      if (!isTransientWindowsRenameError(error) || retries >= WINDOWS_RENAME_RETRY_LIMIT) {
        throw error
      }
    }
    await wait(delay)
    delay = Math.min(delay * 2, WINDOWS_RENAME_RETRY_MAX_MS)
  }
}

async function writeExclusiveAtomic(targetPath, content, encoding) {
  const dir = dirname(targetPath)
  await mkdir(dir, { recursive: true })
  const tempPath = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    if (encoding === undefined) {
      await writeFile(tempPath, content, { mode: 0o600, flag: 'wx' })
    } else {
      await writeFile(tempPath, content, { encoding, mode: 0o600, flag: 'wx' })
    }
    await renameAtomicWithRetry(tempPath, targetPath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
}

function safeUnlinkOwnedFile(filePath, expectedIdentity, expectedCanonicalDir, userHomeDir, platform, options = {}) {
  try {
    assertNotUpstreamDshHome(dirname(filePath), userHomeDir, platform)
    assertNotUpstreamDshHome(filePath, userHomeDir, platform)
    assertExistingPathNotDangerousSymlink(dirname(filePath), 'profileDir', userHomeDir, platform)
    if (!options.allowUnpinnedParentOnAbort && platform === process.platform && expectedCanonicalDir) {
      const currentCanonicalDir = normalizePathForComparison(resolveCanonicalPath(dirname(filePath)), platform)
      if (currentCanonicalDir !== expectedCanonicalDir) {
        return false
      }
    }
    const lst = lstatSync(filePath, { bigint: true })
    if (lst.isSymbolicLink() || !lst.isFile() || lst.ino === 0n) {
      return false
    }
    if (lst.dev !== expectedIdentity.dev || lst.ino !== expectedIdentity.ino) {
      return false
    }
    if (typeof expectedIdentity.content === 'string') {
      const readFlags =
        fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
      const fd = openSync(filePath, readFlags)
      try {
        const fst = fstatSync(fd, { bigint: true })
        if (!fst.isFile() || fst.dev !== expectedIdentity.dev || fst.ino !== expectedIdentity.ino) {
          return false
        }
        const actual = readFileSync(fd, 'utf8')
        if (actual !== expectedIdentity.content) {
          return false
        }
      } finally {
        closeSync(fd)
      }
    }
    unlinkSync(filePath)
    return true
  } catch {
    return false
  }
}

/**
 * R4-#9: Atomic `O_CREAT|O_EXCL` file creation that captures `bigint` `{ dev, ino }` immediately,
 * writes the FULL UTF-8 buffer in a loop verifying total bytes written, and cleans up via
 * ownership-verified unlink on ANY write/close error so empty/malformed lock or claim files never linger.
 */
export function createExclusiveFileWithIdentity(
  filePath,
  content,
  expectedCanonicalDir,
  userHomeDir = homedir(),
  platform = process.platform,
  ioHooks = {},
) {
  const openFn = ioHooks.openSync ?? openSync
  const fstatFn = ioHooks.fstatSync ?? fstatSync
  const writeFn = ioHooks.writeSync ?? writeSync
  const closeFn = ioHooks.closeSync ?? closeSync

  const flags =
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_WRONLY |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)

  const fd = openFn(filePath, flags, 0o600)
  let closed = false
  let identity = null
  try {
    const fst = fstatFn(fd, { bigint: true })
    if (!fst.isFile() || fst.ino === 0n) {
      throw new Error(`Failed to verify created lock identity at "${filePath}"`)
    }
    identity = { dev: fst.dev, ino: fst.ino }

    const buf = Buffer.from(content, 'utf8')
    let offset = 0
    while (offset < buf.length) {
      const written = writeFn(fd, buf, offset, buf.length - offset)
      if (typeof written !== 'number' || written <= 0) {
        throw new Error(`Short write while creating lock file "${filePath}"`)
      }
      offset += written
    }
    closeFn(fd)
    closed = true
    return { ...identity, content }
  } catch (error) {
    if (!closed) {
      try {
        closeFn(fd)
      } catch {
        // ignore secondary close error
      }
    }
    if (identity) {
      safeUnlinkOwnedFile(filePath, identity, expectedCanonicalDir, userHomeDir, platform, {
        allowUnpinnedParentOnAbort: true,
      })
    }
    throw error
  }
}

function lockHolderExited(record) {
  const match = /^(\d+)\r?\n$/.exec(record)
  if (!match) return false
  const pid = Number(match[1])
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined
    return code === 'ESRCH'
  }
}

function assertPinnedProfileDir(profileDir, lockPath, pinnedCanonicalDir, userHomeDir, platform) {
  assertNotUpstreamDshHome(profileDir, userHomeDir, platform)
  assertNotUpstreamDshHome(lockPath, userHomeDir, platform)
  assertExistingPathNotDangerousSymlink(profileDir, 'profileDir', userHomeDir, platform)
  assertExistingPathNotDangerousSymlink(lockPath, 'lockPath', userHomeDir, platform)
  if (platform === process.platform) {
    const current = normalizePathForComparison(resolveCanonicalPath(profileDir), platform)
    if (current !== pinnedCanonicalDir) {
      throw new Error(`Refusing lock operation: canonical profileDir "${profileDir}" changed concurrently`)
    }
  }
}

function readLockRecordSafe(lockPath, profileDir, pinnedCanonicalDir, userHomeDir, platform) {
  assertPinnedProfileDir(profileDir, lockPath, pinnedCanonicalDir, userHomeDir, platform)
  try {
    const res = readManagedFileSafely(lockPath, 'lockPath', userHomeDir, platform)
    return res.exists ? { text: res.text, identity: res.identity } : undefined
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (/off-limits|symlinks are not permitted|hard-linked|non-regular|identity|canonical profileDir/i.test(msg)) {
      throw error
    }
    return undefined
  }
}

async function isLockContention(error, lockPath) {
  const code = error && typeof error === 'object' ? error.code : undefined
  if (code === 'EEXIST') return true
  if (code !== 'EPERM') return false
  try {
    await lstat(lockPath)
    return true
  } catch {
    return false
  }
}

async function takeOverExitedLock(lockPath, profileDir, pinnedCanonicalDir, userHomeDir, platform) {
  const recInfo = readLockRecordSafe(lockPath, profileDir, pinnedCanonicalDir, userHomeDir, platform)
  if (!recInfo || !lockHolderExited(recInfo.text)) return false
  const claim = `${lockPath}.takeover-${createHash('sha256').update(recInfo.text).digest('hex').slice(0, 16)}`
  assertPinnedProfileDir(profileDir, claim, pinnedCanonicalDir, userHomeDir, platform)
  let claimIdentity
  try {
    claimIdentity = createExclusiveFileWithIdentity(claim, `${process.pid}\n`, pinnedCanonicalDir, userHomeDir, platform)
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined
    if (code === 'EEXIST' || code === 'EPERM') return false
    throw error
  }
  try {
    const recheck = readLockRecordSafe(lockPath, profileDir, pinnedCanonicalDir, userHomeDir, platform)
    if (
      !recheck ||
      recheck.text !== recInfo.text ||
      recheck.identity.dev !== recInfo.identity.dev ||
      recheck.identity.ino !== recInfo.identity.ino ||
      !lockHolderExited(recheck.text)
    ) {
      return false
    }
    return safeUnlinkOwnedFile(lockPath, recheck.identity, pinnedCanonicalDir, userHomeDir, platform)
  } finally {
    safeUnlinkOwnedFile(claim, claimIdentity, pinnedCanonicalDir, userHomeDir, platform)
  }
}

export async function withProfileWriteLock(profileDir, fn, options = {}) {
  const userHomeDir = options.userHomeDir ?? homedir()
  const platform = options.platform ?? process.platform
  const lockTargetPath = join(profileDir, 'package.json')
  const lockPath = `${lockTargetPath}.lock`

  assertNotUpstreamDshHome(profileDir, userHomeDir, platform)
  assertNotUpstreamDshHome(lockPath, userHomeDir, platform)
  assertExistingPathNotDangerousSymlink(profileDir, 'profileDir', userHomeDir, platform)
  assertExistingPathNotDangerousSymlink(lockPath, 'lockPath', userHomeDir, platform)

  await mkdir(profileDir, { recursive: true })
  // R4-#8: Pin canonical profileDir ONCE before entering the lock loop!
  const pinnedCanonicalRawDir = resolveCanonicalPath(profileDir)
  const pinnedCanonicalDir = normalizePathForComparison(pinnedCanonicalRawDir, platform)
  const pinnedLockPath = join(pinnedCanonicalRawDir, 'package.json.lock')
  const waitMs = options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS
  const deadline = Date.now() + waitMs
  let delay = LOCK_RETRY_INITIAL_MS
  let retriedUnconfirmedPermissionError = false
  let lockIdentity

  for (;;) {
    options.signal?.throwIfAborted()
    assertPinnedProfileDir(profileDir, lockPath, pinnedCanonicalDir, userHomeDir, platform)
    try {
      lockIdentity = createExclusiveFileWithIdentity(
        lockPath,
        `${process.pid}\n`,
        pinnedCanonicalDir,
        userHomeDir,
        platform,
        options.ioHooks,
      )
      // R4-#8: Re-verify pinned canonical dir IMMEDIATELY after exclusive lock creation!
      try {
        assertPinnedProfileDir(profileDir, lockPath, pinnedCanonicalDir, userHomeDir, platform)
      } catch (pinErr) {
        safeUnlinkOwnedFile(pinnedLockPath, lockIdentity, pinnedCanonicalDir, userHomeDir, platform)
        safeUnlinkOwnedFile(lockPath, lockIdentity, pinnedCanonicalDir, userHomeDir, platform, {
          allowUnpinnedParentOnAbort: true,
        })
        throw pinErr
      }
      break
    } catch (error) {
      if (!(await isLockContention(error, lockPath))) {
        const code = error && typeof error === 'object' ? error.code : undefined
        if (process.platform !== 'win32' || code !== 'EPERM' || retriedUnconfirmedPermissionError) {
          throw error
        }
        retriedUnconfirmedPermissionError = true
      } else if (await takeOverExitedLock(lockPath, profileDir, pinnedCanonicalDir, userHomeDir, platform)) {
        continue
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for profile writer lock at "${lockPath}"`)
    }
    await wait(delay, undefined, { signal: options.signal })
    delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS)
  }

  try {
    options.signal?.throwIfAborted()
    assertPinnedProfileDir(profileDir, lockPath, pinnedCanonicalDir, userHomeDir, platform)
    return await fn()
  } finally {
    if (lockIdentity) {
      if (!safeUnlinkOwnedFile(pinnedLockPath, lockIdentity, pinnedCanonicalDir, userHomeDir, platform)) {
        safeUnlinkOwnedFile(lockPath, lockIdentity, pinnedCanonicalDir, userHomeDir, platform)
      }
    }
  }
}

async function writePatchWithAtomicBackup(paths, nextText, rawOriginalBytes) {
  for (const [label, candidate] of [
    ['homeDir', paths.homeDir],
    ['profileDir', paths.profileDir],
    ['patchPath', paths.patchPath],
    ['backupPath', paths.backupPath],
  ]) {
    assertNotUpstreamDshHome(candidate, paths.userHomeDir, paths.platform)
    assertExistingPathNotDangerousSymlink(candidate, label, paths.userHomeDir, paths.platform)
  }

  const pinnedRawProfileDir = resolveCanonicalPath(paths.profileDir)
  const pinnedNormProfileDir = normalizePathForComparison(pinnedRawProfileDir, paths.platform)
  const pinnedBackupPath = join(pinnedRawProfileDir, basename(paths.backupPath))
  const pinnedPatchPath = join(pinnedRawProfileDir, basename(paths.patchPath))
  assertNotUpstreamDshHome(pinnedBackupPath, paths.userHomeDir, paths.platform)
  assertNotUpstreamDshHome(pinnedPatchPath, paths.userHomeDir, paths.platform)

  if (rawOriginalBytes !== null) {
    await writeExclusiveAtomic(pinnedBackupPath, rawOriginalBytes)
    const afterBackupDir = normalizePathForComparison(
      resolveCanonicalPath(paths.profileDir),
      paths.platform,
    )
    if (afterBackupDir !== pinnedNormProfileDir) {
      throw new Error(
        `Refusing patch write: canonical profileDir "${paths.profileDir}" changed after backup`,
      )
    }
  }
  await writeExclusiveAtomic(pinnedPatchPath, nextText, 'utf8')
}

// ---------------------------------------------------------------------------
// Failsafe YAML AST + Exact `js-yaml` `ENTRY_LIST_SCHEMA` Engine (R3-#5-#8, R4-#6, R4-#7, R4-#16)
// ---------------------------------------------------------------------------

const YAML_COERCIBLE_KEYWORD_RE = /^(?:true|false|yes|no|on|off|y|n|null|~|[+-]?\.(?:inf|nan))$/i
const YAML_COERCIBLE_NUMBER_RE = /^(?:[+-]?0b[01_]+|[+-]?0o[0-7_]+|[+-]?0x[0-9a-f_]+|[+-]?0[0-7_]+|[+-]?(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?|[+-]?\d[\d_]*(?::[0-5]?\d)+(?:\.\d*)?)$/i
const YAML_DATE_RE = /^\d{4}-\d{1,2}-\d{1,2}(?:[Tt\s].*)?$/
const YAML_INDICATOR_START_RE = /^[:#&*!|>'"%@`[\]{},?-]/

export function needsExplicitStringQuoting(value) {
  if (typeof value !== 'string') return false
  if (value === '') return true
  if (value !== value.trim()) return true
  if (YAML_COERCIBLE_KEYWORD_RE.test(value)) return true
  if (YAML_COERCIBLE_NUMBER_RE.test(value)) return true
  if (YAML_DATE_RE.test(value)) return true
  if (YAML_INDICATOR_START_RE.test(value)) return true
  if (/[\r\n\t\0]/.test(value) || value.includes(': ') || value.includes(' #') || value.endsWith(':')) {
    return true
  }
  return false
}

export function createPlainScalar(value) {
  if (typeof value === 'boolean') {
    const scalar = new Scalar(value ? 'true' : 'false')
    scalar.tag = undefined
    scalar.type = Scalar.PLAIN
    return scalar
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Non-finite numbers cannot be written to cordis.patch.yml')
    }
    const scalar = new Scalar(String(value))
    scalar.tag = undefined
    scalar.type = Scalar.PLAIN
    return scalar
  }
  if (value === null) {
    const scalar = new Scalar('null')
    scalar.tag = undefined
    scalar.type = Scalar.PLAIN
    return scalar
  }
  const str = String(value)
  const scalar = new Scalar(str)
  scalar.tag = undefined
  if (needsExplicitStringQuoting(str)) {
    scalar.type = Scalar.QUOTE_DOUBLE
  }
  return scalar
}

function isJsTaggedScalar(node) {
  return isScalar(node) && node.tag === JS_TAG_URI
}

function evalJsonSchemaPlainScalar(raw) {
  if (raw === null || raw === '') return null
  for (const type of jsYaml.JSON_SCHEMA.implicit) {
    if (type.resolve(raw)) {
      return type.construct(raw)
    }
  }
  return raw
}

function evalFailsafeScalar(node) {
  if (!isScalar(node)) return node
  if (isJsTaggedScalar(node)) return makeJsTagMarker(node.value)
  if (node.type === Scalar.PLAIN) {
    const raw = node.value === null || node.value === undefined ? '' : String(node.value)
    return evalJsonSchemaPlainScalar(raw)
  }
  return node.value === null || node.value === undefined ? '' : String(node.value)
}

function normalizedMapKeyString(keyNode) {
  if (!isScalar(keyNode) || isAlias(keyNode) || keyNode.tag !== undefined) return undefined
  return String(evalFailsafeScalar(keyNode))
}

export function parsePatchDocument(rawText) {
  const source = rawText === undefined || rawText === null ? '' : String(rawText)
  const doc = parseDocument(source, {
    schema: 'failsafe',
    version: '1.2',
    customTags: [JS_CUSTOM_TAG],
    keepSourceTokens: true,
    uniqueKeys: false,
  })
  if (doc.errors.length > 0) {
    throw new Error(`YAML syntax error in cordis.patch.yml: ${formatYamlErrorWithoutSource(doc.errors[0])}`)
  }
  if (doc.directives?.yaml?.explicit && doc.directives.yaml.version !== '1.2') {
    throw new Error('YAML parse error: unsupported YAML version directive (only YAML 1.2 is permitted)')
  }
  return doc
}

function scanDocumentAstHygiene(doc) {
  const errors = []

  for (const warn of doc.warnings) {
    errors.push(formatYamlErrorWithoutSource(warn, 'warning'))
  }

  const walk = (node, pathLabel) => {
    if (node === null || node === undefined) return
    if (isAlias(node)) {
      errors.push(`${pathLabel}: YAML alias nodes are not permitted in managed cordis.patch.yml files`)
      return
    }
    if (node.tag !== undefined && node.tag !== JS_TAG_URI) {
      errors.push(`${pathLabel}: unsupported YAML tag (only untagged YAML nodes and !!js scalars are allowed)`)
    }
    if (node.tag === JS_TAG_URI) {
      if (!isScalar(node)) {
        errors.push(`${pathLabel}: tag "${JS_TAG_URI}" is only allowed on YAML scalars`)
      } else if (node.type === Scalar.PLAIN && (node.value === null || node.value === undefined || String(node.value) === '')) {
        errors.push(`${pathLabel}: empty "${JS_TAG_URI}" tag without an expression string is not permitted`)
      }
    }
    if (isSeq(node)) {
      node.items.forEach((item, idx) => walk(item, `${pathLabel}[${idx}]`))
      return
    }
    if (isMap(node)) {
      const seenKeys = new Set()
      for (let i = 0; i < node.items.length; i += 1) {
        const pair = node.items[i]
        const keyNode = pair.key
        if (!isScalar(keyNode) || isAlias(keyNode) || keyNode.tag !== undefined) {
          errors.push(`${pathLabel}[key ${i}]: non-scalar, aliased, or tagged mapping keys are not permitted`)
          walk(pair.value, `${pathLabel}.<invalid-key-${i}>`)
          continue
        }
        const rawKey = String(evalFailsafeScalar(keyNode))
        if (rawKey === '<<') {
          errors.push(`${pathLabel}: YAML merge key "<<" is not permitted`)
        }
        if (isForbiddenObjectKey(rawKey)) {
          errors.push(`${pathLabel}: forbidden YAML mapping key "${rawKey.trim()}" is not allowed`)
        }
        if (seenKeys.has(rawKey)) {
          errors.push(`${pathLabel}: duplicate mapping key "${rawKey}"`)
        } else {
          seenKeys.add(rawKey)
        }
        walk(pair.value, `${pathLabel}.${rawKey}`)
      }
    }
  }

  walk(doc.contents, 'cordis.patch.yml')
  return { errors }
}

/**
 * R4-#6: Match installed `dsh-app-boot` `loadOptionalPatches` (`patch.insert?.forEach(...)`):
 * ONLY `undefined`, `null`, or `Array` survive; `false`, `0`, `""`, string, object, or `!!js` throw in DSH!
 */
function classifyPatchRowInsert(rowObj, rowLabel) {
  if (!isPlainRecord(rowObj)) {
    return { kind: 'invalid', error: `${rowLabel} must be a YAML mapping.` }
  }
  if (!hasOwn(rowObj, 'insert') || rowObj.insert === undefined || rowObj.insert === null) {
    return { kind: 'override' }
  }
  const ins = rowObj.insert
  if (isJsTagMarker(ins)) {
    return { kind: 'invalid', error: `${rowLabel}: dynamic "insert" field is not supported.` }
  }
  if (!Array.isArray(ins)) {
    return {
      kind: 'invalid',
      error: `${rowLabel}.insert must be null or a YAML sequence (dsh-app-boot rejects non-array insert value of type ${typeof ins}).`,
    }
  }
  return { kind: 'insert', items: ins }
}

function parsePatchWithRuntime(rawText, options = {}) {
  const source = rawText === undefined || rawText === null ? '' : String(rawText)
  const doc = parsePatchDocument(source)

  let rawRuntime
  try {
    rawRuntime = jsYaml.load(source, { schema: ENTRY_LIST_SCHEMA })
  } catch (err) {
    throw new Error(formatJsYamlErrorSafely(err))
  }

  const { errors } = scanDocumentAstHygiene(doc)
  if (errors.length > 0) {
    throw new Error(errors[0])
  }

  if (options.requireSequence !== false) {
    if (!Array.isArray(rawRuntime) || !isSeq(doc.contents) || isAlias(doc.contents)) {
      throw new Error('Top-level cordis.patch.yml document must be a YAML sequence (use `[]` for an empty patch file).')
    }
  }

  const runtime = cloneRuntimeValueNullProto(rawRuntime)

  // R4-#6: Enforce non-null, non-array `insert` preflight rejection on mutations & reads.
  if (Array.isArray(runtime) && options.allowInvalidRowInsert !== true) {
    for (let i = 0; i < runtime.length; i += 1) {
      const cls = classifyPatchRowInsert(runtime[i], `Row [${i}]`)
      if (cls.kind === 'invalid') {
        throw new Error(cls.error)
      }
    }
  }

  return { doc, runtime }
}

function assertSubtreeContainsNoJsTag(node, pathLabel) {
  if (node === null || node === undefined) return
  if (isAlias(node)) {
    throw new Error(`Refusing to mutate YAML alias node at "${pathLabel}"`)
  }
  if (node.tag !== undefined) {
    throw new Error(`Refusing to mutate tagged YAML node (${node.tag === JS_TAG_URI ? JS_TAG_URI : 'custom-tag'}) at "${pathLabel}"`)
  }
  if (isSeq(node)) {
    node.items.forEach((item, idx) => assertSubtreeContainsNoJsTag(item, `${pathLabel}[${idx}]`))
  } else if (isMap(node)) {
    for (const pair of node.items) {
      assertSubtreeContainsNoJsTag(pair.key, pathLabel)
      assertSubtreeContainsNoJsTag(pair.value, `${pathLabel}.${normalizedMapKeyString(pair.key) ?? '<key>'}`)
    }
  }
}

function assertMutableNodeSafe(node, pathLabel, options = {}) {
  if (node === null || node === undefined) return
  if (isAlias(node)) {
    throw new Error(`Refusing to mutate YAML alias node at "${pathLabel}"`)
  }
  if (!options.allowTagged && node.tag !== undefined) {
    throw new Error(`Refusing to mutate tagged YAML node (${node.tag === JS_TAG_URI ? JS_TAG_URI : 'custom-tag'}) at "${pathLabel}"`)
  }
}

function findPairByNormalizedKey(map, targetKey) {
  if (!isMap(map) || isAlias(map)) return null
  for (let i = 0; i < map.items.length; i += 1) {
    const pair = map.items[i]
    const norm = normalizedMapKeyString(pair.key)
    if (norm === targetKey) {
      return { index: i, pair }
    }
  }
  return null
}

function hasNormalizedKey(map, targetKey) {
  return findPairByNormalizedKey(map, targetKey) !== null
}

function getNodeByNormalizedKey(map, targetKey) {
  const hit = findPairByNormalizedKey(map, targetKey)
  return hit ? hit.pair.value : undefined
}

function deleteByNormalizedKey(map, targetKey, pathLabel, options = {}) {
  assertMutableNodeSafe(map, pathLabel)
  const hit = findPairByNormalizedKey(map, targetKey)
  if (!hit) return false
  if (options.allowTaggedSubtree) {
    assertMutableNodeSafe(hit.pair.value, `${pathLabel}.${targetKey}`, { allowTagged: true })
  } else {
    assertSubtreeContainsNoJsTag(hit.pair.value, `${pathLabel}.${targetKey}`)
  }
  map.items.splice(hit.index, 1)
  return true
}

function setPlainScalar(map, key, value, pathLabel, options = {}) {
  if (isForbiddenObjectKey(key)) {
    throw new Error(`${pathLabel}: forbidden key "${String(key)}" is not allowed`)
  }
  assertMutableNodeSafe(map, pathLabel)
  const nextScalar = createPlainScalar(value)
  const hit = findPairByNormalizedKey(map, key)
  if (hit) {
    const existingVal = hit.pair.value
    if (options.allowReplaceTagged) {
      assertMutableNodeSafe(existingVal, `${pathLabel}.${key}`, { allowTagged: true })
    } else {
      assertSubtreeContainsNoJsTag(existingVal, `${pathLabel}.${key}`)
    }
    if (existingVal && typeof existingVal === 'object') {
      if (existingVal.comment !== undefined) nextScalar.comment = existingVal.comment
      if (existingVal.commentBefore !== undefined) nextScalar.commentBefore = existingVal.commentBefore
      if (existingVal.spaceBefore !== undefined) nextScalar.spaceBefore = existingVal.spaceBefore
    }
    if (needsExplicitStringQuoting(key) && hit.pair.key.type !== Scalar.QUOTE_DOUBLE && hit.pair.key.type !== Scalar.QUOTE_SINGLE) {
      const quotedKey = createPlainScalar(key)
      if (hit.pair.key.commentBefore !== undefined) quotedKey.commentBefore = hit.pair.key.commentBefore
      if (hit.pair.key.spaceBefore !== undefined) quotedKey.spaceBefore = hit.pair.key.spaceBefore
      hit.pair.key = quotedKey
    }
    hit.pair.value = nextScalar
    return
  }
  map.items.push(new Pair(createPlainScalar(key), nextScalar))
}

/**
 * R4-#16: Preserve inline YAML comments (`existingVal.comment`) in addition to `commentBefore`/`spaceBefore`,
 * and keep flow style on simple scalar sequences when an inline comment was attached to the flow sequence.
 */
function setPlainNode(map, key, nextNode, pathLabel, options = {}) {
  if (isForbiddenObjectKey(key)) {
    throw new Error(`${pathLabel}: forbidden key "${String(key)}" is not allowed`)
  }
  assertMutableNodeSafe(map, pathLabel)
  const hit = findPairByNormalizedKey(map, key)
  if (hit) {
    const existingVal = hit.pair.value
    if (options.allowReplaceTagged) {
      assertMutableNodeSafe(existingVal, `${pathLabel}.${key}`, { allowTagged: true })
    } else {
      assertSubtreeContainsNoJsTag(existingVal, `${pathLabel}.${key}`)
    }
    if (existingVal && typeof existingVal === 'object') {
      if (existingVal.comment !== undefined && nextNode.comment === undefined) {
        nextNode.comment = existingVal.comment
      }
      if (existingVal.commentBefore !== undefined && nextNode.commentBefore === undefined) {
        nextNode.commentBefore = existingVal.commentBefore
      }
      if (existingVal.spaceBefore !== undefined && nextNode.spaceBefore === undefined) {
        nextNode.spaceBefore = existingVal.spaceBefore
      }
      if (
        isSeq(existingVal) &&
        existingVal.flow === true &&
        isSeq(nextNode) &&
        nextNode.items.every(item => isScalar(item))
      ) {
        nextNode.flow = true
      }
    }
    if (needsExplicitStringQuoting(key) && hit.pair.key.type !== Scalar.QUOTE_DOUBLE && hit.pair.key.type !== Scalar.QUOTE_SINGLE) {
      const quotedKey = createPlainScalar(key)
      if (hit.pair.key.commentBefore !== undefined) quotedKey.commentBefore = hit.pair.key.commentBefore
      if (hit.pair.key.spaceBefore !== undefined) quotedKey.spaceBefore = hit.pair.key.spaceBefore
      hit.pair.key = quotedKey
    }
    hit.pair.value = nextNode
    return
  }
  map.items.push(new Pair(createPlainScalar(key), nextNode))
}

function createSafeYamlNode(value) {
  if (isJsTagMarker(value)) {
    const scalar = new Scalar(value.expr)
    scalar.tag = JS_TAG_URI
    return scalar
  }
  if (Array.isArray(value)) {
    const seq = new YAMLSeq()
    seq.flow = false
    for (const item of value) {
      seq.add(createSafeYamlNode(item))
    }
    return seq
  }
  if (isPlainRecord(value)) {
    assertNoForbiddenOwnKeys(value, 'yaml')
    const map = new YAMLMap()
    map.flow = false
    for (const key of Object.keys(value)) {
      if (isForbiddenObjectKey(key)) {
        throw new Error(`Forbidden YAML key "${key}" is not allowed`)
      }
      map.items.push(new Pair(createPlainScalar(key), createSafeYamlNode(value[key])))
    }
    return map
  }
  return createPlainScalar(value)
}

function ensureTopLevelSeqForWrite(doc, exists) {
  if (!exists) {
    const seq = new YAMLSeq()
    seq.flow = false
    doc.contents = seq
    return seq
  }
  if (!isSeq(doc.contents) || isAlias(doc.contents)) {
    throw new Error('Top-level cordis.patch.yml document must be a YAML sequence (use `[]` for an empty patch file).')
  }
  assertMutableNodeSafe(doc.contents, 'cordis.patch.yml')
  doc.contents.flow = false
  return doc.contents
}

function ensureMapChild(parentMap, key, pathLabel) {
  assertMutableNodeSafe(parentMap, pathLabel)
  if (!isMap(parentMap)) {
    throw new Error(`Refusing to mutate non-mapping node at "${pathLabel}"`)
  }
  const hit = findPairByNormalizedKey(parentMap, key)
  if (!hit) {
    const created = new YAMLMap()
    created.flow = false
    parentMap.items.push(new Pair(createPlainScalar(key), created))
    return created
  }
  const existing = hit.pair.value
  assertMutableNodeSafe(existing, pathLabel)
  if (isMap(existing)) {
    existing.flow = false
    return existing
  }
  throw new Error(`Refusing to overwrite non-mapping or dynamic YAML node at "${pathLabel}"`)
}

function nodeToJsSafe(node) {
  if (node === undefined || node === null) return undefined
  if (isAlias(node)) {
    throw new Error('YAML alias nodes are not permitted in managed cordis.patch.yml files')
  }
  if (isScalar(node)) {
    return evalFailsafeScalar(node)
  }
  if (isSeq(node)) return node.items.map(item => nodeToJsSafe(item))
  if (isMap(node)) {
    const out = createNullProto()
    for (const pair of node.items) {
      const k = normalizedMapKeyString(pair.key)
      if (k === undefined) {
        throw new Error('Non-scalar or invalid mapping key in managed configuration section')
      }
      setSafeProp(out, k, nodeToJsSafe(pair.value), 'yaml')
    }
    return out
  }
  return node
}

function formatDocumentOutput(doc) {
  const text = String(doc)
  if (text === '' || text.endsWith('\n')) return text
  return `${text}\n`
}

/**
 * R4-#7: Full-document reparsed runtime verification & folded-scalar auto-repair.
 * Compares the ENTIRE `beforeRuntime` vs `afterRuntime` (parsed by exact `js-yaml` `ENTRY_LIST_SCHEMA`),
 * exempting ONLY explicitly intended modified paths. If `yaml`'s serializer subtly reformatted an untouched
 * folded block scalar (e.g. `"first\n  a\n  \nb"`), converts that untouched AST scalar to `Scalar.QUOTE_DOUBLE`
 * (preserving its exact `beforeRuntime` value & comments) and re-verifies once; if ANY unintended runtime
 * delta remains, fails closed and refuses to write.
 */
function diffAndRepairUntouchedNodes(beforeVal, afterVal, astNode, pathSegs, isExempt) {
  if (isExempt(pathSegs)) {
    return { repaired: 0, unrepairable: [] }
  }
  if (strictRuntimeEqual(beforeVal, afterVal)) {
    return { repaired: 0, unrepairable: [] }
  }

  // Leaf string mismatch on an untouched untagged AST scalar -> repair via QUOTE_DOUBLE!
  if (
    typeof beforeVal === 'string' &&
    isScalar(astNode) &&
    astNode.tag === undefined &&
    !isAlias(astNode)
  ) {
    astNode.value = beforeVal
    astNode.type = Scalar.QUOTE_DOUBLE
    return { repaired: 1, unrepairable: [] }
  }

  if (Array.isArray(beforeVal) && Array.isArray(afterVal) && beforeVal.length === afterVal.length && isSeq(astNode) && astNode.items.length === beforeVal.length) {
    let repaired = 0
    const unrepairable = []
    for (let i = 0; i < beforeVal.length; i += 1) {
      const sub = diffAndRepairUntouchedNodes(beforeVal[i], afterVal[i], astNode.items[i], [...pathSegs, i], isExempt)
      repaired += sub.repaired
      unrepairable.push(...sub.unrepairable)
    }
    return { repaired, unrepairable }
  }

  if (isPlainRecord(beforeVal) && isPlainRecord(afterVal) && isMap(astNode)) {
    const allKeys = new Set([...Object.keys(beforeVal), ...Object.keys(afterVal)])
    let repaired = 0
    const unrepairable = []
    for (const k of allKeys) {
      const nextSegs = [...pathSegs, k]
      if (isExempt(nextSegs)) continue
      const inBefore = hasOwn(beforeVal, k)
      const inAfter = hasOwn(afterVal, k)
      if (!inBefore || !inAfter) {
        unrepairable.push(nextSegs.join('.'))
        continue
      }
      const pairHit = findPairByNormalizedKey(astNode, k)
      const sub = diffAndRepairUntouchedNodes(beforeVal[k], afterVal[k], pairHit?.pair?.value, nextSegs, isExempt)
      repaired += sub.repaired
      unrepairable.push(...sub.unrepairable)
    }
    return { repaired, unrepairable }
  }

  return { repaired: 0, unrepairable: [pathSegs.join('.') || '<root>'] }
}

function finalizeAndVerifyDocument(doc, beforeRuntime, options = {}) {
  const isExempt = options.isExempt ?? (() => false)
  const postVerify = options.postVerify
  const mapBeforeRowIndex = options.mapBeforeRowIndex ?? (i => i)

  const runCheck = (targetDoc, allowRepair) => {
    const nextText = formatDocumentOutput(targetDoc)
    const parsed = parsePatchWithRuntime(nextText, { requireSequence: true })
    if (Array.isArray(beforeRuntime)) {
      let totalRepaired = 0
      const allUnrepairable = []
      for (let i = 0; i < beforeRuntime.length; i += 1) {
        const mappedAfterIdx = mapBeforeRowIndex(i)
        if (mappedAfterIdx === null) continue
        if (isExempt([i])) continue
        if (mappedAfterIdx < 0 || mappedAfterIdx >= parsed.runtime.length) {
          allUnrepairable.push(`row[${i}]`)
          continue
        }
        const astRow = isSeq(targetDoc.contents) ? targetDoc.contents.items[mappedAfterIdx] : undefined
        const diff = diffAndRepairUntouchedNodes(
          beforeRuntime[i],
          parsed.runtime[mappedAfterIdx],
          astRow,
          [i],
          isExempt,
        )
        totalRepaired += diff.repaired
        allUnrepairable.push(...diff.unrepairable)
      }
      if (allUnrepairable.length > 0) {
        throw new Error(`Post-serialize verification failed: unintended runtime delta at "${allUnrepairable[0]}"`)
      }
      if (totalRepaired > 0) {
        if (!allowRepair) {
          throw new Error('Post-serialize verification failed: untouched scalar delta persisted after quoting repair')
        }
        return runCheck(targetDoc, false)
      }
    }
    if (typeof postVerify === 'function') {
      postVerify(parsed.runtime, parsed.doc)
    }
    return { nextText, runtime: parsed.runtime, doc: parsed.doc }
  }

  return runCheck(doc, true)
}

// ---------------------------------------------------------------------------
// Exact `dsh-app-boot` Tree Composition Engine (R4-#1, R4-#2, R4-#3, R4-#6, R4-#10, R4-#11)
// ---------------------------------------------------------------------------

/**
 * Composes layers (`[profile, home]`) into a live root entry tree mirroring `dsh-app-boot` `applyPatches`:
 * - Tracks duplicate inserted IDs (R4-#3).
 * - Synthesizes virtual base group containers for targeted `- id: <externalGroup>, insert: [...]` rows so
 *   group-scoped ACP providers/tools and later overrides compose accurately (R4-#1).
 * - Rebuilds reachable descendants from the FINAL composed root tree, accurately propagating inherited `disabled`!
 */
function composePatchLayers(layers) {
  const rootEntries = []
  const entryMap = new Map() // id -> live entry object
  const entryMeta = new WeakMap() // live entry object -> { layer, rowIndex, insertIndex, id, overrideRefs, virtualBaseGroup? }
  const allInsertedInstances = [] // every inserted instance ever created (for duplicate-ID detection)
  const insertedIdCounts = new Map() // id -> Array<meta>
  const standaloneOverridesById = new Map()
  const rowErrors = []

  const indexTreeEntries = (list, metaBase, isOriginalInsert) => {
    for (let j = 0; j < list.length; j += 1) {
      const entry = list[j]
      if (!isPlainRecord(entry)) {
        rowErrors.push(`${metaBase.rowLabel}.insert[${j}] must be a YAML mapping.`)
        continue
      }
      const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : undefined
      const meta = {
        layer: metaBase.layer,
        rowIndex: metaBase.rowIndex,
        insertIndex: j,
        rowLabel: metaBase.rowLabel,
        id,
        overrideRefs: [],
        originKind: isOriginalInsert ? 'insert' : 'group-config-override',
      }
      entryMeta.set(entry, meta)
      allInsertedInstances.push({ entry, meta })
      if (id) {
        entryMap.set(id, entry)
        const arr = insertedIdCounts.get(id) ?? []
        arr.push(meta)
        insertedIdCounts.set(id, arr)
      }
      if (entry.group && Array.isArray(entry.config)) {
        indexTreeEntries(entry.config, metaBase, isOriginalInsert)
      }
    }
  }

  for (const { layer, rows } of layers) {
    if (!Array.isArray(rows)) continue
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]
      const rowLabel = layer === 'home' ? `$DSH_HOME/cordis.patch.yml[${i}]` : `Row [${i}]`
      const cls = classifyPatchRowInsert(row, rowLabel)
      if (cls.kind === 'invalid') {
        rowErrors.push(cls.error)
        continue
      }
      if (cls.kind === 'insert') {
        if (hasOwn(row, 'id') && isJsTagMarker(row.id)) {
          rowErrors.push(`${rowLabel}: dynamic "id" field on insert block is not supported.`)
          continue
        }
        const clone = cloneRuntimeValueNullProto(cls.items)
        const targetId = typeof row.id === 'string' && row.id.length > 0 ? row.id : undefined
        if (targetId) {
          let targetGroup = entryMap.get(targetId)
          if (!targetGroup) {
            // Synthesize virtual active base group container (e.g. `delegation` from `@apsis-ai/bundle-app`)
            targetGroup = createNullProto()
            setSafeProp(targetGroup, 'id', targetId, 'compose')
            setSafeProp(targetGroup, 'group', true, 'compose')
            setSafeProp(targetGroup, 'config', [], 'compose')
            entryMeta.set(targetGroup, {
              layer,
              rowIndex: i,
              insertIndex: -1,
              rowLabel,
              id: targetId,
              overrideRefs: [],
              virtualBaseGroup: true,
            })
            rootEntries.push(targetGroup)
            entryMap.set(targetId, targetGroup)
          }
          if (targetGroup.group) {
            if (!Array.isArray(targetGroup.config)) {
              setSafeProp(targetGroup, 'config', [], 'compose')
            }
            targetGroup.config.push(...clone)
            indexTreeEntries(clone, { layer, rowIndex: i, rowLabel }, true)
          }
        } else {
          rootEntries.push(...clone)
          indexTreeEntries(clone, { layer, rowIndex: i, rowLabel }, true)
        }
        continue
      }

      // Override row
      if (hasOwn(row, 'id') && (isJsTagMarker(row.id) || (row.id !== undefined && row.id !== null && typeof row.id !== 'string'))) {
        rowErrors.push(`${rowLabel}: ambiguous or dynamic "id" field.`)
        continue
      }
      const id = typeof row.id === 'string' && row.id.length > 0 ? row.id : undefined
      if (!id) continue

      if (hasOwn(row, 'name') && isJsTagMarker(row.name)) {
        rowErrors.push(`${rowLabel}: ambiguous or dynamic "name" field on id "${id}".`)
        continue
      }

      const list = standaloneOverridesById.get(id) ?? []
      list.push({ layer, rowIndex: i, row, rowLabel })
      standaloneOverridesById.set(id, list)

      const target = entryMap.get(id)
      if (!target) continue

      if (hasOwn(row, 'name') && row.name && row.name !== target.name) {
        continue
      }
      const meta = entryMeta.get(target)
      if (meta) {
        meta.overrideRefs.push({ layer, rowIndex: i, rowLabel })
      }
      for (const key of Object.keys(row)) {
        if (key === 'id' || key === 'insert' || key === 'name') continue
        const clonedVal = cloneRuntimeValueNullProto(row[key])
        setSafeProp(target, key, clonedVal, 'compose')
        if (key === 'config' && target.group && Array.isArray(clonedVal)) {
          // R4-#1: Group config replaced -> re-index newly introduced children into entryMap!
          indexTreeEntries(clonedVal, { layer, rowIndex: i, rowLabel }, false)
        }
      }
    }
  }

  // R4-#1: Final reachable tree walk from `rootEntries` propagating inherited `disabled` state!
  const reachableEntries = []
  const reachableById = new Map()
  const walkReachable = (list, scope, parentGroupId, inheritedDisabled) => {
    for (let idx = 0; idx < list.length; idx += 1) {
      const entry = list[idx]
      if (!isPlainRecord(entry)) continue
      const meta = entryMeta.get(entry) ?? {
        layer: 'profile',
        rowIndex: -1,
        insertIndex: idx,
        rowLabel: '<unknown>',
        id: typeof entry.id === 'string' ? entry.id : undefined,
        overrideRefs: [],
      }
      const effectiveDisabled = inheritedDisabled || Boolean(entry.disabled)
      if (!meta.virtualBaseGroup) {
        const rec = {
          layer: meta.layer,
          rowIndex: meta.rowIndex,
          insertIndex: meta.insertIndex,
          rowLabel: meta.rowLabel,
          scope,
          parentGroupId,
          id: typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : undefined,
          effective: entry,
          overrideRefs: meta.overrideRefs,
          disabled: effectiveDisabled,
          active: !effectiveDisabled,
          originKind: meta.originKind,
        }
        reachableEntries.push(rec)
        if (rec.id) {
          reachableById.set(rec.id, rec)
        }
      }
      if (entry.group && Array.isArray(entry.config)) {
        walkReachable(entry.config, 'group', entry.id ?? parentGroupId, effectiveDisabled)
      }
    }
  }
  walkReachable(rootEntries, 'root', null, false)

  const duplicateIds = new Map()
  for (const [id, metas] of insertedIdCounts.entries()) {
    if (metas.length > 1) {
      duplicateIds.set(id, metas)
    }
  }

  return {
    rootEntries,
    insertedEntries: reachableEntries,
    entryById: reachableById,
    standaloneOverridesById,
    duplicateIds,
    allInsertedInstances,
    rowErrors,
  }
}

function loadHomePatchLayer(paths, options = {}) {
  const read = readManagedFileSafely(paths.homePatchPath, 'homePatchPath', paths.userHomeDir, paths.platform)
  if (!read.exists) {
    return { exists: false, runtime: [], path: paths.homePatchPath }
  }
  const parsed = parsePatchWithRuntime(read.text, {
    requireSequence: true,
    allowInvalidRowInsert: options.allowInvalidRowInsert,
  })
  return { exists: true, runtime: parsed.runtime, doc: parsed.doc, path: paths.homePatchPath }
}

function findHomeOverridesForId(homeRuntime, targetId, expectedPackageName) {
  const hits = []
  for (let i = 0; i < homeRuntime.length; i += 1) {
    const row = homeRuntime[i]
    if (!isPlainRecord(row)) continue
    const cls = classifyPatchRowInsert(row, `$DSH_HOME/cordis.patch.yml[${i}]`)
    if (cls.kind === 'insert') {
      const scanItems = (items) => {
        for (const item of items) {
          if (!isPlainRecord(item)) continue
          if (item.id === targetId) {
            hits.push({ index: i, reason: `inserts id "${targetId}"` })
          }
          if (item.group && Array.isArray(item.config)) scanItems(item.config)
        }
      }
      scanItems(cls.items)
      continue
    }
    if (cls.kind !== 'override') continue
    if (isJsTagMarker(row.id) || (row.id === targetId && isJsTagMarker(row.name))) {
      hits.push({ index: i, reason: `has dynamic id/name affecting "${targetId}"` })
      continue
    }
    if (row.id !== targetId) continue
    if (hasOwn(row, 'name') && row.name && row.name !== expectedPackageName) continue
    hits.push({ index: i, reason: `overrides id "${targetId}"` })
  }
  return hits
}

function assertNoHomeOverrideForManagedId(paths, targetId, expectedPackageName) {
  const homeLayer = loadHomePatchLayer(paths)
  if (!homeLayer.exists) return
  const hits = findHomeOverridesForId(homeLayer.runtime, targetId, expectedPackageName)
  if (hits.length > 0) {
    throw new Error(
      `Refusing to mutate "${targetId}" in "${paths.patchPath}": home-level "${paths.homePatchPath}" ${hits[0].reason} at row [${hits[0].index}] and takes precedence over the profile patch.`,
    )
  }
}

function findApplicableIdRows(seq, runtimeRows, targetId, expectedPackageName) {
  const applicableRows = []
  const configRows = []
  const mismatchedNameRows = []
  const ambiguousRows = []

  for (let i = 0; i < seq.items.length; i += 1) {
    const item = seq.items[i]
    const rt = runtimeRows[i]
    if (!isMap(item) || !isPlainRecord(rt)) continue

    const insCls = classifyPatchRowInsert(rt, `Row [${i}]`)
    if (insCls.kind === 'insert') continue
    if (insCls.kind === 'invalid') {
      ambiguousRows.push({ index: i, reason: insCls.error })
      continue
    }

    if (hasOwn(rt, 'id') && (isJsTagMarker(rt.id) || (rt.id !== undefined && rt.id !== null && typeof rt.id !== 'string'))) {
      ambiguousRows.push({ index: i, reason: 'dynamic or non-string "id" field' })
      continue
    }
    if (rt.id !== targetId) continue

    if (hasOwn(rt, 'name')) {
      if (isJsTagMarker(rt.name)) {
        ambiguousRows.push({ index: i, reason: `dynamic "name" field on id "${targetId}"` })
        continue
      }
      if (rt.name && rt.name !== expectedPackageName) {
        mismatchedNameRows.push({ index: i, node: item, name: String(rt.name) })
        continue
      }
    }

    const entry = { index: i, node: item, runtime: rt }
    applicableRows.push(entry)
    if (hasOwn(rt, 'config') || hasNormalizedKey(item, 'config')) {
      configRows.push(entry)
    }
  }

  return { applicableRows, configRows, mismatchedNameRows, ambiguousRows }
}

function classifyInsertBlocksAst(seq, runtimeRows) {
  const rootBlocks = []
  const targetedBlocks = []
  for (let i = 0; i < seq.items.length; i += 1) {
    const item = seq.items[i]
    const rt = runtimeRows[i]
    if (!isMap(item) || !isPlainRecord(rt)) continue
    const insCls = classifyPatchRowInsert(rt, `Row [${i}]`)
    if (insCls.kind !== 'insert') continue
    const insertSeq = getNodeByNormalizedKey(item, 'insert')
    if (!isSeq(insertSeq)) continue
    if (hasOwn(rt, 'id') && rt.id) {
      targetedBlocks.push({
        rowIndex: i,
        rowNode: item,
        targetId: String(rt.id),
        insertSeq,
        runtimeItems: insCls.items,
      })
    } else {
      rootBlocks.push({
        rowIndex: i,
        rowNode: item,
        insertSeq,
        runtimeItems: insCls.items,
      })
    }
  }
  return { rootBlocks, targetedBlocks }
}

// ---------------------------------------------------------------------------
// Validation Helpers (MCP, ACP, LSP — R1–R4)
// ---------------------------------------------------------------------------

export function isValidMcpServerName(name) {
  return typeof name === 'string' && !isForbiddenObjectKey(name) && MCP_SERVER_NAME_PATTERN.test(name)
}

export function findInvalidTemplateToken(value) {
  TEMPLATE_SUSPECT_RE.lastIndex = 0
  let match
  while ((match = TEMPLATE_SUSPECT_RE.exec(value)) !== null) {
    const token = match[0]
    if (!TEMPLATE_TOKEN_EXACT_RE.test(token)) {
      return token
    }
  }
  return null
}

export function hasUnclosedCredentialTemplate(value) {
  const withoutValidTokens = value.replace(TEMPLATE_TOKEN_RE, '')
  return withoutValidTokens.includes(UNCLOSED_CREDENTIAL_PREFIX)
}

/**
 * R4-#5: Report ONLY the field location and NEVER echo the offending raw token/value.
 */
export function assertMcpTemplateSyntax(value, where) {
  const invalid = findInvalidTemplateToken(value)
  if (invalid !== null) {
    throw new Error(`${where}: contains a malformed credential template — use \${credential:REF}`)
  }
  if (hasUnclosedCredentialTemplate(value)) {
    throw new Error(`${where}: contains an unclosed credential template — use \${credential:REF}`)
  }
}

export function extractCredentialRefs(value) {
  const refs = []
  TEMPLATE_TOKEN_RE.lastIndex = 0
  let match
  while ((match = TEMPLATE_TOKEN_RE.exec(value)) !== null) {
    if (match[1]) refs.push(match[1])
  }
  return refs
}

export function isValidMcpHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  if (findInvalidTemplateToken(trimmed) !== null) return false
  if (hasUnclosedCredentialTemplate(trimmed)) return false

  if (TEMPLATE_TOKEN_EXACT_RE.test(trimmed)) return true

  let candidate = trimmed
  if (STATIC_SCHEME_RE.test(candidate)) {
    if (!HTTP_SCHEME_PREFIX_RE.test(candidate)) return false
  } else if (TEMPLATE_LEADING_TOKEN_RE.test(candidate)) {
    candidate = candidate.replace(TEMPLATE_LEADING_TOKEN_RE, 'https://credplaceholder.invalid')
  } else {
    return false
  }

  candidate = candidate.replace(TEMPLATE_PORT_TOKEN_RE, ':8080')
  candidate = candidate.replace(TEMPLATE_TOKEN_RE, 'credplaceholder')

  try {
    const parsed = new URL(candidate)
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname.length > 0
    )
  } catch {
    return false
  }
}

function isLoopbackHost(hostname) {
  const lower = hostname.toLowerCase()
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1'
}

export function isValidOAuthBridgeUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (!trimmed || /\s/.test(trimmed)) return false
  if (findInvalidTemplateToken(trimmed) !== null || hasUnclosedCredentialTemplate(trimmed)) return false
  if (trimmed.includes('${')) return false
  try {
    const parsed = new URL(trimmed)
    if (!parsed.hostname) return false
    if (parsed.protocol === 'https:') return true
    if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) return true
    return false
  } catch {
    return false
  }
}

function assertPositiveIntTimer(value, where) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_TIMER_DELAY_MS) {
    throw new Error(`${where}: must be a positive integer <= ${MAX_TIMER_DELAY_MS}`)
  }
}

function assertPositiveFiniteTimer(value, where) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_TIMER_DELAY_MS) {
    throw new Error(`${where}: must be a positive finite number <= ${MAX_TIMER_DELAY_MS}`)
  }
}

function assertValidReconnect(reconnect, where) {
  if (!isPlainRecord(reconnect)) {
    throw new Error(`${where}: reconnect must be an object`)
  }
  assertNoForbiddenOwnKeys(reconnect, where)
  for (const key of Object.keys(reconnect)) {
    if (!RECONNECT_ALLOWED_KEYS.has(key)) {
      throw new Error(`${where}.${key}: unknown reconnect option`)
    }
  }
  if (hasOwn(reconnect, 'enabled') && reconnect.enabled !== undefined && !isJsTagMarker(reconnect.enabled) && typeof reconnect.enabled !== 'boolean') {
    throw new Error(`${where}.enabled: must be a boolean`)
  }
  const initialRaw = hasOwn(reconnect, 'initialDelayMs') ? reconnect.initialDelayMs : undefined
  const maxRaw = hasOwn(reconnect, 'maxDelayMs') ? reconnect.maxDelayMs : undefined
  const initialDelayMs = initialRaw !== undefined && !isJsTagMarker(initialRaw) ? initialRaw : 500
  const maxDelayMs = maxRaw !== undefined && !isJsTagMarker(maxRaw) ? maxRaw : 30_000

  if (initialRaw !== undefined && !isJsTagMarker(initialRaw)) {
    if (typeof initialRaw !== 'number' || !Number.isFinite(initialRaw) || initialRaw < 1 || initialRaw > MAX_TIMER_DELAY_MS) {
      throw new Error(`${where}.initialDelayMs: must be a finite number >= 1 and <= ${MAX_TIMER_DELAY_MS}`)
    }
  }
  if (maxRaw !== undefined && !isJsTagMarker(maxRaw)) {
    if (typeof maxRaw !== 'number' || !Number.isFinite(maxRaw) || maxRaw < 1 || maxRaw > MAX_TIMER_DELAY_MS) {
      throw new Error(`${where}.maxDelayMs: must be a finite number >= 1 and <= ${MAX_TIMER_DELAY_MS}`)
    }
  }
  if (!isJsTagMarker(initialRaw) && !isJsTagMarker(maxRaw) && initialDelayMs > maxDelayMs) {
    throw new Error(`${where}.initialDelayMs: must be <= maxDelayMs`)
  }
  if (hasOwn(reconnect, 'maxAttempts') && reconnect.maxAttempts !== undefined && !isJsTagMarker(reconnect.maxAttempts)) {
    const ma = reconnect.maxAttempts
    if (typeof ma !== 'number' || !Number.isInteger(ma) || ma < 1 || ma > Number.MAX_SAFE_INTEGER) {
      throw new Error(`${where}.maxAttempts: must be a positive safe integer (>= 1)`)
    }
  }
}

function validateStringRecord(record, where, kind, warnings, serverLabel) {
  if (!isPlainRecord(record)) {
    throw new Error(`${where}: must be a key-value map of strings`)
  }
  assertNoForbiddenOwnKeys(record, where)
  const clean = createNullProto()
  for (const key of Object.keys(record)) {
    const val = record[key]
    if (key.trim() === '' || isForbiddenObjectKey(key)) {
      throw new Error(`${where}: invalid key "${key}"`)
    }
    if (kind === 'header' && /[\r\n\0]/.test(key)) {
      throw new Error(`${where}: header name "${key}" contains invalid control characters`)
    }
    if (isJsTagMarker(val)) {
      setSafeProp(clean, key, val, where)
      continue
    }
    if (typeof val !== 'string') {
      throw new Error(`${where}.${key}: value must be a string`)
    }
    assertMcpTemplateSyntax(val, `${where}.${key}`)
    if (kind === 'header' && looksLikePlaintextHeaderSecret(key, val)) {
      warnings.push(
        `Header "${key}" on server "${serverLabel}" looks like a plaintext secret; prefer \${credential:REF} and store the value in Settings -> MCP Servers.`,
      )
    }
    if (kind === 'env' && looksLikePlaintextEnvSecret(key, val)) {
      warnings.push(
        `Environment variable "${key}" on server "${serverLabel}" looks like a plaintext secret; prefer \${credential:REF} and store the value in Settings -> MCP Servers.`,
      )
    }
    setSafeProp(clean, key, val, where)
  }
  return clean
}

function hasStaticAuthorizationHeader(headers) {
  if (!isPlainRecord(headers)) return false
  for (const key of Object.keys(headers)) {
    if (key.trim().toLowerCase() === 'authorization') {
      const val = headers[key]
      if (isJsTagMarker(val)) return true
      if (typeof val === 'string' && val.trim().length > 0) return true
    }
  }
  return false
}

function validateMcpOAuthConfig(rawOAuth, where) {
  if (!isPlainRecord(rawOAuth)) {
    throw new Error(`${where}: must be an object`)
  }
  assertNoForbiddenOwnKeys(rawOAuth, where)
  for (const key of Object.keys(rawOAuth)) {
    if (!MCP_OAUTH_ALLOWED_KEYS.has(key)) {
      throw new Error(
        `${where}.${key}: unknown oauth option (allowed: ${[...MCP_OAUTH_ALLOWED_KEYS].join(', ')})`,
      )
    }
  }
  const clean = createNullProto()
  if (!hasOwn(rawOAuth, 'credentialKey') || rawOAuth.credentialKey === undefined) {
    throw new Error(`${where}.credentialKey: required non-empty string`)
  }
  if (isJsTagMarker(rawOAuth.credentialKey)) {
    setSafeProp(clean, 'credentialKey', rawOAuth.credentialKey, where)
  } else {
    if (
      typeof rawOAuth.credentialKey !== 'string' ||
      rawOAuth.credentialKey.trim() === '' ||
      /\s/.test(rawOAuth.credentialKey.trim())
    ) {
      throw new Error(`${where}.credentialKey: must be a non-empty string without whitespace`)
    }
    setSafeProp(clean, 'credentialKey', rawOAuth.credentialKey.trim(), where)
  }

  if (hasOwn(rawOAuth, 'clientId') && rawOAuth.clientId !== undefined) {
    if (isJsTagMarker(rawOAuth.clientId)) {
      setSafeProp(clean, 'clientId', rawOAuth.clientId, where)
    } else {
      if (typeof rawOAuth.clientId !== 'string' || rawOAuth.clientId.trim() === '') {
        throw new Error(`${where}.clientId: must be a non-empty string`)
      }
      setSafeProp(clean, 'clientId', rawOAuth.clientId.trim(), where)
    }
  }

  if (hasOwn(rawOAuth, 'scope') && rawOAuth.scope !== undefined) {
    if (isJsTagMarker(rawOAuth.scope)) {
      setSafeProp(clean, 'scope', rawOAuth.scope, where)
    } else {
      if (typeof rawOAuth.scope !== 'string') {
        throw new Error(`${where}.scope: must be a string`)
      }
      setSafeProp(clean, 'scope', rawOAuth.scope, where)
    }
  }

  if (hasOwn(rawOAuth, 'requestTimeoutMs') && rawOAuth.requestTimeoutMs !== undefined) {
    if (!isJsTagMarker(rawOAuth.requestTimeoutMs)) {
      assertPositiveIntTimer(rawOAuth.requestTimeoutMs, `${where}.requestTimeoutMs`)
    }
    setSafeProp(clean, 'requestTimeoutMs', rawOAuth.requestTimeoutMs, where)
  }

  if (hasOwn(rawOAuth, 'authorizationTimeoutMs') && rawOAuth.authorizationTimeoutMs !== undefined) {
    if (!isJsTagMarker(rawOAuth.authorizationTimeoutMs)) {
      assertPositiveIntTimer(rawOAuth.authorizationTimeoutMs, `${where}.authorizationTimeoutMs`)
    }
    setSafeProp(clean, 'authorizationTimeoutMs', rawOAuth.authorizationTimeoutMs, where)
  }

  return clean
}

function formatMcpOAuthForOutput(rawOAuth) {
  if (isJsTagMarker(rawOAuth)) return REDACTED_JS_EXPR
  if (!isPlainRecord(rawOAuth)) return sanitizeOutputValue(rawOAuth, 'oauth')
  const out = {}
  for (const key of Object.keys(rawOAuth)) {
    const val = rawOAuth[key]
    if (isJsTagMarker(val)) {
      out[key] = REDACTED_JS_EXPR
    } else if (!MCP_OAUTH_ALLOWED_KEYS.has(key) && SENSITIVE_ENV_KEY_RE.test(key)) {
      out[key] = '[redacted]'
    } else {
      out[key] = sanitizeOutputValue(val, key)
    }
  }
  return out
}

export function validateMcpServerEntry(name, raw) {
  const warnings = []
  if (!isValidMcpServerName(name)) {
    throw new Error(
      `servers.${String(name)}: server name must match ${String(MCP_SERVER_NAME_PATTERN)} and must not be a forbidden key (__proto__, __jsExpr)`,
    )
  }
  if (!isPlainRecord(raw)) {
    throw new Error(`servers.${name}: entry must be an object`)
  }
  assertNoForbiddenOwnKeys(raw, `servers.${name}`)

  const where = `servers.${name}`
  const transport = raw.transport
  if (transport !== 'stdio' && transport !== 'streamable-http') {
    throw new Error(`${where}.transport: must be "stdio" or "streamable-http"`)
  }

  const command = hasOwn(raw, 'command') && raw.command !== undefined ? raw.command : ''
  const args = hasOwn(raw, 'args') && raw.args !== undefined ? raw.args : []
  const cwd = hasOwn(raw, 'cwd') && raw.cwd !== undefined ? raw.cwd : ''
  const url = hasOwn(raw, 'url') && raw.url !== undefined ? raw.url : ''

  if (!isJsTagMarker(command) && typeof command !== 'string') throw new Error(`${where}.command: must be a string`)
  if (!isJsTagMarker(args) && (!Array.isArray(args) || args.some(a => !isJsTagMarker(a) && typeof a !== 'string'))) {
    throw new Error(`${where}.args: must be an array of strings`)
  }
  if (!isJsTagMarker(cwd) && typeof cwd !== 'string') throw new Error(`${where}.cwd: must be a string`)
  if (!isJsTagMarker(url) && typeof url !== 'string') throw new Error(`${where}.url: must be a string`)

  const entry = createNullProto()
  setSafeProp(entry, 'transport', transport, where)
  const credentialRefs = new Set()
  const collectRefs = (val) => {
    if (typeof val !== 'string') return
    for (const ref of extractCredentialRefs(val)) credentialRefs.add(ref)
  }

  if (transport === 'stdio') {
    if (!isJsTagMarker(command) && command.trim() === '') {
      throw new Error(`${where}: a stdio server requires a non-empty "command"`)
    }
    if (isJsTagMarker(url) || url !== '') {
      throw new Error(`${where}: "url" is not allowed for transport "stdio"`)
    }
    if (hasOwn(raw, 'headers') && raw.headers !== undefined) {
      if (!isPlainRecord(raw.headers) || Object.keys(raw.headers).length > 0) {
        throw new Error(`${where}: "headers" is not allowed for transport "stdio"`)
      }
      assertNoForbiddenOwnKeys(raw.headers, `${where}.headers`)
    }
    if (hasOwn(raw, 'oauth') && raw.oauth !== undefined) {
      throw new Error(`${where}: "oauth" is only allowed for transport "streamable-http"`)
    }
    if (!isJsTagMarker(command)) {
      assertMcpTemplateSyntax(command, `${where}.command`)
      collectRefs(command)
    }
    setSafeProp(entry, 'command', command, where)

    if (isJsTagMarker(args)) {
      setSafeProp(entry, 'args', args, where)
    } else if (Array.isArray(args) && args.length > 0) {
      args.forEach((arg, idx) => {
        if (!isJsTagMarker(arg)) {
          assertMcpTemplateSyntax(arg, `${where}.args[${idx}]`)
          collectRefs(arg)
        }
      })
      setSafeProp(entry, 'args', [...args], where)
    }
    if (hasOwn(raw, 'env') && raw.env !== undefined) {
      if (isJsTagMarker(raw.env)) {
        setSafeProp(entry, 'env', raw.env, where)
      } else {
        const cleanEnv = validateStringRecord(raw.env, `${where}.env`, 'env', warnings, name)
        if (Object.keys(cleanEnv).length > 0) {
          for (const k of Object.keys(cleanEnv)) collectRefs(cleanEnv[k])
          setSafeProp(entry, 'env', cleanEnv, where)
        }
      }
    }
    if (isJsTagMarker(cwd) || cwd !== '') {
      if (!isJsTagMarker(cwd)) {
        assertMcpTemplateSyntax(cwd, `${where}.cwd`)
        collectRefs(cwd)
      }
      setSafeProp(entry, 'cwd', cwd, where)
    }
  } else {
    if (!isJsTagMarker(url) && url.trim() === '') {
      throw new Error(`${where}: a streamable-http server requires a non-empty "url"`)
    }
    if (isJsTagMarker(command) || command !== '') {
      throw new Error(`${where}: "command" is not allowed for transport "streamable-http"`)
    }
    if (isJsTagMarker(args) || (Array.isArray(args) && args.length > 0)) {
      throw new Error(`${where}: "args" is not allowed for transport "streamable-http"`)
    }
    if (hasOwn(raw, 'env') && raw.env !== undefined) {
      if (!isPlainRecord(raw.env) || Object.keys(raw.env).length > 0) {
        throw new Error(`${where}: "env" is not allowed for transport "streamable-http"`)
      }
      assertNoForbiddenOwnKeys(raw.env, `${where}.env`)
    }
    if (isJsTagMarker(cwd) || cwd !== '') {
      throw new Error(`${where}: "cwd" is not allowed for transport "streamable-http"`)
    }
    if (!isJsTagMarker(url)) {
      assertMcpTemplateSyntax(url, `${where}.url`)
      if (!isValidMcpHttpUrl(url)) {
        throw new Error(`${where}.url: must be a valid http(s) URL (with optional \${credential:REF} templates)`)
      }
      collectRefs(url)
      setSafeProp(entry, 'url', url.trim(), where)
    } else {
      setSafeProp(entry, 'url', url, where)
    }

    if (hasOwn(raw, 'headers') && raw.headers !== undefined) {
      if (isJsTagMarker(raw.headers)) {
        setSafeProp(entry, 'headers', raw.headers, where)
      } else {
        const cleanHeaders = validateStringRecord(raw.headers, `${where}.headers`, 'header', warnings, name)
        if (Object.keys(cleanHeaders).length > 0) {
          for (const k of Object.keys(cleanHeaders)) collectRefs(cleanHeaders[k])
          setSafeProp(entry, 'headers', cleanHeaders, where)
        }
      }
    }

    if (hasOwn(raw, 'oauth') && raw.oauth !== undefined) {
      if (hasStaticAuthorizationHeader(entry.headers) || hasStaticAuthorizationHeader(raw.headers)) {
        throw new Error(
          `${where}: "oauth" cannot be combined with a static "Authorization" header`,
        )
      }
      if (isJsTagMarker(raw.oauth)) {
        setSafeProp(entry, 'oauth', raw.oauth, where)
      } else {
        const cleanOAuth = validateMcpOAuthConfig(raw.oauth, `${where}.oauth`)
        setSafeProp(entry, 'oauth', cleanOAuth, where)
      }
    }
  }

  if (hasOwn(raw, 'toolLoading') && raw.toolLoading !== undefined) {
    if (!isJsTagMarker(raw.toolLoading)) {
      if (typeof raw.toolLoading !== 'string' || !MCP_TOOL_LOADING_VALUES.has(raw.toolLoading)) {
        throw new Error(`${where}.toolLoading: must be "eager" or "on-demand"`)
      }
    }
    setSafeProp(entry, 'toolLoading', raw.toolLoading, where)
  }

  if (hasOwn(raw, 'enabled') && raw.enabled !== undefined) {
    if (!isJsTagMarker(raw.enabled) && typeof raw.enabled !== 'boolean') {
      throw new Error(`${where}.enabled: must be a boolean`)
    }
    setSafeProp(entry, 'enabled', raw.enabled, where)
  } else {
    setSafeProp(entry, 'enabled', true, where)
  }

  if (hasOwn(raw, 'startupTimeoutMs') && raw.startupTimeoutMs !== undefined) {
    if (!isJsTagMarker(raw.startupTimeoutMs)) {
      assertPositiveIntTimer(raw.startupTimeoutMs, `${where}.startupTimeoutMs`)
    }
    setSafeProp(entry, 'startupTimeoutMs', raw.startupTimeoutMs, where)
  }
  if (hasOwn(raw, 'toolCallTimeoutMs') && raw.toolCallTimeoutMs !== undefined) {
    if (!isJsTagMarker(raw.toolCallTimeoutMs)) {
      assertPositiveIntTimer(raw.toolCallTimeoutMs, `${where}.toolCallTimeoutMs`)
    }
    setSafeProp(entry, 'toolCallTimeoutMs', raw.toolCallTimeoutMs, where)
  }
  if (hasOwn(raw, 'closeTimeoutMs') && raw.closeTimeoutMs !== undefined) {
    if (!isJsTagMarker(raw.closeTimeoutMs)) {
      assertPositiveIntTimer(raw.closeTimeoutMs, `${where}.closeTimeoutMs`)
    }
    setSafeProp(entry, 'closeTimeoutMs', raw.closeTimeoutMs, where)
  }
  if (hasOwn(raw, 'reconnect') && raw.reconnect !== undefined) {
    if (!isJsTagMarker(raw.reconnect)) {
      assertValidReconnect(raw.reconnect, `${where}.reconnect`)
      const cleanReconnect = createNullProto()
      for (const rk of Object.keys(raw.reconnect)) {
        setSafeProp(cleanReconnect, rk, raw.reconnect[rk], `${where}.reconnect`)
      }
      setSafeProp(entry, 'reconnect', cleanReconnect, where)
    } else {
      setSafeProp(entry, 'reconnect', raw.reconnect, where)
    }
  }

  return { entry, warnings, credentialRefs: [...credentialRefs] }
}

/**
 * R4-#2: Strict ACP providerName resolution — if whole `config` is `!!js` or non-record,
 * NEVER fall back to `'acp'`; mark dynamically unresolved!
 */
function effectiveProviderNameOf(cfg) {
  if (isJsTagMarker(cfg)) {
    return { kind: 'dynamic', value: null, explicit: true }
  }
  if (!isPlainRecord(cfg)) {
    return { kind: 'invalid', value: null, explicit: false }
  }
  if (!hasOwn(cfg, 'providerName') || cfg.providerName === undefined) {
    return { kind: 'static', value: 'acp', explicit: false }
  }
  if (isJsTagMarker(cfg.providerName)) {
    return { kind: 'dynamic', value: null, explicit: true }
  }
  if (typeof cfg.providerName !== 'string' || cfg.providerName.trim() === '') {
    return { kind: 'invalid', value: null, explicit: true }
  }
  return { kind: 'static', value: cfg.providerName, explicit: true }
}

/**
 * R4-#4: Complete validator for resulting `@deepseek-ai/dsh-subagent-acp` provider config (rejects malformed fields
 * such as `permission: { value: !!js ... }`).
 */
function validateCompleteAcpProviderConfig(cfg, rowLabel, errors) {
  if (isJsTagMarker(cfg)) {
    errors.push(`ACP provider row "${rowLabel}": whole config is a dynamic expression and cannot be statically verified.`)
    return
  }
  if (!isPlainRecord(cfg)) {
    errors.push(`ACP provider row "${rowLabel}" (${SUBAGENT_ACP_PACKAGE}) requires a config map.`)
    return
  }
  const pn = effectiveProviderNameOf(cfg)
  if (pn.kind === 'invalid') {
    errors.push(`ACP provider row "${rowLabel}": "providerName" must be a non-empty string.`)
  } else if (pn.kind === 'static') {
    if (isForbiddenObjectKey(pn.value) || !ACP_SLUG_PATTERN.test(pn.value)) {
      errors.push(`ACP provider row "${rowLabel}": invalid providerName "${pn.value}".`)
    } else if (RESERVED_SUBAGENT_PROVIDERS.has(pn.value)) {
      errors.push(`ACP provider row "${rowLabel}": providerName "${pn.value}" conflicts with a built-in provider.`)
    }
  }
  if (!hasOwn(cfg, 'command') || (!isJsTagMarker(cfg.command) && (typeof cfg.command !== 'string' || cfg.command.trim() === ''))) {
    errors.push(`ACP provider row "${rowLabel}": requires a non-empty "command".`)
  }
  if (hasOwn(cfg, 'args') && cfg.args !== undefined && !isJsTagMarker(cfg.args)) {
    if (!Array.isArray(cfg.args) || cfg.args.some(a => !isJsTagMarker(a) && typeof a !== 'string')) {
      errors.push(`ACP provider row "${rowLabel}": "args" must be an array of strings.`)
    }
  }
  if (hasOwn(cfg, 'permission') && cfg.permission !== undefined && !isJsTagMarker(cfg.permission)) {
    if (cfg.permission !== 'reject' && cfg.permission !== 'allow') {
      errors.push(`ACP provider row "${rowLabel}": "permission" must be "reject" or "allow".`)
    }
  }
  if (hasOwn(cfg, 'env') && cfg.env !== undefined && !isJsTagMarker(cfg.env)) {
    if (!isPlainRecord(cfg.env)) {
      errors.push(`ACP provider row "${rowLabel}": "env" must be a string map.`)
    } else {
      for (const ek of Object.keys(cfg.env)) {
        const ev = cfg.env[ek]
        if (isForbiddenObjectKey(ek)) {
          errors.push(`ACP provider row "${rowLabel}": forbidden env key "${ek}".`)
        } else if (!isJsTagMarker(ev) && typeof ev !== 'string') {
          errors.push(`ACP provider row "${rowLabel}": env.${ek} must be a string.`)
        }
      }
    }
  }
  if (hasOwn(cfg, 'disposeGraceMs') && cfg.disposeGraceMs !== undefined && !isJsTagMarker(cfg.disposeGraceMs)) {
    try {
      assertPositiveFiniteTimer(cfg.disposeGraceMs, `ACP provider row "${rowLabel}".disposeGraceMs`)
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }
  if (hasOwn(cfg, 'disposeEofGraceMs') && cfg.disposeEofGraceMs !== undefined && !isJsTagMarker(cfg.disposeEofGraceMs)) {
    try {
      assertPositiveFiniteTimer(cfg.disposeEofGraceMs, `ACP provider row "${rowLabel}".disposeEofGraceMs`)
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }
}

function validateAcpToolConfigConstraints(cfg, rowLabel, errors) {
  if (!isPlainRecord(cfg)) {
    errors.push(`ACP tool row "${rowLabel}": requires a config map.`)
    return
  }
  if (!isJsTagMarker(cfg.maxDepth) && cfg.maxDepth !== 'provider-managed') {
    errors.push(`ACP tool row "${rowLabel}": must set maxDepth: "provider-managed" (ACP providers do not support depthLimit).`)
  }
  if (hasOwn(cfg, 'modelSelection') && cfg.modelSelection !== undefined && !isJsTagMarker(cfg.modelSelection)) {
    if (typeof cfg.modelSelection !== 'boolean') {
      errors.push(`ACP tool row "${rowLabel}": modelSelection must be a boolean (got ${typeof cfg.modelSelection}).`)
    } else if (cfg.modelSelection === true) {
      errors.push(`ACP tool row "${rowLabel}": modelSelection: true is unsupported by ACP providers (agentOptions capability is false).`)
    }
  }
  if (hasOwn(cfg, 'modelDiscovery') && cfg.modelDiscovery !== undefined && !isJsTagMarker(cfg.modelDiscovery)) {
    if (typeof cfg.modelDiscovery !== 'boolean') {
      errors.push(`ACP tool row "${rowLabel}": modelDiscovery must be a boolean (got ${typeof cfg.modelDiscovery}).`)
    } else if (cfg.modelDiscovery === true) {
      errors.push(`ACP tool row "${rowLabel}": modelDiscovery: true is unsupported on ACP tool rows.`)
    }
  }
  if (hasOwn(cfg, 'presetSelection') && cfg.presetSelection !== undefined && !isJsTagMarker(cfg.presetSelection)) {
    if (typeof cfg.presetSelection !== 'boolean') {
      errors.push(`ACP tool row "${rowLabel}": presetSelection must be a boolean (got ${typeof cfg.presetSelection}).`)
    } else if (cfg.presetSelection === true) {
      errors.push(`ACP tool row "${rowLabel}": presetSelection: true is unsupported by ACP providers.`)
    }
  }
  if (hasOwn(cfg, 'agentOptions') && cfg.agentOptions !== undefined) {
    errors.push(`ACP tool row "${rowLabel}": agentOptions is unsupported by ACP providers (agentOptions capability is false).`)
  }
  if (hasOwn(cfg, 'agentPreset') && cfg.agentPreset !== undefined) {
    errors.push(`ACP tool row "${rowLabel}": agentPreset is unsupported by ACP providers (agentPreset capability is false).`)
  }
  if (hasOwn(cfg, 'allowedAgentPresets') && cfg.allowedAgentPresets !== undefined) {
    errors.push(`ACP tool row "${rowLabel}": allowedAgentPresets is unsupported by ACP providers (agentPreset capability is false).`)
  }
  if (hasOwn(cfg, 'persona') || hasOwn(cfg, 'toolFilter')) {
    errors.push(`ACP tool row "${rowLabel}": legacy "persona" / "toolFilter" options are rejected by dsh-tool-subagent.`)
  }
}

export function validateAcpSpec(raw, options = {}) {
  const warnings = []
  if (!isPlainRecord(raw)) {
    throw new Error('ACP specification must be an object')
  }
  assertNoForbiddenOwnKeys(raw, 'acp')
  const slug = raw.name
  if (typeof slug !== 'string' || isForbiddenObjectKey(slug) || !ACP_SLUG_PATTERN.test(slug)) {
    throw new Error(
      `ACP slug "${String(slug)}" must match ${String(ACP_SLUG_PATTERN)} and must not be a forbidden key`,
    )
  }
  if (RESERVED_SUBAGENT_PROVIDERS.has(slug)) {
    throw new Error(
      `ACP slug "${slug}" conflicts with built-in subagent provider "${slug}". Choose a distinct slug.`,
    )
  }

  const allowOmittedCommand = Boolean(options.allowOmittedCommand)
  const command = typeof raw.command === 'string' ? raw.command.trim() : undefined
  if (!allowOmittedCommand && (!command || command === '')) {
    throw new Error(`ACP agent "${slug}" requires a non-empty "command"`)
  }
  if (raw.command !== undefined && (typeof raw.command !== 'string' || raw.command.trim() === '')) {
    throw new Error(`ACP agent "${slug}" requires a non-empty "command"`)
  }

  const args = raw.args
  if (args !== undefined) {
    if (!Array.isArray(args) || args.some(a => typeof a !== 'string')) {
      throw new Error(`ACP agent "${slug}": args must be an array of strings`)
    }
  }

  const permission = raw.permission
  if (permission !== undefined && permission !== 'reject' && permission !== 'allow') {
    throw new Error(`ACP agent "${slug}": permission must be "reject" or "allow"`)
  }

  const defaultToolName = `subagent_${slug.replace(/-/g, '_')}`
  const toolName = raw.toolName ?? (options.isUpdate ? undefined : defaultToolName)
  if (toolName !== undefined) {
    if (typeof toolName !== 'string' || isForbiddenObjectKey(toolName) || !ACP_TOOL_NAME_PATTERN.test(toolName)) {
      throw new Error(
        `ACP toolName "${String(toolName)}" must match ${String(ACP_TOOL_NAME_PATTERN)}`,
      )
    }
    if (RESERVED_TOOL_NAMES.has(toolName)) {
      throw new Error(
        `ACP toolName "${toolName}" conflicts with built-in tool "${toolName}". Choose a distinct --tool-name.`,
      )
    }
  }

  let env
  if (raw.env !== undefined) {
    if (!isPlainRecord(raw.env)) {
      throw new Error(`ACP agent "${slug}": env must be a string map`)
    }
    assertNoForbiddenOwnKeys(raw.env, `acp.${slug}.env`)
    env = createNullProto()
    for (const k of Object.keys(raw.env)) {
      const v = raw.env[k]
      if (k.trim() === '' || isForbiddenObjectKey(k)) {
        throw new Error(`ACP agent "${slug}": invalid env key "${k}"`)
      }
      if (typeof v !== 'string') {
        throw new Error(`ACP agent "${slug}": env.${k} must be a string`)
      }
      if (SENSITIVE_ENV_KEY_RE.test(k) && v.trim() !== '') {
        warnings.push(
          `ACP env "${k}" on "${slug}" contains a literal value in cordis.patch.yml; prefer native agent CLI login instead of committing secrets to YAML.`,
        )
      }
      setSafeProp(env, k, v, `acp.${slug}.env`)
    }
  }

  if (raw.disposeGraceMs !== undefined) {
    assertPositiveFiniteTimer(raw.disposeGraceMs, `acp.${slug}.disposeGraceMs`)
  }
  if (raw.disposeEofGraceMs !== undefined) {
    assertPositiveFiniteTimer(raw.disposeEofGraceMs, `acp.${slug}.disposeEofGraceMs`)
  }

  return {
    slug,
    providerId: `subagent-acp-${slug}`,
    toolId: `tool-subagent-acp-${slug}`,
    command,
    args: args !== undefined ? [...args] : undefined,
    permission,
    env,
    toolName,
    disposeGraceMs: raw.disposeGraceMs,
    disposeEofGraceMs: raw.disposeEofGraceMs,
    warnings,
  }
}

// ---------------------------------------------------------------------------
// Output Formatting (Recursively Redacted Across Whole Response — R4-#4)
// ---------------------------------------------------------------------------

function formatMcpServerForOutput(name, raw) {
  if (!isPlainRecord(raw)) {
    return { name, invalid: true }
  }
  const item = {
    name,
    transport: sanitizeOutputValue(raw.transport, 'transport'),
    enabled: isJsTagMarker(raw.enabled) ? REDACTED_JS_EXPR : raw.enabled !== false,
  }
  if (raw.transport === 'stdio') {
    item.command = sanitizeOutputValue(raw.command ?? '', 'command')
    if (isJsTagMarker(raw.args)) {
      item.args = REDACTED_JS_EXPR
    } else if (Array.isArray(raw.args) && raw.args.length > 0) {
      item.args = sanitizeArgsArrayForOutput(raw.args)
    }
    if (raw.cwd !== undefined && raw.cwd !== '') {
      item.cwd = sanitizeOutputValue(raw.cwd, 'cwd')
    }
    if (hasOwn(raw, 'env') && raw.env !== undefined) {
      if (isJsTagMarker(raw.env)) {
        item.env = REDACTED_JS_EXPR
      } else if (isPlainRecord(raw.env) && Object.keys(raw.env).length > 0) {
        item.env = { ...sanitizeRecordForOutput(raw.env, 'env') }
      }
    }
  } else if (raw.transport === 'streamable-http') {
    item.url = sanitizeOutputValue(raw.url ?? '', 'url')
    if (hasOwn(raw, 'headers') && raw.headers !== undefined) {
      if (isJsTagMarker(raw.headers)) {
        item.headers = REDACTED_JS_EXPR
      } else if (isPlainRecord(raw.headers) && Object.keys(raw.headers).length > 0) {
        item.headers = { ...sanitizeRecordForOutput(raw.headers, 'header') }
      }
    }
  }
  if (raw.transport === 'streamable-http' && hasOwn(raw, 'oauth') && raw.oauth !== undefined) {
    item.oauth = formatMcpOAuthForOutput(raw.oauth)
  }
  if (hasOwn(raw, 'toolLoading') && raw.toolLoading !== undefined) {
    item.toolLoading = sanitizeOutputValue(raw.toolLoading, 'toolLoading')
  }
  if (raw.startupTimeoutMs !== undefined) {
    item.startupTimeoutMs = sanitizeOutputValue(raw.startupTimeoutMs, 'startupTimeoutMs')
  }
  if (raw.toolCallTimeoutMs !== undefined) {
    item.toolCallTimeoutMs = sanitizeOutputValue(raw.toolCallTimeoutMs, 'toolCallTimeoutMs')
  }
  if (raw.closeTimeoutMs !== undefined) {
    item.closeTimeoutMs = sanitizeOutputValue(raw.closeTimeoutMs, 'closeTimeoutMs')
  }
  if (raw.reconnect !== undefined) {
    item.reconnect = sanitizeOutputValue(raw.reconnect, 'reconnect')
  }
  return item
}

function formatAcpProviderForOutput(slug, id, cfg) {
  if (isJsTagMarker(cfg)) {
    return sanitizeOutputValue({
      name: slug,
      providerId: id,
      providerName: REDACTED_JS_EXPR,
      command: REDACTED_JS_EXPR,
      args: REDACTED_JS_EXPR,
      permission: REDACTED_JS_EXPR,
    })
  }
  const hasEnv =
    isPlainRecord(cfg) &&
    hasOwn(cfg, 'env') &&
    (isJsTagMarker(cfg.env) || (isPlainRecord(cfg.env) && Object.keys(cfg.env).length > 0))
  const pn = effectiveProviderNameOf(cfg)
  const providerName = pn.kind === 'static' ? pn.value : (pn.kind === 'dynamic' ? REDACTED_JS_EXPR : '<invalid>')

  return sanitizeOutputValue({
    name: slug,
    providerId: id,
    providerName,
    command: isPlainRecord(cfg) ? (cfg.command ?? '') : undefined,
    args: isPlainRecord(cfg) ? (isJsTagMarker(cfg.args) ? cfg.args : (Array.isArray(cfg.args) ? cfg.args : [])) : [],
    permission: isPlainRecord(cfg) && hasOwn(cfg, 'permission') && cfg.permission !== undefined ? cfg.permission : 'reject',
    ...(hasEnv ? { env: cfg.env } : {}),
    ...(isPlainRecord(cfg) && cfg.disposeGraceMs !== undefined ? { disposeGraceMs: cfg.disposeGraceMs } : {}),
    ...(isPlainRecord(cfg) && cfg.disposeEofGraceMs !== undefined ? { disposeEofGraceMs: cfg.disposeEofGraceMs } : {}),
  })
}

// ---------------------------------------------------------------------------
// Core Operations (Exported for Programmatic & CLI Use)
// ---------------------------------------------------------------------------

function resolveEffectiveIdConfigFromLayers(layers, targetId, expectedPackageName) {
  let effectiveConfig = undefined
  let found = false
  let effectiveLayer = null
  let effectiveRowIndex = -1
  for (const { rows, layer } of layers) {
    for (let i = 0; i < rows.length; i += 1) {
      const rt = rows[i]
      if (!isPlainRecord(rt)) continue
      const cls = classifyPatchRowInsert(rt, `${layer}[${i}]`)
      if (cls.kind === 'insert') continue
      if (cls.kind === 'invalid') {
        throw new Error(`Ambiguous patch row at ${layer}[${i}] (${cls.error}).`)
      }
      if (hasOwn(rt, 'id') && (isJsTagMarker(rt.id) || (rt.id !== undefined && rt.id !== null && typeof rt.id !== 'string'))) {
        throw new Error(`Ambiguous patch row at ${layer}[${i}] (dynamic or non-string "id" field).`)
      }
      if (rt.id !== targetId) continue
      if (hasOwn(rt, 'name')) {
        if (isJsTagMarker(rt.name)) {
          throw new Error(`Ambiguous patch row at ${layer}[${i}] (dynamic "name" field on id "${targetId}").`)
        }
        if (rt.name && rt.name !== expectedPackageName) continue
      }
      if (hasOwn(rt, 'config')) {
        found = true
        effectiveConfig = rt.config
        effectiveLayer = layer
        effectiveRowIndex = i
      }
    }
  }
  return { found, config: effectiveConfig, layer: effectiveLayer, rowIndex: effectiveRowIndex }
}

function validateMcpManagerConfigObject(cfg, label, errors, warnings) {
  if (!isPlainRecord(cfg)) {
    errors.push(`${label} (mcp-manager): "config" must be a YAML mapping.`)
    return 0
  }
  if (hasOwn(cfg, 'servers') && cfg.servers !== undefined && !isPlainRecord(cfg.servers)) {
    errors.push(`${label} (mcp-manager): "config.servers" must be a YAML mapping.`)
    return 0
  }
  if (!isPlainRecord(cfg.servers)) return 0
  const keys = Object.keys(cfg.servers)
  for (const serverKey of keys) {
    const entryObj = cfg.servers[serverKey]
    if (isJsTagMarker(entryObj)) continue
    if (!isPlainRecord(entryObj)) {
      errors.push(`mcp-manager.config.servers.${serverKey}: entry must be a mapping.`)
      continue
    }
    try {
      const result = validateMcpServerEntry(serverKey, entryObj)
      warnings.push(...result.warnings)
    } catch (error) {
      errors.push(sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)))
    }
  }
  return keys.length
}

function validateLspAutoConfigObject(cfg, label, errors) {
  if (!isPlainRecord(cfg)) {
    errors.push(`${label} (apsis-lsp-auto): "config" must be a YAML mapping.`)
    return
  }
  if (hasOwn(cfg, 'enabled') && cfg.enabled !== undefined && !isJsTagMarker(cfg.enabled) && typeof cfg.enabled !== 'boolean') {
    errors.push('apsis-lsp-auto.config.enabled: must be a boolean.')
  }
  if (hasOwn(cfg, 'disabledServers') && cfg.disabledServers !== undefined && !isJsTagMarker(cfg.disabledServers)) {
    if (!Array.isArray(cfg.disabledServers) || cfg.disabledServers.some(s => !isJsTagMarker(s) && (typeof s !== 'string' || s.trim() === ''))) {
      errors.push('apsis-lsp-auto.config.disabledServers: must be an array of non-empty strings.')
    }
  }
  if (hasOwn(cfg, 'probeTimeoutMs') && cfg.probeTimeoutMs !== undefined && !isJsTagMarker(cfg.probeTimeoutMs)) {
    try {
      assertPositiveIntTimer(cfg.probeTimeoutMs, 'apsis-lsp-auto.config.probeTimeoutMs')
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }
}

/**
 * R4-#3, R4-#6, R4-#10, R4-#11: Validate effective `[profile, home]` configuration completely.
 */
export function validatePatch(options = {}) {
  const paths = resolveTargetPaths(options)
  const { exists, text } = readManagedFileSafely(paths.patchPath, 'patchPath', paths.userHomeDir, paths.platform)

  let homeLayer = { exists: false, runtime: [], path: paths.homePatchPath }
  let homeParseError = null
  try {
    homeLayer = loadHomePatchLayer(paths, { allowInvalidRowInsert: true })
  } catch (err) {
    homeParseError = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err))
  }

  if (!exists && !homeLayer.exists && !homeParseError) {
    return sanitizeOutputValue({
      ok: true,
      valid: true,
      exists: false,
      path: paths.patchPath,
      errors: [],
      warnings: [],
      summary: { mcpServers: 0, acpAgents: 0, lspAutoConfigured: false },
    })
  }

  const errors = []
  const warnings = []
  if (homeParseError) {
    errors.push(`Home patch "${paths.homePatchPath}": ${homeParseError}`)
  }

  let profileDoc = null
  let profileRuntime = []
  if (exists) {
    try {
      const parsed = parsePatchWithRuntime(text, { requireSequence: true, allowInvalidRowInsert: true })
      profileDoc = parsed.doc
      profileRuntime = parsed.runtime
    } catch (error) {
      return sanitizeOutputValue({
        ok: false,
        valid: false,
        exists: true,
        path: paths.patchPath,
        errors: [
          ...errors,
          sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
        ],
        warnings: [],
        summary: { mcpServers: 0, acpAgents: 0, lspAutoConfigured: false },
      })
    }
  }

  const layers = []
  if (exists) layers.push({ layer: 'profile', rows: profileRuntime })
  if (homeLayer.exists) layers.push({ layer: 'home', rows: homeLayer.runtime })
  const composed = composePatchLayers(layers)
  errors.push(...composed.rowErrors)

  // R4-#3: Reject duplicate managed IDs across inserted entries!
  for (const [dupId, metas] of composed.duplicateIds.entries()) {
    const isManaged =
      dupId.startsWith('subagent-acp-') ||
      dupId.startsWith('tool-subagent-acp-') ||
      dupId === 'mcp-manager' ||
      dupId === 'apsis-lsp-auto' ||
      composed.allInsertedInstances.some(
        inst =>
          inst.meta.id === dupId &&
          (inst.entry.name === SUBAGENT_ACP_PACKAGE || inst.entry.name === TOOL_SUBAGENT_PACKAGE),
      )
    if (isManaged) {
      errors.push(
        `Duplicate inserted row id "${dupId}" found (${metas.length} occurrences: ${metas.map(m => m.rowLabel).join(', ')}); consolidate duplicate IDs.`,
      )
    }
  }

  if (exists && homeLayer.exists) {
    for (const [id, pkg] of [
      ['mcp-manager', MCP_MANAGER_PACKAGE],
      ['apsis-lsp-auto', LSP_AUTO_PACKAGE],
    ]) {
      const homeHits = findHomeOverridesForId(homeLayer.runtime, id, pkg)
      if (homeHits.length > 0) {
        warnings.push(
          `Home-level "${paths.homePatchPath}" ${homeHits[0].reason} (row [${homeHits[0].index}]) and overrides profile-level "${paths.patchPath}".`,
        )
      }
    }
  }

  // Pass 1: Collect & validate ALL reachable active ACP providers.
  const acpProviders = new Map() // effectiveProviderName -> { rowId, cfg, rec }
  for (const rec of composed.insertedEntries) {
    if (!rec.active) continue
    const eff = rec.effective
    const subId = rec.id
    const subName = typeof eff.name === 'string' ? eff.name : undefined
    const isAcpProvider =
      subName === SUBAGENT_ACP_PACKAGE ||
      (typeof subId === 'string' && subId.startsWith('subagent-acp-'))
    if (!isAcpProvider) continue

    const rowLabel = subId ?? `${rec.layer}[${rec.rowIndex}].insert[${rec.insertIndex}]`
    if (subName !== SUBAGENT_ACP_PACKAGE) {
      errors.push(`ACP provider row "${rowLabel}" must use name "${SUBAGENT_ACP_PACKAGE}".`)
      continue
    }
    if (rec.scope === 'group') {
      warnings.push(
        `ACP provider row "${rowLabel}" is inside a group-targeted insert block; host-plane ACP providers belong in an untargeted root "- insert:" block.`,
      )
    }
    if (rec.overrideRefs.length > 0) {
      warnings.push(
        `ACP provider row "${rowLabel}" has subsequent top-level override row(s) (${rec.overrideRefs.map(o => o.rowLabel).join(', ')}).`,
      )
    }
    const cfg = eff.config
    if (!isJsTagMarker(cfg)) {
      validateCompleteAcpProviderConfig(cfg, rowLabel, errors)
    }
    const pn = effectiveProviderNameOf(cfg)
    if (pn.kind === 'static' && !isForbiddenObjectKey(pn.value) && ACP_SLUG_PATTERN.test(pn.value) && !RESERVED_SUBAGENT_PROVIDERS.has(pn.value)) {
      if (acpProviders.has(pn.value)) {
        errors.push(
          `Duplicate effective ACP providerName "${pn.value}" across "${acpProviders.get(pn.value).rowId}" and "${rowLabel}".`,
        )
      } else {
        acpProviders.set(pn.value, { rowId: rowLabel, cfg, rec })
      }
    }
  }

  // Pass 2 (R4-#11): Index ALL active `@deepseek-ai/dsh-tool-subagent` toolNames globally (including custom `spawn` tools!)
  // AND collect ALL tools targeting each ACP provider into deterministic lists (flagging >1 as explicit error!).
  const acpToolsByProvider = new Map() // providerName -> Array<{ rowId, toolName, rec }>
  const allSubagentToolNames = new Map() // toolName -> rowId (ALL active dsh-tool-subagent rows)

  for (const rec of composed.insertedEntries) {
    if (!rec.active) continue
    const eff = rec.effective
    const subId = rec.id
    const subName = typeof eff.name === 'string' ? eff.name : undefined
    const isAcpToolId = typeof subId === 'string' && subId.startsWith('tool-subagent-acp-')
    if (!isAcpToolId && subName !== TOOL_SUBAGENT_PACKAGE) continue

    const rowLabel = subId ?? `${rec.layer}[${rec.rowIndex}].insert[${rec.insertIndex}]`
    if (isAcpToolId && subName !== TOOL_SUBAGENT_PACKAGE) {
      errors.push(`ACP tool row "${rowLabel}" must use name "${TOOL_SUBAGENT_PACKAGE}".`)
      continue
    }

    const cfg = eff.config
    if (!isPlainRecord(cfg)) {
      if (isAcpToolId) errors.push(`ACP tool row "${rowLabel}" requires a config map.`)
      continue
    }

    // Track toolName across ALL active dsh-tool-subagent entries (even non-ACP custom `spawn` tools!)
    const effectiveToolName = hasOwn(cfg, 'toolName') && cfg.toolName !== undefined ? cfg.toolName : 'subagent'
    if (typeof effectiveToolName === 'string' && effectiveToolName.length > 0) {
      const existingOwner = allSubagentToolNames.get(effectiveToolName)
      if (existingOwner && existingOwner !== rowLabel) {
        errors.push(`Duplicate subagent toolName "${effectiveToolName}" across "${existingOwner}" and "${rowLabel}".`)
      } else {
        allSubagentToolNames.set(effectiveToolName, rowLabel)
      }
    }

    const targetsAcpProvider =
      isAcpToolId || (typeof cfg.provider === 'string' && acpProviders.has(cfg.provider))
    if (!targetsAcpProvider) continue

    if (rec.overrideRefs.length > 0) {
      warnings.push(
        `ACP tool row "${rowLabel}" has subsequent top-level override row(s) (${rec.overrideRefs.map(o => o.rowLabel).join(', ')}).`,
      )
    }

    if (!isJsTagMarker(cfg.provider) && (typeof cfg.provider !== 'string' || cfg.provider.trim() === '')) {
      errors.push(`ACP tool row "${rowLabel}": requires a non-empty "provider".`)
    } else if (typeof cfg.provider === 'string') {
      if (RESERVED_SUBAGENT_PROVIDERS.has(cfg.provider)) {
        errors.push(`ACP tool row "${rowLabel}": provider "${cfg.provider}" targets a built-in provider, not an ACP provider.`)
      }
      const list = acpToolsByProvider.get(cfg.provider) ?? []
      list.push({ rowId: rowLabel, toolName: cfg.toolName, rec })
      acpToolsByProvider.set(cfg.provider, list)
    }

    if (!isJsTagMarker(cfg.toolName)) {
      if (typeof cfg.toolName !== 'string' || isForbiddenObjectKey(cfg.toolName) || !ACP_TOOL_NAME_PATTERN.test(cfg.toolName)) {
        errors.push(`ACP tool row "${rowLabel}": invalid toolName "${String(cfg.toolName)}".`)
      } else if (RESERVED_TOOL_NAMES.has(cfg.toolName)) {
        errors.push(`ACP tool row "${rowLabel}": toolName "${cfg.toolName}" conflicts with a built-in tool.`)
      }
    }

    validateAcpToolConfigConstraints(cfg, rowLabel, errors)
  }

  for (const [provider, info] of acpProviders.entries()) {
    const matchedTools = acpToolsByProvider.get(provider) ?? []
    if (matchedTools.length === 0) {
      warnings.push(
        `ACP provider "${info.rowId}" (effective provider "${provider}") has no paired tool-subagent row targeting provider "${provider}".`,
      )
    } else if (matchedTools.length > 1) {
      errors.push(
        `Ambiguous ACP pairing: multiple tool rows (${matchedTools.map(t => t.rowId).join(', ')}) target ACP provider "${provider}".`,
      )
    }
  }
  for (const [provider, toolList] of acpToolsByProvider.entries()) {
    if (!acpProviders.has(provider)) {
      for (const info of toolList) {
        warnings.push(
          `ACP tool "${info.rowId}" references provider "${provider}", which has no paired ${SUBAGENT_ACP_PACKAGE} row with effective providerName "${provider}".`,
        )
      }
    }
  }

  // R4-#10: Validate BOTH per-layer rows AND effective `[profile, home]` MCP & LSP configs!
  const validateLayerIdRows = (seq, runtimeRows, layerPrefix) => {
    const reportedAmbiguous = new Set()
    const mcpLookup = findApplicableIdRows(seq, runtimeRows, 'mcp-manager', MCP_MANAGER_PACKAGE)
    for (const amb of mcpLookup.ambiguousRows) {
      if (!reportedAmbiguous.has(amb.index)) {
        reportedAmbiguous.add(amb.index)
        errors.push(`${layerPrefix}[${amb.index}]: ambiguous patch row (${amb.reason}).`)
      }
    }
    for (const mismatch of mcpLookup.mismatchedNameRows) {
      warnings.push(
        `${layerPrefix}[${mismatch.index}] targets id "mcp-manager" with mismatched name "${mismatch.name}" (expected "${MCP_MANAGER_PACKAGE}"); dsh-app-boot will skip it.`,
      )
    }
    if (mcpLookup.configRows.length > 1) {
      warnings.push(
        `Multiple applicable "config" rows target id "mcp-manager" at ${layerPrefix} rows [${mcpLookup.configRows.map(r => r.index).join(', ')}]; the last config row replaces earlier ones.`,
      )
    }
    for (const cfgRow of mcpLookup.configRows) {
      validateMcpManagerConfigObject(cfgRow.runtime.config, `${layerPrefix}[${cfgRow.index}]`, errors, warnings)
    }

    const lspLookup = findApplicableIdRows(seq, runtimeRows, 'apsis-lsp-auto', LSP_AUTO_PACKAGE)
    for (const amb of lspLookup.ambiguousRows) {
      if (!reportedAmbiguous.has(amb.index)) {
        reportedAmbiguous.add(amb.index)
        errors.push(`${layerPrefix}[${amb.index}]: ambiguous patch row (${amb.reason}).`)
      }
    }
    for (const mismatch of lspLookup.mismatchedNameRows) {
      warnings.push(
        `${layerPrefix}[${mismatch.index}] targets id "apsis-lsp-auto" with mismatched name "${mismatch.name}" (expected "${LSP_AUTO_PACKAGE}"); dsh-app-boot will skip it.`,
      )
    }
    if (lspLookup.configRows.length > 1) {
      warnings.push(
        `Multiple applicable "config" rows target id "apsis-lsp-auto" at ${layerPrefix} rows [${lspLookup.configRows.map(r => r.index).join(', ')}]; the last config row replaces earlier ones.`,
      )
    }
    for (const cfgRow of lspLookup.configRows) {
      validateLspAutoConfigObject(cfgRow.runtime.config, `${layerPrefix}[${cfgRow.index}]`, errors)
    }
  }

  if (exists && profileDoc) {
    validateLayerIdRows(profileDoc.contents, profileRuntime, 'Row ')
  }
  if (homeLayer.exists && homeLayer.doc) {
    validateLayerIdRows(homeLayer.doc.contents, homeLayer.runtime, '$DSH_HOME/cordis.patch.yml')
  }

  // Accurate effective `[profile, home]` summary counts (R4-#10)
  let mcpServerCount = 0
  let lspAutoConfigured = false
  try {
    const effMcp = resolveEffectiveIdConfigFromLayers(layers, 'mcp-manager', MCP_MANAGER_PACKAGE)
    if (effMcp.found && isPlainRecord(effMcp.config) && isPlainRecord(effMcp.config.servers)) {
      mcpServerCount = Object.keys(effMcp.config.servers).length
    }
  } catch {
    // already captured as error above
  }
  try {
    const effLsp = resolveEffectiveIdConfigFromLayers(layers, 'apsis-lsp-auto', LSP_AUTO_PACKAGE)
    lspAutoConfigured = effLsp.found
  } catch {
    // already captured as error above
  }

  return sanitizeOutputValue({
    ok: errors.length === 0,
    valid: errors.length === 0,
    exists: exists || homeLayer.exists,
    path: paths.patchPath,
    errors: errors.map(sanitizeDiagnosticText),
    warnings: warnings.map(sanitizeDiagnosticText),
    summary: {
      mcpServers: mcpServerCount,
      acpAgents: acpProviders.size,
      lspAutoConfigured,
    },
  })
}

// ---- MCP Operations ----

export function listMcpServers(options = {}) {
  const paths = resolveTargetPaths(options)
  const prof = readManagedFileSafely(paths.patchPath, 'patchPath', paths.userHomeDir, paths.platform)
  const home = loadHomePatchLayer(paths)
  if (!prof.exists && !home.exists) {
    return sanitizeOutputValue({
      ok: true,
      exists: false,
      scope: 'static-config',
      note: 'Static cordis.patch.yml snapshot only; verify live connectivity in Settings -> MCP Servers or via a real tool call.',
      path: paths.patchPath,
      servers: [],
    })
  }
  const layers = []
  if (prof.exists) {
    layers.push({ layer: 'profile', rows: parsePatchWithRuntime(prof.text, { requireSequence: true }).runtime })
  }
  if (home.exists) {
    layers.push({ layer: 'home', rows: home.runtime })
  }
  const { found, config } = resolveEffectiveIdConfigFromLayers(layers, 'mcp-manager', MCP_MANAGER_PACKAGE)
  if (!found || !isPlainRecord(config) || !isPlainRecord(config.servers)) {
    return sanitizeOutputValue({
      ok: true,
      exists: prof.exists,
      scope: 'static-config',
      note: 'Static cordis.patch.yml snapshot only; verify live connectivity in Settings -> MCP Servers or via a real tool call.',
      path: paths.patchPath,
      servers: [],
    })
  }
  const servers = Object.keys(config.servers).map((name) =>
    formatMcpServerForOutput(name, config.servers[name]),
  )
  return sanitizeOutputValue({
    ok: true,
    exists: prof.exists,
    scope: 'static-config',
    note: 'Static cordis.patch.yml snapshot only; verify live connectivity in Settings -> MCP Servers or via a real tool call.',
    path: paths.patchPath,
    servers,
  })
}

function resolveSingleMutableConfigRow(seq, runtimeRows, targetId, expectedPackageName) {
  const lookup = findApplicableIdRows(seq, runtimeRows, targetId, expectedPackageName)
  if (lookup.ambiguousRows.length > 0) {
    throw new Error(
      `Ambiguous patch row at index [${lookup.ambiguousRows[0].index}] (${lookup.ambiguousRows[0].reason}); refusing mutation.`,
    )
  }
  if (lookup.configRows.length > 1) {
    throw new Error(
      `Multiple applicable "config" rows found for id "${targetId}" at rows [${lookup.configRows.map(r => r.index).join(', ')}]. Consolidate them into a single config row before mutating.`,
    )
  }
  return lookup.configRows[0] ?? null
}

function applyMcpUpsertInMemory(paths, spec, options) {
  if (!isPlainRecord(spec)) {
    throw new Error('MCP server specification must be an object')
  }
  assertNoForbiddenOwnKeys(spec, 'mcp.upsert')
  if (!isValidMcpServerName(spec.name)) {
    throw new Error(
      `servers.${String(spec.name)}: server name must match ${String(MCP_SERVER_NAME_PATTERN)} and must not be a forbidden key (__proto__, __jsExpr)`,
    )
  }

  assertNoHomeOverrideForManagedId(paths, 'mcp-manager', MCP_MANAGER_PACKAGE)

  const { exists, text, rawBytes } = readManagedFileSafely(paths.patchPath, 'patchPath', paths.userHomeDir, paths.platform)
  const parsed = exists
    ? parsePatchWithRuntime(text, { requireSequence: true })
    : { doc: parsePatchDocument(''), runtime: [] }
  const doc = parsed.doc
  const beforeRuntime = exists ? cloneRuntimeValueNullProto(parsed.runtime) : null
  const seq = ensureTopLevelSeqForWrite(doc, exists)

  let row = resolveSingleMutableConfigRow(seq, parsed.runtime, 'mcp-manager', MCP_MANAGER_PACKAGE)
  let modifiedRowIdx
  let createdNewRow = false
  if (!row) {
    const newRow = createSafeYamlNode({
      id: 'mcp-manager',
      config: { servers: {} },
    })
    seq.add(newRow)
    modifiedRowIdx = seq.items.length - 1
    createdNewRow = true
    row = { index: modifiedRowIdx, node: newRow }
  } else {
    assertMutableNodeSafe(row.node, 'mcp-manager')
    modifiedRowIdx = row.index
  }

  const configMap = ensureMapChild(row.node, 'config', 'mcp-manager.config')
  const serversMap = ensureMapChild(configMap, 'servers', 'mcp-manager.config.servers')
  const existingPairHit = findPairByNormalizedKey(serversMap, spec.name)
  const existedBefore = existingPairHit !== null
  const replaceMode = Boolean(spec.replace)

  const touchedServerFields = new Set()
  let effectiveEntry
  let warnings
  let credentialRefs

  if (!existedBefore || replaceMode) {
    let replaceCandidate = spec
    if (existedBefore && replaceMode && isMap(existingPairHit.pair.value)) {
      const existingObj = nodeToJsSafe(existingPairHit.pair.value)
      if (isPlainRecord(existingObj)) {
        const merged = createNullProto()
        for (const key of Object.keys(spec)) {
          setSafeProp(merged, key, spec[key], 'mcp.upsert')
        }
        // D2-07: Never silently erase existing `toolLoading` or compatible `oauth` config during `--replace`
        if (
          merged.toolLoading === undefined &&
          hasOwn(existingObj, 'toolLoading') &&
          existingObj.toolLoading !== undefined
        ) {
          setSafeProp(merged, 'toolLoading', existingObj.toolLoading, 'mcp.upsert')
        }
        if (
          merged.oauth === undefined &&
          !merged.clearOAuth &&
          merged.transport === 'streamable-http' &&
          hasOwn(existingObj, 'oauth') &&
          existingObj.oauth !== undefined &&
          !hasStaticAuthorizationHeader(merged.headers)
        ) {
          setSafeProp(merged, 'oauth', existingObj.oauth, 'mcp.upsert')
        }
        replaceCandidate = merged
      }
    }
    const validated = validateMcpServerEntry(spec.name, replaceCandidate)
    effectiveEntry = validated.entry
    warnings = validated.warnings
    credentialRefs = validated.credentialRefs

    const nextNode = createSafeYamlNode(effectiveEntry)
    setPlainNode(serversMap, spec.name, nextNode, 'mcp-manager.config.servers', {
      allowReplaceTagged: replaceMode,
    })
  } else {
    const existingNode = existingPairHit.pair.value
    assertMutableNodeSafe(existingNode, `mcp-manager.config.servers.${spec.name}`)
    if (!isMap(existingNode)) {
      throw new Error(
        `Refusing to mutate non-mapping YAML node at "mcp-manager.config.servers.${spec.name}". Pass --replace to overwrite it explicitly.`,
      )
    }
    existingNode.flow = false

    const existingObj = nodeToJsSafe(existingNode)
    if (!isPlainRecord(existingObj)) {
      throw new Error(`Existing entry "servers.${spec.name}" is not a valid mapping.`)
    }
    const existingTransport = existingObj.transport
    if (existingTransport !== 'stdio' && existingTransport !== 'streamable-http') {
      throw new Error(
        `Existing entry "servers.${spec.name}" has invalid transport "${String(existingTransport)}". Pass --replace to overwrite it.`,
      )
    }
    if (spec.transport !== undefined && spec.transport !== existingTransport) {
      throw new Error(
        `Server "${spec.name}" currently uses transport "${existingTransport}"; pass --replace with the complete "${spec.transport}" configuration to switch transports.`,
      )
    }
    const transport = existingTransport

    if (transport === 'stdio') {
      if (spec.url !== undefined) throw new Error(`servers.${spec.name}: "url" is not allowed for transport "stdio"`)
      if (spec.headers !== undefined || spec.clearHeader) {
        throw new Error(`servers.${spec.name}: "headers" / "--clear-header" is not allowed for transport "stdio"`)
      }
      if (spec.oauth !== undefined || spec.clearOAuth) {
        throw new Error(`servers.${spec.name}: "oauth" / "--clear-oauth" is only allowed for transport "streamable-http"`)
      }
    } else {
      if (spec.command !== undefined) throw new Error(`servers.${spec.name}: "command" is not allowed for transport "streamable-http"`)
      if (spec.args !== undefined) throw new Error(`servers.${spec.name}: "args" is not allowed for transport "streamable-http"`)
      if (spec.env !== undefined || spec.clearEnv) {
        throw new Error(`servers.${spec.name}: "env" / "--clear-env" is not allowed for transport "streamable-http"`)
      }
      if (spec.cwd !== undefined) throw new Error(`servers.${spec.name}: "cwd" is not allowed for transport "streamable-http"`)
    }

    const entryPath = `mcp-manager.config.servers.${spec.name}`
    if (transport === 'stdio') {
      if (spec.command !== undefined) {
        setPlainScalar(existingNode, 'command', spec.command, entryPath)
        touchedServerFields.add('command')
      }
      if (spec.args !== undefined) {
        setPlainNode(existingNode, 'args', createSafeYamlNode(spec.args), entryPath)
        touchedServerFields.add('args')
      }
      if (spec.cwd !== undefined) {
        setPlainScalar(existingNode, 'cwd', spec.cwd, entryPath)
        touchedServerFields.add('cwd')
      }
      if (spec.clearEnv && hasNormalizedKey(existingNode, 'env')) {
        const prevEnv = getNodeByNormalizedKey(existingNode, 'env')
        assertSubtreeContainsNoJsTag(prevEnv, `${entryPath}.env`)
        if (!isMap(prevEnv)) {
          throw new Error(`Refusing to clear non-mapping "env" on "servers.${spec.name}" without --replace.`)
        }
        deleteByNormalizedKey(existingNode, 'env', entryPath)
        touchedServerFields.add('env')
      }
      if (spec.env !== undefined) {
        assertNoForbiddenOwnKeys(spec.env, `servers.${spec.name}.env`)
        const envMap = ensureMapChild(existingNode, 'env', `${entryPath}.env`)
        for (const k of Object.keys(spec.env)) {
          setPlainScalar(envMap, k, spec.env[k], `${entryPath}.env`)
        }
        touchedServerFields.add('env')
      }
    } else {
      if (spec.url !== undefined) {
        setPlainScalar(existingNode, 'url', spec.url.trim(), entryPath)
        touchedServerFields.add('url')
      }
      if (spec.clearHeader && hasNormalizedKey(existingNode, 'headers')) {
        const prevHeaders = getNodeByNormalizedKey(existingNode, 'headers')
        assertSubtreeContainsNoJsTag(prevHeaders, `${entryPath}.headers`)
        if (!isMap(prevHeaders)) {
          throw new Error(`Refusing to clear non-mapping "headers" on "servers.${spec.name}" without --replace.`)
        }
        deleteByNormalizedKey(existingNode, 'headers', entryPath)
        touchedServerFields.add('headers')
      }
      if (spec.headers !== undefined) {
        assertNoForbiddenOwnKeys(spec.headers, `servers.${spec.name}.headers`)
        const headersMap = ensureMapChild(existingNode, 'headers', `${entryPath}.headers`)
        for (const k of Object.keys(spec.headers)) {
          setPlainScalar(headersMap, k, spec.headers[k], `${entryPath}.headers`)
        }
        touchedServerFields.add('headers')
      }
      if (spec.clearOAuth && hasNormalizedKey(existingNode, 'oauth')) {
        const prevOAuth = getNodeByNormalizedKey(existingNode, 'oauth')
        assertSubtreeContainsNoJsTag(prevOAuth, `${entryPath}.oauth`)
        if (!isMap(prevOAuth)) {
          throw new Error(`Refusing to clear non-mapping "oauth" on "servers.${spec.name}" without --replace.`)
        }
        deleteByNormalizedKey(existingNode, 'oauth', entryPath)
        touchedServerFields.add('oauth')
      }
      if (spec.oauth !== undefined) {
        if (!isPlainRecord(spec.oauth)) {
          throw new Error(`servers.${spec.name}.oauth: must be an object`)
        }
        assertNoForbiddenOwnKeys(spec.oauth, `servers.${spec.name}.oauth`)
        const oauthMap = ensureMapChild(existingNode, 'oauth', `${entryPath}.oauth`)
        for (const k of Object.keys(spec.oauth)) {
          if (spec.oauth[k] !== undefined) {
            setPlainScalar(oauthMap, k, spec.oauth[k], `${entryPath}.oauth`)
          }
        }
        touchedServerFields.add('oauth')
      }
    }

    if (spec.toolLoading !== undefined) {
      setPlainScalar(existingNode, 'toolLoading', spec.toolLoading, entryPath)
      touchedServerFields.add('toolLoading')
    }
    if (spec.enabled !== undefined) {
      setPlainScalar(existingNode, 'enabled', spec.enabled, entryPath)
      touchedServerFields.add('enabled')
    }
    if (spec.startupTimeoutMs !== undefined) {
      setPlainScalar(existingNode, 'startupTimeoutMs', spec.startupTimeoutMs, entryPath)
      touchedServerFields.add('startupTimeoutMs')
    }
    if (spec.toolCallTimeoutMs !== undefined) {
      setPlainScalar(existingNode, 'toolCallTimeoutMs', spec.toolCallTimeoutMs, entryPath)
      touchedServerFields.add('toolCallTimeoutMs')
    }
    if (spec.closeTimeoutMs !== undefined) {
      setPlainScalar(existingNode, 'closeTimeoutMs', spec.closeTimeoutMs, entryPath)
      touchedServerFields.add('closeTimeoutMs')
    }
    if (spec.reconnect !== undefined) {
      setPlainNode(existingNode, 'reconnect', createSafeYamlNode(spec.reconnect), entryPath)
      touchedServerFields.add('reconnect')
    }

    if (needsExplicitStringQuoting(spec.name) && existingPairHit.pair.key.type !== Scalar.QUOTE_DOUBLE && existingPairHit.pair.key.type !== Scalar.QUOTE_SINGLE) {
      const quotedKey = createPlainScalar(spec.name)
      if (existingPairHit.pair.key.commentBefore !== undefined) quotedKey.commentBefore = existingPairHit.pair.key.commentBefore
      if (existingPairHit.pair.key.spaceBefore !== undefined) quotedKey.spaceBefore = existingPairHit.pair.key.spaceBefore
      existingPairHit.pair.key = quotedKey
    }

    const mergedObj = nodeToJsSafe(existingNode)
    const validated = validateMcpServerEntry(spec.name, mergedObj)
    effectiveEntry = validated.entry
    warnings = validated.warnings
    credentialRefs = validated.credentialRefs
  }

  // R4-#7: Full-document runtime verification + folded-scalar auto-repair, exempting ONLY the modified server/fields!
  const verified = finalizeAndVerifyDocument(doc, beforeRuntime, {
    isExempt(segs) {
      if (createdNewRow && segs[0] === modifiedRowIdx) return true
      if (segs[0] !== modifiedRowIdx) return false
      if (segs.length === 2 && segs[1] === 'config') return !hasOwn(beforeRuntime?.[modifiedRowIdx] ?? {}, 'config')
      if (segs.length === 3 && segs[1] === 'config' && segs[2] === 'servers') {
        return !hasOwn(beforeRuntime?.[modifiedRowIdx]?.config ?? {}, 'servers')
      }
      if (segs.length >= 4 && segs[1] === 'config' && segs[2] === 'servers' && segs[3] === spec.name) {
        if (!existedBefore || replaceMode) return true
        if (segs.length >= 5) return touchedServerFields.has(String(segs[4]))
      }
      return false
    },
  })

  const nextText = verified.nextText
  const changed = !exists || nextText !== text
  const sanitizedServer = formatMcpServerForOutput(spec.name, effectiveEntry)

  const response = sanitizeOutputValue({
    ok: true,
    action: existedBefore ? (replaceMode ? 'replaced' : 'updated') : 'created',
    name: spec.name,
    transport: effectiveEntry.transport,
    enabled: isJsTagMarker(effectiveEntry.enabled) ? REDACTED_JS_EXPR : effectiveEntry.enabled,
    credentialRefs,
    warnings: warnings.map(sanitizeDiagnosticText),
    dryRun: Boolean(options.dryRun),
    changed,
    path: paths.patchPath,
    ...(options.dryRun
      ? {
          preview: {
            target: `mcp-manager.config.servers.${spec.name}`,
            action: existedBefore ? (replaceMode ? 'replace' : 'update') : 'create',
            server: sanitizedServer,
          },
        }
      : {}),
  })

  return { response, nextText, rawBytes, changed }
}

export async function upsertMcpServer(spec, options = {}) {
  const initialPaths = resolveTargetPaths(options)
  if (options.dryRun) {
    return applyMcpUpsertInMemory(initialPaths, spec, options).response
  }
  return withProfileWriteLock(
    initialPaths.profileDir,
    async () => {
      const paths = resolveTargetPaths(options)
      const { response, nextText, rawBytes, changed } = applyMcpUpsertInMemory(paths, spec, options)
      if (changed) {
        await writePatchWithAtomicBackup(paths, nextText, rawBytes)
      }
      return response
    },
    options,
  )
}

export async function upsertMcpOAuthBridge(spec, options = {}) {
  if (!isPlainRecord(spec)) {
    throw new Error('OAuth bridge specification must be an object')
  }
  assertNoForbiddenOwnKeys(spec, 'mcp.upsert-oauth-bridge')
  const name = spec.name
  if (!isValidMcpServerName(name)) {
    throw new Error(
      `servers.${String(name)}: server name must match ${String(MCP_SERVER_NAME_PATTERN)} and must not be a forbidden key`,
    )
  }
  const rawUrl = spec.url
  if (!isValidOAuthBridgeUrl(rawUrl)) {
    throw new Error(
      `OAuth bridge URL for server "${name}" must be a valid https:// URL (or loopback http://localhost / http://127.0.0.1 for local development) without template tokens.`,
    )
  }
  const npxCommand = (spec.npxCommand ?? 'npx').trim()
  if (!npxCommand) {
    throw new Error('--npx-command must be a non-empty executable path or command name')
  }
  return upsertMcpServer(
    {
      name,
      transport: 'stdio',
      command: npxCommand,
      args: ['-y', 'mcp-remote', rawUrl.trim()],
      ...(spec.enabled !== undefined ? { enabled: spec.enabled } : {}),
      ...(spec.toolLoading !== undefined ? { toolLoading: spec.toolLoading } : {}),
      ...(spec.replace ? { replace: true } : {}),
      ...(spec.clearEnv ? { clearEnv: true } : {}),
      ...(spec.startupTimeoutMs !== undefined ? { startupTimeoutMs: spec.startupTimeoutMs } : {}),
      ...(spec.toolCallTimeoutMs !== undefined ? { toolCallTimeoutMs: spec.toolCallTimeoutMs } : {}),
      ...(spec.closeTimeoutMs !== undefined ? { closeTimeoutMs: spec.closeTimeoutMs } : {}),
    },
    options,
  )
}

function applyMcpRemoveInMemory(paths, name, options) {
  if (!isValidMcpServerName(name)) {
    throw new Error(`Invalid MCP server name "${String(name)}"`)
  }
  assertNoHomeOverrideForManagedId(paths, 'mcp-manager', MCP_MANAGER_PACKAGE)

  const { exists, text, rawBytes } = readManagedFileSafely(paths.patchPath, 'patchPath', paths.userHomeDir, paths.platform)
  if (!exists) {
    return {
      response: sanitizeOutputValue({
        ok: true,
        removed: false,
        name,
        dryRun: Boolean(options.dryRun),
        changed: false,
        path: paths.patchPath,
        ...(options.dryRun ? { preview: { target: `mcp-manager.config.servers.${name}`, action: 'remove', removed: false } } : {}),
      }),
      nextText: text,
      rawBytes,
      changed: false,
    }
  }
  const parsed = parsePatchWithRuntime(text, { requireSequence: true })
  const doc = parsed.doc
  const beforeRuntime = cloneRuntimeValueNullProto(parsed.runtime)
  const seq = ensureTopLevelSeqForWrite(doc, exists)
  const row = resolveSingleMutableConfigRow(seq, parsed.runtime, 'mcp-manager', MCP_MANAGER_PACKAGE)
  if (!row) {
    return {
      response: sanitizeOutputValue({
        ok: true,
        removed: false,
        name,
        dryRun: Boolean(options.dryRun),
        changed: false,
        path: paths.patchPath,
        ...(options.dryRun ? { preview: { target: `mcp-manager.config.servers.${name}`, action: 'remove', removed: false } } : {}),
      }),
      nextText: text,
      rawBytes,
      changed: false,
    }
  }
  assertMutableNodeSafe(row.node, 'mcp-manager')
  const configNode = getNodeByNormalizedKey(row.node, 'config')
  assertMutableNodeSafe(configNode, 'mcp-manager.config')
  if (!isMap(configNode)) {
    throw new Error('Refusing to mutate non-mapping or dynamic "mcp-manager.config"')
  }
  if (!hasNormalizedKey(configNode, 'servers')) {
    return {
      response: sanitizeOutputValue({
        ok: true,
        removed: false,
        name,
        dryRun: Boolean(options.dryRun),
        changed: false,
        path: paths.patchPath,
        ...(options.dryRun ? { preview: { target: `mcp-manager.config.servers.${name}`, action: 'remove', removed: false } } : {}),
      }),
      nextText: text,
      rawBytes,
      changed: false,
    }
  }
  const serversNode = getNodeByNormalizedKey(configNode, 'servers')
  assertMutableNodeSafe(serversNode, 'mcp-manager.config.servers')
  if (!isMap(serversNode)) {
    throw new Error('Refusing to mutate non-mapping or dynamic "mcp-manager.config.servers"')
  }
  const deleted = deleteByNormalizedKey(serversNode, name, 'mcp-manager.config.servers', { allowTaggedSubtree: true })
  if (!deleted) {
    return {
      response: sanitizeOutputValue({
        ok: true,
        removed: false,
        name,
        dryRun: Boolean(options.dryRun),
        changed: false,
        path: paths.patchPath,
        ...(options.dryRun ? { preview: { target: `mcp-manager.config.servers.${name}`, action: 'remove', removed: false } } : {}),
      }),
      nextText: text,
      rawBytes,
      changed: false,
    }
  }

  const verified = finalizeAndVerifyDocument(doc, beforeRuntime, {
    isExempt(segs) {
      return segs[0] === row.index && segs[1] === 'config' && segs[2] === 'servers' && segs[3] === name
    },
  })
  const nextText = verified.nextText
  const changed = nextText !== text

  return {
    response: sanitizeOutputValue({
      ok: true,
      removed: true,
      name,
      dryRun: Boolean(options.dryRun),
      changed,
      path: paths.patchPath,
      ...(options.dryRun ? { preview: { target: `mcp-manager.config.servers.${name}`, action: 'remove', removed: true } } : {}),
    }),
    nextText,
    rawBytes,
    changed,
  }
}

export async function removeMcpServer(name, options = {}) {
  const initialPaths = resolveTargetPaths(options)
  if (options.dryRun) {
    return applyMcpRemoveInMemory(initialPaths, name, options).response
  }
  return withProfileWriteLock(
    initialPaths.profileDir,
    async () => {
      const paths = resolveTargetPaths(options)
      const { response, nextText, rawBytes, changed } = applyMcpRemoveInMemory(paths, name, options)
      if (changed) {
        await writePatchWithAtomicBackup(paths, nextText, rawBytes)
      }
      return response
    },
    options,
  )
}

// ---- ACP External Subagent Operations (R4-#1, #2, #3, #4, #7, #11) ----

export function listAcpAgents(options = {}) {
  const paths = resolveTargetPaths(options)
  const prof = readManagedFileSafely(paths.patchPath, 'patchPath', paths.userHomeDir, paths.platform)
  const home = loadHomePatchLayer(paths)
  if (!prof.exists && !home.exists) {
    return sanitizeOutputValue({ ok: true, exists: false, path: paths.patchPath, agents: [] })
  }
  const layers = []
  if (prof.exists) {
    layers.push({ layer: 'profile', rows: parsePatchWithRuntime(prof.text, { requireSequence: true }).runtime })
  }
  if (home.exists) {
    layers.push({ layer: 'home', rows: home.runtime })
  }
  const composed = composePatchLayers(layers)
  if (composed.rowErrors.length > 0) {
    throw new Error(composed.rowErrors[0])
  }

  const providersByKey = new Map()
  for (const rec of composed.insertedEntries) {
    if (!rec.active) continue
    if (rec.effective.name !== SUBAGENT_ACP_PACKAGE) continue
    const cfg = rec.effective.config
    const pn = effectiveProviderNameOf(cfg)
    const key = pn.kind === 'static' ? pn.value : (rec.id ?? `dynamic:${rec.rowIndex}:${rec.insertIndex}`)
    const slug = rec.id && rec.id.startsWith('subagent-acp-')
      ? rec.id.slice('subagent-acp-'.length)
      : (pn.kind === 'static' ? pn.value : key)
    providersByKey.set(key, formatAcpProviderForOutput(slug, rec.id, cfg))
  }

  const toolsByProvider = new Map()
  for (const rec of composed.insertedEntries) {
    if (!rec.active) continue
    if (rec.effective.name !== TOOL_SUBAGENT_PACKAGE) continue
    const cfg = rec.effective.config
    const provider = isPlainRecord(cfg) && typeof cfg.provider === 'string' ? cfg.provider : ''
    const isAcpToolId = typeof rec.id === 'string' && rec.id.startsWith('tool-subagent-acp-')
    if (provider && (providersByKey.has(provider) || isAcpToolId)) {
      const list = toolsByProvider.get(provider) ?? []
      list.push({
        toolId: rec.id,
        provider,
        toolName: sanitizeOutputValue(cfg.toolName, 'toolName'),
        maxDepth: sanitizeOutputValue(cfg.maxDepth, 'maxDepth'),
      })
      toolsByProvider.set(provider, list)
    }
  }

  const allKeys = new Set([...providersByKey.keys(), ...toolsByProvider.keys()])
  const agents = [...allKeys].map((key) => {
    const p = providersByKey.get(key)
    const tList = toolsByProvider.get(key) ?? []
    const t = tList[0]
    return sanitizeOutputValue({
      name: p?.name ?? key,
      ...(p ?? { providerName: key }),
      ...(t ? { toolId: t.toolId, toolName: t.toolName, maxDepth: t.maxDepth } : {}),
      ...(tList.length > 1 ? { ambiguousTools: tList.map(x => x.toolId ?? '<unnamed>') } : {}),
      paired: Boolean(p && tList.length === 1),
    })
  })

  return sanitizeOutputValue({ ok: true, exists: prof.exists, path: paths.patchPath, agents })
}

function assertNoHomeAcpConflicts(paths, profileRuntime, candidateIds, candidateProviderNames, candidateToolNames) {
  const home = loadHomePatchLayer(paths)
  if (!home.exists) return home

  for (const id of candidateIds) {
    if (!id) continue
    const hits = findHomeOverridesForId(home.runtime, id, id.startsWith('subagent-acp-') ? SUBAGENT_ACP_PACKAGE : TOOL_SUBAGENT_PACKAGE)
    if (hits.length > 0) {
      throw new Error(
        `Refusing to mutate ACP row "${id}" in "${paths.patchPath}": home-level "${paths.homePatchPath}" ${hits[0].reason} at row [${hits[0].index}].`,
      )
    }
  }

  const combinedComposed = composePatchLayers([
    { layer: 'profile', rows: profileRuntime },
    { layer: 'home', rows: home.runtime },
  ])
  for (const rec of combinedComposed.insertedEntries) {
    if (!rec.active) continue
    const touchedByHome = rec.layer === 'home' || rec.overrideRefs.some(o => o.layer === 'home')
    if (!touchedByHome) continue
    const eff = rec.effective
    if (eff.name === SUBAGENT_ACP_PACKAGE) {
      const pn = effectiveProviderNameOf(eff.config)
      if (pn.kind === 'static' && candidateProviderNames.has(pn.value)) {
        throw new Error(
          `Refusing to mutate ACP provider "${pn.value}": home-level "${paths.homePatchPath}" defines or overrides active provider "${pn.value}".`,
        )
      }
    } else if (eff.name === TOOL_SUBAGENT_PACKAGE && isPlainRecord(eff.config)) {
      if (typeof eff.config.provider === 'string' && candidateProviderNames.has(eff.config.provider)) {
        throw new Error(
          `Refusing to mutate ACP provider "${eff.config.provider}": home-level "${paths.homePatchPath}" defines or overrides an active tool targeting it.`,
        )
      }
      const effToolName = hasOwn(eff.config, 'toolName') && eff.config.toolName !== undefined ? eff.config.toolName : 'subagent'
      if (typeof effToolName === 'string' && candidateToolNames.has(effToolName)) {
        throw new Error(
          `Refusing to mutate ACP toolName "${effToolName}": home-level "${paths.homePatchPath}" registers or overrides that toolName.`,
        )
      }
    }
  }

  return home
}

function applyAcpUpsertInMemory(paths, spec, options) {
  if (!isPlainRecord(spec)) {
    throw new Error('ACP specification must be an object')
  }
  assertNoForbiddenOwnKeys(spec, 'acp.upsert')
  const slug = spec.name
  if (typeof slug !== 'string' || isForbiddenObjectKey(slug) || !ACP_SLUG_PATTERN.test(slug)) {
    throw new Error(
      `ACP slug "${String(slug)}" must match ${String(ACP_SLUG_PATTERN)} and must not be a forbidden key`,
    )
  }

  const { exists, text, rawBytes } = readManagedFileSafely(paths.patchPath, 'patchPath', paths.userHomeDir, paths.platform)
  const parsed = exists
    ? parsePatchWithRuntime(text, { requireSequence: true })
    : { doc: parsePatchDocument(''), runtime: [] }
  const doc = parsed.doc
  const beforeRuntime = exists ? cloneRuntimeValueNullProto(parsed.runtime) : null
  const seq = ensureTopLevelSeqForWrite(doc, exists)
  const { rootBlocks, targetedBlocks } = classifyInsertBlocksAst(seq, parsed.runtime)

  const providerId = `subagent-acp-${slug}`
  const defaultToolId = `tool-subagent-acp-${slug}`

  const composed = composePatchLayers([{ layer: 'profile', rows: parsed.runtime }])
  if (composed.rowErrors.length > 0) {
    throw new Error(composed.rowErrors[0])
  }

  // R4-#3: Reject duplicate managed IDs instead of implicitly deduplicating!
  for (const checkId of [providerId, defaultToolId]) {
    if (composed.duplicateIds.has(checkId)) {
      const metas = composed.duplicateIds.get(checkId)
      throw new Error(
        `Duplicate rows with id "${checkId}" found (${metas.map(m => m.rowLabel).join(', ')}); consolidate duplicate IDs before mutating.`,
      )
    }
  }

  for (const block of targetedBlocks) {
    for (const item of block.runtimeItems) {
      if (isPlainRecord(item) && (item.id === providerId || item.id === defaultToolId)) {
        throw new Error(
          `Row "${item.id}" exists inside a group-targeted insert block (id: "${block.targetId}"); refusing to mutate non-root scope.`,
        )
      }
    }
  }

  let providerHit = null
  const allRootProviders = []
  const allActiveSubagentTools = []

  const astLookup = new Map()
  for (const block of rootBlocks) {
    for (let idx = 0; idx < block.insertSeq.items.length; idx += 1) {
      astLookup.set(`${block.rowIndex}:${idx}`, { block, idx, node: block.insertSeq.items[idx] })
    }
  }

  for (const rec of composed.insertedEntries) {
    const id = rec.id
    const pkgName = typeof rec.effective.name === 'string' ? rec.effective.name : undefined
    const loc = rec.scope === 'root' ? astLookup.get(`${rec.rowIndex}:${rec.insertIndex}`) : null

    if (rec.scope === 'root' && loc) {
      if (id === providerId) {
        if (pkgName !== SUBAGENT_ACP_PACKAGE) {
          throw new Error(
            `Refusing to mutate row "${providerId}": expected name "${SUBAGENT_ACP_PACKAGE}", found "${String(pkgName)}".`,
          )
        }
        providerHit = { ...loc, id, rec }
      }
      if (pkgName === SUBAGENT_ACP_PACKAGE) {
        const pn = effectiveProviderNameOf(rec.effective.config)
        allRootProviders.push({ ...loc, id, rec, providerNameInfo: pn })
      } else if (id === defaultToolId && pkgName !== TOOL_SUBAGENT_PACKAGE) {
        throw new Error(
          `Refusing to mutate row "${defaultToolId}": expected name "${TOOL_SUBAGENT_PACKAGE}", found "${String(pkgName)}".`,
        )
      }
    }

    if (pkgName === TOOL_SUBAGENT_PACKAGE && rec.active) {
      const cfg = rec.effective.config
      const effToolName = isPlainRecord(cfg) && hasOwn(cfg, 'toolName') && cfg.toolName !== undefined
        ? (typeof cfg.toolName === 'string' ? cfg.toolName : undefined)
        : 'subagent'
      allActiveSubagentTools.push({
        loc,
        scope: rec.scope,
        id,
        rec,
        provider: isPlainRecord(cfg) && typeof cfg.provider === 'string' ? cfg.provider : undefined,
        toolName: effToolName,
      })
    }
  }

  const replaceMode = Boolean(spec.replace)
  if (providerHit) {
    const pn = effectiveProviderNameOf(providerHit.rec.effective.config)
    // R4-#2: Reject provider with reserved built-in providerName (`spawn`, `fork`, `codex`, `claude-code`)!
    if (pn.kind === 'static' && RESERVED_SUBAGENT_PROVIDERS.has(pn.value)) {
      throw new Error(
        `Refusing to mutate ACP provider "${providerId}": effective providerName "${pn.value}" conflicts with built-in provider "${pn.value}".`,
      )
    }
    if (!replaceMode && (pn.kind === 'dynamic' || pn.kind === 'invalid')) {
      throw new Error(
        `Refusing to partially update ACP provider "${providerId}": providerName or config is dynamic or invalid; pass --replace to overwrite it explicitly.`,
      )
    }
  }

  const prevProviderNameInfo = providerHit ? effectiveProviderNameOf(providerHit.rec.effective.config) : { kind: 'static', value: slug }
  const prevEffectiveProviderName = prevProviderNameInfo.kind === 'static' ? prevProviderNameInfo.value : slug
  const effectiveProviderName = providerHit && !replaceMode ? prevEffectiveProviderName : slug

  const rootTools = allActiveSubagentTools.filter(t => t.scope === 'root' && t.loc)
  const lookupProviderName = providerHit ? prevEffectiveProviderName : effectiveProviderName
  const toolsMatchingProvider = rootTools.filter(t => t.provider === lookupProviderName)
  if (toolsMatchingProvider.length > 1) {
    throw new Error(
      `Ambiguous ACP pairing: multiple tool rows (${toolsMatchingProvider.map(t => t.id ?? '<unnamed>').join(', ')}) target provider "${lookupProviderName}".`,
    )
  }
  const toolById = rootTools.find(t => t.id === defaultToolId) ?? null
  if (toolById && toolById.provider !== lookupProviderName) {
    throw new Error(
      `Cross-paired ACP tool row "${defaultToolId}" currently targets provider "${String(toolById.provider)}", not "${lookupProviderName}"; refusing mutation.`,
    )
  }
  const toolHit = toolsMatchingProvider[0] ?? null
  // R4-#11: Preserve unnamed tool rows cleanly when updating in-place (assign `defaultToolId` only when creating a fresh tool row).
  const hasExistingToolId = Boolean(toolHit && toolHit.id)
  const effectiveToolId = toolHit ? toolHit.id : defaultToolId
  const effectiveToolLabel = effectiveToolId ?? '<unnamed-tool>'

  if (effectiveToolId && composed.duplicateIds.has(effectiveToolId)) {
    const metas = composed.duplicateIds.get(effectiveToolId)
    throw new Error(
      `Duplicate rows with id "${effectiveToolId}" found (${metas.map(m => m.rowLabel).join(', ')}); consolidate duplicate IDs before mutating.`,
    )
  }

  for (const [targetId, expectedPkg] of [
    [providerId, SUBAGENT_ACP_PACKAGE],
    ...(effectiveToolId ? [[effectiveToolId, TOOL_SUBAGENT_PACKAGE]] : []),
  ]) {
    const standalone = composed.standaloneOverridesById.get(targetId) ?? []
    const applicableOverrides = standalone.filter(
      (o) => !hasOwn(o.row, 'name') || !o.row.name || o.row.name === expectedPkg,
    )
    if (applicableOverrides.length > 0) {
      throw new Error(
        `ACP row "${targetId}" has top-level override row(s) (${applicableOverrides.map(o => o.rowLabel).join(', ')}); consolidate or remove them before mutating so runtime composition stays consistent.`,
      )
    }
  }

  const existedBefore = Boolean(providerHit || toolHit)
  const isUpdate = existedBefore && !replaceMode

  const validated = validateAcpSpec(spec, {
    isUpdate,
    allowOmittedCommand: isUpdate && Boolean(providerHit),
  })

  let effectiveToolName = validated.toolName
  if (effectiveToolName === undefined && toolHit?.toolName && toolHit.toolName !== 'subagent') {
    effectiveToolName = toolHit.toolName
  }
  if (effectiveToolName === undefined) {
    effectiveToolName = `subagent_${validated.slug.replace(/-/g, '_')}`
  }
  if (RESERVED_TOOL_NAMES.has(effectiveToolName) || !ACP_TOOL_NAME_PATTERN.test(effectiveToolName)) {
    throw new Error(`Invalid or reserved ACP toolName "${effectiveToolName}"`)
  }

  const homeLayer = assertNoHomeAcpConflicts(
    paths,
    parsed.runtime,
    [providerId, defaultToolId, ...(effectiveToolId ? [effectiveToolId] : [])],
    new Set([effectiveProviderName, prevEffectiveProviderName]),
    new Set([effectiveToolName]),
  )

  // R4-#11: Check toolName collision against ALL active subagent tools (including custom `spawn` tools!).
  for (const otherTool of allActiveSubagentTools) {
    if (toolHit && otherTool.rec === toolHit.rec) continue
    if (otherTool.toolName === effectiveToolName) {
      throw new Error(
        `ACP toolName "${effectiveToolName}" is already used by row "${otherTool.id ?? '<unnamed>'}". Choose a distinct --tool-name.`,
      )
    }
  }
  for (const otherProv of allRootProviders) {
    if (providerHit && otherProv.node === providerHit.node) continue
    if (otherProv.providerNameInfo.kind === 'static' && otherProv.providerNameInfo.value === effectiveProviderName) {
      throw new Error(
        `ACP providerName "${effectiveProviderName}" is already registered by row "${otherProv.id ?? '<unnamed>'}". Choose a distinct --name.`,
      )
    }
  }

  const buildFreshProviderRow = () => {
    const providerConfig = createNullProto()
    setSafeProp(providerConfig, 'providerName', effectiveProviderName, 'acp.config')
    setSafeProp(providerConfig, 'command', validated.command, 'acp.config')
    if (validated.args && validated.args.length > 0) {
      setSafeProp(providerConfig, 'args', validated.args, 'acp.config')
    }
    setSafeProp(providerConfig, 'permission', validated.permission ?? 'reject', 'acp.config')
    if (validated.env && Object.keys(validated.env).length > 0) {
      setSafeProp(providerConfig, 'env', validated.env, 'acp.config')
    }
    if (validated.disposeGraceMs !== undefined) {
      setSafeProp(providerConfig, 'disposeGraceMs', validated.disposeGraceMs, 'acp.config')
    }
    if (validated.disposeEofGraceMs !== undefined) {
      setSafeProp(providerConfig, 'disposeEofGraceMs', validated.disposeEofGraceMs, 'acp.config')
    }
    return createSafeYamlNode({
      id: providerId,
      name: SUBAGENT_ACP_PACKAGE,
      config: providerConfig,
    })
  }

  const buildFreshToolRow = (idToWrite) => {
    const obj = createNullProto()
    if (idToWrite) setSafeProp(obj, 'id', idToWrite, 'acp.tool')
    setSafeProp(obj, 'name', TOOL_SUBAGENT_PACKAGE, 'acp.tool')
    setSafeProp(
      obj,
      'config',
      {
        provider: effectiveProviderName,
        toolName: effectiveToolName,
        maxDepth: 'provider-managed',
      },
      'acp.tool',
    )
    return createSafeYamlNode(obj)
  }

  let finalProviderNode
  let finalToolNode
  const modifiedInsertRows = new Set()
  const modifiedInsertItemKeys = new Set() // `${rowIndex}:${insertIndex}`

  if (providerHit) {
    assertMutableNodeSafe(providerHit.block.insertSeq, 'insert')
    assertMutableNodeSafe(providerHit.node, providerId)
    modifiedInsertItemKeys.add(`${providerHit.block.rowIndex}:${providerHit.idx}`)
    if (replaceMode) {
      const nextNode = buildFreshProviderRow()
      if (providerHit.node.commentBefore) nextNode.commentBefore = providerHit.node.commentBefore
      if (providerHit.node.spaceBefore) nextNode.spaceBefore = providerHit.node.spaceBefore
      providerHit.block.insertSeq.items[providerHit.idx] = nextNode
      finalProviderNode = nextNode
    } else {
      const cfgMap = ensureMapChild(providerHit.node, 'config', `${providerId}.config`)
      if (hasNormalizedKey(cfgMap, 'providerName')) {
        setPlainScalar(cfgMap, 'providerName', effectiveProviderName, `${providerId}.config`)
      }
      if (validated.command !== undefined) setPlainScalar(cfgMap, 'command', validated.command, `${providerId}.config`)
      if (validated.args !== undefined) setPlainNode(cfgMap, 'args', createSafeYamlNode(validated.args), `${providerId}.config`)
      if (validated.permission !== undefined) setPlainScalar(cfgMap, 'permission', validated.permission, `${providerId}.config`)
      if (spec.clearEnv && hasNormalizedKey(cfgMap, 'env')) {
        const prevEnv = getNodeByNormalizedKey(cfgMap, 'env')
        assertSubtreeContainsNoJsTag(prevEnv, `${providerId}.config.env`)
        if (!isMap(prevEnv)) {
          throw new Error(`Refusing to clear non-mapping "env" on "${providerId}" without --replace.`)
        }
        deleteByNormalizedKey(cfgMap, 'env', `${providerId}.config`)
      }
      if (validated.env !== undefined) {
        const envMap = ensureMapChild(cfgMap, 'env', `${providerId}.config.env`)
        for (const ek of Object.keys(validated.env)) {
          setPlainScalar(envMap, ek, validated.env[ek], `${providerId}.config.env`)
        }
      }
      if (validated.disposeGraceMs !== undefined) setPlainScalar(cfgMap, 'disposeGraceMs', validated.disposeGraceMs, `${providerId}.config`)
      if (validated.disposeEofGraceMs !== undefined) setPlainScalar(cfgMap, 'disposeEofGraceMs', validated.disposeEofGraceMs, `${providerId}.config`)
      finalProviderNode = providerHit.node
    }
  }

  if (toolHit) {
    assertMutableNodeSafe(toolHit.loc.block.insertSeq, 'insert')
    assertMutableNodeSafe(toolHit.loc.node, effectiveToolLabel)
    modifiedInsertItemKeys.add(`${toolHit.loc.block.rowIndex}:${toolHit.loc.idx}`)
    if (replaceMode) {
      const nextNode = buildFreshToolRow(hasExistingToolId ? effectiveToolId : defaultToolId)
      if (toolHit.loc.node.commentBefore) nextNode.commentBefore = toolHit.loc.node.commentBefore
      if (toolHit.loc.node.spaceBefore) nextNode.spaceBefore = toolHit.loc.node.spaceBefore
      toolHit.loc.block.insertSeq.items[toolHit.loc.idx] = nextNode
      finalToolNode = nextNode
    } else {
      const cfgMap = ensureMapChild(toolHit.loc.node, 'config', `${effectiveToolLabel}.config`)
      setPlainScalar(cfgMap, 'provider', effectiveProviderName, `${effectiveToolLabel}.config`)
      setPlainScalar(cfgMap, 'toolName', effectiveToolName, `${effectiveToolLabel}.config`)
      setPlainScalar(cfgMap, 'maxDepth', 'provider-managed', `${effectiveToolLabel}.config`)
      finalToolNode = toolHit.loc.node
    }
  }

  if (!providerHit || !toolHit) {
    let targetInsertSeq
    let targetBlockRowIdx
    if (providerHit) {
      targetInsertSeq = providerHit.block.insertSeq
      targetBlockRowIdx = providerHit.block.rowIndex
    } else if (toolHit) {
      targetInsertSeq = toolHit.loc.block.insertSeq
      targetBlockRowIdx = toolHit.loc.block.rowIndex
    } else if (rootBlocks.length > 0) {
      targetInsertSeq = rootBlocks[rootBlocks.length - 1].insertSeq
      targetBlockRowIdx = rootBlocks[rootBlocks.length - 1].rowIndex
    } else {
      const insertWrapper = createSafeYamlNode({ insert: [] })
      seq.add(insertWrapper)
      targetBlockRowIdx = seq.items.length - 1
      targetInsertSeq = getNodeByNormalizedKey(insertWrapper, 'insert')
    }
    assertMutableNodeSafe(targetInsertSeq, 'insert')
    targetInsertSeq.flow = false
    modifiedInsertRows.add(targetBlockRowIdx)

    if (!providerHit && !toolHit) {
      finalProviderNode = buildFreshProviderRow()
      finalToolNode = buildFreshToolRow(defaultToolId)
      targetInsertSeq.add(finalProviderNode)
      targetInsertSeq.add(finalToolNode)
    } else if (providerHit && !toolHit) {
      finalToolNode = buildFreshToolRow(defaultToolId)
      targetInsertSeq.items.splice(providerHit.idx + 1, 0, finalToolNode)
    } else if (!providerHit && toolHit) {
      finalProviderNode = buildFreshProviderRow()
      targetInsertSeq.items.splice(toolHit.loc.idx, 0, finalProviderNode)
    }
  }

  // R4-#4: Validate the COMPLETE resulting ACP provider config AND tool config before serializing!
  const finalProviderCfg = nodeToJsSafe(getNodeByNormalizedKey(finalProviderNode, 'config'))
  const providerErrors = []
  validateCompleteAcpProviderConfig(finalProviderCfg, providerId, providerErrors)
  if (providerErrors.length > 0) {
    throw new Error(providerErrors[0])
  }
  const finalToolCfg = nodeToJsSafe(getNodeByNormalizedKey(finalToolNode, 'config'))
  const toolConstraintErrors = []
  validateAcpToolConfigConstraints(finalToolCfg, effectiveToolLabel, toolConstraintErrors)
  if (toolConstraintErrors.length > 0) {
    throw new Error(toolConstraintErrors[0])
  }

  // R4-#1 & R4-#7: Full-document runtime check + folded-scalar repair + joint `[candidateProfile, home]` active composition check!
  const verified = finalizeAndVerifyDocument(doc, beforeRuntime, {
    isExempt(segs) {
      if (modifiedInsertRows.has(segs[0])) return true
      if (segs.length >= 3 && segs[1] === 'insert' && modifiedInsertItemKeys.has(`${segs[0]}:${segs[2]}`)) {
        return true
      }
      return false
    },
    postVerify(afterProfileRuntime) {
      const layers = [{ layer: 'profile', rows: afterProfileRuntime }]
      if (homeLayer.exists) layers.push({ layer: 'home', rows: homeLayer.runtime })
      const afterComp = composePatchLayers(layers)
      if (afterComp.rowErrors.length > 0) {
        throw new Error(`Post-serialize verification failed: ${afterComp.rowErrors[0]}`)
      }
      const activeProviders = afterComp.insertedEntries.filter((rec) => {
        if (!rec.active || rec.effective.name !== SUBAGENT_ACP_PACKAGE) return false
        const pn = effectiveProviderNameOf(rec.effective.config)
        return pn.kind === 'static' && pn.value === effectiveProviderName
      })
      if (activeProviders.length !== 1) {
        throw new Error(
          `Post-serialize verification failed: expected exactly 1 active ACP provider for "${effectiveProviderName}", found ${activeProviders.length}`,
        )
      }
      const activeProv = activeProviders[0]
      if (activeProv.id !== providerId) {
        throw new Error(
          `Post-serialize verification failed: active ACP provider for "${effectiveProviderName}" is "${String(activeProv.id)}", not "${providerId}"`,
        )
      }
      if (validated.permission !== undefined && activeProv.effective.config?.permission !== validated.permission) {
        throw new Error(`Post-serialize verification failed: effective composed permission mismatch for "${providerId}"`)
      }
      if (validated.command !== undefined && activeProv.effective.config?.command !== validated.command) {
        throw new Error(`Post-serialize verification failed: effective composed command mismatch for "${providerId}"`)
      }
      if (validated.args !== undefined && !strictRuntimeEqual(activeProv.effective.config?.args ?? [], validated.args)) {
        throw new Error(`Post-serialize verification failed: effective composed args mismatch for "${providerId}"`)
      }

      const activeTools = afterComp.insertedEntries.filter(
        rec =>
          rec.active &&
          rec.effective.name === TOOL_SUBAGENT_PACKAGE &&
          isPlainRecord(rec.effective.config) &&
          rec.effective.config.provider === effectiveProviderName,
      )
      if (activeTools.length !== 1) {
        throw new Error(
          `Post-serialize verification failed: expected exactly 1 active ACP tool for provider "${effectiveProviderName}", found ${activeTools.length}`,
        )
      }
      const activeTool = activeTools[0]
      if (activeTool.effective.config.toolName !== effectiveToolName || activeTool.effective.config.maxDepth !== 'provider-managed') {
        throw new Error(`Post-serialize verification failed: effective composed tool mismatch for "${effectiveProviderName}"`)
      }
    },
  })

  const nextText = verified.nextText
  const changed = !exists || nextText !== text
  const finalPermission = isJsTagMarker(finalProviderCfg.permission)
    ? REDACTED_JS_EXPR
    : (finalProviderCfg.permission ?? 'reject')
  const reportedToolId = !replaceMode && toolHit && !hasExistingToolId ? undefined : (effectiveToolId ?? defaultToolId)

  const response = sanitizeOutputValue({
    ok: true,
    action: existedBefore ? (replaceMode ? 'replaced' : 'updated') : 'created',
    name: validated.slug,
    providerId,
    providerName: effectiveProviderName,
    ...(reportedToolId ? { toolId: reportedToolId } : {}),
    toolName: effectiveToolName,
    permission: finalPermission,
    warnings: validated.warnings.map(sanitizeDiagnosticText),
    dryRun: Boolean(options.dryRun),
    changed,
    path: paths.patchPath,
    ...(options.dryRun
      ? {
          preview: {
            target: `insert[${providerId}, ${reportedToolId ?? '<unnamed-tool>'}]`,
            action: existedBefore ? (replaceMode ? 'replace' : 'update') : 'create',
            provider: formatAcpProviderForOutput(validated.slug, providerId, finalProviderCfg),
            tool: {
              ...(reportedToolId ? { id: reportedToolId } : {}),
              name: TOOL_SUBAGENT_PACKAGE,
              provider: effectiveProviderName,
              toolName: effectiveToolName,
              maxDepth: 'provider-managed',
            },
          },
        }
      : {}),
  })

  return { response, nextText, rawBytes, changed }
}

export async function upsertAcpAgent(spec, options = {}) {
  const initialPaths = resolveTargetPaths(options)
  if (options.dryRun) {
    return applyAcpUpsertInMemory(initialPaths, spec, options).response
  }
  return withProfileWriteLock(
    initialPaths.profileDir,
    async () => {
      const paths = resolveTargetPaths(options)
      const { response, nextText, rawBytes, changed } = applyAcpUpsertInMemory(paths, spec, options)
      if (changed) {
        await writePatchWithAtomicBackup(paths, nextText, rawBytes)
      }
      return response
    },
    options,
  )
}

function applyAcpRemoveInMemory(paths, slug, options) {
  if (typeof slug !== 'string' || isForbiddenObjectKey(slug) || !ACP_SLUG_PATTERN.test(slug)) {
    throw new Error(`Invalid ACP slug "${String(slug)}"`)
  }
  if (RESERVED_SUBAGENT_PROVIDERS.has(slug)) {
    throw new Error(`Refusing to remove reserved built-in subagent provider "${slug}".`)
  }

  const providerId = `subagent-acp-${slug}`
  const defaultToolId = `tool-subagent-acp-${slug}`

  const { exists, text, rawBytes } = readManagedFileSafely(paths.patchPath, 'patchPath', paths.userHomeDir, paths.platform)
  if (!exists) {
    assertNoHomeAcpConflicts(paths, [], [providerId, defaultToolId], new Set([slug]), new Set())
    return {
      response: sanitizeOutputValue({
        ok: true,
        removed: false,
        removedIds: [],
        name: slug,
        dryRun: Boolean(options.dryRun),
        changed: false,
        path: paths.patchPath,
        ...(options.dryRun ? { preview: { target: `insert[${providerId}, ${defaultToolId}]`, action: 'remove', removed: false, removedIds: [] } } : {}),
      }),
      nextText: text,
      rawBytes,
      changed: false,
    }
  }

  const parsed = parsePatchWithRuntime(text, { requireSequence: true })
  const doc = parsed.doc
  const beforeRuntime = cloneRuntimeValueNullProto(parsed.runtime)
  const seq = ensureTopLevelSeqForWrite(doc, exists)
  const { rootBlocks, targetedBlocks } = classifyInsertBlocksAst(seq, parsed.runtime)
  const composed = composePatchLayers([{ layer: 'profile', rows: parsed.runtime }])
  if (composed.rowErrors.length > 0) {
    throw new Error(composed.rowErrors[0])
  }

  // R4-#3: Reject duplicate managed IDs instead of implicitly deleting duplicates!
  for (const checkId of [providerId, defaultToolId]) {
    if (composed.duplicateIds.has(checkId)) {
      const metas = composed.duplicateIds.get(checkId)
      throw new Error(
        `Duplicate rows with id "${checkId}" found (${metas.map(m => m.rowLabel).join(', ')}); consolidate duplicate IDs before removing.`,
      )
    }
  }

  for (const block of targetedBlocks) {
    for (const item of block.runtimeItems) {
      if (isPlainRecord(item) && (item.id === providerId || item.id === defaultToolId)) {
        throw new Error(
          `Refusing to remove "${item.id}" inside group-targeted insert block (id: "${block.targetId}").`,
        )
      }
    }
  }

  let ownedProviderRec = null
  const otherProvidersByName = new Map()
  for (const rec of composed.insertedEntries) {
    if (rec.scope !== 'root') continue
    if (rec.id === providerId) {
      if (rec.effective.name !== SUBAGENT_ACP_PACKAGE) {
        throw new Error(
          `Refusing to remove row "${providerId}": expected name "${SUBAGENT_ACP_PACKAGE}", found "${String(rec.effective.name)}".`,
        )
      }
      ownedProviderRec = rec
    } else if (rec.effective.name === SUBAGENT_ACP_PACKAGE) {
      const pn = effectiveProviderNameOf(rec.effective.config)
      if (pn.kind === 'static') {
        otherProvidersByName.set(pn.value, rec.id ?? '<unnamed>')
      }
    }
  }

  if (!ownedProviderRec && otherProvidersByName.has(slug)) {
    throw new Error(
      `Refusing to remove ACP provider "${slug}": registered under non-standard row id "${otherProvidersByName.get(slug)}" instead of "${providerId}".`,
    )
  }

  // R4-#2: Remove implicit orphan tool deletion when no unique established non-reserved ACP provider owns the tool!
  if (!ownedProviderRec) {
    for (const rec of composed.insertedEntries) {
      if (rec.scope !== 'root') continue
      if (rec.id === defaultToolId) {
        if (rec.effective.name !== TOOL_SUBAGENT_PACKAGE) {
          throw new Error(
            `Refusing to remove row "${defaultToolId}": expected name "${TOOL_SUBAGENT_PACKAGE}", found "${String(rec.effective.name)}".`,
          )
        }
        const cfg = rec.effective.config
        const toolProv = isPlainRecord(cfg) && typeof cfg.provider === 'string' ? cfg.provider : undefined
        if (toolProv && toolProv !== slug) {
          throw new Error(
            `Refusing to remove cross-paired tool row "${defaultToolId}": it targets provider "${toolProv}", not "${slug}".`,
          )
        }
      }
    }
    assertNoHomeAcpConflicts(paths, parsed.runtime, [providerId, defaultToolId], new Set([slug]), new Set())
    return {
      response: sanitizeOutputValue({
        ok: true,
        removed: false,
        removedIds: [],
        name: slug,
        dryRun: Boolean(options.dryRun),
        changed: false,
        path: paths.patchPath,
        ...(options.dryRun ? { preview: { target: `insert[${providerId}, ${defaultToolId}]`, action: 'remove', removed: false, removedIds: [] } } : {}),
      }),
      nextText: text,
      rawBytes,
      changed: false,
    }
  }

  const pn = effectiveProviderNameOf(ownedProviderRec.effective.config)
  if (pn.kind !== 'static') {
    throw new Error(
      `Refusing to remove ACP provider "${providerId}": providerName or config is dynamic or invalid and cannot be safely paired.`,
    )
  }
  const effectiveProviderName = pn.value
  // R4-#2: Reject provider with reserved built-in providerName (`spawn`, `fork`, `codex`, `claude-code`)!
  if (RESERVED_SUBAGENT_PROVIDERS.has(effectiveProviderName)) {
    throw new Error(
      `Refusing to remove ACP provider "${providerId}": effective providerName "${effectiveProviderName}" conflicts with reserved built-in provider "${effectiveProviderName}".`,
    )
  }
  if (ownedProviderRec.overrideRefs.length > 0) {
    throw new Error(
      `ACP provider row "${providerId}" has subsequent top-level override row(s) (${ownedProviderRec.overrideRefs.map(o => o.rowLabel).join(', ')}); remove those override rows first.`,
    )
  }

  // R4-#11: Consistent multi-tool ambiguity refusal on `remove` too!
  const matchedToolRecs = []
  for (const rec of composed.insertedEntries) {
    if (rec.scope !== 'root') continue
    if (rec.id === defaultToolId && rec.effective.name !== TOOL_SUBAGENT_PACKAGE) {
      throw new Error(
        `Refusing to remove row "${defaultToolId}": expected name "${TOOL_SUBAGENT_PACKAGE}", found "${String(rec.effective.name)}".`,
      )
    }
    if (rec.effective.name !== TOOL_SUBAGENT_PACKAGE) continue
    const cfg = rec.effective.config
    const toolProv = isPlainRecord(cfg) && typeof cfg.provider === 'string' ? cfg.provider : undefined

    if (rec.id === defaultToolId && toolProv !== effectiveProviderName) {
      throw new Error(
        `Refusing to remove cross-paired tool row "${defaultToolId}": it targets provider "${String(toolProv)}", not "${effectiveProviderName}".`,
      )
    }
    if (toolProv === effectiveProviderName) {
      matchedToolRecs.push(rec)
    }
  }

  if (matchedToolRecs.length > 1) {
    throw new Error(
      `Ambiguous ACP pairing: multiple tool rows (${matchedToolRecs.map(r => r.id ?? '<unnamed>').join(', ')}) target provider "${effectiveProviderName}"; refusing removal.`,
    )
  }

  const targetToolLocs = new Set()
  const targetToolIds = []
  for (const rec of matchedToolRecs) {
    if (rec.overrideRefs.length > 0) {
      throw new Error(
        `ACP tool row "${rec.id ?? '<unnamed>'}" has subsequent top-level override row(s) (${rec.overrideRefs.map(o => o.rowLabel).join(', ')}); remove those override rows first.`,
      )
    }
    targetToolLocs.add(`${rec.rowIndex}:${rec.insertIndex}`)
    if (rec.id) targetToolIds.push(rec.id)
  }

  const homeLayer = assertNoHomeAcpConflicts(
    paths,
    parsed.runtime,
    [providerId, defaultToolId, ...targetToolIds],
    new Set([effectiveProviderName, slug]),
    new Set(),
  )

  const removedIds = []
  const emptiedBlockRowIndices = new Set()
  const modifiedBlockRowIndices = new Set()

  for (const block of rootBlocks) {
    const initialLen = block.insertSeq.items.length
    for (let i = block.insertSeq.items.length - 1; i >= 0; i -= 1) {
      const item = block.insertSeq.items[i]
      const rt = block.runtimeItems[i]
      if (!isMap(item) || !isPlainRecord(rt)) continue
      const id = typeof rt.id === 'string' ? rt.id : undefined

      if (id === providerId) {
        assertMutableNodeSafe(block.insertSeq, 'insert')
        assertMutableNodeSafe(item, providerId)
        block.insertSeq.items.splice(i, 1)
        removedIds.push(id)
        modifiedBlockRowIndices.add(block.rowIndex)
      } else if (targetToolLocs.has(`${block.rowIndex}:${i}`)) {
        assertMutableNodeSafe(block.insertSeq, 'insert')
        assertMutableNodeSafe(item, id ?? 'tool-subagent')
        block.insertSeq.items.splice(i, 1)
        removedIds.push(id ?? `tool:${effectiveProviderName}`)
        modifiedBlockRowIndices.add(block.rowIndex)
      }
    }
    if (initialLen > 0 && block.insertSeq.items.length === 0) {
      emptiedBlockRowIndices.add(block.rowIndex)
    }
  }

  const sortedEmptied = [...emptiedBlockRowIndices].sort((a, b) => b - a)
  for (const rowIdx of sortedEmptied) {
    seq.items.splice(rowIdx, 1)
  }

  const verified = finalizeAndVerifyDocument(doc, beforeRuntime, {
    mapBeforeRowIndex(beforeIdx) {
      if (emptiedBlockRowIndices.has(beforeIdx)) return null
      let removedBefore = 0
      for (const r of emptiedBlockRowIndices) {
        if (r < beforeIdx) removedBefore += 1
      }
      return beforeIdx - removedBefore
    },
    isExempt(segs) {
      return modifiedBlockRowIndices.has(segs[0])
    },
    postVerify(afterProfileRuntime) {
      const layers = [{ layer: 'profile', rows: afterProfileRuntime }]
      if (homeLayer.exists) layers.push({ layer: 'home', rows: homeLayer.runtime })
      const afterComp = composePatchLayers(layers)
      const remainingActiveProvs = afterComp.insertedEntries.filter((rec) => {
        if (!rec.active || rec.effective.name !== SUBAGENT_ACP_PACKAGE) return false
        const pnAfter = effectiveProviderNameOf(rec.effective.config)
        return pnAfter.kind === 'static' && pnAfter.value === effectiveProviderName
      })
      if (remainingActiveProvs.length > 0) {
        throw new Error(
          `Post-serialize verification failed: active ACP provider for "${effectiveProviderName}" still remains after removal`,
        )
      }
    },
  })

  const nextText = verified.nextText
  const changed = removedIds.length > 0 && nextText !== text
  const orderedRemoved = removedIds.reverse()

  return {
    response: sanitizeOutputValue({
      ok: true,
      removed: orderedRemoved.length > 0,
      removedIds: orderedRemoved,
      name: slug,
      dryRun: Boolean(options.dryRun),
      changed,
      path: paths.patchPath,
      ...(options.dryRun
        ? {
            preview: {
              target: `insert[${providerId}, ${defaultToolId}]`,
              action: 'remove',
              removed: orderedRemoved.length > 0,
              removedIds: orderedRemoved,
            },
          }
        : {}),
    }),
    nextText,
    rawBytes,
    changed,
  }
}

export async function removeAcpAgent(slug, options = {}) {
  const initialPaths = resolveTargetPaths(options)
  if (options.dryRun) {
    return applyAcpRemoveInMemory(initialPaths, slug, options).response
  }
  return withProfileWriteLock(
    initialPaths.profileDir,
    async () => {
      const paths = resolveTargetPaths(options)
      const { response, nextText, rawBytes, changed } = applyAcpRemoveInMemory(paths, slug, options)
      if (changed) {
        await writePatchWithAtomicBackup(paths, nextText, rawBytes)
      }
      return response
    },
    options,
  )
}

// ---- LSP Auto-Detection Config Operations (R4-#7, R4-#14) ----

function normalizeLspServerId(rawId) {
  if (typeof rawId !== 'string' || rawId.trim() === '' || /[\r\n\0]/.test(rawId)) {
    throw new Error('--server must be a non-empty language group id (e.g. typescript, python, rust, go, cpp, lua, java, zig)')
  }
  const trimmed = rawId.trim()
  if (isForbiddenObjectKey(trimmed)) {
    throw new Error(`Invalid server id "${trimmed}"`)
  }
  return trimmed
}

function lspIdCanonicalKeys(id) {
  const lower = id.trim().toLowerCase()
  const keys = new Set([lower])
  if (lower.startsWith(KNOWN_LSP_AUTO_PROVIDER_PREFIX)) {
    const bare = lower.slice(KNOWN_LSP_AUTO_PROVIDER_PREFIX.length)
    if (KNOWN_LSP_AUTO_GROUP_SET.has(bare)) keys.add(bare)
  } else if (KNOWN_LSP_AUTO_GROUP_SET.has(lower)) {
    keys.add(`${KNOWN_LSP_AUTO_PROVIDER_PREFIX}${lower}`)
  }
  return keys
}

function isKnownLspAutoId(id) {
  const lower = id.trim().toLowerCase()
  if (KNOWN_LSP_AUTO_GROUP_SET.has(lower)) return true
  if (lower.startsWith(KNOWN_LSP_AUTO_PROVIDER_PREFIX)) {
    return KNOWN_LSP_AUTO_GROUP_SET.has(lower.slice(KNOWN_LSP_AUTO_PROVIDER_PREFIX.length))
  }
  return false
}

function readLspSummaryFromRuntimeConfig(cfg) {
  if (!isPlainRecord(cfg)) {
    return { enabled: true, disabledServers: [] }
  }
  const enabledVal = isJsTagMarker(cfg.enabled)
    ? REDACTED_JS_EXPR
    : (typeof cfg.enabled === 'boolean' ? cfg.enabled : true)
  const disabledList = isJsTagMarker(cfg.disabledServers)
    ? REDACTED_JS_EXPR
    : (Array.isArray(cfg.disabledServers)
        ? cfg.disabledServers
            .map(item => (isJsTagMarker(item) ? REDACTED_JS_EXPR : (typeof item === 'string' ? sanitizeDiagnosticText(item) : undefined)))
            .filter(val => typeof val === 'string')
        : [])
  const probeVal = !hasOwn(cfg, 'probeTimeoutMs') || cfg.probeTimeoutMs === undefined
    ? undefined
    : (isJsTagMarker(cfg.probeTimeoutMs)
        ? REDACTED_JS_EXPR
        : (typeof cfg.probeTimeoutMs === 'number' ? cfg.probeTimeoutMs : undefined))
  return {
    enabled: enabledVal,
    disabledServers: disabledList,
    ...(probeVal !== undefined ? { probeTimeoutMs: probeVal } : {}),
  }
}

export function showLspConfig(options = {}) {
  const paths = resolveTargetPaths(options)
  const prof = readManagedFileSafely(paths.patchPath, 'patchPath', paths.userHomeDir, paths.platform)
  const home = loadHomePatchLayer(paths)
  if (!prof.exists && !home.exists) {
    return sanitizeOutputValue({
      ok: true,
      exists: false,
      configured: false,
      enabled: true,
      disabledServers: [],
      path: paths.patchPath,
    })
  }
  const layers = []
  if (prof.exists) {
    layers.push({ layer: 'profile', rows: parsePatchWithRuntime(prof.text, { requireSequence: true }).runtime })
  }
  if (home.exists) {
    layers.push({ layer: 'home', rows: home.runtime })
  }
  const { found, config } = resolveEffectiveIdConfigFromLayers(layers, 'apsis-lsp-auto', LSP_AUTO_PACKAGE)
  if (!found) {
    return sanitizeOutputValue({
      ok: true,
      exists: prof.exists,
      configured: false,
      enabled: true,
      disabledServers: [],
      path: paths.patchPath,
    })
  }
  const summary = readLspSummaryFromRuntimeConfig(config)
  return sanitizeOutputValue({
    ok: true,
    exists: prof.exists,
    configured: true,
    enabled: summary.enabled,
    disabledServers: summary.disabledServers,
    ...(summary.probeTimeoutMs !== undefined ? { probeTimeoutMs: summary.probeTimeoutMs } : {}),
    path: paths.patchPath,
  })
}

function applyLspMutationInMemory(paths, mutation, options) {
  assertNoHomeOverrideForManagedId(paths, 'apsis-lsp-auto', LSP_AUTO_PACKAGE)

  const warnings = []
  const { exists, text, rawBytes } = readManagedFileSafely(paths.patchPath, 'patchPath', paths.userHomeDir, paths.platform)
  const parsed = exists
    ? parsePatchWithRuntime(text, { requireSequence: true })
    : { doc: parsePatchDocument(''), runtime: [] }
  const doc = parsed.doc
  const beforeRuntime = exists ? cloneRuntimeValueNullProto(parsed.runtime) : null
  const seq = ensureTopLevelSeqForWrite(doc, exists)

  let row = resolveSingleMutableConfigRow(seq, parsed.runtime, 'apsis-lsp-auto', LSP_AUTO_PACKAGE)
  if (mutation.kind === 'enable') {
    normalizeLspServerId(mutation.server)
    if (!exists || !row) {
      return {
        response: sanitizeOutputValue({
          ok: true,
          enabled: true,
          disabledServers: [],
          warnings,
          dryRun: Boolean(options.dryRun),
          changed: false,
          path: paths.patchPath,
          ...(options.dryRun
            ? {
                preview: {
                  target: 'apsis-lsp-auto.config',
                  action: 'enable',
                  before: { enabled: true, disabledServers: [] },
                  after: { enabled: true, disabledServers: [] },
                },
              }
            : {}),
        }),
        nextText: text,
        rawBytes,
        changed: false,
      }
    }
  }

  const beforeSummary = row ? readLspSummaryFromRuntimeConfig(row.runtime.config) : { enabled: true, disabledServers: [] }

  let modifiedRowIdx
  let createdNewRow = false
  if (!row) {
    const createdRow = createSafeYamlNode({ id: 'apsis-lsp-auto', config: {} })
    seq.add(createdRow)
    modifiedRowIdx = seq.items.length - 1
    createdNewRow = true
    row = { index: modifiedRowIdx, node: createdRow }
  } else {
    assertMutableNodeSafe(row.node, 'apsis-lsp-auto')
    modifiedRowIdx = row.index
  }
  const configMap = ensureMapChild(row.node, 'config', 'apsis-lsp-auto.config')
  const modifiedConfigKey = mutation.kind === 'set-enabled' ? 'enabled' : 'disabledServers'

  if (mutation.kind === 'set-enabled') {
    if (typeof mutation.enabled !== 'boolean') {
      throw new Error('lsp set-enabled requires a boolean ("true" or "false")')
    }
    setPlainScalar(configMap, 'enabled', mutation.enabled, 'apsis-lsp-auto.config')
  } else if (mutation.kind === 'disable') {
    const serverId = normalizeLspServerId(mutation.server)
    if (!isKnownLspAutoId(serverId)) {
      warnings.push(
        `"${serverId}" is not one of the 8 built-in auto-detected LSP groups (${KNOWN_LSP_AUTO_GROUPS.join(', ')}).`,
      )
    }
    let disabledSeq
    if (!hasNormalizedKey(configMap, 'disabledServers')) {
      disabledSeq = new YAMLSeq()
      disabledSeq.flow = false
      configMap.items.push(new Pair(createPlainScalar('disabledServers'), disabledSeq))
    } else {
      const existingNode = getNodeByNormalizedKey(configMap, 'disabledServers')
      assertMutableNodeSafe(existingNode, 'apsis-lsp-auto.config.disabledServers')
      if (!isSeq(existingNode)) {
        throw new Error('Refusing to overwrite non-sequence or dynamic YAML node at "apsis-lsp-auto.config.disabledServers".')
      }
      disabledSeq = existingNode
      disabledSeq.flow = false
    }

    // R4-#14: Skip tagged `!!js` / non-scalar members when scanning `disabledServers`, preserving them untouched!
    const currentList = disabledSeq.items
      .filter(item => isScalar(item) && !isJsTaggedScalar(item))
      .map(item => evalFailsafeScalar(item))
      .filter(val => typeof val === 'string')
    const targetKeys = lspIdCanonicalKeys(serverId)
    const alreadyPresent = currentList.some(entry => targetKeys.has(entry.trim().toLowerCase()))
    if (!alreadyPresent) {
      disabledSeq.add(createPlainScalar(serverId))
    }
  } else if (mutation.kind === 'enable') {
    const serverId = normalizeLspServerId(mutation.server)
    if (hasNormalizedKey(configMap, 'disabledServers')) {
      const existingNode = getNodeByNormalizedKey(configMap, 'disabledServers')
      assertMutableNodeSafe(existingNode, 'apsis-lsp-auto.config.disabledServers')
      if (!isSeq(existingNode)) {
        throw new Error('Refusing to overwrite non-sequence or dynamic YAML node at "apsis-lsp-auto.config.disabledServers".')
      }
      const targetKeys = lspIdCanonicalKeys(serverId)
      for (let i = existingNode.items.length - 1; i >= 0; i -= 1) {
        const item = existingNode.items[i]
        if (isJsTaggedScalar(item)) continue
        const coerced = isScalar(item) ? evalFailsafeScalar(item) : undefined
        const str = typeof coerced === 'string' ? coerced.trim().toLowerCase() : ''
        if (targetKeys.has(str)) {
          existingNode.items.splice(i, 1)
        }
      }
    }
  } else {
    throw new Error(`Unsupported LSP mutation kind "${String(mutation.kind)}"`)
  }

  const verified = finalizeAndVerifyDocument(doc, beforeRuntime, {
    isExempt(segs) {
      if (createdNewRow && segs[0] === modifiedRowIdx) return true
      if (segs[0] !== modifiedRowIdx) return false
      if (segs.length === 2 && segs[1] === 'config') return !hasOwn(beforeRuntime?.[modifiedRowIdx] ?? {}, 'config')
      return segs.length >= 3 && segs[1] === 'config' && segs[2] === modifiedConfigKey
    },
  })

  const nextText = verified.nextText
  const changed = !exists || nextText !== text
  const afterSummary = readLspSummaryFromRuntimeConfig(verified.runtime[modifiedRowIdx]?.config)

  return {
    response: sanitizeOutputValue({
      ok: true,
      enabled: afterSummary.enabled,
      disabledServers: afterSummary.disabledServers,
      ...(afterSummary.probeTimeoutMs !== undefined ? { probeTimeoutMs: afterSummary.probeTimeoutMs } : {}),
      warnings,
      dryRun: Boolean(options.dryRun),
      changed,
      path: paths.patchPath,
      ...(options.dryRun
        ? {
            preview: {
              target: 'apsis-lsp-auto.config',
              action: mutation.kind,
              before: { enabled: beforeSummary.enabled, disabledServers: beforeSummary.disabledServers },
              after: { enabled: afterSummary.enabled, disabledServers: afterSummary.disabledServers },
            },
          }
        : {}),
    }),
    nextText,
    rawBytes,
    changed,
  }
}

export async function mutateLspConfig(mutation, options = {}) {
  const initialPaths = resolveTargetPaths(options)
  if (options.dryRun) {
    return applyLspMutationInMemory(initialPaths, mutation, options).response
  }
  return withProfileWriteLock(
    initialPaths.profileDir,
    async () => {
      const paths = resolveTargetPaths(options)
      const { response, nextText, rawBytes, changed } = applyLspMutationInMemory(paths, mutation, options)
      if (changed) {
        await writePatchWithAtomicBackup(paths, nextText, rawBytes)
      }
      return response
    },
    options,
  )
}

// ---------------------------------------------------------------------------
// CLI Argument Parser & Per-Subcommand Flag Whitelist Runner (R1-#4, R2-#5, R3-#4)
// ---------------------------------------------------------------------------

function parseBooleanArg(raw, flagName) {
  if (raw === 'true') return true
  if (raw === 'false') return false
  throw new Error(`${flagName} must be "true" or "false"`)
}

function parseIntArg(raw, flagName) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new Error(`${flagName} must be a positive integer`)
  }
  const parsed = Number(raw.trim())
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${flagName} must be a positive integer`)
  }
  return parsed
}

function parseKeyValueArg(raw, flagName) {
  const eqIdx = raw.indexOf('=')
  if (eqIdx <= 0) {
    throw new Error(`${flagName} expects KEY=VAL`)
  }
  const key = raw.slice(0, eqIdx)
  const val = raw.slice(eqIdx + 1)
  if (key.trim() === '' || isForbiddenObjectKey(key)) {
    throw new Error(`${flagName}: forbidden or invalid key "${key}"`)
  }
  return [key, val]
}

const VALUE_FLAGS = new Set([
  '--home',
  '--name',
  '--transport',
  '--command',
  '--arg',
  '--env',
  '--cwd',
  '--url',
  '--header',
  '--enabled',
  '--tool-loading',
  '--oauth-credential-key',
  '--oauth-client-id',
  '--oauth-scope',
  '--oauth-request-timeout-ms',
  '--oauth-authorization-timeout-ms',
  '--startup-timeout-ms',
  '--tool-call-timeout-ms',
  '--close-timeout-ms',
  '--npx-command',
  '--permission',
  '--tool-name',
  '--server',
])

const REPEATABLE_FLAGS = new Set(['--arg', '--env', '--header'])

const BOOLEAN_FLAGS = new Set([
  '--dry-run',
  '--json',
  '--replace',
  '--clear-env',
  '--clear-header',
  '--clear-oauth',
  '--help',
  '-h',
])

const ALL_HELPER_FLAGS = new Set([...VALUE_FLAGS, ...BOOLEAN_FLAGS])

const READONLY_COMMON_FLAGS = ['--home', '--json', '--help', '-h']
const MUTATING_COMMON_FLAGS = ['--home', '--dry-run', '--json', '--help', '-h']

const SUBCOMMAND_ALLOWED_FLAGS = Object.freeze({
  validate: new Set(READONLY_COMMON_FLAGS),
  'mcp list': new Set(READONLY_COMMON_FLAGS),
  'mcp upsert': new Set([
    ...MUTATING_COMMON_FLAGS,
    '--name',
    '--transport',
    '--command',
    '--arg',
    '--env',
    '--cwd',
    '--url',
    '--header',
    '--enabled',
    '--tool-loading',
    '--oauth-credential-key',
    '--oauth-client-id',
    '--oauth-scope',
    '--oauth-request-timeout-ms',
    '--oauth-authorization-timeout-ms',
    '--startup-timeout-ms',
    '--tool-call-timeout-ms',
    '--close-timeout-ms',
    '--replace',
    '--clear-env',
    '--clear-header',
    '--clear-oauth',
  ]),
  'mcp upsert-oauth-bridge': new Set([
    ...MUTATING_COMMON_FLAGS,
    '--name',
    '--url',
    '--npx-command',
    '--enabled',
    '--tool-loading',
    '--startup-timeout-ms',
    '--tool-call-timeout-ms',
    '--close-timeout-ms',
    '--replace',
    '--clear-env',
  ]),
  'mcp remove': new Set([...MUTATING_COMMON_FLAGS, '--name']),
  'acp list': new Set(READONLY_COMMON_FLAGS),
  'acp upsert': new Set([
    ...MUTATING_COMMON_FLAGS,
    '--name',
    '--command',
    '--arg',
    '--permission',
    '--env',
    '--tool-name',
    '--replace',
    '--clear-env',
  ]),
  'acp remove': new Set([...MUTATING_COMMON_FLAGS, '--name']),
  'lsp show': new Set(READONLY_COMMON_FLAGS),
  'lsp disable': new Set([...MUTATING_COMMON_FLAGS, '--server']),
  'lsp enable': new Set([...MUTATING_COMMON_FLAGS, '--server']),
  'lsp set-enabled': new Set([...MUTATING_COMMON_FLAGS, '--enabled']),
})

function assertAllowedFlagsForSubcommand(flags, repeated, commandLabel) {
  const allowed = SUBCOMMAND_ALLOWED_FLAGS[commandLabel]
  if (!allowed) return
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) {
      throw new Error(`Option "${key}" is not supported by "${commandLabel}"`)
    }
  }
  for (const key of Object.keys(repeated)) {
    if (repeated[key].length > 0 && !allowed.has(key)) {
      throw new Error(`Option "${key}" is not supported by "${commandLabel}"`)
    }
  }
}

function recognizedHelperFlagPrefix(token) {
  if (ALL_HELPER_FLAGS.has(token)) return token
  if (token.startsWith('--') && token.includes('=')) {
    const flagPart = token.slice(0, token.indexOf('='))
    if (ALL_HELPER_FLAGS.has(flagPart)) return flagPart
  }
  return null
}

export function parseCliArgs(argv) {
  const positionals = []
  const flags = createNullProto()
  const repeated = {
    '--arg': [],
    '--env': [],
    '--header': [],
  }

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--') {
      throw new Error('Unexpected "--" separator; pass literal flag values inline (e.g. --arg=--dry-run)')
    }
    if (BOOLEAN_FLAGS.has(token)) {
      flags[token] = true
      continue
    }

    let flagName = token
    let inlineValue
    if (token.startsWith('--') && token.includes('=')) {
      const eq = token.indexOf('=')
      flagName = token.slice(0, eq)
      inlineValue = token.slice(eq + 1)
      if (BOOLEAN_FLAGS.has(flagName)) {
        throw new Error(`Boolean option "${flagName}" does not accept an inline value`)
      }
    }

    if (VALUE_FLAGS.has(flagName)) {
      let value
      if (inlineValue !== undefined) {
        value = inlineValue
      } else {
        if (i + 1 >= argv.length) {
          throw new Error(`Option "${flagName}" is missing a value`)
        }
        const nextToken = argv[i + 1]
        if (nextToken === '--') {
          throw new Error(
            `Option "${flagName}" is missing a value (followed by "--"; use ${flagName}=-- to pass a literal "--")`,
          )
        }
        const helperFlagName = recognizedHelperFlagPrefix(nextToken)
        if (helperFlagName !== null) {
          throw new Error(
            `Option "${flagName}" is missing a value (followed by helper option "${helperFlagName}"; use ${flagName}=<value> to pass a literal value)`,
          )
        }
        value = nextToken
        i += 1
      }
      if (REPEATABLE_FLAGS.has(flagName)) {
        repeated[flagName].push(value)
      } else {
        flags[flagName] = value
      }
      continue
    }

    if (token.startsWith('-')) {
      const displayFlag = token.includes('=') ? token.slice(0, token.indexOf('=')) : token
      throw new Error(`Unknown option: ${displayFlag}`)
    }
    positionals.push(token)
  }

  return { positionals, flags, repeated }
}

function assertExactPositionals(positionals, expectedCount, commandLabel) {
  if (positionals.length !== expectedCount) {
    throw new Error(`Unexpected trailing argument(s) for "${commandLabel}"`)
  }
}

function usageText() {
  return [
    'Usage: node apsis-config-helper.mjs [--home <dir>] [--dry-run] [--json] <command> ...',
    '',
    'Commands:',
    '  validate',
    '  mcp list                    (static cordis.patch.yml config only; does not probe live runtime)',
    '  mcp upsert --name <name> [--transport <stdio|streamable-http>]',
    '             [--command <cmd>] [--arg <arg>...] [--env KEY=VAL...] [--cwd <dir>]',
    '             [--url <url>] [--header KEY=VAL...] [--enabled true|false]',
    '             [--tool-loading eager|on-demand]',
    '             [--oauth-credential-key <key>] [--oauth-client-id <id>] [--oauth-scope <scope>]',
    '             [--oauth-request-timeout-ms N] [--oauth-authorization-timeout-ms N]',
    '             [--startup-timeout-ms N] [--tool-call-timeout-ms N] [--close-timeout-ms N]',
    '             [--replace] [--clear-env] [--clear-header] [--clear-oauth]',
    '  mcp upsert-oauth-bridge --name <name> --url <https-url> [--npx-command npx] [--enabled true|false]',
    '                          [--tool-loading eager|on-demand]',
    '                          [--startup-timeout-ms N] [--tool-call-timeout-ms N] [--close-timeout-ms N]',
    '                          [--replace] [--clear-env]',
    '  mcp remove --name <name>',
    '  acp list',
    '  acp upsert --name <slug> [--command <cmd>] [--arg <arg>...] [--permission reject|allow]',
    '             [--env KEY=VAL...] [--tool-name <toolName>] [--replace] [--clear-env]',
    '  acp remove --name <slug>',
    '  lsp show',
    '  lsp disable --server <id>',
    '  lsp enable --server <id>',
    '  lsp set-enabled <true|false>',
    '',
    'Notes:',
    '  - Target home defaults to $DSH_HOME (automatically set inside Apsis sessions; never defaults to ~/.dsh).',
    '  - Use --home <dir> ONLY for intentional cross-profile administration outside an Apsis session.',
    '  - To pass a literal value that matches a helper flag (e.g. --dry-run), use --arg=--dry-run.',
    '  - Acquires <profileDir>/package.json.lock (shared with DSH Settings) and commits atomically with .bak backup.',
  ].join('\n')
}

function buildRecordFromPairs(pairs, flagName) {
  const out = createNullProto()
  for (const item of pairs) {
    const [k, v] = parseKeyValueArg(item, flagName)
    setSafeProp(out, k, v, flagName)
  }
  return out
}

export async function runCli(argv, envOptions = {}) {
  const { positionals, flags, repeated } = parseCliArgs(argv)
  const asJson = Boolean(flags['--json'])
  if (flags['--help'] || flags['-h'] || positionals.length === 0) {
    return {
      exitCode: positionals.length === 0 && !flags['--help'] && !flags['-h'] ? 1 : 0,
      asJson,
      result: { ok: true, usage: usageText() },
      text: usageText(),
    }
  }

  const options = {
    homeDir: flags['--home'] ?? envOptions.homeDir,
    userHomeDir: envOptions.userHomeDir,
    platform: envOptions.platform,
    dryRun: Boolean(flags['--dry-run']),
    lockWaitMs: envOptions.lockWaitMs,
  }

  const [domain, subcmd, restArg] = positionals

  if (domain === 'validate') {
    assertExactPositionals(positionals, 1, 'validate')
    assertAllowedFlagsForSubcommand(flags, repeated, 'validate')
    const res = validatePatch(options)
    return { exitCode: res.ok ? 0 : 1, asJson, result: sanitizeOutputValue(res) }
  }

  if (domain === 'mcp') {
    if (subcmd === 'list') {
      assertExactPositionals(positionals, 2, 'mcp list')
      assertAllowedFlagsForSubcommand(flags, repeated, 'mcp list')
      const res = listMcpServers(options)
      return { exitCode: 0, asJson, result: sanitizeOutputValue(res) }
    }
    if (subcmd === 'upsert') {
      assertExactPositionals(positionals, 2, 'mcp upsert')
      assertAllowedFlagsForSubcommand(flags, repeated, 'mcp upsert')
      const spec = createNullProto()
      setSafeProp(spec, 'name', flags['--name'], 'mcp.upsert')
      if (flags['--transport'] !== undefined) setSafeProp(spec, 'transport', flags['--transport'], 'mcp.upsert')
      if (flags['--command'] !== undefined) setSafeProp(spec, 'command', flags['--command'], 'mcp.upsert')
      if (repeated['--arg'].length > 0) setSafeProp(spec, 'args', repeated['--arg'], 'mcp.upsert')
      if (repeated['--env'].length > 0) setSafeProp(spec, 'env', buildRecordFromPairs(repeated['--env'], '--env'), 'mcp.upsert')
      if (flags['--cwd'] !== undefined) setSafeProp(spec, 'cwd', flags['--cwd'], 'mcp.upsert')
      if (flags['--url'] !== undefined) setSafeProp(spec, 'url', flags['--url'], 'mcp.upsert')
      if (repeated['--header'].length > 0) setSafeProp(spec, 'headers', buildRecordFromPairs(repeated['--header'], '--header'), 'mcp.upsert')
      if (flags['--enabled'] !== undefined) setSafeProp(spec, 'enabled', parseBooleanArg(flags['--enabled'], '--enabled'), 'mcp.upsert')
      if (flags['--tool-loading'] !== undefined) setSafeProp(spec, 'toolLoading', flags['--tool-loading'], 'mcp.upsert')
      if (
        flags['--oauth-credential-key'] !== undefined ||
        flags['--oauth-client-id'] !== undefined ||
        flags['--oauth-scope'] !== undefined ||
        flags['--oauth-request-timeout-ms'] !== undefined ||
        flags['--oauth-authorization-timeout-ms'] !== undefined
      ) {
        const oauthObj = createNullProto()
        if (flags['--oauth-credential-key'] !== undefined) {
          setSafeProp(oauthObj, 'credentialKey', flags['--oauth-credential-key'], 'mcp.upsert.oauth')
        }
        if (flags['--oauth-client-id'] !== undefined) {
          setSafeProp(oauthObj, 'clientId', flags['--oauth-client-id'], 'mcp.upsert.oauth')
        }
        if (flags['--oauth-scope'] !== undefined) {
          setSafeProp(oauthObj, 'scope', flags['--oauth-scope'], 'mcp.upsert.oauth')
        }
        if (flags['--oauth-request-timeout-ms'] !== undefined) {
          setSafeProp(
            oauthObj,
            'requestTimeoutMs',
            parseIntArg(flags['--oauth-request-timeout-ms'], '--oauth-request-timeout-ms'),
            'mcp.upsert.oauth',
          )
        }
        if (flags['--oauth-authorization-timeout-ms'] !== undefined) {
          setSafeProp(
            oauthObj,
            'authorizationTimeoutMs',
            parseIntArg(
              flags['--oauth-authorization-timeout-ms'],
              '--oauth-authorization-timeout-ms',
            ),
            'mcp.upsert.oauth',
          )
        }
        setSafeProp(spec, 'oauth', oauthObj, 'mcp.upsert')
      }
      if (flags['--startup-timeout-ms'] !== undefined) setSafeProp(spec, 'startupTimeoutMs', parseIntArg(flags['--startup-timeout-ms'], '--startup-timeout-ms'), 'mcp.upsert')
      if (flags['--tool-call-timeout-ms'] !== undefined) setSafeProp(spec, 'toolCallTimeoutMs', parseIntArg(flags['--tool-call-timeout-ms'], '--tool-call-timeout-ms'), 'mcp.upsert')
      if (flags['--close-timeout-ms'] !== undefined) setSafeProp(spec, 'closeTimeoutMs', parseIntArg(flags['--close-timeout-ms'], '--close-timeout-ms'), 'mcp.upsert')
      if (flags['--replace']) setSafeProp(spec, 'replace', true, 'mcp.upsert')
      if (flags['--clear-env']) setSafeProp(spec, 'clearEnv', true, 'mcp.upsert')
      if (flags['--clear-header']) setSafeProp(spec, 'clearHeader', true, 'mcp.upsert')
      if (flags['--clear-oauth']) setSafeProp(spec, 'clearOAuth', true, 'mcp.upsert')
      const res = await upsertMcpServer(spec, options)
      return { exitCode: 0, asJson, result: sanitizeOutputValue(res) }
    }
    if (subcmd === 'upsert-oauth-bridge') {
      assertExactPositionals(positionals, 2, 'mcp upsert-oauth-bridge')
      assertAllowedFlagsForSubcommand(flags, repeated, 'mcp upsert-oauth-bridge')
      const spec = createNullProto()
      setSafeProp(spec, 'name', flags['--name'], 'mcp.upsert-oauth-bridge')
      setSafeProp(spec, 'url', flags['--url'], 'mcp.upsert-oauth-bridge')
      if (flags['--npx-command'] !== undefined) setSafeProp(spec, 'npxCommand', flags['--npx-command'], 'mcp.upsert-oauth-bridge')
      if (flags['--enabled'] !== undefined) setSafeProp(spec, 'enabled', parseBooleanArg(flags['--enabled'], '--enabled'), 'mcp.upsert-oauth-bridge')
      if (flags['--tool-loading'] !== undefined) setSafeProp(spec, 'toolLoading', flags['--tool-loading'], 'mcp.upsert-oauth-bridge')
      if (flags['--replace']) setSafeProp(spec, 'replace', true, 'mcp.upsert-oauth-bridge')
      if (flags['--clear-env']) setSafeProp(spec, 'clearEnv', true, 'mcp.upsert-oauth-bridge')
      if (flags['--startup-timeout-ms'] !== undefined) setSafeProp(spec, 'startupTimeoutMs', parseIntArg(flags['--startup-timeout-ms'], '--startup-timeout-ms'), 'mcp.upsert-oauth-bridge')
      if (flags['--tool-call-timeout-ms'] !== undefined) setSafeProp(spec, 'toolCallTimeoutMs', parseIntArg(flags['--tool-call-timeout-ms'], '--tool-call-timeout-ms'), 'mcp.upsert-oauth-bridge')
      if (flags['--close-timeout-ms'] !== undefined) setSafeProp(spec, 'closeTimeoutMs', parseIntArg(flags['--close-timeout-ms'], '--close-timeout-ms'), 'mcp.upsert-oauth-bridge')
      const res = await upsertMcpOAuthBridge(spec, options)
      return { exitCode: 0, asJson, result: sanitizeOutputValue(res) }
    }
    if (subcmd === 'remove') {
      assertExactPositionals(positionals, 2, 'mcp remove')
      assertAllowedFlagsForSubcommand(flags, repeated, 'mcp remove')
      const res = await removeMcpServer(flags['--name'], options)
      return { exitCode: 0, asJson, result: sanitizeOutputValue(res) }
    }
    throw new Error(`Unknown mcp subcommand "${String(subcmd)}". Expected list, upsert, upsert-oauth-bridge, or remove.`)
  }

  if (domain === 'acp') {
    if (subcmd === 'list') {
      assertExactPositionals(positionals, 2, 'acp list')
      assertAllowedFlagsForSubcommand(flags, repeated, 'acp list')
      const res = listAcpAgents(options)
      return { exitCode: 0, asJson, result: sanitizeOutputValue(res) }
    }
    if (subcmd === 'upsert') {
      assertExactPositionals(positionals, 2, 'acp upsert')
      assertAllowedFlagsForSubcommand(flags, repeated, 'acp upsert')
      const spec = createNullProto()
      setSafeProp(spec, 'name', flags['--name'], 'acp.upsert')
      if (flags['--command'] !== undefined) setSafeProp(spec, 'command', flags['--command'], 'acp.upsert')
      if (repeated['--arg'].length > 0) setSafeProp(spec, 'args', repeated['--arg'], 'acp.upsert')
      if (flags['--permission'] !== undefined) setSafeProp(spec, 'permission', flags['--permission'], 'acp.upsert')
      if (repeated['--env'].length > 0) setSafeProp(spec, 'env', buildRecordFromPairs(repeated['--env'], '--env'), 'acp.upsert')
      if (flags['--tool-name'] !== undefined) setSafeProp(spec, 'toolName', flags['--tool-name'], 'acp.upsert')
      if (flags['--replace']) setSafeProp(spec, 'replace', true, 'acp.upsert')
      if (flags['--clear-env']) setSafeProp(spec, 'clearEnv', true, 'acp.upsert')
      const res = await upsertAcpAgent(spec, options)
      return { exitCode: 0, asJson, result: sanitizeOutputValue(res) }
    }
    if (subcmd === 'remove') {
      assertExactPositionals(positionals, 2, 'acp remove')
      assertAllowedFlagsForSubcommand(flags, repeated, 'acp remove')
      const res = await removeAcpAgent(flags['--name'], options)
      return { exitCode: 0, asJson, result: sanitizeOutputValue(res) }
    }
    throw new Error(`Unknown acp subcommand "${String(subcmd)}". Expected list, upsert, or remove.`)
  }

  if (domain === 'lsp') {
    if (subcmd === 'show') {
      assertExactPositionals(positionals, 2, 'lsp show')
      assertAllowedFlagsForSubcommand(flags, repeated, 'lsp show')
      const res = showLspConfig(options)
      return { exitCode: 0, asJson, result: sanitizeOutputValue(res) }
    }
    if (subcmd === 'disable') {
      assertExactPositionals(positionals, 2, 'lsp disable')
      assertAllowedFlagsForSubcommand(flags, repeated, 'lsp disable')
      const res = await mutateLspConfig({ kind: 'disable', server: flags['--server'] }, options)
      return { exitCode: 0, asJson, result: sanitizeOutputValue(res) }
    }
    if (subcmd === 'enable') {
      assertExactPositionals(positionals, 2, 'lsp enable')
      assertAllowedFlagsForSubcommand(flags, repeated, 'lsp enable')
      const res = await mutateLspConfig({ kind: 'enable', server: flags['--server'] }, options)
      return { exitCode: 0, asJson, result: sanitizeOutputValue(res) }
    }
    if (subcmd === 'set-enabled') {
      if (positionals.length > 3 || (positionals.length === 3 && flags['--enabled'] !== undefined)) {
        throw new Error('Unexpected trailing argument(s) for "lsp set-enabled"')
      }
      assertAllowedFlagsForSubcommand(flags, repeated, 'lsp set-enabled')
      const rawBool = restArg ?? flags['--enabled']
      const enabled = parseBooleanArg(rawBool, 'lsp set-enabled')
      const res = await mutateLspConfig({ kind: 'set-enabled', enabled }, options)
      return { exitCode: 0, asJson, result: sanitizeOutputValue(res) }
    }
    throw new Error(`Unknown lsp subcommand "${String(subcmd)}". Expected show, disable, enable, or set-enabled.`)
  }

  throw new Error(`Unknown command "${String(domain)}". Expected validate, mcp, acp, or lsp.`)
}

function isDirectRun() {
  if (!process.argv[1]) return false
  try {
    const selfPath = resolveCanonicalPath(fileURLToPath(import.meta.url))
    const entryPath = resolveCanonicalPath(resolve(process.argv[1]))
    return normalizePathForComparison(selfPath, process.platform) === normalizePathForComparison(entryPath, process.platform)
  } catch {
    return false
  }
}

if (isDirectRun()) {
  const argv = process.argv.slice(2)
  const wantsJson = argv.includes('--json')
  try {
    const outcome = await runCli(argv)
    const cleanResult = sanitizeOutputValue(outcome.result)
    if (outcome.asJson) {
      process.stdout.write(`${JSON.stringify(cleanResult, null, 2)}\n`)
    } else if (outcome.text !== undefined) {
      process.stdout.write(`${outcome.text}\n`)
    } else {
      process.stdout.write(`${JSON.stringify(cleanResult, null, 2)}\n`)
    }
    process.exitCode = outcome.exitCode
  } catch (error) {
    const message = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error))
    if (wantsJson) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`)
    } else {
      process.stderr.write(`Error: ${message}\n`)
    }
    process.exitCode = 1
  }
}
