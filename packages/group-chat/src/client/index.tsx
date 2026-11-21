import React, { useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ApsisGroupChatSnapshot,
  GroupChatClientActionRequest,
  GroupChatEditableSettings,
  GroupRoutingMode,
  GroupSessionView,
} from '../types.js'

interface OptionalCoreInfraStreamClient {
  topicStore<T>(topic: string, fallbackSnapshotUrl?: string): SnapshotStore<T | null>
  refresh(topic?: string): Promise<void>
}

const SNAPSHOT_ENDPOINT = '/api/apsis/groups/snapshot'
const ACTIONS_ENDPOINT = '/api/apsis/groups/actions'
const SETTINGS_FORM_ID = 'apsis-group-chat'
export const LOCALE_NS = 'apsis.groupChat' as const

export type GroupChatLocaleKey =
  | 'title'
  | 'subtitle'
  | 'routingModeLabel'
  | 'routingMentionAndJudge'
  | 'routingMentionOnly'
  | 'routingRoundRobin'
  | 'maxRelayHopsLabel'
  | 'maxRelayHopsHint'
  | 'humanDisplayNameLabel'
  | 'interruptOnUserLabel'
  | 'interruptOnUserHint'
  | 'perTurnRecallLabel'
  | 'sharePublicFactsLabel'
  | 'activeGroupsTitle'
  | 'noGroupsNotice'
  | 'stopRelayButton'
  | 'compactGroupButton'
  | 'membersLabel'
  | 'relayIdle'
  | 'relayThinking'
  | 'relayQueued'
  | 'relayInterrupted'
  | 'memoryStatusConnected'
  | 'memoryStatusStandalone'
  | 'lastErrorPrefix'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'apsis.groupChat': GroupChatLocaleKey
  }
}

export interface ApsisGroupChatClientService {
  readonly store: SnapshotStore<ApsisGroupChatSnapshot | null>
  refresh(): Promise<void>
  invokeAction<R = unknown>(request: GroupChatClientActionRequest): Promise<R>
  createGroup(input: {
    readonly title?: string
    readonly memberAgentIds: readonly string[]
    readonly maxRelayHops?: number
    readonly routingMode?: GroupRoutingMode
  }): Promise<GroupSessionView>
  stopRelay(sessionId: string, abortActiveStream?: boolean): Promise<void>
  compactGroup(sessionId: string): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisGroupChatClient: ApsisGroupChatClientService
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface RootHooks {
    apsisGroups: SnapshotStore<ApsisGroupChatSnapshot | null>
  }
}

const zh: Record<GroupChatLocaleKey, string> = {
  title: '多角色客厅群聊',
  subtitle:
    '管理多角色同席群聊的接话路由、最大接力棒数、人类插话瞬时刹车以及纯函数视角投影与中立会议纪要压缩策略。',
  routingModeLabel: '默认群聊接话策略',
  routingMentionAndJudge: '显式 @点名 + 裁判小模型自然选路（推荐）',
  routingMentionOnly: '仅在被显式 @点名时回应',
  routingRoundRobin: '按成员席位顺序轮转接话',
  maxRelayHopsLabel: '单轮最大 AI 接力棒数（maxRelayHops）',
  maxRelayHopsHint: '限制每次人类发言后 AI 之间连续接话的最大次数（默认 3，范围 1–10），防止无限刷屏。',
  humanDisplayNameLabel: '群聊中人类发言人称呼前缀',
  interruptOnUserLabel: '人类插话时立即中止正在生成的当前 AI 发言',
  interruptOnUserHint:
    '无论开关与否，尚未开始的后续接力队列都会在毫秒级清空；关闭此项仅允许当前正在输出的那一棒自然收尾。',
  perTurnRecallLabel: '群聊按发言人独立执行私域记忆召回（零跨人泄露）',
  sharePublicFactsLabel: '群聊中向各发言人提供公共事实表（shared/facts.md）',
  activeGroupsTitle: '活跃群聊房间',
  noGroupsNotice: '当前暂无活跃群聊房间，可通过 `/group create <id1> <id2>` 或 Phase 4 群聊入口创建。',
  stopRelayButton: '立即刹停接力',
  compactGroupButton: '中立纪要压缩',
  membersLabel: '成员席位',
  relayIdle: '空闲',
  relayThinking: '正在发言',
  relayQueued: '排队接力',
  relayInterrupted: '已被人类插话打断',
  memoryStatusConnected: '长期记忆模块已连接（按发言人物理隔离）',
  memoryStatusStandalone: '独立无记忆模式运行（松耦合降级正常）',
  lastErrorPrefix: '最近群聊提示',
}

