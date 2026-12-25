import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve as resolvePath } from 'node:path'
import {
  ApsisHttpError,
  enforceApsisAuth,
  enforceApsisJsonContentType,
  enforceApsisMethod,
  readBoundedJsonBody,
  sendApsisJson,
} from './http-action.js'
import { validateApsisExternalPath } from './path-guard.js'

export const APSIS_CORE_PICK_PATH_ENDPOINT = '/api/apsis/core-infra/pick-path'
export const APSIS_CORE_OPEN_DIRECTORY_ENDPOINT = '/api/apsis/core-infra/open-directory'

export interface OpenLocalDirectoryResult {
  readonly ok: boolean
  readonly path?: string
  readonly code?: string
  readonly error?: string
}

export interface NativePathPickerFilter {
  readonly name: string
  readonly extensions: readonly string[]
}

export interface PickLocalPathRequest {
  readonly kind: 'file' | 'directory'
  readonly title?: string
  readonly defaultPath?: string
  readonly filters?: readonly NativePathPickerFilter[]
}

export interface PickLocalPathResult {
  readonly ok: boolean
  readonly canceled: boolean
  readonly path?: string
  readonly code?: string
  readonly error?: string
}

export interface HostDirectoryPickerLike {
  capability():
    | {
        readonly kind: 'native'
        pick(signal: AbortSignal): Promise<string | null>
      }
    | {
        readonly kind: string
      }
}

export interface NativePathPickerCommandOutput {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number | null
}

export type NativePathPickerCommandRunner = (
  command: string,
  args: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv
    readonly signal?: AbortSignal
  },
) => Promise<NativePathPickerCommandOutput>

export interface NativePathPickerInternals {
  readonly platform?: NodeJS.Platform
  readonly runCommand?: NativePathPickerCommandRunner
  readonly getDirectoryPicker?: () => HostDirectoryPickerLike | undefined
}

const MAX_TITLE_LENGTH = 120
const MAX_DEFAULT_PATH_LENGTH = 1024
const MAX_FILTERS = 10
const MAX_EXTENSIONS_PER_FILTER = 16
const MAX_PICK_PATH_BODY_BYTES = 16 * 1024

function stripControlChars(raw: string): string {
  // Remove C0 control chars and DEL so titles/labels never break native dialog filter syntax
  return raw.replace(/[\u0000-\u001f\u007f|]/g, ' ').trim()
}

export function normalizePickLocalPathRequest(raw: unknown): PickLocalPathRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApsisHttpError(400, 'Request body must be a JSON object', 'APSIS_PICK_BAD_REQUEST')
  }
  const obj = raw as Record<string, unknown>
  const kind = obj.kind
  if (kind !== 'file' && kind !== 'directory') {
    throw new ApsisHttpError(
      400,
      'Field "kind" must be "file" or "directory"',
      'APSIS_PICK_BAD_REQUEST',
    )
  }

  let title: string | undefined
  if (typeof obj.title === 'string') {
    const cleaned = stripControlChars(obj.title).slice(0, MAX_TITLE_LENGTH)
    if (cleaned.length > 0) title = cleaned
  }

  let defaultPath: string | undefined
  if (typeof obj.defaultPath === 'string') {
    const trimmed = obj.defaultPath.trim()
    if (trimmed.length > 0 && trimmed.length <= MAX_DEFAULT_PATH_LENGTH && !trimmed.includes('\0')) {
      defaultPath = trimmed
    }
  }

  let filters: NativePathPickerFilter[] | undefined
  if (kind === 'file' && Array.isArray(obj.filters)) {
    const out: NativePathPickerFilter[] = []
    for (const entry of obj.filters.slice(0, MAX_FILTERS)) {
      if (!entry || typeof entry !== 'object') continue
      const rec = entry as Record<string, unknown>
      if (typeof rec.name !== 'string' || !Array.isArray(rec.extensions)) continue
      const name = stripControlChars(rec.name).slice(0, 64)
      if (!name) continue
      const extensions: string[] = []
      for (const ext of rec.extensions.slice(0, MAX_EXTENSIONS_PER_FILTER)) {
        if (typeof ext !== 'string') continue
        const cleanExt = ext.trim().replace(/^\.+/, '').toLowerCase()
        if (/^[a-z0-9][a-z0-9_-]{0,15}$/.test(cleanExt)) {
          extensions.push(cleanExt)
        }
      }
      if (extensions.length > 0) {
        out.push({ name, extensions })
      }
    }
    if (out.length > 0) {
      filters = out
    }
  }

  return {
    kind,
    ...(title ? { title } : {}),
    ...(defaultPath ? { defaultPath } : {}),
    ...(filters ? { filters } : {}),
  }
}

