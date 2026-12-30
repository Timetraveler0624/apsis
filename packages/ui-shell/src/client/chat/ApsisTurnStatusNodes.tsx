import { memo, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { sanitizeApsisDiagnosticText } from '@apsis-ai/core-infra/feedback-shared'
import { errorFeedback, FeedbackContext } from '../feedback/entries.js'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import styles from './ApsisTurnStatusNodes.module.css'

export { sanitizeApsisDiagnosticText }

export interface TurnErrorNodeDataLike {
  readonly message: string
  readonly code?: string
  readonly turn?: number
  readonly seq?: number
}

export interface TurnMaxTokensNodeDataLike {
  readonly turn?: number
  readonly seq?: number
}

export interface ModelRetryNodeDataLike {
  readonly current: {
    readonly seq: number
    readonly time?: number
    readonly retry: number
    readonly maxRetries: number
    readonly mode: 'normal' | 'infinite'
    readonly delayMs: number
    readonly retryState: 'scheduled' | 'started' | 'cancelled'
    readonly failure: {
      readonly message: string
      readonly code?: string
    }
  }
}

export interface TurnStatusChatNodeLike {
  readonly kind?: string
  readonly anchorSeq?: number
  readonly location?: { readonly kind?: string; readonly turn?: number | { readonly turn?: number } }
  readonly data?: {
    readonly turn?: number
    readonly seq?: number
    readonly content?: readonly unknown[]
    readonly finalNode?: unknown
    readonly closing?: { readonly finalNode?: unknown } | null
    readonly source?: { readonly kind?: string; readonly principal?: unknown } | null
  }
}

export interface TurnStatusChatSnapshotLike {
  readonly timeline?: {
    readonly turnOrder?: readonly number[]
  }
  readonly locations?: {
    getTurn?(turn: number): readonly string[]
  }
  readonly nodes?: {
    get?(key: string): TurnStatusChatNodeLike | undefined
    values?(): readonly TurnStatusChatNodeLike[]
  }
}

export interface TurnRecoveryContext {
  readonly sessionId: string
  readonly turn?: number
  readonly endSeq?: number
  readonly retryBalance?: boolean
  readonly canContinueFromProjection: boolean
  readonly hasAssistantReplyInTurn: boolean
  readonly userPromptSeq?: number
  readonly userPromptText?: string
}

export type TurnErrorCategory =
  | 'auth'
  | 'quota'
  | 'rate_limit'
  | 'context_overflow'
  | 'network'
  | 'timeout'
  | 'model_unavailable'
  | 'interrupted'
  | 'account_signed_out'
  | 'account_sign_in_required'
  | 'session_in_use'
  | 'generic'

export interface ClassifiedTurnError {
  readonly category: TurnErrorCategory
  readonly isStopped: boolean
  readonly humanMessage: string
  readonly showRetry: boolean
  readonly showOpenModels: boolean
  readonly showCompactAndRetry: boolean
  readonly technicalDetails: string | null
}

/**
 * Classifies raw DSH/provider error codes and messages into human-readable localized copy
 * and recommended recovery actions without exposing raw uppercase codes in primary prose.
 */
export function classifyTurnError(
  code: string | undefined,
  rawMessage: string,
  t: ShellTranslate,
): ClassifiedTurnError {
  const upperCode = (code ?? '').trim().toUpperCase()
  const lowerMsg = (rawMessage ?? '').trim().toLowerCase()
  const sanitizedRaw = rawMessage ? sanitizeApsisDiagnosticText(rawMessage.trim()) : ''
  const technicalParts = [code ? `[${code}]` : '', sanitizedRaw].filter(Boolean)
  const technicalDetails = technicalParts.length > 0 ? technicalParts.join(' ') : null

  if (upperCode === 'INTERRUPTED') {
    return {
      category: 'interrupted',
      isStopped: true,
      humanMessage: t('chat.error.interrupted'),
      showRetry: true,
      showOpenModels: false,
      showCompactAndRetry: false,
      technicalDetails: rawMessage?.trim() ? technicalDetails : null,
    }
  }

  if (upperCode === 'ACCOUNT_SIGNED_OUT') {
    return {
      category: 'account_signed_out',
      isStopped: true,
      humanMessage: t('chat.error.accountSignedOut'),
      showRetry: false,
      showOpenModels: true,
      showCompactAndRetry: false,
      technicalDetails,
    }
  }

  if (upperCode === 'ACCOUNT_SIGN_IN_REQUIRED') {
    return {
      category: 'account_sign_in_required',
      isStopped: false,
      humanMessage: t('chat.error.accountSignInRequired'),
      showRetry: false,
      showOpenModels: true,
      showCompactAndRetry: false,
      technicalDetails,
    }
  }

  if (
    upperCode === 'SESSION/WRITER-HELD' ||
    lowerMsg.includes('writer-held') ||
    lowerMsg.includes('dsh web')
  ) {
    return {
      category: 'session_in_use',
      isStopped: false,
      humanMessage: t('chat.error.sessionInUse'),
      showRetry: true,
      showOpenModels: false,
      showCompactAndRetry: false,
      technicalDetails,
    }
  }

  if (
    upperCode === 'AUTH' ||
    upperCode === 'UNAUTHORIZED' ||
    upperCode === 'INVALID_API_KEY' ||
    upperCode === 'MODELS/PROVIDER-CREDENTIALS-UNAVAILABLE' ||
    /\b(401|403|unauthorized|invalid api key|authentication|forbidden)\b/i.test(lowerMsg)
  ) {
    return {
      category: 'auth',
      isStopped: false,
      humanMessage: t('chat.error.auth'),
      showRetry: true,
      showOpenModels: true,
      showCompactAndRetry: false,
      technicalDetails,
    }
  }

  if (
    upperCode === 'QUOTA' ||
    upperCode === 'ACCOUNT_QUOTA' ||
    upperCode === 'INSUFFICIENT_QUOTA' ||
    /\b(quota|insufficient[_ ]balance|billing|payment required|402)\b/i.test(lowerMsg)
  ) {
    return {
      category: 'quota',
      isStopped: false,
      humanMessage: t('chat.error.quota'),
      showRetry: false,
      showOpenModels: true,
      showCompactAndRetry: false,
      technicalDetails,
    }
  }

  if (
    upperCode === 'RATE_LIMIT' ||
    upperCode === 'TOO_MANY_REQUESTS' ||
    /\b(429|rate limit|too many requests)\b/i.test(lowerMsg)
  ) {
    return {
      category: 'rate_limit',
      isStopped: false,
      humanMessage: t('chat.error.rateLimit'),
      showRetry: true,
      showOpenModels: false,
      showCompactAndRetry: false,
      technicalDetails,
    }
  }

  if (
    upperCode === 'CONTEXT_WINDOW_EXCEEDED' ||
    upperCode === 'CONTEXT_LENGTH_EXCEEDED' ||
    upperCode === 'MODEL_SWITCH_COMPACTION_FAILED' ||
    /context (window|length)|too many tokens|maximum context/i.test(lowerMsg)
  ) {
    return {
      category: 'context_overflow',
      isStopped: false,
      humanMessage: t('chat.error.contextOverflow'),
      showRetry: true,
      showOpenModels: false,
      showCompactAndRetry: true,
      technicalDetails,
    }
  }

  if (
    upperCode === 'TIMEOUT' ||
    upperCode === 'ETIMEDOUT' ||
    /\b(timeout|timed out|deadline exceeded|504)\b/i.test(lowerMsg)
  ) {
    return {
      category: 'timeout',
      isStopped: false,
      humanMessage: t('chat.error.timeout'),
      showRetry: true,
      showOpenModels: false,
      showCompactAndRetry: false,
      technicalDetails,
    }
  }

  if (
    upperCode === 'NETWORK' ||
    upperCode === 'ECONNREFUSED' ||
    upperCode === 'ECONNRESET' ||
    /\b(fetch failed|network|econnrefused|econnreset|enotfound|socket hang up|502|503)\b/i.test(
      lowerMsg,
    )
  ) {
    return {
      category: 'network',
      isStopped: false,
      humanMessage: t('chat.error.network'),
      showRetry: true,
      showOpenModels: false,
      showCompactAndRetry: false,
      technicalDetails,
    }
  }

  if (
    upperCode === 'MODEL_UNAVAILABLE' ||
    upperCode === 'MODEL_NOT_FOUND' ||
    upperCode === 'MODELS/PROVIDER-MODELS-UNAVAILABLE' ||
    /model .*not found|no provider\/model|model unavailable/i.test(lowerMsg)
  ) {
    return {
      category: 'model_unavailable',
      isStopped: false,
      humanMessage: t('chat.error.modelUnavailable'),
      showRetry: false,
      showOpenModels: true,
      showCompactAndRetry: false,
      technicalDetails,
    }
  }

  return {
    category: 'generic',
    isStopped: false,
    humanMessage: t('chat.error.generic'),
    showRetry: true,
    showOpenModels: false,
    showCompactAndRetry: false,
    technicalDetails,
  }
}

function readTurnNumberFromNode(node: {
  readonly data?: { readonly turn?: number } | unknown
  readonly location?: { readonly kind?: string; readonly turn?: number | { readonly turn?: number } }
}): number | undefined {
  const dataTurn =
    node.data && typeof node.data === 'object'
      ? (node.data as { readonly turn?: unknown }).turn
      : undefined
  if (typeof dataTurn === 'number' && Number.isFinite(dataTurn)) {
    return Math.trunc(dataTurn)
  }
  const locTurn = node.location?.turn
  if (typeof locTurn === 'number' && Number.isFinite(locTurn)) {
    return Math.trunc(locTurn)
  }
  if (locTurn && typeof locTurn === 'object' && typeof locTurn.turn === 'number' && Number.isFinite(locTurn.turn)) {
    return Math.trunc(locTurn.turn)
  }
  return undefined
}

function readEndSeqFromNode(node: {
  readonly anchorSeq?: number
  readonly data?: { readonly seq?: number } | unknown
}): number | undefined {
  const dataSeq =
    node.data && typeof node.data === 'object'
      ? (node.data as { readonly seq?: unknown }).seq
      : undefined
  if (typeof dataSeq === 'number' && Number.isFinite(dataSeq)) {
    return Math.trunc(dataSeq)
  }
  if (typeof node.anchorSeq === 'number' && Number.isFinite(node.anchorSeq)) {
    return Math.trunc(node.anchorSeq)
  }
  return undefined
}

function extractTextFromBlocks(content: readonly unknown[] | undefined): string {
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const item of content) {
    if (
      item &&
      typeof item === 'object' &&
      (item as { readonly type?: unknown }).type === 'text' &&
      typeof (item as { readonly text?: unknown }).text === 'string'
    ) {
      out += (item as { readonly text: string }).text
    }
  }
  return out
}

