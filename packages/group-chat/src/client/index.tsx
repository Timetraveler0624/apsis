import React, { useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type { CompactGroupSessionResult } from '../compaction.js'
import type {
  ApsisGroupChatSnapshot,
  DeleteGroupSessionResult,
  EnqueuedGroupRetryResult,
  EnqueuedGroupTurnResult,
  GroupChatClientActionRequest,
  GroupChatEditableSettings,
  GroupMemoryMode,
  GroupMessagesPageResult,
  GroupRoomStreamEvent,
  GroupRoutingMode,
  GroupSendAttachmentInput,
  GroupSessionView,
  GroupSpeakerAttributionView,
} from '../types.js'

import {
  en,
  LOCALE_DICTS,
  LOCALE_NS,
  zh,
  type GroupChatLocaleKey,
} from './locales.js'

export { en as localeEn, LOCALE_DICTS, LOCALE_NS, zh as localeZh, type GroupChatLocaleKey }
export type { GroupRoomStreamEvent }

interface OptionalCoreInfraStreamClient {
  topicStore<T>(topic: string, fallbackSnapshotUrl?: string): SnapshotStore<T | null>
  refresh(topic?: string): Promise<void>
  subscribeInstanceChange?(listener: (nextInstanceId: string) => void): () => void
  subscribeTopicReset?(topic: string, listener: () => void): () => void
}

const SNAPSHOT_ENDPOINT = '/api/apsis/groups/snapshot'
const ACTIONS_ENDPOINT = '/api/apsis/groups/actions'
const STREAM_ENDPOINT = '/api/apsis/groups/stream'
const SETTINGS_FORM_ID = 'apsis-group-chat'
const READ_ONLY_ACTIONS = new Set<string>(['get_messages', 'get_speakers'])

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'apsis.groupChat': GroupChatLocaleKey
  }
}

export interface GroupClientUpdateRosterPatch {
  readonly title?: string
  readonly topic?: string
  readonly memberAgentIds?: readonly string[]
  readonly maxRelayHops?: number
  readonly routingMode?: GroupRoutingMode
  readonly hideHumanIdentity?: boolean
  readonly humanBio?: string | null
  readonly userPersonaId?: string | null
}

export interface GroupClientSendMessageInput {
  readonly sessionId: string
  readonly text?: string
  readonly attachments?: readonly GroupSendAttachmentInput[]
}

export interface GroupClientRetrySpeakerInput {
  readonly sessionId: string
  readonly messageId?: string
  readonly agentId?: string
}

export type GroupRoomStreamErrorCode =
  | 'APSIS_GROUP_STREAM_DISCONNECTED'
  | 'APSIS_GROUP_STREAM_CLOSED'

export interface GroupRoomStreamError extends Error {
  readonly code: GroupRoomStreamErrorCode
  readonly sessionId: string
  readonly readyState?: number
  readonly cause?: unknown
}

