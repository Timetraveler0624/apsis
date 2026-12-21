import { useState, type CSSProperties, type ReactNode } from 'react'
import type { ShellTranslate } from '../../i18n.js'
import { renderNonImageAvatarGlyph } from '../../shared/avatar-presets.js'
import type { LoungeMember } from '../types.js'
import { cx, getLoungeAvatarInitial, sanitizeSpeakerAccent } from './LoungeShared.js'
import css from './LoungeMemberStrip.module.css'

export interface LoungeMemberStripProps {
  readonly members: readonly LoungeMember[]
  readonly activeSpeakerAgentId?: string | null
  readonly disabled?: boolean
  readonly onMentionMember: (member: LoungeMember) => void
  readonly t: ShellTranslate
}

function isImageAvatarUrl(avatar: string | undefined): boolean {
  if (!avatar) return false
  const trimmed = avatar.trim()
  return (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('data:image/') ||
    trimmed.startsWith('/')
  )
}

/**
 * Vertical left-edge member avatar rail inside the Lounge Focus stage.
 * Reuses the Home Window-Sill `0fr -> 1fr` spring circle-to-capsule hover expansion;
 * clicking any member pill inserts `@DisplayName ` (or unambiguous `@agentId `) into the composer.
 */
export function LoungeMemberStrip({
  members,
  activeSpeakerAgentId = null,
  disabled = false,
  onMentionMember,
  t,
}: LoungeMemberStripProps): ReactNode {
  const [failedSrcByAgent, setFailedSrcByAgent] = useState<Readonly<Record<string, string>>>({})

  if (members.length === 0) return null

  return (
    <aside
      className={css.strip}
      aria-label={t('lounge.memberStrip.label')}
      data-apsis-lounge-member-strip="true"
      data-testid="lounge-member-strip"
    >
      <div className={css.list}>
        {members.map(member => {
          const isSpeaking = Boolean(
            activeSpeakerAgentId && activeSpeakerAgentId === member.agentId,
          )
          const accent = sanitizeSpeakerAccent(member.accentColor)
          const pillStyle: CSSProperties | undefined = accent
            ? ({ '--apsis-member-accent': accent } as CSSProperties)
            : undefined
          const label = t('lounge.memberStrip.clickToMention', { name: member.displayName })
          const trimmedAvatar = member.avatar?.trim() ?? ''
          const showImage =
            isImageAvatarUrl(trimmedAvatar) && failedSrcByAgent[member.agentId] !== trimmedAvatar
          const fallbackGlyph = trimmedAvatar
            ? renderNonImageAvatarGlyph(member.displayName, trimmedAvatar, { iconSize: '56%' })
            : getLoungeAvatarInitial(member.displayName)

          return (
            <div
              key={member.agentId}
              className={cx(css.item, isSpeaking && css.itemSpeaking)}
              data-speaking={isSpeaking ? 'true' : 'false'}
              style={pillStyle}
            >
              <button
                type="button"
                className={css.pillBtn}
                disabled={disabled}
                aria-label={label}
                title={label}
                data-testid={`lounge-member-strip-${member.agentId}`}
                onClick={() => onMentionMember(member)}
              >
                <span className={css.avatarWrap} aria-hidden="true">
                  <span className={css.avatarCircle}>
                    {showImage ? (
                      <img
                        src={trimmedAvatar}
                        alt=""
                        draggable={false}
                        className={css.avatarImg}
                        onError={() =>
                          setFailedSrcByAgent(prev =>
                            prev[member.agentId] === trimmedAvatar
                              ? prev
                              : { ...prev, [member.agentId]: trimmedAvatar },
                          )
                        }
                      />
                    ) : (
                      <span className={css.avatarText}>{fallbackGlyph}</span>
                    )}
                  </span>
                  {isSpeaking && <span className={css.speakingDot} />}
                </span>

                <span className={css.nameDrawer}>
                  <span className={css.nameInner}>
                    <span className={css.memberName}>{member.displayName}</span>
                  </span>
                </span>
              </button>
            </div>
          )
        })}
      </div>
    </aside>
  )
}
