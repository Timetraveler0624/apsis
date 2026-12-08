import { useMemo, type ReactNode } from 'react'
import { createShellTranslator, type ShellTranslate } from '../i18n.js'
import {
  ApsisPageCloseButton,
  usePageEscapeToClose,
} from '../settings/components/SettingsControls.js'
import {
  resolveWorkshopFallbackLabel,
  WorkshopPanelFallbackIcon,
  type WorkshopPanelItem,
} from './workshop-panels.js'
import css from './ApsisWorkshopPageHeader.module.css'

export interface ApsisWorkshopPageHeaderProps {
  readonly panels: readonly WorkshopPanelItem[]
  readonly activePanelId: string
  readonly onSelectPanel: (panelId: string) => void
  readonly onClose: () => void
  readonly renderPanelIcon?: (
    panelId: string,
    active: boolean,
    size?: number,
    fallback?: ReactNode,
  ) => ReactNode
  readonly t?: ShellTranslate
}

function cx(...values: readonly (string | false | null | undefined)[]): string {
  return values.filter((v): v is string => Boolean(v)).join(' ')
}

/**
 * Universal lightweight `.pageShell` top chrome for host/extension full-page panels
 * (`plugins`, `dsh-market`, `schedules`, and future community panels):
 * - Left: 1-click sibling switcher pills dynamically projected from `sidebar.panellist`
 * - Right: shared Apsis `×` close button + guarded `Esc` return to conversation/home
 */
export function ApsisWorkshopPageHeader({
  panels,
  activePanelId,
  onSelectPanel,
  onClose,
  renderPanelIcon,
  t: providedT,
}: ApsisWorkshopPageHeaderProps): ReactNode {
  const fallbackT = useMemo(() => createShellTranslator(), [])
  const t = providedT ?? fallbackT

  usePageEscapeToClose(onClose)

  const displayPanels = useMemo<readonly WorkshopPanelItem[]>(() => {
    if (panels.some(panel => panel.id === activePanelId)) {
      return panels
    }
    return [
      ...panels,
      {
        id: activePanelId,
        label: resolveWorkshopFallbackLabel(activePanelId, t),
        order: Number.MAX_SAFE_INTEGER,
        hasPanellistIcon: false,
      },
    ]
  }, [panels, activePanelId, t])

  return (
    <header
      className={css.bar}
      data-apsis-page-chrome="workshop"
      data-apsis-workshop-active-panel={activePanelId}
    >
      <nav
        className={css.switcher}
        aria-label={t('workshop.pageHeaderLabel')}
        data-apsis-workshop-switcher="true"
      >
        {displayPanels.map(panel => {
          const active = panel.id === activePanelId
          const fallbackIcon = (
            <WorkshopPanelFallbackIcon panelId={panel.id} className={css.fallbackIcon} />
          )
          const renderedIcon =
            panel.hasPanellistIcon && renderPanelIcon
              ? renderPanelIcon(panel.id, active, 15, fallbackIcon)
              : fallbackIcon
          return (
            <button
              key={panel.id}
              type="button"
              className={cx(css.pill, active && css.pillActive)}
              data-apsis-workshop-tab={panel.id}
              aria-current={active ? 'page' : undefined}
              onClick={() => {
                if (!active) onSelectPanel(panel.id)
              }}
            >
              <span className={css.pillIcon} aria-hidden="true">
                {renderedIcon ?? fallbackIcon}
              </span>
              <span className={css.pillLabel}>{panel.label}</span>
            </button>
          )
        })}
      </nav>

      <div className={css.actions}>
        <ApsisPageCloseButton
          label={t('workshop.closePage')}
          onClose={onClose}
          data-testid="workshop-page-close-btn"
        />
      </div>
    </header>
  )
}
