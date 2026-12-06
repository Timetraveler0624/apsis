import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { HostObservable } from '../../chat/apsis-stores.js'
import type { ApsisShellLocaleKey, ShellTranslate } from '../../i18n.js'
import type {
  ApsisSettingsAdapter,
  SettingsDeepLinkEnvelope,
  SettingsSectionId,
} from '../types.js'
import { AppearanceSection } from './AppearanceSection.js'
import { BudgetLedgerSection } from './BudgetLedgerSection.js'
import { HotkeysDesktopSection } from './HotkeysDesktopSection.js'
import { MemoryDefaultsSection } from './MemoryDefaultsSection.js'
import { ModelsSection } from './ModelsSection.js'
import { PluginsAdvancedSection } from './PluginsAdvancedSection.js'
import { TriggersSection } from './TriggersSection.js'
import {
  ApsisPageCloseButton,
  usePageEscapeToClose,
  useSettingsTranslator,
} from './SettingsControls.js'
import { WebSearchSection } from './WebSearchSection.js'
import css from './ApsisSettingsPage.module.css'

export interface ApsisSettingsPageProps {
  readonly adapter: ApsisSettingsAdapter
  readonly defaultSection?: SettingsSectionId
  readonly activeSection?: SettingsSectionId
  readonly deepLink?: HostObservable<SettingsDeepLinkEnvelope | null>
  readonly onConsumeDeepLink?: (seq: number) => void
  readonly onSectionChange?: (section: SettingsSectionId) => void
  readonly onClose?: () => void
  readonly t?: ShellTranslate
  readonly className?: string
}

const NOOP_UNSUB = (): void => {}
const NOOP_SUB = (): (() => void) => NOOP_UNSUB
const NULL_DEEP_LINK = (): SettingsDeepLinkEnvelope | null => null

interface NavSectionItem {
  readonly id: SettingsSectionId
  readonly labelKey: ApsisShellLocaleKey
}

const NAV_ITEMS: readonly NavSectionItem[] = [
  { id: 'appearance', labelKey: 'settings.nav.appearance' },
  { id: 'models', labelKey: 'settings.nav.models' },
  { id: 'web', labelKey: 'settings.nav.web' },
  { id: 'memory', labelKey: 'settings.nav.memory' },
  { id: 'triggers', labelKey: 'settings.nav.triggers' },
  { id: 'budget', labelKey: 'settings.nav.budget' },
  { id: 'hotkeys', labelKey: 'settings.nav.hotkeys' },
  { id: 'plugins', labelKey: 'settings.nav.plugins' },
]

function SectionIcon({ id }: { readonly id: SettingsSectionId }): ReactNode {
  const shared = {
    className: css.navIcon,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: '1.4',
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true as const,
  }

  switch (id) {
    case 'appearance':
      return (
        <svg {...shared}>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 2.5a5.5 5.5 0 0 0 0 11V2.5Z" />
        </svg>
      )
    case 'models':
      return (
        <svg {...shared}>
          <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
          <path d="M5.5 6h5M5.5 10h3.5" />
        </svg>
      )
    case 'web':
      return (
        <svg {...shared}>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M2.8 8h10.4M8 2.5c1.6 1.5 2.4 3.4 2.4 5.5S9.6 12 8 13.5C6.4 12 5.6 10.1 5.6 8S6.4 4 8 2.5Z" />
        </svg>
      )
    case 'memory':
      return (
        <svg {...shared}>
          <path d="M4 3.5h8a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 12 12.5H4A1.5 1.5 0 0 1 2.5 11V5A1.5 1.5 0 0 1 4 3.5Z" />
          <path d="M5.5 6.5h5M5.5 9.5h3.5" />
        </svg>
      )
    case 'triggers':
      return (
        <svg {...shared}>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 5v3.2l2.1 1.3" />
        </svg>
      )
    case 'budget':
      return (
        <svg {...shared}>
          <path d="M3 12.5V8.5M8 12.5V4M13 12.5V6.5" />
          <path d="M2 12.5h12" />
        </svg>
      )
    case 'hotkeys':
      return (
        <svg {...shared}>
          <rect x="2" y="4" width="12" height="8" rx="1.5" />
          <path d="M4.5 7h1M7.5 7h1M10.5 7h1M5.5 9.5h5" />
        </svg>
      )
    case 'plugins':
      return (
        <svg {...shared}>
          <path d="M6.5 2.5h3v2.2a1.3 1.3 0 0 0 2.6 0V2.5h1.4v11H2.5v-11h1.4v2.2a1.3 1.3 0 0 0 2.6 0V2.5Z" />
        </svg>
      )
  }
}

