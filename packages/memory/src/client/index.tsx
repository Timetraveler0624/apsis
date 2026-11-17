import React, { useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type { ApsisMemorySnapshot, ApsisMemorySseFrame, MemoryEditableSettings } from '../types.js'

const SNAPSHOT_ENDPOINT = '/api/apsis/memory/snapshot'
const STREAM_ENDPOINT = '/api/apsis/memory/stream'
const SETTINGS_FORM_ID = 'apsis-memory'
export const LOCALE_NS = 'apsis.memory' as const

export type MemoryLocaleKey =
  | 'title'
  | 'subtitle'
  | 'enableLabel'
  | 'shareFactsLabel'
  | 'awaySummaryLabel'
  | 'storageGroup'
  | 'memoryDirLabel'
  | 'indexDirLabel'
  | 'statsGroup'
  | 'activeItems'
  | 'sharedFacts'
  | 'invalidatedItems'
  | 'handoffSessions'
  | 'conflictsWarning'
  | 'advancedToggle'
  | 'rolloverHourLabel'
  | 'recallTimeoutLabel'
  | 'slashHint'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'apsis.memory': MemoryLocaleKey
  }
}

export interface ApsisMemoryClientService {
  readonly store: SnapshotStore<ApsisMemorySnapshot | null>
  refresh(): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisMemoryClient: ApsisMemoryClientService
  }
}

const zh: Record<MemoryLocaleKey, string> = {
  title: '长期记忆系统',
  subtitle: '100% 纯明文 Markdown 事实源与独立线程外置 SQLite 检索索引。',
  enableLabel: '启用跨会话长期记忆召回与交接',
  shareFactsLabel: '共享公共客观环境事实（shared/facts.md）',
  awaySummaryLabel: '展示空闲期独处微摘要',
  storageGroup: '存储与索引路径（物理分离防网盘锁坏）',
  memoryDirLabel: '明文记忆目录',
  indexDirLabel: '外置影子索引目录',
  statsGroup: '索引与交接实时状态',
  activeItems: '生效原子条目',
  sharedFacts: '公共客观事实',
  invalidatedItems: '已失效历史条目',
  handoffSessions: '活跃交接会话',
  conflictsWarning: '检测到同步盘冲突副本（已安全隔离）：',
  advancedToggle: '高级检索与日切设置',
  rolloverHourLabel: '手记每日切分时刻（凌晨 0~12 点）',
  recallTimeoutLabel: '单轮召回硬超时熔断（毫秒）',
  slashHint: '提示：可在聊天输入框直接使用 /memory status、/memory search <关键词> 或 /memory note <内容>。',
}

const en: Record<MemoryLocaleKey, string> = {
  title: 'Long-Term Memory',
  subtitle: '100% plain Markdown source of truth paired with externalized worker SQLite FTS5 index.',
  enableLabel: 'Enable cross-session memory recall & handoff',
  shareFactsLabel: 'Share public objective facts (shared/facts.md)',
  awaySummaryLabel: 'Include while-away solo micro-summary',
  storageGroup: 'Storage & External Index Paths',
  memoryDirLabel: 'Plaintext Memory Root',
  indexDirLabel: 'External SQLite Cache Root',
  statsGroup: 'Live Index & Handoff Status',
  activeItems: 'Active Atomic Items',
  sharedFacts: 'Shared Facts',
  invalidatedItems: 'Invalidated Items',
  handoffSessions: 'Handoff Sessions',
  conflictsWarning: 'Isolated sync-conflict files detected:',
  advancedToggle: 'Advanced Retrieval & Rollover Settings',
  rolloverHourLabel: 'Journal Daily Rollover Hour (0-12)',
  recallTimeoutLabel: 'Recall Circuit-Breaker Timeout (ms)',
  slashHint: 'Tip: Use /memory status, /memory search <query>, or /memory note <text> directly in the chat composer.',
}

export const name = 'apsis-memory-client'
export const inject = ['slots', 'locale', 'configForms']

