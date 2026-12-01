import { useMemo, type ReactNode } from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import css from './ApsisAtlasPlaceholder.module.css'

export interface ApsisAtlasPlaceholderProps {
  /** Returns the shell from `atlas` posture back to the `focus` workspace. */
  readonly onReturnToWorkspace?: () => void
  readonly t?: ShellTranslate
  readonly className?: string
}

const CONSTELLATION_GLYPH = (
  <svg viewBox="0 0 64 64" className={css.glyphSvg} aria-hidden="true">
    <path d="M16 42 29 22 46 31 50 18" />
    <path d="M29 22 40 46 46 31" />
    <circle cx="16" cy="42" r="2.6" className={css.starMuted} />
    <circle cx="29" cy="22" r="3.4" className={css.starWarm} />
    <circle cx="46" cy="31" r="2.5" className={css.starMuted} />
    <circle cx="50" cy="18" r="2.2" className={css.starMuted} />
    <circle cx="40" cy="46" r="2.4" className={css.starMuted} />
  </svg>
)

/**
 * Restrained crystal-glass placeholder viewport for the reserved top-level `atlas` posture.
 */
export function ApsisAtlasPlaceholder({
  onReturnToWorkspace,
  t: providedT,
  className,
}: ApsisAtlasPlaceholderProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  return (
    <section
      className={className ? `${css.stage} ${className}` : css.stage}
      data-apsis-atlas-placeholder="true"
      aria-label={t('home.atlasPlaceholder.title')}
    >
      <div className={css.card}>
        <div className={css.glyphWrap}>{CONSTELLATION_GLYPH}</div>
        <h2 className={css.title}>{t('home.atlasPlaceholder.title')}</h2>
        <p className={css.desc}>{t('home.atlasPlaceholder.desc')}</p>
        <button
          type="button"
          className={css.backBtn}
          data-apsis-atlas-back="true"
          onClick={onReturnToWorkspace}
        >
          {t('home.atlasPlaceholder.back')}
        </button>
      </div>
    </section>
  )
}
