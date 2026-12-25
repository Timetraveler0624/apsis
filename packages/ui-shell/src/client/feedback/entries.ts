import { createContext, createElement, type ReactElement } from 'react'
import {
  cleanDraft, redactFeedback, type AssistantDraft, type FeedbackDiagnostics,
  type FeedbackDraft, type FeedbackReport,
} from '@apsis-ai/core-infra/feedback-shared'
import type { ShellTranslate } from '../i18n.js'
import {
  lookupBySessionId, normalizeApsisSessionId, readApsisClients, type HostObservable,
} from '../chat/apsis-stores.js'
import {
  readLiveSessionSubagent, registerShellInputSource,
  type BtwInputTriggerContextLike, type InputTriggerCommandClaimLike,
  type InputTriggerSessionProjectionLike,
} from '../chat/register-btw-trigger.js'
import type { PrismModelDirectoryLike } from '../prism/ApsisModelEffortPicker.js'

export interface FeedbackRequest extends Partial<FeedbackDraft> {
  source: FeedbackReport['source']
  sessionId?: string
  errorCategory?: string
  errorCode?: string
  errorSummary?: string
}

export type OpenFeedback = (request: FeedbackRequest) => void
export const FeedbackContext = createContext<OpenFeedback>(() => {})

/** Bind Cordis effects during plugin activation, independently of React mount/teardown timing. */
export function createFeedbackBridge(
  ctx: BtwInputTriggerContextLike, activeSession: () => string | undefined, t: ShellTranslate,
) {
  let receiver: OpenFeedback | undefined
  let pending: FeedbackRequest | undefined
  const seen = new Set<string>()
  const open: OpenFeedback = request => {
    if (receiver) receiver(request)
    else pending = request
  }
  const unregister = registerFeedbackTrigger(ctx, open, t)
  const bind = (child: BtwInputTriggerContextLike) => {
    const store = readApsisClients(child).coreInfra?.topicStore?.<{ drafts: AssistantDraft[] }>('feedback')
    const sessions = child.get?.('sessions') as { list?: HostObservable<unknown> } | undefined
    if (!store || !sessions?.list?.subscribe) return () => {}
    return watchFeedbackDrafts(store, sessions.list, activeSession, open, seen)
  }
  let off: (() => void) | undefined
  const scope = ctx.inject?.(['apsisCoreInfraClient', 'sessions'], child => {
    if (child.effect) child.effect(() => bind(child), 'apsis-ui-shell: feedback drafts')
    else off = bind(child)
  })
  if (!ctx.inject) off = bind(ctx)
  return {
    subscribe(fn: OpenFeedback) {
      receiver = fn
      if (pending) fn(pending)
      pending = undefined
      return () => { if (receiver === fn) receiver = undefined }
    },
    dispose() {
      unregister()
      off?.()
      if (typeof scope === 'function') scope()
      else scope?.dispose()
      receiver = undefined
      pending = undefined
      seen.clear()
    },
  }
}

export function parseFeedbackCommand(line: string): string | undefined {
  const match = /^\/feedback(?:\s+([\s\S]*))?$/iu.exec(line.trim())
  return match ? (match[1] ?? '').trim() : undefined
}

export function ApsisFeedbackCommandIcon({ size = 14 }: { readonly size?: number }): ReactElement {
  return createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.45,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    },
    createElement('path', { d: 'M14 2 7 9' }),
    createElement('path', { d: 'M14 2 9.5 14 7 9 2 6.5 14 2Z' }),
  )
}

