import { lstat, mkdir, realpath } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'

/** Authenticated Host route preparing the local `apsis-chat` quick-start workspace directory. */
export const APSIS_QUICK_CHAT_WORKSPACE_ROUTE_PATH = '/api/apsis/ui-shell/workspaces/quick-chat' as const

export const QUICK_CHAT_WORKSPACE_LEAF = 'apsis-chat' as const

export interface ResolveQuickChatWorkspaceDirOptions {
  readonly profileDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface MountQuickChatWorkspaceWebRouteOptions {
  readonly webServer: WebServer
  readonly rejectUnauthorized: (req: IncomingMessage) => number | undefined
  readonly profileDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

export class QuickChatPathBoundaryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'QuickChatPathBoundaryError'
  }
}

function expandTildePath(rawPath: string): string {
  if (rawPath === '~') return homedir()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(homedir(), rawPath.slice(2))
  }
  return rawPath
}

function isPathStrictlyInside(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * Resolve the active Apsis profile root directory (`DSH_HOME` -> `profileDir` -> `~/.apsis`),
 * never falling back to `~/.dsh`.
 */
export function resolveQuickChatProfileBaseDir(
  options?: ResolveQuickChatWorkspaceDirOptions,
): string {
  const envMap = options?.env ?? process.env
  const dshHome = envMap.DSH_HOME?.trim()
  if (dshHome && dshHome.length > 0) {
    return resolve(expandTildePath(dshHome))
  }
  const profileDir = options?.profileDir?.trim()
  if (profileDir && profileDir.length > 0) {
    return resolve(expandTildePath(profileDir))
  }
  return join(homedir(), '.apsis')
}

/**
 * Resolve the dedicated quick-chat workspace directory under the active Apsis profile
 * (`DSH_HOME` -> `profileDir` -> `~/.apsis`), never touching `~/.dsh` or arbitrary paths.
 */
export function resolveQuickChatWorkspaceDir(
  options?: ResolveQuickChatWorkspaceDirOptions,
): string {
  return join(resolveQuickChatProfileBaseDir(options), 'workspaces', QUICK_CHAT_WORKSPACE_LEAF)
}

function isNodeErrno(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === code)
}

/**
 * Create `<profileBase>/workspaces/apsis-chat` step-by-step while rejecting any
 * symlink / Windows junction escape outside the canonical profile root.
 * Never falls back to an uncanonicalized path when `realpath` fails.
 */
export async function ensureContainedQuickChatWorkspaceDir(
  options?: ResolveQuickChatWorkspaceDirOptions,
): Promise<string> {
  const profileBase = resolveQuickChatProfileBaseDir(options)
  await mkdir(profileBase, { recursive: true })
  const realBase = await realpath(profileBase)

  let currentReal = realBase
  for (const segment of ['workspaces', QUICK_CHAT_WORKSPACE_LEAF] as const) {
    const candidate = join(currentReal, segment)
    let needsCreate = false
    try {
      const stat = await lstat(candidate)
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new QuickChatPathBoundaryError(
          `Quick-chat workspace segment "${segment}" must be a real directory inside profile root`,
        )
      }
    } catch (err) {
      if (err instanceof QuickChatPathBoundaryError) throw err
      if (!isNodeErrno(err, 'ENOENT')) throw err
      needsCreate = true
    }

    if (needsCreate) {
      try {
        await mkdir(candidate)
      } catch (err) {
        if (!isNodeErrno(err, 'EEXIST')) throw err
      }
      // Re-inspect after create (or concurrent EEXIST) before trusting the segment.
      const statAfter = await lstat(candidate)
      if (statAfter.isSymbolicLink() || !statAfter.isDirectory()) {
        throw new QuickChatPathBoundaryError(
          `Quick-chat workspace segment "${segment}" must be a real directory inside profile root`,
        )
      }
    }

    const realNext = await realpath(candidate)
    if (!isPathStrictlyInside(realBase, realNext)) {
      throw new QuickChatPathBoundaryError(
        `Quick-chat workspace path "${segment}" escaped profile root boundary`,
      )
    }
    currentReal = realNext
  }

  return currentReal
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.writableEnded) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': String(Buffer.byteLength(payload, 'utf8')),
    ...extraHeaders,
  })
  res.end(payload)
}

/**
 * Mount the authenticated `POST /api/apsis/ui-shell/workspaces/quick-chat` Host route.
 * Works across all directory-picker backends (native desktop, local web, and remote web)
 * without accepting any client-controlled filesystem path.
 */
export function mountQuickChatWorkspaceWebRoute(
  options: MountQuickChatWorkspaceWebRouteOptions,
): () => void {
  const { webServer, rejectUnauthorized, profileDir, env } = options

  return webServer.register({
    kind: 'exact',
    path: APSIS_QUICK_CHAT_WORKSPACE_ROUTE_PATH,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const rejection = rejectUnauthorized(req)
      if (rejection !== undefined) {
        const status = rejection === 401 || rejection === 403 || rejection === 503 ? rejection : 401
        const msg =
          status === 503 ? 'Service Unavailable' : status === 403 ? 'Forbidden' : 'Unauthorized'
        sendJson(res, status, { ok: false, error: msg })
        return
      }

      const method = (req.method ?? 'GET').toUpperCase()
      if (method !== 'POST') {
        sendJson(
          res,
          405,
          { ok: false, error: 'Method Not Allowed (expected POST)' },
          { allow: 'POST' },
        )
        return
      }

      try {
        const canonicalPath = await ensureContainedQuickChatWorkspaceDir({
          ...(profileDir ? { profileDir } : {}),
          ...(env ? { env } : {}),
        })
        if (res.writableEnded || req.destroyed) return
        sendJson(res, 200, { ok: true, path: canonicalPath })
      } catch (err) {
        if (res.writableEnded || req.destroyed) return
        if (err instanceof QuickChatPathBoundaryError) {
          sendJson(res, 403, {
            ok: false,
            error: 'Quick-chat workspace path escapes profile boundary',
          })
          return
        }
        sendJson(res, 500, {
          ok: false,
          error: 'Failed to prepare quick-chat workspace directory',
        })
      }
    },
  })
}
