import { Dices, ImagePlus, RotateCcw, Search } from 'lucide-react'
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import type { ApsisShellLocaleKey, ShellTranslate } from '../i18n.js'
import {
  parsePresetAvatarIconId,
  pickRandomPresetAvatar,
  PRESET_AVATAR_EMOJI_GROUPS,
  PRESET_AVATAR_ICONS,
  type PresetAvatarEmojiGroup,
} from './avatar-presets.js'
import css from './AvatarPickerPopover.module.css'

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

const EMOJI_GROUP_TITLE_KEYS: Readonly<Record<PresetAvatarEmojiGroup['id'], ApsisShellLocaleKey>> =
  {
    animals: 'avatarPicker.group.animals',
    nature: 'avatarPicker.group.nature',
    objects: 'avatarPicker.group.objects',
    personas: 'avatarPicker.group.personas',
  }

export interface AvatarPickerPopoverProps {
  readonly open: boolean
  readonly currentAvatar?: string | null
  readonly accentCss?: string
  readonly anchorRef?: { readonly current: HTMLElement | null }
  readonly busy?: boolean
  readonly t: ShellTranslate
  readonly onSelectPreset: (avatarValue: string) => void
  readonly onUploadClick: () => void
  readonly onClear?: () => void
  readonly onClose: () => void
  readonly 'data-testid'?: string
}

/**
 * Compact floating avatar picker popover:
 * - Icon-first top actions (upload local image, random roll, reset to initial)
 * - Two calm tabs: curated Lucide linear Icons (tinted by partner accent) + curated tasteful Emoji
 * - Closes on Escape (stopping propagation so outer overlays stay open) or outside click
 */
