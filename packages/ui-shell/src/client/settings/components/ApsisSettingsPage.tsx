import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import type { HostObservable } from '../../chat/apsis-stores.js'
import {
  APSIS_SHELL_EN,
  APSIS_SHELL_ZH,
  type ApsisShellLocaleKey,
  type ShellTranslate,
} from '../../i18n.js'
import type {
  ApsisSettingsAdapter,
  SettingsDeepLinkEnvelope,
  SettingsSectionId,
} from '../types.js'
import { AppearanceSection } from './AppearanceSection.js'
import { BrowserSection } from './BrowserSection.js'
import { BudgetLedgerSection } from './BudgetLedgerSection.js'
import { GeneralSection } from './GeneralSection.js'
import { HotkeysDesktopSection } from './HotkeysDesktopSection.js'
import { McpServersSection } from './McpServersSection.js'
import { MemoryDefaultsSection } from './MemoryDefaultsSection.js'
import { ModelsSection } from './ModelsSection.js'
import { PluginsAdvancedSection } from './PluginsAdvancedSection.js'
import { SystemSection } from './SystemSection.js'
import { TriggersSection } from './TriggersSection.js'
import {
  ApsisPageCloseButton,
  usePageEscapeToClose,
  useSettingsTranslator,
  useTransientSavedNotice,
} from './SettingsControls.js'
import { WebSearchSection } from './WebSearchSection.js'
import css from './ApsisSettingsPage.module.css'

export interface StartSessionInHomeOptions {
  readonly prompt: string
  readonly agentPreset?: string
}

export interface ApsisSettingsPageProps {
  readonly adapter: ApsisSettingsAdapter
  readonly defaultSection?: SettingsSectionId
  readonly activeSection?: SettingsSectionId
  readonly deepLink?: HostObservable<SettingsDeepLinkEnvelope | null>
  readonly onConsumeDeepLink?: (seq: number) => void
  readonly onSectionChange?: (section: SettingsSectionId) => void
  readonly onClose?: () => void
  readonly onStartSessionInHome?: (options: StartSessionInHomeOptions) => boolean
  readonly t?: ShellTranslate
  readonly className?: string
}

const NOOP_UNSUB = (): void => {}
const NOOP_SUB = (): (() => void) => NOOP_UNSUB
const NULL_DEEP_LINK = (): SettingsDeepLinkEnvelope | null => null

export interface NavSectionItem {
  readonly id: SettingsSectionId
  readonly labelKey: ApsisShellLocaleKey
  readonly keywords: readonly string[]
}

export interface NavSectionGroup {
  readonly id: 'preferences' | 'capabilities' | 'system'
  readonly labelKey: ApsisShellLocaleKey
  readonly keywords: readonly string[]
  readonly items: readonly NavSectionItem[]
}

