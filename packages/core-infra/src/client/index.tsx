import React, { useEffect, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ApsisCoreInfraSnapshot,
  ApsisMultiplexSseFrame,
  CoreInfraEditableSettings,
  ModelRouteConfig,
} from '../types.js'

const MULTIPLEX_STREAM_ENDPOINT = '/api/apsis/stream'
const MULTIPLEX_SNAPSHOT_ENDPOINT = '/api/apsis/snapshot'
const CORE_SNAPSHOT_ENDPOINT = '/api/apsis/core-infra/snapshot'
const SETTINGS_FORM_ID = 'apsis-core-infra'
export const LOCALE_NS = 'apsis.coreInfra' as const

export type CoreInfraLocaleKey =
  | 'title'
  | 'subtitle'
  | 'groupModels'
  | 'organizerLabel'
  | 'organizerHint'
  | 'judgeLabel'
  | 'judgeHint'
  | 'followDefaultOption'
  | 'fallbackEffectiveNotice'
  | 'advancedGroup'
  | 'yieldCooldownLabel'
  | 'maxConcurrentLabel'
  | 'schedulerGroup'
  | 'statusIdle'
  | 'statusYielding'
  | 'statusCooldown'
  | 'runningTasks'
  | 'queuedTasks'
  | 'ledgerGroup'
  | 'totalCalls'
  | 'totalInputTokens'
  | 'cacheHitTokens'
  | 'totalOutputTokens'
  | 'estimatedCost'
  | 'estimatedCostNote'
  | 'lastErrorPrefix'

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
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisCoreInfraClient: ApsisCoreInfraClientService
  }
}

const zh: Record<CoreInfraLocaleKey, string> = {
  title: '后台任务与辅助模型',
  subtitle: '管理忙时让路后台调度、辅助小任务模型槽位与后台 Token 用量账本。',
  groupModels: '辅助模型槽位',
  organizerLabel: '后台整理模型（离线巩固 / 结构化提取）',
  organizerHint: '用于空闲期记忆沉淀与结构化整理，建议绑定高性价比模型；留空则自动跟随默认主模型。',
  judgeLabel: '轻量判断模型（快速路由 / 微摘要）',
  judgeHint: '用于极低延迟选路与交接微摘要；留空则自动跟随默认主模型。',
  followDefaultOption: '自动（跟随全局默认主模型）',
  fallbackEffectiveNotice: '当前跟随主模型运行：',
  advancedGroup: '调度器高级选项',
  yieldCooldownLabel: '前台空闲后恢复等待（毫秒）',
  maxConcurrentLabel: '空闲期最大并发后台任务数',
  schedulerGroup: '后台队列实时状态',
  statusIdle: '空闲待命（可运行后台任务）',
  statusYielding: '前台对话进行中（后台已自动让路）',
  statusCooldown: '前台刚结束（冷却缓冲中）',
  runningTasks: '运行中任务',
  queuedTasks: '排队等待任务',
  ledgerGroup: '后台任务累计用量账本',
  totalCalls: '累计调用次数',
  totalInputTokens: '总输入 Tokens（含缓存）',
  cacheHitTokens: '缓存读取命中 Tokens',
  totalOutputTokens: '总输出 Tokens',
  estimatedCost: '预估累计开销 (USD · 估算)',
  estimatedCostNote: '注：费用按内置参考单价估算，仅供参考。',
  lastErrorPrefix: '最近后台降级告警',
}

