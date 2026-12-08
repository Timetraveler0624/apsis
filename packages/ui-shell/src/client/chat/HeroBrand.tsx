import { type CSSProperties, type ReactNode, useId, useMemo } from 'react'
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

function ApsisOrbitalMarkSvg(): ReactNode {
  const rawId = useId()
  const uid = `apsis-mark-${rawId.replace(/[^A-Za-z0-9_-]/g, '')}`
  const tailGradId = `${uid}-tail`
  const orbGradId = `${uid}-orb`

  return (
    <svg
      viewBox="0 0 36 36"
      fill="none"
      className={styles.brandSvg}
      data-apsis-mark="orbital-a"
      aria-hidden="true"
    >
      <defs>
        <linearGradient
          id={tailGradId}
          x1="23.5"
          y1="18.2"
          x2="27.0"
          y2="26.4"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" className={styles.markBodyStop} />
          <stop offset="46%" className={styles.markBodyStop} />
          <stop offset="100%" className={styles.markAccentStop} />
        </linearGradient>
        <linearGradient
          id={orbGradId}
          x1="4.0"
          y1="26.0"
          x2="31.8"
          y2="9.5"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" className={styles.markBodyStop} stopOpacity={0.78} />
          <stop offset="56%" className={styles.markBodyStop} stopOpacity={0.92} />
          <stop offset="100%" className={styles.markAccentStop} />
        </linearGradient>
      </defs>

      {/* Scaled optically inside 36x36 so 24px sidebar & 34px hero marks feel balanced beside apsis. */}
      <g transform="translate(18 18) scale(1.14) translate(-18 -18)">
        {/* Layer 1: Back orbit segments (upper-right crescent behind 1-2 o'clock shoulder + lower-left return behind 7 o'clock rim) */}
        <g transform="rotate(-31.8 17.83 17.92)">
          <path
            d="M 26.54 14.93 A 15.19 3.65 0 0 1 33.02 17.92 A 15.19 3.65 0 0 1 30.12 20.07"
            stroke={`url(#${orbGradId})`}
            strokeWidth="1.62"
            strokeLinecap="round"
          />
          <path
            d="M 2.64 17.92 A 15.19 3.65 0 0 0 7.86 20.67"
            className={styles.orbitBackReturn}
            strokeWidth="1.32"
            strokeLinecap="round"
          />
        </g>

        {/* Layer 2: Circular single-story 'a' bowl with clean optical cutouts at 8 o'clock orbit crossing & lower-right stem overlap */}
        <path
          d="M 8.88 18.02 A 7.60 7.60 0 1 1 24.07 17.62"
          className={styles.letterBowl}
          strokeWidth="3.40"
          strokeLinecap="butt"
        />
        <path
          d="M 22.77 21.87 A 7.60 7.60 0 0 1 9.82 21.30"
          className={styles.letterBowl}
          strokeWidth="3.40"
          strokeLinecap="butt"
        />

        {/* Layer 4: Front orbit sweeping cleanly over 8 o'clock left waist into center hollow before passing behind 1-2 o'clock shoulder */}
        <g transform="rotate(-31.8 17.83 17.92)">
          <path
            d="M 2.64 17.92 A 15.19 3.65 0 0 1 19.94 14.31"
            stroke={`url(#${orbGradId})`}
            strokeWidth="1.62"
            strokeLinecap="round"
          />
        </g>

        {/* Layer 3: Sculpted right stem curving seamlessly into luminous warm accent tail */}
        <path
          d="M 23.56 14.88 A 7.60 7.60 0 0 1 24.07 17.62 L 24.07 22.84 A 3.44 3.44 0 0 0 26.81 26.21"
          stroke={`url(#${tailGradId})`}
          strokeWidth="3.38"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    </svg>
  )
}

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
      <ApsisOrbitalMarkSvg />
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
      <ApsisOrbitalMarkSvg />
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