const en: Record<GroupChatLocaleKey, string> = {
  title: 'Multi-Agent Group Chat',
  subtitle:
    'Configure default group turn routing, max AI relay hops, instant human-interruption braking, and per-speaker isolated memory recall.',
  routingModeLabel: 'Default Group Routing Mode',
  routingMentionAndJudge: 'Explicit @mention + Judge Model Routing (Recommended)',
  routingMentionOnly: 'Explicit @mention Only',
  routingRoundRobin: 'Round-Robin Roster Rotation',
  maxRelayHopsLabel: 'Max AI Relay Hops per Human Turn (maxRelayHops)',
  maxRelayHopsHint: 'Hard cap on consecutive AI replies triggered by one human message (default 3, range 1–10).',
  humanDisplayNameLabel: 'Human Display Prefix in Group Transcripts',
  interruptOnUserLabel: 'Abort in-flight AI stream immediately on human interruption',
  interruptOnUserHint:
    'Queued unstarted relay hops are always cleared immediately; disabling this only lets the current streaming hop finish before stopping.',
  perTurnRecallLabel: 'Enable isolated per-speaker private memory recall (zero cross-agent leak)',
  sharePublicFactsLabel: 'Include shared public facts (shared/facts.md) in group rooms',
  activeGroupsTitle: 'Active Group Rooms',
  noGroupsNotice: 'No active group rooms yet. Create one via `/group create <id1> <id2>` or the group chat UI.',
  stopRelayButton: 'Stop Relay',
  compactGroupButton: 'Neutral Compact',
  membersLabel: 'Members',
  relayIdle: 'Idle',
  relayThinking: 'Speaking',
  relayQueued: 'Queued',
  relayInterrupted: 'Interrupted by user',
  memoryStatusConnected: 'Long-Term Memory connected (per-speaker physically isolated)',
  memoryStatusStandalone: 'Standalone mode without memory plugin (loose coupling active)',
  lastErrorPrefix: 'Last Group Chat Notice',
}

export const name = 'apsis-group-chat-client'
export const inject = ['locale', 'slots', 'configForms']

