import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, createReadStream, existsSync } from 'node:fs'
import { access, lstat } from 'node:fs/promises'
import { Server } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { AppUpdater, ProgressInfo, UpdateDownloadedEvent, UpdateInfo } from 'electron-updater'
import type { UpdateCandidate } from './update-coordinator.js'
import { updateFeed } from './update-source.js'

/** Ad-hoc and unsigned macOS bundles cannot use Squirrel. Probe the installed app, not a build-machine variable. */
export async function supportsInPlaceUpdate(
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  verifySignature = async (bundle: string) => {
    await promisify(execFile)('/usr/bin/codesign', [
      '--verify', '-R=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists', bundle,
    ], { timeout: 15_000 })
  },
): Promise<boolean> {
  try {
    if (platform === 'win32') return !env.PORTABLE_EXECUTABLE_DIR
    if (platform === 'darwin') {
      await verifySignature(resolve(dirname(execPath), '../..'))
      return true
    }
    if (platform === 'linux' && env.APPIMAGE && (await lstat(env.APPIMAGE)).isFile()) {
      await access(dirname(env.APPIMAGE), constants.W_OK)
      await access(env.APPIMAGE, constants.W_OK)
      return true
    }
  } catch {
    // Unavailable tools, read-only installations and failed signature checks all take the manual path.
  }
  return false
}

