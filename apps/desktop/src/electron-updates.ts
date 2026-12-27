import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, createReadStream, existsSync, readFileSync } from 'node:fs'
import { access, lstat } from 'node:fs/promises'
import { Server } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type {
  AppUpdater,
  ProgressInfo,
  UpdateCheckResult,
  UpdateDownloadedEvent,
  UpdateInfo,
} from 'electron-updater'
import type { DownloadedUpdate, DownloadProgressCallback, UpdateCandidate } from './update-coordinator.js'
import {
  parseCustomBuildFeedFromAppUpdateYaml,
  resolveManualDownloadUrl,
  resolveUpdateFeedPlan,
  type DesktopUpdateSource,
  type UpdateFeedConfig,
  type UpdateFeedPlanEntry,
} from './update-source.js'

export const UPDATE_CHECK_SOURCE_TIMEOUT_MS = 15_000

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

export function extractVerifiedChecksums(info: UpdateInfo, allowLoopback: boolean): readonly string[] {
  const files = info.files?.length ? info.files : [{ url: info.path, sha512: info.sha512 }]
  return files.map(file => {
    // The generated feeds use relative names. Reject unexpected schemes, credentials and network paths.
    const url = new URL(file.url, 'https://updates.invalid/')
    if (!file.sha512 || !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512)
      || url.username || url.password || /^[\\/]{2}/.test(file.url)
      || (url.protocol !== 'https:' && !(allowLoopback && url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
      throw new Error('Invalid update metadata')
    }
    return file.sha512
  })
}

function extractFeedFileNames(info: UpdateInfo): readonly string[] {
  const files = info.files?.length ? info.files : [{ url: info.path }]
  const names: string[] = []
  for (const file of files) {
    if (typeof file?.url === 'string' && file.url.trim().length > 0) {
      names.push(file.url.trim())
    }
  }
  return names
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

interface CancellableTokenLike {
  cancel?: () => void
}

interface RequestLike {
  abort?: () => void
  once?: (event: string, listener: () => void) => void
  emit?: (event: string, ...args: unknown[]) => boolean
}

export interface UpdaterLike extends Installer {
  logger: AppUpdater['logger']
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  disableWebInstaller: boolean
  allowDowngrade: boolean
  forceDevUpdateConfig: boolean
  setFeedURL(options: UpdateFeedConfig): void
  checkForUpdates(): Promise<UpdateCheckResult | null>
  downloadUpdate(cancellationToken?: UpdateCheckResult['cancellationToken']): Promise<string[]>
  on(event: 'download-progress', listener: (info: ProgressInfo) => void): void
  on(event: 'update-downloaded', listener: (event: UpdateDownloadedEvent) => void): void
  on(event: 'error', listener: (error: Error) => void): void
  off(event: 'download-progress', listener: (info: ProgressInfo) => void): void
  off(event: 'update-downloaded', listener: (event: UpdateDownloadedEvent) => void): void
  off(event: 'error', listener: (error: Error) => void): void
  httpExecutor?: {
    request?: (
      options: Record<string, unknown>,
      cancellationToken?: CancellableTokenLike,
      data?: unknown,
    ) => Promise<unknown>
    doApiRequest?: (
      options: Record<string, unknown>,
      cancellationToken: CancellableTokenLike,
      requestProcessor: unknown,
      redirectCount?: number,
    ) => Promise<unknown>
    createRequest?: (options: Record<string, unknown>, callback: (response: unknown) => void) => RequestLike
  }
}

interface PendingSingletonAttempt {
  readonly settled: Promise<void>
  readonly cancel: () => void
  isSettled: boolean
}

const activeUpdaterChecks = new WeakMap<UpdaterLike, PendingSingletonAttempt>()

/**
 * Bound a single feed check and guarantee its underlying HTTP request, retry loop, and
 * `CancellationToken` cannot bleed a late/stale response into a subsequent fallback source
 * (critical on macOS where `MacUpdater` is a singleton and `AppUpdater.checkForUpdates()`
 * returns the cached `checkForUpdatesPromise` until it settles).
 */
async function runCheckWithTimeout(
  updater: UpdaterLike,
  timeoutMs: number,
  configureFeed?: () => void,
): Promise<UpdateCheckResult | null> {
  let effectiveTimeoutMs = timeoutMs
  const existing = activeUpdaterChecks.get(updater)
  if (existing && !existing.isSettled) {
    existing.cancel()
    // Give an aborting upstream retry backoff (1s–2s in GenericProvider) or late stagingUserId
    // a bounded window to settle cleanly so failover succeeds in the same check without risking
    // cross-source response bleed (`D3-R3-05`). Permanently wedged checks still fail closed.
    const settleStart = Date.now()
    const settleBudgetMs = Math.min(timeoutMs, 3_500)
    await Promise.race([
      existing.settled,
      new Promise<void>(resolve => {
        const wait = setTimeout(resolve, settleBudgetMs)
        wait.unref?.()
      }),
    ])
    if (!existing.isSettled) {
      throw new Error('Previous update check on singleton updater is still settling')
    }
    const elapsed = Date.now() - settleStart
    effectiveTimeoutMs = Math.max(Math.min(timeoutMs, 1_000), timeoutMs - elapsed)
  }
  configureFeed?.()

  const executor = updater.httpExecutor
  const originalRequest = executor && typeof executor.request === 'function'
    ? executor.request
    : undefined
  const originalDoApiRequest = executor && typeof executor.doApiRequest === 'function'
    ? executor.doApiRequest
    : undefined
  const originalCreateRequest = executor && typeof executor.createRequest === 'function'
    ? executor.createRequest
    : undefined
  const activeTokens = new Set<CancellableTokenLike>()
  const activeRequests = new Set<RequestLike>()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let restored = false

  const timeoutError = () => new Error(`Update source timed out after ${String(effectiveTimeoutMs)}ms`)

  const restoreExecutor = () => {
    if (restored) return
    restored = true
    if (executor && originalRequest) executor.request = originalRequest
    if (executor && originalDoApiRequest) executor.doApiRequest = originalDoApiRequest
    if (executor && originalCreateRequest) executor.createRequest = originalCreateRequest
  }

  if (executor && originalRequest) {
    executor.request = function wrappedRequest(
      options: Record<string, unknown>,
      cancellationToken?: CancellableTokenLike,
      data?: unknown,
    ) {
      // Immediately terminate GenericProvider's retryOnServerError backoff loop after timeout.
      if (timedOut) {
        return Promise.reject(timeoutError())
      }
      if (cancellationToken && typeof cancellationToken.cancel === 'function') {
        activeTokens.add(cancellationToken)
      }
      const nextOptions = {
        ...options,
        timeout: typeof options.timeout === 'number'
          ? Math.min(options.timeout, effectiveTimeoutMs)
          : effectiveTimeoutMs,
      }
      return originalRequest.call(this, nextOptions, cancellationToken, data).finally(() => {
        if (cancellationToken) activeTokens.delete(cancellationToken)
      })
    }
  }

  if (executor && originalDoApiRequest) {
    executor.doApiRequest = function wrappedDoApiRequest(
      options: Record<string, unknown>,
      cancellationToken: CancellableTokenLike,
      requestProcessor: unknown,
      redirectCount?: number,
    ) {
      if (timedOut) {
        return Promise.reject(timeoutError())
      }
      if (cancellationToken && typeof cancellationToken.cancel === 'function') {
        activeTokens.add(cancellationToken)
      }
      const nextOptions = {
        ...options,
        timeout: typeof options.timeout === 'number'
          ? Math.min(options.timeout, effectiveTimeoutMs)
          : effectiveTimeoutMs,
      }
      const promise = originalDoApiRequest.call(this, nextOptions, cancellationToken, requestProcessor, redirectCount)
      return promise.finally(() => {
        activeTokens.delete(cancellationToken)
      })
    }
  }

  if (executor && originalCreateRequest) {
    executor.createRequest = function wrappedCreateRequest(
      options: Record<string, unknown>,
      callback: (response: unknown) => void,
    ) {
      const nextOptions = {
        ...options,
        timeout: typeof options.timeout === 'number'
          ? Math.min(options.timeout, effectiveTimeoutMs)
          : effectiveTimeoutMs,
      }
      const req = originalCreateRequest.call(this, nextOptions, callback)
      if (req && typeof req.abort === 'function') {
        activeRequests.add(req)
        const detach = () => { activeRequests.delete(req) }
        req.once?.('close', detach)
        req.once?.('error', detach)
        req.once?.('abort', detach)
        if (timedOut) {
          try {
            req.abort()
          } catch {
            // Ignore abort races
          }
        }
      }
      return req
    }
  }

  const abortAll = () => {
    timedOut = true
    const err = timeoutError()
    for (const token of Array.from(activeTokens)) {
      try {
        token.cancel?.()
      } catch {
        // Ignore cancel races
      }
    }
    activeTokens.clear()
    for (const req of Array.from(activeRequests)) {
      try {
        req.abort?.()
        // Fallback for custom executors without CancellationToken wrapping: ensure error-only listeners settle.
        if (!originalDoApiRequest) {
          req.emit?.('error', err)
        }
      } catch {
        // Ignore abort races
      }
    }
    activeRequests.clear()
  }

  const checkPromise = updater.checkForUpdates()
  const attemptRecord: PendingSingletonAttempt = {
    isSettled: false,
    cancel: abortAll,
    settled: Promise.resolve(),
  }
  const settled = checkPromise.then(
    () => {
      attemptRecord.isSettled = true
      if (activeUpdaterChecks.get(updater) === attemptRecord) {
        activeUpdaterChecks.delete(updater)
      }
      restoreExecutor()
    },
    () => {
      attemptRecord.isSettled = true
      if (activeUpdaterChecks.get(updater) === attemptRecord) {
        activeUpdaterChecks.delete(updater)
      }
      restoreExecutor()
    },
  )
  ;(attemptRecord as { settled: Promise<void> }).settled = settled
  activeUpdaterChecks.set(updater, attemptRecord)

  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        abortAll()
        const grace = setTimeout(() => {
          reject(timeoutError())
        }, Math.min(effectiveTimeoutMs, 150))
        grace.unref?.()
        void settled.then(() => {
          clearTimeout(grace)
          reject(timeoutError())
        })
      }, effectiveTimeoutMs)
      timer.unref?.()
    })
    return await Promise.race([checkPromise, timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (attemptRecord.isSettled) {
      restoreExecutor()
    }
  }
}