const NAV_GROUPS: readonly NavSectionGroup[] = [
  {
    id: 'preferences',
    labelKey: 'settings.nav.group.preferences',
    keywords: ['偏好', 'preferences', 'prefs'],
    items: [
      {
        id: 'general',
        labelKey: 'settings.nav.general',
        keywords: [
          '通用',
          '对话',
          '链接',
          '内置浏览器',
          '外部浏览器',
          '执行细节',
          '展示密度',
          '压缩',
          '自动压缩',
          '上下文',
          '阈值',
          'general',
          'chat',
          'link',
          'links',
          'transcript',
          'detail',
          'density',
          'compact',
          'compaction',
          'threshold',
          'context',
        ],
      },
      {
        id: 'appearance',
        labelKey: 'settings.nav.appearance',
        keywords: [
          '外观',
          '主题',
          '配色',
          '深色',
          'nord',
          '界面',
          '语言',
          '中文',
          '英文',
          '动效',
          '弹簧',
          '字体',
          '字号',
          '排版',
          '本机字体',
          '天气',
          '实时天气',
          '气象',
          '城市',
          'appearance',
          'theme',
          'interface',
          'language',
          'locale',
          'english',
          'chinese',
          'motion',
          'font',
          'typography',
          'weather',
          'live weather',
          'city',
        ],
      },
      {
        id: 'hotkeys',
        labelKey: 'settings.nav.hotkeys',
        keywords: [
          '快捷键',
          '热键',
          '呼出',
          '桌面',
          '键位',
          '绑定',
          'shortcuts',
          'hotkeys',
          'keybindings',
          'global',
          'summon',
          'desktop',
        ],
      },
    ],
  },
  {
    id: 'capabilities',
    labelKey: 'settings.nav.group.capabilities',
    keywords: ['能力', 'capabilities', 'features'],
    items: [
      {
        id: 'models',
        labelKey: 'settings.nav.models',
        keywords: [
          '模型',
          '默认模型',
          '默认主模型',
          '主模型',
          '辅助模型',
          '自动起标题',
          '起标题',
          '标题',
          '整理模型',
          '后台整理模型',
          '自我认知',
          '供应商',
          'api',
          'key',
          '密钥',
          '凭据',
          '无密钥',
          '本地端点',
          '刷新目录',
          '账号登录',
          'baseurl',
          'openai',
          'deepseek',
          'gemini',
          'claude',
          'anthropic',
          'openrouter',
          'ollama',
          'models',
          'default model',
          'primary model',
          'auxiliary',
          'organizer',
          'auto title',
          'session title',
          'self-cognition',
          'providers',
          'credentials',
          'keyless',
          'local endpoint',
          'refresh catalog',
          'sign in',
        ],
      },
      {
        id: 'web',
        labelKey: 'settings.nav.web',
        keywords: [
          '联网',
          '搜索',
          '检索',
          '原生联网',
          '第三方搜索引擎',
          '网页抓取',
          '博查',
          'bocha',
          'tavily',
          'brave',
          'searxng',
          'grounding',
          'web',
          'search',
          'native search',
          'fetch',
          'internet',
        ],
      },
      {
        id: 'browser',
        labelKey: 'settings.nav.browser',
        keywords: [
          '浏览器',
          '独立浏览器',
          '无头',
          'cdp',
          'chrome',
          'edge',
          'chromium',
          '视口',
          '空闲关闭',
          '远程调试',
          'browser',
          'headless',
          'viewport',
          'executable',
          'remote cdp',
          'idle',
        ],
      },
      {
        id: 'mcp',
        labelKey: 'settings.nav.mcp',
        keywords: [
          'mcp',
          '服务器',
          '工具服务',
          '模型上下文协议',
          'stdio',
          'http',
          'streamable-http',
          '凭据',
          '探活',
          '重连',
          'server',
          'servers',
          'tools',
          'protocol',
          'credential',
          'probe',
        ],
      },
      {
        id: 'memory',
        labelKey: 'settings.nav.memory',
        keywords: [
          '记忆',
          '长期记忆',
          '向量',
          'embedding',
          'onnx',
          'fts',
          '整理',
          '公共事实',
          '只读',
          '关闭',
          '存储目录',
          '路径',
          '换日',
          'memory',
          'recall',
          'vector',
          'dreaming',
          'public facts',
          'storage',
          'path',
          'archive',
        ],
      },
      {
        id: 'triggers',
        labelKey: 'settings.nav.triggers',
        keywords: [
          '自动化',
          '定时',
          '触发',
          '心跳',
          '简报',
          '探针',
          '文件监听',
          'webhook',
          'cron',
          '并发',
          'automation',
          'triggers',
          'schedule',
          'heartbeat',
          'probe',
          'file watch',
        ],
      },
    ],
  },
  {
    id: 'system',
    labelKey: 'settings.nav.group.system',
    keywords: ['系统', 'system'],
    items: [
      {
        id: 'budget',
        labelKey: 'settings.nav.budget',
        keywords: [
          '用量',
          '费用',
          '成本',
          'token',
          '明细',
          '热力图',
          '点阵',
          '活动',
          '趋势',
          '图表',
          '账号额度',
          'usage',
          'cost',
          'ledger',
          'records',
          'heatmap',
          'activity',
          'chart',
          'trend',
          'quota',
        ],
      },
      {
        id: 'system',
        labelKey: 'settings.nav.system',
        keywords: [
          '系统',
          '界面模式',
          '原生界面',
          'dsh',
          '外壳',
          '开发者工具',
          '调试',
          '配置文件',
          'cordis',
          '经典设置',
          '插件',
          '扩展',
          '模块',
          '管理器',
          '内置',
          'lsp',
          '代码智能',
          '语言服务器',
          '子代理',
          'acp',
          'system',
          'shell',
          'native ui',
          'devtools',
          'developer tools',
          'raw config',
          'classic settings',
          'plugins',
          'extensions',
          'modules',
          'manager',
          'code intelligence',
          'language server',
          'subagent',
        ],
      },
    ],
  },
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
    case 'general':
      return (
        <svg {...shared}>
          <path d="M3 4.5h10M3 8h10M3 11.5h10" />
          <circle cx="6" cy="4.5" r="1.3" fill="currentColor" stroke="none" />
          <circle cx="10.5" cy="8" r="1.3" fill="currentColor" stroke="none" />
          <circle cx="7" cy="11.5" r="1.3" fill="currentColor" stroke="none" />
        </svg>
      )
    case 'appearance':
      return (
        <svg {...shared}>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 2.5a5.5 5.5 0 0 0 0 11V2.5Z" />
        </svg>
      )
    case 'hotkeys':
      return (
        <svg {...shared}>
          <rect x="2" y="4" width="12" height="8" rx="1.5" />
          <path d="M4.5 7h1M7.5 7h1M10.5 7h1M5.5 9.5h5" />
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
    case 'browser':
      return (
        <svg {...shared}>
          <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.8" />
          <path d="M2.2 6h11.6" />
          <circle cx="4.5" cy="4.4" r="0.55" fill="currentColor" stroke="none" />
          <circle cx="6.5" cy="4.4" r="0.55" fill="currentColor" stroke="none" />
        </svg>
      )
    case 'mcp':
      return (
        <svg {...shared}>
          <path d="M6 2.8v3M10 2.8v3M4.5 5.8h7v2.4a3.5 3.5 0 0 1-7 0V5.8Z" />
          <path d="M8 11.7v2" />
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
    case 'plugins':
      return (
        <svg {...shared}>
          <path d="M6.5 2.5h3v2.2a1.3 1.3 0 0 0 2.6 0V2.5h1.4v11H2.5v-11h1.4v2.2a1.3 1.3 0 0 0 2.6 0V2.5Z" />
        </svg>
      )
    case 'system':
      return (
        <svg {...shared}>
          <circle cx="8" cy="8" r="2.2" />
          <path d="M8 2.4v1.5M8 12.1v1.5M2.4 8h1.5M12.1 8h1.5M4.04 4.04l1.06 1.06M10.9 10.9l1.06 1.06M11.96 4.04l-1.06 1.06M5.1 10.9l-1.06 1.06" />
        </svg>
      )
  }
}

export function ApsisSettingsPage({
  adapter,
  defaultSection = 'general',
  activeSection: controlledSection,
  deepLink,
  onConsumeDeepLink,
  onSectionChange,
  onClose,
  onStartSessionInHome,
  t: explicitT,
  className,
}: ApsisSettingsPageProps): ReactNode {
  const t = useSettingsTranslator(adapter, explicitT)
  const navSearchId = useId()
  const subscribeDeepLink = useCallback(
    (listener: () => void) => (deepLink ? deepLink.subscribe(listener) : NOOP_SUB()),
    [deepLink],
  )
  const getDeepLinkSnap = useCallback(
    () => (deepLink ? deepLink.getSnapshot() : NULL_DEEP_LINK()),
    [deepLink],
  )
  const deepLinkSnap = useSyncExternalStore(subscribeDeepLink, getDeepLinkSnap, getDeepLinkSnap)

  const normalizeSectionId = (section: SettingsSectionId): SettingsSectionId =>
    section === 'plugins' ? 'system' : section

  const [internalSection, setInternalSection] = useState<SettingsSectionId>(() =>
    normalizeSectionId(deepLinkSnap?.target.section ?? defaultSection),
  )
  const [triggersAgentFilter, setTriggersAgentFilter] = useState<string | null>(
    () => deepLinkSnap?.target.agentId ?? null,
  )
  const [navQuery, setNavQuery] = useState('')
  const lastDeepLinkSeqRef = useRef<number>(deepLinkSnap ? deepLinkSnap.seq : -1)
  const lastConsumedSeqRef = useRef<number>(-1)
  const detailRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!deepLinkSnap) return
    if (deepLinkSnap.seq !== lastDeepLinkSeqRef.current) {
      lastDeepLinkSeqRef.current = deepLinkSnap.seq
      if (deepLinkSnap.target.section) {
        const normalizedSection = normalizeSectionId(deepLinkSnap.target.section)
        if (controlledSection === undefined) {
          setInternalSection(normalizedSection)
        }
        // Clear any stale nav search filter so the deep-linked section is immediately visible & highlighted.
        setNavQuery('')
        onSectionChange?.(normalizedSection)
      }
      setTriggersAgentFilter(deepLinkSnap.target.agentId ?? null)
    }
    if (deepLinkSnap.seq !== lastConsumedSeqRef.current) {
      lastConsumedSeqRef.current = deepLinkSnap.seq
      onConsumeDeepLink?.(deepLinkSnap.seq)
    }
  }, [deepLinkSnap, controlledSection, onSectionChange, onConsumeDeepLink])

  const currentSection = normalizeSectionId(controlledSection ?? internalSection)
  const savedNotice = useTransientSavedNotice({ resetKey: currentSection })

  usePageEscapeToClose(onClose)

  const handleSelectSection = useCallback(
    (next: SettingsSectionId): void => {
      if (controlledSection === undefined) {
        setInternalSection(next)
      }
      onSectionChange?.(next)
    },
    [controlledSection, onSectionChange],
  )

  useEffect(() => {
    if (detailRef.current) {
      detailRef.current.scrollTop = 0
    }
  }, [currentSection])

  const normalizedQuery = navQuery.trim().toLowerCase()

  const { filteredGroups, firstMatchedSectionId } = useMemo(() => {
    if (!normalizedQuery) {
      return {
        filteredGroups: NAV_GROUPS,
        firstMatchedSectionId: NAV_GROUPS[0]?.items[0]?.id ?? null,
      }
    }
    const tokens = normalizedQuery.split(/\s+/).filter(Boolean)
    const out: NavSectionGroup[] = []
    let bestMatch: { readonly id: SettingsSectionId; readonly score: number } | null = null

    for (const group of NAV_GROUPS) {
      const groupTitle = t(group.labelKey).toLowerCase()
      const groupZh = APSIS_SHELL_ZH[group.labelKey].toLowerCase()
      const groupEn = APSIS_SHELL_EN[group.labelKey].toLowerCase()
      const groupHaystack = [group.id, groupTitle, groupZh, groupEn, ...group.keywords].join(' ')

      const matchedItems = group.items.filter(item => {
        const label = t(item.labelKey).toLowerCase()
        const labelZh = APSIS_SHELL_ZH[item.labelKey].toLowerCase()
        const labelEn = APSIS_SHELL_EN[item.labelKey].toLowerCase()
        const itemHaystack = [item.id, label, labelZh, labelEn, ...item.keywords].join(' ')
        const fullHaystack = `${itemHaystack} ${groupHaystack}`
        if (!tokens.every(tok => fullHaystack.includes(tok))) return false

        // Rank exact section label/id matches above prefix/keyword matches and group-only matches
        let score = 0
        if (
          item.id === normalizedQuery ||
          label === normalizedQuery ||
          labelZh === normalizedQuery ||
          labelEn === normalizedQuery
        ) {
          score = 3
        } else if (
          label.startsWith(normalizedQuery) ||
          labelZh.startsWith(normalizedQuery) ||
          labelEn.startsWith(normalizedQuery)
        ) {
          score = 2
        } else if (tokens.every(tok => itemHaystack.includes(tok))) {
          score = 1
        }
        if (bestMatch === null || score > bestMatch.score) {
          bestMatch = { id: item.id, score }
        }
        return true
      })
      if (matchedItems.length > 0) {
        out.push({ ...group, items: matchedItems })
      }
    }
    return {
      filteredGroups: out,
      firstMatchedSectionId: bestMatch ? (bestMatch as { id: SettingsSectionId }).id : null,
    }
  }, [normalizedQuery, t])

  const handleNavSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    const isComposing =
      event.nativeEvent?.isComposing === true ||
      (event as unknown as { isComposing?: boolean }).isComposing === true ||
      event.keyCode === 229
    if (isComposing) return

    if (event.key === 'Escape' && navQuery.length > 0) {
      event.preventDefault()
      event.stopPropagation()
      setNavQuery('')
      return
    }
    if (event.key === 'Enter' && firstMatchedSectionId) {
      event.preventDefault()
      handleSelectSection(firstMatchedSectionId)
    }
  }

  const renderSection = (): ReactNode => {
    const onSaved = savedNotice.notifySaved
    const onClearSaved = savedNotice.clear
    switch (currentSection) {
      case 'general':
        return <GeneralSection adapter={adapter} t={t} onSaved={onSaved} onClearSaved={onClearSaved} />
      case 'appearance':
        return <AppearanceSection adapter={adapter} t={t} onSaved={onSaved} onClearSaved={onClearSaved} />
      case 'hotkeys':
        return <HotkeysDesktopSection adapter={adapter} t={t} onSaved={onSaved} onClearSaved={onClearSaved} />
      case 'models':
        return <ModelsSection adapter={adapter} t={t} onSaved={onSaved} onClearSaved={onClearSaved} />
      case 'web':
        return <WebSearchSection adapter={adapter} t={t} onSaved={onSaved} onClearSaved={onClearSaved} />
      case 'browser':
        return <BrowserSection adapter={adapter} t={t} onSaved={onSaved} onClearSaved={onClearSaved} />
      case 'mcp':
        return (
          <McpServersSection
            adapter={adapter}
            t={t}
            onSaved={onSaved}
            onClearSaved={onClearSaved}
            onStartSessionInHome={onStartSessionInHome}
          />
        )
      case 'memory':
        return <MemoryDefaultsSection adapter={adapter} t={t} onSaved={onSaved} onClearSaved={onClearSaved} />
      case 'triggers':
        return (
          <TriggersSection
            adapter={adapter}
            t={t}
            onSaved={onSaved}
            onClearSaved={onClearSaved}
            initialAgentFilter={triggersAgentFilter}
            onClearAgentFilter={() => setTriggersAgentFilter(null)}
          />
        )
      case 'budget':
        return <BudgetLedgerSection adapter={adapter} t={t} onSaved={onSaved} onClearSaved={onClearSaved} />
      case 'plugins':
      case 'system':
        return <SystemSection adapter={adapter} t={t} onSaved={onSaved} onClearSaved={onClearSaved} />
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

        <div className={css.navSearchWrap}>
          <input
            id={navSearchId}
            type="search"
            className={css.navSearchInput}
            value={navQuery}
            placeholder={t('settings.nav.searchPlaceholder')}
            aria-label={t('settings.nav.searchPlaceholder')}
            data-testid="settings-nav-search"
            onChange={e => setNavQuery(e.target.value)}
            onKeyDown={handleNavSearchKeyDown}
          />
          {navQuery.length > 0 && (
            <button
              type="button"
              className={css.navSearchClear}
              aria-label={t('settings.nav.searchClear')}
              data-testid="settings-nav-search-clear"
              onClick={() => setNavQuery('')}
            >
              ×
            </button>
          )}
        </div>

        <div className={css.navList}>
          {filteredGroups.length === 0 ? (
            <div className={css.navSearchEmpty} data-testid="settings-nav-search-empty">
              {t('settings.nav.searchEmpty')}
            </div>
          ) : (
            filteredGroups.map(group => (
              <div
                key={group.id}
                className={css.navGroup}
                role="group"
                aria-label={t(group.labelKey)}
                data-apsis-settings-nav-group={group.id}
              >
                <span className={css.navGroupLabel}>{t(group.labelKey)}</span>
                <div className={css.navGroupItems}>
                  {group.items.map(item => {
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
              </div>
            ))
          )}
        </div>
      </nav>

      <section
        ref={detailRef}
        className={css.detailPane}
        aria-label={t('settings.detail.aria')}
        data-apsis-settings-detail=""
      >
        <div
          className={onClose ? `${css.detailInner} ${css.detailInnerWithClose}` : css.detailInner}
        >
          {renderSection()}
        </div>
      </section>

      <div className={css.pageTopRightSlot}>
        <div
          role="status"
          aria-live="polite"
          aria-hidden={!savedNotice.visible}
          data-testid="settings-saved-notice"
          data-visible={savedNotice.visible ? 'true' : 'false'}
          className={
            savedNotice.visible
              ? `${css.savedNoticePill} ${css.savedNoticePillVisible}`
              : css.savedNoticePill
          }
        >
          <svg
            className={css.savedNoticeIcon}
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M3.5 8.5L6.5 11.5L12.5 5" />
          </svg>
          <span>{savedNotice.label ?? t('settings.common.saved')}</span>
        </div>

        {onClose && (
          <ApsisPageCloseButton
            className={css.pageCloseBtnInteractive}
            label={t('settings.backToChat')}
            onClose={onClose}
            data-testid="settings-close-btn"
          />
        )}
      </div>
    </div>
  )
}
