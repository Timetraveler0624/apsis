import type { DesktopUpdateState, DesktopUpdateStatus } from '../../../packages/ui-shell/src/desktop-updates.js'
import type { DesktopRunMode } from './desktop-bridge.js'

export interface DownloadedUpdate {
  verify(): Promise<void>
  quitAndInstall(): Promise<void>
  /** Release resources owned by this download, including the Squirrel.Mac proxy. */
  dispose?(): void
}

export interface UpdateCandidate {
  readonly version: string
  readonly notes?: string
  /** Omitted for builds on which the user must install a new release manually. */
  download?(progress: (percent: number) => void): Promise<DownloadedUpdate>
}

interface UpdateOptions {
  readonly isPackaged: boolean
  readonly mode: DesktopRunMode
  readonly smoke: boolean
  readonly currentVersion: string
  readonly autoCheck?: boolean
  readonly check: () => Promise<UpdateCandidate | null>
  readonly persist: (autoCheck: boolean) => void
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
  private disposed = false

  constructor(options: UpdateOptions) {
    this.options = options
    const enabled = options.isPackaged && options.mode === 'prod' && !options.smoke
    this.state = Object.freeze({
      currentVersion: options.currentVersion,
      autoCheck: enabled && (options.autoCheck ?? true),
      status: enabled ? 'idle' : 'disabled',
    })
    this.schedule(START_DELAY)
  }

  get snapshot(): DesktopUpdateState {
    return this.state
  }

  private publish(status: DesktopUpdateStatus, fields: Partial<Pick<DesktopUpdateState, 'version' | 'notes' | 'percent'>> = {}) {
    if (!this.disposed) {
      const { currentVersion, autoCheck } = this.state
      this.state = Object.freeze({ currentVersion, autoCheck, status, ...fields })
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

  async check(): Promise<DesktopUpdateState> {
    if (this.disposed || !this.canCheck()) return this.state
    clearTimeout(this.timer)
    this.publish('checking')
    try {
      const candidate = await this.options.check()
      if (this.disposed) return this.state
      if (!candidate) return this.publish('up-to-date')
      const details = { version: candidate.version, notes: candidate.notes }
      if (!candidate.download) return this.publish('manual-download', details)
      this.publish('downloading', { ...details, percent: 0 })
      const installer = await candidate.download(percent => {
        if (this.state.status !== 'downloading' || !Number.isFinite(percent)) return
        const next = Math.min(100, Math.max(0, Math.floor(percent)))
        if (next > (this.state.percent ?? 0)) this.publish('downloading', { ...details, percent: next })
      })
      if (this.disposed) {
        installer.dispose?.()
        return this.state
      }
      this.installer = installer
      this.publish('verifying', details)
      await installer.verify()
      if (this.disposed) return this.state
      return this.publish('ready', details)
    } catch {
      this.releaseInstaller()
      return this.publish('check-error')
    } finally {
      this.schedule(CHECK_INTERVAL)
    }
  }

  async install(draftsSaved: boolean, shutdown: () => Promise<void>): Promise<DesktopUpdateState> {
    if (this.disposed || !['ready', 'install-error'].includes(this.state.status)) return this.state
    const { version, notes } = this.state
    const details = { version, notes }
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