function resolveInitialDirectory(defaultPath?: string): string | undefined {
  if (!defaultPath) return undefined
  try {
    if (existsSync(defaultPath)) {
      const st = statSync(defaultPath)
      if (st.isDirectory()) return defaultPath
      return dirname(defaultPath)
    }
    const parent = dirname(defaultPath)
    if (parent && parent !== defaultPath && existsSync(parent) && statSync(parent).isDirectory()) {
      return parent
    }
  } catch {
    // Ignore unreadable or invalid initial path hints
  }
  return undefined
}

export function buildWin32FileFilter(filters?: readonly NativePathPickerFilter[]): string {
  const segments: string[] = []
  if (filters && filters.length > 0) {
    for (const f of filters) {
      const patterns = f.extensions.map(ext => `*.${ext}`).join(';')
      const label = `${f.name} (${patterns})`
      segments.push(`${label}|${patterns}`)
    }
  }
  segments.push('All files (*.*)|*.*')
  return segments.join('|')
}

const WIN32_PICKER_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$OutputEncoding = [System.Text.Encoding]::UTF8',
  'Add-Type -AssemblyName System.Windows.Forms',
  '[System.Windows.Forms.Application]::EnableVisualStyles()',
  '$owner = New-Object System.Windows.Forms.Form',
  '$owner.TopMost = $true',
  '$owner.ShowInTaskbar = $false',
  '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual',
  '$owner.Location = New-Object System.Drawing.Point(-32000, -32000)',
  '$owner.Size = New-Object System.Drawing.Size(1, 1)',
  '$owner.Opacity = 0',
  '$owner.Show()',
  '$owner.Activate()',
  'try {',
  '  $kind = $env:APSIS_PICK_KIND',
  '  $title = $env:APSIS_PICK_TITLE',
  '  $initDir = $env:APSIS_PICK_INIT_DIR',
  '  if ($kind -eq "directory") {',
  '    $dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
  '    if ($title) { $dlg.Description = $title }',
  '    if ($initDir -and (Test-Path -LiteralPath $initDir -PathType Container)) { $dlg.SelectedPath = $initDir }',
  '    $dlg.ShowNewFolderButton = $true',
  '    if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {',
  '      [Console]::Out.Write($dlg.SelectedPath)',
  '    }',
  '    $dlg.Dispose()',
  '  } else {',
  '    $dlg = New-Object System.Windows.Forms.OpenFileDialog',
  '    if ($title) { $dlg.Title = $title }',
  '    if ($initDir -and (Test-Path -LiteralPath $initDir -PathType Container)) { $dlg.InitialDirectory = $initDir }',
  '    if ($env:APSIS_PICK_FILTER) { $dlg.Filter = $env:APSIS_PICK_FILTER }',
  '    $dlg.Multiselect = $false',
  '    $dlg.CheckFileExists = $true',
  '    if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {',
  '      [Console]::Out.Write($dlg.FileName)',
  '    }',
  '    $dlg.Dispose()',
  '  }',
  '} finally {',
  '  $owner.Close()',
  '  $owner.Dispose()',
  '}',
].join('; ')

