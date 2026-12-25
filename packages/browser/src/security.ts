/**
 * Security guards for `@apsis-ai/browser`:
 * - Navigation URL allowlist (`http:`, `https:`, `about:blank`)
 * - CDP `Fetch.requestPaused` subresource & redirect enforcement (blocking Apsis ports, cloud metadata, local schemes)
 * - Cloud metadata endpoint blocking (including hex IPv4 & IPv4-mapped IPv6)
 * - Apsis host loopback port blocking (while permitting user dev servers on other ports)
 * - Custom CDP URL validation
 * - Hard tool-layer password / sensitive credential input refusal, Shadow DOM deep-focus guard, & eval pre-flight blocking
 * - Workspace-confined `realpath` upload validation
 */

import { existsSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

export interface UrlValidationOptions {
  /** Loopback ports belonging to the Apsis host that browser navigation/requests must refuse. */
  readonly blockedLocalPorts?: ReadonlySet<number> | readonly number[]
  /** Optional extra hostnames to refuse. */
  readonly extraBlockedHosts?: readonly string[]
}

export type UrlValidationResult =
  | { readonly ok: true; readonly normalizedUrl: string }
  | { readonly ok: false; readonly code: string; readonly reason: string }

export interface SensitiveFieldDescriptor {
  readonly tag?: string | null | undefined
  readonly type?: string | null | undefined
  readonly autocomplete?: string | null | undefined
  readonly name?: string | null | undefined
  readonly id?: string | null | undefined
  readonly placeholder?: string | null | undefined
  readonly ariaLabel?: string | null | undefined
  readonly labelText?: string | null | undefined
  readonly role?: string | null | undefined
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

const BLOCKED_METADATA_HOSTS: ReadonlySet<string> = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'fd00:ec2::254',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'instance-data',
  'instance-data.ec2.internal',
])

const BLOCKED_METADATA_IPV6_MAPPED: readonly RegExp[] = [
  /^::ffff:169\.254\.(?:169\.254|170\.2)$/i,
  /^::ffff:a9fe:(?:a9fe|aa02)$/i,
  /^::ffff:100\.100\.100\.200$/i,
  /^::ffff:6464:64c8$/i,
]

const SENSITIVE_AUTOCOMPLETE_TOKENS: ReadonlySet<string> = new Set([
  'password',
  'current-password',
  'new-password',
  'cc-number',
  'cc-csc',
  'cc-exp',
  'cc-exp-month',
  'cc-exp-year',
  'one-time-code',
])

const SENSITIVE_FIELD_NAME_RE =
  /(?:^|[^a-z0-9])(password|passwd|passcode|pwd|secret[_ -]?key|pin[_ -]?code|cvv|cvc|security[_ -]?code)(?:[^a-z0-9]|$)|密码|口令/i

function stripIpv6Brackets(hostname: string): string {
  const trimmed = hostname.trim().toLowerCase().replace(/\.+$/, '')
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/**
 * Determine whether a normalized hostname refers to the local loopback / unspecified interface.
 */
export function isLoopbackHostname(rawHostname: string): boolean {
  const host = stripIpv6Brackets(rawHostname)
  if (!host) return false
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    host === '::' ||
    host === '0:0:0:0:0:0:0:0'
  ) {
    return true
  }
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) {
    return true
  }
  if (
    /^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/i.test(host) ||
    /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/i.test(host) ||
    /^::ffff:0\.0\.0\.0$/i.test(host) ||
    /^::ffff:0:0$/i.test(host)
  ) {
    return true
  }
  return false
}

function isBlockedMetadataHost(rawHostname: string): boolean {
  const host = stripIpv6Brackets(rawHostname)
  if (BLOCKED_METADATA_HOSTS.has(host)) return true
  for (const pattern of BLOCKED_METADATA_IPV6_MAPPED) {
    if (pattern.test(host)) return true
  }
  return false
}