function isTurnCurrentTail(
  snapshot: TurnStatusChatSnapshotLike | undefined,
  nodeTurn: number | undefined,
  nodeEndSeq: number | undefined,
): boolean {
  if (!snapshot) return true
  const turnOrder = snapshot.timeline?.turnOrder
  if (typeof nodeTurn === 'number' && Array.isArray(turnOrder) && turnOrder.length > 0) {
    const lastTurn = turnOrder[turnOrder.length - 1]
    if (typeof lastTurn === 'number' && Number.isFinite(lastTurn) && Math.trunc(lastTurn) !== nodeTurn) {
      return false
    }
  }
  if (typeof nodeEndSeq === 'number') {
    const allNodes = snapshot.nodes?.values?.()
    if (Array.isArray(allNodes)) {
      for (const n of allNodes) {
        if (n.kind !== 'user') continue
        const seq = n.data?.seq ?? n.anchorSeq
        if (typeof seq === 'number' && Number.isFinite(seq) && Math.trunc(seq) > nodeEndSeq) {
          return false
        }
      }
    }
  }
  return true
}

// Every failed turn also publishes a turn-tail. A footer or a streamed attempt
// without a committed assistant/message is not a regenerable answer.
function hasCommittedAssistant(node: TurnStatusChatNodeLike): boolean {
  return (node.kind === 'assistant-step' && node.data?.finalNode != null) ||
    (node.kind === 'turn-tail' && node.data?.closing?.finalNode != null)
}

