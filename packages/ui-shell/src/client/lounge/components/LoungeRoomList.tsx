import { useMemo, useState, type ReactNode } from 'react'
import { normalizeApsisSessionId } from '../../chat/apsis-stores.js'
import type { ShellTranslate } from '../../i18n.js'
import { scoreFuzzyMatch } from '../../navigation/session-model.js'
import { SettingsButton } from '../../settings/components/SettingsControls.js'
import { isRoomRelayActive, type LoungeRoomSummary } from '../types.js'
import { cx, MemberAvatarStack, relayPhaseBadgeKey } from './LoungeShared.js'
import css from './LoungeRoomList.module.css'

export interface LoungeRoomListProps {
  readonly rooms: readonly LoungeRoomSummary[]
  readonly activeRoomId: string | null
  readonly createMode: boolean
  readonly openingRoomId: string | null
  readonly available: boolean
  readonly refreshing?: boolean
  /** Normalized Lounge room session IDs currently holding non-empty unsent drafts (`W-10`). */
  readonly draftRoomIds?: ReadonlySet<string>
  readonly onSelectRoom: (room: LoungeRoomSummary) => void
  readonly onStartCreate: () => void
  readonly onRefresh?: () => void
  readonly t: ShellTranslate
}

function matchesRoomQuery(room: LoungeRoomSummary, query: string): boolean {
  const trimmed = query.trim()
  if (!trimmed) return true
  if (scoreFuzzyMatch(trimmed, room.title) >= 0) return true
  if (room.topic && scoreFuzzyMatch(trimmed, room.topic) >= 0) return true
  return room.members.some(
    member =>
      scoreFuzzyMatch(trimmed, member.displayName) >= 0 ||
      scoreFuzzyMatch(trimmed, member.agentId) >= 0,
  )
}

const LOUNGE_DRAFT_PENCIL_ICON = (
  <svg viewBox="0 0 24 24" className={css.draftIconSvg} aria-hidden="true">
    <path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
  </svg>
)

export function LoungeRoomList({
  rooms,
  activeRoomId,
  createMode,
  openingRoomId,
  available,
  draftRoomIds,
  onSelectRoom,
  onStartCreate,
  t,
}: LoungeRoomListProps): ReactNode {
  const [query, setQuery] = useState('')
  const activeNorm = activeRoomId ? normalizeApsisSessionId(activeRoomId) : ''
  const openingNorm = openingRoomId ? normalizeApsisSessionId(openingRoomId) : ''

  const filteredRooms = useMemo(
    () => rooms.filter(room => matchesRoomQuery(room, query)),
    [rooms, query],
  )

  return (
    <aside className={css.navColumn} aria-label={t('lounge.sidebar.aria')}>
      <div className={css.navHeader}>
        <div className={css.titleRow}>
          <h1 className={css.navTitle}>{t('lounge.title')}</h1>
          <SettingsButton
            size="sm"
            variant="default"
            className={createMode ? css.newRoomBtnActive : undefined}
            disabled={!available}
            data-testid="lounge-new-room-btn"
            onClick={onStartCreate}
          >
            + {t('lounge.sidebar.newRoom')}
          </SettingsButton>
        </div>

        <div className={css.queryFieldWrap}>
          <svg
            className={css.queryIcon}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="M21 21l-4.35-4.35" />
          </svg>
          <input
            type="text"
            className={css.roomQueryInput}
            value={query}
            disabled={!available}
            placeholder={t('lounge.sidebar.filterPlaceholder')}
            aria-label={t('lounge.sidebar.filterPlaceholder')}
            data-testid="lounge-room-filter"
            onChange={event => setQuery(event.target.value)}
          />
          {query.length > 0 && (
            <button
              type="button"
              className={css.queryClearBtn}
              aria-label={t('lounge.sidebar.filterClear')}
              title={t('lounge.sidebar.filterClear')}
              onClick={() => setQuery('')}
            >
              ×
            </button>
          )}
        </div>
      </div>

      <nav className={css.roomScroll} aria-label={t('lounge.sidebar.title')}>
        <span className={css.sectionLabel}>{t('lounge.sidebar.title')}</span>

        {!available ? null : filteredRooms.length === 0 ? (
          <div className={css.emptyHint} data-testid="lounge-room-list-empty">
            {rooms.length === 0 ? t('lounge.sidebar.emptyTitle') : t('lounge.sidebar.filterEmpty')}
          </div>
        ) : (
          <div className={css.roomList}>
            {filteredRooms.map(room => {
              const roomNorm = normalizeApsisSessionId(room.sessionId)
              const active = !createMode && Boolean(activeNorm) && roomNorm === activeNorm
              const isOpening = Boolean(openingNorm) && roomNorm === openingNorm
              const hasDraft = Boolean(
                draftRoomIds &&
                  (draftRoomIds.has(room.sessionId) ||
                    (roomNorm.length > 0 && draftRoomIds.has(roomNorm))),
              )
              const relayActive = isRoomRelayActive(room.relay)
              const phaseKey = relayActive ? relayPhaseBadgeKey(room.relay.phase) : null
              const displayTitle = room.title.trim() || t('lounge.common.untitledRoom')

              return (
                <button
                  key={room.sessionId}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  data-testid={`lounge-room-item-${room.sessionId}`}
                  data-active={active ? 'true' : 'false'}
                  data-room-state={room.state}
                  data-relay-active={relayActive ? 'true' : 'false'}
                  data-has-draft={hasDraft ? 'true' : undefined}
                  className={cx(css.roomItem, active && css.roomItemActive)}
                  onClick={() => onSelectRoom(room)}
                >
                  <div className={css.roomTopRow}>
                    <span className={css.roomTitle} title={displayTitle}>
                      {displayTitle}
                    </span>
                    {(hasDraft || relayActive) && (
                      <span className={css.roomTopTrailing}>
                        {hasDraft && (
                          <span
                            className={css.draftIndicator}
                            data-apsis-lounge-draft="true"
                            data-testid={`lounge-room-draft-${room.sessionId}`}
                            role="img"
                            aria-label={t('lounge.sidebar.draftIndicator')}
                            title={t('lounge.sidebar.draftIndicator')}
                          >
                            {LOUNGE_DRAFT_PENCIL_ICON}
                          </span>
                        )}
                        {relayActive && (
                          <span
                            className={css.livePulseDot}
                            aria-hidden="true"
                            data-testid={`lounge-room-live-dot-${room.sessionId}`}
                          />
                        )}
                      </span>
                    )}
                  </div>

                  <div className={css.roomMetaRow}>
                    <MemberAvatarStack members={room.members} maxVisible={3} />
                    <span className={css.memberCount}>
                      {t('lounge.sidebar.memberCount', { count: room.members.length })}
                    </span>

                    {isOpening ? (
                      <span className={css.stateTag}>{t('lounge.sidebar.openingRoom')}</span>
                    ) : phaseKey ? (
                      <span className={cx(css.stateTag, css.stateTagLive)}>{t(phaseKey)}</span>
                    ) : room.state === 'indexed' ? (
                      <span
                        className={cx(css.stateTag, css.stateTagIndexed)}
                        data-testid={`lounge-room-indexed-${room.sessionId}`}
                      >
                        {t('lounge.sidebar.badge.indexed')}
                      </span>
                    ) : null}
                  </div>
                </button>
              )
            })}
          </div>
        )}
      </nav>
    </aside>
  )
}
