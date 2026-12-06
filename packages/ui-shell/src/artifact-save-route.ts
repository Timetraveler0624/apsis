import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'

/** Authenticated Host route saving an artifact file strictly inside the session workspace. */
export const APSIS_ARTIFACT_SAVE_ROUTE_PATH = '/api/apsis/ui-shell/artifacts/save' as const

/** Maximum UTF-8 byte length of saved artifact content (2 MiB). */
export const MAX_ARTIFACT_SAVE_BYTES = 2 * 1024 * 1024

/** Maximum wire JSON payload bytes (2 MiB content + headroom for JSON escaping/metadata). */
export const MAX_ARTIFACT_SAVE_BODY_BYTES = 2 * 1024 * 1024 + 256 * 1024

const MAX_SESSION_ID_LENGTH = 256
const MAX_RELATIVE_PATH_LENGTH = 512
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const UNSAFE_SEGMENT_CHAR_RE = /[\\:*?"<>|]/
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/
const WINDOWS_RESERVED_BASENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

export class ArtifactSaveHttpError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(statusCode: number, message: string, code: string) {
    super(message)
    this.name = 'ArtifactSaveHttpError'
    this.statusCode = statusCode
    this.code = code
  }
}

export interface HostWorkspaceLookupContextLike {
  get?(key: string): unknown
}

/**
 * Resolve a `sessionId` to its workspace root directory using DSH Host services
 * (`sessions` -> `sessionPersistence` -> `sandboxPolicy.workspaceRoot`), mirroring
 * `@deepseek-ai/dsh-api-workspace-files`.
 */
export async function resolveSessionWorkspaceRoot(
  ctx: HostWorkspaceLookupContextLike,
  sessionId: string,
): Promise<string | undefined> {
  if (typeof ctx.get !== 'function') return undefined

  const sessionsSvc = ctx.get('sessions') as
    | { get?(id: string): { readonly header?: { readonly cwd?: string } } | undefined }
    | undefined
  let header = sessionsSvc?.get?.(sessionId)?.header

  if (header === undefined) {
    const persistence = ctx.get('sessionPersistence') as
      | { stat?(id: string): Promise<{ readonly header?: { readonly cwd?: string } } | undefined> }
      | undefined
    if (typeof persistence?.stat === 'function') {
      try {
        const stored = await persistence.stat(sessionId)
        header = stored?.header
      } catch {
        header = undefined
      }
    }
  }

  if (header === undefined) return undefined
  if (typeof header.cwd === 'string' && header.cwd.trim().length > 0) {
    return header.cwd.trim()
  }

  const sandboxPolicy = ctx.get('sandboxPolicy') as { readonly workspaceRoot?: string } | undefined
  if (typeof sandboxPolicy?.workspaceRoot === 'string' && sandboxPolicy.workspaceRoot.trim().length > 0) {
    return sandboxPolicy.workspaceRoot.trim()
  }
  return undefined
}