export function inspectTurnAssistantPresence(
  snapshot: TurnStatusChatSnapshotLike | undefined,
  nodeTurn: number | undefined,
): boolean {
  if (!snapshot || typeof nodeTurn !== 'number') return false
  const turnKeys = snapshot.locations?.getTurn?.(nodeTurn)
  if (Array.isArray(turnKeys) && typeof snapshot.nodes?.get === 'function') {
    for (const key of turnKeys) {
      const n = snapshot.nodes.get(key)
      if (n && hasCommittedAssistant(n)) return true
    }
    return false
  }
  const allNodes = snapshot.nodes?.values?.()
  if (Array.isArray(allNodes)) {
    for (const n of allNodes) {
      if (!hasCommittedAssistant(n)) continue
      const t = readTurnNumberFromNode(n)
      if (t === nodeTurn) return true
    }
  }
  return false
}

function resolveTurnUserPromptInfo(
  snapshot: TurnStatusChatSnapshotLike | undefined,
  nodeTurn: number | undefined,
  nodeEndSeq: number | undefined,
): { readonly seq: number; readonly text: string } | undefined {
  if (!snapshot) return undefined
  const allNodes = snapshot.nodes?.values?.()
  if (!Array.isArray(allNodes) || allNodes.length === 0) return undefined

  let best: { readonly seq: number; readonly text: string } | undefined
  for (const n of allNodes) {
    if (n.kind !== 'user') continue
    const src = n.data?.source
    if (!src || typeof src !== 'object' || src.kind !== 'user') continue
    if (
      src.principal &&
      typeof src.principal === 'object' &&
      (src.principal as { readonly kind?: unknown }).kind === 'share-viewer'
    ) {
      continue
    }
    const seq = n.data?.seq ?? n.anchorSeq
    if (typeof seq !== 'number' || !Number.isFinite(seq)) continue
    const normSeq = Math.trunc(seq)
    if (typeof nodeEndSeq === 'number' && normSeq > nodeEndSeq) continue
    const nTurn = readTurnNumberFromNode(n)
    if (typeof nodeTurn === 'number' && typeof nTurn === 'number' && nTurn > nodeTurn) continue
    const text = extractTextFromBlocks(n.data?.content)
    if (!text.trim()) continue
    if (!best || normSeq > best.seq) {
      best = { seq: normSeq, text }
    }
  }
  return best
}

