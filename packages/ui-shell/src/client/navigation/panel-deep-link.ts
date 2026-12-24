import type { HostObservable } from '../shell/layout-store.js'
import type { SettingsDeepLinkTarget } from '../settings/types.js'

export interface PanelDeepLink<T> {
  readonly target: T
  readonly seq: number
}

/** A late consumption from a previous mount must never drop a newer navigation. */
export function createPanelDeepLink<T>() {
  let current: PanelDeepLink<T> | null = null
  let seq = 0
  const listeners = new Set<() => void>()
  const publish = (next: PanelDeepLink<T> | null): void => {
    if (next === current) return
    current = next
    for (const listener of [...listeners]) listener()
  }
  return {
    observable: {
      getSnapshot: () => current,
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    } satisfies HostObservable<PanelDeepLink<T> | null>,
    push(target: T) {
      publish({ target, seq: ++seq })
    },
    consume(consumed: number) {
      if (current?.seq === consumed) publish(null)
    },
    clearPending() {
      publish(null)
    },
    clear() {
      current = null
      listeners.clear()
    },
  }
}

export interface AutomationDeepLinkTarget {
  readonly agentId?: string
}

export function createSettingsPanelOpener(
  openAutomationPanel: (target?: AutomationDeepLinkTarget) => boolean,
  openSettings: (target?: SettingsDeepLinkTarget) => boolean,
) {
  return function openSettingsPanel(target?: SettingsDeepLinkTarget): boolean {
    if (target?.section === 'triggers') return openAutomationPanel({ agentId: target.agentId })
    return openSettings(target)
  }
}
