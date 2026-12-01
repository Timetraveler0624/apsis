import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { usePrefersReducedMotion } from '../fx/reduced-motion.js'
import {
  createShellTranslator,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../i18n.js'
import styles from './ApsisAmbientAura.module.css'

export type AmbientAuraState = 'idle' | 'warn' | 'danger' | 'done'

/** Auto-fade duration for the `'done'` champagne micro-flash before returning to `'idle'`. */
export const AMBIENT_AURA_DONE_FADE_MS = 1800

const AURA_LOCALE_KEY: Readonly<Record<Exclude<AmbientAuraState, 'idle'>, ApsisShellLocaleKey>> = {
  warn: 'aura.warn',
  danger: 'aura.danger',
  done: 'aura.done',
}

export interface ApsisAmbientAuraProps {
  readonly state: AmbientAuraState
  /** Optional custom announcement overriding the default localized message. */
  readonly message?: string
  /** Milliseconds before `'done'` automatically fades back to `'idle'`. Default: `1800`. */
  readonly doneAutoFadeMs?: number
  /** Invoked when `'done'` finishes auto-fading back to `'idle'`. */
  readonly onDoneAutoFade?: () => void
  readonly reducedMotion?: boolean
  readonly t?: ShellTranslate
  readonly className?: string
}

/**
 * Zero-toast tri-state bottom-edge ambient aura (`idle | warn | danger | done`).
 *
 * - `warn`: warm amber bottom glow when awaiting user approval or input.
 * - `danger`: low-saturation crimson bottom glow on turn error.
 * - `done`: soft champagne micro-flash that automatically fades back to `idle`.
 * - Carries an accessible `aria-live="polite"` status announcement without any
 *   intrusive toast popup, and remains strictly 0fps while `idle`.
 */
export function ApsisAmbientAura({
  state,
  message,
  doneAutoFadeMs = AMBIENT_AURA_DONE_FADE_MS,
  onDoneAutoFade,
  reducedMotion: reducedMotionOverride,
  t: providedT,
  className,
}: ApsisAmbientAuraProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT
  const reducedMotion = usePrefersReducedMotion(reducedMotionOverride)
  const [doneFaded, setDoneFaded] = useState(false)

  useEffect(() => {
    if (state !== 'done') {
      setDoneFaded(false)
      return
    }
    setDoneFaded(false)
    const effectiveDelay = Math.max(0, Math.round(doneAutoFadeMs))
    const timer = setTimeout(() => {
      setDoneFaded(true)
      onDoneAutoFade?.()
    }, effectiveDelay)
    return () => {
      clearTimeout(timer)
    }
  }, [state, doneAutoFadeMs, onDoneAutoFade])

  const effectiveState: AmbientAuraState = state === 'done' && doneFaded ? 'idle' : state
  const liveMessage =
    effectiveState === 'idle'
      ? ''
      : (message?.trim() || t(AURA_LOCALE_KEY[effectiveState]))

  const rootClass = className ? `${styles.auraRoot} ${className}` : styles.auraRoot

  return (
    <div
      className={rootClass}
      data-apsis-ambient-aura="true"
      data-aura-state={effectiveState}
      data-reduced-motion={reducedMotion ? 'true' : 'false'}
    >
      <div className={styles.glow} aria-hidden="true" />
      <span
        className={styles.srOnly}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-apsis-aura-live="true"
      >
        {liveMessage}
      </span>
    </div>
  )
}