// The host binds this marker to the failed request and terminal event. Never infer
// a billing destination from a model label, a provider message, or the current picker.
function balanceForTurn(
  marker: unknown,
  turn: number | undefined,
  endSeq: number | undefined,
  code: string | undefined,
): 'account' | 'api-key' | undefined {
  if (!marker || typeof marker !== 'object' || turn === undefined || endSeq === undefined) return
  const data = marker as { billing?: unknown; turn?: unknown; endSeq?: unknown }
  if (data.turn !== turn || data.endSeq !== endSeq) return
  if (data.billing === 'account' && code === 'ACCOUNT_QUOTA') return 'account'
  if (data.billing === 'api-key' && code === 'QUOTA') return 'api-key'
}

function openSessionPicker(source: HTMLElement, sessionId: string | undefined, fallback: () => void) {
  const shell = source.closest('[data-apsis-root-shell]')
  const picker = Array.from(shell?.querySelectorAll<HTMLButtonElement>('[data-apsis-model-picker]') ?? [])
    .find(el => sessionId && el.dataset.apsisModelPickerSession === sessionId &&
      !el.disabled && el.getClientRects().length > 0)
  if (!picker) return fallback()
  picker.focus()
  if (picker.getAttribute('aria-expanded') !== 'true') picker.click()
}

