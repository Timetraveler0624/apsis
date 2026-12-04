import { useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import type {
  ApsisWebProviderStatusLike,
  ApsisWebRouteResolutionLike,
  ApsisWebSearchTestResultLike,
} from '../../chat/apsis-stores.js'
import type { ApsisShellLocaleKey, ShellTranslate } from '../../i18n.js'
import type { FallbackThirdPartyChoice, SettingsWebFormValues } from '../types.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsDisclosure,
  SettingsEmptyState,
  SettingsInput,
  SettingsRow,
  SettingsSectionHeader,
  SettingsSelect,
  SettingsToggle,
  settingsControlsCss as css,
  useSettingsObservable,
  useSettingsTranslator,
  type SettingsSectionProps,
} from './SettingsControls.js'

interface GroundingChannelDef {
  readonly id: string
  readonly labelKey: ApsisShellLocaleKey
  readonly toggleField:
    | 'geminiGroundingEnabled'
    | 'openaiWebSearchEnabled'
    | 'claudeWebSearchEnabled'
    | 'openrouterOnlineEnabled'
  readonly defaultRef: string
  readonly noteKey?: ApsisShellLocaleKey
}

const GROUNDING_CHANNELS: readonly GroundingChannelDef[] = [
  {
    id: 'gemini-grounding',
    labelKey: 'settings.web.grounding.gemini',
    toggleField: 'geminiGroundingEnabled',
    defaultRef: 'GEMINI_API_KEY',
  },
  {
    id: 'openai-web-search',
    labelKey: 'settings.web.grounding.openai',
    toggleField: 'openaiWebSearchEnabled',
    defaultRef: 'OPENAI_API_KEY',
  },
  {
    id: 'claude-web-search',
    labelKey: 'settings.web.grounding.claude',
    toggleField: 'claudeWebSearchEnabled',
    defaultRef: 'ANTHROPIC_API_KEY',
    noteKey: 'settings.web.grounding.claudeApiOnly',
  },
  {
    id: 'openrouter-online',
    labelKey: 'settings.web.grounding.openrouter',
    toggleField: 'openrouterOnlineEnabled',
    defaultRef: 'OPENROUTER_API_KEY',
  },
]

interface ThirdPartyKeyEngineDef {
  readonly id: 'bocha' | 'tavily' | 'brave'
  readonly labelKey: ApsisShellLocaleKey
  readonly envField: 'bochaApiKeyEnv' | 'tavilyApiKeyEnv' | 'braveApiKeyEnv'
  readonly defaultRef: string
}

const THIRD_PARTY_KEY_ENGINES: readonly ThirdPartyKeyEngineDef[] = [
  {
    id: 'bocha',
    labelKey: 'settings.web.thirdParty.bocha',
    envField: 'bochaApiKeyEnv',
    defaultRef: 'BOCHA_API_KEY',
  },
  {
    id: 'tavily',
    labelKey: 'settings.web.thirdParty.tavily',
    envField: 'tavilyApiKeyEnv',
    defaultRef: 'TAVILY_API_KEY',
  },
  {
    id: 'brave',
    labelKey: 'settings.web.thirdParty.brave',
    envField: 'braveApiKeyEnv',
    defaultRef: 'BRAVE_API_KEY',
  },
]

