import type {
  ApsisTriggersSnapshotLike,
  HostObservable,
} from '../chat/apsis-stores.js'
import type {
  ApsisDesktopBridgeLike,
  ApsisDesktopNavigateSessionPayload,
} from '../settings/types.js'

export interface AttachDesktopNotificationNavigationOptions {
  readonly desktopBridge?: Pick<
    ApsisDesktopBridgeLike,
    | 'onNavigateSession'
    | 'consumePendingNavigation'
    | 'peekPendingNavigation'
    | 'ackPendingNavigation'
  > | null
  /** Optional readiness predicate (e.g. `uiWorkspace.openSession` mounted). Defaults to `true`. */
  readonly canNavigate?: () => boolean
  /** Optional subscription fired whenever host services become ready so deferred/pending targets retry. */
  readonly subscribeReady?: (listener: () => void) => () => void
  /**
   * Opens the target session. Return `false` (or reject) when navigation failed or was deferred
   * so the pending target stays unacknowledged for retry.
   */
  readonly onNavigateSession: (
    target: ApsisDesktopNavigateSessionPayload,
  ) => boolean | void | Promise<boolean | void>
}

function readWindowDesktopBridge():
  | Pick<
      ApsisDesktopBridgeLike,
      | 'onNavigateSession'
      | 'consumePendingNavigation'
      | 'peekPendingNavigation'
      | 'ackPendingNavigation'
    >
  | null {
  try {
    if (typeof window === 'undefined') return null
    const candidate = (window as unknown as { apsisDesktop?: unknown }).apsisDesktop
    if (candidate && typeof candidate === 'object') {
      return candidate as Pick<
        ApsisDesktopBridgeLike,
        | 'onNavigateSession'
        | 'consumePendingNavigation'
        | 'peekPendingNavigation'
        | 'ackPendingNavigation'
      >
    }
  } catch {
    // Ignore restricted environments.
  }
  return null
}

/**
 * Connects Electron preload notification click navigation (`onNavigateSession` +
 * `peekPendingNavigation` / `ackPendingNavigation`, with legacy `consumePendingNavigation`
 * fallback) to the shell's session opener.
 *
 * Guarantees:
 * - Waits until `canNavigate()` reports ready (e.g. `uiWorkspace` mounted) before opening.
 * - Calls `ackPendingNavigation(id)` ONLY AFTER `onNavigateSession` succeeds (preserving pending
 *   state on failure or premature boot).
 * - Deduplicates by notification `id` and disposes with zero listener residue.
 */
