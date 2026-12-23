import type {
  ApsisDesktopBridgeLike,
  ApsisDesktopPickDirectoryOptions,
  ApsisDesktopPickDirectoryResult,
  ApsisDesktopPickFileOptions,
  ApsisDesktopPickFileResult,
} from '../settings/types.js'

export const APSIS_CORE_PICK_PATH_ENDPOINT = '/api/apsis/core-infra/pick-path'
export const APSIS_CORE_OPEN_DIRECTORY_ENDPOINT = '/api/apsis/core-infra/open-directory'

export interface OpenLocalDirectoryResult {
  readonly ok: boolean
  readonly error?: string
}

function getDesktopBridge(): ApsisDesktopBridgeLike | undefined {
  return (globalThis as { apsisDesktop?: ApsisDesktopBridgeLike }).apsisDesktop
}

function getFetchImpl(): typeof fetch | undefined {
  return typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined
}

/**
 * Native local file selection is available in both Electron desktop (`apsisDesktop.pickFile`)
 * and local browser mode via the authenticated host endpoint `POST /api/apsis/core-infra/pick-path`.
 */
export function canPickLocalFile(): boolean {
  return typeof getDesktopBridge()?.pickFile === 'function' || getFetchImpl() !== undefined
}

/**
 * Native local directory selection is available in both Electron desktop (`apsisDesktop.pickDirectory`)
 * and local browser mode via the authenticated host endpoint `POST /api/apsis/core-infra/pick-path`.
 */
export function canPickLocalDirectory(): boolean {
  return typeof getDesktopBridge()?.pickDirectory === 'function' || getFetchImpl() !== undefined
}

async function requestHostNativePicker(
  payload:
    | ({ readonly kind: 'file' } & ApsisDesktopPickFileOptions)
    | ({ readonly kind: 'directory' } & ApsisDesktopPickDirectoryOptions),
): Promise<ApsisDesktopPickFileResult> {
  const fetchFn = getFetchImpl()
  if (!fetchFn) {
    return {
      ok: false,
      canceled: false,
      path: null,
      error: 'Native path picker is unavailable in this environment.',
    }
  }
  try {
    const resp = await fetchFn(APSIS_CORE_PICK_PATH_ENDPOINT, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const data = (await resp.json().catch(() => null)) as Record<string, unknown> | null
    if (!resp.ok) {
      const errMsg =
        typeof data?.error === 'string' && data.error.trim().length > 0
          ? data.error.trim()
          : `Failed to open native picker (HTTP ${String(resp.status)})`
      return { ok: false, canceled: false, path: null, error: errMsg }
    }
    if (data && data.ok === true) {
      const picked = typeof data.path === 'string' && data.path.length > 0 ? data.path : null
      return {
        ok: true,
        canceled: data.canceled === true || picked === null,
        path: picked,
      }
    }
    return {
      ok: false,
      canceled: false,
      path: null,
      error:
        typeof data?.error === 'string' && data.error.trim().length > 0
          ? data.error.trim()
          : 'Native file picker failed.',
    }
  } catch (err) {
    return {
      ok: false,
      canceled: false,
      path: null,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function pickLocalFile(
  options: ApsisDesktopPickFileOptions = {},
): Promise<ApsisDesktopPickFileResult> {
  const bridge = getDesktopBridge()
  if (typeof bridge?.pickFile === 'function') {
    return await bridge.pickFile(options)
  }
  return await requestHostNativePicker({ kind: 'file', ...options })
}

export async function pickLocalDirectory(
  options: ApsisDesktopPickDirectoryOptions = {},
): Promise<ApsisDesktopPickDirectoryResult> {
  const bridge = getDesktopBridge()
  if (typeof bridge?.pickDirectory === 'function') {
    return await bridge.pickDirectory(options)
  }
  return await requestHostNativePicker({ kind: 'directory', ...options })
}

export async function openLocalDirectory(targetPath: string): Promise<OpenLocalDirectoryResult> {
  const fetchFn = getFetchImpl()
  if (!fetchFn) {
    return {
      ok: false,
      error: 'Opening local directory is unavailable in this environment.',
    }
  }
  try {
    const resp = await fetchFn(APSIS_CORE_OPEN_DIRECTORY_ENDPOINT, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: targetPath }),
    })
    const data = (await resp.json().catch(() => null)) as Record<string, unknown> | null
    if (resp.ok && data?.ok === true) {
      return { ok: true }
    }
    const errMsg =
      typeof data?.error === 'string' && data.error.trim().length > 0
        ? data.error.trim()
        : `Failed to open directory (HTTP ${String(resp.status)})`
    return { ok: false, error: errMsg }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}
