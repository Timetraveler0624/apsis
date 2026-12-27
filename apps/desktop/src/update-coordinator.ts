import type {
  DesktopResolvedUpdateSource,
  DesktopUpdateSource,
  DesktopUpdateState,
  DesktopUpdateStatus,
} from '../../../packages/ui-shell/src/desktop-updates.js'
import type { DesktopRunMode } from './desktop-bridge.js'
import { isDesktopUpdateSource, RELEASES_URL } from './update-source.js'

export interface DownloadedUpdate {
  readonly resolvedSource?: DesktopResolvedUpdateSource
  readonly downloadUrl?: string
  verify(): Promise<void>
  quitAndInstall(): Promise<void>
  /** Release resources owned by this download, including the Squirrel.Mac proxy. */
  dispose?(): void
}

export type DownloadProgressCallback = (
  percent: number,
  source?: DesktopResolvedUpdateSource,
  reset?: boolean,
) => void

export interface UpdateCandidate {
  readonly version: string
  readonly notes?: string
  readonly resolvedSource?: DesktopResolvedUpdateSource
  /** Trusted HTTPS manual download URL derived strictly in main process (never from IPC). */
  readonly downloadUrl?: string
  /** Omitted for builds on which the user must install a new release manually. */
  download?(
    progress: DownloadProgressCallback,
    onVerifying?: (source?: DesktopResolvedUpdateSource) => void,
  ): Promise<DownloadedUpdate>
}

interface UpdateOptions {
  readonly isPackaged: boolean
  readonly mode: DesktopRunMode
  readonly smoke: boolean
  readonly currentVersion: string
  readonly autoCheck?: boolean
  readonly source?: DesktopUpdateSource
  readonly check: (source: DesktopUpdateSource) => Promise<UpdateCandidate | null>
  readonly persist: (autoCheck: boolean) => void
  readonly persistSource?: (source: DesktopUpdateSource) => void
  readonly notify: (state: DesktopUpdateState) => void
}

const START_DELAY = 30_000
const CHECK_INTERVAL = 4 * 60 * 60_000

/** One owner for the timer, the in-flight operation and the verified installer. */
export class DesktopUpdateCoordinator {
  private readonly options: UpdateOptions
  private state: DesktopUpdateState
  private timer?: ReturnType<typeof setTimeout>
  private installer?: DownloadedUpdate
  private manualDownloadUrl = RELEASES_URL
  private disposed = false

  constructor(options: UpdateOptions) {
    this.options = options
    const enabled = options.isPackaged && options.mode === 'prod' && !options.smoke
    const source: DesktopUpdateSource = isDesktopUpdateSource(options.source) ? options.source : 'auto'
    this.state = Object.freeze({
      currentVersion: options.currentVersion,
      autoCheck: enabled && (options.autoCheck ?? true),
      source,
      status: enabled ? 'idle' : 'disabled',
    })
    this.schedule(START_DELAY)
  }

  get snapshot(): DesktopUpdateState {
    return this.state
  }

  /** Trusted HTTPS manual download URL (source-matched for manual-download; Releases fallback for install-error). */
  get downloadUrl(): string {
    return this.state.status === 'manual-download' ? this.manualDownloadUrl : RELEASES_URL
  }

  private publish(
    status: DesktopUpdateStatus,
    fields: Partial<Pick<DesktopUpdateState, 'version' | 'notes' | 'percent' | 'resolvedSource'>> = {},
  ) {
    if (!this.disposed) {
      const { currentVersion, autoCheck, source } = this.state
      this.state = Object.freeze({ currentVersion, autoCheck, source, status, ...fields })
      this.options.notify(this.state)
    }
    return this.state
  }

  private schedule(delay: number) {
    clearTimeout(this.timer)
    if (this.disposed || !this.state.autoCheck || !this.canCheck()) return
    this.timer = setTimeout(() => { void this.check() }, delay)
    this.timer.unref?.()
  }

  private canCheck() {
    return ['idle', 'up-to-date', 'check-error'].includes(this.state.status)
  }

  private releaseInstaller() {
    const installer = this.installer
    this.installer = undefined
    installer?.dispose?.()
  }

  setAutoCheck(enabled: unknown) {
    if (typeof enabled !== 'boolean') throw new TypeError('Expected a boolean')
    if (this.disposed || this.state.status === 'disabled' || enabled === this.state.autoCheck) return this.state
    this.options.persist(enabled)
    this.state = Object.freeze({ ...this.state, autoCheck: enabled })
    this.options.notify(this.state)
    this.schedule(START_DELAY)
    return this.state
  }