const MAC_PICKER_SCRIPT = `
ObjC.import('AppKit');
ObjC.import('Foundation');
function run(argv) {
  var kind = argv[0] || 'file';
  var title = argv[1] || '';
  var initDir = argv[2] || '';
  var extsCsv = argv[3] || '';
  var app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  var panel = $.NSOpenPanel.openPanel;
  panel.canChooseFiles = (kind !== 'directory');
  panel.canChooseDirectories = (kind === 'directory');
  panel.canCreateDirectories = (kind === 'directory');
  panel.allowsMultipleSelection = false;
  if (title) { panel.message = title; }
  if (initDir) {
    panel.directoryURL = $.NSURL.fileURLWithPath(initDir);
  }
  if (kind !== 'directory' && extsCsv) {
    var parts = extsCsv.split(',').filter(function(x) { return x.length > 0; });
    if (parts.length > 0) {
      panel.allowedFileTypes = parts;
    }
  }
  $.NSOperationQueue.mainQueue.addOperationWithBlock(function() {
    app.activateIgnoringOtherApps(true);
  });
  if (panel.runModal !== $.NSModalResponseOK) return '';
  var urls = panel.URLs;
  if (urls.count < 1) return '';
  return ObjC.unwrap(urls.objectAtIndex(0).path);
}`

function defaultCommandRunner(
  command: string,
  args: readonly string[],
  options: { readonly env?: NodeJS.ProcessEnv; readonly signal?: AbortSignal },
): Promise<NativePathPickerCommandOutput> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      const err = new Error('Native picker aborted')
      err.name = 'AbortError'
      reject(err)
      return
    }

    let child: ChildProcess
    try {
      child = spawn(command, [...args], {
        env: options.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      reject(err)
      return
    }

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let settled = false

    const cleanupAbort = (): void => {
      options.signal?.removeEventListener('abort', onAbort)
    }

    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanupAbort()
      try {
        child.kill()
      } catch {
        // Ignore kill error on already exited process
      }
      const err = new Error('Native picker aborted')
      err.name = 'AbortError'
      reject(err)
    }

    options.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    child.on('error', err => {
      if (settled) return
      settled = true
      cleanupAbort()
      reject(err)
    })
    child.on('close', exitCode => {
      if (settled) return
      settled = true
      cleanupAbort()
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode,
      })
    })
  })
}

function cleanSelectedStdout(stdout: string): string | null {
  const trimmed = stdout.replace(/^\uFEFF/, '').replace(/[\r\n]+$/, '')
  return trimmed.length > 0 ? trimmed : null
}

