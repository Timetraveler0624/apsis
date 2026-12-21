import type { ReactNode } from 'react'
import type { ShellTranslate } from '../../i18n.js'
import { ApsisPageCloseButton } from '../../settings/components/SettingsControls.js'
import type { LoungeRoomSummary } from '../types.js'
import { cx, MemberAvatarStack } from './LoungeShared.js'
import css from './LoungeHeader.module.css'

export interface LoungeHeaderProps {
  readonly room: LoungeRoomSummary
  readonly drawerOpen: boolean
  readonly onToggleDrawer: () => void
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

const DRAWER_SETTINGS_ICON = (
  <svg
    className={css.settingsIcon}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <circle cx="8" cy="8" r="2.2" />
    <path d="M8 2.2v1.3M8 12.5v1.3M2.2 8h1.3M12.5 8h1.3M3.9 3.9l.9.9M11.2 11.2l.9.9M12.1 3.9l-.9.9M4.8 11.2l-.9.9" />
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
  const displayTitle = room.title.trim() || t('lounge.common.untitledRoom')
  const trimmedTopic = room.topic.trim()

  const memoryLabel =
    room.memoryMode === 'incognito'
      ? t('lounge.header.memoryIncognito')
      : t('lounge.header.memoryReadonly')
  const memoryTitle = room.memoryModeLocked
    ? `${memoryLabel} · ${t('lounge.header.memoryLocked')}`
    : memoryLabel
  const membersSettingsTitle = t('lounge.header.membersTrigger', { count: room.members.length })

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
          aria-label={membersSettingsTitle}
          title={membersSettingsTitle}
          data-testid="lounge-header-members-btn"
          onClick={onToggleDrawer}
        >
          <MemberAvatarStack members={room.members} maxVisible={3} />
          <span className={css.membersCount}>{room.members.length}</span>
          {DRAWER_SETTINGS_ICON}
        </button>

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
