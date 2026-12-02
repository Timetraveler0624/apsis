import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from 'react'
import type { ShellTranslate } from '../../i18n.js'
import {
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsEmptyState,
  SettingsInput,
  SettingsRow,
  SettingsSectionHeader,
  SettingsSegment,
  SettingsSelect,
} from '../../settings/components/SettingsControls.js'
import {
  AGENT_ACCENT_PRESETS,
  AVATAR_ACCEPT_ATTRIBUTE,
  AvatarProcessingError,
  isValidHexColor,
  normalizeHexColor,
  prepareAvatarUploadPayload,
  type PreparedAvatarPayload,
} from '../avatar-utils.js'
import {
  isValidAgentSlug,
  type ApsisAgentDefaultMode,
  type ApsisCreateAgentProfileInputLike,
  type ApsisMemoryPageAdapter,
  type ApsisModelRouteConfigLike,
} from '../types.js'
import css from './AgentCreateView.module.css'

export interface AgentCreateViewProps {
  readonly adapter: ApsisMemoryPageAdapter
  readonly t: ShellTranslate
  readonly onCreated: (agentId: string, meta?: { readonly avatarError?: string }) => void
  readonly onCancel: () => void
}

const MAX_HOME_GREETING_LENGTH = 160
const MODEL_VALUE_SEPARATOR = '::'
const DEFAULT_ACCENT_HEX = AGENT_ACCENT_PRESETS[0]?.hex ?? ''

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

function sanitizeHomeGreeting(raw: string): string {
  return raw.replace(/[\r\n]+/g, ' ').slice(0, MAX_HOME_GREETING_LENGTH)
}

function suggestSlugFromDisplayName(raw: string): string {
  const ascii = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 48)
  return isValidAgentSlug(ascii) ? ascii : ''
}

function computeAvatarGlyph(displayName: string, agentId: string): string {
  const source = displayName.trim() || agentId.trim()
  return source ? Array.from(source).slice(0, 2).join('') : '?'
}

function resolveAccentCssValue(rawColor: string | undefined): string | undefined {
  if (!rawColor) return undefined
  const normalized = normalizeHexColor(rawColor)
  if (!normalized) return undefined
  const matched = AGENT_ACCENT_PRESETS.find(
    preset => normalizeHexColor(preset.hex) === normalized,
  )
  return matched ? `var(${matched.tokenVar})` : normalized
}

function parseModelRoute(serialized: string): ApsisModelRouteConfigLike | null {
  if (!serialized) return null
  const sepIdx = serialized.indexOf(MODEL_VALUE_SEPARATOR)
  if (sepIdx <= 0) return null
  const provider = serialized.slice(0, sepIdx).trim()
  const model = serialized.slice(sepIdx + MODEL_VALUE_SEPARATOR.length).trim()
  if (!provider || !model) return null
  return { provider, model }
}

function formatActionError(err: unknown, t: ShellTranslate): string {
  const rec = typeof err === 'object' && err !== null ? (err as Record<string, unknown>) : null
  const statusCode = typeof rec?.statusCode === 'number' ? rec.statusCode : undefined
  const code = typeof rec?.code === 'string' && rec.code.trim() ? rec.code.trim() : undefined
  const message =
    err instanceof Error
      ? err.message
      : typeof rec?.message === 'string'
        ? rec.message
        : String(err)
  const tag = [statusCode !== undefined ? String(statusCode) : null, code ?? null]
    .filter(Boolean)
    .join(' ')
  const detail = tag ? `[${tag}] ${message}` : message
  return `${t('settings.common.errorPrefix')}: ${detail}`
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
  return formatActionError(err, t)
}

