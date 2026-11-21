import React, { useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ApsisWebProvidersSnapshot,
  FallbackThirdPartyChoice,
  WebProvidersClientActionRequest,
  WebProvidersEditableSettings,
  WebRouteResolution,
  WebSearchTestResult,
} from '../types.js'

interface OptionalCoreInfraStreamClient {
  topicStore<T>(topic: string, fallbackSnapshotUrl?: string): SnapshotStore<T | null>
  refresh(topic?: string): Promise<void>
}

const SNAPSHOT_ENDPOINT = '/api/apsis/web/snapshot'
const ACTIONS_ENDPOINT = '/api/apsis/web/actions'
const SETTINGS_FORM_ID = 'apsis-web-providers'
export const LOCALE_NS = 'apsis.webProviders' as const

export type WebProvidersLocaleKey =
  | 'title'
  | 'subtitle'
  | 'enableWebSearchLabel'
  | 'enableWebSearchHint'
  | 'preferNativeLabel'
  | 'fallbackLabel'
  | 'fallbackAuto'
  | 'routeCardTitle'
  | 'activeSearchProvider'
  | 'activeFetchProvider'
  | 'fetchHealthyTag'
  | 'resolvedBackend'
  | 'providersCardTitle'
  | 'statusReady'
  | 'statusUnconfigured'
  | 'statusDisabled'
  | 'thirdPartyCardTitle'
  | 'saveKeyButton'
  | 'clearKeyButton'
  | 'testButton'
  | 'searxngUrlLabel'
  | 'searxngPlaceholder'
  | 'recentCardTitle'
  | 'noRecentSearches'
  | 'claudeOauthNotice'
  | 'lastErrorPrefix'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'apsis.webProviders': WebProvidersLocaleKey
  }
}

export interface ApsisWebProvidersClientService {
  readonly store: SnapshotStore<ApsisWebProvidersSnapshot | null>
  refresh(): Promise<void>
  invokeAction<R = unknown>(request: WebProvidersClientActionRequest): Promise<R>
  setCredential(ref: string, value: string): Promise<void>
  unsetCredential(ref: string): Promise<void>
  probeRoute(llmProvider?: string): Promise<WebRouteResolution>
  testSearch(options?: {
    readonly providerId?: string
    readonly query?: string
    readonly llmProvider?: string
  }): Promise<WebSearchTestResult>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisWebProvidersClient: ApsisWebProvidersClientService
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface RootHooks {
    apsisWeb: SnapshotStore<ApsisWebProvidersSnapshot | null>
  }
}

const zh: Record<WebProvidersLocaleKey, string> = {
  title: '联网搜索与原生检索路由',
  subtitle: '统一管理 apsis-auto 防歧义智能路由、御三家与 OpenRouter 幕后原生联网（路线 A）以及博查 / Tavily / Brave / SearXNG 第三方引擎。',
  enableWebSearchLabel: '启用联网搜索能力（web_search）',
  enableWebSearchHint: '关闭此项仅隐藏搜索工具并保持 ctx.web 总线活跃，本地免费网页抓取（web_fetch）始终不受影响。',
  preferNativeLabel: '优先复用当前对话模型的原生联网能力（DeepSeek / Gemini / OpenAI / Claude 标准 API Key / OpenRouter）',
  fallbackLabel: '其他 42+ 模型与自定义中转的默认第三方回退源',
  fallbackAuto: '自动挑选首个已配置的第三方引擎（博查 → Tavily → Brave → SearXNG）',
  routeCardTitle: '当前生效联网路由',
  activeSearchProvider: '搜索总线配置',
  activeFetchProvider: '网页抓取后端',
  fetchHealthyTag: '本地免费抓取正常',
  resolvedBackend: '实际解析后端',
  providersCardTitle: '全部已注册搜索源状态',
  statusReady: '已就绪',
  statusUnconfigured: '未配置密钥/地址',
  statusDisabled: '已关闭',
  thirdPartyCardTitle: '第三方搜索引擎密钥与地址',
  saveKeyButton: '安全保存密钥',
  clearKeyButton: '清除',
  testButton: '连通性测试',
  searxngUrlLabel: '自建 SearXNG 实例地址',
  searxngPlaceholder: '例如 http://127.0.0.1:8080',
  recentCardTitle: '最近联网记录',
  noRecentSearches: '本次启动尚未发起联网搜索。',
  claudeOauthNotice: '安全守则：claude-web-search 仅接受标准 ANTHROPIC_API_KEY，严禁读取个人订阅 OAuth 令牌。',
  lastErrorPrefix: '最近联网告警',
}