export async function pickNativeLocalPath(
  req: PickLocalPathRequest,
  signal?: AbortSignal,
  internals: NativePathPickerInternals = {},
): Promise<PickLocalPathResult> {
  const platform = internals.platform ?? process.platform
  const run = internals.runCommand ?? defaultCommandRunner
  const initDir = resolveInitialDirectory(req.defaultPath)

  // Prefer DSH's native Win32/macOS/Linux modern directory picker when available for directories
  if (req.kind === 'directory') {
    const hostDirPicker = internals.getDirectoryPicker?.()
    const cap = hostDirPicker?.capability()
    if (cap && cap.kind === 'native' && 'pick' in cap && typeof cap.pick === 'function') {
      const controller = new AbortController()
      const onParentAbort = (): void => controller.abort()
      signal?.addEventListener('abort', onParentAbort, { once: true })
      try {
        const picked = await cap.pick(controller.signal)
        if (!picked) {
          return { ok: true, canceled: true }
        }
        return { ok: true, canceled: false, path: picked }
      } finally {
        signal?.removeEventListener('abort', onParentAbort)
      }
    }
  }

  if (platform === 'win32') {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      APSIS_PICK_KIND: req.kind,
      APSIS_PICK_TITLE: req.title ?? '',
      APSIS_PICK_INIT_DIR: initDir ?? '',
      APSIS_PICK_FILTER: req.kind === 'file' ? buildWin32FileFilter(req.filters) : '',
    }
    const res = await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', WIN32_PICKER_SCRIPT],
      { env, signal },
    )
    if (res.exitCode !== 0) {
      return {
        ok: false,
        canceled: false,
        error: res.stderr.trim() || `Native file picker exited with code ${String(res.exitCode)}`,
      }
    }
    const selected = cleanSelectedStdout(res.stdout)
    return selected ? { ok: true, canceled: false, path: selected } : { ok: true, canceled: true }
  }

  if (platform === 'darwin') {
    const allExts = req.filters ? [...new Set(req.filters.flatMap(f => f.extensions))] : []
    const res = await run(
      'osascript',
      [
        '-l',
        'JavaScript',
        '-e',
        MAC_PICKER_SCRIPT,
        req.kind,
        req.title ?? '',
        initDir ?? '',
        allExts.join(','),
      ],
      { signal },
    )
    if (res.exitCode !== 0) {
      return {
        ok: false,
        canceled: false,
        error: res.stderr.trim() || `Native picker exited with code ${String(res.exitCode)}`,
      }
    }
    const selected = cleanSelectedStdout(res.stdout)
    return selected ? { ok: true, canceled: false, path: selected } : { ok: true, canceled: true }
  }

  if (platform === 'linux') {
    const zenityArgs = ['--file-selection']
    if (req.kind === 'directory') zenityArgs.push('--directory')
    if (req.title) zenityArgs.push(`--title=${req.title}`)
    if (initDir) zenityArgs.push(`--filename=${initDir.endsWith('/') ? initDir : `${initDir}/`}`)
    if (req.kind === 'file' && req.filters) {
      for (const f of req.filters) {
        const globs = f.extensions.map(ext => `*.${ext}`).join(' ')
        zenityArgs.push(`--file-filter=${f.name} | ${globs}`)
      }
    }
    try {
      const res = await run('zenity', zenityArgs, { signal })
      if (res.exitCode === 1) return { ok: true, canceled: true }
      if (res.exitCode !== 0) {
        return {
          ok: false,
          canceled: false,
          error: res.stderr.trim() || `zenity exited with code ${String(res.exitCode)}`,
        }
      }
      const selected = cleanSelectedStdout(res.stdout)
      return selected
        ? { ok: true, canceled: false, path: selected }
        : { ok: true, canceled: true }
    } catch (err) {
      if ((err as { code?: unknown })?.code !== 'ENOENT') throw err
    }

    const kdialogArgs =
      req.kind === 'directory'
        ? ['--getexistingdirectory', initDir ?? '.']
        : ['--getopenfilename', initDir ?? '.']
    if (req.title) kdialogArgs.push('--title', req.title)
    try {
      const res = await run('kdialog', kdialogArgs, { signal })
      if (res.exitCode === 1) return { ok: true, canceled: true }
      if (res.exitCode !== 0) {
        return {
          ok: false,
          canceled: false,
          error: res.stderr.trim() || `kdialog exited with code ${String(res.exitCode)}`,
        }
      }
      const selected = cleanSelectedStdout(res.stdout)
      return selected
        ? { ok: true, canceled: false, path: selected }
        : { ok: true, canceled: true }
    } catch (err) {
      if ((err as { code?: unknown })?.code === 'ENOENT') {
        return {
          ok: false,
          canceled: false,
          error: 'No native file picker available (install zenity or kdialog).',
        }
      }
      throw err
    }
  }

  return {
    ok: false,
    canceled: false,
    error: `Native file picker is unsupported on platform "${platform}".`,
  }
}

export interface MountNativePathPickerRouteOptions {
  readonly webServer: {
    register(route: {
      readonly kind: 'exact'
      readonly path: string
      handler(req: IncomingMessage, res: ServerResponse): void | Promise<void>
    }): () => void
  }
  readonly rejectUnauthorized: (req: IncomingMessage) => number | undefined
  readonly getDirectoryPicker?: () => HostDirectoryPickerLike | undefined
  readonly internals?: NativePathPickerInternals
  readonly onInternalError?: (err: unknown) => void
}

export interface NormalizeOpenDirectoryOptions {
  /** Override forbidden `~/.dsh` directory in tests without touching the real user home. */
  readonly forbiddenDshHomeDir?: string
}