export function attachDesktopNotificationNavigation(
  options: AttachDesktopNotificationNavigationOptions,
): () => void {
  const bridge =
    options.desktopBridge !== undefined ? options.desktopBridge : readWindowDesktopBridge()
  if (!bridge) return () => {}

  const canNavigate = options.canNavigate ?? (() => true)

  let disposed = false
  let pendingCheckInFlight = false
  let legacyConsumed = false
  let deferredLivePayload: ApsisDesktopNavigateSessionPayload | null = null
  const handledIds = new Set<string>()
  const inFlightIds = new Set<string>()

  const markHandled = (dedupeId: string | null): void => {
    if (!dedupeId) return
    handledIds.add(dedupeId)
    if (handledIds.size > 128) {
      const oldest = handledIds.values().next().value
      if (oldest !== undefined) handledIds.delete(oldest)
    }
  }

  const normalizePayload = (
    payload: ApsisDesktopNavigateSessionPayload | null | undefined,
  ): ApsisDesktopNavigateSessionPayload | null => {
    if (!payload || typeof payload.sessionId !== 'string') return null
    const sessionId = payload.sessionId.trim()
    if (!sessionId) return null
    const dedupeId = typeof payload.id === 'string' && payload.id.trim() ? payload.id.trim() : null
    const agentId =
      typeof payload.agentId === 'string' && payload.agentId.trim()
        ? payload.agentId.trim()
        : undefined
    return {
      ...(dedupeId ? { id: dedupeId } : {}),
      sessionId,
      ...(agentId ? { agentId } : {}),
    }
  }

  const deliver = async (
    rawPayload: ApsisDesktopNavigateSessionPayload | null | undefined,
    fromPending: boolean,
  ): Promise<void> => {
    if (disposed) return
    const normalized = normalizePayload(rawPayload)
    if (!normalized) return

    if (!canNavigate()) {
      if (!fromPending) {
        deferredLivePayload = normalized
      }
      return
    }

    const dedupeId = normalized.id ?? null
    if (dedupeId && (handledIds.has(dedupeId) || inFlightIds.has(dedupeId))) {
      return
    }
    if (dedupeId) {
      inFlightIds.add(dedupeId)
    }

    try {
      const outcome = await options.onNavigateSession(normalized)
      if (disposed) return
      const succeeded = outcome !== false
      if (succeeded) {
        markHandled(dedupeId)
        if (dedupeId && typeof bridge.ackPendingNavigation === 'function') {
          try {
            await bridge.ackPendingNavigation(dedupeId)
          } catch {
            // Non-fatal ack error; dedupe set already guards this session.
          }
        }
      } else if (!fromPending) {
        deferredLivePayload = normalized
      }
    } catch {
      if (!disposed && !fromPending) {
        deferredLivePayload = normalized
      }
    } finally {
      if (dedupeId) {
        inFlightIds.delete(dedupeId)
      }
    }
  }

  const checkPending = async (): Promise<void> => {
    if (disposed || !canNavigate()) return

    if (deferredLivePayload !== null) {
      const queued = deferredLivePayload
      deferredLivePayload = null
      await deliver(queued, false)
      if (disposed) return
    }

    if (pendingCheckInFlight) return

    if (typeof bridge.peekPendingNavigation === 'function') {
      pendingCheckInFlight = true
      try {
        const pending = await bridge.peekPendingNavigation()
        if (!disposed && pending) {
          await deliver(pending, true)
        }
      } catch {
        // Ignore transient peek errors; next readiness event can retry.
      } finally {
        pendingCheckInFlight = false
      }
      return
    }

    if (!legacyConsumed && typeof bridge.consumePendingNavigation === 'function') {
      legacyConsumed = true
      pendingCheckInFlight = true
      try {
        const pending = await bridge.consumePendingNavigation()
        if (!disposed && pending) {
          await deliver(pending, true)
        }
      } catch {
        // Ignore legacy consume errors.
      } finally {
        pendingCheckInFlight = false
      }
    }
  }

  let unsubLive: (() => void) | undefined
  if (typeof bridge.onNavigateSession === 'function') {
    try {
      unsubLive = bridge.onNavigateSession(payload => {
        void deliver(payload, false)
      })
    } catch {
      unsubLive = undefined
    }
  }

  let unsubReady: (() => void) | undefined
  if (typeof options.subscribeReady === 'function') {
    try {
      unsubReady = options.subscribeReady(() => {
        void checkPending()
      })
    } catch {
      unsubReady = undefined
    }
  }

  void checkPending()

  return () => {
    if (disposed) return
    disposed = true
    deferredLivePayload = null
    try {
      unsubLive?.()
    } catch {
      // Ignore cleanup errors.
    }
    try {
      unsubReady?.()
    } catch {
      // Ignore cleanup errors.
    }
    handledIds.clear()
    inFlightIds.clear()
  }
}

export interface BrowserNotificationInstanceLike {
  onclick: (() => void) | null
  onclose?: (() => void) | null
  onerror?: (() => void) | null
  close?(): void
}

export interface BrowserNotificationConstructorLike {
  readonly permission: string
  new (title: string, options?: { readonly body?: string }): BrowserNotificationInstanceLike
}

export interface AttachBrowserNotificationFallbackOptions {
  readonly triggersStore: HostObservable<ApsisTriggersSnapshotLike | null> | undefined
  readonly hasDesktopBridge: boolean
  readonly NotificationCtor?: BrowserNotificationConstructorLike | null
  readonly focusWindow?: () => void
  readonly onNavigateSession: (target: ApsisDesktopNavigateSessionPayload) => void
}

const MAX_TRACKED_BROWSER_NOTIFICATIONS = 32

/**
 * Browser-mode Web Notification fallback (active strictly when `window.apsisDesktop`
 * is absent and `Notification.permission === 'granted'`).
 *
 * Guarantees:
 * - Treats the FIRST non-null snapshot (whether synchronous at mount or arriving later
 *   via initial SSE hydration) as the baseline seed so historical notifications NEVER replay.
 * - Deduplicates by notification `id` and cleans up `activeInstances` on `close`, `error`,
 *   and `click` (with bounded retention).
 */