  setUpdateSource(source: unknown) {
    if (!isDesktopUpdateSource(source)) throw new TypeError('Expected update source: auto | mirror | github')
    if (this.disposed || this.state.status === 'disabled' || source === this.state.source) return this.state
    if (['checking', 'downloading', 'verifying', 'installing'].includes(this.state.status)) return this.state
    this.options.persistSource?.(source)
    if (
      this.state.status === 'check-error' ||
      this.state.status === 'up-to-date' ||
      this.state.status === 'manual-download'
    ) {
      this.manualDownloadUrl = RELEASES_URL
      const { currentVersion, autoCheck } = this.state
      this.state = Object.freeze({ currentVersion, autoCheck, source, status: 'idle' })
      this.options.notify(this.state)
      this.schedule(START_DELAY)
      return this.state
    }
    this.state = Object.freeze({ ...this.state, source })
    this.options.notify(this.state)
    return this.state
  }

  async check(): Promise<DesktopUpdateState> {
    if (this.disposed || !this.canCheck()) return this.state
    clearTimeout(this.timer)
    const requestedSource = this.state.source
    this.manualDownloadUrl = RELEASES_URL
    this.publish('checking')
    try {
      const candidate = await this.options.check(requestedSource)
      if (this.disposed) return this.state
      if (!candidate) return this.publish('up-to-date')
      this.manualDownloadUrl = candidate.downloadUrl || RELEASES_URL
      let activeSource = candidate.resolvedSource
      const detailsFor = (source = activeSource) => ({
        version: candidate.version,
        notes: candidate.notes,
        ...(source ? { resolvedSource: source } : {}),
      })
      if (!candidate.download) return this.publish('manual-download', detailsFor())
      let attemptPercent = 0
      let verifiedInsideDownload = false
      this.publish('downloading', { ...detailsFor(), percent: 0 })
      const installer = await candidate.download(
        (percent, nextSource, reset) => {
          if (!Number.isFinite(percent)) return
          const bounded = Math.min(100, Math.max(0, Math.floor(percent)))
          const sourceChanged = nextSource !== undefined && nextSource !== activeSource
          if (reset || sourceChanged) {
            if (this.state.status !== 'downloading' && this.state.status !== 'verifying') return
            if (nextSource !== undefined) activeSource = nextSource
            verifiedInsideDownload = false
            attemptPercent = bounded
            this.publish('downloading', { ...detailsFor(), percent: attemptPercent })
            return
          }
          if (this.state.status !== 'downloading') return
          if (bounded > attemptPercent) {
            attemptPercent = bounded
            this.publish('downloading', { ...detailsFor(), percent: attemptPercent })
          }
        },
        nextSource => {
          if (this.disposed) return
          if (nextSource !== undefined) activeSource = nextSource
          verifiedInsideDownload = true
          this.publish('verifying', detailsFor())
        },
      )
      if (this.disposed) {
        installer.dispose?.()
        return this.state
      }
      if (installer.downloadUrl) {
        this.manualDownloadUrl = installer.downloadUrl
      }
      const verifiedDetails = detailsFor(installer.resolvedSource ?? activeSource)
      this.installer = installer
      if (!verifiedInsideDownload) {
        this.publish('verifying', verifiedDetails)
        await installer.verify()
        if (this.disposed) return this.state
      }
      return this.publish('ready', verifiedDetails)
    } catch {
      this.releaseInstaller()
      this.manualDownloadUrl = RELEASES_URL
      return this.publish('check-error')
    } finally {
      this.schedule(CHECK_INTERVAL)
    }
  }

  async install(draftsSaved: boolean, shutdown: () => Promise<void>): Promise<DesktopUpdateState> {
    if (this.disposed || !['ready', 'install-error'].includes(this.state.status)) return this.state
    const { version, notes, resolvedSource } = this.state
    const details = { version, notes, ...(resolvedSource ? { resolvedSource } : {}) }
    if (!draftsSaved) return this.publish('install-error', details)
    const installer = this.installer
    if (!installer) {
      // A missing or modified cached file needs a fresh, verified download before another restart.
      this.publish('idle')
      return this.check()
    }
    this.publish('installing', details)
    try {
      // The user might have left the package in the cache for days after choosing Later.
      await installer.verify()
    } catch {
      this.releaseInstaller()
      return this.publish('install-error', details)
    }
    if (this.disposed) return this.state
    try {
      await shutdown()
    } catch {
      return this.publish('install-error', details)
    }
    if (this.disposed) return this.state
    try {
      // BaseUpdater marks itself used even if Windows subsequently rejects the spawn.
      // Retry with a fresh updater and revalidate the cache before offering restart again.
      await installer.quitAndInstall()
      return this.state
    } catch {
      return this.publish('install-error', details)
    } finally {
      this.releaseInstaller()
    }
  }

  dispose() {
    this.disposed = true
    clearTimeout(this.timer)
    this.releaseInstaller()
  }
}
