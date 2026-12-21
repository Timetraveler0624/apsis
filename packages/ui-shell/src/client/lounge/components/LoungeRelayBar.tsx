import type { CSSProperties, ReactNode } from 'react'
import { ApsisThinkingOrb } from '../../fx/ApsisThinkingOrb.js'
import type { ApsisOrbState } from '../../fx/stage.js'
import type { ShellTranslate } from '../../i18n.js'
import {
  isRoomRelayActive,
  type LoungeMember,
  type LoungeRoomSummary,
} from '../types.js'
import { LoungeAvatarBadge, sanitizeSpeakerAccent } from './LoungeShared.js'
import css from './LoungeRelayBar.module.css'

export interface LoungeRelayBarProps {
  readonly room: LoungeRoomSummary
  readonly availableProfiles: readonly LoungeMember[]
  readonly t: ShellTranslate
}

function findMemberById(
  agentId: string | null,
  room: LoungeRoomSummary,
  availableProfiles: readonly LoungeMember[],
): LoungeMember | undefined {
  if (!agentId) return undefined
  return (
    room.members.find(member => member.agentId === agentId) ??
    availableProfiles.find(profile => profile.agentId === agentId)
  )
}

/**
 * Live relay status strip seated directly above the composer.
 * Renders NOTHING when idle (zero noise).
 * Enforces the §3/§5 single-protagonist FX mutex: mounts `ApsisThinkingOrb` ONLY
 * during `recalling` / `thinking` / `compacting`, and hides it during `speaking`
 * so `ApsisBorderBeam` owns the spotlight exclusively while streaming text.
 */
export function LoungeRelayBar({
  room,
  availableProfiles,
  t,
}: LoungeRelayBarProps): ReactNode {
  const { relay } = room
  if (!isRoomRelayActive(relay)) {
    return null
  }

  const activeSpeaker = findMemberById(relay.thinkingAgentId, room, availableProfiles)
  const speakerName =
    relay.activeSpeakerName ?? activeSpeaker?.displayName ?? relay.thinkingAgentId ?? ''

  const showOrb =
    relay.phase === 'recalling' ||
    relay.phase === 'thinking' ||
    relay.phase === 'compacting'
  const orbState: ApsisOrbState =
    relay.phase === 'recalling'
      ? 'searching'
      : relay.phase === 'compacting'
        ? 'solving'
        : 'working'

  const statusText = (() => {
    switch (relay.phase) {
      case 'recalling':
        return t('lounge.status.recalling', { name: speakerName })
      case 'thinking':
        return t('lounge.status.thinking', { name: speakerName })
      case 'speaking':
        return t('lounge.status.speaking', { name: speakerName })
      case 'compacting':
        return t('lounge.status.compacting')
      case 'idle':
        return speakerName
          ? t('lounge.status.thinking', { name: speakerName })
          : t('lounge.status.idle')
    }
  })()

  const queuedMembers = relay.queuedAgentIds.map(agentId => {
    const member = findMemberById(agentId, room, availableProfiles)
    return {
      agentId,
      displayName: member?.displayName ?? agentId,
      accentColor: sanitizeSpeakerAccent(member?.accentColor),
    }
  })

  const queuedNamesLabel = queuedMembers.map(item => item.displayName).join(', ')

  return (
    <div
      className={css.barWrap}
      role="status"
      aria-live="polite"
      data-apsis-lounge-relay-bar="true"
      data-relay-phase={relay.phase}
      data-orb-active={showOrb ? 'true' : 'false'}
      data-testid="lounge-relay-bar"
    >
      <div className={css.activeGroup}>
        {showOrb && (
          <ApsisThinkingOrb
            active
            state={orbState}
            palette="warm-white"
            size={22}
            aria-label={statusText}
          />
        )}

        {relay.phase !== 'compacting' && (activeSpeaker || relay.thinkingAgentId) && (
          <LoungeAvatarBadge
            displayName={speakerName}
            avatar={activeSpeaker?.avatar}
            accentColor={activeSpeaker?.accentColor}
          />
        )}

        <span className={css.statusText} data-testid="lounge-relay-status-text">
          {statusText}
        </span>
      </div>

      <div className={css.trailingGroup}>
        {queuedMembers.length > 0 && (
          <div
            className={css.queueGroup}
            aria-label={t('lounge.status.queued', { names: queuedNamesLabel })}
            data-testid="lounge-relay-queued"
          >
            <span className={css.queueLabel}>
              {t('lounge.status.queuedLabel')}
            </span>
            {queuedMembers.map(item => {
              const dotStyle: CSSProperties | undefined = item.accentColor
                ? ({ '--apsis-speaker-accent': item.accentColor } as CSSProperties)
                : undefined
              return (
                <span key={item.agentId} className={css.queueChip}>
                  <span className={css.queueDot} style={dotStyle} aria-hidden="true" />
                  <span>{item.displayName}</span>
                </span>
              )
            })}
          </div>
        )}

        <span
          className={css.hopsBadge}
          data-testid="lounge-relay-hops"
          title={t('lounge.header.hopsTooltip', {
            remaining: relay.remainingRelayHops,
            max: room.maxRelayHops,
          })}
        >
          {t('lounge.header.hopsBadge', {
            remaining: relay.remainingRelayHops,
            max: room.maxRelayHops,
          })}
        </span>
      </div>
    </div>
  )
}