export function releaseNotes(raw: UpdateInfo['releaseNotes']): string {
  const value = Array.isArray(raw)
    ? raw.slice(0, 8).map(item => typeof item?.note === 'string' ? item.note.slice(0, 4096) : '').join('\n')
    : typeof raw === 'string' ? raw : ''
  // GitHub's Atom feed can contain HTML. This conversion is for readability only.
  // The UI always renders text nodes, even for entities decoded into angle brackets.
  return value.slice(0, 8192)
    .replace(/<\/?(?:p|li|br|ul|ol|h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&').trim().slice(0, 4096)
}

export async function verifyDownload(file: string, checksums: readonly string[]): Promise<void> {
  const stat = await lstat(file)
  if (!stat.isFile() || !stat.size) throw new Error('Missing update')
  const hash = createHash('sha512')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  if (!checksums.includes(hash.digest('base64'))) throw new Error('Unexpected update checksum')
}

interface Installer extends Pick<AppUpdater, 'quitAndInstall'> {
  on(event: 'error', listener: (error: Error) => void): void
  off(event: 'error', listener: (error: Error) => void): void
}

type QuitEvents = Pick<Electron.App, 'once' | 'off'>
type Squirrel = Pick<Electron.AutoUpdater, 'once' | 'off' | 'checkForUpdates'>

/** One handoff per verified Mac download. Keep the native singleton's permanent listeners intact. */
export function createMacInstallSession(updater: Installer, app: QuitEvents, native: Squirrel) {
  const controller = new AbortController()
  let handoff: Promise<void> | undefined
  const dispose = () => {
    if (controller.signal.aborted) return
    controller.abort()
    // electron-updater 6.8 has no public API for discarding its Squirrel proxy.
    // Close only this updater's loopback server, even if the user quits while ready.
    if ('server' in updater && updater.server instanceof Server) {
      if (updater.server.listening) updater.server.close()
      updater.server.closeAllConnections()
    }
    // Forget the singleton's same-session existence shortcut. The disk cache remains
    // available for a digest-checked retry, just as on a fresh application launch.
    if ('downloadedUpdateHelper' in updater) updater.downloadedUpdateHelper = null
  }
  return {
    dispose,
    quitAndInstall() {
      if (controller.signal.aborted) return Promise.reject(new Error('Update was released'))
      return handoff ??= startInstaller(updater, app, { native, signal: controller.signal }).finally(dispose)
    },
  }
}

/** quitAndInstall returns void and may report failure through an error event instead of throwing. */
export function startInstaller(updater: Installer, app: QuitEvents, mac?: { native: Squirrel; signal: AbortSignal }) {
  return new Promise<void>((resolveStarted, reject) => {
    let failed = false
    const finish = (error?: Error) => {
      clearTimeout(timeout)
      app.off('before-quit', started)
      updater.off('error', onError)
      mac?.native.off('update-downloaded', apply)
      mac?.native.off('update-not-available', unavailable)
      mac?.signal.removeEventListener('abort', unavailable)
      if (error) reject(error)
      else resolveStarted()
    }
    const started = (event: Electron.Event) => {
      if (failed) event.preventDefault()
      else finish()
    }
    const onError = (error: Error) => {
      if (failed) return
      failed = true
      if (mac) return finish(error)
      // BaseUpdater queues app.quit() with setImmediate before the asynchronous
      // Windows spawn can reject. Veto that queued quit before reopening the shell.
      queueMicrotask(() => setImmediate(() => finish(error)))
    }
    const unavailable = () => onError(new Error('Native update unavailable'))
    const apply = () => {
      if (failed) return
      try {
        updater.quitAndInstall(true, true)
      } catch {
        onError(new Error('Installer did not start'))
      }
    }
    const timeout = setTimeout(() => finish(new Error('Installer did not start')), 60_000)
    app.once('before-quit', started)
    updater.on('error', onError)
    if (!mac) return apply()
    // Calling MacUpdater.quitAndInstall before Squirrel has fetched the ZIP attaches
    // a permanent native listener. Wait once, after MacUpdater's own ready listener.
    mac.signal.addEventListener('abort', unavailable, { once: true })
    mac.native.once('update-not-available', unavailable)
    mac.native.once('update-downloaded', apply)
    try {
      mac.native.checkForUpdates()
    } catch {
      unavailable()
    }
  })
}

export async function checkDesktopUpdate(): Promise<UpdateCandidate | null> {
  // Keep the updater entirely out of unpackaged, development, clean and smoke sessions.
  const { default: electronUpdater } = await import('electron-updater')
  const { app, autoUpdater: nativeUpdater } = await import('electron')
  // The in-memory download helper only checks existence for a same-session retry.
  // A fresh helper revalidates the pending file on disk and repairs a corrupt cache.
  // Squirrel must retain a single native listener on macOS.
  const updater = process.platform === 'win32' ? new electronUpdater.NsisUpdater()
    : process.platform === 'linux' ? new electronUpdater.AppImageUpdater() : electronUpdater.autoUpdater
  updater.logger = null
  updater.autoDownload = false
  updater.autoInstallOnAppQuit = false
  updater.disableWebInstaller = true
  updater.allowDowngrade = false
  const hasConfig = existsSync(join(process.resourcesPath, 'app-update.yml'))
  const test = process.env.APSIS_UPDATE_TEST === '1'
  if (test && process.env.APSIS_UPDATE_TEST_FEED_URL) {
    updater.setFeedURL(updateFeed(process.env.APSIS_UPDATE_TEST_FEED_URL, true))
  } else if (!hasConfig) {
    // Directory-only builds may lack builder's publish metadata.
    updater.setFeedURL(updateFeed())
  }
  const canInstall = hasConfig && await supportsInPlaceUpdate()
  if (!canInstall && process.platform === 'linux') {
    // Allow AppImageUpdater to read metadata even outside a mounted AppImage. No download is exposed.
    updater.forceDevUpdateConfig = true
  }
  const result = await updater.checkForUpdates()
  if (!result) throw new Error('No update provider')
  if (!result.isUpdateAvailable) return null
  const info = result.updateInfo
  const details = { version: info.version, notes: releaseNotes(info.releaseNotes) }
  if (!canInstall) return details

  const files = info.files?.length ? info.files : [{ url: info.path, sha512: info.sha512 }]
  const checksums = files.map(file => {
    // The generated feeds use relative names. Reject unexpected schemes, credentials and network paths.
    const url = new URL(file.url, 'https://updates.invalid/')
    if (!file.sha512 || !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512)
      || url.username || url.password || /^[\\/]{2}/.test(file.url)
      || (url.protocol !== 'https:' && !(test && url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
      throw new Error('Invalid update metadata')
    }
    return file.sha512
  })

  return {
    ...details,
    async download(progress) {
      const mac = process.platform === 'darwin' ? createMacInstallSession(updater, app, nativeUpdater) : undefined
      let file: string | undefined
      const onDownload = (event: UpdateDownloadedEvent) => {
        if (event.version === details.version) file = event.downloadedFile
      }
      const onProgress = (event: ProgressInfo) => progress(event.percent)
      updater.on('download-progress', onProgress)
      updater.on('update-downloaded', onDownload)
      try {
        // electron-updater validates the feed's digest and, where configured, the signing identity.
        await updater.downloadUpdate(result.cancellationToken)
        if (!file) throw new Error('No downloaded update')
        const path = file
        return {
          verify: () => verifyDownload(path, checksums),
          quitAndInstall: mac?.quitAndInstall ?? (() => startInstaller(updater, app)),
          dispose: mac?.dispose,
        }
      } catch (error) {
        mac?.dispose()
        throw error
      } finally {
        updater.off('download-progress', onProgress)
        updater.off('update-downloaded', onDownload)
      }
    },
  }
}
