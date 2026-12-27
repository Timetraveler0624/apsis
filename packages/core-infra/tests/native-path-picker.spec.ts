import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import {
  APSIS_CORE_OPEN_DIRECTORY_ENDPOINT,
  APSIS_CORE_PICK_PATH_ENDPOINT,
  buildWin32FileFilter,
  mountNativePathPickerRoute,
  mountOpenLocalDirectoryRoute,
  normalizeOpenDirectoryRequest,
  normalizePickLocalPathRequest,
  pickNativeLocalPath,
  type NativePathPickerCommandRunner,
} from '../src/native-path-picker.js'

function createMockReq(options: {
  method?: string
  contentType?: string
  body?: unknown
  rawBody?: string
}): IncomingMessage {
  const ee = new EventEmitter() as IncomingMessage & EventEmitter
  ee.method = options.method ?? 'POST'
  ee.url = APSIS_CORE_PICK_PATH_ENDPOINT
  ee.headers = {
    ...(options.contentType !== undefined
      ? { 'content-type': options.contentType }
      : { 'content-type': 'application/json' }),
  }
  queueMicrotask(() => {
    const payload =
      options.rawBody !== undefined
        ? options.rawBody
        : options.body !== undefined
          ? JSON.stringify(options.body)
          : ''
    if (payload.length > 0) {
      ee.emit('data', Buffer.from(payload, 'utf8'))
    }
    ee.emit('end')
  })
  return ee
}

function createMockRes(): {
  readonly res: ServerResponse & EventEmitter
  readonly getStatus: () => number
  readonly getJson: () => Record<string, unknown>
} {
  const ee = new EventEmitter() as ServerResponse & EventEmitter
  let status = 200
  let raw = ''
  ee.writableEnded = false
  ee.destroyed = false
  ee.writeHead = ((code: number) => {
    status = code
    return ee
  }) as unknown as ServerResponse['writeHead']
  ee.setHeader = vi.fn() as unknown as ServerResponse['setHeader']
  ee.end = ((chunk?: string | Buffer) => {
    if (chunk !== undefined) {
      raw += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    }
    ee.writableEnded = true
    return ee
  }) as unknown as ServerResponse['end']
  return {
    res: ee,
    getStatus: () => status,
    getJson: () => (raw ? (JSON.parse(raw) as Record<string, unknown>) : {}),
  }
}