export interface ApsisTurnStatusActionDeps {
  readonly resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate
  readonly onRetryTurn?: (recovery: TurnRecoveryContext) => Promise<unknown> | void
  readonly onContinueTurn?: (recovery: TurnRecoveryContext) => Promise<unknown> | void
  readonly onCompactAndRetry?: (recovery: TurnRecoveryContext) => Promise<unknown> | void
  readonly onOpenModelSettings?: () => void
}

export interface ApsisTurnErrorSlotProps {
  readonly sessionId?: string
  readonly node: {
    readonly kind: 'turn-error'
    readonly anchorSeq?: number
    readonly location?: { readonly kind?: string; readonly turn?: number | { readonly turn?: number } }
    readonly data: TurnErrorNodeDataLike
  }
  readonly useSession?: <R>(selector: (snapshot: { readonly running?: boolean } | undefined) => R) => R
  readonly useChat?: <R>(selector: (snapshot: TurnStatusChatSnapshotLike) => R) => R
  readonly useProjection?: <R = unknown>(key: string, selector?: (value: unknown) => R) => R
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface ApsisTurnMaxTokensSlotProps {
  readonly sessionId?: string
  readonly node: {
    readonly kind: 'turn-max-tokens'
    readonly anchorSeq?: number
    readonly location?: { readonly kind?: string; readonly turn?: number | { readonly turn?: number } }
    readonly data: TurnMaxTokensNodeDataLike | unknown
  }
  readonly useSession?: <R>(selector: (snapshot: { readonly running?: boolean } | undefined) => R) => R
  readonly useChat?: <R>(selector: (snapshot: TurnStatusChatSnapshotLike) => R) => R
  readonly useProjection?: <R = unknown>(key: string, selector?: (value: unknown) => R) => R
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export interface ApsisModelRetrySlotProps {
  readonly node: { readonly kind: 'model-retry'; readonly data: ModelRetryNodeDataLike }
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

export function createApsisTurnErrorNodeSlot(
  deps: ApsisTurnStatusActionDeps,
): (props: ApsisTurnErrorSlotProps) => ReactNode {
  return memo(function ApsisTurnErrorNodeSlot(props: ApsisTurnErrorSlotProps): ReactNode {
    const openFeedback = useContext(FeedbackContext)
    const t = deps.resolveT(props.t)
    const sessionId = props.sessionId
    const mountedRef = useRef(true)
    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
      }
    }, [])

    const nodeTurn = readTurnNumberFromNode(props.node)
    const nodeEndSeq = readEndSeqFromNode(props.node)

    const running =
      typeof props.useSession === 'function' ? Boolean(props.useSession(s => s?.running)) : false
    const isTailTurn =
      typeof props.useChat === 'function'
        ? props.useChat(s => isTurnCurrentTail(s, nodeTurn, nodeEndSeq))
        : true
    const hasAssistantReplyInTurn =
      typeof props.useChat === 'function'
        ? props.useChat(s => inspectTurnAssistantPresence(s, nodeTurn))
        : false
    const userPromptSeq =
      typeof props.useChat === 'function'
        ? props.useChat(s => resolveTurnUserPromptInfo(s, nodeTurn, nodeEndSeq)?.seq)
        : undefined
    const userPromptText =
      typeof props.useChat === 'function'
        ? props.useChat(s => resolveTurnUserPromptInfo(s, nodeTurn, nodeEndSeq)?.text)
        : undefined
    const continuationSeq =
      typeof props.useProjection === 'function'
        ? props.useProjection<unknown>('conversationContinuation', v => v)
        : undefined
    const canContinueFromProjection = continuationSeq !== null && continuationSeq !== undefined
    const marker = props.useProjection?.('plugin:apsis-agent-profile/deepseek-balance', v => v)
    const billing = isTailTurn && sessionId
      ? balanceForTurn(marker, nodeTurn, nodeEndSeq, props.node.data.code)
      : undefined

    const [showDetails, setShowDetails] = useState(false)
    const [busyAction, setBusyAction] = useState<'retry' | 'compact' | null>(null)
    const [actionError, setActionError] = useState<string | null>(null)

    const classified = useMemo(
      () => classifyTurnError(props.node.data.code, props.node.data.message, t),
      [props.node.data.code, props.node.data.message, t],
    )

    const buildRecoveryContext = useCallback((): TurnRecoveryContext | null => {
      if (!sessionId) return null
      return {
        sessionId,
        ...(typeof nodeTurn === 'number' ? { turn: nodeTurn } : {}),
        ...(typeof nodeEndSeq === 'number' ? { endSeq: nodeEndSeq } : {}),
        ...(billing ? { retryBalance: true } : {}),
        canContinueFromProjection,
        hasAssistantReplyInTurn,
        ...(typeof userPromptSeq === 'number' ? { userPromptSeq } : {}),
        ...(typeof userPromptText === 'string' ? { userPromptText } : {}),
      }
    }, [
      sessionId,
      nodeTurn,
      nodeEndSeq,
      billing,
      canContinueFromProjection,
      hasAssistantReplyInTurn,
      userPromptSeq,
      userPromptText,
    ])

    const handleRetry = useCallback(async () => {
      const recovery = buildRecoveryContext()
      if (!recovery || !isTailTurn || !deps.onRetryTurn || busyAction !== null) return
      setBusyAction('retry')
      setActionError(null)
      try {
        await deps.onRetryTurn(recovery)
      } catch (err) {
        if (mountedRef.current) {
          const reason =
            err instanceof Error && err.message.trim().length > 0
              ? sanitizeApsisDiagnosticText(err.message.trim())
              : t('chat.error.generic')
          setActionError(t('chat.error.recoveryFailed', { reason }))
        }
      } finally {
        if (mountedRef.current) setBusyAction(null)
      }
    }, [buildRecoveryContext, isTailTurn, busyAction, t])

    const handleCompactRetry = useCallback(async () => {
      const recovery = buildRecoveryContext()
      if (!recovery || !isTailTurn || !deps.onCompactAndRetry || busyAction !== null) return
      setBusyAction('compact')
      setActionError(null)
      try {
        await deps.onCompactAndRetry(recovery)
      } catch (err) {
        if (mountedRef.current) {
          const reason =
            err instanceof Error && err.message.trim().length > 0
              ? sanitizeApsisDiagnosticText(err.message.trim())
              : t('chat.error.compactFailed')
          setActionError(t('chat.error.recoveryFailed', { reason }))
        }
      } finally {
        if (mountedRef.current) setBusyAction(null)
      }
    }, [buildRecoveryContext, isTailTurn, busyAction, t])

    const disabled = running || busyAction !== null
    const canMutateTurn = isTailTurn && Boolean(sessionId)

    return (
      <div
        className={classified.isStopped ? `${styles.card} ${styles.cardNeutral}` : styles.card}
        data-apsis-turn-error="true"
        data-apsis-balance={billing}
        data-error-category={classified.category}
        data-apsis-historical-turn={!isTailTurn ? 'true' : undefined}
        role="status"
      >
        <div className={styles.topRow}>
          <span
            className={classified.isStopped ? `${styles.dot} ${styles.dotMuted}` : styles.dot}
            aria-hidden="true"
          />
          <div className={styles.copy}>
            <span className={styles.title}>
              {billing
                ? t(billing === 'account' ? 'chat.error.balance.account' : 'chat.error.balance.apiKey')
                : classified.isStopped ? t('chat.error.stoppedTitle') : t('chat.error.title')}
            </span>
            <span className={styles.message}>
              {billing ? t('chat.error.balance.kept') : classified.humanMessage}
            </span>
          </div>
        </div>

        <div className={styles.actionsRow}>
          {billing ? (
            <a
              className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
              data-apsis-error-action="top-up"
              href="https://platform.deepseek.com/top_up"
              target="_blank"
              rel="noopener noreferrer"
            >
              {t('chat.error.balance.topUp')}
            </a>
          ) : null}
          {!billing && classified.showCompactAndRetry && canMutateTurn && deps.onCompactAndRetry ? (
            <button
              type="button"
              className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
              data-apsis-error-action="compact-retry"
              disabled={disabled}
              onClick={() => {
                void handleCompactRetry()
              }}
            >
              {t('chat.error.compactRetryBtn')}
            </button>
          ) : null}

          {!billing && classified.showOpenModels && deps.onOpenModelSettings ? (
            <button
              type="button"
              className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
              data-apsis-error-action="open-models"
              onClick={deps.onOpenModelSettings}
            >
              {t('chat.error.openModelsBtn')}
            </button>
          ) : null}

          {(billing || classified.showRetry) && canMutateTurn && deps.onRetryTurn ? (
            <button
              type="button"
              className={
                !classified.showCompactAndRetry && !classified.showOpenModels
                  ? `${styles.actionBtn} ${styles.actionBtnPrimary}`
                  : styles.actionBtn
              }
              data-apsis-error-action="retry"
              disabled={disabled}
              onClick={() => {
                void handleRetry()
              }}
            >
              {billing ? t('chat.error.balance.resend') : t('chat.error.retryBtn')}
            </button>
          ) : null}

          {billing && deps.onOpenModelSettings ? (
            <button
              type="button"
              className={styles.actionBtn}
              data-apsis-error-action="switch-model"
              disabled={disabled}
              onClick={event => openSessionPicker(event.currentTarget, sessionId, deps.onOpenModelSettings!)}
            >
              {t('chat.error.balance.switch')}
            </button>
          ) : null}

          {classified.category !== 'interrupted' && (
            <button
              type="button"
              className={styles.actionBtn}
              data-apsis-error-action="feedback"
              onClick={() => openFeedback(errorFeedback(
                sessionId, classified.category, props.node.data.code, classified.humanMessage, t('chat.error.title'),
              ))}
            >
              {t('feedback.report')}
            </button>
          )}

          {classified.technicalDetails ? (
            <button
              type="button"
              className={styles.detailsToggle}
              data-apsis-error-details-toggle="true"
              aria-expanded={showDetails}
              onClick={() => setShowDetails(v => !v)}
            >
              {showDetails ? t('chat.error.detailsHide') : t('chat.error.detailsShow')}
            </button>
          ) : null}
        </div>

        {actionError ? (
          <div className={styles.actionError} role="alert" data-apsis-error-action-feedback="true">
            {actionError}
          </div>
        ) : null}

        {showDetails && classified.technicalDetails ? (
          <div className={styles.detailsBox} data-apsis-error-details="true">
            {classified.technicalDetails}
          </div>
        ) : null}
      </div>
    )
  })
}