export function attachBrowserNotificationFallback(
  options: AttachBrowserNotificationFallbackOptions,
): () => void {
  if (options.hasDesktopBridge || !options.triggersStore) {
    return () => {}
  }
  const Ctor =
    options.NotificationCtor !== undefined
      ? options.NotificationCtor
      : typeof globalThis !== 'undefined' &&
          'Notification' in globalThis &&
          typeof (globalThis as { Notification?: unknown }).Notification === 'function'
        ? ((globalThis as unknown as { Notification: BrowserNotificationConstructorLike })
            .Notification)
        : null

  if (!Ctor) return () => {}

  const seenIds = new Set<string>()
  let seeded = false

  const seedFromSnapshot = (snap: ApsisTriggersSnapshotLike | null | undefined): boolean => {
    if (!snap) return false
    for (const item of snap.recentDesktopNotifications ?? []) {
      if (item && typeof item.id === 'string' && item.id) {
        seenIds.add(item.id)
      }
    }
    seeded = true
    return true
  }

  seedFromSnapshot(options.triggersStore.getSnapshot())

  const activeInstances = new Set<BrowserNotificationInstanceLike>()
  let disposed = false

  const releaseInstance = (notif: BrowserNotificationInstanceLike): void => {
    activeInstances.delete(notif)
    notif.onclick = null
    if ('onclose' in notif) notif.onclose = null
    if ('onerror' in notif) notif.onerror = null
  }

  const unsub = options.triggersStore.subscribe(() => {
    if (disposed) return
    const snap = options.triggersStore?.getSnapshot()
    if (!snap) return
    if (!seeded) {
      // First non-null SSE hydration seeds baseline history without firing popups.
      seedFromSnapshot(snap)
      return
    }
    const list = snap.recentDesktopNotifications
    if (!Array.isArray(list) || list.length === 0) return
    if (Ctor.permission !== 'granted') return

    for (const item of list) {
      if (!item || typeof item.id !== 'string' || !item.id || seenIds.has(item.id)) continue
      seenIds.add(item.id)
      if (seenIds.size > 256) {
        const oldest = seenIds.values().next().value
        if (oldest !== undefined) seenIds.delete(oldest)
      }
      const title =
        typeof item.title === 'string' && item.title.trim() ? item.title.trim() : 'Apsis'
      const body = typeof item.body === 'string' ? item.body.trim() : ''
      const sessionId = typeof item.sessionId === 'string' ? item.sessionId.trim() : ''
      if (!sessionId) continue
      try {
        const notif = new Ctor(title, body ? { body } : undefined)
        activeInstances.add(notif)
        if (activeInstances.size > MAX_TRACKED_BROWSER_NOTIFICATIONS) {
          const oldestNotif = activeInstances.values().next().value
          if (oldestNotif) releaseInstance(oldestNotif)
        }
        notif.onclose = () => {
          releaseInstance(notif)
        }
        notif.onerror = () => {
          releaseInstance(notif)
        }
        notif.onclick = () => {
          releaseInstance(notif)
          if (options.focusWindow) {
            options.focusWindow()
          } else if (typeof window !== 'undefined' && typeof window.focus === 'function') {
            window.focus()
          }
          options.onNavigateSession({
            id: item.id,
            sessionId,
            ...(item.agentId ? { agentId: item.agentId } : {}),
          })
          try {
            notif.close?.()
          } catch {
            // Ignore close errors.
          }
        }
      } catch {
        // Ignore browser notification construction restrictions.
      }
    }
  })

  return () => {
    if (disposed) return
    disposed = true
    unsub()
    for (const notif of [...activeInstances]) {
      releaseInstance(notif)
      try {
        notif.close?.()
      } catch {
        // Ignore close errors.
      }
    }
    activeInstances.clear()
    seenIds.clear()
  }
}

// ---------------------------------------------------------------------------
// Global Presence-Return Tracker (persisted across postures & cold relaunch)
// ---------------------------------------------------------------------------

export const APSIS_PRESENCE_LAST_ACTIVE_STORAGE_KEY = 'apsis.presence.lastActiveAt'

const DEFAULT_MIN_PRESENCE_REPORT_AWAY_MS = 1_000
const DEFAULT_ACTIVITY_WRITE_THROTTLE_MS = 30_000

export interface PresenceStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface AttachPresenceReturnTrackerOptions {
  readonly getReportFn: () => ((awayMs: number) => void | Promise<void>) | undefined
  readonly subscribeServiceReady?: (listener: () => void) => () => void
  readonly storage?: PresenceStorageLike | null
  readonly doc?: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'> | null
  readonly win?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null
  readonly now?: () => number
  readonly minReportAwayMs?: number
  readonly activityWriteThrottleMs?: number
}

function readPersistedLastActiveAt(storage: PresenceStorageLike | null): number | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(APSIS_PRESENCE_LAST_ACTIVE_STORAGE_KEY)
    if (!raw) return null
    const parsed = Number(raw)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  } catch {
    return null
  }
}

function writePersistedLastActiveAt(storage: PresenceStorageLike | null, ts: number): void {
  if (!storage || !Number.isFinite(ts) || ts <= 0) return
  try {
    storage.setItem(APSIS_PRESENCE_LAST_ACTIVE_STORAGE_KEY, String(Math.floor(ts)))
  } catch {
    // Ignore storage quota / restricted environments.
  }
}

/**
 * Tracks user absence globally across all postures (home, chat focus, settings, cold app
 * relaunch) via `localStorage['apsis.presence.lastActiveAt']` and `visibilitychange`,
 * queueing cold-launch away durations until the triggers client mounts.
 */
