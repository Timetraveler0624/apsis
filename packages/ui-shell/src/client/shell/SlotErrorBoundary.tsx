import { Component, useState, type ErrorInfo, type ReactNode } from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import css from './ApsisShellFrame.module.css'

export interface SlotCrashInfo {
  readonly pluginId: string
  readonly error: unknown
}

export interface SlotCrashFallbackProps {
  readonly pluginId?: string
  readonly onReload: () => void
  readonly t?: ShellTranslate
}

export function firstErrorLine(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message || error.name
      : typeof error === 'string'
        ? error
        : error === null || error === undefined
          ? ''
          : String(error)
  const first = raw.split(/\r?\n/, 1)[0]?.trim() ?? ''
  return first || 'Unknown error'
}

/**
 * §2.5 per-slot crash card matching `collab/design/screens/00_shell.html` state 5.
 */
export function SlotCrashFallback({
  pluginId,
  onReload,
  t = createShellTranslator(),
}: SlotCrashFallbackProps): ReactNode {
  const resolvedId = pluginId && pluginId.trim().length > 0 ? pluginId : t('slotError.unknownPlugin')
  return (
    <div className={css.crash} role="alert" data-apsis-slot-crash="true">
      <p className={css.crashTitle}>{t('slotError.title')}</p>
      <p className={css.crashSub}>{t('slotError.plugin', { id: resolvedId })}</p>
      <button type="button" className={css.crashBtn} onClick={onReload}>
        {t('slotError.reload')}
      </button>
    </div>
  )
}

export interface SlotErrorBoundaryProps {
  readonly slotName: string
  readonly pluginId?: string
  readonly externalCrash?: SlotCrashInfo | null
  readonly onReload: () => void
  readonly t?: ShellTranslate
  readonly children: ReactNode
}

interface SlotErrorBoundaryState {
  readonly error: unknown | null
}

/**
 * Defense-in-depth React ErrorBoundary for a single shell slot.
 * Works alongside `ctx.slots.onEntryError` (via `externalCrash`) because DSH `ui-renderer`'s
 * internal `SlotErrorBoundary` catches normal slot-component crashes before they bubble out,
 * while this boundary catches `SlotAssemblyError`, shell chrome errors, and Showcase crashes.
 */
export class SlotErrorBoundary extends Component<SlotErrorBoundaryProps, SlotErrorBoundaryState> {
  override state: SlotErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): SlotErrorBoundaryState {
    return { error }
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    const id = this.props.pluginId ?? 'unknown'
    console.error(
      `[apsis-ui-shell] slot "${this.props.slotName}" crashed (plugin: ${id}):`,
      error,
      info.componentStack,
    )
  }

  private readonly handleReload = (): void => {
    this.setState({ error: null })
    this.props.onReload()
  }

  override render(): ReactNode {
    const activeCrash =
      this.props.externalCrash ??
      (this.state.error !== null
        ? { pluginId: this.props.pluginId ?? '', error: this.state.error }
        : null)

    if (activeCrash !== null) {
      return (
        <SlotCrashFallback
          pluginId={activeCrash.pluginId}
          onReload={this.handleReload}
          t={this.props.t}
        />
      )
    }

    return this.props.children
  }
}

export async function requestSwitchToNativeUi(): Promise<void> {
  const response = await fetch('/api/apsis/ui-mode', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'setUiMode', mode: 'native' }),
  })
  const payload = (await response.json().catch(() => null)) as
    | { readonly ok?: boolean; readonly error?: string }
    | null
  if (!response.ok || payload?.ok === false) {
    throw new Error(payload?.error ?? `HTTP ${String(response.status)}`)
  }
}

export interface ShellCrashScreenProps {
  readonly error: unknown
  readonly onReload: () => void
  readonly onSwitchToNative?: () => Promise<void> | void
  readonly t?: ShellTranslate
}

/**
 * §2.5 root-shell crash screen (pure canvas `--apsis-canvas`, centered compact block).
 * Exported directly so Showcase can capture this state without triggering React error noise.
 */
export function ShellCrashScreen({
  error,
  onReload,
  onSwitchToNative = requestSwitchToNativeUi,
  t = createShellTranslator(),
}: ShellCrashScreenProps): ReactNode {
  const [switching, setSwitching] = useState(false)
  const [switchError, setSwitchError] = useState<string | null>(null)

  const handleSwitch = (): void => {
    if (switching) return
    setSwitching(true)
    setSwitchError(null)
    void Promise.resolve()
      .then(() => onSwitchToNative())
      .catch((err: unknown) => {
        console.error('[apsis-ui-shell] switch to native UI failed:', err)
        setSwitchError(t('shellError.switchFailed'))
        setSwitching(false)
      })
  }

  return (
    <div className={css.shellCrash} role="alert" data-apsis-shell-crash="true">
      <div className={css.shellCrashCard}>
        <p className={css.crashTitle}>{t('shellError.title')}</p>
        <p className={css.crashSub}>{firstErrorLine(error)}</p>
        {switchError !== null && <p className={css.crashSub}>{switchError}</p>}
        <div className={css.shellCrashActions}>
          <button type="button" className={css.crashBtn} onClick={onReload}>
            {t('shellError.reload')}
          </button>
          <button
            type="button"
            className={css.crashBtn}
            disabled={switching}
            onClick={handleSwitch}
          >
            {switching ? t('shellError.switching') : t('shellError.switchNative')}
          </button>
        </div>
      </div>
    </div>
  )
}

export interface ShellErrorBoundaryProps {
  readonly onReload?: () => void
  readonly onSwitchToNative?: () => Promise<void> | void
  readonly t?: ShellTranslate
  readonly children: ReactNode
}

interface ShellErrorBoundaryState {
  readonly error: unknown | null
  readonly reloadCount: number
}

/**
 * Root-level ErrorBoundary mounted INSIDE the `'root'` slot entry so shell crashes are
 * caught before `ui-renderer`'s `RootOutlet` abdicates `'root'`.
 */
export class ShellErrorBoundary extends Component<ShellErrorBoundaryProps, ShellErrorBoundaryState> {
  override state: ShellErrorBoundaryState = { error: null, reloadCount: 0 }

  static getDerivedStateFromError(error: unknown): Partial<ShellErrorBoundaryState> {
    return { error }
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('[apsis-ui-shell] root shell crashed:', error, info.componentStack)
  }

  private readonly handleReload = (): void => {
    this.setState(prev => ({ error: null, reloadCount: prev.reloadCount + 1 }))
    this.props.onReload?.()
  }

  override render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <ShellCrashScreen
          error={this.state.error}
          onReload={this.handleReload}
          onSwitchToNative={this.props.onSwitchToNative}
          t={this.props.t}
        />
      )
    }
    return <div key={this.state.reloadCount} className={css.shellBoundaryRoot}>{this.props.children}</div>
  }
}
