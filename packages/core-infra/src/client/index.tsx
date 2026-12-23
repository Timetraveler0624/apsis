import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import {
  clampAutoCompactionThresholdRatio,
  DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO,
  MAX_AUTO_COMPACTION_THRESHOLD_RATIO,
  MIN_AUTO_COMPACTION_THRESHOLD_RATIO,
} from '../compaction-policy.js'
import type {
  ApsisCoreInfraSnapshot,
  ApsisMultiplexSseFrame,
  CoreInfraEditableSettings,
  ModelRouteConfig,
} from '../types.js'

import {
  en,
  LOCALE_DICTS,
  LOCALE_NS,
  zh,
  type CoreInfraLocaleKey,
} from './locales.js'
import {
  createUiModeClientBridge,
  registerReturnToApsisSidebarAction,
  registerUiModeClientEntries,
} from './ui-mode-client.js'
import {
  createReturnToApsisSidebarButton,
  UiModeSettingsBanner,
} from './ui-mode-views.js'

export { en as localeEn, LOCALE_DICTS, LOCALE_NS, zh as localeZh, type CoreInfraLocaleKey }
export {
  APSIS_SIDEBAR_SLOT_NAME,
  createUiModeClientBridge,
  isApsisShellActive,
  registerReturnToApsisSidebarAction,
  registerUiModeClientEntries,
  RETURN_TO_APSIS_SIDEBAR_ENTRY_ID,
  RETURN_TO_APSIS_SIDEBAR_ENTRY_ORDER,
  SIDEBAR_FOOTER_ACTION_SLOT_NAME,
  UI_MODE_ENDPOINT,
  UI_MODE_SHORTCUT_DEFAULTS,
  UI_MODE_SHORTCUT_ID,
  UI_MODE_SLASH_COMMAND_NAME,
  type UiModeClientBridge,
  type UiModeClientState,
} from './ui-mode-client.js'
export {
  ApsisOrbitalIcon,
  createReturnToApsisSidebarButton,
  UiModeSettingsBanner,
  type ReturnToApsisSidebarButtonProps,
  type UiModeSettingsBannerProps,
} from './ui-mode-views.js'

const MULTIPLEX_STREAM_ENDPOINT = '/api/apsis/stream'
const MULTIPLEX_SNAPSHOT_ENDPOINT = '/api/apsis/snapshot'
const CORE_SNAPSHOT_ENDPOINT = '/api/apsis/core-infra/snapshot'
const COMPACTION_CLEAR_ERROR_ENDPOINT = '/api/apsis/core-infra/compaction/clear-error'
const SETTINGS_FORM_ID = 'apsis-core-infra'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'apsis.coreInfra': CoreInfraLocaleKey
  }
}

export interface ApsisCoreInfraClientService {
  readonly store: SnapshotStore<ApsisCoreInfraSnapshot | null>
  /**
   * Obtain a reactive `SnapshotStore` fed by the single multiplexed `/api/apsis/stream` connection
   * (preventing HTTP/1.1 connection-pool exhaustion across multiple plugins).
   */
  topicStore<T>(topic: string, fallbackSnapshotUrl?: string): SnapshotStore<T | null>
  refresh(topic?: string): Promise<void>
  clearCompactionError(sessionId: string): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisCoreInfraClient: ApsisCoreInfraClientService
  }
}

interface CatalogProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly { readonly id: string; readonly name: string }[]
}

function encodeModelRoute(route: ModelRouteConfig | undefined): string {
  if (!route || !route.provider || !route.model) return ''
  return `${route.provider}::${route.model}`
}

function decodeModelRoute(encoded: string): ModelRouteConfig {
  if (!encoded) return { provider: '', model: '' }
  const sep = encoded.indexOf('::')
  if (sep === -1) return { provider: '', model: '' }
  return {
    provider: encoded.slice(0, sep),
    model: encoded.slice(sep + 2),
  }
}

export const name = 'apsis-core-infra-client'
export const inject = ['slots', 'locale', 'configForms', 'remote']