export function AvatarPickerPopover({
  open,
  currentAvatar,
  accentCss,
  anchorRef,
  busy = false,
  t,
  onSelectPreset,
  onUploadClick,
  onClear,
  onClose,
  'data-testid': testId,
}: AvatarPickerPopoverProps): ReactNode {
  const initialTab: 'icons' | 'emoji' =
    currentAvatar && !parsePresetAvatarIconId(currentAvatar) && !/^(?:\/|https?:\/\/|data:image\/)/i.test(currentAvatar.trim())
      ? 'emoji'
      : 'icons'

  const [tab, setTab] = useState<'icons' | 'emoji'>(initialTab)
  const [query, setQuery] = useState('')
  const [openAbove, setOpenAbove] = useState(false)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // Reset search & align initial tab + flip direction whenever opened
  useEffect(() => {
    if (!open) return
    setQuery('')
    if (
      currentAvatar &&
      !parsePresetAvatarIconId(currentAvatar) &&
      !/^(?:\/|https?:\/\/|data:image\/)/i.test(currentAvatar.trim())
    ) {
      setTab('emoji')
    } else {
      setTab('icons')
    }

    const anchorEl = anchorRef?.current
    if (anchorEl && typeof window !== 'undefined') {
      const rect = anchorEl.getBoundingClientRect()
      const spaceBelow = window.innerHeight - rect.bottom
      const spaceAbove = rect.top
      setOpenAbove(spaceBelow < 340 && spaceAbove > spaceBelow)
    } else {
      setOpenAbove(false)
    }
  }, [open, anchorRef, currentAvatar])

  // Escape & outside pointer-down dismissal
  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopImmediatePropagation?.()
        event.stopPropagation()
        onCloseRef.current()
      }
    }
    const handlePointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (!target) return
      if (popoverRef.current?.contains(target)) return
      if (anchorRef?.current?.contains(target)) return
      onCloseRef.current()
    }
    window.addEventListener('keydown', handleKeyDown, true)
    document.addEventListener('mousedown', handlePointerDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true)
      document.removeEventListener('mousedown', handlePointerDown)
    }
  }, [open, anchorRef])

  const trimmedQuery = query.trim().toLowerCase()

  const filteredEmojiGroups = useMemo(() => {
    if (!trimmedQuery) return PRESET_AVATAR_EMOJI_GROUPS
    return PRESET_AVATAR_EMOJI_GROUPS.map(group => ({
      ...group,
      items: group.items.filter(
        item =>
          item.emoji.includes(trimmedQuery) || item.keywords.toLowerCase().includes(trimmedQuery),
      ),
    })).filter(group => group.items.length > 0)
  }, [trimmedQuery])

  if (!open) return null

  const hasCustomAvatar = Boolean(currentAvatar && currentAvatar.trim().length > 0)
  const accentStyle: CSSProperties | undefined = accentCss
    ? ({ '--apsis-picker-accent': accentCss } as CSSProperties)
    : undefined

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    const raw = query.trim()
    if (!raw) return
    // If filtered emoji has a clear match, apply first match; otherwise allow pasting any custom emoji directly
    const firstMatch = filteredEmojiGroups[0]?.items[0]?.emoji
    if (firstMatch) {
      onSelectPreset(firstMatch)
      onClose()
      return
    }
    onSelectPreset(raw)
    onClose()
  }

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={t('avatarPicker.title')}
      className={cx(css.popover, openAbove && css.popoverAbove)}
      style={accentStyle}
      data-testid={testId ?? 'avatar-picker-popover'}
    >
      <div className={css.header}>
        <h4 className={css.title}>{t('avatarPicker.title')}</h4>
        <div className={css.headerActions}>
          <button
            type="button"
            className={css.iconActionBtn}
            disabled={busy}
            title={t('avatarPicker.uploadTooltip')}
            aria-label={t('avatarPicker.uploadTooltip')}
            data-testid="avatar-picker-upload"
            onClick={() => {
              onClose()
              onUploadClick()
            }}
          >
            <ImagePlus size={15} strokeWidth={1.7} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={css.iconActionBtn}
            disabled={busy}
            title={t('avatarPicker.randomTooltip')}
            aria-label={t('avatarPicker.randomTooltip')}
            data-testid="avatar-picker-random"
            onClick={() => {
              onSelectPreset(pickRandomPresetAvatar(tab, currentAvatar))
            }}
          >
            <Dices size={15} strokeWidth={1.7} aria-hidden="true" />
          </button>
          {hasCustomAvatar && onClear && (
            <button
              type="button"
              className={css.iconActionBtn}
              disabled={busy}
              title={t('avatarPicker.resetTooltip')}
              aria-label={t('avatarPicker.resetTooltip')}
              data-testid="avatar-picker-reset"
              onClick={() => {
                onClear()
                onClose()
              }}
            >
              <RotateCcw size={14} strokeWidth={1.7} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <div className={css.tabRow} role="tablist" aria-label={t('avatarPicker.title')}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'icons'}
          className={cx(css.tabBtn, tab === 'icons' && css.tabBtnActive)}
          data-testid="avatar-picker-tab-icons"
          onClick={() => setTab('icons')}
        >
          {t('avatarPicker.tabIcons')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'emoji'}
          className={cx(css.tabBtn, tab === 'emoji' && css.tabBtnActive)}
          data-testid="avatar-picker-tab-emoji"
          onClick={() => setTab('emoji')}
        >
          {t('avatarPicker.tabEmoji')}
        </button>
      </div>

      {tab === 'icons' ? (
        <div className={css.scrollBody}>
          <div className={css.grid} data-testid="avatar-picker-icons-grid">
            {PRESET_AVATAR_ICONS.map(item => {
              const IconComp = item.component
              const active = currentAvatar?.trim() === item.value
              return (
                <button
                  key={item.id}
                  type="button"
                  className={cx(css.cellBtn, active && css.cellBtnActive)}
                  disabled={busy}
                  title={`${item.labelZh} · ${item.labelEn}`}
                  aria-label={item.labelZh}
                  aria-pressed={active}
                  data-testid={`avatar-preset-icon-${item.id}`}
                  onClick={() => {
                    onSelectPreset(item.value)
                    onClose()
                  }}
                >
                  <IconComp size={18} strokeWidth={1.65} aria-hidden="true" />
                </button>
              )
            })}
          </div>
        </div>
      ) : (
        <>
          <div className={css.filterWrap}>
            <span className={css.filterIcon} aria-hidden="true">
              <Search size={13} strokeWidth={1.75} />
            </span>
            <input
              type="text"
              className={css.filterField}
              value={query}
              placeholder={t('avatarPicker.searchPlaceholder')}
              aria-label={t('avatarPicker.searchPlaceholder')}
              data-testid="avatar-picker-emoji-search"
              onChange={e => setQuery(e.target.value)}
              onKeyDown={handleSearchKeyDown}
            />
          </div>
          <div className={css.scrollBody} data-testid="avatar-picker-emoji-grid">
            {filteredEmojiGroups.length === 0 ? (
              <p className={css.emptyHint}>{t('avatarPicker.emojiCustomHint')}</p>
            ) : (
              filteredEmojiGroups.map(group => (
                <div key={group.id} className={css.groupBlock}>
                  <span className={css.groupTitle}>{t(EMOJI_GROUP_TITLE_KEYS[group.id])}</span>
                  <div className={css.grid}>
                    {group.items.map(item => {
                      const active = currentAvatar?.trim() === item.emoji
                      return (
                        <button
                          key={item.emoji}
                          type="button"
                          className={cx(css.cellBtn, active && css.cellBtnActive)}
                          disabled={busy}
                          aria-pressed={active}
                          data-testid={`avatar-preset-emoji-${item.emoji}`}
                          onClick={() => {
                            onSelectPreset(item.emoji)
                            onClose()
                          }}
                        >
                          {item.emoji}
                        </button>
                      )
                    })}
                  </div>
                </div>
              ))
            )}
          </div>
        </>
      )}
    </div>
  )
}