function checkHostAndPorts(
  parsed: URL,
  protocol: string,
  options?: UrlValidationOptions,
): UrlValidationResult | null {
  const normalizedHost = stripIpv6Brackets(parsed.hostname)
  if (!normalizedHost) {
    return { ok: false, code: 'INVALID_URL', reason: 'URL is missing a hostname.' }
  }

  if (isBlockedMetadataHost(normalizedHost)) {
    return {
      ok: false,
      code: 'BLOCKED_METADATA_HOST',
      reason: `Request to cloud metadata host "${normalizedHost}" is blocked.`,
    }
  }

  if (options?.extraBlockedHosts && options.extraBlockedHosts.length > 0) {
    const blockedExtra = new Set(options.extraBlockedHosts.map(h => stripIpv6Brackets(h)))
    if (blockedExtra.has(normalizedHost)) {
      return {
        ok: false,
        code: 'BLOCKED_HOST',
        reason: `Request to host "${normalizedHost}" is blocked by policy.`,
      }
    }
  }

  const blockedPorts =
    options?.blockedLocalPorts instanceof Set
      ? options.blockedLocalPorts
      : new Set(options?.blockedLocalPorts ?? [])

  if (blockedPorts.size > 0 && isLoopbackHostname(normalizedHost)) {
    const effectivePort = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : protocol === 'https:' || protocol === 'wss:'
        ? 443
        : 80
    if (Number.isInteger(effectivePort) && blockedPorts.has(effectivePort)) {
      return {
        ok: false,
        code: 'BLOCKED_APSIS_HOST',
        reason: `Access to Apsis host loopback port ${String(effectivePort)} is blocked for security.`,
      }
    }
  }

  return null
}

/**
 * Validate a browser navigation target URL before dispatching CDP `Page.navigate`, `Target.createTarget`,
 * or attaching to an existing target. Allows only `http://`, `https://`, and `about:blank`.
 */
export function validateNavigationUrl(
  rawUrl: string,
  options?: UrlValidationOptions,
): UrlValidationResult {
  if (typeof rawUrl !== 'string') {
    return { ok: false, code: 'INVALID_URL', reason: 'Navigation URL must be a string.' }
  }
  const trimmed = rawUrl.trim()
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    return {
      ok: false,
      code: 'INVALID_URL',
      reason: 'Navigation URL must be a non-empty string without control characters.',
    }
  }
  if (trimmed.toLowerCase() === 'about:blank') {
    return { ok: true, normalizedUrl: 'about:blank' }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return {
      ok: false,
      code: 'INVALID_URL',
      reason: `Malformed URL "${trimmed}". Include an explicit http:// or https:// scheme.`,
    }
  }

  const protocol = parsed.protocol.toLowerCase()
  if (protocol !== 'http:' && protocol !== 'https:') {
    return {
      ok: false,
      code: 'BLOCKED_SCHEME',
      reason: `URL scheme "${protocol}" is blocked. Only http://, https://, and about:blank are allowed.`,
    }
  }

  const hostBlock = checkHostAndPorts(parsed, protocol, options)
  if (hostBlock) return hostBlock

  return { ok: true, normalizedUrl: parsed.href }
}

/**
 * Validate a runtime network request intercepted via CDP `Fetch.requestPaused`
 * (covering document navigations, redirects, popups, and subresources such as XHR/fetch/img/ws).
 */
export function validateInterceptedRequestUrl(
  rawUrl: string,
  resourceType: string | undefined,
  options?: UrlValidationOptions,
): UrlValidationResult {
  const isDocument = !resourceType || resourceType === 'Document'
  if (isDocument) {
    return validateNavigationUrl(rawUrl, options)
  }
  if (typeof rawUrl !== 'string') {
    return { ok: false, code: 'INVALID_URL', reason: 'Request URL must be a string.' }
  }
  const trimmed = rawUrl.trim()
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, code: 'INVALID_URL', reason: 'Request URL is empty or contains control characters.' }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, code: 'INVALID_URL', reason: `Malformed request URL "${trimmed}".` }
  }

  const protocol = parsed.protocol.toLowerCase()
  // Allow inline data/blob URLs for non-document assets (images, fonts, workers)
  if (protocol === 'data:' || protocol === 'blob:') {
    return { ok: true, normalizedUrl: parsed.href }
  }
  if (protocol !== 'http:' && protocol !== 'https:' && protocol !== 'ws:' && protocol !== 'wss:') {
    return {
      ok: false,
      code: 'BLOCKED_SCHEME',
      reason: `Subresource URL scheme "${protocol}" is blocked.`,
    }
  }

  const hostBlock = checkHostAndPorts(parsed, protocol, options)
  if (hostBlock) return hostBlock

  return { ok: true, normalizedUrl: parsed.href }
}

/**
 * Format any CDP endpoint URL into a credential-free safe origin (`protocol//host`),
 * stripping userinfo, path, query, and fragment so tokens/secrets can never leak into
 * errors, status snapshots, or model tool results.
 */
