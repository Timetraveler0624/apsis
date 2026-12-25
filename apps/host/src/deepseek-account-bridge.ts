import type { Context } from '@deepseek-ai/cordis'

export interface HostIpcAccountAuthOpenMessage {
  readonly type: 'apsis:desktop:account-auth-open'
  readonly attemptId: string
  readonly authorizeUrl: string
}

export interface HostIpcAccountAuthFocusMessage {
  readonly type: 'apsis:desktop:account-auth-focus'
  readonly attemptId: string
  readonly phase: 'succeeded' | 'failed' | 'expired'
}

export type HostIpcAccountAuthMessage =
  | HostIpcAccountAuthOpenMessage
  | HostIpcAccountAuthFocusMessage

export interface DeepSeekAccountAttemptLike {
  readonly id?: string
  readonly phase?: string
  readonly authorizeUrl?: string
}

export interface DeepSeekAccountUpdateLike {
  readonly type?: string
  readonly state?: {
    readonly status?: string
    readonly attempt?: DeepSeekAccountAttemptLike | null
  }
}

export interface DeepSeekAccountServiceLike {
  readonly platform?: 'darwin' | 'win32' | 'linux' | null
  watch?(signal: AbortSignal): AsyncIterable<DeepSeekAccountUpdateLike>
}

export interface DeepSeekAccountWatchBridgeOptions {
  readonly account: DeepSeekAccountServiceLike
  readonly send: (message: HostIpcAccountAuthMessage) => void | Promise<void>
  readonly signal: AbortSignal
  /** Initial reconnect delay after a transient `watch()` error. @default 250 */
  readonly initialBackoffMs?: number
  /** Upper bound for exponential reconnect backoff. @default 15000 */
  readonly maxBackoffMs?: number
  /** Optional diagnostic callback invoked on transient errors (never receives secrets). */
  readonly onError?: (error: unknown, nextDelayMs: number) => void
  /** Injectable cancelable sleep for deterministic unit tests. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

const DEFAULT_INITIAL_BACKOFF_MS = 250
const DEFAULT_MAX_BACKOFF_MS = 15_000

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true
  if (error && typeof error === 'object') {
    const name = (error as { name?: unknown }).name
    const code = (error as { code?: unknown }).code
    if (name === 'AbortError' || code === 'ABORT_ERR') {
      return true
    }
  }
  return false
}

function cancelableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Watch `deepseekAccount.watch(signal)` and forward browser-authorization lifecycle transitions
 * to Electron main. Distinguishes normal shutdown/abort from transient stream errors and
 * automatically resubscribes with cancelable exponential backoff so transient credential/store
 * hiccups never permanently silence desktop OAuth browser opening.
 */
export async function runDeepSeekAccountDesktopWatcher(
  options: DeepSeekAccountWatchBridgeOptions,
): Promise<void> {
  const { account, send, signal, onError } = options
  if (typeof account.watch !== 'function') return

  const initialBackoffMs = Math.max(1, options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS)
  const maxBackoffMs = Math.max(initialBackoffMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS)
  const sleep = options.sleep ?? cancelableSleep

  let seenInitialSnapshot = false
  let activeAttemptId: string | undefined
  let openedAttemptId: string | undefined
  let focusedAttemptId: string | undefined
  let backoffMs = initialBackoffMs

  while (!signal.aborted) {
    try {
      for await (const update of account.watch(signal)) {
        if (signal.aborted) return
        backoffMs = initialBackoffMs

        const attempt = update?.state?.attempt
        const attemptId = typeof attempt?.id === 'string' ? attempt.id : undefined
        const phase = typeof attempt?.phase === 'string' ? attempt.phase : undefined

        if (
          attemptId &&
          phase === 'waiting-browser' &&
          typeof attempt?.authorizeUrl === 'string' &&
          attempt.authorizeUrl.length > 0 &&
          openedAttemptId !== attemptId
        ) {
          openedAttemptId = attemptId
          activeAttemptId = attemptId
          void send({
            type: 'apsis:desktop:account-auth-open',
            attemptId,
            authorizeUrl: attempt.authorizeUrl,
          })
        } else if (
          attemptId &&
          (phase === 'initializing' || phase === 'exchanging' || phase === 'committing')
        ) {
          activeAttemptId = attemptId
        } else if (
          attemptId &&
          (phase === 'succeeded' || phase === 'failed' || phase === 'expired') &&
          focusedAttemptId !== attemptId &&
          (seenInitialSnapshot || activeAttemptId === attemptId)
        ) {
          focusedAttemptId = attemptId
          void send({
            type: 'apsis:desktop:account-auth-focus',
            attemptId,
            phase,
          })
        }

        seenInitialSnapshot = true
      }

      // Clean generator completion indicates service disposal or signal abort — do not spin.
      return
    } catch (error) {
      if (isAbortError(error, signal)) {
        return
      }
      const delayMs = backoffMs
      onError?.(error, delayMs)
      await sleep(delayMs, signal)
      if (signal.aborted) {
        return
      }
      backoffMs = Math.min(backoffMs * 2, maxBackoffMs)
    }
  }
}

/**
 * Wire the resilient DeepSeek account desktop OAuth bridge onto a live Cordis Context.
 */
export function attachDeepSeekAccountDesktopBridge(
  ctx: Context,
  options: {
    readonly send: (message: HostIpcAccountAuthMessage) => void | Promise<void>
    readonly onError?: (error: unknown, nextDelayMs: number) => void
  },
): void {
  ;(ctx as unknown as {
    inject(
      deps: readonly string[],
      callback: (scope: Context) => void,
    ): unknown
  }).inject(['deepseekAccount'], (scope) => {
    const account = (scope as unknown as {
      get(name: 'deepseekAccount'): DeepSeekAccountServiceLike | undefined
    }).get('deepseekAccount')
    if (!account || typeof account.watch !== 'function') return

    scope.effect(() => {
      const controller = new AbortController()
      void runDeepSeekAccountDesktopWatcher({
        account,
        send: options.send,
        signal: controller.signal,
        ...(options.onError ? { onError: options.onError } : {}),
      })
      return () => {
        controller.abort()
      }
    }, 'apsis-ipc-worker: deepseek account desktop bridge')
  })
}