export function apply(ctx: Context): () => void {
  const topicStores = new Map<string, SnapshotStore<unknown>>()
  const topicRevisions = new Map<string, number>()
  let disposed = false
  let eventSource: EventSource | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined

  const applyTopicEnvelope = (topic: string, revision: number, data: unknown): void => {
    // Never overwrite valid snapshot data when a producer emitted `{ error }` without `data`
    if (data === undefined) return
    const prevRev = topicRevisions.get(topic) ?? 0
    if (revision < prevRev) return
    topicRevisions.set(topic, revision)
    const target = topicStores.get(topic)
    target?.set(data)
  }

  const getOrCreateTopicStore = <T,>(
    topic: string,
    fallbackSnapshotUrl?: string,
  ): SnapshotStore<T | null> => {
    let existing = topicStores.get(topic) as SnapshotStore<T | null> | undefined
    if (!existing) {
      existing = createSnapshotStore<T | null>(null)
      topicStores.set(topic, existing as SnapshotStore<unknown>)
      void fetchTopicOnce(topic, fallbackSnapshotUrl)
    }
    return existing
  }

  const fetchTopicOnce = async (topic: string, fallbackUrl?: string): Promise<void> => {
    try {
      const envelopeUrl = `${MULTIPLEX_SNAPSHOT_ENDPOINT}?topic=${encodeURIComponent(topic)}`
      const resp = await fetch(envelopeUrl, { credentials: 'same-origin' })
      if (disposed) return
      if (resp.ok) {
        const payload = (await resp.json()) as {
          revision?: unknown
          data?: unknown
          error?: unknown
        }
        if (disposed || !payload || typeof payload !== 'object') return
        if (typeof payload.revision === 'number' && payload.data !== undefined) {
          applyTopicEnvelope(topic, payload.revision, payload.data)
        }
        return
      }

      // Standalone fallback URL only when multiplex topic endpoint is unavailable AND no newer SSE frame arrived
      if (fallbackUrl && !topicRevisions.has(topic)) {
        const fbResp = await fetch(fallbackUrl, { credentials: 'same-origin' })
        if (!fbResp.ok || disposed || topicRevisions.has(topic)) return
        const fbPayload = (await fbResp.json()) as unknown
        if (disposed || topicRevisions.has(topic)) return
        topicStores.get(topic)?.set(fbPayload)
      }
    } catch {
      // Ignore transient bootstrap fetch errors; multiplexed SSE stream will sync
    }
  }

  const refreshAll = async (topic?: string): Promise<void> => {
    if (topic) {
      await fetchTopicOnce(topic)
      return
    }
    try {
      const resp = await fetch(MULTIPLEX_SNAPSHOT_ENDPOINT, { credentials: 'same-origin' })
      if (!resp.ok || disposed) return
      const body = (await resp.json()) as {
        topics?: Record<string, { revision: number; data?: unknown }>
      }
      if (disposed || !body.topics) return
      for (const [topicName, env] of Object.entries(body.topics)) {
        getOrCreateTopicStore<unknown>(topicName)
        applyTopicEnvelope(topicName, env.revision, env.data)
      }
    } catch {
      // Ignore transient errors
    }
  }

  const connectStream = (): void => {
    if (disposed || typeof EventSource === 'undefined') return
    eventSource?.close()
    const es = new EventSource(MULTIPLEX_STREAM_ENDPOINT, { withCredentials: true })
    eventSource = es

    es.onmessage = ev => {
      if (disposed) return
      try {
        const frame = JSON.parse(ev.data as string) as ApsisMultiplexSseFrame
        if (!frame || typeof frame !== 'object') return
        if (frame.type === 'welcome' && frame.topics) {
          for (const [topicName, env] of Object.entries(frame.topics)) {
            getOrCreateTopicStore<unknown>(topicName)
            applyTopicEnvelope(topicName, env.revision, env.data)
          }
        } else if (frame.type === 'topic' && typeof frame.topic === 'string') {
          getOrCreateTopicStore<unknown>(frame.topic)
          applyTopicEnvelope(frame.topic, frame.revision, frame.data)
        }
      } catch {
        // Ignore malformed frame
      }
    }

    es.onerror = () => {
      es.close()
      if (disposed || reconnectTimer !== undefined) return
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined
        connectStream()
      }, 2500)
    }
  }

  const coreStore = getOrCreateTopicStore<ApsisCoreInfraSnapshot>('core-infra', CORE_SNAPSHOT_ENDPOINT)
  connectStream()

  const clearCompactionError = async (sessionId: string): Promise<void> => {
    const trimmed = sessionId.trim()
    if (!trimmed) return
    const res = await fetch(COMPACTION_CLEAR_ERROR_ENDPOINT, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: trimmed }),
    })
    if (!res.ok) {
      throw new Error(`Failed to clear compaction error (${String(res.status)})`)
    }
    await refreshAll('core-infra')
  }

  const clientService: ApsisCoreInfraClientService = {
    store: coreStore,
    topicStore: getOrCreateTopicStore,
    refresh: refreshAll,
    clearCompactionError,
  }
  ctx.provide('apsisCoreInfraClient', clientService)
  ctx.slots.provideRoot({ hooks: { apsisCoreInfra: coreStore } })

  ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'apsis-core-infra: locale')
  const t = ctx.locale.bind(LOCALE_NS)

  const uiModeBridge = createUiModeClientBridge()
  void uiModeBridge.syncMode()
  registerUiModeClientEntries({ ctx, t, bridge: uiModeBridge })

  const ReturnToApsisSidebarButton = createReturnToApsisSidebarButton({
    bridge: uiModeBridge,
    t,
  })
  const disposeSidebarAction = registerReturnToApsisSidebarAction({
    slots: ctx.slots,
    component: ReturnToApsisSidebarButton,
  })

  const form = ctx.configForms.get<CoreInfraEditableSettings>(SETTINGS_FORM_ID)
  const subscribeForm = (listener: () => void): (() => void) => form.subscribe(listener)
  const getFormSnapshot = () => form.getSnapshot()

  const CoreInfraSettingsPanel: React.FC<{ readonly close?: () => void }> = (props) => {
    const infraSnap = useSyncExternalStore(coreStore.subscribe, coreStore.getSnapshot)
    const formSnap = useSyncExternalStore(subscribeForm, getFormSnapshot)
    const [catalogGroups, setCatalogGroups] = useState<readonly CatalogProviderGroup[]>([])
    const [showAdvanced, setShowAdvanced] = useState(false)

    useEffect(() => {
      let active = true
      const loadCatalog = async (): Promise<void> => {
        try {
          const remoteSession = (
            ctx.remote as unknown as {
              session?: {
                modelCatalog(): Promise<
                  | { ok: true; value: { groups: readonly CatalogProviderGroup[] } }
                  | { ok: false }
                >
              }
            }
          ).session
          if (!remoteSession) return
          const res = await remoteSession.modelCatalog()
          if (active && res.ok && Array.isArray(res.value.groups)) {
            setCatalogGroups(res.value.groups)
          }
        } catch {
          // Ignore catalog load errors
        }
      }
      void loadCatalog()
      return () => {
        active = false
      }
    }, [])

    const normalizeNonEmptyRoute = (
      route: ModelRouteConfig | null | undefined,
    ): ModelRouteConfig | undefined => {
      if (!route) return undefined
      const provider = typeof route.provider === 'string' ? route.provider.trim() : ''
      const model = typeof route.model === 'string' ? route.model.trim() : ''
      return provider && model ? { provider, model } : undefined
    }
    const values: Partial<CoreInfraEditableSettings> = formSnap.value ?? {}
    const auxiliaryEncoded = encodeModelRoute(
      normalizeNonEmptyRoute(values.auxiliaryModel) ??
        normalizeNonEmptyRoute(values.organizerModel) ??
        normalizeNonEmptyRoute(values.judgeModel) ??
        normalizeNonEmptyRoute(infraSnap?.modelSlots.auxiliary?.configured) ??
        normalizeNonEmptyRoute(infraSnap?.modelSlots.organizer.configured) ??
        normalizeNonEmptyRoute(infraSnap?.modelSlots.judge.configured),
    )
    const saveUnifiedAuxiliaryModel = (next: ModelRouteConfig): void => {
      const ops = [
        { op: 'set' as const, path: ['auxiliaryModel'] as const, value: next },
        { op: 'unset' as const, path: ['organizerModel'] as const },
        { op: 'unset' as const, path: ['judgeModel'] as const },
      ]
      const formWithMutate = form as unknown as {
        mutate?(
          mutations: readonly {
            readonly op: 'set' | 'unset'
            readonly path: readonly string[]
            readonly value?: unknown
          }[],
        ): Promise<boolean>
      }
      if (typeof formWithMutate.mutate === 'function') {
        void formWithMutate.mutate(ops)
        return
      }
      void form.set('auxiliaryModel', next)
    }
    const cooldownVal = values.yieldCooldownMs ?? infraSnap?.scheduler.yieldCooldownMs ?? 1500
    const maxConcVal = values.maxConcurrentTasks ?? infraSnap?.scheduler.maxConcurrent ?? 1
    const committedThresholdRatio = clampAutoCompactionThresholdRatio(
      values.autoCompactionThresholdRatio ??
        infraSnap?.compaction?.autoThresholdRatio ??
        DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO,
    )
    const committedThresholdPct = Math.round(committedThresholdRatio * 100)
    const defaultThresholdPct = Math.round(DEFAULT_AUTO_COMPACTION_THRESHOLD_RATIO * 100)
    const [thresholdDraftPct, setThresholdDraftPct] = useState<number>(committedThresholdPct)
    const [savingThreshold, setSavingThreshold] = useState(false)
    const [thresholdError, setThresholdError] = useState<string | null>(null)
    const latestCommittedThresholdPctRef = useRef<number>(committedThresholdPct)
    latestCommittedThresholdPctRef.current = committedThresholdPct
    const lastCommittedThresholdPctRef = useRef<number>(committedThresholdPct)

    useEffect(() => {
      setThresholdDraftPct(committedThresholdPct)
      lastCommittedThresholdPctRef.current = committedThresholdPct
    }, [committedThresholdPct])

    const commitThresholdPct = (nextPct: number): void => {
      const clampedRatio = clampAutoCompactionThresholdRatio(nextPct / 100)
      const nextRoundedPct = Math.round(clampedRatio * 100)
      setThresholdDraftPct(nextRoundedPct)
      if (nextRoundedPct === lastCommittedThresholdPctRef.current) return
      lastCommittedThresholdPctRef.current = nextRoundedPct
      setSavingThreshold(true)
      setThresholdError(null)
      void Promise.resolve(form.set('autoCompactionThresholdRatio', clampedRatio))
        .then(accepted => {
          if (accepted === false) {
            throw new Error('Failed to save auto-compaction threshold')
          }
        })
        .catch(err => {
          // Restore from the latest authoritative form/snapshot value (never stale pre-request
          // closure state) so cross-tab updates arriving during a conflict are not overwritten.
          const latestFormRatio = form.getSnapshot().value?.autoCompactionThresholdRatio
          const latestSnapRatio = coreStore.getSnapshot()?.compaction?.autoThresholdRatio
          const latestPct = Math.round(
            clampAutoCompactionThresholdRatio(
              latestFormRatio ?? latestSnapRatio ?? latestCommittedThresholdPctRef.current / 100,
            ) * 100,
          )
          lastCommittedThresholdPctRef.current = latestPct
          setThresholdDraftPct(latestPct)
          setThresholdError(err instanceof Error ? err.message : String(err))
        })
        .finally(() => {
          setSavingThreshold(false)
        })
    }

    const auxiliaryEffective =
      infraSnap?.modelSlots.auxiliary?.effective ??
      infraSnap?.modelSlots.organizer.effective ??
      infraSnap?.modelSlots.judge.effective

    const cardStyle: React.CSSProperties = {
      padding: '16px',
      borderRadius: '10px',
      border: '1px solid var(--dsw-alias-border-def, rgba(128,128,128,0.22))',
      marginBottom: '16px',
    }

    const selectStyle: React.CSSProperties = {
      width: '100%',
      padding: '8px 10px',
      borderRadius: '6px',
      border: '1px solid var(--dsw-alias-border-def, rgba(128,128,128,0.3))',
      background: 'var(--dsw-alias-bg-layer-1, transparent)',
      color: 'inherit',
      marginTop: '6px',
    }

    const renderModelOptions = () => (
      <>
        <option value="">{t('followDefaultOption')}</option>
        {catalogGroups.map(group => (
          <optgroup key={group.id} label={group.name}>
            {group.models.map(m => (
              <option key={`${group.id}::${m.id}`} value={`${group.id}::${m.id}`}>
                {m.name || m.id} ({group.id})
              </option>
            ))}
          </optgroup>
        ))}
      </>
    )

    const scheduler = infraSnap?.scheduler
    const usage = infraSnap?.usage.totals
    const lastError = infraSnap?.lastError
    const statusText = scheduler?.foregroundBusy
      ? t('statusYielding')
      : scheduler?.yieldCooldownActive
        ? t('statusCooldown')
        : t('statusIdle')

    return (
      <div style={{ maxWidth: '720px', padding: '8px 4px', lineHeight: 1.55 }}>
        <h2 style={{ margin: '0 0 4px', fontSize: '18px', fontWeight: 600 }}>{t('title')}</h2>
        <p style={{ margin: '0 0 18px', opacity: 0.75, fontSize: '13px' }}>{t('subtitle')}</p>

        <UiModeSettingsBanner
          bridge={uiModeBridge}
          t={t}
          cardStyle={cardStyle}
          {...(props.close ? { onClose: props.close } : {})}
        />

        {lastError && (
          <div
            style={{
              padding: '8px 12px',
              borderRadius: '8px',
              marginBottom: '14px',
              fontSize: '12px',
              border: '1px solid rgba(220, 80, 80, 0.35)',
              background: 'rgba(220, 80, 80, 0.08)',
            }}
          >
            <span style={{ display: 'inline-block', width: 7, height: 7, borderRadius: '50%', background: '#e05252', marginRight: 8 }} />
            <strong>{t('lastErrorPrefix')} ({lastError.where}):</strong> {lastError.message}
          </div>
        )}

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 12px', fontSize: '14px', fontWeight: 600 }}>{t('groupModels')}</h3>
          <div>
            <div style={{ fontSize: '13px', fontWeight: 500 }}>{t('auxiliaryLabel')}</div>
            <div style={{ fontSize: '12px', opacity: 0.7 }}>{t('auxiliaryHint')}</div>
            <select
              style={selectStyle}
              value={auxiliaryEncoded}
              onChange={e => saveUnifiedAuxiliaryModel(decodeModelRoute(e.target.value))}
            >
              {renderModelOptions()}
            </select>
            {auxiliaryEffective?.source === 'default_fallback' && (
              <div style={{ fontSize: '12px', opacity: 0.78, marginTop: '4px' }}>
                {t('fallbackEffectiveNotice')}
                <code>{auxiliaryEffective.provider}/{auxiliaryEffective.model}</code>
              </div>
            )}
          </div>

          <div style={{ marginTop: '14px' }}>
            <button
              type="button"
              onClick={() => setShowAdvanced(v => !v)}
              style={{
                background: 'none',
                border: 'none',
                padding: 0,
                color: 'inherit',
                opacity: 0.8,
                cursor: 'pointer',
                fontSize: '12px',
                textDecoration: 'underline',
              }}
            >
              {showAdvanced ? '▾ ' : '▸ '}
              {t('advancedGroup')}
            </button>
            {showAdvanced && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginTop: '10px' }}>
                <label style={{ fontSize: '12px' }}>
                  {t('yieldCooldownLabel')}
                  <input
                    type="number"
                    min={0}
                    max={60000}
                    step={100}
                    style={selectStyle}
                    value={cooldownVal}
                    onChange={e => void form.set('yieldCooldownMs', Number(e.target.value) || 0)}
                  />
                </label>
                <label style={{ fontSize: '12px' }}>
                  {t('maxConcurrentLabel')}
                  <input
                    type="number"
                    min={1}
                    max={8}
                    style={selectStyle}
                    value={maxConcVal}
                    onChange={e => void form.set('maxConcurrentTasks', Math.max(1, Number(e.target.value) || 1))}
                  />
                </label>
              </div>
            )}
          </div>
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 10px', fontSize: '14px', fontWeight: 600 }}>{t('compactionGroup')}</h3>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
            <span style={{ fontSize: '13px', fontWeight: 500 }}>{t('compactionThresholdLabel')}</span>
            <strong style={{ fontSize: '13px', fontVariantNumeric: 'tabular-nums' }}>{`${String(thresholdDraftPct)}%`}</strong>
          </div>
          <div style={{ fontSize: '12px', opacity: 0.72, marginBottom: '10px' }}>{t('compactionThresholdHint')}</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <input
              type="range"
              min={Math.round(MIN_AUTO_COMPACTION_THRESHOLD_RATIO * 100)}
              max={Math.round(MAX_AUTO_COMPACTION_THRESHOLD_RATIO * 100)}
              step={1}
              value={thresholdDraftPct}
              disabled={savingThreshold}
              style={{ flex: 1 }}
              aria-label={t('compactionThresholdLabel')}
              onChange={e => setThresholdDraftPct(Number(e.target.value))}
              onPointerUp={e => commitThresholdPct(Number((e.target as HTMLInputElement).value))}
              onMouseUp={e => commitThresholdPct(Number((e.target as HTMLInputElement).value))}
              onTouchEnd={e => commitThresholdPct(Number((e.target as HTMLInputElement).value))}
              onKeyUp={e => commitThresholdPct(Number((e.target as HTMLInputElement).value))}
              onBlur={e => commitThresholdPct(Number(e.target.value))}
            />
            <button
              type="button"
              disabled={
                savingThreshold ||
                (thresholdDraftPct === defaultThresholdPct &&
                  committedThresholdPct === defaultThresholdPct)
              }
              onClick={() => commitThresholdPct(defaultThresholdPct)}
              style={{
                padding: '4px 10px',
                borderRadius: '6px',
                border: '1px solid var(--dsw-alias-border-def, rgba(128,128,128,0.3))',
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
                fontSize: '12px',
              }}
            >
              {t('compactionResetDefault')}
            </button>
          </div>
          {thresholdError && (
            <div role="alert" style={{ marginTop: '6px', fontSize: '12px', color: 'var(--dsw-alias-danger, #d9534f)' }}>
              {thresholdError}
            </div>
          )}
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 10px', fontSize: '14px', fontWeight: 600 }}>{t('schedulerGroup')}</h3>
          <div style={{ fontSize: '13px', marginBottom: '8px' }}>{statusText}</div>
          <div style={{ display: 'flex', gap: '24px', fontSize: '13px', opacity: 0.85 }}>
            <span>
              {t('runningTasks')}: <strong>{scheduler?.runningTasks.length ?? 0}</strong>
            </span>
            <span>
              {t('queuedTasks')}: <strong>{scheduler?.queuedTasks.length ?? 0}</strong>
            </span>
          </div>
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 10px', fontSize: '14px', fontWeight: 600 }}>{t('ledgerGroup')}</h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '8px', fontSize: '13px' }}>
            <div>
              {t('totalCalls')}: <strong>{usage?.callCount ?? 0}</strong>
            </div>
            <div>
              {t('estimatedCost')}: <strong>${(usage?.estimatedCostUsd ?? 0).toFixed(4)}</strong>
            </div>
            <div>
              {t('totalInputTokens')}: <strong>{(usage?.totalInputTokens ?? 0).toLocaleString()}</strong>
            </div>
            <div>
              {t('cacheHitTokens')}: <strong>{(usage?.cacheReadTokens ?? 0).toLocaleString()}</strong>
            </div>
            <div>
              {t('totalOutputTokens')}: <strong>{(usage?.outputTokens ?? 0).toLocaleString()}</strong>
            </div>
          </div>
          <div style={{ fontSize: '11px', opacity: 0.65, marginTop: '8px' }}>{t('estimatedCostNote')}</div>
        </section>
      </div>
    )
  }

  const disposeSettingsSection = ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'apsis-core-infra',
        order: 75,
        label: () => t('title'),
        locale: LOCALE_NS,
      },
      CoreInfraSettingsPanel,
    ),
  )

  return () => {
    disposed = true
    disposeSidebarAction()
    disposeSettingsSection()
    uiModeBridge.dispose()
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
    eventSource?.close()
    eventSource = null
    topicStores.clear()
    topicRevisions.clear()
  }
}

export default {
  name,
  inject,
  apply,
}
