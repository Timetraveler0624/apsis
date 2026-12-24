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
  SettingsDisclosure,
  SettingsEmptyState,
  SettingsInput,
  SettingsSegment,
  SettingsSelect,
} from '../../settings/components/SettingsControls.js'
import { renderNonImageAvatarGlyph } from '../../shared/avatar-presets.js'
import { AvatarPickerPopover } from '../../shared/AvatarPickerPopover.js'
import { FieldHelpTip } from '../../shared/FieldHelpTip.js'
import { canPickLocalFile, pickLocalFile } from '../../shared/local-path-picker.js'
import { formatCatalogGroupLabel } from '../../shared/provider-display.js'
import {
  AGENT_ACCENT_PRESETS,
  AVATAR_ACCEPT_ATTRIBUTE,
  AvatarProcessingError,
  DEFAULT_AGENT_ACCENT_HEX,
  isValidHexColor,
  normalizeHexColor,
  prepareAvatarUploadPayload,
  type PreparedAvatarPayload,
} from '../avatar-utils.js'
import {
  formatFollowGlobalDefaultModelLabel,
  isValidAgentSlug,
  type ApsisCreateAgentProfileInputLike,
  type ApsisMemoryPageAdapter,
  type ApsisModelRouteConfigLike,
} from '../types.js'
import css from './AgentCreateView.module.css'

export interface AgentCreateViewProps {
  readonly adapter: ApsisMemoryPageAdapter
  readonly t: ShellTranslate
  readonly onCreated: (
    agentId: string,
    meta?: { readonly displayName?: string; readonly avatarError?: string },
  ) => void
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
}

const MAX_HOME_GREETING_LENGTH = 160
const MODEL_VALUE_SEPARATOR = '::'
const DEFAULT_ACCENT_HEX = DEFAULT_AGENT_ACCENT_HEX

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