export function createApsisTurnMaxTokensNodeSlot(
  deps: ApsisTurnStatusActionDeps,
): (props: ApsisTurnMaxTokensSlotProps) => ReactNode {
  return memo(function ApsisTurnMaxTokensNodeSlot(props: ApsisTurnMaxTokensSlotProps): ReactNode {
    const t = deps.resolveT(props.t)
    const sessionId = props.sessionId
    const mountedRef = useRef(true)
    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
      }
    }, [])

    const nodeTurn = readTurnNumberFromNode(props.node)
    const nodeEndSeq = readEndSeqFromNode(props.node)
    const running =
      typeof props.useSession === 'function' ? Boolean(props.useSession(s => s?.running)) : false
    const isTailTurn =
      typeof props.useChat === 'function'
        ? props.useChat(s => isTurnCurrentTail(s, nodeTurn, nodeEndSeq))
        : true
    const [busy, setBusy] = useState(false)
    const [actionError, setActionError] = useState<string | null>(null)

    const handleContinue = useCallback(async () => {
      if (!sessionId || !isTailTurn || !deps.onContinueTurn || busy) return
      setBusy(true)
      setActionError(null)
      try {
        await deps.onContinueTurn({
          sessionId,
          ...(typeof nodeTurn === 'number' ? { turn: nodeTurn } : {}),
          ...(typeof nodeEndSeq === 'number' ? { endSeq: nodeEndSeq } : {}),
          canContinueFromProjection: false,
          hasAssistantReplyInTurn: true,
        })
      } catch (err) {
        if (mountedRef.current) {
          const reason =
            err instanceof Error && err.message.trim().length > 0
              ? sanitizeApsisDiagnosticText(err.message.trim())
              : t('chat.error.generic')
          setActionError(t('chat.error.recoveryFailed', { reason }))
        }
      } finally {
        if (mountedRef.current) setBusy(false)
      }
    }, [sessionId, isTailTurn, nodeTurn, nodeEndSeq, busy, t])

    return (
      <div
        className={`${styles.card} ${styles.cardWarn}`}
        data-apsis-turn-max-tokens="true"
        data-apsis-historical-turn={!isTailTurn ? 'true' : undefined}
        role="status"
      >
        <div className={styles.topRow}>
          <span className={`${styles.dot} ${styles.dotWarn}`} aria-hidden="true" />
          <div className={styles.copy}>
            <span className={styles.title}>{t('chat.maxTokens.title')}</span>
            <span className={styles.message}>{t('chat.maxTokens.hint')}</span>
          </div>
        </div>
        {isTailTurn && sessionId && deps.onContinueTurn ? (
          <div className={styles.actionsRow}>
            <button
              type="button"
              className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
              data-apsis-max-tokens-continue="true"
              disabled={running || busy}
              onClick={() => {
                void handleContinue()
              }}
            >
              {t('chat.error.continueBtn')}
            </button>
          </div>
        ) : null}
        {actionError ? (
          <div className={styles.actionError} role="alert" data-apsis-error-action-feedback="true">
            {actionError}
          </div>
        ) : null}
      </div>
    )
  })
}