export function formatSafeCdpEndpoint(rawUrl: string): string {
  if (typeof rawUrl !== 'string') return '[redacted-url]'
  const trimmed = rawUrl.trim()
  if (!trimmed) return '[redacted-url]'
  try {
    const parsed = new URL(trimmed)
    const proto = parsed.protocol.toLowerCase()
    if ((proto === 'http:' || proto === 'https:' || proto === 'ws:' || proto === 'wss:') && parsed.host) {
      return `${proto}//${parsed.host}`
    }
  } catch {
    // Fall through to redaction for malformed strings that may still carry ?token= or user:pass@
  }
  return '[redacted-url]'
}

const ANY_NETWORK_URL_RE = /\b(?:https?|wss?):\/\/[^\s"'<>)\]}]+/gi

/**
 * Scrub any credentialed/full HTTP(S)/WS(S) URLs from CDP or transport error text,
 * keeping only protocol, host, and port while stripping userinfo, path, query, fragment,
 * and avoiding raw underlying `cause` leakage.
 */
export function sanitizeCdpErrorMessage(
  raw: unknown,
  sensitiveUrls?: readonly (string | null | undefined)[],
): string {
  let msg = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : String(raw ?? 'Unknown error')
  if (!msg || !msg.trim()) {
    msg = 'Unknown error'
  }
  if (sensitiveUrls && sensitiveUrls.length > 0) {
    for (const candidate of sensitiveUrls) {
      if (typeof candidate !== 'string') continue
      const trimmed = candidate.trim()
      if (!trimmed) continue
      const safe = formatSafeCdpEndpoint(trimmed)
      const variants = new Set<string>([trimmed, trimmed.replace(/\/+$/, '')])
      try {
        const parsed = new URL(trimmed)
        variants.add(parsed.href)
        variants.add(parsed.href.replace(/\/+$/, ''))
      } catch {
        // Ignore unparseable sensitive candidate
      }
      for (const variant of variants) {
        if (variant && variant !== safe && msg.includes(variant)) {
          msg = msg.split(variant).join(safe)
        }
      }
    }
  }
  msg = msg.replace(ANY_NETWORK_URL_RE, matched => {
    let trailing = ''
    let core = matched
    while (core.length > 0 && /[.,;:!?]$/.test(core)) {
      trailing = core.slice(-1) + trailing
      core = core.slice(0, -1)
    }
    return `${formatSafeCdpEndpoint(core)}${trailing}`
  })
  return msg
}

/**
 * Validate optional `customCdpUrl` setting (`http://`, `https://`, `ws://`, `wss://`, or empty string to disable).
 * Enforces cloud metadata & Apsis host loopback port blocking just like navigation URLs.
 */
export function validateCustomCdpUrl(
  rawUrl: string,
  options?: UrlValidationOptions,
): { readonly ok: true; readonly normalizedUrl: string } | { readonly ok: false; readonly reason: string } {
  if (typeof rawUrl !== 'string') {
    return { ok: false, reason: 'Custom CDP URL must be a string.' }
  }
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0) {
    return { ok: true, normalizedUrl: '' }
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, reason: 'Custom CDP URL must not contain control characters.' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return {
      ok: false,
      reason: 'Invalid custom CDP URL. Include an explicit http://, https://, ws://, or wss:// scheme with a valid host.',
    }
  }
  const proto = parsed.protocol.toLowerCase()
  if (proto !== 'http:' && proto !== 'https:' && proto !== 'ws:' && proto !== 'wss:') {
    return {
      ok: false,
      reason: `Unsupported custom CDP URL scheme "${proto}". Expected http://, https://, ws://, or wss://.`,
    }
  }
  const hostBlock = checkHostAndPorts(parsed, proto, options)
  if (hostBlock && !hostBlock.ok) {
    return { ok: false, reason: hostBlock.reason }
  }
  return { ok: true, normalizedUrl: parsed.href.replace(/\/$/, '') }
}

/**
 * Resolve and validate a file path strictly confined inside `workspaceRoot` using `realpathSync`,
 * preventing `../` traversal, symlink escapes, and access to arbitrary host files (e.g. `~/.dsh`).
 */
