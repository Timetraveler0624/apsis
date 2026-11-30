import { type CSSProperties, type ReactNode, useMemo } from 'react'
import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../i18n.js'
import {
  resolveSessionAgentView,
  type ApsisSessionMemoryMode,
  type ResolvedSessionMemoryView,
} from './apsis-stores.js'
import {
  resolveMemoryLockMessage,
  useSessionMemoryController,
  type HeaderSlotFactoryDeps,
  type SessionSlotRuntimeProps,
} from './HeaderWidgets.js'
import styles from './HeroBrand.module.css'

const MEMORY_MODES: readonly ApsisSessionMemoryMode[] = ['write', 'readonly', 'incognito']

const MODE_LABEL_KEYS: Readonly<Record<ApsisSessionMemoryMode, ApsisShellLocaleKey>> = {
  write: 'chat.memory.mode.write',
  readonly: 'chat.memory.mode.readonly',
  incognito: 'chat.memory.mode.incognito',
}

const MODE_DESC_KEYS: Readonly<Record<ApsisSessionMemoryMode, ApsisShellLocaleKey>> = {
  write: 'chat.memory.desc.write',
  readonly: 'chat.memory.desc.readonly',
  incognito: 'chat.memory.desc.incognito',
}

type HeroBrandCssVars = CSSProperties & Record<`--${string}`, string>

// ---------------------------------------------------------------------------
// 1. ApsisHeroBrandMark (pure) & ApsisHeroBrandMarkSlot (DSH slot adapter)
// ---------------------------------------------------------------------------

export interface ApsisHeroBrandMarkProps {
  /** Rendered diameter in px (DSH HeroShell passes `34`). */
  readonly size?: number
  /** Optional role accent color token or value for the orbital periapsis node. */
  readonly accentColor?: string
  readonly className?: string
  readonly 'aria-label'?: string
}

const ORBITAL_APSIS_SVG = (
  <svg viewBox="0 0 36 36" fill="none" className={styles.brandSvg} aria-hidden="true">
    <ellipse
      cx="18"
      cy="18"
      rx="14"
      ry="7.5"
      transform="rotate(-24 18 18)"
      strokeWidth="1.5"
      className={styles.orbitRing}
    />
    <circle cx="18" cy="18" r="2.6" className={styles.orbitCore} />
    <circle cx="29.4" cy="12.9" r="2.7" className={styles.orbitAccent} />
  </svg>
)

function buildBrandMarkVars(size?: number, accentColor?: string): HeroBrandCssVars | undefined {
  const vars: HeroBrandCssVars = {}
  if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
    vars['--apsis-hero-mark-size'] = `${size}px`
  }
  if (accentColor) {
    vars['--apsis-hero-accent'] = accentColor
  }
  return Object.keys(vars).length > 0 ? vars : undefined
}

export function ApsisHeroBrandMark({
  size,
  accentColor,
  className,
  'aria-label': ariaLabel,
}: ApsisHeroBrandMarkProps): ReactNode {
  const customStyle = useMemo(
    () => buildBrandMarkVars(size, accentColor),
    [size, accentColor],
  )

  return (
    <span
      className={className ? `${styles.brandMark} ${className}` : styles.brandMark}
      data-apsis-hero-brand="true"
      style={customStyle}
      role={ariaLabel ? 'img' : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel ? undefined : true}
    >
      {ORBITAL_APSIS_SVG}
    </span>
  )
}

// ---------------------------------------------------------------------------
// 1b. Sidebar brand mark & wordmark (`sidebar.brand.mark`, `sidebar.brand.name`)
// ---------------------------------------------------------------------------

export interface ApsisSidebarBrandMarkProps {
  /** Rendered diameter in px (DSH SidebarRoot passes `24`). */
  readonly size?: number
  readonly accentColor?: string
  readonly className?: string
}