function sanitizeHomeGreeting(raw: string): string {
  return raw.replace(/[\r\n]+/g, ' ').slice(0, MAX_HOME_GREETING_LENGTH)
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
  onDirtyChange,
}: AgentCreateViewProps): ReactNode {
  const state = useSyncExternalStore(
    adapter.state.subscribe,
    adapter.state.getSnapshot,
    adapter.state.getSnapshot,
  )
  const locale = useSyncExternalStore(
    adapter.locale.subscribe,
    adapter.locale.getSnapshot,
    adapter.locale.getSnapshot,
  )

  const [displayName, setDisplayName] = useState('')
  const [personaTrack, setPersonaTrack] = useState<'managed' | 'external'>('managed')
  const [initialPersonaContent, setInitialPersonaContent] = useState('')
  const [externalFilePath, setExternalFilePath] = useState('')

  // Collapsible secondary fields
  const [agentId, setAgentId] = useState('')
  const [preparedAvatar, setPreparedAvatar] = useState<PreparedAvatarPayload | null>(null)
  const [presetAvatar, setPresetAvatar] = useState<string | null>(null)
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false)
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [avatarError, setAvatarError] = useState<string | null>(null)
  const avatarAnchorRef = useRef<HTMLButtonElement | null>(null)
  const [accentColor, setAccentColor] = useState(DEFAULT_ACCENT_HEX)
  const [homeGreeting, setHomeGreeting] = useState('')
  const [bio, setBio] = useState('')
  const [primaryModelKey, setPrimaryModelKey] = useState('')
  const [pickingFile, setPickingFile] = useState(false)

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
  const primaryModelId = useId()
  const starterPersonaId = useId()
  const externalPathId = useId()

  const canPickFile = canPickLocalFile()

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
  const isSlugValid = trimmedSlug.length === 0 || isValidAgentSlug(trimmedSlug)
  const showSlugError = trimmedSlug.length > 0 && !isSlugValid
  const isAccentValid = accentColor.trim().length === 0 || isValidHexColor(accentColor)
  const isExternalPathValid = personaTrack !== 'external' || externalFilePath.trim().length > 0

  const isDirty =
    trimmedName.length > 0 ||
    initialPersonaContent.trim().length > 0 ||
    externalFilePath.trim().length > 0 ||
    trimmedSlug.length > 0 ||
    bio.trim().length > 0 ||
    homeGreeting.trim().length > 0 ||
    accentColor.trim().toUpperCase() !== DEFAULT_AGENT_ACCENT_HEX ||
    primaryModelKey.length > 0 ||
    preparedAvatar !== null ||
    presetAvatar !== null

  useEffect(() => {
    onDirtyChange?.(isDirty)
    return () => {
      onDirtyChange?.(false)
    }
  }, [isDirty, onDirtyChange])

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
      setPresetAvatar(null)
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

  const handlePickExternalFile = async (): Promise<void> => {
    if (!canPickFile || pickingFile || submitting) return
    setPickingFile(true)
    setSubmitError(null)
    try {
      const res = await pickLocalFile({
        title: t('agentProfile.persona.browseFileTitle'),
        defaultPath: externalFilePath.trim() || undefined,
        filters: [{ name: t('agentProfile.persona.browseFileFilter'), extensions: ['md', 'markdown'] }],
      })
      if (!mountedRef.current) return
      if (res.ok && !res.canceled && res.path) {
        setExternalFilePath(res.path)
      } else if (!res.ok && res.error) {
        setSubmitError(res.error)
      }
    } catch (err) {
      if (mountedRef.current) {
        setSubmitError(formatActionError(err, t))
      }
    } finally {
      if (mountedRef.current) {
        setPickingFile(false)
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
    const parsedModel = parseModelRoute(primaryModelKey)

    const input: ApsisCreateAgentProfileInputLike = {
      ...(trimmedSlug ? { agentId: trimmedSlug } : {}),
      displayName: trimmedName,
      ...(!preparedAvatar && presetAvatar ? { avatar: presetAvatar } : {}),
      ...(normalizedAccent ? { accentColor: normalizedAccent } : {}),
      ...(trimmedBio ? { bio: trimmedBio } : {}),
      ...(sanitizedGreeting ? { homeGreeting: sanitizedGreeting } : {}),
      ...(parsedModel ? { primaryModel: parsedModel } : {}),
      ...(personaTrack === 'external'
        ? { personaSource: { kind: 'external', filePath: externalFilePath.trim() } }
        : initialPersonaContent.trim().length > 0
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
        onDirtyChange?.(false)
        onCreated(created.agentId, {
          displayName: created.displayName || trimmedName,
          ...(deferredAvatarError ? { avatarError: deferredAvatarError } : {}),
        })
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
        <div className={css.header}>
          <h2 className={css.title}>{t('agentProfile.create.title')}</h2>
          <SettingsButton size="sm" variant="ghost" onClick={onCancel}>
            {t('memoryPage.common.cancel')}
          </SettingsButton>
        </div>
        <SettingsEmptyState message={t('memoryPage.unavailable.profiles')} />
      </div>
    )
  }

  return (
    <div className={css.root} data-testid="agent-create-view">
      <div className={css.header}>
        <h2 className={css.title}>{t('agentProfile.create.title')}</h2>
      </div>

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
        {/* ── Essential 1: Name ── */}
        <div className={css.fieldGroup} data-testid="agent-create-identity-card">
          <label className={css.fieldLabel} htmlFor={displayNameId}>
            {t('agentProfile.field.displayName')}
          </label>
          <SettingsInput
            id={displayNameId}
            required
            value={displayName}
            disabled={submitting}
            placeholder={t('agentProfile.field.displayNamePlaceholder')}
            data-testid="agent-create-display-name"
            onChange={e => setDisplayName(e.target.value)}
          />
        </div>

        {/* ── Essential 2: Persona ── */}
        <div className={css.fieldGroup} data-testid="agent-create-persona-card">
          <div className={css.fieldHeader}>
            <label
              className={css.fieldLabel}
              htmlFor={personaTrack === 'managed' ? starterPersonaId : externalPathId}
            >
              {t('agentProfile.persona.title')}
            </label>
            <SettingsSegment<'managed' | 'external'>
              compact
              value={personaTrack}
              disabled={submitting}
              ariaLabel={t('agentProfile.persona.title')}
              options={[
                { value: 'managed', label: t('agentProfile.persona.modeManaged') },
                { value: 'external', label: t('agentProfile.persona.modeExternal') },
              ]}
              onChange={setPersonaTrack}
            />
          </div>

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
            <div className={css.fieldStack}>
              <div className={css.pathRow}>
                <SettingsInput
                  id={externalPathId}
                  required
                  mono
                  value={externalFilePath}
                  disabled={submitting}
                  className={css.pathInput}
                  placeholder={
                    canPickFile
                      ? t('agentProfile.persona.externalPathPlaceholder')
                      : t('agentProfile.persona.externalPathPlaceholderManual')
                  }
                  data-testid="agent-create-external-path"
                  onChange={e => setExternalFilePath(e.target.value)}
                />
                {canPickFile && (
                  <SettingsButton
                    size="sm"
                    variant="default"
                    disabled={submitting || pickingFile}
                    data-testid="agent-create-external-browse"
                    onClick={() => void handlePickExternalFile()}
                  >
                    {t('agentProfile.persona.browseFileBtn')}
                  </SettingsButton>
                )}
              </div>
            </div>
          )}
        </div>

        {/* ── Collapsible Secondary Options (collapsed by default) ── */}
        <SettingsDisclosure label={t('agentProfile.moreToggle')} defaultOpen={false}>
          <div className={css.moreBody} data-testid="agent-create-more-options">
            {/* Avatar */}
            <div className={css.fieldGroup}>
              <span className={css.fieldLabel}>{t('agentProfile.field.avatar')}</span>
              <div className={css.avatarRow}>
                <input
                  ref={avatarInputRef}
                  type="file"
                  accept={AVATAR_ACCEPT_ATTRIBUTE}
                  className={css.hiddenFileInput}
                  data-testid="agent-create-avatar-input"
                  onChange={e => void handleAvatarFileChange(e)}
                />
                <div className={css.avatarAnchor}>
                  <button
                    ref={avatarAnchorRef}
                    type="button"
                    className={cx(css.avatarPreview, !preparedAvatar && css.avatarPreviewTinted)}
                    style={!preparedAvatar ? avatarTintStyle : undefined}
                    disabled={submitting || avatarBusy}
                    title={t('avatarPicker.title')}
                    aria-label={t('avatarPicker.title')}
                    aria-expanded={avatarPickerOpen}
                    aria-haspopup="dialog"
                    data-testid="agent-create-avatar-upload"
                    onClick={() => setAvatarPickerOpen(prev => !prev)}
                  >
                    {preparedAvatar ? (
                      <img
                        src={preparedAvatar.dataUrl}
                        alt={trimmedName || t('agentProfile.field.avatar')}
                        className={css.avatarImg}
                        draggable={false}
                        data-testid="agent-create-avatar-preview"
                      />
                    ) : (
                      <span
                        className={css.avatarGlyph}
                        aria-hidden="true"
                        data-testid="agent-create-avatar-preview"
                      >
                        {renderNonImageAvatarGlyph(displayName, presetAvatar, {
                          fallback: agentId,
                          iconSize: 18,
                        })}
                      </span>
                    )}
                  </button>
                  <AvatarPickerPopover
                    open={avatarPickerOpen}
                    currentAvatar={preparedAvatar ? preparedAvatar.dataUrl : presetAvatar}
                    accentCss={liveAccentCss}
                    anchorRef={avatarAnchorRef}
                    busy={submitting || avatarBusy}
                    t={t}
                    data-testid="agent-create-avatar-picker"
                    onSelectPreset={val => {
                      setPresetAvatar(val)
                      setPreparedAvatar(null)
                      setAvatarError(null)
                    }}
                    onUploadClick={() => avatarInputRef.current?.click()}
                    onClear={() => {
                      setPreparedAvatar(null)
                      setPresetAvatar(null)
                      setAvatarError(null)
                    }}
                    onClose={() => setAvatarPickerOpen(false)}
                  />
                </div>
              </div>
              {avatarError && (
                <p className={css.fieldError} role="alert" data-testid="agent-create-avatar-error">
                  {avatarError}
                </p>
              )}
            </div>

            {/* Bio */}
            <div className={css.fieldGroup}>
              <label className={css.fieldLabel} htmlFor={bioId}>
                {t('agentProfile.field.bio')}
              </label>
              <textarea
                id={bioId}
                className={css.textarea}
                rows={2}
                value={bio}
                disabled={submitting}
                placeholder={t('agentProfile.field.bioPlaceholder')}
                data-testid="agent-create-bio"
                onChange={e => setBio(e.target.value)}
              />
            </div>

            {/* Home greeting */}
            <div className={css.fieldGroup}>
              <div className={css.fieldHeader}>
                <label className={css.fieldLabel} htmlFor={greetingId}>
                  {t('agentProfile.field.homeGreeting')}
                </label>
                <span className={css.counterLine} data-testid="agent-create-greeting-counter">
                  {t('agentProfile.field.homeGreetingCounter', {
                    count: homeGreeting.length,
                    max: MAX_HOME_GREETING_LENGTH,
                  })}
                </span>
              </div>
              <SettingsInput
                id={greetingId}
                maxLength={MAX_HOME_GREETING_LENGTH}
                value={homeGreeting}
                disabled={submitting}
                placeholder={t('agentProfile.field.homeGreetingPlaceholder')}
                data-testid="agent-create-home-greeting"
                onChange={e => setHomeGreeting(sanitizeHomeGreeting(e.target.value))}
              />
            </div>

            {/* Accent color */}
            <div className={css.fieldGroup}>
              <label className={css.fieldLabel} htmlFor={customHexId}>
                {t('agentProfile.field.accentColor')}
              </label>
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

            {/* Model (friendly model names) */}
            <div className={css.fieldGroup}>
              <label className={css.fieldLabel} htmlFor={primaryModelId}>
                {t('agentProfile.field.primaryModel')}
              </label>
              <SettingsSelect
                id={primaryModelId}
                value={primaryModelKey}
                disabled={submitting}
                aria-label={t('agentProfile.field.primaryModel')}
                data-testid="agent-create-primary-model"
                onChange={e => setPrimaryModelKey(e.target.value)}
              >
                <option value="">
                  {formatFollowGlobalDefaultModelLabel({
                    defaultModel: state.defaultModel,
                    modelCatalogGroups: state.modelCatalogGroups,
                    locale,
                    t,
                  })}
                </option>
                {primaryModelKey &&
                  !state.modelCatalogGroups.some(group =>
                    group.models.some(
                      model => `${group.id}${MODEL_VALUE_SEPARATOR}${model.id}` === primaryModelKey,
                    ),
                  ) && (() => {
                    const sepIdx = primaryModelKey.indexOf(MODEL_VALUE_SEPARATOR)
                    const missingProvider = sepIdx > 0 ? primaryModelKey.slice(0, sepIdx) : ''
                    const missingModel =
                      sepIdx > 0
                        ? primaryModelKey.slice(sepIdx + MODEL_VALUE_SEPARATOR.length)
                        : primaryModelKey
                    const label = missingProvider
                      ? `${missingProvider} · ${missingModel}`
                      : missingModel
                    const suffix = locale === 'zh' ? '（当前不可用）' : ' (unavailable)'
                    return (
                      <option value={primaryModelKey} data-testid="agent-create-missing-model-option">
                        {`${label}${suffix}`}
                      </option>
                    )
                  })()}
                {state.modelCatalogGroups.map(group => (
                  <optgroup
                    key={group.id}
                    label={formatCatalogGroupLabel(group, [], t, state.modelCatalogGroups)}
                  >
                    {group.models.map(model => {
                      const value = `${group.id}${MODEL_VALUE_SEPARATOR}${model.id}`
                      return (
                        <option key={value} value={value}>
                          {model.name || model.id}
                        </option>
                      )
                    })}
                  </optgroup>
                ))}
              </SettingsSelect>
            </div>

            {/* Optional Slug (auto-generated via pinyin/ASCII when left blank) */}
            <div className={css.fieldGroup}>
              <div className={css.labelWithHelp}>
                <label className={css.fieldLabel} htmlFor={agentIdInputId}>
                  {t('agentProfile.field.agentId')}
                </label>
                <FieldHelpTip
                  text={t('agentProfile.field.agentIdImmutableHint')}
                  data-testid="agent-create-slug-help"
                />
              </div>
              <div className={css.fieldStack}>
                <SettingsInput
                  id={agentIdInputId}
                  mono
                  maxLength={48}
                  value={agentId}
                  disabled={submitting}
                  placeholder={t('agentProfile.field.agentIdPlaceholder')}
                  data-testid="agent-create-slug"
                  onChange={e => setAgentId(e.target.value.toLowerCase())}
                />
                {showSlugError && (
                  <p className={css.fieldError} role="alert" data-testid="agent-create-slug-error">
                    {t('agentProfile.field.agentIdInvalid')}
                  </p>
                )}
              </div>
            </div>
          </div>
        </SettingsDisclosure>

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
