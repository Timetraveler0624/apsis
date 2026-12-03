import {
  useEffect,
  useId,
  useMemo,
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

export function UserPersonasView({ adapter, t }: UserPersonasViewProps): ReactNode {
  const state = useMemoryPageState(adapter)
  const { profilesAvailable, userPersonas, activeUserPersonaId } = state

  const [formMode, setFormMode] = useState<FormMode | null>(null)
  const [displayName, setDisplayName] = useState('')
  const [slug, setSlug] = useState('')
  const [bio, setBio] = useState('')
  const [existingAvatar, setExistingAvatar] = useState<string | undefined>(undefined)
  const [preparedAvatar, setPreparedAvatar] = useState<PreparedAvatarPayload | null>(null)
  const [avatarCleared, setAvatarCleared] = useState(false)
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
    setAvatarCleared(false)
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

  const activePersona = useMemo(
    () =>
      activeUserPersonaId
        ? userPersonas.find(p => p.personaId === activeUserPersonaId) ?? null
        : null,
    [activeUserPersonaId, userPersonas],
  )

  const openCreateForm = (): void => {
    formSessionRef.current += 1
    avatarDecodeSeqRef.current += 1
    resetFormState()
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
  const isNameValid = trimmedName.length >= 1 && trimmedName.length <= MAX_DISPLAY_NAME_LENGTH
  const isSlugValid =
    formMode?.kind !== 'create' || trimmedSlug.length === 0 || isValidAgentSlug(trimmedSlug)
  const isBioValid = bio.length <= MAX_BIO_LENGTH
  const canSubmit =
    profilesAvailable && isNameValid && isSlugValid && isBioValid && !submitting && !avatarBusy

  const previewAvatarSrc = preparedAvatar
    ? preparedAvatar.dataUrl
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
        })
        if (isStale()) return

        if (avatarToUpload) {
          try {
            await adapter.profiles.uploadUserAvatar({
              personaId: created.personaId,
              mimeType: avatarToUpload.mimeType,
              dataBase64: avatarToUpload.dataBase64,
            })
            if (isStale()) return
            closeForm()
            setNotice({ tone: 'success', message: t('memoryPage.identities.created') })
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
          }
        } else {
          closeForm()
          setNotice({ tone: 'success', message: t('memoryPage.identities.created') })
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
        if (avatarCleared && !avatarToUpload && formMode.initial.avatar !== undefined) {
          patch.avatar = null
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
          <SettingsButton
            size="sm"
            variant="primary"
            disabled={submitting}
            data-testid="user-persona-create-btn"
            onClick={openCreateForm}
          >
            {t('memoryPage.identities.create')}
          </SettingsButton>
        }
      />

      {/* Global Default Status Bar */}
      <div className={css.statusBar} data-testid="user-personas-status-bar">
        <div className={css.statusBarMeta}>
          {activePersona && (
            <AgentAvatarBadge
              displayName={activePersona.displayName}
              avatar={activePersona.avatar}
              size="sm"
            />
          )}
          <div className={css.statusBarTextGroup}>
            <p className={css.statusBarPrimary}>
              {activePersona
                ? t('memoryPage.identities.activeNote', { name: activePersona.displayName })
                : t('memoryPage.identities.noDefaultNote')}
            </p>
            <p className={css.statusBarNote}>{t('memoryPage.identities.fallbackNote')}</p>
          </div>
          {activePersona && (
            <SettingsBadge tone="warm">{t('memoryPage.identities.defaultBadge')}</SettingsBadge>
          )}
        </div>

        {activePersona && (
          <div className={css.statusBarActions}>
            <SettingsButton
              size="sm"
              variant="ghost"
              disabled={clearingDefault || busyPersonaId !== null}
              data-testid="user-persona-clear-default-btn"
              onClick={() => void handleClearDefault()}
            >
              {t('memoryPage.identities.clearDefault')}
            </SettingsButton>
          </div>
        )}
      </div>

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
              : t('memoryPage.identities.edit')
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
              <AgentAvatarBadge
                displayName={trimmedName || trimmedSlug || 'U'}
                avatar={previewAvatarSrc}
                size="lg"
              />
              <div className={css.avatarMeta}>
                <div className={css.avatarActions}>
                  <input
                    ref={avatarInputRef}
                    type="file"
                    accept={AVATAR_ACCEPT_ATTRIBUTE}
                    className={css.hiddenFileInput}
                    data-testid="user-persona-avatar-input"
                    onChange={e => void handleAvatarFileChange(e)}
                  />
                  <SettingsButton
                    size="sm"
                    variant="default"
                    disabled={submitting || avatarBusy}
                    data-testid="user-persona-avatar-upload"
                    onClick={() => avatarInputRef.current?.click()}
                  >
                    {avatarBusy
                      ? t('memoryPage.identities.avatarUploading')
                      : previewAvatarSrc
                        ? t('memoryPage.identities.avatarReplace')
                        : t('memoryPage.identities.avatarUpload')}
                  </SettingsButton>
                  {previewAvatarSrc && (
                    <SettingsButton
                      size="sm"
                      variant="ghost"
                      disabled={submitting || avatarBusy}
                      data-testid="user-persona-avatar-clear"
                      onClick={() => {
                        setPreparedAvatar(null)
                        setAvatarCleared(true)
                        setAvatarError(null)
                      }}
                    >
                      {t('memoryPage.identities.avatarClear')}
                    </SettingsButton>
                  )}
                </div>
                <p className={css.fieldHint}>{t('agentProfile.field.avatarHint')}</p>
                {avatarError && (
                  <p
                    className={css.fieldError}
                    role="alert"
                    data-testid="user-persona-avatar-error"
                  >
                    {avatarError}
                  </p>
                )}
              </div>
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
                label={t('memoryPage.identities.slug')}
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
          </div>
        )
      ) : (
        <div className={css.personaList} data-testid="user-personas-list">
          {userPersonas.map(persona => {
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
                        <SettingsBadge tone="warm">
                          {t('memoryPage.identities.defaultBadge')}
                        </SettingsBadge>
                      )}
                    </div>
                    {persona.bio.trim() && <p className={css.personaBio}>{persona.bio.trim()}</p>}
                  </div>
                </div>

                <div className={css.personaActions}>
                  {!isActive && (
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
