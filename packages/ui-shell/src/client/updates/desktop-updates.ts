import { useSyncExternalStore } from 'react'
import type { DesktopUpdateBridge, DesktopUpdateState } from '../../desktop-updates.js'
import type { ShellTranslate } from '../i18n.js'

export interface DesktopUpdates {
  readonly bridge: DesktopUpdateBridge
  readonly state: DesktopUpdateState
}

const noUpdates = () => undefined
const noSubscription = () => noUpdates

/** Both entry points share one listener. A delayed initial query cannot roll back a newer event. */
export function createUpdateStore(bridge: DesktopUpdateBridge) {
  let current: DesktopUpdates | undefined
  let unsubscribe: (() => void) | undefined
  const subscribers = new Set<() => void>()
  return {
    snapshot: () => current,
    subscribe(listener: () => void) {
      subscribers.add(listener)
      if (!unsubscribe) {
        let active = true
        const receive = (state: DesktopUpdateState) => {
          if (!active) return
          current = { bridge, state }
          for (const notify of subscribers) notify()
        }
        const off = bridge.onUpdateState(receive)
        unsubscribe = () => {
          active = false
          off()
          current = undefined
        }
        void bridge.getUpdateState().then(state => { if (!current) receive(state) }, noUpdates)
      }
      return () => {
        subscribers.delete(listener)
        if (!subscribers.size) {
          unsubscribe?.()
          unsubscribe = undefined
        }
      }
    },
  }
}

const stores = new WeakMap<DesktopUpdateBridge, ReturnType<typeof createUpdateStore>>()

export function useDesktopUpdates(): DesktopUpdates | undefined {
  const bridge = (globalThis as { readonly apsisDesktop?: DesktopUpdateBridge }).apsisDesktop
  let store
  if (typeof bridge?.getUpdateState === 'function' && typeof bridge.onUpdateState === 'function') {
    store = stores.get(bridge)
    if (!store) {
      store = createUpdateStore(bridge)
      stores.set(bridge, store)
    }
  }
  return useSyncExternalStore(store?.subscribe ?? noSubscription, store?.snapshot ?? noUpdates, noUpdates)
}

export function showUpdateButton(state?: DesktopUpdateState): boolean {
  return !!state && ['ready', 'manual-download', 'installing', 'install-error'].includes(state.status)
}

export function updateAction({ state, bridge }: DesktopUpdates, t: ShellTranslate) {
  switch (state.status) {
    case 'manual-download':
      return { label: t('update.download'), run: () => bridge.openUpdateDownload() }
    case 'ready':
    case 'install-error':
      return {
        label: t(state.status === 'ready' ? 'update.restart' : 'update.retry'),
        run: () => bridge.restartAndInstallUpdate(),
      }
    case 'idle':
    case 'up-to-date':
    case 'check-error':
      return {
        label: t(state.status === 'check-error' ? 'update.retry' : 'update.check'),
        run: () => bridge.checkForUpdates(),
      }
    default:
      return undefined
  }
}