export function ApsisSidebarBrandMark({
  size = 24,
  accentColor,
  className,
}: ApsisSidebarBrandMarkProps): ReactNode {
  const customStyle = useMemo(
    () => buildBrandMarkVars(size, accentColor),
    [size, accentColor],
  )

  return (
    <span
      className={className ? `${styles.brandMark} ${className}` : styles.brandMark}
      data-apsis-sidebar-brand-mark="true"
      style={customStyle}
      aria-hidden="true"
    >
      {ORBITAL_APSIS_SVG}
    </span>
  )
}

export function createApsisSidebarBrandMarkSlot(): (
  props: { readonly size?: number; readonly className?: string },
) => ReactNode {
  return function ApsisSidebarBrandMarkSlot(props: {
    readonly size?: number
    readonly className?: string
  }): ReactNode {
    return (
      <ApsisSidebarBrandMark
        size={props.size ?? 24}
        {...(props.className ? { className: props.className } : {})}
      />
    )
  }
}

export interface ApsisSidebarBrandNameProps {
  readonly className?: string
}

export function ApsisSidebarBrandName({ className }: ApsisSidebarBrandNameProps): ReactNode {
  return (
    <span
      className={className ? `${styles.sidebarWordmark} ${className}` : styles.sidebarWordmark}
      data-apsis-sidebar-brand-name="true"
    >
      apsis
      <span className={styles.sidebarWordmarkDot}>.</span>
    </span>
  )
}

export function createApsisSidebarBrandNameSlot(): (
  props: { readonly className?: string },
) => ReactNode {
  return function ApsisSidebarBrandNameSlot(props: { readonly className?: string }): ReactNode {
    return <ApsisSidebarBrandName {...(props.className ? { className: props.className } : {})} />
  }
}

export interface HeroBrandMarkSlotProps extends SessionSlotRuntimeProps {
  readonly size?: number
  readonly className?: string
}

export function createApsisHeroBrandMarkSlot(
  deps: HeaderSlotFactoryDeps,
): (props: HeroBrandMarkSlotProps) => ReactNode {
  function ApsisHeroBrandMarkSlotInner(props: HeroBrandMarkSlotProps): ReactNode {
    const sessionBlank =
      typeof props.useSession === 'function' ? Boolean(props.useSession(s => s?.blank)) : false
    const agentsSnapshot = deps.hooks.useAgents()
    const memorySnapshot = deps.hooks.useMemory()

    const agent = useMemo(
      () =>
        resolveSessionAgentView({
          sessionId: props.sessionId,
          sessionBlank,
          agentsSnapshot,
          memorySnapshot,
        }),
      [props.sessionId, sessionBlank, agentsSnapshot, memorySnapshot],
    )

    return (
      <ApsisHeroBrandMark
        size={props.size}
        accentColor={agent.accentColor}
        className={props.className}
      />
    )
  }

  return function ApsisHeroBrandMarkSlot(props: HeroBrandMarkSlotProps): ReactNode {
    const hookKey = `${Number(Boolean(props.sessionId))}:${Number(typeof props.useSession === 'function')}`
    return <ApsisHeroBrandMarkSlotInner key={hookKey} {...props} />
  }
}

// ---------------------------------------------------------------------------
// 2. ApsisHeroMemoryQuickRow (pure) & ApsisHeroMemoryQuickRowSlot (DSH adapter)
// ---------------------------------------------------------------------------

export interface ApsisHeroMemoryQuickRowProps {
  readonly memory: ResolvedSessionMemoryView
  readonly pending?: boolean
  readonly errorMessage?: string | null
  readonly onDismissError?: () => void
  readonly onSelectMode?: (mode: ApsisSessionMemoryMode) => void | Promise<void>
  readonly t?: ShellTranslate
  readonly className?: string
}