export function resolveConfinedWorkspaceFile(
  rawPath: string,
  workspaceRoot: string,
): { readonly ok: true; readonly realPath: string } | { readonly ok: false; readonly reason: string } {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    return { ok: false, reason: 'File upload requires an active workspace directory.' }
  }
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, reason: 'File path must be a non-empty string.' }
  }
  if (CONTROL_CHAR_RE.test(rawPath)) {
    return { ok: false, reason: 'File path contains invalid control characters.' }
  }

  let realRoot: string
  try {
    realRoot = realpathSync(resolve(workspaceRoot))
  } catch {
    return { ok: false, reason: `Workspace directory does not exist: "${workspaceRoot}".` }
  }

  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(realRoot, rawPath)
  if (!existsSync(candidate)) {
    return { ok: false, reason: `Upload file not found inside workspace: "${rawPath}".` }
  }

  let realFile: string
  try {
    realFile = realpathSync(candidate)
  } catch {
    return { ok: false, reason: `Unable to resolve real path for "${rawPath}".` }
  }

  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot
  const normFile = process.platform === 'win32' ? realFile.toLowerCase() : realFile
  const rel = relative(normRoot, normFile)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
    return {
      ok: false,
      reason: `Upload file "${rawPath}" escapes the active workspace root and is blocked.`,
    }
  }

  try {
    if (!statSync(realFile).isFile()) {
      return { ok: false, reason: `Upload target "${rawPath}" is not a regular file.` }
    }
  } catch {
    return { ok: false, reason: `Cannot stat upload target "${rawPath}".` }
  }

  return { ok: true, realPath: realFile }
}

/**
 * Hard tool-layer guard determining whether an element descriptor refers to a password
 * or sensitive credential field that the AI MUST NEVER type into or read directly.
 */
export function isSensitiveCredentialDescriptor(
  desc: SensitiveFieldDescriptor,
): { readonly sensitive: boolean; readonly reason?: string } {
  const inputType = (desc.type ?? '').trim().toLowerCase()
  if (inputType === 'password') {
    return {
      sensitive: true,
      reason:
        'Refused to fill password input field (`type="password"`). Use `handoff` so the user can enter credentials directly.',
    }
  }

  const autocompleteRaw = (desc.autocomplete ?? '').trim().toLowerCase()
  if (autocompleteRaw) {
    const tokens = autocompleteRaw.split(/\s+/).filter(Boolean)
    for (const token of tokens) {
      if (SENSITIVE_AUTOCOMPLETE_TOKENS.has(token) || token.includes('password')) {
        return {
          sensitive: true,
          reason: `Refused to fill sensitive credential field (autocomplete="${token}"). Use \`handoff\` so the user can enter it directly.`,
        }
      }
    }
  }

  const tag = (desc.tag ?? '').trim().toLowerCase()
  const isTextLikeControl =
    !tag || tag === 'input' || tag === 'textarea' || desc.role === 'textbox'

  if (isTextLikeControl) {
    const cues = [desc.name, desc.id, desc.placeholder, desc.ariaLabel, desc.labelText]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .join(' ')
    if (cues && SENSITIVE_FIELD_NAME_RE.test(cues)) {
      return {
        sensitive: true,
        reason:
          'Refused to fill field identified as a password/secret credential input. Use `handoff` so the user can enter credentials directly.',
      }
    }
  }

  return { sensitive: false }
}

/**
 * Build an in-page JS predicate function literal `(el) => boolean` matching `isSensitiveCredentialDescriptor`.
 */
export function buildPasswordGuardExpression(): string {
  return `(function isSensitiveElement(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = (el.tagName || '').toLowerCase();
    var type = (el.getAttribute && (el.getAttribute('type') || '') || el.type || '').toLowerCase().trim();
    if (type === 'password') return true;
    var ac = ((el.getAttribute && el.getAttribute('autocomplete')) || '').toLowerCase().trim();
    if (ac) {
      var tokens = ac.split(/\\s+/);
      var blockedAc = { 'password': 1, 'current-password': 1, 'new-password': 1, 'cc-number': 1, 'cc-csc': 1, 'cc-exp': 1, 'cc-exp-month': 1, 'cc-exp-year': 1, 'one-time-code': 1 };
      for (var i = 0; i < tokens.length; i++) {
        if (blockedAc[tokens[i]] || tokens[i].indexOf('password') !== -1) return true;
      }
    }
    var role = ((el.getAttribute && el.getAttribute('role')) || '').toLowerCase().trim();
    var isEditable = tag === 'input' || tag === 'textarea' || role === 'textbox' || el.isContentEditable;
    if (isEditable) {
      var labelText = '';
      try {
        if (el.labels && el.labels.length) {
          for (var j = 0; j < el.labels.length; j++) labelText += ' ' + (el.labels[j].textContent || '');
        }
      } catch (_) {}
      var cues = [
        (el.getAttribute && el.getAttribute('name')) || '',
        el.id || '',
        (el.getAttribute && el.getAttribute('placeholder')) || '',
        (el.getAttribute && el.getAttribute('aria-label')) || '',
        labelText
      ].join(' ');
      if (/(?:^|[^a-z0-9])(password|passwd|passcode|pwd|secret[_ -]?key|pin[_ -]?code|cvv|cvc|security[_ -]?code)(?:[^a-z0-9]|$)|密码|口令/i.test(cues)) {
        return true;
      }
    }
    return false;
  })`
}

