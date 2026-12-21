import type { HostObservable } from '../shell/layout-store.js'

export function isLoungePanelId(panelId: string | null | undefined): boolean {
  return panelId === 'apsis-lounge' || panelId === 'lounge' || panelId === 'group-chat'
}

export interface LoungeRightbarState {
  readonly open: boolean
  readonly portalHost: HTMLElement | null
}

/**
 * Lightweight bridge allowing `ApsisLoungePage` to portal its room settings panel
 * directly into `ApsisShellFrame`'s standard crystal-glass Rightbar host element
 * without ever passing ephemeral ReactNode elements through an external store or
 * touching single-chat `sidebarRight` state.
 */
export interface LoungeRightbarBridge {
  readonly state: HostObservable<LoungeRightbarState>
  getState(): LoungeRightbarState
  setOpen(open: boolean): void
  setPortalHost(host: HTMLElement | null): void
  requestClose(): void
  subscribeCloseRequest(listener: () => void): () => void
  reset(): void
}

export function createLoungeRightbarBridge(): LoungeRightbarBridge {
  let current: LoungeRightbarState = { open: false, portalHost: null }
  const stateListeners = new Set<() => void>()
  const closeListeners = new Set<() => void>()

  const emitState = (): void => {
    for (const listener of [...stateListeners]) {
      listener()
    }
  }

  return {
    state: {
      getSnapshot: () => current,
      subscribe(listener: () => void) {
        stateListeners.add(listener)
        return () => {
          stateListeners.delete(listener)
        }
      },
    },
    getState: () => current,
    setOpen(open: boolean) {
      if (current.open === open) return
      current = { ...current, open }
      emitState()
    },
    setPortalHost(portalHost: HTMLElement | null) {
      if (current.portalHost === portalHost) return
      current = { ...current, portalHost }
      emitState()
    },
    requestClose() {
      if (closeListeners.size > 0) {
        for (const listener of [...closeListeners]) {
          listener()
        }
        return
      }
      if (current.open) {
        current = { ...current, open: false }
        emitState()
      }
    },
    subscribeCloseRequest(listener: () => void) {
      closeListeners.add(listener)
      return () => {
        closeListeners.delete(listener)
      }
    },
    reset() {
      if (!current.open) return
      current = { ...current, open: false }
      emitState()
    },
  }
}
