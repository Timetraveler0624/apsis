import type {
  RegisteredTriggerChannelInfo,
  TriggerChannelId,
  TriggerDeliveryChannel,
  TriggerDeliveryPayload,
  TriggerDeliveryResult,
} from './types.js'

export interface TriggerChannelRegistry {
  register(channel: TriggerDeliveryChannel): () => void
  unregister(channelId: string): boolean
  get(channelId: string): TriggerDeliveryChannel | undefined
  list(): readonly RegisteredTriggerChannelInfo[]
  deliver(
    channelIds: readonly TriggerChannelId[],
    payload: TriggerDeliveryPayload,
  ): Promise<ReadonlyMap<string, TriggerDeliveryResult>>
}

/**
 * Pluggable delivery channel registry decoupled from the core trigger engine.
 * Built-in channels (`session`, `home-away`, `desktop-os`) and future external
 * push providers (mobile app, Bark, Telegram, etc.) share the exact same interface.
 */
export function createTriggerChannelRegistry(): TriggerChannelRegistry {
  const channels = new Map<string, TriggerDeliveryChannel>()

  const register = (channel: TriggerDeliveryChannel): (() => void) => {
    const id = channel.id.trim()
    if (!id) {
      throw new Error('[apsis-triggers] Delivery channel id must be non-empty.')
    }
    channels.set(id, channel)
    return () => {
      if (channels.get(id) === channel) {
        channels.delete(id)
      }
    }
  }

  const unregister = (channelId: string): boolean => channels.delete(channelId.trim())

  const get = (channelId: string): TriggerDeliveryChannel | undefined =>
    channels.get(channelId.trim())

  const list = (): readonly RegisteredTriggerChannelInfo[] =>
    [...channels.values()].map(ch => ({
      id: ch.id,
      label: ch.label,
      available: (() => {
        try {
          return Boolean(ch.isAvailable())
        } catch {
          return false
        }
      })(),
    }))

  const deliver = async (
    channelIds: readonly TriggerChannelId[],
    payload: TriggerDeliveryPayload,
  ): Promise<ReadonlyMap<string, TriggerDeliveryResult>> => {
    const results = new Map<string, TriggerDeliveryResult>()
    const uniqueIds = [...new Set(channelIds.map(id => id.trim()).filter(Boolean))]
    for (const id of uniqueIds) {
      const channel = channels.get(id)
      if (!channel) {
        results.set(id, { ok: false, detail: `Channel "${id}" is not registered.` })
        continue
      }
      try {
        const available = channel.isAvailable()
        if (!available) {
          results.set(id, { ok: false, detail: `Channel "${id}" is currently unavailable.` })
          continue
        }
        const outcome = await channel.deliver(payload)
        results.set(id, outcome)
      } catch (err) {
        results.set(id, {
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return results
  }

  return {
    register,
    unregister,
    get,
    list,
    deliver,
  }
}

export interface DesktopNotifyIpcSender {
  (message: {
    readonly type: 'apsis:desktop:notify'
    readonly id: string
    readonly title: string
    readonly body: string
    readonly sessionId: string
    readonly agentId?: string
  }): boolean
}

export function defaultProcessIpcSender(message: {
  readonly type: 'apsis:desktop:notify'
  readonly id: string
  readonly title: string
  readonly body: string
  readonly sessionId: string
  readonly agentId?: string
}): boolean {
  if (!process.connected || typeof process.send !== 'function') {
    return false
  }
  try {
    process.send(message)
    return true
  } catch {
    return false
  }
}

export function createBuiltInTriggerChannels(callbacks: {
  readonly onSessionDeliver: (payload: TriggerDeliveryPayload) => void
  readonly onHomeAwayDeliver: (payload: TriggerDeliveryPayload) => void
  readonly onDesktopDeliver: (payload: TriggerDeliveryPayload, sentViaIpc: boolean) => void
  readonly sendDesktopIpc?: DesktopNotifyIpcSender
}): readonly TriggerDeliveryChannel[] {
  const sendIpc = callbacks.sendDesktopIpc ?? defaultProcessIpcSender

  const sessionChannel: TriggerDeliveryChannel = {
    id: 'session',
    label: 'Session Drawer',
    isAvailable: () => true,
    deliver(payload) {
      callbacks.onSessionDeliver(payload)
      return { ok: true }
    },
  }

  const homeAwayChannel: TriggerDeliveryChannel = {
    id: 'home-away',
    label: 'Home Away Summary',
    isAvailable: () => true,
    deliver(payload) {
      callbacks.onHomeAwayDeliver(payload)
      return { ok: true }
    },
  }

  const desktopOsChannel: TriggerDeliveryChannel = {
    id: 'desktop-os',
    label: 'Desktop OS Notification',
    isAvailable: () => true,
    deliver(payload) {
      const sentViaIpc = sendIpc({
        type: 'apsis:desktop:notify',
        id: payload.notificationId,
        title: payload.title,
        body: payload.summary,
        sessionId: payload.sessionId,
        ...(payload.agentId ? { agentId: payload.agentId } : {}),
      })
      callbacks.onDesktopDeliver(payload, sentViaIpc)
      return {
        ok: true,
        detail: sentViaIpc ? 'sent_via_electron_ipc' : 'queued_for_browser_fallback',
      }
    },
  }

  return [sessionChannel, homeAwayChannel, desktopOsChannel]
}
