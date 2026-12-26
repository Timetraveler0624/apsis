/** Wire contract for the optional, context-isolated window.apsisDesktop update bridge. */
export type DesktopUpdateStatus =
  | 'disabled' | 'idle' | 'checking' | 'up-to-date' | 'downloading' | 'verifying'
  | 'ready' | 'manual-download' | 'installing' | 'check-error' | 'install-error'

export interface DesktopUpdateState {
  readonly currentVersion: string
  readonly autoCheck: boolean
  readonly status: DesktopUpdateStatus
  readonly version?: string
  readonly notes?: string
  readonly percent?: number
}

export interface DesktopUpdateBridge {
  getUpdateState(): Promise<DesktopUpdateState>
  onUpdateState(listener: (state: DesktopUpdateState) => void): () => void
  checkForUpdates(): Promise<DesktopUpdateState>
  setAutoCheckUpdates(enabled: boolean): Promise<DesktopUpdateState>
  restartAndInstallUpdate(): Promise<DesktopUpdateState>
  openUpdateDownload(): Promise<boolean>
}