/**
 * In-page helper returning the deepest focused element across open Shadow DOM roots
 * and accessible same-origin iframes.
 */
export function buildDeepActiveElementExpression(): string {
  return `(function getDeepActiveElement(rootDoc) {
    var cur = rootDoc ? rootDoc.activeElement : null;
    var depth = 0;
    while (cur && depth < 16) {
      depth += 1;
      if (cur.shadowRoot && cur.shadowRoot.activeElement && cur.shadowRoot.activeElement !== cur) {
        cur = cur.shadowRoot.activeElement;
        continue;
      }
      if (cur.tagName && cur.tagName.toLowerCase() === 'iframe') {
        try {
          if (cur.contentDocument && cur.contentDocument.activeElement) {
            cur = cur.contentDocument.activeElement;
            continue;
          }
        } catch (_) {}
      }
      break;
    }
    return cur;
  })`
}

/**
 * Pre-flight expression that recursively inspects the main document, open ShadowRoots,
 * and accessible same-origin iframes to detect whether any password/sensitive field currently holds a non-empty value.
 */
export function buildPageHasNonEmptyPasswordExpression(): string {
  const guardFn = buildPasswordGuardExpression()
  return `(function() {
    var isSensitive = ${guardFn};
    var seen = new Set();
    var hasFilledPassword = function(root, depth) {
      if (!root || depth > 12 || seen.has(root)) return false;
      seen.add(root);
      var all;
      try {
        all = root.querySelectorAll ? Array.prototype.slice.call(root.querySelectorAll('*')) : [];
      } catch (_) {
        all = [];
      }
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        if (isSensitive(el)) {
          var val = '';
          try {
            if (typeof el.value === 'string') val = el.value;
            else if (el.isContentEditable) val = String(el.textContent || '');
          } catch (_) {}
          if (val.length > 0) return true;
        }
        if (el.shadowRoot && hasFilledPassword(el.shadowRoot, depth + 1)) return true;
        if (el.tagName && el.tagName.toLowerCase() === 'iframe') {
          try {
            if (el.contentDocument && hasFilledPassword(el.contentDocument, depth + 1)) return true;
          } catch (_) {}
        }
      }
      return false;
    };
    return hasFilledPassword(document, 0);
  })()`
}

