import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import electronUpdater from 'electron-updater'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { patchDesktopPrefs, readDesktopPrefs } from '../src/desktop-bridge.js'
import {
  checkDesktopUpdateWithPlan,
  createMacInstallSession,
  releaseNotes,
  startInstaller,
  supportsInPlaceUpdate,
  verifyDownload,
  type UpdaterLike,
} from '../src/electron-updates.js'
import {
  MIRROR_UPDATE_FEED,
  MIRROR_UPDATE_URL,
  parseCustomBuildFeedFromAppUpdateYaml,
  RELEASES_URL,
  resolveManualDownloadUrl,
  resolveUpdateFeedPlan,
  updateFeed,
} from '../src/update-source.js'

const roots: string[] = []
function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'apsis-updates-'))
  roots.push(root)
  return root
}
afterEach(() => {
  vi.useRealTimers()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('release source', () => {
  it('defaults to the upstream Releases channel, normalizes HTTPS directories and requires opt-in for loopback', () => {
    expect(updateFeed()).toEqual({ provider: 'github', owner: 'Timetraveler0624', repo: 'apsis' })
    expect(RELEASES_URL).toBe('https://github.com/Timetraveler0624/apsis/releases/latest')
    expect(updateFeed('https://mirror.example/desktop')).toEqual({ provider: 'generic', url: 'https://mirror.example/desktop/' })
    expect(() => updateFeed('http://127.0.0.1:3123')).toThrow()
    expect(updateFeed('http://127.0.0.1:3123/mirror', true)).toEqual({ provider: 'generic', url: 'http://127.0.0.1:3123/mirror/' })
  })
  it.each([
    'http://example.org/', 'http://localhost/', 'http://127.1/', 'http://127.0.0.1.example.org/',
    'http://127.0.0.1@example.org/', 'http://0x7f000001/', 'ftp://example.org', 'file:///example',
    'https://user:secret@example.org', 'https://example.org/?token=value', 'https://example.org/#fragment',
    'https://example.org/\\oops', ' https://example.org', 'https:///wrong', 'relative', 'javascript:void(0)',
  ])('rejects unsafe or ambiguous update bases even in tests (%s)', value => {
    expect(() => updateFeed(value, true)).toThrow()
  })

  it('orders dual-source failover by locale in auto mode and honors explicit source locks', () => {
    expect(resolveUpdateFeedPlan('auto', { locale: 'zh-CN' }).map(e => e.source)).toEqual(['mirror', 'github'])
    expect(resolveUpdateFeedPlan('auto', { locale: 'zh_TW' }).map(e => e.source)).toEqual(['mirror', 'github'])
    expect(resolveUpdateFeedPlan('auto', { locale: 'en-US' }).map(e => e.source)).toEqual(['github', 'mirror'])
    expect(resolveUpdateFeedPlan('mirror', { locale: 'en-US' })).toEqual([{ source: 'mirror', feed: MIRROR_UPDATE_FEED }])
    expect(resolveUpdateFeedPlan('github', { locale: 'zh-CN' })).toEqual([
      { source: 'github', feed: { provider: 'github', owner: 'Timetraveler0624', repo: 'apsis' } },
    ])
    expect(resolveUpdateFeedPlan('auto', {
      locale: 'zh-CN',
      test: true,
      testFeedUrl: 'http://127.0.0.1:4101/mirror,http://127.0.0.1:4102/github',
    })).toEqual([
      { source: 'mirror', feed: { provider: 'generic', url: 'http://127.0.0.1:4101/mirror/' } },
      { source: 'github', feed: { provider: 'generic', url: 'http://127.0.0.1:4102/github/' } },
    ])
    expect(resolveUpdateFeedPlan('github', {
      locale: 'zh-CN',
      test: true,
      testFeedUrl: 'http://127.0.0.1:4101/mirror,http://127.0.0.1:4102/github',
    })).toEqual([
      { source: 'github', feed: { provider: 'generic', url: 'http://127.0.0.1:4102/github/' } },
    ])
    expect(() => resolveUpdateFeedPlan('auto', {
      test: true,
      testFeedUrl: 'http://127.0.0.1:4101,https://evil.example/a,http://127.0.0.1:4102',
    })).toThrow()
    expect(() => resolveUpdateFeedPlan('auto', { test: true, testFeedUrl: '   ' })).toThrow()
    expect(parseCustomBuildFeedFromAppUpdateYaml('provider: generic\nurl: https://corp.example/updates\n')).toEqual({
      provider: 'generic',
      url: 'https://corp.example/updates/',
    })
    expect(parseCustomBuildFeedFromAppUpdateYaml(`provider: generic\nurl: ${MIRROR_UPDATE_URL}\n`)).toBeUndefined()
    expect(parseCustomBuildFeedFromAppUpdateYaml('provider: github\nowner: Timetraveler0624\nrepo: apsis\n')).toBeUndefined()
    expect(resolveUpdateFeedPlan('auto', {
      locale: 'en-US',
      customBuildFeed: { provider: 'generic', url: 'https://corp.example/updates/' },
    })).toEqual([{ source: 'mirror', feed: { provider: 'generic', url: 'https://corp.example/updates/' } }])
  })

  it('derives trusted HTTPS manual download URLs per resolved source and platform', () => {
    expect(resolveManualDownloadUrl({ resolvedSource: 'github', version: '0.2.0', platform: 'darwin', arch: 'arm64' }))
      .toBe(RELEASES_URL)
    expect(resolveManualDownloadUrl({ resolvedSource: 'mirror', version: '0.2.0', platform: 'darwin', arch: 'arm64' }))
      .toBe(`${MIRROR_UPDATE_URL}apsis-0.2.0-mac-arm64.dmg`)
    expect(resolveManualDownloadUrl({ resolvedSource: 'mirror', version: '0.2.0', platform: 'darwin', arch: 'x64' }))
      .toBe(`${MIRROR_UPDATE_URL}apsis-0.2.0-mac-x64.dmg`)
    expect(resolveManualDownloadUrl({
      resolvedSource: 'mirror', version: '0.2.0', platform: 'win32', fileNames: ['apsis-0.2.0-win-x64.exe'],
    })).toBe(`${MIRROR_UPDATE_URL}apsis-0.2.0-win-x64.exe`)
    expect(resolveManualDownloadUrl({
      resolvedSource: 'mirror', version: '0.2.0', platform: 'win32', fileNames: ['../evil.exe'],
    })).toBe(RELEASES_URL)
  })

  it('bounds HTML and multi-version notes and converts paragraphs to text', () => {
    expect(releaseNotes('<p>Alpha &amp; Beta</p><br><b>Gamma</b>')).toMatch(/^Alpha & Beta\n+Gamma$/)
    expect(releaseNotes([{ version: '2.1.0', note: 'A' }, { version: '2.0.0', note: 'B' }])).toBe('A\nB')
    expect(releaseNotes('x'.repeat(8193))).toHaveLength(4096)
    expect(releaseNotes(undefined)).toBe('')
  })
})

describe('signed macOS handoff', () => {
  it('releases real MacUpdater proxies on ordinary exit, error, timeout and retry without accumulating native listeners', async () => {
    const app = new EventEmitter()
    const native = Object.assign(new EventEmitter(), {
      checkForUpdates: vi.fn(), setFeedURL: vi.fn(), quitAndInstall: vi.fn(() => app.emit('before-quit')),
    })
    // Only Electron/Squirrel is simulated. Bypass the Electron-only constructor and
    // run the pinned MacUpdater's actual proxy and quitAndInstall methods on every OS.
    const updater = Object.assign(Object.create(electronUpdater.MacUpdater.prototype) as EventEmitter & {
      server?: Server
      updateDownloaded(file: { url: URL; info: { size: number } }, event: { downloadedFile: string }): Promise<unknown>
      quitAndInstall(): void
    }, {
      nativeUpdater: native, _logger: { info: vi.fn() }, autoInstallOnAppQuit: false,
      autoRunAppAfterInstall: true, squirrelDownloadedUpdate: false, downloadedUpdateHelper: {} as object | null,
    })
    const markReady = () => { updater.squirrelDownloadedUpdate = true }
    native.on('update-downloaded', markReady)
    native.on('error', error => updater.emit('error', error))
    const downloadedFile = join(scratch(), 'test.zip')
    writeFileSync(downloadedFile, 'zip')
    const prepare = async () => {
      updater.downloadedUpdateHelper = {}
      await updater.updateDownloaded({ url: new URL('https://example.org/test.zip'), info: { size: 3 } }, { downloadedFile })
      expect(updater.server?.address()).toMatchObject({ address: '127.0.0.1' })
      return createMacInstallSession(updater, app as Electron.App, native as unknown as Electron.AutoUpdater)
    }
    const expectReleased = () => {
      expect(updater.server?.listening).toBe(false)
      expect(updater.downloadedUpdateHelper).toBeNull()
      expect(native.listeners('update-downloaded')).toEqual([markReady])
      expect(native.listenerCount('update-not-available')).toBe(0)
      expect(updater.listenerCount('error')).toBe(0)
      expect(app.listenerCount('before-quit')).toBe(0)
    }
    try {
      const later = await prepare()
      later.dispose()
      later.dispose()
      expectReleased()
      await expect(later.quitAndInstall()).rejects.toThrow()
      expect(native.checkForUpdates).not.toHaveBeenCalled()

      const first = await prepare()
      const failed = first.quitAndInstall()
      expect(first.quitAndInstall()).toBe(failed)
      expect(native.checkForUpdates).toHaveBeenCalledOnce()
      native.emit('error', Error('Squirrel failed'))
      await expect(failed).rejects.toThrow('Squirrel failed')
      expectReleased()

      const retry = await prepare()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const timeout = expect(retry.quitAndInstall()).rejects.toThrow('Installer did not start')
      await vi.advanceTimersByTimeAsync(60_000)
      await timeout
      vi.useRealTimers()
      expectReleased()
      native.emit('update-downloaded')
      expect(native.quitAndInstall).not.toHaveBeenCalled()

      const cancelled = await prepare()
      const stopped = expect(cancelled.quitAndInstall()).rejects.toThrow('Native update unavailable')
      cancelled.dispose()
      await stopped
      expectReleased()

      const missing = await prepare()
      const unavailable = expect(missing.quitAndInstall()).rejects.toThrow('Native update unavailable')
      native.emit('update-not-available')
      await unavailable
      expectReleased()

      const next = await prepare()
      const running = next.quitAndInstall()
      expect(native.quitAndInstall).not.toHaveBeenCalled()
      native.emit('update-downloaded')
      await running
      expectReleased()
      native.emit('update-downloaded')
      expect(native.quitAndInstall).toHaveBeenCalledOnce()
    } finally {
      if (updater.server?.listening) updater.server.close()
    }
  })
})

describe('desktop policies', () => {
  it('preserves hotkeys and the opt-out across independent atomic edits', () => {
    const root = scratch()
    patchDesktopPrefs(root, { globalHotkey: 'Ctrl+Shift+G' })
    patchDesktopPrefs(root, { autoCheckUpdates: false })
    expect(readDesktopPrefs(root)).toMatchObject({ autoCheckUpdates: false, globalHotkey: expect.any(String) })
    patchDesktopPrefs(root, { globalHotkey: null })
    expect(readDesktopPrefs(root)).toEqual({ autoCheckUpdates: false, globalHotkey: null })
    writeFileSync(join(root, 'desktop-prefs.json'), '{"autoCheckUpdates":"off","updateSource":"invalid"}')
    expect(readDesktopPrefs(root)).toEqual({})
    patchDesktopPrefs(root, { updateSource: 'mirror' })
    expect(readDesktopPrefs(root)).toEqual({ updateSource: 'mirror' })
    patchDesktopPrefs(root, { autoCheckUpdates: true })
    expect(readDesktopPrefs(root)).toEqual({ autoCheckUpdates: true, updateSource: 'mirror' })
  })

  it('downgrades unsigned Mac bundles, portable Windows and non-AppImage builds to manual updates', async () => {
    const bundle = join(scratch(), 'Apsis.app')
    const binary = join(bundle, 'Contents', 'MacOS', 'Apsis')
    const codesign = vi.fn(async () => {}).mockRejectedValueOnce(Error('unsigned'))
    expect(await supportsInPlaceUpdate('darwin', {}, binary, codesign)).toBe(false)
    expect(codesign).toHaveBeenCalledWith(bundle)
    expect(await supportsInPlaceUpdate('darwin', {}, binary, codesign)).toBe(true)
    expect(await supportsInPlaceUpdate('win32', { PORTABLE_EXECUTABLE_DIR: 'portable' })).toBe(false)
    expect(await supportsInPlaceUpdate('win32', {})).toBe(true)
    expect(await supportsInPlaceUpdate('linux', {})).toBe(false)
    const image = join(scratch(), 'Apsis.AppImage')
    writeFileSync(image, 'fixture')
    expect(await supportsInPlaceUpdate('linux', { APPIMAGE: image })).toBe(true)
  })

  it('rejects corrupted, empty, missing or non-file payloads', async () => {
    const root = scratch()
    const file = join(root, 'fixture')
    const checksums = [createHash('sha512').update('ok').digest('base64')]
    await expect(verifyDownload(file, checksums)).rejects.toThrow()
    await expect(verifyDownload(root, checksums)).rejects.toThrow()
    writeFileSync(file, '')
    await expect(verifyDownload(file, checksums)).rejects.toThrow()
    writeFileSync(file, 'ok')
    await expect(verifyDownload(file, checksums)).resolves.toBeUndefined()
    writeFileSync(file, 'changed')
    await expect(verifyDownload(file, checksums)).rejects.toThrow()
  })

  it('vetoes a queued BaseUpdater quit when the installer fails to spawn', async () => {
    const app = new EventEmitter()
    const preventDefault = vi.fn()
    const updater = Object.assign(new EventEmitter(), {
      quitAndInstall() {
        void Promise.reject(Error('spawn rejected')).catch(error => updater.emit('error', error))
        setImmediate(() => app.emit('before-quit', { preventDefault }))
      },
    })
    await expect(startInstaller(updater, app as Electron.App)).rejects.toThrow('spawn rejected')
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(app.listenerCount('before-quit')).toBe(0)
    expect(updater.listenerCount('error')).toBe(0)
  })

  it('uses silent force-run, watches asynchronous failures and releases both listeners on completion', async () => {
    const app = new EventEmitter()
    const updater = Object.assign(new EventEmitter(), { quitAndInstall: vi.fn() })
    const install = () => startInstaller(updater, app as Electron.App)
    const failed = install()
    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, true)
    updater.emit('error', Error('could not start'))
    await expect(failed).rejects.toThrow('could not start')
    const success = install()
    app.emit('before-quit')
    await expect(success).resolves.toBeUndefined()
    updater.quitAndInstall.mockImplementationOnce(() => { throw Error('blocked') })
    await expect(install()).rejects.toThrow()
    vi.useFakeTimers()
    const timeout = expect(install()).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(60_000)
    await timeout
    expect(updater.listenerCount('error')).toBe(0)
    expect(app.listenerCount('before-quit')).toBe(0)
  })
})

describe('dual-source failover', () => {
  const validSha = createHash('sha512').update('valid-pkg').digest('base64')
  const altSha = createHash('sha512').update('fallback-pkg').digest('base64')

  function makeFakeUpdater(behavior: {
    check: (feed: unknown) => Promise<unknown>
    download?: (feed: unknown, emitter: EventEmitter) => Promise<string[]>
  }) {
    const emitter = new EventEmitter()
    let currentFeed: unknown
    const updater = Object.assign(emitter, {
      logger: null,
      autoDownload: false,
      autoInstallOnAppQuit: false,
      disableWebInstaller: true,
      allowDowngrade: false,
      forceDevUpdateConfig: false,
      setFeedURL(feed: unknown) { currentFeed = feed },
      checkForUpdates: () => behavior.check(currentFeed),
      downloadUpdate: () => (behavior.download ? behavior.download(currentFeed, emitter) : Promise.resolve([])),
      quitAndInstall: vi.fn(),
    }) as unknown as UpdaterLike
    return updater
  }

  it('fails over to the secondary source when the primary source errors or times out', async () => {
    const seen: string[] = []
    const aborted = vi.fn()
    const plan = resolveUpdateFeedPlan('auto', { locale: 'en-US' })
    const candidate = await checkDesktopUpdateWithPlan(plan, {
      platform: 'win32',
      canInstall: true,
      allowLoopback: false,
      checkTimeoutMs: 40,
      verifyFile: vi.fn(async () => {}),
      createInstallHandoff: () => ({ quitAndInstall: vi.fn(async () => {}) }),
      createUpdater: () => {
        const updater = makeFakeUpdater({
          check: async feed => {
            const label = (feed as { provider: string }).provider
            seen.push(label)
            if (label === 'github') {
              // Simulate a hung Electron net.request that rejects when aborted.
              return await new Promise((_resolve, reject) => {
                updater.httpExecutor?.createRequest?.({}, () => {})
                aborted.mockImplementationOnce(() => reject(new Error('Request aborted')))
              })
            }
            return {
              isUpdateAvailable: true,
              updateInfo: { version: '0.2.0', path: 'apsis-0.2.0-win-x64.exe', sha512: validSha, files: [{ url: 'apsis-0.2.0-win-x64.exe', sha512: validSha }] },
            }
          },
        })
        updater.httpExecutor = {
          createRequest: () => ({ abort: () => aborted(), once: () => {} }),
        }
        return updater
      },
    })
    expect(seen).toEqual(['github', 'generic'])
    expect(aborted).toHaveBeenCalledOnce()
    expect(candidate?.version).toBe('0.2.0')
    expect(candidate?.resolvedSource).toBe('mirror')
  })

  it('does not query the fallback source when the primary source reports up-to-date', async () => {
    const seen: string[] = []
    const plan = resolveUpdateFeedPlan('auto', { locale: 'zh-CN' })
    const candidate = await checkDesktopUpdateWithPlan(plan, {
      platform: 'win32',
      canInstall: true,
      allowLoopback: false,
      checkTimeoutMs: 500,
      verifyFile: vi.fn(async () => {}),
      createInstallHandoff: () => ({ quitAndInstall: vi.fn(async () => {}) }),
      createUpdater: () => makeFakeUpdater({
        check: async feed => {
          seen.push((feed as { provider: string }).provider)
          return { isUpdateAvailable: false, updateInfo: { version: '0.1.0' } }
        },
      }),
    })
    expect(candidate).toBeNull()
    expect(seen).toEqual(['generic'])
  })

  it('fails over on a real singleton AppUpdater even when Electron ClientRequest.abort only emits abort/close without error (D3-R1-01)', async () => {
    // Construct a real NsisUpdater with a minimal AppAdapter so we exercise real AppUpdater.checkForUpdates,
    // real GenericProvider, real semver currentVersion, and real HttpExecutor.doApiRequest on one singleton instance.
    const requestedHosts: string[] = []
    const fakeApp = {
      version: '0.1.0',
      name: 'Apsis',
      isPackaged: true,
      appUpdateConfigPath: join(scratch(), 'missing-app-update.yml'),
      userDataPath: scratch(),
      baseCachePath: scratch(),
      whenReady: async () => {},
      onQuit: () => {},
    }
    const singleton = new electronUpdater.NsisUpdater(
      { provider: 'generic', url: 'https://seed.invalid/' },
      fakeApp as never,
    ) as unknown as UpdaterLike & {
      checkForUpdatesPromise: Promise<unknown> | null
      httpExecutor: {
        maxRedirects: number
        createRequest: (options: Record<string, unknown>, callback: (response: unknown) => void) => EventEmitter & { abort: () => void; end: () => void }
        addRedirectHandlers: () => void
      }
    }
    const localReq = createRequire(import.meta.url)
    const { ElectronHttpExecutor } = localReq('electron-updater/out/electronHttpExecutor.js') as {
      ElectronHttpExecutor: new () => {
        maxRedirects: number
        createRequest: (options: Record<string, unknown>, callback: (response: unknown) => void) => EventEmitter & { abort: () => void; end: () => void }
        addRedirectHandlers: () => void
      }
    }
    const realExecutor = new ElectronHttpExecutor()
    realExecutor.maxRedirects = 5
    realExecutor.addRedirectHandlers = () => {}
    realExecutor.createRequest = (options, callback) => {
      const host = String(options.hostname ?? '')
      requestedHosts.push(host)
      const req = Object.assign(new EventEmitter(), {
        setTimeout: () => {},
        abort() {
          // Exact Electron net.ClientRequest.abort() behavior: emits `abort` + `close`, NEVER `error` or `aborted`.
          queueMicrotask(() => {
            req.emit('abort')
            req.emit('close')
          })
        },
        end() {
          if (host === 'hang-primary.invalid') {
            return
          }
          const body = `version: 0.2.0\nfiles:\n  - url: apsis-0.2.0-win-x64.exe\n    sha512: ${validSha}\npath: apsis-0.2.0-win-x64.exe\nsha512: ${validSha}\nreleaseDate: '2026-01-01T00:00:00Z'\n`
          const res = Object.assign(new EventEmitter(), {
            statusCode: 200,
            statusMessage: 'OK',
            headers: { 'content-type': 'application/yaml' },
            setEncoding: () => {},
          })
          queueMicrotask(() => {
            callback(res)
            res.emit('data', body)
            res.emit('end')
          })
        },
      })
      return req
    }
    singleton.httpExecutor = realExecutor

    const plan = [
      { source: 'mirror' as const, feed: { provider: 'generic' as const, url: 'https://hang-primary.invalid/' } },
      { source: 'github' as const, feed: { provider: 'generic' as const, url: 'https://healthy-backup.invalid/' } },
    ]
    const first = await checkDesktopUpdateWithPlan(plan, {
      platform: 'darwin',
      arch: 'arm64',
      canInstall: false,
      allowLoopback: false,
      checkTimeoutMs: 40,
      verifyFile: vi.fn(async () => {}),
      createInstallHandoff: () => ({ quitAndInstall: vi.fn(async () => {}) }),
      createUpdater: () => singleton,
    })
    expect(first?.version).toBe('0.2.0')
    expect(first?.resolvedSource).toBe('github')
    expect(requestedHosts).toEqual(['hang-primary.invalid', 'healthy-backup.invalid'])
    expect(singleton.checkForUpdatesPromise).toBeNull()

    // A subsequent locked check on the same singleton still issues a fresh request (never wedged).
    const second = await checkDesktopUpdateWithPlan([plan[1]!], {
      platform: 'darwin',
      arch: 'arm64',
      canInstall: false,
      allowLoopback: false,
      checkTimeoutMs: 40,
      verifyFile: vi.fn(async () => {}),
      createInstallHandoff: () => ({ quitAndInstall: vi.fn(async () => {}) }),
      createUpdater: () => singleton,
    })
    expect(second?.version).toBe('0.2.0')
    expect(requestedHosts).toEqual(['hang-primary.invalid', 'healthy-backup.invalid', 'healthy-backup.invalid'])
  })

  it('resets progress and updates resolvedSource on download failover, including when primary verifyFile fails (D3-R1-08)', async () => {
    const plan = resolveUpdateFeedPlan('auto', { locale: 'zh-CN' })
    const progressEvents: Array<{ percent: number; source?: string; reset?: boolean }> = []
    const verifyFile = vi.fn(async (file: string) => {
      if (file === '/tmp/corrupt-mirror.exe') throw new Error('Mirror checksum mismatch')
    })
    const candidate = await checkDesktopUpdateWithPlan(plan, {
      platform: 'win32',
      canInstall: true,
      allowLoopback: false,
      checkTimeoutMs: 500,
      verifyFile,
      createInstallHandoff: () => ({ quitAndInstall: vi.fn(async () => {}), dispose: vi.fn() }),
      createUpdater: () => makeFakeUpdater({
        check: async feed => {
          const isMirror = (feed as { provider: string }).provider === 'generic'
          const sha = isMirror ? validSha : altSha
          return {
            isUpdateAvailable: true,
            updateInfo: { version: '0.2.0', path: 'apsis-0.2.0-win-x64.exe', sha512: sha, files: [{ url: 'apsis-0.2.0-win-x64.exe', sha512: sha }] },
          }
        },
        download: async (feed, emitter) => {
          const isMirror = (feed as { provider: string }).provider === 'generic'
          if (isMirror) {
            emitter.emit('download-progress', { percent: 100 })
            emitter.emit('update-downloaded', { version: '0.2.0', downloadedFile: '/tmp/corrupt-mirror.exe' })
            return ['/tmp/corrupt-mirror.exe']
          }
          emitter.emit('download-progress', { percent: 10 })
          emitter.emit('download-progress', { percent: 55 })
          emitter.emit('update-downloaded', { version: '0.2.0', downloadedFile: '/tmp/good-github.exe' })
          return ['/tmp/good-github.exe']
        },
      }),
    })
    const downloaded = await candidate!.download!((percent, source, reset) => {
      progressEvents.push({ percent, source, reset })
    })
    expect(downloaded.resolvedSource).toBe('github')
    expect(progressEvents).toEqual([
      { percent: 100, source: 'mirror', reset: false },
      { percent: 0, source: 'github', reset: true },
      { percent: 10, source: 'github', reset: false },
      { percent: 55, source: 'github', reset: false },
    ])
    expect(verifyFile).toHaveBeenCalledWith('/tmp/corrupt-mirror.exe', [validSha])
    expect(verifyFile).toHaveBeenCalledWith('/tmp/good-github.exe', [altSha])
  })

  it('fails over during download when the primary payload fails, verifying fallback version and checksums', async () => {
    const plan = resolveUpdateFeedPlan('auto', { locale: 'zh-CN' })
    const verifyFile = vi.fn(async () => {})
    const disposed: string[] = []
    let call = 0
    const candidate = await checkDesktopUpdateWithPlan(plan, {
      platform: 'win32',
      canInstall: true,
      allowLoopback: false,
      checkTimeoutMs: 500,
      verifyFile,
      createInstallHandoff: () => {
        const id = `handoff-${String(++call)}`
        return {
          quitAndInstall: vi.fn(async () => {}),
          dispose: () => { disposed.push(id) },
        }
      },
      createUpdater: () => makeFakeUpdater({
        check: async feed => {
          const isMirror = (feed as { provider: string }).provider === 'generic'
          const sha = isMirror ? validSha : altSha
          return {
            isUpdateAvailable: true,
            updateInfo: { version: '0.2.0', path: 'apsis-0.2.0-win-x64.exe', sha512: sha, files: [{ url: 'apsis-0.2.0-win-x64.exe', sha512: sha }] },
          }
        },
        download: async (feed, emitter) => {
          if ((feed as { provider: string }).provider === 'generic') {
            throw new Error('Mirror download reset')
          }
          emitter.emit('download-progress', { percent: 100 })
          emitter.emit('update-downloaded', { version: '0.2.0', downloadedFile: '/tmp/github.exe' })
          return ['/tmp/github.exe']
        },
      }),
    })
    expect(candidate?.resolvedSource).toBe('mirror')
    const downloaded = await candidate!.download!(vi.fn())
    expect(disposed).toEqual(['handoff-1'])
    expect(downloaded.resolvedSource).toBe('github')
    await downloaded.verify()
    expect(verifyFile).toHaveBeenCalledWith('/tmp/github.exe', [altSha])
  })

  it('rejects a fallback download whose version does not match the advertised candidate', async () => {
    const plan = resolveUpdateFeedPlan('auto', { locale: 'zh-CN' })
    const candidate = await checkDesktopUpdateWithPlan(plan, {
      platform: 'win32',
      canInstall: true,
      allowLoopback: false,
      checkTimeoutMs: 500,
      verifyFile: vi.fn(async () => {}),
      createInstallHandoff: () => ({ quitAndInstall: vi.fn(async () => {}) }),
      createUpdater: () => makeFakeUpdater({
        check: async feed => {
          const isMirror = (feed as { provider: string }).provider === 'generic'
          return {
            isUpdateAvailable: true,
            updateInfo: {
              version: isMirror ? '0.2.0' : '0.1.9',
              path: 'apsis.exe',
              sha512: validSha,
              files: [{ url: 'apsis.exe', sha512: validSha }],
            },
          }
        },
        download: async () => { throw new Error('Mirror failed') },
      }),
    })
    await expect(candidate!.download!(vi.fn())).rejects.toThrow('version mismatch')
  })

  it('stops singleton timeout retry loops and never reuses a still-settling singleton across sources (D3-R2-04)', async () => {
    let releaseStuck!: () => void
    let retryRejectedAfterTimeout = false
    const requestCalls: number[] = []
    const singleton = makeFakeUpdater({
      check: async () => {
        // Simulate a singleton check that hangs before HTTP (e.g. stagingUserIdPromise)
        // and later attempts a retry via httpExecutor.request after timeout.
        await new Promise<void>(resolve => { releaseStuck = resolve })
        try {
          await singleton.httpExecutor?.request?.({ hostname: 'mirror.invalid' })
        } catch {
          retryRejectedAfterTimeout = true
        }
        return {
          isUpdateAvailable: true,
          updateInfo: { version: '0.2.0', path: 'apsis-0.2.0-win-x64.exe', sha512: validSha, files: [{ url: 'apsis-0.2.0-win-x64.exe', sha512: validSha }] },
        }
      },
    })
    singleton.httpExecutor = {
      request: async () => {
        requestCalls.push(1)
        return 'ok'
      },
    }
    const plan = [
      { source: 'mirror' as const, feed: { provider: 'generic' as const, url: 'https://stuck-mirror.invalid/' } },
      { source: 'github' as const, feed: { provider: 'generic' as const, url: 'https://healthy-github.invalid/' } },
    ]
    // Because the same singleton check is still unsettled when moving to the backup source,
    // checkDesktopUpdateWithPlan MUST reject instead of letting the stale primary result bleed as `github`.
    await expect(checkDesktopUpdateWithPlan(plan, {
      platform: 'darwin',
      arch: 'arm64',
      canInstall: false,
      allowLoopback: false,
      checkTimeoutMs: 30,
      verifyFile: vi.fn(async () => {}),
      createInstallHandoff: () => ({ quitAndInstall: vi.fn(async () => {}) }),
      createUpdater: () => singleton,
    })).rejects.toThrow(/still settling/i)

    // Releasing the stuck primary check must hit the timed-out wrapper and reject the late retry.
    releaseStuck()
    await new Promise(r => setTimeout(r, 20))
    expect(retryRejectedAfterTimeout).toBe(true)
    expect(requestCalls).toEqual([])
  })

  it('waits within bounded settle budget for an aborting singleton retry backoff and succeeds on backup in the same check (D3-R3-05)', async () => {
    const events: string[] = []
    let currentFeedUrl = ''
    const singleton = makeFakeUpdater({
      check: async () => {
        const feedUrl = currentFeedUrl
        events.push(`check:${feedUrl}`)
        if (feedUrl.includes('backoff-mirror')) {
          // Simulate GenericProvider's attempt 1 failing just before checkTimeoutMs (250ms),
          // entering a 220ms retryOnServerError backoff (exceeding the 150ms primary grace window),
          // then waking up to call httpExecutor.request which rejects immediately under timedOut.
          await new Promise(r => setTimeout(r, 200))
          await new Promise(r => setTimeout(r, 240))
          try {
            await singleton.httpExecutor?.request?.({ hostname: 'backoff-mirror.invalid' })
          } catch (err) {
            events.push('primary-settled')
            throw err
          }
        }
        return {
          isUpdateAvailable: true,
          updateInfo: {
            version: '0.2.0',
            path: 'apsis-0.2.0-mac-arm64.zip',
            sha512: validSha,
            files: [{ url: 'apsis-0.2.0-mac-arm64.zip', sha512: validSha }],
          },
        }
      },
    })
    const origSetFeed = singleton.setFeedURL.bind(singleton)
    singleton.setFeedURL = feed => {
      currentFeedUrl = feed.provider === 'generic' ? feed.url : 'github'
      events.push(`setFeed:${currentFeedUrl}`)
      origSetFeed(feed)
    }
    singleton.httpExecutor = {
      request: async () => 'ok',
    }
    const plan = [
      { source: 'mirror' as const, feed: { provider: 'generic' as const, url: 'https://backoff-mirror.invalid/' } },
      { source: 'github' as const, feed: { provider: 'generic' as const, url: 'https://healthy-github.invalid/' } },
    ]
    const candidate = await checkDesktopUpdateWithPlan(plan, {
      platform: 'darwin',
      arch: 'arm64',
      canInstall: false,
      allowLoopback: false,
      checkTimeoutMs: 250,
      verifyFile: vi.fn(async () => {}),
      createInstallHandoff: () => ({ quitAndInstall: vi.fn(async () => {}) }),
      createUpdater: () => singleton,
    })
    expect(candidate?.version).toBe('0.2.0')
    expect(candidate?.resolvedSource).toBe('github')
    // Backup feed MUST NOT be applied until the primary singleton check has settled cleanly.
    expect(events).toEqual([
      'setFeed:https://backoff-mirror.invalid/',
      'check:https://backoff-mirror.invalid/',
      'primary-settled',
      'setFeed:https://healthy-github.invalid/',
      'check:https://healthy-github.invalid/',
    ])
  })

  it('invokes onVerifying once per source attempt and hashes downloaded payloads once per attempt (D3-R2-07)', async () => {
    const plan = resolveUpdateFeedPlan('auto', { locale: 'zh-CN' })
    const verifyFile = vi.fn(async (file: string) => {
      if (file === '/tmp/bad-mirror.exe') throw new Error('corrupt mirror')
    })
    const verifyingSources: Array<string | undefined> = []
    const candidate = await checkDesktopUpdateWithPlan(plan, {
      platform: 'win32',
      canInstall: true,
      allowLoopback: false,
      checkTimeoutMs: 500,
      verifyFile,
      createInstallHandoff: () => ({ quitAndInstall: vi.fn(async () => {}), dispose: vi.fn() }),
      createUpdater: () => makeFakeUpdater({
        check: async feed => {
          const isMirror = (feed as { provider: string }).provider === 'generic'
          const sha = isMirror ? validSha : altSha
          return {
            isUpdateAvailable: true,
            updateInfo: { version: '0.2.0', path: 'apsis-0.2.0-win-x64.exe', sha512: sha, files: [{ url: 'apsis-0.2.0-win-x64.exe', sha512: sha }] },
          }
        },
        download: async (feed, emitter) => {
          const isMirror = (feed as { provider: string }).provider === 'generic'
          const file = isMirror ? '/tmp/bad-mirror.exe' : '/tmp/good-github.exe'
          emitter.emit('download-progress', { percent: 100 })
          emitter.emit('update-downloaded', { version: '0.2.0', downloadedFile: file })
          return [file]
        },
      }),
    })
    const downloaded = await candidate!.download!(vi.fn(), source => verifyingSources.push(source))
    expect(downloaded.resolvedSource).toBe('github')
    expect(verifyingSources).toEqual(['mirror', 'github'])
    expect(verifyFile).toHaveBeenCalledTimes(2)
  })

  it('verifies release manifests with streaming SHA-512 and enforces strict 3-OS/dual-arch bundle & SHA256SUMS coverage (D3-R2-10)', async () => {
    const { verifyReleaseManifests } = await import('../scripts/verify-release-manifests.mjs')
    const dir = scratch()
    const mk = (name: string, content: string) => {
      const buf = Buffer.from(content)
      writeFileSync(join(dir, name), buf)
      return {
        name,
        size: buf.length,
        sha512: createHash('sha512').update(buf).digest('base64'),
        sha256: createHash('sha256').update(buf).digest('hex'),
      }
    }
    const winExe = mk('apsis-0.1.0-win-x64.exe', 'win-exe-payload')
    const winMap = mk('apsis-0.1.0-win-x64.exe.blockmap', 'win-blockmap')
    const linuxImg = mk('apsis-0.1.0-linux-x86_64.AppImage', 'linux-appimage-payload')
    const macArmZip = mk('apsis-0.1.0-mac-arm64.zip', 'mac-arm64-zip')
    const macArmMap = mk('apsis-0.1.0-mac-arm64.zip.blockmap', 'mac-arm64-map')
    const macArmDmg = mk('apsis-0.1.0-mac-arm64.dmg', 'mac-arm64-dmg')
    const macX64Zip = mk('apsis-0.1.0-mac-x64.zip', 'mac-x64-zip')
    const macX64Map = mk('apsis-0.1.0-mac-x64.zip.blockmap', 'mac-x64-map')
    const macX64Dmg = mk('apsis-0.1.0-mac-x64.dmg', 'mac-x64-dmg')

    writeFileSync(
      join(dir, 'latest.yml'),
      `version: 0.1.0\nfiles:\n  - url: ${winExe.name}\n    sha512: ${winExe.sha512}\n    size: ${String(winExe.size)}\npath: ${winExe.name}\nsha512: ${winExe.sha512}\n`,
    )
    writeFileSync(
      join(dir, 'latest-linux.yml'),
      `version: 0.1.0\nfiles:\n  - url: ${linuxImg.name}\n    sha512: ${linuxImg.sha512}\n    size: ${String(linuxImg.size)}\npath: ${linuxImg.name}\nsha512: ${linuxImg.sha512}\n`,
    )
    const fullMacManifest =
      `version: 0.1.0\nfiles:\n  - url: ${macArmZip.name}\n    sha512: ${macArmZip.sha512}\n    size: ${String(macArmZip.size)}\n  - url: ${macX64Zip.name}\n    sha512: ${macX64Zip.sha512}\n    size: ${String(macX64Zip.size)}\npath: ${macX64Zip.name}\nsha512: ${macX64Zip.sha512}\n`
    writeFileSync(join(dir, 'latest-mac.yml'), fullMacManifest)

    const allVersioned = [winExe, winMap, linuxImg, macArmZip, macArmMap, macArmDmg, macX64Zip, macX64Map, macX64Dmg]
    writeFileSync(
      join(dir, 'SHA256SUMS.txt'),
      `${allVersioned.map(a => `${a.sha256}  ${a.name}`).join('\n')}\n`,
    )

    expect(await verifyReleaseManifests(dir, '0.1.0', { strictBundle: true, checkSha256Sums: true })).toEqual({
      checkedManifests: 3,
      checkedFiles: 4,
    })

    // Reject missing arm64 ZIP in latest-mac.yml
    writeFileSync(
      join(dir, 'latest-mac.yml'),
      `version: 0.1.0\nfiles:\n  - url: ${macX64Zip.name}\n    sha512: ${macX64Zip.sha512}\n    size: ${String(macX64Zip.size)}\npath: ${macX64Zip.name}\nsha512: ${macX64Zip.sha512}\n`,
    )
    await expect(verifyReleaseManifests(dir, '0.1.0', { strictBundle: true })).rejects.toThrow(/missing arm64 ZIP/i)
    writeFileSync(join(dir, 'latest-mac.yml'), fullMacManifest)

    // Reject uncovered versioned artifact in SHA256SUMS.txt
    writeFileSync(join(dir, 'SHA256SUMS.txt'), `${winExe.sha256}  ${winExe.name}\n`)
    await expect(verifyReleaseManifests(dir, '0.1.0', { strictBundle: true, checkSha256Sums: true })).rejects.toThrow(
      /does not cover versioned artifact/i,
    )

    // Reject missing macOS companion DMG
    rmSync(join(dir, macX64Dmg.name))
    await expect(verifyReleaseManifests(dir, '0.1.0', { strictBundle: true })).rejects.toThrow(/macOS companion artifact/i)

    // Reject tampered payload in single-manifest mode
    writeFileSync(join(dir, winExe.name), 'tampered')
    await expect(verifyReleaseManifests(dir, '0.1.0', ['latest.yml'])).rejects.toThrow(/Size mismatch|SHA-512 mismatch/)
  })
})