describe('native-path-picker', () => {
  it('normalizes and sanitizes picker requests and builds safe Win32 filters', () => {
    const normalized = normalizePickLocalPathRequest({
      kind: 'file',
      title: '选择|人设\n文件',
      defaultPath: '  D:\\docs\\persona.md  ',
      filters: [
        { name: 'Markdown|Docs', extensions: ['.MD', 'markdown', '../bad', 'txt;rm -rf'] },
      ],
    })

    expect(normalized.kind).toBe('file')
    expect(normalized.title).toBe('选择 人设 文件')
    expect(normalized.defaultPath).toBe('D:\\docs\\persona.md')
    expect(normalized.filters).toEqual([
      { name: 'Markdown Docs', extensions: ['md', 'markdown'] },
    ])
    expect(buildWin32FileFilter(normalized.filters)).toBe(
      'Markdown Docs (*.md;*.markdown)|*.md;*.markdown|All files (*.*)|*.*',
    )

    expect(() => normalizePickLocalPathRequest({ kind: 'symlink' })).toThrow(/kind/)
  })

  it('picks files on win32 via env-isolated PowerShell OpenFileDialog and handles UTF-8 paths and cancel', async () => {
    const calls: Array<{ command: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = []
    const runner: NativePathPickerCommandRunner = async (command, args, opts) => {
      calls.push({ command, args, env: opts.env })
      return {
        stdout: 'D:\\workspace\\Partner_home\\AGENTS.md\r\n',
        stderr: '',
        exitCode: 0,
      }
    }

    const picked = await pickNativeLocalPath(
      {
        kind: 'file',
        title: '选择 Markdown 文件',
        filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }],
      },
      undefined,
      { platform: 'win32', runCommand: runner },
    )
    expect(picked).toEqual({
      ok: true,
      canceled: false,
      path: 'D:\\workspace\\Partner_home\\AGENTS.md',
    })
    expect(calls[0]?.command).toBe('powershell.exe')
    expect(calls[0]?.env?.APSIS_PICK_KIND).toBe('file')
    expect(calls[0]?.env?.APSIS_PICK_FILTER).toContain('*.md;*.markdown')

    const canceled = await pickNativeLocalPath(
      { kind: 'file' },
      undefined,
      {
        platform: 'win32',
        runCommand: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      },
    )
    expect(canceled).toEqual({ ok: true, canceled: true })
  })

  it('prefers host DSH native directoryPicker for kind=directory when available', async () => {
    const hostPick = vi.fn(async () => 'D:\\backups\\apsis-memory')
    const runner = vi.fn()
    const res = await pickNativeLocalPath(
      { kind: 'directory', title: '选择目录' },
      undefined,
      {
        platform: 'win32',
        runCommand: runner,
        getDirectoryPicker: () => ({
          capability: () => ({ kind: 'native', pick: hostPick }),
        }),
      },
    )

    expect(res).toEqual({ ok: true, canceled: false, path: 'D:\\backups\\apsis-memory' })
    expect(hostPick).toHaveBeenCalledTimes(1)
    expect(runner).not.toHaveBeenCalled()
  })

  it('enforces auth, single in-flight lock (409), and res-close cancellation on HTTP route', async () => {
    let registeredHandler:
      | ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>)
      | undefined
    let releasePicker!: (value: { stdout: string; stderr: string; exitCode: number }) => void
    let abortedSignal: AbortSignal | undefined

    const dispose = mountNativePathPickerRoute({
      webServer: {
        register(route) {
          registeredHandler = route.handler
          return () => {
            registeredHandler = undefined
          }
        },
      },
      rejectUnauthorized: req => (req.headers['content-type'] === 'unauth' ? 401 : undefined),
      internals: {
        platform: 'win32',
        runCommand: (_cmd, _args, opts) => {
          abortedSignal = opts.signal
          return new Promise((resolve, reject) => {
            opts.signal?.addEventListener('abort', () => {
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
            })
            releasePicker = resolve
          })
        },
      },
    })

    try {
      expect(registeredHandler).toBeDefined()

      // 1. Unauthorized rejected fail-closed
      const unauthRes = createMockRes()
      await registeredHandler!(
        createMockReq({ contentType: 'unauth', body: { kind: 'file' } }),
        unauthRes.res,
      )
      expect(unauthRes.getStatus()).toBe(401)

      // 2. Concurrent second pick returns 409 APSIS_PICKER_BUSY
      const firstRes = createMockRes()
      const firstPromise = Promise.resolve(
        registeredHandler!(createMockReq({ body: { kind: 'file' } }), firstRes.res),
      )
      await new Promise(r => setTimeout(r, 10))

      const secondRes = createMockRes()
      await registeredHandler!(createMockReq({ body: { kind: 'file' } }), secondRes.res)
      expect(secondRes.getStatus()).toBe(409)
      expect(secondRes.getJson().code).toBe('APSIS_PICKER_BUSY')

      // 3. First resolves cleanly
      releasePicker({ stdout: 'D:\\docs\\soul.md', stderr: '', exitCode: 0 })
      await firstPromise
      expect(firstRes.getStatus()).toBe(200)
      expect(firstRes.getJson()).toEqual({ ok: true, canceled: false, path: 'D:\\docs\\soul.md' })

      // 4. Client disconnect (res.close before end) aborts active picker cleanly
      const abortRes = createMockRes()
      const abortPromise = Promise.resolve(
        registeredHandler!(createMockReq({ body: { kind: 'file' } }), abortRes.res),
      )
      await new Promise(r => setTimeout(r, 10))
      expect(abortedSignal?.aborted).toBe(false)
      abortRes.res.emit('close')
      await abortPromise
      expect(abortedSignal?.aborted).toBe(true)
    } finally {
      dispose()
    }
  })

  it('validates open-directory paths fail-closed (blocks UNC, relative, non-existent) and enforces route auth', async () => {
    expect(() => normalizeOpenDirectoryRequest({ path: '\\\\server\\share' })).toThrow(
      /UNC|device/i,
    )
    expect(() => normalizeOpenDirectoryRequest({ path: 'relative/dir' })).toThrow(/absolute/i)
    expect(() => normalizeOpenDirectoryRequest({ path: '~/.apsis/memory' })).not.toThrow()

    let openHandler:
      | ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>)
      | undefined
    const dispose = mountOpenLocalDirectoryRoute({
      webServer: {
        register(route) {
          expect(route.path).toBe(APSIS_CORE_OPEN_DIRECTORY_ENDPOINT)
          openHandler = route.handler
          return () => {}
        },
      },
      rejectUnauthorized: req => (req.headers['content-type'] === 'unauth' ? 401 : undefined),
    })

    try {
      const unauthRes = createMockRes()
      await openHandler!(
        createMockReq({ contentType: 'unauth', body: { path: '~/.apsis/memory' } }),
        unauthRes.res,
      )
      expect(unauthRes.getStatus()).toBe(401)

      const { tmpdir } = await import('node:os')
      const { join } = await import('node:path')
      const missingRes = createMockRes()
      await openHandler!(
        createMockReq({
          body: { path: join(tmpdir(), '__apsis_definitely_missing_dir_xyz_999999__') },
        }),
        missingRes.res,
      )
      expect(missingRes.getStatus()).toBe(404)
      expect(missingRes.getJson().code).toBe('APSIS_DIR_NOT_FOUND')
    } finally {
      dispose()
    }
  })

  it('[D2-06] enforces ~/.dsh logical + physical fence and rejects \\??\\ NT device paths on open-directory', async () => {
    const { mkdtempSync, mkdirSync, rmSync, symlinkSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const sandbox = mkdtempSync(join(tmpdir(), 'apsis-open-dir-d206-'))
    const fakeDsh = join(sandbox, '.dsh')
    const fakeDshSub = join(fakeDsh, 'profiles', 'default')
    const safeDir = join(sandbox, 'safe-workspace')
    const aliasToDsh = join(sandbox, 'innocent-link')
    mkdirSync(fakeDshSub, { recursive: true })
    mkdirSync(safeDir, { recursive: true })

    let symlinkCreated = false
    try {
      symlinkSync(fakeDsh, aliasToDsh, process.platform === 'win32' ? 'junction' : 'dir')
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }

    try {
      // Reject NT device path `\??\` and extended prefixes `\\?\` / `\\.\`
      expect(() => normalizeOpenDirectoryRequest({ path: '\\??\\C:\\Windows' })).toThrow(
        /device|NT/i,
      )
      expect(() => normalizeOpenDirectoryRequest({ path: '\\\\?\\C:\\Windows' })).toThrow(
        /device|NT/i,
      )
      expect(() => normalizeOpenDirectoryRequest({ path: '\\\\.\\C:\\Windows' })).toThrow(
        /device|NT/i,
      )

      // Reject logical `~/.dsh` and nested child paths
      expect(() => normalizeOpenDirectoryRequest({ path: '~/.dsh' })).toThrow(/\.dsh|forbidden/i)
      expect(() => normalizeOpenDirectoryRequest({ path: '~/.dsh/profiles' })).toThrow(
        /\.dsh|forbidden/i,
      )
      expect(() =>
        normalizeOpenDirectoryRequest({ path: fakeDsh }, { forbiddenDshHomeDir: fakeDsh }),
      ).toThrow(/\.dsh|forbidden/i)
      expect(() =>
        normalizeOpenDirectoryRequest({ path: fakeDshSub }, { forbiddenDshHomeDir: fakeDsh }),
      ).toThrow(/\.dsh|forbidden/i)

      // Reject symlink / junction pointing into forbidden `.dsh`
      if (symlinkCreated) {
        expect(() =>
          normalizeOpenDirectoryRequest({ path: aliasToDsh }, { forbiddenDshHomeDir: fakeDsh }),
        ).toThrow(/\.dsh|forbidden/i)
      }

      // Allow legitimate workspace directory
      expect(
        normalizeOpenDirectoryRequest({ path: safeDir }, { forbiddenDshHomeDir: fakeDsh }),
      ).toBeTruthy()

      // Route returns HTTP 403 APSIS_OPEN_DIR_FORBIDDEN for `~/.dsh` and `\??\`
      let openHandler:
        | ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>)
        | undefined
      const dispose = mountOpenLocalDirectoryRoute({
        webServer: {
          register(route) {
            openHandler = route.handler
            return () => {}
          },
        },
        rejectUnauthorized: () => undefined,
      })
      try {
        const dshRes = createMockRes()
        await openHandler!(createMockReq({ body: { path: '~/.dsh' } }), dshRes.res)
        expect(dshRes.getStatus()).toBe(403)
        expect(dshRes.getJson().code).toBe('APSIS_OPEN_DIR_FORBIDDEN')

        const ntRes = createMockRes()
        await openHandler!(createMockReq({ body: { path: '\\??\\C:\\temp' } }), ntRes.res)
        expect(ntRes.getStatus()).toBe(403)
        expect(ntRes.getJson().code).toBe('APSIS_OPEN_DIR_FORBIDDEN')
      } finally {
        dispose()
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  })
})