const en: Record<WebProvidersLocaleKey, string> = {
  title: 'Web Search & Native Grounding Router',
  subtitle:
    'Manage apsis-auto routing, Route-A model-native grounding (Gemini, OpenAI, Claude API-key-only, OpenRouter :online), and third-party search engines (Bocha, Tavily, Brave, SearXNG).',
  enableWebSearchLabel: 'Enable web search tool (web_search)',
  enableWebSearchHint:
    'Disabling hides web_search cleanly without unloading ctx.web; free local web_fetch remains unaffected.',
  preferNativeLabel:
    'Prefer native search of the active conversation model (DeepSeek / Gemini / OpenAI / Claude API key / OpenRouter)',
  fallbackLabel: 'Fallback third-party engine for all other 42+ providers & custom gateways',
  fallbackAuto: 'Auto-pick first configured third-party engine (Bocha → Tavily → Brave → SearXNG)',
  routeCardTitle: 'Effective Search Routing',
  activeSearchProvider: 'Configured Search Provider',
  activeFetchProvider: 'Configured Fetch Provider',
  fetchHealthyTag: 'Local HTTP Fetch Ready',
  resolvedBackend: 'Resolved Backend',
  providersCardTitle: 'Registered Search Providers',
  statusReady: 'Ready',
  statusUnconfigured: 'Not Configured',
  statusDisabled: 'Disabled',
  thirdPartyCardTitle: 'Third-Party Search Credentials & Endpoints',
  saveKeyButton: 'Save Key',
  clearKeyButton: 'Clear',
  testButton: 'Test',
  searxngUrlLabel: 'Self-hosted SearXNG Base URL',
  searxngPlaceholder: 'e.g. http://127.0.0.1:8080',
  recentCardTitle: 'Recent Web Searches',
  noRecentSearches: 'No web searches recorded since startup.',
  claudeOauthNotice:
    'Security guard: claude-web-search accepts standard ANTHROPIC_API_KEY only and strictly refuses personal OAuth grants.',
  lastErrorPrefix: 'Last Web Search Notice',
}

export const name = 'apsis-web-providers-client'
export const inject = ['locale', 'slots', 'configForms']

