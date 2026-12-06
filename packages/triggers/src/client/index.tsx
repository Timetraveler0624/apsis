import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {
  CreateTriggerRuleInput,
  TriggerClientActionRequest,
  TriggersSnapshotPayload,
  UpdateTriggerRuleInput,
} from '../types.js'
import {
  en,
  LOCALE_DICTS,
  LOCALE_NS,
  zh,
  type TriggersLocaleKey,
} from './locales.js'

export { en as localeEn, LOCALE_DICTS, LOCALE_NS, zh as localeZh, type TriggersLocaleKey }

const SNAPSHOT_ENDPOINT = '/api/apsis/triggers/snapshot'
const ACTIONS_ENDPOINT = '/api/apsis/triggers/actions'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'apsis.triggers': TriggersLocaleKey
  }
}

interface OptionalCoreInfraStreamClient {
  topicStore<T>(topic: string, fallbackSnapshotUrl?: string): SnapshotStore<T | null>
  refresh(topic?: string): Promise<void>
}

export interface ApsisTriggersClientService {
  readonly store: SnapshotStore<TriggersSnapshotPayload | null>
  refresh(): Promise<void>
  invokeAction<R = unknown>(request: TriggerClientActionRequest): Promise<R>
  setGlobalPaused(paused: boolean): Promise<{ readonly ok: boolean; readonly snapshot: TriggersSnapshotPayload }>
  setMaxConcurrency(maxConcurrency: number): Promise<{ readonly ok: boolean; readonly snapshot: TriggersSnapshotPayload }>
  createRule(rule: CreateTriggerRuleInput): Promise<{ readonly ok: boolean; readonly webhookToken?: string; readonly snapshot: TriggersSnapshotPayload }>
  updateRule(ruleId: string, patch: UpdateTriggerRuleInput): Promise<{ readonly ok: boolean; readonly snapshot: TriggersSnapshotPayload }>
  toggleRule(ruleId: string, enabled: boolean): Promise<{ readonly ok: boolean; readonly snapshot: TriggersSnapshotPayload }>
  deleteRule(ruleId: string): Promise<{ readonly ok: boolean; readonly deleted: boolean; readonly snapshot: TriggersSnapshotPayload }>
  runNow(ruleId: string, summary?: string): Promise<{ readonly ok: boolean; readonly snapshot: TriggersSnapshotPayload }>
  rotateWebhookToken(ruleId: string): Promise<{ readonly ok: boolean; readonly token: string; readonly snapshot: TriggersSnapshotPayload }>
  revealWebhookToken(ruleId: string): Promise<{ readonly ok: boolean; readonly token: string }>
  markSessionRead(sessionId: string): Promise<{ readonly ok: boolean; readonly snapshot: TriggersSnapshotPayload }>
  reportUserPresenceReturn(awayMs: number): Promise<{ readonly ok: boolean; readonly triggeredRuleIds: readonly string[]; readonly snapshot: TriggersSnapshotPayload }>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisTriggersClient: ApsisTriggersClientService
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface RootHooks {
    apsisTriggers: SnapshotStore<TriggersSnapshotPayload | null>
  }
}

export const name = 'apsis-triggers-client'
export const inject = ['locale', 'slots']