export function apply(ctx: Context): () => void {
  let disposed = false
  const store = createSnapshotStore<ApsisGroupChatSnapshot | null>(null)
  let activeInfraClient: OptionalCoreInfraStreamClient | undefined
  let detachImmediate: (() => void) | undefined

  const bindInfraStream = (infraClient: OptionalCoreInfraStreamClient): (() => void) => {
    activeInfraClient = infraClient
    const upstream = infraClient.topicStore<ApsisGroupChatSnapshot>('groups', SNAPSHOT_ENDPOINT)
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
      await activeInfraClient.refresh('groups')
      return
    }
    try {
      const resp = await fetch(SNAPSHOT_ENDPOINT, { credentials: 'same-origin' })
      if (!resp.ok || disposed) return
      const data = (await resp.json()) as ApsisGroupChatSnapshot
      if (!disposed) store.set(data)
    } catch {
      // Ignore transient refresh failures
    }
  }

  if (!activeInfraClient) {
    void refreshSnapshot()
  }

  const invokeAction = async <R = unknown>(request: GroupChatClientActionRequest): Promise<R> => {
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

  ctx.provide('apsisGroupChatClient', {
    store,
    refresh: refreshSnapshot,
    invokeAction,
    createGroup: input =>
      invokeAction<GroupSessionView>({
        action: 'create_group',
        ...input,
      }),
    stopRelay: async (sessionId, abortActiveStream) => {
      await invokeAction({
        action: 'stop_relay',
        sessionId,
        ...(abortActiveStream === undefined ? {} : { abortActiveStream }),
      })
    },
    compactGroup: async sessionId => {
      await invokeAction({
        action: 'compact_group',
        sessionId,
      })
    },
  })

  ctx.slots.provideRoot({ hooks: { apsisGroups: store } })
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'apsis-group-chat: locale')
  const t = ctx.locale.bind(LOCALE_NS)
  const form = ctx.configForms.get<GroupChatEditableSettings>(SETTINGS_FORM_ID)
  const subscribeForm = (listener: () => void): (() => void) => form.subscribe(listener)
  const getFormSnapshot = () => form.getSnapshot()

  const GroupChatSettingsPanel: React.FC = () => {
    const snap = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const formSnap = useSyncExternalStore(subscribeForm, getFormSnapshot)
    const [busySessionId, setBusySessionId] = useState<string | null>(null)
    const [feedback, setFeedback] = useState<string | null>(null)

    const values: Partial<GroupChatEditableSettings> = formSnap.value ?? {}
    const routingMode: GroupRoutingMode =
      values.defaultRoutingMode ?? snap?.defaultRoutingMode ?? 'mention_and_judge'
    const maxRelayHops = values.defaultMaxRelayHops ?? snap?.defaultMaxRelayHops ?? 3
    const humanDisplayName = values.humanDisplayName ?? snap?.humanDisplayName ?? 'User'
    const interruptOnUser =
      values.interruptActiveStreamOnUserMessage ?? snap?.interruptActiveStreamOnUserMessage ?? true
    const perTurnRecall = values.enablePerTurnMemoryRecall ?? snap?.enablePerTurnMemoryRecall ?? true
    const sharePublicFacts = values.sharePublicFactsInGroup ?? snap?.sharePublicFactsInGroup ?? true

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
    }

    const handleStop = async (sessionId: string): Promise<void> => {
      setBusySessionId(sessionId)
      setFeedback(null)
      try {
        await invokeAction({ action: 'stop_relay', sessionId, abortActiveStream: true })
      } catch (err) {
        setFeedback(err instanceof Error ? err.message : String(err))
      } finally {
        setBusySessionId(null)
      }
    }

    const handleCompact = async (sessionId: string): Promise<void> => {
      setBusySessionId(sessionId)
      setFeedback(null)
      try {
        await invokeAction({ action: 'compact_group', sessionId })
      } catch (err) {
        setFeedback(err instanceof Error ? err.message : String(err))
      } finally {
        setBusySessionId(null)
      }
    }

    return (
      <div style={{ padding: '4px 0' }}>
        <h2 style={{ margin: '0 0 6px 0', fontSize: '18px' }}>{t('title')}</h2>
        <p style={{ margin: '0 0 16px 0', opacity: 0.78, fontSize: '13px' }}>{t('subtitle')}</p>

        <div style={cardStyle}>
          <div style={{ marginBottom: '12px' }}>
            <label style={{ display: 'block', fontSize: '13px', fontWeight: 500, marginBottom: '6px' }}>
              {t('routingModeLabel')}
            </label>
            <select
              value={routingMode}
              onChange={e =>
                form.set('defaultRoutingMode', e.target.value as GroupRoutingMode)
              }
              style={inputStyle}
            >
              <option value="mention_and_judge">{t('routingMentionAndJudge')}</option>
              <option value="mention_only">{t('routingMentionOnly')}</option>
              <option value="round_robin">{t('routingRoundRobin')}</option>
            </select>
          </div>

          <div style={{ marginBottom: '12px' }}>
            <label style={{ display: 'block', fontSize: '13px', fontWeight: 500, marginBottom: '6px' }}>
              {t('maxRelayHopsLabel')}
            </label>
            <input
              type="number"
              min={1}
              max={10}
              value={maxRelayHops}
              onChange={e => {
                const next = Math.max(1, Math.min(10, Number(e.target.value) || 3))
                form.set('defaultMaxRelayHops', next)
              }}
              style={inputStyle}
            />
            <div style={{ fontSize: '12px', opacity: 0.7, marginTop: '4px' }}>
              {t('maxRelayHopsHint')}
            </div>
          </div>

          <div style={{ marginBottom: '12px' }}>
            <label style={{ display: 'block', fontSize: '13px', fontWeight: 500, marginBottom: '6px' }}>
              {t('humanDisplayNameLabel')}
            </label>
            <input
              type="text"
              value={humanDisplayName}
              onChange={e => form.set('humanDisplayName', e.target.value)}
              style={inputStyle}
            />
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={interruptOnUser}
              onChange={e => form.set('interruptActiveStreamOnUserMessage', e.target.checked)}
            />
            <span style={{ fontSize: '13px', fontWeight: 500 }}>{t('interruptOnUserLabel')}</span>
          </label>
          <div style={{ fontSize: '12px', opacity: 0.7, marginBottom: '12px', paddingLeft: '22px' }}>
            {t('interruptOnUserHint')}
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={perTurnRecall}
              onChange={e => form.set('enablePerTurnMemoryRecall', e.target.checked)}
            />
            <span style={{ fontSize: '13px' }}>{t('perTurnRecallLabel')}</span>
          </label>

          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={sharePublicFacts}
              onChange={e => form.set('sharePublicFactsInGroup', e.target.checked)}
            />
            <span style={{ fontSize: '13px' }}>{t('sharePublicFactsLabel')}</span>
          </label>

          <div style={{ marginTop: '12px', fontSize: '12px', opacity: 0.75 }}>
            {snap?.memoryConnected ? t('memoryStatusConnected') : t('memoryStatusStandalone')}
          </div>
        </div>

        <div style={cardStyle}>
          <div style={{ fontWeight: 600, fontSize: '14px', marginBottom: '10px' }}>
            {t('activeGroupsTitle')}
          </div>
          {!snap || snap.groups.length === 0 ? (
            <div style={{ fontSize: '13px', opacity: 0.72 }}>{t('noGroupsNotice')}</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {snap.groups.map(group => (
                <div
                  key={group.sessionId}
                  style={{
                    padding: '10px 12px',
                    borderRadius: '8px',
                    border: '1px solid rgba(128,128,128,0.2)',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                    <div style={{ fontWeight: 600, fontSize: '13px' }}>{group.title}</div>
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <button
                        type="button"
                        style={buttonStyle}
                        disabled={busySessionId === group.sessionId}
                        onClick={() => void handleStop(group.sessionId)}
                      >
                        {t('stopRelayButton')}
                      </button>
                      <button
                        type="button"
                        style={buttonStyle}
                        disabled={busySessionId === group.sessionId}
                        onClick={() => void handleCompact(group.sessionId)}
                      >
                        {t('compactGroupButton')}
                      </button>
                    </div>
                  </div>
                  <div style={{ fontSize: '12px', opacity: 0.78, marginTop: '4px' }}>
                    {t('membersLabel')}: {group.members.map(m => `${m.displayName} (@${m.agentId})`).join(', ')}
                  </div>
                  <div style={{ fontSize: '12px', opacity: 0.72, marginTop: '4px' }}>
                    {group.relay.thinkingAgentId
                      ? `${t('relayThinking')}: @${group.relay.thinkingAgentId}`
                      : group.relay.interruptedByUser
                        ? t('relayInterrupted')
                        : t('relayIdle')}
                    {group.relay.queuedAgentIds.length > 0
                      ? ` · ${t('relayQueued')}: ${group.relay.queuedAgentIds.map(id => `@${id}`).join(', ')}`
                      : ''}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {(feedback || snap?.lastError) && (
          <div
            style={{
              padding: '10px 12px',
              borderRadius: '8px',
              border: '1px solid rgba(220, 80, 80, 0.45)',
              fontSize: '12px',
            }}
          >
            {feedback || `${t('lastErrorPrefix')}: ${snap?.lastError?.message ?? ''}`}
          </div>
        )}
      </div>
    )
  }

  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: SETTINGS_FORM_ID,
        order: 80,
        label: () => t('title'),
        locale: LOCALE_NS,
      },
      GroupChatSettingsPanel,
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
