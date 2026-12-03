import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const WINDOWS_DRIVE_RELATIVE_RE = /^[a-zA-Z]:(?![\\/])/
const WINDOWS_DEVICE_PREFIX_RE = /^(?:[\\/]{2}[?.][\\/]|\\\?\?\\)/
const UNC_NETWORK_PREFIX_RE = /^[\\/]{2}(?![?.][\\/])[^\\/]/
const WINDOWS_RESERVED_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const WINDOWS_8DOT3_SEGMENT_RE = /~\d+(?:\.[^.\\/]{1,3})?$/i

/**
 * Returns true if `slug` matches a Windows reserved DOS device name
 * (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`).
 */
export function isWindowsReservedDeviceName(slug: string): boolean {
  return WINDOWS_RESERVED_DEVICE_NAME_RE.test(slug.trim())
}

/**
 * Returns true if `rawPath` uses a Windows device/NT namespace prefix
 * (`\\?\`, `\\.\`, `//?/`, `//./`, `\??\`). Permanently disallowed by Apsis §5-③.
 */
export function isWindowsDevicePath(rawPath: string): boolean {
  return WINDOWS_DEVICE_PREFIX_RE.test(rawPath.trim())
}

/**
 * Returns true if `rawPath` is a UNC network path (`\\server\share` or `//server/share`),
 * excluding device prefixes (`\\?\`, `\\.\`).
 */
export function isUncNetworkPath(rawPath: string): boolean {
  const trimmed = rawPath.trim()
  if (isWindowsDevicePath(trimmed)) return false
  return UNC_NETWORK_PREFIX_RE.test(trimmed)
}

/**
 * Returns true if a UNC path targets loopback or a Windows administrative share (`C$`, `ADMIN$`, `IPC$`),
 * which can otherwise alias local disks (`\\localhost\C$\...`) to bypass local directory boundaries.
 */
export function isLoopbackOrAdminShareUncPath(rawPath: string): boolean {
  if (!isUncNetworkPath(rawPath)) return false
  const normalized = rawPath.trim().replace(/\\/g, '/')
  const parts = normalized.replace(/^\/+/, '').split('/').filter(Boolean)
  const host = (parts[0] ?? '').toLowerCase()
  const share = (parts[1] ?? '').toLowerCase()
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host === '.'
  ) {
    return true
  }
  if (share.endsWith('$')) {
    return true
  }
  return false
}

/**
 * Detect Windows path-component trailing dot or trailing space tricks (e.g. `.dsh.\secret.md`
 * or `.dsh \secret.md`) which Win32 silently strips during filesystem resolution.
 */
export function hasWindowsTrailingDotOrSpaceSegment(rawPath: string): boolean {
  const trimmed = rawPath.trim()
  const parts = trimmed.split(/[\\/]+/)
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i]!
    if (!seg || seg === '.' || seg === '..') continue
    if (i === 0 && /^[a-zA-Z]:$/.test(seg)) continue
    if (/[.\s]$/.test(seg)) {
      return true
    }
  }
  return false
}

function stripNativeExtendedPrefix(nativePath: string): string {
  if (/^\\\\\?\\UNC\\/i.test(nativePath)) {
    return `\\\\${nativePath.slice(8)}`
  }
  if (/^\\\\\?\\[a-zA-Z]:\\/.test(nativePath)) {
    return nativePath.slice(4)
  }
  return nativePath
}

function stripWin32TrailingDotsSpaces(pathStr: string): string {
  if (process.platform !== 'win32') return pathStr
  const parts = pathStr.split(/[\\/]+/)
  const rebuilt: string[] = []
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i]!
    if (i === 0 && /^[a-zA-Z]:$/.test(seg)) {
      rebuilt.push(seg)
      continue
    }
    if (!seg || seg === '.' || seg === '..') {
      rebuilt.push(seg)
      continue
    }
    const stripped = seg.replace(/[.\s]+$/, '')
    rebuilt.push(stripped || seg)
  }
  return rebuilt.join(sep)
}

export interface CanonicalizedPathInfo {
  readonly lexicalPath: string
  readonly canonicalPath: string
  readonly expandedFromShortName: boolean
  readonly realpathResolved: boolean
}

/**
 * Resolve the longest existing ancestor using `realpathSync.native` (which expands Windows 8.3
 * short names, junctions, symlinks, and canonical casing), then re-attach non-existent leaf segments.
 * Never performs synchronous network I/O on UNC paths.
 */