export function normalizeOpenDirectoryRequest(
  raw: unknown,
  options: NormalizeOpenDirectoryOptions = {},
): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApsisHttpError(400, 'Request body must be a JSON object', 'APSIS_OPEN_DIR_BAD_REQUEST')
  }
  const rawPath = (raw as Record<string, unknown>).path
  if (typeof rawPath !== 'string') {
    throw new ApsisHttpError(400, 'Field "path" must be a string', 'APSIS_OPEN_DIR_BAD_REQUEST')
  }
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.length > MAX_DEFAULT_PATH_LENGTH || trimmed.includes('\0')) {
    throw new ApsisHttpError(400, 'Invalid directory path', 'APSIS_OPEN_DIR_BAD_REQUEST')
  }
  const expanded =
    trimmed === '~'
      ? homedir()
      : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
        ? resolvePath(homedir(), trimmed.slice(2))
        : trimmed
  const dshHomeDir = options.forbiddenDshHomeDir ?? join(homedir(), '.dsh')
  const guard = validateApsisExternalPath({
    rawPath: expanded,
    allowUncPaths: false,
    forbiddenRoots: [
      {
        rootDir: dshHomeDir,
        label: '~/.dsh',
        statusCode: 403,
        detail: 'Opening the upstream ~/.dsh directory is forbidden for Apsis isolation.',
      },
    ],
  })
  if (!guard.ok) {
    const code =
      guard.reason === 'invalid_path' ? 'APSIS_OPEN_DIR_BAD_REQUEST' : 'APSIS_OPEN_DIR_FORBIDDEN'
    throw new ApsisHttpError(guard.statusCode, guard.message, code)
  }
  return guard.canonicalPath
}

export async function openNativeLocalDirectory(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<OpenLocalDirectoryResult> {
  if (!existsSync(targetPath)) {
    return {
      ok: false,
      code: 'APSIS_DIR_NOT_FOUND',
      error: `Directory does not exist: ${targetPath}`,
    }
  }
  let stat: ReturnType<typeof statSync>
  try {
    stat = statSync(targetPath)
  } catch (err) {
    return {
      ok: false,
      code: 'APSIS_OPEN_DIR_FAILED',
      error: err instanceof Error ? err.message : String(err),
    }
  }
  if (!stat.isDirectory()) {
    return {
      ok: false,
      code: 'APSIS_NOT_A_DIRECTORY',
      error: `Path is not a directory: ${targetPath}`,
    }
  }

  let command: string
  let args: readonly string[]
  if (platform === 'win32') {
    command = 'explorer.exe'
    args = [targetPath]
  } else if (platform === 'darwin') {
    command = 'open'
    args = [targetPath]
  } else if (platform === 'linux') {
    command = 'xdg-open'
    args = [targetPath]
  } else {
    return {
      ok: false,
      code: 'APSIS_UNSUPPORTED_PLATFORM',
      error: `Opening local directories is unsupported on platform "${platform}".`,
    }
  }

  return await new Promise<OpenLocalDirectoryResult>(resolve => {
    let settled = false
    const finish = (res: OpenLocalDirectoryResult): void => {
      if (settled) return
      settled = true
      resolve(res)
    }
    try {
      const child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false,
      })
      child.once('error', err => {
        finish({
          ok: false,
          code: 'APSIS_OPEN_DIR_FAILED',
          error: err.message,
        })
      })
      child.once('spawn', () => {
        child.unref()
        finish({ ok: true, path: targetPath })
      })
    } catch (err) {
      finish({
        ok: false,
        code: 'APSIS_OPEN_DIR_FAILED',
        error: err instanceof Error ? err.message : String(err),
      })
    }
  })
}