const en: Record<CoreInfraLocaleKey, string> = {
  title: 'Background Tasks & Auxiliary Models',
  subtitle: 'Configure foreground-yielding scheduler, auxiliary model slots, and background token usage ledger.',
  groupModels: 'Auxiliary Model Slots',
  organizerLabel: 'Background Organizer Model (Consolidation & Extraction)',
  organizerHint: 'Used for offline memory consolidation and structured extraction. Leave auto to follow default model.',
  judgeLabel: 'Lightweight Judge Model (Fast Routing & Micro-Summary)',
  judgeHint: 'Used for low-latency routing and handoff micro-summaries. Leave auto to follow default model.',
  followDefaultOption: 'Auto (Follow Default Agent Model)',
  fallbackEffectiveNotice: 'Currently following primary model: ',
  advancedGroup: 'Advanced Scheduler Options',
  yieldCooldownLabel: 'Foreground Idle Cooldown (ms)',
  maxConcurrentLabel: 'Max Concurrent Background Tasks',
  schedulerGroup: 'Live Background Queue Status',
  statusIdle: 'Idle (Ready for background work)',
  statusYielding: 'Foreground Busy (Yielding)',
  statusCooldown: 'Foreground Cooldown Active',
  runningTasks: 'Running Tasks',
  queuedTasks: 'Queued Tasks',
  ledgerGroup: 'Cumulative Background Usage Ledger',
  totalCalls: 'Total Calls',
  totalInputTokens: 'Total Input Tokens (incl. cache)',
  cacheHitTokens: 'Cache Read Tokens',
  totalOutputTokens: 'Total Output Tokens',
  estimatedCost: 'Estimated Cost (USD · Approx.)',
  estimatedCostNote: 'Note: Cost is estimated from reference pricing tables and is indicative only.',
  lastErrorPrefix: 'Recent background warning',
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

  const clientService: ApsisCoreInfraClientService = {
    store: coreStore,
    topicStore: getOrCreateTopicStore,
    refresh: refreshAll,
  }
  ctx.provide('apsisCoreInfraClient', clientService)
  ctx.slots.provideRoot({ hooks: { apsisCoreInfra: coreStore } })

  ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'apsis-core-infra: locale')
  const t = ctx.locale.bind(LOCALE_NS)
  const form = ctx.configForms.get<CoreInfraEditableSettings>(SETTINGS_FORM_ID)
  const subscribeForm = (listener: () => void): (() => void) => form.subscribe(listener)
  const getFormSnapshot = () => form.getSnapshot()

  const CoreInfraSettingsPanel: React.FC = () => {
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

    const values: Partial<CoreInfraEditableSettings> = formSnap.value ?? {}
    const organizerEncoded = encodeModelRoute(
      values.organizerModel ?? infraSnap?.modelSlots.organizer.configured ?? undefined,
    )
    const judgeEncoded = encodeModelRoute(
      values.judgeModel ?? infraSnap?.modelSlots.judge.configured ?? undefined,
    )
    const cooldownVal = values.yieldCooldownMs ?? infraSnap?.scheduler.yieldCooldownMs ?? 1500
    const maxConcVal = values.maxConcurrentTasks ?? infraSnap?.scheduler.maxConcurrent ?? 1

    const organizerEffective = infraSnap?.modelSlots.organizer.effective
    const judgeEffective = infraSnap?.modelSlots.judge.effective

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
          <div style={{ marginBottom: '14px' }}>
            <div style={{ fontSize: '13px', fontWeight: 500 }}>{t('organizerLabel')}</div>
            <div style={{ fontSize: '12px', opacity: 0.7 }}>{t('organizerHint')}</div>
            <select
              style={selectStyle}
              value={organizerEncoded}
              onChange={e => void form.set('organizerModel', decodeModelRoute(e.target.value))}
            >
              {renderModelOptions()}
            </select>
            {organizerEffective?.source === 'default_fallback' && (
              <div style={{ fontSize: '12px', opacity: 0.78, marginTop: '4px' }}>
                {t('fallbackEffectiveNotice')}
                <code>{organizerEffective.provider}/{organizerEffective.model}</code>
              </div>
            )}
          </div>

          <div>
            <div style={{ fontSize: '13px', fontWeight: 500 }}>{t('judgeLabel')}</div>
            <div style={{ fontSize: '12px', opacity: 0.7 }}>{t('judgeHint')}</div>
            <select
              style={selectStyle}
              value={judgeEncoded}
              onChange={e => void form.set('judgeModel', decodeModelRoute(e.target.value))}
            >
              {renderModelOptions()}
            </select>
            {judgeEffective?.source === 'default_fallback' && (
              <div style={{ fontSize: '12px', opacity: 0.78, marginTop: '4px' }}>
                {t('fallbackEffectiveNotice')}
                <code>{judgeEffective.provider}/{judgeEffective.model}</code>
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

  ctx.slots.inject('settings.section', () =>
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
