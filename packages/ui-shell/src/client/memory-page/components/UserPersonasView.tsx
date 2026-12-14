import {
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
} from 'react'
import type { ShellTranslate } from '../../i18n.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsEmptyState,
  SettingsInput,
  SettingsRow,
  SettingsSectionHeader,
} from '../../settings/components/SettingsControls.js'
import { AvatarPickerPopover } from '../../shared/AvatarPickerPopover.js'
import { FieldHelpTip } from '../../shared/FieldHelpTip.js'
import {
  AVATAR_ACCEPT_ATTRIBUTE,
  AvatarProcessingError,
  prepareAvatarUploadPayload,
  type PreparedAvatarPayload,
} from '../avatar-utils.js'
import {
  isValidAgentSlug,
  type ApsisMemoryPageAdapter,
  type ApsisUserPersonaRecordLike,
} from '../types.js'
import {
  AgentAvatarBadge,
  formatErrorMessage,
  MemoryConfirmModal,
  MemoryTextarea,
  useMemoryPageState,
} from './MemoryPageShared.js'
import css from './UserPersonasView.module.css'

const MAX_DISPLAY_NAME_LENGTH = 80
const MAX_BIO_LENGTH = 1000
const TRANSIENT_NOTICE_DISMISS_MS = 3500

export interface UserPersonasViewProps {
  readonly adapter: ApsisMemoryPageAdapter
  readonly t: ShellTranslate
  readonly onDirtyChange?: (dirty: boolean) => void
}

interface EditFormBaseline {
  readonly displayName: string
  readonly bio: string
  readonly avatar: string | undefined
}

type FormMode =
  | { readonly kind: 'create' }
  | {
      readonly kind: 'edit'
      readonly personaId: string
      readonly initial: EditFormBaseline
    }

interface NoticeState {
  readonly tone: 'info' | 'warn' | 'danger' | 'success'
  readonly message: string
}

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

function mapAvatarError(err: unknown, t: ShellTranslate): string {
  if (err instanceof AvatarProcessingError) {
    if (err.code === 'unsupported_type') {
      return t('agentProfile.field.avatarErrorType')
    }
    if (err.code === 'file_too_large' || err.code === 'output_too_large') {
      return t('agentProfile.field.avatarErrorSize')
    }
    return t('agentProfile.field.avatarErrorProcess')
  }
  return formatErrorMessage(err)
}