function formatShortTime(ts: number): string {
  if (!Number.isFinite(ts)) return ''
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

function findProviderStatus(
  providers: readonly ApsisWebProviderStatusLike[] | undefined,
  id: string,
): ApsisWebProviderStatusLike | undefined {
  if (!providers) return undefined
  return providers.find(p => p.id === id)
}

export function formatWebRouteReason(
  route: ApsisWebRouteResolutionLike,
  t: ShellTranslate,
): string {
  switch (route.kind) {
    case 'disabled':
      return t('settings.web.route.reasonDisabled')
    case 'deepseek-native':
      return t('settings.web.route.reasonDeepSeek', {
        llm: route.llmProvider ?? 'DeepSeek',
      })
    case 'model-grounding':
      return t('settings.web.route.reasonModelGrounding', {
        llm: route.llmProvider ?? route.resolvedProviderId ?? '',
        provider: route.resolvedProviderId ?? '',
      })
    case 'third-party':
      return t('settings.web.route.reasonThirdParty', {
        provider: route.resolvedProviderId ?? '',
      })
    case 'explicit-provider':
      return route.resolvedProviderId
        ? t('settings.web.route.reasonExplicit', { provider: route.resolvedProviderId })
        : t('settings.web.route.reasonExplicitNotReady', { provider: route.requestedProvider })
    case 'unconfigured':
      return route.llmProvider
        ? t('settings.web.route.reasonUnconfiguredForLlm', { llm: route.llmProvider })
        : t('settings.web.route.reasonUnconfigured')
    default:
      return route.reason
  }
}

interface ThirdPartyCredentialRowProps {
  readonly engine: ThirdPartyKeyEngineDef
  readonly status: ApsisWebProviderStatusLike | undefined
  readonly credentialRef: string
  readonly busy: boolean
  readonly onSaveKey: (ref: string, value: string) => Promise<boolean>
  readonly onClearKey: (ref: string) => Promise<void>
  readonly onTest: (providerId: string) => Promise<void>
  readonly t: ShellTranslate
}

function ThirdPartyCredentialRow({
  engine,
  status,
  credentialRef,
  busy,
  onSaveKey,
  onClearKey,
  onTest,
  t,
}: ThirdPartyCredentialRowProps): ReactNode {
  const inputId = useId()
  const [draft, setDraft] = useState('')
  const ready = Boolean(status?.ready)
  const configured = Boolean(status?.configured)

  return (
    <div className={css.itemRow} data-apsis-web-engine={engine.id}>
      <div className={css.itemHeader}>
        <div className={css.itemMain}>
          <div className={css.itemTitleRow}>
            <label className={css.itemTitle} htmlFor={inputId}>
              {t(engine.labelKey)}
            </label>
            <SettingsBadge tone={ready ? 'success' : configured ? 'neutral' : 'warn'} dot>
              {ready
                ? t('settings.common.ready')
                : configured
                  ? t('settings.common.configured')
                  : t('settings.common.unconfigured')}
            </SettingsBadge>
          </div>
          <span className={css.itemSub}>
            {t('settings.models.providers.apiKeyRef', { ref: credentialRef })}
          </span>
        </div>

        <div className={css.itemActions}>
          <SettingsButton
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              void onTest(engine.id)
            }}
          >
            {t('settings.web.route.test')}
          </SettingsButton>
        </div>
      </div>

      <div className={css.inlineActionRow}>
        <SettingsInput
          id={inputId}
          type="password"
          autoComplete="off"
          mono
          className={css.inlineGrow}
          value={draft}
          disabled={busy}
          placeholder={t('settings.models.providers.apiKeyPlaceholder')}
          onChange={e => setDraft(e.target.value)}
        />
        <SettingsButton
          size="sm"
          variant="primary"
          disabled={busy || !draft.trim()}
          onClick={() => {
            const trimmed = draft.trim()
            if (!trimmed) return
            void onSaveKey(credentialRef, trimmed).then(ok => {
              if (ok) setDraft('')
            })
          }}
        >
          {t('settings.models.providers.saveKey')}
        </SettingsButton>
        {configured && (
          <SettingsButton
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              void onClearKey(credentialRef)
            }}
          >
            {t('settings.models.providers.clearKey')}
          </SettingsButton>
        )}
      </div>
    </div>
  )
}