export function apply(ctx: Context): () => void {
  let disposed = false
  const store = createSnapshotStore<ApsisWebProvidersSnapshot | null>(null)
  let activeInfraClient: OptionalCoreInfraStreamClient | undefined
  let detachImmediate: (() => void) | undefined

  const bindInfraStream = (infraClient: OptionalCoreInfraStreamClient): (() => void) => {
    activeInfraClient = infraClient
    const upstream = infraClient.topicStore<ApsisWebProvidersSnapshot>('web', SNAPSHOT_ENDPOINT)
    const cur = upstream.getSnapshot()
    if (cur !== null) store.set(cur)
    return upstream.subscribe(() => {
      if (disposed) return
      const latest = upstream.getSnapshot()
      if (latest !== null) store.set(latest)
    })
  }

  const existingInfra = (
    ctx as unknown as { get(k: 'apsisCoreInfraClient'): OptionalCoreInfraStreamClient | undefined }
  ).get('apsisCoreInfraClient')
  if (existingInfra) {
    detachImmediate = bindInfraStream(existingInfra)
  }

  ctx.inject(['apsisCoreInfraClient' as never], child => {
    child.effect(() => {
      const injected = (
        child as unknown as {
          get(k: 'apsisCoreInfraClient'): OptionalCoreInfraStreamClient | undefined
        }
      ).get('apsisCoreInfraClient')
      if (!injected) return () => {}
      detachImmediate?.()
      detachImmediate = undefined
      const unsub = bindInfraStream(injected)
      return () => {
        unsub()
        if (activeInfraClient === injected) {
          activeInfraClient = undefined
        }
      }
    })
  })

  const refreshSnapshot = async (): Promise<void> => {
    if (activeInfraClient) {
      await activeInfraClient.refresh('web')
      return
    }
    try {
      const resp = await fetch(SNAPSHOT_ENDPOINT, { credentials: 'same-origin' })
      if (!resp.ok || disposed) return
      const data = (await resp.json()) as ApsisWebProvidersSnapshot
      if (!disposed) store.set(data)
    } catch {
      // Ignore transient refresh failures
    }
  }

  if (!activeInfraClient) {
    void refreshSnapshot()
  }

  const invokeAction = async <R = unknown>(request: WebProvidersClientActionRequest): Promise<R> => {
    const resp = await fetch(ACTIONS_ENDPOINT, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    })
    const payload = (await resp.json().catch(() => ({}))) as {
      ok?: boolean
      result?: R
      error?: string
      code?: string
    }
    if (!resp.ok || payload.ok === false) {
      const err = new Error(payload.error || `HTTP ${String(resp.status)} calling ${request.action}`)
      if (payload.code) {
        ;(err as Error & { code?: string }).code = payload.code
      }
      throw err
    }
    await refreshSnapshot()
    return payload.result as R
  }

  ctx.provide('apsisWebProvidersClient', {
    store,
    refresh: refreshSnapshot,
    invokeAction,
    setCredential: async (ref, value) => {
      await invokeAction({ action: 'set_credential', ref, value })
    },
    unsetCredential: async ref => {
      await invokeAction({ action: 'unset_credential', ref })
    },
    probeRoute: llmProvider =>
      invokeAction<WebRouteResolution>({
        action: 'probe_route',
        ...(llmProvider ? { llmProvider } : {}),
      }),
    testSearch: opts =>
      invokeAction<WebSearchTestResult>({
        action: 'test_search',
        ...(opts?.providerId ? { providerId: opts.providerId } : {}),
        ...(opts?.query ? { query: opts.query } : {}),
        ...(opts?.llmProvider ? { llmProvider: opts.llmProvider } : {}),
      }),
  })
  ctx.slots.provideRoot({ hooks: { apsisWeb: store } })

  ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'apsis-web-providers: locale')
  const t = ctx.locale.bind(LOCALE_NS)
  const form = ctx.configForms.get<WebProvidersEditableSettings>(SETTINGS_FORM_ID)
  const subscribeForm = (listener: () => void): (() => void) => form.subscribe(listener)
  const getFormSnapshot = () => form.getSnapshot()

  const WebProvidersSettingsPanel: React.FC = () => {
    const snap = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const formSnap = useSyncExternalStore(subscribeForm, getFormSnapshot)
    const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({})
    const [feedback, setFeedback] = useState<string | null>(null)
    const [busyId, setBusyId] = useState<string | null>(null)

    const values: Partial<WebProvidersEditableSettings> = formSnap.value ?? {}
    const enableWebSearch = values.enableWebSearch ?? snap?.enableWebSearch ?? true
    const preferNative = values.preferNativeModelSearch ?? snap?.preferNativeModelSearch ?? true
    const fallbackChoice: FallbackThirdPartyChoice =
      values.fallbackThirdPartyProvider ?? snap?.fallbackThirdPartyProvider ?? 'auto'
    const searxngBaseURL = values.searxngBaseURL ?? ''

    const cardStyle: React.CSSProperties = {
      padding: '16px',
      borderRadius: '10px',
      border: '1px solid var(--dsw-alias-border-def, rgba(128,128,128,0.22))',
      marginBottom: '16px',
    }

    const inputStyle: React.CSSProperties = {
      width: '100%',
      padding: '7px 10px',
      borderRadius: '6px',
      border: '1px solid var(--dsw-alias-border-def, rgba(128,128,128,0.3))',
      background: 'transparent',
      color: 'inherit',
      fontSize: '13px',
      boxSizing: 'border-box',
    }

    const buttonStyle: React.CSSProperties = {
      padding: '5px 10px',
      borderRadius: '6px',
      border: '1px solid rgba(128,128,128,0.35)',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
      fontSize: '12px',
      flexShrink: 0,
    }

    const saveKey = async (ref: string): Promise<void> => {
      const draft = (keyDrafts[ref] ?? '').trim()
      if (!draft) return
      setBusyId(ref)
      setFeedback(null)
      try {
        await invokeAction({ action: 'set_credential', ref, value: draft })
        setKeyDrafts(prev => ({ ...prev, [ref]: '' }))
        setFeedback(`Saved ${ref}`)
      } catch (err) {
        setFeedback(err instanceof Error ? err.message : String(err))
      } finally {
        setBusyId(null)
      }
    }

    const clearKey = async (ref: string): Promise<void> => {
      setBusyId(ref)
      setFeedback(null)
      try {
        await invokeAction({ action: 'unset_credential', ref })
        setFeedback(`Cleared ${ref}`)
      } catch (err) {
        setFeedback(err instanceof Error ? err.message : String(err))
      } finally {
        setBusyId(null)
      }
    }

    const runTest = async (providerId: string): Promise<void> => {
      setBusyId(`test:${providerId}`)
      setFeedback(null)
      try {
        const res = await invokeAction<WebSearchTestResult>({
          action: 'test_search',
          providerId,
          query: 'DeepSeek Harness',
        })
        setFeedback(
          `[${res.resolvedProviderId ?? res.providerId}] OK · ${String(res.sourceCount)} sources (${String(res.durationMs)}ms)`,
        )
      } catch (err) {
        setFeedback(err instanceof Error ? err.message : String(err))
      } finally {
        setBusyId(null)
      }
    }

    const keyTargets = [
      { id: 'bocha', label: 'Bocha / 博查', ref: values.bochaApiKeyEnv || 'BOCHA_API_KEY' },
      { id: 'tavily', label: 'Tavily', ref: values.tavilyApiKeyEnv || 'TAVILY_API_KEY' },
      { id: 'brave', label: 'Brave Search', ref: values.braveApiKeyEnv || 'BRAVE_API_KEY' },
    ]

    return (
      <div style={{ maxWidth: '760px', padding: '4px 0' }}>
        <div style={{ marginBottom: '16px' }}>
          <h2 style={{ margin: '0 0 6px', fontSize: '18px', fontWeight: 600 }}>{t('title')}</h2>
          <p style={{ margin: 0, fontSize: '13px', opacity: 0.78 }}>{t('subtitle')}</p>
        </div>

        {snap?.lastError && (
          <div
            style={{
              ...cardStyle,
              borderColor: 'rgba(217, 119, 6, 0.45)',
              fontSize: '12px',
            }}
          >
            <strong>{t('lastErrorPrefix')}:</strong> {snap.lastError.message}
          </div>
        )}

        <section style={cardStyle}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
              <input
                type="checkbox"
                checked={enableWebSearch}
                onChange={e => {
                  void form.set('enableWebSearch', e.target.checked)
                }}
              />
              <strong>{t('enableWebSearchLabel')}</strong>
            </label>
            <div style={{ fontSize: '12px', opacity: 0.72, marginTop: '-6px' }}>{t('enableWebSearchHint')}</div>

            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
              <input
                type="checkbox"
                checked={preferNative}
                onChange={e => {
                  void form.set('preferNativeModelSearch', e.target.checked)
                }}
              />
              <span>{t('preferNativeLabel')}</span>
            </label>

            <div>
              <div style={{ fontSize: '12px', opacity: 0.8, marginBottom: '6px' }}>{t('fallbackLabel')}</div>
              <select
                style={inputStyle}
                value={fallbackChoice}
                onChange={e => {
                  void form.set('fallbackThirdPartyProvider', e.target.value as FallbackThirdPartyChoice)
                }}
              >
                <option value="auto">{t('fallbackAuto')}</option>
                <option value="bocha">bocha — Bocha / 博查搜索</option>
                <option value="tavily">tavily — Tavily Search</option>
                <option value="brave">brave — Brave Web Search</option>
                <option value="searxng">searxng — Self-hosted SearXNG</option>
              </select>
            </div>
          </div>
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 10px', fontSize: '14px', fontWeight: 600 }}>{t('routeCardTitle')}</h3>
          <div style={{ fontSize: '13px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <div>
              {t('activeSearchProvider')}: <code>{snap?.activeWebSearchProvider ?? 'apsis-auto'}</code>
            </div>
            <div>
              {t('activeFetchProvider')}: <code>{snap?.activeWebFetchProvider ?? 'http'}</code>{' '}
              {snap?.fetchHealthy && <span style={{ fontSize: '11px', opacity: 0.8 }}>[{t('fetchHealthyTag')}]</span>}
            </div>
            <div>
              {t('resolvedBackend')}:{' '}
              <code>{snap?.currentRoute.resolvedProviderId ?? 'none'}</code>{' '}
              <span style={{ fontSize: '12px', opacity: 0.75 }}>({snap?.currentRoute.reason ?? '...'})</span>
            </div>
          </div>
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 10px', fontSize: '14px', fontWeight: 600 }}>{t('thirdPartyCardTitle')}</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {keyTargets.map(target => {
              const status = snap?.providers.find(p => p.id === target.id)
              return (
                <div
                  key={target.id}
                  style={{ display: 'grid', gridTemplateColumns: '140px 1fr auto auto auto', gap: '8px', alignItems: 'center' }}
                >
                  <div style={{ fontSize: '13px' }}>
                    <strong>{target.label}</strong>
                    <div style={{ fontSize: '11px', opacity: 0.7 }}>
                      {status?.configured ? t('statusReady') : t('statusUnconfigured')}
                    </div>
                  </div>
                  <input
                    style={inputStyle}
                    type="password"
                    placeholder={target.ref}
                    value={keyDrafts[target.ref] ?? ''}
                    onChange={e => setKeyDrafts(prev => ({ ...prev, [target.ref]: e.target.value }))}
                  />
                  <button
                    type="button"
                    style={buttonStyle}
                    disabled={busyId !== null || !(keyDrafts[target.ref] ?? '').trim()}
                    onClick={() => {
                      void saveKey(target.ref)
                    }}
                  >
                    {t('saveKeyButton')}
                  </button>
                  <button
                    type="button"
                    style={buttonStyle}
                    disabled={busyId !== null || !status?.configured}
                    onClick={() => {
                      void clearKey(target.ref)
                    }}
                  >
                    {t('clearKeyButton')}
                  </button>
                  <button
                    type="button"
                    style={buttonStyle}
                    disabled={busyId !== null || !status?.ready}
                    onClick={() => {
                      void runTest(target.id)
                    }}
                  >
                    {t('testButton')}
                  </button>
                </div>
              )
            })}

            <div style={{ marginTop: '6px' }}>
              <div style={{ fontSize: '12px', opacity: 0.8, marginBottom: '4px' }}>{t('searxngUrlLabel')}</div>
              <div style={{ display: 'flex', gap: '8px' }}>
                <input
                  style={inputStyle}
                  placeholder={t('searxngPlaceholder')}
                  value={searxngBaseURL}
                  onChange={e => {
                    void form.set('searxngBaseURL', e.target.value)
                  }}
                />
                <button
                  type="button"
                  style={buttonStyle}
                  disabled={busyId !== null || !searxngBaseURL.trim()}
                  onClick={() => {
                    void runTest('searxng')
                  }}
                >
                  {t('testButton')}
                </button>
              </div>
            </div>

            {feedback && <div style={{ fontSize: '12px', opacity: 0.9 }}>{feedback}</div>}
          </div>
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 10px', fontSize: '14px', fontWeight: 600 }}>{t('providersCardTitle')}</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {(snap?.providers ?? []).map(p => (
              <div
                key={p.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '12px',
                  padding: '8px 10px',
                  borderRadius: '8px',
                  border: '1px solid rgba(128,128,128,0.18)',
                  fontSize: '12px',
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div>
                    <strong>{p.title}</strong> <code>({p.id})</code>
                  </div>
                  <div style={{ opacity: 0.72, marginTop: '2px', wordBreak: 'break-all' }}>
                    {p.model ? `model: ${p.model} · ` : ''}
                    {p.credentialRef ? `ref: ${p.credentialRef}` : p.endpoint ?? p.kind}
                  </div>
                  {p.note && <div style={{ opacity: 0.78, marginTop: '2px' }}>{p.note}</div>}
                </div>
                <span style={{ flexShrink: 0, fontWeight: 500 }}>
                  {!p.enabled ? t('statusDisabled') : p.ready ? t('statusReady') : t('statusUnconfigured')}
                </span>
              </div>
            ))}
          </div>
          <div style={{ fontSize: '11px', opacity: 0.72, marginTop: '10px' }}>{t('claudeOauthNotice')}</div>
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 8px', fontSize: '14px', fontWeight: 600 }}>{t('recentCardTitle')}</h3>
          {(snap?.recentSearches ?? []).length === 0 ? (
            <div style={{ fontSize: '12px', opacity: 0.72 }}>{t('noRecentSearches')}</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px' }}>
              {(snap?.recentSearches ?? []).slice(0, 6).map((item, idx) => (
                <div key={`${String(item.timestamp)}-${String(idx)}`}>
                  <code>{item.resolvedProviderId}</code> · {item.status} · {String(item.sourceCount)} sources (
                  {String(item.durationMs)}ms) — {item.queryPreview}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    )
  }

  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'apsis-web-providers',
        order: 75,
        label: () => t('title'),
        locale: LOCALE_NS,
      },
      WebProvidersSettingsPanel,
    ),
  )

  return () => {
    disposed = true
    detachImmediate?.()
    detachImmediate = undefined
  }
}

export default {
  name,
  inject,
  apply,
}