export function apply(ctx: Context): () => void {
  const store = createSnapshotStore<ApsisMemorySnapshot | null>(null)
  let disposed = false
  let eventSource: EventSource | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined

  const fetchSnapshotOnce = async (): Promise<void> => {
    try {
      const resp = await fetch(SNAPSHOT_ENDPOINT, { credentials: 'same-origin' })
      if (!resp.ok || disposed) return
      const data = (await resp.json()) as ApsisMemorySnapshot
      if (!disposed) store.set(data)
    } catch {
      // SSE will reconnect
    }
  }

  const connectStream = (): void => {
    if (disposed || typeof EventSource === 'undefined') return
    eventSource?.close()
    const es = new EventSource(STREAM_ENDPOINT, { withCredentials: true })
    eventSource = es

    es.onmessage = ev => {
      if (disposed) return
      try {
        const frame = JSON.parse(ev.data as string) as ApsisMemorySseFrame
        if (frame && (frame.type === 'baseline' || frame.type === 'changed') && frame.snapshot) {
          store.set(frame.snapshot)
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

  void fetchSnapshotOnce()
  connectStream()

  ctx.provide('apsisMemoryClient', {
    store,
    refresh: fetchSnapshotOnce,
  })
  ctx.slots.provideRoot({ hooks: { apsisMemory: store } })

  ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'apsis-memory: locale')
  const t = ctx.locale.bind(LOCALE_NS)
  const form = ctx.configForms.get<MemoryEditableSettings>(SETTINGS_FORM_ID)

  const MemorySettingsPanel: React.FC = () => {
    const snap = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const formSnap = useSyncExternalStore(form.subscribe, form.getSnapshot)
    const [showAdvanced, setShowAdvanced] = useState(false)

    const values = (formSnap as unknown as { values?: Partial<MemoryEditableSettings> })?.values ?? {}
    const enabled = values.enabled ?? true
    const shareFacts = values.sharePublicFacts ?? snap?.sharePublicFacts ?? true
    const awaySummary = values.enableAwaySoloSummary ?? true
    const rolloverHour = values.journalRolloverHour ?? snap?.journalRolloverHour ?? 4
    const timeoutMs = values.recallTimeoutMs ?? 800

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
      background: 'var(--dsw-alias-bg-layer-1, transparent)',
      color: 'inherit',
      marginTop: '4px',
    }

    return (
      <div style={{ maxWidth: '720px', padding: '8px 4px', lineHeight: 1.55 }}>
        <h2 style={{ margin: '0 0 4px', fontSize: '18px', fontWeight: 600 }}>{t('title')}</h2>
        <p style={{ margin: '0 0 18px', opacity: 0.75, fontSize: '13px' }}>{t('subtitle')}</p>

        <section style={cardStyle}>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px', fontSize: '13px' }}>
            <input
              type="checkbox"
              checked={enabled}
              onChange={e => void form.set('enabled', e.target.checked)}
            />
            {t('enableLabel')}
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px', fontSize: '13px' }}>
            <input
              type="checkbox"
              checked={shareFacts}
              onChange={e => void form.set('sharePublicFacts', e.target.checked)}
            />
            {t('shareFactsLabel')}
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
            <input
              type="checkbox"
              checked={awaySummary}
              onChange={e => void form.set('enableAwaySoloSummary', e.target.checked)}
            />
            {t('awaySummaryLabel')}
          </label>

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
              {t('advancedToggle')}
            </button>
            {showAdvanced && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginTop: '10px' }}>
                <label style={{ fontSize: '12px' }}>
                  {t('rolloverHourLabel')}
                  <input
                    type="number"
                    min={0}
                    max={12}
                    style={inputStyle}
                    value={rolloverHour}
                    onChange={e => void form.set('journalRolloverHour', Math.max(0, Math.min(12, Number(e.target.value) || 0)))}
                  />
                </label>
                <label style={{ fontSize: '12px' }}>
                  {t('recallTimeoutLabel')}
                  <input
                    type="number"
                    min={100}
                    max={5000}
                    step={50}
                    style={inputStyle}
                    value={timeoutMs}
                    onChange={e => void form.set('recallTimeoutMs', Math.max(100, Number(e.target.value) || 800))}
                  />
                </label>
              </div>
            )}
          </div>
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 10px', fontSize: '14px', fontWeight: 600 }}>{t('statsGroup')}</h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '8px', fontSize: '13px' }}>
            <div>
              {t('activeItems')}: <strong>{snap?.indexStats.activeItemCount ?? 0}</strong>
            </div>
            <div>
              {t('sharedFacts')}: <strong>{snap?.indexStats.sharedFactCount ?? 0}</strong>
            </div>
            <div>
              {t('invalidatedItems')}: <strong>{snap?.indexStats.invalidatedItemCount ?? 0}</strong>
            </div>
            <div>
              {t('handoffSessions')}: <strong>{snap?.handoffEntryCount ?? 0}</strong>
            </div>
          </div>
          {snap && snap.conflictFiles.length > 0 && (
            <div style={{ marginTop: '10px', fontSize: '12px', color: '#d97706' }}>
              {t('conflictsWarning')} {snap.conflictFiles.join(', ')}
            </div>
          )}
        </section>

        <section style={cardStyle}>
          <h3 style={{ margin: '0 0 8px', fontSize: '14px', fontWeight: 600 }}>{t('storageGroup')}</h3>
          <div style={{ fontSize: '12px', opacity: 0.85, wordBreak: 'break-all', marginBottom: '6px' }}>
            <strong>{t('memoryDirLabel')}:</strong> {snap?.memoryRootDir ?? '($DSH_HOME/memory)'}
          </div>
          <div style={{ fontSize: '12px', opacity: 0.85, wordBreak: 'break-all' }}>
            <strong>{t('indexDirLabel')}:</strong> {snap?.externalIndexDir ?? '($DSH_HOME/cache/memory-index)'}
          </div>
        </section>

        <p style={{ fontSize: '12px', opacity: 0.7 }}>{t('slashHint')}</p>
      </div>
    )
  }

  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'apsis-memory',
        order: 76,
        label: () => t('title'),
        locale: LOCALE_NS,
      },
      MemorySettingsPanel,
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
  }
}

export default {
  name,
  inject,
  apply,
}