function isPathInsideOrEqual(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function isPathStrictlyInside(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * Validate and normalize a strictly relative, POSIX-style workspace path.
 * Rejects absolute paths, Windows drive paths, backslashes, traversal (`..`),
 * NUL/control chars, empty segments, and unsafe filesystem characters.
 */
export function normalizeArtifactRelativePath(rawPath: unknown): string {
  if (typeof rawPath !== 'string') {
    throw new ArtifactSaveHttpError(400, 'Field "relativePath" must be a string', 'APSIS_ARTIFACT_INVALID_PATH')
  }
  const trimmed = rawPath.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_RELATIVE_PATH_LENGTH) {
    throw new ArtifactSaveHttpError(400, 'Field "relativePath" is empty or too long', 'APSIS_ARTIFACT_INVALID_PATH')
  }
  if (
    CONTROL_CHAR_RE.test(trimmed) ||
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    WINDOWS_DRIVE_PREFIX_RE.test(trimmed) ||
    isAbsolute(trimmed)
  ) {
    throw new ArtifactSaveHttpError(403, 'Artifact path must stay strictly relative to workspace', 'APSIS_ARTIFACT_PATH_FORBIDDEN')
  }

  const rawSegments = trimmed.split('/')
  const normalizedSegments: string[] = []
  for (const segment of rawSegments) {
    if (
      segment.length === 0 ||
      segment === '.' ||
      segment === '..' ||
      UNSAFE_SEGMENT_CHAR_RE.test(segment) ||
      WINDOWS_RESERVED_BASENAME_RE.test(segment)
    ) {
      throw new ArtifactSaveHttpError(403, `Disallowed path segment "${segment}"`, 'APSIS_ARTIFACT_PATH_FORBIDDEN')
    }
    normalizedSegments.push(segment)
  }

  return normalizedSegments.join('/')
}

export interface SaveArtifactFileInput {
  readonly workspaceRoot: string
  readonly relativePath: string
  readonly content: string
  readonly maxContentBytes?: number
  readonly realpath?: (path: string) => string
  readonly lstat?: (path: string) => ReturnType<typeof lstatSync>
}

export interface SaveArtifactFileResult {
  readonly relativePath: string
  readonly bytes: number
}

/**
 * Write UTF-8 artifact content strictly inside `workspaceRoot`, verifying every existing
 * ancestor and target segment is free of symlink escapes before creating directories or writing.
 */
export async function saveArtifactToWorkspace(
  input: SaveArtifactFileInput,
): Promise<SaveArtifactFileResult> {
  const maxContentBytes = input.maxContentBytes ?? MAX_ARTIFACT_SAVE_BYTES
  const resolveRealPath = input.realpath ?? realpathSync
  const inspectLstat = input.lstat ?? lstatSync

  const normalizedRel = normalizeArtifactRelativePath(input.relativePath)
  if (typeof input.content !== 'string') {
    throw new ArtifactSaveHttpError(400, 'Field "content" must be a string', 'APSIS_ARTIFACT_INVALID_CONTENT')
  }

  const payload = Buffer.from(input.content, 'utf8')
  if (payload.byteLength > maxContentBytes) {
    throw new ArtifactSaveHttpError(
      413,
      `Artifact content exceeds maximum size of ${String(maxContentBytes)} bytes`,
      'APSIS_ARTIFACT_TOO_LARGE',
    )
  }

  if (!existsSync(input.workspaceRoot)) {
    throw new ArtifactSaveHttpError(404, 'Session workspace directory does not exist', 'APSIS_ARTIFACT_WORKSPACE_NOT_FOUND')
  }

  let realRoot: string
  try {
    realRoot = resolveRealPath(input.workspaceRoot)
  } catch {
    throw new ArtifactSaveHttpError(404, 'Session workspace directory cannot be resolved', 'APSIS_ARTIFACT_WORKSPACE_NOT_FOUND')
  }

  const segments = normalizedRel.split('/')
  const candidateTarget = resolve(realRoot, ...segments)
  if (!isPathStrictlyInside(realRoot, candidateTarget)) {
    throw new ArtifactSaveHttpError(403, 'Target path escapes workspace root', 'APSIS_ARTIFACT_PATH_FORBIDDEN')
  }

  // Walk every prefix from realRoot down to candidateTarget before mutating anything.
  let cursor = realRoot
  let existingTargetMode: number | undefined
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    const isFinal = i === segments.length - 1
    cursor = join(cursor, seg)
    if (!isPathStrictlyInside(realRoot, cursor)) {
      throw new ArtifactSaveHttpError(403, 'Target path escapes workspace root', 'APSIS_ARTIFACT_PATH_FORBIDDEN')
    }

    let entryStat: ReturnType<typeof lstatSync> | undefined
    try {
      entryStat = inspectLstat(cursor)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        entryStat = undefined
      } else {
        throw new ArtifactSaveHttpError(403, 'Unable to inspect workspace path', 'APSIS_ARTIFACT_PATH_FORBIDDEN')
      }
    }

    if (entryStat === undefined) {
      // Missing directory/file segment: remaining descendants do not exist yet.
      break
    }

    if (entryStat.isSymbolicLink()) {
      throw new ArtifactSaveHttpError(403, 'Symlink path segments are not allowed for artifact saves', 'APSIS_ARTIFACT_SYMLINK_FORBIDDEN')
    }

    let resolvedCursor: string
    try {
      resolvedCursor = resolveRealPath(cursor)
    } catch {
      throw new ArtifactSaveHttpError(403, 'Unable to resolve workspace path', 'APSIS_ARTIFACT_PATH_FORBIDDEN')
    }
    if (!isPathStrictlyInside(realRoot, resolvedCursor)) {
      throw new ArtifactSaveHttpError(403, 'Resolved path escapes workspace root', 'APSIS_ARTIFACT_PATH_FORBIDDEN')
    }

    if (isFinal) {
      if (!entryStat.isFile()) {
        throw new ArtifactSaveHttpError(409, 'Target artifact path already exists as a directory', 'APSIS_ARTIFACT_TARGET_IS_DIR')
      }
      if (typeof entryStat.mode === 'number') {
        existingTargetMode = entryStat.mode & 0o777
      }
    } else if (!entryStat.isDirectory()) {
      throw new ArtifactSaveHttpError(409, 'Parent path segment exists and is not a directory', 'APSIS_ARTIFACT_PARENT_NOT_DIR')
    }
  }

  const parentDir = dirname(candidateTarget)
  if (!isPathInsideOrEqual(realRoot, parentDir)) {
    throw new ArtifactSaveHttpError(403, 'Parent directory escapes workspace root', 'APSIS_ARTIFACT_PATH_FORBIDDEN')
  }

  await mkdir(parentDir, { recursive: true })

  let realParent: string
  try {
    realParent = resolveRealPath(parentDir)
  } catch {
    throw new ArtifactSaveHttpError(403, 'Unable to verify parent directory', 'APSIS_ARTIFACT_PATH_FORBIDDEN')
  }
  if (!isPathInsideOrEqual(realRoot, realParent)) {
    throw new ArtifactSaveHttpError(403, 'Parent directory escapes workspace root', 'APSIS_ARTIFACT_PATH_FORBIDDEN')
  }

  const finalPath = join(realParent, segments[segments.length - 1]!)
  if (!isPathStrictlyInside(realRoot, finalPath)) {
    throw new ArtifactSaveHttpError(403, 'Target path escapes workspace root', 'APSIS_ARTIFACT_PATH_FORBIDDEN')
  }

  // Exclusive temp-file creation (0o600), POSIX mode preservation on overwrite,
  // and pre-rename parent/target confinement re-verification.
  const tempPath = join(realParent, `.apsis-artifact-${randomBytes(8).toString('hex')}.tmp`)
  try {
    await writeFile(tempPath, payload, { flag: 'wx', mode: 0o600 })

    // Re-verify parent realpath and final target lstat immediately before rename.
    let recheckedParent: string
    try {
      recheckedParent = resolveRealPath(parentDir)
    } catch {
      throw new ArtifactSaveHttpError(403, 'Unable to re-verify parent directory', 'APSIS_ARTIFACT_PATH_FORBIDDEN')
    }
    if (!isPathInsideOrEqual(realRoot, recheckedParent) || recheckedParent !== realParent) {
      throw new ArtifactSaveHttpError(403, 'Parent directory changed or escaped workspace root', 'APSIS_ARTIFACT_PATH_FORBIDDEN')
    }

    let finalTargetStat: ReturnType<typeof lstatSync> | undefined
    try {
      finalTargetStat = inspectLstat(finalPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        finalTargetStat = undefined
      } else {
        throw new ArtifactSaveHttpError(403, 'Unable to re-verify target path', 'APSIS_ARTIFACT_PATH_FORBIDDEN')
      }
    }

    if (finalTargetStat !== undefined) {
      if (finalTargetStat.isSymbolicLink()) {
        throw new ArtifactSaveHttpError(
          403,
          'Symlink path segments are not allowed for artifact saves',
          'APSIS_ARTIFACT_SYMLINK_FORBIDDEN',
        )
      }
      if (!finalTargetStat.isFile()) {
        throw new ArtifactSaveHttpError(
          409,
          'Target artifact path already exists as a directory',
          'APSIS_ARTIFACT_TARGET_IS_DIR',
        )
      }
      if (typeof finalTargetStat.mode === 'number') {
        existingTargetMode = finalTargetStat.mode & 0o777
      }
    }

    if (process.platform !== 'win32' && existingTargetMode !== undefined) {
      await chmod(tempPath, existingTargetMode)
    }

    await rename(tempPath, finalPath)
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw err
  }

  return {
    relativePath: normalizedRel,
    bytes: payload.byteLength,
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': String(payload.byteLength),
    ...extraHeaders,
  })
  res.end(payload)
}

