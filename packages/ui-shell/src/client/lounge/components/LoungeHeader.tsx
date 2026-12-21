import type { ReactNode } from 'react'
import type { ShellTranslate } from '../../i18n.js'
import { ApsisPageCloseButton } from '../../settings/components/SettingsControls.js'
import type { LoungeRoomSummary } from '../types.js'
import { cx } from './LoungeShared.js'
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
    className={css.actionIcon}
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

const SETTINGS_GEAR_ICON = (
  <svg
    className={css.actionIcon}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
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

  const memoryLabel =
    room.memoryMode === 'incognito'
      ? t('lounge.header.memoryIncognito')
      : t('lounge.header.memoryReadonly')
  const memoryTitle = room.memoryModeLocked
    ? `${memoryLabel} · ${t('lounge.header.memoryLocked')}`
    : memoryLabel
  const settingsTitle = t('lounge.header.settingsTooltip')

  return (
    <header className={css.header} data-apsis-lounge-header="true">
      <div className={css.titleGroup}>
        <h2 className={css.roomTitle} title={displayTitle} data-testid="lounge-header-title">
          {displayTitle}
        </h2>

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
      </div>

      <div className={css.metaCluster}>
        {onMinimizeToAtlas && (
          <button
            type="button"
            className={css.headerIconBtn}
            aria-label={t('atlas.window.minimizeToAtlas')}
            title={t('atlas.window.minimizeToAtlas')}
            data-apsis-minimize-to-atlas="true"
            data-testid="lounge-minimize-to-atlas-btn"
            onClick={onMinimizeToAtlas}
          >
            {MINIMIZE_TO_ATLAS_ICON}
          </button>
        )}

        <button
          type="button"
          className={cx(css.headerIconBtn, drawerOpen && css.headerIconBtnActive)}
          aria-expanded={drawerOpen}
          aria-label={settingsTitle}
          title={settingsTitle}
          data-apsis-lounge-settings-trigger="true"
          data-testid="lounge-header-settings-btn"
          onClick={onToggleDrawer}
        >
          {SETTINGS_GEAR_ICON}
        </button>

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