export function canonicalizePathWithNativeRealpath(targetPath: string): CanonicalizedPathInfo {
  const lex = resolve(targetPath)
  if (isUncNetworkPath(targetPath) || isUncNetworkPath(lex)) {
    return {
      lexicalPath: lex,
      canonicalPath: lex,
      expandedFromShortName: false,
      realpathResolved: false,
    }
  }

  let cur = lex
  const missingSegments: string[] = []
  let foundExisting = false

  while (true) {
    if (existsSync(cur)) {
      foundExisting = true
      break
    }
    const parent = dirname(cur)
    if (parent === cur) break
    const leaf = cur.slice(parent.length).replace(/^[\\/]+/, '')
    if (leaf) missingSegments.unshift(leaf)
    cur = parent
  }

  if (!foundExisting) {
    return {
      lexicalPath: lex,
      canonicalPath: stripWin32TrailingDotsSpaces(lex),
      expandedFromShortName: false,
      realpathResolved: false,
    }
  }

  let realExisting = cur
  let realpathResolved = false
  try {
    const rawReal =
      typeof realpathSync.native === 'function' ? realpathSync.native(cur) : realpathSync(cur)
    realExisting = stripNativeExtendedPrefix(rawReal)
    realpathResolved = true
  } catch {
    realExisting = cur
  }

  let expandedFromShortName = false
  if (process.platform === 'win32' && realpathResolved) {
    const origSegs = cur.split(/[\\/]+/).filter(Boolean)
    const realSegs = realExisting.split(/[\\/]+/).filter(Boolean)
    const tmpSegs = resolve(tmpdir()).split(/[\\/]+/).filter(Boolean)
    const minLen = Math.min(origSegs.length, realSegs.length)
    for (let i = 0; i < minLen; i += 1) {
      const o = origSegs[i]!
      const r = realSegs[i]!
      if (WINDOWS_8DOT3_SEGMENT_RE.test(o) && o.toLowerCase() !== r.toLowerCase()) {
        // Allow OS-injected 8.3 prefix segments inside `os.tmpdir()` itself (e.g. `RUNNER~1` on CI)
        // so long as the caller's own path segments do not use 8.3 aliases.
        const isOsTmpPrefixSeg =
          i < tmpSegs.length && tmpSegs[i]!.toLowerCase() === o.toLowerCase()
        if (!isOsTmpPrefixSeg) {
          expandedFromShortName = true
          break
        }
      }
    }
  }

  const reattached =
    missingSegments.length > 0 ? join(realExisting, ...missingSegments) : realExisting
  return {
    lexicalPath: lex,
    canonicalPath: stripWin32TrailingDotsSpaces(reattached),
    expandedFromShortName,
    realpathResolved,
  }
}

function isParentTraversalRelPath(rel: string): boolean {
  if (rel === '..') return true
  if (process.platform === 'win32') {
    return rel.startsWith('..\\') || rel.startsWith('../')
  }
  return rel.startsWith('../')
}

/**
 * Case-aware (case-insensitive on Windows) canonical subpath check using `realpathSync.native`
 * on the longest existing ancestor of both `parentDir` and `candidatePath`.
 */
export function isSubpathOrSameCanonical(parentDir: string, candidatePath: string): boolean {
  const parentLex = resolve(parentDir)
  const candidateLex = resolve(candidatePath)
  const parentCanon = canonicalizePathWithNativeRealpath(parentLex).canonicalPath
  const candidateCanon = canonicalizePathWithNativeRealpath(candidateLex).canonicalPath

  const checkPair = (pRaw: string, cRaw: string): boolean => {
    const isWin = process.platform === 'win32'
    const p = isWin ? pRaw.toLowerCase() : pRaw
    const c = isWin ? cRaw.toLowerCase() : cRaw
    if (p === c) return true
    const rel = relative(p, c)
    return rel.length > 0 && !isParentTraversalRelPath(rel) && !isAbsolute(rel)
  }

  return (
    checkPair(parentLex, candidateLex) ||
    checkPair(parentCanon, candidateCanon) ||
    checkPair(parentCanon, candidateLex) ||
    checkPair(parentLex, candidateCanon)
  )
}

export type ExternalPathGuardErrorReason =
  | 'invalid_path'
  | 'invalid_extension'
  | 'device_path'
  | 'unc_disallowed'
  | 'unc_loopback_or_admin_share'
  | 'trailing_dot_or_space'
  | 'short_name_bypass'
  | 'forbidden_root'

export interface ExternalPathGuardRejection {
  readonly ok: false
  readonly reason: ExternalPathGuardErrorReason
  readonly statusCode: 400 | 403
  readonly message: string
}

