import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import electronUpdater from 'electron-updater'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { patchDesktopPrefs, readDesktopPrefs } from '../src/desktop-bridge.js'
import { createMacInstallSession, releaseNotes, startInstaller, supportsInPlaceUpdate, verifyDownload } from '../src/electron-updates.js'
import { RELEASES_URL, updateFeed } from '../src/update-source.js'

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
    writeFileSync(join(root, 'desktop-prefs.json'), '{"autoCheckUpdates":"off"}')
    expect(readDesktopPrefs(root).autoCheckUpdates).toBeUndefined()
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