export interface CheckDesktopUpdateOptions {
  readonly source?: DesktopUpdateSource
  readonly locale?: string
  readonly test?: boolean
  readonly testFeedUrl?: string
  readonly checkTimeoutMs?: number
}

export interface CheckDesktopUpdateDeps {
  readonly platform: NodeJS.Platform
  readonly arch?: string
  readonly canInstall: boolean
  readonly allowLoopback: boolean
  readonly checkTimeoutMs: number
  readonly createUpdater: () => UpdaterLike
  readonly verifyFile: (file: string, checksums: readonly string[]) => Promise<void>
  readonly createInstallHandoff: (updater: UpdaterLike) => Pick<DownloadedUpdate, 'quitAndInstall' | 'dispose'>
}

export async function checkDesktopUpdateWithPlan(
  plan: readonly UpdateFeedPlanEntry[],
  deps: CheckDesktopUpdateDeps,
): Promise<UpdateCandidate | null> {
  if (plan.length === 0) throw new Error('No update source configured')

  const configureAndCheck = async (entry: UpdateFeedPlanEntry) => {
    const updater = deps.createUpdater()
    const result = await runCheckWithTimeout(updater, deps.checkTimeoutMs, () => {
      updater.logger = null
      updater.autoDownload = false
      updater.autoInstallOnAppQuit = false
      updater.disableWebInstaller = true
      updater.allowDowngrade = false
      updater.setFeedURL(entry.feed)
      if (!deps.canInstall && deps.platform === 'linux') {
        // Allow AppImageUpdater to read metadata even outside a mounted AppImage. No download is exposed.
        updater.forceDevUpdateConfig = true
      }
    })
    if (!result) throw new Error('No update provider')
    return { updater, result }
  }

  const downloadUrlFor = (entry: UpdateFeedPlanEntry, info: UpdateInfo): string => {
    const customMirrorUrl = entry.feed.provider === 'generic' && !deps.allowLoopback
      ? entry.feed.url
      : undefined
    return resolveManualDownloadUrl({
      resolvedSource: entry.source,
      version: info.version,
      platform: deps.platform,
      arch: deps.arch ?? process.arch,
      fileNames: extractFeedFileNames(info),
      ...(customMirrorUrl ? { customMirrorUrl } : {}),
    })
  }

  let matchedIndex = -1
  let matchedEntry: UpdateFeedPlanEntry | undefined
  let matchedUpdater: UpdaterLike | undefined
  let matchedResult: UpdateCheckResult | undefined
  let lastError: unknown

  for (let i = 0; i < plan.length; i += 1) {
    const entry = plan[i]!
    try {
      const { updater, result } = await configureAndCheck(entry)
      if (!result.isUpdateAvailable) return null
      // Validate release metadata before accepting the source so a malformed/tampered feed fails over cleanly.
      if (deps.canInstall) {
        extractVerifiedChecksums(result.updateInfo, deps.allowLoopback)
      }
      matchedIndex = i
      matchedEntry = entry
      matchedUpdater = updater
      matchedResult = result
      break
    } catch (error) {
      lastError = error
    }
  }

  if (!matchedEntry || !matchedUpdater || !matchedResult) {
    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'Update check failed'))
  }

  const primaryInfo = matchedResult.updateInfo
  const details = {
    version: primaryInfo.version,
    notes: releaseNotes(primaryInfo.releaseNotes),
    resolvedSource: matchedEntry.source,
    downloadUrl: downloadUrlFor(matchedEntry, primaryInfo),
  }
  if (!deps.canInstall) return details

  const primaryChecksums = extractVerifiedChecksums(primaryInfo, deps.allowLoopback)
  const fallbackEntries = plan.slice(matchedIndex + 1)

  const downloadFromSource = async (
    entry: UpdateFeedPlanEntry,
    updater: UpdaterLike,
    result: UpdateCheckResult,
    checksums: readonly string[],
    progress: DownloadProgressCallback,
    onVerifying: ((source?: UpdateFeedPlanEntry['source']) => void) | undefined,
    isFallback: boolean,
  ): Promise<DownloadedUpdate> => {
    if (isFallback) {
      progress(0, entry.source, true)
    }
    const handoff = deps.createInstallHandoff(updater)
    let file: string | undefined
    const onDownload = (event: UpdateDownloadedEvent) => {
      if (event.version === details.version) file = event.downloadedFile
    }
    const onProgress = (event: ProgressInfo) => progress(event.percent, entry.source, false)
    updater.on('download-progress', onProgress)
    updater.on('update-downloaded', onDownload)
    try {
      // electron-updater validates the feed's digest and, where configured, the signing identity.
      await updater.downloadUpdate(result.cancellationToken)
      if (!file) throw new Error('No downloaded update')
      const downloadedPath = file
      // Run the single post-download verifying pass inside the per-source attempt so a corrupted
      // primary payload fails over to the backup source without double-hashing large installers.
      onVerifying?.(entry.source)
      await deps.verifyFile(downloadedPath, checksums)
      return {
        resolvedSource: entry.source,
        downloadUrl: downloadUrlFor(entry, result.updateInfo),
        verify: () => deps.verifyFile(downloadedPath, checksums),
        quitAndInstall: handoff.quitAndInstall,
        dispose: handoff.dispose,
      }
    } catch (error) {
      handoff.dispose?.()
      throw error
    } finally {
      updater.off('download-progress', onProgress)
      updater.off('update-downloaded', onDownload)
    }
  }

  return {
    ...details,
    async download(progress, onVerifying) {
      try {
        return await downloadFromSource(
          matchedEntry,
          matchedUpdater,
          matchedResult,
          primaryChecksums,
          progress,
          onVerifying,
          false,
        )
      } catch (primaryError) {
        let downloadError: unknown = primaryError
        for (const fallbackEntry of fallbackEntries) {
          try {
            const { updater: fallbackUpdater, result: fallbackResult } = await configureAndCheck(fallbackEntry)
            if (!fallbackResult.isUpdateAvailable || fallbackResult.updateInfo.version !== details.version) {
              throw new Error('Fallback update source version mismatch')
            }
            const fallbackChecksums = extractVerifiedChecksums(fallbackResult.updateInfo, deps.allowLoopback)
            return await downloadFromSource(
              fallbackEntry,
              fallbackUpdater,
              fallbackResult,
              fallbackChecksums,
              progress,
              onVerifying,
              true,
            )
          } catch (fallbackError) {
            downloadError = fallbackError
          }
        }
        throw downloadError instanceof Error ? downloadError : new Error(String(downloadError))
      }
    },
  }
}