export interface ApsisGroupChatClientService {
  readonly store: SnapshotStore<ApsisGroupChatSnapshot | null>
  refresh(): Promise<void>
  invokeAction<R = unknown>(
    request: GroupChatClientActionRequest,
    options?: { readonly skipRefresh?: boolean },
  ): Promise<R>
  createGroup(input: {
    readonly title?: string
    readonly topic?: string
    readonly memberAgentIds: readonly string[]
    readonly maxRelayHops?: number
    readonly routingMode?: GroupRoutingMode
    readonly memoryMode?: GroupMemoryMode
    readonly hideHumanIdentity?: boolean
    readonly humanBio?: string | null
    readonly userPersonaId?: string | null
    readonly cwd?: string
  }): Promise<GroupSessionView>
  openGroup(sessionId: string): Promise<GroupSessionView>
  getMessages(
    sessionId: string,
    options?: { readonly beforeSeq?: number; readonly limit?: number },
  ): Promise<GroupMessagesPageResult>
  updateRoster(
    input: { readonly sessionId: string } & GroupClientUpdateRosterPatch,
  ): Promise<GroupSessionView>
  updateRoster(
    sessionId: string,
    patch: GroupClientUpdateRosterPatch,
  ): Promise<GroupSessionView>
  sendMessage(input: GroupClientSendMessageInput): Promise<EnqueuedGroupTurnResult>
  sendMessage(
    sessionId: string,
    input:
      | string
      | {
          readonly text?: string
          readonly attachments?: readonly GroupSendAttachmentInput[]
        },
  ): Promise<EnqueuedGroupTurnResult>
  retrySpeaker(input: GroupClientRetrySpeakerInput): Promise<EnqueuedGroupRetryResult>
  retrySpeaker(
    sessionId: string,
    options?: {
      readonly messageId?: string
      readonly agentId?: string
    },
  ): Promise<EnqueuedGroupRetryResult>
  stopRelay(
    sessionId: string,
    abortActiveStream?: boolean,
  ): Promise<{ readonly stopped: boolean }>
  compactGroup(
    sessionId: string,
    options?: number | { readonly keepRecentMessages?: number },
  ): Promise<CompactGroupSessionResult>
  deleteGroup(sessionId: string): Promise<DeleteGroupSessionResult>
  getSpeakers(
    sessionId: string,
    options?: {
      readonly messageIds?: readonly string[]
      readonly sinceTurn?: number
    },
  ): Promise<{
    readonly sessionId: string
    readonly speakerByMessageId: Readonly<Record<string, GroupSpeakerAttributionView>>
  }>
  subscribeRoomStream(
    sessionId: string,
    onEvent: (event: GroupRoomStreamEvent) => void,
    options?: { readonly onError?: (err: GroupRoomStreamError) => void },
  ): () => void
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

export const name = 'apsis-group-chat-client'
export const inject = ['locale', 'slots', 'configForms']

export function apply(ctx: Context): void {
  let disposed = false
  const store = createSnapshotStore<ApsisGroupChatSnapshot | null>(null)
  const activeRoomStreams = new Set<EventSource>()
  let activeInfraClient: OptionalCoreInfraStreamClient | undefined
  let detachImmediate: (() => void) | undefined
  let sourceEpoch = 0
  let lastAcceptedRevision: number | null = null
  let directFetchAbort: AbortController | null = null

  const acceptSnapshot = (incoming: ApsisGroupChatSnapshot | null): void => {
    if (disposed || incoming === null) return
    if (
      lastAcceptedRevision !== null &&
      typeof incoming.revision === 'number' &&
      incoming.revision < lastAcceptedRevision
    ) {
      return
    }
    if (typeof incoming.revision === 'number') {
      lastAcceptedRevision = incoming.revision
    }
    store.set(incoming)
  }

  const bindInfraStream = (infraClient: OptionalCoreInfraStreamClient): (() => void) => {
    // C03: Invalidate and abort any in-flight standalone fetch before switching to the shared SSE stream
    sourceEpoch += 1
    directFetchAbort?.abort()
    directFetchAbort = null
    activeInfraClient = infraClient

    const upstream = infraClient.topicStore<ApsisGroupChatSnapshot>('groups', SNAPSHOT_ENDPOINT)
    const handleReset = (): void => {
      if (disposed) return
      lastAcceptedRevision = null
      if (upstream.getSnapshot() === null) {
        store.set(null)
      }
    }
    const unsubTopicReset = infraClient.subscribeTopicReset?.('groups', handleReset)
    const unsubInstance =
      unsubTopicReset === undefined
        ? infraClient.subscribeInstanceChange?.(() => handleReset())
        : undefined
    acceptSnapshot(upstream.getSnapshot())
    const unsubUpstream = upstream.subscribe(() => {
      if (disposed) return
      const latest = upstream.getSnapshot()
      if (latest === null) {
        lastAcceptedRevision = null
        store.set(null)
        return
      }
      acceptSnapshot(latest)
    })
    return () => {
      unsubUpstream()
      unsubTopicReset?.()
      unsubInstance?.()
    }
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
    const reqEpoch = sourceEpoch
    directFetchAbort?.abort()
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
    directFetchAbort = controller
    try {
      const resp = await fetch(SNAPSHOT_ENDPOINT, {
        credentials: 'same-origin',
        ...(controller ? { signal: controller.signal } : {}),
      })
      if (!resp.ok || disposed || reqEpoch !== sourceEpoch || activeInfraClient) return
      const data = (await resp.json()) as ApsisGroupChatSnapshot
      if (disposed || reqEpoch !== sourceEpoch || activeInfraClient) return
      acceptSnapshot(data)
    } catch {
      // Ignore transient or aborted refresh failures
    } finally {
      if (directFetchAbort === controller) {
        directFetchAbort = null
      }
    }
  }

  if (!activeInfraClient) {
    void refreshSnapshot()
  }

  const invokeAction = async <R = unknown>(
    request: GroupChatClientActionRequest,
    options?: { readonly skipRefresh?: boolean },
  ): Promise<R> => {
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
      ;(err as Error & { status?: number }).status = resp.status
      if (payload.code) {
        ;(err as Error & { code?: string }).code = payload.code
      }
      throw err
    }
    const shouldRefresh =
      options?.skipRefresh !== true && !READ_ONLY_ACTIONS.has(request.action)
    if (shouldRefresh) {
      await refreshSnapshot()
    }
    return payload.result as R
  }