export function apply(ctx: Context): void {
  let disposed = false
  const disposeLocale = ctx.locale.register(LOCALE_NS, LOCALE_DICTS)
  ctx.effect(() => disposeLocale, 'apsis-triggers: locale')

  const store = createSnapshotStore<TriggersSnapshotPayload | null>(null)
  let activeInfraClient: OptionalCoreInfraStreamClient | undefined
  let detachImmediate: (() => void) | undefined
  let lastAcceptedRevision = -1

  const adoptSnapshot = (
    next: TriggersSnapshotPayload | null,
    options?: { readonly allowReset?: boolean },
  ): void => {
    if (disposed) return
    if (next === null) {
      // Upstream reset/reconnect clears the monotonic baseline without clobbering UI with null
      if (options?.allowReset) {
        lastAcceptedRevision = -1
      }
      return
    }
    const nextRev = typeof next.revision === 'number' && Number.isFinite(next.revision) ? next.revision : -1
    if (nextRev >= 0 && lastAcceptedRevision >= 0 && nextRev < lastAcceptedRevision) {
      return
    }
    if (nextRev >= 0) {
      lastAcceptedRevision = nextRev
    }
    store.set(next)
  }

  const bindInfraStream = (infraClient: OptionalCoreInfraStreamClient): (() => void) => {
    activeInfraClient = infraClient
    // Rebinding to a new stream connection resets the revision baseline
    lastAcceptedRevision = -1
    const upstream = infraClient.topicStore<TriggersSnapshotPayload>('triggers', SNAPSHOT_ENDPOINT)
    const cur = upstream.getSnapshot()
    if (cur !== null) adoptSnapshot(cur, { allowReset: true })
    return upstream.subscribe(() => {
      if (disposed) return
      const latest = upstream.getSnapshot()
      if (latest === null) {
        lastAcceptedRevision = -1
        return
      }
      adoptSnapshot(latest)
    })
  }

  const existingInfra = (
    ctx as unknown as {
      get(k: 'apsisCoreInfraClient'): OptionalCoreInfraStreamClient | undefined
    }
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

  const refresh = async (): Promise<void> => {
    if (activeInfraClient) {
      lastAcceptedRevision = -1
      await activeInfraClient.refresh('triggers')
      return
    }
    try {
      const res = await fetch(SNAPSHOT_ENDPOINT, { credentials: 'same-origin' })
      if (!res.ok || disposed) return
      const data = (await res.json().catch(() => null)) as TriggersSnapshotPayload | null
      if (!disposed && data) {
        lastAcceptedRevision = -1
        adoptSnapshot(data, { allowReset: true })
      }
    } catch {
      // Ignore offline fetch failure
    }
  }

  if (!activeInfraClient) {
    void refresh()
  }

  const invokeAction = async <R = unknown>(request: TriggerClientActionRequest): Promise<R> => {
    const res = await fetch(ACTIONS_ENDPOINT, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    })

    let body: Record<string, unknown> = {}
    let parseFailed = false
    try {
      const parsed = (await res.json()) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>
      }
    } catch {
      parseFailed = true
    }

    if (!res.ok || body.ok === false) {
      const message =
        typeof body.error === 'string' && body.error.trim()
          ? body.error
          : parseFailed
            ? `Trigger action failed with HTTP ${String(res.status)} (non-JSON response)`
            : `Trigger action failed (${String(res.status)})`
      const err = new Error(message) as Error & { code?: string; status?: number }
      err.status = res.status
      if (typeof body.code === 'string' && body.code.trim()) {
        err.code = body.code.trim()
      }
      throw err
    }

    if (body.snapshot && typeof body.snapshot === 'object' && !disposed) {
      adoptSnapshot(body.snapshot as TriggersSnapshotPayload)
    }
    return body as R
  }

  const clientService: ApsisTriggersClientService = {
    store,
    refresh,
    invokeAction,
    setGlobalPaused: paused => invokeAction({ action: 'setGlobalPaused', paused }),
    setMaxConcurrency: maxConcurrency => invokeAction({ action: 'setMaxConcurrency', maxConcurrency }),
    createRule: rule => invokeAction({ action: 'createRule', rule }),
    updateRule: (ruleId, patch) => invokeAction({ action: 'updateRule', ruleId, patch }),
    toggleRule: (ruleId, enabled) => invokeAction({ action: 'toggleRule', ruleId, enabled }),
    deleteRule: ruleId => invokeAction({ action: 'deleteRule', ruleId }),
    runNow: (ruleId, summary) =>
      invokeAction({ action: 'runNow', ruleId, ...(summary ? { summary } : {}) }),
    rotateWebhookToken: ruleId => invokeAction({ action: 'rotateWebhookToken', ruleId }),
    revealWebhookToken: ruleId => invokeAction({ action: 'revealWebhookToken', ruleId }),
    markSessionRead: sessionId => invokeAction({ action: 'markSessionRead', sessionId }),
    reportUserPresenceReturn: awayMs => invokeAction({ action: 'reportUserPresenceReturn', awayMs }),
  }

  ctx.provide('apsisTriggersClient', clientService)
  ctx.slots.provideRoot({ hooks: { apsisTriggers: store } })

  ctx.effect(() => () => {
    disposed = true
    detachImmediate?.()
    detachImmediate = undefined
  }, 'apsis-triggers: client teardown')
}

export default { name, inject, LOCALE_NS, LOCALE_DICTS, apply }