export interface ExternalPathGuardSuccess {
  readonly ok: true
  readonly resolvedPath: string
  readonly canonicalPath: string
  readonly isUnc: boolean
}

export interface ValidateApsisExternalPathOptions {
  readonly rawPath: string
  readonly requireMarkdownExtension?: boolean
  readonly allowUncPaths?: boolean
  readonly forbiddenRoots: readonly {
    readonly rootDir: string
    readonly label: string
    readonly statusCode?: 400 | 403
    readonly detail?: string
  }[]
}

/**
 * Hardened cross-platform path guard shared by `@apsis-ai/agent-profile` and `@apsis-ai/memory`:
 * - Permanently rejects Windows device paths (`\\?\`, `\\.\`, `\??\`), trailing dot/space segments,
 *   loopback/admin-share UNC paths, and Windows 8.3 short-name bypasses;
 * - Default-denies UNC network paths unless `allowUncPaths` is explicitly enabled;
 * - Canonicalizes via `realpathSync.native` (including non-existent leaf paths via longest existing ancestor)
 *   before testing every forbidden boundary (e.g. `~/.dsh`, `$DSH_HOME/memory`).
 */
export function validateApsisExternalPath(
  options: ValidateApsisExternalPathOptions,
): ExternalPathGuardSuccess | ExternalPathGuardRejection {
  const raw = options.rawPath
  const trimmed = raw.trim()

  if (!trimmed || trimmed.includes('\0') || WINDOWS_DRIVE_RELATIVE_RE.test(trimmed)) {
    return {
      ok: false,
      reason: 'invalid_path',
      statusCode: 400,
      message: `Path "${raw}" must be a complete absolute path (drive-relative, empty, or NUL-containing paths are not allowed).`,
    }
  }

  if (isWindowsDevicePath(trimmed)) {
    return {
      ok: false,
      reason: 'device_path',
      statusCode: 403,
      message: `Path "${raw}" uses a Windows device/NT prefix (\\\\?\\ or \\\\.\\), which is permanently disallowed.`,
    }
  }

  const isUnc = isUncNetworkPath(trimmed)
  if (isUnc) {
    if (isLoopbackOrAdminShareUncPath(trimmed)) {
      return {
        ok: false,
        reason: 'unc_loopback_or_admin_share',
        statusCode: 403,
        message: `UNC path "${raw}" targets loopback or an administrative share, which is permanently disallowed.`,
      }
    }
    if (!options.allowUncPaths) {
      return {
        ok: false,
        reason: 'unc_disallowed',
        statusCode: 403,
        message: `UNC network path "${raw}" is disabled by default (enable allowUncExternalPersona in settings to permit remote network shares).`,
      }
    }
  }

  if (!isAbsolute(trimmed)) {
    return {
      ok: false,
      reason: 'invalid_path',
      statusCode: 400,
      message: `Path "${raw}" must be a complete absolute path (relative paths are not allowed).`,
    }
  }

  if (hasWindowsTrailingDotOrSpaceSegment(trimmed)) {
    return {
      ok: false,
      reason: 'trailing_dot_or_space',
      statusCode: 403,
      message: `Path "${raw}" contains a path segment ending with a dot or space, which is disallowed.`,
    }
  }

  if (options.requireMarkdownExtension) {
    const lower = trimmed.toLowerCase()
    if (!lower.endsWith('.md') && !lower.endsWith('.markdown')) {
      return {
        ok: false,
        reason: 'invalid_extension',
        statusCode: 400,
        message: `Path "${raw}" must end with .md or .markdown.`,
      }
    }
  }

  const info = canonicalizePathWithNativeRealpath(trimmed)
  for (const root of options.forbiddenRoots) {
    if (isSubpathOrSameCanonical(root.rootDir, info.canonicalPath)) {
      return {
        ok: false,
        reason: 'forbidden_root',
        statusCode: root.statusCode ?? 403,
        message:
          root.detail ??
          `Path "${raw}" points inside forbidden directory ${root.label}, which is strictly off-limits.`,
      }
    }
  }

  if (info.expandedFromShortName) {
    return {
      ok: false,
      reason: 'short_name_bypass',
      statusCode: 403,
      message: `Path "${raw}" uses a Windows 8.3 short-name alias, which is permanently disallowed.`,
    }
  }

  return {
    ok: true,
    resolvedPath: info.lexicalPath,
    canonicalPath: info.canonicalPath,
    isUnc,
  }
}