export function ApsisHeroMemoryQuickRow({
  memory,
  pending = false,
  errorMessage = null,
  onDismissError,
  onSelectMode,
  t: providedT,
  className,
}: ApsisHeroMemoryQuickRowProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  if (memory.availability === 'unavailable') {
    return null
  }

  if (memory.availability === 'loading') {
    const loadingLabel = t('chat.memory.loading')
    return (
      <div
        className={className ? `${styles.heroMemoryRow} ${className}` : styles.heroMemoryRow}
        data-apsis-hero-memory="true"
        data-memory-availability="loading"
        data-memory-locked="true"
        aria-busy="true"
      >
        <span className={styles.heroMemoryLabel}>{t('chat.memory.label')}</span>
        <span className={styles.heroLoadingNote}>{loadingLabel}</span>
      </div>
    )
  }

  if (memory.locked && !memory.isForkReadonly && !memory.isPendingDelete) {
    return null
  }

  return (
    <div
      className={className ? `${styles.heroMemoryRow} ${className}` : styles.heroMemoryRow}
      data-apsis-hero-memory="true"
      data-memory-availability={memory.availability}
      data-memory-mode={memory.mode}
      data-memory-locked={memory.locked ? 'true' : 'false'}
    >
      <span className={styles.heroMemoryLabel}>{t('chat.memory.label')}</span>

      {memory.locked ? (
        <span className={styles.heroLockedNote} title={resolveMemoryLockMessage(memory, t)}>
          {t(MODE_LABEL_KEYS[memory.mode])}
        </span>
      ) : (
        <div
          className={styles.heroMemoryGroup}
          role="radiogroup"
          aria-label={t('chat.memory.menuLabel')}
        >
          {MEMORY_MODES.map(mode => {
            const selected = memory.mode === mode
            return (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={selected}
                data-mode={mode}
                data-selected={selected ? 'true' : 'false'}
                className={styles.heroMemoryOption}
                disabled={pending || !onSelectMode}
                title={t(MODE_DESC_KEYS[mode])}
                onClick={() => {
                  void onSelectMode?.(mode)
                }}
              >
                {t(MODE_LABEL_KEYS[mode])}
              </button>
            )
          })}
        </div>
      )}

      {errorMessage ? (
        <span className={styles.heroError} role="alert" data-apsis-memory-error="true">
          <span>{errorMessage}</span>
          {onDismissError ? (
            <button
              type="button"
              className={styles.heroErrorDismiss}
              aria-label={t('chat.error.dismiss')}
              onClick={onDismissError}
            >
              ×
            </button>
          ) : null}
        </span>
      ) : null}
    </div>
  )
}

export function createApsisHeroMemoryQuickRowSlot(
  deps: HeaderSlotFactoryDeps,
): (props: SessionSlotRuntimeProps) => ReactNode {
  function ApsisHeroMemoryQuickRowSlotInner(props: SessionSlotRuntimeProps): ReactNode {
    const t = deps.resolveT(props.t)
    const sessionId = props.sessionId
    const sessionBlank =
      typeof props.useSession === 'function' ? Boolean(props.useSession(s => s?.blank)) : false
    const agentsSnapshot = deps.hooks.useAgents()
    const memorySnapshot = deps.hooks.useMemory()

    const agentView = useMemo(
      () =>
        resolveSessionAgentView({
          sessionId,
          sessionBlank,
          agentsSnapshot,
          memorySnapshot,
        }),
      [sessionId, sessionBlank, agentsSnapshot, memorySnapshot],
    )

    const controller = useSessionMemoryController({
      sessionId,
      sessionBlank,
      agentLocked: agentView.locked,
      hooks: deps.hooks,
      getClients: deps.getClients,
      t,
    })

    const hasMemorySetter = Boolean(deps.getClients().memory?.setSessionMode)

    return (
      <ApsisHeroMemoryQuickRow
        memory={controller.memory}
        pending={controller.pending}
        errorMessage={controller.errorMessage}
        onDismissError={controller.clearError}
        onSelectMode={hasMemorySetter ? controller.selectMode : undefined}
        t={t}
      />
    )
  }

  return function ApsisHeroMemoryQuickRowSlot(props: SessionSlotRuntimeProps): ReactNode {
    const hookKey = `${Number(Boolean(props.sessionId))}:${Number(typeof props.useSession === 'function')}`
    return <ApsisHeroMemoryQuickRowSlotInner key={hookKey} {...props} />
  }
}