const DIRECT_PASSWORD_EXFIL_RE =
  /input\s*\[\s*type\s*=\s*['"]?password['"]?\s*\][\s\S]{0,120}\.(?:value|defaultValue|getAttribute\s*\(\s*['"]value['"]\s*\))|\.type\s*===?\s*['"]password['"][\s\S]{0,120}\.value/i

/**
 * Static pre-check for blatant password value exfiltration attempts in `eval` scripts.
 */
export function hasBlockedPasswordEvalPattern(script: string): boolean {
  return DIRECT_PASSWORD_EXFIL_RE.test(script)
}

/**
 * Wrap a user `eval` script so that during execution:
 * 1. Reading `.value` / `.defaultValue` / `getAttribute('value')` on any password or sensitive input returns `'[protected]'`.
 * 2. Setting `input.type` away from `'password'` on an existing password input is blocked while evaluating.
 * 3. Any non-empty password values present on the page are scrubbed from the returned value as defense in depth.
 */
export function buildSafeEvalExpression(userScript: string): string {
  const serializedScript = JSON.stringify(userScript)
  const guardFn = buildPasswordGuardExpression()
  return `(async function() {
    var __isSensitive = ${guardFn};
    var __secrets = [];
    var __inputs = Array.prototype.slice.call(document.querySelectorAll('input, textarea'));
    var __proto = typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null;
    var __valDesc = __proto ? Object.getOwnPropertyDescriptor(__proto, 'value') : null;
    var __defValDesc = __proto ? Object.getOwnPropertyDescriptor(__proto, 'defaultValue') : null;
    var __typeDesc = __proto ? Object.getOwnPropertyDescriptor(__proto, 'type') : null;
    var __origGetAttr = Element.prototype.getAttribute;
    var __sensitiveSet = new Set();
    for (var i = 0; i < __inputs.length; i++) {
      var inp = __inputs[i];
      if (__isSensitive(inp)) {
        __sensitiveSet.add(inp);
        try {
          var v = __valDesc && __valDesc.get ? String(__valDesc.get.call(inp) || '') : String(inp.value || '');
          if (v.length >= 1) __secrets.push(v);
        } catch (_) {}
      }
    }
    var __passwordReadAttempted = false;
    try {
      if (__proto && __valDesc && __valDesc.configurable) {
        Object.defineProperty(__proto, 'value', {
          configurable: true,
          enumerable: __valDesc.enumerable,
          get: function() {
            if (__sensitiveSet.has(this) || __isSensitive(this)) {
              __passwordReadAttempted = true;
              return '[protected]';
            }
            return __valDesc.get ? __valDesc.get.call(this) : undefined;
          },
          set: function(v) {
            if (__sensitiveSet.has(this) || __isSensitive(this)) {
              throw new Error('Modifying password field via eval is blocked.');
            }
            if (__valDesc.set) __valDesc.set.call(this, v);
          }
        });
      }
      if (__proto && __defValDesc && __defValDesc.configurable) {
        Object.defineProperty(__proto, 'defaultValue', {
          configurable: true,
          enumerable: __defValDesc.enumerable,
          get: function() {
            if (__sensitiveSet.has(this) || __isSensitive(this)) {
              __passwordReadAttempted = true;
              return '[protected]';
            }
            return __defValDesc.get ? __defValDesc.get.call(this) : undefined;
          },
          set: function(v) {
            if (__sensitiveSet.has(this) || __isSensitive(this)) {
              throw new Error('Modifying password field via eval is blocked.');
            }
            if (__defValDesc.set) __defValDesc.set.call(this, v);
          }
        });
      }
      if (__proto && __typeDesc && __typeDesc.configurable) {
        Object.defineProperty(__proto, 'type', {
          configurable: true,
          enumerable: __typeDesc.enumerable,
          get: function() { return __typeDesc.get ? __typeDesc.get.call(this) : undefined; },
          set: function(v) {
            if (__sensitiveSet.has(this)) {
              throw new Error('Changing password input type via eval is blocked.');
            }
            if (__typeDesc.set) __typeDesc.set.call(this, v);
          }
        });
      }
      Element.prototype.getAttribute = function(attr) {
        if (String(attr || '').toLowerCase() === 'value' && (__sensitiveSet.has(this) || __isSensitive(this))) {
          __passwordReadAttempted = true;
          return '[protected]';
        }
        return __origGetAttr.apply(this, arguments);
      };

      var __src = ${serializedScript};
      var __fn;
      try {
        __fn = new Function('return (async function() { return (' + __src + '); })();');
      } catch (_) {
        __fn = new Function('return (async function() { ' + __src + ' })();');
      }
      var __raw = await __fn();
      var __scrub = function(val, depth) {
        if (depth > 8 || val === null || val === undefined) return val;
        if (typeof val === 'string') {
          var out = val;
          for (var s = 0; s < __secrets.length; s++) {
            var sec = __secrets[s];
            if (sec.length >= 3 && out.indexOf(sec) !== -1) {
              out = out.split(sec).join('[protected]');
            }
          }
          return out;
        }
        if (Array.isArray(val)) return val.map(function(item) { return __scrub(item, depth + 1); });
        if (typeof val === 'object') {
          var copy = {};
          var keys = Object.keys(val);
          for (var k = 0; k < keys.length; k++) copy[keys[k]] = __scrub(val[keys[k]], depth + 1);
          return copy;
        }
        return val;
      };
      return { value: __scrub(__raw, 0), passwordReadMasked: __passwordReadAttempted };
    } finally {
      if (__proto && __valDesc && __valDesc.configurable) Object.defineProperty(__proto, 'value', __valDesc);
      if (__proto && __defValDesc && __defValDesc.configurable) Object.defineProperty(__proto, 'defaultValue', __defValDesc);
      if (__proto && __typeDesc && __typeDesc.configurable) Object.defineProperty(__proto, 'type', __typeDesc);
      Element.prototype.getAttribute = __origGetAttr;
    }
  })()`
}