function enforceAuth(
  req: IncomingMessage,
  res: ServerResponse,
  rejectUnauthorized: (req: IncomingMessage) => number | undefined,
): boolean {
  const rejection = rejectUnauthorized(req)
  if (rejection === undefined) return true
  const status = rejection === 401 || rejection === 403 || rejection === 503 ? rejection : 401
  const errorMessage =
    status === 503
      ? 'Host connection gate unavailable'
      : status === 403
        ? 'Forbidden'
        : 'Unauthorized'
  sendJson(res, status, {
    ok: false,
    code:
      status === 503
        ? 'APSIS_HOST_AUTH_UNAVAILABLE'
        : status === 403
          ? 'APSIS_HOST_FORBIDDEN'
          : 'APSIS_HOST_UNAUTHORIZED',
    error: errorMessage,
  })
  return false
}

function readBoundedJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolveBody, rejectBody) => {
    const contentLengthHeader = req.headers['content-length']
    if (contentLengthHeader !== undefined) {
      const declared = Number.parseInt(
        Array.isArray(contentLengthHeader) ? contentLengthHeader[0] ?? '' : contentLengthHeader,
        10,
      )
      if (Number.isFinite(declared) && declared > maxBytes) {
        rejectBody(new ArtifactSaveHttpError(413, 'Request payload too large', 'APSIS_HTTP_PAYLOAD_TOO_LARGE'))
        req.resume()
        return
      }
    }

    const chunks: Buffer[] = []
    let totalBytes = 0
    let done = false

    req.on('data', (chunk: Buffer | string) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      totalBytes += buf.byteLength
      if (totalBytes > maxBytes) {
        done = true
        rejectBody(new ArtifactSaveHttpError(413, 'Request payload too large', 'APSIS_HTTP_PAYLOAD_TOO_LARGE'))
        req.resume()
        return
      }
      chunks.push(buf)
    })

    req.on('end', () => {
      if (done) return
      done = true
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        if (!text) {
          resolveBody({})
          return
        }
        resolveBody(JSON.parse(text) as unknown)
      } catch {
        rejectBody(new ArtifactSaveHttpError(400, 'Malformed JSON request body', 'APSIS_HTTP_BAD_JSON'))
      }
    })

    req.on('error', (err) => {
      if (done) return
      done = true
      rejectBody(err)
    })
  })
}

