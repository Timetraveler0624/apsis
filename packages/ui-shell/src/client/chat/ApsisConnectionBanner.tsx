import { memo, type ReactNode, useMemo, useSyncExternalStore } from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import type { HostObservable } from '../shell/layout-store.js'
import styles from './ApsisConnectionBanner.module.css'

export type HostConnectionStateLike = 'connected' | 'disconnected' | 'connecting' | undefined

export interface HostConnectionHandleLike {
  readonly state?: HostObservable<HostConnectionStateLike>
  reconnect?(): void
}

const NOOP_UNSUB = () => {}
const NOOP_SUBSCRIBE = (): (() => void) => NOOP_UNSUB
const GET_UNDEFINED_SNAPSHOT = (): HostConnectionStateLike => undefined

export interface ApsisConnectionBannerProps {
  readonly connection?: HostConnectionHandleLike | null
  /** Optional explicit override for pure tests / showcase. */
  readonly stateOverride?: HostConnectionStateLike
  readonly onReconnect?: () => void
  readonly t?: ShellTranslate
}

/**
 * Floating crystal-glass Host WebSocket connection banner.
 * Renders zero DOM nodes (`null`) while connected or before initial connection settles;
 * surfaces a quiet pill with one-click Reconnect whenever disconnected or reconnecting.
 */
export const ApsisConnectionBanner = memo(function ApsisConnectionBanner({
  connection,
  stateOverride,
  onReconnect,
  t: providedT,
}: ApsisConnectionBannerProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  const liveState = useSyncExternalStore<HostConnectionStateLike>(
    connection?.state?.subscribe ?? NOOP_SUBSCRIBE,
    connection?.state?.getSnapshot ?? GET_UNDEFINED_SNAPSHOT,
    GET_UNDEFINED_SNAPSHOT,
  )

  const state = stateOverride !== undefined ? stateOverride : liveState
  if (!state || state === 'connected') {
    return null
  }

  const isDisconnected = state === 'disconnected'
  const handleReconnect = onReconnect ?? (connection?.reconnect ? () => connection.reconnect!() : undefined)

  return (
    <div
      className={isDisconnected ? `${styles.banner} ${styles.bannerDanger}` : styles.banner}
      data-apsis-connection-banner={state}
      role="status"
      aria-live="polite"
    >
      <span
        className={isDisconnected ? `${styles.dot} ${styles.dotDanger}` : styles.dot}
        aria-hidden="true"
      />
      <span>
        {isDisconnected ? t('chat.connection.disconnected') : t('chat.connection.connecting')}
      </span>
      {handleReconnect ? (
        <button
          type="button"
          className={styles.reconnectBtn}
          data-apsis-connection-reconnect="true"
          onClick={handleReconnect}
        >
          {t('chat.connection.reconnect')}
        </button>
      ) : null}
    </div>
  )
})