export function mountNativePathPickerRoute(
  options: MountNativePathPickerRouteOptions,
): () => void {
  let inFlight = false
  let activeAbort: AbortController | null = null

  const unregister = options.webServer.register({
    kind: 'exact',
    path: APSIS_CORE_PICK_PATH_ENDPOINT,
    async handler(req, res) {
      if (!enforceApsisAuth(req, res, options.rejectUnauthorized)) return
      if (!enforceApsisMethod(req, res, 'POST')) return
      if (!enforceApsisJsonContentType(req, res)) return

      let parsedReq: PickLocalPathRequest
      try {
        const rawBody = await readBoundedJsonBody(req, MAX_PICK_PATH_BODY_BYTES)
        parsedReq = normalizePickLocalPathRequest(rawBody)
      } catch (err) {
        if (err instanceof ApsisHttpError) {
          sendApsisJson(res, err.statusCode, {
            ok: false,
            canceled: false,
            code: err.code,
            error: err.message,
          })
          return
        }
        sendApsisJson(res, 400, {
          ok: false,
          canceled: false,
          code: 'APSIS_PICK_BAD_REQUEST',
          error: 'Invalid picker request payload',
        })
        return
      }

      if (inFlight) {
        sendApsisJson(res, 409, {
          ok: false,
          canceled: false,
          code: 'APSIS_PICKER_BUSY',
          error: 'A native file picker dialog is already open',
        })
        return
      }

      inFlight = true
      const controller = new AbortController()
      activeAbort = controller

      // Listen on `res` close (NOT `req` close, which fires right after request body EOF in Node 18+/24)
      const onResClose = (): void => {
        if (!res.writableEnded) {
          controller.abort()
        }
      }
      res.once('close', onResClose)

      try {
        const result = await pickNativeLocalPath(parsedReq, controller.signal, {
          ...options.internals,
          getDirectoryPicker: options.internals?.getDirectoryPicker ?? options.getDirectoryPicker,
        })
        if (res.writableEnded || res.destroyed) return
        sendApsisJson(res, 200, result)
      } catch (err) {
        if (res.writableEnded || res.destroyed) return
        if ((err as { name?: unknown })?.name === 'AbortError') {
          sendApsisJson(res, 200, { ok: true, canceled: true })
          return
        }
        options.onInternalError?.(err)
        sendApsisJson(res, 500, {
          ok: false,
          canceled: false,
          code: 'APSIS_PICK_FAILED',
          error: err instanceof Error ? err.message : String(err),
        })
      } finally {
        res.removeListener('close', onResClose)
        if (activeAbort === controller) {
          activeAbort = null
        }
        inFlight = false
      }
    },
  })

  return () => {
    activeAbort?.abort()
    activeAbort = null
    unregister()
  }
}

export function mountOpenLocalDirectoryRoute(
  options: Pick<
    MountNativePathPickerRouteOptions,
    'webServer' | 'rejectUnauthorized' | 'internals' | 'onInternalError'
  >,
): () => void {
  const unregisterOpenDir = options.webServer.register({
    kind: 'exact',
    path: APSIS_CORE_OPEN_DIRECTORY_ENDPOINT,
    async handler(req, res) {
      if (!enforceApsisAuth(req, res, options.rejectUnauthorized)) return
      if (!enforceApsisMethod(req, res, 'POST')) return
      if (!enforceApsisJsonContentType(req, res)) return

      let targetPath: string
      try {
        const rawBody = await readBoundedJsonBody(req, MAX_PICK_PATH_BODY_BYTES)
        targetPath = normalizeOpenDirectoryRequest(rawBody)
      } catch (err) {
        if (err instanceof ApsisHttpError) {
          sendApsisJson(res, err.statusCode, {
            ok: false,
            code: err.code,
            error: err.message,
          })
          return
        }
        sendApsisJson(res, 400, {
          ok: false,
          code: 'APSIS_OPEN_DIR_BAD_REQUEST',
          error: 'Invalid open-directory request payload',
        })
        return
      }

      try {
        const result = await openNativeLocalDirectory(targetPath, options.internals?.platform)
        if (res.writableEnded || res.destroyed) return
        const statusCode = result.ok
          ? 200
          : result.code === 'APSIS_DIR_NOT_FOUND'
            ? 404
            : result.code === 'APSIS_NOT_A_DIRECTORY'
              ? 400
              : 500
        sendApsisJson(res, statusCode, result)
      } catch (err) {
        if (res.writableEnded || res.destroyed) return
        options.onInternalError?.(err)
        sendApsisJson(res, 500, {
          ok: false,
          code: 'APSIS_OPEN_DIR_FAILED',
          error: err instanceof Error ? err.message : String(err),
        })
      }
    },
  })

  return () => {
    unregisterOpenDir()
  }
}