export function WebSearchSection({ adapter, t: explicitT }: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const state = useSettingsObservable(adapter.web.state)
  const { snapshot, formValues } = state

  const fallbackSelectId = useId()
  const searxngUrlId = useId()
  const timeoutInputId = useId()
  const openaiContextId = useId()
  const claudeMaxUsesId = useId()
  const bochaFreshnessId = useId()
  const tavilyDepthId = useId()
  const searxngLangId = useId()
  const searxngCatId = useId()
  const geminiModelId = useId()
  const openaiModelId = useId()
  const claudeModelId = useId()
  const openrouterModelId = useId()
  const geminiBaseUrlId = useId()
  const openaiBaseUrlId = useId()
  const claudeBaseUrlId = useId()
  const openrouterBaseUrlId = useId()

  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [probedRoute, setProbedRoute] = useState<ApsisWebRouteResolutionLike | null>(null)
  const [testResult, setTestResult] = useState<ApsisWebSearchTestResultLike | null>(null)
  const [savedNotice, setSavedNotice] = useState(false)

  const [searxngDraft, setSearxngDraft] = useState(formValues.searxngBaseURL ?? '')
  const [timeoutDraft, setTimeoutDraft] = useState(String(formValues.requestTimeoutMs ?? 45000))
  const [claudeMaxUsesDraft, setClaudeMaxUsesDraft] = useState(
    String(formValues.claudeMaxUses ?? 3),
  )
  const [searxngLangDraft, setSearxngLangDraft] = useState(formValues.searxngLanguage ?? '')
  const [searxngCatDraft, setSearxngCatDraft] = useState(formValues.searxngCategories ?? '')
  const [geminiModelDraft, setGeminiModelDraft] = useState(formValues.geminiModel ?? '')
  const [openaiModelDraft, setOpenaiModelDraft] = useState(formValues.openaiModel ?? '')
  const [claudeModelDraft, setClaudeModelDraft] = useState(formValues.claudeModel ?? '')
  const [openrouterModelDraft, setOpenrouterModelDraft] = useState(formValues.openrouterModel ?? '')
  const [geminiBaseUrlDraft, setGeminiBaseUrlDraft] = useState(formValues.geminiBaseURL ?? '')
  const [openaiBaseUrlDraft, setOpenaiBaseUrlDraft] = useState(formValues.openaiBaseURL ?? '')
  const [claudeBaseUrlDraft, setClaudeBaseUrlDraft] = useState(formValues.claudeBaseURL ?? '')
  const [openrouterBaseUrlDraft, setOpenrouterBaseUrlDraft] = useState(
    formValues.openrouterBaseURL ?? '',
  )

  useEffect(() => {
    setSearxngDraft(formValues.searxngBaseURL ?? '')
  }, [formValues.searxngBaseURL])

  useEffect(() => {
    if (formValues.requestTimeoutMs !== undefined) {
      setTimeoutDraft(String(formValues.requestTimeoutMs))
    }
  }, [formValues.requestTimeoutMs])

  useEffect(() => {
    if (formValues.claudeMaxUses !== undefined) {
      setClaudeMaxUsesDraft(String(formValues.claudeMaxUses))
    }
  }, [formValues.claudeMaxUses])

  useEffect(() => {
    setSearxngLangDraft(formValues.searxngLanguage ?? '')
  }, [formValues.searxngLanguage])

  useEffect(() => {
    setSearxngCatDraft(formValues.searxngCategories ?? '')
  }, [formValues.searxngCategories])

  useEffect(() => {
    setGeminiModelDraft(formValues.geminiModel ?? '')
    setOpenaiModelDraft(formValues.openaiModel ?? '')
    setClaudeModelDraft(formValues.claudeModel ?? '')
    setOpenrouterModelDraft(formValues.openrouterModel ?? '')
    setGeminiBaseUrlDraft(formValues.geminiBaseURL ?? '')
    setOpenaiBaseUrlDraft(formValues.openaiBaseURL ?? '')
    setClaudeBaseUrlDraft(formValues.claudeBaseURL ?? '')
    setOpenrouterBaseUrlDraft(formValues.openrouterBaseURL ?? '')
  }, [
    formValues.claudeBaseURL,
    formValues.claudeModel,
    formValues.geminiBaseURL,
    formValues.geminiModel,
    formValues.openaiBaseURL,
    formValues.openaiModel,
    formValues.openrouterBaseURL,
    formValues.openrouterModel,
  ])

  const enableWebSearch = formValues.enableWebSearch ?? snapshot?.enableWebSearch ?? true
  const preferNativeModelSearch =
    formValues.preferNativeModelSearch ?? snapshot?.preferNativeModelSearch ?? true
  const fallbackChoice: FallbackThirdPartyChoice =
    formValues.fallbackThirdPartyProvider ?? snapshot?.fallbackThirdPartyProvider ?? 'auto'

  const runAction = async (name: string, fn: () => Promise<void>): Promise<boolean> => {
    setBusyAction(name)
    setActionError(null)
    setSavedNotice(false)
    try {
      await fn()
      return true
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
      return false
    } finally {
      setBusyAction(null)
    }
  }

  const updateField = async <K extends keyof SettingsWebFormValues>(
    field: K,
    value: SettingsWebFormValues[K],
  ): Promise<void> => {
    await runAction(`field:${String(field)}`, async () => {
      await adapter.web.updateField(field, value)
      setSavedNotice(true)
    })
  }

  const handleProbeRoute = async (): Promise<void> => {
    await runAction('probe', async () => {
      const route = await adapter.web.probeRoute()
      setProbedRoute(route)
    })
  }

  const handleTestSearch = async (providerId?: string): Promise<void> => {
    await runAction(providerId ? `test:${providerId}` : 'test', async () => {
      const result = await adapter.web.testSearch(providerId ? { providerId } : undefined)
      setTestResult(result)
    })
  }

  const handleSaveKey = async (ref: string, value: string): Promise<boolean> =>
    runAction(`key:${ref}`, async () => {
      await adapter.web.setCredential(ref, value)
      setSavedNotice(true)
    })

  const handleClearKey = async (ref: string): Promise<void> => {
    await runAction(`unset:${ref}`, async () => {
      await adapter.web.unsetCredential(ref)
      setSavedNotice(true)
    })
  }

  const commitStringField = (
    field: keyof SettingsWebFormValues,
    draftValue: string,
    currentValue: string | undefined,
  ): void => {
    const trimmed = draftValue.trim()
    if (trimmed === (currentValue ?? '')) return
    void updateField(field as never, trimmed as never)
  }

  const commitNumberField = (
    field: 'requestTimeoutMs' | 'claudeMaxUses',
    draftValue: string,
    currentValue: number | undefined,
    min: number,
    max: number,
  ): void => {
    const parsed = Number(draftValue)
    if (!Number.isFinite(parsed)) return
    const clamped = Math.max(min, Math.min(max, Math.round(parsed)))
    if (clamped === currentValue) return
    void updateField(field, clamped)
  }

  const activeRoute = probedRoute ?? snapshot?.currentRoute ?? null
  const deepseekNativeStatus = useMemo(
    () => findProviderStatus(snapshot?.providers, 'deepseek-search-api'),
    [snapshot?.providers],
  )
  const searxngStatus = useMemo(
    () => findProviderStatus(snapshot?.providers, 'searxng'),
    [snapshot?.providers],
  )
  const recentSearches = snapshot?.recentSearches ?? []

  if (!state.available) {
    return (
      <div className={css.sectionStack} data-apsis-settings-section="web">
        <SettingsSectionHeader
          title={t('settings.web.title')}
          subtitle={t('settings.web.subtitle')}
        />
        <SettingsEmptyState message={t('settings.common.unavailable')} />
      </div>
    )
  }

  return (
    <div className={css.sectionStack} data-apsis-settings-section="web">
      <SettingsSectionHeader
        title={t('settings.web.title')}
        subtitle={t('settings.web.subtitle')}
        actions={
          <SettingsButton
            size="sm"
            variant="ghost"
            disabled={busyAction !== null}
            onClick={() => {
              void runAction('refresh', () => adapter.web.refresh())
            }}
          >
            {t('settings.common.refresh')}
          </SettingsButton>
        }
      />

      {state.status === 'loading' && (
        <SettingsBanner tone="info">{t('settings.common.loading')}</SettingsBanner>
      )}

      {state.error && (
        <SettingsBanner
          tone="danger"
          action={
            <SettingsButton
              size="sm"
              onClick={() => {
                void runAction('retry', () => adapter.web.refresh())
              }}
            >
              {t('settings.common.retry')}
            </SettingsButton>
          }
        >
          {state.error}
        </SettingsBanner>
      )}

      {actionError && (
        <SettingsBanner tone="danger">
          {`${t('settings.common.errorPrefix')}: ${actionError}`}
        </SettingsBanner>
      )}

      {savedNotice && !actionError && (
        <SettingsBanner tone="success">{t('settings.common.saved')}</SettingsBanner>
      )}

      {state.status === 'ready' && !state.writable && (
        <SettingsBanner tone="info">{t('settings.common.readOnly')}</SettingsBanner>
      )}

      {/* 1. Routing Policy */}
      <SettingsCard title={t('settings.web.routing.title')}>
        <SettingsRow
          label={t('settings.web.routing.enable')}
          description={t('settings.web.routing.enableDesc')}
          control={
            <SettingsToggle
              checked={enableWebSearch}
              disabled={!state.writable || busyAction !== null}
              ariaLabel={t('settings.web.routing.enable')}
              data-testid="web-enable-toggle"
              onChange={checked => {
                void updateField('enableWebSearch', checked)
              }}
            />
          }
        />

        <SettingsRow
          label={t('settings.web.routing.preferNative')}
          description={t('settings.web.routing.preferNativeDesc')}
          muted={!enableWebSearch}
          control={
            <SettingsToggle
              checked={preferNativeModelSearch}
              disabled={!state.writable || !enableWebSearch || busyAction !== null}
              ariaLabel={t('settings.web.routing.preferNative')}
              onChange={checked => {
                void updateField('preferNativeModelSearch', checked)
              }}
            />
          }
        />

        <SettingsRow
          label={t('settings.web.routing.fallback')}
          htmlFor={fallbackSelectId}
          muted={!enableWebSearch}
          control={
            <SettingsSelect
              id={fallbackSelectId}
              value={fallbackChoice}
              disabled={!state.writable || !enableWebSearch || busyAction !== null}
              onChange={e => {
                void updateField(
                  'fallbackThirdPartyProvider',
                  e.target.value as FallbackThirdPartyChoice,
                )
              }}
            >
              <option value="auto">{t('settings.web.routing.fallbackAuto')}</option>
              <option value="bocha">{t('settings.web.thirdParty.bocha')}</option>
              <option value="tavily">{t('settings.web.thirdParty.tavily')}</option>
              <option value="brave">{t('settings.web.thirdParty.brave')}</option>
              <option value="searxng">{t('settings.web.thirdParty.searxng')}</option>
            </SettingsSelect>
          }
        />
      </SettingsCard>

      {/* 2. Resolved Route & Diagnostics */}
      <SettingsCard
        title={t('settings.web.route.title')}
        actions={
          <>
            <SettingsButton
              size="sm"
              disabled={busyAction !== null}
              data-testid="web-probe-route-btn"
              onClick={() => {
                void handleProbeRoute()
              }}
            >
              {t('settings.web.route.probe')}
            </SettingsButton>
            <SettingsButton
              size="sm"
              variant="default"
              disabled={busyAction !== null}
              data-testid="web-test-search-btn"
              onClick={() => {
                void handleTestSearch()
              }}
            >
              {busyAction?.startsWith('test')
                ? t('settings.web.route.testing')
                : t('settings.web.route.test')}
            </SettingsButton>
          </>
        }
      >
        <div className={css.kvGrid}>
          <div className={css.kvCell}>
            <span className={css.kvLabel}>{t('settings.web.route.searchProvider')}</span>
            <span className={css.kvValue}>
              <span className={css.inlineCode}>
                {snapshot?.activeWebSearchProvider ?? t('settings.common.unconfigured')}
              </span>
            </span>
          </div>

          <div className={css.kvCell}>
            <span className={css.kvLabel}>{t('settings.web.route.fetchProvider')}</span>
            <span className={css.kvValue}>
              <span className={css.inlineCode}>
                {snapshot?.activeWebFetchProvider ?? t('settings.common.unconfigured')}
              </span>
              {snapshot && (
                <SettingsBadge tone={snapshot.fetchHealthy ? 'success' : 'danger'} dot>
                  {snapshot.fetchHealthy
                    ? t('settings.web.route.fetchHealthy')
                    : t('settings.web.route.fetchDegraded')}
                </SettingsBadge>
              )}
            </span>
          </div>

          <div className={css.kvCell}>
            <span className={css.kvLabel}>{t('settings.web.route.resolved')}</span>
            <span className={css.kvValue}>
              <span className={css.inlineCode}>
                {activeRoute?.resolvedProviderId ?? t('settings.common.unconfigured')}
              </span>
            </span>
            {activeRoute && (
              <span className={css.itemSub}>{formatWebRouteReason(activeRoute, t)}</span>
            )}
          </div>
        </div>

        {probedRoute && (
          <SettingsBanner tone={probedRoute.resolvedProviderId ? 'info' : 'warn'}>
            <span data-testid="web-probe-result">
              {t('settings.web.route.probedResult', {
                provider: probedRoute.resolvedProviderId ?? t('settings.common.unconfigured'),
                reason: formatWebRouteReason(probedRoute, t),
              })}
            </span>
          </SettingsBanner>
        )}

        {testResult && (
          <SettingsBanner tone="success">
            <span data-testid="web-test-result">
              {t('settings.web.route.testSuccess', {
                provider: testResult.resolvedProviderId ?? testResult.providerId,
                count: testResult.sourceCount,
                duration: testResult.durationMs,
              })}
            </span>
          </SettingsBanner>
        )}
      </SettingsCard>

      {/* 3. Model-Native Grounding Channels */}
      <SettingsCard
        title={t('settings.web.grounding.title')}
        description={t('settings.web.grounding.desc')}
      >
        <div className={css.itemList}>
          {/* Built-in DeepSeek native search channel (follows preferNativeModelSearch policy) */}
          <div className={css.itemRow} data-apsis-web-grounding="deepseek-search-api">
            <div className={css.itemHeader}>
              <div className={css.itemMain}>
                <div className={css.itemTitleRow}>
                  <span className={css.itemTitle}>{t('settings.web.grounding.deepseek')}</span>
                  <SettingsBadge
                    tone={
                      deepseekNativeStatus?.ready
                        ? 'success'
                        : deepseekNativeStatus?.configured
                          ? 'neutral'
                          : 'warn'
                    }
                    dot
                  >
                    {deepseekNativeStatus?.ready
                      ? t('settings.common.ready')
                      : deepseekNativeStatus?.configured
                        ? t('settings.common.configured')
                        : t('settings.common.unconfigured')}
                  </SettingsBadge>
                </div>
                <span className={css.itemSub}>{t('settings.web.grounding.deepseekSub')}</span>
              </div>

              <div className={css.itemActions}>
                <SettingsBadge
                  tone={enableWebSearch && preferNativeModelSearch ? 'neutral' : 'warn'}
                >
                  {enableWebSearch && preferNativeModelSearch
                    ? t('settings.web.grounding.followsNative')
                    : t('settings.web.grounding.pausedByPolicy')}
                </SettingsBadge>
              </div>
            </div>
          </div>

          {GROUNDING_CHANNELS.map(channel => {
            const status = findProviderStatus(snapshot?.providers, channel.id)
            const checked = formValues[channel.toggleField] ?? status?.enabled ?? true
            const ready = Boolean(status?.ready)
            const configured = Boolean(status?.configured)
            const subParts = [
              status?.model,
              status?.credentialRef ?? channel.defaultRef,
              channel.noteKey ? t(channel.noteKey) : undefined,
            ].filter(Boolean)

            return (
              <div key={channel.id} className={css.itemRow} data-apsis-web-grounding={channel.id}>
                <div className={css.itemHeader}>
                  <div className={css.itemMain}>
                    <div className={css.itemTitleRow}>
                      <span className={css.itemTitle}>{t(channel.labelKey)}</span>
                      <SettingsBadge tone={ready ? 'success' : configured ? 'neutral' : 'warn'} dot>
                        {ready
                          ? t('settings.common.ready')
                          : configured
                            ? t('settings.common.configured')
                            : t('settings.common.unconfigured')}
                      </SettingsBadge>
                    </div>
                    {subParts.length > 0 && (
                      <span className={css.itemSub}>{subParts.join(' · ')}</span>
                    )}
                  </div>

                  <div className={css.itemActions}>
                    <SettingsToggle
                      checked={checked}
                      disabled={!state.writable || !enableWebSearch || busyAction !== null}
                      ariaLabel={t(channel.labelKey)}
                      onChange={next => {
                        void updateField(channel.toggleField, next)
                      }}
                    />
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      </SettingsCard>

      {/* 4. Third-Party Engines & Credentials + Advanced Drawer */}
      <SettingsCard
        title={t('settings.web.thirdParty.title')}
        description={t('settings.web.thirdParty.desc')}
      >
        <div className={css.itemList}>
          {THIRD_PARTY_KEY_ENGINES.map(engine => {
            const status = findProviderStatus(snapshot?.providers, engine.id)
            const credRef =
              formValues[engine.envField]?.trim() || status?.credentialRef || engine.defaultRef
            return (
              <ThirdPartyCredentialRow
                key={engine.id}
                engine={engine}
                status={status}
                credentialRef={credRef}
                busy={busyAction !== null}
                onSaveKey={handleSaveKey}
                onClearKey={handleClearKey}
                onTest={providerId => handleTestSearch(providerId)}
                t={t}
              />
            )
          })}

          {/* Self-hosted SearXNG */}
          <div className={css.itemRow} data-apsis-web-engine="searxng">
            <div className={css.itemHeader}>
              <div className={css.itemMain}>
                <div className={css.itemTitleRow}>
                  <label className={css.itemTitle} htmlFor={searxngUrlId}>
                    {t('settings.web.thirdParty.searxng')}
                  </label>
                  <SettingsBadge
                    tone={
                      searxngStatus?.ready
                        ? 'success'
                        : searxngStatus?.configured
                          ? 'neutral'
                          : 'warn'
                    }
                    dot
                  >
                    {searxngStatus?.ready
                      ? t('settings.common.ready')
                      : searxngStatus?.configured
                        ? t('settings.common.configured')
                        : t('settings.common.unconfigured')}
                  </SettingsBadge>
                </div>
              </div>
              <div className={css.itemActions}>
                <SettingsButton
                  size="sm"
                  variant="ghost"
                  disabled={busyAction !== null}
                  onClick={() => {
                    void handleTestSearch('searxng')
                  }}
                >
                  {t('settings.web.route.test')}
                </SettingsButton>
              </div>
            </div>

            <div className={css.inlineActionRow}>
              <SettingsInput
                id={searxngUrlId}
                type="url"
                mono
                className={css.inlineGrow}
                value={searxngDraft}
                disabled={!state.writable || busyAction !== null}
                placeholder={t('settings.web.thirdParty.searxngPlaceholder')}
                onChange={e => setSearxngDraft(e.target.value)}
              />
              <SettingsButton
                size="sm"
                disabled={!state.writable || busyAction !== null}
                onClick={() => {
                  void updateField('searxngBaseURL', searxngDraft.trim())
                }}
              >
                {t('settings.common.save')}
              </SettingsButton>
            </div>
          </div>
        </div>

        <SettingsDisclosure label={t('settings.common.advancedToggle')}>
          <div className={css.fieldGrid}>
            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={timeoutInputId}>
                {t('settings.web.routing.timeoutMs')}
              </label>
              <SettingsInput
                id={timeoutInputId}
                type="number"
                mono
                min={3000}
                max={180000}
                value={timeoutDraft}
                disabled={!state.writable || busyAction !== null}
                onChange={e => setTimeoutDraft(e.target.value)}
                onBlur={() =>
                  commitNumberField(
                    'requestTimeoutMs',
                    timeoutDraft,
                    formValues.requestTimeoutMs,
                    3000,
                    180000,
                  )
                }
              />
            </div>

            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={openaiContextId}>
                {t('settings.web.advanced.openaiContext')}
              </label>
              <SettingsSelect
                id={openaiContextId}
                value={formValues.openaiSearchContextSize ?? 'medium'}
                disabled={!state.writable || busyAction !== null}
                onChange={e => {
                  void updateField(
                    'openaiSearchContextSize',
                    e.target.value as 'low' | 'medium' | 'high',
                  )
                }}
              >
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
              </SettingsSelect>
            </div>

            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={claudeMaxUsesId}>
                {t('settings.web.advanced.claudeMaxUses')}
              </label>
              <SettingsInput
                id={claudeMaxUsesId}
                type="number"
                mono
                min={1}
                max={10}
                value={claudeMaxUsesDraft}
                disabled={!state.writable || busyAction !== null}
                onChange={e => setClaudeMaxUsesDraft(e.target.value)}
                onBlur={() =>
                  commitNumberField(
                    'claudeMaxUses',
                    claudeMaxUsesDraft,
                    formValues.claudeMaxUses,
                    1,
                    10,
                  )
                }
              />
            </div>

            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={bochaFreshnessId}>
                {t('settings.web.advanced.bochaFreshness')}
              </label>
              <SettingsSelect
                id={bochaFreshnessId}
                value={formValues.bochaFreshness ?? 'noLimit'}
                disabled={!state.writable || busyAction !== null}
                onChange={e => {
                  void updateField(
                    'bochaFreshness',
                    e.target.value as SettingsWebFormValues['bochaFreshness'],
                  )
                }}
              >
                <option value="noLimit">noLimit</option>
                <option value="oneDay">oneDay</option>
                <option value="oneWeek">oneWeek</option>
                <option value="oneMonth">oneMonth</option>
                <option value="oneYear">oneYear</option>
              </SettingsSelect>
            </div>

            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={tavilyDepthId}>
                {t('settings.web.advanced.tavilyDepth')}
              </label>
              <SettingsSelect
                id={tavilyDepthId}
                value={formValues.tavilySearchDepth ?? 'basic'}
                disabled={!state.writable || busyAction !== null}
                onChange={e => {
                  void updateField('tavilySearchDepth', e.target.value as 'basic' | 'advanced')
                }}
              >
                <option value="basic">basic</option>
                <option value="advanced">advanced</option>
              </SettingsSelect>
            </div>

            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={searxngLangId}>
                {t('settings.web.advanced.searxngLang')}
              </label>
              <SettingsInput
                id={searxngLangId}
                mono
                value={searxngLangDraft}
                disabled={!state.writable || busyAction !== null}
                onChange={e => setSearxngLangDraft(e.target.value)}
                onBlur={() =>
                  commitStringField(
                    'searxngLanguage',
                    searxngLangDraft,
                    formValues.searxngLanguage,
                  )
                }
              />
            </div>

            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={searxngCatId}>
                {t('settings.web.advanced.searxngCategories')}
              </label>
              <SettingsInput
                id={searxngCatId}
                mono
                value={searxngCatDraft}
                disabled={!state.writable || busyAction !== null}
                onChange={e => setSearxngCatDraft(e.target.value)}
                onBlur={() =>
                  commitStringField(
                    'searxngCategories',
                    searxngCatDraft,
                    formValues.searxngCategories,
                  )
                }
              />
            </div>
          </div>

          <SettingsRow
            label={t('settings.web.advanced.tavilyIncludeAnswer')}
            control={
              <SettingsToggle
                checked={Boolean(formValues.tavilyIncludeAnswer)}
                disabled={!state.writable || busyAction !== null}
                ariaLabel={t('settings.web.advanced.tavilyIncludeAnswer')}
                onChange={checked => {
                  void updateField('tavilyIncludeAnswer', checked)
                }}
              />
            }
          />

          <div className={css.fieldGrid}>
            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={geminiModelId}>
                {`${t('settings.web.grounding.gemini')} · ${t('settings.web.advanced.model')}`}
              </label>
              <SettingsInput
                id={geminiModelId}
                mono
                value={geminiModelDraft}
                disabled={!state.writable || busyAction !== null}
                onChange={e => setGeminiModelDraft(e.target.value)}
                onBlur={() =>
                  commitStringField('geminiModel', geminiModelDraft, formValues.geminiModel)
                }
              />
            </div>
            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={geminiBaseUrlId}>
                {`${t('settings.web.grounding.gemini')} · ${t('settings.web.advanced.baseUrl')}`}
              </label>
              <SettingsInput
                id={geminiBaseUrlId}
                type="url"
                mono
                value={geminiBaseUrlDraft}
                disabled={!state.writable || busyAction !== null}
                onChange={e => setGeminiBaseUrlDraft(e.target.value)}
                onBlur={() =>
                  commitStringField('geminiBaseURL', geminiBaseUrlDraft, formValues.geminiBaseURL)
                }
              />
            </div>

            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={openaiModelId}>
                {`${t('settings.web.grounding.openai')} · ${t('settings.web.advanced.model')}`}
              </label>
              <SettingsInput
                id={openaiModelId}
                mono
                value={openaiModelDraft}
                disabled={!state.writable || busyAction !== null}
                onChange={e => setOpenaiModelDraft(e.target.value)}
                onBlur={() =>
                  commitStringField('openaiModel', openaiModelDraft, formValues.openaiModel)
                }
              />
            </div>
            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={openaiBaseUrlId}>
                {`${t('settings.web.grounding.openai')} · ${t('settings.web.advanced.baseUrl')}`}
              </label>
              <SettingsInput
                id={openaiBaseUrlId}
                type="url"
                mono
                value={openaiBaseUrlDraft}
                disabled={!state.writable || busyAction !== null}
                onChange={e => setOpenaiBaseUrlDraft(e.target.value)}
                onBlur={() =>
                  commitStringField('openaiBaseURL', openaiBaseUrlDraft, formValues.openaiBaseURL)
                }
              />
            </div>

            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={claudeModelId}>
                {`${t('settings.web.grounding.claude')} · ${t('settings.web.advanced.model')}`}
              </label>
              <SettingsInput
                id={claudeModelId}
                mono
                value={claudeModelDraft}
                disabled={!state.writable || busyAction !== null}
                onChange={e => setClaudeModelDraft(e.target.value)}
                onBlur={() =>
                  commitStringField('claudeModel', claudeModelDraft, formValues.claudeModel)
                }
              />
            </div>
            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={claudeBaseUrlId}>
                {`${t('settings.web.grounding.claude')} · ${t('settings.web.advanced.baseUrl')}`}
              </label>
              <SettingsInput
                id={claudeBaseUrlId}
                type="url"
                mono
                value={claudeBaseUrlDraft}
                disabled={!state.writable || busyAction !== null}
                onChange={e => setClaudeBaseUrlDraft(e.target.value)}
                onBlur={() =>
                  commitStringField('claudeBaseURL', claudeBaseUrlDraft, formValues.claudeBaseURL)
                }
              />
            </div>

            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={openrouterModelId}>
                {`${t('settings.web.grounding.openrouter')} · ${t('settings.web.advanced.model')}`}
              </label>
              <SettingsInput
                id={openrouterModelId}
                mono
                value={openrouterModelDraft}
                disabled={!state.writable || busyAction !== null}
                onChange={e => setOpenrouterModelDraft(e.target.value)}
                onBlur={() =>
                  commitStringField(
                    'openrouterModel',
                    openrouterModelDraft,
                    formValues.openrouterModel,
                  )
                }
              />
            </div>
            <div className={css.fieldCell}>
              <label className={css.fieldCellLabel} htmlFor={openrouterBaseUrlId}>
                {`${t('settings.web.grounding.openrouter')} · ${t('settings.web.advanced.baseUrl')}`}
              </label>
              <SettingsInput
                id={openrouterBaseUrlId}
                type="url"
                mono
                value={openrouterBaseUrlDraft}
                disabled={!state.writable || busyAction !== null}
                onChange={e => setOpenrouterBaseUrlDraft(e.target.value)}
                onBlur={() =>
                  commitStringField(
                    'openrouterBaseURL',
                    openrouterBaseUrlDraft,
                    formValues.openrouterBaseURL,
                  )
                }
              />
            </div>
          </div>
        </SettingsDisclosure>
      </SettingsCard>

      {/* 5. Recent Searches */}
      <SettingsCard title={t('settings.web.recent.title')}>
        {recentSearches.length === 0 ? (
          <SettingsEmptyState message={t('settings.web.recent.empty')} />
        ) : (
          <div className={css.itemList}>
            {recentSearches.map((item, idx) => (
              <div key={`${item.timestamp}-${String(idx)}`} className={css.itemRow}>
                <div className={css.itemHeader}>
                  <div className={css.itemMain}>
                    <div className={css.itemTitleRow}>
                      <span className={css.itemTitle}>{item.queryPreview}</span>
                      <SettingsBadge
                        tone={
                          item.status === 'ok'
                            ? 'success'
                            : item.status === 'error'
                              ? 'danger'
                              : 'warn'
                        }
                        dot
                      >
                        {item.status === 'ok'
                          ? t('settings.budget.records.statusOk')
                          : item.status === 'error'
                            ? t('settings.budget.records.statusError')
                            : t('settings.budget.records.statusAborted')}
                      </SettingsBadge>
                    </div>
                    <span className={css.itemSub}>
                      {t('settings.web.route.testSuccess', {
                        provider: item.resolvedProviderId,
                        count: item.sourceCount,
                        duration: item.durationMs,
                      })}
                    </span>
                    {item.errorMessage && <span className={css.itemSub}>{item.errorMessage}</span>}
                  </div>
                  <span className={css.itemSub}>{formatShortTime(item.timestamp)}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </SettingsCard>
    </div>
  )
}