export function AgentCreateView({
  adapter,
  t,
  onCreated,
  onCancel,
}: AgentCreateViewProps): ReactNode {
  const state = useSyncExternalStore(
    adapter.state.subscribe,
    adapter.state.getSnapshot,
    adapter.state.getSnapshot,
  )

  const [displayName, setDisplayName] = useState('')
  const [agentId, setAgentId] = useState('')
  const [slugTouched, setSlugTouched] = useState(false)
  const [preparedAvatar, setPreparedAvatar] = useState<PreparedAvatarPayload | null>(null)
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [avatarError, setAvatarError] = useState<string | null>(null)
  const [accentColor, setAccentColor] = useState(DEFAULT_ACCENT_HEX)
  const [homeGreeting, setHomeGreeting] = useState('')
  const [bio, setBio] = useState('')
  const [defaultMode, setDefaultMode] = useState<ApsisAgentDefaultMode>('task')
  const [defaultWorkspace, setDefaultWorkspace] = useState('')
  const [primaryModelKey, setPrimaryModelKey] = useState('')
  const [personaTrack, setPersonaTrack] = useState<'managed' | 'external'>('managed')
  const [initialPersonaContent, setInitialPersonaContent] = useState('')
  const [externalFilePath, setExternalFilePath] = useState('')

  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [postCreateWarning, setPostCreateWarning] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const catalogRequestedRef = useRef(false)
  const avatarInputRef = useRef<HTMLInputElement | null>(null)

  const displayNameId = useId()
  const agentIdInputId = useId()
  const customHexId = useId()
  const greetingId = useId()
  const bioId = useId()
  const workspaceId = useId()
  const primaryModelId = useId()
  const starterPersonaId = useId()
  const externalPathId = useId()

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (state.modelCatalogStatus === 'idle' && !catalogRequestedRef.current) {
      catalogRequestedRef.current = true
      void adapter.loadModelCatalog().catch(() => {
        // Reflected in adapter state.
      })
    }
  }, [adapter, state.modelCatalogStatus])

  const trimmedName = displayName.trim()
  const trimmedSlug = agentId.trim()
  const isSlugValid = isValidAgentSlug(trimmedSlug)
  const showSlugError = trimmedSlug.length > 0 && !isSlugValid
  const isAccentValid = accentColor.trim().length === 0 || isValidHexColor(accentColor)
  const isExternalPathValid = personaTrack !== 'external' || externalFilePath.trim().length > 0

  const canSubmit =
    state.profilesAvailable &&
    trimmedName.length > 0 &&
    isSlugValid &&
    isAccentValid &&
    isExternalPathValid &&
    !submitting &&
    !avatarBusy

  const selectedPresetHex = normalizeHexColor(accentColor)
  const liveAccentCss = resolveAccentCssValue(accentColor)
  const customDotStyle: CSSProperties | undefined =
    isValidHexColor(accentColor) && liveAccentCss
      ? ({ '--apsis-swatch-color': liveAccentCss } as CSSProperties)
      : undefined
  const avatarTintStyle: CSSProperties | undefined = liveAccentCss
    ? ({ '--apsis-char-accent': liveAccentCss } as CSSProperties)
    : undefined

  const handleDisplayNameChange = (nextName: string): void => {
    setDisplayName(nextName)
    if (!slugTouched) {
      setAgentId(suggestSlugFromDisplayName(nextName))
    }
  }

  const handleSlugChange = (nextSlug: string): void => {
    setSlugTouched(true)
    setAgentId(nextSlug.toLowerCase())
  }

  const handleAvatarFileChange = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    setAvatarError(null)
    setAvatarBusy(true)
    try {
      const prepared = await prepareAvatarUploadPayload(file)
      if (!mountedRef.current) return
      setPreparedAvatar(prepared)
    } catch (err) {
      if (mountedRef.current) {
        setAvatarError(mapAvatarError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setAvatarBusy(false)
      }
    }
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!canSubmit) return

    setSubmitError(null)
    setPostCreateWarning(null)
    setSubmitting(true)

    const normalizedAccent = normalizeHexColor(accentColor)
    const sanitizedGreeting = sanitizeHomeGreeting(homeGreeting).trim()
    const trimmedBio = bio.trim()
    const trimmedWorkspace = defaultWorkspace.trim()
    const parsedModel = parseModelRoute(primaryModelKey)

    const input: ApsisCreateAgentProfileInputLike = {
      agentId: trimmedSlug,
      displayName: trimmedName,
      ...(normalizedAccent ? { accentColor: normalizedAccent } : {}),
      ...(trimmedBio ? { bio: trimmedBio } : {}),
      ...(sanitizedGreeting ? { homeGreeting: sanitizedGreeting } : {}),
      defaultMode,
      ...(trimmedWorkspace ? { defaultWorkspace: trimmedWorkspace } : {}),
      ...(parsedModel ? { primaryModel: parsedModel } : {}),
      personaSource:
        personaTrack === 'external'
          ? { kind: 'external', filePath: externalFilePath.trim() }
          : { kind: 'managed', relPath: `agents/${trimmedSlug}/SOUL.md` },
      ...(personaTrack === 'managed' && initialPersonaContent.trim().length > 0
        ? { initialPersonaContent }
        : {}),
    }

    try {
      const created = await adapter.profiles.createProfile(input)
      if (!mountedRef.current) return

      let deferredAvatarError: string | undefined
      if (preparedAvatar) {
        try {
          await adapter.profiles.uploadAvatar({
            agentId: created.agentId,
            mimeType: preparedAvatar.mimeType,
            dataBase64: preparedAvatar.dataBase64,
          })
        } catch (uploadErr) {
          const detail = mapAvatarError(uploadErr, t)
          deferredAvatarError = `${t('agentProfile.avatar.uploadDeferredError')} (${detail})`
          if (mountedRef.current) {
            setPostCreateWarning(deferredAvatarError)
          }
        }
      }

      if (mountedRef.current) {
        if (deferredAvatarError) {
          onCreated(created.agentId, { avatarError: deferredAvatarError })
        } else {
          onCreated(created.agentId)
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        setSubmitError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setSubmitting(false)
      }
    }
  }

  if (!state.profilesAvailable) {
    return (
      <div className={css.root} data-testid="agent-create-view">
        <SettingsSectionHeader
          title={t('agentProfile.create.title')}
          subtitle={t('agentProfile.create.subtitle')}
          actions={
            <SettingsButton size="sm" variant="ghost" onClick={onCancel}>
              {t('memoryPage.common.cancel')}
            </SettingsButton>
          }
        />
        <SettingsEmptyState message={t('memoryPage.unavailable.profiles')} />
      </div>
    )
  }

  return (
    <div className={css.root} data-testid="agent-create-view">
      <SettingsSectionHeader
        title={t('agentProfile.create.title')}
        subtitle={t('agentProfile.create.subtitle')}
        actions={
          <SettingsButton
            size="sm"
            variant="ghost"
            disabled={submitting}
            data-testid="agent-create-cancel-top"
            onClick={onCancel}
          >
            {t('memoryPage.common.cancel')}
          </SettingsButton>
        }
      />

      {submitError && (
        <SettingsBanner tone="danger">
          <span data-testid="agent-create-error">{submitError}</span>
        </SettingsBanner>
      )}

      {postCreateWarning && (
        <SettingsBanner tone="warn">
          <span data-testid="agent-create-avatar-warning">{postCreateWarning}</span>
        </SettingsBanner>
      )}

      <form className={css.form} onSubmit={e => void handleSubmit(e)} noValidate>
        {/* ── Card 1: Identity & Home Presence ── */}
        <SettingsCard data-testid="agent-create-identity-card">
          <div className={css.avatarRow}>
            <div
              className={cx(css.avatarPreview, !preparedAvatar && css.avatarPreviewTinted)}
              style={!preparedAvatar ? avatarTintStyle : undefined}
              data-testid="agent-create-avatar-preview"
            >
              {preparedAvatar ? (
                <img
                  src={preparedAvatar.dataUrl}
                  alt={trimmedName || t('agentProfile.field.avatar')}
                  className={css.avatarImg}
                />
              ) : (
                <span className={css.avatarGlyph} aria-hidden="true">
                  {computeAvatarGlyph(displayName, agentId)}
                </span>
              )}
            </div>

            <div className={css.avatarMeta}>
              <div className={css.avatarActions}>
                <input
                  ref={avatarInputRef}
                  type="file"
                  accept={AVATAR_ACCEPT_ATTRIBUTE}
                  className={css.hiddenFileInput}
                  data-testid="agent-create-avatar-input"
                  onChange={e => void handleAvatarFileChange(e)}
                />
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={submitting || avatarBusy}
                  data-testid="agent-create-avatar-upload"
                  onClick={() => avatarInputRef.current?.click()}
                >
                  {avatarBusy
                    ? t('agentProfile.field.avatarUploading')
                    : preparedAvatar
                      ? t('agentProfile.field.avatarReplace')
                      : t('agentProfile.field.avatarUpload')}
                </SettingsButton>
                {preparedAvatar && (
                  <SettingsButton
                    size="sm"
                    variant="ghost"
                    disabled={submitting || avatarBusy}
                    data-testid="agent-create-avatar-clear"
                    onClick={() => {
                      setPreparedAvatar(null)
                      setAvatarError(null)
                    }}
                  >
                    {t('agentProfile.field.avatarClear')}
                  </SettingsButton>
                )}
              </div>
              <p className={css.fieldHint}>{t('agentProfile.field.avatarHint')}</p>
              {avatarError && (
                <p className={css.fieldError} role="alert" data-testid="agent-create-avatar-error">
                  {avatarError}
                </p>
              )}
            </div>
          </div>

          <SettingsRow
            label={t('agentProfile.field.displayName')}
            htmlFor={displayNameId}
            stacked
            control={
              <SettingsInput
                id={displayNameId}
                required
                value={displayName}
                disabled={submitting}
                placeholder={t('agentProfile.field.displayNamePlaceholder')}
                data-testid="agent-create-display-name"
                onChange={e => handleDisplayNameChange(e.target.value)}
              />
            }
          />

          <SettingsRow
            label={t('agentProfile.field.agentId')}
            description={t('agentProfile.field.agentIdImmutableHint')}
            htmlFor={agentIdInputId}
            stacked
            control={
              <div className={css.fieldStack}>
                <SettingsInput
                  id={agentIdInputId}
                  required
                  mono
                  maxLength={48}
                  value={agentId}
                  disabled={submitting}
                  placeholder={t('agentProfile.field.agentIdPlaceholder')}
                  data-testid="agent-create-slug"
                  onChange={e => handleSlugChange(e.target.value)}
                />
                {showSlugError && (
                  <p className={css.fieldError} role="alert" data-testid="agent-create-slug-error">
                    {t('agentProfile.field.agentIdInvalid')}
                  </p>
                )}
              </div>
            }
          />

          <SettingsRow
            label={t('agentProfile.field.accentColor')}
            htmlFor={customHexId}
            stacked
            control={
              <div className={css.accentControl}>
                <div className={css.swatchRow}>
                  <div
                    className={css.swatchGroup}
                    role="radiogroup"
                    aria-label={t('agentProfile.field.accentColor')}
                  >
                    {AGENT_ACCENT_PRESETS.map(preset => {
                      const isSelected = selectedPresetHex === normalizeHexColor(preset.hex)
                      const swatchStyle = {
                        '--apsis-swatch-color': `var(${preset.tokenVar})`,
                      } as CSSProperties
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          role="radio"
                          aria-checked={isSelected}
                          aria-label={t(preset.labelKey)}
                          title={t(preset.labelKey)}
                          disabled={submitting}
                          className={cx(css.swatchBtn, isSelected && css.swatchBtnActive)}
                          style={swatchStyle}
                          data-testid={`agent-create-swatch-${preset.id}`}
                          onClick={() => setAccentColor(preset.hex)}
                        />
                      )
                    })}
                  </div>

                  <div className={css.customHexWrap}>
                    <span
                      className={css.customHexDot}
                      style={customDotStyle}
                      aria-hidden="true"
                    />
                    <SettingsInput
                      id={customHexId}
                      mono
                      maxLength={7}
                      value={accentColor}
                      disabled={submitting}
                      placeholder={t('agentProfile.field.accentCustomPlaceholder')}
                      className={css.customHexInput}
                      data-testid="agent-create-accent-input"
                      onChange={e => setAccentColor(e.target.value)}
                    />
                  </div>
                </div>

                {!isAccentValid && (
                  <p className={css.fieldError} role="alert" data-testid="agent-create-accent-error">
                    {t('agentProfile.field.accentInvalid')}
                  </p>
                )}
              </div>
            }
          />

          <SettingsRow
            label={t('agentProfile.field.homeGreeting')}
            description={t('agentProfile.field.homeGreetingPlaceholder')}
            htmlFor={greetingId}
            stacked
            control={
              <div className={css.fieldStack}>
                <SettingsInput
                  id={greetingId}
                  maxLength={MAX_HOME_GREETING_LENGTH}
                  value={homeGreeting}
                  disabled={submitting}
                  placeholder={t('agentProfile.field.homeGreetingPlaceholder')}
                  data-testid="agent-create-home-greeting"
                  onChange={e => setHomeGreeting(sanitizeHomeGreeting(e.target.value))}
                />
                <div className={css.counterLine} data-testid="agent-create-greeting-counter">
                  {t('agentProfile.field.homeGreetingCounter', {
                    count: homeGreeting.length,
                    max: MAX_HOME_GREETING_LENGTH,
                  })}
                </div>
              </div>
            }
          />

          <SettingsRow
            label={t('agentProfile.field.bio')}
            htmlFor={bioId}
            stacked
            control={
              <textarea
                id={bioId}
                className={css.textarea}
                rows={3}
                value={bio}
                disabled={submitting}
                placeholder={t('agentProfile.field.bioPlaceholder')}
                data-testid="agent-create-bio"
                onChange={e => setBio(e.target.value)}
              />
            }
          />
        </SettingsCard>

        {/* ── Card 2: Defaults & Model ── */}
        <SettingsCard data-testid="agent-create-defaults-card">
          <SettingsRow
            label={t('agentProfile.field.defaultMode')}
            control={
              <SettingsSegment<ApsisAgentDefaultMode>
                value={defaultMode}
                disabled={submitting}
                ariaLabel={t('agentProfile.field.defaultMode')}
                options={[
                  { value: 'chat', label: t('chat.mode.chat') },
                  { value: 'task', label: t('chat.mode.task') },
                ]}
                onChange={setDefaultMode}
              />
            }
          />

          <SettingsRow
            label={t('agentProfile.field.defaultWorkspace')}
            htmlFor={workspaceId}
            stacked
            control={
              <SettingsInput
                id={workspaceId}
                mono
                value={defaultWorkspace}
                disabled={submitting}
                placeholder={t('agentProfile.field.defaultWorkspacePlaceholder')}
                data-testid="agent-create-workspace"
                onChange={e => setDefaultWorkspace(e.target.value)}
              />
            }
          />

          <SettingsRow
            label={t('agentProfile.field.primaryModel')}
            description={
              state.modelCatalogStatus === 'loading'
                ? t('agentProfile.field.primaryModelLoading')
                : undefined
            }
            htmlFor={primaryModelId}
            stacked
            control={
              <SettingsSelect
                id={primaryModelId}
                value={primaryModelKey}
                disabled={submitting}
                aria-label={t('agentProfile.field.primaryModel')}
                data-testid="agent-create-primary-model"
                onChange={e => setPrimaryModelKey(e.target.value)}
              >
                <option value="">{t('agentProfile.field.primaryModelFollowDefault')}</option>
                {state.modelCatalogGroups.map(group => (
                  <optgroup key={group.id} label={group.name}>
                    {group.models.map(model => {
                      const value = `${group.id}${MODEL_VALUE_SEPARATOR}${model.id}`
                      return (
                        <option key={value} value={value}>
                          {`${group.id} / ${model.id}`}
                        </option>
                      )
                    })}
                  </optgroup>
                ))}
              </SettingsSelect>
            }
          />
        </SettingsCard>

        {/* ── Card 3: Initial Persona Source ── */}
        <SettingsCard
          title={t('agentProfile.persona.title')}
          actions={
            <SettingsSegment<'managed' | 'external'>
              value={personaTrack}
              disabled={submitting}
              ariaLabel={t('agentProfile.persona.title')}
              options={[
                { value: 'managed', label: t('agentProfile.persona.modeManaged') },
                { value: 'external', label: t('agentProfile.persona.modeExternal') },
              ]}
              onChange={setPersonaTrack}
            />
          }
          data-testid="agent-create-persona-card"
        >
          {personaTrack === 'managed' ? (
            <div className={css.fieldStack}>
              <textarea
                id={starterPersonaId}
                className={css.personaEditor}
                value={initialPersonaContent}
                disabled={submitting}
                aria-label={t('agentProfile.persona.modeManaged')}
                placeholder={t('agentProfile.persona.managedPlaceholder')}
                data-testid="agent-create-persona-content"
                onChange={e => setInitialPersonaContent(e.target.value)}
              />
              <div className={css.counterLine}>
                {t('memoryPage.common.charsCount', { count: initialPersonaContent.length })}
              </div>
            </div>
          ) : (
            <SettingsRow
              label={t('agentProfile.persona.externalPathLabel')}
              htmlFor={externalPathId}
              stacked
              control={
                <SettingsInput
                  id={externalPathId}
                  required
                  mono
                  value={externalFilePath}
                  disabled={submitting}
                  placeholder={t('agentProfile.persona.externalPathPlaceholder')}
                  data-testid="agent-create-external-path"
                  onChange={e => setExternalFilePath(e.target.value)}
                />
              }
            />
          )}
        </SettingsCard>

        {/* ── Submit Footer ── */}
        <div className={css.footerBar}>
          <SettingsButton
            variant="ghost"
            disabled={submitting}
            data-testid="agent-create-cancel"
            onClick={onCancel}
          >
            {t('memoryPage.common.cancel')}
          </SettingsButton>
          <SettingsButton
            type="submit"
            variant={canSubmit ? 'primary' : 'default'}
            disabled={!canSubmit}
            data-testid="agent-create-submit"
          >
            {submitting ? t('agentProfile.create.creating') : t('agentProfile.create.submit')}
          </SettingsButton>
        </div>
      </form>
    </div>
  )
}