export function attachPresenceReturnTracker(
  options: AttachPresenceReturnTrackerOptions,
): () => void {
  const storage =
    options.storage !== undefined
      ? options.storage
      : typeof localStorage !== 'undefined'
        ? localStorage
        : null
  const doc =
    options.doc !== undefined ? options.doc : typeof document !== 'undefined' ? document : null
  const win =
    options.win !== undefined ? options.win : typeof window !== 'undefined' ? window : null
  const now = options.now ?? (() => Date.now())
  const minReportAwayMs = Math.max(
    1,
    options.minReportAwayMs ?? DEFAULT_MIN_PRESENCE_REPORT_AWAY_MS,
  )
  const activityWriteThrottleMs = Math.max(
    1_000,
    options.activityWriteThrottleMs ?? DEFAULT_ACTIVITY_WRITE_THROTTLE_MS,
  )

  let disposed = false
  let hiddenSince: number | null = doc?.hidden ? now() : null
  let lastPersistedWriteAt = 0
  let pendingAwayMs: number | null = null

  const touchLastActive = (force: boolean): void => {
    const ts = now()
    if (!force && ts - lastPersistedWriteAt < activityWriteThrottleMs) return
    lastPersistedWriteAt = ts
    writePersistedLastActiveAt(storage, ts)
  }

  const flushPendingReport = (): void => {
    if (disposed || pendingAwayMs === null || pendingAwayMs < minReportAwayMs) return
    const reportFn = options.getReportFn()
    if (typeof reportFn !== 'function') return
    const awayToSend = pendingAwayMs
    pendingAwayMs = null
    try {
      void Promise.resolve(reportFn(awayToSend)).catch(() => {
        // Presence return reporting is strictly best-effort.
      })
    } catch {
      // Ignore synchronous errors.
    }
  }

  const queueAwayReport = (awayMs: number): void => {
    if (!Number.isFinite(awayMs) || awayMs < minReportAwayMs) return
    pendingAwayMs = pendingAwayMs === null ? awayMs : Math.max(pendingAwayMs, awayMs)
    flushPendingReport()
  }

  // Cold app relaunch detection: compare boot time against persisted lastActiveAt.
  const bootNow = now()
  const persistedLastActive = readPersistedLastActiveAt(storage)
  lastPersistedWriteAt = bootNow
  writePersistedLastActiveAt(storage, bootNow)
  if (persistedLastActive !== null && !doc?.hidden) {
    const coldAwayMs = bootNow - persistedLastActive
    if (coldAwayMs >= minReportAwayMs) {
      queueAwayReport(coldAwayMs)
    }
  }

  const handleVisibilityChange = (): void => {
    if (disposed || !doc) return
    if (doc.hidden) {
      const mark = now()
      hiddenSince = mark
      lastPersistedWriteAt = mark
      writePersistedLastActiveAt(storage, mark)
      return
    }
    const returnNow = now()
    const baseline = hiddenSince ?? readPersistedLastActiveAt(storage)
    hiddenSince = null
    lastPersistedWriteAt = returnNow
    writePersistedLastActiveAt(storage, returnNow)
    if (baseline !== null) {
      const awayMs = returnNow - baseline
      if (awayMs >= minReportAwayMs) {
        queueAwayReport(awayMs)
      }
    }
  }

  const handlePageSleepOrUnload = (): void => {
    if (disposed) return
    touchLastActive(true)
  }

  const handleActivity = (): void => {
    if (disposed || doc?.hidden) return
    touchLastActive(false)
  }

  if (typeof doc?.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', handleVisibilityChange)
  }
  if (typeof win?.addEventListener === 'function') {
    win.addEventListener('pagehide', handlePageSleepOrUnload)
    win.addEventListener('beforeunload', handlePageSleepOrUnload)
    win.addEventListener('blur', handlePageSleepOrUnload)
    win.addEventListener('pointerdown', handleActivity)
    win.addEventListener('keydown', handleActivity)
  }

  let unsubReady: (() => void) | undefined
  if (typeof options.subscribeServiceReady === 'function') {
    try {
      unsubReady = options.subscribeServiceReady(() => {
        flushPendingReport()
      })
    } catch {
      unsubReady = undefined
    }
  }

  return () => {
    if (disposed) return
    disposed = true
    touchLastActive(true)
    if (typeof doc?.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', handleVisibilityChange)
    }
    if (typeof win?.removeEventListener === 'function') {
      win.removeEventListener('pagehide', handlePageSleepOrUnload)
      win.removeEventListener('beforeunload', handlePageSleepOrUnload)
      win.removeEventListener('blur', handlePageSleepOrUnload)
      win.removeEventListener('pointerdown', handleActivity)
      win.removeEventListener('keydown', handleActivity)
    }
    try {
      unsubReady?.()
    } catch {
      // Ignore cleanup errors.
    }
  }
}