export function registerFeedbackTrigger(ctx: BtwInputTriggerContextLike, open: OpenFeedback, t: ShellTranslate): () => void {
  let active = true
  const excluded = (session: InputTriggerSessionProjectionLike & { origin?: string }) =>
    !active || session.origin === 'subagent' || readLiveSessionSubagent(ctx, session.sessionId)
  const claim = (session: InputTriggerSessionProjectionLike, token: string): InputTriggerCommandClaimLike => ({
    name: 'feedback', token: token + ' ', hint: t('feedback.hint'), attachments: false,
    async submit(args) {
      if (excluded(session)) return { kind: 'error', text: t('feedback.subagent') }
      open({ source: 'slash', sessionId: session.sessionId, description: args.trim() })
      return { kind: 'success' }
    },
  })
  const matches = (token: string) => token.trim().toLowerCase() === '/feedback'
  const unregister = registerShellInputSource(ctx, {
    trigger: '/', name: 'apsis-feedback', order: 1, showGroupTitle: false,
    async candidates(session, req) {
      if (req.position !== 'leading' || excluded(session)) return []
      const label = t('feedback.group')
      const query = req.query.trim().toLowerCase()
      if (!'feedback'.includes(query) && !label.toLowerCase().includes(query)) return []
      return [{
        name: 'feedback',
        label,
        description: t('feedback.command'),
        hint: t('feedback.hint'),
        icon: ApsisFeedbackCommandIcon,
      }]
    },
    onPick({ candidate, session }) {
      if (candidate.name !== 'feedback' || excluded(session)) return
      // Enter on a highlighted candidate is a pick. Consume only its span so one Enter opens
      // the dialog while a typed Space still starts a claim for an optional description.
      open({ source: 'slash', sessionId: session.sessionId, description: '' })
      return { text: '' }
    },
    matchSpace(session, token) {
      if (matches(token) && !excluded(session)) return { claim: claim(session, token.trim()) }
    },
    async matchClaim(session, token) {
      return matches(token) && !excluded(session) ? claim(session, token.trim()) : undefined
    },
    async matchEnter(session, line) {
      if (parseFeedbackCommand(line) === undefined) return undefined
      if (excluded(session)) throw new Error(t('feedback.subagent'))
      return { claim: claim(session, line.trimStart().slice(0, '/feedback'.length)) }
    },
  })
  return () => {
    active = false
    unregister()
  }
}

export function feedbackDiagnostics(
  ctx: BtwInputTriggerContextLike, request: FeedbackRequest, locale: string,
): FeedbackDiagnostics | undefined {
  const clients = readApsisClients(ctx)
  const env = clients.coreInfra?.store.getSnapshot()?.feedbackEnvironment
  if (!env) return undefined
  const id = request.sessionId
  const preset = lookupBySessionId(clients.agentProfile?.store.getSnapshot()?.sessions, id)?.presetId
  let model
  try {
    const directories = ctx.get?.('modelDirectories') as {
      directoryFor?(sessionId: string): PrismModelDirectoryLike | null
    } | undefined
    model = id ? directories?.directoryFor?.(id)?.store.getSnapshot()?.current : undefined
  } catch {
    // A historical card can outlive its model directory.
  }
  return {
    appVersion: env.appVersion, platform: env.platform, arch: env.arch,
    locale: locale.startsWith('en') ? 'en' : 'zh', uiMode: 'apsis',
    preset: preset ?? undefined, modelProvider: model?.provider, modelId: model?.model,
    errorCategory: request.errorCategory, errorCode: request.errorCode, errorSummary: request.errorSummary,
  }
}

/** Only show a draft to the foreground session. Reconnect/welcome frames must not reopen it. */
export function watchFeedbackDrafts(
  store: HostObservable<{ drafts: AssistantDraft[] } | null>,
  sessions: Pick<HostObservable<unknown>, 'subscribe'>,
  activeSession: () => string | undefined,
  open: OpenFeedback,
  seen: Set<string>,
): () => void {
  const check = () => {
    const drafts = store.getSnapshot()?.drafts ?? []
    const current = normalizeApsisSessionId(activeSession())
    if (!current) return
    const draft = drafts.find(item => normalizeApsisSessionId(item.sessionId) === current)
    if (!draft || draft.expiresAt <= Date.now() || seen.has(draft.id)) return
    seen.add(draft.id)
    if (seen.size > 64) seen.delete(seen.values().next().value!)
    open({ source: 'assistant-draft', sessionId: draft.sessionId, ...cleanDraft(draft) })
  }
  const offStore = store.subscribe(check)
  const offSession = sessions.subscribe(check)
  check()
  return () => { offSession(); offStore() }
}

export function errorFeedback(
  sessionId: string | undefined, category: string, code: string | undefined, message: string, title: string,
): FeedbackRequest {
  // Use only the localized classification. Provider exception bodies may echo prompts or files.
  return {
    source: 'error-card', sessionId, category: 'bug', title, description: message,
    errorCategory: category, errorSummary: message,
    errorCode: code && /^[\w./:-]{1,128}$/.test(code) ? redactFeedback(code) : undefined,
  }
}