  const updateRoster: ApsisGroupChatClientService['updateRoster'] = (
    sessionOrInput: string | ({ readonly sessionId: string } & GroupClientUpdateRosterPatch),
    maybePatch?: GroupClientUpdateRosterPatch,
  ): Promise<GroupSessionView> => {
    const payload =
      typeof sessionOrInput === 'string'
        ? { sessionId: sessionOrInput, ...(maybePatch ?? {}) }
        : sessionOrInput
    return invokeAction<GroupSessionView>({
      action: 'update_roster',
      ...payload,
    })
  }

  const sendMessage: ApsisGroupChatClientService['sendMessage'] = (
    sessionOrInput: string | GroupClientSendMessageInput,
    maybePayload?:
      | string
      | {
          readonly text?: string
          readonly attachments?: readonly GroupSendAttachmentInput[]
        },
  ): Promise<EnqueuedGroupTurnResult> => {
    const normalized: GroupClientSendMessageInput =
      typeof sessionOrInput === 'string'
        ? typeof maybePayload === 'string'
          ? { sessionId: sessionOrInput, text: maybePayload }
          : {
              sessionId: sessionOrInput,
              ...(maybePayload?.text === undefined ? {} : { text: maybePayload.text }),
              ...(maybePayload?.attachments === undefined
                ? {}
                : { attachments: maybePayload.attachments }),
            }
        : sessionOrInput
    return invokeAction<EnqueuedGroupTurnResult>({
      action: 'send_message',
      sessionId: normalized.sessionId,
      ...(normalized.text === undefined ? {} : { text: normalized.text }),
      ...(normalized.attachments === undefined ? {} : { attachments: normalized.attachments }),
    })
  }

  const retrySpeaker: ApsisGroupChatClientService['retrySpeaker'] = (
    sessionOrInput: string | GroupClientRetrySpeakerInput,
    maybeOptions?: {
      readonly messageId?: string
      readonly agentId?: string
    },
  ): Promise<EnqueuedGroupRetryResult> => {
    const normalized: GroupClientRetrySpeakerInput =
      typeof sessionOrInput === 'string'
        ? {
            sessionId: sessionOrInput,
            ...(maybeOptions?.messageId === undefined ? {} : { messageId: maybeOptions.messageId }),
            ...(maybeOptions?.agentId === undefined ? {} : { agentId: maybeOptions.agentId }),
          }
        : sessionOrInput
    return invokeAction<EnqueuedGroupRetryResult>({
      action: 'retry_speaker',
      sessionId: normalized.sessionId,
      ...(normalized.messageId === undefined ? {} : { messageId: normalized.messageId }),
      ...(normalized.agentId === undefined ? {} : { agentId: normalized.agentId }),
    })
  }

