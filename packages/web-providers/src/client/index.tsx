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

import {
  en,
  LOCALE_DICTS,
  LOCALE_NS,
  zh,
  type WebProvidersLocaleKey,
} from './locales.js'

export { en as localeEn, LOCALE_DICTS, LOCALE_NS, zh as localeZh, type WebProvidersLocaleKey }

interface OptionalCoreInfraStreamClient {
  topicStore<T>(topic: string, fallbackSnapshotUrl?: string): SnapshotStore<T | null>
  refresh(topic?: string): Promise<void>
}

const SNAPSHOT_ENDPOINT = '/api/apsis/web/snapshot'
const ACTIONS_ENDPOINT = '/api/apsis/web/actions'
const SETTINGS_FORM_ID = 'apsis-web-providers'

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

export const name = 'apsis-web-providers-client'
export const inject = ['locale', 'slots', 'configForms']

export function apply(ctx: Context): () => void {
  let disposed = false
  const store = createSnapshotStore<ApsisWebProvidersSnapshot | null>(null)
  let activeInfraClient: OptionalCoreInfraStreamClient | undefined
  let detachImmediate: (() => void) | undefined
  let sourceEpoch = 0
  let directFetchAbort: AbortController | null = null

  const invalidateDirectFetches = (): void => {
    sourceEpoch += 1
    if (directFetchAbort) {
      directFetchAbort.abort()
      directFetchAbort = null
    }
  }

  const bindInfraStream = (infraClient: OptionalCoreInfraStreamClient): (() => void) => {
    invalidateDirectFetches()
    const myEpoch = sourceEpoch
    activeInfraClient = infraClient
    const upstream = infraClient.topicStore<ApsisWebProvidersSnapshot>('web', SNAPSHOT_ENDPOINT)
    const cur = upstream.getSnapshot()
    if (cur !== null && !disposed && activeInfraClient === infraClient && sourceEpoch === myEpoch) {
      store.set(cur)
    }
    return upstream.subscribe(() => {
      if (disposed || activeInfraClient !== infraClient || sourceEpoch !== myEpoch) return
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
          sourceEpoch += 1
        }
      }
    })
  })

  const refreshSnapshot = async (): Promise<void> => {
    if (disposed) return
    if (activeInfraClient) {
      await activeInfraClient.refresh('web')
      return
    }
    invalidateDirectFetches()
    const myEpoch = sourceEpoch
    const ctrl = new AbortController()
    directFetchAbort = ctrl
    try {
      const resp = await fetch(SNAPSHOT_ENDPOINT, {
        credentials: 'same-origin',
        signal: ctrl.signal,
      })
      if (!resp.ok || disposed || activeInfraClient !== undefined || myEpoch !== sourceEpoch || ctrl.signal.aborted) {
        return
      }
      const data = (await resp.json()) as ApsisWebProvidersSnapshot
      if (disposed || activeInfraClient !== undefined || myEpoch !== sourceEpoch || ctrl.signal.aborted) {
        return
      }
      const prev = store.getSnapshot()
      if (
        prev !== null &&
        typeof prev.revision === 'number' &&
        typeof data?.revision === 'number' &&
        data.revision < prev.revision
      ) {
        return
      }
      store.set(data)
    } catch {
      // Ignore transient refresh failures or aborted superseded requests
    } finally {
      if (directFetchAbort === ctrl) {
        directFetchAbort = null
      }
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
    const allowDeepSeekCrossModel =
      values.allowDeepSeekCrossModelSearch ?? snap?.allowDeepSeekCrossModelSearch ?? true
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
        setFeedback(`${t('savedKeyFeedback')}${ref}`)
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
        setFeedback(`${t('clearedKeyFeedback')}${ref}`)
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
          query: 'Apsis',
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
      { id: 'bocha', label: 'Bocha', ref: values.bochaApiKeyEnv || 'BOCHA_API_KEY' },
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

            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
              <input
                type="checkbox"
                checked={allowDeepSeekCrossModel}
                onChange={e => {
                  void form.set('allowDeepSeekCrossModelSearch', e.target.checked)
                }}
              />
              <span>{t('fields.allowDeepSeekCrossModelSearch')}</span>
            </label>
            <div style={{ fontSize: '12px', opacity: 0.72, marginTop: '-6px' }}>
              {t('fields.allowDeepSeekCrossModelSearch.hint')}
            </div>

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
                <option value="deepseek-search-api">deepseek-search-api — DeepSeek Search API</option>
                <option value="bocha">bocha — Bocha</option>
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
    invalidateDirectFetches()
    detachImmediate?.()
    detachImmediate = undefined
  }
}

export default {
  name,
  inject,
  apply,
}