function retrySeconds(ms: number): number {
  return Math.max(0, Math.ceil(ms / 1_000))
}

export function createApsisModelRetryNodeSlot(
  resolveT: (slotT?: (key: string, params?: Record<string, unknown>) => string) => ShellTranslate,
): (props: ApsisModelRetrySlotProps) => ReactNode {
  return memo(function ApsisModelRetryNodeSlot(props: ApsisModelRetrySlotProps): ReactNode {
    const fallbackT = useMemo(() => createShellTranslator(), [])
    const t = resolveT(props.t) ?? fallbackT
    const current = props.node.data.current
    const active = current.retryState === 'scheduled'
    const deadline = useMemo(() => {
      if (typeof current.time === 'number' && Number.isFinite(current.time)) {
        return current.time + current.delayMs
      }
      return Date.now() + current.delayMs
    }, [current.time, current.delayMs, current.seq])
    const [remaining, setRemaining] = useState(() => retrySeconds(deadline - Date.now()))
    const [open, setOpen] = useState(false)

    useEffect(() => {
      if (!active) return
      const tick = (): number => {
        const next = retrySeconds(deadline - Date.now())
        setRemaining(next)
        return next
      }
      if (tick() <= 0) return
      const id = window.setInterval(() => {
        if (tick() <= 0) window.clearInterval(id)
      }, 250)
      return () => {
        window.clearInterval(id)
      }
    }, [active, deadline])

    const label = active
      ? t('chat.retry.active')
      : current.retryState === 'cancelled'
        ? t('chat.retry.cancelled')
        : current.retryState === 'started'
          ? t('chat.retry.started')
          : t('chat.retry.scheduled')
    const maximum = current.mode === 'normal' ? String(current.maxRetries) : '∞'
    const statusText = active
      ? t('chat.retry.status', { label, retry: current.retry, maximum, seconds: remaining })
      : t('chat.retry.statusDone', { label, retry: current.retry, maximum })
    const classified = useMemo(
      () => classifyTurnError(current.failure.code, current.failure.message, t),
      [current.failure.code, current.failure.message, t],
    )

    return (
      <div className={styles.retryRow} data-apsis-model-retry="true" data-active={active || undefined}>
        <button
          type="button"
          className={styles.retryBtn}
          aria-expanded={open}
          onClick={() => setOpen(v => !v)}
        >
          <span className={`${styles.dot} ${styles.dotWarn}`} aria-hidden="true" />
          <span>{statusText}</span>
        </button>
        {open ? (
          <div className={styles.retryDetail}>
            {t('chat.retry.reason')}: {classified.humanMessage}
          </div>
        ) : null}
      </div>
    )
  })
}
