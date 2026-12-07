import type { ReactNode } from 'react'
import type { ShellTranslate } from '../../i18n.js'
import {
  ApsisPageCloseButton,
  SettingsButton,
} from '../../settings/components/SettingsControls.js'
import { isRoomRelayActive, type LoungeRoomSummary } from '../types.js'
import { cx, MemberAvatarStack } from './LoungeShared.js'
import css from './LoungeHeader.module.css'

export interface LoungeHeaderProps {
  readonly room: LoungeRoomSummary
  readonly drawerOpen: boolean
  readonly compacting?: boolean
  readonly onToggleDrawer: () => void
  readonly onRequestCompact?: () => void
  readonly onMinimizeToAtlas?: () => void
  readonly onClose?: () => void
  readonly t: ShellTranslate
}

const MINIMIZE_TO_ATLAS_ICON = (
  <svg
    className={css.atlasIcon}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M4 14h6v6M20 10h-6V4M14 10l7-7M10 14l-7 7" />
  </svg>
)

export function LoungeHeader({
  room,
  drawerOpen,
  onToggleDrawer,
  onMinimizeToAtlas,
  onClose,
  t,
}: LoungeHeaderProps): ReactNode {
  const relayActive = isRoomRelayActive(room.relay)
  const displayTitle = room.title.trim() || t('lounge.common.untitledRoom')
  const trimmedTopic = room.topic.trim()

  const hopsLabel = t('lounge.header.hopsBadge', {
    remaining: room.relay.remainingRelayHops,
    max: room.maxRelayHops,
  })
  const hopsTooltip = t('lounge.header.hopsTooltip', {
    remaining: room.relay.remainingRelayHops,
    max: room.maxRelayHops,
  })
  const memoryLabel =
    room.memoryMode === 'incognito'
      ? t('lounge.header.memoryIncognito')
      : t('lounge.header.memoryReadonly')
  const memoryTitle = room.memoryModeLocked
    ? `${memoryLabel} · ${t('lounge.header.memoryLocked')}`
    : memoryLabel

  return (
    <header className={css.header} data-apsis-lounge-header="true">
      <div className={css.titleGroup}>
        <h2 className={css.roomTitle} title={displayTitle} data-testid="lounge-header-title">
          {displayTitle}
        </h2>
        {trimmedTopic && (
          <p className={css.roomTopic} title={trimmedTopic} data-testid="lounge-header-topic">
            {trimmedTopic}
          </p>
        )}
      </div>

      <div className={css.metaCluster}>
        <button
          type="button"
          className={cx(css.membersTrigger, drawerOpen && css.membersTriggerActive)}
          aria-expanded={drawerOpen}
          aria-label={t('lounge.header.membersTrigger', { count: room.members.length })}
          title={t('lounge.header.membersTrigger', { count: room.members.length })}
          data-testid="lounge-header-members-btn"
          onClick={onToggleDrawer}
        >
          <MemberAvatarStack members={room.members} maxVisible={3} />
          <span className={css.membersCount}>
            {t('lounge.header.membersTrigger', { count: room.members.length })}
          </span>
        </button>

        {relayActive && (
          <span
            className={cx(css.metaPill, css.hopsPill)}
            title={hopsTooltip}
            data-testid="lounge-header-hops"
          >
            {hopsLabel}
          </span>
        )}

        <span
          className={cx(
            css.metaPill,
            room.memoryMode === 'incognito' ? css.memoryIncognito : css.memoryReadonly,
          )}
          title={memoryTitle}
          data-testid="lounge-header-memory"
          data-memory-mode={room.memoryMode}
        >
          <span>{memoryLabel}</span>
          {room.memoryModeLocked && (
            <svg
              className={css.lockIcon}
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="3.5" y="7.5" width="9" height="6" rx="1.5" />
              <path d="M5.5 7.5V5.5a2.5 2.5 0 0 1 5 0v2" />
            </svg>
          )}
        </span>

        <SettingsButton
          size="sm"
          variant="default"
          className={drawerOpen ? css.settingsBtnActive : undefined}
          ariaLabel={t('lounge.header.settingsTrigger')}
          title={t('lounge.header.settingsTrigger')}
          data-testid="lounge-header-settings-btn"
          onClick={onToggleDrawer}
        >
          {t('lounge.header.settingsTrigger')}
        </SettingsButton>

        {onMinimizeToAtlas && (
          <button
            type="button"
            className={css.atlasMinimizeBtn}
            aria-label={t('atlas.window.minimizeToAtlas')}
            title={t('atlas.window.minimizeToAtlas')}
            data-apsis-minimize-to-atlas="true"
            data-testid="lounge-minimize-to-atlas-btn"
            onClick={onMinimizeToAtlas}
          >
            {MINIMIZE_TO_ATLAS_ICON}
          </button>
        )}

        {onClose && (
          <>
            <span className={css.closeDivider} aria-hidden="true" />
            <ApsisPageCloseButton
              label={t('lounge.backToChat')}
              onClose={onClose}
              data-testid="lounge-page-close"
            />
          </>
        )}
      </div>
    </header>
  )
}