  const subscribeRoomStream: ApsisGroupChatClientService['subscribeRoomStream'] = (
    sessionId,
    onEvent,
    options,
  ) => {
    if (disposed || typeof EventSource === 'undefined') {
      return () => {}
    }
    const url = `${STREAM_ENDPOINT}?sessionId=${encodeURIComponent(sessionId)}`
    const es = new EventSource(url, { withCredentials: true })
    activeRoomStreams.add(es)
    let closed = false

    es.onmessage = ev => {
      if (closed || disposed) return
      try {
        const parsed = JSON.parse(String(ev.data)) as GroupRoomStreamEvent
        onEvent(parsed)
      } catch {
        // Ignore malformed frames
      }
    }
    es.onerror = rawErr => {
      if (closed || disposed) return
      const readyState = typeof es.readyState === 'number' ? es.readyState : undefined
      const isClosed = readyState === 2
      const code: GroupRoomStreamErrorCode = isClosed
        ? 'APSIS_GROUP_STREAM_CLOSED'
        : 'APSIS_GROUP_STREAM_DISCONNECTED'
      const fallbackMessage = isClosed
        ? 'Room live stream closed'
        : 'Room live stream disconnected'
      const message =
        rawErr instanceof Error && rawErr.message.trim().length > 0
          ? rawErr.message
          : fallbackMessage
      const streamErr = new Error(message) as Error & {
        code: GroupRoomStreamErrorCode
        sessionId: string
        readyState?: number
        cause?: unknown
      }
      streamErr.name = 'GroupRoomStreamError'
      streamErr.code = code
      streamErr.sessionId = sessionId
      if (readyState !== undefined) {
        streamErr.readyState = readyState
      }
      if (rawErr !== undefined) {
        streamErr.cause = rawErr
      }
      options?.onError?.(streamErr)
    }

    return () => {
      if (closed) return
      closed = true
      activeRoomStreams.delete(es)
      try {
        es.close()
      } catch {
        // Ignore close errors
      }
    }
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
    openGroup: sessionId =>
      invokeAction<GroupSessionView>({
        action: 'open_group',
        sessionId,
      }),
    getMessages: (sessionId, options) =>
      invokeAction<GroupMessagesPageResult>(
        {
          action: 'get_messages',
          sessionId,
          ...(options?.beforeSeq === undefined ? {} : { beforeSeq: options.beforeSeq }),
          ...(options?.limit === undefined ? {} : { limit: options.limit }),
        },
        { skipRefresh: true },
      ),
    updateRoster,
    sendMessage,
    retrySpeaker,
    stopRelay: (sessionId, abortActiveStream) =>
      invokeAction<{ readonly stopped: boolean }>({
        action: 'stop_relay',
        sessionId,
        ...(abortActiveStream === undefined ? {} : { abortActiveStream }),
      }),
    compactGroup: (sessionId, options) => {
      const keepRecentMessages =
        typeof options === 'number' ? options : options?.keepRecentMessages
      return invokeAction<CompactGroupSessionResult>({
        action: 'compact_group',
        sessionId,
        ...(keepRecentMessages === undefined ? {} : { keepRecentMessages }),
      })
    },
    deleteGroup: sessionId =>
      invokeAction<DeleteGroupSessionResult>({
        action: 'delete_group',
        sessionId,
      }),
    getSpeakers: (sessionId, options) =>
      invokeAction<{
        readonly sessionId: string
        readonly speakerByMessageId: Readonly<Record<string, GroupSpeakerAttributionView>>
      }>(
        {
          action: 'get_speakers',
          sessionId,
          ...(options?.messageIds === undefined ? {} : { messageIds: options.messageIds }),
          ...(options?.sinceTurn === undefined ? {} : { sinceTurn: options.sinceTurn }),
        },
        { skipRefresh: true },
      ),
    subscribeRoomStream,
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
              <option value="round_robin">{t('routingRoundRobin')}</option>
              <option value="mention_only">{t('routingMentionOnly')}</option>
            </select>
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

  ctx.effect(() => () => {
    disposed = true
    directFetchAbort?.abort()
    directFetchAbort = null
    for (const es of [...activeRoomStreams]) {
      try {
        es.close()
      } catch {
        // Ignore close errors
      }
    }
    activeRoomStreams.clear()
    detachImmediate?.()
    detachImmediate = undefined
  }, 'apsis-group-chat: client teardown')
}

export default {
  name,
  inject,
  apply,
}