export interface MountArtifactSaveWebRouteOptions {
  readonly webServer: WebServer
  readonly rejectUnauthorized: (req: IncomingMessage) => number | undefined
  readonly resolveWorkspaceRoot: (sessionId: string) => Promise<string | undefined> | string | undefined
  readonly maxBodyBytes?: number
  readonly maxContentBytes?: number
  readonly realpath?: (path: string) => string
  readonly lstat?: (path: string) => ReturnType<typeof lstatSync>
}

/**
 * Mount the fail-closed authenticated `POST /api/apsis/ui-shell/artifacts/save` endpoint
 * onto DSH `webServer`.
 */
export function mountArtifactSaveWebRoute(options: MountArtifactSaveWebRouteOptions): () => void {
  const { webServer, rejectUnauthorized, resolveWorkspaceRoot } = options
  const maxBodyBytes = options.maxBodyBytes ?? MAX_ARTIFACT_SAVE_BODY_BYTES
  const maxContentBytes = options.maxContentBytes ?? MAX_ARTIFACT_SAVE_BYTES

  return webServer.register({
    kind: 'exact',
    path: APSIS_ARTIFACT_SAVE_ROUTE_PATH,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (!enforceAuth(req, res, rejectUnauthorized)) return

      const method = (req.method ?? 'GET').toUpperCase()
      if (method !== 'POST') {
        sendJson(
          res,
          405,
          { ok: false, code: 'APSIS_HTTP_METHOD_NOT_ALLOWED', error: 'Method Not Allowed (expected POST)' },
          { allow: 'POST' },
        )
        return
      }

      const rawContentType = String(req.headers['content-type'] ?? '').trim()
      if (!/^application\/json(?:\s*;|$)/i.test(rawContentType)) {
        sendJson(res, 415, {
          ok: false,
          code: 'APSIS_HTTP_UNSUPPORTED_MEDIA_TYPE',
          error: 'Unsupported Media Type (expected Content-Type: application/json)',
        })
        return
      }

      try {
        const parsed = await readBoundedJsonBody(req, maxBodyBytes)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new ArtifactSaveHttpError(400, 'Expected JSON object payload', 'APSIS_HTTP_BAD_REQUEST')
        }

        const body = parsed as Record<string, unknown>
        const rawSessionId = body.sessionId
        if (typeof rawSessionId !== 'string') {
          throw new ArtifactSaveHttpError(400, 'Field "sessionId" must be a string', 'APSIS_ARTIFACT_INVALID_SESSION')
        }
        const sessionId = rawSessionId.trim()
        if (
          sessionId.length === 0 ||
          sessionId.length > MAX_SESSION_ID_LENGTH ||
          CONTROL_CHAR_RE.test(sessionId) ||
          sessionId.includes('/') ||
          sessionId.includes('\\')
        ) {
          throw new ArtifactSaveHttpError(400, 'Field "sessionId" is invalid', 'APSIS_ARTIFACT_INVALID_SESSION')
        }

        const workspaceRoot = await resolveWorkspaceRoot(sessionId)
        if (typeof workspaceRoot !== 'string' || workspaceRoot.trim().length === 0) {
          throw new ArtifactSaveHttpError(
            404,
            'No workspace root found for the requested session',
            'APSIS_ARTIFACT_WORKSPACE_NOT_FOUND',
          )
        }

        const result = await saveArtifactToWorkspace({
          workspaceRoot: workspaceRoot.trim(),
          relativePath: typeof body.relativePath === 'string' ? body.relativePath : '',
          content: typeof body.content === 'string' ? body.content : (body.content as string),
          maxContentBytes,
          ...(options.realpath ? { realpath: options.realpath } : {}),
          ...(options.lstat ? { lstat: options.lstat } : {}),
        })

        sendJson(res, 200, {
          ok: true,
          relativePath: result.relativePath,
          bytes: result.bytes,
        })
      } catch (err) {
        if (err instanceof ArtifactSaveHttpError) {
          sendJson(res, err.statusCode, {
            ok: false,
            code: err.code,
            error: err.message,
          })
          return
        }
        sendJson(res, 500, {
          ok: false,
          code: 'APSIS_INTERNAL_ERROR',
          error: 'Internal server error',
        })
      }
    },
  })
}