export function ApsisSettingsPage({
  adapter,
  defaultSection = 'appearance',
  activeSection: controlledSection,
  deepLink,
  onConsumeDeepLink,
  onSectionChange,
  onClose,
  t: explicitT,
  className,
}: ApsisSettingsPageProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const subscribeDeepLink = useCallback(
    (listener: () => void) => (deepLink ? deepLink.subscribe(listener) : NOOP_SUB()),
    [deepLink],
  )
  const getDeepLinkSnap = useCallback(
    () => (deepLink ? deepLink.getSnapshot() : NULL_DEEP_LINK()),
    [deepLink],
  )
  const deepLinkSnap = useSyncExternalStore(subscribeDeepLink, getDeepLinkSnap, getDeepLinkSnap)

  const [internalSection, setInternalSection] = useState<SettingsSectionId>(
    () => deepLinkSnap?.target.section ?? defaultSection,
  )
  const [triggersAgentFilter, setTriggersAgentFilter] = useState<string | null>(
    () => deepLinkSnap?.target.agentId ?? null,
  )
  const lastDeepLinkSeqRef = useRef<number>(deepLinkSnap ? deepLinkSnap.seq : -1)
  const lastConsumedSeqRef = useRef<number>(-1)
  const detailRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!deepLinkSnap) return
    if (deepLinkSnap.seq !== lastDeepLinkSeqRef.current) {
      lastDeepLinkSeqRef.current = deepLinkSnap.seq
      if (deepLinkSnap.target.section && controlledSection === undefined) {
        setInternalSection(deepLinkSnap.target.section)
      }
      if (deepLinkSnap.target.section) {
        onSectionChange?.(deepLinkSnap.target.section)
      }
      setTriggersAgentFilter(deepLinkSnap.target.agentId ?? null)
    }
    if (deepLinkSnap.seq !== lastConsumedSeqRef.current) {
      lastConsumedSeqRef.current = deepLinkSnap.seq
      onConsumeDeepLink?.(deepLinkSnap.seq)
    }
  }, [deepLinkSnap, controlledSection, onSectionChange, onConsumeDeepLink])

  const currentSection = controlledSection ?? internalSection

  usePageEscapeToClose(onClose)

  const handleSelectSection = (next: SettingsSectionId): void => {
    if (controlledSection === undefined) {
      setInternalSection(next)
    }
    onSectionChange?.(next)
  }

  useEffect(() => {
    if (detailRef.current) {
      detailRef.current.scrollTop = 0
    }
  }, [currentSection])

  const renderSection = (): ReactNode => {
    switch (currentSection) {
      case 'appearance':
        return <AppearanceSection adapter={adapter} t={t} />
      case 'models':
        return <ModelsSection adapter={adapter} t={t} />
      case 'web':
        return <WebSearchSection adapter={adapter} t={t} />
      case 'memory':
        return <MemoryDefaultsSection adapter={adapter} t={t} />
      case 'triggers':
        return (
          <TriggersSection
            adapter={adapter}
            t={t}
            initialAgentFilter={triggersAgentFilter}
            onClearAgentFilter={() => setTriggersAgentFilter(null)}
          />
        )
      case 'budget':
        return <BudgetLedgerSection adapter={adapter} t={t} />
      case 'hotkeys':
        return <HotkeysDesktopSection adapter={adapter} t={t} />
      case 'plugins':
        return <PluginsAdvancedSection adapter={adapter} t={t} />
    }
  }

  return (
    <div
      className={className ? `${css.page} ${className}` : css.page}
      data-apsis-settings-page=""
      data-apsis-settings-active={currentSection}
    >
      <nav
        className={css.navColumn}
        aria-label={t('settings.nav.aria')}
        data-apsis-settings-nav=""
      >
        <div className={onClose ? `${css.navHeader} ${css.navHeaderWithClose}` : css.navHeader}>
          <h1 className={css.navTitle}>{t('settings.title')}</h1>
        </div>

        <div className={css.navList}>
          {NAV_ITEMS.map(item => {
            const active = item.id === currentSection
            return (
              <button
                key={item.id}
                type="button"
                className={active ? `${css.navItem} ${css.navItemActive}` : css.navItem}
                aria-current={active ? 'page' : undefined}
                data-apsis-settings-nav-item={item.id}
                data-testid={`settings-nav-${item.id}`}
                onClick={() => handleSelectSection(item.id)}
              >
                <SectionIcon id={item.id} />
                <span className={css.navLabel}>{t(item.labelKey)}</span>
              </button>
            )
          })}
        </div>
      </nav>

      <main
        ref={detailRef}
        className={css.detailPane}
        data-apsis-settings-detail=""
      >
        <div
          className={onClose ? `${css.detailInner} ${css.detailInnerWithClose}` : css.detailInner}
        >
          {renderSection()}
        </div>
      </main>

      {onClose && (
        <ApsisPageCloseButton
          className={css.pageCloseSlot}
          label={t('settings.backToChat')}
          onClose={onClose}
          data-testid="settings-close-btn"
        />
      )}
    </div>
  )
}