export async function checkDesktopUpdate(options?: CheckDesktopUpdateOptions): Promise<UpdateCandidate | null> {
  // Keep the updater entirely out of unpackaged, development, clean and smoke sessions.
  const { default: electronUpdater } = await import('electron-updater')
  const { app, autoUpdater: nativeUpdater } = await import('electron')
  const appUpdatePath = join(process.resourcesPath, 'app-update.yml')
  const hasConfig = existsSync(appUpdatePath)
  let customBuildFeed: UpdateFeedConfig | undefined
  if (hasConfig) {
    try {
      customBuildFeed = parseCustomBuildFeedFromAppUpdateYaml(readFileSync(appUpdatePath, 'utf8'))
    } catch {
      customBuildFeed = undefined
    }
  }
  const test = options?.test ?? process.env.APSIS_UPDATE_TEST === '1'
  const testFeedUrl = options?.testFeedUrl ?? process.env.APSIS_UPDATE_TEST_FEED_URL
  const effectiveLocale = (test && process.env.APSIS_UPDATE_TEST_LOCALE)
    ? process.env.APSIS_UPDATE_TEST_LOCALE
    : (options?.locale ?? app.getLocale())
  const plan = resolveUpdateFeedPlan(options?.source ?? 'auto', {
    locale: effectiveLocale,
    test,
    testFeedUrl,
    ...(customBuildFeed ? { customBuildFeed } : {}),
  })
  const canInstall = hasConfig && await supportsInPlaceUpdate()

  return checkDesktopUpdateWithPlan(plan, {
    platform: process.platform,
    arch: process.arch,
    canInstall,
    allowLoopback: test,
    checkTimeoutMs: options?.checkTimeoutMs ?? UPDATE_CHECK_SOURCE_TIMEOUT_MS,
    createUpdater: () => (
      process.platform === 'win32'
        ? new electronUpdater.NsisUpdater()
        : process.platform === 'linux'
          ? new electronUpdater.AppImageUpdater()
          : electronUpdater.autoUpdater
    ) as unknown as UpdaterLike,
    verifyFile: verifyDownload,
    createInstallHandoff: (updater) => {
      if (process.platform === 'darwin') {
        return createMacInstallSession(updater, app, nativeUpdater)
      }
      return {
        quitAndInstall: () => startInstaller(updater, app),
      }
    },
  })
}
