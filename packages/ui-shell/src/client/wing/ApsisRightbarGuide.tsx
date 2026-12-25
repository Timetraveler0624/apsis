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
import { resolveApsisRightbarIcon } from './ApsisRightbarIcons.js'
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
  /** Whether the active session is bound to a local workspace folder (`false` in Daily Chat). */
  readonly hasWorkspace?: boolean
  /** Tab kinds already open in the active session rightbar (surfaced as a quiet status badge). */
  readonly openKinds?: ReadonlySet<string>
  /** Runtime shortcut hints resolved from DSH `ctx.shortcuts.catalog` keyed by guide entry kind. */
  readonly shortcutHints?: Readonly<Record<string, string>>
  readonly t: ShellTranslate
}

const EMPTY_GUIDE_ITEMS: readonly RightbarGuideEntryItem[] = Object.freeze([])

function getDefaultShortcutHints(): Readonly<Record<string, string>> {
  const isMac =
    typeof navigator !== 'undefined' &&
    /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '')
  return {
    files: isMac ? '⌘ + P' : 'Ctrl + P',
    terminal: 'Ctrl + `',
  }
}

const SINGLETON_GUIDE_KINDS = new Set<string>([
  'apsis-btw',
  'files',
  'apsis-artifact',
  'apsis-browser',
])

function readGuideSnapshot(registry?: RightbarGuideRegistryView): readonly RightbarGuideEntryItem[] {
  if (!registry || typeof registry.guide !== 'function') return EMPTY_GUIDE_ITEMS
  try {
    const list = registry.guide()
    return Array.isArray(list) ? list.filter(entry => entry.kind !== 'apsis-context') : EMPTY_GUIDE_ITEMS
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
  const [openUpward, setOpenUpward] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<ShellMenuState>({ phase: 'idle' })
  const wrapRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    if (typeof window !== 'undefined' && typeof wrapRef.current?.getBoundingClientRect === 'function') {
      const rect = wrapRef.current.getBoundingClientRect()
      const spaceBelow = window.innerHeight - rect.bottom
      setOpenUpward(spaceBelow < 180 && rect.top > spaceBelow)
    }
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
          className={openUpward ? `${styles.shellMenu} ${styles.shellMenuUp}` : styles.shellMenu}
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
  hasWorkspace = true,
  openKinds,
  shortcutHints,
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
      prev.every(
        (item, idx) =>
          item === next[idx] ||
          (item.id === next[idx]?.id &&
            item.kind === next[idx]?.kind &&
            item.providerId === next[idx]?.providerId),
      )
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
            const IconComp = resolveApsisRightbarIcon(entry.kind, entry.icon)
            const key = `${entry.providerId ?? entry.kind}:${entry.id}`
            const showShellPicker = entry.kind === 'terminal' && Boolean(terminalShells)
            const shortcutHint =
              shortcutHints !== undefined
                ? shortcutHints[entry.kind]
                : getDefaultShortcutHints()[entry.kind]
            const needsWorkspace = entry.kind === 'files' && !hasWorkspace
            const isAlreadyOpen =
              SINGLETON_GUIDE_KINDS.has(entry.kind) && Boolean(openKinds?.has(entry.kind))

            const trailingMeta = (
              <span className={styles.cardTrailing}>
                {needsWorkspace ? (
                  <span className={styles.metaBadge} data-apsis-guide-badge="needs-workspace">
                    {t('wing.guide.needsWorkspace')}
                  </span>
                ) : isAlreadyOpen ? (
                  <span className={styles.metaBadge} data-apsis-guide-badge="open">
                    {t('wing.guide.openBadge')}
                  </span>
                ) : null}
                {shortcutHint ? (
                  <kbd className={styles.shortcutHint}>{shortcutHint}</kbd>
                ) : null}
              </span>
            )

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
                    {trailingMeta}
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
                className={needsWorkspace ? `${styles.card} ${styles.cardMuted}` : styles.card}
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
                {trailingMeta}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
})
