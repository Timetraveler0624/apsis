import {
  createElement,
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactElement,
} from 'react'
import type { ShellTranslate } from '../i18n.js'
import { ApsisToolFallbackIcon } from './ApsisRightbarIcons.js'
import styles from './ApsisRightbarGuide.module.css'

export interface RightbarGuideEntryItem {
  readonly id: string
  readonly kind: string
  readonly providerId?: string
  readonly order: number
  readonly title: () => string
  readonly description?: () => string
  readonly icon?: ComponentType<{ readonly size?: number | string; readonly className?: string }>
}

export interface RightbarGuideRegistryView {
  guide?(): readonly RightbarGuideEntryItem[]
  subscribe?(listener: () => void): () => void
}

export interface GuideTerminalShellOption {
  readonly path: string
  readonly name: string
}

export interface GuideTerminalLaunchShells {
  readonly shells: readonly GuideTerminalShellOption[]
  readonly selectedShell?: string
}

export interface GuideTerminalShellsAdapter {
  readonly loadShells: (signal: AbortSignal) => Promise<GuideTerminalLaunchShells>
  readonly selectShell: (path: string) => void
  readonly onOpenWithShell: (path: string) => void
}

export interface ApsisRightbarGuideProps {
  readonly registry?: RightbarGuideRegistryView
  readonly onOpenKind: (kind: string) => void
  readonly terminalShells?: GuideTerminalShellsAdapter
  readonly t: ShellTranslate
}

const EMPTY_GUIDE_ITEMS: readonly RightbarGuideEntryItem[] = Object.freeze([])

function readGuideSnapshot(registry?: RightbarGuideRegistryView): readonly RightbarGuideEntryItem[] {
  if (!registry || typeof registry.guide !== 'function') return EMPTY_GUIDE_ITEMS
  try {
    const list = registry.guide()
    return Array.isArray(list) ? list : EMPTY_GUIDE_ITEMS
  } catch {
    return EMPTY_GUIDE_ITEMS
  }
}

function safeCallText(fn?: () => string): string {
  if (typeof fn !== 'function') return ''
  try {
    return fn() ?? ''
  } catch {
    return ''
  }
}

type ShellMenuState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'loading' }
  | { readonly phase: 'ready'; readonly choices: GuideTerminalLaunchShells }
  | { readonly phase: 'failed'; readonly message: string }

function TerminalShellPicker({
  adapter,
  t,
}: {
  readonly adapter: GuideTerminalShellsAdapter
  readonly t: ShellTranslate
}): ReactElement {
  const [open, setOpen] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<ShellMenuState>({ phase: 'idle' })
  const wrapRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setState({ phase: 'loading' })
    void adapter.loadShells(controller.signal).then(
      choices => {
        if (!controller.signal.aborted) {
          setState({ phase: 'ready', choices })
        }
      },
      (err: unknown) => {
        if (!controller.signal.aborted) {
          setState({
            phase: 'failed',
            message: err instanceof Error ? err.message : String(err),
          })
        }
      },
    )
    return () => {
      controller.abort()
    }
  }, [open, attempt, adapter])

  useEffect(() => {
    if (!open || typeof document === 'undefined') return
    const onMouseDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null
      if (wrapRef.current && target && !wrapRef.current.contains(target)) {
        setOpen(false)
      }
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setOpen(false)
    }
    const onWindowBlur = () => setOpen(false)
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    const canListenWindow =
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function' &&
      typeof window.removeEventListener === 'function'
    if (canListenWindow) window.addEventListener('blur', onWindowBlur)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
      if (canListenWindow) window.removeEventListener('blur', onWindowBlur)
    }
  }, [open])

  return (
    <div
      ref={wrapRef}
      className={styles.shellWrap}
      onBlur={ev => {
        if (!open) return
        const nextFocus = ev.relatedTarget as Node | null
        if (!nextFocus || !wrapRef.current?.contains(nextFocus)) {
          setOpen(false)
        }
      }}
    >
      <button
        type="button"
        className={styles.shellTrigger}
        aria-label={t('wing.guide.shellMenu')}
        title={t('wing.guide.shellMenu')}
        aria-haspopup="menu"
        aria-expanded={open}
        data-apsis-guide-shell-trigger="terminal"
        onClick={ev => {
          ev.stopPropagation()
          setOpen(prev => !prev)
        }}
      >
        <svg
          className={styles.shellChevron}
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3 4.75 6 7.75l3-3" />
        </svg>
      </button>

      {open ? (
        <div
          className={styles.shellMenu}
          role="menu"
          aria-label={t('wing.guide.shellMenu')}
          data-apsis-guide-shell-menu="terminal"
        >
          {state.phase === 'loading' || state.phase === 'idle' ? (
            <div className={styles.shellStatus}>{t('wing.guide.shellLoading')}</div>
          ) : state.phase === 'failed' ? (
            <button
              type="button"
              role="menuitem"
              className={styles.shellOption}
              onClick={() => setAttempt(v => v + 1)}
            >
              <span className={styles.shellDot} aria-hidden="true" />
              <span className={styles.shellOptionLabel}>{t('wing.guide.shellRetry')}</span>
            </button>
          ) : state.choices.shells.length === 0 ? (
            <div className={styles.shellStatus}>{t('wing.guide.shellEmpty')}</div>
          ) : (
            state.choices.shells.map(shell => {
              const active = shell.path === state.choices.selectedShell
              return (
                <button
                  key={shell.path}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={active ? `${styles.shellOption} ${styles.shellOptionActive}` : styles.shellOption}
                  data-apsis-guide-shell-option={shell.path}
                  onClick={() => {
                    adapter.selectShell(shell.path)
                    setOpen(false)
                    adapter.onOpenWithShell(shell.path)
                  }}
                >
                  <span className={styles.shellDot} aria-hidden="true" />
                  <span className={styles.shellOptionLabel}>{shell.name}</span>
                </button>
              )
            })
          )}
        </div>
      ) : null}
    </div>
  )
}