export function UserPersonasView({
  adapter,
  t,
  onDirtyChange,
}: UserPersonasViewProps): ReactNode {
  const state = useMemoryPageState(adapter)
  const { profilesAvailable, userPersonas, activeUserPersonaId } = state

  const [formMode, setFormMode] = useState<FormMode | null>(null)
  const [displayName, setDisplayName] = useState('')
  const [slug, setSlug] = useState('')
  const [bio, setBio] = useState('')
  const [setDefaultOnCreate, setSetDefaultOnCreate] = useState(true)
  const [existingAvatar, setExistingAvatar] = useState<string | undefined>(undefined)
  const [preparedAvatar, setPreparedAvatar] = useState<PreparedAvatarPayload | null>(null)
  const [presetAvatar, setPresetAvatar] = useState<string | null>(null)
  const [avatarCleared, setAvatarCleared] = useState(false)
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false)
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [avatarError, setAvatarError] = useState<string | null>(null)
  const [avatarDeferredWarning, setAvatarDeferredWarning] = useState<string | null>(null)
  const [nameTouched, setNameTouched] = useState(false)

  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [notice, setNotice] = useState<NoticeState | null>(null)
  const [busyPersonaId, setBusyPersonaId] = useState<string | null>(null)
  const [clearingDefault, setClearingDefault] = useState(false)

  // Delete confirmation modal
  const [deleteTarget, setDeleteTarget] = useState<ApsisUserPersonaRecordLike | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const formSessionRef = useRef(0)
  const avatarDecodeSeqRef = useRef(0)
  const avatarInputRef = useRef<HTMLInputElement | null>(null)
  const avatarAnchorRef = useRef<HTMLDivElement | null>(null)

  const displayNameId = useId()
  const slugId = useId()
  const bioId = useId()

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      formSessionRef.current += 1
      avatarDecodeSeqRef.current += 1
    }
  }, [])

  // Auto-dismiss transient success/info notices; keep warn/danger persistent
  useEffect(() => {
    if (!notice || (notice.tone !== 'success' && notice.tone !== 'info')) return
    const timer = setTimeout(() => {
      setNotice(prev => (prev === notice ? null : prev))
    }, TRANSIENT_NOTICE_DISMISS_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [notice])

  const resetFormState = (): void => {
    setDisplayName('')
    setSlug('')
    setBio('')
    setExistingAvatar(undefined)
    setPreparedAvatar(null)
    setPresetAvatar(null)
    setAvatarCleared(false)
    setAvatarPickerOpen(false)
    setAvatarBusy(false)
    setAvatarError(null)
    setAvatarDeferredWarning(null)
    setNameTouched(false)
    setSubmitting(false)
    setFormError(null)
  }

  // Close edit form cleanly if the edited persona disappears externally
  useEffect(() => {
    if (formMode?.kind !== 'edit') return
    if (!userPersonas.some(p => p.personaId === formMode.personaId)) {
      formSessionRef.current += 1
      avatarDecodeSeqRef.current += 1
      resetFormState()
      setFormMode(null)
    }
  }, [formMode, userPersonas])

  const openCreateForm = (): void => {
    formSessionRef.current += 1
    avatarDecodeSeqRef.current += 1
    resetFormState()
    setSetDefaultOnCreate(userPersonas.length === 0)
    setFormMode({ kind: 'create' })
  }

  const openEditForm = (persona: ApsisUserPersonaRecordLike): void => {
    formSessionRef.current += 1
    avatarDecodeSeqRef.current += 1
    resetFormState()
    setDisplayName(persona.displayName)
    setSlug(persona.personaId)
    setBio(persona.bio ?? '')
    setExistingAvatar(persona.avatar)
    setFormMode({
      kind: 'edit',
      personaId: persona.personaId,
      initial: {
        displayName: persona.displayName.trim(),
        bio: (persona.bio ?? '').trim(),
        avatar: persona.avatar,
      },
    })
  }

  const closeForm = (): void => {
    formSessionRef.current += 1
    avatarDecodeSeqRef.current += 1
    resetFormState()
    setFormMode(null)
  }

  const handleAvatarFileChange = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    const session = formSessionRef.current
    const decodeSeq = ++avatarDecodeSeqRef.current
    const isCurrentDecode = (): boolean =>
      mountedRef.current &&
      formSessionRef.current === session &&
      avatarDecodeSeqRef.current === decodeSeq

    setAvatarError(null)
    setAvatarDeferredWarning(null)
    setAvatarBusy(true)
    try {
      const prepared = await prepareAvatarUploadPayload(file)
      if (!isCurrentDecode()) return
      setPreparedAvatar(prepared)
      setPresetAvatar(null)
      setAvatarCleared(false)
    } catch (err) {
      if (isCurrentDecode()) {
        setAvatarError(mapAvatarError(err, t))
      }
    } finally {
      if (isCurrentDecode()) {
        setAvatarBusy(false)
      }
    }
  }

  const trimmedName = displayName.trim()
  const trimmedSlug = slug.trim()
  const trimmedBioValue = bio.trim()
  const isNameValid = trimmedName.length >= 1 && trimmedName.length <= MAX_DISPLAY_NAME_LENGTH
  const isSlugValid =
    formMode?.kind !== 'create' || trimmedSlug.length === 0 || isValidAgentSlug(trimmedSlug)
  const isBioValid = bio.length <= MAX_BIO_LENGTH
  const hasPresetAvatarChange =
    presetAvatar !== null &&
    presetAvatar !== (formMode?.kind === 'edit' ? formMode.initial.avatar : undefined)
  const isEditDirty =
    formMode?.kind === 'edit' &&
    (trimmedName !== formMode.initial.displayName ||
      trimmedBioValue !== formMode.initial.bio ||
      preparedAvatar !== null ||
      hasPresetAvatarChange ||
      (avatarCleared && formMode.initial.avatar !== undefined))
  const isCreateDirty =
    formMode?.kind === 'create' &&
    (trimmedName.length > 0 ||
      trimmedSlug.length > 0 ||
      trimmedBioValue.length > 0 ||
      preparedAvatar !== null ||
      presetAvatar !== null)
  const isFormDirty = isEditDirty || isCreateDirty

  useEffect(() => {
    onDirtyChange?.(isFormDirty)
    return () => {
      onDirtyChange?.(false)
    }
  }, [isFormDirty, onDirtyChange])

  const canSubmit =
    profilesAvailable &&
    isNameValid &&
    isSlugValid &&
    isBioValid &&
    (formMode?.kind !== 'edit' || isEditDirty) &&
    !submitting &&
    !avatarBusy

  const previewAvatarSrc = preparedAvatar
    ? preparedAvatar.dataUrl
    : presetAvatar !== null
      ? presetAvatar
      : avatarCleared
        ? undefined
        : existingAvatar

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    setNameTouched(true)
    if (!formMode || !canSubmit) return

    const session = formSessionRef.current
    const isStale = (): boolean => !mountedRef.current || formSessionRef.current !== session

    setSubmitting(true)
    setFormError(null)
    setAvatarDeferredWarning(null)
    setNotice(null)

    const trimmedBio = bio.trim()
    const avatarToUpload = preparedAvatar

    try {
      if (formMode.kind === 'create') {
        const created = await adapter.profiles.createUserPersona({
          displayName: trimmedName,
          ...(trimmedBio ? { bio: trimmedBio } : {}),
          ...(trimmedSlug ? { personaId: trimmedSlug } : {}),
          ...(presetAvatar && !avatarToUpload ? { avatar: presetAvatar } : {}),
        })
        if (isStale()) return

        // Complete committed create side effects (set default + avatar upload) even if user switches form cards mid-flight;
        // only gate UI state mutations with isStale() so another open form is never clobbered.
        let defaultFailed = false
        if (setDefaultOnCreate) {
          try {
            await adapter.profiles.setActiveUserPersona(created.personaId)
          } catch {
            defaultFailed = true
          }
        }

        if (avatarToUpload) {
          try {
            await adapter.profiles.uploadUserAvatar({
              personaId: created.personaId,
              mimeType: avatarToUpload.mimeType,
              dataBase64: avatarToUpload.dataBase64,
            })
            if (isStale()) return
            closeForm()
            setNotice(
              defaultFailed
                ? { tone: 'warn', message: t('memoryPage.identities.defaultDeferredError') }
                : { tone: 'success', message: t('memoryPage.identities.created') },
            )
          } catch (uploadErr) {
            if (isStale()) return
            const detail = mapAvatarError(uploadErr, t)
            // Persona succeeded; transition form to edit mode so user can immediately retry avatar upload
            setFormMode({
              kind: 'edit',
              personaId: created.personaId,
              initial: {
                displayName: created.displayName.trim(),
                bio: (created.bio ?? '').trim(),
                avatar: created.avatar,
              },
            })
            setDisplayName(created.displayName)
            setSlug(created.personaId)
            setBio(created.bio ?? '')
            setExistingAvatar(created.avatar)
            setAvatarCleared(false)
            setAvatarDeferredWarning(
              `${t('memoryPage.identities.avatarDeferredError')} (${detail})`,
            )
            if (defaultFailed) {
              setNotice({ tone: 'warn', message: t('memoryPage.identities.defaultDeferredError') })
            }
          }
        } else {
          if (isStale()) return
          closeForm()
          setNotice(
            defaultFailed
              ? { tone: 'warn', message: t('memoryPage.identities.defaultDeferredError') }
              : { tone: 'success', message: t('memoryPage.identities.created') },
          )
        }
      } else {
        const targetId = formMode.personaId
        const patch: {
          displayName?: string
          bio?: string
          avatar?: string | null
        } = {}
        if (trimmedName !== formMode.initial.displayName) {
          patch.displayName = trimmedName
        }
        if (trimmedBio !== formMode.initial.bio) {
          patch.bio = trimmedBio
        }
        if (!avatarToUpload) {
          if (presetAvatar !== null && presetAvatar !== formMode.initial.avatar) {
            patch.avatar = presetAvatar
          } else if (avatarCleared && formMode.initial.avatar !== undefined) {
            patch.avatar = null
          }
        }

        let updated: ApsisUserPersonaRecordLike | null = null
        if (Object.keys(patch).length > 0) {
          updated = await adapter.profiles.updateUserPersona(targetId, patch)
          if (isStale()) return
        }

        if (avatarToUpload) {
          try {
            await adapter.profiles.uploadUserAvatar({
              personaId: targetId,
              mimeType: avatarToUpload.mimeType,
              dataBase64: avatarToUpload.dataBase64,
            })
            if (isStale()) return
            closeForm()
            setNotice({ tone: 'success', message: t('memoryPage.identities.saved') })
          } catch (uploadErr) {
            if (isStale()) return
            if (updated) {
              setFormMode({
                kind: 'edit',
                personaId: targetId,
                initial: {
                  displayName: updated.displayName.trim(),
                  bio: (updated.bio ?? '').trim(),
                  avatar: updated.avatar,
                },
              })
              setExistingAvatar(updated.avatar)
              setPresetAvatar(null)
              setAvatarCleared(false)
            }
            setAvatarError(mapAvatarError(uploadErr, t))
          }
        } else {
          closeForm()
          if (updated) {
            setNotice({ tone: 'success', message: t('memoryPage.identities.saved') })
          }
        }
      }
    } catch (err) {
      if (!isStale()) {
        setFormError(formatErrorMessage(err))
      }
    } finally {
      if (!isStale()) {
        setSubmitting(false)
      }
    }
  }

  const handleSetDefault = async (personaId: string): Promise<void> => {
    if (busyPersonaId !== null || clearingDefault) return
    setBusyPersonaId(personaId)
    setNotice(null)
    try {
      await adapter.profiles.setActiveUserPersona(personaId)
    } catch (err) {
      if (mountedRef.current) {
        setNotice({ tone: 'danger', message: formatErrorMessage(err) })
      }
    } finally {
      if (mountedRef.current) {
        setBusyPersonaId(null)
      }
    }
  }

  const handleClearDefault = async (): Promise<void> => {
    if (clearingDefault || busyPersonaId !== null) return
    setClearingDefault(true)
    setNotice(null)
    try {
      await adapter.profiles.setActiveUserPersona(null)
    } catch (err) {
      if (mountedRef.current) {
        setNotice({ tone: 'danger', message: formatErrorMessage(err) })
      }
    } finally {
      if (mountedRef.current) {
        setClearingDefault(false)
      }
    }
  }

  const handleConfirmDelete = async (): Promise<void> => {
    if (!deleteTarget || deleteBusy) return
    setDeleteBusy(true)
    setDeleteError(null)
    try {
      await adapter.profiles.deleteUserPersona(deleteTarget.personaId)
      if (!mountedRef.current) return
      if (formMode?.kind === 'edit' && formMode.personaId === deleteTarget.personaId) {
        closeForm()
      }
      setDeleteTarget(null)
      setNotice({ tone: 'success', message: t('memoryPage.identities.deleted') })
    } catch (err) {
      if (mountedRef.current) {
        setDeleteError(formatErrorMessage(err))
      }
    } finally {
      if (mountedRef.current) {
        setDeleteBusy(false)
      }
    }
  }

  if (!profilesAvailable) {
    return (
      <div className={css.root} data-testid="user-personas-view">
        <SettingsSectionHeader
          title={t('memoryPage.identities.title')}
          subtitle={t('memoryPage.identities.subtitle')}
        />
        <SettingsEmptyState message={t('memoryPage.identities.unavailable')} />
      </div>
    )
  }

  return (
    <div className={css.root} data-testid="user-personas-view">
      <SettingsSectionHeader
        title={t('memoryPage.identities.title')}
        subtitle={t('memoryPage.identities.subtitle')}
        actions={
          !formMode && userPersonas.length > 0 ? (
            <SettingsButton
              size="sm"
              variant="primary"
              disabled={submitting}
              data-testid="user-persona-create-btn"
              onClick={openCreateForm}
            >
              {t('memoryPage.identities.create')}
            </SettingsButton>
          ) : undefined
        }
      />

      {notice && (
        <SettingsBanner
          tone={notice.tone}
          data-testid="user-personas-notice"
          action={
            <SettingsButton
              size="sm"
              variant="ghost"
              data-testid="user-personas-notice-dismiss"
              onClick={() => setNotice(null)}
            >
              {t('memoryPage.memories.dismissNotice')}
            </SettingsButton>
          }
        >
          {notice.message}
        </SettingsBanner>
      )}

      {/* Inline Create / Edit Form */}
      {formMode && (
        <SettingsCard
          title={
            formMode.kind === 'create'
              ? t('memoryPage.identities.create')
              : t('memoryPage.identities.editTitle', { name: formMode.initial.displayName })
          }
          data-testid="user-persona-form-card"
        >
          {avatarDeferredWarning && (
            <SettingsBanner tone="warn" data-testid="user-persona-avatar-deferred-error">
              {avatarDeferredWarning}
            </SettingsBanner>
          )}

          {formError && (
            <SettingsBanner tone="danger" data-testid="user-persona-form-error">
              {formError}
            </SettingsBanner>
          )}

          <form
            className={css.form}
            data-testid="user-persona-form"
            onSubmit={e => void handleSubmit(e)}
            noValidate
          >
            {/* Avatar Picker */}
            <div className={css.avatarRow}>
              <div className={css.avatarAnchor} ref={avatarAnchorRef}>
                <input
                  ref={avatarInputRef}
                  type="file"
                  accept={AVATAR_ACCEPT_ATTRIBUTE}
                  className={css.hiddenFileInput}
                  data-testid="user-persona-avatar-input"
                  onChange={e => void handleAvatarFileChange(e)}
                />
                <button
                  type="button"
                  className={css.avatarTriggerBtn}
                  disabled={submitting || avatarBusy}
                  aria-expanded={avatarPickerOpen}
                  aria-haspopup="dialog"
                  title={t('avatarPicker.title')}
                  aria-label={t('avatarPicker.title')}
                  data-testid="user-persona-avatar-upload"
                  onClick={() => setAvatarPickerOpen(prev => !prev)}
                >
                  <AgentAvatarBadge
                    displayName={trimmedName || trimmedSlug || 'U'}
                    avatar={previewAvatarSrc}
                    size="lg"
                  />
                </button>
                <AvatarPickerPopover
                  open={avatarPickerOpen}
                  currentAvatar={previewAvatarSrc}
                  anchorRef={avatarAnchorRef}
                  busy={submitting || avatarBusy}
                  t={t}
                  data-testid="user-persona-avatar-popover"
                  onSelectPreset={val => {
                    setPreparedAvatar(null)
                    setPresetAvatar(val)
                    setAvatarCleared(false)
                    setAvatarError(null)
                  }}
                  onUploadClick={() => {
                    avatarInputRef.current?.click()
                  }}
                  onClear={
                    previewAvatarSrc
                      ? () => {
                          setPreparedAvatar(null)
                          setPresetAvatar(null)
                          setAvatarCleared(true)
                          setAvatarError(null)
                        }
                      : undefined
                  }
                  onClose={() => setAvatarPickerOpen(false)}
                />
              </div>
              {avatarError && (
                <div className={css.avatarMeta}>
                  <p
                    className={css.fieldError}
                    role="alert"
                    data-testid="user-persona-avatar-error"
                  >
                    {avatarError}
                  </p>
                </div>
              )}
            </div>

            <SettingsRow
              label={t('memoryPage.identities.name')}
              htmlFor={displayNameId}
              stacked
              control={
                <div className={css.fieldStack}>
                  <SettingsInput
                    id={displayNameId}
                    required
                    maxLength={MAX_DISPLAY_NAME_LENGTH}
                    value={displayName}
                    disabled={submitting}
                    placeholder={t('memoryPage.identities.namePlaceholder')}
                    data-testid="user-persona-name-input"
                    onChange={e => {
                      setNameTouched(true)
                      setDisplayName(e.target.value)
                    }}
                  />
                  {nameTouched && !trimmedName && (
                    <p
                      className={css.fieldError}
                      role="alert"
                      data-testid="user-persona-name-error"
                    >
                      {t('memoryPage.identities.nameRequired')}
                    </p>
                  )}
                  <div className={css.counterLine}>
                    {`${String(displayName.length)} / ${String(MAX_DISPLAY_NAME_LENGTH)}`}
                  </div>
                </div>
              }
            />

            {formMode.kind === 'create' && (
              <SettingsRow
                label={
                  <span className={css.labelWithHelp}>
                    <span>{t('memoryPage.identities.slug')}</span>
                    <FieldHelpTip
                      text={t('agentProfile.field.agentIdImmutableHint')}
                      data-testid="user-persona-slug-help"
                    />
                  </span>
                }
                htmlFor={slugId}
                stacked
                control={
                  <div className={css.fieldStack}>
                    <SettingsInput
                      id={slugId}
                      mono
                      maxLength={48}
                      value={slug}
                      disabled={submitting}
                      placeholder={t('memoryPage.identities.slugPlaceholder')}
                      data-testid="user-persona-slug-input"
                      onChange={e => setSlug(e.target.value.toLowerCase())}
                    />
                    {trimmedSlug.length > 0 && !isSlugValid && (
                      <p
                        className={css.fieldError}
                        role="alert"
                        data-testid="user-persona-slug-error"
                      >
                        {t('agentProfile.field.agentIdInvalid')}
                      </p>
                    )}
                  </div>
                }
              />
            )}

            <SettingsRow
              label={t('memoryPage.identities.bio')}
              htmlFor={bioId}
              stacked
              control={
                <div className={css.fieldStack}>
                  <MemoryTextarea
                    id={bioId}
                    rows={3}
                    maxLength={MAX_BIO_LENGTH}
                    value={bio}
                    disabled={submitting}
                    placeholder={t('memoryPage.identities.bioPlaceholder')}
                    data-testid="user-persona-bio-input"
                    onChange={e => setBio(e.target.value)}
                  />
                  <div className={css.counterLine}>
                    {`${String(bio.length)} / ${String(MAX_BIO_LENGTH)}`}
                  </div>
                </div>
              }
            />

            {formMode.kind === 'create' && (
              <label className={css.checkboxLabel}>
                <input
                  type="checkbox"
                  className={css.checkbox}
                  checked={setDefaultOnCreate}
                  disabled={submitting}
                  data-testid="user-persona-default-on-create"
                  onChange={e => setSetDefaultOnCreate(e.target.checked)}
                />
                <span>{t('memoryPage.identities.setDefaultOnCreate')}</span>
              </label>
            )}

            <div className={css.formFooter}>
              <SettingsButton
                size="sm"
                variant="ghost"
                disabled={submitting}
                data-testid="user-persona-form-cancel"
                onClick={closeForm}
              >
                {t('memoryPage.identities.cancel')}
              </SettingsButton>
              <SettingsButton
                type="submit"
                size="sm"
                variant={canSubmit ? 'primary' : 'default'}
                disabled={!canSubmit}
                data-testid="user-persona-form-submit"
              >
                {submitting
                  ? t('memoryPage.identities.saving')
                  : t('memoryPage.identities.save')}
              </SettingsButton>
            </div>
          </form>
        </SettingsCard>
      )}

      {/* Saved User Personas List */}
      {userPersonas.length === 0 ? (
        !formMode && (
          <div className={css.emptyCard} data-testid="user-personas-empty">
            <h3 className={css.emptyTitle}>{t('memoryPage.identities.emptyTitle')}</h3>
            <p className={css.emptyDesc}>{t('memoryPage.identities.empty')}</p>
            <SettingsButton
              size="sm"
              variant="primary"
              data-testid="user-persona-empty-create-btn"
              onClick={openCreateForm}
            >
              {t('memoryPage.identities.create')}
            </SettingsButton>
          </div>
        )
      ) : (
        <div className={css.personaList} data-testid="user-personas-list">
          {userPersonas
            .filter(persona => !(formMode?.kind === 'edit' && formMode.personaId === persona.personaId))
            .map(persona => {
            const isActive = persona.personaId === activeUserPersonaId
            const isBusy = busyPersonaId === persona.personaId

            return (
              <article
                key={persona.personaId}
                className={cx(css.personaCard, isActive && css.personaCardActive)}
                data-testid={`user-persona-card-${persona.personaId}`}
                data-active={isActive ? 'true' : 'false'}
              >
                <div className={css.personaIdentity}>
                  <AgentAvatarBadge
                    displayName={persona.displayName}
                    avatar={persona.avatar}
                    size="md"
                  />
                  <div className={css.personaMeta}>
                    <div className={css.personaTitleRow}>
                      <h3 className={css.personaName}>{persona.displayName}</h3>
                      <code className={css.personaSlug}>{persona.personaId}</code>
                      {isActive && (
                        <SettingsBadge tone="neutral">
                          {t('memoryPage.identities.defaultBadge')}
                        </SettingsBadge>
                      )}
                    </div>
                    {persona.bio.trim() && <p className={css.personaBio}>{persona.bio.trim()}</p>}
                  </div>
                </div>

                <div className={css.personaActions}>
                  {isActive ? (
                    <SettingsButton
                      size="sm"
                      variant="ghost"
                      disabled={clearingDefault || busyPersonaId !== null}
                      data-testid="user-persona-clear-default-btn"
                      onClick={() => void handleClearDefault()}
                    >
                      {t('memoryPage.identities.clearDefault')}
                    </SettingsButton>
                  ) : (
                    <SettingsButton
                      size="sm"
                      variant="default"
                      disabled={isBusy || clearingDefault}
                      data-testid={`user-persona-set-default-${persona.personaId}`}
                      onClick={() => void handleSetDefault(persona.personaId)}
                    >
                      {t('memoryPage.identities.setDefault')}
                    </SettingsButton>
                  )}
                  <SettingsButton
                    size="sm"
                    variant="ghost"
                    disabled={isBusy}
                    data-testid={`user-persona-edit-${persona.personaId}`}
                    onClick={() => openEditForm(persona)}
                  >
                    {t('memoryPage.identities.edit')}
                  </SettingsButton>
                  <SettingsButton
                    size="sm"
                    variant="ghost"
                    disabled={isBusy}
                    data-testid={`user-persona-delete-${persona.personaId}`}
                    onClick={() => {
                      setDeleteTarget(persona)
                      setDeleteError(null)
                    }}
                  >
                    {t('memoryPage.identities.delete')}
                  </SettingsButton>
                </div>
              </article>
            )
          })}
        </div>
      )}

      {/* Delete Confirmation Modal */}
      <MemoryConfirmModal
        open={deleteTarget !== null}
        title={
          deleteTarget
            ? t('memoryPage.identities.deleteTitle', { name: deleteTarget.displayName })
            : ''
        }
        description={t('memoryPage.identities.deleteConfirm')}
        confirmLabel={t('memoryPage.identities.delete')}
        cancelLabel={t('memoryPage.identities.cancel')}
        confirmVariant="danger"
        busy={deleteBusy}
        error={deleteError}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => {
          setDeleteTarget(null)
          setDeleteError(null)
        }}
        data-testid="user-persona-delete-modal"
      />
    </div>
  )
}
