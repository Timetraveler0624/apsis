import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import type {
  ApsisWebProviderStatusLike,
  ApsisWebRouteResolutionLike,
  ApsisWebSearchTestResultLike,
} from '../../chat/apsis-stores.js'
import type { ApsisShellLocaleKey, ShellTranslate } from '../../i18n.js'
import { FieldHelpTip } from '../../shared/FieldHelpTip.js'
import type { SettingsWebFormValues } from '../types.js'
import opsCss from './OpsSections.module.css'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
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

interface NativeChannelDisplayDef {
  readonly id: string
  readonly label: string
}

const NATIVE_CHANNEL_ORDER: readonly NativeChannelDisplayDef[] = [
  { id: 'deepseek-search-api', label: 'DeepSeek' },
  { id: 'gemini-grounding', label: 'Gemini' },
  { id: 'openai-web-search', label: 'OpenAI' },
  { id: 'claude-web-search', label: 'Claude' },
  { id: 'openrouter-online', label: 'OpenRouter' },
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

function isValidHttpUrlInput(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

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

export function formatWebProviderName(
  providerId: string | null | undefined,
  t: ShellTranslate,
): string {
  switch (providerId) {
    case 'deepseek-search-api':
      return 'DeepSeek'
    case 'gemini-grounding':
      return 'Gemini'
    case 'openai-web-search':
      return 'OpenAI'
    case 'claude-web-search':
      return 'Claude'
    case 'openrouter-online':
      return 'OpenRouter'
    case 'bocha':
      return t('settings.web.thirdParty.bocha')
    case 'tavily':
      return t('settings.web.thirdParty.tavily')
    case 'brave':
      return t('settings.web.thirdParty.brave')
    case 'searxng':
      return 'SearXNG'
    case 'apsis-auto':
      return t('settings.web.status.autoRouter')
    default:
      return providerId && providerId.trim().length > 0
        ? providerId
        : t('settings.common.unconfigured')
  }
}

export function formatWebRouteReason(
  route: ApsisWebRouteResolutionLike,
  t: ShellTranslate,
): string {
  const providerName = formatWebProviderName(route.resolvedProviderId, t)
  switch (route.kind) {
    case 'disabled':
      return t('settings.web.route.reasonDisabled')
    case 'deepseek-native':
      return t('settings.web.route.reasonDeepSeek', {
        llm: route.llmProvider ?? 'DeepSeek',
      })
    case 'model-grounding':
      return t('settings.web.route.reasonModelGrounding', {
        llm: route.llmProvider ?? providerName,
        provider: providerName,
      })
    case 'third-party':
      return t('settings.web.route.reasonThirdParty', {
        provider: providerName,
      })
    case 'explicit-provider':
      return route.resolvedProviderId
        ? t('settings.web.route.reasonExplicit', { provider: providerName })
        : t('settings.web.route.reasonExplicitNotReady', {
            provider: formatWebProviderName(route.requestedProvider, t),
          })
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
  readonly disabled: boolean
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
  disabled,
  busy,
  onSaveKey,
  onClearKey,
  onTest,
  t,
}: ThirdPartyCredentialRowProps): ReactNode {
  const inputId = useId()
  const [draft, setDraft] = useState('')
  const draftRef = useRef('')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const configured = Boolean(status?.configured)
  const ready = !disabled && Boolean(status?.ready)
  const controlDisabled = disabled || busy

  const submitDraft = (): void => {
    const submitted = draftRef.current.trim()
    if (!submitted || controlDisabled) return
    void onSaveKey(credentialRef, submitted).then(ok => {
      if (!mountedRef.current) return
      if (ok && draftRef.current.trim() === submitted) {
        draftRef.current = ''
        setDraft('')
      }
    })
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    const nativeEv = event.nativeEvent as KeyboardEvent & { readonly keyCode?: number }
    if (nativeEv.isComposing || nativeEv.keyCode === 229) return
    if (event.key === 'Enter') {
      event.preventDefault()
      submitDraft()
    }
  }

  return (
    <div className={css.itemRow} data-apsis-web-engine={engine.id}>
      <div className={css.itemHeader}>
        <div className={css.itemMain}>
          <div className={css.itemTitleRow}>
            <label className={css.itemTitle} htmlFor={inputId}>
              {t(engine.labelKey)}
            </label>
            <SettingsBadge tone={ready ? 'success' : 'neutral'} dot>
              {ready
                ? t('settings.common.ready')
                : configured
                  ? t('settings.common.configured')
                  : t('settings.common.unconfigured')}
            </SettingsBadge>
          </div>
        </div>

        <div className={css.itemActions}>
          <SettingsButton
            size="sm"
            variant="default"
            disabled={controlDisabled || !configured}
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
          disabled={controlDisabled}
          placeholder={t('settings.models.providers.apiKeyPlaceholder')}
          onChange={e => {
            const nextVal = e.target.value
            draftRef.current = nextVal
            setDraft(nextVal)
          }}
          onKeyDown={handleKeyDown}
        />
        <SettingsButton
          size="sm"
          variant="default"
          disabled={controlDisabled || !draft.trim()}
          onClick={submitDraft}
        >
          {t('settings.models.providers.saveKey')}
        </SettingsButton>
        {configured && (
          <SettingsButton
            size="sm"
            variant="default"
            disabled={controlDisabled}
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

export function WebSearchSection({
  adapter,
  t: explicitT,
  onSaved,
  onClearSaved,
}: SettingsSectionProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const state = useSettingsObservable(adapter.web.state)
  const { snapshot, formValues } = state

  const searxngUrlId = useId()
  const searxngErrorId = useId()
  const enableLabelId = useId()
  const preferNativeLabelId = useId()
  const deepseekKeyInputId = useId()
  const deepseekReuseLabelId = useId()
  const preferredEngineId = useId()

  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [searxngError, setSearxngError] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<ApsisWebSearchTestResultLike | null>(null)
  const [searxngDraft, setSearxngDraft] = useState(formValues.searxngBaseURL ?? '')
  const [deepseekDraft, setDeepseekDraft] = useState('')
  const deepseekDraftRef = useRef('')

  const mountedRef = useRef(true)
  const busyActionRef = useRef<string | null>(null)
  const savedSeqRef = useRef(0)
  const searxngDraftRef = useRef(formValues.searxngBaseURL ?? '')
  const searxngDirtyRef = useRef(false)
  const prevCommittedSearxngRef = useRef((formValues.searxngBaseURL ?? '').trim())
  const lastCommittedSearxngRef = useRef((formValues.searxngBaseURL ?? '').trim())
  const inFlightSearxngCommitRef = useRef<Promise<boolean> | null>(null)
  const inFlightSearxngValueRef = useRef<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const setBusy = (next: string | null): void => {
    busyActionRef.current = next
    setBusyAction(next)
  }

  useEffect(() => {
    const nextRaw = formValues.searxngBaseURL ?? ''
    const nextTrimmed = nextRaw.trim()
    if (nextTrimmed === prevCommittedSearxngRef.current) return
    prevCommittedSearxngRef.current = nextTrimmed
    lastCommittedSearxngRef.current = nextTrimmed
    if (!searxngDirtyRef.current && !inFlightSearxngCommitRef.current) {
      searxngDraftRef.current = nextRaw
      setSearxngDraft(nextRaw)
      setSearxngError(null)
    }
  }, [formValues.searxngBaseURL])

  const enableWebSearch = formValues.enableWebSearch ?? snapshot?.enableWebSearch ?? true
  const preferNativeModelSearch =
    formValues.preferNativeModelSearch ?? snapshot?.preferNativeModelSearch ?? true
  const allowDeepSeekCrossModelSearch =
    formValues.allowDeepSeekCrossModelSearch ?? snapshot?.allowDeepSeekCrossModelSearch ?? true
  const fallbackThirdPartyProvider =
    formValues.fallbackThirdPartyProvider ?? snapshot?.fallbackThirdPartyProvider ?? 'auto'
  const deepseekStatus = useMemo(
    () => findProviderStatus(snapshot?.providers, 'deepseek-search-api'),
    [snapshot?.providers],
  )
  const deepseekApiKeyRef = deepseekStatus?.credentialRef?.trim() || 'DEEPSEEK_API_KEY'
  const deepseekApiKeyConfigured = Boolean(snapshot?.deepseekApiKeyConfigured)
  const deepseekCrossModelEligible =
    snapshot?.deepseekCrossModelEligible ?? deepseekApiKeyConfigured
  const deepseekCrossModelReady =
    enableWebSearch && deepseekCrossModelEligible && allowDeepSeekCrossModelSearch
  const thirdPartyDisabled = !state.writable || !enableWebSearch
  const activeRoute: ApsisWebRouteResolutionLike | null = snapshot?.currentRoute ?? null

  const waitForPendingSearxngCommit = async (): Promise<boolean> => {
    const pending = inFlightSearxngCommitRef.current
    if (!pending) return true
    return pending
  }

  const runMutatingAction = async (
    name: string,
    fn: () => Promise<void>,
    options?: { readonly awaitSearxngCommit?: boolean },
  ): Promise<boolean> => {
    if (busyActionRef.current !== null) return false
    const seq = ++savedSeqRef.current
    setBusy(name)
    setActionError(null)
    onClearSaved?.()
    let searxngCommitFailed = false
    try {
      if (options?.awaitSearxngCommit && inFlightSearxngCommitRef.current) {
        const commitOk = await inFlightSearxngCommitRef.current.catch(() => false)
        if (!commitOk) {
          searxngCommitFailed = true
        }
      }
      await fn()
      if (!mountedRef.current) return true
      if (!searxngCommitFailed && savedSeqRef.current === seq) {
        onSaved?.()
      }
      return true
    } catch (err) {
      if (!mountedRef.current) return false
      savedSeqRef.current += 1
      setActionError(err instanceof Error ? err.message : String(err))
      onClearSaved?.()
      return false
    } finally {
      if (mountedRef.current && busyActionRef.current === name) {
        setBusy(null)
      }
    }
  }

  const updateField = async <K extends keyof SettingsWebFormValues>(
    field: K,
    value: SettingsWebFormValues[K],
  ): Promise<boolean> => {
    if (field === 'enableWebSearch' && value === false) {
      setTestResult(null)
      setSearxngError(null)
    }
    return runMutatingAction(
      `field:${String(field)}`,
      async () => {
        await adapter.web.updateField(field, value)
      },
      { awaitSearxngCommit: field !== 'searxngBaseURL' },
    )
  }

  const handleRetryRefresh = async (): Promise<void> => {
    if (busyActionRef.current !== null) return
    setBusy('retry')
    setActionError(null)
    try {
      await adapter.web.refresh()
    } catch (err) {
      if (!mountedRef.current) return
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current && busyActionRef.current === 'retry') {
        setBusy(null)
      }
    }
  }

  const handleTestSearch = async (explicitProviderId?: string): Promise<void> => {
    if (!enableWebSearch || busyActionRef.current !== null) return
    const requestedProvider = activeRoute?.requestedProvider?.trim()
    const targetProviderId =
      explicitProviderId ??
      (requestedProvider && requestedProvider !== 'apsis-auto' ? requestedProvider : undefined)
    const actionKey = targetProviderId ? `test:${targetProviderId}` : 'test'
    setBusy(actionKey)
    setActionError(null)
    setTestResult(null)
    try {
      const commitOk = await waitForPendingSearxngCommit()
      if (!mountedRef.current) return
      const targetsSearxng =
        targetProviderId === 'searxng' ||
        (!targetProviderId && activeRoute?.resolvedProviderId === 'searxng')
      if (!commitOk && targetsSearxng) {
        return
      }
      const result = await adapter.web.testSearch({
        ...(targetProviderId ? { providerId: targetProviderId } : {}),
        query: 'Apsis',
      })
      if (!mountedRef.current) return
      setTestResult(result)
    } catch (err) {
      if (!mountedRef.current) return
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current && busyActionRef.current === actionKey) {
        setBusy(null)
      }
    }
  }

  const handleSaveKey = async (ref: string, value: string): Promise<boolean> =>
    runMutatingAction(`key:${ref}`, async () => {
      await adapter.web.setCredential(ref, value)
    })

  const handleClearKey = async (ref: string): Promise<void> => {
    await runMutatingAction(`unset:${ref}`, async () => {
      await adapter.web.unsetCredential(ref)
    })
  }

  const commitSearxngUrl = (rawValue = searxngDraftRef.current): Promise<boolean> => {
    if (thirdPartyDisabled) return Promise.resolve(false)
    const trimmed = rawValue.trim()

    if (inFlightSearxngCommitRef.current && inFlightSearxngValueRef.current === trimmed) {
      return inFlightSearxngCommitRef.current
    }

    if (!inFlightSearxngCommitRef.current && trimmed === lastCommittedSearxngRef.current) {
      searxngDirtyRef.current = false
      setSearxngError(null)
      return Promise.resolve(true)
    }

    if (trimmed.length > 0 && !isValidHttpUrlInput(trimmed)) {
      onClearSaved?.()
      setSearxngError(t('settings.web.thirdParty.searxngInvalidUrl'))
      return Promise.resolve(false)
    }

    const previousInFlight = inFlightSearxngCommitRef.current
    const seq = ++savedSeqRef.current
    setSearxngError(null)
    setActionError(null)
    onClearSaved?.()
    if (searxngDraftRef.current === rawValue) {
      searxngDraftRef.current = trimmed
      setSearxngDraft(trimmed)
    }

    let promise: Promise<boolean> | null = null
    promise = (async (): Promise<boolean> => {
      try {
        if (previousInFlight) {
          await previousInFlight.catch(() => false)
        }
        if (trimmed === lastCommittedSearxngRef.current) {
          if (searxngDraftRef.current.trim() === trimmed) {
            searxngDirtyRef.current = false
          }
          return true
        }
        await adapter.web.updateField('searxngBaseURL', trimmed)
        lastCommittedSearxngRef.current = trimmed
        prevCommittedSearxngRef.current = trimmed
        if (searxngDraftRef.current.trim() === trimmed) {
          searxngDirtyRef.current = false
        }
        if (!mountedRef.current) return true
        if (savedSeqRef.current === seq) {
          onSaved?.()
        }
        return true
      } catch (err) {
        if (!mountedRef.current) return false
        savedSeqRef.current += 1
        setActionError(err instanceof Error ? err.message : String(err))
        onClearSaved?.()
        return false
      } finally {
        if (inFlightSearxngCommitRef.current === promise) {
          inFlightSearxngCommitRef.current = null
          inFlightSearxngValueRef.current = null
        }
      }
    })()

    inFlightSearxngCommitRef.current = promise
    inFlightSearxngValueRef.current = trimmed
    return promise
  }

  const handleSaveDeepSeekKey = (): void => {
    const submitted = deepseekDraftRef.current.trim()
    if (!submitted || thirdPartyDisabled || busyAction !== null) return
    void handleSaveKey(deepseekApiKeyRef, submitted).then(ok => {
      if (!mountedRef.current) return
      if (ok && deepseekDraftRef.current.trim() === submitted) {
        deepseekDraftRef.current = ''
        setDeepseekDraft('')
      }
    })
  }

  const handleDeepSeekKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    const nativeEv = event.nativeEvent as KeyboardEvent & { readonly keyCode?: number }
    if (nativeEv.isComposing || nativeEv.keyCode === 229) return
    if (event.key === 'Enter') {
      event.preventDefault()
      handleSaveDeepSeekKey()
    }
  }

  const handleSearxngKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    const nativeEv = event.nativeEvent as KeyboardEvent & { readonly keyCode?: number }
    if (nativeEv.isComposing || nativeEv.keyCode === 229) return
    if (event.key === 'Enter') {
      event.preventDefault()
      void commitSearxngUrl(searxngDraftRef.current)
    }
  }

  const readyNativeChannels = useMemo(() => {
    if (!enableWebSearch || !snapshot?.providers) return []
    return NATIVE_CHANNEL_ORDER.filter(ch => {
      const st = findProviderStatus(snapshot.providers, ch.id)
      return Boolean(st?.enabled && st?.ready)
    })
  }, [enableWebSearch, snapshot?.providers])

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

  const statusTone = !enableWebSearch
    ? 'neutral'
    : activeRoute?.resolvedProviderId
      ? 'success'
      : 'warn'

  const statusText = !enableWebSearch
    ? t('settings.web.status.disabled')
    : activeRoute?.resolvedProviderId
      ? t('settings.web.status.currentSource', {
          source: formatWebProviderName(activeRoute.resolvedProviderId, t),
        })
      : t('settings.web.status.unconfigured')

  const activeRouteReason = activeRoute ? formatWebRouteReason(activeRoute, t) : undefined
  const showUnresolvedRouteTip = Boolean(
    enableWebSearch && !activeRoute?.resolvedProviderId && activeRoute?.reason,
  )

  const searxngConfigured = Boolean(searxngStatus?.configured)
  const searxngReady = !thirdPartyDisabled && Boolean(searxngStatus?.ready)

  return (
    <div className={css.sectionStack} data-apsis-settings-section="web">
      <SettingsSectionHeader
        title={t('settings.web.title')}
        subtitle={t('settings.web.subtitle')}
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
              variant="default"
              disabled={busyAction !== null}
              onClick={() => {
                void handleRetryRefresh()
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

      {state.status === 'ready' && !state.writable && (
        <SettingsBanner tone="info">{t('settings.common.readOnly')}</SettingsBanner>
      )}

      {/* Card 1: Search Policy + Compact Single-Line Status Bar */}
      <SettingsCard title={t('settings.web.routing.title')}>
        <SettingsRow
          label={t('settings.web.routing.enable')}
          labelId={enableLabelId}
          helpTip={t('settings.web.routing.enableDesc')}
          helpTipTestId="settings-web-enable-help"
          control={
            <SettingsToggle
              checked={enableWebSearch}
              disabled={!state.writable || busyAction !== null}
              ariaLabelledBy={enableLabelId}
              data-testid="web-enable-toggle"
              onChange={checked => {
                void updateField('enableWebSearch', checked)
              }}
            />
          }
        />

        <SettingsRow
          label={t('settings.web.routing.preferNative')}
          labelId={preferNativeLabelId}
          helpTip={t('settings.web.routing.preferNativeDesc')}
          helpTipTestId="settings-web-prefer-native-help"
          muted={!enableWebSearch}
          control={
            <SettingsToggle
              checked={preferNativeModelSearch}
              disabled={!state.writable || !enableWebSearch || busyAction !== null}
              ariaLabelledBy={preferNativeLabelId}
              data-testid="web-prefer-native-toggle"
              onChange={checked => {
                void updateField('preferNativeModelSearch', checked)
              }}
            />
          }
        />

        <div
          className={
            enableWebSearch
              ? opsCss.webStatusBar
              : `${opsCss.webStatusBar} ${opsCss.webStatusBarMuted}`
          }
          data-testid="web-status-bar"
        >
          <div className={opsCss.webStatusMain}>
            <SettingsBadge
              tone={statusTone}
              dot
              title={activeRouteReason}
              data-testid="web-status-summary"
            >
              {statusText}
            </SettingsBadge>

            {showUnresolvedRouteTip && activeRouteReason && (
              <FieldHelpTip
                text={activeRouteReason}
                data-testid="web-status-reason-help"
              />
            )}

            {readyNativeChannels.length > 0 && (
              <div className={opsCss.webNativeList} data-testid="web-ready-native-channels">
                <span className={opsCss.metaMuted}>{t('settings.web.status.nativeReady')}</span>
                {readyNativeChannels.map(ch => (
                  <SettingsBadge key={ch.id} tone="neutral" data-apsis-native-channel={ch.id}>
                    {ch.label}
                  </SettingsBadge>
                ))}
              </div>
            )}
          </div>

          <SettingsButton
            size="sm"
            variant="default"
            disabled={!enableWebSearch || busyAction !== null}
            data-testid="web-test-search-btn"
            onClick={() => {
              void handleTestSearch()
            }}
          >
            {busyAction?.startsWith('test')
              ? t('settings.web.route.testing')
              : t('settings.web.route.test')}
          </SettingsButton>
        </div>

        {testResult && enableWebSearch && (
          <div className={opsCss.webTestResultRow} role="status" data-testid="web-test-result">
            <span>
              {t('settings.web.route.testSuccess', {
                provider: formatWebProviderName(
                  testResult.resolvedProviderId ?? testResult.providerId,
                  t,
                ),
                count: testResult.sourceCount,
                duration: testResult.durationMs,
              })}
            </span>
          </div>
        )}
      </SettingsCard>

      {/* Card 2: General Search Engines (fully linked to master switch) */}
      <SettingsCard
        title={t('settings.web.thirdParty.title')}
        description={t('settings.web.thirdParty.desc')}
        className={thirdPartyDisabled ? opsCss.webSectionDisabled : undefined}
        data-testid="settings-web-third-party"
      >
        <div className={opsCss.webPreferredRow}>
          <SettingsRow
            label={t('settings.web.thirdParty.preferredLabel')}
            htmlFor={preferredEngineId}
            muted={thirdPartyDisabled}
            control={
              <SettingsSelect
                id={preferredEngineId}
                value={fallbackThirdPartyProvider}
                disabled={thirdPartyDisabled || busyAction !== null}
                data-testid="web-preferred-engine-select"
                onChange={e => {
                  void updateField(
                    'fallbackThirdPartyProvider',
                    e.target.value as SettingsWebFormValues['fallbackThirdPartyProvider'],
                  )
                }}
              >
                <option value="auto">{t('settings.web.thirdParty.preferredAuto')}</option>
                <option value="deepseek-search-api">DeepSeek</option>
                <option value="bocha">{t('settings.web.thirdParty.bocha')}</option>
                <option value="tavily">{t('settings.web.thirdParty.tavily')}</option>
                <option value="brave">{t('settings.web.thirdParty.brave')}</option>
                <option value="searxng">SearXNG</option>
              </SettingsSelect>
            }
          />
        </div>

        <div className={css.itemList}>
          {/* DeepSeek Search API (reuses Models DEEPSEEK_API_KEY across all models) */}
          <div className={css.itemRow} data-apsis-web-engine="deepseek-search-api">
            <div className={css.itemHeader}>
              <div className={css.itemMain}>
                <div className={css.itemTitleRow}>
                  <span className={css.itemTitle}>
                    {t('settings.web.thirdParty.deepseek')}
                  </span>
                  <FieldHelpTip
                    text={t('settings.web.thirdParty.deepseekHelp')}
                    data-testid="web-deepseek-reuse-help"
                  />
                  <SettingsBadge tone={deepseekCrossModelReady ? 'success' : 'neutral'} dot>
                    {deepseekCrossModelReady
                      ? t('settings.common.ready')
                      : deepseekApiKeyConfigured
                        ? t('settings.common.disabled')
                        : t('settings.common.unconfigured')}
                  </SettingsBadge>
                </div>
              </div>

              <div className={css.itemActions}>
                <div className={opsCss.webDeepSeekToggleWrap}>
                  <span id={deepseekReuseLabelId} className={opsCss.webDeepSeekToggleLabel}>
                    {t('settings.web.thirdParty.deepseekReuse')}
                  </span>
                  <SettingsToggle
                    checked={allowDeepSeekCrossModelSearch}
                    disabled={thirdPartyDisabled || busyAction !== null}
                    ariaLabelledBy={deepseekReuseLabelId}
                    data-testid="web-deepseek-reuse-toggle"
                    onChange={checked => {
                      void updateField('allowDeepSeekCrossModelSearch', checked)
                    }}
                  />
                </div>
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={
                    thirdPartyDisabled || busyAction !== null || !deepseekCrossModelEligible
                  }
                  data-testid="web-deepseek-test-btn"
                  onClick={() => {
                    void handleTestSearch('deepseek-search-api')
                  }}
                >
                  {t('settings.web.route.test')}
                </SettingsButton>
              </div>
            </div>

            {!deepseekApiKeyConfigured && (
              <div className={css.inlineActionRow}>
                <SettingsInput
                  id={deepseekKeyInputId}
                  type="password"
                  autoComplete="off"
                  mono
                  className={css.inlineGrow}
                  value={deepseekDraft}
                  disabled={thirdPartyDisabled || busyAction !== null}
                  placeholder={t('settings.models.providers.apiKeyPlaceholder')}
                  onChange={e => {
                    const nextVal = e.target.value
                    deepseekDraftRef.current = nextVal
                    setDeepseekDraft(nextVal)
                  }}
                  onKeyDown={handleDeepSeekKeyDown}
                />
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={thirdPartyDisabled || busyAction !== null || !deepseekDraft.trim()}
                  onClick={handleSaveDeepSeekKey}
                >
                  {t('settings.models.providers.saveKey')}
                </SettingsButton>
              </div>
            )}
          </div>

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
                disabled={thirdPartyDisabled}
                busy={busyAction !== null}
                onSaveKey={handleSaveKey}
                onClearKey={handleClearKey}
                onTest={providerId => handleTestSearch(providerId)}
                t={t}
              />
            )
          })}

          {/* Self-hosted SearXNG (auto-save on blur / Enter) */}
          <div className={css.itemRow} data-apsis-web-engine="searxng">
            <div className={css.itemHeader}>
              <div className={css.itemMain}>
                <div className={css.itemTitleRow}>
                  <label className={css.itemTitle} htmlFor={searxngUrlId}>
                    {t('settings.web.thirdParty.searxng')}
                  </label>
                  <SettingsBadge tone={searxngReady ? 'success' : 'neutral'} dot>
                    {searxngReady
                      ? t('settings.common.ready')
                      : searxngConfigured
                        ? t('settings.common.configured')
                        : t('settings.common.unconfigured')}
                  </SettingsBadge>
                </div>
              </div>
              <div className={css.itemActions}>
                <SettingsButton
                  size="sm"
                  variant="default"
                  disabled={
                    thirdPartyDisabled ||
                    busyAction !== null ||
                    (!searxngConfigured && !searxngDraft.trim())
                  }
                  onClick={() => {
                    void (async () => {
                      const trimmed = searxngDraftRef.current.trim()
                      if (
                        trimmed !== lastCommittedSearxngRef.current ||
                        inFlightSearxngCommitRef.current
                      ) {
                        const ok = await commitSearxngUrl(trimmed)
                        if (!ok) return
                      }
                      await handleTestSearch('searxng')
                    })()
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
                disabled={thirdPartyDisabled || busyAction !== null}
                aria-invalid={searxngError ? true : undefined}
                aria-describedby={searxngError ? searxngErrorId : undefined}
                placeholder={t('settings.web.thirdParty.searxngPlaceholder')}
                onChange={e => {
                  const nextVal = e.target.value
                  searxngDraftRef.current = nextVal
                  searxngDirtyRef.current = true
                  setSearxngDraft(nextVal)
                  if (searxngError) {
                    const nextTrimmed = nextVal.trim()
                    if (
                      nextTrimmed.length === 0 ||
                      nextTrimmed === lastCommittedSearxngRef.current ||
                      isValidHttpUrlInput(nextTrimmed)
                    ) {
                      setSearxngError(null)
                    }
                  }
                }}
                onBlur={() => {
                  if (!searxngDirtyRef.current) return
                  void commitSearxngUrl()
                }}
                onKeyDown={handleSearxngKeyDown}
              />
            </div>

            {searxngError && (
              <span
                id={searxngErrorId}
                role="alert"
                className={opsCss.shortcutError}
                data-testid="web-searxng-error"
              >
                {searxngError}
              </span>
            )}
          </div>
        </div>
      </SettingsCard>

      {/* Lightweight Recent Searches (only shown when enabled and non-empty) */}
      {enableWebSearch && recentSearches.length > 0 && (
        <SettingsCard title={t('settings.web.recent.title')} data-testid="settings-web-recent">
          <div className={css.itemList}>
            {recentSearches.map((item, idx) => (
              <div key={`${item.timestamp}-${String(idx)}`} className={css.itemRow}>
                <div className={css.itemHeader}>
                  <div className={`${css.itemMain} ${opsCss.webRecentMain}`}>
                    <div className={css.itemTitleRow}>
                      <span className={css.itemTitle}>{item.queryPreview}</span>
                      <SettingsBadge
                        tone={
                          item.status === 'ok'
                            ? 'success'
                            : item.status === 'error'
                              ? 'danger'
                              : 'neutral'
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
                        provider: formatWebProviderName(item.resolvedProviderId, t),
                        count: item.sourceCount,
                        duration: item.durationMs,
                      })}
                    </span>
                    {item.errorMessage && (
                      <span className={`${css.itemSub} ${opsCss.webRecentError}`}>
                        {item.errorMessage}
                      </span>
                    )}
                  </div>
                  <span className={`${css.itemSub} ${opsCss.webRecentTime}`}>
                    {formatShortTime(item.timestamp)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </SettingsCard>
      )}

      <p className={opsCss.subtleNote} data-testid="web-ai-config-hint">
        {t('settings.web.aiConfigHint')}
      </p>
    </div>
  )
}