export const ApsisRightbarGuide = memo(function ApsisRightbarGuide({
  registry,
  onOpenKind,
  terminalShells,
  t,
}: ApsisRightbarGuideProps): ReactElement {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!registry || typeof registry.subscribe !== 'function') {
        return () => {}
      }
      return registry.subscribe(listener)
    },
    [registry],
  )
  const lastEntriesRef = useRef<readonly RightbarGuideEntryItem[]>(EMPTY_GUIDE_ITEMS)
  const getSnapshot = useCallback(() => {
    const next = readGuideSnapshot(registry)
    const prev = lastEntriesRef.current
    if (
      prev.length === next.length &&
      prev.every((item, idx) => item === next[idx])
    ) {
      return prev
    }
    lastEntriesRef.current = next
    return next
  }, [registry])
  const entries = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  return (
    <div
      className={styles.root}
      data-apsis-rightbar-guide="true"
      data-sidebar-right-guide=""
    >
      <div className={styles.header}>
        <h3 className={styles.title}>{t('wing.guide.heading')}</h3>
        <p className={styles.subtitle}>{t('wing.guide.subtitle')}</p>
      </div>

      {entries.length === 0 ? (
        <p className={styles.empty}>{t('wing.guide.empty')}</p>
      ) : (
        <div className={styles.list} role="list">
          {entries.map(entry => {
            const title = safeCallText(entry.title) || entry.kind
            const desc = safeCallText(entry.description)
            const IconComp = entry.icon ?? ApsisToolFallbackIcon
            const key = `${entry.providerId ?? entry.kind}:${entry.id}`
            const showShellPicker = entry.kind === 'terminal' && Boolean(terminalShells)

            if (showShellPicker && terminalShells) {
              return (
                <div
                  key={key}
                  role="listitem"
                  className={styles.cardSplit}
                  data-apsis-guide-entry={entry.kind}
                  data-sidebar-right-guide-entry={entry.kind}
                >
                  <button
                    type="button"
                    className={styles.cardMainBtn}
                    onClick={() => onOpenKind(entry.kind)}
                  >
                    <span className={styles.iconBox}>
                      {createElement(IconComp, { size: 16 })}
                    </span>
                    <span className={styles.textGroup}>
                      <span className={styles.cardTitle}>{title}</span>
                      {desc ? <span className={styles.cardDesc}>{desc}</span> : null}
                    </span>
                  </button>
                  <TerminalShellPicker adapter={terminalShells} t={t} />
                </div>
              )
            }

            return (
              <button
                key={key}
                type="button"
                role="listitem"
                className={styles.card}
                data-apsis-guide-entry={entry.kind}
                data-sidebar-right-guide-entry={entry.kind}
                onClick={() => onOpenKind(entry.kind)}
              >
                <span className={styles.iconBox}>
                  {createElement(IconComp, { size: 16 })}
                </span>
                <span className={styles.textGroup}>
                  <span className={styles.cardTitle}>{title}</span>
                  {desc ? <span className={styles.cardDesc}>{desc}</span> : null}
                </span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
})
